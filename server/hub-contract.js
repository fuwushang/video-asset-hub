'use strict';
/**
 * hub-contract-v3.0 导入器（内容库第二层 · 正式方案 B）
 * 严格移植生产端 code/hub_export.py 的 validate_hub_contract_v3：
 *   - 字段必填/禁多、枚举、PTS 与秒级区间、作品身份一致性、clip_id 引用完整性、clip_parts 与 clip_ids 对齐
 * 红线：reuse_file_path 必须 ffprobe 校验为单视频轨、零音频轨、时长误差 ≤ 0.2s；
 *       校验不通过只标注 media_verified=0（事实仍入库供诊断），混剪检索默认只放 verified=1。
 * 幂等：按 (source_video_id, tag_rev) 唯一——同版本重复导入覆盖，不同 tag_rev 并存留痕。
 */
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const db = require('./db');
const config = require('./config');
const { audit } = require('./store');

const CONTRACT_VERSION = 'hub-contract-v3.0';
const CONTENT_ROUTES = ['structured_marketing', 'visual_overlay'];
const AUDIO_PROFILES = ['pure_bgm', 'voiceover_bgm', 'voiceover_only', 'asmr_only', 'silent', null];

// ---------- 校验原语（对齐 Python hub_export.py） ----------
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = v => typeof v === 'number' && Number.isFinite(v);
const int = v => typeof v === 'number' && Number.isInteger(v);
const ident = v => typeof v === 'string' && v.trim().length > 0;
const strings = v => Array.isArray(v) && v.every(x => typeof x === 'string');
const enumOf = (...vals) => v => vals.includes(v);
const nullable = rule => v => v === null || rule(v);
const fingerprint = v => typeof v === 'string' && /^[0-9a-fA-F]{64}$/.test(v);

const WORK_IDENTITY = {
  sub_video_id: ident, source_video_id: ident,
  parent_source_fingerprint: fingerprint, source_fingerprint: fingerprint,
};
const PARENT_RANGE = { parent_start_sec: num, parent_end_sec: num };
const PTS = { start_pts: int, end_pts: int };
const VIDEO_LAYER2 = {
  content_route: enumOf(...CONTENT_ROUTES), hec_applicable: v => typeof v === 'boolean',
  structure_status: enumOf('ready', 'degraded', 'skipped'), structure_sequence: strings,
  content_structure_summary: v => typeof v === 'string', tag_rev: ident,
  diagnosis_record_id: nullable(ident),
};
const VIDEO = {
  ...WORK_IDENTITY, ...PARENT_RANGE, time_offset_sec: num, duration_sec: num,
  time_base: v => typeof v === 'string' && /^[1-9][0-9]*\/[1-9][0-9]*$/.test(v),
  reuse_file_path: ident, file_path: ident, download_url: nullable(v => typeof v === 'string'),
  media_mode: enumOf('copy', 'reencode'), full_asr_text: v => typeof v === 'string',
  audio_profile: enumOf(...AUDIO_PROFILES), audio_profile_status: enumOf('ready', 'unavailable'),
  pinned_top_copy: strings, ocr_status: enumOf('ready_1080x1920', 'timeout', 'skipped', 'no_text_detected'),
  ...VIDEO_LAYER2,
};
const CLIP = {
  clip_id: ident, segment_id: ident, clip_part: nullable(int),
  ...WORK_IDENTITY, ...PARENT_RANGE, local_start_sec: num, local_end_sec: num, ...PTS,
  shot_ids: strings, repeat_group_id: nullable(ident), reuse_file_path: ident,
  clip_rel_path: ident, clip_reuse_policy: enumOf('visual_only'),
  original_audio_present: v => typeof v === 'boolean', audio_reuse_policy: enumOf('mute_before_remix'),
  has_hard_sub: v => typeof v === 'boolean', has_text_logo: v => typeof v === 'boolean',
  asr_text_ref: strings, ocr_status: enumOf('ready_1080x1920', 'timeout', 'skipped', 'no_text_detected'),
  has_top_subtitle: v => typeof v === 'boolean', has_bottom_subtitle: v => typeof v === 'boolean',
  subtitle_tracks: Array.isArray, visual_metrics: isObj, long_take_review: v => typeof v === 'boolean',
};
const SUBTITLE = {
  local_start_sec: num, local_end_sec: num, text: v => typeof v === 'string',
  zone: enumOf('top', 'bottom', 'corner', 'floating', 'disclaimer'), text_kind: ident,
  bbox_1080x1920: v => Array.isArray(v) && v.length === 4 && v.every(num),
  max_line_char_count: int, text_width_ratio: num, position_jumped: v => typeof v === 'boolean',
};
const METRICS = {
  blur_score: nullable(num),
  color_tone: enumOf('cool_bright', 'warm_bright', 'neutral', 'dark', null),
  has_edge_crop_artifact: nullable(v => typeof v === 'boolean'),
};
const DEFECTS = Object.fromEntries(
  ['has_mirrored_text', 'has_native_mosaic', 'has_non_text_graphic', 'is_cluttered_background'].map(k => [k, v => typeof v === 'boolean'])
);
const VISUAL_SPAN = {
  span_id: ident, clip_id: ident, ...PTS, timing: enumOf('sampled'),
  frame_refs: strings, has_face: v => typeof v === 'boolean',
  scene_type: enumOf('真实生活/使用场景', '纯桌面/棚拍', '纯图文/花字界面'),
  shot_method: enumOf('第一视角/手部操作', '真人口播/手持讲解', '商品/细节特写', '真人试用/上身',
    '同框/分屏对比', '痛点/场景空镜', '图文/花字贴片主导'),
  product_contact_stage: enumOf('商品本体', '使用过程', '材质与构造细节', '用后结果', '用前状态',
    '无商品入画', '背书/交易实体信息'),
  product_fill_state: enumOf('满瓶/全新', '半满/使用中', '空瓶/用尽', '不适用'),
  coarse_actions: v => strings(v) && v.length >= 1 && v.length <= 4,
  visual_defects: isObj, visual_summary: ident,
};
const CLIP_PART = { clip_id: ident, ...PTS };
const GROUP = {
  group_id: ident, ordinal: v => int(v) && v >= 1,
  phase: enumOf('H', 'E', 'C', null),
  hec_code: nullable(v => typeof v === 'string' && /^H[1-6]|E[0-7]|C[1-4]$/.test(v)),
  title: ident, ...PTS,
  time_range: v => Array.isArray(v) && v.length === 2 && v.every(num) && v[0] >= 0 && v[0] < v[1],
  clip_ids: strings, clip_parts: Array.isArray, evidence_refs: strings,
  supporting_refs: strings, evidence_status: enumOf('verified', 'unverified'),
};
const TABLES = { clips: CLIP, visual_spans: VISUAL_SPAN, semantic_groups: GROUP };
const NESTED = { subtitle_tracks: SUBTITLE, visual_metrics: METRICS, visual_defects: DEFECTS, clip_parts: CLIP_PART };

