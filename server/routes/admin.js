'use strict';
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const { db, audit } = require('../store');
const { requireAuth, requireAdmin } = require('../auth');

const router = express.Router();
// 全部接口仅超级管理员可用
router.use(requireAuth, requireAdmin);

const CONFIRM = 'CLEAR-ALL';

/** 清仓预览：将要删除什么，不实际删除 */
function preview() {
  const count = t => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
  const fileCount = dir => {
    if (!fs.existsSync(dir)) return 0;
    let n = 0;
    const walk = d => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          if (e.name === '.data') continue; // 下载引擎状态，不是素材
          walk(p);
        } else n++;
      }
    };
    walk(dir);
    return n;
  };
  return {
    tables: {
      source_video: count('source_video'), clip: count('clip'), clip_tag: count('clip_tag'),
      composition: count('composition'), composition_item: count('composition_item'),
      tags: count('tag'), tag_groups: count('tag_group'),
      tag_library: count('tag_library'), segment_tag: count('segment_tag'),
    },
    files: { raw: fileCount(config.paths.raw), clips: fileCount(config.paths.clips), output: fileCount(config.paths.output) },
    dirs: { raw: config.paths.raw, clips: config.paths.clips, output: config.paths.output },
  };
}

router.get('/purge/preview', (_req, res) => res.json(preview()));

/**
 * 一键清仓：删除全部素材的数据库记录 + 硬盘文件。
 * 必须带 confirm='CLEAR-ALL'；仅删素材相关表，保留 users 与 audit_log。
 * 文件删除限定在 raw（跳过 .data）/ clips / output 三个目录内，带路径校验防逃逸。
 */
router.post('/purge', (req, res) => {
  if (String((req.body || {}).confirm || '') !== CONFIRM)
    return res.status(400).json({ error: `确认词不正确，需提交 confirm="${CONFIRM}"` });

  const before = preview();
  const removed = { files: 0, dirs: 0, errors: [] };

  // 1) 删除硬盘文件（三个素材目录，raw 下保留 .data）
  const safeRemove = (root, keepDotData) => {
    if (!fs.existsSync(root)) return;
    const realRoot = fs.realpathSync(root);
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (keepDotData && e.name === '.data') continue;
      const target = path.join(root, e.name);
      // 路径必须在素材目录内，禁止逃逸
      if (!fs.realpathSync(path.dirname(target)).startsWith(realRoot)) {
        removed.errors.push(`跳过越界路径: ${target}`);
        continue;
      }
      try {
        fs.rmSync(target, { recursive: true, force: true });
        e.isDirectory() ? removed.dirs++ : removed.files++;
      } catch (err) {
        removed.errors.push(`${target}: ${err.message}`);
      }
    }
  };
  safeRemove(config.paths.raw, true);
  safeRemove(config.paths.clips, false);
  safeRemove(config.paths.output, false);

  // 2) 清空素材相关数据库表（保留 users / audit_log）
  // Tag 库定义 tag_library 算全局配置、不算素材，清仓后保留；
  // 只清掉「哪段切片打了哪个 Tag」的关联 segment_tag（切片文件本身已被删）。
  const tx = db.transaction(() => {
    for (const t of ['composition_item', 'clip_tag', 'composition', 'clip', 'source_video', 'tag', 'tag_group', 'segment_tag'])
      db.prepare(`DELETE FROM ${t}`).run();
  });
  tx();

  audit(req.user.id, 'purge_all', 'system', null, { before, removed });
  res.json({ ok: true, before, removed });
});

/** 账号列表（超管） */
router.get('/users', (_req, res) => {
  res.json(db.prepare('SELECT id, name, role, source, created_at, last_login_at FROM users ORDER BY role, id').all());
});

module.exports = router;
