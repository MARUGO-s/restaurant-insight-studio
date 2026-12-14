import { strict as assert } from "node:assert";
import { type Baseline, COVERAGE_TOPICS, researchKey, planSocialResearch, parseDelta, mergeDelta, evidenceKey, reuseInfo, updateSummary, deltaInstructions } from "../functions/restaurant-analysis/social-reuse.ts";
import { buildResearchPrompts, socialResearch, loadSocialBaseline, buildSynthesisPrompt } from "../functions/restaurant-analysis/core.ts";
const input = { storeName: "対象店", storeUrl: "https://store.example/", groupName: "系列", selectedSites: [{ id: "tabelog", name: "食べログ", url: "https://tabelog.com/test/" }] };
const source = "https://x.com/visitor/status/123";
const baseText = "2026-10-20 料理への好意と接客の反例。価格と予約条件は未確認。古い声を現在と断定しない。".repeat(30);
const base = (): Baseline => ({ reportId: "prior-report", runId: "prior-run", userId: "owner", input, startedAt: "2026-11-01T01:00:00Z", runStatus: "done", output: { status: "done", text: baseText, sources: [source], toolSources: [source] } });
const audit = () => ({ identityMatch: true, baselineAdequate: true, counterevidenceReviewed: true, needsFullResearch: false,
  coverage: Object.fromEntries(COVERAGE_TOPICS.map(key => [key, "retained"])), searchTerms: ["対象店 新宿 不満"], gaps: ["新しい予約体験は見つからない"] });
