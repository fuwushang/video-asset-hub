'use strict';
// 验证 Tag 库管理页的新版渲染：五个分类各自新增、系统标签可删除、无「加入库」。
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
let src = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');
// 去掉末尾的 boot()：只测渲染函数，不启动整个应用
src = src.replace(/\nboot\(\);\s*$/, '\n');

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
};

const DATA = {
  total: 2,
  systemTotal: 5,
  categories: [
    { key: 'adjective', label: '商品形容词' },
    { key: 'position', label: '段落位置' },
    { key: 'structure', label: '镜头/画面结构' },
    { key: 'subtitle', label: '字幕' },
    { key: 'hec', label: 'HEC 规则标签' },
    { key: 'manual', label: '手动标签' },
  ],
  library: [
    { id: 1, name: '客户A专用', color: '#ff8800', category: 'manual', refCount: 3, createdBy: 'admin', createdAt: '2026-11-25' },
    { id: 2, name: '形容词:轻薄新', color: '#4f8cff', category: 'adjective', refCount: 1, createdBy: 'admin', createdAt: '2026-11-25' },
  ],
  system: [
    { name: '形容词:轻薄', category: 'adjective', label: '商品形容词', count: 12 },
    { name: '开场段', category: 'position', label: '段落位置', count: 8 },
    { name: '产品特写', category: 'structure', label: '镜头/画面结构', count: 6 },
    { name: '有字幕', category: 'subtitle', label: '字幕', count: 4 },
    { name: 'HEC-01 痛点', category: 'hec', label: 'HEC 规则标签', count: 2 },
  ],
};

let pageHtml = '';
const sandbox = {
  console,
  document: {
    querySelector: sel => (sel === '#page'
      ? { set innerHTML(v) { pageHtml = v; }, get innerHTML() { return pageHtml; } }
      : null),
    querySelectorAll: () => [],
  },
  window: { prompt: () => null, confirm: () => true },
  fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  setTimeout, clearTimeout,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'app.js' });

(async () => {
  sandbox.api = async () => DATA;
  await sandbox.renderTagLibrary();
  const h = pageHtml;

  check('渲染出五个系统分类卡片', DATA.categories.filter(c => c.key !== 'manual').every(c => h.includes(c.label)), `${DATA.categories.length - 1} 类`);
  check('每个分类卡片都有「新增标签」按钮', (h.match(/data-act="taglib-add"/g) || []).length === DATA.categories.length,
    `找到 ${(h.match(/data-act="taglib-add"/g) || []).length} 个`);
  check('每个分类卡片都有独立输入框', (h.match(/class="taglib-inline-name"/g) || []).length === DATA.categories.length);
  check('每个新增按钮带 data-cat 分类', (h.match(/data-act="taglib-add" data-cat="/g) || []).length === DATA.categories.length);
  check('系统标签显示「删除」按钮', (h.match(/data-act="taglib-hide"/g) || []).length === DATA.system.length,
    `找到 ${(h.match(/data-act="taglib-hide"/g) || []).length} 个`);
  check('系统删除按钮带分类', h.includes('data-act="taglib-hide" data-cat="adjective"'));
  check('无「加入库」残留', !h.includes('加入库') && !h.includes('taglib-import'));
  check('自定义标签带改名/改色/删除', h.includes('taglib-rename') && h.includes('taglib-color') && h.includes('taglib-delete'));
  check('自定义标签按分类归位', h.includes('形容词:轻薄新') && h.includes('客户A专用'));

  const pass = results.filter(r => r.ok).length;
  console.log(`\n${pass}/${results.length} 项通过`);
  process.exit(pass === results.length ? 0 : 1);
})();
