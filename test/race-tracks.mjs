import assert from 'node:assert/strict';
import * as THREE from 'three';
import { TRACKS, RaceTrack, RaceController } from '../src/race.js';
import { RACE_CARS } from '../src/config.js';

const kv = new Map();
globalThis.localStorage = {
  getItem: (k) => (kv.has(k) ? kv.get(k) : null),
  setItem: (k, v) => kv.set(k, String(v))
};

const world = { groundHeight: () => 0, trees: [] };
const wrap = (a) => { while (a > Math.PI) a -= Math.PI * 2; while (a < -Math.PI) a += Math.PI * 2; return a; };
const built = {};
for (const id of Object.keys(TRACKS)) {
  const t = new RaceTrack(world, id);
  t.build();
  assert.equal(t.built, true, `${id} 未构建成功`);
  assert.ok(t.totalLength > 3500 && t.totalLength < 6000, `${id} 长度异常 ${t.totalLength}`);
  assert.ok(t.points.length >= 240, `${id} 采样过疏 ${t.points.length}`);
  assert.equal(t.checkpoints.length, 12);
  assert.equal(t.boostPads.length, 4 + (TRACKS[id].shortcuts?.length || 0));
  assert.ok(t.exitSign && t.exitSign.visible === false, `${id} 出口标识应默认隐藏`);
  assert.ok(t.exitGate && t.exitGate.visible === true, `${id} 出口栏应默认闭合`);
  assert.ok(t.group.getObjectByName('race-road'), `${id} 缺少路面`);
  assert.ok(t.group.getObjectByName('race-rails'), `${id} 缺少护栏`);
  const posts = t.group.getObjectByName('race-posts');
  assert.ok(posts.count < Math.floor(t.points.length / 2) * 2, `${id} 未留出自由出口护栏缺口`);
  built[id] = t;
}

/** 精确三点外接圆半径（三点跨 6 个采样间隔） */
const curvRadius = (pts, i, n) => {
  const a = pts[(i - 3 + n) % n], b = pts[i], c = pts[(i + 3) % n];
  const v1 = [b.x - a.x, b.z - a.z], v2 = [c.x - b.x, c.z - b.z];
  const l1 = Math.hypot(...v1), l2 = Math.hypot(...v2), ch = Math.hypot(c.x - a.x, c.z - a.z);
  const area = Math.abs(v1[0] * v2[1] - v1[1] * v2[0]) / 2;
  return area > 1e-4 ? (l1 * l2 * ch) / (4 * area) : Infinity;
};

const trackMetrics = (t) => {
  const pts = t.points, n = pts.length;
  const radii = Array.from({ length: n }, (_, i) => curvRadius(pts, i, n));
  let minR = Infinity, tightPairs = 0, selfHit = 0;
  const hairpins = [];
  for (const r of radii) if (r < 60) minR = Math.min(minR, r);
  let run = [];
  for (let i = 0; i <= n; i++) {
    const r = radii[i % n];
    if (r < 45) run.push(i);
    else if (run.length) {
      if (run.length >= 8) {
        const mid = run[Math.floor(run.length / 2)] % n;
        const turn = wrap(pts[(mid + 8) % n].heading - pts[(mid - 8 + n) % n].heading);
        hairpins.push({
          deg: Math.abs(turn) * 180 / Math.PI,
          minR: Math.min(...run.map(k => radii[k % n]))
        });
      }
      run = [];
    }
  }
  // 局促发夹：两条近似反向平行臂，横向间距 35~120m（而非宽大 U 直道）
  for (let i = 0; i < n; i += 2) {
    const b = pts[i];
    for (let j = i + 12; j < n; j += 2) {
      if (i === 0 && j > n - 12) continue;
      const d = pts[j];
      if (Math.abs(wrap(b.heading - d.heading)) < 2.7) continue;
      const dx = d.x - b.x, dz = d.z - b.z;
      const lat = Math.abs(dx * Math.cos(b.heading) - dz * Math.sin(b.heading));
      const along = Math.abs(-dx * Math.sin(b.heading) - dz * Math.cos(b.heading));
      if (lat > 35 && lat < 120 && along < 30) tightPairs++;
    }
  }
  const o = (p, q, r) => (q.x - p.x) * (r.z - p.z) - (q.z - p.z) * (r.x - p.x);
  for (let i = 0; i < n; i += 2) {
    for (let j = i + 14; j < n; j += 2) {
      if (i === 0 && j > n - 14) continue;
      const a = pts[i], b = pts[(i + 2) % n], c = pts[j], d = pts[(j + 2) % n];
      const o1 = o(a, b, c), o2 = o(a, b, d), o3 = o(c, d, a), o4 = o(c, d, b);
      if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) selfHit++;
    }
  }
  return { minR, hairpins, tightPairs, selfHit };
};

