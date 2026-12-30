import assert from 'node:assert/strict';
import * as THREE from 'three';
import { MissileSystem } from '../src/missiles.js';

// 纹理生成所需的最小 Canvas 桩
globalThis.document = {
  createElement: () => ({
    width: 0, height: 0,
    getContext: () => ({
      createRadialGradient: () => ({ addColorStop() {} }),
      fillRect() {}
    })
  })
};

const scene = new THREE.Scene();
const traffic = { getHeight: () => 0, getTargets: () => [] };
const sys = new MissileSystem(scene, traffic);
sys.reset(0, { unlimited: true, bomb: 6, missile: 0, gun: 0 });

const flight = {
  yaw: 0, pitch: 0, speed: 120,
  pos: new THREE.Vector3(0, 60, 0),
  config: { wingspan: 20, height: 6 }
};
assert.equal(sys.dropBomb(flight), true, '航弹投放失败');
assert.equal(sys.bombs.length, 1);
let landed = false;
for (let i = 0; i < 400 && !landed; i++) {
  sys.update(1 / 60);
  landed = sys.bombs.length === 0;
}
assert.ok(landed, '航弹未落地');
assert.equal(sys.firePatches.length, 1, '航弹触地后未生成持续火场');
const patch = sys.firePatches[0];
assert.ok(Math.abs(patch.group.position.y - 0.12) < 0.01, '火场未贴地');
assert.equal(patch.flames.length, 7, '火焰舌数量不足');
assert.equal(patch.smokes.length, 5, '烟柱数量不足');
assert.ok(patch.fireMat.uniforms.uOpacity.value > 0.25 && patch.fireMat.uniforms.uOpacity.value < 0.9, '初始火焰亮度异常');
assert.ok(sys.bursts.length >= 1, '缺少触地爆炸');

// 2 秒后仍在燃烧，火焰/余烬/暖光均可见且高于熄灭阈值
for (let i = 0; i < 120; i++) sys.update(1 / 60);
assert.equal(sys.firePatches.length, 1, '2 秒后火焰已提前熄灭');
assert.ok(patch.fireMat.uniforms.uOpacity.value > 0.15, '2 秒后火焰过暗');
assert.ok(patch.ember.material.opacity > 0.1, '余烬提前消失');
assert.ok(patch.glow.material.opacity > 0.1, '地面暖光提前消失');
assert.ok(patch.flames.some(f => f.mesh.visible && f.mesh.scale.y > 0.3), '火焰舌未持续跳动');

// 约 7.5 秒后自动清理，不残留网格与材质
for (let i = 0; i < 360; i++) sys.updateBursts(1 / 60);
assert.equal(sys.firePatches.length, 0, '火场到期未清理');
assert.equal(sys.root.children.length, 0, '火场残留场景节点');

// 高空引爆不应在地面凭空起火
sys._detonateBomb({ fxScale: 1 }, new THREE.Vector3(0, 120, 0));
assert.equal(sys.firePatches.length, 0, '高空引爆不应生成地面火场');
// 近地引爆应生成火场
sys._detonateBomb({ fxScale: 1 }, new THREE.Vector3(10, 4, 20));
assert.equal(sys.firePatches.length, 1, '近地引爆未生成地面火场');
sys.clear();
assert.equal(sys.firePatches.length, 0, 'clear 未清理火场');
assert.equal(sys.root.children.length, 0, 'clear 后仍有残留节点');

sys.dispose();
console.log('MISSILE GROUND FIRE TEST PASS · 航弹落地持续燃烧 7.5s / 火焰舌+余烬+暖光+烟柱 / 自动清理');
