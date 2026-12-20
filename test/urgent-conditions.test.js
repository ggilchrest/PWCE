import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {ConditionService} from '../src/conditions/condition-service.js';
import {StateStore,emptyState} from '../src/runtime/state-store.js';
import {createGatewayHttpBinding} from '../src/http/gateway-server.js';
import {GatewayService} from '../src/gateway/gateway-service.js';
import {urgentConditionContracts as contract,urgentConditionSchema as schema} from '../src/gateway/urgent-condition-contracts.js';

const at=Date.parse('2026-09-24T03:00:00Z'),iso=n=>new Date(n).toISOString();
const binding={bindingRef:'binding.synthetic',sourceRef:'source.synthetic',worldRef:'world.personal.v1',siteRef:'home.one',zoneRef:'zone.one',eventClasses:['smoke.detected'],maximumSeverity:'critical',basis:'synthetic',enabled:true};
const event=(extra={})=>({conditionKey:'condition.one',eventRef:'event.one',sourceRevision:1,transition:'open',eventClass:'smoke.detected',severity:'critical',summary:'Synthetic condition; no real smoke source.',occurredAt:iso(at),freshUntil:iso(at+30000),expiresAt:iso(at+60000),qualification:{state:'qualified',confidence:0.9,limitations:['Synthetic fixture only.'],evidenceRefs:['synthetic:evidence.one']},...extra});
const request=(extra={})=>({operation:'snapshot',authorityContextRef:'test.authority',worldRef:binding.worldRef,executionEnvironmentRef:'normal',siteRef:'home.one',assistantRef:'assistant.one',endpointRef:'endpoint.one',participantRefs:['owner'],audienceRef:'solo',deadline:iso(at+10000),...extra});
function setup(options={}) {let now=at;const store=options.store??new StateStore({state:emptyState()}),service=new ConditionService({store,bindings:[binding],now:()=>now,...options});return {store,service,setNow:value=>{now=value;},read:(extra={},principalRef='agent.one')=>service.request(request(extra),{principalRef,assertCurrent:()=>{}})};}

test('public single-schema bundle regenerates exactly and rejects invalid/untrusted request fields',async()=>{
 assert.match(execFileSync(process.execPath,['scripts/generate-urgent-condition-contracts.mjs'],{encoding:'utf8'}),/"byteIdentical":true/);
 const ajv=new Ajv({strict:true});addFormats(ajv);ajv.addSchema(schema);const validate=ajv.getSchema(schema.$id+'#/$defs/request');
 assert.equal(validate(request()),true);for(const changes of [{token:'injected'},{sourceAuthority:true},{operation:'ingest'},{operation:'changes'},{operation:'snapshot',afterCursor:0},{operation:'acknowledge',conditionRef:'arbitrary'},{limit:1}])assert.equal(validate(request(changes)),false,JSON.stringify(changes));
 const original=JSON.parse(await readFile('contracts/gateway/bundle-manifest.json'));assert.equal(original.bundleDigest,'32c555ba675b61b4c1ec82245e314a8f6ca537484defbeb48b9fe1b6bdf4e2e2');
});

