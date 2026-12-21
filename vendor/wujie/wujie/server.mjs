/**
 * 无界视频 · 批量获取
 * 本地服务：串起 capture → resolve → download → verify 四步，前端只管提交链接和选目录。
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createLuopanRoutes } from './luopan.mjs';
import { createAutoRoutes } from './auto.mjs';
import { createLuopanCollectRoutes } from './luopan-collect.mjs';
import { createDrainRoutes } from './drain.mjs';
import { qcCheck, qcWarnings, specForProbe, fitTarget,
  MIN_SECONDS, MAX_SECONDS } from './spec.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// 跟着脚本位置走，整棵目录树搬家也不会失效
const BASE = path.dirname(ROOT);
const SKILL = path.join(BASE, 'douyin-default-download/douyin-default-download');
const PLAYWRIGHT = path.join(BASE, 'work/node_modules/playwright');
const PYTHON = path.resolve(process.env.WUJIE_PYTHON || path.join(BASE, '.venv/bin/python'));
const NODE = process.execPath;
const DATA = path.resolve(process.env.WUJIE_DATA_DIR || path.join(BASE, 'instance/data'));
const OUTPUT = path.resolve(process.env.WUJIE_OUTPUT_DIR || path.join(BASE, 'instance/output'));
const PUBLIC = path.join(ROOT, 'public');
const CONFIG_FILE = path.join(DATA, 'config.json');
// 交付文件只用作品 ID 命名，不带任何文字后缀
const SUFFIX = '';
// 被工具改过尺寸的成品加 _2 尾缀，和原生合规的区分开
const FITTED_SUFFIX = '_2';
// 千川素材规范见 spec.mjs：横版 16:9 / 竖版 9:16，按素材方向自动判定；
// 尺寸不合规或比例不对一律居中裁剪到 1920x1080 / 1080x1920，不再提供人工选项（2026-11-13 用户要求）
const PORT = Number(process.env.PORT || 18787);
const PENDING_BATCH_SIZE = 20;

fs.mkdirSync(path.join(DATA, 'jobs'), { recursive: true });

/* ---------------- 配置 ---------------- */
const DEFAULT_CONFIG = {
  outDir: OUTPUT,
  recentDirs: [],
  concurrency: 3,
  doVerify: true,
};
let config = { ...DEFAULT_CONFIG };
try {
  config = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
} catch {}
delete config.fit; // 画幅规整已固定为自动，旧配置里的 fit 字段不再使用（2026-11-13）
const saveConfig = () => {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch {}
};

/* ---------------- 任务模型 ---------------- */
const jobs = new Map();
const clients = new Map(); // jobId -> Set(res)
const persistTimers = new Map();
// UI only restores six jobs; deduplication needs every saved successful job.
const downloaded = new Map();
const downloadedByDir = new Map();
const productHistoryDirsFile = path.join(DATA, 'product-history-dirs.json');
const pendingFile = path.join(DATA, 'pending-videos.json');
const queueFile = path.join(DATA, 'pending-groups.json');
const PENDING_DIR_ROOT = OUTPUT;

/* 待下载队列按商品分组。旧版 pending-videos.json 是单一数组，
   首次读取时自动归到默认商品组，原始文件保持不动。
   每个商品绑定一个同名保存目录；目录不存在时按 tab 名在文稿-抖音下新建。 */
function ensureDirs(q) {
  q.dirRoot = typeof q.dirRoot === 'string' && q.dirRoot ? q.dirRoot : PENDING_DIR_ROOT;
  q.dirs = (q.dirs && typeof q.dirs === 'object') ? q.dirs : {};
  let changed = false;
  for (const name of Object.keys(q.groups)) {
    const bound = q.dirs[name];
    // 商品名与文件夹必须一一对应：路径缺失、非绝对路径、或目录名不等于商品名，
    // 一律纠正为 dirRoot 下的同名目录（用户 2026-11-13 明确要求，系统级强制而非提示）。
    if (!bound || !path.isAbsolute(bound) || path.basename(String(bound).replace(/\/$/, '')) !== name) {
      q.dirs[name] = path.join(q.dirRoot, name);
      changed = true;
    }
    if (!fs.existsSync(q.dirs[name])) {
      fs.mkdirSync(q.dirs[name], { recursive: true });
      changed = true;
    }
  }
  if (changed) saveQueue(q);
  return q;
}

function readQueue() {
  if (fs.existsSync(queueFile)) {
    const q = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    if (q && q.groups && typeof q.groups === 'object') {
      q.active = typeof q.active === 'string' && q.groups[q.active] ? q.active : Object.keys(q.groups)[0] || '';
      q.submitted = Array.isArray(q.submitted) ? q.submitted : [];
      return ensureDirs(q);
    }
  }
  const legacy = fs.existsSync(pendingFile) ? JSON.parse(fs.readFileSync(pendingFile, 'utf8')) : [];
  const active = '默认';
  return ensureDirs({ active, groups: { [active]: Array.isArray(legacy) ? legacy : [] }, submitted: [] });
}

function saveQueue(q) {
  const temp = queueFile + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(q, null, 2), { mode: 0o600 });
  fs.renameSync(temp, queueFile);
}

function groupLinks(q, name) {
  const links = q.groups[name];
  return Array.isArray(links) ? links : [];
}

function submittedLinks(q, name) {
  return q.submittedByGroup && Object.hasOwn(q.submittedByGroup, name) ? q.submittedByGroup[name] : [];
}

function unsubmittedLinks(q, name) {
  const sent = new Set(submittedLinks(q, name));
  return groupLinks(q, name).filter(link => !sent.has(link));
}

function pendingLinks(group) {
  const q = readQueue();
  return unsubmittedLinks(q, group || q.active);
}

function markSubmitted(name, links) {
  const q = readQueue();
  const sent = [...new Set([...submittedLinks(q, name), ...links])];
  q.submittedByGroup = { ...q.submittedByGroup, [name]: sent };
  saveQueue(q);
}

const bootQueue = readQueue();
syncOutDir(bootQueue.dirs[bootQueue.active]);

/* 切换商品 tab 时同步全局保存位置，让页面刷新后仍显示当前商品的目录。 */
function syncOutDir(dir) {
  if (!dir) return;
  config.outDir = dir;
  config.recentDirs = [dir, ...config.recentDirs.filter(d => d !== dir)].slice(0, 6);
  saveConfig();
}

function pendingPayload() {
  const q = readQueue();
  return {
    links: unsubmittedLinks(q, q.active),
    batchSize: PENDING_BATCH_SIZE,
    active: q.active,
    groups: Object.fromEntries(Object.keys(q.groups).map(name => [name, unsubmittedLinks(q, name).length])),
    names: Object.keys(q.groups),
    activeOutDir: q.dirs[q.active] || '',
    dirs: { ...q.dirs },
  };
}

function remember(item, outDir) {
  if (!item.id || !['done', 'exists'].includes(item.state) || item.historyHit) return;
  const file = item.deliver || item.file;
  if (outDir && file && path.dirname(file) === outDir) {
    if (!downloadedByDir.has(outDir)) downloadedByDir.set(outDir, new Set());
    downloadedByDir.get(outDir).add(item.id);
  }
  if (!item.qcWarn) downloaded.set(item.id, file || null);
}

