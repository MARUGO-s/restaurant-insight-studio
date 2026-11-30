// Isolated SQL acceptance, NOT a live Supabase client. No database URL accepted.
// Requires PostgreSQL 15+ binaries (initdb/pg_ctl, pgcrypto), node and pg 8.
// PG_BIN=/path/to/bin NODE_PATH=/path/to/node_modules node supabase/tests/local_hermes_reports_pg.cjs
// Add --baseline to exercise the same assertions without the candidate migration.
'use strict';
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('pg');
const { setTimeout: delay } = require('node:timers/promises');

const migration = path.join(__dirname, '../migrations/20261201010000_restaurant_insight_hermes_reports.sql');
const table = 'public.restaurant_insight_hermes_reports';
const fn = 'public.restaurant_insight_import_hermes_report';
const args = '($1::uuid,$2::text,$3::text,$4::date,$5::text,$6::text)';
const hash = s => createHash('sha256').update(s, 'utf8').digest('hex');
const role = (c, r) => c.query(`set role ${r}`); // fixture role literals only
const one = async (c, sql, params) => (await c.query(sql, params)).rows[0];
const imported = async (c, p) => (await one(c, `select ${fn}${args} as receipt`, p)).receipt;
const payload = (id, html, slug = 'sample-store', day = '2026-01-05') =>
  [id, slug, '試験用店舗', day, html, hash(html)];
const denied = (action, code) => assert.rejects(action, e => e.code === code);

