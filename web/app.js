'use strict';
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = s => s == null ? '—' : `${Math.floor(s / 60).toString().padStart(2, '0')}:${(s % 60).toFixed(1).padStart(4, '0')}`;
const LIC = { external_ok: '可对外用', internal_only: '仅内部参考', forbidden: '禁止使用', unknown: '未登记' };
const POS = { opening: '开场', development: '铺垫', body: '主体', climax: '高潮', ending: '收尾' };
const POS_ORDER = ['opening', 'development', 'body', 'climax', 'ending'];
const STATUS = { draft: '草稿', tagged: '已打标', published: '已入库' };
// 旧看板（renderDashboard）读的是 SQLite clip 表，属于已停用的手动打标流程，
// 在当前「下载 → 自动切片 → 素材库」主流程下几个数恒为 0，故默认展示真实统计版。
// 改成 true 即可一键切回旧看板；两份渲染代码都保留，未删任何逻辑。
const SHOW_LEGACY_DASHBOARD = false;
const licPill = k => `<span class="pill ${k === 'external_ok' ? 'ok' : k === 'unknown' ? 'muted' : k === 'forbidden' ? 'danger' : 'warn'}">${LIC[k] || k}</span>`;

const state = { user: null, page: 'dashboard', tags: [], selected: [], promoted: new Map(), modalCtx: {}, dragIndex: null, segBatch: new Set() };

/* 会话是否真的失效：用裸 fetch 二次确认。
   外网隧道偶发抖动会让某个后台请求拿到 401，但会话其实还有效。
   只有 /auth/me 也明确返回 401 才弹登录页，避免把已登录用户踢回去。
   网络错误（超时/断连）不算会话失效。 */
async function sessionExpired() {
  try {
    const res = await fetch('/api/auth/me', { cache: 'no-store' });
    return res.status === 401;
  } catch { return false; }
}

async function api(url, opts = {}) {
  const res = await fetch('/api' + url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  // 登录/注册接口本身的 401 = 账号或密码不对，要显示后端真实原因，
  // 不能被当成"会话过期"覆盖成"请先登录"，也不该重新弹登录页。
  const isAuthSubmit = /^\/auth\/(login|register)(\?|$)/.test(url);
  if (res.status === 401 && !isAuthSubmit) {
    if (await sessionExpired()) showLogin();
    throw new Error('登录已过期，请重新登录');
  }
  if (!res.ok) throw new Error(data.error || `请求失败 ${res.status}`);
  return data;
}
let toastTimer;
function toast(msg, error = false) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (error ? ' error' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 3200);
}
function showError(e) { toast(e.message || String(e), true); }

/* ---------- 侧边栏后端服务状态灯：每 2 分钟探活 ----------
   用裸 fetch 而不是 api()，避免会话过期时 401 被当成「服务异常」或弹出登录页。 */
const HEALTH_INTERVAL_MS = 2 * 60 * 1000;
let healthTimer = null;
async function checkServiceHealth() {
  const el = $('#service-status');
  if (!el) return;
  const text = el.querySelector('.status-text');
  const now = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  try {
    const res = await fetch('/api/health', { cache: 'no-store', headers: { Accept: 'application/json' } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok !== true) throw new Error('health check failed');
    el.className = 'service-status ok';
    if (text) text.textContent = '服务正常';
    el.title = `后端服务正常 · 每 2 分钟检查 · 最近检查 ${now}`;
  } catch {
    el.className = 'service-status bad';
    if (text) text.textContent = '后端服务异常';
    el.title = `无法连接后端服务 · 每 2 分钟自动重试 · 最近检查 ${now}`;
  }
}
function startHealthCheck() {
  checkServiceHealth();
  clearInterval(healthTimer);
  healthTimer = setInterval(checkServiceHealth, HEALTH_INTERVAL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkServiceHealth(); });
}

function openModal(html) { $('#modal-body').innerHTML = html; $('#modal').classList.remove('hidden'); }
function closeModal() {
  // 关闭前停播弹窗内的视频，避免关掉后还有声音
  const v = $('#fin-preview-video'); if (v) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch { /* noop */ } }
  $('#modal').classList.add('hidden'); $('#modal-body').innerHTML = ''; state.modalCtx = {};
}
function hint(text) { $('#save-hint').textContent = text || ''; }

/* ---------- 页签快照：切回来先显示原内容，再后台静默刷新 ----------
   setStateHtml 统一替换页面内容，并把「素材入库」iframe 摘出来留住实例，
   避免每次切页都重新加载一次下载页。 */
const pageSnapshots = new Map();
const SNAPSHOT_TTL = 5 * 60 * 1000;
function parkIngestFrame(frame) {
  state.ingestFrame = frame;
  // 不能直接 remove()：从 DOM 树移除 iframe 会销毁它的文档，切回来就要重新加载下载页
  const park = $('#frame-park');
  if (park) park.appendChild(frame); else frame.remove();
}
function setPageHtml(html) {
  const el = $('#page');
  // 兼容无 DOM 的测试桩：只提供 innerHTML、没有 querySelector 时直接写入即可
  if (!el || typeof el.querySelector !== 'function') { if (el) el.innerHTML = html; return; }
  const frame = el.querySelector('iframe.ingest-frame');
  if (frame) parkIngestFrame(frame);
  el.innerHTML = html;
  if (state.page === 'sources' && state.ingestFrame && html.includes('id="ingest-slot"')) {
    const slot = el.querySelector('#ingest-slot');
    if (slot) slot.appendChild(state.ingestFrame);
  }
}
/* 渲染函数异步返回后写 DOM 前，用「渲染代号」拦截迟到渲染：
   render() 每次渲染递增 renderToken，异步函数只写自己那次的代号。
   从看板切到素材库时，看板迟到的响应代号已过期，写入被丢弃，不会串页。
   没有代号（如回归脚本直接调用渲染函数）则放行。 */
let renderToken = 0;
function writeIfPage(html, token) {
  if (token !== undefined && token !== renderToken) return false; // 过期渲染，丢弃
  setPageHtml(html);
  return true;
}
function savePageSnapshot(page) {
  if (!page) return;
  const el = $('#page');
  const frame = el.querySelector('iframe.ingest-frame');
  if (frame) parkIngestFrame(frame);
  // 快照不含 iframe 实例（要复用），但快照里保留 #ingest-slot 占位。
  pageSnapshots.set(page, { html: el.innerHTML, at: Date.now() });
  // 摘走 iframe 只是为了让快照干净，不能让它留在隐藏的 #frame-park：
  // 否则素材入库页只剩说明文字和列表，看不到「商品 ID + 视频链接」面板。
  // 若当前仍是该页，摘完立刻挂回原位（setPageHtml 里同样的判断）。
  if (page === 'sources' && state.ingestFrame && el.querySelector('#ingest-slot')) {
    const slot = el.querySelector('#ingest-slot');
    if (state.ingestFrame.parentElement !== slot) slot.appendChild(state.ingestFrame);
  }
}

// hidden: true 只藏入口，页面与后端代码全部保留；删掉该标记即可恢复「待打标」
const PAGES = [
  { id: 'sources', title: '素材入库', sub: '贴视频链接入库，自动切片并打 TAG', icon: '①', owner: true },
  { id: 'ingest-test', title: '素材入库测试', sub: '走完整入库链路但不入库，展示切片/画面事实/HEC/分镜全过程，用于迭代策略', icon: '🧪', owner: true },
  { id: 'pending', title: '待打标', sub: '摘要 + 题材 + 顺序位，填完才能入库', icon: '②', owner: true, hidden: true },
  { id: 'library', title: '素材库', sub: '按题材、顺序位、授权状态筛选已入库切片', icon: '③' },
  { id: 'dashboard', title: '汇总看板', sub: '真实切片统计、TAG 分布、配方与产出记录', icon: '④' },
  { id: 'videogen', title: '视频生成', sub: '选商品、填提示词，交给 WorkBuddy 按流程生成视频', icon: '⑤' },
  { id: 'finished', title: '成品视频', sub: '按商品查看已生成的成品视频，可预览与下载', icon: '⑥' },
  { id: 'outputs', title: '我的成片', sub: '查看产出与配方，反查用了哪些切片', icon: '⑦' },
  { id: 'taglib', title: 'Tag 库管理', sub: '集中维护 Tag，给素材库切片选用', icon: '⑧' },
  { id: 'v3lib', title: '内容库 V3', sub: 'hub-contract-v3.0 事实包导入与 B轴/A轴检索', icon: '⑨' },
];
const isPageHidden = id => !!PAGES.find(p => p.id === id)?.hidden;

async function boot() {
  $('#login-form').addEventListener('submit', async e => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      const r = await api('/auth/login', { method: 'POST', body: { username: f.get('username'), password: f.get('password') } });
      state.user = r.user; window.__BOOT_USER__ = r.user; await showApp();
    } catch (err) { showError(err); }
  });
  $('#register-form').addEventListener('submit', async e => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      const r = await api('/auth/register', { method: 'POST', body: {
        username: f.get('username'), name: f.get('name'), password: f.get('password'),
      } });
      state.user = r.user; window.__BOOT_USER__ = r.user; toast(`账号 ${r.user.id} 已注册并登录`); await showApp();
    } catch (err) { showError(err); }
  });
  $('#show-register').addEventListener('click', () => {
    $('#login-form').classList.add('hidden'); $('#register-form').classList.remove('hidden');
  });
  $('#show-login').addEventListener('click', () => {
    $('#register-form').classList.add('hidden'); $('#login-form').classList.remove('hidden');
  });
  $('#logout').addEventListener('click', async () => { await api('/auth/logout', { method: 'POST' }); location.reload(); });
  $('#admin-entry').addEventListener('click', openAdmin);
  $('#modal-close').addEventListener('click', closeModal);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !$('#modal').classList.contains('hidden')) closeModal();
  });
  $('#modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });
  document.addEventListener('click', onClick);
  document.addEventListener('change', onChange);
  // 搜索框用事件委托：页签快照恢复 DOM 后不会丢监听；先取到输入值再进防抖
  document.addEventListener('input', e => {
    const t = e.target;
    if (t.id === 'seg-search') {
      const value = t.value;
      clearTimeout(segTimer);
      segTimer = setTimeout(async () => {
        SEG_FILTER.q = value.trim();
        await renderLibrary();
        const box = $('#seg-search');
        if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
      }, 300);
    } else if (t.id === 'hec-search') {
      const value = t.value;
      clearTimeout(hecTimer);
      hecTimer = setTimeout(async () => {
        HEC_FILTER.q = value.trim();
        await renderLibrary();
        const box = $('#hec-search');
        if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
      }, 300);
    } else if (t.id === 'taglib-search') {
      const value = t.value;
      clearTimeout(taglibTimer);
      taglibTimer = setTimeout(async () => {
        TAGLIB_FILTER.q = value.trim();
        await renderTagLibrary();
        const box = $('#taglib-search');
        if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
      }, 250);
    }
  });
  document.addEventListener('dragstart', onDragStart);
  document.addEventListener('dragover', onDragOver);
  document.addEventListener('drop', onDrop);
  startHealthCheck();
  // 首屏 HTML 已带登录态（服务端解析 Cookie）：已登录直接进主界面，未登录直接显示登录页。
  // 外网能省掉一次 1–2 秒的 /auth/me 往返；只有直接打开 /app.js 等没注入的场景才回退。
  if (window.__BOOT_USER__ !== undefined) {
    if (window.__BOOT_USER__) { state.user = window.__BOOT_USER__; await showApp(); }
    else showLogin();
    return;
  }
  try {
    const res = await fetch('/api/auth/me', { cache: 'no-store' });
    if (!res.ok) throw new Error('未登录');
    state.user = (await res.json()).user;
    await showApp();
  } catch { showLogin(); }
}
function showLogin() {
  $('#boot').classList.add('hidden');
  $('#login').classList.remove('hidden'); $('#app').classList.add('hidden');
}
async function showApp() {
  $('#boot').classList.add('hidden');
  $('#login').classList.add('hidden'); $('#app').classList.remove('hidden');
  const roleLabel = state.user.role === 'admin' ? '超级管理员' : '注册账号';
  $('#user-chip').textContent = `${state.user.name} · ${roleLabel}`;
  $('#admin-entry').classList.toggle('hidden', state.user.role !== 'admin');
  const visible = PAGES.filter(p => !p.hidden); // 所有账号开放全部创作功能；hidden 的页签只藏入口
  if (!visible.some(p => p.id === state.page)) state.page = visible[0].id;
  $('#nav').innerHTML = visible.map(p => `<button class="nav-item ${p.id === state.page ? 'active' : ''}" data-page="${p.id}"><span>${p.icon}</span><span>${p.title}</span></button>`).join('');
  // tags 只给隐藏的「待打标」页用，后台加载不阻塞首屏
  api('/tags').then(t => { state.tags = t; }).catch(() => {});
  await render();
}
async function goto(page) {
  if (isPageHidden(page)) return; // 隐藏页签不允许被残留入口跳进去
  if (page === state.page) return; // 点当前页签不重复渲染
  savePageSnapshot(state.page);
  const cached = pageSnapshots.get(page);
  state.page = page;
  $$('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.page === page));
  if (cached && Date.now() - cached.at < SNAPSHOT_TTL) {
    setPageHtml(cached.html); // 立即显示上次内容，不再白屏等接口
    render({ silent: true }).catch(() => {}); // 后台静默刷新，数据变了自然覆盖
    return;
  }
  await render();
}
async function render(opts = {}) {
  const page = state.page; // 锁定本次渲染的页签，迟到渲染不得覆盖别的页
  const token = ++renderToken; // 渲染代号：只有本次渲染的写入生效，迟到的旧代号被丢弃
  const p = PAGES.find(x => x.id === page);
  if (page !== 'sources' && state.sourcePoller) { clearInterval(state.sourcePoller); state.sourcePoller = null; }
  if (page !== 'videogen') {
    if (VG_STATE.poller) { clearInterval(VG_STATE.poller); VG_STATE.poller = null; }
    vgStopTicker();
  }
  $('#page-title').textContent = p.title; $('#page-sub').textContent = p.sub;
  hint('');
  if (!opts.silent && state.page === page) setPageHtml('<div class="empty">加载中…</div>');
  try {
    await ({ sources: renderSources, 'ingest-test': renderIngestTest, pending: renderPending, library: renderLibrary,
      dashboard: (SHOW_LEGACY_DASHBOARD ? renderDashboard : renderDashboardReal),
      videogen: renderVideoGen, finished: renderFinished, outputs: renderOutputs, taglib: renderTagLibrary, v3lib: renderV3Lib })[page](token);
    if (state.page === page) savePageSnapshot(page);
  } catch (e) {
    if (state.page === page) setPageHtml(`<div class="empty">加载失败：${esc(e.message)}</div>`);
  }
}

/* ---------- ① 素材入库 ---------- */
/* SQLite 的 datetime('now') 存的是 UTC，按 UTC 解析后交给浏览器转成本地时区，
   否则当天凌晨入库的素材会被归到前一天。 */
function ingestDate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(v || ''));
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
}
function ingestDayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function fmtIngestDay(d) {
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}
function fmtIngestClock(d) {
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
}
async function renderSources(token) {
  const [list, ing] = await Promise.all([api('/sources'), api('/ingest/status')]);
  if (state.page !== 'sources' || (token !== undefined && token !== renderToken)) return; // 迟到渲染：别再创建 iframe / 写 DOM
  // 按入库时间（本地时区）倒序分组：同一天归一组，组内也按时间倒序
  const sorted = [...list].sort((a, b) =>
    String(b.created_at || '').localeCompare(String(a.created_at || '')) || (b.id || 0) - (a.id || 0));
  const groups = [];
  for (const s of sorted) {
    const d = ingestDate(s.created_at);
    const key = d ? ingestDayKey(d) : 'unknown';
    let g = groups.find(x => x.key === key);
    if (!g) { g = { key, date: d, items: [] }; groups.push(g); }
    g.items.push({ ...s, _d: d });
  }
  // 本地访问：iframe 一律用「当前 hostname + 下载页端口」，和外部地址完全无关；
  // 隧道没起、.env 里 publicUrl 是死链也不影响本地入库。
  // 只有从 HTTPS 隧道访问时（两个服务是不同域名 hub/dl），才用隧道给出的 dl 地址。
  const ingestUrl = (location.protocol === 'https:' && ing.publicUrl)
    ? ing.publicUrl + '/'
    : `${location.protocol}//${location.hostname}:${ing.port}/`;
  // 复用 iframe 实例：切换页签只把节点摘下来，不销毁，切回来时原页面不重新加载
  let frame = state.ingestFrame;
  if (ing.available) {
    if (frame && frame.dataset.ingestUrl !== ingestUrl) { frame.remove(); frame = null; }
    if (!frame) {
      frame = document.createElement('iframe');
      frame.className = 'ingest-frame';
      frame.title = '素材入库面板';
      frame.src = ingestUrl;
      frame.dataset.ingestUrl = ingestUrl;
      state.ingestFrame = frame;
    }
  } else if (frame) { frame.remove(); state.ingestFrame = null; }
  setPageHtml(`
    <div class="notice">素材入库 =「商品 ID → 视频链接 → 入库」：在下方入库面板填商品 ID 和视频链接，文件直接落到外接 HDD 的 <b>raw/&lt;商品ID&gt;/</b>。入库后自动切片并打 TAG，成品在素材库里选用。</div>
    ${ing.available ? '<div id="ingest-slot"></div>'
      : `<div class="empty">入库服务没起来。在仓库根目录跑 <code>bash scripts/start.sh</code>，或检查 <code>.wujie.log</code>。</div>`}
    <div class="section-title">已入库成片（${list.length}）</div>
    ${groups.length ? groups.map(g => `
      <div class="ingest-day">
        <div class="ingest-day-head">${g.date ? fmtIngestDay(g.date) : '时间未知'}<span class="muted small">${g.items.length} 条</span></div>
        <table><thead><tr><th>文件</th><th>入库时间</th><th>平台 / 采集人</th><th>授权状态</th><th>时长</th><th>分辨率</th><th>切片</th><th></th></tr></thead><tbody>
          ${g.items.map(s => `<tr><td><b>${esc(s.original_name || s.file_key)}</b><div class="muted small">${esc(s.file_key)}${s.original_url ? ' · ' + esc(s.original_url) : ''}</div></td>
            <td class="ingest-time" title="${s._d ? `${ingestDayKey(s._d)} ${fmtIngestClock(s._d)}` : ''}">${s._d ? fmtIngestClock(s._d) : '—'}</td>
            <td>${esc(s.platform || '—')} / ${esc(s.collector || '—')}</td><td>${licPill(s.license_status)}</td>
            <td>${fmt(s.duration)}</td><td>${s.width ? `${s.width}×${s.height}` : '—'}</td><td>${s.clipCount}</td>
            <td><button class="btn small" data-act="source-detail" data-id="${s.id}">详情 / 挑段</button></td></tr>`).join('')}
        </tbody></table>
      </div>`).join('') : '<div class="empty">raw/ 里还没有素材。先用上面的入库面板提交商品 ID 和视频链接。</div>'}`);
  clearInterval(state.sourcePoller);
  state.sourcePoller = setInterval(async () => {
    try {
      const r = await api('/sources/scan', { method: 'POST' });
      if (r.added) { toast(`自动登记 ${r.added} 条新成片`); await renderSources(); }
    } catch { /* 静默，下次再试 */ }
  }, 20000);
}

