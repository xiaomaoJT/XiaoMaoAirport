import * as THREE from 'three';

/**
 * 补给点系统（弹药 / 燃油 / 维修 共用点位）：
 *  - 简单：不生成补给点，弹药无限
 *  - 普通：机场地面点 + 密集高空点 + 按飞行位置动态刷新的前方补给环，经过即补满
 *  - 困难：仅机场地面补给点，需降落或低空低速掠过
 * 主机权威结算；Guest 端按快照同步动态点位置并回放补给事件。
 */
export class SupplySystem {
  constructor(scene, map, getHeight, opts = {}) {
    this.scene = scene;
    this.map = map;
    this.getHeight = getHeight || (() => 0);
    this.onSupply = opts.onSupply || null;
    this.root = new THREE.Group();
    this.root.name = 'supply-system';
    scene.add(this.root);

    this.ringGeo = new THREE.TorusGeometry(90, 6, 10, 32);
    this.innerGeo = new THREE.TorusGeometry(72, 2.2, 8, 32);
    this.beamGeo = new THREE.CylinderGeometry(6, 6, 220, 8, 1, true);
    this.coreGeo = new THREE.OctahedronGeometry(14, 0);
    this.ringMat = new THREE.MeshStandardMaterial({
      color: '#ffd15a', emissive: '#ff9f2e', emissiveIntensity: 0.9,
      roughness: 0.3, metalness: 0.35
    });
    this.innerMat = new THREE.MeshBasicMaterial({ color: '#fff6cf', toneMapped: false });
    this.beamMat = new THREE.MeshBasicMaterial({
      color: '#ffd06a', transparent: true, opacity: 0.16,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
    });
    this.coreMat = new THREE.MeshBasicMaterial({ color: '#fff3b0', toneMapped: false });

    this.points = [];       // 固定点（机场 + 空中网格）
    this.dynamic = [];      // 动态点（主机权威，随玩家航向刷新）
    this.mode = 'easy';
    this.time = 0;
    this._seed = 20261226;
    this._cooldown = 0;
    this._dynTimer = 0;
  }

  _rand() {
    this._seed = (this._seed * 1664525 + 1013904223) >>> 0;
    return this._seed / 4294967296;
  }

  _makePoint(x, y, z, kind, radius = 260) {
    const group = new THREE.Group();
    group.position.set(x, y, z);
    const ring = new THREE.Mesh(this.ringGeo, this.ringMat);
    ring.rotation.x = Math.PI / 2;
    const inner = new THREE.Mesh(this.innerGeo, this.innerMat);
    inner.rotation.x = Math.PI / 2;
    const beam = new THREE.Mesh(this.beamGeo, this.beamMat);
    beam.position.y = 110;
    const core = new THREE.Mesh(this.coreGeo, this.coreMat);
    core.position.y = 18;
    group.add(ring, inner, beam, core);
    if (kind === 'ground') {
      group.scale.setScalar(1.15);
      ring.material = this.ringMat;
    }
    this.root.add(group);
    return {
      pos: new THREE.Vector3(x, y, z), kind, radius, group, ring, core,
      cooldown: 0, consumed: false, dynamic: false
    };
  }

  _removePoint(p) {
    this.root.remove(p.group);
  }

  configure(mode = 'easy') {
    for (const p of this.points) this._removePoint(p);
    for (const p of this.dynamic) this._removePoint(p);
    this.points = [];
    this.dynamic = [];
    this.mode = mode;
    this._seed = 20261226;
    if (mode === 'easy') return;
    const groundOnly = mode === 'hard';

    // 机场地面补给点：跑道端外侧，低空/降落即可触发
    for (const ap of this.map?.airports || []) {
      const y = this.getHeight(ap.x, ap.z) + 30;
      const p = this._makePoint(ap.x, y, ap.z, 'ground', 300);
      p.label = `${ap.code || ap.name} 补给点`;
      this.points.push(p);
    }
    if (groundOnly) return;

    // 高密度空中补给环：覆盖主要空域，按确定性网格分布，保证到处都容易遇到
    const span = 21000, step = 7000;
    for (let gx = -span; gx <= span; gx += step) {
      for (let gz = -span; gz <= span; gz += step) {
        const x = gx + (this._rand() - 0.5) * 2600;
        const z = gz + (this._rand() - 0.5) * 2600;
        const y = this.getHeight(x, z) + 240 + this._rand() * 420;
        const nearAirport = (this.map?.airports || []).some(ap => Math.hypot(ap.x - x, ap.z - z) < 1800);
        if (nearAirport) continue;
        const p = this._makePoint(x, y, z, 'air', 290);
        p.label = '空中补给环';
        this.points.push(p);
      }
    }
  }

