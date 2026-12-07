'use strict';
const fs = require('node:fs');
const path = require('node:path');
const config = require('../server/config');
const db = require('../server/db');

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dest = path.join(config.paths.backup, `hub-${stamp}.sqlite`);
try {
  // 外置 APFS 盘（/Volumes/HDD）上 better-sqlite3 的 backup() 写目标 journal 会 SQLITE_IOERR；
  // VACUUM INTO 直接生成一致性快照文件，不依赖目标 journal，跨盘可靠。
  fs.rmSync(dest, { force: true });
  db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
  const size = fs.statSync(dest).size;
  fs.appendFileSync(path.join(config.paths.backup, 'backup.log'), `${new Date().toISOString()} ${dest} ${size} bytes\n`);
  console.log(`备份完成: ${dest} (${size} bytes)`);
} catch (err) {
  console.error('备份失败:', err);
  process.exitCode = 1;
} finally {
  db.close();
}
