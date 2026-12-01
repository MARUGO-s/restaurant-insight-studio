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
const ask = () =>
  post({ action: "question", question: "公開された要点は？", requestId }, { "X-Report-View-Grant": grant });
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
async function paidFlow(data: unknown, options: { providerStatus?: number; failAt?: string; report?: string } = {}) {
  const paths: string[] = [];
  const ledger: Record<string, unknown>[] = [];
  const payloads: Record<string, unknown>[] = [];
  const receipt = await transports(async (target, init) => {
    const u = new URL(String(target)), payload = JSON.parse(String(init?.body)), hdr = new Headers(init?.headers);
    if (u.hostname === "api.openai.com") {
      paths.push("provider");
      payloads.push(payload);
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
      return Response.json({ status: "ok", userId: owner, reportId });
    }
    if (u.pathname.endsWith("/restaurant_insight_read_open_share")) {
      paths.push("read");
      return Response.json({
        ...row,
        report: options.report || row.report,
        questionEnabled: true,
        agents: ["private-note"],
        history: ["private-history"],
      });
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
  }, () => handlePublicReportShare(ask()));
  return { receipt, paths, payloads, ledger };
}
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
  assert.deepEqual(paths, ["reserve", "read", "start", "provider", "finish"]);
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
  assert.deepEqual(paths, ["reserve", "read", "start"]);
});