const deltaText = () => "最新順と別表記で検索。新着の利用者体験は0件。接客への反例を含む前回ノートを保持し、現在の接客を保証しない。検索範囲の限界は残る。".repeat(4);
const audited = () => `${deltaText()}\n<DELTA_AUDIT>${JSON.stringify(audit())}</DELTA_AUDIT>`;
const now = () => new Date("2026-11-01T02:00:00Z");
Deno.test("same conditions allow reuse; focus, target sites, group and store changes require full research", () => {
  assert.equal(planSocialResearch(input, "owner", "social_recent", now(), base()).mode, "incremental");
  for (const changed of [{ ...input, researchFocus: "新たな観点" }, { ...input, groupName: "別系列" }, { ...input, storeUrl: "https://other.example" }, { ...input, selectedSites: [] }]) {
    assert.equal(planSocialResearch(changed, "owner", "social_recent", now(), base()).mode, "full");
  }
  assert.equal(researchKey(input), researchKey({ ...input, storeUrl: "https://store.example" }));
});
Deno.test("other owner, trash, deleted run, failed job and insufficient evidence cannot be reused", () => {
  for (const patch of [{ userId: "other" }, { deletedAt: "2026-11-01" }, { runDeletedAt: "2026-11-01" }, { runStatus: "failed" },
    { output: { ...base().output, status: "partial" } }, { output: { ...base().output, sources: [] } }, { output: { ...base().output, text: "too short" } }]) {
    assert.equal(planSocialResearch(input, "owner", "social_recent", now(), { ...base(), ...patch }).mode, "full");
  }
});
Deno.test("only recorded social citations qualify and count for reuse", () => {
  const b = base();
  const plan = () => planSocialResearch(input, "owner", "social_recent", now(), b);
  delete b.output.toolSources;
  assert.equal(plan().mode, "full");
  b.output.toolSources = [];
  assert.equal(plan().mode, "full");
  b.output.toolSources = [source];
  b.output.sources.push("https://x.com/other/status/789");
  const p = plan();
  assert.equal(p.mode, "incremental");
  assert.equal(reuseInfo(p, []).retainedSources, 1);
  assert.deepEqual(mergeDelta(p, { text: deltaText(), sources: [] }, parseDelta(audited())!.audit).sources, [source]);
});
Deno.test("seven-day refresh cannot be extended indefinitely by incremental updates", () => {
  const b = base();
  b.output.reuse = { version: 1, mode: "incremental", reason: "test", updatedAt: "2026-11-01T01:30:00Z", fullResearchAt: "2026-10-25T02:00:00Z", retainedSources: 1, addedSources: 0, toDate: "2026-11-02" };
  assert.equal(planSocialResearch(input, "owner", "social_recent", now(), b).reason, "periodic_full_refresh");
  b.output.reuse.fullResearchAt = "not-a-date";
  assert.equal(planSocialResearch(input, "owner", "social_recent", now(), b).mode, "full");
});
Deno.test("date windows partition full search and retain seven-day overlap for recent delta", () => {
  assert.deepEqual([planSocialResearch(input, "owner", "social_recent", now()).fromDate, planSocialResearch(input, "owner", "social_recent", now()).toDate], ["2025-11-01", "2026-11-02"]);
  const recent = planSocialResearch(input, "owner", "social_recent", now(), base());
  const history = planSocialResearch(input, "owner", "social_history", now(), base());
  assert.equal(recent.fromDate, "2026-10-25");
  assert.equal(history.fromDate, undefined); assert.equal(history.toDate, "2025-11-01");
  const leap = planSocialResearch(input, "owner", "social_recent", new Date("2028-03-01T23:59:59Z"));
  assert.equal(leap.toDate, "2028-03-02"); assert.equal(leap.fromDate, "2027-03-01");
});
Deno.test("retries and oversized accumulated evidence request full research instead of truncating", () => {
  assert.equal(planSocialResearch(input, "owner", "social_recent", now(), base(), 2).reason, "retry_full_research");
  const b = base(); b.output.text = "証拠".repeat(12000);
  assert.equal(planSocialResearch(input, "owner", "social_history", now(), b).reason, "baseline_requires_consolidation");
});
Deno.test("audit requires identity, adequacy, counterevidence, every topic and actual search terms", () => {
  assert.ok(parseDelta(audited()));
  for (const patch of [{ identityMatch: false }, { baselineAdequate: false }, { counterevidenceReviewed: false }, { needsFullResearch: true }, { coverage: {} }, { searchTerms: [] }]) {
    assert.equal(parseDelta(`${deltaText()}<DELTA_AUDIT>${JSON.stringify({ ...audit(), ...patch })}</DELTA_AUDIT>`), null);
  }
  assert.equal(parseDelta(deltaText()), null); assert.equal(parseDelta(audited() + audited()), null);
});
Deno.test("merge preserves baseline verbatim, contrary evidence and every source while deduplicating X aliases", () => {
  const plan = planSocialResearch(input, "owner", "social_recent", now(), base());
  const parsed = parseDelta(audited())!;
  const result = mergeDelta(plan, { text: parsed.text, sources: ["https://twitter.com/visitor/status/123?s=1", "https://x.com/new/status/456"] }, parsed.audit);
  assert.ok(result.text.startsWith(baseText)); assert.ok(result.text.includes("接客の反例"));
  assert.deepEqual(result.sources, [source, "https://x.com/new/status/456"]);
  assert.equal(result.reuse.fullResearchAt, base().startedAt); assert.equal(result.reuse.addedSources, 1);
  assert.equal(evidenceKey("https://x.com/i/status/456"), "x:456");
});

