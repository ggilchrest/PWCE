import Ajv from 'ajv/dist/2020.js';
import bundle from '../../contracts/device-topology/bundle-manifest.json' with {type:'json'};
import schema from '../../contracts/device-topology/value.schema.json' with {type:'json'};
import {assertRef} from './identity.js';
import {ingestObservation} from './observation-service.js';
import {liveProjectionSource} from './live-projection-source.js';

const validate=new Ajv({strict:true,ownProperties:true}).compile(schema);
export const topologyProfile=Object.freeze({...bundle});
const {property,profileId,profileVersion,bundleDigest}=topologyProfile;
const requireValid=pass=>{if(!pass)throw Error('Invalid or inactive device inventory');};

// Inventory is a qualified current reading. It supplies no media, route,
// access token, local selector, account or endpoint authorization.
export function deviceBindings(binding){
 const {siteRef,sourceRef,externalEntityId,maxAgeMs,resources}=structuredClone(binding);
 for(const ref of [siteRef,sourceRef,externalEntityId])assertRef(ref,'inventory binding');
 requireValid(Number.isSafeInteger(maxAgeMs)&&maxAgeMs>0&&maxAgeMs<=bundle.maxAgeMs&&
   Array.isArray(resources)&&resources.length>0&&resources.length<=128);
 const choices=new Map();
 for(const {nodeRef,resourceRef,kind} of resources){
  assertRef(nodeRef,'node');assertRef(resourceRef,'resource');
  requireValid(!choices.has(resourceRef)&&['microphone','speaker','camera','display'].includes(kind));
  choices.set(resourceRef,{nodeRef,kind});
 }
 return {siteRef,sourceRef,externalEntityId,maxAgeMs,choices};
}
export async function openDeviceTopology(store,binding){
 const {siteRef,sourceRef,externalEntityId,maxAgeMs,choices}=deviceBindings(binding);
 const {current,close,generation}=await liveProjectionSource(store,{siteRef,sourceRef,worldRef:binding.worldRef,sourceKind:'device_topology'});
 let last=0,previous=-Infinity,busy=false;
 return Object.freeze({close,async report(measurement){
  const {revision,observedAt,...raw}=structuredClone(measurement);
  const time=Date.parse(observedAt);
  requireValid(!busy&&current()&&Number.isFinite(time)&&new Date(time).toISOString()===observedAt&&
    time>previous&&time<=Date.now()&&time+maxAgeMs>Date.now()&&revision>last&&Object.keys(raw).join()==='nodes');
  const value={profileId,profileVersion,bundleDigest,revision,nodes:raw.nodes};
  requireValid(validate(value));
  const nodes=new Set(),seen=new Set();
  for(const node of value.nodes){
   requireValid(!nodes.has(node.nodeRef));nodes.add(node.nodeRef);
   for(const item of node.resources){
    const choice=choices.get(item.resourceRef);
    requireValid(!seen.has(item.resourceRef)&&choice?.nodeRef===node.nodeRef&&choice.kind===item.kind);
    seen.add(item.resourceRef);
   }
  }
  busy=true;
  try{
   const result=await ingestObservation(store,{siteRef,sourceRef,externalEntityId,property,value,eventTime:observedAt,freshnessMs:maxAgeMs},
    {sourceGeneration:generation,isCurrent:()=>current()&&time+maxAgeMs>Date.now()});
   requireValid(current()&&result.projection.observationRef===result.observation.recordId&&result.projection.knowledgeState==='current');
   previous=time;last=revision;
   return {revision,observationRef:result.observation.recordId};
  }finally{busy=false;}
 }});
}
