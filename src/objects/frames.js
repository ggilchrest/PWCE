import {createHash,randomUUID} from 'node:crypto';
import {objectBundle as bounds} from '../gateway/object-contracts.js';
import {requireCurrent,hash,valid} from './boundary.js';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export const scoreMeaning='Provider ranking for this frame only. A match is unconfirmed.';

export class Frames {
 #frames=new Map();
 #options;
 #catalog;
 #now;
 #pending=0;
 constructor(options,catalog,now){this.#options=options;this.#catalog=catalog;this.#now=now;}
 get size(){return this.#frames.size;}
 #drop(ref){
  const row=this.#frames.get(ref);
  if(!row)return;
  this.#frames.delete(ref);
  row.controller.abort();row.bytes.fill(0);
 }
 close(){for(const ref of this.#frames.keys())this.#drop(ref);}
 #guard(row){
  row.owner.verify('camera.captureFrame');
  this.#catalog.checkSource(row.owner,row.source,{held:true});
  requireCurrent(this.#now()<Date.parse(row.view.expiresAt)&&!row.controller.signal.aborted,
    'media_unavailable',404);
 }
 sweep(){
  for(const [ref,row]of this.#frames){
   try{this.#guard(row);}catch{this.#drop(ref);}
  }
 }
 #load(owner,input){
  const row=this.#frames.get(input.mediaRef);
  requireCurrent(row,'media_unavailable',404);
  requireCurrent(row.owner.binding===owner.binding);
  this.#guard(row);
  requireCurrent(row.view.purpose===input.purpose&&hash(row.view.use)===hash(input.use));
  if(digest(row.bytes)!==row.view.integrity){
   this.#drop(input.mediaRef);requireCurrent(false,'media_integrity_failed',409);
  }
  return row;
 }
 check(owner,input){return structuredClone(this.#load(owner,input).view);}
 release(owner,{mediaRef}){
  const row=this.#frames.get(mediaRef);
  if(row)requireCurrent(row.owner.binding===owner.binding);
  this.#drop(mediaRef);
  return {mediaRef,state:'released'};
 }
 async acquire({owner,source,purpose,use,signal,check,durationMs,progress,search=false}){
  requireCurrent(use.recipientRef===this.#options.recipientRef);
  requireCurrent(this.#frames.size+this.#pending<bounds.maximumTemporaryFrames,'media_capacity',429);
  this.#pending++;
  let raw;
  const started=this.#now();
  const current=()=>{
   signal.throwIfAborted();check();
   this.#catalog.checkSource(owner,source,{held:true});
  };
  try{
   current();this.#catalog.checkSource(owner,source);
   raw=await this.#options.capture({source:structuredClone(source),purpose,use:structuredClone(use),
    operation:search?'world.searchForObject':'camera.captureFrame',
    ownerBinding:owner.binding,durationMs,frameBudget:1,signal,assertCurrent:current});
   current();
   const acquired=Date.parse(raw?.acquiredAt),at=this.#now();
   requireCurrent(Buffer.isBuffer(raw?.bytes)&&raw.bytes.length>0&&raw.bytes.length<=bounds.maximumFrameBytes&&
    acquired>=started&&acquired<=at&&at-started<=durationMs,'object_source_unavailable',409);
   progress();
   const view={mediaRef:'pwce:frame:'+randomUUID(),siteRef:source.siteRef,sourceRef:source.sourceRef,
    spaceRef:source.spaceRef,ownerBinding:owner.binding,purpose,use:structuredClone(use),integrity:digest(raw.bytes),
    acquiredAt:new Date(acquired).toISOString(),
    expiresAt:new Date(Math.min(owner.expires,acquired+bounds.maximumMediaLifetimeMs)).toISOString(),
    limitations:['One temporary frame. No identity or presence is established.']};
   requireCurrent(valid('camera.captureFrame.output',view),'object_frame_invalid',409);
   const row={owner,source,view,controller:new AbortController(),bytes:Buffer.from(raw.bytes)};
   this.#frames.set(view.mediaRef,row);
   return structuredClone(view);
  }finally{
   if(Buffer.isBuffer(raw?.bytes))raw.bytes.fill(0);
   this.#pending--;
  }
 }
 async analyze({owner,input,signal,check,items,search=false}){
  owner.verify('vision.identifySubject');
  const row=this.#load(owner,input);
  requireCurrent(input.purpose==='identification');
  const local=AbortSignal.any([signal,row.controller.signal]);
  const verify=()=>{
   local.throwIfAborted();check();owner.verify('vision.identifySubject');this.#guard(row);
  };
  verify();
  const bytes=Buffer.from(row.bytes);
  const erase=()=>{bytes.fill(0);this.#drop(input.mediaRef);};
  local.addEventListener('abort',erase,{once:true});
  try{
   const guesses=await this.#options.identify({bytes,signal:local,recipientRef:input.use.recipientRef,
     purpose:search?'search':'identification',sourceRef:row.source.sourceRef,
     permittedItemRefs:items.map(item=>item.itemRef)});
   verify();
   requireCurrent(Array.isArray(guesses)&&guesses.length<=8,'interpretation_invalid',409);
   const seen=new Set();
   const candidates=guesses.map(guess=>{
    const item=items.find(entry=>entry.itemRef===guess?.itemRef);
    requireCurrent(item&&!seen.has(item.itemRef)&&Number.isFinite(guess.score)&&guess.score>=0&&guess.score<=1,
     'interpretation_invalid',409);
    seen.add(item.itemRef);
    const support=hash([row.view.integrity,row.view.acquiredAt,row.view.sourceRef,row.view.use.recipientRef,
      item.itemRef,item.revision,guess.score]);
    return {itemRef:item.itemRef,label:item.label,score:guess.score,evidenceRefs:['pwce:observation:'+support]};
   }).sort((a,b)=>b.score-a.score||a.itemRef.localeCompare(b.itemRef));
   return {candidates,providerRef:this.#options.recipientRef,disclosure:'localOnly',scoreMeaning,coverage:[row.source.sourceRef],
    uncertainty:!candidates.length?'noneDetected':candidates.length===1?'candidate':'ambiguous',
    limitations:['Candidate ranking only. No identity, location or absence is established.']};
  }finally{
   erase();local.removeEventListener('abort',erase);
   this.#drop(input.mediaRef);
  }
 }
}
