import { strict as assert } from "node:assert";
import { matchesSavedStore, savedSocialNote } from "../functions/restaurant-analysis/saved-social.ts";

const input = { storeName: "マルゴ四谷", storeUrl: "https://marugo-s.com/yotsuya/" };
const now = "2026-12-14T03:00:00Z";
const owner = "owner";
const post = "https://x.com/voice/status/123";
const alias = "https://twitter.com/voice/status/123?s=20";
const first = {
  id: "recent", store_name: "マルゴ 四谷", store_url: "https://www.marugo-s.com/yotsuya",
  source: "gourmet_checker", user_id: "shared", deleted_at: null, created_at: "2026-12-13T15:01:00Z",
  report: JSON.stringify({ keyMessage: "保存数が増加。", detailSections: [
    { title: "コース", body: "料理。".repeat(9000) },
    { title: "前回からの変化", body: "21人増加。" },
    { title: "X上の言及", body: "直近7日間の投稿は0件。公式からの発信は未確認。" },
    { title: "取得不可・要確認", body: "席数の再確認が必要。" },
  ] }),
  report_sources: [input.storeUrl, post],
};
const recent = (rows: unknown[]) => savedSocialNote("social_recent", input, rows, now, owner);
const history = (rows: unknown[]) => savedSocialNote("social_history", input, rows, now, owner);

Deno.test("saved notes require independent normalized name and branch URL agreement", () => {
  assert.ok(matchesSavedStore(input, first));
  assert.ok(matchesSavedStore(input, { ...first, store_name: "MARUGO YOTSUYA", store_url: input.storeUrl + "?utm_source=x" }));
  assert.ok(matchesSavedStore({ storeName: "Bistro CAVACAVA", storeUrl: "https://bistro-cavacava.com" },
    { store_name: "ビストロ サヴァサヴァ", store_url: "https://www.bistro-cavacava.com/" }));
  for (const differing of [{ store_name: "マルゴエス" }, { store_url: "https://marugo-s.com/s/" },
    { store_url: "" }, { store_url: input.storeUrl + "?shop=2" }, { store_url: input.storeUrl + "#/shop2" },
    { store_url: "https://user:pwd@marugo-s.com/yotsuya/" }, { store_name: "" }]) {
    assert.ok(!matchesSavedStore(input, { ...first, ...differing }));
  }
  assert.ok(!matchesSavedStore({ ...input, storeName: "マルゴエス" }, { ...first, store_name: "マルゴエス" }));
});

Deno.test("bot notes retain dated X, deltas and caveats after lengthy menus and deduplicate older posts", () => {
  const older = { ...first, id: "old", created_at: "2026-11-29T00:00:00Z", report_sources: [alias],
    report: { detailSections: [{ title: "X上の言及", body: "利用者が食事に言及。" }] } };
  const result = recent([older, first, { ...first, id: "duplicate" , created_at: "2026-12-12T00:00:00Z" }, older]);
  assert.deepEqual(result.reportIds, ["recent", "old"]);
  assert.deepEqual(result.sources, [input.storeUrl, post]);
  for (const s of ["2026-12-14", "2026-11-29", "保存数が増加", "21人増加", "直近7日間の投稿は0件",
    "席数の再確認", "利用者が食事", "新しいX検索は未実施", post]) assert.ok(result.text.includes(s), s);
  assert.equal(result.text.split(post).length, 2);
  assert.doesNotMatch(result.text, /料理。/);
});

Deno.test("deleted, future, malformed, merged and mismatched reports never supply material or links", () => {
  const result = recent([null, { ...first, deleted_at: now }, { ...first, created_at: "2026-12-15" },
    { ...first, store_name: "マルゴ" }, { ...first, report: "{broken" }, { ...first, source: "merged" },
    { ...first, source: "insight_studio" }, { ...first, report: { detailSections: [null, {}] } }]);
  assert.deepEqual(result.reportIds, []);
  assert.deepEqual(result.sources, []);
  assert.match(result.text, /投稿数は未確認/);
  assert.doesNotMatch(result.text, /0件/);
  assert.match(recent([{ ...first, created_at: "2026-10-20" }]).note, /45日以上前/);
});

