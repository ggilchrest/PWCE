import {createHash} from 'node:crypto';
import {incidentReview} from '../src/gateway/incident-review-contracts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {IncidentService} from '../src/incidents/incident-service.js';
import {StateStore} from '../src/runtime/state-store.js';
import {createGatewayHttpBinding} from '../src/http/gateway-server.js';
import {createStudioHttpServer} from '../src/http/dev-server.js';
import {incidentContracts} from '../src/gateway/incident-contracts.js';
import {incidentAccessRecord} from '../src/incidents/access-audit.js';

const token='synthetic-private-credential-keep-out-of-audit';
const summary='synthetic-private-summary-keep-out-of-audit';
const raw=Buffer.from('synthetic-private-media-keep-out-of-audit');
async function fixture(t,{studio=false,failed=false,backend,beforeCommit,image=raw,description=summary}={}){
 const directory=mkdtempSync(join(tmpdir(),'pwce-access-audit-')),path=join(directory,'state.json');let now=Date.now();
 const incidents=new IncidentService({directory:join(directory,'incidents'),quotaBytes:4096,automatic:false,now:()=>now,zones:[{zoneRef:'zone.fixture',siteRef:'home.one',enabled:true,observationAuthorized:true,recordingAuthorized:true,eventClasses:['door.open']}],recorder:failed?null:{retain:async({from,to})=>({bytes:image,mime:'image/png',actualStart:from,actualEnd:from})}});
 const incident=incidents.trigger({eventRef:'event.fixture',siteRef:'home.one',zoneRef:'zone.fixture',eventClass:'door.open',occurredAt:new Date(now).toISOString(),summary:description});now+=60001;await incidents.tick();
 const store=new StateStore({path,backend,beforeCommit});await store.load();
 const mediaPrincipals=studio?['principal.studio.api']:['agent.reader'];
 let server,gateway;
 if(studio){({server}=await createStudioHttpServer({store,incidents,incidentMediaPrincipals:mediaPrincipals,env:{PWCE_STUDIO_TOKEN:token},service:{siteRefs:['home.one'],siteRef:'home.one',entityId:'light.fixture',stop(){}}}));}
 else {const binding=createGatewayHttpBinding({store,incidents,incidentMediaPrincipals:mediaPrincipals,token,principalRef:'agent.reader',siteRefs:['home.one']});gateway=binding.gateway;server=createServer((req,res)=>void binding.handle(req,res,new URL(req.url,'http://localhost').pathname));}
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));gateway?.close();incidents.close();await store.close?.();rmSync(directory,{recursive:true,force:true});});
 const base='http://127.0.0.1:'+server.address().port,headers={authorization:'Bearer '+token,'content-type':'application/json','x-pwce-incident-contract':incidentContracts.bundleDigest};
 const post=(url,body,h=headers)=>fetch(base+url,{method:'POST',headers:h,body:JSON.stringify(body)});
 const authority=studio?null:await(await post('/gateway/v1/authority',{siteRefs:['home.one'],assistantRef:'private-assistant-fixture',endpointRef:'private-endpoint-fixture',participantRefs:['private-person-fixture'],audienceRef:'private-audience-fixture'})).json();
 const body={operation:'get',authorityContextRef:authority?.authorityContextRef,worldRef:(await store.load()).worldRef,siteRef:'home.one',executionEnvironmentRef:'normal',assistantRef:'private-assistant-fixture',endpointRef:'private-endpoint-fixture',participantRefs:['private-person-fixture'],audienceRef:'private-audience-fixture',evidenceRef:incident.evidenceRef};
 const request=(operation='get',overrides={},h=headers)=>{const value={...body,operation,deadline:new Date(Date.now()+20000).toISOString(),...overrides};if(operation==='list')delete value.evidenceRef;return post(operation==='media'?'/gateway/v1/incidents/media':'/gateway/v1/incidents',value,h);};
 const studioRequest=(operation='list',h=headers,site='home.one')=>fetch(base+(operation==='list'?'/api/incidents':'/api/incidents/'+encodeURIComponent(incident.evidenceRef)+'/'+operation)+'?siteRef='+site,{method:operation==='retry'?'POST':'GET',headers:h,...(operation==='retry'?{body:'{}'}:{})});
 const audits=async()=>(await store.load()).audit.filter(x=>x.type==='incident.access');
 // Hold the real StateStore transaction before persistence, without substituting
 // the Gateway or incident transport. Releasing commits through its normal path.
 const holdAdmission=()=>{let release,entered;const blocked=new Promise(r=>{release=r;}),reached=new Promise(r=>{entered=r;});const transaction=store.transaction.bind(store);store.transaction=mutator=>transaction(async state=>{const result=await mutator(state);if(state.audit.at(-1)?.type==='incident.access'&&state.audit.at(-1).outcome==='admitted'){entered();await blocked;}return result;});return{release,reached};};
 return {directory,path,store,incidents,incident,gateway,headers,body,request,studioRequest,post,base,audits,holdAdmission,mediaPrincipals,advance:ms=>{now+=ms;}};
}

