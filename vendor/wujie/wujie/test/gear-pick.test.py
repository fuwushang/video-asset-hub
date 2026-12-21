"""档位择优单测（纯逻辑，不联网）
2026-11-13 用户要求横竖版各按自己的规格交付：横版素材不能被选成裁切过的竖版档，
原生合规的档要优先（免转码），没有合规档才取同方向最大档去规整。
用法：python3 test/gear-pick.test.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from direct_dl import gear_ok, aspect_kind, direction_of, pick_gear  # noqa: E402

passed = 0
failed = []


def test(name, fn):
    global passed
    try:
        fn()
        passed += 1
        print('PASS', name)
    except AssertionError as e:
        failed.append(name)
        print('FAIL', name, '→', e)


def gear(w, h, size=1000):
    return {'w': w, 'h': h, 'dir': direction_of(w, h), 'size': size, 'urls': ['u'], 'ok': gear_ok(w, h)}


def eq(a, b, msg=''):
    assert a == b, f'{msg} 期望 {b}，实际 {a}'


def t_ratio():
    eq(aspect_kind(1080, 1920), 'portrait')
    eq(aspect_kind(1920, 1080), 'landscape')
    eq(aspect_kind(1440, 1080), None)
    eq(aspect_kind(1080, 1440), None)


def t_ok():
    eq(gear_ok(720, 1280), True)
    eq(gear_ok(1440, 2560), True)
    eq(gear_ok(576, 1024), False, '竖版低于下限')
    eq(gear_ok(2160, 3840), False, '竖版超上限')
    eq(gear_ok(1280, 720), True)
    eq(gear_ok(2560, 1440), True)
    eq(gear_ok(960, 540), False, '横版低于下限')
    eq(gear_ok(3840, 2160), False, '横版 4K 超上限')
    eq(gear_ok(1080, 1080), False, '1:1 不是合规比例')


def t_portrait_best():
    chosen, ok = pick_gear([gear(720, 1280, 2000), gear(1080, 1920, 9000), gear(1080, 1920, 5000)], 'portrait')
    eq((chosen['w'], chosen['h']), (1080, 1920))
    eq(chosen['size'], 5000, '同尺寸应取体积最小')
    eq(ok, True)


def t_portrait_low():
    chosen, ok = pick_gear([gear(576, 1024, 900), gear(540, 960, 800)], 'portrait')
    eq((chosen['w'], chosen['h']), (576, 1024))
    eq(ok, False)


def t_landscape_best():
    chosen, ok = pick_gear([gear(3840, 2160, 9000), gear(1280, 720, 1500), gear(1920, 1080, 4000)], 'landscape')
    eq((chosen['w'], chosen['h']), (1920, 1080))
    eq(ok, True)


def t_landscape_no_cross():
    chosen, ok = pick_gear([gear(1080, 1920, 3000), gear(1920, 1080, 4000)], 'landscape')
    eq(chosen['dir'], 'landscape', '不能选竖版档')
    eq((chosen['w'], chosen['h']), (1920, 1080))
    eq(ok, True)


def t_landscape_4k_only():
    chosen, ok = pick_gear([gear(1080, 1920, 3000), gear(3840, 2160, 9000)], 'landscape')
    eq((chosen['w'], chosen['h']), (3840, 2160))
    eq(ok, False)


def t_empty():
    chosen, ok = pick_gear([], 'landscape')
    eq(chosen, None)
    eq(ok, False)


def t_unknown_dir():
    chosen, ok = pick_gear([gear(1080, 1920, 3000), gear(1920, 1080, 4000)], None)
    eq((chosen['w'], chosen['h']), (1080, 1920))
    eq(ok, True)


test('比例归类：9:16 / 16:9 / 其它', t_ratio)
test('合规判定：竖版区间与横版区间各自独立', t_ok)
test('竖版多档：优先 1080x1920，同尺寸取体积最小的', t_portrait_best)
test('竖版只有低清档：无合规档时取最大档，交规整', t_portrait_low)
test('横版多档：优先最接近 1920x1080 的合规档', t_landscape_best)
test('横版素材混进竖版档：不会被选走', t_landscape_no_cross)
test('横版只有 4K：无合规档，取 4K 去规整而不是竖版档', t_landscape_4k_only)
test('没有档位：返回空，让调用方退回原画', t_empty)
test('源方向未知：不方向过滤，仍能选出合规档', t_unknown_dir)

print()
print(f'{passed} 项通过' + (f'，{len(failed)} 项失败：' + ', '.join(failed) if failed else '，全部 PASS'))
sys.exit(1 if failed else 0)