function database(b = base(), scope = "social_recent") {
  const queries: { table: string; filters: any[] }[] = [], costs: any[] = [];
  b.startedAt = new Date(Date.now() - 3600000).toISOString();
  const db = { from(table: string) {
    const filters: any[] = []; queries.push({ table, filters });
    const q: any = { select() { return q; }, eq(k: string, v: any) { filters.push([k, v]); return q; },
      is(k: string, v: any) { filters.push([k, v]); return q; }, lt() { return q; }, order() { return q; }, limit() { return q; }, in() { return q; },
      maybeSingle() { return q; }, insert(row: any) { costs.push(row); return Promise.resolve({ error: null }); },
      update(row: any) { costs.push(row); return q; },
      then(resolve: any, reject: any) {
        const data = table === "restaurant_insight_reports" ? [{ id: b.reportId, run_id: b.runId, user_id: "owner", deleted_at: null }]
          : table === "restaurant_insight_runs" ? { id: b.runId, user_id: b.userId, input, started_at: b.startedAt, status: "done", report_deleted_at: null }
          : table === "restaurant_insight_jobs" ? [{ job_key: scope, status: "done", output: b.output }] : null;
        return Promise.resolve({ data, error: null }).then(resolve, reject);
      } };
    return q;
  } };
  return { db, queries, costs };
}
const run = () => ({ id: "new-run", user_id: "owner", input, started_at: new Date().toISOString() });
Deno.test("baseline queries explicitly scope reports and runs to the owner and exclude trash", async () => {
  const d = database(); await loadSocialBaseline(d.db, run(), "social_recent");
  assert.ok(d.queries.filter(q => ["restaurant_insight_reports", "restaurant_insight_runs"].includes(q.table)).every(q => q.filters.some(f => f[0] === "user_id" && f[1] === "owner")));
  assert.ok(d.queries[0].filters.some(f => f[0] === "deleted_at" && f[1] === null));
});
function providerReply(text: string, searched = true) {
  const data = { type: "response.completed", response: { id: crypto.randomUUID(), status: "completed", model: "grok-4.7", output_text: text,
    usage: { input_tokens: 100, output_tokens: 50, server_side_tool_usage_details: { x_search_calls: searched ? 1 : 0, x_posts_fetched: 0, x_users_fetched: 0 } } } };
  return new Response(`data: ${JSON.stringify(data)}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
}
async function withProvider(replies: { text: string; searched?: boolean }[], fn: (requests: any[]) => Promise<void>) {
  const oldFetch = globalThis.fetch, oldKey = Deno.env.get("XAI_API_KEY"), requests: any[] = [];
  Deno.env.set("XAI_API_KEY", "test-key-never-real");
  globalThis.fetch = async (_url, init) => { requests.push(JSON.parse(String(init?.body))); const response = replies.shift(); assert.ok(response, "unexpected extra paid request"); return providerReply(response.text, response.searched); };
  try { await fn(requests); } finally { globalThis.fetch = oldFetch; if (oldKey === undefined) Deno.env.delete("XAI_API_KEY"); else Deno.env.set("XAI_API_KEY", oldKey); }
}
Deno.test("valid zero-new-post delta requires a real search, preserves evidence and meters one generation", async () => {
  await withProvider([{ text: audited() }], async requests => {
    const d = database(), result = await socialResearch(d.db, run(), { job_key: "social_recent", attempts: 1 }, "調査", { costDb: d.db, userId: "owner", operation: "social_recent" });
    assert.equal(result.status, "done"); assert.equal(result.reuse?.mode, "incremental"); assert.ok(result.text.startsWith(baseText));
    assert.equal(requests.length, 1); assert.equal(requests[0].max_turns, 4); assert.equal(requests[0].max_output_tokens, 7000);
    assert.ok(requests[0].tools[0].from_date); assert.ok(requests[0].prompt_cache_key);
    assert.equal(d.costs.filter(c => c.id).length, 1); assert.equal(d.costs.at(-1).request_metadata.research_mode, "incremental");
    assert.equal(d.costs.at(-1).measurement_status, "complete");
  });
});
Deno.test("invalid quality audit or unverified search performs one full fallback and records both charges", async () => {
  for (const response of [{ text: "監査が欠落" }, { text: audited(), searched: false }]) {
    await withProvider([response, { text: "全範囲を再調査した結果" }], async requests => {
      const d = database(), result = await socialResearch(d.db, run(), { job_key: "social_recent", attempts: 1 }, "調査", { costDb: d.db, userId: "owner", operation: "social_recent" });
      assert.equal(requests.length, 2); assert.equal(result.reuse?.mode, "full"); assert.ok(result.reuse?.fallbackReason);
      assert.equal(d.costs.filter(c => c.id).length, 2); assert.equal(d.costs.at(-1).request_metadata.research_mode, "full");
      assert.ok(d.costs.at(-1).request_metadata.full_fallback_reason);
      assert.equal(requests[1].tools[0].from_date, new Date(new Date().setUTCFullYear(new Date().getUTCFullYear() - 1)).toISOString().slice(0, 10));
    });
  }
});
Deno.test("baseline lookup failure fails open to full research and never skips investigation", async () => {
  await withProvider([{ text: "全範囲の調査" }], async requests => {
    const d = database(), broken = { from() { throw new Error("lookup unavailable"); } };
    const result = await socialResearch(broken, run(), { job_key: "social_recent", attempts: 1 }, "調査", { costDb: d.db, userId: "owner", operation: "social_recent" });
    assert.equal(requests.length, 1); assert.equal(result.reuse?.mode, "full"); assert.equal(result.reuse?.reason, "baseline_lookup_failed");
  });
});
Deno.test("completed job checkpoint is recovered without a new paid generation", async () => {
  await withProvider([], async requests => {
    const d = database();
    const saved = { ...base().output, id: "social", provider: "xAI Grok", status: "done", researchComplete: true, reuse: { version: 1 } };
    const result = await socialResearch(d.db, run(), { job_key: "social_recent", attempts: 2, output: saved }, "調査", { costDb: d.db, userId: "owner", operation: "social_recent" });
    assert.equal(result, saved); assert.equal(requests.length, 0); assert.equal(d.queries.length, 0);
  });
});

Deno.test("research summary explains dates and retained evidence without exposing internal identifiers", () => {
  const plan = planSocialResearch(input, "owner", "social_recent", now(), base());
  const summary = updateSummary(reuseInfo(plan, []), "最近の体験");
  assert.ok(summary.includes("2026-10-25")); assert.ok(summary.includes("出典を保持"));
  assert.ok(!summary.includes("prior-report")); assert.ok(!summary.includes("prior-run"));
});
Deno.test("synthesis distinguishes unread detail links from retrieved parent-page excerpts", () => {
  const prompt = buildSynthesisPrompt(input, []);
  assert.ok(prompt.includes("取得に失敗した個別口コミや再確認用URLはsourcesに入れず"));
  assert.ok(prompt.includes("その取得済みトップページを出典とし"));
});

Deno.test("delta prompts retain both search windows and one complete audit even for no new posts", () => {
  for (const scope of ["social_recent", "social_history"] as const) {
    const b = base();
    const plan = planSocialResearch(input, "owner", scope, now(), b);
    const prompt = deltaInstructions(plan, scope);
    assert.ok(prompt.includes(baseText));
    assert.match(prompt, /X検索を必ず/);
    assert.match(prompt, /200字以上/);
    assert.match(prompt, /反例/);
    if (scope === "social_recent") assert.match(prompt, /2026-10-25 00:00以上〜2026-11-02 00:00未満/);
    else assert.match(prompt, /2025-11-01 00:00より前/);
    const auditLines = prompt.split("\n").filter(line => line.includes("<DELTA_AUDIT>"));
    assert.equal(auditLines.length, 1);
    assert.match(auditLines[0], /^<DELTA_AUDIT>\{.*\}<\/DELTA_AUDIT>$/);
    assert.ok(parseDelta("あ".repeat(200) + auditLines[0]));
    assert.equal(parseDelta("あ".repeat(199) + auditLines[0]), null);
  }
});

Deno.test("delta request omits only exact visible URLs from the appendix and retains the original evidence", async () => {
  const b = base();
  const query = "https://x.com/visitor/status/234?s=20&ref=y";
  const ambiguous = ["345", "456", "567", "678", "789", "890"].map(id => "https://x.com/visitor/status/" + id);
  const unrecorded = "https://example.test/guessed";
  b.output.text += `\n[原文](${source})\n${query}。\n${ambiguous[0]}. ${ambiguous[1]}?s=20 ${ambiguous[2]}8 ` +
    `https://twitter.com/visitor/status/678 https://example.test/?target=${ambiguous[4]} prefix${ambiguous[5]} ${unrecorded}`;
  const recorded = [source, query, ...ambiguous];
  b.output.toolSources = [...recorded];
  b.output.sources = [...recorded, unrecorded];
  const d = database(b), before = structuredClone(b.output);
  await withProvider([{ text: audited() }], async requests => {
    const result = await socialResearch(d.db, run(), { job_key: "social_recent", attempts: 1 }, "調査",
      { costDb: d.db, userId: "owner", operation: "social_recent" });
    assert.equal(requests.length, 1);
    const prompt = requests[0].input[1].content;
    for (const visible of [source, query]) assert.equal(prompt.split(visible).length, 2);
    assert.ok(prompt.includes(JSON.stringify(ambiguous)));
    assert.ok(prompt.includes("〔出典未確認〕") && !prompt.includes(unrecorded));
    assert.deepEqual(b.output, before);
    assert.ok(result.text.startsWith(before.text));
    assert.deepEqual(result.toolSources, recorded);
  });
});

