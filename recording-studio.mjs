// SPDX-License-Identifier: Apache-2.0
import { once } from 'node:events';
import { createStudioHttpServer } from './src/http/dev-server.js';
import { IncidentService } from './src/incidents/incident-service.js';
import { RecordingPolicyService } from './src/incidents/recording-policy.js';

/** Prepare PWCE policy, Studio and custody with an optional deployment-provided
 * stopped capture host. The host receives the owner policy source and owns
 * physical resource bindings. Its close() must cancel pending activation and drain
 * any host work before settling. No configuration is read from the process environment.
 */
export async function createRecordingStudio({
  store, service, env = {}, directory, quotaBytes, automatic = true,
  incidentMediaPrincipals = [], connectRecorder
} = {}) {
  if (!store) throw new TypeError('An explicit PWCE store is required');
  if (connectRecorder !== undefined && typeof connectRecorder !== 'function') {
    throw new TypeError('A recorder connector must be a function');
  }

  const policies = new RecordingPolicyService({ store });
  // A missing or quarantined store must never start a device host.
  await policies.runtimeSnapshot();

  let host;
  let incidents;
  let studio;
  let starting;
  let closing;
  const lifetime = new AbortController();
  const close = () => {
    if (closing) return closing;
    const completion = Promise.withResolvers();
    closing = completion.promise;
    lifetime.abort(Object.assign(new Error('PWCE Studio is closed'), { code: 'PWCE_STUDIO_CLOSED' }));
    // Retire the host synchronously while startup may be awaiting its stopped
    // recorder. Keep the incident writer until startup and teardown settle.
    const hostRetired = (async () => host?.close?.())();
    void (async () => {
      const cleanup = [hostRetired];
      if (studio?.server) {
        cleanup.push(new Promise((resolve, reject) => {
          studio.server.close(error => {
            if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
            else resolve();
          });
          studio.server.closeAllConnections();
        }));
      }
      if (starting) cleanup.push(starting.catch(() => {}));
      const failures = (await Promise.allSettled(cleanup))
        .filter(result => result.status === 'rejected').map(result => result.reason);
      try { incidents?.close(); }
      catch (error) { failures.push(error); }
      if (failures.length) throw new AggregateError(failures, 'PWCE Studio cleanup failed');
    })().then(completion.resolve, completion.reject);
    return closing;
  };

  try {
    if (connectRecorder) {
      host = await connectRecorder(policies);
      if (!['start', 'retain', 'status', 'close'].every(method => typeof host?.[method] === 'function')) {
        throw new TypeError('Invalid PWCE recording host');
      }
    }
    incidents = new IncidentService({ directory, recorder: host, quotaBytes, automatic });
    await incidents.followRecordingPolicies(policies);
    studio = await createStudioHttpServer({
      store, service, env, incidents, incidentMediaPrincipals,
      recordingPolicySource: policies, recordingRuntime: host
    });
    studio.server.once('close', () => { void close().catch(() => {}); });
  } catch (error) {
    try { await close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'PWCE Studio setup failed'); }
    throw error;
  }

  return {
    ...studio, policies, host, incidents, close,
    async start({ port = 0 } = {}) {
      lifetime.signal.throwIfAborted();
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Invalid Studio port');
      starting ??= (async () => {
        const ready = once(studio.server, 'listening', { signal: lifetime.signal });
        try {
          studio.server.listen(port, '127.0.0.1');
          await ready;
        } catch (error) {
          // If listen threw synchronously, observe the wait before close aborts it.
          void ready.catch(() => {});
          if (error.name === 'AbortError') lifetime.signal.throwIfAborted();
          throw error;
        }
        lifetime.signal.throwIfAborted();
        if (host) await host.start({ automatic });
        lifetime.signal.throwIfAborted();
        return studio.server.address();
      })();
      try { return await starting; }
      catch (error) {
        try { await close(); }
        catch (cleanupError) { throw new AggregateError([error, cleanupError], 'PWCE Studio start failed'); }
        throw error;
      }
    }
  };
}
