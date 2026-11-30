// Offline full Studio route: real React entry and Supabase SDK; no request is forwarded.
// PLAYWRIGHT_MODULE=/path/to/playwright[-core] node scripts/hermes-library-browser-check.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.join(__dirname, '..');
const origin = 'http://127.0.0.1:43817';
const api = 'https://weekly-fixture.invalid';
const entry = '/restaurant-insight-studio/';
const owner = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const baseline = process.argv.includes('--before');
const evidence = process.env.HERMES_UI_EVIDENCE || (process.env.HERMES_HOME && path.join(process.env.HERMES_HOME, 'cache/scratch/ris-hermes-ui-evidence'));
const row = (i, name, date, revision) => ({ id:`10000000-0000-4000-8000-${String(i).padStart(12,'0')}`, store_slug:name === 'サンプル食堂' ? 'shokudo' : 'cafe', store_name:name, report_date:date, revision });
const rows = [row(1,'サンプル食堂','2026-11-30',2),row(2,'サンプル食堂','2026-11-30',1),row(3,'見本カフェ','2026-11-29',1), ...Array.from({length:24}, (_,i)=>row(i+4,'サンプル食堂',`2026-10-${String(28-i).padStart(2,'0')}`,1))];
function fakeSession(id) {
  const exp = Math.floor(Date.now()/1000)+3600;
  const enc = v=>Buffer.from(JSON.stringify(v)).toString('base64url');
  return {user:{id,email:id === owner ? 'sample@fixture.invalid' : 'empty@fixture.invalid', aud:'authenticated',role:'authenticated', app_metadata:{},user_metadata:{}}, expires_at:exp,expires_in:3600,token_type:'bearer',refresh_token:'fixture-only',access_token:[enc({alg:'HS256',typ:'JWT'}),enc({sub:id,exp,role:'authenticated'}),enc('local-fixture')].join('.')};
}
const ordinary = ['app', 'gourmet_checker', 'merged'].map((source,i)=>({id:'fixture-normal-'+i, storeName:['架空洋食店','見本ビストロ','架空洋食店'][i], storeUrl:'https://fixture.invalid/'+i, createdAt:['2026-12-01T12:00:00Z','2026-11-29T12:00:00Z','2026-10-01T12:00:00Z'][i], source, groupName:null, agents:[], critique:'',critiqueSources:[],report:'表示確認用のサンプルレポートです。',reportSources:[],followups:[]}));
const sessions = [fakeSession(owner), fakeSession(other)];
const meta = 'id,store_slug,store_name,report_date,revision';
async function assets() {
  // Render the actual predecessor, not the candidate with an element hidden.
  const plugins=baseline?[{name:'baseline-source',setup(build){
    build.onLoad({filter:/[/\\]src[/\\]/},({path:file})=>{
      if(!file.startsWith(path.join(root,'src')+path.sep)) return;
      const contents=require('node:child_process').execFileSync('git',['show',`3ec8901bc77d474cac3bbecccb1171614615a8f7:${path.relative(root,file)}`],{cwd:root,encoding:'utf8'});
      return {contents,loader:path.extname(file).slice(1)};
    });
  }}]:[];
  const result = await require('esbuild').build({plugins,stdin:{contents:"import './src/main'; import {supabase} from './src/lib/supabase'; window.fixtureAuth = supabase.auth;",resolveDir:root},bundle:true,outfile:'studio.js',write:false,format:'iife',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"','import.meta.env':JSON.stringify({BASE_URL:entry,VITE_SUPABASE_URL:api,VITE_SUPABASE_PUBLISHABLE_KEY:'fixture-only'})}});
  return new Map(result.outputFiles.map(file=>[path.basename(file.path),file.text]));
}
async function fixture(browser,bundle,{id=owner,width=1366,height=900,reports=[],handle,listFailure=false}={}) {
  // Fresh offline context. Block workers via the fixture response's CSP rather than
  // Playwright's serviceWorkers:'block' init script, which throws inside an opaque frame.
  const context = await browser.newContext({viewport:{width,height},isMobile:width<600,hasTouch:width<600,offline:true});
  const failures=[], queries=[];
  const state={handle};
  const page = await context.newPage(); page.setDefaultTimeout(10000); page.setDefaultNavigationTimeout(20000);
  page.on('pageerror',e=>failures.push(String(e)));
  if (id) await context.addInitScript(({session,origin})=>{ if(window.top===window && location.origin===origin) localStorage.setItem('sb-weekly-fixture-auth-token',JSON.stringify(session)); },{session:sessions.find(s=>s.user.id===id),origin});
  await context.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url()),q=u.searchParams;
    const json=(body,status=200,headers={})=>route.fulfill({status,json:body,headers});
    try {
      if(u.origin===origin && u.pathname===entry) return route.fulfill({headers:{'Content-Security-Policy':"worker-src 'none'"},contentType:'text/html; charset=utf-8',body:fs.readFileSync(path.join(root,'index.html'),'utf8').replace('<script type="module" src="/src/main.tsx"></script>','<link rel="stylesheet" href="studio.css"><script defer src="studio.js"></script>')});
      if(u.origin===origin && u.pathname.startsWith(entry) && bundle.has(u.pathname.slice(entry.length))) return route.fulfill({contentType:u.pathname.endsWith('.css')?'text/css':'application/javascript',body:bundle.get(u.pathname.slice(entry.length))});
      // Existing Studio stylesheet imports this font; fulfill locally and allow no subrequests.
      if(u.origin==='https://fonts.googleapis.com' && u.pathname==='/css2' && !req.frame().parentFrame()) return route.fulfill({contentType:'text/css',body:''});
      assert.equal(u.origin,api,'unlisted network');
      const auth=sessions.find(s=>'Bearer '+s.access_token===req.headers().authorization);
      assert.ok(auth,'expected a synthetic user token');
      if(u.pathname==='/auth/v1/user' && req.method()==='GET') return json(auth.user);
      if(u.pathname==='/auth/v1/logout' && req.method()==='POST') return json({});
      if(u.pathname==='/functions/v1/restaurant-analysis') {
        const results={list:{reports:auth.user.id===owner?reports:[]},costs:{costs:[]},active_run:{run:null},list_trash:{reports:[],total:0,nextCursor:null},health:{configured:{openai:true,gemini:true,xai:true}}};
        const action=req.postDataJSON(); if(listFailure && action.action==='list') return json({error:'fixture unavailable'},503); assert.deepEqual(Object.keys(action),['action']); assert.ok(Object.hasOwn(results,action.action),'unexpected Edge action'); return json(results[action.action]);
      }
      assert.equal(u.pathname,'/rest/v1/restaurant_insight_hermes_reports'); assert.equal(req.method(),'GET'); assert.equal(q.get('owner_id'),'eq.'+auth.user.id);
      queries.push(Object.fromEntries(q));
      const counted=req.headers().prefer?.includes('count=exact');
      const countHeaders=n=>counted?{'content-range':`*/${n}`,'access-control-expose-headers':'Content-Range'}:{};
      if(state.handle) { const result=await state.handle(q,auth.user.id); if(result) return json(result.body,result.status,result.headers??(Array.isArray(result.body)?countHeaders(result.body.length):{})); }
      if(q.get('id')) {const issue=rows.find(r=>'eq.'+r.id===q.get('id'));assert.ok(issue&&auth.user.id===owner);assert.equal(q.get('select'),'report_html');return json({report_html:sampleBody(issue)});}
      assert.equal(q.get('select'),meta); assert.equal(q.get('order'),'report_date.desc,revision.desc,id.asc');
      const offset=Number(q.get('offset')),limit=Number(q.get('limit')); assert.ok(limit>0 && limit<=51);
      return json(auth.user.id===owner ? rows.slice(offset,offset+limit) : [],200,countHeaders(auth.user.id===owner?rows.length:0));
    } catch(e) { failures.push(e.message+' '+u.pathname); return route.abort().catch(()=>{}); }
  });
  await page.goto(origin+entry); return {page,context,queries,state,failures,async end(){assert.deepEqual(failures,[]); await context.close();}};
}
async function captureFilter(p,width,stage) {
  const label=p.locator('.history-label'),filters=p.getByRole('tablist',{name:'レポートの種類'});
  const a=await label.boundingBox(),b=await filters.boundingBox(); assert.ok(a&&b);
  await p.screenshot({path:path.join(evidence,`${stage}-${width}.png`)});
  await p.screenshot({path:path.join(evidence,`${stage}-${width}-filter.png`),clip:{x:Math.min(a.x,b.x),y:a.y,width:Math.max(a.width,b.width),height:b.y+b.height-a.y}});
}
async function relocationCheck(browser,bundle,before=false) {
 for(const [width,height] of [[1366,900],[390,844]]) {
  const f=await fixture(browser,bundle,{width,height,reports:ordinary}),p=f.page;
  if(before) await p.getByRole('tab',{name:'すべて 3',exact:true}).waitFor();
  const filters=p.getByRole('tablist',{name:'レポートの種類'});await filters.waitFor();
  if(before) {
    assert.equal(await p.getByRole('button',{name:'Hermes',exact:true}).count(),1);assert.equal(await filters.getByRole('tab').count(),4);await captureFilter(p,width,'before');
    await p.getByRole('button',{name:'Hermes',exact:true}).click();await p.getByRole('heading',{name:'週次レポート'}).waitFor();
  } else {
    assert.equal(await filters.getByRole('tab').count(),5,'Hermes belongs in the saved-report filters');
    assert.equal(await p.locator('.side-item').filter({hasText:'Hermes'}).count(),0);
    await p.getByRole('tab',{name:'すべて 30',exact:true}).waitFor().catch(async e=>{console.error(await filters.innerText(),f.failures,f.queries);throw e;});await captureFilter(p,width,'after-all');
    assert.equal(await p.locator('.history-label span').innerText(),'30');
    assert.deepEqual(await filters.getByRole('tab').allTextContents(),['すべて 30','Grok Bot 1','アプリ 1','統合版 1','Hermes 27']);
    const history=p.locator('.history-row'); const names=await history.locator('.source-badge').allTextContents(); assert.deepEqual(names.slice(0,5),['アプリ分析','Hermes','Hermes','Grok Bot','Hermes']);
    const opener=history.filter({hasText:'Hermes'}).first().getByRole('button');await opener.click();await p.frameLocator('iframe').locator('section').last().waitFor();
    await p.getByRole('button',{name:'一覧に戻る'}).click();
    await p.waitForFunction(()=>document.activeElement?.closest('.history-row-hermes'));assert.ok(await opener.evaluate(el=>el===document.activeElement),'Back from a mixed-list issue returns focus to its saved row');
    await p.getByRole('button',{name:'Hermesをさらに読み込む'}).click();await history.filter({hasText:'2026-10-05'}).waitFor();assert.equal(await history.count(),30);assert.match(await history.last().innerText(),/統合版/);
    for(const [label,badge] of [['Grok Bot','Grok Bot'],['アプリ','アプリ分析'],['統合版','統合版']]) {await filters.getByRole('tab',{name:label+' 1',exact:true}).click();assert.deepEqual(await history.locator('.source-badge').allTextContents(),[badge]);await history.locator('.history-item').click();assert.equal(await p.locator('iframe').count(),0);}
    await filters.getByRole('tab',{name:'Hermes 27'}).click();assert.equal(await history.count(),27);assert.equal(await history.getByRole('button',{name:/ゴミ箱/}).count(),0);await captureFilter(p,width,'after-hermes');
    await p.getByRole('button',{name:'同じ店舗のレポートを統合'}).click();assert.doesNotMatch(await p.getByRole('dialog').innerText(),/Hermes|サンプル食堂/);
  }
  await f.end();
 }
}
const nav=p=>p.getByRole('tab',{name:/^Hermes /});
async function listCheck(browser,bundle) {
  const f=await fixture(browser,bundle),p=f.page;
  const draft=p.locator('#research-focus'); await draft.fill('入力途中のサンプル');
  await nav(p).click();
  await p.getByRole('heading',{name:'サンプル食堂'}).waitFor(); await p.getByRole('heading',{name:'見本カフェ'}).waitFor();
  const versions=p.getByRole('group',{name:'サンプル食堂'}).getByRole('button');
  assert.match(await versions.nth(0).innerText(),/2026-11-30.*第2版/s); assert.match(await versions.nth(1).innerText(),/2026-11-30.*第1版/s);
  await p.getByRole('button',{name:'さらに読み込む'}).click(); await p.locator('main').getByRole('button',{name:/2026-10-05/}).waitFor();
  assert.equal(await versions.count(),26); assert.equal(f.queries.length,2);
  await p.getByRole('button',{name:'店舗分析',exact:false}).click(); assert.equal(await draft.inputValue(),'入力途中のサンプル'); await f.end();
}
const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJFkAAAAASUVORK5CYII=';
function sampleBody(issue) {
  return `<!doctype html><html><head><style>.chart-fill {height:12px;background-color:#538064}.chart-track {background-color:#e3ebe2} </style></head><body><header><p>WEEKLY / 架空データ</p><h1>サンプル食堂の週次レポート</h1><p>2026年11月30日 · 第${issue.revision}版</p></header><nav><a href="#chapter20">第20章へ</a></nav>${Array.from({length:20},(_,i)=>`<section id="chapter${i+1}"><h2>${String(i+1).padStart(2,'0')}　${['今週の要点','来店の傾向','掲載情報の確認'][i] || '週次の観察'}</h2><p>表示確認用のサンプルです。店舗や数値は架空のものです。</p>${i===0 ? `<div class="chart-track"><div class="chart-fill" style="width:65%"></div></div><meter min="0" max="100" value="65">65</meter><table><caption>観察項目</caption><tr><th>曜日</th><th>指数</th></tr><tr><td>平日</td><td>65</td></tr></table>` : ''}</section>`).join('')}<svg viewBox="0 0 120 30"><rect x="0" y="0" width="64" height="12" fill="#538064"/></svg><img alt="埋め込み図版" src="${png}"><a href="https://source.example.test/article">サンプル資料</a><a href="https://source.example.test/report?session_id=not-for-forwarding">識別子付き</a><a href="https://source.example.test/profile/sample%40fixture.invalid">メール付きパス</a><a href="https://127.0.0.1/internal">内部資料</a><a href="https://source.example.test/${issue.id}">識別子付きのパス</a><a href="http://source.example.test/skip">非公開リンク</a><img src="https://resource.invalid/image"><iframe src="https://resource.invalid/frame"></iframe><link rel="stylesheet" href="https://resource.invalid/style"><base href="https://resource.invalid/"><meta http-equiv="refresh" content="0;url=https://resource.invalid/refresh"><script>throw new Error('Scripts not permitted')</script></body></html>`;
}
async function readerCheck(browser,bundle,width,height) {
  const bodies=[];
  const f=await fixture(browser,bundle,{width,height,handle:q=>{
    if(!q.get('id')) { assert.equal(q.get('select'),meta);return {body:rows.slice(0,3)}; }
    const issue=rows.find(row=>'eq.'+row.id===q.get('id')); assert.ok(issue);assert.equal(q.get('select'),'report_html');
    bodies.push(issue.id);return {body:{report_html:sampleBody(issue)}};
  }}),p=f.page;
  await nav(p).click(); await p.locator('main').getByRole('button',{name:/2026-11-30.*第2版/}).waitFor(); assert.deepEqual(bodies,[]);
  await p.screenshot({path:path.join(evidence,`${width}-archive.png`)});
  for(const version of [1,2]) {
    await p.locator('main').getByRole('button',{name:new RegExp(`2026-11-30.*第${version}版`)}).click();
    const host=p.locator('iframe'),frame=p.frameLocator('iframe');await host.waitFor();
    assert.equal(await host.getAttribute('sandbox'),'');assert.equal(await host.getAttribute('referrerpolicy'),'no-referrer');
    await frame.getByRole('heading',{name:'サンプル食堂の週次レポート'}).waitFor();assert.equal(await frame.locator('section').count(),20);
    assert.equal(await frame.getByText(`2026年11月30日 · 第${version}版`).count(),1);
    assert.equal(await frame.locator('table td').last().innerText(),'65');assert.equal(await frame.locator('svg rect').count(),1);assert.deepEqual(await frame.locator('meter').evaluate(m=>[m.min,m.max,m.value]),[0,100,65]);
    assert.equal(await frame.locator('.chart-fill').evaluate(el=>el.getBoundingClientRect().height),12);
    assert.equal(await frame.getByAltText('埋め込み図版').evaluate(img=>img.naturalWidth),1);
    assert.equal(await frame.locator('script,iframe,link,base,img[src^="https:"],a[href^="http:"]').count(),0);
    assert.match(await frame.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content'),/default-src 'none'/);
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    assert.equal(await frame.locator('html').evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
    if(width<600) assert.ok((await p.locator('iframe').boundingBox()).y<300,'reader starts below the title, not below clipped navigation');
    if(version===2) await p.screenshot({path:path.join(evidence,`${width}-reader.png`)});
    await frame.getByRole('link',{name:'第20章へ'}).click();await frame.locator('#chapter20').evaluate(el=>{if(el.getBoundingClientRect().top>innerHeight)throw new Error('fragment did not reach the last chapter')});
    assert.ok((await p.locator('.hermes-sources summary').innerText()).includes('1件'),'only public source destinations are shown');
    const sources=p.getByText('出典を開く',{exact:false}).first(); await sources.click();
    const source=p.getByRole('button',{name:/source.example.test/});assert.equal(await source.count(),1);
    // Opt-in new tab; intercept exact HTTPS destination and ensure no authorizing context escaped.
    let reached=false;await f.context.route('https://source.example.test/article',r=>{const h=r.request().headers();assert.ok(!h.referer&&!h.authorization&&!h.cookie);reached=true;return r.fulfill({body:'fixture'});});
    const popup=f.context.waitForEvent('page');await source.click();const opened=await popup;await opened.waitForLoadState();assert.ok(reached);assert.equal(await opened.evaluate(()=>window.opener===null),true);await opened.close(); await f.context.unroute('https://source.example.test/article');
    await p.getByRole('button',{name:'一覧に戻る'}).click();
  }
  assert.deepEqual(bodies,[rows[1].id,rows[0].id]);await f.end();
}
function deferred() { let release; const promise=new Promise(resolve=>release=resolve); return {promise,release}; }
async function switchUser(page,idx) {
  await page.evaluate(async session=>{const {error}=await window.fixtureAuth.setSession(session);if(error)throw error;},sessions[idx]);
}
async function unknownCounts(browser,bundle) {
  const f=await fixture(browser,bundle,{listFailure:true});
  await f.page.getByRole('tab',{name:'Hermes 27',exact:true}).waitFor();
  await f.page.waitForLoadState('networkidle');
  assert.equal(await f.page.getByRole('tab',{name:/^すべて /}).innerText(),'すべて —','a failed ordinary list is not a known zero');await f.end();
  const missing=await fixture(browser,bundle,{reports:ordinary,handle:q=>!q.get('id')?{body:rows.slice(0,3),headers:{}}:null});
  await missing.page.locator('.history-row-hermes').first().waitFor();await missing.page.getByRole('tab',{name:'Hermes —',exact:true}).waitFor();await missing.end();
}
async function accessCheck(browser,bundle) {
  const guest=await fixture(browser,bundle,{id:null});await guest.page.getByRole('heading',{name:'ログイン'}).waitFor();
  assert.equal(await guest.page.evaluate(async()=>!!(await window.fixtureAuth.getSession()).data.session),false);
  // A registration attempt must be rejected before its script reaches the network gate.
  const workerDenied = await guest.page.evaluate(async () => {
    try { await navigator.serviceWorker.register('./fixture-worker.js'); return false; }
    catch (e) { return e.name === 'SecurityError'; }
  });
  assert.equal(workerDenied,true); assert.equal(guest.context.serviceWorkers().length,0);
  assert.equal(await nav(guest.page).count(),0);assert.deepEqual(guest.queries,[]);await guest.end();
  const pending=deferred(),received=deferred();
  const f=await fixture(browser,bundle,{reports:ordinary,handle:async(q,id)=>{if(id===owner){received.release();await pending.promise;return {body:rows.slice(0,2)};}}}),p=f.page;
  const empty=p.getByText('このアカウントの週次レポートはまだありません。'),list=p.getByRole('heading',{name:'サンプル食堂'});
  await p.getByRole('tab',{name:'Hermes —',exact:true}).waitFor();
  await nav(p).click();await received.promise;await p.getByText('一覧を読み込んでいます…').waitFor();
  await switchUser(p,1);await empty.waitFor();pending.release();await p.waitForLoadState('networkidle');assert.equal(await list.count(),0);
  let listError=true,bodyError=true;
  f.state.handle=q=>{if(!q.get('id')&&listError){listError=false;return {status:403,body:{message:'fixture denied'}};} if(q.get('id')&&bodyError){bodyError=false;return {status:403,body:{message:'fixture denied'}};} if(q.get('id'))return {body:{report_html:sampleBody(rows[0])}};};
  await switchUser(p,0);await p.getByRole('alert').waitFor();await p.getByRole('tab',{name:'Hermes —',exact:true}).waitFor();
  await p.getByRole('tab',{name:'すべて —',exact:true}).click();await p.locator('.history-item').filter({hasText:'見本ビストロ'}).click();await p.locator('main h2').filter({hasText:'見本ビストロ'}).waitFor();
  await nav(p).click();await p.getByRole('button',{name:'再試行'}).click();await list.waitFor();
  const revision=p.locator('main').getByRole('button',{name:/2026-11-30.*第2版/});await revision.click();await p.getByRole('alert').waitFor();await p.getByRole('button',{name:'再試行'}).click();await p.frameLocator('iframe').getByRole('heading',{name:'サンプル食堂の週次レポート'}).waitFor();
  await switchUser(p,1);await empty.waitFor();assert.equal(await p.locator('iframe').count(),0);assert.equal(await list.count(),0);
  await switchUser(p,0);await list.waitFor();const pendingBody=deferred(),bodyReceived=deferred();
  f.state.handle=async q=>{if(q.get('id')) {bodyReceived.release();await pendingBody.promise;return {body:{report_html:'<p>older-session-body</p>'}};}};
  await revision.click();await bodyReceived.promise;await p.getByText('本文を読み込んでいます…').waitFor();
  await p.getByRole('button',{name:'ログアウト'}).click();await p.getByRole('heading',{name:'ログイン'}).waitFor();assert.equal(await nav(p).count(),0);
  await switchUser(p,0);await list.waitFor();pendingBody.release();await p.waitForLoadState('networkidle');assert.equal(await p.locator('iframe').count(),0);
  assert.deepEqual(f.queries.filter(q=>q.owner_id==='eq.'+other).map(q=>q.select),[meta,meta]);await f.end();
}
(async()=>{
  assert.ok(evidence,'Set HERMES_HOME or HERMES_UI_EVIDENCE');fs.mkdirSync(evidence,{recursive:true}); const bundle=await assets();
  const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'}),args:['--disable-background-networking']});
  try { if(process.argv.includes('--before')) {await relocationCheck(browser,bundle,true);return;} await unknownCounts(browser,bundle); await relocationCheck(browser,bundle); console.log('PASS fifth filter, exact and unknown totals, ordinary categories, mixed-list ordering and no Hermes merge/trash actions'); await accessCheck(browser,bundle); console.log('PASS guest, empty account, list/body retries, auth switch, logout and late responses'); await listCheck(browser,bundle); console.log('PASS metadata pagination, store grouping, versions and unchanged draft'); for(const [width,height] of [[1366,900],[390,844]]) {await readerCheck(browser,bundle,width,height);console.log('PASS isolated 20-section reader, charts, sources and screenshots at',width);} } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
