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
