'use strict';
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const media = require('../media');
const { db, audit, tagsForClip, serializeClip, getClip, getSource } = require('../store');
const { invalidateDashboard } = require('../cache');
const { requireAuth, requireOwner, canCreate } = require('../auth');

const router = express.Router();
router.use(requireAuth);

const POSITIONS = ['opening', 'development', 'body', 'climax', 'ending'];
const POSITION_NAMES = { opening: '开场', development: '铺垫', body: '主体', climax: '高潮', ending: '收尾' };

/** 挑段裁切：真实导出独立短片文件到 clips/ */
router.post('/cut', requireOwner, async (req, res) => {
  const { sourceId, in: inRaw, out: outRaw, reencode } = req.body || {};
  const source = getSource(sourceId);
  if (!source) return res.status(404).json({ error: '成片不存在' });
  const inPoint = Number(inRaw), outPoint = Number(outRaw);
  if (!Number.isFinite(inPoint) || !Number.isFinite(outPoint) || inPoint < 0 || outPoint <= inPoint)
    return res.status(400).json({ error: '入点/出点不合法：需满足 0 <= 入点 < 出点' });
  if (source.duration && outPoint > source.duration + 0.5)
    return res.status(400).json({ error: `出点超过成片时长 ${source.duration.toFixed(2)} 秒` });

  const srcFile = path.join(config.paths.raw, source.file_key);
  if (!fs.existsSync(srcFile)) return res.status(404).json({ error: '原始成片文件丢失' });
  const fileKey = media.clipKey(source.id, inPoint, outPoint);
  const outFile = path.join(config.paths.clips, fileKey);
  try {
    const meta = await media.cutClip(srcFile, outFile, inPoint, outPoint, Boolean(reencode));
    const info = db.prepare(`INSERT INTO clip (source_video_id, file_key, in_point, out_point, duration, license_status, status, reencoded, created_by)
      VALUES (?,?,?,?,?,?,'draft',?,?)`)
      .run(source.id, fileKey, inPoint, outPoint, meta.duration, source.license_status, meta.reencoded ? 1 : 0, req.user.id);
    audit(req.user.id, 'clip_cut', 'clip', info.lastInsertRowid, { sourceId: source.id, inPoint, outPoint, reencode: meta.reencoded });
    invalidateDashboard();
    res.status(201).json({ ...getClip(info.lastInsertRowid), tags: [] });
  } catch (err) {
    fs.rmSync(outFile, { force: true });
    res.status(500).json({ error: err.message });
  }
});

/** 素材列表：协作方只能看到 published；负责人可用 status 参数看全部 */
router.get('/', (req, res) => {
  const { tag, position, license, status, from, to } = req.query;
  const where = [], params = [];
  if (!canCreate(req.user)) {
    where.push("c.status = 'published'");
  } else if (status && status !== 'all') {
    where.push('c.status = ?'); params.push(status);
  }
  if (license) { where.push('c.license_status = ?'); params.push(license); }
  if (position) { where.push('c.position = ?'); params.push(position); }
  if (from) { where.push('c.created_at >= ?'); params.push(String(from)); }
  if (to) { where.push('c.created_at <= ?'); params.push(String(to)); }
  if (tag) {
    where.push('EXISTS (SELECT 1 FROM clip_tag ct JOIN tag t ON t.id=ct.tag_id WHERE ct.clip_id=c.id AND (t.name=? OR t.id=?))');
    params.push(String(tag), String(tag));
  }
  const sql = `SELECT c.*, s.file_key AS source_file_key, s.platform AS source_platform,
    s.original_url AS source_url, s.collector AS source_collector
    FROM clip c LEFT JOIN source_video s ON s.id=c.source_video_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY c.id DESC`;
  res.json(db.prepare(sql).all(...params).map(serializeClip));
});

router.get('/:id', (req, res) => {
  const row = getClip(req.params.id);
  if (!row) return res.status(404).json({ error: '切片不存在' });
  if (!canCreate(req.user) && row.status !== 'published') return res.status(404).json({ error: '切片不存在' });
  res.json(serializeClip(row));
});

