'use strict';
/**
 * 视频生成：任务队列 + 成品浏览
 *
 * 分工：本服务只负责「接单 + 展示」，不负责真正的视频生成。
 *   1) 用户在「视频生成」页选商品 + 填提示词 → 提交任务进队列（落盘 jobs.json）；
 *   2) WorkBuddy 读队列 → 按用户提供的流程文件生成视频 → 落到 <商品目录>/生成视频/ → 标记任务完成；
 *   3) 「成品视频」页扫描这些目录，列出 / 预览 / 下载成品。
 *
 * 流程文件 = Montage 主控工作流 SOP（阶段 0→1→2→3→4A/4B/4C，带验收门禁），由 WorkBuddy 在会话里执行；
 * 本服务不臆测生成逻辑，只把「任务 + 流程文件路径 + 环境路径 + 该商品切片清单」打包成领单上下文。
 */
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { requireAuth } = require('../auth');
const { audit } = require('../store');
const config = require('../config');
const runner = require('../videogen-runner');

const router = express.Router();
router.use(requireAuth);

const RAW = config.paths.raw;                                   // /Volumes/HDD/raw
const QUEUE_DIR = path.join(config.paths.ssd, 'videogen');      // 队列跟数据库同盘（外置盘）
const QUEUE_FILE = path.join(QUEUE_DIR, 'jobs.json');
const LOG_DIR = path.join(QUEUE_DIR, 'logs');                    // 执行日志：排障用，逐条记录阶段/工具调用
const OUTPUT_FOLDER = process.env.VIDEOGEN_OUTPUT_FOLDER || '生成视频';
// 成品根目录默认跟随商品目录（raw）；要放别的盘，设 VIDEOGEN_OUTPUT_ROOT 覆盖即可
const OUTPUT_ROOT = path.resolve(process.env.VIDEOGEN_OUTPUT_ROOT || RAW);
const VIDEO_EXT = config.videoExt;
const VIDEO_MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/x-m4v', '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.webm': 'video/webm',
};

// ---- 执行环境：WorkBuddy 领单后按 Montage.md 阶段 0→4A/4B/4C 执行，这些是入口路径 ----
const SOP_ROOT = process.env.VIDEOGEN_SOP_ROOT || '/Users/chenrun/WorkBuddy/2026-12-15-22-14-00';
const SOP = {
  workflow: process.env.VIDEOGEN_WORKFLOW_FILE ||
    path.join(SOP_ROOT, 'doc', 'workflow', 'Montage.md'),
  // Montage 自己的模块化知识库：各阶段只按需读取这里的 1–3 份分册
  workflowKnowledgeDir: path.join(SOP_ROOT, 'doc', 'workflow', '知识库'),
  ffmpeg: path.join(SOP_ROOT, 'tools', 'ffmpeg_pkg', 'imageio_ffmpeg', 'binaries', 'ffmpeg-macos-aarch64-v9.0'),
  voiceDir: path.join(SOP_ROOT, 'doc', '配音交接', 'outputs', '暖宝宝参考女声'),
  voiceVenvPython: path.join(SOP_ROOT, 'doc', '配音交接', 'outputs', '暖宝宝参考女声', '.venv', 'bin', 'python'),
  voiceModel: path.join(SOP_ROOT, 'doc', '配音交接', 'outputs', '暖宝宝参考女声', '模型'),
  // 旧实战资料（只当案例模板；流程与参数一律以 Montage.md + workflowKnowledgeDir 为准）
  knowledgeDir: path.join(SOP_ROOT, 'doc', '剪辑交接', '03_knowledge_base'),
  scriptsDir: path.join(SOP_ROOT, 'doc', '剪辑交接', '04_scripts'),
  exampleWorkDir: path.join(SOP_ROOT, '椰奶麦片二创', 'work'),
};

fs.mkdirSync(QUEUE_DIR, { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });

// 运行中的 CLI 子进程：jobId -> ChildProcess（进程内跟踪，重启后由 recoverRunning 处理）
const running = new Map();

