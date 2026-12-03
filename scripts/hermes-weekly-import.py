"""Private, fixed-target weekly report importer. Run with /usr/bin/python3 -ISB."""
import base64
import argparse
import contextlib
import ctypes
import datetime
import hashlib
import html
import http.client
import json
import os
import pwd
import stat
import struct
import ssl
import subprocess
import sys
import uuid
import zlib
from html.parser import HTMLParser
import re
from urllib.parse import parse_qsl, unquote, urlsplit

STORES = {
    'marugo-shinjuku': ('MARUGO 新宿三丁目 1号店', 'bar-maru5.com'),
    'marugo-yotsuya': ('マルゴ四谷 / MARUGO YOTSUYA', 'marugo-s.com'),
    'bistro-cavacava': ('BISTRO CAVA CAVA（ビストロ サヴァサヴァ）', 'bistro-cavacava.com'),
    'sushi-koruri': ('鮨こるり / SUSHI KORURI', 'sushi-koruri.com'),
    'marugo-s': ('マルゴエス / MARUGO S', 'marugo-s.com'),
}
LEGACY_DEFAULT_STORES = ('marugo-shinjuku', 'marugo-yotsuya', 'bistro-cavacava', 'sushi-koruri')
OFFICIAL_PATHS = {'marugo-yotsuya': '/yotsuya', 'marugo-s': '/s'}
CHAPTERS = 'summary booking menus words copy sale identity baseline cross tabelog reviewsFull maps x insta platform master actions limits sources changes'.split()
MAX_HTML = 4 * 1024 * 1024
PROFILE = ('.hermes', 'profiles', 'u30b0-u30eb-u30e1-u30b5-u30a4-u30c8-u30c1-u30a7-u30c3-u30ab')


class Refused(Exception):
    """Messages in this class are intentionally safe for unattended logs."""


def check(ok, reason):
    if not ok:
        raise Refused(reason)


def validate_target(slug, day):
    check(slug in STORES, 'unknown store')
    try:
        valid = datetime.date.fromisoformat(day).isoformat() == day
    except ValueError:
        valid = False
    check(valid, 'invalid report date')


def no_grant_acl(fd):
    # POSIX modes alone don't exclude explicit macOS ACL grants. A normal
    # home directory may have a deny-delete ACE; do not confuse it with allow.
    if sys.platform != 'darwin':
        return
    lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
    ptr = ctypes.c_void_p
    lib.acl_get_fd_np.restype = ptr
    acl = lib.acl_get_fd_np(fd, 0x100)  # ACL_TYPE_EXTENDED (Darwin sys/acl.h)
    if not acl:
        import errno
        check(ctypes.get_errno() == errno.ENOENT, 'unable to inspect file ACL')
        return
    try:
        entry, tag = ptr(), ctypes.c_int()
        first = 0  # ACL_FIRST_ENTRY / ACL_NEXT_ENTRY
        while lib.acl_get_entry(ptr(acl), first, ctypes.byref(entry)) == 0:
            check(lib.acl_get_tag_type(entry, ctypes.byref(tag)) == 0 and tag.value == 2, 'unexpected file ACL grant')
            first = -1
    finally:
        lib.acl_free(ptr(acl))


def secure_read(home, parts, cap, private):
    uid = os.getuid()
    directory = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
    with contextlib.ExitStack() as stack:
        def opened(name, flags, parent=None):
            fd = os.open(name, flags, dir_fd=parent)
            stack.callback(os.close, fd)
            return fd
        fd = opened(home, directory)
        for index in range(len(parts)):
            s = os.fstat(fd)
            check(s.st_uid == uid and not s.st_mode & 0o022, 'unsafe directory ownership/mode')
            if index == len(PROFILE) or (private and index == len(parts)-1):
                check(stat.S_IMODE(s.st_mode) == 0o700, 'private directory must be 0700')
            no_grant_acl(fd)
            final = index == len(parts)-1
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK if final else directory
            fd = opened(parts[index], flags, fd)
        before = os.fstat(fd)
        check(stat.S_ISREG(before.st_mode) and before.st_uid == uid and before.st_nlink == 1 and not before.st_mode & 0o022, 'unsafe input file')
        check(not private or stat.S_IMODE(before.st_mode) == 0o600, 'private config must be 0600')
        no_grant_acl(fd)
        check(0 < before.st_size <= cap, 'input file size')
        with os.fdopen(fd, 'rb', closefd=False) as reader:
            data = reader.read(cap + 1)
        after = os.fstat(fd)
        check(before.st_size == len(data) == after.st_size and before.st_ctime_ns == after.st_ctime_ns, 'input changed during read')
        return data


