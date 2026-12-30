import assert from 'node:assert/strict';
import * as THREE from 'three';
import { RaceController } from '../src/race.js';
import { RACE_CARS } from '../src/config.js';

// Node 端无浏览器 localStorage：用内存 Map 兜底，覆盖幽灵/成绩持久化链路
const kv = new Map();
globalThis.localStorage = {
  getItem: (k) => (kv.has(k) ? kv.get(k) : null),
  setItem: (k, v) => kv.set(k, String(v))
};

const L = 1200, R = 100;
const sampleAt = (t) => {
  const a = (((t % 1) + 1) % 1) * L;
  const th = a / L * Math.PI * 2;
  // 前进方向 (-sin heading, -cos heading) = 圆切线 (-sin th, cos th)
  return { x: Math.cos(th) * R, z: Math.sin(th) * R, y: 0, heading: Math.PI - th, s: a };
};
const track = {
  id: 'xm-loop', built: true, totalLength: L, width: 20,
  exitGap: { start: 12, end: 78, side: 1 },
  checkpoints: Array.from({ length: 12 }, (_, i) => ({ index: i, s: i / 12 * L })),
  boostPads: [{ t: 0.14, s: 0.14 * L, ...sampleAt(0.14), cd: 0 }],
  points: [],
  sample: sampleAt,
  nearestOnTrack(x, z) {
    const th = ((Math.atan2(z, x) / (Math.PI * 2)) % 1 + 1) % 1 * Math.PI * 2;
    const px = Math.cos(th) * R, pz = Math.sin(th) * R, heading = Math.PI - th;
    const nx = Math.cos(heading), nz = -Math.sin(heading);
    return {
      s: th / (Math.PI * 2) * L, dist: Math.abs(Math.hypot(x, z) - R),
      lateral: (x - px) * nx + (z - pz) * nz, idx: 0, heading, x: px, z: pz, y: 0
    };
  },
  getGridSlot(slot = 0) {
    return { ...sampleAt(1 - (18 + slot * 13) / L), y: 0 };
  }
};
const world = { groundHeight: () => 0 };
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera();
const makeCtrl = () => new RaceController({ scene, world, camera, track, onEvent: () => {} });
const cfg = RACE_CARS.find(c => c.id === 'race-formula');
const car = new THREE.Group();
car.userData.vehicleConfig = cfg;

// 1. 起跑：3 名 AI 在发车位、名次 1/4、全部位于赛道上
const c = makeCtrl();
assert.equal(c.start({ car, config: cfg, mode: 'time-trial', slot: 0 }), true);
assert.equal(c.ai.length, 3);
assert.equal(c.racers, 4);
assert.equal(c.position, 1);
assert.ok(c.ai.every(a => a.unwrapped < 0), 'AI 起跑应在玩家后方');
assert.ok(c.ai.every(a => Math.abs(Math.hypot(a.mesh.position.x, a.mesh.position.z) - R) < 6), 'AI 未贴合赛道');
assert.ok(track.boostPads.length === 1);

// 2. AI 推进与名次：起跑第 1，AI 超过后名次按累计推进距离准确下降
c._updateRank({ s: c.startS });
assert.equal(c.position, 1, '起跑时 AI 在后方，玩家应第 1');
const before = c.ai[0].unwrapped;
for (let i = 0; i < 60; i++) c._updateAi(1 / 60);
assert.ok(c.ai[0].unwrapped > before, 'AI 未推进');
c._updateRank({ s: c.startS });
assert.equal(c.position, 4, '玩家静止 1s 后 3 名 AI 均超越，应为第 4');
c.ai.forEach(a => { a.unwrapped = -30; });
c.ai[0].unwrapped = 50;
c._updateRank({ s: c.startS });
assert.equal(c.position, 2, '仅 1 名 AI 领先时应为第 2');

// 3. 加速带：首次触发加气提速，冷却内不重复触发
const pad = track.boostPads[0];
c.car.position.set(pad.x, 0, pad.z);
c._updateBoostPads(1 / 60);
assert.equal(c.nitro, 12);
assert.ok(c.padBoostTimer > 0);
assert.ok(c.speed >= 9);
c._updateBoostPads(1 / 60);
assert.equal(c.nitro, 12, '冷却期内不应重复加气');

