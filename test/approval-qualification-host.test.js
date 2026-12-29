import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

for(const mode of ['studio','host','recovery'])test(mode+' approval owner has one fixed counter and no caller-supplied provider',
 {timeout:20000},async t=>{
 const root=await mkdtemp(join(tmpdir(),'approval-qualification-'));
 const proc=fork(new URL('../scripts/approval-qualification-host.mjs',import.meta.url),[],{
  cwd:root,env:{TMPDIR:root,HOME:root},execArgv:[],stdio:['ignore','ignore','ignore','ipc']});
 const exit=once(proc,'exit');
 t.after(async()=>{
  const kill=setTimeout(()=>proc.kill('SIGKILL'),4000);
  if(proc.connected)proc.disconnect();
  const [status]=await exit;clearTimeout(kill);
  try{assert.equal(status,0);assert.deepEqual(await readdir(root),[]);}
  finally{await rm(root,{recursive:true,force:true});}
 });
 const call=async(op,data={})=>{
  const id=randomUUID(),reply=once(proc,'message',{signal:AbortSignal.timeout(5000)});
  proc.send({op,id,...data});
  const [response]=await reply;
  assert.equal(response.id,id);
  if(response.error)throw Error(response.error);
  return response.result;
 };
 await assert.rejects(call('start',{mode:'arbitrary'}),/approval_fixture_failure/);
 await assert.rejects(call('start',{mode,target:'other'}),/approval_fixture_failure/);
 const start=await call('start',{mode});
 assert.match(start.baseUrl,/^http:\/\/127\.0\.0\.1:\d+$/);
 assert.equal(start.mode,mode);assert.notEqual(start.token,start.dispatcherToken);
 assert.equal('store' in start||'actions' in start||'target' in start,false);
 const profile=await fetch(start.baseUrl+'/gateway/v1/profile',{headers:{authorization:'Bearer '+start.token},
  signal:AbortSignal.timeout(4000)});
 assert.equal(profile.status,200);assert.equal((await profile.json()).profileId,'pwce-agent-gateway.v1');
 await assert.rejects(call('start',{mode}),/approval_fixture_failure/);
 await assert.rejects(call('approve',{approvalRef:randomUUID()}),/approval_fixture_failure/);
 if(mode==='studio')assert.equal(await call('withdraw'),true);
 else await assert.rejects(call('withdraw'),/approval_fixture_failure/);
 if(mode==='recovery'){
  const query=await call('query');assert.equal(query.idempotencyKey,start.request.idempotencyKey);
  assert.equal(query.originalSnapshotRef,start.snapshot.snapshotRef);
  assert.equal((await call('expire'))-start.epoch,125000);
 }else await assert.rejects(call('query'),/approval_fixture_failure/);
 assert.deepEqual(await call('stats'),{approvals:0,actions:0,calls:0,checks:0,reconciles:0});
});
