import {createHash} from 'node:crypto';
import {incidentReview,reviewRequestSchema,reviewResponseSchema} from '../gateway/incident-review-contracts.js';
import { readState } from '../runtime/storage-operations.js';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {incidentContracts,incidentRequestSchema,incidentResponseSchema} from '../gateway/incident-contracts.js';
import {withIncidentAccessAudit} from '../incidents/access-audit.js';
import {requireJsonContentType,readJsonObjectBody} from './json-body.js';
import {SECURITY_HEADERS} from './security-headers.js';
const ajv=new Ajv({strict:true,allErrors:false});addFormats(ajv);const requestValid=ajv.compile(incidentRequestSchema),responseValid=ajv.compile(incidentResponseSchema);
const validCheck=ajv.compile(reviewRequestSchema),validResult=ajv.compile(reviewResponseSchema);
const fail=(code,status=403)=>Object.assign(new Error(code),{code,status});
export async function incidentEvidenceRequest({req,res,pathname,gateway,store,service,mediaPrincipals=[],token,json}){
 const companion=Object.values(incidentReview.routes).includes(pathname);
 if(!companion&&!Object.values(incidentContracts.routes).includes(pathname))return false;
 if(companion&&incidentReview.requires.bundleDigest!==incidentContracts.bundleDigest)
  throw fail('incompatible_incident_contract',409);
 if(pathname===incidentReview.routes.bundle){
  if(req.method!=='GET')throw fail('method_not_allowed',405);
  json(res,200,incidentReview);return true;
 }
 if(pathname===incidentContracts.routes.bundle){if(req.method!=='GET')throw fail('method_not_allowed',405);json(res,200,incidentContracts);return true;}
 const audit={transport:'gateway'};
 return withIncidentAccessAudit(gateway,audit,async admit=>{
  if(req.method!=='POST')throw fail('method_not_allowed',405);if(!service)throw fail('incident_evidence_not_configured',503);
  const profile=companion?incidentReview:incidentContracts;
  if(req.headers[profile.authentication.contractHeader.toLowerCase()]!==profile.bundleDigest)
   throw fail('incompatible_incident_contract',409);
  requireJsonContentType(req);
  const body=await readJsonObjectBody(req,profile.maximumRequestBytes);
  if(!(companion?validCheck:requestValid)(body))throw fail('incident_request_invalid',422);
  Object.assign(audit,{operation:companion?'get':body.operation,evidenceRef:body.evidenceRef,siteRef:body.siteRef});
  const media=pathname===incidentContracts.routes.media;
  if(!companion&&(media!==(body.operation==='media')||body.operation!=='list'&&!body.evidenceRef||body.operation==='list'&&body.evidenceRef))
   throw fail('incident_operation_invalid',422);
  let world=await readState(store, ['worldRef']);
  const current=()=>{const c=gateway.authenticateAuthorityContext({token,authorityContextRef:body.authorityContextRef});audit.authority=c;if(!c.siteRefs.includes(body.siteRef)||world.worldRef!==body.worldRef||body.executionEnvironmentRef!=='normal'||['assistantRef','endpointRef','audienceRef'].some(k=>c[k]!==body[k])||JSON.stringify(c.participantRefs)!==JSON.stringify(body.participantRefs))throw fail('incident_scope_denied');if(media&&!mediaPrincipals.includes(c.principalRef))throw fail('incident_media_permission_required');const deadline=Date.parse(body.deadline);if(deadline<=Date.now()||deadline>Date.now()+30000)throw fail('incident_deadline_invalid',422);return c;};
  current();
  if(companion){
   // This can only confirm possession of the same visible list. No media
   // body, new list, grant, activation or authorization renewal is issued.
   const {items,validForMs:retention}=service.reviewWindow(body.siteRef);
   const digest=createHash('sha256').update(JSON.stringify(items)).digest('hex');
   if(digest!==body.metadataDigest)throw fail('incident_review_changed',409);
   const authority=current();
   const validForMs=Math.min(retention,profile.maximumReviewMs,
    Math.min(Date.parse(body.deadline),Date.parse(authority.expiresAt))-Date.now());
   if(validForMs<1)throw fail('incident_review_expired',409);
   const result={profileId:profile.profileId,profileVersion:profile.profileVersion,metadataDigest:digest,validForMs,
    mediaAllowed:mediaPrincipals.includes(authority.principalRef)};
   if(!validResult(result)||Buffer.byteLength(JSON.stringify(result))>profile.maximumResponseBytes)
    throw fail('incident_response_invalid',500);
   json(res,200,result);return true;
  }
  if(media){service.get(body.evidenceRef,[body.siteRef]);await admit();world=await readState(store, ['worldRef']);current();const value=service.media(body.evidenceRef,[body.siteRef]);
   try{current();}catch(error){value.bytes.fill(0);throw error;}
   res.writeHead(200,{...SECURITY_HEADERS,'content-type':value.mime,'content-length':value.bytes.length,'cache-control':'no-store','x-pwce-content-sha256':value.sha256,'content-disposition':'inline'});res.end(value.bytes);return true;}
  const metadata=()=>{const incidents=body.operation==='list'?service.list([body.siteRef],body.limit??20):[service.get(body.evidenceRef,[body.siteRef])],value={profileId:incidentContracts.profileId,profileVersion:incidentContracts.profileVersion,incidents};if(Buffer.byteLength(JSON.stringify(value))>incidentContracts.maximumResponseBytes)throw fail('incident_response_limit',500);if(!responseValid(value))throw fail('incident_response_invalid',500);return value;};
  metadata();await admit();world=await readState(store, ['worldRef']);current();json(res,200,metadata());return true;
 });
}
