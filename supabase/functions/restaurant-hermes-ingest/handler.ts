import { digestHex, enc, fromBase64url, HASH, isIssueDate, signingMessage, WIRE_LIMIT } from "./wire.ts";
import { isCanonicalReport, isStore, type Store } from "./html.ts";
export type Verify = {store: Store; date: string; sha256: string};
export type Save = Verify & {html: string};
export type Dependencies = {publicKey: string|null; now:()=>number; save:(arg:Save)=>Promise<unknown>; verify:(arg:Verify)=>Promise<unknown>};
const CACHE = "no-store";
const reply=(status:number,body:unknown)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":CACHE,"x-content-type-options":"nosniff"}});
const exact=(o: Record<string,unknown>, keys: string[])=>Object.keys(o).length===keys.length && keys.every(k=>Object.hasOwn(o,k));
const object=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const WINDOW=300;
async function readBounded(req:Request):Promise<Uint8Array<ArrayBuffer>|null> {
  const len=req.headers.get("content-length");
  if ((len!==null&&(!/^\d+$/.test(len)||Number(len)>WIRE_LIMIT))||!req.body) return null;
  const reader=req.body.getReader();
  const chunks: Uint8Array[]=[]; let total=0;
  try {
    for (;;) {
      const n=await reader.read(); if(n.done)break;
      if((total+=n.value.length)>WIRE_LIMIT) { void reader.cancel().catch(()=>{}); return null; }
      chunks.push(n.value);
    }
  } finally {reader.releaseLock();}
  const used = new Uint8Array(total); let pos=0;
  for(const c of chunks){used.set(c,pos);pos+=c.length;}
  return used;
}
export function createHandler(d:Dependencies) {
  const publicKey=d.publicKey===null?null:fromBase64url(d.publicKey,32);
  const key=publicKey?crypto.subtle.importKey("raw", publicKey, "Ed25519",false,["verify"]).catch(()=>null):null;
  return async (req:Request):Promise<Response>=>{
    if(req.method!=="POST")return reply(405,{error:"method_not_allowed"});
    const t=req.headers.get("x-ris-timestamp")??"", s=req.headers.get("x-ris-signature")??"";
    const sig=fromBase64url(s,64), now=d.now();
    if(!/^\d{10}$/.test(t)||Math.abs(now-Number(t))>WINDOW||!sig) return reply(401,{error:"unauthorized"});
    const auth=await key;
    if (!auth) return reply(503,{error:"disabled"});
    if(!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers.get("content-type")??"")) return reply(415,{error:"unsupported_type"});
    try {
      const bytes=await readBounded(req);
      if (!bytes) return reply(413,{error:"invalid_size"});
      if(!await crypto.subtle.verify("Ed25519",auth,sig,signingMessage(t,await digestHex(bytes))))return reply(401,{error:"unauthorized"});
      let data:unknown;
      try {data=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));}
      catch {return reply(400,{error:"invalid_report"});}
      if(!object(data)||(data.action!=="save"&&data.action!=="verify")||!isStore(data.store)||!isIssueDate(data.date,now)||typeof data.sha256!=="string"||!HASH.test(data.sha256))return reply(400,{error:"invalid_report"});
      const meta={store:data.store,date:data.date,sha256:data.sha256};
      const save=data.action==="save", fields=save?["action","store","date","sha256","html"]:["action","store","date","sha256"];
      if (!exact(data,fields))return reply(400,{error:"invalid_report"});
      let out:unknown;
      if(save) {
        const h=data.html;
        if(typeof h!=="string"||await digestHex(enc.encode(h))!==meta.sha256||!await isCanonicalReport(h,meta.store,meta.date))return reply(400,{error:"invalid_report"});
        out=await d.save({...meta,html:h});
      } else { out=await d.verify(meta); if(out===null)return reply(404,{error:"not_found"}); }
      if(!object(out)||!exact(out,save?["id","revision","content_sha256","inserted"]:["id","revision","content_sha256"])||typeof out.id!=="string"||!UUID.test(out.id)||!Number.isSafeInteger(out.revision)||(out.revision as number)<1||out.content_sha256!==meta.sha256||save&&typeof out.inserted!=="boolean")return reply(502,{error:"unverified"});
      return reply(200, {id:out.id,revision:out.revision,content_sha256:out.content_sha256,...(save?{inserted:out.inserted}:{})});
    } catch { return reply(502,{error:"unverified"}); }
  };
}
