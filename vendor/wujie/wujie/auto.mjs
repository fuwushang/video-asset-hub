/* 指定商品 · 自动全流程
   2026-11-13 采集风控优化版：
   - 主路径 = 粘贴链接（小黑助手复制来的），全程 0 次百应请求、不碰 CDP
   - 兜底路径 = CDP 自动采集，受「当日访问预算 + 冷却 + 风控锁死」约束
   - 下载、全片校验、画幅规整（横版16:9/竖版9:16）、千川规格校验、目录绑定逻辑一行未动
   依赖：本机 Chrome 远程调试 + 部署包的独立 CDP 代理 */

import fs from 'node:fs';
import path from 'node:path';

const PROXY = process.env.WUJIE_CDP_PROXY;
const LIST_URL = 'https://buyin.jinritemai.com/dashboard/merch-picking-library';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ================= 风控预算（纯逻辑，可单测） =================
   经验来源：11-12「14 页 + 反复刷新 → 全账号共 0 个视频 + 安全组件弹窗」、
   11-11「罗盘每日 200 条 / 10 品上限，异常即停不重试」、10-28「串行、异常即停」。
   reads 记的是「会让百应产生接口请求的动作」：搜索 / 打开决策页 / 点 tab / 翻页。
   只读 DOM 不算，粘贴链接通道也不算。 */
export const RISK_LIMITS = Object.freeze({
  maxReadsPerDay: 24,        // 每天约够 1 个品跑满，第 2 个品建议次日或走粘贴通道
  maxPagesPerTask: 10,       // 单次任务最多翻 10 页
  minReadIntervalMs: 3000,   // 两次会触发请求的动作之间至少 3 秒
  minTaskIntervalMs: 60000,  // 两次自动采集任务之间至少 60 秒，防反复点「开始」
  maxCount: 100,             // 自动采集单次最多 100 条（原 300）
});

export function todayKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function emptyBudget(date = todayKey()) {
  return { date, reads: 0, opens: 0, searches: 0, lastReadAt: 0, lastTaskAt: 0, blockedUntil: 0, blockedReason: '' };
}

export function loadBudget(dir, now = Date.now()) {
  const fresh = emptyBudget(todayKey(now));
  if (!dir) return fresh;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'collect-budget.json'), 'utf8'));
    // 跨天自动重置：预算、冷却、锁死全部归零（锁死只锁当天）
    if (raw && raw.date === fresh.date) return Object.assign(fresh, raw);
  } catch {}
  return fresh;
}

export function saveBudget(dir, b) {
  if (!dir) return;
  try { fs.writeFileSync(path.join(dir, 'collect-budget.json'), JSON.stringify(b, null, 2)); } catch {}
}

export function isBlocked(b, now = Date.now()) {
  return !!(b && b.blockedUntil && b.blockedUntil > now);
}

export function blockBudget(b, reason, now = Date.now()) {
  const d = new Date(now);
  const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
  b.blockedUntil = nextMidnight.getTime();
  b.blockedReason = String(reason || '百应风控信号').slice(0, 120);
  return b;
}

export function checkStart(b, now = Date.now()) {
  if (isBlocked(b, now)) {
    return {
      ok: false, code: 'BLOCKED',
      reason: `百应已触发风控信号（${b.blockedReason || '共 0 个视频'}），今日自动采集已锁定，${new Date(b.blockedUntil).toLocaleString('zh-CN')} 自动解除。请改用「粘贴链接」通道（0 请求），不要反复重试自动采集。`,
    };
  }
  if ((b.reads || 0) >= RISK_LIMITS.maxReadsPerDay) {
    return { ok: false, code: 'QUOTA', reason: `今日百应访问预算已用尽（${b.reads}/${RISK_LIMITS.maxReadsPerDay}），请明日再采或改用「粘贴链接」通道（0 请求）。` };
  }
  const wait = RISK_LIMITS.minTaskIntervalMs - (now - (b.lastTaskAt || 0));
  if (wait > 0) {
    return { ok: false, code: 'COOLDOWN', reason: `距上次自动采集不足 ${RISK_LIMITS.minTaskIntervalMs / 1000} 秒，还需等 ${Math.ceil(wait / 1000)} 秒；这段时间请先用「粘贴链接」通道。` };
  }
  return { ok: true };
}

/* 只认标准作品链接或纯 19 位 ID；图文 /note/ 链接一律判非法（避免交去下载必然失败） */
export function parsePastedLinks(text) {
  const ids = [];
  const seen = new Set();
  let invalid = 0;
  let duplicates = 0;
  for (const line of String(text || '').split(/[\s,，;；]+/)) {
    if (!line) continue;
    const m = line.match(/^(?:https:\/\/www\.douyin\.com\/video\/)?([1-9]\d{14,21})$/);
    if (!m) { invalid++; continue; }
    if (seen.has(m[1])) { duplicates++; continue; }
    seen.add(m[1]);
    ids.push(m[1]);
  }
  return { ids, invalid, duplicates };
}

let BUDGET_DIR = null;

function riskError(msg) {
  const e = new Error(msg);
  e.code = 'RISK_BLOCKED';
  return e;
}

