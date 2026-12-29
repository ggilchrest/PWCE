import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {objectFixture,frameInput,proposed,settle,execute,ephemeralUse} from './helpers/object-fixture.js';

function inspect(frame){
 return {mediaRef:frame.mediaRef,purpose:frame.purpose,use:frame.use};
}
const identify=frame=>({capability:'vision.identifySubject',parameters:inspect(frame)});

for(const backend of ['json','sqlite'])test(backend+' capture is a separate, exactly reviewed action with a private expiring reference',async t=>{
 const f=await objectFixture(t,{backend});
 const pending=await proposed(f);
 assert.equal(f.stats.captures,0);
 const {approval,review,action}=pending;
 assert.equal(review.disposition,'approvalRequired');assert.equal(review.targets.length,1);
 assert.deepEqual(await f.call('effect.propose',pending.request),review);
 const altered=structuredClone(pending.request);altered.effect.parameters.purpose='enrollment';
 assert.equal((await f.request('effect.propose',altered)).status,409);
 assert.equal((await f.request('effect.dispatch',approval,{},{trusted:false})).status,401);
 assert.equal((await f.request('effect.dispatch',{...approval,approvedBy:'other'})).status,403);
 assert.equal((await f.request('effect.dispatch',{...approval,requestDigest:'0'.repeat(64)})).status,409);
 assert.equal(f.stats.captures,0);
 const first=await Promise.all([f.call('effect.dispatch',approval),f.call('effect.dispatch',approval)]);
 assert.equal(first[0].actionRef,first[1].actionRef);
 const done=await settle(f,action);
 assert.equal(done.state,'completed');
 const frame=done.output.result;
 assert.equal(frame.purpose,'identification');assert.equal(frame.siteRef,'home.one');
 assert.match(frame.mediaRef,/^pwce:frame:/);assert.match(frame.integrity,/^[a-f0-9]{64}$/);
 assert.equal(f.stats.captures,1);assert.equal(f.stats.interpretations,0);
 assert.deepEqual(await f.call('media.check',inspect(frame)),frame);
 assert.equal(f.service.stats().frames,1);
 assert.ok(f.stats.frames.every(bytes=>bytes.every(v=>v===0)));
 const durable=JSON.stringify(await f.store.load());
 assert.doesNotMatch(durable,/synthetic-frame|pwce:frame:|private.one|provider\.local|Buffer|base64/);
 assert.equal((await f.call('effect.dispatch',approval)).state,'completed');assert.equal(f.stats.captures,1);
 await f.restart();
 assert.equal(f.service.stats().frames,0);
 assert.equal((await f.request('media.check',inspect(frame))).status,404);
 const recovered=await f.call('effect.status',action);
 assert.equal(recovered.state,'unavailable');assert.equal(recovered.output,null);
 assert.equal(f.stats.captures,1);
});

test('expired, denied, busy, remapped and declined operations cannot open a source',async t=>{
 const f=await objectFixture(t);
 const p=await proposed(f);
 const {actionRef,requestDigest,reviewRef}=p.approval;
 await f.call('effect.decline',{actionRef,requestDigest,reviewRef});
 assert.notEqual((await f.request('effect.dispatch',p.approval)).status,200);
 const changed=await proposed(f);f.inventory[0].topologyRevision++;
 assert.equal((await f.request('effect.dispatch',changed.approval)).status,409);
 const expired=await proposed(f);f.clock.now+=31000;
 assert.notEqual((await f.request('effect.dispatch',expired.approval)).status,200);
 const pending=await proposed(f);f.grant.revision++;
 assert.notEqual((await f.request('effect.dispatch',pending.approval)).status,200);
 f.inventory[0].status='busy';
 await assert.rejects(proposed(f));
 f.grant.capabilities=['item.lookup'];f.grant.revision++;
 const view=await f.call('capabilities.snapshot');
 assert.deepEqual(view.permitted,['item.lookup']);assert.deepEqual(view.sources,[]);
 await assert.rejects(proposed(f));
 assert.equal(f.stats.captures,0);
});

