'use strict';
// 生成一段可裁切的演示成片，并补几个题材词。仅开发/验收用。
const fs = require('node:fs');
const path = require('node:path');
const config = require('../server/config');
const db = require('../server/db');
const media = require('../server/media');

(async () => {
  const demo = path.join(config.paths.raw, 'demo_source.mp4');
  if (!fs.existsSync(demo)) {
    console.log('生成演示成片 demo_source.mp4（30 秒，带画面和声音）…');
    await media.run(media.FFMPEG, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=30',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', '-shortest', '-y', demo,
    ]);
  }
  const group = db.prepare("SELECT id FROM tag_group WHERE kind='topic'").get();
  for (const [name, order] of [['街景', 1], ['产品演示', 2], ['口播', 3], ['人物', 4]]) {
    db.prepare('INSERT OR IGNORE INTO tag (group_id, name, sort_order) VALUES (?,?,?)').run(group.id, name, order);
  }
  console.log('演示素材就绪:', demo);
  console.log('题材词:', db.prepare('SELECT name FROM tag WHERE group_id=? ORDER BY sort_order').all(group.id).map(t => t.name).join('、'));
  db.close();
})().catch(e => { console.error(e); process.exit(1); });