/** 把一条进度事件写回任务：更新 stage/note，并追加到 progress 轨迹 */
function applyEvent(jobId, ev) {
  const jobs = readJobs();
  const job = jobs.find(j => j.id === jobId);
  if (!job) return;
  const now = new Date().toISOString();
  job.progress = job.progress || [];
  if (ev.kind === 'progress') {
    // 计时：阶段号变化 = 进入新阶段，阶段用时清零重新起算；同一阶段内的门禁进度不重置
    const prevStage = job.stage && job.stage.current;
    if (prevStage !== ev.stage || !job.stageStartedAt) job.stageStartedAt = now;
    job.stage = { current: ev.stage, total: ev.total, label: ev.label, detail: ev.detail, at: now };
    job.note = `[阶段 ${ev.stage}/${ev.total}] ${ev.label}：${ev.detail}`.slice(0, 500);
    job.progress.push({ at: now, stage: ev.stage, label: ev.label, detail: ev.detail });
  } else if (ev.kind === 'activity') {
    const brief = (ev.text || (ev.tools || []).map(t => '工具:' + t).join(' ')).slice(0, 120);
    if (brief) {
      job.currentAction = brief;
      job.note = brief;
    }
  } else if (ev.kind === 'failed') {
    job.status = 'failed';
    job.note = '失败：' + ev.detail;
    job.finishedAt = now;
    job.progress.push({ at: now, kind: 'failed', detail: ev.detail });
  } else if (ev.kind === 'result') {
    job.resultSummary = ev.detail;
  }
  if (job.progress.length > 200) job.progress = job.progress.slice(-200);
  job.updatedAt = now;
  writeJobs(jobs);
}

/** 真正拉起 CLI 执行一条任务 */
function startExecution(job) {
  if (running.has(job.id)) return;
  // 计时起点：每次真正拉起 CLI 都重置总时长与阶段时长（含重试）
  const startedAt = new Date().toISOString();
  {
    const jobs = readJobs();
    const j = jobs.find(x => x.id === job.id);
    if (j) { j.startedAt = startedAt; j.stageStartedAt = null; j.updatedAt = startedAt; writeJobs(jobs); }
  }
  const ctx = {
    cwd: config.paths.root,
    sop: SOP,
    segmentsRoot: path.join(RAW, job.productId, 'segments'),
    clips: productClips(job.productId),
    outputDir: path.join(OUTPUT_ROOT, job.productId, OUTPUT_FOLDER),
    logDir: LOG_DIR,
  };
  const child = runner.launch(job, ctx, {
    onEvent: (jobId, ev) => {
      applyEvent(jobId, ev);
      // 失败事件：终止进程，避免残留
      if (ev.kind === 'failed' && running.has(jobId)) {
        try { running.get(jobId).kill('SIGTERM'); } catch { /* noop */ }
      }
    },
    onExit: (jobId, code, fatalText) => {
      running.delete(jobId);
      const jobs = readJobs();
      const j = jobs.find(x => x.id === jobId);
      if (!j) return;
      const now = new Date().toISOString();
      if (fatalText) {
        j.status = 'failed';
        j.note = '失败：' + fatalText;
      } else if (j.status === 'running') {
        // CLI 正常退出：先确认真的产出了成片，否则不算完成（避免假 done）
        const outs = listOutputs(j.productId).map(o => o.name);
        j.outputFiles = outs;
        if (outs.length) {
          j.status = 'done';
          j.note = (j.resultSummary || 'CLI 执行结束').slice(0, 500);
        } else {
          j.status = 'failed';
          j.note = 'CLI 已退出但没有生成成片，请点重试或查看执行日志定位。';
        }
      }
      j.finishedAt = now;
      j.updatedAt = now;
      writeJobs(jobs);
      audit(j.createdBy || 'system', 'videogen_finish', 'videogen_job', jobId, { status: j.status, code });
    },
  });
  running.set(job.id, child);
  // 把日志文件路径写回任务，供 /jobs/:id/log 接口与排障定位
  if (child.videogenLogFile) {
    const jobs = readJobs();
    const j = jobs.find(x => x.id === job.id);
    if (j) { j.logFile = child.videogenLogFile; j.updatedAt = new Date().toISOString(); writeJobs(jobs); }
  }
}

/** 进程重启后，把上次遗留的 running 任务标记为中断，避免永远卡住 */
function recoverRunning() {
  const jobs = readJobs();
  let changed = false;
  for (const j of jobs) {
    if (j.status === 'running') {
      j.status = 'failed';
      j.note = '执行中断：服务重启，请重新提交任务。';
      j.finishedAt = new Date().toISOString();
      changed = true;
    }
  }
  if (changed) writeJobs(jobs);
}
recoverRunning();