test('a stale reference, changed use, replayed authority or different site never calls the interpreter',async t=>{
 const f=await objectFixture(t);
 const capture=await execute(f,frameInput(f));
 const frame=capture.output.result,read=inspect(frame);
 for(const patch of [{purpose:'enrollment'},{use:{...ephemeralUse,recipientRef:'another'}},
   {use:{...ephemeralUse,classification:'public'}},{mediaRef:'file:///tmp/unsupported'}]){
  assert.notEqual((await f.request('media.check',{...read,...patch})).status,200);
 }
 for(const patch of [{assistantRef:'different'},{participantRefs:['other']},{audienceRef:'other'},{endpointRef:'other'}]){
  const auth=f.issue({...f.identity,...patch});
  assert.notEqual((await f.request('media.check',read,{...patch,authorityContextRef:auth.authorityContextRef})).status,200);
 }
 assert.notEqual((await f.request('media.check',read,{siteRef:'home.two'})).status,200);
 const wrong=identify(frame);wrong.parameters.use={...ephemeralUse,recipientRef:'another'};
 await assert.rejects(proposed(f,wrong));
 f.clock.now+=30001;
 await assert.rejects(proposed(f,identify(frame)));
 assert.equal(f.service.stats().frames,0);assert.equal(f.stats.interpretations,0);
});

test('withdrawal during acquisition erases late bytes and prevents another target call',async t=>{
 const entered=Promise.withResolvers(),hold=Promise.withResolvers();let calls=0;
 const f=await objectFixture(t,{custom:{capture:async({signal})=>{calls++;entered.resolve(signal);return hold.promise;}}});
 const pending=await proposed(f);
 await f.call('effect.dispatch',pending.approval);
 const signal=await entered.promise;
 f.grant.revision++;
 assert.equal(f.service.stats().frames,0);assert.equal(signal.aborted,true);
 const bytes=Buffer.from('private');
 hold.resolve({bytes,acquiredAt:new Date(f.clock.now).toISOString()});
 await new Promise(resolve=>setImmediate(resolve));assert.ok(bytes.every(v=>v===0));
 assert.notEqual((await f.request('effect.status',pending.action)).status,200);
 assert.notEqual((await f.request('effect.dispatch',pending.approval)).status,200);assert.equal(calls,1);
});

test('a selected interpreter receives exactly one temporary copy and withdrawal erases it while pending',async t=>{
 const entered=Promise.withResolvers(),hold=Promise.withResolvers();
 const f=await objectFixture(t,{custom:{identify:async input=>{entered.resolve(input);return hold.promise;}}});
 const frame=(await execute(f,frameInput(f))).output.result;
 const operation=await proposed(f,identify(frame));
 await f.call('effect.dispatch',operation.approval);
 const input=await entered.promise;
 assert.equal(input.bytes.toString(),'synthetic-frame');
 await f.call('media.release',{mediaRef:frame.mediaRef});
 assert.equal(input.signal.aborted,true);assert.ok(input.bytes.every(v=>v===0));
 hold.resolve([]);const result=await settle(f,operation.action);
 assert.notEqual(result.state,'completed');assert.equal(result.output,null);
 assert.equal(f.service.stats().frames,0);
});

test('identification is independent, local, bounded and cannot choose an unknown person or record',async t=>{
 const counts={calls:0};
 const f=await objectFixture(t,{custom:{identify:async({bytes,recipientRef,permittedItemRefs})=>{
   assert.equal(recipientRef,'provider.local');assert.equal(bytes.toString(),'synthetic-frame');
   assert.deepEqual(permittedItemRefs,[]);
   return ++counts.calls===1?[]:[{itemRef:'pwce:item:'+randomUUID(),score:0.9}];
 }}});
 const first=(await execute(f,frameInput(f))).output.result;
 assert.equal(counts.calls,0);
 const valid=await execute(f,identify(first));
 assert.equal(valid.output.result.uncertainty,'noneDetected');assert.deepEqual(valid.output.result.candidates,[]);
 assert.equal(f.service.stats().frames,0);
 assert.equal((await f.request('media.check',inspect(first))).status,404);
 const second=(await execute(f,frameInput(f))).output.result;
 const refused=await execute(f,identify(second));
 assert.equal(refused.output,null);assert.equal(f.service.stats().frames,0);assert.equal(counts.calls,2);
});

