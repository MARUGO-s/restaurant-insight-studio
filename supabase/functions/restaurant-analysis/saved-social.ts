import { evidenceKey, type SocialScope } from "./social-reuse.ts";
import { normalizeText, officialStoreIdentity } from "./store-identity.ts";

type Store = { storeName: string; storeUrl: string };
type Note = { text: string; sources: string[]; note: string; reportIds: string[] };
const DAY = 86_400_000;
const field = (v: unknown) => typeof v === "string" ? v.trim() : "";
const list = (v: unknown): any[] => Array.isArray(v) ? v : [];

function webUrl(value: unknown) {
  if (typeof value !== "string" || !/^https?:\/\/[^\s<>"`\\]+$/i.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url;
  } catch { /* Not a recorded web URL. */ }
}

function branchUrl(value: string) {
  const u = webUrl(value);
  if (!u) return "";
  for (const k of [...u.searchParams.keys()]) if (/^(utm_.*|gclid|fbclid)$/i.test(k)) u.searchParams.delete(k);
  u.searchParams.sort();
  // Other parameters and hash routes can identify different branches.
  return u.host.replace(/^www\./, "") + u.pathname.replace(/\/+$/, "") + u.search + u.hash;
}

// Both fields must agree independently. A URL must not silently rewrite a conflicting name.
export function matchesSavedStore(input: Store, row: any): boolean {
  const url = branchUrl(input.storeUrl);
  const name = field(input.storeName), other = field(row?.store_name);
  if (!url || !name || !other || url !== branchUrl(field(row?.store_url))) return false;
  const one = officialStoreIdentity(name), two = officialStoreIdentity(other);
  const catalog = officialStoreIdentity("", input.storeUrl);
  if (catalog && (catalog.name !== one?.name || catalog.name !== two?.name)) return false;
  return normalizeText(one?.name ?? name) === normalizeText(two?.name ?? other);
}

function excerpt(value: string, limit: number) {
  if (value.length <= limit) return value;
  if (limit < 7) return "";
  const prefix = value.slice(0, limit - 6);
  const end = Math.max(prefix.lastIndexOf("。"), prefix.lastIndexOf("\n"));
  return end < 0 ? "" : prefix.slice(0, end + 1).trimEnd() + "〔後略〕";
}

// The X section is frequently near the end of a 30k-character report.
// Select by heading before budgeting, so long menu tables never displace it.
function checkerParts(value: unknown, latest: boolean): string[] {
  let data: any = value;
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { return []; }
  }
  const report = data?.report ?? data;
  const sections = list(report?.detailSections);
  const parts: string[] = [];
  function section(title: RegExp, size: number) {
    for (const s of sections) {
      if (!title.test(field(s?.title))) continue;
      const body = excerpt(field(s.body).replace(/目次へ戻る/g, "").replace(/[ \t]+/g, " ").replace(/ *\n\s*/g, "\n").trim(), size);
      if (body) parts.push(field(s.title).slice(0, 70) + "\n" + body);
    }
  }
  section(/^(?:[XＸ]|Twitter|SNS)/i, latest ? 5400 : 3000);
  const summary = excerpt(field(report?.keyMessage) || field(report?.overallAssessment), latest ? 1100 : 420);
  if (summary) parts.push(summary);
  else section(/調査の要点/, latest ? 1100 : 420);
  section(/前回からの変化|推移/, latest ? 1600 : 550);
  if (latest) {
    section(/取得不可|要確認|反証|留保/, 800);
    section(/口コミの傾向/, 1050);
    section(/強みと課題|改善提案|整合性/, 900);
    section(/Instagram/i, 500);
  }
  return parts;
}

// Allow only the owner's actual paid specialist, never a recycled saved-mode or merged synthesis.
function paidAgent(row: any) {
  return list(row.agents).find(a => a?.id === "social" && a.provider === "xAI Grok" &&
    a.status === "done" && !a.partial && field(a.text));
}

// A sequence of monthly deltas can be longer than an entire older-history
// note. Reserve space for both periods and for corrections appended at the end.
function paidParts(text: string, budget: number) {
  const cut = text.indexOf("\n## 過去の体験・発信との比較\n");
  const periods = cut >= 0 ? [text.slice(0, cut), text.slice(cut)] : [text];
  const half = Math.floor((budget - 4) / 2);
  return periods.flatMap((period, i) => {
    const room = budget - 4 - Math.min(half, periods[1 - i]?.length ?? 0);
    if (period.length <= room) return period.split(/\n\s*\n/);
    const tail = period.slice(-Math.floor(room / 3));
    const boundary = tail.search(/[。\n]/);
    const suffix = boundary < 0 ? "" : tail.slice(boundary + 1).trim();
    return [excerpt(period, room - suffix.length - 10), suffix ? "〔末尾抜粋〕\n" + suffix : ""];
  });
}

