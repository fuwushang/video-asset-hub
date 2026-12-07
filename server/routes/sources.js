'use strict';
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const media = require('../media');
const { db, audit, getSource, serializeClip } = require('../store');
const { requireAuth, requireOwner } = require('../auth');

const router = express.Router();
router.use(requireAuth);

const LICENSES = new Set(['internal_only', 'external_ok', 'forbidden', 'unknown']);

/**
 * 递归列出 raw/ 下的原始视频（下载服务按商品 ID 建子目录），返回相对路径。
 * 自动切片产物在 <商品ID>/segments/ 下，不是原片，必须跳过，
 * 否则工具台会把切出来的小片段再登记成一条"成片"。
 */
function walkVideos(dir, base = '') {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.') || ent.name === 'segments') continue;
    const rel = base ? `${base}/${ent.name}` : ent.name;
    const abs = path.join(dir, rel);
    if (ent.isDirectory()) out.push(...walkVideos(abs, rel));
    else if (config.videoExt.has(path.extname(ent.name).toLowerCase())) out.push(rel);
  }
  return out;
}

router.get('/', (req, res) => {
  const rows = db.prepare('SELECT * FROM source_video ORDER BY id DESC').all();
  const clipCounts = db.prepare('SELECT source_video_id, COUNT(*) AS n FROM clip GROUP BY source_video_id').all();
  const map = Object.fromEntries(clipCounts.map(r => [r.source_video_id, r.n]));
  res.json(rows.map(r => ({ ...r, clipCount: map[r.id] || 0 })));
});

/** 扫描 raw/ 目录：新文件入库并 ffprobe 提取元数据；相同哈希去重 */
// 前端每 20s 轮询一次扫描；若上一轮还在异步探测元数据，两轮可能同时插入同一 hash，
// 触发 UNIQUE 约束并因未捕获异常搞崩整个进程。加进程级锁串行化，并给 INSERT 兜底。
let scanning = false;
router.post('/scan', requireOwner, async (req, res) => {
  if (scanning) return res.status(409).json({ error: '正在扫描中，请稍后' });
  scanning = true;
  try {
    const dir = config.paths.raw;
    const files = walkVideos(dir);
    let added = 0, skipped = 0, duplicates = 0;
    for (const name of files) {
      const abs = path.join(dir, name);
      const hash = await media.sha256(abs);
      const byHash = db.prepare('SELECT id, file_key FROM source_video WHERE file_hash = ?').get(hash);
      if (byHash) {
        if (byHash.file_key !== name) duplicates++;
        else skipped++;
        continue;
      }
      const stat = fs.statSync(abs);
      let meta = {};
      try { meta = await media.probe(abs); } catch { /* 元数据探测失败不阻塞入库 */ }
      let fileKey = name;
      if (db.prepare('SELECT id FROM source_video WHERE file_key = ?').get(fileKey)) {
        const folder = path.posix.dirname(name);
        const stem = path.basename(name, path.extname(name));
        fileKey = `${folder === '.' ? '' : folder + '/'}${stem}_${hash.slice(0, 8)}${path.extname(name)}`;
        duplicates++;
      } else added++;
      try {
        db.prepare(`INSERT INTO source_video (file_key, original_name, duration, width, height, bitrate, fps, file_hash, file_size, license_status, collector)
          VALUES (?,?,?,?,?,?,?,?,?,'unknown',?)`)
          .run(fileKey, path.basename(name), meta.duration, meta.width, meta.height, meta.bitrate, meta.fps, hash, stat.size, req.user.id);
        audit(req.user.id, 'source_scan', 'source_video', null, { fileKey, hash });
      } catch (e) {
        // 竞态下另一路已插入同一文件：当作重复跳过，绝不让扫描异常冲垮服务
        if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') { duplicates++; added--; continue; }
        throw e;
      }
    }
    res.json({ added, skipped, duplicates, total: files.length });
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: '扫描失败：' + e.message });
  } finally {
    scanning = false;
  }
});

router.get('/:id', (req, res) => {
  const source = getSource(req.params.id);
  if (!source) return res.status(404).json({ error: '成片不存在' });
  const clips = db.prepare('SELECT * FROM clip WHERE source_video_id = ? ORDER BY id').all(source.id).map(serializeClip);
  res.json({ ...source, clips });
});

/** 来源登记：原链接、平台、采集人、授权状态（入库必填项，后续发布切片会继承） */
router.post('/:id/meta', requireOwner, (req, res) => {
  const source = getSource(req.params.id);
  if (!source) return res.status(404).json({ error: '成片不存在' });
  const { originalUrl, platform, collector, licenseStatus } = req.body || {};
  if (!LICENSES.has(licenseStatus)) return res.status(400).json({ error: '授权状态不合法' });
  db.prepare(`UPDATE source_video SET original_url=?, platform=?, collector=?, license_status=?, updated_at=datetime('now') WHERE id=?`)
    .run(originalUrl || null, platform || null, collector || null, licenseStatus, source.id);
  audit(req.user.id, 'source_meta', 'source_video', source.id, { originalUrl, platform, collector, licenseStatus });
  res.json(getSource(source.id));
});

router.get('/:id/file', requireOwner, (req, res) => {
  const source = getSource(req.params.id);
  if (!source) return res.status(404).json({ error: '成片不存在' });
  const abs = path.join(config.paths.raw, source.file_key);
  if (!fs.existsSync(abs)) return res.status(404).json({ error: '文件已丢失' });
  res.sendFile(abs);
});

module.exports = router;