def read_target(home, slug, day):
    validate_target(slug, day)
    return secure_read(home, PROFILE + ('reports', 'weekly-gourmet', slug, day, 'report.html'), MAX_HTML, False)


def unique_dict(pairs):
    obj = dict(pairs)
    check(len(obj) == len(pairs), 'ambiguous JSON')
    return obj


def canonical_uuid(value):
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value
    except ValueError:
        return False


def read_owner(home) -> dict[str,str]:
    data = secure_read(home, PROFILE + ('ris-weekly-private','owner.json'), 2048, True)
    obj = json.loads(data, object_pairs_hook=unique_dict)
    check(type(obj) is dict and set(obj) == {'owner_email','expected_owner_id'}, 'invalid config keys')
    email = obj['owner_email']
    check(isinstance(email, str) and len(email) <= 254 and re.fullmatch(r"[A-Za-z0-9_.'+%-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}",email), 'invalid owner email')
    check(canonical_uuid(obj['expected_owner_id']), 'invalid expected owner id')
    return obj


HOSTS = set('bar-maru5.com marugo-s.com sushi-koruri.com bistro-cavacava.com tabelog.com selection.tabelog.com retty.me restaurant.ikyu.com r.gnavi.co.jp www.hotpepper.jp x.com www.instagram.com instagram.com yoyaku.toreta.in reserve.toretaasia.com www.google.com maps.google.com www.google.co.jp map.yahoo.co.jp atpress.ne.jp www.atpress.ne.jp g757426.gorp.jp g757428.gorp.jp www.tokyo-dome.co.jp tokyo-dome.co.jp 05-marugo-group.com maps.app.goo.gl tblg.k-img.com imgfp.hotp.jp'.split()) | {'www.' + v[1] for v in STORES.values()}
ID = re.compile(r'[A-Za-z][A-Za-z0-9_-]{0,59}')
PUBLIC_FILTERS = {'mode': {'owner', 'user'}, 'rvw_part': {'all'}, 'lang': {'ja'}, 'hl': {'ja'}, 'sby': {'D'}, 'srt': {'create', 'visit'}, 'meal_period': {'dinner', 'lunch'}}
PATH_OR_URL = re.compile(r'(?:[a-z][a-z0-9+.-]{1,15}://|(?:file|data|javascript):|/(?:Users|home|Volumes|private|tmp|var|etc|opt|mnt|root|Library)/|\b(?:reports/weekly-gourmet|\.hermes|archive)/|(?:~|\.\.)/|[a-z]:[\\/]|\\\\)[^\s<>「」（）]*', re.I)
SECRET = re.compile(r'(?:\b(?:sbp_|sb_secret_|sk-(?:proj-)?|gh[pousr]_|github_pat_|AIza)[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.|-----BEGIN .*?PRIVATE KEY|\b(?:bearer\s+\S+|(?:secret|signature|token|password|apikey|api_key|access_key)\s*[=:]\s*\S+))', re.I)


def public_href(value):
    # No relative links, userinfo, custom ports, signed CDN links or open-ended
    # query parameters. Never follow links, including for validation.
    if len(value) > 2000 or not value.startswith('https://') or any(c.isspace() for c in value):
        return None
    if re.search(r'%(?![0-9a-fA-F]{2})', value):
        return None
    try:
        decoded = unquote(value, errors='strict')
        if any(ord(c) < 32 or c in '\\<>"' for c in decoded) or SECRET.search(decoded):
            return None
        u = urlsplit(value)
        path = unquote(u.path, errors='strict')
        if path.startswith('//') or PATH_OR_URL.search(path):
            return None
        if u.netloc not in HOSTS or u.fragment or re.search(r'(?:login|oauth|token|signature|private|password|invite|/auth/|/share/|/redirect|\.\.|://|%[0-9a-f]{2})', unquote(u.path), re.I):
            return None
        pairs = parse_qsl(u.query, strict_parsing=True, keep_blank_values=True, max_num_fields=12) if u.query else []
        for k, v in pairs:
            numeric = k in ('PG', 'lc', 'smp', 'use_type', 'type', 'cid', 'id') and re.fullmatch('[0-9]{1,21}', v)
            if not numeric and v not in PUBLIC_FILTERS.get(k, set()):
                return None
        return value
    except ValueError:
        return None


