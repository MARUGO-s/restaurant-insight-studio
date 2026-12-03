const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path');
const {chromium}=require('playwright-core');
const root=path.resolve(process.argv[2]), dir=path.resolve(process.argv[3]);
const mode=process.argv[4]||'after', reportPath='/restaurant-insight-studio/', pageOrigin='https://fixture.example', apiOrigin=mode!=='after'?'https://ycsqfajidusuibqljjwr.supabase.co':'https://sample.supabase.co';
const tok='a'.repeat(64), grant='b'.repeat(64);
const old=mode==='baseline';
const question='掲載内容の相違を教えて';
const answer=`**2026年11月30日時点の掲載内容**です。

- **閉店時刻**：公式は**翌2:00**、食べログは**翌1:00**。（資料A、11月30日観測）
- **土日の開店時刻**：公式は**15:00**、予約サイトは**17:00**。
- **料理のラストオーダー**：食べログは**22:30**、予約サイトは**翌0:00**。
- **ボトルワインの最低価格**：公式は**5,500円〜**、食べログは**5,000円〜**。予約サイト内で**5,500円〜／3,200円〜**が混在。
- **席数**：詳細欄は**26席**、同ページの別欄には**30席**と記載。
- **貸切の可否**：予約サイトの同じページ内で記載が不一致。

### ほかに確認が必要な点

- 月曜の営業案内に差がありますが、詳細は不明です。
- 先行資料の「28席」は観測日が不明です。

※ **実際の営業と現在の掲載は未確認**です。該当する元資料との照合はできていません。`;
const native='| 項目 | 内容 |\n|---|---|\n| A | **重点** |\n\n※ 観測日不明';
const overflowTable='| 項目 | 内容 |\n|---|---|\n| 席数 | 26席（推定） | ※2026年11月30日以降は未確認 |';
const dated='2024. 初回掲載を確認。\n2026. 店舗公式で差分を確認。';
const plain='要点だけをお伝えします。\n\n**確認箇所**\n- この資料では未確認です。';
const inert='不明。<script>window.__changed=true</script>\n\n![試験画像](https://blocked.invalid/pixel)\n\n[試験リンク](https://blocked.invalid/trap)\n\n- **注意**：不足\n  - 補足は未確認\n- **例外**：照合できない';
async function main(){fs.mkdirSync(dir,{recursive:true});const p=process.env.CHROME_PATH||await require('@sparticuz/chromium').executablePath(); const browser=await chromium.launch({executablePath:p,args:['--no-sandbox','--disable-dev-shm-usage'],headless:true});
try{for(const width of [1084,521,520,390]){const ctx=await browser.newContext({viewport:{width,height:900},serviceWorkers:'block'});const page=await ctx.newPage(),errors=[],unexpected=[], traffic=[],questions=[];let qnum=0, answerGate, readOnly=false, failQuestion=false, exhausted=false;
page.on('pageerror',e=>errors.push(e.message));
await page.route('**/*',async route=>{const req=route.request(),u=new URL(req.url());
if(u.origin===pageOrigin&&req.method()==='GET'&&u.pathname.startsWith(reportPath)){
const file=path.resolve(root,u.pathname.slice(reportPath.length));if(file.startsWith(root+path.sep)&&fs.existsSync(file)&&fs.statSync(file).isFile()){return route.fulfill({path:file,contentType:({'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8'})[path.extname(file)]})}}
if(u.origin===apiOrigin&&u.pathname==='/functions/v1/restaurant-report-share'){
assert.equal(req.headers()['x-report-share-token'],tok); const method=req.method(), body=method==='POST'?req.postDataJSON():null,action=body?.action||method;traffic.push(action);
if(action!=='open')assert.equal(req.headers()['x-report-view-grant'],grant);
if(action==='open'){assert.deepEqual(body,{action:'open',password:'fixture only'});return route.fulfill({json:{grant}})}
if(action==='GET')return route.fulfill({json:{storeName:'表示サンプル店舗｜統合版',createdAt:'2026-12-01T00:00:00Z',report:JSON.stringify({keyMessage:'質問欄の表示検証用のサンプルです。',keyFindings:[]}),reportSources:[],questionEnabled:!readOnly}});
if(action==='quota'){assert.deepEqual(body,{action:'quota'});return route.fulfill({json:{remaining:exhausted?0:Math.max(0,10-qnum)}})}
if(action==='question'){questions.push(body);if(failQuestion) return route.fulfill({status:409,json:{}});const idx=qnum++; if(answerGate) await answerGate; return route.fulfill({json:{answer:[answer,native,plain,inert,overflowTable,dated][idx]}})}
}
if(u.hostname==='fonts.googleapis.com'&&req.method()==='GET')return route.fulfill({body:'@font-face{font-family:Noto Sans JP;src:url(https://fonts.gstatic.com/fixture-noto.ttf) format("truetype");font-weight:100 900;font-display:block}',contentType:'text/css'});
if(u.href==='https://fonts.gstatic.com/fixture-noto.ttf'&&req.method()==='GET')return route.fulfill({path:process.env.RIS_FONT,contentType:'font/ttf'});
unexpected.push(u.origin+u.pathname);return route.abort();});
await page.goto(pageOrigin+reportPath+'report.html#'+tok);
const unlock=async()=>{await page.getByLabel('閲覧パスワード').fill('fixture only');await page.getByRole('button',{name:'レポートを開く'}).click();};
assert.equal(await page.locator('.share-followup').count(),0); await unlock();
const ask=async text=>{await page.getByLabel('質問',{exact:true}).fill(text);await page.getByRole('button',{name:/送信/}).click();};
const quota=page.getByText('今日はあと10回',{exact:true}); await quota.waitFor();
const qa=page.locator('.share-followup'), article=page.locator('article.report-panel'), examples=page.getByRole('group',{name:'質問例'});
if(old){assert.equal(await qa.evaluate(el=>!!(el.compareDocumentPosition(document.querySelector('article.report-panel')) & Node.DOCUMENT_POSITION_PRECEDING)),true); await ask(question); await qa.getByRole('table').waitFor(); await page.getByText('今日はあと9回',{exact:true}).waitFor(); await page.evaluate(()=>document.fonts.ready); await qa.scrollIntoViewIfNeeded(); if(width===1084||width===390)await page.screenshot({path:path.join(dir,`before-${width}.png`),animations:'disabled'});}
else {
assert.equal(await qa.evaluate(el=>el.previousElementSibling?.matches('.shared-report-header')&&el.nextElementSibling?.matches('article.report-panel')),true,'question panel immediately below title, before article');
const form=qa.locator('form'), input=qa.getByRole('textbox',{name:'質問'}), reset=qa.getByRole('button',{name:'やり取りをリセット',exact:true});
assert.equal(await reset.count(),0);
if(process.env.RIS_SKIP_EXAMPLES!=='1'){
  const labels=['一番先にやるべきことは？','サイトごとの掲載の違いは？','お客様の評価・不満は？','前回から何が変わった？','どう直して、効果を確かめる？'];
  const buttons=examples.getByRole('button');
  assert.deepEqual(await buttons.allTextContents(),labels,'five distinct examples in the real reader');
  assert.equal(await examples.evaluate(el=>el.previousElementSibling?.matches('.question-form')),true);
  const beforeExamples=traffic.slice(), filled=[];
  for(let i=0;i<labels.length;i++){
    const button=buttons.nth(i); if(i===0)await button.press('Enter'); else await button.click();
    const value=await input.inputValue(); assert.ok(value.includes(labels[i])&&value.length<=2000);
    assert.equal(await input.evaluate(el=>el===document.activeElement),true);
    assert.equal(await input.evaluate(el=>el.tagName==='TEXTAREA'&&el.scrollHeight<=el.clientHeight+1),true,'full example visible before sending');
    if(i===0 && width===390){
      await page.evaluate(()=>document.fonts.ready); await page.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));
      await page.screenshot({path:path.join(dir,'selected-390.png'),animations:'disabled'});
      await input.evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true,isComposing:true})));
    }
    filled.push(value);
  }
  assert.equal(new Set(filled).size,5); assert.deepEqual(traffic,beforeExamples);
  assert.equal(await quota.isVisible(),true); assert.equal(await qa.getByRole('button',{name:/送信/}).isEnabled(),true);
  await input.fill('自分で書いた下書き'); assert.equal(await buttons.first().isDisabled(),true);
  assert.equal(await input.inputValue(),'自分で書いた下書き'); await input.clear();
  assert.equal(await buttons.first().isEnabled(),true);
  await input.fill(filled[0]);
  assert.equal(await buttons.nth(1).isDisabled(),true,'a manually pasted exact template is still a protected draft');
  assert.equal(await input.inputValue(),filled[0]); await input.clear();
  await buttons.first().click();
  await input.fill(`${filled[0]} 追記`); await input.fill(filled[0]);
  assert.equal(await buttons.nth(1).isDisabled(),true,'editing and manually restoring a template leaves a protected draft');
  assert.equal(await input.inputValue(),filled[0]); await input.clear();
}
const live=qa.locator('.conversation[aria-live=polite]');
assert.notEqual(await live.evaluate(el=>getComputedStyle(el).display),'none','initial transcript live region stays exposed when empty');
const place=async()=>{const limit=await qa.locator('#share-question-limit').boundingBox(), field=await input.boundingBox(); assert.ok(field.y>=limit.y+limit.height&&field.y-limit.y-limit.height<18); assert.equal(await input.getAttribute('aria-describedby'),'share-question-limit');};
await place(); assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
const go=qa.getByRole('link',{name:'レポート本文へ'}); await go.click(); assert.equal(await page.evaluate(()=>document.activeElement.id),'report-content'); assert.equal(new URL(page.url()).hash,'#'+tok);
await page.evaluate(()=>window.scrollTo({top:0,behavior:'instant'})); await page.evaluate(()=>document.fonts.ready); if(width===1084||width===390)await page.screenshot({path:path.join(dir,`top-${width}.png`),animations:'disabled'});
let release; answerGate=new Promise(r=>release=r); await ask(question); await qa.getByRole('button',{name:'回答中…'}).waitFor(); assert.equal(await reset.count(),0); if(process.env.RIS_SKIP_EXAMPLES!=='1')assert.equal(await examples.getByRole('button').first().isDisabled(),true); release();answerGate=null;
await qa.getByRole('table').waitFor(); await page.getByText('今日はあと9回',{exact:true}).waitFor(); await place();
assert.equal(await form.evaluate(el=>!!(el.compareDocumentPosition(document.querySelector('.share-followup .conversation')) & Node.DOCUMENT_POSITION_FOLLOWING)),true);
await page.evaluate(()=>window.scrollTo({top:0,behavior:'instant'})); if(width===1084||width===390)await page.screenshot({path:path.join(dir,`answer-${width}.png`),animations:'disabled'});
await input.fill('残す下書き'); await reset.click(); const confirm=qa.getByRole('button',{name:'リセットする',exact:true}); await confirm.waitFor(); if(width===390){await qa.locator('.share-reset-confirm').scrollIntoViewIfNeeded();await page.screenshot({path:path.join(dir,'reset-390.png'),animations:'disabled'});} assert.equal(await qa.getByRole('table').count(),1); await qa.getByRole('button',{name:'キャンセル',exact:true}).click(); assert.equal(await confirm.count(),0); assert.equal(await qa.getByRole('table').count(),1);
const beforeReset=traffic.slice(); await reset.click(); await confirm.click(); await qa.getByText('このタブのやり取りをリセットしました。',{exact:true}).waitFor(); assert.equal(await qa.locator('.qa-pair').count(),0); assert.equal(await input.inputValue(),'残す下書き'); assert.equal(await qa.getByText('今日はあと9回',{exact:true}).count(),1); assert.equal((await article.count()),1); assert.deepEqual(traffic,beforeReset); assert.equal(await input.evaluate(el=>document.activeElement===el),true);
await qa.getByRole('button',{name:/送信/}).click(); await qa.getByText('重点',{exact:true}).waitFor(); await qa.getByText('今日はあと8回',{exact:true}).waitFor(); assert.equal(await qa.locator('.qa-pair').count(),1); assert.deepEqual(questions.map(q=>[q.action,q.question,Object.keys(q).sort()]),[question,'残す下書き'].map(x=>['question',x,['action','question','requestId']])); assert.ok(questions.every(q=>/^[a-f0-9-]{36}$/.test(q.requestId))); assert.equal(new Set(questions.map(q=>q.requestId)).size,2);
let releaseNext; answerGate=new Promise(r=>releaseNext=r);
if(process.env.RIS_SKIP_EXAMPLES!=='1'){
  await examples.getByRole('button').last().click(); const chosen=await input.inputValue();
  assert.equal(questions.length,2); await qa.getByRole('button',{name:/送信/}).click();
  await qa.getByRole('button',{name:'回答中…'}).waitFor(); assert.equal(questions[2].question,chosen);
}else await ask('送信中の安全性');
await qa.getByRole('button',{name:'回答中…'}).waitFor();assert.equal(await reset.isDisabled(),true); releaseNext();answerGate=null;await qa.getByText('要点だけをお伝えします。',{exact:true}).waitFor();await qa.getByText('今日はあと7回',{exact:true}).waitFor();
failQuestion=true; exhausted=true; await ask('失敗時の下書き'); await qa.getByRole('alert').filter({hasText:'自動では再送しません'}).waitFor(); await qa.getByText('今日はあと0回',{exact:true}).waitFor();
assert.equal(await input.inputValue(),'失敗時の下書き'); assert.equal(await qa.getByRole('button',{name:/送信/}).isDisabled(),true); assert.equal(traffic.filter(x=>x==='question').length,4);
const beforeFinalReset=traffic.slice();
await page.setViewportSize({width,height:220});
await reset.focus(); await reset.press('Enter'); await confirm.waitFor();
await confirm.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
assert.equal(await input.evaluate(el=>el.getBoundingClientRect().bottom<0),true,'test must start with input above viewport');
await confirm.focus(); await page.keyboard.press('Enter');
await qa.getByText('このタブのやり取りをリセットしました。',{exact:true}).waitFor();
await page.waitForFunction(()=>{const el=document.querySelector('.share-followup textarea, .share-followup input'); const r=el.getBoundingClientRect(); return document.activeElement===el && r.top>=0 && r.bottom<=innerHeight;},null,{timeout:2500});
assert.notEqual(await live.evaluate(el=>getComputedStyle(el).display),'none','reset transcript live region stays exposed when empty'); assert.equal(await qa.locator('.qa-pair').count(),0); assert.equal(await input.inputValue(),'失敗時の下書き'); assert.equal(await qa.getByText('今日はあと0回',{exact:true}).count(),1); assert.deepEqual(traffic,beforeFinalReset);
}
readOnly=true; const beforeReadOnly=traffic.length; await page.reload(); await unlock(); await article.waitFor(); assert.equal(await qa.count(),0); assert.equal(await examples.count(),0); assert.deepEqual(traffic.slice(beforeReadOnly),['open','GET']);
assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]); console.log('PASS '+mode+' '+width); await ctx.close();}}finally{await browser.close();}}
main().catch(e=>{console.error(e);process.exitCode=1});
