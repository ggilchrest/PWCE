import { writeOrCheckGenerated } from './generated-output.mjs';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';

export async function generateRecoveryContracts({kind, schemaNames, dependencies, original, evidencePath, exportPrefix}) {
 const root='contracts/'+kind+'-recovery',paths=[root+'/profile.json',...schemaNames.map(name=>root+'/'+name+'.schema.json')];
 const sources=await Promise.all(paths.map(path=>readFile(path))),[profile,...schemas]=sources.map(bytes=>JSON.parse(bytes));
 const [request,response]=schemas;
 if(profile.profileId!=='pwce-'+kind+'-recovery.v1'||profile.profileVersion!=='1.0.0'||profile.requestSchemaRef!==request.$id||profile.responseSchemaRef!==response.$id)throw new Error('unsupported '+kind+' recovery profile');
 for(const [field,path] of dependencies){
  const dependency=JSON.parse(await readFile(path));if(!isDeepStrictEqual(profile[field],Object.fromEntries(['bundleId','bundleVersion','bundleDigest'].map(key=>[key,dependency[key]]))))throw new Error(kind+' recovery dependency mismatch');
 }
 if(!isDeepStrictEqual(response.$defs[original],JSON.parse(await readFile(evidencePath))))throw new Error('original admission schema mismatch');
 const aggregate=createHash('sha256'),artifacts=paths.map((path,index)=>{aggregate.update(path).update('\0').update(sources[index]);return {path,sha256:createHash('sha256').update(sources[index]).digest('hex')};});
 const schemaArtifacts=schemas.map((schema,i)=>({reference:schema.$id,sha256:artifacts[i+1].sha256,byteLength:sources[i+1].length,mediaType:'application/schema+json',schemaRef:schema.$schema}));
 const bundle={...profile,digestAlgorithm:'sha256-ordered-path-bytes-v1',bundleDigest:aggregate.digest('hex'),artifacts,schemaArtifacts};
 const output=`// Generated exclusively from public ${kind}-recovery contracts.\nconst freeze=value=>{if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;};\nexport const ${exportPrefix}RecoveryContracts=freeze(${JSON.stringify(bundle,null,2)});\nexport const ${exportPrefix}RecoverySchemas=freeze(${JSON.stringify(sources.slice(1).map((bytes,i)=>({artifact:schemaArtifacts[i],schemaJson:bytes.toString('utf8')})),null,2)});\n`;
 await writeOrCheckGenerated([[root+'/bundle-manifest.json',JSON.stringify(bundle,null,2)+'\n'],['src/gateway/'+kind+'-recovery-contracts.js',output]], {bundleId:bundle.bundleId,bundleDigest:bundle.bundleDigest});
}
