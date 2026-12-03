"""Validate or register an already prepared private merged report (hosted Linux)."""
import argparse
import base64
import contextlib
from datetime import datetime
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import ssl
import stat
import subprocess
import sys
import time


MAX_REPORT = 1024 * 1024
MAX_WIRE = 2 * MAX_REPORT + 1024
# A hand-prepared packet may use six-byte JSON escapes rather than compact wire
# encoding. Bound local parsing independently of the actual outgoing byte cap.
MAX_PACKET = 6 * MAX_REPORT + 1024
MAX_RESPONSE = 8192
HOST = 'ycsqfajidusuibqljjwr.supabase.co'
ENDPOINT = '/functions/v1/restaurant-hermes-merge-save'
OPENSSL = '/usr/bin/openssl'
ED25519_SPKI_PREFIX = bytes.fromhex('302a300506032b6570032100')
META = ('prior_id', 'hermes_id', 'prior_sha256', 'hermes_sha256', 'report_sha256')
UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
SHA = re.compile(r'[0-9a-f]{64}')
CREATED_AT = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}'
                        r'(?:\.[0-9]{1,9})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])')
LINEAGE = 'owner-merge-lineage-v1'
DIRECTORY = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
TRANSPORT_ERRORS = (OSError, http.client.HTTPException)
UNVERIFIED = 'merge save unverified; use --verify before another attempt'


class Refused(Exception):
    """Diagnostics must be fixed strings, never local or remote data."""


def _private_read(path, cap, *, private_parents=0):
    # Walk with anchored directory descriptors rather than checking a resolved
    # path first: neither the file nor any parent may be followed through a link.
    path = Path(path).absolute()
    if '..' in path.parts or not path.name:
        raise Refused('unsafe input path')
    with contextlib.ExitStack() as stack:
        def open_at(name, flags, parent=None):
            fd = os.open(name, flags, dir_fd=parent)
            stack.callback(os.close, fd)
            return fd

        parent = open_at(path.anchor, DIRECTORY)
        dirs = path.parts[1:-1]
        for index, part in enumerate(dirs):
            parent = open_at(part, DIRECTORY, parent)
            if index >= len(dirs) - private_parents:
                info = os.fstat(parent)
                if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
                    raise Refused('unsafe signing key directory')
        fd = open_at(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY, parent)
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != os.geteuid()
                or before.st_nlink != 1 or stat.S_IMODE(before.st_mode) != 0o600
                or not 0 < before.st_size <= cap):
            raise Refused('unsafe input file or size')
        with os.fdopen(fd, 'rb', closefd=False) as source:
            raw = source.read(cap + 1)
        after = os.fstat(fd)
        if before.st_size != len(raw) or before.st_ctime_ns != after.st_ctime_ns:
            raise Refused('input changed during read')
        return raw


def _reject_constant(_):
    raise ValueError('invalid JSON constant')


def _unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('duplicate JSON key')
    return result


def _json(raw):
    return json.loads(raw.decode('utf-8'), object_pairs_hook=_unique, parse_constant=_reject_constant)


def _matches(pattern, value):
    return type(value) is str and pattern.fullmatch(value) is not None


def _wire(packet, action):
    payload = {'action': action, **{key: packet[key] for key in META}}
    if action == 'save':
        payload['report'] = packet['report']
    raw = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    if len(raw) > MAX_WIRE:
        raise Refused('request exceeds merge upload size limit')
    return raw


def _prepare(path):
    try:
        packet = _json(_private_read(path, MAX_PACKET))
        if (type(packet) is not dict or packet.keys() != {*META, 'schema', 'report'}
                or type(packet['schema']) is not int or packet['schema'] != 1
                or not all(_matches(UUID, packet[key]) for key in META[:2])
                or packet['prior_id'] == packet['hermes_id']
                or not all(_matches(SHA, packet[key]) for key in META[2:])
                or type(packet['report']) is not str):
            raise ValueError('invalid packet fields')
        raw = packet['report'].encode('utf-8')
        if not 0 < len(raw) <= MAX_REPORT or hashlib.sha256(raw).hexdigest() != packet['report_sha256']:
            raise ValueError('invalid report size or hash')
        report = _json(raw)
        # The renderer can treat a top-level 'report' as a wrapper, not authored content.
        if type(report) is not dict or 'report' in report or type(report.get('merge')) is not dict:
            raise ValueError('invalid merge report')
        for key in ('keyFindings', 'actionPlan', 'detailSections'):
            field = report.get(key)
            if type(field) is not list or not all(type(item) is dict for item in field):
                raise ValueError('invalid merge report sections')
        if report['merge'].get('sourceReportIds') != [packet['prior_id'], packet['hermes_id']]:
            raise ValueError('invalid source order')
        if sum(section.get('id') == LINEAGE for section in report['detailSections']) != 1:
            raise ValueError('invalid owner lineage')
        _wire(packet, 'save')  # Validate the actual upload size even in dry-run.
        return packet, len(raw)
    except (OSError, ValueError, RecursionError, Refused):
        raise Refused('private merge packet unavailable, unsafe or invalid') from None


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


def _load_key():
    try:
        home = Path(os.environ['HERMES_HOME'])
        if not home.is_absolute() or not home.name:
            raise Refused('invalid Hermes profile')
        pem = _private_read(home / 'ris-weekly-private' / 'cloud-merge-ed25519.pem', 4096,
                            private_parents=2)
    except (KeyError, OSError, ValueError, Refused):
        raise Refused('dedicated merge signing key unavailable or unsafe') from None
    public = _openssl(['pkey', '-inform', 'PEM', '-passin', 'pass:', '-pubout', '-outform', 'DER'], pem)
    if len(public) != len(ED25519_SPKI_PREFIX) + 32 or not public.startswith(ED25519_SPKI_PREFIX):
        raise Refused('dedicated merge signing key is not Ed25519')
    return pem