test('Gateway list/get/media persist redacted admission before disclosure and survive restart',async t=>{
 const x=await fixture(t);for(const operation of ['list','get','media']){const response=await x.request(operation);assert.equal(response.status,200);const receipt=(await x.audits()).at(-1);assert.equal(receipt.operation,operation);assert.equal(receipt.outcome,'admitted');assert.match(receipt.principalDigest,/^[a-f0-9]{64}$/);assert.match(receipt.scopeDigest,/^[a-f0-9]{64}$/);if(operation==='media')assert.deepEqual(Buffer.from(await response.arrayBuffer()),raw);else assert.equal((await response.json()).incidents[0].summary,summary);}
 const reopened=new StateStore({path:x.path,readOnly:true});assert.deepEqual((await reopened.load()).audit,await x.audits());
 const persisted=readFileSync(x.path,'utf8');for(const secret of [token,summary,raw.toString(),x.headers.authorization,'private-assistant-fixture','private-endpoint-fixture','private-person-fixture','private-audience-fixture'])assert.ok(!persisted.includes(secret),secret);
 assert.equal((await x.audits()).length,3);
});

test('Gateway sends no headers or bytes while receipt persistence is pending',async t=>{
 const x=await fixture(t),hold=x.holdAdmission();let returned=false,mediaReads=0;const media=x.incidents.media.bind(x.incidents);x.incidents.media=(...args)=>{mediaReads++;return media(...args);};const pending=x.request('media').then(r=>{returned=true;return r;});await hold.reached;await new Promise(r=>setTimeout(r,15));assert.equal(returned,false);assert.equal(mediaReads,0);assert.equal((await x.audits()).length,0);hold.release();assert.equal((await pending).status,200);assert.equal(mediaReads,1);assert.equal((await x.audits()).length,1);
});

test('Gateway denial records cover scope, current authority, credentials and malformed body without prose',async t=>{
 const x=await fixture(t);assert.equal((await x.request('media',{audienceRef:'untrusted-private-prose'})).status,403);
 assert.equal((await x.request('media',{}, {...x.headers,authorization:'Bearer bad-secret-private-prose'})).status,401);
 assert.equal((await x.request('get',{unexpected:'untrusted-private-prose'})).status,422);
 x.gateway.registerPrincipal({principalRef:'agent.reader',token,siteRefs:[]});assert.equal((await x.request('get')).status,401);
 const audit=await x.audits();assert.equal(audit.length,4);assert.ok(audit.every(r=>r.outcome==='denied'));assert.deepEqual(audit.map(r=>r.reason),['scope_denied','authentication_failed','invalid_request','authentication_failed']);assert.equal(audit[1].principalDigest,null);assert.doesNotMatch(JSON.stringify(audit),/private-prose|bad-secret/);
});

test('Gateway revocation during durable audit retracts admission and releases no evidence',async t=>{
 const x=await fixture(t),hold=x.holdAdmission(),pending=x.request('media');await hold.reached;x.gateway.registerPrincipal({principalRef:'agent.reader',token,siteRefs:[]});hold.release();const response=await pending;assert.equal(response.status,401);assert.doesNotMatch(await response.text(),/synthetic-private-media|content-sha256/);const audit=await x.audits();assert.deepEqual(audit.map(r=>r.outcome),['admitted','denied']);assert.equal(audit[0].accessRef,audit[1].accessRef);
});

test('Gateway media permission revoked during durable audit releases no evidence',async t=>{
 const x=await fixture(t),hold=x.holdAdmission(),pending=x.request('media');await hold.reached;x.mediaPrincipals.splice(0);hold.release();const response=await pending;assert.equal(response.status,403);assert.equal((await x.audits()).at(-1).reason,'scope_denied');
});

