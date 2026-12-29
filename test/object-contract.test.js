import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {objectBundle,objectSchemas,operations,objectCapabilities} from '../src/gateway/object-contracts.js';
import {gatewayBundle} from '../src/gateway/gateway-bundle.js';

test('selected object extension carries all schema pairs and deterministic closed fixtures at the exact core pin',()=>{
 const response=execFileSync(process.execPath,['scripts/generate-object-contracts.mjs'],{encoding:'utf8'});
 assert.equal(JSON.parse(response).byteIdentical,true);
 assert.equal(objectBundle.requires.bundleDigest,gatewayBundle.bundleDigest);
 const hash=createHash('sha256');
 for(const artifact of objectBundle.artifacts){
   const bytes=readFileSync(artifact.path);
   assert.equal(createHash('sha256').update(bytes).digest('hex'),artifact.sha256);
   hash.update(artifact.path).update('\0').update(bytes);
 }
 assert.equal(hash.digest('hex'),objectBundle.bundleDigest);
 const fixtures=JSON.parse(readFileSync('contracts/object-assistance/fixtures.json'));
 assert.deepEqual(Object.keys(fixtures.cases).sort(),Object.keys(operations).sort());
 const ajv=new Ajv({strict:true,ownProperties:true});addFormats(ajv);
 for(const [op,entry]of Object.entries(operations)){
   const sample=fixtures.cases[op];
   for(const side of ['input','result']){
    const schema=objectSchemas[entry[side]];
    assert.ok(schema);assert.ok(Buffer.byteLength(JSON.stringify(schema))<=16384,entry[side]);
    const test=ajv.compile(schema);
    assert.ok(test(sample[side]),op+' '+JSON.stringify(test.errors));
    assert.equal(test({...sample[side],rawMedia:'unexpected'}),false);
   }
 }
 assert.deepEqual(Object.keys(fixtures.parameters).sort(),Object.keys(objectCapabilities).sort());
 for(const [name,descriptor]of Object.entries(objectCapabilities)){
  const input=ajv.compile(objectSchemas[descriptor.input]);
  const parameters=fixtures.parameters[name];
  assert.ok(input(parameters));
  assert.equal(input({...parameters,identity:'guess'}),false);
  assert.equal(descriptor.approval,'exact');
  assert.equal(descriptor.grant,'explicit');
  assert.ok(ajv.compile(objectSchemas[descriptor.result]));
  const propose=ajv.compile(objectSchemas[operations['effect.propose'].input]);
  assert.ok(propose({...fixtures.cases['effect.propose'].input,effect:{capability:name,parameters}}));
 }
 for(const example of fixtures.refusals)assert.equal(ajv.compile(objectSchemas[operations[example.operation].input])(example.input),false);
 assert.equal(operations['effect.dispatch'].transport,'trusted');
 assert.equal(operations['item.locate'].kind,'read');
});
