import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {StateStore,emptyState} from '../../src/runtime/state-store.js';
import {registerSite,registerSource} from '../../src/domain/identity.js';
import {ingestObservation} from '../../src/domain/observation-service.js';
import {GatewayService} from '../../src/gateway/gateway-service.js';
import {createGatewayHttpBinding} from '../../src/http/gateway-server.js';
import {objectBundle,operations} from '../../src/gateway/object-contracts.js';
import {ObjectAssistance} from '../../src/objects/object-service.js';

export async function objectFixture(t,{backend='sqlite',enabled=true,custom={}}={}){
 const directory=await mkdtemp(join(tmpdir(),'pwce-object-'));
 const token=randomUUID(),dispatcherToken=randomUUID(),siteRefs=['home.one','home.two'];
 const clock={now:Date.now()};
 const state=emptyState();
 for(const siteRef of siteRefs){
  registerSite(state,{siteRef});
  registerSource(state,{siteRef,sourceRef:siteRef+'.camera',sourceKind:'fixture'});
 }
 const store=new StateStore({state,backend,path:join(directory,'fixture.'+backend)});
 await store.save();
 const principalRef='principal.user';
 const identity={assistantRef:'assistant.one',participantRefs:['user.one'],endpointRef:'endpoint.private',audienceRef:'private.one'};
 const selector={purpose:'currentReading',externalEntityId:'sensor.one',property:'state',maxAgeMs:5000};
 const grant={revision:1,expiresAt:new Date(clock.now+300000).toISOString(),siteRefs,
   capabilities:['context.watch','item.lookup','camera.captureFrame','vision.identifySubject','world.enrollItem','world.searchForObject'],
   selectors:[{siteRef:'home.one',...selector}],sources:['home.one.camera','home.two.camera'],spaces:['hall','shop']};
 const permit=({principalRef:caller,participantRefs})=>caller===principalRef&&participantRefs[0]==='user.one'?grant:null;
 const inventory=siteRefs.map((siteRef,i)=>({sourceRef:siteRef+'.camera',siteRef,spaceRef:i?'hall':'shop',
  resourceRef:'device.'+i,sourceRevision:1,topologyRevision:1,status:'available'}));
 const stats={captures:0,reads:0,frames:[],interpretations:0};
 const capture=async({signal})=>{
  signal.throwIfAborted();
  const bytes=Buffer.from('synthetic-frame');
  stats.frames.push(bytes);stats.captures++;
  return {bytes,acquiredAt:new Date(clock.now).toISOString()};
 };
 const options={profileRef:'fixture.integration',recipientRef:'provider.local',authorize:permit,
  inventory:()=>structuredClone(inventory),clock:()=>clock.now,capture,
  identify:async()=>{stats.interpretations++;return [];},...custom};
 let service,binding,server,base;
 const start=async()=>{
  service=enabled?new ObjectAssistance({store,...options}):null;
  await service?.start();
  binding=createGatewayHttpBinding({store,gateway:new GatewayService({store,clock:()=>new Date(clock.now)}),token,dispatcherToken,principalRef,siteRefs,objects:service});
  server=createServer((req,res)=>void binding.handle(req,res,new URL(req.url,'http://local').pathname));
  server.listen(0,'127.0.0.1');await once(server,'listening');base='http://127.0.0.1:'+server.address().port;
 };
 const close=async()=>{
  try{await service?.close();}
  finally{
   binding.gateway.close();server.closeAllConnections();
   await new Promise(resolve=>server.close(resolve));
  }
 };
 await start();
 t.after(async()=>{
  try{await close();}finally{await store.close?.();await rm(directory,{recursive:true,force:true});}
 });
 const issue=(scope=identity)=>binding.gateway.issueAuthorityContext({principalRef,token,siteRefs,...scope});
 let auth=issue();
 const headers={'content-type':'application/json',authorization:'Bearer '+token,'x-pwce-object-contract':objectBundle.bundleDigest};
 const envelope=(operation,input,more={})=>({profileId:objectBundle.profileId,profileVersion:objectBundle.profileVersion,
  operation,input,requestId:randomUUID(),siteRef:siteRefs[0],worldRef:state.worldRef,executionEnvironmentRef:'normal',
  authorityContextRef:auth.authorityContextRef,...identity,deadline:new Date(clock.now+25000).toISOString(),...more});
 const request=async(operation,input={},extra={},options={})=>{
  const path=options.route??(operations[operation]?.transport==='trusted'?'dispatch':'request');
  const response=await fetch(base+objectBundle.routes[path],{method:'POST',headers:{
   ...headers,...(path==='dispatch'&&options.trusted!==false?{'x-pwce-dispatcher-token':dispatcherToken}:{}),
   ...options.headers},body:JSON.stringify(envelope(operation,input,extra)),signal:options.signal});
  const body=await response.json();
  return {status:response.status,body,result:body.result,code:body.error?.code};
 };
 const call=async(...args)=>{
  const {result,status,code}=await request(...args);
  if(status!==200)throw Object.assign(Error('Object request failed '+args[0]+' '+status+' '+code),{status,code});
  return result;
 };
 const observe=(overrides={})=>ingestObservation(store,{siteRef:'home.one',sourceRef:'home.one.camera',externalEntityId:'sensor.one',
   property:'state',value:'active',eventTime:new Date(clock.now).toISOString(),freshnessMs:60000,...overrides},
   {now:()=>new Date(clock.now)});
 return {call,request,issue,store,clock,grant,stats,observe,inventory,options,identity,selector,
   get service(){return service;},get gateway(){return binding.gateway;},get auth(){return auth;},
   restart:async()=>{await close();await start();auth=issue();},
   manifest:async()=>fetch(base+objectBundle.routes.bundle,{headers}),
   revoke:()=>binding.gateway.registerPrincipal({principalRef,token,siteRefs:[]})};
}