async function openSource(id) {
  const s = await api(`/sources/${id}`);
  openModal(`
    <h2>${esc(s.original_name || s.file_key)}</h2>
    <div class="muted small">${fmt(s.duration)} · ${s.width || '?'}×${s.height || '?'} · ${s.fps || '?'} fps · ${(s.file_size / 1048576 || 0).toFixed(1)} MB</div>
    <div class="cut-layout" style="margin-top:16px">
      <div>
        <video id="cut-video" controls preload="metadata" src="/api/sources/${id}/file"></video>
        <div class="row" style="margin-top:10px">
          <button class="btn" data-act="set-in">设为入点</button>
          <button class="btn" data-act="set-out">设为出点</button>
          <span class="muted small">用播放器看到想要的段落，点按钮记下时间。</span>
        </div>
        <div class="row" style="margin-top:12px">
          <span class="muted small">入点</span><span class="time-pill" id="in-display">0.0</span>
          <span class="muted small">出点</span><span class="time-pill" id="out-display">${(s.duration || 0).toFixed(1)}</span>
          <label class="row small" style="gap:4px"><input type="checkbox" id="reencode" style="width:auto"> 关键帧对不齐时重编码</label>
        </div>
        <button class="btn primary" style="margin-top:12px" data-act="do-cut" data-id="${id}">裁出这一段</button>
      </div>
      <div>
        <div class="section-title" style="margin-top:0">来源登记</div>
        <label>原链接<input id="src-url" value="${esc(s.original_url || '')}"></label>
        <label style="margin-top:10px">平台<input id="src-platform" value="${esc(s.platform || '')}" placeholder="如：抖音 / B站"></label>
        <label style="margin-top:10px">采集人<input id="src-collector" value="${esc(s.collector || '')}"></label>
        <label style="margin-top:10px">授权状态<select id="src-license">
          ${Object.entries(LIC).map(([k, v]) => `<option value="${k}" ${k === s.license_status ? 'selected' : ''}>${v}</option>`).join('')}
        </select></label>
        <button class="btn" style="margin-top:12px;width:100%" data-act="save-meta" data-id="${id}">保存来源登记</button>
        <p class="muted small">授权状态会继承到裁出的切片，并影响产出成片的风险等级。</p>
      </div>
    </div>
    <div class="divider"></div>
    <div class="row spread"><div class="section-title" style="margin:0">已裁切片（${s.clips.length}）</div>
      ${isPageHidden('pending') ? '' : '<a class="btn small" href="#pending" data-act="goto-pending">去打标 →</a>'}</div>
    ${s.clips.length ? `<table><thead><tr><th>切片</th><th>入 → 出</th><th>时长</th><th>状态</th></tr></thead><tbody>
      ${s.clips.map(c => `<tr><td>${esc(c.file_key)}</td><td>${c.in_point.toFixed(1)} → ${c.out_point.toFixed(1)}</td><td>${fmt(c.duration)}</td><td><span class="pill ${c.status === 'published' ? 'ok' : 'gate'}">${STATUS[c.status]}</span></td></tr>`).join('')}
      </tbody></table>` : '<div class="empty small">还没裁过切片。</div>'}
  `);
  const v = $('#cut-video');
  state.modalCtx = { in: 0, out: s.duration || 0, video: v };
  const draw = () => { $('#in-display').textContent = state.modalCtx.in.toFixed(1); $('#out-display').textContent = state.modalCtx.out.toFixed(1); };
  state.modalCtx.draw = draw;
  v.addEventListener('seeked', () => { if (v.currentTime < state.modalCtx.out) { /* noop */ } });
  draw();
}

/* ---------- 素材入库测试（🧪）：完整走入库链路但不入库，展示全过程供迭代 ---------- */
let ITEST = { sessionId: null, data: null, polling: null };
function itestStopPoll() { if (ITEST.polling) { clearInterval(ITEST.polling); ITEST.polling = null; } }
async function itestPoll() {
  itestStopPoll();
  const sid = ITEST.sessionId;
  if (!sid) return;
  const tick = async () => {
    if (state.page !== 'ingest-test' || ITEST.sessionId !== sid) return itestStopPoll();
    try {
      const d = await api('/ingest-test/result/' + encodeURIComponent(sid));
      ITEST.data = d;
      const rst = $('#itest-result');
      if (rst) rst.innerHTML = itestResultHtml(d);
      if (!['downloading','segmenting'].includes(d.status)) { itestStopPoll(); toast('测试完成'); }
    } catch (e) { /* 轮询出错不打断，下一轮重试 */ }
  };
  await tick();
  if (ITEST.sessionId === sid && ['downloading','segmenting'].includes(ITEST.data?.status)) {
    ITEST.polling = setInterval(tick, 3000);
  }
}
async function renderIngestTest(token) {
  itestStopPoll();
  const sessions = await api('/ingest-test/sessions');
  const cur = ITEST.sessionId;
  const shell = `
    <div class="notice">完整走「下载 → 切片 → 本地 ASR → VLM 提取画面事实 → 仓库引擎裁决 HEC」链路，但产物落在 <code>raw/.ingest-test-*</code>（素材库自动忽略，等于<b>不入库</b>）。用于检查切片边界、画面事实、HEC 归类是否准确，方便调整策略。</div>
    <div class="card" style="padding:16px;margin-bottom:16px">
      <div class="row" style="gap:10px;flex-wrap:wrap;align-items:flex-end">
        <label class="col" style="min-width:150px"><span class="muted small">商品 ID</span><input id="it-product" placeholder="如 TEST-DEMO" value="${esc(cur ? (ITEST.data?.productId || '') : '')}"></label>
        <label class="col" style="min-width:150px"><span class="muted small">商品形容词（可选）</span><input id="it-adjective" placeholder="如 测试迭代" value="${esc(ITEST.data?.adjective || '')}"></label>
      </div>
      <label class="col" style="margin-top:10px"><span class="muted small">视频链接（每行一个，抖音）</span><textarea id="it-links" rows="3" placeholder="https://www.douyin.com/video/..."></textarea></label>
      <div class="row" style="margin-top:10px;gap:8px">
        <button class="btn primary" data-act="itest-start">开始测试</button>
        <span class="muted small">测试产物保留 7 天，不对正式素材库产生任何影响。</span>
      </div>
    </div>
    ${sessions.length ? `<div class="card" style="padding:12px 16px;margin-bottom:16px">
      <b class="small">历史测试</b>
      <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:8px">
        ${sessions.map(s => `<button class="btn small ${s.id === cur ? 'primary' : ''}" data-act="itest-open" data-id="${s.id}">${esc(s.productId)} · ${esc(s.status)} · ${esc((s.createdAt || '').slice(5,16).replace('T',' '))}</button>`).join('')}
      </div></div>` : ''}
    <div id="itest-result">${ITEST.data ? itestResultHtml(ITEST.data) : '<div class="empty">填好上面的商品 ID 和视频链接，点「开始测试」。</div>'}</div>`;
  writeIfPage(shell, token);
}

function itestResultHtml(d) {
  if (!d) return '<div class="empty">暂无结果。</div>';
  const status = d.status;
  const badge = { downloading: '下载中', segmenting: '切片/分析中', done: '完成', failed: '失败' }[status] || status;
  const dl = d.download || {};
  const steps = (d.steps || []).filter(x => x && typeof x === 'object');
  const head = `<div class="card" style="padding:14px 16px;margin-bottom:14px">
    <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px">
      <div><b>商品 ${esc(d.productId)}</b> <span class="pill">${esc(badge)}</span>
        <div class="muted small" style="margin-top:4px">会话 ${esc(d.id)} · ${esc((d.createdAt||'').slice(0,19).replace('T',' '))} · ${(d.links||[]).length} 条视频</div></div>
      <div class="muted small">${dl.total ? `下载 ${dl.done + (dl.exists||0) + (dl.duplicate||0)}/${dl.total}${dl.failed ? ` · 失败 ${dl.failed}` : ''}` : ''}</div>
    </div>
    ${d.error ? `<div class="error-box" style="margin-top:8px">${esc(d.error)}</div>` : ''}
    ${steps.length ? `<details style="margin-top:10px"><summary class="muted small">处理日志（${steps.length}）</summary><pre class="log-pre">${steps.map(s => `[${esc(s.videoId)}] ${s.ok ? 'OK' : 'FAIL'}\n${esc((s.tail||[]).join('\n'))}${s.error ? '\n'+esc(s.error) : ''}`).join('\n\n')}</pre></details>` : ''}
  </div>`;
  const videos = (d.videos || []).map(v => itestVideoHtml(v, d)).join('');
  return head + (videos || `<div class="empty">${status === 'done' ? '没有产出切片，查看上面的处理日志。' : '处理中…结果会逐步出现。'}</div>`);
}

function itestVideoHtml(v, session) {
  const tags = v.tags || {};
  const segs = tags.segments || [];
  const primary = tags.primary_hec || {};
  const proc = v.segmentationProcess || {};
  const groups = { H: 0, E: 0, C: 0 };
  segs.forEach(s => { const b = String(s.local_hec_tag || '')[0]; if (groups[b] != null) groups[b]++; });
  const shortLine = [
    primary.hook_label ? `H=${esc(primary.hook_label)}` : '',
    primary.effect_label ? `E=${esc(primary.effect_label)}` : '',
    primary.cta_label ? `C=${esc(primary.cta_label)}` : '',
  ].filter(Boolean).join('　');
  const codeCount = {};
  segs.forEach(s => { const c = s.local_hec_tag || '?'; codeCount[c] = (codeCount[c]||0)+1; });

  const segRows = segs.map((s, i) => {
    const code = s.local_hec_tag || '';
    const bucket = code[0] || '';
    const pillCls = bucket === 'H' ? 'hec' : bucket === 'E' ? 'biz' : bucket === 'C' ? 'pos' : '';
    const frameRel = s.key_frame || '';
    const frameSrc = frameRel ? `/api/ingest-test/file?session=${encodeURIComponent(session.id)}&video=${encodeURIComponent(v.videoId)}&f=${encodeURIComponent(frameRel)}` : '';
    const struct = (s.structure_tags || []).join('、');
    const vf = s.visual_facts || {};
    const factsLine = [
      vf.visual_subject ? esc(vf.visual_subject) : '',
      (vf.key_objects||[]).length ? '物：' + esc((vf.key_objects||[]).join('/')) : '',
      vf.ocr ? '字：' + esc(vf.ocr) : '',
      vf.is_platform_outro ? '【尾卡】' : '',
    ].filter(Boolean).join('<br>');
    return `<tr>
      <td>${frameSrc ? `<img class="itest-thumb" loading="lazy" src="${frameSrc}" title="${esc(s.segment_id)}">` : '—'}</td>
      <td><b>${esc(s.segment_id)}</b><div class="muted small">${Number(s.start_sec).toFixed(1)}–${Number(s.end_sec).toFixed(1)}s</div></td>
      <td><span class="pill ${pillCls}">${esc(code || '—')}</span><div class="muted small">仓库引擎</div></td>
      <td class="muted small" style="max-width:280px">${factsLine || '—'}</td>
      <td>${esc(s.adjective || '—')}</td>
      <td class="muted small">${esc(s.asr || '—')}</td>
      <td class="muted small">${esc(struct)}</td>
    </tr>`;
  }).join('');

  const report = (proc.decision_report || []).map((r, i) => {
    const cp = r.cut_points || r.cut_points_sec || [];
    const cutStr = Array.isArray(cp) && cp.length ? ` · 切点 ${cp.map(x => typeof x === 'number' ? x.toFixed(1) : (x.sec != null ? Number(x.sec).toFixed(1) : JSON.stringify(x))).join(', ')}s` : '';
    const summary = r.summary ? ` · ${Object.entries(r.summary).map(([k,v]) => `${k}=${v}`).join(' ')}` : '';
    return `<li><code>${esc(r.reason_code || ('#'+i))}</code> ${esc(r.decision || r.reason || '')}${esc(cutStr)}${esc(summary)}</li>`;
  }).join('');
  const scores = proc.candidate_scores || [];
  const scoresHtml = Array.isArray(scores) && scores.length
    ? `<details style="margin-top:8px"><summary class="muted small">候选切点打分（${scores.length}）</summary><pre class="log-pre">${esc(JSON.stringify(scores.slice(0,40), null, 2))}</pre></details>` : '';

  return `<div class="card" style="padding:16px;margin-bottom:16px">
    <h3 style="margin-top:0">视频 ${esc(v.videoId)} <span class="muted small">${esc(tags.product_id || '')} · ${Number(tags.duration_sec||0).toFixed(1)}s · ${segs.length} 段</span></h3>
    <div class="row" style="gap:18px;flex-wrap:wrap;margin:8px 0 14px">
      <div><span class="muted small">HEC 分组</span><div><b>H ${groups.H||0} · E ${groups.E||0} · C ${groups.C||0}</b></div></div>
      <div><span class="muted small">成片级标签</span><div>${shortLine || '—'}</div></div>
      <div><span class="muted small">code 分布</span><div>${Object.entries(codeCount).map(([c,n])=>`<span class="pill">${esc(c)} ${n}</span>`).join(' ')}</div></div>
      <div><span class="muted small">模型</span><div class="muted small">${esc((tags.visual_meta||{}).model||'—')} · ASR ${(tags.visual_meta||{}).asr_used ? '已用' : '未用'}</div></div>
    </div>
    <div class="section-title" style="margin-top:6px">切片明细（HEC / 画面事实 / 形容词 / 口播 / 结构 TAG）</div>
    <div style="overflow:auto"><table><thead><tr><th>帧</th><th>段</th><th>HEC</th><th>画面事实(VLM)</th><th>形容词</th><th>口播(本地ASR)</th><th>结构 TAG</th></tr></thead><tbody>${segRows}</tbody></table></div>
    <div class="section-title" style="margin-top:16px">分镜决策过程（为什么这么切）</div>
    ${report ? `<ul class="itest-report">${report}</ul>` : '<div class="muted small">无 decision_report（该次分段未产出决策记录）。</div>'}
    ${scoresHtml}
    <details style="margin-top:12px"><summary class="muted small">原始 tags.json / 分镜过程 JSON / 报告</summary>
      <div class="row" style="gap:8px;margin:8px 0;flex-wrap:wrap">
        <button class="btn small" data-act="itest-openjson" data-session="${esc(session.id)}" data-video="${esc(v.videoId)}" data-file="tags.json">tags.json</button>
        <button class="btn small" data-act="itest-openjson" data-session="${esc(session.id)}" data-video="${esc(v.videoId)}" data-file="segmentation_process.json">分镜过程 JSON</button>
        ${v.report ? `<button class="btn small" data-act="itest-openjson" data-session="${esc(session.id)}" data-video="${esc(v.videoId)}" data-file="分段打标报告.md">打标报告</button>` : ''}
      </div>
    </details>
    <div class="row" style="margin-top:10px;gap:8px"><button class="btn small" data-act="itest-rerun" data-session="${esc(session.id)}" data-video="${esc(v.videoId)}">按当前策略重切重跑</button></div>
  </div>`;
}

