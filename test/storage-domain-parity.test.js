import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {StateStore,emptyState} from '../src/runtime/state-store.js';
import {SQLiteStateStore} from '../src/runtime/sqlite-state-store.js';
import {migrateJSONToSQLite,rollbackSQLiteToJSON} from '../src/runtime/sqlite-migration.js';
import {registerSite,registerSource} from '../src/domain/identity.js';
import {ingestObservation,getCurrent} from '../src/domain/observation-service.js';
import {queryHistory} from '../src/domain/query-service.js';
import {ActionService} from '../src/actions/action-service.js';
import {ApprovalService} from '../src/actions/approval-service.js';
import {ConditionService} from '../src/conditions/condition-service.js';
import {GatewayService} from '../src/gateway/gateway-service.js';
import {IncidentService} from '../src/incidents/incident-service.js';
import {createIncidentBackup,restoreIncidentBackup} from '../src/incidents/recovery.js';

const at=Date.parse('2026-09-24T03:00:00Z'),stamp=ms=>new Date(at+ms).toISOString(),clock=()=>new Date(at);
const siteRef='home.one',sourceRef='source.synthetic',principalRef='agent.fixture';
const binding={bindingRef:'binding.synthetic',sourceRef,worldRef:'world.personal.v1',siteRef,zoneRef:'zone.one',
 eventClasses:['smoke.detected'],maximumSeverity:'critical',basis:'synthetic',enabled:true};
const event={conditionKey:'condition.one',eventRef:'event.one',sourceRevision:1,transition:'open',
 eventClass:'smoke.detected',severity:'critical',summary:'Synthetic condition',occurredAt:stamp(0),
 freshUntil:stamp(30000),expiresAt:stamp(60000),qualification:{state:'qualified',confidence:0.9,
  limitations:['Synthetic fixture only.'],evidenceRefs:['synthetic:evidence.one']}};
const request={principalRef,siteRef,capabilityRef:'home.light.set_level',operation:'light.set_level',
 targetEntityId:'light.synthetic',parameters:{level:0.5},approvalRequired:false,executionEnvironmentRef:'test',
 idempotencyKey:'retained-attempt'};
const selection={siteRef,sourceRef,externalEntityId:'sensor.fixture',property:'temperature'};
const sample=index=>({...selection,eventTime:stamp(index*1000-10000),value:index,freshnessMs:20000,idempotencyKey:'obs-'+index});
const conditions=store=>new ConditionService({store,bindings:[binding],now:()=>at});
const effects=(store,invoke)=>{
 const service=new ActionService({store,clock,target:{identity:'synthetic-only',invoke}});
 service.registerGrant({principalRef,siteRefs:[siteRef],capabilityRefs:[request.capabilityRef]});
 return service;
};
const gateway=store=>{
 const service=new GatewayService({store,clock});
 const account={principalRef,token:'fixture-only-not-an-operational-token',siteRefs:[siteRef]};
 service.registerPrincipal(account);
 const {authorityContextRef}=service.issueAuthorityContext(account);
 return {close:()=>service.close(),events:(afterCursor='0')=>service.request({operation:'events.subscribe',siteRef,afterCursor,authorityContextRef})};
};

