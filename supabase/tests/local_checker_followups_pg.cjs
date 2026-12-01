// PG_BIN=<native bin> NODE_PATH=<pg modules> TMPDIR=<private scratch> \
//   node supabase/tests/local_checker_followups_pg.cjs [--baseline]
// Starts fresh socket-only PostgreSQL; no database URL, live Auth, or paid I/O.
// Add POSTGREST_BIN=<binary> POSTGREST_LIB=<supplemental dylibs> for loopback REST checks.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const bin = path.resolve(process.env.PG_BIN);
const restBin = process.env.POSTGREST_BIN && path.resolve(process.env.POSTGREST_BIN);
const restLib = process.env.POSTGREST_LIB;
for (const name of Object.keys(process.env)) if (name.startsWith('PG')) delete process.env[name];
const { Client } = require('pg');
const migrations = path.resolve(__dirname, '../migrations');
const baselineEnd = '20261201032000_restaurant_insight_owner_share_status.sql';
const candidate = '20261201040000_restaurant_insight_checker_followups.sql';
const baseline = process.argv.includes('--baseline');
const reports = 'public.restaurant_insight_reports';
const followups = 'public.restaurant_insight_followups';
const saveRpc = 'public.restaurant_insight_save_followup';
const saveSignature = `${saveRpc}(uuid,uuid,text,text,jsonb)`;
const costEvents = 'public.restaurant_insight_cost_events';
const saveDenied = { code: 'P0001', message: 'レポートがゴミ箱へ移動または削除されたため、回答を保存できませんでした。API利用量は料金画面で確認できます。' };
const scalar = async (db, sql, args) => Object.values((await db.query(sql, args)).rows[0])[0];
const save = (db, user, report, question) => scalar(db, `select ${saveRpc}($1,$2,$3,$4,$5)`,
  [user, report, question, 'Fixture answer', JSON.stringify(['https://example.invalid/source'])]);
const manage = (db, user, report, action) => scalar(db, 'select public.restaurant_insight_manage_report($1,$2,$3,$4)',
  [user, report, action, action === 'delete']);
const tableRow = (db, table, id) => scalar(db, `select (select to_jsonb(t) from ${table} t where id=$1)`, [id]);
const makeReport = (db, owner, source, name, sourceReports = null) => scalar(db, `insert into ${reports}
  (user_id,store_name,store_url,selected_sites,agents,critique,report,source,created_at,source_report_ids)
  values ($1,$2,'https://example.invalid/marugo','["fixture"]','[]','original critique','original report',$3,'2026-11-21T00:00:00Z',$4) returning id`,
  [owner, name, source, sourceReports]);

const bootstrap = `create role anon; create role authenticated; create role service_role bypassrls;
  create role ris_authenticator login noinherit; grant anon,authenticated,service_role to ris_authenticator;
  create schema auth;
  create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,deleted_at timestamptz,is_anonymous boolean,banned_until timestamptz);
  create function auth.uid() returns uuid language sql stable as $$
    select (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid
  $$;
  grant usage on schema auth to authenticated,service_role;
  alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
  alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;
  create schema extensions; create extension pgcrypto with schema extensions;
  create schema net; create table net.http_request_queue(id int); create table net._http_response(id int);
  create schema cron; create function cron.schedule(text,text,text) returns bigint language sql as $$select 1::bigint$$;
  create schema vault; create table vault.decrypted_secrets(id uuid default gen_random_uuid(),name text primary key,updated_at timestamptz default now(),decrypted_secret text);`;

