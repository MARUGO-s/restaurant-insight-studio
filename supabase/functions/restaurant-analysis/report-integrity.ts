import { visibleClaimText } from "./claim-quotation-recovery.ts";

// Structural review receipts are not proof that a URL semantically supports a claim.
// The synthesis model must perform that review; these checks reject missing,
// untraceable or internally inconsistent receipts without another paid call.
type InventoryItem = { id: string; name: string; price: string; conditions: string; source: string; site: string };
type ReviewAgent = { id: string; text: string; menuInventory?: InventoryItem[] };
type SourceCheck = (sources: unknown) => boolean;
const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);

export function validateReportIntegrity(report: Record<string, any>, agents: ReviewAgent[], validSources: SourceCheck,
  maskedOriginals: ReadonlyMap<number, string> = new Map(), quoteRefs: ReadonlyMap<number, string> = new Map(),
  canonicalSource: (url: string) => string = url => url) {
  const reviews = report.claimReviews;
  const seen = new Map<string, { decision: string; refs: Set<string>; evidence: Set<string> }>();
  if (!Array.isArray(reviews)) throw new Error("claimReviews: 専門調査の主張審査が必要です");
  const issues: string[] = [];
  for (const [index, review] of reviews.entries()) {
    const path = `claimReviews[${index}]`;
    if (!object(review)) { issues.push(`${path}: 審査オブジェクトが必要です`); continue; }
    const matchingAgents = agents.filter(a => a.id === review.agentId);
    const agent = matchingAgents.length === 1 ? matchingAgents[0] : undefined;
    if (!agent) issues.push(`${path}.agentId: 一意に存在する専門担当idが必要です`);
    // Only the server can supply this witness, never the generated document.
    const original = maskedOriginals.get(index) ?? review.claim;
    if (!nonempty(review.claim)) issues.push(`${path}.claim: 空でない逐語引用が必要です`);
    else if (agent && !agent.text.includes(original)) issues.push(`${path}.claim: 指定担当の原文に連続する逐語引用がありません（安全な太字復元も不成立）`);
    if (!["supported", "conditional", "unverified", "rejected"].includes(review.decision)) issues.push(`${path}.decision: supported/conditional/unverified/rejectedを指定してください`);
    if (!nonempty(review.reason)) issues.push(`${path}.reason: 支持・反証と採否の理由が必要です`);
    const traced = validSources(review.sources);
    if (!traced) issues.push(`${path}.sources: 取得済みの追跡可能なURL配列が必要です`);
    else if (["supported", "conditional"].includes(review.decision) && !review.sources.length) issues.push(`${path}.sources: supported/conditionalには根拠URLが必要です`);
    // Separate listings can repeat one sentence. Require a different pinned
    // occurrence AND a different nonempty set of evidence for every row.
    const key = JSON.stringify([review.agentId, original]);
    const ref = maskedOriginals.has(index) ? "" : quoteRefs.get(index) ?? "";
    const evidence = /^Q[1-9]\d*$/.test(ref) && traced && review.sources.length
      ? JSON.stringify([...new Set<string>(review.sources.map(canonicalSource))].sort()) : "";
    const previous = seen.get(key);
    if (!previous) {
      seen.set(key, { decision: review.decision, refs: new Set([ref]), evidence: new Set([evidence]) });
    } else if (!evidence || previous.evidence.has("") || previous.evidence.has(evidence)
      || previous.refs.has(ref) || previous.decision !== review.decision) {
      issues.push(`${path}.claim: 同じ担当・逐語引用の審査が重複しています`);
    } else {
      previous.refs.add(ref);
      previous.evidence.add(evidence);
    }
  }
  for (const agent of agents) {
    if (agent.text.trim() && !reviews.some(r => object(r) && r.agentId === agent.id)) {
      issues.push(`claimReviews.agentId: 専門担当 ${agent.id} の主要判断の審査がありません`);
    }
  }
  if (issues.length) throw new Error(issues.join("\n"));
  const findings = report.keyFindings ?? [], actions = report.actionPlan ?? [];
  const scopes = ["store", "research", "verification"];
  if (findings.some((f: any) => !scopes.includes(f.scope)) || actions.some((a: any) => !scopes.includes(a.scope)
    || !Array.isArray(a.findingIds) || a.findingIds.some((id: string) => findings.find((f: any) => f.id === id)?.scope !== a.scope))) {
    throw new Error("scope: 課題と対応施策をstore/research/verificationに分類し、異なる分類は分けてください");
  }
  // Literal recurrence only: paraphrases and factual entailment still require human review.
  for (const [index, review] of reviews.entries()) {
    if (review.decision === "supported") continue;
    const original = maskedOriginals.get(index);
    const claims = [review.claim, visibleClaimText(review.claim), ...(original ? [original, visibleClaimText(original)] : [])].flatMap(text => text.split(/[。！？\n]+/))
      .map((s: string) => s.trim()).filter((s: string) => s.length >= 8);
    if (findings.some((f: any) => f.confidence === "confirmed"
      && claims.some((claim: string) => [f.title, f.issue, f.evidence].some(value => typeof value === "string"
        && (value.includes(claim) || visibleClaimText(value).includes(claim)))))) {
      throw new Error(`claimReviews[${index}].claim: 未採用または条件付きの主張を確認済み課題として断定できません`);
    }
  }
  // Bounded detection of the audited completeness-rate defect, not a ban on
  // dimensional rates (円/人, 欄/商品 are valid averages when labelled as such).
  const displayText = JSON.stringify({ overallAssessment: report.overallAssessment, keyMessage: report.keyMessage,
    keyFindings: report.keyFindings, actionPlan: report.actionPlan, detailedReport: report.detailedReport, detailSections: report.detailSections });
  const fieldPerProduct = /(?:条件欄確認数|確認済み条件欄数)\s*[÷/／]\s*(?:対象)?商品数/;
  const productProportion = /確認済み商品数\s*[÷/／]\s*(?:対象)?商品数/;
  const measurement = JSON.stringify((report.detailSections ?? []).filter((s: any) => s.id === "measurement"));
  const changesCountingUnit = actions.some((a: any) => typeof a.metric === "string" && fieldPerProduct.test(a.metric)
    && !/商品当たり|欄\s*[/／]\s*商品/.test(a.metric) && productProportion.test(measurement));
  if (changesCountingUnit || /条件[^。\n"：:=＝]{0,16}率\s*[：:=＝]\s*(?:条件欄確認数|確認済み条件欄数)\s*[÷/／]\s*(?:対象)?商品数/.test(displayText)) {
    throw new Error("KPI: 条件確認率の分子と分母の単位が不一致です。確認済み商品数/商品数と、欄数/商品数を混同しないでください");
  }
  for (const action of actions) {
    const sentences = [action.action, ...(action.steps ?? []), action.verification, action.deliverable]
      .filter((v: unknown): v is string => typeof v === "string").flatMap((s: string) => s.split(/[。\n]/));
    const stopsBeforeConfirmation = sentences.some((s: string) => /(?:成立|確定|送信)(?:する)?前.{0,12}(?:中止|停止|止め|終了)|予約を?(?:確定|成立|送信)せず/.test(s));
    const expectsCompletion = sentences.some((s: string) => /完了メール|予約確認メール|完了画面/.test(s)
      && !/(?:完了メール|予約確認メール|完了画面).{0,16}(?:対象外|確認しない|検証しない|確認できない|検証できない)/.test(s));
    if (stopsBeforeConfirmation && expectsCompletion) throw new Error("予約検証: 成立前に中止する手順では完了メール・完了画面を検証できません。許可付きテスト予約は別施策に分けてください");
  }
  const originalProductInventory = structuredClone(agents.flatMap(a => a.menuInventory ?? []));
  const productReviews = report.productReviews;
  const ids = originalProductInventory.map(item => item.id);
  if (!Array.isArray(productReviews) || productReviews.length !== ids.length || ids.some(id => !nonempty(id))
    || new Set(ids).size !== ids.length || new Set(productReviews.map(r => r?.id)).size !== ids.length
    || productReviews.some(r => !ids.includes(r?.id))) throw new Error("productReviews: 元商品全件と一意に対応する審査が必要です");
  const fields = ["name", "price", "conditions", "site", "source"] as const;
  const productIssues: string[] = [];
  const productInventory = originalProductInventory.map(item => {
    const review = productReviews.find(r => r.id === item.id);
    const path = `productReviews[${item.id}]`;
    if (!object(review)) {
      productIssues.push(`${path}: 審査オブジェクトが必要です`);
      return { ...item, reviewStatus: "unverified", reviewReason: "" };
    }
    const statusValid = ["confirmed", "corrected", "unverified", "rejected"].includes(review.status);
    if (!statusValid) productIssues.push(`${path}.status: confirmed/corrected/unverified/rejectedを指定してください`);
    if (!nonempty(review.reason)) productIssues.push(`${path}.reason: 具体的な審査理由が必要です`);
    if (!Array.isArray(review.sources)) {
      productIssues.push(`${path}.sources: 取得済みの追跡可能なURL配列が必要です`);
    } else {
      const invalidSources = review.sources.filter(source => !validSources([source]));
      if (invalidSources.length) {
        const sample = invalidSources.slice(0, 3).map(source => String(source).slice(0, 160)).join(", ");
        productIssues.push(`${path}.sources: 取得済みの追跡可能なURLではありません（${sample}）`);
      }
    }
    if (statusValid && review.status !== "corrected" && review.corrected !== undefined && review.corrected !== null) {
      productIssues.push(`${path}.corrected: status=${review.status}にはcorrectedを指定できません`);
    }
    let display = { ...item };
    let correctedValid = true;
    if (review.status === "corrected") {
      if (!object(review.corrected) || !fields.every(field => nonempty(review.corrected[field]))) {
        correctedValid = false;
        productIssues.push(`${path}.corrected: 訂正後の商品名・価格・条件・媒体・URLをすべて指定してください`);
      } else {
        display = { id: item.id, name: review.corrected.name, price: review.corrected.price,
          conditions: review.corrected.conditions, site: review.corrected.site, source: review.corrected.source };
      }
    }
    if (["confirmed", "corrected"].includes(review.status) && correctedValid) {
      if (!validSources([display.source]) || !Array.isArray(review.sources) || !review.sources.includes(display.source)) {
        productIssues.push(`${path}.sources: 採用・訂正商品の出典は取得済みURLを審査根拠に含めてください（source=${String(display.source).slice(0, 160)}）`);
      } else {
        const host = new URL(display.source).hostname.toLowerCase();
        if ((host === "gorp.jp" || host.endsWith(".gorp.jp")) && /google\s*(?:マップ|maps)|グーグル\s*マップ/i.test(display.site)) {
          productIssues.push(`${path}: gorp.jpをGoogle マップ媒体として採用できません。媒体名を訂正または採用を保留してください`);
        }
      }
    }
    return { ...display, reviewStatus: review.status, reviewReason: review.reason };
  });
  if (productIssues.length) throw new Error(productIssues.join("\n"));
  return { productInventory, originalProductInventory };
}
