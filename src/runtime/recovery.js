import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { migrateState } from "./state-store.js";
import { writeNew, json } from './storage-publication.js';
import { restoreSQLiteState } from './sqlite-restore.js';
import { validateMigrationState } from './sqlite-migration.js';

import { canonicalStateDigest, streamBackup } from './backup-stream.js';

const BACKUP_FORMAT = "pwce-state-backup.v1";

// Keep the exact source-byte digest for the durable restore receipt, but do
// not retain the input Buffer across validation, import and publication.
async function readBackup(path, hashSource) {
  const bytes = await readFile(path);
  return {
    backup: JSON.parse(bytes.toString("utf8")),
    backupSha256: hashSource ? createHash("sha256").update(bytes).digest("hex") : undefined
  };
}

async function writeAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporaryPath, path);
}

export async function createStateBackup(store, destination, { now = () => new Date(), signal, defaultDestination } = {}) {
  if (!store || typeof store.load !== "function") throw new Error("backup requires a state store");
  if (typeof destination !== "string" || !destination) throw new Error("backup destination is required");
  return streamBackup(store, destination, BACKUP_FORMAT, now, { signal, defaultDestination });
}

export async function restoreStateBackup(destination, backupPath, { backend = 'json', onPhase, exclusive = false } = {}) {
  if (typeof destination !== "string" || !destination || typeof backupPath !== "string" || !backupPath) throw new Error("restore destination and backup path are required");
  const { backup, backupSha256 } = await readBackup(backupPath, backend === 'sqlite');
  if (backup?.format !== BACKUP_FORMAT || !backup.state || backup.integrity?.schemeId !== "sha256-jcs-v1") throw new Error("unsupported or malformed state backup");
  const state = migrateState(backup.state);
  if (backup.integrity.value !== await canonicalStateDigest(state)) throw new Error("state backup integrity check failed");
  if (backend === 'sqlite') {
    validateMigrationState(state);
    await restoreSQLiteState(destination, state, { backupSha256, stateSha256: backup.integrity.value, onPhase, ownedParsedState: true });
  } else if (backend === 'json' && exclusive) await writeNew(destination, json(state));
  else if (backend === 'json') await writeAtomic(destination, state);
  else throw new Error('unsupported restore backend');
  return { format: backup.format, capturedAt: backup.capturedAt, schemaVersion: state.schemaVersion, integrity: backup.integrity };
}
