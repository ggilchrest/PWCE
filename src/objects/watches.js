import {randomUUID} from 'node:crypto';
import {hash,requireCurrent} from './boundary.js';
import {objectBundle} from '../gateway/object-contracts.js';

// Watch keys deliberately omit unrelated World revisions and evaluation
// timestamps. Only the selected projection, support and freshness can signal.
function fingerprint(item,selector){
 const {status,knowledgeState,freshnessState,freshnessAccepted,reason,observationRef,evidenceRefs,sourceRef,
   eventTime,recordedAt,quality,value,validUntil,contradictions}=item;
 return hash({...(selector.purpose==='roomFollowing'?{revision:item.revision??null}:{}),status,knowledgeState,freshnessState,freshnessAccepted,reason,observationRef,evidenceRefs,sourceRef,
   eventTime,recordedAt,quality,value,validUntil,contradictions});
}
function permitted(owner,selector){
 if(selector.purpose==='roomFollowing'&&selector.property!=='person.currentLocation')return false;
 return owner.grant.selectors.some(row=>row.siteRef===owner.subject.siteRef&&row.externalEntityId===selector.externalEntityId&&
   row.property===selector.property&&row.purpose===selector.purpose&&row.maxAgeMs>=selector.maxAgeMs);
}

export class Watches {
 #live=new Map();
 #now;
 constructor(now){this.#now=now;}
 get size(){return this.#live.size;}
 close(){this.#live.clear();}
 sweep(){
  for(const [ref,row]of this.#live){
   try{row.owner.verify('context.watch');if(row.until<=this.#now())this.#live.delete(ref);}
   catch{this.#live.delete(ref);}
  }
 }
 #issue(row,state='active'){
  const receipt={watchRef:row.ref,selectorRevision:row.revision,ownerBinding:row.owner.binding,
   expiresAt:new Date(row.until).toISOString(),purpose:row.selector.purpose,state,remainingEvents:row.budget};
  if(state!=='active'||row.budget===0)this.#live.delete(row.ref);
  return receipt;
 }
 #capacity(owner){
  requireCurrent(this.#live.size<objectBundle.maximumWatches&&
   [...this.#live.values()].filter(row=>row.owner.owner===owner.owner).length<4,'watch_capacity',429);
 }
 async handle({operation,input},owner,query,check){
  owner.verify('context.watch');
  if(operation==='watch.create'){
   const {selector,lifetimeMs,eventBudget}=input;
   requireCurrent(permitted(owner,selector));
   this.#capacity(owner);
   const value=fingerprint(await query(selector),selector);
   check();owner.verify('context.watch');this.#capacity(owner);
   const ref='pwce:watch:'+randomUUID();
   const row={ref,owner,selector,revision:hash([owner.binding,selector]),value,budget:eventBudget,
    until:Math.min(this.#now()+lifetimeMs,owner.expires)};
   this.#live.set(ref,row);
   return this.#issue(row);
  }
  const row=this.#live.get(input.watchRef);
  requireCurrent(row,'watch_unavailable',404);
  requireCurrent(row.owner.binding===owner.binding);
  if(operation==='watch.release'){
   this.#live.delete(row.ref);
   return {watchRef:row.ref,state:'released'};
  }
  requireCurrent(input.selectorRevision===row.revision,'watch_revision_changed',409);
  requireCurrent(!row.checking,'watch_busy',409);
  row.checking=true;
  try{
   const value=fingerprint(await query(row.selector),row.selector);
   check();owner.verify('context.watch');
   requireCurrent(row.until>this.#now()&&this.#live.get(row.ref)===row,'watch_unavailable',404);
   --row.budget;
   if(value!==row.value||row.budget===0)return this.#issue(row,'invalidated');
   if(operation==='watch.renew')row.until=Math.min(this.#now()+input.lifetimeMs,owner.expires);
   return this.#issue(row);
  }catch(error){this.#live.delete(row.ref);throw error;}
  finally{row.checking=false;}
 }
}
