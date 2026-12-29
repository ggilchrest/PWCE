import { writeState } from '../runtime/storage-operations.js';
import {createHash} from 'node:crypto';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {urgentConditionContracts,urgentConditionSchema} from '../gateway/urgent-condition-contracts.js';

const ajv=new Ajv({strict:true});addFormats(ajv);ajv.addSchema(urgentConditionSchema);
const validate=name=>ajv.getSchema(urgentConditionSchema.$id+'#/$defs/'+name);
const validInput=validate('ingress'),validCondition=validate('condition'),validRequest=validate('request');
const fail=(code,status=409)=>Object.assign(new Error(code),{code,status});
const ref=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const canonical=value=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.entries(item).sort(([a],[b])=>a.localeCompare(b))):item);
const hash=value=>createHash('sha256').update(canonical(value)).digest('hex');
const rank={info:0,warning:1,critical:2};
const bindingKey=b=>hash([b.sourceRef,b.worldRef,b.siteRef,b.zoneRef]);
const checksum=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const positive=n=>Number.isSafeInteger(n)&&n>=1;
const increment=n=>{if(!Number.isSafeInteger(n)||n<0||n>=Number.MAX_SAFE_INTEGER)throw fail('condition_revision_exhausted');return n+1;};

/** Host-only qualified-source ingress. No HTTP request can enroll a source or
 * reach ingest. Configured bindings fix scope, evidence basis and severity cap;
 * the optional extension starts with no enabled source and causes no effects. */
