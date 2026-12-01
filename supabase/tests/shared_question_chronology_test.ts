import { strict as assert } from "node:assert";
import { handlePublicReportShare } from "../functions/restaurant-report-share/handler.ts";

const stamp = "2026-12-01T00:00:00Z";
const core = ["論点", "各レポートの記述", "採用した判断"];
const six = (row: (i: number) => string[]) =>
  Array.from({ length: 6 }, (_, i) => row(i));

// Capture the actual serialized request. Every fetch is answered locally, including
// the reservation, grant-bound read, stored-type history lookup and ledger receipts.
async function wire(columns: string[], rows: string[][], tight = false) {
  const env = {
    SUPABASE_URL: "https://db.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "synthetic",
    OPENAI_API_KEY: "synthetic",
  };
  const original = globalThis.fetch,
    old = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  const token = "a".repeat(64),
    grant = "b".repeat(64),
    id = "12345678-1234-4234-8234-123456789012";
  const question = tight
    ? "問".repeat(1997) + "🍽？"
    : "公式の予約欄と写真の状況は？";
  const padding = '"\\'.repeat(5200);
  const stages: string[] = [];
  let payload = "", cost = "";
  const sources = tight
    ? Array.from(
      { length: 4 },
      (_, i) => ({
        createdAt: `2026-11-${10 + i}`,
        report: JSON.stringify({
          keyFindings: [],
          keyMessage: `元資料${i}の要点`,
          detailedReport: padding,
          raw: "private-fixture",
        }),
      }),
    )
    : [];
  try {
    for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
    globalThis.fetch = (target, init) => {
      const url = new URL(String(target)), method = init?.method;
      if (url.href === "https://api.openai.com/v1/responses") {
        stages.push("provider");
        payload = String(init?.body);
        return Promise.resolve(
          Response.json({
            status: "completed",
            model: "gpt-6.1-terra",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "テスト回答" }],
              },
            ],
          }),
        );
      }
      assert.equal(url.origin, "https://db.invalid");
      const name = url.pathname.split("/").pop()!;
      stages.push(
        name === "restaurant_insight_cost_events" ? String(method) : name,
      );
      const report = JSON.stringify({
        keyFindings: [],
        merge: {},
        raw: "private-fixture",
        detailSections: [
          { id: "reconciliation", title: "同じ箇所の比較", columns, rows },
          ...(tight
            ? Array.from({ length: 10 }, () => ({ body: padding }))
            : []),
        ],
      });
      if (name === "restaurant_insight_reserve_shared_question") {
        return Promise.resolve(
          Response.json({ status: "ok", userId: id, reportId: id }),
        );
      }
      if (name === "restaurant_insight_read_open_share") {
        return Promise.resolve(
          Response.json({
            storeName: "試験店",
            createdAt: stamp,
            questionEnabled: true,
            report,
          }),
        );
      }
      if (name === "restaurant_insight_question_history") {
        return Promise.resolve(
          Response.json({ status: "ok", sources, omitted: 0 }),
        );
      }
      assert.equal(name, "restaurant_insight_cost_events");
      if (method === "POST") cost = JSON.parse(String(init?.body)).id;
      return Promise.resolve(Response.json([{ id: cost }]));
    };
    const result = await handlePublicReportShare(
      new Request("https://share.invalid", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Report-Share-Token": token,
          "X-Report-View-Grant": grant,
        },
        body: JSON.stringify({ action: "question", question, requestId: id }),
      }),
    );
    assert.equal(result.status, 200);
    assert.deepEqual(stages, [
      "restaurant_insight_reserve_shared_question",
      "restaurant_insight_read_open_share",
      "restaurant_insight_question_history",
      "POST",
      "provider",
      "PATCH",
    ]);
    const { input, instructions } = JSON.parse(payload);
    const size = new TextEncoder().encode(payload).length;
    assert.ok(size <= 32_000, `wire ${size}`);
    assert.ok(input.endsWith(`【質問】${question}`));
    if (tight) {
      assert.ok(size >= 31_990, `expected wire pressure, got ${size}`);
      for (let i = 0; i < 4; i++) assert.ok(input.includes(`元資料${i}の要点`));
    }
    assert.doesNotMatch(payload, /private-fixture|\uFFFD/);
    return { input: String(input), instructions: String(instructions) };
  } finally {
    globalThis.fetch = original;
    for (const [k, v] of old) {
      v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
    }
  }
}

const rowContains = (input: string, ...parts: string[]) =>
  input.split("\n").some((line) => parts.every((s) => line.includes(s)));
Deno.test("publication attributing an old check cannot crowd out a dated repair", async () => {
  const repaired = "2026-11-28に差し替えを確認済み。";
  const { input } = await wire(core, [
    ...six((
      i,
    ) => [
      `比較${i}`,
      "元資料: 2026-11-29に公開された統合版に、以前の旧表示を確認したと記載。",
      "旧版の記述。",
    ]),
    ["公式の写真", "初版では旧写真。", repaired],
  ]);
  assert.ok(
    rowContains(input, "公式の写真", repaired),
    "missing topic + actual November 28 repair",
  );
  assert.ok(
    !input.includes("比較0") ||
      input.indexOf(repaired) < input.indexOf("比較0"),
    "publication was ranked as a fresh check",
  );
});

