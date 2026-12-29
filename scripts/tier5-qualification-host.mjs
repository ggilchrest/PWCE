// Local qualification only. No external target or input path is accepted.
// The two hosts use the same dated observations, grants and counted output.
// One uses the dispatch fixture's binding, the other runs the Studio server.
import {createServer} from "node:http";
import {mock} from "node:test";
import {once} from "node:events";
import {randomUUID,createHash} from "node:crypto";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {StateStore,emptyState} from "../src/runtime/state-store.js";
import {registerSite,registerSource} from "../src/domain/identity.js";
import {ingestObservation} from "../src/domain/observation-service.js";
import {ActionService} from "../src/actions/action-service.js";
import {ApprovalService} from "../src/actions/approval-service.js";
import {createGatewayHttpBinding} from "../src/http/gateway-server.js";
import {createStudioHttpServer} from "../src/http/dev-server.js";

if(!process.send||process.argv.length!==2)throw Error("An isolated controller is required.");
process.umask(0o077);
const bytes=await readFile(new URL("../contracts/compatibility/tier5-fixture.json",import.meta.url));
const fixtureDigest=createHash("sha256").update(bytes).digest("hex");
const {siteRefs,sourceRefs,readings,epoch,principalRef,light}=JSON.parse(bytes);
const start=Date.parse(epoch);
mock.timers.enable({apis:["Date"],now:start});
const root=await mkdtemp(join(tmpdir(),"tier5-"));
const token=randomUUID(),dispatcherToken=randomUUID(),username="reviewer",password=randomUUID();
let server,store,binding,service,port,target,storage,stopTask,uncertain=false,offline=false,hasGrant=true;
let cut=false,withdraw=false,drop=null,dropAfter=null,changedTarget=false,failCommit=false;
const stats={calls:0,dispatches:0,checks:0,durableAttempts:0,requests:0,streams:0,dropped:0,restarts:0};

async function seed(){
  await store.transaction(state=>{
    for(const siteRef of siteRefs)registerSite(state,{siteRef});
    for(const [i,sourceRef] of sourceRefs.entries()){
      const siteRef=i===2?siteRefs[1]:siteRefs[0];
      registerSource(state,{siteRef,sourceRef,sourceKind:"synthetic"});
      Object.assign(state.sources[sourceRef],{status:"online",lastEventTime:new Date(start-1000).toISOString()});
    }
  });
  for(const {ms,...row} of readings)await ingestObservation(store,{...row,eventTime:new Date(start+ms).toISOString()});
}

function grant(allow){
  hasGrant=allow;
  service.actionService.registerGrant({principalRef,siteRefs:allow?[siteRefs[0]]:[],capabilityRefs:allow?["home.light.set_level"]:[]});
}

function instrument() {
  // Revoke immediately after data selection but before disclosure.
  const read=store.preparedState?.bind(store)??(()=>store.load());
  store.preparedState=async(...args)=>{
    const current=await read(...args);
    if(withdraw){withdraw=false;grant(false);}
    return current;
  };
  const transaction=store.transaction.bind(store);
  store.transaction=(fn,...args)=>transaction((state,tx)=>{
    const count=failCommit?Object.keys(state.actions).length:0;
    const result=fn(state,tx);
    if(failCommit&&Object.keys(state.actions).length>count){
      failCommit=false;
      throw Object.assign(Error("Simulated durable admission interruption"),{code:"fixture_admission_failed"});
    }
    return result;
  },...args);
}

function countedTarget(){
  return {
    identity:"synthetic.stable-light",
    async checkPreconditions(action){
      stats.checks++;
      const allowed=!changedTarget&&action.executionEnvironmentRef==="test"&&
        action.siteRef===light.siteRef&&action.targetEntityId===light.targetEntityId&&action.operation==="light.set_level";
      return {allowed,reasonCode:allowed?"synthetic_ready":"synthetic_unavailable",observed:null};
    },
    async invoke(action){
      stats.calls++;
      // Even this synthetic target requires the durable started attempt.
      const row=(await store.load()).actions[action.actionRef];
      if(row?.status!=="started"||!row.attemptRef||row.attemptRef!==action.attemptRef||
         action.executionEnvironmentRef!=="test"||action.targetEntityId!==light.targetEntityId||
         action.siteRef!==light.siteRef||action.parameters.level!==light.parameters.level)
        throw Error("Invalid synthetic target call");
      stats.durableAttempts++;
      return uncertain?{status:"outcome_unknown",externalEffectOccurred:"unknown",reasonCode:"synthetic_lost_reply"}:
        {status:"succeeded",externalEffectOccurred:true,observed:{level:action.parameters.level}};
    }
  };
}

