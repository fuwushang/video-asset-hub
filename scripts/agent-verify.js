#!/usr/bin/env node
'use strict';
/**
 * 服务健康与契约冒烟验收脚本（零外部依赖）。
 *
 * 用法：
 *   node scripts/agent-verify.js
 *   node scripts/agent-verify.js --url http://127.0.0.1:3100 --login-test --contract-sample /path/to/sample.json --json
 *
 * 安全原则：不输出密码或会话 Cookie 明文。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT, '.env');

function parseArgs(argv) {
  const opts = { url: null, loginTest: false, contractSample: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (a === '--login-test') opts.loginTest = true;
    else if (a === '--contract-sample' && argv[i + 1]) opts.contractSample = argv[++i];
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') {
      console.log('用法: node scripts/agent-verify.js [--url http://127.0.0.1:3100] [--login-test] [--contract-sample FILE] [--json]');
      process.exit(0);
    }
  }
  return opts;
}

function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

async function reqJson(baseUrl, pathname, init = {}) {
  const res = await fetch(baseUrl + pathname, {
    ...init,
    signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, headers: res.headers, data };
}

async function main() {
  if (typeof fetch !== 'function') {
    throw new Error(`当前 Node 版本 (${process.versions.node}) 过低，缺少内置 fetch，请使用 Node >= 20`);
  }
  const opts = parseArgs(process.argv.slice(2));
  const env = parseEnvFile(ENV_FILE);
  const port = env.HUB_PORT || process.env.HUB_PORT || '3100';
  const baseUrl = (opts.url || `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  const checks = [];

  // 1) 健康检查
  try {
    const r = await reqJson(baseUrl, '/api/health');
    checks.push({ name: 'health', ok: r.ok && r.data.ok === true, status: r.status, detail: r.data.service || 'unknown' });
  } catch (e) {
    checks.push({ name: 'health', ok: false, status: 0, detail: e.message });
  }

  // 2) 未登录访问 /api/auth/me 必须返回 401
  if (checks[0].ok) {
    try {
      const r = await reqJson(baseUrl, '/api/auth/me');
      checks.push({ name: 'auth_guard', ok: r.status === 401, status: r.status, detail: r.status === 401 ? '未登录已拦截' : '异常放行' });
    } catch (e) {
      checks.push({ name: 'auth_guard', ok: false, status: 0, detail: e.message });
    }
  }

  // 3) 可选：用 .env 里的 HUB_ADMIN_PASSWORD 做登录/登出闭环验证（不回显密码或 Cookie）
  if (opts.loginTest && checks[0].ok) {
    const pw = env.HUB_ADMIN_PASSWORD || process.env.HUB_ADMIN_PASSWORD;
    if (!pw) {
      checks.push({ name: 'login_test', ok: false, status: 0, detail: '.env 缺少 HUB_ADMIN_PASSWORD，跳过或请先配置' });
    } else {
      try {
        const login = await reqJson(baseUrl, '/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username: 'admin', password: pw }),
        });
        const setCookie = login.headers.get('set-cookie') || '';
        const cookiePair = setCookie.split(';')[0];
        if (!login.ok || !cookiePair) {
          checks.push({ name: 'login_test', ok: false, status: login.status, detail: login.data.error || '未返回会话 Cookie' });
        } else {
          const me = await reqJson(baseUrl, '/api/auth/me', { headers: { Cookie: cookiePair } });
          await reqJson(baseUrl, '/api/auth/logout', { method: 'POST', headers: { Cookie: cookiePair } });
          checks.push({
            name: 'login_test',
            ok: me.ok && me.data.user && me.data.user.id === 'admin',
            status: me.status,
            detail: me.ok ? 'admin 登录 / me / 登出闭环通过' : (me.data.error || 'me 校验失败'),
          });
        }
      } catch (e) {
        checks.push({ name: 'login_test', ok: false, status: 0, detail: e.message });
      }
    }
  }

  // 4) 可选：校验 hub-contract-v3 样例 JSON（只校验不入库）
  if (opts.contractSample && checks[0].ok) {
    const samplePath = path.resolve(opts.contractSample);
    if (!fs.existsSync(samplePath)) {
      checks.push({ name: 'contract_validate', ok: false, status: 0, detail: `样例文件不存在: ${samplePath}` });
    } else {
      try {
        const payload = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
        const r = await reqJson(baseUrl, '/api/hub-contract/validate', {
          method: 'POST',
          body: JSON.stringify({ payload }),
        });
        checks.push({
          name: 'contract_validate',
          ok: r.ok && r.data.ok === true,
          status: r.status,
          detail: r.data.ok ? '0 错误' : `校验失败 (${(r.data.errors || []).length} 项)`,
        });
      } catch (e) {
        checks.push({ name: 'contract_validate', ok: false, status: 0, detail: e.message });
      }
    }
  }

  const allOk = checks.length > 0 && checks.every(c => c.ok);
  const summary = { ok: allOk, url: baseUrl, checks };
  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`=== agent-verify (${baseUrl}) ===`);
    for (const c of checks) {
      console.log(`  ${c.ok ? '[OK]' : '[!!]'} ${c.name} (HTTP ${c.status}): ${c.detail}`);
    }
    console.log(`\n结果: ${allOk ? '全部通过' : '存在失败项'}`);
  }
  process.exitCode = allOk ? 0 : 1;
}

main().catch(err => {
  console.error(`[agent-verify] 异常: ${err.message}`);
  process.exit(1);
});
