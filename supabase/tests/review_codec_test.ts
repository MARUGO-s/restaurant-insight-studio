import { strict as assert } from "node:assert";
import { buildSynthesisPrompt, finalizeSynthesis } from "../functions/restaurant-analysis/core.ts";
import { expandReviews, reviewIndex, reviewIndexHash } from "../functions/restaurant-analysis/review-codec.ts";
import { evidenceUrl, qualityInput, qualityReport } from "./report_quality_fixture.ts";
import { withIntegrityReviews } from "./report_integrity_fixture.ts";

const original = { id: "M1", name: "予約限定の夜のコース", price: "6,500円", conditions: "2名から。前日までに予約。", site: "公式", source: evidenceUrl };
const claim = "夜の予約限定コースは**二名から**申し込める。";
const next = "一方で休業日と年末の営業時間は確認できない。";
const agents = [
  { id: "market", provider: "OpenAI", status: "done" as const, text: claim + next, sources: [], toolSources: [evidenceUrl] },
  { id: "gourmet", provider: "Google Gemini", status: "done" as const, text: "|料金|6,500円|\n" + evidenceUrl, sources: [], menuInventory: [original] },
  { id: "social", provider: "xAI Grok", status: "done" as const, text: "投稿は1件。", sources: [] },
];
const fresh = "https://search.example.org/page?q=abc!";

function compact() {
  return {
    ...withIntegrityReviews(qualityReport(), agents),
    claimReviews: [
      ["Q1", "supported", "公式と一致。", ["SRC1"]],
      ["Q2", "unverified", "年末の案内なし。", []],
      [["gourmet", "6,500円"], "conditional", "系列店との差は未確認。", ["W1"]],
      [["social", "投稿は1件。"], "unverified", "母数不足。", []],
    ],
    productReviews: [["M1", "corrected", "公式の価格変更を確認。", ["W1"], { price: "7,000円", source: "W1" }]],
    webSources: { W1: fresh },
  };
}
async function finish(report: any, tools = [fresh]) {
  const text = JSON.stringify({ critique: "時期による差の確認を保留。", report });
  const result = await finalizeSynthesis(qualityInput, agents, {
    version: 1, requiredReportVersion: 3, text, toolSources: tools, costId: "c", responseId: "resp_done", responseStatus: "completed",
  }, { reviewIndexHash: await reviewIndexHash(agents), sourceIndex: [evidenceUrl] });
  assert.equal(result.synthesisDraft.text, text);
  return JSON.parse(result.report_row.report);
}

Deno.test("the wire projection retains all notes, prices and Markdown, and reserves literal IDs", () => {
  const notes = structuredClone(agents);
  notes[2].text += "\nQ1:引用ではない\n# 見出し\nhttps://unknown.example.org/a";
  const raw = structuredClone(notes);
  const { notes: projected, quotes } = reviewIndex(notes);
  assert.equal(quotes.has("Q1"), false);
  assert.deepEqual([...quotes.values()], [{ agentId: "market", claim }, { agentId: "market", claim: next }]);
  assert.equal(projected[0], "Q2:" + claim + "Q3:" + next);
  assert.equal(projected[1], notes[1].text);
  const prompt = buildSynthesisPrompt(qualityInput, notes);
  for (const value of [projected[0], original.name, original.price, original.conditions, "〔出典未確認〕", "Q1:引用ではない",
    "6,000〜10,000字", "10章", "Web検索", "1行のJSON", "反証", "主張ずつ"]) assert.ok(prompt.includes(value), value);
  assert.equal(prompt.split(evidenceUrl).length - 1, 1);
  assert.ok(!prompt.includes("https://unknown.example.org"));
  assert.deepEqual(notes, raw);
});

