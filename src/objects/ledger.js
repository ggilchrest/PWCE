import {readState,writeState} from '../runtime/storage-operations.js';
import {hash,requireCurrent,valid} from './boundary.js';

export const blank=()=>({version:1,items:{},attempts:{}});
const corrupt=()=>requireCurrent(false,'object_custody_invalid',503);
const same=(a,b)=>a===b;
function validate(value){
 if(!value||value.version!==1||Object.keys(value).length!==3)corrupt();
 for(const name of ['items','attempts']){
  const rows=value[name];
  if(!rows||typeof rows!=='object'||Array.isArray(rows)||Object.keys(rows).length>(name==='items'?256:512))corrupt();
 }
 for(const [ref,row]of Object.entries(value.items)){
  if(!row||ref!==row.item?.itemRef||Object.keys(row).length!==3||!/^[0-9a-f]{64}$/.test(row.owner)||
     !Array.isArray(row.history)||row.history.length<1||row.history.length>32)corrupt();
  for(const entry of row.history){
   if(!entry||Object.keys(entry).length!==3||!Number.isSafeInteger(entry.freshnessMs)||entry.freshnessMs<0||
      !Number.isSafeInteger(entry.sourceRevision)||entry.sourceRevision<1||entry.sighting?.siteRef!==row.item.siteRef||
      !valid('world.enrollItem.output',{item:row.item,sighting:entry.sighting}))corrupt();
  }
 }
 for(const [ref,row]of Object.entries(value.attempts)){
  if(!row||!same(ref,row.receipt?.actionRef)||!valid('effect.status.result',row.receipt)||
    !['scope','owner','grant','review','inputDigest'].every(k=>/^[0-9a-f]{64}$/.test(row[k]))||
    Object.keys(row).length!==6||row.receipt.output?.capability==='camera.captureFrame'||
    row.receipt.output?.capability==='vision.identifySubject'||
    row.receipt.output&&row.receipt.output.capability!==row.receipt.capability)corrupt();
 }
 return value;
}
const access=owner=>hash([owner.subject.profileRef,owner.grant.revision,owner.subject.recipientRef]);
function allowed(row,owner){
 requireCurrent(row&&row.owner===owner.owner&&row.scope===owner.stable&&row.grant===access(owner),
   'object_action_unavailable',404);
 owner.verify(row.receipt.capability);
}
export class ObjectLedger {
 #store;
 #now;
 constructor(store,now){this.#store=store;this.#now=now;}
 async read(){
  const {objectAssistance}=await readState(this.#store,['objectAssistance']);
  return objectAssistance===undefined?blank():validate(objectAssistance);
 }
 async update(fn){
  const {result}=await writeState(this.#store,(state,tx)=>{
   if(state.objectAssistance===undefined)state.objectAssistance=blank();
   const data=validate(state.objectAssistance);
   const result=fn(data,state,tx);
   validate(data);
   requireCurrent(Buffer.byteLength(JSON.stringify(data))<=8388608,'object_storage_full',507);
   return result;
  });
  return result;
 }
 async recover(){
  const {attempts}=await this.read();
  if(!Object.values(attempts).some(r=>r.receipt.state==='running'))return;
  await this.update(data=>{
   for(const {receipt}of Object.values(data.attempts)){
    if(receipt.state!=='running')continue;
    Object.assign(receipt,{state:'outcomeUnknown',endedAt:new Date(this.#now()).toISOString(),reason:'interrupted',output:null});
   }
   return true;
  });
 }
 async status(owner,{actionRef,requestDigest}){
  const row=(await this.read()).attempts[actionRef];
  allowed(row,owner);
  requireCurrent(row.receipt.requestDigest===requestDigest,'object_action_conflict',409);
  return structuredClone(row.receipt);
 }
 async previous(owner,input){
  const row=(await this.read()).attempts[input.actionRef];
  if(!row)return null;
  allowed(row,owner);
  if(input.reviewRef)requireCurrent(hash(input)===row.review,'object_action_conflict',409);
  else requireCurrent(hash(input)===row.inputDigest,'object_action_conflict',409);
  return structuredClone(row.receipt);
 }
 async admit(owner,request,approval,check){
  return this.update((data,state)=>{
   const {actionRef,requestDigest,approvalRef}=approval;
   const existing=data.attempts[actionRef];
   if(existing){
    allowed(existing,owner);
    requireCurrent(existing.review===hash(approval),'object_action_conflict',409);
    return {fresh:false,receipt:existing.receipt};
   }
   check(state);
   const rows=Object.values(data.attempts);
   requireCurrent(rows.length<512,'object_storage_full',507);
   requireCurrent(!rows.some(row=>row.receipt.approvalRef===approvalRef),'object_approval_used',409);
   const receipt={actionRef,requestDigest,approvalRef,capability:request.effect.capability,
     state:'running',reason:'started',progress:{sources:0,frames:0},startedAt:new Date(this.#now()).toISOString(),
     endedAt:null,output:null};
   data.attempts[actionRef]={scope:owner.stable,owner:owner.owner,grant:access(owner),
     review:hash(approval),inputDigest:hash(request),receipt};
   state.audit.push({type:'object.admitted',actionRef,approvalRef,requestDigest,recordedAt:receipt.startedAt});
   return {fresh:true,receipt};
  });
 }
 async finish(receipt,commit){
  return this.update((data,state,tx)=>{
   const row=data.attempts[receipt.actionRef];
   requireCurrent(row?.receipt.requestDigest===receipt.requestDigest&&row.receipt.state==='running',
     'object_action_conflict',409);
   const final=structuredClone(receipt);
   if(commit)commit(data,state,tx,final);
   const retained=structuredClone(final);
   // Neither frame references nor provider candidates are durable grants.
   if(['camera.captureFrame','vision.identifySubject'].includes(final.capability))retained.output=null;
   requireCurrent(valid('effect.status.result',final),'invalid_object_response',500);
   row.receipt=retained;
   state.audit.push({type:'object.settled',actionRef:final.actionRef,status:final.state,recordedAt:final.endedAt});
   return final;
  });
 }
}
