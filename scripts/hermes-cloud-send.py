"""Send one finished private weekly report from the hosted Hermes profile."""
import argparse
import base64
import contextlib
from datetime import datetime, timedelta, timezone
import hashlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import ssl
import stat
import subprocess
import sys
import time


HOST = 'ycsqfajidusuibqljjwr.supabase.co'
ENDPOINT = '/functions/v1/restaurant-hermes-ingest'
OPENSSL = '/usr/bin/openssl'
MAX_RESPONSE = 8192
ED25519_SPKI_PREFIX = bytes.fromhex('302a300506032b6570032100')
TRANSPORT_ERRORS = (OSError, http.client.HTTPException)


def _load_importer():
    spec = importlib.util.spec_from_file_location(
        'ris_weekly_import', Path(__file__).resolve().with_name('hermes-weekly-import.py'))
    assert spec is not None and spec.loader is not None
    importer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(importer)
    return importer


weekly = _load_importer()


class Refused(Exception):
    """Only fixed, log-safe diagnostics should be used here."""


def _profile_home():
    value = Path(os.environ['HERMES_HOME'])
    if not value.is_absolute():
        raise Refused('invalid Hermes profile configuration')
    # Only the configured profile root may be linked into persistent storage.
    return value.resolve(strict=True)


def _secure_read(home, parts, cap, *, private=False):
    uid = os.geteuid()
    directory = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
    with contextlib.ExitStack() as stack:
        def open_at(name, flags, parent=None):
            fd = os.open(name, flags, dir_fd=parent)
            stack.callback(os.close, fd)
            return fd

        fd = open_at(home, directory)
        for i, part in enumerate(parts):
            info = os.fstat(fd)
            final = i == len(parts) - 1
            if (info.st_uid != uid or info.st_mode & 0o022
                    or ((i == 0 or (private and final)) and stat.S_IMODE(info.st_mode) != 0o700)):
                raise Refused('unsafe profile or input directory')
            weekly.no_grant_acl(fd)
            fd = open_at(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK if final else directory, fd)
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != uid
                or before.st_nlink != 1 or before.st_mode & 0o022
                or (private and stat.S_IMODE(before.st_mode) != 0o600)
                or not 0 < before.st_size <= cap):
            raise Refused('unsafe input file or size')
        weekly.no_grant_acl(fd)
        with os.fdopen(fd, 'rb', closefd=False) as source:
            data = source.read(cap + 1)
        after = os.fstat(fd)
        if before.st_size != len(data) or before.st_ctime_ns != after.st_ctime_ns:
            raise Refused('input changed during read')
        return data


def _prepare(home, store, date):
    try:
        weekly.validate_target(store, date)
        today_jst = datetime.now(timezone(timedelta(hours=9))).date().isoformat()
        if not '2000-01-01' <= date <= today_jst:
            raise Refused('date outside cloud intake bounds')
        raw = _secure_read(home, ('reports', 'weekly-gourmet', store, date, 'report.html'), weekly.MAX_HTML)
        return weekly.prepare(store, date, raw)
    except (weekly.Refused, Refused, ValueError, OSError, AssertionError):
        raise Refused('canonical report unavailable, unsafe or invalid') from None


def _openssl(args, pem, *, pass_fds=()):
    try:
        process = subprocess.run([OPENSSL, *args], input=pem, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, env={}, cwd='/',
                                 pass_fds=pass_fds, timeout=10, check=False)
    except (OSError, subprocess.SubprocessError):
        raise Refused('Ed25519 signing unavailable') from None
    if process.returncode != 0:
        raise Refused('Ed25519 signing unavailable')
    return process.stdout


def _load_key(home):
    try:
        pem = _secure_read(home, ('ris-weekly-private', 'cloud-ingest-ed25519.pem'), 4096, private=True)
    except (weekly.Refused, Refused, OSError):
        raise Refused('dedicated signing key unavailable or unsafe') from None
    public = _openssl(['pkey', '-inform', 'PEM', '-passin', 'pass:', '-pubout', '-outform', 'DER'], pem)
    if len(public) != len(ED25519_SPKI_PREFIX) + 32 or not public.startswith(ED25519_SPKI_PREFIX):
        raise Refused('dedicated signing key is not Ed25519')
    return pem


def _signature(pem, timestamp, body):
    message = f'ris-hermes-ingest-v1\n{timestamp}\n{hashlib.sha256(body).hexdigest()}'.encode('ascii')
    # Raw Ed25519 requires seekable input in OpenSSL. The message stays in
    # an anonymous Linux memory file and the PEM goes through stdin only.
    with os.fdopen(os.memfd_create('ris-ingest-message', os.MFD_CLOEXEC), 'w+b') as source:
        source.write(message)
        source.seek(0)
        fd = source.fileno()
        result = _openssl(['pkeyutl', '-sign', '-rawin', '-inkey', '/dev/stdin',
                           '-keyform', 'PEM', '-passin', 'pass:', '-in', f'/proc/self/fd/{fd}'],
                          pem, pass_fds=(fd,))
    if len(result) != 64:
        raise Refused('invalid Ed25519 signature size')
    return base64.urlsafe_b64encode(result).rstrip(b'=').decode('ascii')


