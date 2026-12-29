import Ajv from 'ajv/dist/2020.js';
import bundle from '../../contracts/person-location/bundle-manifest.json' with {type:'json'};
import schema from '../../contracts/person-location/value.schema.json' with {type:'json'};
import {assertRef} from './identity.js';
import {ingestObservation} from './observation-service.js';
import {liveProjectionSource} from './live-projection-source.js';

const validate=new Ajv({strict:true,ownProperties:true,strictNumbers:true}).compile(schema);
export const locationProfile=Object.freeze({...bundle});
const {property,profileId,profileVersion,bundleDigest,confidenceMeaning}=locationProfile;
const requireValid=pass=>{if(!pass)throw Error('Invalid or inactive person location source');};

// The integration supplies an already qualified measurement. Raw images,
// credentials, endpoint rights and presence inferences never enter this port.
export function locationBindings(binding){
 const {siteRef,externalEntityId,sourceRef,spaces,maxAgeMs}=structuredClone(binding);
 for(const ref of [siteRef,externalEntityId,sourceRef])assertRef(ref,'location binding');
 requireValid(Array.isArray(spaces)&&spaces.length&&spaces.length<=64&&spaces.length===new Set(spaces).size&&
  Number.isInteger(maxAgeMs)&&maxAgeMs>=1&&maxAgeMs<=bundle.maxAgeMs);
 for(const space of spaces)assertRef(space,'space');
 return {siteRef,sourceRef,externalEntityId,maxAgeMs,spaces};
}
export async function openPersonLocation(store,binding){
 const {siteRef,sourceRef,externalEntityId,maxAgeMs,spaces}=locationBindings(binding);
 const {current,close,generation}=await liveProjectionSource(store,{siteRef,sourceRef,worldRef:binding.worldRef,sourceKind:'person_location'});
 return Object.freeze({close,async report(sample){
  const {eventTime,freshnessMs,...input}=structuredClone(sample);
  requireValid(current()&&typeof eventTime==='string'&&Number.isFinite(Date.parse(eventTime))&&
   new Date(eventTime).toISOString()===eventTime&&Date.parse(eventTime)<=Date.now()&&
   Number.isSafeInteger(freshnessMs)&&freshnessMs>=1&&freshnessMs<=maxAgeMs&&
   Object.keys(input).every(k=>['state','spaceRef','confidence'].includes(k)));
  const value={profileId,profileVersion,bundleDigest,...input,...('confidence'in input?{confidenceMeaning}:{})};
  requireValid(validate(value)&&(!value.spaceRef||spaces.includes(value.spaceRef)));
  const result=await ingestObservation(store,{siteRef,externalEntityId,sourceRef,property,value,eventTime,freshnessMs},
   {sourceGeneration:generation,isCurrent:current});
  requireValid(current());
  return {evidenceRef:result.observation.recordId};
 }});
}