Deno.test("both X windows retain tools and counterexamples, and only a full run gets a length target", async () => {
  for (const scope of ["social_recent", "social_history"] as const) {
    const prompt = buildResearchPrompts({ ...input, researchFocus: "宴会の反例を確認", referencePrompt: "\n資料の条件" }).social;
    for (const full of [true, false]) {
      await withProvider([{ text: full ? baseText : audited() }], async requests => {
        const d = database(base(), scope);
        const result = await socialResearch(d.db, run(), { job_key: scope, attempts: full ? 2 : 1 }, prompt,
          { costDb: d.db, userId: "owner", operation: scope });
        assert.equal(requests.length, 1);
        const body = requests[0];
        assert.equal(result.status, "done");
        assert.equal(result.reuse?.mode, full ? "full" : "incremental");
        assert.equal(body.max_turns, 4);
        assert.equal(body.max_output_tokens, 7000);
        assert.equal(body.reasoning.effort, "low");
        assert.deepEqual(body.tools.map((t: any) => t.type), ["x_search", "web_search"]);
        assert.equal(!!body.tools[0].from_date, scope === "social_recent");
        assert.ok(body.tools[0].to_date);
        const sent = body.input.map((message: { content: string }) => message.content).join("\n");
        for (const label of ["X検索を必ず", "反例", "利用場面", "プロフィール", "同じ投稿の再取得", "投稿ごとに一度", "資料の条件", "宴会の反例を確認"]) {
          assert.ok(sent.includes(label), label);
        }
        assert.equal(sent.includes("2,000〜4,000字"), full);
        assert.equal(sent.includes("200字以上"), !full);
        assert.equal(sent.includes("<DELTA_AUDIT>"), !full);
      });
    }
  }
});