/* 在每次「会让百应产生请求」的动作之前调用：查锁死/预算 → 冷却 → 记账 */
async function guardRead(kind, log) {
  const now = Date.now();
  const b = loadBudget(BUDGET_DIR, now);
  if (isBlocked(b, now)) throw riskError('今日自动采集已锁定：' + (b.blockedReason || '百应风控信号'));
  if ((b.reads || 0) >= RISK_LIMITS.maxReadsPerDay) {
    throw new Error(`今日百应访问预算已用尽（${b.reads}/${RISK_LIMITS.maxReadsPerDay}），提前停止，保留已采到的链接。请明日再采或改用粘贴通道。`);
  }
  const wait = RISK_LIMITS.minReadIntervalMs - (now - (b.lastReadAt || 0));
  if (wait > 0) {
    log(`按节奏等待 ${Math.ceil(wait / 1000)} 秒`);
    await sleep(wait);
  }
  b.reads = (b.reads || 0) + 1;
  if (kind === 'open') b.opens = (b.opens || 0) + 1;
  if (kind === 'search') b.searches = (b.searches || 0) + 1;
  b.lastReadAt = Date.now();
  saveBudget(BUDGET_DIR, b);
  log(`百应访问 ${b.reads}/${RISK_LIMITS.maxReadsPerDay}（${kind}）`);
  return b;
}

/* 命中风控文案 → 立即锁定当天，禁止后续反复重试 */
function blockOnSignals(signals, log) {
  if (!signals || !signals.length) return;
  const b = loadBudget(BUDGET_DIR);
  blockBudget(b, signals.join('；'));
  saveBudget(BUDGET_DIR, b);
  const msg = `检测到百应风控信号（${signals.join('；')}）：已停止并锁定今日自动采集，${new Date(b.blockedUntil).toLocaleString('zh-CN')} 自动解除。请改用「粘贴链接」通道（0 请求），不要刷新或重试。`;
  log(msg);
  throw riskError(msg);
}

/* ================= 采集端：CDP（只在兜底路径使用） ================= */
async function cdpGet(p, ms = 12000) {
  const r = await fetch(PROXY + p, { signal: AbortSignal.timeout(ms) });
  if (!r.ok) {
    let detail = '';
    try {
      const t = await r.text();
      try { detail = JSON.parse(t).error || ''; } catch { detail = t.slice(0, 160); }
    } catch {}
    if (/没连上|not connected/i.test(detail)) throw new Error(CHROME_HINT);
    throw new Error(`CDP ${p} -> ${r.status}${detail ? '：' + detail : ''}`);
  }
  return r.json();
}
async function cdpPost(p, data, ms = 30000) {
  const r = await fetch(PROXY + p, { method: 'POST', body: data, signal: AbortSignal.timeout(ms) });
  return r.json();
}
async function evalJs(target, js, ms = 30000) {
  const r = await fetch(`${PROXY}/eval?target=${target}`, { method: 'POST', body: js, signal: AbortSignal.timeout(ms) });
  const d = await r.json();
  if (d && d.error) throw new Error(d.error);
  return d ? d.value : null;
}

const CHROME_HINT = '无法连接目标机的独立 Chrome。请按 README 启动 CDP 代理，或用粘贴链接。';

async function ensureProxy() {
  if (!PROXY) throw new Error(CHROME_HINT);
  try {
    const response = await fetch(PROXY + '/targets', { signal: AbortSignal.timeout(4000) });
    if (response.ok) return;
  } catch {}
  throw new Error(CHROME_HINT);
}

const READ_ROW = `(()=>{const tr=document.querySelector('tr.aurora-table-row');if(!tr)return null;
 const k=Object.keys(tr).find(x=>x.startsWith('__reactFiber'));if(!k)return null;let f=tr[k],rec=null;
 for(let i=0;i<15&&f;i++){const mp=f.memoizedProps;if(mp&&typeof mp==='object'&&(mp.record||mp.data)){rec=mp.record||mp.data;break}f=f.return}
 if(!rec)return null;const bm=rec.base_model||{};const pi=bm.product_info||{};const si=bm.shop_info||{};
 return {productId:String(rec.product_id||''),promotionId:String(rec.promotion_id||''),shopId:String(si.shop_id||''),name:pi.name||''};})()`;

const READ_ROWS = `(()=>{const out=[];
 document.querySelectorAll('tr.aurora-table-row').forEach(tr=>{
  const k=Object.keys(tr).find(x=>x.startsWith('__reactFiber'));if(!k)return;let f=tr[k],rec=null;
  for(let i=0;i<15&&f;i++){const mp=f.memoizedProps;if(mp&&typeof mp==='object'&&(mp.record||mp.data)){rec=mp.record||mp.data;break}f=f.return}
  if(!rec)return;const bm=rec.base_model||{};const pi=bm.product_info||{};const si=bm.shop_info||{};
  const id=String(rec.product_id||'');if(!id)return;
  out.push({productId:id,promotionId:String(rec.promotion_id||''),shopId:String(si.shop_id||''),name:pi.name||''});});
 return out;})()`;

/* 商品决策页顶部的商品标题（用于「用你已打开的页面」匹配） */
const PROD_TITLE = `(() => {
  const title = document.querySelector('[class*="__leftPart__"] > [class*="__title__"]');
  return (title?.textContent || '').trim();
})()`;

