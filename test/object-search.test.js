import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {objectFixture,proposed,execute,settle,enroll,searchInput,frameInput} from './helpers/object-fixture.js';

test('an active miss discloses partial coverage without inferring absence and never opens offline sources',async t=>{
 const f=await objectFixture(t);
 const item=await enroll(f);
 f.inventory[1].status='offline';
 const search=await execute(f,searchInput(f,item,{frameBudget:1}));
 assert.equal(search.state,'completed');const result=search.output.result;
 assert.equal(result.outcome,'notDetected');
 assert.deepEqual(result.coverage.map(row=>[row.sourceRef,row.state,row.frames]),[
  ['home.one.camera','searched',1],['home.two.camera','unavailable',0]
 ]);
 assert.match(result.limitations.join(' '),/absence/i);
 assert.equal(f.stats.captures,1);assert.equal(f.stats.interpretations,1);
 assert.equal(f.service.stats().frames,0);
});
test('selection distinguishes no usable source, an excluded source and an authorized budget limit',async t=>{
 const f=await objectFixture(t);
 const item=await enroll(f);
 f.inventory[0].status='offline';f.inventory[1].status='denied';
 const absent=(await execute(f,searchInput(f,item))).output.result;
 assert.equal(absent.outcome,'unavailable');
 assert.deepEqual(absent.coverage.map(s=>s.state),['unavailable','excluded']);
 assert.equal(f.stats.captures,0);
 for(const source of f.inventory)source.status='available';
 const limited=(await execute(f,searchInput(f,item,{frameBudget:1,sourceBudget:1}))).output.result;
 assert.equal(limited.outcome,'notDetected');
 assert.deepEqual(limited.coverage.map(s=>s.reason),['measured','budget']);
 assert.equal(f.stats.captures,1);
 const blocked=searchInput(f,item,{spaceRefs:['shop']});await assert.rejects(proposed(f,blocked));
 const wrong=searchInput(f,item,{siteRefs:['home.one']});await assert.rejects(proposed(f,wrong));
 const foreign=searchInput(f,item,{sourceRefs:['private']});await assert.rejects(proposed(f,foreign));
 f.grant.revision++;f.grant.sources.shift();
 await assert.rejects(proposed(f,searchInput(f,item)));
 assert.equal(f.stats.captures,1);
});

test('identification ranks only scoped items and separates a supported search candidate from competing objects',async t=>{
 let guesses=[],calls=0;
 const f=await objectFixture(t,{custom:{identify:async ({purpose,bytes})=>{
   assert.ok(['search','identification'].includes(purpose));assert.ok(bytes.length);
   calls++;return guesses;
 }}});
 const one=await enroll(f),two=await enroll(f,{label:'blue calipers',distinct:true});
 guesses=[{itemRef:one.itemRef,score:.75}];
 const found=(await execute(f,searchInput(f,one))).output.result;
 assert.equal(found.outcome,'found');assert.equal(found.candidates[0].itemRef,one.itemRef);
 assert.equal(found.candidates[0].label,one.label);assert.ok(found.candidates[0].evidenceRefs.length);
 assert.equal(found.coverage[1].state,'excluded');
 assert.equal(found.disclosure,'localOnly');assert.equal(calls,1);
 guesses=[{itemRef:one.itemRef,score:.55},{itemRef:two.itemRef,score:.6}];
 const ambiguous=(await execute(f,searchInput(f,one))).output.result;
 assert.equal(ambiguous.outcome,'ambiguous');
 assert.deepEqual(ambiguous.candidates.map(c=>c.itemRef),[two.itemRef,one.itemRef]);
 assert.equal(f.service.stats().frames,0);
 const frame=(await execute(f,frameInput(f))).output.result;
 const distinct=await execute(f,{capability:'vision.identifySubject',parameters:{mediaRef:frame.mediaRef,purpose:frame.purpose,use:frame.use}});
 assert.equal(distinct.output.result.uncertainty,'ambiguous');
 assert.equal(distinct.output.result.candidates[0].itemRef,two.itemRef);
 assert.equal(f.service.stats().frames,0);
});
for(const mode of ['cancel','deadline','withdrawal'])test('a stalled provider cannot return more results after '+mode,{timeout:10000},async t=>{
 const entered=Promise.withResolvers(),finish=Promise.withResolvers();
 let calls=0;
 const f=await objectFixture(t,{custom:{identify:async input=>{calls++;entered.resolve(input);return finish.promise;}}});
 const item=await enroll(f);
 const {action,approval}=await proposed(f,searchInput(f,item));
 await f.call('effect.dispatch',approval);
 try{
  const provider=await Promise.race([entered.promise,settle(f,action).then(()=>assert.fail('Search settled before entering the provider'))]);
  const running=await f.call('effect.status',action);
  assert.equal(running.progress.frames,1);assert.equal(running.progress.sources,1);
  if(mode==='cancel')await f.call('effect.cancel',action);
  if(mode==='deadline'){f.clock.now+=3000;f.service.stats();}
  if(mode==='withdrawal'){f.grant.revision++;f.service.stats();}
  assert.ok(provider.signal.aborted);assert.ok(provider.bytes.every(v=>v===0));
  assert.equal(f.service.stats().frames,0);
  if(mode==='withdrawal')assert.notEqual((await f.request('effect.status',action)).status,200);
  else{
   const result=await settle(f,action);
   assert.equal(result.state,mode==='cancel'?'cancelled':'timedOut');
   assert.equal(result.output.result.outcome,mode==='cancel'?'outcomeUnknown':'timedOut');
   assert.equal(result.output.result.coverage.length,2);
   assert.deepEqual(result.output.result.candidates,[]);
  }
 }finally{finish.resolve([{itemRef:item.itemRef,score:1}]);}
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.stats.captures,1);assert.equal(calls,1);
 assert.equal(f.service.stats().frames,0);
});
