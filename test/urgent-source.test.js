import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {once} from 'node:events';
import {ConditionService} from '../src/conditions/condition-service.js';
import {StateStore,emptyState} from '../src/runtime/state-store.js';
import {createStudioHttpServer} from '../src/http/dev-server.js';
import {urgentConditionContracts as contract} from '../src/gateway/urgent-condition-contracts.js';

const at=Date.parse('2027-01-07T22:00:00Z'),iso=n=>new Date(n).toISOString();
const binding={bindingRef:'binding.synthetic',sourceRef:'source.synthetic',worldRef:'world.personal.v1',siteRef:'home.one',zoneRef:'zone.one',
  eventClasses:['fixture.signal'],maximumSeverity:'critical',basis:'synthetic',maximumFreshnessMs:30000,maximumInputAgeMs:10000,enabled:true};
const event=(n=1,transition='open',key='one',now=at)=>({conditionKey:key,eventRef:'event.'+n,sourceRevision:n,transition,
  eventClass:'fixture.signal',severity:'critical',summary:'Synthetic test condition.',occurredAt:iso(now),
  freshUntil:iso(now+25000),expiresAt:iso(now+60000),qualification:{state:'qualified',confidence:0.9,limitations:[],evidenceRefs:['fixture.basis']}});
const identity={assistantRef:'assistant.one',endpointRef:'endpoint.one',participantRefs:['person.one'],audienceRef:'private'};
const snapshot={operation:'snapshot',authorityContextRef:'test.authority',worldRef:binding.worldRef,executionEnvironmentRef:'normal',siteRef:binding.siteRef,...identity,deadline:iso(at+10000)};
const scope={principalRef:'agent.fixture',assertCurrent:()=>{}};
const ref=binding.bindingRef;
const boundary=throughSourceRevision=>({throughSourceRevision,proofRef:'synthetic.ack.'+throughSourceRevision});

async function setup(t,backend='sqlite'){
  const dir=await mkdtemp(join(tmpdir(),'urgent-host-'));
  const path=join(dir,backend==='sqlite'?'state.sqlite':'world.json');
  const opened=new Set();
  const open=()=>{
    const store=new StateStore({path,backend});
    opened.add(store);return store;
  };
  t.after(async()=>{for(const store of opened)await store.close?.();await rm(dir,{recursive:true,force:true});});
  return {open};
}

for(const backend of ['json','sqlite'])test(backend+' retires only terminal conditions behind a durable source boundary across restart',async t=>{
  const {open}=await setup(t,backend),store=open();
  const service=new ConditionService({store,bindings:[binding],now:()=>at,maximumConditions:2,ordered:true});
  const first=await service.ingest(ref,event());
  const terminal=await service.ingest(ref,event(2,'resolve'));
  const conditionRef=first.condition.conditionRef;
  assert.equal(terminal.condition.revision,2);
  const original=await service.request({...snapshot,operation:'acknowledge',conditionRef,revision:2},scope);
  await service.ingest(ref,event(3,'open','other'));
  await assert.rejects(service.ingest(ref,event(4,'open','third')),/capacity_exceeded/);
  await assert.rejects(service.checkpoint(ref,boundary(4)),/boundary/);
  await assert.rejects(service.checkpoint(ref,{throughSourceRevision:2}),/boundary/);
  const result=await service.checkpoint(ref,boundary(2));
  assert.equal(result.retired,1);
  assert.equal((await service.checkpoint(ref,boundary(2))).retired,0);
  await assert.rejects(service.checkpoint(ref,boundary(1)),/boundary/);
  const saved=(await store.load()).urgentConditions;
  assert.equal(saved.version,2);assert.ok(saved.retired[conditionRef]);
  assert.ok(!saved.conditions[conditionRef]);
  assert.deepEqual(Object.values(saved.acknowledgments),[original.acknowledgment]);
  assert.equal(Object.keys(saved.dedup).length,1);
  const gap=await service.request({...snapshot,operation:'changes',afterCursor:0},scope);
  assert.equal(gap.status,'resyncRequired');
  const active=await service.request(snapshot,scope);
  assert.equal(active.conditions.length,1);
  assert.equal(active.conditions[0].sourceRevision,3);
  await store.close?.();
  const resumed=new ConditionService({store:open(),bindings:[binding],now:()=>at,maximumConditions:2,ordered:true});
  await assert.rejects(resumed.ingest(ref,event(2,'open','otherKey')),/revision_stale/);
  await assert.rejects(resumed.ingest(ref,event(4,'open','one')),/terminal/);
  assert.equal((await resumed.ingest(ref,event(4,'open','third'))).condition.revision,1);
  assert.equal((await resumed.request(snapshot,scope)).nextCursor,4);
});

