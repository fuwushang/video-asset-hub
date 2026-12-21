(() => {
  const get = id => document.getElementById(id);
  const input = get('luopanProduct'), button = get('luopanFetch'), message = get('luopanMessage');
  let progress = null, busy = false;
  const bridge = (type, options, timeout = 180000) => new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const finish = () => { clearTimeout(timer); window.removeEventListener('message', listener); };
    const listener = event => {
      if (event.source !== window || event.origin !== location.origin || event.data?.source !== 'wujie-bridge' || event.data.requestId !== requestId) return;
      finish(); event.data.error ? reject(Error(event.data.error)) : resolve(event.data);
    };
    const timer = setTimeout(() => { finish(); reject(Error(type === 'PING' ? '请先连接「无界视频 · 罗盘连接」扩展' : '罗盘响应超时，进度未前移，请重试')); }, timeout);
    window.addEventListener('message', listener);
    window.postMessage({ source: 'wujie-page', type, requestId, options }, location.origin);
  });
  const api = async (route, data) => {
    const response = await fetch('/api/luopan/' + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const result = await response.json(); if (!response.ok) throw Error(result.error); return result;
  };
  const fill = items => {
    get('links').value = items.map(item => item.url).join('\n');
    get('links').oninput?.();
    get('links').dispatchEvent(new Event('input', { bubbles: true }));
  };
  const show = () => {
    button.textContent = progress?.count ? '获取下一批20条' : '获取20条并填入';
    get('luopanRestore').hidden = !progress?.lastBatch?.length;
  };
  const status = async () => {
    if (!/^\d{16,22}$/.test(input.value.trim()) || busy) return;
    const productId = input.value.trim();
    try {
      const response = await fetch('/api/luopan/status?productId=' + productId);
      const result = await response.json();
      if (input.value.trim() !== productId) return;
      if (!response.ok) throw Error(result.error);
      progress = result; show();
      if (result.count) message.textContent = `已获取 ${result.count} 条 · ${result.beginDate.slice(0, 10)} 至 ${result.endDate.slice(0, 10)} · 支付金额降序` + (result.exhausted ? ' · 已到榜单末尾' : '');
    } catch (e) { message.textContent = e.message; }
  };
  try { input.value = localStorage.getItem('wujie-luopan-product') || ''; } catch {}
  input.addEventListener('change', () => { progress = null; show(); status(); });
  input.addEventListener('keydown', event => { if (event.key === 'Enter') button.click(); });
  get('luopanRestore').onclick = () => { fill(progress.lastBatch); message.textContent = '已恢复上一批链接，可继续下载或重试。'; };
  button.onclick = async () => {
    if (busy) return;
    const productId = input.value.trim();
    if (!/^\d{16,22}$/.test(productId)) { message.textContent = '请输入有效商品ID'; input.focus(); return; }
    if (typeof lastSnapshot !== 'undefined' && lastSnapshot && !lastSnapshot.finishedAt) { message.textContent = '请等待当前下载任务结束后再获取下一批'; return; }
    const previousIds = progress?.lastBatch?.map(x => x.videoId) || [];
    const submitted = typeof lastSnapshot !== 'undefined' && lastSnapshot?.items?.some(x => previousIds.includes(x.id));
    if (previousIds.length && previousIds.some(id => get('links').value.includes(id)) && !submitted) {
      message.textContent = '请先下载当前批次，再获取下一批；需要跳过当前批次时可先清空链接框。'; return;
    }
    busy = true; button.disabled = true; input.disabled = true;
    let lease, committed = false;
    try {
      await bridge('PING', null, 1500); get('luopanSetup').hidden = true;
      lease = await api('prepare', { productId });
      message.textContent = `正在读取罗盘榜单并解析视频链接，已获取 ${lease.count} 条…`;
      const response = await bridge('FETCH_BATCH', lease);
      const result = await api('commit', { productId, requestId: lease.requestId, result: response.result });
      committed = true; progress = result; show(); fill(result.lastBatch);
      try { localStorage.setItem('wujie-luopan-product', productId); } catch {}
      message.textContent = `已填入 ${result.lastBatch.length} 条，累计 ${result.count} 条 · ${result.beginDate.slice(0, 10)} 至 ${result.endDate.slice(0, 10)}` + (result.exhausted ? ' · 已到榜单末尾' : ' · 下载完成后可获取下一批');
    } catch (e) {
      message.textContent = e.message;
      get('luopanSetup').hidden = !/扩展|连接|Extension|context/i.test(e.message);
      if (lease && !committed) await api('release', { productId, requestId: lease.requestId }).catch(() => {});
    } finally { busy = false; button.disabled = false; input.disabled = false; show(); }
  };
  status();
  bridge('PING', null, 1500).catch(() => { get('luopanSetup').hidden = false; });
})();
