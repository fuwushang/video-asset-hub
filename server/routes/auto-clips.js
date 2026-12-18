'use strict';
/**
 * 真实自动切片素材库。
 * 数据源是外置 HDD 上下载引擎的产物：raw/<商品ID>/segments/<视频ID>/tags.json。
 * 不读 SQLite 里的 demo 数据——那是旧的假素材。这里每一条都对应一个
 * 真实存在的 mp4 + 关键帧 + TAG，下载完自动切好就自动出现在这里。
 */
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('../config');
const { requireAuth } = require('../auth');
const { db, audit } = require('../store');
const { invalidateDashboard } = require('../cache');

const router = express.Router();
router.use(requireAuth);

// HEC 受控字典：name/appeal 按 code 反查，保证下钻列表和切片行显示的都是字典原词
const HEC_DICT = (() => {
  try {
    const arr = JSON.parse(fs.readFileSync(path.join(__dirname, '../../scripts/hec_dictionary.json'), 'utf8'));
    return new Map(arr.map(x => [x.code, x]));
  } catch { return new Map(); }
})();
function hecMeta(code) {
  const d = code && HEC_DICT.get(String(code).toUpperCase());
  return d ? { code: d.code, name: d.name, appeal: d.appeal } : null;
}
/** 某组按字典列出全部 code（含 0 段），前端一页就能罗列 H1..H9/E0..E7/C1..C9 */
function hecAllCodes(bucket, items) {
  const counts = new Map();
  for (const it of items) {
    const c = it.local_hec_tag?.code;
    if (c) counts.set(c, (counts.get(c) || 0) + 1);
  }
  return [...HEC_DICT.values()]
    .filter(d => d.bucket === bucket)
    .map(d => ({ code: d.code, name: d.name, appeal: d.appeal, count: counts.get(d.code) || 0 }));
}

// 段落位置标签 → 组合台的 order 位，让"按顺序位自动排"对真实切片同样有效
const POSITION_BY_LABEL = {
  '开场段': 'opening', '过渡段': 'development', '主体段': 'body',
  '收尾段': 'ending', '全片': 'body',
};

// 标签分组：把 tags.json 里的原始标签归到几个大类，供前端"分门别类"筛选。
// 注意：商品 ID 不是 Tag，它是切片固有信息（productId 字段 / tags.json 的 product_id），
// 只用于商品下拉、按商品 ID 浏览、卡片上的商品标注，不进标签体系、不出现在 Tag 库。
const CATEGORIES = [
  { key: 'adjective', label: '商品形容词' },
  { key: 'position', label: '段落位置' },
  { key: 'structure', label: '镜头/画面结构' },
  { key: 'subtitle', label: '字幕' },
  { key: 'hec', label: 'HEC 规则标签' },
  { key: 'manual', label: '手动标签' },
];

/** 从 biz_tags（形如 商品ID:xxx / 形容词:yyy）解析，兼容 tags.json 顶层字段兜底。
 *  商品 ID 只作为信息保留，不再生成 Tag。 */
function bizTags(s, doc) {
  const out = [];
  const adj = doc.product_adjective || '';
  for (const raw of (s.biz_tags || [])) {
    const t = String(raw);
    if (t.startsWith('商品ID:') || t.startsWith('商品ID：')) continue; // 不算 Tag
    if (t.startsWith('形容词:') || t.startsWith('形容词：')) out.push({ name: t, category: 'adjective' });
  }
  // 存量 tags.json 没有 biz_tags：用顶层字段补形容词标签
  if (!out.some(t => t.category === 'adjective') && adj) out.push({ name: `形容词:${adj}`, category: 'adjective' });
  return out;
}

/** Tag 库里手动加到切片上的标签，按切片 GUID 分组。表不存在时静默返回空，保证扫描器不崩。
 *  category 跟着标签库走：在某个分类下新增的标签，打到切片上就归入该分类。 */