test('real audit persistence failure withholds Gateway metadata/media and denied-request details',async t=>{
 const x=await fixture(t,{backend:'json'});mkdirSync(x.path+'.tmp');for(const operation of ['list','get','media']){const response=await x.request(operation);assert.equal(response.status,503);assert.deepEqual(await response.json(),{error:{code:'incident_audit_unavailable',message:'incident_audit_unavailable'}});}
 const denied=await x.request('media',{audienceRef:'shared'});assert.equal(denied.status,503);assert.equal((await x.audits()).length,0);rmSync(x.path+'.tmp',{recursive:true});assert.equal((await x.request('media')).status,200);
});

test('Studio list/media use the durable audit and reject unauthorized site and missing credentials',async t=>{
 const x=await fixture(t,{studio:true});for(const op of ['list','media'])assert.equal((await x.studioRequest(op)).status,200);
 assert.equal((await x.studioRequest('media',x.headers,'home.two')).status,403);assert.equal((await x.studioRequest('list',{})).status,401);
 const audit=await x.audits();assert.deepEqual(audit.map(r=>[r.transport,r.outcome]),[['studio','admitted'],['studio','admitted'],['studio','denied'],['studio','denied']]);assert.doesNotMatch(JSON.stringify(audit),/synthetic-private|principal.studio/);
});

test('Studio audit failure withholds list/media and prevents retry mutation',async t=>{
 const ready=await fixture(t,{studio:true,backend:'json'});mkdirSync(ready.path+'.tmp');for(const op of ['list','media']){const response=await ready.studioRequest(op);assert.equal(response.status,503);assert.equal((await response.json()).code,'incident_audit_unavailable');}
 const failed=await fixture(t,{studio:true,failed:true,backend:'json'});mkdirSync(failed.path+'.tmp');assert.equal((await failed.studioRequest('retry')).status,503);assert.equal(failed.incidents.get(failed.incident.evidenceRef,['home.one']).state,'failed');rmSync(failed.path+'.tmp',{recursive:true});assert.equal((await failed.studioRequest('retry')).status,200);assert.equal(failed.incidents.get(failed.incident.evidenceRef,['home.one']).state,'pending');assert.equal((await failed.audits()).at(-1).operation,'retry');
});

test('SQLite commit failure withholds Gateway and Studio evidence and prevents retry mutation',async t=>{
 for(const studio of [false,true]){
  let blocked=false;
  const x=await fixture(t,{studio,backend:'sqlite',beforeCommit(){if(blocked)throw Error('synthetic_sqlite_commit_failure');}});
  blocked=true;
  for(const operation of ['list','media']){
   const response=await(studio?x.studioRequest(operation):x.request(operation));
   assert.equal(response.status,503);assert.doesNotMatch(await response.text(),/synthetic-private|content-sha256/);
  }
  assert.equal((await x.audits()).length,0);blocked=false;
  assert.equal((await(studio?x.studioRequest('media'):x.request('media'))).status,200);
 }
 let blocked=false;
 const x=await fixture(t,{studio:true,failed:true,backend:'sqlite',beforeCommit(){if(blocked)throw Error('synthetic_sqlite_commit_failure');}});
 blocked=true;assert.equal((await x.studioRequest('retry')).status,503);assert.equal(x.incidents.get(x.incident.evidenceRef,['home.one']).state,'failed');
 blocked=false;assert.equal((await x.studioRequest('retry')).status,200);
});

test('Studio logout while admission persists cannot release media',async t=>{
 const x=await fixture(t,{studio:true});const session=await fetch(x.base+'/api/session',{headers:x.headers});const cookie=session.headers.get('set-cookie').split(';')[0];
 const hold=x.holdAdmission(),pending=x.studioRequest('media',{cookie});await hold.reached;assert.equal((await fetch(x.base+'/api/session/logout',{method:'POST',headers:{cookie,origin:x.base}})).status,200);hold.release();const response=await pending;assert.equal(response.status,401);assert.deepEqual((await x.audits()).map(r=>r.outcome),['admitted','denied']);
});

test('audit formatter retains no unknown keys, invalid references, arbitrary reason or identity text',()=>{
 const r=incidentAccessRecord({transport:'private text',operation:'private text',evidenceRef:'private text',reason:'private text',token,summary,bytes:raw,authorityContextRef:'secret',authority:{principalRef:'private text',participantRefs:['private text'],audienceRef:'private text'},outcome:'success'});
 assert.deepEqual(Object.keys(r).sort(),['accessRef','transport','operation','evidenceRef','principalDigest','scopeDigest','outcome','reason'].sort());assert.equal(r.operation,'unknown');assert.equal(r.evidenceRef,null);assert.equal(r.outcome,'denied');assert.equal(r.reason,'request_failed');assert.doesNotMatch(JSON.stringify(r),/private text|secret|summary|bytes|token/);
});


