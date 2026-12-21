#!/usr/bin/env node
'use strict';
/**
 * 环境与认证自检工具（零外部依赖，可在 npm install 前运行）。
 *
 * 用法：
 *   node scripts/agent-doctor.js
 *   node scripts/agent-doctor.js --json
 *   node scripts/agent-doctor.js --with-tunnel --json   # 仅云端部署需要检查隧道时传入
 *
 * 安全原则：永远不打印 .env 中的密码、密钥或 Token 明文，只报告是否已配置/是否为默认值。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT, '.env');
const JSON_MODE = process.argv.includes('--json');
const WITH_TUNNEL = process.argv.includes('--with-tunnel');

function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  const text = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

function whichBin(name) {
  const r = spawnSync('which', [name], { encoding: 'utf8' });
  if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().split('\n')[0];
  return null;
}

function isVolumeMounted(dir) {
  if (!dir.startsWith('/Volumes/')) return null;
  try {
    const out = execFileSync('mount', [], { encoding: 'utf8' });
    return out.split('\n').some(line => line.includes(` on ${dir} `));
  } catch {
    return false;
  }
}

function checkNodeModules() {
  const nm = path.join(ROOT, 'node_modules');
  const express = fs.existsSync(path.join(nm, 'express'));
  const sqlite = fs.existsSync(path.join(nm, 'better-sqlite3'));
  let sqliteLoadable = false;
  let sqliteError = null;
  if (sqlite) {
    const r = spawnSync(process.execPath, ['-e', "require('better-sqlite3')(':memory:').close()"], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    sqliteLoadable = r.status === 0;
    if (!sqliteLoadable) sqliteError = (r.stderr || r.stdout || '').trim().split('\n').slice(-2).join(' ');
  }
  return { exists: fs.existsSync(nm), express, sqlite, sqliteLoadable, sqliteError };
}

function checkEnvVar(env, key, weakDefaults = []) {
  const val = env[key] !== undefined ? env[key] : process.env[key];
  if (val === undefined || val === '') return { status: 'missing' };
  if (weakDefaults.includes(val)) return { status: 'default' };
  return { status: 'set' };
}

function runDoctor() {
  const envExists = fs.existsSync(ENV_FILE);
  const env = parseEnvFile(ENV_FILE);
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const npmBin = whichBin('npm');
  const nm = checkNodeModules();

  const localFfmpeg = path.join(ROOT, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  const localFfprobe = path.join(ROOT, 'bin', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  const sysFfmpeg = whichBin('ffmpeg');
  const sysFfprobe = whichBin('ffprobe');
  const cloudflaredBin = path.join(ROOT, 'bin', 'cloudflared');
  const sysCloudflared = whichBin('cloudflared');
  const uvBin = whichBin('uv');

  const hddConfigured = Boolean(env.HUB_HDD_ROOT || process.env.HUB_HDD_ROOT);
  const ssdRaw = env.HUB_SSD_ROOT || process.env.HUB_SSD_ROOT || path.join(ROOT, '.dev-data', 'ssd');
  const hddRaw = env.HUB_HDD_ROOT || process.env.HUB_HDD_ROOT || '/Volumes/HDD';
  const ssdRoot = path.resolve(ROOT, ssdRaw);
  const hddRoot = path.resolve(ROOT, hddRaw);
  const ssdMounted = isVolumeMounted(ssdRoot);
  const hddMounted = isVolumeMounted(hddRoot);

  const secretCheck = checkEnvVar(env, 'HUB_SESSION_SECRET', ['dev-only-change-me']);
  const adminPwCheck = checkEnvVar(env, 'HUB_ADMIN_PASSWORD', ['Admin@2026']);
  const ownerPwCheck = checkEnvVar(env, 'HUB_OWNER_PASSWORD', ['owner123']);
  const mate1PwCheck = checkEnvVar(env, 'HUB_MATE1_PASSWORD', ['mate123']);
  const mate2PwCheck = checkEnvVar(env, 'HUB_MATE2_PASSWORD', ['mate123']);

  const vlmKey = checkEnvVar(env, 'DASHSCOPE_API_KEY');
  const vlmEndpoint = checkEnvVar(env, 'VLM_ENDPOINT');
  const vlmModel = checkEnvVar(env, 'VLM_MODEL');
  const tunnelDomain = checkEnvVar(env, 'TUNNEL_DOMAIN');
  const cloudflaredCert = fs.existsSync(path.join(os.homedir(), '.cloudflared', 'cert.pem'));

  const videogenSop = env.VIDEOGEN_SOP_ROOT || process.env.VIDEOGEN_SOP_ROOT || '';
  const videogenCli = env.VIDEOGEN_CLI_BIN || process.env.VIDEOGEN_CLI_BIN || '';
  const wujieDir = path.join(ROOT, 'vendor', 'wujie');
  const wujiePython = path.join(wujieDir, '.venv', 'bin', 'python');
  const wujieServer = path.join(wujieDir, 'wujie', 'server.mjs');
  const segDir = path.join(ROOT, 'vendor', 'commerce-video-diagnosis');
  const segPython = path.join(segDir, '.venv', 'bin', 'python');
  const whisperCli = path.join(ROOT, 'vendor', 'whisper.cpp', 'build', 'bin', 'whisper-cli');
  const whisperModel = path.join(ROOT, 'vendor', 'whisper.cpp', 'models', 'ggml-base.bin');
  const chromeApp = fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');

  const wujieReady = fs.existsSync(wujiePython) && fs.existsSync(wujieServer);
  const segReady = fs.existsSync(segPython);
  const whisperReady = fs.existsSync(whisperCli) && fs.existsSync(whisperModel);

  const blockers = [];
  if (nodeMajor < 20) blockers.push(`Node 版本过低（当前 ${process.versions.node}，需要 >= 20）`);
  if (!nm.express || !nm.sqlite || !nm.sqliteLoadable) {
    blockers.push('npm 依赖未安装或 better-sqlite3 不可加载，请运行 npm install');
  }
  if (!envExists) blockers.push('缺少 .env 文件，请先询问使用者存储路径与密码配置，再运行 agent:bootstrap');
  if (hddMounted === false) blockers.push(`HUB_HDD_ROOT (${hddRoot}) 是未挂载的 /Volumes/ 路径，服务会拒绝启动；请让使用者指定实际存储路径`);
  if (ssdMounted === false) blockers.push(`HUB_SSD_ROOT (${ssdRoot}) 是未挂载的 /Volumes/ 路径，服务会拒绝启动`);
  if (!fs.existsSync(localFfmpeg) && !sysFfmpeg) blockers.push('缺少 ffmpeg（macOS 可执行 brew install ffmpeg）');
  if (!fs.existsSync(localFfprobe) && !sysFfprobe) blockers.push('缺少 ffprobe（随 ffmpeg 安装）');
  if (!wujieReady) blockers.push('缺少 vendor/wujie 下载服务（含 .venv/bin/python 与 wujie/server.mjs）');

  const warnings = [];
  if (!fs.existsSync(localFfprobe) && sysFfprobe) {
    warnings.push('系统已有 ffprobe，但 bin/ffprobe 不存在；请运行 node scripts/agent-bootstrap.js --link-ffmpeg 创建软链');
  }
  if (!fs.existsSync(localFfmpeg) && sysFfmpeg) {
    warnings.push('系统已有 ffmpeg，但 bin/ffmpeg 不存在；请运行 node scripts/agent-bootstrap.js --link-ffmpeg 创建软链');
  }
  if (!uvBin && !segReady) warnings.push('未检测到 uv（重建切片 Python 环境 scripts/setup-segment-env.sh 需要）');
  if (!segReady) warnings.push('缺少 vendor/commerce-video-diagnosis/.venv（自动切片打标脚本需要）');
  if (!whisperReady) warnings.push('缺少 vendor/whisper.cpp 或 ggml-base.bin 模型（本地离线 ASR 需要）');
  if (secretCheck.status !== 'set') warnings.push('HUB_SESSION_SECRET 未设置或仍为默认值，存在会话伪造风险');
  if (adminPwCheck.status !== 'set') warnings.push('HUB_ADMIN_PASSWORD 未设置或仍为默认弱密码');
  if (envExists && (env.PORT || '3000') !== (env.HUB_WUJIE_PORT || '18787')) {
    warnings.push(`PORT (${env.PORT || '3000'}) 与 HUB_WUJIE_PORT (${env.HUB_WUJIE_PORT || '18787'}) 不一致，建议在 .env 中统一为 3000`);
  }

  // 必问 / 按需询问清单
  const askUser = [];
  // 存储路径：只要 .env 还没显式配置 HUB_HDD_ROOT，或者 /Volumes/... 未挂载，就必须询问使用者！
  if (!envExists || !hddConfigured || hddMounted === false || ssdMounted === false) {
    askUser.push({
      category: 'storage',
      required: true,
      keys: ['HUB_HDD_ROOT', 'HUB_SSD_ROOT'],
      reason: '原代码默认使用外置 HDD（/Volumes/HDD）存放视频、切片与成品，必须由使用者确认实际存取位置',
      promptForUser: '项目默认将视频素材与成品存储在外置硬盘 /Volumes/HDD。请确认你这台电脑的实际存取路径：是有外置硬盘（请告诉我挂载路径），还是指定一个本地目录作为替代路径？如需单独指定数据库/元数据目录（HUB_SSD_ROOT，默认仓库内 .dev-data/ssd），也请一并告知。',
    });
  }
  if (secretCheck.status !== 'set' || adminPwCheck.status !== 'set' || ownerPwCheck.status !== 'set') {
    askUser.push({
      category: 'hub_auth',
      required: true,
      keys: ['HUB_SESSION_SECRET', 'HUB_ADMIN_PASSWORD', 'HUB_OWNER_PASSWORD', 'HUB_MATE1_PASSWORD', 'HUB_MATE2_PASSWORD'],
      reason: '需要配置安全的会话密钥与初始账号密码，避免回退到源码中的默认弱密码',
      promptForUser: '是否允许自动生成随机强密钥与初始账号密码并写入 .env，还是由你指定 admin / owner / mate1 / mate2 的密码？',
    });
  }
  if (!wujieReady) {
    askUser.push({
      category: 'vendor_wujie',
      required: true,
      keys: ['vendor/wujie'],
      reason: 'vendor/wujie（无界视频下载服务）源码已在仓库内，但运行依赖尚未安装',
      promptForUser: '本仓库已包含 vendor/wujie 源码，请执行 cd vendor/wujie && bash setup.sh 安装运行依赖（.venv 与浏览器不入库）。',
    });
  }
  if (!segReady) {
    askUser.push({
      category: 'vendor_segment',
      required: false,
      keys: ['vendor/commerce-video-diagnosis'],
      reason: '自动切片打标脚本需要 vendor/commerce-video-diagnosis 及 Python 3.12 环境',
      promptForUser: '是否需要同时安装自动切片打标依赖（vendor/commerce-video-diagnosis）？如果需要，请提供其仓库地址或本地路径。',
    });
  }
  if (vlmKey.status !== 'set' || vlmEndpoint.status !== 'set' || vlmModel.status !== 'set') {
    askUser.push({
      category: 'vlm_tagging',
      required: false,
      keys: ['DASHSCOPE_API_KEY', 'VLM_ENDPOINT', 'VLM_MODEL'],
      reason: '运行 scripts/hec_classify.py 或带 VLM 的自动切片打标时需要',
      promptForUser: '请提供 VLM 打标所需的 DASHSCOPE_API_KEY、VLM_ENDPOINT 和 VLM_MODEL（写入 .env，不提交到 git）。',
    });
  }
  if (!videogenSop || !fs.existsSync(videogenSop) || !videogenCli || !fs.existsSync(videogenCli)) {
    askUser.push({
      category: 'videogen_cli',
      required: false,
      keys: ['VIDEOGEN_SOP_ROOT', 'VIDEOGEN_CLI_BIN', 'VIDEOGEN_MODEL'],
      reason: '仅启用「视频生成」页自动调起 CodeBuddy CLI 按 Montage SOP 生成视频时需要',
      promptForUser: '是否需要启用「视频生成」功能？如果需要，请提供本机 Montage SOP 目录（VIDEOGEN_SOP_ROOT）、codebuddy CLI 路径（VIDEOGEN_CLI_BIN），并确认 CLI 已完成 /login 登录。',
    });
  }
  // cloudflared 仅云端服务器使用，本地调试默认不询问
  if ((WITH_TUNNEL || tunnelDomain.status === 'set') && (tunnelDomain.status !== 'set' || !cloudflaredCert)) {
    askUser.push({
      category: 'cloudflare_tunnel',
      required: false,
      keys: ['TUNNEL_DOMAIN', '~/.cloudflared/cert.pem'],
      reason: '仅云端服务器需要配置固定域名外网访问（本地调试默认忽略）',
      promptForUser: '你已指定启用 Cloudflare 固定隧道：请提供域名并在服务器本机执行 cloudflared tunnel login 完成授权。',
    });
  }

  const report = {
    root: ROOT,
    platform: process.platform,
    node: { version: process.versions.node, ok: nodeMajor >= 20, npm: Boolean(npmBin) },
    envFile: { exists: envExists, path: ENV_FILE },
    dependencies: nm,
    binaries: {
      ffmpeg: { local: fs.existsSync(localFfmpeg), system: sysFfmpeg },
      ffprobe: { local: fs.existsSync(localFfprobe), system: sysFfprobe },
      cloudflared: { local: fs.existsSync(cloudflaredBin), system: sysCloudflared },
      uv: { system: uvBin },
      chromeApp,
    },
    storage: {
      hddConfigured,
      hddRoot,
      hddIsVolume: hddRoot.startsWith('/Volumes/'),
      hddMounted,
      ssdRoot,
      ssdIsVolume: ssdRoot.startsWith('/Volumes/'),
      ssdMounted,
    },
    credentials: {
      HUB_SESSION_SECRET: secretCheck.status,
      HUB_ADMIN_PASSWORD: adminPwCheck.status,
      HUB_OWNER_PASSWORD: ownerPwCheck.status,
      HUB_MATE1_PASSWORD: mate1PwCheck.status,
      HUB_MATE2_PASSWORD: mate2PwCheck.status,
      DASHSCOPE_API_KEY: vlmKey.status,
      VLM_ENDPOINT: vlmEndpoint.status,
      VLM_MODEL: vlmModel.status,
      TUNNEL_DOMAIN: tunnelDomain.status,
      cloudflaredCert: cloudflaredCert ? 'set' : 'missing',
    },
    optionalModules: {
      wujieDownloader: { ready: wujieReady, pythonExists: fs.existsSync(wujiePython), serverExists: fs.existsSync(wujieServer) },
      segmentEnv: { ready: segReady, pythonExists: fs.existsSync(segPython) },
      localAsr: { ready: whisperReady, cliExists: fs.existsSync(whisperCli), modelExists: fs.existsSync(whisperModel) },
      videogenConfigured: Boolean(videogenSop && fs.existsSync(videogenSop) && videogenCli && fs.existsSync(videogenCli)),
    },
    ready: blockers.length === 0,
    blockers,
    warnings,
    askUser,
  };

  if (JSON_MODE) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHuman(report);
  }
  process.exitCode = report.ready ? 0 : 1;
}

function tag(ok) { return ok ? '[OK]' : '[!!]'; }

function printHuman(r) {
  console.log('=== video-asset-hub 环境自检 ===');
  console.log(`仓库目录: ${r.root}`);
  console.log(`${tag(r.node.ok)} Node ${r.node.version} (需要 >= 20), npm=${r.node.npm ? '有' : '无'}`);
  console.log(`${tag(r.envFile.exists)} .env 文件: ${r.envFile.exists ? '已存在' : '缺失'}`);
  console.log(`${tag(r.dependencies.express && r.dependencies.sqliteLoadable)} npm 依赖: express=${r.dependencies.express}, better-sqlite3=${r.dependencies.sqliteLoadable}`);
  if (r.dependencies.sqliteError) console.log(`     better-sqlite3 错误: ${r.dependencies.sqliteError}`);
  console.log(`${tag(r.binaries.ffmpeg.local || Boolean(r.binaries.ffmpeg.system))} ffmpeg: bin=${r.binaries.ffmpeg.local}, PATH=${r.binaries.ffmpeg.system || '无'}`);
  console.log(`${tag(r.binaries.ffprobe.local || Boolean(r.binaries.ffprobe.system))} ffprobe: bin=${r.binaries.ffprobe.local}, PATH=${r.binaries.ffprobe.system || '无'}`);
  console.log(`${tag(r.storage.hddMounted !== false)} HDD (HUB_HDD_ROOT): ${r.storage.hddRoot} ${r.storage.hddIsVolume ? `(挂载=${r.storage.hddMounted})` : '(自定义目录)'}${r.storage.hddConfigured ? '' : ' [未显式配置]'}`);
  console.log(`${tag(r.storage.ssdMounted !== false)} SSD (HUB_SSD_ROOT): ${r.storage.ssdRoot} ${r.storage.ssdIsVolume ? `(挂载=${r.storage.ssdMounted})` : '(本地目录)'}`);
  console.log(`${tag(r.optionalModules.wujieDownloader.ready)} vendor/wujie 下载服务: ${r.optionalModules.wujieDownloader.ready ? '就绪' : '缺失'}`);
  console.log(`     其他组件: segment=${r.optionalModules.segmentEnv.ready ? '就绪' : '缺失'}, whisper-asr=${r.optionalModules.localAsr.ready ? '就绪' : '缺失'}, videogen=${r.optionalModules.videogenConfigured ? '已配置' : '未配置'}`);
  console.log('');
  console.log('凭证状态（不显示明文）:');
  for (const [k, v] of Object.entries(r.credentials)) {
    console.log(`  - ${k}: ${v}`);
  }
  if (r.blockers.length) {
    console.log('\n阻塞项（需先解决才能完整启动）:');
    for (const b of r.blockers) console.log(`  - ${b}`);
  }
  if (r.warnings.length) {
    console.log('\n警告:');
    for (const w of r.warnings) console.log(`  - ${w}`);
  }
  if (r.askUser.length) {
    console.log('\n需要询问使用者的配置/认证项:');
    for (const a of r.askUser) {
      console.log(`  - [${a.required ? '必问' : '按需'}] ${a.category}: ${a.promptForUser}`);
    }
  }
  console.log(`\n判定: ${r.ready ? '就绪，可执行 bash scripts/start.sh 启动' : '未就绪，请先处理阻塞项并向使用者确认必问项'}`);
}

runDoctor();
