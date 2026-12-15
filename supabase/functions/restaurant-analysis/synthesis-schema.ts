type Schema = Record<string, unknown>;
const string: Schema = { type: "string" };
const strings: Schema = { type: "array", items: string };
const list = (items: Schema): Schema => ({ type: "array", items });
const choice = (...values: string[]): Schema => ({ type: "string", enum: values });
const object = (properties: Record<string, Schema>): Schema => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const textFields = (names: string[]) => Object.fromEntries(names.map(name => [name, string]));

// Objects avoid heterogeneous positional tuples and accidental nested arrays.
// The model chooses only server-issued quote IDs; literal fallback still goes
// through the existing byte-exact quotation and source validation.
export function synthesisSchema(quoteIds: string[], productIds: string[], coverageIds: string[], focus: boolean) {
  const literal = object({ agentId: choice("market", "gourmet", "social"), claim: string });
  const review = object({ decision: choice("supported", "conditional", "unverified", "rejected"), reason: string, sources: strings });
  const quoted = object(Object.fromEntries([...new Set(quoteIds)].map(id => [id, { anyOf: [{ $ref: "#/$defs/review" }, { type: "null" }] }])));
  const section = object({ ...textFields(["title", "body"]), columns: strings, rows: list(strings), sources: strings });
  const sectionIds = ["scope", "positioning", "listings", "menu", "conversion", "voices", "competition", "uncertainties", "execution", "measurement", ...(focus ? ["focus"] : [])];
  const patch = object(Object.fromEntries(["name", "price", "conditions", "site", "source"].map(k => [k, { type: ["string", "null"] }])));
  const schema = object({
    formatVersion: choice("structured_v1"), critique: string,
    report: object({
      ...textFields(["overallAssessment", "keyMessage", "detailedReport"]),
      strengths: strings, limitations: strings,
      webSources: list(object({ id: { type: "string", pattern: "^W[1-9][0-9]*$" }, url: string })),
      claimReviews: quoted,
      literalClaimReviews: list(object({ citation: literal, ...(review.properties as Record<string, Schema>) })),
      productReviews: object(Object.fromEntries(productIds.map(id => [id, { $ref: "#/$defs/productReview" }]))),
      researchCoverage: object(Object.fromEntries(coverageIds.map(id => [id, { $ref: "#/$defs/coverage" }]))),
      keyFindings: list(object({ ...textFields(["id", "title", "issue", "evidence", "impact", "counterpoint", "verification", "action"]),
        severity: choice("high", "medium", "low"), confidence: choice("confirmed", "inferred", "unverified"), scope: choice("store", "research", "verification"), sources: strings })),
      actionPlan: list(object({ ...textFields(["action", "reason", "owner", "deliverable", "verification", "metric", "baseline", "target", "effort", "timing"]),
        priority: choice("P0", "P1", "P2"), scope: choice("store", "research", "verification"), findingIds: strings, steps: strings })),
      detailSections: object(Object.fromEntries(sectionIds.map(id => [id, { $ref: "#/$defs/section" }]))),
      additionalSections: list(object({ id: string, ...(section.properties as Record<string, Schema>) })),
    }),
  });
  schema.$defs = { review, section,
    coverage: object({ ...textFields(["site", "scope", "limitation"]), status: choice("verified", "partial", "unavailable"), sources: strings }),
    productReview: object({ status: choice("confirmed", "corrected", "unverified", "rejected"), reason: string, sources: strings, corrected: { anyOf: [patch, { type: "null" }] } }),
  };
  return { type: "json_schema", name: "restaurant_analysis_v1", strict: true, schema };
}

export const STRUCTURED_REPORT_INSTRUCTIONS = `\n【API側の出力スキーマ】
formatVersionはstructured_v1。今回のAPIスキーマのオブジェクト形式を、前述の配列行の記入例より優先する。
claimReviewsはQ番号・L番号をキーとしたオブジェクト。審査する番号の値は{decision,reason,sources}、審査対象でない番号はnull。同じ番号は1箇所にだけ記載する。番号がない原文のみliteralClaimReviewsに{citation:{agentId,claim},decision,reason,sources}で逐語引用する。番号で審査した同じ原文をliteralClaimReviewsへ重複記載しない。
productReviewsは商品IDをキーとしたオブジェクトで、値は{status,reason,sources,corrected}。訂正しない行のcorrectedはnull。訂正行のcorrectedには5項目を用意し、変更しない項目はnull、変更する項目だけ完全な値にする。
researchCoverageは対象ID、detailSectionsは必須章IDをキーにしたオブジェクト。対応する内容を各キーの値に書く。追加章だけadditionalSectionsに{id,title,body,columns,rows,sources}を記入する。
webSourcesは[{id:"W1",url:"検索で実際に取得したURL"}]。定義がなければ空配列。表がない章はcolumns/rowsを空配列にする。出典・引用・商品・判断を捏造してスキーマを埋めない。`;

// Convert wire structure only. No source, quotation, decision or prose repair.
export function decodeStructuredReport(output: any) {
  if (output?.formatVersion !== "structured_v1") return output;
  const report = output.report;
  const dictionary = (v: any) => !!v && typeof v === "object" && !Array.isArray(v);
  if (!report || !dictionary(report.claimReviews) || !dictionary(report.productReviews) || !dictionary(report.researchCoverage)
    || !dictionary(report.detailSections) || !Array.isArray(report.literalClaimReviews) || !Array.isArray(report.additionalSections) || !Array.isArray(report.webSources)) throw new Error("構造化レポートの審査欄が不完全です。");
  const webSources: Record<string, string> = Object.create(null);
  for (const source of report.webSources) {
    if (!source || !/^W[1-9]\d*$/.test(source.id) || typeof source.url !== "string" || source.id in webSources) throw new Error("検索出典のIDが不正または重複しています。");
    webSources[source.id] = source.url;
  }
  const compact = Object.entries(report.claimReviews).filter(([, row]) => row !== null).map(([citation, row]: [string, any]) => ({ ...row, citation }));
  const claimReviews = [...compact, ...report.literalClaimReviews].map((row: any) => {
    if (!row || Array.isArray(row)) throw new Error("構造化された主張審査が必要です。");
    const ref = row.citation;
    if (!(typeof ref === "string" && /^(?:Q[1-9]\d*|L[1-9]\d*_[1-9]\d*)$/.test(ref))
      && !(ref && ["market", "gourmet", "social"].includes(ref.agentId) && typeof ref.claim === "string")) throw new Error("審査原文の参照が不正です。");
    return [typeof ref === "string" ? ref : [ref.agentId, ref.claim], row.decision, row.reason, row.sources];
  });
  const productReviews = Object.entries(report.productReviews).map(([id, value]: [string, any]) => {
    const row = value && { ...value, id };
    if (!row || Array.isArray(row) || (row.status === "corrected" ? !row.corrected || typeof row.corrected !== "object" || Array.isArray(row.corrected) : row.corrected !== null)) throw new Error("商品の訂正形式が不正です。");
    const result = [row.id, row.status, row.reason, row.sources];
    if (row.status === "corrected") result.push(Object.fromEntries(Object.entries(row.corrected).filter(([, v]) => v !== null)));
    return result;
  });
  const { literalClaimReviews: _literal, additionalSections, ...content } = report;
  return { ...output, report: { ...content, webSources, claimReviews, productReviews,
    researchCoverage: Object.entries(report.researchCoverage).map(([targetId, row]: [string, any]) => ({ ...row, targetId })),
    detailSections: [...Object.entries(report.detailSections).map(([id, row]: [string, any]) => ({ ...row, id })), ...additionalSections],
  } };
}
