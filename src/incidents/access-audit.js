import { createHash, randomUUID } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bounded = value => typeof value === 'string' && value.length <= 128 ? value : null;
const refs = value => Array.isArray(value) ? value.slice(0, 32).map(bounded) : [];
const unavailable = () => Object.assign(new Error('incident_audit_unavailable'), {code: 'incident_audit_unavailable', status: 503, statusCode: 503});

// Only this allowlisted shape reaches the durable Gateway audit. Arbitrary request
// fields, credentials, media, summaries, errors and paths must never enter it.
export function incidentAccessRecord({accessRef, transport, operation, evidenceRef, authority, siteRef, outcome, reason}) {
  return {
    accessRef: typeof accessRef === 'string' && /^[a-f0-9-]{36}$/.test(accessRef) ? accessRef : randomUUID(),
    transport: transport === 'studio' ? 'studio' : 'gateway',
    operation: ['list', 'get', 'media', 'retry'].includes(operation) ? operation : 'unknown',
    evidenceRef: typeof evidenceRef === 'string' && /^pwce:incident:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(evidenceRef) ? evidenceRef : null,
    principalDigest: authority?.principalRef ? digest(bounded(authority.principalRef)) : null,
    scopeDigest: authority ? digest({siteRef: bounded(siteRef), siteRefs: refs(authority.siteRefs), assistantRef: bounded(authority.assistantRef), endpointRef: bounded(authority.endpointRef), participantRefs: refs(authority.participantRefs), audienceRef: bounded(authority.audienceRef)}) : null,
    outcome: outcome === 'admitted' ? 'admitted' : 'denied',
    reason: ['access_admitted', 'authentication_failed', 'scope_denied', 'evidence_unavailable', 'invalid_request', 'request_failed'].includes(reason) ? reason : 'request_failed'
  };
}

function denialReason(error) {
  const code = error?.code;
  if (['authentication_failed', 'authentication_required', 'authority_context_expired', 'authority_context_invalidated', 'incident_authentication_required'].includes(code)) return 'authentication_failed';
  if (['scope_denied', 'authority_scope_denied', 'incident_scope_denied', 'incident_media_permission_required', 'origin_denied'].includes(code)) return 'scope_denied';
  if (['incident_not_found', 'incident_not_configured', 'incident_evidence_not_configured', 'incident_custody_unavailable', 'incident_media_integrity', 'incident_media_expired', 'incident_media_unavailable', 'incident_retry_unavailable'].includes(code)) return 'evidence_unavailable';
  if ([400, 405, 409, 413, 415, 422].includes(error?.status ?? error?.statusCode)) return 'invalid_request';
  return 'request_failed';
}

export async function recordIncidentAccess(gateway, context, outcome, reason) {
  try { await gateway.auditIncidentAccess({...context, outcome, reason}); }
  catch { throw unavailable(); }
}

// The caller validates and prepares without sending bytes, awaits admission,
// then synchronously rechecks current authority immediately before disclosure.
export async function withIncidentAccessAudit(gateway, context, run) {
  context.accessRef = randomUUID();
  try { return await run(() => recordIncidentAccess(gateway, context, 'admitted', 'access_admitted')); }
  catch (error) {
    if (error?.code === 'incident_audit_unavailable') throw error;
    await recordIncidentAccess(gateway, context, 'denied', denialReason(error));
    throw error;
  }
}
