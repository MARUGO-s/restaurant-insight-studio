import { createHandler } from "../supabase/functions/restaurant-hermes-ingest/handler.ts";
const rows = new Map<string, {id: string; revision:number; content_sha256:string}>();
const handler=createHandler({ publicKey:Deno.args[0], now:()=>Math.floor(Date.now()/1000),
  save:async (v)=>{
    if(rows.has(v.sha256))throw new Error("unexpected repeated write");
    const row={id:crypto.randomUUID(),revision:rows.size+1,content_sha256:v.sha256};
    rows.set(v.sha256,row);return {...row,inserted:true};
  }, verify:async (v)=>rows.get(v.sha256)??null,
});
let buffer="";
for await (const chunk of Deno.stdin.readable.pipeThrough(new TextDecoderStream())) {
  buffer+=chunk;
  for(let i=buffer.indexOf("\n");i>=0;i=buffer.indexOf("\n")) {
    const line=buffer.slice(0,i); buffer=buffer.slice(i+1);
    const f=JSON.parse(line);
    const res=await handler(new Request("https://local.invalid/",{method:"POST",headers:f.headers,body:Uint8Array.from(atob(f.wire),c=>c.charCodeAt(0))}));
    console.log(JSON.stringify([res.status,await res.text()]));
  }
}
if(buffer.length>0)throw new Error("incomplete fixture frame");
