import { strict as assert } from "node:assert";
import { executeJob } from "../functions/restaurant-analysis/core.ts";
import { evidenceUrl, qualityInput, qualityReport } from "./report_quality_fixture.ts";
import { withIntegrityReviews } from "./report_integrity_fixture.ts";

const run = { id: "test-run", user_id: "test-owner", input: qualityInput };
const jobId = "test-synthesis-job";
const responseId = "resp_background_fixture";
const synthesisModel = "gpt-6.3-astra";
const historicalModel = "gpt-6.1-terra";
const toolSource = "https://observed.test/source";
const market = { id: "market", provider: "OpenAI", status: "done", text: "市場の調査記録", sources: [evidenceUrl] };
const gourmet = { id: "gourmet", provider: "Google Gemini", status: "done", text: "媒体の調査記録", sources: [evidenceUrl], menuInventory: [] };
const social = { id: "social", provider: "xAI Grok", status: "done", text: "Xで確認した調査記録", sources: [evidenceUrl] };
const research = [
  { run_id: run.id, job_key: "market", status: "done", output: market },
  { run_id: run.id, job_key: "gourmet", status: "done", output: gourmet },
  { run_id: run.id, job_key: "social_recent", status: "done", output: social },
  { run_id: run.id, job_key: "social_history", status: "done", output: social },
];
const historicalCost = {
  id: "old-streaming-attempt",
  user_id: run.user_id,
  run_id: run.id,
  job_id: jobId,
  attempt_number: 8,
  operation: "fact_check_synthesis",
  provider: "OpenAI",
  model: historicalModel,
  request_status: "unknown",
  request_metadata: { provider_response_id: "resp_old_foreground", response_status: "in_progress" },
};

function fakeDatabase(initial: Record<string, any>[] = []) {
  const costs = structuredClone(initial);
  const calls: { name: string; args: Record<string, any> }[] = [];
  const saved: Record<string, any> = {};
  const db = {
    from(table: string) {
      assert.ok(table === "restaurant_insight_jobs" || table === "restaurant_insight_cost_events");
      const filters: ((row: Record<string, any>) => boolean)[] = [];
      let patch: Record<string, any> | undefined, limit = Infinity, single = false, sortKey = "", descending = false;
      const get = (row: Record<string, any>, key: string) => {
        const [field, metadataKey] = key.split("->>");
        return metadataKey ? String(row[field]?.[metadataKey] ?? "") : row[field];
      };
      const query = {
        select() { return query; },
        eq(key: string, value: unknown) { filters.push(row => get(row, key) === (key.includes("->>") ? String(value) : value)); return query; },
        neq(key: string, value: unknown) { filters.push(row => get(row, key) !== value); return query; },
        in(key: string, values: unknown[]) { filters.push(row => values.includes(get(row, key))); return query; },
        contains(key: string, fields: Record<string, unknown>) {
          filters.push(row => Object.entries(fields).every(([field, value]) => row[key]?.[field] === value));
          return query;
        },
        order(key: string, options?: { ascending: boolean }) { sortKey = key; descending = options?.ascending === false; return query; },
        limit(count: number) { limit = count; return query; },
        maybeSingle() { single = true; return query; },
        insert(row: Record<string, any>) {
          costs.push({ created_at: new Date(costs.length).toISOString(), ...structuredClone(row) });
          return Promise.resolve({ error: null });
        },
        update(row: Record<string, any>) { patch = row; return query; },
        then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
          let rows = (table === "restaurant_insight_jobs" ? research : costs).filter(row => filters.every(matches => matches(row)));
          if (sortKey) rows = rows.toSorted((a, b) => String(get(a, sortKey)).localeCompare(String(get(b, sortKey))) * (descending ? -1 : 1));
          if (patch) for (const row of rows) Object.assign(row, structuredClone(patch));
          rows = rows.slice(0, limit);
          return Promise.resolve({ data: structuredClone(single ? rows[0] ?? null : rows), error: null }).then(resolve, reject);
        },
      };
      return query;
    },
    async rpc(name: string, args: Record<string, any> = {}) {
      calls.push({ name, args: structuredClone(args) });
      if (name === "restaurant_insight_checkpoint_job" || name === "restaurant_insight_finish_job") {
        Object.assign(saved, structuredClone(args.p_output));
      }
      return { data: { accepted: true }, error: null };
    },
  };
  return {
    costs, calls, saved,
    execute: (attempts: number, output: Record<string, any> = saved) => executeJob(db, {
      id: jobId, job_key: "synthesis", attempts, max_attempts: 11, lease_token: "test-lease", output: structuredClone(output),
    }, run),
    executeMarket: () => executeJob(db, {
      id: "test-market-job", job_key: "market", attempts: 1, max_attempts: 3, lease_token: "test-lease", output: {},
    }, run),
  };
}

