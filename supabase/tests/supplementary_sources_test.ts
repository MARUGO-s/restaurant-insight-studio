import { strict as assert } from "node:assert";
import { finalizeSynthesis, reviewStatusMessage } from "../functions/restaurant-analysis/core.ts";
import { reviewIndexHash } from "../functions/restaurant-analysis/review-codec.ts";
import { withIntegrityReviews } from "./report_integrity_fixture.ts";
import { qualityInput, qualityReport, evidenceUrl } from "./report_quality_fixture.ts";

const root = "https://r.gnavi.co.jp/abcd00001234/";
const secondary = "https://g123456.gorp.jp/";
const menu = root + "menu1/";
const input = { ...qualityInput, selectedSites: [...qualityInput.selectedSites, { id: "gurunavi", name: "ぐるなび", url: root }] };
const products = ["日本酒", "ワイン", "料理のみ"].map((name,i) => ({ id: "M" + (i+1), name,
  price: "8,000円", site: "ぐるなび", conditions: "夜のみ", source: root }));
const agents = ["market","gourmet","social"].map(id => ({
  id, provider: id, status: "done" as const, text: id + "の記録。", sources: [root,evidenceUrl],
  toolSources: [root,evidenceUrl], ...(id === "gourmet" ? { menuInventory: products } : {}) }));
const sourceIndex = [root,evidenceUrl].sort();
const hash = await reviewIndexHash(agents,true);

function fixture(extra = secondary) {
  const report = withIntegrityReviews(qualityReport(), agents);
  report.webSources = { W1: menu, W2: extra };
  report.productReviews = [
    ["M1","corrected","両ページの料理名を照合。",["W1","W2"],{name:"日本酒付き", source:"W1"}],
    ["M2","corrected","時間と料金を照合。",["W2","W1"],{conditions:"夜18時から", source:"W1"}],
    ["M3","confirmed","照合済み。",[root]],
  ];
  report.researchCoverage.push({ targetId:"gurunavi", status:"verified", site:"ぐるなび", scope:"店舗メニュー比較。", limitation:"在庫不明。", sources:[root,"W1","W2"] });
  report.detailSections[3].sources = ["W1","W2"];
  return report;
}

type Report = ReturnType<typeof fixture>;
async function finish(doc:Report, state:Record<string,unknown>={}, overrides:Record<string,unknown>={}, critique="現行の提供時間は要確認。") {
  const text = JSON.stringify({critique,report:doc});
  const raw = {version:1 as const, requiredReportVersion:3 as const, responseStatus:"completed" as const,
    model:"gpt-6.2-sol", text, toolSources:[menu], costId:"c",responseId:"resp_saved"};
  const result = await finalizeSynthesis(input,agents,raw,{sourceIndex,reviewIndexHash:hash,...state,...overrides},
    p=> {Object.assign(state,structuredClone(p)); return Promise.resolve();});
  assert.equal(result.synthesisDraft.text,text);
  assert.ok("sourceRecovery" in result);
  assert.equal(result.sourceRecovery.additionalGenerations,0);
  const report=JSON.parse(result.report_row.report);
  assert.deepEqual(report.originalProductInventory,products);
  assert.equal(report.detailSections.length,10);
  assert.equal(report.productInventory.length,3);
  assert.equal(report.claimReviews.length,3);
  assert.equal(report.productInventory[2].reviewStatus,"confirmed");
  return {report,sources:result.report_row.report_sources};
}

Deno.test("a shared supplemental shop page is read once, including interrupted, failed and successful rechecks",async t=>{
  for(const mode of ["verified","unavailable","interrupted","already observed","invalid receipt"]) await t.step(mode,async()=>{
    const original = globalThis.fetch, calls:string[]=[];
    const state: {officialStoreCheck?:{page?:unknown; costId?:string}|null} = mode==="interrupted" ? {officialStoreCheck:null} : {};
    const doc=fixture();
    if(mode==="already observed") doc.webSources.W2=evidenceUrl;
    globalThis.fetch=(u,init)=>{
      calls.push(init?.method+" "+String(u));
      assert.equal(state.officialStoreCheck?.page,null);
      if(mode==="unavailable") return Promise.resolve(new Response(null,{status:503}));
      const body='<title>テスト店 - 鮨</title><link rel="canonical" href="'+secondary+'"><body><h1>テスト店</h1>'+
        '<a href="'+root+'">予約</a><main>'+"日本酒付き ワイン 8,000円 18時から。".repeat(10)+'</main></body>';
      return Promise.resolve(new Response(body,{headers:{"content-type":"text/html"}}));
    };
    try{
      for(const i of [1,2]){
        if(i===2 && mode==="invalid receipt") state.officialStoreCheck!.costId="unrelated";
        const {report,sources}=await finish(doc,state);
        const accepted=mode==="verified"||mode==="already observed"||(mode==="invalid receipt"&&i===1);
        if(accepted){
          assert.equal(report.qualityGate.supplementarySources,undefined);
          if(mode!=="already observed"){
            assert.ok(sources.includes(secondary));
            assert.equal(report.qualityGate.gnaviOfficial.root,root);
            assert.equal(report.qualityGate.gnaviOfficial.text,undefined);
            assert.ok(report.limitations.some((l:string)=>l.includes("原稿生成後")));
          }
        }else{
          assert.equal(report.qualityGate.gnaviOfficial,undefined);
          assert.ok(!sources.includes(secondary));
          assert.ok(!JSON.stringify(report).includes(secondary));
          assert.equal(report.qualityGate.supplementarySources.distinctExcluded,1);
          assert.deepEqual(report.qualityGate.supplementarySources.productIds,["M1","M2"]);
          assert.equal(report.qualityGate.supplementarySources.changes.length,4);
          assert.match(report.limitations[0],/^補足出典の確認範囲/);
          assert.match(report.detailSections[3].body,/未確認/);
          assert.equal(report.researchCoverage.at(-1).status,"partial");
          assert.deepEqual(report.researchCoverage.at(-1).sources,[root,menu]);
          for(const p of report.productReviews.slice(0,2)){
            assert.deepEqual(p.sources,[menu]);
            assert.equal(p.corrected.source,menu);
            assert.match(p.reason,/未確認/);
          }
        }
      }
      assert.deepEqual(calls,["already observed","interrupted"].includes(mode)?[]:["GET "+secondary]);
    }finally{globalThis.fetch=original;}
  });
});

