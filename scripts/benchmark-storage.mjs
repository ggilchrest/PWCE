// Disposable synthetic workloads only. Run from either revision with identical
// arguments. JSON durability is the existing write + rename contract (no fsync).
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import { catalog, common, round, sourceAt, dimensions, validateDimensions, workloadSource, seedState, trackTransactions, trackSubscribers, setupGateway, workloadExecutor, sampleMemory, measureRequests, summarizeRequests } from './lib/storage-benchmark.mjs';

let writeBytes = 0, writeCalls = 0;
const originalWrite = fs.writeFile;
fs.writeFile = async function(path, data, ...rest) {
  await originalWrite.call(this, path, data, ...rest);
  writeBytes += typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
  writeCalls++;
};
syncBuiltinESMExports();

const source = sourceAt(new URL('../', import.meta.url));
const { StateStore, emptyState } = await import(source('src/runtime/state-store.js'));
const domain = await workloadSource(source);
const args = dimensions();
const { histories, concurrencies, samples, subscribers } = args;
validateDimensions(args);
const now = () => new Date('2026-01-02T00:00:00.000Z');

async function seed(count) {
  return seedState(new StateStore({ state: emptyState(), backend: 'json' }), count, now, domain);
}

const directory = await fs.mkdtemp(join(tmpdir(), 'pwce-storage-benchmark-'));
const rows = [];
try {
  for (const history of histories) {
    const initial = await seed(history);
    for (const concurrency of concurrencies) {
      for (const workload of catalog) {
        const path = join(directory, `${history}-${concurrency}-${workload}.json`);
        const store = new StateStore({ path, state: initial, backend: 'json' });
        await store.save();
        const tracker = trackTransactions(store, workload === 'gatewayIngest');
        const { drain } = tracker;
        const subscriberCounter = trackSubscribers(workload, subscribers, callback => store.subscribe(callback));
        const { gateway, authority } = await setupGateway(workload, store, domain.GatewayService, now, drain);
        const execute = workloadExecutor({ workload, store, gateway, authority, history, now, source: domain, tracker, audit: mutator => store.transaction(mutator) });
        // Warm all paths and reset counters; warmup records use separate keys.
        await execute(-1); await drain();
        global.gc?.();
        const memory = sampleMemory();
        const loopDelay = monitorEventLoopDelay({ resolution: 10 }); loopDelay.enable();
        const writesStart = writeBytes, callsStart = writeCalls;
        tracker.reset(); subscriberCounter.reset();
        const measured = await measureRequests(samples, concurrency, execute, drain, () => {
          if (workload === 'gatewayIngest' && (tracker.transactionCount !== samples * 2 || tracker.committedEvents !== samples + 1)) throw new Error('gateway event persistence did not fully drain');
        });
        memory.stop(); loopDelay.disable();
        const memoryStats = memory.summary();
        rows.push({ history, concurrency, workload, samples, subscribers: workload === 'subscribers' ? subscribers : 0, ...summarizeRequests(measured, samples), ...memoryStats, peakQueueDepth: tracker.peakQueueDepth, transactionCount: tracker.transactionCount, bytesWritten: writeBytes - writesStart, writeCalls: writeCalls - callsStart, subscriberDeliveries: subscriberCounter.delivered, eventLoopDelayMaxMs: round(loopDelay.max / 1e6) });
        subscriberCounter.close(); tracker.removeCounter?.(); gateway?.close();
        process.stderr.write(`${history} ${concurrency} ${workload}: ${rows.at(-1).p95Ms}ms p95\n`);
      }
    }
  }
  process.stdout.write(JSON.stringify({ format: 'pwce-storage-benchmark.v1', revision: process.env.PWCE_BENCH_REVISION ?? 'working-tree', node: process.version, platform: process.platform, arch: process.arch, durability: 'existing JSON writeFile+rename; no fsync; identical before and after', dimensions: { histories, concurrencies, samples, subscribers }, notes: ['JSON gateway ingestion counts newly appended events through an independent commit listener. Benchmark both revisions with the same harness.', 'Queue depth counts pending plus running store transactions.', 'Bytes count completed writeFile payloads, not physical device writes or filesystem metadata.', 'RSS/heap are sampled and process-wide; synchronous peaks may be missed.', 'Concurrent request latency includes waiting for the single writer.', 'Pagination workload includes first and second page.', 'Gateway ingest includes draining asynchronous event persistence.', 'Synthetic fixtures only; no network targets or production data.'], rows }, null, 2) + '\n');
} finally {
  fs.writeFile = originalWrite; syncBuiltinESMExports();
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