/* 读表格 + 分页标称 + 风控文案，一次 /eval 拿齐（/eval 是本地 CDP，不产生百应请求） */
const EXTRACT_IDS = `(()=>{const out=[],seen=new Set();
 const rec=tr=>{const k=Object.keys(tr).find(x=>x.startsWith('__reactFiber'));if(!k)return null;let f=tr[k];
  for(let i=0;i<15&&f;i++){const mp=f.memoizedProps;if(mp&&typeof mp==='object'&&(mp.record||mp.data)){const r=mp.record||mp.data;if(r&&r.content_id)return r}f=f.return}return null};
 document.querySelectorAll('tr.aurora-table-row').forEach(tr=>{const r=rec(tr);if(!r)return;const id=String(r.content_id);
  if(!/^\\d{15,22}$/.test(id)||seen.has(id))return;seen.add(id);out.push(id)});
 const pg=document.querySelector('[class*=pagination]');
 const active=pg?.querySelector('li.aurora-pagination-item-active,li[aria-current="page"]');
 const next=pg?.querySelector('li[title="下一页"]');
 const atEnd=!!next&&(next.getAttribute('aria-disabled')==='true'||!!next.querySelector('button:disabled'));
 const pgText=pg?pg.innerText.replace(/\\s+/g,' '):'';
 const body=String((document.body&&document.body.innerText)||'').slice(0,30000);
 const sig=[];
 const m=pgText.match(/共\\s*(\\d+)\\s*个视频/);
 if(m&&Number(m[1])===0)sig.push('共 0 个视频');
 if(/网络错误，请重试|网络异常|请求失败/.test(body))sig.push('网络错误');
 if(/当前环境存在风险|安装抖音安全组件|安全提示/.test(body))sig.push('安全组件弹窗');
 if(/验证码|二次验证/.test(body))sig.push('验证码');
 return {ids:out,total:pgText,page:Number(active?.getAttribute("title")||active?.textContent)||0,atEnd,signals:sig};})()`;

const clickPage = (title) => `(() => {
  const li = document.querySelector('[class*=pagination] li[title="${title}"]');
  if (!li || li.getAttribute('aria-disabled') === 'true' || li.querySelector('button:disabled')) return false;
  (li.querySelector('button') || li).click();
  return true;
})()`;

/* tab 已激活就不点：先只读探测（不产生请求），需要点击时才过预算闸门再点，
   保证「检查在动作之前」，且已激活的 tab 不占用预算 */
const tabControl = (text) => `
  const label = [...document.querySelectorAll('button span,[class*="__tabNameText__"],[class*="__switchItem__"]')]
    .find(e => e.textContent.replace(/\\s+/g,'') === ${JSON.stringify(text)});
  const el = label?.closest('button,[role=tab],[class*="__tabItem__"],[class*="__switchItem__"]') || label?.parentElement;
`;
function tabState(text) {
  return `(()=>{${tabControl(text)}
   if(!el)return 0;
   for(let node=el, i=0; node&&i<3; node=node.parentElement,i++){
     const active=node.getAttribute('aria-selected')==='true'||node.getAttribute('aria-pressed')==='true'||
       /(?:__|[-\\s])(?:active(?:Item)?|selected|checked)(?:__|[-\\s]|$)/i.test(String(node.className||''));
     if(active)return 2;
   }
   return 1;})()`;
}
function clickTab(text) {
  return `(()=>{${tabControl(text)} if(!el)return 0; el.click();return 1;})()`;
}

/* 在选品广场按关键词搜出第一条商品，返回 product_id / promotion_id / shop_id / name */
async function searchProduct(keyword, log) {
  const tabs = await cdpGet('/targets');
  let tab = tabs.find((t) => t.url.includes('merch-picking-library') && !t.url.includes('merch-promoting'));
  let target;
  if (tab) {
    target = tab.targetId;
  } else {
    const n = await cdpPost('/new', LIST_URL);
    target = n.targetId;
    await sleep(6000);
  }
  log(`在选品广场搜索：${keyword}`);
  await evalJs(target, `(()=>{const i=document.querySelector('.searchInput input')||document.querySelector('input');
    if(!i)return 0;const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    set.call(i,${JSON.stringify(keyword)});i.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
  await sleep(600);
  const clicked = await evalJs(target, `(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.innerText.replace(/\\s/g,'')==='搜索');if(!b)return 0;b.click();return 1})()`);
  if (!clicked) throw new Error('选品广场没找到「搜索」按钮，页面结构可能变了');
  const filterText = () => evalJs(target, `(()=>{const m=document.body.innerText.match(/搜索[:：]\\s*([^\\n]{1,60})/);return m?m[1].trim():''})()`);
  await sleep(1500);
  let applied = String((await filterText()) || '');
  const probe = keyword.slice(0, 6);
  if (!applied.includes(probe)) {
    log(`搜索没生效（当前筛选：${applied || '空'}），重试一次`);
    await evalJs(target, `(()=>{const i=document.querySelector('.searchInput input')||document.querySelector('input');
      if(!i)return 0;const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
      set.call(i,${JSON.stringify(keyword)});i.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
    await sleep(500);
    await evalJs(target, `(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.innerText.replace(/\\s/g,'')==='搜索');if(!b)return 0;b.click();return 1})()`);
    await sleep(2500);
    applied = String((await filterText()) || '');
    if (!applied.includes(probe)) {
      throw new Error(`选品广场搜索没生效（筛选栏还是「${applied || '空'}」，可能停在上一次的结果）。已停止，未入队。请直接给商品ID或百应商品链接，或先手动在选品广场搜一次。`);
    }
  }
  let rows = 0;
  for (let i = 0; i < 16; i++) {
    await sleep(1500);
    rows = await evalJs(target, `document.querySelectorAll('tr.aurora-table-row').length`) || 0;
    if (rows > 0) break;
  }
  if (!rows) throw new Error(`选品广场搜「${keyword}」没有结果`);
  const list = (await evalJs(target, READ_ROWS)) || [];
  if (!list.length) throw new Error('读不到商品记录（product_id 为空）');
  /* 不再无脑取第一条：按名称相似度挑最像的，且必须有交集，否则直接停。
     2026-11-14 事故：搜「可机洗羊绒衫…」第一条是「牛霸道…棉鞋」，旧逻辑照着第一条入队。 */
  let best = null, bestScore = -1;
  for (const r of list) {
    const sc = nameScore(keyword, r.name);
    if (sc > bestScore) { bestScore = sc; best = r; }
  }
  const show = list.slice(0, 3).map((r) => `「${r.name || '(无标题)'}」`).join('、');
  if (!best || bestScore <= 0) {
    throw new Error(`搜「${keyword}」的结果和你要的商品对不上（前几条：${show}）。已停止，未入队。请改用商品ID或百应商品链接。`);
  }
  log(`搜索命中 ${list.length} 条，取最匹配的：${best.name || '(无标题)'} · ID ${best.productId}`);
  return best;
}

