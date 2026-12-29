import {createHash} from "node:crypto";
import {constants} from "node:fs";
import {open, readFile} from "node:fs/promises";
import {dirname, join, resolve} from "node:path";
import {isDeepStrictEqual as equal} from "node:util";
import Ajv from "ajv/dist/2020.js";
import {gatewayProfile} from "./gateway-service.js";
import {gatewayBundle} from "./gateway-bundle.js";
import {validateCompatibilityLock} from "./compatibility-lock.js";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const contract = name => readFile(new URL("../../contracts/" + name, import.meta.url));
const json = async name => JSON.parse((await contract(name)).toString("utf8"));
const ajv = new Ajv({strict:true});
ajv.addSchema(await json("gateway/pwce-agent-gateway-profile.schema.json"));
const validateSchema = ajv.compile(await json("gateway/pwce-lifestream-compatibility-lock.schema.json"));
const casesBytes = await contract("compatibility/tier5-cases.json");
const fixtureBytes = await contract("compatibility/tier5-fixture.json");
const catalog = JSON.parse(casesBytes.toString("utf8"));
const operations = (await json("gateway/operation-catalog.json")).operations;
const required = operations.map(item => item.operation);
const vectors = await contract("foundation/pwce-shared-contract-vectors.json");
const extensions = new Map();
for (const directory of ["capabilities","gateway-dispatch","action-admission","action-invocation",
  "admission-recovery","approval-recovery","urgent-conditions","incident-evidence"]) {
  const {bundleId,bundleVersion,bundleDigest} = await json(directory + "/bundle-manifest.json");
  extensions.set(bundleId,{bundleId,bundleVersion,bundleDigest});
}
const version = "1.0.0";
const hex = (value,n=64) => typeof value==="string" && value.length===n && /^[a-f0-9]+$/.test(value) && !/^0+$/.test(value);
const uuid = value => typeof value==="string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const timestamp = value => typeof value==="string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value;
const shape = (value,fields) => !!value && typeof value==="object" && !Array.isArray(value) &&
  equal(Object.keys(value).sort(),fields.split(" ").sort());
const key = row => [row.target,row.operation,row.caseId].join("/");
const identity = ({bundleId,bundleVersion,bundleDigest}) => ({bundleId,bundleVersion,bundleDigest});
const expectedRows = catalog.targets.flatMap(target => catalog.cases.map(item=>({target,...item})));
const expectedKeys = new Map(expectedRows.map(row=>[key(row),row]));
const reference = (file,bytes) => file+"#sha256="+sha(bytes);
const caseFile = row => [row.target,row.operation,row.caseId,"json"].join(".");

if (!equal(gatewayProfile.operationCatalog,operations) || !equal(catalog.targets,["fixture","authenticated"]) ||
    catalog.profileId!==gatewayProfile.profileId || catalog.profileVersion!==gatewayProfile.profileVersion ||
    catalog.schemaVersion!==version || !equal([...new Set(catalog.cases.map(row=>row.operation))],required) ||
    expectedKeys.size!==expectedRows.length || required.length!==12 ||
    required.some(name=>catalog.cases.filter(row=>row.operation===name).length<2) ||
    catalog.cases.some(row=>!shape(row,"operation caseId expected") ||
      !/^[a-z][a-z0-9-]*$/.test(row.caseId) || !/^[a-z][a-z0-9-]*$/.test(row.expected))) {
  throw Error("Tier 5 case catalog does not match the published gateway.");
}

/** Public inputs for the producer test suite. Product orchestration obtains
 * the same data from the published files, never from a runtime import. */
export function tier5ProducerInputs() {
  return {
    caseCatalogSha256:sha(casesBytes),fixtureDigest:sha(fixtureBytes),pwceBundle:identity(gatewayBundle),
    generatedClientSha256:gatewayBundle.generatedClient.sha256,
    pwceFixtures:gatewayProfile.fixtures.map(row=>({...row,sha256:sha(vectors)})),
  };
}

function validatePins(pins) {
  if(!shape(pins,"schemaVersion runId producerRevision consumerRevision compositionRevision adapterRevision environment fixtureDigest caseCatalogSha256 pwceBundle generatedClientSha256 pwceFixtures lifestreamProfile extensions") ||
     pins.schemaVersion!==version || !uuid(pins.runId) || pins.environment!=="synthetic-loopback" ||
     ![pins.producerRevision,pins.consumerRevision,pins.compositionRevision,pins.adapterRevision].every(id=>hex(id,40)) ||
     !hex(pins.fixtureDigest))return false;
  for(const [field,value] of Object.entries(tier5ProducerInputs()))if(!equal(pins[field],value))return false;
  const profile=pins.lifestreamProfile;
  if(!shape(profile,"profileId profileVersion schemaStatus schemaDigest operationCatalogDigest fixtures") ||
     profile.profileId!=="lifestream-pwce.v1" || profile.profileVersion!==version || profile.schemaStatus!=="published" ||
     !hex(profile.schemaDigest) || profile.operationCatalogDigest!==sha(JSON.stringify(required)) ||
     !Array.isArray(profile.fixtures) || profile.fixtures.length!==1 ||
     !shape(profile.fixtures[0],"fixtureSetId fixtureSetVersion status sha256") ||
     profile.fixtures[0].fixtureSetId!=="lifestream.pwce.mapping" || profile.fixtures[0].fixtureSetVersion!==version ||
     profile.fixtures[0].status!=="published" || !hex(profile.fixtures[0].sha256))return false;
  if(!Array.isArray(pins.extensions) || pins.extensions.length>extensions.size ||
     pins.extensions.some(item=>!item || !equal(item,extensions.get(item.bundleId))))return false;
  const enabled=new Set(pins.extensions.map(item=>item.bundleId));
  return enabled.size===pins.extensions.length &&
    ["pwce-capability-contracts.bundle.v1","pwce-trusted-dispatch.bundle.v1","pwce-action-admission.bundle.v1",
     "pwce-action-invocation.bundle.v1","pwce-admission-recovery.bundle.v1","pwce-approval-recovery.bundle.v1"].every(id=>enabled.has(id));
}

