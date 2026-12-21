/* 待下载清单 · 一键串行循环下载（2026-11-13）
   点一下就把所有有待下载链接的商品排队下完，每批 20 条。

   硬约束：
   - 严格串行：一个商品队列清空后，才切到下一个商品；同一时刻只允许一个下载 Job。
     不会出现两个商品的视频混着同时下载。
   - 保存目录仍由服务端强制：submitPendingBatch() 只取 q.dirs[q.active]，忽略页面填的路径；
     ensureDirs() 保证目录名与商品名一致，缺目录自动新建。
   - 下载、全片解码校验、画幅规整（横版16:9/竖版9:16）、千川规格校验一行不动。
*/
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_BATCHES_PER_GROUP = 1000; // 死循环保护

/** 只读干跑计划：有待下载的商品按 names 顺序排队，算出预计批次与绑定目录 */
export function planDrain(names, counts, dirs, batchSize = 20) {
  return (names || [])
    .filter((n) => Number((counts && counts[n]) || 0) > 0)
    .map((n) => {
      const pending = Number(counts[n] || 0);
      const dir = (dirs && dirs[n]) || '';
      return {
        name: n,
        pending,
        batches: Math.max(1, Math.ceil(pending / batchSize)),
        dir,
        dirOk: !!dir && path.basename(dir.replace(/\/$/, '')) === n,
      };
    });
}

/**
 * 纯逻辑编排（可单测）：严格按 plan 顺序，一个 group 的所有批次跑完才进下一个。
 * hooks.submit(name, batch, group) 返回 null 表示该商品没有可提交的了；
 * 返回对象里 exhausted=true 表示这批提交后该商品队列已空。
 * hooks.wait(result, group, batch) 必须等这一批真的下载完才返回。
 */
export async function runPlan(plan, hooks) {
  const done = [];
  for (const g of plan) {
    for (let b = 1; b <= MAX_BATCHES_PER_GROUP; b++) {
      if (hooks.canceled && hooks.canceled()) return { done, canceled: true };
      const r = await hooks.submit(g.name, b, g);
      if (!r) break;
      done.push({ name: g.name, batch: b, ...r });
      if (hooks.wait) await hooks.wait(r, g, b);
      if (r.exhausted) break;
    }
  }
  return { done, canceled: false };
}

