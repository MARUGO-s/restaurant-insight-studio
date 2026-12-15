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
const market = { id: "market", provider: "OpenAI", status: "done", text: "市場の調査記録", sources: [evidenceUrl], toolSources: [evidenceUrl] };
const gourmet = { id: "gourmet", provider: "Google Gemini", status: "done", text: "媒体の調査記録", sources: [evidenceUrl], menuInventory: [] };
const social = { id: "social", provider: "xAI Grok", status: "done", text: "Xで確認した調査記録", sources: [evidenceUrl] };
const research: { run_id: string; job_key: string; status: string; output: typeof social & { toolSources?: string[]; menuInventory?: unknown[] } }[] = [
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

function fakeDatabase(initial: Record<string, any>[] = [], jobs = research, input = qualityInput) {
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
          let rows = (table === "restaurant_insight_jobs" ? jobs : costs).filter(row => filters.every(matches => matches(row)));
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
    }, { ...run, input }),
    executeMarket: () => executeJob(db, {
      id: "test-market-job", job_key: "market", attempts: 1, max_attempts: 3, lease_token: "test-lease", output: {},
    }, { ...run, input }),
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

const courseList = "https://www.hotpepper.jp/strJ000000001/course/";
const detail = new URL("../course_cnod01/", courseList).href;
const plan = "https://r.gnavi.co.jp/plan/abcd12345678/plan-reserve/plan/plan_list/:c-1?sc_lid=plan_list_title";
const encodedPlan = plan.replace(":c-", "%3Ac-");
function savedCitations(urls: string[], observed: string[]) {
  const d = fakeDatabase([{ ...historicalCost, request_status: "succeeded", model: synthesisModel,
    request_metadata: { synthesis_background: true, provider_response_id: responseId, response_status: "completed" } }]);
  const report = withIntegrityReviews(qualityReport(), [market, gourmet, social]);
  report.claimReviews[1].sources = urls;
  report.detailSections[0].sources = urls;
  const text = JSON.stringify({ critique: "確認範囲を明記", report });
  d.saved.synthesisDraft = { version: 1, requiredReportVersion: 3, responseStatus: "completed", responseId,
    text, toolSources: observed, costId: historicalCost.id };
  return { ...d, text, finish: () => d.calls.filter(c => c.name === "restaurant_insight_finish_job").at(-1)!.args };
}

Deno.test("source pass matches only the recorded GNAVI category URL with the same store, ID and query", async () => {
  let calls = 0;
  await withProvider(async () => { calls++; throw Error("unexpected fetch"); }, async () => {
    for (const url of [plan, plan.replace("c-1", "c-2"), plan.replace("abcd", "abce"), plan + "x",
      plan.replace("r.gnavi.co.jp", "other.test"), plan.replace(":c-", "%253Ac-")]) {
      const d = savedCitations([url], [encodedPlan]);
      await d.execute(2);
      if (url === plan) {
        assert.equal(d.finish().p_error, null);
        assert.deepEqual(JSON.parse(d.saved.report_row.report).claimReviews[1].sources, [plan]);
      } else assert.equal(d.finish().p_retryable, false);
    }
    assert.equal(calls, 0);
  });
});

function courseHtml(url = detail) {
  return `<link rel="canonical" href="${url}"><h2 class="courseNameText">宴会コース</h2>
    <div class="courseDetailContent">利用人数 2名～ 品数 5品</div>
    <div class="courseDetailPriceNumber">4,500</div><div class="courseMenu">前菜、スープ、魚料理、肉料理、デザート</div>`;
}
const html = (text: string) => new Response(text, { headers: { "Content-Type": "text/html; charset=UTF-8" } });
Deno.test("source pass confirms one missing course for many citations once, including saved retries", async () => {
  const d = savedCitations([detail, plan], [courseList, encodedPlan]);
  const original = structuredClone(d.costs);
  const calls: string[] = [];
  await withProvider(async (target, init) => {
    calls.push(`${init?.method} ${target} ${init?.redirect} ${init?.credentials}`);
    return html(courseHtml());
  }, async () => {
    await d.execute(2);
    assert.equal(d.finish().p_error, null);
    const report = JSON.parse(d.saved.report_row.report);
    assert.deepEqual(report.claimReviews[1], JSON.parse(d.text).report.claimReviews[1]);
    assert.equal(report.qualityGate.hotpepperCourses.pages[0].url, detail);
    assert.equal(report.qualityGate.hotpepperCourses.additionalGenerations, 0);
    assert.deepEqual(report.qualityGate.planAliases, [{ url: plan, recorded: encodedPlan }]);
    assert.equal(d.saved.synthesisDraft.text, d.text);
    await d.execute(3);
    assert.equal(d.finish().p_error, null);
    assert.deepEqual(calls, [`GET ${detail} error omit`]);
    assert.deepEqual(d.costs, original);
  });
});

function lunchHtml(url: string) {
  return `<link rel="canonical" href="${url}"><h2 class="courseNameText">選べるランチ</h2>
    <div class="courseDetailContent"><span class="courseDetailPriceNumber">3,500</span>
      <table><tr><th>利用人数</th><td>1～6名のご予約</td></tr>
      <tr><th>予約可能時間</th><td>11:30～14:00</td></tr></table></div>
    <p class="courseMenu">1.前菜の盛り合わせ<br><br>2.魚料理<br>3.季節の果物</p>`;
}
const details = (n: number) => Array.from({ length: n }, (_, i) => detail.replace("d01", "d" + String(i + 1).padStart(2, "0")));

Deno.test("saved synthesis verifies five courses including a numbered menu in groups of three with no new model call", async () => {
  const urls = details(5);
  const d = savedCitations([...urls, detail], [courseList]);
  const costs = structuredClone(d.costs);
  const seen: string[] = [];
  let active = 0, peak = 0;
  await withProvider(async (target, init) => {
    assert.equal(init?.method, "GET");
    seen.push(String(target));
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return html(String(target) === detail ? lunchHtml(detail) : courseHtml(String(target)));
  }, async () => {
    await d.execute(2);
    assert.equal(d.finish().p_error, null);
    assert.equal(JSON.parse(d.saved.report_row.report).qualityGate.hotpepperCourses.pages.length, 5);
    await d.execute(3);
    assert.equal(d.finish().p_error, null);
    assert.deepEqual(seen, urls);
    assert.equal(peak, 3);
    assert.equal(d.saved.synthesisDraft.text, d.text);
    assert.deepEqual(d.costs, costs);
  });
});

Deno.test("a failed course never becomes evidence or causes the other verified pages to be fetched again", async () => {
  const urls = details(6);
  const d = savedCitations(urls, [courseList]);
  let calls = 0;
  await withProvider(async url => {
    calls++;
    return html(url === urls[3] ? lunchHtml(detail) : courseHtml(String(url)));
  }, async () => {
    for (const i of [2, 3]) {
      await d.execute(i);
      assert.equal(d.finish().p_retryable, false);
      assert.equal(d.saved.report_row, undefined);
      assert.equal(d.saved.courseSourceCheck.hpPages.length, 5);
      assert.equal(calls, 6);
    }
  });
});

