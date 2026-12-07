'use strict';
const db = require('./db');

function audit(actor, action, targetType, targetId, detail) {
  db.prepare('INSERT INTO audit_log (actor, action, target_type, target_id, detail) VALUES (?,?,?,?,?)')
    .run(actor, action, targetType, targetId, detail ? JSON.stringify(detail) : null);
}

function tagsForClip(clipId) {
  return db.prepare(`SELECT t.id, t.name, t.sort_order, g.kind, g.name AS group_name
    FROM clip_tag ct JOIN tag t ON t.id = ct.tag_id JOIN tag_group g ON g.id = t.group_id
    WHERE ct.clip_id = ? ORDER BY g.kind, t.sort_order, t.id`).all(clipId);
}

function serializeClip(row) {
  if (!row) return null;
  return { ...row, reencoded: Boolean(row.reencoded), tags: tagsForClip(row.id) };
}

function getClip(id) {
  return db.prepare(`SELECT c.*, s.file_key AS source_file_key, s.platform AS source_platform,
    s.original_url AS source_url, s.collector AS source_collector
    FROM clip c LEFT JOIN source_video s ON s.id = c.source_video_id WHERE c.id = ?`).get(id);
}

function getSource(id) {
  return db.prepare('SELECT * FROM source_video WHERE id = ?').get(id);
}

function getComposition(id) {
  return db.prepare('SELECT * FROM composition WHERE id = ?').get(id);
}

module.exports = { db, audit, tagsForClip, serializeClip, getClip, getSource, getComposition };
