'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const config = require('./config');

function resolveBin(name) {
  const local = path.join(config.paths.bin, name);
  if (fs.existsSync(local)) return local;
  return name; // 回退到 PATH（部署机 brew install ffmpeg）
}
const FFMPEG = resolveBin('ffmpeg');
const FFPROBE = resolveBin('ffprobe');

function run(bin, args, timeout = 10 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 16 * 1024 * 1024, timeout }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${path.basename(bin)} 执行失败: ${stderr || err.message}`));
      resolve(stdout);
    });
  });
}

function parseFps(s) {
  if (!s || s === '0/0') return null;
  const [a, b] = s.split('/').map(Number);
  if (!b) return a || null;
  return Math.round((a / b) * 1000) / 1000;
}

async function probe(file) {
  const out = await run(FFPROBE, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]);
  const data = JSON.parse(out);
  const video = (data.streams || []).find(s => s.codec_type === 'video');
  const audio = (data.streams || []).find(s => s.codec_type === 'audio');
  return {
    duration: Number(data.format?.duration) || (video?.duration ? Number(video.duration) : null),
    width: video?.width || null,
    height: video?.height || null,
    fps: parseFps(video?.r_frame_rate),
    bitrate: Number(data.format?.bit_rate) || (video?.bit_rate ? Number(video.bit_rate) : null),
    hasAudio: Boolean(audio),
  };
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', c => h.update(c));
    stream.on('end', () => resolve(h.digest('hex')));
    stream.on('error', reject);
  });
}

function clipKey(sourceId, inPoint, outPoint, ext = '.mp4') {
  return `c${sourceId}_${String(inPoint).replace('.', 'p')}-${String(outPoint).replace('.', 'p')}_${Date.now().toString(36)}${ext}`;
}

/**
 * 从成片裁出独立短片文件。优先 -c copy 秒级出片；
 * 关键帧对不齐导致时长不准/丢视频流时，自动退化重编码（forceReencode 可手动强制）。
 */
async function cutClip(srcFile, outFile, inPoint, outPoint, forceReencode = false) {
  const duration = outPoint - inPoint;
  const common = ['-hide_banner', '-loglevel', 'error', '-ss', String(inPoint), '-i', srcFile,
    '-t', String(duration), '-map', '0:v:0', '-map', '0:a?', '-avoid_negative_ts', 'make_zero'];
  if (!forceReencode) {
    try {
      await run(FFMPEG, [...common, '-c', 'copy', '-y', outFile]);
      const m = await probe(outFile);
      // copy 落在非关键帧时可能只出音频或时长错位，必须验证后再接受
      if (m.width && Math.abs(m.duration - duration) <= 0.6) return { ...m, reencoded: false };
    } catch { /* 失败就走重编码 */ }
  }
  await run(FFMPEG, [...common, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-y', outFile]);
  const m = await probe(outFile);
  return { ...m, reencoded: true };
}

/** 把单个切片归一到统一分辨率/帧率/编码，避免 concat 花屏或音画不同步 */
async function normalizeClip(srcFile, outFile, meta, w, h, fps) {
  const args = ['-hide_banner', '-loglevel', 'error', '-i', srcFile];
  const filter = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
  if (meta.hasAudio) {
    args.push('-vf', filter, '-r', String(fps), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-shortest');
  } else {
    args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-vf', filter, '-r', String(fps),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-shortest');
  }
  await run(FFMPEG, [...args, '-y', outFile]);
}

/** 把归一后的片段无损拼接成最终成片 */
async function concatFiles(files, outFile) {
  const listFile = outFile + '.list.txt';
  fs.writeFileSync(listFile, files.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
  try {
    await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile,
      '-c', 'copy', '-movflags', '+faststart', '-y', outFile]);
  } finally {
    fs.rmSync(listFile, { force: true });
  }
  return probe(outFile);
}

module.exports = { FFMPEG, FFPROBE, run, probe, sha256, clipKey, cutClip, normalizeClip, concatFiles };