test('conversion and later rollback retain ordered replay, condition identity, approval, attempt and independent incident custody',async t=>{
 const root=await mkdtemp(join(tmpdir(),'world-parity-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const legacy=join(root,'source.json'),dest=join(root,'world.sqlite'),reversed=join(root,'after.json');
 const files=join(root,'incident'),archive=join(root,'incident-snapshot'),reopened=join(root,'incident-recovery');
 const initial=emptyState();registerSite(initial,{siteRef});registerSource(initial,{siteRef,sourceRef,sourceKind:'fixture'});
 const origin=new StateStore({backend:'json',state:initial});
 const first=gateway(origin);t.after(()=>first.close());
 await first.events();
 for(const i of [0,1,2,3,4])await ingestObservation(origin,sample(i),{now:clock});
 const query={...selection,limit:2};
 const page=await queryHistory(origin,query),second=await queryHistory(origin,{...query,cursor:page.nextCursor});
 const original=await getCurrent(origin,{...selection,now:clock});
 const condition=await conditions(origin).ingest(binding.bindingRef,event);
 const approvals=new ApprovalService({store:origin,clock});
 const {approvalRef}=await approvals.request({request:{...request,idempotencyKey:'approval-test'},requestedBy:principalRef});
 const accepted=await approvals.approve({approvalRef,approvedBy:'synthetic-owner'});
 let time=Date.now();
 const incidents=new IncidentService({directory:files,quotaBytes:4096,automatic:false,now:()=>time,
  zones:[{siteRef,zoneRef:'zone.one',enabled:true,observationAuthorized:true,recordingAuthorized:true,eventClasses:['door.open']}],
  recorder:{retain:async({from})=>({bytes:Buffer.alloc(1500,9),mime:'image/png',actualStart:from,actualEnd:from})}});
 t.after(()=>incidents.close());
 const incident=incidents.trigger({eventRef:'test.trigger',siteRef,zoneRef:'zone.one',eventClass:'door.open',
  occurredAt:new Date(time).toISOString(),summary:'Synthetic recovery event'});
 time+=61000;await incidents.tick();
 assert.equal((await createIncidentBackup(files,archive)).retained,1);
 const meta=await readFile(join(files,'incidents.json'));
 await origin.transaction(s=>{s.privateExtension={incidentRef:incident.evidenceRef};});
 let attempts=0;
 const held=Promise.withResolvers(),release=Promise.withResolvers();
 const live=effects(origin,async submitted=>{
  attempts++;held.resolve(submitted);await release.promise;
  return {status:'outcome_unknown',externalEffectOccurred:'unknown'};
 });
 const {action}=await live.authorizeDispatch(request);
 const dispatch=live.dispatch(action.actionRef);
 let pending,expected,events;
 try{
  pending=await Promise.race([held.promise,dispatch.then(()=>{throw Error('Expected one synthetic attempt');})]);
  events=await first.events();assert.ok(events.events.length>=5);
  expected=await origin.load();
  assert.equal(expected.actions[action.actionRef].status,'started');
  await writeFile(legacy,JSON.stringify(expected));
 }finally{release.resolve();await dispatch;first.close();}
 const migration=await migrateJSONToSQLite(legacy,dest,{offline:true});
 assert.equal(migration.status,'complete');
 const readback=async(store,before)=>{
  assert.deepEqual(await store.load(),before);
  assert.deepEqual(await getCurrent(store,{...selection,now:clock}),original);
  assert.deepEqual(await queryHistory(store,{...query,cursor:page.nextCursor}),second);
  const replay=gateway(store);
  try{
   const actual=await replay.events();
   assert.equal(actual.resyncRequired,false);
   assert.deepEqual(actual.events.slice(0,events.events.length),events.events);
   const cursor=events.events[1].cursor;
   assert.deepEqual((await replay.events(cursor)).events.slice(0,events.events.length-2),events.events.slice(2));
  }finally{replay.close();}
  const result=await conditions(store).ingest(binding.bindingRef,event);
  assert.ok(result.duplicate);assert.equal(result.condition.conditionRef,condition.condition.conditionRef);
  assert.equal((await ingestObservation(store,sample(3),{now:clock})).duplicate,true);
  assert.deepEqual(await new ApprovalService({store,clock}).get({approvalRef}),accepted);
  const recovered=effects(store,async()=>{attempts++;throw Error('Unexpected second effect');});
  assert.equal((await recovered.authorizeDispatch(request)).duplicate,true);
  assert.equal((await recovered.getInvocation(action.actionRef)).attemptRef,pending.attemptRef);
  assert.equal((await recovered.dispatch(action.actionRef)).status,'outcome_unknown');
  assert.equal(attempts,1);
 };
 const db=new SQLiteStateStore({path:dest});
 let latest;
 try{
  await readback(db,expected);
  await db.transaction(s=>{s.privateExtension.acknowledged='after-conversion';});
  latest=await db.load();
 }finally{await db.close();}
 await rollbackSQLiteToJSON(dest,reversed,{offline:true});
 const restored=new StateStore({path:reversed,backend:'json'});
 await readback(restored,latest);
 assert.equal((await restored.load()).privateExtension.acknowledged,'after-conversion');
 assert.deepEqual(await readFile(join(files,'incidents.json')),meta);
 const receipt=await restoreIncidentBackup(archive,files,reopened);
 assert.equal(receipt.recorderActivated,false);assert.equal(receipt.retained,1);
 const inspection=new IncidentService({directory:reopened,quotaBytes:4096,automatic:false});
 try{assert.equal(inspection.get(latest.privateExtension.incidentRef,[siteRef]).state,'ready');}
 finally{inspection.close();}
});