test('qualified lifecycle assigns monotonic revisions, deduplicates source events and preserves uncertainty/evidence',async()=>{
 const x=setup(),first=await x.service.ingest(binding.bindingRef,event());assert.equal(first.condition.revision,1);assert.equal(first.condition.basis,'synthetic');assert.equal(first.condition.freshness,'fresh');
 assert.equal((await x.service.ingest(binding.bindingRef,event())).duplicate,true);assert.equal((await x.read()).nextCursor,1);
 await assert.rejects(x.service.ingest(binding.bindingRef,event({summary:'changed duplicate'})),/identity_conflict/);
 await assert.rejects(x.service.ingest(binding.bindingRef,event({eventRef:'old.source'})),/source_revision_stale/);
 await assert.rejects(x.service.ingest(binding.bindingRef,event({eventRef:'reopened',sourceRevision:2})),/transition_invalid/);
 const update=await x.service.ingest(binding.bindingRef,event({eventRef:'update',sourceRevision:2,transition:'update',qualification:{state:'uncertain',confidence:null,limitations:['A second source disagrees.'],evidenceRefs:['synthetic:evidence.two']}}));
 assert.equal(update.condition.revision,2);assert.equal(update.condition.qualification.state,'uncertain');
 const page=await x.read({operation:'changes',afterCursor:0,limit:1});assert.equal(page.hasMore,true);assert.equal(page.nextCursor,1);assert.equal(page.conditions[0].freshness,'stale');
 const tail=await x.read({operation:'changes',afterCursor:page.nextCursor});assert.equal(tail.conditions[0].revision,2);assert.equal(tail.hasMore,false);assert.equal(tail.conditions[0].freshness,'fresh');
 const resolved=await x.service.ingest(binding.bindingRef,event({eventRef:'resolve',sourceRevision:3,transition:'resolve'}));assert.equal(resolved.condition.status,'resolved');assert.equal(resolved.condition.revision,3);
 await assert.rejects(x.service.ingest(binding.bindingRef,event({eventRef:'late',sourceRevision:4,transition:'update'})),/condition_terminal/);
 assert.deepEqual((await x.read({operation:'changes',afterCursor:0})).conditions.map(c=>[c.revision,c.status,c.freshness]),[[1,'open','stale'],[2,'open','stale'],[3,'resolved','fresh']]);
});

test('unknown/over-scoped sources, stale/future inputs and self-asserted authority never admit a condition',async()=>{
 const x=setup();await assert.rejects(x.service.ingest('unconfigured',event()),/not_authorized/);
 for(const extra of [{sourceRef:'source.evil'},{worldRef:'world.evil'},{basis:'observed'},{revision:100},{qualification:{state:'trusted'}},{occurredAt:iso(at-10001)},{occurredAt:iso(at+501)},{freshUntil:iso(at)},{freshUntil:iso(at+30001)},{expiresAt:iso(at+86400001)},{eventClass:'unapproved.class'}])await assert.rejects(x.service.ingest(binding.bindingRef,event(extra)));
 const capped=setup({bindings:[{...binding,maximumSeverity:'warning'}]});await assert.rejects(capped.service.ingest(binding.bindingRef,event()),/not_authorized/);
 const wrongWorld=setup({bindings:[{...binding,worldRef:'another.world'}]});await assert.rejects(wrongWorld.service.ingest(binding.bindingRef,event()),/not_authorized/);
 assert.equal((await x.read()).conditions.length,0);
});

test('freshness ages without silently refreshing, expiry is terminal and duplicate retries cannot revive it',async()=>{
 const x=setup();await x.service.ingest(binding.bindingRef,event());x.setNow(at+30000);let result=await x.read();assert.equal(result.conditions[0].freshness,'stale');assert.equal(result.conditions[0].revision,1);
 x.setNow(at+60000);result=await x.read();assert.equal(result.conditions[0].status,'expired');assert.equal(result.conditions[0].transition,'expire');assert.equal(result.conditions[0].revision,2);assert.equal(result.nextCursor,2);
 assert.equal((await x.service.ingest(binding.bindingRef,event())).condition.status,'expired');assert.equal((await x.read()).nextCursor,2);
 await assert.rejects(x.service.ingest(binding.bindingRef,event({eventRef:'new.after.expiry',sourceRevision:2,transition:'update',occurredAt:iso(at+60000),freshUntil:iso(at+90000),expiresAt:iso(at+120000)})),/condition_terminal/);
});

test('retention gaps and future cursors require resynchronization; snapshots are complete and scoped',async()=>{
 const x=setup({eventRetention:2});await x.service.ingest(binding.bindingRef,event());for(let n=2;n<=4;n++)await x.service.ingest(binding.bindingRef,event({eventRef:'event.'+n,sourceRevision:n,transition:'update'}));
 assert.equal((await x.read({operation:'changes',afterCursor:0})).resyncReason,'cursorExpired');assert.equal((await x.read({operation:'changes',afterCursor:10})).resyncReason,'cursorAhead');
 const snapshot=await x.read();assert.equal(snapshot.conditions.length,1);assert.equal(snapshot.conditions[0].revision,4);assert.equal(snapshot.nextCursor,4);
 assert.equal((await x.read({operation:'changes',afterCursor:4})).conditions.length,0);
 assert.equal((await x.read({sourceRef:'source.foreign'})).conditions.length,0);assert.equal((await x.read({siteRef:'home.two'})).conditions.length,0);assert.equal((await x.read({zoneRef:'zone.other'})).conditions.length,0);
});