/* 历史任务记录和商品绑定都保存在数据目录，删除成品不影响采集去重。 */
function productHistory(q, name, productId) {
  const productMap = readJson(path.join(DATA, 'auto-products.json')) || {};
  const legacyDirs = readJson(productHistoryDirsFile) || {};
  const ids = productId ? [productId] : Object.keys(productMap).filter(id => productMap[id] === name);
  const groups = new Set([name]);
  const dirs = new Set();
  for (const id of ids) {
    if (productMap[id]) groups.add(productMap[id]);
    for (const dir of legacyDirs[id] || []) dirs.add(path.resolve(q.dirRoot || PENDING_DIR_ROOT, dir));
  }
  const seen = new Set();
  for (const group of groups) {
    if (q.dirs[group]) dirs.add(q.dirs[group]);
    if (group === name) continue;
    for (const link of groupLinks(q, group)) {
      const match = String(link).match(ID_RE);
      if (match) seen.add(match[1]);
    }
  }
  for (const dir of dirs) {
    for (const id of downloadedByDir.get(dir) || []) seen.add(id);
  }
  return seen;
}
function reuseHistory(job, item, id) {
  if (!downloaded.has(id)) return false;
  const saved = downloaded.get(id);
  const file = saved && fs.existsSync(saved) ? saved : null;
  if (job.fromPending && (!file || path.dirname(file) !== job.outDir)) return false;
  Object.assign(item, { id, state: 'exists', historyHit: true, progress: 100,
    file, deliver: file, endedAt: Date.now(),
    note: file ? '历史已下载，本次跳过' : '历史已下载，原位置未找到文件，本次跳过' });
  return true;
}

function broadcast(job) {
  const payload = `data: ${JSON.stringify(job.snapshot())}\n\n`;
  for (const res of clients.get(job.id) || []) {
    try { res.write(payload); } catch {}
  }
}

function schedulePersist(job) {
  if (persistTimers.has(job.id)) return;
  persistTimers.set(job.id, setTimeout(() => {
    persistTimers.delete(job.id);
    try {
      persistJob(job);
    } catch {}
  }, 400));
}

function persistJob(job) {
  const target = path.join(job.dir, 'state.json');
  fs.writeFileSync(target + '.tmp', JSON.stringify(job.snapshot()));
  fs.renameSync(target + '.tmp', target);
}

const STATE_LABEL = {
  queued: '排队中', expanding: '解析链接', capture: '抓取详情', resolve: '解析地址',
  download: '下载中', verify: '校验中', done: '完成', exists: '已存在', failed: '失败',
  canceled: '已取消', duplicate: '重复跳过', fit: '画幅规整',
};

class Job {
  constructor({ inputs, outDir, concurrency, doVerify }) {
    this.id = 'job-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    this.outDir = outDir;
    this.concurrency = concurrency;
    this.doVerify = doVerify;
    // 画幅规整已按用户要求固定为「横版16:9 / 竖版9:16 自动居中裁剪」，不再保留 job.fit 选项
    // 「保留原片」开关已按用户要求移除：转制后原片一律删除，不留归档、不占磁盘
    this.keepOriginal = false;
    this.createdAt = Date.now();
    this.finishedAt = null;
    this.canceled = false;
    this.dir = path.join(DATA, 'jobs', this.id);
    fs.mkdirSync(this.dir, { recursive: true });
    this.items = inputs.map((input, i) => ({
      key: `${i + 1}`, index: i + 1, input, id: null, state: 'queued',
      progress: 0, bytes: 0, total: 0, sha256: null, file: null,
      error: null, note: null, steps: {}, startedAt: null, endedAt: null,
    }));
    this.children = new Set();
    this.claimed = new Set();
  }

  snapshot() {
    const items = this.items.map((it) => ({
      ...it,
      label: it.historyHit ? '历史已下载' : STATE_LABEL[it.state] || it.state,
      elapsed: it.startedAt ? Math.round(((it.endedAt || Date.now()) - it.startedAt) / 1000) : 0,
    }));
    const done = items.filter((i) => i.state === 'done').length;
    const failed = items.filter((i) => i.state === 'failed').length;
    const exists = items.filter((i) => i.state === 'exists').length;
    const historical = items.filter((i) => i.state === 'exists' && i.historyHit).length;
    const duplicate = items.filter((i) => i.state === 'duplicate').length;
    const active = items.filter((i) => !['done', 'failed', 'exists', 'duplicate', 'canceled', 'queued'].includes(i.state)).length;
    const running = items.some((i) => !['done', 'failed', 'exists', 'duplicate', 'canceled'].includes(i.state));
    return {
      id: this.id, outDir: this.outDir, concurrency: this.concurrency, doVerify: this.doVerify,
      fromPending: this.fromPending,
      createdAt: this.createdAt, finishedAt: this.finishedAt, canceled: this.canceled,
      items, summary: { total: items.length, done, failed, exists, historical, duplicate, active, running,
        seconds: Math.round(((this.finishedAt || Date.now()) - this.createdAt) / 1000) },
    };
  }

  touch() { broadcast(this); schedulePersist(this); }
}

/* 把旧提交记录迁移到各商品。已提交的任务仍能从任务日志恢复，
   但旧版跨目录或文件已丢失的历史命中不能当成本商品已提交。 */
function restorePendingSubmissions(history) {
  const q = readQueue();
  const legacy = !q.submittedByGroup;
  const alreadySent = new Set(q.submitted);
  const groupsByDir = new Map(Object.entries(q.dirs).map(([name, dir]) => [dir, name]));
  const restored = new Map(Object.keys(q.groups).map(name => [name, new Set(submittedLinks(q, name))]));
  const skipped = new Map();
  for (const snap of history) {
    const name = groupsByDir.get(snap.outDir);
    if (!restored.has(name)) continue;
    for (const item of snap.items) {
      const file = item.deliver || item.file;
      const inProductDir = file && path.dirname(file) === snap.outDir;
      if (!snap.fromPending) {
        if (alreadySent.has(item.input) && inProductDir && !item.historyHit &&
            ['done', 'exists'].includes(item.state)) restored.get(name).add(item.input);
        continue;
      }
      if (item.historyHit && (!inProductDir || !fs.existsSync(file))) {
        if (!skipped.has(name)) skipped.set(name, new Set());
        skipped.get(name).add(item.input);
      } else {
        restored.get(name).add(item.input);
      }
    }
  }
  q.submittedByGroup = Object.fromEntries([...restored].map(([name, sent]) => {
    if (legacy) {
      for (const link of groupLinks(q, name)) {
        if (alreadySent.has(link) && !skipped.get(name)?.has(link)) sent.add(link);
      }
    }
    return [name, [...sent]];
  }));
  saveQueue(q);
}