/* ---------- ② 待打标 ---------- */
async function renderPending(token) {
  const [clips, tags] = await Promise.all([api('/clips?status=all'), api('/tags')]);
  const topic = tags.find(g => g.kind === 'topic')?.tags || [];
  const pending = clips.filter(c => c.status !== 'published');
  writeIfPage(`
    <div class="notice">入库闸门：一句话摘要 + 题材 + 顺序位 + 授权状态齐全，才能点「入库」。没入库的切片协作方完全看不到。</div>
    <div class="card" style="margin-bottom:16px">
      <div class="row spread"><b>受控词表 · 题材</b><span class="muted small">由负责人维护，协作方只读</span></div>
      <div class="tag-chips" style="margin:10px 0">${topic.length ? topic.map(t => `<span class="tag-chip">${esc(t.name)}</span>`).join('') : '<span class="muted small">还没有题材词，先在下面加几个。</span>'}</div>
      <div class="row"><input id="new-tag" placeholder="新增题材词，如：产品演示" style="max-width:260px">
        <button class="btn small" data-act="add-tag">新增词</button></div>
    </div>
    ${pending.length ? `<div class="grid cards">${pending.map(c => `
      <div class="card"><div class="row spread"><h3>${esc(c.file_key)}</h3><span class="pill gate">${STATUS[c.status]}</span></div>
        <div class="meta">${fmt(c.duration)} · ${c.in_point.toFixed(1)} → ${c.out_point.toFixed(1)} 秒 · ${licPill(c.license_status)}</div>
        <p style="min-height:38px">${esc(c.summary || '<span class="muted">还没写摘要</span>')}</p>
        <div class="row">${(c.tags || []).filter(t => t.kind === 'topic').map(t => `<span class="pill">${esc(t.name)}</span>`).join('')}
          ${c.position ? `<span class="pill ok">${POS[c.position]}</span>` : ''}</div>
        <button class="btn primary" style="margin-top:12px;width:100%" data-act="tag-clip" data-id="${c.id}">打标 / 入库</button>
      </div>`).join('')}</div>` : '<div class="empty">没有待打标切片。先去「素材入库」裁几段。</div>'}`, token);
}

async function openTagging(id) {
  const [c, tagData] = await Promise.all([api(`/clips/${id}`), api('/tags')]);
  const topic = tagData.find(g => g.kind === 'topic')?.tags || [];
  const chosen = new Set((c.tags || []).filter(t => t.kind === 'topic').map(t => t.id));
  openModal(`
    <h2>打标：${esc(c.file_key)}</h2>
    <div class="muted small">${fmt(c.duration)} · 来自 ${esc(c.source_file_key || '—')} · ${licPill(c.license_status)}</div>
    <video controls preload="metadata" style="max-height:260px;margin:14px 0" src="/api/clips/${id}/file"></video>
    <label>一句话摘要（这段是什么）<textarea id="tag-summary" placeholder="如：街景延时，适合做开场">${esc(c.summary || '')}</textarea></label>
    <div class="section-title">题材（可多选）</div>
    <div class="tag-chips">${topic.map(t => `<button class="tag-chip ${chosen.has(t.id) ? 'on' : ''}" data-act="toggle-topic" data-id="${t.id}">${esc(t.name)}</button>`).join('') || '<span class="muted small">先去待打标页加题材词</span>'}</div>
    <div class="section-title">顺序位（单选，用于组合时自动排序）</div>
    <div class="pos-row">${POS_ORDER.map(p => `<button class="pos-btn ${c.position === p ? 'on' : ''}" data-act="set-pos" data-pos="${p}">${POS[p]}</button>`).join('')}</div>
    <div class="divider"></div>
    <div class="row"><button class="btn" data-act="save-tags-only" data-id="${id}">仅保存</button>
      <button class="btn primary" data-act="save-and-publish" data-id="${id}">保存并入库（协作方可见）</button>
      <span class="muted small" id="tag-error"></span></div>
  `);
  state.modalCtx = { tags: new Set(chosen), pos: c.position || null };
}

/* ---------- ③ 素材库（真实自动切片）----------
   入口只保留「按商品 ID 浏览」：商品 → H/E/C 分组 → 切片 三级下钻。
   原分类检索（flat）逻辑保留在代码里但从页签条隐藏，需要时可临时恢复。 */
// tags: 多选标签，每项 { category, value }；AND 关系（切片须同时命中全部选中项）
const SEG_FILTER = { q: '', tags: [], product: '' };
// HEC 下钻页的筛选独立保存：进/出商品详情时重置，避免和主素材库筛选互相污染
const HEC_FILTER = { q: '', tags: [] };
let segTimer = null;
let hecTimer = null;
let SEG_TAB = 'products';         // 固定商品页签；flat 逻辑保留但不在 UI 显示
let SEG_ACTIVE_PRODUCT = null;    // 当前点进去的商品 ID
let SEG_ACTIVE_BUCKET = null;     // 当前点开的 H/E/C 分组（null = 显示三组）
let SEG_ACTIVE_CODE = null;       // 当前点开的 HEC 编码（null = 显示该组 code 列表）
let LIB_PRODUCT_PAGE = 1;         // 商品列表分页（每页 20 行）
let SEG_BATCH_MODE = false;       // 素材库多选模式：勾选多段一次加同一批 Tag
const TAGLIB_FILTER = { q: '' };
let taglibTimer = null;
const safeColor = c => /^#[0-9a-fA-F]{6}$/.test(String(c || '')) ? c : null;
const tagStyle = c => { const v = safeColor(c); return v ? `background:${v}22;color:${v};border:1px solid ${v}66;` : ''; };
const segTagClass = c => ({ product: 'biz', adjective: 'biz', position: 'pos', hec: 'hec', subtitle: 'sub', structure: 'struct', manual: 'manual' }[c] || 'struct');

/** GUID 卡片上只显示头尾，完整值点一下复制 / 预览弹窗里看全 */
const shortGuid = g => !g ? '—' : (g.length > 14 ? `${g.slice(0, 8)}…${g.slice(-4)}` : g);

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* 忽略 */ }
    ta.remove();
    return ok;
  }
}

/* ================= 内容库 V3（hub-contract-v3.0） =================
   与工具台自己的 tags.json 打标链路并存：这里消费生产端交付的四对象事实包。
   B 轴=画面窗筛选（scene_type/shot_method/product_contact_stage/has_face）；
   A 轴=说服结构（phase/hec_code）。混剪检索默认只放静音校验通过的作品。 */
const V3_FILTER = {
  mode: 'clips',            // clips | groups | videos
  hasFace: '', shotMethod: '', contactStage: '', sceneType: '', fillState: '',
  phase: '', hecCode: '', sourceVideoId: '', verifiedOnly: true,
};
let V3_PAYLOAD_TEXT = '';    // 导入框里粘贴的 JSON
let V3_MEDIA_MAP = '';       // reuse_file_path -> 本地静音文件路径（JSON 字符串，联调用）

function v3OptEnum(vals, cur, allLabel) {
  return `<option value="">${allLabel}</option>` + vals.map(v => {
    const k = typeof v === 'string' ? v : v.k;
    return `<option value="${esc(k)}" ${cur === k ? 'selected' : ''}>${esc(k)}${typeof v === 'object' && v.n ? ` (${v.n})` : ''}</option>`;
  }).join('');
}

async function renderV3Lib(token) {
  const [stats, videos] = await Promise.all([api('/hub-contract/stats'), api('/hub-contract/videos')]);
  if (state.page !== 'v3lib' || (token !== undefined && token !== renderToken)) return;
  let clips = { items: [], total: 0 }, groups = { items: [], total: 0 };
  try {
    if (V3_FILTER.mode === 'clips') {
      const qs = new URLSearchParams();
      for (const [k, val] of [['has_face', V3_FILTER.hasFace], ['shot_method', V3_FILTER.shotMethod],
        ['product_contact_stage', V3_FILTER.contactStage], ['scene_type', V3_FILTER.sceneType],
        ['product_fill_state', V3_FILTER.fillState], ['source_video_id', V3_FILTER.sourceVideoId]]) {
        if (val) qs.set(k, val);
      }
      qs.set('verifiedOnly', V3_FILTER.verifiedOnly ? '1' : '0');
      clips = await api('/hub-contract/clips?' + qs.toString());
    } else if (V3_FILTER.mode === 'groups') {
      const qs = new URLSearchParams();
      if (V3_FILTER.phase) qs.set('phase', V3_FILTER.phase);
      if (V3_FILTER.hecCode) qs.set('hec_code', V3_FILTER.hecCode);
      if (V3_FILTER.sourceVideoId) qs.set('source_video_id', V3_FILTER.sourceVideoId);
      groups = await api('/hub-contract/groups?' + qs.toString());
    }
  } catch (e) { /* 空库时接口可能返回空，不阻断渲染 */ }
  if (state.page !== 'v3lib' || (token !== undefined && token !== renderToken)) return;

  setPageHtml(`
    <div class="notice">生产端 <code>commerce-video-diagnosis</code> 交付的 <b>hub-contract-v3.0</b> 四对象事实包在此整体入库。
      <b>B 轴</b>按画面窗标签检索静音切片，<b>A 轴</b>按 H/E/C 说服结构取语义组；混剪检索默认只显示静音校验通过的作品。</div>
    <div class="row" style="gap:10px;flex-wrap:wrap;margin-bottom:14px">
      <span class="pill biz">作品 ${stats.videos}</span><span class="pill biz">版本 ${stats.versions}</span>
      <span class="pill struct">切片 ${stats.clips}</span><span class="pill struct">画面窗 ${stats.visualSpans}</span>
      <span class="pill hec">语义组 ${stats.semanticGroups}</span>
      <span class="pill ${stats.mediaVerifiedVideos ? 'manual' : 'biz'}">静音通过 ${stats.mediaVerifiedVideos}/${stats.videos}</span>
    </div>

    <div class="card" style="margin-bottom:14px">
      <div class="meta" style="font-weight:600;margin-bottom:8px">导入事实包（v3.0 载荷 JSON）</div>
      <div class="row" style="gap:8px;align-items:flex-start">
        <textarea id="v3-payload" rows="4" placeholder='粘贴完整 hub-contract-v3.0 JSON（含 contract_version/video/clips/visual_spans/semantic_groups）' style="flex:1;min-width:320px;font-family:monospace;font-size:12px">${esc(V3_PAYLOAD_TEXT)}</textarea>
        <div style="display:flex;flex-direction:column;gap:6px;min-width:180px">
          <button class="btn small" data-act="v3-pick-file">从文件读取</button>
          <button class="btn small" data-act="v3-validate">只校验不入库</button>
          <button class="btn small primary" data-act="v3-import">校验并导入</button>
        </div>
      </div>
      <div class="muted small" style="margin-top:6px">联调：载荷里的 <code>reuse_file_path</code> 是生产端路径，本机校验需映射。填下面的映射 JSON，例如 <code>{"/生产端/原路径":"/本机/静音.mp4"}</code>：</div>
      <input id="v3-media-map" rows="1" value="${esc(V3_MEDIA_MAP)}" placeholder='{"生产端路径":"本机静音文件路径"}' style="width:100%;margin-top:6px;font-family:monospace;font-size:12px">
      <div id="v3-import-result" class="muted small" style="margin-top:8px"></div>
    </div>

    <div class="lib-tabs" style="margin-bottom:12px">
      <button class="lib-tab ${V3_FILTER.mode === 'clips' ? 'on' : ''}" data-act="v3-mode" data-mode="clips">B 轴 · 查切片</button>
      <button class="lib-tab ${V3_FILTER.mode === 'groups' ? 'on' : ''}" data-act="v3-mode" data-mode="groups">A 轴 · 查结构</button>
      <button class="lib-tab ${V3_FILTER.mode === 'videos' ? 'on' : ''}" data-act="v3-mode" data-mode="videos">作品版本</button>
    </div>

    ${V3_FILTER.mode === 'clips' ? `
    <div class="card" style="margin-bottom:12px">
      <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">
        <label class="muted small">露脸</label>
        <select data-v3="hasFace">${v3OptEnum([{ k: '0', n: stats.visualSpans }, { k: '1' }], V3_FILTER.hasFace, '全部')}</select>
        <label class="muted small">场景</label><select data-v3="sceneType">${v3OptEnum(stats.sceneTypes, V3_FILTER.sceneType, '全部场景')}</select>
        <label class="muted small">拍法</label><select data-v3="shotMethod">${v3OptEnum(stats.shotMethods, V3_FILTER.shotMethod, '全部拍法')}</select>
        <label class="muted small">接触阶段</label><select data-v3="contactStage">${v3OptEnum(stats.productContactStages, V3_FILTER.contactStage, '全部阶段')}</select>
        <label class="muted small">容器状态</label><select data-v3="fillState">${v3OptEnum(stats.productFillStates, V3_FILTER.fillState, '全部')}</select>
        <label class="muted small"><input type="checkbox" data-v3="verifiedOnly" ${V3_FILTER.verifiedOnly ? 'checked' : ''}> 仅静音通过</label>
        <button class="btn small" data-act="v3-filter-clear">清空筛选</button>
      </div>
    </div>
    ${v3ClipsHtml(clips)}` : ''}

    ${V3_FILTER.mode === 'groups' ? `
    <div class="card" style="margin-bottom:12px">
      <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">
        <label class="muted small">阶段</label><select data-v3="phase">${v3OptEnum(stats.phases.map(p => p.k || '(无)'), V3_FILTER.phase, '全部阶段')}</select>
        <label class="muted small">HEC</label><select data-v3="hecCode">${v3OptEnum(stats.hecCodes.map(c => c.k || '(无)'), V3_FILTER.hecCode, '全部 HEC')}</select>
        <button class="btn small" data-act="v3-filter-clear">清空筛选</button>
      </div>
    </div>
    ${v3GroupsHtml(groups)}` : ''}

    ${V3_FILTER.mode === 'videos' ? v3VideosHtml(videos) : ''}
  `);
}

function v3ClipsHtml(data) {
  if (!data.items.length) return '<div class="empty">没有匹配的切片。先在上面导入事实包，或调整筛选条件。</div>';
  return `<div class="notice small">命中 <b>${data.total}</b> 条画面窗 · 静音路径为混剪可用文件（<code>visual_only</code>）</div>
    <div class="card" style="overflow:auto"><table><thead><tr>
      <th>clip_id</th><th>画面窗标签（B 轴）</th><th>局部秒</th><th>静音切片路径</th><th>静音校验</th></tr></thead><tbody>
      ${data.items.map(c => `<tr>
        <td><code title="${esc(c.clip_id)}">${esc(c.clip_id.slice(0, 12))}…</code><div class="muted small">${esc(c.source_video_id?.slice(0, 10) || '')} · rev ${esc(String(c.tag_rev || '').slice(0, 8))}</div></td>
        <td class="small">${c.has_face ? '<span class="pill manual">露脸</span>' : '<span class="pill">无脸</span>'}
          <span class="pill struct">${esc(c.scene_type || '')}</span><span class="pill struct">${esc(c.shot_method || '')}</span>
          <span class="pill biz">${esc(c.product_contact_stage || '')}</span></td>
        <td class="muted small">${Number(c.local_start_sec || 0).toFixed(1)}–${Number(c.local_end_sec || 0).toFixed(1)}s</td>
        <td class="muted small" style="max-width:280px;word-break:break-all">${esc(c.clip_rel_path || '')}</td>
        <td>${c.media_verified ? '<span class="pill manual">通过</span>' : '<span class="pill biz">未校验</span>'}</td>
      </tr>`).join('')}
    </tbody></table></div>`;
}

function v3GroupsHtml(data) {
  if (!data.items.length) return '<div class="empty">没有匹配的语义组。调整阶段/HEC 筛选，或先导入事实包。</div>';
  return `<div class="notice small">命中 <b>${data.total}</b> 个语义组 · 每组列出跨切片 H/E/C 结构与局部 clip_parts</div>
    ${data.items.map(g => `<div class="card" style="margin-bottom:10px">
      <div class="meta"><b>${esc(g.phase || '—')} · ${esc(g.hecCode || '—')}</b> · 第 ${g.ordinal} 组 · ${esc(g.title || '')}
        <span class="pill ${g.mediaVerified ? 'manual' : 'biz'}">${g.mediaVerified ? '静音通过' : '静音未校验'}</span></div>
      <div class="muted small" style="margin-top:6px">作品 ${esc(String(g.sourceVideoId || '').slice(0, 12))} · rev ${esc(String(g.tagRev || '').slice(0, 8))} · 证据 ${g.evidenceRefs?.length || 0} 条 · ${esc(g.evidenceStatus || '')}</div>
      <div class="muted small" style="margin-top:6px">clip_ids：${(g.clipIds || []).map(c => `<code>${esc(c.slice(0, 10))}…</code>`).join(' ') || '—'}</div>
      <div class="muted small" style="margin-top:4px">clip_parts：${(g.clipParts || []).map(p => `<code>${esc(String(p.clip_id || '').slice(0, 8))}[${p.start_pts}–${p.end_pts}]</code>`).join(' ') || '—'}</div>
    </div>`).join('')}`;
}

