import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {emptyState,StateStore} from "../src/runtime/state-store.js";
import {registerSite,registerSource} from "../src/domain/identity.js";
import {ingestObservation} from "../src/domain/observation-service.js";
import {GatewayService} from "../src/gateway/gateway-service.js";

const siteRef="home.one",sourceRef="synthetic.primary",externalEntityId="sensor.fixture",property="temperature";
const at=s=>new Date(Date.UTC(2027,0,7,21,55,s)).toISOString();
async function setup(t,backend="json") {
  const work=await mkdtemp(join(tmpdir(),"pwce-bounds-"));
  const store=new StateStore({backend,state:emptyState(),...(backend==="sqlite"?{path:join(work,"local.sqlite")}:{})});
  await store.transaction(state=>{
    for(const site of [siteRef,"home.two"])registerSite(state,{siteRef:site});
    registerSource(state,{siteRef,sourceRef});
  });
  const gateway=new GatewayService({store,clock:()=>new Date(at(8))});
  t.after(async()=>{await gateway.close();await store.close?.();await rm(work,{recursive:true,force:true});});
  const config={token:randomUUID(),principalRef:"agent.fixture",siteRefs:[siteRef,"home.two"]};
  gateway.registerPrincipal(config);
  const {authorityContextRef}=gateway.issueAuthorityContext(config);
  const observe=(value,seconds,id=externalEntityId)=>ingestObservation(store,{
    siteRef,sourceRef,externalEntityId:id,property,eventTime:at(seconds),value,freshnessMs:10000
  },{now:()=>new Date(at(8))});
  const request=(mode,extra={})=>gateway.requestAuthenticated({operation:"context.query",token:config.token,
    authorityContextRef,siteRef,...(mode==="search"?{}:{externalEntityId,property}),mode,...extra});
  return {observe,request,store};
}

for (const backend of ["json","sqlite"]) {
  test(backend+" history boundaries use explicit zones, exact instants and stable inclusive paging",async t=>{
    const {observe,request}=await setup(t,backend);
    for(let second=1;second<=4;second++)await observe(second,second);
    const from="2027-01-07T15:55:02-06:00",to=at(3),limit=1;
    const first=await request("history",{from,to,limit,detail:"evidence"});
    assert.deepEqual(first.observations.map(row=>row.value),[2]);
    assert.equal(first.detail,"evidence");
    const cursor=first.nextCursor;
    const last=await request("history",{from:at(2),to,limit,cursor});
    assert.deepEqual(last.observations.map(row=>row.value),[3]);
    assert.equal(last.hasMore,false);
    await assert.rejects(request("history",{from,to,limit,cursor,property:"state"}),{code:"invalid_request"});
    const then=await request("asOf",{asOf:from,limit:1});
    assert.equal(then.asOf,at(2));
    assert.equal(then.selected.value,2);
    await observe(5,5);
    await assert.rejects(request("history",{from,to,limit,cursor}),{code:"cursor_stale"});
    assert.equal((await request("asOf",{asOf:from})).selected.value,2);
  });
  test(backend+" refuses unzoned, impossible and reversed instants before selecting history",async t=>{
    const {request}=await setup(t,backend);
    for(const bad of [0,null,true,{},["2027-01-07"],"2027-01-07","2027-01-07T21:55:00",
      "2027-02-29T00:00:00Z","2027-01-07T24:00:00Z","2027-01-07T00:00:00.0001Z","not a timestamp"]) {
      await assert.rejects(request("history",{from:bad}),{code:"invalid_request"});
      await assert.rejects(request("asOf",{asOf:bad}),{code:"invalid_request"});
    }
    await assert.rejects(request("history",{from:at(2),to:at(1)}),{code:"invalid_request"});
  });
  test(backend+" one-site arrays bind the actual site and catalog searches describe coverage",async t=>{
    const {observe,request,store}=await setup(t,backend);
    await observe(false,1);await observe(true,2,"sensor.other");
    await store.transaction(state=>{for(const e of Object.values(state.entities))e.displayName="Blue object";});
    const one=await request("current",{siteRef:undefined,siteRefs:[siteRef]});
    assert.equal(one.siteRef,siteRef);assert.equal(one.value,false);
    const search=await request("search",{text:"BLUE"});
    assert.equal(search.matches.length,2);
    assert.ok(search.limitations.some(item=>/catalog/i.test(item)));
    const none=await request("search",{text:"yellow"});
    assert.equal(none.matches.length,0);assert.equal(none.knowledgeState,"unknown");
    assert.ok(none.limitations.length);
  });
}

test("query fields and item ceilings cannot be ignored for other modes or wider scopes",async t=>{
  const {request}=await setup(t);
  for(const [mode,input] of [
    ["current",{maxAgeMs:2592000001}],["current",{maxAgeMs:-1}],["current",{detail:null}],
    ["current",{maxBytes:255}],["current",{maxBytes:262145}],["current",{allowStale:0}],
    ["current",{from:at(2)}],["current",{cursor:"later"}],["history",{asOf:at(2)}],
    ["history",{cursor:"m".repeat(513)}],["history",{limit:0}],["history",{limit:101}],
    ["asOf",{asOf:at(2),to:at(1)}],["search",{text:22}],["search",{text:"x".repeat(257)}],
    ["search",{cursor:"unused"}],["current",{siteRefs:[siteRef]}],
    ["current",{siteRef:undefined,siteRefs:[siteRef,siteRef]}],
    ["explain",{siteRef:undefined,siteRefs:[siteRef,"home.two"]}],
    ["current",{externalEntityId:3}],["history",{property:["state"]}]
  ])await assert.rejects(request(mode,input),{code:"invalid_request"},mode+JSON.stringify(input));
  await assert.rejects(request("current",{siteRef:undefined,siteRefs:[siteRef,"home.two"],limit:1}),{code:"limit_exceeded"});
  await assert.rejects(request("current",{maxBytes:256}),{code:"limit_exceeded"});
});

test('a long qualified identifier always produces a usable bounded continuation',async t=>{
  const {request,observe}=await setup(t);
  const name="sensor."+"é".repeat(121);
  await observe(1,1,name);await observe(2,2,name);
  const input={externalEntityId:name,limit:1,from:at(1),to:at(2)};
  const a=await request('history',input);
  assert.ok(a.nextCursor?.length<=512);
  const b=await request('history',{...input,cursor:a.nextCursor});
  assert.equal(b.observations[0].value,2);
  await assert.rejects(request('history',{...input,cursor:a.nextCursor+'!'}),{code:'invalid_request'});
});
