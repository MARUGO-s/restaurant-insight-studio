"""Exact HTTPS bytes from Python -> real offline Deno handler, synthetic rows only."""
import base64
import hashlib
import importlib.util
import json
import os
import select
import subprocess
from types import SimpleNamespace
from unittest import mock
from pathlib import Path

testfile = Path(__file__).with_name('hermes-cloud-send-test.py')
spec = importlib.util.spec_from_file_location('fixture', testfile)
assert spec is not None and spec.loader is not None
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)

case = fx.SenderTests()
case.setUp()
try:
    case.signing_key()
    sender = case.sender()
    pem = sender._load_key(case.profile)
    der = subprocess.check_output([fx.OPENSSL, 'pkey', '-pubin', '-in', case.public, '-outform', 'DER'], env={}, timeout=5)
    public = base64.urlsafe_b64encode(der[-32:]).rstrip(b'=').decode()
    deno = os.environ.get('DENO_BIN', 'deno')
    with subprocess.Popen([deno, 'run', '--no-lock', '--no-config', '--node-modules-dir=none',
                           str(testfile.with_name('hermes-cloud-wire-driver.ts')), public],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        stdin, stdout = proc.stdin, proc.stdout
        assert stdin is not None and stdout is not None

        def exchange(frame, stdin=stdin, stdout=stdout):
            stdin.write((json.dumps(frame, separators=(',', ':'))+'\n').encode())
            stdin.flush()
            if not select.select([stdout], [], [], 30)[0]:
                proc.kill()
                raise AssertionError('offline Deno handler timed out')
            return json.loads(stdout.readline())
        def signed_save_status(store, html):
            sha256 = hashlib.sha256(html.encode()).hexdigest()
            status, _ = sender._post(pem, dict(action='save', store=store, date=fx.DATE, sha256=sha256, html=html))
            return status

        actions = []
        sizes = []
        replies = []
        def conn(host, *, context, timeout):
            assert host == sender.HOST and context.check_hostname and timeout > 0
            response = None
            def request(method, path, *, body, headers):
                nonlocal response
                assert method == 'POST' and path == sender.ENDPOINT
                actions.append(json.loads(body)['action'])
                sizes.append(len(body))
                status, raw = exchange({'headers': headers, 'wire': base64.b64encode(body).decode()})
                replies.append(status)
                raw = raw.encode()
                response = SimpleNamespace(status=status,length=len(raw),read=lambda limit:raw[:limit])
            return SimpleNamespace(request=request,getresponse=lambda:response,close=lambda:None)
        try:
            with mock.patch.object(fx.http.client,'HTTPSConnection',side_effect=conn):
                first = sender.run(case.profile, fx.SLUG, fx.DATE, apply=True)
                assert first['status']=='verified' and first['inserted'] and first['revision']==1
                second = sender.run(case.profile, fx.SLUG, fx.DATE, apply=True)
                assert second['status']=='verified' and second['id']==first['id'] and 'inserted' not in second
                assert actions==['verify','save','verify','verify'] and replies==[404,200,200,200]
                print('PASS Python actual Ed25519 -> Deno handler: verify -> save -> verify, replay read only')
                cap = 4*1024*1024
                template = fx.example().replace(b'<p onclick=', b'<p>%%</p><p onclick=')
                case.report.write_bytes(template)
                metadata = sender.run(case.profile,fx.SLUG,fx.DATE)
                case.report.write_bytes(template.replace(b'%%',b'"'*(cap-metadata['bytes']+2)))
                report = sender.run(case.profile,fx.SLUG,fx.DATE,apply=True)
                assert report['status']=='verified' and report['bytes']==cap and report['revision']==2
                assert actions[-3:]==['verify','save','verify'] and replies[-3:]==[404,200,200]
                assert 6*1024*1024<sizes[-2]<=2*cap+1024
                print(f'PASS exact boundary: {cap} HTML bytes / {sizes[-2]} signed JSON bytes')

                stores = (
                    ('marugo-shinjuku', 'MARUGO 新宿三丁目 1号店', 'bar-maru5.com', ''),
                    ('marugo-yotsuya', 'マルゴ四谷 / MARUGO YOTSUYA', 'marugo-s.com', '/yotsuya'),
                    ('bistro-cavacava', 'BISTRO CAVA CAVA（ビストロ サヴァサヴァ）', 'bistro-cavacava.com', ''),
                    (fx.SLUG, fx.LABEL, 'sushi-koruri.com', ''),
                    ('marugo-s', 'マルゴエス / MARUGO S', 'marugo-s.com', '/s'),
                )
                source = 'https://sushi-koruri.com/'
                dry_run_accepted = []
                edge_accepted = []
                for slug, label, host, path in stores:
                    report_path = case.report.parents[2] / slug / fx.DATE / 'report.html'
                    report_path.parent.mkdir(parents=True, exist_ok=True)
                    template = fx.example().decode().replace(fx.LABEL, label).replace('<p>東京</p>', '<p>公式サイト検証</p>')
                    homepage = f'https://{host}{path}'
                    for official in (homepage + '/', f'https://www.{host}{path}'):
                        report_path.write_text(template.replace(source, official), encoding='utf-8')
                        dry_run = sender.run(case.profile, slug, fx.DATE)
                        assert dry_run['status']=='dry-run' and 'html' not in dry_run
                        got = sender.run(case.profile, slug, fx.DATE, apply=True)
                        assert got['sha256']==dry_run['sha256'] and got['status']=='verified'
                        assert actions[-3:]==['verify','save','verify'] and replies[-3:]==[404,200,200]
                    canonical = sender._prepare(case.profile, slug, fx.DATE)['html']
                    alternate = ('/s' if path == '/yotsuya' else '/yotsuya') if path else '/menu/'
                    invalid = (f'https://{host}{alternate}', homepage + '/?lang=ja', homepage + '/?',
                               homepage + '/#', homepage + '//', homepage + '/./')
                    for url in invalid:
                        # Sign the known canonical fixture with only its source changed to
                        # exercise Edge even when Python correctly refuses the raw report.
                        html = canonical.replace(f'https://www.{host}{path}', url)
                        status = signed_save_status(slug, html)
                        if status != 400:
                            edge_accepted.append((slug, url, status))
                        report_path.write_text(template.replace(source, url), encoding='utf-8')
                        try:
                            sender.run(case.profile, slug, fx.DATE)
                        except sender.Refused as exc:
                            assert str(exc) == 'canonical report unavailable, unsafe or invalid', (slug, url, str(exc))
                        else:
                            dry_run_accepted.append((slug, url))
                assert not (dry_run_accepted or edge_accepted), (dry_run_accepted, edge_accepted)
                print('PASS exact official homepages for all five stores; signed non-homepage variants rejected')

                date = fx.DATE.encode()
                template = fx.example()
                case.report.write_bytes(template.replace(b'</h1> ', b'</h1>'))
                dry_run = sender.run(case.profile, fx.SLUG, fx.DATE)
                assert dry_run['status']=='dry-run' and 'html' not in dry_run
                try:
                    got = sender.run(case.profile, fx.SLUG, fx.DATE, apply=True)
                except sender.Refused as exc:
                    raise AssertionError(f'Python accepted the adjacent cover date; Edge statuses: {replies[-2:]}') from exc
                assert got['sha256']==dry_run['sha256'] and got['status']=='verified'
                assert actions[-3:]==['verify','save','verify'] and replies[-3:]==[404,200,200]

                case.report.write_bytes(template)
                canonical = sender._prepare(case.profile, fx.SLUG, fx.DATE)['html'].encode()
                valid = b'A' + date + b'JST'
                invalid = (b'1' + date, date + b'1', date + b' 1999-01-01', b'<span>' + date[:5] + b'</span>' + date[5:])
                for cover in (valid, *invalid):
                    case.report.write_bytes(template.replace(date, cover))
                    if cover == valid:
                        dry_run = sender.run(case.profile, fx.SLUG, fx.DATE)
                        assert dry_run['status']=='dry-run'
                    else:
                        with case.assertRaises(sender.Refused):
                            sender.run(case.profile, fx.SLUG, fx.DATE)
                    html = canonical.replace(date, cover).decode()
                    status = signed_save_status(fx.SLUG, html)
                    assert status == (200 if cover == valid else 400), (cover, status)
                print('PASS adjacent cover dates and ASCII digit boundaries on both parsers')

                # Source text can remain, but the canonical body must not carry
                # a link with malformed escapes or non-UTF-8 percent bytes.
                for suffix in ('caf%E9', 'caf%', 'caf%GG', 'caf%C3', 'caf%25E9', '/menu', 'caf%C3%A9', 'menu%20page'):
                    valid_link = suffix in ('caf%C3%A9', 'menu%20page')
                    secondary = ('https://www.tokyo-dome.co.jp/' + suffix).encode()
                    report = template.replace(b'</ul>', b'<li id="s2"><a href="' + secondary + b'">source</a></li></ul>')
                    case.report.write_bytes(report)
                    clean = sender._prepare(case.profile,fx.SLUG,fx.DATE)['html']
                    assert (secondary.decode() in clean)==valid_link, suffix
                    got=sender.run(case.profile,fx.SLUG,fx.DATE,apply=True)
                    assert got['status']=='verified'
                print('PASS valid UTF-8 and space escapes preserved; malformed secondary URLs omitted before signing')
        finally:
            stdin.close()
            assert proc.wait(timeout=10)==0
finally:
    case.doCleanups()
