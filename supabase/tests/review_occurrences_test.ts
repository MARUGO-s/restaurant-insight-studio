import { strict as assert } from "node:assert";
import { finalizeSynthesis } from "../functions/restaurant-analysis/core.ts";
import { validateReportIntegrity } from "../functions/restaurant-analysis/report-integrity.ts";
import { expandReviews, reviewIndexHash } from "../functions/restaurant-analysis/review-codec.ts";
import { withIntegrityReviews } from "./report_integrity_fixture.ts";
import { evidenceUrl, qualityInput, qualityReport } from "./report_quality_fixture.ts";

const claim = "予約限定コースの申込期限は前日までと掲載されている。";
const urls = [evidenceUrl, "https://second.test/menu", "https://third.test/menu"];
const agents = [{ id: "gourmet", provider: "Google Gemini", status: "done" as const, sources: [], toolSources: urls,
  text: urls.map((url, i) => `# 媒体${i + 1}\n${claim}\n${url}`).join("\n") }];
const row = (ref: string, sources: string[], decision = "supported") =>
  [ref, decision, ref + "の媒体に記載あり。", sources];
const valid = (sources: unknown) => Array.isArray(sources) && sources.every(source => urls.includes(source));

Deno.test("only pinned Q tuples supply occurrence witnesses, even in mixed or legacy drafts", async () => {
  const fake = { agentId: "gourmet", claim, decision: "supported", reason: "掲載あり", sources: [urls[0]], quoteRef: "Q1" };
  const objectOnly = { claimReviews: [fake, { ...fake, quoteRef: "Q2", sources: [urls[1]] }], productReviews: [] };
  const none = await expandReviews(objectOnly, agents, undefined);
  assert.equal(none.size, 0);
  assert.throws(() => validateReportIntegrity(objectOnly, agents, valid, undefined, none), /重複/);
  const draft = () => ({ claimReviews: [fake, row("Q2", [urls[1]]), [["gourmet", claim], "supported", "確認", [urls[2]]]],
    productReviews: [] });
  for (const extended of [false, true]) {
    const report = draft();
    const refs = await expandReviews(report, agents, await reviewIndexHash(agents, extended));
    assert.deepEqual([...refs], [[1, "Q2"]]);
    assert.throws(() => validateReportIntegrity(report, agents, valid, undefined, refs), /重複/);
  }
  for (const pin of [undefined, "0".repeat(64)]) await assert.rejects(() => expandReviews(draft(), agents, pin), /照合/);
});

Deno.test("every occurrence needs its own Q, consistent decision and independent traceable evidence", async () => {
  const pin = await reviewIndexHash(agents, true);
  const check = async (...claimReviews: unknown[]) => {
    const report = { claimReviews, productReviews: [] };
    const refs = await expandReviews(report, agents, pin);
    validateReportIntegrity(report, agents, valid, undefined, refs);
  };
  const first = row("Q1", [urls[0]]), second = row("Q2", [urls[1]]);
  await check(first, second, row("Q3", [urls[2]]));
  await assert.rejects(() => check(first, second, row("Q2", [urls[2]])), /claimReviews\[2\].claim.*重複/);
  await assert.rejects(() => check(first, second, row("Q3", [urls[1]])), /重複/);
  await assert.rejects(() => check(first, row("Q2", [urls[1]], "conditional")), /重複/);
  await assert.rejects(() => check(first, [["gourmet", claim], "supported", "掲載あり", [urls[1]]]), /重複/);
  await assert.rejects(() => check(row("Q1", urls), row("Q2", [...urls].reverse().concat(urls[0]))), /重複/);
  await assert.rejects(() => check(row("Q1", [], "unverified"), row("Q2", [urls[1]], "unverified")), /重複/);
  await assert.rejects(() => check(first, row("Q2", ["https://unknown.test/menu"])), /追跡可能/);
  await assert.rejects(() => check(first, ["Q2", "supported", "", [urls[1]]]), /理由/);
  await assert.rejects(() => check(first, row("Q4", [urls[1]])), /原文ID/);
});

Deno.test("saved Sol draft retains both media reviews and rejects aliases of one URL", async () => {
  const saved = { reviewIndexHash: await reviewIndexHash(agents, true), sourceIndex: urls };
  const finish = (second: string) => {
    const report = { ...withIntegrityReviews(qualityReport(), agents), qualityGate: { quoteRefs: { 1: "Q9" } },
      claimReviews: [row("Q1", ["SRC1"]), row("Q2", [second])] };
    const text = JSON.stringify({ critique: "媒体別に確認。", report });
    return finalizeSynthesis(qualityInput, agents, { version: 1, requiredReportVersion: 3, text, toolSources: [],
      model: "gpt-6.2-sol", costId: "c", responseId: "resp_sol", responseStatus: "completed" }, saved);
  };
  const result = await finish("SRC2");
  const report = JSON.parse(result.report_row.report);
  assert.deepEqual(report.qualityGate.quoteRefs, { 0: "Q1", 1: "Q2" });
  assert.deepEqual(report.claimReviews, urls.slice(0, 2).map((url, i) => ({
    agentId: "gourmet", claim, decision: "supported", reason: `Q${i + 1}の媒体に記載あり。`, sources: [url],
  })));
  assert.ok("sourceRecovery" in result);
  assert.equal(result.sourceRecovery.additionalGenerations, 0);
  assert.equal(JSON.parse(result.synthesisDraft.text).report.claimReviews[1][0], "Q2");
  for (const alias of [urls[0], urls[0] + "?utm_source=copy#page"]) {
    await assert.rejects(() => finish(alias), /重複/);
  }
});
