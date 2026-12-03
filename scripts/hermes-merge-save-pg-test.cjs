// Native PostgreSQL acceptance only; run as a nonroot user with pg 8 and pgcrypto:
// PG_BIN=/path/to/bin NODE_PATH=/path/to/node_modules TMPDIR=/owned/scratch \
//   node scripts/hermes-merge-save-pg-test.cjs [--baseline | --owner-lineage-overlay]
// PG_LIB is optional for bundled binaries. No TCP, external DSN, Auth or jobs.
'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('pg');

const migration = '20261203160000_ris_hermes_merge_save.sql';
const migrations = path.join(__dirname, '../supabase/migrations');
const reports = 'public.restaurant_insight_reports';
const hermes = 'public.restaurant_insight_hermes_reports';
const binding = 'ris_hermes_cloud_ingest.owner_binding';
const bind = 'ris_hermes_cloud_ingest.bind_owner';
const registrations = 'ris_hermes_cloud_ingest.hermes_merge_registrations';
const shares = 'public.restaurant_insight_report_shares';
const saveRpc = 'public.restaurant_insight_cloud_save_hermes_merge';
const verifyRpc = 'public.restaurant_insight_cloud_verify_hermes_merge';
const labels = new Map([
  ['marugo-s','マルゴエス / MARUGO S'], ['marugo-yotsuya','マルゴ四谷 / MARUGO YOTSUYA'],
  ['marugo-shinjuku','MARUGO 新宿三丁目 1号店'], ['sushi-koruri','鮨こるり / SUSHI KORURI'],
  ['bistro-cavacava','BISTRO CAVA CAVA（ビストロ サヴァサヴァ）'],
]);
const one = async (c, sql, params) => (await c.query(sql, params)).rows[0];
const hash = text => createHash('sha256').update(text, 'utf8').digest('hex');
const rejects = (call, code) => assert.rejects(call, { code });
const save = async (c, args) => (await one(c, `select ${saveRpc}($1,$2,$3,$4,$5,$6) as receipt`, args)).receipt;
const verify = async (c, args) => (await one(c, `select ${verifyRpc}($1,$2,$3,$4,$5) as receipt`, args.slice(0, 5))).receipt;
const pair = (prior, original, report) => [prior.id, original.id, hash(prior.report), original.content_sha256, hash(report), report];
const body = (prior, original, overrides = {}) => JSON.stringify({
  overallAssessment: '架空の統合結果', keyFindings: [], actionPlan: [],
  merge: { sourceReportIds: [prior.id, original.id] },
  detailSections: [{ id: 'owner-merge-lineage-v1', title: 'この統合版ができるまで' }],
  ...overrides,
}, null, 2) + '\r\n';
const originalFor = (prior, original) => pair(prior, original, body(prior, original));
const rowSet = async (c, table, condition='', params) => (await c.query(
  `select to_jsonb(t) as row from ${table} t ${condition} order by to_jsonb(t)::text`,params)).rows;
async function blockedBy(db, waiting, blocker) {
  for (let attempt=0; attempt<100; attempt++) {
    if ((await one(db,'select $1::int = any(pg_blocking_pids($2)) as yes', [blocker.processID,waiting.processID])).yes) return;
    await delay(20);
  }
  assert.fail(`${waiting.processID} did not wait on ${blocker.processID}`);
}

async function setup(db) {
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
  const names = fs.readdirSync(migrations).filter(n => /^\d+_.*\.sql$/.test(n) && n <= '20261203130000_restaurant_insight_cloud_hermes_ingest.sql').sort();
  for (const name of names) {
    let sql = fs.readFileSync(path.join(migrations, name), 'utf8');
    // The frozen queue DDL is installed, but scheduler/network extensions are not started.
    if (name === '20261031070000_restaurant_insight_durable_jobs.sql') {
      sql = sql.replace('create extension if not exists pg_cron;', '').replace('create extension if not exists pg_net;', '');
    }
    await db.query(sql);
  }
  await db.query(`alter default privileges grant execute on functions to anon, authenticated, service_role;
    alter default privileges grant all on tables to anon, authenticated, service_role;
    alter default privileges grant usage on schemas to anon, authenticated, service_role;`);
  return names.length;
}

