/* 罗盘采集 · 独立版块（2026-11-13）
   与「指定商品 · 自动全流程」（百应）完全分开：独立卡片、独立接口、独立数据来源。

   硬约束（来自交接总览与 11-11 复盘）：
   - 只操作用户**已经打开**的罗盘「竞品详情 → 视频分析 → 短视频列表」标签页；
     不新开、不刷新、不跳转、不发额外接口请求、不读 cookie。
   - 只用页面自带的「复制全部」：先勾表头全选，再点复制全部，用系统剪贴板取结果。
     行内 data-vid 是 k1. 开头的 ref，不是作品 ID，不能拿它拼链接。
   - 每页写探针校验剪贴板确实刷新；探针未刷新 / 风控文案 / CDP 超时 → **立即停止，不重试不绕过**。
   - 去重口径沿用用户 11-12 明确要求：**只跟这个商品自己的历史比**（采集队列及历史下载任务）。
   - 采集入队后，由串行下载器按批处理该商品。
   - 下载、全片解码校验、画幅规整（横版16:9/竖版9:16）、千川规格校验一行不动。
*/
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const PROXY = process.env.WUJIE_CDP_PROXY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LINK_RE = /https:\/\/www\.douyin\.com\/video\/[1-9]\d{14,21}(?!\d)/g;
const VIDEO_ID_RE = /\/video\/(\d{15,22})/;

const MAX_PAGES = 200;          // 死循环保护，正常由末页 / 配额中断结束
const PAGE_WAIT_MS = 2000;      // 翻页后先静置 2s，再进入轮询（罗盘换页要重新拉数据）
const PAGE_READY_MAX_MS = 15000; // 轮询等新页真正渲染完，最多 15s（2026-11-13 实测 4~6s）
const CLICK_WAIT_MS = 450;      // 点击后等剪贴板写入
const EVAL_TIMEOUT_MS = 12000;  // 原生 alert 会阻塞 /eval，超时即停

const SEL_CHECK_ALL = 'input#videoCheckboxId._video-check-box';
const SEL_COPY_ALL = 'div.copy-btn[data-vid="all"]';
const SEL_FIRST = 'li[class*="pagination-item"][title="1"]';
const SEL_NEXT = 'li[title="下一页"]';

/* ---------------- 纯逻辑（可单测，不联网） ---------------- */

/** 风控 / 配额文案：命中即停，不重试不绕过 */
export function detectStopSignal(text) {
  const t = String(text || '');
  const rules = [
    [/视频次数已经用尽|视频次数已用完|次数已用完|预览次数|今日预览|可查看视频/, '视频次数/预览配额已用尽'],
    [/访问频繁|操作过于频繁|请求过于频繁|稍后再试/, '访问频繁'],
    [/当前环境存在风险|安装抖音安全组件|安全验证|安全提示/, '安全组件/安全验证'],
    [/验证码|二次验证/, '验证码'],
    [/网络错误|请求失败|服务异常/, '网络错误'],
  ];
  for (const [re, label] of rules) if (re.test(t)) return label;
  return '';
}

/** 粘贴兜底：只认标准作品链接或纯 19 位 ID；图文 /note/ 一律判非法 */
export function parseLuopanLinks(text) {
  const ids = [], seen = new Set();
  let invalid = 0, duplicates = 0;
  for (const line of String(text || '').split(/[\s,，;；]+/)) {
    if (!line) continue;
    const m = line.match(/^(?:https:\/\/www\.douyin\.com\/video\/)?([1-9]\d{14,21})$/);
    if (!m) { invalid++; continue; }
    if (seen.has(m[1])) { duplicates++; continue; }
    seen.add(m[1]); ids.push(m[1]);
  }
  return { ids, invalid, duplicates };
}

/** 本商品历史 ID 集合。历史取自任务和队列记录，成品清理后仍保留。 */
export function historyIds(q, name, recordedIds = []) {
  const seen = new Set(recordedIds);
  for (const link of (q.groups && q.groups[name]) || []) {
    const m = String(link).match(VIDEO_ID_RE);
    if (m) seen.add(m[1]);
  }
  return seen;
}

/** 金额列显示的是区间。只取带货币符号的金额，忽略同一单元格里的环比百分比。 */
export function readPayAmountRange(text) {
  const m = String(text || '').match(/[¥￥]\s*([\d,]+(?:\.\d+)?)[ \t]*(亿|万|千)?(?:\s*[-–—~～至]\s*[¥￥]\s*([\d,]+(?:\.\d+)?)[ \t]*(亿|万|千)?)?/);
  if (!m) return null;
  const scale = { 亿: 1e8, 万: 1e4, 千: 1e3 };
  const lower = Number(m[1].replace(/,/g, '')) * (scale[m[2]] || 1);
  const upper = m[3] ? Number(m[3].replace(/,/g, '')) * (scale[m[4]] || 1) : lower;
  return Number.isFinite(lower) && Number.isFinite(upper) && lower <= upper ? [lower, upper] : null;
}

/** 核对罗盘榜单的页内及跨页降序。同一金额区间沿用罗盘的榜单顺序。 */
export function checkPayAmountOrder(rows, previous = null) {
  for (const text of rows) {
    const amount = readPayAmountRange(text);
    if (!amount) return { error: '读不到「用户支付金额」区间' };
    if (previous && (amount[0] > previous[0] || (amount[0] === previous[0] && amount[1] > previous[1]))) {
      return { error: '「用户支付金额」出现从低到高的跳档' };
    }
    previous = amount;
  }
  return { last: previous };
}

/** 逐页累计：跳过本商品历史与跨页重复；达到「采集视频数」（去重后新增条数）即停。
    这样不必翻到末页，省罗盘每日 200 条预览额度。 */
export function accumulatePage(state, pageIds, targetCount) {
  let added = 0, duplicated = 0, excludedHistory = 0;
  for (const id of pageIds) {
    if (state.history.has(id)) { excludedHistory++; continue; }
    if (state.seen.has(id)) { duplicated++; continue; }
    if (state.collected.length >= targetCount) break;
    state.seen.add(id);
    state.collected.push(id);
    added++;
  }
  return { added, duplicated, excludedHistory,
    reached: state.collected.length >= targetCount, total: state.collected.length };
}

/** 入队前复核 / 粘贴兜底用：整批按本商品历史去重 */
export function dedupeForProduct(q, name, ids, recordedIds) {
  const seen = historyIds(q, name, recordedIds);
  const fresh = [], excluded = [];
  for (const id of ids) {
    if (seen.has(id)) excluded.push(id);
    else { seen.add(id); fresh.push(id); }
  }
  return { fresh, excluded, historySize: seen.size - fresh.length };
}

