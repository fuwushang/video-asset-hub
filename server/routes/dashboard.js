'use strict';
const express = require('express');
const { db } = require('../store');
const { getDashboard } = require('../cache');
const { requireAuth } = require('../auth');
const { collect, CATEGORIES } = require('./auto-clips');

const router = express.Router();
router.use(requireAuth);

/**
 * 真实切片统计：数据来自外置盘 raw/<商品ID>/segments/.../tags.json，
 * 与素材库用的是同一个扫描器，不再依赖老的手动打标 clip 表。
 */
function realStats() {
  const items = collect();
  const products = new Set(items.map(i => i.productId));
  const videos = new Set(items.map(i => `${i.productId}/${i.videoId}`));
  const byCategory = CATEGORIES.map(c => {
    const counts = new Map();
    for (const it of items) for (const t of it.tags) {
      if (t.category !== c.key) continue;
      counts.set(t.name, (counts.get(t.name) || 0) + 1);
    }
    const values = [...counts.entries()].map(([name, n]) => ({ name, n }))
      .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
    return { key: c.key, label: c.label, distinct: values.length, total: values.reduce((s, v) => s + v.n, 0), values };
  });
  const byProduct = new Map();
  for (const it of items) byProduct.set(it.productId, (byProduct.get(it.productId) || 0) + 1);
  return {
    realSegments: items.length,
    realProducts: products.size,
    realVideos: videos.size,
    realTagDistribution: byCategory,
    realPositionDistribution: (byCategory.find(c => c.key === 'position') || { values: [] }).values,
    realByProduct: [...byProduct.entries()].map(([name, n]) => ({ name, n }))
      .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)),
  };
}

/** 看板预计算 + 2 秒缓存，避免每次实时 JOIN 全表 */
router.get('/', (_req, res) => {
  const data = getDashboard(() => {
    const one = sql => db.prepare(sql).get();
    const counts = one(`SELECT
      (SELECT COUNT(*) FROM source_video) AS sources,
      (SELECT COUNT(*) FROM clip) AS clips,
      (SELECT COUNT(*) FROM clip WHERE status='draft') AS draft,
      (SELECT COUNT(*) FROM clip WHERE status='tagged') AS tagged,
      (SELECT COUNT(*) FROM clip WHERE status='published') AS published,
      (SELECT COUNT(*) FROM composition) AS compositions,
      (SELECT COUNT(*) FROM composition WHERE output_file_key IS NOT NULL) AS exported`);
    const tagDist = db.prepare(`SELECT t.name, g.name AS group_name, COUNT(ct.clip_id) AS n
      FROM tag t JOIN tag_group g ON g.id=t.group_id LEFT JOIN clip_tag ct ON ct.tag_id=t.id
      GROUP BY t.id ORDER BY g.kind, t.sort_order, t.id`).all();
    const positionDist = db.prepare(`SELECT position, COUNT(*) AS n FROM clip WHERE status='published' AND position IS NOT NULL GROUP BY position`).all();
    const recent = db.prepare(`SELECT c.id, c.name, c.created_at, c.output_file_key, c.created_by,
      (SELECT COUNT(*) FROM composition_item ci WHERE ci.composition_id=c.id) AS item_count
      FROM composition c ORDER BY c.id DESC LIMIT 8`).all();
    const reuse = db.prepare(`SELECT ci.clip_id, COUNT(*) AS n FROM composition_item ci GROUP BY ci.clip_id ORDER BY n DESC LIMIT 8`).all()
      .map(r => ({ ...r, summary: db.prepare('SELECT summary FROM clip WHERE id=?').get(r.clip_id)?.summary }));
    return {
      ...counts,
      ...realStats(),
      taggedCoverage: counts.clips ? Math.round(counts.published / counts.clips * 100) : 0,
      tagDistribution: tagDist,
      positionDistribution: positionDist,
      recentCompositions: recent,
      topReused: reuse,
      updatedAt: new Date().toISOString(),
    };
  });
  res.json(data);
});

module.exports = router;