Deno.test("source pass refuses untrusted pages, redirects and incomplete menus; no repeat even after a failure", async () => {
  for (const [urls, response, count] of [
    [[detail.replace("0001/", "0002/")], () => html(courseHtml()), 0],
    [[detail + "?next=1", detail.replace(".jp/", ".jp.example/"), "https://other.test/x"], () => html(courseHtml()), 0],
    [[detail], () => html(lunchHtml(detail).replace("2.魚料理", "4.魚料理")), 1],
    [[detail], () => html(lunchHtml(detail).replace("予約可能時間", "備考")), 1],
    [[detail], () => html(lunchHtml(detail).replace("1～6名", "")), 1],
    [[detail], () => Response.redirect("https://other.test/"), 1],
    [[detail], () => html(courseHtml(courseList)), 1],
    [[detail], () => html(courseHtml().replace("courseMenu", "footer")), 1],
    [[detail], () => html(courseHtml() + "x".repeat(524288)), 1],
    [[detail], () => { throw Error("timeout"); }, 1],
  ] as [string[], () => Response, number][]) {
    const d = savedCitations(urls, [courseList]);
    let calls = 0;
    await withProvider(async () => { calls++; return response(); }, async () => {
      for (const i of [2, 3]) {
        await d.execute(i);
        assert.equal(d.finish().p_retryable, false);
        assert.match(d.finish().p_error, /claimReviews/);
        assert.equal(d.saved.report_row, undefined);
      }
      assert.equal(calls, count);
      assert.equal(d.costs.length, 1);
    });
  }
});

const storeRoot = new URL("../", courseList).href;
const hotpepperInput = { ...qualityInput, selectedSites: [...qualityInput.selectedSites, { id: "hotpepper", name: "ホットペッパー", url: "" }] };
function courseResearch() {
  const jobs = structuredClone(research);
  jobs[0].output = { ...market, toolSources: [evidenceUrl, storeRoot] };
  jobs[1].output = { ...gourmet, text: gourmet.text + " " + courseList };
  return jobs;
}
function listingHtml(links: string[], shop = "テスト 店") {
  return `<link rel="canonical" href="${courseList}"><h1 class="shopName">${shop}</h1>
    <ul class="courseList">${links.map(url => `<li><p class="courseCassetteTitle"><a href="${url}">ランチ 3,000円</a></p></li>`).join("")}</ul>`;
}

Deno.test("before synthesis only listed same-store pages with valid bodies enter the pinned ledger, including after polling", async () => {
  const d = fakeDatabase([], courseResearch(), hotpepperInput);
  const bad = details(2)[1];
  const seen: string[] = [];
  let prompt = "";
  await withProvider(async (target, init) => {
    const url = String(target);
    seen.push(url);
    if (url === courseList) return html(listingHtml([new URL(detail).pathname, detail, bad,
      detail.replace("0001/", "0002/"), detail + "cpnh01/", detail + "?x=1", "https://example.invalid/"]));
    if (url === detail) return html(lunchHtml(detail));
    if (url === bad) return html(lunchHtml(detail));
    if (init?.method === "POST") {
      prompt = JSON.parse(String(init.body)).input;
      return providerResponse("queued");
    }
    const r = withIntegrityReviews(qualityReport(), [market, gourmet, social]);
    r.researchCoverage.push({ ...r.researchCoverage[0], targetId: "hotpepper", sources: ["SRC4"] });
    r.claimReviews[1].sources = ["SRC4"];
    return providerSegment(responseId, "completed", JSON.stringify({ critique: "価格差の確認が必要", report: r }));
  }, async () => {
    await d.execute(1);
    assert.deepEqual(seen.slice(0, 3), [courseList, detail, bad]);
    assert.equal(seen.length, 4);
    assert.deepEqual(d.saved.sourceIndex, [evidenceUrl, storeRoot, courseList, detail]);
    assert.ok(prompt.includes('"SRC4":"' + detail + '"'));
    assert.ok(prompt.includes('"sourceId":"SRC4"') && prompt.includes("選べるランチ") && prompt.includes("料金欄 3,500円"));
    assert.ok(prompt.includes("ランチ 3,000円") && prompt.includes("正しい販売価格は未確認"));
    assert.ok(!prompt.includes(bad));
    await d.execute(2);
    await d.execute(3);
    assert.equal(seen.length, 5);
    const report = JSON.parse(d.saved.report_row.report);
    assert.deepEqual(report.claimReviews[1].sources, [detail]);
    assert.equal(report.qualityGate.sourceLedger.SRC4, detail);
    assert.equal(report.qualityGate.hotpepperCourses.pages.length, 2);
    assert.ok(!d.saved.report_row.report.includes("前菜の盛り合わせ"));
    assert.equal(d.costs.length, 1);
  });
});

Deno.test("a note alone, ambiguous store, or mismatched listing cannot add evidence", async () => {
  for (const mode of ["note", "ambiguous", "name", "canonical", "host"]) {
    const jobs = courseResearch();
    const other = storeRoot.replace("0001", "0002");
    if (mode === "note") jobs[0].output = { ...market };
    if (mode === "ambiguous") {
      jobs[0].output = { ...market, toolSources: [evidenceUrl, storeRoot, other] };
      jobs[1].output.text += " " + other;
    }
    const input = structuredClone(hotpepperInput);
    if (mode === "host") input.selectedSites[1].url = courseList.replace(".jp/", ".jp.invalid/");
    const d = fakeDatabase([], jobs, input);
    const calls: string[] = [];
    await withProvider(async (target, init) => {
      if (init?.method === "POST") return providerResponse("queued");
      calls.push(String(target));
      return html(mode === "name" ? listingHtml([detail], "テスト店 別館") : listingHtml([detail]).replace(courseList, other));
    }, async () => {
      await d.execute(1);
      assert.deepEqual(calls, ["name", "canonical"].includes(mode) ? [courseList] : []);
      assert.ok(!d.saved.sourceIndex.includes(detail) && !d.saved.sourceIndex.includes(courseList));
    });
  }
});

Deno.test("old mixed checkpoints preserve earlier checks but can recover a skipped group of courses", async () => {
  for (const n of [1, 5, 21]) {
    const urls = details(n);
    const d = savedCitations(urls, [courseList]);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(d.text));
    const originalHash = [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, "0")).join("");
    d.saved.courseSourceCheck = { originalHash, costId: historicalCost.id, responseId, hpPages: [], courseDetailVerification: [] };
    let calls = 0;
    await withProvider(async url => { calls++; return html(courseHtml(String(url))); }, async () => {
      await d.execute(2);
      await d.execute(3);
      assert.equal(calls, n === 1 ? 0 : Math.min(20, n));
      assert.equal(Boolean(d.saved.report_row), n === 5);
      if (n === 21) assert.deepEqual(d.saved.sourceRecovery.unmatchedSources, [urls[20]]);
    });
  }
});

