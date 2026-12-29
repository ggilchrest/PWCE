import test from "node:test";
import assert from "node:assert/strict";
import {fork} from "node:child_process";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import {mkdtemp,rm,readdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";

import {dispatchBundle} from "../src/gateway/dispatch-bundle.js";
import seed from "../contracts/compatibility/tier5-fixture.json" with {type:"json"};

async function host(t,target) {
  const dir=await mkdtemp(join(tmpdir(),"standalone-pwce-host-"));
  const proc=fork(resolve("scripts/tier5-qualification-host.mjs"),[],{
    stdio:["ignore","ignore","inherit","ipc"],cwd:dir,env:{HOME:dir,TMPDIR:dir,TEMP:dir,TMP:dir}
  });
  const exited=once(proc,"exit");
  t.after(async()=>{
    try{
      if(proc.connected)proc.disconnect();
      const timer=setTimeout(()=>proc.kill("SIGKILL"),3000);
      const [code]=await exited;
      clearTimeout(timer);
      assert.equal(code,0);
      assert.deepEqual(await readdir(dir),[]);
    }finally{await rm(dir,{recursive:true,force:true});}
  });
  const control=async(op,data={})=>{
    const id=randomUUID();
    const received=once(proc,"message");
    proc.send({op,id,...data});
    const [response]=await Promise.race([received,exited.then(()=>{throw Error("Host exited");})]);
    assert.equal(response.id,id);
    assert.equal(response.error,undefined);
    return response.result;
  };
  const session=await control("start",{target});
  assert.equal(session.target,target);assert.equal(session.liveEffects,false);
  assert.equal(session.storage,target==="fixture"?"json":"sqlite");
  assert.match(session.url,/^http:\/\/127\.0\.0\.1:\d+$/);
  async function http(path,body,authenticated=true) {
    const r=await fetch(session.url+"/gateway/v1/"+path,{
      method:body?"POST":"GET",headers:{"content-type":"application/json",
        ...(authenticated?{authorization:"Bearer "+session.token}:{}),
        ...(path==="dispatch"?{"x-pwce-dispatcher-token":session.dispatcherToken,
          "x-pwce-dispatch-contract":dispatchBundle.bundleDigest}:{})},
      ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(3000)
    });
    return {status:r.status,body:await r.json()};
  }
  return {http,control};
}

for(const target of ["fixture","authenticated"])test(target+" exposes only disposable, authenticated HTTP and recovers with new authority",{timeout:15000},async t=>{
  const {http,control}=await host(t,target);
  assert.equal((await http("profile",undefined,false)).status,401);
  const authorize=async()=> {
    const reply=await http("authority",{siteRefs:["home.one"]});
    assert.equal(reply.status,201);
    return reply.body.authorityContextRef;
  };
  let auth=await authorize();
  const request=(operation,data={})=>http("request",{authorityContextRef:auth,operation,siteRef:"home.one",...data});
  const read=async()=>request("context.query",{mode:"current",externalEntityId:"sensor.sample",property:"state"});
  const health=await request("health.get");
  assert.equal(health.body.sourceCount,2);
  assert.equal(JSON.stringify(health).includes("home.two"),false);
  assert.equal((await read()).body.value,false);
  await control("withdrawPrepared");
  const blocked=await request("context.getPreparedInputs");
  assert.equal(blocked.status,401);
  assert.equal(blocked.body.error.code,"authority_context_invalidated");
  assert.equal(Object.hasOwn(blocked.body,"inputs"),false);
  await control("grant");
  auth=await authorize();
  assert.equal((await request("context.getPreparedInputs")).status,200);
  await control("observe",{kind:"sample"});
  assert.equal((await read()).body.value,true);
  await control("cut");
  await assert.rejects(read());
  await control("reconnect");
  assert.equal((await read()).body.value,true,"A transport interruption preserves current authority");
  await control("restart");
  assert.equal((await read()).status,401);
  auth=await authorize();
  assert.equal((await read()).body.value,true);
  assert.equal((await control("stats")).calls,0);
});

for(const target of ["fixture","authenticated"])test(target+" durably admits and starts before one target contact despite a lost response and restart",{timeout:15000},async t=>{
  const {control,http}=await host(t,target);
  const scope=async()=>{
    const identity=seed.identity;
    const auth=await http("authority",{...identity,siteRefs:[seed.light.siteRef]});
    assert.equal(auth.status,201);
    return {...identity,authorityContextRef:auth.body.authorityContextRef,worldRef:seed.worldRef,executionEnvironmentRef:seed.executionEnvironmentRef};
  };
  const current=await scope();
  const snapshot=await http("request",{...current,operation:"capabilities.getSnapshot"});
  assert.equal(snapshot.status,200);
  const request={...current,...seed.light,profileId:"pwce-agent-gateway.v1",profileVersion:"1.0.0",
    dispatchProfileId:dispatchBundle.dispatchProfileId,dispatchProfileVersion:dispatchBundle.dispatchProfileVersion,
    operation:"authority.authorizeDispatch",requestId:randomUUID(),correlationId:randomUUID(),
    deadline:new Date(Date.parse(seed.epoch)+30000).toISOString(),snapshotRef:snapshot.body.snapshotRef,
    capabilityRef:"home.light.set_level",capabilityVersion:"1.0.0",capabilityOperation:"light.set_level",
    idempotencyKey:randomUUID(),approvalRequired:false,approvalRef:null};
  const denied=await http("request",request);
  assert.equal(denied.body.error.code,"trusted_dispatch_only");
  const proposed={...request,idempotencyKey:randomUUID(),approvalRequired:true};
  const pending=await http("dispatch",proposed);
  assert.equal(pending.body.status,"approval_required",JSON.stringify(pending.body.error));
  const {approvalRef,approval}=pending.body;
  const reviewed=await control("review",{approvalRef,confirmationDigest:approval.confirmationDigest});
  assert.equal(reviewed.reviewed,approvalRef);
  const substitution=await http("dispatch",{...proposed,approvalRef,parameters:{level:0.5}});
  assert.notEqual(substitution.body.status,"admitted");
  assert.equal((await control("stats")).calls,0);
  await control("failAdmission");
  const no=await http("dispatch",request);
  assert.equal(no.body.error.code,"fixture_admission_failed");
  assert.equal((await control("proof")).actions,0);
  assert.equal((await control("stats")).calls,0);
  const reviewedRequest={...proposed,approvalRef};
  const before=(await control("stats")).dispatches;
  await control("loseAfterContact");
  const admitted=await http("dispatch",reviewedRequest);
  assert.equal(admitted.status,200,JSON.stringify(admitted.body.error));
  assert.equal(admitted.body.status,"admitted");
  const {actionRef}=admitted.body;
  assert.equal((await control("stats")).dropped,0,"Admission must reach the caller");
  await assert.rejects(http("dispatch",{...reviewedRequest,operation:"capabilities.invoke",actionRef}));
  assert.equal((await control("stats")).dropped,1);
  await control("restart");
  const result=await http("request",{...await scope(),operation:"capabilities.getInvocation",actionRef});
  assert.equal(result.status,200);
  assert.equal(result.body.status,"known");
  assert.equal(result.body.action.actionRef,actionRef);
  assert.equal(result.body.action.result.status,"succeeded");
  const stats=await control("stats");
  assert.equal(stats.durableAttempts,1);assert.equal(stats.calls,1);
  assert.equal(stats.dispatches-before,2,"No additional dispatch while reading the result");
});
