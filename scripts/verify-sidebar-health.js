'use strict';
// 验证：① 侧边栏固定不随页面滚动 ② 独立状态标识不覆盖页签 ③ 每 2 分钟探活、绿灯/红灯文案正确。
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
};

const html = fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'web/styles.css'), 'utf8');
let src = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');
const srcWithBoot = src;
src = src.replace(/\nboot\(\);\s*$/, '\n');

// --- 静态结构断言 ---
check('侧边栏状态标识存在且独立于页签', /<nav id="nav"><\/nav>\s*<div id="service-status"/.test(html));
check('状态标识含圆点与文案两个子元素', /id="service-status"[^>]*>[\s\S]*?status-dot[\s\S]*?status-text/.test(html));
check('状态标识位于侧边栏底部区域的上一行（不重叠页签）',
  html.indexOf('id="service-status"') > html.indexOf('<nav id="nav"') &&
  html.indexOf('id="service-status"') < html.indexOf('class="sidebar-foot"'));
check('外层容器锁定视口高度并隐藏溢出', /\.app\s*\{[^}]*height:\s*100vh[^}]*overflow:\s*hidden/.test(css));
check('侧边栏固定高度且自身可滚动', /\.sidebar\s*\{[^}]*height:\s*100vh[^}]*overflow-y:\s*auto/.test(css));
check('内容区独立滚动（页签不跟随）', /\.main\s*\{[^}]*height:\s*100vh[^}]*overflow:\s*hidden/.test(css) && /\.page\s*\{[^}]*overflow:\s*auto/.test(css));
check('绿色状态样式存在', /\.service-status\.ok[^{]*\{[^}]*#8fe3c2/.test(css) && /\.service-status\.ok \.status-dot\s*\{[^}]*var\(--ok\)/.test(css));
check('红色状态样式存在', /\.service-status\.bad[^{]*\{[^}]*#ffb4b4/.test(css) && /\.service-status\.bad \.status-dot\s*\{[^}]*var\(--danger\)/.test(css));
check('窄屏下状态灯仍可见（只收起文字）', /\.service-status \.status-text \{ display: none; \}/.test(css));
check('health 接口不要求登录', /app\.get\('\/api\/health'/.test(fs.readFileSync(path.join(ROOT, 'server/index.js'), 'utf8')));

// --- 运行前端探活逻辑 ---
const textEl = { textContent: '' };
const statusEl = { className: '', title: '', querySelector: sel => (sel === '.status-text' ? textEl : null) };
let healthMode = 'ok';
const sandbox = {
  console,
  document: { querySelector: sel => (sel === '#service-status' ? statusEl : null), addEventListener: () => {} },
  window: {},
  fetch: async url => {
    if (url !== '/api/health') throw new Error('unexpected url ' + url);
    if (healthMode === 'down') throw new Error('network down');
    return { ok: true, status: 200, json: async () => ({ ok: healthMode === 'ok' }) };
  },
  setInterval: () => 1, clearInterval: () => {}, setTimeout, clearTimeout,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'app.js' });

(async () => {
  const interval = vm.runInContext('HEALTH_INTERVAL_MS', sandbox);
  check('轮询间隔为 2 分钟', interval === 120000, `${interval} ms`);
  check('启动时调用 startHealthCheck', /startHealthCheck\(\);/.test(srcWithBoot) && /function startHealthCheck/.test(src));

  await sandbox.checkServiceHealth();
  check('服务正常 → 绿灯 +「服务正常」', statusEl.className === 'service-status ok' && textEl.textContent === '服务正常', statusEl.className + ' / ' + textEl.textContent);
  check('正常时 title 含检查周期', /每 2 分钟检查/.test(statusEl.title));

  healthMode = 'down';
  await sandbox.checkServiceHealth();
  check('服务异常 → 红灯 +「后端服务异常」', statusEl.className === 'service-status bad' && textEl.textContent === '后端服务异常', statusEl.className + ' / ' + textEl.textContent);
  check('异常时 title 提示自动重试', /每 2 分钟自动重试/.test(statusEl.title));

  healthMode = 'ok';
  await sandbox.checkServiceHealth();
  check('恢复后自动回到绿灯', statusEl.className === 'service-status ok' && textEl.textContent === '服务正常');

  const pass = results.filter(r => r.ok).length;
  console.log(`\n${pass}/${results.length} 项通过`);
  process.exit(pass === results.length ? 0 : 1);
})();
