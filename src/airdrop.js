import * as THREE from 'three';

/** 空投救援物资包：离机后开伞、飘向投放区，落地停留后淡出 */
export class AirdropSystem {
  constructor(scene, onLanded = null) {
    this.scene = scene;
    this.onLanded = onLanded;
    this.packs = [];
  }

  spawn(from, to, heavy = false) {
    const g = new THREE.Group();
    const size = heavy ? 7 : 5;
    const box = new THREE.Mesh(
      new THREE.BoxGeometry(size, size, size),
      new THREE.MeshStandardMaterial({ color: '#ff9b42', emissive: '#ff6b2e', emissiveIntensity: 0.35 })
    );
    g.add(box);

    const chute = new THREE.Group();
    const canopy = new THREE.Mesh(
      new THREE.SphereGeometry(size * 2.3, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.5),
      new THREE.MeshBasicMaterial({
        color: '#fff3d6', side: THREE.DoubleSide, transparent: true,
        opacity: 0.9, toneMapped: false
      })
    );
    canopy.position.y = size * 3.4;
    chute.add(canopy);
    const ropeMat = new THREE.LineBasicMaterial({ color: '#d8e4ee', transparent: true, opacity: 0.75 });
    for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const pts = [
        new THREE.Vector3(sx * size * 0.4, size * 0.5, sz * size * 0.4),
        new THREE.Vector3(sx * size * 1.6, size * 3.4, sz * size * 1.6)
      ];
      chute.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), ropeMat));
    }
    chute.scale.setScalar(0.1);
    g.add(chute);
    g.position.set(from.x, Math.max(from.y - 6, 20), from.z);
    this.scene.add(g);

    this.packs.push({
      group: g, box, chute, ropeMat,
      target: new THREE.Vector3(to.x, 0, to.z),
      groundY: to.y || 0,
      age: 0, landed: false, done: false, heavy
    });
  }

  update(dt) {
    for (const p of this.packs) {
      p.age += dt;
      if (p.landed) {
        p.rest = (p.rest || 0) + dt;
        if (p.rest > 4) {
          p.group.visible = false;
          p.done = true;
        }
        continue;
      }
      p.chute.scale.setScalar(0.1 + 0.9 * Math.min(1, p.age / 0.7));
      const dx = p.target.x - p.group.position.x;
      const dz = p.target.z - p.group.position.z;
      const horiz = Math.hypot(dx, dz);
      if (horiz > 1) {
        const step = Math.min(horiz, (p.heavy ? 14 : 18) * dt);
        p.group.position.x += dx / horiz * step;
        p.group.position.z += dz / horiz * step;
      }
      p.group.position.y += (p.heavy ? -11 : -13) * dt;
      p.group.rotation.y += dt * 0.35;
      if (p.group.position.y <= p.groundY + 3 || (horiz < 6 && p.age > 1.2)) {
        p.group.position.y = p.groundY + 3;
        p.landed = true;
        this.onLanded?.();
      }
    }
    this.packs = this.packs.filter(p => !p.done);
  }

  dispose() {
    const mats = new Set();
    for (const p of this.packs) {
      this.scene.remove(p.group);
      p.box.geometry.dispose();
      mats.add(p.box.material);
      p.chute.traverse(o => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) mats.add(o.material);
      });
      mats.add(p.ropeMat);
    }
    for (const m of mats) m.dispose();
    this.packs.length = 0;
  }
}
