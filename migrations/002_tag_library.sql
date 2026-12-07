-- 002 · Tag 库（全局共享的手动标签）与切片打标关联
-- 说明：商品 ID 不属于 Tag，它是切片的固有信息（tags.json 的 product_id / productId 字段），
--       因此不进 tag_library，也不会在 Tag 库管理页出现。

-- Tag 库定义：名称全局唯一（大小写不敏感），color 为 #RRGGBB
CREATE TABLE IF NOT EXISTS tag_library (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  color       TEXT,                                  -- 可选，卡片上的标签颜色
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 哪一段切片打了哪个 Tag。guid 指向切片脚本写入 tags.json 的全局唯一 ID。
-- 主键天然保证「同一段切片同一个 Tag 不能重复添加」；删除标签时级联清理。
CREATE TABLE IF NOT EXISTS segment_tag (
  guid        TEXT NOT NULL,
  tag_id      INTEGER NOT NULL REFERENCES tag_library(id) ON DELETE CASCADE,
  added_by    TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (guid, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_segment_tag_guid ON segment_tag(guid);
CREATE INDEX IF NOT EXISTS idx_segment_tag_tag  ON segment_tag(tag_id);
