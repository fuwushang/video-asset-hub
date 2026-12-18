'use strict';
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const config = require('./config');
const { cookie: readSession } = require('./auth');
require('./db'); // 初始化库表

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

// 素材列表一次返回约 450KB，走外网隧道时很慢；对大 JSON 响应做 gzip（约压到 1/10）。
// 只接管 res.json，静态文件与视频流不受影响；小响应仍走 Express 原逻辑。
app.use((req, res, next) => {
  if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next();
  const originalJson = res.json.bind(res);
  res.json = body => {
    try {
      const text = JSON.stringify(body);
      if (text.length < 4096 || res.headersSent || res.getHeader('Content-Encoding')) return originalJson(body);
      const buf = zlib.gzipSync(text, { level: 6 });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', buf.length);
      return res.send(buf);
    } catch { return originalJson(body); }
  };
  next();
});

app.use('/api/auth', require('./routes/auth'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/sources', require('./routes/sources'));
app.use('/api/clips', require('./routes/clips'));
app.use('/api/auto-clips', require('./routes/auto-clips'));
app.use('/api/tag-library', require('./routes/tag-library'));
app.use('/api/tags', require('./routes/tags'));
app.use('/api/dashboard', require('./routes/dashboard'));
app.use('/api/compositions', require('./routes/compositions'));
app.use('/api/audit', require('./routes/audit'));
app.use('/api/ingest', require('./routes/ingest'));
app.use('/api/ingest-test', require('./routes/ingest-test'));
app.use('/api/hub-contract', require('./routes/hub-contract'));
app.use('/api/videogen', require('./routes/videogen'));

// 健康检查：侧边栏状态灯每 2 分钟轮询一次。故意不要求登录，
// 否则会话过期时会误判成「后端服务异常」；会话问题由登录流程自己处理。
app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.json({
    ok: true,
    service: 'video-hub',
    uptime: Math.round(process.uptime()),
    checkedAt: new Date().toISOString(),
  });
});

app.use('/api', (_req, res) => res.status(404).json({ error: '接口不存在' }));

// 前端静态文件（构建产物部署时放到 $SSD/app/web，源码在仓库 web/）
// 禁缓存：改完前端刷新即生效，避免浏览器拿旧 app.js 导致登录等逻辑还是老版本
const webDir = process.env.HUB_WEB_DIR || path.join(config.paths.root, 'web');
app.use(express.static(webDir, {
  // 关掉默认的 index.html 直出，让首页走下面的路由（内联资源 + 注入登录态）
  index: false,
  etag: false, lastModified: false, cacheControl: false,
  setHeaders: res => res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate'),
}));
app.get('*', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  // 外网每个请求要 1–3 秒：首屏把 CSS/JS 内联、登录态直接注入 HTML，
  // 只等一次请求就能渲染主界面，省掉 styles.css / app.js /auth/me 三次往返。
  // 每次读磁盘，改完前端刷新即生效（仍然 no-store）。
  const read = f => fs.readFileSync(path.join(webDir, f), 'utf8');
  // 必须用函数式替换：字符串里的 $$ / $& 会被 String.replace 当成特殊序列吃掉
  let html = read('index.html')
    .replace('<link rel="stylesheet" href="/styles.css">', () => `<style>${read('styles.css')}</style>`)
    .replace('<script src="/app.js"></script>', () => `<script>${read('app.js')}</script>`);
  // 会话 Cookie 跟着 HTML 请求一起到服务端，直接解析；null = 没登录，前端直接显示登录页
  html = html.replace('</head>', () => `<script>window.__BOOT_USER__=${JSON.stringify(readSession(req))};</script></head>`);
  if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || '')) && Buffer.byteLength(html) > 4096) {
    const buf = zlib.gzipSync(html, { level: 6 });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Length', buf.length);
    return res.send(buf);
  }
  res.send(html);
});

app.use((err, _req, res, _next) => {
  console.error('[hub]', err);
  res.status(500).json({ error: err.message || '服务异常' });
});

app.listen(config.port, () => {
  console.log(`[hub] 视频素材工具台已启动: http://localhost:${config.port}`);
  console.log(`[hub] SSD=${config.paths.ssd}`);
  console.log(`[hub] HDD=${config.paths.hdd}`);
});
