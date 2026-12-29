// Local ingress for explicitly registered, already qualified measurements.
// Neither a Gateway read nor possession of an identifier connects a sensor.
import {readState} from '../runtime/storage-operations.js';
import {deviceBindings,openDeviceTopology} from './device-topology.js';
import {locationBindings,openPersonLocation} from './person-location.js';

const invalid=()=>Error('projection_source_configuration_invalid');
const unavailable=()=>Error('projection_source_unavailable');
const exact=(item,names)=>item&&typeof item==='object'&&!Array.isArray(item)&&
 Object.keys(item).sort().join(',')===names.slice().sort().join(',');
const kinds={
 deviceTopology:{key:'resources',type:'device_topology',validate:deviceBindings,open:openDeviceTopology},
 personLocation:{key:'spaces',type:'person_location',validate:locationBindings,open:openPersonLocation}
};

export async function prepareProjectionInputs(store,siteRefs,config,running){
 if(config==null||config.enabled===false)return;
 if(!exact(config,['enabled','worldRef','bindings'])||config.enabled!==true||
   !Array.isArray(config.bindings)||!config.bindings.length||config.bindings.length>128)throw invalid();
 const {bindings,worldRef}=structuredClone(config);
 const sites=new Set(siteRefs);
 const state=await readState(store,['worldRef','sites','sources']);
 if(!worldRef||state.worldRef!==worldRef)throw invalid();
 const selected=new Map(),subjects=new Set();
 for(const binding of bindings){
  if(!binding||!Object.hasOwn(kinds,binding.kind))throw invalid();
  const {type,key,validate,open}=kinds[binding.kind];
  if(!exact(binding,['kind','sourceRef','siteRef','externalEntityId','maxAgeMs',key]))throw invalid();
  if(key==='resources'&&(!Array.isArray(binding.resources)||
    binding.resources.some(r=>!exact(r,['kind','nodeRef','resourceRef']))))throw invalid();
  validate(binding);
  const {siteRef,sourceRef,externalEntityId}=binding;
  const identity=JSON.stringify([siteRef,binding.kind,externalEntityId]);
  const source=state.sources[sourceRef];
  if(!sites.has(siteRef)||state.sites[siteRef]?.enabled!==true||!source||source.siteRef!==siteRef||
    ![type,'fixture'].includes(source.sourceKind)||selected.has(sourceRef)||subjects.has(identity))throw invalid();
  subjects.add(identity);
  selected.set(sourceRef,()=>open(store,{...binding,worldRef}));
 }

 let closed=false,closing;
 const active=new Map(),pending=new Set();
 const track=work=>{
  const result=Promise.resolve().then(work);
  pending.add(result);
  const done=()=>pending.delete(result);result.then(done,done);
  return result;
 };
 async function open(ref,{signal}={}){
  const create=selected.get(ref);
  if(!create||closed||pending.size>=256||!running()||active.has(ref)||signal!==undefined&&!(signal instanceof AbortSignal))throw unavailable();
  signal?.throwIfAborted();
  let source,stopped=false,busy=false;
  const current=()=>!stopped&&!closed&&!signal?.aborted&&running()&&active.get(ref)===close;
  function close(){
   if(stopped)return;
   stopped=true;signal?.removeEventListener('abort',close);
   if(active.get(ref)===close)active.delete(ref);
   source?.close();
  }
  async function report(sample){
   if(!current()||busy||pending.size>=256)throw unavailable();
   busy=true;
   try{
    // The source validates and copies its input before any await. Acquire
    // the copy here as well, before handing work to the pending queue.
    const value=structuredClone(sample);
    return await track(async()=>{
     if(!current())throw unavailable();
     const receipt=await source.report(value);
     if(!current())throw unavailable();
     return receipt;
    });
   }finally{busy=false;}
  }
  active.set(ref,close);signal?.addEventListener('abort',close,{once:true});
  return track(async()=>{
   try{
    if(!current())throw unavailable();
    source=await create();
    if(!current()){source.close();throw unavailable();}
    return Object.freeze({report,close});
   }catch(error){close();throw error;}
  });
 }
 return Object.freeze({
  inputs:Object.freeze({open}),
  close(){
   if(closing)return closing;
   closed=true;
   for(const stop of [...active.values()])stop();
   return closing=Promise.allSettled([...pending]).then(()=>{});
  }
 });
}
