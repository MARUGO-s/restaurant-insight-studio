const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path');
const {chromium}=require('playwright-core');
const root=path.resolve(process.argv[2]), dir=path.resolve(process.argv[3]);
const mode=process.argv[4]||'after', reportPath='/restaurant-insight-studio/', pageOrigin='https://fixture.example', apiOrigin=mode!=='after'?'https://ycsqfajidusuibqljjwr.supabase.co':'https://sample.supabase.co';
const tok='a'.repeat(64), grant='b'.repeat(64);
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
try{for(const width of [1084,390]){const ctx=await browser.newContext({viewport:{width,height:900},serviceWorkers:'block'});const page=await ctx.newPage(),errors=[],unexpected=[], traffic=[],questions=[];let qnum=0;
page.on('pageerror',e=>errors.push(e.message));
await page.route('**/*',async route=>{const req=route.request(),u=new URL(req.url());
if(u.origin===pageOrigin&&req.method()==='GET'&&u.pathname.startsWith(reportPath)){
const file=path.resolve(root,u.pathname.slice(reportPath.length));if(file.startsWith(root+path.sep)&&fs.existsSync(file)&&fs.statSync(file).isFile()){return route.fulfill({path:file,contentType:({'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8'})[path.extname(file)]})}}
if(u.origin===apiOrigin&&u.pathname==='/functions/v1/restaurant-report-share'){
assert.equal(req.headers()['x-report-share-token'],tok); const method=req.method(), body=method==='POST'?req.postDataJSON():null,action=body?.action||method;traffic.push(action);
if(action!=='open')assert.equal(req.headers()['x-report-view-grant'],grant);
if(action==='open'){assert.deepEqual(body,{action:'open',password:'fixture only'});return route.fulfill({json:{grant}})}
if(action==='GET')return route.fulfill({json:{storeName:'表示サンプル店舗｜統合版',createdAt:'2026-12-01T00:00:00Z',report:JSON.stringify({keyMessage:'質問欄の表示検証用のサンプルです。',keyFindings:[]}),reportSources:[],questionEnabled:true}});
if(action==='quota'){assert.deepEqual(body,{action:'quota'});return route.fulfill({json:{remaining:Math.max(0,10-qnum)}})}
if(action==='question'){questions.push(body);const idx=qnum++;return route.fulfill({json:{answer:[answer,native,plain,inert,overflowTable,dated][idx]}})}
}
if(u.hostname==='fonts.googleapis.com'&&req.method()==='GET')return route.fulfill({body:'@font-face{font-family:Noto Sans JP;src:url(https://fonts.gstatic.com/fixture-noto.ttf) format("truetype");font-weight:100 900;font-display:block}',contentType:'text/css'});
if(u.href==='https://fonts.gstatic.com/fixture-noto.ttf'&&req.method()==='GET')return route.fulfill({path:process.env.RIS_FONT,contentType:'font/ttf'});
unexpected.push(u.origin+u.pathname);return route.abort();});
await page.goto(pageOrigin+reportPath+'report.html#'+tok);
await page.getByLabel('閲覧パスワード').fill('fixture only');await page.getByRole('button',{name:'レポートを開く'}).click();
const ask=async text=>{await page.getByLabel('質問',{exact:true}).fill(text);await page.getByRole('button',{name:/送信/}).click();};
await page.getByText('今日はあと10回',{exact:true}).waitFor();await ask(question);
const qa=page.locator('.share-followup');const first=qa.locator('.answer-bubble').first();await first.getByText(/現在の掲載は未確認/).first().waitFor();await page.getByText('今日はあと9回',{exact:true}).waitFor();
await page.evaluate(()=>document.fonts.ready);
await qa.screenshot({path:path.join(dir,`${mode}-${width}.png`),animations:'disabled'});
if(mode==='before'){assert.equal(await first.getByRole('table').count(),0);assert.ok((await first.innerText()).includes('**閉店時刻**')); await ctx.close();continue;}
const table=first.getByRole('table');assert.equal(await table.getByRole('row').count(),7,'comparison answer becomes a six-row table');
assert.equal(await table.getByRole('columnheader',{name:'掲載内容の違い'}).count(),1);assert.ok((await table.innerText()).includes('資料A、11月30日観測'));assert.ok((await table.locator('strong').allTextContents()).includes('翌2:00'));
assert.equal(await first.getByRole('heading',{name:'ほかに確認が必要な点'}).count(),1);assert.equal(await first.getByRole('listitem').count(),2);assert.equal(await first.locator('.answer-note').count(),1);assert.ok(!(await first.innerText()).includes('**'));
assert.equal(await qa.locator('.answer-bubble').evaluate(e=>e.scrollWidth>e.clientWidth),false);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
await ask('表を確認');await qa.locator('.answer-bubble').nth(1).getByRole('table').waitFor();await page.getByText('今日はあと8回',{exact:true}).waitFor();
await ask('短い回答を確認');const third=qa.locator('.answer-bubble').nth(2);await third.getByText('確認箇所',{exact:true}).waitFor();assert.equal(await third.getByRole('table').count(),0);await page.getByText('今日はあと7回',{exact:true}).waitFor();
await ask('注意点を比較');const fourth=qa.locator('.answer-bubble').nth(3);await fourth.getByText('補足は未確認',{exact:true}).waitFor();assert.equal(await fourth.getByRole('table').count(),0);assert.equal(await fourth.locator('script,img,iframe,a').count(),0);assert.equal(await page.evaluate(()=>typeof window.__changed),'undefined');
await page.getByText('今日はあと6回',{exact:true}).waitFor();
await ask('席数の相違');const fifth=qa.locator('.answer-bubble').nth(4);await fifth.getByText(/26席（推定）/).waitFor();assert.equal(await fifth.getByRole('table').count(),0);assert.ok((await fifth.innerText()).includes('※2026年11月30日以降は未確認'));
await page.getByText('今日はあと5回',{exact:true}).waitFor();
await ask('掲載年は？');const sixth=qa.locator('.answer-bubble').nth(5);await sixth.getByText(/2026/).waitFor();assert.equal(await sixth.getByRole('list').count(),0);assert.ok((await sixth.innerText()).includes('2024.')&&(await sixth.innerText()).includes('2026.'));
assert.deepEqual(questions.map(q=>[q.action,q.question,Object.keys(q).sort()]),[question,'表を確認','短い回答を確認','注意点を比較','席数の相違','掲載年は？'].map(x=>['question',x,['action','question','requestId']]));assert.ok(questions.every(q=>/^[a-f0-9-]{36}$/.test(q.requestId)));assert.equal(new Set(questions.map(q=>q.requestId)).size,6);assert.equal(traffic.filter(x=>x==='open').length,1);
assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]); console.log('PASS shared '+width+': comparison, native table, ordinary paragraphs and notes; inert HTML, unchanged submit contract, no external request');await ctx.close();}}finally{await browser.close();}}
main().catch(e=>{console.error(e);process.exitCode=1});
