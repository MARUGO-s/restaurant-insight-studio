// In-memory PostgreSQL only. Supply @electric-sql/pglite@0.3.15 via NODE_PATH.
const { PGlite } = require("@electric-sql/pglite");
const { pgcrypto } = require("@electric-sql/pglite/contrib/pgcrypto");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
(async () => {
  const db = new PGlite({ extensions: { pgcrypto } });
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
 create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,deleted_at timestamptz,is_anonymous boolean,banned_until timestamptz);
 create function auth.uid() returns uuid language sql stable as $$select null::uuid$$;
 create schema extensions; create extension pgcrypto with schema extensions;
 create schema cron; create function cron.schedule(text,text,text) returns bigint language sql as $$select 1::bigint$$;
 create schema net; create table net.http_request_queue(id bigint); create table net._http_response(id bigint);
 create schema vault; create view vault.decrypted_secrets as select null::uuid id,null::timestamptz updated_at,null::text name,null::text decrypted_secret where false;`);
    const dir = path.join(__dirname, "../migrations");
    for (
      const name of fs.readdirSync(dir).filter((n) =>
        n.endsWith(".sql") && n <= "20261210010000_restaurant_insight_selected_hermes_merge.sql"
      ).sort()
    ) {
      let sql = fs.readFileSync(path.join(dir, name), "utf8");
      if (name === "20261031070000_restaurant_insight_durable_jobs.sql") {
        sql = sql.replace("create extension if not exists pg_net;", "").replace(
          "create extension if not exists pg_cron;",
          "",
        );
      }
      await db.exec(sql);
    }
    const owner = randomUUID(),
      other = randomUUID(),
      appId = randomUUID(),
      h = randomUUID(),
      otherId = randomUUID(),
      unselected = randomUUID();
    const one = async (q, p = []) => (await db.query(q, p)).rows[0];
    await db.query("insert into auth.users(id) values($1),($2)", [owner, other]);
    for (const [id, uid] of [[h, owner], [otherId, other], [unselected, owner]]) {
      await db.query(
        `insert into public.restaurant_insight_hermes_reports(id,owner_id,store_slug,store_name,report_date,revision,content_sha256,report_html)
 values($1,$2,'marugo-yotsuya','隔離店舗','2020-01-01',$3,repeat('a',63)||$4,'<p>隔離原本</p>')`,
        [id, uid, id === unselected ? 2 : 1, id === unselected ? "b" : "a"],
      );
    }
    await db.query(
      `insert into public.restaurant_insight_reports (id,user_id,store_name,store_url,selected_sites,agents,critique,report) values ($1,$2,'隔離店舗','https://marugo-s.com/yotsuya/','[{}]','[]','','隔離')`,
      [appId, owner],
    );
    const input = {
      mode: "merge",
      storeName: "隔離店舗",
      storeUrl: "https://marugo-s.com/yotsuya/",
      selectedSites: [{ id: "official" }],
      reportIds: [appId],
      hermesReportIds: [h],
    };
    const queue = (ids, hs) =>
      one("select public.restaurant_insight_queue_merge_run($1,$2) id", [owner, {
        ...input,
        reportIds: ids,
        hermesReportIds: hs,
      }]);
    await db.exec("set role service_role");
    const { id: run } = await queue([appId], [h]);
    await db.exec("reset role");
    assert.deepEqual(
      (await one("select input from public.restaurant_insight_runs where id=$1", [run])).input,
      input,
    );
    const dispatch = "a".repeat(64);
    const { id: job } = await one(
      `update public.restaurant_insight_jobs set dispatched_at=now(),dispatch_token_hash=encode(extensions.digest($2,'sha256'),'hex') where run_id=$1 returning id`,
      [run, dispatch],
    );
    const claimed =
      (await one("select public.restaurant_insight_claim_job($1,$2) as value", [job, dispatch])).value;
    assert.deepEqual(claimed.run.input, input);
    const lease = claimed.job.lease_token;
    const source = (id, l = lease) =>
      one("select public.restaurant_insight_selected_hermes_source($1,$2,$3) d", [job, l, id]);
    await db.exec("set role service_role");
    assert.equal((await source(h)).d.report_html, "<p>隔離原本</p>");
    for (const id of [otherId, unselected, appId, randomUUID()]) assert.equal((await source(id)).d, null);
    assert.equal((await source(h, randomUUID())).d, null);
    // An ancestor changed after enqueue: recheck from the claimed selection,
    // before returning any HTML to the worker, even for a valid lease.
    await db.exec('reset role; begin');
    await db.query("update public.restaurant_insight_reports set source='merged',source_report_ids=array[$2::uuid,$3::uuid] where id=$1", [appId, h, randomUUID()]);
    await db.exec('set role service_role');
    assert.equal((await source(h)).d, null, 'a now-overlapping original must not be returned');
    await db.exec('rollback; set role service_role');
    await assert.rejects(db.query("select * from public.restaurant_insight_hermes_reports"), {
      code: "42501",
    });
    await db.exec("reset role");
    for (const role of ["authenticated", "anon"]) {
      await db.exec("set role " + role);
      await assert.rejects(source(h), { code: "42501" });
      await db.exec("reset role");
    }
    await db.exec("begin");
    await db.query(
      "update public.restaurant_insight_hermes_reports set owner_id=$1,store_slug='transferred-fixture' where id=$2",
      [other, h],
    );
    assert.equal((await source(h)).d, null);
    await db.exec("rollback; set role service_role");
    const row = {
      store_name: input.storeName,
      store_url: input.storeUrl,
      selected_sites: input.selectedSites,
      agents: [],
      critique: "隔離",
      report: "架空の統合結果",
      report_sources: ["https://marugo-s.com/yotsuya/"],
      source: "merged",
      source_report_ids: [appId, h],
    };
    const receipt =
      (await one("select public.restaurant_insight_finish_job($1,$2,$3,null,true) as value", [job, lease, {
        report_row: row,
      }])).value;
    assert.equal(receipt.status, "done");
    assert.equal((await source(h)).d, null);
    await db.exec("reset role");
    const saved = await one(
      "select user_id,source,source_report_ids,report_sources from public.restaurant_insight_reports where id=$1",
      [receipt.report_id],
    );
    assert.deepEqual(saved, {
      user_id: owner,
      source: "merged",
      source_report_ids: [appId, h],
      report_sources: row.report_sources,
    });
    for (
      const [ids, hs] of [
        [[appId], [otherId]],
        [[], [h, unselected]],
        [[appId], [randomUUID()]],
        [[], [unselected]],
        [[unselected], [unselected]],
        [[], [unselected, unselected]],
        [[appId], [...Array(8)].map(() => randomUUID())],
        [[appId], null],
        [[appId], ["not-a-uuid"]],
      ]
    ) await assert.rejects(queue(ids, hs));
    assert.equal((await one("select count(*)::int n from public.restaurant_insight_runs")).n, 1);
    assert.equal((await one("select count(*)::int n from public.restaurant_insight_report_shares")).n, 0);
    const merged = async (parents) => {
      const id=randomUUID();
      await db.query(`insert into public.restaurant_insight_reports (id,user_id,store_name,store_url,selected_sites,agents,critique,report,source,source_report_ids) values ($1,$2,'隔離店舗','https://marugo-s.com/yotsuya/','[{}]','[]','','隔離','merged',$3)`, [id,owner,parents]);
      return id;
    };
    const nested = await merged([receipt.report_id, appId]);
    for (const prior of [receipt.report_id, nested]) {
      for (const id of [h, unselected]) await assert.rejects(queue([prior],[id]), {code:'22023'});
    }
    const next = randomUUID();
    await db.query(`insert into public.restaurant_insight_hermes_reports(id,owner_id,store_slug,store_name,report_date,revision,content_sha256,report_html) values($1,$2,'marugo-yotsuya','隔離店舗','2020-01-02',1,repeat('c',64),'<p>別号</p>')`,[next,owner]);
    for (const unknown of [randomUUID(), otherId]) {
      await assert.rejects(queue([await merged([appId,unknown])], [next]), {code:'22023'});
    }
    await assert.rejects(queue([nested,appId],[next]), {code:'22023'});
    const cycle=await merged([appId,h]);
    await db.query('update public.restaurant_insight_reports set source_report_ids=array[$1::uuid,$2::uuid] where id=$1',[cycle,appId]);
    await assert.rejects(queue([cycle],[next]), {code:'22023'});
    let deep=receipt.report_id;
    for (let i=0;i<33;i++) deep=await merged([deep,appId]);
    await assert.rejects(queue([deep],[next]), {code:'22023'});
    let wide=receipt.report_id;
    for (let i=0;i<13;i++) { const sibling=await merged([wide,appId]); wide=await merged([sibling,wide]); }
    await assert.rejects(queue([wide],[next]), {code:'22023'});
    assert.ok((await queue([nested],[next])).id, 'nested prior + different week remains eligible');
    console.log(
      "PASS typed queue → claim → exact leased source → saved owner-only merged row; count/UUID/owner gates, no human EXECUTE/direct service SELECT or share",
    );
  } finally {
    await db.close();
  }
})().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
