'use strict';
/**
 * Tag 库管理：全局共享的手动标签池 + 给真实切片打标。
 *
 * 设计要点：
 *  - 标签定义存 SQLite（tag_library），不写回外置盘的 tags.json（那是切片脚本的产物，重跑会覆盖）。
 *  - 打标关联用切片 GUID（切片时写入 tags.json 的全局唯一 ID），素材没进组合台也能打标。
 *  - (guid, tag_id) 主键 + INSERT OR IGNORE：同一段切片同一个 Tag 不会重复添加。
 *  - 商品 ID 不属于 Tag：这里是标签体系，商品 ID 仍作为 productId 信息保留在切片数据里。
 */
const express = require('express');
const { db, audit } = require('../store');
const { requireAuth } = require('../auth');
const { invalidateDashboard } = require('../cache');
const { collect, CATEGORIES, invalidateClips } = require('./auto-clips');

const router = express.Router();
router.use(requireAuth);

const NAME_MAX = 60;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const RESERVED = /^商品ID[:：]/; // 商品 ID 是切片信息，不允许当 Tag 建

const cleanName = v => String(v ?? '').trim().replace(/\s+/g, ' ');
function validateName(name) {
  if (!name) return 'Tag 名称不能为空';
  if (name.length > NAME_MAX) return `Tag 名称最多 ${NAME_MAX} 个字`;
  if (RESERVED.test(name)) return '商品 ID 属于切片信息，不算 Tag';
  return null;
}
function validateColor(v) {
  const c = String(v ?? '').trim();
  if (!c) return null;
  if (!COLOR_RE.test(c)) throw new Error('颜色格式应为 #RRGGBB');
  return c;
}

/** 库内标签 + 每个标签被引用的切片段数 */
function libraryTags() {
  return db.prepare(`SELECT t.id, t.name, t.color, t.category, t.created_by, t.created_at,
      (SELECT COUNT(*) FROM segment_tag st WHERE st.tag_id = t.id) AS ref_count
    FROM tag_library t ORDER BY t.name COLLATE NOCASE, t.id`).all()
    .map(r => ({
      id: r.id, name: r.name, color: r.color || null, category: r.category || 'manual',
      createdBy: r.created_by, createdAt: r.created_at, refCount: r.ref_count,
    }));
}

/** 五个系统分类（与 auto-clips 的 CATEGORIES 一致，manual 归到「手动标签」） */
const TAG_CATEGORIES = CATEGORIES.map(c => ({ key: c.key, label: c.label }));
const validCategory = v => TAG_CATEGORIES.some(c => c.key === v);

/**
 * 系统自动标签汇总（只读）：扫描真实切片的 tags[]，按名称去重统计出现段数。
 * 商品 ID（product）与手动标签（manual）都不属于「系统自动标签」，在这里屏蔽。
 */
function systemTags() {
  const labelOf = new Map(CATEGORIES.map(c => [c.key, c.label]));
  const counts = new Map();
  for (const it of collect()) {
    for (const t of it.tags) {
      if (t.category === 'product' || t.category === 'manual') continue;
      if (t.tagId) continue; // Tag 库里的自定义标签由上方 library 管理，不在系统自动标签里重复出现
      if (!counts.has(t.name)) {
        counts.set(t.name, {
          name: t.name, category: t.category,
          label: labelOf.get(t.category) || t.category, count: 0,
        });
      }
      counts.get(t.name).count++;
    }
  }
  const inLib = new Set(libraryTags().map(t => t.name.toLowerCase()));
  return [...counts.values()]
    .map(v => ({ ...v, inLibrary: inLib.has(v.name.toLowerCase()) }))
    .sort((a, b) => a.label.localeCompare(b.label) || b.count - a.count || a.name.localeCompare(b.name));
}

/** Tag 库总览：自定义标签 + 系统自动标签（已排除商品 ID 类） */
router.get('/', (_req, res) => {
  const library = libraryTags();
  const system = systemTags();
  res.json({ total: library.length, library, system, systemTotal: system.length, categories: TAG_CATEGORIES });
});

/** 新增 Tag（重名 409，不允许重复添加同名标签）。category 指定所属分类，默认 manual。 */
router.post('/', (req, res) => {
  const name = cleanName(req.body?.name);
  const err = validateName(name);
  if (err) return res.status(400).json({ error: err });
  const category = req.body?.category === undefined || req.body?.category === '' ? 'manual' : String(req.body.category);
  if (!validCategory(category)) return res.status(400).json({ error: `未知分类：${category}` });
  let color;
  try { color = validateColor(req.body?.color); }
  catch (e) { return res.status(400).json({ error: e.message }); }

  if (db.prepare('SELECT id FROM tag_library WHERE name = ? COLLATE NOCASE').get(name))
    return res.status(409).json({ error: `Tag「${name}」已存在，不能重复添加` });
  try {
    const info = db.prepare('INSERT INTO tag_library (name, color, category, created_by) VALUES (?,?,?,?)')
      .run(name, color, category, req.user.id);
    const id = Number(info.lastInsertRowid);
    audit(req.user.id, 'tag_library_create', 'tag_library', id, { name, color, category });
    invalidateClips(); invalidateDashboard();
    res.status(201).json({ id, name, color, category });
  } catch (e) {
    if (/UNIQUE/i.test(String(e.message)))
      return res.status(409).json({ error: `Tag「${name}」已存在，不能重复添加` });
    throw e;
  }
});