test('expired or missing evidence after admission is withheld and receives a denial',async t=>{
 for(const studio of [false,true]){
  const x=await fixture(t,{studio}),hold=x.holdAdmission(),pending=studio?x.studioRequest('media'):x.request('media');
  await hold.reached;x.advance(31*86400000);hold.release();const response=await pending;assert.notEqual(response.status,200);assert.doesNotMatch(await response.text(),/synthetic-private-media/);
  assert.deepEqual((await x.audits()).map(r=>r.outcome),['admitted','denied']);assert.equal(x.incidents.get(x.incident.evidenceRef,['home.one']).state,'expired');
 }
});

test('Studio media grant removal during the durable write withholds media and retry',async t=>{
 for(const operation of ['media','retry']){
  const x=await fixture(t,{studio:true,failed:operation==='retry'}),hold=x.holdAdmission(),pending=x.studioRequest(operation);
  await hold.reached;x.mediaPrincipals.splice(0);hold.release();assert.equal((await pending).status,403);assert.equal((await x.audits()).at(-1).reason,'scope_denied');
  if(operation==='retry')assert.equal(x.incidents.get(x.incident.evidenceRef,['home.one']).state,'failed');
 }
});

test('Studio review checks disclose no content and are tied to one sign-in, site and current media grant', async t=>{
 const f=await fixture(t,{studio:true});
 const signIn=async()=>{
  const login=await fetch(f.base+'/api/session',{headers:f.headers});
  return {cookie:login.headers.get('set-cookie').split(';')[0],origin:f.base,'content-type':'application/json'};
 };
 const first=await signIn(),second=await signIn();
 f.mediaPrincipals.push('principal.studio');
 const view=await(await f.studioRequest('list',first)).json();
 assert.equal(view.review.mediaAllowed,true);
 const check=(headers,scope='home.one')=>f.post('/api/incidents/current?siteRef='+scope,{revision:view.review.revision},headers);
 const response=await check(first);
 assert.equal(response.status,200);
 const status=await response.json();
 assert.deepEqual(Object.keys(status).sort(),['current','validForMs']);
 assert.equal(status.current,true);assert.ok(status.validForMs>0&&status.validForMs<=2500);
 assert.equal((await check(second)).status,409);
 assert.equal((await check(first,'home.two')).status,403);
 assert.equal((await f.studioRequest('media',{...second,'x-pwce-review-revision':view.review.revision})).status,409);
 f.mediaPrincipals.splice(0);
 assert.equal((await check(first)).status,409);
 assert.equal((await f.studioRequest('media',first)).status,403);
 const list=await(await f.studioRequest('list',first)).json();assert.equal(list.review.mediaAllowed,false);
 await f.post('/api/session/logout',{},first);assert.equal((await check(first)).status,401);
 const audit=await f.audits();assert.ok(audit.filter(r=>r.outcome==='denied').length>=6);
 assert.doesNotMatch(JSON.stringify(audit),/synthetic-private|pwce_studio_session/);
});

test('a Studio view expires with the earliest retained file and a stale revision cannot load media',async t=>{
 const f=await fixture(t,{studio:true});
 f.advance(30*86400000-61001);
 const {review}=await(await f.studioRequest()).json();
 assert.equal(review.validForMs,1000);
 f.advance(1001);
 const response=await f.post('/api/incidents/current?siteRef=home.one',{revision:review.revision});
 assert.equal(response.status,409);
 assert.doesNotMatch(await response.text(),/synthetic-private/);
 assert.equal((await f.studioRequest('media',{...f.headers,'x-pwce-review-revision':review.revision})).status,409);
});

