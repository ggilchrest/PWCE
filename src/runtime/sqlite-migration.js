import {createHash,randomUUID} from 'node:crypto';
import {readFile,link,unlink} from 'node:fs/promises';
import {SQLiteStateStore,SQLITE_SCHEMA_VERSION} from './sqlite-state-store.js';
import {migrateState} from './state-store.js';
import {canonicalize} from '../contract-foundation/canonical-json.js';
import {integrityValue} from '../contract-foundation/contract-foundation.js';
import {restoreSQLiteState} from './sqlite-restore.js';
import {fail,json,info,regular,paths,syncParent,writeNew,sameFile,unchanged,requireBytes,seal,marker,absent} from './storage-publication.js';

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

function counts(state) { return Object.fromEntries([...maps,'observations','audit'].map(key => [key, Object.keys(state[key]).length])); }
async function checkDatabase(path, expected) {
  const store = new SQLiteStateStore({ path });
  try {
    if (!store.integrityCheck()) throw fail('migration_database_corrupt');
    const state = await store.load();
    if (digest(state) !== digest(expected) || JSON.stringify(counts(state)) !== JSON.stringify(counts(expected))) throw fail('migration_roundtrip_mismatch');
  } finally { await store.close({ checkpoint: true }); }
}

async function save(control,key,job,path){
 await control.transaction(state=>{state[key]=structuredClone(job);},{returnState:false});
 await syncParent(path);
}

function checkJob(job,source,destination,format){
 if(job.format!==format||job.source!==source||job.destination!==destination||
    !/^[a-f0-9-]{36}$/.test(job.jobId)||!/^[a-f0-9]{64}$/.test(job.stateSha256))
  throw fail('migration_job_conflict');
}

// The source control store serializes all destinations for this JSON file.
// The destination uses the same durable, identity-checked publication primitive
// as isolated restore. Both paths are fenced before a database can appear.
export async function migrateJSONToSQLite(first,last,{offline=false,onPhase=async()=>{}}={}){
 if(!offline)throw fail('migration_requires_offline_writer');
 const {source,destination,sourceFile}=await paths(first,last);
 const controlPath=source+'.migration-control.sqlite';
 const control=new SQLiteStateStore({path:controlPath});
 const manifest=destination+'.migration.json',retired=source+'.sqlite-migrated.json';
 const format='pwce-json-sqlite-migration.v1';
 try{
  let job=(await control.read({fields:['migrationJob']})).migrationJob;
  const bytes=await readFile(source),state=validateMigrationState(JSON.parse(bytes));
  const sourceSha256=sha(bytes),stateSha256=digest(state);
  if(!job){
   await absent(destination,manifest,destination+'.migration.lock',destination+'-wal',destination+'-shm',
    destination+'.rolled-back.json',source+'.migration.lock',retired);
   const jobId=randomUUID();
   job={format,jobId,status:'preparing',source,destination,sourceFile,backup:destination+'.json-backup-'+jobId,
    sourceSchemaVersion:JSON.parse(bytes).schemaVersion??0,sqliteSchemaVersion:SQLITE_SCHEMA_VERSION,
    sourceSha256,stateSha256,counts:counts(state),abandonedTemps:[]};
   await save(control,'migrationJob',job,controlPath);
  }else if(!job.jobId){
   // Keep completed historical v1 receipts readable, but never infer
   // unpublished file ownership from matching logical data alone.
   if(job.format!==format||job.status!=='complete'||job.source!==source||job.destination!==destination||
     job.sourceSha256!==sourceSha256||job.stateSha256!==stateSha256||!job.backup?.startsWith(destination+'.json-backup-'))
    throw fail('migration_legacy_job_conflict');
   await requireBytes(job.backup,bytes,'migration_backup_invalid');
   await regular(destination);await regular(retired);await checkDatabase(destination,state);
   return {...job,alreadyComplete:true};
  }
  checkJob(job,source,destination,format);
  if(job.sourceSha256!==sourceSha256||job.stateSha256!==stateSha256||
    job.backup!==destination+'.json-backup-'+job.jobId||!['preparing','prepared','complete'].includes(job.status))
   throw fail('migration_job_conflict');
  await sameFile(source,job.sourceFile);
  const legacy=marker(source,job),candidate=marker(destination,job);
  const retirement={format,jobId:job.jobId,destination,stateSha256};
  const checkInputs=async()=>{
   await sameFile(source,job.sourceFile);
   await requireBytes(source,bytes,'migration_source_changed');
   await requireBytes(job.backup,bytes,'migration_backup_invalid');
  };
  if(job.status==='complete'){
   await checkInputs();
   await requireBytes(manifest,json(job));await requireBytes(retired,json(retirement));
   if(await info(destination+'.migration.lock')){
    await candidate.check();await unchanged(destination,job.file);
   }else{
    await sameFile(destination,job.file);
    await checkDatabase(destination,state);
   }
   await candidate.release();await legacy.release();
   return {...job,alreadyComplete:true};
  }
  await legacy.hold();await candidate.hold();
  await onPhase('source_fenced');
  if(job.status==='preparing'){
   await absent(destination,manifest);
   if(!await info(job.backup))await writeNew(job.backup,bytes);
   await checkInputs();
   job.status='prepared';
   await save(control,'migrationJob',job,controlPath);
   await onPhase('backup_written');
  }
  await checkInputs();
  job.file=await restoreSQLiteState(destination,state,{backupSha256:sourceSha256,stateSha256,
   onPhase:async phase=>{
    if(phase==='complete')return;
    await onPhase(phase==='alias_removed'?'published':phase);
    await legacy.check();await candidate.check();await checkInputs();
   }});
  job.status='complete';
  await seal(manifest,job);await onPhase('receipt_written');
  await checkInputs();await unchanged(destination,job.file);
  await seal(retired,retirement);await onPhase('source_retired');
  await legacy.check();await candidate.check();
  await checkInputs();await unchanged(destination,job.file);
  await save(control,'migrationJob',job,controlPath);
  await onPhase('complete');
  await requireBytes(retired,json(retirement));await requireBytes(manifest,json(job));
  await unchanged(destination,job.file);
  await candidate.release();await legacy.release();
  return {...job,alreadyComplete:false};
 }finally{await control.close();}
}

