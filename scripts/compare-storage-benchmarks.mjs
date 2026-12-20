import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const [beforePath = 'evidence/storage-scaling/before.json', afterPath = 'evidence/storage-scaling/after.json'] = process.argv.slice(2);
const before = JSON.parse(await readFile(beforePath, 'utf8'));
const after = JSON.parse(await readFile(afterPath, 'utf8'));
for (const key of ['format', 'node', 'platform', 'arch', 'durability', 'dimensions']) assert.deepEqual(after[key], before[key], `incomparable ${key}`);
assert.equal(after.rows.length, before.rows.length, 'different number of workloads');
const round = n => Math.round(n * 1000) / 1000;
const rows = before.rows.map(previous => {
  const current = after.rows.find(row => row.history === previous.history && row.concurrency === previous.concurrency && row.workload === previous.workload);
  assert.ok(current, 'missing corresponding workload');
  for (const key of ['samples', 'subscribers', 'transactionCount', 'bytesWritten', 'writeCalls', 'subscriberDeliveries']) assert.equal(current[key], previous[key], `different ${key} for ${previous.history}/${previous.concurrency}/${previous.workload}`);
  return { history: previous.history, concurrency: previous.concurrency, workload: previous.workload, beforeP50Ms: previous.p50Ms, afterP50Ms: current.p50Ms, beforeP95Ms: previous.p95Ms, afterP95Ms: current.p95Ms, p95RatioBeforeOverAfter: round(previous.p95Ms / current.p95Ms), beforeCpuMs: round(previous.cpuUserMs + previous.cpuSystemMs), afterCpuMs: round(current.cpuUserMs + current.cpuSystemMs), bytesWritten: current.bytesWritten, transactionCount: current.transactionCount, beforeRssPeakBytes: previous.rssPeakBytes, afterRssPeakBytes: current.rssPeakBytes, beforePeakQueueDepth: previous.peakQueueDepth, afterPeakQueueDepth: current.peakQueueDepth };
});
process.stdout.write(JSON.stringify({ format: 'pwce-storage-comparison.v1', beforeRevision: before.revision, afterRevision: after.revision, dimensions: before.dimensions, limitations: ['Single local exploratory run per revision; 24 samples per cell are not a statistical performance acceptance.', 'Ratios include runtime, GC and filesystem variability; unchanged workloads are controls.', 'Only request-local query work changed. Whole-state storage, subscriber copying and event persistence remain unchanged.', 'Durability is identical writeFile+rename without fsync; no SQLite performance or crash-safety claim.'], rows }, null, 2) + '\n');
