'use strict';
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const { requireAuth } = require('../auth');
const config = require('../config');

const router = express.Router();
router.use(requireAuth);

const PORT = Number(process.env.HUB_WUJIE_PORT || 18787);

/** 下载页对外地址：手动配置优先，其次读隧道脚本运行时写入的地址 */
function publicUrl() {
  const fixed = String(process.env.HUB_WUJIE_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (fixed) return fixed;
  try {
    const f = path.join(config.paths.root, '.dev-data', 'tunnel-dl-url');
    const v = fs.readFileSync(f, 'utf8').trim().replace(/\/+$/, '');
    return v || null;
  } catch { return null; }
}

/** 检查内嵌采集服务是否可用（不把它的无认证接口直接暴露到前端） */
router.get('/status', async (_req, res) => {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/init`, { signal: AbortSignal.timeout(3000) });
    const data = await r.json().catch(() => ({}));
    res.json({ available: r.ok, port: PORT, publicUrl: publicUrl(), init: r.ok ? data : null });
  } catch (e) {
    res.json({ available: false, port: PORT, publicUrl: publicUrl(), error: e.message });
  }
});

module.exports = router;
