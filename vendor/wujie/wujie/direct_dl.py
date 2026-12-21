"""原画直链下载（绕过 api-play 入口）

为什么需要它：
  正常链路是 resolve.py 拿 video_id 去拼
  `api-play.amemv.com/aweme/v1/play/?video_id=...&ratio=default`。
  但抖音有一批视频（video_id 形如 v02033g / v03033g 开头的旧集群）
  对这个入口直接返回 404，两条线路都 404，任务就判失败了。
  而作品详情里其实带着 play_addr 的完整直链（douyinvod 签名地址），
  这些地址实测可用，完全能下到同一份原画字节。

做法：
  * 只接受详情里的 play_addr 直链（https + 抖音自家域名）
  * 分片并发（默认 6 连接）提速，服务端不支持 Range 时退回单连接
  * 总字节必须等于 play_addr.data_size
  * 记录全文件 SHA-256，交回服务做后续全片解码校验

用法：
  python3 direct_dl.py --capture platform-video-private.json --output out.mp4
"""
import argparse
import concurrent.futures as futures
import hashlib
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

UA = ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')
HEADERS = {'User-Agent': UA, 'Referer': 'https://www.douyin.com/',
           'Accept-Encoding': 'identity'}
ALLOWED = ('douyinvod.com', 'idouyinvod.com', 'amemv.com', 'douyin.com',
           'zjcdn.com', 'douyincdn.com', 'pstatp.com')
# 千川素材规格（与 spec.mjs 保持一致）：
#   竖版 9:16  720x1280 ~ 1440x2560
#   横版 16:9 1280x720 ~ 2560x1440
# 选档时只看与原视频同方向的档，避免把横版素材选成裁切过的竖版档。
QC_PORTRAIT = (720, 1280, 1440, 2560)
QC_LANDSCAPE = (1280, 720, 2560, 1440)


def host_ok(url):
    u = urllib.parse.urlsplit(url)
    return (u.scheme == 'https' and bool(u.hostname)
            and any(u.hostname == d or u.hostname.endswith('.' + d) for d in ALLOWED))


def aspect_kind(w, h, tol=0.03):
    """按宽高比归类：'portrait' = 9:16，'landscape' = 16:9，其它返回 None"""
    if not (w and h):
        return None
    r = w / h
    if abs(r - 9.0 / 16.0) < tol:
        return 'portrait'
    if abs(r - 16.0 / 9.0) < tol:
        return 'landscape'
    return None


def direction_of(w, h):
    return 'portrait' if h >= w else 'landscape'


def gear_ok(w, h):
    """这个档位是否已经符合千川规格（方向、比例、分辨率区间三项都要对）"""
    d = direction_of(w, h)
    lo_w, lo_h, hi_w, hi_h = QC_PORTRAIT if d == 'portrait' else QC_LANDSCAPE
    return aspect_kind(w, h) == d and lo_w <= w <= hi_w and lo_h <= h <= hi_h


def rank_gear(g):
    if g['dir'] == 'portrait':
        # 0 = 1080x1920 附近，1 = 720x1280，2 = 其它（含 1440x2560）
        band = 0 if g['w'] >= 1080 and g['h'] >= 1920 and (g['w'], g['h']) != (1440, 2560) \
            else (1 if g['w'] >= 720 and g['h'] >= 1280 and g['w'] < 1080 else 2)
        return (band, g['size'] or (1 << 62))
    # 横版：越接近 1920x1080 越优先（1080p 够用，4K 还得多转一道）
    return (abs(g['w'] * g['h'] - 1920 * 1080), g['size'] or (1 << 62))


def pick_gear(gears, src_dir=None):
    """在同方向档位里择优。返回 (chosen, 是否原生合规)。
    1) 先按原视频方向过滤，避免横版素材被选成裁切过的竖版档；
    2) 有原生合规档就选最优的（免转码）；
    3) 否则取同方向最大档，交给画幅规整兜底；
    4) 完全没有档位返回 (None, False)，由调用方退回原画。"""
    pool = [g for g in gears if src_dir is None or g['dir'] == src_dir] or gears
    compliant = [g for g in pool if g['ok']]
    if compliant:
        return min(compliant, key=rank_gear), True
    if pool:
        return max(pool, key=lambda g: g['w'] * g['h']), False
    return None, False


