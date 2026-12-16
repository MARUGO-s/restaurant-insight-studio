import { strict as assert } from "node:assert";
import { recoverReviewJson } from "../functions/restaurant-analysis/review-json-recovery.ts";

const q = (id = "Q1") => JSON.stringify([id, "unverified", '理由は「原文」・括弧[ ]と"引用"を保持', []]);
const document = (reviews: string, rest = '"productReviews":[],"detailSections":[{"body":"本文を保持"}]') =>
  `{"critique":"反証を保持","report":{"claimReviews":${reviews},${rest}}}`;
Deno.test("recovers redundant opening wrappers without changing any complete review or other content", () => {
  const partial = JSON.stringify([["social", "逐語の **原文**"], "conditional", "理由", ["SRC1"]]);
  const raw = document(`[${q()},[[${q("Q2")},[${partial},${q("L2_7")}]`);
  assert.throws(() => JSON.parse(raw));
  const result = recoverReviewJson(raw)!;
  assert.equal(result.rows, 4);
  assert.equal(result.removedOpeningBrackets, 3);
  assert.equal(result.removedClosingBrackets, 0);
  assert.equal(result.text, document(`[${q()},${q("Q2")},${partial},${q("L2_7")}]`));
});
Deno.test("many wrappers do not discard rows, decisions or duplicate citations", () => {
  const rows = Array.from({ length: 388 }, (_, i) => q(`Q${i + 1}`));
  const result = recoverReviewJson(document("[" + rows.join(",[") + "]"))!;
  assert.equal(result.rows, 388);
  assert.equal(result.removedOpeningBrackets, 387);
  assert.deepEqual(JSON.parse(result.text).report.claimReviews, rows.map(r => JSON.parse(r)));
});
Deno.test("does not invent missing commas, rows, fields, strings, or truncated content", () => {
  for (const reviews of [
    `[${q()}[${q("Q2")}]`, `[${q()},[${q("Q2").slice(0, -1)}]`,
    `[${q()},["Q2","unverified","reason"]]`, `[${q()},[true]]`,
    `[${q()},[]]`, `[${q()},[${q("Q2")},]`,
  ]) assert.equal(recoverReviewJson(document(reviews)), null, reviews);
  assert.equal(recoverReviewJson(document(`[${q()},[${q("Q2")}]`).slice(0, -1)), null);
  assert.equal(recoverReviewJson(document(`[${q()},[${q("Q2")}]`, '"productReviews":[],"body":"bad\\q"')), null);
});
Deno.test("only the report claim array is eligible, not other fields or duplicate properties", () => {
  const invalid = `[${q()},[${q("Q2")}]`;
  assert.equal(recoverReviewJson(document(invalid).replace('"claimReviews":', '"other":')), null);
  assert.equal(recoverReviewJson(document(invalid, '"claimReviews":[],"productReviews":[]')), null);
  assert.equal(recoverReviewJson(document(`[${q()}]`, '"productReviews":[["bad"],[')), null);
  assert.equal(recoverReviewJson(document(`[${q()},[${q("Q2")}]`).replace('"report":', '"other":')), null);
});

Deno.test("recovers regardless of sibling key order, extra closing brackets, or wrapped productReviews tuples", () => {
  // Non-adjacent key order and claimReviews at the very end of report
  const reordered = `{"critique":"反証","report":{"overallAssessment":"評価","claimReviews":[${q("Q1")},[${q("Q2")}]],"keyMessage":"要点","productReviews":[]}}`;
  const r1 = recoverReviewJson(reordered)!;
  assert.equal(r1.rows, 2);
  assert.equal(r1.removedOpeningBrackets, 1);
  assert.equal(r1.removedClosingBrackets, 1);
  assert.equal(JSON.parse(r1.text).report.claimReviews.length, 2);

  const atEnd = `{"critique":"反証","report":{"productReviews":[],"overallAssessment":"評価","claimReviews":[${q("Q1")},${q("Q2")}]]}}`;
  const r2 = recoverReviewJson(atEnd)!;
  assert.equal(r2.removedOpeningBrackets, 0);
  assert.equal(r2.removedClosingBrackets, 1);
  assert.equal(JSON.parse(r2.text).report.claimReviews.length, 2);

  // Wrapped productReviews tuples (both confirmed and corrected)
  const p1 = JSON.stringify(["M1", "confirmed", "掲載一致", ["SRC1"]]);
  const p2 = JSON.stringify(["M2", "corrected", "媒体名訂正", ["SRC1"], { site: "食べログ" }]);
  const wrappedProducts = document(`[${q("Q1")}]`, `"productReviews":[${p1},[[${p2}]],"detailSections":[{"body":"本文"}]`);
  const r3 = recoverReviewJson(wrappedProducts)!;
  assert.equal(r3.rows, 2);
  assert.equal(r3.removedOpeningBrackets, 2);
  assert.equal(r3.removedClosingBrackets, 1);
  assert.deepEqual(JSON.parse(r3.text).report.productReviews, [JSON.parse(p1), JSON.parse(p2)]);
});
