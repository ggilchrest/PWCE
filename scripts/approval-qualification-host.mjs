// Disposable approval cases for the public Gateway and authenticated Studio.
// Only this process owns the simulated target, World store, clock and grants.
// There are no caller-provided network destinations or selectable drivers.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {StateStore,emptyState} from '../src/runtime/state-store.js';
import {ActionService} from '../src/actions/action-service.js';
import {ApprovalService,actionFingerprint} from '../src/actions/approval-service.js';
import {GatewayService} from '../src/gateway/gateway-service.js';
import {createGatewayHttpBinding} from '../src/http/gateway-server.js';
import {createStudioHttpServer} from '../src/http/dev-server.js';
import {dispatchBundle} from '../src/gateway/dispatch-bundle.js';
import {approvalRecoveryContracts as bundle} from '../src/gateway/approval-recovery-contracts.js';

if(!process.send||process.argv.length!==2)throw Error('Start the disposable owner using the test controller.');
process.umask(0o077);
let now=Date.now(),mode,service,server,studio,gateway,query;
const clock=()=>mode==='recovery'?new Date(now):new Date();
const store=new StateStore({state:emptyState()});
const counts={calls:0,checks:0,reconciles:0};
const token=randomUUID(),dispatcherToken=randomUUID(),principalRef='agent.fixture',siteRef='home.one';
const fixedTarget={
 identity:'synthetic.review-target',
 async checkPreconditions(action){
  counts.checks++;
  const allowed=action.siteRef===siteRef&&['light.synthetic','light.browser'].includes(action.targetEntityId);
  return {allowed,observed:{synthetic:true},reasonCode:allowed?'synthetic_ready':'not_registered'};
 },
 async invoke(action){
  assert.equal(action.siteRef,siteRef);assert.ok(['light.synthetic','light.browser'].includes(action.targetEntityId));
  counts.calls++;return {status:'succeeded',externalEffectOccurred:true};
 },
 async getInvocation(){counts.reconciles++;return {status:'succeeded',externalEffectOccurred:true};}
};
async function recoveryCase(baseUrl){
 const send=async(path,body)=>{
  const reply=await fetch(baseUrl+'/gateway/v1/'+path,{method:'POST',redirect:'error',
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify(body),signal:AbortSignal.timeout(3000)});
  assert.ok(reply.ok);return reply.json();
 };
 const identity={assistantRef:'assistant.synthetic',endpointRef:'endpoint.synthetic',
   participantRefs:['participant.one','participant.two'],audienceRef:'audience.synthetic'};
 const authority=await send('authority',{...identity,siteRefs:[siteRef]});
 const scope={...identity,authorityContextRef:authority.authorityContextRef,
   worldRef:'world.personal.v1',executionEnvironmentRef:'test'};
 const snapshot=await send('request',{...scope,operation:'capabilities.getSnapshot'});
 const request={...scope,profileId:'pwce-agent-gateway.v1',profileVersion:'1.0.0',
   dispatchProfileId:dispatchBundle.dispatchProfileId,dispatchProfileVersion:dispatchBundle.dispatchProfileVersion,
   operation:'authority.authorizeDispatch',requestId:'synthetic-admission',correlationId:'synthetic-correlation',
   deadline:new Date(now+30000).toISOString(),snapshotRef:snapshot.snapshotRef,
   capabilityRef:'home.light.set_level',capabilityVersion:'1.0.0',capabilityOperation:'light.set_level',
   siteRef,targetEntityId:'light.synthetic',parameters:{level:0.5},
   idempotencyKey:'synthetic-original-admission',approvalRequired:true,approvalRef:null};
 const requestFingerprint=actionFingerprint({...request,operation:request.capabilityOperation,principalRef,
   gatewayScope:{worldRef:request.worldRef,...identity}});
 query=()=>({...scope,profileId:request.profileId,profileVersion:request.profileVersion,
   approvalProfileId:bundle.profileId,approvalProfileVersion:bundle.profileVersion,
   operation:'authority.recoverApproval',requestId:randomUUID(),correlationId:request.correlationId,
   deadline:new Date(now+30000).toISOString(),idempotencyKey:request.idempotencyKey,requestFingerprint,
   originalSnapshotRef:request.snapshotRef});
 return {snapshot,scope,request,dispatchDigest:dispatchBundle.bundleDigest,epoch:now};
}
async function start(selected){
 assert.ok(!mode&&['studio','host','recovery'].includes(selected));mode=selected;
 const approvalService=new ApprovalService({store,clock});
 // The two live-policy tests exercise approval rules with a fixed in-memory
 // counter. They have no adapter, machine access or external effect route.
 const actionService=new ActionService({store,clock,target:fixedTarget,approvalService,liveEffectsEnabled:mode!=='recovery'});
 const siteRefs=[siteRef];
 service={siteRef,siteRefs,entityId:'light.synthetic',actionService,approvalService,
   runtimeStatus:()=>({status:'offline',reason:'synthetic_review_fixture'}),stop(){}};
 const username='synthetic-reviewer',password=randomUUID();
 if(mode==='studio'){
  const env={PWCE_STUDIO_USERNAME:username,PWCE_STUDIO_PASSWORD:password,PWCE_STUDIO_RECOVERY_CODES:randomUUID(),
   PWCE_GATEWAY_TOKEN:token,PWCE_GATEWAY_DISPATCHER_TOKEN:dispatcherToken,PWCE_GATEWAY_PRINCIPAL_REF:principalRef,
   PWCE_GATEWAY_SITE_REFS:siteRef};
  studio=await createStudioHttpServer({store,env,service});server=studio.server;
 }else{
  gateway=new GatewayService({store,actionService,clock});
  const binding=createGatewayHttpBinding({store,token,dispatcherToken,actionService,gateway,principalRef,siteRefs});
  server=createServer(async(req,res)=>{
   try{
    const path=new URL(req.url,'http://127.0.0.1').pathname;
    if(!await binding.handle(req,res,path)){res.writeHead(404);res.end();}
   }catch{res.destroy();}
  });
 }
 actionService.registerGrant({principalRef,siteRefs,capabilityRefs:['home.light.set_level']});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const baseUrl='http://127.0.0.1:'+server.address().port;
 return {schemaVersion:1,mode,baseUrl,token,dispatcherToken,
   ...(mode==='studio'?{login:{username,password}}:{}),
   ...(mode==='recovery'?await recoveryCase(baseUrl):{})};
}
async function control(msg){
 const {op}=msg;
 const keys=op==='start'?['id','op','mode']:op==='approve'?
  ['id','op','approvalRef','confirmationDigest','browser']:['id','op'];
 assert.ok(Object.keys(msg).every(k=>keys.includes(k)));
 if(op==='start')return start(msg.mode);
 assert.ok(mode&&server?.listening);
 if(op==='stats'){
  const state=await store.load();
  return {...counts,approvals:Object.keys(state.approvals).length,actions:Object.keys(state.actions).length};
 }
 if(mode==='studio'&&op==='withdraw'){
  service.actionService.registerGrant({principalRef,siteRefs:[],capabilityRefs:[]});return true;
 }
 if(mode==='recovery'&&op==='query')return query();
 if(mode==='recovery'&&op==='expire'){now+=125000;return now;}
 if(mode!=='studio'&&op==='approve'){
  const target=msg.browser===true&&mode==='host'?'light.browser':'light.synthetic';
  const record=Object.values((await store.load()).approvals).find(a=>a.status==='pending'&&
    a.gatewayReview?.request?.targetEntityId===target&&(target==='light.browser'||
      (a.approvalRef===msg.approvalRef&&a.confirmationDigest===msg.confirmationDigest)));
  assert.ok(record);
  const at=clock().toISOString();
  const humanProof={principalRef:'human.synthetic',authenticationMethod:'password',authenticatedAt:at,verifiedAt:at};
  const reviewed=await service.approvalService.approve({approvalRef:record.approvalRef,approvedBy:humanProof.principalRef,
    confirmationDigest:record.confirmationDigest,humanProof});
  assert.equal(reviewed.status,'approved');return humanProof;
 }
 throw Error('Unknown fixture operation');
}
let serial=Promise.resolve();
process.on('message',msg=>{
 serial=serial.then(async()=>{
  try{const result=await control(msg);if(process.connected)process.send({id:msg.id,result});}
  catch{if(process.connected)process.send({id:msg.id,error:'approval_fixture_failure'});}
 });
});
process.once('disconnect',async()=>{
 await serial;
 if(studio)await studio.close();
 else if(server?.listening){
  const stopped=once(server,'close');server.close();server.closeAllConnections();
  await stopped;gateway.close();
 }
 await store.close?.();
});
