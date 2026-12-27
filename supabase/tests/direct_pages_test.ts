import { strict as assert } from "node:assert";
import { createClient } from "npm:@supabase/supabase-js@2.116.0";
import { load } from "npm:cheerio@1.1.2/slim";
import { geminiResearch, buildResearchPrompts, buildSynthesisPrompt, executeJob } from "../functions/restaurant-analysis/core.ts";
import { directPageEvidence, directPageReceipts, loadDirectPages, requestFirecrawlPage, verifyTabelogCourseSources } from "../functions/restaurant-analysis/direct-pages.ts";
import { MAPS_ADDRESS_SELECTOR, MAPS_NAME_SELECTOR } from "../functions/restaurant-analysis/google-maps-profile.ts";

const officialUrl = "https://www.bistro-cavacava.com/";
const officialAlias = "https://bistro-cavacava.com/";
const storeUrl = "https://tabelog.com/tokyo/A1309/A130903/13245351/";
const courseUrl = storeUrl + "party/";
const courseDetailUrl = courseUrl + "266358552";
const courseDetailSelector = "#rstdtl_party_dtl .course-dtl";
const mapsUrl = "https://www.google.com/maps/place/Bistro+CAVA+CAVA/data=!1s0x11:0x22";
const selectedTabelog = [{ id: "tabelog", name: "食べログ", url: storeUrl }];
const renderer = { accountId: "abcdef0123456789abcdef0123456789", token: "browser-test-token", beforeDispatch: async () => {} };
const scrapeUrl = `https://api.cloudflare.com/client/v4/accounts/${renderer.accountId}/browser-rendering/scrape?cacheTTL=0`;
const displayedCourse = "Bコース 全6品\n前菜からデザートまで全8品をご用意します。\n8,800円\n2名様から";
const browserPageTitle = "ビストロ サヴァサヴァ 掲載情報";

