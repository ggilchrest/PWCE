import { writeOrCheckGenerated } from './lib/generated-output.mjs';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
const paths=['contracts/incident-evidence/profile.json','contracts/incident-evidence/request.schema.json','contracts/incident-evidence/response.schema.json'],sources=await Promise.all(paths.map(path=>readFile(path))),aggregate=createHash('sha256');
const artifacts=paths.map((path,i)=>{aggregate.update(path).update('\0').update(sources[i]);return {path,sha256:createHash('sha256').update(sources[i]).digest('hex')};});
const bundle={...JSON.parse(sources[0]),digestAlgorithm:'sha256-ordered-path-bytes-v1',bundleDigest:aggregate.digest('hex'),artifacts};
const source=`// Generated exclusively from public incident-evidence contracts.\nexport const incidentContracts=Object.freeze(${JSON.stringify(bundle,null,2)});\nexport const incidentRequestSchema=${sources[1].toString().trim()};\nexport const incidentResponseSchema=${sources[2].toString().trim()};\n`;
await writeOrCheckGenerated([['contracts/incident-evidence/bundle-manifest.json',JSON.stringify(bundle,null,2)+'\n'],['src/gateway/incident-contracts.js',source]], {bundleId:bundle.bundleId,bundleDigest:bundle.bundleDigest});
