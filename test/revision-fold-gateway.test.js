import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { SQLiteStateStore } from '../src/runtime/sqlite-state-store.js';
import { emptyState } from '../src/runtime/state-store.js';
import { registerSite, registerSource } from '../src/domain/identity.js';
import { ingestObservation } from '../src/domain/observation-service.js';
import { GatewayService } from '../src/gateway/gateway-service.js';
import { createGatewayHttpBinding } from '../src/http/gateway-server.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const common = { siteRef: 'home.one', sourceRef: 'ha.one', externalEntityId: 'sensor.synthetic', property: 'temperature' };
const now = () => new Date('2026-01-01T12:00:00Z');
const at = n => new Date(Date.parse('2026-01-01T11:00:00Z') + n*1000).toISOString();
const stream = (state, entity = common.externalEntityId) => hash(JSON.stringify(state.observations.filter(o => o.payload.entityRef === common.siteRef+'::'+entity && o.payload.property === common.property).sort((a,b) => a.eventTime.localeCompare(b.eventTime)).map(o => ({ recordId:o.recordId,eventTime:o.eventTime,value:o.payload.value,quality:o.payload.quality,freshnessMs:o.payload.freshnessMs,recordedAt:o.recordedAt,sourceId:o.sourceId }))));
const material = state => hash(JSON.stringify(Object.fromEntries(['sites','sources','entities','observations','projections'].map(k => [k,state[k]]))));
test('authenticated Gateway history and material folds survive audit, append, invalidation and restart', async t => {
  const root = await mkdtemp(join(tmpdir(),'pwce-revision-'));
  const path = join(root,'world.sqlite');
  const seed = emptyState();
  registerSite(seed,{siteRef:common.siteRef});
  registerSource(seed,{siteRef:common.siteRef,sourceRef:common.sourceRef});
  let store = new SQLiteStateStore({path,state:seed}), gateway, server;
  const close = async () => {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); server = undefined; }
    await gateway?.close(); gateway = undefined;
    await store.close();
  };
  t.after(async () => { await close(); await rm(root,{recursive:true,force:true}); });
  const ingest = (id,n,value,extra={}) => ingestObservation(store,{...common,idempotencyKey:id,eventTime:at(n),value,...extra},{now});
  // Large escaped UTF-8 spans stay in the digest even outside the returned window.
  await ingest('large',0,{ '10':1e21, '2':-0, z:'\ud83d\ude00\n\ud800'.repeat(320000) });
  await ingest('one',2,{z:'\ud83d\ude00\n\ud800','10':1e21,'2':-0,a:[null,1e-7]});
  await ingest('two',2,22);
  await ingest('three',4,44);
  const launch = async () => {
    gateway = new GatewayService({store,clock:now});
    const token = 'synthetic-pw1-test-token';
    const binding = createGatewayHttpBinding({store,gateway,token,siteRefs:[common.siteRef]});
    server = createServer(async (req,res) => {
      if (!await binding.handle(req,res,new URL(req.url,'http://127.0.0.1').pathname)) {res.writeHead(404);res.end();}
    });
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    const base = 'http://127.0.0.1:'+server.address().port+'/gateway/v1';
    const headers = {authorization:'Bearer '+token,'content-type':'application/json'};
    const post = async (route,body,status) => {
      const response=await fetch(base+route,{method:'POST',headers,body:JSON.stringify(body)});
      const json=await response.json(); assert.equal(response.status,status,JSON.stringify(json)); return json;
    };
    const authority=await post('/authority',{siteRefs:[common.siteRef]},201);
    return (payload,status=200) => post('/request',{authorityContextRef:authority.authorityContextRef,...payload},status);
  };
  let request=await launch();
  const history = {operation:'context.query',mode:'history',siteRef:common.siteRef,externalEntityId:common.externalEntityId,property:common.property,from:at(1),limit:1};
  const prepared = {operation:'context.getPreparedInputs',siteRef:common.siteRef};
  const first=await request(history), world=await request(prepared);
  assert.ok(first.nextCursor);
  const saved=await store.load();
  assert.equal(first.sourceRevision,stream(saved)); assert.equal(world.sourceRevision,material(saved));
  const warmHistory = async () => {
    const before = store.metrics().rowsRead;
    const current = await store.currentEvidence(common);
    return { revision: current.revision, rows: store.metrics().rowsRead-before };
  };
  const initialWarm = await warmHistory();
  assert.equal(initialWarm.revision,first.sourceRevision);
  assert.equal(initialWarm.rows,1);
  const materialBefore = store.metrics().rowsRead;
  assert.equal(store.readNow({materialDigest:true}).materialSourceRevision,world.sourceRevision);
  assert.equal(store.metrics().rowsRead,materialBefore);
  const page2=await request({...history,cursor:first.nextCursor});
  assert.equal(page2.sourceRevision,first.sourceRevision);
  assert.equal((await request(prepared)).sourceRevision,world.sourceRevision);
  await ingest('other',5,55,{externalEntityId:'sensor.other'});
  assert.equal((await request({...history,cursor:first.nextCursor})).sourceRevision,first.sourceRevision);
  assert.deepEqual(await warmHistory(),initialWarm);
  assert.equal((await request(prepared)).sourceRevision,material(await store.load()));
  await ingest('tail',6,66);
  const tail=await request(history);
  assert.equal(tail.sourceRevision,stream(await store.load()));
  assert.equal((await request({...history,cursor:first.nextCursor},400)).error.code,'cursor_stale');
  await ingest('late',1,11);
  const late=await request(history);
  assert.equal(late.sourceRevision,stream(await store.load()));
  assert.notEqual(late.sourceRevision,tail.sourceRevision);
  assert.equal((await request({...history,cursor:tail.nextCursor},400)).error.code,'cursor_stale');
  await store.transaction(state => { state.sources[common.sourceRef].name='synthetic renamed'; });
  assert.equal((await request(prepared)).sourceRevision,material(await store.load()));
  // The actual authenticated reads add audit traffic but never material rows.
  // Stress the full public Gateway eviction path in the explicit qualification
  // run, without adding a thousand authenticated requests to normal CI.
  const evict = process.env.PWCE_TEST_FULL_PW1 === '1';
  if (evict) for (let i=0;i<1025;i++) await request({...history,externalEntityId:'sensor.empty'+i});
  if (evict) {
    const cold = await warmHistory();
    assert.equal(cold.revision,late.sourceRevision);
    assert.ok(cold.rows>initialWarm.rows);
  }
  const resumed=await request({...history,cursor:late.nextCursor});
  assert.equal(resumed.sourceRevision,late.sourceRevision);
  const audit=await store.load(), eventLog=await store.readEventLog(100);
  assert.ok(audit.audit.length>(evict ? 1025 : 10));
  await close();
  store=new SQLiteStateStore({path}); request=await launch();
  assert.equal((await request({...history,cursor:late.nextCursor})).sourceRevision,late.sourceRevision);
  assert.equal((await request(prepared)).sourceRevision,material(await store.load()));
  assert.ok((await store.readEventLog(100)).sequence>=eventLog.sequence);
});