function v3VideosHtml(videos) {
  if (!videos.length) return '<div class="empty">库里还没有作品。先在上面导入 v3.0 事实包，或在导入框里只校验预览。</div>';
  return `<div class="card" style="overflow:auto"><table><thead><tr>
    <th>source_video_id</th><th>tag_rev（版本）</th><th>路由</th><th>结构序列</th><th>对象数</th><th>静音</th><th>导入时间</th>
  </tr></thead><tbody>${videos.map(v => `<tr>
    <td><code>${esc(String(v.sourceVideoId).slice(0, 14))}…</code></td>
    <td class="muted small">${esc(String(v.tagRev).slice(0, 14))}</td>
    <td><span class="pill struct">${esc(v.contentRoute || '—')}</span></td>
    <td>${(v.structureSequence || []).map(x => `<span class="pill hec">${esc(x)}</span>`).join('') || '—'}</td>
    <td class="muted small">${v.counts?.clips || 0} 片 / ${v.counts?.visualSpans || 0} 窗 / ${v.counts?.semanticGroups || 0} 组</td>
    <td>${v.mediaVerified ? '<span class="pill manual">通过</span>' : `<span class="pill biz" title="${esc(v.mediaVerifyDetail || '')}">未校验</span>`}</td>
    <td class="muted small">${esc(String(v.importedAt || '').slice(0, 19))}</td>
  </tr>`).join('')}</tbody></table></div>`;
}

/** 素材库页签条：只保留「按商品 ID 浏览」一个入口 */
function libTabs() {
  return `<div class="lib-tabs">
    <button class="lib-tab on" data-act="lib-tab" data-tab="products">按商品 ID 浏览</button>
    <span class="grow"></span>
    <button class="btn small ${SEG_BATCH_MODE ? 'primary' : ''}" data-act="seg-batch-mode">${SEG_BATCH_MODE ? '退出多选' : '多选批量加 Tag'}</button>
    ${SEG_BATCH_MODE ? `<span class="muted small">已选 <b id="seg-batch-count">${state.segBatch.size}</b> 段</span>
      <button class="btn small primary" data-act="seg-batch-apply">给选中段加 Tag</button>
      <button class="btn small" data-act="seg-batch-clear">清空选中</button>` : ''}
  </div>`;
}

// 组合台页签已改为「视频生成」，state.selected 挑选机制保留在底层但不再对外暴露入口
const segPickedBar = () => '';

/** 单个切片卡片：两个页签共用 —— 预览图 / TAG / 视频预览 / 加 Tag / 放到当前组合台 */
function segCardHtml(s) {
  const autoTags = s.tags.filter(t => t.category !== 'manual');
  const manualTags = s.tags.filter(t => t.category === 'manual');
  // 缩略图带 mtime 版本号：同一张图刷新时走浏览器缓存，图被重切过则换新 URL
  const frameSrc = s.frameRel
    ? `/api/auto-clips/file?f=${encodeURIComponent(s.frameRel)}${s.frameVersion ? '&v=' + s.frameVersion : ''}`
    : `/api/auto-clips/file?f=${encodeURIComponent(s.clipRel)}`;
  return `<div class="card seg-card ${state.segBatch.has(s.guid) ? 'seg-selected' : ''}">
        ${SEG_BATCH_MODE ? `<label class="seg-check"><input type="checkbox" data-act="seg-toggle" data-guid="${esc(s.guid)}" ${state.segBatch.has(s.guid) ? 'checked' : ''}> 选中</label>` : ''}
        <img class="seg-thumb" loading="lazy" src="${frameSrc}" data-act="seg-preview" data-id="${esc(s.id)}" title="点击预览">
        <div class="seg-body">
          <h3><span>${esc(s.segmentId)}</span><span class="muted small">${fmt(s.duration)}</span></h3>
          <div class="meta">${esc(s.productId)} · ${s.inPoint.toFixed(1)}–${s.outPoint.toFixed(1)}s${s.cutMethod ? ' · ' + esc(s.cutMethod) : ''}</div>
          <div class="seg-guid seg-videoid" title="成片链接末尾的数字，作为视频 ID；点击复制"><span>视频</span><code data-act="copy-guid" data-guid="${esc(s.videoId)}">${esc(s.videoId)}</code></div>
          <div class="seg-guid" title="全局唯一 ID，点击复制完整值"><span>GUID</span><code data-act="copy-guid" data-guid="${esc(s.guid)}">${esc(shortGuid(s.guid))}</code></div>
          <div class="seg-tags">
            ${autoTags.map(t => `<span class="pill ${segTagClass(t.category)}">${esc(t.name)}</span>`).join('')}
            ${manualTags.map(t => `<span class="pill manual" style="${tagStyle(t.color)}">${esc(t.name)}<button class="pill-x" data-act="seg-untag" data-guid="${esc(s.guid)}" data-id="${esc(t.tagId)}" title="移除这个 Tag">×</button></span>`).join('')}
          </div>
          <div class="row" style="margin-top:10px">
            <button class="btn small" data-act="seg-preview" data-id="${esc(s.id)}">预览</button>
            <button class="btn small" data-act="seg-add-tag" data-guid="${esc(s.guid)}">+ Tag</button>
            <button class="btn small danger" data-act="seg-delete" data-id="${esc(s.id)}" data-guid="${esc(s.guid)}" data-label="${esc(s.segmentId)}">删除</button>
          </div>
        </div>
      </div>`;
}

/** 页签二 · 第一层：商品列表（一行一个商品，20 个/页，无缩略图） */
function productsListHtml(products) {
  const PER = 20;
  const totalPages = Math.max(1, Math.ceil(products.length / PER));
  const page = Math.min(Math.max(1, LIB_PRODUCT_PAGE), totalPages);
  LIB_PRODUCT_PAGE = page;
  const rows = products.slice((page - 1) * PER, page * PER);
  const pager = totalPages > 1 ? `<div class="row" style="margin-top:14px;gap:8px;align-items:center">
      <span class="muted small">共 ${products.length} 个商品 · 第 ${page}/${totalPages} 页</span>
      <button class="btn small" data-act="lib-page" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>← 上一页</button>
      <button class="btn small" data-act="lib-page" data-page="${page + 1}" ${page >= totalPages ? 'disabled' : ''}>下一页 →</button>
    </div>` : '';
  return `<div class="notice">按<b>商品 ID</b>浏览：一行一个商品，显示商品号、商品形容词和切片数。点「查看详情」进入该商品的 HEC 分组。</div>
    ${segPickedBar()}
    ${products.length ? `<div class="card product-table">
      <div class="pt-head"><span>商品号</span><span>商品形容词</span><span>切片数</span><span></span></div>
      ${rows.map(p => `<div class="pt-row">
        <span class="pt-id">${esc(p.productId)}</span>
        <span class="pt-adj">${p.adjective ? esc(p.adjective) : '<span class="muted">—</span>'}</span>
        <span class="pt-count">${p.segmentCount} 段</span>
        <span class="pt-act"><button class="btn small primary" data-act="lib-product" data-product="${esc(p.productId)}">查看详情 →</button></span>
      </div>`).join('')}
    </div>${pager}`
      : '<div class="empty">外置 HDD 上还没有商品目录。先去下载页下一条视频。</div>'}`;
}

/** HEC 分组里的切片行卡片：tag + 短形容词 + 一句话形容词 */
function hecSegCardHtml(s, bucket) {
  const autoTags = s.tags.filter(t => t.category !== 'manual' && t.category !== 'product');
  const manualTags = s.tags.filter(t => t.category === 'manual');
  const frameSrc = s.frameRel
    ? `/api/auto-clips/file?f=${encodeURIComponent(s.frameRel)}${s.frameVersion ? '&v=' + s.frameVersion : ''}`
    : `/api/auto-clips/file?f=${encodeURIComponent(s.clipRel)}`;
  const short = s.shortAdjective;
  return `<div class="card seg-card ${state.segBatch.has(s.guid) ? 'seg-selected' : ''}">
    ${SEG_BATCH_MODE ? `<label class="seg-check"><input type="checkbox" data-act="seg-toggle" data-guid="${esc(s.guid)}" ${state.segBatch.has(s.guid) ? 'checked' : ''}> 选中</label>` : ''}
    <img class="seg-thumb" loading="lazy" src="${frameSrc}" data-act="seg-preview" data-id="${esc(s.id)}" title="点击预览">
    <div class="seg-body">
      <h3><span>${esc(s.segmentId)}</span><span class="muted small">${fmt(s.duration)}</span></h3>
      <div class="meta">${s.inPoint.toFixed(1)}–${s.outPoint.toFixed(1)}s · ${esc(s.hecCode || '')} ${esc(s.hecName || '')}</div>
      <div class="seg-guid seg-videoid" title="成片链接末尾的数字，作为视频 ID；点击复制"><span>视频</span><code data-act="copy-guid" data-guid="${esc(s.videoId)}">${esc(s.videoId)}</code></div>
      <div class="hec-adjective">${esc(s.adjective || '（暂无描述）')}</div>
      <div class="seg-tags">
        ${short ? `<span class="pill hec" title="该切片 HEC 编码对应的字典词">${esc(short.code)} ${esc(short.name)} · ${esc(short.appeal)}</span>` : ''}
        ${autoTags.map(t => `<span class="pill ${segTagClass(t.category)}">${esc(t.name)}</span>`).join('')}
        ${manualTags.map(t => `<span class="pill manual" style="${tagStyle(t.color)}">${esc(t.name)}<button class="pill-x" data-act="seg-untag" data-guid="${esc(s.guid)}" data-id="${esc(t.tagId)}">×</button></span>`).join('')}
      </div>
      <div class="row" style="margin-top:10px">
        <button class="btn small" data-act="seg-preview" data-id="${esc(s.id)}">预览</button>
        <button class="btn small" data-act="seg-add-tag" data-guid="${esc(s.guid)}">+ Tag</button>
        <button class="btn small danger" data-act="seg-delete" data-id="${esc(s.id)}" data-guid="${esc(s.guid)}" data-label="${esc(s.segmentId)}">删除</button>
      </div>
    </div>
  </div>`;
}

/** 面包屑：商品列表 → 商品详情（全部 code）→ 切片 */
function libCrumb(code) {
  return `<div class="row" style="margin-bottom:12px">
      <button class="btn small" data-act="lib-back">← 商品列表</button>
      ${code ? `<button class="btn small" data-act="lib-back-code">← 商品详情</button>` : ''}
    </div>`;
}

/** 商品详情：一页罗列 H1..H9 / E1..E9 / C1..C9 全部 code 各几段（含 0 段） */
function productHecAllCodesHtml(productId, data) {
  const groups = data.groups || [];
  const total = data.total || 0;
  return `${libCrumb()}
    <div class="card product-detail-head">
      <h2>商品 ${esc(productId)}</h2>
      <div class="muted small">共 ${total} 段切片${data.legacyCount ? ` · ${data.legacyCount} 段未做 HEC 分类` : ''} · 下面列出全部 HEC 分类，点有段数的分类看切片</div>
    </div>
    ${segPickedBar()}
    ${groups.map(g => `<div class="card hec-code-block">
      <div class="hec-group-label">${esc(g.label)} <span class="muted small">· ${g.count} 段</span></div>
      <div class="hec-code-grid">${(g.codes || []).map(c => `
        <div class="hec-code-row ${c.count ? '' : 'hec-code-zero'}">
          <span class="hec-code-id">${esc(c.code)}</span>
          <span class="hec-code-name">${esc(c.name)}</span>
          <span class="hec-code-appeal muted small">${esc(c.appeal)}</span>
          <span class="hec-code-count">${c.count} 段</span>
          ${c.count ? `<button class="btn small" data-act="lib-code" data-bucket="${esc(g.bucket)}" data-code="${esc(c.code)}">看切片 →</button>` : '<span></span>'}
        </div>`).join('')}</div>
    </div>`).join('')}`;
}

/** 点某个具体 HEC 分类后：切片逐行罗列（支持搜索 + 按 Tag 筛选） */
function productHecSegmentsHtml(productId, bucket, code, data) {
  const name = { H: 'H · 钩子', E: 'E · 说服', C: 'C · 收口' }[bucket] || bucket;
  const short = data.shortAdjective;
  const facets = data.facets || [];
  const active = HEC_FILTER.tags;
  const chosenLabel = t => {
    const f = facets.find(x => x.key === t.category);
    return `${(f && f.label) || t.category} / ${t.value}`;
  };
  const filterBar = `<div class="card" style="margin-bottom:16px;padding:14px 16px">
    <div class="row" style="margin-bottom:12px">
      <div class="search-box"><input id="hec-search" placeholder="搜索：视频 ID / GUID / 段号 / 标签 / HEC" value="${esc(HEC_FILTER.q)}"></div>
      <button class="btn small" data-act="hec-clear">清空筛选</button>
    </div>
    ${facets.map(f => `
      <div class="facet-group">
        <b>${esc(f.label)}</b>
        <div class="facet-row">
          <button class="facet-btn ${active.some(t => t.category === f.key) ? '' : 'on'}" data-act="hec-facet" data-cat="${f.key}" data-val="" title="清除「${esc(f.label)}」分类下已选标签">全部</button>
          ${f.values.map(v => `<button class="facet-btn ${active.some(t => t.category === f.key && t.value === v.name) ? 'on' : ''}" data-act="hec-facet" data-cat="${f.key}" data-val="${esc(v.name)}">${esc(v.name)}<small>${v.n}</small></button>`).join('')}
        </div>
      </div>`).join('')}
    <div class="muted small" style="margin-top:6px">
      ${active.length ? `已选 <b>${active.length}</b> 个标签（同时符合）：${active.map(t => `<b>${esc(chosenLabel(t))}</b>`).join(' + ')} · ` : ''}
      共 <b>${data.total}</b> 段${data.rawTotal && data.rawTotal !== data.total ? ` / 原 ${data.rawTotal} 段` : ''}${HEC_FILTER.q ? ` · 搜索「${esc(HEC_FILTER.q)}」` : ''}
    </div>
  </div>`;
  const empty = data.rawTotal && data.rawTotal !== data.total
    ? '没有符合当前搜索 / Tag 条件的切片，试试清空筛选。'
    : '这个分类还没有切片。';
  return `${libCrumb(code)}
    <div class="card product-detail-head">
      <h2>商品 ${esc(productId)} · ${esc(code)} ${short ? esc(short.name) : ''}</h2>
      <div class="muted small">${esc(name)} · ${short ? esc(short.appeal) + ' · ' : ''}共 ${data.rawTotal || data.total} 段切片</div>
    </div>
    ${segPickedBar()}
    ${filterBar}
    ${data.items.length ? `<div class="grid seg-cards compact">${data.items.map(s => hecSegCardHtml(s, bucket)).join('')}</div>`
      : `<div class="empty">${empty}</div>`}`;
}

/** 商品页签入口：商品列表 → 商品详情（一页全部 code）→ 点 code 看切片 */
async function renderLibraryProducts(token) {
  const list = await api('/auto-clips/products');
  if (!SEG_ACTIVE_PRODUCT) {
    writeIfPage(libTabs() + productsListHtml(list.products), token);
    return;
  }
  const qs = new URLSearchParams();
  if (SEG_ACTIVE_CODE) {
    qs.set('bucket', SEG_ACTIVE_BUCKET); qs.set('code', SEG_ACTIVE_CODE);
    if (HEC_FILTER.q) qs.set('q', HEC_FILTER.q);
    if (HEC_FILTER.tags.length) qs.set('tags', JSON.stringify(HEC_FILTER.tags));
  }
  const hecData = await api(`/auto-clips/products/${encodeURIComponent(SEG_ACTIVE_PRODUCT)}/hec`
    + (qs.toString() ? '?' + qs.toString() : ''));
  const body = SEG_ACTIVE_CODE
    ? productHecSegmentsHtml(SEG_ACTIVE_PRODUCT, SEG_ACTIVE_BUCKET, SEG_ACTIVE_CODE, hecData)
    : productHecAllCodesHtml(SEG_ACTIVE_PRODUCT, hecData);
  writeIfPage(libTabs() + body, token);
}

