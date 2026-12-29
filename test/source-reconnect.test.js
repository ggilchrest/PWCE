import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { createStudioService } from "../src/studio/studio-service.js";
import { StateStore, emptyState } from "../src/runtime/state-store.js";
import { getCurrent } from "../src/domain/observation-service.js";

const primary = "ha.home.one";
const person = "person.fixture";
const state = (value, seconds) => ({ entity_id: person, state: value, last_updated: new Date(seconds * 1000).toISOString() });

async function fixture(t, env = {}, fetchImpl = () => { throw Error("no snapshot expected"); }) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const store = new StateStore({ state: emptyState() });
  const sockets = [];
  const service = await createStudioService({
    store, fetchImpl,
    env: {
      PWCE_HA_URL_HOME_ONE: "http://fixture.invalid",
      PWCE_HA_TOKEN_REF_HOME_ONE: "env://FIXTURE", FIXTURE: "fixture",
      PWCE_STUDIO_ENTITY: person, PWCE_STUDIO_SYNC_ON_START: "false",
      PWCE_HA_RECONNECT_INITIAL_MS: "10", PWCE_HA_RECONNECT_MAX_MS: "20",
      PWCE_HA_RECONNECT_MAX_ATTEMPTS: "2", PWCE_HA_WEBSOCKET_TIMEOUT_MS: "500",
      ...env
    },
    websocketFactory(url) {
      const socket = {
        url, sent: [], closed: 0,
        send(frame) { this.sent.push(JSON.parse(frame)); },
        close() { this.closed++; },
        message(frame) { return this.onmessage({ data: JSON.stringify(frame) }); },
        async auth() {
          await this.message({ type: "auth_required" });
          await this.message({ type: "auth_ok" });
          this.id = this.sent.at(-1).id;
          assert.ok(Number.isInteger(this.id));
        },
        async ack(success = true, id = this.id) {
          await this.message({ type: "result", id, success });
          await tick();
        },
        event(value, seconds, id = this.id) {
          return this.message({ type: "event", id, event: { event_type: "state_changed", data: { new_state: state(value, seconds) } } });
        }
      };
      sockets.push(socket);
      return socket;
    }
  });
  t.after(async () => { await service.stop(); await tick(); await store.close?.(); });
  await tick();
  return {
    store, service, sockets,
    source: async (ref = primary) => (await store.load()).sources[ref],
    advance: async ms => { t.mock.timers.tick(ms); await tick(); }
  };
}

test("primary accepts only matching subscription, retires old callbacks and reconnects once after a drop", async t => {
  const { service, source, store, sockets, advance } = await fixture(t, {}, async () => Response.json(state("away", 10)));
  const first = sockets[0];
  await first.auth();
  await first.ack(true, first.id + 1);
  assert.notEqual(service.runtimeStatus().status, "online");
  assert.notEqual((await source()).status, "online");
  await first.event("before-ack", 30);
  await first.ack();
  assert.equal(service.runtimeStatus().reason, "live_events_connected");
  await first.event("other", 30, first.id + 1);
  assert.equal((await store.load()).observations.length, 0);
  const old = { error: first.onerror, close: first.onclose, message: first.onmessage };
  old.close();
  assert.notEqual(service.runtimeStatus().status, "online");
  old.error();
  old.close();
  await tick();
  assert.notEqual((await source()).status, "online");
  await advance(9);
  assert.equal(sockets.length, 1);
  await advance(1);
  assert.equal(sockets.length, 2);
  const second = sockets[1];
  await second.auth();
  await second.ack();
  await second.event("shop", 20);
  await old.message({ data: JSON.stringify({ type: "event", id: first.id, event: { event_type: "state_changed", data: { new_state: state("home", 40) } } }) });
  old.close();
  await advance(25);
  assert.equal(sockets.length, 2);
  assert.equal((await source()).status, "online");
  assert.equal((await getCurrent(store, { siteRef: "home.one", externalEntityId: person, property: "state" })).value, "shop");
});

test("negative subscription and timeout preserve the retry budget through auth and stop on exhaustion", async t => {
  const { service, sockets, advance, source } = await fixture(t);
  await sockets[0].auth();
  await sockets[0].ack(false);
  await advance(10);
  assert.equal(sockets.length, 2);
  await sockets[1].auth();
  await advance(500);
  await advance(19);
  assert.equal(sockets.length, 2);
  await advance(1);
  assert.equal(sockets.length, 3);
  await sockets[2].message({ type: "auth_invalid" });
  await advance(1000);
  assert.equal(sockets.length, 3);
  assert.equal((await source()).status, "offline");
  assert.equal(service.runtimeStatus().reason, "reconnect_attempts_exhausted");
});

