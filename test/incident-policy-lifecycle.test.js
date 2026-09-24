import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {IncidentService} from '../src/incidents/incident-service.js';
import {RecordingPolicyService} from '../src/incidents/recording-policy.js';
import {StateStore, emptyState} from '../src/runtime/state-store.js';
const origin = Date.parse('2026-09-24T12:00:00Z');
const zone = {siteRef: 'site.one', zoneRef: 'zone.one', enabled: true, recordingAuthorized: true, eventClasses: ['door.open'], quotaBytes: 1024};
const bytes = Buffer.alloc(700, 1);
const recorder = {async retain({from, to}) {return {bytes: Buffer.from(bytes), mime: 'image/png', actualStart: from, actualEnd: to};}};
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'incident-policy-')); let now = origin;
  const service = new IncidentService({directory, zones: [zone], recorder, quotaBytes: 8192, automatic: false, now: () => now, ...options});
  t.after(() => {service.close(); return rm(directory, {recursive: true, force: true});});
  return {service, directory, setNow(value) {now = value;}, trigger(eventRef = 'event.one', override = {}) {return service.trigger({siteRef: zone.siteRef, zoneRef: zone.zoneRef, eventClass: 'door.open', eventRef, occurredAt: new Date(now).toISOString(), summary: 'Synthetic event', ...override});}};
}

test('withdrawal cancels pending work and late bytes but preserves retained evidence', async t => {
  let release, entered; const ready = new Promise(r => {entered = r;}); let calls = 0;
  const f = await fixture(t, {recorder: {retain(args) {if (calls++ === 0) return recorder.retain(args); entered(); return new Promise(r => {release = () => {const result = {bytes: Buffer.from(bytes), mime: 'image/png', actualStart: args.from, actualEnd: args.to}; r(result); return result.bytes;};});}}});
  const retained = f.trigger(); f.setNow(origin + 60001); await f.service.tick(); f.setNow(origin + 62000); const pending = f.trigger('event.two'); f.setNow(origin + 123000);
  const processing = f.service.tick(); await ready; f.service.configureZones([]); await processing;
  const late = release(); await new Promise(setImmediate); assert.ok(late.every(b => b === 0));
  assert.equal(f.service.get(pending.evidenceRef, ['site.one']).state, 'failed'); assert.equal(f.service.media(retained.evidenceRef, ['site.one']).bytes.length, 700);
  assert.throws(() => f.trigger('event.three'), /not_admitted/); assert.throws(() => f.service.retry(pending.evidenceRef, ['site.one']), /retry_unavailable/);
  f.service.configureZones([{...zone, revision: 2}]); assert.throws(() => f.service.retry(pending.evidenceRef, ['site.one']), /retry_unavailable/, 'new approval cannot revive old pending evidence');
});

test('site-qualified zones cannot merge events or spend another zone quota', async t => {
  const other = {...zone, siteRef: 'site.two'};
  const f = await fixture(t, {zones: [zone, other]}); const a = f.trigger('a'), b = f.trigger('b', {siteRef: 'site.two'}); assert.notEqual(a.evidenceRef, b.evidenceRef);
  f.setNow(origin + 60001); await f.service.tick(); await f.service.tick(); f.setNow(origin + 62000); const c = f.trigger('c'); f.setNow(origin + 123000); await f.service.tick();
  assert.equal(f.service.get(a.evidenceRef, ['site.one']).state, 'expired'); assert.equal(f.service.get(c.evidenceRef, ['site.one']).state, 'ready'); assert.equal(f.service.get(b.evidenceRef, ['site.two']).state, 'ready');
});

test('lowered per-zone quota immediately retires only that zone oldest evidence', async t => {
  const f = await fixture(t, {zones: [{...zone, quotaBytes: 2048}]}); const a = f.trigger(); f.setNow(origin + 60001); await f.service.tick(); f.setNow(origin + 62000); const b = f.trigger('event.two'); f.setNow(origin + 123000); await f.service.tick();
  f.service.configureZones([zone]); assert.equal(f.service.get(a.evidenceRef, ['site.one']).state, 'expired'); assert.equal(f.service.get(b.evidenceRef, ['site.one']).state, 'ready');
});

test('changed settings on restart cannot reuse a pending policy fence', async t => {
  const f = await fixture(t); const pending = f.trigger(); f.service.close();
  const changed = new IncidentService({directory: f.directory, zones: [{...zone, revision: 2}], quotaBytes: 8192, automatic: false, now: () => origin}); t.after(() => changed.close());
  assert.equal(changed.get(pending.evidenceRef, ['site.one']).state, 'failed'); assert.throws(() => changed.retry(pending.evidenceRef, ['site.one']), /retry_unavailable/);
  assert.equal('policyFence' in changed.get(pending.evidenceRef, ['site.one']), false, 'internal marker never enters the published contract');
});

test('actual durable policy updates enroll and invalidate incidents without inference or capture activation', async t => {
  const f = await fixture(t, {zones: []}), state = emptyState(); state.sites['site.one'] = {siteRef: 'site.one'}; state.sources['source.one'] = {siteRef: 'site.one', status: 'configured'};
  const store = new StateStore({state}), source = new RecordingPolicyService({store}), currentAuthority = () => ({principalRef: 'owner', siteRefs: ['site.one']});
  await source.save({input: {siteRef: 'site.one', zoneRef: 'zone.one', sourceRef: 'source.one', cameraResourceRef: 'camera.fixture', label: 'Synthetic', eventClasses: ['door.open'], quotaBytes: 1024, expectedRevision: 0}, currentAuthority});
  await f.service.followRecordingPolicies(source); assert.throws(() => f.trigger(), /not_admitted/);
  await source.setPermission({input: {siteRef: 'site.one', zoneRef: 'zone.one', permission: 'recording', allowed: true, expectedRevision: 1}, currentAuthority}); const pending = f.trigger();
  await store.transaction(state => {state.sources['source.one'].status = 'offline';}); assert.equal(f.service.get(pending.evidenceRef, ['site.one']).state, 'failed'); assert.throws(() => f.trigger('two'), /not_admitted/);
  const retained = JSON.parse(await readFile(join(f.directory, 'incidents.json'))); assert.match(retained.incidents[0].policyFence, /^[a-f0-9]{64}$/);
});

test('late policy snapshot cannot restore withdrawn enrollment and concurrent ticks retain once', async t => {
  const f = await fixture(t, {zones: []}); let listener, read, resolve;
  const policy = {...zone, recordingAllowed: true, sourceAvailable: true, revision: 1};
  const source = {async runtimeSnapshot() {return read ? new Promise(r => {resolve = r;}) : [policy];}, subscribeRuntime(fn) {listener = fn; return () => {};}};
  await f.service.followRecordingPolicies(source); f.trigger(); read = true; const ticking = f.service.tick(); listener([]); resolve([policy]); await ticking; assert.throws(() => f.trigger('two'), /not_admitted/);
  const g = await fixture(t, {zones: []}); let calls = 0; await g.service.followRecordingPolicies({async runtimeSnapshot() {calls++; return [policy];}, subscribeRuntime() {return () => {};}});
  g.trigger(); g.setNow(origin + 60001); await Promise.all([g.service.tick(), g.service.tick()]); assert.equal(g.service.list(['site.one'])[0].state, 'ready');
  const metadata = JSON.parse(await readFile(join(g.directory, 'incidents.json'))); assert.equal(metadata.incidents[0].attempts, 1);
});