test('the authenticated viewer drops a retained image on blur, revocation, blocked recheck and sign-out',
 {skip:!process.env.PLAYWRIGHT_MODULE,timeout:75000},async t=>{
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJklEQVR4nO3NsQkAAAjAsP7/tF7hIASyp5pjAoFAIBAIBAKB4EmwOkv8Lm7+zY4AAAAASUVORK5CYII=','base64');
  const f=await fixture(t,{studio:true,image,description:'Generated still for a door event. No camera was used.'});
  const browser=await chromium.launch({headless:true,channel:process.env.PLAYWRIGHT_CHANNEL??'chrome'});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(6500);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',route=>route.request().url().startsWith(f.base+'/')?route.continue():route.abort());
  const login=await fetch(f.base+'/api/session',{headers:f.headers});
  const [name,value]=login.headers.get('set-cookie').split(';')[0].split('=');
  await page.context().addCookies([{name,value,url:f.base}]);
  await page.goto(f.base+'/incidents.html');
  await page.waitForFunction(()=>document.querySelector('#incident-site').options.length===1);
  const card=page.locator('#incident-list article');
  const refresh=async()=>{
    await page.getByRole('button',{name:'Refresh incidents'}).press('Enter');
    await card.waitFor();
  };
  const open=async()=>{
    await page.getByRole('button',{name:'Review media',exact:true}).press('Enter');
    await page.waitForFunction(()=>document.querySelector('article img')?.naturalWidth===32);
    await page.evaluate(()=>{window.previousImage=document.querySelector('article img');});
  };
  const hidden=async()=>{
    await card.waitFor({state:'detached',timeout:4000});
    assert.equal(await page.evaluate(()=>window.previousImage?.hasAttribute('src')),false);
  };
  await refresh();
  if(process.env.PWCE_RECORDS_SHOT)await page.screenshot({path:process.env.PWCE_RECORDS_SHOT,fullPage:true});
  await open();
  if(process.env.PWCE_STILL_SHOT)await page.screenshot({path:process.env.PWCE_STILL_SHOT,fullPage:true});
  await page.evaluate(()=>window.dispatchEvent(new Event('blur')));await hidden();
  await refresh();await open();
  f.mediaPrincipals.splice(0);await hidden();
  await refresh();
  assert.equal(await page.getByRole('button',{name:'Review media',exact:true}).count(),0);
  assert.match(await card.textContent(),/Media permission is required/);
  f.mediaPrincipals.push('principal.studio.api');
  await refresh();await open();
  const stale=Promise.withResolvers();
  await page.route('**/api/incidents/current?*',async route=>{await stale.promise;await route.continue().catch(()=>{});});
  try{await hidden();}finally{stale.resolve();}
  await page.unroute('**/api/incidents/current?*');
  await refresh();await open();
  await page.evaluate(()=>fetch('/api/session/logout',{method:'POST'}).then(r=>r.status));
  await hidden();
  assert.deepEqual(errors,[]);
});

test('review companion coexists with v1, checks the exact projection and never reads media for a permission refresh',async t=>{
 const f=await fixture(t);
 const manifest=await fetch(f.base+incidentReview.routes.bundle,{headers:f.headers});
 assert.equal(manifest.status,200);assert.deepEqual(await manifest.json(),incidentReview);
 const {incidents}=await(await f.request('list')).json();
 const metadataDigest=createHash('sha256').update(JSON.stringify(incidents)).digest('hex');
 const {evidenceRef,...scope}=f.body;
 const query=(changes={},pin=incidentReview.bundleDigest)=>f.post(incidentReview.routes.current,
   {...scope,operation:'incident.review.current',metadataDigest,deadline:new Date(Date.now()+30000).toISOString(),...changes},
   {...f.headers,'x-pwce-review-contract':pin});
 let disclosures=0;
 f.incidents.media=()=>{disclosures++;throw Error('Unexpected media read');};
 const show=await query();assert.equal(show.status,200);
 const check=await show.json();assert.equal(check.mediaAllowed,true);assert.equal(check.metadataDigest,metadataDigest);
 assert.ok(check.validForMs>0&&check.validForMs<=2500);
 assert.doesNotMatch(JSON.stringify(check),/private|incident:|summary|actualStart/);
 f.mediaPrincipals.length=0;
 assert.equal((await(await query()).json()).mediaAllowed,false);
 for(const [changes,status] of [[{metadataDigest:'0'.repeat(64)},409],[{evidenceRef},422],[{participantRefs:[]},403],
   [{audienceRef:'foreign'},403],[{siteRef:'other.site'},403],[{worldRef:'other.world'},403],
   [{deadline:new Date(1).toISOString()},422]])assert.equal((await query(changes)).status,status);
 assert.equal((await query({},incidentContracts.bundleDigest)).status,409);
 f.advance(32*86400000);
 assert.equal((await query()).status,409);
 f.gateway.registerPrincipal({principalRef:'agent.reader',token,siteRefs:[]});
 assert.equal((await query()).status,401);
 assert.equal(disclosures,0);
 const records=await f.audits();assert.equal(records.filter(r=>r.outcome==='denied').length,10);
 assert.equal(records.filter(r=>r.outcome==='admitted').length,1,'only the original list disclosed anything');
});