async function withProvider(mock: typeof fetch, action: () => Promise<void>) {
  const previousFetch = globalThis.fetch;
  const previousKey = Deno.env.get("OPENAI_API_KEY");
  globalThis.fetch = mock;
  Deno.env.set("OPENAI_API_KEY", "fixture-only");
  try { await action(); }
  finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) Deno.env.delete("OPENAI_API_KEY");
    else Deno.env.set("OPENAI_API_KEY", previousKey);
  }
}

function providerResponse(status: "queued" | "in_progress" | "completed", model: string | null = synthesisModel) {
  const report = withIntegrityReviews(qualityReport(), [market, gourmet, social]);
  return Response.json({
    id: responseId, ...(model ? { model } : {}), status,
    ...(status === "completed" ? {
      output: [
        { type: "web_search_call", status: "completed", action: { sources: [{ url: toolSource }] } },
        { type: "message", content: [{ type: "output_text", text: JSON.stringify({ critique: "確認の制約を残す", report }) }] },
      ],
      usage: { input_tokens: 100, output_tokens: 200 },
    } : {}),
  });
}

Deno.test("ordinary synthesis submits once and polls the same background response through quality validation", async () => {
  const d = fakeDatabase([historicalCost]);
  const methods: string[] = [];
  let completed = false, transientFailure = true;
  await withProvider(async (target, init) => {
    const method = init?.method ?? "GET";
    const url = new URL(String(target));
    methods.push(method);
    assert.equal(url.origin, "https://api.openai.com");
    if (method === "POST") {
      assert.equal(url.pathname, "/v1/responses");
      const payload = JSON.parse(String(init?.body));
      assert.equal(payload.model, synthesisModel);
      assert.equal(payload.max_output_tokens, 64_000);
      assert.deepEqual(payload.reasoning, { effort: "medium" });
      assert.equal(payload.background, true);
      assert.equal(payload.store, true);
      assert.notEqual(payload.stream, true);
      assert.deepEqual(payload.include, ["web_search_call.action.sources"]);
      assert.equal(d.costs.length, 2);
      assert.equal(d.costs[1].model, synthesisModel);
      assert.equal(d.costs[1].request_status, "unknown");
      assert.equal(d.costs[1].request_metadata.synthesis_background, true);
      return providerResponse("queued");
    }
    assert.equal(url.pathname, "/v1/responses/" + responseId);
    assert.ok([...url.searchParams.values()].includes("web_search_call.action.sources"));
    assert.equal(d.costs[1].request_metadata.provider_response_id, responseId);
    if (transientFailure) {
      transientFailure = false;
      return Response.json({ error: "temporary rate limit" }, { status: 429 });
    }
    return providerResponse(completed ? "completed" : "in_progress");
  }, async () => {
    await d.execute(9);
    assert.deepEqual(methods, ["POST"]);
    assert.equal(d.saved.backgroundSynthesisPending, true);
    assert.equal(d.costs[1].request_status, "unknown");
    assert.equal(d.calls.filter(call => call.name === "restaurant_insight_defer_synthesis").length, 1);
    assert.equal(d.calls.some(call => call.name === "restaurant_insight_finish_job"), false);

    await d.execute(9);
    assert.deepEqual(methods, ["POST", "GET"]);
    assert.equal(d.calls.filter(call => call.name === "restaurant_insight_defer_synthesis").length, 2);
    assert.equal(d.calls.some(call => call.name === "restaurant_insight_finish_job"), false);

    await d.execute(9);
    assert.deepEqual(methods, ["POST", "GET", "GET"]);
    assert.equal(d.calls.filter(call => call.name === "restaurant_insight_defer_synthesis").length, 3);
    assert.equal(d.calls.some(call => call.name === "restaurant_insight_finish_job"), false);

    completed = true;
    await d.execute(9);
    assert.deepEqual(methods, ["POST", "GET", "GET", "GET"]);
    assert.equal(d.costs.length, 2);
    assert.deepEqual(d.costs[0], historicalCost);
    assert.equal(d.costs[1].model, synthesisModel);
    assert.equal(d.costs[1].request_status, "succeeded");
    assert.equal(d.costs[1].request_metadata.response_status, "completed");
    assert.equal(d.costs[1].request_metadata.provider_response_id, responseId);
    assert.equal(d.costs[1].attempt_number, 9);
    assert.equal(d.costs[1].measurement_status, "complete");
    assert.ok(Math.abs(d.costs[1].list_price_usd - 0.0188) < 1e-10);
    const finish = d.calls.find(call => call.name === "restaurant_insight_finish_job");
    assert.ok(finish);
    assert.equal(finish.args.p_error, null);
    assert.equal(finish.args.p_output.synthesisDraft.responseId, responseId);
    assert.ok(finish.args.p_output.synthesisDraft.toolSources.includes(toolSource));
    assert.equal(JSON.parse(finish.args.p_output.report_row.report).qualityGate.version, 3);
  });
});

