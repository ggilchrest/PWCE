import test from 'node:test';
import { assertPinnedArtifacts } from './helpers/pinned-artifacts.js';
import assert from 'node:assert/strict';
import {createRecoveryFixture} from './helpers/recovery-gateway-fixture.js';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {approvalRecoveryContracts as bundle,approvalRecoverySchemas} from '../src/gateway/approval-recovery-contracts.js';
import {StateStore} from '../src/runtime/state-store.js';
import {ApprovalService} from '../src/actions/approval-service.js';
import {dispatchBundle} from '../src/gateway/dispatch-bundle.js';
const hash=value=>createHash('sha256').update(value).digest('hex');
const [validRequest,validResponse,validEvidence]=approvalRecoverySchemas.map(item=>{const ajv=new Ajv2020({strict:true,strictRequired:false});addFormats(ajv);return ajv.compile(JSON.parse(item.schemaJson));});
async function fixture(t,options={}){
 const {scope,request,fingerprint,clock,...rest}=await createRecoveryFixture(t,options,true);
 const query=()=>({...structuredClone(scope),profileId:'pwce-agent-gateway.v1',profileVersion:'1.0.0',approvalProfileId:bundle.profileId,approvalProfileVersion:bundle.profileVersion,operation:'authority.recoverApproval',requestId:randomUUID(),correlationId:request.correlationId,deadline:new Date(clock().getTime()+30000).toISOString(),idempotencyKey:request.idempotencyKey,requestFingerprint:fingerprint,originalSnapshotRef:request.snapshotRef});
 const headers={'x-pwce-approval-recovery-contract':bundle.bundleDigest};
 return {...rest,request,query,headers,clock};
}
const recover=f=>f.send('/approval-recovery',f.query(),f.headers);
const requestApproval=f=>f.send('/dispatch',f.request,f.dispatchHeaders);
function known(result){assert.equal(result.status,200,JSON.stringify(result.body));assert.ok(validResponse(result.body),JSON.stringify(validResponse.errors));assert.equal(result.body.status,'known');assert.ok(validEvidence(result.body.approvalEvidence),JSON.stringify(validEvidence.errors));return result.body.approvalEvidence;}
function unknown(result){assert.equal(result.status,200,JSON.stringify(result.body));assert.ok(validResponse(result.body),JSON.stringify(validResponse.errors));assert.equal(result.body.status,'unknown');assert.equal(result.body.approvalEvidence,null);}

test('approval recovery publishes a deterministic separate bundle and exact schemas',async t=>{
 const f=await fixture(t),result=await f.send('/approval-recovery/bundle');assert.deepEqual(result.body,bundle);await assertPinnedArtifacts(bundle);
 assert.ok(validRequest(f.query()),JSON.stringify(validRequest.errors));assert.equal((await f.send('/approval-recovery/bundle',undefined,{authorization:'Bearer wrong'})).status,401);
});

test('pending approval recovery preserves exact review and snapshot without another request or effect',async t=>{
 const f=await fixture(t),created=await requestApproval(f);assert.equal(created.status,200,JSON.stringify(created.body));assert.equal(created.body.status,'approval_required');
 const before=await f.store.load(),evidence=known(await recover(f));assert.equal(evidence.approvalRef,created.body.approvalRef);assert.equal(evidence.status,'pending');assert.equal(evidence.requestKey,f.request.idempotencyKey);assert.equal(evidence.humanProof,null);assert.equal(hash(evidence.snapshot.snapshotJson),evidence.snapshot.sha256);
 const after=await f.store.load();assert.deepEqual(after.approvals,before.approvals);assert.deepEqual(after.actions,before.actions);assert.equal(f.calls(),0);assert.equal(f.checks(),0);assert.equal(f.reconciles(),0);
});

test('approved and expired original records remain historical evidence without renewed dates',async t=>{
 const f=await fixture(t),created=await requestApproval(f),approval=created.body.approval,proof={principalRef:'human.synthetic',authenticationMethod:'password',authenticatedAt:f.clock().toISOString(),verifiedAt:f.clock().toISOString()};
 await f.approvals.approve({approvalRef:approval.approvalRef,approvedBy:proof.principalRef,confirmationDigest:approval.confirmationDigest,humanProof:proof});const first=known(await recover(f));assert.equal(first.status,'approved');assert.deepEqual(first.humanProof,proof);
 f.advance(130000);const later=known(await recover(f));assert.deepEqual(later,first);assert.ok(Date.parse(later.expiresAt)<f.clock().valueOf());assert.equal(f.calls(),0);assert.equal(f.checks(),0);
});

