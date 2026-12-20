#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
HEC 分类与两级形容词（VLM 版）。

对已切好的视频（raw/<商品ID>/segments/<视频ID>/tags.json）跑一次模型：
  - 整片一次调用：把该视频所有切片的关键帧 + 字典 20 个标签一起喂给模型；
  - 模型只从 20 个 code 里挑（受控词表 scripts/hec_dictionary.json），输出每段
    的 HEC code + 一句"这段干了什么"的形容词；
  - 只提画面事实，HEC 归类交给仓库引擎；结果写回 tags.json 的 visual_facts / adjective。

用法：
  python scripts/hec-classify.py --product 3702703383598203225      # 指定商品
  python scripts/hec-classify.py --limit 3                           # 全场最多 3 条视频
  python scripts/hec-classify.py --product X --video Y --dry-run     # 只打印不写盘

环境变量从项目 .env 读取：DASHSCOPE_API_KEY / VLM_ENDPOINT / VLM_MODEL / VLM_ENABLE_THINKING。
"""
import os
import re
import sys
import json
import time
import base64
import argparse
import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DICT_PATH = os.path.join(ROOT, 'scripts', 'hec_dictionary.json')
ENV_PATH = os.path.join(ROOT, '.env')


def load_env():
    env = {}
    if os.path.exists(ENV_PATH):
        for line in open(ENV_PATH, encoding='utf-8'):
            line = line.strip()
            if not line or line.startswith('#') or '=' not in line:
                continue
            k, v = line.split('=', 1)
            env[k.strip()] = v.strip()
    return env


def load_dict():
    with open(DICT_PATH, encoding='utf-8') as f:
        items = json.load(f)
    return {it['code']: it for it in items}


def dict_prompt(dictionary):
    """受控词表文本：模型只能从这 20 个 code 里挑。"""
    lines = ['可选 HEC 标签（只能从中选 code，不得自造）：']
    for code in sorted(dictionary):
        it = dictionary[code]
        lines.append(f"- {code} {it['name']}｜诉求:{it['appeal']}｜{it['definition']}")
    return '\n'.join(lines)


SYSTEM_PROMPT = """你是电商短视频画面事实记录员。给你一条视频按时间顺序抽取的若干关键帧（附带每段的起止秒数），
以及每段由本地语音识别得到的口播文本。请只记录画面里"看得见的事实"，不要判断 HEC 分类、不要下结论。

对每一段输出以下字段（全部用中文，只写画面/口播里真实可见可听的内容，看不到就填空字符串或空数组）：
- visual_desc：这段画面主体是谁/什么、在做什么、有什么字幕或价格卖点，15-40 字。
- visual_action：画面里的具体动作列表，每项含 action_name（动作名）和 physical_intensity（强度：low/medium/high）；
  静态展示填 [{"action_name":"静态展示","physical_intensity":"low"}]。
- key_objects：画面里出现的关键物体名称数组（如 价签、产品、包装盒）。
- ocr：画面里可辨认的文字（价格、卖点、品牌），逐字抄录，看不到填空字符串。
- camera_movement：运镜（static/pan/zoom/handheld 等英文枚举）。
- shot_size：景别（close_up/medium_close_up/medium/wide 等英文枚举）。
- lighting_tone：光线基调（bright/neutral/warm/cool 等英文枚举）。
- is_platform_outro：是否是平台尾卡（抖音搜索框/关注引导/账号卡片占主体），true 或 false；
  普通商品购买 CTA、只有平台水印的画面填 false。
- adjective：为前端展示写一句"这段具体干了什么"的中文短描述，15-30 字。

