// deno-lint-ignore-file require-await -- Synchronous fetch doubles must return promises.
import { strict as assert } from "node:assert";
import { handlePublicReportShare } from "../functions/restaurant-report-share/handler.ts";

const endpoint = "https://share.invalid/functions/v1/restaurant-report-share";
const token = "a".repeat(64);
const row = { storeName: "公開店", createdAt: "2026-11-30", report: "公開本文" };
const get = () =>
  new Request(endpoint, { headers: { "X-Report-Share-Token": token, "X-Report-View-Grant": "b".repeat(64) } });

Deno.test("GET preserves only renderable chart DTOs, never chart metadata", async () => {
  const sample = { label: "昼夜", value: 0, secondary: 1320.5 };
  const rows = [{ ...sample, debug: "private" }];
  const charts = [{ kind: "spend", rows, notes: "private" }, { kind: "photos", rows }, {
    kind: "scores",
    rows: [{ label: "a", value: 6 }],
  }, { kind: "topics", denominator: 3, rows: [{ label: "b", value: 2 }] }];
  const report = JSON.stringify({ keyFindings: [], detailSections: charts.map((chart) => ({ chart })) });
  const res = await handlePublicReportShare(get(), async () => ({ ...row, report }));
  const sections = JSON.parse((await res.json()).report).detailSections;
  assert.deepEqual(sections.map((s: { chart?: unknown }) => s.chart), [
    { kind: "spend", rows: [sample] },
    undefined,
    undefined,
    { kind: "topics", denominator: 3, rows: [{ label: "b", value: 2 }] },
  ]);
});

const grant = "b".repeat(64);
const requestId = "11638a90-61ff-4590-9309-fcf9d3ab499a";
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Report-Share-Token": token, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
Deno.test("malformed POST fails closed with an empty denial before lookup or other I/O", async () => {
  for (
    const body of [
      "",
      "{",
      "1",
      "[]",
      { action: "open", password: "" },
      { action: "question", question: "hello", requestId, messages: [] },
      { action: "question", question: "", requestId },
      { action: "open", password: "a".repeat(73) },
      { action: "question", question: "a".repeat(2001), requestId },
      " ".repeat(16384) + "{}",
      { action: "open", password: "x", reportId: requestId },
    ]
  ) {
    let lookup = false;
    const r = await handlePublicReportShare(post(body), async () => {
      lookup = true;
      return row;
    });
    assert.equal(r.status, 403);
    assert.equal(await r.text(), "");
    assert.equal(lookup, false);
  }
});

Deno.test("ALL links require a bound grant even to reveal store name; no legacy fallback", async () => {
  let calls = 0;
  const read = async () => {
    calls++;
    return row;
  };
  for (const url of [endpoint, endpoint + "?grant=" + grant]) {
    const r = await handlePublicReportShare(new Request(url, { headers: { "X-Report-Share-Token": token } }), read);
    assert.equal(r.status, 401);
    assert.equal(await r.text(), "");
  }
  assert.equal(calls, 0);
  for (const flag of [undefined, false, "true", true]) {
    const r = await handlePublicReportShare(get(), async () => ({ ...row, questionEnabled: flag, internal: token }));
    assert.deepEqual(await r.json(), {
      ...row,
      reportSources: [],
      ...(flag === true ? { questionEnabled: true } : {}),
    });
  }
  const revoked = await handlePublicReportShare(get(), async () => null);
  assert.equal(revoked.status, 403);
  assert.equal(await revoked.text(), "");
});