test('strict source order is scoped and cannot accept changed duplicates or refresh while offline',async()=>{
  const store=new StateStore({state:emptyState()}),service=new ConditionService({store,bindings:[binding],now:()=>at,ordered:true});
  await service.ingest(ref,event(4));
  assert.ok((await service.ingest(ref,event(4))).duplicate);
  await assert.rejects(service.ingest(ref,{...event(4),summary:'Different'}),/identity_conflict/);
  await assert.rejects(service.ingest(ref,event(3,'open','other')),/revision_stale/);
  await assert.rejects(service.ingest(ref,event(5,'update'),{current:()=>false}),/source_unavailable/);
  const previous=(await service.request(snapshot,scope)).conditions[0];
  assert.equal(previous.sourceRevision,4);
  await service.suspend(ref);
  const offline=(await service.request(snapshot,scope)).conditions[0];
  assert.equal(offline.qualification.state,'unavailable');
  assert.equal(offline.sourceRevision,4);
  assert.equal(offline.freshUntil,previous.freshUntil);
  await service.suspend(ref);
  assert.equal((await service.request(snapshot,scope)).conditions[0].revision,offline.revision);
  assert.equal((await service.ingest(ref,event(5,'update'))).condition.qualification.state,'qualified');
  const legacy=new ConditionService({store,bindings:[binding],now:()=>at});
  await assert.rejects(legacy.checkpoint(ref,boundary(5)),/boundary/);
});

test('full 256-condition and 5000-event ceilings fail closed without replay evidence',async()=>{
  const store=new StateStore({state:emptyState()}),service=new ConditionService({store,bindings:[binding],now:()=>at,ordered:true});
  for(let i=1;i<=256;i++)await service.ingest(ref,event(i,'open','key.'+i));
  await assert.rejects(service.ingest(ref,event(257,'open','more')),/capacity_exceeded/);
  await assert.rejects(service.request(snapshot,scope),/snapshot_limit/);
  await store.transaction(state=>{
    const s=state.urgentConditions,conditionRef=Object.keys(s.conditions)[0];
    // Seed remaining retained dedup entries directly to avoid a quadratic load test.
    for(let n=256;n<5000;n++){
      const hash=createHash('sha256').update('retained-'+n).digest('hex');
      s.dedup[hash]={digest:hash,conditionRef};
    }
  });
  await assert.rejects(service.ingest(ref,event(257,'update','key.1')),/capacity_exceeded/);
  const state=(await store.load()).urgentConditions;
  assert.equal(state.sequence,256);assert.equal(Object.keys(state.dedup).length,5000);
});

test('compaction requires an ordered owner, never fabricates a restart checkpoint or drops a terminal receipt',async()=>{
  const store=new StateStore({state:emptyState()});
  const service=new ConditionService({store,bindings:[binding],now:()=>at,ordered:true});
  await service.ingest(ref,event(1));
  const {condition}=await service.ingest(ref,event(2,'resolve'));
  await service.request({...snapshot,operation:'acknowledge',conditionRef:condition.conditionRef,revision:2},scope);
  await assert.rejects(service.checkpoint(ref,boundary(2),{current:()=>false}),/unavailable/);
  assert.equal((await store.load()).urgentConditions.version,1);
  await service.checkpoint(ref,boundary(2));
  const state=await store.load();
  assert.equal(state.urgentConditions.events.length,0);
  assert.equal((await service.request(snapshot,scope)).nextCursor,2);
  await assert.rejects(service.ingest(ref,{...event(3,'open','other'),eventRef:'event.1'}),/event_retired/);
  for(const alter of [
    s=>s.version=1,s=>s.version=99,s=>delete s.replay,s=>s.prunedThrough=42,s=>s.retiredEvents=[],
    s=>Object.values(s.replay)[0].throughSourceRevision=1,
    s=>Object.values(s.retired)[0].revision=0,s=>Object.values(s.acknowledgments)[0].revision=10
  ]){
    const copy=structuredClone(state);alter(copy.urgentConditions);
    const recovered=new ConditionService({store:new StateStore({state:copy}),bindings:[binding],now:()=>at});
    await assert.rejects(recovered.request(snapshot,scope),/custody_invalid/);
  }
});