Deno.test("Grok shares only an owner-specific prompt prefix, never periods, search results or other owners' keys", async () => {
  await withProvider(Array.from({ length: 4 }, () => ({ text: baseText })), async requests => {
    const common = buildResearchPrompts({ ...input, referencePrompt: "\n社内の媒体ルール" }).social;
    for (const [user, job_key, prompt] of [["owner", "social_recent", common], ["owner", "social_history", common],
      ["other", "social_recent", common], ["owner", "social_recent", common + "改訂"]]) {
      const d = database();
      await socialResearch(d.db, { ...run(), user_id: user }, { job_key, attempts: 2 }, prompt,
        { costDb: d.db, userId: user, operation: job_key });
    }
    assert.equal(requests.length, 4);
    const [recent, history, other, changed] = requests;
    assert.deepEqual(recent.input[0], { role: "user", content: common });
    assert.deepEqual(recent.input[0], history.input[0]);
    assert.equal(recent.prompt_cache_key, history.prompt_cache_key);
    assert.notEqual(recent.prompt_cache_key, other.prompt_cache_key);
    assert.notEqual(recent.prompt_cache_key, changed.prompt_cache_key);
    assert.match(recent.prompt_cache_key, /^restaurant-v2-[0-9a-f]{64}$/);
    assert.notEqual(recent.input[1].content, history.input[1].content);
    assert.equal(recent.tools[0].from_date, history.tools[0].to_date);
    for (const body of requests) {
      assert.equal(body.input.length, 2);
      assert.equal(body.previous_response_id, undefined);
      assert.equal(body.input[1].content.includes(baseText), false);
    }
  });
});

