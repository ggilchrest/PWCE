// Disposable PWCE custody for a public incident review. No recorder or
// credentials can be selected by the controller. Only the generated still
// ever enters the incident store. The fixture controls are local IPC only.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,rm} from 'node:fs/promises';
import {once} from 'node:events';
import {createStudioHttpServer} from '../src/http/dev-server.js';
import {StateStore} from '../src/runtime/state-store.js';
import {IncidentService} from '../src/incidents/incident-service.js';
import {incidentReview} from '../src/gateway/incident-review-contracts.js';

if(!process.send)throw Error('Requires a disposable run controller');
process.umask(0o077);
const root=await mkdtemp(join(tmpdir(),'fixture-studio-'));
const token=randomUUID(),principal='agent.fixture',siteRef='home.one';
const zone={siteRef,zoneRef:'zone.fixture',observationAuthorized:true,recordingAuthorized:true,enabled:true,
 sourceRevision:1,revision:1,eventClasses:['fixture.door'],quotaBytes:4096,policy:{preRollSeconds:1,postRollSeconds:1,retentionDays:1}};
const now=Date.now(),mediaPrincipals=[principal];
const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJklEQVR4nO3NsQkAAAjAsP7/tF7hIASyp5pjAoFAIBAIBAKB4EmwOkv8Lm7+zY4AAAAASUVORK5CYII=','base64');
let app,db,incidents,port,retained=0,at=now-3000;

async function open(seed){
 db=new StateStore({path:join(root,'state.sqlite'),backend:'sqlite'});
 const directory=join(root,'incidents');
 incidents=new IncidentService({directory,quotaBytes:4096,automatic:false,now:()=>at,
   ...(seed?{zones:[zone],recorder:{async retain({to}){
     retained++;
     return {bytes:Buffer.from(image),mime:'image/png',actualStart:to,actualEnd:to};
   }}}:{})});
 if(seed){
  incidents.trigger({siteRef,zoneRef:zone.zoneRef,eventRef:'fixture.event',eventClass:'fixture.door',
    occurredAt:new Date(at).toISOString(),summary:'Synthetic door movement'});
  at=now;await incidents.tick();
  assert.equal(incidents.list([siteRef])[0].state,'ready');
 }
 app=await createStudioHttpServer({store:db,incidents,incidentMediaPrincipals:mediaPrincipals,
   env:{PWCE_GATEWAY_TOKEN:token,PWCE_GATEWAY_PRINCIPAL_REF:principal}});
 app.server.listen(port??0,'127.0.0.1');await once(app.server,'listening');
 port=app.server.address().port;
}
async function close(){await app?.close();incidents?.close();await db?.close();app=null;}
async function control({op}){
 if(op==='start'&&!app){
   await open(true);
   return {baseUrl:'http://127.0.0.1:'+port,token,siteRef,worldRef:(await db.load()).worldRef,
     liveEffects:false,reviewDigest:incidentReview.bundleDigest};
 }
 assert.ok(app);
 if(op==='deny')mediaPrincipals.length=0;
 else if(op==='allow')mediaPrincipals.splice(0,1,principal);
 else if(op==='restart'){await close();await open(false);}
 else if(op==='expire'){at+=86400000;incidents.expire();}
 else if(op!=='summary')throw Error();
 const records=(await db.load()).audit.filter(row=>row.type==='incident.access');
 assert.doesNotMatch(JSON.stringify(records),/Synthetic door|agent\.fixture|sessionId|base64|token/);
 return {state:incidents.list([siteRef])[0].state,retained,recorder:incidents.status().recorderConfigured,
  allowed:mediaPrincipals.length>0,admissions:records.filter(r=>r.outcome==='admitted'&&r.operation==='media').length,
  denials:records.filter(r=>r.outcome==='denied').length};
}

let serial=Promise.resolve();
process.on('message',msg=>{
  serial=serial.then(async()=>{
    try{const result=await control(msg);if(process.connected)process.send({id:msg.id,result});}
    catch{if(process.connected)process.send({id:msg.id,error:'owner_fixture_failed'});}
  });
});
process.once('disconnect',async()=>{
  try{await serial;await close();}
  finally{await rm(root,{recursive:true,force:true});}
});
