import { strict as assert } from "node:assert";
import { weeklyDossier } from "../functions/restaurant-analysis/selected-hermes.ts";
import { qualityReport } from "./report_quality_fixture.ts";
import { executeJob, handleApi, queueMerge } from "../functions/restaurant-analysis/core.ts";

const owner = "10000000-0000-4000-8000-000000000001",
  appId = "10000000-0000-4000-8000-000000000002",
  hid = "10000000-0000-4000-8000-000000000003";
const app = {
  id: appId,
  user_id: owner,
  source: "insight_studio",
  store_name: "マルゴ 四谷",
  store_url: "https://marugo-s.com/yotsuya/",
  report: "アプリの記録",
  report_sources: ["https://marugo-s.com/yotsuya/"],
};
const issue = {
  id: hid,
  owner_id: owner,
  store_slug: "marugo-yotsuya" as const,
  store_name: "マルゴ四谷 / MARUGO YOTSUYA",
  report_date: "2020-01-02",
  revision: 7,
};
function database(rows: any[] = [app], issues: any[] = [issue], costs: any[] = []) {
  const calls: any[] = [];
  const db = {
    from(table: string) {
      const filters: ((r: any) => boolean)[] = [];
      const q = {
        select(fields: string) {
          calls.push({ table, fields });
          return q;
        },
        in(k: string, ids: any[]) {
          filters.push((r) => ids.includes(r[k]));
          return q;
        },
        eq(k: string, v: any) {
          filters.push((r) => r[k] === v);
          return q;
        },
        is() {
          return q;
        },
        order() {
          return q;
        },
        limit() {
          return q;
        },
        update(row: any) {
          calls.push({ table, update: structuredClone(row) });
          return q;
        },
        insert(row: any) {
          calls.push({ table, insert: structuredClone(row) });
          return { error: null };
        },
        then(fn: any) {
          const data = table === "restaurant_insight_reports"
            ? rows
            : table === "restaurant_insight_hermes_reports"
            ? issues
            : table === "restaurant_insight_cost_events" ? costs : [];
          return Promise.resolve({ data: data.filter((r) => filters.every((f) => f(r))), error: null }).then(
            fn,
          );
        },
      };
      return q;
    },
    async rpc(name: string, args: any) {
      calls.push({ name, args });
      if (name === "restaurant_insight_selected_hermes_source") {
        return {
          data: issues.find((r) => r.id === args.p_report_id) ?? null,
          error: null,
        };
      }
      return { data: "run", error: null };
    },
  };
  return { db, calls };
}
Deno.test("explicit ordinary + own exact weekly ID queues metadata, never HTML", async () => {
  Deno.env.set("OPENAI_API_KEY", "fixture");
  try {
    const { db, calls } = database();
    const scoped = database([], [issue]);
    await (queueMerge as any)(db, owner, { reportIds: [appId], hermesReportIds: [hid] }, scoped.db);
    const queue = calls.find((x) => x.name === "restaurant_insight_queue_selected_hermes_v1");
    assert.ok(queue, "selected originals require their own queue RPC");
    const payload = queue.args.p_input;
    assert.equal(payload.mergeContract, "merge_selected_hermes_v1");
    assert.deepEqual(payload.reportIds, [appId]);
    assert.deepEqual(payload.hermesReportIds, [hid]);
    assert.equal(scoped.calls.length, 1);
    assert.ok(!/report_html|\*/.test(scoped.calls[0].fields));
    assert.ok(!JSON.stringify(payload).includes("report_html"));
  } finally {
    Deno.env.delete("OPENAI_API_KEY");
  }
});
const verifiedSource = "https://tabelog.com/tokyo/A1309/A130902/13245349/";
const html = `<html><head><style>PRIVATE_STYLE</style></head><body><h1>日次ではなく週次</h1>
<section><p>人数条件を確認<a href="#s1">[1]</a></p><script>PRIVATE_SCRIPT</script><img alt="PRIVATE_ALT" src="data:image/png;base64,PERSONAL"><p>/Users/example/PRIVATE_PATH</p><div>Authorization: Bearer PRIVATE_TOKEN</div></section>
<section><p>${
  "観測".repeat(10000)
}</p></section><section><h2>最終章の観測</h2><li id="s1"><a href="${verifiedSource}">食べログ 根拠</a></li><a href="https://example.com/private?token=PRIVATE_QUERY">非公開リンク</a></section></body></html>`;
async function worker(issues: any[], rows = [app], ids = [appId], hs = [hid], destination = {}, resume?: "poll" | "saved", inject: boolean | "inventory" | ((report: any) => void) = false) {
  const report = JSON.parse(JSON.stringify(qualityReport()).replaceAll("https://example.test/listing", rows[0]?.report_sources[0] ?? verifiedSource));
  if (typeof inject === "function") inject(report);
  else if (inject === "inventory") report.productInventory = [{ source: "https://example.test/invented" }];
  else if (inject) report.detailSections[0].body += " https://example.test/generated";
  const prior = { id: "cost_old", user_id: owner, run_id: "fixture-run", job_id: "fixture-job", operation: "report_merge",
    attempt_number: 1, provider: "OpenAI", model: "gpt-6.2-astra", request_status: resume === "saved" ? "succeeded" : "unknown",
    "request_metadata->>synthesis_background": "true", request_metadata: { synthesis_background: true, provider_response_id: "resp_fixture",
      response_status: resume === "saved" ? "completed" : "in_progress" } };
  const { db, calls } = database(rows, issues, resume ? [prior] : []);
  const posts: any[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (resume) {
      calls.push({ method: init?.method });
      assert.equal(init?.method, "GET");
      assert.equal(new URL(url.toString()).pathname, "/v1/responses/resp_fixture");
    } else {
      assert.equal(String(url), "https://api.openai.com/v1/responses");
      posts.push(JSON.parse(String(init?.body)));
    }
    return Response.json({
      id: "resp_fixture",
      status: "completed",
      ...(resume ? {} : { model: "gpt-6.3-astra" }),
      usage: { input_tokens: 100, output_tokens: 200 },
      output: [{
        type: "message",
        content: [{
          type: "output_text",
          text: JSON.stringify({ critique: "架空の突合せ", report }),
        }],
      }],
    });
  };
  Deno.env.set("OPENAI_API_KEY", "fixture");
  try {
    await executeJob(db, {
      id: "fixture-job",
      job_key: hs.length ? "merge_selected_hermes_v1" : "merge_reports",
      output: resume === "saved" ? { synthesisDraft: { version: 1, responseStatus: "completed", costId: prior.id,
        responseId: "resp_fixture", text: JSON.stringify({ critique: "架空の突合せ", report }), toolSources: [] } } : {},
      attempts: 1,
      lease_token: "fixture-lease",
    }, {
      id: "fixture-run",
      user_id: owner,
      input: {
        mode: "merge",
        ...(hs.length ? { mergeContract: "merge_selected_hermes_v1", hermesReportIds: hs } : {}),
        storeName: app.store_name,
        storeUrl: app.store_url,
        selectedSites: [{ id: "official", name: "公式サイト", url: app.store_url }],
        reportIds: ids,
        ...destination,
      },
    });
  } finally {
    globalThis.fetch = orig;
    Deno.env.delete("OPENAI_API_KEY");
  }
  return { calls, posts, finish: calls.find((x) => x.name === "restaurant_insight_finish_job")?.args };
}
function assertMergeModel(posts: any[], finish: any, calls: any[]) {
  assert.equal(posts[0].model, "gpt-6.3-astra");
  assert.deepEqual(posts[0].reasoning, { effort: "medium" });
  assert.equal(posts[0].max_output_tokens, 64_000);
  assert.deepEqual(posts[0].prompt_cache_options, { mode: "explicit" });
  assert.equal(posts[0].background_options, undefined);
  assert.equal(posts[0].background, true);
  assert.equal(posts[0].store, true);
  assert.deepEqual(posts[0].tools, [{ type: "web_search" }]);
  const reservations = calls.filter(c => c.table === "restaurant_insight_cost_events" && c.insert);
  assert.equal(reservations.length, 1);
  assert.equal(reservations[0].insert.model, "gpt-6.3-astra");
  const settled = calls.find(c => c.update?.request_status === "succeeded").update;
  assert.equal(settled.model, "gpt-6.3-astra");
  assert.equal(settled.measurement_status, "complete");
  assert.deepEqual(settled.rates, { input_usd_per_million: 8, cached_input_usd_per_million: 0.4,
    cache_write_usd_per_million: 10, output_usd_per_million: 40, web_search_usd_per_call: 0.01 });
  assert.ok(Math.abs(settled.list_price_usd - 0.0088) < 1e-10);
  const report = JSON.parse(finish.p_output.report_row.report);
  assert.equal(report.merge.model, "gpt-6.3-astra");
  assert.equal(report.qualityGate.model, "gpt-6.3-astra");
}
Deno.test("resuming a 6.2 merge never relabels its report or buys another response", async () => {
  for (const mode of ["poll", "saved"] as const) {
    const { finish, calls } = await worker([{ ...issue, report_html: html }], [app], [appId], [hid], {}, mode);
    assert.equal(finish?.p_error, null);
    assert.equal(calls.some(c => c.insert), false);
    assert.deepEqual(calls.filter(c => c.method).map(c => c.method), mode === "poll" ? ["GET"] : []);
    const row = finish.p_output.report_row;
    const report = JSON.parse(row.report);
    assert.equal(report.merge.model, "gpt-6.2-astra");
    assert.equal(report.qualityGate.model, "gpt-6.2-astra");
    assert.ok(row.agents[0].text.startsWith("gpt-6.2-astra "));
  }
});
Deno.test("a merge cannot turn a generated link into its own evidence", async () => {
  const { finish, posts } = await worker([{ ...issue, report_html: html }], [app], [appId], [hid], {}, undefined, true);
  assert.equal(posts.length, 1);
  assert.equal(finish?.p_retryable, false);
  assert.match(finish?.p_error, /出典/);
  assert.equal(finish?.p_output.report_row, undefined);
});

