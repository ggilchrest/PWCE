import test from 'node:test';
import assert from 'node:assert/strict';
import {recordingFixture, recordingSettings} from './helpers/recording-policy-fixture.js';

test('Studio policy controls persist through authenticated HTTP and never claim a connected capture runner', async t => {
  const f = await recordingFixture(t);
  let response = await f.request({operation: 'save', input: recordingSettings}); assert.equal(response.status, 200);
  let body = await response.json(); assert.equal(body.captureConnected, false); assert.equal(body.policy.recordingAllowed, false);
  response = await f.request({operation: 'permission', input: {siteRef: 'site.one', zoneRef: 'zone.entry', permission: 'recording', allowed: true, expectedRevision: 1}});
  assert.equal(response.status, 200); body = await response.json(); assert.equal(body.policy.recordingAllowed, true); assert.equal(body.policy.observationAllowed, false); assert.equal(body.captureConnected, false);
  const view = await (await f.request()).json(); assert.equal(view.policies.length, 1); assert.match(view.limitation, /No capture runner/);
});

test('Studio rejects anonymous, cross-site, cross-origin, malformed and stale recording writes', async t => {
  const f = await recordingFixture(t), save = {operation: 'save', input: recordingSettings};
  assert.equal((await f.request(save, {headers: {}})).status, 401);
  assert.equal((await f.request(save, {siteRef: 'foreign.site'})).status, 403);
  assert.equal((await f.request(save, {headers: {cookie: f.cookie, origin: 'https://foreign.example'}})).status, 403);
  assert.equal((await f.request({...save, credential: 'injected'})).status, 422);
  assert.equal((await f.request({...save, input: {...recordingSettings, siteRef: 'foreign.site'}})).status, 422);
  assert.equal((await f.request(save, {headers: {cookie: f.cookie, 'content-type': 'text/plain'}})).status, 400);
  assert.equal((await f.request(save)).status, 200); assert.equal((await f.request(save)).status, 409);
  assert.equal((await f.request(undefined, {method: 'DELETE'})).status, 405);
  await fetch(f.base + '/api/session/logout', {method: 'POST', headers: {cookie: f.cookie, origin: f.base}});
  assert.equal((await f.request()).status, 401);
});