function manualTagMap() {
  const map = new Map();
  try {
    const rows = db.prepare(`SELECT st.guid, st.tag_id, t.name, t.color, t.category
      FROM segment_tag st JOIN tag_library t ON t.id = st.tag_id`).all();
    for (const r of rows) {
      if (!map.has(r.guid)) map.set(r.guid, []);
      map.get(r.guid).push({ id: r.tag_id, name: r.name, color: r.color, category: r.category || 'manual' });
    }
  } catch { /* 迁移未执行 / 表缺失：按无手动标签处理 */ }
  return map;
}

/** 被用户在 Tag 库管理里「删除」的系统标签（category + name），扫描时过滤掉。
 *  只记在 SQLite，不写回外置盘 tags.json，重跑切片不会复活。 */
function hiddenSystemTags() {
  const set = new Set();
  try {
    for (const r of db.prepare('SELECT category, name FROM hidden_system_tag').all())
      set.add(`${r.category}\u0000${r.name}`);
  } catch { /* 表缺失：按无屏蔽处理 */ }
  return set;
}

/** Tag 库里定义的标签按分类汇总（含还没打到任何切片上的，引用数为 0）。
 *  素材库的分类筛选把它并进 facets，新增标签无需先打标就能在筛选里看到。 */
function tagLibraryByCategory() {
  const map = new Map();
  try {
    for (const r of db.prepare('SELECT name, category FROM tag_library').all()) {
      const cat = r.category || 'manual';
      if (!map.has(cat)) map.set(cat, new Set());
      map.get(cat).add(r.name);
    }
  } catch { /* 表缺失：按没有自定义标签处理 */ }
  return map;
}

function categorize(tag) {
  if (/^(开场段|主体段|收尾段|过渡段|全片)/.test(tag)) return 'position';
  if (/字幕|口播/.test(tag)) return 'subtitle';
  return 'structure';
}

/**
 * 兜底 GUID：仅用于 tags.json 里确实没有 guid 的异常/历史文件（正常情况下切片
 * 脚本会自动写入 uuid v4）。用 sha256 派生成 uuid-v5 形态，同一 key 永远同一个值，
 * 不会随刷新变化；version 位设为 5，与 uuid v4 的 4 区分，两套 ID 不会互相碰撞。
 */
