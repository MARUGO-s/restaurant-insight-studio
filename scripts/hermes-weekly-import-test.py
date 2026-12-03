"""Offline contract tests; no network, real user lookup, or Keychain access."""
import base64
import hashlib
import json
import os
import tempfile
import struct
import zlib
from unittest import mock
import importlib.util
from pathlib import Path
import unittest

SCRIPT = Path(__file__).with_name('hermes-weekly-import.py')
SECTIONS = 'summary booking menus words copy sale identity baseline cross tabelog reviewsFull maps x insta platform master actions limits sources changes'.split()
SLUG = 'sushi-koruri'
LABEL = '鮨こるり / SUSHI KORURI'
DATE = '2026-11-30'
IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC'


def sample():
    nav = ''.join(f'<a href="#{s}">{s}</a>' for s in SECTIONS)
    def contents(s):
        if s == 'sources':
            return '<ol><li id="s1"><a href="https://sushi-koruri.com/">公式</a></li></ol>'
        return '<p>東京 <a href="#s1">[1]</a></p>'
    blocks = ''.join(f'<section id="{s}"><h2>{s}</h2>{contents(s)}</section>' for s in SECTIONS)
    return f'<!doctype html><html><head><title>{LABEL}｜分析</title></head><body><header><h1>{LABEL}<br>掲載・口コミ・SNS総合レポート</h1>{DATE} JST</header><nav>{nav}</nav>{blocks}<img src="{IMAGE}" alt="写真"></body></html>'


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue(SCRIPT.is_file(), 'trusted importer is missing')
        spec = importlib.util.spec_from_file_location('import_weekly', SCRIPT)
        assert spec is not None and spec.loader is not None
        self.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.mod)

    def test_prepares_deterministic_private_copy_with_navigation_photo_and_source(self):
        def prepare():
            return self.mod.prepare(SLUG, DATE, sample().encode())
        one, two = prepare(), prepare()
        self.assertEqual(one, two)
        self.assertEqual(one['sha256'], hashlib.sha256(one['html'].encode()).hexdigest())
        for expected in (IMAGE, 'href="#reviewsFull"', 'href="https://sushi-koruri.com/"', '東京', '写真'):
            self.assertIn(expected, one['html'])

    def test_source_urls_with_raw_space_are_not_kept(self):
        self.assertIsNone(self.mod.public_href('https://sushi-koruri.com/menu page'))
        self.assertEqual(self.mod.public_href('https://sushi-koruri.com/menu%20page'), 'https://sushi-koruri.com/menu%20page')

    def test_marugo_s_accepts_its_own_official_path_only(self):
        report = sample().replace(LABEL, 'マルゴエス / MARUGO S').replace('https://sushi-koruri.com/', 'https://marugo-s.com/s/')
        info = self.mod.prepare('marugo-s', DATE, report.encode())
        self.assertEqual(info['name'], 'マルゴエス / MARUGO S')
        for url in ('https://marugo-s.com/', 'https://marugo-s.com/yotsuya/', 'https://marugo-s.com/s/elsewhere'):
            with self.subTest(url=url), self.assertRaises(self.mod.Refused):
                self.mod.prepare('marugo-s', DATE, report.replace('https://marugo-s.com/s/',url).encode())

    def test_legacy_default_preflights_only_the_original_four_stores(self):
        default = ['marugo-shinjuku', 'marugo-yotsuya', 'bistro-cavacava', 'sushi-koruri']
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            profile = home.joinpath(*self.mod.PROFILE)
            for slug in (*default, 'marugo-s'):
                label, host = self.mod.STORES[slug]
                suffix = {'marugo-yotsuya': '/yotsuya/', 'marugo-s': '/s/'}.get(slug, '/')
                file = profile / 'reports' / 'weekly-gourmet' / slug / DATE / 'report.html'
                file.parent.mkdir(parents=True)
                report = sample().replace(LABEL, label).replace('https://sushi-koruri.com/', 'https://' + host + suffix)
                file.write_text(report, encoding='utf-8')
            profile.chmod(0o700)
            events = []
            self.mod.run(home, DATE, None, False, events.append)
            self.assertEqual([e['store'] for e in events], default)
            events.clear()
            self.mod.run(home, DATE, 'marugo-s', False, events.append)
            self.assertEqual([e['store'] for e in events], ['marugo-s'])
            self.assertEqual(events[0]['status'], 'dry-run')

    def test_legacy_help_describes_the_four_store_default(self):
        help_text = self.mod.subprocess.check_output([self.mod.sys.executable, '-ISB', str(SCRIPT), '--help'], text=True)
        self.assertIn('one store (default: all four)', help_text)
        self.assertIn('marugo-s', help_text)

    def test_self_closing_void_tags_preserve_canonical_bytes(self):
        normal = sample().replace('<title>', '<meta charset="utf-8"><title>').replace('</nav>', '</nav><hr>')
        slash = normal.replace('<br>', '<br/>').replace('<hr>', '<hr />').replace('alt="写真">', 'alt="写真" />').replace('charset="utf-8">', 'charset="utf-8"/>')
        self.assertEqual(self.mod.prepare(SLUG, DATE, normal.encode()), self.mod.prepare(SLUG, DATE, slash.encode()))
        for invalid in ('<br></br>', '<script/>', '<img src="https://invalid.example/img"/>'):
            with self.subTest(invalid=invalid), self.assertRaises(self.mod.Refused):
                self.mod.prepare(SLUG, DATE, normal.replace('<hr>', invalid).encode())

    def test_refuses_misbound_incomplete_or_active_reports(self):
        for old, new in [(LABEL, 'another branch'), (DATE, '2026-12-01'),
                         ('id="changes"', 'id="misnamed"'), ('href="#x"', 'href="#bad"'),
                         ('id="s1"', 'id="s2"'), ('sushi-koruri.com', 'example.org'),
                         ('<h2>words</h2>', '<h2 id="x">words</h2>'),
                         ('</body>', '<script>unsafe()</script></body>'),
                         (IMAGE, 'https://sushi-koruri.com/photo.png'), (IMAGE, 'data:image/svg+xml;base64,QQ==')]:
            with self.subTest(old=old[:24]), self.assertRaises(self.mod.Refused):
                self.mod.prepare(SLUG, DATE, sample().replace(old, new).encode())

    def test_discards_unsafe_urls_paths_styles_and_extra_attributes(self):
        private = 'private-fixture-value'
        links = ''.join(f'<a href="{u}">観測</a>' for u in (
            f'file:///Users/{private}/report.html', f'https://sushi-koruri.com/?token={private}',
            f'https://{private}@sushi-koruri.com/', f'https://x.invalid/{private}',
            f'javascript:{private}', f'//localhost/{private}'))
        html = sample().replace('</body>', f'{links}<p style="background:url({private})" onclick="{private}">/Users/{private}/x https://invalid.example/?secret={private}</p></body>')
        result = self.mod.prepare(SLUG, DATE, html.encode())['html']
        self.assertNotIn(private, result)
        self.assertNotIn('onclick', result)
        self.assertIn('観測', result)

    def test_does_not_persist_credential_like_attribute_values_or_local_source_paths(self):
        fake = 'sbp_'+'b'*40
        for attr in ('id','class'):
            raw=sample().replace('東京',f'<span {attr}="{fake}">東京</span>', 1)
            with self.assertRaises(self.mod.Refused): self.mod.prepare(SLUG,DATE,raw.encode())
        self.assertIsNone(self.mod.public_href('https://sushi-koruri.com/Users/test/local-file'))

    def test_bounds_raster_dimensions_and_drops_private_image_metadata(self):
        prefix, enc = IMAGE.split(','); b = base64.b64decode(enc)
        chunk = b'tEXtComment\0file:///Users/fixture/report.html'
        extra = struct.pack('>I',len(chunk)-4)+chunk+struct.pack('>I',zlib.crc32(chunk))
        with_metadata = b[:33]+extra+b[33:]
        self.assertEqual(self.mod.photo(prefix+','+base64.b64encode(with_metadata).decode()),IMAGE)
        for raw in (b[:16]+b'\xff'*8+b[24:], b[:8]+b'IEND\xaeB`\x82', b'\xff\xd8\xff\xd9'):
            with self.assertRaises(self.mod.Refused): self.mod.photo(('data:image/jpeg;base64,' if raw[0]==255 else prefix+',')+base64.b64encode(raw).decode())

    def test_limits_preflight_and_rejects_invisible_database_controls(self):
        for raw in (b'x'*(self.mod.MAX_HTML+1),sample().replace('東京','東京\x00').encode(),
                    sample().replace('</body>',f'<img src="{IMAGE}">'*30+'</body>').encode()):
            with self.assertRaises(self.mod.Refused): self.mod.prepare(SLUG,DATE,raw)

    def test_strict_file_and_config_scope(self):
        self.assertTrue(hasattr(self.mod, 'read_target'), 'fixed paths not implemented')
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            profile = home.joinpath(*self.mod.PROFILE)
            p = profile / 'reports' / 'weekly-gourmet' / SLUG / DATE / 'report.html'
            p.parent.mkdir(parents=True)
            profile.chmod(0o700)
            p.write_bytes(sample().encode())
            self.assertEqual(self.mod.read_target(home, SLUG, DATE), p.read_bytes())
            cfg = profile / 'ris-weekly-private' / 'owner.json'
            cfg.parent.mkdir(mode=0o700)
            valid = {'owner_email':'fixture@example.invalid','expected_owner_id':'11111111-1111-4111-8111-111111111111'}
            cfg.write_text(json.dumps(valid)); cfg.chmod(0o600)
            self.assertEqual(self.mod.read_owner(home), valid)
            for mode in (0o644, 0o640, 0o666):
                cfg.chmod(mode)
                with self.assertRaises(self.mod.Refused): self.mod.read_owner(home)
            cfg.chmod(0o600)
            for bad in ({'owner_email': valid['owner_email']}, dict(valid, project='other'), dict(valid,expected_owner_id='bogus')):
                cfg.write_text(json.dumps(bad))
                with self.assertRaises(self.mod.Refused): self.mod.read_owner(home)
            cfg.write_text(json.dumps(valid)); cfg.parent.chmod(0o755)
            with self.assertRaises(self.mod.Refused): self.mod.read_owner(home)
            cfg.parent.chmod(0o700)
            for slug, date in [(SLUG, '../../archive'), ('..', DATE), (SLUG,'2026-02-30')]:
                with self.assertRaises(self.mod.Refused): self.mod.read_target(home, slug, date)
            p.chmod(0o666)
            with self.assertRaises(self.mod.Refused): self.mod.read_target(home, SLUG, DATE)
            p.unlink(); p.symlink_to(cfg)
            with self.assertRaises((OSError,self.mod.Refused)): self.mod.read_target(home, SLUG, DATE)
            p.unlink(); os.link(cfg,p)
            with self.assertRaises(self.mod.Refused): self.mod.read_target(home, SLUG, DATE)
            with self.assertRaises(self.mod.Refused): self.mod.read_owner(home)
            p.unlink(); p.parent.rename(p.parent.with_name('real')); p.parent.symlink_to('real')
            with self.assertRaises((OSError,self.mod.Refused)): self.mod.read_target(home, SLUG, DATE)


    def test_transport_pins_origin_keeps_token_in_memory_and_never_redirects(self):
        self.assertTrue(hasattr(self.mod, 'Management'), 'fixed transport missing')
        fake = 'sbp_' + 'a'*40
        with mock.patch.object(self.mod.sys, 'platform', 'darwin'), mock.patch.object(self.mod.subprocess, 'run') as run:
            for wire in (fake.encode(), b'go-keyring-base64:'+base64.b64encode(fake.encode())):
                run.return_value.stdout = wire+b'\n'
                run.return_value.returncode = 0
                self.assertEqual(self.mod.keychain_token(),fake)
                argv = run.call_args.args[0]; opts = run.call_args.kwargs
                self.assertEqual(argv, ['/usr/bin/security','find-generic-password','-s','Supabase CLI','-a','supabase','-w'])
                self.assertNotIn(fake, repr(argv)); self.assertEqual(opts['env'],{})
            run.return_value.stdout = b'wrong-key'
            with self.assertRaises(self.mod.Refused): self.mod.keychain_token()
        with mock.patch.object(self.mod.ssl,'SSLContext') as tls, mock.patch.object(self.mod.http.client,'HTTPSConnection') as factory:
            con = factory.return_value
            response = con.getresponse.return_value
            response.status = 307
            with self.assertRaises(self.mod.Refused): self.mod.Management(fake).lookup('fixture@example.invalid')
            self.assertEqual(con.request.call_count,1); response.read.assert_not_called()
            response.status=201; response.read.return_value=b'[]'
            self.assertEqual(self.mod.Management(fake).lookup('fixture@example.invalid'),[])
            self.assertEqual(factory.call_args.args, ('api.supabase.com',))
            method, path = con.request.call_args.args[:2]; opts=con.request.call_args.kwargs
            self.assertEqual((method,path), ('POST','/v1/projects/ycsqfajidusuibqljjwr/database/query'))
            body=json.loads(opts['body']); self.assertIs(body['read_only'],True)
            self.assertIn('lower($1::text)',body['query']); self.assertIn('limit 2',body['query'].lower())
            self.assertEqual(body['parameters'],['fixture@example.invalid']); self.assertNotIn('fixture',body['query'])
            self.assertEqual(opts['headers']['Authorization'],'Bearer '+fake)
            self.assertNotIn(fake,repr(body))


    def test_workflow_only_verifies_exact_owner_identity_and_stored_bytes(self):
        self.assertTrue(hasattr(self.mod,'run'), 'import/readback workflow missing')
        m = self.mod
        owner = '11111111-1111-4111-8111-111111111111'
        rid = '22222222-2222-4222-8222-222222222222'
        cfg = {'owner_email':'fixture@example.invalid','expected_owner_id':owner}
        entry = m.prepare(SLUG, DATE, sample().encode())
        receipt = {'id':rid,'revision':1,'content_sha256':entry['sha256'],'inserted':True}
        row = {'owner_id':owner,'store_slug':SLUG,'store_name':LABEL,'report_date':DATE,'id':rid,'revision':1,'content_sha256':entry['sha256'],'computed_sha256':entry['sha256']}
        elig = [{'id':owner,'eligible':True}]
        with mock.patch.object(m,'read_target',return_value=sample().encode()), mock.patch.object(m,'read_owner',return_value=cfg) as config, mock.patch.object(m,'keychain_token',return_value='mock') as token, mock.patch.object(m.Management,'_post') as post:
            events = []
            m.run(None, DATE, SLUG, False, events.append)
            token.assert_not_called(); config.assert_not_called(); post.assert_not_called()
            self.assertEqual(events[-1]['status'],'dry-run'); self.assertNotIn('html',events[-1]); self.assertNotIn(cfg['owner_email'],repr(events))
            with self.assertRaises(m.Refused): m.run(None,DATE,None,True,events.append)
            token.assert_not_called(); config.assert_not_called(); post.assert_not_called()
            for bad in ([], elig*2,[{'id':rid,'eligible':True}],[{'id':owner,'eligible':False}]):
                post.reset_mock(); post.side_effect=[bad]
                with self.assertRaises(m.Refused): m.run(None,DATE,SLUG,True,events.append)
                self.assertEqual(post.call_count,1)
            for field in row:
                altered=dict(row); altered[field]='unexpected'
                post.side_effect=[elig,[{'receipt':receipt}],[altered]]
                with self.subTest(field=field), self.assertRaises(m.Refused): m.run(None,DATE,SLUG,True,events.append)
            for replay in (False,True):
                post.reset_mock(); post.side_effect=[elig,[{'receipt':dict(receipt,inserted=not replay)}],[row]]
                m.run(None,DATE,SLUG,True,events.append)
                self.assertEqual(events[-1]['id'],rid); self.assertEqual(events[-1]['revision'],1)
                self.assertEqual(events[-1]['status'],'verified'); self.assertNotIn(owner,repr(events)); self.assertNotIn(entry['html'],repr(events))
                calls = [c.args for c in post.call_args_list]
                self.assertEqual([c[2] for c in calls],[True,False,True]); sql,params,_ = calls[1]
                self.assertIn('restaurant_insight_import_hermes_report',sql); self.assertIn('auth.users',sql)
                self.assertEqual(params,[cfg['owner_email'],owner,SLUG,LABEL,DATE,entry['html'],entry['sha256']]); self.assertNotIn(entry['html'],sql)
                self.assertEqual(calls[2][1],[rid,owner,SLUG,DATE]); self.assertIn('sha256(pg_catalog.convert_to(report_html',calls[2][0]); self.assertNotIn('select *',calls[2][0].lower())
            post.reset_mock(); post.side_effect=[elig,[{'receipt':dict(receipt,revision=True)}]]
            with self.assertRaises(m.Refused): m.run(None,DATE,SLUG,True,events.append)
            self.assertEqual(post.call_count,2)


if __name__ == '__main__':
    unittest.main()
