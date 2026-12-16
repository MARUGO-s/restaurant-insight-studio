import { strict as assert } from "node:assert";
import { consolidateUnverified } from "../functions/restaurant-analysis/repeated-unverified.ts";
import { expandReviews, reviewIndexHash } from "../functions/restaurant-analysis/review-codec.ts";
import { validateReportIntegrity } from "../functions/restaurant-analysis/report-integrity.ts";

const a = "予約に関する条件は席の種類によって異なる可能性がある。";
const b = "掲載中の飲み物の料金が現在も適用されるかは不明である。";
const agents = [{ id: "social", text: [a, b, a, b, a].join("\n") }];
const pinned = await reviewIndexHash(agents, true);
const row = (ref: string, reason = "確認待ち", sources: string[] = [], decision = "unverified") =>
  [ref, decision, reason, sources];
const traced = (sources: unknown) => Array.isArray(sources) && sources.every(url => url === "https://example.test/");

Deno.test("consolidate only distinct pinned occurrences, retaining every unverified reason and remapping subsequent witnesses", async () => {
  const draft = { claimReviews: [
    row("Q1", "記録Aのみ。"), row("Q2", "資料B。"), row("Q3", "  追加の留保。\n第二段落。"),
    [["social", "掲載中の飲み物の料金"], "unverified", "一部のみ。", []], row("Q4", "資料C。"), row("Q5", "記録Aのみ。"),
  ], productReviews: [] };
  const original = JSON.stringify(draft);
  const working = JSON.parse(original);
  const refs = await expandReviews(working, agents, pinned);
  const { groups, remap } = consolidateUnverified(working, refs);
  assert.deepEqual(groups, [
    { index: 0, occurrences: [{ index: 0, ref: "Q1" }, { index: 2, ref: "Q3" }, { index: 5, ref: "Q5" }] },
    { index: 1, occurrences: [{ index: 1, ref: "Q2" }, { index: 4, ref: "Q4" }] },
  ]);
  assert.deepEqual([...remap.values()], [0, 1, 0, 2, 1, 0]);
  assert.deepEqual([...refs], [[0, "Q1"], [1, "Q2"]]);
  assert.equal(working.claimReviews.length, 3);
  assert.equal(working.claimReviews[0].reason, "【Q1】記録Aのみ。\n【Q3】  追加の留保。\n第二段落。\n【Q5】記録Aのみ。");
  assert.equal(working.claimReviews[1].reason, "【Q2】資料B。\n【Q4】資料C。");
  assert.equal(working.claimReviews[2].reason, "一部のみ。");
  assert.ok(working.claimReviews.every((r: any) => r.decision === "unverified" && !r.sources.length));
  validateReportIntegrity(working, agents, traced, undefined, refs);
  assert.equal(JSON.stringify(draft), original);
  assert.equal(consolidateUnverified(working, refs).groups.length, 0);
});

Deno.test("mixed evidence, unpinned, conflicting, empty, or reused references remain subject to the duplicate gate", async () => {
  for (const third of [
    row("Q1"), row("Q5", "判断", [], "rejected"), row("Q5", "確認済み", ["https://example.test/"], "supported"),
    row("Q5", "根拠候補", ["https://example.test/"]), row("Q5", "未取得", ["https://unknown.test/"]),
    row("Q5", " "), [["social", a], "unverified", "同じ文", []],
    { agentId: "social", claim: a, decision: "unverified", reason: "自称ID", sources: [], quoteRef: "Q5" },
  ]) {
    const working = { claimReviews: [row("Q1"), row("Q3"), third], productReviews: [] };
    const refs = await expandReviews(working, agents, pinned);
    const before = structuredClone({ working, refs });
    const result = consolidateUnverified(working, refs);
    assert.deepEqual(result.groups, []);
    assert.deepEqual([...result.remap.values()], [0, 1, 2]);
    assert.deepEqual({ working, refs }, before);
    assert.throws(() => validateReportIntegrity(working, agents, traced, undefined, refs), /重複/);
  }
});

Deno.test("overlapping text from different agents stays separate and later Q references follow the new row indices", async () => {
  const notes = [...agents, { id: "market", text: a }];
  const working = { claimReviews: [row("Q1"), row("Q3"), row("Q6"), row("Q2")], productReviews: [] };
  const refs = await expandReviews(working, notes, await reviewIndexHash(notes, true));
  const { groups, remap } = consolidateUnverified(working, refs);
  assert.equal(groups.length, 1);
  assert.deepEqual([...remap.values()], [0, 0, 1, 2]);
  assert.deepEqual([...refs], [[0, "Q1"], [1, "Q6"], [2, "Q2"]]);
  validateReportIntegrity(working, notes, traced, undefined, refs);
});

Deno.test("consolidate distinct pinned rejected occurrences with empty sources while keeping all reasons", async () => {
  const working = {
    claimReviews: [
      row("Q1", "一次資料と矛盾。", [], "rejected"),
      row("Q3", "再掲箇所も同じく根拠なし。", [], "rejected"),
      row("Q2", "未確認のまま留保。", [], "unverified"),
    ],
    productReviews: [],
  };
  const refs = await expandReviews(working, agents, pinned);
  const { groups, remap } = consolidateUnverified(working, refs);
  assert.equal(groups.length, 1);
  assert.deepEqual([...remap.values()], [0, 0, 1]);
  assert.equal(working.claimReviews.length, 2);
  assert.equal((working.claimReviews[0] as any).decision, "rejected");
  assert.equal((working.claimReviews[0] as any).reason, "【Q1】一次資料と矛盾。\n【Q3】再掲箇所も同じく根拠なし。");
  validateReportIntegrity(working, agents, traced, undefined, refs);
});
