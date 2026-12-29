import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { createStudioService } from "../src/studio/studio-service.js";
import { StateStore, emptyState } from "../src/runtime/state-store.js";
import { GatewayService } from "../src/gateway/gateway-service.js";
import { getCurrent } from "../src/domain/observation-service.js";

const env = {
  PWCE_HA_URL_HOME_ONE: "http://one.invalid", PWCE_HA_TOKEN_REF_HOME_ONE: "env://FIXTURE",
  FIXTURE: "synthetic", PWCE_STUDIO_ENTITY: "person.fixture", PWCE_STUDIO_LIVE_EVENTS: "false"
};
const input = { siteRef: "home.one", externalEntityId: "person.fixture", property: "state" };
const binding = { ...input, sourceRef: "ha.home.one" };
const rule = { ...binding, freshnessMs: 5000 };
const instant = Date.parse("2026-12-01T09:00:00Z");
const reading = (entity_id, value = "shop", at = instant) => ({ entity_id, state: value, last_updated: new Date(at).toISOString() });
const fetchImpl = async url => Response.json(reading(new URL(url).pathname.split("/").at(-1)));

async function fixture(t, backend, options = {}) {
  const scratch = await mkdtemp(join(tmpdir(), "pwce-location-"));
  const store = new StateStore({ backend, ...(backend === "sqlite" ? { path: join(scratch, "state.sqlite") } : {}), state: emptyState() });
  const studio = await createStudioService({ store, env, fetchImpl, freshnessRules: [rule], ...options });
  let now = instant;
  const gateway = new GatewayService({ store, clock: () => new Date(now) });
  const auth = { principalRef: "agent.fixture", token: randomUUID(), siteRefs: ["home.one"] };
  gateway.registerPrincipal(auth);
  const { authorityContextRef } = gateway.issueAuthorityContext(auth);
  const request = (op, extra) => gateway.requestAuthenticated({ operation: op, token: auth.token, authorityContextRef, ...extra });
  const query = (mode, extra) => request("context.query", { ...input, mode, allowStale: false, maxAgeMs: 30000, ...extra });
  t.after(async () => { gateway.close(); await studio.stop(); await store.close?.(); await rm(scratch, { recursive: true, force: true }); });
  return { store, studio, request, query, advance: ms => { now = instant + ms; } };
}

for (const backend of ["json", "sqlite"]) {
  test(backend + ": source policy and consumer age limits are independent and inclusive", async t => {
    const { advance, query, store, studio, request } = await fixture(t, backend);
    advance(5000);
    const result = await query("current");
    assert.equal(result.freshnessMs, 5000);
    assert.equal(result.freshnessState, "current");
    assert.equal(result.eventTime, new Date(instant).toISOString());
    assert.equal(result.value, "shop");
    assert.equal(Object.hasOwn(result, "sourceGeneration"), false);
    assert.equal((await query("current", { maxAgeMs: 4999 })).value, undefined);
    advance(5001);
    for (const mode of ["current", "explain"]) {
      const old = await query(mode);
      assert.equal(old.freshnessState, "stale");
      assert.equal(old.value, undefined);
      assert.equal(old.freshnessAccepted, true, "caller age still accepts it");
    }
    const state = await store.load();
    const version = state.observations[0].provenance.configurationVersion;
    assert.notEqual(version, "1.0.0");
    assert.equal(version, state.sources[binding.sourceRef].configurationVersion);
    await studio.stop();
    assert.equal((await query("current")).value, undefined);
    assert.equal((await request("context.getPreparedInputs", {siteRef: input.siteRef})).inputs[0].value, undefined);
    const next = await createStudioService({ store, env, fetchImpl, freshnessRules: [] });
    try {
      const restored = await query("current");
      assert.equal(restored.freshnessState, "unknown");
      const rows = (await store.load()).observations;
      assert.equal(rows[0].payload.freshnessMs, 5000);
      assert.equal(rows.at(-1).payload.freshnessMs, null);
      assert.notEqual(rows.at(-1).provenance.configurationVersion, version);
    } finally { await next.stop(); }
  });

  test(backend + ": a rule qualifies only one property of one source, health is site-filtered", async t => {
    const second = { ...binding, siteRef: "home.two", sourceRef: "ha.home.two" };
    const device = { ...binding, externalEntityId: "device_tracker.fixture" };
    const { request, store } = await fixture(t, backend, {
      freshnessRules: undefined,
      env: { ...env, PWCE_HA_URL_HOME_TWO: "http://two.invalid", PWCE_HA_TOKEN_REF_HOME_TWO: "env://FIXTURE",
        PWCE_STUDIO_BINDINGS: JSON.stringify([binding, second, device]), PWCE_HA_FRESHNESS_RULES: JSON.stringify([rule]) }
    });
    const health = await request("health.get");
    assert.equal(health.sourceCount, 1);
    assert.equal(health.sources.length, 1);
    assert.equal(JSON.stringify(health).includes("home.two"), false);
    const read = b => getCurrent(store, { ...b, now: () => new Date(instant + 1000) });
    assert.equal((await read(binding)).freshnessState, "current");
    assert.equal((await read(second)).freshnessState, "unknown");
    assert.equal((await read(device)).freshnessState, "unknown");
    await assert.rejects(request("context.query", { ...input, siteRef: "home.two", mode: "current" }), /outside/);
  });
}

