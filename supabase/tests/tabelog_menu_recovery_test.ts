import { strict as assert } from "node:assert";
import { checkTabelogMenus } from "../functions/restaurant-analysis/direct-pages.ts";
import { finalizeSynthesis } from "../functions/restaurant-analysis/core.ts";
import { reviewIndexHash } from "../functions/restaurant-analysis/review-codec.ts";
import { withIntegrityReviews } from "./report_integrity_fixture.ts";
import { evidenceUrl, qualityInput, qualityReport } from "./report_quality_fixture.ts";

const root = "https://tabelog.com/tokyo/A1234/A123456/12345678/";
const lunch = root + "dtlmenu/lunch/";
const input = { ...qualityInput, selectedSites: [{ id: "tabelog", name: "食べログ", url: root }] };
const parent = { kind: "tabelog-store" as const, status: "retrieved" as const, url: root,
  retrievedAt: "2026-12-15T02:00:00Z", text: "店名：テスト 店\n住所：東京都" };
const title = "ランチメニュー : テスト 店 - テスト駅/和食 | 食べログ";
const item = "昼のコース 4,000円 前日までの予約制";
const page = (url = lunch, heading = title, text = item) =>
  new Response('<title>' + heading + '</title><link rel="canonical" href="' + url + '"><body><nav>別店舗の定食 300円</nav>' +
    '<div class="rstdtl-menu-lst__info">' + text + '</div></body>', { headers: { "content-type": "text/html" } });
const origin = { originalHash: "a".repeat(64), costId: "cost", responseId: "resp_menu" };

Deno.test("only a selected and recorded storefront can trigger reads of its own menu tabs", async () => {
  let writes = 0, calls = 0;
  const check = (sources: string[], store = parent, options = input) => checkTabelogMenus(options, sources, [store], origin,
    undefined, async () => { writes++; }, undefined, async () => { calls++; return page(); });
  await check([lunch], { ...parent, text: "店名：テスト店 別館" });
  await check([lunch], { ...parent, text: "店名：テスト店（別館）" });
  await check([lunch], { ...parent, url: root.replace("12345678", "87654321") });
  await check([lunch], { ...parent, retrievedAt: "invalid" });
  await check([lunch], parent, { ...input, selectedSites: [] });
  await check([lunch], parent, { ...input, selectedSites: [...input.selectedSites, ...input.selectedSites] });
  await check([lunch.replace("12345678", "87654321"), lunch + "?a=b", lunch + "#fake", lunch + "../",
    lunch.replace("tabelog.com", "tabelog.com.fake.test"), root + "dtlmenu/photo/", root + "dtlrvwlst/"]);
  assert.deepEqual([writes, calls], [0, 0]);

  // A storefront with a trailing Latin/ASCII alias like "テスト 店 （TEST SHOP）" matches "テスト 店".
  const aliasParent = { ...parent, text: "店名：テスト 店 （TEST SHOP）\n住所：東京都" };
  const aliasTitle = "ランチメニュー : テスト 店 （TEST SHOP） - テスト駅/和食 | 食べログ";
  const aliasResult = await checkTabelogMenus(input, [lunch], [aliasParent], origin, undefined,
    async () => { writes++; }, undefined, async () => { calls++; return page(lunch, aliasTitle); });
  assert.equal(aliasResult.length, 1);
  assert.equal(aliasResult[0].url, lunch);
});

Deno.test("wrong store, wrong tab, redirect, empty menu and missing canonical fail closed with no second pass", async () => {
  for (const get of [() => page(lunch, title.replace("テスト 店", "テスト店別館")),
    () => page(lunch, title.replace("ランチ", "ドリンク")), () => page(root), () => page(lunch, title, "掲載準備中"),
    () => new Response(null, { status: 302, headers: { location: root } }),
    () => new Response('<title>' + title + '</title><div class="rstdtl-menu-lst__info">' + item + '</div>', { headers: { "content-type": "text/html" } })]) {
    const state: any = {};
    let calls = 0;
    for (let pass = 0; pass < 2; pass++) {
      const result = await checkTabelogMenus(input, [lunch], [parent], origin, state.menuCheck,
        async p => { Object.assign(state, structuredClone(p)); }, undefined, async () => { calls++; return get(); });
      assert.deepEqual(result, []);
    }
    assert.equal(calls, 1);
  }
});

Deno.test("rendered menu requires exact final URL, canonical, store and visible menu item", async () => {
  for (const mode of ["ok", "wrong URL", "wrong canonical", "not visible", "wrong store"]) {
    const state: any = {};
    let leaseChecks = 0;
    const renderer = { accountId: "a".repeat(32), token: "fixture", beforeDispatch: async () => { leaseChecks++; } };
    const result = await checkTabelogMenus(input, [lunch], [parent], origin, undefined,
      async p => { Object.assign(state, structuredClone(p)); }, renderer, async (url, init) => {
        if (url === lunch) return new Response(null, { status: 403 });
        const req = JSON.parse(String(init?.body));
        assert.equal(req.url, lunch);
        return Response.json({ success: true,
          meta: { finalUrl: mode === "wrong URL" ? root : lunch, status: 200, title: mode === "wrong store" ? title.replace("テスト", "別") : title },
          result: [
            { selector: "body", results: [{ text: mode === "not visible" ? "メニューなし" : item, width: 50, height: 50 }] },
            { selector: ".rstdtl-menu-lst__info", results: [{ text: item, width: 20, height: 20 }] },
            { selector: 'link[rel="canonical"]', results: [{ text: "", html: '<link rel="canonical" href="' + (mode === "wrong canonical" ? root : lunch) + '">' }] },
          ] });
      });
    assert.equal(leaseChecks, 1);
    assert.equal(result.length, mode === "ok" ? 1 : 0);
    if (mode === "ok") assert.equal(result[0].method, "browser");
  }
});

