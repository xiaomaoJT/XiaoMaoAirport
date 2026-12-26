import * as THREE from 'three';
import assert from 'node:assert/strict';
import { MultiplayerSession } from '../src/multiplayer.js';

const scene = new THREE.Scene();
const flight = {
  pos: new THREE.Vector3(), pitch: 0, yaw: 0, roll: 0, speed: 0, throttle: 0,
  hp: 3, onGround: false, crashed: false, pitchInput: 0, rollInput: 0, yawInput: 0,
  brakes: false, gear: 0, flaps: 0
};
const ac = { root: new THREE.Group(), parts: { jets: [] }, wheelNodes: [] };
scene.add(ac.root);
const trafficPlane = { holder: new THREE.Group(), ref: { name: 'XM218 波音 737' }, stage: 0 };
trafficPlane.holder.visible = true;
scene.add(trafficPlane.holder);
const world = {
  traffic: { planes: [trafficPlane] },
  life: { entities: [] },
  groundHeight: () => 0,
  isOverRunway: () => false,
  isOverLandingZone: () => false
};
const net = { connected: true, sendInput() {}, sendControl() {}, sendSnapshot() {}, ping() {} };
const mp = new MultiplayerSession({
  net, scene, getWorld: () => world, getFlight: () => flight, getAircraft: () => ac,
  getMissiles: () => null, getEnemy: () => null, hooks: {}
});
mp.active = true;
mp.role = 'guest';
mp.running = true;

const P = (who, x, yaw) => [who, 'f22', x * 10, 100 * 10, 0, 0, Math.round(yaw * 100), 0, 100 * 10, 50, 3, 0, 0];
const snap = (t, x, yaw, tx) => ({
  t, m: 'coop', s: { host: 0, guest: 0 }, w: null,
  p: [P('host', x * 0.5, yaw), P('guest', x, yaw)],
  tr: [[tx * 10, 300 * 10, 0, 0, 1, 0, 0, 0]],
  ef: null, es: null, ev: null, eb: null, ew: null, em: null, mm: null, mb: null,
  wl: null,
  gm: [[x * 10, 100 * 10, 0, 0, 1]],
  gb: [[x * 10, 100 * 10, 0, 0, 1, 50]],
  gt: null,
  evts: []
});

mp.snapQueue.push({ snap: snap(1, 0, 3.10, 0), at: 1000 });
mp.snapQueue.push({ snap: snap(2, 100, -3.10, 20), at: 1050 });

// renderT = now - 80；now=1080 → renderT=1000 → alpha=0；now=1130 → renderT=1050 → alpha=1
const xs = [];
for (let now = 1080; now <= 1130; now += 10) {
  mp.interpolate(0.01, now);
  xs.push(+flight.pos.x.toFixed(1));
}
console.log('interpolated guest X:', xs);
assert.equal(xs[0], 0);
assert.equal(xs[xs.length - 1], 100);
for (let i = 1; i < xs.length; i++) {
  assert.ok(xs[i] > xs[i - 1], '位置必须逐帧平滑增长');
  assert.ok(xs[i] - xs[i - 1] <= 25, '单帧不得出现 20Hz 阶跃跳变');
}
// 角度走最短弧：3.10 → -3.10 应跨过 π 附近，而不是倒退经过 0
mp.interpolate(0.01, 1105);
assert.ok(Math.abs(flight.yaw) > 3.0, `yaw 应跨 π 最短弧，实际 ${flight.yaw}`);
// 远端导弹/爆炸 FX 同步
assert.equal(mp.fxMissiles.length, 1);
assert.equal(mp.fxBursts.length, 1);
assert.equal(mp.fxMissiles[0].visible, true);
assert.equal(mp.fxTracers.length, 0);
console.log('yaw shortest-arc:', flight.yaw.toFixed(3));
console.log('FX synced:', mp.fxMissiles.length, mp.fxBursts.length);
console.log('MP INTERP TEST PASS');