async function launch(t,store,options={}){
  let handle,closes=0;
  const token=randomUUID(),studioToken=randomUUID();
  const connector=async input=>{
    handle=input;
    return {async close(){closes++;await options.holdClose?.();}};
  };
  const studio=await createStudioHttpServer({store,env:{PWCE_GATEWAY_TOKEN:token,PWCE_STUDIO_TOKEN:studioToken},
    conditionSource:{bindings:[binding],connect:connector,...options.configuration}});
  t.after(async()=>{if(studio.close)await studio.close();else if(studio.server.listening){studio.server.closeAllConnections();studio.server.close();}});
  studio.server.listen(0,'127.0.0.1');await once(studio.server,'listening');
  const origin='http://127.0.0.1:'+studio.server.address().port;
  const post=async(path,body)=>{
    const result=await fetch(origin+'/gateway/v1/'+path,{method:'POST',headers:{authorization:'Bearer '+token,
      'content-type':'application/json','x-pwce-condition-contract':contract.bundleDigest},body:JSON.stringify(body),signal:AbortSignal.timeout(3000)});
    return {status:result.status,body:await result.json()};
  };
  const authority=await post('authority',{...identity,siteRefs:[binding.siteRef]});
  const read=(extra={},path='conditions')=>post(path,{...snapshot,...extra,authorityContextRef:authority.body.authorityContextRef,deadline:iso(Date.now()+5000)});
  const health=async()=>(await fetch(origin+'/api/health?siteRef=home.one',{headers:{authorization:'Bearer '+studioToken}})).json();
  return {handle,studio,read,health,closes:()=>closes};
}

test('Studio connects only an approved source, persists exact acknowledgments through restart, and exposes no HTTP input',async t=>{
  const {open}=await setup(t);
  const first=open();
  const {handle,studio,read,closes,health}=await launch(t,first);
  assert.ok(handle);
  assert.deepEqual((await read()).body.conditions,[]);
  assert.equal((await read({operation:'ingest'},'conditions/ingest')).status,404);
  const source=event(1,'open','stable',Date.now());
  await assert.rejects(handle.emit(ref,source),/source_unavailable/);
  await handle.setOnline(ref,true);
  await assert.rejects(handle.emit('unknown',source),/not_authorized/);
  const received=await handle.emit(ref,source);
  assert.equal(received.duplicate,false);
  assert.ok((await handle.emit(ref,source)).duplicate);
  const {conditionRef}=received.condition;
  const page=await read({operation:'changes',afterCursor:0});
  assert.equal(page.status,200);assert.equal(page.body.conditions.length,1);
  assert.equal(page.body.conditions[0].conditionRef,conditionRef);
  const receipt=await read({operation:'acknowledge',conditionRef,revision:1});
  assert.equal(receipt.body.acknowledgment.revision,1);
  assert.equal((await health()).urgentConditions.status,'connected');
  await handle.setOnline(ref,false);
  assert.equal((await health()).urgentConditions.status,'offline');
  await assert.rejects(handle.emit(ref,event(2,'update','stable',Date.now())),/source_unavailable/);
  const disabled=await read();
  assert.equal(disabled.body.conditions[0].qualification.state,'unavailable');
  assert.equal(disabled.body.conditions[0].sourceRevision,1);
  await handle.setOnline(ref,true);
  assert.equal((await read()).body.conditions[0].qualification.state,'unavailable');
  await handle.emit(ref,event(2,'update','stable',Date.now()));
  const terminal=await handle.emit(ref,event(3,'resolve','stable',Date.now()));
  const ack={operation:'acknowledge',conditionRef,revision:terminal.condition.revision};
  const last=(await read(ack)).body;
  await studio.close();await studio.close();
  assert.equal(closes(),1);assert.equal(handle.signal.aborted,true);
  await assert.rejects(handle.emit(ref,source),/unavailable/);
  await first.close();
  const second=await launch(t,open());
  assert.equal((await second.read()).body.conditions[0].status,'resolved');
  assert.deepEqual((await second.read(ack)).body.acknowledgment,last.acknowledgment);
  await second.handle.setOnline(ref,true);
  await assert.rejects(second.handle.emit(ref,event(4,'open','stable',Date.now())),/terminal/);
  assert.equal((await second.handle.checkpoint(ref,boundary(3))).retired,1);
  assert.equal((await second.read()).body.conditions.length,0);
  await second.studio.close();
});

