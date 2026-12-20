import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, rename, link, unlink, lstat, mkdir } from 'node:fs/promises';
import { dirname, resolve, basename, join } from 'node:path';
import { SQLiteStateStore, SQLITE_SCHEMA_VERSION } from './sqlite-state-store.js';
import { migrateState } from './state-store.js';
import { canonicalize } from '../contract-foundation/canonical-json.js';
import { integrityValue } from '../contract-foundation/contract-foundation.js';

const fail = code => Object.assign(new Error(code), { code });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = state => sha(canonicalize(state));
const maps = ['sites','sources','entities','idempotencyKeys','projections','actions','approvals'];

export function validateMigrationState(input) {
  const state = migrateState(input);
  if (typeof state.worldRef !== 'string' || !state.worldRef || !Number.isSafeInteger(state.revision) || state.revision < 0 || !Array.isArray(state.observations) || !Array.isArray(state.audit)) throw fail('migration_state_invalid');
  for (const key of maps) if (!state[key] || typeof state[key] !== 'object' || Array.isArray(state[key])) throw fail('migration_state_invalid');
  const observations = new Map();
  for (const observation of state.observations) {
    if (!observation?.recordId || observations.has(observation.recordId) || !observation.payload || observation.integrity?.value !== integrityValue(observation)) throw fail('migration_observation_invalid');
    const payload = observation.payload;
    if (!state.sites[payload.siteRef] || state.entities[payload.entityRef]?.siteRef !== payload.siteRef || state.sources[observation.sourceId]?.siteRef !== payload.siteRef || !Number.isFinite(Date.parse(observation.eventTime)) || new Date(observation.eventTime).toISOString() !== observation.eventTime) throw fail('migration_observation_links_invalid');
    observations.set(observation.recordId, observation);
  }
  for (const id of Object.values(state.idempotencyKeys)) if (!observations.has(id)) throw fail('migration_idempotency_invalid');
  for (const projection of Object.values(state.projections)) {
    if (!observations.has(projection.observationRef) || !state.entities[projection.entityRef] || !state.sites[projection.siteRef]) throw fail('migration_projection_invalid');
    const selected = observations.get(projection.observationRef);
    if (selected.payload.entityRef !== projection.entityRef || selected.payload.siteRef !== projection.siteRef || selected.payload.property !== projection.property) throw fail('migration_projection_invalid');
    for (const contradiction of projection.contradictions ?? []) if (!observations.has(contradiction.observationRef)) throw fail('migration_projection_invalid');
  }
  for (const [id, action] of Object.entries(state.actions)) if (action.actionRef !== id || Boolean(action.attemptRef) !== Boolean(action.startedAt) || action.attemptRef && action.status === 'admitted') throw fail('migration_action_invalid');
  for (const [id, approval] of Object.entries(state.approvals)) if (approval.approvalRef !== id) throw fail('migration_approval_invalid');
  const sequences = new Set(), events = new Set();
  for (const entry of state.audit) if (entry.type === 'gateway.event') {
    const event = entry.event, sequence = Number(event?.cursor);
    if (!event?.eventId || typeof event.cursor !== 'string' || !/^[1-9][0-9]*$/.test(event.cursor) || !Number.isSafeInteger(sequence) || sequence < 1 || sequences.has(sequence) || events.has(event.eventId)) throw fail('migration_event_invalid');
    sequences.add(sequence); events.add(event.eventId);
  }
  return state;
}

