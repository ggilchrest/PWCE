import { setImmediate as yieldToIO } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, opendir, readFile, readdir, readlink, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { canonicalize } from '../contract-foundation/canonical-json.js';

const COLLECTIONS = new Set(['sites','sources','entities','observations','idempotencyKeys','projections','actions','approvals','audit']);
const BATCH_BYTES = 128 * 1024;
const BATCH_ROWS = 256;
const orderedKeys = (value, canonical) => canonical ? Object.keys(value).sort() : Object.keys(value);
const pad = depth => '  '.repeat(depth);

// JSON load already returns one detached snapshot. Only the read-only SQLite
// CLI uses a row iterator rather than allocating the complete decoded state.
function memorySnapshot(state) {
  return {
    schemaVersion: state.schemaVersion,
    keys: canonical => orderedKeys(state, canonical),
    collection: key => COLLECTIONS.has(key) && state[key] !== null && typeof state[key] === 'object' ? (Array.isArray(state[key]) ? 'array' : 'object') : null,
    value: key => state[key],
    *entries(key, canonical) {
      const value = state[key];
      for (const id of Array.isArray(value) ? Object.keys(value) : orderedKeys(value, canonical)) yield [id, value[id]];
    }
  };
}
function portableRow([key,value], depth, pretty) {
  const prefix = (pretty ? '\n' + pad(depth) : '') + (key === null ? '' : JSON.stringify(key) + (pretty ? ': ' : ':'));
  return prefix + (pretty ? JSON.stringify(value, null, 2).replaceAll('\n', '\n' + pad(depth)) : canonicalize(value));
}
async function* fragments(snapshot, pretty, signal) {
  const depth = pretty ? 1 : 0;
  const check = () => signal?.throwIfAborted();
  let first = true;
  const separator = () => { const value = first ? '' : ','; first = false; return value; };
  yield '{';
  for (const key of snapshot.keys(!pretty)) {
    check();
    const type = snapshot.collection(key);
    yield separator();
    if (!type) {
      yield portableRow([key,snapshot.value(key)], depth + 1, pretty);
      continue;
    }
    const array = type === 'array';
    yield (pretty ? '\n' + pad(depth + 1) : '') + JSON.stringify(key) + (pretty ? ': ' : ':') + (array ? '[' : '{');
    let rows = [], bytes = 0, emitted = false;
    for (const [id,value] of snapshot.entries(key, !pretty)) {
      check();
      const row = portableRow([array ? null : id, value], depth + 2, pretty);
      // Bound buffered encoded rows; a single oversize
      // record is emitted without accumulating additional rows.
      const size = Buffer.byteLength(row) + 1;
      if (rows.length && (rows.length >= BATCH_ROWS || bytes + size > BATCH_BYTES - 2)) {
        if (emitted) yield ',';
        yield rows.join(',');
        emitted = true; rows = []; bytes = 0;
      }
      rows.push(row); bytes += size;
    }
    if (rows.length) {
      if (emitted) yield ',';
      yield rows.join(',');
      emitted = true;
    }
    if (pretty && emitted) yield '\n' + pad(depth + 1);
    yield array ? ']' : '}';
  }
  if (pretty && !first) yield '\n' + pad(depth);
  yield '}';
}

// Bounded digest chunks include separators and canonical rows in exactly
// the original byte order. Node's incremental SHA owns all digest state.
export async function digestSnapshot(snapshot, signal) {
  const hash = createHash('sha256');
  let chunks = [], length = 0, yieldAt = performance.now() + 8;
  function flush() {
    if (!length) return;
    hash.update(Buffer.concat(chunks, length));
    chunks = []; length = 0;
  }
  for await (const fragment of fragments(snapshot, false, signal)) {
    const buffer = Buffer.from(fragment);
    for (let offset = 0; offset < buffer.length;) {
      const size = Math.min(BATCH_BYTES - length, buffer.length - offset);
      chunks.push(buffer.subarray(offset, offset + size)); length += size; offset += size;
      if (length === BATCH_BYTES) {
        flush();
        // Let the host process cancellation and unrelated calls while the
        // dedicated reader retains the same ordered, read-only snapshot.
        if (performance.now() >= yieldAt) {
          await yieldToIO();
          signal?.throwIfAborted();
          yieldAt = performance.now() + 8;
        }
      }
    }
  }
  flush();
  return hash.digest('hex');
}

// Restore verifies the original canonical state bytes without allocating one
// additional complete canonical string. Parsed JSON has the same row ordering
// and scalar spelling as the backup owner's memory snapshot.
export function canonicalStateDigest(state) {
  return digestSnapshot(memorySnapshot(state));
}

// FileHandle.write can complete fewer bytes than requested. Never rename
// until every byte is acknowledged and the descriptor has been closed.
async function writeAll(file, chunk) {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  for (let offset = 0; offset < buffer.length;) {
    const { bytesWritten } = await file.write(buffer, offset, buffer.length - offset);
    if (!bytesWritten) throw new Error('backup write made no progress');
    offset += bytesWritten;
  }
}

