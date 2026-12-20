import {createServer} from 'node:http';
import {createGatewayHttpBinding} from '../../src/http/gateway-server.js';
import {dispatchBundle} from '../../src/gateway/dispatch-bundle.js';

export async function createEvidenceGatewayFixture(t,{store,actions,token,dispatcherToken}){
  const binding=createGatewayHttpBinding({store,token,dispatcherToken,actionService:actions});
  const server=createServer((req,res)=>binding.handle(req,res,new URL(req.url,'http://127.0.0.1').pathname));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));binding.gateway.close();});
  const send=async(path,body,headers={},method=body===undefined?'GET':'POST')=>{
    const response=await fetch(`http://127.0.0.1:${server.address().port}/gateway/v1${path}`,{method,headers:{authorization:`Bearer ${token}`,'content-type':'application/json',...headers},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(3000)});
    return {status:response.status,headers:response.headers,body:await response.json()};
  };
  const identity={assistantRef:'assistant.synthetic',endpointRef:'endpoint.synthetic',participantRefs:['participant.synthetic'],audienceRef:'audience.synthetic'};
  const authority=await send('/authority',{...identity,siteRefs:['home.one']}),scope={...identity,authorityContextRef:authority.body.authorityContextRef,worldRef:'world.personal.v1',executionEnvironmentRef:'test'};
  const snapshot=await send('/request',{...scope,operation:'capabilities.getSnapshot'});
  const request={...scope,profileId:'pwce-agent-gateway.v1',profileVersion:'1.0.0',dispatchProfileId:dispatchBundle.dispatchProfileId,dispatchProfileVersion:dispatchBundle.dispatchProfileVersion,
    operation:'authority.authorizeDispatch',requestId:'synthetic-admission',correlationId:'synthetic-correlation',deadline:new Date(Date.now()+30000).toISOString(),snapshotRef:snapshot.body.snapshotRef,
    capabilityRef:'home.light.set_level',capabilityVersion:'1.0.0',capabilityOperation:'light.set_level',siteRef:'home.one',targetEntityId:'light.synthetic',parameters:{level:0.5},idempotencyKey:'synthetic-original-admission',approvalRequired:false,approvalRef:null};
  const headers={'x-pwce-dispatcher-token':dispatcherToken,'x-pwce-dispatch-contract':dispatchBundle.bundleDigest};
  return {send,request,headers,snapshot:snapshot.body,scope};
}
