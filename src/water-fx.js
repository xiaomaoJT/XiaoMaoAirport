import * as THREE from 'three';

/** 森林灭火任务的低空洒水粒子：从机身下方洒向火场，水滴下落并淡出 */
export class WaterDropFX {
  constructor(scene, count = 36) {
    this.scene = scene;
    this.group = new THREE.Group();
    this.group.name = 'water-drop-fx';
    scene.add(this.group);
    this.geo = new THREE.SphereGeometry(2.6, 6, 5);
    this.drops = [];
    for (let i = 0; i < count; i++) {
      const mesh = new THREE.Mesh(this.geo, new THREE.MeshBasicMaterial({
        color: '#9ee8ff', transparent: true, opacity: 0.72,
        depthWrite: false, toneMapped: false
      }));
      mesh.visible = false;
      this.group.add(mesh);
      this.drops.push({ mesh, life: 0, vel: new THREE.Vector3() });
    }
    this.cursor = 0;
    this.emitAcc = 0;
  }

  emit(dt, from, to) {
    this.emitAcc += dt;
    while (this.emitAcc >= 0.035) {
      this.emitAcc -= 0.035;
      const d = this.drops[this.cursor++ % this.drops.length];
      const t = Math.random() * 0.6;
      d.life = 1.2 + Math.random() * 0.5;
      d.mesh.position.set(
        from.x + (to.x - from.x) * t + (Math.random() - 0.5) * 24,
        from.y - 4 - Math.random() * 8,
        from.z + (to.z - from.z) * t + (Math.random() - 0.5) * 24
      );
      d.vel.set((Math.random() - 0.5) * 6, -22 - Math.random() * 10, (Math.random() - 0.5) * 6);
      d.mesh.scale.setScalar(0.8 + Math.random() * 0.8);
      d.mesh.material.opacity = 0.72;
      d.mesh.visible = true;
    }
  }

  update(dt) {
    for (const d of this.drops) {
      if (d.life <= 0) continue;
      d.life -= dt;
      if (d.life <= 0) { d.mesh.visible = false; continue; }
      d.mesh.position.addScaledVector(d.vel, dt);
      d.mesh.material.opacity = 0.72 * Math.min(1, d.life / 0.45);
    }
  }

  dispose() {
    this.scene.remove(this.group);
    for (const d of this.drops) d.mesh.material.dispose();
    this.geo.dispose();
  }
}
