'use strict';
/** hub-contract-v3.0 内容库查询接口：导入 / 作品 / B轴查片 / A轴查结构 / 统计 */
const express = require('express');
const db = require('../db');
const hc = require('../hub-contract');

const router = express.Router();
const parseJson = (v, fallback) => { try { return JSON.parse(v) ?? fallback; } catch { return fallback; } };
const boolParam = v => v === '1' || v === 'true' || v === true;

/** 每个 source_video_id 只取最新 tag_rev（按导入时间、id 倒序） */
const LATEST = `FROM hub_video v WHERE v.id = (
  SELECT id FROM hub_video v2 WHERE v2.source_video_id = v.source_video_id
  ORDER BY v2.imported_at DESC, v2.id DESC LIMIT 1)`;

// ① 导入载荷（诊断/联调用，正式入库）
router.post('/import', (req, res) => {
  try {
    const payload = req.body && req.body.payload ? req.body.payload : req.body;
    const options = {
      mediaFiles: req.body && req.body.mediaFiles,
      actor: req.user ? req.user.id : 'system',
    };
    const result = hc.importContract(payload, options);
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(e.code === 'CONTRACT_INVALID' ? 422 : 500).json({
      ok: false, error: e.message, code: e.code || 'IMPORT_FAILED', errors: e.errors || [],
    });
  }
});

// ①-b 只校验不入库（联调/预检）
router.post('/validate', (req, res) => {
  const payload = req.body && req.body.payload ? req.body.payload : req.body;
  const errors = hc.validate(payload);
  res.json({ ok: errors.length === 0, errors });
});

// ② 作品列表：默认只显示每个作品最新 tag_rev；allVersions=1 显示所有版本
router.get('/videos', (req, res) => {
  const all = boolParam(req.query.allVersions);
  const where = all ? '' : 'WHERE v.id IN (SELECT id FROM (SELECT source_video_id, MAX(id) id FROM hub_video GROUP BY source_video_id))';
  const rows = db.prepare(`SELECT v.* ${all ? 'FROM hub_video v' : `FROM hub_video v ${where}`} ORDER BY v.imported_at DESC, v.id DESC`).all();
  const items = rows.map(v => ({
    id: v.id, sourceVideoId: v.source_video_id, tagRev: v.tag_rev, subVideoId: v.sub_video_id,
    contentRoute: v.content_route, hecApplicable: Boolean(v.hec_applicable),
    structureStatus: v.structure_status, structureSequence: parseJson(v.structure_sequence, []),
    contentStructureSummary: v.content_structure_summary,
    durationSec: v.duration_sec, timeBase: v.time_base,
    audioProfile: v.audio_profile, audioProfileStatus: v.audio_profile_status,
    ocrStatus: v.ocr_status, mediaVerified: Boolean(v.media_verified),
    mediaVerifyDetail: v.media_verify_detail,
    reuseFilePath: v.reuse_file_path, importedAt: v.imported_at,
    counts: {
      clips: db.prepare('SELECT COUNT(*) n FROM hub_clip WHERE video_id=?').get(v.id).n,
      visualSpans: db.prepare('SELECT COUNT(*) n FROM visual_span WHERE video_id=?').get(v.id).n,
      semanticGroups: db.prepare('SELECT COUNT(*) n FROM semantic_group WHERE video_id=?').get(v.id).n,
    },
  }));
  res.json(items);
});

// ③ B 轴查片：组合条件 has_face / shot_method / product_contact_stage / scene_type / product_fill_state
//    返回 clip_id 与静音切片路径。verifiedOnly 默认 true（混剪红线：只给静音校验通过的作品）。
router.get('/clips', (req, res) => {
  const q = req.query;
  const verifiedOnly = q.verifiedOnly === undefined ? true : boolParam(q.verifiedOnly);
  const latestOnly = q.latestOnly === undefined ? true : boolParam(q.latestOnly);
  const cond = [], args = [];
  const eq = (col, val) => { if (val !== undefined && val !== '') { cond.push(`s.${col}=?`); args.push(val); } };
  eq('has_face', q.has_face !== undefined && q.has_face !== '' ? (boolParam(q.has_face) ? 1 : 0) : undefined);
  eq('shot_method', q.shot_method); eq('product_contact_stage', q.product_contact_stage);
  eq('scene_type', q.scene_type); eq('product_fill_state', q.product_fill_state);
  if (verifiedOnly) cond.push('v.media_verified=1');
  if (latestOnly) cond.push(`v.id IN (SELECT id FROM (SELECT source_video_id, MAX(id) id FROM hub_video GROUP BY source_video_id))`);
  if (q.source_video_id) { cond.push('v.source_video_id=?'); args.push(q.source_video_id); }
  const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
  const rows = db.prepare(`SELECT DISTINCT
      c.clip_id, c.clip_rel_path, c.reuse_file_path, c.local_start_sec, c.local_end_sec,
      c.start_pts, c.end_pts, v.source_video_id, v.tag_rev, v.media_verified,
      s.has_face, s.scene_type, s.shot_method, s.product_contact_stage, s.product_fill_state,
      s.visual_summary, s.span_id
    FROM visual_span s
    JOIN hub_clip c ON c.video_id=s.video_id AND c.clip_id=s.clip_id
    JOIN hub_video v ON v.id=s.video_id
    ${where}
    ORDER BY v.source_video_id, c.local_start_sec`).all(...args);
  res.json({
    total: rows.length, verifiedOnly, latestOnly,
    filters: { has_face: q.has_face ?? null, shot_method: q.shot_method ?? null,
      product_contact_stage: q.product_contact_stage ?? null, scene_type: q.scene_type ?? null },
    items: rows.map(r => ({ ...r, has_face: Boolean(r.has_face), media_verified: Boolean(r.media_verified) })),
  });
});

