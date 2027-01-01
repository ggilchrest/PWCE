// Disposable synthetic workloads only. Run from either revision with identical
// arguments. JSON gets file/directory fsync; SQLite uses WAL synchronous=FULL.
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { startEventLoopProbe } from './lib/event-loop-probe.mjs';
import { createHash } from 'node:crypto';

import { catalog, common, round, sourceAt, dimensions, validateDimensions, workloadSource, seedState, trackTransactions, trackSubscribers, setupGateway, workloadExecutor, sampleMemory, measureRequests, summarizeRequests } from './lib/storage-benchmark.mjs';

let writeBytes = 0, writeCalls = 0;
const originalWrite = fs.writeFile, originalRename = fs.rename;
fs.writeFile = async function(path, data, ...rest) {
  await originalWrite.call(this, path, data, ...rest);
  const file = await fs.open(path, 'r'); try { await file.sync(); } finally { await file.close(); }
  writeBytes += typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
  writeCalls++;
};
fs.rename = async function(from,to) { await originalRename(from,to); const directory = await fs.open(new URL('.', pathToFileURL(String(to))), 'r'); try { await directory.sync(); } finally { await directory.close(); } };
syncBuiltinESMExports();

const source = sourceAt(new URL('../', import.meta.url));
const { StateStore: JSONStateStore, emptyState } = await import(source('src/runtime/state-store.js'));
const backend = process.env.PWCE_BENCH_BACKEND ?? 'json';
if (!['json','sqlite'].includes(backend)) throw new Error('invalid benchmark backend');
const Store = backend === 'sqlite' ? (await import(source('src/runtime/sqlite-state-store.js'))).SQLiteStateStore : JSONStateStore;
const domain = await workloadSource(source);
const args = dimensions();
const { histories, concurrencies, samples, subscribers } = args;
const workloads = (process.env.PWCE_BENCH_WORKLOADS ?? catalog.join(',')).split(',');
if (!workloads.length || workloads.some(name => !catalog.includes(name))) throw new Error('invalid benchmark workloads');
validateDimensions(args);
const now = () => new Date('2026-01-04T00:00:00.000Z');

async function seed(count) {
  const store = new Store({ state: emptyState(), backend: 'json' });
  const state = await seedState(store, count, now, domain, { correlationId: '00000000-0000-4000-8000-000000000000' });
  await store.close?.();
  return state;
}

