import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, readFile, readdir, rm, mkdir, symlink, stat, cp, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { emptyState, StateStore } from '../src/runtime/state-store.js';
import { canonicalize } from '../src/contract-foundation/canonical-json.js';
import { createStateBackup } from '../src/runtime/recovery.js';
import { fileDigest } from '../src/runtime/sqlite-restore.js';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

const capturedAt = '2026-11-30T03:00:00.000Z';
const now = () => new Date(capturedAt);
const sha = value => createHash('sha256').update(canonicalize(value)).digest('hex');
function oldBytes(state) {
  return JSON.stringify({ format: 'pwce-state-backup.v1', capturedAt, schemaVersion:state.schemaVersion, state, integrity:{ schemeId:'sha256-jcs-v1', value:sha(state) } }, null, 2) + '\n';
}
const clock = 'data:text/javascript,' + encodeURIComponent(`globalThis.Date=class extends Date { constructor(...args){super(...(args.length?args:[${JSON.stringify(capturedAt)}]));} }`);
function cli(path, args, hook, cwd = process.cwd()) {
  const child = spawn(process.execPath, ['--import',clock,...(hook ? ['--import',hook] : []),'scripts/pwce-state-backup.mjs',...args], {
    env:{...process.env,PWCE_STATE_PATH:path,PWCE_STORAGE_BACKEND:path.endsWith('.sqlite')?'sqlite':'json'},
    cwd, stdio:['ignore','pipe','pipe']
  });
  let stdout='',stderr='';
  child.stdout.on('data', b=>stdout+=b); child.stderr.on('data', b=>stderr+=b);
  const done = new Promise((resolve,reject)=>{ child.on('error',reject); child.on('close',code=>resolve({code,stdout,stderr})); });
  return {child,done};
}
async function run(path,args) {
  const result=await cli(path,args).done;
  assert.equal(result.code,0,result.stderr);
  return result;
}
function fixture() {
  const state=emptyState();
  state.studioAuth = { nested:{ '10':10,'2':2, z:1, '\uE000':2, '😀':3, '\ud800':4, '\n':5 }, numbers:[-0,1e-7,1e21,0.000001,9007199254740991], escaped:'x\n\t"\\\udfff' };
  state.sites = { '10':{siteRef:'10'}, '2':{siteRef:'2'}, z:{siteRef:'z'}, '\uE000':{siteRef:'\uE000'}, '\u{1F600}':{siteRef:'\u{1F600}'} };
  state.privateExtension = { object:JSON.parse('{"__proto__":true,"9":9,"1":1,"a":null}'), oversized:'x'.repeat(140000) };
  return state;
}
test('old fixed-clock file and streamed ordinary CLI are byte-identical; both restore backends agree', async t=>{
  const root=await mkdtemp(join(tmpdir(),'pw3-parity-')); t.after(()=>rm(root,{recursive:true,force:true}));
  const state=fixture(), sourceJson=join(root,'state.json'), sourceSqlite=join(root,'state.sqlite');
  await writeFile(sourceJson,JSON.stringify(state));
  const writer=new StateStore({path:sourceSqlite,backend:'sqlite',state});
  await writer.close();
  const old=join(root,'old.json'); await writeFile(old,oldBytes(JSON.parse(JSON.stringify(state))));
  for (const source of [sourceJson,sourceSqlite]) {
    const backup=source+'.backup';
    await run(source,[backup]);
    assert.deepEqual(await readFile(backup),await readFile(old));
    for (const [index,input] of [old,backup].entries()) {
      for (const backend of ['json','sqlite']) {
        const destination=join(root,`${source.endsWith('.sqlite')?'sql':'js'}-${index}.${backend}`);
        await run(destination,['--restore',input]);
        const reopened=new StateStore({path:destination,backend,readOnly:backend==='sqlite'});
        assert.equal(sha(await reopened.load()),sha(state));
        await reopened.close?.();
      }
    }
  }
});

