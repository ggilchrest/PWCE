import {readFile,writeFile,mkdir,realpath,lstat,rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,dirname,resolve,sep} from 'node:path';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {incidentResponseSchema} from '../gateway/incident-contracts.js';
import {IncidentService} from './incident-service.js';
const ajv=new Ajv({strict:true});addFormats(ajv);const validate=ajv.compile(incidentResponseSchema.properties.incidents.items);
const digest=b=>createHash('sha256').update(b).digest('hex');
async function privatePath(path){const canonical=await realpath(path);for(let p=canonical;;p=dirname(p)){if(existsSync(join(p,'.git')))throw Error('Incident recovery custody must be outside Git');if(p===dirname(p))break;}return canonical;}
async function metadata(directory){const path=join(directory,'incidents.json'),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size>4*1024*1024)throw Error('Invalid incident recovery metadata');const bytes=await readFile(path);const state=JSON.parse(bytes);if(state.version!==1||!Array.isArray(state.incidents)||state.incidents.length>2000||new Set(state.incidents.map(i=>i.evidenceRef)).size!==state.incidents.length||state.incidents.some(({attempts,policyFence,...i})=>policyFence!==undefined&&!/^[a-f0-9]{64}$/.test(policyFence)||!Number.isInteger(attempts)||attempts<0||attempts>3||!validate(i)||(i.state==='ready')!==!!i.media))throw Error('Invalid incident recovery state');return {bytes,state};}
/** Reads a stable custody generation; concurrent retention/expiry makes the export fail for retry. */
export async function createIncidentBackup(source,destination,{paired=false}={}){
 source=await privatePath(source);const parent=await privatePath(dirname(resolve(destination)));const target=join(parent,resolve(destination).split(sep).at(-1));if(target.startsWith(source+sep)||target===source)throw Error('Incident recovery destination must be separate');
 const before=await metadata(source);await mkdir(destination,{mode:0o700});
 try{
  await writeFile(join(destination,'incidents.json'),before.bytes,{mode:0o600,flag:'wx'});
  for(const i of before.state.incidents??[]){if(i.state!=='ready')continue;if(!/^pwce:incident:[a-f0-9-]{36}$/.test(i.evidenceRef)||!Number.isInteger(i.media?.bytes)||i.media.bytes<1||i.media.bytes>64*1024*1024)throw Error('Invalid incident recovery media');const name=i.evidenceRef.slice(14)+'.media',path=join(source,name),info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size!==i.media.bytes)throw Error('Incident recovery media changed');const bytes=await readFile(path);if(digest(bytes)!==i.media.sha256)throw Error('Incident recovery digest mismatch');await writeFile(join(destination,name),bytes,{mode:0o600,flag:'wx'});}
  if(!(await metadata(source)).bytes.equals(before.bytes))throw Error('Incident custody changed during backup; retry');
  const service=new IncidentService({directory:destination,quotaBytes:1024**4,automatic:false});
  try{
   const {state,bytes}=await metadata(destination);
   const files=[{path:'incidents.json',bytes:bytes.length,sha256:digest(bytes)}];
   for(const item of state.incidents)if(item.state==='ready'){
    service.media(item.evidenceRef,[item.siteRef]);
    files.push({path:item.evidenceRef.slice(14)+'.media',bytes:item.media.bytes,sha256:item.media.sha256});
   }
   return {schemaVersion:'1.0.0',status:'verified',incidents:state.incidents.length,retained:files.length-1,
    recorderActivated:false,...(paired?{files}:{})};
  }finally{service.close();}
 }catch(error){await rm(destination,{recursive:true,force:true});throw error;}
}
/** Current expiry/deletion/quota state wins. Restored custody is isolated and has no recorder. */
export async function restoreIncidentBackup(source,current,destination){
 current=await privatePath(current);const before=await metadata(current),currentByRef=new Map(before.state.incidents.map(i=>[i.evidenceRef,i]));
 await createIncidentBackup(source,destination);
 try{const restored=(await metadata(destination)).state;for(const i of restored.incidents){const latest=currentByRef.get(i.evidenceRef);if(!latest||latest.state==='expired'||i.state==='ready'&&(latest.state!=='ready'||latest.media?.sha256!==i.media.sha256)){i.state='expired';i.media=null;i.limitations=['Withheld by current incident recovery safety.'];}}
  if(!(await metadata(current)).bytes.equals(before.bytes))throw Error('Incident safety changed during restore');await writeFile(join(destination,'incidents.json'),JSON.stringify(restored),{mode:0o600});const service=new IncidentService({directory:destination,quotaBytes:1024**4,automatic:false});try{return {schemaVersion:'1.0.0',status:'verified',incidents:restored.incidents.length,retained:restored.incidents.filter(i=>i.state==='ready').length,authority:'quarantined',recorderActivated:false};}finally{service.close();}
 }catch(error){await rm(destination,{recursive:true,force:true});throw error;}
}
