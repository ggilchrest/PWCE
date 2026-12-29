import { readState } from '../runtime/storage-operations.js';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {urgentConditionContracts,urgentConditionSchema} from '../gateway/urgent-condition-contracts.js';
import {readJsonObjectBody,requireJsonContentType} from './json-body.js';
const ajv=new Ajv({strict:true});addFormats(ajv);ajv.addSchema(urgentConditionSchema);
const validRequest=ajv.getSchema(urgentConditionSchema.$id+'#/$defs/request');
const validResponse=ajv.getSchema(urgentConditionSchema.$id+'#/$defs/response');
const fail=(code,status=403)=>Object.assign(new Error(code),{code,status});
export async function urgentConditionRequest({req,res,pathname,gateway,store,service,token,json}) {
 if(!Object.values(urgentConditionContracts.routes).includes(pathname))return false;
 if(pathname===urgentConditionContracts.routes.bundle){if(req.method!=='GET')throw fail('method_not_allowed',405);json(res,200,urgentConditionContracts);return true;}
 if(req.method!=='POST')throw fail('method_not_allowed',405);
 if(!service)throw fail('conditions_not_configured',503);
 if(req.headers['x-pwce-condition-contract']!==urgentConditionContracts.bundleDigest)throw fail('incompatible_condition_contract',409);
 requireJsonContentType(req);const request=await readJsonObjectBody(req,urgentConditionContracts.maximumRequestBytes);
 if(!validRequest(request))throw fail('condition_request_invalid',422);
 const current=state=>{
  const context=gateway.authenticateAuthorityContext({token,authorityContextRef:request.authorityContextRef});
  if(!context.siteRefs.includes(request.siteRef)||state&&state.worldRef!==request.worldRef||['assistantRef','endpointRef','audienceRef'].some(k=>context[k]!==request[k])||JSON.stringify(context.participantRefs)!==JSON.stringify(request.participantRefs))throw fail('condition_scope_denied');
  const left=Date.parse(request.deadline)-Date.now();if(left<=0||left>30000)throw fail('condition_deadline_invalid',422);
  return context;
 };
 const context=current(),disclose=service.disclosure?.(request);
 const response=await service.request(request,{principalRef:context.principalRef,assertCurrent:current});
 current(await readState(store, ['worldRef']));if(!validResponse(response))throw fail('condition_response_invalid',500);
 if(Buffer.byteLength(JSON.stringify(response))>urgentConditionContracts.maximumResponseBytes)throw fail('condition_response_limit',500);
 disclose?.();json(res,200,response);return true;
}
