import { strict as assert } from "node:assert";
import { handlePublicReportShare } from "./handler.ts";

const endpoint = "https://share.invalid/functions/v1/restaurant-report-share";
const headers = {
  "X-Report-Share-Token": "a".repeat(64),
  "X-Report-View-Grant": "b".repeat(64),
};
const share = {
  storeName: "Fixture restaurant",
  createdAt: "2026-12-01T00:00:00Z",
  questionEnabled: true,
  reportSources: ["https://source.invalid/report"],
};
const ordinarySections = (label: string) => [{
  title: "Report context",
  body: `${label} public context`,
  columns: ["Item", "Count"],
  rows: [[`${label} public row`, 0]],
  sources: ["https://source.invalid/context"],
}, {
  // A different ID and a similarly titled section are not owner-only.
  id: "owner-merge-lineage-v1-summary",
  title: "Report context",
  body: `${label} public summary`,
}];
const ownerSection = (label: string) => ({
  id: "owner-merge-lineage-v1",
  title: `${label} owner-only title`,
  body: `${label} owner-only body`,
  columns: ["Owner-only column"],
  rows: [[`${label} owner-only row`]],
  sources: ["https://source.invalid/owner-only"],
});
const fixture = (label: string, tagged: boolean) => {
  const [context, summary] = ordinarySections(label);
  return {
    keyMessage: `${label} public headline`,
    keyFindings: [],
    detailSections: tagged
      ? [context, ownerSection(label), summary]
      : [context, summary],
  };
};

Deno.test("shared reader omits only the exact owner-only detail section", async () => {
  const reports = [false, true].map((tagged) =>
    "```json\n" + JSON.stringify({ report: fixture("Reader", tagged) }) +
    "\n```"
  );
  const outputs = [];
  for (const report of reports) {
    const response = await handlePublicReportShare(
      new Request(endpoint, { headers }),
      () => Promise.resolve({ ...share, report }),
    );
    assert.equal(response.status, 200);
    outputs.push(await response.json());
  }
  const [ordinary, tagged] = outputs;
  assert.deepEqual(ordinary, { ...share, report: ordinary.report });
  assert.deepEqual(JSON.parse(ordinary.report).detailSections, [
    ordinarySections("Reader")[0],
    {
      title: "Report context",
      body: "Reader public summary",
      columns: [],
      rows: [],
      sources: [],
    },
  ]);
  assert.deepEqual(tagged, ordinary);
});

Deno.test("shared AI input omits owner-only sections in both the current report and authorized history", async () => {
  const env = {
    SUPABASE_URL: "https://db.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "fixture-service",
    OPENAI_API_KEY: "fixture-provider",
  };
  const previous = Object.entries(env).map(([key, value]) =>
    [key, Deno.env.get(key), value] as const
  );
  const originalFetch = globalThis.fetch;
  const reportId = "b56c6b41-e43a-4776-8aff-de6636f5011d";
  let tagged = false;
  let costId: string;
  const inputs: string[] = [];
  try {
    for (const [key, , value] of previous) Deno.env.set(key, value);
    globalThis.fetch = (target, init) => {
      const url = new URL(String(target));
      const body = JSON.parse(String(init?.body));
      if (url.href === "https://api.openai.com/v1/responses") {
        inputs.push(body.input);
        return Promise.resolve(Response.json({
          status: "completed",
          model: "gpt-6.1-terra",
          output: [{
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Fixture answer" }],
          }],
        }));
      }
      assert.equal(url.origin, env.SUPABASE_URL);
      switch (url.pathname) {
        case "/rest/v1/rpc/restaurant_insight_reserve_shared_question":
          return Promise.resolve(
            Response.json({
              status: "ok",
              userId: "1de7a58e-cef4-4d56-a74e-6e102b6b53d4",
              reportId,
            }),
          );
        case "/rest/v1/rpc/restaurant_insight_read_open_share":
          return Promise.resolve(
            Response.json({
              ...share,
              report: JSON.stringify(fixture("Current", tagged)),
            }),
          );
        case "/rest/v1/rpc/restaurant_insight_question_history":
          return Promise.resolve(Response.json({
            status: "ok",
            sources: [{
              createdAt: "2026-11-20T00:00:00Z",
              report: JSON.stringify(fixture("Historical", tagged)),
            }],
            omitted: 0,
          }));
        case "/rest/v1/restaurant_insight_cost_events":
          if (init?.method === "POST") costId = body.id;
          return Promise.resolve(Response.json([{ id: costId }]));
        default:
          throw new Error(`Unexpected fixture request: ${url.pathname}`);
      }
    };
    for (tagged of [false, true]) {
      const response = await handlePublicReportShare(
        new Request(endpoint, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "question",
            requestId: crypto.randomUUID(),
            question: "What did the report find?",
          }),
        }),
      );
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { answer: "Fixture answer" });
    }
    assert.equal(inputs.length, 2);
    for (const label of ["Current", "Historical"]) {
      for (const part of ["headline", "context", "row", "summary"]) {
        assert.ok(inputs[0].includes(`${label} public ${part}`));
      }
    }
    assert.equal(inputs[1], inputs[0]);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of previous) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
});