/* 启动时恢复历史任务：中断的自动续跑（一天内的任务），超期的标记为失败 */
function loadHistory() {
  const base = path.join(DATA, 'jobs');
  let dirs = [];
  try { dirs = fs.readdirSync(base).filter((d) => fs.statSync(path.join(base, d)).isDirectory()); } catch {}
  const staleMs = 24 * 3600 * 1000;
  const history = dirs.sort().map(dir => readJson(path.join(base, dir, 'state.json')))
    .filter(snap => snap?.id && Array.isArray(snap.items));
  for (const snap of history) snap.items.forEach(item => remember(item, snap.outDir));
  restorePendingSubmissions(history);
  history.slice(-6).reverse().forEach((snap) => {
    const job = Object.create(Job.prototype);
    Object.assign(job, snap, { children: new Set(), claimed: new Set(), dir: path.join(base, snap.id) });
    if (snap.summary?.running) {
      const fresh = Date.now() - Number(snap.createdAt || 0) < staleMs;
      job.items.forEach((it) => {
        if (['done', 'exists', 'duplicate', 'failed', 'canceled'].includes(it.state)) return;
        if (it.file) {
          for (const ext of ['.download.json', '.verification.json']) {
            try { fs.unlinkSync(it.file + ext); } catch {}
          }
        }
        if (fresh) {
          it.state = 'queued';
          it.progress = 0;
          it.error = null;
          it.steps = {};
          it.startedAt = null;
          it.endedAt = null;
          it.sha256 = null;
          it.converted = false;
          it.note = '服务重启，自动续跑';
        } else {
          it.state = 'failed';
          it.error = '服务已重启，本条中断';
        }
      });
      try {
        for (const f of fs.readdirSync(job.dir)) {
          if (f.endsWith('.fit.mp4')) fs.unlinkSync(path.join(job.dir, f));
        }
      } catch {}
      if (fresh) {
        job.finishedAt = null;
        job.canceled = false;
        job.resumePending = true;
      } else {
        job.finishedAt = job.finishedAt || Date.now();
      }
    }
    jobs.set(job.id, job);
  });
  // 等 HTTP 起来后再排队续跑，避免启动阶段抢资源
  setTimeout(() => {
    for (const job of jobs.values()) {
      if (job.resumePending) {
        job.resumePending = false;
        runJob(job).catch(() => {});
      }
    }
  }, 1500);
}

/* ---------------- 链接解析 ---------------- */
const ID_RE = /(?:douyin|iesdouyin)\.com\/(?:video|note|share\/video)\/(\d{15,22})/;
const SHORT_RE = /https?:\/\/(?:v|www\.iesdouyin|iesdouyin)\.(?:douyin|com)[^\s"'，。；]*/i;

async function toId(raw) {
  const text = String(raw).trim();
  if (!text) throw new Error('空链接');
  if (/^\d{15,22}$/.test(text)) return text;
  const direct = text.match(ID_RE);
  if (direct) return direct[1];
  const urlMatch = text.match(/https?:\/\/[^\s"'，。；、]+/);
  if (!urlMatch) throw new Error('没找到抖音链接');
  let url = urlMatch[0].replace(/[）)】\]]+$/, '');
  if (/^https?:\/\/(?:www\.)?douyin\.com\/video\/\d+/.test(url)) {
    const m = url.match(/\/video\/(\d{15,22})/); if (m) return m[1];
  }
  // 短链展开
  let res;
  try {
    res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1' }, signal: AbortSignal.timeout(15000) });
  } catch (e) {
    throw new Error('短链展开失败：' + e.message);
  }
  const finalUrl = res.url || '';
  const m1 = finalUrl.match(/(?:video|note)\/(\d{15,22})/);
  if (m1) return m1[1];
  const body = await res.text().catch(() => '');
  const m2 = body.match(/"(?:aweme_id|awemeId|itemId)"\s*:\s*"(\d{15,22})"/) || body.match(/\/video\/(\d{15,22})/);
  if (m2) return m2[1];
  throw new Error('短链无法解析出作品 ID');
}

/* Probe before submitting so a missing Chromium never consumes the queue. */
const require = createRequire(import.meta.url);
let captureBrowserProbe;
function prepareCaptureBrowser() {
  if (!captureBrowserProbe) {
    captureBrowserProbe = (async () => {
      const { chromium } = require(PLAYWRIGHT);
      const preferred = process.env.CHROME_PATH || '';
      const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
      const candidates = [...new Set([preferred, '', ...(fs.existsSync(systemChrome) ? [systemChrome] : [])])];
      let cause;
      for (const executablePath of candidates) {
        try {
          const browser = await chromium.launch({
            headless: true, timeout: 8000, ...(executablePath ? { executablePath } : {}),
          });
          await browser.close();
          return { CHROME_PATH: executablePath };
        } catch (error) { cause = error; }
      }
      throw new Error('下载浏览器无法启动，请安装对应版本的 Playwright Chromium 或检查本机 Chrome。' +
        String(cause?.message || '').split('\n')[0]);
    })().finally(() => { captureBrowserProbe = null; });
  }
  return captureBrowserProbe;
}

/* ---------------- 子进程 ---------------- */
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd || SKILL,
      env: { ...process.env, PLAYWRIGHT_MODULE: PLAYWRIGHT, ...(opts.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); opts.onStdout?.(d.toString()); });
    child.stderr.on('data', (d) => { stderr += d.toString(); opts.onStderr?.(d.toString()); });
    opts.job?.children.add(child);
    const timer = opts.timeout ? setTimeout(() => child.kill('SIGKILL'), opts.timeout) : null;
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      opts.job?.children.delete(child);
      resolve({ code, stdout, stderr });
    });
    child.on('error', (e) => { if (timer) clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(e.message) }); });
  });
}

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 跨目录移动：rename 被系统的文件策略拒绝时，退回「复制 + 删除」
function moveFile(src, dst) {
  try {
    fs.renameSync(src, dst);
    return;
  } catch (e) {
    fs.copyFileSync(src, dst);
    try { fs.unlinkSync(src); } catch {}
  }
}

// 清理下载残片（.part 及分片 .part.seg*，以及报告文件）。
// 关键：direct_dl 与 api-play 的 download.py 共用同一个 <file>.part 路径，
// 任一方失败时若残留 .part，另一方接手会因「续传前缀不匹配」误判失败。
function cleanPart(file) {
  for (const f of [file + '.part', file + '.dlpart', path.join(path.dirname(file), '.' + path.basename(file) + '.dlpart'), file + '.download.json', file + '.verification.json']) {
    try { fs.unlinkSync(f); } catch {}
  }
  try {
    const dir = path.dirname(file);
    const base1 = path.basename(file) + '.part.seg';
    const base2 = path.basename(file) + '.dlpart.seg';
    for (const e of fs.readdirSync(dir)) {
      if (e.startsWith(base1) || e.startsWith(base2)) { try { fs.unlinkSync(path.join(dir, e)); } catch {} }
    }
  } catch {}
}

/* ---------------- 画幅规整（横版 16:9 / 竖版 9:16，自动） ---------------- */
const NORMALIZE = path.join(ROOT, 'normalize.py');

async function probeVideo(job, file) {
  const r = await run(PYTHON, [NORMALIZE, file, '--probe'], { job, timeout: 180000 });
  try { return JSON.parse(r.stdout); } catch { return null; }
}