test('a failed admission write prevents capture and a lost settlement stays unknown until reconciliation',async t=>{
 const f=await objectFixture(t);
 const first=await proposed(f);
 const original=f.store.transaction.bind(f.store);
 f.store.transaction=async()=>{throw Error('Synthetic write failure');};
 const rejected=await f.request('effect.dispatch',first.approval);
 assert.notEqual(rejected.status,200);assert.equal(f.stats.captures,0);
 f.store.transaction=original;
 const p=await proposed(f);
 let writes=0;
 f.store.transaction=async(...args)=>{
  if(++writes>1)throw Error('Synthetic settlement failure');
  return original(...args);
 };
 await f.call('effect.dispatch',p.approval);
 while(f.service.stats().running)await new Promise(resolve=>setImmediate(resolve));
 f.store.transaction=original;
 assert.equal((await f.call('effect.status',p.action)).state,'outcomeUnknown');
 assert.equal(f.service.stats().frames,0);
 await f.restart();
 assert.equal((await f.call('effect.status',p.action)).state,'outcomeUnknown');
 assert.equal(f.stats.captures,1);
});

for(const backend of ['json','sqlite'])test(backend+' a registered source change retires outstanding media even when the hardware still appears healthy',async t=>{
 const f=await objectFixture(t,{backend});
 const p=await proposed(f),frame=(await execute(f,frameInput(f))).output.result;
 await f.store.transaction(state=>{state.sources['home.one.camera'].status='offline';});
 assert.equal(f.service.stats().frames,0);
 assert.equal((await f.request('media.check',inspect(frame))).status,404);
 assert.equal((await f.request('effect.dispatch',p.approval)).status,409);
 const view=await f.call('capabilities.snapshot');
 assert.equal(view.sources.find(row=>row.sourceRef==='home.one.camera').status,'offline');
 await f.store.transaction(state=>{
  state.sources['home.one.camera'].status='online';state.sources['home.one.camera'].revision++;
 });
 await assert.rejects(proposed(f));
 f.inventory[0].sourceRevision++;
 assert.equal((await execute(f,frameInput(f))).state,'completed');
 assert.equal(f.stats.captures,2);
});

test('normal shutdown during an active frame waits for the provider to finish its abort',async t=>{
 const entered=Promise.withResolvers(),stopped=Promise.withResolvers();
 const f=await objectFixture(t,{custom:{capture:async({signal})=>{
  entered.resolve();
  await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  stopped.resolve();
  signal.throwIfAborted();
 }}});
 const pending=await proposed(f);await f.call('effect.dispatch',pending.approval);
 await entered.promise;const shutdown=f.service.close();
 assert.equal(shutdown,f.service.close());
 await stopped.promise;await shutdown;
 assert.equal(f.service.stats().running,0);
 assert.equal(f.service.stats().frames,0);
});

test('a consumer can reproduce the exact approval digest without knowing private physical custody',async t=>{
 const {canonicalize}=await import('../src/contract-foundation/canonical-json.js');
 const {createHash}=await import('node:crypto');
 const hash=value=>createHash('sha256').update(canonicalize(value)).digest('hex');
 const f=await objectFixture(t);
 const {request,snapshot,review}=await proposed(f);
 const {snapshotDigest,...issued}=snapshot;
 assert.equal(hash(issued),snapshotDigest);
 assert.equal(hash([snapshot.ownerBinding,request,review.targets,review.candidates,review.disposition]),review.requestDigest);
});
