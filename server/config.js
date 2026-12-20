'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { execSync } = require('node:child_process');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const ROOT = path.resolve(__dirname, '..');
// 默认使用外置 HDD（/Volumes/HDD）；新机器无外置盘时必须在 .env 中显式指定 HUB_HDD_ROOT 替代。
// SSD 默认放仓库内 .dev-data/ssd（存放 SQLite / 代理 / 下载引擎元数据），也可通过 HUB_SSD_ROOT 覆盖。
const SSD = path.resolve(process.env.HUB_SSD_ROOT || path.join(ROOT, '.dev-data', 'ssd'));
const HDD = path.resolve(process.env.HUB_HDD_ROOT || '/Volumes/HDD');

// 外置盘没插时 macOS 会把 /Volumes/HDD 变成普通文件夹；此时必须拒绝启动，
// 否则下载会悄悄落到内置盘。仅对 /Volumes/ 下的路径强制校验挂载点。
for (const [label, dir] of [['SSD', SSD], ['HDD', HDD]]) {
  if (dir.startsWith('/Volumes/')) {
    let mounted = false;
    try {
      mounted = execSync('mount', { encoding: 'utf8' }).split('\n').some(line => line.includes(` on ${dir} `));
    } catch { /* mount 命令失败按未挂载处理 */ }
    if (!mounted) throw new Error(`${label} 外置盘未挂载，拒绝启动：${dir}`);
  }
}

const paths = {
  root: ROOT,
  ssd: SSD,
  hdd: HDD,
  app: path.join(SSD, 'app'),
  dbFile: path.join(SSD, 'db', 'hub.sqlite'),
  proxy: path.join(SSD, 'proxy'),
  raw: path.join(HDD, 'raw'),
  clips: path.join(HDD, 'clips'),
  output: path.join(HDD, 'output'),
  backup: path.join(HDD, 'backup'),
  bin: path.join(ROOT, 'bin'),
};

// 首次启动确保目录存在（部署机上启动脚本还会先等卷挂载）
for (const dir of [paths.ssd, paths.hdd, paths.app, path.dirname(paths.dbFile), paths.proxy,
  paths.raw, paths.clips, paths.output, paths.backup]) {
  fs.mkdirSync(dir, { recursive: true });
}

const config = {
  // 工具台独立端口；PORT 留给商品号下载页，避免抢 3000
  port: Number(process.env.HUB_PORT || 3100),
  secret: process.env.HUB_SESSION_SECRET || 'dev-only-change-me',
  paths,
  // 视频文件后缀
  videoExt: new Set(['.mp4', '.mov', '.m4v', '.mkv', '.avi', '.webm']),
  // 合成统一参数（不同来源拼接不花屏、音画同步）
  exportWidth: Number(process.env.HUB_EXPORT_WIDTH || 1280),
  exportHeight: Number(process.env.HUB_EXPORT_HEIGHT || 720),
  exportFps: Number(process.env.HUB_EXPORT_FPS || 25),
  dashboardCacheMs: Number(process.env.HUB_DASHBOARD_CACHE_MS || 2000),
};

module.exports = config;