def safe_text(value):
    return SECRET.sub('［非表示］', PATH_OR_URL.sub('［リンク省略］', value))


def image_bounds(w, h):
    check(0 < w <= 4096 and 0 < h <= 4096 and w*h <= 4_000_000, 'photo dimensions')


def private_png(b):
    check(b.startswith(b'\x89PNG\r\n\x1a\n'), 'invalid PNG')
    pos, out, seen = 8, bytearray(b[:8]), set()
    while pos+12 <= len(b):
        n, tag = struct.unpack_from('>I4s',b,pos)
        end = pos+n+12
        check(end <= len(b) and zlib.crc32(b[pos+4:end-4]) == int.from_bytes(b[end-4:end],'big'), 'invalid PNG chunk')
        if pos == 8 or tag == b'IHDR':
            check(pos == 8 and tag == b'IHDR' and n == 13, 'invalid PNG header')
            image_bounds(*struct.unpack_from('>II',b,pos+8))
        if tag in (b'IHDR',b'IDAT',b'PLTE',b'tRNS',b'IEND'):
            out.extend(b[pos:end]); seen.add(tag)
        else:
            check(97 <= tag[0] <= 122 and tag not in (b'acTL',b'fcTL',b'fdAT'), 'unsupported PNG chunk')
        if tag == b'IEND':
            check(n == 0 and end == len(b) and b'IDAT' in seen, 'incomplete PNG')
            return bytes(out)
        pos = end
    raise Refused('incomplete PNG')


def private_jpeg(b):
    # Keep frame/tables and compressed scans, never EXIF, ICC, Photoshop,
    # comments or arbitrary APP payloads. No decode/recompression of photos.
    check(b.startswith(b'\xff\xd8'), 'invalid JPEG')
    pos, out, frame, scan = 2, bytearray(b[:2]), False, False
    while pos+2 <= len(b):
        check(b[pos] == 255, 'invalid JPEG marker')
        tag = b[pos+1]
        if tag == 217:
            check(frame and scan and pos+2 == len(b), 'incomplete JPEG')
            return bytes(out)+b'\xff\xd9'
        check(pos+4 <= len(b), 'truncated JPEG')
        n = int.from_bytes(b[pos+2:pos+4],'big'); end = pos+2+n
        check(n >= 2 and end <= len(b), 'invalid JPEG segment')
        if tag in (192,193,194):
            check(not frame and n >= 11 and b[pos+9] in (1,3), 'unsupported JPEG frame')
            image_bounds(*struct.unpack_from('>HH',b,pos+5)); frame=True
        if tag in (192,193,194,196,219,221,218):
            out.extend(b[pos:end])
        else:
            check(224 <= tag <= 239 or tag == 254, 'unsupported JPEG segment')
        if tag == 218:
            check(frame, 'missing JPEG frame')
            # Stuffed FF00 and restart markers belong to the compressed scan.
            marker = re.compile(b'\xff(?=[^\xff\x00\xd0-\xd7])').search(b,end)
            check(marker is not None, 'incomplete JPEG scan')
            assert marker is not None
            out.extend(b[end:marker.start()]); end=marker.end()-1; scan=True
        pos=end
    raise Refused('incomplete JPEG')


def photo(value):
    prefix, _, b64 = value.partition(',')
    check(prefix in ('data:image/jpeg;base64', 'data:image/png;base64') and len(b64) <= 2_000_000, 'embedded raster required')
    try:
        b = base64.b64decode(b64, validate=True)
    except ValueError:
        raise Refused('invalid photo') from None
    safe = private_jpeg(b) if 'jpeg' in prefix else private_png(b)
    return prefix+','+base64.b64encode(safe).decode('ascii')


