import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {catalog} from '../scripts/lib/storage-benchmark.mjs';

const command = fileURLToPath(new URL('../scripts/compare-storage-benchmarks.mjs', import.meta.url));
function run(t, before, after) {
  const folder = mkdtempSync(join(tmpdir(), 'pwce-comparison-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const inputs = [before, after].map((value, i) => {
    const name = join(folder, String(i) + '.json');
    writeFileSync(name, JSON.stringify(value));
    return name;
  });
  return spawnSync(process.execPath, [command, ...inputs], {encoding: 'utf8', timeout: 10000});
}

function data(legacy = false) {
  const workloads = legacy ? catalog : ['current','subscribers'];
  const result = {
    format: legacy ? 'pwce-storage-benchmark.v1' : 'pwce-sqlite-storage-benchmark.v2',
    revision: 'reference', node: process.version, platform: process.platform, arch: process.arch,
    durability: legacy ? 'existing JSON writeFile+rename; no fsync; identical before and after' :
      'durable commit: JSON file fsync + rename + directory fsync; SQLite WAL synchronous=FULL',
    dimensions: {histories:[100], concurrencies:[1], samples:48, subscribers:8},
    rows: workloads.map(workload => ({
      workload, history:100, concurrency:1, samples:48, subscribers:workload === 'subscribers' ? 8 : 0,
      p50Ms:1, p95Ms:2, cpuUserMs:11, cpuSystemMs:3, transactionCount:0, writeCalls:0,
      bytesWritten:0, subscriberDeliveries:workload === 'subscribers' ? 384 : 0, peakQueueDepth:1,
      rssPeakBytes:12000, ...(!legacy && {coldWarmupMs:5, eventLoopDelaySamples:4, eventLoopDelayMaxMs:3, maxMs:9, rejected:0})
    }))
  };
  if (!legacy) {
    result.dimensions.workloads = workloads;
    result.backend = 'sqlite';
    result.syntheticStateSha256ByHistory = {100:'f'.repeat(64)};
  }
  return result;
}

test('the SQLite comparison uses the recorded method, population, cold result and order-independent pairs', t => {
  const before = data(), after = data();
  after.revision = 'candidate';
  after.rows.reverse();
  after.rows[1].p95Ms = 4;
  after.rows[1].eventLoopDelayMaxMs = 2;
  const result = run(t, before, after);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.backend, 'sqlite');
  assert.equal(report.durability, before.durability);
  assert.deepEqual(report.syntheticStateSha256ByHistory, before.syntheticStateSha256ByHistory);
  assert.match(report.limitations.join(' '), /48 samples/);
  assert.doesNotMatch(report.limitations.join(' '), /24 samples|without fsync/);
  assert.equal(report.rows[0].p95RatioBeforeOverAfter, .5);
  assert.equal(report.rows[0].beforeColdWarmupMs, 5);
  assert.equal(report.rows[0].afterEventLoopDelayMaxMs, 2);
});

test('the original JSON format and zero-duration observations remain readable', t => {
  const before = data(true), after = data(true);
  after.rows[0].p50Ms = after.rows[0].p95Ms = 0;
  const result = run(t, before, after);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.format, 'pwce-storage-comparison.v1');
  assert.equal(report.backend, 'json');
  assert.equal(report.durability, before.durability);
  assert.equal(report.rows.length, catalog.length);
  assert.equal(report.rows[0].p95RatioBeforeOverAfter, null);
});

test('a timer without a measurement stays unavailable', t => {
  const before = data(), after = data();
  after.rows[1].eventLoopDelaySamples = 0;
  after.rows[1].eventLoopDelayMaxMs = null;
  const result = run(t, before, after);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).rows[1].afterEventLoopDelayMaxMs, null);
});

const invalid = {
  'zero lag invented without timer samples': a => {a.rows[0].eventLoopDelaySamples = 0;a.rows[0].eventLoopDelayMaxMs = 0;},
  'different initial records': a => {a.syntheticStateSha256ByHistory[100] = 'a'.repeat(64);},
  'missing seed on both sides': (a,b) => {delete a.syntheticStateSha256ByHistory;delete b.syntheticStateSha256ByHistory;},
  'mixed backends': a => {a.backend = 'json';},
  'matching holes': (a,b) => {a.rows.pop();b.rows.pop();},
  'duplicated workload on both sides': (a,b) => {a.rows[1] = a.rows[0];b.rows[1] = b.rows[0];},
  'missing elapsed metric': a => {delete a.rows[0].p95Ms;},
  'impossible percentile': a => {a.rows[0].p50Ms = 3;},
  'mismatched sample count': (a,b) => {a.rows[0].samples = b.rows[0].samples = 12;},
  'unknown dimensions': (a,b) => {a.dimensions.histories = b.dimensions.histories = [999];},
  'invalid data in a reference row': (_a,b) => {b.rows[0].cpuUserMs = null;},
  'unreported rejections': a => {a.rows[1].rejected = 1;}
};
for (const [name,change] of Object.entries(invalid)) test('comparison refuses '+name, t => {
  const before=data(), after=data();change(after,before);
  const result=run(t,before,after);
  assert.ifError(result.error);
  assert.notEqual(result.status,0);
  assert.equal(result.stdout,'');
});