function derivedGuid(key) {
  const h = crypto.createHash('sha256').update('hub-segment-guid:' + key).digest('hex').split('');
  h[12] = '5';
  h[16] = '89ab'[parseInt(h[16], 16) & 0x3];
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/** 视频展示 ID：优先用成片链接末尾那串数字（tags.json 的 video_id），不用 UUID 形态的 video_guid。 */
function videoDisplayId(doc, vid) {
  const candidates = [
    doc.video_id,
    doc.video_meta && doc.video_meta.video_id,
    doc.video_file && path.basename(String(doc.video_file), path.extname(String(doc.video_file))),
    vid.name,
  ];
  for (const c of candidates) {
    const s = String(c || '').trim();
    if (/^\d{12,22}$/.test(s)) return s;
  }
  return String(doc.video_id || (doc.video_meta && doc.video_meta.video_id) || vid.name || '');
}

let cache = { at: 0, data: [] };
// 外置盘 379 段素材全量扫描约 0.8 秒。缓存过期时先返回旧数据、后台异步重扫，
// 切页签不再等扫描；写操作后走 collect(true) 同步刷新，保证立刻看到改动。
const CACHE_MS = 10000;
let refreshing = false;

function collect(force = false) {
  const age = Date.now() - cache.at;
  if (!force && cache.at > 0) {
    if (age >= CACHE_MS && !refreshing) {
      refreshing = true;
      setImmediate(() => { try { scan(); } finally { refreshing = false; } });
    }
    return cache.data;
  }
  return scan();
}

function scan() {
  const items = [];
  const manual = manualTagMap(); // 一次查询，按 GUID 挂到各段上
  const hidden = hiddenSystemTags(); // 被删掉的系统标签，扫描时不再生成
  const rawRoot = config.paths.raw;
  let products = [];
  try { products = fs.readdirSync(rawRoot, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.')); }
  catch { /* 盘没挂/目录为空 */ }

  for (const prod of products) {
    const segRoot = path.join(rawRoot, prod.name, 'segments');
    let vids = [];
    try { vids = fs.readdirSync(segRoot, { withFileTypes: true }).filter(d => d.isDirectory()); }
    catch { continue; }
    for (const vid of vids) {
      const tagFile = path.join(segRoot, vid.name, 'tags.json');
      if (!fs.existsSync(tagFile)) continue;
      let doc;
      try { doc = JSON.parse(fs.readFileSync(tagFile, 'utf8')); }
      catch { continue; }
      const segs = Array.isArray(doc.segments) ? doc.segments : [];
      for (const s of segs) {
        const relClip = String(s.clip_file || '').replace(/\\/g, '/');
        const relFrame = String(s.key_frame || '').replace(/\\/g, '/');
        const clipAbs = path.join(segRoot, vid.name, relClip);
        const frameAbs = path.join(segRoot, vid.name, relFrame);
        // 缩略图修改时间做版本号：内容不变浏览器走缓存，重跑切片改了图也不会拿到旧图
        let frameVersion = null;
        try { frameVersion = fs.statSync(frameAbs).mtimeMs; } catch { /* 没有关键帧 */ }
        if (!fs.existsSync(clipAbs)) continue; // 只展示真实存在的文件
        const st = s.structure_tags || [];
        // HEC 唯一来源：仓库引擎裁决的段级 local_hec_tag。
        // code 外的 bucket/name/appeal 一律按受控字典反查，不在 tags.json 里另存一套。
        const hecCode = String(s.local_hec_tag || '').toUpperCase();
        const entry = hecCode ? HEC_DICT.get(hecCode) : null;
        const hec = hecCode ? {
          code: hecCode,
          bucket: entry?.bucket || null,
          name: entry?.name || '',
          appeal: entry?.appeal || '',
          adjective: String(s.adjective || ''),
          persuasion_function: String(s.persuasion_function || ''),
          emotional_tone: String(s.emotional_tone || ''),
          inference: 'engine',
          status: 'done',
        } : null;
        const tags = [];
        const keep = t => !hidden.has(`${t.category}\u0000${t.name}`);
        for (const t of st) { const tag = { name: t, category: categorize(t) }; if (keep(tag)) tags.push(tag); }
        if (hec && hec.name) {
          const tag = { name: `${hec.code} ${hec.name}`.trim(), category: 'hec' };
          if (keep(tag)) tags.push(tag);
        }
        for (const t of bizTags(s, doc)) if (keep(t)) tags.push(t);
        const segmentKey = `${prod.name}/${vid.name}/${s.segment_id}`;
        // 切片时由脚本写入 tags.json 的全局唯一 ID；缺失时用确定性派生值兜底（稳定不变）
        const guid = s.guid ? String(s.guid) : derivedGuid(segmentKey);
        // Tag 库里手动加的标签并进同一 tags[]：搜索 / 分类筛选 / 商品详情 / 看板自动跟着生效
        for (const mt of (manual.get(guid) || []))
          tags.push({ name: mt.name, category: mt.category, tagId: mt.id, color: mt.color });
        items.push({
          id: segmentKey,
          guid,
          videoGuid: doc.video_guid ? String(doc.video_guid) : derivedGuid(`video:${prod.name}/${vid.name}`),
          productId: doc.product_id || prod.name,
          productAdjective: doc.product_adjective || '',
          videoId: videoDisplayId(doc, vid),
          segmentId: s.segment_id,
          inPoint: s.start_sec || 0,
          outPoint: s.end_sec || 0,
          duration: (s.duration_sec || s.cut?.actual_duration || 0),
          clipRel: path.posix.join(prod.name, 'segments', vid.name, relClip),
          frameRel: frameVersion != null ? path.posix.join(prod.name, 'segments', vid.name, relFrame) : null,
          // tags.json 相对路径：目录名才是真实落点，不能用 product_id（字段值可能与目录名不同）
          tagRel: path.posix.join(prod.name, 'segments', vid.name, 'tags.json'),
          frameVersion,
          segmentType: s.segment_type || null,
          strategy: s.segment_strategy || null,
          cutMethod: s.cut?.method || null,
          tags,
          local_hec_tag: hec,
          primary_hec: doc.primary_hec || null,
          generatedAt: doc.generated_at || null,
        });
      }
    }
  }
  items.sort((a, b) => a.productId.localeCompare(b.productId) || a.videoId.localeCompare(b.videoId) || a.inPoint - b.inPoint);
  cache = { at: Date.now(), data: items };
  return items;
}

function safeRawFile(rel, res) {
  if (!rel) return res.status(404).json({ error: '文件不存在' });
  const abs = path.join(config.paths.raw, path.normalize(rel));
  // 防目录穿越：必须仍在 raw/ 下
  if (!abs.startsWith(config.paths.raw + path.sep)) return res.status(403).json({ error: '非法路径' });
  if (!fs.existsSync(abs)) return res.status(404).json({ error: '文件不存在' });
  // 关键帧缩略图体积小、内容基本不变：让浏览器长期缓存，刷新页面不再重复请求。
  // URL 里的 &v=<mtime> 是版本，重新切片换了图会自动失效；视频文件保持原行为。
  if (/\.(png|jpe?g|webp|gif)$/i.test(rel)) {
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  }
  return res.sendFile(abs);
}

/** 素材列表：支持 q 全文搜索（含 GUID）+ 多 Tag 叠加筛选（AND）+ guid 精确查询 */
router.get('/', (req, res) => {
  const { q = '', product = '', guid = '', tags = '', category = '', value = '' } = req.query;
  const needle = String(q).trim().toLowerCase();
  const wantGuid = String(guid).trim().toLowerCase();

  // 多选 Tag：前端传 JSON 数组 [{category,value},...]；同时兼容旧的 category/value 单值
  let wanted = [];
  try {
    const parsed = JSON.parse(String(tags || '[]'));
    if (Array.isArray(parsed)) wanted = parsed
      .filter(t => t && t.category && t.value)
      .map(t => ({ category: String(t.category), value: String(t.value).toLowerCase() }));
  } catch { /* 参数非法就当无筛选 */ }
  if (!wanted.length && category && value) {
    wanted = [{ category: String(category), value: String(value).toLowerCase() }];
  }

  // 搜索命中范围：商品 / 视频 / 段号 / 标签 / HEC，以及 GUID（支持只贴前 8 位）
  const matchText = i => {
    const hay = [i.productId, i.productAdjective, i.videoId, i.segmentId, i.segmentType, i.strategy,
      i.guid, i.videoGuid,
      ...i.tags.map(t => t.name), i.local_hec_tag?.code, i.local_hec_tag?.name, i.local_hec_tag?.persuasion_function]
      .filter(Boolean).join(' ').toLowerCase();
    return hay.includes(needle);
  };
  const baseFilter = i => {
    if (product && i.productId !== product) return false;
    // 传 guid 时：段 GUID 或 视频 GUID 都算命中
    if (wantGuid && i.guid.toLowerCase() !== wantGuid && i.videoGuid.toLowerCase() !== wantGuid) return false;
    if (needle && !matchText(i)) return false;
    return true;
  };

  // facets 基于当前商品/搜索/GUID 过滤后的集合，分类筛选自身不参与统计，方便切换
  const base = collect().filter(baseFilter);
  const libraryByCat = tagLibraryByCategory();
  let items = base;
  if (wanted.length) {
    // AND：一条切片必须同时命中每一个被选中的 Tag（可跨分类叠加）
    items = items.filter(i => wanted.every(w =>
      i.tags.some(t => t.category === w.category && t.name.toLowerCase().includes(w.value))));
  }
  const products = [...new Set(collect().map(i => i.productId))].sort();
  const facets = CATEGORIES.map(c => {
    const counts = new Map();
    for (const i of base) for (const t of i.tags) {
      if (t.category !== c.key) continue;
      counts.set(t.name, (counts.get(t.name) || 0) + 1);
    }
    // Tag 库里新增但还没打过标的标签也列出来（n=0），筛选时能看到并可直接使用
    for (const name of (libraryByCat.get(c.key) || [])) if (!counts.has(name)) counts.set(name, 0);
    return { ...c, values: [...counts.entries()].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)) };
  });
  res.json({ total: items.length, products, facets, items });
});

/**
 * 按商品 ID 分组的商品列表（供素材库第二个页签）。
 * 扫描 raw/ 下所有商品目录，所以「还没切出片段」的商品也会列出来（segmentCount=0），
 * 点进去会给出空状态提示；封面取该商品第一段的关键帧。
 */
router.get('/products', (_req, res) => {
  const rawRoot = config.paths.raw;
  let dirs = [];
  try {
    dirs = fs.readdirSync(rawRoot, { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.name.startsWith('.'))
      .map(d => d.name);
  } catch { /* 盘未挂载或目录不存在 */ }

  const blank = id => ({ productId: id, adjective: '', videoIds: [], segmentCount: 0, coverRel: null, coverVersion: null });
  const groups = new Map();
  for (const d of dirs) groups.set(d, blank(d));
  for (const it of collect()) {
    let g = groups.get(it.productId);
    if (!g) { g = blank(it.productId); groups.set(it.productId, g); }
    if (!g.adjective && it.productAdjective) g.adjective = it.productAdjective;
    if (!g.videoIds.includes(it.videoId)) g.videoIds.push(it.videoId);
    g.segmentCount++;
    if (!g.coverRel && it.frameRel) { g.coverRel = it.frameRel; g.coverVersion = it.frameVersion; }
  }
  const products = [...groups.values()]
    .map(g => {
      const items = collect().filter(i => i.productId === g.productId);
      const hecSummary = { H: 0, E: 0, C: 0 };
      for (const it of items) if (it.local_hec_tag?.bucket && hecSummary[it.local_hec_tag.bucket] != null) hecSummary[it.local_hec_tag.bucket]++;
      return {
        productId: g.productId, adjective: g.adjective,
        videoCount: g.videoIds.length, videoIds: g.videoIds.sort(),
        segmentCount: g.segmentCount, coverRel: g.coverRel, coverVersion: g.coverVersion,
        hecSummary,
      };
    })
    .sort((a, b) => a.productId.localeCompare(b.productId));
  res.json({ total: products.length, products });
});

/**
 * 商品详情 · HEC 数据：
 *   ① 不传 bucket        → H/E/C 三组的全部 code（含 0 段），前端一页罗列
 *   ② 传 bucket + code   → 该具体 code 下的切片列表（tag + 字典短形容词 + 一句话形容词）
 * 段级 HEC 一律读仓库引擎裁决的 local_hec_tag，按字典反查 name/appeal；没有就计入 legacy。
 */
router.get('/products/:id/hec', (req, res) => {
  const pid = String(req.params.id || '');
  const bucket = String(req.query.bucket || '').toUpperCase();
  const code = String(req.query.code || '').toUpperCase();
  if (bucket && !['H', 'E', 'C'].includes(bucket)) return res.status(400).json({ error: 'bucket 只能是 H/E/C' });
  const items = collect().filter(i => i.productId === pid);
  if (!items.length) return res.json({ productId: pid, groups: [], total: 0, items: [] });

  // ① 三组的全部 code（含 0 段），一页罗列
  if (!bucket) {
    const label = { H: 'H · 钩子', E: 'E · 说服', C: 'C · 收口' };
    const groups = ['H', 'E', 'C'].map(b => ({
      bucket: b, label: label[b],
      count: items.filter(i => i.local_hec_tag?.bucket === b).length,
      codes: hecAllCodes(b, items),
    }));
    const legacyCount = items.filter(i => !i.local_hec_tag?.bucket || !['H', 'E', 'C'].includes(i.local_hec_tag.bucket)).length;
    return res.json({ productId: pid, groups, legacyCount, total: items.length });
  }

  // ② 该具体 code 下的切片：支持 q 搜索 + 多 Tag 叠加筛选（AND）
  const q = String(req.query.q || '').trim().toLowerCase();
  let wanted = [];
  try {
    const parsed = JSON.parse(String(req.query.tags || '[]'));
    if (Array.isArray(parsed)) wanted = parsed
      .filter(t => t && t.category && t.value)
      .map(t => ({ category: String(t.category), value: String(t.value).toLowerCase() }));
  } catch { /* 参数非法就当无筛选 */ }

  const base = items.filter(i => i.local_hec_tag?.bucket === bucket && String(i.local_hec_tag?.code || '').toUpperCase() === code);
  // 搜索范围：视频 ID / GUID / 商品 / 段号 / 标签 / HEC，跟素材库主列表保持一致
  const matchText = i => {
    const hay = [i.productId, i.productAdjective, i.videoId, i.videoGuid, i.segmentId, i.guid,
      i.local_hec_tag?.code, i.local_hec_tag?.name, i.local_hec_tag?.persuasion_function, ...i.tags.map(t => t.name)]
      .filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
  };
  const searched = q ? base.filter(matchText) : base;

  // facets 基于当前 code + 搜索后的集合，Tag 筛选自身不参与计数，方便切换
  const libraryByCat = tagLibraryByCategory();
  const facets = CATEGORIES.map(c => {
    const counts = new Map();
    for (const i of searched) for (const t of i.tags) {
      if (t.category !== c.key) continue;
      counts.set(t.name, (counts.get(t.name) || 0) + 1);
    }
    for (const name of (libraryByCat.get(c.key) || [])) if (!counts.has(name)) counts.set(name, 0);
    return { ...c, values: [...counts.entries()].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)) };
  });

  const out = searched
    .filter(i => wanted.every(w => i.tags.some(t => t.category === w.category && t.name.toLowerCase().includes(w.value))))
    .sort((a, b) => a.videoId.localeCompare(b.videoId) || a.inPoint - b.inPoint)
    .map(i => ({
      id: i.id, guid: i.guid, videoGuid: i.videoGuid,
      segmentId: i.segmentId, videoId: i.videoId,
      inPoint: i.inPoint, outPoint: i.outPoint, duration: i.duration,
      clipRel: i.clipRel, frameRel: i.frameRel, frameVersion: i.frameVersion,
      tags: i.tags,
      hecCode: i.local_hec_tag?.code || null,
      hecName: i.local_hec_tag?.name || null,
      adjective: i.local_hec_tag?.adjective || '',
      shortAdjective: hecMeta(i.local_hec_tag?.code), // 按这段自己的 code 反查，准确
      status: i.local_hec_tag?.status || 'legacy',
    }));
  const meta = hecMeta(code);
  res.json({ productId: pid, bucket, code, shortAdjective: meta,
    total: out.length, rawTotal: base.length, q, tags: wanted, facets, items: out });
});

