import { strict as assert } from "node:assert";
import { type Baseline, type ResearchInput, type SocialScope, planSocialResearch, reuseInfo, deltaInstructions, parseDelta, mergeDelta } from "../functions/restaurant-analysis/social-reuse.ts";

const day = 86_400_000;
const now = new Date("2026-12-14T11:00:00.000Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
const post = "https://x.com/fixture/status/123456789";
const tabelog = { id: "tabelog", name: "食べログ", url: "https://tabelog.com/tokyo/A1309/A130903/13245351/" };
const gnavi = { id: "gurunavi", name: "ぐるなび", url: "https://r.gnavi.co.jp/abcd00001234/" };
const extra = { id: "hitosara", name: "ヒトサラ", url: "" };
const input: ResearchInput = { storeName: "テスト店 四谷", storeUrl: "https://fixture.example/yotsuya/", groupName: "テスト系列",
  researchFocus: "予約条件と会食の利用例を照合", referencePrompt: "個室の案内は人数を併記する。", selectedSites: [tabelog, gnavi] };
const expanded = { ...input, selectedSites: [...input.selectedSites, extra] };

function baseline(lastAge = 30 * day, fullAge = lastAge, scope: SocialScope = "social_recent"): Baseline {
  const previous = planSocialResearch(input, "owner", scope, ago(lastAge));
  const reuse = reuseInfo(previous, [post]);
  if (fullAge !== lastAge) {
    reuse.mode = "incremental";
    reuse.fullResearchAt = ago(fullAge).toISOString();
  }
  return { reportId: "report", runId: "run", userId: "owner", input, runStatus: "done", startedAt: previous.updatedAt,
    output: { status: "done", xSearchPerformed: true, researchComplete: true, reuse,
      text: "利用者の投稿に料理への好意と提供時間への指摘がある。予約時の状況は不明。".repeat(32),
      sources: [post], toolSources: [post] } };
}

const plan = (saved: Baseline, current: ResearchInput = input, scope: SocialScope = "social_recent") =>
  planSocialResearch(current, "owner", scope, now, saved);

Deno.test("monthly X updates preserve the full research anchor, seven-day overlap and moving UTC year boundary", () => {
  const saved = baseline(30 * day, 61 * day);
  const recent = plan(saved);
  const history = plan(baseline(30 * day, 61 * day, "social_history"), input, "social_history");
  for (const result of [recent, history]) {
    assert.equal(result.mode, "incremental");
    assert.equal(result.fullResearchAt, ago(61 * day).toISOString());
    assert.equal(result.updatedAt, now.toISOString());
    assert.equal(result.baseline?.output.text, saved.output.text);
  }
  assert.deepEqual([recent.fromDate, recent.toDate], ["2026-11-07", "2026-12-15"]);
  assert.deepEqual([history.fromDate, history.toDate], [undefined, "2025-12-14"]);
  assert.equal(history.baseline?.output.reuse?.toDate, "2025-11-14");
  assert.equal(history.toDate, planSocialResearch(input, "owner", "social_recent", now).fromDate);
});

Deno.test("verified notes expire at 45 days since update or 90 days since full research", () => {
  for (const current of [input, expanded]) {
    assert.equal(plan(baseline(45 * day - 1, 90 * day - 1), current).mode, "incremental");
    for (const saved of [baseline(45 * day), baseline(day, 90 * day), baseline(30 * day, 91 * day), baseline(30 * day, day)]) {
      const result = plan(saved, current);
      assert.equal(result.mode, "full");
      assert.equal(result.baseline, undefined);
      assert.equal(result.fullResearchAt, now.toISOString());
    }
  }
});

Deno.test("monthly reuse and changed media require affirmative X search, completion and versioned receipts", () => {
  assert.equal(plan(baseline(7 * day)).mode, "incremental");
  for (const change of [
    (s: Baseline) => delete s.output.xSearchPerformed,
    (s: Baseline) => s.output.xSearchPerformed = false,
    (s: Baseline) => delete s.output.researchComplete,
    (s: Baseline) => s.output.researchComplete = false,
    (s: Baseline) => delete s.output.reuse,
    (s: Baseline) => s.output.reuse!.version = 2,
  ]) {
    const old = baseline(7 * day), recent = baseline(day);
    change(old); change(recent);
    assert.equal(plan(old).mode, "full", String(change));
    assert.equal(plan(recent, expanded).mode, "full", String(change));
  }
  const legacy = baseline(7 * day - 1);
  delete legacy.output.xSearchPerformed;
  delete legacy.output.researchComplete;
  delete legacy.output.reuse;
  assert.equal(plan(legacy).mode, "incremental");
});

Deno.test("same branch accepts additions and removals only with matching store evidence", () => {
  for (const changed of [expanded, { ...input, selectedSites: [tabelog] }, { ...input, groupName: undefined },
    { ...input, groupName: "", selectedSites: [extra, tabelog] }]) {
    for (const result of [plan(baseline(), changed), plan({ ...baseline(), input: changed })]) {
      assert.equal(result.mode, "incremental");
      assert.equal(result.reason, "same_branch_new_media");
    }
  }
  for (const changed of [
    { ...expanded, storeName: "テスト店 新宿" }, { ...expanded, storeUrl: "https://fixture.example/shinjuku/" },
    { ...expanded, groupName: "別の系列" }, { ...expanded, selectedSites: [gnavi, extra] },
    { ...expanded, selectedSites: [{ ...tabelog, url: tabelog.url.replace("13245351", "13245352") }, gnavi, extra] },
    { ...expanded, selectedSites: [tabelog, { ...gnavi, url: "https://r.gnavi.co.jp/abcd00009999/" }, extra] },
  ]) assert.equal(plan(baseline(), changed).mode, "full", JSON.stringify(changed));
  for (const url of ["", "https://tabelog.com/tokyo/", tabelog.url.replace("tabelog.com", "tabelog.com.invalid")]) {
    const unpinned = { ...input, selectedSites: [{ ...tabelog, url }] };
    assert.equal(plan({ ...baseline(), input: unpinned }, { ...unpinned, selectedSites: [...unpinned.selectedSites, extra] }).mode, "full", url);
  }
});

Deno.test("changed focus or reference materials always require fresh research even at the same branch", () => {
  for (const current of [input, expanded]) {
    for (const changes of [{ researchFocus: "昼の会食を調査" }, { researchFocus: undefined },
      { referencePrompt: "個室の案内は利用時間も併記する。" }, { referencePrompt: undefined }]) {
      assert.equal(plan(baseline(day), { ...current, ...changes }).mode, "full", JSON.stringify(changes));
    }
  }
});

Deno.test("a media change carries only recorded X posts and leaves the previous receipt intact", () => {
  const saved = baseline();
  saved.identityNotes = "過去の市場調査で確認した案内";
  saved.output.sources.push(gnavi.url, "https://x.com/fixture/status/999");
  saved.output.toolSources!.push(gnavi.url, "https://x.com/fixture");
  const original = structuredClone(saved);
  const updated = plan(saved, expanded);
  assert.equal(updated.reason, "same_branch_new_media");
  assert.equal(updated.baseline?.identityNotes, undefined);
  assert.deepEqual(updated.baseline?.output.sources, [post]);
  assert.deepEqual(updated.baseline?.output.toolSources, [post]);
  assert.deepEqual(saved, original);
});

Deno.test("changed listings require a current review and never append the previous listing note", () => {
  const old = baseline();
  old.output.text += "以前の指定媒体の案内";
  const p = plan(old, expanded);
  const instruction = deltaInstructions(p, "social_recent");
  const note = "過去の声と今月の投稿を区別し、今回の媒体で確認できた範囲に限定する。".repeat(35) + post;
  const schema = instruction.split("\n").find(line => line.startsWith("<DELTA_AUDIT>"))!;
  assert.match(schema, /"currentTargetsReviewed":true/);
  assert.equal(parseDelta(note + schema.replace('"currentTargetsReviewed":true,', ''), p), null);
  assert.equal(parseDelta(note.slice(0, 300) + schema, p), null);
  const result = parseDelta(note + schema, p)!;
  const merged = mergeDelta(p, { text: result.text, sources: [] }, result.audit);
  assert.equal(merged.text, note);
  assert.deepEqual(merged.sources, [post]);
});