test('expired pending approval recovery does not mutate expiry state',async t=>{
 const f=await fixture(t);await requestApproval(f);const before=await f.store.load();f.advance(130000);const evidence=known(await recover(f));assert.equal(evidence.status,'pending');assert.ok(Date.parse(evidence.expiresAt)<f.clock().valueOf());assert.deepEqual((await f.store.load()).approvals,before.approvals);
});

test('unknown or changed original approval terms never disclose an identifier',async t=>{
 const f=await fixture(t);unknown(await recover(f));await requestApproval(f);
 for(const change of [{idempotencyKey:'other'},{requestFingerprint:'{}'},{originalSnapshotRef:randomUUID()},{executionEnvironmentRef:'live'}])unknown(await f.send('/approval-recovery',{...f.query(),...change},f.headers));
 const foreign=await f.send('/authority',{assistantRef:'foreign',endpointRef:'endpoint.synthetic',participantRefs:['participant.one','participant.two'],audienceRef:'audience.synthetic',siteRefs:['home.one']});
 unknown(await f.send('/approval-recovery',{...f.query(),assistantRef:'foreign',authorityContextRef:foreign.body.authorityContextRef},f.headers));assert.equal(f.calls(),0);
});

test('approval recovery rejects credentials, contract mismatch, malformed requests and scope changes',async t=>{
 const f=await fixture(t);await requestApproval(f);
 assert.equal((await f.send('/approval-recovery',f.query(),{...f.headers,authorization:'Bearer wrong'})).status,401);
 assert.equal((await f.send('/approval-recovery',f.query(),{'x-pwce-approval-recovery-contract':'wrong'})).status,409);
 for(const change of [{approvalRef:'injected'},{approved:true},{token:f.token},{approvalProfileVersion:'2.0.0'},{deadline:'2026-02-30T00:00:00Z'}])assert.ok((await f.send('/approval-recovery',{...f.query(),...change},f.headers)).status>=400);
 assert.ok((await f.send('/request',f.query())).status>=400);assert.ok((await f.send('/approval-recovery',{...f.query(),participantRefs:['participant.two','participant.one']},f.headers)).status>=400);
 assert.equal(f.calls(),0);
});

test('revocation after approval lookup withholds late evidence',async t=>{
 const f=await fixture(t);await requestApproval(f);const read=f.approvals.readGatewayEvidence.bind(f.approvals);f.approvals.readGatewayEvidence=async input=>{const value=await read(input);f.actions.registerGrant({principalRef:'agent.fixture',siteRefs:[],capabilityRefs:[]});return value;};assert.ok((await recover(f)).status>=400);assert.equal(f.calls(),0);
});

test('corrupt qualified approval bytes fail closed without a fallback record',async t=>{
 const f=await fixture(t);await requestApproval(f);await f.store.transaction(state=>{Object.values(state.approvals)[0].gatewaySnapshot.sha256='0'.repeat(64);});const result=await recover(f);assert.ok(result.status>=400);assert.equal(result.body.error.code,'approval_evidence_corrupt');assert.equal(result.body.approvalEvidence,undefined);assert.equal(f.calls(),0);
});


test('duplicate original approval keys fail closed rather than selecting a record',async t=>{
 const f=await fixture(t);await requestApproval(f);await f.store.transaction(state=>{const original=Object.values(state.approvals)[0],id=randomUUID();state.approvals[id]={...structuredClone(original),approvalRef:id};});const result=await recover(f);assert.equal(result.body.error.code,'approval_evidence_corrupt');assert.equal(f.calls(),0);
});

test('approval recovery enforces byte and current-deadline bounds',async t=>{
 const f=await fixture(t);await requestApproval(f);assert.equal((await f.send('/approval-recovery',' '.repeat(65536)+JSON.stringify(f.query()),f.headers)).body.error.code,'limit_exceeded');
 for(const delta of [-1,30001])assert.equal((await f.send('/approval-recovery',{...f.query(),deadline:new Date(f.clock().valueOf()+delta).toISOString()},f.headers)).body.error.code,'deadline_exceeded');
 assert.equal(f.calls(),0);assert.equal(f.checks(),0);
});

test('original approval evidence survives reopening durable producer storage',async t=>{
 const f=await fixture(t,{persistent:true});await requestApproval(f);const first=known(await recover(f)),reopened=new ApprovalService({store:new StateStore({path:f.path,readOnly:true}),clock:f.clock});
 f.approvals.readGatewayEvidence=input=>reopened.readGatewayEvidence(input);assert.deepEqual(known(await recover(f)),first);assert.equal(f.calls(),0);
});
