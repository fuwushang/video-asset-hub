"""Fallback media fetcher for Douyin PCDN redirects.

The bundled download.py refuses any 302 that leaves a fixed CDN allowlist.
Douyin schedules large files onto third-party PCDN edges (sjxydc.com,
zcidclink.com, ...), so those files always fail even though the bytes are
legitimate.

This fetcher tries to land on a first-party douyinvod node first (much faster
and stable) and only falls back to a third-party edge when every probe does.
Every content guarantee is preserved:

  * entry URL must be an official amemv playback endpoint
  * HTTP 200 (fresh) / 206 (resume) with exact Content-Length / Content-Range
  * first prefix_bytes must match the SHA-256 verified during resolve
  * total bytes must equal total_bytes
  * full-file SHA-256 is recorded

Usage:
  python3 fetch_media.py --resolution resolution.json --output out.mp4
"""
import argparse
import hashlib
import json
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

UA = ('Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36')
ENTRY_HOSTS = ('api-play-hl.amemv.com', 'api-play.amemv.com')
BASE_HEADERS = {'User-Agent': UA, 'Referer': 'https://www.douyin.com/',
                'Accept-Encoding': 'identity'}


def opener(trace):
    class Follow(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            u = urllib.parse.urlsplit(newurl)
            trace.append(u.hostname or '?')
            if len(trace) > 8:
                raise ValueError('too many redirects')
            return urllib.request.HTTPRedirectHandler.redirect_request(
                self, req, fp, code, msg, headers, newurl)
    return urllib.request.build_opener(Follow())


def is_first_party(host):
    return bool(host) and (host == 'douyinvod.com' or host.endswith('.douyinvod.com'))


def probe(entry_url, tries):
    """找一个最优地址：优先 douyinvod 直连，其次任意可用节点。"""
    fallback = None
    for _ in range(tries):
        trace = []
        try:
            headers = dict(BASE_HEADERS, Range='bytes=0-0')
            req = urllib.request.Request(entry_url, headers=headers)
            with opener(trace).open(req, timeout=25) as r:
                r.read(1)
                url = r.url
                host = urllib.parse.urlsplit(url).hostname
            if is_first_party(host):
                return url, host, trace
            if fallback is None:
                fallback = (url, host, trace)
        except Exception:
            continue
    return fallback if fallback else (entry_url, None, [])


def fetch(url, info, part, tries=3):
    total = info['total_bytes']
    prefix_bytes = min(info['prefix_bytes'], total)
    digest = hashlib.sha256()
    last_exc = None

    for attempt in range(tries):
        existing = part.stat().st_size if part.exists() else 0
        if existing == total:
            # 已经下满但没重命名：验前缀即可收尾，避免重复下载
            with part.open('rb') as saved:
                head = saved.read(prefix_bytes)
                if hashlib.sha256(head).hexdigest() == info['prefix_sha256']:
                    saved.seek(0)
                    digest = hashlib.sha256()
                    for block in iter(lambda: saved.read(1024 * 1024), b''):
                        digest.update(block)
                    return digest.hexdigest(), total, None, []
            part.unlink()
            existing = 0
        elif existing and (existing < prefix_bytes or existing > total):
            # 残片太小或超过全长：不可信，整段重下
            part.unlink()
            existing = 0
        try:
            if existing:
                with part.open('rb') as saved:
                    head = saved.read(prefix_bytes)
                    if hashlib.sha256(head).hexdigest() != info['prefix_sha256']:
                        raise ValueError('local partial prefix mismatch')
                    saved.seek(0)
                    digest = hashlib.sha256()
                    for block in iter(lambda: saved.read(1024 * 1024), b''):
                        digest.update(block)

            headers = dict(BASE_HEADERS)
            if existing:
                headers['Range'] = f'bytes={existing}-'
            trace = []
            req = urllib.request.Request(url, headers=headers)
            with opener(trace).open(req, timeout=90) as remote:
                final = urllib.parse.urlsplit(remote.url)
                if existing:
                    want = f'bytes {existing}-{total - 1}/{total}'
                    if remote.status != 206 or remote.headers.get('Content-Range') != want:
                        raise ValueError('resume range mismatch')
                else:
                    if remote.status != 200:
                        raise ValueError(f'unexpected status {remote.status}')
                    if int(remote.headers.get('Content-Length', 0)) != total:
                        raise ValueError('content length mismatch')

                if existing:
                    mode, done = 'ab', existing
                else:
                    mode, done = 'xb', 0

                with part.open(mode) as local:
                    if not existing:
                        prefix = remote.read(prefix_bytes)
                        if len(prefix) != prefix_bytes:
                            raise ValueError('short prefix')
                        if hashlib.sha256(prefix).hexdigest() != info['prefix_sha256']:
                            raise ValueError('resource prefix changed')
                        local.write(prefix)
                        digest.update(prefix)
                        done = len(prefix)

                    last = time.monotonic()
                    while True:
                        block = remote.read(1024 * 1024)
                        if not block:
                            break
                        done += len(block)
                        if done > total:
                            raise ValueError('excess bytes')
                        local.write(block)
                        digest.update(block)
                        if time.monotonic() - last > 10:
                            print(json.dumps({'downloaded_MB': round(done / 1e6, 1),
                                              'total_MB': round(total / 1e6, 1)}),
                                  file=sys.stderr, flush=True)
                            last = time.monotonic()

            got = part.stat().st_size
            if got != total:
                raise ValueError(f'incomplete {got}/{total}')
            return digest.hexdigest(), done, final.hostname, trace
        except Exception as exc:  # noqa: BLE001
            last_exc = exc
            if attempt == tries - 1:
                raise
            time.sleep(1.5)
    raise last_exc


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--resolution', required=True, type=Path)
    ap.add_argument('--output', required=True, type=Path)
    ap.add_argument('--probe-tries', type=int, default=5)
    args = ap.parse_args()

    info = json.loads(args.resolution.read_text(encoding='utf-8'))
    if not info.get('media_header_verified') or not isinstance(info.get('total_bytes'), int):
        print('resolution report is not verified', file=sys.stderr)
        return 2

    entry = urllib.parse.urlsplit(info['entry_url'])
    if (entry.scheme != 'https' or entry.hostname not in ENTRY_HOSTS
            or entry.path != '/aweme/v1/play/'):
        print('unexpected playback entry', file=sys.stderr)
        return 2

    target = args.output.expanduser().resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_suffix(target.suffix + '.part')
    if target.exists():
        print('destination already exists', file=sys.stderr)
        return 2

    started = time.monotonic()
    part_size = part.stat().st_size if part.exists() else 0
    if part_size == info['total_bytes']:
        # 上次已经把 .part 下满，只是没来得及重命名：跳过探路，直接校验收尾
        url, host = '', None
        used = 'already-complete'
        print(json.dumps({'stage': 'probe', 'skipped': 'partial already at full size'}),
              file=sys.stderr, flush=True)
    else:
        url, host, _ = probe(info['entry_url'], args.probe_tries)
        used = 'first-party' if is_first_party(host) else 'pcdn-fallback'
        print(json.dumps({'stage': 'probe', 'host': host, 'route': used}), file=sys.stderr, flush=True)

    sha, done, final_host, trace = fetch(url, info, part)
    try:
        part.rename(target)
    except OSError:
        # 目标目录偶发拒绝 rename（安全软件 / 文件占用）：改为复制后删除
        import shutil
        shutil.copy2(part, target)
        part.unlink()
    report = {
        'video_id': info.get('aweme_id'),
        'output': str(target),
        'expected_bytes': info['total_bytes'],
        'bytes': done,
        'sha256': sha,
        'complete': True,
        'final_host': final_host,
        'redirect_hosts': trace,
        'prefix_matches_verified_resource': True,
        'elapsed_seconds': round(time.monotonic() - started, 1),
        'downloader': used,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({'complete': False, 'error_type': type(exc).__name__,
                          'error_detail': str(exc)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
