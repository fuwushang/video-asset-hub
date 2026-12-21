import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function createLuopanRoutes({ dataDir, json, body, jobs, downloaded, PORT }) {
  const file = path.join(dataDir, 'luopan-progress.json');
  let records = {};
  if (fs.existsSync(file)) records = JSON.parse(fs.readFileSync(file, 'utf8'));
  const leases = new Map();
  const save = () => {
    const temp = file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(records, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  };
  const dates = () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const end = new Date(today + 'T00:00:00Z');
    end.setUTCDate(end.getUTCDate() - 1);
    const begin = new Date(end); begin.setUTCDate(begin.getUTCDate() - 6);
    const fmt = d => d.toISOString().slice(0, 10).replaceAll('-', '/') + ' 00:00:00';
    return { beginDate: fmt(begin), endDate: fmt(end) };
  };
  return async function handle(req, res, url) {
    if (!url.pathname.startsWith('/api/luopan/')) return false;
    const send = (code, value) => { json(res, code, value); return true; };
    if (req.headers.origin && ![`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`].includes(req.headers.origin)) return send(403, { error: '来源不允许' });
    const b = req.method === 'POST' ? await body(req) : {};
    const productId = String(b.productId || url.searchParams.get('productId') || '');
    if (!/^\d{16,22}$/.test(productId)) return send(400, { error: '请输入有效商品ID' });
    const route = url.pathname.split('/').pop();
    if (route === 'status' && req.method === 'GET') {
      const r = records[productId];
      return send(200, r ? { ...r, delivered: undefined, count: r.delivered.length } : { count: 0 });
    }
    if (route === 'prepare' && req.method === 'POST') {
      if ([...jobs.values()].some(j => !j.finishedAt)) return send(409, { error: '请等待当前下载任务结束后再获取下一批' });
      const pending = leases.get(productId);
      if (pending && pending.expires > Date.now()) return send(409, { error: '该商品正在采集，请稍候' });
      const r = records[productId] || { ...dates(), cursor: { page: 1, index: 0 }, delivered: [], lastBatch: [], version: 0 };
      const requestId = randomUUID();
      leases.set(productId, { requestId, expires: Date.now() + 600000, version: r.version, record: r });
      return send(200, { requestId, productId, beginDate: r.beginDate, endDate: r.endDate, cursor: r.cursor,
        excludeIds: [...new Set([...r.delivered, ...downloaded.keys()])], count: r.delivered.length });
    }
    if (route === 'release' && req.method === 'POST') {
      if (leases.get(productId)?.requestId === b.requestId) leases.delete(productId);
      return send(200, { ok: true });
    }
    if (route === 'commit' && req.method === 'POST') {
      const previous = records[productId];
      if (previous?.lastRequestId === b.requestId) return send(200, { ...previous, delivered: undefined, count: previous.delivered.length });
      const lease = leases.get(productId);
      if (!lease || lease.requestId !== b.requestId || lease.expires < Date.now()) return send(409, { error: '采集已过期，请重试；进度未前移' });
      const items = b.result?.items;
      const cursor = b.result?.cursor;
      if (!Array.isArray(items) || items.length > 20 || items.some(x => !/^[1-9]\d{14,21}$/.test(x.videoId)) || new Set(items.map(x => x.videoId)).size !== items.length ||
          !Number.isInteger(cursor?.page) || cursor.page < 1 || !Number.isInteger(cursor.index) || cursor.index < 0 || cursor.index > 9) return send(400, { error: '采集结果格式错误，进度未前移' });
      const r = previous || lease.record;
      if (r.version !== lease.version || items.some(x => r.delivered.includes(x.videoId))) return send(409, { error: '进度已变化，请重新采集' });
      if (cursor.page * 10 + cursor.index < r.cursor.page * 10 + r.cursor.index) return send(400, { error: '进度不可倒退' });
      const lastBatch = items.map(x => ({ videoId: x.videoId, url: 'https://www.douyin.com/video/' + x.videoId, title: String(x.title || '') }));
      const next = { ...r, cursor, delivered: [...r.delivered, ...items.map(x => x.videoId)], lastBatch,
        lastRequestId: b.requestId, version: r.version + 1, exhausted: !!b.result.exhausted, updatedAt: Date.now() };
      const old = records; records = { ...records, [productId]: next };
      try { save(); } catch (e) { records = old; throw e; }
      leases.delete(productId);
      return send(200, { ...next, delivered: undefined, count: next.delivered.length });
    }
    return send(404, { error: '接口不存在' });
  };
}
