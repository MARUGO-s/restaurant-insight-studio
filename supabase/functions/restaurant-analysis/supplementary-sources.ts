import { gorpTarget, verifyGorpPage } from "./direct-pages.ts";

type StoreInput = Parameters<typeof gorpTarget>[0];
type Origin = { originalHash: string; costId: string | null; responseId: string | null };
type Checkpoint = (value: Record<string, unknown>) => Promise<void>;
type OfficialPage = NonNullable<Awaited<ReturnType<typeof verifyGorpPage>>>;
type StoreCheck = Origin & {version: number; target: NonNullable<ReturnType<typeof gorpTarget>>; page: OfficialPage | null};

// This is independent of the other one-shot checks: a saved draft may already
// have consumed its reservation for a different page. Never repeat a GET after
// a timeout, a failed verification, a lost lease or a damaged checkpoint.
export async function checkOfficialStore(input: StoreInput, missing: string[], observed: string[], origin: Origin,
  saved: StoreCheck | undefined | null, checkpoint: Checkpoint): Promise<OfficialPage | null> {
  if (!origin.costId || !origin.responseId) return null;
  const target = gorpTarget(input, missing, observed);
  if (!target) return null;
  if (saved !== undefined) {
    const page = saved?.page;
    if (saved?.version !== 1 || saved.originalHash !== origin.originalHash || saved.costId !== origin.costId
      || saved.responseId !== origin.responseId || saved.target?.root !== target.root || saved.target.url !== target.url
      || saved.target.name !== target.name || page?.kind !== "gnavi_official" || page.root !== target.root || page.url !== target.url
      || typeof page.title !== "string" || !page.title.trim() || typeof page.text !== "string" || page.text.trim().length < 100
      || !Number.isFinite(Date.parse(page.retrievedAt))) return null;
    return page;
  }
  const key = { version: 1, ...origin, target };
  await checkpoint({ officialStoreCheck: { ...key, page: null } });
  const page = await verifyGorpPage(target);
  if (page) await checkpoint({ officialStoreCheck: { ...key, page } });
  return page;
}

type Inventory = { id: string; source: string };
type Row = Record<string, unknown>;
type Audit = { field: string; index: number; excluded: number; retained: number };
const hasText = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const note = "補足出典の一部は取得記録と照合できませんでした。複数のページで一致したという記述や、補足ページだけに基づく情報は未確認です。";

// Work on an expanded copy of the metered draft. An actual product URL is
// determined by the original item or the explicit correction, never by the
// position of a link in the sources array. Nothing here creates evidence.
// Both the independent integrity and report checks must still pass afterwards.
export function separateSupplementarySources(original: Row, inventory: Inventory[],
  recorded: (url: string) => boolean, canonical: (url: string) => string) {
  const report = structuredClone(original);
  if (!Array.isArray(report.productReviews) || !Array.isArray(report.claimReviews)
    || !Array.isArray(report.limitations)) return null;
  const product = new Map(inventory.map(p => [p.id, p.source]));
  const extras = new Map<string, Set<string>>();
  const changes: Audit[] = [];
  const ids: string[] = [];
  const partition = (row: Row) => {
    if (!Array.isArray(row?.sources) || !row.sources.every(hasText)) return;
    const unknown = row.sources.filter((url: string) => !recorded(url));
    if (!unknown.length) return;
    return { unknown, retained: row.sources.filter(recorded) };
  };
  function apply(row: Row, field: string, index: number, urls: {unknown: string[]; retained: string[]}) {
    changes.push({ field, index, excluded: urls.unknown.length, retained: urls.retained.length });
    row.sources = urls.retained;
  }
  // Only an adopted product with an independently recorded primary URL
  // can establish a supplementary link. A rejected item or an unrelated
  // recorded URL elsewhere in the chapter cannot authorize any changes.
  for (const row of report.productReviews) {
    if (!["confirmed","corrected"].includes(row?.status) || !product.has(row.id) || !hasText(row.reason)) continue;
    const primary = row.status === "corrected" ? row.corrected?.source : product.get(row.id);
    const parts = partition(row);
    if (!parts || !hasText(primary) || !parts.retained.includes(primary)) continue;
    for (const url of parts.unknown) {
      const key = canonical(url);
      const primaries = extras.get(key) ?? new Set<string>();
      primaries.add(canonical(primary));
      extras.set(key, primaries);
    }
  }
  if (!extras.size) return null;
  const tiedToProduct = (parts: {unknown: string[]; retained: string[]}, needPrimary: boolean) =>
    parts.unknown.every(url => {
      const primaries = extras.get(canonical(url));
      return primaries && (!needPrimary || parts.retained.some(other => primaries.has(canonical(other))));
    });
  for (const [i, row] of report.productReviews.entries()) {
    const parts = partition(row);
    if (!parts || !hasText(row.reason) || !product.has(row.id) || !tiedToProduct(parts, false)) continue;
    if (row.status === "confirmed" || row.status === "corrected") {
      const primary = row.status === "corrected" ? row.corrected?.source : product.get(row.id);
      if (!hasText(primary) || !parts.retained.includes(primary)) continue;
    } else if (!["unverified", "rejected"].includes(row.status)) continue;
    apply(row, "productReviews", i, parts);
    ids.push(row.id);
    row.reason = (parts.retained.length ? "取得記録のある出典のみを表示します。" : "出典の取得記録はありません。") +
      "補足ページとの一致は未確認です。原稿の判断（要確認）「" + row.reason + "」";
  }
  // Preserve the review, including any negative or uncertain decision. Never
  // promote an unsupported claim or let a supporting citation disappear alone.
  for (const [i, row] of report.claimReviews.entries()) {
    const parts = partition(row);
    if (!parts || !hasText(row.reason)) continue;
    const adopted = row.decision === "supported" || row.decision === "conditional";
    if (!tiedToProduct(parts, adopted)) continue;
    if (!adopted && !["unverified", "rejected"].includes(row.decision)) continue;
    apply(row, "claimReviews", i, parts);
    if (row.decision === "supported") row.decision = "conditional";
    row.reason = note + " 原稿の判断（要確認）「" + row.reason + "」";
  }
  if (!changes.length) return null;
  // The same supplementary citation may be repeated in coverage and chapter
  // lists. Require independent remaining evidence at every location. Never edit
  // an inline URL, a finding, a quote, the critique or a corrected source.
  for (const field of ["researchCoverage", "detailSections"]) {
    const rows = report[field];
    if (!Array.isArray(rows)) return null;
    for (const [i, row] of rows.entries()) {
      const parts = partition(row);
      if (!parts || !tiedToProduct(parts, true)) continue;
      if (field === "researchCoverage") {
        if (!["verified","partial"].includes(row.status) || !hasText(row.scope) || !hasText(row.limitation)) continue;
        row.status = "partial";
        row.scope = "以下は原稿の申告範囲です。補足ページの取得は未確認です。 " + row.scope;
        row.limitation = note + " " + row.limitation;
      } else {
        if (!hasText(row.body)) continue;
        row.body = note + "\n" + row.body;
      }
      apply(row, field, i, parts);
    }
  }
  report.limitations.unshift("補足出典の確認範囲　" + extras.size + "件のURLは照合できず、出典から除外しました。" +
    (ids.length ? "対象商品は" + ids.join("・") + "です。" : "") +
    "補足ページだけに基づく記述は未確認です。取得記録のある出典を各欄に示しています。");
  return { report, audit: { version: 1, additionalGenerations: 0, distinctExcluded: extras.size, productIds: ids, changes } };
}
