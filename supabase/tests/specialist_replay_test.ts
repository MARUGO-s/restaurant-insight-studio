import { strict as assert } from "node:assert";
import { executeJob } from "../functions/restaurant-analysis/core.ts";
import { evidenceUrl, qualityInput } from "./report_quality_fixture.ts";

type Row = Record<string, any>;
type Specialist = "market" | "gourmet";

function worker(key: Specialist) {
  const costs: Row[] = [], finishes: Row[] = [], saved: Row = {};
  const state = { reads: 0, writes: 0, failRead: false, failFinish: true, addedCheckpoints: 0 };
  const db = {
    from(table: string) {
      assert.equal(table, "restaurant_insight_cost_events");
      const filters: [string, unknown][] = [];
      const query = {
        insert(row: Row) { state.writes++; costs.push(structuredClone(row)); return { error: null }; },
        update(row: Row) { state.writes++; Object.assign(costs.at(-1)!, structuredClone(row)); return query; },
        select() { state.reads++; return query; },
        eq(field: string, value: unknown) { filters.push([field, value]); return query; },
        maybeSingle() {
          if (state.failRead) return { error: { message: "ledger unavailable" } };
          return { data: costs.find(row => filters.every(([k, v]) => row[k] === v)), error: null };
        },
      };
      return query;
    },
    async rpc(name: string, args: Row) {
      if (name === "restaurant_insight_checkpoint_job") {
        if (args.p_output.specialistReceipt) state.addedCheckpoints++;
        Object.assign(saved, structuredClone(args.p_output));
      } else if (name === "restaurant_insight_finish_job") {
        if (state.failFinish && !args.p_error) {
          state.failFinish = false;
          return { error: { message: "finish unavailable" } };
        }
        finishes.push(structuredClone(args));
        Object.assign(saved, structuredClone(args.p_output));
      }
      return { data: true, error: null };
    },
  };
  return { costs, saved, state, finish: () => finishes.at(-1)!, execute: (attempts: number) =>
    executeJob(db, { id: key + "-job", job_key: key, lease_token: "lease", attempts, output: structuredClone(saved) },
      { user_id: "owner", id: "run", input: qualityInput }) };
}

async function exercise(key: Specialist, test: (db: ReturnType<typeof worker>, sent: string[]) => Promise<void>, partial = false) {
  const previous = globalThis.fetch, sent: string[] = [];
  const env = key === "market" ? "OPENAI_API_KEY" : "GEMINI_API_KEY", original = Deno.env.get(env);
  Deno.env.set(env, "offline-fixture");
  globalThis.fetch = async (target, init) => {
    sent.push(String(target));
    assert.equal(init?.method, "POST");
    if (key === "market") {
      const status = partial ? "incomplete" : "completed";
      const response = { id: "resp_market", status, output_text: "市場の調査記録",
        output: [{ type: "web_search_call", status: "completed", action: { sources: [{ url: evidenceUrl }] } }] };
      return new Response("data: " + JSON.stringify({ type: "response." + status, response }) + "\n\n");
    }
    const inventory = [["夜のコース", "4,500円", "二名から", "公式", evidenceUrl]];
    return Response.json({ candidates: [{ finishReason: partial ? "MAX_TOKENS" : "STOP",
      content: { parts: [{ text: "媒体の調査記録\n<MENU_INVENTORY>" + JSON.stringify(inventory) + "</MENU_INVENTORY>" }] },
      groundingMetadata: { groundingChunks: [{ web: { uri: evidenceUrl } }] } }] });
  };
  try { await test(worker(key), sent); }
  finally {
    globalThis.fetch = previous;
    if (original === undefined) Deno.env.delete(env); else Deno.env.set(env, original);
  }
}

