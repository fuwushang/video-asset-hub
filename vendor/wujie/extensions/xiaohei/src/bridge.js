/*
 * 小黑助手 · 隔离世界（ISOLATED world）消息桥
 * 把主世界读到的纯 ID 列表落到 chrome.storage.local，并响应工具栏面板的查询。
 * 不发任何网络请求，不接触 cookie，不注入页面 DOM。
 */
(() => {
  'use strict';
  if (window.__XH_BRIDGE__) return;
  window.__XH_BRIDGE__ = true;

  const KEY = 'xh_pages_v1';
  const MAX_PAGES = 50;

  function getStore() {
    return new Promise(resolve => {
      chrome.storage.local.get(KEY, obj => {
        const v = obj && obj[KEY];
        resolve({ pages: Array.isArray(v && v.pages) ? v.pages : [] });
      });
    });
  }

  function setStore(store) {
    return new Promise(resolve => {
      chrome.storage.local.set({ [KEY]: store }, () => resolve());
    });
  }

  // 串行写入，避免同一时刻多个响应同时到达造成竞态覆盖
  let chain = Promise.resolve();
  function enqueue(fn) {
    chain = chain.then(fn).catch(() => {});
    return chain;
  }

  window.addEventListener('message', ev => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.__xh !== 'v1' || d.type !== 'DATA') return;
    if (!Array.isArray(d.ids) || !d.ids.length) return;
    enqueue(async () => {
      const store = await getStore();
      const pages = store.pages.slice();
      const ids = d.ids.filter(x => /^[1-9]\d{14,21}$/.test(String(x))).map(String);
      if (!ids.length) return;
      // 同一批被重复投递（例如同一响应被两种通道各读一次）不新增页
      const last = pages[pages.length - 1];
      if (last && last.ids && last.ids.length === ids.length &&
          ids.every(id => last.ids.indexOf(id) !== -1)) return;
      pages.push({ at: Date.now(), ids: ids });
      while (pages.length > MAX_PAGES) pages.shift();
      await setStore({ pages: pages });
    });
  });

  function summarize(store) {
    const pages = store.pages;
    const all = [];
    const seen = new Set();
    let duplicates = 0;
    for (const p of pages) {
      for (const id of (p.ids || [])) {
        if (seen.has(id)) { duplicates++; continue; }
        seen.add(id);
        all.push(id);
      }
    }
    const last = pages[pages.length - 1];
    return {
      total: all.length,
      pages: pages.length,
      lastCount: last ? last.ids.length : 0,
      lastAt: last ? last.at : 0,
      duplicates: duplicates,
      links: all.map(id => 'https://www.douyin.com/video/' + id),
      // 本页原始 ID 单独留一份：累计列表已跨页去重，不能靠倒取 N 条还原本页
      lastLinks: last ? last.ids.map(id => 'https://www.douyin.com/video/' + id) : []
    };
  }

  // 只读页面文本，识别限流/风控信号；不点、不刷新、不重试
  function pageStatus() {
    const signals = [];
    let totalText = null;
    let pageText = '';
    try {
      const pg = document.querySelector('[class*=pagination]');
      if (pg) {
        pageText = String(pg.innerText || '').replace(/\s+/g, ' ').trim();
        const m = pageText.match(/共\s*(\d+)\s*个视频/);
        if (m) {
          totalText = Number(m[1]);
          if (totalText === 0) signals.push('页面显示「共 0 个视频」');
        }
      }
      const body = String((document.body && document.body.innerText) || '').slice(0, 30000);
      if (/网络错误，请重试|网络异常|请求失败/.test(body)) signals.push('页面出现网络错误提示');
      if (/当前环境存在风险|安装抖音安全组件|安全提示/.test(body)) signals.push('出现「当前环境存在风险 / 安装抖音安全组件」弹窗');
      if (/验证码|二次验证/.test(body)) signals.push('出现验证码或二次验证');
    } catch (e) {}
    return { totalText, pageText, signals, url: location.href };
  }

  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (!msg || msg.__xh !== 'v1') return;
    if (msg.type === 'GET') {
      getStore().then(store => reply({ ok: true, data: summarize(store) }));
      return true;
    }
    if (msg.type === 'CLEAR') {
      setStore({ pages: [] }).then(() => reply({ ok: true }));
      return true;
    }
    if (msg.type === 'STATUS') {
      reply({ ok: true, data: pageStatus() });
      return false;
    }
  });
})();
