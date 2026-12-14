const fs = require('fs');
const path = require('path');
const root=path.resolve(__dirname,'..');
const req=require('module').createRequire(root+'/package.json');
const ts=req('typescript');
const React=req('react');
const { renderToStaticMarkup }=req('react-dom/server');
const source=fs.readFileSync(root+'/src/ReportView.tsx','utf8');
const moduleObject=new (require('module').Module)(root+'/src/ReportView.check.cjs');
moduleObject.filename=root+'/src/ReportView.check.cjs';
moduleObject.paths=require('module').Module._nodeModulePaths(root);
moduleObject._compile(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText,moduleObject.filename);
const {IntegratedReport,TextPanel,SourceLinks,LinkedText}=moduleObject.exports;
const assert=require('assert/strict');
const render=(component,props)=>renderToStaticMarkup(React.createElement(component,props));
// Synthetic defaults make this check reproducible without user data or API calls.
const titles=['調査範囲','現状と強み','掲載監査','コース・メニュー','PR文・写真','口コミ・X','競合比較','反証と確認','実行手順','30日間の計画と観測する指標'];
const fixture={overallAssessment:'表示検証用の総合評価',keyMessage:'根拠と改善手順を確認します。',keyFindings:[{title:'表示差を確認する',severity:'medium',issue:'案内の意味が異なる',evidence:'公開情報の表示例',action:'現場に確認する',sources:['https://example.com/a']}],strengths:['具体的な利用場面'],limitations:['非公開データは未提供'],detailedReport:'詳細の導入',actionPlan:Array.from({length:5},(_,i)=>({priority:i===0?'P0':'P1',action:`検証用の施策${i+1}`,reason:'表示された根拠',timing:'確認後',effort:'小'})),detailSections:titles.map((title,i)=>({title:`${i+1}. ${title}`,body:`内容を省略しない確認用の本文${i+1}。\n\n追加の根拠と反例。`,columns:['項目','内容'],rows:[['確認事項','確認した内容']],sources:['https://example.com/a']}))};
// Only explicit, validated chart data replaces the plain-text fallback list.
const chartSection = {title:'検証用の図',body:'最初の説明。\n\n追加の説明。\n\n・旧表示の行\n・別の行',sources:['https://example.org/source']};
const renderChart = (chart, section={}) => render(IntegratedReport,{text:JSON.stringify({keyFindings:[],detailSections:[{...chartSection,...section,chart}]})});
const rowsOf = values => values.map((value,i) => ({label:`区分${i+1}`,value}));
const distribution = {kind:'distribution',denominator:40,rows:rowsOf([18,0,7,1,3,4,2,2,3])};
const distributionHtml = renderChart(distribution);
const classCount = (html,name) => [...html.matchAll(/class="([^"]+)"/g)].filter(match=>match[1].split(' ').includes(name)).length;
assert.equal(classCount(distributionHtml,'aligned-chart'),1,'valid structured distribution renders a chart');
assert.equal(classCount(distributionHtml,'chart-track'),9);
assert.equal(classCount(distributionHtml,'chart-fill'),9);
for (const expected of ['人数','割合','45.0%','width:90%','width:0%','chart-peak','href="https://example.org/source"']) assert(distributionHtml.includes(expected),expected);
assert.deepEqual([...distributionHtml.matchAll(/class="chart-tick"[^>]*>(\d+)</g)].map(match=>+match[1]),[0,5,10,15,20]);
assert(distributionHtml.indexOf('最初の説明。') < distributionHtml.indexOf('追加の説明。'));
assert(distributionHtml.indexOf('追加の説明。') < distributionHtml.indexOf('aligned-chart'));
assert(distributionHtml.indexOf('aligned-chart') < distributionHtml.indexOf('class="source-list"'));
assert(!distributionHtml.includes('旧表示の行'));
const scoreHtml = renderChart({kind:'scores',rows:[{label:'<b>検証</b>',value:2.5},{label:'別項目',value:5}]});
assert.equal(classCount(scoreHtml,'aligned-chart'),1,'structured scores use a fixed scale');
for (const text of ['2.50点','5.00点','width:50%','&lt;b&gt;検証&lt;/b&gt;']) assert(scoreHtml.includes(text),text);
assert.deepEqual([...scoreHtml.matchAll(/class="chart-tick"[^>]*>(\d+)</g)].map(match=>+match[1]),[0,1,2,3,4,5]);
for (const [kind,unit] of [['topics','件'],['photos','枚']]) {
  const html = renderChart({kind,denominator:20,rows:rowsOf([12,11])}); // Subscribers may select more than one topic.
  assert.equal(classCount(html,'chart-track'),2,kind);
  for (const text of [`12${unit}`,`20${unit}`,'60.0%','55.0%']) assert(html.includes(text),text);
}
assert(renderChart({kind:'scores',rows:[{label:'追加精度',value:3.456}]}).includes('3.456点'),'the numeric column retains source precision beyond two decimal places');
const spendHtml = renderChart({kind:'spend',rows:[{label:'帯A',value:1,secondary:4},{label:'帯B',value:3,secondary:0}]});
assert.equal(classCount(spendHtml,'chart-track'),4,'each spend range plots both series');
assert.equal(classCount(spendHtml,'chart-fill'),4);
assert.equal(classCount(spendHtml,'chart-night'),2);
for (const text of ['昼 1','夜 4','昼 3','夜 0','width:25%','width:100%','width:75%','width:0%']) assert(spendHtml.includes(text),text);
const fractionalSpend = renderChart({kind:'spend',rows:[{label:'帯C',value:12.5,secondary:7.5}]});
assert.equal(classCount(fractionalSpend,'chart-track'),2,'spend series preserve finite decimal values');
assert(fractionalSpend.includes('昼 12.5') && fractionalSpend.includes('夜 7.5'));
const plainSectionHtml = renderChart(undefined);
assert(plainSectionHtml.includes('<li>旧表示の行</li>') && plainSectionHtml.includes('<li>別の行</li>'));
for (const invalid of [null,[],{kind:'unknown',rows:rowsOf([1])},{kind:'scores',rows:[]},
  {...distribution,rows:distribution.rows.slice(1)},{...distribution,denominator:41},{...distribution,denominator:0},
  {...distribution,denominator:undefined},{kind:'photos',denominator:2,rows:rowsOf([3])},{kind:'topics',rows:rowsOf([1])},
  {kind:'topics',denominator:2,rows:rowsOf([0.5])},{kind:'scores',rows:rowsOf([5.01])},{kind:'scores',rows:rowsOf([-1])},
  {kind:'scores',rows:rowsOf(['1; color:red'])},{kind:'spend',rows:[{label:'A',value:1}]},
  {kind:'spend',rows:[{label:'A',value:1,secondary:-1}]},{kind:'scores',rows:[{label:' ',value:1}]},
  {kind:'scores',rows:[{label:'x'.repeat(121),value:1}]},{kind:'scores',rows:[{label:'a\u0000b',value:1}]},
  {kind:'topics',denominator:Number.MAX_SAFE_INTEGER+1,rows:rowsOf([1])}]) {
  assert.equal(renderChart(invalid),plainSectionHtml,'invalid chart leaves the entire original section untouched');
}
const prose = {title:'聞き取りの記録',body:'見解その一。\n\n見解その二。'};
const narrativeHtml = renderChart(undefined,prose);
assert.equal(classCount(narrativeHtml,'aligned-chart'),0);
assert(narrativeHtml.includes('<p>見解その一。</p><p>見解その二。</p>'));
const withFootnote = renderChart(distribution,{body:'・説明用リスト\n\n図の前置き。\n\n・置き換える行\n・置き換える別の行\n\n[注記](https://example.org/note)'});
assert(withFootnote.includes('説明用リスト') && !withFootnote.includes('置き換える行'));
assert(withFootnote.indexOf('図の前置き。') < withFootnote.indexOf('aligned-chart') && withFootnote.indexOf('aligned-chart') < withFootnote.indexOf('href="https://example.org/note"'));
const baselinePath=process.argv.find((arg,index)=>index>1&&!arg.startsWith('--')&&process.argv[index-1]!=='--html-dir');
const baseline=baselinePath?JSON.parse(fs.readFileSync(baselinePath,'utf8')):{report:JSON.stringify(fixture)};
const report=JSON.parse(baseline.report);
const actual=render(IntegratedReport,{text:baseline.report});
assert.equal((actual.match(/class="report-document-section"/g)||[]).length,report.detailSections.length+(report.detailedReport?1:0));
for(const section of report.detailSections) assert(actual.includes(section.title.replace(/^\d{1,2}[.．、]\s*/,'')));
assert.equal((actual.match(/class="finding-card /g)||[]).length,report.keyFindings.length);
assert.equal((actual.match(/class="action-detail"/g)||[]).length,report.actionPlan.length);
const actualStoreActions=report.actionPlan.filter(action=>action.scope===undefined||action.scope==='store');
assert.equal(actual.includes('まず取り組む3項目'),actualStoreActions.length>=3);
assert.equal(actual.includes('すべての施策と実行手順を見る'),actualStoreActions.length>3);
const hasReviewedInventory=report.originalProductInventory!==undefined||(report.productInventory||[]).some(p=>p.reviewStatus!==undefined);
const inventoryRows=hasReviewedInventory
  ? (actual.match(/<caption>照合後の商品情報<\/caption>[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/)?.[1]||'')
  : (actual.match(/class="product-inventory">[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/)?.[1]||'');
const displayedProducts=(report.productInventory||[]).filter(p=>!hasReviewedInventory||['confirmed','corrected'].includes(p.reviewStatus));
assert.equal((inventoryRows.match(/<tr>/g)||[]).length,displayedProducts.length,'Every adopted product must render in the correct inventory table');
for(const product of displayedProducts) {
  assert(inventoryRows.includes(render(LinkedText,{text:product.name,noLinks:true})),product.id);
}
// Prioritize the overview without changing original detail IDs or equal-priority order.
const mixedPriorityReport={...fixture,actionPlan:['P2','P1','P0','P1','P0'].map((priority,i)=>({priority,action:`優先順位テスト${i}`}))};
const mixedPriorityHtml=render(IntegratedReport,{text:JSON.stringify(mixedPriorityReport)});
const overview=mixedPriorityHtml.match(/class="report-priorities">[\s\S]*?<ol>([\s\S]*?)<\/ol>/)[1];
assert.deepEqual([...overview.matchAll(/href="#report-action-(\d+)"/g)].map(match=>Number(match[1])),[2,4,1]);
assert.deepEqual([...mixedPriorityHtml.matchAll(/<article id="report-action-(\d+)"/g)].map(match=>Number(match[1])),[0,1,2,3,4]);
for (const index of [2,4,1]) assert(overview.includes(`href="#report-action-${index}"><b>優先順位テスト${index}</b>`));
const table=render(TextPanel,{text:'比較の前提です。\n| 項目 | 内容 |\n| --- | --- |\n| 席 | A\\|B |\n\n1. 手順一\n・注意点\n2. 手順二'});
assert(table.includes('<table'));
assert(table.includes('A|B'));
assert.equal((table.match(/<ol/g)||[]).length,2);
assert(table.includes('<ol start="2">'));
assert(table.includes('<ul>'));
const unsafe=render(TextPanel,{text:'<script>alert(1)</script> [unsafe](javascript:alert(1))'});
assert(!unsafe.includes('<script>'));
assert(!unsafe.includes('href="javascript:'));
// Japanese prose directly following a URL must remain visible and outside href.
for (const separator of ['／','。','、','「','」','『','』','（']) {
  const html=render(TextPanel,{text:`https://example.com/menu${separator}条件は現場確認`});
  assert(html.includes('href="https://example.com/menu"'),separator);
  assert(html.includes(`</a>${separator}条件は現場確認`),separator);
}
const datedCitation=render(TextPanel,{text:'https://example.com/menu（2026年10月31日確認）'});
assert(datedCitation.includes('href="https://example.com/menu"'));
assert(datedCitation.includes('</a>（2026年10月31日確認）'));
const markdownCitation=render(TextPanel,{text:'[掲載ページ](https://example.com/menu)／利用条件は未確認'});
assert(markdownCitation.includes('>掲載ページ ↗</a>／利用条件は未確認'));
const japanesePath=render(TextPanel,{text:'https://example.com/メニュー?人数=2／確認後に掲載'});
assert(japanesePath.includes('href="https://example.com/メニュー?人数=2"'));
assert(japanesePath.includes('</a>／確認後に掲載'));

const sourceLinks=render(SourceLinks,{sources:['https://example.com/a','https://example.com/b','https://example.com/a','javascript:alert(1)']});
assert.equal((sourceLinks.match(/<a /g)||[]).length,2);
assert(sourceLinks.includes('/a</small>')&&sourceLinks.includes('/b</small>'));
const modern={...report,qualityGate:{version:2},productInventory:[{id:'C1',name:'表示検証用コース',price:'8,500円',conditions:'2名以上・事前予約',source:'https://example.com/menu',site:'公式サイト'}],keyFindings:[{id:'F1',title:'表示検証用課題',severity:'high',confidence:'inferred',issue:'現状',impact:'顧客への影響',evidence:'根拠',counterpoint:'別の解釈',verification:'実行前確認',action:'変更案',sources:['https://example.com/a']}],actionPlan:[{priority:'P1',action:'表示検証用施策',findingIds:['F1'],owner:'掲載担当',steps:['確認','修正'],deliverable:'更新済みページ',metric:'比較指標',baseline:'未提供',target:'確認して設定',verification:'店長確認'}],researchCoverage:[{targetId:'google',site:'Google マップ',status:'unavailable',scope:'情報を取得できず',limitation:'店舗の問題とは判定しない',sources:[]}]};
const modernHtml=render(IntegratedReport,{text:JSON.stringify(modern)});
for(const expected of ['改善仮説','顧客への影響','別の解釈','実行前確認','掲載担当','更新済みページ','比較指標','未提供','確認して設定','Google マップ','確認できず']) assert(modernHtml.includes(expected),expected);
assert(modernHtml.includes('href="#report-finding-0"'));
assert(modernHtml.includes('8,500円'));
assert(modernHtml.includes('専門調査の商品記録（未照合を含む）'));
assert(modernHtml.includes('現行価格・提供可否を保証するものではありません'));
assert(modernHtml.includes('2名以上・事前予約'));
assert(!modernHtml.includes('次の解析から適用されます'));
// Reviewed inventory must never promote raw media attribution or unresolved products.
const reviewed={...modern,productInventory:[
  {...modern.productInventory[0],name:'訂正後コース',site:'予約媒体A',reviewStatus:'corrected',reviewReason:'原記録の媒体名を訂正'},
  {...modern.productInventory[0],id:'C2',name:'照合済みコース',reviewStatus:'confirmed',reviewReason:'掲載条件と一致'},
  {...modern.productInventory[0],id:'C3',name:'未確認コース',reviewStatus:'unverified',reviewReason:'提供条件を確認できず'},
  {...modern.productInventory[0],id:'C4',name:'棄却コース',reviewStatus:'rejected',reviewReason:'対象店舗の商品ではない'},
  {...modern.productInventory[0],id:'C5',name:'状態欠落コース'},
  {...modern.productInventory[0],id:'C6',name:'未知状態コース',reviewStatus:'future'}
],originalProductInventory:[{...modern.productInventory[0],name:'原記録だけのコース',site:'誤分類された媒体'}]};
const reviewedHtml=render(IntegratedReport,{text:JSON.stringify(reviewed)});
assert(reviewedHtml.includes('照合後の商品情報'),'reviewed inventory has an explicit reviewed heading');
const reviewedTable=reviewedHtml.match(/<table[^>]*><caption>照合後の商品情報<\/caption>[\s\S]*?<\/table>/)?.[0] || '';
assert(reviewedTable.includes('訂正後コース')&&reviewedTable.includes('予約媒体A'));
assert(reviewedTable.includes('照合済みコース'));
assert.equal((reviewedTable.match(/<th scope="col"/g)||[]).length,5,'reviewed inventory must fit the existing five-column product layout');
for(const name of ['未確認コース','棄却コース','状態欠落コース','未知状態コース','原記録だけのコース','誤分類された媒体']) assert(!reviewedTable.includes(name),name);
for(const reason of ['原記録の媒体名を訂正','掲載条件と一致','提供条件を確認できず','対象店舗の商品ではない']) assert(reviewedHtml.includes(reason),reason);
assert(reviewedHtml.includes('未確認・採用しなかった商品情報'));
const originalDetails=reviewedHtml.match(/<details class="sources-block"><summary>専門調査の商品原記録[\s\S]*?<\/details>/)?.[0] || '';
assert(originalDetails.includes('原記録だけのコース')&&originalDetails.includes('誤分類された媒体'),'raw inventory remains in a separate collapsed disclosure');
assert(!reviewedHtml.replace(originalDetails,'').includes('誤分類された媒体'));
// A saved report can refer to product IDs before the inventory is on screen.
const breadCourse='【11月】Bコース6品 自家製パン付き';
const pairingCourse='【11月】Bコース6品 ワインペアリング6杯付き';
const productReferences={...reviewed,keyMessage:'まず**M2**の表示を確認する。',actionPlan:[{
  ...modern.actionPlan[0],action:'M2とM4を照合する',deliverable:'M2・M４の承認原稿、公開画面、翌月用ひな型',
  reason:`[M4の掲載](https://example.com/courses/M4)／M2（${breadCourse}）を確認する。参照番号はM20とAM2。`,
}],productInventory:[
  {...reviewed.productInventory[0],id:'M2',name:breadCourse},
  {...reviewed.productInventory[1],id:'M4',name:pairingCourse},
],originalProductInventory:[{...reviewed.productInventory[0],id:'M2',name:'訂正前の名称'}]};
const referencesHtml=render(IntegratedReport,{text:JSON.stringify(productReferences)});
const inventoryStart=referencesHtml.indexOf('<caption>照合後の商品情報</caption>');
assert(inventoryStart>0);
const precedingContent=referencesHtml.slice(0,inventoryStart);
assert(precedingContent.includes(`<strong>M2（${breadCourse}）</strong>`));
assert(precedingContent.includes(`<b>M2（${breadCourse}）とM4（${pairingCourse}）を照合する</b>`));
assert(precedingContent.includes(`<p>M2（${breadCourse}）・M４（${pairingCourse}）の承認原稿、公開画面、翌月用ひな型</p>`));
assert(precedingContent.includes(`href="https://example.com/courses/M4"`));
assert(precedingContent.includes(`>M4（${pairingCourse}）の掲載 ↗</a>／M2（${breadCourse}）を確認する。参照番号はM20とAM2。`));
assert(!precedingContent.includes('訂正前の名称'));
assert(referencesHtml.slice(inventoryStart).includes(`M2 · ${breadCourse}</td>`));
// Research gaps and store verification are not store improvement priorities.
const scopes=['research','verification','store','future','store','store','store'];
const scoped={...reviewed,keyFindings:scopes.map((scope,i)=>({...modern.keyFindings[0],id:`SF${i}`,title:`区分課題${i}`,scope})),actionPlan:scopes.map((scope,i)=>({...modern.actionPlan[0],action:`区分施策${i}`,scope,priority:i<2?'P0':'P1',findingIds:[`SF${i}`]}))};
const scopedHtml=render(IntegratedReport,{text:JSON.stringify(scoped)});
const scopedOverview=scopedHtml.match(/class="report-priorities">[\s\S]*?<ol>([\s\S]*?)<\/ol>/)?.[1] || '';
assert.deepEqual([...scopedOverview.matchAll(/href="#report-action-(\d+)"/g)].map(match=>Number(match[1])),[2,4,5],'top three contains store actions only');
for(const text of ['調査側の追加確認','店舗への確認事項','未分類の確認事項']) assert(scopedHtml.includes(text),text);
for(const [i,scope] of scopes.entries()) {
  const group=scope==='future'?'unclassified':scope;
  for(const kind of ['finding','action']) {
    const start=scopedHtml.indexOf(`id="report-${kind}s-${group}"`);
    const item=scopedHtml.indexOf(`id="report-${kind}-${i}"`);
    const next=scopedHtml.indexOf(`id="report-${kind}s-`,start+1);
    assert(start>=0&&item>start&&(next<0||item<next),`${kind} ${i} in ${group}`);
    assert.equal((scopedHtml.match(new RegExp(`id="report-${kind}-${i}"`,'g'))||[]).length,1);
  }
  assert(scopedHtml.includes(`href="#report-finding-${i}"`),`related finding ${i}`);
}
const noStore={...scoped,keyFindings:scoped.keyFindings.filter(item=>item.scope!=='store'),actionPlan:scoped.actionPlan.filter(item=>item.scope!=='store')};
assert(!render(IntegratedReport,{text:JSON.stringify(noStore)}).includes('class="report-priorities"'),'no empty store top-three block');
for(const scope of ['',null,42]) assert(!render(IntegratedReport,{text:JSON.stringify({...fixture,actionPlan:[{action:'未知の区分',scope}]})}).includes('class="report-priorities"'),'unknown scopes never promoted');
// Render the actual agents-tab JSX from App, without mounting auth or any API client.
const appSource=fs.readFileSync(root+'/src/App.tsx','utf8');
const appAst=ts.createSourceFile('App.tsx',appSource,ts.ScriptTarget.ES2022,true,ts.ScriptKind.TSX);
let agentsBranch;
let stageDeclaration;
let titleDeclaration;
let dateDeclaration;
let directPageDeclaration;
const visit=node=>{
  if(ts.isBinaryExpression(node)&&node.operatorToken.kind===ts.SyntaxKind.AmpersandAmpersandToken&&/^tab\s*===\s*"agents"$/.test(node.left.getText(appAst))) agentsBranch=node.right.getText(appAst);
  if(ts.isVariableDeclaration(node)&&node.name.getText(appAst)==='RUN_STAGES') stageDeclaration=`const ${node.getText(appAst)};`;
  if(ts.isFunctionDeclaration(node)&&node.name?.text==='agentTitle') titleDeclaration=node.getText(appAst);
  if(ts.isFunctionDeclaration(node)&&node.name?.text==='dateLabel') dateDeclaration=node.getText(appAst);
  if(ts.isFunctionDeclaration(node)&&node.name?.text==='DirectPageStatus') directPageDeclaration=node.getText(appAst);
  ts.forEachChild(node,visit);
};
visit(appAst);
assert(agentsBranch&&stageDeclaration&&titleDeclaration&&dateDeclaration&&directPageDeclaration,'actual agents-tab branch is present');
const agentModule=new (require('module').Module)(root+'/src/AgentsTab.check.cjs');
agentModule.filename=root+'/src/AgentsTab.check.cjs';
agentModule.paths=moduleObject.paths;
agentModule.require=id=>id==='./ReportView'?moduleObject.exports:req(id);
const reportViewImport=appAst.statements.find(node=>ts.isImportDeclaration(node)&&node.moduleSpecifier.text==='./ReportView').getText(appAst);
agentModule._compile(ts.transpileModule(`${reportViewImport}\n${stageDeclaration}\n${titleDeclaration}\n${dateDeclaration}\n${directPageDeclaration}\nexport function AgentsTab({selected}: any) { return ${agentsBranch}; }`,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText,agentModule.filename);
const claimReviews=['supported','conditional','unverified','rejected','future'].map((decision,i)=>({agentId:'gourmet',claim:`検証対象の主張${i}`,decision,reason:`統合判断の理由${i}`,sources:[`https://example.com/review/${i}`,'javascript:alert(1)']}));
claimReviews.push({agentId:'market',claim:'別担当だけの主張',decision:'rejected',reason:'別担当だけの理由',sources:[]});
const reviewedClaims={...scoped,claimReviews};
const syntheticAgent={id:'gourmet',provider:'Synthetic provider',status:'done',text:'原文を省略せず残す。\n\n原文の後半も残す。',sources:['https://example.com/raw']};
const renderAgents=report=>render(agentModule.exports.AgentsTab,{selected:{report:JSON.stringify(report),agents:[syntheticAgent]}});
const suspect='https://bad.example/guessed', legit='https://example.com/returned';
const strictAgent=render(agentModule.exports.AgentsTab,{selected:{report:JSON.stringify(reviewedClaims),agents:[{...syntheticAgent,text:`調査 ${suspect} と ${legit}。`,sources:[suspect,legit],toolSources:[legit]}]}});
assert(!strictAgent.includes(suspect)&&strictAgent.includes('出典未確認')&&strictAgent.includes(`href="${legit}"`),'generated note links are not published as sources');
// Check the actual inline destinations separately from the agent's source list.
const hrefs=html=>[...html.matchAll(/<a\b[^>]*\shref="([^"]*)"/g)].map(match=>match[1]);
const exactUrl='https://example.test/path?value=a!';
const boundaryAgent={...syntheticAgent,toolSources:[exactUrl,legit],text:[
  `調査 ${exactUrl}。 [掲載ページ](${exactUrl})`,
  `・\`${legit}\` と ${legit}【補足】`,
  '|項目|内容|','|---|---|',`|参照|${legit}〈注〉|`,
  // Removing an empty citation after masking must not create a new destination.
  `\n${legit}[]()/other と ${suspect}。`,
].join('\n')};
const boundaryHtml=render(agentModule.exports.AgentsTab,{selected:{report:JSON.stringify(fixture),agents:[boundaryAgent]}});
const originalProse=boundaryHtml.match(/<div class="report-prose">([\s\S]*?)<\/section>/)?.[1] || '';
assert.deepEqual(hrefs(originalProse),[exactUrl,exactUrl,legit,legit,legit],'only complete recorded URLs in paragraphs, lists and tables');
assert(originalProse.includes(`title="${exactUrl}"`) && originalProse.includes('>掲載ページ ↗</a>'));
for(const suffix of ['`','【補足】','〈注〉']) assert(originalProse.includes(`</a>${suffix}`),suffix);
assert(!boundaryHtml.includes(suspect)&&originalProse.includes('〔出典未確認〕'));
const reviewLinks=render(agentModule.exports.AgentsTab,{selected:{
  report:JSON.stringify({keyFindings:[],claimReviews:[{...claimReviews[0],claim:`主張 ${suspect} と ${legit}。`,
    reason:`理由 [参考](${exactUrl}) と [記録なし](${suspect})`,sources:[exactUrl]}]}),
  agents:[{...syntheticAgent,text:`原文 ${exactUrl}`,toolSources:[legit]}],
}});
assert.deepEqual(hrefs(reviewLinks),[legit,exactUrl,exactUrl,legit],'review citations may use their own records but must not authorize raw research links');
assert(reviewLinks.includes('記録なし〔出典未確認〕'),'keep the label of an unrecorded Markdown link');
const notAccepted=render(IntegratedReport,{text:JSON.stringify({...reviewed,productInventory:[{...reviewed.productInventory[0],source:suspect,reviewStatus:'unverified'}],originalProductInventory:[{...reviewed.productInventory[0],source:suspect}]})});
assert(!notAccepted.includes(suspect),'unchecked inventory links stay out of display');
const embeddedProduct={id:'M3',name:`未確認商品 [商品ページ](${suspect}/name)`,price:`500円 ${suspect}/price`,
  conditions:`要予約 ${suspect}/terms`,site:`掲載媒体 ${suspect}/site`,source:suspect,reviewReason:`理由 [確認先](${suspect}/reason)`};
const inventoryWithUrls=render(IntegratedReport,{text:JSON.stringify({keyFindings:[],productInventory:[
  {...reviewed.productInventory[0],source:exactUrl},
  ...['unverified','rejected','future',undefined].map(reviewStatus=>({...embeddedProduct,reviewStatus})),
],originalProductInventory:[embeddedProduct,{...embeddedProduct,source:exactUrl}]})});
const productTables=[...inventoryWithUrls.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/g)].map(match=>match[0]);
assert.equal(productTables.length,3);
assert.deepEqual(hrefs(productTables[1]),[],'no unresolved product field creates a link');
assert.deepEqual(hrefs(productTables[0]),[exactUrl],'adopted source retains its full query');
assert.deepEqual(hrefs(productTables[2]),[exactUrl],'original rows link only to the adopted source, not embedded URLs');
for(const table of productTables.slice(1)) {
  for(const label of ['未確認商品','商品ページ','500円','要予約','掲載媒体','出典未確認']) assert(table.includes(label),label);
}
assert(productTables[1].includes('理由')&&productTables[1].includes('確認先'));
// The gourmet note can compare products by number without copying their complete table.
const referenceSummary='商品番号から価格・提供条件・照合結果を確認';
const numberedNote='M2とM3は利用条件が異なる。';
const numberedReport={keyFindings:[],productInventory:[
  {...productReferences.productInventory[0],source:exactUrl},
  {...embeddedProduct,reviewStatus:'unverified'},
  productReferences.productInventory[1],
],originalProductInventory:[
  {...productReferences.originalProductInventory[0],source:suspect},
  embeddedProduct,productReferences.productInventory[1],
]};
const renderNumbered=(text,doc=numberedReport,id='gourmet')=>render(agentModule.exports.AgentsTab,{selected:{
  report:JSON.stringify(doc),agents:[{...syntheticAgent,id,text}],
}});
const numberedHtml=renderNumbered(numberedNote);
const summaryIndex=numberedHtml.indexOf('<details class="sources-block"><summary>'+referenceSummary+'</summary>');
const noteIndex=numberedHtml.indexOf('<section><h4>原調査の全文');
assert(summaryIndex>=0 && noteIndex>summaryIndex,'the table starts collapsed before the original note');
const lookupHtml=numberedHtml.slice(summaryIndex,noteIndex);
for(const label of ['M2 · '+breadCourse,'訂正して採用','8,500円','2名以上・事前予約','M3 · 未確認商品',
  'M4 · '+pairingCourse,'専門調査の商品原記録（未検証・訂正前）','訂正前の名称','出典未確認']) {
  assert(lookupHtml.includes(label),label);
}
assert(lookupHtml.includes('href="'+exactUrl+'"')&&!numberedHtml.includes(suspect),'no unverified links or embedded URLs in the lookup');
assert(numberedHtml.slice(noteIndex).includes('<p>'+numberedNote+'</p>'),'the original note keeps the exact product IDs');
assert(renderNumbered('Ｍ２の予約条件').includes(referenceSummary));
for(const html of [
  renderNumbered('商品番号なし'),renderNumbered('AM2とM20、https://example.test/M2'),
  renderNumbered(numberedNote,numberedReport,'market'),renderNumbered(numberedNote,numberedReport,'social'),
  renderNumbered(numberedNote,{...numberedReport,originalProductInventory:undefined}),
  renderNumbered(numberedNote,{...numberedReport,originalProductInventory:[]}),
  renderNumbered(numberedNote,{...numberedReport,productInventory:[]}),referencesHtml,
]) assert(!html.includes(referenceSummary),'the lookup needs a matching gourmet note and both inventories');
const agentsHtml=renderAgents(reviewedClaims);
assert(agentsHtml.includes('専門AIの原調査（未検証の主張を含む）'),'agent originals must be labeled unverified');
assert(agentsHtml.includes('API応答取得≠全主張検証'));
for(const label of ['統合時に採用','条件付きで採用','未確認','採用せず','原資料との意味の一致を保証するものではありません']) assert(agentsHtml.includes(label),label);
for(const [i] of claimReviews.slice(0,5).entries()) {
  assert(agentsHtml.includes(`検証対象の主張${i}`)&&agentsHtml.includes(`統合判断の理由${i}`));
  assert(agentsHtml.includes(`href="https://example.com/review/${i}"`));
  assert(agentsHtml.indexOf(`統合判断の理由${i}`)<agentsHtml.indexOf('原文を省略せず残す。'),'reviews precede original');
}
assert(!agentsHtml.includes('別担当だけの主張')&&!agentsHtml.includes('別担当だけの理由'));
assert(!agentsHtml.includes('href="javascript:'));
assert(agentsHtml.includes('原文の後半も残す。'));
const legacyAgentHtml=renderAgents(fixture);
assert(!legacyAgentHtml.includes('指定ページの本文取得状況'));
assert(legacyAgentHtml.includes('API応答取得≠全主張検証'));
assert(legacyAgentHtml.includes('この担当の主張別の採否記録はありません'));
assert(!legacyAgentHtml.includes('採用せず'),'no inferred rejection for old reports');
assert(renderAgents({...fixture,claimReviews:[]}).includes('この担当の主張別の採否記録はありません'));
const errorAgentHtml=render(agentModule.exports.AgentsTab,{selected:{report:JSON.stringify(reviewedClaims),agents:[{...syntheticAgent,status:'partial',error:'取得時の制約'}]}});
assert(errorAgentHtml.includes('取得時の制約')&&errorAgentHtml.includes('原文の後半も残す。'),'partial/error does not discard original text');
const directPageHtml=render(agentModule.exports.AgentsTab,{selected:{report:JSON.stringify(reviewedClaims),agents:[{...syntheticAgent,directPages:[
  {kind:'official',url:'https://example.com/official',status:'retrieved',retrievedAt:'2026-11-20T00:00:00.000Z'},
  {kind:'tabelog-store',url:'https://example.com/store',status:'unavailable',reason:'ページがHTTP 403を返しました'},
  {kind:'tabelog-courses',url:'https://example.com/courses',status:'retrieved',method:'browser',truncated:true},
]}]}});
for(const label of ['指定ページの本文取得状況','本文を取得できず、検索で補足','ページがHTTP 403を返しました','本文を一部取得（ブラウザー）']) assert(directPageHtml.includes(label),label);
assert(directPageHtml.includes('href="https://example.com/official"')&&/datetime="2026-11-20T00:00:00\.000Z"/i.test(directPageHtml));
const newFormat=typeof report.qualityGate?.version === 'number' && report.qualityGate.version >= 2;
assert.equal(actual.includes('次の解析から適用されます'),!newFormat);
assert(render(IntegratedReport,{text:JSON.stringify(fixture)}).includes('次の解析から適用されます'));
assert(render(IntegratedReport,{text:'【結論】\n旧形式の本文'}).includes('旧形式の本文'));
// Guard empty/fallback inventory placements and original-record preservation.
for(const detailSections of [[],[{title:'参考情報',body:'商品章がない表示例'}]]) {
  const html=render(IntegratedReport,{text:JSON.stringify({...reviewed,detailSections,detailedReport:''})});
  assert.equal((html.match(/<caption>照合後の商品情報<\/caption>/g)||[]).length,1);
  assert(html.includes('原記録だけのコース'));
}
const rawOnlyHtml=render(IntegratedReport,{text:JSON.stringify({...reviewed,productInventory:[]})});
assert(rawOnlyHtml.includes('照合して採用できた商品情報はありません。'));
assert(rawOnlyHtml.includes('原記録だけのコース'));
assert.equal((reviewedTable.match(/<tr>/g)||[]).length-1,2,'adopted inventory row count');
assert.equal((originalDetails.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0].match(/<tr>/g)||[]).length,reviewed.originalProductInventory.length,'all original rows retained');
for(const html of [actual,modernHtml,reviewedHtml,scopedHtml]) {
  const ids=[...html.matchAll(/\sid="([^"]+)"/g)].map(match=>match[1]);
  assert.equal(new Set(ids).size,ids.length,'anchors are unique');
  for(const [,id] of html.matchAll(/href="#([^"]+)"/g)) assert(ids.includes(id),`anchor ${id} resolves`);
}
// The outside viewer renders the integrated document away from the signed-in app.
const sharedModule=new (require('module').Module)(root+'/src/SharedReportView.check.cjs');
sharedModule.filename=root+'/src/SharedReportView.check.cjs';
sharedModule.paths=moduleObject.paths;
const answerModule=new (require('module').Module)(root+'/src/SharedAnswer.check.cjs');
answerModule.filename=root+'/src/SharedAnswer.check.cjs';
answerModule.paths=moduleObject.paths;
answerModule._compile(ts.transpileModule(fs.readFileSync(root+'/src/SharedAnswer.tsx','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,answerModule.filename);
const {SharedAnswer}=answerModule.exports;
const answerComparison=render(SharedAnswer,{question:'掲載の相違を教えて',text:'- **閉店**：**翌2:00**。（11月30日観測）\n- **価格**：サイトにて**5,500円〜**が掲載。\n\n### 確認が必要\n- 月曜は不明。\n\n※ 現在は未確認。'});
assert(answerComparison.includes('<table>')&&answerComparison.includes('掲載内容の違い')&&answerComparison.includes('11月30日観測'));
assert(answerComparison.includes('>5,500円〜</strong>')&&!answerComparison.includes('**'));
assert(answerComparison.includes('class="answer-note"')&&answerComparison.includes('<h3>確認が必要</h3>'));
const answerOrdinary=render(SharedAnswer,{question:'理由を教えて',text:'- **時間**：確認しました。\n- **価格**：未確認です。'});
assert(!answerOrdinary.includes('<table>')&&answerOrdinary.includes('<ul>'));
const answerUnsafe=render(SharedAnswer,{question:'差異は？',text:'[出典](https://example.invalid/item)\n\n![掲載写真](https://example.invalid/pixel)\n\n<script>sample</script>'});
assert(!/<(?:a\s|img\b|script\b)/.test(answerUnsafe) && answerUnsafe.includes('出典') && answerUnsafe.includes('掲載写真'));
const overflowTable=render(SharedAnswer,{question:'比較して',text:'| 項目 | 内容 |\n|---|---|\n| 席数 | 26席（推定） | ※2026年11月30日以降は未確認 |\n\n※ 掲載と実営業は別です。'});
assert(overflowTable.includes('26席（推定）')&&overflowTable.includes('※2026年11月30日以降は未確認'),'extra GFM cell must retain its literal qualification');
const literalYears=render(SharedAnswer,{question:'過去を教えて',text:'2024. 初回掲載を確認。\n2026. 店舗公式で差分を確認。'});
assert(literalYears.includes('2024.')&&literalYears.includes('2026.')&&!literalYears.includes('<ol'),'literal years must not be renumbered');
const legitimateNumbering=render(SharedAnswer,{question:'手順は？',text:'1. 公式サイト\n2. 予約サイト'});
assert(legitimateNumbering.includes('<ol>')&&legitimateNumbering.includes('予約サイト'));
sharedModule.require=id=>id==='./ReportView'?moduleObject.exports:id==='./SharedAnswer'?answerModule.exports:req(id);
sharedModule._compile(ts.transpileModule(fs.readFileSync(root+'/src/SharedReportView.tsx','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText,sharedModule.filename);
const {SharedReportDocument,SharedReportPage,shareTokenFromFragment}=sharedModule.exports;
const shareToken='a'.repeat(64);
assert.equal(shareTokenFromFragment(`#${shareToken}`),shareToken);
for(const fragment of ['', '#report-details', `#${shareToken}/extra`, `#${shareToken.toUpperCase()}`]) assert.equal(shareTokenFromFragment(fragment),null);
const { originalProductInventory, claimReviews: internalClaims, ...sharedFixture }=productReferences;
const sharedHtml=render(SharedReportDocument,{data:{storeName:'閲覧用ビストロ <script>',createdAt:'2026-11-20T05:00:00Z',report:JSON.stringify(sharedFixture),reportSources:['https://example.com/courses/M4']}});
assert(sharedHtml.includes('閲覧用ビストロ &lt;script&gt;')&&sharedHtml.includes('2026年11月20日 14:00'));
assert(sharedHtml.includes(`<p>M2（${breadCourse}）・M４（${pairingCourse}）の承認原稿`));
assert(sharedHtml.includes('href="https://example.com/courses/M4"')&&sharedHtml.includes('href="#report-details"'));
for(const label of ['ログイン','API料金','ゴミ箱','専門AIの原調査','訂正前の名称',referenceSummary]) assert(!sharedHtml.includes(label),label);
// Both readers see this specific source limitation immediately after the summary.
const sourceNotice='補足出典の確認範囲：補足ページ1件は照合できませんでした。';
const limited={...sharedFixture,limitations:[sourceNotice,'日別の予約数は未提供。'],
  keyMessage:'**M3**とＭ５を確認する。M2とM4は掲載済み。',productInventory:[
    ...sharedFixture.productInventory,
    {...reviewed.productInventory[2],id:'M3'}, {...reviewed.productInventory[3],id:'M5'},
  ]};
const limitedShare=render(SharedReportDocument,{data:{storeName:'検証店',createdAt:'2026-11-20T05:00:00Z',
  report:JSON.stringify(limited),reportSources:[]}});
for(const html of [render(IntegratedReport,{text:JSON.stringify({...limited,originalProductInventory})}),limitedShare]) {
  const intro=html.slice(html.indexOf('class="report-summary"'),html.indexOf('class="report-reading-nav"'));
  assert(intro.includes('<strong>M3（未確認）</strong>とＭ５（不採用）を確認する。'));
  assert(intro.includes(`M2（${breadCourse}）とM4（${pairingCourse}）は掲載済み。`));
  assert(!intro.includes('未確認コース')&&!intro.includes('棄却コース'));
  assert(intro.includes('<h3>補足出典の確認範囲</h3>')&&intro.includes('補足ページ1件は照合できませんでした。'));
  assert(!intro.includes('日別の予約数は未提供。'));
  assert(html.slice(html.indexOf('判断前に押さえる制約')).includes(sourceNotice),'keep the full limitations list');
  assert(html.includes('M3 · 未確認コース')&&html.includes('M5 · 棄却コース'),'retain product names in the separate inventory');
}
const legacyProducts=render(IntegratedReport,{text:JSON.stringify({keyFindings:[],keyMessage:'M3を確認。',
  productInventory:[{...modern.productInventory[0],id:'M3'}],limitations:['予約実績は未提供。']})});
assert(legacyProducts.includes('M3（表示検証用コース）を確認。'));
assert(!legacyProducts.slice(0,legacyProducts.indexOf('class="report-reading-nav"')).includes('report-limitations'));
assert(render(SharedReportPage,{baseUrl:'https://example.com',token:null}).includes('この共有リンクではレポートを閲覧できません。'));
const lockedShare=render(SharedReportPage,{baseUrl:'https://example.com',token:shareToken});
assert(lockedShare.includes('type="password"') && lockedShare.includes('レポートを開く'));
assert(!lockedShare.includes('report-panel') && !lockedShare.includes('qa-panel') && !lockedShare.includes(shareToken));
const mergeFixture={...fixture,qualityGate:{version:2},merge:{model:'gpt-6.2-astra',sourceReportIds:['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'],mergedAt:'2026-11-21T09:51:02.178Z'},conflicts:[{topic:'金曜の昼営業',accounts:[{sourceLabel:'Grok Bot',claim:'金・土の昼が伝わらない'},{sourceLabel:'アプリ分析',claim:'公式は金曜昼の案内がある'}],resolution:'公式の新しい案内を採用する'}],provenance:[{sourceLabel:'アプリ分析',createdAt:'2026-11-20T05:33:03.174Z',usedFor:'掲載監査とコース表'}]};
const mergeHtml=render(IntegratedReport,{text:JSON.stringify(mergeFixture)});
assert(mergeHtml.includes('アプリの標準構成で1本にまとめた統合版です。'));
assert(mergeHtml.includes('id="report-reconciliation"'));
assert.equal((mergeHtml.match(/<h3>元レポートの突き合わせ<\/h3>/g)||[]).length,1);
assert(mergeHtml.includes('金曜の昼営業')&&mergeHtml.includes('公式の新しい案内を採用する'));
assert(mergeHtml.includes('用いた元レポート')&&mergeHtml.includes('アプリ分析'));
assert(!mergeHtml.includes('次の解析から適用されます'));
const withReconHtml=render(IntegratedReport,{text:JSON.stringify({...mergeFixture,detailSections:[...fixture.detailSections,{title:'元レポートの突き合わせ',body:'本文で整理済み'}]})});
assert.equal((withReconHtml.match(/<h3>元レポートの突き合わせ<\/h3>/g)||[]).length,1);
assert(!withReconHtml.includes('id="report-reconciliation"'));
const shareEntry=fs.readFileSync(root+'/report.html','utf8');
assert(shareEntry.includes('content="no-referrer"')&&shareEntry.includes('content="noindex, nofollow, noarchive"'));
const htmlFlag=process.argv.indexOf('--html-dir');
if(htmlFlag>=0){
const htmlDir=path.resolve(process.argv[htmlFlag+1]);fs.mkdirSync(htmlDir,{recursive:true});
// Offline previews use installed system fonts; never fetch external font stylesheets.
const css=fs.readFileSync(root+'/src/style.css','utf8').replace(/@import\s+[^;]+;/g,'');
fs.writeFileSync(path.join(htmlDir,'restaurant-report-review.html'),'<!doctype html><html lang="ja"><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>実レポート表示検証</title><style>'+css+'</style><body><main style="max-width:1160px;margin:0 auto;padding:16px"><h1>保存レポートの表示確認</h1><article class="panel report-panel">'+actual+'</article></main></body></html>');
fs.writeFileSync(path.join(htmlDir,'restaurant-report-modern-review.html'),'<!doctype html><html lang="ja"><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>新形式表示検証用</title><style>'+css+'</style><body><main style="max-width:1160px;margin:0 auto;padding:16px"><h1>表示テスト用データ</h1><article class="panel report-panel">'+modernHtml+'</article></main></body></html>');
for(const [name,html] of [['restaurant-report-reviewed',scopedHtml],['restaurant-agents-reviewed',agentsHtml]]) {
  fs.writeFileSync(path.join(htmlDir,`${name}.html`),'<!doctype html><html lang="ja"><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:"><title>合成データの表示検証</title><style>'+css+'</style><body><main style="max-width:1160px;margin:0 auto;padding:16px"><h1>見本データ（本番の情報ではありません）</h1><article class="panel report-panel">'+html+'</article></main></body></html>');
}
}
// Optional offline geometry regression using the same SSR output as the assertions above.
async function checkChartLayout() {
  const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
  try {
    const context=await browser.newContext({offline:true,serviceWorkers:'block'});
    const page=await context.newPage();
    const css=fs.readFileSync(root+'/src/style.css','utf8').replace(/@import\s+url\([^)]+\);/g,'');
    for (const width of [390,530,531,986]) {
      await page.setViewportSize({width,height:900});
      await page.setContent(`<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><main style="max-width:880px;margin:auto;padding:12px">${[distributionHtml,scoreHtml,spendHtml].join('')}</main>`);
      const geometry=await page.locator('.aligned-chart').evaluateAll(figures=>figures.map(figure=>{
        const bounds=node=>{const {x,width}=node.getBoundingClientRect();return {x,width}};
        const all=selector=>Array.from(figure.querySelectorAll(selector));
        return {overflow:figure.scrollWidth-figure.clientWidth,axis:bounds(figure.querySelector('.chart-axis')),
          ticks:all('.chart-tick').map(node=>{const {x,width}=bounds(node);return x+width/2}),tracks:all('.chart-track').map(bounds),
          cells:all('.chart-grid').map(row=>Array.from(row.children).slice(2).map(node=>bounds(node).x+bounds(node).width)),
          fills:all('.chart-fill').map(node=>({width:bounds(node).width,ratio:parseFloat(node.style.width)/100,color:getComputedStyle(node).backgroundColor}))};
      }));
      if(htmlFlag>=0 && [390,986].includes(width)) await page.locator('.report-document-section').first().screenshot({path:path.join(process.argv[htmlFlag+1],`synthetic-chart-${width}.png`)});
      assert.equal(geometry.length,3);
      for(const {overflow,axis,ticks,tracks,cells,fills} of geometry){
        assert(overflow<=1 && axis.width>=54,`chart fits ${width}px viewport and has a visible axis`);
        ticks.forEach((x,i)=>assert(Math.abs(x-axis.x-i*axis.width/(ticks.length-1))<1,'uniform axis ticks'));
        tracks.forEach((track,i)=>{assert(Math.abs(track.x-axis.x)<1 && Math.abs(track.width-axis.width)<1,'common plot origin and scale');assert(Math.abs(fills[i].width-track.width*fills[i].ratio)<1,'actual bar width, including zero');});
        cells.forEach(cols=>assert.deepEqual(cols,cells[0],'aligned numeric columns'));
      }
      assert.notEqual(geometry[0].fills[0].color,geometry[0].fills[1].color,'visible peak');
      assert.notEqual(geometry[2].fills[0].color,geometry[2].fills[1].color,'distinct lunch and dinner series');
    }
    console.log('PASS: chart geometry at 390, 530, 531 and 986 CSS pixels.');
  } finally { await browser.close(); }
}
if(process.argv.includes('--chart-layout')) checkChartLayout().catch(error=>{console.error(error);process.exitCode=1;});
console.log(`PASS: ${report.keyFindings.length} legacy findings, ${report.actionPlan.length} legacy actions, ${report.detailSections.length} legacy chapters; reviewed inventory separation and reasons; scoped priorities/anchors; actual App agents branch with claim decisions, original text, old-report and partial-error coverage; exact recorded links, non-link product metadata and table/list/URL safety.`);