/** 要不要点「全选」：以实际勾选行数为准。
    2026-11-13 用户遇到 0/50：翻页后表头残留「已勾」、行其实没勾，老代码只看表头就跳过点全选，
    「复制全部」复制出空内容。所以有行 checkbox 时一律看 checkedRows，读不到才退回表头状态。 */
export function needCheckAll(st) {
  if (!st) return false;
  if (Number(st.rowCheckTotal || 0) > 0) return Number(st.checkedRows || 0) < Number(st.rows || 0);
  return st.checkAllChecked === false || st.checkAllIndeterminate === true;
}

/** 勾选是否真的生效（点完全选后复核） */
export function checkAllOk(st) {
  if (!st) return false;
  if (Number(st.rowCheckTotal || 0) > 0) return Number(st.checkedRows || 0) > 0;
  return st.checkAllChecked !== false;
}

/** 判断翻页是否真的生效。2026-11-13 实测：点「下一页」本身有反应（页码 1→2），
    但新数据是异步拉的，要 4~6 秒才渲染；老代码固定只等 2 秒就点复制，
    结果第 2~18 页复制的全是第 1 页那 10 条，白跑 17 页。
    三条同时满足才算翻页成功：行数>0、行指纹与上一页不同、页码等于期望值（读不到页码时忽略）。 */
export function pageTurnOk(prev, now, wantPage) {
  if (!now) return false;
  if (!now.rows) return false;
  if (now.rowKey && prev && prev.rowKey && now.rowKey === prev.rowKey) return false;
  if (now.activePage && wantPage && String(now.activePage) !== String(wantPage)) return false;
  return true;
}

/** 两页复制出来的 ID 集合完全相同 → 页面没真正翻页（兜底：宁可停，也不空转复制旧页） */
export function samePageSets(a, b) {
  const A = Array.isArray(a) ? a : [], B = Array.isArray(b) ? b : [];
  if (!A.length || A.length !== B.length) return false;
  const s = new Set(B);
  return A.every((x) => s.has(x));
}

/** 按用户填的商品名在「已打开的罗盘商品页」里匹配（2026-11-13 用户机器上同时开了 4 个品，
    以前固定取第一个，导致输入滑轨挂钩却采了钢丝球）。只做纯字符串匹配，命中 1 个才用。 */
export function matchTabsByName(tabs, rawName) {
  const norm = (s) => String(s || '').replace(/[^\u4e00-\u9fa5a-z0-9]/gi, '').toLowerCase();
  const key = norm(rawName);
  if (!key) return [];
  return (tabs || []).filter((t) => {
    const names = [t && t.productName, t && t.suggestName].map(norm).filter(Boolean);
    return names.some((n) => n.includes(key) || key.includes(n));
  });
}

/** 判断这个罗盘商品是不是「历史下载过的品」，决定复用哪个 tab / 文件夹（用户 2026-11-13 要求）。
    - productId 命中 auto-products.json 映射 → 直接复用映射里的老 tab，忽略用户填的不同名字，绝不新建文件夹；
    - 映射没命中时，再用页面商品名与已有 tab 名做包含匹配兜底；
    - mode='history' 用户明确指定历史、'new' 明确指定新增、'auto' 按上面自动判断。 */
export function resolveProductIdentity(opts) {
  const {
    mode = 'auto', productId = '', productName = '', requestedName = '',
    productMap = {}, queueGroups = {}, existingDirs = {},
  } = opts || {};
  const mapped = productMap[productId] || '';
  let known = (mapped && (queueGroups[mapped] || existingDirs[mapped])) ? mapped : '';
  if (!known && productName) {
    const clean = (s) => String(s || '').replace(/[【】\[\]（）()!！,，.。:：~～\-—_\s]/g, '').toLowerCase();
    const c = clean(productName);
    if (c) {
      for (const n of Object.keys(queueGroups)) {
        const cn = clean(n);
        if (cn && (c.includes(cn) || cn.includes(c))) { known = n; break; }
      }
    }
  }
  if (mode === 'history') {
    if (!known) return { ok: false, error: '没查到这个商品的历史文件夹，请改选「新增商品」，或手动填已有的 tab 名' };
    return { ok: true, name: known, isHistory: true, reason: '你指定为历史商品，复用已有文件夹' };
  }
  if (mode === 'new') {
    return { ok: true, name: safeName(requestedName) || safeName(productName) || '新商品',
      isHistory: false, reason: '你指定为新增商品，将新建同名文件夹' };
  }
  if (known) return { ok: true, name: known, isHistory: true,
    reason: '按商品ID/名称识别为历史商品「' + known + '」，直接复用已有文件夹，不新建' };
  return { ok: true, name: safeName(requestedName) || safeName(productName) || '新商品',
    isHistory: false, reason: '没查到历史记录，按新增商品处理，将新建同名文件夹' };
}