/**
 * 按 GUID 反查切片（后续功能/外部系统凭唯一 ID 查询的入口）。
 * 传段 GUID → 返回那一条；传视频 GUID → 返回该视频下全部切片。
 * 例：GET /api/auto-clips/by-guid/6f1c...（也接受 ?guid= 走列表接口）
 */
router.get('/by-guid/:guid', (req, res) => {
  const g = String(req.params.guid || '').trim().toLowerCase();
  if (!g) return res.status(400).json({ error: '缺少 GUID' });
  const all = collect();
  const seg = all.find(i => i.guid.toLowerCase() === g);
  if (seg) return res.json({ match: 'segment', item: seg });
  const video = all.filter(i => i.videoGuid.toLowerCase() === g);
  if (video.length) return res.json({ match: 'video', videoGuid: video[0].videoGuid, total: video.length, items: video });
  return res.status(404).json({ error: '没有找到该 GUID 对应的切片' });
});

/** 预览切片视频 / 关键帧：?f=<相对 raw/ 的路径>，避开子路由里含斜杠路径的匹配问题 */
router.get('/file', (req, res) => safeRawFile(String(req.query.f || ''), res));

/**
 * 把一条真实自动切片登记为组合台可用的 clip（幂等）。
 * 关键点：组合台/导出/预览都从 config.paths.clips 解析 file_key，
 * 真实切片在 raw/ 下，所以 file_key 存成相对 clips/ 的 ../raw/... 路径。
 * 这样组合台的排序、配方、导出链路一律不用改。
 */