function htmlResponse(content: string, title: string) {
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${title}</title></head><body>${content}</body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

function officialPage() {
  return htmlResponse(`<main>
    <nav>除外するナビゲーション</nav>
    <section id="info"><p>営業時間は18時から22時まで。火曜日は定休日です。席の空き状況はお電話でもお問い合わせいただけます。</p></section>
    <section id="party"><h2>貸切のご案内</h2><p>貸切は人数とご予算に応じてご相談ください。</p></section>
    <script>本文として渡さないスクリプト</script>
  </main>`, "ビストロ サヴァサヴァ公式");
}

Deno.test("Firecrawl scrape bypasses the cache and does not store the result", async () => {
  const originalFetch = globalThis.fetch;
  const requests: unknown[] = [];
  try {
    globalThis.fetch = async (_target, init) => {
      const { maxAge, storeInCache } = JSON.parse(String(init?.body));
      requests.push({ maxAge, storeInCache });
      return Response.json({ success: false });
    };
    await requestFirecrawlPage(officialUrl, "fixture", 1_000, new AbortController().signal);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(requests, [{ maxAge: 0, storeInCache: false }]);
});

Deno.test("Firecrawl pilot chooses one unavailable page after existing retrieval and reuses receipts", async () => {
  const direct = directFetch({ [courseDetailUrl]: courseDetailPage });
  const targets: string[] = [];
  const pilot = async (url: string) => {
    targets.push(url);
    return { url, html: await coursesPage([courseDetailUrl, "https://tabelog.com/tokyo/A1309/A130903/19999999/party/266358552"]).text() };
  };
  const pages = await loadDirectPages(officialUrl, selectedTabelog, direct.get, [], undefined, undefined, pilot);
  assert.deepEqual(targets, [courseUrl]);
  const page = pages.find(p => p.kind === "tabelog-courses");
  assert.equal(page?.method, "firecrawl");
  assert.match(page?.text ?? "", /8,800円/);
  assert.ok(page?.retrievedAt && page.url === courseUrl);
  assert.deepEqual(direct.calls.filter(url => url.includes("/party/") && url !== courseUrl), [courseDetailUrl]);
  const detail = pages.find(p => p.kind === "tabelog-course-detail");
  assert.match(detail?.text ?? "", /詳細ページ専用の記録/);
  assert.equal(detail?.method, undefined);
  const blocked = async () => { throw new Error("unexpected Firecrawl request"); };
  const reused = await loadDirectPages(officialUrl, selectedTabelog, direct.get,
    [...pages.filter(p => p.kind !== "official"), { kind: "official", url: officialUrl, status: "retrieved", text: "確認済み" }],
    undefined, undefined, blocked);
  assert.deepEqual(reused.find(p => p.kind === "tabelog-courses"), page);
});

Deno.test("Firecrawl course detail prefetch skips dispatch after the page collection deadline", async () => {
  const direct = directFetch({ [courseDetailUrl]: courseDetailPage });
  let now = 1000;
  const pages = await loadDirectPages(officialUrl, selectedTabelog, direct.get, [], undefined,
    { now: () => now, sleep: () => Promise.resolve() }, async (url, _timeout, deadline) => {
      now = deadline;
      return { url, html: await coursesPage([courseDetailUrl]).text() };
    });
  assert.equal(pages.some(p => p.kind === "tabelog-course-detail"), false);
  assert.equal(direct.calls.includes(courseDetailUrl), false);
});

Deno.test("Firecrawl pilot never handles unregistered, successful, or off-scope pages", async () => {
  const direct = directFetch({ [officialUrl]: officialPage });
  const blocked = async () => { throw new Error("unexpected Firecrawl request"); };
  await loadDirectPages(officialUrl, [{ id: "google_maps", url: mapsUrl }], direct.get, [], undefined, undefined, blocked);
  await loadDirectPages("https://unregistered.invalid/", [], direct.get, [], undefined, undefined, blocked);
});

Deno.test("Firecrawl pilot preserves unavailable status on mismatched page or missing content", async () => {
  const direct = directFetch({});
  const html = await officialPage().text();
  for (const result of [null, { url: "https://other.invalid/", html }, { url: officialUrl, html: "<title>Just a moment</title>" }]) {
    const [page] = await loadDirectPages(officialUrl, [], direct.get, [], undefined, undefined, async () => result);
    assert.equal(page.status, "unavailable");
    assert.equal(page.text, undefined);
  }
});

function storefrontPage() {
  return htmlResponse(`<table>
    <tr><th>店名</th><td>ビストロ サヴァサヴァ</td></tr>
    <tr><th>住所</th><td>東京都新宿区荒木町</td></tr>
    <tr><th>個室</th><td>有</td></tr>
    <tr><th>貸切</th><td>不可</td></tr>
  </table>`, "ビストロ サヴァサヴァ 店舗情報 - 食べログ");
}

Deno.test("new store identity evidence comes from the retrieved listing homepage field only", async () => {
  const official="https://喫茶.invalid/店舗/朝凪";
  const html=`<table class="rstinfo-table"><tr><th>店名</th><td>朝凪珈琲</td></tr><tr><th>住所</th><td>東京都千代田区神田1-2-3</td></tr><tr><th>ホームページ</th><td><a href="${official}">${official}</a></td></tr></table><a href="https://irrelevant.invalid/">関連店舗</a>`;
  const {get,calls}=directFetch({[storeUrl]:()=>htmlResponse(html,"朝凪珈琲 - 食べログ"),[courseUrl]:()=>coursesPage()});
  const pages=await loadDirectPages(official, selectedTabelog, get);
  assert.equal((pages.find(p=>p.kind==='tabelog-store') as {officialHomepage?:string})?.officialHomepage, official);
  assert.ok(!calls.includes(official),'issuance evidence must not fetch a new official host');
  assert.ok(!JSON.stringify(directPageReceipts(pages)).includes('officialHomepage'),'extra evidence stays out of report receipts');
});

function coursesPage(links: string[] = [], outsideCard = "") {
  return htmlResponse(`<div class="course-list">
    <article class="rstdtl-course-list">
      <h3 class="rstdtl-course-list__course-title">Bコース 全6品</h3>
      <p class="rstdtl-course-list__desc">前菜からデザートまで全8品をご用意します。</p>
      <div class="rstdtl-course-list__price">8,800円</div>
      <div class="rstdtl-course-list__course-rule">2名様から</div>
      ${links.map((href) => `<a href="${href}">コース詳細</a>`).join("")}
    </article>
    <article class="rstdtl-course-list">
      <h3 class="rstdtl-course-list__course-title">ノエルコース</h3>
      <p class="rstdtl-course-list__desc">12月の期間限定です。</p>
      <div class="rstdtl-course-list__price">15,000円</div>
    </article>
  </div>${outsideCard}`, "コース一覧 - ビストロ サヴァサヴァ - 食べログ");
}

function courseDetailPage(url = courseDetailUrl) {
  return htmlResponse(`<link rel="canonical" href="${url}"><main id="rstdtl_party_dtl"><article class="course-dtl">
    <h1 class="course-dtl__course-title">Bコース 全6品</h1>
    <p class="course-dtl__desc">説明では全8品</p>
    <table class="course-dtl__data-table">
      <tr><th>品数</th><td>6品</td></tr>
      <tr><th>コース内容</th><td>詳細ページ専用の記録</td></tr>
    </table>
  </article></main>`, "Bコース - 食べログ");
}

function directFetch(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  const get: typeof fetch = async (target, options) => {
    const url = String(target);
    calls.push(url);
    assert.equal(options?.method ?? "GET", "GET");
    assert.equal(options?.redirect, "manual");
    for (const name of ["authorization", "cookie", "x-goog-api-key"]) {
      assert.equal(new Headers(options?.headers).has(name), false);
    }
    return routes[url]?.() ?? new Response(null, { status: 404 });
  };
  return { calls, get };
}

function renderedPage(
  url: string,
  selector: string,
  elements: string[],
  body = elements.join("\n"),
  redirectChain?: { url: string; status: number; headers: { location: string } }[],
  titleSelector: "title" | "h1" = "title",
) {
  return Response.json({
    success: true,
    meta: { finalUrl: url, status: 200, title: "", redirectChain },
    result: [
      { selector: "body", results: [{ text: body, width: 800, height: 100 }] },
      ...(selector === "body" ? [] : [{ selector, results: elements.map(text => ({ text, width: 400, height: 100 })) }]),
      { selector: "title", results: [{ text: titleSelector === "title" ? browserPageTitle : "", width: 0, height: 0 }] },
      { selector: "h1", results: titleSelector === "h1" ? [{ text: browserPageTitle, width: 400, height: 40 }] : [] },
    ],
  });
}

function browserFetch(direct: ReturnType<typeof directFetch>, render: (url: string) => Response | Promise<Response>) {
  const calls: string[] = [];
  const get: typeof fetch = async (target, options) => {
    if (String(target) !== scrapeUrl) return direct.get(target, options);
    assert.equal(options?.method, "POST");
    assert.equal(options?.redirect, "error");
    assert.equal(new Headers(options?.headers).get("authorization"), `Bearer ${renderer.token}`);
    assert.equal(new Headers(options?.headers).has("cookie"), false);
    assert.ok(options?.signal instanceof AbortSignal);
    const request = JSON.parse(String(options?.body));
    assert.ok(direct.calls.includes(request.url), "a known page must be tried directly before opening a browser");
    const selector = request.url.startsWith(courseUrl) && request.url !== courseUrl ? courseDetailSelector
      : request.url === courseUrl ? ".rstdtl-course-list" : request.url === storeUrl ? ".rstinfo-table tr" : "body";
    const contentSelectors = selector === "body" ? ["body"] : ["body", selector];
    const expectedSelectors = request.url === mapsUrl ? ["body", MAPS_NAME_SELECTOR, MAPS_ADDRESS_SELECTOR] : [...contentSelectors, "title", "h1"];
    assert.deepEqual(request.elements.map((element: { selector: string }) => element.selector), expectedSelectors);
    assert.equal(request.waitForSelector.selector, request.url === mapsUrl ? MAPS_ADDRESS_SELECTOR : selector);
    const patterns = request.allowRequestPattern.map((value: string) => new RegExp(value));
    const allowed = (value: string) => patterns.some((pattern: RegExp) => pattern.test(value));
    assert.equal(allowed(request.url), true);
    assert.equal(allowed("https://tabelog.com.example.test/"), false);
    assert.equal(allowed("https://127.0.0.1/"), false);
    calls.push(request.url);
    return await render(request.url);
  };
  return { calls, get };
}

function browserClock() {
  let timestamp = Date.UTC(2026, 10, 20, 0, 0, 0);
  const waits: number[] = [];
  return {
    now: () => timestamp,
    advance(ms: number) { timestamp += ms; },
    sleep(ms: number) { waits.push(ms); timestamp += ms; return Promise.resolve(); },
    waits,
  };
}

function browserRateLimit(retryAfter?: string, message = "Too many requests") {
  return Response.json({ success: false, errors: [{ message }] }, {
    status: 429, headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
  });
}

function renderedStorefront() {
  return renderedPage(storeUrl, ".rstinfo-table tr", [
    "店名\tビストロ サヴァサヴァ", "住所\t東京都新宿区荒木町", "貸切\t不可",
  ]);
}

Deno.test("direct retrieval hands separate official, Tabelog storefront, and course text to the caller", async () => {
  const { calls, get } = directFetch({
    [officialUrl]: () => Response.redirect(officialAlias),
    [officialAlias]: officialPage,
    [storeUrl]: storefrontPage,
    [courseUrl]: coursesPage,
  });
  const pages = await loadDirectPages(officialUrl, [{ id: "tabelog", url: storeUrl + "party?utm_source=fixture#courses" }], get);
  assert.deepEqual(calls.sort(), [officialUrl, officialAlias, storeUrl, courseUrl].sort());
  const official = pages.find(page => page.kind === "official");
  const store = pages.find(page => page.kind === "tabelog-store");
  const courses = pages.find(page => page.kind === "tabelog-courses");
  for (const page of [official, store, courses]) {
    assert.equal(page?.status, "retrieved");
    assert.ok(page?.title);
    assert.ok(Number.isFinite(Date.parse(page?.retrievedAt ?? "")));
  }
  assert.match(official?.text ?? "", /貸切は人数とご予算に応じてご相談/);
  assert.doesNotMatch(official?.text ?? "", /除外するナビゲーション|本文として渡さないスクリプト/);
  assert.equal(store?.url, storeUrl);
  assert.match(store?.text ?? "", /貸切\s*[：:]\s*不可/);
  assert.equal(courses?.url, courseUrl);
  assert.match(courses?.text ?? "", /Bコース 全6品[\s\S]*全8品[\s\S]*8,800円[\s\S]*2名様から[\s\S]*ノエルコース/);
  const receipts = directPageReceipts(pages);
  assert.equal(receipts.length, 3);
  assert.ok(receipts.every(receipt => receipt.status === "retrieved" && !("text" in receipt)));
});

Deno.test("Tabelog direct requests require a selected Tabelog restaurant URL", async () => {
  const { calls, get } = directFetch({ [officialUrl]: officialPage });
  const unselected = await loadDirectPages(officialUrl, [{ id: "custom-reference", url: storeUrl }], get);
  const blank = await loadDirectPages(officialUrl, [{ id: "tabelog", url: "" }], get);
  assert.deepEqual(calls, [officialUrl, officialUrl]);
  assert.equal(unselected.some(page => page.kind.startsWith("tabelog") && page.status === "retrieved"), false);
  const withoutUrl = blank.filter(page => page.kind.startsWith("tabelog"));
  assert.ok(withoutUrl.length > 0);
  assert.ok(withoutUrl.every(page => page.status === "search_only" && page.url === "" && !page.text));
});

Deno.test("direct requests reject unsupported URLs before opening any connection", async () => {
  const { calls, get } = directFetch({});
  const cases = [
    ["http://127.0.0.1:80/", "https://example.test/tokyo/A1309/A130903/13245351/"],
    ["https://www.bistro-cavacava.com/another-store/", storeUrl.replace("tabelog.com", "tabelog.com.example.test")],
    ["https://example.test/", storeUrl + "dtlrvwlst/"],
    ["https://www.bistro-cavacava.com:8443/", storeUrl.replace("tabelog.com", "tabelog.com:8443")],
    ["https://guest@www.bistro-cavacava.com/", storeUrl.replace("tabelog.com", "guest@tabelog.com")],
  ];
  for (const [official, site] of cases) {
    const pages = await loadDirectPages(official, [{ id: "tabelog", url: site }], get);
    assert.ok(pages.every(page => page.status === "search_only" && !page.text));
  }
  assert.deepEqual(calls, []);
});

Deno.test("manual redirects cannot switch restaurant paths or reach unapproved destinations", async () => {
  const { calls, get } = directFetch({
    [officialUrl]: () => Response.redirect(officialAlias + "another-store/"),
    [storeUrl]: () => Response.redirect(storeUrl.replace("13245351", "13245352")),
    [courseUrl]: () => Response.redirect("https://127.0.0.1/"),
  });
  const pages = await loadDirectPages(officialUrl, selectedTabelog, get);
  assert.deepEqual(calls.sort(), [officialUrl, storeUrl, courseUrl].sort());
  assert.equal(pages.length, 3);
  assert.ok(pages.every(page => page.status === "unavailable" && page.reason && !page.text));
});

Deno.test("course detail prefetch uses at most five distinct, same-store links from read cards", async () => {
  const ids = [courseDetailUrl.split("/").at(-1)!, "2", "3", "4", "5", "6"];
  const urls = ids.map((id) => courseUrl + id);
  const wrongStore = courseDetailUrl.replace("13245351", "13245352");
  const outside = courseUrl + "7";
  const direct = directFetch({
    [officialUrl]: officialPage,
    [storeUrl]: storefrontPage,
    [courseUrl]: () => coursesPage([
      wrongStore, "https://example.test" + new URL(courseDetailUrl).pathname, courseDetailUrl + "?other=course",
      ids[0], courseDetailUrl.replace("tabelog.com", "www.tabelog.com") + "/#heading", ...urls.slice(1),
    ], `<a href="${outside}">対象カード外のリンク</a>`),
    [urls[0]]: courseDetailPage,
    [urls[1]]: () => Response.redirect(wrongStore),
    [urls[2]]: () => courseDetailPage(wrongStore),
  });
  const pages = await loadDirectPages(officialUrl, selectedTabelog, direct.get);
  assert.deepEqual(direct.calls, [officialUrl, storeUrl, courseUrl, ...urls.slice(0, 5)]);
  const details = pages.filter((page) => page.kind === "tabelog-course-detail");
  assert.deepEqual(details.map((page) => page.url), [courseDetailUrl]);
  assert.match(details[0].text!, /品数：6品\nコース内容：詳細ページ専用の記録/);
  assert.ok(details[0].retrievedAt);
  const evidence = directPageEvidence(pages);
  assert.match(evidence, /courseDetailUrlsは一覧で確認したリンクです/);
  assert.match(evidence, /"kind":"tabelog-course-detail","url":"[^"]+\/266358552"/);
  assert.ok(!evidence.includes(wrongStore));
  const retry = directFetch({});
  const recovered = await loadDirectPages(officialUrl, selectedTabelog, retry.get, pages);
  assert.deepEqual(retry.calls, urls.slice(1, 5));
  assert.deepEqual(recovered, pages);
});

Deno.test("the rendered course card yields exact detail links without another browser run", async () => {
  for (const elapsed of [1_000, 50_000]) {
    const hidden = courseUrl + "2";
    const invisible = courseUrl + "3";
    const timing = browserClock();
    const direct = directFetch({
      [officialUrl]: officialPage, [storeUrl]: storefrontPage,
      [courseUrl]: () => new Response(null, { status: 503 }), [courseDetailUrl]: courseDetailPage,
    });
    const browser = browserFetch(direct, async () => {
      timing.advance(elapsed);
      const result = await renderedPage(courseUrl, ".rstdtl-course-list", [displayedCourse]).json();
      const cards = result.result.find((group: { selector: string }) => group.selector === ".rstdtl-course-list").results;
      cards[0].html = `<a href="${courseDetailUrl}">コース詳細</a>`;
      cards.push(
        { text: displayedCourse, html: `<a href="${hidden}">非表示のカード</a>`, height: 0, width: 50 },
        { text: "別のコース\n10,000円", html: `<a href="${invisible}">画面本文外のカード</a>`, height: 50, width: 50 },
      );
      return Response.json(result);
    });
    const pages = await loadDirectPages(officialUrl, selectedTabelog, browser.get, [], renderer, timing);
    const expected = elapsed < 50_000 ? [courseDetailUrl] : [];
    assert.deepEqual(browser.calls, [courseUrl]);
    assert.deepEqual(direct.calls, [officialUrl, storeUrl, courseUrl, ...expected]);
    assert.deepEqual(pages.filter((page) => page.kind === "tabelog-course-detail").map((page) => page.url), expected);
  }
});

Deno.test("browser fallback prioritizes a conflicting detail and shares one deadline and cooldown with Maps", async () => {
  const ordinary = courseUrl + "100";
  const secondConflict = courseUrl + "300";
  const name = "ビストロ サヴァサヴァ";
  const address = "東京都新宿区荒木町1-2";
  const detail = "Bコース 全6品\n説明では全8品\nコース料金\t8,800円\n品数\t6品";
  const listings = [
    [ordinary, "Aコース 全8品", "全8品を提供します。"],
    [courseDetailUrl, "Bコース 全６品", "前菜から全８品と説明されています。"],
    [secondConflict, "Bコースペアリング 全6品", "前菜から全8品を提供します。"],
  ];
  for (const listDuration of [3_000, 20_000]) {
    const direct = directFetch({ [officialUrl]: officialPage });
    const timing = browserClock();
    const startedAt = timing.now();
    const starts: number[] = [];
    const browser = browserFetch(direct, async (url) => {
      starts.push(timing.now() - startedAt);
      if (url === storeUrl) {
        timing.advance(6_000);
        return renderedStorefront();
      }
      if (url === courseUrl) {
        timing.advance(listDuration);
        const result = await renderedPage(courseUrl, ".rstdtl-course-list",
          listings.map(([, title, description]) => `${title}\n${description}\n8,800円`)).json();
        const cards = result.result.find((group: { selector: string }) => group.selector === ".rstdtl-course-list").results;
        for (const [index, [href, title, description]] of listings.entries()) {
          cards[index].html = `<a href="${href}" class="rstdtl-course-list__course-title">${title}</a><p class="rstdtl-course-list__desc">${description}</p>`;
        }
        return Response.json(result);
      }
      if (url === courseDetailUrl) {
        timing.advance(2_000);
        return renderedPage(courseDetailUrl, courseDetailSelector, [detail]);
      }
      assert.equal(url, mapsUrl);
      const result = await renderedPage(mapsUrl, MAPS_NAME_SELECTOR, [name], `${name}\n${address}`).json();
      result.result.push({ selector: MAPS_ADDRESS_SELECTOR, results: [{ text: address, width: 100, height: 20 }] });
      return Response.json(result);
    });
    const pages = await loadDirectPages(officialUrl, [...selectedTabelog, { id: "google_maps", url: mapsUrl }], browser.get, [], renderer, timing);
    assert.deepEqual(direct.calls, [officialUrl, storeUrl, courseUrl, mapsUrl, courseDetailUrl, secondConflict, ordinary]);
    const details = pages.filter((page) => page.kind === "tabelog-course-detail");
    if (listDuration === 3_000) {
      assert.deepEqual(browser.calls, [storeUrl, courseUrl, courseDetailUrl, mapsUrl]);
      assert.deepEqual(starts, [0, 16_100, 29_200, 41_300]);
      assert.equal(details[0]?.url, courseDetailUrl);
      assert.equal(details[0]?.method, "browser");
      assert.match(details[0]?.text ?? "", /品数 6品/);
    } else {
      assert.deepEqual(browser.calls, [storeUrl, courseUrl, mapsUrl]);
      assert.deepEqual(starts, [0, 16_100, 46_200]);
      assert.deepEqual(details, []);
    }
    assert.equal(pages.find((page) => page.kind === "google-maps")?.status, "retrieved");
    assert.ok(timing.now() - startedAt < 50_000);
  }
});

Deno.test("course detail browser fallback verifies the same page and captures its visible detail", async () => {
  const saved = [{ kind: "tabelog-courses" as const, status: "retrieved" as const, url: courseUrl,
    retrievedAt: "2026-11-20T00:00:00Z", text: displayedCourse }];
  const detail = "Bコース 全6品\n説明では全8品\nコース料金\t8,800円\n品数\t6品";
  for (const renderedUrl of [courseDetailUrl, courseUrl + "263184765"]) {
    const direct = directFetch({ [courseDetailUrl]: () => new Response(null, { status: 403 }) });
    const browser = browserFetch(direct, () => renderedPage(renderedUrl, courseDetailSelector, [detail], `食べログの案内\n${detail}`));
    const pages = await verifyTabelogCourseSources([courseDetailUrl], saved, renderer, browser.get);
    assert.deepEqual(direct.calls, [courseDetailUrl]);
    assert.deepEqual(browser.calls, [courseDetailUrl]);
    if (renderedUrl !== courseDetailUrl) {
      assert.deepEqual(pages, []);
      continue;
    }
    assert.equal(pages.length, 1);
    const page = pages[0];
    assert.equal(page.method, "browser");
    assert.equal(page.requestedUrl, courseDetailUrl);
    assert.equal(page.url, courseDetailUrl);
    assert.match(page.text ?? "", /全6品[\s\S]*全8品[\s\S]*8,800円/);
    assert.doesNotMatch(page.text ?? "", /食べログの案内/);
    assert.ok(Number.isFinite(Date.parse(page.retrievedAt ?? "")));
  }
});

Deno.test("synthesis course detail verification checks up to fifteen distinct same-store links", async () => {
  const saved = [{ kind: "tabelog-courses" as const, status: "retrieved" as const, url: courseUrl,
    retrievedAt: "2026-11-20T00:00:00Z", text: displayedCourse }];
  const urls = Array.from({ length: 16 }, (_, index) => `${courseUrl}${index + 1}`);
  const handlers = Object.fromEntries(urls.map((url) => [url, () => courseDetailPage(url)]));
  const direct = directFetch(handlers);
  const pages = await verifyTabelogCourseSources(urls, saved, undefined, direct.get);
  assert.equal(direct.calls.length, 15);
  assert.deepEqual(direct.calls, urls.slice(0, 15));
  assert.equal(pages.length, 15);
  assert.deepEqual(pages.map((page) => page.requestedUrl), urls.slice(0, 15));
});

Deno.test("a storefront response failure keeps the course text and a challenge page contributes no evidence", async () => {
  const { get } = directFetch({
    [officialUrl]: () => htmlResponse("<main>営業時間と貸切の詳細をご確認ください。</main>", "Access Denied"),
    [storeUrl]: () => new Response("アクセスできません", { status: 403 }),
    [courseUrl]: coursesPage,
  });
  const pages = await loadDirectPages(officialUrl, selectedTabelog, get);
  const unavailable = pages.filter(page => page.status === "unavailable");
  assert.deepEqual(unavailable.map(page => page.kind).sort(), ["official", "tabelog-store"]);
  assert.ok(unavailable.every(page => page.reason && !page.text));
  assert.match(pages.find(page => page.kind === "tabelog-courses")?.text ?? "", /全6品[\s\S]*全8品/);
});

Deno.test("a retry reuses the same successfully captured pages and retries the failed page", async () => {
  const first = directFetch({
    [officialUrl]: officialPage,
    [storeUrl]: () => new Response(null, { status: 503 }),
    [courseUrl]: coursesPage,
  });
  const saved = await loadDirectPages(officialUrl, selectedTabelog, first.get);
  const retry = directFetch({ [storeUrl]: storefrontPage });
  const pages = await loadDirectPages(officialUrl, selectedTabelog, retry.get, saved);
  assert.deepEqual(retry.calls, [storeUrl]);
  assert.deepEqual(pages.find(page => page.kind === "official"), saved.find(page => page.kind === "official"));
  assert.deepEqual(pages.find(page => page.kind === "tabelog-courses"), saved.find(page => page.kind === "tabelog-courses"));
  assert.match(pages.find(page => page.kind === "tabelog-store")?.text ?? "", /貸切\s*[：:]\s*不可/);
});

Deno.test("over-limit and non-HTML responses cannot contribute page text", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(3 * 1024 * 1024)); },
    cancel() { cancelled = true; },
  });
  const { get } = directFetch({
    [officialUrl]: () => Response.json({ text: "営業時間のJSON" }),
    [storeUrl]: storefrontPage,
    [courseUrl]: () => new Response(body, { headers: { "content-type": "text/html" } }),
  });
  const pages = await loadDirectPages(officialUrl, selectedTabelog, get);
  assert.equal(cancelled, true);
  assert.equal(pages.find(page => page.kind === "tabelog-store")?.status, "retrieved");
  assert.ok(pages.filter(page => page.kind !== "tabelog-store").every(page => page.status === "unavailable" && !page.text));
});

