import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { digestSnapshot } from './backup-stream.js';
import { SQLiteStateStore } from './sqlite-state-store.js';

const fail = code => Object.assign(new Error(code), { code });
async function info(path) {
  try { return await lstat(path, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}
async function syncDirectory(path) {
  const directory = await open(path, 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}
export async function fileDigest(path) {
  const hash = createHash('sha256');
  const file = await open(path, 'r');
  try {
    // Hash each read synchronously before reusing its buffer. Partial reads
    // advance the same file position and only initialized bytes are hashed.
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } finally { await file.close(); }
}
function identity(stat, job, links) {
  return stat?.isFile() && !stat.isSymbolicLink() && stat.dev.toString() === job.dev && stat.ino.toString() === job.ino && stat.nlink === BigInt(links);
}
async function unchanged(path, job, links) {
  if (!identity(await info(path), job, links)) throw fail('restore_alias_identity_mismatch');
  // A published database must still be the checkpointed file this job created.
  // Never ignore new WAL state or reset a database opened by another writer.
  if (await info(path + '-wal') || await info(path + '-shm') || await fileDigest(path) !== job.fileSha256) throw fail('restore_state_changed');
  if (!identity(await info(path), job, links)) throw fail('restore_alias_identity_mismatch');
}

// Offline publication has its own durable custody/receipt. It never bypasses
// the runtime constructor's quarantine refusal for the destination database.
export async function restoreSQLiteState(destination, state, { backupSha256, stateSha256, onPhase, ownedParsedState = false } = {}) {
  await mkdir(dirname(destination), { recursive: true });
  const parent = await realpath(dirname(destination)), target = join(parent, basename(destination));
  const root = join(parent, '.pwce-restore-' + createHash('sha256').update(target).digest('hex').slice(0, 24));
  try { await mkdir(root, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const rootInfo = await info(root);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink() || typeof process.getuid === 'function' && (rootInfo.uid !== BigInt(process.getuid()) || (rootInfo.mode & 0o077n) !== 0n)) throw fail('restore_control_directory_required');
  const control = new SQLiteStateStore({ path: join(root, 'control.sqlite') });
  try {
    await chmod(join(root, 'control.sqlite'), 0o600);
    let job = (await control.read({ fields: ['restoreJob'] })).restoreJob;
    const save = async () => {
      await control.transaction(draft => { draft.restoreJob = structuredClone(job); }, { returnState: false });
      await syncDirectory(root);
    };
    if (!job) {
      if (await info(target)) throw fail('EEXIST');
      const temporary = join(root, `state-${randomUUID()}.sqlite`);
      const store = ownedParsedState ? SQLiteStateStore.fromOwnedRestoreState(temporary, state) : new SQLiteStateStore({ path: temporary, state });
      try {
        if (!store.integrityCheck()) throw fail('restore_state_validation_failed');
        // The staged writer is private and no changes can interleave. Verify
        // the exact canonical bytes by reading one bounded SQLite snapshot
        // instead of materializing a second complete decoded World. Close
        // its reader first so the writer owns the final checkpoint.
        const reader = new SQLiteStateStore({ path: temporary, readOnly: true });
        try {
          const actual = await reader.backupSnapshot(snapshot => digestSnapshot(snapshot));
          if (actual !== stateSha256) throw fail('restore_state_validation_failed');
        } finally { await reader.close(); }
      } finally { await store.close({ checkpoint: true }); }
      await chmod(temporary, 0o600);
      const file = await open(temporary, 'r');
      try { await file.sync(); } finally { await file.close(); }
      const prepared = await info(temporary);
      job = { format: 'pwce-sqlite-restore.v1', phase: 'validated', destination: target, backupSha256, stateSha256, temporary, dev: prepared.dev.toString(), ino: prepared.ino.toString(), fileSha256: await fileDigest(temporary) };
      await save();
      await onPhase?.('database_validated');
    }
    if (job.format !== 'pwce-sqlite-restore.v1' || !['validated', 'complete'].includes(job.phase) || job.destination !== target || job.backupSha256 !== backupSha256 || job.stateSha256 !== stateSha256 || dirname(job.temporary ?? '') !== root || !/^state-[a-f0-9-]{36}\.sqlite$/.test(basename(job.temporary ?? '')) || !/^[a-f0-9]{64}$/.test(job.fileSha256 ?? '')) throw fail('restore_job_conflict');
    let published = await info(target), temporary = await info(job.temporary);
    if (job.phase === 'complete') {
      if (temporary) throw fail('restore_alias_identity_mismatch');
      await unchanged(target, job, 1);
      return {dev:job.dev,ino:job.ino,fileSha256:job.fileSha256};
    }
    if (!published) {
      await onPhase?.('before_publish');
      await unchanged(job.temporary, job, 1);
      // Durable prepared receipt precedes the non-overwriting publication link.
      await link(job.temporary, target);
      await syncDirectory(parent);
      await onPhase?.('linked');
      published = await info(target); temporary = await info(job.temporary);
    }
    if (temporary) {
      // Delete only the job's exact staged inode, and only when the published
      // name is a second link to that same validated, unchanged database.
      if (!identity(temporary, job, 2) || !identity(published, job, 2)) throw fail('restore_alias_identity_mismatch');
      await unchanged(job.temporary, job, 2); await unchanged(target, job, 2);
      await unlink(job.temporary);
      await syncDirectory(root);
      await onPhase?.('alias_removed');
    }
    await unchanged(target, job, 1);
    await syncDirectory(parent);
    job = { ...job, phase: 'complete' };
    await save();
    await onPhase?.('complete');
    await unchanged(target,job,1);
    return {dev:job.dev,ino:job.ino,fileSha256:job.fileSha256};
  } finally { await control.close(); }
}
