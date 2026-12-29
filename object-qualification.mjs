// Public disposable qualification entry. Production Studio never imports
// this module. The controller supplies synthetic sources through the same
// callbacks as the local-only device host, with no camera driver or network.
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {createStudioHttpServer} from './src/http/dev-server.js';
import {emptyState,StateStore} from './src/runtime/state-store.js';
import {registerSite,registerSource} from './src/domain/identity.js';
import {ingestObservation} from './src/domain/observation-service.js';
import {locationProfile} from './src/domain/person-location.js';
import {operations,objectBundle} from './src/gateway/object-contracts.js';

const keys=['home.one','home.two'];
const sources=['cam.one','cam.two','cam.third'];
export async function prepareObjectQualification({inventory,capture,identify,locationOnly=false}){
 const root=await mkdtemp(join(tmpdir(),'pwce-qualification-'));
 const state=emptyState();
 for(const siteRef of keys)registerSite(state,{siteRef});
 const binding={siteRef:keys[0],externalEntityId:'person.fixture',sourceRef:'presence.one',spaces:['shop','hall'],maxAgeMs:60000};
 if(locationOnly)registerSource(state,{siteRef:keys[0],sourceRef:binding.sourceRef,sourceKind:'fixture'});
 for(const sourceRef of locationOnly?[]:sources)registerSource(state,{siteRef:sourceRef==='cam.third'?keys[1]:keys[0],sourceRef,sourceKind:'fixture'});
 const db=new StateStore({path:join(root,'world.sqlite'),backend:'sqlite',state});
 const token=randomUUID(),dispatcherToken=randomUUID(),recipientRef='fixture.local';
 const profileRef='objects.fixture';
 const grant={revision:1,expiresAt:new Date(Date.now()+600000).toISOString(),capabilities:[
  'context.watch','item.lookup','camera.captureFrame','vision.identifySubject','world.enrollItem','world.searchForObject'],
  sources:[...sources],spaces:['shop','hall'],siteRefs:keys,
  selectors:[{siteRef:keys[0],externalEntityId:'sensor.fixture',property:'state',purpose:'currentReading',maxAgeMs:60000}]};
 let actor,app,port,closing,stream;
 if(locationOnly){
  grant.sources=[binding.sourceRef];grant.capabilities=['context.watch'];
  grant.selectors=[{siteRef:keys[0],externalEntityId:binding.externalEntityId,property:locationProfile.property,
    purpose:locationProfile.purpose,maxAgeMs:binding.maxAgeMs}];
 }
 const authorize=subject=>actor&&actor.assistantRef===subject.assistantRef&&subject.participantRefs.length===1&&
  actor.participantRef===subject.participantRefs[0]&&subject.principalRef==='agent.fixture'&&subject.worldRef===state.worldRef?
  grant:null;
 const open=async()=>{
  app=await createStudioHttpServer({store:db,
   ...(locationOnly?{projectionSources:{enabled:true,worldRef:state.worldRef,
    bindings:[{...binding,kind:'personLocation'}]}}:{}),
   service:{siteRefs:keys,siteRef:keys[0],stop(){}},
   env:{PWCE_GATEWAY_TOKEN:token,PWCE_GATEWAY_DISPATCHER_TOKEN:dispatcherToken},
   objectProfile:{enabled:true,profileRef,recipientRef,authorize,inventory,capture,identify}});
  app.server.listen(port??0,'127.0.0.1');await once(app.server,'listening');
  port=app.server.address().port;
  if(locationOnly)stream=await app.projectionSources.open(binding.sourceRef);
 };
 const close=()=>closing??=(async()=>{
  stream?.close();
  try{await app?.close();}finally{await db.close();await rm(root,{recursive:true,force:true});}
 })();
 try{await open();}catch(error){await close();throw error;}
 const options={siteRefs:keys,baseUrl:'http://127.0.0.1:'+port,token,dispatcherToken,
   profileRef,recipientRef,enabled:[...grant.capabilities],worldRef:state.worldRef,replay:true};
 if(locationOnly)delete options.dispatcherToken;
 const counts=async()=>{
  const saved=await db.load(),data=saved.objectAssistance;
  const records=Object.values(data?.items??{});
  const actions=Object.values(data?.attempts??{}).map(row=>row.receipt);
  assert.doesNotMatch(JSON.stringify(data??{}),/pwce:frame:|data:image|fixture-frame-data|assistant phrase/);
  return {items:records.length,observations:records.reduce((n,row)=>n+row.history.length,0),
    attempted:actions.length,pending:actions.filter(row=>row.state==='running').length};
 };
 return {
  options,bundle:objectBundle,operations,counts,close,
  async location(action){
   assert.ok(locationOnly);
   if(action==='drop'){stream.close();return;}
   if(action==='connect'){stream=await app.projectionSources.open(binding.sourceRef);return;}
   if(action==='withdraw'){grant.revision++;grant.selectors=[];return;}
   const {spaceRef,ageMs=0,state='qualified',confidence=0.95}=action;
   assert.ok(Number.isSafeInteger(ageMs)&&ageMs>=0&&ageMs<600000);
   await stream.report({state,eventTime:new Date(Date.now()-ageMs).toISOString(),freshnessMs:12000,
    ...(state==='qualified'?{spaceRef,confidence}:{})});
  },
  bind(identity){
   assert.equal(actor,undefined);
   assert.ok(identity?.assistantRef&&identity.participantRef);actor=structuredClone(identity);
  },
  async evidence({siteRef=keys[0],spaceRef='shop',ageMs=0,eventTime}={}){
   assert.ok(keys.includes(siteRef)&&['shop','hall'].includes(spaceRef));
   const at=eventTime??new Date(Date.now()-ageMs).toISOString();
   const value=await ingestObservation(db,{siteRef,sourceRef:siteRef===keys[1]?'cam.third':'cam.one',
     externalEntityId:'sensor.fixture',property:'item.sighting',value:{spaceRef},eventTime:at,freshnessMs:30000});
   return {evidenceRef:value.observation.recordId,eventTime:at};
  },
  async reading({value,other}){
   assert.ok(['A','B','C'].includes(value));
   await ingestObservation(db,{siteRef:keys[0],sourceRef:'cam.one',externalEntityId:other?'another':'sensor.fixture',
     property:'state',value,eventTime:new Date().toISOString(),freshnessMs:60000});
  },
  restrict(allowed){
   grant.sources=allowed?[...sources]:[];
   grant.revision++;
  },
  async restart(){stream?.close();await app.close();await open();return counts();}
 };
}
