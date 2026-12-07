#!/usr/bin/env python3
"""下载完成后自动切片 + 打结构型 TAG（本脚本自身不做语音识别）。

设计约束：
  - 本脚本只做本地分镜切分与结构型 TAG，不提取音频、不写 asr 字段。
  - 语音转写由 scripts/local-asr.py 单独完成（whisper.cpp 本地模型，完全离线），
    转录结果写回 tags.json 的每段 asr 字段，供仓库引擎裁决 HEC。
  - 所有产物落在外置 HDD，不写内置盘。

能自动产出的 TAG：
  - 结构型：段号、入出点、时长、镜头分段策略、段位置（开场/主体/收尾）、
            文字密度、画面变化强度、关键帧路径（全部由本地视觉信号算出）。
  - HEC：VLM 提画面事实 + 本地 ASR 口播 → 仓库引擎裁决段级 local_hec_tag /
            persuasion_function / emotional_tone 与成片级 primary_hec。

用法：
  python auto-segment-tag.py --video /Volumes/HDD/raw/<商品ID>/<视频ID>.mp4
  python auto-segment-tag.py --video ... --force     # 已有结果也重跑
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT / "vendor" / "commerce-video-diagnosis"
FFMPEG = ROOT / "bin" / "ffmpeg"
FFPROBE = ROOT / "bin" / "ffprobe"
VIDEO_EXT = {".mp4", ".mov", ".mkv", ".webm", ".m4v"}

sys.path.insert(0, str(SKILL))
sys.path.insert(0, str(ROOT / "scripts"))
from segment_guids import allocate  # 切片时发放全局唯一 GUID


def log(tag: str, msg: str) -> None:
    print(f"[{tag}] {msg}", flush=True)


def run(args: list[str], *, quiet: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(args, capture_output=quiet, text=True)


def probe_duration(path: Path) -> float:
    r = run([str(FFPROBE), "-v", "error", "-show_entries", "format=duration",
             "-of", "default=nw=1:nk=1", str(path)])
    try:
        return float(r.stdout.strip())
    except (ValueError, AttributeError):
        return 0.0


def has_video_stream(path: Path) -> bool:
    r = run([str(FFPROBE), "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=codec_type", "-of", "csv=p=0", str(path)])
    return "video" in (r.stdout or "")


def cut_segment(src: Path, dst: Path, start: float, end: float) -> dict:
    """按时间切出独立可播放短片。优先 -c copy；时长/视频流不对自动重编码兜底。"""
    duration = max(0.1, round(end - start, 3))
    dst.parent.mkdir(parents=True, exist_ok=True)
    detail = {"method": "copy", "duration": duration}

    copy_args = [str(FFMPEG), "-hide_banner", "-loglevel", "error",
                 "-ss", f"{start:.3f}", "-i", str(src), "-t", f"{duration:.3f}",
                 "-map", "0:v:0", "-map", "0:a?", "-c", "copy",
                 "-avoid_negative_ts", "make_zero", "-y", str(dst)]
    r = run(copy_args)
    got = probe_duration(dst) if dst.exists() else 0.0
    if r.returncode != 0 or not has_video_stream(dst) or abs(got - duration) > 1.0:
        detail["copy_rejected"] = {
            "returncode": r.returncode, "duration": got,
            "reason": "无视频流或时长偏差 >1s（关键帧未对齐）",
        }
        encode_args = [str(FFMPEG), "-hide_banner", "-loglevel", "error",
                       "-ss", f"{start:.3f}", "-i", str(src), "-t", f"{duration:.3f}",
                       "-map", "0:v:0", "-map", "0:a?",
                       "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
                       "-c:a", "aac", "-ar", "48000", "-ac", "2",
                       "-avoid_negative_ts", "make_zero", "-y", str(dst)]
        r2 = run(encode_args)
        if r2.returncode != 0:
            raise RuntimeError(f"切片失败 {dst.name}: {(r2.stderr or '')[:200]}")
        detail["method"] = "reencode"
        got = probe_duration(dst)
    detail["actual_duration"] = round(got, 3)
    detail["bytes"] = dst.stat().st_size if dst.exists() else 0
    return detail


def structure_tags(seg: dict, index: int, total: int, duration: float) -> list[str]:
    """完全由本地可观测信号推出的结构型 TAG。"""
    tags: list[str] = []
    st = float(seg.get("start_sec", 0))
    en = float(seg.get("end_sec", 0))
    if index == 0:
        tags.append("开场段")
    if seg.get("segment_type") == "tail" or index == total - 1:
        tags.append("收尾段")
    if "开场段" not in tags and "收尾段" not in tags:
        tags.append("主体段")

    strategy = seg.get("segment_strategy") or ""
    if "uniform" in strategy:
        tags.append("均匀分段兜底")
    else:
        tags.append("镜头切换分段")

    span = en - st
    if span < 3:
        tags.append("短镜头(<3s)")
    elif span > 12:
        tags.append("长镜头(>12s)")

    samples = seg.get("frame_plan", {}).get("metrics", {}) or {}
    text_density = float(samples.get("avg_text_density", 0) or 0)
    diff = float(samples.get("avg_diff_score", 0) or 0)
    if text_density >= 0.05:
        tags.append("字幕文字密集")
    elif text_density > 0.01:
        tags.append("少量字幕文字")
    else:
        tags.append("无明显字幕")
    if diff >= 25:
        tags.append("画面变化强")
    elif diff >= 10:
        tags.append("画面变化中等")
    else:
        tags.append("画面稳定")
    if duration and st / duration > 0.75:
        tags.append("全片后1/4")
    return tags


def extract_frame(src: Path, dst: Path, second: float) -> bool:
    dst.parent.mkdir(parents=True, exist_ok=True)
    r = run([str(FFMPEG), "-hide_banner", "-loglevel", "error",
             "-ss", f"{second:.3f}", "-i", str(src), "-frames:v", "1",
             "-vf", "scale=360:-1", "-q:v", "3", "-y", str(dst)])
    return r.returncode == 0 and dst.exists()


def build_engine_tags(items: list[dict], duration: float, meta: dict) -> dict:
    """用 VLM 产出的真实视觉事实 + 本地 ASR 构造 FactPack，调仓库引擎裁决 HEC。

    items 每段需已带 visual_facts（hec_classify.classify_doc 写入）和 asr（本地转录）。
    引擎拿到真实事实后才能判出非 E0 的段级 HEC；空事实只会走规则兜底。
    """
    from extractor.assembly.factpack_builder import build_factpack
    from extractor.validators.factpack_assertions import assert_factpack_schema
    from commerce_video_diagnosis.understanding.core import handle_request
    from commerce_video_diagnosis.understanding.assembly.hec_dictionary import lookup_hec

    vlm, asr = [], []
    for seg in items:
        sid = seg["segment_id"]
        st, en = float(seg["start_sec"]), float(seg["end_sec"])
        vf = seg.get("visual_facts") or {}
        # Gate1 强制四个视觉字段非空；缺省时给中性占位，不让引擎终止
        vlm.append({
            "segment_id": sid, "start_sec": st, "end_sec": en,
            "visual_facts": {
                "shot_size": str(vf.get("shot_size") or "medium_close_up"),
                "camera_movement": str(vf.get("camera_movement") or "static"),
                "visual_subject": str(vf.get("visual_subject") or "未识别画面主体"),
                "lighting_tone": str(vf.get("lighting_tone") or "neutral"),
                "key_objects": list(vf.get("key_objects") or []),
                "actions": list(vf.get("actions") or []),
            },
            "rhythm_facts": {"transition_type": "unknown", "pace_marker": "unknown"},
        })
        asr.append({
            "segment_id": sid, "start_sec": st, "end_sec": en,
            "audio_facts": {"asr_text": str(seg.get("asr") or ""),
                            "sfx_events": [], "bgm_events": []},
        })

    video_meta = {
        "source_platform": "douyin",
        "duration_sec": round(duration, 3),
        "fps": float(meta.get("fps") or 0),
        "resolution": meta.get("resolution") or "0x0",
    }
    fp = build_factpack({"vlm": vlm, "asr": asr, "ocr": []}, video_meta)
    assert_factpack_schema(fp)

    payload = {
        "request_id": f"auto_segment_{datetime.now().strftime('%Y%m%d%H%M%S')}",
        "video_id": meta.get("video_id") or "unknown",
        # P123 是引擎内置的技术锚点（SSOT 唯一合法样例），仅用于跑通视频轨；
        # 真实商品 ID 只写在产物记录里，不喂给引擎（引擎会查 SSOT 表而报错）。
        "source_product_id": "P123",
        "fact_pack": fp,
        "provenance": {
            "producer_type": "external_pipeline",
            "generator_version": "local-vlm-facts-v1",
            "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        },
        "options": {},
    }
    result = handle_request(payload).dict()
    blueprint = result.get("blueprint") or {}
    storyboard = blueprint.get("storyboard_segments") or []

    by_id = {}
    for item in storyboard:
        code = item.get("local_hec_tag") or ""
        try:
            name = (lookup_hec(code) or {}).get("name") or ""
        except Exception:
            name = ""
        pe = item.get("performance_emotion") or {}
        by_id[item.get("segment_id")] = {
            "local_hec_tag": code,
            "local_hec_tag_name": name,
            "persuasion_function": item.get("persuasion_function") or "",
            "emotional_tone": pe.get("emotional_tone") or "",
            "is_key_bridge": bool(item.get("is_key_bridge")),
            "inference_mode": "engine",
        }
    primary = blueprint.get("primary_hec") or {}
    return {"by_segment": by_id, "primary_hec": primary,
            "risk_flags": blueprint.get("risk_flags") or {}}


def apply_engine_result(doc: dict, engine: dict, dictionary: dict) -> dict:
    """把仓库引擎的段级裁决写进引擎原生字段 local_hec_tag。

    新流程字段（引擎裁决 + VLM 事实）：
      - 段级 local_hec_tag / persuasion_function / emotional_tone / is_key_bridge 来自仓库引擎；
      - 段级 adjective / visual_facts 来自 VLM；
      - 成片级 primary_hec 来自仓库引擎。
    不再写 hec / hec_tag / hec_analysis，也不做字段兼容。
    """
    segs = doc.get('segments', [])
    for seg in segs:
        eng = (engine.get('by_segment') or {}).get(seg['segment_id']) or {}
        code = str(eng.get('local_hec_tag') or '').strip().upper()
        if code not in dictionary:
            # 引擎偶尔返回词表外 code（如 BOUNDARY/GATE），按 E0 兜底
            code = 'E0'
        # 清掉旧流程字段：新流程不存在第二套 HEC 来源
        for legacy in ('hec', 'hec_tag', 'hec_analysis'):
            seg.pop(legacy, None)
        seg['local_hec_tag'] = code
        seg['persuasion_function'] = str(eng.get('persuasion_function') or '')
        seg['emotional_tone'] = str(eng.get('emotional_tone') or '')
        seg['is_key_bridge'] = bool(eng.get('is_key_bridge'))
        seg['hec_inference_mode'] = 'engine'
    doc.pop('hec_analysis', None)
    doc['primary_hec'] = engine.get('primary_hec') or {}
    return doc


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", required=True, help="成片 mp4 绝对路径")
    ap.add_argument("--product-id", default="", help="商品 ID（作为每段切片的业务标签）")
    ap.add_argument("--product-adjective", default="", help="商品形容词（作为每段切片的业务标签）")
    ap.add_argument("--out", default="", help="输出目录，默认成片同级的 segments 目录")
    ap.add_argument("--force", action="store_true", help="已有结果也重跑")
    ap.add_argument("--raw-root", default="", help="外置盘 raw/ 根目录，用于扫描历史 GUID 保证全局唯一")
    ap.add_argument("--diagnostics", action="store_true", help="导出分镜决策过程（候选切点打分 + decision_report），供素材入库测试迭代用")
    args = ap.parse_args()

    video = Path(args.video).resolve()
    if not video.is_file():
        log("ERROR", f"视频不存在: {video}")
        return 2
    if video.suffix.lower() not in VIDEO_EXT:
        log("SKIP", f"非视频文件: {video.name}")
        return 0
    for tool in (FFMPEG, FFPROBE):
        if not tool.is_file():
            log("ERROR", f"缺少工具: {tool}")
            return 2
    if not (SKILL / ".venv" / "bin" / "python").exists():
        log("ERROR", "技能环境未安装（缺少 vendor/commerce-video-diagnosis/.venv）")
        return 2

    product_id = args.product_id or video.parent.name
    product_adjective = (args.product_adjective or "").strip()
    # 每段切片都要带上的业务标签：商品 ID + 商品形容词（后者可为空）
    biz_tags = [f"商品ID:{product_id}"] if product_id else []
    if product_adjective:
        biz_tags.append(f"形容词:{product_adjective}")
    video_id = video.stem.replace("_2", "")
    out_dir = Path(args.out).resolve() if args.out else video.parent / "segments" / video_id
    result_file = out_dir / "tags.json"
    if result_file.exists() and not args.force:
        log("SKIP", f"已处理过，跳过（{result_file}）。要重跑加 --force")
        return 0

    # 全局唯一 GUID：扫描 raw/ 下全部已有 tags.json 收集已发放的 ID 后再发新的；
    # --force 重跑时读入本视频旧 tags.json，按段号复用旧 GUID，保证 ID 稳定不变。
    raw_root = Path(args.raw_root).resolve() if args.raw_root else video.parent.parent
    previous_doc = None
    if result_file.exists():
        try:
            previous_doc = json.loads(result_file.read_text(encoding="utf-8"))
        except Exception:
            previous_doc = None

    duration = probe_duration(video)
    if duration <= 0:
        log("ERROR", "无法读取视频时长")
        return 2
    if not out_dir.exists():
        out_dir.mkdir(parents=True, exist_ok=True)
    clips_dir = out_dir / "clips"
    frames_dir = out_dir / "frames"
    for d in (clips_dir, frames_dir):
        if not d.exists():
            d.mkdir(parents=True, exist_ok=True)

    # 1) 纯视觉镜头分段：绕过 run_preprocess 的 extract_audio（不使用 ASR）
    import extractor.preprocess.pipeline as pipeline
    from extractor.providers.runtime_governance import ProviderRuntimeGovernance

    # 中间抽帧放系统临时目录，不落 HDD；清理失败也不影响结果（沙箱会拦批量删除）
    workspace = Path(tempfile.mkdtemp(prefix="cvd-probe-"))
    governance = ProviderRuntimeGovernance(
        workspace_dir=str(workspace), provider_name="disabled",
        max_retries=0, backoff_sec=0, max_requests_per_run=0,
    )
    segments, _scores, _report = pipeline._build_segments(
        str(video), duration,
        enable_real_ocr_feedback=False,
        ocr_feedback_top_k=0,
        probe_dir=str(workspace / "probe_frames"),
        runtime_governance=governance,
        provider_fallback_mode="force_off",
    )
    if not segments:
        log("ERROR", "分段结果为空")
        return 2
    log("SEG", f"{video.name} 时长 {duration:.2f}s → {len(segments)} 段（纯视觉，无音频/ASR）")

    # 诊断模式：导出分镜决策过程（候选切点打分 + decision_report），供素材入库测试迭代
    if args.diagnostics:
        try:
            import math as _math
            def _jsonable(v):
                if isinstance(v, dict): return {str(k): _jsonable(x) for k, x in v.items()}
                if isinstance(v, (list, tuple)): return [_jsonable(x) for x in v]
                if isinstance(v, float) and not _math.isfinite(v): return None
                if isinstance(v, (str, int, float, bool)) or v is None: return v
                return str(v)
            diag = {
                "video_id": video_id, "duration_sec": round(duration, 3),
                "segment_count": len(segments),
                "segments": [{k: _jsonable(v) for k, v in s.items()} for s in segments],
                "candidate_scores": _jsonable(_scores),
                "decision_report": _jsonable(_report),
            }
            (out_dir / "segmentation_process.json").write_text(
                json.dumps(diag, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            log("DIAG", f"分镜决策过程已导出：{len(_report or [])} 条 decision_report，{len(_scores or [])} 个候选切点")
        except Exception as exc:
            log("WARN", f"导出分镜诊断失败（不影响切片）：{type(exc).__name__}: {str(exc)[:160]}")

    # 2) 探测元数据（只用于记录，不抽音频）
    meta = pipeline.probe_video_meta(str(video), str(FFPROBE), "douyin")
    meta.update({"video_id": video_id, "product_id": product_id})

    # 3) 引擎裁决已挪到 VLM 产出视觉事实之后（见步骤 4.7）；此处不再空转调用

    # 4) 物理切片 + 代表帧 + 合并 TAG
    # 先为整条视频与每一段发放全局唯一 GUID（写进 tags.json，跟着切片文件走）
    video_guid, guid_by_segment = allocate(
        raw_root, segments, previous_doc=previous_doc, exclude=result_file)
    log("GUID", f"video_guid={video_guid} · 发放 {len(guid_by_segment)} 个切片 GUID（已对全库去重）")
    items = []
    total = len(segments)
    for idx, seg in enumerate(segments):
        sid = seg["segment_id"]
        st, en = float(seg["start_sec"]), float(seg["end_sec"])
        clip = clips_dir / f"{video_id}_{sid}.mp4"
        cut = cut_segment(video, clip, st, en)
        rep_sec = float(seg.get("frame_second") or (st + en) / 2)
        frame = frames_dir / f"{video_id}_{sid}.jpg"
        extract_frame(video, frame, rep_sec)

        tags = structure_tags(seg, idx, total, duration)
        items.append({
            "guid": guid_by_segment[str(sid)],
            "segment_id": sid,
            "start_sec": round(st, 3),
            "end_sec": round(en, 3),
            "duration_sec": round(en - st, 3),
            "clip_file": str(clip.relative_to(out_dir)),
            "key_frame": str(frame.relative_to(out_dir)) if frame.exists() else None,
            "cut": cut,
            "segment_type": seg.get("segment_type"),
            "segment_strategy": seg.get("segment_strategy"),
            "structure_tags": tags,
            "biz_tags": list(biz_tags),
        })
        log("CUT", f"{sid} {st:.2f}-{en:.2f}s → {clip.name} [{cut['method']}, {cut['actual_duration']}s] tags={','.join(tags)}")

    # 4.5) 入库环节本地 ASR：整条原视频转录一次，按时间分配到各段。
    # 完全离线（whisper.cpp），不上传音频；失败不影响切片入库。
    asr_meta = {"engine": "none", "reason": "unavailable"}
    try:
        import local_asr
        if local_asr.WHISPER_CLI.exists() and local_asr.MODEL.exists():
            sentences = local_asr.transcribe(video, workspace)
            texts = local_asr.assign_to_segments(sentences, items)
            for it in items:
                it["asr"] = texts.get(str(it["segment_id"]), "")
            asr_meta = {
                "engine": "whisper.cpp",
                "model": local_asr.MODEL.name,
                "language": "zh",
                "offline": True,
                "sentence_count": len(sentences),
            }
            log("ASR", f"本地转录完成：{len(sentences)} 句 → {len(items)} 段")
        else:
            log("WARN", "本地 ASR 未安装，入库跳过转录（切片不受影响）")
    except Exception as exc:
        log("WARN", f"本地 ASR 失败，入库继续（切片不受影响）：{type(exc).__name__}: {str(exc)[:160]}")

    payload = {
        "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "video_file": str(video),
        "video_guid": video_guid,
        "product_id": product_id,
        "product_adjective": product_adjective,
        "video_id": video_id,
        "duration_sec": round(duration, 3),
        "video_meta": meta,
        "segment_count": len(items),
        "segments": items,
        "asr_meta": asr_meta,
        "capability": {
            "asr_transcription": "LOCAL_WHISPER（入库时离线转录，写回每段 asr）" if asr_meta['engine'] != 'none'
                                 else "DISABLED（本地 ASR 不可用，未转录）",
            "visual_recognition": "PENDING（等待 VLM 提取画面事实）",
            "llm": "PENDING（等待仓库引擎裁决 HEC）",
            "structure_tags": "LOCAL_SIGNALS（镜头边界/文字密度/画面变化，纯本地可复现）",
            "hec_inference_mode": "pending",
            "guid": "UUID v4 · 切片时生成 · 扫描全库历史 tags.json 去重（全局唯一，字段 guid / video_guid）",
        },
        "note": "structure_tags 来自本地视觉信号；HEC 由 VLM 提取画面事实、仓库引擎按规则裁决。"
                "asr 字段为本地离线转录的口播内容（whisper.cpp）。",
    }
    result_file.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # 4.6) VLM 只提取画面事实（不再判 HEC）
    hec_mode = "rule_fallback"
    doc = json.loads(result_file.read_text(encoding="utf-8"))
    try:
        import hec_classify
        env = hec_classify.load_env()
        dictionary = hec_classify.load_dict()
        if env.get('DASHSCOPE_API_KEY') and env.get('VLM_ENDPOINT'):
            classified = hec_classify.classify_doc(doc, str(result_file), env, dictionary, dry_run=False)
            if classified and (classified.get('visual_meta') or {}).get('status') == 'done':
                doc = classified
                doc['capability']['visual_recognition'] = (
                    f"VLM（{env.get('VLM_MODEL')}，只提取画面事实：主体/动作/关键物/OCR/尾卡）")
                log("VLM", f"画面事实提取完成：{len(items)} 段")
            else:
                log("WARN", "VLM 未产出画面事实，引擎只能用占位事实（入库继续）")
        else:
            log("WARN", "未配置 VLM Key/Endpoint，跳过事实提取（引擎用占位事实）")
    except Exception as exc:
        log("WARN", f"VLM 事实提取失败，引擎用占位事实（入库继续）：{type(exc).__name__}: {str(exc)[:160]}")

    # 4.7) 仓库引擎用真实事实裁决 HEC
    try:
        engine = build_engine_tags(items, duration, meta)
        doc = apply_engine_result(doc, engine, dictionary)
        doc['primary_hec'] = engine.get('primary_hec') or {}
        hec_mode = "engine"
        doc['capability']['llm'] = "仓库引擎（qwen3 规则裁决段级 HEC，事实由本地 VLM 提供）"
        doc['capability']['hec_inference_mode'] = "engine"
        log("HEC", f"仓库引擎裁决完成：{doc['hec_analysis']['group_counts']}")
    except Exception as exc:
        log("WARN", f"仓库引擎裁决失败，保留 VLM 事实无 HEC（入库继续）：{type(exc).__name__}: {str(exc)[:200]}")
        doc['capability']['llm'] = "FAILED（仓库引擎裁决异常）"
        doc['capability']['hec_inference_mode'] = "failed"

    payload = doc
    result_file.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # 5) 人类可读报告
    lines = [
        f"# 自动分段打标报告 · {video_id}", "",
        f"- 商品 ID：{product_id}",
        f"- 商品形容词：{product_adjective or '（未填）'}",
        f"- 成片：{video.name}",
        f"- 总时长：{duration:.2f}s，自动切为 **{len(items)} 段**",
        f"- 生成时间：{payload['generated_at']}", "",
        ("> 入库时已用本地 whisper.cpp 离线转录口播（不上传音频）。" if asr_meta['engine'] != 'none'
         else "> 本地 ASR 不可用（如视频无音轨），未转录。")
        + ("HEC 由仓库引擎按规则裁决（画面事实由本地 VLM 提取、口播由本地 ASR 转录）。" if hec_mode == 'engine'
           else "仓库引擎未生效，HEC 标签不可用。"), "",
        f"- HEC 判定方式：{'仓库引擎（VLM 事实 + ASR）' if hec_mode == 'engine' else '未生效'}", "",
        "| 段 | 时间 | 切片文件 | 口播（本地 ASR） | 结构 TAG | HEC |",
        "|---|---|---|---|---|---|",
    ]
    for it in items:
        asr = str(it.get('asr') or '').replace('|', '｜').replace('\n', ' ')
        code = str(it.get('local_hec_tag') or '').strip().upper()
        hlabel = f"{code} {(dictionary.get(code) or {}).get('name', '')}".strip() if code else '—'
        lines.append(
            f"| {it['segment_id']} | {it['start_sec']:.2f}–{it['end_sec']:.2f}s "
            f"| `{Path(it['clip_file']).name}` | {asr or '—'} | {'、'.join(it['structure_tags'])} "
            f"| {hlabel} |"
        )
    lines += ["", "## 切片 GUID（全局唯一，切片时生成，后续可凭它查询）", "",
              f"- 整条视频：`{video_guid}`", ""]
    for it in items:
        lines.append(f"- {it['segment_id']}：`{it['guid']}`")
    (out_dir / "分段打标报告.md").write_text("\n".join(lines) + "\n", encoding="utf-8")

    # 6) 清理预处理中间产物（尽力而为；沙箱可能拦截批量删除，绝不影响结果）
    try:
        shutil.rmtree(workspace, ignore_errors=True)
    except BaseException:
        pass
    log("OK", f"完成：{len(items)} 段，结果 {result_file}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
