"""无界视频 · 画幅规整（横版 16:9 / 竖版 9:16）
千川规格：横版 16:9（1280x720~2560x1440）、竖版 9:16（720x1280~1440x2560）。
本脚本只负责把画面裁/缩到目标宽高，方向与目标尺寸由上层按素材方向决定：
  横版 → 1920x1080，竖版 → 1080x1920，比例不符一律居中裁剪。
原生已合规的素材由上层直接放行，不会进到这里。

用法：
  python3 normalize.py <input> --probe
  python3 normalize.py <input> --output <out.mp4> [--mode crop|pad|blur] [--width 1080] [--height 1920]
"""
import argparse
import json
import os
import sys
from fractions import Fraction

import av
import numpy as np

TARGET_W, TARGET_H = 1080, 1920
RATIO = 9 / 16
TOL = 0.005


def probe(path):
    with av.open(path) as c:
        s = c.streams.video[0]
        frame = next(c.decode(s))
        rot = int(getattr(frame, 'rotation', 0) or 0) % 360
        w, h = frame.width, frame.height
        fps = float(s.average_rate) if s.average_rate else 30.0
        has_audio = any(st.type == 'audio' for st in c.streams)
        duration = float(c.duration) / 1e6 if c.duration else 0.0
        video_duration = float(s.duration * s.time_base) if s.duration is not None else duration
    with av.open(path) as packets:
        video_bytes = sum(packet.size for packet in packets.demux(video=0))
    dw, dh = (h, w) if rot in (90, 270) else (w, h)
    ratio = dw / dh if dh else 0
    size = os.path.getsize(path) if os.path.exists(path) else 0
    return {
        'width': w, 'height': h, 'rotation': rot,
        'display_width': dw, 'display_height': dh,
        'ratio': round(ratio, 5), 'target_ratio': round(RATIO, 5),
        'is_9x16': abs(ratio - RATIO) <= TOL,
        'is_16x9': abs(ratio - 16 / 9) <= TOL,
        'orientation': 'landscape' if dw > dh else 'portrait',
        'fps': round(fps, 3), 'has_audio': has_audio,
        'duration': round(duration, 3), 'bytes': size,
        'bitrate_kbps': round(video_bytes * 8 / video_duration / 1000, 2) if video_duration else 0,
    }


def rotate_arr(a, rot):
    if rot == 90:
        return np.rot90(a, k=-1)
    if rot == 180:
        return np.rot90(a, k=2)
    if rot == 270:
        return np.rot90(a, k=1)
    return a