const fixtureEnv = {
  SUPABASE_URL: "https://db.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "fixture-service",
  OPENAI_API_KEY: "fixture-provider",
};
async function transports<T>(fixture: typeof fetch, fn: () => Promise<T>) {
  const old = Object.fromEntries(Object.keys(fixtureEnv).map((k) => [k, Deno.env.get(k)]));
  const original = globalThis.fetch;
  try {
    for (const [k, v] of Object.entries(fixtureEnv)) Deno.env.set(k, v);
    globalThis.fetch = fixture;
    return await fn();
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
}
Deno.test("open exchanges only the password and token; GET rechecks the exact grant via RPC", async () => {
  const pw = "fixture 入り口";
  const calls: { path: string; args: Record<string, unknown> }[] = [];
  let status = "ok";
  await transports(async (target, init) => {
    const path = new URL(String(target)).pathname, args = JSON.parse(String(init?.body));
    calls.push({ path, args });
    return Response.json(
      path.endsWith("/restaurant_insight_open_share")
        ? { status, grant, private: "omit" }
        : { ...row, questionEnabled: true },
    );
  }, async () => {
    const open = await handlePublicReportShare(post({ action: "open", password: pw }));
    assert.equal(open.status, 200);
    assert.deepEqual(await open.json(), { grant });
    assert.equal((await handlePublicReportShare(get())).status, 200);
    assert.deepEqual(calls, [{
      path: "/rest/v1/rpc/restaurant_insight_open_share",
      args: { p_token: token, p_password: pw },
    }, { path: "/rest/v1/rpc/restaurant_insight_read_open_share", args: { p_token: token, p_grant: grant } }]);
    for (const [state, code] of [["limited", 429], ["denied", 403], ["unavailable", 403], ["???", 503]] as const) {
      status = state;
      const r = await handlePublicReportShare(post({ action: "open", password: pw }));
      assert.equal(r.status, code);
      assert.equal(await r.text(), "");
    }
  });
});

const owner = "1de7a58e-cef4-4d56-a74e-6e102b6b53d4", reportId = "b56c6b41-e43a-4776-8aff-de6636f5011d";
const ask = (question = "公開された要点は？") =>
  post({ action: "question", question, requestId }, { "X-Report-View-Grant": grant });
Deno.test("reservation failures and intervening revocation/disable never dispatch", async () => {
  for (
    const [state, share, expected] of [
      [null, null, 503],
      [{ status: "denied" }, null, 403],
      [{ status: "unavailable" }, null, 503],
      [{ status: "limited" }, null, 429],
      [{ status: "duplicate" }, null, 409],
      [{ status: "ok", userId: owner }, row, 503],
      [{ status: "ok", userId: owner, reportId }, null, 403],
      [{ status: "ok", userId: owner, reportId }, row, 403],
      [{ status: "ok", userId: owner, reportId }, { ...row, report: '{"private":1}', questionEnabled: true }, 403],
    ] as const
  ) {
    const calls: string[] = [];
    await transports(async (url, init) => {
      const name = new URL(String(url)).pathname.split("/").pop()!;
      calls.push(name);
      if (name === "restaurant_insight_reserve_shared_question") {
        assert.deepEqual(JSON.parse(String(init?.body)), { p_token: token, p_grant: grant, p_request_id: requestId });
        return Response.json(state);
      }
      assert.equal(name, "restaurant_insight_read_open_share");
      return Response.json(share);
    }, async () => {
      const r = await handlePublicReportShare(ask());
      assert.equal(r.status, expected);
      assert.equal(await r.text(), "");
      assert.deepEqual(calls, [
        "restaurant_insight_reserve_shared_question",
        ...((state && "reportId" in state) ? ["restaurant_insight_read_open_share"] : []),
      ]);
    });
  }
});

const publicAnswer = "架空の回答";
const measured = {
  input_tokens: 1000,
  input_tokens_details: { cached_tokens: 200 },
  output_tokens: 100,
  output_tokens_details: { reasoning_tokens: 20 },
  total_tokens: 1100,
};
const responseFixture = {
  status: "completed",
  model: "gpt-6.1-terra",
  usage: measured,
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: publicAnswer }] }],
};
async function paidFlow(data: unknown, options: {
  providerStatus?: number; failAt?: string; report?: string; historical?: unknown[]; storedMerge?: boolean;
  historyResponse?: Response; readResponse?: Response; reserveResponse?: Response; question?: string;
} = {}) {
  const paths: string[] = [];
  const ledger: Record<string, unknown>[] = [];
  const payloads: Record<string, unknown>[] = [];
  const providerBodies: string[] = [];
  const receipt = await transports(async (target, init) => {
    const u = new URL(String(target)), payload = JSON.parse(String(init?.body)), hdr = new Headers(init?.headers);
    if (u.hostname === "api.openai.com") {
      paths.push("provider");
      payloads.push(payload);
      providerBodies.push(String(init?.body));
      assert.equal(u.href, "https://api.openai.com/v1/responses");
      assert.equal(hdr.get("authorization"), "Bearer fixture-provider");
      assert.equal(hdr.get("apikey"), null);
      assert.equal(init?.redirect, "error");
      if (options.failAt === "provider") throw Error(token);
      return Response.json(data, { status: options.providerStatus || 200 });
    }
    assert.equal(u.origin, "https://db.invalid");
    assert.equal(hdr.get("apikey"), "fixture-service");
    if (u.pathname.endsWith("/restaurant_insight_reserve_shared_question")) {
      paths.push("reserve");
      return options.reserveResponse ?? Response.json({ status: "ok", userId: owner, reportId });
    }
    if (u.pathname.endsWith("/restaurant_insight_read_open_share")) {
      paths.push("read");
      return options.readResponse ?? Response.json({
        ...row,
        report: options.report || row.report,
        questionEnabled: true,
        agents: ["private-note"],
        history: ["private-history"],
        ...(options.historical && { createdAt: "2026-12-01T00:00:00Z", merged: true }),
      });
    }
    if (u.pathname.endsWith("/restaurant_insight_question_history")) {
      assert.deepEqual(payload, { p_token: token, p_grant: grant, p_request_id: requestId });
      paths.push("historical");
      return options.historyResponse ?? Response.json(options.storedMerge || options.historical ? { status: "ok", sources: options.historical ?? [], omitted: 1 } : { status: "standalone" });
    }
    assert.equal(u.pathname, "/rest/v1/restaurant_insight_cost_events");
    const stage = init?.method === "POST" ? "start" : "finish";
    if (stage === "finish") {
      assert.equal(init?.method, "PATCH");
      assert.equal(u.searchParams.get("id"), "eq." + ledger[0].id);
      assert.equal(u.searchParams.get("user_id"), "eq." + owner);
    }
    paths.push(stage);
    ledger.push(payload);
    return options.failAt === stage
      ? new Response(token, { status: 500 })
      : options.failAt === stage + "-receipt"
      ? Response.json([])
      : Response.json([{ id: ledger[0].id }], { status: stage === "start" ? 201 : 200 });
  }, () => handlePublicReportShare(ask(options.question)));
  return { receipt, paths, payloads, ledger, providerBodies };
}