test("a retired primary never takes the secondary offline and stop cancels pending retries", async t => {
  const { service, sockets, advance, source } = await fixture(t, {
    PWCE_HA_URL_HOME_TWO: "http://two.invalid", PWCE_HA_TOKEN_REF_HOME_TWO: "env://FIXTURE"
  });
  for (const s of sockets) { await s.auth(); await s.ack(); }
  sockets[0].onerror();
  await tick();
  assert.equal((await source("ha.home.two")).status, "online");
  await service.stop();
  await service.stop();
  await advance(1000);
  assert.equal(sockets.length, 2);
  assert.equal((await source("ha.home.two")).status, "offline");
  assert.equal(service.runtimeStatus().reason, "studio_stopped");
});

test("late snapshot cannot replace newer event and shutdown aborts resync", async t => {
  const reads = [];
  const { service, sockets, store, advance } = await fixture(t, {}, (_url, { signal }) => new Promise((resolve, reject) => {
    reads.push({ signal, resolve });
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  async function cycle() {
    const last = sockets.at(-1);
    await last.auth(); await last.ack();
    last.onclose(); await tick(); await advance(10);
  }
  await cycle();
  await sockets[1].auth(); await sockets[1].ack();
  assert.equal(reads.length, 1);
  await sockets[1].event("shop", 80);
  reads[0].resolve(Response.json(state("away", 40)));
  await tick();
  const current = await getCurrent(store, { siteRef: "home.one", externalEntityId: person, property: "state" });
  assert.equal(current.value, "shop");
  sockets[1].onclose(); await tick(); await advance(10);
  await sockets[2].auth(); await sockets[2].ack();
  await service.stop();
  assert.equal(reads[1].signal.aborted, true);
  await advance(500);
  assert.deepEqual(service.runtimeStatus(), { status: "offline", reason: "studio_stopped" });
});

test("the last live state is unavailable from the instant of disconnect until a successful resync", async t => {
  let reads = 0;
  const { service, sockets, advance, store } = await fixture(t, {}, async () =>
    ++reads === 1 ? new Response("", { status: 503 }) : Response.json(state("home", 12)));
  const read = () => getCurrent(store, { siteRef: "home.one", externalEntityId: person, property: "state" });
  await sockets[0].auth();
  await sockets[0].ack();
  await sockets[0].event("shop", 10);
  assert.equal((await read()).value, "shop");
  sockets[0].onclose();
  assert.equal((await read()).value, undefined);
  await advance(10);
  await sockets[1].auth();
  await sockets[1].ack();
  assert.equal(service.runtimeStatus().reason, "source_refresh_failed");
  assert.equal((await read()).value, undefined);
  await advance(10);
  assert.equal((await read()).value, "home");
  assert.equal(sockets.length, 2);
  await service.stop();
  assert.equal((await read()).value, undefined);
  assert.equal((await store.load()).observations.length, 2);
});

test("a snapshot cannot report a live subscription during authentication or a refused subscribe", async t => {
  let calls = 0;
  const { service, sockets, advance, source } = await fixture(t, { PWCE_STUDIO_SYNC_ON_START: "true" }, async () => {
    calls++;
    return Response.json(state("home", 1));
  });
  assert.notEqual(service.runtimeStatus().status, "online");
  await sockets[0].auth();
  assert.notEqual((await source()).status, "online");
  await sockets[0].ack(false);
  assert.equal(calls, 0);
  await advance(10);
  await sockets[1].auth();
  await sockets[1].ack();
  assert.equal(calls, 1);
  assert.equal(service.runtimeStatus().status, "online");
});

test("unconfirmed health write cannot reopen authority to read a prior source generation", async t => {
  const { service, sockets, store } = await fixture(t);
  await sockets[0].auth();
  await sockets[0].ack();
  await sockets[0].event("shop", 10);
  const original = store.transaction;
  store.transaction = async () => { throw Error("synthetic unavailable store"); };
  sockets[0].onerror();
  await tick();
  assert.equal(service.runtimeStatus().reason, "source_status_write_failed");
  assert.equal((await getCurrent(store, { siteRef: "home.one", externalEntityId: person, property: "state" })).value, undefined);
  store.transaction = original;
});