Deno.test("paid loop guard: empty or repeated output and the fourth cap are terminal even after another lease", async () => {
  for (const fragments of [["   "], ["原稿の先頭です", "原稿の先頭です"], ["一つ目", "二つ目", "三つ目", "四つ目"]]) {
    const d = fakeDatabase();
    let posts = 0;
    await withProvider(async (_, init) => {
      if (init?.method === "POST") posts++;
      return providerSegment(`resp_cap_${posts}`, "incomplete", fragments[posts - 1] ?? "新規購入禁止", undefined, "max_output_tokens");
    }, async () => {
      for (let i = 1; i <= fragments.length; i++) await d.execute(i);
      const last = d.calls.filter(c => c.name === "restaurant_insight_finish_job").at(-1)!;
      assert.equal(last.args.p_retryable, false);
      await d.execute(fragments.length + 1);
      assert.equal(posts, fragments.length);
      assert.equal(d.costs.length, posts);
      assert.equal(d.saved.report_row, undefined);
    });
  }
});

Deno.test("assigned source IDs resolve only inside evidence fields, never from generated lookalike ledgers", async () => {
  for (const ref of ["SRC1", "SRC99"]) {
    const d = fakeDatabase();
    const r = withIntegrityReviews(qualityReport(), [market, gourmet, social]);
    r.claimReviews[0].sources = [ref];
    r.detailSections[0].sources = [ref];
    Object.assign(r, { qualityGate: { sourceLedger: { SRC99: evidenceUrl } } });
    const text = JSON.stringify({ critique: "検証結果", report: r });
    let calls = 0, prompt = "";
    await withProvider(async (_, init) => {
      calls++; prompt = JSON.parse(String(init?.body)).input;
      return providerSegment(responseId, "completed", text);
    }, async () => {
      await d.execute(1);
      assert.ok(prompt.includes(`"SRC1":"${evidenceUrl}"`));
      assert.equal(d.saved.synthesisDraft.text, text);
      await d.execute(2);
      assert.equal(calls, 1);
      if (ref === "SRC1") {
        const report = JSON.parse(d.saved.report_row.report);
        assert.deepEqual(report.claimReviews[0].sources, [evidenceUrl]);
        assert.deepEqual(report.detailSections[0].sources, [evidenceUrl]);
        assert.equal(report.qualityGate.sourceLedger.SRC99, undefined);
      } else assert.equal(d.saved.report_row, undefined);
    });
  }
});

Deno.test("legacy note candidates require a new independent page receipt once; no guessed, redirected or empty sources", async () => {
  const post = "https://x.com/example/status/1234567890123456789";
  const listing = "https://hitosara.com/0000000001/";
  const desc = "実際に確認した投稿の一部を表示しています。";
  const card = `<meta property="og:url" content="${post}"><meta property="og:description" content="${desc}"><title>Example on X: ${desc} / X</title>`;
  const page = `<link rel="canonical" href="${listing}"><title>店舗案内</title><body><article>${"掲載中の店舗情報を参照。".repeat(16)}</article></body>`;
  const original = market.text;
  try {
    for (const mode of ["valid", "missing-note", "missing-origin", "new", "query", "wrong-id", "shell", "not-approved", "redirect"]) {
      const urls = mode === "not-approved" ? ["https://unlisted.test/menu/"] : mode === "query" ? [listing + "?item=2"] : [post, listing];
      const observed = mode === "missing-origin" ? [] : urls.map(u => new URL(u).origin + "/recorded");
      const d = savedCitations(urls, observed);
      if (mode === "new") d.saved.sourceIndex = [evidenceUrl];
      market.text = original + (mode === "missing-note" ? "" : " " + urls.join(" "));
      let count = 0;
      await withProvider(async (url, init) => {
        count++;
        assert.equal(init?.method, "GET"); assert.equal(init?.redirect, "error"); assert.equal(init?.credentials, "omit");
        if (mode === "redirect") return new Response(null, { status: 302 });
        if (mode === "shell") return html("<title>loading</title>");
        if (String(url) === post) return html(mode === "wrong-id" ? card.replace(post, post + "1") : card);
        assert.equal(String(url), listing);
        return html(page);
      }, async () => {
        await d.execute(2); await d.execute(3);
        assert.equal(count, ["valid", "wrong-id", "shell", "redirect"].includes(mode) ? 2 : 0, mode);
        assert.equal(d.saved.synthesisDraft.text, d.text);
        assert.equal(d.costs.length, 1);
        if (mode === "valid") {
          assert.equal(d.finish().p_error, null);
          assert.equal(JSON.parse(d.saved.report_row.report).qualityGate.publicPageChecks.pages.length, 2);
        } else { assert.equal(d.finish().p_retryable, false); assert.ok(!d.saved.report_row); }
      });
    }
  } finally { market.text = original; }
});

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
      assert.equal(payload.text.format.type, "json_schema");
      assert.equal(payload.text.format.strict, true);
      assert.equal(payload.text.format.schema.properties.report.properties.claimReviews.type, "object");
      assert.equal(payload.max_output_tokens, 64_000);
      assert.deepEqual(payload.reasoning, { effort: "medium" });
      assert.equal(payload.background, true);
      assert.equal(payload.store, true);
      assert.notEqual(payload.stream, true);
      assert.deepEqual(payload.prompt_cache_options, { mode: "explicit" });
      assert.equal(typeof payload.input, "string");
      assert.equal(payload.background_options, undefined);
      assert.equal(payload.service_tier, undefined);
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

