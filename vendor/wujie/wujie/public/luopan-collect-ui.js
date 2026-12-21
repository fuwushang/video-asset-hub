/* 罗盘采集（独立版块）+ 待下载清单一键串行下载 的前端交互
   与 auto-ui.js 分开：两个版块互不干扰，接口也分别是 /api/luopan-collect/* 与 /api/drain/*。 */
(() => {
  const $ = (id) => document.getElementById(id);
  const lp = {
    probe: $('lpProbe'), target: $('lpTarget'), refresh: $('lpRefresh'),
    name: $('lpName'), count: $('lpCount'),
    mode: $('lpProductMode'), identity: $('lpIdentity'),
    start: $('lpStart'), stop: $('lpStop'),
    paste: $('lpPaste'), links: $('lpLinks'), msg: $('lpMsg'),
    logWrap: $('lpLogWrap'), log: $('lpLog'),
  };
  const dr = { start: $('drainStart'), stop: $('drainStop'), msg: $('drainMsg') };

  let lpTimer = null, lpRunning = false, drTimer = null, drRunning = false;

  const esc = (s) => String(s == null ? '' : s).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
  const hhmmss = (t) => {
    const d = new Date(t || Date.now());
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  };
  const renderLog = (el, wrap, log) => {
    if (!el || !wrap || !log || !log.length) return;
    wrap.hidden = false;
    el.innerHTML = log.map((l) => '<li><span style="color:var(--faint)">' + hhmmss(l.t) + '</span> ' + esc(l.msg) + '</li>').join('');
    el.scrollTop = el.scrollHeight;
  };
  const refreshQueue = () => { if (typeof window.refreshPending === 'function') window.refreshPending(); };

  /* ---------------- 罗盘采集 ---------------- */
  let lpTargets = [];

  function applyTarget(overwriteName) {
    if (!lp.target) return;
    const t = lpTargets.find((x) => x.target === lp.target.value);
    if (!t) return;
    if (overwriteName && t.suggestName && lp.name) lp.name.value = t.suggestName;
    if (lp.identity) {
      lp.identity.textContent = t.isHistory
        ? '历史商品「' + t.suggestName + '」→ 复用 ' + (t.historyDir || '已有文件夹') + '，不新建'
        : (t.identityReason || '未查到历史记录，将作为新增商品');
      lp.identity.style.color = t.isHistory ? 'var(--ok)' : '';
    }
    if (lp.probe) {
      lp.probe.textContent = '已选「' + (t.productName || t.productId) + '」· ' +
        (t.hasList ? '已开短视频列表' + (t.total ? '（共 ' + t.total + ' 条）' : '') : '还停在「商品概览」，需先点开「视频分析 → 短视频列表」') +
        (t.visibility === 'visible' ? ' · 已在前台' : ' · 采集时自动切到前台');
      lp.probe.style.color = t.hasList ? 'var(--ok)' : 'var(--warn)';
    }
  }

  async function probe() {
    if (!lp.probe) return;
    try {
      const d = await fetch('/api/luopan-collect/probe').then((r) => r.json());
      if (!d.ok) {
        lpTargets = [];
        if (lp.target) lp.target.replaceChildren();
        lp.probe.textContent = d.message || '未检测到罗盘页面';
        lp.probe.style.color = 'var(--err)';
        if (lp.identity) lp.identity.textContent = '未检测到罗盘商品页，无法判断商品身份';
        return;
      }
      lpTargets = d.tabs || [];
      const prev = lp.target ? lp.target.value : '';
      if (lp.target) {
        lp.target.replaceChildren(...lpTargets.map((t) => {
          const o = document.createElement('option');
          o.value = t.target;
          o.textContent = (t.productName || t.productId) +
            (t.hasList ? ' · 已开列表' + (t.total ? '(' + t.total + ')' : '') : ' · 停在商品概览') +
            (t.isHistory ? ' · 历史「' + t.suggestName + '」' : '');
          return o;
        }));
        lp.target.value = lpTargets.some((t) => t.target === prev) ? prev : (d.recommended || lpTargets[0].target);
      }
      applyTarget(lp.name ? !lp.name.value : false);
    } catch (e) {
      lp.probe.textContent = '罗盘探测失败：' + e.message;
      lp.probe.style.color = 'var(--err)';
    }
  }

  const syncPaste = () => {
    if (!lp.paste || !lp.links) return;
    lp.links.style.display = lp.paste.checked ? '' : 'none';
  };

  const setLpRunning = (on) => {
    lpRunning = on;
    if (lp.start) lp.start.disabled = on;
    if (lp.count) lp.count.disabled = on;
    if (lp.mode) lp.mode.disabled = on;
    if (lp.target) lp.target.disabled = on;
    if (lp.refresh) lp.refresh.disabled = on;
    if (lp.paste) lp.paste.disabled = on;
    if (lp.links) lp.links.disabled = on;
    if (lp.stop) lp.stop.hidden = !on;
  };

  let lastLpQueueState = '', lpDownloadName = '';
  const renderLp = (job) => {
    if (!job || !lp.msg) return;
    const s = job.stats || {};
    const parts = [];
    if (job.isHistory) parts.push('历史商品 · 复用「' + job.name + '」已有文件夹');
    else if (job.productMode === 'new') parts.push('新增商品 · 新建同名文件夹');
    if (s.target) parts.push('目标采集 ' + s.target + ' 条');
    if (s.total) parts.push('页面标称 ' + s.total + ' 条');
    if (s.rows) parts.push('采到 ' + s.rows + ' 行');
    if (s.unique) parts.push('唯一 ' + s.unique);
    if (s.excluded) parts.push('本商品历史排除 ' + s.excluded);
    if (s.added) parts.push('入队 ' + s.added);
    if (s.dir) parts.push('保存到 ' + s.dir);
    const dl = job.downloadStats;
    if (dl?.batches) parts.push('下载第 ' + dl.batches + ' 批 · 完成 ' + dl.done + ' / 失败 ' + dl.failed + ' / 已存在 ' + dl.exists);
    lp.msg.textContent = job.message + (parts.length ? ' · ' + parts.join(' · ') : '');
    lp.msg.style.color = job.state === 'failed' || dl?.failed ? 'var(--err)' : job.state === 'done' ? 'var(--ok)' : '';
    renderLog(lp.log, lp.logWrap, job.log);
    lpDownloadName = job.state === 'running' && job.stage === 'download' ? job.name : '';
    const queueState = [job.id, job.stage, s.added, dl?.batches].join('/');
    if (lastLpQueueState !== queueState && ['download', 'done', 'error'].includes(job.stage)) {
      lastLpQueueState = queueState;
      refreshQueue();
      if (!drRunning) showPlan();
    }
    if (job.state !== 'running') {
      setLpRunning(false);
      if (lpTimer) { clearInterval(lpTimer); lpTimer = null; }
      setTimeout(probe, 600);
    }
  };

  const pollLp = async () => {
    try {
      const d = await fetch('/api/luopan-collect/status').then((r) => r.json());
      if (d && d.job) renderLp(d.job);
    } catch {}
  };
  const beginLpPoll = () => {
    if (lpTimer) clearInterval(lpTimer);
    lpTimer = setInterval(pollLp, 2000);
    pollLp();
  };

  if (lp.start) lp.start.onclick = async () => {
    if (lpRunning) return;
    const name = lp.name ? lp.name.value.trim() : '';
    if (!name) {
      lp.msg.textContent = '请先填商品/tab 名（用于绑定同名保存文件夹）';
      lp.msg.style.color = 'var(--err)';
      if (lp.name) lp.name.focus();
      return;
    }
    const source = lp.paste && lp.paste.checked ? 'paste' : 'auto';
    const links = lp.links ? lp.links.value : '';
    const count = Math.max(1, Math.min(1000, Number(lp.count ? lp.count.value : 100) || 100));
    if (lp.count) lp.count.value = String(count);
    if (source === 'paste' && !links.trim()) {
      lp.msg.textContent = '勾选了粘贴兜底，请把罗盘复制的链接粘到文本框';
      lp.msg.style.color = 'var(--err)';
      return;
    }
    setLpRunning(true);
    lp.msg.style.color = '';
    lp.msg.textContent = '正在启动…';
    if (lp.logWrap) lp.logWrap.hidden = false;
    if (lp.log) lp.log.innerHTML = '';
    try {
      const r = await fetch('/api/luopan-collect/start', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, source, links, count,
          target: lp.target ? lp.target.value : '',
          productMode: lp.mode ? lp.mode.value : 'auto' }),
      });
      const d = await r.json();
      if (!r.ok) throw Error(d.error || '启动失败');
      renderLp(d);
      beginLpPoll();
    } catch (e) {
      setLpRunning(false);
      lp.msg.style.color = 'var(--err)';
      lp.msg.textContent = e.message;
    }
  };

  if (lp.stop) lp.stop.onclick = async () => {
    lp.stop.disabled = true;
    try {
      const r = await fetch('/api/luopan-collect/cancel', { method: 'POST' });
      if (r.ok) renderLp(await r.json());
    } catch {}
    lp.stop.disabled = false;
  };
  if (lp.paste) lp.paste.addEventListener('change', syncPaste);
  if (lp.target) lp.target.addEventListener('change', () => applyTarget(true));
  if (lp.refresh) lp.refresh.onclick = () => probe();

  /* ---------------- 一键串行下载 ---------------- */
  const setDrRunning = (on) => {
    drRunning = on;
    window.__wujieDrainRunning = on; // 让 index.html 的 updateStartButtons() 不会在批间隙误放开按钮
    if (dr.start) dr.start.disabled = on;
    if (dr.stop) dr.stop.hidden = !on;
  };

  const renderDr = (job) => {
    if (!job || !dr.msg) return;
    const s = job.stats || {};
    const parts = [];
    if (job.currentName) parts.push('当前「' + job.currentName + '」');
    if (s.batches) parts.push('已跑 ' + s.batches + ' 批 / 提交 ' + s.submitted + ' 条');
    if (s.done || s.failed) parts.push('完成 ' + s.done + ' / 失败 ' + s.failed);
    dr.msg.textContent = job.message + (parts.length ? ' · ' + parts.join(' · ') : '');
    dr.msg.style.color = job.state === 'failed' ? 'var(--err)' : job.state === 'done' ? 'var(--ok)' : '';
    if (job.state !== 'running') {
      setDrRunning(false);
      if (drTimer) { clearInterval(drTimer); drTimer = null; }
      refreshQueue();
      showPlan();
    }
  };

  const pollDr = async () => {
    try {
      const d = await fetch('/api/drain/status').then((r) => r.json());
      if (d && d.job) renderDr(d.job);
    } catch {}
  };
  const beginDrPoll = () => {
    if (drTimer) clearInterval(drTimer);
    drTimer = setInterval(pollDr, 2000);
    pollDr();
  };

  async function showPlan() {
    if (!dr.msg) return;
    try {
      const d = await fetch('/api/drain/plan').then((r) => r.json());
      if (!d.ok) return;
      if (!d.plan.length) {
        dr.msg.textContent = lpDownloadName
          ? '「' + lpDownloadName + '」已进入自动下载，进度见上方罗盘采集与下载。'
          : '当前没有待下载的视频';
        return;
      }
      const bad = d.plan.filter((g) => !g.dirOk).map((g) => g.name);
      dr.msg.textContent = '待下载计划（按商品顺序串行，一个品下完再切下一个）：' +
        d.plan.map((g) => g.name + ' ' + g.pending + ' 条/' + g.batches + ' 批').join(' → ') +
        '，共 ' + d.totalBatches + ' 批、每批 ' + d.batchSize + ' 条' +
        (bad.length ? '；⚠ 目录名与商品名不一致：' + bad.join('、') : '；目录均已一一对应');
    } catch {}
  }

  if (dr.start) dr.start.onclick = async () => {
    if (drRunning) return;
    setDrRunning(true);
    dr.msg.style.color = '';
    dr.msg.textContent = '正在启动一键下载…';
    try {
      const r = await fetch('/api/drain/start', { method: 'POST' });
      const d = await r.json();
      if (!r.ok) throw Error(d.error || '启动失败');
      renderDr(d);
      if (d.state === 'running') beginDrPoll();
    } catch (e) {
      setDrRunning(false);
      dr.msg.style.color = 'var(--err)';
      dr.msg.textContent = e.message;
    }
  };

  if (dr.stop) dr.stop.onclick = async () => {
    dr.stop.disabled = true;
    try { await fetch('/api/drain/cancel', { method: 'POST' }); } catch {}
    dr.stop.disabled = false;
    dr.msg.textContent = '已发出停止指令，当前批次跑完就停…';
  };

  /* ---------------- 初始化 ---------------- */
  syncPaste();
  probe();
  showPlan();
  // 打开页面时若上次任务还在跑，自动接上进度
  fetch('/api/luopan-collect/status').then((r) => r.json()).then((d) => {
    if (d && d.job) { renderLp(d.job); if (d.job.state === 'running') { setLpRunning(true); beginLpPoll(); } }
  }).catch(() => {});
  fetch('/api/drain/status').then((r) => r.json()).then((d) => {
    if (d && d.job) { renderDr(d.job); if (d.job.state === 'running') { setDrRunning(true); beginDrPoll(); } }
  }).catch(() => {});
})();
