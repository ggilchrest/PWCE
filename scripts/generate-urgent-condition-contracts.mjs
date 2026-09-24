import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
const paths=['contracts/urgent-conditions/profile.json','contracts/urgent-conditions/schema.json'];
const bytes=await Promise.all(paths.map(path=>readFile(path))),aggregate=createHash('sha256');
const artifacts=paths.map((path,i)=>{aggregate.update(path).update('\0').update(bytes[i]);return {path,sha256:createHash('sha256').update(bytes[i]).digest('hex')};});
const bundle={...JSON.parse(bytes[0]),digestAlgorithm:'sha256-ordered-path-bytes-v1',bundleDigest:aggregate.digest('hex'),artifacts};
const source=`// Generated exclusively from contracts/urgent-conditions; do not edit.\nexport const urgentConditionContracts=Object.freeze(${JSON.stringify(bundle,null,2)});\nexport const urgentConditionSchema=${bytes[1].toString().trim()};\n`;
let equal=true;
for(const [path,value]of [['contracts/urgent-conditions/bundle-manifest.json',JSON.stringify(bundle,null,2)+'\n'],['src/gateway/urgent-condition-contracts.js',source]]){
 if(process.argv.includes('--write'))await writeFile(path,value);
 else if(await readFile(path,'utf8').catch(()=>'')!==value)equal=false;
}
console.log(JSON.stringify({bundleId:bundle.bundleId,bundleVersion:bundle.bundleVersion,bundleDigest:bundle.bundleDigest,byteIdentical:equal}));if(!equal)process.exitCode=1;