const loop = built['xm-loop'], hair = built['xm-hairpin'];
assert.equal(loop.shortcuts.length, 0, 'XM 环道不应有近道');
assert.equal(hair.shortcuts.length, 2, '十一城发夹道应有 2 条近道');
const mh = trackMetrics(hair);
assert.equal(mh.selfHit, 0, '发夹赛道存在自交');
assert.ok(mh.hairpins.length >= 4, `短促 180° 发夹不足 (${mh.hairpins.length})`);
assert.ok(mh.hairpins.every(h => h.deg >= 155 && h.minR >= 22 && h.minR <= 40),
  `发夹半径/角度不符合短促局促要求: ${JSON.stringify(mh.hairpins)}`);
assert.ok(mh.tightPairs >= 20, `未检测到局促发夹双直臂 (${mh.tightPairs})`);

// 近道：明显省距离、比主道更窄、中段不与主道相交、投影/检查点映射/加速带均生效
let saveList = [];
for (const sc of hair.shortcuts) {
  assert.ok(sc.width < hair.width, `${sc.id} 应窄于主道`);
  const span = sc.exitS - sc.entryS;
  const save = span - sc.totalLength;
  assert.ok(save > 60, `${sc.id} 省距不足 ${save.toFixed(0)}m`);
  saveList.push(Math.round(save));
  assert.ok(sc.boostPad && hair.boostPads.some(p => p.main === false && p.shortcut === sc.id), `${sc.id} 缺少加速带`);
  let midMin = Infinity;
  for (const a of sc.points) {
    if (a.s < 30 || a.s > sc.totalLength - 30) continue;
    for (const b of hair.points) midMin = Math.min(midMin, Math.hypot(a.x - b.x, a.z - b.z));
  }
  assert.ok(midMin > 10, `${sc.id} 中段与主道偏移过小/相交 (${midMin.toFixed(1)}m)`);
  const mid = sc.points[Math.floor(sc.points.length / 2)];
  const near = hair.nearestOnTrack(mid.x, mid.z);
  assert.equal(near.shortcut, sc.id, `${sc.id} 中点未投影到近道`);
  assert.equal(near.width, sc.width, `${sc.id} 投影应使用近道宽度`);
  assert.ok(near.s >= sc.entryS && near.s <= sc.exitS, `${sc.id} 弧长映射越界`);
}
assert.ok(hair.group.getObjectByName('race-shortcut-road'), '缺少近道路面');
assert.ok(hair.group.getObjectByName('race-shortcut-rails'), '缺少近道护栏');
assert.ok(hair.group.getObjectByName('race-shortcut-posts'), '缺少近道立柱');
assert.ok(hair.shortcuts.some(s => s.id === 'sc-hairpin' && hair.group.getObjectByName(`race-shortcut-sign-${s.id}`)), '缺少近道入口标识');

