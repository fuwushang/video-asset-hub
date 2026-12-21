/* 罗盘采集版块 + 一键串行下载 的不联网单测
   只验纯逻辑：去重口径、风控即停、粘贴解析、干跑计划、严格串行顺序、批次 20、目录对应。
   不碰真实队列、不联网、不启动任何下载任务。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { detectStopSignal, parseLuopanLinks, dedupeForProduct, historyIds, accumulatePage,
  resolveProductIdentity, matchTabsByName, pageTurnOk, samePageSets,
  readPayAmountRange, checkPayAmountOrder, createLuopanCollectRoutes,
  needCheckAll, checkAllOk, isTransientNetError, withRetry } from '../luopan-collect.mjs';
import { planDrain, runPlan, createDrainRoutes } from '../drain.mjs';

let pass = 0;
const test = (name, fn) => { fn(); pass++; console.log('PASS', name); };
const testAsync = async (name, fn) => { await fn(); pass++; console.log('PASS', name); };

const ID = (n) => String(7600000000000000000n + BigInt(n));
const link = (id) => 'https://www.douyin.com/video/' + id;

test('风控/配额文案命中即停，正常页面文本不误报', () => {
  assert.equal(detectStopSignal('compass.jinritemai.com 显示 视频次数已经用尽 确定'), '视频次数/预览配额已用尽');
  assert.equal(detectStopSignal('当前环境存在风险，请安装抖音安全组件'), '安全组件/安全验证');
  assert.equal(detectStopSignal('网络错误，请重试'), '网络错误');
  assert.equal(detectStopSignal('请填写验证码'), '验证码');
  assert.equal(detectStopSignal('共 1554 条 1 2 3 4 5 … 156 短视频列表 复制全部'), '');
  assert.equal(detectStopSignal(''), '');
});

test('粘贴解析：标准链接 / 纯 ID / 去重 / 图文判非法', () => {
  const a = ID(1), b = ID(2);
  const r = parseLuopanLinks([link(a), b, link(a), 'https://www.douyin.com/note/' + ID(3), 'garbage', ''].join('\n'));
  assert.deepEqual(r.ids, [a, b]);
  assert.equal(r.duplicates, 1);
  assert.equal(r.invalid, 2);
});

test('只比本商品采集记录和下载任务，已删除的作品仍去重', () => {
  const inQueue = ID(10), downloadedAndDeleted = ID(11), onlyOther = ID(14), brandNew = ID(15);
  const q = { groups: { 伸缩刷: [link(inQueue)], 挂绳钢丝球: [link(onlyOther)] } };
  const r = dedupeForProduct(q, '伸缩刷', [inQueue, downloadedAndDeleted, onlyOther, brandNew], [downloadedAndDeleted]);
  assert.deepEqual(r.fresh, [onlyOther, brandNew]);
  assert.deepEqual(r.excluded, [inQueue, downloadedAndDeleted]);
});

test('干跑计划：按 names 顺序、跳过空品、20 条一批、目录一一对应', () => {
  const root = '/fixtures/output';
  const plan = planDrain(
    ['保暖鞋垫', '伸缩刷', '枕芯隔离套', '滑轨挂钩'],
    { '保暖鞋垫': 0, 伸缩刷: 35, 枕芯隔离套: 20, 滑轨挂钩: 0 },
    { '保暖鞋垫': root + '/保暖鞋垫', 伸缩刷: root + '/伸缩刷', 枕芯隔离套: root + '/枕芯隔离套', 滑轨挂钩: root + '/滑轨挂钩' },
    20);
  assert.deepEqual(plan.map((g) => g.name), ['伸缩刷', '枕芯隔离套']);
  assert.equal(plan[0].batches, 2, '35 条 → 2 批');
  assert.equal(plan[1].batches, 1, '20 条 → 1 批');
  assert.ok(plan.every((g) => g.dirOk), '目录名必须等于商品名');
  const bad = planDrain(['伸缩刷'], { 伸缩刷: 20 }, { 伸缩刷: root + '/别的目录' }, 20);
  assert.equal(bad[0].dirOk, false, '目录名不等于商品名要能被检出');
});

await testAsync('一键循环严格串行：A 的所有批次跑完才进 B，每批 20 条且等下载完成', async () => {
  const plan = [
    { name: 'A', pending: 45, batches: 3, dir: '/x/A' },
    { name: 'B', pending: 20, batches: 1, dir: '/x/B' },
  ];
  const calls = [], waits = [];
  const counts = { A: 45, B: 20 };
  const result = await runPlan(plan, {
    canceled: () => false,
    submit: async (name, batch) => {
      const n = Math.min(20, counts[name]);
      if (!n) return null;
      counts[name] -= n;
      calls.push({ name, batch, items: n, dir: name === 'A' ? '/x/A' : '/x/B' });
      return { items: n, dir: name === 'A' ? '/x/A' : '/x/B', exhausted: counts[name] === 0 };
    },
    wait: async (r, g, batch) => { waits.push({ name: g.name, batch, items: r.items }); },
  });
  assert.equal(result.canceled, false);
  assert.deepEqual(calls.map((c) => c.name), ['A', 'A', 'A', 'B'], 'A 跑完才轮到 B，不混着下载');
  // 每批最多 20 条；不足 20 只会出现在某个商品的最后一批（slice(0,20) 的真实行为）
  assert.ok(calls.every((c) => c.items > 0 && c.items <= 20), '每批不超过 20 条');
  assert.deepEqual(calls.map((c) => c.items), [20, 20, 5, 20], 'A 45 条分 3 批 20/20/5，B 20 条 1 批');
  assert.equal(calls[0].dir, '/x/A');
  assert.equal(calls[3].dir, '/x/B');
  assert.equal(waits.length, calls.length, '每批都等下载完成才提交下一批');
  assert.deepEqual(waits.map((w) => w.name), ['A', 'A', 'A', 'B']);
});

await testAsync('停止指令：当前批次跑完后不再提交下一批', async () => {
  const plan = [{ name: 'A', pending: 100, batches: 5, dir: '/x/A' }];
  const calls = [];
  let canceled = false;
  const result = await runPlan(plan, {
    canceled: () => canceled,
    submit: async (name, batch) => {
      calls.push(batch);
      return { items: 20, exhausted: false };
    },
    wait: async () => { canceled = true; },
  });
  assert.equal(result.canceled, true);
  assert.deepEqual(calls, [1], 'wait 里收到停止后，不再提交第 2 批');
});

test('采集视频数：逐页累计跳过本商品历史与跨页重复，达到目标数即停', () => {
  const state = { history: new Set([ID(1)]), seen: new Set(), collected: [] };
  const r1 = accumulatePage(state, [ID(1), ID(2), ID(3), ID(2)], 3);
  assert.equal(r1.excludedHistory, 1, '本商品历史里的不采回来');
  assert.equal(r1.duplicated, 1, '跨页重复不计入目标数');
  assert.equal(r1.added, 2);
  assert.deepEqual(state.collected, [ID(2), ID(3)]);
  assert.equal(r1.reached, false);
  const r2 = accumulatePage(state, [ID(4), ID(5), ID(6)], 3);
  assert.deepEqual(state.collected, [ID(2), ID(3), ID(4)], '达标后本页剩余不再采');
  assert.equal(r2.added, 1);
  assert.equal(r2.reached, true);
  const r3 = accumulatePage(state, [ID(9)], 3);
  assert.equal(r3.added, 0, '已达标的状态不再收新链接');
});

test('采集视频数：目标数为 1 时只取第 1 条新增（粘贴兜底同样截断）', () => {
  const state = { history: new Set(), seen: new Set(), collected: [] };
  const r = accumulatePage(state, [ID(1), ID(2), ID(3)], 1);
  assert.equal(r.reached, true);
  assert.deepEqual(state.collected, [ID(1)]);
});

test('用户支付金额按实际币值核对，忽略金额下面的环比', () => {
  assert.deepEqual(readPayAmountRange('¥5万\n-\n¥7.5万\n15%-\n20%'), [50000, 75000]);
  assert.deepEqual(readPayAmountRange('￥2,500–￥5,000'), [2500, 5000]);
  assert.deepEqual(readPayAmountRange('¥0\n-\n¥250'), [0, 250]);
  assert.equal(readPayAmountRange('15%-20%'), null);
});

test('罗盘金额降序允许同档，发现页内或跨页金额回升时停止', () => {
  const page1 = checkPayAmountOrder(['¥5万-¥7.5万', '¥2.5万-¥5万', '¥2.5万-¥5万']);
  assert.deepEqual(page1, { last: [25000, 50000] });
  assert.deepEqual(checkPayAmountOrder(['¥2.5万-¥5万', '¥1万-¥2.5万'], page1.last), { last: [10000, 25000] });
  assert.match(checkPayAmountOrder(['¥5万-¥7.5万'], page1.last).error, /跳档/);
  assert.match(checkPayAmountOrder(['¥250', '¥1万']).error, /跳档/);
  assert.match(checkPayAmountOrder(['—']).error, /读不到/);
});

test('无任务记录的本地文件不参与罗盘采集去重', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wujie-hist-'));
  try {
    fs.writeFileSync(path.join(tmp, ID(20) + '.mp4'), '');
    const q = { groups: { 伸缩刷: [link(ID(23))] }, dirs: { 伸缩刷: tmp } };
    assert.deepEqual([...historyIds(q, '伸缩刷', [ID(21)])], [ID(21), ID(23)]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('商品身份：按商品ID认出历史品，忽略用户填的不同长名，不新建文件夹', () => {
  const r = resolveProductIdentity({
    mode: 'auto', productId: '3835559237581406666',
    requestedName: '【钜惠8个！】自带挂绳清洁球不锈钢厨房手机洗碗神',
    productMap: { '3835559237581406666': '挂绳钢丝球' },
    queueGroups: { '挂绳钢丝球': [] }, existingDirs: { '挂绳钢丝球': '/x/挂绳钢丝球' },
  });
  assert.equal(r.ok, true);
  assert.equal(r.name, '挂绳钢丝球', '即使填了完整商品名也要纠正回历史 tab');
  assert.equal(r.isHistory, true);
});

test('商品身份：用户指定历史/新增、查不到历史时明确报错', () => {
  const base = { productId: '999', requestedName: '新商品A', productMap: {}, queueGroups: {}, existingDirs: {} };
  const nw = resolveProductIdentity({ ...base, mode: 'new' });
  assert.equal(nw.isHistory, false);
  assert.equal(nw.name, '新商品A');
  assert.equal(resolveProductIdentity({ ...base, mode: 'auto' }).isHistory, false);
  const bad = resolveProductIdentity({ ...base, mode: 'history' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /没查到/);
  const hist = resolveProductIdentity({ mode: 'history', productId: '3835559237581406666',
    productMap: { '3835559237581406666': '挂绳钢丝球' },
    queueGroups: { '挂绳钢丝球': [] }, existingDirs: { '挂绳钢丝球': '/x/挂绳钢丝球' } });
  assert.equal(hist.name, '挂绳钢丝球');
});

test('商品身份：没有 ID 映射时按商品名称兜底认出历史品', () => {
  const r = resolveProductIdentity({ mode: 'auto', productId: '888',
    productName: '【钜惠8个！】自带挂绳钢丝球不锈钢厨房洗碗神器',
    requestedName: '随便填的名字',
    productMap: {}, queueGroups: { '挂绳钢丝球': [] }, existingDirs: {} });
  assert.equal(r.isHistory, true);
  assert.equal(r.name, '挂绳钢丝球');
});

test('多商品页按名字选中对应标签：输入滑轨挂钩不会选中钢丝球', () => {
  const tabs = [
    { target: 'T1', productId: '3835559237581406666', productName: '【钜惠8个！】自带挂绳清洁球不锈钢厨房手机洗碗神器铁丝球', suggestName: '挂绳钢丝球' },
    { target: 'T2', productId: '3691416344701567148', productName: '抢！【2个装】滑轨挂钩厨房收纳门后粘钩排钩免打孔挂架排可滑动', suggestName: '滑轨挂钩' },
    { target: 'T3', productId: '3842249018554057175', productName: '【SOXW】伸缩清洁小魔刷家用窗缝地缝清洁刷卫生间浴室长柄缝隙刷', suggestName: '伸缩刷' },
  ];
  const hit = matchTabsByName(tabs, '抢！【2个装】滑轨挂钩厨房收纳门后粘钩排钩免打孔');
  assert.equal(hit.length, 1);
  assert.equal(hit[0].target, 'T2');
  assert.equal(matchTabsByName(tabs, '滑轨挂钩')[0].target, 'T2', '短名也能命中');
  assert.equal(matchTabsByName(tabs, '清洁球')[0].target, 'T1');
  assert.equal(matchTabsByName(tabs, '挂绳钢丝球')[0].target, 'T1', '历史 tab 名也要能命中');
  assert.equal(matchTabsByName(tabs, '完全不相干的商品').length, 0, '匹配不到必须返回空，不能退回第一个');
});

test('翻页判定：页码没变 / 行还没渲染 / 行内容没换 都算没翻过去（2026-11-13 连续 17 页复制同一页的根因）', () => {
  const p1 = { activePage: '1', rows: 10, rowKey: 'k1.AAA#10' };
  // 正常翻页：页码 1→2，行内容换了，10 行
  assert.equal(pageTurnOk(p1, { activePage: '2', rows: 10, rowKey: 'k1.BBB#10' }, 2), true);
  // 刚点完还在 loading：页码变了但 0 行 → 不算就绪（老代码就是这里点复制，拿到上一页缓存）
  assert.equal(pageTurnOk(p1, { activePage: '2', rows: 0, rowKey: '' }, 2), false);
  // 页码变但行内容完全一样（缓存/未重新拉）→ 不算
  assert.equal(pageTurnOk(p1, { activePage: '2', rows: 10, rowKey: 'k1.AAA#10' }, 2), false);
  // 页码没变，行内容却换了（读到中间态）→ 不算
  assert.equal(pageTurnOk(p1, { activePage: '1', rows: 10, rowKey: 'k1.BBB#10' }, 2), false);
  // 读不到页码时退回行指纹判断，避免分页组件改版后彻底卡死
  assert.equal(pageTurnOk(p1, { activePage: '', rows: 10, rowKey: 'k1.BBB#10' }, 2), true);
  assert.equal(pageTurnOk(p1, null, 2), false);
});

test('兜底：两页复制内容完全相同即判定没翻页（宁可停也不空转）', () => {
  const a = ['7600000000000000001', '7600000000000000002', '7600000000000000003'];
  assert.equal(samePageSets(a, ['7600000000000000003', '7600000000000000001', '7600000000000000002']), true, '顺序不同也算同一批');
  assert.equal(samePageSets(a, ['7600000000000000001', '7600000000000000002']), false, '条数不同不算');
  assert.equal(samePageSets(a, ['7600000000000000004', '7600000000000000005', '7600000000000000006']), false);
  assert.equal(samePageSets([], []), false, '空页不能判成重复');
});

test('全选判断：表头残留「已勾」但行没勾时必须点全选（2026-11-13 0/50 的根因）', () => {
  // 行 checkbox 可读时只看实际勾选行数
  assert.equal(needCheckAll({ rowCheckTotal: 10, rows: 10, checkedRows: 0, checkAllChecked: true }), true,
    '表头已勾但 0 行勾选 → 必须点全选');
  assert.equal(needCheckAll({ rowCheckTotal: 10, rows: 10, checkedRows: 10, checkAllChecked: true }), false,
    '10 行全勾 → 不要点（点了会取消）');
  assert.equal(needCheckAll({ rowCheckTotal: 10, rows: 10, checkedRows: 3, checkAllChecked: true }), true,
    '只勾了 3 行 → 补齐');
  // 读不到行 checkbox 时退回表头状态
  assert.equal(needCheckAll({ rowCheckTotal: 0, rows: 10, checkedRows: 0, checkAllChecked: false }), true);
  assert.equal(needCheckAll({ rowCheckTotal: 0, rows: 10, checkedRows: 0, checkAllChecked: true, checkAllIndeterminate: false }), false);
  assert.equal(needCheckAll({ rowCheckTotal: 0, rows: 10, checkAllChecked: null, checkAllIndeterminate: true }), true);
  assert.equal(needCheckAll(null), false);

  // 点完的复核
  assert.equal(checkAllOk({ rowCheckTotal: 10, rows: 10, checkedRows: 10 }), true);
  assert.equal(checkAllOk({ rowCheckTotal: 10, rows: 10, checkedRows: 0, checkAllChecked: true }), false,
    '表头勾着但行没勾，仍算没勾上');
  assert.equal(checkAllOk({ rowCheckTotal: 0, checkedRows: 0, checkAllChecked: true }), true);
  assert.equal(checkAllOk({ rowCheckTotal: 0, checkedRows: 0, checkAllChecked: false }), false);
  assert.equal(checkAllOk(null), false);
});

/* 2026-11-14：采集跑到第 10 页被一次 `fetch failed` 整单打断。
   这里锁住「网络抖动要自动重试、业务错误不许重试」的判定，防止以后再退化。 */