async function boot(first){
  store=new StateStore({backend:storage,path:join(root,"world."+storage),...(first?{state:emptyState()}:{})});
  if(first)await seed();
  const approvalService=new ApprovalService({store});
  service={siteRef:siteRefs[0],siteRefs,sourceRef:sourceRefs[0],entityId:light.targetEntityId,approvalService,liveEffectsEnabled:false,
    actionService:new ActionService({store,target:countedTarget(),approvalService,liveEffectsEnabled:false}),
    runtimeStatus:()=>({status:"synthetic"}),stop(){}};
  instrument();
  if(target==="authenticated"){
    const env={PWCE_GATEWAY_TOKEN:token,PWCE_GATEWAY_DISPATCHER_TOKEN:dispatcherToken,
      PWCE_GATEWAY_PRINCIPAL_REF:principalRef,PWCE_GATEWAY_SITE_REFS:siteRefs.join(","),PWCE_ENABLE_LIVE_EFFECTS:"false",
      PWCE_STUDIO_USERNAME:username,PWCE_STUDIO_PASSWORD:password,PWCE_STUDIO_RECOVERY_CODES:randomUUID()};
    ({server}=await createStudioHttpServer({store,env,service}));
    if(!hasGrant)grant(false);
  }else{
    grant(hasGrant);
    binding=createGatewayHttpBinding({store,token,dispatcherToken,actionService:service.actionService,siteRefs,principalRef});
    server=createServer(async(req,res)=>{
      try{
        if(!await binding.handle(req,res,new URL(req.url,"http://127.0.0.1").pathname)){
          res.writeHead(404);res.end();
        }
      }catch{res.destroy();}
    });
  }
  // A link outage, unlike a service restart, must not destroy the owned
  // database, scoped grants or cursor. Refuse new connections before HTTP.
  server.prependListener("connection",socket=>{if(cut)socket.destroy();});
  server.prependListener("request",(req,res)=>{
    const path=new URL(req.url,"http://127.0.0.1").pathname;
    if(path==="/gateway/v1/request")stats.requests++;
    if(path==="/gateway/v1/events")stats.streams++;
    if(path==="/gateway/v1/dispatch"&&req.method==="POST"){
      stats.dispatches++;
      // The end-to-end workflow admits and invokes over one route. Keep
      // the admission response, lose only the reply following target contact.
      if(dropAfter!==null){
        const end=res.end;
        res.end=function(...args){
          if(dropAfter!==null&&stats.durableAttempts>dropAfter){
            dropAfter=null;stats.dropped++;res.destroy();return res;
          }
          return end.apply(this,args);
        };
      }
    }
    if(drop===path&&req.method==="POST"){
      drop=null;
      // The handler finishes the real commit before the simulated wire loss.
      res.end=()=>{stats.dropped++;res.destroy();return res;};
    }
  });
  server.listen(port??0,"127.0.0.1");
  await once(server,"listening");
  port=server.address().port;
  offline=false;
}

async function close(){
  if(server?.listening) {
    const stopped=once(server,"close");
    server.close();server.closeAllConnections();
    await stopped;
  }
  binding?.gateway.close();
  await store?.close?.();
  server=store=binding=service=null;
  offline=true;
}

