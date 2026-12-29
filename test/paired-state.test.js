import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm,readFile,writeFile,access} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {StateStore,emptyState} from '../src/runtime/state-store.js';

import {registerSite,registerSource} from '../src/domain/identity.js';
import {ingestObservation} from '../src/domain/observation-service.js';

const pending={actionRef:'fixture.action',idempotencyKey:'fixture.one',status:'started',attemptRef:'fixture.attempt',
 startedAt:'2026-01-01T00:00:00.000Z'};
const run=async(path,backend,operation,folder)=>{
 const {stdout}=await promisify(execFile)(process.execPath,[fileURLToPath(new URL('../scripts/pwce-state-backup.mjs',import.meta.url)),operation,folder],{
  cwd:dirname(folder),
  env:{PATH:process.env.PATH,HOME:tmpdir(),PWCE_STATE_PATH:path,...(backend?{PWCE_STORAGE_BACKEND:backend}:{})}});
 return JSON.parse(stdout);
};
for(const backend of ['json','sqlite']){
 test(backend+' paired backup requires the original backend, excludes login material and verifies offline attempt identity',async t=>{
  const root=await mkdtemp(join(await realpath(tmpdir()),'pair-pwce-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const path=join(root,'source.'+backend),archive=join(root,'backup'),target=join(root,'copy','world.'+backend);
  const state=emptyState();state.studioAuth={username:'fixture-secret-login'};
  state.revision=9;state.actions[pending.actionRef]=pending;
  const db=new StateStore({path,state,backend});await db.save();await db.close?.();
  const backup=await run(path,backend,'--paired-snapshot',archive);
  assert.equal(backup.backend,backend);assert.equal(backup.revision,9);assert.equal(backup.pending,1);
  assert.doesNotMatch(JSON.stringify(backup),/fixture-secret-login|fixture.attempt/);
  assert.doesNotMatch(await readFile(join(archive,'state-backup.json'),'utf8'),/fixture-secret-login/);
  await assert.rejects(run(path,backend,'--paired-snapshot',archive));
  await assert.rejects(run(target,undefined,'--paired-restore',archive));
  const wrong=backend==='json'?'sqlite':'json';
  await assert.rejects(run(join(root,'copy','world.'+wrong),wrong,'--paired-restore',archive));
  await assert.rejects(access(target));
  const receipt=await run(target,backend,'--paired-restore',archive);
  assert.equal(receipt.quarantined,true);
  assert.equal(receipt.revision,9);assert.equal(receipt.pendingDigest,backup.pendingDigest);
  assert.equal(receipt.backend,backend);assert.equal(receipt.integritySha256,backup.integritySha256);
  const bytes=await readFile(target);
  await assert.rejects(run(target,backend,'--paired-restore',archive));
  assert.deepEqual(await readFile(target),bytes);
  if(backend==='sqlite'){
   assert.throws(()=>new StateStore({path:target,backend}),/quarantined/);
   const offline=new DatabaseSync(target,{readOnly:true});
   try{assert.deepEqual(JSON.parse(offline.prepare('SELECT json FROM actions').get().json),pending);}
   finally{offline.close();}
  }else{
   await assert.rejects(new StateStore({path:target,backend}).load(),/quarantined/);
   assert.deepEqual(JSON.parse(bytes).actions[pending.actionRef],pending);
  }
  const malformed=join(root,'broken','world.'+backend);
  await writeFile(join(archive,'state-backup.json'),'{}');
  await assert.rejects(run(malformed,backend,'--paired-restore',archive));
  await assert.rejects(access(malformed));
 });
}

for(const backend of ['json','sqlite']){
 test(backend+' paired recovery distinguishes fresh observations from unseen approvals and action outcomes',async t=>{
  const root=await mkdtemp(join(await realpath(tmpdir()),'pair-actions-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const path=join(root,'source.'+backend),archive=join(root,'backup'),current=join(root,'current');
  const state=emptyState();
  registerSite(state,{siteRef:'home.one'});
  registerSource(state,{siteRef:'home.one',sourceRef:'synthetic.one'});
  state.revision=9;state.actions[pending.actionRef]=pending;
  const db=new StateStore({path,state,backend});
  t.after(()=>db.close?.());
  await db.save();
  const backup=await run(path,backend,'--paired-snapshot',archive);
  const inspect=(folder=archive)=>run(path,backend,'--paired-actions',folder);
  assert.deepEqual(await inspect(),{kind:'pwce.paired-actions.v1',backend,integritySha256:backup.integritySha256,
    backupRevision:9,sourceRevision:9,matched:true});
  await db.transaction(next=>{next.studioAuth={username:'private-test-login'};});
  const rotated=await inspect();assert.equal(rotated.matched,true);assert.equal(rotated.sourceRevision,10);
  await ingestObservation(db,{siteRef:'home.one',sourceRef:'synthetic.one',externalEntityId:'sensor.fixture',
    property:'temperature',idempotencyKey:'fixture.one',eventTime:'2026-10-01T08:00:00.000Z',value:20},
    {now:()=>new Date('2026-10-01T08:00:01Z')});
  assert.equal((await inspect()).matched,true);
  await db.transaction(next=>{next.actions[pending.actionRef].status='succeeded';
    next.actions[pending.actionRef].result={status:'succeeded',externalEffectOccurred:true};});
  const later=await inspect();
  assert.equal(later.matched,false);
  assert.doesNotMatch(JSON.stringify(later),/fixture|login|succeeded/);
  await run(path,backend,'--paired-snapshot',current);
  assert.equal((await inspect(current)).matched,true);
  await db.transaction(next=>{next.approvals.review={approvalRef:'review'};});
  assert.equal((await inspect(current)).matched,false);
  const alternate=join(root,'another.'+backend);
  await assert.rejects(run(alternate,backend,'--paired-actions',current));
  await assert.rejects(access(alternate));
  await assert.rejects(run(path,undefined,'--paired-actions',current));
 });
}

test('read-only JSON recovery never creates, repairs or mutates its selected primary',async t=>{
 const root=await mkdtemp(join(await realpath(tmpdir()),'pair-read-'));
 t.after(()=>rm(root,{force:true,recursive:true}));
 const path=join(root,'source.json');
 const read=()=>new StateStore({backend:'json',path,readOnly:true});
 await assert.rejects(read().load(),{code:'ENOENT'});
 await assert.rejects(access(path));
 const original=JSON.stringify(emptyState());
 await writeFile(path,original);
 const current=read();
 assert.equal((await current.load()).revision,0);
 await assert.rejects(current.save(),/read.only/i);
 let called=false;
 await assert.rejects(current.transaction(()=>{called=true;}),/read.only/i);
 assert.equal(called,false);
 assert.equal(await readFile(path,'utf8'),original);
});
