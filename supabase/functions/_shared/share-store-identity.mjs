// Used only in trusted Edge code and the offline registry compiler. Never fetch here.
import { domainToUnicode } from 'node:url';
const foldEscapes=s=>s.replace(/%([\da-f]{2})/gi,(_,hex)=>{
  const ch=String.fromCharCode(parseInt(hex,16));
  return /^[A-Za-z0-9._~-]$/.test(ch)?ch:'%'+hex.toUpperCase();
});
export function parse(raw){
  if(typeof raw!=='string' || !raw.trim() || /[\p{Cc}\\]/u.test(raw) || /%(?![\da-f]{2})/i.test(raw))throw Error('Invalid store URL');
  const u=new URL(raw.trim());
  if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error('Expected credential-free web URL');
  return u;
}
export function canonical(raw){
  const u=parse(raw),host=u.hostname.replace(/\.$/,'').replace(/^www\./,'');
  if(!host)throw Error('Empty store host');
  const items=foldEscapes(u.search.slice(1)).split('&').filter(Boolean)
    .map(item=>({item,name:item.split('=',1)[0]}))
    .filter(({name})=>!/^(?:utm_.*|gclid|dclid|fbclid|msclkid)$/i.test(name))
    .sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  const query=items.map(i=>i.item).join('&');
  return host+(u.port?':'+u.port:'')+foldEscapes(u.pathname).replace(/\/+$/,'')+
    (query?'?'+query:'')+(/^#!?\//.test(u.hash)?foldEscapes(u.hash):'');
}
export function identityLabel(s) {
  return typeof s==='string' ? s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'') : '';
}
const listingRoute=/^tabelog\.com\/[a-z][a-z0-9-]*\/A\d{4}\/A\d{6}\/(\d{8})$/;
// Positive shape for independent official sites. Unknown hosted platforms, chain
// roots, app routes, ports, and branch-selecting query parameters are not proof.
function branchHomepage(raw, name) {
  let url=parse(raw), host=url.hostname.replace(/^www\./,'').replace(/\.$/,'');
  if(url.port || !/^[\w-]+\.(?:com|net|org|jp|co\.jp|invalid)$/.test(host) ||
      /(?:^|\.)(?:google|tabelog|instagram|facebook|twitter|x|ameblo|wixsite|hotpepper|gnavi|hitosara|retty|ikyu|ozmall|linktr|lit|note|wordpress|youtube)\./.test(host))return false;
  const key=canonical(raw);
  if(key.includes('?') || key.includes('#'))return false;
  const route=/^\/(?:shops?|stores?|branches|locations|店舗)\/([\p{L}\p{N}_-]{2,80})\/?$/iu.exec(decodeURIComponent(url.pathname));
  const navigation=/^(?:all|index|list|locations?|map|search|locator|find|area|menu|category|overview|top|home|一覧|店舗一覧|検索|全国|エリア|地図)$/iu;
  return (route && !navigation.test(route[1])) ||
    (url.pathname==='/' && identityLabel(domainToUnicode(host).split('.')[0])===name && name.length>=4);
}
export function deriveShareIdentity(snapshot) {
  let key;
  try {key=canonical(snapshot.saved);} catch {return null;}
  const result={key};
  if(!Array.isArray(snapshot.pages) || snapshot.pages.length!==1)return result;
  const page=snapshot.pages[0];
  try {
    const listing=canonical(page.url), id=listing.match(listingRoute)?.[1];
    const name=identityLabel(page.name), address=identityLabel(page.address);
    if(!id || name.length<2 || name.length>120 || address.length<7 || address.length>240 || !/\p{N}/u.test(address))return result;
    const official=page.homepage ? canonical(page.homepage) : null;
    if(key!==listing && (key!==official || !branchHomepage(page.homepage,name)))return result;
    return {...result,listing,id,name,address,official:official && branchHomepage(page.homepage,name) ? official : null,site:official?.split(/[/?#]/)[0] ?? null};
  } catch {return result;}
}