/** 原生符合千川规格就原样交付；否则按素材方向居中裁剪到对应尺寸并顶替原件 */
async function runFit(job, item, id, finalFile) {
  item.state = 'fit';
  job.touch();
  const t = Date.now();
  const src = await probeVideo(job, finalFile);
  if (!src) throw new Error('读取画幅信息失败');
  if (src.duration < MIN_SECONDS || src.duration > MAX_SECONDS) {
    throw new Error(`时长 ${src.duration?.toFixed?.(0) ?? '?'}s 不在 ${MIN_SECONDS}~${MAX_SECONDS}s，无法交付`);
  }
  item.srcSize = `${src.display_width}x${src.display_height}`;
  item.rotation = src.rotation || 0;
  item.orient = specForProbe(src).key;
  const qc = qcCheck(src);
  const warns = qcWarnings(src);
  if (warns.length) item.qcWarn = warns.join('；');

  if (qc.ok) {
    item.deliver = finalFile;
    item.aspect = qc.aspect;
  } else {
    const tmpOut = path.join(job.dir, `${id}.fit.mp4`);
    item.progress = 0;
    item.fitDone = 0;
    job.touch();
    // 转码进度从 stderr 的 PROGRESS 行读，前端能看见真实百分比而不是干等
    let pbuf = '';
    let lastPush = 0;
    const onStderr = (s) => {
      pbuf += s;
      const lines = pbuf.split('\n');
      pbuf = lines.pop() || '';
      for (const line of lines) {
        const m = line.match(/^PROGRESS (\d+) (\d+)/);
        if (!m) continue;
        const done = Number(m[1]), all = Number(m[2]) || 1;
        item.fitDone = done;
        item.fitTotal = all;
        item.progress = Math.min(99, Math.max(1, Math.round((done / all) * 100)));
        const now = Date.now();
        if (now - lastPush > 700) { lastPush = now; job.touch(); }
      }
    };
    // 一律居中裁剪：横版收敛到 1920x1080，竖版收敛到 1080x1920。
    // 比例本来就对的走 normalize.py 的 YUV 快速缩放，不会做无意义的裁切。
    const target = fitTarget(src);
    const r = await run(PYTHON, [NORMALIZE, finalFile, '--output', tmpOut, '--mode', target.mode,
      '--width', String(target.width), '--height', String(target.height)], { job, timeout: 3600000, onStderr });
    if (!fs.existsSync(tmpOut) || fs.statSync(tmpOut).size < 10240) {
      const tail = (r.stderr || r.stdout || '').trim().split('\n').filter(Boolean).pop() || '未知原因';
      throw new Error('画幅转换失败：' + tail.slice(0, 160));
    }
    const chk = await probeVideo(job, tmpOut);
    const qc2 = qcCheck(chk);
    if (!qc2.ok) throw new Error('转换后仍不合格：' + qc2.reason);
    const verification = await run(PYTHON, ['scripts/verify.py', tmpOut], { job, timeout: 3600000 });
    if (verification.code !== 0) throw new Error('转换后完整解码校验失败');
    try { fs.unlinkSync(tmpOut + '.verification.json'); } catch {}
    const warns2 = qcWarnings(chk);
    if (warns2.length) item.qcWarn = warns2.join('；');

    // 原片不再进交付目录、也不归档（用户要求不保留原片以省空间），转制完直接删。
    // 成品带 _2 尾缀，和「原生就合规」的 <id>.mp4 一眼区分开
    const fittedFile = path.join(job.outDir, `${id}${FITTED_SUFFIX}.mp4`);
    try { fs.unlinkSync(finalFile); } catch {}
    moveFile(tmpOut, fittedFile);

    item.file = fittedFile;
    item.deliver = fittedFile;
    item.aspect = qc2.aspect;
    item.orient = qc2.orient;
    item.outSize = `${chk.display_width}x${chk.display_height}`;
    item.converted = true;
    delete item.qcWarn;
    item.fitMode = target.mode;
    item.fitNote = `${item.srcSize} → ${item.outSize}（${qc.reason}）`;
    item.nineBytes = fs.statSync(fittedFile).size;
  }
  item.steps.fit = Math.round((Date.now() - t) / 1000);
}

