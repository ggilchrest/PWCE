// Disposable synthetic producer for cross-process public-contract verification.
// Control enters only through this child process's stdin, never an HTTP route.
import {createServer} from 'node:http';
import {createInterface} from 'node:readline';
import {parseArgs} from 'node:util';
import {StateStore,emptyState} from '../src/runtime/state-store.js';
import {ConditionService} from '../src/conditions/condition-service.js';
import {createGatewayHttpBinding} from '../src/http/gateway-server.js';
import {urgentConditionContracts} from '../src/gateway/urgent-condition-contracts.js';
const {values}=parseArgs({options:{'event-retention':{type:'string',default:'3'}}});
const source={bindingRef:'binding.fixture',sourceRef:'source.fixture',worldRef:'world.personal.v1',siteRef:'home.one',zoneRef:'zone.fixture',eventClasses:['fixture.urgent'],maximumSeverity:'critical',basis:'synthetic',enabled:true};
const store=new StateStore({state:emptyState()});let offset=0,sequence=0,closed=false;
const now=()=>Date.now()+offset,conditions=new ConditionService({store,bindings:[source],now,eventRetention:Number(values['event-retention'])});
const token='pwce-urgent-condition-disposable-fixture-token';
const binding=createGatewayHttpBinding({store,token,principalRef:'agent.fixture',siteRefs:['home.one'],conditions});
const server=createServer((req,res)=>void (async()=>{if(!await binding.handle(req,res,new URL(req.url,'http://localhost').pathname)){res.writeHead(404);res.end();}})());
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const scope={worldRef:source.worldRef,siteRef:source.siteRef,assistantRef:'assistant.fixture',endpointRef:'endpoint.fixture',participantRefs:['participant.fixture'],audienceRef:'audience.fixture'};
const write=value=>process.stdout.write(JSON.stringify(value)+'\n');
write({kind:'ready',fixture:true,baseUrl:'http://127.0.0.1:'+server.address().port,token,scope,bundleDigest:urgentConditionContracts.bundleDigest,sourceRef:source.sourceRef,zoneRef:source.zoneRef,eventClass:'fixture.urgent'});
const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
async function stop(){if(closed)return;closed=true;clearTimeout(lifetime);lines.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await binding.gateway.close();process.stdin.destroy();}
const lifetime=setTimeout(()=>void stop(),120000);lifetime.unref();
process.once('SIGTERM',()=>void stop());process.once('SIGINT',()=>void stop());
for await(const line of lines){
 try {
  const command=JSON.parse(line);if(command.operation==='stop'){await stop();break;}
  if(command.operation==='advance'){if(!Number.isInteger(command.milliseconds)||command.milliseconds<0||command.milliseconds>86400000)throw Error('invalid synthetic time increment');offset+=command.milliseconds;write({kind:'advanced',id:command.id,now:new Date(now()).toISOString()});continue;}
  const instant=now();sequence++;
  const input={conditionKey:'condition.fixture',eventRef:'fixture.event.'+sequence,sourceRevision:sequence,transition:command.operation,eventClass:'fixture.urgent',severity:'critical',summary:'Synthetic urgent condition; no actual source or effect.',occurredAt:new Date(instant).toISOString(),freshUntil:new Date(instant+30000).toISOString(),expiresAt:new Date(instant+60000).toISOString(),qualification:{state:'qualified',confidence:1,limitations:['Synthetic fixture only.'],evidenceRefs:['synthetic:evidence.fixture']},...command.input};
  write({kind:'condition',id:command.id,...await conditions.ingest(source.bindingRef,input)});
 }catch(error){write({kind:'error',code:error.code??'fixture_command_invalid'});}
}
await stop();
