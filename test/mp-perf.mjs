import * as THREE from 'three';
import assert from 'node:assert/strict';
import { MultiplayerSession } from '../src/multiplayer.js';

// 最小 Canvas 桩：仅用于校验标签数量，无需真实像素绘制
globalThis.document = {
  createElement: () => ({
    width: 0, height: 0,
    getContext: () => ({
      clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {},
      closePath() {}, fill() {}, stroke() {}, fillRect() {}, fillText() {}
    })
  })
};

const scene = new THREE.Scene();
const mk = (x, z) => {
  const g = new THREE.Group();
  g.position.set(x, 100, z);
  scene.add(g);
  return g;
};
const flight = { pos: new THREE.Vector3(0, 100, 0), config: { id: 'f16', name: 'F-16 战隼' }, yaw: 0, pitch: 0, roll: 0, speed: 200, throttle: 1, hp: 3 };
const ac = { root: mk(0, 0), parts: { jets: [] }, wheelNodes: [] };
const traffic = { planes: Array.from({ length: 60 }, (_, i) => ({ holder: mk(i * 300, 0), ref: { name: 'XM' + i }, stage: 0 })) };
const enemy = {
  fighters: Array.from({ length: 12 }, (_, i) => ({ holder: mk(i * 600, 300), stage: 0, hp: 3 })),
  soldiers: Array.from({ length: 80 }, (_, i) => ({ holder: mk(i * 300, 200), stage: 0 })),
  vehicles: Array.from({ length: 20 }, (_, i) => ({ holder: mk(i * 200, 400), stage: 0 })),
  barrels: Array.from({ length: 30 }, (_, i) => ({ holder: mk(i * 150, 100), stage: 0 })),
  wingmen: [], enemyMissiles: []
};
const world = {
  traffic, life: { entities: Array.from({ length: 120 }, (_, i) => ({ holder: mk(i * 120, 500), kind: 'car', stage: 0 })) },
  groundHeight: () => 0, isOverRunway: () => false, isOverLandingZone: () => false
};
let sends = 0;
const net = { connected: true, transport: 'webrtc', sendInput() {}, sendControl() {}, sendSnapshot() { sends++; }, ping() {} };
const mp = new MultiplayerSession({
  net, scene, getWorld: () => world, getFlight: () => flight, getAircraft: () => ac,
  getMissiles: () => null, getEnemy: () => enemy, hooks: {}
});
mp.active = true;
mp.role = 'host';
mp.running = true;
mp.guestFlight = { pos: new THREE.Vector3(200, 100, 100), config: { id: 'f22' }, speed: 200, throttle: 1, hp: 3 };
mp.guestPlaneId = 'f22';
mp.guestCfg = { name: 'F-22 猛禽' };
mp.guestRef = { alive: false }; // 跳过物理仿真，专注验证快照频率

const s0 = mp._buildSnapshot(); // tick 0: 含低频实体
const s1 = mp._buildSnapshot(); // tick 1: 仅玩家/弹道
const b0 = JSON.stringify(s0).length, b1 = JSON.stringify(s1).length;
console.log('snapshot bytes: slowTick=', b0, 'fastOnly=', b1, 'ratio=', (b1 / b0).toFixed(2));
assert.ok(b1 < b0 * 0.45, '高频快照应显著小于含 NPC 的低频快照');
assert.ok(s0.tr.filter(x => x === null).length > 20, '远距离民航应被裁剪为 null');
assert.ok(s0.es.filter(x => x === null).length > 30, '远距离敌兵应被裁剪为 null');
assert.equal(s1.tr, undefined, '非低频帧不应携带民航数组');

// 中继模式降频：1 秒内 10Hz 而非 20Hz
net.transport = 'relay';
sends = 0;
for (let i = 0; i < 20; i++) mp.updateHost(0.05, i * 50);
console.log('relay snapshots/sec:', sends);
assert.ok(sends >= 9 && sends <= 11, '中继模式应约 10Hz');

// 标签只保留两名玩家
mp.updateTags(new THREE.PerspectiveCamera(58, 2, 0.6, 120000));
const visible = mp.tags.items.filter(it => it.sprite.visible);
console.log('visible player tags:', visible.length, visible.map(it => it.key));
assert.ok(visible.length <= 2, '联机标签不得超过 2 个');
assert.ok(visible.every(it => it.key.startsWith('我 ·') || it.key.includes('队友')), '标签仅限玩家');

// 抖动自适应插值延迟
mp.active = true;
mp.role = 'guest';
mp.slowQueue.length = 0;
for (let i = 0; i < 20; i++) {
  mp.applySnapshot({ t: i, p: [], evts: [] });
  await new Promise(r => setTimeout(r, 25));
}
console.log('adaptive interpDelay:', mp.interpDelay.toFixed(3));
assert.ok(mp.interpDelay >= 0.08 && mp.interpDelay <= 0.22);
console.log('MP PERF TEST PASS');
