import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const [beforePath = 'evidence/sqlite-storage/before.json', afterPath = 'evidence/sqlite-storage/after.json'] = process.argv.slice(2);
const before = JSON.parse(await readFile(beforePath, 'utf8')), after = JSON.parse(await readFile(afterPath, 'utf8'));
assert.equal(before.backend,'json'); assert.equal(after.backend,'sqlite');
for (const key of ['format','node','platform','arch','durability','dimensions','syntheticStateSha256ByHistory']) assert.deepEqual(after[key],before[key],`incomparable ${key}`);
assert.equal(before.rows.length,after.rows.length);
const round = n => Math.round(n*1000)/1000;
const rows = before.rows.map(b => {
  const a = after.rows.find(row => row.history===b.history && row.concurrency===b.concurrency && row.workload===b.workload);
  assert.ok(a,'missing workload');
  if (before.format === 'pwce-sqlite-storage-benchmark.v2') for (const row of [b, a]) { assert.ok(row.eventLoopDelaySamples > 0, 'event-loop probe had no samples'); assert.ok(Number.isFinite(row.eventLoopDelayMaxMs)); }
  for (const key of ['samples','subscribers','subscriberDeliveries']) assert.equal(a[key],b[key],`different ${key}`);
  assert.equal(b.writeCalls,b.transactionCount); assert.equal(a.writeCalls,a.transactionCount);
  if (b.workload==='gatewayIngest') { assert.equal(b.transactionCount,b.samples*2); assert.equal(a.transactionCount,a.samples); }
  return {
    history:b.history,concurrency:b.concurrency,workload:b.workload,
    beforeP50Ms:b.p50Ms,afterP50Ms:a.p50Ms,beforeP95Ms:b.p95Ms,afterP95Ms:a.p95Ms,beforeP99Ms:b.p99Ms,afterP99Ms:a.p99Ms,
    observedP95Ratio:round(b.p95Ms/a.p95Ms),
    beforeCpuMs:round(b.cpuUserMs+b.cpuSystemMs),afterCpuMs:round(a.cpuUserMs+a.cpuSystemMs),
    beforePayloadBytes:b.bytesWritten,afterPayloadBytes:a.bytesWritten,afterWalAppendBytes:a.walAppendBytes,
    beforeTransactions:b.transactionCount,afterTransactions:a.transactionCount,
    beforeQueuePeak:b.peakQueueDepth,afterQueuePeak:a.peakQueueDepth,
    beforeEventLoopDelaySamples:b.eventLoopDelaySamples??null,afterEventLoopDelaySamples:a.eventLoopDelaySamples??null,
    beforeEventLoopDelayMaxMs:b.eventLoopDelaySamples?b.eventLoopDelayMaxMs:null,afterEventLoopDelayMaxMs:a.eventLoopDelaySamples?a.eventLoopDelayMaxMs:null,
    beforeRssPeakBytes:b.rssPeakBytes,afterRssPeakBytes:a.rssPeakBytes,
    beforeColdWarmupMs:b.coldWarmupMs,afterColdWarmupMs:a.coldWarmupMs,
    ...(b.sourceChangeReadProbeMs===undefined?{}:{beforeSourceChangeReadProbeMs:b.sourceChangeReadProbeMs,afterSourceChangeReadProbeMs:a.sourceChangeReadProbeMs})
  };
});
process.stdout.write(JSON.stringify({
  format:'pwce-sqlite-storage-comparison.v1',beforeRevision:before.revision,afterRevision:after.revision,
  dimensions:before.dimensions,syntheticStateSha256ByHistory:before.syntheticStateSha256ByHistory,
  limitations:[
    'One exploratory local run per revision, 24 samples per cell; ratios are observations, not a statistical production acceptance.',
    'Both sides acknowledge durable commits: JSON fsync+rename+directory fsync versus SQLite WAL FULL.',
    'Payload bytes are actual JSON document write payloads versus serialized changed SQLite rows/metadata/fingerprint projections. Appended WAL bytes are separate. Physical device amplification and deferred checkpoint work are excluded.',
    'First-request and source-change probes are single sequential requests outside the warm latency distribution.',
    'RSS is sampled and process-wide; it can retain earlier allocations and miss synchronous peaks.',
    'v2 event-loop measurements use a 1ms heartbeat flushed outside the timed request window; v1 unsampled values are reported as null, not zero.'
  ],rows
},null,2)+'\n');
