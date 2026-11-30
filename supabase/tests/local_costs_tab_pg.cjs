// Disposable, Unix-socket-only PostgreSQL with pgcrypto. No live credentials.
'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('pg');


const one = async (c,sql,params) => (await c.query(sql,params)).rows[0];
async function acceptance(db,connect) {
  await db.query(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('app.uid',true),'')::uuid$$;
    create schema extensions; create extension pgcrypto with schema extensions;
    alter default privileges grant all on tables to anon,authenticated,service_role;
    alter default privileges grant all on functions to anon,authenticated,service_role;`);
  const file=path.resolve(__dirname,'../migrations/20261201021000_restaurant_insight_costs_tab.sql');
  if(fs.existsSync(file) && !process.argv.includes('--baseline')) await db.query(fs.readFileSync(file,'utf8'));
  const rpc='public.restaurant_insight_verify_costs_tab';
  assert.ok((await one(db,'select to_regprocedure($1) f',[rpc+'(text)'])).f,'tab verification RPC missing');
  const fixture=randomUUID(), other=randomUUID(), password=randomUUID();
  await db.query('insert into auth.users values($1),($2)',[fixture,other]);
  for(const role of ['anon','authenticated','service_role']){
    assert.equal((await one(db,`select has_schema_privilege($1,'restaurant_insight_costs_private','USAGE') enabled`,[role])).enabled,false);
    assert.equal((await one(db,`select has_function_privilege($1,$2,'EXECUTE') enabled`,[role,rpc+'(text)'])).enabled,role==='authenticated');
  }
  const client=await connect(); await client.query('set role authenticated');
  const verify=async (p)=> (await one(client,`select ${rpc}($1) ok`,[p])).ok;
  assert.equal(await verify(password),false);
  await client.query(`select set_config('app.uid',$1,false)`,[fixture]);assert.equal(await verify(password),false);
  await db.query(`insert into restaurant_insight_costs_private.config(verifier) values(extensions.crypt($1,extensions.gen_salt('bf',6)))`,[password]);
  for(const p of [null,'','x'.repeat(73),'incorrect',password+' '])assert.equal(await verify(p),false);
  assert.equal(await verify(password),true);
  for(let i=0;i<5;i++) assert.equal(await verify('not-it'),false);
  assert.equal(await verify(password),false,'cooldown after repeated failures');
  await client.query(`select set_config('app.uid',$1,false)`,[other]); assert.equal(await verify(password),true);
  await db.query(`update restaurant_insight_costs_private.attempts set window_start=now()-interval '2 minutes'`);
  await client.query(`select set_config('app.uid',$1,false)`,[fixture]); assert.equal(await verify(password),true);
  console.log('PASS: missing config/identity, ACLs, exact match, invalid input, cooldown, independent user and expiry.');
}
async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-costs-pg-'));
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