test('网络抖动识别：只认连接层错误', () => {
  assert.equal(isTransientNetError(new TypeError('fetch failed')), true);
  assert.equal(isTransientNetError(new Error('socket hang up')), true);
  assert.equal(isTransientNetError(Object.assign(new Error('boom'), { cause: { code: 'ECONNRESET' } })), true);
  assert.equal(isTransientNetError(Object.assign(new Error('boom'), { cause: { code: 'UND_ERR_SOCKET' } })), true);
  assert.equal(isTransientNetError(new Error('罗盘提示：视频次数已经用尽')), false);
  assert.equal(isTransientNetError(new Error('页面上找不到元素：div.copy-btn[data-vid="all"]')), false);
  assert.equal(isTransientNetError(null), false);
});

test('withRetry：抖动重试后成功、业务错误立刻抛、超过次数才抛', async () => {
  let n = 0;
  const ok = await withRetry(async () => {
    n++;
    if (n < 3) throw new TypeError('fetch failed');
    return 'good';
  });
  assert.equal(ok, 'good');
  assert.equal(n, 3, '前两次抖动应重试，第三次成功');

  let m = 0;
  await assert.rejects(
    () => withRetry(async () => { m++; throw new Error('罗盘提示：视频次数已经用尽'); }),
    /视频次数已经用尽/,
  );
  assert.equal(m, 1, '业务错误不许重试，只能请求一次');

  let k = 0;
  await assert.rejects(
    () => withRetry(async () => { k++; throw new TypeError('fetch failed'); }, { times: 3 }),
    /fetch failed/,
  );
  assert.equal(k, 3, '连续抖动最多试 3 次');
});

