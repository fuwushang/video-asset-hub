"""Resolve one captured public video URI; read at most 256 KiB of media."""
import argparse
import hashlib
import json
import re
import urllib.parse
import urllib.request
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--id', required=True)
parser.add_argument('--capture', required=True, type=Path)
parser.add_argument('--out', required=True, type=Path)
parser.add_argument('--route', choices=['primary', 'alternate'], default='primary')
args = parser.parse_args()
if not re.fullmatch(r'\d{15,22}', args.id):
    parser.error('Invalid video ID')
root = args.out.resolve()
root.mkdir(parents=True, exist_ok=True)
data = json.loads(args.capture.read_text(encoding='utf-8'))

def find_video(value):
    if isinstance(value, dict):
        if str(value.get('aweme_id', value.get('awemeId', ''))) == args.id and isinstance(value.get('video'), dict):
            return value['video']
        for child in value.values():
            hit = find_video(child)
            if hit is not None:
                return hit
    elif isinstance(value, list):
        for child in value:
            hit = find_video(child)
            if hit is not None:
                return hit
    return None

v = find_video(data)
if v is None:
    parser.error('Target aweme_id with video object not found')
vid = v.get('play_addr', {}).get('uri') or v.get('uri')
if not isinstance(vid, str) or not re.fullmatch(r'[A-Za-z0-9_-]{10,200}', vid):
    parser.error('Missing or invalid media resource ID')
host, line = ('api-play-hl.amemv.com', '0') if args.route == 'primary' else ('api-play.amemv.com', '1')
url = 'https://' + host + '/aweme/v1/play/?' + urllib.parse.urlencode({
    'video_id': vid, 'ratio': 'default', 'line': line, 'is_play_url': '1',
    'source': 'PackSourceEnum_AWEME_DETAIL'})
report = {'aweme_id': args.id, 'video_uri': vid, 'entry_url': url, 'route': args.route,
          'plugin_service_called': False, 'cookies_used': False, 'redirects': []}


class Redirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        u = urllib.parse.urlsplit(newurl)
        report['redirects'].append({'status': code, 'host': u.hostname, 'path': u.path})
        suffixes = ('douyinvod.com', 'ixigua.com', 'amemv.com', 'douyin.com', 'zjcdn.com', 'douyincdn.com', 'idouyinvod.com', 'pstatp.com')
        if not u.hostname or u.username or u.password or u.scheme != 'https' or u.port not in (None, 443) or not any(u.hostname == x or u.hostname.endswith('.' + x) for x in suffixes):
            raise ValueError('Unrecognized redirect; stopped')
        if len(report['redirects']) > 4:
            raise ValueError('Redirect limit')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


try:
    req = urllib.request.Request(url, headers={
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
        'Referer': 'https://www.douyin.com/', 'Accept-Encoding': 'identity',
        'Range': 'bytes=0-262143'})
    with urllib.request.build_opener(Redirects()).open(req, timeout=40) as response:
        chunk = response.read(262144)
        final = urllib.parse.urlsplit(response.url)
        cr = response.headers.get('Content-Range')
        size = int(cr.rsplit('/', 1)[1]) if cr and cr.rsplit('/', 1)[1].isdigit() else int(response.headers.get('Content-Length', 0)) if response.status == 200 else None
        report.update(status=response.status, final_host=final.hostname,
                      resource_path=final.path.split('/video/', 1)[-1],
                      content_type=response.headers.get('Content-Type'),
                      content_range=cr, total_bytes=size,
                      prefix_bytes=len(chunk), prefix_sha256=hashlib.sha256(chunk).hexdigest(),
                      first_box=chunk[4:8].decode('ascii', errors='replace'),
                      major_brand=chunk[8:12].decode('ascii', errors='replace') if chunk[4:8] == b'ftyp' else None)
        (root / 'media-prefix.bin').write_bytes(chunk)
        if response.status in (200, 206) and chunk[4:8] == b'ftyp' and size and size >= len(chunk) and (response.status != 206 or (cr or '').startswith('bytes 0-')):
            (root / 'download-address.txt').write_text('Playback entry (resolves a current CDN address):\n' + url + '\n\nObserved CDN address (may expire):\n' + response.url + '\n')
            (root / 'download-address.txt').chmod(0o600)
            report['media_header_verified'] = True
            report['direct_link_file'] = str(root / 'download-address.txt')
        else:
            report['media_header_verified'] = False
except Exception as e:
    report.update(error_type=type(e).__name__, http_code=getattr(e, 'code', None))
name = 'resolution-' + args.route + '.json'
(root / name).write_text(json.dumps(report, ensure_ascii=False, indent=2))
print(json.dumps(report, ensure_ascii=False, indent=2))

if not report.get('media_header_verified'):
    raise SystemExit(1)
