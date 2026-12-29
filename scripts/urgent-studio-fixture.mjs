// Separate Studio control process for synthetic cross-owner acceptance.
// No public ingress route, deployment credential, network device or relay.
import {mock} from 'node:test';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,rm} from 'node:fs/promises';
import {once} from 'node:events';
import {createStudioHttpServer} from '../src/http/dev-server.js';
import {StateStore} from '../src/runtime/state-store.js';
import {urgentConditionContracts} from '../src/gateway/urgent-condition-contracts.js';

if(!process.send)throw Error('Fixture requires a local controller');
process.umask(0o077);
const root=await mkdtemp(join(tmpdir(),'urgent-studio-'));
const token=randomUUID(),binding={bindingRef:'condition.fixture',sourceRef:'source.fixture',siteRef:'home.one',
  worldRef:'world.personal.v1',eventClasses:['fixture.urgent'],zoneRef:'shop',basis:'synthetic',enabled:true,
  maximumSeverity:'critical',maximumFreshnessMs:30000,maximumInputAgeMs:5000};
let db,app,ingress,port,sequence=0,now;
const saved=new Map();
async function open(){
  db=new StateStore({path:join(root,'world.sqlite'),backend:'sqlite'});
  app=await createStudioHttpServer({store:db,env:{PWCE_GATEWAY_TOKEN:token},
    conditionSource:{bindings:[binding],connect:async source=>{
      ingress=source;
      return {async close(){ingress=null;}};
    }}});
  app.server.listen(port??0,'127.0.0.1');await once(app.server,'listening');
  port=app.server.address().port;
  await ingress.setOnline(binding.bindingRef,true);
}
async function close(){
  await app?.close();
  await db?.close();
  app=db=null;
}
async function request({op,epoch,zone,key,ms}){
  if(op==='start'&&!app){
    if(epoch!=='2027-01-07T21:55:00.000Z'||zone!==binding.zoneRef)throw Error();
    now=Date.parse(epoch);
    mock.timers.enable({apis:['Date'],now});
    await open();
    const {sourceRef,worldRef,siteRef,zoneRef}=binding;
    return {baseUrl:'http://127.0.0.1:'+port,token,worldRef,siteRef,binding:{sourceRef,worldRef,siteRef,zoneRef,
      eventClass:binding.eventClasses[0],label:'Synthetic source'},bundleDigest:urgentConditionContracts.bundleDigest,liveEffects:false};
  }
  if(!app)throw Error();
  if(op==='restart'){await close();await open();return {ready:true};}
  if(op==='time'){
    if(!Number.isSafeInteger(ms)||ms<=0||ms>600000)throw Error();
    mock.timers.tick(ms);now+=ms;return {now};
  }
  if(op==='offline'||op==='online'){
    await ingress.setOnline(binding.bindingRef,op==='online');
    return {online:op==='online'};
  }
  if(op==='stats'){
    const state=(await db.load()).urgentConditions;
    return {cursor:state.sequence,receipts:Object.values(state.acknowledgments).map(a=>[a.conditionRef,a.revision]),
      records:Object.values(state.conditions).map(c=>({id:c.conditionRef,revision:c.revision,status:c.status,qualification:c.qualification.state}))};
  }
  if(!['open','resolve','update','duplicate','stale','conflict'].includes(op)||!/^[a-z]{1,32}$/.test(key))throw Error();
  const retry=op==='duplicate'||op==='conflict';
  if(retry&&!saved.has(key))throw Error();
  const next=retry?structuredClone(saved.get(key)):{
    conditionKey:key,eventRef:'fixture.'+(++sequence),sourceRevision:sequence,eventClass:'fixture.urgent',severity:'critical',
    transition:op==='stale'?'open':op,summary:'Synthetic untrusted producer text.',
    occurredAt:new Date(now-(op==='stale'?6000:0)).toISOString(),freshUntil:new Date(now+25000).toISOString(),
    expiresAt:new Date(now+30000).toISOString(),
    qualification:{state:'qualified',confidence:0.9,limitations:[],evidenceRefs:['synthetic.example']}};
  if(op==='conflict')next.summary='Different content';
  try{
    const {condition,duplicate}=await ingress.emit(binding.bindingRef,next);
    saved.set(key,next);
    return {status:condition.status,revision:condition.revision,conditionRef:condition.conditionRef,duplicate};
  }catch(error){
    if(['condition_source_unavailable','condition_terminal','condition_event_identity_conflict','condition_input_stale','condition_source_revision_stale'].includes(error.code))
      return {denied:error.code};
    throw error;
  }
}
let serial=Promise.resolve();
process.on('message',msg=>{
  serial=serial.then(async()=>{
    try{const result=await request(msg);if(process.connected)process.send({id:msg.id,result});}
    catch{if(process.connected)process.send({id:msg.id,error:'urgent_fixture_failure'});}
  });
});
process.once('disconnect',async()=>{
  try{await serial;await close();}
  finally{mock.timers.reset();await rm(root,{recursive:true,force:true});}
});
