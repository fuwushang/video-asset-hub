'use strict';
const express = require('express');
const { db, audit } = require('../store');
const { requireAuth, requireOwner } = require('../auth');

const router = express.Router();
router.use(requireAuth);

router.get('/', (_req, res) => {
  const groups = db.prepare('SELECT * FROM tag_group ORDER BY kind, id').all();
  const tags = db.prepare('SELECT * FROM tag ORDER BY group_id, sort_order, id').all();
  res.json(groups.map(g => ({ ...g, tags: tags.filter(t => t.group_id === g.id) })));
});

/** 受控词表由素材负责人维护，其他人只读 */
router.post('/', requireOwner, (req, res) => {
  const { groupId, name } = req.body || {};
  const group = db.prepare('SELECT * FROM tag_group WHERE id=?').get(groupId);
  if (!group) return res.status(400).json({ error: '词表组不存在' });
  const clean = String(name || '').trim();
  if (!clean) return res.status(400).json({ error: '标签名不能为空' });
  try {
    const max = db.prepare('SELECT COALESCE(MAX(sort_order),0) AS m FROM tag WHERE group_id=?').get(groupId).m;
    const info = db.prepare('INSERT INTO tag (group_id, name, sort_order) VALUES (?,?,?)').run(groupId, clean, max + 1);
    audit(req.user.id, 'tag_add', 'tag', info.lastInsertRowid, { groupId, name: clean });
    res.status(201).json({ id: Number(info.lastInsertRowid), group_id: groupId, name: clean, sort_order: max + 1 });
  } catch {
    res.status(409).json({ error: '该组已有同名标签' });
  }
});

module.exports = router;
