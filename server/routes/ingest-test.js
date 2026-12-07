'use strict';
/**
 * 素材入库测试：完整走「下载 → 切片 → 本地ASR → 大模型HEC」链路，
 * 但产物落在 raw/.ingest-test-<session>/（素材库扫描会跳过点号目录，等于不入库），
 * 并把分段决策过程、HEC、大模型产出、ASR 等全部汇总出来供策略迭代。
 */
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { requireAuth } = require('../auth');
const config = require('../config');

const router = express.Router();
router.use(requireAuth);

const ROOT = config.paths.root;
const RAW = config.paths.raw;                    // /Volumes/HDD/raw
const TEST_ROOT = path.join(RAW, '.ingest-test');
const SEGMENT_SCRIPT = path.join(ROOT, 'scripts', 'auto-segment-tag.py');
const SEGMENT_PYTHON = path.join(ROOT, 'vendor', 'commerce-video-diagnosis', '.venv', 'bin', 'python');
const WUJIE_PORT = Number(process.env.HUB_WUJIE_PORT || 3000);
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 测试产物保留 7 天

fs.mkdirSync(TEST_ROOT, { recursive: true });

function safeSession(id) {
  return /^\d{13}$/.test(String(id || '')) && String(id).length === 13;
}
function sessionDir(id) { return path.join(TEST_ROOT, String(id)); }
function sessionMeta(id) {
  try { return JSON.parse(fs.readFileSync(path.join(sessionDir(id), 'session.json'), 'utf8')); }
  catch { return null; }
}
function writeSession(id, meta) {
  const target = path.join(sessionDir(id), 'session.json');
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
  fs.renameSync(tmp, target); // 原子替换，避免轮询读到半截 JSON
}

/** 清理过期会话（尽力而为） */
function prune() {
  try {
    const now = Date.now();
    for (const d of fs.readdirSync(TEST_ROOT, { withFileTypes: true })) {
      if (!d.isDirectory() || !safeSession(d.name)) continue;
      if (now - Number(d.name) > SESSION_TTL_MS) fs.rmSync(path.join(TEST_ROOT, d.name), { recursive: true, force: true });
    }
  } catch {}
}

