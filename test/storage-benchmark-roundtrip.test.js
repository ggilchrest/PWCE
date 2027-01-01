import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {catalog} from '../scripts/lib/storage-benchmark.mjs';

// Exercise the actual programs. They use new synthetic stores under the
// system temporary directory and must exit with a complete JSON document.
for (const [script,backend] of [['benchmark-storage','json'], ['benchmark-sqlite-storage','json'], ['benchmark-sqlite-storage','sqlite']]) {
  test(script+' completes all eight workloads with '+backend+' and the real commit stream', () => {
    const env = {...process.env};
    for (const name of Object.keys(env)) if (name.startsWith('PWCE_BENCH_')) delete env[name];
    Object.assign(env, {
      PWCE_BENCH_BACKEND:backend, PWCE_STORAGE_BACKEND:backend === 'json' ? 'sqlite' : 'json',
      PWCE_BENCH_SAMPLES:'4', PWCE_BENCH_SUBSCRIBERS:'2',
      PWCE_BENCH_HISTORIES:'100', PWCE_BENCH_CONCURRENCY:'2'
    });
    const output = execFileSync(process.execPath,[fileURLToPath(new URL('../scripts/'+script+'.mjs',import.meta.url))],
      {env,encoding:'utf8',timeout:20000,stdio:['ignore','pipe','pipe']});
    const report = JSON.parse(output);
    assert.equal(report.backend ?? 'json',backend);
    assert.deepEqual(report.rows.map(r=>r.workload),catalog);
    assert.ok(report.rows.every(row => row.samples === 4 && row.history === 100 && row.concurrency === 2));
    assert.equal(report.rows.find(r=>r.workload === 'subscribers').subscriberDeliveries,8);
    const ingestion = report.rows.find(r=>r.workload === 'gatewayIngest');
    assert.equal(ingestion.transactionCount,backend === 'sqlite' ? 4 : 8);
    assert.equal(ingestion.writeCalls,ingestion.transactionCount);
    assert.ok(ingestion.bytesWritten > 0);
  });
}
