import { writeOrCheckGenerated } from './lib/generated-output.mjs';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
const paths=['contracts/incident-review/profile.json','contracts/incident-review/request.schema.json','contracts/incident-review/response.schema.json','contracts/incident-review/fixtures.json'],sources=await Promise.all(paths.map(path=>readFile(path))),aggregate=createHash('sha256');
const artifacts=paths.map((path,i)=>{aggregate.update(path).update('\0').update(sources[i]);return {path,sha256:createHash('sha256').update(sources[i]).digest('hex')};});
const bundle={...JSON.parse(sources[0]),digestAlgorithm:'sha256-ordered-path-bytes-v1',bundleDigest:aggregate.digest('hex'),artifacts};
const source=`// Generated exclusively from public incident-review contracts.\nexport const incidentReview=Object.freeze(${JSON.stringify(bundle,null,2)});\nexport const reviewRequestSchema=${sources[1].toString().trim()};\nexport const reviewResponseSchema=${sources[2].toString().trim()};\n`;
await writeOrCheckGenerated([['contracts/incident-review/bundle-manifest.json',JSON.stringify(bundle,null,2)+'\n'],['src/gateway/incident-review-contracts.js',source]], {bundleId:bundle.bundleId,bundleDigest:bundle.bundleDigest});