Deno.test("standalone report remains answerable despite generated merge metadata", async () => {
  const saved = JSON.stringify({keyFindings: [], keyMessage:"通常版の本文", merge:{ sourceLabel:"not authoritative" }});
  const getReceipt = await handlePublicReportShare(get(), async () => ({...row,report:saved,questionEnabled:true}));
  assert.equal(getReceipt.status,200);
  assert.equal(Object.hasOwn(await getReceipt.json(),"source"),false);
  const f = await paidFlow(responseFixture,{report:saved,historyResponse:Response.json({status:"standalone"})});
  assert.equal(f.receipt.status,200);
  assert.deepEqual(f.paths,["reserve","read","historical","start","provider","finish"]);
  assert.match(String(f.payloads[0].input),/通常版の本文/);
  assert.doesNotMatch(await f.receipt.text(),/参照できない元レポート/);
});
Deno.test("a persisted merge consults sources without a body merge marker", async () => {
  const f = await paidFlow(responseFixture,{report:JSON.stringify({keyFindings:[],keyMessage:"公開統合版"}),
    historical:[{createdAt:"2026-11-20",report:JSON.stringify({keyFindings:[],keyMessage:"元資料の確認記録"})}]});
  assert.equal(f.receipt.status,200);
  assert.match(String(f.payloads[0].input),/元資料の確認記録/);
  assert.deepEqual(f.paths,["reserve","read","historical","start","provider","finish"]);
});

Deno.test("public Q&A includes dated authorized history and prioritizes rechecked facts over obsolete actions", async () => {
  const { payloads, receipt, paths } = await paidFlow(responseFixture, {
    report: JSON.stringify({ keyFindings: [], merge: {}, detailSections: [
      { id: "unrelated", body: "長".repeat(6000) },
      { id: "prior", title: "先行指摘と再確認", body: "2026-11-30に営業時間の表記修正を確認",
        columns: ["当初", "再確認"], rows: [["2026-11-21 修正が必要", "2026-11-30 修正済み"]] },
    ] }),
    historical: [
      { createdAt: "2026-11-21T00:00:00Z", report: JSON.stringify({ keyFindings: [], keyMessage: "過去資料: 旧営業時間の修正を推奨", agents: ["private-parent-note"] }), token: "private-parent-token" },
      { createdAt: "2026-11-30T00:00:00Z", report: JSON.stringify({ keyFindings: [], keyMessage: "新しい元資料: 公式ページで修正済みを確認" }) },
    ],
  });
  assert.equal(receipt.status, 200);
  assert.deepEqual(paths, ["reserve", "read", "historical", "start", "provider", "finish"]);
  const payload = payloads[0];
  const input = String(payload.input);
  assert.match(input, /先行指摘と再確認/);
  assert.match(input, /2026-11-30 修正済み/);
  assert.match(input, /新しい元資料: 公式ページで修正済みを確認/);
  assert.match(input, /過去資料: 旧営業時間の修正を推奨/);
  assert.ok(input.indexOf("新しい元資料") < input.indexOf("過去資料"));
  assert.match(String(payload.instructions), /観測日/);
  assert.match(String(payload.instructions), /修正済み.*再提案しない/);
  assert.match(String(payload.instructions), /現状未確認/);
  assert.doesNotMatch(input, /private-parent-note|private-parent-token/);
  assert.match(await receipt.text(), /参照できない元レポート/);
});

Deno.test("a long prior chapter cannot displace the newer reconciliation", async () => {
  const { receipt, payloads } = await paidFlow(responseFixture, {
    report: JSON.stringify({ keyFindings: [], merge: {}, detailSections: [
      { id: "prior", title: "先行指摘", body: "旧".repeat(4000),
        columns: ["過去", "旧根拠"], rows: Array.from({ length: 6 }, () => ["2026-11-01 当初は要修正", "旧".repeat(400)]) },
      { id: "reconciliation", title: "再確認", body: "表示の修正を確認",
        columns: ["観測日", "結果"], rows: [["2026-11-30", "営業時間の表示は修正済み"]] },
    ] }),
    historical: [{ createdAt: "2026-11-20", report: JSON.stringify({ keyFindings: [], keyMessage: "参照済み元資料" }) }],
  });
  assert.equal(receipt.status, 200);
  const input = String(payloads[0].input);
  assert.match(input, /2026-11-30.*営業時間の表示は修正済み/);
  assert.match(input, /2026-11-01 当初は要修正/);
});