class PrivateCopy(HTMLParser):
    TAGS = set('html head title style meta body main header h1 h2 h3 h4 p div aside section article b strong em i small nav a ol ul li span table thead tbody tr td th dl dt dd meter img figure figcaption br hr blockquote footer time'.split())
    VOID = {'img', 'meta', 'br', 'hr'}
    # Only the independently inspected template stylesheet is reused. New CSS
    # never becomes executable report input; the base image/table styles remain.
    STYLE_HASH = 'ae56d6dc6644841190916233ca7c7bfc5e7086a77eae3bd62ec3bde84337699f'

    def __init__(self, slug, day):
        super().__init__(convert_charrefs=True)
        self.label, self.official = STORES[slug]
        self.official_path = OFFICIAL_PATHS.get(slug, '')
        self.day = day
        self.stack, self.out = [], ['<!doctype html>']
        self.sections, self.toc, self.ids, self.refs = [], [], set(), set()
        self.captured = {tag: [] for tag in ('h1', 'title', 'header')}
        self.counts, self.source_ids, self.official_link = {}, set(), False
        self.nodes, self.photos = 0, 0

    def handle_starttag(self, tag, attrs):
        self.nodes += 1
        check(tag in self.TAGS and self.nodes <= 80_000 and len(self.stack) < 80, 'unsupported element or nesting')
        at = dict(attrs)
        check(len(at) == len(attrs), 'duplicate attribute')
        kept = {}
        ident = at.get('id')
        if ident is not None:
            check(ID.fullmatch(ident) and ident not in self.ids, 'invalid/duplicate id')
            self.ids.add(ident)
            kept['id'] = ident
        if tag == 'section':
            self.sections.append(ident)
        if (('section', 'sources') in self.stack and tag == 'li' and ident and re.fullmatch(r's[1-9][0-9]*', ident)):
            self.source_ids.add(ident)
        if tag == 'a':
            href = at.get('href') or ''
            if href.startswith('#'):
                check(ID.fullmatch(href[1:]), 'invalid anchor')
                self.refs.add(href[1:])
                if ('nav', None) in self.stack:
                    self.toc.append(href[1:])
                kept['href'] = href
            elif public_href(href):
                kept.update(href=href, rel='noreferrer noopener')
                if any(t == 'li' and i in self.source_ids for t, i in self.stack):
                    # Only the literal homepage counts; query links remain ordinary sources.
                    self.official_link |= href.removesuffix('/') in (
                        f'https://{self.official}{self.official_path}',
                        f'https://www.{self.official}{self.official_path}',
                    )
        if tag == 'img':
            self.photos += 1
            check(self.photos <= 20, 'too many embedded photos')
            kept['src'] = photo(at.get('src') or '')
            kept['alt'] = safe_text((at.get('alt') or '')[:500])
        for attr, pattern in (('class', r'[a-zA-Z0-9_ -]{1,100}'), ('scope', r'col|row'), ('colspan', r'[1-9][0-9]?'), ('rowspan', r'[1-9][0-9]?'), ('data-prior-id', r'[A-Z][A-Z0-9-]{0,20}'), ('data-status', r'修正済み|未修正|一部修正|確認不能|修正対象外')):
            if re.fullmatch(pattern, at.get(attr) or ''):
                kept[attr] = at[attr]
        if tag == 'meter':
            kept.update({k:v for k,v in at.items() if k in ('min','max','value') and re.fullmatch(r'[0-9]{1,9}(?:\.[0-9]{1,4})?', v or '')})
        if tag == 'html':
            kept['lang'] = 'ja'
        check(not any(SECRET.search(v) for k,v in kept.items() if k != 'src'), 'credential-like retained attribute')
        if tag != 'meta':
            self.out.append('<' + tag + ''.join(' ' + k + '="' + html.escape(v, quote=True) + '"' for k,v in kept.items()) + '>')
        if tag == 'head':
            self.out.append('<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><style>img{max-width:100%;height:auto}figure{max-width:32rem}table{max-width:100%}</style>')
        if tag not in self.VOID:
            self.counts[tag] = self.counts.get(tag, 0) + 1
            self.stack.append((tag, ident))

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in self.VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        check(self.stack and tag == self.stack[-1][0], 'unbalanced HTML')
        self.stack.pop()
        self.out.append('</' + tag + '>')

    def handle_data(self, data):
        if self.stack and self.stack[-1][0] == 'style':
            if hashlib.sha256(data.encode()).hexdigest() == self.STYLE_HASH:
                self.out.append(data)
            return
        for t,i in self.stack:
            if t in self.captured:
                self.captured[t].append(data)
        self.out.append(html.escape(safe_text(data), quote=False))

    def finish(self):
        self.close()
        check(not self.stack and all(self.counts.get(t) == 1 for t in ('html','body','head','title','header','h1','nav')), 'incomplete document')
        check(self.captured['h1'] and self.captured['h1'][0].strip() == self.label and ''.join(self.captured['title']).split('｜')[0].strip() == self.label, 'store label mismatch')
        check(set(re.findall(r'(?<![0-9])[0-9]{4}-[0-9]{2}-[0-9]{2}(?![0-9])', ' '.join(self.captured['header']))) == {self.day}, 'cover date mismatch')
        check(self.sections == CHAPTERS and self.toc == CHAPTERS, 'chapters/contents mismatch')
        check(self.refs <= self.ids and self.source_ids & self.refs and self.official_link, 'broken sources or references')
        return ''.join(self.out)


