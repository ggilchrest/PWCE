import {objectBundle as contract} from '../gateway/object-contracts.js';
import {readJsonObjectBody,requireJsonContentType} from './json-body.js';
import {sameSecret} from './same-secret.js';
import {requireCurrent} from '../objects/boundary.js';

export async function objectRequest({req,res,pathname,token,dispatcherToken,objects,gateway,json}){
 requireCurrent(objects?.stats().ready,'object_profile_disabled',503);
 requireCurrent(Object.values(contract.routes).includes(pathname),'object_route_unavailable',404);
 if(pathname===contract.routes.bundle){
  requireCurrent(req.method==='GET','method_not_allowed',405);
  json(res,200,contract);return true;
 }
 const trusted=pathname===contract.routes.dispatch;
 if(trusted){
  requireCurrent(dispatcherToken,'trusted_dispatch_not_configured',503);
  requireCurrent(sameSecret(req.headers['x-pwce-dispatcher-token'],dispatcherToken),'authentication_failed',401);
  requireCurrent(req.headers.origin===undefined,'trusted_dispatch_browser_forbidden');
 }
 requireCurrent(req.method==='POST','method_not_allowed',405);
 requireCurrent(req.headers['x-pwce-object-contract']===contract.bundleDigest,'incompatible_object_contract',409);
 requireJsonContentType(req);
 const controller=new AbortController();
 const cancel=()=>controller.abort();
 res.once('close',cancel);
 try{
  const request=await readJsonObjectBody(req,contract.maximumRequestBytes);
  const value=await objects.handle({request,gateway,token,trusted,signal:controller.signal});
  if(!res.destroyed)json(res,200,value);
  return true;
 }finally{res.off('close',cancel);}
}
