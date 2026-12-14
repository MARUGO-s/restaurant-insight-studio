import { strict as assert } from "node:assert";
import { restoreSourceQuotes } from "../functions/restaurant-analysis/projected-sources.ts";

const index = Array.from({ length: 12 }, (_, i) => "https://official.example/plan/" + (i + 1));
const known = new Map(index.map((url, i) => [url, "SRC" + (i + 1)]));
// Keep projection external to the inverse, just as the pinned caller does.
const project = (text: string) => text.replace(/https?:\/\/[^\s<>"\x60\\\[\]（）)。、。「」『』【】〈〉《》［］｛｝／]+/gi,
  url => known.get(url) ?? "〔出典未確認〕");
const shown = "表示URLは SRC4 だった。";
const original = shown.replace("SRC4", index[3]);
const agent = (text: string) => ({ id: "market", text });
const review = (claim: string, sources = [index[3]]) =>
  ({ agentId: "market", claim, decision: "conditional", reason: "営業時間に限る。", sources });

Deno.test("source quote restoration preserves exact Japanese, spaces, Markdown and all non-quote fields", () => {
  const extra = "公式は「" + index[11] + "」、案内は\t[" + index[3] + "]\n再掲（" + index[11] + "）。";
  const agents = [agent("別のページ https://unknown.example/\n　" + original + "\n" + extra + "\n以上。")];
  const report = { claimReviews: [review("既に逐語。"), review(shown), review(project(extra), [index[3], index[11]])] };
  const before = structuredClone(agents), expected = structuredClone(report);
  expected.claimReviews[1].claim = original;
  expected.claimReviews[2].claim = extra;
  assert.deepEqual(restoreSourceQuotes(report, agents, index, project), [1, 2]);
  assert.deepEqual(report, expected);
  assert.deepEqual(agents, before);
  assert.deepEqual(restoreSourceQuotes(report, agents, index, project), []);
});

Deno.test("both the raw fragment and its projection must be unique in the same note", () => {
  for (const agents of [
    [agent(original + "\n" + original)],
    [agent(shown + "\n" + original)],
    [agent("備考 SRC4\n" + original)],
    [agent(original), agent("別資料")],
    [agent("別資料"), { id: "social", text: original }],
  ]) {
    const report = { claimReviews: [review(shown)] };
    const before = structuredClone(report);
    assert.deepEqual(restoreSourceQuotes(report, agents, index, project), []);
    assert.deepEqual(report, before);
  }
  // The projection appears once, but its expansion also prefixes another URL.
  const note = agent(original + "\n表示URLは " + index[3] + "?other だった。");
  const report = { claimReviews: [review("表示URLは SRC4")] };
  assert.deepEqual(restoreSourceQuotes(report, [note], index, project), []);
});

Deno.test("incomplete evidence, unexpanded sources, masked links and edited fragments remain untouched", () => {
  const pair = original + "営業時間は「" + index[11] + "」。";
  const uncertain = original + "比較先は https://unknown.example/ 。";
  const cases: [string, string, string[]?][] = [
    [pair, project(pair)], [pair, project(pair), ["SRC4", index[11]]],
    [original, shown, []], [original, shown, [index[3] + "/"]],
    [uncertain, project(uncertain)], [uncertain, uncertain.replace(index[3], "SRC4")],
    [pair, pair.replace(index[3], "SRC4"), [index[3], index[11]]],
    [original, shown.replace("表示", "公式")], [original, shown.replace(" ", "　")],
    [original, shown.replace(" ", "")], [original, shown.replace("SRC4", "SRC04")],
    [original, shown.replace("SRC4", "SRC0")], [original, shown.replace("SRC4", "SRC13")],
    [original, "SRC4"], ["公式は " + index[11], "公式は SRC1", [index[0], index[11]]],
    ["公式は " + index[3] + "?plan=9", "公式は SRC4"],
    ["予約は11時。" + original, "1時。" + shown],
    [original + "予約は１２時。", shown + "予約は１"],
  ];
  for (const [text, claim, sources] of cases) {
    const report = { claimReviews: [review(claim, sources)] };
    const before = structuredClone(report);
    assert.deepEqual(restoreSourceQuotes(report, [agent(text)], index, project), [], claim);
    assert.deepEqual(report, before);
  }
});

Deno.test("a quote ending at a complete multi-digit source is valid", () => {
  const raw = "公式の案内は" + index[11];
  const report = { claimReviews: [review("公式の案内はSRC12", [index[11]])] };
  assert.deepEqual(restoreSourceQuotes(report, [agent(raw + "。")], index, project), [0]);
  assert.equal(report.claimReviews[0].claim, raw);
});