Deno.test("a long course list reports truncation and preserves the price and conditions on retained cards", async () => {
  const cards = Array.from({ length: 21 }, (_, index) => {
    const number = index + 1;
    return `<article class="rstdtl-course-list">
      <h3 class="rstdtl-course-list__course-title">コース番号${number}の見出し</h3>
      <p class="rstdtl-course-list__desc">コース番号${number}の説明${"詳細📋".repeat(1_000)}</p>
      <div class="rstdtl-course-list__price">${number * 1_000}円</div>
      <div class="rstdtl-course-list__course-rule">${number}名様から</div>
    </article>`;
  }).join("\n");
  const { get } = directFetch({
    [officialUrl]: officialPage,
    [storeUrl]: storefrontPage,
    [courseUrl]: () => htmlResponse(`<main class="course-list">${cards}</main>`, "長いコース一覧"),
  });
  const pages = await loadDirectPages(officialUrl, selectedTabelog, get);
  const courses = pages.find(page => page.kind === "tabelog-courses");
  assert.equal(courses?.status, "retrieved");
  assert.equal(courses?.truncated, true);
  assert.match(courses?.text ?? "", /コース番号20の見出し[\s\S]*コース番号20の説明[\s\S]*20000円[\s\S]*20名様から/);
  assert.doesNotMatch(courses?.text ?? "", /コース番号21の見出し/);
  assert.equal(courses?.text?.isWellFormed(), true);
  assert.equal(directPageReceipts(pages).find(page => page.kind === "tabelog-courses")?.truncated, true);
});