/* ---------------- 单条流水线 ---------------- */
async function processItem(job, item) {
  if (job.canceled) { item.state = 'canceled'; return; }
  item.startedAt = Date.now();
  const mark = (state, extra = {}) => { item.state = state; Object.assign(item, extra); remember(item, job.outDir); job.touch(); };

  try {
    mark('expanding');
    const id = item.id || await toId(item.input);
    item.id = id;
    const finalFile = path.join(job.outDir, `${id}${SUFFIX}.mp4`);
    const fittedFile = path.join(job.outDir, `${id}${FITTED_SUFFIX}.mp4`);

    if (job.claimed.has(id)) {
      mark('duplicate', { note: '同一批次里重复出现，只取一次' });
      item.endedAt = Date.now();
      return;
    }
    job.claimed.add(id);
    if (reuseHistory(job, item, id)) return;
    item.file = finalFile;
    item.srcFile = finalFile;

    // 已经转制过的版本在，直接复用
    if (fs.existsSync(fittedFile)) {
      const p = await probeVideo(job, fittedFile);
      const qc = qcCheck(p);
      if (qc.ok) {
        item.srcSize = p ? `${p.display_width}x${p.display_height}` : null;
        const warns = qcWarnings(p);
        if (warns.length) item.qcWarn = warns.join('；');
        mark('exists', {
          bytes: fs.statSync(fittedFile).size, progress: 100,
          note: `已存在转制版 ${id}${FITTED_SUFFIX}.mp4，已跳过`,
          deliver: fittedFile, file: fittedFile, aspect: qc.aspect, orient: qc.orient, converted: true,
          outSize: item.srcSize,
        });
        return;
      }
    }

    // 目标文件已在：符合千川规格就直接复用，超限/画幅不对就地转制顶替
    if (fs.existsSync(finalFile)) {
      const st = fs.statSync(finalFile);
      const p = await probeVideo(job, finalFile);
      const qc = qcCheck(p);
      if (p) item.srcSize = `${p.display_width}x${p.display_height}`;
      const warns = qcWarnings(p);
      if (warns.length) item.qcWarn = warns.join('；');
      if (qc.ok) {
        mark('exists', {
          bytes: st.size, progress: 100,
          note: qc.ok ? '目标文件已存在且合规，已跳过' : `目标文件已存在但${qc.reason}，已跳过`,
          deliver: finalFile,
          aspect: qc.ok ? qc.aspect : `原片 ${p?.display_width}x${p?.display_height}`,
        });
        return;
      }
      // 原件在但不合规：只补做画幅规整
      item.srcSize = `${p.display_width}x${p.display_height}`;
      item.duration = item.duration || null;
      await runFit(job, item, id, finalFile);
      mark('done', { progress: 100 });
      return;
    }

    const workDir = path.join(job.dir, id);
    fs.mkdirSync(workDir, { recursive: true });

    // 1. 抓取详情：runJob 开头已用一个浏览器并发把整批详情抓好了，
    //    命中就直接用（耗时记到批量那一段，单条几乎为 0）；
    //    没命中（短链、预取被风控等）才回退到单条抓取 + 3 次退避重试。
    mark('capture');
    let t = Date.now();
    let report = null;
    const capFile = path.join(workDir, 'platform-video-private.json');
    if (job.prefetched?.has(id)) {
      report = readJson(path.join(workDir, 'capture-report.json'));
      if (!report?.capture_found || !fs.existsSync(capFile)) report = null;
    }
    if (report) {
      item.steps.capture = 0;
      item.batchCapture = true;
    } else {
      for (let attempt = 1; attempt <= 3; attempt++) {
        await run(NODE, ['scripts/capture.cjs', `https://www.douyin.com/video/${id}`, '--out', workDir], { job, env: job.captureEnv, timeout: 90000 });
        report = readJson(path.join(workDir, 'capture-report.json'));
        if (report?.capture_found && fs.existsSync(capFile)) break;
        if (attempt < 3) await sleep(2500 * attempt);
      }
      item.steps.capture = Math.round((Date.now() - t) / 1000);
    }
    if (!report?.capture_found) {
      const hint = report?.title?.includes('验证码') ? '页面跳到了验证码中间页，需要人工过一下验证' :
        report?.error_message || '未拿到作品详情';
      throw new Error('抓取详情失败：' + hint);
    }
    item.note = report.title ? report.title.replace(/\s*-\s*抖音$/, '').slice(0, 60) : null;

    // 2. 解析地址：先走「详情直链」通道（direct_dl.py，内部已做档位择优：
    //    竖版素材优先 1080x1920 合规档、横版取最大档，体积小、成功率高），
    //    它直接拿作品详情里的 play_addr / bit_rate 签名直链，不依赖易 404 的 api-play 入口。
    //    仅当直链彻底失败时，才退回 api-play（primary/alternate）+ PCDN 兜底。
    mark('resolve');
    item.total = 0;
    item.steps.resolve = 0;

    // 3. 下载。进度同时看直链通道的 .dlpart（分片写入时还要累加 .dlpart.seg*）
    //    和 api-play 通道的 .part，避免改了临时文件名后进度条不走。
    mark('download', { progress: 0 });
    t = Date.now();
    const dlPartFile = path.join(job.outDir, '.' + path.basename(finalFile) + '.dlpart');
    const apiPartFile = finalFile + '.part';
    let polling = true;
    (async () => {
      while (polling) {
        await sleep(900);
        if (!polling) break;
        try {
          let size = 0;
          for (const p of [dlPartFile, apiPartFile]) {
            try {
              const st = fs.statSync(p);
              size += p === dlPartFile ? Math.min(st.size, st.blocks * 512) : st.size;
            } catch {}
          }
          if (!size) {
            try {
              const dir = path.dirname(finalFile), base = path.basename(dlPartFile) + '.seg';
              for (const e of fs.readdirSync(dir)) {
                if (e.startsWith(base)) { try { size += fs.statSync(path.join(dir, e)).size; } catch {} }
              }
            } catch {}
          }
          if (!size) continue;
          item.bytes = size;
          item.progress = item.total ? Math.min(99, Math.round((size / item.total) * 100)) : 0;
          job.touch();
        } catch {}
      }
    })();

    let dlRep = null;
    let triedFallback = false;
    let usedDirect = false;

    // —— 主通道：详情直链（档位择优）——
    // 偶发的 CDN 抖动 / 直链临时 404 占失败的大头，先自动重试一次再考虑兜底，
    // 不必为一次抖动就退回又慢又易 404 的 api-play。
    for (let attempt = 1; attempt <= 2; attempt++) {
      cleanPart(finalFile); // 清掉上一轮/其他通道留下的残片，避免前缀不匹配
      const dd = await run(PYTHON, [path.join(ROOT, 'direct_dl.py'), '--capture', capFile, '--output', finalFile], { job, timeout: 3600000 });
      try { dlRep = JSON.parse(dd.stdout.slice(dd.stdout.indexOf('{'))); } catch { dlRep = null; }
      if (dlRep?.complete) break;
      if (attempt < 2) {
        item.note = '直链抖动，自动重试一次';
        job.touch();
        await sleep(1200);
      }
    }
    if (dlRep?.complete) {
      usedDirect = true;
      item.direct = true;
      item.total = dlRep.bytes || 0;
      item.note = (dlRep.compliant_spec ?? dlRep.compliant_9x16) ? '详情直链（合规档位）' : '详情直链下载完成';
      job.touch();
    } else {
      // —— 兜底：api-play 入口（primary/alternate）+ PCDN ——
      item.note = '直链不可用，退回 api-play 入口';
      job.touch();
      const tRes = Date.now();
      let resolution = null, route = null;
      for (const r of ['primary', 'alternate']) {
        await run(PYTHON, ['scripts/resolve.py', '--id', id, '--capture', capFile, '--out', workDir, '--route', r], { job, timeout: 90000 });
        const rep = readJson(path.join(workDir, `resolution-${r}.json`));
        if (rep?.media_header_verified) { resolution = rep; route = r; break; }
      }
      item.steps.resolve = Math.round((Date.now() - tRes) / 1000);
      if (!resolution) throw new Error('直链与 api-play 入口都拿不到可用地址：' + (dlRep?.error || '无可用直链'));
      item.total = resolution?.total_bytes || 0;
      const resFile = path.join(workDir, `resolution-${route}.json`);
      cleanPart(finalFile); // 直链可能留了 .part，先清掉再走 api-play，否则续传前缀不匹配
      let dl = await run(PYTHON, ['scripts/download.py', '--resolution', resFile, '--output', finalFile], { job, timeout: 3600000 });
      dlRep = readJson(finalFile + '.download.json');
      if (!dlRep?.complete) {
        cleanPart(finalFile);
        dl = await run(PYTHON, ['scripts/download.py', '--resolution', resFile, '--output', finalFile], { job, timeout: 3600000 });
        dlRep = readJson(finalFile + '.download.json');
      }
      // 抖音会把大文件调度到第三方 PCDN 边缘节点（sjxydc.com / zcidclink.com 等），
      // 技能自带的白名单会拒绝这类 302。兜底下载器放宽域名限制，
      // 但保留入口校验、Content-Length、前缀 SHA-256 与全片解码，内容安全不打折。
      if (!dlRep?.complete && /unrecognized redirect|unexpected partial size|permissionerror/i.test(String(dlRep?.error_detail || '') + ' ' + String(dlRep?.error_type || ''))) {
        item.note = '下载被 CDN 调度或文件策略拦下，已切换兜底下载';
        job.touch();
        triedFallback = true;
        cleanPart(finalFile);
        const fb = await run(PYTHON, [path.join(ROOT, 'fetch_media.py'), '--resolution', resFile, '--output', finalFile], { job, timeout: 3600000 });
        let fbRep = null;
        try { fbRep = JSON.parse(fb.stdout.slice(fb.stdout.indexOf('{'))); } catch {}
        if (fbRep?.complete) { dlRep = fbRep; item.pcdnFallback = true; }
        else {
          // 兜底失败时把脚本的真实报错留下来，不要被原始错误盖掉
          const tail = (fb.stderr || '').trim().split('\n').filter(Boolean).pop() || '';
          if (tail) item.fallbackDetail = tail.slice(0, 200);
        }
      }
    }
    polling = false;
    item.steps.download = Math.round((Date.now() - t) / 1000);
    if (!dlRep?.complete) {
      const detail = dlRep?.error_detail || item.fallbackDetail || dlRep?.error_type || '未知原因';
      throw new Error((triedFallback ? '兜底下载失败：' : '下载未完成：') + detail);
    }

    // 下载成功就覆盖成一份成功报告。兜底/直链通道不会更新技能写的 .download.json，
    // 若沿用上一次的 complete:false，verify.py 会判「下载报告与文件不一致」，
    // 文件明明是好的却被标记失败。
    try {
      fs.writeFileSync(finalFile + '.download.json', JSON.stringify({
        video_id: id, output: finalFile, expected_bytes: item.total || dlRep.bytes,
        complete: true, bytes: dlRep.bytes, sha256: dlRep.sha256,
        channel: usedDirect ? 'direct' : (item.pcdnFallback ? 'pcdn-fallback' : 'skill'),
      }, null, 2));
    } catch {}

    // 4. 校验
    item.bytes = dlRep.bytes;
    item.sha256 = dlRep.sha256;
    if (job.doVerify) {
      mark('verify', { progress: 100 });
      t = Date.now();
      await run(PYTHON, ['scripts/verify.py', finalFile, '--download-report', finalFile + '.download.json'], { job, timeout: 1800000 });
      const ver = readJson(finalFile + '.verification.json');
      item.steps.verify = Math.round((Date.now() - t) / 1000);
      if (!ver?.verification_passed) {
        // 逐项列出真实原因。旧写法只看 corrupt_frames，
        // 会出现「损坏帧 0 却校验失败」这种自相矛盾的提示。
        const why = [];
        if (!ver) why.push('校验脚本没有产出报告');
        if (ver?.decode_error) why.push(ver.decode_error);
        if (ver?.download_report_matches === false) why.push('文件与下载报告不一致');
        if (ver?.declared_frame_count_matches === false) why.push(`帧数不符（声明 ${ver.declared_frames}，实际 ${ver.decoded_video_frames}）`);
        if (ver?.video_decode_completed === false && !ver?.decode_error) why.push('解码未完成');
        if (ver?.corrupt_frames) why.push(`损坏帧 ${ver.corrupt_frames}`);
        throw new Error('校验未通过：' + (why.join('；') || '未知原因'));
      }
      item.verified = true;
      item.frames = ver.decoded_video_frames;
      item.duration = ver.duration_seconds;
      item.size = `${ver.width}x${ver.height}`;
    }

    // 5. 画幅规整：横版收敛 16:9、竖版收敛 9:16，不符合就居中裁剪
    await runFit(job, item, id, finalFile);

    mark('done', { progress: 100 });
  } catch (e) {
    item.state = 'failed';
    item.error = String(e.message || e).slice(0, 300);
    } finally {
      // 报告与下载残片只在流程内使用，落盘后即清，交付目录里只留 mp4
      for (const base of new Set(item.historyHit ? [] : [item.file, item.srcFile])) {
        if (!base) continue;
        cleanPart(base);
      }
      item.endedAt = Date.now();
      job.touch();
    }
}

