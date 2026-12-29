import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createStudioHttpServer} from '../src/http/dev-server.js';
import {StateStore,emptyState} from '../src/runtime/state-store.js';
import {getCurrent} from '../src/domain/observation-service.js';
import {registerSource,registerSite} from '../src/domain/identity.js';

const siteRef='house.fixture';
const inventory={kind:'deviceTopology',siteRef,sourceRef:'inventory',externalEntityId:'room.devices',maxAgeMs:20000,
 resources:[{nodeRef:'desk',resourceRef:'screen',kind:'display'}]};
const person={kind:'personLocation',siteRef,sourceRef:'presence',externalEntityId:'owner',spaces:['shop'],maxAgeMs:20000};
const sample=revision=>({revision,observedAt:new Date().toISOString(),
 nodes:[{nodeRef:'desk',resources:[{resourceRef:'screen',kind:'display',status:'ready'}]}]});
const position=()=>({eventTime:new Date().toISOString(),freshnessMs:20000,state:'qualified',spaceRef:'shop'});
async function fixture(t,backend='json'){
 const root=await mkdtemp(join(tmpdir(),'projection-inputs-'));
 const state=emptyState();registerSite(state,{siteRef});
 registerSource(state,{siteRef,sourceRef:'inventory',sourceKind:'device_topology'});
 registerSource(state,{siteRef,sourceRef:'presence',sourceKind:'person_location'});
 const store=new StateStore({state,path:join(root,'state.'+backend),backend});
 const env={PWCE_GATEWAY_TOKEN:randomUUID()};
 const configuration={enabled:true,worldRef:state.worldRef,bindings:[structuredClone(inventory),structuredClone(person)]};
 const hosts=[];
 t.after(async()=>{
  try{await Promise.all(hosts.map(h=>h.close()));}finally{await store.close?.();await rm(root,{recursive:true,force:true});}
 });
 const create=async profile=>{
  const app=await createStudioHttpServer({store,env,service:{siteRef,siteRefs:[siteRef],stop(){}},projectionSources:profile});
  hosts.push(app);return app;
 };
 const read=binding=>getCurrent(store,{siteRef,externalEntityId:binding.externalEntityId,
  property:binding.kind==='deviceTopology'?'device.topology':'person.currentLocation'});
 return {create,read,configuration,store,env};
}

test('projection input is absent by default and configured only by the host for registered sources',async t=>{
 const f=await fixture(t);
 for(const profile of [undefined,{enabled:false}]){
  const app=await f.create(profile);
  assert.equal(app.projectionSources,undefined);await app.close();
 }
 for(const change of [
  p=>p.worldRef='another',p=>p.bindings[0].siteRef='foreign',p=>p.bindings[0].sourceRef='other',
  p=>p.bindings[0].kind='camera',p=>p.bindings[0].selector='native',p=>p.bindings.reverse()[0].sourceRef='inventory',
  p=>p.bindings.push(structuredClone(inventory)),p=>p.enabled='true',p=>p.bindings=[]
 ]){
  const config=structuredClone(f.configuration);change(config);
  await assert.rejects(f.create(config));
 }
 assert.equal((await f.store.load()).observations.length,0);
});

for(const backend of ['json','sqlite'])test(backend+' inventory and location retire on withdrawal or Studio shutdown',async t=>{
 const f=await fixture(t,backend),app=await f.create(f.configuration),input=app.projectionSources;
 assert.ok(input&&Object.isFrozen(input));
 await assert.rejects(input.open('inventory'));
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
 f.configuration.bindings[0].sourceRef='replaced';
 await assert.rejects(input.open('replaced'));
 const signal=new AbortController();
 const device=await input.open('inventory',{signal:signal.signal});
 await assert.rejects(input.open('inventory'));
 const location=await input.open('presence');
 await device.report(sample(1));await location.report(position());
 assert.equal((await f.read(inventory)).knowledgeState,'current');
 assert.equal((await f.read(person)).knowledgeState,'current');
 signal.abort();assert.equal((await f.read(inventory)).knowledgeState,'unknown');
 assert.equal((await f.read(person)).knowledgeState,'current');
 await assert.rejects(device.report(sample(2)));
 await assert.rejects(input.open('inventory',{signal:signal.signal}));
 const other=await input.open('inventory');device.close();
 await other.report(sample(2));assert.equal((await f.read(inventory)).knowledgeState,'current');
 const closing=app.close();
 await assert.rejects(location.report(position()));
 await closing;
 assert.equal((await f.read(inventory)).knowledgeState,'unknown');
 assert.equal((await f.read(person)).knowledgeState,'unknown');
 await assert.rejects(input.open('presence'));
 assert.equal((await f.store.load()).observations.length,3);
});


test('connector loss during setup or queued delivery cannot publish to the next generation',async t=>{
 const f=await fixture(t),app=await f.create(f.configuration);
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
 const input=app.projectionSources;
 const abort=new AbortController();
 const first=input.open('inventory',{signal:abort.signal});abort.abort();
 await assert.rejects(first);
 const ready=await input.open('inventory');
 const update=ready.report(sample(1));ready.close();
 await assert.rejects(update);
 const connected=await input.open('inventory');
 const changing=sample(1),write=connected.report(changing);changing.nodes[0].resources[0].status='unavailable';
 await assert.rejects(connected.report(sample(2)));
 await write;
 const item=await f.read(inventory);
 assert.equal(item.value.nodes[0].resources[0].status,'ready');
 assert.equal((await f.store.load()).observations.length,1);
 const inaccessible=await fetch('http://127.0.0.1:'+app.server.address().port+'/gateway/v1/projection-sources',
  {method:'POST',headers:{authorization:'Bearer '+f.env.PWCE_GATEWAY_TOKEN,'content-type':'application/json'},
    body:JSON.stringify({sourceRef:'inventory'}),signal:AbortSignal.timeout(3000)});
 assert.equal(inaccessible.status,404);
 assert.equal((await inaccessible.json()).error.code,'gateway_route_not_found');
 await f.store.transaction(state=>{state.sources.inventory.revision++;});
 assert.equal((await f.read(inventory)).knowledgeState,'unknown');
 await assert.rejects(connected.report(sample(2)));
 assert.equal((await f.store.load()).observations.length,1);
});
