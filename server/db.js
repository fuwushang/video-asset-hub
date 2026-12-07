'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const config = require('./config');

const db = new Database(config.paths.dbFile);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

const migrationsDir = path.join(config.paths.root, 'migrations');
db.exec(fs.readFileSync(path.join(migrationsDir, '001_init.sql'), 'utf8'));
// 增量迁移：按文件名顺序执行 002 及之后的所有 .sql（内容全部幂等，可重复启动）
for (const f of fs.readdirSync(migrationsDir)
  .filter(f => /^\d+_.*\.sql$/.test(f) && f !== '001_init.sql').sort()) {
  const sql = fs.readFileSync(path.join(migrationsDir, f), 'utf8');
  // 003 里的 ALTER TABLE ADD COLUMN 重复执行会报 duplicate column name，属预期幂等，忽略。
  // 其余错误照常抛出，避免把真正的迁移故障吞掉。
  try { db.exec(sql); }
  catch (e) { if (!/duplicate column name/i.test(String(e.message))) throw e; }
}

module.exports = db;
