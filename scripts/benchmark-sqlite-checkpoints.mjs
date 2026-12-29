// Disposable synthetic WAL/backup interference experiment. Never opens an
// existing runtime path; all files are created below a fresh temporary folder.
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import {sourceAt} from './lib/storage-benchmark.mjs';
const source=sourceAt(new URL('../',import.meta.url));
const {SQLiteStateStore}=await import(source('src/runtime/sqlite-state-store.js'));
const {StateStore,emptyState}=await import(source('src/runtime/state-store.js'));
const {ingestObservation}=await import(source('src/domain/observation-service.js'));
const {registerSite,registerSource}=await import(source('src/domain/identity.js'));
const {integrityValue}=await import(source('src/contract-foundation/contract-foundation.js'));
const {createStateBackup}=await import(source('src/runtime/recovery.js'));
import { startEventLoopProbe } from './lib/event-loop-probe.mjs';
const epoch = () => performance.timeOrigin + performance.now();
const round = x => Math.round(x * 1000) / 1000;
const common = { siteRef: 'home.synthetic', sourceRef: 'source.synthetic', externalEntityId: 'sensor.synthetic', property: 'temperature' };
const origin = Date.parse('2026-01-01T00:00:00Z'), now = () => new Date('2026-01-04T00:00:00Z');