/* ---------------- 批量预取详情 ---------------- */
// 借鉴浏览器插件「复用一个浏览器环境 + 并发 + 不等页面渲染完」的思路，
// 但只用一个自己新建的无痕 context，不读用户 Chrome 数据、不导出 cookie。
// 整批只启动一次 Chromium，把每条 8~28s 的冷启动+轮询压成并发秒级。
async function prefetchCaptures(job, enqueue) {
  const pending = [];
  const seen = new Set();
  for (const item of job.items) {
    if (item.state !== 'queued') continue;
    let id = item.id;
    if (!id) {
      try { id = await toId(item.input); item.id = id; } catch { continue; }
    }
    // 交付目录里已有成品的会走 exists 分支，不必再抓
    if (seen.has(id)) {
      Object.assign(item, { state: 'duplicate', note: '同一批次里重复出现，只取一次', endedAt: Date.now() });
      continue;
    }
    seen.add(id);
    if (reuseHistory(job, item, id)) continue;
    const finalFile = path.join(job.outDir, `${id}${SUFFIX}.mp4`);
    const fittedFile = path.join(job.outDir, `${id}${FITTED_SUFFIX}.mp4`);
    if (fs.existsSync(finalFile) || fs.existsSync(fittedFile)) { enqueue(item); continue; }
    const workDir = path.join(job.dir, id);
    fs.mkdirSync(workDir, { recursive: true });
    // 已有成功详情（重试场景）直接复用，不重复抓
    const rep = readJson(path.join(workDir, 'capture-report.json'));
    if (rep?.capture_found && fs.existsSync(path.join(workDir, 'platform-video-private.json'))) {
      job.prefetched.add(id);
      enqueue(item);
      continue;
    }
    pending.push({ id, out: workDir });
  }
  if (!pending.length) return;
  const mf = path.join(job.dir, 'capture-manifest.json');
  fs.writeFileSync(mf, JSON.stringify(pending));
  job.prefetchNote = `并发取链 ${pending.length} 条`;
  job.touch();
  const t = Date.now();
  const byId = new Map(job.items.filter(item => item.state === 'queued').map(item => [item.id, item]));
  let buffer = '';
  function onStdout(chunk) {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      let result;
      try { result = JSON.parse(line); } catch { continue; }
      const item = byId.get(result.id);
      if (!item) continue;
      if (result.event === 'capture-start') {
        item.capturePhase = result.attempt === 1 ? '正在获取下载地址' : '重新获取下载地址';
        job.touch();
        continue;
      }
      item.capturePhase = result.found ? '已取到地址，等待下载' : '等待备用取链';
      if (result.found) job.prefetched.add(result.id);
      enqueue(item);
      if (item.state === 'queued') job.touch();
    }
  }
  await run(NODE, [path.join(ROOT, 'capture_batch.cjs'), '--manifest', mf,
    '--concurrency', String(Math.min(6, Math.max(4, job.concurrency + 1))),
    '--per-timeout', '20000'], { job, env: job.captureEnv, onStdout, timeout: Math.max(180000, pending.length * 12000) });
  job.steps = { ...(job.steps || {}), prefetch: Math.round((Date.now() - t) / 1000), prefetchCount: pending.length };
  job.touch();
}

/* ---------------- 调度 ---------------- */
async function runJob(job) {
  const scheduled = new Set();
  const waiting = [];
  let idle = job.concurrency;
  const workers = [];
  function enqueue(item) {
    if (job.canceled || item.state !== 'queued' || scheduled.has(item.key)) return;
    scheduled.add(item.key);
    waiting.push(item);
    if (!idle) return;
    idle--;
    workers.push((async () => {
      try {
        while (waiting.length && !job.canceled) await processItem(job, waiting.shift());
      } finally { idle++; }
    })());
  }
  job.touch();
  job.prefetched = job.prefetched || new Set();
  if (!job.captureEnv) {
    try { job.captureEnv = await prepareCaptureBrowser(); }
    catch (error) {
      for (const item of job.items.filter(item => item.state === 'queued')) {
        Object.assign(item, { state: 'failed', error: error.message, endedAt: Date.now() });
      }
      job.finishedAt = Date.now();
      job.touch();
      return;
    }
  }
  try { await prefetchCaptures(job, enqueue); }
  catch (e) { job.prefetchError = String(e.message || e); } // 预取整体失败不影响单条兜底
  job.items.forEach(enqueue); // Child timeout or missing result: keep the single-item fallback.
  await Promise.all(workers);
  job.finishedAt = Date.now();
  job.touch();
}

/* ---------------- HTTP ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8' };

function json(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

async function body(req) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 2e6) throw new Error('body too large'); }
  return raw ? JSON.parse(raw) : {};
}

/* ---------------- 目录浏览（替代被 macOS 拦掉的系统弹窗） ---------------- */

