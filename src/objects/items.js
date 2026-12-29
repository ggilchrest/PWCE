import {randomUUID} from 'node:crypto';
import {integrityValue} from '../contract-foundation/contract-foundation.js';
import {reduceObservationTies} from '../domain/observation-compute.js';
import {qualifyProjection} from '../domain/observation-service.js';
import {readState} from '../runtime/storage-operations.js';
import {hash,integer,ref,requireCurrent,valid} from './boundary.js';

const normalize=label=>label.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim().replace(/(\p{L}{3,})s$/u,'$1');
const online=source=>['configured','available','online'].includes(source?.status);
const available=(grant,observation)=>grant.sources.includes(observation.sourceRef)&&
 grant.spaces.includes(observation.spaceRef)&&grant.siteRefs.includes(observation.siteRef);
const privateItem=(row,owner)=>row.owner===owner.owner&&row.item.siteRef===owner.subject.siteRef;

function similar(data,owner,label){
 const name=normalize(label);
 requireCurrent(name.length>0&&label===label.trim(),'invalid_item_label',422);
 return Object.values(data.items).filter(row=>privateItem(row,owner)&&normalize(row.item.label)===name)
  .map(row=>row.item).sort((a,b)=>a.itemRef.localeCompare(b.itemRef));
}
function selected(data,owner,id,revision){
 const record=data.items[id];
 requireCurrent(record&&privateItem(record,owner),'item_unavailable',404);
 requireCurrent(revision===undefined||record.item.revision===revision,'item_revision_changed',409);
 return record;
}

