import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createStudioHttpServer} from '../src/http/dev-server.js';
import {objectBundle} from '../src/gateway/object-contracts.js';
import {emptyState,StateStore} from '../src/runtime/state-store.js';
import {registerSite} from '../src/domain/identity.js';

function fixture(){
 const siteRef='home.one',state=emptyState();registerSite(state,{siteRef});
 const store=new StateStore({state});
 const token=randomUUID(),dispatcherToken=randomUUID();
 const env={PWCE_GATEWAY_TOKEN:token,PWCE_GATEWAY_DISPATCHER_TOKEN:dispatcherToken};
 const grant={revision:1,siteRefs:[siteRef],sources:[],spaces:[],selectors:[],
  capabilities:['item.lookup'],expiresAt:new Date(Date.now()+60000).toISOString()};
 const objectProfile={enabled:true,profileRef:'test.selection',recipientRef:'test.local',authorize:()=>grant};
 const service={siteRefs:[siteRef],siteRef,stop(){}};
 return {siteRef,store,service,env,objectProfile,grant,headers:{authorization:'Bearer '+token,'content-type':'application/json'}};
}

test('Studio starts a selected read-only object profile, clears it on close and refuses a disabled profile',async t=>{
 for(const enabled of [false,true]){
  let grants=0;
  const f=fixture();
  f.objectProfile.enabled=enabled;
  f.objectProfile.authorize=()=>{grants++;return f.grant;};
  const studio=await createStudioHttpServer(f);t.after(()=>studio.close());
  assert.equal(grants,0);studio.server.listen(0,'127.0.0.1');await once(studio.server,'listening');
  const base='http://127.0.0.1:'+studio.server.address().port;
  const get=()=>fetch(base+objectBundle.routes.bundle,{headers:f.headers});
  const manifest=await get();assert.equal(manifest.status,enabled?200:503);
  if(enabled){
   assert.deepEqual(await manifest.json(),objectBundle);
   const identity={assistantRef:'assistant',audienceRef:'private',participantRefs:['owner'],endpointRef:'desk'};
   const post=(path,body)=>fetch(base+path,{method:'POST',headers:{...f.headers,'x-pwce-object-contract':objectBundle.bundleDigest},body:JSON.stringify(body)});
   const auth=await(await post('/gateway/v1/authority',{siteRefs:[f.siteRef],...identity})).json();
   const message={profileId:objectBundle.profileId,profileVersion:objectBundle.profileVersion,operation:'capabilities.snapshot',...identity,
    authorityContextRef:auth.authorityContextRef,worldRef:'world.personal.v1',executionEnvironmentRef:'normal',
    siteRef:f.siteRef,requestId:randomUUID(),input:{},deadline:new Date(Date.now()+5000).toISOString()};
   const data=await(await post(objectBundle.routes.request,message)).json();
   assert.deepEqual(data.result.permitted,['item.lookup']);assert.deepEqual(data.result.sources,[]);
   assert.ok(grants>0);
  }
  const close=studio.close();assert.equal(studio.close(),close);await close;
  assert.equal(studio.server.listening,false);
 }
});

test('a selected profile cannot replace the owner store or skip authority before activation',async()=>{
 for(const patch of [{store:new StateStore({state:emptyState()})},{authorize:undefined},{enabled:'yes'},{unknown:true}]){
  const f=fixture();
  await assert.rejects(async()=>{
   const studio=await createStudioHttpServer({...f,objectProfile:{...f.objectProfile,...patch}});
   await studio.close();
  },/object_configuration_invalid/);
 }
 const missing=fixture();delete missing.env.PWCE_GATEWAY_TOKEN;delete missing.env.PWCE_GATEWAY_DISPATCHER_TOKEN;
 await assert.rejects(async()=>{
  const studio=await createStudioHttpServer(missing);await studio.close();
 },/object_configuration_invalid/);
});