def find_video(node, depth=0):
    if depth > 8:
        return None
    if isinstance(node, dict):
        if isinstance(node.get('video'), dict):
            return node['video']
        for value in node.values():
            hit = find_video(value, depth + 1)
            if hit:
                return hit
    elif isinstance(node, list):
        for value in node:
            hit = find_video(value, depth + 1)
            if hit:
                return hit
    return None


def urls_of(addr):
    out, seen = [], set()
    for u in (addr.get('url_list') or []):
        if isinstance(u, str) and u.startswith('https://') and u not in seen and host_ok(u):
            seen.add(u)
            out.append(u)
    return out


def open_range(url, start, end, timeout=60):
    req = urllib.request.Request(url, headers=dict(HEADERS, Range='bytes=%d-%d' % (start, end)))
    remote = urllib.request.urlopen(req, timeout=timeout)
    if remote.status != 206:
        remote.close()
        raise ValueError('服务端不支持分片（HTTP %s）' % remote.status)
    got = remote.headers.get('Content-Range') or ''
    if not got.startswith('bytes %d-%d/' % (start, end)):
        remote.close()
        raise ValueError('分片区间不符：%s' % got)
    return remote


def fetch_segment(url, start, end, path):
    remote = open_range(url, start, end)
    want = end - start + 1
    got = 0
    try:
        with open(path, 'r+b') as local:
            local.seek(start)
            while True:
                block = remote.read(512 * 1024)
                if not block:
                    break
                got += len(block)
                if got > want:
                    raise ValueError('分片多收字节')
                local.write(block)
    finally:
        remote.close()
    if got != want:
        raise ValueError('分片缺字节 %d/%d' % (got, want))
    return got


def fetch_single(url, path, expected):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=90) as remote:
        if remote.status != 200:
            raise ValueError('HTTP %s' % remote.status)
        length = int(remote.headers.get('Content-Length') or 0)
        if expected and length and length != expected:
            raise ValueError('大小不符 %s != %s' % (length, expected))
        got = 0
        with open(path, 'wb') as local:
            while True:
                block = remote.read(512 * 1024)
                if not block:
                    break
                local.write(block)
                got += len(block)
                if expected and got > expected:
                    raise ValueError('多收字节')
    if expected and got != expected:
        raise ValueError('未下完 %s/%s' % (got, expected))
    return got


def sha256_file(path, chunk=1024 * 1024):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for block in iter(lambda: handle.read(chunk), b''):
            digest.update(block)
    return digest.hexdigest()


def quick_check(path):
    import av
    with open(path, 'rb') as handle:
        head = handle.read(16)
    if head[4:8] != b'ftyp':
        raise ValueError('不是 MP4（缺 ftyp）')
    with av.open(path) as container:
        stream = container.streams.video[0]
        width, height = stream.codec_context.width, stream.codec_context.height
        duration = float(container.duration) / av.time_base if container.duration else 0.0
        bad, seen = 0, 0
        for frame in container.decode(stream):
            seen += 1
            bad += int(frame.is_corrupt)
            if seen >= 60:
                break
    return {'width': width, 'height': height,
            'duration': round(duration, 3), 'bad_frames': bad}


