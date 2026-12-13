import { strict as assert } from "node:assert";
import { handleApi } from "../functions/restaurant-analysis/core.ts";

Deno.test("cancel requires owner session + explicit confirmation; no dispatch or provider calls, even on retry", async () => {
  const owner = crypto.randomUUID(), runId = crypto.randomUUID();
  const keys = { SUPABASE_URL: "https://offline.invalid", SUPABASE_ANON_KEY: "offline-public", SUPABASE_SERVICE_ROLE_KEY: "offline-service", SUPABASE_PUBLISHABLE_KEYS: "{}" };
  const previous = Object.fromEntries(Object.keys(keys).map(k => [k, Deno.env.get(k)]));
  for (const [k,v] of Object.entries(keys)) Deno.env.set(k,v);
  const original = globalThis.fetch, calls: unknown[] = [], unexpected: string[] = [];
  let valid = true, status = "cancelled";
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/v1/user") return Response.json(valid ? { id: owner } : { error: "invalid" }, {status: valid ? 200 : 401});
    if (path.endsWith("/rpc/restaurant_insight_cancel_run")) {
      calls.push(JSON.parse(String(init?.body)));
      return Response.json({runId,status});
    }
    if (path.endsWith("/rpc/restaurant_insight_retry_run")) return Response.json({status:"cancelled",reset_jobs:0});
    if (path.endsWith("/restaurant_insight_runs")) return Response.json({id:runId,status:"cancelled"});
    unexpected.push(path); throw Error("Unexpected I/O");
  };
  const body = {action:"cancel_run",runId,confirm:true};
  const post = (value: unknown, auth = true) => handleApi(new Request("https://handler.invalid", {method:"POST",
    headers: auth ? {Authorization:"Bearer offline-user"} : {},body:JSON.stringify(value)}));
  try {
    assert.equal((await post(body,false)).status,401);
    valid=false; assert.equal((await post(body)).status,401); valid=true;
    for (const patch of [{confirm:false},{confirm:"true"},{confirm:undefined},{runId:"bad"},{runId:` ${runId}`},{userId:crypto.randomUUID()}]) {
      assert.equal((await post({...body,...patch})).status,400);
    }
    assert.equal(calls.length,0);
    assert.deepEqual(await (await post(body)).json(),{runId,status:"cancelled"});
    assert.deepEqual(calls,[{p_run_id:runId,p_user_id:owner}]);
    status="done"; assert.deepEqual(await (await post(body)).json(),{runId,status:"done"});
    status="running"; assert.equal((await post(body)).ok,false);
    assert.equal((await (await post({action:"run_status",runId})).json()).status,"cancelled");
    assert.equal((await (await post({action:"retry_run",runId})).json()).status,"cancelled");
    assert.deepEqual(unexpected,[]);
  } finally {
    globalThis.fetch=original;
    for(const [k,v] of Object.entries(previous)) if(v===undefined) Deno.env.delete(k); else Deno.env.set(k,v);
  }
});