test('acknowledgment is idempotent, exact-revision and consumer-bound; it never resolves or authorizes effects',async()=>{
 const x=setup(),c=(await x.service.ingest(binding.bindingRef,event())).condition,body={operation:'acknowledge',conditionRef:c.conditionRef,revision:1};
 const first=await x.read(body);x.setNow(at+1000);assert.deepEqual((await x.read(body)).acknowledgment,first.acknowledgment);
 assert.notDeepEqual((await x.read(body,'agent.two')).acknowledgment,first.acknowledgment);assert.equal((await x.read()).conditions[0].status,'open');assert.equal((await x.read()).nextCursor,1);
 await x.service.ingest(binding.bindingRef,event({eventRef:'update',sourceRevision:2,transition:'update'}));await assert.rejects(x.read(body),/revision_conflict/);
 assert.equal((await x.read({...body,revision:2})).acknowledgment.revision,2);assert.equal(Object.keys((await x.store.load()).actions).length,0);
});

test('durable restart retains identity/cursor/dedup/ack and changed source binding expires old authority',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pwce-condition-'));t.after(()=>rm(directory,{recursive:true,force:true}));const path=join(directory,'state.json');
 const x=setup({store:new StateStore({path})}),c=(await x.service.ingest(binding.bindingRef,event())).condition;const first=await x.read({operation:'acknowledge',conditionRef:c.conditionRef,revision:1});
 await x.store.close?.();const recovered=setup({store:new StateStore({path})});assert.equal((await recovered.read()).conditions[0].conditionRef,c.conditionRef);assert.equal((await recovered.service.ingest(binding.bindingRef,event())).duplicate,true);assert.deepEqual((await recovered.read({operation:'acknowledge',conditionRef:c.conditionRef,revision:1})).acknowledgment,first.acknowledgment);
 await recovered.store.close?.();const revoked=setup({store:new StateStore({path}),bindings:[]});const expired=await revoked.read();assert.equal(expired.conditions[0].revision,2);assert.equal(expired.conditions[0].status,'expired');assert.equal(expired.conditions[0].qualification.state,'unavailable');await assert.rejects(revoked.service.ingest(binding.bindingRef,event()),/not_authorized/);
});

test('concurrent duplicate admission commits one lifecycle revision, and capacity failure leaves existing evidence intact',async()=>{
 const x=setup({maximumConditions:1});const results=await Promise.all(Array.from({length:8},()=>x.service.ingest(binding.bindingRef,event())));assert.equal(results.filter(r=>!r.duplicate).length,1);assert.equal((await x.read()).nextCursor,1);
 await assert.rejects(x.service.ingest(binding.bindingRef,event({conditionKey:'second',eventRef:'second'})),/capacity_exceeded/);assert.equal((await x.read()).conditions.length,1);
});

async function http(t,{configured=true}={}) {
 const store=new StateStore({state:emptyState()}),service=new ConditionService({store,bindings:[binding]}),token='condition-synthetic-bearer-32characters';
 const gateway=new GatewayService({store});const adapter=createGatewayHttpBinding({store,token,principalRef:'agent.reader',siteRefs:['home.one'],gateway,conditions:configured?service:null});
 const server=createServer((req,res)=>void adapter.handle(req,res,new URL(req.url,'http://localhost').pathname));await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>{server.closeAllConnections();server.close();gateway.close();});const base='http://127.0.0.1:'+server.address().port;
 const headers={authorization:'Bearer '+token,'content-type':'application/json','x-pwce-condition-contract':contract.bundleDigest};
 const post=(body,h=headers,path='/gateway/v1/conditions')=>fetch(base+path,{method:'POST',headers:h,body:JSON.stringify(body)});
 const authority=await(await post({siteRefs:['home.one'],assistantRef:'assistant.one',endpointRef:'endpoint.one',participantRefs:['owner'],audienceRef:'solo'},headers,'/gateway/v1/authority')).json();
 const body=()=>request({authorityContextRef:authority.authorityContextRef,deadline:iso(Date.now()+10000)});
 const emit=()=>service.ingest(binding.bindingRef,event({occurredAt:iso(Date.now()),freshUntil:iso(Date.now()+30000),expiresAt:iso(Date.now()+60000)}));
 return {store,service,gateway,headers,post,body,base,emit,token};
}

