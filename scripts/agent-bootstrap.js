#!/usr/bin/env node
'use strict';
/**
 * 幂等初始化工具（零外部依赖，适合 AI Agent 在新机器上安全执行）。
 *
 * 功能：
 *   1) 如 .env 不存在则从 .env.example 创建（权限 0600），不覆盖用户已有的敏感配置；
 *   2) 写入 HUB_HDD_ROOT（默认 /Volumes/HDD；强烈建议先询问使用者并通过 --hdd-root 指定实际存取路径）、
 *      HUB_SSD_ROOT（默认 <repo>/.dev-data/ssd）、HUB_PORT、PORT/HUB_WUJIE_PORT（统一为 3000）；
 *   3) 可选 --generate-secrets：仅在缺失或为默认弱值时生成随机 HUB_SESSION_SECRET 和初始账号密码；
 *   4) 创建 HDD / SSD 所需子目录（跳过未挂载的 /Volumes/* 路径并告警，防止误写内置盘）；
 *   5) 可选 --link-ffmpeg：将系统 PATH 的 ffmpeg / ffprobe 软链到 bin/（兼容 hub-contract.js）；
 *   6) 可选 --install：安装 npm 依赖（仅当 node_modules 或 better-sqlite3 缺失时）。
 *
 * 用法：
 *   node scripts/agent-bootstrap.js --hdd-root /path/to/storage --generate-secrets --link-ffmpeg --install
 *   node scripts/agent-bootstrap.js --dry-run --json
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ENV_EXAMPLE = path.join(ROOT, '.env.example');
const ENV_FILE = path.join(ROOT, '.env');

function parseArgs(argv) {
  const opts = {
    ssdRoot: null,
    hddRoot: null,
    port: null,
    wujiePort: null,
    generateSecrets: false,
    install: false,
    linkFfmpeg: false,
    dryRun: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ssd-root' && argv[i + 1]) opts.ssdRoot = argv[++i];
    else if (a === '--hdd-root' && argv[i + 1]) opts.hddRoot = argv[++i];
    else if (a === '--port' && argv[i + 1]) opts.port = argv[++i];
    else if (a === '--wujie-port' && argv[i + 1]) opts.wujiePort = argv[++i];
    else if (a === '--generate-secrets') opts.generateSecrets = true;
    else if (a === '--install') opts.install = true;
    else if (a === '--link-ffmpeg') opts.linkFfmpeg = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') {
      console.log('用法: node scripts/agent-bootstrap.js [--hdd-root DIR] [--ssd-root DIR] [--port N] [--wujie-port N] [--generate-secrets] [--link-ffmpeg] [--install] [--dry-run] [--json]');
      process.exit(0);
    }
  }
  return opts;
}

function parseEnv(content) {
  const map = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    map[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return map;
}

function upsertEnvKeys(content, updates) {
  const lines = content.split(/\r?\n/);
  const seen = new Set();
  const next = lines.map(line => {
    const m = line.match(/^([A-Z0-9_]+)=/);
    if (!m || !(m[1] in updates)) return line;
    seen.add(m[1]);
    return `${m[1]}=${updates[m[1]]}`;
  });
  for (const [k, v] of Object.entries(updates)) {
    if (!seen.has(k)) next.push(`${k}=${v}`);
  }
  return next.join('\n').replace(/\n*$/, '\n');
}

function randPassword(bytes = 12) {
  return crypto.randomBytes(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function whichBin(name) {
  const r = spawnSync('which', [name], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim().split('\n')[0] : null;
}

function isVolumeMounted(dir) {
  if (!dir.startsWith('/Volumes/')) return true;
  try {
    return execFileSync('mount', [], { encoding: 'utf8' })
      .split('\n')
      .some(line => line.includes(` on ${dir} `));
  } catch {
    return false;
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const actions = [];
  const generatedKeys = [];
  const warnings = [];

  // 1) .env 文件准备
  const envExisted = fs.existsSync(ENV_FILE);
  let envContent = envExisted
    ? fs.readFileSync(ENV_FILE, 'utf8')
    : (fs.existsSync(ENV_EXAMPLE) ? fs.readFileSync(ENV_EXAMPLE, 'utf8') : '');
  const current = parseEnv(envContent);
  const updates = {};

  if (!envExisted) actions.push('create .env from .env.example');

  // 默认 HDD 为外置盘 /Volumes/HDD；如果用户传入 --hdd-root 或 .env 里有值，则解析为绝对路径
  const targetHdd = opts.hddRoot
    ? path.resolve(ROOT, opts.hddRoot)
    : (current.HUB_HDD_ROOT ? path.resolve(ROOT, current.HUB_HDD_ROOT) : '/Volumes/HDD');
  // 默认 SSD 为仓库内 .dev-data/ssd
  const targetSsd = opts.ssdRoot
    ? path.resolve(ROOT, opts.ssdRoot)
    : (current.HUB_SSD_ROOT ? path.resolve(ROOT, current.HUB_SSD_ROOT) : path.join(ROOT, '.dev-data', 'ssd'));

  if (!current.HUB_HDD_ROOT || opts.hddRoot || !path.isAbsolute(current.HUB_HDD_ROOT)) {
    updates.HUB_HDD_ROOT = targetHdd;
  }
  if (!current.HUB_SSD_ROOT || opts.ssdRoot || !path.isAbsolute(current.HUB_SSD_ROOT)) {
    updates.HUB_SSD_ROOT = targetSsd;
  }

  if (opts.port) updates.HUB_PORT = String(opts.port);
  else if (!current.HUB_PORT) updates.HUB_PORT = '3100';

  const wp = opts.wujiePort ? String(opts.wujiePort) : (current.PORT || current.HUB_WUJIE_PORT || '3000');
  if (opts.wujiePort || !current.PORT) updates.PORT = wp;
  if (opts.wujiePort || !current.HUB_WUJIE_PORT) updates.HUB_WUJIE_PORT = wp;

  if (opts.generateSecrets) {
    const weak = {
      HUB_SESSION_SECRET: ['dev-only-change-me'],
      HUB_ADMIN_PASSWORD: ['Admin@2026'],
      HUB_OWNER_PASSWORD: ['owner123'],
      HUB_MATE1_PASSWORD: ['mate123'],
      HUB_MATE2_PASSWORD: ['mate123'],
    };
    for (const [k, badList] of Object.entries(weak)) {
      const existing = current[k] || '';
      if (!existing || badList.includes(existing)) {
        updates[k] = k === 'HUB_SESSION_SECRET' ? crypto.randomBytes(32).toString('hex') : randPassword(12);
        generatedKeys.push(k);
      }
    }
  }

  if (Object.keys(updates).length > 0 || !envExisted) {
    envContent = upsertEnvKeys(envContent, updates);
    actions.push(`update .env keys: ${Object.keys(updates).join(', ') || '(none)'}`);
    if (!opts.dryRun) {
      fs.writeFileSync(ENV_FILE, envContent, { mode: 0o600 });
      try { fs.chmodSync(ENV_FILE, 0o600); } catch {}
    }
  }

  // 2) 创建存储子目录（未挂载的 /Volumes/ 路径跳过并告警，避免写到内置盘）
  const finalEnv = parseEnv(envContent);
  const hddDir = path.resolve(ROOT, finalEnv.HUB_HDD_ROOT || targetHdd);
  const ssdDir = path.resolve(ROOT, finalEnv.HUB_SSD_ROOT || targetSsd);
  const dirsToCreate = [];
  if (isVolumeMounted(hddDir)) {
    dirsToCreate.push(hddDir, path.join(hddDir, 'raw'), path.join(hddDir, 'raw', '.data'),
      path.join(hddDir, 'clips'), path.join(hddDir, 'output'), path.join(hddDir, 'backup'));
  } else {
    warnings.push(`跳过创建目录：${hddDir} 是未挂载的 /Volumes/ 路径；请询问使用者后用 --hdd-root 指定实际存取位置`);
  }
  if (isVolumeMounted(ssdDir)) {
    dirsToCreate.push(ssdDir, path.join(ssdDir, 'app'), path.join(ssdDir, 'db'),
      path.join(ssdDir, 'proxy'), path.join(ssdDir, 'wujie-data'));
  } else {
    warnings.push(`跳过创建目录：${ssdDir} 是未挂载的 /Volumes/ 路径；请用 --ssd-root 指定实际位置`);
  }
  for (const d of dirsToCreate) {
    if (!fs.existsSync(d)) {
      actions.push(`mkdir ${d}`);
      if (!opts.dryRun) fs.mkdirSync(d, { recursive: true });
    }
  }

  // 3) 可选：软链系统 ffmpeg / ffprobe 到 bin/（兼容 server/hub-contract.js 与 Python 脚本）
  const linked = [];
  if (opts.linkFfmpeg) {
    const binDir = path.join(ROOT, 'bin');
    for (const tool of ['ffmpeg', 'ffprobe']) {
      const dst = path.join(binDir, process.platform === 'win32' ? `${tool}.exe` : tool);
      if (fs.existsSync(dst)) continue;
      const src = whichBin(tool);
      if (!src) {
        warnings.push(`系统 PATH 未找到 ${tool}，无法创建 bin/${tool} 软链（macOS 可执行 brew install ffmpeg）`);
        continue;
      }
      actions.push(`symlink ${dst} -> ${src}`);
      linked.push({ dst, src });
      if (!opts.dryRun) {
        fs.mkdirSync(binDir, { recursive: true });
        fs.symlinkSync(src, dst);
      }
    }
  }

  // 4) 检查 vendor/wujie 提醒
  const wujiePython = path.join(ROOT, 'vendor', 'wujie', '.venv', 'bin', 'python');
  if (!fs.existsSync(wujiePython)) {
    warnings.push('尚未检测到 vendor/wujie/.venv/bin/python；请向使用者获取 vendor/wujie 并执行 cd vendor/wujie && bash setup.sh');
  }

  // 5) 可选：安装 npm 依赖
  let installed = false;
  if (opts.install) {
    const check = spawnSync(process.execPath, ['-e', "require('express'); require('better-sqlite3')(':memory:').close()"], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    if (check.status !== 0) {
      actions.push('run npm install');
      if (!opts.dryRun) {
        const res = spawnSync('npm', ['install'], { cwd: ROOT, stdio: opts.json ? 'pipe' : 'inherit', encoding: 'utf8' });
        if (res.status !== 0) {
          throw new Error(`npm install 失败: ${(res.stderr || res.stdout || '').slice(-400)}`);
        }
        installed = true;
      }
    }
  }

  const summary = {
    ok: true,
    dryRun: opts.dryRun,
    envFile: ENV_FILE,
    hddDir,
    ssdDir,
    updatedKeys: Object.keys(updates),
    generatedSecretKeys: generatedKeys,
    linkedBinaries: linked,
    npmInstalled: installed,
    actions,
    warnings,
    note: generatedKeys.length
      ? '已将随机密钥写入本地 .env（权限 0600），未在输出中回显明文；使用者可自行查看 .env 获取初始密码。'
      : undefined,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`=== agent-bootstrap (${opts.dryRun ? 'dry-run' : 'applied'}) ===`);
    for (const a of actions) console.log(`  - ${a}`);
    if (!actions.length) console.log('  - 无需变更，环境已就绪');
    if (warnings.length) {
      console.log('\n警告:');
      for (const w of warnings) console.log(`  - ${w}`);
    }
    if (summary.note) console.log(`\n说明: ${summary.note}`);
  }
}

try {
  main();
} catch (err) {
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
  } else {
    console.error(`[agent-bootstrap] 失败: ${err.message}`);
  }
  process.exit(1);
}