if (process.argv[2] === '--backup-reader') {
  const store = new SQLiteStateStore({ path: process.argv[3], readOnly: true });
  process.send({ phase: 'ready' });
  await new Promise(resolve => process.once('message', resolve));
  const start = epoch(), cpu = process.cpuUsage();
  try {
    await createStateBackup(store, process.argv[4], { now });
    const used = process.cpuUsage(cpu);
    process.send({ phase: 'done', startedAtMs: start, endedAtMs: epoch(), cpuMs: (used.user + used.system) / 1000, rssBytes: process.memoryUsage().rss });
  } finally { await store.close(); process.disconnect(); }
} else {
  const history = Number(process.env.PWCE_BENCH_HISTORY ?? 10000), samples = Number(process.env.PWCE_BENCH_SAMPLES ?? 256), concurrency = Number(process.env.PWCE_BENCH_CONCURRENCY ?? 8);
  if (![history, samples, concurrency].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('invalid dimensions');
  const memory = new StateStore({ backend: 'json', state: emptyState() });
  await memory.transaction(state => { registerSite(state, { siteRef: common.siteRef }); registerSource(state, { siteRef: common.siteRef, sourceRef: common.sourceRef }); });
  await ingestObservation(memory, { ...common, value: 0, eventTime: new Date(origin).toISOString(), idempotencyKey: 'seed', correlationId:'00000000-0000-4000-8000-000000000000' }, { now });
  const initial = await memory.load(), template = initial.observations[0]; initial.observations = []; initial.idempotencyKeys = {}; initial.audit = [];
  for (let i = 0; i < history; i++) {
    const observation = structuredClone(template); observation.recordId = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    observation.eventTime = new Date(origin + i * 1000).toISOString(); observation.payload.value = i % 30; observation.integrity.value = integrityValue(observation);
    initial.observations.push(observation); initial.idempotencyKeys[`seed-${i}`] = observation.recordId;
    initial.audit.push({ type: 'observation.accepted', recordId: observation.recordId, siteRef: common.siteRef, recordedAt: now().toISOString() });
    Object.assign(initial.projections[`${common.siteRef}::${common.externalEntityId}::${common.property}`], { observationRef: observation.recordId, value: observation.payload.value, eventTime: observation.eventTime });
  }
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const directory = await mkdtemp(join(tmpdir(), 'pwce-sqlite-checkpoints-')), rows = [];
  try {
    for (const profile of ['deferred', 'automatic', 'pinned-reader', 'backup-cli-equivalent']) {
      const path = join(directory, profile + '.sqlite'), checkpointPages = profile === 'deferred' ? 0 : 1000;
      let measuring = false, lastSalt, walGenerationResets = 0, walPeakBytes = 0;
      const store = new SQLiteStateStore({ path, state: initial, checkpointPages, afterCommit() {
        if (!measuring) return;
        const wal = path + '-wal', size = statSync(wal).size; walPeakBytes = Math.max(walPeakBytes, size);
        if (size >= 32) { const fd = openSync(wal, 'r'), header = Buffer.alloc(8); try { readSync(fd, header, 0, 8, 16); } finally { closeSync(fd); }
          const salt = header.toString('hex'); if (lastSalt !== undefined && salt !== lastSalt) walGenerationResets++; lastSalt = salt;
        }
      } });
      let reader, child, childDone, childReady, childExited;
      try {
        store.checkpoint();
        const initialBytes=(await stat(path)).size;
        if (profile === 'pinned-reader') { reader = new DatabaseSync(path, { readOnly: true }); reader.exec('BEGIN'); reader.prepare('SELECT COUNT(*) FROM observations').get(); }
        if (profile === 'backup-cli-equivalent') {
          child = fork(new URL(import.meta.url), ['--backup-reader', path, join(directory, 'snapshot.json')], { silent: true, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
          let stderr = ''; child.stderr.on('data', bytes => { stderr += bytes; });
          childExited = new Promise(resolve => child.once('exit', resolve));
          const message = phase => new Promise((resolve, reject) => { const receive = value => { if (value.phase === phase) { child.off('message', receive); resolve(value); } }; child.on('message', receive); child.once('error', reject); child.once('exit', code => { if (code !== 0) reject(Error(stderr || `backup child exit ${code}`)); }); });
          childReady = message('ready'); childDone = message('done'); await childReady;
        }
        let next = 0; const latencies = [], probe = startEventLoopProbe(), cpuStart = process.cpuUsage(), startedAtMs = epoch(); measuring = true;
        child?.send({ phase: 'start' });
        await Promise.all(Array.from({ length: concurrency }, async () => { while (next < samples) {
          const index = next++, at = performance.now();
          await ingestObservation(store, { ...common, value: index % 30, eventTime: new Date(origin + (history + index) * 1000).toISOString(), idempotencyKey: `measured-${index}` }, { now });
          latencies.push(performance.now() - at);
        } }));
        const endedAtMs = epoch(), used = process.cpuUsage(cpuStart); measuring = false;
        const loop = await probe.finish(), walEndBytes = (await stat(path + '-wal')).size;
        const diagnostic = new DatabaseSync(path);
        const checkpointAt = performance.now(), passiveCheckpoint = diagnostic.prepare('PRAGMA wal_checkpoint(PASSIVE)').get(), passiveCheckpointMs = performance.now() - checkpointAt; diagnostic.close();
        let truncateBlocked = false;
        if (reader) { try { store.checkpoint(); } catch (error) { assert.equal(error.code, 'state_checkpoint_busy'); truncateBlocked = true; } reader.exec('ROLLBACK'); reader.close(); reader = undefined; }
        let backup;
        if (child) { backup = await childDone; assert.equal(await childExited, 0); backup.overlapMs = Math.max(0, Math.min(endedAtMs, backup.endedAtMs) - Math.max(startedAtMs, backup.startedAtMs)); }
        const truncateAt = performance.now(); store.checkpoint(); const truncateMs = performance.now() - truncateAt;
        latencies.sort((a, b) => a - b); const pct = p => round(latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * p) - 1)]);
        rows.push({ profile, checkpointPages, samples, concurrency, initialBytes,finalBytes:(await stat(path)).size,
          rejected:0,throughputPerSecond:round(samples*1000/(endedAtMs-startedAtMs)), p50Ms: pct(.5), p95Ms: pct(.95), p99Ms: pct(.99), maxMs: pct(1), elapsedMs: round(endedAtMs - startedAtMs), cpuMs: round((used.user + used.system) / 1000), rssBytes: process.memoryUsage().rss, writerQueuePeak: store.metrics().peakQueueDepth, loopDelaySamples: loop.samples, loopDelayMaxMs: loop.maxMs === null ? null : round(loop.maxMs), walPeakBytes, walEndBytes, walGenerationResets, passiveCheckpoint, passiveCheckpointMs: round(passiveCheckpointMs), truncateBlocked, truncateAfterReleaseMs: round(truncateMs), walAfterTruncateBytes: (await stat(path + '-wal')).size, backup });
        if (profile === 'automatic') assert.ok(walGenerationResets > 0, 'increase sample count to exercise automatic checkpoint');
        if (profile === 'pinned-reader') { assert.equal(truncateBlocked, true); assert.ok(passiveCheckpoint.log > passiveCheckpoint.checkpointed); }
      } finally { reader?.close(); if (child && child.exitCode === null) { child.kill(); await childExited; } await store.close(); }
      for (const suffix of ['', '-wal', '-shm']) await rm(path + suffix, { force: true });
      process.stderr.write(profile + ': ' + rows.at(-1).p95Ms + 'ms p95\n');
    }
    console.log(JSON.stringify({ format: 'pwce-sqlite-checkpoint-benchmark.v1', revision: process.env.PWCE_BENCH_REVISION ?? 'working-tree', node: process.version, platform: process.platform, history, syntheticStateSha256: createHash('sha256').update(JSON.stringify(initial)).digest('hex'), rows, notes: ['All profiles use WAL with FULL synchronization, the listed concurrency and identical synthetic initial state. No operational path or live target is used.', 'The 8-byte WAL salt diagnostic runs inside afterCommit for every measured commit in every profile; its overhead is included.', 'Default automatic checkpoint is 1000 pages. Salt changes count WAL reuse generations after automatic checkpoint; WAL peak is file footprint, not cumulative bytes written.', 'Pinned reader is a deliberately prolonged SQL snapshot, bounding checkpoint interference from a slow external backup; actual backup reader uses the same read-only createStateBackup path as the CLI in a separate process.', 'CPU is parent writer only; background backup CPU/RSS are reported separately. Backup overlap is computed from same-host monotonic epoch timestamps.', 'PASSIVE diagnostic checkpoint and final TRUNCATE costs are measured separately after the request distribution. Pinned snapshot is released before final truncate.', 'Event-loop probe flush is outside the timed window. Results are exploratory, one local run, not production capacity or physical write amplification.'] }, null, 2));
  } finally { await rm(directory, { recursive: true, force: true }); }
}
