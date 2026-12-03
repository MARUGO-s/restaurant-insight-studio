import { createHandler, type Dependencies } from "./handler.ts";
import { digestHex, signingMessage } from "./wire.ts";

function eq(got: unknown, expected: unknown) {
  if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`expected ${JSON.stringify(expected)}; got ${JSON.stringify(got)}`);
}
const now = 1796310000;
const id = "cce82970-82fe-4750-a582-1c419f3eb506";
const STORE = "marugo-s", DATE = "2026-12-03";
const chapters = "summary booking menus words copy sale identity baseline cross tabelog reviewsFull maps x insta platform master actions limits sources changes".split(" ");
const html = '<!doctype html><html lang="ja"><head><title>マルゴエス / MARUGO S｜店舗掲載・口コミ・SNS総合調査</title></head><body><main><header><h1>マルゴエス / MARUGO S<br>レポート</h1><p>2026-12-03 JST</p></header><nav>'+chapters.map(x=>`<a href="#${x}">chapter</a>`).join("")+`</nav>`+chapters.map(x=>`<section id="${x}"><h2>見出し</h2>${x==="sources"?'<ol><li id="s1"><a href="https://marugo-s.com/s/" rel="noreferrer noopener">公式</a></li></ol>':'<p>本文 <a href="#s1">[1]</a></p>'}</section>`).join("")+"</main></body></html>";
const encoder = new TextEncoder();
const b64 = (a: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(a))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
async function fixture() {
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;
  const calls: string[] = [];
  const hash = await digestHex(encoder.encode(html));
  const saved = { id, revision: 1, content_sha256: hash };
  const deps: Dependencies = { now: () => now, publicKey: b64(await crypto.subtle.exportKey("raw", keys.publicKey)), async save(input) { calls.push("save"); eq(input, {store:STORE,date:DATE,sha256:hash,html}); return {...saved, inserted:true}; }, async verify(input) { calls.push("verify"); eq(input,{store:STORE,date:DATE,sha256:hash}); return saved; } };
  async function sign(data: unknown, t = now) {
    const body = encoder.encode(JSON.stringify(data));
    const sig = b64(await crypto.subtle.sign("Ed25519", keys.privateKey, signingMessage(String(t), await digestHex(body))));
    return new Request("https://fixture.invalid/functions/v1/restaurant-hermes-ingest", {method:"POST",body,headers:{"content-type":"application/json","x-ris-timestamp":String(t),"x-ris-signature":sig}});
  }
  return {deps, calls, hash, sign, saved};
}
Deno.test("signed canonical report is saved; independent verification returns bound digest only", async () => {
  const f=await fixture(), handle=createHandler(f.deps);
  const info={store:STORE,date:DATE,sha256:f.hash};
  const response=await handle(await f.sign({action:"save", ...info,html}));
  eq(response.status,200); eq(await response.json(), {...f.saved,inserted:true});
  const verify=await handle(await f.sign({action:"verify",...info}));
  eq(verify.status,200); eq(await verify.json(), f.saved); eq(f.calls,["save","verify"]);
});
Deno.test("unauthenticated, stale, tampered, unsupported and unconfigured requests never hit the database",async()=>{
  const f=await fixture(), handle=createHandler(f.deps), data={action:"save",store:STORE,date:DATE,sha256:f.hash,html};
  eq((await handle(new Request("https://fixture.invalid/",{method:"POST",body:"{}"}))).status,401);
  eq((await handle(await f.sign(data,now-301))).status,401);
  const signed=await f.sign(data);
  eq((await handle(new Request(signed.url,{method:"POST",headers:signed.headers,body:JSON.stringify({...data,date:"2026-12-02"})}))).status,401);
  eq((await handle(new Request(signed.url))).status,405);
  eq((await createHandler({...f.deps,publicKey:null})(await f.sign(data))).status,503);
  eq(f.calls,[]);
});
Deno.test("signed wrong identity, markup, hash, stores, and unrecognized fields fail closed",async()=>{
  const f=await fixture(), handle=createHandler(f.deps), meta={action:"save",store:STORE,date:DATE,sha256:f.hash,html};
  for (const newHtml of [html.replaceAll("marugo-s.com/s/","marugo-s.com/yotsuya/"),html.replace('<p>本文','<p onclick="run()">本文'),html.replace('<p>本文','<p><script>run()</script>本文'),html.replace('<p>本文','<p><img src="https://fixture.invalid/leak">本文'),html.replace('<p>本文','<p><img src="data:image/png;base64,QUJDRA==">本文'),html.replace('<p>本文','<p><img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAEAAAAAAACAYAAADqHE1rAAAAAAAFSURBVHicYwAAACAAASUAtyoAAAAASUVORK5CYII=">本文'),html.replace('<p>2026-12-03 JST</p>','<p>2026-12-02 JST</p>'),html.replace('<p>本文','<p>Authorization: Bearer fake-secret 本文')]) {
    eq((await handle(await f.sign({...meta,html:newHtml,sha256:await digestHex(encoder.encode(newHtml))}))).status,400);
  }
  for (const data of [{...meta,store:"other"},{...meta,date:"2026-02-30"},{...meta,owner_id:id},{...meta,sha256:"0".repeat(64)},{...meta,action:"verify"}]) eq((await handle(await f.sign(data))).status,400);
  const {html: _body, ...identity}=meta;
  eq((await handle(await f.sign({...identity,action:"verify",date:"2099-12-31"}))).status,400);
  eq(f.calls,[]);
});
Deno.test("redirects are not used and unmapped persisted receipts cannot indicate success", async()=>{
  const f=await fixture(), info={action:"verify",store:STORE,date:DATE,sha256:f.hash};
  const absent=await createHandler({...f.deps,verify:async()=>null})(await f.sign(info)); eq(absent.status,404);
  const wrong=await createHandler({...f.deps,verify:async()=>({...f.saved,content_sha256:"0".repeat(64)})})(await f.sign(info)); eq(wrong.status,502);
  const thrown=await createHandler({...f.deps,verify:async()=>{throw new Error("PRIVATE BODY");}})(await f.sign(info)); eq(thrown.status,502); eq((await thrown.text()).includes("PRIVATE BODY"),false);
});
