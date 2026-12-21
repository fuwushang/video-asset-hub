/* 千川规格单测（纯逻辑，不联网、不跑 ffmpeg）
   2026-11-13 用户确认：不再提供画幅选项，按素材方向自动套规格，比例不符居中裁剪。
   覆盖：方向判定、横/竖版上下限、比例、码率、时长、体积、旋转、转制目标。 */
import assert from 'node:assert/strict';
import { qcCheck, qcWarnings, fitTarget, specForSize, orientationOf } from '../spec.mjs';

let pass = 0;
const test = (name, fn) => { fn(); pass++; console.log('PASS', name); };

const base = {
  rotation: 0, bitrate_kbps: 1200, duration: 10, bytes: 10 * 1024 * 1024,
};
const probe = (w, h, extra = {}) => ({
  ...base, display_width: w, display_height: h, width: w, height: h,
  ratio: w / h, ...extra,
});

test('方向：宽>高算横版，其余（含 1:1）算竖版', () => {
  assert.equal(orientationOf(1920, 1080), 'landscape');
  assert.equal(orientationOf(1280, 720), 'landscape');
  assert.equal(orientationOf(1080, 1920), 'portrait');
  assert.equal(orientationOf(720, 1280), 'portrait');
  assert.equal(orientationOf(1080, 1080), 'portrait');
});

test('竖版 9:16：720x1280 / 1080x1920 / 1440x2560 都算合规', () => {
  for (const [w, h] of [[720, 1280], [1080, 1920], [1440, 2560]]) {
    const r = qcCheck(probe(w, h));
    assert.equal(r.ok, true, `${w}x${h} 应合规：${r.reason}`);
    assert.equal(r.aspect, '9:16');
    assert.equal(r.orient, 'portrait');
  }
});

test('横版 16:9：1280x720 / 1920x1080 / 2560x1440 都算合规', () => {
  for (const [w, h] of [[1280, 720], [1920, 1080], [2560, 1440]]) {
    const r = qcCheck(probe(w, h));
    assert.equal(r.ok, true, `${w}x${h} 应合规：${r.reason}`);
    assert.equal(r.aspect, '16:9');
    assert.equal(r.orient, 'landscape');
  }
});

test('横版 4:3、竖版 3:4 判为比例不符（要居中裁剪）', () => {
  const l = qcCheck(probe(1440, 1080));
  assert.equal(l.ok, false);
  assert.equal(l.orient, 'landscape');
  assert.match(l.reason, /宽高比/);
  assert.match(l.reason, /16:9/);

  const p = qcCheck(probe(1080, 1440));
  assert.equal(p.ok, false);
  assert.equal(p.orient, 'portrait');
  assert.match(p.reason, /9:16/);
});

test('分辨率越界：低于下限 / 超上限都要转制', () => {
  const lowP = qcCheck(probe(540, 960));      // 竖版低于 720x1280
  assert.equal(lowP.ok, false);
  assert.match(lowP.reason, /低于竖版下限/);

  const lowL = qcCheck(probe(960, 540));      // 横版低于 1280x720
  assert.equal(lowL.ok, false);
  assert.match(lowL.reason, /低于横版下限/);

  const highL = qcCheck(probe(3840, 2160));   // 横版 4K 超上限
  assert.equal(highL.ok, false);
  assert.match(highL.reason, /超横版上限/);

  const highP = qcCheck(probe(2160, 3840));   // 竖版超上限
  assert.equal(highP.ok, false);
  assert.match(highP.reason, /超竖版上限/);
});

test('比例在容差内（1080x1918）仍算合规，不折腾转码', () => {
  const r = qcCheck(probe(1080, 1918));
  assert.equal(r.ok, true, r.reason);
});

test('带旋转一律转制（要把方向摆正并去掉旋转标记）', () => {
  const r = qcCheck(probe(1080, 1920, { rotation: 90 }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /旋转/);
});

test('码率 <516kbps、时长不在 4~300s、体积 >1000M 都判不合格', () => {
  assert.match(qcCheck(probe(1080, 1920, { bitrate_kbps: 500 })).reason, /码率/);
  assert.match(qcCheck(probe(1080, 1920, { duration: 3.9 })).reason, /时长/);
  assert.match(qcCheck(probe(1080, 1920, { duration: 300.5 })).reason, /时长/);
  assert.match(qcCheck(probe(1080, 1920, { bytes: 1000 * 1024 * 1024 + 1 })).reason, /体积/);
});

test('上下限边界值本身合规（4s、300s、恰好 1000M）', () => {
  assert.equal(qcCheck(probe(1080, 1920, { duration: 4 })).ok, true);
  assert.equal(qcCheck(probe(1080, 1920, { duration: 300 })).ok, true);
  assert.equal(qcCheck(probe(1080, 1920, { bytes: 1000 * 1024 * 1024 })).ok, true);
  assert.equal(qcCheck(probe(1080, 1920, { bitrate_kbps: 516 })).ok, true);
});

test('转制目标：横版 1920x1080、竖版 1080x1920，模式固定 crop', () => {
  assert.deepEqual(fitTarget(probe(1440, 1080)),
    { mode: 'crop', width: 1920, height: 1080, orient: 'landscape', aspect: '16:9' });
  assert.deepEqual(fitTarget(probe(1080, 1440)),
    { mode: 'crop', width: 1080, height: 1920, orient: 'portrait', aspect: '9:16' });
});

test('规格表本身自洽：目标尺寸落在各自区间内', () => {
  for (const key of ['portrait', 'landscape']) {
    const s = specForSize(key === 'portrait' ? 1080 : 1920, key === 'portrait' ? 1920 : 1080);
    assert.equal(s.key, key);
    assert.ok(s.outW >= s.minW && s.outW <= s.maxW, `${key} 目标宽越界`);
    assert.ok(s.outH >= s.minH && s.outH <= s.maxH, `${key} 目标高越界`);
    assert.ok(Math.abs(s.outW / s.outH - s.ratio) < 1e-9, `${key} 目标比例不对`);
  }
});

test('qcWarnings 只提示转码救不了的三项', () => {
  assert.deepEqual(qcWarnings(probe(1080, 1920)), []);
  const w1 = qcWarnings(probe(1080, 1920, { bitrate_kbps: 300, duration: 2, bytes: 2 * 1024 ** 3 }));
  assert.equal(w1.length, 3);
  assert.ok(w1.some((s) => /码率/.test(s)));
  assert.ok(w1.some((s) => /时长/.test(s)));
  assert.ok(w1.some((s) => /体积/.test(s)));
});

console.log('\n' + pass + ' 项全部 PASS');