/** 改名 / 改色 */
router.patch('/:id', (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM tag_library WHERE id=?').get(id);
  if (!row) return res.status(404).json({ error: 'Tag 不存在' });
  let { name, color } = row;
  if (req.body?.name !== undefined) {
    const n = cleanName(req.body.name);
    const err = validateName(n);
    if (err) return res.status(400).json({ error: err });
    name = n;
  }
  if (req.body?.color !== undefined) {
    try { color = validateColor(req.body.color); }
    catch (e) { return res.status(400).json({ error: e.message }); }
  }
  if (db.prepare('SELECT id FROM tag_library WHERE name = ? COLLATE NOCASE AND id <> ?').get(name, id))
    return res.status(409).json({ error: `已有同名 Tag「${name}」` });
  db.prepare('UPDATE tag_library SET name=?, color=? WHERE id=?').run(name, color, id);
  audit(req.user.id, 'tag_library_update', 'tag_library', id, { name, color });
  invalidateClips(); invalidateDashboard();
  res.json({ id, name, color });
});

/**
 * 删除系统自动标签：只写屏蔽表，由扫描器 collect() 过滤，不碰外置盘 tags.json。
 * 同名标签在多个切片上出现时一次全部屏蔽；已屏蔽的重复删除返回 ok。
 */
router.post('/system/hide', (req, res) => {
  const name = cleanName(req.body?.name);
  const category = String(req.body?.category || '');
  if (!name) return res.status(400).json({ error: '标签名称不能为空' });
  if (!validCategory(category)) return res.status(400).json({ error: `未知分类：${category}` });
  const before = collect().reduce((n, it) =>
    n + it.tags.filter(t => t.category === category && t.name === name && !t.tagId).length, 0);
  db.prepare(`INSERT OR IGNORE INTO hidden_system_tag (category, name, created_by) VALUES (?,?,?)`)
    .run(category, name, req.user.id);
  audit(req.user.id, 'system_tag_hide', 'hidden_system_tag', null, { category, name, affectedSegments: before });
  invalidateClips(); invalidateDashboard();
  res.json({ ok: true, category, name, affectedSegments: before });
});

/** 删除 Tag：级联清掉所有切片上的该标签 */
router.delete('/:id', (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM tag_library WHERE id=?').get(id);
  if (!row) return res.status(404).json({ error: 'Tag 不存在' });
  const refs = db.prepare('SELECT COUNT(*) n FROM segment_tag WHERE tag_id=?').get(id).n;
  db.transaction(() => {
    db.prepare('DELETE FROM segment_tag WHERE tag_id=?').run(id);
    db.prepare('DELETE FROM tag_library WHERE id=?').run(id);
  })();
  audit(req.user.id, 'tag_library_delete', 'tag_library', id, { name: row.name, removedRefs: refs });
  invalidateClips(); invalidateDashboard();
  res.json({ ok: true, removedRefs: refs });
});

/**
 * 给切片批量打 / 取消 Tag。
 * body: { guids: [...], tagIds: [...], mode: 'add' | 'remove' }
 * guids 可传段 GUID 或视频 GUID（视频 GUID 自动展开为该视频下所有段）。
 * 只接受当前真实存在的切片，避免清仓后留下孤儿记录。
 * add 用 INSERT OR IGNORE：已经加过的不会重复添加。
 */
router.post('/apply', (req, res) => {
  const guids = Array.isArray(req.body?.guids)
    ? [...new Set(req.body.guids.map(g => String(g).trim()).filter(Boolean))] : [];
  const tagIds = Array.isArray(req.body?.tagIds)
    ? [...new Set(req.body.tagIds.map(Number).filter(n => Number.isFinite(n) && n > 0))] : [];
  const mode = req.body?.mode === 'remove' ? 'remove' : 'add';
  if (!guids.length) return res.status(400).json({ error: '没有选中任何切片' });
  if (!tagIds.length) return res.status(400).json({ error: '没有选中任何 Tag' });

  const all = collect();
  const canon = new Map(all.map(i => [i.guid.toLowerCase(), i.guid]));
  const byVideo = new Map();
  for (const i of all) {
    const k = i.videoGuid.toLowerCase();
    if (!byVideo.has(k)) byVideo.set(k, []);
    byVideo.get(k).push(i.guid.toLowerCase());
  }
  const targets = new Set();
  for (const g of guids) {
    const k = g.toLowerCase();
    if (canon.has(k)) targets.add(k);
    else if (byVideo.has(k)) for (const sg of byVideo.get(k)) targets.add(sg);
  }
  if (!targets.size) return res.status(404).json({ error: '选中的切片不存在（可能已被清仓）' });

  const placeholders = tagIds.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id, name FROM tag_library WHERE id IN (${placeholders})`).all(...tagIds);
  if (!rows.length) return res.status(404).json({ error: 'Tag 不存在，可能已被删除' });

  let added = 0, skipped = 0, removed = 0;
  db.transaction(() => {
    if (mode === 'add') {
      const ins = db.prepare('INSERT OR IGNORE INTO segment_tag (guid, tag_id, added_by) VALUES (?,?,?)');
      for (const g of targets) for (const t of rows)
        ins.run(canon.get(g), t.id, req.user.id).changes ? added++ : skipped++;
    } else {
      const del = db.prepare('DELETE FROM segment_tag WHERE guid=? AND tag_id=?');
      for (const g of targets) for (const t of rows)
        removed += del.run(canon.get(g), t.id).changes;
    }
  })();
  audit(req.user.id, mode === 'add' ? 'tag_apply' : 'tag_remove', 'segment_tag', null,
    { segments: targets.size, tagIds: rows.map(r => r.id), added, skipped, removed });
  invalidateClips(); invalidateDashboard();
  res.json({ ok: true, segments: targets.size, added, skipped, removed });
});

module.exports = router;