test('ordinary SQLite restore validates canonical bytes without cloning or loading the complete private World', async t=>{
  const root=await mkdtemp(join(tmpdir(),'pw3-bounded-restore-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const state=fixture();
  state.audit=Array.from({length:2049},(_,i)=>({type:'synthetic.restore',i, value:'x'.repeat(256)}));
  const backup=join(root,'input.json'), destination=join(root,'restored.sqlite');
  await writeFile(backup,oldBytes(state));
  const hook='data:text/javascript,'+encodeURIComponent(
    `import {SQLiteStateStore} from ${JSON.stringify(new URL('../src/runtime/sqlite-state-store.js',import.meta.url).href)}; SQLiteStateStore.prototype.load=async()=>{throw new Error('restore must not materialize the staged World');}; const clone=globalThis.structuredClone; globalThis.structuredClone=(value,...args)=>{if(value?.schemaVersion===1&&value.audit?.length===2049)throw new Error('restore must not clone private parsed World');return clone(value,...args);};`
  );
  const restored=await cli(destination,['--restore',backup],hook).done;
  assert.equal(restored.code,0,restored.stderr);
  assert.equal(JSON.parse(restored.stdout).integrity.value,sha(state));
  const previous=new StateStore({path:destination,backend:'sqlite',readOnly:true});
  try { assert.equal(sha(await previous.load()),sha(state)); }
  finally { await previous.close(); }
  // Ordinary constructor still owns a detached snapshot, never the caller's
  // mutable state. The owned import is reserved for the restore parser.
  const publicState=fixture(), publicStore=new StateStore({path:join(root,'public.sqlite'),backend:'sqlite',state:publicState});
  const expected=sha(publicState);publicState.privateExtension.object.a=99;
  try {assert.equal(sha(await publicStore.load()),expected);}
  finally {await publicStore.close();}
  const before=await readFile(destination);
  const invalid=JSON.parse(await readFile(backup,'utf8'));
  invalid.state.audit[0].value='tampered';
  await writeFile(backup,JSON.stringify(invalid));
  const denied=await cli(destination,['--restore',backup],hook).done;
  assert.notEqual(denied.code,0);
  assert.match(denied.stderr,/integrity check failed/);
  assert.deepEqual(await readFile(destination),before);
});

test('abort and failed publication preserve prior destination and remove owned temporary',async t=>{
  const root=await mkdtemp(join(tmpdir(),'pw3-abort-')); t.after(()=>rm(root,{recursive:true,force:true}));
  const target=join(root,'backup.json'); await writeFile(target,'prior');
  const signal=new AbortController();
  const store={load:async()=>fixture(),backupSnapshot:async consume=>{const value=await consume(null); signal.abort();return value;}};
  await assert.rejects(createStateBackup(store,target,{now,signal:signal.signal}),{name:'AbortError'});
  assert.equal(await readFile(target,'utf8'),'prior');
  assert.deepEqual(await readdir(root),['backup.json']);
  const directory=join(root,'directory'); await mkdir(directory);
  await assert.rejects(createStateBackup(new StateStore({state:fixture(),backend:'json'}),directory,{now}));
  assert.deepEqual((await readdir(root)).sort(),['backup.json','directory']);
});
test('CLI snapshot remains coherent across normal concurrent SQLite writer commits',async t=>{
  const root=await mkdtemp(join(tmpdir(),'pw3-wal-')); t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,'state.sqlite'), output=join(root,'backup.json');
  const state=emptyState();
  state.audit=Array.from({length:6000},(_,i)=>({i, data:'x'.repeat(256)}));
  const store=new StateStore({path:source,backend:'sqlite',state,checkpointPages:1000});
  t.after(()=>store.close());
  const job=cli(source,[output]);
  let commits=0, finished=false;
  job.done.finally(()=>{finished=true;});
  while (!finished && commits<100) {
    await store.transaction(draft=>{draft.audit.push({i:6000+commits});},{returnState:false});
    commits++;
    await new Promise(resolve=>setTimeout(resolve,2));
  }
  const result=await job.done; assert.equal(result.code,0,result.stderr);
  const backup=JSON.parse(await readFile(output,'utf8'));
  assert.equal(backup.integrity.value,sha(backup.state));
  assert.equal(backup.state.audit.length,6000+backup.state.revision);
  assert.ok(commits>0);
  assert.equal((await store.load()).revision,commits);
});

// Hook only the disposable child. The real publication path still opens its
// own temp, accumulates exact byte counts and attempts the existing rename.
function writeHook(probe, mode) {
  return 'data:text/javascript,' + encodeURIComponent(`
    import {access,open,unlink} from 'node:fs/promises';
    const probe=${JSON.stringify(probe)};
    const f=await open(probe,'wx'); const proto=Object.getPrototypeOf(f); await f.close(); await unlink(probe);
    const write=proto.write; let count=0;
    proto.write=async function(buffer,offset,length,...rest) {
      if (++count===1) {
        const result=await write.call(this,buffer,offset,Math.min(length,7),...rest);
        if (${JSON.stringify(mode)}==='kill' || ${JSON.stringify(mode)}==='pause') {
          process.stderr.write('PARTIAL_READY\\n');
          if (${JSON.stringify(mode)}==='kill') await new Promise(()=>{setInterval(()=>{},1000);});
          else for (;;) {
            try { await access(probe+'.release'); break; } catch {}
            await new Promise(r=>setTimeout(r,10));
          }
        }
        return result;
      }
      if (${JSON.stringify(mode)}==='full') throw Object.assign(new Error('synthetic ENOSPC'),{code:'ENOSPC'});
      return write.call(this,buffer,offset,length,...rest);
    };
  `);
}
const workPrefix = target => '.pwce-backup-' + createHash('sha256').update(basename(target)).digest('hex') + '-';
const workDirs = async (root,target) => (await readdir(root)).filter(name=>name.startsWith(workPrefix(target)));
function partialReady(job) {
  return new Promise((resolve,reject)=>{
    let log='';
    const timer=setTimeout(()=>reject(new Error('no partial-write witness')),15000);
    job.child.stderr.on('data', b=>{log+=b;if(log.includes('PARTIAL_READY')){clearTimeout(timer);resolve();}});
    job.child.once('close',()=>{clearTimeout(timer);reject(new Error('child exited before partial write'));});
  });
}
test('real CLI partial write, ENOSPC and repeated hard kills recover only owned output',async t=>{
  const root=await mkdtemp(join(tmpdir(),'pw3-fault-')); t.after(()=>rm(root,{recursive:true,force:true}));
  const path=join(root,'state.json'), target=join(root,'backup.json'), probe=join(root,'probe');
  const state=fixture(); await writeFile(path,JSON.stringify(state));
  const normal=await cli(path,[target],writeHook(probe,'short')).done;
  assert.equal(normal.code,0,normal.stderr);
  assert.equal(await readFile(target,'utf8'),oldBytes(JSON.parse(JSON.stringify(state))));
  await writeFile(target,'prior');
  const failure=await cli(path,[target],writeHook(probe,'full')).done;
  assert.notEqual(failure.code,0);
  assert.match(failure.stderr,/ENOSPC/);
  assert.equal(await readFile(target,'utf8'),'prior');
  assert.deepEqual((await readdir(root)).sort(),['backup.json','state.json']);
  // A plausible legacy name and unrelated marker-like directory are not
  // sufficient ownership proof, and must never be deleted.
  const unrelated=target+'.'+randomUUID()+'.tmp';
  const foreign=join(root,workPrefix(target)+randomUUID());
  await writeFile(unrelated,'unrelated');
  await mkdir(foreign,{mode:0o700});
  await writeFile(join(foreign,'owner.json'),'not a valid owner');
  await writeFile(join(foreign,'output.tmp'),'unrelated content');
  const unrelatedDirs = [basename(foreign)];
  let previous;
  for (let i=0;i<2;i++) {
    const killed=cli(path,[target],writeHook(probe,'kill'));
    try { await partialReady(killed); }
    finally { killed.child.kill('SIGKILL'); }
    assert.notEqual((await killed.done).code,0);
    assert.equal(await readFile(target,'utf8'),'prior');
    const dirs=(await workDirs(root,target)).filter(name=>!unrelatedDirs.includes(name));
    assert.equal(dirs.length,1);
    assert.notEqual(dirs[0],previous);
    previous=dirs[0];
    assert.equal((await readFile(join(root,previous,'output.tmp'))).byteLength,7);
    const owner=JSON.parse(await readFile(join(root,previous,'owner.json'),'utf8'));
    assert.equal(owner.pid,killed.child.pid);
    if (i===0) {
      const nonce=randomUUID(), name=workPrefix(target)+nonce, foreignHost=join(root,name);
      await mkdir(foreignHost,{mode:0o700});
      await writeFile(join(foreignHost,'owner.json'),JSON.stringify({...owner,nonce,host:'different-synthetic-host'}));
      await writeFile(join(foreignHost,'output.tmp'),'foreign host content');
      unrelatedDirs.push(name);
      if (process.platform!=='win32') {
        const nonce=randomUUID(), name=workPrefix(target)+nonce, linked=join(root,name);
        await mkdir(linked,{mode:0o700});
        await writeFile(join(linked,'owner.json'),JSON.stringify({...owner,nonce}));
        await symlink(unrelated,join(linked,'output.tmp'));
        unrelatedDirs.push(name);
      }
    }
  }
  await run(path,[target]);
  assert.equal(await readFile(target,'utf8'),oldBytes(JSON.parse(JSON.stringify(state))));
  assert.deepEqual((await workDirs(root,target)).sort(),unrelatedDirs.sort());
  assert.equal(await readFile(unrelated,'utf8'),'unrelated');
  assert.equal(await readFile(join(foreign,'output.tmp'),'utf8'),'unrelated content');
  for (const backend of ['json','sqlite']) {
    const destination=join(root,'recovered.'+backend);
    await run(destination,['--restore',target]);
    const reopened=new StateStore({path:destination,backend,readOnly:backend==='sqlite'});
    assert.equal(sha(await reopened.load()),sha(state));
    await reopened.close?.();
  }
});
test('two ordinary concurrent CLI exports to the same destination preserve live ownership and publish whole snapshots', async t=>{
  const root=await mkdtemp(join(tmpdir(),'pw3-concurrent-')); t.after(()=>rm(root,{recursive:true,force:true}));
  const sourceA=join(root,'a.json'), sourceB=join(root,'b.json'), target=join(root,'backup.json'), probe=join(root,'probe');
  const first=fixture(), second=fixture(); first.privateExtension.source='first'; second.privateExtension.source='second';
  await writeFile(sourceA,JSON.stringify(first)); await writeFile(sourceB,JSON.stringify(second)); await writeFile(target,'prior');
  const active=cli(sourceA,[target],writeHook(probe,'pause'));
  try {
    await partialReady(active);
    const dirs=await workDirs(root,target); assert.equal(dirs.length,1);
    assert.equal(await readFile(target,'utf8'),'prior');
    await run(sourceB,[target]);
    assert.equal(await readFile(target,'utf8'),oldBytes(second));
    assert.deepEqual(await workDirs(root,target),dirs);
    assert.equal((await readFile(join(root,dirs[0],'output.tmp'))).byteLength,7);
    await writeFile(probe+'.release','continue');
    const result=await active.done; assert.equal(result.code,0,result.stderr);
    assert.equal(await readFile(target,'utf8'),oldBytes(first));
    assert.deepEqual(await workDirs(root,target),[]);
  } finally { if (active.child.exitCode===null && active.child.signalCode===null) active.child.kill('SIGKILL'); }
});

// The actual CLI, not a reconstructed destination, chooses its timestamp and
// default directory. Copy a disposable package so no caller checkout is used.
function controlHook(mask, timestamp, interruption, release = null) {
  return 'data:text/javascript,' + encodeURIComponent(`
    import fs from 'node:fs/promises';
    import {syncBuiltinESMExports} from 'node:module';
    process.umask(${mask});
    if (${timestamp} !== null) Date.now=()=>${timestamp};
    const halt=async()=>{process.stderr.write('PARTIAL_READY\\n');await new Promise(()=>setInterval(()=>{},1000));};
    const mkdir=fs.mkdir,open=fs.open;
    fs.mkdir=async function(path,...args){
      const r=await mkdir(path,...args);
      if (${JSON.stringify(interruption)}==='before-marker' && String(path).includes('.pwce-backup-')) await halt();
      return r;
    };
    fs.open=async function(path,...args){
      if (${JSON.stringify(interruption)}==='after-marker' && String(path).endsWith('output.tmp')) await halt();
      const f=await open(path,...args);
      if (${JSON.stringify(interruption)}==='partial-marker' && String(path).endsWith('owner.json')) {await f.writeFile('{');await halt();}
      if (['partial-output','pause-output'].includes(${JSON.stringify(interruption)}) && String(path).endsWith('output.tmp')){
        const write=f.write.bind(f);let first=true;
        f.write=async function(buffer,offset,length,...rest){
          if(!first)return write(buffer,offset,length,...rest);first=false;
          const r=await write(buffer,offset,Math.min(length,7),...rest);
          if(${JSON.stringify(interruption)}==='partial-output')await halt();
          else {process.stderr.write('PARTIAL_READY\\n');for(;;){try{await fs.access(${JSON.stringify(release)});break;}catch{}await new Promise(r=>setTimeout(r,10));}}
          return r;
        };
      }
      return f;
    };
    syncBuiltinESMExports();
  `);
}
test('published backup mode follows caller umask for fresh and replaced explicit destinations', {skip:process.platform==='win32'}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'pw3-mode-')); t.after(()=>rm(root,{recursive:true,force:true}));
  const path=join(root,'state.json'), target=join(root,'backup.json');
  const state=fixture();await writeFile(path,JSON.stringify(state));
  for (const mask of [0o022,0o027,0o077,0o002]){
    const fresh=join(root,'fresh-'+mask+'.json');
    for(const destination of [fresh,target]){
      if(destination===target){await writeFile(target,'prior');await chmod(target,0o700);}
      const result=await cli(path,[destination],controlHook(mask,null,null)).done;
      assert.equal(result.code,0,result.stderr);
      assert.equal((await stat(destination)).mode&0o777,0o666&~mask);
      assert.equal(await readFile(destination,'utf8'),oldBytes(JSON.parse(JSON.stringify(state))));
    }
  }
});
test('real omitted-path backups recover dead defaults across timestamps without touching unknown early work',async t=>{
  const root=await mkdtemp(join(tmpdir(),'pw3-default-')); t.after(()=>rm(root,{recursive:true,force:true}));
  const repo=join(root,'package');await mkdir(repo);
  await cp('src',join(repo,'src'),{recursive:true});await mkdir(join(repo,'scripts'));
  await cp('scripts/pwce-state-backup.mjs',join(repo,'scripts','pwce-state-backup.mjs'));
  await cp('package.json',join(repo,'package.json'));
  const path=join(root,'state.json'),state=fixture();await writeFile(path,JSON.stringify(state));
  const backups=join(repo,'.dev','pwce','backups');
  for (const [index,phase] of ['before-marker','partial-marker','after-marker','partial-output'].entries()){
    const job=cli(path,[],controlHook(0o022,1000+index,phase),repo);
    try {await partialReady(job);} finally {job.child.kill('SIGKILL');}
    assert.notEqual((await job.done).code,0);
    const dirs=(await readdir(backups)).filter(n=>n.startsWith('.pwce-backup-'));
    if(phase==='partial-output'){
      const active=dirs.find(n=>n.startsWith(workPrefix(join(backups,'state-1003.json'))));
      assert.ok(active);
      assert.equal((await readFile(join(backups,active,'output.tmp'))).length,7);
      if(process.platform!=='win32') assert.equal((await stat(join(backups,active,'output.tmp'))).mode&0o777,0o600);
    }
  }
  // A timestamp-shaped explicitly named export is not a default scope;
  // nor is an overlapping live default with another timestamp reclaimable.
  const explicit=join(backups,'state-3000.json');
  const ex=cli(path,[explicit],controlHook(0o022,null,'partial-output'),repo);
  try {await partialReady(ex);} finally {ex.child.kill('SIGKILL');}
  assert.notEqual((await ex.done).code,0);
  const explicitWork=(await workDirs(backups,explicit))[0];assert.ok(explicitWork);
  const release=join(root,'release');
  const live=cli(path,[],controlHook(0o022,4000,'pause-output',release),repo);
  try {
    await partialReady(live);
    const active=(await workDirs(backups,join(backups,'state-4000.json')))[0];assert.ok(active);
    const intervening=await cli(path,[],controlHook(0o022,2000,null),repo).done;assert.equal(intervening.code,0,intervening.stderr);
    assert.equal((await readFile(join(backups,active,'output.tmp'))).length,7);
    assert.equal((await readFile(join(backups,explicitWork,'output.tmp'))).length,7);
    await writeFile(release,'continue');
    const completed=await live.done;assert.equal(completed.code,0,completed.stderr);
  } finally {if(live.child.exitCode===null&&live.child.signalCode===null)live.child.kill('SIGKILL');}
  const exRetry=await cli(path,[explicit],controlHook(0o022,null,null),repo).done;assert.equal(exRetry.code,0,exRetry.stderr);
  assert.deepEqual(await workDirs(backups,explicit),[]);
  const first=await cli(path,[],controlHook(0o022,2000,null),repo).done;assert.equal(first.code,0,first.stderr);
  const second=await cli(path,[],controlHook(0o022,2001,null),repo).done;assert.equal(second.code,0,second.stderr);
  const names=await readdir(backups);
  assert.deepEqual(names.filter(n=>n.endsWith('.json')).sort(),['state-2000.json','state-2001.json','state-3000.json','state-4000.json']);
  const residual=names.filter(n=>n.startsWith('.pwce-backup-'));assert.equal(residual.length,2);
  for(const n of residual){const children=await readdir(join(backups,n));assert.ok(children.length===0||(children.length===1&&children[0]==='owner.json'));assert.ok(!children.includes('output.tmp'));}
  for(const n of ['state-2000.json','state-2001.json']){const dest=join(backups,n);assert.equal(await readFile(dest,'utf8'),oldBytes(JSON.parse(JSON.stringify(state))));if(process.platform!=='win32')assert.equal((await stat(dest)).mode&0o777,0o644);}
});