test('no connector starts on bad binding or failed custody and disabled Studio retains the original 503',async t=>{
 const store=new StateStore({state:emptyState()});let calls=0;
 const connect=async()=>{calls++;return {close(){}};};
 for(const bindings of [[],[binding,binding],[{...binding,siteRef:'home.two'}],[{...binding,worldRef:'other'}],
   [{...binding,maximumFreshnessMs:undefined}],[{...binding,eventClasses:[]}]]){
    await assert.rejects(createStudioHttpServer({store,env:{},conditionSource:{bindings,connect}}));
 }
 const corrupt=new StateStore({state:{...emptyState(),urgentConditions:{version:2,sequence:-1}}});
 await assert.rejects(createStudioHttpServer({store:corrupt,env:{},conditionSource:{bindings:[binding],connect}}),/custody_invalid/);
 await assert.rejects(createStudioHttpServer({store,env:{PWCE_GATEWAY_DISPATCHER_TOKEN:'invalid'},
   conditionSource:{bindings:[binding],connect}}),/trusted dispatcher/);
 assert.equal(calls,0);
 const {studio,read}=await launch(t,store,{configuration:{enabled:false}});
 assert.equal((await read()).status,503);
 assert.equal((await read()).body.error.code,'conditions_not_configured');
 await studio.close();
});

test('connector failures stay local and capacity pressure is visible without disclosing source data',async t=>{
 const {open}=await setup(t);
 const disconnected=await launch(t,open(),{configuration:{connect:async()=>{throw Error('private connection details');}}});
 const refusal=await disconnected.read();
 assert.equal(refusal.status,503);
 assert.equal(refusal.body.error.code,'condition_source_unavailable');
 assert.doesNotMatch(JSON.stringify(refusal),/private connection/);
 assert.equal((await disconnected.health()).urgentConditions.status,'unavailable');
 await disconnected.studio.close();
 await disconnected.studio.store.close();
 const {handle,studio,health}=await launch(t,open(),{configuration:{maximumConditions:1}});
 await handle.setOnline(ref,true);
 await handle.emit(ref,event(1,'open','one',Date.now()));
 await assert.rejects(handle.emit(ref,event(2,'open','two',Date.now())),/capacity_exceeded/);
 const view=(await health()).urgentConditions;
 assert.equal(view.status,'capacity');
 assert.doesNotMatch(JSON.stringify(view),/fixture.signal|Synthetic test|zone.one/);
 await studio.close();
});

test('queued work is fenced on withdrawal and close drains the connector exactly once',async t=>{
 const {open}=await setup(t),store=open(),gate=Promise.withResolvers(),closing=Promise.withResolvers();
 const {studio,handle,closes}=await launch(t,store,{holdClose:()=>closing.promise});
 await handle.setOnline(ref,true);
 const original=store.transaction.bind(store);
 store.transaction=async(...args)=>{await gate.promise;return original(...args);};
 const inFlight=handle.emit(ref,event(1,'open','one',Date.now()));
 const denied=assert.rejects(inFlight,/source_unavailable/);
 let done=false;const close=studio.close().then(()=>{done=true;});
 assert.equal(handle.signal.aborted,true);
 gate.resolve();await denied;
 assert.equal(done,false);closing.resolve();await close;
 assert.equal(closes(),1);
 assert.deepEqual((await store.load()).urgentConditions.conditions,{});
});

test('a connector withdrawal during a queued consumer read fails closed even when the query already selected a record',async t=>{
  const {open}=await setup(t),store=open();
  const {handle,read,studio}=await launch(t,store);
  await handle.setOnline(ref,true);
  await handle.emit(ref,event(1,'open','open',Date.now()));
  const transaction=store.transaction.bind(store);
  const ready=Promise.withResolvers(),gate=Promise.withResolvers();
  store.transaction=async(...args)=>{
    const result=await transaction(...args);
    if(result.result?.profileId===contract.profileId){ready.resolve();await gate.promise;}
    return result;
  };
  const pending=read();
  try{await Promise.race([ready.promise,pending.then(()=>{throw Error('missing condition read');})]);await handle.setOnline(ref,false);}
  finally{gate.resolve();}
  const withheld=await pending;
  assert.equal(withheld.status,503);
  assert.ok(!JSON.stringify(withheld.body).includes('Synthetic test condition'));
  await studio.close();
});
