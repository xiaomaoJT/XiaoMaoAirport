import * as THREE from 'three';
import { loadGLB } from './gltf-loader.js';

/**
 * 空中加油机系统：2 架加油机沿机场间固定航路巡航，尾锥下方伸出加油软管。
 * 玩家进入锥套半径并保持对接数秒即可补满燃油与弹药，对接及补给期间受护盾保护。
 * 主机权威结算；Guest 端按快照同步加油机位置，回放对接事件。
 */
export class RefuelSystem {
  constructor(scene, map, getHeight, opts = {}) {
    this.scene = scene;
    this.map = map;
    this.getHeight = getHeight || (() => 0);
    this.onRefuel = opts.onRefuel || null;
    this.root = new THREE.Group();
    this.root.name = 'refuel-system';
    scene.add(this.root);
    this.time = opts.time || 0;
    this.tankers = [];
    this.model = null;
    this.cooldown = 0;
    this.dockTimer = 0;
    this.docking = false;
    this._init();
  }

  _init() {
    const ap = this.map?.airports?.[0] || { x: 0, z: 0 };
    const basketGeo = new THREE.OctahedronGeometry(7, 1);
    const basketMat = new THREE.MeshBasicMaterial({ color: '#ffcf66', toneMapped: false });
    const ringGeo = new THREE.TorusGeometry(18, 1.4, 8, 24);
    const ringMat = new THREE.MeshBasicMaterial({ color: '#ffae42', transparent: true, opacity: 0.8 });
    for (let i = 0; i < 2; i++) {
      const holder = new THREE.Group();
      const basket = new THREE.Mesh(basketGeo, basketMat);
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.rotation.x = Math.PI / 2;
      basket.position.set(0, -3.5, 26);
      ring.position.copy(basket.position);
      holder.add(basket, ring);
      const fallback = new THREE.Group();
      const body = new THREE.Mesh(
        new THREE.CylinderGeometry(2.4, 2.4, 38, 8).rotateX(Math.PI / 2),
        new THREE.MeshStandardMaterial({ color: '#e8eff6', metalness: 0.4, roughness: 0.45 })
      );
      const wing = new THREE.Mesh(
        new THREE.BoxGeometry(40, 0.6, 6),
        new THREE.MeshStandardMaterial({ color: '#c9d6e2', metalness: 0.4, roughness: 0.45 })
      );
      wing.position.z = -2;
      fallback.add(body, wing);
      holder.add(fallback);
      this.root.add(holder);
      this.tankers.push({
        holder, basket, ring, fallback,
        angle: i * Math.PI + 0.6,
        radius: 8200 + i * 2600,
        altitude: 780 + i * 180,
        pos: new THREE.Vector3(),
        yaw: 0,
        center: new THREE.Vector3(ap.x, 0, ap.z)
      });
    }
    // 异步替换为 CC0 空中加油机模型（失败时保留程序化备用机）
    loadGLB('./models/aerial-refueling-tanker-plane.glb').then(raw => {
      const box = new THREE.Box3().setFromObject(raw);
      const size = box.getSize(new THREE.Vector3());
      const longest = Math.max(size.x, size.y, size.z) || 1;
      const scale = 42 / longest; // 归一到约 42m 翼展/机身
      for (const t of this.tankers) {
        const inst = raw.clone(true);
        inst.scale.setScalar(scale);
        const b2 = new THREE.Box3().setFromObject(inst);
        const c = b2.getCenter(new THREE.Vector3());
        inst.position.set(-c.x, -b2.min.y, -c.z);
        inst.traverse(o => { if (o.isMesh) { o.castShadow = false; o.receiveShadow = false; } });
        t.fallback.visible = false;
        t.holder.add(inst);
      }
    }).catch(() => {});
  }