const directory = await fs.mkdtemp(join(tmpdir(), 'pwce-storage-benchmark-'));
const rows = [];
const syntheticStateSha256ByHistory = {};
try {
  for (const history of histories) {
    const initial = await seed(history);
    syntheticStateSha256ByHistory[history] = createHash('sha256').update(JSON.stringify(initial)).digest('hex');
    for (const concurrency of concurrencies) {
      for (const workload of workloads) {
        const path = join(directory, `${history}-${concurrency}-${workload}.json`);
        const store = new Store({ path, state: initial, backend: 'json', checkpointPages: 0 });
        await store.save();
        const tracker = trackTransactions(store, workload === 'gatewayIngest');
        const { drain } = tracker;
        const subscriberCounter = trackSubscribers(workload, subscribers, callback => (store.subscribeCommits ? store.subscribeCommits.bind(store) : store.subscribe.bind(store))(callback));
        const { gateway, authority } = await setupGateway(workload, store, domain.GatewayService, now, drain);
        const execute = workloadExecutor({ workload, store, gateway, authority, history, now, source: domain, tracker, audit: mutator => store.transaction(mutator, { returnState: false }) });
        // Warm all paths and reset counters; warmup records use separate keys.
        const coldAt = performance.now(); await execute(-1); await drain();
        const coldWarmupMs = performance.now() - coldAt;
        store.checkpoint?.();
        global.gc?.();
        const initialBytes=(await fs.stat(path)).size;
        const memory = sampleMemory();
        const loopProbe = startEventLoopProbe();
        const writesStart = writeBytes, callsStart = writeCalls, metricsStart = store.metrics?.();
        tracker.reset(); subscriberCounter.reset();
        const measured = await measureRequests(samples, concurrency, execute, drain, () => {
          if (workload === 'gatewayIngest' && (tracker.transactionCount !== samples * (store.appendEvent ? 1 : 2) || tracker.committedEvents !== samples + 1)) throw new Error('gateway event persistence did not fully drain');
        });
        const loopDelay = await loopProbe.finish();
        memory.stop();
        const memoryStats = memory.summary();
        rows.push({ history, concurrency, workload, samples, subscribers: workload === 'subscribers' ? subscribers : 0, coldWarmupMs: round(coldWarmupMs), ...summarizeRequests(measured, samples), ...memoryStats, peakQueueDepth: tracker.peakQueueDepth, transactionCount: tracker.transactionCount, bytesWritten: metricsStart ? store.metrics().logicalBytesWritten - metricsStart.logicalBytesWritten : writeBytes - writesStart, walAppendBytes: metricsStart ? store.metrics().walAppendBytes - metricsStart.walAppendBytes : null, rowsRead: metricsStart ? store.metrics().rowsRead - metricsStart.rowsRead : null, rowsWritten: metricsStart ? store.metrics().rowsWritten - metricsStart.rowsWritten : null, writeCalls: metricsStart ? store.metrics().commits - metricsStart.commits : writeCalls - callsStart, subscriberDeliveries: subscriberCounter.delivered, eventLoopDelaySamples: loopDelay.samples, eventLoopDelayMaxMs: loopDelay.maxMs === null ? null : round(loopDelay.maxMs) });
        const warm=rows.at(-1);
        warm.maxMs=round(measured.latencies.at(-1));
        warm.rejected=0;
        warm.initialBytes=initialBytes;
        warm.finalBytes=(await fs.stat(path)).size;
        warm.finalWalBytes=backend==='sqlite'?(await fs.stat(path+'-wal')).size:0;
        if (workload === 'gatewayCurrent') {
          await store.transaction(state => { state.sources[common.sourceRef].name = 'synthetic-source-change'; }, { returnState: false }); await drain();
          const changedAt = performance.now(); await execute(-2); await drain();
          rows.at(-1).sourceChangeReadProbeMs = round(performance.now() - changedAt);
        }
        subscriberCounter.close(); tracker.removeCounter?.(); gateway?.close();
        await store.close?.();
        for (const suffix of ['', '-wal', '-shm']) await fs.rm(path + suffix, { force: true });
        process.stderr.write(`${history} ${concurrency} ${workload}: ${rows.at(-1).p95Ms}ms p95\n`);
      }
    }
  }
  process.stdout.write(JSON.stringify({ format: 'pwce-sqlite-storage-benchmark.v2', backend, revision: process.env.PWCE_BENCH_REVISION ?? 'working-tree', node: process.version, platform: process.platform, arch: process.arch, durability: 'durable commit: JSON file fsync + rename + directory fsync; SQLite WAL synchronous=FULL', dimensions: { histories, concurrencies, samples, subscribers, workloads }, syntheticStateSha256ByHistory, notes: ['JSON gateway ingestion counts newly appended events through an independent commit listener. Benchmark both revisions with the same harness.', 'Queue depth counts pending plus running store transactions.', 'bytesWritten is serialized JSON payload: whole documents for JSON, changed rows plus metadata and fingerprint projections for SQLite; it excludes physical device amplification.', 'walAppendBytes measures appended WAL bytes with auto-checkpoint disabled and WAL truncated after warmup. Deferred checkpoint/close cost is outside request latency.', 'writeCalls counts JSON file writes or SQLite commits respectively.', 'coldWarmupMs is one first request before the measured distribution. sourceChangeReadProbeMs is one sequential audited current read after a source metadata edit, outside the measured cell.', 'Gateway ingest adds one compact SQLite measurement observer to count committed events; no full-state observer is added.', 'RSS/heap are sampled and process-wide; synchronous peaks may be missed.', 'Event-loop delay is 1ms heartbeat lateness above its expected deadline, armed before work and flushed after the timed request window. Explicit sample count; null means no samples. Tail flushing is excluded from request latency and CPU.', 'Concurrent request latency includes waiting for the single writer.', 'Pagination workload includes first and second page.', 'Gateway ingest includes draining asynchronous event persistence.', 'Synthetic fixtures only; no network targets or production data.'], rows }, null, 2) + '\n');
} finally {
  fs.writeFile = originalWrite; fs.rename = originalRename; syncBuiltinESMExports();
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
