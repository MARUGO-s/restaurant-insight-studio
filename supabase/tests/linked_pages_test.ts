import { strict as assert } from "node:assert";
import { linkedPageTargets, verifyLinkedPages } from "../functions/restaurant-analysis/direct-pages.ts";

const gnavi = "https://r.gnavi.co.jp/abcd00001234/";
const other = "https://r.gnavi.co.jp/abcd00009999/";
const hitosara = "https://hitosara.com/0000123456/";
const menu = gnavi + "menu3/", room = gnavi + "equipment/koshitsu/", food = hitosara + "food.html";
const sites = [{ id: "gurunavi", url: "" }, { id: "hitosara", url: hitosara }];

Deno.test("linked pages require a recorded store and matching selected site, with exact URL boundaries", () => {
  assert.deepEqual(linkedPageTargets([menu], [other], sites, "洋食テスト亭"), []);
  assert.deepEqual(linkedPageTargets([menu], [gnavi, other], sites, "洋食テスト亭"), []);
  assert.deepEqual(linkedPageTargets([menu], [gnavi, menu], sites, "洋食テスト亭"), []);
  assert.deepEqual(linkedPageTargets([menu], [gnavi], [sites[1]], "洋食テスト亭"), []);
  assert.deepEqual(linkedPageTargets([menu], [gnavi], [{ id: "gurunavi", url: other }], "洋食テスト亭"), []);
  assert.deepEqual(linkedPageTargets([food], ["https://hitosara.com/0000999999/"], sites, "洋食テスト亭"), []);
  assert.deepEqual(linkedPageTargets(Array.from({ length: 9 }, (_, i) => gnavi + "menu" + (i + 1) + "/"), [gnavi], sites, "洋食テスト亭"), []);
  for (const url of [other + "menu3/", menu + "?ref=1", menu + "#other", gnavi + "reserve/",
    menu.replace("https:", "http:"), menu.replace(".jp/", ".jp.invalid/"), menu.replace(".jp/", ".jp@fake.invalid/"),
    gnavi + "%2e%2e/abcd00001234/menu3/", hitosara + "food.html/extra"]) {
    assert.deepEqual(linkedPageTargets([url], [gnavi, hitosara], sites, "洋食テスト亭"), [], url);
  }
});

function page(canonical: string, links = "", body = "昼のコースは旬の前菜、魚料理、肉料理、デザートの四品です。個室は四名様からご利用いただけます。".repeat(6)) {
  return new Response('<html><head><title>洋食テスト亭（四谷） 料理と個室のご案内</title><link rel="canonical" href="' +
    canonical + '"></head><body><h1>洋食テスト亭</h1><nav>' + links + '</nav><main>' + body + '</main></body></html>',
    { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

async function check(urls: string[], serve: (url: string) => Response, expected: string[]) {
  const targets = linkedPageTargets(urls, [gnavi, hitosara], sites, "洋食テスト亭");
  const requests: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push([init?.method, url, init?.redirect, init?.credentials].join(" "));
    return serve(String(url));
  };
  try {
    const receipts = await verifyLinkedPages(targets);
    assert.deepEqual(requests.toSorted(), expected.map(url => "GET " + url + " error omit").toSorted());
    return receipts;
  } finally { globalThis.fetch = original; }
}

Deno.test("relative links resolve against the recorded parent and repeated citations share one fetch", async () => {
  const pages = await check([menu, room, food, menu], url => page(url,
    url === gnavi ? '<a href="./menu3/">料理</a><a href="/abcd00001234/equipment/koshitsu/">個室</a>' :
    url === hitosara ? '<a href="food.html">料理</a>' : ""), [gnavi, menu, room, hitosara, food]);
  assert.deepEqual(pages.map(p => [p.url, p.parentUrl]).sort(), [[menu, gnavi], [room, gnavi], [food, hitosara]].sort());
  for (const p of pages) {
    assert.equal(p.kind, "linked_detail");
    assert.ok(p.text.includes("昼のコース") && Number.isFinite(Date.parse(p.retrievedAt)) && Number.isFinite(Date.parse(p.parentRetrievedAt)));
  }
});

Deno.test("only direct links from a verified parent to a verified page count as evidence", async t => {
  const link = '<a href="menu3/">料理</a>';
  const wrongName = () => new Response('<html><head><title>別店舗</title><link rel="canonical" href="' + gnavi +
    '"></head><body><h1>洋食テスト亭の姉妹店</h1>' + link + "洋食テスト亭".repeat(40) + '</body></html>',
    { headers: { "Content-Type": "text/html" } });
  for (const [name, parent] of [
    ["different restaurant", wrongName],
    ["text only", () => page(gnavi, menu)],
    ["other store", () => page(gnavi, '<a href="' + other + 'menu3/">料理</a>')],
    ["alternate base", () => page(gnavi, '<base href="' + other + '">' + link)],
    ["wrong parent canonical", () => page(other, link)],
  ] as const) await t.step(name, async () => assert.deepEqual(await check([menu], parent, [gnavi]), []));
  for (const [name, detail] of [
    ["wrong detail canonical", () => page(other + "menu3/")],
    ["non-HTML content type", () => new Response(page(menu).body, { headers: { "Content-Type": "text/plain" } })],
    ["empty body", () => page(menu, "", "")],
    ["invalid HTML", () => new Response("<html><title>loading</title>", { headers: { "Content-Type": "text/html" } })],
    ["redirect", () => Response.redirect(other + "menu3/", 302)],
  ] as const) await t.step(name, async () => {
    assert.deepEqual(await check([menu], url => url === gnavi ? page(gnavi, link) : detail(), [gnavi, menu]), []);
  });
});
