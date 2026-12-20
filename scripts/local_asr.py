#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地 ASR：用项目内 whisper.cpp 对已切好的视频做离线转录，写回 tags.json 的每段 asr 字段。

完全离线，不上传音频、不调用任何云端接口、不需要系统语音识别授权。
模型下载一次后放在 vendor/whisper.cpp/models/ggml-base.bin（约 141MB）。

做法：对整条原视频做一次转录（比逐段调用更准也更快），再按每段的起止秒数
把带时间戳的句子分配到各段；段落文本供后续 HEC 分类结合画面一起判断。

用法：
  python scripts/local-asr.py --product 3702703383598203225
  python scripts/local-asr.py --product X --video Y --force
  python scripts/local-asr.py --limit 3
  python scripts/local-asr.py --clip /path/to/SEG01.mp4      # 只打印单段转录，不写盘
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WHISPER_DIR = ROOT / "vendor" / "whisper.cpp"
WHISPER_CLI = WHISPER_DIR / "build" / "bin" / "whisper-cli"
MODEL = WHISPER_DIR / "models" / "ggml-base.bin"
FFMPEG = ROOT / "bin" / "ffmpeg"
HDD_ROOT = Path(os.environ.get("HUB_HDD_ROOT") or "/Volumes/HDD")
HDD_RAW = HDD_ROOT / "raw"
VIDEO_EXT = {".mp4", ".mov", ".mkv", ".webm", ".m4v"}


def log(tag: str, msg: str) -> None:
    print(f"[{tag}] {msg}", flush=True)


def check_runtime() -> bool:
    if not WHISPER_CLI.exists():
        log("ERROR", f"缺少 whisper-cli: {WHISPER_CLI}")
        return False
    if not MODEL.exists():
        log("ERROR", f"缺少本地模型: {MODEL}")
        return False
    if not FFMPEG.exists():
        log("ERROR", f"缺少 ffmpeg: {FFMPEG}")
        return False
    return True


def to_wav(src: Path, dst: Path) -> None:
    r = subprocess.run(
        [str(FFMPEG), "-hide_banner", "-loglevel", "error", "-i", str(src),
         "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-y", str(dst)],
        capture_output=True, text=True,
    )
    if r.returncode != 0:
        raise RuntimeError(f"ffmpeg 提取音频失败: {(r.stderr or '')[:300]}")


def ts_to_seconds(value: object) -> float:
    if isinstance(value, (int, float)):
        return float(value)
    s = str(value).strip().replace(",", ".")
    parts = s.split(":")
    try:
        if len(parts) == 3:
            return float(parts[0]) * 3600 + float(parts[1]) * 60 + float(parts[2])
        if len(parts) == 2:
            return float(parts[0]) * 60 + float(parts[1])
        return float(s)
    except ValueError:
        return 0.0


def parse_whisper_json(json_file: Path) -> list[dict]:
    """兼容 whisper.cpp 新旧输出格式，返回 [{start, end, text}, ...]。"""
    data = json.loads(json_file.read_text(encoding="utf-8"))
    rows = data.get("transcription") or data.get("segments") or []
    if not rows and isinstance(data.get("result"), dict):
        rows = data["result"].get("transcription") or []
    out = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        stamps = row.get("timestamps") or {}
        if isinstance(stamps, dict):
            start = ts_to_seconds(stamps.get("from", stamps.get("start", 0)))
            end = ts_to_seconds(stamps.get("to", stamps.get("end", 0)))
        else:
            start = ts_to_seconds(row.get("start", 0))
            end = ts_to_seconds(row.get("end", 0))
        text = re.sub(r"\s+", " ", str(row.get("text", ""))).strip()
        if text:
            out.append({"start": round(start, 3), "end": round(end, 3), "text": text})
    return out


def transcribe(src: Path, workdir: Path) -> list[dict]:
    """对单个音视频做本地转录，返回带时间戳的句子。"""
    wav = workdir / "audio.wav"
    to_wav(src, wav)
    prefix = workdir / "asr"
    cmd = [
        str(WHISPER_CLI), "-m", str(MODEL), "-f", str(wav),
        "-l", "zh", "-oj", "-of", str(prefix), "--no-prints",
    ]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
    json_file = Path(str(prefix) + ".json")
    if r.returncode != 0 or not json_file.exists():
        raise RuntimeError(f"whisper 转录失败: {(r.stderr or '')[-400:]}")
    return parse_whisper_json(json_file)


