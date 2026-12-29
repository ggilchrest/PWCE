import { createHash } from "node:crypto";
import { assertRef } from "../domain/identity.js";

const bindingKeys = ["externalEntityId", "property", "siteRef", "sourceRef"];
const ruleKeys = [...bindingKeys, "freshnessMs"].sort();
const maxBindings = 128;
const key = entry => JSON.stringify(bindingKeys.map(name => entry[name]));

function entries(input, fallback, description) {
  if (input === undefined) return fallback;
  if (typeof input !== "string" || Buffer.byteLength(input) > 65536) throw Error("Invalid " + description);
  try { return JSON.parse(input); } catch { throw Error("Invalid " + description); }
}

// One declared state projection per selected Home Assistant entity. An exact
// match on all four fields is required to attach a source lifetime.
export function studioSources({ configs, entityId, env, bindings, freshnessRules }) {
  const sources = new Map();
  for (const { sourceRef, siteRef } of configs) {
    assertRef(siteRef, "siteRef");
    assertRef(sourceRef, "sourceRef");
    if (sources.has(sourceRef)) throw Error("Duplicate source binding");
    sources.set(sourceRef, { siteRef, selected: new Map() });
  }
  if (bindings === undefined) bindings = entries(env.PWCE_STUDIO_BINDINGS,
    configs.map(({ sourceRef, siteRef }) => ({ siteRef, sourceRef, externalEntityId: entityId, property: "state" })), "source binding");
  if (freshnessRules === undefined) freshnessRules = entries(env.PWCE_HA_FRESHNESS_RULES, [], "source freshness policy");

  function validate(list, fields, description) {
    const invalid = () => { throw Error("Invalid or ambiguous " + description); };
    if (!Array.isArray(list) || list.length > maxBindings) invalid();
    const seen = new Set();
    for (const row of list) {
      if (!row || typeof row !== "object" || Object.keys(row).sort().join(",") !== fields.join(",") ||
        !sources.has(row.sourceRef) || sources.get(row.sourceRef).siteRef !== row.siteRef ||
        typeof row.externalEntityId !== "string" || row.externalEntityId.length > 128 ||
        !/^[a-z0-9_]+\.[a-z0-9_]+$/.test(row.externalEntityId) ||
        typeof row.property !== "string" || !/^[a-z][a-z0-9._-]{0,63}$/.test(row.property) ||
        seen.has(key(row))) invalid();
      seen.add(key(row));
    }
  }
  validate(bindings, bindingKeys, "source binding");
  validate(freshnessRules, ruleKeys, "source freshness policy");
  const durations = new Map();
  for (const rule of freshnessRules) {
    if (!Number.isSafeInteger(rule.freshnessMs) || rule.freshnessMs < 1 || rule.freshnessMs > 86_400_000) {
      throw Error("Invalid source freshness duration");
    }
    durations.set(key(rule), rule.freshnessMs);
  }
  for (const binding of bindings) {
    const target = sources.get(binding.sourceRef);
    if (target.selected.has(binding.externalEntityId)) throw Error("Ambiguous source binding");
    target.selected.set(binding.externalEntityId, Object.freeze({
      property: binding.property, freshnessMs: durations.get(key(binding)) ?? null
    }));
  }
  for (const source of sources.values()) {
    if (!source.selected.size) throw Error("Missing source binding");
    const canonical = [...source.selected].sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1);
    const digest = createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
    source.configurationVersion = "studio-source.v1." + digest;
    source.entities = canonical.map(([entity]) => entity);
    source.mapping = entity => source.selected.get(entity);
  }
  return sources;
}
