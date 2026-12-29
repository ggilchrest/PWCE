import {ConditionService} from './condition-service.js';

const error=code=>Object.assign(Error(code),{code,status:503});
const denied=()=>error('condition_source_unavailable');
const invalid=()=>error('condition_source_configuration_invalid');

/** The deployment supplies a connector and approved bindings in memory. No
 * incoming HTTP request can register a source or call its ingress methods. */
export async function prepareConditionSource(store,siteRefs,configuration) {
  if(configuration==null||configuration.enabled===false)return null;
  if(typeof configuration!=='object'||Array.isArray(configuration)||
    Object.keys(configuration).some(key=>!['enabled','bindings','connect','eventRetention','maximumConditions'].includes(key))||
    (configuration.enabled!==undefined&&configuration.enabled!==true)||
    typeof configuration.connect!=='function'||!Array.isArray(configuration.bindings)||
    !configuration.bindings.length||configuration.bindings.length>128)throw invalid();
  const bindings=structuredClone(configuration.bindings);
  const unique=new Set();
  for(const b of bindings){
    if(!b||!Array.isArray(b.eventClasses)||b.maximumFreshnessMs==null||b.maximumInputAgeMs==null)throw invalid();
    for(const eventClass of b.eventClasses){
      const key=JSON.stringify([b.worldRef,b.siteRef,b.sourceRef,b.zoneRef,eventClass]);
      if(unique.has(key))throw invalid();
      unique.add(key);
    }
  }
  const service=new ConditionService({store,bindings,ordered:true,eventRetention:configuration.eventRetention,
    maximumConditions:configuration.maximumConditions});
  // Recovery, source selection and expiry must complete before producer input
  // exists. A quarantined or incompatible store fails before connect().
  const controller=new AbortController(),pending=new Set();
  const routes=new Map(bindings.map(b=>[b.bindingRef,{online:false,revision:0,siteRef:b.siteRef,limit:false}]));
  let driver,closing,available=false,started=false;
  const requireRoute=ref=>{
    if(!available||controller.signal.aborted)throw denied();
    const route=routes.get(ref);
    if(!route)throw error('condition_source_not_authorized');
    return route;
  };
  function track(work){
    const operation=Promise.resolve().then(work);
    pending.add(operation);
    const done=()=>pending.delete(operation);
    operation.then(done,done);
    return operation;
  }
  async function accept(ref,raw,checkpoint){
    const route=requireRoute(ref),revision=route.revision;
    if(!route.online)throw denied();
    if(pending.size>=256){route.limit=true;throw error('condition_capacity_exceeded');}
    const data=structuredClone(raw);
    const current=()=>available&&!controller.signal.aborted&&route.online&&route.revision===revision;
    return track(async()=>{
      try{
        const result=await (checkpoint?service.checkpoint(ref,data,{current}):service.ingest(ref,data,{current}));
        if(!current())throw denied();
        if(checkpoint&&(result.retired||result.reclaimedEvents))route.limit=false;
        return result;
      }catch(problem){
        if(problem.code==='condition_capacity_exceeded')route.limit=true;
        throw problem;
      }
    });
  }
  const input=Object.freeze({
    signal:controller.signal,bindings:structuredClone(bindings),
    async setOnline(ref,online){
      const route=requireRoute(ref);
      if(typeof online!=='boolean')throw invalid();
      if(route.online===online)return;
      route.revision++;route.online=online;
      if(!online)return track(()=>service.suspend(ref));
    },
    emit:(ref,data)=>accept(ref,data,false),
    checkpoint:(ref,proof)=>accept(ref,proof,true)
  });
  function stop(){
    if(closing)return closing;
    available=false;
    controller.abort();
    // Do not allow a failed connector shutdown to skip the store drain.
    closing=(async()=>{
      const result=await Promise.allSettled([Promise.resolve().then(()=>driver?.close?.()),...pending]);
      if(result[0].status==='rejected')throw error('condition_source_teardown_failed');
    })();
    return closing;
  }
  async function start(){
    if(started||closing)throw denied();
    started=true;
    await service.recover(siteRefs);
    available=true;
    try{
      driver=await configuration.connect(input);
      if(typeof driver?.close!=='function')throw invalid();
    }catch{
      await stop();
    }
  }
  return {
    start,
    // Consumers see only the separately negotiated read/acknowledgment API.
    conditions:{
      disclosure(request){
        if(!available)throw denied();
        const selected=bindings.filter(b=>b.worldRef===request.worldRef&&b.siteRef===request.siteRef&&
          (!request.sourceRef||request.sourceRef===b.sourceRef)&&(!request.zoneRef||request.zoneRef===b.zoneRef));
        const ticket=selected.map(b=>[b.bindingRef,routes.get(b.bindingRef).revision]);
        return ()=>{
          if(!available||ticket.some(([key,revision])=>routes.get(key).revision!==revision))throw denied();
        };
      },
      async request(request,scope){
        if(pending.size>=256)throw error('condition_capacity_exceeded');
        const guard=this.disclosure(request);
        const valid=state=>{guard();scope.assertCurrent(state);};
        const result=await track(()=>service.request(request,{...scope,assertCurrent:valid}));
        guard();
        return result;
      }
    },
    status(sites){
      const targets=[...routes.values()].filter(route=>sites.includes(route.siteRef));
      if(!targets.length)return undefined;
      const online=targets.filter(route=>route.online).length;
      const status=!available?'unavailable':targets.some(route=>route.limit)?'capacity':
        online===targets.length?'connected':online?'degraded':'offline';
      return {status,connected:available?online:0,configured:targets.length};
    },
    stop
  };
}