router.post('/promote', (req, res) => {
  const sid = String(req.body?.id || '');
  const item = collect(true).find(x => x.id === sid);
  if (!item) return res.status(404).json({ error: '素材不存在' });

  const clipAbs = path.join(config.paths.raw, item.clipRel);
  if (!fs.existsSync(clipAbs)) return res.status(404).json({ error: '切片文件丢失' });

  const fileKey = '../raw/' + item.clipRel;            // 相对 config.paths.clips
  const srcKey = `${item.productId}/${item.videoId}.mp4`; // 原片相对 raw/

  const tx = db.transaction(() => {
    let src = db.prepare('SELECT id FROM source_video WHERE file_key=?').get(srcKey);
    if (!src) {
      const info = db.prepare(`INSERT INTO source_video (file_key, original_name, license_status)
        VALUES (?, ?, 'unknown')`).run(srcKey, `${item.videoId}.mp4`);
      src = { id: Number(info.lastInsertRowid) };
    }
    let clip = db.prepare('SELECT id, summary FROM clip WHERE file_key=?').get(fileKey);
    if (!clip) {
      const posTag = item.tags.find(t => t.category === 'position')?.name || '';
      const position = POSITION_BY_LABEL[posTag] || null;
      const summary = `${item.segmentId} · ${item.productId}${item.productAdjective ? ' · ' + item.productAdjective : ''}${posTag ? ' · ' + posTag : ''}`;
      const info = db.prepare(`INSERT INTO clip
        (source_video_id, file_key, in_point, out_point, duration, summary, position, license_status, status, reencoded, created_by)
        VALUES (?,?,?,?,?,?,?, 'unknown','published',0,?)`)
        .run(src.id, fileKey, item.inPoint, item.outPoint, item.duration, summary, position, req.user.id);
      clip = { id: Number(info.lastInsertRowid), summary };
    }
    return clip;
  });
  const clip = tx();
  audit(req.user.id, 'auto_clip_promote', 'clip', clip.id, { segment: sid, fileKey });
  invalidateDashboard();
  res.json({ clipId: clip.id, fileKey, summary: clip.summary });
});

