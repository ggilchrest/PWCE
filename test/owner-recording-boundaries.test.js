import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { createRecordingStudio } from '../recording-studio.mjs';
import { selectIncidentFrames } from '../incident-frame-selection.mjs';
import { StateStore, emptyState } from '../src/runtime/state-store.js';

async function custody(t) {
  const directory = await mkdtemp(join(tmpdir(), 'pwce-owner-recording-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = emptyState();
  state.sites.fixture = { siteRef: 'fixture' };
  const store = new StateStore({ backend: 'json', path: join(directory, 'world.json'), state });
  await store.save();
  const incidents = join(directory, 'incidents');
  await mkdir(incidents);
  return {
    directory, store,
    options: {
      store, directory: incidents, quotaBytes: 1024 * 1024, automatic: false,
      service: { siteRefs: ['fixture'], siteRef: 'fixture', entityId: 'sensor.fixture' }
    }
  };
}

test('owner Studio prepares without binding and shuts down an injected host on bind failure', async t => {
  const { options } = await custody(t);
  let started = 0;
  let stopped = 0;
  const occupied = createServer();
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const studio = await createRecordingStudio({
    ...options,
    connectRecorder(policies) {
      assert.equal(policies.store, options.store);
      return {
        async start() { started++; },
        async retain() { throw new Error('No fixture capture'); },
        status() { return { enabled: false, zones: [] }; },
        async close() { stopped++; }
      };
    }
  });
  t.after(() => studio.close());
  assert.equal(studio.server.listening, false);
  assert.equal(started, 0);
  await assert.rejects(studio.start({ port: occupied.address().port }), { code: 'EADDRINUSE' });
  assert.equal(stopped, 1);
  assert.equal(started, 0, 'bind failure must precede capture startup');
  await assert.rejects(studio.start(), /closed/);
});

test('quarantined PWCE custody refuses the connector and listener before any capture', async t => {
  const { directory, options } = await custody(t);
  await writeFile(join(directory, 'restore-quarantine.json'), '{}');
  let calls = 0;
  await assert.rejects(createRecordingStudio({
    ...options,
    connectRecorder() { calls++; }
  }), /quarantin/i);
  assert.equal(calls, 0);
});

test('frame selection refuses invalid windows and keeps sparse evidence partial', () => {
  const frames = [1000, 1100, 3000, 3100, 3200].map(capturedAt => ({ capturedAt, bytes: Buffer.alloc(8) }));
  const options = { frames, start: 1000, end: 3500, now: 4000, bufferSeconds: 4,
    preRollSeconds: 0, maximumBytes: 8, maximumFrameGapMs: 250 };
  assert.deepEqual(selectIncidentFrames(options).map(f => f.capturedAt), [1000]);
  assert.deepEqual(selectIncidentFrames({ ...options, clip: true }).map(f => f.capturedAt), [1000, 1100]);
  assert.deepEqual(selectIncidentFrames({ ...options, maximumBytes: 4 }), []);
  assert.deepEqual(selectIncidentFrames({ ...options, bufferSeconds: 1, clip: true }).map(f => f.capturedAt), [3000, 3100, 3200]);
  assert.throws(() => selectIncidentFrames({ ...options, end: 5000 }), { code: 'RECORDER_WINDOW_INVALID' });
});
