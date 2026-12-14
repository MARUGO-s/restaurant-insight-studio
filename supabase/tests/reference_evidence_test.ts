import { strict as assert } from "node:assert";
import { sameDayReview, referenceChecks } from "../functions/restaurant-analysis/reference-evidence.ts";
import { TABELOG_GUIDE } from "../functions/restaurant-analysis/direct-pages.ts";
import { finalizeSynthesis, reviewStatusMessage } from "../functions/restaurant-analysis/core.ts";
import { qualityInput, qualityReport } from "./report_quality_fixture.ts";
import { withIntegrityReviews } from "./report_integrity_fixture.ts";

const root = "https://restaurant.ikyu.com/123456";
const url = root + "/reviews";
const guide = TABELOG_GUIDE;
const t = "https://tabelog.com/tokyo/A1234/A123456/12345678/";
const input = { ...qualityInput, selectedSites: [
  { id: "tabelog", name: "食べログ", url: t },
  { id: "ikyu", name: "一休", url: "https://restaurant.ikyu.com/spot/1/" },
] };
const key = { originalHash: "original", costId: "cost", responseId: "response" };
const savedAt = "2026-01-01T16:30:00Z", startedAt = "2026-01-01T23:00:00Z";
const prior = { kind: "prior_review" as const, url, savedAt };

function fixture() {
  const report = { qualityGate: { version: 3, checks: ["source_traceability"] },
    researchCoverage: [{ targetId: "ikyu", status: "partial", sources: [url] }],
    detailSections: [{ id: "voices", sources: [url] }] };
  const p = { user_id: "u", run_id: "old", store_name: input.storeName, store_url: input.storeUrl, created_at: savedAt,
    selected_sites: structuredClone(input.selectedSites), deleted_at: null as string | null, report_sources: [url], report };
  const j = { job_key: "synthesis", status: "done", run_id: p.run_id, id: "prior-job", output: { synthesisDraft: {
    costId: "prior-cost", responseId: "prior-response", responseStatus: "completed", toolSources: [url] } } };
  const c = { id: "prior-cost", run_id: "old", job_id: "prior-job", user_id: "u", request_status: "succeeded", operation: "fact_check_synthesis",
    created_at: "2026-01-01T16:10:00Z", provider: "OpenAI", request_metadata: { response_status: "completed", provider_response_id: "prior-response" } };
  const costDb = { from(table: string) {
    const rows = table === "restaurant_insight_reports" ? [p] : table === "restaurant_insight_jobs" ? j : c;
    const q = { select: () => q, eq: () => q, filter: () => q, is: () => q, gte: () => q, lt: () => q, order: () => q,
      limit: () => ({ data: rows }), maybeSingle: () => ({ data: rows }) };
    return q;
  } };
  return { p, j, c, check: () => sameDayReview({ costDb, userId: "u", runId: "current", startedAt }, input, url) };
}
Deno.test("prior review receipts require the same owner, store, JST date, approved coverage, provider record and invoice", async () => {
  assert.deepEqual(await fixture().check(), prior);
  const mutations: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => f.p.user_id = "other", f => f.p.store_name += "別館", f => f.p.store_url += "/other", f => f.p.deleted_at = savedAt,
    f => f.p.selected_sites[0].url = t + "party/", f => f.p.created_at = startedAt, f => f.p.run_id = "current",
    f => f.p.report_sources = [], f => f.p.report.researchCoverage[0].status = "unavailable",
    f => f.p.report.detailSections[0].sources = [], f => f.p.report.qualityGate.version = 2,
    f => f.j.status = "failed", f => f.j.output.synthesisDraft.toolSources = [root], f => f.j.run_id = "other",
    f => f.c.created_at = "2026-01-01T14:59:59Z", f => f.c.job_id = "wrong", f => f.c.request_status = "failed",
    f => f.c.user_id = "different", f => f.c.request_metadata.provider_response_id = "wrong",
  ];
  for (const mutate of mutations) {
    const f = fixture(); mutate(f);
    assert.equal(await f.check(), null, String(mutate));
  }
});

