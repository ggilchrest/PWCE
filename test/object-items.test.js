import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {objectFixture,frameInput,proposed,execute,settle,enroll,enrollment,observation} from './helpers/object-fixture.js';

const locate=(f,item,maxAgeMs=5000)=>f.call('item.locate',{itemRef:item.itemRef,maxAgeMs},{siteRef:item.siteRef});
const match=(f,label='blue caliper',siteRef='home.one')=>f.call('item.match',{label},{siteRef});

for(const backend of ['json','sqlite'])test(backend+' stored location uses only attributed sightings and retains freshness and time across restart',async t=>{
 const f=await objectFixture(t,{backend});
 const occurredAt=new Date(f.clock.now-1500).toISOString();
 const item=await enroll(f,{at:f.clock.now-1500});
 const old=await locate(f,item,1000);
 assert.equal(old.state,'lastKnown');
 assert.equal(old.sightings[0].occurredAt,occurredAt);
 assert.equal(old.sightings[0].sourceRef,'home.one.camera');
 assert.equal(old.sightings[0].basis,'observed');
 assert.match(old.limitations.join(' '),/last known/i);
 const fresh=await locate(f,item,2000);assert.equal(fresh.state,'current');
 assert.equal(Date.parse(fresh.validUntil),f.clock.now+500);
 await f.restart();
 f.clock.now+=501;
 assert.equal((await locate(f,item,2000)).state,'lastKnown');
 assert.equal((await match(f,'Blue Calipers')).candidates.length,1);
 assert.equal(f.stats.captures,0);assert.equal(f.stats.interpretations,0);
});
test('an enrolled media reference is consumed once and the original approval recovers exactly one physical identity',async t=>{
 const f=await objectFixture(t);
 const media=(await execute(f,frameInput(f,'enrollment'))).output.result;
 const {mediaRef,use,purpose}=media;
 const p=await proposed(f,enrollment({mediaRef,use,purpose}));
 await f.call('effect.dispatch',p.approval); // The next reader has no admission response.
 const saved=await settle(f,p.action);
 assert.equal(saved.state,'completed');
 const {item,sighting}=saved.output.result;
 assert.equal(item.revision,1);
 assert.match(item.itemRef,/^pwce:item:/);assert.equal(item.siteRef,'home.one');
 assert.equal(sighting.spaceRef,'shop');assert.ok(sighting.evidenceRef);
 assert.equal(f.service.stats().frames,0);
 await f.restart();
 const repeat=await f.call('effect.dispatch',p.approval);
 assert.deepEqual(repeat,saved);
 assert.deepEqual((await match(f)).candidates,[item]);
 assert.equal(f.stats.captures,1);
 assert.equal(Object.keys((await f.store.load()).objectAssistance.items).length,1);
 assert.doesNotMatch(JSON.stringify(await f.store.load()),/pwce:frame:|synthetic-frame|private.one/);
 await assert.rejects(proposed(f,enrollment({mediaRef,use,purpose})));
});

test('look-alikes require an explicit decision and a stale observation cannot silently replace a newer revision',async t=>{
 const f=await objectFixture(t);
 const item=await enroll(f);
 const basis=await observation(f,{spaceRef:'hall'});
 const p=await proposed(f,enrollment(basis,'blue calipers'));
 assert.equal(p.review.disposition,'clarify');assert.deepEqual(p.review.candidates,[item]);
 assert.equal((await f.request('effect.dispatch',p.approval)).status,409);
 assert.equal((await match(f)).candidates.length,1);
 const other=await enroll(f,{label:'blue calipers',distinct:true,spaceRef:'hall'});
 assert.notEqual(other.itemRef,item.itemRef);
 assert.equal((await match(f)).candidates.length,2);
 const stale=await proposed(f,enrollment(basis,item.label,{itemRef:item.itemRef,expectedRevision:1}));
 f.clock.now+=100;
 const next=await enroll(f,{item,spaceRef:'hall'});
 assert.equal(next.itemRef,item.itemRef);assert.equal(next.revision,2);
 assert.equal((await f.request('effect.dispatch',stale.approval)).status,409);
 const current=await locate(f,next);assert.equal(current.sightings[0].spaceRef,'hall');
 assert.equal(f.stats.captures,0);
});

test('simultaneous contradictory reports remain alternatives and are never promoted by age or a missing site',async t=>{
 const f=await objectFixture(t);
 const first=await enroll(f,{siteRef:'home.one',spaceRef:'shop'});
 const second=await enroll(f,{siteRef:'home.two',spaceRef:'hall'});
 assert.deepEqual((await match(f)).candidates,[first]);assert.deepEqual((await match(f,'blue caliper','home.two')).candidates,[second]);
 const current=await enroll(f,{item:first,spaceRef:'hall'});
 f.clock.now+=10000;
 const seen=await locate(f,current);
 assert.equal(seen.state,'conflicted');assert.deepEqual(seen.sightings.map(e=>e.spaceRef).sort(),['hall','shop']);
 assert.ok(seen.sightings.every(e=>e.uncertainty==='conflicting'));
 assert.equal((await f.request('item.locate',{itemRef:second.itemRef,maxAgeMs:10000})).status,404);
 f.grant.sources=['home.two.camera'];f.grant.revision++;
 const withheld=await locate(f,current);
 assert.equal(withheld.state,'unavailable');assert.deepEqual(withheld.sightings,[]);
 assert.doesNotMatch(JSON.stringify(withheld),/shop|hall|home.one.camera/);
 f.grant.capabilities=[];
 const denied=await f.request('item.locate',{itemRef:current.itemRef,maxAgeMs:1000});
 assert.equal(denied.status,403);assert.doesNotMatch(JSON.stringify(denied),/shop|hall/);
 assert.equal(f.stats.captures,0);
});

test('an absent, changed, future or unrelated observation never enrolls an object',async t=>{
 const f=await objectFixture(t);
 for(const basis of [{evidenceRef:randomUUID()},await observation(f,{at:f.clock.now+1000}),
  await observation(f,{siteRef:'home.two'}),await observation(f,{property:'other'}),
  await observation(f,{quality:'degraded'}),await observation(f,{spaceRef:'private-space'})]){
  await assert.rejects(proposed(f,enrollment(basis)));
 }
 const reference=await observation(f);
 const pending=await proposed(f,enrollment(reference));
 await f.store.transaction(state=>{
  const obs=state.observations.find(o=>o.recordId===reference.evidenceRef);
  obs.payload.value.spaceRef='hall';
 });
 assert.notEqual((await f.request('effect.dispatch',pending.approval)).status,200);
 assert.deepEqual((await match(f)).candidates,[]);
});
