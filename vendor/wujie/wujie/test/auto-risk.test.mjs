/*
 * 采集风控优化 · 本地单测
 * 只测纯逻辑与 auto 路由编排，不启动浏览器、不连 CDP、不访问百应。
 * 运行：node test/auto-risk.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RISK_LIMITS, todayKey, emptyBudget, loadBudget, saveBudget, isBlocked, blockBudget,
  checkStart, parsePastedLinks, ownHistory, createAutoRoutes, waitForVideoPage,
} from '../auto.mjs';

const NOW = new Date(2026, 10, 13, 13, 0, 0).getTime(); // 2026-11-13 13:00 本地时间
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wujie-risk-'));
let passed = 0;

function test(name, fn) {
  fn();
  passed++;
  console.log('PASS  ' + name);
}

test('todayKey 按本地日期生成', () => {
  assert.equal(todayKey(NOW), '2026-11-13');
});

test('预算跨天自动重置（含锁死状态）', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'crossday-'));
  const stale = emptyBudget('2026-11-12');
  stale.reads = 20;
  stale.blockedUntil = NOW + 3600e3;
  stale.blockedReason = '共 0 个视频';
  saveBudget(dir, stale);
  const b = loadBudget(dir, NOW);
  assert.equal(b.date, '2026-11-13');
  assert.equal(b.reads, 0);
  assert.equal(b.blockedUntil, 0);
  assert.equal(isBlocked(b, NOW), false);
});

test('预算读写往返', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'roundtrip-'));
  const b = emptyBudget('2026-11-13');
  b.reads = 7; b.opens = 2; b.searches = 3; b.lastReadAt = NOW - 1000;
  saveBudget(dir, b);
  const got = loadBudget(dir, NOW);
  assert.equal(got.reads, 7);
  assert.equal(got.opens, 2);
  assert.equal(got.searches, 3);
});

test('blockBudget 锁到次日 0 点，跨过 0 点自动解除', () => {
  const b = emptyBudget('2026-11-13');
  blockBudget(b, '共 0 个视频', NOW);
  assert.equal(isBlocked(b, NOW), true);
  assert.equal(b.blockedReason, '共 0 个视频');
  const midnight = new Date(2026, 10, 14, 0, 0, 1).getTime();
  assert.equal(isBlocked(b, midnight), false);
});

test('checkStart：锁死时拒绝且引导到 0 请求通道', () => {
  const b = emptyBudget('2026-11-13');
  blockBudget(b, '共 0 个视频', NOW);
  const r = checkStart(b, NOW);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'BLOCKED');
  assert.match(r.reason, /粘贴链接/);
});

test('checkStart：当日预算用尽时拒绝', () => {
  const b = emptyBudget('2026-11-13');
  b.reads = RISK_LIMITS.maxReadsPerDay;
  const r = checkStart(b, NOW);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'QUOTA');
});

test('checkStart：两次任务间隔不足时拒绝', () => {
  const b = emptyBudget('2026-11-13');
  b.lastTaskAt = NOW - 10000;
  const r = checkStart(b, NOW);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'COOLDOWN');
  assert.match(r.reason, /等/);
});

test('checkStart：正常状态放行', () => {
  assert.equal(checkStart(emptyBudget('2026-11-13'), NOW).ok, true);
});

test('parsePastedLinks：链接/纯ID/重复/图文/非法 分开计数', () => {
  const text = [
    'https://www.douyin.com/video/7431234567890123456',
    '7431234567890123457',
    'https://www.douyin.com/video/7431234567890123456', // 重复
    'https://www.douyin.com/note/7431234567890123458',  // 图文，必须判非法
    'not-a-link',
    '',
  ].join('\n');
  const r = parsePastedLinks(text);
  assert.deepEqual(r.ids, ['7431234567890123456', '7431234567890123457']);
  assert.equal(r.duplicates, 1);
  assert.equal(r.invalid, 2);
});

test('parsePastedLinks：空输入不产生任何 ID', () => {
  assert.deepEqual(parsePastedLinks(''), { ids: [], invalid: 0, duplicates: 0 });
});

test('ownHistory：只跟本商品历史比，含 _2 / re_ 命名', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'dirs-'));
  const dir = path.join(root, '钢丝球');
  fs.mkdirSync(dir);
  for (const f of ['7431234567890123456.mp4', '7431234567890123457_2.mp4', 're_7431234567890123458.mp4', 'notes.txt']) {
    fs.writeFileSync(path.join(dir, f), '');
  }
  const q = {
    dirRoot: root,
    dirs: { 钢丝球: dir },
    groups: { 钢丝球: ['https://www.douyin.com/video/7431234567890123459'], 别的商品: ['https://www.douyin.com/video/7431234567890123460'] },
  };
  const h = ownHistory(q, '钢丝球');
  assert.deepEqual([...h].sort(), ['7431234567890123456', '7431234567890123457', '7431234567890123458', '7431234567890123459']);
  assert.equal(h.has('7431234567890123460'), false);
});

/* ---- 路由编排：粘贴通道 0 请求、锁死时 CDP 通道被拒 ---- */
function mockCtx(dataDir) {
  const saved = [];
  const q = { active: '旧商品', groups: {}, dirs: {}, dirRoot: tmp };
  const responses = [];
  const json = (res, code, data) => { res.code = code; res.data = data; responses.push({ code, data }); };
  return {
    saved, responses,
    ctx: {
      json,
      body: async () => mockCtx.payload,
      PORT: 8787,
      dataDir,
      readQueue: () => q,
      saveQueue: (v) => { saved.push(JSON.parse(JSON.stringify(v))); },
      ensureDirs: () => {},
      syncOutDir: () => {},
      pendingLinks: () => [],
      pendingPayload: () => ({}),
      submitPendingBatch: () => null,
      jobs: new Map(),
    },
  };
}
mockCtx.payload = {};