/* 没给 ID 时：先看用户是不是已经把商品页开在 Chrome 里，命中就直接用（0 次百应请求） */
export async function findOpenDecisionByName(query, log) {
  const tabs = (await cdpGet('/targets')) || [];
  const list = tabs.filter((t) => t.url && t.url.includes('merch-promoting') && t.url.includes('product_id='));
  for (const t of list) {
    let name = '';
    try { name = String((await evalJs(t.targetId, PROD_TITLE)) || '').trim(); } catch {}
    if (!name || nameScore(query, name) <= 0) continue;
    let u;
    try { u = new URL(t.url); } catch { continue; }
    log(`用你已打开的商品页：${name}（0 次百应请求）`);
    return {
      targetId: t.targetId,
      rec: {
        productId: u.searchParams.get('product_id') || '',
        promotionId: u.searchParams.get('commodity_id') || u.searchParams.get('id') || '',
        shopId: u.searchParams.get('shop_id') || '',
        name,
      },
    };
  }
  return null;
}

/* 输入是商品 ID 且该决策页已打开时，直接复用，跳过选品广场搜索（0 次额外请求） */
async function findDecisionById(productId) {
  const tabs = await cdpGet('/targets');
  const t = tabs.find((x) => x.url && x.url.includes('merch-promoting') && new URL(x.url).searchParams.get('product_id') === productId);
  if (!t) return null;
  let u;
  try { u = new URL(t.url); } catch { return null; }
  return {
    targetId: t.targetId,
    rec: {
      productId,
      promotionId: u.searchParams.get('commodity_id') || u.searchParams.get('id') || '',
      shopId: u.searchParams.get('shop_id') || '',
      name: String((await evalJs(t.targetId, PROD_TITLE)) || '').trim(),
    },
  };
}

/* 打开（或复用）该商品的决策页 */
async function openDecision(rec, log) {
  const tabs = await cdpGet('/targets');
  const exist = tabs.find((t) => t.url.includes('merch-promoting') && t.url.includes('product_id=' + rec.productId));
  if (exist) {
    log('复用已打开的商品决策页');
    return exist.targetId;
  }
  const url = 'https://buyin.jinritemai.com/dashboard/merch-picking-library/merch-promoting'
    + `?commodity_id=${rec.promotionId}&commodity_location=1&id=${rec.promotionId}`
    + `&product_id=${rec.productId}&shop_id=${rec.shopId}&is_outside_log=1&only_query_params=1`;
  const n = await cdpPost('/new', url);
  log('已打开商品决策页');
  await sleep(6500);
  return n.targetId;
}

/* ---------- 小黑助手（扩展旁听通道） ----------
   数据源：扩展把页面自身返回的 content_id 落到 chrome.storage.local['xh_pages_v1'].pages[]
   我们只负责：清空上一商品残留 → 翻页（页面自己发请求）→ 读扩展累计 → 与页面读取交叉对账。 */
const XH_KEY = 'xh_pages_v1';
function xiaoheiId() {
  return process.env.WUJIE_XIAOHEI_ID;
}

async function openXiaohei(log) {
  try {
    const id = xiaoheiId();
    if (!id) return null;
    const tabs = await cdpGet('/targets');
    const exist = tabs.find((t) => t.url.startsWith(`chrome-extension://${id}/`));
    if (exist) return { target: exist.targetId, id };
    const n = await cdpPost('/new', `chrome-extension://${id}/popup.html`);
    await sleep(1500);
    const title = await evalJs(n.targetId, 'document.title');
    if (String(title).indexOf('小黑') === -1) {
      log('小黑助手扩展页打不开（可能没装或 ID 变了），本次只用页面读取');
      await cdpGet('/close?target=' + n.targetId).catch(() => {});
      return null;
    }
    log('已接上小黑助手（旁听通道）');
    return { target: n.targetId, id };
  } catch (e) {
    log('小黑助手不可用，本次只用页面读取：' + e.message);
    return null;
  }
}

