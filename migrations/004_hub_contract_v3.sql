-- hub-contract-v3.0 正式落库表（内容库第二层，正式方案 B）
-- 对应契约对象：video / clips[] / visual_spans[] / semantic_groups[]
-- 幂等策略：按 (source_video_id, tag_rev) 多版本留痕，查询默认取最新 tag_rev。
-- 本文件全部用 CREATE ... IF NOT EXISTS，可重复执行。

-- ① 作品级：一条子作品 = 一条 hub_video，同一作品不同 tag_rev 保留多版
CREATE TABLE IF NOT EXISTS hub_video (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  source_video_id           TEXT NOT NULL,
  tag_rev                   TEXT NOT NULL,
  sub_video_id              TEXT,
  parent_source_fingerprint TEXT,
  source_fingerprint        TEXT,
  parent_start_sec          REAL,
  parent_end_sec            REAL,
  time_offset_sec           REAL,
  duration_sec              REAL,
  time_base                 TEXT,
  reuse_file_path           TEXT,
  file_path                 TEXT,
  download_url              TEXT,
  media_mode                TEXT,
  full_asr_text             TEXT,
  audio_profile             TEXT,
  audio_profile_status      TEXT,
  pinned_top_copy           TEXT,   -- JSON 数组
  ocr_status                TEXT,
  content_route             TEXT,
  hec_applicable            INTEGER,
  structure_status          TEXT,
  structure_sequence        TEXT,   -- JSON 数组
  content_structure_summary TEXT,
  diagnosis_record_id       TEXT,
  -- 静音版权校验结果（红线：reuse_file_path 必须零音频轨）
  media_verified            INTEGER NOT NULL DEFAULT 0,
  media_verify_detail       TEXT,
  imported_at               TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(source_video_id, tag_rev)
);
CREATE INDEX IF NOT EXISTS idx_hub_video_source ON hub_video(source_video_id);
CREATE INDEX IF NOT EXISTS idx_hub_video_route  ON hub_video(content_route);

-- ② 物理切片：与 hub_video 为 N:1，按 version 内的 clip_id 唯一
CREATE TABLE IF NOT EXISTS hub_clip (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id              INTEGER NOT NULL REFERENCES hub_video(id) ON DELETE CASCADE,
  clip_id               TEXT NOT NULL,
  segment_id            TEXT,
  clip_part             INTEGER,
  sub_video_id          TEXT,
  source_video_id       TEXT,
  parent_source_fingerprint TEXT,
  source_fingerprint    TEXT,
  parent_start_sec      REAL,
  parent_end_sec        REAL,
  local_start_sec       REAL,
  local_end_sec         REAL,
  start_pts             INTEGER,
  end_pts               INTEGER,
  shot_ids              TEXT,   -- JSON 数组
  repeat_group_id       TEXT,
  reuse_file_path       TEXT,
  clip_rel_path         TEXT,
  clip_reuse_policy     TEXT,
  original_audio_present INTEGER,
  audio_reuse_policy    TEXT,
  has_hard_sub          INTEGER,
  has_text_logo         INTEGER,
  asr_text_ref          TEXT,   -- JSON 数组
  ocr_status            TEXT,
  has_top_subtitle      INTEGER,
  has_bottom_subtitle   INTEGER,
  subtitle_tracks       TEXT,   -- JSON 数组（含 bbox/zone/position_jumped）
  visual_metrics        TEXT,   -- JSON 对象（blur_score/color_tone/crop artifact）
  long_take_review      INTEGER,
  UNIQUE(video_id, clip_id)
);
CREATE INDEX IF NOT EXISTS idx_hub_clip_video ON hub_clip(video_id);
CREATE INDEX IF NOT EXISTS idx_hub_clip_source ON hub_clip(source_video_id);

-- ③ B 轴画面窗：一个 clip 拆 1~N 个窗，与 hub_clip 为 N:1（按 clip_id 关联，跨版本用 video_id 隔离）
CREATE TABLE IF NOT EXISTS visual_span (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id              INTEGER NOT NULL REFERENCES hub_video(id) ON DELETE CASCADE,
  clip_id               TEXT NOT NULL,
  span_id               TEXT NOT NULL,
  start_pts             INTEGER,
  end_pts               INTEGER,
  timing                TEXT,
  frame_refs            TEXT,   -- JSON 数组
  has_face              INTEGER,
  scene_type            TEXT,
  shot_method           TEXT,
  product_contact_stage TEXT,
  product_fill_state    TEXT,
  coarse_actions        TEXT,   -- JSON 数组
  visual_defects        TEXT,   -- JSON 对象（4 个 bool）
  visual_summary        TEXT,
  UNIQUE(video_id, span_id)
);
CREATE INDEX IF NOT EXISTS idx_vspan_video   ON visual_span(video_id);
CREATE INDEX IF NOT EXISTS idx_vspan_clip    ON visual_span(clip_id);
CREATE INDEX IF NOT EXISTS idx_vspan_face    ON visual_span(has_face);
CREATE INDEX IF NOT EXISTS idx_vspan_scene   ON visual_span(scene_type);
CREATE INDEX IF NOT EXISTS idx_vspan_shot    ON visual_span(shot_method);
CREATE INDEX IF NOT EXISTS idx_vspan_stage   ON visual_span(product_contact_stage);
CREATE INDEX IF NOT EXISTS idx_vspan_fill    ON visual_span(product_fill_state);

-- ④ A 轴说服结构：跨切片 H/E/C 分组，与 clip 为 N:M（clip_ids + clip_parts 子区间）
CREATE TABLE IF NOT EXISTS semantic_group (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id          INTEGER NOT NULL REFERENCES hub_video(id) ON DELETE CASCADE,
  group_id          TEXT NOT NULL,
  ordinal           INTEGER,
  phase             TEXT,
  hec_code          TEXT,
  title             TEXT,
  start_pts         INTEGER,
  end_pts           INTEGER,
  time_range        TEXT,   -- JSON 数组 [start,end]
  clip_ids          TEXT,   -- JSON 数组
  clip_parts        TEXT,   -- JSON 数组（每片局部 PTS）
  evidence_refs     TEXT,   -- JSON 数组
  supporting_refs   TEXT,   -- JSON 数组
  evidence_status   TEXT,
  UNIQUE(video_id, group_id)
);
CREATE INDEX IF NOT EXISTS idx_sgroup_video ON semantic_group(video_id);
CREATE INDEX IF NOT EXISTS idx_sgroup_phase ON semantic_group(phase);
CREATE INDEX IF NOT EXISTS idx_sgroup_code  ON semantic_group(hec_code);

-- 组↔切片展开表：把 clip_parts 拍平成行，支持按组精确取局部区间
CREATE TABLE IF NOT EXISTS group_clip (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  group_row_id INTEGER NOT NULL REFERENCES semantic_group(id) ON DELETE CASCADE,
  clip_id     TEXT NOT NULL,
  start_pts   INTEGER,
  end_pts     INTEGER,
  UNIQUE(group_row_id, clip_id)
);
CREATE INDEX IF NOT EXISTS idx_gclip_group ON group_clip(group_row_id);
CREATE INDEX IF NOT EXISTS idx_gclip_clip  ON group_clip(clip_id);
