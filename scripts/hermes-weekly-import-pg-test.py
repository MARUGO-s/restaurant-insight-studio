"""Optional integration: actual import queries/receipts against a disposable PostgreSQL.
Requires PG_BIN (initdb+pg_ctl, pgcrypto), NODE_PATH (pg 8), node; no server URL accepted.
Only synthetic reports/accounts; Unix socket inside new private PGDATA, no TCP/Keychain.
"""
import contextlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
from unittest import mock

HERE = Path(__file__).resolve().parent
M = runpy.run_path(str(HERE / 'hermes-weekly-import.py'))
FIX = runpy.run_path(str(HERE / 'hermes-weekly-import-test.py'))
NODE_CLIENT = '''const {Client}=require('pg'),net=require('node:net'),fs=require('node:fs');
class Socket extends net.Socket { connect(){return super.connect('./.s.PGSQL.5432')} }
(async()=>{const c=new Client({host:'/unused',port:5432,stream:()=>new Socket(),user:'postgres',database:'postgres',ssl:false,connectionTimeoutMillis:2000}); await c.connect(); try {
const {sql,args,ro}=JSON.parse(fs.readFileSync(0,'utf8')); await c.query(ro?'BEGIN READ ONLY':'BEGIN');const result=await c.query(sql,args);await c.query('COMMIT');process.stdout.write(JSON.stringify(result.rows||[])); } finally {await c.end()} })().catch(()=>{process.exitCode=1});'''


def main():
    bins = Path(os.environ['PG_BIN']).resolve()
    modules = os.environ['NODE_PATH']
    node = shutil.which('node'); assert node
    with tempfile.TemporaryDirectory(prefix='ris-import-pg-') as tmp:
        data = Path(tmp)/'data'
        env = {'HOME':tmp,'TMPDIR':tmp,'LC_ALL':'C','PATH':'/usr/bin:/bin','NODE_PATH':modules}
        def pg(tool, *args):
            subprocess.run([str(bins/tool),*map(str,args)], cwd=tmp, env=env, check=True, stdout=subprocess.DEVNULL, timeout=30)
        def query(sql, args=None, read_only=False):
            out=subprocess.run([node,'-e',NODE_CLIENT], input=json.dumps({'sql':sql,'args':args or [],'ro':read_only}),
                               cwd=data, env=env, capture_output=True, text=True, check=True, timeout=10)
            return json.loads(out.stdout)
        pg('initdb','-D',data,'--auth-local=trust','--auth-host=reject','-U','postgres','--encoding=UTF8','--no-locale')
        pg('pg_ctl','-D',data,'-l',Path(tmp)/'pg.log','-w','-o',"-k . -c listen_addresses='' -c statement_timeout=8000",'start')
        try:
            assert query('show listen_addresses') == [{'listen_addresses':''}]
            query('''create role anon; create role authenticated; create role service_role bypassrls;
                     create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,
                        deleted_at timestamptz, is_anonymous boolean, banned_until timestamptz);
                     create function auth.uid() returns uuid language sql stable as $$select null::uuid$$;
                     create schema extensions; create extension pgcrypto with schema extensions;''')
            query((HERE.parent/'supabase/migrations/20261201010000_restaurant_insight_hermes_reports.sql').read_text())
            cfg = {'owner_email':'fixture@example.invalid','expected_owner_id':'11111111-1111-4111-8111-111111111111'}
            query('insert into auth.users(id,email,email_confirmed_at) values ($1,$2,now())', [cfg['expected_owner_id'],cfg['owner_email']])
            slug, day = FIX['SLUG'], FIX['DATE']
            first = M['prepare'](slug,day,FIX['sample']().encode())
            second = M['prepare'](slug,day,FIX['sample']().replace('東京','京都').encode())
            api=M['Management']('unused-fictional-credential')
            with mock.patch.object(api,'_post',side_effect=query):
                assert api.lookup(cfg['owner_email']) == [{'id':cfg['expected_owner_id'],'eligible':True}]
                r1=M['import_one'](api,cfg,first); r2=M['import_one'](api,cfg,second); again=M['import_one'](api,cfg,first)
                assert r1['revision']==1 and r2['revision']==2 and again==dict(r1,inserted=False)
                assert query('select count(*)::int n from public.restaurant_insight_hermes_reports') == [{'n':2}]
                # Each half of the binding matters when both accounts exist and are confirmed.
                other = query("insert into auth.users(id,email,email_confirmed_at) values (gen_random_uuid(),$1,now()) returning id", ['other@example.invalid'])[0]['id']
                assert api.write(cfg['owner_email'],other,first)==[]
                assert api.write('other@example.invalid',cfg['expected_owner_id'],first)==[]
                assert query('select count(*)::int n from public.restaurant_insight_hermes_reports where owner_id=$1',[other]) == [{'n':0}]
                # Account revoked between separate read-only lookup and RPC.
                query('update auth.users set email_confirmed_at=null where id=$1',[cfg['expected_owner_id']])
                assert api.write(cfg['owner_email'],cfg['expected_owner_id'],first)==[]
                query('update auth.users set email_confirmed_at=now() where id=$1',[cfg['expected_owner_id']])
                query('insert into auth.users(id,email,email_confirmed_at) values (gen_random_uuid(),upper($1),now())',[cfg['owner_email']])
                assert len(api.lookup(cfg['owner_email']))==2
                assert api.write(cfg['owner_email'],cfg['expected_owner_id'],first)==[]
                assert query('select count(*)::int n from public.restaurant_insight_hermes_reports') == [{'n':2}]
            print('PASS: actual client SQL + candidate migration: owner, append, changed revision, historical replay, stored-byte readback, revoked/duplicate guard; TCP disabled')
        finally:
            pg('pg_ctl','-D',data,'-m','immediate','-w','stop')

if __name__=='__main__':
    main()
