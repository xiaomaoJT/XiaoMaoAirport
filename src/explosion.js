import * as THREE from 'three';

/**
 * 撞击 / 坠毁爆炸特效
 *
 * 面向 6 岁孩子：视觉冲击力足够明显，但用「火球 + 烟花式火星 + 蒸汽云」
 * 的卡通写实风格，不做血腥或恐怖画面；配合柔和语音安抚，避免吓到孩子。
 *
 * 由纯几何体 + 少量粒子组成，触发一次约 4 秒，结束后自动回收。
 */
export class Explosion {
  constructor(scene) {
    this.scene = scene;
    this.root = new THREE.Group();
    this.root.visible = false;
    this.scene.add(this.root);
    this.parts = [];
    this.age = 0;
    this.active = false;
    this.shake = 0;
    this._tmp = new THREE.Vector3();
  }

  clear() {
    for (const p of this.parts) {
      p.mesh.geometry?.dispose();
      p.mesh.material?.dispose();
      this.root.remove(p.mesh);
    }
    this.parts = [];
  }

  /** 在 pos 处引爆；scale 按机型大小调节 */
  trigger(pos, scale = 1) {
    this.clear();
    this.age = 0;
    this.active = true;
    this.shake = 1.0;
    this.root.visible = true;
    this.root.position.copy(pos);
    const s = THREE.MathUtils.clamp(scale, 0.7, 2.4);

    // 1. 核心火球：快速膨胀 → 淡出
    const core = new THREE.Mesh(
      new THREE.IcosahedronGeometry(6 * s, 2),
      new THREE.MeshBasicMaterial({ color: '#ffcf5c', transparent: true, opacity: 0.95, depthWrite: false })
    );
    this.root.add(core);
    this.parts.push({ mesh: core, kind: 'core', vel: new THREE.Vector3(), from: 0.2, to: 3.4 * s, life: 1.15 });

    // 2. 橙色内焰与冲击波环
    const halo = new THREE.Mesh(
      new THREE.SphereGeometry(9 * s, 16, 12),
      new THREE.MeshBasicMaterial({ color: '#ff6b2b', transparent: true, opacity: 0.62, depthWrite: false })
    );
    this.root.add(halo);
    this.parts.push({ mesh: halo, kind: 'halo', vel: new THREE.Vector3(), from: 0.3, to: 2.6 * s, life: 0.85 });

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.8 * s, 1.3 * s, 32),
      new THREE.MeshBasicMaterial({ color: '#ffd79a', transparent: true, opacity: 0.7, side: THREE.DoubleSide, depthWrite: false })
    );
    ring.rotation.x = -Math.PI / 2;
    this.root.add(ring);
    this.parts.push({ mesh: ring, kind: 'ring', vel: new THREE.Vector3(), from: 0.5, to: 16 * s, life: 0.8 });

    // 3. 火星粒子（向外飞散 + 受重力）
    const sparkGeo = new THREE.IcosahedronGeometry(0.9 * s, 0);
    for (let i = 0; i < 26; i++) {
      const a = Math.random() * Math.PI * 2;
      const e = (Math.random() - 0.25) * 1.2;
      const sp = (14 + Math.random() * 26) * s;
      const mat = new THREE.MeshBasicMaterial({
        color: Math.random() > 0.45 ? '#ffb23d' : '#ff5a2b',
        transparent: true, opacity: 1, depthWrite: false
      });
      const m = new THREE.Mesh(sparkGeo.clone(), mat);
      this.root.add(m);
      this.parts.push({
        mesh: m, kind: 'spark',
        vel: new THREE.Vector3(Math.cos(a) * Math.cos(e) * sp, Math.sin(e) * sp + 8 * s, Math.sin(a) * Math.cos(e) * sp),
        from: 0.8 + Math.random() * 0.8, to: 0.08, life: 0.9 + Math.random() * 0.9
      });
    }
    sparkGeo.dispose();

    // 4. 黑烟团（缓慢上升膨胀，最后消散）
    const smokeGeo = new THREE.IcosahedronGeometry(3.2 * s, 1);
    for (let i = 0; i < 22; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = (3 + Math.random() * 10) * s;
      const mat = new THREE.MeshStandardMaterial({
        color: i % 3 === 0 ? '#6d747c' : '#3b4148',
        roughness: 1, transparent: true, opacity: 0.72, depthWrite: false
      });
      const m = new THREE.Mesh(smokeGeo.clone(), mat);
      m.position.set((Math.random() - 0.5) * 4 * s, (Math.random() - 0.5) * 3 * s, (Math.random() - 0.5) * 4 * s);
      this.root.add(m);
      this.parts.push({
        mesh: m, kind: 'smoke',
        vel: new THREE.Vector3(Math.cos(a) * sp, (6 + Math.random() * 9) * s, Math.sin(a) * sp),
        from: 0.5 + Math.random() * 0.5, to: 3.2 + Math.random() * 1.8, life: 2.6 + Math.random() * 1.4
      });
    }
    smokeGeo.dispose();

    // 5. 机身碎片（抛物线下落）
    const debrisGeo = new THREE.BoxGeometry(2.0 * s, 0.5 * s, 1.4 * s);
    for (let i = 0; i < 14; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = (8 + Math.random() * 18) * s;
      const mat = new THREE.MeshStandardMaterial({ color: '#d8e3ec', roughness: 0.5, metalness: 0.4, transparent: true, opacity: 1 });
      const m = new THREE.Mesh(debrisGeo.clone(), mat);
      m.rotation.set(Math.random() * 6, Math.random() * 6, Math.random() * 6);
      this.root.add(m);
      this.parts.push({
        mesh: m, kind: 'debris',
        vel: new THREE.Vector3(Math.cos(a) * sp, (5 + Math.random() * 14) * s, Math.sin(a) * sp),
        spin: new THREE.Vector3(Math.random() * 6 - 3, Math.random() * 6 - 3, Math.random() * 6 - 3),
        from: 1, to: 1, life: 2.8 + Math.random() * 0.8
      });
    }
    debrisGeo.dispose();
  }

  /** 每帧更新；返回相机震动强度 */
  update(dt) {
    if (!this.active) return 0;
    this.age += dt;
    let alive = 0;
    const g = 18;
    for (const p of this.parts) {
      const t = this.age / p.life;
      if (t >= 1) {
        p.mesh.visible = false;
        continue;
      }
      alive++;
      p.mesh.visible = true;
      const ease = 1 - Math.pow(1 - Math.min(1, t), 3);
      const sc = p.from + (p.to - p.from) * ease;
      if (p.kind === 'core' || p.kind === 'halo' || p.kind === 'smoke') {
        p.mesh.scale.setScalar(sc);
      } else if (p.kind === 'ring') {
        p.mesh.scale.setScalar(sc);
      } else {
        p.mesh.scale.setScalar(Math.max(0.05, 1 - t * 0.6));
      }
      if (p.kind === 'spark' || p.kind === 'debris') {
        p.vel.y -= g * dt;
        p.mesh.position.addScaledVector(p.vel, dt);
        if (p.spin) {
          p.mesh.rotation.x += p.spin.x * dt;
          p.mesh.rotation.y += p.spin.y * dt;
          p.mesh.rotation.z += p.spin.z * dt;
        }
      } else if (p.kind === 'smoke') {
        p.mesh.position.addScaledVector(p.vel, dt);
        p.vel.multiplyScalar(1 - dt * 1.1);
      }
      p.mesh.material.opacity = (p.kind === 'smoke' ? 0.72 : 1) * (1 - t * t);
    }
    this.shake = Math.max(0, 1 - this.age / 1.1);
    if (alive === 0) {
      this.active = false;
      this.root.visible = false;
      this.clear();
    }
    return this.shake;
  }

  dispose() {
    this.clear();
    this.scene.remove(this.root);
  }
}
