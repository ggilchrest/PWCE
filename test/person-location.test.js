import {test} from 'node:test';
import assert from 'node:assert/strict';
import {StateStore,emptyState} from '../src/runtime/state-store.js';
import {registerSite,registerSource} from '../src/domain/identity.js';
import {getCurrent} from '../src/domain/observation-service.js';
import {openPersonLocation,locationProfile} from '../src/domain/person-location.js';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const siteRef='home.one',sourceRef='source.one',externalEntityId='person.fixture';
const key={siteRef,externalEntityId,property:'person.currentLocation'};
const binding={siteRef,externalEntityId,sourceRef,spaces:['hall','shop'],maxAgeMs:12000};
const sample=(at=Date.now())=>({eventTime:new Date(at).toISOString(),freshnessMs:10000,
 state:'qualified',spaceRef:'shop'});
for(const backend of ['json','sqlite']){
 test(backend+' · current person location expires on loss or restart and requires fresh evidence',async t=>{
  const root=await mkdtemp(join(tmpdir(),'pwce-location-')),state=emptyState();
  registerSite(state,{siteRef});registerSource(state,{siteRef,sourceRef,sourceKind:'fixture'});
  const settings={backend,path:join(root,'world.'+backend),state};
  let store=new StateStore(settings);
  t.after(async()=>{await store.close?.();await rm(root,{recursive:true,force:true});});
  const stream=await openPersonLocation(store,binding);
  await assert.rejects(openPersonLocation(store,binding));
  for(const extra of [{confidence:-1},{confidence:1.1},{spaceRef:'elsewhere'},{state:'stale'},
    {eventTime:'event'},{freshnessMs:12001},{freshnessMs:0},{externalEntityId:'other'},{state:'ambiguous'}])
   await assert.rejects(stream.report({...sample(),...extra}));
  const start=Date.now()-500;
  await stream.report({...sample(start),confidence:0.84});
  const item=await getCurrent(store,key);
  assert.equal(item.knowledgeState,'current');assert.equal(item.value.spaceRef,'shop');
  assert.equal(item.value.confidenceMeaning,'associationProbability');
  assert.equal(item.value.bundleDigest,locationProfile.bundleDigest);
  assert.equal(item.evidenceRefs.length,1);
  assert.equal((await getCurrent(store,{...key,now:()=>new Date(start+10001)})).knowledgeState,'stale');
  await stream.report({eventTime:new Date(start+100).toISOString(),freshnessMs:200,state:'ambiguous'});
  assert.equal((await getCurrent(store,key)).value.spaceRef,undefined);
  await stream.report({...sample(start+200),spaceRef:'hall'});
  assert.equal((await getCurrent(store,key)).value.spaceRef,'hall');
  stream.close();assert.equal((await getCurrent(store,key)).knowledgeState,'unknown');
  await assert.rejects(stream.report(sample()));
  const next=await openPersonLocation(store,binding);
  assert.equal((await getCurrent(store,key)).knowledgeState,'unknown');
  await next.report(sample());
  assert.equal((await getCurrent(store,key)).knowledgeState,'current');
  await store.close?.();
  store=new StateStore({backend,path:settings.path});
  assert.equal((await getCurrent(store,key)).knowledgeState,'unknown');
  next.close();
  const final=await openPersonLocation(store,binding);
  await final.report({...sample(),spaceRef:'hall'});
  await store.transaction(state=>{state.sources[sourceRef].status='offline';});
  assert.equal((await getCurrent(store,key)).knowledgeState,'unknown');
  await assert.rejects(final.report(sample()));
  await assert.rejects(openPersonLocation(store,binding));
 });
}

test('published closed values require explicit confidence meaning and keep ambiguous spaces hidden',async()=>{
 const {default:Ajv}=await import('ajv/dist/2020.js');
 const fixtures=(await import('../contracts/person-location/fixtures.json',{with:{type:'json'}})).default;
 const schema=(await import('../contracts/person-location/value.schema.json',{with:{type:'json'}})).default;
 const validate=new Ajv({strict:true}).compile(schema);
 const {profileId,profileVersion,bundleDigest}=locationProfile;
 for(const expected of [true,false]){
  for(const value of expected?fixtures.values:fixtures.invalid)
   assert.equal(validate({profileId,profileVersion,bundleDigest,...value}),expected);
 }
});