test("invalid rules or ambiguous bindings fail before source observation", async () => {
  const store = new StateStore({ state: emptyState() });
  const bad = [null, [], { ...rule, property: "*" }, { ...rule, sourceRef: "ha.wrong" }, { ...rule, siteRef: "other" },
    { ...rule, externalEntityId: "person.*" }, { ...rule, ms: 2 }, ...[null, 0, -1, "5", 1.5, Infinity, 86400001].map(freshnessMs => ({ ...rule, freshnessMs }))];
  for (const freshnessRules of [...bad.map(v => [v]), [rule, rule], null, "not a list"]) {
    await assert.rejects(createStudioService({ store, env, fetchImpl, freshnessRules }), /freshness/);
  }
  for (const bindings of [[binding,binding], [{...binding,externalEntityId:"*"}], [{...binding, property:"zone"},binding]]) {
    await assert.rejects(createStudioService({ store, env, fetchImpl, bindings }), /binding/);
  }
  assert.equal((await store.load()).observations.length, 0);
});

test("configured live event and snapshot use the same rule and only selected entities", async t => {
  let socket;
  const { store, query } = await fixture(t, "json", {
    env: {...env, PWCE_STUDIO_LIVE_EVENTS: "true"},
    websocketFactory: () => socket = { send() {}, close() {} }
  });
  const receive = frame => socket.onmessage({data: JSON.stringify(frame)});
  await receive({ type: "auth_ok" });
  await receive({ type: "result", id: 1, success: true });
  await tick();
  const send = new_state => receive({ type: "event", id: 1, event: {event_type: "state_changed", data: {new_state}} });
  await send(reading("person.someone_else"));
  await send(reading(input.externalEntityId, "garage"));
  const rows = (await store.load()).observations;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(o => o.payload.freshnessMs), [5000,5000]);
  assert.equal((await query("current")).knowledgeState, "conflicted");
});

test("a future observation never proves present location", async t => {
  const { query, advance } = await fixture(t, "json");
  advance(-1000);
  const current = await query("current");
  assert.equal(current.freshnessState, "unknown");
  assert.equal(current.value, undefined);
  assert.notEqual(current.knowledgeState, "current");
});

test("a rule on a different property never makes the active binding fresh", async t => {
  const { query } = await fixture(t, "json", { freshnessRules: [{ ...rule, property: "zone" }] });
  const current = await query("current");
  assert.equal(current.freshnessState, "unknown");
  assert.equal(current.freshnessMs, null);
});
