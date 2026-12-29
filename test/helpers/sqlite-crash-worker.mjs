import { writeSync, appendFileSync } from 'node:fs';
import { SQLiteStateStore } from '../../src/runtime/sqlite-state-store.js';
import { migrateJSONToSQLite,rollbackSQLiteToJSON } from '../../src/runtime/sqlite-migration.js';
import { emptyState } from '../../src/runtime/state-store.js';
import { registerSite, registerSource } from '../../src/domain/identity.js';
import { ingestObservation } from '../../src/domain/observation-service.js';
import { GatewayService } from '../../src/gateway/gateway-service.js';
import { restoreStateBackup } from '../../src/runtime/recovery.js';
import { ActionService } from '../../src/actions/action-service.js';

const [mode,path,extra,phase]=process.argv.slice(2);
// node --test discovers helper .mjs files too. No arguments means no operation.
if(mode){
  const crash=()=>{writeSync(1,'CRASH_POINT\n');process.kill(process.pid,'SIGKILL');};
  if(mode==='restore') await restoreStateBackup(path,extra,{backend:'sqlite',onPhase:async current=>{if(current===phase)crash();}});
  else if(mode==='rollback') await rollbackSQLiteToJSON(path,extra,{offline:true,onPhase:async current=>{if(current===phase)crash();}});
  else if(mode==='migration') await migrateJSONToSQLite(path,extra,{offline:true,onPhase:async current=>{if(current===phase)crash();}});
  else {
    let armed=false;
    const store=new SQLiteStateStore({path,state:emptyState(),afterCommit(commit){if(armed&&mode==='after_commit'&&commit.events.some(e=>e.type==='context.invalidated'))crash();},beforeCommit({result}){
      if(armed&&mode==='before_commit'&&result?.observation)crash();
      if(mode==='action_after_contact'&&result?.dispatchResult)crash();
    }});
    await store.transaction(state=>{registerSite(state,{siteRef:'home.one'});registerSource(state,{sourceRef:'ha.one',siteRef:'home.one'});},{returnState:false});
    const now=()=>new Date('2026-01-01T12:00:00Z');
    const gateway=new GatewayService({store,clock:now});
    if(mode==='action_before_contact')store.subscribeCommits(commit=>{if(commit.audit.some(entry=>entry.type==='action.started'))crash();});
    if(mode.startsWith('action_')){
      const target={identity:'synthetic-crash-target',async invoke(){appendFileSync(extra,'contact\n');return{status:'succeeded',externalEffectOccurred:true};}};
      const actions=new ActionService({store,target,clock:now});actions.registerGrant({principalRef:'agent.fixture',siteRefs:['home.one'],capabilityRefs:['home.light.set_level']});
      const admitted=await actions.authorizeDispatch({principalRef:'agent.fixture',capabilityRef:'home.light.set_level',operation:'light.set_level',siteRef:'home.one',targetEntityId:'light.synthetic',parameters:{level:0.5},executionEnvironmentRef:'test',approvalRequired:false,idempotencyKey:'synthetic-action'});
      await actions.dispatch(admitted.action.actionRef);
    }else{
      armed=true;await ingestObservation(store,{siteRef:'home.one',sourceRef:'ha.one',externalEntityId:'sensor.synthetic',property:'temperature',eventTime:'2026-01-01T11:00:01.000Z',value:1,idempotencyKey:'first'},{now});
      if(mode==='after_commit')crash();
    }
    gateway.close();await store.close();
  }
}