test('HTTP authenticates profile and scope, refuses ingress/token spoofing, and validates exact public responses',async t=>{
 const x=await http(t);await x.emit();const ajv=new Ajv({strict:true});addFormats(ajv);ajv.addSchema(schema);const valid=ajv.getSchema(schema.$id+'#/$defs/response');
 const bundle=await fetch(x.base+'/gateway/v1/conditions/bundle',{headers:x.headers});assert.equal(bundle.status,200);assert.equal((await bundle.json()).bundleDigest,contract.bundleDigest);
 const good=await x.post(x.body());assert.equal(good.status,200);assert.equal(good.headers.get('cache-control'),'no-store');assert.equal(valid(await good.json()),true);
 assert.equal((await x.post(x.body(),{...x.headers,authorization:'Bearer wrong'})).status,401);assert.equal((await x.post(x.body(),{...x.headers,'x-pwce-condition-contract':'wrong'})).status,409);
 for(const change of [{worldRef:'foreign.world'},{siteRef:'home.two'},{assistantRef:'other'},{endpointRef:'other'},{audienceRef:'shared'},{participantRefs:[]}])assert.equal((await x.post({...x.body(),...change})).status,403,JSON.stringify(change));
 for(const change of [{token:x.token},{operation:'ingest'},{deadline:iso(Date.now()-1)},{deadline:iso(Date.now()+31000)},{executionEnvironmentRef:'replay'},{sourceAuthority:true}])assert.equal((await x.post({...x.body(),...change})).status,422);
 assert.equal((await x.post(x.body(),x.headers,'/gateway/v1/conditions/ingest')).status,404);
 const all=await(await x.post(x.body())).json(),ack={...x.body(),operation:'acknowledge',conditionRef:all.conditions[0].conditionRef,revision:1};assert.equal((await x.post(ack)).status,200);
 x.gateway.registerPrincipal({principalRef:'agent.reader',token:x.token,siteRefs:[]});assert.equal((await x.post(x.body())).status,401);
});

test('unconfigured service stays unavailable; legacy invalidation cannot create an urgent condition',async t=>{
 const x=await http(t,{configured:false});assert.equal((await x.post(x.body())).status,503);assert.equal((await fetch(x.base+'/gateway/v1/conditions/bundle',{headers:x.headers})).status,200);
 const y=await http(t);await y.store.transaction(state=>{state.audit.push({type:'gateway.event',event:{type:'context.invalidated',cursor:'1',affectedRef:'synthetic.sensor'}});});
 assert.equal((await(await y.post(y.body())).json()).conditions.length,0);
 await y.emit();assert.equal((await y.store.load()).audit.filter(a=>a.type==='gateway.event').length,1); // Condition commits do not enter the invalidation stream.
});

test('corrupt lifecycle/dedup/acknowledgment custody is rejected before disclosure',async()=>{
 const original=setup();await original.service.ingest(binding.bindingRef,event());const clean=await original.store.load(),id=Object.keys(clean.urgentConditions.conditions)[0];
 for(const corrupt of [s=>{s.urgentConditions.conditions[id].status='resolved';},s=>{s.urgentConditions.events[0].cursor=3;},s=>{Object.values(s.urgentConditions.dedup)[0].conditionRef='missing';},s=>{s.urgentConditions.acknowledgments['0'.repeat(64)]={conditionRef:id,revision:99,acknowledgedAt:iso(at)};}]) {
  const state=structuredClone(clean);corrupt(state);const recovered=setup({store:new StateStore({state})});await assert.rejects(recovered.read(),/custody_invalid/);
 }
});

