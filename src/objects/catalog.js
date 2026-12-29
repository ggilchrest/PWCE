import {randomUUID} from 'node:crypto';
import {objectBundle,objectCapabilities} from '../gateway/object-contracts.js';
import {hash,requireCurrent,valid} from './boundary.js';

const present=(source,grant)=>grant.siteRefs.includes(source.siteRef)&&grant.sources.includes(source.sourceRef)&&
 grant.spaces.includes(source.spaceRef);
function shape(source){
 const {siteRef,sourceRef,spaceRef,sourceRevision,topologyRevision,resourceRef,status}=source;
 return {siteRef,sourceRef,spaceRef,sourceRevision,topologyRevision,resourceRef,status};
}

// A snapshot describes what can be proposed. It never grants access.
export class ObjectCatalog {
 #views=new Map();
 #options;
 #now;
 constructor(options,now){this.#options=options;this.#now=now;}
 sweep(){
  for(const [ref,entry]of this.#views){
   try{entry.owner.verify();if(this.#now()>=Date.parse(entry.view.expiresAt))this.#views.delete(ref);}
   catch{this.#views.delete(ref);}
  }
 }
 close(){this.#views.clear();}
 permitted(owner){
  const {inventory,capture,identify}=this.#options;
  const enabled=owner.grant.capabilities;
  return [...new Set(enabled.filter(name=>{
   if(this.#options.readOnly&&Object.hasOwn(objectCapabilities,name))return false;
   if(name==='camera.captureFrame')return !!inventory&&!!capture;
   if(name==='vision.identifySubject')return !!identify;
   if(name==='world.searchForObject')return !!inventory&&!!capture&&!!identify&&
    ['camera.captureFrame','vision.identifySubject','item.lookup'].every(cap=>enabled.includes(cap));
   return true;
  }))].sort();
 }
 sources(owner){
  const {inventory}=this.#options;
  if(!inventory||!owner.grant.capabilities.includes('camera.captureFrame'))return [];
  const rows=inventory();
  requireCurrent(Array.isArray(rows)&&rows.length<=512,'object_inventory_unavailable',503);
  const selected=rows.filter(row=>present(row,owner.grant)).map(shape).sort((a,b)=>a.sourceRef.localeCompare(b.sourceRef));
  requireCurrent(selected.length<=32&&new Set(selected.map(row=>row.sourceRef)).size===selected.length,
   'object_inventory_unavailable',503);
  return selected;
 }
 snapshot(owner){
  owner.verify();
  requireCurrent(this.#views.size<128,'object_snapshot_limit',429);
  const issued={ownerBinding:owner.binding,profileRef:this.#options.profileRef,recipientRef:this.#options.recipientRef,
   snapshotRef:randomUUID(),expiresAt:new Date(Math.min(this.#now()+objectBundle.maximumReviewMs,owner.expires)).toISOString(),
   permitted:this.permitted(owner),sources:this.sources(owner),grantRevision:owner.grant.revision};
  const view={...issued,snapshotDigest:hash(issued)};
  requireCurrent(valid('capabilities.snapshot.result',view),'invalid_object_snapshot',503);
  this.#views.set(issued.snapshotRef,{view,owner});
  return structuredClone(view);
 }
 resolve(owner,input){
  const found=this.#views.get(input.snapshotRef);
  requireCurrent(found&&found.view.ownerBinding===owner.binding&&found.view.snapshotDigest===input.snapshotDigest&&
    this.#now()<Date.parse(found.view.expiresAt),'object_snapshot_changed',409);
  const {view}=found;
  const {capability,parameters:p}=input.effect;
  owner.verify(capability);
  requireCurrent(view.permitted.includes(capability)&&Object.hasOwn(objectCapabilities,capability));
  const use=p.use??p.basis?.use;
  if(use)requireCurrent(use.recipientRef===view.recipientRef);
  let targets=[];
  const current=this.sources(owner);
  if(capability==='camera.captureFrame'){
   const source=view.sources.find(s=>s.sourceRef===p.sourceRef);
   requireCurrent(source&&source.spaceRef===p.spaceRef&&source.siteRef===owner.subject.siteRef&&
    ['resourceRef','sourceRevision','topologyRevision'].every(k=>source[k]===p.lease[k]));
   requireCurrent(source.status==='available','object_source_unavailable',409);
   targets=[source];
  }
  if(capability==='world.searchForObject'){
   requireCurrent(p.siteRefs.every(site=>owner.grant.siteRefs.includes(site))&&
     p.spaceRefs.every(space=>owner.grant.spaces.includes(space)));
   targets=p.sourceRefs.map(ref=>{
    const source=view.sources.find(s=>s.sourceRef===ref);
    requireCurrent(source&&p.siteRefs.includes(source.siteRef)&&p.spaceRefs.includes(source.spaceRef));
    return source;
   });
  }
  for(const source of targets){
   const live=current.find(s=>s.sourceRef===source.sourceRef);
   requireCurrent(live&&hash(live)===hash(source),'object_target_changed',409);
  }
  return {view,targets};
 }
 checkSource(owner,selected,{held=false}={}){
  owner.verify('camera.captureFrame');
  const source=this.sources(owner).find(row=>row.sourceRef===selected.sourceRef);
  requireCurrent(source&&(source.status==='available'||held&&source.status==='busy')&&
   hash({...source,status:'available'})===hash({...selected,status:'available'}),'object_source_unavailable',409);
 }
}
