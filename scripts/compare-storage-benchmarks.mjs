import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {catalog, round, validateDimensions} from './lib/storage-benchmark.mjs';

const [beforePath = 'evidence/storage-scaling/before.json', afterPath = 'evidence/storage-scaling/after.json'] = process.argv.slice(2);
const before = JSON.parse(await readFile(beforePath, 'utf8'));
const after = JSON.parse(await readFile(afterPath, 'utf8'));
const version2 = before.format === 'pwce-sqlite-storage-benchmark.v2';
assert.ok(version2 || before.format === 'pwce-storage-benchmark.v1', 'unknown storage report');
for (const key of ['format', 'node', 'platform', 'arch', 'durability', 'dimensions', 'backend', 'syntheticStateSha256ByHistory']) {
  assert.deepEqual(after[key], before[key], 'incomparable ' + key);
}
for (const key of ['node', 'platform', 'arch', 'durability']) {
  assert.ok(typeof before[key] === 'string' && before[key].trim(), 'missing ' + key);
}

const {histories, concurrencies, samples, subscribers} = before.dimensions;
validateDimensions(before.dimensions);
const workloads = version2 ? before.dimensions.workloads : catalog;
const backend = version2 ? before.backend : 'json';
assert.ok(['sqlite', 'json'].includes(backend) && (version2 || !before.backend || before.backend === 'json'), 'unknown backend');
for (const axis of [histories, concurrencies, workloads]) {
  assert.ok(Array.isArray(axis) && axis.length && new Set(axis).size === axis.length, 'empty or duplicate dimension');
}
assert.ok(workloads.every(name => catalog.includes(name)), 'unknown workload');
if (version2) {
  const states = before.syntheticStateSha256ByHistory;
  assert.ok(states && Object.keys(states).length === histories.length &&
    histories.every(size => typeof states[size] === 'string' && /^[0-9a-f]{64}$/.test(states[size])), 'incomplete initial state inventory');
}

const counters = ['transactionCount', 'bytesWritten', 'writeCalls', 'subscriberDeliveries'];
const metrics = ['p50Ms', 'p95Ms', 'cpuUserMs', 'cpuSystemMs'];
if (version2) metrics.push('coldWarmupMs', 'maxMs');

// A count alone can't detect the same missing cell on both sides. Check
// membership and uniqueness independently before pairing by identity.
function index(report) {
  assert.ok(typeof report.revision === 'string' && report.revision.trim(), 'missing revision');
  assert.ok(Array.isArray(report.rows) &&
    report.rows.length === histories.length * concurrencies.length * workloads.length, 'incomplete workload matrix');
  const table = new Map();
  for (const row of report.rows) {
    assert.ok(histories.includes(row.history) && concurrencies.includes(row.concurrency) &&
      workloads.includes(row.workload), 'undeclared workload');
    const id = [row.history, row.concurrency, row.workload].join('/');
    assert.ok(!table.has(id), 'duplicate workload ' + id);
    assert.equal(row.samples, samples, 'unexpected sample count for ' + id);
    assert.equal(row.subscribers, row.workload === 'subscribers' ? subscribers : 0, 'unexpected subscribers for ' + id);
    for (const key of metrics) assert.ok(Number.isFinite(row[key]) && row[key] >= 0, 'invalid ' + key + ' for ' + id);
    for (const key of [...counters, 'rssPeakBytes', 'peakQueueDepth']) {
      assert.ok(Number.isSafeInteger(row[key]) && row[key] >= 0, 'invalid ' + key + ' for ' + id);
    }
    assert.ok(row.p50Ms <= row.p95Ms && (!version2 || row.p95Ms <= row.maxMs), 'invalid timings for ' + id);
    if (version2) {
      assert.equal(row.rejected, 0, 'rejected requests for ' + id);
      assert.ok(Number.isSafeInteger(row.eventLoopDelaySamples) && row.eventLoopDelaySamples >= 0, 'invalid timer count for ' + id);
      if (row.eventLoopDelaySamples === 0) assert.equal(row.eventLoopDelayMaxMs, null, 'unmeasured lag for ' + id);
      else assert.ok(Number.isFinite(row.eventLoopDelayMaxMs) && row.eventLoopDelayMaxMs >= 0, 'invalid lag for ' + id);
    }
    table.set(id, row);
  }
  return table;
}

const reference = index(before);
const candidate = index(after);
const rows = Array.from(reference, ([id, previous]) => {
  const current = candidate.get(id);
  for (const key of counters) assert.equal(current[key], previous[key], 'different ' + key + ' for ' + id);
  return {
    history: previous.history, concurrency: previous.concurrency, workload: previous.workload,
    beforeP50Ms: previous.p50Ms, afterP50Ms: current.p50Ms,
    beforeP95Ms: previous.p95Ms, afterP95Ms: current.p95Ms,
    p95RatioBeforeOverAfter: current.p95Ms > 0 ? round(previous.p95Ms / current.p95Ms) : null,
    beforeCpuMs: round(previous.cpuUserMs + previous.cpuSystemMs),
    afterCpuMs: round(current.cpuUserMs + current.cpuSystemMs),
    bytesWritten: current.bytesWritten, transactionCount: current.transactionCount,
    beforeRssPeakBytes: previous.rssPeakBytes, afterRssPeakBytes: current.rssPeakBytes,
    beforePeakQueueDepth: previous.peakQueueDepth, afterPeakQueueDepth: current.peakQueueDepth,
    ...(version2 ? {
      beforeColdWarmupMs: previous.coldWarmupMs, afterColdWarmupMs: current.coldWarmupMs,
      beforeMaxMs: previous.maxMs, afterMaxMs: current.maxMs,
      beforeEventLoopDelaySamples: previous.eventLoopDelaySamples, afterEventLoopDelaySamples: current.eventLoopDelaySamples,
      beforeEventLoopDelayMaxMs: previous.eventLoopDelayMaxMs, afterEventLoopDelayMaxMs: current.eventLoopDelayMaxMs
    } : {})
  };
});

process.stdout.write(JSON.stringify({
  format: 'pwce-storage-comparison.v1', beforeRevision: before.revision, afterRevision: after.revision,
  dimensions: before.dimensions, backend, durability: before.durability,
  syntheticStateSha256ByHistory: before.syntheticStateSha256ByHistory,
  limitations: [
    'This comparison covers one run per revision and ' + samples + ' samples per workload.',
    'Runtime load, garbage collection and the filesystem can change the timings. A rounded zero has no ratio.',
    'Measure recovery separately. These results alone cannot establish a production service level.'
  ],
  rows
}, null, 2) + '\n');
