import {randomUUID} from 'node:crypto';
import {hash,requireCurrent,fault,valid} from './boundary.js';
import {ObjectCatalog} from './catalog.js';
import {ObjectLedger} from './ledger.js';
import {ObjectSearch} from './search.js';
import {PhysicalItems} from './items.js';
import {Frames} from './frames.js';

const transient=name=>['camera.captureFrame','vision.identifySubject'].includes(name);
const expire=result=>({...result,state:'unavailable',reason:'expired',output:null});
export class ObjectEffects {
 #now;
 #catalog;
 #ledger;
 #frames;
 #items;
 #proposals=new Map();
 #active=new Map();
 #unsettled=new Set();
 #writing=new Set();
 #tasks=new Set();
 #temporary=new Map();
 #closed=false;
 #stopUnconfirmed=false;
 constructor(store,options,now){
  this.#now=now;
  this.#catalog=new ObjectCatalog(options,now);
  this.#ledger=new ObjectLedger(store,now);
  this.#frames=new Frames(options,this.#catalog,now);
  this.#items=new PhysicalItems(store,this.#ledger,this.#frames,now);
 }
 async start(){await this.#ledger.recover();}
 stats(){return {frames:this.#frames.size,proposals:this.#proposals.size,running:this.#active.size};}
 #cancel(job,reason){
  if(job.controller.signal.aborted)return;
  job.reason=reason;job.controller.abort();
 }
 sweep(){
  this.#catalog.sweep();this.#frames.sweep();
  for(const [key,row]of this.#proposals){
   try{
    row.owner.verify(row.review.capability);
    if(this.#now()>=Date.parse(row.review.expiresAt))this.#proposals.delete(key);
   }catch{this.#proposals.delete(key);}
  }
  for(const [key,row]of this.#temporary){
   try{row.owner.verify(row.capability);if(this.#now()>=row.until)this.#temporary.delete(key);}
   catch{this.#temporary.delete(key);}
  }
  for(const job of this.#active.values()){
   try{this.#assert(job);}
   catch(error){this.#cancel(job,error.code==='object_deadline_exceeded'?'expired':'accessChanged');}
  }
 }
 async close(){
  this.#closed=true;
  this.#catalog.close();this.#frames.close();this.#proposals.clear();this.#temporary.clear();
  for(const job of this.#active.values())this.#cancel(job,'interrupted');
  let timer;
  try{
   await Promise.race([
    (async()=>{
     await Promise.allSettled([...this.#writing]);
     await Promise.allSettled([...this.#active.values()].map(j=>j.done).concat([...this.#tasks]));
     requireCurrent(!this.#stopUnconfirmed,'object_shutdown_unconfirmed',503);
    })(),
    new Promise((_,reject)=>{timer=setTimeout(()=>reject(fault('object_shutdown_unconfirmed',503)),4000);})
   ]);
  }finally{clearTimeout(timer);}
 }
 #assert(job){
  requireCurrent(!this.#closed&&!job.controller.signal.aborted,'object_cancelled',409);
  requireCurrent(this.#now()<job.until,'object_deadline_exceeded',408);
  job.owner.verify(job.receipt.capability);
  if(job.receipt.capability==='camera.captureFrame')
   this.#catalog.checkSource(job.owner,job.targets[0],{held:true});
 }
 async #prepare(owner,input){
  const {view,targets}=this.#catalog.resolve(owner,input);
  const {capability,parameters}=input.effect;
  if(capability==='vision.identifySubject')this.#frames.check(owner,parameters);
  if(capability==='world.searchForObject'){
   const item=await this.#items.requireItem(owner,parameters);
   return {view,targets,candidates:[item],disposition:'approvalRequired'};
  }
  if(capability==='world.enrollItem'){
   const selected=await this.#items.propose(owner,parameters);
   return {view,targets,...selected};
  }
  return {view,targets,candidates:[],disposition:'approvalRequired'};
 }
 async #propose(owner,input,check){
  const existing=await this.#ledger.previous(owner,input);
  requireCurrent(!existing,'object_action_exists',409);
  const prepared=await this.#prepare(owner,input);
  check();
  const {actionRef,snapshotRef,snapshotDigest,effect}=input;
  const {view,targets,candidates,disposition}=prepared;
  const prior=this.#proposals.get(actionRef);
  const requestDigest=hash([owner.binding,input,targets,candidates,disposition]);
  const support=hash(prepared.basis??null);
  if(prior){
   requireCurrent(prior.owner.binding===owner.binding&&prior.review.requestDigest===requestDigest&&prior.support===support&&
    !prior.declined,'object_action_conflict',409);
   return structuredClone(prior.review);
  }
  requireCurrent(this.#proposals.size<128,'object_review_capacity',429);
  const review={actionRef,snapshotRef,snapshotDigest,reviewRef:randomUUID(),capability:effect.capability,requestDigest,
    grantRevision:view.grantRevision,expiresAt:view.expiresAt,targets,candidates,disposition};
  this.#proposals.set(actionRef,{owner,input,review,support});
  return structuredClone(review);
 }
 #proposal(owner,{actionRef,requestDigest,reviewRef}){
  const entry=this.#proposals.get(actionRef);
  requireCurrent(entry&&entry.owner.binding===owner.binding&&entry.review.requestDigest===requestDigest&&
   entry.review.reviewRef===reviewRef&&!entry.declined&&Date.parse(entry.review.expiresAt)>this.#now(),'object_review_changed',409);
  return entry;
 }
 #reflect(owner,receipt){
  if(receipt.state==='running'){
   if(this.#unsettled.has(receipt.actionRef))
    return {...receipt,state:'outcomeUnknown',reason:'unconfirmed',output:null};
   const job=this.#active.get(receipt.actionRef);
   return job?structuredClone(job.receipt):receipt;
  }
  if(receipt.state!=='completed'||!transient(receipt.capability))return receipt;
  const entry=this.#temporary.get(receipt.actionRef);
  if(!entry||entry.owner.binding!==owner.binding||entry.until<=this.#now())return expire(receipt);
  if(receipt.capability==='camera.captureFrame'){
   const {mediaRef,use,purpose}=entry.output.result;
   try{this.#frames.check(owner,{mediaRef,use,purpose});}catch{return expire(receipt);}
  }
  return {...receipt,output:structuredClone(entry.output)};
 }
 async #dispatch(owner,approval,check,end){
  requireCurrent(approval.approvedBy===owner.actor);
  const found=await this.#ledger.previous(owner,approval);
  if(found)return this.#reflect(owner,found);
  const entry=this.#proposal(owner,approval);
  const {input,review}=entry;
  const selection=await this.#prepare(owner,input);
  const {targets,candidates,disposition}=selection;
  requireCurrent(disposition==='approvalRequired'&&hash([owner.binding,input,targets,candidates,disposition])===review.requestDigest&&
   hash(selection.basis??null)===entry.support,
   'object_review_changed',409);
  entry.pending=(entry.pending??0)+1;
  const admission=this.#ledger.admit(owner,input,approval,state=>{
   check();this.#proposal(owner,approval);
   requireCurrent(!this.#closed&&state.worldRef===owner.subject.worldRef&&
     state.sites[owner.subject.siteRef]&&state.sites[owner.subject.siteRef].enabled!==false);
   requireCurrent(this.#active.size<8,'object_capacity',429);
   this.#catalog.resolve(owner,input);
  });
  const {fresh,receipt}=await admission.finally(()=>entry.pending--);
  if(!fresh)return this.#reflect(owner,receipt);
  this.#proposals.delete(approval.actionRef);
  const {parameters}=input.effect;
  const until=Math.min(end,Date.parse(review.expiresAt),owner.expires,
   this.#now()+(parameters.durationMs??10000));
  const job={receipt,input,owner,targets,selection,controller:new AbortController(),until};
  this.#active.set(approval.actionRef,job);
  job.done=this.#run(job).catch(()=>{
   this.#unsettled.add(approval.actionRef);
   return {...job.receipt,state:'outcomeUnknown',reason:'unconfirmed',output:null};
  }).finally(()=>this.#active.delete(approval.actionRef));
  void job.done.catch(()=>{});
  return structuredClone(receipt);
 }
 async #execute(job){
  const {owner,receipt,input,targets,controller:{signal}}=job;
  const {capability,parameters:p}=input.effect;
  const check=()=>this.#assert(job);
  check();
  this.#catalog.resolve(owner,input);
  const progress=()=>{receipt.progress.frames++;};
  if(capability==='camera.captureFrame'){
   receipt.progress.sources++;
   const result=await this.#frames.acquire({owner,source:targets[0],purpose:p.purpose,use:p.use,signal,check,
    durationMs:p.durationMs,progress});
   return {capability,result};
  }
  if(capability==='vision.identifySubject'){
   const items=await this.#items.selections(owner);
   const result=await this.#frames.analyze({owner,input:p,signal,check,items});
   return {capability,result};
  }
  if(capability==='world.searchForObject'){
   job.search=new ObjectSearch(job,{frames:this.#frames,now:this.#now,items:this.#items,catalog:this.#catalog});
   return {capability,result:await job.search.run(check)};
  }
  if(capability==='world.enrollItem')return null; // Atomic with settlement.
  throw fault('object_operation_unavailable',503);
 }
 async #run(job){
  const {receipt,owner}=job;
  const timer=setTimeout(()=>this.#cancel(job,'expired'),Math.max(1,job.until-this.#now()));
  const interrupted=new Promise((_,reject)=>job.controller.signal.addEventListener('abort',
    ()=>reject(fault('object_cancelled',409)),{once:true}));
  const task=Promise.resolve().then(()=>this.#execute(job));
  this.#tasks.add(task);
  void task.then(()=>this.#tasks.delete(task),error=>{
   if(error.code==='STOP_UNCONFIRMED'||error.code==='object_shutdown_unconfirmed')this.#stopUnconfirmed=true;
   this.#tasks.delete(task);
  });
  let output;
  try{
   output=await Promise.race([task,interrupted]);
   this.#assert(job);
   if(output)requireCurrent(valid(receipt.capability+'.output',output.result),'invalid_object_response',500);
   const now=this.#now();
   const settled=await this.#ledger.finish({...receipt,state:'completed',endedAt:new Date(now).toISOString(),
     reason:'complete',output},(data,state,tx,final)=>{
      this.#assert(job);
      if(receipt.capability==='world.enrollItem')this.#items.commit(job,data,state,tx,final);
     });
   if(transient(receipt.capability)&&!this.#closed&&!job.controller.signal.aborted){
    const until=Math.min(owner.expires,output.result.expiresAt?Date.parse(output.result.expiresAt):now+30000);
    this.#temporary.set(receipt.actionRef,{owner,capability:receipt.capability,until,output:settled.output});
   }
   return settled;
  }catch(error){
   if(output?.result?.mediaRef)this.#frames.release(owner,output.result);
   const reason=job.reason??(error.code==='object_deadline_exceeded'?'expired':
     error.code==='object_scope_denied'?'accessChanged':
     ['media_capacity','object_source_unavailable','media_unavailable'].includes(error.code)?'sourceUnavailable':'unconfirmed');
   const state=reason==='expired'?'timedOut':['accessChanged','cancelled'].includes(reason)?'cancelled':
    reason==='sourceUnavailable'?'unavailable':'outcomeUnknown';
   const partial=job.search&&reason!=='accessChanged'?{capability:receipt.capability,result:job.search.interrupted(reason)}:null;
   return this.#ledger.finish({...receipt,state,reason,endedAt:new Date(this.#now()).toISOString(),output:partial});
  }finally{
   clearTimeout(timer);
   if(receipt.capability==='world.enrollItem'&&job.input.effect.parameters.basis.mediaRef)
     this.#frames.release(owner,job.input.effect.parameters.basis);
  }
 }
 async handle(body,owner,check){
  const {operation,input}=body;
  check();
  switch(operation){
   case 'item.match':return this.#items.match(owner,input);
   case 'item.locate':return this.#items.locate(owner,input);
   case 'capabilities.snapshot':return this.#catalog.snapshot(owner);
   case 'media.check':return this.#frames.check(owner,input);
   case 'media.release':return this.#frames.release(owner,input);
   case 'effect.propose':return this.#propose(owner,input,check);
   case 'effect.decline':{
    const entry=this.#proposal(owner,input);
    requireCurrent(!entry.pending,'object_review_changed',409);
    entry.declined=true;
    return {actionRef:input.actionRef,state:'declined'};
   }
   case 'effect.dispatch':{
    const operation=this.#dispatch(owner,input,check,Date.parse(body.deadline));
    this.#writing.add(operation);
    try{return await operation;}finally{this.#writing.delete(operation);}
   }
   case 'effect.status':
   case 'effect.cancel':{
    const receipt=await this.#ledger.status(owner,input);
    const job=this.#active.get(input.actionRef);
    if(operation==='effect.cancel'&&job){
     this.#cancel(job,'cancelled');
     await job.done;
     return this.#reflect(owner,await this.#ledger.status(owner,input));
    }
    return this.#reflect(owner,receipt);
   }
   default:throw fault('object_operation_unavailable',503);
  }
 }
}
