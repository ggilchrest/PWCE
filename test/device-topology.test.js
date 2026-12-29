import {test} from 'node:test';
import assert from 'node:assert/strict';
import {StateStore,emptyState} from '../src/runtime/state-store.js';
import {registerSite,registerSource} from '../src/domain/identity.js';
import {getCurrent} from '../src/domain/observation-service.js';
import {openDeviceTopology,topologyProfile} from '../src/domain/device-topology.js';

const siteRef='home.one',sourceRef='device.fixture',externalEntityId='devices';
const sample={nodeRef:'node',resources:[{resourceRef:'input',kind:'microphone',status:'ready'}]};
test('inventory cannot direct output, widen its registration or survive source loss',async t=>{
 const state=emptyState();registerSite(state,{siteRef});
 registerSource(state,{siteRef,sourceRef,sourceKind:'fixture'});
 const store=new StateStore({state});t.after(()=>store.close?.());
 const binding={siteRef,sourceRef,externalEntityId,resources:[{nodeRef:'node',resourceRef:'input',kind:'microphone'}],maxAgeMs:2000};
 const owner=await openDeviceTopology(store,binding);t.after(()=>owner.close());
 await assert.rejects(openDeviceTopology(store,binding));
 const report=(nodes,revision=1)=>owner.report({nodes,revision,observedAt:new Date().toISOString()});
 for(const items of [[sample,sample],[{...sample,endpointId:'not-authority'}],
  [{...sample,resources:[...sample.resources,...sample.resources]}],
  [{...sample,resources:[{resourceRef:'input',kind:'speaker',status:'ready'}]}],
  [{...sample,resources:[{...sample.resources[0],access:true}]}],[{...sample,nodeRef:'other'}]])
  await assert.rejects(report(items));
 await report([sample]);await assert.rejects(report([sample]));
 const current=()=>getCurrent(store,{siteRef,externalEntityId,property:topologyProfile.property});
 const value=await current();assert.equal(value.knowledgeState,'current');assert.deepEqual(value.value.nodes,[sample]);
 assert.equal(value.value.bundleDigest,topologyProfile.bundleDigest);
 await store.transaction(state=>{state.sources[sourceRef].status='offline';});
 assert.equal((await current()).knowledgeState,'unknown');
 await assert.rejects(report([sample],2));
});
