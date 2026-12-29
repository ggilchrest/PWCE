import { setImmediate as yieldToIO } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, statSync, lstatSync, openSync, readSync, closeSync } from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';
import { emptyState, migrateState } from './state-store.js';
import { collectionDraft } from './sqlite-draft.js';

export const SQLITE_SCHEMA_VERSION = 1;
const APPLICATION_ID = 0x50574345;
const collections = ['sites', 'sources', 'entities', 'observations', 'idempotencyKeys', 'projections', 'actions', 'approvals', 'audit'];
const arrays = new Set(['observations', 'audit']);
const material = new Set(['sites', 'sources', 'entities', 'observations', 'projections']);
const decode = row => row ? JSON.parse(row.json) : undefined;
const failure = code => Object.assign(new Error(code), { code });
const historyJSON = o => JSON.stringify({ recordId: o?.recordId, eventTime: o?.eventTime, value: o?.payload?.value, quality: o?.payload?.quality, freshnessMs: o?.payload?.freshnessMs, recordedAt: o?.recordedAt, sourceId: o?.sourceId });
const detach = value => {
  if (value === undefined) return undefined;
  try { return structuredClone(value); }
  catch (error) { if (error.name !== 'DataCloneError') throw error; return JSON.parse(JSON.stringify(value)); }
};
const require = createRequire(import.meta.url);
const OWNED_RESTORE_STATE = Symbol('owned restore JSON state');

export class SQLiteStateStore {
  #db; #path; #token = randomUUID(); #queue = Promise.resolve(); #closed = false; #closing = false; #closePromise;
  #listeners = new Set(); #commitListeners = new Set(); #eventClock;
  #statements = new Map(); #historyDigests = new Map(); #pageBoundaries = new Map(); #materialDigest; #prefix; #prefixCount = 0;
  #yieldAt = 0;
  #pending = 0; #maxPending; #beforeCommit; #afterCommit; #readOnly; #recoveryRequired;
  #metrics = { commits: 0, rowsRead: 0, rowsWritten: 0, logicalBytesWritten: 0, walAppendBytes: 0, peakQueueDepth: 0 };

  // Only the restore parser owns a detached, plain JSON World with no caller
  // aliases. Import is synchronous, serializes every row, and retains no
  // references to that World. The ordinary constructor still detaches input.
  static fromOwnedRestoreState(path, state) {
    return new SQLiteStateStore({ path, state }, OWNED_RESTORE_STATE);
  }

