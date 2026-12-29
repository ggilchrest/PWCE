import {createHash} from 'node:crypto';
import {canonicalize} from '../contract-foundation/canonical-json.js';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {objectBundle,objectSchemas,operations} from '../gateway/object-contracts.js';

export const hash=value=>createHash('sha256').update(canonicalize(value)).digest('hex');
export const fault=(code,status=403)=>Object.assign(Error(code),{code,status});
export const requireCurrent=(ok,code='object_scope_denied',status=403)=>{if(!ok)throw fault(code,status);};
export const ref=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value);
export const integer=(v,min=1,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const ajv=new Ajv({strict:true,ownProperties:true});
addFormats(ajv);
const checks=Object.fromEntries(Object.entries(objectSchemas).map(([name,schema])=>[name,ajv.compile(schema)]));
export const valid=(name,value)=>Object.hasOwn(checks,name)&&checks[name](value);
export function acceptRequest(body,trusted){
 requireCurrent(valid('request',body),'invalid_request',422);
 const operation=operations[body.operation];
 requireCurrent((operation.transport==='trusted')===trusted,'object_transport_denied');
 requireCurrent(valid(operation.input,body.input),'invalid_request',422);
}
export function response(body,result,now){
 const {input,deadline,...echo}=body;
 const value={...echo,evaluatedAt:new Date(now).toISOString(),result};
 requireCurrent(valid('response',value)&&valid(operations[body.operation].result,result)&&
   Buffer.byteLength(JSON.stringify(value))<=objectBundle.maximumResponseBytes,'invalid_object_response',500);
 return value;
}
export function identity(body){
 const {worldRef,siteRef,executionEnvironmentRef,assistantRef,participantRefs,endpointRef,audienceRef}=body;
 return {worldRef,siteRef,executionEnvironmentRef,assistantRef,participantRefs,endpointRef,audienceRef};
}

// Authorize synchronously. Every use compares fresh authority and the
// complete selected grant. The HTTP caller cannot supply deployment policy.
export function bindOwner({body,authenticate,authorize,now,profileRef,recipientRef}){
 const scope=identity(body);
 const active=()=>{
  const context=authenticate();
  requireCurrent(scope.assistantRef===context.assistantRef&&scope.endpointRef===context.endpointRef&&
   scope.audienceRef===context.audienceRef&&context.participantRefs.length===1&&
   context.participantRefs[0]===scope.participantRefs[0]&&context.siteRefs.includes(scope.siteRef));
  const subject={...scope,principalRef:context.principalRef,profileRef,recipientRef};
  let grant;
  try{grant=structuredClone(authorize(structuredClone(subject)));}catch{throw fault('object_scope_denied');}
  requireCurrent(grant&&integer(grant.revision)&&Date.parse(grant.expiresAt)>now()&&
    ['capabilities','siteRefs','spaces','sources','selectors'].every(k=>Array.isArray(grant[k])&&grant[k].length<=128)&&
    grant.siteRefs.includes(body.siteRef)&&grant.siteRefs.every(site=>context.siteRefs.includes(site))&&
    grant.capabilities.every(v=>objectSchemas['capabilities.snapshot.result'].properties.permitted.items.enum.includes(v))&&
    [...grant.spaces,...grant.sources].every(ref));
  const binding=hash({subject,auth:body.authorityContextRef,grant,principalRevision:context.principalRevision,
   coreGrant:context.grantRevision,siteRefs:context.siteRefs});
  return {binding,grant,subject,expires:Math.min(Date.parse(grant.expiresAt),Date.parse(context.expiresAt))};
 };
 const {binding,grant,subject,expires}=active();
 const verify=(...operations)=>{
  requireCurrent(now()<expires&&active().binding===binding&&operations.every(name=>grant.capabilities.includes(name)));
 };
 const owner=hash([profileRef,body.worldRef,body.siteRef,subject.principalRef,body.assistantRef,body.participantRefs]);
 return {owner,binding,grant,subject,verify,expires,actor:body.participantRefs[0],stable:hash(subject)};
}