/* ---------------- 页面只读状态（不点击、不导航、不发请求） ---------------- */
const PAGE_STATE_JS = String.raw`(() => {
  const body = String((document.body && document.body.innerText) || '').slice(0, 40000);
  const pager = document.querySelector('[class*=pagination]');
  const pgText = pager ? pager.innerText.replace(/\s+/g, ' ') : '';
  const m = body.match(/共\s*([\d,]+)\s*条/);
  const next = document.querySelector('li[title="下一页"]');
  const check = document.querySelector('input#videoCheckboxId._video-check-box');
  // 本页行指纹：翻页后新数据是异步渲染的，光看页码不够，必须等行内容真的换了（2026-11-13 修复）
  const table = check?.closest('table');
  const amountHeader = Array.from(table?.querySelectorAll('thead th') || [])
    .find((th) => th.innerText.trim() === '用户支付金额');
  const rowEls = Array.from(table?.querySelectorAll('tbody div.copy-btn[data-vid]') || [])
    .filter((d) => d.getAttribute('data-vid') !== 'all');
  // 表头全选框会和实际行不同步：翻页后 React 有时把表头留成已勾，行其实一个没勾，
  // 这时如果只看表头就会跳过「点全选」，复制出来是空的（2026-11-13 用户 0/50 就是这种）
  const rowBoxes = Array.from(document.querySelectorAll('tbody input[type=checkbox]'));
  const checkedRows = rowBoxes.filter((c) => c.checked).length;
  const activeLi = pager ? Array.from(pager.querySelectorAll('li')).find((li) => /item-active|active/i.test(String(li.className || ''))) : null;
  return {
    hasList: /短视频列表/.test(body) && !!document.querySelector('div.copy-btn[data-vid="all"]'),
    total: m ? Number(m[1].replace(/,/g, '')) : 0,
    pager: pgText.slice(0, 200),
    activePage: activeLi ? String(activeLi.innerText || '').trim().slice(0, 6) : '',
    rows: rowEls.length,
    rowKey: rowEls.map((el) => el.getAttribute('data-vid')).join('#'),
    payAmounts: rowEls.map((el) => el.closest('tr')?.cells[amountHeader?.cellIndex]?.innerText || ''),
    rowCheckTotal: rowBoxes.length,
    checkedRows,
    nextDisabled: next ? (next.getAttribute('aria-disabled') === 'true' || /disabled/i.test(String(next.className || ''))) : true,
    checkAllChecked: check ? !!check.checked : null,
    checkAllIndeterminate: check ? !!check.indeterminate : null,
    checkAllFound: !!check,
    copyAllFound: !!document.querySelector('div.copy-btn[data-vid="all"]'),
    productName: (() => { const pm = body.match(/竞品详情\s*\n\s*([^\n]{4,80})/); return pm ? pm[1].trim() : ''; })(),
    focused: document.hasFocus(),
    visibility: String(document.visibilityState || ''),
    bodyHead: body.slice(0, 6000)
  };
})()`;

/* 2026-11-13 实测：罗盘的「复制全部」不走 navigator.clipboard.writeText / document.execCommand，
   页面内挂钩一条也拦不到（用探针验证过）。所以**唯一可靠通道是系统剪贴板**，
   前提是这个标签是「当前正在看的那个」——Chrome 不允许后台标签写剪贴板。
   做法：采集前用 CDP Target.activateTarget 把它翻到前面，再用轮询等待剪贴板变化。 */

/* ---------------- 极简 CDP 客户端（复用 web-access 代理） ---------------- */

/* 2026-11-14 实测：第 10 页复制完，下一句读页面状态就抛 `fetch failed`，整单采集原地失败。
   当时代理（3456）和页面都活得好好的，属于「本地 HTTP 连接层面的一次抖动」，
   不是罗盘不给数据、也不是配额。这类抖动本来重试一次就好，不该把整单作废。
   所以所有代理请求统一走 withRetry：只有确认是网络层抖动才重试，业务错误照旧立刻抛。 */
/* 任务日志钩子：传输层自动重试时写一行到当前任务的执行日志里 */
let netLog = null;
export function setNetLogger(fn) { netLog = typeof fn === 'function' ? fn : null; }

export function isTransientNetError(e) {
  const msg = String((e && e.message) || e || '');
  if (/fetch failed|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|other side closed|terminated|network/i.test(msg)) return true;
  const code = e && e.cause && e.cause.code;
  return /ECONNRESET|ECONNREFUSED|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT/i.test(String(code || ''));
}

export async function withRetry(fn, { times = 3, label = '', onRetry = null } = {}) {
  let lastErr = null;
  for (let i = 0; i < times; i++) {
    try {
      return await fn(i);
    } catch (e) {
      lastErr = e;
      if (!isTransientNetError(e) || i === times - 1) throw e;
      if (onRetry) { try { onRetry(i + 1, e); } catch {} }
      if (netLog) { try { netLog('网络抖了一下（' + ((e && e.message) || e) + '），自动重试 ' + (i + 1) + '/' + (times - 1) + '，不影响进度'); } catch {} }
      await sleep(300 + i * 500);
    }
  }
  throw lastErr || new Error('请求失败' + (label ? '：' + label : ''));
}

async function cdpGet(p, ms = 6000) {
  if (!PROXY) throw new Error('未配置独立 CDP 代理，可使用粘贴链接。');
  return withRetry(async () => {
    const r = await fetch(PROXY + p, { signal: AbortSignal.timeout(ms) });
    if (!r.ok) throw new Error('CDP ' + p + ' -> ' + r.status);
    return r.json();
  }, { label: p });
}
async function evalJs(target, expr, ms = EVAL_TIMEOUT_MS) {
  return withRetry(async () => {
    const r = await fetch(PROXY + '/eval?target=' + encodeURIComponent(target), {
      method: 'POST', body: expr, signal: AbortSignal.timeout(ms),
    });
    const d = await r.json();
    if (d && d.error) throw new Error(d.error);
    return d ? d.value : null;
  }, { label: 'eval' });
}
async function clickAt(target, selector, ms = EVAL_TIMEOUT_MS) {
  return withRetry(async () => {
    const r = await fetch(PROXY + '/clickAt?target=' + encodeURIComponent(target), {
      method: 'POST', body: selector, signal: AbortSignal.timeout(ms),
    });
    const d = await r.json();
    if (d && d.error) throw new Error(d.error);
    if (!d || !d.clicked) throw new Error('点击没生效：' + selector);
    return d;
  }, { label: 'click ' + selector });
}
/** 滚动与真实点击拆成两次调用：先把元素滚到视口中央，等滚动结束再派发真实鼠标事件。
    2026-11-13 加固：点之前用 elementFromPoint 复核中心点是否真的落在这个元素上；
    被吸顶表头/弹层挡住时不硬点，重新滚动再试，三次都不中就明确报错，不制造"点了但没反应"。 */
async function clickReal(target, selector) {
  const sel = JSON.stringify(selector);
  let lastTag = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const prep = `(()=>{const el=document.querySelector(${sel});if(!el)return null;
      el.scrollIntoView({block:'center',behavior:'instant'});
      const r=el.getBoundingClientRect();
      const x=r.left+r.width/2, y=r.top+r.height/2;
      const hit=document.elementFromPoint(x,y);
      return {ok: !!(hit && (el===hit||el.contains(hit))), x:Math.round(x), y:Math.round(y), tag: hit?hit.tagName:'', cls: hit?String(hit.className).slice(0,40):''};})()`;
    const info = await evalJs(target, prep);
    if (!info) throw new Error('页面上找不到元素：' + selector);
    lastTag = (info.tag || '') + ' ' + (info.cls || '');
    if (info.ok) {
      await sleep(150);
      return clickAt(target, selector);
    }
    await sleep(400);
  }
  throw new Error('元素被遮挡、点不到：' + selector + '（中心点实际命中 ' + lastTag.trim() + '）');
}