async function renderLibrary(token) {
  if (SEG_TAB === 'products') return renderLibraryProducts(token);
  const qs = new URLSearchParams();
  if (SEG_FILTER.q) qs.set('q', SEG_FILTER.q);
  if (SEG_FILTER.tags.length) qs.set('tags', JSON.stringify(SEG_FILTER.tags));
  if (SEG_FILTER.product) qs.set('product', SEG_FILTER.product);
  const data = await api('/auto-clips' + (qs.toString() ? '?' + qs : ''));
  // 选中的是 Tag 库里新增、但还没打到切片上的标签 → 给出明确提示，而不是让用户以为没素材
  const unused = SEG_FILTER.tags.find(t =>
    ((data.facets.find(f => f.key === t.category)?.values.find(v => v.name === t.value)?.n) || 0) === 0);
  const chosenUnused = !!unused;
  const chosenLabel = t => {
    const f = data.facets.find(x => x.key === t.category);
    return `${(f && f.label) || t.category} / ${t.value}`;
  };

  writeIfPage(`
    ${libTabs()}
    <div class="notice">这里只显示<b>真实下载并切好 TAG 的素材</b>（来自外置 HDD 的 raw/&lt;商品ID&gt;/segments/）。每个卡片对应一个真实存在的 mp4 + 关键帧；不再显示旧的演示假数据。下载完新视频会自动出现在这里。</div>
    <div class="card" style="margin-bottom:16px;padding:14px 16px">
      <div class="row" style="margin-bottom:12px">
        <div class="search-box"><input id="seg-search" placeholder="搜索：GUID / 商品 ID / 视频 ID / 段号 / 标签 / HEC，如：长镜头、收尾、E0" value="${esc(SEG_FILTER.q)}"></div>
        <label class="row small" style="gap:6px">商品
          <select id="seg-product" style="min-width:180px"><option value="">全部商品</option>
            ${data.products.map(p => `<option value="${esc(p)}" ${SEG_FILTER.product === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}
          </select></label>
        <button class="btn small" data-act="seg-clear">清空筛选</button>
      </div>
      ${data.facets.map(f => `
        <div class="facet-group">
          <b>${esc(f.label)}</b>
          <div class="facet-row">
            <button class="facet-btn ${SEG_FILTER.tags.some(t => t.category === f.key) ? '' : 'on'}" data-act="seg-facet" data-cat="${f.key}" data-val="" title="清除「${esc(f.label)}」分类下已选标签">全部</button>
            ${f.values.map(v => `<button class="facet-btn ${SEG_FILTER.tags.some(t => t.category === f.key && t.value === v.name) ? 'on' : ''}" data-act="seg-facet" data-cat="${f.key}" data-val="${esc(v.name)}">${esc(v.name)}<small>${v.n}</small></button>`).join('')}
          </div>
        </div>`).join('')}
      <div class="muted small" style="margin-top:6px">
        ${SEG_FILTER.tags.length ? `已选 <b>${SEG_FILTER.tags.length}</b> 个标签（同时符合）：${SEG_FILTER.tags.map(t => `<b>${esc(chosenLabel(t))}</b>`).join(' + ')} · ` : ''}
        共 <b>${data.total}</b> 段${SEG_FILTER.q ? ` · 搜索「${esc(SEG_FILTER.q)}」` : ''}
        ${SEG_FILTER.tags.length ? '<button class="btn small" data-act="seg-clear-tags">清除所选标签</button>' : ''}
      </div>
    </div>
    ${data.items.length ? `<div class="grid seg-cards">${data.items.map(segCardHtml).join('')}</div>`
      : `<div class="empty">${chosenUnused
        ? `标签「${esc(unused.value)}」还没打到任何切片上。去素材库卡片点「+ Tag」给它打标后就能筛到了。`
        : '没有同时符合所有已选标签的切片。取消几个标签，或换个分类/搜索词再试。'}</div>`}`, token);

  // 搜索框监听改在 boot 里做事件委托：页签快照恢复 DOM 后不用重新绑定
}

/** 预览真实切片：从已加载结果里按 id 找条目（重新取一次保证最新） */
async function openSegPreview(id) {
  const data = await api('/auto-clips');
  const s = data.items.find(x => x.id === id);
  if (!s) return toast('切片不存在', true);
  openModal(`
    <h2>${esc(s.segmentId)} · ${esc(s.productId)}</h2>
    <div class="muted small">视频 ${esc(s.videoId)} · ${s.inPoint.toFixed(1)}–${s.outPoint.toFixed(1)}s · ${fmt(s.duration)} · 切片方式 ${esc(s.cutMethod || '—')}</div>
    <div class="seg-guid-line"><span class="muted small">切片 GUID</span><code>${esc(s.guid)}</code>
      <button class="btn small" data-act="copy-guid" data-guid="${esc(s.guid)}">复制</button></div>
    <div class="seg-guid-line"><span class="muted small">视频 ID</span><code>${esc(s.videoId)}</code>
      <button class="btn small" data-act="copy-guid" data-guid="${esc(s.videoId)}">复制</button></div>
    <video controls autoplay preload="metadata" style="width:100%;max-height:520px;margin:14px 0" src="/api/auto-clips/file?f=${encodeURIComponent(s.clipRel)}"></video>
    <div class="section-title" style="margin-top:0">这条素材的 TAG</div>
    <div class="seg-tags">${s.tags.map(t => `<span class="pill ${segTagClass(t.category)}" ${t.category === 'manual' ? `style="${tagStyle(t.color)}"` : ''}>${esc(t.name)}</span>`).join('')}</div>
    <div class="row" style="margin-top:10px"><button class="btn small" data-act="seg-add-tag" data-guid="${esc(s.guid)}">从 Tag 库添加 →</button></div>
    ${s.local_hec_tag ? `<div class="card" style="margin-top:14px">
      <div class="meta"><b>HEC 仓库引擎裁决</b> · ${esc(s.local_hec_tag.code || '')} ${esc(s.local_hec_tag.name || '')}</div>
      ${s.local_hec_tag.adjective ? `<div style="margin-top:6px">${esc(s.local_hec_tag.adjective)}</div>` : ''}
      ${s.local_hec_tag.appeal ? `<div class="muted small" style="margin-top:6px">诉求机制：${esc(s.local_hec_tag.appeal)}</div>` : ''}
      <div class="muted small" style="margin-top:6px">说服功能：${esc(s.local_hec_tag.persuasion_function || '—')} · 情绪基调：${esc(s.local_hec_tag.emotional_tone || '—')}</div>
    </div>` : ''}
  `);
}

/* ---------- ⑦ Tag 库管理（侧边栏页签） ----------
   按五个分类管理标签：每个分类都能「新增标签」，系统自动标签可「删除」（写屏蔽表，不碰 tags.json）。
   商品 ID 类已被后端屏蔽——它只是切片的固有信息，不算 Tag。 */
async function renderTagLibrary(token) {
  const data = await api('/tag-library');
  const lib = data.library || [], sys = data.system || [];
  const cats = data.categories || [];
  const q = (TAGLIB_FILTER.q || '').toLowerCase();
  const hit = n => !q || String(n).toLowerCase().includes(q);
  const byCat = new Map();
  for (const c of cats) byCat.set(c.key, []);
  for (const t of sys) {
    if (!byCat.has(t.category)) byCat.set(t.category, []);
    byCat.get(t.category).push({ ...t, source: 'system' });
  }
  for (const t of lib) {
    if (!byCat.has(t.category)) byCat.set(t.category, []);
    byCat.get(t.category).push({ name: t.name, category: t.category, count: t.refCount, source: 'custom', item: t });
  }
  const catLabel = c => (cats.find(x => x.key === c) || {}).label || c;
  const totalSys = sys.filter(t => hit(t.name)).length;
  const totalCustom = lib.filter(t => hit(t.name)).length;

  writeIfPage(`
    <div class="notice">标签按分类管理：每个分类下都能<b>新增标签</b>，新增后可在素材库给切片选用；系统自动打出的标签可点<b>删除</b>（只是不再显示和统计，不会改动原始切片文件）。<br>
      <b>商品 ID 不算 Tag</b>：它仍完整保留为切片信息（product_id、卡片商品标注、按商品 ID 浏览都在），只是不混进标签体系。</div>
    <div class="card" style="margin-bottom:16px;padding:14px 16px">
      <div class="row">
        <div class="search-box"><input id="taglib-search" placeholder="搜索 Tag 名称" value="${esc(TAGLIB_FILTER.q)}"></div>
        <button class="btn small" data-act="taglib-clear-search">清空搜索</button>
      </div>
      <div class="muted small" style="margin-top:8px">共 <b>${totalCustom}</b> 个自定义标签 · <b>${totalSys}</b> 种系统标签（已排除商品 ID 类）· 同一段切片同一个 Tag 只能加一次。</div>
    </div>
    ${[...byCat.entries()].map(([key, arr]) => {
      const shown = arr.filter(t => hit(t.name));
      return `<div class="card" style="margin-bottom:14px" data-cat-card="${esc(key)}">
        <div class="row spread" style="margin-bottom:10px">
          <div class="section-title" style="margin:0">${esc(catLabel(key))} <span class="muted small">${shown.length} 种</span></div>
          <div class="row" style="gap:6px">
            <input class="taglib-inline-name" data-cat="${esc(key)}" placeholder="新标签名称" style="max-width:180px">
            <input type="color" class="taglib-inline-color" data-cat="${esc(key)}" value="#4f8cff" title="标签颜色" style="width:42px;height:34px;padding:2px">
            <button class="btn small primary" data-act="taglib-add" data-cat="${esc(key)}">新增标签</button>
          </div>
        </div>
        ${shown.length ? `<div class="taglib-sys-row">${shown.map(t => {
          if (t.source === 'custom') {
            const it = t.item;
            return `<span class="taglib-sys-item">
              <span class="pill manual" style="${tagStyle(it.color)}">${esc(t.name)}</span><small class="muted">×${t.count}</small>
              <button class="btn small" data-act="taglib-rename" data-id="${it.id}" data-name="${esc(t.name)}">改名</button>
              <input type="color" value="${esc(safeColor(it.color) || '#4f8cff')}" data-act="taglib-color" data-id="${it.id}" title="改颜色" style="width:36px;height:28px;padding:2px">
              <button class="btn small danger" data-act="taglib-delete" data-id="${it.id}" data-name="${esc(t.name)}">删除</button>
            </span>`;
          }
          return `<span class="taglib-sys-item">
            <span class="pill ${segTagClass(t.category)}">${esc(t.name)}</span><small class="muted">×${t.count}</small>
            <button class="btn small danger" data-act="taglib-hide" data-cat="${esc(t.category)}" data-name="${esc(t.name)}">删除</button>
          </span>`;
        }).join('')}</div>` : '<div class="empty small">这个分类下还没有标签。上方输入名称点「新增标签」。</div>'}
      </div>`;
    }).join('')}
  `, token);
  // 搜索框监听走 boot 里的事件委托，页签快照恢复后仍然可用
}

/** 从 Tag 库选标签加到切片：单段（卡片 + Tag）或多段（批量模式）共用。
 *  单段时已经加过的标签会置灰禁用，后端也有主键兜底，双保险不重复添加。 */
async function openTagPicker(guids) {
  const data = await api('/tag-library');
  const lib = data.library || [];
  let applied = new Set();
  if (guids.length === 1) {
    try {
      const r = await api('/auto-clips?guid=' + encodeURIComponent(guids[0]));
      for (const it of r.items) for (const t of it.tags)
        if (t.category === 'manual' && t.tagId) applied.add(Number(t.tagId));
    } catch { /* 取不到就按未加过处理，后端仍会防重复 */ }
  }
  openModal(`
    <h2>给 ${guids.length} 段切片添加 Tag</h2>
    <div class="muted small">从 Tag 库里选，可一次选多个 Tag 加到多段。<b>已经加过的 Tag 不会重复添加</b>（后端也会拦）。</div>
    ${lib.length ? `<div class="taglib-picker" style="margin-top:14px">
      ${lib.map(t => `<button class="tag-chip ${applied.has(t.id) ? 'applied' : ''}" data-act="toggle-tag-choice" data-id="${t.id}" ${applied.has(t.id) ? 'disabled title="这段已经加过该 Tag"' : ''}>
        <span class="pill manual" style="${tagStyle(t.color)}">${esc(t.name)}</span>${applied.has(t.id) ? '<small class="muted">已加</small>' : ''}
      </button>`).join('')}</div>`
      : '<div class="empty small">Tag 库还是空的。先去「Tag 库管理」建几个。</div>'}
    <div class="divider"></div>
    <div class="row"><button class="btn primary" data-act="apply-tags" ${lib.length ? '' : 'disabled'}>添加所选 Tag</button>
      <span class="muted small" id="tagpicker-count">选了 0 个 Tag</span>
      <button class="btn small" data-act="taglib-open">去 Tag 库管理 →</button></div>
  `);
  state.modalCtx = { guids, chosen: new Set() };
}

async function openClipDetail(id) {
  const c = await api(`/clips/${id}`);
  openModal(`<h2>${esc(c.summary || c.file_key)}</h2>
    <div class="row">${licPill(c.license_status)}<span class="pill">${c.position ? POS[c.position] : '未设顺序位'}</span>
      <span class="muted small">${fmt(c.duration)} · ${c.in_point.toFixed(1)} → ${c.out_point.toFixed(1)} 秒</span></div>
    <video controls preload="metadata" style="max-height:340px;margin:14px 0" src="/api/clips/${id}/file"></video>
    <div class="muted small">来源成片：${esc(c.source_file_key || '—')} ${c.source_url ? ` · <a href="${esc(c.source_url)}" target="_blank" rel="noreferrer">原链接</a>` : ''}</div>
    <div class="tag-chips" style="margin-top:10px">${c.tags.map(t => `<span class="pill">${esc(t.name)}</span>`).join('')}</div>
    <div class="row" style="margin-top:16px"><button class="btn primary" data-act="pick" data-id="${id}">加入本次挑选</button></div>`);
}

/* ---------- ④ 汇总看板 ---------- */
async function renderDashboard(token) {
  const d = await api('/dashboard');
  const maxTag = Math.max(1, ...d.tagDistribution.map(t => t.n));
  writeIfPage(`
    <div class="grid stat-grid">
      <div class="stat"><div class="label">原始成片</div><div class="value">${d.sources}</div></div>
      <div class="stat"><div class="label">切片总数</div><div class="value">${d.clips}</div></div>
      <div class="stat"><div class="label">已入库（协作方可见）</div><div class="value" style="color:var(--ok)">${d.published}</div></div>
      <div class="stat"><div class="label">待打标</div><div class="value" style="color:var(--warn)">${d.draft + d.tagged}</div></div>
      <div class="stat"><div class="label">打标覆盖率</div><div class="value">${d.taggedCoverage}%</div></div>
      <div class="stat"><div class="label">产出成片</div><div class="value">${d.exported}</div></div>
    </div>
    <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(300px,1fr));margin-top:18px">
      <div class="card"><div class="section-title" style="margin-top:0">标签分布</div>
        ${d.tagDistribution.length ? d.tagDistribution.map(t => `<div class="bar-row"><span>${esc(t.name)}</span><div class="bar-track"><div class="bar-fill" style="width:${t.n / maxTag * 100}%"></div></div><span>${t.n}</span></div>`).join('') : '<div class="muted small">暂无标签</div>'}
      </div>
      <div class="card"><div class="section-title" style="margin-top:0">已入库切片 · 顺序位覆盖</div>
        ${d.positionDistribution.length ? d.positionDistribution.map(t => `<div class="bar-row"><span>${POS[t.position] || t.position}</span><div class="bar-track"><div class="bar-fill" style="width:${t.n / Math.max(1, d.published) * 100}%"></div></div><span>${t.n}</span></div>`).join('') : '<div class="muted small">暂无已入库切片</div>'}
        <div class="divider"></div><div class="muted small">最近产出</div>
        ${d.recentCompositions.length ? d.recentCompositions.map(c => `<div class="row spread small" style="padding:4px 0"><span>${esc(c.name)}</span><span class="muted">${c.item_count} 段 · ${c.output_file_key ? '已导出' : '配方'}</span></div>`).join('') : '<div class="muted small">还没有产出</div>'}
      </div>
      <div class="card"><div class="section-title" style="margin-top:0">复用最多的切片</div>
        ${d.topReused.length ? d.topReused.map(t => `<div class="row spread small" style="padding:5px 0"><span>${esc(t.summary || `切片 #${t.clip_id}`)}</span><span class="pill">${t.n} 次</span></div>`).join('') : '<div class="muted small">暂无复用记录</div>'}
        ${'<div class="divider"></div><button class="btn small" data-act="show-audit">查看操作日志</button>'}
      </div>
    </div>`, token);
}

/**
 * 汇总看板（真实版）：数字全部来自外置盘真实切片 tags.json 与组合台配方/导出记录。
 * 旧的「切片总数 / 已入库 / 待打标 / 打标覆盖率」读的是手动打标流程的 clip 表，
 * 在当前主流程下恒为 0，因此默认不展示；SHOW_LEGACY_DASHBOARD 可切回旧版。
 */
async function renderDashboardReal(token) {
  const d = await api('/dashboard');
  const cats = d.realTagDistribution || [];
  const positions = d.realPositionDistribution || [];
  const byProduct = d.realByProduct || [];
  const maxTag = Math.max(1, ...cats.flatMap(c => (c.values || []).map(v => v.n)));
  const maxPos = Math.max(1, ...positions.map(v => v.n));
  const maxProd = Math.max(1, ...byProduct.map(v => v.n));
  const bar = (label, n, max) => `<div class="bar-row" title="${esc(label)}"><span>${esc(label)}</span><div class="bar-track"><div class="bar-fill" style="width:${n / max * 100}%"></div></div><span>${n}</span></div>`;
  // 商品 ID 太长（19 位），单独用两行布局：ID 一行、进度条+数字一行
  const productBar = (label, n, max) => `<div class="bar-row product" title="商品 ID ${esc(label)}：${n} 段"><div class="bar-cap"><span class="bar-id">${esc(label)}</span><span class="bar-value">${n} 段</span></div><div class="bar-track"><div class="bar-fill" style="width:${n / max * 100}%"></div></div></div>`;
  const recent = d.recentCompositions || [];
  const reused = d.topReused || [];

  writeIfPage(`
    <div class="notice">数字来自<b>外置盘上真实下载并切好 TAG 的素材</b>（与素材库同源，实时扫描 <code>tags.json</code>），以及历史配方 / 导出记录。旧的手动打标流程统计已隐藏（代码保留，可一键切回）。</div>
    <div class="grid stat-grid">
      <div class="stat"><div class="label">真实切片段数</div><div class="value">${d.realSegments ?? 0}</div></div>
      <div class="stat"><div class="label">商品数</div><div class="value">${d.realProducts ?? 0}</div></div>
      <div class="stat"><div class="label">源视频数</div><div class="value">${d.realVideos ?? 0}</div></div>
      <div class="stat"><div class="label">保存的配方</div><div class="value">${d.compositions ?? 0}</div></div>
      <div class="stat"><div class="label">已导出成片</div><div class="value" style="color:var(--ok)">${d.exported ?? 0}</div></div>
    </div>
    <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(300px,1fr));margin-top:18px">
      <div class="card"><div class="section-title" style="margin-top:0">真实切片 · TAG 分布</div>
        ${cats.length ? cats.map(c => `
          <div class="muted small" style="margin:12px 0 4px"><b>${esc(c.label)}</b> · ${c.total} 次 / ${c.distinct} 种</div>
          ${(c.values || []).length ? c.values.slice(0, 4).map(v => bar(v.name, v.n, maxTag)).join('') +
            (c.values.length > 4 ? `<div class="muted small">…另有 ${c.values.length - 4} 种，去素材库按分类筛选查看</div>` : '')
            : '<div class="muted small">暂无该分类标签</div>'}`).join('')
          : '<div class="muted small">暂无真实切片，先去下载页下一条视频</div>'}
      </div>
      <div class="card"><div class="section-title" style="margin-top:0">真实切片 · 段落位置 / 各商品</div>
        <div class="muted small" style="margin-bottom:4px">段落位置</div>
        ${positions.length ? positions.map(v => bar(v.name, v.n, maxPos)).join('') : '<div class="muted small">暂无真实切片</div>'}
        <div class="divider"></div><div class="muted small" style="margin-bottom:4px">各商品片段数</div>
        ${byProduct.length ? byProduct.map(v => productBar(v.name, v.n, maxProd)).join('') : '<div class="muted small">暂无真实切片</div>'}
        <div class="divider"></div><div class="muted small">最近产出</div>
        ${recent.length ? recent.map(c => `<div class="row spread small" style="padding:4px 0"><span>${esc(c.name)}</span><span class="muted">${c.item_count} 段 · ${c.output_file_key ? '已导出' : '配方'}</span></div>`).join('') : '<div class="muted small">还没有产出</div>'}
      </div>
      <div class="card"><div class="section-title" style="margin-top:0">复用最多的切片</div>
        ${reused.length ? reused.map(t => `<div class="row spread small" style="padding:5px 0"><span>${esc(t.summary || `切片 #${t.clip_id}`)}</span><span class="pill">${t.n} 次</span></div>`).join('') : '<div class="muted small">暂无复用记录</div>'}
        <div class="divider"></div><button class="btn small" data-act="show-audit">查看操作日志</button>
      </div>
    </div>`, token);
}

/* ---------- ⑤ 组合台 ---------- */
/* ---------- ⑤ 视频生成（选商品 + 提示词 → 交给 WorkBuddy 按流程生成） ---------- */
const VG_STATE = { product: '', prompt: '', jobs: [], poller: null, ticker: null };
const FIN_STATE = { product: '' };
// 后台 AI 执行器（CodeBuddy CLI）的登录命令；网页账号登录与此无关，登录态失效时要用的是它
const VG_CLI_LOGIN = '/Users/chenrun/.workbuddy/binaries/node/platforms/darwin-arm64/versions/22.23.4-6/bin/codebuddy';

/* 任务计时：总时长（一直涨到结束）+ 当前阶段时长（换阶段清零）。
   每秒只更新时长数字，不重绘整张任务表，避免打断提示词输入。 */
function fmtDur(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  const p = n => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
}
function vgStopTicker() { if (VG_STATE.ticker) { clearInterval(VG_STATE.ticker); VG_STATE.ticker = null; } }
function vgTickDurs() {
  $$('.vg-dur').forEach(el => {
    const start = Date.parse(el.dataset.durStart);
    if (!start || Number.isNaN(start)) { el.textContent = '—'; return; }
    const end = el.dataset.durEnd ? Date.parse(el.dataset.durEnd) : Date.now();
    el.textContent = fmtDur(Math.max(0, end - start));
  });
}
function vgEnsureTicker() {
  if (VG_STATE.ticker) return;
  vgTickDurs();
  VG_STATE.ticker = setInterval(vgTickDurs, 1000);
}
/** 时长单元格：kind=total 用 startedAt(回退 createdAt)；kind=stage 用 stageStartedAt，未进阶段显示 — */
function vgDurCell(j, kind) {
  const endAttr = (j.status === 'done' || j.status === 'failed') && j.finishedAt
    ? ` data-dur-end="${esc(j.finishedAt)}"` : '';
  // 老任务无 startedAt：总时长回退到首条进度时间（真实开工点），比提交时间更准
  const firstProgress = (j.progress || []).find(p => p.at)?.at;
  const start = kind === 'total'
    ? (j.startedAt || firstProgress || j.createdAt || '')
    : (j.stageStartedAt || '');
  if (!start) return '<span class="muted">—</span>';
  return `<span class="vg-dur" data-dur-start="${esc(start)}"${endAttr}>—</span>`;
}

/* 视频生成任务进度轮询：有任务在跑时每 2.5s 拉一次，自动刷新当前页 */
function vgStopPoll() { if (VG_STATE.poller) { clearInterval(VG_STATE.poller); VG_STATE.poller = null; } }
function vgEnsurePoll() {
  if (VG_STATE.poller) return;
  VG_STATE.poller = setInterval(async () => {
    try {
      const d = await api('/videogen/jobs?limit=20');
      const jobs = d.jobs || [];
      const active = jobs.some(j => j.status === 'running');
      VG_STATE.jobs = jobs;
      // 只重绘任务表区域，避免打断提示词输入
      const box = $('#vg-jobs-box');
      if (box) { box.innerHTML = vgJobsHtml(jobs); vgTickDurs(); }
      if (!active) vgStopPoll();
    } catch { /* 轮询失败不打扰 */ }
  }, 2500);
}
function vgStageBar(j) {
  if (j.status === 'done') return '<span class="pill ok">已完成</span>';
  if (j.status === 'failed') {
    const reason = String(j.note || '未知原因').replace(/^失败：/, '');
    // 登录态失效是本次最常见的失败，给一句话修复指引；原因全文另见「详情」弹窗
    const isLogin = /登录|login|401|authentication|unauthorized/i.test(reason);
    return `<div style="min-width:180px;max-width:320px">
      <span class="pill danger">失败</span>
      <div style="color:var(--danger,#e06060);font-size:12px;margin-top:4px;line-height:1.45;word-break:break-word">${esc(reason)}</div>
      ${isLogin ? '<div style="color:var(--warn,#f2b544);font-size:11px;margin-top:3px">后台 CLI 登录已过期 · 点右侧「详情」看登录步骤</div>' : ''}
    </div>`;
  }
  if (j.status === 'running') {
    const st = j.stage || {};
    const cur = st.current || 0, total = st.total || 7;
    const pct = Math.round(cur / total * 100);
    return `<div style="min-width:150px">
      <div class="muted small" style="margin-bottom:3px">${cur ? `阶段 ${cur}/${total} · ${esc(st.label || '')}` : '正在启动…'}</div>
      <div style="height:6px;background:var(--line,#333);border-radius:4px;overflow:hidden"><div style="height:100%;width:${pct}%;background:var(--accent,#4c8bf5)"></div></div></div>`;
  }
  return '<span class="pill warn">待处理</span>';
}
function vgJobsHtml(jobs) {
  if (!jobs.length) return '<div class="empty small">还没有生成任务。</div>';
  const latestFailed = jobs.find(j => j.status === 'failed');
  const failBanner = latestFailed ? (() => {
    const reason = String(latestFailed.note || '未知原因').replace(/^失败：/, '');
    const isLogin = /登录|login|401|authentication|unauthorized/i.test(reason);
    return `<div class="notice danger-zone" style="margin-bottom:14px">
      <div style="font-weight:600;color:#ffb4b4">最近一次生成失败：${esc(reason)}</div>
      ${isLogin ? `<div style="margin-top:8px;line-height:1.7">
        原因：网页账号是正常的，但后台真正干活的 <b>CodeBuddy CLI</b> 登录态过期了。修复步骤：<br>
        ① 在「终端」里粘贴运行：<code style="background:#0008;padding:2px 7px;border-radius:4px;user-select:all">${esc(VG_CLI_LOGIN)}</code><br>
        ② 进入交互界面后输入 <code style="background:#0008;padding:2px 7px;border-radius:4px">/login</code>，按提示在浏览器完成登录；若已经登录过，先输入 <code style="background:#0008;padding:2px 7px;border-radius:4px">/logout</code> 再 <code style="background:#0008;padding:2px 7px;border-radius:4px">/login</code>。<br>
        ③ 回到本页，点失败那行的「重试」即可。
      </div>` : '<div class="muted small" style="margin-top:6px">点该行「详情」查看完整执行日志定位原因。</div>'}
    </div>`;
  })() : '';
  return `${failBanner}<div style="overflow:auto"><table><thead><tr><th>任务</th><th>商品</th><th>提示词</th><th>进度</th><th>总时长</th><th>本阶段</th><th>提交时间</th><th>最新动作</th><th>操作</th></tr></thead><tbody>
    ${jobs.map(j => `<tr>
      <td class="muted small">${esc(j.id.slice(0, 16))}</td>
      <td>${esc(j.productId)}</td>
      <td style="max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(j.prompt)}">${esc(j.prompt)}</td>
      <td>${vgStageBar(j)}</td>
      <td class="muted small" style="white-space:nowrap;font-variant-numeric:tabular-nums">${vgDurCell(j, 'total')}</td>
      <td class="muted small" style="white-space:nowrap;font-variant-numeric:tabular-nums">${vgDurCell(j, 'stage')}</td>
      <td class="muted small">${esc((j.createdAt || '').slice(0, 16).replace('T', ' '))}</td>
      <td class="muted small" style="max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(j.note || '')}">${esc(j.note || '')}</td>
      <td style="white-space:nowrap">${['failed', 'done'].includes(j.status)
        ? `<button class="btn small" data-act="vg-detail" data-id="${esc(j.id)}">详情</button> <button class="btn small" data-act="vg-retry" data-id="${esc(j.id)}">重试</button>`
        : ''}</td>
    </tr>`).join('')}
  </tbody></table></div>`;
}

async function renderVideoGen(token) {
  const [cfg, jobData] = await Promise.all([
    api('/videogen/products'),
    api('/videogen/jobs?limit=20'),
  ]);
  const products = cfg.products || [];
  VG_STATE.jobs = jobData.jobs || [];
  if (VG_STATE.product && !products.some(p => p.productId === VG_STATE.product)) { VG_STATE.product = ''; VG_STATE.productAdj = ''; }
  const picked = products.find(p => p.productId === VG_STATE.product);
  if (picked) VG_STATE.productAdj = picked.adjective || '';
  const cards = products.map(p => `
    <button class="vg-product ${VG_STATE.product === p.productId ? 'on' : ''}" data-act="vg-pick" data-product="${esc(p.productId)}" data-adj="${esc(p.adjective || '')}"
      style="display:inline-flex;align-items:center;gap:8px;padding:9px 14px;margin:0 8px 8px 0;border:1px solid ${VG_STATE.product === p.productId ? 'var(--accent,#4c8bf5)' : 'var(--line,#333)'};border-radius:8px;background:${VG_STATE.product === p.productId ? 'rgba(76,139,245,.14)' : 'transparent'};color:inherit;cursor:pointer;font-size:13px">
      <span>📦</span><span><b>${esc(p.productId)}</b>${p.adjective ? ` <span class="muted">· ${esc(p.adjective)}</span>` : ''}</span>
      ${p.outputCount ? `<span class="pill ok">成品 ${p.outputCount}</span>` : ''}
    </button>`).join('');

  const hasRunning = VG_STATE.jobs.some(j => j.status === 'running');

  writeIfPage(`
    <div class="notice">选一个商品、填好提示词，点「确定生成」<b>立即开工</b>：后台拉起 AI 会话按《Montage 主控工作流 SOP》分阶段执行（脚本→配音→4A 去字→4B 合成→4C 封面导出），下方进度会实时刷新；成片落到该商品目录下的「${esc(cfg.outputFolder || '生成视频')}」文件夹，可在「成品视频」页查看。</div>
    <div class="muted small" style="margin-top:8px">阶段：0 开工路由 → 1 切片核验 → 2 脚本选片 → 3 配音配乐 → 4A 冻结去字 → 4B 合成自检 → 4C 封面导出。4 个门禁由 AI 按 Montage 验收清单自检并写进进度。红线：单源 ≤30%、只用现成切片、音字同源（tts_lines_meta.json）。</div>
    <div class="section-title" style="margin-top:14px">选择商品</div>
    <div style="margin-bottom:6px">${cards || '<span class="muted small">还没有商品，先去素材入库。</span>'}</div>
    <div class="section-title" style="margin-top:14px">生成提示词</div>
    <textarea id="vg-prompt" rows="4" placeholder="描述要生成的视频内容，例如：用这个商品的卖点做一条 15 秒口播短视频，突出使用体验…" style="width:100%;box-sizing:border-box;font-size:14px">${esc(VG_STATE.prompt || '')}</textarea>
    <div class="row" style="margin-top:12px">
      <button class="btn primary" data-act="vg-submit">确定生成</button>
      <span class="muted small" id="vg-hint">${VG_STATE.product ? `已选商品：${esc(VG_STATE.product)}${VG_STATE.productAdj ? ` · ${esc(VG_STATE.productAdj)}` : ''}` : '请先点选一个商品，再填提示词。'}</span>
    </div>
    <div class="divider"></div>
    <div class="section-title">生成任务（最近 20 条）${hasRunning ? '<span class="pill warn" style="margin-left:8px">执行中，进度自动刷新</span>' : ''}</div>
    <div id="vg-jobs-box">${vgJobsHtml(VG_STATE.jobs)}</div>
  `, token);
  if (hasRunning) vgEnsurePoll(); else vgStopPoll();
  // 有任务就跑秒级计时（含已完成任务的冻结时长），离开页签时由导航逻辑停止
  if (VG_STATE.jobs.length) vgEnsureTicker(); else vgStopTicker();
  vgTickDurs();
}

/* ---------- ⑥ 成品视频（按商品浏览） ---------- */
async function renderFinished(token) {
  const cfg = await api('/videogen/products');
  const products = cfg.products || [];
  if (FIN_STATE.product && !products.some(p => p.productId === FIN_STATE.product)) FIN_STATE.product = '';

  if (!FIN_STATE.product) {
    const cards = products.map(p => `
      <button class="card" data-act="fin-product" data-product="${esc(p.productId)}"
        style="text-align:left;cursor:pointer;color:inherit">
        <div class="row spread"><h3>📦 ${esc(p.productId)}</h3><span class="pill ${p.outputCount ? 'ok' : 'muted'}">${p.outputCount || 0} 个成品</span></div>
        ${p.adjective ? `<div class="muted small" style="margin-top:2px">${esc(p.adjective)}</div>` : ''}
        <div class="meta">${p.latestOutputAt ? '最近生成 ' + esc(p.latestOutputAt.slice(0, 10)) : '还没有成品视频'}</div>
      </button>`).join('');
    writeIfPage(`<div class="section-title">商品列表 · 点进去看成品视频</div>
      ${cards ? `<div class="grid cards">${cards}</div>` : '<div class="empty">还没有商品，先去素材入库。</div>'}`, token);
    return;
  }

  const data = await api('/videogen/outputs?product=' + encodeURIComponent(FIN_STATE.product));
  const outs = (data.products || []).flatMap(p => p.outputs || []);
  const vid = v => `/api/videogen/file?product=${encodeURIComponent(FIN_STATE.product)}&name=${encodeURIComponent(v.name)}`;
  writeIfPage(`
    <div class="row" style="margin-bottom:14px"><button class="btn small" data-act="fin-back">← 返回商品列表</button>
      <h3 style="margin:0">📦 ${esc(FIN_STATE.product)}</h3><span class="muted small">${outs.length} 个成品视频</span></div>
    ${outs.length ? `<div class="grid cards">${outs.map(v => `
      <div class="card">
        <video controls preload="metadata" src="${vid(v)}" style="width:100%;max-height:220px;background:#000"></video>
        <div class="row spread" style="margin-top:8px"><span title="${esc(v.name)}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(v.name)}</span></div>
        <div class="meta">${(v.size / 1048576).toFixed(1)} MB · ${esc(v.mtime.slice(0, 16).replace('T', ' '))}</div>
        <div class="row" style="margin-top:10px"><button class="btn small" data-act="fin-preview" data-product="${esc(FIN_STATE.product)}" data-name="${esc(v.name)}">预览</button>
          <a class="btn small primary" href="${vid(v)}&download=1" download>下载</a></div>
      </div>`).join('')}</div>`
      : `<div class="empty">「${esc(FIN_STATE.product)}」还没有成品视频。去「视频生成」提交一个任务吧。</div>`}
  `, token);
}

async function renderCompose(token) {
  let items = [];
  for (const id of state.selected) {
    try { items.push(await api(`/clips/${id}`)); } catch { /* 下架的切片自动跳过 */ }
  }
  state.selected = items.map(i => i.id);
  writeIfPage(`
    <div class="notice">在「素材库」每张真实切片下点<b>「放到当前组合台」</b>，这里就会列出它们；拖动排序，或按顺序位自动排一版粗剪。配方只存引用，不复制文件，最后可导出成片。</div>
    <div class="row" style="margin-bottom:16px">
      <input id="compose-name" placeholder="成片名称（可留空）" style="max-width:280px">
      <button class="btn" data-act="auto-sort">按顺序位自动排</button>
      <button class="btn" data-act="clear-selection">清空挑选</button>
      <button class="btn primary" data-act="save-composition">保存配方</button>
    </div>
    ${items.length ? `<div id="compose-list">${items.map((c, i) => `
      <div class="compose-item" draggable="true" data-id="${c.id}" data-index="${i}">
        <span class="idx">${i + 1}</span><video class="thumb" muted preload="metadata" src="/api/clips/${c.id}/file"></video>
        <div class="grow"><b>${esc(c.summary || c.file_key)}</b><div class="muted small">${c.position ? POS[c.position] : '未设顺序位'} · ${fmt(c.duration)} · ${licPill(c.license_status)}</div></div>
        <button class="btn small" data-act="remove-pick" data-id="${c.id}">移除</button>
      </div>`).join('')}</div>
      <div class="row" style="margin-top:16px"><button class="btn primary" data-act="export" data-id="${state.lastComposition || ''}">${state.lastComposition ? '重新导出' : '保存并导出成片'}</button>
        <span class="muted small">导出前会统一分辨率/帧率/音频编码，再合成 mp4。</span></div>`
      : '<div class="empty">本次挑选还是空的。去「素材库」挑几段切片。</div>'}
    ${state.lastExport ? `<div class="section-title">最近导出：<a href="/api/compositions/${state.lastExport.id}/file?download=1" target="_blank">${esc(state.lastExport.name)}</a></div>
      <video controls style="max-height:300px" src="/api/compositions/${state.lastExport.id}/file"></video>` : ''}`, token);
}

/* ---------- ⑥ 我的成片 ---------- */
async function renderOutputs(token) {
  const list = await api('/compositions');
  writeIfPage(`<div class="row spread" style="margin-bottom:14px"><span class="muted small">共 ${list.length} 条配方 / 产出</span></div>
    ${list.length ? `<div class="grid cards">${list.map(c => `
      <div class="card"><div class="row spread"><h3>${esc(c.name)}</h3><span class="pill ${c.output_file_key ? 'ok' : 'warn'}">${c.output_file_key ? '已导出' : '仅配方'}</span></div>
        <div class="meta">${c.created_at} · ${esc(c.created_by)} · ${licPill(c.license_status)}</div>
        <div class="row" style="margin-top:12px"><button class="btn small" data-act="recipe" data-id="${c.id}">查看配方 / 反查来源</button>
          ${c.output_file_key ? `<a class="btn small" href="/api/compositions/${c.id}/file" target="_blank">预览</a>
            <a class="btn small primary" href="/api/compositions/${c.id}/file?download=1" download>下载</a>` : ''}</div>
      </div>`).join('')}</div>` : '<div class="empty">还没有历史产出。历史配方由旧组合台导出（底层功能保留）。</div>'}`, token);
}
async function openRecipe(id) {
  const r = await api(`/compositions/${id}/recipe`);
  openModal(`<h2>${esc(r.name)}</h2><div class="muted small">配方：${r.items.length} 段 · ${licPill(r.license_status)}</div>
    ${r.output_file_key ? `<video controls style="max-height:280px;margin:14px 0" src="/api/compositions/${id}/file"></video>` : ''}
    <table><thead><tr><th>顺序</th><th>切片</th><th>来自成片</th><th>授权</th></tr></thead><tbody>
      ${r.items.map((it, i) => `<tr><td>${i + 1}</td><td>${esc(it.summary || `#${it.clip_id}`)}<div class="muted small">${POS[it.position] || '—'} · ${fmt(it.duration)}</div></td>
        <td>${esc(it.source_file_key || '—')}</td><td>${licPill(it.license_status)}</td></tr>`).join('')}
    </tbody></table>`);
}

/* ---------- 系统管理（仅超级管理员） ---------- */
async function openAdmin() {
  try {
    const [users, pv] = await Promise.all([api('/admin/users'), api('/admin/purge/preview')]);
    const tf = pv.tables, ff = pv.files;
    openModal(`
      <h2>系统管理 · 超级管理员</h2>
      <div class="section-title" style="margin-top:16px">注册账号（共 ${users.length}）</div>
      <table><thead><tr><th>账号</th><th>昵称</th><th>角色</th><th>来源</th><th>最近登录</th></tr></thead><tbody>
        ${users.map(u => `<tr><td>${esc(u.id)}</td><td>${esc(u.name)}</td><td>${u.role === 'admin' ? '超级管理员' : '注册账号'}</td>
          <td>${u.source === 'seed' ? '内置' : '注册'}</td><td>${esc(u.last_login_at || '—')}</td></tr>`).join('')}
      </tbody></table>
      <div class="divider"></div>
      <div class="notice danger-zone"><b style="color:#ff7b7b">危险区域 · 一键清仓</b>
        <div class="muted small" style="margin-top:6px">将永久删除全部素材的数据库记录与硬盘文件，<b>不可恢复</b>。下载引擎状态（<code>.data</code>）与账号、操作日志保留。</div>
        <div class="muted small" style="margin-top:8px">
          素材记录：成片 ${tf.source_video} · 切片 ${tf.clip} · 配方 ${tf.composition} · 标签 ${tf.tags}<br>
          硬盘文件：raw ${ff.raw} 个 · clips ${ff.clips} 个 · output ${ff.output} 个<br>
          Tag 库 ${tf.tag_library} 个标签定义会<b>保留</b>，切片上的打标关联 ${tf.segment_tag} 条会清空
        </div>
        <div class="row" style="margin-top:12px">
          <input id="purge-confirm" placeholder="输入 CLEAR-ALL 确认" style="max-width:220px">
          <button class="btn danger" data-act="do-purge">确认清仓</button>
        </div>
      </div>`);
  } catch (e) { showError(e); }
}

/* ---------- 操作分发 ---------- */
async function onClick(e) {
  const nav = e.target.closest('[data-page]');
  if (nav) return goto(nav.dataset.page);
  const act = e.target.closest('[data-act]');
  if (!act) return;
  const a = act.dataset.act, id = act.dataset.id;
  try {
    switch (a) {
      /* ---- 视频生成 / 成品视频 ---- */
      case 'vg-pick': {
        VG_STATE.product = act.dataset.product;
        VG_STATE.productAdj = act.dataset.adj || '';
        const hint = $('#vg-hint'); if (hint) hint.textContent = `已选商品：${VG_STATE.product}${VG_STATE.productAdj ? ` · ${VG_STATE.productAdj}` : ''}`;
        $$('[data-act="vg-pick"]').forEach(b => {
          const on = b.dataset.product === VG_STATE.product;
          b.classList.toggle('on', on);
          b.style.borderColor = on ? 'var(--accent,#4c8bf5)' : 'var(--line,#333)';
          b.style.background = on ? 'rgba(76,139,245,.14)' : 'transparent';
        });
        break;
      }
      case 'vg-submit': {
        const prompt = ($('#vg-prompt')?.value || '').trim();
        VG_STATE.prompt = prompt;
        if (!VG_STATE.product) return toast('请先点选一个商品', true);
        if (!prompt) return toast('请填生成提示词', true);
        const r = await api('/videogen/jobs', { method: 'POST', body: { productId: VG_STATE.product, prompt } });
        toast('已开工：后台 AI 正在按 SOP 生成，进度见下方任务表');
        vgEnsurePoll();
        await renderVideoGen(); break;
      }
      case 'vg-retry': {
        await api(`/videogen/jobs/${encodeURIComponent(id)}/retry`, { method: 'POST' });
        toast('已重新开工');
        vgEnsurePoll();
        await renderVideoGen(); break;
      }
      case 'vg-detail': {
        const [jd, lg] = await Promise.all([
          api(`/videogen/jobs/${encodeURIComponent(id)}`),
          api(`/videogen/jobs/${encodeURIComponent(id)}/log?tail=60`),
        ]);
        const j = jd.job || {};
        const reason = String(j.note || '无').replace(/^失败：/, '');
        const isLogin = /登录|login|401|authentication|unauthorized/i.test(reason);
        const lines = (lg.lines || []).map(l => {
          const kind = l.kind || '';
          const text = l.detail || l.text || l.event || l.raw || '';
          const color = kind === 'failed' || l.isError ? '#ff9d9d' : (kind === 'exit' ? '#f4c66c' : '#b8c6da');
          return `<div style="margin:2px 0;color:${color};white-space:pre-wrap;word-break:break-word"><span class="muted small">${esc((l.t || '').slice(11, 19))}</span> <b>[${esc(kind)}]</b> ${esc(String(text).slice(0, 400))}</div>`;
        }).join('');
        openModal(`<h3 style="margin:0 0 10px;font-size:16px">任务详情 · ${esc(String(id).slice(0, 16))}</h3>
          <div class="muted small" style="margin-bottom:10px">商品 ${esc(j.productId || '')} · 状态 ${esc(j.status || '')} · ${esc((j.createdAt || '').slice(0, 16).replace('T', ' '))}</div>
          <div class="section-title">失败 / 结果原因</div>
          <div style="background:#2a1719;border:1px solid #7a3535;border-radius:8px;padding:10px 12px;color:#ffc9c9;line-height:1.6;word-break:break-word;margin-bottom:6px">${esc(reason)}</div>
          ${isLogin ? `<div class="notice" style="margin-bottom:14px;line-height:1.7">后台 CLI 登录已过期，网页账号不受影响。修复：终端运行 <code style="background:#0008;padding:2px 6px;border-radius:4px;user-select:all">${esc(VG_CLI_LOGIN)}</code> → 输入 <code style="background:#0008;padding:2px 6px;border-radius:4px">/login</code> 在浏览器完成登录（已登录则先 <code style="background:#0008;padding:2px 6px;border-radius:4px">/logout</code>），然后回本页点「重试」。</div>` : ''}
          <div class="section-title">执行日志（最后 ${lg.lines ? lg.lines.length : 0} 条 / 共 ${lg.totalLines || 0} 条）</div>
          <div style="background:#0d121a;border:1px solid var(--line,#333);border-radius:8px;padding:10px 12px;max-height:340px;overflow:auto;font:12px/1.6 ui-monospace,Menlo,monospace">${lines || '<div class="muted">无日志</div>'}</div>
          <div class="muted small" style="margin-top:8px">日志文件：${esc(lg.logFile || '—')}</div>`);
        break;
      }
      case 'fin-product': FIN_STATE.product = act.dataset.product; pageSnapshots.delete('finished'); await render(); break;
      case 'fin-back': FIN_STATE.product = ''; pageSnapshots.delete('finished'); await render(); break;
      case 'fin-preview': {
        // 二级弹窗播放成品，不切走当前页面；关闭时自动停播
        const product = act.dataset.product, name = act.dataset.name;
        const src = `/api/videogen/file?product=${encodeURIComponent(product)}&name=${encodeURIComponent(name)}`;
        openModal(`
          <h3 style="margin:0 40px 12px 0;font-size:15px">${esc(name)}</h3>
          <video id="fin-preview-video" controls autoplay playsinline preload="metadata"
            style="width:100%;max-height:65vh;background:#000;border-radius:8px" src="${esc(src)}"></video>
          <div class="row" style="margin-top:12px">
            <a class="btn small primary" href="${esc(src)}&download=1" download>下载</a>
            <span class="muted small">Esc 或点空白处关闭</span>
          </div>`);
        break;
      }
      /* ---- 内容库 V3（hub-contract-v3.0） ---- */
      case 'v3-mode': V3_FILTER.mode = act.dataset.mode; await renderV3Lib(); break;
      case 'v3-filter-clear':
        Object.assign(V3_FILTER, { hasFace: '', shotMethod: '', contactStage: '', sceneType: '', fillState: '', phase: '', hecCode: '', sourceVideoId: '' });
        await renderV3Lib(); break;
      case 'v3-pick-file': {
        const inp = document.createElement('input');
        inp.type = 'file'; inp.accept = '.json,application/json';
        inp.onchange = async () => {
          const f = inp.files && inp.files[0]; if (!f) return;
          V3_PAYLOAD_TEXT = await f.text();
          const ta = $('#v3-payload'); if (ta) ta.value = V3_PAYLOAD_TEXT;
          toast(`已读取 ${f.name}`);
        };
        inp.click(); break;
      }
      case 'v3-validate':
      case 'v3-import': {
        const text = ($('#v3-payload')?.value || '').trim();
        if (!text) return toast('请先粘贴或读取 v3.0 载荷 JSON', true);
        let payload, mediaFiles;
        try { payload = JSON.parse(text); } catch (e) { return toast(`JSON 解析失败：${e.message}`, true); }
        const mapText = ($('#v3-media-map')?.value || '').trim();
        V3_PAYLOAD_TEXT = text; V3_MEDIA_MAP = mapText;
        if (mapText) {
          try { mediaFiles = JSON.parse(mapText); } catch (e) { return toast(`路径映射 JSON 解析失败：${e.message}`, true); }
        }
        const resultEl = $('#v3-import-result');
        try {
          if (a === 'v3-validate') {
            const r = await api('/hub-contract/validate', { method: 'POST', body: { payload } });
            if (resultEl) resultEl.innerHTML = r.ok
              ? '<span class="pill manual">校验通过（0 错误），可导入</span>'
              : `<span class="pill biz">校验未通过（${r.errors.length} 项）</span><div style="margin-top:4px;color:var(--danger,#e5484d)">${esc(r.errors.slice(0, 10).join('；'))}</div>`;
          } else {
            const r = await api('/hub-contract/import', { method: 'POST', body: { payload, mediaFiles } });
            if (resultEl) resultEl.innerHTML = `<span class="pill manual">导入成功</span> · ${esc(r.sourceVideoId?.slice(0, 12) || '')} · rev ${esc(String(r.tagRev || '').slice(0, 10))}
              · ${r.counts?.clips || 0} 片 / ${r.counts?.visualSpans || 0} 窗 / ${r.counts?.semanticGroups || 0} 组
              · 静音 ${r.mediaVerified ? '通过' : '未通过'} <span class="muted small">${esc(r.mediaVerifyDetail || '')}</span>`;
            toast(`导入完成：${r.created ? '新版本' : '覆盖同版本'}`);
            await renderV3Lib();
          }
        } catch (err) {
          if (resultEl) resultEl.innerHTML = `<span style="color:var(--danger,#e5484d)">导入失败：${esc(err.message)}</span>`;
          throw err;
        }
        break;
      }
      /* ---- 素材入库测试 ---- */
      case 'itest-start': {
        const productId = $('#it-product').value.trim();
        const adjective = $('#it-adjective').value.trim();
        const links = $('#it-links').value.split(/\s+/).map(s => s.trim()).filter(Boolean);
        if (!productId || !links.length) return toast('请填商品 ID 和至少一个视频链接', true);
        const r = await api('/ingest-test/start', { method: 'POST', body: { productId, adjective, links } });
        ITEST.sessionId = r.sessionId; ITEST.data = null;
        toast('测试已启动，正在下载…');
        await renderIngestTest();
        itestPoll();
        break;
      }
      case 'itest-open': {
        itestStopPoll();
        ITEST.sessionId = id;
        ITEST.data = await api('/ingest-test/result/' + encodeURIComponent(id));
        const rst = $('#itest-result');
        if (rst) rst.innerHTML = itestResultHtml(ITEST.data);
        $$('[data-act="itest-open"]').forEach(b => b.classList.toggle('primary', b.dataset.id === id));
        if (['downloading','segmenting'].includes(ITEST.data.status)) itestPoll();
        break;
      }
      case 'itest-rerun': {
        const sid = act.dataset.session, vid = act.dataset.video;
        toast('正在按当前策略重切…');
        const r = await api('/ingest-test/rerun/' + encodeURIComponent(sid), { method: 'POST', body: { videoId: vid } });
        if (!r.ok) { toast('重切失败：' + (r.error || ''), true); }
        ITEST.data = await api('/ingest-test/result/' + encodeURIComponent(sid));
        const rst = $('#itest-result'); if (rst) rst.innerHTML = itestResultHtml(ITEST.data);
        if (r.ok) toast('重切完成');
        break;
      }
      case 'itest-openjson': {
        const sid = act.dataset.session, vid = act.dataset.video, file = act.dataset.file;
        const url = `/api/ingest-test/file?session=${encodeURIComponent(sid)}&video=${encodeURIComponent(vid)}&f=${encodeURIComponent(file)}`;
        window.open(url, '_blank', 'noopener');
        break;
      }
      case 'scan': {
        const r = await api('/sources/scan', { method: 'POST' });
        toast(`入库完成：新增 ${r.added}，重复 ${r.duplicates + r.skipped}`); await renderSources(); break;
      }
      case 'open-ingest': window.open(act.dataset.url, '_blank', 'noopener'); break;
      case 'source-detail': await openSource(id); break;
      case 'goto-pending': e.preventDefault(); closeModal(); await goto('pending'); break;
      case 'set-in': state.modalCtx.in = Number(state.modalCtx.video.currentTime.toFixed(1)); state.modalCtx.draw(); toast('已设入点'); break;
      case 'set-out': {
        const t = Number(state.modalCtx.video.currentTime.toFixed(1));
        if (t <= state.modalCtx.in) return toast('出点必须晚于入点', true);
        state.modalCtx.out = t; state.modalCtx.draw(); toast('已设出点'); break;
      }
      case 'do-cut': {
        const body = { sourceId: Number(id), in: state.modalCtx.in, out: state.modalCtx.out, reencode: $('#reencode').checked };
        const c = await api('/clips/cut', { method: 'POST', body });
        toast(`已裁出切片 ${c.file_key}`); closeModal(); await render(); break;
      }
      case 'save-meta': {
        await api(`/sources/${id}/meta`, { method: 'POST', body: {
          originalUrl: $('#src-url').value, platform: $('#src-platform').value,
          collector: $('#src-collector').value, licenseStatus: $('#src-license').value } });
        toast('来源登记已保存'); await openSource(id); break;
      }
      case 'add-tag': {
        const name = $('#new-tag').value.trim();
        if (!name) return toast('请输入词', true);
        await api('/tags', { method: 'POST', body: { groupId: state.tags.find(g => g.kind === 'topic').id, name } });
        state.tags = await api('/tags'); toast('词表已更新'); await renderPending(); break;
      }
      case 'tag-clip': await openTagging(id); break;
      case 'toggle-topic': {
        const tid = Number(id);
        state.modalCtx.tags.has(tid) ? state.modalCtx.tags.delete(tid) : state.modalCtx.tags.add(tid);
        act.classList.toggle('on'); break;
      }
      case 'set-pos': {
        state.modalCtx.pos = act.dataset.pos;
        $$('.pos-btn').forEach(b => b.classList.toggle('on', b === act)); break;
      }
      case 'save-tags-only': case 'save-and-publish': {
        const body = { add: [...state.modalCtx.tags], remove: [], summary: $('#tag-summary').value.trim(), position: state.modalCtx.pos };
        await api(`/clips/${id}/tags`, { method: 'PATCH', body });
        if (a === 'save-and-publish') {
          try { await api(`/clips/${id}/publish`, { method: 'POST' }); toast('已入库，协作方现在可以看到了'); }
          catch (err) { $('#tag-error').textContent = err.message; return; }
        } else toast('已保存');
        closeModal(); await render(); break;
      }
      case 'clip-detail': await openClipDetail(id); break;
      case 'pick': {
        const n = Number(id);
        if (state.selected.includes(n)) state.selected = state.selected.filter(x => x !== n);
        else state.selected.push(n);
        toast(state.selected.includes(n) ? '已加入本次挑选' : '已移出挑选');
        hint(`本次挑选：${state.selected.length} 段`);
        if (!$('#modal').classList.contains('hidden')) { closeModal(); await renderLibrary(); }
        else act.textContent = state.selected.includes(n) ? '✓ 已加入' : '加入本次挑选';
        break;
      }
      case 'clear-filters': state.modalCtx.filters = { tag: '', position: '', license: '' }; await renderLibrary(); break;
      case 'lib-page': LIB_PRODUCT_PAGE = Number(act.dataset.page) || 1; await renderLibrary(); break;
      case 'lib-tab': SEG_TAB = 'products'; SEG_ACTIVE_PRODUCT = null; SEG_ACTIVE_BUCKET = null; SEG_ACTIVE_CODE = null; HEC_FILTER.q = ''; HEC_FILTER.tags = []; await renderLibrary(); break;
      case 'lib-product': SEG_ACTIVE_PRODUCT = act.dataset.product; SEG_ACTIVE_BUCKET = null; SEG_ACTIVE_CODE = null; HEC_FILTER.q = ''; HEC_FILTER.tags = []; await renderLibrary(); break;
      case 'lib-code': SEG_ACTIVE_BUCKET = act.dataset.bucket; SEG_ACTIVE_CODE = act.dataset.code; HEC_FILTER.q = ''; HEC_FILTER.tags = []; await renderLibrary(); break;
      case 'lib-back-code': SEG_ACTIVE_BUCKET = null; SEG_ACTIVE_CODE = null; HEC_FILTER.q = ''; HEC_FILTER.tags = []; await renderLibrary(); break;
      case 'lib-back': SEG_ACTIVE_PRODUCT = null; SEG_ACTIVE_BUCKET = null; SEG_ACTIVE_CODE = null; HEC_FILTER.q = ''; HEC_FILTER.tags = []; await renderLibrary(); break;
      case 'seg-facet': {
        const cat = act.dataset.cat, val = act.dataset.val;
        if (!val) {
          // 点「全部」→ 只清掉该分类下的已选标签，其他分类保留
          SEG_FILTER.tags = SEG_FILTER.tags.filter(t => t.category !== cat);
        } else {
          // 多选 toggle：再点一次同一个标签 → 取消它
          const i = SEG_FILTER.tags.findIndex(t => t.category === cat && t.value === val);
          if (i >= 0) SEG_FILTER.tags.splice(i, 1);
          else SEG_FILTER.tags.push({ category: cat, value: val });
        }
        await renderLibrary(); break;
      }
      case 'seg-clear-tags': SEG_FILTER.tags = []; await renderLibrary(); break;
      case 'seg-clear': SEG_FILTER.q = ''; SEG_FILTER.tags = []; SEG_FILTER.product = ''; await renderLibrary(); break;
      case 'hec-facet': {
        const cat = act.dataset.cat, val = act.dataset.val;
        if (!val) {
          HEC_FILTER.tags = HEC_FILTER.tags.filter(t => t.category !== cat);
        } else {
          const i = HEC_FILTER.tags.findIndex(t => t.category === cat && t.value === val);
          if (i >= 0) HEC_FILTER.tags.splice(i, 1);
          else HEC_FILTER.tags.push({ category: cat, value: val });
        }
        await renderLibrary(); break;
      }
      case 'hec-clear': HEC_FILTER.q = ''; HEC_FILTER.tags = []; await renderLibrary(); break;
      case 'seg-preview': await openSegPreview(act.dataset.id); break;
      case 'copy-guid': {
        const g = act.dataset.guid || '';
        const ok = g ? await copyText(g) : false;
        toast(ok ? `已复制：${g}` : '复制失败，请手动选中复制', !ok);
        break;
      }
      case 'seg-promote': {
        const sid = act.dataset.id;
        const r = await api('/auto-clips/promote', { method: 'POST', body: { id: sid } });
        const cid = Number(r.clipId);
        state.promoted.set(sid, cid);
        if (!state.selected.some(x => Number(x) === cid)) state.selected.push(cid);
        toast(`已放到当前组合台，本次共 ${state.selected.length} 段`);
        hint(`本次挑选：${state.selected.length} 段`);
        act.textContent = '✓ 已加入组合台';
        const cnt = $('#seg-picked-count'); if (cnt) cnt.textContent = String(state.selected.length);
        break;
      }
      /* ---- 素材库：从 Tag 库加 Tag / 多选批量 / 移除 ---- */
      case 'seg-batch-mode': SEG_BATCH_MODE = !SEG_BATCH_MODE; if (!SEG_BATCH_MODE) state.segBatch.clear(); await renderLibrary(); break;
      case 'seg-toggle': {
        const g = act.dataset.guid;
        act.checked ? state.segBatch.add(g) : state.segBatch.delete(g);
        const card = act.closest('.seg-card'); if (card) card.classList.toggle('seg-selected', act.checked);
        const c = $('#seg-batch-count'); if (c) c.textContent = String(state.segBatch.size);
        break;
      }
      case 'seg-batch-clear': state.segBatch.clear(); await renderLibrary(); break;
      case 'seg-batch-apply': {
        const gs = [...state.segBatch];
        if (!gs.length) return toast('先在卡片上勾选切片', true);
        await openTagPicker(gs); break;
      }
      case 'seg-add-tag': await openTagPicker([act.dataset.guid]); break;
      case 'seg-delete': {
        const sid = act.dataset.id;
        const label = act.dataset.label || sid;
        if (!window.confirm(`删除切片 ${label}？\n\n会从素材库移除，切片文件和关键帧移到外置盘回收站（可恢复）；组合台引用与打标关联一并清除。`)) break;
        const r = await api('/auto-clips/delete', { method: 'POST', body: { id: sid, confirm: 'DELETE' } });
        state.selected = state.selected.filter(cid => cid !== Number(r.clipId));
        state.promoted.delete(sid);
        state.segBatch.delete(act.dataset.guid || '');
        toast(`已删除 ${label}，文件在回收站：${r.trashDir || 'raw/.trash'}`);
        await renderLibrary(); break;
      }
      case 'seg-untag': {
        await api('/tag-library/apply', { method: 'POST', body: { guids: [act.dataset.guid], tagIds: [Number(id)], mode: 'remove' } });
        toast('已移除该 Tag'); await render(); break;
      }
      case 'toggle-tag-choice': {
        const tid = Number(id);
        state.modalCtx.chosen.has(tid) ? state.modalCtx.chosen.delete(tid) : state.modalCtx.chosen.add(tid);
        act.classList.toggle('on');
        const c = $('#tagpicker-count'); if (c) c.textContent = `选了 ${state.modalCtx.chosen.size} 个 Tag`;
        break;
      }
      case 'apply-tags': {
        const ids = [...(state.modalCtx.chosen || [])];
        if (!ids.length) return toast('先选至少一个 Tag', true);
        const r = await api('/tag-library/apply', { method: 'POST', body: { guids: state.modalCtx.guids, tagIds: ids, mode: 'add' } });
        closeModal();
        toast(`已给 ${r.segments} 段添加：新增 ${r.added} 条，跳过重复 ${r.skipped} 条`);
        await render(); break;
      }
      /* ---- Tag 库管理 ---- */
      case 'taglib-add': {
        const cat = act.dataset.cat || 'manual';
        const card = act.closest('[data-cat-card]');
        const name = (card?.querySelector('.taglib-inline-name')?.value || '').trim();
        const color = card?.querySelector('.taglib-inline-color')?.value || '#4f8cff';
        if (!name) return toast('请输入标签名称', true);
        await api('/tag-library', { method: 'POST', body: { name, color, category: cat } });
        toast(`标签「${name}」已新增`); await render(); break;
      }
      case 'taglib-hide': {
        const { cat, name } = act.dataset;
        if (!window.confirm(`删除标签「${name}」？它将不再显示、筛选和统计；原始切片文件不会改动。`)) break;
        const r = await api('/tag-library/system/hide', { method: 'POST', body: { category: cat, name } });
        toast(`已删除「${name}」，影响 ${r.affectedSegments} 段`); await render(); break;
      }
      case 'taglib-rename': {
        const cur = act.dataset.name;
        const n = window.prompt('输入新的 Tag 名称', cur);
        if (n == null) break;
        const name = n.trim();
        if (!name || name === cur) break;
        await api(`/tag-library/${id}`, { method: 'PATCH', body: { name } });
        toast('Tag 已改名'); await render(); break;
      }
      case 'taglib-delete': {
        if (!window.confirm(`删除 Tag「${act.dataset.name}」？会同时从所有切片上移除这个 Tag。`)) break;
        const r = await api(`/tag-library/${id}`, { method: 'DELETE' });
        toast(`已删除，移除 ${r.removedRefs} 处引用`); await render(); break;
      }
      case 'taglib-clear-search': TAGLIB_FILTER.q = ''; await render(); break;
      case 'taglib-open': closeModal(); await goto('taglib'); break;
      case 'taglib-color': break; // 改色由 onChange 的 change 事件处理，click 忽略
      case 'show-audit': {
        const logs = await api('/audit?limit=50');
        openModal(`<h2>操作日志</h2><table><thead><tr><th>时间</th><th>谁</th><th>动作</th><th>对象</th></tr></thead><tbody>
          ${logs.map(l => `<tr><td>${esc(l.created_at)}</td><td>${esc(l.actor)}</td><td>${esc(l.action)}</td><td>${esc(l.target_type)} #${l.target_id || ''}</td></tr>`).join('')}
          </tbody></table>`); break;
      }
      case 'auto-sort': {
        const order = Object.fromEntries(POS_ORDER.map((p, i) => [p, i]));
        const clips = await Promise.all(state.selected.map(i => api(`/clips/${i}`)));
        state.selected = clips.sort((x, y) => (order[x.position] ?? 99) - (order[y.position] ?? 99)).map(c => c.id);
        toast('已按 开场→收尾 排序，可继续拖动微调'); await renderCompose(); break;
      }
      case 'clear-selection': state.selected = []; state.promoted.clear(); state.lastComposition = null; await renderCompose(); break;
      case 'remove-pick': {
        state.selected = state.selected.filter(x => Number(x) !== Number(id));
        for (const [sid, cid] of state.promoted) if (Number(cid) === Number(id)) state.promoted.delete(sid);
        await renderCompose(); break;
      }
      case 'save-composition': {
        if (!state.selected.length) return toast('先挑几段切片', true);
        const r = await api('/compositions', { method: 'POST', body: { name: $('#compose-name')?.value || '', items: state.selected.map(clipId => ({ clipId })) } });
        state.lastComposition = r.id; toast(`配方已保存 #${r.id}`); await renderCompose(); break;
      }
      case 'export': {
        let cid = id || state.lastComposition;
        if (!cid) {
          if (!state.selected.length) return toast('先挑几段切片', true);
          const r = await api('/compositions', { method: 'POST', body: { name: $('#compose-name')?.value || '', items: state.selected.map(clipId => ({ clipId })) } });
          cid = r.id; state.lastComposition = r.id;
        }
        toast('正在合成，长片可能需要几十秒…');
        const r = await api(`/compositions/${cid}/export`, { method: 'POST' });
        state.lastExport = r; toast('成片已导出，可在「我的成片」查看'); await renderCompose(); break;
      }
      case 'recipe': await openRecipe(id); break;
      case 'do-purge': {
        const confirm = $('#purge-confirm')?.value || '';
        if (confirm !== 'CLEAR-ALL') return toast('请输入 CLEAR-ALL 才能清仓', true);
        if (!window.confirm('最后确认：永久删除全部素材记录与硬盘文件？此操作不可恢复。')) break;
        const r = await api('/admin/purge', { method: 'POST', body: { confirm } });
        closeModal();
        toast(`清仓完成：删除 ${r.before.tables.source_video} 条成片、${r.before.tables.clip} 条切片、${r.removed.files} 个文件`);
        state.selected = []; state.promoted.clear(); state.lastComposition = null; state.lastExport = null;
        await goto('dashboard'); break;
      }
    }
  } catch (e) { showError(e); }
}
async function onChange(e) {
  const f = e.target.dataset.filter;
  if (f) { state.modalCtx.filters[f] = e.target.value; renderLibrary(); }
  const v3 = e.target.dataset.v3;
  if (v3) {
    V3_FILTER[v3] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    await renderV3Lib();
  }
  if (e.target.id === 'seg-product') { SEG_FILTER.product = e.target.value; renderLibrary(); }
  // Tag 库卡片上的取色器：change（选定颜色）才提交，click 不处理
  if (e.target.dataset.act === 'taglib-color') {
    try {
      await api(`/tag-library/${e.target.dataset.id}`, { method: 'PATCH', body: { color: e.target.value } });
      toast('颜色已更新'); await renderTagLibrary();
    } catch (err) { showError(err); }
  }
}
function onDragStart(e) {
  const item = e.target.closest('.compose-item');
  if (!item) return;
  state.dragIndex = Number(item.dataset.index);
  item.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', String(state.dragIndex));
}
function onDragOver(e) { if (e.target.closest('.compose-item')) e.preventDefault(); }
function onDrop(e) {
  const item = e.target.closest('.compose-item');
  if (!item || state.dragIndex == null) return;
  e.preventDefault();
  const to = Number(item.dataset.index);
  const [moved] = state.selected.splice(state.dragIndex, 1);
  state.selected.splice(to, 0, moved);
  state.dragIndex = null;
  renderCompose();
}

boot();
