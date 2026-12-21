"""【历史脚本 · 仅竖版】把交付目录里不合千川规格的成品就地规整成 1080x1920。
主流程已改为横版/竖版自动判定（见 spec.mjs），本脚本只留作手工补救竖版素材用。
原片归档到 data/originals/<id>.mp4，交付文件仍是 <id>.mp4。
用法：python3 refit_one.py <目录> [文件...]
"""
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import normalize

QC_MIN = (720, 1280)
QC_MAX = (1440, 2560)
TARGET = (1080, 1920)
ORIGINALS = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data', 'originals')


def need_fit(info):
    w, h = info['display_width'], info['display_height']
    if not info['is_9x16'] or info['rotation']:
        return f'画幅 {w}x{h} / 旋转 {info["rotation"]}'
    if w > QC_MAX[0] or h > QC_MAX[1]:
        return f'{w}x{h} 超上限 {QC_MAX[0]}x{QC_MAX[1]}'
    if w < QC_MIN[0] or h < QC_MIN[1]:
        return f'{w}x{h} 低于下限 {QC_MIN[0]}x{QC_MIN[1]}'
    return None


def main():
    root = sys.argv[1]
    names = sys.argv[2:] or sorted(
        f for f in os.listdir(root) if re.fullmatch(r'\d+\.mp4', f)
    )
    os.makedirs(ORIGINALS, exist_ok=True)
    for name in names:
        src = os.path.join(root, name)
        if not os.path.exists(src):
            print(f'[skip] {name} 不存在', flush=True)
            continue
        info = normalize.probe(src)
        why = need_fit(info)
        if not why:
            print(f'[ok]   {name}  {info["display_width"]}x{info["display_height"]}', flush=True)
            continue
        print(f'[fit]  {name}  {why} -> {TARGET[0]}x{TARGET[1]}', flush=True)
        tmp = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data', name + '.fit.mp4')
        try:
            reusable = False
            if os.path.exists(tmp) and os.path.getsize(tmp) > 10240:
                try:
                    chk = normalize.probe(tmp)
                    reusable = chk['is_9x16'] and (chk['display_width'], chk['display_height']) == TARGET
                except Exception:
                    reusable = False
            if reusable:
                print(f'[reuse] {name} 复用已转好的 {os.path.getsize(tmp)/1048576:.1f}MB', flush=True)
            else:
                stats = normalize.convert(src, tmp, 'crop', TARGET[0], TARGET[1])
                print(f'[enc]  {name}  {stats["frames"]} 帧  {os.path.getsize(tmp)/1048576:.1f}MB', flush=True)
                chk = normalize.probe(tmp)
                if not chk['is_9x16'] or (chk['display_width'], chk['display_height']) != TARGET:
                    raise RuntimeError(f'转制结果异常 {chk}')
            archived = os.path.join(ORIGINALS, name)
            os.replace(src, archived)
            os.replace(tmp, src)
            print(f'[done] {name}  原片已归档，成品 {os.path.getsize(src)/1048576:.1f}MB', flush=True)
        except Exception as e:
            print(f'[fail] {name}  {e}  （临时文件保留：{tmp}）', flush=True)
    print('ALL DONE', flush=True)


if __name__ == '__main__':
    main()
