import {readState} from '../runtime/storage-operations.js';
import {requireCurrent} from './boundary.js';

// Track the registered source revision separately from device discovery.
// The deployment cannot make a withdrawn or offline World source current.
export class RegisteredSources {
 #store;
 #visible;
 #disconnect;
 #epoch=0;
 constructor(store){this.#store=store;}
 async open(onChange){
  const fields=['worldRef','sites','sources'];
  const replace=state=>{
   ++this.#epoch;
   this.#visible=state?{worldRef:state.worldRef,sites:state.sites,sources:state.sources}:null;
   onChange();
  };
  const store=this.#store;
  if(store.subscribeCommits&&store.readNow){
   this.#disconnect=store.subscribeCommits(event=>{
    if(event.changedFields.some(field=>fields.includes(field))){
     try{replace(store.readNow({fields}));}catch{replace(null);}
    }
   });
  }else{
   this.#disconnect=store.subscribe(state=>replace(state));
  }
  const epoch=this.#epoch;
  const state=await readState(store,fields);
  if(epoch===this.#epoch)replace(state);
 }

 #state(){
  // Also check the store's synchronous recovery gate when supplied.
  const current=this.#store.readNow?.({fields:['worldRef']});
  requireCurrent(this.#visible&&(!current||current.worldRef===this.#visible.worldRef),'object_host_not_ready',503);
  return this.#visible;
 }
 permits({worldRef,siteRef}){
  const state=this.#state();
  return worldRef===state.worldRef&&Object.hasOwn(state.sites,siteRef)&&state.sites[siteRef]?.enabled!==false;
 }
 restrict(rows){
  const state=this.#state();
  return rows.map(row=>{
   const source=state.sources[row.sourceRef];
   if(!Object.hasOwn(state.sites,row.siteRef)||state.sites[row.siteRef]?.enabled===false||
      source?.siteRef!==row.siteRef||source?.sourceRef!==row.sourceRef||
      source.revision!==row.sourceRevision||!['online','available','configured'].includes(source.status))
    return {...row,status:'offline'};
   return row;
  });
 }
 close(){
  this.#epoch++;
  this.#visible=null;this.#disconnect?.();this.#disconnect=null;
 }
}
