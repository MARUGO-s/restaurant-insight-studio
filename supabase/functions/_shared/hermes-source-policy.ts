// Canonical weekly branch identities and public evidence URL policy, shared by ingest and merge.
export const LABELS = {
  "marugo-shinjuku": ["MARUGO 新宿三丁目 1号店", "bar-maru5.com", "/"],
  "marugo-yotsuya": ["マルゴ四谷 / MARUGO YOTSUYA", "marugo-s.com", "/yotsuya"],
  "sushi-koruri": ["鮨こるり / SUSHI KORURI", "sushi-koruri.com", "/"],
  "bistro-cavacava": ["BISTRO CAVA CAVA（ビストロ サヴァサヴァ）", "bistro-cavacava.com", "/"],
  "marugo-s": ["マルゴエス / MARUGO S", "marugo-s.com", "/s"],
} as const;
const URL_HOSTS = new Set(
  "bar-maru5.com marugo-s.com sushi-koruri.com bistro-cavacava.com tabelog.com selection.tabelog.com retty.me restaurant.ikyu.com r.gnavi.co.jp www.hotpepper.jp x.com www.instagram.com instagram.com yoyaku.toreta.in reserve.toretaasia.com www.google.com maps.google.com www.google.co.jp map.yahoo.co.jp atpress.ne.jp www.atpress.ne.jp g757426.gorp.jp g757428.gorp.jp www.tokyo-dome.co.jp tokyo-dome.co.jp 05-marugo-group.com maps.app.goo.gl tblg.k-img.com imgfp.hotp.jp"
    .split(" "),
);
for (const [, host] of Object.values(LABELS)) URL_HOSTS.add("www." + host);
export const SECRET =
  /(?:\b(?:sbp_|sb_secret_|sk-(?:proj-)?|gh[pousr]_|github_pat_|AIza)[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.|-----BEGIN .*?PRIVATE KEY|\b(?:bearer\s+\S+|(?:secret|signature|token|password|apikey|api_key|access_key)\s*[=:]\s*\S+))/i;
const FILTERS: Record<string, readonly string[]> = {
  mode: ["owner", "user"],
  rvw_part: ["all"],
  lang: ["ja"],
  hl: ["ja"],
  sby: ["D"],
  srt: ["create", "visit"],
  meal_period: ["dinner", "lunch"],
};
export function checkedUrl(s: string): URL | null {
  if (!s.startsWith("https://") || s.length > 2000 || /[\s<>"\\]/.test(s)) return null;
  try {
    const decoded = decodeURIComponent(s), u = new URL(s);
    const path = decodeURIComponent(u.pathname);
    if (
      !URL_HOSTS.has(u.host) || u.username || u.password || u.hash || SECRET.test(decoded) ||
      /[\u0000-\u001f<>"\\]/.test(decoded) ||
      /(?:login|oauth|token|signature|private|password|invite|\/auth\/|\/share\/|\/redirect|\.\.|:\/\/|%[0-9a-f]{2})/i
        .test(path) ||
      path.startsWith("//")
    ) return null;
    const pairs = [...u.searchParams];
    if (
      pairs.length > 12 ||
      pairs.some(([k, v]) =>
        !(/^(PG|lc|smp|use_type|type|cid|id)$/.test(k) && /^[0-9]{1,21}$/.test(v)) &&
        !(Object.hasOwn(FILTERS, k) && FILTERS[k].includes(v))
      )
    ) return null;
    return u;
  } catch {
    return null;
  }
}
