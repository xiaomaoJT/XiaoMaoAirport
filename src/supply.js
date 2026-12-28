import * as THREE from 'three';

/** 维修点中央的绿色十字标记（始终面向镜头，便于远距离辨认） */
function crossTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  g.fillStyle = '#eafff4';
  g.fillRect(26, 8, 12, 48);
  g.fillRect(8, 26, 48, 12);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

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
    // 少量机体维修点：绿色光环 + 十字标识，与密集琥珀色弹药环区分
    this.repairRingMat = new THREE.MeshStandardMaterial({
      color: '#4ef2a8', emissive: '#22c987', emissiveIntensity: 0.95,
      roughness: 0.3, metalness: 0.35
    });
    this.repairInnerMat = new THREE.MeshBasicMaterial({ color: '#d6ffec', toneMapped: false });
    this.repairBeamMat = new THREE.MeshBasicMaterial({
      color: '#4ef2a8', transparent: true, opacity: 0.18,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
    });
    this.repairCoreMat = new THREE.MeshBasicMaterial({ color: '#9effd2', toneMapped: false });
    this.crossTex = crossTexture();
    this.crossMat = new THREE.SpriteMaterial({
      map: this.crossTex, color: '#eafff4', transparent: true,
      depthWrite: false, toneMapped: false
    });

    this.points = [];       // 固定点（机场 + 空中网格）
    this.dynamic = [];      // 动态点（主机权威，随玩家航向刷新）
    this.mode = 'easy';
    this.time = 0;
    this._seed = 20261226;
    this._cooldown = 0;
    this._dynTimer = 0;
    this._repairSpawnCd = 0;
  }

  _rand() {
    this._seed = (this._seed * 1664525 + 1013904223) >>> 0;
    return this._seed / 4294967296;
  }

  _makePoint(x, y, z, kind, radius = 260) {
    const isRepair = kind === 'repair';
    const group = new THREE.Group();
    group.position.set(x, y, z);
    const ring = new THREE.Mesh(this.ringGeo, isRepair ? this.repairRingMat : this.ringMat);
    ring.rotation.x = Math.PI / 2;
    const inner = new THREE.Mesh(this.innerGeo, isRepair ? this.repairInnerMat : this.innerMat);
    inner.rotation.x = Math.PI / 2;
    const beam = new THREE.Mesh(this.beamGeo, isRepair ? this.repairBeamMat : this.beamMat);
    beam.position.y = 110;
    const core = new THREE.Mesh(this.coreGeo, isRepair ? this.repairCoreMat : this.coreMat);
    core.position.y = 18;
    group.add(ring, inner, beam, core);
    let cross = null;
    if (isRepair) {
      cross = new THREE.Sprite(this.crossMat);
      cross.position.y = 18;
      cross.scale.setScalar(26);
      group.add(cross);
    }
    if (kind === 'ground' || (isRepair && radius >= 300)) {
      group.scale.setScalar(1.15);
    }
    this.root.add(group);
    return {
      pos: new THREE.Vector3(x, y, z), kind, radius, group, ring, core, cross,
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

    // 机场地面补给点：部分作为机体维修点（与弹药点错开），低空/降落即可触发
    (this.map?.airports || []).forEach((ap, idx) => {
      const y = this.getHeight(ap.x, ap.z) + 30;
      const isRepair = idx % 2 === 0;
      const p = this._makePoint(ap.x, y, ap.z, isRepair ? 'repair' : 'ground', 300);
      p.label = `${ap.code || ap.name} ${isRepair ? '维修点' : '补给点'}`;
      p.fullRepair = true;
      this.points.push(p);
    });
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

    // 少量固定空中维修环（4 个象限各 1 个，明显少于弹药环），受损后可定向前往
    for (const x of [-7500, 7500]) {
      for (const z of [-7500, 7500]) {
        const y = this.getHeight(x, z) + 300;
        const p = this._makePoint(x, y, z, 'repair', 290);
        p.label = '空中维修环';
        this.points.push(p);
      }
    }
  }

  /** 按玩家当前方位维持 4 个前方动态补给点（普通模式），受损时额外刷 1 个前方维修环 */
  _refreshDynamic(flight, opts = {}) {
    if (this.mode !== 'normal' || !flight?.pos) return;
    const pos = flight.pos;
    const yaw = flight.yaw || 0;
    const fwd = new THREE.Vector3(-Math.sin(yaw), 0, -Math.cos(yaw));
    const alive = this.dynamic.filter(p => !p.consumed && p.pos.distanceTo(pos) < 9000);
    for (const p of this.dynamic) {
      if (!alive.includes(p)) { this._removePoint(p); }
    }
    this.dynamic = alive;
    let ammoCount = this.dynamic.filter(p => p.kind !== 'repair').length;
    while (ammoCount < 4) {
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
      ammoCount++;
    }
    // 受损时在前方投放 1 个绿色维修环，避免孩子因找不到维修点而迫降失败
    const liveRepair = this.dynamic.some(p => p.kind === 'repair' && !p.consumed);
    const damaged = (opts.playerHp ?? 1) < (opts.playerMaxHp ?? 1);
    if (damaged && !liveRepair && this._repairSpawnCd <= 0) {
      const dist = 2000 + Math.random() * 1600;
      const spread = (Math.random() - 0.5) * 0.9;
      const dx = fwd.x * Math.cos(spread) - fwd.z * Math.sin(spread);
      const dz = fwd.x * Math.sin(spread) + fwd.z * Math.cos(spread);
      const x = THREE.MathUtils.clamp(pos.x + dx * dist, -29000, 29000);
      const z = THREE.MathUtils.clamp(pos.z + dz * dist, -29000, 29000);
      const y = this.getHeight(x, z) + 200 + Math.random() * 260;
      const p = this._makePoint(x, y, z, 'repair', 300);
      p.label = '前方维修环';
      p.dynamic = true;
      this.dynamic.push(p);
      this._repairSpawnCd = 25;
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
      const kind = item[3] === 'repair' ? 'repair' : 'air';
      const p = this._makePoint(item[0], item[1], item[2], kind, 300);
      p.label = kind === 'repair' ? '前方维修环' : '前方补给环';
      p.dynamic = true;
      this.dynamic.push(p);
    }
  }

  getDynamicPoints() {
    return this.dynamic.filter(p => !p.consumed).map(p => [
      Math.round(p.pos.x), Math.round(p.pos.y), Math.round(p.pos.z), p.kind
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
    if (this._repairSpawnCd > 0) this._repairSpawnCd = Math.max(0, this._repairSpawnCd - dt);
    this._dynTimer += dt;
    if (this.mode === 'normal' && this._dynTimer >= 0.4) {
      this._dynTimer = 0;
      this._refreshDynamic(flight, opts);
    }

    const targets = [{
      pos: flight.pos, onGround: flight.onGround, speed: flight.speed, missiles, who: 'host',
      hp: opts.playerHp ?? 1, maxHp: opts.playerMaxHp ?? 1
    }];
    for (const t of opts.extraTargets || []) {
      if (t?.pos && t?.missiles) targets.push({ hp: 0, maxHp: 1, ...t, who: t.who || 'guest' });
    }
    const points = [...this.dynamic, ...this.points];
    for (const tgt of targets) {
      const groundY = this.getHeight(tgt.pos.x, tgt.pos.z);
      const alt = tgt.pos.y - groundY;
      for (const p of points) {
        if (p.consumed || p.cooldown > 0) continue;
        // 满血时保留维修环，留给真正受损的时候
        if (p.kind === 'repair' && !p.fullRepair && (tgt.hp ?? 0) >= (tgt.maxHp ?? 1)) continue;
        if (p.kind === 'ground') {
          const canGround = this.mode === 'hard'
            ? (tgt.onGround || (alt < 35 && (tgt.speed || 0) < 100))
            : (alt < 180);
          if (!canGround) continue;
        }
        if (p.pos.distanceTo(tgt.pos) > p.radius + 40) continue;
        const refilled = tgt.missiles?.refillAmmo?.() || false;
        const isRepair = p.kind === 'repair' || !!p.fullRepair;
        p.consumed = true;
        p.cooldown = isRepair ? 26 : 18;
        p.group.visible = false;
        this._cooldown = 0.8;
        this.onSupply?.({
          pos: p.pos.clone(), label: p.label, refilled, kind: p.kind, who: tgt.who,
          repair: isRepair, fullRepair: !!p.fullRepair, amount: 1
        });
        break;
      }
    }
  }

  dispose() {
    for (const p of [...this.points, ...this.dynamic]) this._removePoint(p);
    this.points = [];
    this.dynamic = [];
    for (const g of [this.ringGeo, this.innerGeo, this.beamGeo, this.coreGeo]) g.dispose();
    for (const m of [this.ringMat, this.innerMat, this.beamMat, this.coreMat,
      this.repairRingMat, this.repairInnerMat, this.repairBeamMat, this.repairCoreMat, this.crossMat]) m.dispose();
    this.crossTex?.dispose();
    this.scene.remove(this.root);
  }
}
