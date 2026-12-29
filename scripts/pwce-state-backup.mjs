import { open } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createStateBackup, restoreStateBackup } from "../src/runtime/recovery.js";
import { StateStore } from "../src/runtime/state-store.js";

const root = join(fileURLToPath(new URL("..", import.meta.url)));
const statePath = process.env.PWCE_STATE_PATH ?? join(root, ".dev", "pwce", process.env.PWCE_STORAGE_BACKEND === "json" ? "state.json" : "state.sqlite");
const args = process.argv.slice(2);
// Existing composition callers supply a JSON state path without a backend.
// Detect an existing file by its header; for a new explicit restore path retain
// the legacy JSON default, unless the caller selected a SQLite suffix/backend.
async function detectBackend() {
  if (process.env.PWCE_STORAGE_BACKEND !== undefined) return process.env.PWCE_STORAGE_BACKEND;
  if (process.env.PWCE_STATE_PATH === undefined) return 'sqlite';
  let file;
  try {
    file = await open(statePath, 'r');
    const header = Buffer.alloc(16); await file.read(header, 0, 16, 0);
    return header.toString() === 'SQLite format 3\0' ? 'sqlite' : 'json';
  } catch (error) {
    if (error.code !== 'ENOENT' || args[0] !== '--restore') throw error;
    return ['.sqlite', '.sqlite3', '.db'].includes(extname(statePath).toLowerCase()) ? 'sqlite' : 'json';
  } finally { await file?.close(); }
}
if (args[0]?.startsWith('--paired-')) {
  process.umask(0o077);
  if (!['--paired-snapshot','--paired-restore','--paired-actions'].includes(args[0])||args.length!==2||
      !process.env.PWCE_STATE_PATH||!['json','sqlite'].includes(process.env.PWCE_STORAGE_BACKEND))
    throw Error('An explicit state path, backend and paired directory are required');
  const {pairedSnapshot,pairedRestore,pairedActions}=await import('../src/runtime/paired-state.js');
  const operation={'--paired-snapshot':pairedSnapshot,'--paired-restore':pairedRestore,'--paired-actions':pairedActions}[args[0]];
  console.log(JSON.stringify(await operation(statePath,process.env.PWCE_STORAGE_BACKEND,args[1])));
} else {
const backend = await detectBackend();
if (!['json', 'sqlite'].includes(backend)) throw new Error('unsupported storage backend');

if (args[0] === "--restore") {
  if (!args[1]) throw new Error("usage: node scripts/pwce-state-backup.mjs --restore <backup-path>");
  console.log(JSON.stringify(await restoreStateBackup(statePath, args[1], { backend })));
} else {
  const destination = args[0] ?? join(root, ".dev", "pwce", "backups", `state-${Date.now()}.json`);
  const store = new StateStore({ path: statePath, backend, readOnly: backend === 'sqlite' });
  try { console.log(JSON.stringify(await createStateBackup(store, destination, { defaultDestination: args[0] === undefined }))); }
  finally { await store.close?.(); }
}

}
