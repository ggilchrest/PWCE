import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm,writeFile,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {IncidentService} from '../src/incidents/incident-service.js';
import {createIncidentBackup,restoreIncidentBackup} from '../src/incidents/recovery.js';
test('incident recovery keeps verified media and reapplies current expiry without starting a recorder',async t=>{
 const root=await mkdtemp(join(tmpdir(),'incident-recovery-'));t.after(()=>rm(root,{recursive:true,force:true}));let now=Date.now();const source=join(root,'live'),snapshot=join(root,'snapshot');const service=new IncidentService({directory:source,quotaBytes:4096,automatic:false,now:()=>now,zones:[{siteRef:'home.test',zoneRef:'entrance',enabled:true,observationAuthorized:true,recordingAuthorized:true,eventClasses:['door.open']}],recorder:{retain:async({from,to})=>({bytes:Buffer.alloc(1500,9),mime:'image/png',actualStart:from,actualEnd:from})}});t.after(()=>service.close());
 const event=service.trigger({eventRef:'test.trigger',siteRef:'home.test',zoneRef:'entrance',eventClass:'door.open',occurredAt:new Date(now).toISOString(),summary:'Synthetic recovery event'});now+=61000;await service.tick();const receipt=await createIncidentBackup(source,snapshot);assert.equal(receipt.retained,1);
 const restored=join(root,'restored'),restoredReceipt=await restoreIncidentBackup(snapshot,source,restored);assert.equal(restoredReceipt.retained,1);assert.equal(restoredReceipt.recorderActivated,false);
 now+=31*86400000;service.expire();const expired=join(root,'expired');assert.equal((await restoreIncidentBackup(snapshot,source,expired)).retained,0);const state=JSON.parse(await readFile(join(expired,'incidents.json'),'utf8'));assert.equal(state.incidents[0].state,'expired');await assert.rejects(readFile(join(expired,event.evidenceRef.slice(14)+'.media')));
 // A quota below a retained object's size expires it rather than preventing startup.
 const small=new IncidentService({directory:restored,quotaBytes:1024,automatic:false});assert.equal(small.get(event.evidenceRef,['home.test']).state,'expired');small.close();
});
test('incident backup rejects changed media, symlinks, Git custody and overwriting',async t=>{
 const root=await mkdtemp(join(tmpdir(),'incident-recovery-invalid-'));t.after(()=>rm(root,{recursive:true,force:true}));let now=Date.now();const source=join(root,'source');const service=new IncidentService({directory:source,quotaBytes:4096,automatic:false,now:()=>now,zones:[{siteRef:'home.test',zoneRef:'entrance',enabled:true,observationAuthorized:true,recordingAuthorized:true,eventClasses:['door.open']}],recorder:{retain:async({from,to})=>({bytes:Buffer.alloc(1200,1),mime:'image/png',actualStart:from,actualEnd:from})}});t.after(()=>service.close());const i=service.trigger({eventRef:'test.one',siteRef:'home.test',zoneRef:'entrance',eventClass:'door.open',occurredAt:new Date(now).toISOString(),summary:'Synthetic'});now+=61000;await service.tick();
 await assert.rejects(createIncidentBackup(source,source),/separate/);await mkdir(join(root,'exists'));await assert.rejects(createIncidentBackup(source,join(root,'exists')),/EEXIST/);
 const path=join(source,i.evidenceRef.slice(14)+'.media');await writeFile(path,Buffer.alloc(1200,2));await assert.rejects(createIncidentBackup(source,join(root,'corrupt')),/digest/);await rm(path);await writeFile(join(root,'elsewhere'),Buffer.alloc(1200,1));await symlink(join(root,'elsewhere'),path);await assert.rejects(createIncidentBackup(source,join(root,'symlink')),/changed/);
 await mkdir(join(root,'.git'));await assert.rejects(createIncidentBackup(source,join(root,'git')),/outside Git/);
});
test('restored world custody cannot initialize a live StateStore',async t=>{
 const {StateStore}=await import('../src/runtime/state-store.js');const root=await mkdtemp(join(tmpdir(),'pwce-quarantine-'));t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(join(root,'restore-quarantine.json'),'{}');await assert.rejects(async()=>new StateStore({path:join(root,'world.json')}).load(),/quarantined/);
});