def assign_to_segments(sentences: list[dict], segments: list[dict]) -> dict[str, str]:
    """按句子中点把转录结果分配到切片；跨界的句子归重叠更多的人。"""
    result: dict[str, str] = {str(s.get("segment_id", "")): "" for s in segments}
    for sentence in sentences:
        mid = (sentence["start"] + sentence["end"]) / 2
        best_id, best_overlap = "", 0.0
        for seg in segments:
            start = float(seg.get("start_sec", 0))
            end = float(seg.get("end_sec", 0))
            if end <= start:
                continue
            overlap = min(sentence["end"], end) - max(sentence["start"], start)
            if overlap > best_overlap:
                best_id, best_overlap = str(seg.get("segment_id", "")), overlap
        if not best_id and segments:
            # 区间外但时间最近的句子也归到最近的段
            nearest = min(segments, key=lambda s: abs((float(s.get("start_sec", 0)) + float(s.get("end_sec", 0))) / 2 - mid))
            best_id = str(nearest.get("segment_id", ""))
        if best_id and best_id in result:
            result[best_id] = (result[best_id] + " " + sentence["text"]).strip()
    return result


def find_tag_files(product: str | None, video: str | None, limit: int) -> list[Path]:
    if product and video:
        p = HDD_RAW / product / "segments" / video / "tags.json"
        return [p] if p.exists() else []
    if product:
        return sorted((HDD_RAW / product / "segments").glob("*/tags.json"))
    files = sorted(HDD_RAW.glob("*/segments/*/tags.json"))
    return files[:limit] if limit else files


def process_tag_file(path: Path, force: bool) -> None:
    doc = json.loads(path.read_text(encoding="utf-8"))
    segments = doc.get("segments") or []
    if not segments:
        log("SKIP", f"{path.parent.name} 无切片")
        return
    if not force and all(s.get("asr") for s in segments):
        log("SKIP", f"{path.parent.name} 已有转录，加 --force 才重跑")
        return

    video_file = Path(str(doc.get("video_file", "")))
    if not video_file.exists():
        candidate = HDD_RAW / str(doc.get("product_id", "")) / f"{doc.get('video_id', '')}.mp4"
        video_file = candidate if candidate.exists() else video_file
    if not video_file.exists():
        log("SKIP", f"{path.parent.name} 找不到原视频 {video_file}")
        return

    with tempfile.TemporaryDirectory(prefix="local-asr-") as tmp:
        workdir = Path(tmp)
        log("ASR", f"转录 {video_file.name}（本地模型，离线）")
        sentences = transcribe(video_file, workdir)
        texts = assign_to_segments(sentences, segments)

    for seg in segments:
        sid = str(seg.get("segment_id", ""))
        text = texts.get(sid, "")
        if text or force:
            seg["asr"] = text
    doc["asr_meta"] = {
        "engine": "whisper.cpp",
        "model": MODEL.name,
        "language": "zh",
        "offline": True,
        "sentence_count": len(sentences),
    }
    tmp_out = path.with_name("tags.json.asr-tmp")
    tmp_out.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp_out, path)
    filled = sum(1 for s in segments if s.get("asr"))
    log("OK", f"{path.parent.name}: {filled}/{len(segments)} 段有转录，共 {len(sentences)} 句")


def main() -> int:
    ap = argparse.ArgumentParser(description="本地离线 ASR，写回切片 tags.json 的 asr 字段")
    ap.add_argument("--product", help="商品 ID")
    ap.add_argument("--video", help="视频 ID（需配合 --product）")
    ap.add_argument("--limit", type=int, default=0, help="最多处理多少条视频，0=全部")
    ap.add_argument("--force", action="store_true", help="已有转录也重跑")
    ap.add_argument("--clip", help="只转录单个切片并打印文本，不写盘")
    args = ap.parse_args()

    if not check_runtime():
        return 2
    if args.clip:
        with tempfile.TemporaryDirectory(prefix="local-asr-") as tmp:
            rows = transcribe(Path(args.clip), Path(tmp))
        print(json.dumps(rows, ensure_ascii=False, indent=2))
        return 0

    files = find_tag_files(args.product, args.video, args.limit)
    if not files:
        log("ERROR", "没有找到匹配的 tags.json")
        return 1
    for path in files:
        try:
            process_tag_file(path, args.force)
        except Exception as exc:  # 单条失败不影响其他视频
            log("ERROR", f"{path.parent.name}: {exc}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