// 4. 幽灵轨迹：采样、最快单圈保存、下一局自动加载回放模型
c._recordGhost(0.25);
assert.equal(c.ghostSamples.length, 1);
assert.equal(c.ghostSamples[0].length, 5);
for (let i = 0; i < 4; i++) c._recordGhost(0.25);
c.elapsed = 30;
c.lapStart = 0;
c.cpIndex = 11;
c.prevS = L - 5;
c._updateProgress(1 / 60, { s: 2, dist: 0 });
const rec = JSON.parse(kv.get('xiaomao-race-records-v1'));
assert.ok(Array.isArray(rec.ghost) && rec.ghost.length >= 4, '最快单圈幽灵轨迹未保存');
assert.deepEqual(c.ghostData, rec.ghost, '新圈应立即回放新幽灵');
const c2 = makeCtrl();
assert.equal(c2.start({ car: new THREE.Group(), config: cfg, mode: 'time-trial' }), true);
assert.ok(c2.ghostMesh, '下一局未加载幽灵车模型');
c2._updateGhost();
assert.equal(c2.ghostMesh.visible, true);

// 5. 结算：排行榜含玩家与 3 名 AI，个人历史成绩入库
let summary = null;
const c3 = new RaceController({ scene, world, camera, track, onEvent: (t, d) => { if (t === 'finish') summary = d; } });
c3.start({ car: new THREE.Group(), config: cfg, mode: 'time-trial' });
c3.ai.forEach(a => { a.unwrapped = -30; a.totalTime = 40; a.speed = 60; });
c3.elapsed = 95;
c3.bestLap = 30;
c3.driftScore = 420;
c3.nitroCount = 5;
c3.finish();
assert.ok(summary && summary.board.length === 4, '结算排行榜行数错误');
assert.equal(summary.board.filter(r => r.self).length, 1);
assert.equal(summary.position, 1);
assert.ok(summary.history.length >= 1, '历史成绩未写入');

// 6. 护栏碰撞：即使从边缘冲出，也必须被约束在赛道宽度内并减速
{
  const tips = [];
  const cc = new RaceController({ scene, world, camera, track, onEvent: (t, d) => { if (t === 'tip') tips.push(d.text); } });
  cc.start({ car: new THREE.Group(), config: cfg, mode: 'free' });
  cc.speed = 60;
  cc.car.position.set(R + 40, 0, 0); // 强行放在赛道外 40m
  cc.update(1 / 60);
  const near = track.nearestOnTrack(cc.car.position.x, cc.car.position.z);
  assert.ok(Math.abs(near.lateral) <= track.width / 2 + 2.01, `撞墙后仍在赛道外 ${near.lateral}`);
  assert.ok(cc.speed < 40, `撞墙未减速 ${cc.speed}`);
  assert.ok(tips.some(t => t.includes('护栏')), '撞墙未提示');
  cc.stop();
}

// 7. stop 清理：AI / 幽灵网格移除，加速带冷却复位
c3.stop();
assert.equal(c3.ai.length, 0);
assert.equal(c3.ghostMesh, null);
assert.equal(track.boostPads[0].cd, 0);

// 8. 车车软碰撞：玩家与 AI 重叠时被分离并减速提示，冷却内不重复刷提示
{
  const tips = [];
  const cc = new RaceController({ scene, world, camera, track, onEvent: (t, d) => { if (t === 'tip') tips.push(d.text); } });
  cc.start({ car: new THREE.Group(), config: cfg, mode: 'time-trial' });
  cc.speed = 60;
  const a = cc.ai[0];
  cc.car.position.set(a.mesh.position.x + 1.2, 0, a.mesh.position.z + 0.6);
  assert.equal(cc._collideCars(1 / 60), true, '未检测到与 AI 的碰撞');
  const dist = Math.hypot(cc.car.position.x - a.mesh.position.x, cc.car.position.z - a.mesh.position.z);
  assert.ok(dist >= 3.59, `碰撞后未分离，间距 ${dist}`);
  assert.equal(cc.carHitCount, 1);
  assert.ok(cc.speed < 60, '碰撞未减速');
  assert.ok(tips.some(t => t.includes('碰到')), '碰撞未提示');
  assert.ok(Math.abs(a.laneOffset) > 0.01, 'AI 未横向让位');
  cc.car.position.set(a.mesh.position.x + 1.0, 0, a.mesh.position.z);
  cc._collideCars(1 / 60);
  assert.equal(cc.carHitCount, 1, '冷却期内不应重复计数/提示');
  cc.stop();
}

