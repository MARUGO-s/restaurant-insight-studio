import { strict as assert } from "node:assert";
import { executeJob } from "../functions/restaurant-analysis/core.ts";
import { planSocialResearch } from "../functions/restaurant-analysis/social-reuse.ts";
import { qualityInput } from "./report_quality_fixture.ts";

type Row = Record<string, any>;
const endpoint = "https://api.x.ai/v1/responses";
const responseId = "resp_grok_social_fixture";
const source = "https://x.com/fixture/status/123456789";
const text = "直近の利用者の投稿を確認。料理への好意と提供の遅さの両方が記載されている。";
const completed = {
  id: responseId, model: "grok-4.7", status: "completed", output_text: text, citations: [source],
  usage: { input_tokens: 1000, output_tokens: 200,
    server_side_tool_usage_details: { x_search_calls: 2, x_posts_fetched: 1, x_users_fetched: 0 } },
};

function worker(interrupted = false) {
  const started = new Date(Date.now() - 30_000);
  const run = { id: "run", user_id: "owner", started_at: started.toISOString(), input: { ...qualityInput, groupName: "", socialMode: "paid" } };
  const job = { id: "recent-job", job_key: "social_recent" as const, max_attempts: 3, lease_token: "lease" };
  const scope = { user_id: run.user_id, run_id: run.id, job_id: job.id, operation: job.job_key, provider: "xAI" };
  const plan = planSocialResearch(run.input, run.user_id, job.job_key, started);
  const costs: Row[] = [], reads: Row[] = [], finishes: Row[] = [], saved: Row = {};
  if (interrupted) costs.push({
    ...scope, id: "original-cost", model: completed.model, attempt_number: 1, created_at: run.started_at,
    request_status: "unknown", measurement_status: "unknown", list_price_usd: null, pricing_as_of: run.started_at.slice(0, 10),
    request_metadata: {
      request_phase: "interrupted", http_status: 200, provider_response_id: responseId, response_status: "in_progress",
      research_version: 1, research_mode: "full", research_reason: plan.reason, full_research_at: plan.fullResearchAt,
      baseline_run_id: null, baseline_report_id: null, search_from_date: plan.fromDate, search_to_date: plan.toDate,
    },
  });
  let failCheckpoint = !interrupted;
  const db = {
    from(table: string) {
      const filters: Row = {}, read: Row = { filters };
      let patch: Row | undefined, single = false;
      const query = {
        select() { if (table === "restaurant_insight_cost_events" && !patch) reads.push(read); return query; },
        eq(key: string, value: unknown) { filters[key] = value; return query; },
        is() { return query; }, lt() { return query; },
        order(key: string, options: Row) { read.order = [key, options.ascending]; return query; },
        limit(n: number) { read.limit = n; return query; },
        maybeSingle() { single = true; return query; },
        insert(row: Row) { costs.push(structuredClone(row)); return { error: null }; },
        update(row: Row) { patch = row; return query; },
        then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) {
          const rows = table === "restaurant_insight_reports" ? [] : costs.filter(row =>
            Object.entries(filters).every(([key, value]) => {
              const [field, sub] = key.split("->>");
              return (sub ? String(row[field]?.[sub]) : row[field]) === value;
            }));
          if (patch) for (const row of rows) Object.assign(row, structuredClone(patch));
          return Promise.resolve({ data: structuredClone(single ? rows[0] ?? null : rows), error: null }).then(resolve, reject);
        },
      };
      return query;
    },
    async rpc(name: string, args: Row) {
      if (name === "restaurant_insight_checkpoint_job" && args.p_output.researchComplete && failCheckpoint) {
        failCheckpoint = false;
        throw new Error("final checkpoint unavailable");
      }
      if (name === "restaurant_insight_finish_job") finishes.push(structuredClone(args));
      if (name === "restaurant_insight_checkpoint_job" || name === "restaurant_insight_finish_job") {
        Object.assign(saved, structuredClone(args.p_output));
      }
      return { data: true, error: null };
    },
  };
  return { scope, costs, reads, saved, finish: () => finishes.at(-1)!,
    execute: (attempts: number) => executeJob(db, { ...job, attempts, output: structuredClone(saved) }, run) };
}

