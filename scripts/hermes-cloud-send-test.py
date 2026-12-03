"""Offline sender tests: synthetic private reports and HTTPS boundary only."""
import base64
import contextlib
import hashlib
import http.client
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

SCRIPT = Path(__file__).with_name('hermes-cloud-send.py')
SLUG = 'sushi-koruri'
LABEL = '鮨こるり / SUSHI KORURI'
DATE = '2026-11-30'
CHAPTERS = 'summary booking menus words copy sale identity baseline cross tabelog reviewsFull maps x insta platform master actions limits sources changes'.split()
PRIVATE = 'test-only-private-marker'
REPORT_ID = '11111111-1111-4111-8111-111111111111'
OPENSSL = '/usr/bin/openssl'
MISSING = (404, b'{"error":"not_found"}')


def example():
    nav = ''.join(f'<a href="#{s}">{s}</a>' for s in CHAPTERS)
    source = '<ul><li id="s1"><a href="https://sushi-koruri.com/">公式</a></li></ul>'
    blocks = ''.join(f'<section id="{s}">{source if s == "sources" else "<p>東京</p>"}</section>' for s in CHAPTERS)
    return (f'<!doctype html><html><head><title>{LABEL}｜分析</title></head>'
            f'<body><header><h1>{LABEL}</h1> {DATE} JST</header><nav>{nav}</nav>{blocks}'
            f'<p onclick="{PRIVATE}">/home/{PRIVATE}/report <a href="#s1">[1]</a></p></body></html>').encode()


class SenderTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.profile = Path(temp.name) / 'persistent-profile'
        self.profile.mkdir(mode=0o700)
        self.home = self.profile.with_name('hermes-home-link')
        self.home.symlink_to(self.profile, target_is_directory=True)
        self.report = self.profile / 'reports' / 'weekly-gourmet' / SLUG / DATE / 'report.html'
        self.report.parent.mkdir(parents=True)
        self.report.write_bytes(example())

    def sender(self):
        spec = importlib.util.spec_from_file_location('cloud_send', SCRIPT)
        assert spec is not None and spec.loader is not None
        sender = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sender)
        return sender

    def signing_key(self):
        self.key = self.profile / 'ris-weekly-private' / 'cloud-ingest-ed25519.pem'
        self.key.parent.mkdir(mode=0o700)
        self.public = self.profile.with_name('synthetic.pub.pem')
        subprocess.run([OPENSSL, 'genpkey', '-algorithm', 'ED25519', '-out', self.key],
                       env={}, capture_output=True, check=True)
        self.key.chmod(0o600)
        subprocess.run([OPENSSL, 'pkey', '-in', self.key, '-pubout', '-out', self.public],
                       env={}, capture_output=True, check=True)

    def fake_https(self, replies, *, validate_signatures=False):
        requests = []
        hosts = []

        def connection(host, *, context, timeout):
            self.assertEqual(host, 'ycsqfajidusuibqljjwr.supabase.co')
            self.assertTrue(context.check_hostname)
            self.assertGreater(timeout, 0)
            hosts.append(host)

            def request(method, path, *, body, headers):
                self.assertEqual((method, path), ('POST', '/functions/v1/restaurant-hermes-ingest'))
                self.assertEqual(set(headers), {'Content-Type', 'Accept', 'x-ris-timestamp', 'x-ris-signature'})
                self.assertEqual(headers['Content-Type'], 'application/json')
                timestamp, signature = headers['x-ris-timestamp'], headers['x-ris-signature']
                self.assertRegex(signature, '^[a-zA-Z0-9_-]{86}$')
                self.assertRegex(timestamp, '^[1-9][0-9]+$')
                self.assertLessEqual(abs(int(timestamp) - int(time.time())), 10)
                if validate_signatures:
                    sig_file = self.public.with_suffix('.sig')
                    message_file = self.public.with_suffix('.msg')
                    sig_file.write_bytes(base64.urlsafe_b64decode(signature + '=='))
                    message_file.write_bytes(f'ris-hermes-ingest-v1\n{timestamp}\n{hashlib.sha256(body).hexdigest()}'.encode('ascii'))
                    verified = subprocess.run([OPENSSL, 'pkeyutl', '-verify', '-pubin', '-inkey', self.public,
                                               '-rawin', '-in', message_file, '-sigfile', sig_file],
                                              env={}, capture_output=True, check=False)
                    self.assertEqual(verified.returncode, 0)
                request_json = json.loads(body)
                self.assertEqual(set(request_json), {'action', 'store', 'date', 'sha256'}
                                 | ({'html'} if request_json['action'] == 'save' else set()))
                self.assertEqual((request_json['store'], request_json['date']), (SLUG, DATE))
                if 'html' in request_json:
                    self.assertNotIn(PRIVATE, request_json['html'])
                    self.assertEqual(hashlib.sha256(request_json['html'].encode()).hexdigest(), request_json['sha256'])
                requests.append(request_json)

            def getresponse():
                result = next(replies)
                if isinstance(result, Exception):
                    raise result
                status, fields, *declared = result
                if isinstance(fields, dict):
                    fields = json.dumps({'content_sha256': requests[-1]['sha256'], **fields}).encode()
                return SimpleNamespace(status=status, length=declared[0] if declared else len(fields),
                                       read=lambda limit: fields[:limit])

            return SimpleNamespace(request=request, getresponse=getresponse, close=lambda: None)

        return mock.patch.object(http.client, 'HTTPSConnection', side_effect=connection), requests, hosts

    def cli(self, *args, mode='--dry-run'):
        return subprocess.run([sys.executable, '-IB', str(SCRIPT), mode, '--store', SLUG,
                               '--date', DATE, *args], env={'HERMES_HOME': str(self.home)},
                              capture_output=True, text=True, check=False)

    def test_dry_run_resolves_profile_root_and_emits_only_prepared_metadata_without_key(self):
        self.assertTrue(SCRIPT.is_file(), 'sender CLI is not implemented')
        result = self.cli()
        self.assertEqual(result.returncode, 0, result.stderr)
        got = json.loads(result.stdout)
        self.assertEqual(set(got), {'store', 'date', 'sha256', 'bytes', 'status'})
        self.assertEqual((got['store'], got['date'], got['status']), (SLUG, DATE, 'dry-run'))
        self.assertRegex(got['sha256'], '^[a-f0-9]{64}$')
        self.assertNotEqual(got['sha256'], hashlib.sha256(example()).hexdigest())
        self.assertNotIn(PRIVATE, result.stdout + result.stderr)
        self.assertEqual(self.report.read_bytes(), example())

    def test_apply_signs_exact_bytes_and_independently_verifies_save(self):
        sender = self.sender()
        self.signing_key()
        receipt = {'id': REPORT_ID, 'revision': 2}
        boundary, requests, connections = self.fake_https(iter([
            MISSING, (201, dict(receipt, inserted=True)), (200, receipt),
        ]), validate_signatures=True)
        with boundary:
            got = sender.run(self.home.resolve(), SLUG, DATE, apply=True)
        self.assertEqual([r['action'] for r in requests], ['verify', 'save', 'verify'])
        self.assertEqual(len(connections), 3)
        self.assertEqual((got['status'], got['id'], got['revision'], got['inserted']),
                         ('verified', REPORT_ID, 2, True))
        self.assertEqual(got['content_sha256'], requests[1]['sha256'])
        self.assertEqual(got['bytes'], len(requests[1]['html'].encode()))
        self.assertEqual(len({r['sha256'] for r in requests}), 1)

    def test_gateway_404_never_triggers_upload(self):
        sender = self.sender()
        self.signing_key()
        boundary, requests, _ = self.fake_https(iter([(404, b'{"code":"NOT_FOUND"}'), (400, b'{}')]))
        with boundary, self.assertRaises(sender.Refused):
            sender.run(self.home.resolve(), SLUG, DATE, apply=True)
        self.assertEqual([r['action'] for r in requests], ['verify'])

    def test_ambiguous_save_does_one_readback_without_a_second_write(self):
        sender = self.sender()
        self.signing_key()
        receipt = {'id': REPORT_ID, 'revision': 2}
        for failed in (TimeoutError(PRIVATE), http.client.RemoteDisconnected(PRIVATE),
                       (408, b''), (429, b''), (502, b'')):
            with self.subTest(kind=type(failed).__name__):
                boundary, requests, _ = self.fake_https(iter([MISSING, failed, (200, receipt)]))
                with boundary:
                    got = sender.run(self.home.resolve(), SLUG, DATE, apply=True)
                self.assertEqual([r['action'] for r in requests], ['verify', 'save', 'verify'])
                self.assertEqual((got['status'], got['id'], got['revision']), ('verified', REPORT_ID, 2))
                self.assertNotIn('inserted', got)

    def test_unproven_transient_save_stays_unverified(self):
        sender = self.sender()
        self.signing_key()
        for readback in (MISSING, (503, b''), TimeoutError(PRIVATE)):
            with self.subTest(readback=type(readback).__name__):
                boundary, requests, _ = self.fake_https(iter([MISSING, (503, b''), readback]))
                with boundary, self.assertRaises(sender.Refused) as stopped:
                    sender.run(self.home.resolve(), SLUG, DATE, apply=True)
                self.assertNotIn(PRIVATE, str(stopped.exception))
                self.assertEqual([r['action'] for r in requests], ['verify', 'save', 'verify'])

    def test_truncated_success_response_is_not_a_receipt(self):
        sender = self.sender()
        self.signing_key()
        boundary, requests, _ = self.fake_https(iter([(200, {'id': REPORT_ID, 'revision': 2}, 4096)]))
        with boundary, self.assertRaises(sender.Refused):
            sender.run(self.home.resolve(), SLUG, DATE, apply=True)
        self.assertEqual([r['action'] for r in requests], ['verify'])

    def test_present_exact_report_never_saves(self):
        sender = self.sender()
        self.signing_key()
        boundary, requests, _ = self.fake_https(iter([(200, {'id': REPORT_ID, 'revision': 2})]))
        with boundary:
            got = sender.run(self.home.resolve(), SLUG, DATE, apply=True)
        self.assertEqual([r['action'] for r in requests], ['verify'])
        self.assertEqual((got['status'], got['id'], got['revision']), ('verified', REPORT_ID, 2))
        self.assertNotIn('inserted', got)

    def test_redirect_and_definitive_rejection_never_trigger_additional_requests(self):
        sender = self.sender()
        self.signing_key()
        for status in (301, 307, 308, 403, 422):
            for prior in ([], [MISSING]):
                with self.subTest(status=status, save=bool(prior)):
                    boundary, requests, hosts = self.fake_https(iter(prior + [(status, PRIVATE.encode())]))
                    with boundary, self.assertRaises(sender.Refused):
                        sender.run(self.home.resolve(), SLUG, DATE, apply=True)
                    self.assertEqual([r['action'] for r in requests], ['verify', 'save'] if prior else ['verify'])
                    self.assertEqual(len(hosts), 1 + len(prior))

    def test_verified_status_requires_matching_id_revision_and_hash(self):
        sender = self.sender()
        self.signing_key()
        receipt = {'id': REPORT_ID, 'revision': 2}
        for changed in (dict(receipt, id='22222222-2222-4222-8222-222222222222'),
                        dict(receipt, revision=3), dict(receipt, content_sha256='0' * 64)):
            with self.subTest(changed=changed):
                boundary, requests, _ = self.fake_https(iter([MISSING, (200, receipt), (200, changed)]))
                with boundary, self.assertRaises(sender.Refused):
                    sender.run(self.home.resolve(), SLUG, DATE, apply=True)
                self.assertEqual([r['action'] for r in requests], ['verify', 'save', 'verify'])

    def test_rejects_untrusted_response_fields_without_printing_values(self):
        sender = self.sender()
        self.signing_key()
        receipt = {'id': REPORT_ID, 'revision': 2}
        sha256 = sender.run(self.home.resolve(), SLUG, DATE)['sha256']
        duplicate = ('{"id":"bad","id":"' + REPORT_ID + '","revision":2,"content_sha256":"' + sha256 + '"}').encode()
        for malformed in (dict(receipt, revision=True), dict(receipt, inserted=True), dict(receipt, html=PRIVATE),
                          duplicate, (PRIVATE * 1000).encode()):
            with self.subTest(kind=type(malformed).__name__):
                boundary, requests, _ = self.fake_https(iter([(200, malformed)]))
                out, err = io.StringIO(), io.StringIO()
                with boundary, mock.patch.dict(os.environ, HERMES_HOME=str(self.home)), \
                        contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    rc = sender.main(['--store', SLUG, '--date', DATE, '--apply'])
                self.assertEqual(rc, 1)
                self.assertEqual(out.getvalue(), '')
                self.assertNotIn(PRIVATE, err.getvalue())
                self.assertNotIn(str(self.profile), err.getvalue())
                self.assertEqual([r['action'] for r in requests], ['verify'])

    def test_cli_rejects_destination_options_repeated_targets_and_invalid_dates(self):
        for args in (('--url', PRIVATE), ('--owner', PRIVATE), ('--store', SLUG), ('--date', DATE), ('--apply',)):
            with self.subTest(args=args):
                got = self.cli(*args)
                self.assertEqual(got.returncode, 2)
                self.assertNotIn(PRIVATE, got.stderr)
                self.assertEqual(got.stdout, '')
        sender = self.sender()
        for date in ('0000-01-01', '2026-02-29', '20261130', '2026-11-30/../private'):
            with self.subTest(date=date), self.assertRaises(sender.Refused):
                sender.run(self.home.resolve(), SLUG, date)

    def test_cloud_day_range_rejected_before_reading_report(self):
        sender = self.sender()
        with mock.patch.object(sender, '_secure_read') as reader:
            for date in ('1999-12-31', '2099-12-31'):
                with self.subTest(date=date), self.assertRaisesRegex(sender.Refused, 'canonical report'):
                    sender.run(self.profile, SLUG, date)
            reader.assert_not_called()

    def test_bad_report_paths_or_markup_fail_before_key_or_network(self):
        sender = self.sender()

        def rejected():
            with mock.patch.object(http.client, 'HTTPSConnection') as network, \
                    mock.patch.object(subprocess, 'run') as child, self.assertRaisesRegex(sender.Refused, 'canonical report'):
                sender.run(self.home.resolve(), SLUG, DATE, apply=True)
            network.assert_not_called()
            child.assert_not_called()

        self.report.write_bytes(example().replace(b'</body>', b'<script/>\n</body>'))
        rejected()
        self.report.write_bytes(example())
        self.report.chmod(0o666)
        rejected()
        target = self.profile.with_name('other.html')
        self.report.rename(target)
        target.chmod(0o600)
        self.report.symlink_to(target)
        rejected()
        self.report.unlink()
        os.link(target, self.report)
        rejected()
        self.report.unlink()
        target.rename(self.report)
        real_date = self.report.parent.with_name('real-date')
        self.report.parent.rename(real_date)
        self.report.parent.symlink_to(real_date, target_is_directory=True)
        rejected()

    def test_apply_refuses_missing_insecure_or_non_ed25519_key_before_network(self):
        sender = self.sender()

        def rejected():
            with mock.patch.object(http.client, 'HTTPSConnection') as network, self.assertRaises(sender.Refused):
                sender.run(self.home.resolve(), SLUG, DATE, apply=True)
            network.assert_not_called()

        rejected()
        self.signing_key()
        self.key.chmod(0o644)
        rejected()
        self.key.chmod(0o600)
        self.key.parent.chmod(0o755)
        rejected()
        self.key.parent.chmod(0o700)
        other = self.profile.with_name('unapproved.pem')
        self.key.rename(other)
        self.key.symlink_to(other)
        rejected()
        self.key.unlink()
        subprocess.run([OPENSSL, 'genpkey', '-algorithm', 'X25519', '-out', self.key],
                       env={}, capture_output=True, check=True)
        self.key.chmod(0o600)
        rejected()

    def test_four_mib_prepared_html_fits_wire_even_when_json_escapes_quotes(self):
        sender = self.sender()
        self.signing_key()
        cap = 4 * 1024 * 1024
        template = example().replace(b'<p onclick=', b'<p>%%</p><p onclick=')
        self.report.write_bytes(template)
        calibrated = sender.run(self.home.resolve(), SLUG, DATE)
        self.report.write_bytes(template.replace(b'%%', b'"' * (cap - calibrated['bytes'] + 2)))
        receipt = {'id': REPORT_ID, 'revision': 1}
        boundary, requests, _ = self.fake_https(iter([MISSING, (200, receipt), (200, receipt)]))
        with boundary:
            got = sender.run(self.home.resolve(), SLUG, DATE, apply=True)
        self.assertEqual(got['bytes'], cap)
        self.assertGreater(len(json.dumps(requests[1], ensure_ascii=False).encode()), 6 * 1024 * 1024)
        self.report.write_bytes(self.report.read_bytes().replace(b'<p>"', b'<p>""', 1))
        with self.assertRaisesRegex(sender.Refused, 'canonical report'):
            sender.run(self.home.resolve(), SLUG, DATE)


if __name__ == '__main__':
    unittest.main()