严格输出 JSON，不要 markdown 代码块，不要解释。格式：
{"segments":[{"index":0,"visual_desc":"主播手持价签特写","visual_action":[{"action_name":"手持展示","physical_intensity":"low"}],"key_objects":["价签"],"ocr":"39元起","camera_movement":"static","shot_size":"close_up","lighting_tone":"bright","is_platform_outro":false,"adjective":"开场展示价签与到手价"}]}
segments 数量必须和输入段数一致，index 从 0 开始。"""


def build_images(segments, seg_dir):
    """返回 (image_contents, valid_segments)；缺关键帧的段跳过。"""
    contents = []
    valid = []
    for idx, seg in enumerate(segments):
        frame = seg.get('key_frame', '')
        path = os.path.join(seg_dir, frame.replace('\\', '/'))
        if not frame or not os.path.exists(path):
            print(f'  [跳过] 段 {seg.get("segment_id")} 无关键帧: {frame}', file=sys.stderr)
            continue
        with open(path, 'rb') as f:
            b64 = base64.b64encode(f.read()).decode()
        contents.append({'type': 'text', 'text': f'第 {idx} 段 {seg.get("segment_id")} '
                         f'{seg.get("start_sec", 0)}–{seg.get("end_sec", 0)}秒:'})
        asr = str(seg.get('asr') or '').strip()
        if asr:
            contents.append({'type': 'text', 'text': '本段口播（本地 ASR）: ' + asr[:400]})
        contents.append({'type': 'image_url', 'image_url': {'url': 'data:image/jpeg;base64,' + b64}})
        valid.append((idx, seg))
    return contents, valid


def call_model(env, contents):
    import requests
    url = env['VLM_ENDPOINT'].rstrip('/') + '/chat/completions'
    user_text = '请逐段记录下面关键帧里看得见的事实：'
    body = {
        'model': env['VLM_MODEL'],
        'enable_thinking': env.get('VLM_ENABLE_THINKING', 'false').lower() == 'true',
        'temperature': 0,
        'messages': [
            {'role': 'system', 'content': SYSTEM_PROMPT},
            {'role': 'user', 'content': [{'type': 'text', 'text': user_text}] + contents},
        ],
    }
    resp = requests.post(
        url,
        headers={'Authorization': 'Bearer ' + env['DASHSCOPE_API_KEY'], 'Content-Type': 'application/json'},
        json=body, timeout=180,
    )
    resp.raise_for_status()
    data = resp.json()
    text = data['choices'][0]['message']['content']
    usage = data.get('usage', {})
    # 去掉可能的 markdown 包裹
    text = re.sub(r'^```(?:json)?\s*|\s*```$', '', text.strip())
    return json.loads(text), usage


def _norm_enum(value, allowed, default):
    v = str(value or '').strip().lower()
    return v if v in allowed else default


def classify_doc(doc, tag_file, env, dictionary, dry_run=False):
    """VLM 只产出画面事实（visual_facts）与一句形容词，不判 HEC。

    HEC code 由仓库引擎消费这些事实后裁决，见 auto-segment-tag.py 的
    apply_engine_result()。返回的 doc 里每段带 visual_facts + adjective，
    顶层 visual_meta.status='done' 表示事实已就绪。
    """
    segs = doc.get('segments', [])
    seg_dir = os.path.dirname(tag_file)
    contents, valid = build_images(segs, seg_dir)
    if not valid:
        print('  [跳过] 没有任何可用关键帧', file=sys.stderr)
        return None
    result, usage = call_model(env, contents)
    preds = {int(p['index']): p for p in result.get('segments', [])}

    for idx, seg in valid:
        pred = preds.get(idx)
        if not pred:
            continue
        actions = pred.get('visual_action') or []
        if not isinstance(actions, list):
            actions = []
        norm_actions = []
        for a in actions:
            if not isinstance(a, dict):
                continue
            name = str(a.get('action_name') or '').strip()
            if not name:
                continue
            norm_actions.append({
                'action_name': name,
                'physical_intensity': _norm_enum(
                    a.get('physical_intensity'), {'low', 'medium', 'high'}, 'low'),
            })
        if not norm_actions:
            norm_actions = [{'action_name': '静态展示', 'physical_intensity': 'low'}]

        seg['visual_facts'] = {
            'shot_size': _norm_enum(pred.get('shot_size'),
                                    {'close_up', 'medium_close_up', 'medium', 'medium_wide', 'wide', 'long'},
                                    'medium_close_up'),
            'camera_movement': _norm_enum(pred.get('camera_movement'),
                                          {'static', 'pan', 'tilt', 'zoom', 'handheld', 'tracking', 'push_in', 'pull_out'},
                                          'static'),
            'visual_subject': str(pred.get('visual_desc') or '').strip() or '未识别画面主体',
            'lighting_tone': _norm_enum(pred.get('lighting_tone'),
                                        {'bright', 'neutral', 'warm', 'cool', 'dim'},
                                        'neutral'),
            'key_objects': [str(x).strip() for x in (pred.get('key_objects') or []) if str(x).strip()],
            'actions': norm_actions,
        }
        seg['adjective'] = str(pred.get('adjective') or '').strip()
        seg['is_platform_outro'] = bool(pred.get('is_platform_outro'))

    doc['visual_meta'] = {
        'status': 'done',
        'model': env['VLM_MODEL'],
        'asr_used': any(str(s.get('asr') or '').strip() for s in segs),
        'extracted_at': datetime.datetime.now().astimezone().isoformat(timespec='seconds'),
        'tokens': {'prompt': usage.get('prompt_tokens'), 'completion': usage.get('completion_tokens')},
    }
    doc.pop('hec_analysis', None)
    print(f'  视觉事实提取完成：{len(valid)} 段 | '
          f'tokens={usage.get("prompt_tokens")}+{usage.get("completion_tokens")}')

    if not dry_run:
        with open(tag_file, 'w', encoding='utf-8') as f:
            json.dump(doc, f, ensure_ascii=False, indent=2)
    return doc


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--product', help='只处理指定商品 ID')
    ap.add_argument('--video', help='只处理指定视频 ID')
    ap.add_argument('--limit', type=int, default=0, help='最多处理几条视频（全场）')
    ap.add_argument('--raw-root', default=os.path.join(os.environ.get('HUB_HDD_ROOT') or '/Volumes/HDD', 'raw'))
    ap.add_argument('--dry-run', action='store_true', help='只打印不写盘')
    ap.add_argument('--force', action='store_true', help='已分类的视频也重跑')
    args = ap.parse_args()

    env = load_env()
    for k in ('DASHSCOPE_API_KEY', 'VLM_ENDPOINT', 'VLM_MODEL'):
        if not env.get(k):
            sys.exit(f'缺少 .env 配置: {k}')
    dictionary = load_dict()

    raw = args.raw_root
    if not os.path.isdir(raw):
        sys.exit(f'外置盘目录不存在: {raw}')

    # 收集待处理 tags.json
    targets = []
    products = [args.product] if args.product else sorted(
        d for d in os.listdir(raw) if os.path.isdir(os.path.join(raw, d)) and not d.startswith('.'))
    for prod in products:
        seg_root = os.path.join(raw, prod, 'segments')
        if not os.path.isdir(seg_root):
            continue
        for vid in sorted(os.listdir(seg_root)):
            if args.video and vid != args.video:
                continue
            tf = os.path.join(seg_root, vid, 'tags.json')
            if not os.path.exists(tf):
                continue
            try:
                doc = json.load(open(tf, encoding='utf-8'))
            except Exception as e:
                print(f'[跳过] {tf}: {e}', file=sys.stderr)
                continue
            if not args.force and doc.get('hec_analysis', {}).get('status') == 'done':
                continue
            targets.append((prod, vid, tf, doc))
            if args.limit and len(targets) >= args.limit:
                break
        if args.limit and len(targets) >= args.limit:
            break

    print(f'待分类视频: {len(targets)} 条' + ('（dry-run，不写盘）' if args.dry_run else ''))
    ok = fail = 0
    for prod, vid, tf, doc in targets:
        print(f'\n[{prod}/{vid}] {len(doc.get("segments", []))} 段')
        try:
            classify_doc(doc, tf, env, dictionary, dry_run=args.dry_run)
            ok += 1
        except Exception as e:
            fail += 1
            print(f'  [失败] {type(e).__name__}: {e}', file=sys.stderr)
        time.sleep(0.3)
    print(f'\n完成: 成功 {ok} / 失败 {fail}')


if __name__ == '__main__':
    main()
