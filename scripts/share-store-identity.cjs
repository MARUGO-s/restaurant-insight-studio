/* Offline trusted registry compiler. No database, network, or package dependencies.
 * --catalog emits the seed included in the migration. Without flags, read a
 * reviewed JSON manifest on stdin: {approved:[{branchId,urls}],observed:[url]}.
 * Only approved entries can introduce an identity. Observations can add spellings
 * of previously approved aliases, never a branch or a new canonical alias.
 */
'use strict';
const {domainToUnicode}=require('node:url');
const fs=require('node:fs');
const {canonical,parse,identityLabel}=require('../supabase/functions/_shared/share-store-identity.mjs');
function spellings(raw){
  const u=parse(raw), key=canonical(raw), result=new Set([raw,u.href]);
  // Prebind the common IDNA / UTF-8 serializations. For other presentations
  // compile the actual saved string as an observation using the same URL parser.
  for(const host of new Set([u.hostname,domainToUnicode(u.hostname)])){
    if(!host)continue;
    for(const tail of new Set([u.pathname+u.search+u.hash,tryDecode(u.pathname+u.search+u.hash)])){
      const s=u.protocol+'//'+host+(u.port?':'+u.port:'')+tail;
      try {if(canonical(s)===key)result.add(s);} catch {/* decoded candidate not itself a URL */}
    }
  }
  for(const scheme of ['https://','http://'])for(const suffix of ['','/']){
    const s=scheme+key+suffix;
    if(canonical(s)===key)result.add(s);
  }
  return [...result];
}
function tryDecode(s){try{return decodeURI(s);}catch{return s;}}
const lit=s=>"E'"+s.replaceAll('\\','\\\\').replaceAll("'","''")+"'";
function compile({approved=[],observed=[]}){
  const aliases=new Map(),lexemes=new Map();
  function bind(raw){const k=canonical(raw);if(!lexemes.has(k))lexemes.set(k,new Set());
    for(const s of spellings(raw)){
    // The source column accepts at most 600 characters. Longer serializations
    // can still be canonical keys, but cannot be saved report spellings.
    if([...s].length<=600)lexemes.get(k).add(s);
  }return k;}
  for(const {branchId,urls} of approved){
    if(typeof branchId!=='string'||!/^[-a-zA-Z0-9:_.]{1,100}$/.test(branchId)||!Array.isArray(urls)||!urls.length)throw Error('Invalid approved branch');
    for(const raw of urls){const k=bind(raw);if(aliases.has(k)&&aliases.get(k)!==branchId)throw Error('Conflicting approved branches');aliases.set(k,branchId);}
  }
  for(const raw of observed)bind(raw);
  // Return one atomic statement. The SQL function also checks all conflicts
  // against prior manifests and rejects observations without an approved alias.
  const labels=new Map(approved.filter(s=>s.name).map(s=>[s.branchId,identityLabel(s.name)]));
  const groups=[...lexemes].map(([key,ss])=>JSON.stringify([aliases.get(key)??null,key,[...ss],...(labels.has(aliases.get(key))?[labels.get(aliases.get(key))]:[])]));
  return 'select ris_share_gate.install_aliases('+lit('[\n'+groups.join(',\n')+'\n]')+'::jsonb);';
}
// Stable registry allocation, originally anchored to the reviewed listings.
// Keys on the left are build-time labels in the trusted catalog, never report
// names. A URL change must not allocate a new ID; a new/renamed catalog row
// requires an explicit mapping review.
const catalogIds=new Map([
  ["マルゴ","ris-jp:13019866"],
  ["マルゴ セカンド","ris-jp:13045280"],
  ["マルゴ グランデ","ris-jp:13085280"],
  ["サンナナイチバル","ris-jp:13181196"],
  ["X&C/シェンロン&クラウディア","ris-jp:13266555"],
  ["クラウディア2","ris-jp:13161411"],
  ["SOBA-JU / ソバージュ","ris-jp:13235855"],
  ["ペロタ","ris-jp:13130671"],
  ["トラットリア ブリッコラ","ris-jp:13038992"],
  ["ヴィオレット","ris-jp:13039572"],
  ["マルゴ オット","ris-jp:13198112"],
  ["元祖どないや 新宿三丁目店","ris-jp:13292284"],
  ["マルゴ 四谷","ris-jp:13245349"],
  ["鮨こるり","ris-jp:13285110"],
  ["ビストロ サヴァサヴァ","ris-jp:13245351"],
  ["マルゴエス","ris-jp:13316863"],
  ["マルゴ 丸の内","ris-jp:13096436"],
  ["焼肉MARUGO","ris-jp:13228595"],
  ["エリックス バイ エリック トロション","ris-jp:13214489"],
  ["ミタン","ris-jp:13214494"],
  ["BLU NERO / ブルネロ","ris-jp:13324500"],
  ["マルゴ 新橋","ris-jp:13228615"],
  ["マルゴ D","ris-jp:23091696"],
]);
function catalogManifest(){
  const stores=require('../supabase/functions/restaurant-analysis/store-catalog.json');
  const approved=stores.map(s=>{
    const branchId=catalogIds.get(s.name);
    if(!branchId)throw Error('Catalog branch needs a reviewed stable ID');
    return {branchId,name:s.name,urls:[s.url,s.tabelogUrl,s.googleMapsUrl]};
  });
  if(new Set(approved.map(s=>s.branchId)).size!==stores.length || stores.length!==catalogIds.size)throw Error('Catalog/registry mismatch');
  return {approved};
}
module.exports={canonical,compile,catalogManifest};
if(require.main===module){
  const args=process.argv.slice(2);
  if(args.length===1 && args[0]==='--refresh-candidate-seed') {
    const path=require.resolve('../supabase/migrations/20261201030000_restaurant_insight_share_questions.sql');
    const file=fs.readFileSync(path,'utf8'), marker=/^-- BEGIN generated seed: node scripts\/share-store-identity.cjs --catalog\n[\s\S]+?^-- END generated seed$/gm;
    if([...file.matchAll(marker)].length!==1)throw Error('Missing unique local candidate seed');
    fs.writeFileSync(path,file.replace(marker,()=>`-- BEGIN generated seed: node scripts/share-store-identity.cjs --catalog\n${compile(catalogManifest())}\n-- END generated seed`));
    process.exit(0);
  }
  if(args.length && (args.length!==1 || args[0]!=='--catalog'))throw Error('Use --catalog or a JSON manifest on stdin');
  console.log(compile(args.length?catalogManifest():JSON.parse(fs.readFileSync(0,'utf8'))));
}