async function bounded(path,maximum=1024*1024) {
  const handle=await open(path,constants.O_RDONLY | (constants.O_NOFOLLOW??0) | (constants.O_NONBLOCK??0));
  try {
    const stat=await handle.stat();
    if(!stat.isFile() || stat.size===0 || stat.size>maximum)throw Error("Invalid receipt size.");
    const bytes=Buffer.alloc(stat.size+1);
    let n=0;
    while(n<bytes.length){
      const part=await handle.read(bytes,n,bytes.length-n,null);
      if(!part.bytesRead)break;
      n+=part.bytesRead;
    }
    if(n!==stat.size)throw Error("Evidence changed while being read.");
    return bytes.subarray(0,n);
  }finally{await handle.close();}
}

const parse = bytes => JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
export async function readTier5File(path) { return parse(await bounded(path)); }

/** The caller supplies an independently derived run identity. No evidence
 * reference is used as an input path. All filenames come from the static catalog. */
export async function validateTier5(lock, pins, directory, now=Date.now()) {
  if(!validateSchema(lock))return ["invalid gateway lock schema"];
  if(!validatePins(pins))return ["invalid Tier 5 input bindings"];
  const errors=validateCompatibilityLock(lock);
  if(!equal(lock.pwceProfile,gatewayProfile) || !equal(lock.pwceBundle,pins.pwceBundle) ||
     !equal(lock.lifestreamProfile,pins.lifestreamProfile) || lock.adapterRevision!==pins.adapterRevision ||
     lock.environment!==pins.environment || !equal(lock.requiredOperations,required))errors.push("gateway, mapping or operation drift");
  if(lock.results.length!==expectedKeys.size)errors.push("incomplete Tier 5 case count");
  if(errors.length)return errors;
  const results=new Map();
  for(const row of lock.results){
    const id=key(row),declared=expectedKeys.get(id);
    if(!shape(row,"target operation caseId status expected observed fixtureDigest runRef evidenceRef startedAt durationMs failureReason") ||
       !declared || results.has(id) || row.operation!==declared.operation || row.caseId!==declared.caseId ||
       row.target!==declared.target || row.expected!==declared.expected || row.observed!==declared.expected ||
       row.status!=="pass" || row.failureReason!==null || row.fixtureDigest!==pins.fixtureDigest ||
       !timestamp(row.startedAt) || !Number.isFinite(row.durationMs) || row.durationMs<0){
      return ["unknown, duplicated, missing, failed or unverified mandatory case"];
    }
    results.set(id,row);
  }
  try{
    const fixtures=await bounded(join(directory,"fixtures.json"));
    if(sha(fixtures)!==pins.fixtureDigest)return ["fixture bytes differ from the declared run"];
    const runBytes=await bounded(join(directory,"run.json"));
    const run=parse(runBytes);
    if(!shape(run,"schemaVersion pins startedAt finishedAt") || run.schemaVersion!==version ||
       !equal(run.pins,pins) || !timestamp(run.startedAt)||!timestamp(run.finishedAt)||
       run.startedAt>run.finishedAt || Date.parse(run.finishedAt)>now || !Number.isFinite(now))
      return ["stale attempt, clock or repository bindings"];
    const runRef=reference("run.json",runBytes);
    for(const [id,expected] of expectedKeys){
      const row=results.get(id);
      if(row.runRef!==runRef || row.startedAt<run.startedAt ||
         Date.parse(row.startedAt)+Math.floor(row.durationMs)>Date.parse(run.finishedAt)+1)
        return ["stale case evidence for "+id];
      const filename=caseFile(expected);
      const bytes=await bounded(join(directory,filename),16*1024);
      const evidence=parse(bytes);
      const {evidenceRef,runRef:_,...facts}=row;
      if(evidenceRef!==reference(filename,bytes) ||
         !shape(evidence,"schemaVersion runId producerRevision consumerRevision compositionRevision result assertions transport") ||
         evidence.schemaVersion!==version || evidence.runId!==pins.runId ||
         evidence.producerRevision!==pins.producerRevision || evidence.consumerRevision!==pins.consumerRevision ||
         evidence.compositionRevision!==pins.compositionRevision ||
         evidence.transport!==(row.target==="fixture"?"deterministic-http":"authenticated-file-http") ||
         !Number.isSafeInteger(evidence.assertions) || evidence.assertions<1 || !equal(evidence.result,facts))
        return ["invalid or mismatched case evidence for "+id];
    }
  }catch{return ["missing or invalid Tier 5 evidence"];}
  return [];
}

export async function validateTier5Files(lockPath,pinPath) {
  const lock=await readTier5File(lockPath);
  if(!validateSchema(lock))return ["invalid gateway lock schema"];
  const pins=await readTier5File(pinPath);
  return validateTier5(lock,pins,dirname(resolve(lockPath)));
}
