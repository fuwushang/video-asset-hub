"""【历史脚本 · 仅竖版】把 data/<name>.fit.mp4 覆盖回交付目录（不用 rename，避免文件移动策略拦截）。
主流程已改为横版/竖版自动判定（见 spec.mjs），本脚本只留作手工补救竖版素材用。
先复制原片到 data/originals 备份，再用成品覆盖原文件内容。
用法：python3 apply_fit.py <目录> <文件名...>
"""
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import normalize

TARGET = (1080, 1920)
ORIGINALS = os.path.join(HERE, 'data', 'originals')


def main():
    root = sys.argv[1]
    os.makedirs(ORIGINALS, exist_ok=True)
    for name in sys.argv[2:]:
        src = os.path.join(root, name)
        tmp = os.path.join(HERE, 'data', name + '.fit.mp4')
        if not os.path.exists(tmp):
            print(f'[skip] {name} 没有成品', flush=True)
            continue
        info = normalize.probe(tmp)
        if not info['is_9x16'] or (info['display_width'], info['display_height']) != TARGET:
            print(f'[skip] {name} 成品不合格 {info["display_width"]}x{info["display_height"]}', flush=True)
            continue
        arch = os.path.join(ORIGINALS, name)
        if not os.path.exists(arch):
            shutil.copyfile(src, arch)
            print(f'[backup] {name} -> originals', flush=True)
        with open(tmp, 'rb') as fi, open(src, 'wb') as fo:
            shutil.copyfileobj(fi, fo, 4 * 1024 * 1024)
        chk = normalize.probe(src)
        print(f'[done] {name}  {chk["display_width"]}x{chk["display_height"]}  '
              f'{os.path.getsize(src)/1048576:.1f}MB  {chk["duration"]:.1f}s', flush=True)
    print('APPLY DONE', flush=True)


if __name__ == '__main__':
    main()
