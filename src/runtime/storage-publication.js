// Offline publication is create-only. Resume checks identifiers and the
// exact staged file even when an unrelated file contains the same World.
import {randomUUID} from 'node:crypto';
import {basename,dirname,join,resolve} from 'node:path';
import {link,lstat,mkdir,open,readFile,realpath,unlink} from 'node:fs/promises';
import {fileDigest} from './sqlite-restore.js';

export const fail=code=>Object.assign(Error(code),{code});
export const json=value=>JSON.stringify(value,null,2)+'\n';
export async function info(path){
 try{return await lstat(path,{bigint:true});}
 catch(error){if(error.code!=='ENOENT')throw error;return null;}
}
export async function regular(path,links=1){
 const stat=await info(path);
 if(!stat?.isFile()||stat.isSymbolicLink()||stat.nlink!==BigInt(links))throw fail('migration_regular_file_required');
 return {dev:String(stat.dev),ino:String(stat.ino)};
}
export async function syncParent(path){
 const directory=await open(dirname(path),'r');
 try{await directory.sync();}finally{await directory.close();}
}
export async function paths(first,last){
 const canonical=async path=>join(await realpath(dirname(resolve(path))),basename(path));
 const source=await canonical(first);
 const sourceFile=await regular(source);
 await mkdir(dirname(resolve(last)),{recursive:true,mode:0o700});
 const destination=await canonical(last);
 if(source===destination||[destination+'.migration.lock',destination+'.rollback.json',destination+'.rollback-control.sqlite',
    destination+'.migration.json'].includes(source)||destination===source+'.migration-control.sqlite'||
    destination===source+'.migration.lock'||destination===source+'.sqlite-migrated.json'||
    destination===source+'.rolled-back.json')throw fail('migration_requires_separate_destination');
 // Both directories must support durable publication before a job is claimed.
 await syncParent(source);await syncParent(destination);
 for(const dir of new Set([dirname(source),dirname(destination)]))
  if(await info(join(dir,'restore-quarantine.json')))throw fail('restore_quarantined');
 return {source,sourceFile,destination};
}
export async function writeNew(path,bytes){
 const stage=path+'.publish-'+randomUUID();
 const fd=await open(stage,'wx',0o600);
 try{
  try{await fd.writeFile(bytes);await fd.sync();}finally{await fd.close();}
  await link(stage,path);
 }finally{await unlink(stage);}
 await syncParent(path);
}
export async function sameFile(path,identity,links=1){
 const file=await regular(path,links);
 if(file.dev!==identity.dev||file.ino!==identity.ino)throw fail('publication_identity_mismatch');
}
export async function unchanged(path,identity,links=1){
 await sameFile(path,identity,links);
 if(await fileDigest(path)!==identity.fileSha256)throw fail('publication_content_changed');
 await sameFile(path,identity,links);
}
export async function requireBytes(path,expected,reason='publication_receipt_conflict'){
 await regular(path);
 if(!(await readFile(path)).equals(Buffer.from(expected)))throw fail(reason);
}
export async function seal(path,value){
 const bytes=json(value);
 if(await info(path))await requireBytes(path,bytes);
 else await writeNew(path,bytes);
}
export function marker(path,job){
 const name=path+'.migration.lock',value={format:'pwce-storage-publication.v1',jobId:job.jobId,
  source:job.source,destination:job.destination};
 const check=()=>requireBytes(name,json(value),'publication_lock_changed');
 return {
  hold:()=>seal(name,value),check,
  async release(){
   if(!await info(name))return;
   await check();await unlink(name);await syncParent(name);
  }
 };
}
export async function absent(...paths){
 for(const path of paths)if(await info(path))throw fail('migration_destination_exists');
}