function providerSegment(id: string, status: "queued" | "incomplete" | "completed" | "failed", text: string, source?: string, reason?: string) {
  return Response.json({ id, model: synthesisModel, status,
    ...(reason ? { incomplete_details: { reason } } : {}),
    output: [
      ...(source ? [{ type: "web_search_call", status: "completed", action: { sources: [{ url: source }] } }] : []),
      { type: "message", content: [{ type: "output_text", text }] },
    ],
    ...(status === "queued" ? {} : { usage: { input_tokens: 100, output_tokens: status === "incomplete" ? 64_000 : 200 } }),
  });
}

Deno.test("output caps continue the same Astra draft through background polls and preserve exact JSON boundaries", async () => {
  const d = fakeDatabase();
  const ids = [responseId, "resp_continuation_two", "resp_continuation_three"];
  const sources = [toolSource, "https://observed.test/second", "https://observed.test/third"];
  const critique = "確認の制約を残す  公開情報  追加の確認";
  const report = withIntegrityReviews(qualityReport(), [market, gourmet, social]);
  report.keyFindings[0].sources = sources;
  const whole = JSON.stringify({ critique, report });
  const firstBoundary = whole.indexOf(" 公開情報");
  const secondBoundary = whole.indexOf(" 追加の確認");
  const fragments = [whole.slice(0, firstBoundary), whole.slice(firstBoundary, secondBoundary), whole.slice(secondBoundary)];
  const requests: string[] = [];
  const requestedModels: string[] = [];
  let post = 0;
  await withProvider(async (target, init) => {
    const url = new URL(String(target));
    assert.equal(url.origin, "https://api.openai.com");
    if (init?.method === "POST") {
      assert.equal(url.pathname, "/v1/responses");
      const payload = JSON.parse(String(init.body));
      requestedModels.push(payload.model);
      assert.equal(payload.model, synthesisModel);
      assert.equal(payload.max_output_tokens, 64_000);
      assert.equal(payload.background, true);
      assert.equal(payload.store, true);
      requests.push(`POST ${ids[post]}`);
      if (post > 0) {
        assert.deepEqual(payload.reasoning, { effort: "low" });
        assert.deepEqual(payload.input.map((item: { role: string }) => item.role), ["user", "assistant", "user"]);
        const transcript = payload.input[1].content;
        assert.equal(typeof transcript === "string" ? transcript : transcript[0].text, fragments.slice(0, post).join(""));
        assert.equal(d.costs.at(-1)?.request_metadata.synthesis_continuation_of, ids[post - 1]);
      }
      return providerSegment(ids[post++], "queued", "");
    }
    const index = ids.indexOf(url.pathname.split("/").at(-1)!);
    assert.ok(index >= 0);
    requests.push(`GET ${ids[index]}`);
    return index < 2
      ? providerSegment(ids[index], "incomplete", fragments[index], sources[index], "max_output_tokens")
      : providerSegment(ids[index], "completed", fragments[index], sources[index]);
  }, async () => {
    for (let i = 0; i < ids.length; i++) {
      const attempt = i + 1;
      const firstCall = d.calls.length;
      await d.execute(attempt);
      assert.deepEqual(requestedModels, Array(i + 1).fill(synthesisModel));
      assert.equal(d.saved.backgroundSynthesisPending, true);
      assert.equal(d.costs[i].request_metadata.provider_response_id, ids[i]);
      await d.execute(attempt);
      const finish = d.calls.filter(call => call.name === "restaurant_insight_finish_job").at(-1)!;
      if (i < 2) {
        assert.equal(d.costs[i].request_metadata.incomplete_reason, "max_output_tokens");
        assert.equal(d.costs[i].measurement_status, "complete");
        assert.equal(d.saved.backgroundSynthesisPending, false);
        const checkpoint = d.saved.synthesisContinuation;
        assert.equal(checkpoint.responseId, ids[i]);
        assert.equal(checkpoint.costId, d.costs[i].id);
        assert.equal(checkpoint.count, i + 1);
        assert.equal(checkpoint.text, fragments.slice(0, i + 1).join(""));
        assert.deepEqual(checkpoint.toolSources, sources.slice(0, i + 1));
        assert.equal(finish.args.p_retryable, true);
        assert.ok(finish.args.p_error);
        assert.equal(d.saved.report_row, undefined);
      } else {
        assert.equal(finish.args.p_error, null);
        assert.equal(finish.args.p_output.backgroundSynthesisPending, false);
        assert.ok(!d.calls.slice(firstCall).some(call => call.name === "restaurant_insight_checkpoint_job"
          && call.args.p_output.backgroundSynthesisPending === false));
        assert.equal(d.saved.synthesisDraft.text, whole);
        assert.deepEqual(d.saved.synthesisDraft.toolSources, sources);
        assert.equal(d.saved.report_row.critique, critique);
        const savedReport = JSON.parse(d.saved.report_row.report);
        assert.equal(savedReport.qualityGate.version, 3);
        assert.deepEqual(savedReport.keyFindings[0].sources, sources);
      }
    }
    await d.execute(3);
    assert.deepEqual(requests, ids.flatMap(id => [`POST ${id}`, `GET ${id}`]));
    assert.equal(d.costs.length, 3);
  });
});