Deno.test("browser-only upgrade of a negative legacy check reads canonical attributes once and rejects ambiguous evidence", async () => {
  const previous = { version: 1, ...origin, attempted: [lunch], pages: [] };
  const renderer = { accountId: "a".repeat(32), token: "fixture", beforeDispatch: async () => {} };
  const attributes = [{ name: "rel", value: "canonical" }, { name: "href", value: lunch }];
  const valid = { attributes, html: "" };
  for (const [mode, tags] of Object.entries({
    normal: [{ ...valid, text: "" }], noText: [valid], duplicate: [valid, valid], missing: [],
    ambiguous: [{ attributes: [...attributes, { name: "href", value: root }] }],
    wrong: [{ attributes: [attributes[0], { name: "href", value: root }] }],
    conflict: [{ attributes, html: '<link rel="canonical" href="' + root + '">' }],
    missingHref: [{ attributes: [attributes[0]] }], missingRel: [{ attributes: [attributes[1]] }],
  })) {
    const state: any = { menuCheck: previous };
    let calls = 0;
    const success = mode === "normal" || mode === "noText";
    for (let pass = 0; pass < 2; pass++) {
      const result = await checkTabelogMenus(input, [lunch], [parent], origin, state.menuCheck,
        async p => { Object.assign(state, structuredClone(p)); }, renderer, async (url, init) => {
          calls++;
          assert.equal(state.menuCheck.version, 2);
          assert.deepEqual(state.menuCheck.priorCheck, previous);
          assert.equal(init?.method, "POST");
          assert.equal(new URL(String(url)).hostname, "api.cloudflare.com");
          const req = JSON.parse(String(init?.body));
          assert.equal(req.url, lunch);
          assert.ok(req.elements.some((e: { selector: string }) => e.selector === 'link[rel="canonical"]'));
          return Response.json({ success: true, meta: { finalUrl: lunch, status: 200, title }, result: [
            { selector: "body", results: [{ text: item, width: 50, height: 50 }] },
            { selector: ".rstdtl-menu-lst__info", results: [{ text: item, width: 20, height: 20 }] },
            { selector: 'link[rel="canonical"]', results: tags },
          ] });
        });
      assert.equal(result.length, success ? 1 : 0, mode);
      if (!success) assert.match(state.menuCheck.failures[0].reason, /掲載URL/);
    }
    assert.equal(calls, 1);
  }
});

Deno.test("free replay verifies the missing tab once, consolidates unverified occurrences and preserves later line witnesses", async () => {
  const quote = "保存資料だけでは、現在の提供状況を確認できません。";
  const hidden = "**公式ページ**と案内しているが、運営者は未確認です。 https://unread.test/";
  const agents = [{ id: "gourmet", provider: "Google Gemini", status: "done" as const,
    text: [quote, quote, hidden, hidden].join("\n"), sources: [], directPages: [parent] }];
  const report: any = withIntegrityReviews(JSON.parse(JSON.stringify(qualityReport()).replaceAll(evidenceUrl, root)), agents);
  report.webSources = { W1: lunch };
  report.keyFindings[0].sources = ["W1"];
  report.claimReviews = [["Q1", "unverified", "資料A", []], ["Q2", "unverified", "資料B", []],
    ["L1_3", "unverified", "運営者は不明", ["W1"]]];
  const raw = JSON.stringify({ critique: "現場での照合が必要", report });
  const draft = { version: 1 as const, requiredReportVersion: 3 as const, text: raw, toolSources: [],
    costId: "cost", responseId: "resp_menu", responseStatus: "completed" as const };
  const saved: any = { sourceIndex: [root], reviewIndexHash: await reviewIndexHash(agents, true) };
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (url, options) => {
    calls.push(String(url));
    assert.equal(url, lunch);
    assert.equal(options?.method ?? "GET", "GET");
    assert.deepEqual(saved.menuCheck.pages, []);
    return page();
  };
  try {
    const finish = () => finalizeSynthesis(input, agents, draft, saved, async p => { Object.assign(saved, structuredClone(p)); });
    for (let pass = 0; pass < 2; pass++) {
      const result = await finish();
      assert.equal(result.synthesisDraft.text, raw);
      assert.ok(result.report_row.report_sources.includes(lunch));
      const doc = JSON.parse(result.report_row.report), gate = doc.qualityGate;
      assert.equal(doc.claimReviews.length, 2);
      assert.deepEqual(gate.maskedClaimReviews.indices, [1]);
      assert.equal(gate.consolidatedReviews.groups.length, 1);
      assert.equal(gate.menuVerification.pages[0].text, undefined);
      assert.equal(saved.menuCheck.pages[0].text, item);
      assert.ok(doc.limitations.some((line: string) => line.includes("原稿作成後")));
      assert.ok("sourceRecovery" in result);
      assert.equal(result.sourceRecovery.additionalGenerations, 0);
      assert.equal(result.sourceRecovery.status, "recovered");
    }
    const receipt = saved.menuCheck;
    for (const tampered of [null, { ...receipt, pages: [] }, { ...receipt, responseId: "resp_other" },
      { ...receipt, costId: "other" }, { ...receipt, originalHash: "other" }, { ...receipt, attempted: [root] },
      { ...receipt, pages: [{ ...receipt.pages[0], url: root }] }]) {
      saved.menuCheck = tampered;
      await assert.rejects(finish, /出典/);
    }
    assert.deepEqual(calls, [lunch]);
  } finally { globalThis.fetch = original; }
});
