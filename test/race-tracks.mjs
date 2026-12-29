import assert from 'node:assert/strict';
import * as THREE from 'three';
import { TRACKS, RaceTrack } from '../src/race.js';

const world = { groundHeight: () => 0, trees: [] };
const built = {};
for (const id of Object.keys(TRACKS)) {
  const t = new RaceTrack(world, id);
  t.build();
  assert.equal(t.built, true, `${id} 未构建成功`);
  assert.ok(t.totalLength > 3500 && t.totalLength < 6000, `${id} 长度异常 ${t.totalLength}`);
  assert.equal(t.points.length, 240);
  assert.equal(t.checkpoints.length, 12);
  assert.equal(t.boostPads.length, 4);
  assert.ok(t.exitSign && t.exitSign.visible === false, `${id} 出口标识应默认隐藏`);
  assert.ok(t.exitGate && t.exitGate.visible === true, `${id} 出口栏应默认闭合`);
  assert.ok(t.group.getObjectByName('race-road'), `${id} 缺少路面`);
  assert.ok(t.group.getObjectByName('race-rails'), `${id} 缺少护栏`);
  // 护栏在右侧出口留出缺口：立柱数少于完整闭环（240/2 * 2 = 240）
  const posts = t.group.getObjectByName('race-posts');
  assert.ok(posts.count < 240, `${id} 未留出自由出口护栏缺口`);
  built[id] = t;
}

// U 型发夹道：最小曲率半径安全、无自交、存在反向平行双直道（U 型掉头）
const loop = built['xm-loop'], hair = built['xm-hairpin'];
const wrap = (a) => { while (a > Math.PI) a -= Math.PI * 2; while (a < -Math.PI) a += Math.PI * 2; return a; };
const trackMetrics = (t) => {
  let minR = Infinity, uPairs = 0, selfHit = 0;
  const n = t.points.length;
  for (let i = 0; i < n; i++) {
    const a = t.points[(i - 3 + n) % n], b = t.points[i], c = t.points[(i + 3) % n];
    const v1 = [b.x - a.x, b.z - a.z], v2 = [c.x - b.x, c.z - b.z];
    const l1 = Math.hypot(...v1), l2 = Math.hypot(...v2);
    const ang = Math.acos(Math.max(-1, Math.min(1, (v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2 || 1))));
    const ch = Math.hypot(c.x - a.x, c.z - a.z);
    if (ang > 0.05) minR = Math.min(minR, ch / (2 * Math.sin(ang / 2)));
    for (let j = i + 60; j < n; j += 2) {
      if (i === 0 && j > n - 60) continue;
      const d = t.points[j];
      if (Math.abs(wrap(b.heading - d.heading)) < 2.7) continue; // 需近似反向
      const dx = d.x - b.x, dz = d.z - b.z;
      const nx = Math.cos(b.heading), nz = -Math.sin(b.heading);
      const lat = Math.abs(dx * nx + dz * nz);
      const along = Math.abs(-dx * Math.sin(b.heading) - dz * Math.cos(b.heading));
      if (lat > 120 && lat < 600 && along < 60) uPairs++;
    }
  }
  const o = (p, q, r) => (q.x - p.x) * (r.z - p.z) - (q.z - p.z) * (r.x - p.x);
  for (let i = 0; i < n; i += 2) {
    for (let j = i + 12; j < n; j += 2) {
      if (i === 0 && j > n - 12) continue;
      const a = t.points[i], b = t.points[(i + 2) % n], c = t.points[j], d = t.points[(j + 2) % n];
      const o1 = o(a, b, c), o2 = o(a, b, d), o3 = o(c, d, a), o4 = o(c, d, b);
      if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) selfHit++;
    }
  }
  return { minR, uPairs, selfHit };
};
const mh = trackMetrics(hair);
assert.ok(mh.minR >= 50, `U 型弯道半径过小 ${mh.minR.toFixed(1)}m`);
assert.ok(mh.uPairs >= 20, `未检测到明显的 U 型反向平行双直道 (${mh.uPairs})`);
assert.equal(mh.selfHit, 0, 'U 型赛道存在自交');

// 两条赛道间距充足，互不干扰
let minGap = Infinity;
for (const a of loop.points) for (const b of hair.points) {
  minGap = Math.min(minGap, Math.hypot(a.x - b.x, a.z - b.z));
}
assert.ok(minGap > 200, `两条赛道距离过近 ${minGap.toFixed(1)}m`);

loop.dispose();
hair.dispose();

console.log(`RACE TRACKS TEST PASS · ${Object.keys(TRACKS).length} 条赛道 / U 型弯最小半径 ${mh.minR.toFixed(1)}m / 反向平行对 ${mh.uPairs} / 赛道间距 ${minGap.toFixed(0)}m`);
