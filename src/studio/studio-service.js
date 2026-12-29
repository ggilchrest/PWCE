import { studioSources } from "../config/studio-sources.js";
import { HomeAssistantActionTarget } from "../actions/home-assistant-target.js";
import { ActionService } from "../actions/action-service.js";
import { ApprovalService } from "../actions/approval-service.js";
import { homeAssistantConfigFromEnv, resolveSecretReference } from "../config/home-assistant-config.js";
import { ensureRegistration } from "../runtime/studio-registration.js";
import { readHomeAssistantTimeoutConfig, readReconnectConfig } from "../runtime/reconnect-policy.js";
import { homeAssistantSource } from "./home-assistant-source.js";

const DEFAULT_ENTITY = "light.kitchen_lights";

export async function createStudioService({ store, env = process.env, fetchImpl = globalThis.fetch, websocketFactory, bindings, freshnessRules } = {}) {
  const siteRef = "home.one", sourceRef = "ha.home.one";
  const entityId = env.PWCE_STUDIO_ENTITY ?? DEFAULT_ENTITY;
  const liveEffectsEnabled = env.PWCE_ENABLE_LIVE_EFFECTS === "true";
  const retry = readReconnectConfig(env);
  const transport = {
    resolveToken: ref => resolveSecretReference(ref, env), fetchImpl, websocketFactory,
    ...readHomeAssistantTimeoutConfig(env)
  };
  const suffixes = Object.keys(env).map(key => /^PWCE_HA_URL_(.+)$/.exec(key)?.[1])
    .filter(suffix => suffix && env["PWCE_HA_TOKEN_REF_" + suffix] && env["PWCE_HA_URL_" + suffix]).sort();
  const configs = suffixes.map(suffix => homeAssistantConfigFromEnv(env, suffix));
  if (new Set(configs.map(config => config.siteRef)).size !== configs.length) throw Error("duplicate_site_binding");
  const profiles = studioSources({ configs, entityId, env, bindings, freshnessRules });
  const owners = new Map();
  if (!profiles.has(sourceRef)) await ensureRegistration(store, { siteRef, sourceRef });
  try {
    for (const config of configs) {
      const { entities, mapping, configurationVersion } = profiles.get(config.sourceRef);
      await ensureRegistration(store, { siteRef: config.siteRef, sourceRef: config.sourceRef, configurationVersion });
      const owner = homeAssistantSource({
        store, config, entities, transport: { ...transport, mapping }, retry,
        live: env.PWCE_STUDIO_LIVE_EVENTS !== "false",
        initialSync: env.PWCE_STUDIO_SYNC_ON_START !== "false"
      });
      owners.set(config.siteRef, owner);
      await owner.start();
    }
  } catch (error) {
    await Promise.all([...owners.values()].map(owner => owner.stop()));
    throw error;
  }
  const adapter = owners.get(siteRef)?.adapter ?? null;
  const approvalService = new ApprovalService({ store });
  const actionService = adapter
    ? new ActionService({ store, target: new HomeAssistantActionTarget({ adapter }), approvalService, liveEffectsEnabled })
    : null;
  let closing;
  return {
    siteRef, sourceRef, entityId,
    siteRefs: [...new Set([siteRef, ...owners.keys()])],
    bindingsFor: site => {
      const profile = profiles.get("ha." + site);
      if (!profile) return [];
      return profile.entities.map(externalEntityId => ({ externalEntityId, property: profile.mapping(externalEntityId).property }));
    },
    runtimeStatus: (site = siteRef) => closing ? { status: "offline", reason: "studio_stopped" }
      : owners.get(site)?.status() ?? { status: "offline", reason: "home_assistant_not_configured" },
    adapter, actionService, approvalService, liveEffectsEnabled,
    stop() {
      return closing ??= Promise.all([...owners.values()].map(owner => owner.stop()));
    }
  };
}