Deno.test("merge checks generated product URLs even though synthesis owns the inventory", async () => {
  const { finish } = await worker([{ ...issue, report_html: html }], [app], [appId], [hid], {}, undefined, "inventory");
  assert.match(finish?.p_error ?? "", /出典/);
  assert.equal(finish?.p_output.report_row, undefined);
});
Deno.test("merge preserves unverified and pre-correction records without treating them as citations", async () => {
  const originalProductInventory = [
    { id: "M1", source: "https://example.test/unverified" },
    { id: "M2", source: "https://example.test/before-correction" },
  ];
  const productInventory = [
    { ...originalProductInventory[0], reviewStatus: "unverified" },
    { id: "M2", source: app.store_url, reviewStatus: "corrected" },
  ];
  const saved = { ...app, report: JSON.stringify({ productInventory, originalProductInventory }) };
  const merge = (inject?: (report: any) => void) =>
    worker([{ ...issue, report_html: html }], [saved], [appId], [hid], {}, "saved", inject);
  for (const inject of [undefined, (report: any) => { report.productInventory = [{ id: "fake", source: app.store_url }]; }]) {
    const { finish } = await merge(inject);
    assert.equal(finish?.p_error, null);
    const row = finish.p_output.report_row, report = JSON.parse(row.report);
    assert.deepEqual(report.productInventory, productInventory);
    assert.deepEqual(report.originalProductInventory, originalProductInventory);
    assert.deepEqual(row.report_sources, [app.store_url, verifiedSource]);
  }
  for (const field of ["productInventory", "originalProductInventory"]) {
    const { finish } = await merge(report => { report[field] = originalProductInventory; });
    assert.match(finish?.p_error ?? "", /出典/);
    assert.equal(finish?.p_output.report_row, undefined);
  }
});
Deno.test("merge validates whole structured sources and source values rather than extracting prose URLs", async () => {
  const url = "https://example.test/listing";
  const saved = { ...app, report_sources: [url] };
  for (const malformed of [`${url} extra`, `参照 ${url}`, `${url}\``]) {
    for (const inject of [
      (r: any) => { r.keyFindings[0].sources = [url, malformed]; },
      (r: any) => { r.productInventory = [{ source: malformed }]; },
      (r: any) => { r.detailSections.push({ id: "reconciliation", title: "突合", body: "確認", sources: [malformed] }); },
    ]) {
      const { finish } = await worker([{ ...issue, report_html: html }], [saved], [appId], [hid], {}, "saved", inject);
      assert.match(finish?.p_error ?? "", /出典/, malformed);
      assert.equal(finish?.p_output.report_row, undefined);
    }
  }
});
Deno.test("ordinary saved-report merge uses Astra 6.3 and records its price snapshot", async () => {
  const second = { ...app, id: "10000000-0000-4000-8000-000000000007" };
  const { posts, finish, calls } = await worker([], [app, second], [appId, second.id], []);
  assert.equal(finish?.p_error, null);
  assert.equal(posts.length, 1);
  assertMergeModel(posts, finish, calls);
  assert.deepEqual(finish.p_output.report_row.source_report_ids, [appId, second.id]);
  assert.equal(calls.some(c => c.name === "restaurant_insight_selected_hermes_source"), false);
});
Deno.test("merge worker uses the exact inert weekly document in the normal bounded provider request and saved lineage", async () => {
  const { posts, finish, calls } = await worker([{ ...issue, report_html: html }]);
  assert.equal(finish?.p_error, null);
  assert.equal(posts.length, 1);
  assertMergeModel(posts, finish, calls);
  const prompt = posts[0].input;
  for (
    const s of [
      "人数条件を確認",
      "最終章の観測",
      verifiedSource,
      "2020-01-02",
      "第7版",
      "marugo-yotsuya",
      app.report,
      appId,
      hid,
      "統合する元レポート数: 2",
    ]
  ) assert.ok(prompt.includes(s), s);
  assert.doesNotMatch(prompt, /PRIVATE_|PERSONAL|data:image|<script|<img|<html/);
  assert.ok(prompt.split("【元レポート2】\n")[1].length <= 16000);
  assert.equal(calls.filter((x) => x.name === "restaurant_insight_selected_hermes_source").length, 1);
  const row = finish.p_output.report_row;
  assert.deepEqual(row.source_report_ids, [appId, hid]);
  assert.ok(row.report_sources.includes(verifiedSource));
  const meta = JSON.parse(row.report).merge;
  assert.deepEqual(meta.hermesReportIds, [hid]);
  assert.deepEqual(meta.hermesSources, [{
    reportId: hid,
    storeSlug: "marugo-yotsuya",
    storeName: issue.store_name,
    reportDate: issue.report_date,
    revision: 7,
    sources: [verifiedSource],
  }]);
  const section = JSON.parse(row.report).detailSections.find((s: any) => s.id === "reconciliation");
  assert.ok(section.body.includes(`${issue.store_name}｜2020-01-02号 第7版`));
  assert.ok(section.sources.includes(verifiedSource));
});
Deno.test("worker refuses absent or no-longer-owned input before any provider call", async () => {
  for (const bad of [[], [{ ...issue, owner_id: appId, report_html: html }]]) {
    const { posts, finish } = await worker(bad);
    assert.ok(finish.p_error);
    assert.deepEqual(posts, []);
  }
});
Deno.test("independent review: conflicting same-name path needs consent at queue and worker", async () => {
  const wrong = { ...app, store_url: "https://marugo-s.com/another-branch/" };
  const { db, calls } = database([wrong]);
  Deno.env.set("OPENAI_API_KEY", "fixture");
  try {
    const input = { reportIds: [appId], hermesReportIds: [hid] };
    await assert.rejects(queueMerge(db, owner, input, database().db), /異なる店舗/);
    await queueMerge(db, owner, { ...input, confirmMixedStores: true }, database().db);
    assert.equal(calls.find(x => x.args?.p_input).args.p_input.storeUrl, wrong.store_url);
  } finally { Deno.env.delete("OPENAI_API_KEY"); }
  const loaded = [{ ...issue, report_html: html }];
  const w = await worker(loaded, [wrong], [appId], [hid], { storeUrl: wrong.store_url, confirmMixedStores: false });
  assert.ok(w.finish.p_error); assert.deepEqual(w.posts, []);
  const confirmed = await worker(loaded, [wrong], [appId], [hid], { storeUrl: wrong.store_url, confirmMixedStores: true });
  assert.equal(confirmed.finish.p_error, null); assert.equal(confirmed.posts.length, 1);
  assert.equal(confirmed.finish.p_output.report_row.store_url, wrong.store_url);
});
Deno.test("independent review: canonical weekly evidence excludes private URLs in text, href, prompt and saved row", async () => {
  const { isCanonicalReport } = await import('../functions/restaurant-hermes-ingest/html.ts');
  const emailUrl = 'https://tabelog.com/profile/review-fixture%40example.invalid';
  const chapters = 'summary booking menus words copy sale identity baseline cross tabelog reviewsFull maps x insta platform master actions limits sources changes'.split(' ');
  const doc = `<!doctype html><html><head><title>${issue.store_name}｜週次</title></head><body><header><h1>${issue.store_name}</h1><p>${issue.report_date}</p></header><nav>${chapters.map(c=>`<a href="#${c}">${c}</a>`).join('')}</nav>${chapters.map(c=>`<section id="${c}">${c==='sources'?`<ul><li id="s1"><a href="${app.store_url}">公式</a><a href="${emailUrl}">参考</a></li></ul>`:`<p>試験所見<a href="#s1">1</a></p>`}</section>`).join('')}</body></html>`;
  assert.equal(await isCanonicalReport(doc, issue.store_slug, issue.report_date), true);
  const search = 'https://www.google.com/maps/search/090-0000-0000';
  const annotated = doc.replace(emailUrl, search);
  assert.equal(await isCanonicalReport(annotated, issue.store_slug, issue.report_date), true);
  const row = { ...issue, report_html: annotated }, dossier = weeklyDossier(row);
  assert.doesNotMatch(weeklyDossier({ ...issue, report_html: `<p>出典 ${emailUrl}</p>` }).text, /review-fixture/);
  const w = await worker([row]); assert.equal(w.finish.p_error, null); assert.equal(w.posts.length, 1);
  for (const v of [dossier, w.posts[0].input, w.finish.p_output.report_row]) {
    assert.doesNotMatch(JSON.stringify(v), /review-fixture|090-0000-0000|\/maps\/search/i);
    assert.ok(JSON.stringify(v).includes(app.store_url));
  }
});
Deno.test("independent review: previously included weekly UUID cannot be sent again", async () => {
  const prior = { ...app, source: 'merged', source_report_ids: [crypto.randomUUID(), hid] };
  Deno.env.set("OPENAI_API_KEY", "fixture");
  try { await assert.rejects(queueMerge(database([prior]).db, owner, {reportIds:[appId], hermesReportIds:[hid]}, database().db)); }
  finally { Deno.env.delete("OPENAI_API_KEY"); }
  const w = await worker([{...issue, report_html:html}], [prior]); assert.ok(w.finish.p_error); assert.deepEqual(w.posts, []);
});
Deno.test("source ledger retains safe paragraph citations and late source IDs without leaking internal links", () => {
  const links = Array.from(
    { length: 95 },
    (_, i) => `https://tabelog.com/tokyo/A1309/A130902/13245349/dtlrvwlst/B${100000000 + i}/`,
  );
  const { text, sources } = weeklyDossier({
    ...issue,
    report_html: `<p>条件の根拠 <a href="${verifiedSource}">食べログ</a></p><section><ul>${
      links.map((u, i) => `<li id="s${i + 1}"><a href="${u}">根拠</a></li>`).join("")
    }</ul></section><a href="https://staff.intranet/secret-area">社内</a><p>リンク: file:///Users/example/private.md</p>`,
  });
  assert.ok(text.includes("条件の根拠"));
  assert.ok(text.includes("[s1]"));
  assert.deepEqual(sources, [verifiedSource, ...links]);
  assert.doesNotMatch(text, /staff.intranet|private.md/);
  assert.ok(text.length <= 16000);
});
Deno.test("Hermes selections cannot relabel an unknown slug by a coincidentally matching name or submitted URL", async () => {
  Deno.env.set("OPENAI_API_KEY", "fixture");
  try {
    const ids = [hid, "10000000-0000-4000-8000-000000000007"];
    const { db } = database();
    const scoped = database(
      [],
      ids.map((id, i) => ({
        ...issue,
        id,
        store_slug: "unverified-fixture",
        store_name: "マルゴ 四谷",
        report_date: `2020-01-0${i + 1}`,
      })),
    );
    await assert.rejects(
      queueMerge(db, owner, {
        reportIds: [],
        hermesReportIds: ids,
        storeUrl: "https://marugo-s.com/yotsuya/",
      }, scoped.db),
    );
  } finally {
    Deno.env.delete("OPENAI_API_KEY");
  }
});
Deno.test("queue and worker do not count two revisions of the same branch and issue as independent inputs", async () => {
  const second = { ...issue, id: "10000000-0000-4000-8000-000000000007", revision: 8 };
  const ids = [hid, second.id];
  const rows = [issue, second];
  Deno.env.set("OPENAI_API_KEY", "fixture");
  try {
    await assert.rejects(
      queueMerge(database().db, owner, { reportIds: [], hermesReportIds: ids }, database([], rows).db),
    );
  } finally {
    Deno.env.delete("OPENAI_API_KEY");
  }
  const w = await worker(rows.map((r) => ({ ...r, report_html: html })), [], [], ids);
  assert.deepEqual(w.posts, []);
  assert.ok(w.finish.p_error);
});
Deno.test("unsafe textual credential and path variants are not provider evidence", () => {
  const fragments = [
    "reports/weekly-gourmet/marugo-s/2026-11-30/private.md",
    "~/.hermes/profiles/fixture/private",
    "OPENAI_API_KEY = fixture-value",
    "Cookie: session=fixture-value",
    "postgresql://fixture:fixture@db.invalid/private",
    "sk-fixture-secret-value",
    "sb_publishable_fixtureSecretValue",
    "構成：.env.local",
    "SUPABASE_SERVICE_ROLE_KEY: fixtureValue",
    "秘密鍵：fixtureValue",
    "https://tabelog.com/secret-fixture.png",
  ];
  const { text, sources } = weeklyDossier({
    ...issue,
    report_html: "<p>送るべき店舗所見</p>" + fragments.map((x) => `<p>${x}</p>`).join(""),
  });
  for (const bad of fragments) assert.ok(!text.includes(bad), bad);
  assert.deepEqual(sources, []);
  assert.ok(text.includes("送るべき店舗所見"));
});
Deno.test("authenticated API reads only selected metadata with the caller token, then queues separately as service", async () => {
  const env = {
    SUPABASE_URL: "https://fixture.invalid",
    SUPABASE_ANON_KEY: "fixture-anon",
    SUPABASE_SERVICE_ROLE_KEY: "fixture-service",
    SUPABASE_PUBLISHABLE_KEYS: "{}",
    OPENAI_API_KEY: "fixture",
  };
  const old = globalThis.fetch, saved = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  const events: string[] = [];
  try {
    for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
    globalThis.fetch = (to, init) => {
      const url = new URL(String(to));
      assert.equal(url.origin, env.SUPABASE_URL);
      const route = url.pathname.split("/").at(-1)!;
      events.push(route);
      const h = new Headers(init?.headers);
      let response: unknown;
      if (route === "user") response = { id: owner };
      else if (route === "restaurant_insight_hermes_reports") {
        assert.equal(h.get("apikey"), env.SUPABASE_ANON_KEY);
        assert.equal(h.get("authorization"), "Bearer fixture-user");
        assert.equal(url.searchParams.get("id"), `in.(${hid})`);
        assert.equal(url.searchParams.get("owner_id"), `eq.${owner}`);
        assert.equal(
          url.searchParams.get("select"),
          "id,owner_id,store_slug,store_name,report_date,revision",
        );
        response = [issue];
      } else {
        assert.equal(h.get("apikey"), env.SUPABASE_SERVICE_ROLE_KEY);
        if (route === "restaurant_insight_reports") response = [app];
        else if (route === "restaurant_insight_reference_files") response = [];
        else if (route === "restaurant_insight_queue_selected_hermes_v1") {
          const args = JSON.parse(String(init?.body));
          assert.equal(args.p_user_id, owner);
          assert.deepEqual(args.p_input.reportIds, [appId]);
          assert.deepEqual(args.p_input.hermesReportIds, [hid]);
          response = "fixture-run";
        } else {
          assert.equal(route, "restaurant_insight_dispatch_jobs");
          response = 1;
        }
      }
      return Promise.resolve(Response.json(response));
    };
    const req = (auth: boolean, extra: Record<string, unknown> = {}) =>
      new Request("https://edge.invalid", {
        method: "POST",
        headers: auth ? { Authorization: "Bearer fixture-user" } : {},
        body: JSON.stringify({
          action: "merge_selected_hermes_v1",
          reportIds: [appId],
          hermesReportIds: [hid],
          ...extra,
        }),
      });
    assert.equal((await handleApi(req(false))).status, 401);
    assert.deepEqual(events, []);
    for (const extra of [{userId: appId}, {report_html:"FORGED"}, {confirmMixedStores:"true"}, {action:"analyze"}]) {
      assert.equal((await handleApi(req(true, extra))).status, 400);
      assert.deepEqual(events.splice(0), ["user"], "invalid selected envelopes stop immediately after authentication");
    }
    const r = await handleApi(req(true));
    assert.equal(r.status, 202);
    assert.deepEqual(await r.json(), { runId: "fixture-run", status: "running" });
    assert.deepEqual(events, [
      "user",
      "restaurant_insight_reports",
      "restaurant_insight_hermes_reports",
      "restaurant_insight_reference_files",
      "restaurant_insight_queue_selected_hermes_v1",
      "restaurant_insight_dispatch_jobs",
    ]);
  } finally {
    globalThis.fetch = old;
    for (const [k, v] of saved) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});
Deno.test("combined limits, identity checks and explicit mixed-branch consent; legacy jobs never read Hermes", async () => {
  Deno.env.set("OPENAI_API_KEY", "fixture");
  try {
    const second = { ...issue, id: crypto.randomUUID(), report_date: "2020-01-03" };
    const branch = { ...second, store_slug: "marugo-s", store_name: "マルゴエス / MARUGO S" };
    const q = (ids: any, hs: any, issues: any[], rows: any[] = [app], confirm = false) =>
      queueMerge(database(rows).db, owner, {
        reportIds: ids,
        hermesReportIds: hs,
        confirmMixedStores: confirm,
      }, database([], issues).db);
    for (
      const bad of [
        null,
        "string",
        [null],
        ["--------------------------0000000000"],
        [hid + " "],
        [hid, hid],
        [appId],
        Array.from({ length: 8 }, () => crypto.randomUUID()),
      ]
    ) await assert.rejects(q([appId], bad, [issue]));
    for (const rows of [[], [{ ...app, deleted_at: "2020-01-01" }], [{ ...app, user_id: hid }]]) {
      await assert.rejects(q([appId], [hid], [issue], rows));
    }
    await assert.rejects(q([appId], [hid], [{ ...issue, owner_id: appId }]));
    await assert.rejects(q([appId], [branch.id], [branch]));
    await q([appId], [branch.id], [branch], [app], true);
    for (const source of ["gourmet_checker", "merged"]) {
      await q([appId], [hid], [issue], [{
        ...app,
        source,
        ...(source === "merged" ? { source_report_ids: [crypto.randomUUID(), crypto.randomUUID()] } : {}),
        user_id: source === "gourmet_checker" ? hid : owner,
      }]);
    }
    await q([], [hid, second.id], [issue, second]);
    await assert.rejects(q([], [hid], [issue]));
    const scoped = database();
    const legacy = database([app, { ...app, id: second.id }]);
    await queueMerge(legacy.db, owner, { reportIds: [appId, second.id] }, scoped.db);
    assert.deepEqual(scoped.calls, []);
    assert.ok(
      !("hermesReportIds" in
        legacy.calls.find((c) => c.name === "restaurant_insight_queue_merge_run").args.p_input),
    );
  } finally {
    Deno.env.delete("OPENAI_API_KEY");
  }
});
Deno.test("only public citation paths survive even on an otherwise trusted source host", () => {
  const links = [
    "https://tabelog.com/.env.local",
    "https://x.com/reports/weekly-gourmet/account",
    "https://marugo-s.com/s/sb_publishable_fixtureValue",
    "https://tabelog.com/profile/a%40example.invalid",
    "https://tabelog.com/profile/a@example.invalid",
    "https://tabelog.com/profile/a%2540example.invalid",
    "https://tabelog.com/branch%20office",
    "https://tabelog.com/fixture%7F",
    "https://tabelog.com/report/" + owner,
    "https://tabelog.com/p?session_id=private",
    "mailto:review-fixture@example.invalid",
  ];
  const d = weeklyDossier({
    ...issue,
    report_html: "<p>来店条件の確認</p>" + links.map((l) => `<p><a href="${l}">${l}</a></p>`).join(""),
  });
  assert.deepEqual(d.sources, []);
  for (const l of links) assert.ok(!d.text.includes(l));
});

Deno.test("merging removes JSON layout only and preserves spaces and line breaks within the evidence", async () => {
  const original = { keyMessage: '予約は  平日のみ。\n  17時〜。', limitations: ['単位は「件」。  \\n は文字列。'] };
  const saved = { ...app, report: JSON.stringify(original) };
  const second = { ...app, id: "10000000-0000-4000-8000-000000000007" };
  const { posts, finish } = await worker([], [saved, second], [appId, second.id], []);
  assert.equal(finish?.p_error, null);
  const dossier = posts[0].input.split("【元レポート1】\n")[1].split("\n\n【元レポート2】")[0];
  assert.deepEqual(JSON.parse(dossier).report, original);
  assert.ok(dossier.length < JSON.stringify(JSON.parse(dossier), null, 2).length);
  assert.equal(posts[0].text.format.type, "json_schema");
  assert.equal(posts[0].text.format.name, "restaurant_merge_v1");
  assert.equal(posts[0].text.format.strict, true);
});

Deno.test("needs_review merge draft rechecks locally against report_merge ledger without network calls", async () => {
  const second = { ...app, id: "10000000-0000-4000-8000-000000000008" };
  const report = JSON.parse(JSON.stringify(qualityReport()).replaceAll("https://example.test/listing", app.report_sources[0]));
  const text = JSON.stringify({ critique: "保存原稿の再確認", report });
  const prior = {
    id: "cost_merge_1", user_id: owner, run_id: "fixture-run", job_id: "fixture-job", operation: "report_merge",
    attempt_number: 1, provider: "OpenAI", model: "gpt-6.3-astra", request_status: "succeeded",
    "request_metadata->>response_status": "completed",
    request_metadata: { synthesis_background: true, provider_response_id: "resp_merge_1", response_status: "completed" },
  };
  const { db, calls } = database([app, second], [], [prior]);
  const orig = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("Network forbidden on saved merge recheck"); };
  try {
    await executeJob(db, {
      id: "fixture-job", job_key: "merge_reports", attempts: 2, lease_token: "fixture-lease",
      output: {
        sourceRecovery: { version: 1, status: "needs_review", reason: "draft_parse_failed" },
        synthesisDraft: { version: 1, responseStatus: "completed", costId: prior.id, responseId: "resp_merge_1", text, toolSources: [] },
      },
    }, {
      id: "fixture-run", user_id: owner,
      input: {
        mode: "merge", storeName: app.store_name, storeUrl: app.store_url,
        selectedSites: [{ id: "official", name: "公式サイト", url: app.store_url }],
        reportIds: [appId, second.id],
      },
    });
    const finish = calls.find((x) => x.name === "restaurant_insight_finish_job")?.args;
    assert.equal(finish?.p_error, null);
    assert.equal(calls.some((c) => c.insert), false);
  } finally {
    globalThis.fetch = orig;
  }
});