function reviewMatches(data,owner,input){
 const matches=similar(data,owner,input.label);
 if(input.itemRef!==null){
  requireCurrent(!input.createDistinct&&input.expectedRevision>0,'item_revision_changed',409);
  const prior=selected(data,owner,input.itemRef,input.expectedRevision);
  return {candidates:[prior.item],disposition:'approvalRequired'};
 }
 requireCurrent(input.expectedRevision===0,'item_revision_changed',409);
 requireCurrent(matches.length<8,'item_match_capacity',409);
 return {candidates:matches,disposition:matches.length&&!input.createDistinct?'clarify':'approvalRequired'};
}
// Identity and sightings have narrower disclosure than general ambient
// inputs. Use the existing PWCE tie and freshness rules on this selected
// private stream. Never publish the owner's labels to prepared world reads.
export class PhysicalItems {
 #ledger;
 #frames;
 #store;
 #now;
 constructor(store,ledger,frames,now){
  this.#store=store;this.#ledger=ledger;this.#frames=frames;this.#now=now;
 }
 async selections(owner){
  if(!owner.grant.capabilities.includes('item.lookup'))return [];
  owner.verify('item.lookup');
  const data=await this.#ledger.read();
  owner.verify('item.lookup');
  return Object.values(data.items).filter(row=>privateItem(row,owner)).map(row=>row.item);
 }
 async match(owner,{label}){
  owner.verify('item.lookup');
  const items=similar(await this.#ledger.read(),owner,label);
  owner.verify('item.lookup');
  return {candidates:items.slice(0,8),more:items.length>8};
 }
 async requireItem(owner,{itemRef,revision}){
  owner.verify('item.lookup');
  const row=selected(await this.#ledger.read(),owner,itemRef,revision);
  owner.verify('item.lookup');
  return row.item;
 }
 #basis(owner,input,record,source){
  const {basis}=input,siteRef=owner.subject.siteRef;
  let sighting,freshnessMs;
  if(basis.mediaRef){
   const frame=this.#frames.check(owner,basis);
   requireCurrent(frame.siteRef===siteRef&&frame.purpose==='enrollment');
   const {spaceRef,sourceRef,acquiredAt:occurredAt}=frame;
   sighting={siteRef,spaceRef,sourceRef,occurredAt,recordedAt:occurredAt,
    evidenceRef:'pwce:observation:'+hash([frame.integrity,siteRef,sourceRef,occurredAt]),
    basis:'observed',uncertainty:'unconfirmed'};
   freshnessMs=30000;
  }else{
   const payload=record?.payload;
   requireCurrent(record?.recordId===basis.evidenceRef&&record.recordKind==='observation'&&
    record.environment?.executionMode==='normal'&&payload?.siteRef===siteRef&&
    payload.property==='item.sighting'&&payload.quality==='nominal'&&ref(payload.value?.spaceRef)&&
    record.dataClassification==='private'&&record.integrity?.value===integrityValue(record)&&
    Date.parse(record.eventTime)<=this.#now()&&Date.parse(record.recordedAt)<=this.#now()&&
    Date.parse(record.eventTime)<=Date.parse(record.recordedAt),'item_evidence_unavailable',404);
   sighting={siteRef,spaceRef:payload.value.spaceRef,sourceRef:record.sourceId,evidenceRef:record.recordId,
    occurredAt:record.eventTime,recordedAt:record.recordedAt,basis:'observed',uncertainty:'reported'};
   freshnessMs=integer(payload.freshnessMs,1,86400000)?payload.freshnessMs:0;
  }
  requireCurrent(available(owner.grant,sighting)&&source?.siteRef===siteRef&&source.sourceRef===sighting.sourceRef&&
    integer(source.revision)&&online(source),'item_evidence_unavailable',404);
  return {sighting,freshnessMs,sourceRevision:source.revision};
 }
 async #readBasis(owner,input){
  const {basis}=input;
  const record=basis.mediaRef?null:this.#store.observation?await this.#store.observation(basis.evidenceRef):
   (await this.#store.load()).observations.find(r=>r.recordId===basis.evidenceRef);
  const sourceRef=basis.mediaRef?this.#frames.check(owner,basis).sourceRef:record?.sourceId;
  requireCurrent(ref(sourceRef),'item_evidence_unavailable',404);
  const state=await readState(this.#store,[],{sources:[sourceRef]});
  owner.verify('world.enrollItem');
  return this.#basis(owner,input,record,state.sources[sourceRef]);
 }
 async propose(owner,input){
  owner.verify('world.enrollItem');
  const basis=await this.#readBasis(owner,input);
  const selection=reviewMatches(await this.#ledger.read(),owner,input);
  owner.verify('world.enrollItem');
  return {...selection,basis};
 }
 // Re-evaluate the selected identities and source record inside the same
 // transaction as the final durable action result. No driver call here.
 commit(job,data,state,tx,final){
  const {owner,selection,input:{effect:{parameters:p}}}=job;
  owner.verify('world.enrollItem');
  const choice=reviewMatches(data,owner,p);
  requireCurrent(choice.disposition==='approvalRequired'&&hash(choice.candidates)===hash(selection.candidates),
   'item_revision_changed',409);
  const evidence=p.basis.mediaRef?null:tx?tx.observationById(p.basis.evidenceRef):
   state.observations.find(row=>row.recordId===p.basis.evidenceRef);
  const support=this.#basis(owner,p,evidence,state.sources[selection.basis.sighting.sourceRef]);
  requireCurrent(hash(support)===hash(selection.basis),'item_revision_changed',409);
  const itemRef=p.itemRef??'pwce:item:'+randomUUID();
  const item={itemRef,siteRef:owner.subject.siteRef,label:p.label,revision:p.expectedRevision+1};
  const previous=data.items[itemRef]?.history??[];
  requireCurrent(!previous.some(value=>value.sighting.evidenceRef===support.sighting.evidenceRef),
   'item_sighting_conflict',409);
  const history=[...previous,support].sort((a,b)=>a.sighting.occurredAt.localeCompare(b.sighting.occurredAt));
  // Retain the newest 32 sightings. Refuse a write that would silently
  // hide an equal-time conflict at the latest occurrence.
  const latest=history.at(-1).sighting.occurredAt;
  requireCurrent(history.filter(h=>h.sighting.occurredAt===latest).length<=8,'item_sighting_capacity',409);
  if(history.length>32)requireCurrent(history.at(0)!==support,'item_sighting_capacity',409);
  data.items[itemRef]={owner:owner.owner,item,history:history.slice(-32)};
  final.output={capability:'world.enrollItem',result:{item,sighting:support.sighting}};
 }
 async locate(owner,{itemRef,maxAgeMs}){
  owner.verify('item.lookup');
  const {item,history}=selected(await this.#ledger.read(),owner,itemRef);
  const sourceRefs=[...new Set(history.map(e=>e.sighting.sourceRef))];
  const {sources}=await readState(this.#store,[],{sources:sourceRefs});
  owner.verify('item.lookup');
  const at=this.#now();
  const answer={siteRef:item.siteRef,itemRef,revision:item.revision,evaluatedAt:new Date(at).toISOString(),
    validUntil:new Date(Math.min(owner.expires,at+5000)).toISOString()};
  const none=()=>({...answer,state:'unavailable',sightings:[],limitations:['No current authorized sighting is available.']});
  const support=history.filter(entry=>Date.parse(entry.sighting.occurredAt)<=at&&Date.parse(entry.sighting.recordedAt)<=at);
  if(!support.length)return none();
  const rows=support.map(entry=>({entry,eventTime:entry.sighting.occurredAt,payload:{value:entry.sighting.spaceRef}}));
  const {selected:selectedRow,values}=reduceObservationTies(rows);
  const latest=rows.filter(row=>row.eventTime===selectedRow.eventTime).map(r=>r.entry);
  if(latest.some(row=>!available(owner.grant,row.sighting)||sources[row.sighting.sourceRef]?.siteRef!==item.siteRef))
    return none();
  const first=selectedRow.entry.sighting;
  const freshness=Math.min(maxAgeMs,...latest.map(entry=>entry.freshnessMs));
  const basis=qualifyProjection({siteRef:first.siteRef,sourceRef:first.sourceRef,observationRef:first.evidenceRef,
    knowledgeState:values.size>1?'conflicted':'current',eventTime:first.occurredAt,freshnessMs:freshness,
    contradictions:[...values.values()].map(({entry})=>({observationRef:entry.sighting.evidenceRef,value:entry.sighting.spaceRef}))},
    new Date(at));
  const live=latest.every(entry=>online(sources[entry.sighting.sourceRef])&&
    sources[entry.sighting.sourceRef].revision===entry.sourceRevision);
  const expires=Date.parse(first.occurredAt)+freshness;
  const conflict=basis.knowledgeState==='conflicted';
  const fresh=basis.freshnessState==='current'&&at<expires&&live;
  const sightings=latest.map(({sighting})=>({...sighting,...(conflict?{uncertainty:'conflicting'}:{})}));
  const limitations=conflict?['Conflicting reports for the same occurrence. No single location is established.']:[];
  if(!fresh)limitations.push('Last known evidence only. The current location is not confirmed.');
  if(!live)limitations.push('The original source is offline or has changed.');
  if(fresh)answer.validUntil=new Date(Math.min(expires,Date.parse(answer.validUntil))).toISOString();
  const state=conflict?'conflicted':fresh?'current':'lastKnown';
  const result={...answer,state,sightings,limitations};
  requireCurrent(valid('item.locate.result',result),'object_custody_invalid',503);
  return result;
 }
}
