// Privacy floor for both the read-only viewer and selected-original generation.
const publicFilters: Record<string, string[]> = { mode: ['owner','user'], rvw_part: ['all'], lang: ['ja'], hl: ['ja'], sby: ['D'], srt: ['create','visit'], meal_period: ['dinner','lunch'] };
export function publicSource(href: string, privateIds: string[]) {
  try {
    if (!/^https:\/\//i.test(href) || href.length > 2000) return null;
    const url = new URL(href), decoded = decodeURIComponent(href);
    if (url.username || url.password || url.port || url.hash || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) || /\.(local|localhost|internal|lan|home)$/i.test(url.hostname)) return null;
    if (/[\x00-\x20\x7f\\<>"@]|%[0-9a-f]{2}/i.test(decoded) || privateIds.some(id => id && decoded.toLowerCase().includes(id.toLowerCase()))) return null;
    if (/(?:\/auth\/|login|oauth|token|signature|password|invite|\/share\/|\/redirect|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i.test(decoded)) return null;
    for (const [key, value] of url.searchParams) {
      if (/^(PG|lc|smp|use_type|type|cid|id)$/.test(key) && /^\d{1,21}$/.test(value)) continue;
      if (!Object.hasOwn(publicFilters, key) || !publicFilters[key].includes(value)) return null;
    }
    return url;
  } catch { return null; }
}