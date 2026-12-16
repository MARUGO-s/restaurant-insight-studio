type Schema = Record<string, unknown>;
const string: Schema = { type: "string" };
const strings: Schema = { type: "array", items: string };
const list = (items: Schema): Schema => ({ type: "array", items });
const choice = (...values: string[]): Schema => ({ type: "string", enum: values });
const object = (properties: Record<string, Schema>): Schema => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const textFields = (names: string[]) => Object.fromEntries(names.map(name => [name, string]));
const patchFields = ["name", "price", "conditions", "site", "source"] as const;
// Stay comfortably inside OpenAI's total object-property ceiling even on huge archives;
// any overflow quotations remain reviewable via literalClaimReviews.
export const MAX_SCHEMA_QUOTE_KEYS = 800;

const sectionSchema = () => object({ ...textFields(["title", "body"]), columns: strings, rows: list(strings), sources: strings });
const coverageSchema = () => object({ ...textFields(["site", "scope", "limitation"]), status: choice("verified", "partial", "unavailable"), sources: strings });
const findingSchema = () => object({ ...textFields(["id", "title", "issue", "evidence", "impact", "counterpoint", "verification", "action"]),
  severity: choice("high", "medium", "low"), confidence: choice("confirmed", "inferred", "unverified"), scope: choice("store", "research", "verification"), sources: strings });
const actionSchema = () => object({ ...textFields(["action", "reason", "owner", "deliverable", "verification", "metric", "baseline", "target", "effort", "timing"]),
  priority: choice("P0", "P1", "P2"), scope: choice("store", "research", "verification"), findingIds: strings, steps: strings });

// Objects avoid heterogeneous positional tuples and accidental nested arrays.
// The model chooses only server-issued quote IDs; literal fallback still goes
// through the existing byte-exact quotation and source validation.
export function synthesisSchema(quoteIds: string[], productIds: string[], coverageIds: string[], focus: boolean) {
  const literal = object({ agentId: choice("market", "gourmet", "social"), claim: string });
  const review = object({ decision: choice("supported", "conditional", "unverified", "rejected"), reason: string, sources: strings });
  const pinnedQuoteIds = [...new Set(quoteIds)].slice(0, MAX_SCHEMA_QUOTE_KEYS);
  const quoted = object(Object.fromEntries(pinnedQuoteIds.map(id => [id, { $ref: "#/$defs/nullableReview" }])));
  const section = sectionSchema();
  const sectionIds = ["scope", "positioning", "listings", "menu", "conversion", "voices", "competition", "uncertainties", "execution", "measurement", ...(focus ? ["focus"] : [])];
  const productPatch: Schema = {
    anyOf: patchFields.map(requiredField => object(Object.fromEntries(
      patchFields.map(k => [k, k === requiredField ? string : { type: ["string", "null"] }]),
    ))),
  };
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
      keyFindings: list(findingSchema()),
      actionPlan: list(actionSchema()),
      detailSections: object(Object.fromEntries(sectionIds.map(id => [id, { $ref: "#/$defs/section" }]))),
      additionalSections: list(object({ id: string, ...(section.properties as Record<string, Schema>) })),
    }),
  });
  schema.$defs = { review,
    nullableReview: { anyOf: [{ $ref: "#/$defs/review" }, { type: "null" }] },
    section,
    coverage: coverageSchema(),
    productPatch,
    productReview: {
      anyOf: [
        object({ status: choice("confirmed", "unverified", "rejected"), reason: string, sources: strings, corrected: { type: "null" } }),
        object({ status: choice("corrected"), reason: string, sources: strings, corrected: { $ref: "#/$defs/productPatch" } }),
      ],
    },
  };
  return { type: "json_schema", name: "restaurant_analysis_v1", strict: true, schema };
}

export function mergeSchema() {
  const section = sectionSchema();
  const sectionIds = ["scope", "positioning", "listings", "menu", "conversion", "voices", "competition", "uncertainties", "execution", "measurement", "reconciliation"];
  const schema = object({
    formatVersion: choice("structured_merge_v1"), critique: string,
    report: object({
      ...textFields(["overallAssessment", "keyMessage", "detailedReport"]),
      strengths: strings, limitations: strings,
      researchCoverage: list(object({ targetId: string, ...(coverageSchema().properties as Record<string, Schema>) })),
      keyFindings: list(findingSchema()),
      actionPlan: list(actionSchema()),
      detailSections: object(Object.fromEntries(sectionIds.map(id => [id, { $ref: "#/$defs/section" }]))),
      additionalSections: list(object({ id: string, ...(section.properties as Record<string, Schema>) })),
      conflicts: list(object({
        topic: string,
        accounts: list(object(textFields(["reportId", "sourceLabel", "claim"]))),
        resolution: string,
      })),
      provenance: list(object(textFields(["reportId", "sourceLabel", "createdAt", "usedFor"]))),
    }),
  });
  schema.$defs = { section };
  return { type: "json_schema", name: "restaurant_merge_v1", strict: true, schema };
}

