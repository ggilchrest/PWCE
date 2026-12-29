// Only an ephemeral test account and in-memory source. No imported credentials.
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {join} from 'node:path';
import {mkdir} from 'node:fs/promises';
import {createStudioHttpServer} from '../src/http/dev-server.js';
import {StateStore,emptyState} from '../src/runtime/state-store.js';

const {chromium}=await import(process.env.PLAYWRIGHT_MODULE??'playwright');
const password=randomUUID(),store=new StateStore({backend:'json',state:emptyState()});
let input,browser;
const binding={bindingRef:'synthetic.event',sourceRef:'source.fixture',siteRef:'home.one',worldRef:'world.personal.v1',
  zoneRef:'test.zone',eventClasses:['fixture.probe'],basis:'synthetic',maximumSeverity:'critical',enabled:true,
  maximumInputAgeMs:10000,maximumFreshnessMs:30000};
const system=await createStudioHttpServer({store,env:{PWCE_STUDIO_USERNAME:'reviewer',PWCE_STUDIO_PASSWORD:password,
  PWCE_STUDIO_RECOVERY_CODES:randomUUID(),PWCE_GATEWAY_TOKEN:randomUUID()},
  conditionSource:{bindings:[binding],maximumConditions:1,async connect(connector){input=connector;return {close(){}};}}});
try{
  system.server.listen(0,'127.0.0.1');await once(system.server,'listening');
  assert.ok(input);
  const url='http://127.0.0.1:'+system.server.address().port;
  browser=await chromium.launch({headless:true,channel:'chrome'});
  const page=await browser.newPage({viewport:{width:1440,height:900},permissions:[],locale:'en-US',timezoneId:'UTC'});
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  page.setDefaultTimeout(5000);
  await page.route('**/*',route=>route.request().url().startsWith(url+'/')?route.continue():route.abort());
  await page.goto(url);
  await page.locator('#auth-username').fill('reviewer');await page.locator('#auth-password').fill(password);
  await page.locator('#auth-form button').click();
  const refresh=async status=>{
    await page.getByRole('button',{name:'Refresh reading',exact:true}).click();
    await page.locator('#urgent-source-status').getByText(status,{exact:false}).or(
      page.locator('#urgent-source-status').filter({hasText:status})).first().waitFor();
  };
  await refresh('offline');
  await input.setOnline(binding.bindingRef,true);
  await refresh('connected');
  const emit=n=>{
    const now=Date.now();
    return input.emit(binding.bindingRef,{conditionKey:'case.'+n,eventRef:'event.'+n,sourceRevision:n,eventClass:'fixture.probe',
      severity:'critical',transition:'open',occurredAt:new Date(now).toISOString(),freshUntil:new Date(now+25000).toISOString(),
      expiresAt:new Date(now+60000).toISOString(),summary:'Never display this source event.',
      qualification:{state:'qualified',confidence:null,evidenceRefs:['example'],limitations:[]}});
  };
  await emit(1);await assert.rejects(emit(2),/capacity_exceeded/);
  await refresh('capacity');
  assert.ok(!await page.getByText('Never display this source event.').count());
  const capture=process.env.PWCE_REVIEW_CAPTURE_DIRECTORY;
  if(capture){
    await mkdir(capture,{recursive:true});
    await page.screenshot({path:join(capture,'inspect-local-context-06-urgent-capacity.png')});
  }
  await page.locator('#logout').click();await page.locator('#auth-panel').waitFor();
  assert.equal(await page.locator('#urgent-source-status').textContent(),'');
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({fixture:true,liveEffects:false,chromium:browser.version(),checks:['offline','connected','capacity','no content','logout']}));
}finally{await browser?.close();await system.close();await store.close?.();}
