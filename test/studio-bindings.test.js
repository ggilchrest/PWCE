import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createStudioHttpServer} from '../src/http/dev-server.js';
import {createStudioService} from '../src/studio/studio-service.js';
import {StateStore,emptyState} from '../src/runtime/state-store.js';
import {BasicAgent} from '../src/agent/basic-agent.js';
import {GatewayService} from '../src/gateway/gateway-service.js';

async function fixture(t) {
  const store=new StateStore({state:emptyState()});
  const primary = {siteRef:'home.one',sourceRef:'ha.home.one',externalEntityId:'light.shop',property:'state'};
  const secondary = {...primary,siteRef:'home.two',sourceRef:'ha.home.two'};
  const person = {...primary,externalEntityId:'person.demo',property:'zone'};
  const bindings=[primary,secondary,person];
  const service=await createStudioService({
    store, bindings, freshnessRules:bindings.map(binding=>({...binding,freshnessMs:30000})),
    env:{PWCE_HA_URL_HOME_ONE:'http://one.invalid',PWCE_HA_TOKEN_REF_HOME_ONE:'env://TEST',
      PWCE_HA_URL_HOME_TWO:'http://two.invalid',PWCE_HA_TOKEN_REF_HOME_TWO:'env://TEST',
      TEST:'synthetic',PWCE_STUDIO_LIVE_EVENTS:'false'},
    fetchImpl:async(url,init)=>{
      assert.equal(init.method,undefined);
      const endpoint=new URL(url);
      const id=endpoint.pathname.split('/').at(-1);
      return Response.json({entity_id:id,state:id==='person.demo'?'shop':endpoint.hostname==='one.invalid'?'on':'off',last_updated:new Date().toISOString()});
    }
  });
  const {server}=await createStudioHttpServer({store,service,env:{}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await service.stop();});
  return {store,service,base:'http://127.0.0.1:'+server.address().port};
}

test('an unqualified home question requests a site and keeps the chosen property',async t=>{
  const {store}=await fixture(t);
  const gateway=new GatewayService({store});t.after(()=>gateway.close());
  const agent=new BasicAgent({gateway,siteRefs:['home.one','home.two'],entityId:'light.shop'});
  await assert.rejects(agent.answer({question:'Is the light on?'}),{code:'site_selection_required'});
  const query=siteRef=>agent.answer({question:'What is the state?',siteRef});
  assert.equal((await query('home.one')).result.value,'on');
  assert.equal((await query('home.two')).result.value,'off');
  await assert.rejects(query('home.other'),{code:'scope_denied'});
});

test('Studio refresh, explanation, history and Assistant use the selected site and entity', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:30000
},async t=>{
  const {base}=await fixture(t);
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL??'chrome',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(6000);
  await page.goto(base+'/');
  const state=page.locator('#current-state');
  await state.filter({hasText:/^on$/}).waitFor();
  if (process.env.PWCE_STUDIO_OVERVIEW) await page.screenshot({path:process.env.PWCE_STUDIO_OVERVIEW,fullPage:true});
  await page.getByRole('combobox',{name:'Reading',exact:true}).selectOption({label:'person.demo · zone'});
  await state.filter({hasText:/^shop$/}).waitFor();
  assert.equal(await page.locator('#preview').isDisabled(),true);
  assert.equal(await page.locator('#entity-name').innerText(),'person.demo');
  assert.equal(await page.locator('#property-name').innerText(),'zone');
  assert.match(await page.locator('#history').innerText(),/shop/);
  await page.locator('#explain').click();
  await page.locator('#explanation').filter({hasText:'ha.home.one'}).waitFor();
  await page.locator('#agent-question').fill('Where is this person?');
  await page.locator('#agent-form button').click();
  await page.locator('#agent-result').filter({hasText:'shop'}).waitFor();
  await page.locator('#site-select').selectOption('home.two');
  await state.filter({hasText:/^off$/}).waitFor();
  assert.equal(await page.locator('#preview').isDisabled(),true);
  assert.doesNotMatch(await page.locator('#agent-result').innerText(),/shop/);
  await page.locator('#reading-refresh').click();
  await page.locator('#notice').filter({hasText:'Runtime refreshed'}).waitFor();
  assert.match(await page.locator('#evidence-detail').innerText(),/ha.home.two/);
  await page.locator('#site-select').selectOption('__all__');
  await state.filter({hasText:'Multiple sites'}).waitFor();
  assert.equal(await page.locator('#preview').isDisabled(),true);
  assert.equal(await page.locator('#explain').isDisabled(),true);
  assert.deepEqual(errors,[]);
});
