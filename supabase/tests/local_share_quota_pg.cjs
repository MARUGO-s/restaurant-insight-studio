// PG_BIN=<native bin> NODE_PATH=<pg modules> TMPDIR=<private scratch> node supabase/tests/local_share_quota_pg.cjs
// Fresh disposable Unix-socket-only PG; real app migrations. Synthetic Auth/Vault, inert cron/net.
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os');
const path = require('node:path'), net = require('node:net'), cp = require('node:child_process');
const { randomUUID, randomBytes } = require('node:crypto');
const bin = path.resolve(process.env.PG_BIN);
for (const name of Object.keys(process.env)) if (name.startsWith('PG')) delete process.env[name];
const { Client } = require('pg');
const migrations = path.resolve(__dirname, '../migrations');
const candidate = '20261201031000_restaurant_insight_share_remaining.sql';
const rpc = 'public.restaurant_insight_shared_question_remaining';
const col = async (db, sql, args) => Object.values((await db.query(sql, args)).rows[0])[0];

async function test(db) {
  assert.equal(await col(db, 'show listen_addresses'), '');
  console.log('PostgreSQL', await col(db, 'show server_version'), '(TCP disabled)');
  await db.query(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,deleted_at timestamptz,is_anonymous boolean,banned_until timestamptz);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth to authenticated,service_role;
    alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
    alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;
    create schema extensions; create extension pgcrypto with schema extensions;
    create schema net; create table net.http_request_queue(id int); create table net._http_response(id int);
    create schema cron; create function cron.schedule(text,text,text) returns bigint language sql as $$select 1::bigint$$;
    create schema vault; create table vault.decrypted_secrets(id uuid default gen_random_uuid(),name text primary key,updated_at timestamptz default now(),decrypted_secret text);`);
  for (const file of fs.readdirSync(migrations).filter(n=>n.endsWith('.sql') && n < candidate).sort()) {
    let sql = fs.readFileSync(path.join(migrations,file),'utf8');
    if (file === '20261031070000_restaurant_insight_durable_jobs.sql') sql = sql.replace('create extension if not exists pg_cron;','').replace('create extension if not exists pg_net;','');
    await db.query(sql);
  }
  if (!process.argv.includes('--baseline')) await db.query(fs.readFileSync(path.join(migrations,candidate),'utf8'));
  assert.ok(await col(db,'select to_regprocedure($1)',[rpc+'(text,text)']), 'remaining RPC missing');
  const denied = {status:'denied'}, owner = randomUUID(), password = randomUUID();
  await db.query('insert into auth.users(id) values($1)',[owner]);
  await db.query("insert into vault.decrypted_secrets(name,decrypted_secret) values('ris_share_qa_verifier_v1',extensions.crypt($1,extensions.gen_salt('bf',10)))",[password]);
  const make = async (url,enabled=true) => {
    const t = randomBytes(32).toString('hex');
    const id = await col(db,`insert into public.restaurant_insight_reports(user_id,store_name,store_url,selected_sites,agents,critique,report)
      values($1,'fixture',$2,'["sample"]','[]','fixture','fixture') returning id`,[owner,url]);
    await db.query('insert into public.restaurant_insight_report_shares(report_id,token,question_enabled) values($1,$2,$3)',[id,t,enabled]);
    const {status,grant:g} = await col(db,'select public.restaurant_insight_open_share($1,$2)',[t,password]);
    assert.equal(status,'ok'); return {id,t,g};
  };
  const quota = async ({t,g},expected) => {
    await db.query('begin read only; set local role service_role');
    try { assert.deepEqual(await col(db,`select ${rpc}($1,$2)`,[t,g]), typeof expected==='number'?{remaining:expected}:expected); }
    finally { await db.query('rollback'); }
  };
  const reserve = (x) => col(db,'select public.restaurant_insight_reserve_shared_question($1,$2,$3)',[x.t,x.g,randomUUID()]);
  for (const role of ['anon','authenticated','service_role']) {
    assert.equal(await col(db,'select has_function_privilege($1,$2,\'execute\')',[role,rpc+'(text,text)']),role==='service_role');
  }
  const a=await make('https://bar-maru5.com/'), same=await make('http://bar-maru5.com'), ro=await make('https://claudia2.com',false);
  await db.query("set time zone interval '-15:00' hour to minute"); // session date deliberately differs from JST
  await db.query(`insert into ris_share_gate.reservations select gen_random_uuid(),(statement_timestamp() at time zone 'Asia/Tokyo')::date-1,extensions.digest($1,'sha256') from generate_series(1,11)`,[a.t]);
  await quota(a,10); await quota(a,10);
  for (let i=0;i<4;i++) assert.equal((await reserve(same)).status,'ok');
  await quota(a,6); // another link, same branch; read-only third branch adds nothing
  await quota(ro,denied); await quota({t:a.t,g:null},denied); await quota({t:a.t,g:same.g},denied);
  const b=await make('https://bar-052.com');
  await quota(a,10); await quota(same,6); // per-link bound below global
  for (let i=0;i<10;i++) {
    assert.equal((await reserve(a)).status,'ok'); await quota(a,9-i);
  }
  await quota(b,6); await quota(a,0); assert.equal((await reserve(a)).status,'limited');
  await db.query('delete from public.restaurant_insight_report_shares where report_id=$1',[b.id]);
  await quota(b,denied); await quota(same,0); assert.equal((await reserve(same)).status,'limited'); // now over global cap
  await db.query("update ris_share_gate.open_grants set expires_at=statement_timestamp() where grant_digest=extensions.digest($1,'sha256')",[a.g]);
  await quota(a,denied);
  const trashed=await make('https://bar-052.com'); await quota(trashed,6);
  await db.query('update public.restaurant_insight_reports set deleted_at=now() where id=$1',[trashed.id]);
  await quota(trashed,denied); await quota(same,0);
  await db.query('begin isolation level repeatable read read only; set local role service_role');
  try { assert.deepEqual(await col(db,`select ${rpc}($1,$2)`,[same.t,same.g]),denied); }
  finally { await db.query('rollback'); }
  await db.query('update vault.decrypted_secrets set updated_at=updated_at+interval \'1 second\''); await quota(same,denied);
  assert.equal(await col(db,'select count(*)::int from ris_share_gate.reservations'),25);
  console.log('PASS: service-only, read-only, JST day, alias deduplication, global shrink, per-link countdown, paid reservation parity, capability denials.');
}
async function main() {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ris-quota-')), dir=path.join(tmp,'data'), prev=process.cwd();
  const run=(name,args)=>cp.execFileSync(path.join(bin,name),args,{cwd:tmp,timeout:30000,env:{HOME:tmp,TMPDIR:tmp,PATH:'/usr/bin:/bin',LC_ALL:'C'}});
  let started=false, db;
  try {
    run('initdb',['-D',dir,'--auth-local=trust','--auth-host=reject','-U','postgres','--encoding=UTF8','--no-locale']);
    run('pg_ctl',['-D',dir,'-l',path.join(tmp,'pg.log'),'-w','-o',"-k . -c listen_addresses='' -c statement_timeout=8000",'start']); started=true;
    process.chdir(dir); // relative socket fits even with long scratch paths on macOS
    class LocalSocket extends net.Socket { connect(){return super.connect('./.s.PGSQL.5432');} }
    db=new Client({host:'/unused',port:5432,user:'postgres',database:'postgres',ssl:false,stream:()=>new LocalSocket(),connectionTimeoutMillis:3000});
    await db.connect(); await test(db);
  } finally {
    if(db) await db.end(); process.chdir(prev);
    if(started) run('pg_ctl',['-D',dir,'-m','immediate','-w','stop']);
    fs.rmSync(tmp,{recursive:true,force:true}); assert.ok(!fs.existsSync(tmp));
  }
}
main().catch(e=>{console.error(e.code || 'FAIL', e.message);process.exitCode=1;});