  /** 固定确定性航路，两端各自按同一公式计算位置，不依赖本地帧率 */
  _advance(dt) {
    this.time += dt;
    for (const t of this.tankers) {
      t.angle += dt * 0.019;
      const x = t.center.x + Math.cos(t.angle) * t.radius;
      const z = t.center.z + Math.sin(t.angle) * t.radius;
      const y = Math.max(t.altitude, this.getHeight(x, z) + 260);
      t.pos.set(x, y, z);
      t.holder.position.copy(t.pos);
      // 切线方向 ( -sin a, 0, cos a )；模型机头朝 -Z 时 rotation.y = π - a
      t.yaw = Math.PI - t.angle;
      t.holder.rotation.y = t.yaw;
      t.ring.rotation.z += dt * 1.4;
      t.basket.position.y = -3.5 + Math.sin(this.time * 2.4 + t.angle) * 0.6;
    }
  }

  getTankerSnapshots() {
    return this.tankers.map(t => [
      Math.round(t.pos.x), Math.round(t.pos.y), Math.round(t.pos.z), Math.round(t.yaw * 100)
    ]);
  }

  applyTankerSnapshots(list) {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < Math.min(list.length, this.tankers.length); i++) {
      const d = list[i];
      if (!Array.isArray(d) || d.length < 3) continue;
      const t = this.tankers[i];
      t.pos.set(d[0], d[1], d[2]);
      t.holder.position.copy(t.pos);
      if (d[3] !== undefined) t.holder.rotation.y = d[3] / 100;
      t.ring.rotation.z += 0.03;
    }
  }

  /** 主机权威：检测本机与联机客机是否进入加油锥套并完成对接 */
  update(dt, flight, missiles, opts = {}) {
    this._advance(dt);
    if (this.cooldown > 0) this.cooldown = Math.max(0, this.cooldown - dt);
    this.dockTimers = this.dockTimers || new Map();
    if (opts.authority === false || !flight?.pos) return null;
    const targets = [{ pos: flight.pos, mode: flight.mode, state: flight, missiles, who: 'host' }];
    for (const e of opts.extraTargets || []) {
      if (e?.pos && e?.state) targets.push({ ...e, mode: e.state.mode, who: e.who || 'guest' });
    }
    let hostResult = null;
    for (const tgt of targets) {
      const mode = tgt.mode || {};
      const radius = mode.refuelRadius || 115;
      const need = mode.refuelSeconds || 2.8;
      const groundY = this.getHeight(tgt.pos.x, tgt.pos.z);
      let near = null;
      for (const t of this.tankers) {
        const basket = t.pos.clone().add(new THREE.Vector3(
          Math.sin(t.holder.rotation.y) * 26, -3.5, Math.cos(t.holder.rotation.y) * 26
        ));
        if (tgt.pos.distanceTo(basket) < radius) { near = { tanker: t, basket }; break; }
      }
      const canDock = !!near && tgt.pos.y > groundY + 60 && (tgt.state.fuel ?? 1) < 0.98;
      const timer = Math.max(0, (this.dockTimers.get(tgt.who) || 0) + (canDock ? dt : -dt * 1.5));
      this.dockTimers.set(tgt.who, timer);
      // 对接期间即开启护盾，避免加油过程中被击落
      if (canDock) tgt.state.refuelShieldTimer = Math.max(tgt.state.refuelShieldTimer || 0, 2.0);
      if (tgt.who === 'host') { this.docking = canDock; this.dockTimer = timer; }
      if (canDock && timer >= need) {
        tgt.state.fuel = 1;
        tgt.state.refuelShieldTimer = 3.5;
        tgt.missiles?.refillAmmo?.();
        this.dockTimers.set(tgt.who, 0);
        if (tgt.who === 'host') { this.docking = false; this.dockTimer = 0; }
        this.onRefuel?.({ pos: near.basket, kind: 'air', tanker: near.tanker, who: tgt.who });
        if (tgt.who === 'host') hostResult = { ok: true, kind: 'air', progress: 1 };
      }
    }
    return hostResult;
  }

  dispose() {
    this.scene.remove(this.root);
    this.tankers = [];
  }
}