Deno.test("non-limit incomplete responses and provider failures cannot start a paid continuation", async (t) => {
  for (const [status, reason, label] of [["incomplete", "content_filter", "content filter"],
    ["incomplete", undefined, "missing incomplete reason"], ["failed", undefined, "provider failure"]] as const) {
    await t.step(label, async () => {
      const d = fakeDatabase();
      let posts = 0;
      await withProvider(async (_target, init) => {
        if (init?.method === "POST") posts++;
        return providerSegment(responseId, status, "保存済みの途中結果", undefined, reason);
      }, async () => {
        await d.execute(1);
        const failure = d.calls.filter(call => call.name === "restaurant_insight_finish_job").at(-1)!;
        assert.equal(failure.args.p_retryable, false);
        assert.ok(failure.args.p_error);
        // A provider refusal remains noncontinuable even if the saved attempt is rechecked.
        if (status === "incomplete") await d.execute(2);
        assert.equal(posts, 1);
        assert.equal(d.costs.length, 1);
        assert.equal(d.saved.report_row, undefined);
      });
    });
  }
});

Deno.test("ambiguous continuation submission reserves one attempt without reposting", async () => {
  const d = fakeDatabase();
  let posts = 0;
  await withProvider(async (_target, init) => {
    assert.equal(init?.method, "POST");
    posts++;
    if (posts === 1) return providerSegment(responseId, "incomplete", '{"critique":"途中', toolSource, "max_output_tokens");
    assert.equal(posts, 2);
    throw new Error("disconnect after continuation was sent");
  }, async () => {
    await d.execute(1);
    await d.execute(2);
    await d.execute(3);
    assert.equal(posts, 2);
    assert.equal(d.costs.length, 2);
    assert.equal(d.costs[1].request_status, "unknown");
    assert.equal(d.costs[1].request_metadata.synthesis_continuation_of, responseId);
    assert.equal(d.saved.synthesisContinuation.text, '{"critique":"途中');
    const finish = d.calls.filter(call => call.name === "restaurant_insight_finish_job").at(-1)!;
    assert.equal(finish.args.p_retryable, false);
    assert.equal(d.saved.report_row, undefined);
  });
});

