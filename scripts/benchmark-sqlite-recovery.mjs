// Disposable local benchmark only. The only target is a counted in-memory
// promise. Refuse any arguments that might suggest an operational path.
import assert from 'node:assert/strict';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {mkdtemp,rm,stat,readFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {startEventLoopProbe} from './lib/event-loop-probe.mjs';
import {common,origin,round,sourceAt,seedState,workloadSource} from './lib/storage-benchmark.mjs';

if(process.argv.length!==2)throw Error('Only disposable paths are supported');
const source=sourceAt(new URL('../',import.meta.url));
const {StateStore,emptyState}=await import(source('src/runtime/state-store.js'));
const {SQLiteStateStore}=await import(source('src/runtime/sqlite-state-store.js'));
const {createStateBackup,restoreStateBackup}=await import(source('src/runtime/recovery.js'));
const {ActionService}=await import(source('src/actions/action-service.js'));
const domain=await workloadSource(source);
const {queryHistory,getCurrent,ingestObservation}=domain;
const history=Number(process.env.PWCE_BENCH_HISTORY??10000),samples=Number(process.env.PWCE_BENCH_SAMPLES??40);
const opens=Number(process.env.PWCE_BENCH_OPENS??5);
for(const [value,lo,hi]of [[history,256,100000],[opens,2,100],[samples,4,5000]])
 if(!Number.isInteger(value)||value<lo||value>hi)throw Error('Invalid synthetic workload size');
const now=()=>new Date('2026-01-04T00:00:00.000Z');
const maxPending=256,rejections=16;
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const root=await mkdtemp(join(tmpdir(),'storage-boundaries-'));
const path=join(root,'state.sqlite'),backup=join(root,'copy.json');
const rows=[];
function distribution(workload,latencies,duration,extra={}){
 const sorted=latencies.slice().sort((a,b)=>a-b);
 const pct=q=>round(sorted[Math.ceil(sorted.length*q)-1]);
 assert.ok(sorted.length&&duration>0);
 rows.push({workload,samples:sorted.length,p50Ms:pct(.5),p95Ms:pct(.95),maxMs:pct(1),
  elapsedMs:round(duration),throughputPerSecond:round(sorted.length*1000/duration),rejected:0,...extra});
}
async function measure(times,fn){
 const start=performance.now();
 const result=await fn();times.push(performance.now()-start);return result;
}
let db,reader,recovered;
try{
 const seed=new StateStore({backend:'json',state:emptyState()});
 const initial=await seedState(seed,history,now,domain,{correlationId:'00000000-0000-4000-8000-000000000000'});
 const digest=hash(initial);
 const open=()=>new SQLiteStateStore({path,maxPending});
 db=new SQLiteStateStore({path,state:initial,maxPending});
 const select={...common,limit:25};
 let page=await queryHistory(db,select),offset=page.observations.length;
 const boundary=Math.floor(history*0.4);
 while(page.nextCursor&&offset+25<boundary){
  page=await queryHistory(db,{...select,cursor:page.nextCursor});offset+=page.observations.length;
 }
 const deep={...select,cursor:page.nextCursor};assert.ok(deep.cursor);
 const expected=await queryHistory(db,deep);
 const first=await getCurrent(db,{...common,now});
 await db.close({checkpoint:true});
 const initialBytes=(await stat(path)).size;
 const times=[[],[],[]];
 for(let i=0;i<opens;i++){
  db=await measure(times[0],open);
  assert.deepEqual(await measure(times[1],()=>getCurrent(db,{...common,now})),first);
  assert.deepEqual(await measure(times[2],()=>queryHistory(db,deep)),expected);
  await db.close({checkpoint:true});
 }
 for(const [i,workload]of ['reopen','currentAfterRestart','deepHistoryAfterRestart'].entries())
  distribution(workload,times[i],times[i].reduce((a,b)=>a+b,0),{processCache:'reopened',osCache:'uncontrolled'});
 db=open();
 const writer=source('src/runtime/sqlite-state-store.js').href;
 const child=await promisify(execFile)(process.execPath,['--input-type=module','-e',
   'import {SQLiteStateStore} from '+JSON.stringify(writer)+';try{const db=new SQLiteStateStore({path:process.argv[1]});await db.close();process.exitCode=1;}catch(e){if(e.code!=="state_writer_active")throw e;console.log(e.code);}',path],
   {timeout:10000});
 assert.equal(child.stdout.trim(),'state_writer_active');
 await queryHistory(db,deep);
 for(const workload of ['deepHistoryWarm','sourceMetadataInvalidation']){
  const times=[],loop=startEventLoopProbe(),start=performance.now();
  for(let i=0;i<samples;i++){
   if(workload==='deepHistoryWarm')assert.deepEqual(await measure(times,()=>queryHistory(db,deep)),expected);
   else{
    const prior=db.readNow({materialDigest:true}).materialSourceRevision;
    await db.transaction(s=>{s.sources[common.sourceRef].name='source revision '+i;},{returnState:false});
    const next=await measure(times,()=>db.readNow({materialDigest:true}).materialSourceRevision);
    assert.notEqual(next,prior);
   }
  }
  const elapsed=performance.now()-start,eventLoop=await loop.finish();
  distribution(workload,times,elapsed,{eventLoop});
 }
 const entered=Promise.withResolvers(),release=Promise.withResolvers();
 const held=db.transaction(async()=>{entered.resolve();await release.promise;},{returnState:false});
 await entered.promise;
 const pressure=startEventLoopProbe(),queueAt=performance.now(),acknowledged=[],busy=[];
 const attempts=Array.from({length:maxPending-1+rejections},(_,i)=>{
  const start=performance.now();
  const input={...common,value:i,eventTime:new Date(origin+(history+i)*1000).toISOString(),idempotencyKey:'burst-'+i};
  return ingestObservation(db,input,{now}).then(result=>{
   acknowledged.push(performance.now()-start);return result.observation.recordId;
  },error=>{
   assert.equal(error.code,'state_writer_busy');assert.equal(error.statusCode,503);
   busy.push(performance.now()-start);return null;
  });
 });
 const peak=db.metrics().queueDepth;
 release.resolve();await held;
 const ids=await Promise.all(attempts);
 assert.equal(peak,maxPending);assert.equal(busy.length,rejections);
 assert.equal(acknowledged.length,maxPending-1);
 const elapsed=performance.now()-queueAt,loop=await pressure.finish();
 distribution('saturatedObservationQueue',acknowledged,elapsed,{rejected:busy.length,peak,eventLoop:loop});
 distribution('typedBusyResponse',busy,elapsed,{type:'state_writer_busy',status:503,rejected:busy.length});
 await db.close({checkpoint:true});db=open();
 const snapshot=await db.load();
 assert.deepEqual(snapshot.observations.slice(-acknowledged.length).map(row=>row.recordId),ids.filter(Boolean));
 for(const [index,id]of ids.entries())assert.equal(snapshot.idempotencyKeys['burst-'+index],id??undefined);
 const request={principalRef:'agent.fixture',siteRef:common.siteRef,capabilityRef:'home.light.set_level',
  operation:'light.set_level',targetEntityId:'light.synthetic',parameters:{level:0.5},approvalRequired:false,
  executionEnvironmentRef:'test',idempotencyKey:'benchmark-pending'};
 const started=Promise.withResolvers(),settle=Promise.withResolvers();
 let contacts=0;
 function actions(store){
  const service=new ActionService({store,clock:now,target:{identity:'synthetic-target',async invoke(action){
   contacts++;started.resolve(action);await settle.promise;
   return {status:'succeeded',externalEffectOccurred:true};
  }}});
  service.registerGrant({principalRef:request.principalRef,siteRefs:[request.siteRef],capabilityRefs:[request.capabilityRef]});
  return service;
 }
 const effects=actions(db),pending=(await effects.authorizeDispatch(request)).action;
 const dispatch=effects.dispatch(pending.actionRef);
 try{
  const original=await Promise.race([started.promise,dispatch.then(()=>{throw Error('Expected target call');})]);
  reader=new SQLiteStateStore({path,readOnly:true});
  const saved=await actions(reader).getInvocation(original.actionRef);
  assert.equal(saved.status,'started');assert.ok(saved.attemptRef);assert.equal(saved.attemptRef,original.attemptRef);
  // A competing SQL transaction can begin while the target is blocked.
  const diagnostic=new DatabaseSync(path);
  try{diagnostic.exec('BEGIN IMMEDIATE; ROLLBACK;');}finally{diagnostic.close();}
  await db.transaction(s=>{s.audit.push({type:'synthetic.while_pending',recordedAt:now().toISOString()});},{returnState:false});
  const readerTimes=[],loop=startEventLoopProbe(),begin=performance.now();
  let copying=true;
  const copied=createStateBackup(reader,backup,{now}).then(()=>null,error=>error).finally(()=>{copying=false;});
  while(copying&&readerTimes.length<250000){
   await measure(readerTimes,()=>getCurrent(db,{...common,now}));
   await yieldTurn();
  }
  const failure=await copied;if(failure)throw failure;
  const backupMs=performance.now()-begin,eventLoop=await loop.finish();
  distribution('currentDuringBackup',readerTimes,backupMs,{eventLoop,backupMs:round(backupMs),backupBytes:(await stat(backup)).size});
  const copy=JSON.parse(await readFile(backup,'utf8'));
  assert.equal(copy.state.actions[original.actionRef].attemptRef,saved.attemptRef);
  assert.equal(copy.state.actions[original.actionRef].status,'started');
  await reader.close();reader=null;
  const destination=join(root,'isolated','fresh.sqlite');
  await restoreStateBackup(destination,backup,{backend:'sqlite'});
  recovered=new SQLiteStateStore({path:destination});
  const replay=actions(recovered);
  assert.equal((await replay.authorizeDispatch(request)).duplicate,true);
  assert.equal((await replay.dispatch(original.actionRef)).status,'outcome_unknown');
  assert.equal((await replay.getInvocation(original.actionRef)).attemptRef,original.attemptRef);
  assert.equal(contacts,1);
 }finally{settle.resolve();await dispatch;}
 assert.equal((await effects.getInvocation(pending.actionRef)).status,'succeeded');
 await db.close({checkpoint:true});
 console.log(JSON.stringify({format:'pwce-sqlite-boundaries.v1',revision:process.env.PWCE_BENCH_REVISION??'working-tree',
  node:process.version,platform:process.platform,arch:process.arch,sqlite:process.versions.sqlite,
  history,offset,maxPending,initialBytes,finalBytes:(await stat(path)).size,syntheticStateSha256:digest,
  competingWriter:'state_writer_active',orderedAcknowledgments:acknowledged.length,abandoned:0,
  calls:contacts,recoveryCalls:contacts-1,writeTransactionWhileWaiting:false,clock:'performance.now() in milliseconds',rows},null,2));
}finally{
 try{await reader?.close();await recovered?.close();await db?.close();}
 finally{await rm(root,{recursive:true,force:true});}
}