Deno.test("browser fallback opens only failed direct targets and records the URL and time of displayed text", async () => {
  const direct = directFetch({
    [officialUrl]: officialPage,
    [storeUrl]: storefrontPage,
    [courseUrl]: () => new Response(null, { status: 503 }),
  });
  const browser = browserFetch(direct, () => renderedPage(courseUrl, ".rstdtl-course-list",
    [displayedCourse, "表示画面にない行に含まれる架空の価格99,999円"], displayedCourse));
  const before = Date.now();
  const pages = await loadDirectPages(officialUrl, selectedTabelog, browser.get, [], renderer);
  assert.deepEqual(browser.calls, [courseUrl]);
  assert.deepEqual(direct.calls.sort(), [officialUrl, storeUrl, courseUrl].sort());
  const page = pages.find(item => item.kind === "tabelog-courses");
  const receipt = directPageReceipts(pages).find(item => item.kind === "tabelog-courses");
  assert.equal(page?.status, "retrieved");
  assert.equal(page?.method, "browser");
  assert.equal(page?.url, courseUrl);
  assert.equal(page?.title, browserPageTitle, "a nonvisible document title works with empty provider metadata");
  assert.match(page?.text ?? "", /全6品[\s\S]*全8品[\s\S]*8,800円[\s\S]*2名様から/);
  assert.doesNotMatch(page?.text ?? "", /99,999円/);
  const checkedAt = Date.parse(page?.retrievedAt ?? "");
  assert.ok(before <= checkedAt && checkedAt <= Date.now());
  assert.equal(receipt?.retrievedAt, page?.retrievedAt);
  assert.equal(receipt?.method, "browser");
  assert.ok(receipt && !("text" in receipt));
  const evidence = directPageEvidence(pages);
  assert.match(evidence, /"method":"browser"/);
  assert.ok(evidence.includes(`"url":"${courseUrl}"`) && evidence.includes(`"retrievedAt":"${page?.retrievedAt}"`));
  assert.ok(pages.filter(item => item.kind !== "tabelog-courses").every(item => item.status === "retrieved" && item.method !== "browser"));
});

Deno.test("unsupported or unselected URLs never start a browser search", async () => {
  const direct = directFetch({ [officialUrl]: officialPage });
  const browser = browserFetch(direct, () => { throw new Error("browser must not be called"); });
  const unknown = await loadDirectPages("https://example.test/", [{ id: "tabelog", url: "https://example.test/" }], browser.get, [], renderer);
  const unselected = await loadDirectPages(officialUrl, [{ id: "custom-reference", url: courseUrl }], browser.get, [], renderer);
  assert.ok(unknown.every(item => item.status === "search_only"));
  assert.deepEqual(unselected.map(item => item.kind), ["official"]);
  assert.deepEqual(direct.calls, [officialUrl]);
  assert.deepEqual(browser.calls, []);
});

Deno.test("browser fallback keeps the final validated official alias and a visible heading when its document title is empty", async () => {
  const direct = directFetch({ [officialUrl]: () => new Response(null, { status: 503 }) });
  const browser = browserFetch(direct, () => renderedPage(officialAlias, "body", [],
    browserPageTitle + "\n営業時間は18時から22時です。火曜日は定休日です。貸切は人数とご予算に応じてご相談ください。ご予約は店舗にお問い合わせください。",
    [{ url: officialUrl, status: 301, headers: { location: officialAlias } }], "h1"));
  const [page] = await loadDirectPages(officialUrl, [], browser.get, [], renderer);
  assert.deepEqual(browser.calls, [officialUrl]);
  assert.equal(page.status, "retrieved");
  assert.equal(page.method, "browser");
  assert.equal(page.url, officialAlias);
  assert.equal(page.title, browserPageTitle);
  assert.match(page.text ?? "", /貸切は人数とご予算に応じてご相談/);
});

Deno.test("browser fallback failures preserve the original direct failure and contribute no page evidence", async () => {
  const cases: Array<(url: string) => Response | Promise<Response>> = [
    () => renderedPage(storeUrl, ".rstdtl-course-list", [displayedCourse]),
    () => renderedPage(courseUrl.replace("13245351", "13245352"), ".rstdtl-course-list", [displayedCourse]),
    () => renderedPage(courseUrl, ".rstdtl-course-list", [displayedCourse], displayedCourse, [
      { url: courseUrl, status: 302, headers: { location: "https://example.test/other-page" } },
    ]),
    () => renderedPage(courseUrl, ".rstdtl-course-list", [displayedCourse], "ページを読み込めません"),
    ...[403, 429].map((status) => async () => {
      const page = await renderedPage(courseUrl, ".rstdtl-course-list", [displayedCourse]).json();
      return Response.json({ ...page, meta: { ...page.meta, status } });
    }),
    () => new Response(null, { status: 403 }),
    () => Promise.reject(new DOMException("test deadline", "TimeoutError")),
  ];
  for (const render of cases) {
    const direct = directFetch({ [officialUrl]: officialPage, [storeUrl]: storefrontPage, [courseUrl]: () => new Response(null, { status: 503 }) });
    const browser = browserFetch(direct, render);
    const pages = await loadDirectPages(officialUrl, selectedTabelog, browser.get, [], renderer, browserClock());
    const courses = pages.find(item => item.kind === "tabelog-courses");
    assert.deepEqual(browser.calls, [courseUrl]);
    assert.equal(courses?.status, "unavailable");
    assert.match(courses?.reason ?? "", /HTTP 503/);
    assert.match(courses?.reason ?? "", /ブラウザ/);
    assert.equal(courses?.retrievedAt, undefined);
    assert.equal(courses?.text, undefined);
    assert.doesNotMatch(directPageEvidence(pages), /全6品|test deadline|browser-test-token/);
  }
});

