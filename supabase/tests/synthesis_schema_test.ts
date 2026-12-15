import { strict as assert } from "node:assert";
import { synthesisSchema, decodeStructuredReport } from "../functions/restaurant-analysis/synthesis-schema.ts";
import { parseIntegratedReport, validateReportQuality, finalizeSynthesis } from "../functions/restaurant-analysis/core.ts";
import { reviewIndexHash } from "../functions/restaurant-analysis/review-codec.ts";
import { withIntegrityReviews } from "./report_integrity_fixture.ts";
import { qualityReport, qualityInput, evidenceUrl } from "./report_quality_fixture.ts";

const schema = synthesisSchema(["Q1", "Q2", "L3_8"], ["M1", "M2"], ["official", "market", "social", "tabelog"], true).schema as any;
Deno.test("strict object schema pins unique quotes, every product, selected coverage and all required chapters", () => {
  const report = schema.properties.report;
  assert.deepEqual(report.properties.claimReviews.required, ["Q1", "Q2", "L3_8"]);
  assert.equal(report.properties.claimReviews.additionalProperties, false);
  assert.deepEqual(report.properties.productReviews.required, ["M1", "M2"]);
  assert.deepEqual(report.properties.researchCoverage.required, ["official", "market", "social", "tabelog"]);
  assert.equal(report.properties.detailSections.required.length, 11);
  const walk = (s: any) => {
    if (!s || typeof s !== "object") return;
    if (s.type === "object") {
      assert.equal(s.additionalProperties, false);
      assert.deepEqual(s.required, Object.keys(s.properties));
    }
    for (const v of Object.values(s)) if (v && typeof v === "object") Array.isArray(v) ? v.forEach(walk) : walk(v);
  };
  walk(schema);
});

function wire() {
  const report = qualityReport() as any;
  report.claimReviews = { Q1: { decision: "unverified", reason: "根拠未確認", sources: [] }, Q2: null };
  report.literalClaimReviews = [{ citation: { agentId: "social", claim: "原文の **強調** を維持" }, decision: "unverified", reason: "留保", sources: [] }];
  report.productReviews = { M1: { status: "corrected", reason: "条件を照合", sources: ["SRC1"], corrected: { name: null, price: "10,000円", conditions: null, site: null, source: null } } };
  report.webSources = [{ id: "W1", url: evidenceUrl }];
  report.researchCoverage = Object.fromEntries(report.researchCoverage.map((r: any) => { const { targetId, ...rest } = r; return [targetId, rest]; }));
  report.detailSections = Object.fromEntries(report.detailSections.map((r: any) => { const { id, ...rest } = r; return [id, rest]; }));
  report.additionalSections = [];
  return { formatVersion: "structured_v1", critique: "反証", report };
}
Deno.test("wire decoding preserves all prose, decisions, original draft, references and partial product corrections", () => {
  const original = wire(), before = JSON.stringify(original);
  const result = parseIntegratedReport(before).report as any;
  assert.deepEqual(result.claimReviews, [["Q1", "unverified", "根拠未確認", []], [["social", "原文の **強調** を維持"], "unverified", "留保", []]]);
  assert.deepEqual(result.productReviews, [["M1", "corrected", "条件を照合", ["SRC1"], { price: "10,000円" }]]);
  assert.equal(result.detailSections.length, 10);
  assert.deepEqual(Object.entries(result.webSources), [["W1", evidenceUrl]]);
  assert.equal(JSON.stringify(original), before);
});
Deno.test("new wire format does not bypass source or quality gates or alter legacy reports", () => {
  const old = { critique: "反証", report: qualityReport() };
  assert.deepEqual(decodeStructuredReport(old), old);
  const bad = wire(); bad.report.keyFindings[0].sources = ["https://unobserved.test/"];
  assert.throws(() => validateReportQuality(parseIntegratedReport(JSON.stringify(bad)).report, qualityInput, [evidenceUrl]), /追跡できない|根拠/);
  bad.report.webSources.push({ id: "W1", url: "https://other.test/" });
  assert.throws(() => parseIntegratedReport(JSON.stringify(bad)), /形式が不完全/);
});

Deno.test("pinned masked line receipts identify repeated prose without publishing or trusting an unobserved URL", async () => {
  const url = "https://unobserved.test/profile";
  const line = "**公式アカウント**のリンクは掲載されているが、リンク先の運営者は確認できない。 " + url;
  const agents = ["market", "gourmet", "social"].map(id => ({ id, provider: id, status: "done" as const,
    text: id === "market" ? line + "\n" + line : "個別の利用条件は未確認です。", sources: [evidenceUrl], toolSources: [evidenceUrl] }));
  const report: any = withIntegrityReviews(qualityReport(), agents);
  report.claimReviews[0] = ["L1_1", "unverified", "リンク先は未確認", []];
  const draft = { version: 1 as const, requiredReportVersion: 3 as const, responseStatus: "completed" as const,
    text: JSON.stringify({ critique: "未取得資料を根拠にしない", report }), toolSources: [evidenceUrl], costId: "cost", responseId: "response" };
  const pin = { reviewIndexHash: await reviewIndexHash(agents, true), sourceIndex: [evidenceUrl] };
  const oldFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("Network forbidden"); };
  try {
    const result = await finalizeSynthesis(qualityInput, agents, draft, pin);
    const saved = JSON.parse(result.report_row.report);
    assert.equal(saved.claimReviews[0].claim, line.replace(url, "〔出典未確認〕"));
    assert.deepEqual(saved.qualityGate.maskedClaimReviews.indices, [0]);
    assert.equal(JSON.stringify(saved).includes(url), false);
    assert.equal(result.synthesisDraft.text, draft.text);
    for (const [mutate, savedPin] of [
      [(r: any) => { r.claimReviews[0][1] = "supported"; r.claimReviews[0][3] = [evidenceUrl]; }, pin],
      [(r: any) => { r.claimReviews[0][3] = [url]; }, pin],
      [(r: any) => { r.claimReviews.push([...r.claimReviews[0]]); }, pin],
      [() => {}, { ...pin, reviewIndexHash: "0".repeat(64) }],
    ] as const) {
      const bad = structuredClone(report); mutate(bad);
      await assert.rejects(() => finalizeSynthesis(qualityInput, agents, { ...draft, text: JSON.stringify({ critique: "留保", report: bad }) }, savedPin));
    }
  } finally { globalThis.fetch = oldFetch; }
});