function expandPath(raw) {
  let p = String(raw || '').trim();
  if (!p || p === '~') p = os.homedir();
  else if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

function places() {
  const home = os.homedir();
  return [
    ['本实例输出', OUTPUT],
    ['下载', path.join(home, 'Downloads')],
    ['桌面', path.join(home, 'Desktop')],
    ['影片', path.join(home, 'Movies')],
    ['文稿', path.join(home, 'Documents')],
    ['主目录', home],
  ].filter(([, p]) => {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
  }).map(([name, p]) => ({ name, path: p }));
}

function listDirs(rawPath) {
  const want = expandPath(rawPath);
  let dir = want;
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  const st = fs.statSync(dir);
  if (!st.isDirectory()) dir = path.dirname(dir);

  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    throw new Error(e.code === 'EACCES' ? '没有权限读取这个文件夹' : '读取文件夹失败：' + e.message);
  }

  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('$'))
    .map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));

  const parent = path.dirname(dir);
  return {
    path: dir,
    parent: parent === dir ? null : parent,
    dirs,
    places: places(),
    missing: want !== dir ? want : null,
  };
}

function makeDir(parentRaw, nameRaw) {
  const name = String(nameRaw || '').trim();
  if (!name) throw new Error('文件夹名不能为空');
  if (/[/\\]/.test(name) || name === '.' || name === '..') throw new Error('文件夹名不能包含斜杠');
  const base = expandPath(parentRaw);
  if (!fs.existsSync(base)) throw new Error('上级文件夹不存在');
  const dir = path.join(base, name);
  fs.mkdirSync(dir);
  return dir;
}

loadHistory();

/* 提交当前商品 tab 的前 20 条。逻辑与 /api/jobs 的 fromPending 分支一致，
   供「指定商品 · 自动全流程」复用；保存目录仍只认 q.dirs[q.active]。 */
async function submitPendingBatch(group) {
  if (!pendingLinks(group).length) return null;
  const captureEnv = await prepareCaptureBrowser();
  const q = readQueue();
  const name = group || q.active;
  const inputs = unsubmittedLinks(q, name).slice(0, PENDING_BATCH_SIZE);
  if (!inputs.length) return null;
  const outDir = String(q.dirs[name] || '').replace(/\/$/, '');
  if (!outDir || !path.isAbsolute(outDir)) throw new Error('当前商品未绑定保存位置');
  fs.mkdirSync(outDir, { recursive: true });
  const running = [...jobs.values()].find((j) => !j.finishedAt);
  if (running) throw Object.assign(new Error('有一个任务正在运行'), { code: 'DOWNLOAD_BUSY' });
  config.outDir = outDir;
  config.recentDirs = [outDir, ...config.recentDirs.filter((d) => d !== outDir)].slice(0, 6);
  saveConfig();
  const job = new Job({ inputs, outDir, concurrency: config.concurrency, doVerify: config.doVerify });
  job.captureEnv = captureEnv;
  job.fromPending = true;
  persistJob(job);
  markSubmitted(name, inputs);
  jobs.set(job.id, job);
  runJob(job);
  return job;
}

const handleLuopan = createLuopanRoutes({ dataDir: DATA, json, body, jobs, downloaded, PORT });
const handleAuto = createAutoRoutes({
  json, body, PORT, dataDir: DATA, readQueue, saveQueue, ensureDirs, pendingLinks, pendingPayload,
  submitPendingBatch, jobs, syncOutDir,
});
const { handle: handleDrain, downloadGroup } = createDrainRoutes({
  json, body, PORT, readQueue, saveQueue, ensureDirs, pendingLinks, pendingPayload,
  submitPendingBatch, jobs, syncOutDir,
});
/* 罗盘采集完成后，交给同一个串行下载器处理本商品。 */
const handleLuopanCollect = createLuopanCollectRoutes({
  json, body, PORT, dataDir: DATA, readQueue, saveQueue, ensureDirs, syncOutDir, downloadGroup, productHistory,
});

