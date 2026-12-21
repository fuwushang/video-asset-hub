(() => {
  const get = (id) => document.getElementById(id);
  const input = get('autoQuery'), countEl = get('autoCount'), nameEl = get('autoName'),
    start = get('autoStart'), stop = get('autoStop'), msg = get('autoMsg'),
    logWrap = get('autoLogWrap'), logEl = get('autoLog'),
    pasteEl = get('autoPaste'), linksEl = get('autoLinks'), budgetEl = get('autoBudget');
  if (!input || !start) return;

  const STAGE = { resolve: '找商品', collect: '取链接', import: '入队', download: '下载', done: '完成', error: '失败' };
  let timer = null, running = false;

  try {
    const last = localStorage.getItem('wujie-auto-query');
    if (last && !input.value) input.value = last;
    const lastN = localStorage.getItem('wujie-auto-count');
    if (lastN) countEl.value = lastN;
    const lastName = localStorage.getItem('wujie-auto-name');
    if (lastName && nameEl && !nameEl.value) nameEl.value = lastName;
    const lastLinks = localStorage.getItem('wujie-auto-links');
    if (lastLinks && linksEl && !linksEl.value) linksEl.value = lastLinks;
  } catch {}

  // 两种来源互斥：粘贴链接是主路径（0 请求）；取消勾选才启用 CDP 自动采集
  const syncSource = () => {
    if (!pasteEl || !linksEl) return;
    const paste = pasteEl.checked;
    linksEl.style.display = paste ? '' : 'none';
    input.disabled = running || paste;
    countEl.disabled = running || paste;
    if (nameEl) nameEl.disabled = running;
  };

  const setRunning = (on) => {
    running = on;
    start.disabled = on;
    if (pasteEl) pasteEl.disabled = on;
    if (linksEl) linksEl.disabled = on;
    syncSource();
    stop.hidden = !on;
  };

  const render = (job) => {
    if (!job) return;
    const s = job.stats || {};
    const parts = [];
    if (s.productName) parts.push(`商品：${s.productName}`);
    if (s.productId) parts.push(`ID ${s.productId}`);
    if (s.total) parts.push(`百应 ${s.total} 条，已核对 ${s.verified || 0} 条`);
    if (s.collected) parts.push(`采到 ${s.collected}`);
    if (s.added) parts.push(`入队 ${s.added}`);
    if (s.source) parts.push(s.source === 'paste' ? '粘贴链接 · 0 请求' : '自动采集');
    if (s.done || s.failed) parts.push(`下载完成 ${s.done} / 失败 ${s.failed}`);
    const head = `[${STAGE[job.stage] || job.stage}] `;
    msg.textContent = head + (job.message || '') + (parts.length ? ' · ' + parts.join(' · ') : '');
    msg.style.color = job.state === 'failed' || s.failed || s.incomplete ? 'var(--err)' : job.state === 'done' ? 'var(--ok)' : '';

    if (job.log && job.log.length) {
      logWrap.hidden = false;
      logEl.innerHTML = job.log.map((l) => {
        const d = new Date(l.t);
        const hh = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
        return `<li><span style="color:var(--faint)">${hh}</span> ${String(l.msg).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</li>`;
      }).join('');
      logEl.scrollTop = logEl.scrollHeight;
    }

    if (job.state !== 'running') {
      setRunning(false);
      if (timer) { clearInterval(timer); timer = null; }
      if (typeof window.refreshPending === 'function') window.refreshPending();
      setTimeout(() => { if (typeof window.init === 'function') window.init(); }, 800);
    }
  };

  // 只读本地接口，展示当天访问预算与锁死状态；锁死时把用户导向 0 请求的粘贴通道
  const pollBudget = async () => {
    if (!budgetEl) return;
    try {
      const r = await fetch('/api/auto/budget');
      const d = await r.json();
      if (!d || !d.data) return;
      const x = d.data;
      if (x.blocked) {
        budgetEl.textContent = `百应已锁定：${x.blockedReason || '风控信号'} · ${new Date(x.blockedUntil).toLocaleString('zh-CN')} 自动解除，请用粘贴链接`;
        budgetEl.style.color = 'var(--err)';
        if (pasteEl && !pasteEl.checked && !running) { pasteEl.checked = true; syncSource(); }
      } else {
        budgetEl.textContent = `今日百应访问 ${x.reads}/${x.limits.maxReadsPerDay}，剩余 ${x.remaining}；单次最多 ${x.limits.maxPagesPerTask} 页 / ${x.limits.maxCount} 条`;
        budgetEl.style.color = '';
      }
    } catch {}
  };

  const poll = async () => {
    try {
      const r = await fetch('/api/auto/status');
      const d = await r.json();
      if (d && d.job) render(d.job);
    } catch {}
    pollBudget();
  };

  const beginPolling = () => {
    if (timer) clearInterval(timer);
    timer = setInterval(poll, 2000);
    poll();
  };

  start.onclick = async () => {
    if (running) return;
    const source = pasteEl && pasteEl.checked ? 'paste' : 'cdp';
    const query = input.value.trim();
    const count = Math.max(1, Math.min(source === 'paste' ? 300 : 100, Number(countEl.value) || 100));
    const name = nameEl ? nameEl.value.trim() : '';
    const links = linksEl ? linksEl.value : '';
    if (source === 'paste' && !links.trim()) { msg.style.color = 'var(--err)'; msg.textContent = '请粘贴视频链接'; linksEl.focus(); return; }
    if (source === 'paste' && !name) { msg.style.color = 'var(--err)'; msg.textContent = '请填 tab 名，用于绑定同名保存目录'; if (nameEl) nameEl.focus(); return; }
    if (source === 'cdp' && !query) { msg.textContent = '请填商品名称、商品ID 或百应链接'; input.focus(); return; }
    setRunning(true);
    msg.style.color = '';
    msg.textContent = '正在启动…';
    logWrap.hidden = false;
    logEl.innerHTML = '';
    try {
      const r = await fetch('/api/auto/start', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, count, name, source, links }),
      });
      const d = await r.json();
      if (!r.ok) throw Error(d.error || '启动失败');
      try {
        localStorage.setItem('wujie-auto-query', query);
        localStorage.setItem('wujie-auto-count', String(count));
        if (name) localStorage.setItem('wujie-auto-name', name);
        if (source === 'paste') localStorage.setItem('wujie-auto-links', links);
      } catch {}
      render(d);
      pollBudget();
      beginPolling();
    } catch (e) {
      setRunning(false);
      msg.style.color = 'var(--err)';
      msg.textContent = e.message;
      pollBudget();
    }
  };

  stop.onclick = async () => {
    stop.disabled = true;
    try { await fetch('/api/auto/cancel', { method: 'POST' }); } catch {}
    stop.disabled = false;
    msg.textContent = '已发出停止指令，当前批次跑完就停…';
  };

  if (pasteEl) pasteEl.addEventListener('change', syncSource);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') start.click(); });
  syncSource();
  pollBudget();

  // 打开页面时若上次任务还在跑，自动接上进度
  fetch('/api/auto/status').then((r) => r.json()).then((d) => {
    if (d && d.job) {
      render(d.job);
      if (d.job.state === 'running') { setRunning(true); beginPolling(); }
    }
  }).catch(() => {});
})();