Deno.test("failed later checks cannot crowd out a verified unresolved result", async () => {
  const negative = "予約リンクが存在しないことを確認しました。";
  const { input } = await wire(["論点", "確認日", "結果"], [
    ...six((
      i,
    ) => [`取得試行${i}`, "2026-11-30", "ページ取得不能。予約欄は未確認。"]),
    ["公式の予約欄", "2026-11-28", negative],
  ]);
  assert.ok(
    rowContains(input, "公式の予約欄", "2026-11-28", negative),
    "missing dated verified absence",
  );
  assert.ok(
    !input.includes("取得試行0") ||
      input.indexOf(negative) < input.indexOf("取得試行0"),
    "failed lookup ranked as a finding",
  );
});

Deno.test("a polite confirmed absence in core prose is ranked like a confirmed repair", async () => {
  const negative = "2026-11-30に予約リンクが存在しないことを確認しました。";
  const { input } = await wire(core, [
    ...six((
      i,
    ) => [`比較${i}`, "2026-11-10に旧表示を観測した。", "旧版の記述。"]),
    ["否定確認", "元資料の参考情報", negative],
  ], true);
  assert.ok(
    rowContains(input, "否定確認", negative),
    "missing polite confirmed absence",
  );
});

Deno.test("multiline corrections survive in the actual 32k wire, not just in row rank", async () => {
  const repair = "2026-11-28に公式写真の差し替えを確認済み。";
  const old = "2026-11-10に旧写真を確認した。";
  const { input } = await wire(core, [
    ...six((
      i,
    ) => [`別の論点${i}`, "2026-11-11に旧表示を確認した。", "比較資料。"]),
    [
      "公式写真の比較",
      `${old}\n${"過去の記述。".repeat(220)}\n${repair}`,
      "掲載資料の比較。",
    ],
  ], true);
  assert.ok(
    rowContains(input, "公式写真の比較", repair),
    "row survived but its decisive tail did not",
  );
});

Deno.test("a compacted row retains its subject even if the check date is the first column", async () => {
  const confirmed = "未対応のままであることを確認しました。";
  const { input } = await wire(["確認日", "媒体・欄", "元資料", "結果"], [
    ["2026-11-28", "公式の予約欄", "古い資料。".repeat(600), confirmed],
  ]);
  assert.ok(
    rowContains(input, "公式の予約欄", "2026-11-28", confirmed),
    "dated result lost its subject",
  );
});

Deno.test("a long cell keeps the whole verified prefix and later withdrawal, without upgrading a plan", async () => {
  const verified = "2026-11-28に公式写真の差し替えを確認しました。";
  const withdrawn = "ただし、この確認結果は取り消され、現在の表示は不明。";
  const { input, instructions } = await wire(core, [
    [
      "公式写真の比較",
      `${verified}\n${"補足説明。".repeat(250)}\n${withdrawn}`,
      "2026-12-05に再確認する予定。",
    ],
    ...six((
      i,
    ) => [
      `確認予定${i}`,
      "次の更新を待つ。",
      "2026-12-15に写真の更新を確認する予定。",
    ]),
  ], true);
  assert.ok(
    rowContains(input, "公式写真の比較", verified, withdrawn),
    "a later qualification was detached from the earlier check",
  );
  assert.match(input, /省略[^\n]*現状未確認/);
  assert.match(instructions, /予定日[^\n]*観測日/);
});

Deno.test("do not serialize a decisive-looking prefix of an oversized qualified assertion", async () => {
  const prefix = "2026-11-30に修正済みと確認しましたが、";
  const { input } = await wire(core, [[
    "公式の予約欄",
    `${prefix}${
      "資料の照合にあたり、".repeat(600)
    }現物は確認できませんでした。`,
    "照合記録。",
  ]], true);
  assert.ok(
    !input.includes(prefix),
    "partial claim can read as a successful verification",
  );
  assert.match(input, /省略[^\n]*現状未確認/);
});

Deno.test("a labeled observed result can state a negative directly without another verification verb", async () => {
  const finding = "公式ページには依然として予約リンクがない。";
  const { input } = await wire(["論点", "確認日", "結果"], [
    ...six((i) => [`取得試行${i}`, "2026-11-30", "取得できず、状況は未確認。"]),
    ["公式の予約欄", "2026-11-28", finding],
  ]);
  assert.ok(rowContains(input, "公式の予約欄", "2026-11-28", finding));
});

Deno.test("excerpting a source account does not erase the producer's separate qualification", async () => {
  const oldCheck = "2026-11-28に旧表示を確認しました。";
  const decision = "その記録は別店舗のものだったため、該当店の現状は不明。";
  const { input } = await wire(core, [[
    "公式の予約欄",
    `${"補足説明。".repeat(600)}\n${oldCheck}`,
    decision,
  ]], true);
  assert.ok(rowContains(input, "公式の予約欄", oldCheck, decision));
});

Deno.test("opposite decisions with the same closing sentence stay distinct on the wire", async () => {
  const check = "2026-11-28に公式予約リンクが存在しないことを確認しました。";
  const report = "過去の記載。".repeat(600) + check;
  const end = "監査ログに記録しました。";
  const withdraw = "別店舗の記録だったため、この指摘を撤回します。";
  const accept = "対象店舗に間違いがないため、この指摘を採用します。";
  for (const decision of [withdraw, accept]) {
    const { input } = await wire(core, [["公式の予約欄", report, decision + end]], true);
    assert.ok(rowContains(input, "公式の予約欄", check, decision + end));
  }
});

Deno.test("omit a dependent finding when its full decision cannot travel", async () => {
  const check = "2026-11-28に公式予約リンクが存在しないことを確認しました。";
  const decision = "判断の背景。".repeat(3000) + "他店の記録につき撤回。ログに記録。";
  const { input } = await wire(core, [["公式予約欄", check, decision]], true);
  assert.ok(!input.includes(check));
  assert.match(input, /省略[^\n]*現状未確認/);
});