/** 打标：标签一律集合增量 add/remove；同时可写摘要与顺序位。两人并发加不同标签不会互相覆盖。 */
router.patch('/:id/tags', (req, res) => {
  const row = getClip(req.params.id);
  if (!row) return res.status(404).json({ error: '切片不存在' });
  if (!canCreate(req.user)) return res.status(403).json({ error: '仅注册账号可打标' });
  const { add = [], remove = [], summary, position: pos } = req.body || {};
  if (!Array.isArray(add) || !Array.isArray(remove)) return res.status(400).json({ error: 'add/remove 必须是标签 id 数组' });
  if (pos !== undefined && pos !== null && pos !== '' && !POSITIONS.includes(pos))
    return res.status(400).json({ error: '顺序位不合法' });

  const tx = db.transaction(() => {
    const insert = db.prepare('INSERT OR IGNORE INTO clip_tag (clip_id, tag_id, added_by) VALUES (?,?,?)');
    const del = db.prepare('DELETE FROM clip_tag WHERE clip_id=? AND tag_id=?');
    // 题材标签增量：先删再插？不做整体覆盖，只处理本次请求列出的 id
    for (const id of remove) del.run(row.id, Number(id));
    for (const id of add) {
      const t = db.prepare('SELECT id FROM tag WHERE id=?').get(Number(id));
      if (t) insert.run(row.id, t.id, req.user.id);
    }
    // 顺序位与 clip.position 保持一致：同步 position 组的关联标签
    if (pos !== undefined) {
      const pg = db.prepare("SELECT id FROM tag_group WHERE kind='position'").get();
      if (pg) db.prepare('DELETE FROM clip_tag WHERE clip_id=? AND tag_id IN (SELECT id FROM tag WHERE group_id=?)').run(row.id, pg.id);
      if (pos) {
        const pt = db.prepare('SELECT id FROM tag WHERE group_id=? AND name=?').get(pg?.id, POSITION_NAMES[pos]);
        if (pt) insert.run(row.id, pt.id, req.user.id);
      }
      db.prepare('UPDATE clip SET position=? WHERE id=?').run(pos || null, row.id);
    }
    if (summary !== undefined) db.prepare('UPDATE clip SET summary=? WHERE id=?').run(String(summary).trim(), row.id);
    if (row.status === 'draft') db.prepare("UPDATE clip SET status='tagged', updated_at=datetime('now') WHERE id=?").run(row.id);
    else db.prepare("UPDATE clip SET updated_at=datetime('now') WHERE id=?").run(row.id);
  });
  tx();
  audit(req.user.id, 'clip_tags', 'clip', row.id, { add, remove, summary, position: pos });
  invalidateDashboard();
  res.json(serializeClip(getClip(row.id)));
});

/** 入库闸门：摘要 + 题材 + 顺序位 + 授权状态齐全才允许 published */
router.post('/:id/publish', (req, res) => {
  const row = getClip(req.params.id);
  if (!row) return res.status(404).json({ error: '切片不存在' });
  if (!canCreate(req.user)) return res.status(403).json({ error: '仅注册账号可入库' });
  const tags = tagsForClip(row.id);
  const topicTags = tags.filter(t => t.kind === 'topic');
  const missing = [];
  if (!row.summary) missing.push('一句话摘要');
  if (!topicTags.length) missing.push('题材标签');
  if (!row.position) missing.push('顺序位');
  if (!row.license_status || row.license_status === 'unknown') missing.push('授权状态（先在成片入库页登记）');
  if (missing.length) return res.status(400).json({ error: `还缺：${missing.join('、')}` });
  if (row.status === 'published') return res.json(serializeClip(row));
  db.prepare("UPDATE clip SET status='published', updated_at=datetime('now') WHERE id=?").run(row.id);
  audit(req.user.id, 'clip_publish', 'clip', row.id, { license: row.license_status });
  invalidateDashboard();
  res.json(serializeClip(getClip(row.id)));
});

router.post('/:id/unpublish', requireOwner, (req, res) => {
  const row = getClip(req.params.id);
  if (!row) return res.status(404).json({ error: '切片不存在' });
  db.prepare("UPDATE clip SET status='tagged', updated_at=datetime('now') WHERE id=?").run(row.id);
  audit(req.user.id, 'clip_unpublish', 'clip', row.id, {});
  invalidateDashboard();
  res.json(serializeClip(getClip(row.id)));
});

/** 切片代理/原文件预览（published 对所有角色可见，草稿仅负责人） */
router.get('/:id/file', (req, res) => {
  const row = getClip(req.params.id);
  if (!row) return res.status(404).json({ error: '切片不存在' });
  if (!canCreate(req.user) && row.status !== 'published') return res.status(404).json({ error: '切片不存在' });
  const abs = path.join(config.paths.clips, row.file_key);
  if (!fs.existsSync(abs)) return res.status(404).json({ error: '切片文件丢失' });
  res.sendFile(abs);
});

module.exports = router;