for (const key of ["market", "gourmet"] as const) {
  Deno.test(key + ": a failed finish reuses the parsed, metered checkpoint without another request or cost write", async () => {
    await exercise(key, async (db, sent) => {
      await db.execute(1);
      assert.equal(db.state.reads, 0);
      assert.equal(db.costs.length, 1);
      assert.match(db.finish().p_error, /finish unavailable/);
      assert.equal(db.finish().p_output.specialistReceipt.attempt, 1);
      assert.equal(db.saved.specialistReceipt.attempt, 1);
      assert.deepEqual(db.saved.toolSources, [evidenceUrl]);
      if (key === "gourmet") {
        assert.equal(db.saved.menuInventory[0].price, "4,500円");
        // Like jsonb storage, returning object keys in a different order is harmless.
        db.saved.menuInventory[0] = Object.fromEntries(Object.entries(db.saved.menuInventory[0]).reverse());
      }
      const before = structuredClone(db.saved), writes = db.state.writes;
      await db.execute(2);
      assert.equal(db.finish().p_error, null);
      assert.deepEqual(db.finish().p_output, before);
      assert.equal(db.state.reads, 1);
      assert.equal(db.state.writes, writes);
      assert.equal(sent.length, 1);
    });
  });

  Deno.test(key + ": unverified specialist answers are neither accepted nor automatically repurchased", async () => {
    await exercise(key, async (db, sent) => {
      await db.execute(1);
      const saved = structuredClone(db.saved), row = structuredClone(db.costs[0]), writes = db.state.writes;
      const cases = ["id", "user_id", "run_id", "job_id", "provider", "operation", "attempt_number", "request_status",
        "provider_response_id", "response_status", "request_phase", "text", "toolSources", "partial", "specialistReceipt", "missing receipt", "unavailable",
        ...(key === "gourmet" ? ["finish_reasons", "menuInventory", "directPages"] : [])];
      for (const field of cases) {
        Object.assign(db.saved, structuredClone(saved));
        db.costs[0] = structuredClone(row);
        db.state.failRead = field === "unavailable";
        if (field === "missing receipt") delete db.saved.specialistReceipt;
        else if (field in db.saved && !["id", "provider"].includes(field)) db.saved[field] = "changed";
        else if (field in row.request_metadata) db.costs[0].request_metadata[field] = "changed";
        else db.costs[0][field] = "changed";
        await db.execute(2);
        assert.equal(db.finish().p_retryable, false, field);
        assert.equal(db.finish().p_output, null, field);
        assert.match(db.finish().p_error, /照合/, field);
      }
      assert.equal(db.state.writes, writes);
      assert.equal(sent.length, 1);
    });
  });

  Deno.test(key + ": incomplete answers retain normal retry behavior", async () => {
    await exercise(key, async (db, sent) => {
      await db.execute(1);
      assert.equal(db.saved.specialistReceipt, undefined);
      assert.equal(db.finish().p_output.status, "partial");
      assert.equal(db.finish().p_retryable, true);
      assert.equal(sent.length, 1);
    }, true);
  });

  Deno.test(key + ": normal completion makes no extra checkpoint or cost lookup", async () => {
    await exercise(key, async (db, sent) => {
      db.state.failFinish = false;
      await db.execute(1);
      assert.equal(db.state.addedCheckpoints, 0);
      assert.equal(db.finish().p_error, null);
      assert.equal(db.finish().p_output.status, "done");
      assert.equal(db.state.reads, 0);
      assert.equal(sent.length, 1);
    });
  });
}

Deno.test("gourmet: fenced MENU_INVENTORY parses cleanly and malformed MENU_INVENTORY preserves acquired note for retry", async () => {
  const previous = globalThis.fetch, original = Deno.env.get("GEMINI_API_KEY");
  Deno.env.set("GEMINI_API_KEY", "offline-fixture");
  let calls = 0;
  const prompts: string[] = [];
  globalThis.fetch = async (_target, init) => {
    calls++;
    const payload = JSON.parse(String(init?.body));
    prompts.push(payload.contents[0].parts[0].text);
    if (calls === 1) {
      // Malformed inventory on attempt 1, but valuable research prose was acquired.
      return Response.json({
        candidates: [{
          finishReason: "STOP",
          content: { parts: [{ text: "貴重な初回グルメ調査ノート（コース条件を確認）\n<MENU_INVENTORY>[broken</MENU_INVENTORY>" }] },
          groundingMetadata: { groundingChunks: [{ web: { uri: evidenceUrl } }] },
        }],
      });
    }
    const inventory = [["季節のコース", "6,000円", "2名から", "食べログ", evidenceUrl]];
    return Response.json({
      candidates: [{
        finishReason: "STOP",
        content: { parts: [{ text: "補完完了した調査ノート\n<MENU_INVENTORY>\n```json\n" + JSON.stringify(inventory) + "\n```\n</MENU_INVENTORY>" }] },
        groundingMetadata: { groundingChunks: [{ web: { uri: evidenceUrl } }] },
      }],
    });
  };
  try {
    const db = worker("gourmet");
    db.state.failFinish = false;
    await db.execute(1);
    assert.equal(db.finish().p_retryable, true);
    assert.match(db.finish().p_error, /MENU_INVENTORY/);
    assert.ok(db.saved.text.includes("貴重な初回グルメ調査ノート"));
    assert.deepEqual(db.saved.toolSources, [evidenceUrl]);

    await db.execute(2);
    assert.ok(prompts[1].includes("貴重な初回グルメ調査ノート"));
    assert.equal(db.finish().p_error, null);
    assert.equal(db.finish().p_output.status, "done");
    assert.equal(db.finish().p_output.menuInventory.length, 1);
    assert.equal(db.finish().p_output.menuInventory[0].name, "季節のコース");
  } finally {
    globalThis.fetch = previous;
    if (original === undefined) Deno.env.delete("GEMINI_API_KEY"); else Deno.env.set("GEMINI_API_KEY", original);
  }
});
