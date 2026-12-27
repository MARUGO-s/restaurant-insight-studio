/* Disposable PostgreSQL/WASM integration; no network or production credentials.
 * NODE_PATH=<directory containing @electric-sql/pglite> node scripts/firecrawl-pilot-pg-check.cjs
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const migrations = path.resolve(__dirname, "../supabase/migrations");
const pilot = "20261227080000_restaurant_insight_firecrawl_pilot.sql";
const reserve = "public.restaurant_insight_reserve_firecrawl";
const owner = "00000000-0000-4000-8000-000000000001";
const stranger = "00000000-0000-4000-8000-000000000002";
const lease = "00000000-0000-4000-8000-000000000003";
const newLease = "00000000-0000-4000-8000-000000000004";

async function main() {
  const db = new PGlite();
  const scalar = async (sql, values) => Object.values((await db.query(sql, values)).rows[0])[0];
  const run = (status = "running", deadline = "infinity") => scalar("insert into public.restaurant_insight_runs(user_id,status,deadline_at) values($1,$2,$3) returning id", [owner, status, deadline]);
  const job = (id, kind = "gourmet", until = "infinity") => scalar("insert into public.restaurant_insight_jobs(run_id,job_key,status,attempts,lease_token,lease_until) values($1,$2,'running',1,$3,$4) returning id", [id, kind, lease, until]);
  const call = (id, token = lease) => scalar(`select ${reserve}($1,$2)`, [id, token]);
  const all = async () => (await db.query("select * from public.restaurant_insight_cost_events order by id")).rows;
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      grant usage on schema auth to authenticated,service_role;
      create schema cron; create function cron.schedule(text,text,text) returns bigint language sql as $$select 1::bigint$$;
      create schema net; create table net.http_request_queue(id int); create table net._http_response(id int);
      -- Model a managed project's automatic role grants as well as explicit grants.
      alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;`);
    for (const file of fs.readdirSync(migrations).filter(x => x.endsWith(".sql") && x <= "20261031070000_restaurant_insight_durable_jobs.sql").sort()) {
      await db.exec(fs.readFileSync(path.join(migrations, file), "utf8")
        .replace("create extension if not exists pg_cron;", "").replace("create extension if not exists pg_net;", ""));
    }
    await db.query("insert into auth.users(id) values($1),($2)", [owner, stranger]);
    const active = await run();
    const gourmet = await job(active);
    const market = await job(active, "market");
    const expired = await job(await run(), "gourmet", "-infinity");
    const pastDeadline = await job(await run("running", "-infinity"));
    const closed = await job(await run("failed"));
    await db.query("insert into public.restaurant_insight_cost_events(user_id,run_id,operation,provider,model,request_status,measurement_status,pricing_as_of,list_price_usd) values($1,$2,'market_research','OpenAI','existing','succeeded','complete',current_date,1)", [owner, active]);
    const historic = await all();
    const migration = path.join(migrations, pilot);
    if (fs.existsSync(migration)) await db.exec(fs.readFileSync(migration, "utf8"));
    assert.equal(await scalar("select to_regprocedure($1) is not null", [`${reserve}(uuid,uuid)`]), true, "missing service-only Firecrawl reservation");
    assert.deepEqual(await all(), historic);
    for (const role of ["anon", "authenticated", "service_role"]) {
      assert.equal(await scalar("select has_function_privilege($1,$2,'EXECUTE')", [role, `${reserve}(uuid,uuid)`]), role === "service_role");
    }
    await db.exec("set role service_role");
    assert.equal(await call(gourmet, newLease), null);
    assert.equal(await call(market), null);
    assert.equal(await call(expired), null);
    assert.equal(await call(pastDeadline), null);
    assert.equal(await call(closed), null);
    assert.deepEqual(await all(), historic);
    const receipt = await call(gourmet);
    assert.ok(receipt);
    const [pending] = (await all()).filter(row => row.provider === "Firecrawl");
    assert.deepEqual([pending.id, pending.user_id, pending.run_id, pending.job_id, pending.request_status,
      pending.measurement_status, pending.usage.firecrawl_credits, pending.list_price_usd],
    [receipt, owner, active, gourmet, "unknown", "unknown", null, null]);
    assert.equal(await call(gourmet), null);
    await db.query("update public.restaurant_insight_jobs set lease_token=$1,attempts=2 where id=$2", [newLease, gourmet]);
    assert.equal(await call(gourmet, newLease), null);
    await db.query(`update public.restaurant_insight_cost_events set usage='{"firecrawl_credits":1}', request_status='succeeded',
      measurement_status='complete' where id=$1 and user_id=$2`, [receipt, owner]);
    await db.exec("reset role; set role authenticated");
    await scalar("select set_config('request.jwt.claim.sub',$1,false)", [stranger]);
    assert.deepEqual(await all(), []);
    await scalar("select set_config('request.jwt.claim.sub',$1,false)", [owner]);
    assert.equal(await scalar("select usage->>'firecrawl_credits' from public.restaurant_insight_cost_events where id=$1", [receipt]), "1");
    await assert.rejects(call(gourmet), { code: "42501" });
    await db.exec("reset role");
    assert.deepEqual((await all()).filter(row => row.provider !== "Firecrawl"), historic);
    console.log("Firecrawl SQL: lease/deadline/scope, one attempt across retries, historical rows, service ACL and owner-only usage passed");
  } finally { await db.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
