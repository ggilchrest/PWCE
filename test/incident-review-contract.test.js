import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {incidentReview,reviewRequestSchema,reviewResponseSchema} from '../src/gateway/incident-review-contracts.js';
import {incidentContracts} from '../src/gateway/incident-contracts.js';

test('the public review artifact, exact v1 dependency and independent fixtures reproduce',()=>{
  const run=execFileSync(process.execPath,['scripts/generate-incident-review.mjs'],{encoding:'utf8'});
  assert.equal(JSON.parse(run).byteIdentical,true);
  assert.equal(incidentReview.requires.bundleDigest,incidentContracts.bundleDigest);
  const pair=JSON.parse(readFileSync('contracts/incident-review/fixtures.json','utf8'));
  const ajv=new Ajv({strict:true});addFormats(ajv);
  const request=ajv.compile(reviewRequestSchema),response=ajv.compile(reviewResponseSchema);
  assert.ok(request(pair.request));assert.ok(response(pair.response));
  assert.equal(pair.request.metadataDigest,createHash('sha256').update('[]').digest('hex'));
  assert.equal(request({...pair.request,metadataDigest:pair.invalid.digest}),false);
  assert.equal(response({...pair.response,validForMs:pair.invalid.badDuration}),false);
  assert.equal(response({...pair.response,media:'unexpected'}),false);
  assert.equal(request({...pair.request,operation:'media'}),false);
});
