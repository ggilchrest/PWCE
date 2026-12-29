import {createHash} from 'node:crypto';
import {profile,schema,fixtures} from '../contracts/device-topology/definition.mjs';
import {writeOrCheckGenerated} from './lib/generated-output.mjs';

const directory='contracts/device-topology/';
const format=value=>JSON.stringify(value,null,2)+'\n';
const outputs=[
 [directory+'profile.json',format(profile)],
 [directory+'value.schema.json',format(schema)],
 [directory+'fixtures.json',format(fixtures)]
];
const digest=createHash('sha256');
const artifacts=outputs.map(([path,bytes])=>{
 digest.update(path).update('\0').update(bytes);
 return {path,sha256:createHash('sha256').update(bytes).digest('hex')};
});
const bundle={...profile,digestAlgorithm:'sha256-ordered-path-bytes-v1',bundleDigest:digest.digest('hex'),artifacts};
outputs.push([directory+'bundle-manifest.json',format(bundle)]);
await writeOrCheckGenerated(outputs,{bundleId:bundle.bundleId,bundleDigest:bundle.bundleDigest});
