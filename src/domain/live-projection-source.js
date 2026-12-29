import {randomUUID} from 'node:crypto';
import {bindSource,sourceCurrent} from '../runtime/source-readiness.js';
import {readState} from '../runtime/storage-operations.js';

const owners=new WeakMap();
const requireValid=pass=>{if(!pass)throw Error('Invalid or inactive projection source');};
export async function liveProjectionSource(store,{siteRef,sourceRef,sourceKind,worldRef}){
 const known=state=>{
  const source=state?.sources?.[sourceRef],site=state?.sites?.[siteRef];
  if(worldRef!==undefined&&state?.worldRef!==worldRef)return null;
  if(!site?.enabled||!source||source.siteRef!==siteRef||!['fixture',sourceKind].includes(source.sourceKind)||
    !['online','available','configured'].includes(source.status))return null;
  return [source.revision,site.revision].join('/');
 };
 const fields=['worldRef','sites','sources'],revision=known(await readState(store,fields));
 let active=owners.get(store);
 if(!active)owners.set(store,active=new Set());
 requireValid(revision!==null&&!active.has(sourceRef));
 const generation=randomUUID(),admit=bindSource(store,sourceRef);
 active.add(sourceRef);admit(generation);
 let closed=false,unsubscribe;
 const close=()=>{
  if(closed)return;
  closed=true;admit(null);active.delete(sourceRef);unsubscribe?.();
 };
 const current=()=>!closed&&sourceCurrent(store,{sourceRef,sourceGeneration:generation});
 const update=state=>{if(known(state)!==revision)close();};
 try{
  if(store.subscribeCommits&&store.readNow){
   unsubscribe=store.subscribeCommits(event=>{
    if(event.changedFields.some(k=>fields.includes(k)))try{update(store.readNow({fields}));}catch{close();}
   });
  }else unsubscribe=store.subscribe(update);
  update(await readState(store,fields));
  requireValid(current());
 }catch(error){close();throw error;}
 return {current,close,generation};
}
