import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {StateStore, emptyState} from '../../src/runtime/state-store.js';
import {createStudioHttpServer} from '../../src/http/dev-server.js';

export async function recordingFixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'recording-http-'));
  const state = emptyState(); state.sites['site.one'] = {siteRef: 'site.one', name: 'Synthetic home'}; state.sources['source.camera'] = {siteRef: 'site.one', sourceRef: 'source.camera', status: 'available'};
  const store = new StateStore({path: join(directory, 'state.json'), state}); await store.save();
  const token = 'synthetic-recording-admin-token';
  const {server} = await createStudioHttpServer({store, env: {PWCE_STUDIO_TOKEN: token}, ...options, service: {siteRefs: ['site.one'], siteRef: 'site.one', entityId: 'synthetic.device', stop(){}}});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(async () => {await new Promise(r => {server.close(r); server.closeAllConnections();}); await rm(directory, {recursive: true, force: true});});
  const base = 'http://127.0.0.1:' + server.address().port;
  const session = await fetch(base + '/api/session', {headers: {authorization: 'Bearer ' + token}});
  const cookie = session.headers.get('set-cookie').split(';')[0];
  return {base, cookie, store, async request(body, {siteRef = 'site.one', headers = {cookie}, method} = {}) {
    return fetch(base + '/api/recording-policies?siteRef=' + encodeURIComponent(siteRef), {method: method ?? (body ? 'POST' : 'GET'), headers: {'content-type': 'application/json', origin: base, ...headers}, ...(body ? {body: JSON.stringify(body)} : {})});
  }};
}

export const recordingSettings = {siteRef: 'site.one', zoneRef: 'zone.entry', label: 'Synthetic entry camera', sourceRef: 'source.camera', cameraResourceRef: 'mac:avfoundation:synthetic/input', eventClasses: ['door.open'], quotaBytes: 33554432, expectedRevision: 0};