/** 严格校验 v3 载荷，返回错误字符串数组（空数组=通过）。逐条对齐 Python 校验器。 */
function validate(payload) {
  const errors = [];
  const checkObject = (row, fields, p) => {
    if (!isObj(row)) { errors.push(`${p}: expected an object`); return false; }
    for (const [key, rule] of Object.entries(fields)) {
      if (!(key in row)) errors.push(`${p}.${key}: missing required field`);
      else if (!(typeof rule === 'function' ? rule(row[key]) : false)) errors.push(`${p}.${key}: invalid value`);
    }
    for (const key of Object.keys(row)) {
      if (!(key in fields)) errors.push(`${p}.${key}: unexpected field`);
    }
    return true;
  };
  const rowsAt = (rows, fields, p) => {
    const out = [];
    if (Array.isArray(rows)) rows.forEach((row, i) => {
      const rp = `${p}[${i}]`;
      if (checkObject(row, fields, rp)) out.push([row, rp]);
    });
    return out;
  };
  const checkRange = (row, sk, ek, p) => {
    const s = row[sk], e = row[ek];
    if (num(s) && num(e) && !(s >= 0 && s < e)) errors.push(`${p}.${sk}/${ek}: expected a nonnegative, increasing range`);
  };
  const topFields = { contract_version: enumOf(CONTRACT_VERSION), video: isObj };
  for (const k of Object.keys(TABLES)) topFields[k] = Array.isArray;
  if (!checkObject(payload, topFields, 'payload')) return errors;

  const video = payload.video;
  if (isObj(video)) {
    checkObject(video, VIDEO, 'video');
    checkRange(video, 'parent_start_sec', 'parent_end_sec', 'video');
    if (video.time_offset_sec !== video.parent_start_sec) errors.push('video.time_offset_sec: must equal parent_start_sec');
    if ('audio_profile' in video && video.audio_profile === null && video.audio_profile_status !== 'unavailable')
      errors.push('video.audio_profile_status: expected unavailable for a null audio_profile');
  }
  const clips = {};
  for (const [clip, p] of rowsAt(payload.clips, CLIP, 'clips')) {
    const rangePairs = [Object.keys(PTS), Object.keys(PARENT_RANGE), ['local_start_sec', 'local_end_sec']];
    for (const [sk, ek] of rangePairs) checkRange(clip, sk, ek, p);
    for (const field of Object.keys(WORK_IDENTITY)) {
      if (isObj(video) && field in video && field in clip && clip[field] !== video[field])
        errors.push(`${p}.${field}: must match video.${field}`);
    }
    const cid = clip.clip_id;
    if (ident(cid)) {
      if (cid in clips) errors.push(`${p}.clip_id: duplicate clip_id ${JSON.stringify(cid)}`);
      clips[cid] = clip;
    }
    if (isObj(clip.visual_metrics)) checkObject(clip.visual_metrics, METRICS, `${p}.visual_metrics`);
    for (const [track, tp] of rowsAt(clip.subtitle_tracks, SUBTITLE, `${p}.subtitle_tracks`))
      checkRange(track, 'local_start_sec', 'local_end_sec', tp);
  }
  const checkClipId = (cid, p) => {
    if (ident(cid) && cid in clips) return clips[cid];
    errors.push(`${p}: unknown clip_id ${JSON.stringify(cid)}`);
    return null;
  };
  const checkClipRange = (row, p) => {
    checkRange(row, 'start_pts', 'end_pts', p);
    const clip = checkClipId(row.clip_id, `${p}.clip_id`);
    if (clip && int(row.start_pts) && int(row.end_pts) && int(clip.start_pts) && int(clip.end_pts)
      && (row.start_pts < clip.start_pts || row.end_pts > clip.end_pts))
      errors.push(`${p}: PTS range lies outside its clip`);
  };
  for (const [w, p] of rowsAt(payload.visual_spans, VISUAL_SPAN, 'visual_spans')) {
    checkClipRange(w, p);
    if (isObj(w.visual_defects)) checkObject(w.visual_defects, DEFECTS, `${p}.visual_defects`);
  }
  for (const [g, p] of rowsAt(payload.semantic_groups, GROUP, 'semantic_groups')) {
    checkRange(g, 'start_pts', 'end_pts', p);
    const clipIds = g.clip_ids, parts = g.clip_parts;
    const partIds = new Set();
    if (Array.isArray(clipIds)) {
      if (!clipIds.length) errors.push(`${p}.clip_ids: expected at least one clip`);
      clipIds.forEach((cid, i) => checkClipId(cid, `${p}.clip_ids[${i}]`));
    }
    for (const [part, pp] of rowsAt(parts, CLIP_PART, `${p}.clip_parts`)) {
      checkClipRange(part, pp);
      if (ident(part.clip_id)) partIds.add(part.clip_id);
    }
    if (strings(clipIds) && Array.isArray(parts) && new Set(clipIds).size !== partIds.size
        || (strings(clipIds) && Array.isArray(parts) && clipIds.some(c => !partIds.has(c))))
      errors.push(`${p}.clip_parts: clip IDs must match clip_ids`);
  }
  return errors;
}