Deno.test("long comparison cells cannot erase the correction column", async () => {
  const { receipt, payloads } = await paidFlow(responseFixture, {
    report: JSON.stringify({ keyFindings: [], merge: {}, detailSections: [
      { id: "reconciliation", title: "再確認", columns: ["観測日", "旧", "比較1", "比較2", "比較3", "比較4", "比較5", "結果"],
        rows: [["2026-11-30", ...Array(6).fill("詳細".repeat(400)), "予約表示は修正済み"]] },
    ] }),
  });
  assert.equal(receipt.status, 200);
  assert.match(String(payloads[0].input), /2026-11-30.*予約表示は修正済み/);
});

Deno.test("later dated verification is retained even after six earlier comparison rows", async () => {
  const { receipt, payloads } = await paidFlow(responseFixture, {
    report: JSON.stringify({ keyFindings: [], merge: {}, detailSections: [
      { id: "reconciliation", title: "再確認", columns: ["観測日", "結果"], rows: [
        ...Array.from({ length: 7 }, () => ["2026-11-01", "古い記録"]),
        ["2026-11-30", "予約導線の修正を実確認"],
        ["不明", "確認案"],
      ] },
    ] }),
  });
  assert.equal(receipt.status, 200);
  assert.match(String(payloads[0].input), /2026-11-30.*予約導線の修正を実確認/);
});
Deno.test("planned and generic dates do not outrank the actual later check column", async () => {
  const { receipt, payloads, paths } = await paidFlow(responseFixture, {
    report: JSON.stringify({ keyFindings: [], merge: {}, detailSections: [{
      id: "reconciliation", title: "予約表記の突き合わせ",
      columns: ["媒体・欄", "再確認日", "結果", "対応予定日", "日付", "マイルストーン"],
      rows: [
        ...Array.from({ length: 6 }, (_, i) => [
          `旧観測${i}`, "2026-11-01", "予約表記に相違あり", "2026-12-20", "2026-12-21", "2026-12-22",
        ]),
        ["公式の予約欄", "2026年11月30日", "リンク差し替えを実確認", "", "", ""],
        ["無効な日付", "2026-11-31", "次回に確認予定", "", "", ""],
      ],
    }] }),
  });
  assert.equal(receipt.status, 200);
  assert.deepEqual(paths, ["reserve", "read", "historical", "start", "provider", "finish"]);
  const input = String(payloads[0].input);
  assert.match(input, /公式の予約欄.*2026年11月30日.*リンク差し替えを実確認/, "later observed row missing");
  assert.ok(input.indexOf("公式の予約欄") < input.indexOf("旧観測0"));
  assert.doesNotMatch(input, /無効な日付/);
});

Deno.test("explicitly dated evidence in core and Hermes comparison prose is ranked without a date column", async () => {
  const decoys = Array.from({ length: 6 }, (_, i) => [
    `先行版 ${i}：2026-12-31 作成。`, "2026-12-28に公式欄の修正を確認する予定。",
  ]);
  const { receipt, payloads } = await paidFlow(responseFixture, {
    report: JSON.stringify({ keyFindings: [], merge: {}, detailSections: [
      { id: "reconciliation", columns: ["論点", "各レポートの記述", "採用した判断"], rows: [
        ...decoys.map((r) => ["古い記録", ...r]),
        ["公式の予約欄", "元資料: 2026-11-09に掲載の相違を観測", "2026-11-30に予約リンクの修正を確認"],
      ] },
      { id: "prior", columns: ["既存版の指摘", "Hermes調査を踏まえた判断"], rows: [
        ...decoys,
        ["先行の写真差し替え案", "2026/11/29の実確認では、写真が差し替えられていた。"],
      ] },
    ] }),
  });
  assert.equal(receipt.status, 200);
  const input = String(payloads[0].input);
  assert.match(input, /公式の予約欄.*2026-11-30に予約リンクの修正を確認/, "core reconciliation evidence missing");
  assert.match(input, /先行の写真差し替え案.*2026\/11\/29の実確認/, "Hermes evidence missing");
});

Deno.test("undated corrections retain a lane without turning plans or unconfirmed status into verification", async () => {
  const { receipt, payloads } = await paidFlow(responseFixture, {
    report: JSON.stringify({ keyFindings: [], detailSections: [{
      id: "prior", columns: ["既存版の指摘", "Hermes調査を踏まえた判断"], rows: [
        ...Array.from({ length: 6 }, (_, i) => [`観測 ${i}`, "2026-11-20に公式の旧表記を確認した。"]),
        ["来月の予定", "2026-12-31に修正済みかを確認する予定。"],
        ["未確認の仮説", "2026-12-31公開。修正済みかは不明。"],
        ["写真の旧指摘", "公式表示の差し替えを確認済み。観測日は不明。"],
      ],
    }] }),
  });
  assert.equal(receipt.status, 200);
  const input = String(payloads[0].input);
  assert.match(input, /写真の旧指摘.*差し替えを確認済み。観測日は不明/, "undated correction missing");
  assert.match(input, /2026-11-20に公式の旧表記を確認した/);
  assert.doesNotMatch(input, /来月の予定|未確認の仮説/);
});

