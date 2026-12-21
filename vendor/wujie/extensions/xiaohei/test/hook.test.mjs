/*
 * 小黑助手 · hook.js 本地模拟单测
 * 用 node:vm 构造一个假页面世界，验证「只读旁听 → 结构识别 → 排除图文 → 去重」。
 * 全程不联网、不启动浏览器、不碰真实百应页面。
 *
 * 运行：node test/hook.test.mjs
 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = readFileSync(new URL('../src/hook.js', import.meta.url), 'utf8');
const URL_TARGET = 'https://buyin.jinritemai.com/pc/selection/decision/pack_detail';

function makeWorld(payload) {
  const messages = [];

  function XHR() {
    this._listeners = {};
    this.responseText = payload;
  }
  XHR.prototype.open = function (m, u) { this._u = String(u); };
  XHR.prototype.send = function () {
    (this._listeners.loadend || []).forEach(f => f.call(this));
  };
  XHR.prototype.addEventListener = function (t, f) {
    (this._listeners[t] = this._listeners[t] || []).push(f);
  };

  const win = {
    postMessage: m => messages.push(m),
    fetch: () => Promise.resolve({
      clone: () => ({ text: () => Promise.resolve(payload) })
    }),
    XMLHttpRequest: XHR
  };

  const ctx = vm.createContext({
    window: win,
    XMLHttpRequest: XHR,
    fetch: win.fetch,
    Symbol, Object, Array, Set, WeakMap, String, Number, RegExp, JSON,
    Date, Math, console
  });
  vm.runInContext(code, ctx);
  return { win, messages };
}

const flush = () => new Promise(r => setTimeout(r, 30));

function video(id, extra) {
  return Object.assign({
    content_id: id,
    content_title: '视频' + id,
    media_info: { video_url: 'https://cdn.example.com/' + id + '.mp4' }
  }, extra || {});
}

function pack(list) {
  return JSON.stringify({ data: { model: { sale_content_data: { content_list: list } } } });
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('PASS  ' + name);
}

await test('正常响应：fetch 通道提取全部视频 ID', async () => {
  const w = makeWorld(pack([video('7431234567890123456'), video('7431234567890123457')]));
  await w.win.fetch(URL_TARGET);
  await flush();
  assert.equal(w.messages.length, 1);
  assert.equal(w.messages[0].__xh, 'v1');
  assert.deepEqual(w.messages[0].ids.slice().sort(),
    ['7431234567890123456', '7431234567890123457']);
});

await test('图文条目（有封面无 video_url）被排除', async () => {
  const graphic = { content_id: '7431234567890123458', media_info: { cover_url: 'https://x/a.jpg' } };
  const w = makeWorld(pack([video('7431234567890123456'), graphic]));
  await w.win.fetch(URL_TARGET);
  await flush();
  assert.equal(w.messages.length, 1);
  assert.deepEqual(w.messages[0].ids, ['7431234567890123456']);
});

await test('content_type 明确为图文/笔记时被排除', async () => {
  const note = video('7431234567890123459', { content_type: 'image_note' });
  const w = makeWorld(pack([video('7431234567890123456'), note]));
  await w.win.fetch(URL_TARGET);
  await flush();
  assert.deepEqual(w.messages[0].ids, ['7431234567890123456']);
});

await test('同一 ID 在响应里重复出现时去重', async () => {
  const w = makeWorld(pack([video('7431234567890123456'), video('7431234567890123456')]));
  await w.win.fetch(URL_TARGET);
  await flush();
  assert.deepEqual(w.messages[0].ids, ['7431234567890123456']);
});

await test('静态资源 URL 不解析、不投递', async () => {
  const w = makeWorld(pack([video('7431234567890123456')]));
  await w.win.fetch('https://buyin.jinritemai.com/assets/app.a1b2.js');
  await flush();
  assert.equal(w.messages.length, 0);
});

await test('埋点 / 日志域名不解析', async () => {
  const w = makeWorld(pack([video('7431234567890123456')]));
  await w.win.fetch('https://mcs.zijieapi.com/list');
  await flush();
  assert.equal(w.messages.length, 0);
});

await test('非 JSON 文本不投递', async () => {
  const w = makeWorld('<html><body>hello world, not json at all</body></html>');
  await w.win.fetch(URL_TARGET);
  await flush();
  assert.equal(w.messages.length, 0);
});

await test('XHR 通道也能读到 ID', async () => {
  const w = makeWorld(pack([video('7431234567890123456')]));
  const xhr = new w.win.XMLHttpRequest();
  xhr.open('POST', URL_TARGET);
  xhr.send('{}');
  await flush();
  assert.equal(w.messages.length, 1);
  assert.deepEqual(w.messages[0].ids, ['7431234567890123456']);
});

await test('深层嵌套仍能识别（不做接口路径白名单）', async () => {
  const deep = { a: { b: { c: { d: { e: { list: [video('7431234567890123456')] } } } } } };
  const w = makeWorld(JSON.stringify(deep));
  await w.win.fetch('https://buyin.jinritemai.com/any/new/api/v9');
  await flush();
  assert.equal(w.messages.length, 1);
});

await test('包装后的 fetch/XHR 方法仍显示为原生', async () => {
  const w = makeWorld(pack([]));
  assert.match(String(w.win.fetch), /native code/);
  assert.match(String(w.win.XMLHttpRequest.prototype.open), /native code/);
  assert.match(String(w.win.XMLHttpRequest.prototype.send), /native code/);
});

await test('window 上没有可枚举的钩子痕迹', async () => {
  const w = makeWorld(pack([]));
  const leaked = Object.keys(w.win).filter(k => /xhei|XH_|hook|dhf/i.test(k));
  assert.deepEqual(leaked, []);
});

console.log('\n全部通过：' + passed + ' 项');
