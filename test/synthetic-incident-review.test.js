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

test('Studio quantifies missing clip edges and never assigns a duration to stills or expired evidence',
 {skip:!process.env.PLAYWRIGHT_MODULE,timeout:60000},async t=>{
 const f=await fixture(t);
 const review=await createIncidentReview({directory:f.directory,generateClip:fakeClip});
 t.after(()=>review.close());
 const {base}=await review.start(),cookie=await login(review,base);
 const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
 const browser=await chromium.launch({headless:true,channel:process.env.PLAYWRIGHT_CHANNEL??'chrome'});
 t.after(()=>browser.close());
 const page=await browser.newPage({viewport:{width:1440,height:900},permissions:[]});
 const [name,value]=cookie.split('=');
 await page.context().addCookies([{name,value,url:base}]);
 await page.route('**/*',route=>route.request().url().startsWith(base+'/')?route.continue():route.abort());
 await page.goto(base+'/incidents.html');
 const refresh=page.getByRole('button',{name:'Refresh incidents'});
 await refresh.click();
 const cards=page.locator('#incident-list article');
 const partial=cards.filter({hasText:'synthetic.partial'});
 await partial.waitFor();
 assert.match(await partial.innerText(),/first 30 seconds/i);
 assert.equal(await cards.getByText('Missing time',{exact:true}).count(),1);
 assert.equal(await partial.getByText('First 30 seconds',{exact:true}).count(),1);
 assert.doesNotMatch(await partial.innerText(),/requested120|first30/);
 assert.match(await partial.innerText(),/pre-roll/);
 assert.equal(await page.locator('video').count(),0);
 // Vary clip boundaries in a disposable UI response only. The stored review
 // and authenticated media are unchanged. Never fetch the stub media.
 await page.route('**/api/incidents?siteRef=*',async route=>{
  const response=await route.fetch(),json=await response.json();
  const item=json.incidents.find(i=>i.eventClass==='synthetic.partial');
  item.media.actualStart=new Date(Date.parse(item.windowStart)+250).toISOString();
  item.media.actualEnd=new Date(Date.parse(item.windowEnd)-1500).toISOString();
  const full=json.incidents.find(i=>i.eventClass==='synthetic.full');
  full.media.mime='image/png';full.media.actualEnd=full.media.actualStart;
  await route.fulfill({response,json});
 });
 await page.setViewportSize({width:390,height:844});
 await refresh.click();
 await partial.getByText('First 0.25 seconds and last 1.5 seconds',{exact:true}).waitFor();
 assert.equal(await cards.getByText('Missing time',{exact:true}).count(),1);
 assert.equal(await cards.getByText('Still image taken',{exact:true}).count(),1);
 for(const width of [390,320,540,768,1440]){
  await page.setViewportSize({width,height:844});
  const fit=await page.evaluate(()=>{
   const site=document.getElementById('incident-site');
   const card=site.closest('section');
   const links=[...document.querySelectorAll('.topbar a')];
   return document.documentElement.scrollWidth<=innerWidth &&
     site.getBoundingClientRect().right<=card.getBoundingClientRect().right &&
     links.every(link=>link.getClientRects().length===1);
  });
  assert.ok(fit,'Site and navigation must fit at '+width+'px');
 }
 await page.getByRole('button',{name:'Hide evidence'}).click();
 assert.equal(await cards.count(),0);
 assert.equal(review.studio.host.status().enabled,false);
});