Deno.test("Grok full and fallback research both require actual X search; tool turns have no minimum", async () => {
  const prompt = buildResearchPrompts(input).social;
  assert.doesNotMatch(prompt, /2〜4ツールターン/);
  for (const attempts of [1, 2]) {
    const failed = { text: baseText, searched: false };
    await withProvider(attempts === 1 ? [failed, failed] : [failed], async requests => {
      const d = database();
      const result = await socialResearch(d.db, run(), { attempts, job_key: "social_recent" }, prompt,
        { costDb: d.db, userId: "owner", operation: "social_recent" });
      assert.equal(result.status, "error");
      assert.match(result.error ?? "", /X検索/);
      assert.equal(requests.length, attempts === 1 ? 2 : 1);
    });
  }
});

Deno.test("Grok retry pins a delta to its original live baseline and defers a late fallback to a fresh lease", async t => {
  for (const scenario of ["valid delta", "replaced baseline", "late fallback"]) await t.step(scenario, async () => {
    const b = base(), d = database(b), current = run();
    const job = { id: "job", job_key: "social_recent", attempts: 1, lease_until: new Date(Date.now() + 30_000).toISOString() };
    const meter = { costDb: d.db, userId: "owner", runId: current.id, jobId: job.id, operation: job.job_key };
    const late = scenario === "late fallback", text = late ? "監査なし" : audited();
    await withProvider([{ text }, ...(late ? [{ text: baseText }] : [])], async requests => {
      const first = await socialResearch(d.db, current, job, "調査", meter);
      assert.equal(first.status, late ? "partial" : "done");
      assert.equal(requests.length, 1);
      const row = { ...d.costs[0], ...d.costs.at(-1), attempt_number: 1 };
      const db = { from(table: string) {
        const query = d.db.from(table);
        if (table === "restaurant_insight_cost_events") query.limit = () => ({ data: [row], error: null });
        return query;
      } };
      if (scenario === "replaced baseline") b.reportId = "another-report";
      const post = globalThis.fetch, lookups: string[] = [];
      globalThis.fetch = async (url, init) => {
        if (init?.method === "POST") return post(url, init);
        lookups.push(String(url));
        return Response.json({ id: row.request_metadata.provider_response_id, model: row.model, status: "completed",
          output_text: text, usage: { server_side_tool_usage_details: { x_search_calls: 1 } } });
      };
      const retry = () => socialResearch(db, current, { ...job, attempts: 2, lease_until: new Date(Date.now() + 360_000).toISOString() },
        "調査", { ...meter, costDb: db, attempt: 2 });
      if (scenario === "replaced baseline") {
        await assert.rejects(retry, /料金記録/);
        assert.deepEqual(lookups, []);
        assert.equal(requests.length, 1);
        return;
      }
      const result = await retry();
      assert.deepEqual(lookups, ["https://api.x.ai/v1/responses/" + row.request_metadata.provider_response_id]);
      assert.equal(requests.length, late ? 2 : 1);
      assert.equal(result.status, "done");
      if (late) {
        assert.equal(result.reuse?.mode, "full");
        assert.equal(result.reuse?.fallbackReason, "delta_quality_gate_failed");
      } else {
        assert.equal(result.text, first.text);
        assert.deepEqual(result.reuse, first.reuse);
      }
    });
  });
});