function openLocation(target, reveal) {
  const mac = process.platform === 'darwin';
  const args = reveal ? (mac ? ['-R', target] : [path.dirname(target)]) : [target];
  const child = spawn(mac ? 'open' : 'xdg-open', args, { stdio: 'ignore' });
  child.on('error', () => {});
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;

  try {
    if (await handleLuopan(req, res, url)) return;
    if (await handleAuto(req, res, p)) return;
    if (await handleLuopanCollect(req, res, p)) return;
    if (await handleDrain(req, res, p)) return;
    if (p === '/api/init' && req.method === 'GET') {
      const skillOk = fs.existsSync(path.join(SKILL, 'scripts/capture.cjs')) &&
        fs.existsSync(path.join(SKILL, 'scripts/resolve.py')) &&
        fs.existsSync(path.join(SKILL, 'scripts/download.py')) &&
        fs.existsSync(path.join(SKILL, 'scripts/verify.py')) &&
        fs.existsSync(NORMALIZE) &&
        fs.existsSync(PLAYWRIGHT) && fs.existsSync(PYTHON);
      return json(res, 200, { ...config, skillOk, cores: os.cpus().length, suffix: SUFFIX,
        runningJob: [...jobs.values()].find((j) => !j.finishedAt)?.id || null,
        lastJob: [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt)[0]?.id || null });
    }

    if (p === '/api/list-dir' && req.method === 'GET') {
      try {
        return json(res, 200, listDirs(url.searchParams.get('path')));
      } catch (e) {
        return json(res, 400, { error: e.message || '读取文件夹失败' });
      }
    }

    if (p === '/api/mkdir' && req.method === 'POST') {
      const b = await body(req);
      try {
        return json(res, 200, { path: makeDir(b.parent, b.name) });
      } catch (e) {
        const msg = e.code === 'EEXIST' ? '已存在同名文件夹' : (e.message || '创建失败');
        return json(res, 400, { error: msg });
      }
    }

    if (p === '/api/outdir' && req.method === 'POST') {
      const b = await body(req);
      const dir = expandPath(b.dir);
      const existed = fs.existsSync(dir);
      if (!existed) {
        try {
          fs.mkdirSync(dir, { recursive: true });
        } catch (e) {
          return json(res, 400, { error: '这个位置不可用：' + (e.code === 'EACCES' ? '没有写入权限' : e.message) });
        }
      } else if (!fs.statSync(dir).isDirectory()) {
        return json(res, 400, { error: '这是一个文件，不是文件夹' });
      }
      config.outDir = dir;
      config.recentDirs = [dir, ...config.recentDirs.filter((d) => d !== dir)].slice(0, 6);
      saveConfig();
      return json(res, 200, { path: dir, recentDirs: config.recentDirs, created: !existed });
    }

    if (p === '/api/pending' && req.method === 'GET') {
      return json(res, 200, pendingPayload());
    }

    if (p === '/api/pending' && req.method === 'POST') {
      if (req.headers.origin && !['http://127.0.0.1:', 'http://localhost:'].some(base => req.headers.origin === base + PORT)) {
        return json(res, 403, { error: '来源不允许' });
      }
      const b = await body(req);
      const q = readQueue();
      if (typeof b.activate === 'string') {
        const name = b.activate.trim();
        if (!name || !q.groups[name]) return json(res, 400, { error: '没有这个商品分组' });
        q.active = name;
        saveQueue(q);
        syncOutDir(q.dirs[name]);
        return json(res, 200, pendingPayload());
      }
      const name = String(b.group || q.active || '').trim();
      if (!name) return json(res, 400, { error: '商品名不能为空' });
      const incoming = String(b.text || '').match(/https:\/\/www\.douyin\.com\/video\/[1-9]\d{14,21}(?!\d)/g) || [];
      if (!incoming.length) return json(res, 400, { error: '没有找到抖音视频链接' });
      if (!q.groups[name]) { q.groups[name] = []; ensureDirs(q); }
      const previous = q.groups[name];
      const next = [...new Set([...previous, ...incoming])];
      const added = next.length - previous.length;
      if (added) q.groups[name] = next;
      const switchTo = !!(b.group && String(b.group).trim());
      if (switchTo) q.active = name;
      if (added || switchTo) saveQueue(q);
      if (switchTo) syncOutDir(q.dirs[name]);
      return json(res, 200, { ...pendingPayload(), added });
    }

    if (p === '/api/jobs' && req.method === 'POST') {
      const b = await body(req);
      const fromPending = typeof b.pendingFirst === 'string';
      if (!fromPending && (!Array.isArray(b.links) || !b.links.some(s => String(s).trim()))) {
        return json(res, 400, { error: '没有有效链接' });
      }
      if ([...jobs.values()].some(j => !j.finishedAt)) return json(res, 409, { error: '有一个任务正在运行' });
      let captureEnv;
      try { captureEnv = await prepareCaptureBrowser(); }
      catch (error) { return json(res, 503, { error: error.message }); }
      let inputs;
      if (fromPending) {
        if (req.headers.origin && !['http://127.0.0.1:', 'http://localhost:'].some(base => req.headers.origin === base + PORT)) {
          return json(res, 403, { error: '来源不允许' });
        }
        inputs = pendingLinks().slice(0, PENDING_BATCH_SIZE);
        if (inputs[0] !== b.pendingFirst) return json(res, 409, { error: '待下载列表已更新，请重新提交' });
      } else {
        inputs = (b.links || []).map((s) => String(s).trim()).filter(Boolean);
      }
      if (!inputs.length) return json(res, 400, { error: '没有有效链接' });
      if (inputs.length > 50) return json(res, 400, { error: '一次最多 50 条' });
      // 从待下载清单提交时，保存位置只认当前商品 tab 绑定的目录，
      // 忽略页面传来的 outDir，避免切换商品后下到别的文件夹。
      const q = readQueue();
      const outDir = String(fromPending ? (q.dirs[q.active] || '') : (b.outDir || config.outDir)).replace(/\/$/, '');
      if (!outDir || !path.isAbsolute(outDir)) {
        return json(res, 400, { error: fromPending ? '当前商品未绑定保存位置' : '保存位置必须是绝对路径' });
      }
      fs.mkdirSync(outDir, { recursive: true });
      const active = [...jobs.values()].find((j) => !j.finishedAt);
      if (active) return json(res, 409, { error: '有一个任务正在运行，等它结束或先取消' });
      config.outDir = outDir;
      config.recentDirs = [outDir, ...config.recentDirs.filter((d) => d !== outDir)].slice(0, 6);
      config.concurrency = Math.max(1, Math.min(4, Number(b.concurrency) || 2));
      config.doVerify = b.doVerify !== false;
      saveConfig();
      const job = new Job({
        inputs, outDir, concurrency: config.concurrency, doVerify: config.doVerify,
      });
      job.captureEnv = captureEnv;
      if (fromPending) {
        job.fromPending = true;
        persistJob(job);
        markSubmitted(q.active, inputs);
      }
      jobs.set(job.id, job);
      runJob(job);
      return json(res, 200, job.snapshot());
    }

    const mJob = p.match(/^\/api\/jobs\/([\w-]+)$/);
    if (mJob && req.method === 'GET') {
      const job = jobs.get(mJob[1]);
      return job ? json(res, 200, job.snapshot()) : json(res, 404, { error: '任务不存在' });
    }

    const mStream = p.match(/^\/api\/jobs\/([\w-]+)\/stream$/);
    if (mStream) {
      const job = jobs.get(mStream[1]);
      if (!job) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify(job.snapshot())}\n\n`);
      if (!clients.has(job.id)) clients.set(job.id, new Set());
      clients.get(job.id).add(res);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 20000);
      req.on('close', () => { clearInterval(ping); clients.get(job.id)?.delete(res); });
      return;
    }

    const mCancel = p.match(/^\/api\/jobs\/([\w-]+)\/cancel$/);
    if (mCancel && req.method === 'POST') {
      const job = jobs.get(mCancel[1]);
      if (!job) return json(res, 404, { error: '任务不存在' });
      job.canceled = true;
      for (const c of job.children) { try { c.kill('SIGTERM'); } catch {} }
      for (const it of job.items) if (it.state === 'queued') it.state = 'canceled';
      job.finishedAt = Date.now();
      job.touch();
      return json(res, 200, { ok: true });
    }

    const mRetry = p.match(/^\/api\/jobs\/([\w-]+)\/retry$/);
    if (mRetry && req.method === 'POST') {
      const job = jobs.get(mRetry[1]);
      if (!job) return json(res, 404, { error: '任务不存在' });
      const b = await body(req).catch(() => ({}));
      if ([...jobs.values()].some(j => !j.finishedAt)) return json(res, 409, { error: '有一个任务正在运行' });
      let captureEnv;
      try { captureEnv = await prepareCaptureBrowser(); }
      catch (error) { return json(res, 503, { error: error.message }); }
      if ([...jobs.values()].some(j => !j.finishedAt)) return json(res, 409, { error: '有一个任务正在运行' });
      const idxSet = (b.indices && Array.isArray(b.indices)) ? new Set(b.indices) : null;
      let n = 0;
      for (const it of job.items) {
        if (it.state !== 'failed') continue;
        if (idxSet && !idxSet.has(it.index)) continue;
        const target = it.file || path.join(job.outDir, `${it.id}${SUFFIX}.mp4`);
        cleanPart(target); // 清掉上次失败留的 .part/.seg 残片，避免前缀不匹配
        job.claimed.delete(it.id); // 解除首次尝试时登记的去重锁，允许重跑
        it.state = 'queued';
        delete it.error; delete it.note; delete it.fallbackDetail; delete it.qcWarn;
        it.progress = 0; it.bytes = 0; it.steps = {}; it.startedAt = null; it.endedAt = null;
        n++;
      }
      if (!n) return json(res, 200, { ok: true, retried: 0, message: '没有可重试的失败项' });
      job.captureEnv = captureEnv;
      job.canceled = false;
      job.finishedAt = null; // 重新标记为进行中，前端据此恢复进度展示
      job.touch();
      runJob(job);
      return json(res, 200, { ok: true, retried: n });
    }

    if (p === '/api/reveal' && req.method === 'POST') {
      const b = await body(req);
      if (b.file && fs.existsSync(b.file)) openLocation(b.file, true);
      return json(res, 200, { ok: true });
    }

    if (p === '/api/open-dir' && req.method === 'POST') {
      const b = await body(req);
      if (b.dir && fs.existsSync(b.dir)) openLocation(b.dir, false);
      return json(res, 200, { ok: true });
    }

    // 静态文件
    let file = p === '/' ? '/index.html' : p;
    const abs = path.join(PUBLIC, path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
    if (!abs.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
    if (!fs.existsSync(abs)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(abs)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    return fs.createReadStream(abs).pipe(res);
  } catch (e) {
    json(res, 500, { error: String(e.message || e) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`无界视频 · 批量获取  →  http://127.0.0.1:${PORT}`);
});