/* ---------- 内部工具 ---------- */
function readJobs() {
  try {
    const v = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}
function writeJobs(jobs) {
  const tmp = QUEUE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(jobs, null, 2));
  fs.renameSync(tmp, QUEUE_FILE);
}
// 商品 ID 允许中文/字母数字/下划线/短横线/点，但禁止路径穿越
function safeId(id) {
  const s = String(id || '').trim();
  return !!s && !/[\\/\0]/.test(s) && s !== '.' && s !== '..';
}
function outputDir(id) { return path.join(OUTPUT_ROOT, id, OUTPUT_FOLDER); }
function listProductIds() {
  const set = new Set();
  for (const root of [RAW, OUTPUT_ROOT]) {
    try {
      for (const d of fs.readdirSync(root, { withFileTypes: true })) {
        if (d.isDirectory() && !d.name.startsWith('.')) set.add(d.name);
      }
    } catch { /* 目录不存在或盘未挂载 */ }
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}
function statVideo(file) {
  try {
    const st = fs.statSync(file);
    return { name: path.basename(file), size: st.size, mtime: st.mtime.toISOString() };
  } catch { return null; }
}
function listOutputs(id) {
  const dir = outputDir(id);
  let out = [];
  try {
    out = fs.readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isFile() && VIDEO_EXT.has(path.extname(d.name).toLowerCase()))
      .map(d => statVideo(path.join(dir, d.name)))
      .filter(Boolean)
      .sort((a, b) => b.mtime.localeCompare(a.mtime));
  } catch { /* 该商品还没有生成视频目录 */ }
  return out;
}
function jobView(j) {
  return { ...j, outputRel: path.join(j.productId || '', OUTPUT_FOLDER) };
}
/** 该商品的切片清单（SOP 阶段 3 选片的输入）：每个视频的段数 + tags.json 路径 */
function productClips(productId) {
  const segRoot = path.join(RAW, productId, 'segments');
  const out = [];
  try {
    for (const v of fs.readdirSync(segRoot, { withFileTypes: true })) {
      if (!v.isDirectory() || v.name.startsWith('.')) continue;
      const tagsPath = path.join(segRoot, v.name, 'tags.json');
      let segmentCount = 0, primaryHec = null, adjective = '';
      try {
        const t = JSON.parse(fs.readFileSync(tagsPath, 'utf8'));
        segmentCount = Array.isArray(t.segments) ? t.segments.length : 0;
        primaryHec = t.primary_hec || null;
        adjective = t.product_adjective || '';
      } catch { /* 该视频还没打标 */ }
      out.push({ videoId: v.name, segmentCount, primaryHec, adjective, tagsPath });
    }
  } catch { /* 商品目录不存在 / 盘未挂载 */ }
  return out.sort((a, b) => a.videoId.localeCompare(b.videoId));
}

/* ---------- 商品 ---------- */
router.get('/products', (_req, res) => {
  const products = listProductIds().map(id => {
    const outs = listOutputs(id);
    // 形容词取该商品任一切片 tags.json 里的 product_adjective，与商品库页同源
    const adjective = (productClips(id).find(c => c.adjective) || {}).adjective || '';
    return {
      productId: id,
      adjective,
      outputCount: outs.length,
      latestOutputAt: outs.length ? outs[0].mtime : null,
    };
  });
  res.json({ total: products.length, products, outputRoot: OUTPUT_ROOT, outputFolder: OUTPUT_FOLDER });
});