def prepare(slug, day, raw) -> dict[str,str]:
    validate_target(slug, day)
    check(0 < len(raw) <= MAX_HTML, 'report size')
    check(not re.search(rb'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]',raw), 'unexpected control character')
    doc = PrivateCopy(slug, day)
    doc.feed(raw.decode('utf-8', errors='strict'))
    text = doc.finish()
    check(len(text.encode('utf-8')) <= MAX_HTML, 'private copy size')
    return {'slug': slug, 'name': STORES[slug][0], 'date': day, 'html': text,
            'sha256': hashlib.sha256(text.encode('utf-8')).hexdigest()}


def keychain_token():
    check(sys.platform == 'darwin', 'macOS Keychain required')
    # Never inherit env, invoke a shell, retry a different account, or load
    # an environment/file credential. security's stdout is a private pipe.
    try:
        result = subprocess.run(['/usr/bin/security','find-generic-password','-s','Supabase CLI','-a','supabase','-w'],
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                env={}, cwd='/', timeout=10, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise Refused('Keychain access unavailable') from None
    check(result.returncode == 0 and len(result.stdout) < 512, 'Keychain access unavailable')
    value = result.stdout.rstrip(b'\r\n')
    if value.startswith(b'go-keyring-base64:'):
        try:
            value = base64.b64decode(value.split(b':',1)[1], validate=True)
        except ValueError:
            raise Refused('invalid Keychain item') from None
    check(re.fullmatch(b'sbp_[0-9a-f]{40}', value), 'invalid Keychain item')
    return value.decode('ascii')


class Management:
    """No SQL, URL, endpoint, role or credential selectors in the CLI/config."""
    PATH = '/v1/projects/ycsqfajidusuibqljjwr/database/query'
    AUTH_ROWS = '''select id, (email_confirmed_at is not null and deleted_at is null
        and coalesce(is_anonymous,false) = false and (banned_until is null or banned_until <= now())) as eligible
        from auth.users where lower(email) = lower($1::text) limit 2'''

    def __init__(self, token):
        self._token = token

    def _post(self, sql, args, read_only):
        # http.client does not use environment proxies, .netrc, or redirect
        # handlers. Avoid create_default_context's SSLKEYLOGFILE env hook.
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.load_verify_locations(cafile='/etc/ssl/cert.pem')
        con = http.client.HTTPSConnection('api.supabase.com', context=ctx, timeout=45)
        try:
            body = json.dumps({'query':sql,'parameters':args,'read_only':read_only},ensure_ascii=False).encode('utf-8')
            con.request('POST', self.PATH, body=body, headers={'Content-Type':'application/json','Accept':'application/json','Authorization':'Bearer '+self._token})
            res = con.getresponse()
            check(res.status in (200,201), 'Management API rejected request (HTTP %d)' % res.status)
            data = res.read(8193)
            check(len(data) <= 8192, 'oversized metadata response')
            rows = json.loads(data, object_pairs_hook=unique_dict)
            check(type(rows) is list, 'unexpected metadata response')
            return rows
        finally:
            con.close()

    def lookup(self, email):
        return self._post(self.AUTH_ROWS, [email], True)

    def write(self, email, owner, item):
        # Repeat the identity guard inside the write statement's snapshot so
        # that an account change between initial lookup and any RPC fails closed.
        sql = ('with candidates as materialized (' + self.AUTH_ROWS + ''')
          select public.restaurant_insight_import_hermes_report(
            id, $3::text, $4::text, $5::date, $6::text, $7::text) as receipt
          from candidates where id=$2::uuid and eligible
          and (select count(*) from candidates)=1''')
        return self._post(sql, [email,owner,item['slug'],item['name'],item['date'],item['html'],item['sha256']], False)

    def readback(self, rid, owner, item):
        return self._post('''select id, owner_id, store_slug, store_name, pg_catalog.to_char(report_date,'YYYY-MM-DD') as report_date, revision, content_sha256,
            pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(report_html,'UTF8')),'hex') as computed_sha256
            from public.restaurant_insight_hermes_reports
            where id=$1::uuid and owner_id=$2::uuid and store_slug=$3::text and report_date=$4::date limit 1''',
            [rid,owner,item['slug'],item['date']], True)


def import_one(api, cfg, item):
    owner, email, expected = cfg['expected_owner_id'], cfg['owner_email'], item['sha256']
    rows = api.write(email, owner, item)
    check(len(rows) == 1 and isinstance(rows[0],dict), 'missing write receipt')
    r = rows[0].get('receipt')
    check(type(r) is dict and set(r) == {'id','revision','content_sha256','inserted'} and canonical_uuid(r['id'])
          and type(r['revision']) is int and r['revision'] > 0 and type(r['inserted']) is bool
          and r['content_sha256'] == expected, 'invalid write receipt')
    read = api.readback(r['id'], owner, item)
    want = {'id':r['id'], 'owner_id':owner, 'store_slug':item['slug'], 'store_name':item['name'],
            'report_date':item['date'], 'revision':r['revision'], 'content_sha256':expected, 'computed_sha256':expected}
    check(read == [want] and type(read[0]['revision']) is int, 'stored identity/hash mismatch')
    return {'id':r['id'],'revision':r['revision'],'inserted':r['inserted']}


def run(home, day, store, apply, emit):
    # Preflight *every* selected file before reading private config or PAT.
    items = []
    for slug in ((store,) if store is not None else LEGACY_DEFAULT_STORES):
        validate_target(slug, day)
        try:
            items.append(prepare(slug, day, read_target(home, slug, day)))
        except Refused as exc:
            raise Refused(f'{slug}: {exc}') from None
        except (OSError, ValueError, AssertionError):
            raise Refused(f'{slug}: missing, unreadable or malformed input') from None
    def metadata(i):
        return {'store':i['slug'], 'date':day, 'sha256':i['sha256'], 'bytes':len(i['html'].encode('utf-8'))}
    if not apply:
        for i in items:
            emit(dict(metadata(i), status='dry-run'))
        return
    cfg = read_owner(home)
    check(not any(cfg['owner_email'].casefold() in i['html'].casefold() for i in items), 'private address in report')
    api = Management(keychain_token())
    found = api.lookup(cfg['owner_email'])
    check(found == [{'id':cfg['expected_owner_id'],'eligible':True}] and found[0]['eligible'] is True, 'expected unique confirmed owner not found')
    for i in items:
        try:
            receipt = import_one(api,cfg,i)
        except (Refused,OSError,ValueError,http.client.HTTPException) as exc:
            detail = str(exc) if isinstance(exc, Refused) else 'transport/response error'
            raise Refused(f"{i['slug']}: write unverified ({detail}); stop and reconcile") from None
        emit(dict(metadata(i), status='verified', **receipt))


def main():
    class Args(argparse.ArgumentParser):
        def error(self, message):
            self.exit(2, 'Invalid command. See --help.\n')
    p = Args(description='Import finished private reports, without generation or public publication.', allow_abbrev=False)
    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument('--dry-run', action='store_true', help='validate only: no Keychain, account/config access or network')
    mode.add_argument('--apply', action='store_true', help='write and verify each selected private report')
    p.add_argument('--date', required=True, metavar='YYYY-MM-DD', help='explicit issue date; never inferred')
    p.add_argument('--store', choices=sorted(STORES), help='one store (default: all four)')
    args = p.parse_args()
    try:
        run(pwd.getpwuid(os.getuid()).pw_dir, args.date, args.store, args.apply,
            lambda event: print(json.dumps(event, separators=(',',':')), flush=True))
    except Refused as exc:
        print(f'Import stopped: {exc}', file=sys.stderr)
        return 1
    except Exception:
        # Never propagate remote response bodies, SQL parameters, private paths,
        # owner data or credentials via tracebacks or exception representations.
        print('Import stopped: configuration, transport or response unavailable; no completion receipt.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
