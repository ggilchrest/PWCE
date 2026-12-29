import {readState} from '../runtime/storage-operations.js';
import {acceptRequest,bindOwner,identity,integer,ref,requireCurrent,response} from './boundary.js';
import {ObjectEffects} from './effects.js';
import {RegisteredSources} from './registered-sources.js';
import {Watches} from './watches.js';

export class ObjectAssistance {
 #store;
 #options;
 #sources;
 #watches;
 #effects;
 #timer;
 #state='new';
 #closing;
 #clock;
 #latest=-Infinity;
 constructor({store,profileRef,recipientRef,authorize,clock=Date.now,...options}={}){
  requireCurrent(store&&ref(profileRef)&&ref(recipientRef)&&typeof authorize==='function'&&typeof clock==='function',
    'object_configuration_invalid',422);
  this.#store=store;
  this.#sources=new RegisteredSources(store);
  this.#options={...options,profileRef,recipientRef,
   authorize:subject=>this.#sources.permits(subject)?authorize(subject):null,
   ...(options.inventory?{inventory:()=>this.#sources.restrict(options.inventory())}:{})};
  this.#clock=clock;
  this.#effects=new ObjectEffects(store,this.#options,this.#now);
  this.#watches=new Watches(this.#now);
 }
 #now=()=>{
  const at=this.#clock();
  requireCurrent(integer(at)&&at>=this.#latest,'object_clock_unavailable',503);
  this.#latest=at;return at;
 };
 owns(store){return this.#store===store;}
 async start(){
  requireCurrent(this.#state==='new','object_host_not_ready',503);
  this.#state='starting';
  try{
   await this.#sources.open(()=>this.#sweep());
   await this.#effects.start();
  }catch(error){this.#sources.close();throw error;}
  this.#now();
  requireCurrent(this.#state==='starting','object_host_not_ready',503);
  this.#state='ready';
  this.#timer=setInterval(()=>this.#sweep(),100);
  this.#timer.unref?.();
 }
 #sweep(){this.#watches.sweep();this.#effects.sweep();}
 stats(){this.#sweep();return {ready:this.#state==='ready',watches:this.#watches.size,...this.#effects.stats()};}
 close(){
  if(this.#closing)return this.#closing;
  this.#state='closed';clearInterval(this.#timer);this.#watches.close();this.#sources.close();
  this.#closing=this.#effects.close();
  return this.#closing;
 }
 async handle({request,gateway,token,trusted=false,signal}){
  requireCurrent(this.#state==='ready','object_host_not_ready',503);
  const body=structuredClone(request);
  acceptRequest(body,trusted);
  this.#sweep();
  const authenticate=()=>gateway.authenticateAuthorityContext({token,authorityContextRef:body.authorityContextRef});
  const owner=bindOwner({...this.#options,body,authenticate,now:this.#now});
  const end=Date.parse(body.deadline);
  const check=()=>{
   requireCurrent(this.#state==='ready'&&!signal?.aborted,'object_request_cancelled',409);
   const remaining=end-this.#now();
   requireCurrent(remaining>0&&remaining<=30000,'object_deadline_exceeded',408);
   owner.verify();
  };
  const verifyWorld=async()=>{
   const {worldRef,sites}=await readState(this.#store,['worldRef'],{sites:[body.siteRef]});
   check();
   requireCurrent(worldRef===body.worldRef&&sites[body.siteRef]&&sites[body.siteRef].enabled!==false);
  };
  check();await verifyWorld();
  const query=selector=>gateway.requestAuthenticated({token,operation:'context.query',requestId:body.requestId,
   correlationId:body.requestId,authorityContextRef:body.authorityContextRef,deadline:body.deadline,
   ...identity(body),mode:'current',externalEntityId:selector.externalEntityId,
    property:selector.property,maxAgeMs:selector.maxAgeMs,allowStale:false,detail:'standard',maxBytes:16384});
  let result;
  if(body.operation.startsWith('watch.'))result=await this.#watches.handle(body,owner,query,check);
  else result=await this.#effects.handle(body,owner,check);
  await verifyWorld();
  return response(body,result,this.#now());
 }
}
