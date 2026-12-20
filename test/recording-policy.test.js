import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, mkdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {StateStore, emptyState} from '../src/runtime/state-store.js';
import {RecordingPolicyService} from '../src/incidents/recording-policy.js';

const settings = {siteRef: 'site.one', zoneRef: 'zone.entry', label: 'Synthetic private zone label', sourceRef: 'source.camera', cameraResourceRef: 'mac:avfoundation:synthetic/input', eventClasses: ['door.open'], quotaBytes: 1024 * 1024, expectedRevision: 0};
async function fixture(t, backend) {
  const directory = await mkdtemp(join(tmpdir(), 'recording-policy-')); t.after(() => rm(directory, {recursive: true, force: true}));
  const path = join(directory, 'state.json'), state = emptyState();
  state.sites['site.one'] = {siteRef: 'site.one'}; state.sources['source.camera'] = {siteRef: 'site.one', sourceRef: 'source.camera'};
  const store = new StateStore({path, state, backend}); await store.save();
  let auth = {principalRef: 'principal.synthetic-owner', siteRefs: ['site.one']};
  const currentAuthority = () => auth, service = new RecordingPolicyService({store});
  return {directory, path, store, service, currentAuthority, revoke() {auth = null;}, save(input = settings) {return service.save({input, currentAuthority});}, permission(permission, allowed, expectedRevision) {return service.setPermission({input: {siteRef: settings.siteRef, zoneRef: settings.zoneRef, permission, allowed, expectedRevision}, currentAuthority});}};
}

test('settings persist without permissions; observation and recording are separate and edits require fresh approval', async t => {
  const f = await fixture(t); const first = await f.save(); assert.equal(first.revision, 1); assert.equal(first.observationAllowed, false); assert.equal(first.recordingAllowed, false);
  assert.deepEqual(first.policy, {preRollSeconds: 30, postRollSeconds: 60, maxSegmentSeconds: 300, retentionDays: 30});
  let next = await f.permission('observation', true, 1); assert.equal(next.recordingAllowed, false);
  next = await f.permission('recording', true, 2); assert.equal(next.observationAllowed, true);
  next = await f.permission('observation', false, 3); assert.equal(next.recordingAllowed, true, 'recording need not depend on interpretation or observation consumers');
  const restarted = new RecordingPolicyService({store: new StateStore({path: f.path, readOnly: true})});
  assert.deepEqual(await restarted.list({siteRef: 'site.one', currentAuthority: f.currentAuthority}), [next]);
  next = await f.save({...settings, label: 'Changed source policy', expectedRevision: 4}); assert.equal(next.observationAllowed, false); assert.equal(next.recordingAllowed, false);
  const audit = (await f.store.load()).audit; assert.equal(audit.length, 5); assert.doesNotMatch(JSON.stringify(audit), /private zone label|principal.synthetic-owner|camera.opaque/);
});

test('concurrent edits preserve revisions and never enable a stale policy', async t => {
  const f = await fixture(t); await f.save();
  const results = await Promise.allSettled([f.save({...settings, label: 'Updated policy', expectedRevision: 1}), f.permission('recording', true, 1)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'recording_policy_revision_conflict');
  assert.equal((await f.service.list({siteRef: 'site.one', currentAuthority: f.currentAuthority}))[0].recordingAllowed, false);
});

test('site isolation, source binding and bounded policy validation reject without mutation', async t => {
  const f = await fixture(t); const before = await f.store.load();
  for (const change of [{microphoneAllowed: true}, {policy: ''}, {policy: null}, {policy: {retentionDays: 31}}, {policy: {postRollSeconds: 300, maxSegmentSeconds: 200}}, {quotaBytes: Infinity}, {eventClasses: ['door.open', 'door.open']}, {sourceRef: 'source.foreign'}, {expectedRevision: -1}, {siteRef: 'site.foreign'}]) await assert.rejects(f.save({...settings, ...change}));
  assert.deepEqual(await f.store.load(), before);
  await assert.rejects(f.service.list({siteRef: 'site.foreign', currentAuthority: f.currentAuthority}), /scope_denied/);
  await assert.rejects(f.permission('microphone', true, 0), /invalid/);
});

test('malformed retained permission custody fails closed', async t => {
  const f = await fixture(t); await f.save();
  await f.store.transaction(state => {state.incidentRecordingPolicies[0].recordingAllowed = 'yes';});
  await assert.rejects(f.service.list({siteRef: 'site.one', currentAuthority: f.currentAuthority}), /custody_invalid/);
  await assert.rejects(f.permission('observation', true, 1), /custody_invalid/);
});

test('revocation while waiting for a transaction denies policy writes before commit', async t => {
  const f = await fixture(t); let release, reached;
  const waiting = new Promise(r => {reached = r;}); const hold = new Promise(r => {release = r;});
  const blocker = f.store.transaction(async () => {reached(); await hold;}); await waiting;
  const pending = f.save(); f.revoke(); release(); await blocker;
  await assert.rejects(pending, /scope_denied/); assert.equal((await f.store.load()).incidentRecordingPolicies, undefined);
});

test('failed persistence does not alter effective policy or create an approval audit', async t => {
  const f = await fixture(t, 'json'); await f.save(); const before = await f.store.load();
  await mkdir(f.path + '.tmp'); await assert.rejects(f.permission('recording', true, 1));
  assert.deepEqual(await f.store.load(), before); assert.deepEqual(JSON.parse(await readFile(f.path)), before);
});

test('withdrawal remains possible after a registered source disappears', async t => {
  const f = await fixture(t); await f.save(); await f.permission('recording', true, 1);
  await f.store.transaction(state => {delete state.sources['source.camera'];});
  const withdrawn = await f.permission('recording', false, 2); assert.equal(withdrawn.recordingAllowed, false);
  await assert.rejects(f.permission('recording', true, 3), /source_unavailable/);
});

test('trusted runtime watch invalidates only relevant durable source or policy changes', async t => {
  const f = await fixture(t), observed = []; const unsubscribe = f.service.subscribeRuntime(snapshot => observed.push(snapshot)); t.after(unsubscribe);
  await f.save(); assert.equal(observed.length, 1); assert.equal(observed[0][0].sourceAvailable, false);
  await f.store.transaction(state => {state.sources['source.camera'].status = 'configured';}); assert.equal(observed.length, 2); assert.equal(observed[1][0].sourceAvailable, true);
  await f.store.transaction(state => {state.audit.push({type: 'synthetic'});}); assert.equal(observed.length, 2);
  await f.permission('recording', true, 1); assert.equal(observed.at(-1)[0].recordingAllowed, true);
  const snapshot = await f.service.runtimeSnapshot(); snapshot[0].recordingAllowed = false;
  assert.equal((await f.service.runtimeSnapshot())[0].recordingAllowed, true);
  await f.store.transaction(state => {state.sources['source.camera'].status = 'offline';}); assert.equal(observed.at(-1)[0].sourceAvailable, false);
  await f.store.transaction(state => {state.incidentRecordingPolicies[0].recordingAllowed = 'corrupt';}); assert.equal(observed.at(-1), null); await assert.rejects(f.service.runtimeSnapshot(), /custody_invalid/);
});