async function call(h, method, p, payload) {
  mockCtx.payload = payload || {};
  const res = {};
  await h({ method, headers: {} }, res, p);
  return res;
}

async function testRoutes() {
  const dir = fs.mkdtempSync(path.join(tmp, 'routes-'));
  const m = mockCtx(dir);
  const h = createAutoRoutes(m.ctx);

  // 粘贴通道：合法 2 条 + 1 条重复 + 1 条非法 → 入队 2 条，全程不碰 CDP
  const links = [
    'https://www.douyin.com/video/7431234567890123456',
    'https://www.douyin.com/video/7431234567890123457',
    'https://www.douyin.com/video/7431234567890123456',
    'https://www.douyin.com/note/7431234567890123458',
  ].join('\n');
  const started = await call(h, 'POST', '/api/auto/start', {
    source: 'paste', links, name: '测试商品', count: 100,
  });
  assert.equal(started.code, 200);
  assert.equal(started.data.source, 'paste');

  // run 是异步启动的，等它跑完（paste 路径不下载：pendingLinks 为空）
  const deadline = Date.now() + 3000;
  let status;
  while (Date.now() < deadline) {
    status = await call(h, 'GET', '/api/auto/status');
    if (status.data.job && status.data.job.state !== 'running') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(status.data.job.state, 'done');
  assert.equal(status.data.job.stats.source, 'paste');
  assert.equal(status.data.job.stats.added, 2);
  assert.equal(status.data.job.stats.invalid, 1);
  assert.equal(status.data.job.stats.duplicates, 1);
  assert.equal(m.saved.length, 1);
  assert.equal(m.saved[0].groups['测试商品'].length, 2);
  assert.equal(m.saved[0].active, '测试商品');
  const logText = status.data.job.log.map((x) => x.msg).join(' ');
  assert.match(logText, /0 次百应请求/);
  assert.doesNotMatch(logText, /CDP|选品广场|决策页/);
  console.log('PASS  路由：粘贴通道 0 请求入队，不碰 CDP');
  passed++;

  // 粘贴通道缺 tab 名 → 拒绝（避免串商品）
  const noName = await call(h, 'POST', '/api/auto/start', { source: 'paste', links, count: 10 });
  assert.equal(noName.code, 400);
  console.log('PASS  路由：粘贴通道缺 tab 名被拒绝');
  passed++;

  // 预算锁死 → 自动采集直接 423，且不会启动任务
  // 注意：这里必须用真实当前日期/时间。loadBudget 遇到「date 不是今天」会整份重置，
  // 用测试里固定的 2026-11-13 写进去，路由第二天读就成了空预算，自然不拦（2026-11-14 踩到）
  const b = emptyBudget(todayKey(Date.now()));
  blockBudget(b, '共 0 个视频', Date.now());
  saveBudget(dir, b);
  const blocked = await call(h, 'POST', '/api/auto/start', { source: 'cdp', query: '7431234567890123456', count: 5 });
  assert.equal(blocked.code, 423);
  assert.equal(blocked.data.code, 'BLOCKED');
  assert.match(blocked.data.error, /粘贴链接/);
  console.log('PASS  路由：风控锁死时自动采集被拒绝并引导粘贴通道');
  passed++;

  // 只读预算接口能看到锁死状态
  const budget = await call(h, 'GET', '/api/auto/budget');
  assert.equal(budget.code, 200);
  assert.equal(budget.data.data.blocked, true);
  console.log('PASS  路由：预算状态只读可查');
  passed++;
}

await testRoutes();
console.log('\n全部通过：' + passed + ' 项');
fs.rmSync(tmp, { recursive: true, force: true });

// 百应先更新页码，旧行可能还在表格里，随后才渲染新数据。
const latePage = [
  { page: 1, ids: ['old'] },
  { page: 2, ids: ['old'] },
  { page: 2, ids: [] },
  { page: 2, ids: ['new'] },
  { page: 2, ids: ['new', 'last'] },
  { page: 2, ids: ['new', 'last'] },
];
assert.deepEqual((await waitForVideoPage(
  async () => latePage.shift(), 2, ['old'], { interval: 0, timeout: 1000 },
)).ids, ['new', 'last']);
assert.equal(await waitForVideoPage(
  async () => ({ page: 2, ids: ['old'] }), 2, ['old'], { interval: 0, timeout: 10 },
), null);
console.log('PASS  翻页后必须等旧行消失且新行稳定，超时不采旧行');
