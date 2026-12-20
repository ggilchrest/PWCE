import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { emptyState, StateStore } from '../src/runtime/state-store.js';
import { queryAsOf, queryHistory, explainCurrent } from '../src/domain/query-service.js';

const input = { siteRef: 'home.one', externalEntityId: 'sensor.temperature', property: 'temperature' };
const at = second => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
function observation(id, second, value, entityRef = 'home.one::sensor.temperature') {
  return { recordId: id, eventTime: at(second), recordedAt: at(30), sourceId: 'source.synthetic', payload: { siteRef: 'home.one', entityRef, property: 'temperature', value, quality: 'nominal', freshnessMs: 60000 } };
}
function fixture() {
  const state = emptyState();
  state.observations = [observation('late', 5, { temperature: 20 }), observation('first', 1, 18), observation('conflict', 5, 21), observation('unrelated', 2, 500, 'home.one::sensor.other'), observation('outside', 10, 25)];
  return new StateStore({ state });
}
// This independent reference preserves the existing serialized fingerprint and
// cursor bytes. In particular equal event times retain acceptance order.
function legacyRevision(records) {
  const ordered = records.filter(o => o.payload.entityRef === 'home.one::sensor.temperature').sort((a,b) => a.eventTime.localeCompare(b.eventTime));
  return createHash('sha256').update(JSON.stringify(ordered.map(o => ({ recordId: o.recordId, eventTime: o.eventTime, value: o.payload.value, quality: o.payload.quality, freshnessMs: o.payload.freshnessMs, recordedAt: o.recordedAt, sourceId: o.sourceId })))).digest('hex');
}

test('history preserves legacy fingerprints, cursor bytes, stable ties and bounds', async () => {
  const store = fixture();
  const revision = legacyRevision((await store.load()).observations);
  const query = { ...input, from: at(1), to: at(5), limit: 2 };
  const first = await queryHistory(store, query);
  assert.equal(first.sourceRevision, revision);
  assert.deepEqual(first.observations.map(o => o.observationRef), ['first', 'late']);
  const expectedCursor = Buffer.from(JSON.stringify({ version: 1, key: `${input.siteRef}::${input.externalEntityId}::${input.property}::${at(1)}::${at(5)}`, offset: 2, sourceRevision: revision })).toString('base64url');
  assert.equal(first.nextCursor, expectedCursor);
  const second = await queryHistory(store, { ...query, cursor: expectedCursor });
  assert.deepEqual(second.observations.map(o => o.observationRef), ['conflict']);
  assert.equal(second.hasMore, false);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(second.limitations, []);
});

test('a relevant observation outside the window invalidates a cursor; unrelated history does not', async () => {
  const store = fixture();
  const query = { ...input, to: at(5), limit: 1 };
  const first = await queryHistory(store, query);
  await store.transaction(state => state.observations.push(observation('irrelevant', 20, 1, 'home.one::sensor.other')));
  assert.equal((await queryHistory(store, { ...query, cursor: first.nextCursor })).sourceRevision, first.sourceRevision);
  await store.transaction(state => state.observations.push(observation('outside-window', 20, 30)));
  await assert.rejects(queryHistory(store, { ...query, cursor: first.nextCursor }), { code: 'cursor_stale' });
});

test('as-of conflict uses the complete boundary even on later history pages', async () => {
  const store = fixture();
  const history = await queryHistory(store, { ...input, to: at(5), limit: 1 });
  const result = await queryAsOf(store, { ...input, asOf: at(5), limit: 1, cursor: history.nextCursor });
  assert.equal(result.status, 'conflicted');
  assert.equal(result.knowledgeState, 'conflicted');
  assert.equal(result.selected, undefined);
  assert.deepEqual(result.evidenceRefs, ['late', 'conflict']);
  assert.deepEqual(result.observations.map(o => o.observationRef), ['late']);
});

test('returned nested history values are detached and empty explain keeps its legacy fingerprint', async () => {
  const store = fixture();
  const first = await queryHistory(store, input);
  first.observations.find(o => o.observationRef === 'late').value.temperature = -999;
  const repeated = await queryHistory(store, input);
  assert.equal(repeated.observations.find(o => o.observationRef === 'late').value.temperature, 20);
  assert.equal(repeated.sourceRevision, first.sourceRevision);
  const explanation = await explainCurrent(store, input);
  assert.equal(explanation.status, 'unknown');
  assert.equal(explanation.sourceRevision, legacyRevision((await store.load()).observations));
  const empty = await queryHistory(store, { ...input, externalEntityId: 'sensor.absent' });
  assert.equal(empty.status, 'unknown');
  assert.equal(empty.sourceRevision, createHash('sha256').update('[]').digest('hex'));
});
