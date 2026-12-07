'use strict';
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const media = require('../media');
const { db, audit, getClip, getComposition, serializeClip } = require('../store');
const { invalidateDashboard } = require('../cache');
const { requireAuth, canCreate } = require('../auth');

const router = express.Router();
router.use(requireAuth);

const RISK = { external_ok: 0, unknown: 1, internal_only: 2, forbidden: 3 };
function riskiest(list) {
  return list.reduce((worst, x) => (RISK[x] ?? 1) > (RISK[worst] ?? 1) ? x : worst, 'external_ok');
}

function recipe(id) {
  const comp = getComposition(id);
  if (!comp) return null;
  const items = db.prepare(`SELECT ci.sort_order, c.id AS clip_id, c.file_key, c.summary, c.position, c.license_status, c.duration,
    c.source_video_id, s.file_key AS source_file_key, s.original_url
    FROM composition_item ci JOIN clip c ON c.id=ci.clip_id LEFT JOIN source_video s ON s.id=c.source_video_id
    WHERE ci.composition_id=? ORDER BY ci.sort_order`).all(id);
  return { ...comp, items };
}

router.get('/', (_req, res) => {
  res.json(db.prepare('SELECT * FROM composition ORDER BY id DESC').all());
});

/** 保存配方：只存切片 id + 顺序，不复制文件 */
router.post('/', (req, res) => {
  const { name, items } = req.body || {};
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: '请至少选择一段切片' });
  const clips = [];
  for (let i = 0; i < items.length; i++) {
    const id = Number(items[i].clipId ?? items[i]);
    const row = getClip(id);
    if (!row) return res.status(400).json({ error: `第 ${i + 1} 段切片不存在` });
    if (!canCreate(req.user) && row.status !== 'published')
      return res.status(403).json({ error: '只能使用已入库的切片' });
    clips.push(row);
  }
  const license = riskiest(clips.map(c => c.license_status));
  const title = String(name || '').trim() || `成片 ${new Date().toLocaleString('zh-CN')}`;
  const info = db.prepare('INSERT INTO composition (name, created_by, license_status) VALUES (?,?,?)')
    .run(title, req.user.id, license);
  const id = Number(info.lastInsertRowid);
  const insert = db.prepare('INSERT INTO composition_item (composition_id, clip_id, sort_order) VALUES (?,?,?)');
  const tx = db.transaction(() => clips.forEach((c, i) => insert.run(id, c.id, i + 1)));
  tx();
  audit(req.user.id, 'composition_save', 'composition', id, { name: title, clips: clips.map(c => c.id) });
  invalidateDashboard();
  res.status(201).json(recipe(id));
});

/** 合成出片：先统一编码，再 concat，产出新 mp4 并记下配方 */
router.post('/:id/export', async (req, res) => {
  const comp = getComposition(req.params.id);
  if (!comp) return res.status(404).json({ error: '配方不存在' });
  const r = recipe(comp.id);
  if (!r.items.length) return res.status(400).json({ error: '配方里没有切片' });
  const tmpDir = path.join(config.paths.output, `.tmp-${comp.id}-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    const normalized = [];
    for (let i = 0; i < r.items.length; i++) {
      const item = r.items[i];
      const src = path.join(config.paths.clips, item.file_key);
      if (!fs.existsSync(src)) throw new Error(`切片文件丢失: ${item.file_key}`);
      const meta = await media.probe(src);
      const dst = path.join(tmpDir, `${String(i).padStart(3, '0')}.mp4`);
      await media.normalizeClip(src, dst, meta, config.exportWidth, config.exportHeight, config.exportFps);
      normalized.push(dst);
    }
    const fileKey = `out${comp.id}_${Date.now().toString(36)}.mp4`;
    const outFile = path.join(config.paths.output, fileKey);
    const meta = await media.concatFiles(normalized, outFile);
    db.prepare('UPDATE composition SET output_file_key=?, duration=?, license_status=? WHERE id=?')
      .run(fileKey, meta.duration, comp.license_status, comp.id);
    audit(req.user.id, 'composition_export', 'composition', comp.id, { fileKey, duration: meta.duration });
    invalidateDashboard();
    res.json(recipe(comp.id));
  } catch (err) {
    res.status(500).json({ error: `合成失败：${err.message}` });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

router.get('/:id/recipe', (req, res) => {
  const r = recipe(req.params.id);
  if (!r) return res.status(404).json({ error: '配方不存在' });
  res.json(r);
});

router.get('/:id/file', (req, res) => {
  const comp = getComposition(req.params.id);
  if (!comp || !comp.output_file_key) return res.status(404).json({ error: '成片尚未导出' });
  const abs = path.join(config.paths.output, comp.output_file_key);
  if (!fs.existsSync(abs)) return res.status(404).json({ error: '成片文件丢失' });
  if (req.query.download === '1' && canCreate(req.user)) {
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(comp.name)}.mp4"`);
  }
  res.sendFile(abs);
});

module.exports = router;
