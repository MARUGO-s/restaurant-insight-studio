import { answerSharedQuestion, type HistoricalReport } from "./question.ts";
import { boundedJson, rpc, serviceRequest } from "./transport.ts";
import { reportShareTokenPattern } from "../_shared/report-share-token.ts";

const responseHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-report-share-token, x-report-view-grant",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
};
const json = (body: unknown, status: number, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...responseHeaders, "Content-Type": "application/json", ...extraHeaders } });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const records = (value: unknown) => Array.isArray(value) ? value.filter(isRecord) : [];
const textFields = (record: Record<string, unknown>, fields: string[]) =>
  Object.fromEntries(fields.flatMap((key) => typeof record[key] === "string" ? [[key, record[key]]] : []));

function publicSourceUrls(value: unknown) {
  return strings(value).filter((source) => {
    try {
      const url = new URL(source);
      return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
    } catch { return false; }
  });
}

// Match the public renderer's five numeric chart formats; never copy arbitrary keys.
function publicChart(raw: unknown) {
  if (!isRecord(raw) || !Array.isArray(raw.rows) || !raw.rows.length || raw.rows.length > 100) return;
  const { kind, denominator } = raw;
  const measure = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
  if (kind !== "scores" && kind !== "spend" && kind !== "distribution" && kind !== "topics" && kind !== "photos") return;
  if (denominator !== undefined && (!measure(denominator) || !Number.isInteger(denominator) || !denominator)) return;
  const rows = [];
  for (const entry of raw.rows) {
    if (!isRecord(entry)) return;
    const { label, value, secondary } = entry;
    if (typeof label !== "string" || !label.trim() || label.length > 120 || /\p{Cc}/u.test(label) || !measure(value)) return;
    if (kind === "spend") {
      if (!measure(secondary)) return;
      rows.push({ label, value, secondary });
    } else {
      if (secondary !== undefined || (kind === "scores" ? value > 5 : !Number.isInteger(value) || !denominator || value > denominator)) return;
      rows.push({ label, value });
    }
  }
  if (kind === "distribution" && (rows.length !== 9 || rows.reduce((n, row) => n + row.value, 0) !== denominator)) return;
  return { kind, rows, denominator };
}