// ---------- ffprobe 静音版权红线校验 ----------
function probeMedia(absFile, expectedDuration) {
  const FFPROBE = path.join(config.paths.bin, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  let out;
  try {
    out = execFileSync(FFPROBE, ['-v', 'error', '-show_entries', 'stream=codec_type',
      '-show_entries', 'format=duration', '-of', 'json', absFile],
      { encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  } catch (e) {
    return { ok: false, detail: `ffprobe 失败：${String(e.message).slice(0, 160)}` };
  }
  let info;
  try { info = JSON.parse(out); } catch { return { ok: false, detail: 'ffprobe 输出无法解析' }; }
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const vCount = streams.filter(s => s && s.codec_type === 'video').length;
  const aCount = streams.filter(s => s && s.codec_type === 'audio').length;
  const duration = info.format && Number(info.format.duration);
  const problems = [];
  if (vCount !== 1) problems.push(`视频轨 ${vCount} 条（应为 1）`);
  if (aCount !== 0) problems.push(`音频轨 ${aCount} 条（应为 0）`);
  if (num(expectedDuration) && num(duration) && Math.abs(duration - expectedDuration) > 0.2)
    problems.push(`时长误差 ${Math.abs(duration - expectedDuration).toFixed(3)}s（应 ≤ 0.2s）`);
  if (problems.length) return { ok: false, detail: problems.join('；') };
  return { ok: true, detail: `单视频轨/零音频轨/时长 ${Number(duration).toFixed(3)}s` };
}

// ---------- 落库 ----------
const j = v => v == null ? null : JSON.stringify(v);
const b = v => typeof v === 'boolean' ? (v ? 1 : 0) : (v == null ? null : v);

/** 解析本地媒体路径：优先 mediaFiles 显式映射，否则直接用载荷里的绝对路径（存在才校验）。 */
function resolveMedia(video, mediaFiles) {
  const raw = String(video.reuse_file_path || '');
  if (isObj(mediaFiles) && mediaFiles[raw]) return path.resolve(String(mediaFiles[raw]));
  return path.isAbsolute(raw) ? raw : null;
}

/**
 * 导入一份 v3 载荷。options:
 *   mediaFiles: { [reuse_file_path]: 本地绝对路径 } —— 联调时把生产端路径映射到本地静音代理文件
 *   actor: 审计操作者
 * 返回 { videoId, sourceVideoId, tagRev, created, mediaVerified, mediaVerifyDetail, counts }
 */
function importContract(payload, options = {}) {
  const errors = validate(payload);
  if (errors.length) {
    const err = new Error(`契约校验失败（${errors.length} 项）：${errors.slice(0, 8).join(' | ')}`);
    err.code = 'CONTRACT_INVALID'; err.errors = errors;
    throw err;
  }
  const v = payload.video;
  const media = resolveMedia(v, options.mediaFiles);
  const probe = media ? probeMedia(media, v.duration_sec)
    : { ok: false, detail: '本地找不到 reuse_file_path 对应的媒体文件，未做静音校验' };

  // 静音校验不通过不阻止事实入库（诊断端仍可读），但 media_verified=0，混剪检索默认排除。
  let wasExisting = false;
  const run = db.transaction(() => {
    const existing = db.prepare('SELECT id FROM hub_video WHERE source_video_id=? AND tag_rev=?')
      .get(v.source_video_id, v.tag_rev);
    wasExisting = Boolean(existing);
    let videoId;
    const cols = ['source_video_id', 'tag_rev', 'sub_video_id', 'parent_source_fingerprint', 'source_fingerprint',
      'parent_start_sec', 'parent_end_sec', 'time_offset_sec', 'duration_sec', 'time_base', 'reuse_file_path',
      'file_path', 'download_url', 'media_mode', 'full_asr_text', 'audio_profile', 'audio_profile_status',
      'pinned_top_copy', 'ocr_status', 'content_route', 'hec_applicable', 'structure_status',
      'structure_sequence', 'content_structure_summary', 'diagnosis_record_id'];
    const vals = [v.source_video_id, v.tag_rev, v.sub_video_id, v.parent_source_fingerprint, v.source_fingerprint,
      v.parent_start_sec, v.parent_end_sec, v.time_offset_sec, v.duration_sec, v.time_base, v.reuse_file_path,
      v.file_path, v.download_url, v.media_mode, v.full_asr_text, v.audio_profile, v.audio_profile_status,
      j(v.pinned_top_copy), v.ocr_status, v.content_route, b(v.hec_applicable), v.structure_status,
      j(v.structure_sequence), v.content_structure_summary, v.diagnosis_record_id];
    if (existing) {
      videoId = existing.id;
      // 同版本重导：先清四类子表（CASCADE 只沿外键向下，这里显式删保证干净），再覆盖作品字段
      db.prepare('DELETE FROM group_clip WHERE group_row_id IN (SELECT id FROM semantic_group WHERE video_id=?)').run(videoId);
      for (const t of ['semantic_group', 'visual_span', 'hub_clip'])
        db.prepare(`DELETE FROM ${t} WHERE video_id=?`).run(videoId);
      db.prepare(`UPDATE hub_video SET ${cols.map(c => `${c}=?`).join(',')}, media_verified=?, media_verify_detail=?, imported_at=datetime('now') WHERE id=?`)
        .run(...vals, probe.ok ? 1 : 0, probe.detail, videoId);
    } else {
      const info = db.prepare(`INSERT INTO hub_video (${cols.join(',')}, media_verified, media_verify_detail)
        VALUES (${cols.map(() => '?').join(',')}, ?, ?)`).run(...vals, probe.ok ? 1 : 0, probe.detail);
      videoId = Number(info.lastInsertRowid);
    }

    const insertClip = db.prepare(`INSERT OR REPLACE INTO hub_clip
      (video_id, clip_id, segment_id, clip_part, sub_video_id, source_video_id, parent_source_fingerprint,
       source_fingerprint, parent_start_sec, parent_end_sec, local_start_sec, local_end_sec, start_pts, end_pts,
       shot_ids, repeat_group_id, reuse_file_path, clip_rel_path, clip_reuse_policy, original_audio_present,
       audio_reuse_policy, has_hard_sub, has_text_logo, asr_text_ref, ocr_status, has_top_subtitle,
       has_bottom_subtitle, subtitle_tracks, visual_metrics, long_take_review)
      VALUES (${Array(30).fill('?').join(',')})`);
    for (const c of payload.clips) {
      insertClip.run(videoId, c.clip_id, c.segment_id, c.clip_part, c.sub_video_id, c.source_video_id,
        c.parent_source_fingerprint, c.source_fingerprint, c.parent_start_sec, c.parent_end_sec,
        c.local_start_sec, c.local_end_sec, c.start_pts, c.end_pts, j(c.shot_ids), c.repeat_group_id,
        c.reuse_file_path, c.clip_rel_path, c.clip_reuse_policy, b(c.original_audio_present),
        c.audio_reuse_policy, b(c.has_hard_sub), b(c.has_text_logo), j(c.asr_text_ref), c.ocr_status,
        b(c.has_top_subtitle), b(c.has_bottom_subtitle), j(c.subtitle_tracks), j(c.visual_metrics),
        b(c.long_take_review));
    }
    const insertSpan = db.prepare(`INSERT OR REPLACE INTO visual_span
      (video_id, clip_id, span_id, start_pts, end_pts, timing, frame_refs, has_face, scene_type, shot_method,
       product_contact_stage, product_fill_state, coarse_actions, visual_defects, visual_summary)
      VALUES (${Array(15).fill('?').join(',')})`);
    for (const s of payload.visual_spans) {
      insertSpan.run(videoId, s.clip_id, s.span_id, s.start_pts, s.end_pts, s.timing, j(s.frame_refs),
        b(s.has_face), s.scene_type, s.shot_method, s.product_contact_stage, s.product_fill_state,
        j(s.coarse_actions), j(s.visual_defects), s.visual_summary);
    }
    const insertGroup = db.prepare(`INSERT OR REPLACE INTO semantic_group
      (video_id, group_id, ordinal, phase, hec_code, title, start_pts, end_pts, time_range, clip_ids,
       clip_parts, evidence_refs, supporting_refs, evidence_status)
      VALUES (${Array(14).fill('?').join(',')})`);
    const insertGroupClip = db.prepare(`INSERT OR REPLACE INTO group_clip (group_row_id, clip_id, start_pts, end_pts)
      VALUES (?,?,?,?)`);
    for (const g of payload.semantic_groups) {
      const info = insertGroup.run(videoId, g.group_id, g.ordinal, g.phase, g.hec_code, g.title,
        g.start_pts, g.end_pts, j(g.time_range), j(g.clip_ids), j(g.clip_parts), j(g.evidence_refs),
        j(g.supporting_refs), g.evidence_status);
      const gid = Number(info.lastInsertRowid);
      for (const part of (Array.isArray(g.clip_parts) ? g.clip_parts : []))
        insertGroupClip.run(gid, part.clip_id, part.start_pts, part.end_pts);
    }
    return videoId;
  });

  const videoId = run();
  audit(options.actor || 'system', 'hub_contract_import', 'hub_video', videoId, {
    source_video_id: v.source_video_id, tag_rev: v.tag_rev, media_verified: probe.ok,
    counts: { clips: payload.clips.length, visual_spans: payload.visual_spans.length, semantic_groups: payload.semantic_groups.length },
  });
  return {
    videoId, sourceVideoId: v.source_video_id, tagRev: v.tag_rev,
    created: !wasExisting,
    mediaVerified: probe.ok, mediaVerifyDetail: probe.detail,
    counts: { clips: payload.clips.length, visual_spans: payload.visual_spans.length, semantic_groups: payload.semantic_groups.length },
  };
}

module.exports = { validate, probeMedia, importContract, CONTRACT_VERSION, CONTENT_ROUTES };
