import assert from "node:assert/strict";
import test from "node:test";
import {createHash,randomUUID} from "node:crypto";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {spawnSync} from "node:child_process";
import {mkdtemp,readFile,rm,writeFile,symlink,unlink} from "node:fs/promises";
import {gatewayProfile} from "../src/gateway/gateway-service.js";
import {validateCompatibilityLock} from "../src/gateway/compatibility-lock.js";
import {tier5ProducerInputs,validateTier5} from "../src/gateway/compatibility-tier5.js";

const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
const catalog=JSON.parse(await readFile("contracts/compatibility/tier5-cases.json","utf8"));
const requiredOperations=JSON.parse(await readFile("contracts/gateway/operation-catalog.json","utf8")).operations.map(row=>row.operation);
const runCli=(...args)=>spawnSync(process.execPath,["scripts/validate-pwce-compatibility-lock.mjs",...args],{encoding:"utf8"});

// Generate a lock solely to test the validator. No case in this file is a
// claim that the provider, consumer, transport or target actually ran.
async function sample(t,fixtureOverride){
  const dir=await mkdtemp(join(tmpdir(),"tier5-validator-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  async function put(name,data){
    const buf=Buffer.isBuffer(data)?data:Buffer.from(JSON.stringify(data)+"\n");
    await writeFile(join(dir,name),buf,{flag:"wx",mode:0o600});
    return name+"#sha256="+sha(buf);
  }
  const extensions=[];
  for(const name of ["capabilities","action-admission","action-invocation","gateway-dispatch","admission-recovery","approval-recovery"]){
    const {bundleId,bundleVersion,bundleDigest}=JSON.parse(await readFile("contracts/"+name+"/bundle-manifest.json","utf8"));
    extensions.push({bundleId,bundleVersion,bundleDigest});
  }
  const reference=await put("fixtures.json",fixtureOverride??await readFile("contracts/compatibility/tier5-fixture.json"));
  const pins={...tier5ProducerInputs(),schemaVersion:"1.0.0",runId:randomUUID(),fixtureDigest:reference.split("=")[1],
    producerRevision:"a".repeat(40),consumerRevision:"b".repeat(40),compositionRevision:"c".repeat(40),
    adapterRevision:"b".repeat(40),environment:"synthetic-loopback",extensions,
    lifestreamProfile:{profileId:"lifestream-pwce.v1",profileVersion:"1.0.0",schemaStatus:"published",
      schemaDigest:"d".repeat(64),operationCatalogDigest:sha(JSON.stringify(requiredOperations)),
      fixtures:[{fixtureSetId:"lifestream.pwce.mapping",fixtureSetVersion:"1.0.0",status:"published",sha256:"e".repeat(64)}]}};
  const startedAt=new Date(Date.now()-2000).toISOString();
  const runRef=await put("run.json",{schemaVersion:"1.0.0",pins,startedAt,finishedAt:new Date().toISOString()});
  const results=[];
  for(const target of catalog.targets)for(const scenario of catalog.cases){
    const result={target,...scenario,observed:scenario.expected,status:"pass",fixtureDigest:pins.fixtureDigest,
      startedAt,durationMs:1.2,failureReason:null};
    const evidenceRef=await put([target,result.operation,result.caseId,"json"].join("."),{
      schemaVersion:"1.0.0",runId:pins.runId,producerRevision:pins.producerRevision,
      consumerRevision:pins.consumerRevision,compositionRevision:pins.compositionRevision,result,
      assertions:1,transport:target==="fixture"?"deterministic-http":"authenticated-file-http"
    });
    results.push({...result,runRef,evidenceRef});
  }
  const lock={lockVersion:"0.1.0",pwceBundle:pins.pwceBundle,pwceProfile:gatewayProfile,
    lifestreamProfile:pins.lifestreamProfile,adapterRevision:pins.adapterRevision,environment:pins.environment,
    requiredOperations,results};
  await put("lock.json",lock);await put("pins.json",pins);
  return {lock,pins,dir,cli:()=>runCli(join(dir,"lock.json"),"--tier5",join(dir,"pins.json"))};
}

test("strict Tier 5 establishes exact operation and target coverage independently of historical compatibility",async t=>{
  const f=await sample(t);
  assert.equal(new Set(f.lock.results.map(r=>r.target+"/"+r.operation)).size,24);
  assert.equal(f.lock.results.length,80);
  assert.deepEqual(await validateTier5(f.lock,f.pins,f.dir),[]);
  assert.equal(f.cli().status,0);
  const prior={...f.lock,requiredOperations:["health.get"],results:[{target:"fixture",status:"deferred"}]};
  assert.deepEqual(validateCompatibilityLock(prior),[]);
  assert.ok((await validateTier5(prior,f.pins,f.dir)).length);
  assert.equal(runCli(join(f.dir,"lock.json"),"--tier5").status,2);
});

test("the known validator fixture fails closed on stale, partial, duplicated or inconsistent evidence",async t=>{
  const {lock,pins,dir}=await sample(t);
  const corruptions={
    empty:l=>l.results=[],missing:l=>l.results.pop(),nonUnique:l=>l.results[1]=l.results[0],
    noSecondTarget:l=>l.results=l.results.filter(r=>r.target==="fixture"),
    unknown:l=>l.requiredOperations[3]="operation.unknown",subset:l=>l.requiredOperations.shift(),
    wrongTarget:l=>l.results[0].target="real_gateway",skip:l=>l.results[2].status="deferred",
    failure:l=>l.results[6].status="fail",wrongObservation:l=>l.results[0].observed="unknown",
    evidenceSwap:l=>l.results[0].evidenceRef=l.results[1].evidenceRef,wrongRun:l=>l.results[0].runRef="earlier",
    staleTime:l=>l.results[0].startedAt="2020-01-01T00:00:00.000Z",elapsed:l=>l.results[4].durationMs=-1,
    fixture:l=>l.results[6].fixtureDigest="d".repeat(64),profile:l=>l.lifestreamProfile.fixtures[0].sha256="1".repeat(64),
    schema:l=>l.unknown=0,missingPin:l=>delete l.pwceProfile.health,version:l=>l.lockVersion="0.0.1",
    pair:(_l,p)=>p.consumerRevision="7".repeat(40),host:(_l,p)=>p.producerRevision="9".repeat(40),
    noExtensions:(_l,p)=>p.extensions=[],swappedRun:(_l,p)=>p.runId=randomUUID(),
    stalePins:(_l,p)=>p.caseCatalogSha256="d".repeat(64),invalidDigest:(_l,p)=>p.fixtureDigest="broken",
    extensions:(_l,p)=>p.extensions[0].bundleDigest="b".repeat(64),
    unrelated:l=>l.results[0].extra="synthetic-only",downgraded:l=>l.requiredOperations.reverse(),
  };
  for(const [name,alter] of Object.entries(corruptions)){
    const a=structuredClone(lock),b=structuredClone(pins);
    alter(a,b);
    assert.ok((await validateTier5(a,b,dir)).length,name);
  }
});

test("the strict CLI reads only bounded original evidence and refuses a changed file, link or missing receipt",async t=>{
  const f=await sample(t);
  const file=join(f.dir,f.lock.results.at(-1).evidenceRef.split("#")[0]),bytes=await readFile(file);
  await writeFile(file,Buffer.concat([bytes,Buffer.from(" ")]));
  assert.equal(f.cli().status,1);
  await unlink(file);assert.ok((await validateTier5(f.lock,f.pins,f.dir)).length);
  if(process.platform!=="win32"){
    await writeFile(join(f.dir,"copy"),bytes);await symlink(join(f.dir,"copy"),file);
    assert.ok((await validateTier5(f.lock,f.pins,f.dir)).length);
    await unlink(file);
  }
  await writeFile(file,bytes);
  await writeFile(join(f.dir,"fixtures.json"),"{}");
  assert.equal(f.cli().status,1);
});

test("composition receives the published profile and deterministic producer digests through the public entry point",()=>{
  const read=()=>spawnSync(process.execPath,["scripts/gateway-tier5-inputs.mjs"],{encoding:"utf8"});
  const first=read(),second=read();
  assert.equal(first.status,0);
  assert.equal(second.status,0);
  assert.equal(first.stdout,second.stdout);
  assert.deepEqual(JSON.parse(first.stdout),{gatewayProfile,inputs:tier5ProducerInputs()});
});

test("producer inputs pin the actual declared qualification data even when a submitted run rewrites all its own hashes",async t=>{
  const f=await sample(t,{mode:"other"});
  assert.deepEqual(await validateTier5(f.lock,f.pins,f.dir),["invalid Tier 5 input bindings"]);
  assert.equal(tier5ProducerInputs().fixtureDigest,sha(await readFile("contracts/compatibility/tier5-fixture.json")));
});
