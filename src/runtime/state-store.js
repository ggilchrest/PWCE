import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { SQLiteStateStore } from './sqlite-state-store.js';

export const CURRENT_STATE_VERSION = 1;

export function emptyState() {
  return {
    schemaVersion: CURRENT_STATE_VERSION,
    worldRef: "world.personal.v1",
    revision: 0,
    sites: {},
    sources: {},
    entities: {},
    observations: [],
    idempotencyKeys: {},
    projections: {},
    actions: {},
    approvals: {},
    studioAuth: null,
    audit: []
  };
}

export function migrateState(input) {
  if (!input || typeof input !== "object") throw new Error("state must be an object");
  if (input.schemaVersion === CURRENT_STATE_VERSION) return input;
  if (input.schemaVersion === undefined || input.schemaVersion === 0) {
    return { ...emptyState(), ...input, schemaVersion: CURRENT_STATE_VERSION, sites: input.sites ?? {}, sources: input.sources ?? {}, entities: input.entities ?? {}, observations: input.observations ?? [], idempotencyKeys: input.idempotencyKeys ?? {}, projections: input.projections ?? {}, actions: input.actions ?? {}, approvals: input.approvals ?? {}, studioAuth: input.studioAuth ?? null, audit: input.audit ?? [] };
  }
  throw new Error(`unsupported state schema version: ${input.schemaVersion}`);
}

export class StateStore {
  #path;
  #state;
  #readOnly;
  #listeners = new Set();
  #transactionQueue = Promise.resolve();

  constructor({ path, state, backend = process.env.PWCE_STORAGE_BACKEND, ...options } = {}) {
    if (backend === 'sqlite') return new SQLiteStateStore({ path, state, ...options });
    if (!path && !state) throw new Error("StateStore requires path or state");
    this.#path = path;
    this.#readOnly = options.readOnly === true;
    this.#state = state ? migrateState(structuredClone(state)) : null;
  }

  async load() {
    if (this.#path && existsSync(`${this.#path}.sqlite-migrated.json`)) throw new Error('state_json_already_migrated');
    if(this.#path && existsSync(this.#path+'.migration.lock'))throw new Error('state_json_migration_fenced');
    if(this.#path && existsSync(join(dirname(this.#path),"restore-quarantine.json")))throw new Error("Restored PWCE custody is quarantined; review fresh authority and source bindings before live use");
    if (this.#state) return structuredClone(this.#state);
    try {
      this.#state = migrateState(JSON.parse(await readFile(this.#path, "utf8")));
    } catch (error) {
      if (error.code !== "ENOENT" || this.#readOnly) throw error;
      this.#state = emptyState();
      await this.save();
    }
    return structuredClone(this.#state);
  }

  async save() {
    if (this.#readOnly) throw new Error("JSON state is read-only");
    if (!this.#state) throw new Error("state is not loaded");
    await this.#persist(this.#state);
  }

  async #persist(state) {
    if (!this.#path) return;
    if (existsSync(`${this.#path}.migration.lock`) || existsSync(`${this.#path}.sqlite-migrated.json`)) throw new Error('state_json_migration_fenced');
    await mkdir(dirname(this.#path), { recursive: true });
    const temporaryPath = `${this.#path}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    if (existsSync(`${this.#path}.migration.lock`) || existsSync(`${this.#path}.sqlite-migrated.json`)) throw new Error('state_json_migration_fenced');
    await rename(temporaryPath, this.#path);
  }

  subscribe(listener) {
    if (typeof listener !== "function") throw new Error("state listener must be a function");
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  transaction(mutator, { returnState = true } = {}) {
    if (this.#readOnly) return Promise.reject(new Error("JSON state is read-only"));
    const operation = this.#transactionQueue.then(async () => {
      const state = await this.load();
      const next = structuredClone(state);
      const result = await mutator(next);
      next.revision += 1;
      const committed = migrateState(structuredClone(next));
      await this.#persist(committed);
      this.#state = committed;
      const notifications = [];
      for (const listener of this.#listeners) {
        try { const notification = listener(structuredClone(this.#state), structuredClone(result), structuredClone(state)); if (notification?.then) notifications.push(notification); } catch { /* Observers cannot roll back a committed state change. */ }
      }
      return { outcome: returnState ? { result: structuredClone(result), state: structuredClone(this.#state) } : { result: structuredClone(result) }, notifications };
    });
    this.#transactionQueue = operation.catch(() => undefined);
    // Observers may enqueue a durable follow-up. Wait outside the writer turn,
    // so an observer's transaction cannot deadlock behind its own publisher.
    return operation.then(async ({ outcome, notifications }) => { await Promise.all(notifications); return outcome; });
  }
}