function integratedReport(text: string, forQuestion = false) {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
  } catch {
    // Legacy Markdown has no separate internal fields. Do not send a malformed structured report as Markdown.
    return /^\s*(?:\{|```\s*json\b)/i.test(text) ? null : text;
  }
  if (!isRecord(decoded)) return null;
  const report = isRecord(decoded.report) ? decoded.report : decoded;
  if (!Array.isArray(report.keyFindings)) return null;
  return JSON.stringify({
    ...textFields(report, ["overallAssessment", "keyMessage", "detailedReport"]),
    keyFindings: records(report.keyFindings).map((finding) => ({
      ...textFields(finding, ["id", "scope", "title", "severity", "confidence", "issue", "evidence", "impact", "counterpoint", "verification", "action"]),
      sources: publicSourceUrls(finding.sources),
    })),
    strengths: strings(report.strengths),
    limitations: strings(report.limitations),
    actionPlan: records(report.actionPlan).map((action) => ({
      ...textFields(action, ["scope", "priority", "action", "reason", "effort", "timing", "owner", "deliverable", "metric", "baseline", "target", "verification"]),
      steps: strings(action.steps), findingIds: strings(action.findingIds),
    })),
    researchCoverage: records(report.researchCoverage).map((coverage) => ({
      ...textFields(coverage, ["targetId", "site", "status", "scope", "limitation"]),
      sources: publicSourceUrls(coverage.sources),
    })),
    // Exclude owner-only lineage before projecting section content for readers or AI.
    detailSections: records(report.detailSections).filter((section) => section.id !== "owner-merge-lineage-v1").map((section) => ({
      ...textFields(section, ["title", "body"]), columns: strings(section.columns), chart: publicChart(section.chart),
      ...(forQuestion && typeof section.id === "string" && /^(?:prior|identity|reconciliation|measure|uncertainties)$/.test(section.id)
        ? { chronology: section.id } : {}),
      rows: Array.isArray(section.rows) ? section.rows.filter(Array.isArray).map((row) => row.map((cell) =>
        typeof cell === "string" || typeof cell === "number" ? cell : "")) : [],
      sources: publicSourceUrls(section.sources),
    })),
    productInventory: records(report.productInventory).map((product) => ({
      ...textFields(product, ["id", "name", "price", "conditions", "site", "reviewStatus", "reviewReason"]),
      source: publicSourceUrls([product.source])[0] ?? "",
    })),
    qualityGate: isRecord(report.qualityGate) && typeof report.qualityGate.version === "number" ? { version: report.qualityGate.version } : undefined,
  });
}

const readOpenShare = "restaurant_insight_read_open_share";
const lookupReport = (token: string, grant: string) => rpc(readOpenShare, { p_token: token, p_grant: grant });
const empty = (status: number) => new Response(null, {status, headers: responseHeaders});
const failure = (status: unknown) => empty(status === "denied" ? 403 : status === "limited" ? 429 : status === "duplicate" ? 409 : 503);
const exactKeys = (body: Record<string,unknown>, keys: string[]) => Object.keys(body).length === keys.length && keys.every(k=>Object.hasOwn(body,k));
const capability = (s: unknown): s is string => typeof s === "string" && s.length === 64 && reportShareTokenPattern.test(s);

const uuid = (s: unknown): s is string => typeof s === "string" && s.length === 36 && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(s);
const historyReportBytes = 47_000, maxHistorySources = 4;
// A valid JSON document stored as text can double in size when quotes, backslashes,
// and JSON whitespace are escaped again in the PostgreSQL receipt. Allow envelope overhead.
const historyRpcBytes = 384_000;

async function boundedRpc(name: string, args: Record<string, unknown>, maxBytes: number) {
  const res = await serviceRequest(`rpc/${name}`, "POST", args);
  if (Number(res.headers.get("Content-Length")) > maxBytes) {
    void res.body?.cancel().catch(() => {});
    throw new Error("Invalid body");
  }
  return boundedJson(res, maxBytes);
}

function hasMerge(text: string) {
  try {
    const decoded: unknown = JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
    return isRecord(decoded) && isRecord((isRecord(decoded.report) ? decoded.report : decoded).merge);
  } catch { return false; }
}

async function questionHistory(token: string, grant: string, requestId: string, currentAt: string) {
  const data = await boundedRpc("restaurant_insight_question_history", {
    p_token: token, p_grant: grant, p_request_id: requestId,
  }, historyRpcBytes);
  if (!isRecord(data)) throw new Error("Invalid source receipt");
  if (data.status === "denied") return null;
  if (data.status === "standalone" && exactKeys(data, ["status"])) return undefined;
  if (data.status !== "ok" || !Array.isArray(data.sources) || data.sources.length > maxHistorySources ||
    typeof data.omitted !== "number" || !Number.isSafeInteger(data.omitted) || data.omitted < 0 ||
    data.omitted + data.sources.length > 8) {
    throw new Error("Invalid source receipt");
  }
  const sources: HistoricalReport[] = [];
  const encoder = new TextEncoder();
  let omitted = data.omitted;
  for (const row of data.sources) {
    if (!isRecord(row) || typeof row.report !== "string" || typeof row.createdAt !== "string" ||
      encoder.encode(row.report).length > historyReportBytes || hasMerge(row.report) ||
      !Number.isFinite(Date.parse(row.createdAt)) || !(Date.parse(row.createdAt) < Date.parse(currentAt))) {
      omitted++;
      continue;
    }
    const report = integratedReport(row.report, true);
    // The direct historical path accepts a structured, projected report only.
    if (!report?.startsWith("{")) { omitted++; continue; }
    sources.push({ report, createdAt: row.createdAt });
  }
  sources.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return { sources, omitted };
}

function projectShare(row: unknown) {
  if (!isRecord(row) || typeof row.storeName !== "string" || typeof row.createdAt !== "string" || typeof row.report !== "string") return null;
  const report = integratedReport(row.report);
  return report?.trim() ? {storeName: row.storeName, createdAt: row.createdAt, report, reportSources: publicSourceUrls(row.reportSources),
    ...(row.questionEnabled === true ? { questionEnabled: true } : {})} : null;
}

export async function handlePublicReportShare(request: Request, lookup?: typeof lookupReport) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: responseHeaders });
  if (request.method !== "GET" && request.method !== "POST") return json({error:"利用できない操作です。"}, 405, { Allow: "GET, POST, OPTIONS" });
  const token = request.headers.get("X-Report-Share-Token"), grant = request.headers.get("X-Report-View-Grant");
  try {
    if (request.method === "GET") {
      if (!grant) return empty(401);
      if (!capability(token) || !capability(grant)) return empty(403);
      const share = projectShare(await (lookup ?? lookupReport)(token, grant));
      return share ? json(share,200) : empty(403);
    }
    if (!capability(token) || request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return empty(403);
    const body = await boundedJson(request, 8192).catch(()=>null);
    if (!isRecord(body)) return empty(403);
    if (body.action === "open" && exactKeys(body,["action","password"])) {
      if (typeof body.password !== "string" || !body.password || new TextEncoder().encode(body.password).byteLength > 72 || body.password.includes("\u0000")) return empty(403);
      const result = await rpc("restaurant_insight_open_share", {p_token:token,p_password:body.password});
      if (!isRecord(result)) return empty(503);
      // Keep the pre-open response opaque. A question reservation failure, on the other hand,
      // does not invalidate a viewer’s existing grant.
      if (result.status !== "ok") return result.status === "unavailable" ? empty(403) : failure(result.status);
      return capability(result.grant) ? json({grant:result.grant},200) : empty(503);
    }
    if (body.action === "quota" && exactKeys(body,["action"])) {
      if (!capability(grant)) return empty(403);
      const result = await rpc("restaurant_insight_shared_question_remaining", {p_token:token,p_grant:grant});
      if (!isRecord(result)) return empty(503);
      if (result.status === "denied") return empty(403);
      const n = result.remaining;
      return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 10 ? json({remaining:n},200) : empty(503);
    }
    if (body.action === "question" && exactKeys(body,["action","question","requestId"])) {
      if (!capability(grant) || !uuid(body.requestId) || typeof body.question !== "string" || body.question.length > 2000 || !body.question.trim()) return empty(403);
      const gate = await boundedRpc("restaurant_insight_reserve_shared_question", {p_token:token,p_grant:grant,p_request_id:body.requestId}, 1024);
      if (!isRecord(gate)) return empty(503);
      if (gate.status !== "ok") return failure(gate.status);
      if (!uuid(gate.userId) || !uuid(gate.reportId)) return empty(503);
      const raw = lookup ? await lookup(token,grant) : await boundedRpc(readOpenShare, {p_token:token,p_grant:grant}, 2_000_000);
      const share = projectShare(raw);
      if (!share?.questionEnabled) return empty(403);
      if (!isRecord(raw) || typeof raw.report !== "string") return empty(503);
      // Persisted report kind and bound grant/reservation are verified together by the RPC.
      const history = await questionHistory(token, grant, body.requestId, share.createdAt);
      if (history === null) return empty(403);
      const report = integratedReport(raw.report, true);
      if (!report) return empty(403);
      const answer = await answerSharedQuestion({ ...share, report }, body.question, token, grant, gate.userId, gate.reportId, history);
      const note = !history?.omitted ? "" : history.sources.length
        ? "※ 参照できない元レポートがあります。共有された統合版と、参照できた元資料の範囲で回答しています。"
        : "※ 参照できない元レポートがあります。元資料は直接参照できないため、この回答は共有された統合版の記載のみに基づきます。";
      return json({ answer: note ? `${answer}\n\n${note}` : answer }, 200);
    }
    return empty(403);
  } catch { return empty(503); }
}
