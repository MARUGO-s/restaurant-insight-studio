"""Local regression tests: no provider, real credentials, or network."""
import base64
import contextlib
import hashlib
import http.client
import importlib.util
import io
import json
import os
from pathlib import Path
import select
import shutil
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest import mock


SCRIPT = Path(__file__).with_name('hermes-merge-send.py')
PRIOR = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
HERMES = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
PRIVATE = 'synthetic-private-marker'
ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
CREATED = '2026-12-04T01:02:03.123456+00:00'
OPENSSL = '/usr/bin/openssl'
MISSING = (404, b'{"error":"not_found"}')
HANDLER = SCRIPT.parent.parent / 'supabase/functions/restaurant-hermes-merge-save/handler.ts'
REPORT = (f' {{\n "merge": {{"sourceReportIds": ["{PRIOR}", "{HERMES}"]}},\n'
          ' "keyFindings": [], "actionPlan": [],\n'
          ' "detailSections": [{"id": "owner-merge-lineage-v1"}],\n'
          f' "intro": "東京 \\"{PRIVATE}\\""\n}}\n')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def packet(report=REPORT):
    return {'schema': 1, 'prior_id': PRIOR, 'hermes_id': HERMES, 'prior_sha256': 'a' * 64,
            'hermes_sha256': 'b' * 64, 'report_sha256': sha(report.encode()), 'report': report}


class SenderTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.path = self.home / (PRIVATE + '.json')
        self.write_packet(packet())

    def write_packet(self, value):
        self.path.write_bytes(value if isinstance(value, bytes) else json.dumps(value).encode())
        self.path.chmod(0o600)

    def cli(self, *args):
        return subprocess.run([sys.executable, '-IB', str(SCRIPT), '--packet', str(self.path), *args],
                              env={'HERMES_HOME': str(self.home / 'missing-home')},
                              capture_output=True, text=True, check=False, timeout=10)

    def sender(self):
        spec = importlib.util.spec_from_file_location('merge_send', SCRIPT)
        assert spec is not None and spec.loader is not None
        sender = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sender)
        return sender

    def signing_key(self, algorithm='ED25519'):
        self.key = self.home / 'ris-weekly-private' / 'cloud-merge-ed25519.pem'
        self.key.parent.mkdir(mode=0o700, exist_ok=True)
        self.public = self.home / 'synthetic-public.pem'
        subprocess.run([OPENSSL, 'genpkey', '-algorithm', algorithm, '-out', self.key],
                       check=True, capture_output=True, env={}, timeout=5)
        self.key.chmod(0o600)
        subprocess.run([OPENSSL, 'pkey', '-in', self.key, '-pubout', '-out', self.public],
                       check=True, capture_output=True, env={}, timeout=5)

    def fake_https(self, responses=(), *, check_signature=False, handler=None):
        exchanges = []
        responses = iter(responses)

        def connect(host, *, context, timeout):
            frame = None
            self.assertEqual(host, 'ycsqfajidusuibqljjwr.supabase.co')
            self.assertTrue(context.check_hostname)
            self.assertIsNone(context.keylog_filename)
            self.assertGreater(timeout, 0)

            def request(method, path, *, body, headers):
                nonlocal frame
                self.assertEqual((method, path), ('POST', '/functions/v1/restaurant-hermes-merge-save'))
                self.assertEqual(set(headers), {'Content-Type', 'Accept', 'x-ris-timestamp', 'x-ris-signature'})
                self.assertEqual(headers['Content-Type'], 'application/json')
                self.assertEqual(headers['Accept'], 'application/json')
                when, signature = headers['x-ris-timestamp'], headers['x-ris-signature']
                self.assertRegex(when, r'^\d{10}$')
                self.assertLessEqual(abs(int(when) - int(time.time())), 10)
                self.assertRegex(signature, r'^[A-Za-z0-9_-]{86}$')
                if check_signature:
                    msg, sig = self.home / 'msg', self.home / 'sig'
                    msg.write_bytes(f'ris-hermes-merge-save-v1\n{when}\n{sha(body)}'.encode('ascii'))
                    sig.write_bytes(base64.urlsafe_b64decode(signature + '=='))
                    verified = subprocess.run([OPENSSL, 'pkeyutl', '-verify', '-pubin', '-inkey', self.public,
                                               '-rawin', '-in', msg, '-sigfile', sig],
                                              env={}, capture_output=True, timeout=5, check=False)
                    self.assertEqual(verified.returncode, 0, 'exact wire Ed25519 signature did not verify')
                exchanges.append(body)
                frame = (body, headers)

            def getresponse():
                if handler is None:
                    item = next(responses)
                else:
                    assert frame is not None
                    item = handler(*frame)
                if isinstance(item, Exception):
                    raise item
                status, raw, *size = item
                if type(raw) is dict:
                    raw = json.dumps(raw).encode()
                return SimpleNamespace(status=status, length=size[0] if size else len(raw),
                                       read=lambda limit: raw[:limit])

            return SimpleNamespace(request=request, getresponse=getresponse, close=lambda: None)

        return mock.patch.object(http.client, 'HTTPSConnection', side_effect=connect), exchanges

    def invoke(self, sender, *args):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(os.environ, HERMES_HOME=str(self.home)), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = sender.main(['--packet', str(self.path), *args])
            except SystemExit as stop:
                code = stop.code
        self.assertNotIn(PRIVATE, out.getvalue() + err.getvalue())
        self.assertNotIn(str(self.home), out.getvalue() + err.getvalue())
        return code, out.getvalue(), err.getvalue()

    def test_default_and_explicit_dry_run_need_no_key_and_emit_only_exact_byte_metadata(self):
        self.assertTrue(SCRIPT.is_file(), 'sender CLI is not implemented')
        original = self.path.read_bytes()
        for args in ((), ('--dry-run',)):
            with self.subTest(args=args):
                result = self.cli(*args)
                self.assertEqual(result.returncode, 0, result.stderr)
                expected = {k: v for k, v in packet().items() if k not in ('schema', 'report')}
                self.assertEqual(json.loads(result.stdout),
                                 dict(expected, bytes=len(REPORT.encode()), status='dry-run'))
                self.assertEqual(result.stderr, '')
                self.assertNotIn(PRIVATE, result.stdout)
                self.assertEqual(self.path.read_bytes(), original)
                self.assertEqual(list(self.home.iterdir()), [self.path])

    def test_apply_signs_exact_wire_reads_back_and_repeat_apply_never_resends_report(self):
        sender = self.sender()
        self.signing_key()
        receipt = {'id': ID, 'created_at': CREATED, 'report_sha256': sha(REPORT.encode())}
        saved = dict(receipt, inserted=True)
        boundary, exchanges = self.fake_https([MISSING, (201, saved), (200, receipt), (200, receipt)],
                                              check_signature=True)
        with boundary:
            first = self.invoke(sender, '--apply')
            repeat = self.invoke(sender, '--apply')
        self.assertEqual((first[0], first[2], repeat[0], repeat[2]), (0, '', 0, ''))
        meta = {k: v for k, v in packet().items() if k not in ('schema', 'report')}
        self.assertEqual(json.loads(first[1]), dict(meta, bytes=len(REPORT.encode()), status='verified', **{
            k: v for k, v in saved.items() if k not in meta}))
        self.assertEqual(json.loads(repeat[1]), dict(meta, bytes=len(REPORT.encode()), status='verified',
                                                    id=ID, created_at=CREATED))
        meta_wire = (f'"prior_id":"{PRIOR}","hermes_id":"{HERMES}","prior_sha256":"{"a" * 64}",'
                     f'"hermes_sha256":"{"b" * 64}","report_sha256":"{sha(REPORT.encode())}"')
        verify = ('{"action":"verify",' + meta_wire + '}').encode()
        save = ('{"action":"save",' + meta_wire + ',"report":' + json.dumps(REPORT, ensure_ascii=False) + '}').encode()
        self.assertEqual(exchanges, [verify, save, verify, verify])

    def test_dry_run_rejects_missing_reader_fields_also_required_by_handler(self):
        for field in ('keyFindings', 'actionPlan'):
            with self.subTest(field=field):
                obj = json.loads(REPORT)
                del obj[field]
                self.write_packet(packet(json.dumps(obj)))
                got = self.cli()
                self.assertEqual(got.returncode, 1)
                self.assertEqual(got.stdout, '')

    def test_dry_run_rejects_non_object_report_array_elements(self):
        for field in ('keyFindings', 'actionPlan', 'detailSections'):
            with self.subTest(field=field):
                obj = json.loads(REPORT)
                obj[field].append(PRIVATE)
                self.write_packet(packet(json.dumps(obj)))
                got = self.cli()
                self.assertEqual((got.returncode, got.stdout), (1, ''))

    def test_top_level_report_field_in_authored_document_is_rejected_in_all_modes(self):
        sender = self.sender()
        for nested in ({'intro': 'sample'}, [], None, False, 0, ''):
            obj = dict(json.loads(REPORT), report=nested)
            self.write_packet(packet(json.dumps(obj)))
            for mode in ('--dry-run', '--verify', '--apply'):
                with self.subTest(value=nested, mode=mode), \
                        mock.patch.object(sender, '_load_key') as key, \
                        mock.patch.object(http.client, 'HTTPSConnection') as net:
                    code, out, err = self.invoke(sender, mode)
                    key.assert_not_called()
                    net.assert_not_called()
                    self.assertEqual((code, out), (1, ''))
                    self.assertIn('private merge packet unavailable, unsafe or invalid', err)

    def test_malformed_packets_fail_before_accessing_any_key_or_network(self):
        sender = self.sender()
        raw = json.dumps(packet()).encode()
        for value in (dict(packet(), schema=True), dict(packet(), schema=1.0), dict(packet(), schema=2),
                      dict(packet(), prior_id=PRIOR.upper()), dict(packet(), hermes_id=PRIOR),
                      dict(packet(), prior_sha256='A' * 64), dict(packet(), hermes_sha256='b' * 63),
                      dict(packet(), report_sha256='0' * 64), dict(packet(), report={}),
                      dict(packet(), owner=PRIVATE), {}, raw.replace(b'{', b'{"schema":1,', 1),
                      raw.replace(b'{', b'{"extra":NaN,', 1), b'\xff',
                      packet('invalid ' + PRIVATE), packet(REPORT.replace('"merge":', '"merge":{},"merge":')),
                      packet(REPORT.replace('"intro":', '"intro":NaN,"extra":')),
                      packet(REPORT.replace(f'"{PRIOR}", "{HERMES}"', f'"{HERMES}", "{PRIOR}"')),
                      packet(REPORT.replace('owner-merge-lineage-v1', PRIVATE)),
                      packet(REPORT.replace('"owner-merge-lineage-v1"}]', '"owner-merge-lineage-v1"},'
                                            '{"id":"owner-merge-lineage-v1"}]'))):
            with self.subTest(kind=type(value).__name__):
                self.write_packet(value)
                with mock.patch.object(subprocess, 'run') as child, mock.patch.object(http.client, 'HTTPSConnection') as net:
                    code, out, _ = self.invoke(sender, '--apply')
                self.assertEqual((code, out), (1, ''))
                child.assert_not_called()
                net.assert_not_called()

    def test_packet_refuses_insecure_mode_links_nonregular_and_oversized_files(self):
        def reject():
            result = self.cli()
            self.assertEqual((result.returncode, result.stdout), (1, ''))
            self.assertNotIn(PRIVATE, result.stderr)

        self.path.chmod(0o644)
        reject()
        self.path.chmod(0o600)
        real = self.path.with_name('real.json')
        self.path.rename(real)
        self.path.symlink_to(real)
        reject()
        self.path.unlink()
        os.link(real, self.path)
        reject()
        self.path.unlink()
        os.mkfifo(self.path, mode=0o600)
        reject()
        self.path.unlink()
        alias = self.home / 'alias'
        alias.symlink_to(self.home, target_is_directory=True)
        original = self.path
        self.path = alias / real.name
        reject()
        self.path = self.home / '..' / self.home.name / real.name
        reject()
        self.path = original
        real.rename(self.path)
        with self.path.open('r+b') as file:
            file.truncate(7 * 1024 * 1024)
        reject()

    def test_apply_rejects_missing_insecure_or_non_ed25519_key_before_connection(self):
        sender = self.sender()

        def reject():
            with mock.patch.object(http.client, 'HTTPSConnection') as net:
                code, out, _ = self.invoke(sender, '--apply')
            self.assertEqual((code, out), (1, ''))
            net.assert_not_called()

        reject()
        self.signing_key()
        self.key.chmod(0o644)
        reject()
        self.key.chmod(0o600)
        self.key.parent.chmod(0o755)
        reject()
        self.key.parent.chmod(0o700)
        # An existing weekly key is not a fallback, and a symlink to it is not usable.
        weekly = self.key.with_name('cloud-ingest-ed25519.pem')
        self.key.rename(weekly)
        reject()
        self.key.symlink_to(weekly)
        reject()
        self.key.unlink()
        self.signing_key('X25519')
        reject()

    def test_cli_refuses_destination_overrides_repeated_packets_and_conflicting_modes(self):
        for args in (('--url', PRIVATE), ('--packet', PRIVATE), ('--dry-run', '--apply'),
                     ('--verify', '--apply'), ('--app',)):
            with self.subTest(args=args):
                result = self.cli(*args)
                self.assertEqual((result.returncode, result.stdout), (2, ''))
                self.assertNotIn(PRIVATE, result.stderr)

    def test_only_exact_authenticated_envelope_permits_one_save(self):
        sender = self.sender()
        self.signing_key()
        for reply in ((404, b'{"code":"NOT_FOUND"}'), (404, b'{"error":"not_found","extra":true}'),
                      (404, b'{"error":"wrong","error":"not_found"}'), (403, MISSING[1]),
                      (307, MISSING[1]), (429, MISSING[1]), (500, MISSING[1]),
                      (404, MISSING[1], len(MISSING[1]) + 1), TimeoutError(PRIVATE)):
            with self.subTest(reply=type(reply).__name__):
                boundary, exchanges = self.fake_https([reply])
                with boundary:
                    code, out, _ = self.invoke(sender, '--apply')
                self.assertEqual((code, out), (1, ''))
                self.assertEqual([json.loads(body)['action'] for body in exchanges], ['verify'])

    def test_verify_mode_is_read_only_even_when_missing(self):
        sender = self.sender()
        self.signing_key()
        receipt = {'id': ID, 'created_at': CREATED, 'report_sha256': sha(REPORT.encode())}
        nanos = dict(receipt, created_at='2026-12-04T01:02:03.123456789Z')
        for reply, expected in ((MISSING, 1), ((200, receipt), 0), ((200, nanos), 0)):
            with self.subTest(expected=expected):
                boundary, exchanges = self.fake_https([reply])
                with boundary:
                    code, out, _ = self.invoke(sender, '--verify')
                self.assertEqual(code, expected)
                self.assertEqual([json.loads(body)['action'] for body in exchanges], ['verify'])
                if expected:
                    self.assertEqual(out, '')
                else:
                    assert isinstance(reply[1], dict)
                    self.assertEqual(json.loads(out)['id'], ID)
                    self.assertEqual(json.loads(out)['created_at'], reply[1]['created_at'])

    def test_ambiguous_save_reconciles_once_without_claiming_it_inserted(self):
        sender = self.sender()
        self.signing_key()
        receipt = {'id': ID, 'created_at': CREATED, 'report_sha256': sha(REPORT.encode())}
        for failure in (TimeoutError(PRIVATE), http.client.RemoteDisconnected(PRIVATE),
                        (408, b''), (429, b''), (502, b''), (200, b'{}', 3), (200, b'{}', 9000)):
            with self.subTest(failure=type(failure).__name__):
                boundary, exchanges = self.fake_https([MISSING, failure, (200, receipt)])
                with boundary:
                    code, out, err = self.invoke(sender, '--apply')
                self.assertEqual((code, err), (0, ''))
                self.assertEqual([json.loads(body)['action'] for body in exchanges], ['verify', 'save', 'verify'])
                self.assertEqual(json.loads(out)['id'], ID)
                self.assertNotIn('inserted', json.loads(out))

    def test_unresolved_ambiguous_save_does_not_resend_even_on_recognized_absence(self):
        sender = self.sender()
        self.signing_key()
        for reply in (MISSING, (503, b'{}'), TimeoutError(PRIVATE)):
            with self.subTest(reply=type(reply).__name__):
                boundary, exchanges = self.fake_https([MISSING, TimeoutError(PRIVATE), reply])
                with boundary:
                    code, out, err = self.invoke(sender, '--apply')
                self.assertEqual((code, out), (1, ''))
                self.assertIn('unverified', err)
                self.assertEqual([json.loads(body)['action'] for body in exchanges], ['verify', 'save', 'verify'])

    def test_save_readback_must_match_id_timestamp_and_hash_exactly(self):
        sender = self.sender()
        self.signing_key()
        receipt = {'id': ID, 'created_at': CREATED, 'report_sha256': sha(REPORT.encode())}
        changes = ({'id': 'dddddddd-dddd-dddd-dddd-dddddddddddd'}, {'created_at': CREATED[:-6] + 'Z'},
                   {'report_sha256': '0' * 64})
        for change in changes:
            with self.subTest(field=next(iter(change))):
                boundary, exchanges = self.fake_https([MISSING, (200, dict(receipt, inserted=True)),
                                                       (200, dict(receipt, **change))])
                with boundary:
                    code, out, _ = self.invoke(sender, '--apply')
                self.assertEqual((code, out), (1, ''))
                self.assertEqual([json.loads(body)['action'] for body in exchanges], ['verify', 'save', 'verify'])

    def test_receipts_reject_invalid_values_and_any_extra_or_missing_fields(self):
        sender = self.sender()
        self.signing_key()
        receipt = {'id': ID, 'created_at': CREATED, 'report_sha256': sha(REPORT.encode())}
        for before, item in (([], dict(receipt, inserted=True)), ([], dict(receipt, created_at=PRIVATE)),
                             ([], dict(receipt, created_at='2026-02-30T01:02:03Z')),
                             ([], dict(receipt, id=ID.upper())),
                             ([], json.dumps(receipt).replace('{', '{"id":"bad",', 1).encode()),
                             ([MISSING], receipt), ([MISSING], dict(receipt, inserted=1)),
                             ([MISSING], dict(receipt, inserted=False, report=PRIVATE))):
            with self.subTest(save=bool(before), kind=type(item).__name__):
                boundary, exchanges = self.fake_https([*before, (200, item)])
                with boundary:
                    code, out, _ = self.invoke(sender, '--apply')
                self.assertEqual((code, out), (1, ''))
                self.assertEqual([json.loads(body)['action'] for body in exchanges],
                                 ['verify', 'save'] if before else ['verify'])

    def test_real_handler_receives_exact_signed_bytes_at_quote_heavy_report_limit(self):
        node = shutil.which('node')
        if not node:
            self.skipTest('Node.js with native TypeScript support is needed for the offline handler fixture')
        sender = self.sender()
        self.signing_key()
        der = subprocess.check_output([OPENSSL, 'pkey', '-pubin', '-in', self.public, '-outform', 'DER'],
                                      env={}, timeout=5)
        pub = base64.urlsafe_b64encode(der[-32:]).rstrip(b'=').decode()
        cap = 1024 * 1024
        head, tail = REPORT.split(PRIVATE)
        fill = cap - len((head + tail).encode())
        report = head + r'\"' * (fill // 2) + 'x' * (fill % 2) + tail
        self.assertEqual(len(report.encode()), cap)
        self.write_packet(packet(report))
        dry = self.cli()
        self.assertEqual(dry.returncode, 0, dry.stderr)
        statuses = []
        driver = r'''
import { createInterface } from 'node:readline';
const { createHandler } = await import(process.argv[1]);
let saved;
const handler = createHandler({
  publicKey: process.argv[2], now: () => Math.floor(Date.now() / 1000),
  save: async ({report, report_sha256}) => {
    if (saved) throw new Error('duplicate fixture write');
    saved = {id: process.argv[3], created_at: process.argv[4], report_sha256};
    return {...saved, inserted: true};
  },
  verify: async ({report_sha256}) => saved?.report_sha256 === report_sha256 ? saved : null,
});
for await (const line of createInterface({input: process.stdin})) {
  const {headers, wire} = JSON.parse(line);
  const response = await handler(new Request('https://fixture.invalid', {
    method: 'POST', headers, body: Buffer.from(wire, 'base64'),
  }));
  process.stdout.write(JSON.stringify([response.status, await response.text()]) + '\n');
}
'''
        with subprocess.Popen([node, '--input-type=module', '--eval', driver, HANDLER.resolve().as_uri(), pub, ID, CREATED],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, env={}) as proc:
            stdin, stdout = proc.stdin, proc.stdout
            assert stdin is not None and stdout is not None

            def exchange(body, headers, stdin=stdin, stdout=stdout):
                frame = {'headers': headers, 'wire': base64.b64encode(body).decode()}
                stdin.write((json.dumps(frame) + '\n').encode())
                stdin.flush()
                if not select.select([stdout], [], [], 10)[0]:
                    proc.kill()
                    raise AssertionError('offline handler did not reply')
                status, raw = json.loads(stdout.readline())
                statuses.append(status)
                return status, raw.encode()

            try:
                boundary, exchanges = self.fake_https(handler=exchange)
                with boundary:
                    first = self.invoke(sender, '--apply')
                    repeat = self.invoke(sender, '--apply')
                    # Sign an over-limit report directly so the handler boundary, not
                    # just the Python gate, demonstrates that this input is rejected.
                    too_large = packet(report + '\n')
                    too_large.pop('schema')
                    body = json.dumps({'action': 'save', **too_large}, ensure_ascii=False,
                                      separators=(',', ':')).encode()
                    status, _ = sender._post(self.key.read_bytes(), body)
                    self.assertEqual(status, 413)
            finally:
                stdin.close()
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    raise
            self.assertEqual(proc.returncode, 0)
        self.assertEqual((first[0], first[2], repeat[0], repeat[2]), (0, '', 0, ''))
        self.assertEqual(json.loads(first[1])['report_sha256'], json.loads(dry.stdout)['report_sha256'])
        self.assertTrue(json.loads(first[1])['inserted'])
        self.assertNotIn('inserted', json.loads(repeat[1]))
        self.assertEqual([json.loads(body)['action'] for body in exchanges], ['verify', 'save', 'verify', 'verify', 'save'])
        self.assertEqual(statuses, [404, 200, 200, 200, 413])
        self.assertTrue(2 * cap - 1024 < len(exchanges[1]) <= 2 * cap + 1024)
        self.assertTrue(json.loads(exchanges[1])['report'] == report)
        self.write_packet(packet(report + '\n'))
        refused = self.cli()
        self.assertEqual((refused.returncode, refused.stdout), (1, ''))


if __name__ == '__main__':
    unittest.main()
