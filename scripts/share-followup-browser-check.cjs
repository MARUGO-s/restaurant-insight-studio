// Browser boundary checks: both shipped entries, real React + Supabase SDK.
// Only in-memory synthetic transports; no requests reach a server or AI provider.
// PLAYWRIGHT_MODULE=/path/to/playwright node scripts/share-followup-browser-check.cjs
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '..');
const origin = 'http://127.0.0.1:43562', base = '/restaurant-insight-studio/';
const api = 'https://share-fixture.invalid', edge = '/functions/v1/restaurant-report-share';
const tokenA = 'a'.repeat(64), tokenB = 'b'.repeat(64);
const report = {storeName:'共有テスト食堂',createdAt:'2026-11-01T00:00:00Z',report:'架空の公開本文です。',reportSources:['https://source.invalid/fixture']};
function quotaCopy(text) {
  for (const phrase of ['1リンク10回／日','対象店舗数×10回／日（日本時間）','質問を許可した有効なリンクがある店舗','複数のリンクがあっても1店舗']) assert.ok(text.includes(phrase),phrase);
  assert.doesNotMatch(text,/20回/);
}
const row = {...report,id:'10000000-0000-4000-8000-000000000001',storeUrl:'',source:'app',agents:[],followups:[],critique:'',critiqueSources:[]};
const user = {id:'00000000-0000-4000-8000-000000000001',email:'fixture@example.invalid',aud:'authenticated',role:'authenticated',app_metadata:{},user_metadata:{}};
const exp = Math.floor(Date.now()/1000)+3600;
const jwt = [{alg:'HS256',typ:'JWT'},{sub:user.id,exp,role:'authenticated'},'fixture'].map(v=>Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');
const session = {user,expires_at:exp,expires_in:3600,token_type:'bearer',refresh_token:'fixture-only',access_token:jwt};
async function assets() {
  const result = await require('esbuild').build({absWorkingDir:root,entryPoints:{studio:'src/main.tsx',reader:'src/report-share-main.tsx'},bundle:true,outdir:'fixture',write:false,format:'iife',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"','import.meta.env':JSON.stringify({BASE_URL:base,VITE_SUPABASE_URL:api,VITE_SUPABASE_PUBLISHABLE_KEY:'fixture-only'})}});
  return new Map(result.outputFiles.map(f=>[path.basename(f.path),f.text]));
}
async function fixture(browser, bundle, owner, boundary) {
  const ctx = await browser.newContext({offline:true,serviceWorkers:'block'}), errors=[];
  if(owner) await ctx.addInitScript(({origin,session})=>{if(location.origin===origin)localStorage.setItem('sb-share-fixture-auth-token',JSON.stringify(session))},{origin,session});
  await ctx.route('**/*', async route=>{
    const req=route.request(), u=new URL(req.url());
    try {
      if(u.origin===origin && (u.pathname===base || u.pathname===base+'report.html')) {
        const reader=u.pathname.endsWith('report.html'), name=reader?'reader':'studio';
        return route.fulfill({contentType:'text/html; charset=utf-8',body:fs.readFileSync(path.join(root,reader?'report.html':'index.html'),'utf8').replace(/<script type="module" src="[^"]+"><\/script>/,`<link rel="stylesheet" href="${name}.css"><script defer src="${name}.js"></script>`)});
      }
      if(u.origin===origin && bundle.has(u.pathname.slice(base.length))) return route.fulfill({contentType:u.pathname.endsWith('css')?'text/css':'application/javascript',body:bundle.get(u.pathname.slice(base.length))});
      if(u.origin==='https://fonts.googleapis.com' && u.pathname==='/css2') return route.fulfill({contentType:'text/css',body:''});
      assert.equal(u.origin,api);if(!owner || u.pathname!=='/rest/v1/restaurant_insight_hermes_reports')assert.equal(u.search,'');
      await boundary(req,u,route);
    } catch(e) {errors.push(e.message); await route.abort().catch(()=>{});}
  });
  const page=await ctx.newPage();page.setDefaultTimeout(4000);page.on('pageerror',e=>errors.push(e.message));
  return {page,ctx,errors,async done(){assert.deepEqual(errors,[]);await ctx.close();}};
}
async function ownerCheck(browser,bundle) {
  const writes=[]; let active=null, permit=false,review=false,statusReads=0;
  const f=await fixture(browser,bundle,true,async(req,u,route)=>{
    assert.equal(req.headers().authorization,'Bearer '+jwt);
    if(u.pathname==='/auth/v1/user')return route.fulfill({json:user});
    if(u.pathname==='/rest/v1/restaurant_insight_hermes_reports')return route.fulfill({json:[],headers:{'content-range':'*/0'}});
    const body=req.postDataJSON();
    if(u.pathname==='/functions/v1/restaurant-analysis' && body.action==='create_question_share') {
      assert.equal(req.method(),'POST');assert.deepEqual(body,{action:'create_question_share',reportId:row.id});writes.push('opt-in');if(review)return route.fulfill({json:{token:null,reviewRequired:true}});active=tokenB;return route.fulfill({json:{token:active,questionEnabled:permit}});
    }
    assert.equal(u.pathname,'/functions/v1/restaurant-analysis');
    if(['report_share_status','create_report_share','revoke_report_share'].includes(body.action)) {
      assert.deepEqual(body,{action:body.action,reportId:row.id});
      if(body.action==='report_share_status') {
        statusReads++;
        return route.fulfill({json:active ? {token:active,questionEnabled:active===tokenB && permit} : {token:null}});
      }
      writes.push(body.action);
      if(body.action==='create_report_share')active=tokenA;
      if(body.action==='revoke_report_share')active=null;
      return route.fulfill({json:{token:active}});
    }
    const initial={list:{reports:[row]},costs:{costs:[]},active_run:{run:null},health:{configured:{}},list_trash:{reports:[],total:0,nextCursor:null}};
    assert.ok(Object.hasOwn(initial,body.action));return route.fulfill({json:initial[body.action]});
  });
  const p=f.page;await p.goto(origin+base);await p.locator('.history-item').first().click();
  await p.getByRole('button',{name:'共有リンク',exact:true}).click();const d=p.getByRole('dialog');
  const check=d.getByRole('checkbox',{name:/質問/}),create=d.getByRole('button',{name:'共有リンクを発行'}),revoke=d.getByRole('button',{name:'共有を停止'});
  await create.waitFor();assert.equal(await check.count(),1,'explicit question opt-in required');assert.equal(await check.isChecked(),false);
  assert.match(await d.innerText(),/パスワード/);
  quotaCopy(await d.innerText());
  await create.click();await revoke.waitFor();assert.deepEqual(writes,['create_report_share']);assert.equal(await check.count(),0);
  assert.equal(await d.getByLabel('共有URL').inputValue(),origin+base+'report.html#'+tokenA);await d.getByRole('button',{name:'URLをコピー'}).click();
  async function reopen(mode,token) {
    const reads=statusReads,mutations=writes.length;
    await d.getByRole('button',{name:'閉じる'}).click();
    await p.getByRole('button',{name:'共有リンク',exact:true}).click();
    await revoke.waitFor();
    assert.equal(await d.getByLabel('共有URL').inputValue(),origin+base+'report.html#'+token);
    assert.ok(await d.getByText(mode,{exact:true}).isVisible(),'persisted link mode on reopen');
    assert.equal(statusReads,reads+1);assert.equal(writes.length,mutations);
  }
  await reopen('この共有リンクは閲覧専用です。',tokenA);
  await revoke.click();await check.check();await create.click();await revoke.waitFor();
  assert.match(await d.innerText(),/閲覧専用/);assert.match(await d.innerText(),/停止.*発行/s);assert.equal(await check.count(),0);
  await revoke.click();assert.equal(await check.isChecked(),false);permit=true;await check.check();await create.click();await revoke.waitFor();
  assert.equal(await d.getByRole('link',{name:/閲覧ページ/}).getAttribute('href'),origin+base+'report.html#'+tokenB);
  assert.deepEqual(writes,['create_report_share','revoke_report_share','opt-in','revoke_report_share','opt-in']);
  await reopen('この共有リンクでは質問を受け付けます。',tokenB);
  await revoke.click();review=true;await check.check();await create.click();await d.getByText(/運用者の確認が必要/).waitFor();
  assert.equal(await d.getByLabel('共有URL').count(),0);assert.equal(await check.isChecked(),false);
  await create.click();await revoke.waitFor();assert.equal(writes.at(-1),'create_report_share','can choose read-only after review hold');await f.done();
}
const pwd='fixture-only-entry', grantA='c'.repeat(64), grantB='d'.repeat(64);
async function readerCheck(browser,bundle){
  const calls=[], uuids=new Set();let remaining=10,quotaReads=0,allow=true,openStatus=200,readStatus=200,askStatus=200,hold=null,release=null,badGrant=false;
  const f=await fixture(browser,bundle,false,async(req,u,route)=>{
    assert.equal(u.pathname,edge);const h=req.headers(),token=h['x-report-share-token'];
    assert.ok([tokenA,tokenB].includes(token));assert.equal(h.authorization,undefined);assert.equal(h.cookie,undefined);
    const body=req.method()==='POST'?req.postDataJSON():null,action=body?.action??'read';if(action!=='quota')calls.push(action);
    const grant=token===tokenA?grantA:grantB;
    if(action==='open') {assert.equal(h['x-report-view-grant'],undefined);assert.deepEqual(body,{action:'open',password:pwd});}
    else assert.equal(h['x-report-view-grant'],grant);
    if(action==='quota'){quotaReads++;assert.equal(allow,true);assert.deepEqual(body,{action:'quota'});return route.fulfill({json:{remaining}});}
    if(action==='question' && [200,503].includes(askStatus))remaining--;
    if(action==='question' && askStatus===429)remaining=0;
    if(action==='question') {assert.deepEqual(Object.keys(body).sort(),['action','question','requestId']);assert.equal(body.question,'架空の質問');assert.match(body.requestId,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);assert.ok(!uuids.has(body.requestId));uuids.add(body.requestId);}
    const status=action==='open'?openStatus:action==='read'?readStatus:askStatus;
    const json=status!==200?{error:'DO_NOT_RENDER_INTERNAL_MESSAGE'}:action==='open'?{grant:badGrant?'malformed grant':grant}:action==='read'?{...report,questionEnabled:allow,followups:[{answer:'別人の回答'}]}:{answer:'このタブだけの回答'};
    if(action==='read')assert.equal(req.method(),'GET');else assert.ok(['open','question'].includes(action));
    if(hold===action)await new Promise(resolve=>release=resolve);
    await route.fulfill({status,json}).catch(()=>{}); // Navigation may have already aborted the response.
  });
  const p=f.page, password=p.getByLabel('閲覧パスワード'), opener=p.getByRole('button',{name:'レポートを開く'}),question=p.getByLabel('質問',{exact:true}),send=p.getByRole('button',{name:/送信/});
  await p.setViewportSize({width:390,height:844});const leaks=[];p.on('console',msg=>{if([pwd,grantA,grantB,tokenA,tokenB,'架空の質問','このタブだけの回答'].some(s=>msg.text().includes(s)))leaks.push('sensitive console output');});
  const locked=async()=>{await password.waitFor();assert.equal(await password.getAttribute('type'),'password');assert.equal(await password.inputValue(),'');const text=await p.locator('body').innerText();assert.doesNotMatch(text,/共有テスト食堂|架空の公開本文|このタブだけの回答|架空の質問/);assert.equal(await p.locator('[href*="source.invalid"]').count(),0);assert.doesNotMatch(await p.title(),/共有テスト食堂/);assert.equal(await question.count(),0);};
  const open=async()=>{await password.fill(pwd);await opener.click();};
  const ask=async()=>{await question.fill('架空の質問');await send.click();};
  const ready=()=>p.getByRole('heading',{name:report.storeName}).waitFor();
  const started=async()=>{for(let i=0;i<100&&!release;i++)await new Promise(r=>setTimeout(r,10));assert.ok(release,'deferred request started');};
  const finish=()=>{hold=null;release();release=null;};
  const nav=async t=>p.evaluate(t=>{location.hash=t},t);
  await p.goto(origin+base+'report.html#'+tokenA);await locked();assert.deepEqual(calls,[],'no automatic network or AI on view');
  openStatus=403;await open();await p.getByRole('alert').waitFor();await locked();assert.deepEqual(calls,['open']);
  openStatus=200;hold='open';await open();await started();assert.equal(await password.inputValue(),'','immediate clearing before reply');finish();await ready();assert.deepEqual(calls,['open','open','read']);
  assert.equal(await password.count(),0);assert.doesNotMatch(await p.locator('body').innerText(),/別人の回答/);
  assert.match(await p.locator('.qa-panel').innerText(),/本文/);quotaCopy(await p.locator('.qa-panel').innerText());
  assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'phone width');
  assert.equal(await question.getAttribute('maxlength'),'2000','match the public endpoint question limit');
  const count=n=>p.getByText(`今日はあと${n}回`,{exact:true}).waitFor();
  await count(10);assert.ok(quotaReads);
  hold='question';await question.fill('架空の質問');await send.evaluate(btn=>{btn.form.requestSubmit();btn.form.requestSubmit()});await started();assert.equal(await p.getByRole('button',{name:'回答中…'}).isDisabled(),true);finish();await p.getByText('このタブだけの回答',{exact:true}).waitFor();assert.equal(calls.filter(a=>a==='question').length,1);
  await count(9);
  for(const width of [390,1280]) {
    await p.setViewportSize({width,height:844});
    const notice=p.locator('#share-question-limit');
    if(process.env.RIS_QUOTA_PREVIEW) await p.locator('.share-followup').screenshot({path:path.join(process.env.RIS_QUOTA_PREVIEW,`questions-${width}.png`)});
    assert.equal(await notice.isVisible(),true,'daily limit is visible after an answer');
    const label=await notice.getAttribute('id'); assert.ok(label && (await question.getAttribute('aria-describedby')||'').split(' ').includes(label),'limit describes question input');
    const n=await notice.boundingBox(),q=await question.boundingBox();const gap=q.y-(n.y+n.height);assert.ok(gap>=-1 && gap<=24,`daily limit sits directly above input at ${width}px (gap ${gap})`);
  }
  await p.setViewportSize({width:390,height:844});
  for(const [status,msg] of [[409,/処理|受付/],[503,/確認|利用|混み/],[429,/上限|制限/]]){
    askStatus=status;const n=calls.length;await ask();await p.getByRole('alert').filter({hasText:msg}).waitFor();assert.equal(calls.length,n+1);assert.equal(await password.count(),0);assert.doesNotMatch(await p.locator('body').innerText(),/DO_NOT_RENDER/);
    await count(status===409?9:status===503?8:0);
  }
  await count(0);await question.fill('架空の質問');assert.equal(await send.isDisabled(),true);
  remaining=null;await p.evaluate(()=>window.dispatchEvent(new Event('focus')));await p.getByText('残り回数を確認できません',{exact:true}).waitFor();assert.equal(await send.isDisabled(),true);remaining=3;await p.getByRole('button',{name:'残り回数を再確認'}).click();await count(3);
  remaining=4;await p.evaluate(()=>window.dispatchEvent(new Event('focus')));await count(4);
  await p.reload();await locked();await open();await ready();await count(4);
  const tab2=await f.ctx.newPage();await tab2.goto(p.url());await tab2.getByLabel('閲覧パスワード').waitFor();assert.doesNotMatch(await tab2.locator('body').innerText(),/このタブだけの回答/);await tab2.close();
  assert.deepEqual(await p.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);assert.equal(p.url(),origin+base+'report.html#'+tokenA);
  askStatus=200;hold='question';await ask();await started();await nav(tokenB);await locked();finish();await locked();
  allow=undefined;await open();await ready();assert.equal(await question.count(),0,'missing flag on legacy report is read-only');
  await p.reload();await locked();allow='true';await open();await ready();assert.equal(await question.count(),0,'only literal true permits Q&A');
  await nav(tokenA);await locked();allow=true;readStatus=401;await open();await p.getByRole('alert').waitFor();await locked();
  readStatus=403;await open();await p.getByRole('alert').waitFor();await locked();
  readStatus=200;hold='read';await open();await started();await nav(tokenB);await locked();finish();await locked();
  await open();await ready();askStatus=401;await ask();await locked();
  await p.clock.install();askStatus=200;await open();await ready();await p.clock.fastForward('30:01');await locked();
  await open();await ready();await p.evaluate(()=>{dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));});await locked();
  badGrant=true;const badStart=calls.length;await open();await p.getByRole('alert').waitFor();await locked();assert.deepEqual(calls.slice(badStart),['open'],'malformed grant cannot start a read');badGrant=false;
  const n=calls.length;await nav('invalid');await p.getByText('この共有リンクではレポートを閲覧できません。').waitFor();assert.equal(calls.length,n);
  assert.deepEqual(leaks,[]);await f.done();
}
// Called by the isolated PostgreSQL harness: only browser transport/Auth and
// unrelated loader responses are synthetic; the opt-in handler and DB are real.
async function firstStoreChoice(reportId, storeUrl, issue) {
  const bundle=await assets(),browser=await chromium.launch({channel:'chrome',headless:true});
  try {
    let receipt,choices=0;
    const f=await fixture(browser,bundle,true,async(req,u,route)=>{
      assert.equal(req.headers().authorization,'Bearer '+jwt);
      if(u.pathname==='/auth/v1/user')return route.fulfill({json:user});
      if(u.pathname==='/rest/v1/restaurant_insight_hermes_reports')return route.fulfill({json:[]});
      assert.equal(u.pathname,'/functions/v1/restaurant-analysis');const body=req.postDataJSON();
      if(body.action==='create_question_share') {
        assert.deepEqual(body,{action:'create_question_share',reportId});choices++;receipt=await issue(body.reportId);
        return route.fulfill({json:receipt});
      }
      const startup={report_share_status:{token:null},list:{reports:[{...row,id:reportId,storeUrl}]},costs:{costs:[]},active_run:{run:null},health:{configured:{}},list_trash:{reports:[],total:0,nextCursor:null}};
      assert.ok(Object.hasOwn(startup,body.action));return route.fulfill({json:startup[body.action]});
    });
    const page=f.page;await page.goto(origin+base);await page.locator('.history-item').first().click();
    await page.getByRole('button',{name:'共有リンク',exact:true}).click();const d=page.getByRole('dialog'),opt=d.getByRole('checkbox',{name:/質問/});
    assert.equal(await opt.isChecked(),false);await opt.check();await d.getByRole('button',{name:'共有リンクを発行'}).click();
    await d.getByText('この共有リンクでは質問を受け付けます。').waitFor();
    assert.equal(await d.getByLabel('共有URL').inputValue(),origin+base+'report.html#'+receipt.token);
    assert.equal(choices,1);await f.done();return receipt;
  } finally {await browser.close();}
}
module.exports={firstStoreChoice};
if(require.main===module)(async()=>{const bundle=await assets(),browser=await chromium.launch({channel:'chrome',headless:true});try {await readerCheck(browser,bundle);console.log('PASS gated shared entry, scope, errors, expiry, cross-tab and navigation');await ownerCheck(browser,bundle);console.log('PASS owner creation, legacy, mismatch, revoke/recreate');}finally{await browser.close()}})().catch(e=>{console.error(e);process.exitCode=1});