def download(url, part, expected, connections):
    """分片并发；服务端不支持 Range 时退回单连接。"""
    if expected < 1 << 20 or connections <= 1:
        return fetch_single(url, part, expected), 'single'

    workers = min(connections, max(1, expected // (2 << 20)))
    step = expected // workers
    spans = []
    for i in range(workers):
        start = i * step
        end = expected - 1 if i == workers - 1 else (i + 1) * step - 1
        spans.append((start, end))

    with open(part, 'wb'):
        pass

    def task(i):
        start, end = spans[i]
        return fetch_segment(url, start, end, part)

    try:
        with futures.ThreadPoolExecutor(max_workers=workers) as pool:
            total = sum(pool.map(task, range(workers)))
    except OSError as exc:
        if exc.errno == 28:  # Disk full; another transfer cannot help.
            raise
        return fetch_single(url, part, expected), 'single'
    except Exception:
        return fetch_single(url, part, expected), 'single'
    if total != expected or os.path.getsize(part) != expected:
        raise ValueError('下载后大小不符')
    return total, 'parallel-%d' % workers


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--capture', required=True, type=Path)
    ap.add_argument('--output', required=True, type=Path)
    ap.add_argument('--connections', type=int, default=6)
    ap.add_argument('--allow-gear', action='store_true',
                    help='（已默认开启）优先从 bit_rate 档位里挑最优档，仅在无档位时才用原画')
    args = ap.parse_args()

    started = time.time()
    report = {'complete': False, 'output': str(args.output), 'channel': 'direct'}
    try:
        data = json.loads(args.capture.read_text(encoding='utf-8'))
        video = data.get('video') if isinstance(data, dict) and isinstance(data.get('video'), dict) else find_video(data)
        if not video:
            raise ValueError('capture 里找不到 video 对象')

        # 档位择优（核心提速点，对齐浏览器插件 [1080,720,540] 的选档思路）：
        #   0) 先按「原视频方向」筛档：横版素材只在横版档里选，绝不拿裁切过的竖版档；
        #   1) 筛出「已合规」的档（竖版 9:16 / 横版 16:9，且落在各自分辨率区间），
        #      多数素材可直接合规交付、免 PyAV 转码；
        #   2) 合规档里竖版优先 1080x1920、其次 720x1280、最后 1440x2560；横版取最接近
        #      1920x1080 的档。同档位内选体积最小的（实测同分辨率能差 2/3 流量）。
        #   3) 没有合规档：取同方向里尺寸最大的档交给画幅规整兜底。
        #   4) 完全没有档位：才退回原画 play_addr。
        src_w = int(video.get('width') or 0)
        src_h = int(video.get('height') or 0)
        src_dir = None if not (src_w and src_h) else direction_of(src_w, src_h)

        gears = []
        for g in (video.get('bit_rate') or []):
            pa = g.get('play_addr') or {}
            u = urls_of(pa)
            if not u:
                continue
            w = int(pa.get('width') or 0)
            h = int(pa.get('height') or 0)
            if not (w and h):
                continue
            gears.append({
                'w': w, 'h': h, 'dir': direction_of(w, h),
                'size': int(pa.get('data_size') or 0),
                'urls': u,
                'ok': gear_ok(w, h),
            })

        chosen, compliant = pick_gear(gears, src_dir)

        if chosen is None:
            # 无可用档位：退回原画 play_addr
            addr = video.get('play_addr') or {}
            expected = int(addr.get('data_size') or 0)
            urls = urls_of(addr)
            report.update(width=addr.get('width'), height=addr.get('height'),
                          expected_bytes=expected,
                          url_hosts=[urllib.parse.urlsplit(u).hostname for u in urls])
            report['channel'] = 'original'
        else:
            addr = {'width': chosen['w'], 'height': chosen['h'],
                    'data_size': chosen['size'], 'url_list': chosen['urls']}
            expected = chosen['size']
            urls = chosen['urls']
            report.update(width=chosen['w'], height=chosen['h'],
                          expected_bytes=expected,
                          url_hosts=[urllib.parse.urlsplit(u).hostname for u in urls])
            report['channel'] = 'gear'
            report['compliant_spec'] = bool(compliant)
            # 兼容旧字段：现在只在竖版合规档时才为真
            report['compliant_9x16'] = bool(compliant and chosen['dir'] == 'portrait')
            report['gear_dir'] = chosen['dir']
            report['gear_pool'] = ('compliant' if compliant else 'all')
        if not urls:
            raise ValueError('详情里没有可用的直链地址')

        target = args.output.expanduser().resolve()
        target.parent.mkdir(parents=True, exist_ok=True)
        part = target.with_name('.' + target.name + '.dlpart')
        if target.exists():
            raise ValueError('目标文件已存在')

        last_error = ''
        for url in urls:
            host = urllib.parse.urlsplit(url).hostname
            try:
                got, mode = download(url, part, expected, args.connections)
                info = quick_check(part)
                if info.pop('bad_frames', 0):
                    raise ValueError('检测到损坏帧')
                digest = sha256_file(part)
                os.replace(part, target)
                report.update({
                    'complete': True, 'bytes': got, 'sha256': digest,
                    'host': host, 'mode': mode, 'seconds': round(time.time() - started, 1),
                    **info,
                })
                break
            except Exception as exc:
                last_error = '%s: %s' % (type(exc).__name__, exc)
                for junk in [part] + [Path(str(part) + '.seg%d' % i) for i in range(16)]:
                    try:
                        junk.exists() and junk.unlink()
                    except Exception:
                        pass
        if not report.get('complete'):
            raise ValueError(last_error or '所有直链都失败')
    except Exception as exc:
        report['error_type'] = type(exc).__name__
        report['error'] = str(exc)

    print(json.dumps(report, ensure_ascii=False))
    return 0 if report.get('complete') else 1


if __name__ == '__main__':
    sys.exit(main())