def fit(w, h, max_w, max_h):
    """等比缩放到框内，返回偶数尺寸"""
    r = min(max_w / w, max_h / h)
    return max(2, int(round(w * r)) // 2 * 2), max(2, int(round(h * r)) // 2 * 2)


def cover(w, h, max_w, max_h):
    """等比放大到铺满，返回偶数尺寸"""
    r = max(max_w / w, max_h / h)
    return max(2, int(round(w * r)) // 2 * 2), max(2, int(round(h * r)) // 2 * 2)


def convert(src, dst, mode, W, H, crf=20, preset='veryfast', fast=True, on_progress=None):
    with av.open(src) as c0:
        s0 = c0.streams.video[0]
        f0 = next(c0.decode(s0))
        rot = int(getattr(f0, 'rotation', 0) or 0) % 360
        rate = s0.average_rate if s0.average_rate else Fraction(30, 1)
        dur0 = float(c0.duration) / 1e6 if c0.duration else 0.0
    fps = float(rate)
    total = int(round(dur0 * fps)) if dur0 else 0

    # 视频与音频分别用独立容器解码，避免同一容器两个解码器互相抢包
    vinc = av.open(src)
    vs = vinc.streams.video[0]
    vs.thread_type = 'AUTO'
    ainc = av.open(src)
    asrc = next((s for s in ainc.streams if s.type == 'audio'), None)
    if asrc is not None:
        asrc.thread_type = 'AUTO'

    out = av.open(dst, 'w', format='mp4')
    ovs = out.add_stream('libx264', rate=rate)
    ovs.width, ovs.height = W, H
    ovs.pix_fmt = 'yuv420p'
    ovs.bit_rate = 1200000
    ovs.options = {'preset': preset, 'profile': 'high',
                   'x264-params': 'nal-hrd=cbr:bitrate=1200:vbv-maxrate=1200:vbv-bufsize=2400:filler=1'}
    ovs.thread_type = 'AUTO'
    try:
        ovs.thread_count = min(8, (os.cpu_count() or 4))
    except Exception:
        pass

    oas = None
    if asrc is not None:
        oas = out.add_stream('aac', rate=asrc.rate or 44100)
        oas.bit_rate = 192000
        oas.thread_type = 'AUTO'

    a_iter = iter(ainc.decode(asrc)) if asrc is not None else iter(())
    a_next = next(a_iter, None)
    atb = float(asrc.time_base) if asrc is not None else 1.0

    n = 0
    for frame in vinc.decode(vs):
        sw, sh = frame.width, frame.height
        if fast and mode == 'crop' and not rot and sh and abs((sw / sh) - (W / H)) <= TOL:
            # 比例本来就对，crop 等于纯缩放：直接在 YUV 域 reformat，省掉 RGB 往返
            vf = frame.reformat(width=W, height=H, format='yuv420p')
        else:
            arr = frame.to_ndarray(format='rgb24')
            if rot:
                arr = rotate_arr(arr, rot)
            h, w = arr.shape[:2]

            if mode == 'crop':
                # 先在源分辨率裁到目标比例，再缩放一次。
                # 旧写法是放大到铺满再裁，4K 横屏素材要先生成 2560x1920 的大图，慢一倍。
                if w / h > W / H:          # 源更宽：裁左右
                    ch_src, cw_src = h, max(2, (int(round(h * W / H)) & ~1))
                else:                      # 源更高：裁上下
                    cw_src, ch_src = w, max(2, (int(round(w * H / W)) & ~1))
                x0 = max(0, (w - cw_src) // 2)
                y0 = max(0, (h - ch_src) // 2)
                crop = arr[y0:y0 + ch_src, x0:x0 + cw_src]
                vf = av.VideoFrame.from_ndarray(np.ascontiguousarray(crop), format='rgb24').reformat(
                    width=W, height=H, format='yuv420p')
            else:
                fw, fh = fit(w, h, W, H)
                small = av.VideoFrame.from_ndarray(arr, format='rgb24').reformat(width=fw, height=fh)
                fg = small.to_ndarray(format='rgb24')
                if mode == 'pad':
                    canvas = np.zeros((H, W, 3), dtype=np.uint8)
                else:  # blur：极缩再拉回，得到廉价且效果稳定的模糊底
                    tiny = small.reformat(width=max(8, W // 18), height=max(8, H // 18))
                    bg = tiny.reformat(width=W, height=H).to_ndarray(format='rgb24')
                    canvas = (bg.astype(np.uint16) * 3 // 4).astype(np.uint8)
                y0, x0 = (H - fh) // 2 & ~1, (W - fw) // 2 & ~1
                canvas[y0:y0 + fh, x0:x0 + fw] = fg
                vf = av.VideoFrame.from_ndarray(np.ascontiguousarray(canvas), format='rgb24')

        for pkt in ovs.encode(vf):
            out.mux(pkt)

        if oas is not None:
            t_now = n / fps
            while a_next is not None:
                a_t = float(a_next.pts) * atb if a_next.pts is not None else 0
                if a_t > t_now:
                    break
                try:
                    for pkt in oas.encode(a_next):
                        out.mux(pkt)
                except Exception:
                    pass
                a_next = next(a_iter, None)
        n += 1
        if on_progress and total and (n % 15 == 0 or n == 1):
            try:
                on_progress(n, total)
            except Exception:
                pass

    for pkt in ovs.encode():
        out.mux(pkt)
    if oas is not None:
        while a_next is not None:
            try:
                for pkt in oas.encode(a_next):
                    out.mux(pkt)
            except Exception:
                pass
            a_next = next(a_iter, None)
        for pkt in oas.encode():
            out.mux(pkt)

    out.close()
    vinc.close()
    ainc.close()
    if on_progress:
        try:
            on_progress(n, n or 1)
        except Exception:
            pass
    return {'frames': n, 'fps': round(fps, 3)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('input')
    ap.add_argument('--output')
    ap.add_argument('--mode', choices=['blur', 'pad', 'crop'], default='crop')
    ap.add_argument('--width', type=int, default=TARGET_W)
    ap.add_argument('--height', type=int, default=TARGET_H)
    ap.add_argument('--crf', type=int, default=20)
    ap.add_argument('--preset', default='veryfast')
    ap.add_argument('--probe', action='store_true')
    ap.add_argument('--no-fast', action='store_true', help='禁用 YUV 域快速缩放（遇到编码异常时用）')
    a = ap.parse_args()

    info = probe(a.input)
    if a.probe:
        print(json.dumps(info, ensure_ascii=False, indent=2))
        return 0
    if not a.output:
        ap.error('--output is required unless --probe')
    stats = convert(a.input, a.output, a.mode, a.width, a.height, a.crf, a.preset,
                    fast=not a.no_fast,
                    on_progress=lambda done, total: sys.stderr.write(f'PROGRESS {done} {total}\n'))
    info.update(stats, mode=a.mode, output=a.output)
    print(json.dumps(info, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
