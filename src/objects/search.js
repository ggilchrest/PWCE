import {scoreMeaning} from './frames.js';
import {requireCurrent} from './boundary.js';

function initial(source){
 const {siteRef,spaceRef,sourceRef,status}=source;
 const state=status==='available'||status==='denied'?'excluded':'unavailable';
 return {siteRef,spaceRef,sourceRef,state,reason:status==='available'?'budget':status,frames:0};
}

// Bounded one job plan. A partial miss is not evidence of absence. Never
// report a source as searched before a current frame was interpreted.
export class ObjectSearch {
 #coverage;
 #frames;
 #now;
 #job;
 #items;
 #catalog;
 #provider;
 #cancelled=false;
 constructor(job,{frames,now,items,catalog}){
  this.#coverage=job.targets.map(initial);
  this.#job=job;this.#frames=frames;this.#now=now;this.#items=items;this.#catalog=catalog;
  this.#provider=job.input.effect.parameters.use.recipientRef;
 }
 #finish(outcome,candidates=[]){
  const limitations=[];
  if(this.#coverage.some(r=>r.state!=='searched'))limitations.push('Some sources were unavailable or excluded.');
  if(outcome==='notDetected')limitations.push('No detection in the checked frames. This cannot establish absence.');
  if(outcome==='unavailable')limitations.push('No approved source returned an interpretable current frame.');
  if(outcome==='ambiguous')limitations.push('Competing candidates require confirmation.');
  if(outcome==='found')limitations.push('A supported candidate was detected. Confirm it before relying on the match.');
  if(outcome==='outcomeUnknown'||outcome==='timedOut')limitations.push('Search incomplete. Late results are withheld.');
  return {outcome,candidates,providerRef:this.#provider,coverage:structuredClone(this.#coverage),disclosure:'localOnly',
   scoreMeaning,terminatedAt:new Date(this.#now()).toISOString(),limitations};
 }
 interrupted(reason){
  this.#cancelled=true;
  for(const row of this.#coverage)if(row.state!=='searched'&&['budget','provider'].includes(row.reason)){
   row.state=row.frames?'unavailable':'excluded';
   row.reason=reason==='expired'?'expired':'cancelled';
  }
  return this.#finish(reason==='expired'?'timedOut':'outcomeUnknown');
 }
 async run(check){
  const {receipt,owner,controller:{signal},targets,until}=this.#job;
  const p=this.#job.input.effect.parameters;
  owner.verify('world.searchForObject','item.lookup','camera.captureFrame','vision.identifySubject');
  await this.#items.requireItem(owner,p);
  const selections=await this.#items.selections(owner);
  check();
  let attempts=0;
  const observed=new Set(),used=new Set(),skipped=new Set();
  const planned=targets.filter(source=>source.status==='available').slice(0,p.sourceBudget);
  const confirm=()=>{signal.throwIfAborted();check();requireCurrent(!this.#cancelled);};
  // One pass over the selected sources per round, including failures
  // in the attempt budget. No overlapping capture or provider calls.
  while(attempts<p.frameBudget){
   let tried=false;
   for(const source of planned){
    if(skipped.has(source.sourceRef)||attempts>=p.frameBudget)continue;
    confirm();
    const row=this.#coverage.find(r=>r.sourceRef===source.sourceRef);
    tried=true;attempts++;
    used.add(source.sourceRef);receipt.progress.sources=used.size;
    let media,phase='capture';
    try{
     this.#catalog.checkSource(owner,source);
     media=await this.#frames.acquire({owner,source,signal,check:confirm,purpose:'identification',search:true,
      durationMs:Math.min(5000,until-this.#now()),use:p.use,progress:()=>{
       row.frames++;row.reason='provider';receipt.progress.frames++;
      }});
     confirm();
     const recent=()=>this.#now()-Date.parse(media.acquiredAt)<=p.maxAgeMs;
     requireCurrent(recent(),'frame_stale',409);
     phase='provider';
     const result=await this.#frames.analyze({owner,input:media,signal,check:confirm,items:selections,search:true});
     confirm();
     requireCurrent(recent(),'frame_stale',409);
     await this.#items.requireItem(owner,p);
     confirm();
     requireCurrent(recent(),'frame_stale',409);
     observed.add(source.sourceRef);row.state='searched';row.reason='measured';
     const selected=result.candidates.find(candidate=>candidate.itemRef===p.itemRef);
     if(selected){
      for(const rest of this.#coverage)if(rest.reason==='budget')rest.reason='completed';
      return this.#finish(result.candidates.length===1?'found':'ambiguous',result.candidates);
     }
    }catch(error){
     if(error.code==='STOP_UNCONFIRMED'||error.code==='object_shutdown_unconfirmed')throw error;
     confirm();
     if(['item_revision_changed','item_unavailable','object_scope_denied'].includes(error.code))throw error;
     skipped.add(source.sourceRef);
     if(!observed.has(source.sourceRef)){
      row.state='unavailable';
      row.reason=error.code==='frame_stale'?'stale':phase==='provider'?'provider':'offline';
     }else row.reason='measured';
    }finally{
     if(media)this.#frames.release(owner,media);
    }
   }
   if(!tried)break;
  }
  confirm();
  return this.#finish(observed.size?'notDetected':'unavailable');
 }
}