Deno.test("a successful browser result is reused on retry only for the same page", async () => {
  const direct = directFetch({ [officialUrl]: officialPage, [storeUrl]: storefrontPage, [courseUrl]: () => new Response(null, { status: 503 }) });
  const browser = browserFetch(direct, () => renderedPage(courseUrl, ".rstdtl-course-list", [displayedCourse]));
  const saved = await loadDirectPages(officialUrl, selectedTabelog, browser.get, [], renderer);
  const rerun = directFetch({});
  const browserRetry = browserFetch(rerun, () => { throw new Error("already retrieved"); });
  assert.deepEqual(await loadDirectPages(officialUrl, selectedTabelog, browserRetry.get, saved, renderer), saved);
  assert.deepEqual(rerun.calls, []);
  assert.deepEqual(browserRetry.calls, []);

  const changed = directFetch({ [courseUrl]: coursesPage });
  const wrongPage = saved.map(item => item.kind === "tabelog-courses" ? { ...item, url: storeUrl } : item);
  const reloaded = await loadDirectPages(officialUrl, selectedTabelog, changed.get, wrongPage, renderer);
  assert.deepEqual(changed.calls, [courseUrl]);
  assert.equal(reloaded.find(item => item.kind === "tabelog-courses")?.status, "retrieved");
  assert.notEqual(reloaded.find(item => item.kind === "tabelog-courses")?.method, "browser");
});

Deno.test("browser fallback waits until the previous response body finishes before spacing the next request", async () => {
  const unavailable = () => new Response(null, { status: 503 });
  const direct = directFetch({ [officialUrl]: officialPage, [storeUrl]: unavailable, [courseUrl]: unavailable });
  const timing = browserClock();
  const starts: number[] = [];
  let firstFinishedAt = 0;
  const readGate = Promise.withResolvers<void>();
  const firstBody = new TextEncoder().encode(await renderedStorefront().text());
  const response = new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      await readGate.promise;
      firstFinishedAt = timing.now();
      controller.enqueue(firstBody);
      controller.close();
    },
  }), { headers: { "Content-Type": "application/json" } });
  const browser = browserFetch(direct, (url) => {
    starts.push(timing.now());
    return url === storeUrl ? response : renderedPage(courseUrl, ".rstdtl-course-list", [displayedCourse]);
  });
  const load = loadDirectPages(officialUrl, selectedTabelog, browser.get, [], renderer, timing);
  try {
    // All fake direct requests settle before this turn while the browser body is still pending.
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(browser.calls, [storeUrl]);
    assert.deepEqual(timing.waits, []);
    timing.advance(16_000);
  } finally {
    readGate.resolve();
  }
  const pages = await load;
  assert.deepEqual(browser.calls, [storeUrl, courseUrl]);
  assert.deepEqual(direct.calls.sort(), [officialUrl, storeUrl, courseUrl].sort());
  assert.equal(starts[1] - firstFinishedAt, 10_100);
  assert.ok(pages.every((page) => page.status === "retrieved"));
  assert.notEqual(pages.find((page) => page.url === officialUrl)?.method, "browser");
});

Deno.test("provider 429 retries once after the greater of Retry-After and the minimum gap", async () => {
  const examples = [
    { label: "numeric delay", retryAfter: () => "17", wait: 17_000 },
    { label: "HTTP date", retryAfter: (finishedAt: number) => new Date(finishedAt + 21_000).toUTCString(), wait: 21_000 },
    { label: "below minimum", retryAfter: () => "3", wait: 10_100 },
    { label: "invalid", retryAfter: () => "invalid", wait: 10_100 },
    { label: "absent", retryAfter: () => undefined, wait: 10_100 },
  ];
  for (const { label, retryAfter, wait } of examples) {
    const direct = directFetch({ [officialUrl]: officialPage, [storeUrl]: storefrontPage, [courseUrl]: () => new Response(null, { status: 503 }) });
    const timing = browserClock();
    const starts: number[] = [];
    let firstFinishedAt = 0;
    const browser = browserFetch(direct, () => {
      starts.push(timing.now());
      timing.advance(2_000);
      if (starts.length !== 1) return renderedPage(courseUrl, ".rstdtl-course-list", [displayedCourse]);
      firstFinishedAt = timing.now();
      return browserRateLimit(retryAfter(firstFinishedAt));
    });
    const pages = await loadDirectPages(officialUrl, selectedTabelog, browser.get, [], renderer, timing);
    assert.deepEqual(browser.calls, [courseUrl, courseUrl], label);
    assert.deepEqual(direct.calls.sort(), [officialUrl, storeUrl, courseUrl].sort(), label);
    assert.equal(starts[1] - firstFinishedAt, wait, label);
    const course = pages.find((page) => page.url === courseUrl);
    assert.equal(course?.method, "browser", label);
    assert.equal(course?.status, "retrieved", label);
    assert.match(course?.text ?? "", /全6品[\s\S]*全8品/, label);
  }
});

Deno.test("repeated browser rate limits stop after one retry and retain the direct failure", async () => {
  const direct = directFetch({ [officialUrl]: officialPage, [storeUrl]: storefrontPage, [courseUrl]: () => new Response(null, { status: 503 }) });
  const timing = browserClock();
  const browser = browserFetch(direct, () => new Response(null, { status: 429 }));
  const pages = await loadDirectPages(officialUrl, selectedTabelog, browser.get, [], renderer, timing);
  assert.deepEqual(browser.calls, [courseUrl, courseUrl]);
  assert.deepEqual(timing.waits, [10_100]);
  const course = pages.find((page) => page.url === courseUrl);
  assert.equal(course?.status, "unavailable");
  assert.match(course?.reason ?? "", /HTTP 503/);
  assert.match(course?.reason ?? "", /HTTP 429/);
  assert.equal(course?.text, undefined);
});

Deno.test("a retry delay past the remaining budget also stops later browser pages", async () => {
  const unavailable = () => new Response(null, { status: 503 });
  const direct = directFetch({ [officialUrl]: officialPage, [storeUrl]: unavailable, [courseUrl]: unavailable });
  const timing = browserClock();
  let attempts = 0;
  const browser = browserFetch(direct, () => browserRateLimit(++attempts === 1 ? undefined : "3600"));
  const pages = await loadDirectPages(officialUrl, selectedTabelog, browser.get, [], renderer, timing);
  assert.deepEqual(browser.calls, [storeUrl, storeUrl]);
  assert.deepEqual(timing.waits, [10_100]);
  assert.equal(pages.find((page) => page.url === officialUrl)?.status, "retrieved");
  for (const page of pages.filter((page) => page.url !== officialUrl)) {
    assert.equal(page.status, "unavailable");
    assert.match(page.reason ?? "", /HTTP 503/);
    assert.match(page.reason ?? "", /ブラウザ/);
    assert.equal(page.text, undefined);
  }
});

Deno.test("a provider daily browser-time quota skips retries and remaining browser pages", async () => {
  const unavailable = () => new Response(null, { status: 503 });
  const direct = directFetch({ [officialUrl]: officialPage, [storeUrl]: unavailable, [courseUrl]: unavailable });
  const timing = browserClock();
  const browser = browserFetch(direct, () => browserRateLimit(undefined, "Browser time limit exceeded for today"));
  const pages = await loadDirectPages(officialUrl, selectedTabelog, browser.get, [], renderer, timing);
  assert.deepEqual(browser.calls, [storeUrl]);
  assert.deepEqual(timing.waits, []);
  assert.equal(pages.find((page) => page.url === officialUrl)?.status, "retrieved");
  for (const page of pages.filter((page) => page.url !== officialUrl)) {
    assert.equal(page.status, "unavailable");
    assert.match(page.reason ?? "", /HTTP 503/);
    assert.match(page.reason ?? "", /上限|利用枠/);
    assert.equal(page.text, undefined);
  }
});

