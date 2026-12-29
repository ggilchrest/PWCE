import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {StateStore,emptyState} from '../src/runtime/state-store.js';
import {createStudioHttpServer} from '../src/http/dev-server.js';
import {registerSite,registerSource} from '../src/domain/identity.js';

if(!process.send)throw Error('Requires an isolated controller');
process.umask(0o077);
const root=await mkdtemp(join(tmpdir(),'topology-'));
const siteRef='home.one',sourceRef='inventory.fixture',externalEntityId='room.fixture';
const token=randomUUID(),maxAgeMs=30000;
let store,server,source,studio,sample,requests=0;
async function open(topology,split){
 assert.ok(!store);
 assert.deepEqual(topology.nodes,['combined','input','output','display']);
 const state=emptyState();registerSite(state,{siteRef});registerSource(state,{siteRef,sourceRef,sourceKind:'fixture'});
 store=new StateStore({backend:'sqlite',path:join(root,'world.sqlite'),state});
 const nodes=new Map();
 for(const [node,kind,resourceRef] of [['input','microphone','mic'],['output','speaker','speaker'],['input','camera','camera'],['display','display','screen']]){
  const nodeRef=split?node:'combined';
  if(!nodes.has(nodeRef))nodes.set(nodeRef,{nodeRef,resources:[]});
  nodes.get(nodeRef).resources.push({kind,resourceRef,status:'ready'});
 }
 const values=[...nodes.values()];
 const resources=values.flatMap(({nodeRef,resources})=>resources.map(({resourceRef,kind})=>({nodeRef,resourceRef,kind})));
 studio=await createStudioHttpServer({store,service:{siteRefs:[siteRef],siteRef,stop(){}},
  env:{PWCE_GATEWAY_TOKEN:token,PWCE_GATEWAY_PRINCIPAL_REF:'agent.fixture'},
  projectionSources:{enabled:true,worldRef:state.worldRef,bindings:[
   {kind:'deviceTopology',siteRef,sourceRef,externalEntityId,maxAgeMs,resources}
  ]}});
 server=studio.server;
 server.on('request',req=>{if(new URL(req.url,'http://127.0.0.1').pathname==='/gateway/v1/request')requests++;});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 source=await studio.projectionSources.open(sourceRef);
 // Further observations require an explicit controller request. Neither
 // the inventory nor its source lifetime can be changed by that request.
 let revision=topology.revision,last=-Infinity;
 sample=async()=>{
  if(Date.now()===last)await wait(1);
  const at=Date.now();
  await source.report({nodes:values,revision,observedAt:new Date(at).toISOString()});
  last=at;revision++;
 };
 await sample();
 return {baseUrl:'http://127.0.0.1:'+server.address().port,token,siteRef,worldRef:state.worldRef,externalEntityId,sourceRef,maxAgeMs};
}
async function drop(){
 await studio?.close();
}
async function control({op,topology,split}){
 if(op==='start')return open(topology,split);
 if(op==='sample')await sample();
 else if(op==='lost')source.close();
 else if(op==='drop')await drop();
 else if(op!=='counts')throw Error('Unknown fixture operation');
 const state=await store.load();
 return {requests,observations:state.observations.length,actions:Object.keys(state.actions).length};
}
let serial=Promise.resolve();
process.on('message',msg=>{serial=serial.then(async()=>{
 try{const result=await control(msg);process.send?.({id:msg.id,result});}
 catch{process.send?.({id:msg.id,error:'topology_fixture_unavailable'});}
});});
process.once('disconnect',async()=>{await serial;await drop();await store?.close();await rm(root,{recursive:true,force:true});});
