import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
const paths=['contracts/incident-evidence/profile.json','contracts/incident-evidence/request.schema.json','contracts/incident-evidence/response.schema.json'],sources=await Promise.all(paths.map(path=>readFile(path))),aggregate=createHash('sha256');
const artifacts=paths.map((path,i)=>{aggregate.update(path).update('\0').update(sources[i]);return {path,sha256:createHash('sha256').update(sources[i]).digest('hex')};});
const bundle={...JSON.parse(sources[0]),digestAlgorithm:'sha256-ordered-path-bytes-v1',bundleDigest:aggregate.digest('hex'),artifacts};
const source=`// Generated exclusively from public incident-evidence contracts.\nexport const incidentContracts=Object.freeze(${JSON.stringify(bundle,null,2)});\nexport const incidentRequestSchema=${sources[1].toString().trim()};\nexport const incidentResponseSchema=${sources[2].toString().trim()};\n`;
let equal=true;for(const [path,bytes]of [['contracts/incident-evidence/bundle-manifest.json',JSON.stringify(bundle,null,2)+'\n'],['src/gateway/incident-contracts.js',source]]){if(process.argv.includes('--write'))await writeFile(path,bytes);else if(await readFile(path,'utf8').catch(()=>'')!==bytes)equal=false;}
console.log(JSON.stringify({bundleId:bundle.bundleId,bundleDigest:bundle.bundleDigest,byteIdentical:equal}));if(!equal)process.exitCode=1;