/* ---------- 任务队列：提交 / 查看 / 领取 / 更新 ---------- */
router.post('/jobs', (req, res) => {
  const productId = String(req.body?.productId || '').trim();
  const prompt = String(req.body?.prompt || '').trim();
  if (!safeId(productId)) return res.status(400).json({ error: '请选择有效商品' });
  if (!prompt) return res.status(400).json({ error: '请填提示词' });

  const jobs = readJobs();
  const job = {
    id: `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    productId,
    prompt,
    status: 'pending',                 // pending → running → done / failed
    createdBy: req.user?.id || null,
    createdByName: req.user?.name || '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    note: '',
    outputFiles: [],
  };
  jobs.unshift(job);
  writeJobs(jobs);
  audit(req.user?.id, 'videogen_submit', 'videogen_job', job.id, { productId, prompt });
  // 立即派单：提交即拉起 CLI 后台执行，状态转 running
  job.status = 'running';
  job.note = '已派单，CLI 正在启动…';
  const cur = readJobs();
  const idx = cur.findIndex(j => j.id === job.id);
  if (idx >= 0) { cur[idx] = { ...cur[idx], status: 'running', note: job.note, updatedAt: new Date().toISOString() }; writeJobs(cur); }
  startExecution(job);
  res.json({ ok: true, job: jobView(job) });
});

router.get('/jobs', (req, res) => {
  const jobs = readJobs();
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  res.json({ total: jobs.length, jobs: jobs.slice(0, limit).map(jobView) });
});

/** 单任务进度轮询（前端高频拉取） */
router.get('/jobs/:id', (req, res) => {
  const job = readJobs().find(j => j.id === req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在' });
  res.json({ job: jobView(job), running: running.has(job.id) });
});

/** 执行日志：排障用，返回工具调用统计 + 最近 N 条日志，快速判断卡在哪个阶段/是否循环 */
router.get('/jobs/:id/log', (req, res) => {
  const job = readJobs().find(j => j.id === req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在' });
  const file = job.logFile || path.join(LOG_DIR, `${String(job.id).replace(/[^\w-]/g, '_')}.jsonl`);
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { /* 无日志 */ }
  const tail = Math.min(Number(req.query.tail) || 80, 500);
  const recent = lines.slice(-tail).map(s => { try { return JSON.parse(s); } catch { return { raw: s }; } });
  // 工具调用统计：ViewImage 异常高 = 看图死循环的直接证据
  const counts = Object.create(null);
  for (const s of lines) {
    try { const o = JSON.parse(s); if (o.kind === 'tool') counts[o.name] = (counts[o.name] || 0) + 1; } catch { /* 忽略 */ }
  }
  res.json({ jobId: job.id, logFile: file, totalLines: lines.length, toolCounts: counts, lines: recent });
});

/** 手动补跑：把 failed / done 任务重新拉起（额度恢复后重试） */
router.post('/jobs/:id/retry', (req, res) => {
  const jobs = readJobs();
  const job = jobs.find(j => j.id === req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在' });
  if (running.has(job.id)) return res.status(409).json({ error: '任务正在执行中' });
  job.status = 'running';
  job.note = '手动补跑，CLI 正在启动…';
  job.finishedAt = null;
  job.updatedAt = new Date().toISOString();
  writeJobs(jobs);
  startExecution(job);
  res.json({ ok: true, job: jobView(job) });
});

/**
 * WorkBuddy 领取待办：一次性返回 pending 任务 + Montage 执行上下文。
 * 每条任务附带该商品的切片清单，领单后无需再找路径，直接按 Montage 阶段 0→4C 开工。
 */
router.get('/pending', (_req, res) => {
  const pending = readJobs().filter(j => j.status === 'pending');
  const jobs = pending.map(j => ({
    ...jobView(j),
    segmentsRoot: path.join(RAW, j.productId, 'segments'),
    clips: productClips(j.productId),
    outputDir: path.join(OUTPUT_ROOT, j.productId, OUTPUT_FOLDER),
  }));
  res.json({
    sop: SOP,
    outputRoot: OUTPUT_ROOT,
    outputFolder: OUTPUT_FOLDER,
    products: listProductIds(),
    pending: jobs,
  });
});

/** WorkBuddy 写回执行结果 / 状态 */
router.patch('/jobs/:id', (req, res) => {
  const jobs = readJobs();
  const job = jobs.find(j => j.id === req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在' });
  const { status, note, outputFiles } = req.body || {};
  if (status) job.status = String(status);
  if (note !== undefined) job.note = String(note);
  if (Array.isArray(outputFiles)) job.outputFiles = outputFiles.map(String);
  job.updatedAt = new Date().toISOString();
  writeJobs(jobs);
  audit(req.user?.id, 'videogen_update', 'videogen_job', job.id, { status: job.status, note: job.note });
  res.json({ ok: true, job: jobView(job) });
});

/* ---------- 成品浏览 ---------- */
router.get('/outputs', (req, res) => {
  const only = String(req.query.product || '').trim();
  const ids = only ? (safeId(only) ? [only] : []) : listProductIds();
  const products = ids.map(id => ({ productId: id, outputs: listOutputs(id) })).filter(p => p.outputs.length);
  const total = products.reduce((n, p) => n + p.outputs.length, 0);
  res.json({ total, products, outputRoot: OUTPUT_ROOT, outputFolder: OUTPUT_FOLDER });
});

/** 视频流：支持 Range（拖动播放），download=1 时作为附件下载 */
router.get('/file', (req, res) => {
  const productId = String(req.query.product || '');
  const name = String(req.query.name || '');
  if (!safeId(productId) || !name || /[\\/\0]/.test(name) || name.includes('..')) {
    return res.status(400).json({ error: '参数不合法' });
  }
  const dir = outputDir(productId);
  const file = path.join(dir, name);
  if (path.dirname(file) !== dir) return res.status(400).json({ error: '路径不合法' });
  if (!fs.existsSync(file)) return res.status(404).json({ error: '文件不存在' });

  const st = fs.statSync(file);
  const mime = VIDEO_MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  if (req.query.download === '1') {
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  }
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (m) {
      const start = Math.min(Number(m[1]), st.size - 1);
      const end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
      if (start <= end) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`);
        res.setHeader('Content-Length', end - start + 1);
        return fs.createReadStream(file, { start, end }).pipe(res);
      }
    }
  }
  res.setHeader('Content-Length', st.size);
  fs.createReadStream(file).pipe(res);
});

module.exports = router;
