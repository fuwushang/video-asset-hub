import argparse
import hashlib
import json
import shutil
import time
import urllib.parse
import urllib.request
from pathlib import Path

parser = argparse.ArgumentParser(description='Download a verified platform resource, preserving bytes and supporting checked resume.')
parser.add_argument('--resolution', required=True, type=Path)
parser.add_argument('--output', required=True, type=Path)
args = parser.parse_args()
info = json.loads(args.resolution.read_text(encoding='utf-8'))
if not info.get('media_header_verified') or not isinstance(info.get('total_bytes'), int) or info['total_bytes'] <= 0:
    parser.error('A successful resolution report with total_bytes is required')
entry = urllib.parse.urlsplit(info['entry_url'])
if entry.scheme != 'https' or entry.hostname not in ('api-play-hl.amemv.com', 'api-play.amemv.com') or entry.username or entry.password or entry.port not in (None, 443) or entry.path != '/aweme/v1/play/':
    parser.error('Unexpected playback entry')
target = args.output.expanduser().resolve()
if target.exists():
    parser.error('Destination already exists; file and previous report are preserved')
target.parent.mkdir(parents=True, exist_ok=True)
part = target.with_suffix(target.suffix + '.part')
report_path = target.with_suffix(target.suffix + '.download.json')
report = {'video_id': info['aweme_id'], 'output': str(target), 'expected_bytes': info['total_bytes']}
prefix_size = info['prefix_bytes']



class Redirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        u = urllib.parse.urlsplit(newurl)
        domains = ('douyinvod.com', 'ixigua.com', 'amemv.com', 'douyin.com', 'zjcdn.com', 'douyincdn.com', 'idouyinvod.com', 'pstatp.com')
        if not u.hostname or u.username or u.password or u.scheme != 'https' or u.port not in (None, 443) or not any(u.hostname == d or u.hostname.endswith('.' + d) for d in domains):
            raise ValueError('Unrecognized redirect; stopped')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


try:
    if target.exists():
        raise FileExistsError('Destination already exists; not overwriting')
    existing = part.stat().st_size if part.exists() else 0
    if existing and not prefix_size <= existing < info['total_bytes']:
        raise ValueError('Unexpected partial size')
    digest = hashlib.sha256()
    overlap = b''
    if existing:
        with part.open('rb') as saved:
            if hashlib.sha256(saved.read(prefix_size)).hexdigest() != info['prefix_sha256']:
                raise ValueError('Existing partial prefix does not match')
            saved.seek(0)
            for block in iter(lambda: saved.read(1024 * 1024), b''):
                digest.update(block)
            saved.seek(existing - min(existing, 65536))
            overlap = saved.read()
    headers = {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
        'Referer': 'https://www.douyin.com/', 'Accept-Encoding': 'identity'}
    offset = existing - len(overlap)
    if existing:
        headers['Range'] = 'bytes=' + str(offset) + '-'
    request = urllib.request.Request(info['entry_url'], headers=headers)
    with urllib.request.build_opener(Redirects()).open(request, timeout=45) as remote:
        u = urllib.parse.urlsplit(remote.url)
        if remote.status != (206 if existing else 200) or u.path.split('/video/', 1)[-1] != info['resource_path']:
            raise ValueError('Unexpected response status or resource path')
        if int(remote.headers.get('Content-Length', 0)) != info['total_bytes'] - offset:
            raise ValueError('Unexpected content length')
        if existing:
            expected_range = f"bytes {offset}-{info['total_bytes'] - 1}/{info['total_bytes']}"
            if remote.headers.get('Content-Range') != expected_range or remote.read(len(overlap)) != overlap:
                raise ValueError('Resume boundary mismatch')
            prefix = b''
            total = existing
        else:
            prefix = remote.read(prefix_size)
            if hashlib.sha256(prefix).hexdigest() != info['prefix_sha256']:
                raise ValueError('Resource prefix changed')
            total = len(prefix)
            digest.update(prefix)
        last = time.monotonic()
        with part.open('ab' if existing else 'xb') as local:
            local.write(prefix)
            while True:
                block = remote.read(1024 * 1024)
                if not block:
                    break
                total += len(block)
                if total > info['total_bytes']:
                    raise ValueError('Unexpected excess bytes')
                local.write(block)
                digest.update(block)
                if time.monotonic() - last > 15:
                    print(json.dumps({'downloaded_MB': round(total / 1000000, 1), 'total_MB': round(info['total_bytes'] / 1000000, 1)}), flush=True)
                    last = time.monotonic()
        if total != info['total_bytes']:
            raise ValueError('Incomplete download')
        if target.exists():
            raise FileExistsError('Destination appeared; partial preserved')
        try:
            part.rename(target)
        except OSError:
            # 磁盘/安全软件偶发拒绝 rename，退化为复制后删除，避免整段重下
            shutil.copy2(part, target)
            part.unlink()
        report.update(complete=True, bytes=total, sha256=digest.hexdigest(), final_host=u.hostname,
                      prefix_matches_verified_resource=True, resumed_from=existing)
except Exception as e:
    report.update(complete=False, error_type=type(e).__name__, http_code=getattr(e, 'code', None),
                  partial_bytes=part.stat().st_size if part.exists() else 0)
    if isinstance(e, (ValueError, FileExistsError)):
        report['error_detail'] = str(e)
report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2))
print(json.dumps(report, ensure_ascii=False, indent=2))

if not report.get('complete'):
    raise SystemExit(1)