test('authority changes before a queued acknowledgment commit cause no saved receipt',async()=>{
 const x=setup(),c=(await x.service.ingest(binding.bindingRef,event())).condition;let release;const held=x.store.transaction(()=>new Promise(resolve=>{release=resolve;}));await new Promise(r=>setImmediate(r));let valid=true;
 const pending=x.service.request(request({operation:'acknowledge',conditionRef:c.conditionRef,revision:1}),{principalRef:'agent.one',assertCurrent:()=>{if(!valid)throw Error('revoked');}});valid=false;release();await held;await assert.rejects(pending,/revoked/);assert.equal(Object.keys((await x.store.load()).urgentConditions.acknowledgments).length,0);
});

test('an incomplete over-limit snapshot fails instead of authorizing a partial resynchronization',async()=>{
 const x=setup();for(let i=0;i<101;i++)await x.service.ingest(binding.bindingRef,event({conditionKey:'condition.'+i,eventRef:'event.'+i}));
 await assert.rejects(x.read(),/snapshot_limit/);const page=await x.read({operation:'changes',afterCursor:0,limit:100});assert.equal(page.conditions.length,100);assert.equal(page.hasMore,true);assert.equal((await x.read({operation:'changes',afterCursor:page.nextCursor})).conditions.length,1);
});

test('disposable producer child exposes only the public contract; stdin lifecycle has no HTTP ingress',async t=>{
 const {spawn}=await import('node:child_process'),{createInterface}=await import('node:readline');
 const child=spawn(process.execPath,['scripts/urgent-condition-fixture-server.mjs'],{stdio:['pipe','pipe','pipe']});const lines=createInterface({input:child.stdout});const queue=[],waiters=[];lines.on('line',line=>{const value=JSON.parse(line);if(waiters.length)waiters.shift()(value);else queue.push(value);});
 const next=()=>queue.length?Promise.resolve(queue.shift()):new Promise(resolve=>waiters.push(resolve));let stderr='';child.stderr.on('data',value=>{stderr+=value;});t.after(()=>{child.kill();lines.close();});
 const ready=await next();assert.equal(ready.fixture,true);const headers={authorization:'Bearer '+ready.token,'content-type':'application/json','x-pwce-condition-contract':ready.bundleDigest};
 const post=(path,body)=>fetch(ready.baseUrl+path,{method:'POST',headers,body:JSON.stringify(body)});
 const {worldRef,siteRef,...identity}=ready.scope,authority=await(await post('/gateway/v1/authority',{siteRefs:[siteRef],...identity})).json();
 const body={operation:'snapshot',...ready.scope,authorityContextRef:authority.authorityContextRef,executionEnvironmentRef:'normal',deadline:iso(Date.now()+10000)};
 assert.equal((await(await post('/gateway/v1/conditions',body)).json()).conditions.length,0);
 child.stdin.write(JSON.stringify({operation:'open',id:'open'})+'\n');const opened=await next();assert.equal(opened.condition.basis,'synthetic');assert.equal((await(await post('/gateway/v1/conditions',body)).json()).conditions[0].conditionRef,opened.condition.conditionRef);
 child.stdin.write(JSON.stringify({operation:'resolve',id:'resolve'})+'\n');await next();assert.equal((await(await post('/gateway/v1/conditions',body)).json()).conditions[0].status,'resolved');
 const exited=new Promise(resolve=>child.once('exit',resolve));child.stdin.write('{"operation":"stop"}\n');assert.equal(await exited,0);assert.equal(stderr,'');
});

test('a World changed after condition storage returns is rechecked before HTTP disclosure',async t=>{
 const x=await http(t);await x.emit();const original=x.service.request.bind(x.service);
 x.service.request=async(...args)=>{const response=await original(...args);await x.store.transaction(state=>{state.worldRef='replacement.world';});return response;};
 const response=await x.post(x.body());assert.equal(response.status,403);assert.equal((await response.json()).error.code,'condition_scope_denied');
});
