import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { StateStore, emptyState } from '../src/runtime/state-store.js';
import { SQLiteStateStore } from '../src/runtime/sqlite-state-store.js';
import { migrateJSONToSQLite, rollbackSQLiteToJSON } from '../src/runtime/sqlite-migration.js';
import { registerSite, registerSource } from '../src/domain/identity.js';
import { ingestObservation, getCurrent } from '../src/domain/observation-service.js';
import { queryHistory, queryAsOf, explainCurrent } from '../src/domain/query-service.js';
import { GatewayService } from '../src/gateway/gateway-service.js';
import { ActionService } from '../src/actions/action-service.js';
import { ApprovalService } from '../src/actions/approval-service.js';
import { createStateBackup, restoreStateBackup } from '../src/runtime/recovery.js';
import { createStudioHttpServer } from '../src/http/dev-server.js';
import { integrityValue } from '../src/contract-foundation/contract-foundation.js';

const common = { siteRef: 'home.one', sourceRef: 'ha.one', externalEntityId: 'sensor.synthetic', property: 'temperature' };
const now = () => new Date('2026-01-01T12:00:00Z');
const at = second => new Date(Date.parse('2026-01-01T11:00:00Z') + second * 1000).toISOString();
const input = (key, second = 1, value = second) => ({ ...common, idempotencyKey: key, eventTime: at(second), value });
const actionInput = () => ({ principalRef: 'agent.fixture', capabilityRef: 'home.light.set_level', operation: 'light.set_level', siteRef: 'home.one', targetEntityId: 'light.synthetic', parameters: { level: 0.5 }, executionEnvironmentRef: 'test', approvalRequired: false, idempotencyKey: 'synthetic-action' });
const grant = service => service.registerGrant({ principalRef: 'agent.fixture', siteRefs: ['home.one'], capabilityRefs: ['home.light.set_level'] });
const defer = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function directory(t) { const path = await mkdtemp(join(tmpdir(), 'pwce-sqlite-')); t.after(() => rm(path, { recursive: true, force: true })); return path; }
async function seed() {
  const store = new StateStore({ backend: 'json', state: emptyState() });
  await store.transaction(state => { registerSite(state, { siteRef: common.siteRef }); registerSource(state, { sourceRef: common.sourceRef, siteRef: common.siteRef }); state.privateExtension = { nested: [{ preserved: true }] }; });
  return store;
}
async function fixture(t, options = {}) {
  const root = await directory(t), state = await (await seed()).load();
  const store = new SQLiteStateStore({ path: join(root,'state.sqlite'), state, ...options });
  t.after(() => store.close()); return { store, root };
}
function gateway(t, store) {
  const instance = new GatewayService({ store, clock: now }); t.after(() => instance.close());
  instance.registerPrincipal({ principalRef: 'agent.fixture', token: 'synthetic-sqlite-test-token', siteRefs: ['home.one'] });
  const context = instance.issueAuthorityContext({ principalRef: 'agent.fixture', token: 'synthetic-sqlite-test-token', siteRefs: ['home.one'] });
  return { instance, context, request: extra => instance.request({ authorityContextRef: context.authorityContextRef, ...extra }) };
}
async function crashWorker(args) {
  const child = fork(new URL('./helpers/sqlite-crash-worker.mjs', import.meta.url), args, { silent: true, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  let output = '', error = '';
  child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { error += bytes; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 10000);
  const [code, signal] = await once(child, 'exit'); clearTimeout(timeout);
  assert.equal(signal, 'SIGKILL', error); assert.match(output, /CRASH_POINT/);
  return { code, signal };
}

test('SQLite queries preserve JSON values, fingerprints, cursor bytes and as-of ties', async t => {
  const json = await seed();
  for (const entry of [input('new', 5, { temperature: 20 }), input('late', 1, 18), input('conflict', 5, 21), input('outside', 10, 25)]) await ingestObservation(json, entry, { now });
  const { store } = await fixture(t, { state: await json.load() });
  for (const bounds of [{}, { limit: 1 }, { from: at(1), to: at(5), limit: 2 }, { from: at(20) }]) {
    const query = { ...common, ...bounds }, expected = await queryHistory(json, query);
    assert.deepEqual(await queryHistory(store, query), expected);
    if (expected.nextCursor) assert.deepEqual(await queryHistory(store, { ...query, cursor: expected.nextCursor }), await queryHistory(json, { ...query, cursor: expected.nextCursor }));
  }
  assert.deepEqual(await queryAsOf(store, { ...common, asOf: at(5), limit: 1 }), await queryAsOf(json, { ...common, asOf: at(5), limit: 1 }));
  assert.deepEqual(await explainCurrent(store, common, { now }), await explainCurrent(json, common, { now }));
  const expected = await getCurrent(json, { ...common, now });
  assert.deepEqual(await getCurrent(store, { ...common, now }), expected);
  assert.equal(store.integrityCheck(), true);
});

test('SQLite ingest handles concurrency, duplicates, conflicts, late evidence and stale cursors', async t => {
  const { store } = await fixture(t);
  await Promise.all(Array.from({ length: 16 }, (_, i) => ingestObservation(store, input(`concurrent-${i}`, i, i), { now })));
  const first = await queryHistory(store, { ...common, limit: 1 });
  const duplicate = await ingestObservation(store, input('concurrent-15', 15, 15), { now }); assert.equal(duplicate.duplicate, true);
  assert.equal((await queryHistory(store, { ...common, cursor: first.nextCursor, limit: 1 })).sourceRevision, first.sourceRevision);
  await assert.rejects(ingestObservation(store, input('concurrent-15', 15, 99), { now }), { code: 'idempotency_conflict' });
  await ingestObservation(store, input('late-new', 2, -20), { now });
  assert.equal((await getCurrent(store, { ...common, now })).value, 15);
  await assert.rejects(queryHistory(store, { ...common, limit: 1, cursor: first.nextCursor }), { code: 'cursor_stale' });
  await ingestObservation(store, input('same-time', 15, -1), { now });
  const current = await getCurrent(store, { ...common, now });
  assert.equal(current.status, 'conflicted'); assert.deepEqual(current.contradictions.map(c => c.value), [15,-1]);
  const state = await store.load(); assert.equal(state.observations.length, 18); assert.equal(Object.keys(state.idempotencyKeys).length, 18);
});

test('unchanged legacy cursors walk tied pages and resume after SQLite cache loss', async t => {
  const json=await seed();
  for(let i=0;i<48;i++)await ingestObservation(json,input(`page-${i}`,Math.floor(i/3),i),{now});
  const {store,root}=await fixture(t,{state:await json.load()});
  const query={...common,limit:7},first=await queryHistory(store,query),second=await queryHistory(store,{...query,cursor:first.nextCursor});
  assert.deepEqual(second,await queryHistory(json,{...query,cursor:first.nextCursor}));
  await store.close();const resumed=new SQLiteStateStore({path:join(root,'state.sqlite')});t.after(()=>resumed.close());
  let cursor=second.nextCursor,seen=[];
  while(cursor){const page=await queryHistory(resumed,{...query,cursor});assert.deepEqual(page,await queryHistory(json,{...query,cursor}));seen.push(...page.observations.map(o=>o.observationRef));cursor=page.nextCursor;}
  assert.equal(new Set(seen).size,34);
  const decoded=JSON.parse(Buffer.from(first.nextCursor,'base64url'));decoded.offset=99999;
  const beyond=Buffer.from(JSON.stringify(decoded)).toString('base64url');
  assert.deepEqual(await queryHistory(resumed,{...query,cursor:beyond}),await queryHistory(json,{...query,cursor:beyond}));
});

test('signed extended-year timestamps preserve legacy ordering and fingerprints', async t => {
  const json=await seed();
  for(const [i,eventTime] of ['+010000-01-01T00:00:00.000Z','-000001-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z'].entries())await ingestObservation(json,{...input(`extended-${i}`),eventTime,value:i},{now});
  const {store}=await fixture(t,{state:await json.load()}),query={...common,limit:1};
  let cursor;
  do{const expected=await queryHistory(json,{...query,cursor});assert.deepEqual(await queryHistory(store,{...query,cursor}),expected);cursor=expected.nextCursor;}while(cursor);
  assert.deepEqual(await queryAsOf(store,{...common,asOf:at(5)}),await queryAsOf(json,{...common,asOf:at(5)}));
  const next={...input('extended-tail'),eventTime:'+020000-01-01T00:00:00.000Z'};await ingestObservation(store,next,{now});
  const peer=new StateStore({backend:'json',state:await store.load()});assert.deepEqual(await queryHistory(store,query),await queryHistory(peer,query));
});

test('records, results, escaped drafts and each compact subscriber are isolated', async t => {
  const { store } = await fixture(t);
  let escaped, second;
  store.subscribeCommits(commit => { if (commit.result?.observation) commit.result.observation.payload.value.nested = 'mutated'; });
  store.subscribeCommits(commit => { second = commit; });
  const release=defer(),held=store.transaction(async()=>{await release.promise;},{returnState:false}),value={nested:'original'};
  const pending=ingestObservation(store,input('nested',1,value),{now});value.nested='changed while queued';release.resolve();await held;
  const result = await pending;
  assert.equal(second.result.observation.payload.value.nested, 'original');
  const durable=await store.observation(result.observation.recordId);assert.equal(durable.integrity.value,integrityValue(durable));
  result.observation.payload.value.nested = 'returned';
  await store.transaction(state => { escaped = state.sources['ha.one']; escaped.name = 'committed'; }, { returnState: false });
  escaped.name = 'escaped';
  const snapshot = await store.load(); snapshot.projections['home.one::sensor.synthetic::temperature'].value.nested = 'snapshot';
  assert.equal((await getCurrent(store, { ...common, now })).value.nested, 'original');
  assert.equal((await store.read({ fields: ['sources'] })).sources['ha.one'].name, 'committed');
  await assert.rejects(store.transaction(state => { state.sources['ha.one'].name = 'rolled back'; throw Error('rollback'); }));
  assert.equal((await store.read({ fields: ['sources'] })).sources['ha.one'].name, 'committed');
});

test('one commit contains observation, projection, audit and event; failed commit publishes nothing', async t => {
  let fail = false;
  const { store } = await fixture(t, { beforeCommit() { if (fail) throw Error('synthetic_commit_failure'); } });
  const g = gateway(t, store), delivered = [];
  await g.instance.openEventStream({ token: 'synthetic-sqlite-test-token', request: { authorityContextRef: g.context.authorityContextRef, operation: 'events.subscribe', siteRef: 'home.one' }, onReplay() {}, onEvent: event => delivered.push(event), onClose() {} });
  const before = store.metrics().commits;
  await ingestObservation(store, input('accepted'), { now });
  assert.equal(store.metrics().commits - before, 1); assert.equal(delivered.length, 1);
  const committed = await store.load();
  assert.equal(committed.audit.filter(a => a.type === 'observation.accepted').length, 1);
  assert.equal(committed.audit.filter(a => a.type === 'gateway.event').length, 1);
  fail = true;
  await assert.rejects(ingestObservation(store, input('failed', 2), { now }), /synthetic_commit_failure/);
  assert.deepEqual(await store.load(), committed); assert.equal(delivered.length, 1);
  await assert.rejects(g.request({ operation: 'context.query', mode: 'current', ...common }), /synthetic_commit_failure/);
  fail = false;
  assert.equal((await g.request({ operation: 'context.query', mode: 'current', ...common })).value, 1);
});

test('writer ownership, queue limits and awaited mutators do not hold an SQL transaction', async t => {
  const { store, root } = await fixture(t, { maxPending: 1 });
  assert.throws(() => new SQLiteStateStore({ path: join(root,'state.sqlite') }), { code: 'state_writer_active' });
  const entered = defer(), release = defer();
  const pending = store.transaction(async state => { state.sources['ha.one'].name = 'pending'; entered.resolve(); await release.promise; }, { returnState: false });
  await entered.promise;
  await assert.rejects(store.transaction(() => {}), { code: 'state_writer_busy' });
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const probe = new DatabaseSync(join(root,'state.sqlite'));
  probe.exec('BEGIN IMMEDIATE; ROLLBACK;'); probe.close();
  const reader = new SQLiteStateStore({ path: join(root,'state.sqlite'), readOnly: true });
  assert.notEqual((await reader.load()).sources['ha.one'].name, 'pending'); await reader.close();
  release.resolve(); await pending;
  assert.equal((await store.read({ fields: ['sources'] })).sources['ha.one'].name, 'pending');
});

test('failed SQL start and approval commits preserve prior custody and cannot contact a target', async t => {
  let blocked=false,calls=0;
  const {store}=await fixture(t,{beforeCommit(){if(blocked)throw Error('synthetic_commit_failure');}});gateway(t,store);
  const actions=new ActionService({store,clock:now,target:{identity:'synthetic-commit-target',async invoke(){calls++;return{status:'succeeded',externalEffectOccurred:true};}}});grant(actions);
  const admitted=await actions.authorizeDispatch(actionInput()),before=await store.load();
  blocked=true;await assert.rejects(actions.dispatch(admitted.action.actionRef),/synthetic_commit_failure/);
  assert.equal(calls,0);assert.deepEqual(await store.load(),before);
  blocked=false;assert.equal((await actions.dispatch(admitted.action.actionRef)).status,'succeeded');assert.equal(calls,1);
  const approvals=new ApprovalService({store,clock:now}),pending=await approvals.request({request:actionInput(),requestedBy:'agent.fixture'});
  blocked=true;await assert.rejects(approvals.approve({approvalRef:pending.approvalRef,approvedBy:'human.synthetic'}),/synthetic_commit_failure/);
  assert.equal((await store.read({keys:{approvals:[pending.approvalRef]}})).approvals[pending.approvalRef].status,'pending');
});

test('a real deferred SQL COMMIT failure rolls back every related record and event', async t => {
  const {store,root}=await fixture(t),path=join(root,'state.sqlite'),g=gateway(t,store),events=[];
  await g.instance.openEventStream({token:'synthetic-sqlite-test-token',request:{authorityContextRef:g.context.authorityContextRef,operation:'events.subscribe',siteRef:'home.one'},onReplay(){},onEvent:event=>events.push(event),onClose(){}});
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite'),db=new DatabaseSync(path);
  db.exec("CREATE TABLE fault_parent(id INTEGER PRIMARY KEY); CREATE TABLE fault_child(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES fault_parent(id) DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER fault_commit AFTER INSERT ON audit WHEN NEW.kind='observation.accepted' BEGIN INSERT INTO fault_child(parent) VALUES(999); END;");db.close();
  const before=await store.load();
  await assert.rejects(ingestObservation(store,input('deferred-failure'),{now}),/FOREIGN KEY constraint failed/);
  assert.deepEqual(await store.load(),before);assert.deepEqual(events,[]);
  const cleanup=new DatabaseSync(path);cleanup.exec('DROP TRIGGER fault_commit');cleanup.close();
  await ingestObservation(store,input('after-failure'),{now});assert.equal(events.length,1);
});

test('an unconfirmed rollback fences the instance until reopen without disclosing stale caches', async t => {
  const {store,root}=await fixture(t),path=join(root,'state.sqlite'),before=await store.load();
  await store.read({materialDigest:true});await queryHistory(store,common);
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite'),db=new DatabaseSync(path);
  db.exec("CREATE TRIGGER fault_rollback AFTER INSERT ON audit WHEN NEW.kind='observation.accepted' BEGIN SELECT RAISE(ROLLBACK,'synthetic_auto_rollback'); END;");db.close();
  await assert.rejects(ingestObservation(store,input('auto-rollback'),{now}),{code:'state_recovery_required'});
  await assert.rejects(store.load(),{code:'state_recovery_required'});
  await assert.rejects(store.read({materialDigest:true}),{code:'state_recovery_required'});
  await store.close();
  const cleanup=new DatabaseSync(path);cleanup.exec('DROP TRIGGER fault_rollback');cleanup.close();
  const reopened=new SQLiteStateStore({path});t.after(()=>reopened.close());
  assert.deepEqual(await reopened.load(),before);await ingestObservation(reopened,input('after-reopen'),{now});
});

test('material digests keep legacy bytes across audit-only writes, append and source edits', async t => {
  const { store } = await fixture(t);
  const digest = async () => (await store.read({ materialDigest: true })).materialSourceRevision;
  const expected = async () => { const s = await store.load(); const { createHash } = await import('node:crypto'); return createHash('sha256').update(JSON.stringify({ sites:s.sites,sources:s.sources,entities:s.entities,observations:s.observations,projections:s.projections })).digest('hex'); };
  const historyMatches = async () => { const peer = new StateStore({ backend:'json', state:await store.load() }); assert.deepEqual(await queryHistory(store,common),await queryHistory(peer,common)); };
  assert.equal(await digest(), await expected());
  await historyMatches();
  await ingestObservation(store, input('first'), { now }); assert.equal(await digest(), await expected()); await historyMatches();
  const material = await digest(); await store.transaction(s => s.audit.push({ type: 'synthetic.audit' }), { returnState: false }); assert.equal(await digest(), material);
  await ingestObservation(store, input('second', 2), { now }); assert.equal(await digest(), await expected()); await historyMatches();
  await ingestObservation(store, input('tie', 2, -1), { now }); await historyMatches();
  await ingestObservation(store, input('late', 0, -2), { now }); await historyMatches();
  await store.transaction(s => { s.sources['ha.one'].name = 'changed'; }, { returnState: false }); assert.equal(await digest(), await expected());
});

test('versioned JSON migration backs up exact bytes, validates and resumes after interrupted publication', async t => {
  for (const phase of ['backup_written','database_validated','linked','published']) {
    const root = await directory(t), json = await seed(); await ingestObservation(json, input('migrated'), { now });
    const source = join(root,'legacy.json'), destination = join(root,'state.sqlite'), original = JSON.stringify(await json.load(), null, 2) + '\n';
    await writeFile(source, original);
    await crashWorker(['migration', source, destination, phase]);
    const result = await migrateJSONToSQLite(source, destination, { offline: true });
    assert.equal(result.status, 'complete'); assert.equal(await readFile(source,'utf8'), original); assert.equal(await readFile(result.backup,'utf8'), original);
    const store = new SQLiteStateStore({ path: destination }); assert.deepEqual(await store.load(), await json.load()); await store.close();
    assert.equal((await migrateJSONToSQLite(source,destination,{offline:true})).alreadyComplete, true);
    await assert.rejects(new StateStore({ backend:'json', path:source }).load(), /already_migrated/);
  }
});

test('migration rejects unknown versions, corrupt records, conflicting destinations and tampered backup', async t => {
  const root = await directory(t), source = join(root,'source.json'), destination = join(root,'state.sqlite');
  await writeFile(source, JSON.stringify({ ...emptyState(), schemaVersion: 999 }));
  await assert.rejects(migrateJSONToSQLite(source,destination,{offline:true}), /unsupported state schema/);
  await writeFile(source, JSON.stringify(emptyState()));
  await assert.rejects(migrateJSONToSQLite(source,destination), {code:'migration_requires_offline_writer'});
  await writeFile(destination, 'existing');
  await assert.rejects(migrateJSONToSQLite(source,destination,{offline:true}), {code:'migration_destination_exists'});
  assert.equal(await readFile(destination,'utf8'),'existing'); await rm(destination);
  let backup;
  await assert.rejects(migrateJSONToSQLite(source,destination,{offline:true,onPhase:async phase=>{if(phase==='backup_written'){const control=new SQLiteStateStore({path:`${source}.migration-control.sqlite`,readOnly:true});backup=(await control.load()).migrationJob.backup;await control.close();throw Error('interrupt');}}}),/interrupt/);
  await writeFile(backup,'tampered');
  await assert.rejects(migrateJSONToSQLite(source,destination,{offline:true}),{code:'migration_backup_invalid'});
  const invalid = await seed(); await ingestObservation(invalid,input('corrupt'),{now}); const state=await invalid.load();state.observations[0].payload.value=999;
  const corruptSource=join(root,'corrupt.json');await writeFile(corruptSource,JSON.stringify(state));
  await assert.rejects(migrateJSONToSQLite(corruptSource,join(root,'corrupt.sqlite'),{offline:true}),{code:'migration_observation_invalid'});
});

test('SQLite crash before commit rolls back state and events; after commit replays exact events', async t => {
  for (const mode of ['before_commit','after_commit']) {
    const root=await directory(t), path=join(root,'state.sqlite');
    await crashWorker([mode,path]);
    const store=new SQLiteStateStore({path});t.after(()=>store.close());
    const state=await store.load(), log=await store.readEventLog(100);
    assert.equal(state.observations.length,mode==='before_commit'?0:1);
    assert.equal(log.events.length,mode==='before_commit'?0:1);
    assert.equal(store.integrityCheck(),true);
    if(mode==='after_commit'){
      const g=gateway(t,store), replay=await g.request({operation:'events.subscribe',siteRef:'home.one'});
      assert.deepEqual(replay.events,log.events);
      const next=await ingestObservation(store,input('next',2),{now});assert.equal(next.duplicate,false);
      assert.equal((await store.readEventLog(100)).events.at(-1).cursor,'2');
    }
  }
});

test('rollback exports post-migration writes and preserves uncertain physical attempts without resend', async t => {
  const root=await directory(t), path=join(root,'state.sqlite'), contact=join(root,'fake-contact.log');
  await crashWorker(['action_after_contact',path,contact]);
  const store=new SQLiteStateStore({path});
  const before=await store.load(), action=Object.values(before.actions)[0];
  assert.equal(action.status,'started');assert.ok(action.attemptRef);assert.equal((await readFile(contact,'utf8')).trim(),'contact');
  let calls=0;const actions=new ActionService({store,clock:now,target:{identity:'synthetic-crash-target',async invoke(){calls++;return{status:'succeeded',externalEffectOccurred:true};}}});grant(actions);
  const result=await actions.dispatch(action.actionRef);assert.equal(result.status,'outcome_unknown');assert.equal(calls,0);
  const replay=await actions.authorizeDispatch(actionInput());assert.equal(replay.duplicate,true);assert.equal(calls,0);
  await ingestObservation(store,input('post-cutover'),{now}); const current=await store.load();await store.close();
  const destination=join(root,'rollback.json'), receipt=await rollbackSQLiteToJSON(path,destination,{offline:true});
  assert.equal(receipt.revision,current.revision);assert.deepEqual(JSON.parse(await readFile(destination,'utf8')),current);
  assert.throws(()=>new SQLiteStateStore({path}),{code:'state_rolled_back'});
  const restored=new StateStore({backend:'json',path:destination});
  const recovered=new ActionService({store:restored,clock:now,target:{identity:'synthetic-crash-target',async invoke(){calls++;return{status:'succeeded',externalEffectOccurred:true};}}});grant(recovered);
  assert.equal((await recovered.dispatch(action.actionRef)).status,'outcome_unknown');assert.equal(calls,0);
});

test('approval writes and JSON backup format survive SQLite recovery', async t => {
  const {store,root}=await fixture(t); const approvals=new ApprovalService({store,clock:now});
  const requested=await approvals.request({request:actionInput(),requestedBy:'agent.fixture'});
  assert.ok(requested.approvalRef);
  const backup=join(root,'backup.json'), restored=join(root,'restored.json');
  await createStateBackup(store,backup,{now});await restoreStateBackup(restored,backup);
  assert.deepEqual(await new StateStore({backend:'json',path:restored}).load(),await store.load());
  const sqliteRestore=join(root,'restored.sqlite');await restoreStateBackup(sqliteRestore,backup,{backend:'sqlite'});
  const recovered=new SQLiteStateStore({path:sqliteRestore});try{assert.deepEqual(await recovered.load(),await store.load());}finally{await recovered.close();}
});

test('crash after the durable attempt but before fake target contact never authorizes a resend', async t => {
  const root=await directory(t),path=join(root,'state.sqlite'),contact=join(root,'fake-contact.log');
  await crashWorker(['action_before_contact',path,contact]);
  await assert.rejects(readFile(contact),{code:'ENOENT'});
  const store=new SQLiteStateStore({path});t.after(()=>store.close());
  const original=Object.values((await store.load()).actions)[0];assert.equal(original.status,'started');assert.ok(original.attemptRef);
  let calls=0;const actions=new ActionService({store,clock:now,target:{identity:'synthetic-crash-target',async invoke(){calls++;return{status:'succeeded',externalEffectOccurred:true};}}});grant(actions);
  assert.equal((await actions.dispatch(original.actionRef)).status,'outcome_unknown');assert.equal(calls,0);
  assert.equal((await actions.getInvocation(original.actionRef)).attemptRef,original.attemptRef);
});

test('legacy version-zero migration preserves extension fields and unknown action attempts', async t => {
  const root=await directory(t),state=await(await seed()).load();state.schemaVersion=0;
  state.actions['action.fixture']={actionRef:'action.fixture',status:'started',attemptRef:'attempt.fixture',startedAt:now().toISOString()};
  const source=join(root,'legacy.json'),destination=join(root,'state.sqlite');await writeFile(source,JSON.stringify(state));
  await migrateJSONToSQLite(source,destination,{offline:true});
  const store=new SQLiteStateStore({path:destination});t.after(()=>store.close());
  const migrated=await store.load();assert.equal(migrated.schemaVersion,1);assert.deepEqual(migrated.privateExtension,state.privateExtension);assert.deepEqual(migrated.actions,state.actions);
});

test('quarantine and unknown SQLite schema versions fail closed', async t => {
  const root=await directory(t), path=join(root,'state.sqlite');
  const store=new SQLiteStateStore({path});await store.close();
  await writeFile(join(root,'restore-quarantine.json'),'{}');assert.throws(()=>new SQLiteStateStore({path}),{code:'restore_quarantined'});
  await rm(join(root,'restore-quarantine.json'));
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite'),db=new DatabaseSync(path);db.exec('PRAGMA user_version=999');db.close();
  assert.throws(()=>new SQLiteStateStore({path}),{code:'unsupported_sqlite_schema_version'});
});

test('hot reads and ingest touch bounded detached rows with a larger unrelated history', async t => {
  const json=await seed();await ingestObservation(json,input('seed'),{now});
  const state=await json.load(),template=state.observations[0];state.observations=[];state.idempotencyKeys={};
  for(let i=0;i<5000;i++){
    const o=structuredClone(template);o.recordId=`record-${i}`;o.eventTime=at(i);o.payload.entityRef=i%2?'home.one::sensor.other':'home.one::sensor.synthetic';o.integrity.value=integrityValue(o);state.observations.push(o);state.idempotencyKeys[`seed-${i}`]=o.recordId;
  }
  const {store}=await fixture(t,{state});let before=store.metrics().rowsRead;
  await ingestObservation(store,input('new',6000),{now});assert.ok(store.metrics().rowsRead-before<100);
  before=store.metrics().rowsRead;await getCurrent(store,{...common,now});assert.equal(store.metrics().rowsRead-before,1);
  const first=await queryHistory(store,{...common,limit:25});before=store.metrics().rowsRead;
  await queryHistory(store,{...common,limit:25,cursor:first.nextCursor});assert.ok(store.metrics().rowsRead-before<100);
});

test('Studio defaults to SQLite and logout during a fake target check prevents dispatch', async t => {
  const root=await directory(t),path=join(root,'studio.sqlite');
  const empty=await createStudioHttpServer({env:{PWCE_STATE_PATH:path},service:{siteRefs:['home.one'],siteRef:'home.one',entityId:'light.synthetic',stop(){}}});
  assert.equal(typeof empty.store.metrics,'function');assert.equal((await readFile(path)).subarray(0,16).toString(),'SQLite format 3\0');
  empty.server.emit('close');await empty.store.close();
  const {store}=await fixture(t),entered=defer(),release=defer();let calls=0;
  const actions=new ActionService({store,clock:now,target:{identity:'synthetic-studio-target',async checkPreconditions(){entered.resolve();await release.promise;return{allowed:true,reasonCode:'synthetic_available',observed:null};},async invoke(){calls++;return{status:'succeeded',externalEffectOccurred:true};}}});
  actions.registerGrant({principalRef:'principal.studio',siteRefs:['home.one'],capabilityRefs:['home.light.set_level']});
  const {server}=await createStudioHttpServer({store,env:{PWCE_STUDIO_TOKEN:'synthetic-studio-token'},service:{siteRefs:['home.one'],siteRef:'home.one',entityId:'light.synthetic',actionService:actions,approvalService:new ApprovalService({store,clock:now}),stop(){}}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{release.resolve();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const base=`http://127.0.0.1:${server.address().port}`;
  const session=await fetch(base+'/api/session',{headers:{authorization:'Bearer synthetic-studio-token'}}),cookie=session.headers.get('set-cookie').split(';')[0];
  const headers={cookie,origin:base,'content-type':'application/json'};
  const pending=fetch(base+'/api/actions/dispatch',{method:'POST',headers,body:JSON.stringify({...actionInput(),principalRef:'principal.studio'})});
  await entered.promise;
  assert.equal((await fetch(base+'/api/session/logout',{method:'POST',headers,body:'{}'})).status,200);
  release.resolve();const result=await pending;assert.equal(result.status,401);assert.equal(calls,0);assert.deepEqual((await store.load()).actions,{});
});
