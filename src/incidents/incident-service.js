import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {incidentResponseSchema} from '../gateway/incident-contracts.js';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,unlinkSync,realpathSync,lstatSync,openSync,closeSync,fsyncSync,readdirSync} from 'node:fs';
import {resolve,join,dirname,sep} from 'node:path';
const hash=value=>createHash('sha256').update(value).digest('hex'),ref=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value);
const ajv=new Ajv({strict:true});addFormats(ajv);const validIncident=ajv.compile(incidentResponseSchema.properties.incidents.items);
const uuid='[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}',incidentRef=new RegExp('^pwce:incident:'+uuid+'$');
const zoneKey=value=>JSON.stringify([value.siteRef,value.zoneRef]);
function configuredZones(zones){
 const result=new Map();
 if(!Array.isArray(zones)||zones.length>200)throw fail('incident_zone_invalid');
 for(const z of zones){
  if(!ref(z.zoneRef)||!ref(z.siteRef)||z.enabled!==true||z.observationAuthorized!==true||z.recordingAuthorized!==true||!Array.isArray(z.eventClasses)||!z.eventClasses.length||z.eventClasses.some(c=>!ref(c))||result.has(zoneKey(z)))throw fail('incident_zone_invalid');
  const policy={preRollSeconds:30,postRollSeconds:60,maxSegmentSeconds:300,retentionDays:30,...z.policy};
  if(!Number.isInteger(policy.preRollSeconds)||policy.preRollSeconds<0||policy.preRollSeconds>120||!Number.isInteger(policy.postRollSeconds)||policy.postRollSeconds<1||policy.postRollSeconds>300||!Number.isInteger(policy.maxSegmentSeconds)||policy.maxSegmentSeconds<policy.preRollSeconds+policy.postRollSeconds||policy.maxSegmentSeconds>900||!Number.isInteger(policy.retentionDays)||policy.retentionDays<1||policy.retentionDays>30)throw fail('incident_policy_invalid');
  if(z.quotaBytes!==undefined&&(!Number.isSafeInteger(z.quotaBytes)||z.quotaBytes<1024||z.quotaBytes>1024**4))throw fail('incident_quota_invalid');
  const value={...structuredClone(z),policy};
  value.policyFence=hash(JSON.stringify(value));result.set(zoneKey(z),value);
 }
 return result;
}
const maxMedia=64*1024*1024,mimes=new Set(['image/png','image/jpeg','video/mp4','video/webm']);
const fail=(code,message=code)=>Object.assign(new Error(message),{code});
// Keep the v1 wire fields and store any uncovered interval as the difference
// between the approved window and the single retained continuous run.
function coverage(incident,media,gaps,zone){
 const start=Date.parse(media.actualStart),end=Date.parse(media.actualEnd);
 const from=Date.parse(incident.windowStart),to=Date.parse(incident.windowEnd);
 const still=media.mime.startsWith('image/');
 if(!Number.isFinite(start)||!Number.isFinite(end)||start<from||end>to||
    (still?start!==end:start>=end)||gaps!==undefined&&(!Array.isArray(gaps)||gaps.length!==0))
  throw fail('recorder_coverage_invalid');
 const notes=[];
 if(start>from)notes.push('Recorder did not supply the full requested pre-roll.');
 if(end<to)notes.push('Recorder did not supply the full requested post-trigger window.');
 if(zone?.sourceRevision!==undefined){
  const source=zone.sourceRevision;
  if(!(Number.isSafeInteger(source)&&source>0||typeof source==='string'&&/^legacy\.[a-f0-9]{32}$/.test(source))||
     !Number.isSafeInteger(zone.revision)||zone.revision<1)throw fail('recorder_coverage_invalid');
  notes.push('Source revision '+source+', policy revision '+zone.revision+'.');
 }
 return notes;
}
function failureNote(error){
 switch(error?.code){
  case 'recorder_quota_exceeded':return 'Recorder output exceeded the storage quota.';
  case 'recorder_coverage_invalid':return 'Reported coverage did not match a single interval inside the approved window.';
  case 'RECORDER_EVIDENCE_UNAVAILABLE':return 'No continuous coverage or eligible still was available for this event.';
  case 'RECORDER_ENCODING_CANCELLED':
  case 'recorder_cancelled':return 'Retention was interrupted before the media was saved.';
  case 'RECORDER_ENCODING_BUSY':return 'The encoder was already processing another event.';
  case 'RECORDING_RETENTION_DENIED':
  case 'RECORDING_POLICY_CHANGED':return 'Permission or source revision changed before retention finished.';
  default:return 'Recorder retention failed. No verified evidence is available.';
 }
}
function atomic(path,value){
 const temp=path+'.'+randomUUID()+'.tmp';let fd;
 try{fd=openSync(temp,'wx',0o600);writeFileSync(fd,value);fsyncSync(fd);closeSync(fd);fd=undefined;renameSync(temp,path);const directory=openSync(dirname(path),'r');try{fsyncSync(directory);}finally{closeSync(directory);}}
 finally{if(fd!==undefined)closeSync(fd);if(existsSync(temp))unlinkSync(temp);}
}
// The recorder is a configured local/NVR adapter. No camera enrollment or activation API exists here.
export class IncidentService{
 #zoneQuotas=new Map();
 #directory;#state;#recorder;#zones;#now;#quota;#timer;#busy=new Map();#closed=false;#fault=false;#policySource;#unsubscribePolicy;#policyEpoch=0;
 constructor({directory,recorder=null,zones=[],quotaBytes,now=Date.now,automatic=true}={}){
  if(!directory||!Number.isSafeInteger(quotaBytes)||quotaBytes<1024||quotaBytes>1024**4)throw fail('incident_configuration_invalid');
  mkdirSync(directory,{recursive:true,mode:0o700});this.#directory=realpathSync(directory);for(let p=this.#directory;;p=dirname(p)){if(existsSync(join(p,'.git')))throw fail('incident_custody_must_be_outside_git');if(dirname(p)===p)break;}
  this.#quota=quotaBytes;this.#now=now;this.#recorder=recorder;this.#zones=configuredZones(zones);
  const lock=join(this.#directory,'writer.lock');if(existsSync(lock)){let pid;try{pid=Number(readFileSync(lock,'utf8'));if(!Number.isInteger(pid)||pid<1)throw fail('incident_writer_lock_invalid');process.kill(pid,0);throw fail('incident_writer_active');}catch(error){if(error.code!=='ESRCH')throw error;unlinkSync(lock);}}writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600});
  try{
   const path=join(this.#directory,'incidents.json');
   if(existsSync(path)&&(lstatSync(path).isSymbolicLink()||!lstatSync(path).isFile()||lstatSync(path).size>4*1024*1024))throw fail('incident_custody_invalid');
   this.#state=existsSync(path)?JSON.parse(readFileSync(path,'utf8')):{version:1,incidents:[],events:{}};
   if(this.#state.version!==1||!Array.isArray(this.#state.incidents)||this.#state.incidents.length>2000||!this.#state.events||typeof this.#state.events!=='object'||Array.isArray(this.#state.events)||Object.keys(this.#state.events).length>10000)throw fail('incident_custody_invalid');
   const ids=new Set();for(const i of this.#state.incidents){
    if(i.policyFence!==undefined&&!/^[a-f0-9]{64}$/.test(i.policyFence)||!validIncident(this.#projection(i))||!incidentRef.test(i.evidenceRef)||ids.has(i.evidenceRef)||!ref(i.siteRef)||!ref(i.zoneRef)||!ref(i.eventClass)||!Number.isInteger(i.attempts)||i.attempts<0||i.attempts>3||(i.state==='ready')!==!!i.media||Date.parse(i.windowStart)>Date.parse(i.windowEnd)||Date.parse(i.lastTriggerAt)<Date.parse(i.occurredAt)||i.media&&(Date.parse(i.media.actualStart)>Date.parse(i.media.actualEnd)||i.media.bytes>maxMedia))throw fail('incident_custody_invalid');
    ids.add(i.evidenceRef);
   }
   for(const [id,e]of Object.entries(this.#state.events))if(!ref(id)||!e||!ids.has(e.evidenceRef)||!/^[a-f0-9]{64}$/.test(e.digest))throw fail('incident_custody_invalid');
   let interrupted=false;
   for(const item of this.#state.incidents){
    if(item.state!=='pending')continue;
    item.state='failed';item.limitations=['Recording was interrupted. Review the current policy before retrying.'];
    interrupted=true;
   }
   if(interrupted)this.#save();
   this.expire();let used=this.#state.incidents.reduce((sum,i)=>sum+(i.media?.bytes??0),0);for(const i of this.#state.incidents.filter(i=>i.state==='ready').sort((a,b)=>a.occurredAt.localeCompare(b.occurredAt))){if(used<=this.#quota)break;used-=i.media.bytes;i.media=null;i.state='expired';i.limitations=['Capacity quota reached.'];this.#save();}this.#purge();this.configureZones(zones);
  }catch(error){unlinkSync(lock);throw error;}
  if(automatic){this.#timer=setInterval(()=>void this.tick().catch(()=>{this.#fault=true;}),500);this.#timer.unref();}
 }
 // Deployment-only enrollment updates, never a camera-activation API.
 configureZones(zones){
  if(this.#policySource)throw fail('incident_policy_owned');
  this.#configure(zones,zones);
 }
 #configure(zones,policies){
  this.#ensure();
  const next=configuredZones(zones);
  const quotas=new Map();
  for(const record of policies){
   if(record.quotaBytes===undefined)continue;
   if(!Number.isSafeInteger(record.quotaBytes)||record.quotaBytes<1024||record.quotaBytes>1024**4)throw fail('incident_quota_invalid');
   quotas.set(zoneKey(record),record.quotaBytes);
  }
  this.#zoneQuotas=quotas;
  this.#zones=next;let changed=false;
  for(const i of this.#state.incidents)if(i.state==='pending'){
   const zone=next.get(zoneKey(i));
   if(!zone||zone.policyFence!==i.policyFence){this.#busy.get(i.evidenceRef)?.abort();i.state='failed';i.limitations=['Recording policy changed. Pending evidence was cancelled.'];changed=true;}
  }
  if(changed)this.#save();this.#enforceQuota();
 }
 #enforceQuota(incomingZone=null,incomingBytes=0){
  const expireOldest=(matches,limit,extra)=>{
   const ready=this.#state.incidents.filter(i=>i.state==='ready'&&matches(i)).sort((a,b)=>a.occurredAt.localeCompare(b.occurredAt));
   let used=ready.reduce((sum,i)=>sum+i.media.bytes,0);
   for(const i of ready){if(used+extra<=limit)break;used-=i.media.bytes;i.media=null;i.state='expired';i.limitations=['Capacity quota reached.'];this.#save();this.#purge();}
  };
  for(const [key,limit]of this.#zoneQuotas)expireOldest(i=>zoneKey(i)===key,limit,incomingZone===key?incomingBytes:0);
  expireOldest(()=>true,this.#quota,incomingBytes);
 }
 async followRecordingPolicies(policySource){
  this.#ensure();if(this.#policySource||typeof policySource?.runtimeSnapshot!=='function'||typeof policySource?.subscribeRuntime!=='function')throw fail('incident_policy_source_invalid');
  this.#policySource=policySource;
  this.#unsubscribePolicy=policySource.subscribeRuntime(records=>{this.#policyEpoch++;this.#applyPolicies(records);});
  await this.#refreshPolicies();
 }
 #applyPolicies(records){
  if(this.#closed||this.#fault)return;
  const policies=Array.isArray(records)?records:[];
  // Effective storage limits apply even while collection is disabled.
  try{
   const active=policies.filter(r=>r.observationAllowed===true&&r.recordingAllowed===true&&r.sourceAvailable===true&&
    Number.isSafeInteger(r.revision)&&r.revision>0&&
    (Number.isSafeInteger(r.sourceRevision)&&r.sourceRevision>0||/^legacy\.[a-f0-9]{32}$/.test(r.sourceRevision))&&
    r.quotaBytes!==undefined);
   this.#configure(active.map(r=>({...r,enabled:true,observationAuthorized:true,recordingAuthorized:true})),policies);
  }catch(error){this.#configure([],[]);throw error;}
 }
 async #refreshPolicies(){
  const epoch=this.#policyEpoch;
  try{const records=await this.#policySource.runtimeSnapshot();if(epoch===this.#policyEpoch)this.#applyPolicies(records);}
  catch(error){this.#applyPolicies(null);throw error;}
 }
 #save(){try{const value=JSON.stringify(this.#state);if(Buffer.byteLength(value)>4*1024*1024)throw fail('incident_metadata_limit');atomic(join(this.#directory,'incidents.json'),value);}catch(error){this.#fault=true;for(const c of this.#busy.values())c.abort();throw error;}}
 #ensure(){if(this.#closed||this.#fault)throw fail('incident_custody_unavailable');}
 status(){return {available:!this.#closed&&!this.#fault,recorderConfigured:!!this.#recorder,enrolledZones:this.#zones.size,pending:this.#state.incidents.filter(i=>i.state==='pending').length};}
 #file(id){if(!incidentRef.test(id))throw fail('incident_reference_invalid');return join(this.#directory,id.slice('pwce:incident:'.length)+'.media');}
 #projection(i){const {attempts:_attempts,policyFence:_policyFence,...value}=i;return structuredClone(value);}
 trigger({eventRef,siteRef,zoneRef,eventClass,occurredAt,summary}){
  this.#ensure();const zone=this.#zones.get(zoneKey({siteRef,zoneRef})),at=Date.parse(occurredAt),now=this.#now();if(!zone||zone.siteRef!==siteRef||!zone.eventClasses.includes(eventClass)||!ref(eventRef)||!Number.isFinite(at)||at>now+500||now-at>10000||typeof summary!=='string'||summary.length<1||summary.length>1024)throw fail('incident_trigger_not_admitted');
  const digest=hash(JSON.stringify({siteRef,zoneRef,eventClass,occurredAt,summary})),prior=Object.hasOwn(this.#state.events,eventRef)?this.#state.events[eventRef]:undefined;if(prior){if(prior.digest!==digest)throw fail('incident_event_identity_conflict');return this.get(prior.evidenceRef,[siteRef]);}
  this.expire();if(this.#state.incidents.length>=2000||Object.keys(this.#state.events).length>=10000)throw fail('incident_capacity_exceeded');
  const p=zone.policy,end=at+p.postRollSeconds*1000;let i=this.#state.incidents.find(i=>i.state==='pending'&&!this.#busy.has(i.evidenceRef)&&i.siteRef===siteRef&&i.zoneRef===zoneRef&&i.eventClass===eventClass&&at<=Date.parse(i.windowEnd)&&Math.max(Date.parse(i.windowEnd),end)-Math.min(Date.parse(i.windowStart),at-p.preRollSeconds*1000)<=p.maxSegmentSeconds*1000);
  if(i){i.windowStart=new Date(Math.min(Date.parse(i.windowStart),at-p.preRollSeconds*1000)).toISOString();i.lastTriggerAt=new Date(Math.max(Date.parse(i.lastTriggerAt),at)).toISOString();i.windowEnd=new Date(Math.max(Date.parse(i.windowEnd),end)).toISOString();}
  else{i={evidenceRef:'pwce:incident:'+randomUUID(),siteRef,zoneRef,eventClass,state:'pending',occurredAt,lastTriggerAt:occurredAt,windowStart:new Date(at-p.preRollSeconds*1000).toISOString(),windowEnd:new Date(end).toISOString(),expiresAt:new Date(at+p.retentionDays*86400000).toISOString(),summary,media:null,limitations:[],attempts:0,policyFence:zone.policyFence};this.#state.incidents.push(i);}
  Object.defineProperty(this.#state.events,eventRef,{value:{digest,evidenceRef:i.evidenceRef},enumerable:true,writable:true,configurable:true});this.#save();return this.#projection(i);
 }
 #verified=new Map();
 #quarantined=new Set();
 #read(i,includeBytes=false){
  const id=i.evidenceRef;
  if(this.#quarantined.has(id))throw fail('incident_media_integrity');
  let bytes;
  try{
   const path=this.#file(id);
   const info=lstatSync(path,{bigint:true});
   if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1n||info.size!==BigInt(i.media.bytes)||
      !realpathSync(path).startsWith(this.#directory+sep))throw fail('incident_media_integrity');
   const stamp=[info.dev,info.ino,info.ctimeNs,info.mtimeNs,info.size,i.media.sha256].join(':');
   if(!includeBytes&&this.#verified.get(id)===stamp)return;
   coverage(i,i.media);
   bytes=readFileSync(path);
   if(bytes.length!==i.media.bytes||hash(bytes)!==i.media.sha256)throw fail('incident_media_integrity');
   this.#verified.set(id,stamp);
   if(includeBytes)return {...i.media,bytes};
   bytes.fill(0);
  }catch{
   bytes?.fill(0);this.#quarantined.add(id);this.#verified.delete(id);
   throw fail('incident_media_integrity');
  }
 }
 #review(i){
  const item=this.#projection(i);
  if(item.state==='ready'){
   try{this.#read(item);}
   catch{
    item.state='failed';item.media=null;
    item.limitations=['The file is missing or failed its integrity check. Media is withheld.'];
   }
   if(Date.parse(item.expiresAt)<=this.#now()){
    item.state='expired';item.media=null;item.limitations=['Retention expired.'];
   }
  }
  return item;
 }
 list(siteRefs,limit=20){
  this.#ensure();
  if(!Array.isArray(siteRefs)||!Number.isInteger(limit)||limit<1||limit>50)throw fail('incident_query_invalid');
  this.expire();
  return this.#state.incidents.filter(i=>siteRefs.includes(i.siteRef)).sort((a,b)=>b.occurredAt.localeCompare(a.occurredAt))
   .slice(0,limit).map(i=>this.#review(i));
 }
 reviewWindow(siteRef){
  const items=this.list([siteRef]);
  const now=this.#now();
  let validForMs=2500;
  for(const item of items)if(item.state!=='expired')validForMs=Math.min(validForMs,Date.parse(item.expiresAt)-now);
  return {items,validForMs:Math.max(0,Math.floor(validForMs))};
 }
 #lookup(id,siteRefs){
  this.#ensure();this.expire();
  if(!Array.isArray(siteRefs))throw fail('incident_query_invalid');
  const item=this.#state.incidents.find(i=>i.evidenceRef===id&&siteRefs.includes(i.siteRef));
  if(!item)throw fail('incident_not_found');
  return item;
 }
 get(id,siteRefs){return this.#review(this.#lookup(id,siteRefs));}
 media(id,siteRefs){
  const item=this.#lookup(id,siteRefs);
  if(item.state!=='ready'||!item.media)throw fail('incident_media_'+item.state);
  const media=this.#read(item,true);
  if(Date.parse(item.expiresAt)<=this.#now()){
   media.bytes.fill(0);this.expire();throw fail('incident_media_expired');
  }
  return media;
 }
 #purge(){
  const keep=new Set(this.#state.incidents.filter(i=>i.state==='ready').map(i=>i.evidenceRef));
  for(const key of this.#verified.keys())if(!keep.has(key))this.#verified.delete(key);
  for(const key of this.#quarantined)if(!keep.has(key))this.#quarantined.delete(key);
  try{const retained=new Set(this.#state.incidents.filter(i=>i.state==='ready').map(i=>i.evidenceRef.slice('pwce:incident:'.length)+'.media'));
   for(const name of readdirSync(this.#directory))if((new RegExp('^'+uuid+'\\.media$').test(name)&&!retained.has(name))||new RegExp('^(incidents\\.json|'+uuid+'\\.media)\\.'+uuid+'\\.tmp$').test(name))unlinkSync(join(this.#directory,name));
  }catch(error){this.#fault=true;for(const c of this.#busy.values())c.abort();throw error;}
 }
 expire(){
  this.#ensure();const now=this.#now();let changed=false;
  for(const i of this.#state.incidents)if(Date.parse(i.expiresAt)<=now&&i.state!=='expired'){i.state='expired';i.media=null;i.limitations=['Retention expired.'];this.#busy.get(i.evidenceRef)?.abort();changed=true;}
  const keep=new Set(this.#state.incidents.filter(i=>i.state!=='expired'||now-Date.parse(i.expiresAt)<30*86400000).map(i=>i.evidenceRef));
  if(keep.size!==this.#state.incidents.length){this.#state.incidents=this.#state.incidents.filter(i=>keep.has(i.evidenceRef));for(const [id,e]of Object.entries(this.#state.events))if(!keep.has(e.evidenceRef))delete this.#state.events[id];changed=true;}
  if(changed)this.#save();this.#purge();
 }
 async tick(){
  if(this.#closed||this.#fault)return;
  // Retention does not depend on a responsive policy source or recorder.
  this.expire();
  if(this.#policySource){
   try{await this.#refreshPolicies();}
   catch{if(!this.#closed&&!this.#fault)this.expire();return;}
   if(this.#closed||this.#fault)return;
   this.expire();
  }
  if(this.#busy.size)return;
  const i=this.#state.incidents.find(i=>i.state==='pending'&&Date.parse(i.windowEnd)<=this.#now());if(!i)return;if(i.attempts>=3){i.state='failed';i.limitations=['Recorder retry limit reached.'];this.#save();return;}i.attempts++;const zone=this.#zones.get(zoneKey(i));if(!zone||zone.policyFence!==i.policyFence||zone.siteRef!==i.siteRef||!zone.eventClasses.includes(i.eventClass)||!this.#recorder){i.state='failed';i.limitations=['No authorized recorder is configured.'];this.#save();return;}
  const controller=new AbortController();this.#busy.set(i.evidenceRef,controller);let timeout,result;try{this.#save();
   const expired=new Promise((_,reject)=>{controller.signal.addEventListener('abort',()=>reject(fail('recorder_cancelled')),{once:true});timeout=setTimeout(()=>{controller.abort();reject(fail('recorder_deadline'));},30000);});
   const retaining=Promise.resolve(this.#recorder.retain({idempotencyKey:i.evidenceRef,siteRef:i.siteRef,zoneRef:i.zoneRef,from:i.windowStart,to:i.windowEnd,policyRevision:zone.revision,sourceRevision:zone.sourceRevision,maximumBytes:Math.min(maxMedia,this.#quota,zone.quotaBytes??this.#quota),signal:controller.signal}));
   void retaining.then(result=>{if(controller.signal.aborted&&Buffer.isBuffer(result?.bytes))result.bytes.fill(0);},()=>{});
   result=await Promise.race([retaining,expired]);
   if(this.#policySource&&!controller.signal.aborted){
    await Promise.race([this.#refreshPolicies(),expired]);
    if(this.#zones.get(zoneKey(i))?.policyFence!==i.policyFence)controller.abort();
   }
   if(!this.#closed&&!this.#fault)this.expire();
   if(controller.signal.aborted||this.#closed||this.#fault||i.state!=='pending')throw fail('recorder_cancelled');
   const {bytes,mime,actualStart,actualEnd}=result??{};
   if(!Buffer.isBuffer(bytes)||bytes.length<1||!mimes.has(mime))throw fail('recorder_evidence_invalid');
   if(bytes.length>Math.min(maxMedia,this.#quota,zone.quotaBytes??this.#quota))throw fail('recorder_quota_exceeded');
   const media={sha256:hash(bytes),bytes:bytes.length,mime,actualStart,actualEnd};
   const limitations=coverage(i,media,result.gaps,zone);
   if(!validIncident({...this.#projection(i),state:'ready',media,limitations}))throw fail('recorder_coverage_invalid');
   this.#enforceQuota(zoneKey(i),bytes.length);
   if(Date.parse(i.expiresAt)<=this.#now()){this.expire();throw fail('recorder_cancelled');}
   atomic(this.#file(i.evidenceRef),bytes);
   if(Date.parse(i.expiresAt)<=this.#now()){this.expire();throw fail('recorder_cancelled');}
   i.media=media;i.state='ready';i.limitations=limitations;this.#save();
  }catch(error){
   if(!this.#closed&&!this.#fault&&i.state==='pending'){
    i.state='failed';i.limitations=[failureNote(error)];this.#save();
   }
  }finally{
   clearTimeout(timeout);this.#busy.delete(i.evidenceRef);
   if((i.state!=='ready'||controller.signal.aborted)&&Buffer.isBuffer(result?.bytes))result.bytes.fill(0);
  }
 }
 retry(id,siteRefs){const snapshot=this.get(id,siteRefs),i=this.#state.incidents.find(i=>i.evidenceRef===snapshot.evidenceRef);if(i.state!=='failed'||i.attempts>=3||this.#zones.get(zoneKey(i))?.policyFence!==i.policyFence)throw fail('incident_retry_unavailable');i.state='pending';i.limitations=[];this.#save();return this.#projection(i);}
 close(){if(this.#closed)return;this.#closed=true;clearInterval(this.#timer);this.#unsubscribePolicy?.();for(const c of this.#busy.values())c.abort();const lock=join(this.#directory,'writer.lock');if(existsSync(lock))unlinkSync(lock);}
}