await testAsync('罗盘采集自动串行下载本商品，跳过同品历史，保留其他商品待下载', async () => {
  const q = { active: '吐司', groups: { 吐司: [link(ID(1))], 其他: [link(ID(2))] },
    dirs: { 吐司: '/x/吐司', 其他: '/x/其他' } };
  const sent = { 吐司: new Set([link(ID(1))]), 其他: new Set() };
  const pendingLinks = (name) => q.groups[name].filter(url => !sent[name].has(url));
  const names = Object.keys(q.groups);
  let response;
  const context = {
    json: (_res, code, data) => { assert.equal(code, 200); response = data; },
    body: async (req) => req.input,
    readQueue: () => q, saveQueue: () => {}, jobs: new Map(), pendingLinks,
    pendingPayload: () => ({
      names, dirs: q.dirs, batchSize: 20,
      groups: Object.fromEntries(names.map(name => [name, pendingLinks(name).length])),
    }),
    submitPendingBatch: async (name) => {
      const urls = pendingLinks(name).slice(0, 20);
      urls.forEach(url => sent[name].add(url));
      calls.push([name, urls]);
      return { id: 'test-' + calls.length, items: urls, finishedAt: Date.now(),
        snapshot: () => ({ summary: { done: urls.length, failed: 0, exists: 0 } }) };
    },
  };
  const calls = [];
  const { downloadGroup } = createDrainRoutes(context);
  let complete;
  const finished = new Promise(resolve => { complete = resolve; });
  const handle = createLuopanCollectRoutes({
    ...context,
    productHistory: () => new Set([ID(23)]),
    downloadGroup: async (...args) => {
      try { return await downloadGroup(...args); } finally { complete(); }
    },
  });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true, json: async () => [] });
    await handle({ method: 'POST', headers: {}, input: {
      name: '吐司', source: 'paste', count: 21,
      links: Array.from({ length: 23 }, (_, i) => link(ID(i + 1))).reverse().join('\n'),
    } }, {}, '/api/luopan-collect/start');
    await finished;
    await new Promise(resolve => setImmediate(resolve));
    await handle({ method: 'GET' }, {}, '/api/luopan-collect/status');
    assert.equal(response.job.state, 'done');
    assert.equal(response.job.stats.excluded, 2);
    assert.equal(response.job.downloadStats.done, 21);
    assert.deepEqual(calls.map(([name, urls]) => [name, urls.length]), [['吐司', 20], ['吐司', 1]]);
    assert.equal(calls[1][1][0], link(ID(2)), '别的商品里有同一条链接时，仍算本商品新增');
    assert.deepEqual(pendingLinks('其他'), [link(ID(2))]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('历史下载关联同一商品的旧目录，过滤失败、跨商品与误跳过记录', () => {
  const source = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const extract = (name) => source.slice(source.indexOf('function ' + name + '(')).split('\n}\n', 1)[0] + '\n}';
  const out = '/x/吐司', old = '/x/旧吐司', unrelated = '/x/其他', productId = '4321';
  const q = { groups: { 吐司: [link(ID(1))] }, dirs: { 吐司: out }, dirRoot: '/x' };
  const item = (n, state, dir, extra) => ({ id: ID(n), state, deliver: path.join(dir, ID(n) + '.mp4'), ...extra });
  const actual = vm.runInNewContext(
    ['groupLinks', 'remember', 'productHistory'].map(extract).join('\n') +
    '\nfor (const [it, dir] of records) remember(it, dir); JSON.stringify([...productHistory(q, "吐司", productId)]);',
    { q, path, DATA: '/data', productHistoryDirsFile: '/data/history.json',
      downloaded: new Map(), downloadedByDir: new Map(), productId,
      readJson: (file) => file.endsWith('auto-products.json') ? { [productId]: '吐司' } : { [productId]: ['旧吐司'] },
      records: [[item(2, 'done', old), old], [item(3, 'exists', out), out],
        [item(4, 'failed', old), old], [item(5, 'exists', old, { historyHit: true }), old],
        [item(6, 'done', unrelated), unrelated], [item(7, 'done', unrelated), out]],
    },
  );
  assert.deepEqual(JSON.parse(actual), [ID(2), ID(3)]);
});

test('旧队列迁移恢复误跳过的历史链接，当前商品的有效提交保持记录', () => {
  const source = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  const extract = (name) => source.slice(source.indexOf('function ' + name + '(')).split('\n}\n', 1)[0] + '\n}';
  const q = { groups: { 吐司: ['missing', 'wrong-dir', 'valid', 'previous'], 其他: ['valid'] },
    dirs: { 吐司: '/x/吐司', 其他: '/x/其他' }, submitted: ['missing', 'wrong-dir', 'valid', 'previous'] };
  const history = [{ fromPending: true, outDir: '/x/吐司', items: [
    { input: 'missing', historyHit: true, file: '/x/吐司/missing.mp4' },
    { input: 'wrong-dir', historyHit: true, file: '/x/其他/wrong-dir.mp4' },
    { input: 'valid', historyHit: true, file: '/x/吐司/valid.mp4' },
    { input: 'previous', historyHit: true, file: '/x/吐司/previous.mp4' },
  ] }, { outDir: '/x/吐司', items: [
    { input: 'previous', state: 'done', file: '/x/吐司/previous.mp4' },
  ] }];
  const downloaded = new Map([
    ['missing', '/x/吐司/missing.mp4'], ['wrong-dir', '/x/其他/wrong-dir.mp4'], ['valid', '/x/吐司/valid.mp4'],
  ]);
  const files = { existsSync: (file) => !/\/(missing|previous)\.mp4$/.test(file) };
  const actual = vm.runInNewContext(
    ['groupLinks', 'submittedLinks', 'unsubmittedLinks', 'restorePendingSubmissions', 'reuseHistory'].map(extract).join('\n') +
    '\nrestorePendingSubmissions(history); JSON.stringify({ pending: unsubmittedLinks(q, "吐司"), other: unsubmittedLinks(q, "其他"),' +
    ' reuse: ["missing", "wrong-dir", "valid"].map(id => reuseHistory({ fromPending: true, outDir: "/x/吐司" }, {}, id)) })',
    { q, readQueue: () => q, saveQueue: () => {}, path, history, fs: files, downloaded },
  );
  assert.deepEqual(JSON.parse(actual), { pending: ['missing', 'wrong-dir'], other: [], reuse: [false, false, true] });
});

console.log('\n' + pass + ' 项全部 PASS');