// An interrupted rollback never exposes a partially written JSON store.
// The old writer is retired only after the new state and receipt are durable.
// A later SQLite write requires a different destination and a new export.
export async function rollbackSQLiteToJSON(first,last,{offline=false,onPhase=async()=>{}}={}){
 if(!offline)throw fail('migration_requires_offline_writer');
 const {source,sourceFile,destination}=await paths(first,last);
 const controlPath=destination+'.rollback-control.sqlite';
 const control=new SQLiteStateStore({path:controlPath});
 const format='pwce-sqlite-json-rollback.v1';
 const receipt=destination+'.rollback.json',retired=source+'.rolled-back.json';
 let store;
 try{
  let job=(await control.read({fields:['rollbackJob']})).rollbackJob;
  if(job){
   checkJob(job,source,destination,format);
   await sameFile(source,job.sourceFile);
   if(await info(retired)){
    await requireBytes(retired,json(job));await requireBytes(receipt,json(job));
    await unchanged(destination,job.file);
    await marker(destination,job).release();
    return job;
   }
  }else await absent(destination,receipt,destination+'.migration.lock',destination+'.sqlite-migrated.json');
  store=new SQLiteStateStore({path:source});
  const state=validateMigrationState(await store.load());
  if(!store.integrityCheck())throw fail('migration_database_corrupt');
  const stateSha256=digest(state),bytes=json(state);
  if(!job){
   job={format,jobId:randomUUID(),source,sourceFile,destination,stateSha256,revision:state.revision,
     counts:counts(state),capturedAt:new Date().toISOString()};
   await save(control,'rollbackJob',job,controlPath);
  }
  if(job.revision!==state.revision||job.stateSha256!==stateSha256)throw fail('rollback_source_changed');
  const pending=marker(destination,job),stage=destination+'.rollback-'+job.jobId;
  await pending.hold();
  await onPhase('rollback_prepared');
  if(!job.file){
   await absent(destination);
   if(!await info(stage))await writeNew(stage,bytes);
   await requireBytes(stage,bytes,'rollback_roundtrip_mismatch');
   if(digest(JSON.parse(await readFile(stage,'utf8')))!==stateSha256)throw fail('rollback_roundtrip_mismatch');
   job.file={...await regular(stage),fileSha256:sha(bytes)};
   await save(control,'rollbackJob',job,controlPath);
   await onPhase('rollback_validated');
  }
  await pending.check();
  if(!await info(destination)){
   await unchanged(stage,job.file);
   await link(stage,destination);await syncParent(destination);
   await onPhase('rollback_linked');
  }
  if(await info(stage)){
   await unchanged(destination,job.file,2);await unchanged(stage,job.file,2);
   await unlink(stage);await syncParent(stage);
  }
  await unchanged(destination,job.file);
  await onPhase('rollback_published');
  await pending.check();await unchanged(destination,job.file);
  await seal(receipt,job);await onPhase('rollback_receipt');
  await sameFile(source,job.sourceFile);await requireBytes(receipt,json(job));
  await unchanged(destination,job.file);
  if(digest(await store.load())!==job.stateSha256)throw fail('rollback_source_changed');
  await seal(retired,job);await onPhase('rollback_retired');
  await requireBytes(retired,json(job));await unchanged(destination,job.file);
  await store.close();store=undefined;
  await pending.release();await onPhase('rollback_complete');
  return job;
 }finally{try{await store?.close();}finally{await control.close();}}
}
