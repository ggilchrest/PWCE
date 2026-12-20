import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, writeFile, rm, lstat, readdir, link, chmod, symlink, rename } from 'node:fs/promises';
import { dirname, join, relative, sep, toNamespacedPath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { execFile as execFileCallback, fork } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { StateStore, emptyState } from '../src/runtime/state-store.js';
import { SQLiteStateStore } from '../src/runtime/sqlite-state-store.js';
import { createStateBackup, restoreStateBackup } from '../src/runtime/recovery.js';
import { createStudioHttpServer } from '../src/http/dev-server.js';
import { startEventLoopProbe } from '../scripts/lib/event-loop-probe.mjs';
import { migrateJSONToSQLite, rollbackSQLiteToJSON } from '../src/runtime/sqlite-migration.js';
const execFile = promisify(execFileCallback);
const defer = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function directory(t) { const path = await mkdtemp(join(tmpdir(), 'pwce-storage-review-')); t.after(() => rm(path, { recursive: true, force: true })); return path; }
async function cli(path, args, backend) {
  const env = { ...process.env, PWCE_STATE_PATH: path, NODE_NO_WARNINGS: '1' };
  delete env.PWCE_STORAGE_BACKEND;
  if (backend) env.PWCE_STORAGE_BACKEND = backend;
  return JSON.parse((await execFile(process.execPath, ['scripts/pwce-state-backup.mjs', ...args], { env })).stdout);
}

test('offline SQLite restore publishes under intact quarantine and never enables runtime use', async t => {
  const root = await directory(t), backup = join(root, 'backup.json'), target = join(root, 'restored.sqlite');
  const state = emptyState(); state.privateExtension = { recovered: true };
  await createStateBackup(new StateStore({ backend: 'json', state }), backup);
  const marker = join(root, 'restore-quarantine.json'), custody = '{"liveBindingsAllowed":false,"synthetic":true}\n';
  await writeFile(marker, custody);
  const receipt = await restoreStateBackup(target, backup, { backend: 'sqlite' });
  assert.equal(await readFile(marker, 'utf8'), custody);
  assert.throws(() => new SQLiteStateStore({ path: target }), { code: 'restore_quarantined' });
  assert.throws(() => new SQLiteStateStore({ path: target, readOnly: true }), { code: 'restore_quarantined' });
  const original = await readFile(target);
  assert.deepEqual(await restoreStateBackup(target, backup, { backend: 'sqlite' }), receipt);
  const foreign = join(root, 'foreign.sqlite'); await writeFile(foreign, 'unrelated');
  await assert.rejects(restoreStateBackup(foreign, backup, { backend: 'sqlite' }), { code: 'EEXIST' });
  assert.equal(await readFile(foreign, 'utf8'), 'unrelated');
  assert.deepEqual(await readFile(target), original);
  await rm(marker);
  const store = new SQLiteStateStore({ path: target });
  try { assert.deepEqual(await store.load(), state); assert.equal(store.integrityCheck(), true); }
  finally { await store.close(); }
});

test('backup CLI preserves explicit legacy paths and detects SQLite by header', async t => {
  const root = await directory(t), state = emptyState(); state.privateExtension = { synthetic: true };
  const json = join(root, 'world.opaque'), sqlite = join(root, 'sqlite-named.json');
  await writeFile(json, JSON.stringify(state));
  const store = new SQLiteStateStore({ path: sqlite, state }); await store.close();
  for (const [path, name] of [[json, 'json'], [sqlite, 'sqlite']]) {
    const backup = join(root, `${name}-backup.json`);
    assert.equal((await cli(path, [backup])).format, 'pwce-state-backup.v1');
    assert.deepEqual(JSON.parse(await readFile(backup, 'utf8')).state, state);
  }
  const marker = join(root, 'restore-quarantine.json'); await writeFile(marker, '{}');
  const legacyTarget = join(root, 'world.json');
  await cli(legacyTarget, ['--restore', join(root, 'json-backup.json')]);
  assert.deepEqual(JSON.parse(await readFile(legacyTarget, 'utf8')), state);
  for (const [name, backend] of [['by-suffix.sqlite', undefined], ['explicit.opaque', 'sqlite']]) {
    const target = join(root, name);
    await cli(target, ['--restore', join(root, 'sqlite-backup.json')], backend);
    assert.equal((await readFile(target)).subarray(0, 16).toString(), 'SQLite format 3\0');
    assert.throws(() => new SQLiteStateStore({ path: target }), { code: 'restore_quarantined' });
  }
  assert.equal(await readFile(marker, 'utf8'), '{}');
});

test('Studio rechecks logout after delayed action reads, including a missing action', async t => {
  const root = await directory(t), store = new SQLiteStateStore({ path: join(root, 'state.sqlite') });
  t.after(() => store.close());
  await store.transaction(state => { state.actions['action.synthetic'] = { actionRef: 'action.synthetic', siteRef: 'home.one', privateAttemptEvidence: 'private-synthetic' }; }, { returnState: false });
  let gate;
  const read = store.read.bind(store);
  store.read = async options => { const result = await read(options); if (options.keys?.actions && gate) { gate.entered.resolve(); await gate.release.promise; } return result; };
  const { server } = await createStudioHttpServer({ store, env: { PWCE_STUDIO_TOKEN: 'synthetic-studio-token' }, service: { siteRefs: ['home.one'], siteRef: 'home.one', entityId: 'light.synthetic', stop() {} } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { gate?.release.resolve(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const action of ['action.synthetic', 'action.missing']) {
    const session = await fetch(base + '/api/session', { headers: { authorization: 'Bearer synthetic-studio-token' } });
    const cookie = session.headers.get('set-cookie').split(';')[0];
    gate = { entered: defer(), release: defer() };
    const pending = fetch(`${base}/api/actions/${action}`, { headers: { cookie } });
    await gate.entered.promise;
    assert.equal((await fetch(base + '/api/session/logout', { method: 'POST', headers: { cookie, origin: base } })).status, 200);
    gate.release.resolve();
    const response = await pending;
    assert.equal(response.status, 401); assert.doesNotMatch(await response.text(), /private-synthetic|action_not_found/);
    gate = undefined;
  }
});

test('event-loop probe distinguishes no sample and observes synchronous microtask blocking', async () => {
  assert.deepEqual(startEventLoopProbe().stop(), { samples: 0, maxMs: null });
  const probe = startEventLoopProbe();
  await Promise.resolve().then(() => { const until = performance.now() + 25; while (performance.now() < until) {} });
  const result = await probe.finish();
  assert.ok(result.samples > 0); assert.ok(result.maxMs >= 15, JSON.stringify(result));
});


async function crashRestore(target, backup, phase) {
  const child = fork(new URL('./helpers/sqlite-crash-worker.mjs', import.meta.url), ['restore', target, backup, phase], { silent: true, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  let output = '', error = '';
  child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { error += bytes; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 10000);
  const [code, signal] = await once(child, 'exit'); clearTimeout(timeout);
  assert.equal(signal, 'SIGKILL', error); assert.match(output, /CRASH_POINT/);
}
async function preparedRestore(t, phase = 'linked') {
  const root = await directory(t), target = join(root, 'restored.sqlite'), backup = join(root, 'backup.json'), marker = join(root, 'restore-quarantine.json');
  const state = emptyState(); state.privateExtension = { original: true };
  state.actions['action.uncertain'] = { actionRef: 'action.uncertain', status: 'started', attemptRef: 'attempt.original', startedAt: '2026-01-01T00:00:00Z' };
  await createStateBackup(new StateStore({ backend: 'json', state }), backup);
  await writeFile(marker, '{"liveBindingsAllowed":false}');
  const originalBackup = await readFile(backup);
  await crashRestore(target, backup, phase);
  const controlRoot = join(root, (await readdir(root)).find(name => name.startsWith('.pwce-restore-')));
  const control = new SQLiteStateStore({ path: join(controlRoot, 'control.sqlite'), readOnly: true });
  let job;
  try { job = (await control.read({ fields: ['restoreJob'] })).restoreJob; } finally { await control.close(); }
  return { root, target, backup, marker, state, job, originalBackup };
}

test('hard restore crashes resume before and after link/alias removal with unchanged quarantine', async t => {
  for (const phase of ['database_validated', 'linked', 'alias_removed', 'complete']) {
    const { target, backup, marker, state, job, originalBackup } = await preparedRestore(t, phase);
    if (phase === 'database_validated') { await assert.rejects(lstat(target), { code: 'ENOENT' }); assert.equal((await lstat(job.temporary)).nlink, 1); }
    else assert.equal((await lstat(target)).nlink, phase === 'linked' ? 2 : 1);
    assert.throws(() => new SQLiteStateStore({ path: target }), { code: 'restore_quarantined' });
    const first = await restoreStateBackup(target, backup, { backend: 'sqlite' });
    assert.equal((await lstat(target)).nlink, 1); assert.equal((await lstat(target)).mode & 0o777, 0o600);
    await assert.rejects(lstat(job.temporary), { code: 'ENOENT' });
    assert.deepEqual(await readFile(backup), originalBackup); assert.equal(await readFile(marker, 'utf8'), '{"liveBindingsAllowed":false}');
    const published = await readFile(target);
    assert.deepEqual(await restoreStateBackup(target, backup, { backend: 'sqlite' }), first);
    assert.deepEqual(await readFile(target), published);
    await rm(marker);
    const store = new SQLiteStateStore({ path: target });
    try { assert.deepEqual(await store.load(), state); assert.equal(store.integrityCheck(), true); }
    finally { await store.close(); }
  }
});

test('restore recovery preserves substituted files and unexpected hard links instead of cleaning them', async t => {
  for (const replacement of ['foreign-file', 'extra-link']) {
    const { root, target, backup, job } = await preparedRestore(t);
    const before = await readFile(target);
    let foreign;
    if (replacement === 'foreign-file') { await rm(job.temporary); await writeFile(job.temporary, 'unrelated-stage'); foreign = job.temporary; }
    else { foreign = join(root, 'unrelated-alias'); await link(target, foreign); }
    await assert.rejects(restoreStateBackup(target, backup, { backend: 'sqlite' }), { code: 'restore_alias_identity_mismatch' });
    assert.deepEqual(await readFile(target), before);
    assert.deepEqual(await readFile(foreign), replacement === 'foreign-file' ? Buffer.from('unrelated-stage') : before);
  }
});

test('restore recovery cannot overwrite changed published state or resume with another backup', async t => {
  const { root, target, backup, state, job } = await preparedRestore(t);
  const changedBackup = join(root, 'other-backup.json');
  await createStateBackup(new StateStore({ backend: 'json', state: { ...state, privateExtension: { newer: true } } }), changedBackup);
  await assert.rejects(restoreStateBackup(target, changedBackup, { backend: 'sqlite' }), { code: 'restore_job_conflict' });
  assert.equal((await lstat(job.temporary)).nlink, 2);
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const raw = new DatabaseSync(target); raw.prepare("UPDATE metadata SET json='333' WHERE key='revision'").run(); raw.close();
  const changed = await readFile(target);
  await assert.rejects(restoreStateBackup(target, backup, { backend: 'sqlite' }), { code: 'restore_state_changed' });
  assert.deepEqual(await readFile(target), changed); assert.equal((await lstat(job.temporary)).nlink, 2);
});

test('restore control custody serializes concurrent offline restorers across awaited phases', async t => {
  const root = await directory(t), target = join(root, 'restored.sqlite'), backup = join(root, 'backup.json'), entered = defer(), release = defer();
  await createStateBackup(new StateStore({ backend: 'json', state: emptyState() }), backup);
  const first = restoreStateBackup(target, backup, { backend: 'sqlite', onPhase: async phase => { if (phase === 'database_validated') { entered.resolve(); await release.promise; } } });
  try { await entered.promise; await assert.rejects(restoreStateBackup(target, backup, { backend: 'sqlite' }), { code: 'state_writer_active' }); }
  finally { release.resolve(); await first; }
  assert.equal((await lstat(target)).nlink, 1);
});


test('restore control refuses a non-private custody directory and safely retries after repair', async t => {
  if (typeof process.getuid !== 'function') return t.skip('POSIX custody permissions');
  const { target, backup, job } = await preparedRestore(t);
  const root = dirname(job.temporary), before = await readFile(target);
  await chmod(root, 0o755);
  await assert.rejects(restoreStateBackup(target, backup, { backend: 'sqlite' }), { code: 'restore_control_directory_required' });
  assert.deepEqual(await readFile(target), before);
  await chmod(root, 0o700);
  await restoreStateBackup(target, backup, { backend: 'sqlite' });
  assert.equal((await lstat(target)).nlink, 1);
});


async function studioStartupFixture(t) {
  const root = await directory(t);
  const source = fileURLToPath(new URL('../', import.meta.url));
  await Promise.all([
    cp(join(source, 'src'), join(root, 'src'), { recursive: true }),
    cp(join(source, 'contracts'), join(root, 'contracts'), { recursive: true }),
    cp(join(source, 'package.json'), join(root, 'package.json')),
    symlink(join(source, 'node_modules'), join(root, 'node_modules'), 'junction')
  ]);
  const folder = join(root, '.dev', 'pwce');
  await mkdir(folder, { recursive: true });
  const { createStudioHttpServer: start } = await import(pathToFileURL(join(root, 'src', 'http', 'dev-server.js')));
  return { root, folder, start, legacy: join(folder, 'state.json'), sqlite: join(folder, 'state.sqlite') };
}

async function closeUnboundStudio(studio) {
  assert.equal(studio.server.listening, false);
  await new Promise(resolve => studio.server.close(resolve));
  await studio.store.close?.();
}

const migrationRequired = /Legacy state requires an explicit offline migration and PWCE_STATE_PATH selection/;

test('Studio refuses to seed an empty default SQLite database beside legacy JSON even when named explicitly', async t => {
  const { root, folder, start, legacy, sqlite } = await studioStartupFixture(t);
  const state = emptyState();
  state.revision = 9;
  const legacyBytes = JSON.stringify(state);
  await writeFile(legacy, legacyBytes);
  const alias = join(root, 'storage-alias');
  await symlink(folder, alias, 'junction');
  for (const env of [
    {},
    { PWCE_STATE_PATH: ' ' },
    { PWCE_STATE_PATH: sqlite },
    { PWCE_STATE_PATH: relative(process.cwd(), sqlite) },
    { PWCE_STATE_PATH: folder + sep + 'unused' + sep + '..' + sep + 'state.sqlite' },
    { PWCE_STORAGE_BACKEND: 'sqlite', PWCE_STATE_PATH: join(alias, 'state.sqlite') }
  ]) {
    await assert.rejects(async () => closeUnboundStudio(await start({ env })), migrationRequired);
    assert.deepEqual(await readdir(folder), ['state.json']);
    assert.equal(await readFile(legacy, 'utf8'), legacyBytes);
  }
  const custom = join(folder, 'intentional.sqlite');
  const studio = await start({ env: { PWCE_STORAGE_BACKEND: 'sqlite', PWCE_STATE_PATH: custom } });
  await closeUnboundStudio(studio);
  assert.equal((await readFile(custom)).subarray(0, 16).toString(), 'SQLite format 3\0');
  await assert.rejects(lstat(sqlite), { code: 'ENOENT' });
});

test('Studio rejects a dangling SQLite file symlink without creating its target', { skip: process.platform === 'win32' }, async t => {
  const { root, folder, start, legacy, sqlite } = await studioStartupFixture(t);
  const alias = join(root, 'explicit-alias.sqlite');
  const original = JSON.stringify(emptyState());
  await writeFile(legacy, original);
  await symlink(sqlite, alias);
  await assert.rejects(async () => closeUnboundStudio(await start({ env: { PWCE_STATE_PATH: alias } })), { code: 'state_regular_file_required' });
  assert.equal((await lstat(alias)).isSymbolicLink(), true);
  assert.deepEqual(await readdir(folder), ['state.json']);
  assert.equal(await readFile(legacy, 'utf8'), original);
});

test('Studio rejects unsupported storage names without creating a file or directory', async t => {
  const { root, folder, start } = await studioStartupFixture(t);
  const explicit = join(root, 'custom', 'world.sqlite');
  for (const env of [
    { PWCE_STORAGE_BACKEND: 'sqltie' },
    { PWCE_STORAGE_BACKEND: 'sqltie', PWCE_STATE_PATH: explicit }
  ]) {
    await assert.rejects(async () => closeUnboundStudio(await start({ env })), { code: 'unsupported_storage_backend' });
    assert.deepEqual(await readdir(folder), []);
    await assert.rejects(lstat(dirname(explicit)), { code: 'ENOENT' });
  }
});

test('fresh Studio treats blank storage settings as unset and requires a named path for JSON', async t => {
  const { folder, start, sqlite } = await studioStartupFixture(t);
  await assert.rejects(start({ env: { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: ' ' } }), /JSON rollback requires an explicit PWCE_STATE_PATH/);
  assert.deepEqual(await readdir(folder), []);
  const studio = await start({ env: { PWCE_STORAGE_BACKEND: ' ', PWCE_STATE_PATH: ' ' } });
  await closeUnboundStudio(studio);
  assert.equal((await readFile(sqlite)).subarray(0, 16).toString(), 'SQLite format 3\0');
});

test('Studio supports selected migrated SQLite and explicit legacy or rollback JSON', async t => {
  const { folder, start, legacy, sqlite } = await studioStartupFixture(t);
  const state = emptyState();
  state.sites['site.synthetic.retained'] = { siteRef: 'site.synthetic.retained' };
  await writeFile(legacy, JSON.stringify(state));
  let studio = await start({ env: { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: legacy } });
  assert.ok((await studio.store.load()).sites['site.synthetic.retained']);
  await closeUnboundStudio(studio);
  await migrateJSONToSQLite(legacy, sqlite, { offline: true });
  await assert.rejects(start({ env: {} }), migrationRequired);
  await assert.rejects(start({ env: { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: legacy } }), /state_json_already_migrated/);
  studio = await start({ env: { PWCE_STORAGE_BACKEND: 'sqlite', PWCE_STATE_PATH: sqlite } });
  assert.ok((await studio.store.load()).sites['site.synthetic.retained']);
  await closeUnboundStudio(studio);
  const rollback = join(folder, 'rollback.json');
  await rollbackSQLiteToJSON(sqlite, rollback, { offline: true });
  studio = await start({ env: { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: rollback } });
  assert.ok((await studio.store.load()).sites['site.synthetic.retained']);
  await closeUnboundStudio(studio);
});


const legacyMigration = /Legacy state requires an explicit offline migration/;
const explicitJSONPath = /JSON rollback requires an explicit PWCE_STATE_PATH/;
const reservedMismatch = { code: 'storage_backend_path_mismatch' };
const offlineRollback = { code: 'state_sqlite_rollback_required' };

async function storedBytes(folder) {
  const names = (await readdir(folder)).sort();
  return Promise.all(names.map(async name => [name, await readFile(join(folder, name))]));
}

test('Studio storage selector covers both backends and all reserved file presence combinations', async t => {
  // Columns are implicit path, explicit SQLite destination, and explicit JSON destination.
  // Each pair gives the result for the SQLite and JSON backend respectively.
  const rows = [
    { legacy: false, sqlite: false, implicit: ['sqlite', explicitJSONPath], sqlitePath: ['sqlite', reservedMismatch], jsonPath: [reservedMismatch, 'json'] },
    { legacy: true, sqlite: false, implicit: [legacyMigration, legacyMigration], sqlitePath: [legacyMigration, reservedMismatch], jsonPath: [reservedMismatch, 'json'] },
    { legacy: false, sqlite: true, implicit: ['sqlite', explicitJSONPath], sqlitePath: ['sqlite', reservedMismatch], jsonPath: [reservedMismatch, offlineRollback] },
    { legacy: true, sqlite: true, implicit: [legacyMigration, legacyMigration], sqlitePath: ['sqlite', reservedMismatch], jsonPath: [reservedMismatch, 'json'] }
  ];
  const backendCases = [
    { setting: undefined, index: 0 }, { setting: ' ', index: 0 },
    { setting: 'sqlite', index: 0 }, { setting: 'json', index: 1 }
  ];
  const service = { siteRefs: ['site.synthetic'], siteRef: 'site.synthetic', entityId: 'light.synthetic' };
  for (const row of rows) {
    const { folder, legacy, sqlite, start } = await studioStartupFixture(t);
    if (row.legacy) {
      const state = emptyState();
      state.sites['site.synthetic.legacy'] = { siteRef: 'site.synthetic.legacy' };
      await writeFile(legacy, JSON.stringify(state));
    }
    if (row.sqlite) {
      const state = emptyState();
      state.sites['site.synthetic.sqlite'] = { siteRef: 'site.synthetic.sqlite' };
      const seeded = new SQLiteStateStore({ path: sqlite, state });
      await seeded.close();
    }
    for (const [path, outcomes] of [[undefined, row.implicit], [sqlite, row.sqlitePath], [legacy, row.jsonPath]]) {
      for (const selection of backendCases) {
        const env = { PWCE_STORAGE_BACKEND: selection.setting, PWCE_STATE_PATH: path };
        const outcome = outcomes[selection.index];
        const before = await storedBytes(folder);
        if (typeof outcome !== 'string') {
          await assert.rejects(async () => closeUnboundStudio(await start({ env, service })), outcome);
          assert.deepEqual(await storedBytes(folder), before);
          continue;
        }
        const options = outcome === 'json' && !row.legacy ? { env } : { env, service };
        const studio = await start(options);
        try {
          const actual = await studio.store.load();
          const existed = outcome === 'sqlite' ? row.sqlite : row.legacy;
          const marker = outcome === 'sqlite' ? 'site.synthetic.sqlite' : 'site.synthetic.legacy';
          assert.equal(Boolean(actual.sites[marker]), existed);
        } finally { await closeUnboundStudio(studio); }
        // The real JSON service queues a final status write when it stops.
        if (!options.service) await studio.store.transaction(() => {}, { returnState: false });
        const selected = outcome === 'sqlite' ? sqlite : legacy;
        const bytes = await readFile(selected);
        assert.equal(bytes.subarray(0,16).toString() === 'SQLite format 3\0', outcome === 'sqlite');
        const other = outcome === 'sqlite' ? 'state.json' : 'state.sqlite';
        const after = await storedBytes(folder);
        assert.deepEqual(after.filter(([name]) => name === other), before.filter(([name]) => name === other));
        if (!before.some(([name]) => name === (outcome === 'sqlite' ? 'state.sqlite' : 'state.json'))) await rm(selected);
      }
    }
  }
});

test('Studio keeps custom filenames while treating aliases of reserved paths as reserved', async t => {
  const { root, folder, start, legacy, sqlite } = await studioStartupFixture(t);
  const state = emptyState();
  state.revision = 9;
  await writeFile(legacy, JSON.stringify(state));
  const initial = await storedBytes(folder);
  const alias = join(root, 'storage-junction');
  await symlink(folder, alias, 'junction');
  await assert.rejects(start({ env: { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: join(alias, 'state.sqlite') } }), reservedMismatch);
  await assert.rejects(start({ env: { PWCE_STORAGE_BACKEND: 'sqlite', PWCE_STATE_PATH: join(alias, 'state.json') } }), reservedMismatch);
  assert.deepEqual(await storedBytes(folder), initial);

  const custom = join(root, 'custom');
  await mkdir(custom);
  const oddSQLite = join(custom, 'state.json');
  const oddJSON = join(custom, 'state.sqlite');
  await closeUnboundStudio(await start({ env: { PWCE_STORAGE_BACKEND: 'sqlite', PWCE_STATE_PATH: oddSQLite } }));
  await closeUnboundStudio(await start({ env: { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: oddJSON } }));
  assert.equal((await readFile(oddSQLite)).subarray(0,16).toString(), 'SQLite format 3\0');
  assert.ok(JSON.parse(await readFile(oddJSON, 'utf8')));
  assert.deepEqual(await storedBytes(folder), initial);
  await assert.rejects(lstat(sqlite), { code: 'ENOENT' });
});

test('Studio recognises Windows namespace, case, separators and trailing aliases before writing', { skip: process.platform !== 'win32' }, async t => {
  const { root, folder, start, legacy, sqlite } = await studioStartupFixture(t);
  const state = emptyState();
  state.sites['site.synthetic.legacy'] = { siteRef: 'site.synthetic.legacy' };
  await writeFile(legacy, JSON.stringify(state));
  const initial = await storedBytes(folder);
  const namedAliases = path => [toNamespacedPath(path), toNamespacedPath(path + '.'), toNamespacedPath(path + ' '), path.toUpperCase(), path.replaceAll('\\', '/'), path + '.', path + ' ', relative(process.cwd(), path)];
  for (const path of namedAliases(sqlite)) {
    await assert.rejects(start({ env: { PWCE_STORAGE_BACKEND: 'sqlite', PWCE_STATE_PATH: path } }), legacyMigration);
    await assert.rejects(start({ env: { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: path } }), reservedMismatch);
  }
  for (const path of namedAliases(legacy)) {
    await assert.rejects(start({ env: { PWCE_STORAGE_BACKEND: 'sqlite', PWCE_STATE_PATH: path } }), reservedMismatch);
  }
  assert.deepEqual(await storedBytes(folder), initial);

  const custom = join(root, 'native-custom');
  await mkdir(custom);
  await closeUnboundStudio(await start({ env: { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: toNamespacedPath(join(custom, 'state.sqlite')) } }));
  await closeUnboundStudio(await start({ env: { PWCE_STORAGE_BACKEND: 'sqlite', PWCE_STATE_PATH: toNamespacedPath(join(custom, 'state.json')) } }));
  assert.equal((await readFile(join(custom, 'state.json'))).subarray(0,16).toString(), 'SQLite format 3\0');
  assert.ok(JSON.parse(await readFile(join(custom, 'state.sqlite'), 'utf8')));
  assert.deepEqual(await storedBytes(folder), initial);
});


test('Studio resolves physical paths when its own default storage directory is a link', async t => {
  const service = { siteRefs: ['site.synthetic'], siteRef: 'site.synthetic', entityId: 'light.synthetic' };
  for (const initial of ['json', 'sqlite']) {
    const { root, folder, start } = await studioStartupFixture(t);
    const physical = join(root, 'physical-storage');
    await rename(folder, physical);
    await symlink(physical, folder, 'junction');
    const legacy = join(physical, 'state.json');
    const sqlite = join(physical, 'state.sqlite');
    const state = emptyState();
    state.sites['site.synthetic.retained'] = { siteRef: 'site.synthetic.retained' };
    if (initial === 'json') await writeFile(legacy, JSON.stringify(state));
    else {
      const store = new SQLiteStateStore({ path: sqlite, state });
      await store.close();
    }
    const before = await storedBytes(physical);
    if (initial === 'json') {
      await assert.rejects(start({ env: { PWCE_STORAGE_BACKEND: 'sqlite', PWCE_STATE_PATH: sqlite }, service }), migrationRequired);
      await assert.rejects(start({ env: { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: sqlite }, service }), reservedMismatch);
    } else {
      await assert.rejects(start({ env: { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: legacy }, service }), offlineRollback);
      await assert.rejects(start({ env: { PWCE_STORAGE_BACKEND: 'sqlite', PWCE_STATE_PATH: legacy }, service }), reservedMismatch);
    }
    assert.deepEqual(await storedBytes(physical), before);
    const studio = await start({ env: {
      PWCE_STORAGE_BACKEND: initial, PWCE_STATE_PATH: initial === 'json' ? legacy : sqlite
    }, service });
    try { assert.ok((await studio.store.load()).sites['site.synthetic.retained']); }
    finally { await closeUnboundStudio(studio); }
    if (initial === 'json' && process.platform !== 'win32') {
      const nested = join(physical, 'nested');
      const logicalAlias = join(root, 'logical-alias');
      await mkdir(nested);
      await symlink(nested, logicalAlias, 'dir');
      await symlink('../state.sqlite', join(nested, 'file-alias'));
      await assert.rejects(start({
        env: { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: join(logicalAlias, 'file-alias') }, service
      }), reservedMismatch);
      assert.equal((await lstat(join(nested, 'file-alias'))).isSymbolicLink(), true);
      await assert.rejects(lstat(sqlite), { code: 'ENOENT' });
    }
  }
});

test('Studio recognizes an existing file alias of the reserved JSON source before opening', async t => {
  const { root, folder, start, legacy } = await studioStartupFixture(t);
  const state = emptyState();
  state.sites['site.synthetic.retained'] = { siteRef: 'site.synthetic.retained' };
  await writeFile(legacy, JSON.stringify(state));
  const alias = join(root, 'custom-filename');
  await link(legacy, alias);
  const before = await storedBytes(folder);
  await assert.rejects(start({ env: { PWCE_STORAGE_BACKEND: 'sqlite', PWCE_STATE_PATH: alias } }), reservedMismatch);
  assert.deepEqual(await storedBytes(folder), before);
  await writeFile(legacy + '.sqlite-migrated.json', '{}');
  await assert.rejects(start({ env: { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: legacy } }), /state_json_already_migrated/);
  await assert.rejects(start({ env: { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: alias } }), { code: 'storage_json_hardlink_alias' });
  assert.deepEqual(await readFile(alias), before[0][1]);
});

test('Studio refuses a custom hard link to legacy JSON before changing either file', async t => {
  const { root, folder, start, legacy } = await studioStartupFixture(t);
  const state = emptyState();
  state.sites['site.synthetic.retained'] = { siteRef: 'site.synthetic.retained' };
  await writeFile(legacy, JSON.stringify(state));
  const custom = join(root, 'custom');
  const alias = join(custom, 'world.json');
  await mkdir(custom);
  await link(legacy, alias);
  const [legacyBefore, customBefore] = await Promise.all([storedBytes(folder), storedBytes(custom)]);
  const env = { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: alias };
  await assert.rejects(async () => {
    const studio = await start({ env });
    try {
      await studio.store.transaction(value => {
        value.sites['site.synthetic.after-start'] = { siteRef: 'site.synthetic.after-start' };
      });
    } finally {
      await closeUnboundStudio(studio);
      await studio.store.transaction(() => {}, { returnState: false });
    }
  }, { code: 'storage_json_hardlink_alias', message: /Select the original state\.json path or a verified independent copy/ });
  assert.deepEqual(await storedBytes(folder), legacyBefore);
  assert.deepEqual(await storedBytes(custom), customBefore);
  assert.equal((await lstat(legacy)).nlink, 2);
  assert.equal((await lstat(alias)).nlink, 2);
});

async function assertJSONCommitSurvivesRestart(start, path, destination) {
  const state = emptyState();
  const retained = { siteRef: 'site.synthetic.retained' };
  const committed = { siteRef: 'site.synthetic.after-start' };
  state.sites[retained.siteRef] = retained;
  await writeFile(destination, JSON.stringify(state));
  const env = { PWCE_STORAGE_BACKEND: 'json', PWCE_STATE_PATH: path };
  const first = await start({ env });
  try {
    await first.store.transaction(value => { value.sites[committed.siteRef] = committed; });
  } finally {
    await closeUnboundStudio(first);
    await first.store.transaction(() => {}, { returnState: false });
  }
  assert.deepEqual(JSON.parse(await readFile(destination, 'utf8')).sites[committed.siteRef], committed);
  const reopened = await start({ env });
  try {
    const { sites } = await reopened.store.load();
    assert.deepEqual(sites[retained.siteRef], retained);
    assert.deepEqual(sites[committed.siteRef], committed);
  } finally {
    await closeUnboundStudio(reopened);
    await reopened.store.transaction(() => {}, { returnState: false });
  }
}

test('Studio keeps JSON commits across restart for a standalone custom file and a directory junction', async t => {
  const { root, folder, start, legacy } = await studioStartupFixture(t);
  const custom = join(root, 'selected.json');
  await assertJSONCommitSurvivesRestart(start, custom, custom);
  assert.deepEqual(await readdir(folder), []);
  const junction = join(root, 'storage-alias');
  await symlink(folder, junction, 'junction');
  await assertJSONCommitSurvivesRestart(start, join(junction, 'state.json'), legacy);
  assert.equal((await lstat(junction)).isSymbolicLink(), true);
  assert.deepEqual(await readdir(folder), ['state.json']);
});

test('Studio keeps JSON commits across restart through a symbolic link to legacy state', { skip: process.platform === 'win32' }, async t => {
  const { root, start, legacy } = await studioStartupFixture(t);
  const alias = join(root, 'selected.json');
  await symlink(legacy, alias, 'file');
  await assertJSONCommitSurvivesRestart(start, alias, legacy);
  assert.equal((await lstat(alias)).isSymbolicLink(), true);
});

test('Studio refuses an unverifiable reserved-name parent without affecting distinct custom paths', async t => {
  const { root, folder, start } = await studioStartupFixture(t);
  const custom = join(root, 'custom');
  await rename(folder, custom);
  await symlink(join(root, 'missing-parent'), folder, 'junction');
  await assert.rejects(start({ env: { PWCE_STATE_PATH: join(custom, 'state.sqlite') } }), { code: 'storage_path_identity_unavailable' });
  assert.deepEqual(await readdir(custom), []);
  const studio = await start({ env: { PWCE_STATE_PATH: join(custom, 'world.db') } });
  await closeUnboundStudio(studio);
  assert.equal((await readFile(join(custom, 'world.db'))).subarray(0, 16).toString(), 'SQLite format 3\0');
});