export function createDrainRoutes(ctx) {
  const { json, body, PORT, readQueue, saveQueue, ensureDirs, pendingLinks, pendingPayload,
    submitPendingBatch, jobs, syncOutDir } = ctx;
  let current = null, seq = 0;

  const snapshot = () => (current ? {
    id: current.id, state: current.state, stage: current.stage, message: current.message,
    currentName: current.currentName, currentDir: current.currentDir,
    plan: current.plan, stats: current.stats, log: current.log.slice(-60),
    startedAt: current.startedAt, endedAt: current.endedAt,
  } : null);

  const logTo = (job) => (msg) => {
    job.log.push({ t: Date.now(), msg });
    if (job.log.length > 400) job.log.splice(0, 200);
    job.message = msg;
    job.onProgress?.(job);
  };

  function activate(job, name, log) {
    const q = readQueue();
    if (!q.groups[name]) throw new Error('商品分组不存在：' + name);
    q.active = name;
    if (ensureDirs) ensureDirs(q);          // 目录名与商品名一一对应，缺则自动新建
    saveQueue(q);
    if (syncOutDir) syncOutDir(q.dirs[name]);
    job.currentName = name;
    job.currentDir = q.dirs[name];
    log('切到「' + name + '」→ ' + q.dirs[name] + '，等这个品下完再切下一个');
  }

  async function run(job) {
    const log = logTo(job);
    try {
      job.state = 'running';
      job.stage = 'download';
      const canceled = () => job.canceled || job.isCanceled?.();
      const hooks = {
        canceled,
        submit: async (name, batch) => {
          if (job.currentName !== name) activate(job, name, log);
          let j, left;
          while (!canceled()) {
            left = pendingLinks(name).length;
            if (!left) return null;
            if (!downloadBusy()) {
              try { j = await submitPendingBatch(name); break; }
              catch (e) {
                if (e.code !== 'DOWNLOAD_BUSY') throw new Error('提交「' + name + '」第 ' + batch + ' 批失败：' + e.message);
              }
            }
            await sleep(1000);
          }
          if (!j) return null;
          job.stats.batches++;
          job.stats.submitted += j.items.length;
          log('「' + name + '」第 ' + batch + ' 批提交 ' + j.items.length + ' 条，剩余 ' + (left - j.items.length));
          return { jobId: j.id, items: j.items.length, dir: job.currentDir, j, exhausted: left <= j.items.length };
        },
        wait: async (r, g, batch) => {
          // 当前批次真的跑完才返回；用户点停止也是「这一批跑完就停」
          for (;;) { if (r.j.finishedAt) break; await sleep(3000); }
          const s = r.j.snapshot().summary;
          job.stats.done += s.done;
          job.stats.failed += s.failed;
          job.stats.exists += s.exists;
          log('「' + g.name + '」第 ' + batch + ' 批结束：完成 ' + s.done + ' / 失败 ' + s.failed + ' / 已存在 ' + s.exists);
        },
      };
      const result = await runPlan(job.plan, hooks);
      job.state = canceled() || result.canceled ? 'canceled' : 'done';
      job.stage = 'done';
      job.message = (job.state === 'canceled' ? '已停止' : job.stats.failed ? '下载结束，有失败项' : '全部下载完成') +
        '：共 ' + job.stats.batches + ' 批 / 提交 ' + job.stats.submitted + ' 条，完成 ' + job.stats.done +
        ' / 失败 ' + job.stats.failed + ' / 已存在 ' + job.stats.exists + '。按商品顺序串行，未混着下载。';
      job.endedAt = Date.now();
      log(job.message);
    } catch (e) {
      job.state = 'failed';
      job.stage = 'error';
      job.message = e.message || String(e);
      job.endedAt = Date.now();
      try { log('失败并停止：' + job.message); } catch {}
    }
  }

  const downloadBusy = () => [...jobs.values()].some(job => !job.finishedAt);

  function start(s, names, hooks = {}) {
    const plan = planDrain(names, s.groups, s.dirs, s.batchSize);
    const job = current = {
      id: 'drain-' + Date.now().toString(36) + (++seq), state: 'running', stage: 'download',
      message: '开始…', currentName: '', currentDir: '', plan,
      log: [], startedAt: Date.now(), endedAt: null, canceled: false,
      isCanceled: hooks.canceled, onProgress: hooks.onProgress,
      stats: { batches: 0, submitted: 0, done: 0, failed: 0, exists: 0 },
    };
    if (!plan.length) {
      job.state = 'done';
      job.stage = 'done';
      job.endedAt = Date.now();
      logTo(job)('没有待下载的视频');
      return job;
    }
    logTo(job)('下载计划：' + plan.map(g => g.name + ' ' + g.pending + ' 条/' + g.batches + ' 批').join(' → ') +
      '，每批最多 ' + s.batchSize + ' 条');
    job.completion = run(job);
    return job;
  }

  async function downloadGroup(name, hooks = {}) {
    if (!pendingLinks(name).length || hooks.canceled?.()) return null;
    if (current?.state === 'running' || downloadBusy()) {
      hooks.onWait?.();
      do {
        await sleep(1000);
        if (hooks.canceled?.()) return null;
      } while (current?.state === 'running' || downloadBusy());
    }
    const job = start(pendingPayload(), [name], hooks);
    await job.completion;
    return job;
  }

  async function handle(req, res, p) {
    if (!p.startsWith('/api/drain/')) return false;

    if (p === '/api/drain/status' && req.method === 'GET') {
      json(res, 200, { job: snapshot() });
      return true;
    }

    /* 只读：不启动下载，返回将要跑的商品顺序、预计批次与绑定目录 */
    if (p === '/api/drain/plan' && req.method === 'GET') {
      const s = pendingPayload();
      const plan = planDrain(s.names, s.groups, s.dirs, s.batchSize);
      json(res, 200, { ok: true, active: s.active, batchSize: s.batchSize, plan,
        totalPending: plan.reduce((a, g) => a + g.pending, 0),
        totalBatches: plan.reduce((a, g) => a + g.batches, 0) });
      return true;
    }

    if (p === '/api/drain/start' && req.method === 'POST') {
      if (req.headers.origin && !['http://127.0.0.1:', 'http://localhost:'].some((b) => req.headers.origin === b + PORT)) {
        json(res, 403, { error: '来源不允许' }); return true;
      }
      const { group } = await body(req);
      if (current?.state === 'running') {
        json(res, 409, { error: '已有一个一键下载任务在跑' }); return true;
      }
      if (downloadBusy()) {
        json(res, 409, { error: '当前已有下载任务在跑，等它结束再点一键下载' }); return true;
      }
      const s = pendingPayload();
      if (group !== undefined && !s.names.includes(group)) {
        json(res, 400, { error: '没有这个商品分组' }); return true;
      }
      start(s, group === undefined ? s.names : [group]);
      json(res, 200, snapshot());
      return true;
    }

    if (p === '/api/drain/cancel' && req.method === 'POST') {
      if (current && current.state === 'running') {
        current.canceled = true;
        logTo(current)('收到停止指令，当前批次跑完就停');
      }
      json(res, 200, snapshot());
      return true;
    }

    json(res, 404, { error: 'not found' });
    return true;
  }

  return { handle, downloadGroup };
}