async function syncDirectory(path) { const fd = await open(dirname(path), 'r'); try { await fd.sync(); } finally { await fd.close(); } }
async function writeExclusive(path, bytes) {
  const fd = await open(path, 'wx', 0o600);
  try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
  await syncDirectory(path);
}
async function writeReceipt(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeExclusive(temporary, JSON.stringify(value, null, 2) + '\n');
  await rename(temporary, path); await syncDirectory(path);
}
async function regular(path) { const stat = await lstat(path); if (!stat.isFile() || stat.isSymbolicLink()) throw fail('migration_regular_file_required'); }
async function present(path) { try { await lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
function counts(state) { return Object.fromEntries([...maps,'observations','audit'].map(key => [key, Object.keys(state[key]).length])); }
async function checkDatabase(path, expected) {
  const store = new SQLiteStateStore({ path });
  try {
    if (!store.integrityCheck()) throw fail('migration_database_corrupt');
    const state = await store.load();
    if (digest(state) !== digest(expected) || JSON.stringify(counts(state)) !== JSON.stringify(counts(expected))) throw fail('migration_roundtrip_mismatch');
  } finally { await store.close({ checkpoint: true }); }
}

// Source and destination are operator-selected offline paths. An independent
// SQLite control store serializes jobs and recovers its dead process owner via
// SQLite's own locking; a JSON marker fences writes from current legacy code.
export async function migrateJSONToSQLite(sourcePath, destinationPath, { offline = false, onPhase = async () => {} } = {}) {
  if (!offline) throw fail('migration_requires_offline_writer');
  const source = resolve(sourcePath), destination = resolve(destinationPath);
  if (source === destination) throw fail('migration_requires_separate_destination');
  await regular(source); await mkdir(dirname(destination), { recursive: true });
  const control = new SQLiteStateStore({ path: `${source}.migration-control.sqlite` });
  const fence = `${source}.migration.lock`;
  let job;
  try {
    // The control store proves this process owns any interrupted source fence.
    await writeReceipt(fence, { format: 'pwce-json-migration-fence.v1', pid: process.pid });
    const bytes = await readFile(source), state = validateMigrationState(JSON.parse(bytes));
    job = (await control.read({ fields: ['migrationJob'] })).migrationJob;
    if (job && (job.source !== source || job.destination !== destination || job.sourceSha256 !== sha(bytes))) throw fail('migration_job_conflict');
    if (!job) {
      if (await present(destination) || await present(`${destination}.migration.json`)) throw fail('migration_destination_exists');
      const backup = `${destination}.json-backup-${randomUUID()}`;
      await writeExclusive(backup, bytes);
      job = { format: 'pwce-json-sqlite-migration.v1', status: 'prepared', source, destination, backup, sourceSchemaVersion: JSON.parse(bytes).schemaVersion ?? 0, sqliteSchemaVersion: SQLITE_SCHEMA_VERSION, sourceSha256: sha(bytes), stateSha256: digest(state), counts: counts(state), capturedAt: new Date().toISOString(), abandonedTemps: [] };
      await control.transaction(s => { s.migrationJob = job; }, { returnState: false });
      await onPhase('backup_written');
    }
    if (!job.backup.startsWith(`${destination}.json-backup-`)) throw fail('migration_backup_invalid');
    await regular(job.backup);
    if (sha(await readFile(job.backup)) !== job.sourceSha256) throw fail('migration_backup_invalid');
    if (job.stateSha256 !== digest(state)) throw fail('migration_job_conflict');
    const alreadyComplete = job.status === 'complete';
    if (!await present(destination)) {
      if (alreadyComplete) throw fail('migration_destination_missing');
      if (job.temporary) job.abandonedTemps.push(job.temporary);
      job.temporary = join(dirname(destination), `${basename(destination)}.import-${randomUUID()}`);
      await control.transaction(s => { s.migrationJob = job; }, { returnState: false });
      const candidate = new SQLiteStateStore({ path: job.temporary, state });
      try { if (!candidate.integrityCheck()) throw fail('migration_database_corrupt'); } finally { await candidate.close({ checkpoint: true }); }
      await checkDatabase(job.temporary, state);
      await onPhase('database_validated');
      const fd = await open(job.temporary, 'r'); try { await fd.sync(); } finally { await fd.close(); }
      await writeReceipt(`${destination}.migration.json`, job);
      if (sha(await readFile(source)) !== job.sourceSha256) throw fail('migration_source_changed');
      await onPhase('before_publish');
      // Hard-link publication is atomic, same-filesystem and never overwrites.
      await link(job.temporary, destination); await syncDirectory(destination);
      await onPhase('linked');
      await unlink(job.temporary); await syncDirectory(destination);
      await onPhase('published');
    }
    await regular(destination);
    if (job.temporary && await present(job.temporary)) {
      if (dirname(job.temporary) !== dirname(destination) || !basename(job.temporary).startsWith(`${basename(destination)}.import-`)) throw fail('migration_temporary_invalid');
      await regular(job.temporary);
      const published = await lstat(destination), temporary = await lstat(job.temporary);
      if (published.dev === temporary.dev && published.ino === temporary.ino) { await unlink(job.temporary); await syncDirectory(destination); }
    }
    await checkDatabase(destination, state);
    job.status = 'complete'; delete job.temporary;
    await writeReceipt(`${destination}.migration.json`, job);
    await writeReceipt(`${source}.sqlite-migrated.json`, { format: job.format, destination, stateSha256: job.stateSha256 });
    await control.transaction(s => { s.migrationJob = job; }, { returnState: false });
    return { ...job, alreadyComplete };
  } finally {
    await control.close();
    if (await present(fence)) { await unlink(fence); await syncDirectory(fence); }
  }
}

// Rollback exports CURRENT acknowledged state, never the pre-cutover snapshot.
// In particular started/uncertain physical attempts retain their original IDs.
export async function rollbackSQLiteToJSON(sourcePath, destinationPath, { offline = false } = {}) {
  if (!offline) throw fail('migration_requires_offline_writer');
  const source = resolve(sourcePath), destination = resolve(destinationPath);
  if (source === destination) throw fail('migration_requires_separate_destination');
  await regular(source);
  const store = new SQLiteStateStore({ path: source });
  try {
    const state = validateMigrationState(await store.load());
    if (!store.integrityCheck()) throw fail('migration_database_corrupt');
    const receipt = { format: 'pwce-sqlite-json-rollback.v1', source, destination, stateSha256: digest(state), revision: state.revision, counts: counts(state), capturedAt: new Date().toISOString() };
    await mkdir(dirname(destination), { recursive: true });
    if (await present(destination)) {
      await regular(destination);
      if (digest(JSON.parse(await readFile(destination, 'utf8'))) !== receipt.stateSha256) throw fail('rollback_destination_conflict');
    } else await writeExclusive(destination, JSON.stringify(state, null, 2) + '\n');
    if (digest(JSON.parse(await readFile(destination, 'utf8'))) !== receipt.stateSha256) throw fail('rollback_roundtrip_mismatch');
    await writeReceipt(`${destination}.rollback.json`, receipt);
    await writeReceipt(`${source}.rolled-back.json`, receipt);
    return receipt;
  } finally { await store.close(); }
}
