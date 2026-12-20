import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,mkdir,realpath,symlink,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSyntheticIncidentReview as createIncidentReview} from '../synthetic-incident-review.mjs';
const fakeClip=()=>({bytes:Buffer.from([0,0,0,12,102,116,121,112,105,115,111,109]),mime:'video/mp4',durationSeconds:90});
async function fixture(t){const root=await realpath(await mkdtemp(join(tmpdir(),'incident-review-')));t.after(()=>rm(root,{recursive:true,force:true}));return {root,directory:join(root,'review')};}
async function login(review,base){const credentials=JSON.parse(await readFile(join(review.directory,'sign-in.json'),'utf8'));const response=await fetch(base+'/api/session',{method:'POST',headers:{'content-type':'application/json',origin:base},body:JSON.stringify({username:credentials.username,password:credentials.password})});assert.equal(response.status,200);return response.headers.get('set-cookie').split(';')[0];}
test('persistent synthetic custody authenticates review and keeps recording settings independent of capture',async t=>{
 const f=await fixture(t);let generations=0;let review=await createIncidentReview({directory:f.directory,generateClip:()=>{generations++;return fakeClip();}});t.after(()=>review.close());const {base}=await review.start();
 assert.equal((await fetch(base+'/api/incidents?siteRef='+review.marker.siteRef)).status,401);
 const cookie=await login(review,base),headers={cookie,origin:base,'content-type':'application/json'};
 const get=async path=>{const response=await fetch(base+path,{headers});assert.equal(response.status,200);return response.json();};
 const list=await get('/api/incidents?siteRef='+review.marker.siteRef);assert.equal(list.incidents.length,4);assert.deepEqual(list.incidents.map(x=>x.state).sort(),['expired','failed','ready','ready']);assert.ok(list.incidents.every(x=>x.summary.startsWith('SYNTHETIC REVIEW')));
 const partial=list.incidents.find(x=>x.eventClass==='synthetic.partial');assert.match(partial.limitations.join(' '),/pre-roll/);assert.equal(Date.parse(partial.media.actualEnd)-Date.parse(partial.media.actualStart),90000);
 const full=list.incidents.find(x=>x.eventClass==='synthetic.full'),media=await fetch(base+'/api/incidents/'+encodeURIComponent(full.evidenceRef)+'/media?siteRef='+review.marker.siteRef,{headers});assert.equal(media.status,200);const bytes=Buffer.from(await media.arrayBuffer());assert.equal(bytes.length,12,'framing fixture only; native browser proof separately decodes video');
 const path='/api/recording-policies?siteRef='+review.marker.siteRef;
 let view=await get(path);assert.equal(view.policies[0].recordingAllowed,false);
 for(const [permission,revision] of [['recording',1],['observation',2]]){const response=await fetch(base+path,{method:'POST',headers,body:JSON.stringify({operation:'permission',input:{siteRef:review.marker.siteRef,zoneRef:review.marker.zoneRef,permission,allowed:true,expectedRevision:revision}})});assert.equal(response.status,200);}
 view=await get(path);assert.equal(view.runtime.enabled,false);assert.equal(view.runtime.zones[0].status,'disabled');assert.equal(review.studio.host.status().enabled,false);
 const marker=await readFile(join(f.directory,'review.json'));await assert.rejects(createIncidentReview({directory:f.directory}),/writer_active/);
 await review.close();await assert.rejects(fetch(base+'/',{signal:AbortSignal.timeout(1000)}));await assert.rejects(review.start(),/invalid/);
 review=await createIncidentReview({directory:f.directory,generateClip(){throw Error('Restart must never reseed');}});const restarted=await review.start();const newCookie=await login(review,restarted.base);
 const policies=await(await fetch(restarted.base+path,{headers:{cookie:newCookie}})).json();assert.equal(policies.policies[0].recordingAllowed,true);assert.equal(policies.runtime.enabled,false);assert.equal(generations,1);assert.deepEqual(await readFile(join(f.directory,'review.json')),marker);assert.deepEqual(review.studio.incidents.media(full.evidenceRef,[review.marker.siteRef]).bytes,bytes);
 assert.equal((await stat(join(f.directory,'sign-in.json'))).mode&0o777,0o600);
});
test('review refuses unrelated, symlinked and Git custody and cleans only its own failed preparation',async t=>{
 const f=await fixture(t);await mkdir(f.directory);await writeFile(join(f.directory,'keep.txt'),'user data');await assert.rejects(createIncidentReview({directory:f.directory}));assert.equal(await readFile(join(f.directory,'keep.txt'),'utf8'),'user data');
 await symlink(f.directory,join(f.root,'alias'));await assert.rejects(createIncidentReview({directory:join(f.root,'alias')}),/symlink/);
 const git=join(f.root,'repo');await mkdir(git);await mkdir(join(git,'.git'));await assert.rejects(createIncidentReview({directory:join(git,'review')}),/outside Git/);
 const invalid=join(f.root,'invalid');await assert.rejects(createIncidentReview({directory:invalid,generateClip:()=>({})}),/invalid/);await assert.rejects(stat(invalid));
});
test('closed review rejects restart and bind failure releases custody for a later start',async t=>{
 const f=await fixture(t);const review=await createIncidentReview({directory:f.directory,generateClip:fakeClip});await review.close();await assert.rejects(review.start(),/invalid/);
 const {createServer}=await import('node:net');const occupied=createServer();await new Promise(r=>occupied.listen(0,'127.0.0.1',r));t.after(()=>occupied.close());const next=await createIncidentReview({directory:f.directory});await assert.rejects(next.start({port:occupied.address().port}),/EADDRINUSE/);const again=await createIncidentReview({directory:f.directory});await again.close();
});
