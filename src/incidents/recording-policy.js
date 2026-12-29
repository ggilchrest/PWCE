import { readState, writeState } from '../runtime/storage-operations.js';
import {createHash} from 'node:crypto';

const reference = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value);
const digest = value => createHash('sha256').update(value).digest('hex');
const fail = (code, statusCode = 422) => Object.assign(new Error(code), {code, statusCode});
const defaults = Object.freeze({preRollSeconds: 30, postRollSeconds: 60, maxSegmentSeconds: 300, retentionDays: 30});
function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw fail('recording_policy_invalid');
}
function authority(currentAuthority, siteRef) {
  const context = currentAuthority();
  if (!context || !reference(context.principalRef) || !Array.isArray(context.siteRefs) || !context.siteRefs.includes(siteRef)) throw fail('recording_policy_scope_denied', 403);
  return context;
}
function policies(state) {
  const value = state.incidentRecordingPolicies === undefined ? [] : state.incidentRecordingPolicies;
  if (!Array.isArray(value) || value.length > 200) throw fail('recording_policy_custody_invalid', 503);
  const identities = new Set();
  for (const record of value) {
    try {
      const {revision, updatedAt, observationAllowed, recordingAllowed, ...settings} = record;
      validateSettings(settings);
      const key = JSON.stringify([record.siteRef, record.zoneRef]);
      if (!Number.isSafeInteger(revision) || revision < 1 || !Number.isFinite(Date.parse(updatedAt)) || typeof observationAllowed !== 'boolean' || typeof recordingAllowed !== 'boolean' || identities.has(key)) throw new Error();
      identities.add(key);
    } catch { throw fail('recording_policy_custody_invalid', 503); }
  }
  return value;
}
function validateSettings(input) {
  exact(input, ['siteRef', 'zoneRef', 'label', 'sourceRef', 'cameraResourceRef', 'eventClasses', 'quotaBytes', 'policy', 'expectedRevision']);
  for (const key of ['siteRef', 'zoneRef', 'sourceRef']) if (!reference(input[key])) throw fail('recording_policy_invalid');
  if (typeof input.cameraResourceRef !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/.test(input.cameraResourceRef)) throw fail('recording_policy_invalid');
  if (typeof input.label !== 'string' || !input.label.trim() || input.label.length > 120 || /[\u0000-\u001f]/.test(input.label)) throw fail('recording_policy_invalid');
  if (!Array.isArray(input.eventClasses) || input.eventClasses.length < 1 || input.eventClasses.length > 20 || input.eventClasses.some(value => !reference(value)) || new Set(input.eventClasses).size !== input.eventClasses.length) throw fail('recording_policy_invalid');
  if (!Number.isSafeInteger(input.quotaBytes) || input.quotaBytes < 1024 || input.quotaBytes > 1024 ** 4) throw fail('recording_policy_invalid');
  if (input.policy !== undefined) exact(input.policy, Object.keys(defaults));
  const policy = {...defaults, ...input.policy};
  if (!Number.isInteger(policy.preRollSeconds) || policy.preRollSeconds < 0 || policy.preRollSeconds > 120 || !Number.isInteger(policy.postRollSeconds) || policy.postRollSeconds < 1 || policy.postRollSeconds > 300 || !Number.isInteger(policy.maxSegmentSeconds) || policy.maxSegmentSeconds < policy.preRollSeconds + policy.postRollSeconds || policy.maxSegmentSeconds > 900 || !Number.isInteger(policy.retentionDays) || policy.retentionDays < 1 || policy.retentionDays > 30) throw fail('recording_policy_invalid');
  return {siteRef: input.siteRef, zoneRef: input.zoneRef, label: input.label.trim(), sourceRef: input.sourceRef, cameraResourceRef: input.cameraResourceRef, eventClasses: [...input.eventClasses], quotaBytes: input.quotaBytes, policy};
}

function runtimeSnapshot(state) {
  return policies(state).map(record => {
    const source = state.sources[record.sourceRef];
    // Some older sites predate numeric source revisions. Keep the stable
    // selection fingerprint opaque and exclude high frequency observations.
    const sourceRevision = source?.revision === undefined
      ? 'legacy.' + digest(JSON.stringify([record.siteRef, record.sourceRef, source?.registrationVersion,
        source?.configurationVersion, source?.providerRef, source?.normalizationProfileRef])).slice(0, 32)
      : Number.isSafeInteger(source.revision) && source.revision > 0 ? source.revision : null;
    return {...structuredClone(record), sourceRevision, sourceAvailable: Boolean(
      sourceRevision && state.sites[record.siteRef] && source?.siteRef === record.siteRef &&
      ['configured', 'online', 'available'].includes(source.status))};
  });
}