const link = /https?:\/\/[^\s<>"`\\\[\]（）)。、。「」『』【】〈〉《》［］｛｝／]+/gi;
const dateJst = (time: number) => new Date(time + 9 * 3600_000).toISOString().slice(0, 10);

export function savedSocialNote(kind: SocialScope, input: Store, rows: any[], asOf: string, ownerId: string): Note {
  const bot = kind === "social_recent";
  const label = bot ? "Grok Bot" : "過去のX調査";
  const cutoff = Date.parse(asOf);
  const candidates = rows.filter(r => field(r?.id) && r.deleted_at == null &&
    (bot ? r.source === "gourmet_checker" : r.source === "insight_studio" && !!ownerId && r.user_id === ownerId) &&
    Date.parse(r.created_at) <= cutoff && matchesSavedStore(input, r))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || a.id.localeCompare(b.id));
  const reportIds: string[] = [], blocks: string[] = [];
  const included = new Set<string>(), sources = new Map<string, string>();
  let remaining = bot ? 18_000 : 16_000;
  let first = 0;
  for (const row of candidates) {
    if (remaining < 300 || reportIds.length >= (bot ? 8 : 4)) break;
    if (reportIds.includes(row.id)) continue;
    const latest = reportIds.length === 0;
    const agent = bot ? null : paidAgent(row);
    if (!bot && !agent) continue;
    // Older agents.sources can contain URLs inferred from untrusted prose.
    const urls: string[] = list(bot ? row.report_sources : agent.toolSources)
      .filter(url => webUrl(url) && url.length <= 2048).slice(0, 400);
    const known = new Set(urls);
    const time = Date.parse(row.created_at);
    let block = "";
    const budget = Math.min(remaining, latest ? 12_000 : bot ? 4000 : 5000);
    const parts = bot ? checkerParts(row.report, latest) : paidParts(field(agent.text), budget);
    for (const part of parts) {
      const clean = part.trim().replace(link, u => known.has(u) ? (sources.get(evidenceKey(u)) ?? u) : "〔出典未確認〕");
      if (!clean || included.has(clean)) continue;
      const item = excerpt(clean, budget - block.length - 1);
      if (!item || item.length + 1 > budget - block.length) continue;
      included.add(clean);
      block += "\n" + item;
    }
    if (!block) continue;
    if (latest) first = time;
    reportIds.push(row.id);
    // Imported Bot notes often keep post URLs only in report_sources. Keep
    // their provenance without guessing which table row a link belongs to.
    let posts = "";
    const cited = new Set(block.match(link) ?? []);
    for (const url of urls) {
      const key = evidenceKey(url);
      if (sources.has(key) || sources.size >= 100) continue;
      if (!cited.has(url)) {
        if (!bot) continue;
        if (key.startsWith("x:")) {
          if (block.length + posts.length + url.length + 50 > remaining) continue;
          posts += "\n" + url;
        } else if (!latest) continue;
      }
      sources.set(key, url);
    }
    if (posts) block += "\n保存元の投稿リンク（行との対応は要照合）" + posts;
    blocks.push(`【${label}・${dateJst(time)}保存（日本時間）】${block}`);
    remaining -= block.length;
  }

  if (!reportIds.length) {
    const note = `同じ店舗の${label}の利用可能な記録がありません。対象期間と投稿数は未確認です。`;
    return { reportIds, text: note, note, sources: [] };
  }
  const stale = cutoff - first >= 45 * DAY;
  const note = `${label}の保存資料${reportIds.length}件を参照。最新の保存日は${dateJst(first)}です。` +
    (stale ? "45日以上前のため現在の状況は未確認です。" : "");
  const text = [note, "保存時点の抜粋。保存日と実際の調査日・投稿日・来店日は異なる。本文の検索範囲外は未確認。同じ投稿の再掲は重複。新しいX検索は未実施。", ...blocks].join("\n");
  return { text, note, reportIds, sources: [...sources.values()] };
}