const optional="https://secondary.example.org/courses";
Deno.test("unrelated sites require no network access, claims retain verbatim text, rejected rows are never promoted",async()=>{
  const doc=fixture(optional);
  Object.assign(doc.claimReviews[0],{decision:"supported",sources:["W2","W1"]});
  Object.assign(doc.claimReviews[1],{decision:"rejected",sources:["W2"]});
  doc.productReviews[1]=["M2","unverified","未確認です。",["W2"]];
  const {report,sources}=await finish(doc);
  assert.equal(report.claimReviews[0].decision,"conditional");
  assert.equal(report.claimReviews[0].claim,doc.claimReviews[0].claim);
  assert.deepEqual(report.claimReviews[0].sources,[menu]);
  assert.equal(report.claimReviews[1].decision,"rejected");
  assert.deepEqual(report.claimReviews[1].sources,[]);
  assert.equal(report.productInventory[1].reviewStatus,"unverified");
  assert.ok(!sources.includes(optional));
  assert.deepEqual(report.productInventory[2],{...products[2],reviewStatus:"confirmed",reviewReason:"照合済み。"});
});

Deno.test("primary, inline and sole sources, structure, product IDs and trusted index remain mandatory",async()=>{
  for(const mutation of [
    (r:Report)=>{r.productReviews[0][1]="unverified";r.productReviews[0].pop();r.productReviews[1][1]="rejected";r.productReviews[1].pop();},
    (r:Report)=>r.claimReviews[1].sources=["https://different.example.org/"],
    (r:Report)=>r.detailSections[3].sources=[evidenceUrl,"W2"],
    (r:Report)=>r.researchCoverage.at(-1).sources=[root,"W2"],
    (r:Report)=>r.productReviews[0][4].source="W2",
    (r:Report)=>r.productReviews[0][3]=["W2"],
    (r:Report)=>r.productReviews[0][3]=["W1","W2","javascript:alert(1)"],
    (r:Report)=>r.productReviews[0][2]="",
    (r:Report)=>r.productReviews[1][0]="M1",
    (r:Report)=>r.productReviews.pop(),
    (r:Report)=>r.detailSections[3].sources=["W2"],
    (r:Report)=>r.detailSections[3].body+=" "+optional,
    (r:Report)=>r.researchCoverage.at(-1).sources=["W2"],
    (r:Report)=>r.keyFindings[0].sources.push("W2"),
    (r:Report)=>Object.assign(r.claimReviews[0],{decision:"supported",sources:["W2"]}),
    (r:Report)=>r.actionPlan[0].findingIds=["missing"],
    (r:Report)=>r.detailSections.pop(),
  ]){
    const doc=fixture(optional);mutation(doc);
    await assert.rejects(()=>finish(doc),Error,mutation.toString());
  }
  await assert.rejects(()=>finish(fixture(optional),{},{},optional),/追跡/);
  await assert.rejects(()=>finish(fixture(optional),{},{reviewIndexHash:"broken"}),/原文/);
  await assert.rejects(()=>finish(fixture(optional),{},{sourceIndex:[]}),/取得済み/);
});

Deno.test("product diagnostics show the affected IDs once without publishing raw errors",()=>{
  const note = reviewStatusMessage("保存済みの統合応答の確認が必要です。 productReviews[M25].sources: URL不明\nproductReviews[M25].sources: 未取得\nproductReviews[M26].sources: 未取得");
  assert.match(note!,/商品M25・M26/);
  assert.doesNotMatch(note!,/productReviews/);
});
