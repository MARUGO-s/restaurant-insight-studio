import { strict as assert } from "node:assert";
import { buildSynthesisPrompt, finalizeSynthesis } from "../functions/restaurant-analysis/core.ts";
import { reviewIndexHash } from "../functions/restaurant-analysis/review-codec.ts";
import { withIntegrityReviews } from "./report_integrity_fixture.ts";
import { evidenceUrl, qualityInput, qualityReport } from "./report_quality_fixture.ts";

const unrecorded = "https://unrecorded.example.test/dinner?plan=17";
const original = "個室の利用には前日までの予約が必要との案内がある。詳細の掲載先は `" + unrecorded +
  "` とされているが、貸切時にも同じ受付条件が適用されるかは確認できなかった。";
const projected = original.replace(unrecorded, "〔出典未確認〕");
const reason = "別途取得した予約欄で前日締切を確認。貸切の受付条件は未確認として扱う。";
const ordinaryClaim = "昼食時の席種については現地での確認が必要。";

async function fixture(ambiguous = false) {
  const agents = [
    { id: "market", provider: "OpenAI", status: "done" as const, text: "商圏を調査した。", sources: [] },
    { id: "gourmet", provider: "Google Gemini", status: "done" as const,
      text: ordinaryClaim + "\n" + original + (ambiguous ? "\n" + original.replace("plan=17", "plan=18") : ""),
      sources: [evidenceUrl], toolSources: [evidenceUrl] },
    { id: "social", provider: "xAI Grok", status: "done" as const, text: "投稿の母数は未確認。", sources: [] },
  ];
  const report = withIntegrityReviews(qualityReport(), agents);
  report.claimReviews[1] = { agentId: "gourmet", claim: projected, decision: "conditional", reason, sources: [evidenceUrl] };
  const saved: { reviewIndexHash?: string; sourceIndex?: string[] } = {
    reviewIndexHash: await reviewIndexHash(agents, true), sourceIndex: [evidenceUrl],
  };
  const draft = () => JSON.stringify({ critique: "予約欄で確認できた範囲を限定して採用。", report });
  const finish = () => finalizeSynthesis(qualityInput, agents, {
    version: 1, requiredReportVersion: 3, text: draft(), toolSources: [], costId: "cost", responseId: "resp_fixture", responseStatus: "completed",
  }, saved);
  return { agents, report, saved, draft, finish };
}

Deno.test("an exact, uniquely projected quote stays masked and only independent evidence reaches the report", async () => {
  for (const tuple of [false, true]) {
    const f = await fixture();
    const prompt = buildSynthesisPrompt(qualityInput, f.agents);
    assert.ok(prompt.includes(projected));
    assert.ok(!prompt.includes(unrecorded));
    const expected = structuredClone(f.report.claimReviews);
    if (tuple) f.report.claimReviews[1] = [["gourmet", projected], "conditional", reason, ["SRC1"]];
    const before = structuredClone(f.agents), raw = f.draft();
    const result = await f.finish();
    const report = JSON.parse(result.report_row.report);
    assert.deepEqual(report.claimReviews, expected);
    assert.deepEqual(report.qualityGate.maskedClaimReviews.indices, [1]);
    assert.equal(report.qualityGate.version, 3);
    assert.equal(result.synthesisDraft.text, raw);
    assert.deepEqual(f.agents, before);
    assert.ok(!result.report_row.report.includes(unrecorded));
    assert.deepEqual(result.report_row.report_sources, [evidenceUrl]);
  }
});

Deno.test("projected quotes cannot bypass exact text, agent, evidence or server pins", async t => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const cases: [string, (f: Fixture) => void][] = [
    ["one character changes the deadline", f => f.report.claimReviews[1].claim = projected.replace("前日", "当日")],
    ["wrong agent", f => {
      f.report.claimReviews[1].agentId = "market";
      f.report.claimReviews.push({ agentId: "gourmet", claim: ordinaryClaim, decision: "unverified", reason, sources: [] });
    }],
    ["supported", f => f.report.claimReviews[1].decision = "supported"],
    ["unrecorded source alongside real evidence", f => f.report.claimReviews[1].sources.push(unrecorded)],
    ["missing review pin", f => delete f.saved.reviewIndexHash],
    ["altered review pin", f => f.saved.reviewIndexHash = "0".repeat(64)],
    ["missing source index", f => delete f.saved.sourceIndex],
    ["altered source index", f => f.saved.sourceIndex = [evidenceUrl, unrecorded]],
  ];
  for (const [name, change] of cases) await t.step(name, async () => {
    const f = await fixture();
    change(f);
    await assert.rejects(f.finish, { name: "ReportQualityError" });
  });
  await t.step("different original URLs collapse to the same line", async () => {
    const f = await fixture(true);
    await assert.rejects(f.finish, { name: "ReportQualityError" });
  });
});

Deno.test("pinned line references restore the right agent and never publish hidden links", async () => {
  const f = await fixture();
  assert.ok(buildSynthesisPrompt(qualityInput, f.agents).includes("L2_2:" + projected));
  const expected = structuredClone(f.report.claimReviews[1]);
  f.report.claimReviews[1] = ["L2_2", "conditional", reason, ["SRC1"]];
  const row = (await f.finish()).report_row;
  assert.deepEqual(JSON.parse(row.report).claimReviews[1], expected);
  assert.ok(!row.report.includes(unrecorded));
  for (const key of ["L1_2", "L2_1", "L2_3", "L2_2000"]) {
    f.report.claimReviews[1][0] = key;
    await assert.rejects(f.finish);
  }
  f.report.claimReviews[1][0] = "L2_2";
  f.agents[1].text = f.agents[1].text.replace("前日", "当日");
  await assert.rejects(f.finish);
});