Deno.test("ambiguous initial submission keeps the reservation and blocks a second paid POST", async () => {
  const d = fakeDatabase();
  const methods: string[] = [];
  const models: string[] = [];
  await withProvider(async (_target, init) => {
    methods.push(init?.method ?? "GET");
    models.push(JSON.parse(String(init?.body)).model);
    assert.equal(d.costs.length, 1);
    assert.equal(d.costs[0].request_status, "unknown");
    assert.equal(d.costs[0].request_metadata.synthesis_background, true);
    throw new Error("test disconnect after request was sent");
  }, async () => {
    await d.execute(9);
    assert.deepEqual(methods, ["POST"]);
    assert.deepEqual(models, [synthesisModel]);
    assert.equal(d.costs[0].model, synthesisModel);
    assert.equal(d.costs[0].request_status, "unknown");
    assert.equal(d.costs[0].request_metadata.provider_response_id ?? null, null);
    await d.execute(10);
    assert.deepEqual(methods, ["POST"]);
    assert.equal(d.costs.length, 1);
    const finish = d.calls.filter(call => call.name === "restaurant_insight_finish_job").at(-1);
    assert.ok(finish);
    assert.equal(finish.args.p_retryable, false);
    assert.ok(finish.args.p_error);
    assert.equal(d.saved.report_row, undefined);
  });
});

Deno.test("completed Terra billing record recovers a missing checkpoint without a new generation", async () => {
  const completedCost = {
    ...historicalCost,
    id: "completed-background-attempt",
    attempt_number: 9,
    request_status: "succeeded",
    request_metadata: { synthesis_background: true, provider_response_id: responseId, response_status: "completed" },
  };
  const d = fakeDatabase([completedCost]);
  const methods: string[] = [];
  await withProvider(async (target, init) => {
    methods.push(init?.method ?? "GET");
    assert.equal(new URL(String(target)).pathname, "/v1/responses/" + responseId);
    return providerResponse("completed", null);
  }, async () => {
    await d.execute(10);
    assert.deepEqual(methods, ["GET"]);
    assert.equal(d.costs.length, 1);
    assert.equal(d.costs[0].id, completedCost.id);
    assert.equal(d.costs[0].model, historicalModel);
    assert.ok(Math.abs(d.costs[0].list_price_usd - 0.0111) < 1e-10);
    assert.equal(d.costs[0].attempt_number, 9);
    assert.equal(d.saved.synthesisDraft.costId, completedCost.id);
    assert.ok(d.saved.report_row);

    await d.execute(10);
    assert.deepEqual(methods, ["GET"]);
    assert.equal(d.costs.length, 1);
    const finish = d.calls.filter(call => call.name === "restaurant_insight_finish_job").at(-1);
    assert.ok(finish);
    assert.equal(finish.args.p_error, null);
    assert.equal(JSON.parse(finish.args.p_output.report_row.report).qualityGate.version, 3);
  });
});