const WORK_FORMAT = 'pwce-backup-work.v1';
const DEFAULT_NAME = /^state-[0-9]+\.json$/;
const WORK_NAME = /^\.pwce-backup-[0-9a-f]{64}-/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ownerUid = process.getuid?.() ?? null;
const ownerHost = hostname();
async function processDomain() {
  if (process.platform !== 'linux') return process.platform;
  // On shared mounts a PID in another namespace is not our PID. If proc
  // identity is unavailable, retain unknown work rather than guess.
  try { return (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim() + ':' + await readlink('/proc/self/ns/pid'); }
  catch { return null; }
}
const missing = error => { if (error.code !== 'ENOENT') throw error; };
const removeFile = path => unlink(path).catch(missing);
const workPrefix = destination => '.pwce-backup-' + createHash('sha256').update(basename(destination)).digest('hex') + '-';
const ownedByUser = stat => ownerUid === null || stat.uid === ownerUid;
const regular = stat => stat?.isFile() && stat.nlink === 1 && ownedByUser(stat);
const statOrMissing = path => lstat(path).catch(error => { missing(error); return null; });
async function emptyMatches(path, proof) {
  const info = await lstat(path, { bigint: true }).catch(error => { missing(error); return null; });
  return info && info.isFile() && info.nlink === 1n && info.size === 0n &&
    (ownerUid === null || info.uid.toString() === String(ownerUid)) &&
    info.dev.toString() === proof.device && info.ino.toString() === proof.inode;
}
function definitelyExited(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

// A private, exclusive directory plus a completed owner record is the
// recovery authority. Never infer ownership from an old generic .tmp name,
// follow a link, or remove a directory recursively. A live/unknown PID, a
// foreign host/UID, malformed marker or unexpected entry is left alone.
async function recoverInterrupted(destination, domain, defaultDestination) {
  if (domain === null) return;
  const parent = dirname(destination), prefix = workPrefix(destination);
  for await (const entry of await opendir(parent)) {
    if (!entry.isDirectory() || !WORK_NAME.test(entry.name) || (!defaultDestination && !entry.name.startsWith(prefix)) || !UUID.test(entry.name.slice(-36))) continue;
    const work = join(parent, entry.name), stat = await statOrMissing(work);
    if (!stat?.isDirectory() || !ownedByUser(stat) || (ownerUid !== null && (stat.mode & 0o077))) continue;
    const marker = join(work, 'owner.json'), temporary = join(work, 'output.tmp');
    let owner;
    try {
      const info = await statOrMissing(marker);
      if (!regular(info) || info.size > 4096) continue;
      owner = JSON.parse(await readFile(marker, 'utf8'));
      const entries = await readdir(work);
      if (entries.some(name => name !== 'owner.json' && name !== 'output.tmp' && name !== 'empty.json')) continue;
    } catch (error) { if (error instanceof SyntaxError || ['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) continue; throw error; }
    if (!owner || typeof owner.destination !== 'string' || basename(owner.destination) !== owner.destination) continue;
    const keys = Object.keys(owner).sort().join(',');
    const legacy = keys === 'destination,domain,format,host,nonce,pid,uid';
    const scoped = keys === 'destination,domain,format,host,nonce,pid,scope,uid' && ['explicit','default'].includes(owner.scope);
    if ((!legacy && !scoped) || owner.format !== WORK_FORMAT ||
        (owner.destination !== basename(destination) && !(defaultDestination && scoped && owner.scope === 'default' && DEFAULT_NAME.test(owner.destination))) ||
        entry.name !== workPrefix(owner.destination) + owner.nonce ||
        owner.host !== ownerHost || owner.uid !== ownerUid || owner.domain !== domain || !definitelyExited(owner.pid)) continue;
    const tempInfo = await statOrMissing(temporary);
    if (tempInfo && !regular(tempInfo)) continue;
    const empty = work + '.empty', identity = join(work, 'empty.json');
    const candidate = await statOrMissing(empty), identityInfo = await statOrMissing(identity);
    if (candidate || identityInfo) {
      // Before a parent-created empty file can move into the private work
      // directory, its exclusive inode is sealed here. Unsealed or replaced
      // names are not attributable and never swept.
      if (!regular(identityInfo) || identityInfo.size > 1024) continue;
      let proof;
      try { proof = JSON.parse(await readFile(identity, 'utf8')); }
      catch (error) { if (error instanceof SyntaxError || ['ENOENT','EACCES','EPERM'].includes(error.code)) continue; throw error; }
      if (!proof || Object.keys(proof).sort().join(',') !== 'device,inode' ||
          !/^\d+$/.test(proof.device) || !/^\d+$/.test(proof.inode)) continue;
      if (candidate) {
        if (!await emptyMatches(empty, proof)) continue;
        await removeFile(empty);
      }
      if (tempInfo && !await emptyMatches(temporary, proof)) continue;
      await removeFile(identity);
    }
    await removeFile(temporary);
    await removeFile(marker);
    await rmdir(work).catch(error => { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; });
  }
}

export async function streamBackup(store, destination, format, now, { signal, defaultDestination = false } = {}) {
  const generation = randomUUID(), parent = dirname(destination);
  await mkdir(parent, { recursive: true });
  const domain = await processDomain();
  defaultDestination = defaultDestination && DEFAULT_NAME.test(basename(destination));
  await recoverInterrupted(destination, domain, defaultDestination);
  const work = join(parent, workPrefix(destination) + generation);
  const temporary = join(work, 'output.tmp'), marker = join(work, 'owner.json');
  const empty = work + '.empty', identity = join(work, 'empty.json');
  await mkdir(work, { mode: 0o700 });
  let file, owned = false, markerOwned = false, published = false, emptyOwned = false, identityOwned = false, parentCreation = false, emptyProof;
  try {
    // Restore owner traversal if a restrictive inherited access ACL masked it.
    // Directory chmod leaves the inherited default ACL in place.
    if (process.platform !== 'win32') {
      const mode = (await lstat(work)).mode;
      if ((mode & 0o700) !== 0o700) {
        await chmod(work, (mode & 0o2000) | 0o700);
        // Unprivileged chmod may clear inherited setgid when the group is
        // not one of our memberships. Create the empty inode at its original
        // parent in that case; moving it preserves the filesystem's group.
        parentCreation = Boolean((mode & 0o2000) && !((await lstat(work)).mode & 0o2000));
      }
    }
    // Finish the ownership record before creating any export bytes. A kill
    // before this completes cannot leave confidential temporary output.
    const record = await open(marker, 'wx', 0o600); markerOwned = true;
    try {
      if (process.platform !== 'win32') await record.chmod(0o600);
      await record.writeFile(JSON.stringify({ format: WORK_FORMAT, destination: basename(destination), nonce: generation, host: ownerHost, uid: ownerUid, domain, pid: process.pid, scope: defaultDestination ? 'default' : 'explicit' }));
    }
    finally { await record.close(); }
    const consume = async snapshot => {
      snapshot ??= memorySnapshot(await store.load());
      const capturedAt = now().toISOString();
      const value = await digestSnapshot(snapshot, signal);
      const receipt = { format, capturedAt, schemaVersion: snapshot.schemaVersion, integrity: { schemeId: 'sha256-jcs-v1', value } };
      signal?.throwIfAborted();
      // Create an empty file using the original filesystem creation semantics.
      // The private directory inherits the destination parent's default ACL.
      // Capture its effective mode (including ACL mask), then restrict before
      // writing any export bytes; chmod preserves named ACL entries.
      file = await open(parentCreation ? empty : temporary, 'wx');
      if (parentCreation) emptyOwned = true; else owned = true;
      let publicationMode;
      if (process.platform !== 'win32') {
        publicationMode = (await file.stat()).mode & 0o777;
        await file.chmod(0o600);
      }
      if (parentCreation) {
        // No content is written at the parent name. Recheck exclusive
        // identity at transfer; a replaced name is not our output.
        await file.truncate(0);
        const info = await file.stat({ bigint: true });
        emptyProof = { device: info.dev.toString(), inode: info.ino.toString() };
        const record = await open(identity, 'wx', 0o600); identityOwned = true;
        try { await record.chmod(0o600); await record.writeFile(JSON.stringify(emptyProof)); }
        finally { await record.close(); }
        if (!await emptyMatches(empty, emptyProof) || await statOrMissing(temporary)) throw new Error('backup staging identity changed');
        await rename(empty, temporary); emptyOwned = false;
        if (!await emptyMatches(temporary, emptyProof)) {
          // Preserve the sealed proof and unknown path for inspection.
          identityOwned = false; markerOwned = false;
          throw new Error('backup staging identity changed');
        }
        owned = true;
        await removeFile(identity); identityOwned = false;
      }
      const header = JSON.stringify({ format, capturedAt, schemaVersion: snapshot.schemaVersion }, null, 2);
      await writeAll(file, header.slice(0, -2) + ',\n  "state": ');
      for await (const fragment of fragments(snapshot, true, signal)) await writeAll(file, fragment);
      await writeAll(file, ',\n  "integrity": ' + JSON.stringify(receipt.integrity, null, 2).replaceAll('\n', '\n  ') + '\n}\n');
      // Restore the filesystem-derived effective access mask only for complete bytes.
      if (publicationMode !== undefined) await file.chmod(publicationMode);
      await file.close(); file = undefined;
      return receipt;
    };
    const receipt = typeof store.backupSnapshot === 'function' ? await store.backupSnapshot(consume) : await consume(null);
    signal?.throwIfAborted();
    await rename(temporary, destination); owned = false; published = true;
    return receipt;
  } finally {
    try { await file?.close(); }
    finally {
      // Keep the record if cleanup of owned bytes fails, so a later request
      // can recover it. A marker-only cleanup failure cannot undo publication.
      if (owned) await removeFile(temporary);
      if (emptyOwned && emptyProof && await emptyMatches(empty, emptyProof)) await removeFile(empty);
      if (identityOwned) await removeFile(identity);
      try { if (markerOwned) await removeFile(marker); await rmdir(work).catch(missing); }
      catch (error) { if (!published) throw error; }
    }
  }
}