// 9. AI 之间软避让：贴近时后车横向偏移并降速，且始终保持在赛道内
{
  const cc = new RaceController({ scene, world, camera, track, onEvent: () => {} });
  cc.start({ car: new THREE.Group(), config: cfg, mode: 'time-trial' });
  cc.ai[0].unwrapped = 40; cc.ai[0].laneOffset = 0; cc.ai[0].lane = 0;
  cc.ai[1].unwrapped = 41; cc.ai[1].laneOffset = 0; cc.ai[1].lane = 0;
  for (let i = 0; i < 10; i++) cc._updateAi(1 / 60);
  assert.ok(Math.abs(cc.ai[0].laneOffset) > 0.2, 'AI 后车未横向避让');
  assert.ok(cc.ai[0].avoidSlow > 0, 'AI 后车未减速让位');
  assert.ok(cc.ai.every(x => Math.abs(x.lane + x.laneOffset) <= 7.81), 'AI 避让超出护栏安全范围');
  cc.stop();
}

// 7. 自由模式：顺序跑完一圈开放终点右侧出口，驶出后进入自由世界不再受护栏约束
{
  const events = [];
  const cf = new RaceController({ scene, world, camera, track, onEvent: (t) => events.push(t) });
  assert.equal(cf.start({ car: new THREE.Group(), config: cfg, mode: 'free' }), true);
  assert.equal(cf.ai.length, 0, '自由模式不应生成 AI');
  assert.equal(cf.freeExitOpen, false);
  // 未跑完一圈：试图从出口冲出仍会被护栏挡回（碰撞按车体实际位置计算）
  const gapP = sampleAt(40 / L), gapNx = Math.cos(gapP.heading), gapNz = -Math.sin(gapP.heading);
  cf.car.position.set(gapP.x + gapNx * 20, 0, gapP.z + gapNz * 20);
  const nearGap = { ...gapP, s: 40, dist: 20, lateral: 20 };
  cf._collideWalls(nearGap, 1 / 60);
  assert.ok(Math.abs(nearGap.dist - 12) < 0.02, `一圈未完成时出口应仍受护栏约束 (${nearGap.dist.toFixed(2)})`);
  // 顺序通过 12 个检查点完成一圈
  cf.prevS = 0;
  const p = sampleAt(0);
  cf.car.position.set(p.x, 0, p.z);
  for (let k = 1; k <= 12; k++) {
    const q = sampleAt(k / 12);
    cf._updateProgress(1 / 60, { s: (k / 12) * L, dist: 0, lateral: 0 });
    cf.prevS = (k / 12) * L;
  }
  assert.equal(cf.freeExitOpen, true, '自由模式一圈后应开放出口');
  assert.equal(cf.finished, false, '自由模式不应触发计时结算');
  assert.ok(events.includes('freeExit'), '未发出出口开放事件');
  // 出口开放后从缺口右侧开出
  cf.car.position.set(gapP.x + gapNx * 14, 0, gapP.z + gapNz * 14);
  const out1 = { ...gapP, s: 40, dist: 14, lateral: 14 };
  cf._collideWalls(out1, 1 / 60);
  assert.equal(out1.dist, 14, '出口开放后不应把车拉回赛道');
  assert.equal(cf.freeRoam, false);
  cf.car.position.set(gapP.x + gapNx * 25, 0, gapP.z + gapNz * 25);
  const out2 = { ...gapP, s: 40, dist: 25, lateral: 25 };
  cf._collideWalls(out2, 1 / 60);
  assert.equal(cf.freeRoam, true, '驶出足够距离后应进入自由世界');
  assert.ok(events.includes('freeRoam'), '未发出自由世界事件');
  // 自由世界中远离赛道也不再受约束
  const far = { ...sampleAt(0.5), s: 600, dist: 200, lateral: 200 };
  cf.car.position.set(far.x, 0, far.z);
  cf._collideWalls(far, 1 / 60);
  assert.equal(far.dist, 200, '自由世界不应把车拉回赛道');
  cf.stop();
}

// 8. 计时赛跑完一圈不开放出口，仍保持护栏约束
{
  const ct = makeCtrl();
  ct.start({ car: new THREE.Group(), config: cfg, mode: 'time-trial' });
  ct.prevS = 0;
  for (let k = 1; k <= 12; k++) {
    ct._updateProgress(1 / 60, { s: (k / 12) * L, dist: 0, lateral: 0 });
    ct.prevS = (k / 12) * L;
    if (ct.finished) break;
  }
  assert.equal(ct.freeExitOpen, false, '计时赛不应开放自由出口');
  assert.equal(ct.lap, 2, '计时赛一圈后应进入第 2 圈');
  ct.stop();
}

console.log('RACE M3 TEST PASS · AI 推进/名次/加速带/护栏/车车碰撞/AI 避让/自由出口/幽灵轨迹/排行榜/清理全部通过');