Deno.test("an unknown observation date does not erase an asserted correction status", async () => {
  const { receipt, payloads } = await paidFlow(responseFixture, {
    report: JSON.stringify({ keyFindings: [], detailSections: [{
      id: "prior", columns: ["既存版の指摘", "Hermes調査を踏まえた判断"], rows: [
        ...Array.from({ length: 6 }, () => ["先行指摘", "2026-11-20に旧表示を確認した。"]),
        ["公式の写真", "写真は差し替え済み（観測日は不明）。"],
      ],
    }] }),
  });
  assert.equal(receipt.status, 200);
  assert.match(String(payloads[0].input), /公式の写真.*差し替え済み（観測日は不明）/, "unknown date hid a confirmed status");
  assert.match(String(payloads[0].instructions), /予定日.*観測日/);
});

Deno.test("a prose date must belong to the observed or corrected event", async () => {
  const { receipt, payloads } = await paidFlow(responseFixture, {
    report: JSON.stringify({ keyFindings: [], detailSections: [{
      id: "reconciliation", columns: ["論点", "各レポートの記述", "採用した判断"], rows: [
        ...Array.from({ length: 6 }, (_, i) => [
          `比較 ${i}`, "2026-12-31の統合版には、当初に旧ページの表記を確認したとの記載。",
          "2026-12-30に新ページの修正を確認する必要がある。",
        ]),
        ["写真の実測", "2026-11-15に旧写真を確認", "2026-11-28に差し替えを確認済み。"],
      ],
    }] }),
  });
  assert.equal(receipt.status, 200);
  const input = String(payloads[0].input);
  assert.match(input, /写真の実測.*2026-11-28に差し替えを確認済み/, "date from an unrelated report outranked the check");
  assert.ok(input.indexOf("写真の実測") < input.indexOf("比較 0"));
});

Deno.test("a single paid call sees bounded public text only and settles actual usage under the reserved owner/report", async () => {
  const report = JSON.stringify({
    debug: "private-note",
    report: {
      keyMessage: "public-finding",
      keyFindings: [],
      detailSections: [{
        title: "地域",
        body: "確認 https://signed.invalid/private?key=credential " + token + " " + grant,
        chart: { kind: "scores", rows: [{ label: "chart-internal", value: 3 }] },
        sources: ["https://sources.invalid/private"],
      }, { body: "長".repeat(70000) }],
    },
  });
  const { receipt, paths, payloads, ledger } = await paidFlow(responseFixture, { report });
  assert.equal(receipt.status, 200);
  assert.deepEqual(await receipt.json(), { answer: publicAnswer });
  assert.deepEqual(paths, ["reserve", "read", "historical", "start", "provider", "finish"]);
  const p = payloads[0];
  assert.equal(p.model, "gpt-6.1-terra");
  assert.equal(p.store, false);
  assert.deepEqual(p.tools, []);
  assert.equal(p.tool_choice, "none");
  assert.ok(typeof p.max_output_tokens === "number" && p.max_output_tokens <= 1600);
  const sent = JSON.stringify(p);
  assert.ok(new TextEncoder().encode(sent).byteLength <= 32000);
  assert.match(sent, /public-finding/);
  assert.match(sent, /公開された要点/);
  for (
    const s of [
      "private-note",
      "private-history",
      "chart-internal",
      "signed.invalid",
      "sources.invalid",
      "credential",
      token,
      grant,
      owner,
      reportId,
      requestId,
    ]
  ) assert.ok(!sent.includes(s));
  assert.equal(ledger[0].user_id, owner);
  assert.equal(ledger[0].report_id, reportId);
  assert.equal(ledger[0].request_status, "unknown");
  assert.equal(ledger[0].list_price_usd, null);
  assert.equal(ledger[1].measurement_status, "complete");
  assert.equal(ledger[1].request_status, "succeeded");
  assert.equal(ledger[1].list_price_usd, 0.00131);
  assert.equal((ledger[1].usage as Record<string, unknown>).cached_input_tokens, 200);
  assert.ok(!("report_id" in ledger[1]));
  for (const s of ["公開された要点", publicAnswer, token, grant, "private-note", "private-history"]) {
    assert.ok(!JSON.stringify(ledger).includes(s));
  }
});

