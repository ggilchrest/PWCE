import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,copyFile,writeFile,rm,rename,link,lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {StateStore,emptyState} from '../src/runtime/state-store.js';
import {SQLiteStateStore} from '../src/runtime/sqlite-state-store.js';
import {migrateJSONToSQLite,rollbackSQLiteToJSON} from '../src/runtime/sqlite-migration.js';
import {ingestObservation,getCurrent} from '../src/domain/observation-service.js';
import {queryHistory} from '../src/domain/query-service.js';
import {registerSite,registerSource} from '../src/domain/identity.js';

const offline={offline:true};
const selection={siteRef:'home.one',sourceRef:'fixture.one',externalEntityId:'sensor.fixture',property:'status'};
const now=()=>new Date('2026-03-20T04:00:00Z');
const input=index=>({...selection,eventTime:new Date(now().getTime()-50000+1000*index).toISOString(),value:index,
 freshnessMs:90000,idempotencyKey:'key-'+index});
async function setup(t){
 const dir=await mkdtemp(join(tmpdir(),'pwce-offline-publish-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const source=join(dir,'legacy.json'),dest=join(dir,'world.sqlite'),rollback=join(dir,'recovered.json');
 const state=emptyState();
 registerSite(state,selection);registerSource(state,{...selection,sourceKind:'fixture'});
 const store=new StateStore({state,backend:'json'});
 for(const n of [1,2,3,4,5])await ingestObservation(store,input(n),{now});
 const saved=await store.load();
 await writeFile(source,JSON.stringify(saved));
 const copy=async()=>{await copyFile(dest,dest+'.copy');await rename(dest+'.copy',dest);};
 return {dir,source,dest,rollback,saved,store,copy};
}
async function killAt(mode,first,last,phase){
 const worker=fork(new URL('./helpers/sqlite-crash-worker.mjs',import.meta.url),[mode,first,last,phase],{silent:true});
 let result='',cause='';
 worker.stdout.on('data',data=>result+=data);worker.stderr.on('data',data=>cause+=data);
 const timer=setTimeout(()=>worker.kill('SIGKILL'),15000);
 try{
  const [code,signal]=await once(worker,'exit');
  assert.equal(signal,'SIGKILL',phase+' did not stop at the requested boundary ('+code+') '+cause.slice(-240));
  assert.match(result,/CRASH_POINT/);
 }finally{clearTimeout(timer);}
}
const cut=at=>async phase=>{if(phase===at)throw Error('test interruption');};
const stopImport=async(f,phase)=>assert.rejects(migrateJSONToSQLite(f.source,f.dest,{...offline,onPhase:cut(phase)}),/test interruption/);
for(const phase of ['backup_written','before_publish','published']){
 test('same logical content in a substituted import destination is refused at '+phase,async t=>{
  const f=await setup(t);await stopImport(f,phase);
  if(phase==='published')await f.copy();
  else{
   const foreign=new SQLiteStateStore({path:f.dest+'.other',state:f.saved});
   await foreign.close();await rename(f.dest+'.other',f.dest);
  }
  const bytes=await readFile(f.dest);
  await assert.rejects(migrateJSONToSQLite(f.source,f.dest,offline),/conflict|mismatch|changed|EEXIST|exists/);
  assert.deepEqual(await readFile(f.dest),bytes);
 });
}
test('neither a competing migration nor a started runtime can use an unpublished destination',async t=>{
 const f=await setup(t);
 let inspected=false;
 const result=await migrateJSONToSQLite(f.source,f.dest,{offline:true,onPhase:async phase=>{
  if(phase!=='published')return;
  inspected=true;
  await assert.rejects(migrateJSONToSQLite(f.source,f.dest,offline),{code:'state_writer_active'});
  await assert.rejects(new StateStore({path:f.source,backend:'json'}).transaction(()=>{}),/migration_fenced/);
  assert.throws(()=>new SQLiteStateStore({path:f.dest}),/publication_pending/);
 }});
 assert.ok(inspected);assert.equal(result.status,'complete');
 const live=new SQLiteStateStore({path:f.dest});
 try{await assert.rejects(migrateJSONToSQLite(f.source,f.dest,offline),{code:'state_writer_active'});}
 finally{await live.close();}
 await f.copy();
 await assert.rejects(migrateJSONToSQLite(f.source,f.dest,offline),/identity|changed/);
});
test('a changed input at publication and an unexpected alias cannot be promoted or silently cleaned',async t=>{
 const f=await setup(t);
 const bytes=await readFile(f.source);
 await assert.rejects(migrateJSONToSQLite(f.source,f.dest,{offline:true,onPhase:async phase=>{
  if(phase==='before_publish')await writeFile(f.source,JSON.stringify({...f.saved,revision:f.saved.revision+1}));
 }}),/source_changed/);
 await assert.rejects(lstat(f.dest),{code:'ENOENT'});
 await writeFile(f.source,bytes);
 const extra=f.dest+'.other';
 await assert.rejects(migrateJSONToSQLite(f.source,f.dest,{offline:true,onPhase:async phase=>{
  if(phase==='linked')await link(f.dest,extra);
 }}),/identity|changed/);
 assert.equal((await lstat(extra)).nlink,3);
 await rm(extra);assert.equal((await migrateJSONToSQLite(f.source,f.dest,offline)).status,'complete');
});
test('hard exits at import checkpoints resume the same exact World, cursor and job', {timeout:60000},async t=>{
 for(const phase of ['source_fenced','backup_written','database_validated','before_publish','linked','published','receipt_written','source_retired','complete']){
  const f=await setup(t);
  const cursor=(await queryHistory(f.store,{...selection,limit:2})).nextCursor;
  await killAt('migration',f.source,f.dest,phase);
  const first=await migrateJSONToSQLite(f.source,f.dest,offline);
  const second=await migrateJSONToSQLite(f.source,f.dest,offline);
  assert.equal(second.alreadyComplete,true);
  assert.equal(first.jobId,second.jobId);assert.ok(first.jobId);
  assert.deepEqual(await readFile(first.backup),await readFile(f.source));
  const db=new SQLiteStateStore({path:f.dest});
  try{
   assert.deepEqual(await db.load(),f.saved);
   assert.deepEqual(await getCurrent(db,{...selection,now}),await getCurrent(f.store,{...selection,now}));
   assert.deepEqual(await queryHistory(db,{...selection,cursor,limit:2}),await queryHistory(f.store,{...selection,cursor,limit:2}));
   assert.equal((await ingestObservation(db,input(2),{now})).duplicate,true);
  }finally{await db.close();}
 }
});
test('hard exits during rollback preserve a post-cutover write and only expose the verified new path', {timeout:60000},async t=>{
 for(const phase of ['rollback_prepared','rollback_validated','rollback_linked','rollback_published','rollback_receipt','rollback_retired','rollback_complete']){
  const f=await setup(t);await migrateJSONToSQLite(f.source,f.dest,offline);
  const db=new SQLiteStateStore({path:f.dest});
  await ingestObservation(db,input(6),{now});const current=await db.load();await db.close();
  await killAt('rollback',f.dest,f.rollback,phase);
  if(phase!=='rollback_complete')await assert.rejects(new StateStore({backend:'json',path:f.rollback}).load(),/migration_fenced/);
  const receipt=await rollbackSQLiteToJSON(f.dest,f.rollback,offline);
  assert.equal(receipt.revision,current.revision);
  assert.equal((await rollbackSQLiteToJSON(f.dest,f.rollback,offline)).jobId,receipt.jobId);
  assert.ok(receipt.jobId);
  assert.throws(()=>new SQLiteStateStore({path:f.dest}),{code:'state_rolled_back'});
  const reopened=new StateStore({backend:'json',path:f.rollback});
  assert.deepEqual(await reopened.load(),current);
  assert.equal((await getCurrent(reopened,{...selection,now})).value,6);
  assert.equal((await ingestObservation(reopened,input(6),{now})).duplicate,true);
 }
});
test('rollback refuses a changed export and will not hide a newer acknowledged write',async t=>{
 const f=await setup(t);await migrateJSONToSQLite(f.source,f.dest,offline);
 await assert.rejects(rollbackSQLiteToJSON(f.dest,f.rollback,{...offline,onPhase:cut('rollback_published')}),/test interruption/);
 await writeFile(f.rollback,'unrelated');
 await assert.rejects(rollbackSQLiteToJSON(f.dest,f.rollback,offline),/conflict|changed|mismatch/);
 assert.equal(await readFile(f.rollback,'utf8'),'unrelated');
 const current=new SQLiteStateStore({path:f.dest});await ingestObservation(current,input(7),{now});await current.close();
 const fresh=join(f.dir,'new-export.json');
 await rollbackSQLiteToJSON(f.dest,fresh,offline);
 assert.equal((await getCurrent(new StateStore({backend:'json',path:fresh}),{...selection,now})).value,7);
 await assert.rejects(new StateStore({backend:'json',path:f.rollback}).load(),/migration_fenced/);
});
