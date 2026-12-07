-- 003 · Tag 分类与系统标签屏蔽
-- 自定义标签可归入某个系统分类（形容词/段落/结构/字幕/HEC），manual 为旧的手动标签。
-- 系统自动标签来自外置盘 tags.json，重跑切片会覆盖，所以「删除」用屏蔽表记录，
-- 由扫描器 collect() 过滤，绝不写回 tags.json。

ALTER TABLE tag_library ADD COLUMN category TEXT NOT NULL DEFAULT 'manual';

CREATE TABLE IF NOT EXISTS hidden_system_tag (
  category TEXT NOT NULL,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (category, name)
);
CREATE INDEX IF NOT EXISTS idx_hidden_system_tag_cat ON hidden_system_tag(category);
