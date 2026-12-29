// Authenticated display projection of an operator-injected local host. This
// exposes no device identifiers and supplies no capture activation operation.
export function recordingRuntimeView(runtime, policies, siteRef) {
  if (!runtime) return {captureConnected: false, runtime: null, limitation: 'Policy settings only. No capture runner is connected to this Studio.'};
  try {
    const snapshot = runtime.status();
    const enabled = snapshot.enabled === true && snapshot.closed !== true;
    const available = snapshot.policyAvailable === true && snapshot.closed !== true;
    const statuses = new Set(['disabled', 'awaitingResource', 'awaitingFrames', 'running', 'stopping', 'unavailable']);
    const reasons = new Set(['captureUnavailable', 'captureStopUnconfirmed']);
    const zones = policies.map(policy => {
      const matches = Array.isArray(snapshot.zones) ? snapshot.zones.filter(zone => zone.siteRef === siteRef && zone.zoneRef === policy.zoneRef) : [];
      const zone = matches.length === 1 ? matches[0] : null;
      const approved = policy.observationAllowed === true && policy.recordingAllowed === true;
      const current = approved && zone?.policyRevision === policy.revision;
      const status = zone?.reason === 'captureStopUnconfirmed' ? 'unavailable' : !enabled ? 'disabled' : !available ? 'unavailable' : !zone ? 'unbound' : zone.status === 'stopping' ? 'stopping' : zone.status === 'disabled' ? 'disabled' : !approved ? 'disabled' : !current ? 'awaitingPolicy' : statuses.has(zone.status) ? zone.status : 'unavailable';
      return {zoneRef: policy.zoneRef, status, evidenceKind: enabled && available && current && status === 'running' && ['stillFrame', 'syntheticStill', 'continuousClip'].includes(zone?.evidenceKind) ? zone.evidenceKind : null, reason: reasons.has(zone?.reason) ? zone.reason : null};
    });
    return {captureConnected: true, runtime: {enabled, available, zones}};
  } catch {return {captureConnected: true, runtime: {enabled: false, available: false, zones: [], unavailable: true}};}
}