async function test(db, session, rest) {
  assert.equal(await scalar(db, 'show listen_addresses'), '');
  console.log(`PostgreSQL ${await scalar(db, 'show server_version')} (TCP disabled)`);
  await db.query(bootstrap);
  const files = fs.readdirSync(migrations).filter(name => name.endsWith('.sql') && name <= baselineEnd).sort();
  assert.equal(files.at(-1), baselineEnd);
  for (const file of files) {
    let sql = fs.readFileSync(path.join(migrations, file), 'utf8');
    if (file === '20261031070000_restaurant_insight_durable_jobs.sql') {
      sql = sql.replace('create extension if not exists pg_cron;', '').replace('create extension if not exists pg_net;', '');
    }
    try { await db.query(sql); } catch (cause) { throw new Error(`Migration ${file} failed`, { cause }); }
  }
  console.log(`Loaded ${files.length} baseline migrations`);
  const owner = randomUUID(), reader = randomUUID(), other = randomUUID();
  await db.query('insert into auth.users(id) values ($1),($2),($3)', [owner, reader, other]);
  const checker = await makeReport(db, owner, 'gourmet_checker', 'MARUGO fixture');
  const legacy = await session('service_role', null, c => save(c, owner, checker, 'Legacy owner question'));
  const original = () => tableRow(db, reports, checker);
  const before = await original();
  const acl = () => scalar(db, `select jsonb_build_object(
    'routine', (select to_jsonb(p) - 'prosrc' from pg_proc p where p.oid=$1::regprocedure),
    'table', (select jsonb_build_object('acl', c.relacl, 'rls', c.relrowsecurity) from pg_class c where c.oid=$2::regclass),
    'policies', (select jsonb_agg(to_jsonb(p) order by policyname) from pg_policies p
      where schemaname='public' and tablename='restaurant_insight_followups'))`, [saveSignature, followups]);
  const aclBefore = await acl();
  const users = () => scalar(db, 'select jsonb_agg(to_jsonb(u) order by id) from auth.users u');
  const usersBefore = await users();
  const cost = await session('service_role', null, async c => {
    const id = await scalar(c, `insert into ${costEvents}
      (user_id,report_id,operation,provider,model,request_status,measurement_status,pricing_as_of)
      values ($1,$2,'followup_question','OpenAI','fixture','unknown','unknown','2026-11-21') returning id`, [reader, checker]);
    await c.query(`update ${costEvents} set request_status='succeeded',measurement_status='complete',list_price_usd=0.25 where id=$1 and user_id=$2`, [id, reader]);
    return id;
  });
  const costBefore = await tableRow(db, costEvents, cost);
  assert.equal(costBefore.user_id, reader);
  assert.equal(costBefore.report_id, checker);
  assert.equal(costBefore.list_price_usd, 0.25);
  // This physical-delete limitation is existing ledger behavior, not follow-up behavior.
  const assertMeteredReportCannotBeHardDeleted = () => assert.rejects(db.query(`delete from ${reports} where id=$1`, [checker]),
    { code: '23514', constraint: 'restaurant_insight_cost_events_context_check' });
  await assertMeteredReportCannotBeHardDeleted();
  console.log('PASS: existing cross-owner cost write; forced deletion with a surviving run-less cost is already rejected (23514)');
  if (!baseline) await db.query(fs.readFileSync(path.join(migrations, candidate), 'utf8'));

  await session('authenticated', reader, async c => {
    assert.equal(await scalar(c, 'select auth.uid()'), reader);
    assert.equal(await scalar(c, `select user_id from ${reports} where id=$1`, [checker]), owner);
  });
  console.log('PASS: signed-in reader can read the active other-owned checker report');
  let saved, red;
  try {
    saved = await session('service_role', null, c => save(c, reader, checker, 'Reader question'));
  } catch (error) {
    if (baseline) {
      assert.equal(error.code, '23503');
      assert.equal(error.constraint, 'restaurant_insight_followups_report_id_user_id_fkey');
      assert.equal(await scalar(db, `select count(*)::int from ${followups} where user_id=$1`, [reader]), 0);
      assert.deepEqual(await original(), before);
      red = error;
    } else {
      throw error;
    }
  }
  if (rest) await rest({ owner, reader, other, checker });
  if (baseline) {
    assert.ok(red, 'baseline unexpectedly accepted the checker follow-up');
    assert.equal(await scalar(db, `select count(*)::int from ${followups} where report_id=$1`, [checker]), 1);
    assert.deepEqual(await original(), before);
    assert.deepEqual(await tableRow(db, costEvents, cost), costBefore);
    throw red;
  }
  assert.equal(saved.user_id, reader);
  assert.equal(saved.report_id, checker);
  assert.equal(saved.question, 'Reader question');
  assert.equal(saved.answer, 'Fixture answer');
  assert.deepEqual(saved.sources, ['https://example.invalid/source']);
  assert.deepEqual(Object.keys(saved).sort(), Object.keys(legacy).sort(), 'existing RPC response keys');
  assert.deepEqual(await original(), before);
  console.log('PASS: service RPC stores the checker follow-up for the questioner without modifying the report');

  assert.deepEqual(await acl(), aclBefore);
  assert.deepEqual(await users(), usersBefore);
  assert.deepEqual(await tableRow(db, followups, legacy.id), { ...legacy, report_owner_id: owner });
  assert.deepEqual(await tableRow(db, followups, saved.id), { ...saved, report_owner_id: owner });
  await assertMeteredReportCannotBeHardDeleted();
  assert.deepEqual(await original(), before);
  assert.deepEqual(await tableRow(db, costEvents, cost), costBefore);
  for (const [uid, expected] of [[owner, [legacy.id]], [reader, [saved.id]]]) {
    await session('authenticated', uid, async c => {
      // Deliberately no user_id filter: PostgreSQL RLS must limit the result.
      assert.deepEqual((await c.query(`select id from ${followups} where report_id=$1`, [checker])).rows.map(row => row.id), expected);
      assert.deepEqual(await tableRow(c, costEvents, cost), uid === reader ? costBefore : null);
    });
  }
  console.log('PASS: legacy rows/auth users preserved, author-only RLS, unchanged fiscal row and ACLs');

  await testGuardsAndCascades(db, session, { owner, reader, other, checker, legacy, saved, cost, before });
  await db.query(fs.readFileSync(path.join(__dirname, 'restaurant_insight_report_trash.sql'), 'utf8'));
  console.log('PASS: existing private-report trash/restore/delete and cost-retention SQL suite');
}

