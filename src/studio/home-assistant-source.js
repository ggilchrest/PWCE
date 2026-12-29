import { randomUUID } from "node:crypto";
import { HomeAssistantAdapter } from "../adapters/home-assistant-adapter.js";
import { ingestObservation } from "../domain/observation-service.js";
import { canReconnect, reconnectDelay } from "../runtime/reconnect-policy.js";
import { writeState } from "../runtime/storage-operations.js";
import { bindSource } from "../runtime/source-readiness.js";

// One independent owner per registered site. Socket readiness is necessary
// but never sufficient to reuse observations from an earlier connection.
export function homeAssistantSource({
  store, config, live, initialSync, entities, retry, transport
}) {
  const { sourceRef } = config;
  const admit = bindSource(store, sourceRef);
  let attempt = 0, retryTimer, current, stopped = false, stopping;
  let status = { status: "configured", reason: "not_synced" };
  let stateRevision = 0;
  const valid = run => !stopped && run === current && !run.signal.aborted;

  function publish(next, reason, lastEventTime) {
    const ticket = ++stateRevision;
    status = { status: next, reason };
    if (next !== "online") admit(null);
    // Both stores serialize writes. A late completion cannot grant readiness.
    return writeState(store, state => {
      const source = state.sources[sourceRef];
      if (!source || source.siteRef !== config.siteRef) throw Error("source_registration_lost");
      Object.assign(source, {
        status: next, lastStatusReason: reason, statusChangedAt: new Date().toISOString(),
        lastEventTime: lastEventTime ?? source.lastEventTime ?? null,
        revision: source.revision + 1
      });
    }).then(() => ticket === stateRevision, () => {
      if (ticket === stateRevision) {
        admit(null);
        status = { status: "degraded", reason: "source_status_write_failed" };
      }
      return false;
    });
  }

  function retire() {
    admit(null);
    current?.abort();
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }

  function schedule(index, callback) {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      callback();
    }, reconnectDelay({ ...retry, attempt: index }));
    retryTimer.unref?.();
  }

  function dropped(run, reason) {
    if (!valid(run)) return;
    retire();
    if (!canReconnect({ attempt, maxAttempts: retry.maxAttempts })) {
      void publish("offline", "reconnect_attempts_exhausted");
      return;
    }
    void publish("degraded", "reconnect_scheduled:" + reason);
    schedule(attempt++, () => connect(true));
  }

  const adapter = new HomeAssistantAdapter({
    ...transport, config,
    onStatus(event) {
      if (stopped || !current) return;
      if (event.status === "degraded" || event.status === "offline") dropped(current, event.reason);
      else if (event.status === "connecting") void publish("degraded", event.reason);
      // The promise is fulfilled only on a matching positive subscription result.
    }
  });

  async function observe(run, observation) {
    if (!valid(run)) return;
    await ingestObservation(store, observation, {
      sourceGeneration: run.generation,
      isCurrent: () => valid(run)
    });
  }

  async function synchronize(run, fetchSnapshot, retries = 0) {
    if (!valid(run)) return;
    try {
      let lastEventTime;
      if (fetchSnapshot) {
        await publish("degraded", live ? "state_resynchronizing" : "state_synchronizing");
        for (const entity of entities) {
          if (!valid(run)) return;
          const observation = await adapter.getState(entity, { signal: run.signal });
          if (!valid(run)) return;
          if (!observation || observation.externalEntityId !== entity) throw Error("missing_state");
          await observe(run, observation);
          if (!lastEventTime || observation.eventTime > lastEventTime) lastEventTime = observation.eventTime;
        }
      }
      if (!valid(run)) return;
      const saved = await publish("online", live ? "live_events_connected" : "state_synced", lastEventTime);
      if (saved && valid(run)) admit(run.generation);
      else if (valid(run)) throw Error("status_not_persisted");
    } catch {
      if (!valid(run)) return;
      void publish("degraded", "source_refresh_failed");
      if (canReconnect({ attempt: retries, maxAttempts: retry.maxAttempts })) {
        schedule(retries, () => void synchronize(run, true, retries + 1));
      }
    }
  }

  async function connect(recovering) {
    if (stopped) return;
    const run = current = Object.assign(new AbortController(), { generation: randomUUID() });
    if (!live) {
      if (!initialSync) return publish("configured", "not_synced");
      return synchronize(run, true);
    }
    try {
      await adapter.subscribeStateChanges(observation => observe(run, observation));
      if (!valid(run)) return;
      attempt = 0;
      await synchronize(run, recovering || initialSync);
    } catch {
      dropped(run, "subscription_failed");
    }
  }

  return {
    adapter, status: () => ({ ...status }),
    start() {
      const task = connect(false);
      // The listener must be usable while a live source is connecting.
      if (!live) return task;
    },
    stop() {
      if (stopped) return stopping;
      stopped = true;
      retire();
      adapter.close();
      stopping = publish("offline", "studio_stopped");
      return stopping;
    }
  };
}
