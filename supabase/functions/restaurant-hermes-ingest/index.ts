import { createHandler, type Save, type Verify } from "./handler.ts";
import { DEPLOYED_PUBLIC_KEY } from "./public-key.ts";

const url = Deno.env.get("SUPABASE_URL");
const roleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const key = Deno.env.get("RIS_HERMES_INGEST_PUBLIC_KEY") ?? DEPLOYED_PUBLIC_KEY;
const db = /^https:\/\/[a-z]{20}\.supabase\.co$/.test(url ?? "") && roleKey ? { url:url!, roleKey } : null;

async function rpc(kind: "save" | "verify", v: Save | Verify): Promise<unknown> {
  if(!db) throw new Error("backend_not_configured");
  const route = kind === "save" ? "restaurant_insight_cloud_ingest_hermes" : "restaurant_insight_cloud_verify_hermes";
  const result = await fetch(`${db.url}/rest/v1/rpc/${route}`, {
    method:"POST", redirect:"error", signal:AbortSignal.timeout(20_000),
    headers:{apikey:db.roleKey,authorization:`Bearer ${db.roleKey}`,"content-type":"application/json"},
    body:JSON.stringify({p_store_slug:v.store,p_report_date:v.date,p_content_sha256:v.sha256,...("html" in v?{p_report_html:v.html}:{})}),
  });
  if(!result.ok){ await result.body?.cancel(); throw new Error("rpc_not_verified"); }
  return await result.json();
}

Deno.serve(createHandler({publicKey:db ? key:null, now:()=>Math.floor(Date.now()/1000), save:arg=>rpc("save",arg), verify:arg=>rpc("verify",arg)}));