// Linux-only optional ACL probe. Python is a test tool, never a runtime
// dependency. Raw access xattrs retain the actual named entries and mask.
const aclProbe = `
import ctypes, errno, json, os, stat, sys
try: lib=ctypes.CDLL("libacl.so.1",use_errno=True)
except OSError: sys.exit(77)
lib.acl_from_text.argtypes=[ctypes.c_char_p];lib.acl_from_text.restype=ctypes.c_void_p
lib.acl_set_file.argtypes=[ctypes.c_char_p,ctypes.c_int,ctypes.c_void_p]
lib.acl_free.argtypes=[ctypes.c_void_p]
if sys.argv[1]=="set":
    h=lib.acl_from_text(sys.argv[3].encode())
    if not h: raise OSError(ctypes.get_errno(),"acl_from_text")
    try:
        if lib.acl_set_file(os.fsencode(sys.argv[2]),0x4000,h)!=0:
            e=ctypes.get_errno()
            if e in (errno.ENOTSUP,errno.EOPNOTSUPP):sys.exit(77)
            raise OSError(e,"acl_set_file")
    finally:lib.acl_free(h)
else:
    p=sys.argv[2];s=os.stat(p)
    try: raw=os.getxattr(p,"system.posix_acl_access").hex()
    except OSError as e:
        if e.errno not in (errno.ENODATA,errno.ENOTSUP):raise
        raw=None
    print(json.dumps({"mode":stat.S_IMODE(s.st_mode),"gid":s.st_gid,"acl":raw}))
`;
function aclCommand(...args) {
  return spawnSync('python3',['-c',aclProbe,...args],{encoding:'utf8'});
}
test('Linux backup publication preserves inherited default ACL entries and effective mask', {skip:process.platform!=='linux'},async t=>{
  const root=await mkdtemp(join(tmpdir(),'pw3-acl-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,'state.json'),state=fixture();await writeFile(source,JSON.stringify(state));
  const defaults=[null,'user::rwx,group::r-x,other::---','user::rwx,user:'+process.getuid()+':r--,group::r-x,group:'+process.getgid()+':r--,mask::r-x,other::---'];
  for(const [index,acl] of defaults.entries())for(const mask of [0o022,0o077]){
    const parent=join(root,index+'-'+mask);await mkdir(parent);await chmod(parent,0o2700);
    if(acl){const set=aclCommand('set',parent,acl);if(set.error?.code==='ENOENT'||set.status===77){t.skip('Linux ACL probe unavailable (python3/libacl or filesystem default ACL support)');return;}assert.equal(set.status,0,set.stderr);}
    const expectedFile=join(parent,'reference'),target=join(parent,'backup.json');
    const ref=spawnSync(process.execPath,['-e','process.umask('+mask+');require("node:fs").writeFileSync(process.argv[1],"reference",{flag:"wx"})',expectedFile],{encoding:'utf8'});
    assert.equal(ref.status,0,ref.stderr);
    const read=aclCommand('get',expectedFile);if(read.error?.code==='ENOENT'||read.status===77){t.skip('Linux ACL readback unavailable (python3/libacl)');return;}assert.equal(read.status,0,read.stderr);
    const expected=JSON.parse(read.stdout);
    if(index===2)assert.ok(expected.acl,'named ACL must be observable');
    for(const replaced of [false,true]){
      if(replaced){await writeFile(target,'prior');await chmod(target,0o600);}
      const job=await cli(source,[target],controlHook(mask,null,null)).done;assert.equal(job.code,0,job.stderr);
      const result=aclCommand('get',target);assert.equal(result.status,0,result.stderr);
      assert.deepEqual(JSON.parse(result.stdout),expected);
      assert.equal(await readFile(target,'utf8'),oldBytes(JSON.parse(JSON.stringify(state))));
    }
    const killed=cli(source,[target],controlHook(mask,null,'partial-output'));
    try{
      await partialReady(killed);const dirs=await workDirs(parent,target);assert.equal(dirs.length,1);
      const work=join(parent,dirs[0]);assert.equal((await stat(work)).mode&0o777,0o700);
      const partial=join(work,'output.tmp');assert.equal((await stat(partial)).mode&0o777,0o600);
      assert.equal((await readFile(partial)).length,7);
    }finally{killed.child.kill('SIGKILL');}
    assert.notEqual((await killed.done).code,0);
    const retry=await cli(source,[target],controlHook(mask,null,null)).done;assert.equal(retry.code,0,retry.stderr);
    assert.deepEqual(await workDirs(parent,target),[]);
    const result=aclCommand('get',target);assert.equal(result.status,0,result.stderr);assert.deepEqual(JSON.parse(result.stdout),expected);
  }
  // Even an inherited owner entry with no access must not make the
  // private recovery record unreadable; final publication keeps that mode.
  const parent=join(root,'owner-denied');await mkdir(parent);await chmod(parent,0o2700);
  const set=aclCommand('set',parent,'user::---,group::r-x,other::---');assert.equal(set.status,0,set.stderr);
  const target=join(parent,'backup.json'),killed=cli(source,[target],controlHook(0o022,null,'partial-output'));
  try {
    await partialReady(killed);const dirs=await workDirs(parent,target);assert.equal(dirs.length,1);
    const record=join(parent,dirs[0],'owner.json');
    assert.equal((await stat(record)).mode&0o777,0o600);
    assert.equal(JSON.parse(await readFile(record,'utf8')).pid,killed.child.pid);
  } finally {killed.child.kill('SIGKILL');}
  assert.notEqual((await killed.done).code,0);
  const retry=await cli(source,[target],controlHook(0o022,null,null)).done;assert.equal(retry.code,0,retry.stderr);
  assert.equal((await stat(target)).mode&0o777,0o040);
  assert.deepEqual(await workDirs(parent,target),[]);
  // Ordinary CI cannot assume a second group. Force the observed kernel
  // setgid-clearing behavior on a disposable same-group directory to
  // exercise the conditional creation/recovery path without root.
  const fallback=join(root,'forced-setgid-loss');await mkdir(fallback);await chmod(fallback,0o2700);
  const setup=aclCommand('set',fallback,'user::rw-,group::r--,other::---');assert.equal(setup.status,0,setup.stderr);
  const dest=join(fallback,'backup.json');
  const hook='data:text/javascript,'+encodeURIComponent(`
    import fs from 'node:fs/promises';
    import {syncBuiltinESMExports} from 'node:module';
    const chmod=fs.chmod,rename=fs.rename;
    fs.chmod=async function(path,mode){return chmod(path,String(path).includes('.pwce-backup-')?mode&~0o2000:mode);};
    fs.rename=async function(from,to){
      if(String(from).endsWith('.empty')&&String(to).endsWith('output.tmp')){
        process.stderr.write('PARTIAL_READY\\n');await new Promise(()=>setInterval(()=>{},1000));
      }
      return rename(from,to);
    };
    syncBuiltinESMExports();
  `);
  const interrupted=cli(source,[dest],hook);
  try {
    await partialReady(interrupted);
    const dirs=await workDirs(fallback,dest);const work=dirs.find(name=>!name.endsWith('.empty'));assert.ok(work);
    assert.equal((await stat(join(fallback,work+'.empty'))).size,0);
    assert.ok(JSON.parse(await readFile(join(fallback,work,'empty.json'),'utf8')).inode);
  } finally {interrupted.child.kill('SIGKILL');}
  assert.notEqual((await interrupted.done).code,0);
  await run(source,[dest]);
  assert.deepEqual(await workDirs(fallback,dest),[]);
  assert.equal(await readFile(dest,'utf8'),oldBytes(JSON.parse(JSON.stringify(state))));
});

test('private restore uses FULL rollback journal then WAL; killed imports remain unpublished and retryable', async t=>{
  const root=await mkdtemp(join(tmpdir(),'pw3-stage-journal-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const state=fixture();
  state.audit=Array.from({length:600},(_,i)=>({type:'synthetic.restore',i,data:'x'.repeat(512)}));
  const backup=join(root,'input.json');
  await writeFile(backup,oldBytes(state));
  for (const phase of ['bulk','transition','success']) {
    const destination=join(root,phase+'.sqlite');
    const hook='data:text/javascript,'+encodeURIComponent(`
      import assert from 'node:assert/strict';
      import {DatabaseSync, StatementSync} from 'node:sqlite';
      const phase=${JSON.stringify(phase)};
      const exec=DatabaseSync.prototype.exec, run=StatementSync.prototype.run;
      let stage, count=0;
      DatabaseSync.prototype.exec=function(sql) {
        const result=exec.call(this,sql);
        if(sql.includes('journal_mode=DELETE;')) {
          stage=this;
          assert.equal(this.prepare('PRAGMA journal_mode').get().journal_mode,'delete');
          assert.equal(this.prepare('PRAGMA synchronous').get().synchronous,2);
          process.stderr.write('STAGE_DELETE\\n');
        }
        if(this===stage && sql==='PRAGMA journal_mode=WAL;') {
          assert.equal(this.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
          assert.equal(this.prepare('PRAGMA synchronous').get().synchronous,2);
          process.stderr.write('STAGE_WAL\\n');
          if(phase==='transition') process.kill(process.pid,'SIGKILL');
        }
        return result;
      };
      StatementSync.prototype.run=function(...args) {
        const result=run.call(this,...args);
        if(stage && ++count===100 && phase==='bulk') {
          process.stderr.write('STAGE_BULK\\n');
          process.kill(process.pid,'SIGKILL');
        }
        return result;
      };
    `);
    const attempt=await cli(destination,['--restore',backup],hook).done;
    assert.match(attempt.stderr,/STAGE_DELETE/);
    if (phase!=='success') {
      assert.notEqual(attempt.code,0);
      assert.match(attempt.stderr,phase==='bulk'?/STAGE_BULK/:/STAGE_WAL/);
      await assert.rejects(stat(destination),{code:'ENOENT'});
      const retried=await run(destination,['--restore',backup]);
      assert.equal(JSON.parse(retried.stdout).integrity.value,sha(state));
    } else {
      assert.equal(attempt.code,0,attempt.stderr);
      assert.match(attempt.stderr,/STAGE_WAL/);
      assert.equal(JSON.parse(attempt.stdout).integrity.value,sha(state));
    }
    const header=(await readFile(destination)).subarray(18,20);
    assert.deepEqual([...header],[2,2]); // SQLite WAL read/write format
    if(process.platform!=='win32') assert.equal((await stat(destination)).mode & 0o777,0o600);
    const reader=new StateStore({path:destination,backend:'sqlite',readOnly:true});
    try { assert.equal(sha(await reader.load()),sha(state)); }
    finally { await reader.close(); }
  }
});

test('bounded restore file hash preserves exact bytes, short reads and closes on errors', async t=>{
  const root=await mkdtemp(join(tmpdir(),'pw3-file-digest-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const path=join(root,'digest.bin');
  for(const size of [0,65536+17,8*1024*1024+123]) {
    const bytes=Buffer.alloc(size);
    for(let i=0;i<size;i++) bytes[i]=(i*131+(i>>>8))&255;
    await writeFile(path,bytes);
    const expected=createHash('sha256').update(bytes).digest('hex');
    assert.equal(await fileDigest(path),expected);
  }
  const expected=createHash('sha256').update(await readFile(path)).digest('hex');
  const nativeOpen=fsPromises.open;
  let opened=0,closed=0,reads=0,injectFailure=false,buffer;
  fsPromises.open=async function(name,...args){
    const handle=await nativeOpen.call(this,name,...args);
    if(name!==path)return handle;
    opened++;
    const read=handle.read.bind(handle),close=handle.close.bind(handle);
    handle.read=async function(chunk,offset,length,position){
      if(buffer)assert.equal(chunk,buffer);else buffer=chunk;
      assert.equal(position,null);
      reads++;
      if(injectFailure && reads===2)throw new Error('synthetic read failure');
      return read(chunk,offset,Math.min(length,7777),position);
    };
    handle.close=async function(){closed++;return close();};
    return handle;
  };
  syncBuiltinESMExports();
  try {
    assert.equal(await fileDigest(path),expected);
    assert.ok(reads>1000);
    assert.equal(opened,1);assert.equal(closed,1);
    buffer=undefined;reads=0;injectFailure=true;
    await assert.rejects(fileDigest(path),/synthetic read failure/);
    assert.equal(opened,2);assert.equal(closed,2);
  } finally { fsPromises.open=nativeOpen;syncBuiltinESMExports(); }
});

test('hard kill during staged file hashing does not publish and ordinary retry preserves custody',async t=>{
  const root=await mkdtemp(join(tmpdir(),'pw3-hash-kill-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const backup=join(root,'input.json'),destination=join(root,'restore.sqlite');
  const state=fixture();state.audit=Array.from({length:300},(_,i)=>({i,data:'x'.repeat(512)}));
  await writeFile(backup,oldBytes(state));
  const hook='data:text/javascript,'+encodeURIComponent(`
    import fsp from 'node:fs/promises';import {syncBuiltinESMExports} from 'node:module';
    const open=fsp.open;
    fsp.open=async function(path,...args){
      const h=await open.call(this,path,...args);
      if(typeof path==='string' && /state-[a-f0-9-]{36}\\.sqlite$/.test(path)){
        const read=h.read.bind(h);let reads=0;
        h.read=async function(...args){
          const value=await read(...args);
          if(++reads===2){process.stderr.write('HASH_KILL\\n');process.kill(process.pid,'SIGKILL');}
          return value;
        };
      }return h;
    };syncBuiltinESMExports();
  `);
  const killed=await cli(destination,['--restore',backup],hook).done;
  assert.notEqual(killed.code,0);assert.match(killed.stderr,/HASH_KILL/);
  await assert.rejects(stat(destination),{code:'ENOENT'});
  const restored=await run(destination,['--restore',backup]);
  assert.equal(JSON.parse(restored.stdout).integrity.value,sha(state));
  const reader=new StateStore({path:destination,backend:'sqlite',readOnly:true});
  try {assert.equal(sha(await reader.load()),sha(state));}
  finally {await reader.close();}
});