// 主道护栏绝不立在近道通行带内（否则立柱/横梁会挡住近道入口导致卡死）
{
  const posts = hair.group.getObjectByName('race-posts');
  const mats = new THREE.Matrix4(), pv = new THREE.Vector3(), qv = new THREE.Quaternion(), sv = new THREE.Vector3();
  for (let i = 0; i < posts.count; i++) {
    posts.getMatrixAt(i, mats);
    mats.decompose(pv, qv, sv);
    assert.equal(hair._railInShortcut(pv.x, pv.z), false, `主道护栏立柱 #${i} 落入近道`);
  }
  const barPos = hair.group.getObjectByName('race-rails').geometry.getAttribute('position');
  for (let i = 0; i < barPos.count; i += 4) {
    const mx = (barPos.getX(i) + barPos.getX(i + 2)) / 2;
    const mz = (barPos.getZ(i) + barPos.getZ(i + 2)) / 2;
    assert.equal(hair._railInShortcut(mx, mz), false, `主道护栏横梁 #${i} 落入近道`);
  }
}

// 两条赛道间距充足，互不干扰
let minGap = Infinity;
for (const a of loop.points) for (const b of hair.points) {
  minGap = Math.min(minGap, Math.hypot(a.x - b.x, a.z - b.z));
}
assert.ok(minGap > 200, `两条赛道距离过近 ${minGap.toFixed(1)}m`);