async function pageState(target, ms = EVAL_TIMEOUT_MS) {
  const s = await evalJs(target, PAGE_STATE_JS, ms);
  if (!s || typeof s !== 'object') throw new Error('读取罗盘页面状态失败');
  return s;
}

function readClipboard() {
  return execFileSync('/usr/bin/pbpaste', { encoding: 'utf8' });
}
/** 写探针并回读确认（2026-11-13 加固）：
    macOS 上 pbcopy 偶发写不进当前剪贴板池（还会被通用剪贴板/剪贴板工具抢）。
    以前写完不核对，探针没落进去时 waitClipboardChange 第一次读到的就是上一页残留内容——
    要么直接误判成功（把上一页那 10 条当本页），要么立刻判失败（日志只过 2 秒就说"4 秒没变化"）。 */
function setClipboardVerified(text, tries = 3) {
  const want = String(text);
  const sab = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < tries; i++) {
    try { execFileSync('/usr/bin/pbcopy', { input: want }); } catch {}
    try { if (String(readClipboard()).trim() === want.trim()) return true; } catch {}
    Atomics.wait(sab, 0, 0, 120);
  }
  return false;
}

/** 只读找用户已打开的罗盘竞品详情页；没有就报错，绝不代开 */
export async function findLuopanTarget() {
  const raw = await cdpGet('/targets');
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.targets) ? raw.targets : []);
  return list.find((t) => t && t.type === 'page' &&
    /compass\.jinritemai\.com/.test(String(t.url || '')) &&
    /rank-product\/detail/.test(String(t.url || ''))) || null;
}

/** 列出所有已打开的罗盘商品页（2026-11-13 用户机器上同时开了 4 个）。
    只读：逐个读商品名、是否停在「短视频列表」、当前可见性；不点击、不导航。 */
export async function listLuopanTabs() {
  const raw = await cdpGet('/targets');
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.targets) ? raw.targets : []);
  const pages = list.filter((t) => t && t.type === 'page' &&
    /compass\.jinritemai\.com/.test(String(t.url || '')) &&
    /rank-product\/detail/.test(String(t.url || '')));
  const out = [];
  for (const t of pages) {
    const item = {
      target: t.targetId, url: String(t.url || '').slice(0, 220),
      productId: productIdFromUrl(t.url), productName: '',
      hasList: false, total: 0, pager: '', visibility: '',
    };
    try {
      const st = await pageState(t.targetId, 6000);
      item.productName = st.productName || '';
      item.hasList = !!st.hasList;
      item.total = st.total || 0;
      item.pager = st.pager || '';
      item.visibility = st.visibility || '';
    } catch {}
    out.push(item);
  }
  return out;
}

/** 用 CDP 浏览器级连接把这个标签翻到前面（用户 2026-11-13 选：自动翻，采完不切回）。
    Chrome 136+ 关掉了 /json 的 HTTP 接口，只能读 DevToolsActivePort 走 WebSocket。
    连接失败不抛错，交给上层用 visibility 复核。 */
export async function activateChromeTarget(targetId, ms = 2500) {
  const profile = process.env.WUJIE_CHROME_PROFILE;
  if (!profile) return false;
  const file = path.join(profile, 'DevToolsActivePort');
  let port = '', wsPath = '';
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    port = String(lines[0] || '').trim();
    wsPath = String(lines[1] || '').trim();
  } catch { return false; }
  if (!port || !wsPath || !targetId) return false;
  return await new Promise((resolve) => {
    let done = false;
    let socket = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { if (socket) socket.close(); } catch {}
      resolve(v);
    };
    const timer = setTimeout(() => finish(false), ms);
    try { socket = new WebSocket('ws://127.0.0.1:' + port + wsPath); } catch { clearTimeout(timer); return resolve(false); }
    socket.onopen = () => {
      try { socket.send(JSON.stringify({ id: 1, method: 'Target.activateTarget', params: { targetId } })); }
      catch { clearTimeout(timer); finish(false); }
    };
    socket.onmessage = (e) => {
      try {
        const m = JSON.parse(typeof e.data === 'string' ? e.data : '');
        if (m && m.id === 1) { clearTimeout(timer); finish(!m.error); }
      } catch {}
    };
    socket.onerror = () => { clearTimeout(timer); finish(false); };
    socket.onclose = () => { clearTimeout(timer); finish(false); };
  });
}

/** 采集前确保标签是「当前正在看的那个」：不是就翻到前面，并轮询 visibility 复核。
    返回 { ok, visibility }；ok=false 时上层要停下并让人工切前台。 */
async function ensureForeground(target, log) {
  let st = null;
  try { st = await pageState(target, 8000); } catch (e) {
    return { ok: false, visibility: '', error: '读不到罗盘页面状态：' + e.message };
  }
  if (st.visibility === 'visible') return { ok: true, visibility: st.visibility };
  log('罗盘标签当前不在前台（' + (st.visibility || 'hidden') + '）：正在自动切到前台，复制需要前台才能写剪贴板…');
  await activateChromeTarget(target);
  for (let i = 0; i < 15; i++) {
    await sleep(200);
    try {
      st = await pageState(target, 8000);
      if (st.visibility === 'visible') {
        // 刚从后台切回来，页面会因 visibilitychange 重新渲染一轮，等稳了再点，避免点空
        await sleep(600);
        log('已切到前台（' + (i * 200 + 200) + 'ms），开始逐页复制');
        return { ok: true, visibility: st.visibility };
      }
    } catch {}
  }
  return { ok: false, visibility: st ? st.visibility : '' };
}

/** 点完「复制全部」后轮询剪贴板，直到它不再是探针（最多 4 秒）。
    以前固定等 450ms 一次，页面稍慢就误判成失败。 */
async function waitClipboardChange(probe, maxMs = 4000) {
  const t0 = Date.now();
  let cur = '';
  try { cur = readClipboard(); } catch {}
  while (Date.now() - t0 < maxMs) {
    if (String(cur).trim() !== String(probe).trim()) return cur;
    await sleep(200);
    try { cur = readClipboard(); } catch {}
  }
  return cur;
}

/** 读当前页状态；如果列表还在 loading（0 行），最多等 maxMs 让它渲染出来再返回。
    罗盘换页后表格会先清空再填数据，早一拍读到 0 行就点复制，只会拿到上一页缓存。 */
