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
    // 维修点专用几何：更大的绿色光环 + 竖直光门 + 高光柱，远距离也能一眼认出
    this.repairRingGeo = new THREE.TorusGeometry(132, 9, 10, 36);
    this.repairInnerGeo = new THREE.TorusGeometry(104, 3, 8, 36);
    this.repairBeamGeo = new THREE.CylinderGeometry(16, 16, 520, 12, 1, true);
    this.repairCoreGeo = new THREE.OctahedronGeometry(24, 0);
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
      color: '#5cffb6', emissive: '#19e58c', emissiveIntensity: 1.65,
      roughness: 0.22, metalness: 0.3
    });
    this.repairInnerMat = new THREE.MeshBasicMaterial({ color: '#eafff5', toneMapped: false });
    this.repairBeamMat = new THREE.MeshBasicMaterial({
      color: '#4ef2a8', transparent: true, opacity: 0.26,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
    });
    this.repairCoreMat = new THREE.MeshBasicMaterial({ color: '#b8ffdc', toneMapped: false });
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
    const ring = new THREE.Mesh(isRepair ? this.repairRingGeo : this.ringGeo, isRepair ? this.repairRingMat : this.ringMat);
    ring.rotation.x = Math.PI / 2;
    const inner = new THREE.Mesh(isRepair ? this.repairInnerGeo : this.innerGeo, isRepair ? this.repairInnerMat : this.innerMat);
    inner.rotation.x = Math.PI / 2;
    const beam = new THREE.Mesh(isRepair ? this.repairBeamGeo : this.beamGeo, isRepair ? this.repairBeamMat : this.beamMat);
    beam.position.y = isRepair ? 260 : 110;
    const core = new THREE.Mesh(isRepair ? this.repairCoreGeo : this.coreGeo, isRepair ? this.repairCoreMat : this.coreMat);
    core.position.y = isRepair ? 24 : 18;
    group.add(ring, inner, beam, core);
    let cross = null, ringV = null;
    if (isRepair) {
      // 竖直光环做成「可穿越的门」，从侧面远距离也能辨认；配合大十字与高光柱
      ringV = new THREE.Mesh(this.repairRingGeo, this.repairRingMat);
      ringV.rotation.y = Math.PI / 2;
      ringV.scale.setScalar(0.82);
      group.add(ringV);
      cross = new THREE.Sprite(this.crossMat);
      cross.position.y = 38;
      cross.scale.setScalar(72);
      group.add(cross);
      group.scale.setScalar(1.2);
    } else if (kind === 'ground') {
      group.scale.setScalar(1.15);
    }
    this.root.add(group);
    return {
      pos: new THREE.Vector3(x, y, z), kind, radius, group, ring, core, cross, ringV,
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
    this._repairSpawnCd = 0;
    const groundOnly = mode === 'hard';

    // 机场维修点：所有地图机场均设绿色维修点（弹药无限的简单模式也保留，
    // 否则玩家受损后完全看不到恢复点）。低空掠过或降落即可全修并补满弹药
    (this.map?.airports || []).forEach((ap) => {
      const y = this.getHeight(ap.x, ap.z) + 30;
      const p = this._makePoint(ap.x, y, ap.z, 'repair', 340);
      p.label = `${ap.code || ap.name} 机场维修点`;
      p.fullRepair = true;
      this.points.push(p);
    });

    // 固定空中维修环：8 个均匀分布在主要空域，明显少于弹药环但随时可见，
    // 受损后总能找到就近的绿色维修环或等待前方动态投放
    for (const x of [-15000, 0, 15000]) {
      for (const z of [-15000, 0, 15000]) {
        if (x === 0 && z === 0) continue;
        const nearAirport = (this.map?.airports || []).some(ap => Math.hypot(ap.x - x, ap.z - z) < 2200);
        if (nearAirport) continue;
        const y = this.getHeight(x, z) + 300;
        const p = this._makePoint(x, y, z, 'repair', 330);
        p.label = '空中维修环';
        this.points.push(p);
      }
    }
    if (mode === 'easy') return;

    if (!groundOnly) {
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
  }

  /** 普通模式维持 4 个前方动态弹药点；任意模式受损时立即在前方投放 1 个绿色维修环 */
  _refreshDynamic(flight, opts = {}) {
    if (!flight?.pos) return;
    const pos = flight.pos;
    const yaw = flight.yaw || 0;
    const fwd = new THREE.Vector3(-Math.sin(yaw), 0, -Math.cos(yaw));
    const alive = this.dynamic.filter(p => !p.consumed && p.pos.distanceTo(pos) < 9000);
    for (const p of this.dynamic) {
      if (!alive.includes(p)) this._removePoint(p);
    }
    this.dynamic = alive;
    if (this.mode === 'normal') {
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
    }
    // 受损时在前方 1.8~2.6 km 投放绿色维修环；满血时清理，避免误导
    const damaged = (opts.playerHp ?? 1) < (opts.playerMaxHp ?? 1);
    const liveRepair = this.dynamic.find(p => p.kind === 'repair' && !p.consumed);
    if (!damaged) {
      if (liveRepair) {
        this._removePoint(liveRepair);
        this.dynamic = this.dynamic.filter(p => p !== liveRepair);
      }
      return;
    }
    if (liveRepair && liveRepair.pos.distanceTo(pos) > 1400) return;
    if (liveRepair) {
      this._removePoint(liveRepair);
      this.dynamic = this.dynamic.filter(p => p !== liveRepair);
    }
    if (this._repairSpawnCd > 0) return;
    const dist = 1800 + Math.random() * 800;
    const spread = (Math.random() - 0.5) * 0.7;
    const dx = fwd.x * Math.cos(spread) - fwd.z * Math.sin(spread);
    const dz = fwd.x * Math.sin(spread) + fwd.z * Math.cos(spread);
    const x = THREE.MathUtils.clamp(pos.x + dx * dist, -29000, 29000);
    const z = THREE.MathUtils.clamp(pos.z + dz * dist, -29000, 29000);
    const y = Math.max(this.getHeight(x, z) + 140, pos.y + (Math.random() - 0.5) * 160);
    const p = this._makePoint(x, y, z, 'repair', 360);
    p.label = '前方维修环';
    p.dynamic = true;
    this.dynamic.push(p);
    this._repairSpawnCd = 10;
  }

  /** Guest 端按主机快照同步动态点（含受损时的维修环） */
  setDynamicPoints(list) {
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

  /** 供小地图与 HUD 指引使用：所有有效维修点坐标 */
  getRepairPoints() {
    const out = [];
    for (const p of [...this.dynamic, ...this.points]) {
      if (p.consumed || p.cooldown > 0) continue;
      if (p.kind !== 'repair' && !p.fullRepair) continue;
      out.push({ pos: p.pos, label: p.label || '维修点', dynamic: p.dynamic, fullRepair: !!p.fullRepair });
    }
    return out;
  }

  /** 主机权威：检测经过补给点并补满弹药；extraTargets 供联机客机同步补给 */
  update(dt, flight, missiles, opts = {}) {
    this.time += dt;
    if (this._cooldown > 0) this._cooldown = Math.max(0, this._cooldown - dt);
    if (this.mode === 'easy' || !flight?.pos) return;

    // 动画与距离剔除（维修环数量少且更醒目，可见距离放宽到 12km，避免玩家看不到）
    for (const p of [...this.points, ...this.dynamic]) {
      if (p.cooldown > 0) {
        p.cooldown = Math.max(0, p.cooldown - dt);
        if (p.cooldown === 0) p.consumed = false;
      }
      const isRepair = p.kind === 'repair' || !!p.fullRepair;
      const near = p.pos.distanceTo(flight.pos) < (isRepair ? 12000 : 7500);
      p.group.visible = near && p.cooldown <= 0;
      if (!near || p.cooldown > 0) continue;
      p.ring.rotation.z += dt * (isRepair ? 1.35 : 0.9);
      if (p.ringV) p.ringV.rotation.x += dt * 0.75;
      if (isRepair) p.ring.scale.setScalar(1 + Math.sin(this.time * 3.4 + p.pos.x * 0.005) * 0.07);
      p.core.rotation.y += dt * 1.6;
      p.core.position.y = (isRepair ? 24 : 18) + Math.sin(this.time * 2.6 + p.pos.x * 0.01) * 5;
    }

    if (opts.authority === false) return; // Guest 只渲染，不结算
    if (this._repairSpawnCd > 0) this._repairSpawnCd = Math.max(0, this._repairSpawnCd - dt);
    this._dynTimer += dt;
    if (this._dynTimer >= 0.4) {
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
    for (const g of [this.ringGeo, this.innerGeo, this.beamGeo, this.coreGeo,
      this.repairRingGeo, this.repairInnerGeo, this.repairBeamGeo, this.repairCoreGeo]) g.dispose();
    for (const m of [this.ringMat, this.innerMat, this.beamMat, this.coreMat,
      this.repairRingMat, this.repairInnerMat, this.repairBeamMat, this.repairCoreMat, this.crossMat]) m.dispose();
    this.crossTex?.dispose();
    this.scene.remove(this.root);
  }
}