// ④ A 轴查结构：按 phase / hec_code 查语义组及其 clip_ids / clip_parts
router.get('/groups', (req, res) => {
  const q = req.query;
  const cond = [], args = [];
  if (q.phase) { cond.push('g.phase=?'); args.push(q.phase); }
  if (q.hec_code) { cond.push('g.hec_code=?'); args.push(q.hec_code); }
  if (q.source_video_id) { cond.push('v.source_video_id=?'); args.push(q.source_video_id); }
  if (q.latestOnly !== '0') cond.push('v.id IN (SELECT id FROM (SELECT source_video_id, MAX(id) id FROM hub_video GROUP BY source_video_id))');
  const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
  const rows = db.prepare(`SELECT g.*, v.source_video_id, v.tag_rev, v.content_route, v.media_verified
    FROM semantic_group g JOIN hub_video v ON v.id=g.video_id ${where}
    ORDER BY v.source_video_id, g.ordinal`).all(...args);
  res.json({
    total: rows.length,
    items: rows.map(g => ({
      id: g.id, groupId: g.group_id, ordinal: g.ordinal, phase: g.phase, hecCode: g.hec_code,
      title: g.title, timeRange: parseJson(g.time_range, []),
      clipIds: parseJson(g.clip_ids, []), clipParts: parseJson(g.clip_parts, []),
      evidenceRefs: parseJson(g.evidence_refs, []), supportingRefs: parseJson(g.supporting_refs, []),
      evidenceStatus: g.evidence_status,
      sourceVideoId: g.source_video_id, tagRev: g.tag_rev, contentRoute: g.content_route,
      mediaVerified: Boolean(g.media_verified),
    })),
  });
});

// ⑤ 某个 clip 的完整信息（诊断端取证据链）
router.get('/clip/:clipId', (req, res) => {
  const clipId = req.params.clipId;
  const row = db.prepare(`SELECT c.*, v.source_video_id, v.tag_rev, v.media_verified, v.media_verify_detail
    FROM hub_clip c JOIN hub_video v ON v.id=c.video_id WHERE c.clip_id=? ORDER BY v.id DESC LIMIT 1`).get(clipId);
  if (!row) return res.status(404).json({ error: 'clip 不存在' });
  res.json({
    ...row,
    shot_ids: parseJson(row.shot_ids, []), asr_text_ref: parseJson(row.asr_text_ref, []),
    subtitle_tracks: parseJson(row.subtitle_tracks, []), visual_metrics: parseJson(row.visual_metrics, {}),
    media_verified: Boolean(row.media_verified),
    visualSpans: db.prepare('SELECT * FROM visual_span WHERE video_id=? AND clip_id=?').all(row.video_id, clipId)
      .map(s => ({ ...s, has_face: Boolean(s.has_face), frame_refs: parseJson(s.frame_refs, []),
        coarse_actions: parseJson(s.coarse_actions, []), visual_defects: parseJson(s.visual_defects, {}) })),
    groups: db.prepare(`SELECT g.* FROM semantic_group g JOIN group_clip gc ON gc.group_row_id=g.id
      WHERE gc.clip_id=? AND g.video_id=?`).all(clipId, row.video_id)
      .map(g => ({ ...g, clip_ids: parseJson(g.clip_ids, []), clip_parts: parseJson(g.clip_parts, []),
        time_range: parseJson(g.time_range, []), evidence_refs: parseJson(g.evidence_refs, []) })),
  });
});

// ⑥ 统计与枚举分布（前端筛选项 + 健康看板）
router.get('/stats', (_req, res) => {
  const one = sql => db.prepare(sql).get();
  const dist = col => db.prepare(`SELECT ${col} k, COUNT(*) n FROM visual_span GROUP BY ${col} ORDER BY n DESC`).all();
  res.json({
    videos: one('SELECT COUNT(*) n FROM hub_video').n,
    versions: one('SELECT COUNT(DISTINCT source_video_id) n FROM hub_video').n,
    clips: one('SELECT COUNT(*) n FROM hub_clip').n,
    visualSpans: one('SELECT COUNT(*) n FROM visual_span').n,
    semanticGroups: one('SELECT COUNT(*) n FROM semantic_group').n,
    mediaVerifiedVideos: one('SELECT COUNT(*) n FROM hub_video WHERE media_verified=1').n,
    sceneTypes: dist('scene_type'), shotMethods: dist('shot_method'),
    productContactStages: dist('product_contact_stage'), productFillStates: dist('product_fill_state'),
    phases: db.prepare('SELECT phase k, COUNT(*) n FROM semantic_group GROUP BY phase ORDER BY n DESC').all(),
    hecCodes: db.prepare('SELECT hec_code k, COUNT(*) n FROM semantic_group GROUP BY hec_code ORDER BY n DESC').all(),
  });
});

module.exports = router;
