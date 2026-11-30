// Parse only in template contents (an inert document), never in the live app DOM.
// Rebuild a small passive vocabulary instead of serializing the original nodes.
const words = (s: string) => new Set(s.split(/\s+/));
const htmlTags = words('a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup dd del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark meter nav ol p pre progress q rp rt ruby s samp section small span strong sub summary sup table tbody td tfoot th thead time tr u ul var wbr');
const skip = words('base canvas embed form frame frameset head iframe link meta noscript object script style template textarea title');
const svgTags = words('svg g path rect line circle ellipse polyline polygon text tspan title desc defs linearGradient radialGradient stop');
const svgNS = 'http://www.w3.org/2000/svg';
const svgAttrs = words('viewBox preserveAspectRatio d points transform x y dx dy x1 x2 y1 y2 cx cy r rx ry width height fill stroke stroke-width stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin opacity fill-opacity stroke-opacity text-anchor dominant-baseline font-size font-weight offset stop-color stop-opacity gradientUnits gradientTransform');
const htmlAttrs = words('lang dir title alt colspan rowspan scope start value min max low high optimum datetime width height open');
const properties = words('display width min-width max-width height min-height max-height color background background-color border border-color border-width border-style border-radius padding padding-left padding-right padding-top padding-bottom margin margin-left margin-right margin-top margin-bottom font-size font-weight line-height text-align vertical-align white-space list-style-type gap row-gap column-gap flex flex-direction flex-wrap align-items justify-content grid-template-columns border-collapse stroke stroke-width fill opacity');
const token = /^[\w:.-]+$/u;
function declarations(style: CSSStyleDeclaration) {
  return Array.from(style).flatMap(prop => {
    if (!properties.has(prop) && !/^--[\w-]+$/.test(prop)) return [];
    const value = style.getPropertyValue(prop).trim();
    // No strings, escapes, URLs, arbitrary functions, delimiters, or custom references outside CSS.
    if (!/^[\w\s.,#%()+*/-]+$/.test(value) || [...value.matchAll(/([\w-]+)\s*\(/g)].some(m => !/^(rgb|rgba|hsl|hsla|var|calc|min|max|clamp|repeat|minmax|linear-gradient|conic-gradient)$/.test(m[1]))) return [];
    return [`${prop}:${value}`];
  }).join(';');
}
function stylesheet(css: string) {
  // A constructed sheet is never adopted. replaceSync ignores @import; emit only ordinary safe rules.
  const sheet = new CSSStyleSheet(); sheet.replaceSync(css);
  return Array.from(sheet.cssRules).flatMap(rule => {
    if (!(rule instanceof CSSStyleRule) || !/^[\w\s.#,:*>+~-]+$/.test(rule.selectorText)) return [];
    const body = declarations(rule.style);
    return body ? [`${rule.selectorText}{${body}}`] : [];
  }).join('\n');
}
const readerStyle = `*{box-sizing:border-box}html{color-scheme:light;background:#fff}body{max-width:64rem;margin:auto;padding:clamp(16px,4vw,42px);font:15px/1.8 system-ui,sans-serif;color:#293a30;overflow-wrap:anywhere}header{margin-bottom:1em}h1,h2,h3{line-height:1.45}h1{font-size:clamp(22px,4vw,32px)}h2{font-size:1.35em;border-bottom:1px solid #d7e3d6;padding-bottom:.35em}nav{padding:.7em 1em;background:#f0f5ef}a{color:#355e41}section{margin:1.6em 0}table{border-collapse:collapse;display:block;max-width:100%;overflow-x:auto}th,td{border:1px solid #d3dcd2;padding:.5em .9em}th{background:#eef3ed}pre{overflow-x:auto}img,svg{max-width:100%;height:auto}`;
// Keep ordinary HTTPS articles and the bounded, public list/map filters used by the importer.
// Never turn arbitrary query values or user/report identifiers into outbound navigation.
const publicFilters: Record<string, string[]> = { mode: ['owner','user'], rvw_part: ['all'], lang: ['ja'], hl: ['ja'], sby: ['D'], srt: ['create','visit'], meal_period: ['dinner','lunch'] };
function publicSource(href: string, privateIds: string[]) {
  try {
    if (!/^https:\/\//i.test(href) || href.length > 2000) return null;
    const url = new URL(href), decoded = decodeURIComponent(href);
    if (url.username || url.password || url.port || url.hash || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) || /\.(local|localhost|internal|lan|home)$/i.test(url.hostname)) return null;
    if (/[\x00-\x20\x7f\\<>"@]|%[0-9a-f]{2}/i.test(decoded) || privateIds.some(id => decoded.toLowerCase().includes(id.toLowerCase()))) return null;
    if (/(?:\/auth\/|login|oauth|token|signature|password|invite|\/share\/|\/redirect|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i.test(decoded)) return null;
    for (const [key, value] of url.searchParams) {
      if (/^(PG|lc|smp|use_type|type|cid|id)$/.test(key) && /^\d{1,21}$/.test(value)) continue;
      if (!Object.hasOwn(publicFilters, key) || !publicFilters[key].includes(value)) return null;
    }
    return url;
  } catch { return null; }
}
const csp = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
export function prepareHermesDocument(html: string, privateIds: string[]) {
  const input = document.createElement('template'); input.innerHTML = html;
  const out = document.createElement('template'), doc = out.content.ownerDocument;
  const styles: string[] = [], sources = new Map<string, { label: string; number: number }>();
  function copy(node: Node, parent: Node) {
    if (node.nodeType === Node.TEXT_NODE) { parent.appendChild(doc.createTextNode(node.textContent || '')); return; }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const e = node as Element, tag = e.localName, svg = e.namespaceURI === svgNS;
    if (!svg && tag === 'style') { styles.push(stylesheet(e.textContent || '')); return; }
    if (!(svg ? svgTags : htmlTags).has(tag)) {
      if (!svg && !skip.has(tag)) for (const child of e.childNodes) copy(child, parent);
      return;
    }
    if (tag === 'img' && !/^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/=\s]+$/i.test(e.getAttribute('src') || '')) {
      if (e.getAttribute('alt')) parent.appendChild(doc.createTextNode(e.getAttribute('alt')!));
      return;
    }
    const clean = svg ? doc.createElementNS(svgNS, tag) : doc.createElement(tag);
    for (const { name, value } of e.attributes) {
      if (name === 'id' && token.test(value)) clean.setAttribute('id', value);
      else if (name === 'class' && /^[\w\s-]+$/.test(value)) clean.setAttribute('class', value);
      else if (name === 'style') clean.setAttribute('style', declarations((e as HTMLElement | SVGElement).style));
      else if (svg && svgAttrs.has(name) && /^[\w.,#%()\s+-]+$/.test(value) && (!/url\s*\(/i.test(value) || /^url\(#[\w-]+\)$/.test(value))) clean.setAttribute(name, value);
      else if (!svg && (htmlAttrs.has(name) || (tag === 'img' && name === 'src'))) clean.setAttribute(name, value);
    }
    for (const child of e.childNodes) copy(child, clean);
    if (tag === 'a') {
      const href = (e.getAttribute('href') || '').trim();
      if (href.startsWith('#') && token.test(href.slice(1))) clean.setAttribute('href', 'about:srcdoc' + href);
      else if (/^https:\/\//i.test(href)) {
        const url = publicSource(href, privateIds);
        if (url) {
          const source = sources.get(url.href) || { label: clean.textContent?.trim() || url.hostname, number: sources.size + 1 };
          sources.set(url.href, source);
          clean.appendChild(doc.createTextNode(` 〔出典 ${source.number}〕`));
        }
      }
    }
    parent.appendChild(clean);
  }
  for (const child of input.content.childNodes) copy(child, out.content);
  return { srcDoc: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${readerStyle}\n${styles.join('\n')}</style></head><body>${out.innerHTML}</body></html>`, sources: [...sources].map(([href, { label }]) => ({ href, label })) };
}