Deno.test("meter observed final usage before validating answer; never infer absent cached usage or charge for reasoning twice", async () => {
  for (const status of ["incomplete", "failed"]) {
    const { receipt, ledger, paths } = await paidFlow({ ...responseFixture, status });
    assert.equal(receipt.status, 503);
    assert.equal(await receipt.text(), "");
    assert.equal(ledger[1].list_price_usd, 0.00131);
    assert.equal(ledger[1].request_status, "failed");
    assert.equal(paths.filter((p) => p === "provider").length, 1);
  }
  const partial = await paidFlow({
    ...responseFixture,
    usage: { input_tokens: 111, output_tokens: 12, total_tokens: 123 },
  });
  assert.equal(partial.receipt.status, 200);
  assert.equal(partial.ledger[1].list_price_usd, null);
  assert.deepEqual(partial.ledger[1].usage, { input_tokens: 111, output_tokens: 12 });
  assert.equal(partial.ledger[1].measurement_status, "partial");
  const wrong = await paidFlow({ ...responseFixture, model: "unexpected" });
  assert.equal(wrong.receipt.status, 503);
  assert.equal(wrong.ledger[1].list_price_usd, null);
  const missing = await paidFlow({
    ...responseFixture,
    output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: token }] }],
  });
  assert.equal(missing.receipt.status, 503);
  assert.equal(await missing.receipt.text(), "");
  assert.equal(missing.ledger[1].list_price_usd, 0.00131);
});
Deno.test("upstream failures never echo diagnostics or retry; unknown initial cost row survives an unobserved completion", async () => {
  for (const stage of ["start", "provider", "finish"]) {
    const result = await paidFlow(responseFixture, { failAt: stage });
    assert.equal(result.receipt.status, 503);
    assert.equal(await result.receipt.text(), "");
    assert.equal(result.paths.filter((p) => p === "provider").length, stage === "start" ? 0 : 1);
    assert.equal(result.paths.at(-1), stage);
  }
  const failed = await paidFlow({ error: { message: token } }, { providerStatus: 429 });
  assert.equal(failed.receipt.status, 503);
  assert.ok(!JSON.stringify(failed.ledger).includes(token));
  assert.equal(failed.ledger[1].list_price_usd, null);
});
Deno.test("bound body bytes while streaming and reject other fields even with a valid grant", async () => {
  let cancelled = false, pulls = 0, calls = 0;
  const overflow = new ReadableStream<Uint8Array>({
    pull(c) {
      pulls++;
      c.enqueue(new Uint8Array(1024).fill(32));
    },
    cancel() {
      cancelled = true;
    },
  });
  const req = new Request(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Report-Share-Token": token, "X-Report-View-Grant": grant },
    body: overflow,
  });
  await transports(async () => {
    calls++;
    throw Error("forbidden");
  }, async () => {
    assert.equal((await handlePublicReportShare(req)).status, 403);
    assert.equal(cancelled, true);
    assert.ok(pulls <= 11);
    const body = { action: "question", question: "店？", requestId };
    for (
      const extra of [{ reportId }, { messages: [] }, { password: "fixture" }, { requestId: "not-a-uuid" }, {
        question: "日".repeat(2001),
      }]
    ) {
      assert.equal(
        (await handlePublicReportShare(post({ ...body, ...extra }, { "X-Report-View-Grant": grant }))).status,
        403,
      );
    }
    assert.equal(calls, 0);
  });
});

Deno.test("parenthesized URL suffixes in public Markdown never reach the provider", async () => {
  const { payloads, receipt } = await paidFlow(responseFixture, {
    report: "参照: [資料](https://site.invalid/a(b)?signed=private-query) と本文",
  });
  assert.equal(receipt.status, 200);
  assert.ok(!JSON.stringify(payloads).includes("private-query"));
});

Deno.test("legacy Markdown keeps the full 16000-byte excerpt budget without splitting UTF-8", async () => {
  const { payloads, receipt, paths } = await paidFlow(responseFixture, {
    report: "# 旧形式の共有レポート\n" + "見".repeat(4900) + "\n末尾近くの公開根拠\n" + "🍽".repeat(900) + "範囲外",
  });
  assert.equal(receipt.status, 200);
  assert.deepEqual(paths, ["reserve", "read", "historical", "start", "provider", "finish"]);
  const input = String(payloads[0].input);
  const excerpt = input.slice(input.indexOf("\n本文: "), input.indexOf("\n\n【質問】"));
  assert.match(excerpt, /末尾近くの公開根拠/);
  assert.doesNotMatch(excerpt, /範囲外|\uFFFD/);
  const bytes = new TextEncoder().encode(excerpt).length;
  assert.ok(bytes >= 15_997 && bytes <= 16_000, `legacy excerpt was ${bytes} bytes`);
});

const legacyMarkdown = (padding: number, extra = "") =>
  "# 旧形式の共有レポート\n\n2026-11-30に表示を確認。\n\n```text\n" +
  '"\\'.repeat(padding) + extra + "\n```\n\n末尾の公開根拠🍽";
const wireBytes = (body: string) => new TextEncoder().encode(body).length;

Deno.test("serialized legacy Markdown keeps the entire public excerpt when it fits", async () => {
  const report = legacyMarkdown(7_300);
  const { receipt, paths, payloads, providerBodies } = await paidFlow(responseFixture, { report });
  assert.equal(receipt.status, 200);
  assert.deepEqual(paths, ["reserve", "read", "historical", "start", "provider", "finish"]);
  assert.ok(String(payloads[0].input).includes(report), "the original Markdown, including its footer, must survive");
  assert.ok(wireBytes(providerBodies[0]) <= 32_000);
});

