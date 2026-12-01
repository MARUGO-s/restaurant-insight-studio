import { strict as assert } from "node:assert";
import { handlePublicReportShare } from "../functions/restaurant-report-share/handler.ts";

const token = "a".repeat(64), grant = "b".repeat(64);
function quota(
  headers: Record<string, string>,
  body: unknown = { action: "quota" },
) {
  return handlePublicReportShare(
    new Request("https://share.invalid/", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}
const headers = { "X-Report-Share-Token": token, "X-Report-View-Grant": grant };

Deno.test("quota uses only its read RPC and returns only a bounded integer", async () => {
  const original = globalThis.fetch;
  const env = {
    SUPABASE_URL: "https://db.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "fixture",
  };
  const old = Object.entries(env).map(([key]) =>
    [key, Deno.env.get(key)] as const
  );
  let calls = 0, result: unknown;
  try {
    for (const [key, value] of Object.entries(env)) Deno.env.set(key, value);
    globalThis.fetch = (url, init) => {
      calls++;
      assert.equal(
        String(url),
        "https://db.invalid/rest/v1/rpc/restaurant_insight_shared_question_remaining",
      );
      assert.equal(init?.method, "POST");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        p_token: token,
        p_grant: grant,
      });
      return Promise.resolve(Response.json(result));
    };
    for (const remaining of [10, 4, 0]) {
      result = { remaining, unrelated: "must not escape" };
      const before = calls, response = await quota(headers);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { remaining });
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(calls, before + 1);
    }
    for (
      const [value, status] of [
        [{ status: "denied" }, 403],
        [{ remaining: -1 }, 503],
        [{ remaining: 11 }, 503],
        [{ remaining: 1.5 }, 503],
        [{ remaining: "2" }, 503],
        [null, 503],
      ] as const
    ) {
      result = value;
      const before = calls, response = await quota(headers);
      assert.equal(response.status, status);
      assert.equal(await response.text(), "");
      assert.equal(calls, before + 1);
    }
    const before = calls;
    for (
      const response of [
        await quota({ "X-Report-Share-Token": token }),
        await quota({ ...headers, "X-Report-View-Grant": "bad" }),
        await quota({ "X-Report-View-Grant": grant }),
        await quota(headers, { action: "quota", reportId: "unrelated" }),
      ]
    ) {
      assert.equal(response.status, 403);
      assert.equal(await response.text(), "");
    }
    assert.equal(calls, before);
  } finally {
    globalThis.fetch = original;
    for (const [key, value] of old) {
      value === undefined ? Deno.env.delete(key) : Deno.env.set(key, value);
    }
  }
});
