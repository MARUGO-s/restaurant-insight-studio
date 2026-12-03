// Native PostgreSQL acceptance, no live URL or credentials. Run as a nonroot user:
// PG_BIN=/path/to/bin NODE_PATH=/path/to/node_modules TMPDIR=/private/scratch \
//   node scripts/hermes-cloud-ingest-pg-test.cjs [--baseline]
// Requires pg 8 and initdb/pg_ctl with pgcrypto. PG_LIB is optional for bundled binaries.
'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');
const { Client } = require('pg');

const migrationDir = path.join(__dirname, '../supabase/migrations');
const migration = '20261203130000_restaurant_insight_cloud_hermes_ingest.sql';
const table = 'public.restaurant_insight_hermes_reports';
const binding = 'ris_hermes_cloud_ingest.owner_binding';
const bind = 'ris_hermes_cloud_ingest.bind_owner';
const legacy = 'public.restaurant_insight_import_hermes_report';
const ingest = 'public.restaurant_insight_cloud_ingest_hermes';
const verify = 'public.restaurant_insight_cloud_verify_hermes';
const one = async (c, sql, params) => (await c.query(sql, params)).rows[0];
const rejects = (call, code) => assert.rejects(call, { code });
const hash = html => createHash('sha256').update(html, 'utf8').digest('hex');
const day = '2026-12-03';
const slug = 'marugo-s';
const html = '<html lang="ja">架空の週次報告\r\n</html>\n';
const sha = hash(html);
const save = async (c, s = slug, d = day, h = html, digest = hash(h)) => (await one(c,
  `select ${ingest}($1::text,$2::date,$3::text,$4::text) as receipt`, [s, d, h, digest])).receipt;
const status = async (c, s = slug, d = day, digest = sha) => (await one(c,
  `select ${verify}($1::text,$2::date,$3::text) as receipt`, [s, d, digest])).receipt;