async function acceptance(db, connect) {
  const migrationsLoaded = await setup(db);
  const catalog = async () => (await db.query(`
    select 'relation' as kind,relname::text as name,relacl::text as acl,
      concat(relrowsecurity,':',relforcerowsecurity) as def from pg_class
    where relnamespace='public'::regnamespace and relname like 'restaurant_insight_%' and relkind in ('r','v')
    union all select 'policy',policyname,null,concat_ws('|',tablename,roles::text,permissive,cmd,qual,with_check)
    from pg_policies where schemaname='public' and tablename like 'restaurant_insight_%'
    union all select 'function',oid::regprocedure::text,proacl::text,pg_get_functiondef(oid) from pg_proc
    where pronamespace='public'::regnamespace and proname like 'restaurant_insight_%'
      and proname not in ('restaurant_insight_cloud_save_hermes_merge','restaurant_insight_cloud_verify_hermes_merge')
    union all select 'trigger',t.tgname,null,pg_get_triggerdef(t.oid) from pg_trigger t join pg_class c on c.oid=t.tgrelid
    where c.relnamespace='public'::regnamespace and c.relname like 'restaurant_insight_%' and not t.tgisinternal
    order by 1,2,4`)).rows;
  const beforeCatalog = await catalog();
  if (!process.argv.includes('--baseline')) await db.query(fs.readFileSync(path.join(migrations, migration), 'utf8'));
  const owner = randomUUID(), other = randomUUID();
  const email = 'owner@example.invalid', otherEmail = 'other@example.invalid';
  await db.query(`insert into auth.users (id,email,email_confirmed_at,is_anonymous)
    values ($1,$2,now(),false),($3,$4,now(),false)`, [owner,email,other,otherEmail]);
  const provision = (id=owner, address=email) => db.query(`select ${bind}($1,$2)`, [id,address]);
  await provision();
  const service = await connect();
  await service.query('set role service_role');
  const seedPrior = async ({ user=owner, url='https://marugo-s.com/s/',
    text='先行統合版\r\n', ids=[randomUUID(),randomUUID()], source='merged', id=randomUUID() } = {}) => one(db,
    `insert into ${reports} (id,user_id,store_name,store_url,source,source_report_ids,selected_sites,agents,critique,report)
      values ($1,$2,'先行統合版',$3,$4,$5,'[{"id":"official"}]','[]','',$6) returning id,report`,
    [id,user,url,source,ids,text]);
  const seedHermes = async ({ user=owner, slug='marugo-s', name=labels.get(slug) ?? 'Legacy fixture label',
    text=`<html lang="ja">架空の原本 ${randomUUID()}\r\n</html>\n` } = {}) => {
    const { receipt } = await one(db, `select public.restaurant_insight_import_hermes_report($1,$2,$3,date '2020-01-01',$4,$5) as receipt`,
      [user,slug,name,text,hash(text)]);
    return one(db, `select * from ${hermes} where id=$1`, [receipt.id]);
  };
  const prior = await seedPrior(), original = await seedHermes();
  const report = body(prior, original), args = pair(prior, original, report);
  const claimsFor = input => rowSet(db,registrations,'where owner_id=$1 and prior_id=$2 and hermes_id=$3',[owner,...input.slice(0,2)]);
  await db.query(`insert into ${shares} (report_id,token) values ($1,repeat('a',64))`, [prior.id]);
  const runs = 'public.restaurant_insight_runs', jobs = 'public.restaurant_insight_jobs';
  const { id:run } = await one(db,`select public.restaurant_insight_queue_merge_run($1,$2) id`, [owner,{
    mode:'merge', storeName:'隔離された既存ジョブ', storeUrl:'https://marugo-s.com/s/',
    selectedSites:[{id:'official'}], reportIds:[prior.id,randomUUID()],
  }]);
  assert.ok(run);
  const protectedState = () => Promise.all([
    rowSet(db,reports,'where id=$1',[prior.id]),rowSet(db,hermes,'where id=$1',[original.id]),
    rowSet(db,shares),rowSet(db,runs),rowSet(db,jobs),
  ]);
  const beforeRows = await protectedState();
  await service.query('begin read only');
  assert.equal(await verify(service,args), null, 'an unused, valid pair has clean absence');
  await service.query('commit');
  const receipt = await save(service,args);
  assert.match(receipt.id, /^[a-f0-9-]{36}$/);
  assert.ok(Number.isFinite(Date.parse(receipt.created_at)));
  const expected = { id:receipt.id, created_at:receipt.created_at, report_sha256:hash(report) };
  assert.deepEqual(receipt, { ...expected, inserted:true });
  const originalClaim = [{row:{
    owner_id:owner, prior_id:prior.id, hermes_id:original.id, report_id:receipt.id,
    prior_sha256:args[2], hermes_sha256:args[3], report_sha256:args[4],
  }}];
  assert.deepEqual(await claimsFor(args),originalClaim,'the first save binds the digests without retaining any body');
  for (const zone of ['UTC','Asia/Tokyo']) {
    await service.query('begin read only');
    await service.query('select set_config($1,$2,true)',['TimeZone',zone]);
    assert.deepEqual(await verify(service,args), expected);
    await service.query('commit');
  }
  assert.deepEqual(await one(db, `select user_id,store_name,store_url,source,source_report_ids::text[],
    report,report_sources,group_name,run_id,deleted_at,selected_sites from ${reports} where id=$1`, [receipt.id]), {
    user_id:owner, store_name:original.store_name+'｜統合版＋Hermes', store_url:'https://marugo-s.com/s/',
    source:'merged', source_report_ids:[prior.id,original.id], report, report_sources:[], group_name:null, run_id:null, deleted_at:null,
    selected_sites:[{id:'official',name:'公式サイト',url:'https://marugo-s.com/s/'}],
  });
  console.log(`PASS: first registration, exact private receipt and READ ONLY verify (${migrationsLoaded} frozen migrations)`);

  for (const role of ['anon','authenticated','ris_test_other']) {
    const c=await connect(); await c.query(`set role ${role}`);
    await rejects(() => save(c,args),'42501');
    await rejects(() => verify(c,args),'42501');
  }
  await rejects(() => service.query(`select * from ${registrations}`),'42501');
  await rejects(() => service.query('select ris_hermes_cloud_ingest.require_owner()'),'42501');
  for (const [who,visible] of [[owner,true],[other,false]]) {
    const c=await connect(); await c.query('set role authenticated');
    await c.query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify({sub:who})]);
    assert.equal((await one(c,`select exists(select from ${reports} where id=$1) yes`,[receipt.id])).yes,visible);
  }
  await db.query(`delete from ${binding}`);
  await rejects(() => save(service,args),'55000');
  await rejects(() => verify(service,args),'55000');
  await provision();
  for (const [update,undo] of [
    ['email_confirmed_at=null','email_confirmed_at=now()'],['deleted_at=now()','deleted_at=null'],
    ['is_anonymous=true','is_anonymous=false'],["banned_until=now()+interval '1 day'",'banned_until=null'],
    ["email='other-verified@example.invalid'","email='owner@example.invalid'"],
  ]) {
    await db.query(`update auth.users set ${update} where id=$1`,[owner]);
    await rejects(() => save(service,args),'55000');
    await rejects(() => verify(service,args),'55000');
    await db.query(`update auth.users set ${undo} where id=$1`,[owner]);
  }
  console.log('PASS: service-only RPCs, private ledger, app RLS and preflight eligibility');

  const rejectBoth = async (input,code) => { await rejects(() => save(service,input),code); await rejects(() => verify(service,input),code); };
  assert.deepEqual(await save(service,args), {...receipt,inserted:false});
  const changed = pair(prior,original,report+' ');
  await rejectBoth(changed,'23505');

  // Trusted fixture revisions on each input in isolation. Matching the new
  // bytes (and the Hermes metadata hash) is not the original attestation.
  const revisedPrior = prior.report+'改訂';
  await db.query(`update ${reports} set report=$2 where id=$1`,[prior.id,revisedPrior]);
  await rejectBoth(args,'22000');
  await rejectBoth(pair({...prior,report:revisedPrior},original,report),'23505');
  await db.query(`update ${reports} set report=$2 where id=$1`,[prior.id,prior.report]);

  const revisedOriginal = original.report_html+'<!-- 改訂 -->';
  const revisedOriginalSha = hash(revisedOriginal);
  await db.query(`update ${hermes} set report_html=$2,content_sha256=$3 where id=$1`,[original.id,revisedOriginal,revisedOriginalSha]);
  await rejectBoth(args,'22000');
  await rejectBoth(pair(prior,{...original,content_sha256:revisedOriginalSha},report),'23505');
  await db.query(`update ${hermes} set report_html=$2,content_sha256=$3 where id=$1`,[original.id,original.report_html,original.content_sha256]);

  // A claim cannot stand in for a fresh hash of the actual stored output.
  await db.query(`update ${reports} set report=$2 where id=$1`,[receipt.id,changed[5]]);
  await rejectBoth(args,'23505');
  await rejectBoth(changed,'23505');
  await db.query(`update ${reports} set report=$2 where id=$1`,[receipt.id,report]);
  assert.deepEqual(await verify(service,args),expected);
  assert.deepEqual(await save(service,args),{...receipt,inserted:false});
  assert.deepEqual(await claimsFor(args),originalClaim);
  console.log('PASS: original input and output digests remain bound; stored output is freshly hashed');

  const legacyPrior = await seedPrior(), legacyOriginal = await seedHermes();
  const legacyArgs = originalFor(legacyPrior,legacyOriginal);
  await seedPrior({ids:legacyArgs.slice(0,2),text:legacyArgs[5]});
  const legacyRows = () => rowSet(db,reports,'where user_id=$1 and source_report_ids=array[$2::uuid,$3]',
    [owner,...legacyArgs.slice(0,2)]);
  const legacyBefore = await legacyRows();
  assert.equal(legacyBefore.length,1);
  assert.deepEqual(await claimsFor(legacyArgs),[]);
  await rejectBoth(legacyArgs,'23505');
  assert.deepEqual(await claimsFor(legacyArgs),[]);
  assert.deepEqual(await legacyRows(),legacyBefore);
  console.log('PASS: a matching legacy pair without an attestation conflicts without adoption');

  const parent = await seedPrior({ids:[receipt.id,randomUUID()]});
  const reused = pair(parent,original,body(parent,original));
  await rejects(() => save(service,reused),'22023');
  await rejects(() => verify(service,reused),'22023');
  const cycleId = randomUUID();
  const cycle = await seedPrior({id:cycleId,ids:[cycleId,randomUUID()]});
  const cycleArgs = pair(cycle,original,body(cycle,original));
  await rejects(() => save(service,cycleArgs),'22023');
  let deep = prior;
  for (let i=0; i<34; i++) deep = await seedPrior({ids:[deep.id,randomUUID()]});
  const deepArgs = pair(deep,original,body(deep,original));
  await rejects(() => save(service,deepArgs),'22023');
  const fresh = await seedHermes();
  assert.equal((await save(service,pair(parent,fresh,body(parent,fresh)))).inserted,true);
  console.log('PASS: direct-pair replay/conflict, transitive Hermes reuse, cycle/depth refusal and fresh generation');

  await db.query(`update ${reports} set deleted_at=now() where id=$1`,[receipt.id]);
  await rejects(() => save(service,args),'23505');
  await rejects(() => verify(service,args),'23505');
  await db.query(`delete from ${reports} where id=$1`,[receipt.id]);
  await rejects(() => save(service,args),'23505');
  await rejects(() => verify(service,args),'23505');
  await rejects(() => save(service,reused),'22023');
  assert.equal((await one(db,`select count(*)::int n from ${reports} where source_report_ids=array[$1::uuid,$2]`,args.slice(0,2))).n,0);
  assert.deepEqual(await claimsFor(args),originalClaim);
  console.log('PASS: soft trash and hard purge do not revive the pair');

  for (const [slug,official,alias] of [
    ['marugo-s','https://marugo-s.com/s/','https://www.marugo-s.com/s'],
    ['marugo-yotsuya','https://marugo-s.com/yotsuya/','https://marugo-s.com/yotsuya'],
    ['marugo-shinjuku','https://bar-maru5.com/','https://www.bar-maru5.com'],
    ['sushi-koruri','https://sushi-koruri.com/','https://www.sushi-koruri.com/'],
    ['bistro-cavacava','https://www.bistro-cavacava.com/','https://bistro-cavacava.com'],
  ]) {
    const p = await seedPrior({url:alias}), h = await seedHermes({slug});
    const r = await save(service,originalFor(p,h));
    assert.deepEqual(await one(db,`select store_url from ${reports} where id=$1`,[r.id]),{store_url:official});
  }
  for (const url of ['http://marugo-s.com/s/','https://marugo-s.com/','https://marugo-s.com/yotsuya/',
    'https://marugo-s.com/s/booking','https://marugo-s.com/s//','https://marugo-s.com/s/?mode=owner',
    'https://marugo-s.com/s/#s','https://marugo-s.com:443/s/','https://guest@marugo-s.com/s/',
    'https://marugo-s.com/%73','https://marugo-s.com.example.invalid/s/']) {
    await rejectBoth(originalFor(await seedPrior({url}),original),'22023');
  }
  const trashed = await seedPrior();
  await db.query(`update ${reports} set deleted_at=now() where id=$1`,[trashed.id]);
  for (const [p,h] of [[await seedPrior({user:other}),original], [prior,await seedHermes({user:other})],
    [await seedPrior({source:'insight_studio',ids:null}),original], [trashed,original],
    [prior,await seedHermes({slug:'legacy-other-branch'})], [prior,await seedHermes({name:'界'.repeat(120)})],
    [prior,await seedHermes({name:labels.get('marugo-yotsuya')})]]) {
    await rejectBoth(originalFor(p,h),'22023');
  }
  console.log('PASS: all five pinned branches; cross-owner, wrong-source, trash and alternate paths refused');

  const testPrior = await seedPrior(), testHermes = await seedHermes(), valid = originalFor(testPrior,testHermes);
  await rejectBoth([null,...valid.slice(1)],'22023');
  await rejectBoth([testPrior.id,testPrior.id,...valid.slice(2)],'22023');
  for (const index of [2,3,4]) for (const bad of [null,'x'.repeat(64), 'A'.repeat(64),'a'.repeat(64)+'\n']) {
    const input=valid.slice(); input[index]=bad; await rejectBoth(input,'22023');
  }
  for (const b of ['[1]', 'not json', 'null', valid[5].replace('"merge":', '"merge":{},"merge":'),
    body(testPrior,testHermes,{merge:{sourceReportIds:[testHermes.id,testPrior.id]}}),
    body(testPrior,testHermes,{keyFindings:{}}),body(testPrior,testHermes,{actionPlan:null}),
    body(testPrior,testHermes,{keyFindings:['not a finding object']}),
    body(testPrior,testHermes,{actionPlan:[null]}),
    body(testPrior,testHermes,{detailSections:[null,{id:'owner-merge-lineage-v1'}]}),
    body(testPrior,testHermes,{detailSections:[]}),
    body(testPrior,testHermes,{detailSections:Array(2).fill({id:'owner-merge-lineage-v1'})}),
    body(testPrior,testHermes,{referenceFiles:[{name:'fixture private reference'}]})]) {
    await rejects(() => save(service,pair(testPrior,testHermes,b)),'22023');
  }
  for (const value of [null,false,0,'',[],{}]) {
    const wrapped = body(testPrior,testHermes,{report:value});
    await rejects(() => save(service,pair(testPrior,testHermes,wrapped)),'22023');
  }
  assert.deepEqual(await claimsFor(valid),[]);
  assert.equal(await verify(service,valid),null);
  console.log('PASS: a top-level report member is rejected for every JSON value type');
  await rejects(() => save(service,[...valid.slice(0,5),valid[5].trim()]),'22023');
  await db.query(`update ${reports} set report=report||' ' where id=$1`,[testPrior.id]);
  await rejectBoth(valid,'22000');
  await db.query(`update ${reports} set report=$2 where id=$1`,[testPrior.id,testPrior.report]);
  await db.query(`update ${hermes} set report_html=report_html||' ' where id=$1`,[testHermes.id]);
  await rejectBoth(valid,'22000');
  await db.query(`update ${hermes} set report_html=$2,content_sha256=$3 where id=$1`,[testHermes.id,testHermes.report_html,hash('forged fixture metadata')]);
  await rejectBoth(valid,'22000');
  await db.query(`update ${hermes} set content_sha256=$2 where id=$1`,[testHermes.id,testHermes.content_sha256]);
  assert.equal(await verify(service,valid),null);
  const padding = 1048576-Buffer.byteLength(valid[5]);
  const maximum = valid[5]+' '.repeat(padding);
  await rejects(() => save(service,pair(testPrior,testHermes,maximum+'a')),'22023');
  const maxReceipt = await save(service,pair(testPrior,testHermes,maximum));
  assert.equal(maxReceipt.report_sha256,hash(maximum));
  await db.query(`update ${reports} set report=report||' ' where id=$1`,[maxReceipt.id]);
  await rejects(() => verify(service,pair(testPrior,testHermes,maximum)),'23505');
  console.log('PASS: object/lineage bounds, UTF-8 exact rehash, spoofed stored SHA and 1 MiB ceiling');

  const waiter = await connect(); await waiter.query('set role service_role');
  const editor = await connect();
  const countPair = async input => (await one(db,`select count(*)::int n from ${reports}
    where source='merged' and source_report_ids=array[$1::uuid,$2]`,input.slice(0,2))).n;
  for (const different of [false,true]) {
    const p = await seedPrior(), input = originalFor(p,original);
    const pendingInput = different ? pair(p,original,input[5]+'\n') : input;
    let pending;
    try {
      await service.query('begin');
      const head = await save(service,input);
      assert.equal(head.inserted,true);
      assert.equal(await verify(waiter,input),null); // no partial receipt and no row locks
      pending = save(waiter,pendingInput); pending.catch(() => {});
      await blockedBy(db,waiter,service);
      await service.query('commit');
      if (different) await rejects(() => pending,'23505');
      else assert.deepEqual(await pending,{...head,inserted:false});
      assert.equal(await countPair(input),1);
    } finally { await service.query('rollback'); if (pending) await pending.catch(() => {}); }
  }
  for (const [target,commit] of [['prior',true],['hermes',true],['prior',false]]) {
    const p = await seedPrior(), h = await seedHermes(), input = originalFor(p,h);
    let pending;
    try {
      await editor.query('begin');
      if (target==='prior') await editor.query(`update ${reports} set report=report||' ' where id=$1`,[p.id]);
      else await editor.query(`update ${hermes} set report_html=report_html||' ' where id=$1`,[h.id]);
      pending = save(waiter,input); pending.catch(() => {});
      await blockedBy(db,waiter,editor);
      await editor.query(commit?'commit':'rollback');
      if (commit) await rejects(() => pending,'22000');
      else assert.equal((await pending).inserted,true);
      assert.equal(await countPair(input),commit?0:1);
    } finally { await editor.query('rollback'); if (pending) await pending.catch(() => {}); }
  }
  const heldPrior = await seedPrior();
  const heldOriginal = await seedHermes();
  const held = originalFor(heldPrior,heldOriginal);
  const mutations = [];
  try {
    await service.query('begin');
    assert.equal((await save(service,held)).inserted,true);
    for (const [sql,params] of [
      [`update ${reports} set report=report where id=$1`,[heldPrior.id]],
      [`update ${hermes} set report_html=report_html where id=$1`,[heldOriginal.id]],
      ['update auth.users set banned_until=banned_until where id=$1',[owner]],
      [`update ${binding} set verified_email=verified_email where singleton`,[]],
    ]) {
      const c = await connect();
      await c.query('begin');
      const pending = c.query(sql,params); pending.catch(() => {});
      mutations.push({c,pending});
      await blockedBy(db,c,service);
    }
    await service.query('rollback');
    for (const {pending} of mutations) assert.equal((await pending).rowCount,1);
    assert.equal(await countPair(held),0);
    assert.deepEqual(await claimsFor(held),[]);
    assert.equal(await verify(waiter,held),null);
  } finally {
    await service.query('rollback');
    for (const {c,pending} of mutations) { await pending.catch(() => {}); await c.query('rollback'); }
  }
  console.log('PASS: concurrent replay/conflict and SHARE waits fence committed changes to both originals');

  for (const kind of ['disabled','banned','rebound']) {
    const p = await seedPrior(), input = originalFor(p,original);
    let pending;
    try {
      await editor.query('begin');
      await editor.query(`select pg_advisory_xact_lock(hashtextextended('ris:hermes-merge:' || $1::uuid::text || ':' || $2::uuid::text || ':' || $3::uuid::text,0))`,[owner,...input.slice(0,2)]);
      pending = save(waiter,input); pending.catch(() => {});
      await blockedBy(db,waiter,editor);
      if (kind==='disabled') await db.query(`delete from ${binding}`);
      if (kind==='banned') await db.query("update auth.users set banned_until=now()+interval '1 day' where id=$1",[owner]);
      if (kind==='rebound') await provision(other,otherEmail);
      await editor.query('commit');
      await rejects(() => pending,'55000');
      assert.equal(await countPair(input),0);
    } finally {
      await editor.query('rollback'); if (pending) await pending.catch(() => {});
      await db.query('update auth.users set banned_until=null where id=$1',[owner]);
      await provision();
    }
  }
  await service.query('begin isolation level repeatable read');
  await rejects(() => save(service,valid),'25000');
  await service.query('rollback');

  assert.deepEqual(await protectedState(),beforeRows);
  assert.deepEqual(await catalog(),beforeCatalog);
  console.log('PASS: post-pair-wait owner fence; existing originals, shares, queue, RLS and RPC catalog unchanged');
}