import {setTimeout as wait} from 'node:timers/promises';

export const ephemeralUse={recipientRef:'provider.local',classification:'private',retention:'ephemeral'};
export function frameInput(f,purpose='identification'){
 const {sourceRef,spaceRef,resourceRef,sourceRevision,topologyRevision}=f.inventory[0];
 return {capability:'camera.captureFrame',parameters:{sourceRef,spaceRef,lease:{resourceRef,sourceRevision,topologyRevision},
  durationMs:1200,frameBudget:1,use:ephemeralUse,purpose}};
}
export async function proposed(f,effect=frameInput(f),options={}){
 const snapshot=options.snapshot??await f.call('capabilities.snapshot',{},options.scope);
 const request={actionRef:options.actionRef??randomUUID(),snapshotRef:snapshot.snapshotRef,snapshotDigest:snapshot.snapshotDigest,effect};
 const review=await f.call('effect.propose',request,options.scope);
 const {actionRef,requestDigest,reviewRef}=review;
 return {snapshot,request,review,approval:{actionRef,requestDigest,reviewRef,approvalRef:randomUUID(),approvedBy:'user.one'},
  action:{actionRef,requestDigest}};
}
export async function settle(f,action,scope){
 const deadline=performance.now()+3600;
 do{
  const result=await f.call('effect.status',action,scope);
  if(result.state!=='running')return result;
  await wait(8);
 }while(performance.now()<deadline);
 throw Error('Timed out waiting for an object action');
}
export async function execute(f,effect,options={}){
 const {approval,action}=await proposed(f,effect,options);
 await f.call('effect.dispatch',approval,options.scope);
 return settle(f,action,options.scope);
}

export function enrollment(basis,label='blue caliper',options={}){
 return {capability:'world.enrollItem',parameters:{label,itemRef:null,expectedRevision:0,createDistinct:false,basis,...options}};
}
export async function observation(f,{siteRef='home.one',spaceRef='shop',at=f.clock.now,freshnessMs=60000,
 sourceRef=siteRef+'.camera',quality='nominal',property='item.sighting'}={}){
 const event=await f.observe({siteRef,sourceRef,externalEntityId:'fixture.'+randomUUID(),property,value:{spaceRef},
   quality,freshnessMs,eventTime:new Date(at).toISOString()});
 return {evidenceRef:event.observation.recordId};
}
export async function enroll(f,options={}){
 const {itemRef,revision}=options.item??{};
 const effect=enrollment(await observation(f,options),options.label,
   itemRef?{itemRef,expectedRevision:revision}:options.distinct?{createDistinct:true}:{});
 const receipt=await execute(f,effect,{scope:{siteRef:options.siteRef??'home.one'}});
 return receipt.output.result.item;
}

export function searchInput(f,item,changes={}){
 return {capability:'world.searchForObject',parameters:{itemRef:item.itemRef,revision:item.revision,
  siteRefs:['home.one','home.two'],spaceRefs:['shop','hall'],sourceRefs:f.inventory.map(s=>s.sourceRef),
  maxAgeMs:1000,durationMs:2500,sourceBudget:2,frameBudget:2,use:ephemeralUse,...changes}};
}
