import { strict as assert } from "node:assert";
import { synthesisSchema, mergeSchema, MAX_SCHEMA_QUOTE_KEYS, decodeStructuredReport } from "../functions/restaurant-analysis/synthesis-schema.ts";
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

Deno.test("schema caps oversized quote key maps, constrains productReview by status, and validates mergeSchema", () => {
  const walk = (s: any) => {
    if (!s || typeof s !== "object") return;
    if (s.type === "object") {
      assert.equal(s.additionalProperties, false);
      assert.deepEqual(s.required, Object.keys(s.properties));
    }
    for (const v of Object.values(s)) if (v && typeof v === "object") Array.isArray(v) ? v.forEach(walk) : walk(v);
  };
  const hugeQuotes = Array.from({ length: MAX_SCHEMA_QUOTE_KEYS + 120 }, (_, i) => `Q${i + 1}`);
  const large = synthesisSchema(hugeQuotes, ["M1"], ["official", "market", "social"], false).schema as any;
  assert.equal(large.properties.report.properties.claimReviews.required.length, MAX_SCHEMA_QUOTE_KEYS);
  assert.equal(large.$defs.productPatch.anyOf.length, 5);
  assert.equal(large.$defs.productReview.anyOf.length, 2);
  walk(large);

  const mSchema = mergeSchema().schema as any;
  assert.equal(mSchema.properties.report.properties.detailSections.required.length, 11);
  assert.ok(mSchema.properties.report.properties.detailSections.required.includes("reconciliation"));
  walk(mSchema);

  // Non-corrected status tolerates all-null patch objects from older drafts, rejects non-null patch values, and rejects empty corrected patches.
  const tolerant = wire();
  tolerant.report.productReviews.M1 = {
    status: "confirmed", reason: "原本と一致", sources: ["SRC1"],
    corrected: { name: null, price: null, conditions: null, site: null, source: null },
  };
  assert.deepEqual((parseIntegratedReport(JSON.stringify(tolerant)).report as any).productReviews, [["M1", "confirmed", "原本と一致", ["SRC1"]]]);

  const conflicting = wire();
  conflicting.report.productReviews.M1 = {
    status: "confirmed", reason: "矛盾", sources: ["SRC1"],
    corrected: { name: "別名", price: null, conditions: null, site: null, source: null },
  };
  assert.throws(() => parseIntegratedReport(JSON.stringify(conflicting)), /形式が不完全.*productReviews\[M1\]/);

  const emptyCorrection = wire();
  emptyCorrection.report.productReviews.M1.corrected = { name: null, price: null, conditions: null, site: null, source: null };
  assert.throws(() => parseIntegratedReport(JSON.stringify(emptyCorrection)), /形式が不完全.*少なくとも1項目/);

  // Structured merge wire decodes cleanly in canonical chapter order.
  const base = qualityReport();
  const mergeWire = {
    formatVersion: "structured_merge_v1",
    critique: "複数レポートの突合結果",
    report: {
      overallAssessment: base.overallAssessment,
      keyMessage: base.keyMessage,
      detailedReport: base.detailedReport,
      strengths: base.strengths,
      limitations: base.limitations,
      researchCoverage: base.researchCoverage,
      keyFindings: base.keyFindings,
      actionPlan: base.actionPlan,
      detailSections: {
        ...Object.fromEntries(base.detailSections.map(({ id, ...rest }: any) => [id, rest])),
        reconciliation: { title: "元レポートの突き合わせ", body: "差異を整理", columns: [], rows: [], sources: [] },
      },
      additionalSections: [],
      conflicts: [{ topic: "営業時間", accounts: [{ reportId: "r1", sourceLabel: "アプリ分析", claim: "22時閉店" }], resolution: "公式を採用" }],
      provenance: [{ reportId: "r1", sourceLabel: "アプリ分析", createdAt: "2026-12-10", usedFor: "基礎情報" }],
    },
  };
  const parsedMerge = parseIntegratedReport(JSON.stringify(mergeWire));
  assert.equal((parsedMerge.report.detailSections as any[]).length, 11);
  assert.equal((parsedMerge.report.detailSections as any[]).at(-1).id, "reconciliation");
});

Deno.test("table recovery aligns missing or trailing empty cells without data loss and rejects overflowing non-empty cells with diagnostics", async () => {
  const agents = ["market", "gourmet", "social"].map(id => ({
    id, provider: id, status: "done" as const, text: "個別の利用条件は未確認です。", sources: [evidenceUrl], toolSources: [evidenceUrl],
  }));
  const report: any = withIntegrityReviews(qualityReport(), agents);
  report.detailSections[0].columns = ["項目", "現状", "対応"];
  report.detailSections[0].rows = [
    ["営業時間", "17:00-23:00"], // missing trailing cell -> padded with ""
    ["定休日", "日曜", "公式確認", ""], // trailing blank cell -> trimmed
    [], // empty row -> removed
  ];
  report.detailSections[1].columns = [];
  report.detailSections[1].rows = [[""]]; // blank table -> cleared
  const rawText = JSON.stringify({ critique: "表の整合性を確認", report });
  const draft = {
    version: 1 as const, requiredReportVersion: 3 as const, responseStatus: "completed" as const,
    text: rawText, toolSources: [evidenceUrl], costId: "cost", responseId: "response",
  };
  const result = await finalizeSynthesis(qualityInput, agents, draft);
  assert.equal(result.synthesisDraft.text, rawText);
  const saved = JSON.parse(result.report_row.report);
  assert.deepEqual(saved.detailSections[0].rows, [
    ["営業時間", "17:00-23:00", ""],
    ["定休日", "日曜", "公式確認"],
  ]);
  assert.deepEqual(saved.detailSections[1].rows, []);
  assert.equal(saved.qualityGate.tableRecovery.adjustedRows, 4);
  assert.equal(saved.qualityGate.tableRecovery.additionalGenerations, 0);

  const overflowing = structuredClone(report);
  overflowing.detailSections[2].columns = ["項目", "現状"];
  overflowing.detailSections[2].rows = [["コース", "8,000円", "飲み放題付（削ってはならない非空データ）"]];
  assert.throws(
    () => parseIntegratedReport(JSON.stringify({ critique: "超過テスト", report: overflowing })),
    /形式が不完全.*detailSections\[listings\]\.rows\[0\]: 列数\(2\)とセル数\(3\)/,
  );
});