export const STRUCTURED_REPORT_INSTRUCTIONS = `\n【API側の出力スキーマ】
formatVersionはstructured_v1。今回のAPIスキーマのオブジェクト形式を、前述の配列行の記入例より優先する。
claimReviewsはQ番号・L番号をキーとしたオブジェクト。審査する番号の値は{decision,reason,sources}、審査対象でない番号はnull。同じ番号は1箇所にだけ記載する。番号がない原文（および一文中に確認事実と未確認推論が混在し分割して審査する箇所）のみliteralClaimReviewsに{citation:{agentId,claim},decision,reason,sources}で逐語引用する。literalClaimReviewsのcitation.claimは専門調査ノートの連続部分文字列を一字一句変えずに転記し、助詞「は・が・の」の補完や波ダッシュ「〜/～」・ハイフン・全角半角の書き換えをしない。番号で審査した同じ原文をliteralClaimReviewsへ重複記載しない。未確認・条件付き・不採用とした主張の文言をconfidence=confirmedの課題のtitle/issue/evidenceに書かず、留保・反論はcounterpointまたはuncertainties章に記載する。
productReviewsは商品IDをキーとしたオブジェクトで、値は{status,reason,sources,corrected}。訂正項目が1つもない行（confirmed/unverified/rejected）のcorrectedは必ずnullにする。訂正がある行のみstatusをcorrectedにし、correctedの5項目のうち変更しない項目はnull、変更する項目（最低1項目）だけ完全な値にする。
researchCoverageは対象ID、detailSectionsは必須章IDをキーにしたオブジェクト。対応する内容を各キーの値に書く。追加章だけadditionalSectionsに{id,title,body,columns,rows,sources}を記入する。
表を作る章はcolumnsの列数とrowsの全行のセル数を必ず一致させる。表がない章はcolumnsとrowsをともに空配列[]にする。webSourcesは[{id:"W1",url:"検索で実際に取得したURL"}]で、実際にsourcesで参照するIDだけを登録し、未使用のIDは登録しない（定義がなければ空配列）。
sourcesが空配列[]の項目では、claimReviews/literalClaimReviewsのdecisionにsupported/conditionalを使わず必ずunverified（またはrejected）とし、keyFindingsのconfidenceにconfirmedを使わず必ずunverifiedまたはinferredとし、researchCoverageのstatusにverifiedを使わず必ずpartialまたはunavailableとし、productReviewsのstatusにconfirmed/correctedを使わない（サーバーの未取得記録やscope=researchの作業・調査制約に関する項目であっても、根拠URLがない場合はunverifiedまたはinferredとする）。
sourcesとwebSourcesには、出典URL台帳のSRC番号、または今回の自分のweb_searchツール呼び出しで実際に開いて取得したURLだけを指定する。専門調査の説明文や店舗トップのメニュー名から推測・合成した未閲覧サブページURL（未取得の/drink/・/food/・/menu/・個別口コミURLなど）は絶対に登録・引用せず、取得済みの店舗トップのSRC番号を使う。出典・引用・商品・判断を捏造してスキーマを埋めない。`;

export const STRUCTURED_MERGE_INSTRUCTIONS = `\n【API側の出力スキーマ】
formatVersionはstructured_merge_v1。detailSectionsは必須10章（scope,positioning,listings,menu,conversion,voices,competition,uncertainties,execution,measurement）と最後のreconciliation章をキーとするオブジェクトで出力し、追加章がある場合のみadditionalSections配列に入れる。表がある章はcolumnsの列数とrowsの各行の要素数を必ず一致させ、表がない章はcolumnsとrowsを空配列[]にする。出典には元レポートの出典台帳または今回検索ツールで実際に取得した公式URLのみを使う。`;

// Convert wire structure only. No source, quotation, decision or prose repair.
export function decodeStructuredReport(output: any) {
  const dictionary = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
  if (output?.formatVersion === "structured_merge_v1") {
    const report = output.report;
    if (!report || !dictionary(report.detailSections) || !Array.isArray(report.additionalSections)) {
      throw new Error("構造化統合レポートの章構成が不完全です。");
    }
    const orderedIds = ["scope", "positioning", "listings", "menu", "conversion", "voices", "competition", "uncertainties", "execution", "measurement", "reconciliation"];
    const { additionalSections, ...content } = report;
    const known = orderedIds.filter(id => Object.hasOwn(report.detailSections, id)).map(id => ({ ...report.detailSections[id], id }));
    const rest = Object.entries(report.detailSections).filter(([id]) => !orderedIds.includes(id)).map(([id, row]: [string, any]) => ({ ...row, id }));
    return { ...output, report: { ...content, detailSections: [...known, ...additionalSections, ...rest] } };
  }
  if (output?.formatVersion !== "structured_v1") return output;
  const report = output.report;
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
  const isEmptyPatchObject = (value: unknown) => dictionary(value)
    && Object.keys(value).every(k => (patchFields as readonly string[]).includes(k) && value[k] === null);
  const productReviews = Object.entries(report.productReviews).map(([id, value]: [string, any]) => {
    const row = value && { ...value, id };
    if (!row || Array.isArray(row)) throw new Error(`productReviews[${id}]: 審査行が不正です。`);
    if (row.status === "corrected") {
      if (!dictionary(row.corrected)) throw new Error(`productReviews[${id}]: status=correctedには訂正オブジェクトが必要です。`);
      const patch = Object.fromEntries(Object.entries(row.corrected).filter(([, v]) => v !== null));
      if (!Object.keys(patch).length) throw new Error(`productReviews[${id}]: status=correctedには少なくとも1項目の訂正値が必要です。`);
      return [row.id, row.status, row.reason, row.sources, patch];
    }
    if (row.corrected !== null && row.corrected !== undefined && !isEmptyPatchObject(row.corrected)) {
      throw new Error(`productReviews[${id}]: status=${row.status}には訂正値を指定できません。`);
    }
    return [row.id, row.status, row.reason, row.sources];
  });
  const { literalClaimReviews: _literal, additionalSections, ...content } = report;
  return { ...output, report: { ...content, webSources, claimReviews, productReviews,
    researchCoverage: Object.entries(report.researchCoverage).map(([targetId, row]: [string, any]) => ({ ...row, targetId })),
    detailSections: [...Object.entries(report.detailSections).map(([id, row]: [string, any]) => ({ ...row, id })), ...additionalSections],
  } };
}
