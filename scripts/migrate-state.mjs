import { migrateJSONToSQLite, rollbackSQLiteToJSON } from '../src/runtime/sqlite-migration.js';
const [operation, source, destination, offline, ...extra] = process.argv.slice(2);
if (!['import','rollback'].includes(operation) || !source || !destination || offline !== '--offline' || extra.length) {
  console.error('Usage: node scripts/migrate-state.mjs <import|rollback> <source> <new-destination> --offline');
  process.exitCode = 2;
} else {
  try { console.log(JSON.stringify(await (operation === 'import' ? migrateJSONToSQLite : rollbackSQLiteToJSON)(source, destination, { offline: true }), null, 2)); }
  catch (error) { console.error(JSON.stringify({ error: error.code ?? error.message })); process.exitCode = 1; }
}