Deno.test("only same-owner paid specialist notes are reused, never report prose or saved-mode feedback", () => {
  const fake = "https://invented.example/";
  const agent = { provider: "xAI Grok", id: "social", status: "done", text: `接客の反例。 ${post}\n裏付けなし ${fake}`,
    toolSources: [post, "javascript:x", "https://user:pw@hidden.invalid/"], sources: [post, fake] };
  const row = { ...first, source: "insight_studio", user_id: owner, agents: [agent] };
  const ignored = [{ ...row, user_id: "other" }, { ...row, source: "merged" }, { ...row, deleted_at: now },
    ...[{ provider: "Grok Bot（保存資料）" }, { status: "partial" }, { id: "gourmet" }, { partial: true }]
      .map(patch => ({ ...row, agents: [{ ...agent, ...patch }] }))];
  assert.deepEqual(history(ignored).reportIds, []);
  const result = history([row]);
  assert.deepEqual(result.sources, [post]);
  assert.match(result.text, /接客の反例/);
  assert.doesNotMatch(result.text, /invented|保存数|hidden/);
  assert.deepEqual(history([{ ...row, agents: [{ ...agent, toolSources: undefined }] }]).sources, []);
});

Deno.test("large Bot archives stay bounded and never promote prose to source records", () => {
  const rows = Array.from({ length: 24 }, (_, i) => ({
    ...first, id: String(i), report_sources: ["file:///a", "https://user:pw@hidden.invalid/",
      ...Array.from({ length: 75 }, (_, n) => "https://x.com/u/status/" + (i * 100 + n + 1) + "?s=" + "a".repeat(700))],
    report: { keyMessage: "参照 https://invented.example/ 。", detailSections: [{ title: "X上の言及", body: (i + "件。").repeat(2000) }] },
  }));
  const result = recent(rows);
  assert.ok(result.text.length < 19_000);
  assert.ok(result.reportIds.length <= 8);
  assert.ok(result.sources.length > 0 && result.sources.every(s => s.startsWith("https://x.com/")));
  assert.doesNotMatch(result.text, /invented|hidden/);
});

Deno.test("long paid monthly notes preserve both time windows and corrections at their ends", () => {
  const text = "## 最近の体験\n新着の紹介。" + "調査資料。".repeat(3200) + "\n差分で判明した反例。" +
    "\n## 過去の体験・発信との比較\n過去のワイン評価。" + "調査資料。".repeat(3200) + "\n古い価格を訂正。";
  const result = history([{ ...first, user_id: owner, source: "insight_studio", agents: [
    { id: "social", provider: "xAI Grok", status: "done", text, toolSources: [] },
  ] }]);
  assert.ok(result.text.length < 13_000);
  for (const s of ["新着の紹介", "差分で判明した反例", "過去のワイン評価", "古い価格を訂正"]) {
    assert.ok(result.text.includes(s), s);
  }
});

Deno.test("Supabase client scopes stored X history to owner/branch and sends a JSONB operator, never a Postgres text array", async () => {
  const { createClient } = await import("npm:@supabase/supabase-js@2.116.0");
  const { readSavedResearch } = await import("../functions/restaurant-analysis/saved-research.ts");
  const calls: URL[] = [];
  const db = createClient("https://mock.test", "test-only", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (endpoint) => {
      const url = new URL(String(endpoint));
      calls.push(url);
      const row = { ...first, source: "insight_studio", user_id: owner,
        agents: [{ id: "social", status: "done", provider: "xAI Grok", text: "過去の体験。" + post, toolSources: [post] }] };
      return Response.json(calls.length === 1 ? [row, { ...row, id: "other", store_url: "https://marugo-s.com/m/" }] : [row]);
    } },
  });
  const output = await readSavedResearch(db, { input, started_at: now, user_id: owner }, "social_history");
  assert.equal(calls.length, 2);
  for (const { searchParams } of calls) {
    assert.equal(searchParams.get("source"), "eq.insight_studio");
    assert.equal(searchParams.get("user_id"), "eq.owner");
    assert.equal(searchParams.get("deleted_at"), "is.null");
    assert.equal(searchParams.get("created_at"), "lte." + now);
    assert.equal(searchParams.get("agents"), 'cs.[{"id":"social","provider":"xAI Grok","status":"done"}]');
  }
  assert.equal(calls[1].searchParams.get("id"), "in.(recent)");
  assert.deepEqual(output.sources, [post]);
  assert.match(output.text, /過去の体験/);
});