async function acceptance(db, connect) {
  await db.query(`create role anon; create role authenticated; create role service_role bypassrls;
    create role ris_test_other;
    create schema auth;
    create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz,
      deleted_at timestamptz, is_anonymous boolean, banned_until timestamptz);
    create function auth.uid() returns uuid language sql stable as $$
      select (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid $$;
    grant usage on schema auth to authenticated;
    create schema extensions; create extension pgcrypto with schema extensions;
    create schema cron; create function cron.schedule(text,text,text) returns bigint language sql as $$select 1::bigint$$;
    create schema net; create table net.http_request_queue(id bigint); create table net._http_response(id bigint);
    create schema vault; create view vault.decrypted_secrets as
      select null::uuid id, null::timestamptz updated_at, null::text name, null::text decrypted_secret where false;`);
  const prior = fs.readdirSync(migrationDir).filter(n => n.endsWith('.sql') && n < migration).sort();
  for (const name of prior) {
    let sql = fs.readFileSync(path.join(migrationDir, name), 'utf8');
    // No scheduler or networking: only satisfy frozen DDL prerequisites for these extensions.
    if (name === '20261031070000_restaurant_insight_durable_jobs.sql') {
      sql = sql.replace('create extension if not exists pg_cron;', '').replace('create extension if not exists pg_net;', '');
    }
    await db.query(sql);
  }
  // Exercise direct API default grants, including global defaults inherited by private schemas.
  await db.query(`alter default privileges grant execute on functions to anon, authenticated, service_role;
    alter default privileges grant all on tables to anon, authenticated, service_role;
    alter default privileges grant usage on schemas to anon, authenticated, service_role;`);
  const legacyCatalog = async () => (await db.query(`
    select 'relation' as kind, relname::text as name, relacl::text as acl,
      concat(relrowsecurity,':',relforcerowsecurity) as def from pg_class
      where relnamespace='public'::regnamespace and relname like 'restaurant_insight_%' and relkind in ('r','v')
    union all select 'policy',policyname,null,concat_ws('|',tablename,roles::text,permissive,cmd,qual,with_check) from pg_policies
      where schemaname='public' and tablename like 'restaurant_insight_%'
    union all select 'function',oid::regprocedure::text,proacl::text,pg_get_functiondef(oid) from pg_proc
      where pronamespace='public'::regnamespace and proname like 'restaurant_insight_%'
        and proname not in ('restaurant_insight_cloud_ingest_hermes','restaurant_insight_cloud_verify_hermes')
    order by 1,2,4`)).rows;
  const before = await legacyCatalog();
  assert.ok(before.some(r => r.name === 'restaurant_insight_hermes_reports_select_own'));
  if (!process.argv.includes('--baseline')) {
    await db.query(fs.readFileSync(path.join(migrationDir, migration), 'utf8'));
    assert.deepEqual(await legacyCatalog(), before);
  }
  const service = await connect();
  await service.query('set role service_role');
  await rejects(() => save(service), '55000');
  await rejects(() => status(service), '55000');
  assert.equal((await one(db, `select count(*)::int as n from ${binding}`)).n, 0);
  assert.equal((await one(db, `select count(*)::int as n from ${table}`)).n, 0);
  console.log(`PASS: empty binding disables both RPCs without writes (${prior.length} frozen migrations loaded)`);

  const owner = randomUUID(), other = randomUUID(), disabled = randomUUID();
  const email = 'verified-owner@example.invalid';
  await db.query(`insert into auth.users(id,email,email_confirmed_at,is_anonymous)
    values ($1,$2,now(),false), ($3,'other@example.invalid',now(),false), ($4,'disabled@example.invalid',null,false)`,
  [owner, email, other, disabled]);
  const provision = (c = db, id = owner, expectedEmail = email) => c.query(
    `select ${bind}($1::uuid,$2::text)`, [id, expectedEmail]);
  await rejects(() => provision(db, disabled, 'disabled@example.invalid'), '22023');
  await rejects(() => provision(db, owner, 'other@example.invalid'), '22023');
  await rejects(() => provision(db, randomUUID()), '22023');
  await rejects(() => status(service), '55000');
  await provision();
  assert.equal(await status(service), null);
  const first = await save(service);
  assert.match(first?.id ?? '', /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  assert.deepEqual(first, { id: first.id, revision: 1, content_sha256: sha, inserted: true });
  const expected = { id: first.id, revision: 1, content_sha256: sha };
  // Status must work in a genuinely READ ONLY transaction (no incidental writes or row locks).
  await service.query('begin read only');
  assert.deepEqual(await status(service), expected);
  await service.query('commit');
  const stored = await one(db, `select owner_id,store_slug,store_name,report_date::text as report_date,
    report_html,content_sha256 from ${table} where id=$1`, [first.id]);
  assert.deepEqual(stored, { owner_id:owner, store_slug:slug, store_name:'マルゴエス / MARUGO S',
    report_date:day, report_html:html, content_sha256:sha });
  assert.deepEqual(await save(service), { ...first, inserted:false });
  const changed = html + '改訂';
  const next = await save(service, slug, day, changed);
  assert.notEqual(next.id, first.id);
  assert.deepEqual(next, { id:next.id, revision:2, content_sha256:hash(changed), inserted:true });
  assert.deepEqual(await status(service), expected);
  assert.deepEqual(await status(service, slug, day, hash(changed)),
    { id:next.id, revision:2, content_sha256:hash(changed) });
  assert.equal((await one(db, `select count(*)::int n from ${table}`)).n, 2);
  console.log('PASS: verified owner provisioning, historical append/replay, exact HTML and metadata-only READ ONLY status');

  // A forged stored hash (same metadata, changed bytes) must never receive a verified receipt.
  await db.query(`update ${table} set report_html=report_html || 'tampered' where id=$1`, [first.id]);
  try { await rejects(() => status(service), '22000'); }
  finally { await db.query(`update ${table} set report_html=$1 where id=$2`, [html, first.id]); }
  assert.deepEqual(await status(service), expected);
  console.log('PASS: independently rehashed stored UTF-8 bytes before returning exact metadata');

  const future = (await one(db, `select to_char((statement_timestamp() at time zone 'Asia/Tokyo')::date+1,'YYYY-MM-DD') as day`)).day;
  for (const timeZone of ['Pacific/Kiritimati','Pacific/Honolulu']) {
    await service.query("select set_config('TimeZone',$1,false)", [timeZone]);
    assert.deepEqual(await status(service), expected);
    for (const d of [null, 'infinity', '-infinity', '1999-12-31', future]) {
      await rejects(() => status(service, slug, d), '22023');
      await rejects(() => save(service, slug, d), '22023');
    }
  }
  for (const bad of [null, 'MARUGO-S', 'marugo-s ', 'unrelated-valid-slug', 'a'.repeat(81)]) {
    await rejects(() => status(service, bad), '22023');
    await rejects(() => save(service, bad), '22023');
  }
  for (const digest of [null, sha.toUpperCase(), sha.slice(1), 'x'.repeat(64), sha + '\n']) {
    await rejects(() => status(service,slug,day,digest), '22023');
    await rejects(() => save(service,slug,day,html,digest), '22023');
  }
  await rejects(() => save(service, slug, day, changed, sha), '22023'); // spoof an existing hash
  await rejects(() => save(service, slug, day, null, sha), '22023');
  for (const body of ['', '  \t\r\n  ']) await rejects(() => save(service,slug,day,body), '22023');
  assert.equal(await status(service, slug, day, hash('absent')), null);
  assert.equal(await status(service, slug, '2026-12-02', sha), null);
  assert.equal((await one(db, `select count(*)::int n from ${table}`)).n, 2);
  const maxBytes = 4 * 1024 * 1024;
  const maxBody = '界'.repeat(Math.floor(maxBytes / 3)) + 'a';
  assert.equal(Buffer.byteLength(maxBody), maxBytes);
  const maxRow = await save(service, 'bistro-cavacava', day, maxBody);
  assert.deepEqual(await status(service, 'bistro-cavacava', day, hash(maxBody)),
    { id:maxRow.id, revision:1, content_sha256:hash(maxBody) });
  await rejects(() => save(service, 'bistro-cavacava', day, maxBody + 'b'), '22023');
  console.log('PASS: strict store/date/hash input, stable JST date bounds and 4 MiB UTF-8 boundary');

  const labels = new Map([
    ['bistro-cavacava', 'BISTRO CAVA CAVA（ビストロ サヴァサヴァ）'],
    ['marugo-shinjuku', 'MARUGO 新宿三丁目 1号店'],
    ['marugo-yotsuya', 'マルゴ四谷 / MARUGO YOTSUYA'],
    ['sushi-koruri', '鮨こるり / SUSHI KORURI'],
    [slug, 'マルゴエス / MARUGO S'],
  ]);
  for (const [store,label] of labels) {
    const r = await save(service,store,'2026-12-01');
    assert.equal(r.revision,1);
    assert.deepEqual(await one(db, `select owner_id,store_slug,store_name from ${table} where id=$1`, [r.id]),
      { owner_id:owner, store_slug:store, store_name:label });
  }
  const forbidden = await Promise.all(['anon','authenticated','ris_test_other'].map(async role => {
    const c = await connect(); await c.query(`set role ${role}`); return c;
  }));
  for (const c of forbidden) {
    await rejects(() => save(c), '42501');
    await rejects(() => status(c), '42501');
  }
  for (const c of [...forbidden,service]) {
    await rejects(() => provision(c), '42501');
    await rejects(() => c.query(`select * from ${binding}`), '42501');
    await rejects(() => c.query(`delete from ${binding}`), '42501');
    await rejects(() => c.query(`select ris_hermes_cloud_ingest.require_owner()`), '42501');
    await rejects(() => c.query(`select ${legacy}($1,$2,$3,$4,$5,$6)`, [owner,slug,labels.get(slug),day,html,sha]), '42501');
    for (const sql of [`insert into ${table} default values`, `update ${table} set revision=9`,
      `delete from ${table}`, `truncate ${table}`]) await rejects(() => c.query(sql), '42501');
  }
  for (const c of [forbidden[0],forbidden[2],service]) await rejects(() => c.query(`select * from ${table}`), '42501');
  const ownerReader = forbidden[1], otherReader = await connect();
  await otherReader.query('set role authenticated');
  for (const [c,id] of [[ownerReader,owner],[otherReader,other]]) {
    await c.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ sub:id })]);
  }
  assert.deepEqual(await one(ownerReader, `select report_html from ${table} where id=$1`, [first.id]), { report_html:html });
  assert.equal(await one(otherReader, `select report_html from ${table} where id=$1`, [first.id]), undefined);
  await rejects(() => save(ownerReader), '42501');
  await rejects(() => status(ownerReader), '42501');
  console.log('PASS: all five server labels; RPC/service/legacy separation, private binding, and owner-only report reads');

  const seed = async (id,s,d) => (await one(db, `select ${legacy}($1,$2,'Fixture-only legacy label',$3,$4,$5) as r`,
    [id,s,d,html,sha])).r.id;
  const protectedIds = [await seed(other, slug, '2026-12-02'), await seed(owner, 'legacy-only-store', day)];
  const protectedRows = async () => (await db.query(`select * from ${table} where id=any($1::uuid[]) order by id`, [protectedIds])).rows;
  const unrelated = await protectedRows();
  assert.equal(unrelated.length, 2);
  assert.equal(await status(service,slug,'2026-12-02'), null); // other owner's exact content is not visible
  await rejects(() => status(service,'legacy-only-store',day), '22023');
  await rejects(() => save(service,'legacy-only-store',day), '22023');
  assert.deepEqual(await protectedRows(), unrelated);
  for (const [change,restore] of [
    ['email_confirmed_at=null','email_confirmed_at=now()'], ['deleted_at=now()','deleted_at=null'],
    ['is_anonymous=true','is_anonymous=false'], ["banned_until=now()+interval '1 day'",'banned_until=null'],
    ["email='changed@example.invalid'","email='verified-owner@example.invalid'"],
  ]) {
    await db.query(`update auth.users set ${change} where id=$1`, [owner]);
    await rejects(() => provision(), '22023');
    await rejects(() => save(service), '55000');
    await rejects(() => status(service), '55000');
    await db.query(`update auth.users set ${restore} where id=$1`, [owner]);
    assert.deepEqual(await status(service), expected);
  }
  await db.query(`delete from ${binding}`);
  await rejects(() => save(service), '55000');
  await rejects(() => status(service), '55000');
  assert.deepEqual(await protectedRows(), unrelated);
  await provision();
  assert.deepEqual(await status(service), expected);
  console.log('PASS: account eligibility revocation, operator disable, and unrelated byte-for-byte row preservation');

  // Force both identical replays and changed bytes to race the first write.
  const concurrent = await connect();
  await concurrent.query('set role service_role');
  for (const [d,otherHtml] of [['2026-11-29',html],['2026-11-28',changed]]) {
    await service.query('begin');
    let pending;
    try {
      const head = await save(service,slug,d);
      pending = save(concurrent,slug,d,otherHtml);
      pending.catch(() => {});
      let blocked = false;
      for (let attempt=0; attempt<100 && !blocked; attempt++) {
        blocked = (await one(db, 'select $1::int=any(pg_blocking_pids($2)) as yes',
          [service.processID,concurrent.processID])).yes;
        if (!blocked) await delay(20);
      }
      assert.ok(blocked, 'concurrent ingest did not wait for the first transaction');
      await service.query('commit');
      const tail = await pending;
      if (otherHtml === html) assert.deepEqual(tail, { ...head, inserted:false });
      else assert.deepEqual(tail, { id:tail.id, revision:2, content_sha256:hash(changed), inserted:true });
      assert.deepEqual((await db.query(`select report_html,revision from ${table} where owner_id=$1 and store_slug=$2 and report_date=$3 order by revision`,
        [owner,slug,d])).rows, [html,...(otherHtml===html ? [] : [changed])].map((report_html,i) => ({report_html,revision:i+1})));
    } finally {
      await service.query('rollback');
      if (pending) await pending.catch(() => {});
    }
  }
  // Hold the existing series lock without starting a write. A waiting upload
  // must recheck its original owner after the operator disables or rebinds it.
  const blocker = await connect();
  for (const [d,kind] of [['2026-11-25','disabled'],['2026-11-24','banned'],['2026-11-23','rebound']]) {
    await blocker.query('begin');
    let pending;
    try {
      await blocker.query(`select pg_advisory_xact_lock(hashtextextended('ris:hermes:' || $1::uuid::text || ':' || $2::text || ':' || ($3::date - date '2000-01-01')::text,0))`, [owner,slug,d]);
      pending = save(concurrent,slug,d);
      pending.catch(() => {});
      let blocked = false;
      for (let attempt=0; attempt<100 && !blocked; attempt++) {
        blocked = (await one(db,'select $1::int=any(pg_blocking_pids($2)) as yes', [blocker.processID,concurrent.processID])).yes;
        if (!blocked) await delay(20);
      }
      assert.ok(blocked, 'candidate did not wait on original series lock');
      if (kind === 'disabled') await db.query(`delete from ${binding}`);
      if (kind === 'banned') await db.query(`update auth.users set banned_until=now()+interval '1 day' where id=$1`,[owner]);
      if (kind === 'rebound') await db.query(`select ${bind}($1::uuid,$2::text)`, [other,'other@example.invalid']);
      await blocker.query('commit');
      await rejects(() => pending,'55000');
      assert.equal((await one(db,`select count(*)::int n from ${table} where store_slug=$1 and report_date=$2`,[slug,d])).n,0);
    } finally {
      await blocker.query('rollback');
      if(pending)await pending.catch(()=>{});
      if (kind === 'banned') await db.query(`update auth.users set banned_until=null where id=$1`,[owner]);
      await db.query(`select ${bind}($1::uuid,$2::text)`, [owner, email]);
    }
  }
  console.log('PASS: disable, ban and rebind committed during the revision wait all fenced off the queued write');
  assert.deepEqual(await protectedRows(), unrelated);
  assert.deepEqual(await legacyCatalog(), before);
  console.log('PASS: actual concurrent replay/revision locking and unchanged preexisting report rows, function definitions, RLS and ACLs');
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-cloud-pg-'));
  const prev = process.cwd();
  const data = path.join(tmp, 'data');
  const bin = name => process.env.PG_BIN ? path.resolve(prev, process.env.PG_BIN, name) : name;
  const env = { PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, LC_ALL: 'C' };
  if (process.env.PG_LIB) env.LD_LIBRARY_PATH = path.resolve(prev, process.env.PG_LIB);
  const run = (name, args) => execFileSync(bin(name), args,
    { cwd: tmp, env, timeout: 30000, encoding: 'utf8' });
  const clients = [];
  let ready = false;
  try {
    run('initdb', ['-D', data, '--auth-local=trust', '--auth-host=reject', '-U', 'postgres', '--encoding=UTF8', '--no-locale']);
    run('pg_ctl', ['-D', data, '-l', path.join(tmp, 'pg.log'), '-w', '-t', '15', '-o',
      "-k . -c listen_addresses='' -c statement_timeout=8000", 'start']);
    ready = true;
    process.chdir(data);
    // Connecting to an explicit relative socket also avoids the platform socket path-length limit.
    class FixtureSocket extends net.Socket { connect() { return super.connect('./.s.PGSQL.5432'); } }
    const connect = async () => {
      const client = new Client({ host: '/unused', port: 5432, user: 'postgres', database: 'postgres', ssl: false,
        application_name: 'ris-cloud-ingest-test', stream: () => new FixtureSocket(), connectionTimeoutMillis: 3000 });
      await client.connect();
      clients.push(client);
      return client;
    };
    const db = await connect();
    assert.equal((await one(db, 'show listen_addresses')).listen_addresses, '');
    console.log(`Isolated PostgreSQL ${(await one(db, 'show server_version')).server_version}; TCP disabled`);
    await acceptance(db, connect);
  } finally {
    await Promise.allSettled(clients.map(c => c.end()));
    process.chdir(prev);
    if (ready || fs.existsSync(path.join(data, 'postmaster.pid'))) {
      run('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop']);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    assert.ok(!fs.existsSync(tmp));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
