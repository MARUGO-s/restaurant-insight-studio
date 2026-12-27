// Offline: real Studio entry, React, Supabase Auth, RPC and generic Edge client.
// PLAYWRIGHT_MODULE=/path/to/playwright node scripts/costs-tab-browser-check.cjs
const assert = require('node:assert/strict');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '..');
const origin = 'http://127.0.0.1:43789';
const api = 'https://cost-fixture.invalid';
const logins = ['alpha', 'beta'];
const loginInput = randomUUID();
const sessions = logins.map((login) => {
  const id = randomUUID(), exp = Math.floor(Date.now() / 1000) + 3600;
  const encode = v => Buffer.from(JSON.stringify(v)).toString('base64url');
  return { user: { id, email: `${login}@fixture.invalid`, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {} },
    expires_at: exp, expires_in: 3600, token_type: 'bearer', refresh_token: randomUUID(),
    access_token: [encode({ alg:'HS256', typ:'JWT' }), encode({ sub:id, exp, role:'authenticated' }), encode('fixture')].join('.') };
});
async function bundle() {
  const result = await require('esbuild').build({ stdin: { contents: "import './src/main'; import {supabase} from './src/lib/supabase'; window.fixtureAuth = supabase.auth;", resolveDir: root },
    bundle: true, write: false, outfile: 'app.js', format: 'iife', jsx: 'automatic', define: {
      'process.env.NODE_ENV': '"production"', 'import.meta.env': JSON.stringify({ BASE_URL:'/', VITE_SUPABASE_URL:api, VITE_SUPABASE_PUBLISHABLE_KEY:'fixture-only', VITE_LOGIN_ID_DOMAIN:'fixture.invalid' }) } });
  return new Map(result.outputFiles.map(f => [path.basename(f.path), f.text]));
}
async function main() {
  const assets = await bundle();
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' });
  const errors = [], actions = [], checks = [];
  let nextVerification, nextCosts, logoutHold;
  const seenCosts = [];
  const event = model => ({ id:randomUUID(), model, provider:'fixture', operation:'followup_question', list_price_usd:1, created_at:new Date().toISOString() });
  const hold = () => { let release; const pending = new Promise(r => release=r); return { pending, release }; };
  let trash = [{ id:'fixture-trash', storeName:'架空のごみ箱店舗', createdAt:'2026-03-01T00:00:00Z', deletedAt:'2026-03-02T00:00:00Z' }];
  const report = { id:'fixture-history', storeName:'架空分析', storeUrl:'https://fixture.invalid', createdAt:'2026-03-01T00:00:00Z', agents:[], report:'架空本文', reportSources:[], followups:[] };
  const countCosts = () => actions.filter(a => a === 'costs').length;
  try {
    const context = await browser.newContext({ offline:true, serviceWorkers:'block' });
    const page = await context.newPage(); page.setDefaultTimeout(5000);
    page.on('pageerror', e => errors.push(e.message));
    await context.route('**/*', async route => {
      const req = route.request(), u = new URL(req.url());
      const reply = (json, status=200) => route.fulfill({ status, json });
      try {
        if (u.origin === origin && u.pathname === '/') return route.fulfill({ contentType:'text/html; charset=utf-8', body:'<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script></html>' });
        if (u.origin === origin && assets.has(u.pathname.slice(1))) return route.fulfill({ contentType:u.pathname.endsWith('.css')?'text/css':'application/javascript', body:assets.get(u.pathname.slice(1)) });
        if (u.origin === 'https://fonts.googleapis.com' && u.pathname === '/css2') return route.fulfill({contentType:'text/css', body:''});
        assert.equal(u.origin, api);
        if (u.pathname === '/auth/v1/token' && req.method() === 'POST') {
          const body = req.postDataJSON(); assert.equal(body.password, loginInput);
          const session = sessions.find(s => s.user.email === body.email); assert.ok(session); return reply(session);
        }
        const session = sessions.find(s => req.headers().authorization === `Bearer ${s.access_token}`);
        assert.ok(session, 'expected an authenticated fixture session');
        if (u.pathname === '/auth/v1/user') return reply(session.user);
        if (u.pathname === '/auth/v1/logout') { if (logoutHold) await logoutHold.pending; return reply({}); }
        if (u.pathname === '/rest/v1/restaurant_insight_hermes_reports' && req.method() === 'GET') return route.fulfill({json:[],headers:{'content-range':'*/0'}});
        if (u.pathname === '/rest/v1/rpc/restaurant_insight_verify_costs_tab') {
          assert.equal(req.method(),'POST'); const body = req.postDataJSON();
          assert.deepEqual(Object.keys(body), ['p_password']); checks.push({user:session.user.id, input:body.p_password});
          assert.ok(nextVerification); const {data,status} = await nextVerification; return reply(data,status);
        }
        assert.equal(u.pathname, '/functions/v1/restaurant-analysis'); assert.equal(req.method(),'POST');
        const body = req.postDataJSON(); actions.push(body.action);
        if (body.action === 'costs') {
          assert.deepEqual(body, { action:'costs', reconcile:false }); seenCosts.push(session.user.id);
          if (nextCosts) { const response = nextCosts; nextCosts = null; const {data,status} = await response; return reply(data,status); }
          return reply({costs:[event(session.user.email)]});
        }
        if (body.action === 'delete_report') {
          assert.deepEqual(body,{action:'delete_report',reportId:'fixture-trash',confirm:true}); trash = []; return reply({deleted:true});
        }
        if (body.action === 'question') {
          assert.deepEqual(body,{action:'question',reportId:report.id,question:'サンプル質問'}); return reply({followup:{question:body.question,answer:'サンプル回答',sources:[],at:report.createdAt}});
        }
        const responses = { list:{ reports:[report] }, health:{ configured:{ openai:true, gemini:true, xai:true } }, active_run:{ run:{runId:"fixture-run",startedAt:report.createdAt,storeName:report.storeName} }, run_status:{status:"done",report}, list_trash:{ reports:trash, total:trash.length, nextCursor:null } };
        assert.ok(Object.hasOwn(responses,body.action),'unexpected Edge action: '+body.action); return reply(responses[body.action]);
      } catch (e) { errors.push(e.message); return route.abort(); }
    });
    await page.goto(origin);
    const button = name => page.getByRole('button', {name});
    async function login() {
      await page.getByLabel('ID', {exact:true}).fill(logins[0]); await page.locator('#login-password').fill(loginInput);
      await Promise.all([page.waitForResponse(r => r.url().includes('/functions/') && r.request().postDataJSON().action === 'health'), button('ログイン').click()]);
    }
    await login();
    for (const action of ['list','list_trash','active_run','health']) assert.ok(actions.includes(action),action);
    await page.getByPlaceholder('施策の根拠や優先順位を質問…').fill('サンプル質問'); await button(/送信/).click();
    await page.getByText('サンプル回答',{exact:true}).waitFor();
    await button(/^ゴミ箱 \d/).click(); await button(/を完全削除/).click(); await button('完全に削除する').click();
    await page.getByText('ゴミ箱は空です',{exact:true}).waitFor(); await page.waitForLoadState('networkidle');
    for (const action of ['run_status','question','delete_report']) assert.ok(actions.includes(action),action);
    assert.equal(countCosts(),0,'login, poll completion, followup and permanent delete must not load costs');
    const costsNav = button(/API料金/), gate = page.getByLabel('API料金のパスワード');
    const ledger = page.locator('.cost-page-heading');
    const locked = async () => {
      await gate.waitFor(); assert.equal(await gate.getAttribute('type'),'password'); assert.equal(await gate.inputValue(), ''); assert.equal(await ledger.count(),0);
      assert.equal(await button('Geminiの接続を確認').count(),0);
    };
    const storage = () => page.evaluate(() => [JSON.stringify(localStorage), JSON.stringify(sessionStorage), document.cookie]);
    const storageBefore = await storage();
    const rpcRequest = req => req.url() === api+'/rest/v1/rpc/restaurant_insight_verify_costs_tab';
    const costRequest = req => req.url().includes('/functions/') && req.postDataJSON().action === 'costs';
    const verify = async (response, input=randomUUID()) => {
      const n = checks.length; nextVerification = response;
      await gate.fill(input); await Promise.all([page.waitForRequest(rpcRequest), gate.press('Enter')]);
      return { n, input };
    };
    await costsNav.click(); assert.equal(await ledger.count(), 0, 'never mount ledger before verification'); await locked();
    for (const width of [1366,390]) {
      await page.setViewportSize({width,height:900});
      const box = await gate.boundingBox(); assert.ok(box && box.x >= 0 && box.x + box.width <= width, `password input at ${width}px`);
      if (process.env.COSTS_QA_DIR) {
        require('node:fs').mkdirSync(process.env.COSTS_QA_DIR,{recursive:true});
        await page.screenshot({path:path.join(process.env.COSTS_QA_DIR,`locked-${width}.png`)});
      }
    }
    await page.setViewportSize({width:1366,height:900});
    await gate.fill(randomUUID()); await button('キャンセル').click(); await page.getByText('ゴミ箱は空です',{exact:true}).waitFor();
    assert.equal(checks.length,0); assert.equal(countCosts(),0);
    await costsNav.click(); await locked();
    for (const [data,status] of [[false,200],['true',200],[{message:'fixture failure'},403]]) {
      const {n,input} = await verify({data,status}); await page.getByRole('alert').waitFor(); await locked();
      assert.deepEqual(checks[n],{user:sessions[0].user.id,input}); assert.equal(countCosts(),0);
    }
    // Preserve the exact input, including spaces; only a boolean true grants this entry.
    const {n,input} = await verify({data:true}, ` ${randomUUID()} `); await ledger.waitFor(); await page.waitForLoadState('networkidle');
    assert.deepEqual(checks[n],{user:sessions[0].user.id,input}); assert.equal(countCosts(),1);
    assert.deepEqual(await storage(),storageBefore,'verification must not write unlock state or password');
    await button(/店舗分析/).click(); await costsNav.click(); await locked(); assert.equal(countCosts(),1);
    const settle = () => page.waitForLoadState('networkidle');
    async function releaseRpc(pending) {
      const done = page.waitForResponse(r => rpcRequest(r.request())); pending.release({data:true}); await done; await settle();
    }
    // Re-enter before an old affirmative response arrives: even the UID is unchanged.
    const late = hold(); await verify(late.pending); await button('キャンセル').click(); await costsNav.click();
    await releaseRpc(late); await locked(); assert.equal(countCosts(),1);
    await verify({data:true}); await ledger.waitFor(); assert.equal(countCosts(),2);
    await page.reload(); await costsNav.click(); await locked(); await settle(); assert.equal(countCosts(),2);
    const switchUser = async index => {
      const result = await page.evaluate(async credentials => (await window.fixtureAuth.signInWithPassword(credentials)).error?.message,
        {email:sessions[index].user.email,password:loginInput}); assert.equal(result,undefined);
      await page.locator('.account-chip').getByText(logins[index],{exact:true}).waitFor();
    };
    // Switch while verification is pending; A→B→A is not the same entry/epoch.
    const oldCheck = hold(); await verify(oldCheck.pending); await switchUser(1); await locked();
    await switchUser(0); await releaseRpc(oldCheck); await locked(); assert.equal(countCosts(),2);
    // Release the previous user's in-flight ledger only after the new user's ledger is visible.
    const oldRead = hold(); nextCosts = oldRead.pending;
    await Promise.all([page.waitForRequest(costRequest), verify({data:true})]);
    await switchUser(1); await locked(); await verify({data:true}); await ledger.waitFor();
    const rows = page.locator('.cost-event-list'); assert.match(await rows.innerText(),/beta@fixture.invalid/);
    assert.deepEqual(seenCosts.slice(-2),[sessions[0].user.id,sessions[1].user.id]);
    const oldReturned = page.waitForResponse(r => costRequest(r.request())); oldRead.release({data:{costs:[event('STALE-ALPHA')]}});
    await oldReturned; await settle(); assert.doesNotMatch(await rows.innerText(),/STALE-ALPHA/);
    await costsNav.click(); await locked();
    const beforeLogout = countCosts(), lastCheck = hold(); await verify(lastCheck.pending);
    logoutHold = hold(); await Promise.all([page.waitForRequest(r => r.url().includes('/auth/v1/logout')),button('ログアウト').click()]);
    assert.equal(await gate.count(),0,'logout intent must unmount the gate before the network reply');
    logoutHold.release(); await page.getByRole('heading',{name:'ログイン',exact:true}).waitFor();
    // Same-UID logout/relogin, then release the pending check in the new signed-in view.
    await page.getByLabel('ID',{exact:true}).fill(logins[1]); await page.locator('#login-password').fill(loginInput); await button('ログイン').click();
    await costsNav.click(); await releaseRpc(lastCheck); await locked(); assert.equal(countCosts(),beforeLogout);
    // A read failure after a genuine approval is not an empty, zero-cost result.
    nextCosts = {data:{error:'fixture read failed'},status:503}; await verify({data:true}); await page.getByRole('alert').waitFor();
    assert.equal(await page.locator('.cost-metrics').count(),0); nextCosts = {data:{costs:[]}};
    await button('料金履歴を再読み込み').click(); await page.getByText('API呼び出しの記録はまだありません。').waitFor();
    const runId = randomUUID();
    const creditRow = credits => ({ ...event('v2/scrape'), run_id:runId, provider:'Firecrawl', operation:'firecrawl_scrape',
      list_price_usd:null, usage:{firecrawl_credits:credits} });
    await costsNav.click(); await locked();
    nextCosts = {data:{costs:[creditRow(1), creditRow(null)]}};
    await verify({data:true});
    const creditCard = page.locator('.cost-metrics article').filter({hasText:'今月のFirecrawl使用量'});
    await creditCard.getByText('1クレジット',{exact:true}).waitFor();
    assert.match(await creditCard.innerText(),/使用量未確認 1件を除く/);
    assert.match(await page.locator('.cost-run-breakdown').innerText(),/Firecrawl ページ取得: 1クレジット/);
    assert.equal(await page.locator('.cost-event-price').getByText('使用量未確認',{exact:true}).count(),1);
    for (const width of [1366,390]) {
      await page.setViewportSize({width,height:900});
      const box = await creditCard.boundingBox(); assert.ok(box && box.x >= 0 && box.x + box.width <= width, `credit summary at ${width}px`);
    }
    // A browser may freeze, rather than unmount, a document on navigation (BFCache).
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
    await locked(); assert.equal(await page.locator('.cost-metrics').count(),0);
    assert.deepEqual(errors, []);
    console.log('PASS: offline login/poll/question/delete, masked RPC gate, wrong/error/cancel/valid, reentry/reload, late approvals and costs, switch/logout, read retry, Firecrawl credit rows and responsive summary; no external traffic');
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