async function review({approvalRef,confirmationDigest}){
  const record=(await store.load()).approvals[approvalRef];
  const request=record?.gatewayReview?.request;
  if(record?.status!=="pending"||record.confirmationDigest!==confirmationDigest||
      request?.targetEntityId!==light.targetEntityId||request.parameters?.level!==light.parameters.level||
      request.siteRef!==light.siteRef||request.executionEnvironmentRef!=="test")throw Error();
  if(target==="authenticated"){
    const origin="http://127.0.0.1:"+port;
    const post=(route,data,headers={})=>fetch(origin+route,{method:"POST",redirect:"error",signal:AbortSignal.timeout(3000),
      headers:{origin,"content-type":"application/json",...headers},body:JSON.stringify(data)});
    const login=await post("/api/session",{username,password});
    if(!login.ok||!(await login.json()).authenticated)throw Error();
    const headers={cookie:login.headers.get("set-cookie").split(";")[0]};
    try{
      const approval=await post("/api/approvals/"+approvalRef+"/approve",{confirmationDigest},headers);
      if(!approval.ok||(await approval.json()).status!=="approved")throw Error();
    }finally{await (await post("/api/session/logout",{},headers)).arrayBuffer();}
  }else{
    // Deterministic host has no Studio UI. Keep this simulated review
    // isolated to its own approval service and current immutable snapshot.
    const approvedBy="synthetic.reviewer",now=new Date().toISOString();
    const result=await service.approvalService.approve({approvalRef,confirmationDigest,approvedBy,
      humanProof:{principalRef:approvedBy,authenticationMethod:"password",authenticatedAt:now,verifiedAt:now},
      assertCurrent:()=>binding.gateway.assertApprovalSnapshot(record.gatewaySnapshot)});
    if(result.status!=="approved")throw Error();
  }
  return {reviewed:approvalRef};
}

async function control(msg){
  const {op}=msg;
  if(op==="start"&&!target&&["fixture","authenticated"].includes(msg.target)){
    target=msg.target;
    storage=target==="fixture"?"json":"sqlite";
    await boot(true);
    return {target,storage,fixtureDigest,liveEffects:false,url:"http://127.0.0.1:"+port,token,dispatcherToken,
    };
  }
  if(!target)throw Error();
  if(op==="stats")return {...stats,offline};
  if(op==="restart"){await close();await boot(false);stats.restarts++;return {restarted:true};}
  if(offline)throw Error();
  switch(op){
    case "review": return review(msg);
    case "cut": cut=true;server.closeAllConnections();break;
    case "reconnect": cut=false;break;
    case "disconnect": server.closeAllConnections(); break;
    case "offline": await close(); break;
    case "withdrawPrepared": withdraw=true; break;
    case "revoke": grant(false);break;
    case "grant": grant(true);break;
    case "changeTarget": changedTarget=true;break;
    case "resetTarget": changedTarget=false;break;
    case "failAdmission": failCommit=true;break;
    case "loseDispatch": drop="/gateway/v1/dispatch";break;
    case "loseAfterContact": dropAfter=stats.durableAttempts;break;
    case "uncertain": uncertain=true;break;
    case "advance": {
      if(!Number.isSafeInteger(msg.ms)||msg.ms<1||msg.ms>3600000)throw Error();
      mock.timers.tick(msg.ms);
      break;
    }
    case "observe": {
      if(!["sample","history","secondary"].includes(msg.kind))throw Error();
      const row=readings[msg.kind==="secondary"?1:msg.kind==="sample"?0:6];
      const {observation}=await ingestObservation(store,{...row,eventTime:new Date().toISOString(),value:msg.kind==="history"?3:!row.value});
      return {evidenceRef:observation.recordId};
    }
    case "proof": {
      const state=await store.load();
      const trace=state.audit.filter(item=>item.type==="gateway.trace").at(-1);
      return {actions:Object.keys(state.actions).length,approvals:Object.keys(state.approvals).length,
        trace:trace?{count:trace.events.length,correlationId:trace.correlationId,namespace:trace.traceNamespace}:null};
    }
    default:throw Error();
  }
  return {ok:true};
}

let serial=Promise.resolve();
process.on("message",msg=>{
  serial=serial.then(async()=>{
    if(stopTask)return;
    try{
      const result=await control(msg);
      if(process.connected)process.send({id:msg.id,result});
    }catch{
      if(process.connected)process.send({id:msg.id,error:"fixture_request_failed"});
    }
  });
});
function shutdown(){
  return stopTask??=(async()=>{
    try{await serial;await close();}
    finally{mock.timers.reset();await rm(root,{recursive:true,force:true});}
  })();
}
process.once("disconnect",()=>void shutdown());
process.once("SIGTERM",()=>void shutdown().then(()=>process.exit(0)));
