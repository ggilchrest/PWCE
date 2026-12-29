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

test('recorder status is site-scoped, minimized, revision-current and truthful about disabled capture', async t => {
  let snapshot = {enabled: false, closed: false, policyAvailable: true, zones: [{siteRef:'site.one', zoneRef:'zone.entry', status:'running', policyRevision:1, evidenceKind:'stillFrame', nativeName:'private-native-name', reason:'raw secret'}]};
  const f = await recordingFixture(t, {recordingRuntime:{status:()=>snapshot}}); await f.request({operation:'save',input:recordingSettings});
  let data = await (await f.request()).json(); assert.equal(data.captureConnected,true); assert.equal(data.runtime.zones[0].status,'disabled'); assert.doesNotMatch(JSON.stringify(data.runtime),/private-native-name|raw secret/);
  await f.request({operation:'permission',input:{siteRef:'site.one',zoneRef:'zone.entry',permission:'recording',allowed:true,expectedRevision:1}});
  snapshot.enabled=true;
  data=await(await f.request()).json();
  assert.equal(data.runtime.zones[0].status,'disabled');
  assert.equal(data.runtime.zones[0].evidenceKind,null);
  await f.request({operation:'permission',input:{siteRef:'site.one',zoneRef:'zone.entry',permission:'observation',allowed:true,expectedRevision:2}});
  data=await(await f.request()).json(); assert.equal(data.runtime.zones[0].status,'awaitingPolicy');
  snapshot.zones[0].policyRevision=3; snapshot.zones[0].status='awaitingFrames'; data=await(await f.request()).json(); assert.equal(data.runtime.zones[0].status,'awaitingFrames');
  snapshot.zones.push({siteRef:'site.foreign',zoneRef:'zone.foreign',status:'running',privateDetails:'foreign secret'});
  snapshot.zones[0].status='running'; data=await(await f.request()).json(); assert.equal(data.runtime.zones.length,1);assert.equal(data.runtime.zones[0].status,'running');assert.doesNotMatch(JSON.stringify(data.runtime),/foreign/);
  snapshot.zones[0].evidenceKind='continuousClip'; data=await(await f.request()).json();assert.equal(data.runtime.zones[0].evidenceKind,'continuousClip');
  snapshot.zones[0].evidenceKind='untrusted'; data=await(await f.request()).json();assert.equal(data.runtime.zones[0].evidenceKind,null);
  snapshot.zones[0].reason='captureStopUnconfirmed'; snapshot.enabled=false; data=await(await f.request()).json();assert.equal(data.runtime.zones[0].status,'unavailable');assert.equal(data.runtime.zones[0].reason,'captureStopUnconfirmed');
  snapshot.zones[0].reason=null;snapshot.enabled=true; snapshot.policyAvailable=false; data=await(await f.request()).json();assert.equal(data.runtime.zones[0].status,'unavailable');
  snapshot=null; data=await(await f.request()).json();assert.equal(data.runtime.unavailable,true);assert.equal(data.runtime.zones.length,0);
});