/** 从 wujie 拿 job 快照 */
async function wujieJob(jobId) {
  const r = await fetch(`http://127.0.0.1:${WUJIE_PORT}/api/jobs/${encodeURIComponent(jobId)}`,
    { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error('下载服务任务查询失败: ' + r.status);
  return r.json();
}

/** 跑切片脚本（含诊断导出、ASR、大模型HEC），返回 stdout/stderr */
function runSegment(video, outDir, productId, productAdjective) {
  return new Promise((resolve) => {
    const args = [SEGMENT_SCRIPT, '--video', video, '--product-id', productId,
      '--out', outDir, '--raw-root', TEST_ROOT, '--diagnostics', '--force'];
    if (productAdjective) args.push('--product-adjective', productAdjective);
    const child = spawn(SEGMENT_PYTHON, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', e => resolve({ ok: false, error: String(e.message || e), stdout, stderr }));
    child.on('close', code => resolve({ ok: code === 0, code, stdout, stderr }));
  });
}

/** 读一个视频切片的完整诊断产物 */
function readVideoDiagnostics(segDir, videoId) {
  const out = { videoId, segDir: path.relative(RAW, segDir) };
  const readJson = (name, key) => {
    try { out[key] = JSON.parse(fs.readFileSync(path.join(segDir, name), 'utf8')); return true; }
    catch { return false; }
  };
  readJson('tags.json', 'tags');
  readJson('segmentation_process.json', 'segmentationProcess');
  try { out.report = fs.readFileSync(path.join(segDir, '分段打标报告.md'), 'utf8'); } catch {}
  // 切片/帧文件清单（相对路径），供前端预览
  const listFiles = (sub) => {
    try { return fs.readdirSync(path.join(segDir, sub)).filter(f => /\.(mp4|jpg|png)$/i.test(f)).sort(); }
    catch { return []; }
  };
  out.clips = listFiles('clips');
  out.frames = listFiles('frames');
  return out;
}

/** 汇总会话结果 */
function collectResult(id) {
  const dir = sessionDir(id);
  const meta = sessionMeta(id);
  if (!meta) return null;
  const videos = [];
  try {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const segDir = path.join(dir, d.name, 'segments');
      if (!d.isDirectory() || d.name.startsWith('.') || d.name === 'downloads') continue;
      if (!fs.existsSync(segDir)) continue;
      for (const v of fs.readdirSync(segDir, { withFileTypes: true })) {
        if (!v.isDirectory()) continue;
        videos.push(readVideoDiagnostics(path.join(segDir, v.name), v.name));
      }
    }
  } catch {}
  return { ...meta, videos };
}

/* ---------- 路由 ---------- */

// 启动一次测试：下载（不入库）→ 工具台接管切片与诊断
router.post('/start', async (req, res) => {
  prune();
  const productId = String(req.body?.productId || '').trim();
  const adjective = String(req.body?.adjective || '').trim();
  const links = Array.isArray(req.body?.links) ? req.body.links.map(s => String(s).trim()).filter(Boolean) : [];
  if (!productId) return res.status(400).json({ error: '请填商品 ID' });
  if (!links.length) return res.status(400).json({ error: '请填至少一个视频链接' });
  const id = String(Date.now());
  const dir = sessionDir(id);
  const downloadDir = path.join(dir, 'downloads');
  fs.mkdirSync(downloadDir, { recursive: true });
  writeSession(id, {
    id, productId, adjective, links, createdAt: new Date().toISOString(),
    status: 'downloading', jobId: null, videos: [],
  });
  try {
    const r = await fetch(`http://127.0.0.1:${WUJIE_PORT}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ links, outDir: downloadDir, productAdjective: adjective, skipSegment: true, doVerify: true }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || '下载服务拒绝任务: ' + r.status);
    const meta = sessionMeta(id);
    meta.jobId = data.id;
    writeSession(id, meta);
    res.json({ sessionId: id, jobId: data.id });
  } catch (e) {
    const meta = sessionMeta(id);
    meta.status = 'failed';
    meta.error = '启动下载失败：' + e.message;
    writeSession(id, meta);
    res.status(502).json({ error: meta.error });
  }
});

// 查询进度/结果。前端轮询：status=downloading→running→done/failed
router.get('/result/:id', async (req, res) => {
  const id = req.params.id;
  if (!safeSession(id)) return res.status(400).json({ error: '会话 ID 无效' });
  const meta = sessionMeta(id);
  if (!meta) return res.status(404).json({ error: '会话不存在或已过期' });

  // 下载阶段
  if (meta.status === 'downloading' && meta.jobId) {
    try {
      const job = await wujieJob(meta.jobId);
      const s = job.summary || {};
      meta.download = { done: s.done, total: s.total, failed: s.failed, running: s.running, seconds: s.seconds };
      if (job.finishedAt || (!s.running && s.total > 0 && s.done + s.failed + s.exists + s.duplicate >= s.total)) {
        meta.status = 'segmenting';
        meta.finishedAt = job.finishedAt ? new Date(job.finishedAt).toISOString() : new Date().toISOString();
      }
      writeSession(id, meta);
    } catch (e) {
      meta.downloadError = e.message; // 下载服务短暂不可达，保留 downloading 让前端继续轮询
    }
  }

  // 切片阶段：对每个下载好的视频跑一次（幂等：已有 tags.json 则跳过，除非强制）
  if (meta.status === 'segmenting') {
    const downloadDir = path.join(sessionDir(id), 'downloads');
    let files = [];
    try { files = fs.readdirSync(downloadDir).filter(f => /\.(mp4|mov|mkv|webm|m4v)$/i.test(f)); } catch {}
    const segRoot = path.join(sessionDir(id), meta.productId, 'segments');
    fs.mkdirSync(segRoot, { recursive: true });
    meta.steps = meta.steps || [];
    for (const f of files) {
      const videoId = path.basename(f, path.extname(f));
      const segDir = path.join(segRoot, videoId);
      const key = 'seg:' + videoId;
      if (meta.steps.includes(key)) continue;
      const r = await runSegment(path.join(downloadDir, f), segDir, meta.productId, meta.adjective);
      meta.steps.push(key);
      const stepLog = { videoId, ok: r.ok, tail: String(r.stdout || '').split('\n').filter(Boolean).slice(-6) };
      if (!r.ok) stepLog.error = String(r.stderr || r.error || '').slice(-400);
      meta.steps.push(stepLog);
      writeSession(id, meta);
    }
    meta.status = 'done';
    writeSession(id, meta);
  }

  const result = collectResult(id);
  res.json(result || meta);
});

// 强制重跑某个视频的测试（换策略后迭代）：删掉该视频的切片产物，重新切片
router.post('/rerun/:id', async (req, res) => {
  const id = req.params.id;
  if (!safeSession(id)) return res.status(400).json({ error: '会话 ID 无效' });
  const meta = sessionMeta(id);
  if (!meta) return res.status(404).json({ error: '会话不存在' });
  const videoId = String(req.body?.videoId || '').trim();
  if (!/^[A-Za-z0-9_-]+$/.test(videoId)) return res.status(400).json({ error: 'videoId 无效' });
  const downloadDir = path.join(sessionDir(id), 'downloads');
  const segDir = path.join(sessionDir(id), meta.productId, 'segments', videoId);
  const videoFile = path.join(downloadDir, videoId + '.mp4');
  if (!fs.existsSync(videoFile)) return res.status(404).json({ error: '找不到原视频' });
  try { fs.rmSync(segDir, { recursive: true, force: true }); } catch {}
  const r = await runSegment(videoFile, segDir, meta.productId, meta.adjective);
  res.json({ ok: r.ok, tail: String(r.stdout || '').split('\n').filter(Boolean).slice(-8),
    error: r.ok ? undefined : String(r.stderr || r.error || '').slice(-400), result: collectResult(id) });
});

// 读会话内文件（缩略图 / 原始 JSON / 报告）。严格限定在会话目录内。
router.get('/file', (req, res) => {
  const id = String(req.query.session || '');
  const video = String(req.query.video || '');
  const f = String(req.query.f || '');
  if (!safeSession(id) || !/^[A-Za-z0-9_-]+$/.test(video)) return res.status(400).json({ error: '参数无效' });
  const meta = sessionMeta(id);
  if (!meta) return res.status(404).json({ error: '会话不存在' });
  const base = path.join(sessionDir(id), meta.productId, 'segments', video);
  const target = path.resolve(base, f);
  if (!target.startsWith(path.resolve(base) + path.sep)) return res.status(400).json({ error: '路径越界' });
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return res.status(404).json({ error: '文件不存在' });
  const ext = path.extname(target).toLowerCase();
  const type = ext === '.json' ? 'application/json; charset=utf-8'
    : ext === '.md' ? 'text/markdown; charset=utf-8'
    : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.png' ? 'image/png' : 'application/octet-stream';
  res.setHeader('Content-Type', type);
  if (ext === '.jpg' || ext === '.png' || ext === '.jpeg') res.setHeader('Cache-Control', 'public, max-age=60');
  fs.createReadStream(target).pipe(res);
});

// 历史测试会话列表
router.get('/sessions', (_req, res) => {
  prune();
  const list = [];
  try {
    for (const d of fs.readdirSync(TEST_ROOT, { withFileTypes: true })) {
      if (!d.isDirectory() || !safeSession(d.name)) continue;
      const m = sessionMeta(d.name);
      if (m) list.push({ id: m.id, productId: m.productId, status: m.status, createdAt: m.createdAt, linkCount: (m.links || []).length });
    }
  } catch {}
  list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  res.json(list.slice(0, 30));
});

module.exports = router;
