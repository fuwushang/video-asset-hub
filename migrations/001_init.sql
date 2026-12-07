-- 视频素材工具台：七张核心表 + clip_tag 关联表。SQLite WAL 模式。
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS source_video (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  file_key      TEXT NOT NULL UNIQUE,          -- 相对 raw/ 的文件名
  original_name TEXT,
  original_url  TEXT,
  platform      TEXT,
  collector     TEXT,
  license_status TEXT NOT NULL DEFAULT 'unknown', -- internal_only / external_ok / forbidden / unknown
  duration      REAL,
  width         INTEGER,
  height        INTEGER,
  bitrate       INTEGER,
  fps           REAL,
  file_hash     TEXT UNIQUE,
  file_size     INTEGER,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS clip (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  source_video_id INTEGER NOT NULL REFERENCES source_video(id),
  file_key       TEXT NOT NULL UNIQUE,          -- 相对 clips/ 的短片文件名
  in_point       REAL NOT NULL,
  out_point      REAL NOT NULL,
  duration       REAL,
  summary        TEXT,
  position       TEXT,                          -- opening / development / body / climax / ending
  license_status TEXT NOT NULL DEFAULT 'unknown',
  status         TEXT NOT NULL DEFAULT 'draft', -- draft / tagged / published
  reencoded      INTEGER NOT NULL DEFAULT 0,
  created_by     TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_clip_status ON clip(status);
CREATE INDEX IF NOT EXISTS idx_clip_position ON clip(position);
CREATE INDEX IF NOT EXISTS idx_clip_source ON clip(source_video_id);

CREATE TABLE IF NOT EXISTS tag_group (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  kind        TEXT NOT NULL CHECK (kind IN ('topic', 'position')),
  description TEXT
);

CREATE TABLE IF NOT EXISTS tag (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id   INTEGER NOT NULL REFERENCES tag_group(id),
  name       TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE(group_id, name)
);

CREATE TABLE IF NOT EXISTS clip_tag (
  clip_id    INTEGER NOT NULL REFERENCES clip(id) ON DELETE CASCADE,
  tag_id     INTEGER NOT NULL REFERENCES tag(id),
  added_by   TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (clip_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_clip_tag_tag ON clip_tag(tag_id);

CREATE TABLE IF NOT EXISTS composition (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT NOT NULL,
  created_by     TEXT NOT NULL,
  output_file_key TEXT,                         -- 相对 output/
  license_status TEXT NOT NULL DEFAULT 'unknown',
  duration       REAL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS composition_item (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  composition_id INTEGER NOT NULL REFERENCES composition(id) ON DELETE CASCADE,
  clip_id        INTEGER NOT NULL REFERENCES clip(id),
  sort_order     INTEGER NOT NULL,
  UNIQUE(composition_id, sort_order)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id   INTEGER,
  detail      TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

INSERT OR IGNORE INTO tag_group (name, kind, description) VALUES ('题材', 'topic', '内容大体：题材枚举，可多选'), ('顺序位', 'position', '剪辑顺序位，有序单选');
INSERT OR IGNORE INTO tag (group_id, name, sort_order)
  SELECT id, '开场', 1 FROM tag_group WHERE kind='position' AND name='顺序位';
INSERT OR IGNORE INTO tag (group_id, name, sort_order)
  SELECT id, '铺垫', 2 FROM tag_group WHERE kind='position' AND name='顺序位';
INSERT OR IGNORE INTO tag (group_id, name, sort_order)
  SELECT id, '主体', 3 FROM tag_group WHERE kind='position' AND name='顺序位';
INSERT OR IGNORE INTO tag (group_id, name, sort_order)
  SELECT id, '高潮', 4 FROM tag_group WHERE kind='position' AND name='顺序位';
INSERT OR IGNORE INTO tag (group_id, name, sort_order)
  SELECT id, '收尾', 5 FROM tag_group WHERE kind='position' AND name='顺序位';

-- 账号表：注册账号与系统内置账号
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,             -- 账号名，小写
  name          TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('owner','admin')), -- owner=普通注册账号；admin=超级管理员
  password_hash TEXT NOT NULL,                -- scrypt$salt$hash
  source        TEXT NOT NULL DEFAULT 'registered', -- seed / registered
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT
);

