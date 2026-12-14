import { strict as assert } from "node:assert";
import { gorpTarget, verifyGorpPage } from "../functions/restaurant-analysis/direct-pages.ts";

const root = "https://r.gnavi.co.jp/abcd00001234/";
const other = "https://r.gnavi.co.jp/abcd00009999/";
const url = "https://g123456.gorp.jp/";
const name = "鮨テスト亭";
const selected = { id: "gurunavi", url: root };
const input = { storeName: "鮨　テスト亭", selectedSites: [selected] };
const target = { url, root, name };
const description = "四季の魚と旬の食材をお楽しみいただけます。昼夜ともに二名様からご予約を承っています。".repeat(4);

Deno.test("an unambiguous Gorp home needs an independently recorded, explicitly selected Gnavi storefront", () => {
  assert.deepEqual(gorpTarget(input, [url, url], [root]), target);
  assert.equal(gorpTarget(input, [url], [other]), null);
  assert.equal(gorpTarget(input, [url], [root, url]), null);
  assert.equal(gorpTarget(input, [url], [root, url.slice(0, -1)]), null);
  assert.equal(gorpTarget(input, [url, "https://g654321.gorp.jp/"], [root]), null);
  assert.equal(gorpTarget({ ...input, storeName: "　" }, [url], [root]), null);
  for (const selectedSites of [[], [selected, selected], [{ id: "google_maps", url: root }], [{ ...selected, url: other }]]) {
    assert.equal(gorpTarget({ ...input, selectedSites }, [url], [root]), null);
  }
  for (const invalid of [root.slice(0, -1), root + "menu1/", root + "?ref=1", root.replace("https:", "http:")]) {
    const selectedSites = [{ ...selected, url: invalid }];
    assert.equal(gorpTarget({ ...input, selectedSites }, [url], [invalid]), null);
  }
});

async function check(serve: () => Response, candidate = target, expected = 1) {
  const original = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (requested, init) => {
    requests.push([init?.method, requested, init?.redirect, init?.credentials].join(" "));
    return Promise.resolve(serve());
  };
  try {
    const result = await verifyGorpPage(candidate);
    assert.deepEqual(requests, expected ? ["GET " + url + " error omit"] : []);
    return result;
  } finally { globalThis.fetch = original; }
}

Deno.test("non-store hosts, rewritten paths and malformed targets never dispatch a request", async () => {
  for (const invalid of [url + "menu", url + "#menu", url + "?ref=1", url.slice(0, -1), url.replace("https:", "http:"),
    url.replace("g123456", "foo.g123456"), url.replace("g123456", "g12-3456"), url.replace(".jp/", ".jp.invalid/"),
    url.replace(".jp/", ".jp@invalid.example/"), url.replace(".jp/", ".jp:443/"), url.replace("g123456.", ""),
    url.replace("g123456", "www")]) {
    assert.equal(gorpTarget(input, [invalid], [root]), null);
    assert.equal(await check(() => new Response(), { ...target, url: invalid }, 0), null);
  }
  assert.equal(await check(() => new Response(), { ...target, root: root + "#top" }, 0), null);
});

function model() {
  const shop = { "@type": "Restaurant", url, name, sameAs: [root.slice(0, -1)] };
  return {
    meta: { og_url: url, og_site_name: name, title: "鮨 テスト亭 - 鮨と日本酒" },
    data_attribute: { json_ld: JSON.stringify({ "@graph": [shop] }) },
    header: { shop_name: name }, footer: { url, shop_name: name, is_preview: false },
    reserve_calendar: { shoptop_url: root.slice(6, -1) },
    menu: { recommend: { list: [{ name: "お昼のコース", price: "7000円（税込）" }] },
      ranking: { list: [{ name: "お昼のコース（飲物付）", price: "9000円（税込）" }] } },
    information: { regular_open: description },
  };
}

Deno.test("official JSON uses the reservation link and Restaurant identity and preserves distinct menu prices", async () => {
  const receipt = await check(() => Response.json(model()));
  assert.ok(receipt && Number.isFinite(Date.parse(receipt.retrievedAt)));
  assert.deepEqual(receipt, { url, root, kind: "gnavi_official", title: model().meta.title,
    text: "お昼のコース 7000円（税込）\nお昼のコース（飲物付） 9000円（税込）\n" + description, retrievedAt: receipt.retrievedAt });
  const change: ((m: ReturnType<typeof model>) => void)[] = [
    m => m.meta.og_url = root, m => m.footer.is_preview = true, m => m.header.shop_name += "別館",
    m => m.meta.title = "別店舗 - " + name, m => m.reserve_calendar.shoptop_url = other,
    m => m.reserve_calendar.shoptop_url = root + "menu/",
    m => m.data_attribute.json_ld = m.data_attribute.json_ld.replace("abcd00001234", "abcd00009999"),
    m => m.data_attribute.json_ld = "{}", m => m.information.regular_open = "",
    m => { m.menu.recommend.list = []; m.menu.ranking.list = []; },
  ];
  for (const mutate of change) {
    const invalid = model();
    mutate(invalid);
    assert.equal(await check(() => Response.json(invalid)), null, String(mutate));
  }
});

const html = '<html><head><title>鮨 テスト亭 - お品書き</title><link rel="canonical" href="' + url +
  '"></head><body><h1>鮨 テスト亭</h1><main>' + description + '</main><a href="' + root + '">お店のご案内</a></body></html>';
const page = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

Deno.test("HTML needs a real storefront link, matching identity and readable body, with no redirects", async () => {
  const receipt = await check(() => page(html));
  assert.ok(receipt?.text.includes(description) && receipt.kind === "gnavi_official");
  for (const invalid of [html.replace(root, other), html.replace(root, root + "?ref=1"), html.replace(url, root),
    html.replace("<a ", "<a data-"), html.replace("<a ", "<template><a ").replace("</a>", "</a></template>"),
    html.replace("</body>", '<a href="' + other + '">別店舗</a></body>'),
    html.replace("</h1>", "別館</h1>"), html.replace(description, ""), html.replace("<head>", '<head><base href="' + root + '">'),
    html.replace("<head>", '<head><meta http-equiv="Refresh" content="0;url=' + other + '">')]) {
    assert.equal(await check(() => page(invalid)), null);
  }
  assert.equal(await check(() => Response.redirect(other, 302)), null);
  assert.equal(await check(() => new Response(html)), null);
  assert.equal(await check(() => page(html + "x".repeat(1024 * 1024))), null);
  assert.equal(await check(() => { throw new Error("network interruption"); }), null);
});