async function testGuardsAndCascades(db, session, { owner, reader, other, checker, legacy, saved, cost, before }) {
  assert.equal(await scalar(db, "select has_function_privilege('service_role',$1,'EXECUTE')", [saveSignature]), true);
  const privateReport = await makeReport(db, owner, 'insight_studio', 'Private fixture');
  const mergedReport = await makeReport(db, owner, 'merged', 'Merged fixture', [checker, privateReport]);
  for (const role of ['authenticated', 'anon']) {
    assert.equal(await scalar(db, "select has_function_privilege($1,$2,'EXECUTE')", [role, saveSignature]), false);
    for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
      assert.equal(await scalar(db, 'select has_table_privilege($1,$2,$3)', [role, followups, action]), false);
    }
    await session(role, role === 'authenticated' ? owner : null, async c => {
      await assert.rejects(save(c, owner, privateReport, 'Denied'), { code: '42501' });
      await assert.rejects(c.query(`insert into ${followups} (report_id,report_owner_id,user_id,question,answer) values ($1,$2,$2,'Denied','Denied')`,
        [privateReport, owner]), { code: '42501' });
    });
  }
  await session('authenticated', reader, async c => {
    assert.equal(await tableRow(c, reports, privateReport), null);
    assert.equal(await tableRow(c, reports, mergedReport), null);
  });
  assert.deepEqual(await originalUsersFollowups(), { [legacy.id]: legacy.question, [saved.id]: saved.question });

  const secondChecker = await makeReport(db, owner, 'gourmet_checker', 'Cascade fixture');
  const sibling = await session('service_role', null, async c => {
    for (const report of [privateReport, mergedReport, randomUUID()]) await assert.rejects(save(c, reader, report, 'Denied'), saveDenied);
    await assert.rejects(manage(c, owner, checker, 'trash'), { code: 'P0001', message: '共有レポートはゴミ箱へ移動したり削除したりできません。' });
    await assert.rejects(save(c, randomUUID(), checker, 'Unknown account'), { code: '23503', constraint: 'restaurant_insight_followups_user_id_fkey' });
    const own = await save(c, owner, privateReport, 'Own private report');
    assert.equal(own.user_id, owner);
    assert.equal(own.report_id, privateReport);
    assert.equal((await manage(c, owner, privateReport, 'trash')).report_row.id, privateReport);
    await assert.rejects(save(c, owner, privateReport, 'Denied after trash'), saveDenied);
    assert.equal((await manage(c, owner, privateReport, 'restore')).report_row.deleted_at, null);
    assert.deepEqual(await tableRow(c, followups, own.id), { ...own, report_owner_id: owner });
    await manage(c, owner, privateReport, 'trash');
    assert.equal((await manage(c, owner, privateReport, 'delete')).deleted, true);
    assert.equal(await tableRow(c, followups, own.id), null);
    return await save(c, other, secondChecker, 'Other reader on a different checker report');
  });
  await assert.rejects(db.query(`insert into ${followups}(report_id, report_owner_id,user_id,question,answer)
    values($1,$2,$2,'Invalid parent owner','Invalid parent owner')`, [checker, reader]),
    { code: '23503', constraint: 'restaurant_insight_followups_report_id_report_owner_id_fkey' });
  await db.query(`update ${reports} set deleted_at=now() where id=$1`, [secondChecker]);
  await session('service_role', null, async c => {
    for (const uid of [owner, other]) await assert.rejects(save(c, uid, secondChecker, 'Denied after trash'), saveDenied);
  });
  assert.deepEqual(await originalUsersFollowups(), { [legacy.id]: legacy.question, [saved.id]: saved.question });
  assert.deepEqual(await tableRow(db, reports, checker), before);
  console.log('PASS: service-only writes, own reports, denied foreign private/merged/missing/trash, and composite integrity');

  await db.query('delete from auth.users where id=$1', [reader]);
  assert.equal(await tableRow(db, followups, saved.id), null);
  assert.equal(await tableRow(db, costEvents, cost), null);
  assert.deepEqual(await tableRow(db, followups, legacy.id), { ...legacy, report_owner_id: owner });
  assert.deepEqual(await tableRow(db, reports, checker), before);
  await db.query(`delete from ${reports} where id=$1`, [checker]);
  assert.equal(await scalar(db, `select count(*)::int from ${followups} where report_id=$1`, [checker]), 0);
  assert.equal(await tableRow(db, reports, checker), null);
  assert.deepEqual(await tableRow(db, followups, sibling.id), { ...sibling, report_owner_id: owner });
  await db.query('delete from auth.users where id=$1', [owner]);
  assert.equal(await tableRow(db, reports, secondChecker), null);
  assert.equal(await tableRow(db, followups, sibling.id), null);
  assert.equal(await scalar(db, 'select id from auth.users where id=$1', [other]), other);
  console.log('PASS: questioner account, report, and report-owner account cascades');

  async function originalUsersFollowups() {
    return await scalar(db, `select jsonb_object_agg(id,question) from ${followups} where report_id=$1 and user_id in ($2,$3)`,
      [checker, owner, reader]);
  }
}