Deno.test("structured output passes pinned quotation and quality gates, then replays the original draft without another request", async () => {
  const marketNote = { ...market, text: "掲載された利用条件を現場で照合する必要がある。" };
  const jobs = research.map(j => j.job_key === "market" ? { ...j, output: marketNote } : j);
  const d = fakeDatabase([], jobs);
  let posts = 0, gets = 0, text = "";
  await withProvider(async (_target, init) => {
    if (init?.method === "POST") {
      posts++;
      const schema = JSON.parse(String(init.body)).text.format.schema.properties.report.properties;
      const ids = schema.claimReviews.required;
      assert.ok(ids.includes("Q1"));
      const report: any = withIntegrityReviews(qualityReport(), [marketNote, gourmet, social]);
      report.claimReviews = Object.fromEntries(ids.map((id: string) => [id, id === "Q1" ? { decision: "unverified", reason: "現場条件は未確認", sources: [] } : null]));
      report.literalClaimReviews = [gourmet, social].map(a => ({ citation: { agentId: a.id, claim: a.text }, decision: "unverified", reason: "個別根拠未取得", sources: [] }));
      report.productReviews = {};
      report.webSources = [];
      report.researchCoverage = Object.fromEntries(report.researchCoverage.map(({ targetId, ...row }: any) => [targetId, row]));
      report.detailSections = Object.fromEntries(report.detailSections.map(({ id, ...row }: any) => [id, row]));
      report.additionalSections = [];
      text = JSON.stringify({ formatVersion: "structured_v1", critique: "未確認事項を区別する", report });
      assert.equal(d.saved.synthesisWireFormat, "structured_v1");
      return providerResponse("queued");
    }
    gets++;
    return providerSegment(responseId, "completed", text);
  }, async () => {
    await d.execute(1);
    await d.execute(1);
    const finish = d.calls.filter(c => c.name === "restaurant_insight_finish_job").at(-1)!.args;
    assert.equal(finish.p_error, null);
    assert.equal(finish.p_output.synthesisDraft.text, text);
    const report = JSON.parse(finish.p_output.report_row.report);
    assert.equal(report.qualityGate.version, 3);
    assert.equal(report.claimReviews[0].claim, marketNote.text);
    assert.equal(report.detailSections.length, 10);
    await d.execute(2);
    assert.equal(posts, 1);
    assert.equal(gets, 1);
    assert.equal(d.costs.length, 1);
    assert.equal(d.saved.synthesisDraft.text, text);
  });
});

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
      assert.equal(payload.text?.format?.type, post ? undefined : "json_schema");
      assert.deepEqual(payload.prompt_cache_options, post ? undefined : { mode: "explicit" });
      assert.equal(payload.model, synthesisModel);
      assert.equal(payload.max_output_tokens, 64_000);
      assert.equal(payload.background, true);
      assert.equal(payload.store, true);
      requests.push(`POST ${ids[post]}`);
      if (post > 0) {
        assert.deepEqual(payload.reasoning, { effort: "medium" });
        assert.equal(d.saved.synthesisContinuation.reviewIndexHash, d.saved.reviewIndexHash);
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
        await d.execute(2);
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

Deno.test("market research keeps using Terra and its own cost operation when synthesis uses Sol", async () => {
  const input = { ...qualityInput, synthesisModel: "gpt-6.2-sol" };
  const d = fakeDatabase([], research, input);
  await withProvider(async (_target, init) => {
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.model, historicalModel);
    assert.equal(payload.reasoning.effort, "low");
    assert.equal(payload.max_output_tokens, 16_000);
    assert.deepEqual(payload.prompt_cache_options, { mode: "explicit" });
    assert.equal(typeof payload.input, "string");
    assert.equal(payload.background_options, undefined);
    assert.match(payload.input, /個別出典URL.*反証・留保/);
    assert.match(payload.input, /再検索は不足・矛盾・反例・更新/);
    assert.match(payload.input, /実読できた3店を目安に比較する（最大5店）/);
    assert.equal(payload.stream, true);
    assert.deepEqual(payload.tools, [{ type: "web_search" }]);
    assert.deepEqual(payload.include, ["web_search_call.action.sources"]);
    const response = { id: "resp_market", model: historicalModel, status: "completed", output_text: "市場の調査結果 https://example.test/prose-only",
      output: [{ type: "web_search_call", status: "completed", action: { sources: [{ url: toolSource }] } }],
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
    assert.deepEqual(finish.args.p_output.sources, [toolSource]);
    assert.equal(finish.args.p_output.provider, "OpenAI · GPT-6.1 Terra");
  });
});

Deno.test("compact reviews pin the quote index before POST, survive polling and restore v3 evidence without another purchase", async t => {
  const marketLine = "駅前の比較店は昼食の提供時間を店頭と公式ページの両方に掲載している";
  const excerpt = "夕食の最終受付は午後八時と掲載されている";
  const lunch = { id: "M1", name: "昼のコース", price: "2,000円", conditions: "二名から", site: "公式", source: evidenceUrl };
  const dinner = { ...lunch, id: "M2", name: "夜のコース", price: "4,000円" };
  const jobs = structuredClone(research);
  jobs[0].output.text = marketLine;
  jobs[1].output.text = "予約案内には、" + excerpt + "。";
  jobs[1].output.menuInventory = [lunch, dinner];
  jobs[2].output.text = "昼食に訪れたという一般利用者の投稿を一件確認した";
  const raw = JSON.stringify({ critique: "提供時間と受付時刻を区別した。", report: {
    ...withIntegrityReviews(qualityReport(), [market, gourmet, social]),
    claimReviews: [
      ["Q1", "supported", "公式の記載と一致", ["SRC1"]],
      [["gourmet", excerpt], "supported", "予約案内と一致", ["SRC1"]],
      [["social", jobs[2].output.text], "unverified", "投稿数が限られる", []],
    ],
    productReviews: [
      ["M1", "confirmed", "昼の掲載額と一致", ["SRC1"]],
      ["M2", "corrected", "夜の料金欄を確認", ["SRC1"], { price: "4,500円" }],
    ],
  } });

  for (const tamper of [false, true]) await t.step(tamper ? "changed index hash" : "normal replay", async () => {
    const d = fakeDatabase([], jobs);
    const methods: string[] = [];
    let pinned = "", payload: any;
    await withProvider(async (_, init) => {
      methods.push(init?.method ?? "GET");
      if (init?.method === "POST") {
        pinned = d.saved.reviewIndexHash;
        payload = JSON.parse(String(init.body));
        return providerResponse("queued");
      }
      return providerSegment(responseId, "completed", raw);
    }, async () => {
      await d.execute(1);
      assert.match(pinned, /^[0-9a-f]{64}$/);
      assert.equal(d.saved.reviewIndexHash, pinned);
      assert.equal(payload.reasoning.effort, "medium");
      assert.equal(payload.max_output_tokens, 64_000);
      assert.deepEqual(payload.tools, [{ type: "web_search" }]);
      assert.deepEqual(payload.include, ["web_search_call.action.sources"]);
      assert.match(payload.input, /\bQ1\b/);
      assert.ok(payload.input.includes(marketLine));
      if (tamper) d.saved.reviewIndexHash = (pinned[0] === "0" ? "1" : "0") + pinned.slice(1);
      await d.execute(2);
      const settled = structuredClone(d.costs);
      await d.execute(3);
      assert.deepEqual(methods, ["POST", "GET"]);
      assert.equal(settled.length, 1);
      assert.deepEqual(d.costs, settled);
      assert.equal(d.saved.synthesisDraft.text, raw);
      const finish = d.calls.filter(call => call.name === "restaurant_insight_finish_job").at(-1)!.args;
      if (tamper) {
        assert.ok(finish.p_error);
        assert.equal(finish.p_retryable, false);
        assert.equal(d.saved.report_row, undefined);
        assert.equal(d.saved.sourceRecovery.status, "needs_review");
        return;
      }
      assert.equal(finish.p_error, null);
      const report = JSON.parse(finish.p_output.report_row.report);
      assert.equal(report.qualityGate.version, 3);
      assert.deepEqual(report.claimReviews, [
        { agentId: "market", claim: marketLine, decision: "supported", reason: "公式の記載と一致", sources: [evidenceUrl] },
        { agentId: "gourmet", claim: excerpt, decision: "supported", reason: "予約案内と一致", sources: [evidenceUrl] },
        { agentId: "social", claim: jobs[2].output.text, decision: "unverified", reason: "投稿数が限られる", sources: [] },
      ]);
      assert.deepEqual(report.productReviews, [
        { id: "M1", status: "confirmed", reason: "昼の掲載額と一致", sources: [evidenceUrl] },
        { id: "M2", status: "corrected", reason: "夜の料金欄を確認", sources: [evidenceUrl],
          corrected: { name: dinner.name, site: dinner.site, price: "4,500円", conditions: dinner.conditions, source: evidenceUrl } },
      ]);
      assert.deepEqual(report.originalProductInventory, [lunch, dinner]);
      assert.equal(report.productInventory[1].price, "4,500円");
    });
  });
});

Deno.test("a capped draft stays in its original review format and a mismatched pin blocks paid continuation", async t => {
  for (const mode of ["legacy", "missing", "changed"]) await t.step(mode, async () => {
    const d = fakeDatabase();
    const report = withIntegrityReviews(qualityReport(), [market, gourmet, social]);
    const whole = JSON.stringify({ critique: "掲載条件を照合。", report });
    const pos = whole.indexOf('"agentId"') + 4;
    let posts = 0;
    await withProvider(async (_, init) => {
      assert.equal(init?.method, "POST");
      posts++;
      if (posts === 1) return providerSegment(responseId, "incomplete", whole.slice(0, pos), undefined, "max_output_tokens");
      const body = JSON.parse(String(init?.body));
      assert.match(body.input.at(-1).content, /旧形式を維持/);
      assert.equal(body.input[1].content, whole.slice(0, pos));
      return providerSegment("resp_legacy_second", "completed", whole.slice(pos));
    }, async () => {
      await d.execute(1);
      assert.ok(d.saved.synthesisContinuation.reviewIndexHash);
      if (mode === "legacy") delete d.saved.synthesisContinuation.reviewIndexHash;
      if (mode === "changed") {
        d.saved.synthesisContinuation.reviewIndexHash = "0".repeat(64);
        d.saved.reviewIndexHash = d.saved.synthesisContinuation.reviewIndexHash;
      } else delete d.saved.reviewIndexHash;
      await d.execute(2);
      const finish = d.calls.filter(c => c.name === "restaurant_insight_finish_job").at(-1)!.args;
      if (mode === "legacy") {
        assert.equal(posts, 2);
        assert.equal(finish.p_error, null);
        assert.equal(d.saved.synthesisDraft.text, whole);
        assert.deepEqual(JSON.parse(d.saved.report_row.report).claimReviews, report.claimReviews);
      } else {
        assert.equal(posts, 1);
        assert.equal(d.costs.length, 1);
        assert.equal(finish.p_retryable, false);
        assert.equal(d.saved.report_row, undefined);
      }
    });
  });
});

Deno.test("saved GNAVI citations require same-store linked page receipts once, with no AI calls on recheck", async t => {
  const root = "https://r.gnavi.co.jp/abcd00001234/";
  const urls = [root + "equipment/koshitsu/", root + "menu3/"];
  const input = { ...qualityInput, selectedSites: [...qualityInput.selectedSites, { id: "gurunavi", name: "ぐるなび", url: "" }] };
  const report = withIntegrityReviews(qualityReport(), [market, gourmet, social]);
  report.researchCoverage.push({ ...report.researchCoverage[0], targetId: "gurunavi", site: "ぐるなび", sources: [root] });
  Object.assign(report.claimReviews[1], { decision: "supported", reason: "個室利用と料理の案内を照合した。", sources: urls });
  report.keyFindings[0].sources = urls;
  report.detailSections[0].sources = urls;
  const text = JSON.stringify({ critique: "予約条件と個室利用の記載を確認。", report });
  const links = '<a href="' + urls[0] + '">個室</a><a href="' + urls[1] + '">メニュー</a>';
  const body = "個室は四名様から八名様までご利用いただけます。季節のコース料理を希望される場合は前日までにご予約ください。".repeat(5);

  for (const mode of ["valid", "soft 404", "detail unavailable", "root unavailable", "costId", "responseId", "missing id", "interrupted"]) await t.step(mode, async () => {
    const d = fakeDatabase([{ ...historicalCost, request_status: "succeeded", model: synthesisModel,
      request_metadata: { synthesis_background: true, provider_response_id: responseId, response_status: "completed" } }], research, input);
    const costs = structuredClone(d.costs);
    const mismatch = mode === "costId" || mode === "responseId" || mode === "missing id";
    Object.assign(d.saved, {
      backgroundSynthesisPending: false, sourceIndex: [evidenceUrl],
      synthesisDraft: { version: 1, requiredReportVersion: 3, responseStatus: "completed", responseId, text,
        toolSources: [root], costId: historicalCost.id, ...(mismatch ? { [mode]: "resp_other_record" } : {}) },
      sourceRecovery: { version: 1, status: "needs_review", reason: "quality_gate_failed", unmatchedSources: urls, additionalGenerations: 0 },
    });
    if (mode === "missing id") delete d.saved.synthesisDraft.costId;
    if (mode === "interrupted") {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      d.saved.linkedSourceCheck = { version: 1, originalHash: Array.from(new Uint8Array(digest))
        .map(b => b.toString(16).padStart(2, "0")).join(""), costId: historicalCost.id, responseId, pages: [] };
    }
    const requests: string[] = [];
    await withProvider(async (target, init) => {
      const url = String(target);
      requests.push([init?.method, url, init?.redirect, init?.credentials].join(" "));
      if ((mode === "root unavailable" && url === root) || (mode === "detail unavailable" && url === urls[1])) {
        return new Response(null, { status: 503 });
      }
      const title = mode === "soft 404" && url === urls[1] ? "ページが見つかりません | ぐるなび" :
        "テスト店 " + (url === root ? "店舗情報" : url === urls[0] ? "個室・設備" : "料理メニュー") + "（四谷） - 楽天ぐるなび";
      return html('<html><head><link rel="canonical" href="' + url + '"><title>' + title + '</title></head><body>' +
        '<h1>テスト店</h1><main>' + (url === root ? links : "") + '<p>' + body + '</p></main></body></html>');
    }, async () => {
      const expected = mismatch || mode === "interrupted" ? [] : mode === "root unavailable" ? [root] : [root, ...urls];
      for (const attempt of [2, 3]) {
        await d.execute(attempt);
        assert.deepEqual(requests.toSorted(), expected.map(url => "GET " + url + " error omit").toSorted());
        assert.deepEqual(d.costs, costs);
        assert.equal(d.saved.synthesisDraft.text, text);
        const finish = d.calls.filter(c => c.name === "restaurant_insight_finish_job").at(-1)!.args;
        if (mode !== "valid") {
          assert.ok(finish.p_error);
          assert.equal(finish.p_retryable, false);
          assert.equal(d.saved.sourceRecovery.status, "needs_review");
          assert.equal(d.saved.report_row, undefined);
          continue;
        }
        assert.equal(finish.p_error, null);
        const result = JSON.parse(finish.p_output.report_row.report);
        for (const key of Object.keys(report)) assert.deepEqual(result[key], report[key], key);
        const checks = result.qualityGate.publicPageChecks;
        assert.equal(checks.additionalGenerations, 0);
        for (const url of urls) {
          const pages = checks.pages.filter((p: any) => p.url === url);
          assert.equal(pages.length, 1);
          assert.ok(Number.isFinite(Date.parse(pages[0].retrievedAt)));
          assert.ok(!("text" in pages[0]));
        }
      }
    });
  });
});

Deno.test("fresh web aliases are checked on the first completion and never trusted as retrieval metadata", async () => {
  const root = "https://r.gnavi.co.jp/abcd00001234/", url = root + "menu3/";
  const input = { ...qualityInput, selectedSites: [...qualityInput.selectedSites, { id: "gurunavi", name: "ぐるなび", url: "" }] };
  const report = withIntegrityReviews(qualityReport(), [market, gourmet, social]);
  report.researchCoverage.push({ ...report.researchCoverage[0], targetId: "gurunavi", site: "ぐるなび", sources: ["W1"] });
  report.claimReviews[1].sources = ["W1"];
  report.keyFindings[0].sources = ["W1"];
  report.detailSections[0].sources = ["W1"];
  report.webSources = { W1: url };
  const raw = JSON.stringify({ critique: "掲載内容の照合", report });
  for (const source of [root, url, undefined]) {
    const d = fakeDatabase([], research, input);
    const requests: string[] = [];
    await withProvider(async (target, init) => {
      requests.push(init?.method === "POST" ? "POST" : String(target));
      if (init?.method === "POST") return providerSegment(responseId, "completed", raw, source);
      return html('<html><head><title>テスト店</title><link rel="canonical" href="' + target + '"></head>' +
        '<body><h1>テスト店</h1><a href="menu3/">料理の詳細</a>' + "会食のコースは四名から承ります。".repeat(10) + '</body></html>');
    }, async () => {
      await d.execute(1);
      const saved = structuredClone(d.costs);
      assert.equal(!!d.saved.report_row, !!source);
      await d.execute(2);
      assert.deepEqual(d.costs, saved);
      assert.deepEqual(requests, source === root ? ["POST", root, url] : ["POST"]);
      assert.equal(d.saved.synthesisDraft.text, raw);
      if (source) {
        const finalized = JSON.parse(d.saved.report_row.report);
        assert.deepEqual(finalized.claimReviews[1].sources, [url]);
        assert.equal(finalized.qualityGate.publicPageChecks?.pages.length ?? 0, source === root ? 1 : 0);
      } else {
        assert.deepEqual(d.saved.sourceRecovery.unmatchedSources, [url]);
        assert.equal(d.saved.report_row, undefined);
      }
    });
  }
});

Deno.test("Astra expands a URL-adjacent quote across a continuation without a separate repair call", async () => {
  const jobs = structuredClone(research);
  const quote = "一般利用者の投稿だけから全利用者の体験まで同じであるとは判断できない。";
  jobs[2].output.text = quote + " " + evidenceUrl;
  const d = fakeDatabase([], jobs);
  let posts = 0, originalPrompt = "";
  await withProvider(async (_, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(init?.method, "POST");
    assert.equal(body.model, "gpt-6.3-astra");
    assert.equal(body.reasoning.effort, "medium");
    if (++posts === 1) {
      originalPrompt = body.input;
      return providerSegment(responseId, "incomplete", '{"critique":"要確認",', undefined, "max_output_tokens");
    }
    assert.equal(body.input[0].content, originalPrompt);
    const id = new RegExp("(Q[1-9]\\d*):" + quote + " SRC1").exec(originalPrompt)?.[1];
    assert.ok(id);
    const report = withIntegrityReviews(qualityReport(), [market, gourmet, social]);
    report.claimReviews[2] = [id, "unverified", "個人差を考慮し判断を保留", ["SRC1"]];
    return providerSegment("resp_2", "completed", '"report":' + JSON.stringify(report) + '}');
  }, async () => {
    await d.execute(1);
    await d.execute(2);
    assert.equal(d.calls.filter(c => c.name === "restaurant_insight_finish_job").at(-1)!.args.p_error, null);
    const recovered = JSON.parse(d.saved.report_row.report);
    assert.deepEqual(recovered.claimReviews[2], { agentId: "social", claim: quote,
      decision: "unverified", reason: "個人差を考慮し判断を保留", sources: [evidenceUrl] });
    assert.equal(recovered.detailSections.length, 10);
    await d.execute(3);
    assert.equal(posts, 2);
    assert.equal(d.costs.length, 2);
  });
});

Deno.test("selected synthesis model survives reservation, polling, capped continuation and free replay", async t => {
  const ids = [responseId, "resp_selected_continuation"];
  const report = withIntegrityReviews(qualityReport(), [market, gourmet, social]);
  const whole = JSON.stringify({ critique: "調査範囲を照合。", report });
  const cut = whole.indexOf('"report"');
  for (const selected of [undefined, synthesisModel, "gpt-6.2-sol", historicalModel]) {
    await t.step(selected ?? "old run defaults to Astra", async () => {
      const expected = selected ?? synthesisModel;
      const input = selected === undefined ? qualityInput : { ...qualityInput, synthesisModel: selected };
      const d = fakeDatabase([], research, input);
      const requests: string[] = [], posts: Record<string, any>[] = [], reservations: unknown[] = [];
      await withProvider(async (target, init) => {
        const url = new URL(String(target));
        requests.push((init?.method ?? "GET") + " " + url.pathname);
        if (init?.method === "POST") {
          const cost = d.costs.at(-1);
          reservations.push([cost?.model, cost?.request_status, cost?.request_metadata.request_phase]);
          posts.push(JSON.parse(String(init.body)));
          return Response.json({ id: ids[posts.length - 1], status: "queued" });
        }
        const first = url.pathname.endsWith("/" + ids[0]);
        const segment = first
          ? providerSegment(ids[0], "incomplete", whole.slice(0, cut), toolSource, "max_output_tokens")
          : providerSegment(ids[1], "completed", whole.slice(cut));
        const data = await segment.json();
        if (first) data.model = expected;
        else delete data.model; // A poll without model metadata must use its reserved model.
        return Response.json(data);
      }, async () => {
        for (const [i, id] of ids.entries()) {
          await d.execute(i + 1);
          assert.equal(posts.length, i + 1);
          const payload = posts[i];
          assert.equal(payload.model, expected);
          assert.deepEqual(payload.reasoning, { effort: "medium" });
          assert.equal(payload.max_output_tokens, 64_000);
          assert.deepEqual(payload.tools, [{ type: "web_search" }]);
          assert.deepEqual(payload.include, ["web_search_call.action.sources"]);
          assert.equal(payload.background, true);
          assert.equal(payload.store, true);
          assert.deepEqual(reservations[i], [expected, "unknown", "sent"]);
          assert.equal(d.costs[i].model, expected);
          assert.equal(d.costs[i].request_metadata.provider_response_id, id);
          await d.execute(i + 1);
          assert.equal(d.costs[i].model, expected);
          assert.equal(d.costs[i].request_status, i === 0 ? "failed" : "succeeded");
          assert.equal(d.costs[i].measurement_status, "complete");
          assert.ok(d.costs[i].list_price_usd > 0);
          if (i === 0) assert.equal(d.saved.synthesisContinuation.text, whole.slice(0, cut));
        }
        const settled = structuredClone(d.costs);
        assert.equal(settled.length, 2);
        assert.equal(settled[1].request_metadata.synthesis_continuation_of, ids[0]);
        assert.equal(d.saved.synthesisDraft.text, whole);
        assert.equal(JSON.parse(d.saved.report_row.report).qualityGate.model, expected);
        await d.execute(3);
        const finish = d.calls.filter(c => c.name === "restaurant_insight_finish_job").at(-1)!.args;
        assert.equal(finish.p_error, null);
        assert.equal(JSON.parse(finish.p_output.report_row.report).qualityGate.model, expected);
        assert.deepEqual(requests, ids.flatMap(id => ["POST /v1/responses", "GET /v1/responses/" + id]));
        assert.deepEqual(d.costs, settled);
      });
    });
  }
});

Deno.test("unsupported synthesis model values cannot reserve or dispatch a generation", async t => {
  for (const value of ["gpt-6.2-astra", "gpt-6.2-sol ", "GPT-6.1-TERRA", "", null, [synthesisModel], { model: synthesisModel }]) {
    await t.step(JSON.stringify(value), async () => {
      const input = { ...qualityInput, synthesisModel: value };
      const d = fakeDatabase([], research, input);
      let fetches = 0;
      await withProvider(async () => { fetches++; throw new Error("unexpected provider call"); }, async () => {
        await d.execute(1);
        assert.equal(fetches, 0);
        assert.deepEqual(d.costs, []);
        assert.equal(d.saved.report_row, undefined);
        const finish = d.calls.find(c => c.name === "restaurant_insight_finish_job");
        assert.ok(finish?.args.p_error);
        assert.equal(finish.args.p_retryable, false);
      });
    });
  }
});

Deno.test("a continuation never buys another generation when the metered model differs from the selected model", async () => {
  const input = { ...qualityInput, synthesisModel: "gpt-6.2-sol" };
  const d = fakeDatabase([], research, input);
  let posts = 0;
  await withProvider(async (_, init) => {
    posts++;
    assert.equal(JSON.parse(String(init?.body)).model, input.synthesisModel);
    // Simulate a response record for Astra, inconsistent with the queued choice.
    return providerSegment(responseId, "incomplete", '{"critique":"途中",', undefined, "max_output_tokens");
  }, async () => {
    await d.execute(1);
    assert.equal(d.saved.synthesisContinuation.responseId, responseId);
    await d.execute(2);
    assert.equal(posts, 1);
    assert.equal(d.costs.length, 1);
    assert.equal(d.costs[0].model, synthesisModel);
    const finish = d.calls.filter(c => c.name === "restaurant_insight_finish_job").at(-1)!;
    assert.equal(finish.args.p_retryable, false);
    assert.ok(finish.args.p_error);
  });
});

Deno.test("only completed search receipts survive intermediate polls of the same paid response", async () => {
  const url = "https://search.example.org/independent";
  for (const mode of ["completed", "failed", "wrong-cost", "wrong-response"]) {
    const d = fakeDatabase();
    let calls = 0;
    await withProvider(async () => {
      calls++;
      if (calls === 1) return providerResponse("queued");
      if (calls === 2) return Response.json({ id: responseId, status: "in_progress", output: [
        { type: "web_search_call", status: mode === "failed" ? "failed" : "completed", action: { type: "open_page", url } },
      ] });
      const report = withIntegrityReviews(qualityReport(), [market, gourmet, social]);
      report.claimReviews[1].sources = [url];
      return providerSegment(responseId, "completed", JSON.stringify({ critique: "確認範囲を明示", report }));
    }, async () => {
      await d.execute(1); await d.execute(1);
      if (mode === "wrong-cost") d.saved.backgroundEvidence.costId = "other";
      if (mode === "wrong-response") d.saved.backgroundEvidence.responseId = "other";
      await d.execute(1);
      const finish = d.calls.filter(c => c.name === "restaurant_insight_finish_job").at(-1)!.args;
      assert.equal(finish.p_error === null, mode === "completed");
      assert.equal(d.saved.synthesisDraft.toolSources.includes(url), mode === "completed");
      assert.equal(d.costs.length, 1);
      assert.equal(calls, 3);
    });
  }
});

Deno.test("a missing secondary menu URL cannot force another generation on any selectable model", async t => {
  for (const model of [synthesisModel, "gpt-6.2-sol", historicalModel]) await t.step(model, async () => {
    const root = "https://r.gnavi.co.jp/abcd12345678/", menu = root + "menu1/";
    const extra = "https://g123456.gorp.jp/";
    const input = { ...qualityInput, synthesisModel: model,
      selectedSites: [...qualityInput.selectedSites, { id: "gurunavi", name: "ぐるなび", url: root }] };
    const jobs = structuredClone(research);
    jobs[1].output.toolSources = [root];
    jobs[1].output.menuInventory = ["昼", "夜"].map((name,i) => ({ name, id: "M"+(i+1), site: "ぐるなび",
      price: "6,000円", conditions: "前日まで", source: root }));
    const doc = withIntegrityReviews(qualityReport(), [market, gourmet, social]);
    doc.webSources = { W1: menu, W2: extra };
    doc.productReviews = ["M1","M2"].map(id => [id,"corrected","時間を確認。",["W2","W1"],{ source: "W1" }]);
    doc.detailSections[3].sources = ["W1","W2"];
    doc.researchCoverage.push({ ...doc.researchCoverage[0], targetId:"gurunavi", site:"ぐるなび", sources:[root,"W1","W2"] });
    const text = JSON.stringify({ critique: "現行の予約条件は要確認。", report: doc });
    const d = fakeDatabase([],jobs,input);
    const requests: string[] = [];
    await withProvider(async (url, init) => {
      requests.push(init?.method === "POST" ? "POST" : String(url));
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        assert.equal(body.model, model);
        assert.equal(body.reasoning.effort, "medium");
        return Response.json({ ...await providerSegment(responseId,"completed",text,menu).json(), model });
      }
      assert.equal(d.saved.officialStoreCheck.page,null);
      return new Response(null,{status:503});
    }, async () => {
      await d.execute(1);
      const costs = structuredClone(d.costs);
      assert.equal(costs.length,1);
      assert.equal(d.saved.synthesisDraft.text,text);
      assert.ok(d.saved.report_row);
      const first = JSON.parse(d.saved.report_row.report);
      assert.deepEqual(first.qualityGate.supplementarySources.productIds,["M1","M2"]);
      assert.equal(first.qualityGate.model,model);
      assert.equal(first.qualityGate.supplementarySources.additionalGenerations,0);
      assert.ok(!d.saved.report_row.report_sources.includes(extra));
      assert.ok(d.saved.report_row.report_sources.includes(menu));
      await d.execute(2);
      assert.deepEqual(requests,["POST",extra]);
      assert.deepEqual(d.costs,costs);
      assert.equal(d.saved.synthesisDraft.text,text);
      assert.equal(d.calls.filter(c=>c.name==="restaurant_insight_finish_job").at(-1)?.args.p_error,null);
    });
  });
});