Deno.test("serialized legacy Markdown clips to the provider wire cap instead of failing after reservation", async () => {
  const report = legacyMarkdown(7_743, "x");
  const { receipt, payloads, paths, ledger, providerBodies } = await paidFlow(responseFixture, { report });
  assert.equal(receipt.status, 200, `status ${receipt.status}; upstream sequence=${paths.join(",")}`);
  assert.deepEqual(await receipt.json(), { answer: publicAnswer });
  assert.deepEqual(paths, ["reserve", "read", "historical", "start", "provider", "finish"]);
  assert.equal(ledger[1].request_status, "succeeded");
  const input = String(payloads[0].input);
  assert.match(input, /2026-11-30に表示を確認。/);
  assert.match(input, /作成日 2026-11-30（観測日とは別）/);
  assert.ok(input.endsWith("\n\n【質問】公開された要点は？"));
  const excerpt = input.slice(input.indexOf("\n本文: ") + "\n本文: ".length, input.indexOf("\n\n【質問】"));
  assert.ok(excerpt.length > 0 && report.startsWith(excerpt));
  assert.doesNotMatch(excerpt, /\uFFFD/);
  const size = wireBytes(providerBodies[0]);
  assert.ok(size >= 31_997 && size <= 32_000, `provider wire was ${size} bytes`);
});

Deno.test("scheme-relative source links in approved historical prose never reach the provider", async () => {
  const { payloads, receipt } = await paidFlow(responseFixture, {
    report: JSON.stringify({ keyFindings: [], merge: {} }),
    historical: [{ createdAt: "2026-11-30T00:00:00Z", report: JSON.stringify({
      keyFindings: [], keyMessage: "公開済みの観測",
      detailSections: [{ body: "根拠は [写真](//archive.invalid/a(b)?signed=private-query) を参照" }],
    }) }],
  });
  assert.equal(receipt.status, 200);
  assert.match(String(payloads[0].input), /公開済みの観測/);
  assert.doesNotMatch(String(payloads[0].input), /archive\.invalid|private-query/);
});

Deno.test("the mixed wire limit preserves dated chapters, four approved originals, and the whole question", async () => {
  const padding = '"\\'.repeat(5_200);
  const report = JSON.stringify({ keyFindings: [], merge: {}, detailedReport: padding, detailSections: [
    { id: "reconciliation", title: "後日の公式確認", columns: ["観測日", "結果"], rows: [
      ["2026-11-30", "営業時間の掲載は修正済み🍽"],
    ] },
    { id: "prior", title: "先行指摘", columns: ["当初", "その後"], rows: [
      ["2026-11-01 当初は営業時間に相違", "別媒体は現状未確認"],
    ] },
    ...Array.from({ length: 10 }, () => ({ body: padding })),
  ] });
  const historical = Array.from({ length: 4 }, (_, i) => ({
    createdAt: `2026-11-${20 + i}T00:00:00Z`,
    report: JSON.stringify({ keyFindings: [], keyMessage: `元資料${i}の公開観測🍽`, detailedReport: padding, raw: "private-original" }),
  }));
  const question = "問".repeat(1997) + "🍽？";
  const { receipt, payloads, paths, providerBodies } = await paidFlow(responseFixture, { report, historical, question });
  assert.equal(receipt.status, 200, `status ${receipt.status}; upstream sequence=${paths.join(",")}`);
  assert.deepEqual(paths, ["reserve", "read", "historical", "start", "provider", "finish"]);
  assert.match(await receipt.text(), /参照できない元レポート/);
  const input = String(payloads[0].input);
  assert.match(input, /2026-11-30.*営業時間の掲載は修正済み🍽/);
  assert.match(input, /2026-11-01 当初は営業時間に相違.*別媒体は現状未確認/);
  assert.deepEqual(input.match(/元資料\dの公開観測🍽/g), [3, 2, 1, 0].map((i) => `元資料${i}の公開観測🍽`));
  assert.match(input, /元資料は参照できません/);
  assert.ok(input.endsWith(`【質問】${question}`));
  assert.doesNotMatch(input, /private-original|\uFFFD/);
  assert.ok(wireBytes(providerBodies[0]) <= 32_000);
});

Deno.test("four valid 47KB historical documents can expand past 320KB on the RPC wire", async () => {
  const report = JSON.stringify({ keyFindings: [], merge: {} });
  const historical = Array.from({length: 4}, (_, i) => ({
    createdAt: `2026-11-${20 + i}T00:00:00Z`,
    report: JSON.stringify({ keyFindings: [], keyMessage: `公開資料${i}`, detailedReport: '"\\'.repeat(11_700) }),
  }));
  const enc = new TextEncoder();
  assert.ok(historical.every((r) => enc.encode(r.report).length <= 47_000));
  assert.ok(enc.encode(JSON.stringify({ status: "ok", sources: historical, omitted: 1 })).length > 320_000);
  const { receipt, payloads, paths } = await paidFlow(responseFixture, { report, historical });
  assert.equal(receipt.status, 200);
  assert.deepEqual(paths, ["reserve", "read", "historical", "start", "provider", "finish"]);
  assert.deepEqual(String(payloads[0].input).match(/公開資料\d/g), ["公開資料3", "公開資料2", "公開資料1", "公開資料0"]);
  assert.ok(enc.encode(JSON.stringify(payloads[0])).length <= 32_000);
});

