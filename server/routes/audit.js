'use strict';
const express = require('express');
const { db } = require('../store');
const { requireAuth, requireOwner } = require('../auth');

const router = express.Router();
router.use(requireAuth, requireOwner);

router.get('/', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit)
    .map(r => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
  res.json(rows);
});

module.exports = router;