function gourmetDatabase() {
  const outputs: any[] = [];
  const checkpoints: any[] = [];
  const costReservations: any[] = [];
  const db = {
    from(table: string) {
      assert.equal(table, "restaurant_insight_cost_events");
      return {
        insert: async (row: unknown) => { costReservations.push(row); return { error: null }; },
        update: () => ({ eq: () => ({ eq: async () => ({ error: null }) }) }),
      };
    },
    async rpc(method: string, args: unknown) {
      if (method === "restaurant_insight_checkpoint_job") checkpoints.push(args);
      if (method === "restaurant_insight_finish_job") outputs.push(args);
      return { data: true, error: null };
    },
  };
  return { db, checkpoints, outputs, costReservations };
}

for (const phase of ["reservation", "scrape", "settlement"] as const) {
  Deno.test(`Firecrawl deadline during ${phase} lets the gourmet worker finish without late work`, async () => {
    const settings = { FIRECRAWL_API_KEY: "fixture", RESTAURANT_FIRECRAWL_PILOT_ENABLED: "true",
      RESTAURANT_BROWSER_ACCOUNT_ID: "", RESTAURANT_BROWSER_API_TOKEN: "", GEMINI_API_KEY: "fixture" };
    const previousEnv = Object.keys(settings).map(key => [key, Deno.env.get(key)] as const);
    const originalFetch = globalThis.fetch, originalSetTimeout = globalThis.setTimeout;
    const direct = directFetch({});
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const events: string[] = [];
    const { db, checkpoints, outputs } = gourmetDatabase();
    const costId = "774f8b85-e6bc-4d2e-9bf7-85a933edb517";
    let phaseSignal: AbortSignal | null | undefined;
    let runDeadline: (() => void) | undefined;
    let worker: Promise<void> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const hold = async (name: string, init?: RequestInit) => {
      events.push(name);
      if (name === phase) {
        phaseSignal = init?.signal;
        entered.resolve();
        // Deliberately ignore abort, as a stuck transport or late response can.
        await release.promise;
      }
    };
    const sdk = createClient("https://postgrest.invalid", "fixture-role", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async (target, init) => {
        const path = new URL(String(target)).pathname;
        if (path.endsWith("/rpc/restaurant_insight_reserve_firecrawl") && init?.method === "POST") {
          await hold("reservation", init);
          return Response.json(costId);
        }
        assert.equal(path, "/rest/v1/restaurant_insight_cost_events");
        assert.equal(init?.method, "PATCH");
        await hold("settlement", init);
        return new Response(null, { status: 204 });
      } },
    });
    const workerDb = {
      ...db,
      rpc(method: string, args: Record<string, unknown>) {
        return method === "restaurant_insight_reserve_firecrawl" ? sdk.rpc(method, args) : db.rpc(method, args);
      },
      from(table: string) {
        return { ...db.from(table), update: (row: any) => row.provider === "Firecrawl"
          ? sdk.from(table).update(row) : db.from(table).update() };
      },
    };
    try {
      for (const [key, value] of Object.entries(settings)) Deno.env.set(key, value);
      globalThis.setTimeout = ((callback: () => void, delay?: number) => {
        if (delay !== undefined && delay >= 9_990 && delay <= 10_000) {
          runDeadline = callback;
          // Give production a real timer handle so its cleanup still runs.
          return originalSetTimeout(callback, 10_000);
        }
        return originalSetTimeout(callback, delay);
      }) as typeof setTimeout;
      globalThis.fetch = async (target, init) => {
        const hostname = new URL(String(target)).hostname;
        if (hostname === "api.firecrawl.dev") {
          await hold("scrape", init);
          return Response.json({ success: true, data: { rawHtml: await officialPage().text(), metadata: {
            url: officialUrl, sourceURL: officialUrl, statusCode: 200, contentType: "text/html", creditsUsed: 1,
          } } });
        }
        if (hostname !== "generativelanguage.googleapis.com") return direct.get(target, init);
        events.push("gemini");
        return Response.json({ candidates: [{ content: { parts: [{ text: "媒体調査完了\n<MENU_INVENTORY>[]</MENU_INVENTORY>" }] },
          finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 } });
      };
      worker = executeJob(workerDb, { id: "job", job_key: "gourmet", lease_token: "lease", attempts: 1, output: {} },
        { id: "run", user_id: "owner", input: { storeName: "BistroCAVACAVA", storeUrl: officialUrl, selectedSites: [] } });
      await Promise.race([entered.promise, worker.then(() => assert.fail(`worker finished before ${phase} started`))]);
      runDeadline?.();
      const finished = await Promise.race([
        worker.then(() => true), new Promise<boolean>(resolve => { watchdog = originalSetTimeout(() => resolve(false), 150); }),
      ]);
      assert.equal(finished, true, `gourmet worker blocked by a late ${phase} response`);
      assert.equal(phaseSignal?.aborted, true, `deadline must abort the ${phase} fetch`);
      assert.equal(outputs[0].p_error, null);
      const receipt = checkpoints.find(row => row.p_output.directPages)?.p_output.directPages[0];
      assert.equal(receipt.status, "unavailable");
      assert.equal(receipt.text, undefined);
    } finally {
      clearTimeout(watchdog);
      release.resolve();
      await worker;
      // Drain the late response through the SDK and worker continuations.
      await new Promise(resolve => originalSetTimeout(resolve, 0));
      globalThis.fetch = originalFetch;
      globalThis.setTimeout = originalSetTimeout;
      for (const [key, value] of previousEnv) value === undefined ? Deno.env.delete(key) : Deno.env.set(key, value);
    }
    const phases = ["reservation", "scrape", "settlement"];
    assert.deepEqual(events, [...phases.slice(0, phases.indexOf(phase) + 1), "gemini"]);
  });
}