/** PWCE-owned durable policy intent. This service never opens a device. The
 * composition host separately reconciles an approved revision with OS permission,
 * source health, resource leases and the configured recorder. Permission is not
 * evidence of capture, observation, delivery, or Human acceptance.
 */
export class RecordingPolicyService {
  constructor({store, now = () => new Date().toISOString()} = {}) {
    if (!store) throw fail('recording_policy_store_required');
    this.store = store; this.now = now;
  }
  // Trusted local composition seam, never exposed as an Agent Gateway or Studio
  // activation operation. Source/permission changes synchronously invalidate the
  // host; ordinary observations and audit appends do not restart cameras.
  async runtimeSnapshot() { return runtimeSnapshot(await readState(this.store, ['incidentRecordingPolicies', 'sites', 'sources'])); }
  subscribeRuntime(listener) {
    if (this.store.subscribeCommits && this.store.readNow) {
      const snapshot = () => runtimeSnapshot(this.store.readNow({ fields: ['incidentRecordingPolicies','sites','sources'] }));
      let previous;
      try { previous = JSON.stringify(snapshot()); } catch { previous = null; }
      return this.store.subscribeCommits(commit => {
        if (!commit.changedFields.some(field => ['incidentRecordingPolicies','sites','sources'].includes(field))) return;
        try { const current = snapshot(), encoded = JSON.stringify(current); if (encoded !== previous) { previous = encoded; listener(current); } } catch { previous = null; listener(null); }
      });
    }
    return this.store.subscribe((next, _result, previous) => {
      try {
        const current = runtimeSnapshot(next);
        if (JSON.stringify(current) !== JSON.stringify(runtimeSnapshot(previous))) listener(current);
      } catch { listener(null); }
    });
  }
  async list({siteRef, currentAuthority}) {
    authority(currentAuthority, siteRef);
    const state = await readState(this.store, ['incidentRecordingPolicies', 'sources']); authority(currentAuthority, siteRef);
    return structuredClone(policies(state).filter(record => record.siteRef === siteRef));
  }
  async save({input, currentAuthority}) {
    const settings = validateSettings(input);
    return this.#change({siteRef: settings.siteRef, zoneRef: settings.zoneRef, expectedRevision: input.expectedRevision, currentAuthority, operation: 'settings', update: () => ({...settings, observationAllowed: false, recordingAllowed: false})});
  }
  async setPermission({input, currentAuthority}) {
    exact(input, ['siteRef', 'zoneRef', 'permission', 'allowed', 'expectedRevision']);
    if (!['observation', 'recording'].includes(input.permission) || typeof input.allowed !== 'boolean') throw fail('recording_policy_invalid');
    return this.#change({...input, currentAuthority, operation: input.permission + (input.allowed ? '.allow' : '.withdraw'), update: current => {
      if (!current) throw fail('recording_policy_not_found', 404);
      return {...current, [input.permission + 'Allowed']: input.allowed};
    }});
  }
  async #change({siteRef, zoneRef, expectedRevision, currentAuthority, operation, update}) {
    if (!reference(siteRef) || !reference(zoneRef) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw fail('recording_policy_invalid');
    authority(currentAuthority, siteRef);
    const {result} = await writeState(this.store, state => {
      const context = authority(currentAuthority, siteRef), records = policies(state);
      const index = records.findIndex(record => record.siteRef === siteRef && record.zoneRef === zoneRef), current = records[index];
      if ((current?.revision ?? 0) !== expectedRevision) throw fail('recording_policy_revision_conflict', 409);
      if (index < 0 && records.length >= 200) throw fail('recording_policy_capacity', 409);
      const next = {...update(current), revision: expectedRevision + 1, updatedAt: this.now()};
      if ((operation === 'settings' || operation.endsWith('.allow')) && (!state.sites[siteRef] || state.sources[next.sourceRef]?.siteRef !== siteRef)) throw fail('recording_policy_source_unavailable', 409);
      if (index < 0) records.push(next); else records[index] = next;
      state.incidentRecordingPolicies = records;
      state.audit.push({type: 'incident.recording_policy.changed', operation, principalDigest: digest(context.principalRef), scopeDigest: digest(JSON.stringify([siteRef, zoneRef])), revision: next.revision, recordedAt: next.updatedAt});
      return structuredClone(next);
    });
    // A session lost during persistence must not disclose the saved private
    // configuration. The committed policy change is auditable, never capture.
    authority(currentAuthority, siteRef);
    return result;
  }
}