def _signature(pem, timestamp, body):
    message = f'ris-hermes-merge-save-v1\n{timestamp}\n{hashlib.sha256(body).hexdigest()}'.encode('ascii')
    # OpenSSL raw Ed25519 needs a seekable message. Use Linux anonymous memory
    # and hand the securely read key to OpenSSL through stdin, never argv/env.
    with os.fdopen(os.memfd_create('ris-merge-message', os.MFD_CLOEXEC), 'w+b') as source:
        source.write(message)
        source.seek(0)
        fd = source.fileno()
        sig = _openssl(['pkeyutl', '-sign', '-rawin', '-inkey', '/dev/stdin', '-keyform', 'PEM',
                        '-passin', 'pass:', '-in', f'/proc/self/fd/{fd}'], pem, pass_fds=(fd,))
    if len(sig) != 64:
        raise Refused('invalid Ed25519 signature size')
    return base64.urlsafe_b64encode(sig).rstrip(b'=').decode('ascii')


def _post(pem, body):
    timestamp = str(int(time.time()))
    headers = {'Content-Type': 'application/json', 'Accept': 'application/json',
               'x-ris-timestamp': timestamp, 'x-ris-signature': _signature(pem, timestamp, body)}
    # Direct TLS with hostname verification; no proxy, redirect, or key-log env.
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
        if declared is not None and not 0 <= declared <= MAX_RESPONSE:
            raise http.client.HTTPException('invalid response length')
        raw = response.read(MAX_RESPONSE + 1)
        if len(raw) > MAX_RESPONSE or (declared is not None and len(raw) != declared):
            raise http.client.HTTPException('invalid response length')
        return response.status, raw
    finally:
        conn.close()


def _receipt(raw, report_sha256, *, save=False):
    keys = {'id', 'created_at', 'report_sha256'} | ({'inserted'} if save else set())
    try:
        item = _json(raw)
        if (type(item) is dict and item.keys() == keys and _matches(UUID, item['id'])
                and _matches(CREATED_AT, item['created_at']) and item['report_sha256'] == report_sha256
                and (not save or type(item['inserted']) is bool)):
            datetime.fromisoformat(item['created_at'])  # Validate calendar and time without normalizing the receipt.
            return item
    except (ValueError, RecursionError):
        pass
    raise Refused('invalid merge receipt')


def _missing(raw):
    try:
        return _json(raw) == {'error': 'not_found'}
    except (ValueError, RecursionError):
        return False


def _readback(pem, verify, expected_hash):
    try:
        status, raw = _post(pem, verify)
        if status == 200:
            return _receipt(raw, expected_hash)
    except (*TRANSPORT_ERRORS, Refused):
        pass
    raise Refused(UNVERIFIED)


def _deliver(pem, packet, *, apply):
    verify = _wire(packet, 'verify')
    expected_hash = packet['report_sha256']
    try:
        status, raw = _post(pem, verify)
    except TRANSPORT_ERRORS:
        raise Refused('merge preverification unavailable; nothing sent for saving') from None
    if status == 200:
        return _receipt(raw, expected_hash)
    if status != 404 or not _missing(raw):
        raise Refused('merge preverification failed; nothing sent for saving')
    if not apply:
        raise Refused('prepared merge not found; nothing sent for saving')
    try:
        status, raw = _post(pem, _wire(packet, 'save'))
    except TRANSPORT_ERRORS:
        return _readback(pem, verify, expected_hash)
    if status in (408, 429) or 500 <= status <= 599:
        # A write may already be committed. Only read back; never resend in
        # this invocation or attribute insertion to it without a save receipt.
        return _readback(pem, verify, expected_hash)
    if status not in (200, 201):
        raise Refused(UNVERIFIED)
    try:
        saved = _receipt(raw, expected_hash, save=True)
    except Refused:
        raise Refused(UNVERIFIED) from None
    if _readback(pem, verify, expected_hash) != {k: v for k, v in saved.items() if k != 'inserted'}:
        raise Refused('merge readback did not match save receipt; use --verify')
    return saved


def run(path, *, mode='dry-run'):
    packet, size = _prepare(path)
    metadata = {key: packet[key] for key in META}
    if mode == 'dry-run':
        return dict(metadata, bytes=size, status='dry-run')
    return {**metadata, **_deliver(_load_key(), packet, apply=(mode == 'apply')),
            'bytes': size, 'status': 'verified'}


def main(argv=None):
    class Parser(argparse.ArgumentParser):
        def error(self, message):
            self.exit(2, 'Invalid command. See --help.\n')

    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--packet', action='append', required=True, metavar='PRIVATE_PATH',
                        help='owned mode-0600 packet, preferably in the Hermes profile')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', dest='mode', action='store_const', const='dry-run', default='dry-run',
                      help='default; no key or network access')
    mode.add_argument('--apply', dest='mode', action='store_const', const='apply',
                      help='preverify, save if absent, and read back on the fixed target')
    mode.add_argument('--verify', dest='mode', action='store_const', const='verify',
                      help='readback only; never send the report for saving')
    args = parser.parse_args(argv)
    if len(args.packet) != 1:
        parser.error('choose one packet')
    try:
        print(json.dumps(run(args.packet[0], mode=args.mode), separators=(',', ':')), flush=True)
    except Refused as exc:
        print(f'Merge send stopped: {exc}.', file=sys.stderr)
        return 1
    except Exception:
        # Do not echo untrusted packet data, command lines, paths or responses.
        print('Merge send stopped: no completion receipt.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