async function testRest({ env, socket, scratch }, { owner, reader, other, checker }) {
  const probe = net.createServer();
  await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  const secret = randomBytes(32).toString('hex');
  const restEnv = { ...env,
    DYLD_LIBRARY_PATH: [path.resolve(bin, '../lib'), restLib].filter(Boolean).join(path.delimiter),
    PGRST_DB_URI: `postgresql://ris_authenticator@/postgres?host=${encodeURIComponent(socket)}&port=5432`,
    PGRST_DB_SCHEMAS: 'public', PGRST_DB_ANON_ROLE: 'anon', PGRST_JWT_SECRET: secret,
    PGRST_SERVER_HOST: '127.0.0.1', PGRST_SERVER_PORT: String(port),
  };
  const version = execFileSync(restBin, ['--version'], { env: restEnv, cwd: scratch, timeout: 3000, encoding: 'utf8' }).trim();
  const gateway = spawn(restBin, [], { env: restEnv, cwd: scratch, stdio: ['ignore', 'ignore', 'pipe'] });
  let diagnostic = '';
  gateway.stderr.setEncoding('utf8').on('data', data => { diagnostic = (diagnostic + data).slice(-4000); });
  const stopped = new Promise((resolve) => {
    gateway.once('close', resolve);
    gateway.once('error', error => { diagnostic += error.message; resolve(); });
  });
  const part = payload => Buffer.from(JSON.stringify(payload)).toString('base64url');
  async function request(target, role, subject, body) {
    const payload = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ role, sub: subject })}`;
    const token = `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
    const response = await fetch(`http://127.0.0.1:${port}/${target}`, {
      method: body ? 'POST' : 'GET',
      headers: { ...(role !== 'anon' && { authorization: `Bearer ${token}` }), 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(1500),
    });
    const text = await response.text();
    return { status: response.status, server: response.headers.get('server'), body: text ? JSON.parse(text) : null };
  }
  try {
    const reportPath = `restaurant_insight_reports?select=id,user_id&id=eq.${checker}`;
    let read;
    for (let i = 0; i < 30; i++) {
      try { read = await request(reportPath, 'authenticated', other); } catch { /* wait for startup */ }
      if (read?.status === 200 || gateway.exitCode !== null) break;
      await delay(100);
    }
    assert.equal(read?.status, 200, `PostgREST readiness: ${diagnostic}`);
    assert.match(read.server ?? '', /^postgrest\//i);
    assert.deepEqual(read.body, [{ id: checker, user_id: owner }]);
    const action = 'rpc/restaurant_insight_save_followup';
    const payload = { p_user_id: other, p_report_id: checker, p_question: 'HTTP reader question', p_answer: 'Fixture answer', p_sources: [] };
    const saved = await request(action, 'service_role', undefined, payload);
    if (baseline) {
      assert.equal(saved.status, 409);
      assert.equal(saved.body.code, '23503');
      assert.match(saved.body.message, /"restaurant_insight_followups_report_id_user_id_fkey"/);
      console.log(`${version} (${read.server}): authenticated read 200; service save HTTP ${saved.status} SQLSTATE ${saved.body.code}`);
      return;
    }
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.user_id, other);
    assert.equal(saved.body.report_id, checker);
    assert.equal(saved.body.question, payload.p_question);
    const followupPath = `restaurant_insight_followups?select=id,question&id=eq.${saved.body.id}`;
    const own = await request(followupPath, 'authenticated', other);
    const foreign = await request(followupPath, 'authenticated', reader);
    assert.equal(own.status, 200);
    assert.deepEqual(own.body, [{ id: saved.body.id, question: payload.p_question }]);
    assert.equal(foreign.status, 200);
    assert.deepEqual(foreign.body, []);
    for (const [role, uid, status] of [['authenticated', other, 403], ['anon', undefined, 401]]) {
      for (const [target, data] of [[action, payload], ['restaurant_insight_followups', {
        report_id: checker, report_owner_id: owner, user_id: other, question: 'Denied', answer: 'Denied',
      }]]) {
        const denied = await request(target, role, uid, data);
        assert.equal(denied.status, status, JSON.stringify(denied.body));
        assert.equal(denied.body.code, '42501');
      }
    }
    console.log(`PASS: ${version} (${read.server}); service save HTTP 200, JWT readback/isolation, direct and RPC write ACLs`);
  } finally {
    gateway.kill('SIGTERM');
    if (!await Promise.race([stopped.then(() => true), delay(3000, false, { ref: false })])) {
      gateway.kill('SIGKILL');
      await stopped;
    }
  }
}