Deno.test("saved social jobs, including empty or inaccessible archives, complete all ten sections in one synthesis without xAI", async () => {
  const started_at = "2026-12-14T03:00:00Z";
  const branch = { store_url: qualityInput.storeUrl, store_name: qualityInput.storeName,
    created_at: "2026-12-12T01:00:00Z", deleted_at: null };
  const post = "https://x.com/sample/status/234";
  const rows = [
    { ...branch, source: "gourmet_checker", id: "bot", report_sources: [post, "https://old.test/menu"],
      report: JSON.stringify({ detailSections: [{ title: "X上の言及", body: "価格についての過去の言及。" }] }) },
    { ...branch, source: "insight_studio", id: "prior", user_id: run.user_id,
      agents: [{ ...social, text: "過去の調査での反例。" + post, toolSources: [post] }] },
    { ...branch, source: "insight_studio", id: "other", user_id: "other",
      agents: [{ ...social, text: "別の利用者の非公開情報。" }] },
  ];
  for (const mode of ["populated", "empty", "readError"] as const) {
    const selectedModel = mode === "populated" ? "gpt-6.2-sol" : mode === "empty" ? "gpt-6.1-terra" : synthesisModel;
    const input = { ...qualityInput, synthesisModel: selectedModel, socialMode: "saved" };
    const sources = structuredClone(research);
    const d = fakeDatabase([], sources, input);
    let prompt = "", reads = 0;
    const methods: string[] = [];
    const db = {
      from(table: string) {
        assert.equal(table, "restaurant_insight_reports");
        reads++;
        const filters: Record<string, unknown> = {};
        const q = {
          select() { return q; },
          eq(key: string, value: string) { filters[key] = value; return q; },
          is(key: string, value: unknown) { filters[key] = value; return q; },
          lte(key: string, value: string) { filters[key] = value; return q; },
          contains(key: string, value: unknown) { filters[key] = value; return q; },
          order() { return q; },
          limit() { return response(); },
          in() { return response(); },
        };
        function response() {
          assert.equal(filters.deleted_at, null);
          assert.equal(filters.created_at, started_at);
          assert.ok(["gourmet_checker", "insight_studio"].includes(String(filters.source)));
          if (filters.source === "insight_studio") {
            assert.equal(filters.user_id, run.user_id);
            assert.deepEqual(JSON.parse(String(filters.agents)), [{ id: "social", provider: "xAI Grok", status: "done" }]);
          }
          return { data: mode === "empty" ? [] : rows, error: mode === "readError" ? "offline" : null };
        }
        return q;
      },
      async rpc(name: string, args: any) {
        if (name === "restaurant_insight_finish_job") {
          assert.equal(args.p_error, null);
          const row = sources.find(s => s.job_key === args.p_job_id)!;
          row.output = structuredClone(args.p_output);
        }
        return { data: true };
      },
    };
    const reply = withIntegrityReviews(qualityReport(), mode === "populated" ?
      [market, gourmet, { ...social, text: "価格についての過去の言及。" }] : [market, gourmet]);
    const coverage = reply.researchCoverage.find((r: any) => r.targetId === "social")!;
    coverage.status = "verified";
    if (mode === "populated") {
      coverage.sources = [post];
      reply.claimReviews[2].decision = "supported";
      reply.claimReviews[2].sources = [post];
    }
    await withProvider(async (url, init) => {
      methods.push(init?.method ?? "GET");
      assert.equal(new URL(String(url)).hostname, "api.openai.com");
      if (init?.method === "POST") {
        const payload = JSON.parse(String(init.body));
        prompt = payload.input;
        assert.equal(payload.model, selectedModel);
        assert.equal(payload.reasoning.effort, "medium");
        return providerResponse("queued", selectedModel);
      }
      const result = await providerSegment(responseId, "completed", JSON.stringify({ critique: "取得範囲を確認", report: reply })).json();
      return Response.json({ ...result, model: selectedModel });
    }, async () => {
      for (const row of sources.slice(2)) {
        const job = { id: row.job_key, job_key: row.job_key, attempts: 1, lease_token: "lease" };
        await executeJob(db, job, { ...run, input, started_at });
        const before = reads;
        assert.equal(row.output.provider, "Grok Bot（保存資料）");
        await executeJob(db, { ...job, attempts: 2, output: row.output }, { ...run, input, started_at });
        assert.equal(reads, before);
      }
      assert.deepEqual(methods, []);
      await d.execute(1);
      assert.match(prompt, /saved_social_no_xai/);
      assert.doesNotMatch(prompt, /all_three_providers_required|別の利用者|3社すべて|old.test/);
      if (mode === "populated") {
        assert.match(prompt, /過去の調査での反例/);
        assert.match(prompt, /価格についての過去の言及/);
        assert.equal(d.saved.sourceIndex.filter((u: string) => u === post).length, 1);
      } else {
        assert.match(prompt, /socialのclaimReviewsは作らず/);
        assert.match(prompt, mode === "empty" ? /利用可能な記録がありません/ : /読み込めません/);
      }
      await d.execute(2); await d.execute(3);
      assert.deepEqual(methods, ["POST", "GET"]);
      assert.equal(d.costs.length, 1);
      assert.equal(d.costs[0].operation, "fact_check_synthesis");
      const report = JSON.parse(d.saved.report_row.report);
      assert.equal(report.detailSections.length, 10);
      assert.equal(report.qualityGate.savedResearch.freshXSearch, false);
      assert.equal(report.researchCoverage.find((c: any) => c.targetId === "social").status,
        mode === "populated" ? "partial" : "unavailable");
      assert.equal(d.saved.report_row.agents[2].toolSources, undefined);
      if (mode === "populated") {
        assert.deepEqual(report.qualityGate.savedResearch.references.flatMap((r: any) => r.reportIds), ["bot", "prior"]);
        assert.equal(report.claimReviews[2].decision, "conditional");
      }
    });
  }
});
