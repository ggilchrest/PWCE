import { writeOrCheckGenerated } from './generated-output.mjs';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';

export async function generateActionEvidence({kind,version,dependencies,orderedDependencies=false,embedded=[],logVersion=false}){
 const root='contracts/action-'+kind,paths=[root+'/profile.json',root+'/evidence.schema.json'];
 const sources=await Promise.all(paths.map(path=>readFile(path))),profile=JSON.parse(sources[0]),schema=JSON.parse(sources[1]);
 if(profile.profileId!=='pwce-action-'+kind+'.v1'||profile.profileVersion!==version||profile.schemaRef!==schema.$id)throw new Error('unsupported '+kind+' contract');
 for(const [field,path] of dependencies){
  const dependency=JSON.parse(await readFile(path)),pin=Object.fromEntries(['bundleId','bundleVersion','bundleDigest'].map(key=>[key,dependency[key]]));
  if(orderedDependencies?JSON.stringify(profile[field])!==JSON.stringify(pin):!isDeepStrictEqual(profile[field],pin))throw new Error(kind+' dependency mismatch');
 }
 for(const [name,path] of embedded)if(!isDeepStrictEqual(schema.$defs[name],JSON.parse(await readFile(path))))throw new Error('embedded public schema differs from its dependency');
 const aggregate=createHash('sha256'),artifacts=paths.map((path,index)=>{aggregate.update(path).update('\0').update(sources[index]);return {path,sha256:createHash('sha256').update(sources[index]).digest('hex')};});
 const artifact={reference:schema.$id,sha256:artifacts[1].sha256,byteLength:sources[1].length,mediaType:'application/schema+json',schemaRef:schema.$schema};
 const bundle={...profile,digestAlgorithm:'sha256-ordered-path-bytes-v1',bundleDigest:aggregate.digest('hex'),artifacts,schemaArtifact:artifact};
 const output=`// Generated exclusively from public action-${kind} contracts.\nconst freeze=value=>{if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;};\nexport const ${kind}Contracts=freeze(${JSON.stringify(bundle,null,2)});\nexport const ${kind}Schema=freeze(${JSON.stringify({artifact,schemaJson:sources[1].toString('utf8')},null,2)});\n`;
 await writeOrCheckGenerated([[root+'/bundle-manifest.json',JSON.stringify(bundle,null,2)+'\n'],['src/actions/'+kind+'-contracts.js',output]], {bundleId:bundle.bundleId,...(logVersion?{bundleVersion:bundle.bundleVersion}:{}),bundleDigest:bundle.bundleDigest});
}
