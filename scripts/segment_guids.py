#!/usr/bin/env python3
"""切片 GUID：全局唯一标识的发放、存量回填与唯一性校验。

唯一事实来源是外置盘上所有 tags.json —— 每条切片的 guid 就写在自己的
tags.json 里，跟着文件走，不依赖任何服务的内存状态或独立登记表。

发放规则（"保证全局唯一"）：
  1. 先扫描 raw/ 下全部 tags.json，收集所有已发放的 guid / video_guid；
  2. 用 uuid.uuid4() 生成候选，若已在集合中就重新生成（事实唯一，不只靠概率）；
  3. 新发的立即加入集合，保证同一批次内也不重复；
  4. --force 重跑同一视频时按 segment_id 复用旧 guid，ID 保持稳定不变。

用法：
  python segment-guids.py --backfill <raw根目录>   # 给存量 tags.json 补 guid（自动备份）
  python segment-guids.py --check    <raw根目录>   # 校验覆盖率与唯一性
"""
from __future__ import annotations

import argparse
import json
import shutil
import uuid
from pathlib import Path

GUID_FIELD = "guid"          # 每段切片的字段
VIDEO_GUID_FIELD = "video_guid"  # 整条视频（一个 tags.json）的字段


def iter_tag_files(raw_root: Path):
    if not raw_root.is_dir():
        return
    yield from (p for p in sorted(raw_root.rglob("tags.json")) if p.is_file())


def load_doc(p: Path):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None


def collect_used(raw_root: Path, *, exclude: Path | None = None) -> set[str]:
    """全部已发放的 GUID（含顶层 video_guid）。exclude 用于跳过正在覆盖的旧文件。"""
    used: set[str] = set()
    for p in iter_tag_files(raw_root):
        if exclude and p.resolve() == exclude.resolve():
            continue
        doc = load_doc(p)
        if not doc:
            continue
        vg = doc.get(VIDEO_GUID_FIELD)
        if vg:
            used.add(str(vg))
        for s in doc.get("segments") or []:
            g = s.get(GUID_FIELD)
            if g:
                used.add(str(g))
    return used


def new_guid(used: set[str]) -> str:
    """生成一个不在 used 中的 UUID v4，并立即登记。"""
    while True:
        g = str(uuid.uuid4())
        if g not in used:
            used.add(g)
            return g


def allocate(raw_root: Path, segments: list[dict], *, previous_doc: dict | None = None,
             exclude: Path | None = None) -> tuple[str, dict[str, str]]:
    """为一条视频及其所有切片分配 GUID。

    返回 (video_guid, {segment_id: guid})。
    previous_doc 是 --force 重跑时的旧 tags.json，用于按段号复用旧 ID。
    """
    used = collect_used(raw_root, exclude=exclude)
    prev = previous_doc or {}
    prev_seg = {
        str(s.get("segment_id")): str(s[GUID_FIELD])
        for s in (prev.get("segments") or []) if s.get(GUID_FIELD)
    }
    prev_video = prev.get(VIDEO_GUID_FIELD)

    video_guid = str(prev_video) if prev_video else new_guid(used)
    used.add(video_guid)

    out: dict[str, str] = {}
    for s in segments:
        sid = str(s.get("segment_id"))
        g = prev_seg.get(sid) or new_guid(used)
        used.add(g)               # 批内去重：复用旧 ID 也要占位
        out[sid] = g
    return video_guid, out


def check(raw_root: Path) -> dict:
    total = with_guid = 0
    seen: dict[str, str] = {}
    duplicates: list[tuple[str, str, str]] = []
    files = video_missing = 0
    for p in iter_tag_files(raw_root):
        doc = load_doc(p)
        if not doc:
            continue
        files += 1
        if not doc.get(VIDEO_GUID_FIELD):
            video_missing += 1
        for s in doc.get("segments") or []:
            total += 1
            g = s.get(GUID_FIELD)
            if not g:
                continue
            with_guid += 1
            g = str(g)
            if g in seen:
                duplicates.append((g, seen[g], str(p)))
            else:
                seen[g] = str(p)
    return {"files": files, "segments": total, "withGuid": with_guid,
            "missing": total - with_guid, "videoMissing": video_missing,
            "duplicates": duplicates}


def backfill(raw_root: Path, *, dry_run: bool = False) -> list[tuple[Path, int, int]]:
    """给存量 tags.json 补齐 video_guid 与每段 guid。返回 [(文件, 补段数, 补视频数)]。"""
    used = collect_used(raw_root)
    changed = []
    for p in iter_tag_files(raw_root):
        doc = load_doc(p)
        if not doc:
            continue
        segs = doc.get("segments") or []
        missing_seg = [s for s in segs if not s.get(GUID_FIELD)]
        need_video = not doc.get(VIDEO_GUID_FIELD)
        if not missing_seg and not need_video:
            continue

        # 本文件里已有的 guid 也要算进已用集合，避免新发的与同文件旧值撞
        for s in segs:
            if s.get(GUID_FIELD):
                used.add(str(s[GUID_FIELD]))
        if doc.get(VIDEO_GUID_FIELD):
            used.add(str(doc[VIDEO_GUID_FIELD]))

        if need_video:
            doc[VIDEO_GUID_FIELD] = new_guid(used)
        for s in missing_seg:
            s[GUID_FIELD] = new_guid(used)
        changed.append((p, len(missing_seg), 1 if need_video else 0))

        if not dry_run:
            backup = p.with_name(p.name + ".bak-guid")
            if not backup.exists():
                shutil.copy2(p, backup)
            p.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return changed


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw-root", required=True, help="外置盘 raw/ 根目录")
    ap.add_argument("--backfill", action="store_true", help="给存量 tags.json 补 GUID")
    ap.add_argument("--check", action="store_true", help="校验覆盖率与唯一性")
    ap.add_argument("--dry-run", action="store_true", help="配合 --backfill：只预览不写入")
    args = ap.parse_args()
    root = Path(args.raw_root).resolve()

    if args.backfill:
        changed = backfill(root, dry_run=args.dry_run)
        print(f"{'[预览] ' if args.dry_run else ''}需补 {len(changed)} 个文件：")
        for p, ns, nv in changed:
            print(f"  {p}  补段 {ns}  补视频 {nv}")
        if not args.dry_run and changed:
            print("已写入；原文件备份为同目录 *.bak-guid")

    result = check(root)
    print(f"\n校验：tags.json {result['files']} 个，切片 {result['segments']} 段，"
          f"有 GUID {result['withGuid']} 段，缺失 {result['missing']} 段；"
          f"视频 GUID 缺失 {result['videoMissing']} 个；"
          f"GUID 重复 {len(result['duplicates'])} 处")
    for g, a, b in result["duplicates"][:10]:
        print(f"  ! {g}  {a}  <->  {b}")
    if not args.backfill and not args.check:
        ap.print_help()
    ok = (result["missing"] == 0 and result["videoMissing"] == 0 and not result["duplicates"])
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
