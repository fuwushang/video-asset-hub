"""按清晰度档位直链下载（抖音转码档）

与「原画」链路的区别：
  - 原画走 api-play/ratio=default，拿回的是上传母版（常见 4K / 15Mbps，200MB+），
    大文件还会被调度到第三方 PCDN 节点，速度可能掉到 1MB/s。
  - 这里是详情接口里 bit_rate 的 1080 档直链（douyinvod 原地直连），
    体积通常是原画的 1/3~1/10，实测单连接 20~30MB/s，且竖屏素材本身就是 1080×1920。

用法：
  python3 gear_dl.py --capture platform-video-private.json --output out.mp4 [--prefer 1080]
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.request
from pathlib import Path

UA = ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')
HEADERS = {'User-Agent': UA, 'Referer': 'https://www.douyin.com/', 'Accept-Encoding': 'identity'}


def find_video(node, depth=0):
    if depth > 8:
        return None
    if isinstance(node, dict):
        if isinstance(node.get('video'), dict) and node['video'].get('bit_rate'):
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


def gear_height(gear):
    """档位标称清晰度：竖屏 1080×1920 的「1080p」是短边，所以取短边；取不到再退回 gear_name 里的数字"""
    addr = gear.get('play_addr') or {}
    width, height = int(addr.get('width') or 0), int(addr.get('height') or 0)
    if width and height:
        return min(width, height)
    m = re.search(r'(\d{3,4})', str(gear.get('gear_name') or ''))
    return int(m.group(1)) if m else 0


def candidates(video, prefer):
    """mp4 直链档位，按接近程度排序：刚好 prefer 最优先，其次更低的最高档，最后更高的最低档"""
    items, seen = [], set()
    for gear in video.get('bit_rate') or []:
        addr = gear.get('play_addr') or {}
        if str(gear.get('format') or 'mp4') != 'mp4':     # dash 是分片，不能当整文件下
            continue
        urls = [u for u in (addr.get('url_list') or [])
                if isinstance(u, str) and u.startswith('https://') and u not in seen]
        if not urls:
            continue
        seen.update(urls)
        height = gear_height(gear)
        if not height:
            continue
        items.append({
            'name': gear.get('gear_name'), 'height': height,
            'width': int(addr.get('width') or 0),
            'bytes': int(addr.get('data_size') or 0),
            'kbps': round((gear.get('bit_rate') or 0) / 1000),
            'h265': int(gear.get('is_h265') or 0),
            'urls': urls,
        })
    items.sort(key=lambda it: (0 if it['height'] == prefer else (1 if it['height'] < prefer else 2),
                               abs(it['height'] - prefer)))
    return items


def fetch(url, part, expected, timeout=60):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as remote:
        if remote.status not in (200, 206):
            raise ValueError('HTTP %s' % remote.status)
        length = int(remote.headers.get('Content-Length') or 0)
        if expected and remote.status == 200 and length and length != expected:
            raise ValueError('大小不符 %s != %s' % (length, expected))
        total = 0
        with open(part, 'wb') as local:
            while True:
                block = remote.read(1024 * 512)
                if not block:
                    break
                local.write(block)
                total += len(block)
                if expected and total > expected:
                    raise ValueError('多收字节')
        if expected and total != expected:
            raise ValueError('未下完 %s/%s' % (total, expected))
        return total


def quick_check(path):
    """只看结构 + 头尾各 90 帧，够判断坏没坏，不做全片解码"""
    import av
    with open(path, 'rb') as handle:
        head = handle.read(16)
    if head[4:8] != b'ftyp':
        raise ValueError('不是 MP4（缺 ftyp）')
    with av.open(path) as container:
        stream = container.streams.video[0]
        width, height = stream.codec_context.width, stream.codec_context.height
        duration = float(container.duration) / av.time_base if container.duration else 0.0
        bad = 0
        seen = 0
        for frame in container.decode(stream):
            seen += 1
            bad += int(frame.is_corrupt)
            if seen >= 90:
                break
        tail = 0
        if duration > 2:
            try:
                container.seek(int(max(0.0, duration - 1.5) * av.time_base), backward=True)
                for frame in container.decode(stream):
                    tail += 1
                    bad += int(frame.is_corrupt)
            except Exception:
                pass
    return {'width': width, 'height': height, 'duration': round(duration, 3),
            'bad_frames': bad, 'head_frames': seen, 'tail_frames': tail}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--capture', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--prefer', type=int, default=1080)
    args = parser.parse_args()

    report = {'complete': False, 'output': str(args.output), 'prefer': args.prefer}
    try:
        data = json.loads(args.capture.read_text(encoding='utf-8'))
        video = data.get('video') if isinstance(data, dict) and isinstance(data.get('video'), dict) else None
        if not video:
            video = find_video(data)
        if not video:
            raise ValueError('capture 里找不到 video 对象')

        gears = candidates(video, args.prefer)
        report['gears'] = [{'name': g['name'], 'height': g['height'], 'MB': round(g['bytes'] / 1048576, 1),
                            'kbps': g['kbps']} for g in gears[:6]]
        if not gears:
            raise ValueError('没有可用的 mp4 直链档位')

        target = args.output.expanduser().resolve()
        target.parent.mkdir(parents=True, exist_ok=True)
        part = target.with_suffix(target.suffix + '.part')

        last_error = ''
        for gear in gears[:3]:
            for url in gear['urls'][:3]:
                started = time.time()
                try:
                    size = fetch(url, part, gear['bytes'])
                    info = quick_check(part)
                    if info['bad_frames']:
                        raise ValueError('检测到损坏帧 %s' % info['bad_frames'])
                    os.replace(part, target)
                    report.update({
                        'complete': True, 'bytes': size, 'gear': gear['name'],
                        'gear_height': gear['height'], 'kbps': gear['kbps'],
                        'seconds': round(time.time() - started, 2), **info,
                        'host': re.sub(r'^https://([^/]+)/.*$', r'\1', url),
                    })
                    break
                except Exception as exc:
                    last_error = '%s: %s' % (type(exc).__name__, exc)
                    try:
                        os.path.exists(part) and os.unlink(part)
                    except Exception:
                        pass
            if report['complete']:
                break
        if not report['complete']:
            raise ValueError(last_error or '下载失败')
    except Exception as exc:
        report.setdefault('error_type', type(exc).__name__)
        report['error'] = str(exc)

    print(json.dumps(report, ensure_ascii=False))
    return 0 if report['complete'] else 1


if __name__ == '__main__':
    sys.exit(main())
