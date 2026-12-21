/*
 * 小黑助手 · 页面主世界（MAIN world）只读钩子
 *
 * 只做一件事：读取页面自己已经发出的请求响应，从 JSON 里认出作品 ID。
 * 硬边界：
 *   - 不发任何额外请求，不改请求参数，不改响应内容，不重放接口
 *   - 不往页面插入 DOM、不写 console、不留可枚举的全局变量
 *   - 不做接口路径白名单（路径会改版，白名单会漏），只排除静态资源和埋点
 *   - 只把「纯 ID 列表」通过 postMessage 交给隔离世界，链接由那边拼
 */
(() => {
  'use strict';

  // Symbol 键不会被 Object.keys / for-in 枚举，也不占用常见命名空间
  const FLAG = Symbol.for('xhei.hook.v1');
  if (window[FLAG]) return;
  Object.defineProperty(window, FLAG, { value: true });

  const MAX_TEXT = 8 * 1024 * 1024;
  const MAX_NODES = 20000;
  const MAX_DEPTH = 12;
  const STATIC_RE = /\.(?:js|mjs|css|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|mp4|m3u8)(?:\?|#|$)/i;
  const NOISE_RE = /(?:mcs\.|mon\.|applog|slardar|beacon|sentry|zijieapi\.com|byteimg\.com|tos-|snssdk\.com|\/log\/|\/monitor\/|analytics|track\.|rum\.|perf\.)/i;
  const ID_KEYS = [
    'content_id', 'contentId', 'aweme_id', 'aweme_id_str', 'awemeId',
    'video_id', 'video_id_str', 'item_video_id', 'aweme_item_id'
  ];
  const ID_RE = /^[1-9]\d{14,21}$/;

  function skipUrl(url) {
    const u = String(url || '');
    if (!u || STATIC_RE.test(u) || NOISE_RE.test(u)) return true;
    return false;
  }

  function pickId(node) {
    for (let i = 0; i < ID_KEYS.length; i++) {
      const v = node[ID_KEYS[i]];
      if (v == null) continue;
      const s = String(v);
      if (ID_RE.test(s)) return s;
    }
    return '';
  }

  // 图文条目：有封面没有 video_url，或内容类型明确是图文/笔记
  // 小白助手会把这类也拼成 /video/<id>，交给下载工具必然取链失败，这里提前排除
  function isGraphic(node) {
    const m = node.media_info || node.mediaInfo;
    if (m && typeof m === 'object' && !m.video_url &&
        (m.cover_url || node.content_cover || node.contentCover)) return true;
    const ct = String(node.content_type || node.contentType || '').toLowerCase();
    if (ct && /image|graphic|note|article|picture|photo/.test(ct)) return true;
    return false;
  }

  function walk(node, out, depth, budget) {
    if (!node || typeof node !== 'object' || depth > MAX_DEPTH || budget.n > MAX_NODES) return;
    budget.n++;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && i < 300; i++) walk(node[i], out, depth + 1, budget);
      return;
    }
    const id = pickId(node);
    if (id && !isGraphic(node)) out.push(id);
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length && i < 80; i++) walk(node[keys[i]], out, depth + 1, budget);
  }

  function handle(text) {
    if (!text || typeof text !== 'string' || text.length < 20 || text.length > MAX_TEXT) return;
    const head = text.slice(0, 200);
    if (head.indexOf('{') < 0 && head.indexOf('[') < 0) return;
    let json;
    try { json = JSON.parse(text); } catch (e) { return; }
    const found = [];
    walk(json, found, 0, { n: 0 });
    if (!found.length) return;
    const ids = Array.from(new Set(found));
    try {
      window.postMessage({ __xh: 'v1', type: 'DATA', ids: ids }, '*');
    } catch (e) {}
  }

  // 让包装后的函数看起来仍是浏览器原生函数，减少环境指纹
  function lookNative(fn, name) {
    try {
      Object.defineProperty(fn, 'name', { value: name, configurable: true });
      Object.defineProperty(fn, 'toString', {
        value: () => 'function ' + name + '() { [native code] }',
        configurable: true
      });
    } catch (e) {}
  }

  /* ---- fetch：只克隆一份响应来读，原响应原样还给页面 ---- */
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      const wrapped = function (input, init) {
        const p = origFetch.apply(this, arguments);
        try {
          const u = typeof input === 'string' ? input : (input && input.url) || '';
          if (!skipUrl(u) && p && typeof p.then === 'function') {
            p.then(res => {
              try {
                if (res && typeof res.clone === 'function') {
                  res.clone().text().then(handle).catch(() => {});
                }
              } catch (e) {}
              return res;
            }).catch(() => {});
          }
        } catch (e) {}
        return p;
      };
      lookNative(wrapped, 'fetch');
      window.fetch = wrapped;
    }
  } catch (e) {}

  /* ---- XHR：用 WeakMap 记 URL，不在 XHR 实例上留属性；
         用 loadend 事件只读，不覆盖页面的 onload/onreadystatechange ---- */
  try {
    const P = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (P) {
      const urls = new WeakMap();
      const origOpen = P.open;
      const origSend = P.send;
      P.open = function (method, url) {
        try { urls.set(this, String(url)); } catch (e) {}
        return origOpen.apply(this, arguments);
      };
      P.send = function () {
        try {
          const u = urls.get(this) || '';
          if (!skipUrl(u)) {
            this.addEventListener('loadend', function () {
              try { handle(this.responseText); } catch (e) {}
            }, { once: true });
          }
        } catch (e) {}
        return origSend.apply(this, arguments);
      };
      lookNative(P.open, 'open');
      lookNative(P.send, 'send');
    }
  } catch (e) {}
})();
