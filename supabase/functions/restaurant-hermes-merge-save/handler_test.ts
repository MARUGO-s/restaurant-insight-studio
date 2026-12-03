import { DEPLOYED_PUBLIC_KEY } from "./public-key.ts";
import { createHandler } from "./handler.ts";
import { createRpc } from "./rpc.ts";

const NOW = 1796250000;
const PRIOR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HERMES = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const REPORT = {
  keyFindings: [{ id: "F1", title: "架空の確認事項" }],
  actionPlan: [{ action: "確認する" }],
  detailSections: [{
    id: "owner-merge-lineage-v1",
    title: "この統合版ができるまで",
    body: '架空の入力\n  "原文"',
  }],
  merge: { sourceReportIds: [PRIOR, HERMES] },
};
const TEXT = ` \n${JSON.stringify(REPORT, null, 2)}\r\n`;
const encoder = new TextEncoder();
const keys = await crypto.subtle.generateKey("Ed25519", false, [
  "sign",
  "verify",
]) as CryptoKeyPair;
const base64url = (data: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(data)))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const KEY = base64url(await crypto.subtle.exportKey("raw", keys.publicKey));

function equal(actual: unknown, expected: unknown, label: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label} did not match`);
  }
}

async function hash(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

async function argumentsFor(action: "save" | "verify", report = TEXT) {
  return {
    action,
    prior_id: PRIOR,
    hermes_id: HERMES,
    prior_sha256: "1".repeat(64),
    hermes_sha256: "2".repeat(64),
    report_sha256: await hash(encoder.encode(report)),
    ...(action === "save" ? { report } : {}),
  };
}

async function signedHeaders(
  bytes: Uint8Array<ArrayBuffer>,
  timestamp = String(NOW),
  domain = "ris-hermes-merge-save-v1",
) {
  const signature = await crypto.subtle.sign(
    "Ed25519",
    keys.privateKey,
    encoder.encode(`${domain}\n${timestamp}\n${await hash(bytes)}`),
  );
  return new Headers({
    "content-type": "application/json; charset=utf-8",
    "x-ris-timestamp": timestamp,
    "x-ris-signature": base64url(signature),
  });
}

const request = (body: BodyInit, headers: Headers) =>
  new Request(
    "https://offline.invalid/functions/v1/restaurant-hermes-merge-save",
    {
      method: "POST",
      headers,
      body,
    },
  );
const RECEIPT = async () => ({
  id: ID,
  created_at: "2026-12-03T17:00:00.123456+00:00",
  report_sha256: await hash(encoder.encode(TEXT)),
});

Deno.test("save verifies exact signed bytes and forwards report text unchanged", async () => {
  const { action: _action, ...args } = await argumentsFor("save");
  const bytes = encoder.encode(
    `${JSON.stringify({ action: "save", ...args }, null, 4)}\n`,
  );
  const receipt = { ...await RECEIPT(), inserted: true };
  const calls: unknown[] = [];
  const handler = createHandler({
    publicKey: KEY,
    now: () => NOW,
    save: (arg: unknown) => {
      calls.push(arg);
      return Promise.resolve(receipt);
    },
    verify: () => {
      throw new Error("unexpected verify RPC");
    },
  });
  const response = await handler(request(bytes, await signedHeaders(bytes)));
  equal(response.status, 200, "status");
  equal(await response.json(), receipt, "receipt");
  equal(calls, [args], "RPC arguments including exact report bytes");
});

function capture(out: unknown, publicKey: string | null = KEY) {
  const calls: { action: string; arg: unknown }[] = [];
  const handler = createHandler({
    publicKey,
    now: () => NOW,
    save: (arg) => {
      calls.push({ action: "save", arg });
      return Promise.resolve(out);
    },
    verify: (arg) => {
      calls.push({ action: "verify", arg });
      return Promise.resolve(out);
    },
  });
  return { handler, calls };
}

async function signedJson(value: unknown) {
  const bytes = encoder.encode(JSON.stringify(value));
  return request(bytes, await signedHeaders(bytes));
}

Deno.test("verify sends only metadata and returns exact authenticated not_found on RPC null", async () => {
  const envelope = await argumentsFor("verify");
  const { action: _action, ...arg } = envelope;
  const { handler, calls } = capture(null);
  const result = await handler(await signedJson(envelope));
  equal(result.status, 404, "verify status");
  equal(await result.text(), '{"error":"not_found"}', "absence envelope");
  equal(result.headers.get("cache-control"), "no-store", "cache policy");
  equal(calls, [{ action: "verify", arg }], "verify calls");
});

Deno.test("versioned deployment key is null and signed traffic cannot reach RPC without provisioning", async () => {
  equal(DEPLOYED_PUBLIC_KEY, null, "unprovisioned source key");
  const { handler, calls } = capture(null, DEPLOYED_PUBLIC_KEY);
  equal(
    (await handler(await signedJson(await argumentsFor("save")))).status,
    503,
    "function disabled",
  );
  equal(calls.length, 0, "no database activity");
});

Deno.test("no unauthorized RPC: method, missing headers, wrong domain, changed bytes, timestamp, and key", async () => {
  const { handler, calls } = capture(null);
  const body = JSON.stringify(await argumentsFor("verify"));
  const bytes = encoder.encode(body);
  const signed = await signedHeaders(bytes);
  const noSignature = new Headers(signed);
  noSignature.delete("x-ris-signature");
  const noTimestamp = new Headers(signed);
  noTimestamp.delete("x-ris-timestamp");
  const padded = new Headers(signed);
  padded.set("x-ris-signature", `${padded.get("x-ris-signature")}==`);
  const wrongKey = await crypto.subtle.generateKey("Ed25519", false, [
    "sign",
    "verify",
  ]) as CryptoKeyPair;
  for (
    const [status, req] of [
      [
        405,
        new Request("https://offline.invalid", {
          method: "GET",
          headers: signed,
        }),
      ],
      [401, request(body, noSignature)],
      [401, request(body, noTimestamp)],
      [401, request(body, padded)],
      [
        401,
        request(
          body,
          await signedHeaders(bytes, String(NOW), "ris-hermes-ingest-v1"),
        ),
      ],
      [401, request(`${body}\n`, signed)],
      [401, request(body, await signedHeaders(bytes, String(NOW - 301)))],
      [401, request(body, await signedHeaders(bytes, String(NOW + 301)))],
    ] as const
  ) {
    equal((await handler(req)).status, status, "authentication status");
  }
  for (
    const key of [
      null,
      "invalid",
      base64url(await crypto.subtle.exportKey("raw", wrongKey.publicKey)),
    ]
  ) {
    const disabled = capture(null, key);
    equal(
      (await disabled.handler(request(body, signed))).status,
      key === null || key === "invalid" ? 503 : 401,
      "key rejection",
    );
    equal(disabled.calls.length, 0, "no call with wrong key");
  }
  equal(calls.length, 0, "no unauthorized app RPCs");
  for (const skew of [-300, 300]) {
    equal(
      (await handler(
        request(body, await signedHeaders(bytes, String(NOW + skew))),
      )).status,
      404,
      "inclusive skew",
    );
  }
});

Deno.test("signed request envelope rejects every missing or extra field, duplicate key, and malformed tokens", async () => {
  const { handler, calls } = capture(null);
  for (const action of ["save", "verify"] as const) {
    const envelope = await argumentsFor(action);
    for (const key of Object.keys(envelope)) {
      equal(
        (await handler(
          await signedJson(
            Object.fromEntries(
              Object.entries(envelope).filter(([k]) => k !== key),
            ),
          ),
        )).status,
        400,
        `missing ${key}`,
      );
    }
    for (
      const change of [
        { extra: "hidden" },
        { action: "upsert" },
        { prior_id: PRIOR.toUpperCase() },
        { hermes_id: `${HERMES}\n` },
        { hermes_id: PRIOR },
        { prior_sha256: "a".repeat(64).toUpperCase() },
        { hermes_sha256: `${"2".repeat(64)}\n` },
        { report_sha256: "abc" },
        { report: action === "save" ? REPORT : TEXT },
      ]
    ) {
      equal(
        (await handler(await signedJson({ ...envelope, ...change }))).status,
        400,
        `invalid ${Object.keys(change)[0]}`,
      );
    }
    const duplicate = encoder.encode(
      `{"\\u0061ction":"${action}",${JSON.stringify(envelope).slice(1)}`,
    );
    equal(
      (await handler(request(duplicate, await signedHeaders(duplicate))))
        .status,
      400,
      "duplicate action",
    );
  }
  equal(calls.length, 0, "no invalid envelope RPCs");
});

Deno.test("signed malformed UTF-8 and unsupported types never reach RPC", async () => {
  const { handler, calls } = capture(null);
  const broken = new Uint8Array([0x7b, 0x22, 0xc3, 0x22, 0x7d]);
  equal(
    (await handler(request(broken, await signedHeaders(broken)))).status,
    400,
    "bad UTF-8",
  );
  const body = encoder.encode(JSON.stringify(await argumentsFor("verify")));
  const headers = await signedHeaders(body);
  headers.set("content-type", "text/plain");
  equal(
    (await handler(request(body, headers))).status,
    415,
    "unsupported type",
  );
  equal(calls.length, 0, "no RPC for malformed UTF-8 or unsupported type");
});

Deno.test("save rejects invalid structured report, wrong hash, and invalid lineage", async () => {
  const { handler, calls } = capture(null);
  for (
    const report of [
      "{",
      JSON.stringify({ report: REPORT }),
      `{"merge":{"sourceReportIds":["${HERMES}","${PRIOR}"]},${
        JSON.stringify(REPORT).slice(1)
      }`,
      JSON.stringify(REPORT).replace(
        '"id":"owner-merge-lineage-v1"',
        '"id":"other","\\u0069d":"owner-merge-lineage-v1"',
      ),
      JSON.stringify({ ...REPORT, referenceFiles: [] }),
      JSON.stringify({
        ...REPORT,
        detailSections: [
          ...REPORT.detailSections,
          ...Array.from({ length: 128 }, () => ({ id: "other" })),
        ],
      }),
      JSON.stringify({ ...REPORT, keyFindings: "text" }),
      JSON.stringify({ ...REPORT, keyFindings: [null] }),
      JSON.stringify({ ...REPORT, actionPlan: {} }),
      JSON.stringify({ ...REPORT, detailSections: [] }),
      JSON.stringify({
        ...REPORT,
        detailSections: [...REPORT.detailSections, ...REPORT.detailSections],
      }),
      JSON.stringify({
        ...REPORT,
        merge: { sourceReportIds: [HERMES, PRIOR] },
      }),
      JSON.stringify({
        ...REPORT,
        merge: { sourceReportIds: [PRIOR, HERMES, ID] },
      }),
    ]
  ) {
    equal(
      (await handler(await signedJson(await argumentsFor("save", report))))
        .status,
      400,
      "invalid report structure",
    );
  }
  const valid = await argumentsFor("save");
  equal(
    (await handler(
      await signedJson({ ...valid, report_sha256: "a".repeat(64) }),
    )).status,
    400,
    "report hash mismatch",
  );
  const loneSurrogate = JSON.stringify(REPORT).replace("架空の入力", "\ud800");
  equal(
    (await handler(await signedJson(await argumentsFor("save", loneSurrogate))))
      .status,
    400,
    "invalid UTF-8 representation",
  );
  equal(calls.length, 0, "no invalid report RPCs");
});

Deno.test("signed save rejects a top-level report field in the authored document", async () => {
  const { handler, calls } = capture(null);
  for (const value of [{ intro: "sample" }, [], null, false, 0, ""]) {
    const report = JSON.stringify({ ...REPORT, report: value });
    const response = await handler(
      await signedJson(await argumentsFor("save", report)),
    );
    equal(response.status, 400, `status for report=${JSON.stringify(value)}`);
    equal(await response.json(), { error: "invalid_report" }, "error");
  }
  equal(calls.length, 0, "no RPC for rejected report fields");
});

Deno.test("RPC receipt is exact and fails closed on malformed or exceptional upstream", async () => {
  const receipt = await RECEIPT();
  for (const action of ["save", "verify"] as const) {
    const envelope = await argumentsFor(action);
    const good = action === "save" ? { ...receipt, inserted: false } : receipt;
    const result = await capture(good).handler(await signedJson(envelope));
    equal(result.status, 200, "receipt ok");
    equal(await result.json(), good, "receipt shape");
    for (
      const [index, bad] of [
        undefined,
        [],
        [good],
        {},
        { ...good, id: ID.toUpperCase() },
        { ...good, created_at: "not an instant" },
        { ...good, created_at: "2026-12-03T24:00:00Z" },
        { ...good, created_at: "2026-02-31T00:00:00Z" },
        { ...good, report_sha256: "f".repeat(64) },
        { ...good, report: "must not leak" },
        action === "save" ? receipt : { ...receipt, inserted: true },
        ...(action === "save" ? [null, { ...good, inserted: "false" }] : []),
      ].entries()
    ) {
      const result = await capture(bad).handler(await signedJson(envelope));
      equal(result.status, 502, `invalid ${action} receipt ${index} status`);
      equal(await result.json(), { error: "unverified" }, "redacted failure");
    }
  }
  const broken = createHandler({
    publicKey: KEY,
    now: () => NOW,
    save: () => Promise.reject(new Error("private backend detail")),
    verify: () => Promise.reject(new Error("private backend detail")),
  });
  const result = await broken(await signedJson(await argumentsFor("verify")));
  equal(result.status, 502, "exception status");
  equal(await result.json(), { error: "unverified" }, "redacted exception");
});

Deno.test("report and streamed or declared wire limits are enforced in UTF-8 bytes", async () => {
  const reportLimit = 1024 * 1024;
  const wireLimit = 2 * reportLimit + 1024;
  const large = (size: number) => {
    const prefix = JSON.stringify({ ...REPORT, fixturePadding: "架" });
    return prefix.slice(0, -2) +
      "a".repeat(size - encoder.encode(prefix).byteLength) + prefix.slice(-2);
  };
  const boundaryReport = await argumentsFor("save", large(reportLimit));
  const { handler, calls } = capture({
    ...await RECEIPT(),
    report_sha256: boundaryReport.report_sha256,
    inserted: true,
  });
  const body = JSON.stringify(boundaryReport);
  const exact = encoder.encode(
    body + " ".repeat(wireLimit - encoder.encode(body).byteLength),
  );
  equal(
    (await handler(request(exact, await signedHeaders(exact)))).status,
    200,
    "inclusive wire and report limits",
  );
  equal(calls.length, 1, "one boundary save");
  equal(
    (await handler(
      await signedJson(await argumentsFor("save", large(reportLimit + 1))),
    )).status,
    413,
    "report above limit",
  );
  const full = encoder.encode(
    body + " ".repeat(wireLimit + 1 - encoder.encode(body).byteLength),
  );
  const signed = await signedHeaders(full);
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(full.subarray(0, wireLimit));
      controller.enqueue(full.subarray(wireLimit));
    },
    cancel() {
      cancelled = true;
    },
  });
  equal(
    (await handler(request(stream, signed))).status,
    413,
    "stream above limit",
  );
  equal(cancelled, true, "oversized request stream cancelled");
  const invalidLength = await signedHeaders(exact);
  invalidLength.set("content-length", String(wireLimit + 1));
  equal(
    (await handler(request(exact, invalidLength))).status,
    413,
    "declared above limit",
  );
  equal(calls.length, 1, "no oversized RPCs");
});

Deno.test("signed requests reach only the intended public REST RPC with exact p_ arguments", async () => {
  const receipt = await RECEIPT();
  const requests: {
    url: string;
    init: RequestInit | undefined;
    body: unknown;
  }[] = [];
  const url = "https://abcdefghijklmnopqrst.supabase.co";
  const rpc = createRpc(url, "fixture-role", (input, init) => {
    requests.push({
      url: String(input),
      init,
      body: JSON.parse(String(init?.body)),
    });
    return Promise.resolve(
      Response.json(
        String(input).endsWith("/restaurant_insight_cloud_save_hermes_merge")
          ? { ...receipt, inserted: true }
          : receipt,
      ),
    );
  });
  if (!rpc) throw new Error("RPC configuration rejected");
  const handler = createHandler({ ...rpc, publicKey: KEY, now: () => NOW });
  const save = await argumentsFor("save");
  const verify = await argumentsFor("verify");
  equal((await handler(await signedJson(save))).status, 200, "REST save");
  equal((await handler(await signedJson(verify))).status, 200, "REST verify");
  const pArgs = {
    p_prior_id: PRIOR,
    p_hermes_id: HERMES,
    p_prior_sha256: save.prior_sha256,
    p_hermes_sha256: save.hermes_sha256,
    p_report_sha256: save.report_sha256,
  };
  equal(requests.map(({ url, body }) => ({ url, body })), [
    {
      url: `${url}/rest/v1/rpc/restaurant_insight_cloud_save_hermes_merge`,
      body: { ...pArgs, p_report: TEXT },
    },
    {
      url: `${url}/rest/v1/rpc/restaurant_insight_cloud_verify_hermes_merge`,
      body: pArgs,
    },
  ], "RPC URLs and payloads");
  for (const { init } of requests) {
    const headers = new Headers(init?.headers);
    equal(init?.method, "POST", "RPC method");
    equal(init?.redirect, "error", "no redirect");
    equal(headers.get("content-profile"), "public", "RPC schema");
    equal(headers.get("content-type"), "application/json", "RPC request type");
    equal(headers.get("authorization"), "Bearer fixture-role", "fixture auth");
    equal(headers.get("apikey"), "fixture-role", "fixture API key");
  }
  const untrusted = await handler(request(JSON.stringify(save), new Headers()));
  equal(untrusted.status, 401, "unsigned request rejected");
  equal(requests.length, 2, "only two RPCs; no additional transport");
});

Deno.test("REST failures cannot masquerade as a signed verify miss", async () => {
  const url = "https://abcdefghijklmnopqrst.supabase.co";
  const verify = await argumentsFor("verify");
  for (
    const [status, response] of [
      [502, new Response('{"error":"not_found"}', { status: 404 })],
      [
        502,
        new Response(null, {
          status: 307,
          headers: { location: "https://offline.invalid/" },
        }),
      ],
      [502, new Response(null, { status: 204 })],
      [
        502,
        new Response("not json", {
          headers: { "content-type": "application/json" },
        }),
      ],
      [502, new Response("null")],
      [
        502,
        new Response(
          `{"id":"${ID}",${JSON.stringify(await RECEIPT()).slice(1)}`,
          { headers: { "content-type": "application/json" } },
        ),
      ],
      [
        502,
        new Response(" ".repeat(8192) + "null", {
          headers: { "content-type": "application/json" },
        }),
      ],
      [404, Response.json(null)],
    ] as const
  ) {
    let calls = 0;
    const rpc = createRpc(url, "fixture-role", () => {
      calls++;
      return Promise.resolve(response);
    });
    if (!rpc) throw new Error("RPC configuration rejected");
    const handler = createHandler({ ...rpc, publicKey: KEY, now: () => NOW });
    const result = await handler(await signedJson(verify));
    equal(result.status, status, "REST failure status");
    equal(await result.json(), {
      error: status === 404 ? "not_found" : "unverified",
    }, "stable error envelope");
    equal(calls, 1, "no transport retries");
  }
  const forbidden = () => {
    throw new Error("unexpected transport");
  };
  equal(
    createRpc(`${url}/path`, "fixture-role", forbidden),
    null,
    "no path suffix",
  );
  equal(
    createRpc("https://offline.invalid", "fixture-role", forbidden),
    null,
    "no unapproved host pattern",
  );
  equal(createRpc(url, undefined, forbidden), null, "no missing service role");
});