// 近道行驶仿真：沿近道中心线前进，投影稳定、不被护栏弹回、检查点推进、加速带触发
const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
const ctrl = new RaceController({ scene, world, camera, track: hair, onEvent: () => {} });
const cfg = RACE_CARS[0], car = new THREE.Group();
car.userData.vehicleConfig = cfg;
assert.equal(ctrl.start({ car, config: cfg, mode: 'free', slot: 0 }), true);
for (const sc of hair.shortcuts) {
  ctrl.cpIndex = Math.max(0, Math.floor(sc.entryS / hair.totalLength * 12) - 1);
  ctrl.prevS = sc.entryS - 0.5;
  ctrl.nitro = 0;
  let onSc = 0, maxPush = 0, padHit = false;
  for (let i = 0; i < sc.points.length; i++) {
    const p = sc.points[i];
    car.position.set(p.x, 0.16, p.z);
    let near = hair.nearestOnTrack(p.x, p.z, ctrl.trackHint);
    ctrl.trackHint = near.idx;
    if (near.shortcut === sc.id && near.scS > 20 && near.scS < sc.totalLength - 20) onSc++;
    ctrl._collideWalls(near, 1 / 60);
    maxPush = Math.max(maxPush, Math.hypot(car.position.x - p.x, car.position.z - p.z));
    if (ctrl.mode === 'free' && !ctrl.freeExitOpen) ctrl._updateProgress(1 / 60, near);
    ctrl._updateBoostPads(1 / 60);
    if (ctrl.padBoostTimer > 0) padHit = true;
  }
  const midCount = sc.points.filter(p => p.s > 20 && p.s < sc.totalLength - 20).length;
  assert.ok(onSc >= midCount * 0.85, `${sc.id} 中心线投影不稳定 (${onSc}/${midCount})`);
  assert.ok(maxPush < 1.0, `${sc.id} 中心线被护栏弹开 ${maxPush.toFixed(2)}m`);
  assert.ok(padHit, `${sc.id} 加速带未触发`);
  assert.ok(ctrl.cpIndex > 0, `${sc.id} 通过后检查点未推进`);
}
// 近道与主道并集碰撞：在旧版立柱冲突点（sc-chicane 39m）不应被弹回或反复减速卡死
{
  const sc = hair.shortcuts.find(s => s.id === 'sc-chicane');
  const p = sc.points.find(q => q.s > 36 && q.s < 42);
  const nx = Math.cos(p.heading), nz = -Math.sin(p.heading);
  ctrl.speed = 32;
  ctrl.wallCooldown = 0;
  let maxPush = 0;
  for (let k = 0; k < 12; k++) {
    ctrl.car.position.set(p.x + nx * 5, 0.16, p.z + nz * 5);
    const near = hair.nearestOnTrack(ctrl.car.position.x, ctrl.car.position.z, ctrl.trackHint);
    ctrl._collideWalls(near, 1 / 60);
    maxPush = Math.max(maxPush, Math.hypot(ctrl.car.position.x - (p.x + nx * 5), ctrl.car.position.z - (p.z + nz * 5)));
  }
  assert.ok(maxPush < 0.01, `分叉/汇合处被护栏弹开 ${maxPush.toFixed(2)}m`);
  assert.ok(ctrl.speed > 28, `分叉处被反复减速至卡死 (${ctrl.speed.toFixed(1)}m/s)`);
}
// 一键复位：车在草地/偏离赛道时回到最近路面中心并回正朝向、清零速度
{
  const sc = hair.shortcuts.find(s => s.id === 'sc-hairpin');
  const p = sc.points[Math.floor(sc.points.length / 2)];
  ctrl.speed = 40; ctrl.slip = 0.3; ctrl.drifting = true; ctrl.nitroTimer = 2;
  const snx = Math.cos(p.heading), snz = -Math.sin(p.heading);
  ctrl.car.position.set(p.x + snx * 9, 0.16, p.z + snz * 9);
  assert.equal(ctrl.resetToTrack(), true);
  assert.ok(Math.hypot(ctrl.car.position.x - p.x, ctrl.car.position.z - p.z) < 1.0, '复位未回到近道中心');
  assert.equal(ctrl.speed, 0);
  assert.equal(ctrl.drifting, false);
  assert.equal(ctrl.nitroTimer, 0);
  assert.ok(Math.abs(wrap(ctrl.yaw - p.heading)) < 0.02, '复位朝向未回正');
}
// 近道擦栏：只推回越界量、不瞬移、不强行回正朝向、不骤降速度（消除「自动复位」体感）
{
  const sc = hair.shortcuts.find(s => s.id === 'sc-hairpin');
  const p = sc.points[Math.floor(sc.points.length * 0.45)];
  const nx = Math.cos(p.heading), nz = -Math.sin(p.heading);
  const limit = sc.width / 2 + 2.0;
  const startX = p.x + nx * (limit + 1.2), startZ = p.z + nz * (limit + 1.2);
  ctrl.car.position.set(startX, 0.16, startZ);
  ctrl.yaw = p.heading + 0.18;
  ctrl.velYaw = ctrl.yaw;
  ctrl.speed = 45;
  ctrl.slip = 0;
  ctrl.wallCooldown = 0;
  const before = ctrl.car.position.clone(), beforeYaw = ctrl.yaw;
  const near = hair.nearestOnTrack(startX, startZ, ctrl.trackHint);
  ctrl._collideWalls(near, 1 / 60);
  const push = Math.hypot(ctrl.car.position.x - before.x, ctrl.car.position.z - before.z);
  assert.ok(push <= 1.35, `近道擦栏被瞬移 ${push.toFixed(2)}m`);
  assert.ok(Math.abs(wrap(ctrl.yaw - beforeYaw)) < 0.02, `近道擦栏被强行回正 ${Math.abs(wrap(ctrl.yaw - beforeYaw)).toFixed(3)}rad`);
  assert.ok(ctrl.speed > 40, `近道擦栏骤降速度至 ${ctrl.speed.toFixed(1)}m/s`);
  assert.ok(near.dist <= limit + 0.05, '近道擦栏后仍越界');
}
// _projectOpen 横向距离口径必须与欧氏距离一致（急弯处旧版用线段起点会造成误判）
for (const sc of hair.shortcuts) {
  for (const p of sc.points) {
    const nx = Math.cos(p.heading), nz = -Math.sin(p.heading);
    const r = hair._projectOpen(sc.points, p.x + nx * 3, p.z + nz * 3);
    assert.ok(Math.abs(Math.abs(r.lateral) - r.dist) < 0.05, `${sc.id} 急弯横向距离计算偏差 ${Math.abs(Math.abs(r.lateral) - r.dist).toFixed(2)}m`);
  }
}
ctrl.stop();

loop.dispose();
hair.dispose();

console.log(`RACE TRACKS TEST PASS · ${Object.keys(TRACKS).length} 条赛道 / ${mh.hairpins.length} 个短促发夹 (最小 R ${mh.minR.toFixed(1)}m) / 近道省距 ${saveList.join(', ')}m / 赛道间距 ${minGap.toFixed(0)}m`);
