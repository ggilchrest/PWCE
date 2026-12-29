// Isolated synthetic primary. This entry cannot select a destination or
// connect a real source or target. All pending records derive from one action.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {emptyState,StateStore} from '../src/runtime/state-store.js';
import {registerSite,registerSource} from '../src/domain/identity.js';
import {ActionService} from '../src/actions/action-service.js';
import {IncidentService} from '../src/incidents/incident-service.js';

if(!process.send)throw Error('Requires a disposable controller');
process.umask(0o077);
const root=await mkdtemp(join(await realpath(tmpdir()),'world-safety-'));
let backend,prior,completed,incidents,now=Date.now(),calls=0;
const siteRef='test.home',sourceRef='test.source',zoneRef='hall';
const current=join(root,'incidents');
async function start(kind){
 assert.ok(!backend&&['sqlite','json'].includes(kind));backend=kind;
 const input=emptyState();
 registerSite(input,{siteRef});registerSource(input,{siteRef,sourceRef,sourceKind:'fixture'});
 const store=new StateStore({backend:'json',state:input});
 const contacted=Promise.withResolvers(),release=Promise.withResolvers();
 const actions=new ActionService({store,target:{identity:'synthetic-pair',async invoke(){
  calls++;contacted.resolve();await release.promise;return {status:'succeeded',externalEffectOccurred:true};
 }}});
 const principalRef='fixture.agent',capabilityRef='home.light.set_level';
 actions.registerGrant({principalRef,siteRefs:[siteRef],capabilityRefs:[capabilityRef]});
 const {action}=await actions.authorizeDispatch({principalRef,siteRef,capabilityRef,operation:'light.set_level',
  targetEntityId:'light.synthetic',parameters:{level:0.5},executionEnvironmentRef:'test',approvalRequired:false,idempotencyKey:randomUUID()});
 const dispatch=actions.dispatch(action.actionRef);await contacted.promise;
 const state=await store.load();
 prior=state.actions[action.actionRef];
 release.resolve();await dispatch;
 completed=await store.load();
 assert.equal(completed.actions[prior.actionRef].status,'succeeded');
 assert.equal(prior.status,'started');assert.ok(prior.attemptRef);
 const path=join(root,'state.'+backend);
 const primary=new StateStore({path,backend,state});
 await primary.save();await primary.close?.();
 incidents=new IncidentService({directory:current,quotaBytes:4096,automatic:false,now:()=>now,
  zones:[{siteRef,zoneRef,enabled:true,observationAuthorized:true,recordingAuthorized:true,eventClasses:['door.open']}],
  recorder:{retain:async({from})=>({bytes:Buffer.alloc(1500,4),mime:'image/png',actualStart:from,actualEnd:from})}});
 incidents.trigger({eventRef:'test.trigger',siteRef,zoneRef,eventClass:'door.open',occurredAt:new Date(now).toISOString(),
  summary:'Synthetic local backup'});
 now+=61000;await incidents.tick();
 return {backend,state:path,incidents:current,currentIncidents:current};
}
// Publish the one fixture result that was withheld from the primary at
// capture time. This path never calls an action or chooses a new source.
async function settle(){
 assert.equal(prior.status,'started');
 const primary=new StateStore({path:join(root,'state.'+backend),backend});
 try{
  await primary.transaction(state=>{
   assert.deepEqual(state.actions[prior.actionRef],prior);
   assert.equal(state.revision+1,completed.revision);
   state.actions[prior.actionRef]=completed.actions[prior.actionRef];
   state.audit=completed.audit;
  });
  prior=completed.actions[prior.actionRef];
  assert.equal(calls,1);
  return {status:prior.status,calls};
 }finally{await primary.close?.();}
}
async function verify(folder){
 const target=join(folder,'world.'+backend),quarantine=JSON.parse(await readFile(join(folder,'restore-quarantine.json')));
 assert.equal(quarantine.dispatchAllowed,false);assert.equal(quarantine.liveBindingsAllowed,false);
 let action;
 if(backend==='sqlite'){
  assert.throws(()=>new StateStore({path:target,backend}),/quarantined/);
  const db=new DatabaseSync(target,{readOnly:true});
  try{
   assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   action=JSON.parse(db.prepare('SELECT json FROM actions WHERE key=?').get(prior.actionRef).json);
  }finally{db.close();}
 }else{
  await assert.rejects(new StateStore({path:target,backend}).load(),/quarantined/);
  action=JSON.parse(await readFile(target,'utf8')).actions[prior.actionRef];
 }
 assert.deepEqual(action,prior);assert.equal(calls,1);
 const metadata=JSON.parse(await readFile(join(folder,'incidents','incidents.json')));
 assert.equal(metadata.incidents.length,1);assert.equal(metadata.incidents[0].state,'expired');
 return {attemptIdentity:'same',initialCalls:calls,additionalCalls:0,incident:'expired',backend,quarantined:true};
}
let serial=Promise.resolve();
process.on('message',msg=>{serial=serial.then(async()=>{
 try{
  let result;
  if(msg.op==='start')result=await start(msg.backend);
  else if(msg.op==='settle')result=await settle();
  else if(msg.op==='expire'){now+=31*86400000;incidents.expire();result=true;}
  else if(msg.op==='verify')result=await verify(msg.folder);
  else throw Error('Unknown fixture operation');
  process.send?.({id:msg.id,result});
 }catch{process.send?.({id:msg.id,error:'paired_world_fixture_failed'});}
});});
process.once('disconnect',async()=>{await serial;incidents?.close();await rm(root,{recursive:true,force:true});});