async function ownerLineageOverlay(db) {
  // Optional: test the exact separate overlay with synthetic definitions only.
  const sql = fs.readFileSync(path.join(migrations,'20261203161000_ris_marugo_s_owner_original.sql'),'utf8');
  const fn = 'ris_share_gate.owner_document_branch';
  const meta = () => one(db, `select oid::text,proacl::text,proowner::text,pg_get_functiondef(oid) def
    from pg_proc where oid=to_regprocedure('${fn}(text,text,text)')`);
  await db.query('begin');
  try {
    assert.equal(await meta(),undefined);
    await db.query(sql);
    assert.equal(await meta(),undefined);
    await db.query(`create function ${fn}(saved_url text,saved_name text,hermes_slug text)
      returns text language plpgsql stable set search_path = '' as $fixture$
      begin
        if hermes_slug is not null then
          return (select 'registry:' || x.branch from (values
      ('marugo-yotsuya','マルゴ四谷 / MARUGO YOTSUYA','ris-jp:13245349'),
      ('sushi-koruri','鮨こるり / SUSHI KORURI','ris-jp:13285110')
          ) as x(slug,name,branch) where x.slug=hermes_slug and x.name=saved_name);
        end if;
        return case saved_url when 'https://marugo-s.com/s/' then 'registry:ris-jp:13316863' end;
      end;
      $fixture$;
      revoke all on function ${fn}(text,text,text) from public,anon,authenticated,service_role;
      grant execute on function ${fn}(text,text,text) to authenticated;`);
    const { def:oldDef, ...identity } = await meta();
    await db.query(sql);
    const { def:newDef, ...modifiedIdentity } = await meta();
    assert.notEqual(oldDef,newDef);
    assert.deepEqual(modifiedIdentity,identity);
    for (const [args,expected] of [
      [[null,labels.get('marugo-s'),'marugo-s'],'registry:ris-jp:13316863'],
      [['https://marugo-s.com/s/',labels.get('marugo-s'),null],'registry:ris-jp:13316863'],
      [[null,labels.get('marugo-yotsuya'),'marugo-s'],null],
      [[null,labels.get('marugo-yotsuya'),'marugo-yotsuya'],'registry:ris-jp:13245349'],
      [[null,labels.get('sushi-koruri'),'sushi-koruri'],'registry:ris-jp:13285110'],
    ]) assert.equal((await one(db,`select ${fn}($1,$2,$3) branch`,args)).branch,expected);
    await db.query(sql);
    assert.deepEqual(await meta(),{def:newDef,...identity});
    await db.query(`create or replace function ${fn}(saved_url text,saved_name text,hermes_slug text)
      returns text language sql stable set search_path = '' as $$select null::text$$;
      savepoint unexpected_overlay`);
    const unexpected = await meta();
    await assert.rejects(() => db.query(sql),{code:'P0001',message:'Unexpected owner lineage mapping; skip deployment until reviewed'});
    await db.query('rollback to unexpected_overlay');
    assert.deepEqual(await meta(),unexpected);
  } finally { await db.query('rollback'); }
  assert.equal(await meta(),undefined);
  console.log('PASS: optional overlay no-op, exact branch fix, unchanged OID/ACL, idempotence and unknown-shape guard');
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-merge-pg-'));
  const prev = process.cwd(), data = path.join(tmp, 'data');
  const bin = name => process.env.PG_BIN ? path.resolve(prev, process.env.PG_BIN, name) : name;
  const env = { PATH:process.env.PATH, HOME:tmp, TMPDIR:tmp, LC_ALL:'C' };
  if (process.env.PG_LIB) env.LD_LIBRARY_PATH = path.resolve(prev, process.env.PG_LIB);
  const run = (name, args) => execFileSync(bin(name), args, { cwd:tmp, env, timeout:30000, encoding:'utf8' });
  const clients = [];
  let ready = false;
  try {
    run('initdb', ['-D',data,'--auth-local=trust','--auth-host=reject','-U','postgres','--encoding=UTF8','--no-locale']);
    run('pg_ctl', ['-D',data,'-l',path.join(tmp,'pg.log'),'-w','-t','15','-o',
      "-k . -c listen_addresses='' -c unix_socket_permissions=0700 -c statement_timeout=10000",'start']);
    ready = true;
    process.chdir(data);
    // Explicit relative Unix socket avoids both libpq env and sockaddr path limits.
    class FixtureSocket extends net.Socket { connect() { return super.connect('./.s.PGSQL.5432'); } }
    const connect = async () => {
      const client = new Client({ host:'/unused', port:5432, user:'postgres', database:'postgres', ssl:false,
        password:'unused-in-local-trust-fixture',
        application_name:'ris-hermes-merge-test', stream:() => new FixtureSocket(), connectionTimeoutMillis:3000 });
      clients.push(client);
      await client.connect();
      return client;
    };
    const db = await connect();
    assert.equal((await one(db,'show listen_addresses')).listen_addresses, '');
    console.log(`Isolated PostgreSQL ${(await one(db,'show server_version')).server_version}; TCP disabled`);
    await acceptance(db,connect);
    if (process.argv.includes('--owner-lineage-overlay')) await ownerLineageOverlay(db);
  } finally {
    await Promise.allSettled(clients.map(c => c.end()));
    process.chdir(prev);
    if (ready || fs.existsSync(path.join(data, 'postmaster.pid'))) {
      run('pg_ctl', ['-D',data,'-w','-t','15','-m','immediate','stop']);
    }
    assert.equal(fs.existsSync(path.join(data,'.s.PGSQL.5432')),false);
    fs.rmSync(tmp,{recursive:true,force:true});
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
