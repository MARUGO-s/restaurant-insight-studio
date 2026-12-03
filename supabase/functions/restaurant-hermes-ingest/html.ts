import { parse, type DefaultTreeAdapterTypes } from "npm:parse5@7.3.0";
import { digestHex, enc, HTML_LIMIT } from "./wire.ts";
import { isPrivateRaster } from "./photo.ts";

type Node = DefaultTreeAdapterTypes.Node;
const LABELS = {
  "marugo-shinjuku": ["MARUGO 新宿三丁目 1号店", "bar-maru5.com", "/"],
  "marugo-yotsuya": ["マルゴ四谷 / MARUGO YOTSUYA", "marugo-s.com", "/yotsuya"],
  "sushi-koruri": ["鮨こるり / SUSHI KORURI", "sushi-koruri.com", "/"],
  "bistro-cavacava": ["BISTRO CAVA CAVA（ビストロ サヴァサヴァ）", "bistro-cavacava.com", "/"],
  "marugo-s": ["マルゴエス / MARUGO S", "marugo-s.com", "/s"],
} as const;
export type Store = keyof typeof LABELS;
export const isStore = (v: unknown): v is Store => typeof v === "string" && Object.hasOwn(LABELS,v);
const CHAPTERS = "summary booking menus words copy sale identity baseline cross tabelog reviewsFull maps x insta platform master actions limits sources changes".split(" ").join("|");
const TAGS = new Set("html head title style meta body main header h1 h2 h3 h4 p div aside section article b strong em i small nav a ol ul li span table thead tbody tr td th dl dt dd meter img figure figcaption br hr blockquote footer time".split(" "));
const ID = /^[A-Za-z][A-Za-z0-9_-]{0,59}$/;
const URL_HOSTS = new Set("bar-maru5.com marugo-s.com sushi-koruri.com bistro-cavacava.com tabelog.com selection.tabelog.com retty.me restaurant.ikyu.com r.gnavi.co.jp www.hotpepper.jp x.com www.instagram.com instagram.com yoyaku.toreta.in reserve.toretaasia.com www.google.com maps.google.com www.google.co.jp map.yahoo.co.jp atpress.ne.jp www.atpress.ne.jp g757426.gorp.jp g757428.gorp.jp www.tokyo-dome.co.jp tokyo-dome.co.jp 05-marugo-group.com maps.app.goo.gl tblg.k-img.com imgfp.hotp.jp".split(" "));
for (const [,host] of Object.values(LABELS)) URL_HOSTS.add("www."+host);
const CSS = new Set([
  "99306492015cc2500e288e6bfc21eb47aebc1761700d53b6088319015e9b0def",
  "ae56d6dc6644841190916233ca7c7bfc5e7086a77eae3bd62ec3bde84337699f",
  // Python emits an empty style element when a prior report had foreign style.
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
]);
const SECRET = /(?:\b(?:sbp_|sb_secret_|sk-(?:proj-)?|gh[pousr]_|github_pat_|AIza)[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.|-----BEGIN .*?PRIVATE KEY|\b(?:bearer\s+\S+|(?:secret|signature|token|password|apikey|api_key|access_key)\s*[=:]\s*\S+))/i;
const PATH = /(?:[a-z][a-z0-9+.-]{1,15}:\/\/|(?:file|data|javascript):|\/(?:Users|home|Volumes|private|tmp|var|etc|opt|mnt|root|Library)\/|(?:~|\.\.)\/)\S*/i;
const FILTERS: Record<string,readonly string[]> = {mode:["owner","user"],rvw_part:["all"],lang:["ja"],hl:["ja"],sby:["D"],srt:["create","visit"],meal_period:["dinner","lunch"]};
function checkedUrl(s:string): URL | null {
  if (!s.startsWith("https://") || s.length>2000 || /[\s<>"\\]/.test(s)) return null;
  try {
    const decoded=decodeURIComponent(s), u=new URL(s);
    const path=decodeURIComponent(u.pathname);
    if (!URL_HOSTS.has(u.host) || u.username || u.password || u.hash || SECRET.test(decoded) || /[\u0000-\u001f<>"\\]/.test(decoded) || /(?:login|oauth|token|signature|private|password|invite|\/auth\/|\/share\/|\/redirect|\.\.|:\/\/|%[0-9a-f]{2})/i.test(path) || path.startsWith("//")) return null;
    const pairs=[...u.searchParams];
    if (pairs.length>12 || pairs.some(([k,v])=> !(/^(PG|lc|smp|use_type|type|cid|id)$/.test(k)&&/^[0-9]{1,21}$/.test(v)) && !(Object.hasOwn(FILTERS,k)&&FILTERS[k].includes(v)))) return null;
    return u;
  } catch { return null; }
}
const texts=(n:Node, separator=""):string=>n.nodeName==="#text"&&"value" in n?n.value:"childNodes" in n?n.childNodes.map(child=>texts(child,separator)).join(separator):"";
const keepMeta=(a: Record<string,string>)=>JSON.stringify(a)===JSON.stringify({charset:"utf-8"}) || JSON.stringify(a)===JSON.stringify({name:"viewport",content:"width=device-width, initial-scale=1"}) || JSON.stringify(a)===JSON.stringify({name:"referrer",content:"no-referrer"}) || JSON.stringify(a)===JSON.stringify({"http-equiv":"Content-Security-Policy",content:"default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"});
export async function isCanonicalReport(html: string, store: Store, date: string): Promise<boolean> {
  if (!html.startsWith("<!doctype html>") || enc.encode(html).length>HTML_LIMIT || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(html)) return false;
  let marks=0;
  for (let i=html.indexOf("<");i>=0;i=html.indexOf("<",i+1)) if (++marks>160010) return false;
  const [name, host, path] = LABELS[store];
  const counts = new Map<string,number>(), ids = new Set<string>(), refs = new Set<string>(), sourceIds = new Set<string>();
  const sections: string[] = [], toc: string[] = [], styles: string[] = [];
  let official=false,nodes=0,photos=0,bad=false;
  const doc=parse(html, {onParseError:()=>{bad=true;}});
  const stack: {node:Node; depth:number; nav:boolean; sources:boolean; source:string|null}[]=[{node:doc,depth:0,nav:false,sources:false,source:null}];
  while (stack.length) {
    const x=stack.pop()!,n=x.node;
    if (++nodes>80000||x.depth>85||bad) return false;
    let {nav,sources,source} = x;
    if (n.nodeName==="#comment") return false;
    if (n.nodeName==="#text" && "value" in n && (SECRET.test(n.value)||PATH.test(n.value))) return false;
    if ("tagName" in n) {
      const t=n.tagName, a=Object.fromEntries(n.attrs.map(o=>[o.name,o.value]));
      if (!TAGS.has(t)||n.namespaceURI!=="http://www.w3.org/1999/xhtml"||n.attrs.some(o=>!!o.namespace)) return false;
      counts.set(t,(counts.get(t)??0)+1);
      if (t==="meta") { if (!keepMeta(a)) return false; }
      else for (const [k,v] of Object.entries(a)) {
        if (k!=="src"&&(SECRET.test(v)||(k!=="href"&&PATH.test(v)))) return false;
        if (k==="id") { if (!ID.test(v)||ids.has(v)) return false; ids.add(v); }
        else if (k==="class"&&/^[a-zA-Z0-9_ -]{1,100}$/.test(v)) continue;
        else if (k==="lang"&&t==="html"&&v==="ja") continue;
        else if (k==="href"&&t==="a"&&(v.startsWith("#")?ID.test(v.slice(1)):!!checkedUrl(v))) continue;
        else if (k==="rel"&&t==="a"&&v==="noreferrer noopener") continue;
        else if (k==="alt"&&t==="img"&&v.length<=500) continue;
        else if (k==="src"&&t==="img"&&isPrivateRaster(v)) continue;
        else if (k==="scope"&&t==="th"&&/^(row|col)$/.test(v)) continue;
        else if ((k==="colspan"||k==="rowspan")&&["td","th"].includes(t)&&/^[1-9][0-9]?$/.test(v)) continue;
        else if (k==="data-prior-id"&&t==="tr"&&/^[A-Z][A-Z0-9-]{0,20}$/.test(v)) continue;
        else if (k==="data-status"&&t==="tr"&&/^(修正済み|未修正|一部修正|確認不能|修正対象外)$/.test(v)) continue;
        else if (["min","max","value"].includes(k)&&t==="meter"&&/^[0-9]{1,9}(?:\.[0-9]{1,4})?$/.test(v)) continue;
        else if (k!=="id") return false;
      }
      if (t==="style") { styles.push(texts(n)); if(styles.length>4||styles.at(-1)!.length>3500) return false; }
      if (t==="title"&&texts(n).split("｜")[0].trim()!==name) return false;
      if (t==="h1"&&n.childNodes[0]&&texts(n.childNodes[0]).trim()!==name) return false;
      if (t==="h1"&&!n.childNodes.length) return false;
      if (t==="header") {
        // Like the Python parser, separate text nodes and bound dates by ASCII digits.
        const dates=new Set(texts(n," ").match(/(?<![0-9])[0-9]{4}-[0-9]{2}-[0-9]{2}(?![0-9])/g)??[]);
        if(dates.size!==1||!dates.has(date))return false;
      }
      if (t==="img"&&(!a.src||++photos>20)) return false;
      if (t==="nav") nav=true;
      if (t==="section") { sections.push(a.id??""); sources=a.id==="sources"; }
      if (t==="li"&&sources&&/^s[1-9][0-9]*$/.test(a.id??"")) { source=a.id; sourceIds.add(a.id); }
      if (t==="a"&&a.href?.startsWith("#")) {
        refs.add(a.href.slice(1)); if(nav)toc.push(a.href.slice(1));
      } else if (t==="a"&&a.href) {
        // Match the original href, not a URL that normalizes paths or delimiters.
        const homepage = a.href.replace(/\/$/, ""), suffix = path === "/" ? "" : path;
        if (source && (homepage === `https://${host}${suffix}` || homepage === `https://www.${host}${suffix}`)) official=true;
      }
    }
    if ("childNodes" in n) for (let i=n.childNodes.length-1;i>=0;i--)stack.push({node:n.childNodes[i],depth:x.depth+1,nav,sources,source});
  }
  return ["html","body","head","title","header","h1","nav"].every(k=>counts.get(k)===1)&&sections.join("|")===CHAPTERS&&toc.join("|")===CHAPTERS&&[...refs].every(r=>ids.has(r))&&[...sourceIds].some(r=>refs.has(r))&&official&&(await Promise.all(styles.map(s=>digestHex(enc.encode(s))))).every(s=>CSS.has(s));
}