Deno.test("reviews round trip to full v3 with original quotes, independent evidence, and corrected plus raw product data", async () => {
  const wire = compact();
  const actual = await finish(wire);
  assert.equal(actual.webSources, undefined);
  assert.equal(actual.qualityGate.version, 3);
  assert.deepEqual(actual.qualityGate.sourceLedger, { SRC1: evidenceUrl });
  assert.equal(actual.claimReviews[0].claim, claim);
  assert.equal(actual.claimReviews[1].claim, next);
  assert.equal(actual.claimReviews[2].claim, "6,500円");
  assert.deepEqual(actual.claimReviews[2].sources, [fresh]);
  assert.deepEqual(actual.originalProductInventory, [original]);
  assert.deepEqual(actual.productReviews[0].corrected, { name: original.name, conditions: original.conditions, site: "公式", price: "7,000円", source: fresh });
  assert.equal(actual.productInventory[0].reviewReason, wire.productReviews[0][2]);
  assert.deepEqual(actual.detailSections, wire.detailSections);
  assert.deepEqual(actual.actionPlan, wire.actionPlan);
  const legacy = structuredClone(actual);
  delete legacy.qualityGate;
  const same = await finish(legacy);
  delete same.qualityGate;
  assert.deepEqual(same, legacy);
});

Deno.test("the private pin covers exact text and all inventory values, independent of JSON property order", async () => {
  const pin = await reviewIndexHash(agents);
  const rows = structuredClone(agents);
  rows[1].menuInventory = [Object.fromEntries(Object.entries(original).reverse()) as typeof original];
  assert.equal(await reviewIndexHash(rows), pin);
  for (const update of [(a: typeof rows) => a[2].text += "追記", (a: typeof rows) => a[1].menuInventory![0].price = "1円",
    (a: typeof rows) => a.reverse()]) {
    const altered = structuredClone(rows);
    update(altered);
    await assert.rejects(() => expandReviews(compact(), altered, pin), /照合/);
  }
  await assert.rejects(() => expandReviews({ ...compact(), reviewIndexHash: pin }, agents, undefined), /照合/);
});

Deno.test("wire keys cannot confer evidence or change the one-to-one product and quote requirements", async () => {
  await assert.rejects(() => finish(compact(), []), /追跡/);
  await assert.rejects(() => finish(compact(), [fresh.slice(0, -1)]), /追跡/);
  const cases: [(r: any) => void, RegExp][] = [
    [r => r.webSources = { W1: "SRC1" }, /略記/],
    [r => r.webSources = { SRC1: fresh }, /略記/],
    [r => r.webSources.W2 = fresh, /未使用/],
    [r => delete r.webSources, /URL/],
    [r => r.claimReviews[0][0] = "Q01", /原文ID/],
    [r => r.claimReviews[0][0] = ["market", "存在しない引用"], /逐語/],
    [r => r.claimReviews[0].push("余分"), /原文ID/],
    [r => r.claimReviews[0][3] = [], /根拠URL/],
    [r => r.claimReviews[1][0] = "Q1", /重複/],
    [r => r.claimReviews.pop(), /専門担当/],
    [r => r.productReviews = [], /元商品/],
    [r => r.productReviews.push(r.productReviews[0]), /元商品/],
    [r => r.productReviews[0][1] = "confirmed", /訂正項目/],
    [r => r.productReviews[0][0] = "M2", /訂正項目/],
    [r => r.productReviews[0][2] = " ", /理由/],
    [r => r.productReviews[0].pop(), /訂正項目/],
    [r => r.productReviews[0][4] = {}, /訂正項目/],
    [r => r.productReviews[0][4] = { price: " " }, /訂正項目/],
    [r => r.productReviews[0][4] = { id: "M2" }, /訂正項目/],
    [r => r.productReviews[0][4] = { price: "9,000円" }, /source|出典/],
  ];
  for (const [change, message] of cases) {
    const wire = compact();
    change(wire);
    await assert.rejects(() => finish(wire), message, String(change));
  }
});

const lunchClaim = "平日の昼だけは前日までの電話予約で個室を利用できると記載されている。";
const bookingCell = "週末の夜のコースは　四名以上で来店する場合のみ事前予約が必要";