async function xhClear(target, log) {
  try {
    await evalJs(target, `new Promise(r=>chrome.storage.local.set({${JSON.stringify(XH_KEY)}:{pages:[]}},()=>r(1)))`);
    log('已清空小黑助手上一商品的累计记录');
  } catch (e) { log('清空小黑助手记录失败（不影响本次）：' + e.message); }
}

async function xhRead(target) {
  const v = await evalJs(target, `new Promise(r=>chrome.storage.local.get(${JSON.stringify(XH_KEY)},o=>{const v=o&&o[${JSON.stringify(XH_KEY)}];r(v||{pages:[]})}))`);
  const pages = (v && Array.isArray(v.pages)) ? v.pages : [];
  const seen = new Set(); const out = [];
  for (const p of pages) for (const id of (p.ids || [])) {
    const s = String(id);
    if (!/^[1-9]\d{14,21}$/.test(s) || seen.has(s)) continue;
    seen.add(s); out.push(s);
  }
  return { ids: out, pages: pages.length };
}

// 页码先变化、行仍是旧数据时继续等待。连续两次读到相同的新行再采。
export async function waitForVideoPage(read, want, previousIds, { timeout = 9000, interval = 250 } = {}) {
  const previous = [...previousIds].sort().join(',');
  const deadline = Date.now() + timeout;
  let last = '';
  do {
    const data = await read();
    const key = data?.ids?.slice().sort().join(',') || '';
    if (data?.page === want && key && key !== previous) {
      if (key === last) return data;
      last = key;
    } else {
      last = '';
    }
    await sleep(interval);
  } while (Date.now() < deadline);
  return null;
}

/* 读「带货内容 → 视频」列表，翻页凑够 count 条；全程受预算/冷却/风控信号约束 */
async function collectIds(target, count, exclude, log) {
  for (const t of ['带货内容', '视频', '近30天']) {
    const st = await evalJs(target, tabState(t));
    if (st === 1) {
      await guardRead('tab', log);
      await evalJs(target, clickTab(t));
      await sleep(t === '视频' ? 1200 : 2500);
    } else if (st === 2) {
      log(`「${t}」已激活，跳过点击（少一次接口请求）`);
    } else {
      throw new Error(`没找到「${t}」入口，无法确认采集范围`);
    }
  }

  let first = await evalJs(target, EXTRACT_IDS);
  if (first && first.signals && first.signals.length) blockOnSignals(first.signals, log);
  let total = 0;
  const m = first && first.total ? String(first.total).match(/共\s*(\d+)\s*个视频/) : null;
  if (m) total = Number(m[1]);

  /* 没有标称条数时，先排除「页面还没渲染完」：只读重读一次（纯 DOM，不发请求）。
     11-13 复核发现：原实现到这里直接锁死一整天，会把渲染慢误判成风控。 */
  if (!total) {
    log('没读到「共 N 个视频」，等 3 秒后只读重读一次（不发请求）');
    await sleep(3000);
    first = await evalJs(target, EXTRACT_IDS);
    if (first && first.signals && first.signals.length) blockOnSignals(first.signals, log);
    const m2 = first && first.total ? String(first.total).match(/共\s*(\d+)\s*个视频/) : null;
    if (m2) total = Number(m2[1]);
  }
  if (!total) {
    blockOnSignals(['带货内容返回 0 条（限流或页面未加载完）'], log);
    throw new Error('带货内容返回 0 条');
  }
  log(`带货内容标称 ${total} 条，开始逐页读取（最多 ${RISK_LIMITS.maxPagesPerTask} 页）`);

  const xh = await openXiaohei(log);
  if (xh) await xhClear(xh.target, log);
  const read = async () => {
    const data = await evalJs(target, EXTRACT_IDS);
    if (data?.signals?.length) blockOnSignals(data.signals, log);
    return data;
  };
  let data = await read();
  if (!data?.page) throw new Error('无法确认百应当前页码，请打开该商品的带货视频列表后再试');
  if (data.page !== 1) {
    await guardRead('page', log);
    if (!(await evalJs(target, clickPage('1')))) throw new Error('找不到第 1 页，请先在百应切到第 1 页');
    data = await waitForVideoPage(read, 1, data.ids);
  } else {
    data = await waitForVideoPage(read, 1, []);
  }
  if (!data) throw new Error('百应第 1 页未加载完成，未入队');

  const all = new Set();
  let available = 0;
  let incomplete = '';
  for (let page = 1; page <= RISK_LIMITS.maxPagesPerTask; page++) {
    let added = 0;
    for (const id of data.ids) {
      if (all.has(id)) continue;
      all.add(id);
      if (!exclude.has(id)) added++;
    }
    available += added;
    log(`第 ${data.page} 页确认 ${data.ids.length} 条，新增 ${added}，已核对 ${all.size}/${total}`);
    if (available >= count || all.size >= total || data.atEnd) break;

    if (page === RISK_LIMITS.maxPagesPerTask ||
        (loadBudget(BUDGET_DIR).reads || 0) >= RISK_LIMITS.maxReadsPerDay) {
      incomplete = '达到本次翻页或当日访问上限';
      break;
    }
    await guardRead('page', log);
    if (!(await evalJs(target, clickPage('下一页')))) {
      incomplete = '找不到可用的下一页';
      break;
    }
    const next = await waitForVideoPage(read, data.page + 1, data.ids);
    if (!next) {
      incomplete = `第 ${data.page + 1} 页未加载完成`;
      break;
    }
    data = next;
  }

  if (xh) {
    try {
      const store = await xhRead(xh.target);
      const confirmed = store.ids.filter((id) => all.has(id)).length;
      log(`小黑助手累计 ${store.pages} 页 / ${store.ids.length} 条，其中 ${confirmed} 条与已确认页面一致`);
    } catch (e) {
      log('读取小黑助手结果失败：' + e.message);
    }
  }

  if (available < count && all.size < total) {
    incomplete ||= '已到末页，页面标称与实际作品 ID 数量不一致';
    incomplete = `${incomplete}，只核对到 ${all.size}/${total} 条`;
    log(incomplete);
  }
  const ids = [...all].filter((id) => !exclude.has(id)).slice(0, count);
  log(`核对后新增 ${ids.length} 条，页面中已有 ${all.size - available} 条在历史记录内`);
  return { ids, total, verified: all.size, incomplete };

}