Deno.test("pending historical Astra 6.2 completes by GET only with original model and price snapshot", async (t) => {
  for (const returnedModel of ["gpt-6.2-astra", null]) await t.step(returnedModel ?? "omitted provider model", async () => {
    const pending = { ...historicalCost, id: "historical-astra-pending", model: "gpt-6.2-astra",
      request_metadata: { synthesis_background: true, provider_response_id: responseId, response_status: "in_progress" } };
    const d = fakeDatabase([pending]);
    const methods: string[] = [];
    await withProvider(async (target, init) => {
      methods.push(init?.method ?? "GET");
      assert.equal(new URL(String(target)).pathname, "/v1/responses/" + responseId);
      assert.equal(init?.body, undefined);
      return providerResponse("completed", returnedModel);
    }, async () => {
      await d.execute(9, { backgroundSynthesisPending: true });
      assert.deepEqual(methods, ["GET"]);
      assert.equal(d.costs.length, 1);
      assert.equal(d.costs[0].id, pending.id);
      assert.equal(d.costs[0].attempt_number, pending.attempt_number);
      assert.equal(d.costs[0].model, "gpt-6.2-astra");
      assert.equal(d.costs[0].request_status, "succeeded");
      assert.equal(d.costs[0].measurement_status, "complete");
      assert.deepEqual(d.costs[0].rates, { input_usd_per_million: 8, cached_input_usd_per_million: 0.4,
        cache_write_usd_per_million: 10, output_usd_per_million: 40, web_search_usd_per_call: 0.01 });
      assert.ok(Math.abs(d.costs[0].list_price_usd - 0.0188) < 1e-10);
      assert.ok(d.saved.report_row);
      assert.equal(d.saved.synthesisDraft.responseId, responseId);
      const settled = structuredClone(d.costs[0]);
      await d.execute(10);
      assert.deepEqual(methods, ["GET"]);
      assert.deepEqual(d.costs, [settled]);
      assert.equal(d.calls.filter(c => c.name === "restaurant_insight_finish_job").at(-1)?.args.p_error, null);
    });
  });
});

Deno.test("unknown historical Astra 6.2 without response ID cannot buy a new Astra 6.3 attempt", async () => {
  const pending = { ...historicalCost, model: "gpt-6.2-astra", request_metadata: { synthesis_background: true } };
  const d = fakeDatabase([pending]);
  let fetches = 0;
  await withProvider(async () => { fetches++; throw new Error("unexpected provider request"); }, async () => {
    await d.execute(9, { backgroundSynthesisPending: true });
    await d.execute(10);
    assert.equal(fetches, 0);
    assert.deepEqual(d.costs, [pending]);
    assert.equal(d.saved.report_row, undefined);
    const finish = d.calls.filter(c => c.name === "restaurant_insight_finish_job").at(-1)!;
    assert.ok(finish.args.p_error);
    assert.equal(finish.args.p_retryable, false);
  });
});

Deno.test("market research keeps using Terra and its own cost operation", async () => {
  const d = fakeDatabase();
  await withProvider(async (_target, init) => {
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.model, historicalModel);
    assert.equal(payload.stream, true);
    assert.deepEqual(payload.tools, [{ type: "web_search" }]);
    const response = { id: "resp_market", model: historicalModel, status: "completed", output_text: "市場の調査結果",
      usage: { input_tokens: 100, output_tokens: 200 } };
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`);
  }, async () => {
    await d.executeMarket();
    assert.equal(d.costs.length, 1);
    assert.equal(d.costs[0].operation, "market_research");
    assert.equal(d.costs[0].model, historicalModel);
    assert.equal(d.costs[0].request_status, "succeeded");
    const finish = d.calls.find(call => call.name === "restaurant_insight_finish_job");
    assert.ok(finish);
    assert.equal(finish.args.p_error, null);
    assert.equal(finish.args.p_output.provider, "OpenAI · GPT-6.1 Terra");
  });
});