async function acceptance(db, connect) {
  const owner = randomUUID(), other = randomUUID();
  await db.query(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select (nullif(current_setting('request.jwt.claims', true),'')::jsonb->>'sub')::uuid $$;
    grant usage on schema auth to authenticated;
    create schema extensions; create extension pgcrypto with schema extensions;
    create schema cron; create function cron.schedule(text,text,text) returns bigint language sql as $$select 1::bigint$$;
    create schema net; create table net.http_request_queue(id bigint); create table net._http_response(id bigint);`);
  const migrationDir = path.dirname(migration);
  const prior = fs.readdirSync(migrationDir).filter(n=>n.endsWith('.sql') && n < path.basename(migration)).sort();
  for (const name of prior) {
    let sql = fs.readFileSync(path.join(migrationDir,name),'utf8');
    // The fixture has no scheduler or outbound network; model only their DDL prerequisites.
    if (name === '20261031070000_restaurant_insight_durable_jobs.sql')
      sql = sql.replace('create extension if not exists pg_cron;', '').replace('create extension if not exists pg_net;', '');
    await db.query(sql);
  }
  await db.query(`alter default privileges in schema public grant all on tables to public, anon, authenticated, service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;`);
  await db.query('insert into auth.users values ($1),($2)', [owner, other]);
  // Compare preexisting app ACL/RLS flags, policy definitions and RPC definitions/ACLs.
  const legacy = () => db.query(`select 'relation' as kind, relname::text as name, relacl::text as acl,
      concat(relrowsecurity,':',relforcerowsecurity) as definition from pg_class
      where relnamespace='public'::regnamespace and relname like 'restaurant_insight_%' and relkind='r' and oid<>coalesce(to_regclass($1),0)
    union all select 'policy',policyname,null,concat_ws('|',tablename,roles::text,permissive,cmd,qual,with_check) from pg_policies
      where schemaname='public' and tablename like 'restaurant_insight_%' and tablename<>split_part($1,'.',2)
    union all select 'function',oid::regprocedure::text,proacl::text,pg_get_functiondef(oid) from pg_proc
      where pronamespace='public'::regnamespace and proname like 'restaurant_insight_%' and proname<>split_part($2,'.',2)
    order by 1,2,4`,[table,fn]);
  const before=(await legacy()).rows; assert.ok(before.some(r=>r.name==='restaurant_insight_reports_select_checker'));
  if (!process.argv.includes('--baseline')) await db.query(fs.readFileSync(migration, 'utf8'));
  assert.ok((await one(db, 'select to_regclass($1) is not null as ok', [table])).ok, 'missing private report table');
  assert.deepEqual((await legacy()).rows,before);
  console.log(`PASS: ${prior.length} prior app migrations loaded; preexisting table ACL/RLS flags, policies and RPC definitions/ACLs unchanged`);
  const service = await connect(), a = await connect(), b = await connect(), guest = await connect();
  await role(service, 'service_role'); await role(a, 'authenticated'); await role(b, 'authenticated'); await role(guest, 'anon');
  const claims = (c, sub) => c.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({sub})]);
  await claims(a, owner); await claims(b, other);
  const first = payload(owner, '<html lang="ja">架空の本文\r\n</html>');
  const second = payload(owner, first[4] + '改');
  assert.equal((await one(db,'select current_user as name')).name,'postgres');
  // Refuse service-role imports even for the designated account, not only the other one.
  for (const id of [owner,other]) await denied(() => imported(service,payload(id,first[4])), '42501');
  assert.equal((await db.query(`select id from ${table}`)).rowCount, 0);
  const r1 = await imported(db, first), r2 = await imported(db, second);
  for (const [receipt, p, rev] of [[r1, first, 1], [r2, second, 2]]) {
    assert.deepEqual(Object.keys(receipt).sort(), ['content_sha256','id','inserted','revision']);
    assert.match(receipt.id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    assert.equal(receipt.revision, rev); assert.equal(receipt.inserted, true); assert.equal(receipt.content_sha256, p[5]);
  }
  assert.notEqual(r1.id, r2.id);
  const retry = [...first]; retry[2] = '別の表示名';
  assert.deepEqual(await imported(db, retry), {...r1, inserted:false});
  assert.deepEqual((await a.query(`select store_name,report_html,revision from ${table} order by revision`)).rows,
    [first,second].map((p,i) => ({store_name:p[2], report_html:p[4], revision:i+1})));
  assert.equal((await b.query(`select * from ${table}`)).rowCount, 0);
  assert.equal((await b.query(`select report_html from ${table} where id=$1`, [r1.id])).rowCount, 0);
  assert.equal((await db.query(`select id from ${table} where owner_id=$1`, [other])).rowCount, 0);
  assert.equal((await a.query(`select * from ${table} where owner_id=$1`,[other])).rowCount,0);
  await denied(() => guest.query(`select * from ${table}`),'42501');
  for (const c of [a,b,guest]) await denied(() => imported(c, first), '42501');
  for (const c of [a,b,guest,service]) for (const sql of [
    `insert into ${table} default values`, `update ${table} set revision=9`, `delete from ${table}`, `truncate ${table}`
  ]) await denied(() => c.query(sql),'42501');
  console.log('PASS: metadata-only receipt, changed and replayed history, owner/nonowner/anon reads, denied direct writes & RPC for client/service roles');

  assert.equal((await imported(db,payload(owner,first[4], 'sample-two'))).revision,1);
  assert.equal((await imported(db,payload(owner,first[4], 'sample-store','2026-01-06'))).revision,1);
  await denied(() => imported(db,payload(randomUUID(),'not an account')), '23503');
  // Spoof a hash of an existing revision; validation must precede replay lookup.
  const mismatch = [...second]; mismatch[5] = first[5]; await denied(() => imported(db,mismatch), '22023');
  for (const [i,value] of [[0,null],[1,null],[1,'bad/name'],[1,'a'.repeat(81)],[2,' '],[2,'名'.repeat(121)],
    [2,null],[3,null],[3,'infinity'],[4,null],[4,''],[5,null],[5,'x'.repeat(64)]]) {
    const bad = [...first]; bad[i] = value; await denied(() => imported(db,bad),'22023');
  }
  const maxBody = '界'.repeat(Math.floor((4*1024*1024)/3)) + 'a';
  assert.equal(Buffer.byteLength(maxBody),4*1024*1024);
  assert.equal((await imported(db,payload(owner,maxBody,'byte-limit'))).revision,1);
  await denied(() => imported(db,payload(owner,maxBody+'b','byte-limit')), '22023');
  assert.equal((await one(a, `select count(*)::int n from ${table}`)).n, 5);
  console.log('PASS: independent store/date histories, existing-account FK, validation incl spoofed hash and UTF-8 4 MiB boundary');

  // Hold an actual uncommitted first import and observe a real blocked session before releasing it.
  for (const same of [true,false]) {
    const x = await connect(), y = await connect(); // Independent postgres Management writers.
    for (const writer of [x,y]) assert.equal((await one(writer,'select current_user as name')).name,'postgres');
    const p = payload(owner,'first',same?'parallel-retry':'parallel-change');
    const q = same ? p : payload(owner,'second',p[1]);
    await x.query('begin'); const firstReceipt = await imported(x,p);
    const pending = imported(y,q); pending.catch(() => {}); // observed below even on a harness failure
    try {
      let blocked = false;
      for (let i=0; i<120 && !blocked; i++) {
        blocked = (await one(db,'select $1::int = any(pg_blocking_pids($2)) as yes',[x.processID,y.processID])).yes;
        if (!blocked) await delay(20);
      }
      assert.ok(blocked,'second transaction did not wait for the first'); await x.query('commit');
      const next = await pending;
      if (same) assert.deepEqual(next,{...firstReceipt,inserted:false});
      else { assert.equal(next.revision,2); assert.equal(next.inserted,true); assert.notEqual(next.id,firstReceipt.id); }
      assert.deepEqual((await a.query(`select report_html,revision from ${table} where store_slug=$1 order by revision`,[p[1]])).rows,
        (same ? [p] : [p,q]).map((v,i) => ({report_html:v[4],revision:i+1})));
    } finally { await x.query('rollback'); await pending.catch(() => {}); }
  }
  console.log('PASS: parallel same/different payloads blocked on the first transaction; exact persisted revision counts and bytes');
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-hermes-pg-'));
  const prev = process.cwd(), dir = path.join(tmp, 'data');
  const bin = pg => process.env.PG_BIN ? path.resolve(prev,process.env.PG_BIN,pg) : pg;
  const run = (pg, args) => execFileSync(bin(pg), args, {cwd:tmp, env:{PATH:process.env.PATH, HOME:tmp,TMPDIR:tmp,LC_ALL:'C'}, timeout:30000, encoding:'utf8'});
  const clients=[]; let started=false;
  try {
    run('initdb',['-D',dir,'--auth-local=trust','--auth-host=reject','-U','postgres','--encoding=UTF8','--no-locale']);
    run('pg_ctl',['-D',dir,'-l',path.join(tmp,'postgres.log'),'-w','-t','15','-o',"-k . -c listen_addresses='' -c statement_timeout=8000",'start']); started=true;
    process.chdir(dir);
    // Relative Unix socket under mode-0700 PGDATA also works with long macOS TMPDIRs.
    class FixtureSocket extends net.Socket { connect() { return super.connect('./.s.PGSQL.5432'); } }
    const connect = async () => {
      const c=new Client({host:'/unused',port:5432,user:'postgres',database:'postgres',ssl:false,
        stream:()=>new FixtureSocket(), connectionTimeoutMillis:3000});
      await c.connect(); clients.push(c); return c;
    };
    const db=await connect(); assert.equal((await one(db,'show listen_addresses')).listen_addresses,'');
    console.log(`Isolated PostgreSQL ${(await one(db,'show server_version')).server_version}; TCP disabled`);
    await acceptance(db,connect);
  } finally {
    await Promise.allSettled(clients.map(c=>c.end())); process.chdir(prev);
    if (started) run('pg_ctl',['-D',dir,'-m','immediate','-w','stop']);
    fs.rmSync(tmp,{recursive:true,force:true}); assert.ok(!fs.existsSync(tmp));
  }
}
main().catch(e=>{ console.error(e); process.exitCode=1; });