export class ConditionService {
 #store;#bindings=new Map();#now;#retention;#capacity;#ordered;
 constructor({store,bindings=[],now=Date.now,eventRetention=500,maximumConditions=256,ordered=false}={}) {
  if(typeof ordered!=='boolean'||typeof now!=='function')throw fail('condition_configuration_invalid');
  this.#ordered=ordered;
  if(!store||!Array.isArray(bindings)||!Number.isInteger(eventRetention)||eventRetention<1||eventRetention>10000||!Number.isInteger(maximumConditions)||maximumConditions<1||maximumConditions>1000)throw fail('condition_configuration_invalid');
  this.#store=store;this.#now=now;this.#retention=eventRetention;this.#capacity=maximumConditions;
  for(const input of bindings) {
   const b=structuredClone(input),allowed=new Set(['bindingRef','sourceRef','worldRef','siteRef','zoneRef','eventClasses','maximumSeverity','basis','enabled','maximumFreshnessMs','maximumInputAgeMs']);
   if(!b||Object.keys(b).some(k=>!allowed.has(k))||['bindingRef','sourceRef','worldRef','siteRef','zoneRef'].some(k=>!ref(b[k]))||b.enabled!==true||!Array.isArray(b.eventClasses)||b.eventClasses.length<1||b.eventClasses.length>32||b.eventClasses.some(c=>!ref(c))||new Set(b.eventClasses).size!==b.eventClasses.length||!Object.hasOwn(rank,b.maximumSeverity)||!['observed','derived','synthetic'].includes(b.basis)||this.#bindings.has(b.bindingRef))throw fail('condition_binding_invalid');
   b.maximumFreshnessMs??=30000;b.maximumInputAgeMs??=10000;
   if(!Number.isInteger(b.maximumFreshnessMs)||b.maximumFreshnessMs<1||b.maximumFreshnessMs>300000||!Number.isInteger(b.maximumInputAgeMs)||b.maximumInputAgeMs<1||b.maximumInputAgeMs>30000)throw fail('condition_binding_invalid');
   this.#bindings.set(b.bindingRef,{...b,digest:hash(b)});
  }
 }
 #projection(record,now,currentRevision=record.revision) {
  const {bindingRef:_bindingRef,bindingDigest:_bindingDigest,...condition}=record;
  return {...structuredClone(condition),freshness:condition.status==='expired'||Date.parse(condition.expiresAt)<=now?'expired':condition.revision<currentRevision||Date.parse(condition.freshUntil)<=now?'stale':'fresh'};
 }
 #state(state) {
  const s=state.urgentConditions??={version:1,sequence:0,conditions:{},events:[],dedup:{},acknowledgments:{}};
  if(![1,2].includes(s.version)||!Number.isSafeInteger(s.sequence)||s.sequence<0||!s.conditions||Array.isArray(s.conditions)||!Array.isArray(s.events)||!s.dedup||Array.isArray(s.dedup)||!s.acknowledgments||Array.isArray(s.acknowledgments)||Object.keys(s.conditions).length>1000||s.events.length>10000||Object.keys(s.dedup).length>5000||Object.keys(s.acknowledgments).length>5000)throw fail('condition_custody_invalid',503);
  if(s.version===1&&(s.retiredEvents!==undefined||s.retired!==undefined||s.replay!==undefined||s.prunedThrough!==undefined))throw fail('condition_custody_invalid',503);
  if(s.version===2){
   if(!s.retired||!s.replay||!s.retiredEvents||Object.keys(s.retiredEvents).length>65536||[s.retired,s.replay,s.retiredEvents].some(value=>typeof value!=='object'||Array.isArray(value))||
      !Number.isSafeInteger(s.prunedThrough)||s.prunedThrough<0||s.prunedThrough>s.sequence||
      Object.keys(s.retired).length>65536||Object.keys(s.replay).length>1024)throw fail('condition_custody_invalid',503);
   for(const [key,value] of Object.entries(s.replay)){
    if(!checksum(key)||!value||!positive(value.throughSourceRevision)||!checksum(value.proofDigest)||!checksum(value.bindingDigest))throw fail('condition_custody_invalid',503);
   }
   for(const [id,source] of Object.entries(s.retiredEvents))
    if(!checksum(id)||!checksum(source)||!Object.hasOwn(s.replay,source)||Object.hasOwn(s.dedup,id))throw fail('condition_custody_invalid',503);
   for(const [key,row] of Object.entries(s.retired)){
    if(!/^pwce:condition:[a-f0-9]{64}$/.test(key)||Object.hasOwn(s.conditions,key)||!row||
       !positive(row.revision)||!positive(row.sourceRevision)||!checksum(row.sourceKey)||
       !(s.replay[row.sourceKey]?.throughSourceRevision>=row.sourceRevision))throw fail('condition_custody_invalid',503);
   }
  }
  const validRecord=c=>c&&validCondition(this.#projection(c,this.#now()))&&ref(c.bindingRef)&&/^[a-f0-9]{64}$/.test(c.bindingDigest)&&Date.parse(c.freshUntil)<=Date.parse(c.expiresAt)&&((c.status==='open'&&['open','update'].includes(c.transition))||(c.status==='resolved'&&c.transition==='resolve')||(c.status==='expired'&&c.transition==='expire'));
  for(const [key,c]of Object.entries(s.conditions))if(!validRecord(c)||key!==c.conditionRef)throw fail('condition_custody_invalid',503);
  let previous=0;for(const event of s.events){const latest=s.conditions[event?.condition?.conditionRef];if(!event||!Number.isSafeInteger(event.cursor)||event.cursor<1||previous&&event.cursor!==previous+1||event.cursor>s.sequence||!validRecord(event.condition)||!latest||event.condition.revision>latest.revision||['sourceRef','worldRef','siteRef','zoneRef','eventClass','bindingRef','bindingDigest'].some(k=>event.condition[k]!==latest[k]))throw fail('condition_custody_invalid',503);previous=event.cursor;}
  if(s.events.length?previous!==s.sequence||s.events[0].cursor<=(s.prunedThrough??0):s.sequence!==(s.prunedThrough??0))throw fail('condition_custody_invalid',503);
  for(const [key,d]of Object.entries(s.dedup))if(!/^[a-f0-9]{64}$/.test(key)||!d||!/^[a-f0-9]{64}$/.test(d.digest)||!Object.hasOwn(s.conditions,d.conditionRef)||
    d.sourceRevision!==undefined&&(!positive(d.sourceRevision)||d.sourceRevision>s.conditions[d.conditionRef].sourceRevision))
    throw fail('condition_custody_invalid',503);
  for(const [key,a]of Object.entries(s.acknowledgments))if(!/^[a-f0-9]{64}$/.test(key)||!a||(!Object.hasOwn(s.conditions,a.conditionRef)&&!Object.hasOwn(s.retired??{},a.conditionRef))||!Number.isSafeInteger(a.revision)||a.revision<1||a.revision>(s.conditions[a.conditionRef]??s.retired[a.conditionRef]).revision||!Number.isFinite(Date.parse(a.acknowledgedAt)))throw fail('condition_custody_invalid',503);
  return s;
 }
 #append(s,record) {
  s.sequence=increment(s.sequence);s.conditions[record.conditionRef]=record;
  s.events.push({cursor:s.sequence,condition:structuredClone(record)});
  if(s.events.length>this.#retention)s.events.splice(0,s.events.length-this.#retention);
 }
 #expire(s,worldRef,now) {
  for(const c of Object.values(s.conditions)) {
   if(c.status!=='open')continue;
   const binding=this.#bindings.get(c.bindingRef),unavailable=!binding||binding.digest!==c.bindingDigest||worldRef!==c.worldRef;
   if(Date.parse(c.expiresAt)>now&&!unavailable)continue;
   const next={...c,revision:increment(c.revision),status:'expired',transition:'expire',updatedAt:new Date(now).toISOString()};
   if(unavailable)next.qualification={...c.qualification,state:'unavailable',confidence:null,limitations:['The original configured source binding is unavailable or changed.']};
   this.#append(s,next);
  }
 }
 /** Host-only lifecycle. Bind ingress after validating the store and existing
  * ownership. A restarted connector cannot declare old observations fresh. */
 async recover(siteRefs){
  const result=await writeState(this.#store,state=>{
   if(!Array.isArray(siteRefs)||[...this.#bindings.values()].some(b=>b.worldRef!==state.worldRef||!siteRefs.includes(b.siteRef)))
    throw fail('condition_binding_invalid',422);
   const now=this.#now(),s=this.#state(state);
   this.#expire(s,state.worldRef,now);
   for(const b of this.#bindings.values())this.#suspend(s,b,now);
   return {sequence:s.sequence,conditions:Object.keys(s.conditions).length};
  });
  return result.result;
 }
 #suspend(s,binding,now){
  for(const c of Object.values(s.conditions)){
   if(c.status!=='open'||c.bindingDigest!==binding.digest||c.qualification.state==='unavailable')continue;
   this.#append(s,{...c,transition:'update',revision:increment(c.revision),updatedAt:new Date(now).toISOString(),
    qualification:{...c.qualification,state:'unavailable',confidence:null,limitations:['This source is offline. A new reading is required.']}});
  }
 }
 async suspend(bindingRef){
  const binding=this.#bindings.get(bindingRef);
  if(!binding)throw fail('condition_source_not_authorized',403);
  return writeState(this.#store,state=>{
   const now=this.#now(),s=this.#state(state);this.#expire(s,state.worldRef,now);
   this.#suspend(s,binding,now);
  });
 }
 /** An operator-bound, ordered source can attest its durable replay floor.
  * This is never available through HTTP. v2 retains terminal identities and
  * exact receipts. A v1-only writer must refuse a compacted store. */
 async checkpoint(bindingRef,proof,{current=()=>true}={}){
  const binding=this.#bindings.get(bindingRef);
  if(!this.#ordered||!binding||!proof||Object.keys(proof).sort().join()!=='proofRef,throughSourceRevision'||
     !positive(proof.throughSourceRevision)||!ref(proof.proofRef)||typeof current!=='function')
    throw fail('condition_boundary_invalid',422);
  const {throughSourceRevision:floor}=proof,key=bindingKey(binding),proofDigest=hash(proof);
  const result=await writeState(this.#store,state=>{
   if(current()!==true||state.worldRef!==binding.worldRef)throw fail('condition_boundary_unavailable',503);
   const s=this.#state(state),prior=s.replay?.[key];
   const records=Object.values(s.conditions).filter(c=>c.bindingDigest===binding.digest);
   const highest=Math.max(prior?.throughSourceRevision??0,...records.map(c=>c.sourceRevision));
   if(floor>highest||floor<(prior?.throughSourceRevision??0))throw fail('condition_boundary_invalid');
   if(prior?.throughSourceRevision===floor){
    if(prior.proofDigest!==proofDigest||prior.bindingDigest!==binding.digest)throw fail('condition_boundary_conflict');
    return {retired:0,reclaimedEvents:0,throughSourceRevision:floor};
   }
   this.#expire(s,state.worldRef,this.#now());
   const retired=new Set(records.map(c=>s.conditions[c.conditionRef]).filter(c=>c.status!=='open'&&c.sourceRevision<=floor).map(c=>c.conditionRef));
   const reclaim=Object.entries(s.dedup).filter(([,d])=>s.conditions[d.conditionRef].bindingDigest===binding.digest&&
     (retired.has(d.conditionRef)||d.sourceRevision<=floor));
   if(Object.keys(s.retired??{}).length+retired.size>65536||Object.keys(s.retiredEvents??{}).length+reclaim.length>65536||
      (!prior&&Object.keys(s.replay??{}).length>=1024))throw fail('condition_capacity_exceeded',503);
   if(s.version===1)Object.assign(s,{version:2,replay:{},retired:{},retiredEvents:{},prunedThrough:0});
   s.replay[key]={throughSourceRevision:floor,proofDigest,bindingDigest:binding.digest};
   for(const [id]of reclaim){s.retiredEvents[id]=key;delete s.dedup[id];}
   // Evict a prefix only. Consumers below it must establish a new baseline.
   for(const {condition,cursor} of s.events)if(retired.has(condition.conditionRef))s.prunedThrough=cursor;
   s.events=s.events.filter(e=>e.cursor>s.prunedThrough);
   for(const id of retired){
    const {revision,sourceRevision}=s.conditions[id];
    s.retired[id]={revision,sourceRevision,sourceKey:key};
    delete s.conditions[id];
   }
   if(current()!==true)throw fail('condition_boundary_unavailable',503);
   return {retired:retired.size,reclaimedEvents:reclaim.length,throughSourceRevision:floor};
  });
  return result.result;
 }
 async ingest(bindingRef,input,{current=()=>true}={}) {
  if(typeof current!=='function'||current()!==true)throw fail('condition_source_unavailable',503);
  if(!validInput(input))throw fail('condition_input_invalid',422);
  input=structuredClone(input);const binding=this.#bindings.get(bindingRef);
  if(!binding)throw fail('condition_source_not_authorized',403);
  const result=await writeState(this.#store, state=>{
   const now=this.#now(),s=this.#state(state);this.#expire(s,state.worldRef,now);
   if(current()!==true)throw fail('condition_source_unavailable',503);
   if(binding.worldRef!==state.worldRef||!binding.eventClasses.includes(input.eventClass)||rank[input.severity]>rank[binding.maximumSeverity])throw fail('condition_source_not_authorized',403);
   const identity='pwce:condition:'+hash([binding.sourceRef,binding.worldRef,binding.siteRef,binding.zoneRef,input.conditionKey]);
   const eventKey=hash([binding.sourceRef,bindingRef,input.eventRef]),digest=hash(input),seen=s.dedup[eventKey];
   if(seen){if(seen.digest!==digest||seen.conditionRef!==identity)throw fail('condition_event_identity_conflict');return {duplicate:true,condition:this.#projection(s.conditions[identity],now)};}
   if(s.retired&&Object.hasOwn(s.retired,identity))throw fail('condition_terminal');
   const key=bindingKey(binding),floor=s.replay?.[key]?.throughSourceRevision??0;
   if(this.#ordered||floor){
    const highest=Object.values(s.conditions).reduce((n,c)=>c.sourceRef===binding.sourceRef&&c.worldRef===binding.worldRef&&
      c.siteRef===binding.siteRef&&c.zoneRef===binding.zoneRef?Math.max(n,c.sourceRevision):n,floor);
    if(input.sourceRevision<=highest)throw fail('condition_source_revision_stale');
   }
   if(s.retiredEvents&&Object.hasOwn(s.retiredEvents,eventKey))throw fail('condition_event_retired');
   const at=Date.parse(input.occurredAt),fresh=Date.parse(input.freshUntil),expires=Date.parse(input.expiresAt);
   if(at>now+500||now-at>binding.maximumInputAgeMs||fresh<=now||fresh<at||fresh>now+binding.maximumFreshnessMs||expires<fresh||expires>now+86400000)throw fail('condition_input_stale',422);
   const prior=s.conditions[identity];
   if(prior&&(prior.sourceRef!==binding.sourceRef||prior.bindingDigest!==binding.digest||prior.eventClass!==input.eventClass))throw fail('condition_identity_conflict');
   if(prior&&input.sourceRevision<=prior.sourceRevision)throw fail('condition_source_revision_stale');
   if(prior&&prior.status!=='open')throw fail('condition_terminal');
   if(prior?input.transition==='open':input.transition!=='open')throw fail('condition_transition_invalid');
   if(!prior&&Object.keys(s.conditions).length>=this.#capacity||Object.keys(s.dedup).length>=5000)throw fail('condition_capacity_exceeded',503);
   const time=new Date(now).toISOString();
   const condition={conditionRef:identity,revision:prior?increment(prior.revision):1,sourceRef:binding.sourceRef,worldRef:binding.worldRef,siteRef:binding.siteRef,zoneRef:binding.zoneRef,eventClass:input.eventClass,sourceRevision:input.sourceRevision,status:input.transition==='resolve'?'resolved':'open',transition:input.transition,severity:input.severity,summary:input.summary,occurredAt:input.occurredAt,receivedAt:time,updatedAt:time,freshUntil:input.freshUntil,expiresAt:input.expiresAt,basis:binding.basis,qualification:input.qualification,bindingRef,bindingDigest:binding.digest};
   if(current()!==true)throw fail('condition_source_unavailable',503);
   this.#append(s,condition);s.dedup[eventKey]={digest,conditionRef:identity,sourceRevision:input.sourceRevision};
   return {duplicate:false,condition:this.#projection(condition,now)};
  });
  return result.result;
 }
 async request(request,{principalRef,assertCurrent}={}) {
  if(!validRequest(request)||!ref(principalRef)||typeof assertCurrent!=='function')throw fail('condition_request_invalid',422);
  request=structuredClone(request);
  const result=await writeState(this.#store, state=>{
   assertCurrent(state);const now=this.#now(),s=this.#state(state);this.#expire(s,state.worldRef,now);
   const matches=c=>c.worldRef===request.worldRef&&c.siteRef===request.siteRef&&(!request.sourceRef||c.sourceRef===request.sourceRef)&&(!request.zoneRef||c.zoneRef===request.zoneRef);
   const response={profileId:urgentConditionContracts.profileId,profileVersion:urgentConditionContracts.profileVersion,operation:request.operation,status:'ok',evaluatedAt:new Date(now).toISOString(),conditions:[],nextCursor:s.sequence,hasMore:false,resyncReason:null,acknowledgment:null};
   if(request.operation==='snapshot') {
    response.conditions=Object.values(s.conditions).filter(matches).sort((a,b)=>a.conditionRef.localeCompare(b.conditionRef)).map(c=>this.#projection(c,now));
    if(response.conditions.length>100)throw fail('condition_snapshot_limit',413);
   } else if(request.operation==='changes') {
    const floor=s.events[0]?.cursor??s.sequence+1;
    if(request.afterCursor>s.sequence||request.afterCursor<floor-1){response.status='resyncRequired';response.resyncReason=request.afterCursor>s.sequence?'cursorAhead':'cursorExpired';}
    else {
     const selected=s.events.filter(e=>e.cursor>request.afterCursor&&matches(e.condition)),page=selected.slice(0,request.limit??100);
     response.conditions=page.map(e=>this.#projection(e.condition,now,s.conditions[e.condition.conditionRef].revision));response.hasMore=selected.length>page.length;
     if(response.hasMore)response.nextCursor=page.at(-1).cursor;
    }
   } else {
    const condition=s.conditions[request.conditionRef];
    if(!condition||!matches(condition))throw fail('condition_not_found',404);
    if(condition.revision!==request.revision)throw fail('condition_revision_conflict');
    const key=hash([principalRef,request.worldRef,request.siteRef,request.assistantRef,request.endpointRef,request.participantRefs,request.audienceRef,request.conditionRef]);
    const old=s.acknowledgments[key];
    if(!old&&Object.keys(s.acknowledgments).length>=5000)throw fail('condition_capacity_exceeded',503);
    response.acknowledgment=old?.revision===request.revision?old:{conditionRef:condition.conditionRef,revision:condition.revision,acknowledgedAt:new Date(now).toISOString()};
    s.acknowledgments[key]=response.acknowledgment;
   }
   assertCurrent(state);return response;
  });
  return result.result;
 }
}