/* ================= 任务编排 ================= */
function safeName(s) {
  return String(s || '').replace(/[\\/:*?"<>|\n\r\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
}
function shortName(productName) {
  const s = String(productName || '')
    .replace(/【[^】]*】/g, '')
    .replace(/[「」【】\[\]（）()!！,，.。:：~～\-—_]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.slice(0, 12) || '新商品';
}

/* 名称相似度：按 3 字（短名用 2 字）切片求交集。
   用来防止「搜到别的商品却按用户填的名字入队」——2026-11-14 毛衣/鞋子事故的根因。 */
function normName(s) { return String(s || '').replace(/[^\u4e00-\u9fa5a-z0-9]/gi, '').toLowerCase(); }
function gramsOf(s, n) {
  const t = normName(s); const set = new Set();
  for (let i = 0; i + n <= t.length; i++) set.add(t.slice(i, i + n));
  return set;
}
export function nameScore(a, b) {
  const A = normName(a), B = normName(b);
  if (!A || !B) return 0;
  if (A === B) return 99;
  const n = Math.min(A.length, B.length) >= 3 ? 3 : 2;
  const ga = gramsOf(a, n), gb = gramsOf(b, n);
  let hit = 0;
  for (const x of ga) if (gb.has(x)) hit++;
  return hit;
}
function similarEnough(a, b) { return nameScore(a, b) > 0; }

/* 该商品自己的历史：队列里属于它的链接 + 它目录里已有的 mp4（含 _2 / re_ 命名）。
   只看这个商品，别人下过的不算——用户 2026-11-12 明确要求。 */
export function ownHistory(q, name) {
  const ids = new Set();
  for (const link of (q.groups && q.groups[name]) || []) {
    const m = String(link).match(/\/video\/(\d{15,22})/);
    if (m) ids.add(m[1]);
  }
  const dir = (q.dirs && q.dirs[name]) || (q.dirRoot ? path.join(q.dirRoot, name) : '');
  if (dir) {
    try {
      for (const f of fs.readdirSync(dir)) {
        const m = String(f).match(/^(?:re_)?(\d{15,22})(?:_2)?\.mp4$/);
        if (m) ids.add(m[1]);
      }
    } catch {}
  }
  return ids;
}

function readProductMap(dataDir) {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'auto-products.json'), 'utf8')) || {}; } catch { return {}; }
}
function saveProductMap(dataDir, map) {
  try { fs.writeFileSync(path.join(dataDir, 'auto-products.json'), JSON.stringify(map, null, 2)); } catch {}
}

