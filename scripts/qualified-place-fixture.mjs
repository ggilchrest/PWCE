// Isolated process for composition tests. No connection, action service or
// storage path from an installed profile is used. Commands arrive over IPC.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mock } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { createGatewayHttpBinding } from '../src/http/gateway-server.js';
import { createStudioService } from '../src/studio/studio-service.js';
import { StateStore, emptyState } from '../src/runtime/state-store.js';

if (!process.send) throw Error('Requires the local fixture controller');
process.umask(0o077);
const root = await mkdtemp(join(tmpdir(), 'qualified-place-'));
const token = randomUUID(), person = 'person.fixture', site = 'home.one', sourceRef = 'ha.home.one';
const rule = { siteRef:site, sourceRef, externalEntityId:person, property:'state', freshnessMs:30000 };
const epoch = Date.parse('2027-01-07T21:55:00Z');
mock.timers.enable({apis:['Date'], now:epoch});
let current, port=0, shuttingDown;
let last = {entity_id:person, state:'unavailable', last_updated:new Date(epoch-60000).toISOString()};
const counts = {reads:0, events:0, sockets:0, snapshots:0};

async function waitUntil(check) {
  for (let i=0; i<200; i++) {
    if (check()) return;
    await pause(5);
  }
  throw Error('Fixture condition timed out');
}

async function start() {
  const store = new StateStore({backend:'sqlite',path:join(root,'test.sqlite'),...(port?{}:{state:emptyState()})});
  let socket;
  const service = await createStudioService({
    store, freshnessRules:[rule],
    env:{
      PWCE_HA_URL_HOME_ONE:'http://fixture.invalid', PWCE_HA_TOKEN_REF_HOME_ONE:'env://SYNTHETIC',
      SYNTHETIC:randomUUID(), PWCE_STUDIO_ENTITY:person, PWCE_STUDIO_LIVE_EVENTS:'true',
      PWCE_HA_RECONNECT_INITIAL_MS:'1', PWCE_HA_RECONNECT_MAX_MS:'2',
      PWCE_HA_WEBSOCKET_TIMEOUT_MS:'120000', PWCE_ENABLE_LIVE_EFFECTS:'false'
    },
    fetchImpl:async (url,options)=>{
      if (url!=='http://fixture.invalid/api/states/'+person || options.method) throw Error('Unsupported fixture read');
      counts.snapshots++;
      return Response.json(last);
    },
    websocketFactory:()=>{
      counts.sockets++;
      socket={send(bytes){const frame=JSON.parse(bytes);if(frame.type==='subscribe_events')this.id=frame.id;}, close(){this.closed=true;}};
      return socket;
    }
  });
  const binding = createGatewayHttpBinding({store,token,principalRef:'agent.fixture',siteRefs:[site]});
  const server = createServer(async(req,res)=>{
    const path = new URL(req.url,'http://127.0.0.1').pathname;
    if (path==='/gateway/v1/request') counts.reads++;
    try {
      if (!await binding.handle(req,res,path)) { res.writeHead(404); res.end(); }
    } catch { if(!res.headersSent) res.writeHead(500);res.end(); }
  });
  server.listen(port,'127.0.0.1');
  await once(server,'listening');
  port=server.address().port;
  current = {server,service,store,binding,socket:()=>socket};
  await subscribe();
}

async function subscribe() {
  await waitUntil(()=>current.socket() && !current.socket().closed);
  const socket=current.socket();
  const deliver=frame=>socket.onmessage({data:JSON.stringify(frame)});
  await deliver({type:'auth_required'});
  await deliver({type:'auth_ok'});
  await deliver({type:'result',id:socket.id,success:true});
  await waitUntil(()=>current.service.runtimeStatus().status==='online');
}

async function stop() {
  if (!current) return;
  const {server,service,binding,store}=current;
  current=null;
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  await service.stop();
  await binding.gateway.close();
  await store.close();
}

async function handle({op,at,place}) {
  if (op==='start' && !current && !port) {
    await start();
    return {url:'http://127.0.0.1:'+port,token,site,person,worldRef:'world.personal.v1'};
  }
  if (!current) throw Error('No active fixture');
  if (op==='time' && Number.isSafeInteger(at) && at>=Date.now()) mock.timers.setTime(at);
  else if (op==='publish' && ['shop','hall','home','away','unavailable'].includes(place) && Number.isSafeInteger(at)) {
    last={entity_id:person,state:place,last_updated:new Date(at).toISOString()};
    const socket=current.socket();
    if (!socket.closed && socket.id) {
      await socket.onmessage({data:JSON.stringify({type:'event',id:socket.id,event:{event_type:'state_changed',data:{new_state:last}}})});
      counts.events++;
    }
  } else if (op==='disconnect') {
    const old=current.socket(), late=old.onmessage;
    old.onclose();
    await waitUntil(()=>current.socket()!==old);
    await late({data:JSON.stringify({type:'event',id:old.id,event:{event_type:'state_changed',data:{
      new_state:{...last,state:'shop',last_updated:new Date(Date.now()+60000).toISOString()}
    }}})});
  } else if (op==='resume') await subscribe();
  else if (op==='restart') {await stop();await start();}
  else if (op!=='status') throw Error('Unsupported fixture operation');
  return {...counts,status:current.service.runtimeStatus().status};
}

let queue=Promise.resolve();
process.on('message', msg=>{
  queue=queue.then(async()=>{
    try { process.send({id:msg.id,result:await handle(msg)}); }
    catch(error) { if(process.connected)process.send({id:msg.id,error:error.message}); }
  });
});
function finish(){
  shuttingDown??=queue.finally(async()=>{
    try { await stop(); } finally { await rm(root,{force:true,recursive:true}); if(process.connected)process.disconnect(); }
  });
}
process.once('disconnect',finish);
process.once('SIGTERM',finish);