async function offline(status: "completed" | "in_progress", test: (requests: string[]) => Promise<void>) {
  const fetchBefore = globalThis.fetch, key = Deno.env.get("XAI_API_KEY"), requests: string[] = [];
  Deno.env.set("XAI_API_KEY", "offline-test");
  globalThis.fetch = async (url, init) => {
    requests.push((init?.method ?? "GET") + " " + url);
    if (init?.method === "POST") {
      return new Response("data: " + JSON.stringify({ type: "response.completed", response: completed }) + "\n\n",
        { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json(status === "completed" ? completed : { id: responseId, status });
  };
  try { await test(requests); }
  finally {
    globalThis.fetch = fetchBefore;
    if (key === undefined) Deno.env.delete("XAI_API_KEY"); else Deno.env.set("XAI_API_KEY", key);
  }
}

function assertRecovered(output: Row, costId: string) {
  assert.ok(output, "finish RPC must retain the completed Grok reply");
  assert.equal(output.status, "done");
  assert.equal(output.researchComplete, true);
  assert.equal(output.xSearchPerformed, true);
  assert.equal(output.reuse.mode, "full");
  assert.equal(output.responseId, responseId);
  assert.equal(output.costId, costId);
  assert.equal(output.text, text);
  assert.deepEqual(output.toolSources, [source]);
}

Deno.test("Grok full result survives a failed final checkpoint through the error finish RPC", async () => {
  const d = worker();
  await offline("completed", async requests => {
    await d.execute(1);
    assert.match(d.finish().p_error, /final checkpoint unavailable/);
    assert.equal(d.finish().p_retryable, true);
    assert.equal(d.costs.length, 1);
    assert.equal(d.costs[0].request_status, "succeeded");
    assertRecovered(d.finish().p_output, d.costs[0].id);
    const settled = structuredClone(d.costs);
    await d.execute(2);
    assert.equal(d.finish().p_error, null);
    assertRecovered(d.finish().p_output, settled[0].id);
    assert.deepEqual(requests, ["POST " + endpoint]);
    assert.deepEqual(d.costs, settled);
  });
});

Deno.test("Grok retry checks only the latest owned full attempt and never repurchases a pending response", async t => {
  for (const status of ["completed", "in_progress"] as const) await t.step(status, async () => {
    const d = worker(true);
    await offline(status, async requests => {
      await d.execute(2);
      assert.equal(d.reads.length, 1);
      const read = d.reads[0];
      for (const [field, value] of Object.entries(d.scope)) assert.equal(read.filters[field], value, field);
      assert.deepEqual(read.order, ["created_at", false]);
      assert.equal(read.limit, 1);
      assert.deepEqual(requests, ["GET " + endpoint + "/" + responseId]);
      assert.equal(d.costs.length, 1);
      const cost = d.costs[0];
      assert.equal(cost.id, "original-cost");
      assert.equal(cost.attempt_number, 1);
      if (status === "in_progress") {
        assert.ok(d.finish().p_error);
        assert.notEqual(d.saved.researchComplete, true);
        assert.equal(cost.request_status, "unknown");
        assert.equal(cost.list_price_usd, null);
        return;
      }
      assert.equal(d.finish().p_error, null);
      assertRecovered(d.finish().p_output, cost.id);
      assert.equal(cost.request_status, "succeeded");
      assert.equal(cost.measurement_status, "complete");
      assert.ok(cost.list_price_usd > 0);
      const settled = structuredClone(d.costs);
      await d.execute(3);
      assert.equal(d.finish().p_error, null);
      assert.deepEqual(requests, ["GET " + endpoint + "/" + responseId]);
      assert.deepEqual(d.costs, settled);
    });
  });
});

Deno.test("Grok retry cannot substitute another response, window, attempt, or a missing ID", async t => {
  for (const [name, patch] of [
    ["different response", { provider_response_id: "resp_other" }],
    ["invalid search range", { search_to_date: "2022-01-01" }],
    ["no response ID", { provider_response_id: null }],
    ["current attempt", {}],
  ] as const) await t.step(name, async () => {
    const d = worker(true);
    Object.assign(d.costs[0].request_metadata, patch);
    if (name === "current attempt") d.costs[0].attempt_number = 2;
    const initial = structuredClone(d.costs);
    await offline("completed", async requests => {
      await d.execute(2);
      assert.ok(d.finish().p_error);
      assert.equal(d.saved.researchComplete, undefined);
      assert.deepEqual(requests, name === "different response" ? ["GET " + endpoint + "/resp_other"] : []);
      assert.deepEqual(d.costs, initial);
    });
  });
});

Deno.test("Grok retry reuses a settled result without revising its original costs", async () => {
  const d = worker(true);
  Object.assign(d.costs[0], { request_status: "succeeded", measurement_status: "complete", list_price_usd: 0.12345 });
  Object.assign(d.costs[0].request_metadata, { request_phase: "finished", response_status: "completed" });
  const settled = structuredClone(d.costs);
  await offline("completed", async requests => {
    await d.execute(2);
    assert.equal(d.finish().p_error, null);
    assertRecovered(d.finish().p_output, "original-cost");
    assert.deepEqual(requests, ["GET " + endpoint + "/" + responseId]);
    assert.deepEqual(d.costs, settled);
  });
});
