import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {lstat,readFile,mkdir,realpath,rm} from 'node:fs/promises';
import {resolve,dirname,join,basename,isAbsolute} from 'node:path';
import {StateStore} from './state-store.js';
import {createStateBackup,restoreStateBackup} from './recovery.js';
import {canonicalStateDigest} from './backup-stream.js';
import {validateMigrationState} from './sqlite-migration.js';
import {info,json,regular,writeNew,sameFile} from './storage-publication.js';
import bundle from '../../contracts/gateway/bundle-manifest.json' with {type:'json'};

const metadata='paired-world.json',filename='state-backup.json';
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const check=value=>{if(!value)throw Error('paired_world_input_invalid');};
async function privatePath(path){
 const root=await realpath(path);
 check(isAbsolute(path)&&resolve(path)===root);
 for(let p=(await lstat(root)).isDirectory()?root:dirname(root);;p=dirname(p)){
  check(!await info(join(p,'.git')));
  if(p===dirname(p))return root;
 }
}
async function fresh(path,operation){
 await privatePath(dirname(path));
 await mkdir(path,{mode:0o700});
 const owner=await lstat(path,{bigint:true});
 try{return await operation();}
 catch(error){
  const current=await info(path);
  if(current?.isDirectory()&&current.ino===owner.ino&&current.dev===owner.dev)
   await rm(path,{recursive:true,force:true});
  throw error;
 }
}
function describe(state,backend,receipt){
 const refs=Object.values(state.actions).filter(action=>
  ['started','admitted','outcome_unknown','timed_out','cancelled','partially_succeeded'].includes(action.status)||
   action.result?.externalEffectOccurred==='unknown').map(action=>({
    actionRef:action.actionRef,attemptRef:action.attemptRef??null,state:action.status,
    operationDigest:hash(action.idempotencyKey??null)
   }));
 const objects=Object.values(state.objectAssistance?.attempts??{}).map(entry=>entry.receipt)
  .filter(item=>['running','outcomeUnknown'].includes(item.state))
  .map(({actionRef,requestDigest,state})=>({actionRef,requestDigest,state}));
 check(refs.length+objects.length<=4096&&state.studioAuth===null);
 const pending={actions:refs,objects};
 return {
  kind:'pwce.paired-world.v1',backend,revision:state.revision,schemaVersion:state.schemaVersion,
  worldRef:state.worldRef,backupVersion:receipt.format,capturedAt:receipt.capturedAt,integritySha256:receipt.integrity.value,
  gateway:{id:bundle.bundleId,version:bundle.bundleVersion,sha256:bundle.bundleDigest},
  eventCursor:state.audit.reduce((max,item)=>item.type==='gateway.event'?Math.max(max,Number(item.event.cursor)):max,0),
  conditionSequence:state.urgentConditions?.sequence??null,
  observations:state.observations.length,approvals:Object.keys(state.approvals).length,
  pending,pendingDigest:hash(pending),excluded:['studioAuth','liveGrants','runtimeSessions','sourceConnections','rawMedia']
 };
}
function summary(boundary){
 const {backend,revision,schemaVersion,integritySha256,capturedAt,pendingDigest,pending}=boundary;
 return {kind:boundary.kind,backend,revision,schemaVersion,integritySha256,capturedAt,pendingDigest,
  pending:pending.actions.length+pending.objects.length};
}
async function checked(folder,backend){
 const raw=join(folder,filename),manifest=join(folder,metadata);
 await regular(raw);await regular(manifest);
 const rawBytes=await readFile(raw),manifestBytes=await readFile(manifest);
 const archive=JSON.parse(rawBytes),boundary=JSON.parse(manifestBytes);
 check(archive.format==='pwce-state-backup.v1'&&archive.integrity?.schemeId==='sha256-jcs-v1'&&
   Number.isFinite(Date.parse(archive.capturedAt))&&archive.integrity.value===await canonicalStateDigest(archive.state));
 const state=validateMigrationState(archive.state);
 check(isDeepStrictEqual(boundary,describe(state,backend,archive)));
 return {boundary,state,files:[[filename,rawBytes],[metadata,manifestBytes]].map(([path,bytes])=>({
  path,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')
 }))};
}

async function readPrimary(path,backend){
 await privatePath(path);const source=await regular(path);
 const db=new StateStore({path,backend,readOnly:true});
 let state;
 try{state=validateMigrationState(await db.load());}finally{await db.close?.();}
 await sameFile(path,source);
 return state;
}

// Compare actions, subsequent reconciliation, approvals and enrollment on
// their own owner. New sensor samples need no fresh action decision. The
// caller receives only a verdict bound to the original export and revision.
export async function pairedActions(path,backend,source){
 check(isAbsolute(source)&&['sqlite','json'].includes(backend));
 await privatePath(source);
 const {state,boundary}=await checked(source,backend);
 const primary=await readPrimary(path,backend);
 const matched=primary.worldRef===state.worldRef&&primary.revision>=state.revision&&
  isDeepStrictEqual(primary.actions,state.actions)&&isDeepStrictEqual(primary.approvals,state.approvals)&&
  isDeepStrictEqual(primary.objectAssistance,state.objectAssistance);
 return {kind:'pwce.paired-actions.v1',backend,backupRevision:state.revision,sourceRevision:primary.revision,
  integritySha256:boundary.integritySha256,matched};
}

/** Operator-selected private export. A detached read pins one World
 * revision. Never copy Studio login material into the paired generation. */
export async function pairedSnapshot(path,backend,destination){
 check(['sqlite','json'].includes(backend)&&isAbsolute(destination));
 const state=await readPrimary(path,backend);
 return fresh(destination,async()=>{
  state.studioAuth=null;
  const result=await createStateBackup({load:async()=>state},join(destination,filename));
  const declared=describe(state,backend,result);
  await writeNew(join(destination,metadata),json(declared));
  const {boundary,files}=await checked(destination,backend);
  return {...summary(boundary),files};
 });
}

/** This command can create only a fresh, quarantined copy. No Studio,
 * connection to a source, device binding or action service is constructed. */
export async function pairedRestore(path,backend,source){
 check(isAbsolute(path)&&['sqlite','json'].includes(backend)&&basename(path)==='world.'+backend);
 await privatePath(source);
 const {boundary}=await checked(source,backend);
 const directory=dirname(path);
 return fresh(directory,async()=>{
  const quarantine={status:'quarantined',backend,liveBindingsAllowed:false,dispatchAllowed:false,
   restoredAt:new Date().toISOString(),pendingDigest:boundary.pendingDigest};
  await writeNew(join(directory,'restore-quarantine.json'),json(quarantine));
  const receipt=await restoreStateBackup(path,join(source,filename),{backend,exclusive:true});
  check(receipt.integrity.value===boundary.integritySha256&&receipt.schemaVersion===boundary.schemaVersion);
  if(backend==='json')check(await canonicalStateDigest(JSON.parse(await readFile(path,'utf8')))===boundary.integritySha256);
  const result={...summary(boundary),quarantined:true,automaticDispatch:false,offlineVerification:
   backend==='sqlite'?'pwce-sqlite-restore.v1':'verified-json-readback'};
  await writeNew(join(directory,'offline-receipt.json'),json(result));
  return result;
 });
}
