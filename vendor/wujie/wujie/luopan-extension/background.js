chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (!['http://127.0.0.1:18787', 'http://localhost:18787'].includes(new URL(sender.url || 'https://invalid').origin) || message.type !== 'FETCH_BATCH') return;
  (async () => {
    const options = message.options;
    if (!/^\d{16,22}$/.test(options?.productId)) throw Error('商品ID错误');
    const tabs = await chrome.tabs.query({ url: 'https://compass.jinritemai.com/*' });
    if (!tabs.length) {
      await chrome.tabs.create({ url: 'https://compass.jinritemai.com/shop/chance/rank-product' });
      throw Error('已打开罗盘，请登录并打开商品详情后重试');
    }
    // Prefer live pages; a discarded old product tab may no longer allow injection.
    tabs.sort((a, b) => Number(!!a.discarded) - Number(!!b.discarded) ||
      Number(!!b.url?.includes('product_id=' + options.productId)) - Number(!!a.url?.includes('product_id=' + options.productId)) ||
      (b.lastAccessed || 0) - (a.lastAccessed || 0));
    let tab, lastError;
    for (const candidate of tabs) {
      try {
        const current = await chrome.tabs.get(candidate.id);
        if (!current.url?.startsWith('https://compass.jinritemai.com/') || current.discarded) continue;
        await chrome.scripting.executeScript({ target: { tabId: current.id }, world: 'MAIN', files: ['compass-client.js'] });
        tab = current; break;
      } catch (error) { lastError = error; }
    }
    if (!tab) throw Error('连接无法访问罗盘标签页，请刷新一个已登录的罗盘页面后重试。' + (lastError ? ' ' + lastError.message : ''));
    const result = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN',
      func: async opts => {
        try { return { result: await window.WujieLuopanBatch(opts) }; }
        catch (e) { return { error: e.message }; }
      }, args: [options] });
    return result[0]?.result || { error: '罗盘未返回结果' };
  })().then(reply).catch(e => reply({ error: e.message }));
  return true;
});