Deno.test("question RPC reads stream to finite limits and cancel on overflow before provider or ledger I/O", async () => {
  for (const [option, limit, expected] of [
    ["reserveResponse", 1024, ["reserve"]],
    ["readResponse", 2_000_000, ["reserve", "read"]],
    ["historyResponse", 384_000, ["reserve", "read", "historical"]],
  ] as const) {
    let pulled = 0, cancelled = false;
    const chunk = new Uint8Array(1024).fill(32);
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled += chunk.length;
        if (pulled > limit + 8192) c.close();
        else c.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    });
    const { receipt, paths } = await paidFlow(responseFixture, {
      report: JSON.stringify({ keyFindings: [], merge: {} }),
      [option]: new Response(stream),
    });
    assert.equal(receipt.status, 503, option);
    assert.equal(await receipt.text(), "");
    assert.equal(cancelled, true, option);
    assert.ok(pulled > limit && pulled <= limit + 2048, `${option} pulled ${pulled} bytes`);
    assert.deepEqual(paths, expected);
  }
});

Deno.test("no usable originals gives a gap notice without a second provider attempt", async () => {
  const { receipt, payloads, paths } = await paidFlow(responseFixture, {
    report: JSON.stringify({ keyFindings: [], merge: {}, keyMessage: "共有された記載" }),
    historyResponse: Response.json({ status: "ok", sources: [], omitted: 2 }),
  });
  assert.equal(receipt.status, 200);
  assert.deepEqual(paths, ["reserve", "read", "historical", "start", "provider", "finish"]);
  assert.match(String(payloads[0].input), /元資料は参照できません/);
  assert.match(await receipt.text(), /参照できない元レポート/);
});

Deno.test({
  name: "loopback HTTP: locked link → open → grant-bound GET → one billed question → duplicate",
  ignore: Deno.permissions.querySync({ name: "net", host: "127.0.0.1" }).state !== "granted",
  async fn() {
    const wire = globalThis.fetch;
    const edge = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (r) => handlePublicReportShare(r));
    const url = `http://127.0.0.1:${edge.addr.port}/functions/v1/restaurant-report-share`;
    let opened = false, reserved = false, paid = 0, costId = "";
    try {
      await transports(async (target, init) => {
        const u = new URL(String(target)), p = JSON.parse(String(init?.body));
        if (u.origin === "https://api.openai.com") {
          paid++;
          return Response.json(responseFixture);
        }
        assert.equal(u.origin, "https://db.invalid");
        const name = u.pathname.split("/").pop();
        if (name === "restaurant_insight_open_share") {
          opened = p.p_token === token && p.p_password === "fixture";
          return Response.json(opened ? { status: "ok", grant } : { status: "denied" });
        }
        if (name === "restaurant_insight_read_open_share") {
          return Response.json(
            opened && p.p_token === token && p.p_grant === grant ? { ...row, questionEnabled: true } : null,
          );
        }
        if (name === "restaurant_insight_reserve_shared_question") {
          if (!opened || p.p_token !== token || p.p_grant !== grant) return Response.json({ status: "denied" });
          if (reserved) return Response.json({ status: "duplicate" });
          reserved = true;
          return Response.json({ status: "ok", userId: owner, reportId });
        }
        if (name === "restaurant_insight_question_history") {
          assert.ok(opened && reserved && p.p_token === token && p.p_grant === grant && p.p_request_id === requestId);
          return Response.json({status:"standalone"});
        }
        assert.equal(name, "restaurant_insight_cost_events");
        if (init?.method === "POST") {
          costId = p.id;
          return Response.json([{ id: costId }], { status: 201 });
        }
        return Response.json([{ id: costId }]);
      }, async () => {
        const send = (grantValue?: string, body?: unknown) =>
          wire(url, {
            method: body ? "POST" : "GET",
            headers: {
              "Content-Type": "application/json",
              "X-Report-Share-Token": token,
              ...(grantValue ? { "X-Report-View-Grant": grantValue } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(2000),
          });
        const locked = await send();
        assert.equal(locked.status, 401);
        assert.equal(await locked.text(), "");
        const wrong = await send(undefined, { action: "open", password: "wrong" });
        assert.equal(wrong.status, 403);
        assert.equal(await wrong.text(), "");
        const allow = await send(undefined, { action: "open", password: "fixture" }), session = await allow.json();
        assert.deepEqual(session, { grant });
        assert.deepEqual(await (await send(session.grant)).json(), {
          ...row,
          reportSources: [],
          questionEnabled: true,
        });
        const body = { action: "question", question: "この店舗の要点は？", requestId };
        assert.deepEqual(await (await send(session.grant, body)).json(), { answer: publicAnswer });
        const duplicate = await send(session.grant, body);
        assert.equal(duplicate.status, 409);
        assert.equal(await duplicate.text(), "");
        assert.equal(paid, 1);
      });
    } finally {
      await edge.shutdown();
    }
  },
});

Deno.test("a missing ledger insert receipt never permits a paid dispatch", async () => {
  const { paths, receipt } = await paidFlow(responseFixture, { failAt: "start-receipt" });
  assert.equal(receipt.status, 503);
  assert.deepEqual(paths, ["reserve", "read", "historical", "start"]);
});