export function createAutoRoutes(ctx) {
  const { json, body, PORT, readQueue, saveQueue, pendingLinks, pendingPayload, submitPendingBatch, jobs, syncOutDir } = ctx;
  BUDGET_DIR = ctx.dataDir || null;
  let seq = 0;
  let current = null;

  const snapshot = () => (current ? {
    id: current.id, state: current.state, stage: current.stage, message: current.message,
    query: current.query, count: current.count, group: current.group, source: current.source,
    stats: current.stats, log: current.log.slice(-60), startedAt: current.startedAt, endedAt: current.endedAt,
  } : null);

  const logTo = (job) => (msg) => {
    job.log.push({ t: Date.now(), msg });
    if (job.log.length > 400) job.log.splice(0, 200);
    job.message = msg;
  };

  /* 入队：两条来源共用，逻辑与原版一致（tab 绑定同名目录、服务端强制目录未动） */
  function importIds(job, ids, log) {
    const name = safeName(job.group) || '新商品';
    job.group = name;
    const incoming = ids.map((id) => `https://www.douyin.com/video/${id}`);
    const qq = readQueue();
    if (!qq.groups[name]) { qq.groups[name] = []; }
    const prev = qq.groups[name];
    const next = [...new Set([...prev, ...incoming])];
    const added = next.length - prev.length;
    qq.groups[name] = next;
    qq.active = name;
    if (ctx.ensureDirs) ctx.ensureDirs(qq);
    saveQueue(qq);
    if (syncOutDir) syncOutDir(qq.dirs[name]);
    job.stats.added = added;
    log(`已入队 ${added} 条到「${name}」，队列共 ${next.length} 条`);
    if (ctx.dataDir && job.stats.productId) {
      const m2 = readProductMap(ctx.dataDir);
      m2[job.stats.productId] = name;
      saveProductMap(ctx.dataDir, m2);
    }
  }

  async function run(job) {
    const log = logTo(job);
    try {
      job.state = 'running';
      job.stage = 'resolve';
      const raw = String(job.query || '').trim();
      const source = job.source === 'paste' ? 'paste' : 'cdp';
      job.stats.source = source;
      let ids = [];

      if (source === 'paste') {
        /* 主路径：0 次百应请求，不碰 CDP、不碰 Chrome、不检查访问预算 */
        const parsed = parsePastedLinks(job.linksText);
        job.stats.input = parsed.ids.length + parsed.duplicates + parsed.invalid;
        job.stats.invalid = parsed.invalid;
        job.stats.duplicates = parsed.duplicates;
        if (!parsed.ids.length) throw new Error('粘贴的链接里没有合法作品 ID（只认 https://www.douyin.com/video/<数字> 或纯数字 ID）');
        const name = safeName(job.group || shortName(raw)) || '新商品';
        job.group = name;
        const existing = ownHistory(readQueue(), name);
        ids = parsed.ids.filter((id) => !existing.has(id));
        job.stats.excluded = parsed.ids.length - ids.length;
        // 粘贴通道不按「自动采集数量」截断：用户粘多少条就是他要多少条，避免默认 100 静默丢链接
        if (ids.length > 1000) {
          log(`粘贴合法 ${ids.length} 条，超过 1000 条上限，只取前 1000 条`);
          ids = ids.slice(0, 1000);
        }
        job.stats.collected = ids.length;
        log(`粘贴通道：0 次百应请求；合法 ${parsed.ids.length} 条 / 重复 ${parsed.duplicates} 条 / 非法 ${parsed.invalid} 条 / 历史排除 ${job.stats.excluded} 条，取 ${ids.length} 条`);
      } else {
        /* 兜底路径：先过预算闸门，再连 CDP */
        const chk = checkStart(loadBudget(BUDGET_DIR));
        if (!chk.ok) throw new Error(chk.reason);
        let b = loadBudget(BUDGET_DIR);
        b.lastTaskAt = Date.now();
        saveBudget(BUDGET_DIR, b);
        await ensureProxy();

        /* 输入解析优先级：百应链接里的 product_id > 纯数字 ID > 已打开的商品页 > 选品广场搜索 */
        const urlMatch = raw.match(/https?:\/\/\S+/);
        let idFromUrl = '';
        if (urlMatch) {
          try {
            const u = new URL(urlMatch[0]);
            idFromUrl = u.searchParams.get('product_id') || u.searchParams.get('id') || '';
          } catch {}
        }
        const pureId = (raw.match(/^\s*(\d{15,22})\s*$/) || [])[1] || '';
        const idm = idFromUrl || pureId ? [null, idFromUrl || pureId] : null;
        const keyword = idm ? idm[1] : raw;
        if (!keyword) throw new Error('请输入商品名、商品ID 或百应链接');

        const map = ctx.dataDir ? readProductMap(ctx.dataDir) : {};
        let rec;
        let target;
        let resolved = false;
        if (idm) {
          const reused = await findDecisionById(idm[1]);
          if (reused) {
            rec = reused.rec;
            target = reused.targetId;
            resolved = true;
            log('复用已打开的商品决策页，跳过选品广场搜索（少一次请求）');
          }
        }
        if (!resolved && !idm) {
          const openHit = await findOpenDecisionByName(raw, log);
          if (openHit) { rec = openHit.rec; target = openHit.targetId; resolved = true; }
        }
        if (!resolved) {
          await guardRead('search', log);
          rec = await searchProduct(keyword, log);
          await guardRead('open', log);
          target = await openDecision(rec, log);
        }
        job.stats.productId = rec.productId;
        job.stats.productName = rec.name;
        const mapped = map[rec.productId];
        const typed = safeName(job.group || '');
        if (mapped) {
          if (typed && typed !== mapped) log(`你填的 tab 名是「${typed}」，该商品上次用的是「${mapped}」，本次沿用后者`);
          job.group = mapped;
        } else {
          if (!typed && !rec.name && idm) throw new Error('未读到商品标题，请填写商品 tab 名后重试');
          job.group = typed || safeName(shortName(rec.name || raw));
          if (typed && rec.name && !similarEnough(typed, rec.name)) {
            throw new Error(`商品对不上：你要的是「${typed}」，命中的却是「${rec.name}」（ID ${rec.productId}）。已停止，未入队。请改用商品ID或百应商品链接。`);
          }
        }
        /* 兜底：目标 tab 已属于别的商品 → 拒绝混入（毛衣/鞋子事故的二次防线） */
        const q0 = readQueue();
        if (!mapped && job.group && (q0.groups[job.group] || []).length) {
          const owners = Object.keys(map).filter((pid) => map[pid] === job.group);
          if (!owners.includes(rec.productId)) {
            throw new Error(`「${job.group}」这个 tab 已有 ${q0.groups[job.group].length} 条链接、属于别的商品；本次命中「${rec.name}」（ID ${rec.productId}），已停止，未入队。`);
          }
        }

        job.stage = 'collect';
        const existing = ownHistory(readQueue(), job.group);
        log(`该商品历史已排除 ${existing.size} 条（队列 + 目录已有文件），只取新增`);
        const collected = await collectIds(target, job.count, existing, log);
        job.stats.total = collected.total;
        job.stats.collected = collected.ids.length;
        job.stats.verified = collected.verified;
        job.stats.incomplete = collected.incomplete;
        ids = collected.ids;
      }

      job.stage = 'import';
      if (ids.length) importIds(job, ids, log);
      else log('本次没有新增链接');

      job.stage = 'download';
      let batches = 0;
      for (;;) {
        if (job.canceled) break;
        const left = pendingLinks(job.group).length;
        if (!left) break;
        const running = [...jobs.values()].find((j) => !j.finishedAt);
        if (running) { await sleep(4000); continue; }
        const j = await submitPendingBatch(job.group);
        if (!j) break;
        batches++;
        log(`第 ${batches} 批已提交（${j.items.length} 条），剩余待下载 ${left - j.items.length}`);
        for (;;) {
          await sleep(4000);
          if (j.finishedAt) break;
          if (job.canceled) break;
        }
        const s = j.snapshot().summary;
        job.stats.done += s.done; job.stats.failed += s.failed; job.stats.exists += s.exists;
        log(`第 ${batches} 批结束：完成 ${s.done} / 失败 ${s.failed} / 已存在 ${s.exists}，用时 ${s.seconds}s`);
      }

      job.state = job.canceled ? 'canceled' : 'done';
      job.stage = 'done';
      job.message = job.canceled
        ? '已停止'
        : `${job.stats.incomplete ? '采集不完整' : job.stats.failed ? '下载有失败' : '完成'}（${source === 'paste' ? '粘贴链接 · 0 请求' : '自动采集'}）：采集 ${job.stats.collected} 条，入队 ${job.stats.added} 条，下载完成 ${job.stats.done}，失败 ${job.stats.failed}${job.stats.incomplete ? ' · ' + job.stats.incomplete : ''}`;
      job.endedAt = Date.now();
    } catch (e) {
      job.state = 'failed';
      job.stage = 'error';
      job.message = e.message || String(e);
      job.endedAt = Date.now();
      try { log('失败：' + job.message); } catch {}
    }
  }

  return async function handle(req, res, p) {
    if (!p.startsWith('/api/auto/')) return false;

    if (p === '/api/auto/status' && req.method === 'GET') {
      json(res, 200, { job: snapshot() });
      return true;
    }

    /* 只读：当天访问预算、是否锁死。不提供手动解除，避免绕过风控 */
    if (p === '/api/auto/budget' && req.method === 'GET') {
      const b = loadBudget(BUDGET_DIR);
      json(res, 200, {
        ok: true,
        data: {
          date: b.date, reads: b.reads || 0, opens: b.opens || 0, searches: b.searches || 0,
          blocked: isBlocked(b), blockedUntil: b.blockedUntil || 0, blockedReason: b.blockedReason || '',
          remaining: Math.max(0, RISK_LIMITS.maxReadsPerDay - (b.reads || 0)), limits: RISK_LIMITS,
        },
      });
      return true;
    }

    if (p === '/api/auto/start' && req.method === 'POST') {
      if (req.headers.origin && !['http://127.0.0.1:', 'http://localhost:'].some((b) => req.headers.origin === b + PORT)) {
        json(res, 403, { error: '来源不允许' }); return true;
      }
      if (current && current.state === 'running') { json(res, 409, { error: '已有一个自动任务在跑，等它结束或先停止' }); return true; }
      const b = await body(req);
      const source = b.source === 'paste' ? 'paste' : 'cdp';
      const query = String(b.query || '').trim();
      const linksText = String(b.links || '');
      const count = Math.max(1, Math.min(source === 'paste' ? 300 : RISK_LIMITS.maxCount, Number(b.count) || 100));
      const group = String(b.name || '').trim();
      if (source === 'paste' && !linksText.trim()) { json(res, 400, { error: '请粘贴视频链接，或切回「自动采集」' }); return true; }
      if (source === 'paste' && !group) { json(res, 400, { error: '粘贴链接时请填 tab 名（用于绑定同名保存目录，避免串商品）' }); return true; }
      if (source === 'cdp' && !query) { json(res, 400, { error: '请输入商品名、商品ID 或百应链接' }); return true; }
      if (source === 'cdp') {
        const chk = checkStart(loadBudget(BUDGET_DIR));
        if (!chk.ok) { json(res, 423, { error: chk.reason, code: chk.code }); return true; }
      }
      current = {
        id: 'auto-' + Date.now().toString(36) + (++seq), state: 'running', stage: 'resolve', message: '开始…',
        query, count, group, source, linksText, log: [], startedAt: Date.now(), endedAt: null, canceled: false,
        stats: {
          total: 0, collected: 0, added: 0, done: 0, failed: 0, exists: 0, productId: '', productName: '',
          source, input: 0, invalid: 0, duplicates: 0, excluded: 0,
        },
      };
      const job = current;
      run(job);
      json(res, 200, snapshot());
      return true;
    }

    if (p === '/api/auto/cancel' && req.method === 'POST') {
      if (current && current.state === 'running') {
        current.canceled = true;
        logTo(current)('收到停止指令，当前批次跑完就停');
      }
      json(res, 200, snapshot());
      return true;
    }

    json(res, 404, { error: 'not found' });
    return true;
  };
}
