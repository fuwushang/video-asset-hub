/**
 * 千川素材规格（唯一口径）
 *
 * 2026-11-13 用户明确：尺寸规整不做可选项，按素材方向自动套对应规格；比例不符就居中裁剪。
 *   横版：16:9，1280x720 ≤ 分辨率 ≤ 2560x1440
 *   竖版：9:16，720x1280 ≤ 分辨率 ≤ 1440x2560
 *   共同：码率 ≥ 516kbps、体积 ≤ 1000M、4s ≤ 时长 ≤ 300s
 *
 * 这里是纯逻辑，不依赖服务、不联网，单测直接 import。
 */

export const SPEC = {
  portrait: {
    key: 'portrait', label: '竖版', aspect: '9:16',
    outW: 1080, outH: 1920,
    minW: 720, minH: 1280, maxW: 1440, maxH: 2560,
    ratio: 9 / 16,
  },
  landscape: {
    key: 'landscape', label: '横版', aspect: '16:9',
    outW: 1920, outH: 1080,
    minW: 1280, minH: 720, maxW: 2560, maxH: 1440,
    ratio: 16 / 9,
  },
};

/** 宽高比容差：与 normalize.py 的 TOL 保持一致，避免「判定合规但转制后又说不合规」 */
export const RATIO_TOL = 0.005;
export const MIN_BITRATE_KBPS = 516;
export const MAX_BYTES = 1000 * 1024 * 1024;
export const MIN_SECONDS = 4;
export const MAX_SECONDS = 300;

/** 按显示尺寸判方向：宽 > 高算横版，其余（含 1:1）算竖版 */
export function orientationOf(w, h) {
  return Number(w) > Number(h) ? 'landscape' : 'portrait';
}

export function specForSize(w, h) {
  return SPEC[orientationOf(w, h)];
}

export function specForProbe(p) {
  return p ? specForSize(p.display_width, p.display_height) : SPEC.portrait;
}

/** 一句话描述某条素材该走哪套规格，用于日志和界面 */
export function describeSpec(p) {
  const s = specForProbe(p);
  return `${s.label} ${s.aspect} · ${s.minW}x${s.minH}~${s.maxW}x${s.maxH}`;
}

const ratioText = (w, h) => (h ? (w / h).toFixed(3) : '0');

/**
 * 是否原生符合千川规格。
 * 返回 order 便于调用方直接拿到目标尺寸，不用再判断一次方向。
 */
export function qcCheck(p) {
  if (!p) return { ok: false, reason: '读不到画幅信息' };
  const w = Number(p.display_width), h = Number(p.display_height);
  if (!w || !h) return { ok: false, reason: '读不到分辨率' };

  const spec = specForSize(w, h);
  const base = { orient: spec.key, spec, aspect: spec.aspect };

  if ((p.rotation || 0) !== 0) {
    return { ok: false, ...base, reason: `带旋转 ${p.rotation}°，需重新编码摆正` };
  }
  if (Math.abs(w / h - spec.ratio) > RATIO_TOL) {
    return { ok: false, ...base, reason: `${spec.label}宽高比 ${ratioText(w, h)} 不是 ${spec.aspect}（${w}x${h}）` };
  }
  if (w < spec.minW || h < spec.minH) {
    return { ok: false, ...base, reason: `分辨率低于${spec.label}下限（${w}x${h} < ${spec.minW}x${spec.minH}）` };
  }
  if (w > spec.maxW || h > spec.maxH) {
    return { ok: false, ...base, reason: `分辨率超${spec.label}上限（${w}x${h} > ${spec.maxW}x${spec.maxH}）` };
  }
  if (!Number.isFinite(p.bitrate_kbps) || p.bitrate_kbps < MIN_BITRATE_KBPS) {
    return { ok: false, ...base, reason: `视频码率 ${p.bitrate_kbps || 0}kbps 低于 ${MIN_BITRATE_KBPS}kbps` };
  }
  if (!Number.isFinite(p.duration) || p.duration < MIN_SECONDS || p.duration > MAX_SECONDS) {
    return { ok: false, ...base, reason: `时长不在 ${MIN_SECONDS}~${MAX_SECONDS}s` };
  }
  if (!Number.isFinite(p.bytes) || p.bytes > MAX_BYTES) {
    return { ok: false, ...base, reason: '文件体积超限或未知' };
  }
  return { ok: true, ...base, reason: '' };
}

/** 转码救不了的三项（时长/体积/码率），只提示不拦截交付 */
export function qcWarnings(p) {
  const out = [];
  if (!p) return out;
  if (p.duration && (p.duration < MIN_SECONDS || p.duration > MAX_SECONDS)) {
    out.push(`时长 ${p.duration.toFixed(0)}s 不在 ${MIN_SECONDS}~${MAX_SECONDS}s`);
  }
  if (p.bytes > MAX_BYTES) out.push(`体积 ${(p.bytes / 1048576).toFixed(0)}M 超过 1000M`);
  if (p.bitrate_kbps && p.bitrate_kbps < MIN_BITRATE_KBPS) {
    out.push(`码率 ${p.bitrate_kbps}kbps 低于 ${MIN_BITRATE_KBPS}kbps`);
  }
  return out;
}

/** 规整目标：横版 1920x1080 / 竖版 1080x1920，一律居中裁剪 */
export function fitTarget(p) {
  const s = specForProbe(p);
  return { mode: 'crop', width: s.outW, height: s.outH, orient: s.key, aspect: s.aspect };
}
