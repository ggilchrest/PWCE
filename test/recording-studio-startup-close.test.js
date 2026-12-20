import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createRecordingStudio } from '../recording-studio.mjs';
import { StateStore, emptyState } from '../src/runtime/state-store.js';

const closed = { code: 'PWCE_STUDIO_CLOSED' };

async function fixture(backend, callback) {
  const directory = await mkdtemp(join(tmpdir(), 'pwce-studio-close-'));
  const state = emptyState();
  state.sites.fixture = { siteRef: 'fixture' };
  const extension = backend === 'sqlite' ? 'sqlite' : 'json';
  const store = new StateStore({ backend, path: join(directory, 'world.' + extension), state });
  const options = {
    store, directory: join(directory, 'incidents'), quotaBytes: 1024 * 1024,
    automatic: false, service: { siteRefs: ['fixture'], siteRef: 'fixture', entityId: 'sensor.fixture' }
  };
  const studios = [];
  try {
    await store.save();
    return await callback(async connectRecorder => {
      const studio = await createRecordingStudio({ ...options, connectRecorder });
      studios.push(studio);
      return studio;
    });
  } finally {
    await Promise.allSettled(studios.map(studio => studio.close()));
    await store.close?.();
    await rm(directory, { recursive: true, force: true });
  }
}

function host(events, waitForStart) {
  return {
    async start() {
      events.push('start');
      await waitForStart?.();
    },
    async close() { events.push('close'); },
    async retain() { throw new Error('Capture unavailable in lifecycle fixtures'); },
    status() { return { enabled: false, zones: [] }; }
  };
}

async function assertCustodyReleased(prepare) {
  const reopened = await prepare();
  assert.equal(reopened.incidents.status().available, true);
  await reopened.close();
}

for (const backend of ['json', 'sqlite']) {
  test(backend + ': close before listening prevents activation and rejects startup', { timeout: 5000 }, () =>
    fixture(backend, async prepare => {
      const events = [];
      const studio = await prepare(() => host(events));
      const boot = studio.start();
      const close = studio.close();
      assert.equal(studio.close(), close);
      const [startup, shutdown] = await Promise.allSettled([boot, close]);
      assert.equal(shutdown.status, 'fulfilled');
      assert.deepEqual(events, ['close']);
      assert.equal(startup.status, 'rejected');
      assert.equal(startup.reason.code, closed.code);
      assert.equal(studio.server.listening, false);
      await assert.rejects(studio.start(), closed);
      await assertCustodyReleased(prepare);
    }));

  test(backend + ': close during host start stops listening immediately and drains safely', { timeout: 5000 }, () =>
    fixture(backend, async prepare => {
      const events = [];
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const teardown = Promise.withResolvers();
      const draining = Promise.withResolvers();
      const studio = await prepare(() => ({
        ...host(events, () => {
          entered.resolve();
          return release.promise;
        }),
        async close() {
          events.push('close');
          draining.resolve();
          await teardown.promise;
        }
      }));
      const boot = studio.start();
      try {
        await entered.promise;
        assert.equal(studio.server.listening, true);
        let finished = false;
        const close = studio.close();
        assert.equal(studio.close(), close);
        void close.then(() => { finished = true; });
        await setImmediate();
        const accepting = studio.server.listening;
        const completedEarly = finished;
        const beforeRelease = [...events];
        release.resolve();
        await draining.promise;
        await assert.rejects(prepare(), { code: 'incident_writer_active' });
        teardown.resolve();
        const [startup, shutdown] = await Promise.allSettled([boot, close]);
        assert.equal(accepting, false);
        assert.equal(completedEarly, false);
        assert.deepEqual(beforeRelease, ['start', 'close']);
        assert.equal(startup.status, 'rejected');
        assert.equal(startup.reason.code, closed.code);
        assert.equal(shutdown.status, 'fulfilled');
        assert.deepEqual(events, ['start', 'close']);
        assert.equal(studio.server.listening, false);
        await assertCustodyReleased(prepare);
      } finally { release.resolve(); teardown.resolve(); }
    }));

  test(backend + ': occupied port rejects with no host activation and releases custody', { timeout: 5000 }, () =>
    fixture(backend, async prepare => {
      const occupied = createServer();
      occupied.listen(0, '127.0.0.1');
      await once(occupied, 'listening');
      try {
        const events = [];
        const studio = await prepare(() => host(events));
        await assert.rejects(studio.start({ port: occupied.address().port }), { code: 'EADDRINUSE' });
        assert.deepEqual(events, ['close']);
        assert.equal(studio.server.listening, false);
        assert.equal(occupied.listening, true);
        await assertCustodyReleased(prepare);
      } finally { await new Promise(resolve => occupied.close(resolve)); }
    }));

  test(backend + ': a failed host teardown is reported and the incident writer is released', { timeout: 5000 }, () =>
    fixture(backend, async prepare => {
      const teardown = Promise.withResolvers();
      const entered = Promise.withResolvers();
      const failure = new Error('Synthetic host teardown failure');
      const studio = await prepare(() => ({
        ...host([]),
        async close() {
          entered.resolve();
          await teardown.promise;
          throw failure;
        }
      }));
      await studio.start();
      const close = studio.close();
      const rejected = assert.rejects(close, error => error instanceof AggregateError && error.errors.includes(failure));
      try {
        await entered.promise;
        assert.equal(studio.close(), close);
        await assert.rejects(prepare(), { code: 'incident_writer_active' });
      } finally { teardown.resolve(); }
      await rejected;
      assert.equal(studio.server.listening, false);
      await assertCustodyReleased(prepare);
    }));

  test(backend + ': ordinary start and repeated shutdown keep a single host lifetime', { timeout: 5000 }, () =>
    fixture(backend, async prepare => {
      const events = [];
      const studio = await prepare(() => host(events));
      const address = await studio.start();
      assert.equal(address.address, '127.0.0.1');
      assert.deepEqual(await studio.start(), address);
      assert.deepEqual(events, ['start']);
      const close = studio.close();
      assert.equal(studio.close(), close);
      await close;
      assert.equal(studio.server.listening, false);
      assert.deepEqual(events, ['start', 'close']);
      await assert.rejects(studio.start(), /closed/);
      await assertCustodyReleased(prepare);
    }));
}