async function readReadyState(target, maxMs = 8000) {
  let st = null;
  try { st = await pageState(target, EVAL_TIMEOUT_MS); } catch { return { ok: false, state: null }; }
  if (st.rows) return { ok: true, state: st };
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    await sleep(400);
    try {
      st = await pageState(target, EVAL_TIMEOUT_MS);
      if (st.rows) return { ok: true, state: st };
    } catch {}
  }
  return { ok: false, state: st };
}

/** 翻页后轮询等新页真正渲染完；超时返回 ok:false，上层立即停，绝不拿旧页数据继续跑 */
async function waitPageTurn(target, prev, wantPage, maxMs = PAGE_READY_MAX_MS) {
  const t0 = Date.now();
  await sleep(PAGE_WAIT_MS);
  let last = null;
  while (Date.now() - t0 < maxMs) {
    try {
      last = await pageState(target, 8000);
      if (pageTurnOk(prev, last, wantPage)) return { ok: true, waited: Date.now() - t0, state: last };
    } catch {}
    await sleep(500);
  }
  return { ok: false, waited: Date.now() - t0, state: last };
}

function productIdFromUrl(url) {
  const m = String(url || '').match(/product_id=(\d+)/);
  return m ? m[1] : '';
}
function readProductMap(dataDir) {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'auto-products.json'), 'utf8')) || {}; }
  catch { return {}; }
}
function saveProductMap(dataDir, map) {
  try { fs.writeFileSync(path.join(dataDir, 'auto-products.json'), JSON.stringify(map, null, 2)); } catch {}
}
function safeName(s) {
  return String(s || '').replace(/[\\/:*?"<>|\n\r\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
}

/* ---------------- 路由与编排 ---------------- */
export function createLuopanCollectRoutes(ctx) {
  const { json, body, PORT, readQueue, saveQueue, ensureDirs, syncOutDir, downloadGroup, productHistory } = ctx;
  let current = null, seq = 0;

  const snapshot = () => (current ? {
    id: current.id, state: current.state, stage: current.stage, message: current.message,
    name: current.name, source: current.source, targetCount: current.targetCount,
    productMode: current.productMode, isHistory: current.isHistory,
    identityReason: current.identityReason, requestedName: current.requestedName,
    productName: current.productName,
    target: current.target, productId: current.productId,
    stats: current.stats, downloadStats: current.downloadStats, stoppedAt: current.stoppedAt, stopReason: current.stopReason,
    log: current.log.slice(-60), startedAt: current.startedAt, endedAt: current.endedAt,
  } : null);

  const logTo = (job) => (msg) => {
    job.log.push({ t: Date.now(), msg });
    if (job.log.length > 400) job.log.splice(0, 200);
    job.message = msg;
  };

  function importIds(job, ids, log) {
    // 0 条新增时绝不写队列：以前一次失败任务仍会新建空 tab / 空文件夹并切走 active
    if (!ids.length) {
      job.stats.added = 0;
      log('本次没有新增链接，队列、保存目录与当前商品保持原状（不新建文件夹、不切换 tab）');
      return;
    }
    const q = readQueue();
    if (!q.groups[job.name]) q.groups[job.name] = [];
    const prev = q.groups[job.name];
    const links = ids.map((id) => 'https://www.douyin.com/video/' + id);
    const next = [...new Set([...prev, ...links])];
    const added = next.length - prev.length;
    q.groups[job.name] = next;
    q.active = job.name;
    if (ensureDirs) ensureDirs(q);
    saveQueue(q);
    if (syncOutDir) syncOutDir(q.dirs[job.name]);
    job.stats.added = added;
    job.stats.dir = q.dirs[job.name];
    log('已入队 ' + added + ' 条到「' + job.name + '」，保存到 ' + q.dirs[job.name]);
    // 新增商品：记下 product_id → tab 名，下次同一商品自动识别为历史商品、复用同一个文件夹
    if (ctx.dataDir && job.productId && job.name) {
      const map = readProductMap(ctx.dataDir);
      if (map[job.productId] !== job.name) { map[job.productId] = job.name; saveProductMap(ctx.dataDir, map); }
    }
  }

  async function run(job) {
    const log = logTo(job);
    // 让传输层的自动重试也进任务日志，用户能看到「抖了一下、已自己重试」而不是突然中断
    setNetLogger(log);
    try {
      job.state = 'running';
      job.stage = 'probe';

      log('商品身份：' + job.identityReason +
          (job.requestedName && job.requestedName !== job.name
            ? '；你填的是「' + job.requestedName + '」，已按商品ID纠正为「' + job.name + '」'
            : '') +
          (job.isHistory ? '；复用已有文件夹 ' + (readQueue().dirs[job.name] || '') : '；将新建同名文件夹'));

      // 采集视频数 = 去重后真正新增的条数；边采边排除本商品历史，达标即停
      const qInit = readQueue();
      const collectState = {
        history: historyIds(qInit, job.name, productHistory(qInit, job.name, job.productId)),
        seen: job.seen, collected: job.collected,
      };
      const targetCount = job.targetCount;
      log('目标采集视频数 ' + targetCount + ' 条（去重后新增）；本商品历史 ' + collectState.history.size + ' 条，采集时即时排除');

      if (job.source === 'paste') {
        const parsed = parseLuopanLinks(job.linksText);
        job.stats.input = parsed.ids.length + parsed.duplicates + parsed.invalid;
        job.stats.invalid = parsed.invalid;
        job.stats.duplicates = parsed.duplicates;
        if (!parsed.ids.length) throw new Error('粘贴内容里没有合法作品 ID（只认标准视频链接或纯数字 ID）');
        const acc = accumulatePage(collectState, parsed.ids, targetCount);
        job.stats.rows = parsed.ids.length;
        job.stats.excluded = acc.excludedHistory;
        job.stats.duplicates += acc.duplicated;
        if (acc.reached) { job.stoppedAt = 1; job.stopReason = '已达到指定采集数 ' + targetCount + ' 条'; }
        log('粘贴兜底：0 次罗盘请求，合法 ' + parsed.ids.length + ' 条 / 重复 ' + job.stats.duplicates +
            ' 条 / 非法 ' + parsed.invalid + ' 条 / 本商品历史排除 ' + acc.excludedHistory +
            ' 条 → 取新增 ' + job.collected.length + '/' + targetCount + ' 条');
      } else {
        const fg = await ensureForeground(job.target, log);
        if (!fg.ok) {
          throw new Error('罗盘标签不在前台，自动切前台没成功' + (fg.error ? '（' + fg.error + '）' : '') +
            '。请手动点一下这个罗盘标签，再点开始；复制需要前台才能写入剪贴板。');
        }
        job.stats.foreground = true;
        let st0 = await pageState(job.target);
        if (!st0.hasList) throw new Error('「' + (job.productName || job.name) + '」的罗盘页面不在「短视频列表」，请先在页面点开「视频分析 → 短视频列表」，再点开始');
        if (!st0.checkAllFound || !st0.copyAllFound) throw new Error('罗盘页面结构变了，找不到全选或「复制全部」按钮，已停止');
        job.productName = st0.productName || '';
        const sig0 = detectStopSignal(st0.bodyHead);
        if (sig0) throw new Error('罗盘页面已提示「' + sig0 + '」，按约定立即停止，不重试');
        if (!st0.activePage) throw new Error('无法确认罗盘列表页码，本次未入队');
        if (st0.activePage !== '1') {
          log('当前在第 ' + st0.activePage + ' 页，返回第 1 页从最高支付金额开始采集');
          await clickReal(job.target, SEL_FIRST);
          const first = await waitPageTurn(job.target, st0, '1');
          if (!first.ok || first.state.activePage !== '1') {
            throw new Error('未能返回罗盘列表第 1 页，请在罗盘切到第 1 页后重试');
          }
          st0 = first.state;
        }
        job.stats.total = st0.total;
        job.stats.pager = st0.pager;
        log('开始采集：' + (st0.total ? '页面标称共 ' + st0.total + ' 条' : '未读到标称条数') +
            ' · ' + st0.pager +
            ' · 从第 1 页按用户支付金额降序采集；目标新增 ' + targetCount + ' 条，达标即停');

        let lastPayAmount = null;
        for (let page = 1; page <= MAX_PAGES; page++) {
          if (job.canceled) break;
          const ready = await readReadyState(job.target);
          if (!ready.state) {
            job.stoppedAt = page; job.stopReason = '读不到罗盘页面状态';
            log('第 ' + page + ' 页停止：' + job.stopReason + '，请确认标签还在、页面没崩');
            break;
          }
          const st = ready.state;
          const sig = detectStopSignal(st.bodyHead);
          if (sig) {
            job.stoppedAt = page; job.stopReason = sig;
            log('第 ' + page + ' 页停止：罗盘提示「' + sig + '」，按约定立即停止，不重试不绕过');
            break;
          }
          if (!st.checkAllFound || !st.copyAllFound) {
            job.stoppedAt = page; job.stopReason = '页面结构变化';
            log('第 ' + page + ' 页停止：全选或「复制全部」按钮不见了，已停止');
            break;
          }
          if (!ready.ok) {
            job.stoppedAt = page; job.stopReason = '本页列表一直没渲染出来（0 行）';
            log('第 ' + page + ' 页停止：' + job.stopReason + '，为避免复制到上一页数据，就地停止');
            break;
          }
          if (Number(st.activePage) !== page) {
            throw new Error('罗盘列表页码变动，预期第 ' + page + ' 页，本次未入队');
          }
          const order = checkPayAmountOrder(st.payAmounts, lastPayAmount);
          if (order.error) {
            throw new Error('罗盘第 ' + page + ' 页' + order.error + '，无法确认支付金额降序，本次未入队');
          }
          // 中途如果你切走了标签，这里再翻回前台；翻不回来就停
          if (st.visibility !== 'visible') {
            const again = await ensureForeground(job.target, log);
            if (!again.ok) {
              job.stoppedAt = page; job.stopReason = '标签被切走且自动翻回前台失败';
              log('第 ' + page + ' 页停止：' + job.stopReason + '，请手动点一下罗盘标签再重试');
              break;
            }
          }

          // 探针 → 勾全选 → 点复制全部 → 轮询系统剪贴板（最多 4 秒）
          const probe = 'WUJIE_LP_' + job.id + '_P' + page;
          if (!setClipboardVerified(probe)) {
            job.stoppedAt = page; job.stopReason = '系统剪贴板写不进去（pbcopy 回读不一致）';
            log('第 ' + page + ' 页停止：' + job.stopReason + '，没法用探针判断复制是否成功，就地停止不瞎猜');
            break;
          }
          // 需不需要点全选：以「实际勾选的行数」为准，表头状态可能和行不同步
          if (needCheckAll(st)) {
            await clickReal(job.target, SEL_CHECK_ALL);
            await sleep(CLICK_WAIT_MS);
            let c = await pageState(job.target, 8000).catch(() => null);
            if (!checkAllOk(c)) {
              // 表头残留“已勾”时第一次点等于取消，再点一次才会真正全选
              await clickReal(job.target, SEL_CHECK_ALL);
              await sleep(CLICK_WAIT_MS);
              c = await pageState(job.target, 8000).catch(() => null);
              if (!checkAllOk(c)) {
                job.stoppedAt = page; job.stopReason = '点了全选但一个都没勾上';
                log('第 ' + page + ' 页停止：' + job.stopReason +
                    '（表头=' + (c ? c.checkAllChecked : '?') + '，已勾行=' + (c ? c.checkedRows : '?') +
                    '/' + (c ? c.rows : '?') + '），复制出来会是空的，就地停止');
                break;
              }
            }
            log('第 ' + page + ' 页已勾选 ' + (c ? c.checkedRows : '?') + ' 行，准备复制');
          }
          await sleep(CLICK_WAIT_MS);
          await clickReal(job.target, SEL_COPY_ALL);
          const clip = await waitClipboardChange(probe, 4000);
          const links = String(clip).match(LINK_RE) || [];
          const ids = links.map((l) => (l.match(VIDEO_ID_RE) || [])[1]).filter(Boolean);

          if (String(clip).trim() === probe || !ids.length) {
            let lateSignal = '', lateState = null;
            try { lateState = await pageState(job.target); lateSignal = detectStopSignal(lateState.bodyHead); } catch {}
            // 分辨「剪贴板压根没变」和「变了但不是链接」——两种病因完全不同，日志必须分得清
            const unchanged = String(clip).trim() === probe;
            const head = String(clip).replace(/\s+/g, ' ').trim().slice(0, 80);
            job.stoppedAt = page;
            job.stopReason = lateSignal || (unchanged
              ? '复制全部没拿到链接（4 秒内剪贴板没有变化）'
              : '剪贴板变了但不是作品链接（长度 ' + String(clip).length + '，内容：' + (head || '空') + '）');
            log('第 ' + page + ' 页停止：' + job.stopReason +
                (lateState ? '（当时表头=' + (lateState.checkAllChecked === null ? '找不到' : lateState.checkAllChecked) +
                  '，已勾行=' + lateState.checkedRows + '/' + lateState.rows +
                  '，' + (lateState.visibility || '') + '）' : '') +
                '。请确认罗盘标签在前台、没有弹窗后重试；不重试不绕过');
            break; // 立即停止，不重试
          }

          // 兜底：本页复制出来的和上一页一模一样 → 页面根本没翻，立刻停（2026-11-13 就是这里连续空转 17 页）
          if (job.lastPageIds.length && samePageSets(ids, job.lastPageIds)) {
            job.stoppedAt = page; job.stopReason = '本页复制内容与上一页完全相同，页面没有真正翻页';
            log('第 ' + page + ' 页停止：' + job.stopReason + '，不再重复复制同一页');
            break;
          }
          job.lastPageIds = ids;

          lastPayAmount = order.last;
          const acc = accumulatePage(collectState, ids, targetCount);
          job.pages = page;
          job.stats.rows += ids.length;
          job.stats.excluded += acc.excludedHistory;
          job.stats.duplicates += acc.duplicated;
          log('第 ' + page + ' 页：复制 ' + ids.length + ' 条，新增 ' + acc.added + ' 条 / 历史排除 ' +
              acc.excludedHistory + ' 条 / 跨页重复 ' + acc.duplicated + ' 条，累计 ' +
              job.collected.length + '/' + targetCount + ' 条');
          if (acc.reached) {
            job.stoppedAt = page;
            job.stopReason = '已达到指定采集数 ' + targetCount + ' 条';
            log('已达到指定采集数 ' + targetCount + ' 条，停止翻页（省罗盘当日配额）');
            break;
          }

          // 翻页与复制拆开：先只读判断末页/风控，再单独一次真实点击翻页
          const st2 = await pageState(job.target);
          const sig2 = detectStopSignal(st2.bodyHead);
          if (sig2) {
            job.stoppedAt = page; job.stopReason = sig2;
            log('第 ' + page + ' 页后停止：罗盘提示「' + sig2 + '」，按约定立即停止');
            break;
          }
          if (st2.nextDisabled) { log('已到末页（' + st2.pager + '）'); break; }
          const curPage = Number(st2.activePage);
          if (curPage !== page || st2.rowKey !== st.rowKey) {
            throw new Error('采集期间罗盘列表发生变化，本次未入队');
          }
          const wantPage = String(curPage + 1);
          // 翻页点击带重试很容易「点两次跳两页」，所以这里不用通用重试：
          // 报网络抖动时先读一次页码，没翻才补点一次，已经翻了就直接进等待。
          try {
            await clickReal(job.target, SEL_NEXT);
          } catch (e) {
            if (!isTransientNetError(e)) throw e;
            const after = await pageState(job.target).catch(() => null);
            const moved = after && curPage && Number(after.activePage) > curPage;
            if (moved) {
              log('翻页点击报网络抖动，但页面已到第 ' + after.activePage + ' 页，按已翻页继续');
            } else {
              log('翻页点击报网络抖动（' + e.message + '），页面没动，补点一次');
              await clickReal(job.target, SEL_NEXT);
            }
          }
          // 关键修复：翻页后必须等新页真的渲染出来（罗盘要重新拉数据，实测 4~6 秒）
          const turned = await waitPageTurn(job.target, st2, wantPage);
          if (!turned.ok) {
            job.stoppedAt = page; job.stopReason = '点了下一页但页面没有翻过去（' + Math.round(turned.waited / 1000) + ' 秒没等到新数据）';
            log('第 ' + page + ' 页后停止：' + job.stopReason + '，不重复复制同一页；请手动翻一页确认罗盘正常后重试');
            break;
          }
          log('已翻到第 ' + (turned.state.activePage || wantPage || (page + 1)) + ' 页（' +
              Math.round(turned.waited / 1000) + ' 秒渲染完，本页 ' + turned.state.rows + ' 行）');
        }
      }

      job.stage = 'import';
      const q0 = readQueue();
      const ded = dedupeForProduct(q0, job.name, job.collected, productHistory(q0, job.name, job.productId));
      job.stats.excluded += ded.excluded.length;
      job.stats.unique = job.collected.length;
      job.stats.target = targetCount;
      log('入队前复核：又排除本商品历史 ' + ded.excluded.length + ' 条，最终新增 ' + ded.fresh.length + ' 条');
      importIds(job, ded.fresh, log);

      const collected = '采到 ' + job.collected.length + '/' + targetCount + ' 条新增，历史排除 ' +
        job.stats.excluded + ' 条，入队 ' + job.stats.added + ' 条' +
        (job.stopReason ? '；停在第 ' + job.stoppedAt + ' 页（' + job.stopReason + '）' : '');
      let download = null;
      if (!job.canceled) {
        job.stage = 'download';
        log('采集结束：' + collected + '。现在处理本商品待下载链接');
        download = await downloadGroup(job.name, {
          canceled: () => job.canceled,
          onWait: () => log('正在等待当前下载结束，完成后自动下载「' + job.name + '」'),
          onProgress: (batch) => { job.downloadStats = batch.stats; log(batch.message); },
        });
      }
      const stopped = job.canceled || download?.state === 'canceled';
      const failed = download?.state === 'failed';
      job.state = stopped ? 'canceled' : failed ? 'failed' : 'done';
      job.stage = failed ? 'error' : 'done';
      job.endedAt = Date.now();
      log((stopped ? '已停止' : '采集结束') + '：' + collected +
          (download ? '。' + download.message : stopped ? '' : '。本商品没有待下载的视频'));
    } catch (e) {
      job.state = 'failed';
      job.stage = 'error';
      job.message = e.message || String(e);
      job.endedAt = Date.now();
      try {
        const tip = isTransientNetError(e)
          ? '（本地连接抖动，已自动重试 3 次仍失败；重跑会从第 1 页重新检查商品历史）'
          : '（已停止，本次未入队）';
        log('失败并停止：' + job.message + tip);
      } catch {}
    } finally {
      setNetLogger(null);
    }
  }

  return async function handle(req, res, p) {
    if (!p.startsWith('/api/luopan-collect/')) return false;

    /* 只读探测：列出所有已打开的罗盘商品页，供前端下拉选品 */
    if (p === '/api/luopan-collect/probe' && req.method === 'GET') {
      try {
        const tabs = await listLuopanTabs();
        if (!tabs.length) return json(res, 200, { ok: false, tabs: [], message: '没有检测到已打开的罗盘「竞品详情」标签。请先在 Chrome 打开该商品的「视频分析 → 短视频列表」，本功能不会代你打开或刷新。' }), true;
        const map = ctx.dataDir ? readProductMap(ctx.dataDir) : {};
        const q = readQueue();
        const enriched = tabs.map((t) => {
          const ident = resolveProductIdentity({ mode: 'auto', productId: t.productId,
            productName: t.productName, productMap: map, queueGroups: q.groups, existingDirs: q.dirs });
          return {
            ...t,
            suggestName: ident.name || map[t.productId] || '',
            isHistory: ident.isHistory, identityReason: ident.reason,
            historyDir: ident.isHistory ? (q.dirs[ident.name] || '') : '',
          };
        });
        const recommended = (enriched.find((t) => t.hasList && t.visibility === 'visible') ||
          enriched.find((t) => t.visibility === 'visible') ||
          enriched.find((t) => t.hasList) || enriched[0]).target;
        return json(res, 200, {
          ok: true, tabs: enriched, recommended,
          message: '检测到 ' + enriched.length + ' 个已打开的罗盘商品页',
        }), true;
      } catch (e) {
        return json(res, 200, { ok: false, tabs: [], message: '连不上 Chrome 调试代理：' + e.message }), true;
      }
    }

    if (p === '/api/luopan-collect/status' && req.method === 'GET') {
      return json(res, 200, { job: snapshot() }), true;
    }

    if (p === '/api/luopan-collect/start' && req.method === 'POST') {
      if (req.headers.origin && !['http://127.0.0.1:', 'http://localhost:'].some((b) => req.headers.origin === b + PORT)) {
        return json(res, 403, { error: '来源不允许' }), true;
      }
      if (current && current.state === 'running') return json(res, 409, { error: '已有一个罗盘采集任务在跑' }), true;
      const b = await body(req);
      const source = b.source === 'paste' ? 'paste' : 'auto';
      if (source === 'auto' && process.platform !== 'darwin') {
        return json(res, 400, { error: '罗盘自动复制依赖 macOS 剪贴板，请使用粘贴链接或罗盘连接扩展。' }), true;
      }
      const rawName = String(b.name || '').trim();
      const requestedName = safeName(rawName);
      const productMode = ['auto', 'history', 'new'].includes(b.productMode) ? b.productMode : 'auto';
      // 采集视频数 = 去重后新增条数；默认 100，上限 1000（罗盘每日约 200 条预览，超额会自动停）
      const count = Math.max(1, Math.min(1000, Number(b.count) || 100));
      if (!requestedName && productMode === 'new') return json(res, 400, { error: '新增商品请填商品/tab 名，用于绑定同名文件夹' }), true;
      if (source === 'paste' && !String(b.links || '').trim()) return json(res, 400, { error: '请粘贴罗盘复制的链接' }), true;

      // 选品：前端下拉传 target（推荐）；没传就按商品名在所有已打开商品页里匹配
      let target = '', productId = '', productName = '', chosen = null;
      try {
        const qPre = readQueue();
        const mapPre = ctx.dataDir ? readProductMap(ctx.dataDir) : {};
        const tabs = (await listLuopanTabs()).map((t) => {
          const ident = resolveProductIdentity({ mode: 'auto', productId: t.productId,
            productName: t.productName, productMap: mapPre, queueGroups: qPre.groups, existingDirs: qPre.dirs });
          return { ...t, suggestName: ident.name || mapPre[t.productId] || '' };
        });
        const want = String(b.target || '').trim();
        if (want) chosen = tabs.find((t) => t.target === want) || null;
        if (!chosen && rawName) {
          const hits = matchTabsByName(tabs, rawName);
          if (hits.length === 1) chosen = hits[0];
        }
        if (!chosen && source === 'auto') {
          const list = tabs.map((t) => '「' + (t.productName || t.productId) + '」' + (t.hasList ? '已开列表' : '停在商品概览')).join('、');
          return json(res, 400, { error: '没找到和你填的商品名匹配的罗盘页面。你现在打开的有：' + (list || '（无）') + '。请先在 Chrome 打开这个商品的「视频分析 → 短视频列表」' }), true;
        }
        if (chosen) {
          target = chosen.target; productId = chosen.productId; productName = chosen.productName;
          if (source === 'auto' && !chosen.hasList) {
            return json(res, 400, { error: '「' + (chosen.productName || chosen.productId) + '」的罗盘页面还停在「商品概览」，请先点开页面上的「视频分析 → 短视频列表」，再点开始' }), true;
          }
        }
      } catch (e) {
        if (source === 'auto') return json(res, 400, { error: '连不上 Chrome 调试代理：' + e.message }), true;
      }

      // 按商品ID/名称认出历史商品 → 强制复用已有 tab 与文件夹，绝不因为填了新名字就另建
      const q = readQueue();
      const map = ctx.dataDir ? readProductMap(ctx.dataDir) : {};
      const ident = resolveProductIdentity({ mode: productMode, productId, productName,
        requestedName, productMap: map, queueGroups: q.groups, existingDirs: q.dirs });
      if (!ident.ok) return json(res, 400, { error: ident.error }), true;

      current = {
        id: 'lp-' + Date.now().toString(36) + (++seq), state: 'running', stage: 'probe',
        message: '开始…', name: ident.name, requestedName, source,
        productMode, isHistory: ident.isHistory, identityReason: ident.reason, productName,
        targetCount: count, target, productId, linksText: String(b.links || ''),
        log: [], startedAt: Date.now(), endedAt: null, canceled: false,
        seen: new Set(), collected: [], pages: 0, stoppedAt: null, stopReason: '',
        lastPageIds: [],
        stats: { total: 0, pager: '', rows: 0, unique: 0, excluded: 0, added: 0,
          input: 0, invalid: 0, duplicates: 0, target: count, dir: '', foreground: false },
      };
      const job = current;
      run(job);
      return json(res, 200, snapshot()), true;
    }

    if (p === '/api/luopan-collect/cancel' && req.method === 'POST') {
      if (current && current.state === 'running') {
        current.canceled = true;
        logTo(current)(current.stage === 'download' ? '收到停止指令，当前下载批次结束后停止' : '收到停止指令，当前页处理完就停');
      }
      return json(res, 200, snapshot()), true;
    }

    return json(res, 404, { error: 'not found' }), true;
  };
}
