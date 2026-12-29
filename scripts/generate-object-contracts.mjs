import {createHash} from 'node:crypto';
import {profile,catalog,schemas,fixtures} from '../contracts/object-assistance/definition.mjs';
import {writeOrCheckGenerated} from './lib/generated-output.mjs';

const directory='contracts/object-assistance/';
const format=value=>JSON.stringify(value,null,2)+'\n';
const outputs=[
 [directory+'profile.json',format(profile)],
 [directory+'operations.json',format(catalog)],
 [directory+'schemas.json','{\n'+Object.entries(schemas).map(([name,value])=>'  '+JSON.stringify(name)+': '+JSON.stringify(value)).join(',\n')+'\n}\n'],
 [directory+'fixtures.json',format(fixtures)]
];
const digest=createHash('sha256');
const artifacts=outputs.map(([path,bytes])=>{
 digest.update(path).update('\0').update(bytes);
 return {path,sha256:createHash('sha256').update(bytes).digest('hex')};
});
const bundle={...profile,digestAlgorithm:'sha256-ordered-path-bytes-v1',bundleDigest:digest.digest('hex'),artifacts};
outputs.push([directory+'bundle-manifest.json',format(bundle)]);
const source=[
 '// Generated from the public PWCE object profile. Keep operation and envelope checks together.',
 "import profile from '../../contracts/object-assistance/bundle-manifest.json' with {type:'json'};",
 "import catalog from '../../contracts/object-assistance/operations.json' with {type:'json'};",
 "import schemas from '../../contracts/object-assistance/schemas.json' with {type:'json'};",
 "function freeze(value){if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;}",
 'export const objectBundle=freeze(profile),operations=freeze(catalog.operations),objectCapabilities=freeze(catalog.capabilities),objectSchemas=freeze(schemas);',''
].join('\n');
outputs.push(['src/gateway/object-contracts.js',source]);
await writeOrCheckGenerated(outputs,{bundleId:bundle.bundleId,bundleDigest:bundle.bundleDigest});