/**
 * 删除单条真实切片（素材库卡片上的删除按钮）。
 *
 * 卡片是从 raw/<商品ID>/segments/<视频ID>/tags.json 扫描出来的，所以真正删掉一张
 * 卡片必须三处一起动，否则下次扫描它会复活：
 *   1) tags.json 里移除该 segment 条目；
 *   2) 切片 mp4 + 关键帧 jpg 移出原目录；
 *   3) 数据库里的 clip / clip_tag / composition_item / segment_tag 关联。
 *
 * 文件不直接 rm，而是移到 raw/.trash/<时间戳>/ 下（外置盘内 rename，秒级），
 * 万一删错还能从回收站捞回。数据库关联无法回滚，因此要 confirm 二次确认。
 */
router.post('/delete', (req, res) => {
  const sid = String(req.body?.id || '');
  if (String(req.body?.confirm || '') !== 'DELETE')
    return res.status(400).json({ error: '需提交 confirm="DELETE" 确认删除' });

  const item = collect(true).find(x => x.id === sid);
  if (!item) return res.status(404).json({ error: '素材不存在（可能已被删除）' });

  const rawRoot = config.paths.raw;
  const tagRel = item.tagRel || path.posix.join(item.productId, 'segments', item.videoId, 'tags.json');
  const tagFile = path.join(rawRoot, tagRel);
  const clipAbs = path.join(rawRoot, item.clipRel);
  const frameAbs = item.frameRel ? path.join(rawRoot, item.frameRel) : null;

  // 路径防逃逸：三个文件都必须落在 raw/ 下
  const inRaw = p => fs.existsSync(p) && fs.realpathSync(p).startsWith(fs.realpathSync(rawRoot) + path.sep);
  if (!inRaw(tagFile) || !inRaw(clipAbs))
    return res.status(403).json({ error: '文件路径非法，拒绝删除' });

  let doc;
  try { doc = JSON.parse(fs.readFileSync(tagFile, 'utf8')); }
  catch { return res.status(500).json({ error: 'tags.json 读取失败' }); }
  const segs = Array.isArray(doc.segments) ? doc.segments : [];
  const idx = segs.findIndex(s => String(s.segment_id) === String(item.segmentId));
  if (idx < 0) return res.status(409).json({ error: 'tags.json 里已找不到该段，未改动文件' });

  // 1) 文件移到回收站（同盘 rename，保留相对路径便于恢复）
  const trashDir = path.join(rawRoot, '.trash', new Date().toISOString().replace(/[:.]/g, '-'));
  const moved = [];
  const moveToTrash = (abs, rel) => {
    if (!abs || !fs.existsSync(abs)) return;
    const dst = path.join(trashDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(abs, dst);
    moved.push(rel);
  };
  try {
    moveToTrash(clipAbs, item.clipRel);
    moveToTrash(frameAbs, item.frameRel);
  } catch (e) {
    return res.status(500).json({ error: '文件移到回收站失败，未改动 tags.json：' + e.message });
  }

  // 2) tags.json 移除该段（文件已移走才改，避免卡片复活或留下指向丢失文件的记录）
  segs.splice(idx, 1);
  doc.segments = segs;
  doc.segment_count = segs.length;
  fs.writeFileSync(tagFile, JSON.stringify(doc, null, 2) + '\n');

  // 3) 数据库关联清理：file_key 与 promote 时写入的保持一致
  const fileKey = '../raw/' + item.clipRel;
  const clipRow = db.prepare('SELECT id FROM clip WHERE file_key=?').get(fileKey);
  const tx = db.transaction(() => {
    if (clipRow) {
      // composition_item 没有 ON DELETE CASCADE，必须先删引用再删 clip
      db.prepare('DELETE FROM composition_item WHERE clip_id=?').run(clipRow.id);
      db.prepare('DELETE FROM clip_tag WHERE clip_id=?').run(clipRow.id);
      db.prepare('DELETE FROM clip WHERE id=?').run(clipRow.id);
    }
    db.prepare('DELETE FROM segment_tag WHERE guid=?').run(item.guid);
  });
  tx();

  audit(req.user.id, 'auto_clip_delete', 'clip', clipRow ? clipRow.id : null,
    { segment: sid, guid: item.guid, fileKey, moved, productId: item.productId, videoId: item.videoId });
  invalidateDashboard();
  collect(true); // 让缓存立即反映删除结果
  res.json({ ok: true, id: sid, moved, trashDir, clipId: clipRow ? clipRow.id : null });
});

module.exports = router;
// 汇总看板复用同一个真实切片扫描器，保证两边数字永远一致。
module.exports.collect = collect;
module.exports.CATEGORIES = CATEGORIES;
// Tag 库增删改/打标后调用：同步重扫一次，用户马上能看到刚改的标签
module.exports.invalidateClips = () => collect(true);

// 启动后预热一次：用户第一次点「素材库」直接命中缓存，不用等外置盘扫描
setTimeout(() => {
  try { collect(true); } catch (e) { console.error('[auto-clips] 预热失败:', e.message); }
}, 200);