def _post(pem, payload):
    body = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    if len(body) > 2 * weekly.MAX_HTML + 1024:
        raise Refused('request exceeds upload size limit')
    timestamp = str(int(time.time()))
    headers = {'Content-Type': 'application/json', 'Accept': 'application/json',
               'x-ris-timestamp': timestamp, 'x-ris-signature': _signature(pem, timestamp, body)}
    # Direct TLS: no proxy environment, redirect handler, netrc, or TLS key log.
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_verify_locations(cafile='/etc/ssl/certs/ca-certificates.crt')
    conn = http.client.HTTPSConnection(HOST, context=ctx, timeout=30)
    try:
        conn.request('POST', ENDPOINT, body=body, headers=headers)
        response = conn.getresponse()
        if response.status not in (200, 201, 404):
            return response.status, b''
        declared = response.length
        if declared is not None and declared > MAX_RESPONSE:
            raise Refused('oversized ingest response')
        raw = response.read(MAX_RESPONSE + 1)
        if len(raw) > MAX_RESPONSE:
            raise Refused('oversized ingest response')
        if declared is not None and len(raw) != declared:
            raise http.client.IncompleteRead(b'')
        return response.status, raw
    finally:
        conn.close()


def _receipt(raw, sha256, *, save=False):
    required = {'id', 'revision', 'content_sha256'}
    try:
        item = json.loads(raw.decode('utf-8'), object_pairs_hook=weekly.unique_dict)
        if (type(item) is dict and required <= item.keys() <= required | ({'inserted'} if save else set())
                and weekly.canonical_uuid(item['id']) and type(item['revision']) is int and item['revision'] > 0
                and item['content_sha256'] == sha256
                and ('inserted' not in item or type(item['inserted']) is bool)):
            return item
    except (ValueError, weekly.Refused, RecursionError):
        pass
    raise Refused('invalid ingest receipt')


def _missing(raw):
    try:
        return json.loads(raw.decode('utf-8'), object_pairs_hook=weekly.unique_dict) == {'error': 'not_found'}
    except (ValueError, weekly.Refused, RecursionError):
        return False


def _readback(pem, verify):
    try:
        status, raw = _post(pem, verify)
        if status == 200:
            return _receipt(raw, verify['sha256'])
    except (*TRANSPORT_ERRORS, Refused):
        pass
    raise Refused('ingest save unverified; reconcile before another attempt')


def _deliver(pem, item):
    target = {'store': item['slug'], 'date': item['date'], 'sha256': item['sha256']}
    verify = dict(target, action='verify')
    try:
        status, raw = _post(pem, verify)
    except TRANSPORT_ERRORS:
        raise Refused('ingest preverification unavailable; nothing sent for saving') from None
    if status == 200:
        return _receipt(raw, item['sha256'])
    # A gateway or missing function can also return 404. Only the ingestion
    # endpoint's own not_found response authorizes sending the prepared body.
    if status != 404 or not _missing(raw):
        raise Refused('ingest preverification failed; nothing sent for saving')
    try:
        status, raw = _post(pem, dict(target, action='save', html=item['html']))
    except TRANSPORT_ERRORS:
        status, raw = 503, b''
    if status in (408, 429) or 500 <= status <= 599:
        # The write may have completed. No retry: issue one metadata-only
        # readback and don't claim this invocation inserted the report.
        return _readback(pem, verify)
    if status not in (200, 201):
        raise Refused('ingest save unverified; reconcile before another attempt')
    saved = _receipt(raw, item['sha256'], save=True)
    if _readback(pem, verify) != {k: v for k, v in saved.items() if k != 'inserted'}:
        raise Refused('ingest readback did not match save receipt')
    return saved


def run(home, store, date, apply=False):
    item = _prepare(home, store, date)
    metadata = {'store': store, 'date': date, 'sha256': item['sha256'],
                'bytes': len(item['html'].encode('utf-8'))}
    if not apply:
        return dict(metadata, status='dry-run')
    return dict(metadata, status='verified', **_deliver(_load_key(home), item))


def main(argv=None):
    class Parser(argparse.ArgumentParser):
        def error(self, message):
            self.exit(2, 'Invalid command. See --help.\n')

    parser = Parser(description='Validate or privately save one finished hosted weekly report.',
                    allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--dry-run', action='store_true', help='no key access or network')
    mode.add_argument('--apply', action='store_true', help='save and verify against the fixed private target')
    parser.add_argument('--store', action='append', choices=sorted(weekly.STORES), required=True)
    parser.add_argument('--date', action='append', metavar='YYYY-MM-DD', required=True)
    args = parser.parse_args(argv)
    if len(args.store) != 1 or len(args.date) != 1:
        parser.error('choose one store and date')
    try:
        result = run(_profile_home(), args.store[0], args.date[0], args.apply)
        print(json.dumps(result, separators=(',', ':')), flush=True)
    except Refused as exc:
        print(f'Cloud send stopped: {exc}.', file=sys.stderr)
        return 1
    except Exception:
        # Never echo remote bodies, local paths, commands or key material.
        print('Cloud send stopped: no completion receipt.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