  constructor({ path = ':memory:', state, maxPending = 256, checkpointPages = 1000, beforeCommit, afterCommit, readOnly = false } = {}, ownership) {
    if (!Number.isSafeInteger(maxPending) || maxPending < 1 || !Number.isSafeInteger(checkpointPages) || checkpointPages < 0) throw new Error('invalid SQLite writer configuration');
    this.#maxPending = maxPending; this.#beforeCommit = beforeCommit; this.#afterCommit = afterCommit; this.#readOnly = readOnly;
    this.#path = path === ':memory:' ? path : resolve(path);
    try {
      if (this.#path !== ':memory:') {
        mkdirSync(dirname(this.#path), { recursive: true });
        this.#path = join(realpathSync(dirname(this.#path)), basename(this.#path));
        this.#quarantine();
        // A dangling symlink exists as a directory entry even if its target does not.
        const info = lstatSync(this.#path, { throwIfNoEntry: false });
        if (info) {
          if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw failure('state_regular_file_required');
          const fd = openSync(this.#path, 'r'), header = Buffer.alloc(16);
          try { readSync(fd, header, 0, 16, 0); } finally { closeSync(fd); }
          if (header.toString() !== 'SQLite format 3\0') throw failure('state_json_migration_required');
        }
      }
      const { DatabaseSync } = require('node:sqlite');
      this.#db = new DatabaseSync(this.#path, { readOnly });
      const version = this.#db.prepare('PRAGMA user_version').get().user_version;
      if (version !== 0 && version !== SQLITE_SCHEMA_VERSION) throw failure('unsupported_sqlite_schema_version');
      const application = this.#db.prepare('PRAGMA application_id').get().application_id;
      if (version && application !== APPLICATION_ID || !version && this.#db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='table'").get().count) throw failure('state_database_identity_mismatch');
      if (readOnly) {
        if (state !== undefined || version !== SQLITE_SCHEMA_VERSION) throw failure('unsupported_sqlite_schema_version');
        return;
      }
      const owned = ownership === OWNED_RESTORE_STATE;
      const privateStage = owned && version === 0;
      // A newly created, unpublished restore database has no readers. A
      // FULL-synchronous rollback journal avoids writing the entire new
      // database to WAL and then copying it during its first checkpoint.
      // The public writer/control constructor retains its ordinary WAL path.
      if (privateStage) {
        this.#db.exec('PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA journal_mode=DELETE;');
        if (this.#db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' || this.#db.prepare('PRAGMA synchronous').get().synchronous !== 2) throw failure('restore_stage_journal_mode');
      } else {
        this.#db.exec('PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL;');
        this.#db.exec(`PRAGMA wal_autocheckpoint=${checkpointPages}`);
      }
      if (version === 0) {
        this.#db.exec('BEGIN IMMEDIATE; CREATE TABLE custody_owner (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL, token TEXT NOT NULL) STRICT; CREATE TABLE metadata (key TEXT PRIMARY KEY, position INTEGER NOT NULL, json TEXT NOT NULL) STRICT; CREATE TABLE durable_events (sequence INTEGER PRIMARY KEY, event_id TEXT UNIQUE NOT NULL, json TEXT NOT NULL) STRICT;');
        for (const table of collections) this.#db.exec(`CREATE TABLE ${table} (key TEXT PRIMARY KEY, position INTEGER NOT NULL UNIQUE, json TEXT NOT NULL, site_ref TEXT, entity_ref TEXT, property TEXT, event_time TEXT, record_id TEXT, kind TEXT, request_key TEXT, principal_ref TEXT${table === 'observations' ? ',fingerprint_json TEXT NOT NULL' : ''}) STRICT;`);
        this.#db.exec('CREATE UNIQUE INDEX observation_identity ON observations(record_id); CREATE INDEX observation_history ON observations(site_ref, entity_ref, property, event_time, position); CREATE INDEX observation_latest ON observations(entity_ref, property, event_time, position); CREATE INDEX projection_site ON projections(site_ref, position); CREATE INDEX source_site ON sources(site_ref, position); CREATE INDEX entity_site ON entities(site_ref, position); CREATE INDEX action_request ON actions(request_key, position); CREATE INDEX approval_request ON approvals(principal_ref, request_key, position); CREATE INDEX approval_site ON approvals(site_ref,key); CREATE INDEX audit_kind ON audit(kind, position);');
        this.#import(state === undefined ? emptyState() : migrateState(owned ? state : detach(state)), owned);
        this.#statement('INSERT INTO custody_owner VALUES (1,?,?)').run(process.pid, this.#token);
        this.#db.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${SQLITE_SCHEMA_VERSION}; COMMIT;`);
        if (privateStage) {
          // The import is committed before the transition. No validated
          // receipt or published path exists yet. Restore ordinary WAL
          // settings before the independent snapshot reader can open it.
          this.#db.exec('PRAGMA journal_mode=WAL;');
          this.#db.exec(`PRAGMA wal_autocheckpoint=${checkpointPages}`);
          if (this.#db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal' || this.#db.prepare('PRAGMA synchronous').get().synchronous !== 2 || this.#db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint !== checkpointPages) throw failure('restore_stage_journal_mode');
        }
      } else {
        if (state !== undefined) throw failure('state_already_exists');
        this.#db.exec('BEGIN IMMEDIATE');
        try {
          const owner = this.#db.prepare('SELECT pid FROM custody_owner WHERE id=1').get();
          if (owner) {
            try { process.kill(owner.pid, 0); throw failure('state_writer_active'); }
            catch (error) { if (error.code !== 'ESRCH') throw error.code === 'EPERM' ? failure('state_writer_active') : error; }
          }
          this.#db.prepare('INSERT INTO custody_owner VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET pid=excluded.pid,token=excluded.token').run(process.pid, this.#token);
          this.#db.exec('COMMIT');
        } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
      }
    } catch (error) {
      try { this.#db?.close(); } catch {}
      throw error;
    }
  }

  #quarantine() {
    if (this.#path !== ':memory:' && existsSync(this.#path+'.migration.lock')) throw failure('state_publication_pending');
    if (this.#path !== ':memory:' && existsSync(join(dirname(this.#path), 'restore-quarantine.json'))) throw failure('restore_quarantined');
    if (this.#path !== ':memory:' && existsSync(`${this.#path}.rolled-back.json`)) throw failure('state_rolled_back');
  }
  #assertOpen(queued = false) { if (this.#closed || this.#closing && !queued) throw failure('state_store_closed'); if (this.#recoveryRequired) throw Object.assign(failure('state_recovery_required'),{statusCode:503,cause:this.#recoveryRequired}); this.#quarantine(); }
  #statement(sql) { if (!this.#statements.has(sql)) this.#statements.set(sql, this.#db.prepare(sql)); return this.#statements.get(sql); }
  #all(sql, ...args) { const rows = this.#statement(sql).all(...args); this.#metrics.rowsRead += rows.length; return rows; }
  #get(sql, ...args) { const row = this.#statement(sql).get(...args); if (row) this.#metrics.rowsRead++; return row; }
  #raw(table, key) { return this.#get(`SELECT json FROM ${table} WHERE key=?`, String(key))?.json; }
  #put(table, key, position, json) {
    const value = JSON.parse(json), payload = value?.payload;
    const observation = table === 'observations';
    const args = [String(key), position, json, payload?.siteRef ?? value?.siteRef ?? null, payload?.entityRef ?? value?.entityRef ?? null, payload?.property ?? value?.property ?? null, value?.eventTime ?? null, observation ? value?.recordId ?? null : null, value?.type ?? null, value?.idempotencyKey ?? value?.requestKey ?? null, value?.principalRef ?? null];
    if (observation) args.push(historyJSON(value));
    this.#statement(`INSERT INTO ${table} (key,position,json,site_ref,entity_ref,property,event_time,record_id,kind,request_key,principal_ref${observation ? ',fingerprint_json' : ''}) VALUES (?,?,?,?,?,?,?,?,?,?,?${observation ? ',?' : ''}) ON CONFLICT(key) DO UPDATE SET position=excluded.position,json=excluded.json,site_ref=excluded.site_ref,entity_ref=excluded.entity_ref,property=excluded.property,event_time=excluded.event_time,record_id=excluded.record_id,kind=excluded.kind,request_key=excluded.request_key,principal_ref=excluded.principal_ref${observation ? ',fingerprint_json=excluded.fingerprint_json' : ''}`).run(...args);
  }
  #import(state, owned = false) {
    if (!state || state.schemaVersion !== 1 || typeof state.worldRef !== 'string' || !Number.isSafeInteger(state.revision) || state.revision < 0) throw failure('invalid_state');
    Object.entries(state).forEach(([key, value], position) => {
      if (collections.includes(key)) {
        if (arrays.has(key) ? !Array.isArray(value) : !value || typeof value !== 'object' || Array.isArray(value)) throw failure('invalid_state_collection');
        // A parsed JSON collection cannot contain getters or mutate during
        // this synchronous import. Avoid the full entries tuple array here.
        if (owned) Object.keys(value).forEach((id, index) => this.#put(key, id, index, JSON.stringify(value[id])));
        else Object.entries(value).forEach(([id, record], index) => this.#put(key, id, index, JSON.stringify(record)));
        this.#statement('INSERT INTO metadata VALUES (?,?,?)').run(key, position, 'null');
      } else this.#statement('INSERT INTO metadata VALUES (?,?,?)').run(key, position, JSON.stringify(value));
    });
    for (const row of this.#all("SELECT json FROM audit WHERE kind='gateway.event' ORDER BY position")) {
      const event = JSON.parse(row.json).event;
      if (event) this.#statement('INSERT INTO durable_events VALUES (?,?,?)').run(Number(event.cursor), event.eventId, JSON.stringify(event));
    }
  }

  #snapshot() {
    const state = {};
    for (const row of this.#all('SELECT key,json FROM metadata ORDER BY position')) {
      if (collections.includes(row.key)) {
        const rows = this.#all(`SELECT key,json FROM ${row.key} ORDER BY position`);
        state[row.key] = arrays.has(row.key) ? rows.map(decode) : Object.fromEntries(rows.map(row => [row.key, decode(row)]));
      } else state[row.key] = JSON.parse(row.json);
    }
    return state;
  }
  async load() {
    this.#assertOpen();
    if (!this.#readOnly) return this.#snapshot();
    this.#db.exec('BEGIN');
    try { const state = this.#snapshot(); this.#db.exec('COMMIT'); return state; }
    catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
    // The CLI owns a dedicated read-only connection. Both orders are consumed
    // before releasing this one WAL snapshot; no writer connection is held.
    async backupSnapshot(consume) {
      this.#assertOpen();
      if (!this.#readOnly) return consume(null);
      this.#db.exec('BEGIN');
      try {
        const metadata = new Map(this.#all('SELECT key,json FROM metadata ORDER BY position').filter(row => row.key !== '__proto__').map(row => [row.key, row]));
        const keys = ordered => ordered ? [...metadata.keys()].sort() : Object.keys(Object.fromEntries(metadata));
        const snapshot = {
          schemaVersion: decode(metadata.get('schemaVersion')),
          keys,
          collection: key => collections.includes(key) ? (arrays.has(key) ? 'array' : 'object') : null,
          value: key => decode(metadata.get(key)),
          entries: function* (key, canonical) {
            if (arrays.has(key)) {
              for (const row of this.#statement(`SELECT key,json FROM ${key} ORDER BY position`).iterate()) yield [row.key, decode(row)];
            } else {
              // JS object enumeration and UTF-16 sort differ from SQLite's
              // binary text ordering. Retain keys only, never all row values.
              const ids = this.#all(`SELECT key FROM ${key} ORDER BY position`).map(row => row.key);
              const ordered = canonical ? ids.sort() : Object.keys(Object.fromEntries(ids.map(id => [id, null])));
              for (const id of ordered) yield [id, JSON.parse(this.#raw(key, id))];
            }
          }.bind(this)
        };
        const result = await consume(snapshot);
        this.#db.exec('COMMIT');
        return result;
      } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
    }
  async save() { this.#assertOpen(); }

  async read(options) { return this.readNow(options); }
  readNow({ fields = [], keys = {}, materialDigest = false } = {}) {
    this.#assertOpen(); const state = {};
    for (const field of fields) {
      if (collections.includes(field)) {
        const rows = this.#all(`SELECT key,json FROM ${field} ORDER BY position`);
        state[field] = arrays.has(field) ? rows.map(decode) : Object.fromEntries(rows.map(row => [row.key, decode(row)]));
      } else state[field] = decode(this.#get('SELECT json FROM metadata WHERE key=?', field));
    }
    for (const [table, ids] of Object.entries(keys)) {
      if (!collections.includes(table) || arrays.has(table) || !Array.isArray(ids)) throw new Error('invalid keyed read');
      state[table] = {};
      for (const id of ids) { const raw = this.#raw(table, id); if (raw !== undefined) state[table][id] = JSON.parse(raw); }
    }
    if (materialDigest) state.materialSourceRevision = this.#materialRevision();
    return state;
  }
  async observation(recordId) { this.#assertOpen(); return decode(this.#get('SELECT json FROM observations WHERE record_id=?', recordId)); }
  async actionsByRequest(key) { this.#assertOpen(); return this.#all('SELECT json FROM actions WHERE request_key=? ORDER BY position', key).map(decode); }
  async approvalsByRequest(principal, key) { this.#assertOpen(); return this.#all('SELECT json FROM approvals WHERE principal_ref=? AND request_key=? ORDER BY position', principal, key).map(decode); }
  async approvalPage(siteRefs, limit, after) {
    this.#assertOpen(); if (!siteRefs.length) return [];
    return this.#all(`SELECT json FROM approvals WHERE site_ref IN (${siteRefs.map(() => '?').join(',')}) AND json_extract(json,'$.gatewayReview') IS NOT NULL AND json_extract(json,'$.gatewayReview') != 0 AND json_extract(json,'$.gatewayReview') != '' AND (? IS NULL OR key>?) ORDER BY key LIMIT ?`, ...siteRefs, after, after, limit + 1).map(decode);
  }
  async preparedState(siteRef, limit) {
    const state = this.readNow({ fields: ['worldRef'], materialDigest: true });
    state.sources = Object.fromEntries(this.#all('SELECT key,json FROM sources WHERE site_ref=? ORDER BY position', siteRef).map(row => [row.key,decode(row)]));
    state.projections = Object.fromEntries(this.#all('SELECT key,json FROM projections WHERE site_ref=? ORDER BY position LIMIT ?', siteRef, limit + 1).map(row => [row.key,decode(row)]));
    return state;
  }
  async searchState(siteRefs, needle, limit) {
    this.#assertOpen();
    const state = this.readNow({ fields: ['worldRef'], materialDigest: true });
    if (!siteRefs.length) return { ...state, matches: [] };
    const matches = [];
    for (const row of this.#statement(`SELECT json FROM entities WHERE site_ref IN (${siteRefs.map(() => '?').join(',')}) ORDER BY position`).iterate(...siteRefs)) {
      this.#metrics.rowsRead++; const entity = decode(row);
      if (entity.entityRef.toLowerCase().includes(needle) || String(entity.displayName ?? '').toLowerCase().includes(needle)) matches.push({ entityRef: entity.entityRef, siteRef: entity.siteRef, displayName: entity.displayName });
      if (matches.length === limit) break;
    }
    return { ...state, matches };
  }

  #streamRevision(siteRef, entityRef, property) {
    const key = JSON.stringify([siteRef, entityRef, property]);
    if (!this.#historyDigests.has(key)) {
      const prefix = createHash('sha256').update('['); let count = 0, lastEventTime = '';
      const iterator = this.#statement('SELECT fingerprint_json,event_time,position FROM observations WHERE site_ref=? AND entity_ref=? AND property=? ORDER BY event_time,position').iterate(siteRef, entityRef, property);
      const first = iterator.next(), extended = !first.done && /^[+-]/.test(first.value.event_time);
      const ordered = extended ? [first.value,...iterator].sort((a,b) => a.event_time.localeCompare(b.event_time) || a.position-b.position) : (function*(){if(!first.done)yield first.value;yield*iterator;})();
      for (const row of ordered) {
        this.#metrics.rowsRead++;
        if (count++) prefix.update(',');
        prefix.update(row.fingerprint_json); lastEventTime = row.event_time;
      }
      this.#historyDigests.set(key, { prefix, count, lastEventTime, extended });
      if (this.#historyDigests.size > 1024) this.#historyDigests.delete(this.#historyDigests.keys().next().value);
    }
    const cached = this.#historyDigests.get(key);
    return cached.digest ??= cached.prefix.copy().update(']').digest('hex');
  }
  async historyPage({ siteRef, externalEntityId, property, from, to, limit, includeLatest = false }, resolveOffset) {
    this.#assertOpen();
    const entityRef = `${siteRef}::${externalEntityId}`;
    const revision = this.#streamRevision(siteRef, entityRef, property), offset = resolveOffset(revision);
    if (this.#historyDigests.get(JSON.stringify([siteRef,entityRef,property])).extended) {
      // Canonical signed ISO years are accepted by the old API, but ICU's
      // '-'/'+' order differs from SQLite BINARY. Keep that uncommon stream's
      // exact legacy order, hash and string-boundary behavior.
      const ordered = this.#all('SELECT json FROM observations WHERE site_ref=? AND entity_ref=? AND property=? ORDER BY position',siteRef,entityRef,property).map(decode).sort((a,b)=>a.eventTime.localeCompare(b.eventTime));
      const bounded = ordered.filter(o => (!from || o.eventTime>=from) && (!to || o.eventTime<=to));
      const last = bounded.at(-1);
      return { revision,offset,known:bounded.length>0,hasMore:bounded.length>offset+limit,observations:bounded.slice(offset,offset+limit),latest:includeLatest && last ? bounded.filter(o=>o.eventTime===last.eventTime) : [] };
    }
    let where = 'site_ref=? AND entity_ref=? AND property=?';
    const args = [siteRef, entityRef, property];
    if (from !== undefined) { where += ' AND event_time>=?'; args.push(from); }
    if (to !== undefined) { where += ' AND event_time<=?'; args.push(to); }
    const cacheKey = nextOffset => JSON.stringify([siteRef,entityRef,property,from ?? null,to ?? null,revision,nextOffset]);
    const boundary = this.#pageBoundaries.get(cacheKey(offset));
    const rows = this.#all(`SELECT json,event_time,position FROM observations WHERE ${where}${boundary ? ' AND (event_time,position)>(?,?)' : ''} ORDER BY event_time,position LIMIT ? OFFSET ?`, ...args, ...(boundary ? [boundary.eventTime,boundary.position] : []), limit + 1, boundary ? 0 : offset);
    const hasMore = rows.length > limit;
    const known = rows.length > 0 || Boolean(this.#get(`SELECT key FROM observations WHERE ${where} LIMIT 1`, ...args));
    const observations = rows.slice(0,limit).map(decode);
    if (hasMore) {
      const last = rows[limit-1];
      this.#pageBoundaries.set(cacheKey(offset+limit),{eventTime:last.event_time,position:last.position});
      if (this.#pageBoundaries.size > 1024) this.#pageBoundaries.delete(this.#pageBoundaries.keys().next().value);
    }
    const latest = includeLatest ? this.#all(`SELECT json FROM observations WHERE ${where} AND event_time=(SELECT MAX(event_time) FROM observations WHERE ${where}) ORDER BY position`, ...args, ...args).map(decode) : [];
    return { revision, offset, known, hasMore, observations, latest };
  }
  async currentEvidence(input) {
    this.#assertOpen(); const entityRef = `${input.siteRef}::${input.externalEntityId}`;
    return { projection: decode(this.#get('SELECT json FROM projections WHERE key=?', `${entityRef}::${input.property}`)), revision: this.#streamRevision(input.siteRef, entityRef, input.property) };
  }

  #materialRevision() {
    if (this.#materialDigest) return this.#materialDigest;
    const object = table => Object.fromEntries(this.#all(`SELECT key,json FROM ${table} ORDER BY position`).map(row => [row.key, decode(row)]));
    if (!this.#prefix) {
      this.#prefix = createHash('sha256').update(JSON.stringify({ sites: object('sites'), sources: object('sources'), entities: object('entities') }).slice(0, -1) + ',"observations":[');
      this.#prefixCount = 0;
      for (const row of this.#statement('SELECT json FROM observations ORDER BY position').iterate()) {
        this.#metrics.rowsRead++;
        if (this.#prefixCount++) this.#prefix.update(','); this.#prefix.update(row.json);
      }
    }
    return this.#materialDigest = this.#prefix.copy().update('],"projections":' + JSON.stringify(object('projections')) + '}').digest('hex');
  }

  subscribe(listener) { if (typeof listener !== 'function') throw new Error('state listener must be a function'); this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  subscribeCommits(listener, { clock } = {}) {
    if (typeof listener !== 'function') throw new Error('commit listener must be a function');
    if (clock) this.#eventClock ??= clock;
    this.#commitListeners.add(listener); return () => this.#commitListeners.delete(listener);
  }
  async readEventLog(limit) {
    this.#assertOpen();
    return { worldRef: decode(this.#get("SELECT json FROM metadata WHERE key='worldRef'")), events: this.#all('SELECT json FROM durable_events ORDER BY sequence DESC LIMIT ?', limit).map(decode).reverse(), sequence: this.#get('SELECT COALESCE(MAX(sequence),0) AS sequence FROM durable_events').sequence };
  }
  appendEvent(event, clock = () => new Date()) { return this.transaction((_state, tx) => tx.appendEvent(event, clock), { returnState: false }); }

  transaction(mutator, { returnState = true } = {}) {
    this.#assertOpen();
    if (this.#readOnly) return Promise.reject(failure('state_read_only'));
    if (this.#pending >= this.#maxPending) return Promise.reject(Object.assign(failure('state_writer_busy'), { statusCode: 503 }));
    this.#pending++; this.#metrics.peakQueueDepth = Math.max(this.#metrics.peakQueueDepth, this.#pending);
    const operation = this.#queue.then(async () => {
      // Promise continuations can monopolize a turn even when each query
      // is fast. Keep the FIFO slot across a yield, before opening a draft
      // or SQL transaction. Never yield inside the synchronous commit.
      if (!this.#yieldAt) this.#yieldAt = performance.now() + 8;
      else if (performance.now() >= this.#yieldAt) {
        await yieldToIO();
        this.#yieldAt = performance.now() + 8;
      }
      this.#assertOpen(true);
      const metadata = this.#all('SELECT key,position FROM metadata ORDER BY position');
      const metadataByKey = new Map(metadata.map(row => [row.key,row]));
      const state = {}, drafts = new Map(), rootDrafts = new Map();
      for (const row of metadata) {
        if (collections.includes(row.key)) {
          let draft;
          Object.defineProperty(state, row.key, { configurable: true, enumerable: true, get: () => {
            if (!draft) {
              draft = collectionDraft({ array: arrays.has(row.key), count: () => this.#get(`SELECT COALESCE(MAX(position),-1)+1 AS count FROM ${row.key}`).count, keys: () => this.#all(`SELECT key FROM ${row.key} ORDER BY position`).map(row => row.key), read: key => this.#raw(row.key, key) });
              drafts.set(row.key, draft);
            }
            return draft.proxy;
          }, set: value => { Object.defineProperty(state, row.key, { value, enumerable: true, configurable: true, writable: true }); } });
        } else {
          const entry = () => {
            if (!rootDrafts.has(row.key)) { const raw = this.#raw('metadata',row.key); rootDrafts.set(row.key,{ raw, value:JSON.parse(raw) }); }
            return rootDrafts.get(row.key);
          };
          Object.defineProperty(state,row.key,{enumerable:true,configurable:true,get:()=>entry().value,set:value=>{entry().value=value;}});
        }
      }
      const manualEvents = [];
      const tx = {
        observationById: recordId => decode(this.#get('SELECT json FROM observations WHERE record_id=?', recordId)),
        actionsByRequest: key => this.#all('SELECT json FROM actions WHERE request_key=? ORDER BY position', key).map(decode),
        latestObservations: (entityRef, property) => {
          const existing = this.#all('SELECT json FROM observations WHERE entity_ref=? AND property=? AND event_time=(SELECT MAX(event_time) FROM observations WHERE entity_ref=? AND property=?) ORDER BY position', entityRef, property, entityRef, property).map(decode);
          const added = drafts.get('observations')?.appended().filter(o => o.payload.entityRef === entityRef && o.payload.property === property) ?? [];
          const latest = [...existing, ...added].reduce((value, o) => o.eventTime > value ? o.eventTime : value, '');
          return [...existing, ...added].filter(o => o.eventTime === latest);
        },
        appendEvent: (event, clock) => manualEvents.push({ event: detach(event), clock })
      };
      const previous = this.#listeners.size ? this.#snapshot() : undefined;
      const result = detach(await mutator(state, tx));
      state.revision += 1;
      if (!Number.isSafeInteger(state.revision) || state.revision < 1) throw failure('state_revision_exhausted');
      if (state.schemaVersion !== 1) throw failure('unsupported_state_schema_version');
      if (typeof state.worldRef !== 'string' || !state.worldRef) throw failure('invalid_world_reference');
      const changes = new Map();
      for (const table of collections) {
        const descriptor = Object.getOwnPropertyDescriptor(state, table);
        if (descriptor?.get) { if (drafts.has(table)) changes.set(table, drafts.get(table).changes()); }
        else if (descriptor) {
          const rows = this.#all(`SELECT key,json FROM ${table} ORDER BY position`), incoming = new Map(Object.entries(state[table]));
          const all = new Set([...rows.map(row => row.key), ...incoming.keys()]);
          const raw = new Map(rows.map(row => [row.key, row.json]));
          changes.set(table, [...all].flatMap(key => {
            const json = incoming.has(key) ? JSON.stringify(incoming.get(key)) : undefined;
            return json === raw.get(key) ? [] : [{ key, json, previous: raw.has(key) ? JSON.parse(raw.get(key)) : undefined, value: json === undefined ? undefined : JSON.parse(json) }];
          }));
        }
      }
      const audit = changes.get('audit')?.filter(c => c.previous === undefined && c.value !== undefined).map(c => c.value) ?? [];
      const events = manualEvents.map(item => ({ ...item.event, occurredAt: item.clock().toISOString() }));
      if (this.#eventClock) {
        if (result?.observation?.recordId) {
          const o = result.observation;
          events.push({ type: 'context.invalidated', siteRef: o.payload.siteRef, affectedRef: o.payload.entityRef, reason: 'observation_accepted', sourceRevision: state.revision, occurredAt: this.#eventClock().toISOString() });
        }
        for (const change of changes.get('sources') ?? []) if (change.previous && change.value && change.previous.status !== change.value.status && ['degraded','offline'].includes(change.value.status)) events.push({ type: 'provider.degraded', siteRef: change.value.siteRef, affectedRef: change.value.sourceRef, reason: change.value.lastStatusReason ?? change.value.status, sourceRevision: state.revision, occurredAt: this.#eventClock().toISOString() });
        for (const entry of audit) if (['action.admitted','action.started','action.result','action.reconciled'].includes(entry.type)) {
          const action = state.actions[entry.actionRef];
          if (action) events.push({ type: 'action.updated', siteRef: action.siteRef, affectedRef: action.actionRef, reason: entry.type, sourceRevision: state.revision, occurredAt: this.#eventClock().toISOString() });
        }
      }
      let sequence = this.#get('SELECT COALESCE(MAX(sequence),0) AS sequence FROM durable_events').sequence;
      if (!Number.isSafeInteger(sequence + events.length)) throw failure('event_sequence_exhausted');
      const durable = events.map(({ siteRef = null, principalRef = null, ...event }) => ({ eventId: randomUUID(), type: event.type, cursor: String(++sequence), sourceRevision: event.sourceRevision, affectedRef: event.affectedRef ?? null, watch: siteRef || principalRef ? { siteRefs: siteRef ? [siteRef] : [], principalRefs: principalRef ? [principalRef] : [] } : null, reason: event.reason, occurredAt: event.occurredAt, correlationId: randomUUID() }));
      if (durable.length) {
        for (const event of durable) state.audit.push({ type: 'gateway.event', event, recordedAt: event.occurredAt });
        changes.set('audit', drafts.get('audit').changes());
      }
      const rootKeys = new Set(Object.keys(state)), rootChanges = new Map();
      for (const row of metadata) if (!rootKeys.has(row.key)) {
        if (collections.includes(row.key)) throw failure('state_collection_required');
        rootChanges.set(row.key,undefined);
      }
      for (const key of rootKeys) if (!collections.includes(key)) {
        const descriptor = Object.getOwnPropertyDescriptor(state,key);
        if (descriptor.get && !rootDrafts.has(key)) continue;
        const old = rootDrafts.get(key)?.raw ?? (metadataByKey.has(key) ? this.#raw('metadata',key) : undefined);
        const json = JSON.stringify(state[key]);
        if (json !== old) rootChanges.set(key,json);
      }
      const walBefore = this.#walSize(); let rowsWritten = 0, bytesWritten = 0;
      this.#db.exec('BEGIN IMMEDIATE');
      try {
        let rootPosition = metadata.reduce((max,row) => Math.max(max,row.position), -1) + 1;
        for (const key of rootKeys) if (collections.includes(key) && !metadataByKey.has(key)) {
          this.#statement('INSERT INTO metadata VALUES (?,?,?)').run(key,rootPosition++,'null'); rowsWritten++; bytesWritten += 4;
        }
        for (const [key,json] of rootChanges) {
          if (json === undefined) this.#statement('DELETE FROM metadata WHERE key=?').run(key);
          else { this.#statement('INSERT INTO metadata VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json').run(key,metadataByKey.get(key)?.position ?? rootPosition++,json); bytesWritten += Buffer.byteLength(json); }
          rowsWritten++;
        }
        for (const [table, entries] of changes) {
          let nextPosition = this.#get(`SELECT COALESCE(MAX(position),-1)+1 AS position FROM ${table}`).position;
          for (const change of entries) {
            if (change.json === undefined) this.#statement(`DELETE FROM ${table} WHERE key=?`).run(change.key);
            else {
              const oldPosition = !change.reinserted && this.#get(`SELECT position FROM ${table} WHERE key=?`, change.key)?.position;
              const position = arrays.has(table) ? Number(change.key) : oldPosition === undefined || oldPosition === false ? nextPosition++ : oldPosition;
              this.#put(table, change.key, position, change.json); bytesWritten += Buffer.byteLength(change.json) + (table === 'observations' ? Buffer.byteLength(historyJSON(change.value)) : 0);
            }
            rowsWritten++;
          }
        }
        for (const event of durable) { const json = JSON.stringify(event); this.#statement('INSERT INTO durable_events VALUES (?,?,?)').run(Number(event.cursor), event.eventId, json); rowsWritten++; bytesWritten += Buffer.byteLength(json); }
        this.#beforeCommit?.({ revision: state.revision, result: detach(result) });
        this.#db.exec('COMMIT');
      } catch (error) {
        try { this.#db.exec('ROLLBACK'); }
        catch { this.#recoveryRequired = error; throw Object.assign(failure('state_recovery_required'),{statusCode:503,cause:error}); }
        throw error;
      }
      this.#metrics.commits++; this.#metrics.rowsWritten += rowsWritten; this.#metrics.logicalBytesWritten += bytesWritten; this.#metrics.walAppendBytes += Math.max(0, this.#walSize() - walBefore);
      for (const [table, entries] of changes) if (entries.length && material.has(table)) {
        this.#materialDigest = undefined;
        if (['sites','sources','entities'].includes(table)) this.#prefix = undefined;
        if (table === 'observations') {
          if (entries.some(change => change.previous !== undefined)) this.#pageBoundaries.clear();
          for (const change of entries) {
            if (change.previous?.payload) this.#historyDigests.delete(JSON.stringify([change.previous.payload.siteRef, change.previous.payload.entityRef, change.previous.payload.property]));
            if (change.value?.payload) {
              const o = change.value, key = JSON.stringify([o.payload.siteRef, o.payload.entityRef, o.payload.property]), cached = this.#historyDigests.get(key);
              if (cached && !cached.extended && !/^[+-]/.test(o.eventTime) && !change.previous && o.eventTime.localeCompare(cached.lastEventTime) >= 0) {
                if (cached.count++) cached.prefix.update(','); cached.prefix.update(historyJSON(o)); cached.lastEventTime = o.eventTime; cached.digest = undefined;
              } else this.#historyDigests.delete(key);
            }
            if (this.#prefix && change.previous === undefined && change.value) { if (this.#prefixCount++) this.#prefix.update(','); this.#prefix.update(change.json); }
            else this.#prefix = undefined;
          }
        }
      }
      const changedFields = [...new Set([...changes].filter(([, entries]) => entries.length).map(([table]) => table).concat([...rootChanges.keys()]))];
      const notification = { worldRef: state.worldRef, revision: state.revision, result, changedFields, sources: (changes.get('sources') ?? []).map(c => ({ previous: c.previous, current: c.value })), audit, events: durable };
      try { this.#afterCommit?.(detach(notification)); } catch { /* Diagnostics cannot undo a committed write. */ }
      for (const listener of this.#commitListeners) { try { listener(detach(notification)); } catch {} }
      if (this.#listeners.size) for (const listener of this.#listeners) { try { listener(this.#snapshot(), detach(result), detach(previous)); } catch {} }
      return returnState ? { result, state: this.#snapshot() } : { result };
    });
    const settled = operation.finally(() => { this.#pending--; });
    this.#queue = settled.catch(() => undefined);
    return settled;
  }

  #walSize() { if (this.#path === ':memory:') return 0; try { return statSync(`${this.#path}-wal`).size; } catch { return 0; } }
  metrics() { return { ...this.#metrics, queueDepth: this.#pending }; }
  checkpoint() {
    this.#assertOpen();
    if (this.#readOnly || this.#pending || this.#db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy !== 0) throw failure('state_checkpoint_busy');
  }
  integrityCheck() { this.#assertOpen(); return this.#db.prepare('PRAGMA integrity_check').all().every(row => row.integrity_check === 'ok'); }
  close({ checkpoint = false } = {}) {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    return this.#closePromise = (async () => {
      await this.#queue; this.#closed = true;
      try {
        if (!this.#readOnly) this.#db.prepare('DELETE FROM custody_owner WHERE id=1 AND token=?').run(this.#token);
        if (checkpoint && this.#db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy !== 0) throw failure('state_checkpoint_busy');
      } finally { this.#db.close(); }
    })();
  }
}