  /** 按玩家当前方位维持 4 个前方动态补给点（普通模式） */
  _refreshDynamic(flight) {
    if (this.mode !== 'normal' || !flight?.pos) return;
    const pos = flight.pos;
    const yaw = flight.yaw || 0;
    const fwd = new THREE.Vector3(-Math.sin(yaw), 0, -Math.cos(yaw));
    const alive = this.dynamic.filter(p => !p.consumed && p.pos.distanceTo(pos) < 9000);
    for (const p of this.dynamic) {
      if (!alive.includes(p)) { this._removePoint(p); }
    }
    this.dynamic = alive;
    while (this.dynamic.length < 4) {
      const dist = 2600 + Math.random() * 3400;
      const spread = (Math.random() - 0.5) * 1.7;
      const dx = fwd.x * Math.cos(spread) - fwd.z * Math.sin(spread);
      const dz = fwd.x * Math.sin(spread) + fwd.z * Math.cos(spread);
      const x = THREE.MathUtils.clamp(pos.x + dx * dist, -29000, 29000);
      const z = THREE.MathUtils.clamp(pos.z + dz * dist, -29000, 29000);
      const y = this.getHeight(x, z) + 220 + Math.random() * 440;
      const p = this._makePoint(x, y, z, 'air', 300);
      p.label = '前方补给环';
      p.dynamic = true;
      this.dynamic.push(p);
    }
  }

  /** Guest 端按主机快照同步动态点 */
  setDynamicPoints(list) {
    if (this.mode !== 'normal') return;
    const want = Array.isArray(list) ? list : [];
    for (const p of this.dynamic) this._removePoint(p);
    this.dynamic = [];
    for (const item of want) {
      if (!Array.isArray(item) || item.length < 3) continue;
      const p = this._makePoint(item[0], item[1], item[2], 'air', 300);
      p.dynamic = true;
      this.dynamic.push(p);
    }
  }

  getDynamicPoints() {
    return this.dynamic.filter(p => !p.consumed).map(p => [
      Math.round(p.pos.x), Math.round(p.pos.y), Math.round(p.pos.z)
    ]);
  }

  /** 主机权威：检测经过补给点并补满弹药；extraTargets 供联机客机同步补给 */
  update(dt, flight, missiles, opts = {}) {
    this.time += dt;
    if (this._cooldown > 0) this._cooldown = Math.max(0, this._cooldown - dt);
    if (this.mode === 'easy' || !flight?.pos) return;

    // 动画与距离剔除（只渲染 7.5km 内的补给点，避免全图 50+ 光环拖慢 iPad）
    for (const p of [...this.points, ...this.dynamic]) {
      if (p.cooldown > 0) {
        p.cooldown = Math.max(0, p.cooldown - dt);
        if (p.cooldown === 0) p.consumed = false;
      }
      const near = p.pos.distanceTo(flight.pos) < 7500;
      p.group.visible = near && p.cooldown <= 0;
      if (!near || p.cooldown > 0) continue;
      p.ring.rotation.z += dt * 0.9;
      p.core.rotation.y += dt * 1.6;
      p.core.position.y = 18 + Math.sin(this.time * 2.6 + p.pos.x * 0.01) * 5;
    }

    if (opts.authority === false) return; // Guest 只渲染，不结算
    this._dynTimer += dt;
    if (this.mode === 'normal' && this._dynTimer >= 0.4) {
      this._dynTimer = 0;
      this._refreshDynamic(flight);
    }

    const targets = [{ pos: flight.pos, onGround: flight.onGround, speed: flight.speed, missiles, who: 'host' }];
    for (const t of opts.extraTargets || []) {
      if (t?.pos && t?.missiles) targets.push({ ...t, who: t.who || 'guest' });
    }
    const points = [...this.dynamic, ...this.points];
    for (const tgt of targets) {
      const groundY = this.getHeight(tgt.pos.x, tgt.pos.z);
      const alt = tgt.pos.y - groundY;
      for (const p of points) {
        if (p.consumed || p.cooldown > 0) continue;
        if (p.kind === 'ground') {
          const canGround = this.mode === 'hard'
            ? (tgt.onGround || (alt < 35 && (tgt.speed || 0) < 100))
            : (alt < 180);
          if (!canGround) continue;
        }
        if (p.pos.distanceTo(tgt.pos) > p.radius + 40) continue;
        const refilled = tgt.missiles?.refillAmmo?.() || false;
        p.consumed = true;
        p.cooldown = 18;
        p.group.visible = false;
        this._cooldown = 0.8;
        this.onSupply?.({ pos: p.pos.clone(), label: p.label, refilled, kind: p.kind, who: tgt.who });
        break;
      }
    }
  }

  dispose() {
    for (const p of [...this.points, ...this.dynamic]) this._removePoint(p);
    this.points = [];
    this.dynamic = [];
    for (const g of [this.ringGeo, this.innerGeo, this.beamGeo, this.coreGeo]) g.dispose();
    for (const m of [this.ringMat, this.innerMat, this.beamMat, this.coreMat]) m.dispose();
    this.scene.remove(this.root);
  }
}