Deno.test("extended quotation IDs preserve exact sentences, table cells, Markdown and v1 numbering", () => {
  const notes = structuredClone(agents);
  const link = "[" + lunchClaim + "](https://example.test/Q3?q=1)";
  notes[0].text = "- " + lunchClaim + " " + link + "\r\n" + lunchClaim + " " + evidenceUrl;
  notes[1].text = "| 個室 |  " + bookingCell + "\t| [詳細](" + evidenceUrl + ") |\n" + claim;
  notes[2].text = "Q1:予約情報\n" + evidenceUrl + " " + lunchClaim;
  const raw = structuredClone(notes);
  const legacy = reviewIndex(notes), extended = reviewIndex(notes, true);
  assert.deepEqual([...legacy.quotes], [["Q2", { agentId: "gourmet", claim }]]);
  assert.deepEqual([...extended.quotes], [
    ...legacy.quotes,
    ["Q4", { agentId: "market", claim: lunchClaim }],
    ["Q5", { agentId: "gourmet", claim: bookingCell }],
    ["Q6", { agentId: "social", claim: lunchClaim }],
  ]);
  assert.equal(extended.notes[0], "- Q4:" + lunchClaim + " " + link + "\r\n" + lunchClaim + " " + evidenceUrl);
  assert.equal(extended.notes[1], "| 個室 |  Q5:" + bookingCell + "\t| [詳細](" + evidenceUrl + ") |\nQ2:" + claim);
  assert.equal(extended.notes[2], "Q1:予約情報\n" + evidenceUrl + " Q6:" + lunchClaim);
  assert.deepEqual(notes, raw);
  assert.ok(buildSynthesisPrompt(qualityInput, notes).includes("Q5:" + bookingCell));
  assert.ok(!buildSynthesisPrompt(qualityInput, notes, "", [], false).includes("Q5:" + bookingCell));
});

Deno.test("additional markers skip ambiguous boundaries, code, links, short cells and multi-claim cells", () => {
  const url = "https://example.test/";
  const text = [
    "# " + lunchClaim + " " + url, url + lunchClaim, "[" + lunchClaim + "](" + url + ")",
    "[[" + lunchClaim + "]](" + url + ")", "記事の抜粋「" + lunchClaim + "」 " + url,
    "| 料金 | 三千円 |", "| 案内 | " + lunchClaim + lunchClaim + " |",
    "|" + url + "?q=raw|" + bookingCell + "|",
    "| 案内 \\| 注意 | " + bookingCell + " |", "| [" + bookingCell + "|店舗](" + url + ") |",
    "| 個室 | " + bookingCell, "~~~", "| 個室 | " + bookingCell + " |", "~~~",
    "\x60" + lunchClaim + "\x60 " + url, bookingCell + " " + url, "Q9:" + lunchClaim + " " + url,
  ].join("\n");
  const result = reviewIndex([{ id: "social", text }], true);
  assert.equal(result.notes[0], text);
  assert.equal(result.quotes.size, 0);
});

Deno.test("saved v1 and extended pins expand only their own verified quotation maps", async () => {
  const notes = [{ id: "market", text: claim + "\n" + lunchClaim + " https://example.test/site" }];
  const legacy = await reviewIndexHash(notes), newer = await reviewIndexHash(notes, true);
  assert.equal(legacy, "67e91e12ef66799e1944af34327bf31f4280108a2005d6b5c7319b00a95d53fb");
  assert.notEqual(newer, legacy);
  const draft = (id: string) => ({ claimReviews: [[id, "conditional", "電話予約の詳細は確認が必要", ["SRC1"]]] });
  for (const [pin, id, expected] of [[legacy, "Q1", claim], [newer, "Q1", claim], [newer, "Q2", lunchClaim]]) {
    const wire = draft(id);
    await expandReviews(wire, notes, pin);
    assert.deepEqual(wire.claimReviews, [{ agentId: "market", claim: expected, decision: "conditional",
      reason: "電話予約の詳細は確認が必要", sources: ["SRC1"] }]);
  }
  await assert.rejects(() => expandReviews(draft("Q2"), notes, legacy), /原文ID/);
  await assert.rejects(() => expandReviews(draft("Q3"), notes, newer), /原文ID/);
  for (const pin of [legacy, newer]) {
    await assert.rejects(() => expandReviews(draft("Q1"), [{ ...notes[0], text: notes[0].text + " " }], pin), /照合/);
  }
  await assert.rejects(() => expandReviews(draft("Q1"), notes, "0".repeat(64)), /照合/);
  const changed = structuredClone(agents);
  changed[1].menuInventory![0].price = "1円";
  const pin = await reviewIndexHash(agents, true);
  await assert.rejects(() => expandReviews(compact(), changed, pin), /照合/);
});