for (const mode of ["measured", "no count", "transport unknown", "settlement failed", "extractor exception", "retry", "disabled", "no key"] as const) {
  Deno.test(`Firecrawl worker ${mode}: metering and evidence`, async () => {
    const previousFetch = globalThis.fetch;
    const settings = { FIRECRAWL_API_KEY: mode === "no key" ? " " : "fixture", RESTAURANT_FIRECRAWL_PILOT_ENABLED: mode === "disabled" ? "false" : "true",
      RESTAURANT_BROWSER_ACCOUNT_ID: "", RESTAURANT_BROWSER_API_TOKEN: "", GEMINI_API_KEY: "fixture" };
    const previousEnv = Object.keys(settings).map(key => [key, Deno.env.get(key)] as const);
    const { db, checkpoints, outputs } = gourmetDatabase();
    const dispatches: string[] = [], measurements: any[] = [];
    const costId = "774f8b85-e6bc-4d2e-9bf7-85a933edb517";
    const workerDb = {
      ...db,
      rpc(method: string, args: unknown) {
        if (method !== "restaurant_insight_reserve_firecrawl") return db.rpc(method, args);
        return { abortSignal: async () => {
          assert.deepEqual(args, { p_job_id: "job", p_lease_token: "lease" });
          dispatches.push("reserve");
          return { data: mode === "retry" ? null : costId, error: null };
        } };
      },
      from(table: string) {
        return { ...db.from(table), update: (row: any) => row.provider !== "Firecrawl" ? db.from(table).update() :
          ({ eq: (field: string, id: string) => ({ eq: (ownerField: string, owner: string) => ({ abortSignal: async () => {
            assert.equal(field, "id");
            assert.equal(id, costId);
            assert.equal(ownerField, "user_id");
            assert.equal(owner, "owner");
            measurements.push(row);
            return { error: mode === "settlement failed" ? { message: "unavailable" } : null };
          } }) }) }) };
      },
    };
    const direct = directFetch({});
    const extractorTitle = "Firecrawl extractor fault fixture";
    const cheerio = Object.getPrototypeOf(load("").fn);
    const originalText = cheerio.text as () => string;
    let extractorFaults = 0;
    try {
      for (const [key, value] of Object.entries(settings)) Deno.env.set(key, value);
      if (mode === "extractor exception") {
        cheerio.text = function () {
          const text = originalText.call(this);
          if (text === extractorTitle) {
            extractorFaults++;
            throw new Error("injected Cheerio extraction failure");
          }
          return text;
        };
      }
      globalThis.fetch = async (target, init) => {
        const url = new URL(String(target));
        if (url.hostname === "api.firecrawl.dev") {
          dispatches.push("fetch");
          assert.equal(url.href, "https://api.firecrawl.dev/v2/scrape");
          assert.equal(init?.redirect, "error");
          const body = JSON.parse(String(init?.body));
          assert.equal(body.url, officialUrl);
          assert.deepEqual(body.formats, ["rawHtml"]);
          assert.deepEqual(body.parsers, []);
          assert.equal(body.proxy, "basic");
          assert.equal(new Headers(init?.headers).has("cookie"), false);
          if (mode === "transport unknown") throw new TypeError("test transport drop");
          const html = mode === "extractor exception" ? htmlResponse("", extractorTitle) : officialPage();
          return Response.json({ success: true, data: { rawHtml: await html.text(), metadata: {
            url: officialUrl, sourceURL: officialUrl, statusCode: 200, contentType: "text/html; charset=utf-8",
            ...(mode === "no count" ? {} : { creditsUsed: 1 }),
          } } });
        }
        if (url.hostname !== "generativelanguage.googleapis.com") return direct.get(target, init);
        dispatches.push("gemini");
        return Response.json({ candidates: [{ content: { parts: [{ text: "媒体調査完了\n<MENU_INVENTORY>[]</MENU_INVENTORY>" }] },
          finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 } });
      };
      await executeJob(workerDb, { id: "job", job_key: "gourmet", lease_token: "lease", attempts: 1, output: {} },
        { id: "run", user_id: "owner", input: { storeName: "BistroCAVACAVA", storeUrl: officialUrl, selectedSites: [] } });
      const enabled = mode !== "disabled" && mode !== "no key";
      const sent = enabled && mode !== "retry";
      if (mode === "extractor exception") assert.equal(extractorFaults, 1);
      assert.deepEqual(dispatches, !enabled ? ["gemini"] : sent ? ["reserve", "fetch", "gemini"] : ["reserve", "gemini"]);
      assert.equal(outputs[0].p_error, null);
      const page = checkpoints.find(row => row.p_output.directPages)?.p_output.directPages[0];
      const isEvidence = mode === "measured" || mode === "no count";
      assert.equal(page.status, isEvidence ? "retrieved" : "unavailable");
      if (isEvidence) assert.equal(page.method, "firecrawl");
      else {
        assert.equal(page.method, undefined);
        assert.equal(page.text, undefined);
        assert.equal(page.reason, "ページがHTTP 404を返しました");
      }
      assert.equal(measurements.length, sent ? 1 : 0);
      if (sent) {
        assert.equal(measurements[0].usage.firecrawl_credits, mode === "no count" || mode === "transport unknown" ? null : 1);
        assert.equal(measurements[0].list_price_usd, null);
        assert.equal(measurements[0].request_status, mode === "transport unknown" ? "unknown" : "succeeded");
      }
    } finally {
      if (mode === "extractor exception") cheerio.text = originalText;
      globalThis.fetch = previousFetch;
      for (const [key, value] of previousEnv) value === undefined ? Deno.env.delete(key) : Deno.env.set(key, value);
    }
  });
}

Deno.test("the gourmet worker supplies original page text to Gemini and preserves verified direct sources for synthesis", async () => {
  const previousFetch = globalThis.fetch;
  const previousKey = Deno.env.get("GEMINI_API_KEY");
  const { db, checkpoints, outputs, costReservations } = gourmetDatabase();
  const { calls, get } = directFetch({
    [officialUrl]: officialPage,
    [storeUrl]: () => new Response("取得できません", { status: 403 }),
    [courseUrl]: () => coursesPage([courseDetailUrl]),
    [courseDetailUrl]: courseDetailPage,
  });
  const requests: any[] = [];
  const input = {
    storeName: "BistroCAVACAVA", storeUrl: officialUrl, groupName: null, selectedSites: selectedTabelog,
    researchFocus: "貸切条件とコース品数の差を確認する",
  };
  const searchSource = "https://tabelog.com/tokyo/A1309/A130903/13245351/dtlmenu/";
  globalThis.fetch = async (target, options) => {
    const url = new URL(String(target));
    if (url.hostname !== "generativelanguage.googleapis.com") return get(target, options);
    assert.equal(options?.method, "POST");
    assert.equal(new Headers(options?.headers).get("x-goog-api-key"), "test-key-only");
    assert.match(checkpoints[0]?.p_output?.directPages?.find((page: any) => page.kind === "tabelog-courses")?.text ?? "", /全6品[\s\S]*全8品/);
    assert.match(checkpoints[0]?.p_output?.directPages?.find((page: any) => page.kind === "tabelog-course-detail")?.text ?? "", /詳細ページ専用の記録/);
    requests.push(JSON.parse(String(options?.body)));
    return Response.json({
      candidates: [{
        content: { parts: [{ text: `媒体調査は完了しました。照合候補: ${storeUrl}\n<MENU_INVENTORY>[]</MENU_INVENTORY>` }] },
        finishReason: "STOP",
        groundingMetadata: { groundingChunks: [{ web: { uri: searchSource } }] },
      }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
    });
  };
  Deno.env.set("GEMINI_API_KEY", "test-key-only");
  try {
    await executeJob(db, {
      id: "gourmet-job", job_key: "gourmet", lease_token: "worker-lease", attempts: 1, max_attempts: 3, output: {},
    }, { id: "run-id", user_id: "owner-id", input });
    assert.equal(outputs.length, 1);
    assert.equal(outputs[0].p_error, null);
    const agent = outputs[0].p_output;
    assert.equal(agent.status, "done");
    assert.deepEqual(calls.sort(), [officialUrl, storeUrl, courseUrl, courseDetailUrl].sort());
    assert.equal(requests.length, 1);
    const payload = requests[0];
    assert.deepEqual(payload.tools, [{ google_search: {} }]);
    assert.equal(payload.generationConfig.maxOutputTokens, 32_768);
    const prompt = payload.contents.flatMap((content: any) => content.parts).map((part: any) => part.text).join("\n");
    assert.match(prompt, /指定ページから取得した本文/);
    assert.match(prompt, /貸切は人数とご予算に応じてご相談/);
    assert.match(prompt, /Bコース 全6品[\s\S]*全8品/);
    assert.match(prompt, /コース内容：詳細ページ専用の記録/);
    assert.doesNotMatch(prompt, /取得できません|本文として渡さないスクリプト/);
    assert.equal(costReservations.length, 1);
    assert.equal(costReservations[0].operation, "gourmet_research");
    assert.equal(costReservations[0].provider, "Google Gemini");
    assert.deepEqual([...agent.sources].sort(), [officialUrl, courseUrl, courseDetailUrl, searchSource].sort());
    assert.equal(agent.directPages.find((page: any) => page.kind === "tabelog-store")?.status, "unavailable");
    assert.match(agent.directPages.find((page: any) => page.kind === "tabelog-courses")?.text ?? "", /全6品[\s\S]*全8品/);
    const synthesis = buildSynthesisPrompt(input, [agent]);
    assert.match(synthesis, /Bコース 全6品[\s\S]*全8品/);
    assert.match(synthesis, /コース内容：詳細ページ専用の記録/);
    assert.match(synthesis, /貸切は人数とご予算に応じてご相談/);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) Deno.env.delete("GEMINI_API_KEY");
    else Deno.env.set("GEMINI_API_KEY", previousKey);
  }
});

for (const phase of ["first send", "429 cooldown"]) for (const failure of ["cancelled", "RPC error"]) {
  Deno.test(`gourmet browser lease: ${failure} at ${phase} prevents dispatch`, async () => {
    const previousFetch = globalThis.fetch, previousTimeout = globalThis.setTimeout;
    const settings = { RESTAURANT_BROWSER_ACCOUNT_ID: renderer.accountId, RESTAURANT_BROWSER_API_TOKEN: renderer.token, GEMINI_API_KEY: "test-key" };
    const saved = Object.keys(settings).map(key => [key, Deno.env.get(key)] as const);
    const { db, costReservations, outputs } = gourmetDatabase();
    const direct = directFetch({ [officialUrl]: () => new Response(null, { status: 503 }) });
    const browser = browserFetch(direct, () => phase === "429 cooldown" ? browserRateLimit("17") : new Response(null, { status: 503 }));
    let stopped = phase === "first send";
    const checks: unknown[] = [];
    const workerDb = { ...db, async rpc(method: string, args: unknown) {
      if (method === "restaurant_insight_checkpoint_job") {
        checks.push(args);
        if (stopped) return failure === "cancelled" ? { data: false, error: null } : { data: null, error: { message: "checkpoint failed" } };
      }
      return db.rpc(method, args);
    } };
    try {
      for (const [key, value] of Object.entries(settings)) Deno.env.set(key, value);
      globalThis.fetch = browser.get;
      globalThis.setTimeout = ((callback: () => void, ms: number) => {
        if (ms > 0 && ms <= 17_000 && browser.calls.length) return previousTimeout(() => { stopped = true; callback(); }, 0);
        return previousTimeout(callback, ms);
      }) as typeof setTimeout;
      await executeJob(workerDb, { id: "job", job_key: "gourmet", lease_token: "lease", attempts: 1, output: {} }, {
        id: "run", user_id: "owner", input: { storeName: "BistroCAVACAVA", storeUrl: officialUrl, selectedSites: [] },
      });
      assert.deepEqual(browser.calls, phase === "first send" ? [] : [officialUrl]);
      assert.deepEqual(direct.calls, [officialUrl]);
      assert.deepEqual(checks, Array(browser.calls.length + 1).fill({ p_job_id: "job", p_lease_token: "lease", p_output: {} }));
      assert.match(outputs[0].p_error, failure === "cancelled" ? /実行枠/ : /checkpoint failed/);
      assert.equal(costReservations.length, 0);
    } finally {
      globalThis.fetch = previousFetch;
      globalThis.setTimeout = previousTimeout;
      for (const [key, value] of saved) value === undefined ? Deno.env.delete(key) : Deno.env.set(key, value);
    }
  });
}

Deno.test("the gourmet worker checkpoints browser evidence before sending its text, URL, and time to Gemini", async () => {
  const previousFetch = globalThis.fetch;
  const testEnv = {
    GEMINI_API_KEY: "test-gemini-key",
    RESTAURANT_BROWSER_ACCOUNT_ID: renderer.accountId,
    RESTAURANT_BROWSER_API_TOKEN: renderer.token,
  };
  const savedEnv = Object.keys(testEnv).map(name => [name, Deno.env.get(name)] as const);
  const { db, checkpoints, outputs } = gourmetDatabase();
  const direct = directFetch({ [officialUrl]: officialPage, [storeUrl]: () => new Response(null, { status: 503 }), [courseUrl]: coursesPage });
  const browser = browserFetch(direct, renderedStorefront);
  const input = { storeName: "BistroCAVACAVA", storeUrl: officialUrl, groupName: null, selectedSites: selectedTabelog };
  const requests: string[] = [];
  globalThis.fetch = async (target, options) => {
    const url = new URL(String(target));
    if (url.hostname !== "generativelanguage.googleapis.com") return browser.get(target, options);
    assert.equal(new Headers(options?.headers).get("x-goog-api-key"), testEnv.GEMINI_API_KEY);
    assert.equal(new Headers(options?.headers).has("authorization"), false);
    assert.deepEqual(checkpoints[0]?.p_output, {});
    const checkpointed = checkpoints[1]?.p_output?.directPages?.find((page: { kind: string }) => page.kind === "tabelog-store");
    assert.equal(checkpointed?.method, "browser");
    assert.match(checkpointed?.text ?? "", /貸切[\s：:]*不可/);
    const payload = JSON.parse(String(options?.body));
    const prompt = payload.contents.flatMap((content: { parts: { text: string }[] }) => content.parts).map((part: { text: string }) => part.text).join("\n");
    assert.match(prompt, /指定ページから取得した本文/);
    assert.ok(prompt.includes(`"url":"${storeUrl}"`) && prompt.includes(`"retrievedAt":"${checkpointed.retrievedAt}"`));
    assert.ok(prompt.includes('"method":"browser"') && prompt.includes("貸切") && prompt.includes("不可"));
    assert.ok(!prompt.includes(renderer.token));
    requests.push(prompt);
    return Response.json({
      candidates: [{
        content: { parts: [{ text: "媒体調査は完了しました。\n<MENU_INVENTORY>[]</MENU_INVENTORY>" }] },
        finishReason: "STOP",
      }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
    });
  };
  try {
    for (const [name, value] of Object.entries(testEnv)) Deno.env.set(name, value);
    await executeJob(db, {
      id: "gourmet-job", job_key: "gourmet", lease_token: "worker-lease", attempts: 1, max_attempts: 3, output: {},
    }, { id: "run-id", user_id: "owner-id", input });
    assert.deepEqual(browser.calls, [storeUrl]);
    assert.equal(requests.length, 1);
    assert.equal(outputs.length, 1);
    assert.equal(outputs[0].p_error, null);
    const agent = outputs[0].p_output;
    assert.equal(agent.status, "done");
    assert.ok(agent.sources.includes(storeUrl));
    const synthesis = buildSynthesisPrompt(input, [agent]);
    assert.match(synthesis, /"method":"browser"/);
    assert.match(synthesis, /貸切[\s\S]*不可/);
  } finally {
    globalThis.fetch = previousFetch;
    for (const [name, value] of savedEnv) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
});

Deno.test("Gemini menu IDs can refer only to retrieved pages in the same request", async () => {
  const priorKey = Deno.env.get("GEMINI_API_KEY"), priorFetch = globalThis.fetch;
  Deno.env.set("GEMINI_API_KEY", "test-only");
  const { db, costReservations } = gourmetDatabase();
  const retrievedAt = "2026-11-02T09:00:00.000Z";
  const note = "M1、M2は品数と曜日条件が異なる。詳細の価格を優先する。";
  const selected = [
    { kind: "tabelog-store", status: "unavailable", url: storeUrl },
    { kind: "tabelog-courses", status: "retrieved", url: courseUrl, text: "一覧の条件", retrievedAt, courseDetailUrls: [courseDetailUrl] },
    { kind: "official", status: "retrieved", url: officialUrl, text: "日時なし" },
    { kind: "tabelog-course-detail", status: "retrieved", url: courseDetailUrl, text: "コース詳細", retrievedAt },
  ] as const;
  const expected = structuredClone(selected);
  const requests: any[] = [];
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const rows = [["平日", "6,600円", "2名から", "食べログ", "P1"],
      ["週末", "8,800円", "4名から", "食べログ", requests.length === 1 ? "P2" : "P3"]];
    return Response.json({ candidates: [{ content: { parts: [{ text: note + "\n<MENU_INVENTORY>" + JSON.stringify(rows) + "</MENU_INVENTORY>" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 30 } });
  };
  try {
    const prompt = buildResearchPrompts({ storeName: "例", storeUrl: officialUrl, selectedSites: selectedTabelog }).gourmet;
    const send = () => geminiResearch(prompt, { costDb: db, userId: "owner", operation: "gourmet_research" },
      selected.map(page => ({ ...page, courseDetailUrls: "courseDetailUrls" in page ? [...page.courseDetailUrls] : undefined })));
    const result = await send();
    assert.equal(requests.length, 1);
    const body = requests[0];
    const text = body.contents[0].parts[0].text;
    assert.deepEqual(body.tools, [{ google_search: {} }]);
    assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "medium");
    assert.equal(body.generationConfig.maxOutputTokens, 32768);
    assert.match(text, /各々個別検索/);
    assert.match(text, /商品比較表は末尾の台帳から復元/);
    assert.deepEqual(text.match(/"pageId":"P\d+"/g), ['"pageId":"P1"', '"pageId":"P2"']);
    assert.deepEqual(result.menuInventory?.map(item => [item.id, item.source]), [["M1", courseUrl], ["M2", courseDetailUrl]]);
    assert.equal(result.text, note);
    assert.deepEqual(result.sources, [courseUrl, courseDetailUrl]);
    assert.deepEqual(selected, expected);
    assert.equal(costReservations.length, 1);
    const invalid = await send();
    assert.equal(invalid.status, "error");
    assert.equal(invalid.menuInventory, undefined);
    assert.deepEqual(invalid.sources, [courseUrl, courseDetailUrl]);
    assert.deepEqual(requests[0], requests[1]);
  } finally {
    globalThis.fetch = priorFetch;
    if (priorKey === undefined) Deno.env.delete("GEMINI_API_KEY"); else Deno.env.set("GEMINI_API_KEY", priorKey);
  }
});

Deno.test("shared course paragraphs round-trip verbatim with every source, price and restriction", () => {
  const repeated = [
    "予約条件：前日までにお席をご予約ください。追加や人数変更の締切は曜日で異なります。",
    "遅れる場合は電話でお知らせください。当日の変更は受付時に確認します。\r",
    "注意事項： T1 という席名の指定は受け付けていません。全角　空白や \"記号\" も含みます。",
    "設備：お子様用の椅子をご用意できます。台数に限りがあるため事前にご相談ください。",
  ].join("\n");
  const pages = Array.from({ length: 6 }, (_, i) => ({
    kind: "tabelog-course-detail" as const, url: courseUrl + (123 + i), status: "retrieved" as const,
    retrievedAt: new Date(1000 * i).toISOString(), text: ["商品" + i, repeated, (3000 + i) + "円",
      i === 1 ? "二名のみ" : "二名以上", "", "末尾" + i].join("\n"),
  }));
  const original = structuredClone(pages);
  const raw = directPageEvidence(pages, new Map(pages.map((p, i) => [p, "P" + i])));
  const compact = JSON.parse(raw.split("\n").find(line => line.startsWith('{"commonText":'))!);
  assert.equal(compact.pages.length, pages.length);
  assert.ok(raw.length < JSON.stringify(pages).length);
  for (const [i, item] of compact.pages.entries()) {
    const { textParts, pageId, ...receipt } = item;
    const text = textParts.map((v: any) => typeof v === "string" ? v : compact.commonText[v.ref]).join("\n");
    assert.equal(pageId, "P" + i);
    assert.deepEqual({ ...receipt, text }, original[i]);
  }
  assert.deepEqual(pages, original);
  const short = pages.slice(0, 2).map((p, i) => ({ ...p, text: "共通部分\n料金" + i }));
  assert.ok(directPageEvidence(short).includes(JSON.stringify(short)));
  const changed = pages.map((p, i) => ({ ...p, text: p.text.split("\n").map(line => line + i).join("\n") }));
  assert.ok(directPageEvidence(changed).includes(JSON.stringify(changed)));
});