Deno.test("independent one-shot reservations reject ambiguous roots, altered checkpoints and non-public references", async () => {
  const orig = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (value, options) => {
    assert.equal(options?.method, "GET"); assert.equal(options?.credentials, "omit"); assert.equal(options?.redirect, "error");
    calls.push(String(value));
    return new Response("Forbidden", {status: 403});
  };
  try {
    const saved: any = {};
    const checkpoint = async (value: any) => { Object.assign(saved, structuredClone(value)); };
    const check = (missing: string[], observed = [root, t]) => referenceChecks(input, missing, observed, key, saved.referenceCheck, checkpoint);
    for (const bad of [url + "/", url + "?next=1", guide + "#q", guide.replace(".com/", ".com.invalid/"), root + "/plan1"]) {
      assert.deepEqual(await check([bad]), []);
    }
    await check([url], [root, root.replace("123456", "333333")]);
    await check([url], [root.replace("123456", "333333")]);
    await check([url,guide], [root,t,url,guide]);
    assert.equal(calls.length, 0);
    await assert.rejects(referenceChecks(input, [url], [root], key, undefined, async () => { throw Error("lease lost"); }));
    assert.equal(calls.length, 0);
    assert.deepEqual(await check([url,url,guide,guide]), []);
    assert.deepEqual(await check([url,guide]), []);
    assert.deepEqual(calls, [url,guide]);
    saved.referenceCheck.pages = [prior];
    for (const field of ["costId","responseId","originalHash"]) {
      const invalid = { ...saved.referenceCheck, [field]: "other" };
      assert.deepEqual(await referenceChecks(input, [url], [root], key, invalid, checkpoint), []);
    }
    assert.equal(calls.length, 2);
  } finally { globalThis.fetch = orig; }
});

Deno.test("report clearly marks secondary evidence and keeps the raw draft, all reviews and chapters intact", async () => {
  const agents = ["market","gourmet","social"].map(id => ({
    id, provider: id, status: "done" as const, text: id + "の記録。", toolSources: [root,t], sources: [root,t] }));
  const doc = withIntegrityReviews(qualityReport(), agents);
  doc.researchCoverage.push({ targetId: "ikyu", site: "一休", scope: "口コミを調査", limitation: "件数は限定", status: "verified", sources: [url] });
  doc.claimReviews[0] = { ...doc.claimReviews[0], decision: "supported", sources: [url] };
  doc.claimReviews[1].sources = [url,guide];
  doc.detailSections[0].sources = [url,guide];
  const raw = () => JSON.stringify({ critique: "口コミは参考に限定。", report: doc });
  const saved: any = {};
  const run = () => finalizeSynthesis(input, agents, { version: 1, requiredReportVersion: 3, text: raw(), responseStatus: "completed",
    costId: "cost", responseId: "response", toolSources: doc.researchCoverage[0].sources }, saved,
    async p => { Object.assign(saved, structuredClone(p)); }, async () => prior);
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async u => {
    calls.push(String(u));
    const title = "店舗ページ広告表現ガイドライン";
    return new Response('<title>' + title + '</title><body><h1>' + title + '</h1>' + "お店のPR文と客観的な根拠について。".repeat(20) +
      '</body>', { headers: { "content-type": "text/html" } });
  };
  try {
    for (const _ of [1,2]) {
      const result = await run();
      assert.equal(result.synthesisDraft.text, raw());
      const output = JSON.parse(result.report_row.report);
      assert.equal(output.researchCoverage.at(-1).status, "partial");
      assert.match(output.limitations[0], /今回の再取得は確認できない/);
      assert.equal(output.claimReviews[0].decision, "conditional");
      assert.equal(output.claimReviews[1].decision, "unverified");
      assert.equal(output.claimReviews.length, 3);
      assert.equal(output.detailSections.length, 10);
      assert.equal(output.qualityGate.referenceChecks.pages.length, 2);
      assert.equal(output.qualityGate.referenceChecks.additionalGenerations, 0);
    }
    assert.deepEqual(calls, [guide]);
    // A tracking parameter or anchor must not promote a historic observation.
    doc.keyFindings[0].sources = [url + "?utm_source=test#item"];
    doc.keyFindings[0].confidence = "confirmed";
    await assert.rejects(run, /追跡/);
  } finally { globalThis.fetch = original; }
});

Deno.test("repeated receipt diagnostics are grouped only for display", () => {
  const original = "保存済みの統合応答の確認が必要です。出典2件を取得記録と照合できませんでした。 " +
    "claimReviews[23].sources: URLが必要です\nclaimReviews[24].claim: 審査が重複しています\n" +
    "claimReviews[25].sources: URLが必要です\nclaimReviews[26].claim: 指定担当に逐語引用がありません";
  assert.equal(reviewStatusMessage(original), "総合レポートの原稿を保存しました。引用の重複、原文との一致、出典2件の照合に確認が必要です。追加のAI生成は停止しています。");
  assert.equal(reviewStatusMessage(null), undefined);
  assert.equal(reviewStatusMessage("取得中"), "取得中");
});
