/* 小黑助手 · 工具栏面板：只读本地数据、复制并回读校验 */
const $ = id => document.getElementById(id);

function say(text, isErr) {
  const el = $('msg');
  el.textContent = text || '';
  el.className = 'msg' + (isErr ? ' err' : '');
}

function tabSend(msg) {
  return new Promise(resolve => {
    chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
      const t = tabs && tabs[0];
      if (!t || !t.id) return resolve({ ok: false, error: '没有活动标签页' });
      chrome.tabs.sendMessage(t.id, Object.assign({ __xh: 'v1' }, msg), res => {
        if (chrome.runtime.lastError) {
          return resolve({ ok: false, error: '请确认当前是 buyin.jinritemai.com 页面，并刷新一次' });
        }
        resolve(res || { ok: false, error: '页面无响应' });
      });
    });
  });
}

let CURRENT = { links: [] };

function render(data, status) {
  CURRENT = data;
  $('sLast').textContent = data.lastCount || 0;
  $('sTotal').textContent = data.total || 0;
  $('sDup').textContent = data.duplicates || 0;
  $('sNominal').textContent = status.totalText == null ? '—' : status.totalText;
  $('box').value = (data.links || []).join('\n');

  const parts = [];
  if (status.signals && status.signals.length) {
    parts.push('检测到风控信号：' + status.signals.join('；') + '。建议立即停止翻页/刷新，等次日；已抓到的链接仍可复制。');
  }
  if (status.totalText != null && data.total > 0 && data.total > status.totalText) {
    parts.push('累计条数已超过页面标称，检查是否重复采集了同一商品。');
  }
  if (data.duplicates > 0) {
    parts.push('跨页重复 ' + data.duplicates + ' 条（可能是重复响应或重复翻页），复制时已自动去重。');
  }
  const w = $('warn');
  if (parts.length) { w.textContent = parts.join(' '); w.classList.remove('hide'); }
  else { w.textContent = ''; w.classList.add('hide'); }

  const ago = data.lastAt ? Math.round((Date.now() - data.lastAt) / 1000) : null;
  $('foot').textContent = ago == null
    ? '仅对 buyin.jinritemai.com 生效 · 还没有抓到数据'
    : '仅对 buyin.jinritemai.com 生效 · 上次采集 ' + ago + ' 秒前';
}

async function load() {
  const [g, s] = await Promise.all([tabSend({ type: 'GET' }), tabSend({ type: 'STATUS' })]);
  if (!g.ok) {
    say(g.error, true);
    render({ links: [], total: 0, lastCount: 0, duplicates: 0, lastAt: 0 },
           { totalText: null, signals: [] });
    return;
  }
  render(g.data, s.ok ? s.data : { totalText: null, signals: [] });
}

function validLinks(links) {
  const re = /^https:\/\/www\.douyin\.com\/video\/[1-9]\d{14,21}$/;
  return Array.isArray(links) && links.length > 0 && links.every(l => re.test(l));
}

// 复制后必须回读校验；不能回读就如实说明「未确认」，绝不静默宣称成功
async function copy(links, label) {
  if (!validLinks(links)) return say(label + '失败：链接为空或格式异常，请用下方文本框核对', true);
  const text = links.join('\n');
  let wrote = false;
  try {
    await navigator.clipboard.writeText(text);
    wrote = true;
  } catch (e) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      wrote = document.execCommand('copy');
      ta.remove();
    } catch (e2) { wrote = false; }
  }
  let verified = false;
  let note = '';
  try {
    const back = await navigator.clipboard.readText();
    verified = back.trim() === text.trim();
    if (!verified) note = '回读内容与预期不一致';
  } catch (e) {
    note = '浏览器不允许自动回读剪贴板';
  }
  if (wrote && verified) {
    say(label + '成功：' + links.length + ' 条，已回读校验通过');
  } else {
    say(label + '未确认：' + (note || '写入失败') + '。请用下方文本框手动全选复制', true);
  }
}

function stamp() {
  const d = new Date();
  const p = n => (n < 10 ? '0' + n : '' + n);
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' +
         p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

$('btnAll').addEventListener('click', () => copy(CURRENT.links, '复制累计链接'));
$('btnLast').addEventListener('click', () => {
  copy(CURRENT.lastLinks || [], '复制本页');
});
$('btnExport').addEventListener('click', () => {
  const links = CURRENT.links;
  if (!validLinks(links)) return say('导出失败：没有合法链接', true);
  try {
    const blob = new Blob([links.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = '小黑助手_' + stamp() + '.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    say('已提交导出 ' + links.length + ' 条；若浏览器未下载，请用下方文本框复制');
  } catch (e) {
    say('导出失败：' + e.message + '，请用下方文本框复制', true);
  }
});
$('btnClear').addEventListener('click', async () => {
  if (!window.confirm('清空本插件记录的链接？（不影响页面、不影响无界视频队列）')) return;
  const r = await tabSend({ type: 'CLEAR' });
  say(r.ok ? '已清空' : r.error, !r.ok);
  load();
});

load();
