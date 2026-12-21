/**
 * 批量抓取抖音作品详情 —— 一个 Chromium 进程 + 多页面并发 + 事件驱动。
 *
 * 为什么这样改：老的 capture.cjs 每条视频都要 launch/close 一个全新浏览器，
 * 还要最多 12 次 ×1 秒轮询，单条 8~28s，并发时几个浏览器互相抢资源更慢。
 * 浏览器插件的做法是「复用同一个浏览器环境 + 不等页面渲染完 + 并发」，
 * 这里取这个思路，但坚持三条底线：
 *   1) 只用自己新建的无痕 context，绝不读用户 Chrome profile / 不导出 cookie；
 *   2) 仍然走真实页面的 detail 响应（页面自己完成签名），不碰 a_bogus 协议风控；
 *   3) 输出格式与 capture.cjs 完全一致，后续校验/合规流程一行都不用改。
 *
 * 用法：capture_batch.cjs --manifest <json> [--concurrency 4] [--per-timeout 20000]
 * manifest: [{ "id": "769...", "out": "/abs/workDir" }, ...]
 * 每条结果以单行 JSON 打到 stdout。
 */
const fs = require('fs'), path = require('path');
const argv = process.argv.slice(2);
function option(name, def) { const i = argv.indexOf(name); return i < 0 ? def : argv[i + 1]; }
if (argv.includes('--help')) {
  console.log('capture_batch.cjs --manifest <json> [--concurrency N] [--per-timeout MS]');
  process.exit(0);
}
const manifestPath = option('--manifest');
const concurrency = Math.max(1, Math.min(8, Number(option('--concurrency', 4)) || 4));
const perTimeout = Math.max(5000, Number(option('--per-timeout', 20000)) || 20000);
if (!manifestPath) { console.log(JSON.stringify({ error: '--manifest required' })); process.exit(1); }

let tasks;
try { tasks = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
catch (e) { console.log(JSON.stringify({ error: 'bad manifest: ' + e.message })); process.exit(1); }

const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browserPath = option('--browser', null) || process.env.CHROME_PATH;

function find(x, id, loc = '$', seen = new Set()) {
  if (!x || typeof x !== 'object' || seen.has(x)) return null;
  seen.add(x);
  if (String(x.aweme_id || x.awemeId || '') === id && x.video && typeof x.video === 'object') {
    return { video: x.video, location: loc, aweme_id: id };
  }
  for (const [k, v] of Object.entries(x)) {
    const hit = find(v, id, loc + '.' + k, seen);
    if (hit) return hit;
  }
  return null;
}

async function captureOne(browser, id, out) {
  fs.mkdirSync(out, { recursive: true });
  // 每条独立无痕 context：共享 context 时抖音会把并发页面降级成首页框架，
  // 独立 context 既保住「不读用户数据」的底线，也更像 N 个独立访客。
  const context = await browser.newContext();
  const url = 'https://www.douyin.com/video/' + id;
  const report = {
    video_id: id, url, existing_browser_profile_used: false,
    plugin_service_called: false, capture_found: false, batch: true,
  };
  const t0 = Date.now();
  const page = await context.newPage();
  let found = null, notify = null, pending = [];
  const got = new Promise((r) => { notify = r; });

  page.on('response', (r) => {
    const u = r.url();
    if (!u.includes('/aweme/') || !u.includes('/detail/')) return;
    pending.push((async () => {
      try {
        const data = await r.json();
        const hit = find(data, id);
        if (hit && !found) {
          found = hit;
          report.source = 'normal-page-detail-response';
          report.response_status = r.status();
          notify();
        }
      } catch { /* 不是 JSON 的响应直接忽略 */ }
    })());
  });

  try {
    // 实测 commit 太早：页面 JS 还没跑起来，抖音会把并发页面降级成首页框架，
    // 拿不到 detail。等 domcontentloaded 才稳定；真正的提速来自「复用一个浏览器」，
    // 而不是抢在页面初始化之前返回。
    const resp = await Promise.race([got, page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.min(15000, perTimeout) })]);
    report.page_status = resp?.status();
  } catch (e) { report.navigation_error = e.name; }

  const deadline = t0 + perTimeout;
  while (!found && Date.now() < deadline) {
    const wait = Math.min(400, Math.max(0, deadline - Date.now()));
    if (wait > 0) await Promise.race([got, new Promise((r) => setTimeout(r, wait))]);
    if (found) break;
    // 兜底：抖音会把详情塞进页面初始状态，不必等 XHR
    const state = await page.evaluate(() => ({
      router: window._ROUTER_DATA || null,
      render: document.querySelector('#RENDER_DATA')?.textContent || null,
    })).catch(() => null);
    if (state) {
      let hit = find(state.router, id);
      if (!hit && state.render) {
        try { hit = find(JSON.parse(decodeURIComponent(state.render)), id); } catch {}
      }
      if (hit) { found = hit; report.source = 'page-initial-state'; }
    }
  }
  if (!found && pending.length) {
    await Promise.race([Promise.allSettled(pending), new Promise(r => setTimeout(r, 1500))]);
  }
  report.final_url = page.url();

  if (found) {
    report.capture_found = true;
    report.source_location = found.location;
    report.video_uri = found.video.play_addr?.uri || found.video.uri || null;
    fs.writeFileSync(path.join(out, 'platform-video-private.json'), JSON.stringify(found, null, 2), { mode: 0o600 });
    try { fs.chmodSync(path.join(out, 'platform-video-private.json'), 0o600); } catch {}
  } else {
    report.visible_text = (await page.locator('body').innerText().catch(() => '')).slice(0, 600);
  }
  fs.writeFileSync(path.join(out, 'capture-report.json'), JSON.stringify(report, null, 2));
  if (found) console.log(JSON.stringify({ id, found: true }));
  await context.close().catch(() => {});
  return { id, found: !!found, source: report.source || null, title: report.title || '', ms: Date.now() - t0 };
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({
      ...(browserPath ? { executablePath: browserPath } : {}),
      headless: true, timeout: 20000,
    });
    let cursor = 0;
    const worker = async () => {
      while (true) {
        const i = cursor++;
        if (i >= tasks.length) return;
        const t = tasks[i];
        let r = null;
        // 一次抖动重试：抖音偶尔会把首次访问降级成首页框架，重开一个 context 常能拿到
        for (let attempt = 1; attempt <= 2; attempt++) {
          console.log(JSON.stringify({ id: t.id, event: 'capture-start', attempt }));
          try { r = await captureOne(browser, t.id, t.out); }
          catch (e) { r = { id: t.id, found: false, error: String(e.message).split('\n')[0].slice(0, 160) }; }
          if (r.found || attempt === 2) break;
          await new Promise((res) => setTimeout(res, 800));
        }
        if (!r.found) console.log(JSON.stringify(r));
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  } catch (e) {
    console.error('batch-launch:', e.message);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
})();