async function main() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-followup-'));
  const data = path.join(scratch, 'data'), socket = path.join(scratch, 'sock');
  fs.mkdirSync(socket, { mode: 0o700 });
  const env = { HOME: scratch, TMPDIR: scratch, PATH: '/usr/bin:/bin', LC_ALL: 'C' };
  const run = (name, args) => execFileSync(path.join(bin, name), args, { cwd: scratch, env, timeout: 30000 });
  const client = () => new Client({ host: socket, port: 5432, user: 'postgres', database: 'postgres', ssl: false, connectionTimeoutMillis: 3000, password: '' });
  async function session(role, uid, fn) {
    assert.ok(['service_role', 'authenticated', 'anon'].includes(role));
    const c = client();
    await c.connect();
    try {
      await c.query(`set role ${role}`);
      await c.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ role, sub: uid })]);
      return await fn(c);
    } finally { await c.end(); }
  }
  let db;
  try {
    run('initdb', ['-D', data, '--auth-local=trust', '--auth-host=reject', '-U', 'postgres', '--encoding=UTF8', '--no-locale']);
    run('pg_ctl', ['-D', data, '-l', path.join(scratch, 'pg.log'), '-w', '-o', `-k '${socket}' -c listen_addresses='' -c statement_timeout=8000`, 'start']);
    db = client();
    await db.connect();
    await test(db, session, restBin && (fixture => testRest({ env, socket, scratch }, fixture)));
  } finally {
    try { if (db) await db.end(); } finally {
      if (fs.existsSync(path.join(data, 'postmaster.pid'))) run('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop']);
      fs.rmSync(scratch, { recursive: true, force: true });
      assert.ok(!fs.existsSync(scratch));
    }
  }
}
main().catch(error => {
  console.error(error.code || 'FAIL', error.message);
  if (error.constraint) console.error(`constraint: ${error.constraint}`);
  if (error.cause) console.error(error.cause);
  process.exitCode = 1;
});
