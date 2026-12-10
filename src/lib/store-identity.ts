import storeCatalog from "../../supabase/functions/restaurant-analysis/store-catalog.json";

type CatalogStore = { name: string; url: string };
type NamedStore = { storeName: string; storeUrl?: string | null; unverifiedHermesSlug?: string };

// Match the importer’s exact branch paths; a hostname alone cannot distinguish 四谷 and エス.
const hermesOfficialUrls = new Map([
  ["marugo-yotsuya", "https://marugo-s.com/yotsuya/"], ["marugo-s", "https://marugo-s.com/s/"],
  ["marugo-shinjuku", "https://bar-maru5.com/"], ["sushi-koruri", "https://sushi-koruri.com/"],
  ["bistro-cavacava", "https://www.bistro-cavacava.com/"],
]);
export function hermesBranch(slug: string, name: string): NamedStore {
  const url = hermesOfficialUrls.get(slug);
  return url ? { storeName: name, storeUrl: url } : { storeName: name, storeUrl: "", unverifiedHermesSlug: slug };
}
export function reportStoreKey(report: NamedStore) {
  return report.unverifiedHermesSlug !== undefined ? `hermes:${report.unverifiedHermesSlug}` : storeIdentityKey(report.storeName, report.storeUrl ?? "");
}

const CATALOG = storeCatalog as CatalogStore[];

const NAME_ALIASES: Record<string, string> = {
  bistrocavacava: "ビストロ サヴァサヴァ",
  "bistro cavacava": "ビストロ サヴァサヴァ",
  cavacava: "ビストロ サヴァサヴァ",
  "サヴァサヴァ": "ビストロ サヴァサヴァ",
  "ビストロサヴァサヴァ": "ビストロ サヴァサヴァ",
  "マルゴ四谷": "マルゴ 四谷",
  "四谷マルゴ": "マルゴ 四谷",
  "marugo yotsuya": "マルゴ 四谷",
  marugoyotsuya: "マルゴ 四谷",
  "マルゴエス": "マルゴエス",
  marugos: "マルゴエス",
  "marugo s": "マルゴエス",
  "marugo-s": "マルゴエス",
  "マルゴs": "マルゴエス",
  "マルゴｓ": "マルゴエス",
  "マルゴ エス": "マルゴエス",
  "マルゴセカンド": "マルゴ セカンド",
  "マルゴグランデ": "マルゴ グランデ",
  "焼肉marugo": "焼肉MARUGO",
  yakinikumarugo: "焼肉MARUGO",
};

export function normalizeText(value: string) {
  return value.normalize("NFKC").replace(/\s+/g, "").toLocaleLowerCase("ja");
}

export function normalizeStoreUrl(url: string) {
  try {
    const parsed = new URL(url.trim());
    if (!["http:", "https:"].includes(parsed.protocol)) return "";
    const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
    const path = parsed.pathname.replace(/\/+$/, "") || "";
    return `${host}${path}`;
  } catch {
    return url.normalize("NFKC").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
  }
}

function catalogByUrl(url: string) {
  const key = normalizeStoreUrl(url);
  if (!key) return undefined;
  return CATALOG.find((store) => normalizeStoreUrl(store.url) === key);
}

function catalogByName(name: string) {
  const compact = normalizeText(name);
  if (!compact) return undefined;
  const direct = CATALOG.find((store) => normalizeText(store.name) === compact);
  if (direct) return direct;
  const folded = name.normalize("NFKC").trim().toLocaleLowerCase("ja");
  const alias = NAME_ALIASES[compact] ?? NAME_ALIASES[folded];
  if (alias) return CATALOG.find((store) => store.name === alias);
  return undefined;
}

export function officialStoreIdentity(name: string, url = "") {
  // A supplied path is branch evidence, not a hint a name alias can overwrite.
  return url.trim() ? catalogByUrl(url) : catalogByName(name);
}

export function storeIdentityKey(name: string, url = "") {
  const official = officialStoreIdentity(name, url);
  if (official) return `catalog:${normalizeStoreUrl(official.url) || normalizeText(official.name)}`;
  const normalizedUrl = normalizeStoreUrl(url);
  if (normalizedUrl) return `url:${normalizedUrl}`;
  const compact = normalizeText(name);
  return compact ? `name:${compact}` : "name:unknown";
}

export function officialDisplayName(name: string, url = "") {
  return officialStoreIdentity(name, url)?.name ?? name.trim();
}

export function officialDisplayUrl(name: string, url = "") {
  return officialStoreIdentity(name, url)?.url ?? url.trim();
}

export function groupReportsByStore<T extends NamedStore>(reports: T[]) {
  const groups = new Map<string, { key: string; storeName: string; storeUrl: string; reports: T[] }>();
  for (const report of reports) {
    const key = reportStoreKey(report);
    const existing = groups.get(key);
    if (existing) existing.reports.push(report);
    else {
      groups.set(key, {
        key,
        storeName: report.unverifiedHermesSlug !== undefined ? `${report.storeName}（支店未照合: ${report.unverifiedHermesSlug}）` : officialDisplayName(report.storeName, report.storeUrl ?? ""),
        storeUrl: report.unverifiedHermesSlug !== undefined ? "" : officialDisplayUrl(report.storeName, report.storeUrl ?? ""),
        reports: [report],
      });
    }
  }
  return [...groups.values()].sort((a, b) => b.reports.length - a.reports.length || a.storeName.localeCompare(b.storeName, "ja"));
}
