import assert from 'node:assert/strict';
import {test} from 'node:test';
import {objectFixture} from './helpers/object-fixture.js';
import {objectBundle} from '../src/gateway/object-contracts.js';

const select=f=>({selector:f.selector,lifetimeMs:5000,eventBudget:4});
const proof=watch=>({watchRef:watch.watchRef,selectorRevision:watch.selectorRevision});

test('disabled and stale profiles cannot register a watch or dispatch an action',async t=>{
 const off=await objectFixture(t,{enabled:false});
 assert.equal((await off.manifest()).status,503);
 assert.equal((await off.request('watch.create',select(off))).status,503);
 const f=await objectFixture(t);
 assert.deepEqual(await(await f.manifest()).json(),objectBundle);
 assert.equal((await f.request('watch.create',select(f),{profileVersion:'2.0.0'})).status,422);
 assert.equal((await f.request('watch.create',select(f),{},{headers:{'x-pwce-object-contract':'unknown'}})).status,409);
 assert.equal((await f.request('effect.dispatch',{},{},{trusted:false})).status,401);
 assert.equal((await f.request('effect.dispatch',{},{},{headers:{origin:'http://localhost'}})).status,403);
 assert.equal((await f.request('effect.dispatch',{},{},{route:'request'})).status,403);
 assert.equal((await f.request('watch.create',{...select(f),admin:true})).status,422);
 assert.equal(f.stats.captures,0);
});

for(const backend of ['json','sqlite'])test(backend+' only a matching observation or its freshness invalidates the current read',async t=>{
 const f=await objectFixture(t,{backend});await f.observe();
 const watch=await f.call('watch.create',select(f));assert.equal(watch.remainingEvents,4);
 assert.match(watch.watchRef,/^pwce:watch:/);assert.equal(watch.state,'active');
 f.clock.now+=20;
 await f.observe({externalEntityId:'unrelated',value:'other'});
 const unchanged=await f.call('watch.check',proof(watch));
 assert.equal(unchanged.state,'active');assert.equal(unchanged.remainingEvents,3);
 const renewed=await f.call('watch.renew',{...proof(watch),lifetimeMs:12000});
 assert.equal(renewed.state,'active');assert.equal(renewed.ownerBinding,watch.ownerBinding);
 assert.ok(Date.parse(renewed.expiresAt)>Date.parse(watch.expiresAt));
 f.clock.now+=50;await f.observe({value:'new private reading'});
 const changed=await f.call('watch.check',proof(watch));
 assert.equal(changed.state,'invalidated');assert.equal(f.service.stats().watches,0);
 assert.doesNotMatch(JSON.stringify(changed),/private reading|observationRef|payload|sensor.one/);
 assert.equal((await f.request('watch.check',proof(watch))).status,404);
 const age=await f.call('watch.create',{...select(f),lifetimeMs:20000});
 f.clock.now+=5001;
 assert.equal((await f.call('watch.check',proof(age))).state,'invalidated');
 assert.equal(f.stats.captures,0);assert.equal(f.stats.interpretations,0);
});

test('owner, audience, selector and grant revision are checked on every use and release',async t=>{
 const f=await objectFixture(t);await f.observe();
 const reg=select(f);
 assert.equal((await f.request('watch.create',{...reg,selector:{...reg.selector,property:'another'}})).status,403);
 const watch=await f.call('watch.create',reg);
 for(const patch of [{audienceRef:'other'},{participantRefs:['other']},{assistantRef:'other'},
   {endpointRef:'other'},{worldRef:'other'},{siteRef:'home.two'}]){
  assert.equal((await f.request('watch.check',proof(watch),patch)).status,403);
 }
 const other=f.issue({...f.identity,audienceRef:'other'});
 assert.equal((await f.request('watch.release',{watchRef:watch.watchRef},
   {audienceRef:'other',authorityContextRef:other.authorityContextRef})).status,403);
 assert.equal((await f.request('watch.check',{...proof(watch),selectorRevision:'0'.repeat(64)})).status,409);
 assert.equal((await f.call('watch.check',proof(watch))).state,'active');
 f.grant.revision++;
 assert.notEqual((await f.request('watch.check',proof(watch))).status,200);
 assert.equal(f.service.stats().watches,0);
 const next=await f.call('watch.create',reg);
 assert.equal((await f.call('watch.release',{watchRef:next.watchRef})).state,'released');
 assert.equal(f.service.stats().watches,0);
});

test('watches expire, cannot renew beyond the owner lifetime and never grow unbounded',async t=>{
 const f=await objectFixture(t);await f.observe();
 const limited=await f.call('watch.create',{...select(f),eventBudget:1});
 assert.equal((await f.call('watch.check',proof(limited))).remainingEvents,0);
 assert.equal(f.service.stats().watches,0);
 f.grant.expiresAt=new Date(f.clock.now+800).toISOString();
 for(let n=0;n<4;n++){
   const ref=await f.call('watch.create',select(f));
   assert.equal(ref.expiresAt,f.grant.expiresAt);
 }
 assert.equal((await f.request('watch.create',select(f))).status,429);
 f.clock.now+=801;
 assert.equal(f.service.stats().watches,0);
 f.grant.expiresAt=new Date(f.clock.now+2000).toISOString();
 await f.call('watch.create',select(f));
 f.revoke();assert.equal(f.service.stats().watches,0);
 assert.equal((await f.request('watch.create',select(f))).status,401);
});

test('a permission change or explicit release overtakes an in-flight watch poll',async t=>{
 const f=await objectFixture(t);
 await f.observe();
 for(const kind of ['release','identity']){
  const watch=await f.call('watch.create',select(f));
  const held=Promise.withResolvers(),started=Promise.withResolvers(),original=f.gateway.requestAuthenticated.bind(f.gateway);
  f.gateway.requestAuthenticated=async body=>{const value=await original(body);started.resolve();await held.promise;return value;};
  const pending=f.request('watch.check',proof(watch));
  await started.promise;
  if(kind==='release')await f.call('watch.release',{watchRef:watch.watchRef});
  else f.grant.revision++;
  held.resolve();
  const reply=await pending;
  assert.notEqual(reply.status,200);
  assert.equal(f.service.stats().watches,0);
  f.gateway.requestAuthenticated=original;
 }
});
