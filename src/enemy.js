import * as THREE from 'three';
import { createAircraft } from './aircraft.js';
import { PLANES } from './config.js';
import { stageFromHp } from './damage.js';

/**
 * 敌军对战系统（首页「敌军」Tab 开启，默认关闭）
 *
 * 内容：
 *  - 敌军飞机：接近 → 导弹/机炮攻击 → 近距脱离 → 盘旋再进攻；被击毁后补班
 *  - 敌军士兵：在起始机坪旁扎营，玩家下飞机后开火；可被枪械/近战/燃烧瓶/手榴弹击毁
 *  - 燃油桶：受击三阶段，爆炸后范围伤害并可连锁引爆
 *  - 我方僚机：编队跟随玩家，自动攻击敌军飞机/地面目标；可被击落并补班
 *  - 敌方导弹：可被摇杆急转/加速甩掉，或被干扰弹诱骗
 *  - 统一目标契约：getTargets / applyHit / checkHit，接入玩家导弹与机炮目标池
 *
 * 所有敌军与僚机均遵守三阶段受击：冒烟 → 着火 → 爆炸。
 */

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const wrapPi = (a) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();
const _v5 = new THREE.Vector3();

/** GLB 到达前的程序化喷气机占位（机头朝 -Z） */
function makeFallbackJet(color, scale = 1) {
  const g = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.45, metalness: 0.35, emissive: color, emissiveIntensity: 0.22 });
  const dark = new THREE.MeshStandardMaterial({ color: '#1d2a38', roughness: 0.5, metalness: 0.4 });
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.75 * scale, 5.2 * scale, 4, 8), mat);
  body.rotation.x = Math.PI / 2; g.add(body);
  const nose = new THREE.Mesh(new THREE.ConeGeometry(0.75 * scale, 2.4 * scale, 8), mat);
  nose.rotation.x = -Math.PI / 2; nose.position.z = -4.2 * scale; g.add(nose);
  const wing = new THREE.Mesh(new THREE.BoxGeometry(8.4 * scale, 0.16 * scale, 2.0 * scale), mat);
  wing.position.set(0, 0, 0.4 * scale); g.add(wing);
  const tail = new THREE.Mesh(new THREE.BoxGeometry(3.2 * scale, 0.14 * scale, 1.0 * scale), mat);
  tail.position.set(0, 0.2 * scale, 3.2 * scale); g.add(tail);
  const fin = new THREE.Mesh(new THREE.BoxGeometry(0.16 * scale, 2.1 * scale, 1.3 * scale), dark);
  fin.position.set(0, 1.1 * scale, 3.1 * scale); g.add(fin);
  const glass = new THREE.Mesh(new THREE.SphereGeometry(0.5 * scale, 8, 6), new THREE.MeshStandardMaterial({ color: '#9fdcff', emissive: '#2b7ea8', emissiveIntensity: 0.5, roughness: 0.2 }));
  glass.scale.set(0.9, 0.7, 1.6); glass.position.set(0, 0.55 * scale, -2.2 * scale); g.add(glass);
  return g;
}

export class EnemySystem {
  constructor({ scene, world, level, fx = null, camp = null, burst = null, hooks = {} }) {
    this.scene = scene;
    this.world = world;
    this.level = level;
    this.fx = fx || world?.damageFX || null;
    this.camp = camp || { x: 0, y: 0, z: 0 };
    this.burstFn = burst;
    this.hooks = hooks || {};
    this.disposed = false;

    this.root = new THREE.Group();
    this.root.name = 'enemy-system';
    scene.add(this.root);

    this.clock = 0;
    this.kills = 0;
    this.losses = 0;
    this.playerHp = level.playerHp;
    this.playerMaxHp = level.playerHp;
    this.playerDown = false;
    this.wingTargetShare = level.wingmanTargetShare ?? (level.id === 'hard' ? 0.35 : level.id === 'normal' ? 0.25 : 0.12);
    this.enemyTurnRate = level.enemyTurnRate ?? (level.id === 'easy' ? 0.72 : level.id === 'hard' ? 1.12 : 0.92);
    this.enemySpeed = level.enemySpeed ?? (level.id === 'easy' ? 140 : level.id === 'hard' ? 190 : 165);

    this.flareMax = level.flareCharges;
    this.flareCharges = level.flareCharges;
    this.flareCooldown = 0;
    this.flareRegen = 0;

    this.fighters = [];
    this.soldiers = [];
    this.barrels = [];
    this.wingmen = [];
    this.enemyMissiles = [];
    this.wingMissiles = [];
    this.flares = [];
    this.tracers = [];

    this.ownMats = new Set();
    this.ownGeos = new Set();
    this._initShared();
    this._buildGroundTroops();
    this._buildFighters();
    this._buildWingmen();
    this.ready = this._loadModels();
  }

  /* ================= 共享几何 / 材质 ================= */

  _initShared() {
    const geo = (g) => { this.ownGeos.add(g); return g; };
    const mat = (m) => { this.ownMats.add(m); return m; };

    this.geo = {
      beaconEnemy: geo(new THREE.OctahedronGeometry(0.9, 0)),
      beaconAlly: geo(new THREE.OctahedronGeometry(0.75, 0)),
      beaconGround: geo(new THREE.OctahedronGeometry(0.34, 0)),
      missileBody: geo(new THREE.CylinderGeometry(0.18, 0.24, 3.0, 6).rotateX(Math.PI / 2)),
      missileNose: geo(new THREE.ConeGeometry(0.2, 0.8, 6).rotateX(-Math.PI / 2)),
      missileFlame: geo(new THREE.ConeGeometry(0.34, 2.8, 6, 1, true).rotateX(Math.PI / 2)),
      trail: geo(new THREE.SphereGeometry(0.6, 5, 4)),
      tracer: geo(new THREE.CylinderGeometry(0.08, 0.08, 26, 4).rotateX(Math.PI / 2)),
      flareCore: geo(new THREE.SphereGeometry(1.05, 8, 6)),
      flareHalo: geo(new THREE.SphereGeometry(2.1, 8, 6)),
      // 士兵 / 油桶
      sTorso: geo(new THREE.BoxGeometry(0.6, 0.72, 0.36)),
      sHead: geo(new THREE.SphereGeometry(0.23, 10, 8)),
      sHelmet: geo(new THREE.SphereGeometry(0.28, 10, 6)),
      sLeg: geo(new THREE.BoxGeometry(0.19, 0.72, 0.2)),
      sArm: geo(new THREE.BoxGeometry(0.16, 0.6, 0.16)),
      sGun: geo(new THREE.BoxGeometry(0.08, 0.08, 0.66)),
      sPack: geo(new THREE.BoxGeometry(0.42, 0.48, 0.2)),
      barrel: geo(new THREE.CylinderGeometry(0.62, 0.62, 1.55, 10)),
      barrelBand: geo(new THREE.CylinderGeometry(0.66, 0.66, 0.14, 10))
    };
    this.mat = {
      beaconEnemy: mat(new THREE.MeshBasicMaterial({ color: '#ff3b30', toneMapped: false })),
      beaconAlly: mat(new THREE.MeshBasicMaterial({ color: '#38d6ff', toneMapped: false })),
      beaconGround: mat(new THREE.MeshBasicMaterial({ color: '#ff3b30', toneMapped: false })),
      missileBody: mat(new THREE.MeshStandardMaterial({ color: '#ffe1d8', metalness: 0.45, roughness: 0.38, emissive: '#9e1510', emissiveIntensity: 0.45 })),
      missileNose: mat(new THREE.MeshStandardMaterial({ color: '#ff4536', metalness: 0.3, roughness: 0.4, emissive: '#c02015', emissiveIntensity: 0.5 })),
      missileFlame: mat(new THREE.MeshBasicMaterial({ color: '#ff8a3c', transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false })),
      wingMissileBody: mat(new THREE.MeshStandardMaterial({ color: '#e8f7ff', metalness: 0.5, roughness: 0.32, emissive: '#1b8fb8', emissiveIntensity: 0.5 })),
      wingMissileFlame: mat(new THREE.MeshBasicMaterial({ color: '#5fe0ff', transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false })),
      trail: mat(new THREE.MeshBasicMaterial({ color: '#f2e6da', transparent: true, opacity: 0.5, depthWrite: false })),
      tracer: mat(new THREE.MeshBasicMaterial({ color: '#ffd27a', transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false })),
      tracerEnemy: mat(new THREE.MeshBasicMaterial({ color: '#ff7a5a', transparent: true, opacity: 0.92, blending: THREE.AdditiveBlending, depthWrite: false })),
      flareCore: mat(new THREE.MeshBasicMaterial({ color: '#fff6cf', toneMapped: false })),
      flareHalo: mat(new THREE.MeshBasicMaterial({ color: '#ffb347', transparent: true, opacity: 0.45, blending: THREE.AdditiveBlending, depthWrite: false })),
      sUniform: mat(new THREE.MeshStandardMaterial({ color: '#cf2f27', roughness: 0.65, emissive: '#5a0f0c', emissiveIntensity: 0.35 })),
      sDark: mat(new THREE.MeshStandardMaterial({ color: '#3c1210', roughness: 0.8 })),
      sSkin: mat(new THREE.MeshStandardMaterial({ color: '#f0c29c', roughness: 0.75 })),
      sGun: mat(new THREE.MeshStandardMaterial({ color: '#1b2026', metalness: 0.55, roughness: 0.42 })),
      barrel: mat(new THREE.MeshStandardMaterial({ color: '#d43a2a', roughness: 0.5, metalness: 0.3, emissive: '#3a0c08', emissiveIntensity: 0.3 })),
      barrelBand: mat(new THREE.MeshStandardMaterial({ color: '#2a2e34', roughness: 0.5, metalness: 0.5 })),
      fallbackEnemy: mat(new THREE.MeshStandardMaterial({ color: '#e03a2f', roughness: 0.45, metalness: 0.3, emissive: '#8c140d', emissiveIntensity: 0.35 })),
      fallbackAlly: mat(new THREE.MeshStandardMaterial({ color: '#22a9e6', roughness: 0.45, metalness: 0.3, emissive: '#0c4f7a', emissiveIntensity: 0.35 }))
    };
  }

  _collectHierarchyMaterials(root) {
    root.traverse(o => {
      if (!o.isMesh || !o.material) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) this.ownMats.add(m);
    });
  }

  /* ================= 地面部队：敌兵 + 油桶 ================= */

  _buildGroundTroops() {
    const L = this.level;
    const c = this.camp;
    const spots = [];
    let guard = 0;
    while (spots.length < L.soldiers && guard++ < 500) {
      const a = Math.random() * Math.PI * 2;
      const r = 16 + Math.random() * 48;
      const x = c.x + Math.cos(a) * r, z = c.z + Math.sin(a) * r;
      if (this.world?.isOverRunway?.(x, z)) continue;
      if (spots.some(s => Math.hypot(s.x - x, s.z - z) < 6.5)) continue;
      spots.push({ x, z, y: this.world?.groundHeight?.(x, z) ?? 0 });
    }
    while (spots.length < L.soldiers) {
      const i = spots.length;
      const x = c.x + 10 + (i % 3) * 12, z = c.z + 10 + Math.floor(i / 3) * 12;
      spots.push({ x, z, y: this.world?.groundHeight?.(x, z) ?? 0 });
    }
    for (let i = 0; i < spots.length; i++) {
      const s = spots[i];
      const holder = this._makeSoldier();
      holder.position.set(s.x, s.y, s.z);
      holder.rotation.y = Math.random() * Math.PI * 2;
      this.root.add(holder);
      const e = {
        type: 'soldier', id: `enemy-s-${i}`, name: `敌军士兵 ${i + 1}`,
        holder, pos: holder.position, yaw: holder.rotation.y,
        hp: 3, maxHp: 3, stage: 0, alive: true, respawnAt: 0, spawnDelay: 0,
        fireCd: 1.2 + Math.random() * 2.2, radius: 2.6, bob: Math.random() * 6,
        baseX: s.x, baseZ: s.z, ref: null
      };
      e.ref = this._makeRef(e, 'enemy-soldier', 2.6);
      this.soldiers.push(e);
    }

    // 油桶：优先放在营地中心附近，形成可连锁引爆的弹药点
    const barrelSpots = [];
    guard = 0;
    while (barrelSpots.length < L.barrels && guard++ < 400) {
      const a = Math.random() * Math.PI * 2;
      const r = 7 + Math.random() * 16;
      const x = c.x + Math.cos(a) * r, z = c.z + Math.sin(a) * r;
      if (this.world?.isOverRunway?.(x, z)) continue;
      if (spots.some(s => Math.hypot(s.x - x, s.z - z) < 3.5)) continue;
      if (barrelSpots.some(s => Math.hypot(s.x - x, s.z - z) < 4)) continue;
      barrelSpots.push({ x, z, y: this.world?.groundHeight?.(x, z) ?? 0 });
    }
    // 兜底：保证油桶数量达标（不压士兵、不压彼此即可）
    while (barrelSpots.length < L.barrels) {
      const i = barrelSpots.length;
      const a = i * 2.4 + 0.5;
      barrelSpots.push({
        x: c.x + Math.cos(a) * (9 + i * 4.2),
        z: c.z + Math.sin(a) * (9 + i * 4.2),
        y: this.world?.groundHeight?.(c.x, c.z) ?? 0
      });
    }
    for (let i = 0; i < barrelSpots.length; i++) {
      const s = barrelSpots[i];
      const holder = this._makeBarrel();
      holder.position.set(s.x, s.y, s.z);
      holder.rotation.y = Math.random() * 6.28;
      this.root.add(holder);
      const e = {
        type: 'barrel', id: `enemy-b-${i}`, name: `燃油桶 ${i + 1}`,
        holder, pos: holder.position, yaw: 0,
        hp: 3, maxHp: 3, stage: 0, alive: true, respawnAt: 0, radius: 2.2,
        ref: null
      };
      e.ref = this._makeRef(e, 'enemy-barrel', 2.2);
      this.barrels.push(e);
    }
  }

  _makeRef(e, kind, radius) {
    return {
      id: e.id, name: e.name, kind, radius,
      position: e.pos, alive: true, faction: 'enemy',
      hp: e.hp, maxHp: e.maxHp, stage: 0,
      provider: this, entity: e
    };
  }

  _makeSoldier() {
    const g = new THREE.Group();
    const G = this.geo, M = this.mat;
    const add = (mesh, x, y, z) => { mesh.position.set(x, y, z); g.add(mesh); return mesh; };
    add(new THREE.Mesh(G.sTorso, M.sUniform), 0, 1.12, 0);
    add(new THREE.Mesh(G.sHead, M.sSkin), 0, 1.68, 0);
    const helmet = add(new THREE.Mesh(G.sHelmet, M.sDark), 0, 1.8, 0);
    helmet.scale.set(1, 0.78, 1.05);
    add(new THREE.Mesh(G.sLeg, M.sDark), -0.16, 0.4, 0);
    add(new THREE.Mesh(G.sLeg, M.sDark), 0.16, 0.4, 0);
    add(new THREE.Mesh(G.sArm, M.sUniform), -0.39, 1.12, -0.05);
    add(new THREE.Mesh(G.sArm, M.sUniform), 0.39, 1.12, -0.22);
    add(new THREE.Mesh(G.sGun, M.sGun), 0.39, 1.04, -0.5);
    add(new THREE.Mesh(G.sPack, M.sDark), 0, 1.15, 0.26);
    const beacon = add(new THREE.Mesh(G.beaconGround, M.beaconGround), 0, 2.55, 0);
    g.userData.beacon = beacon;
    return g;
  }

  _makeBarrel() {
    const g = new THREE.Group();
    const G = this.geo, M = this.mat;
    const body = new THREE.Mesh(G.barrel, M.barrel);
    body.position.y = 0.8; g.add(body);
    for (const y of [0.42, 1.2]) {
      const band = new THREE.Mesh(G.barrelBand, M.barrelBand);
      band.position.y = y; g.add(band);
    }
    const beacon = new THREE.Mesh(G.beaconGround, M.beaconGround);
    beacon.position.y = 2.25; beacon.scale.setScalar(0.8); g.add(beacon);
    g.userData.beacon = beacon;
    return g;
  }

  /* ================= 敌军飞机 ================= */

  _buildFighters() {
    const names = ['红隼', '赤鹰', '火狐', '夜枭', '赤焰'];
    const L = this.level;
    for (let i = 0; i < L.planes; i++) {
      const holder = new THREE.Group();
      holder.name = `enemy-fighter-${i}`;
      const model = makeFallbackJet('#e03a2f', 1.15);
      // 占位体材质统一走共享材质，避免每个占位体各建一份
      model.traverse(o => { if (o.isMesh && o.material) { o.material = this.mat.fallbackEnemy; } });
      holder.add(model);
      const sp = this._fighterSpawnPos(i);
      holder.position.copy(sp.pos);
      const beacon = new THREE.Mesh(this.geo.beaconEnemy, this.mat.beaconEnemy);
      beacon.position.y = 4.2; holder.add(beacon);
      this.root.add(holder);
      const f = {
        type: 'fighter', id: `enemy-f-${i}`, name: `敌机 ${names[i % names.length]} ${i + 1}`,
        holder, model, pos: holder.position,
        yaw: sp.yaw, pitch: 0, roll: 0, speed: this.enemySpeed + i * 6,
        hp: 3, maxHp: 3, stage: 0, alive: true, respawnAt: 0, spawnDelay: i * 0.9,
        missileCd: 2.6 + i * 1.9 + Math.random() * 1.5, gunCd: 2.4 + i * 0.8 + Math.random(),
        breakTimer: 0, ref: null
      };
      f.ref = this._makeRef(f, 'enemy-plane', 19);
      this.fighters.push(f);
    }
  }

  _fighterSpawnPos(i) {
    const p = this.hooks.getPlayer?.();
    const base = p?.flying ? p.pos : this.camp;
    const n = Math.max(1, this.level.planes);
    const a = (i / n) * Math.PI * 2 + 0.55 + Math.random() * 0.5;
    const dist = 2300 + Math.random() * 900;
    const x = base.x + Math.cos(a) * dist;
    const z = base.z + Math.sin(a) * dist;
    const gy = this.world?.groundHeight?.(x, z) ?? 0;
    const baseAlt = p?.flying
      ? clamp(p.pos.y + (Math.random() - 0.35) * 340, 420, 2600)
      : 520 + Math.random() * 240;
    const yaw = Math.atan2(-(base.x - x), -(base.z - z));
    return { pos: new THREE.Vector3(x, Math.max(gy + 360, baseAlt), z), yaw };
  }

  _respawnFighter(f) {
    const sp = this._fighterSpawnPos(this.fighters.indexOf(f));
    f.pos.copy(sp.pos);
    f.yaw = sp.yaw; f.pitch = 0; f.roll = 0;
    f.hp = f.maxHp; f.stage = 0; f.alive = true;
    f.ref.alive = true; f.ref.hp = f.hp; f.ref.stage = 0;
    f.missileCd = 2.8 + Math.random() * 2;
    f.gunCd = 2.2 + Math.random() * 1.5;
    f.breakTimer = 0;
    f.spawnDelay = 1.2;
    f.holder.visible = false;
  }

  /* ================= 我方僚机 ================= */

  _buildWingmen() {
    const L = this.level;
    const names = ['蓝翼', '青锋'];
    const p = this.hooks.getPlayer?.();
    const base = p?.flying ? p.pos : this.camp;
    const baseAlt = p?.flying ? p.pos.y : (this.camp.y || 0) + 180;
    for (let i = 0; i < L.wingmen; i++) {
      const side = i === 0 ? 1 : -1;
      const holder = new THREE.Group();
      holder.name = `wingman-${i}`;
      const model = makeFallbackJet('#1fb4ea', 1.0);
      model.traverse(o => { if (o.isMesh && o.material) { o.material = this.mat.fallbackAlly; } });
      holder.add(model);
      holder.position.set(base.x + side * 56, baseAlt + 8, base.z + 52);
      const beacon = new THREE.Mesh(this.geo.beaconAlly, this.mat.beaconAlly);
      beacon.position.y = 3.4; holder.add(beacon);
      this.root.add(holder);
      const w = {
        type: 'wingman', id: `wingman-${i}`, name: `僚机 ${names[i % names.length]} ${i + 1}`,
        side, holder, model, pos: holder.position,
        yaw: p?.flying ? p.yaw : 0, pitch: 0, roll: 0,
        hp: L.wingmanHp, maxHp: L.wingmanHp, stage: 0, alive: true, respawnAt: 0,
        cooldown: 1.3 + i * 1.5, orbitAngle: i * Math.PI + 0.4, ref: null
      };
      w.ref = { id: w.id, name: w.name, kind: 'wingman', radius: 16, position: w.pos, alive: true, faction: 'friendly', provider: null };
      this.wingmen.push(w);
    }
  }

  _respawnWingman(w) {
    const p = this.hooks.getPlayer?.();
    if (p?.flying) {
      const rx = Math.cos(p.yaw), rz = -Math.sin(p.yaw);
      const fx = -Math.sin(p.yaw), fz = -Math.cos(p.yaw);
      w.pos.set(p.pos.x + rx * w.side * 80 - fx * 120, p.pos.y + 10, p.pos.z + rz * w.side * 80 - fz * 120);
      w.yaw = p.yaw;
    } else {
      const c = this._orbitCenter();
      w.pos.set(c.x + Math.cos(w.orbitAngle) * 320, c.y + 190, c.z + Math.sin(w.orbitAngle) * 320);
    }
    w.hp = w.maxHp; w.stage = 0; w.alive = true; w.roll = 0; w.pitch = 0;
    w.ref.alive = true; w.ref.hp = w.hp; w.ref.stage = 0;
    w.cooldown = 1.2;
    w.holder.visible = true;
    this.hooks.onWingmanUp?.(w);
  }

  /* ================= 模型渐进替换 ================= */

  async _loadModels() {
    try {
      const cfg = PLANES.find(p => p.id === 'zuujis-f22') || PLANES.find(p => p.role === 'fighter');
      if (cfg) {
        const root = (await createAircraft(cfg)).root;
        this._tint(root, '#ff3b2f', 0.34);
        this.enemyTpl = root;
      }
    } catch (_) { /* 保留占位体 */ }
    try {
      const cfg = PLANES.find(p => p.id === 'zuujis-f16') || PLANES.find(p => p.role === 'fighter');
      if (cfg) {
        const root = (await createAircraft(cfg)).root;
        this._tint(root, '#25c2ff', 0.26);
        this.wingTpl = root;
      }
    } catch (_) { /* 保留占位体 */ }
    if (this.disposed) return;
    if (this.enemyTpl) {
      for (const f of this.fighters) {
        if (!f.alive) continue;
        f.holder.remove(f.model);
        const inst = this.enemyTpl.clone(true);
        f.model = inst; f.holder.add(inst);
      }
    }
    if (this.wingTpl) {
      for (const w of this.wingmen) {
        w.holder.remove(w.model);
        const inst = this.wingTpl.clone(true);
        w.model = inst; w.holder.add(inst);
      }
    }
  }

  _tint(root, tint, emissiveK = 0.3) {
    const c = new THREE.Color(tint);
    root.traverse(o => {
      if (!o.isMesh || !o.material) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      const cloned = mats.map(m => {
        const n = m.clone();
        if (n.color) n.color.lerp(c, 0.7);
        if (n.emissive) { n.emissive.copy(c); n.emissiveIntensity = emissiveK; }
        this.ownMats.add(n);
        return n;
      });
      o.material = Array.isArray(o.material) ? cloned : cloned[0];
    });
  }

  /* ================= 统一目标接口 ================= */

  getTargets() {
    const out = [];
    for (const f of this.fighters) if (f.alive && f.spawnDelay <= 0) out.push(f.ref);
    for (const s of this.soldiers) if (s.alive) out.push(s.ref);
    for (const b of this.barrels) if (b.alive) out.push(b.ref);
    return out;
  }

  getGroundTargets() {
    const out = [];
    for (const s of this.soldiers) if (s.alive) out.push(s.ref);
    for (const b of this.barrels) if (b.alive) out.push(b.ref);
    return out;
  }

  /** 碰撞检测：撞到任何存活敌军（飞机/士兵/油桶）都返回目标引用 */
  checkHit(worldPos, radius = 0) {
    for (const e of [...this.fighters, ...this.soldiers, ...this.barrels]) {
      if (!e.alive) continue;
      const d = e.pos.distanceTo(worldPos);
      if (d < e.radius + radius) return e.ref;
    }
    return null;
  }

  /** 三阶段受击：冒烟 → 着火 → 爆炸击毁 */
  applyHit(target, damage = 1, pos = null, source = 'player') {
    const e = this._findEntity(target);
    if (!e || !e.alive) return { destroyed: false, stage: 0, hp: 0, maxHp: 3, skipped: true };
    e.hp = Math.max(0, e.hp - Math.max(0.5, damage));
    if (e.hp <= 0) {
      this._destroyEntity(e, source);
      return { destroyed: true, stage: 3, hp: 0, maxHp: e.maxHp };
    }
    e.stage = stageFromHp(e.hp, e.maxHp);
    e.ref.hp = e.hp;
    e.ref.stage = e.stage;
    const fxOpts = e.type === 'fighter'
      ? { y: 1.2, scale: 1.5 }
      : e.type === 'soldier' ? { y: 1.4, scale: 0.55 } : { y: 1.0, scale: 0.8 };
    this.fx?.setStage(e.ref, e.holder, e.stage, fxOpts);
    return { destroyed: false, stage: e.stage, hp: e.hp, maxHp: e.maxHp };
  }

  _findEntity(target) {
    const id = target?.id ?? target;
    return this.fighters.find(x => x.ref === target || x.id === id)
      || this.soldiers.find(x => x.ref === target || x.id === id)
      || this.barrels.find(x => x.ref === target || x.id === id) || null;
  }

  _destroyEntity(e, source = 'player') {
    if (!e.alive) return;
    this.fx?.remove(e.ref.id);
    e.alive = false;
    e.ref.alive = false;
    e.holder.visible = false;
    const scale = e.type === 'fighter' ? 1.9 : e.type === 'barrel' ? 1.55 : 0.95;
    this.burstFn?.(e.pos.clone(), scale);
    this.kills += 1;
    this.hooks.onExplosion?.(e.pos.clone(), scale, e.type);
    if (source === 'wingman') this.hooks.onAllyKill?.(e.ref, e.type, e.pos.clone());
    if (e.type === 'fighter') {
      e.respawnAt = this.clock + this.level.planeRespawn;
      e.spawnDelay = 0;
    } else if (e.type === 'soldier') {
      e.respawnAt = this.clock + 34;
    } else {
      e.respawnAt = this.clock + 45;
    }
    // 油桶殉爆：范围伤害并连锁引爆附近油桶/敌军
    if (e.type === 'barrel' && source !== 'selfchain') {
      this._aoe(e.pos, 12, 2, 'explosion');
    }
  }

  _respawnEntity(e) {
    e.alive = true;
    e.hp = e.maxHp;
    e.stage = 0;
    e.ref.alive = true;
    e.ref.hp = e.hp;
    e.ref.stage = 0;
    e.holder.visible = true;
    if (e.type === 'soldier') { e.fireCd = 1.5 + Math.random() * 2; }
  }

  /* ================= 地面范围伤害 / 近战 / 射击 ================= */

  _aoe(center, radius, damage, source = 'explosion') {
    const hits = [];
    const list = [...this.soldiers, ...this.barrels, ...this.fighters];
    for (const e of list) {
      if (!e.alive || e.type === 'fighter') continue; // 空中敌机不受地面爆炸影响
      const d = e.pos.distanceTo(center);
      if (d <= radius + e.radius * 0.5) {
        const res = this.applyHit(e.ref, damage, center, source);
        hits.push({ name: e.name, destroyed: res.destroyed, stage: res.stage, hp: res.hp });
      }
    }
    return hits;
  }

  /** 手榴弹 / 燃烧瓶爆炸：中心高伤、边缘低伤 */
  explodeAt(pos, radius = 9.5, damage = 2, source = 'grenade') {
    const hits = [];
    for (const e of [...this.soldiers, ...this.barrels]) {
      if (!e.alive) continue;
      const d = e.pos.distanceTo(pos);
      if (d <= radius + e.radius) {
        const dmg = d <= radius * 0.48 ? damage : Math.max(1, damage - 1);
        const res = this.applyHit(e.ref, dmg, pos, source);
        hits.push({ name: e.name, destroyed: res.destroyed, stage: res.stage, hp: res.hp });
      }
    }
    return hits;
  }

  /** 持续燃烧区域每跳伤害 */
  burnTick(pos, radius, damage = 1, source = 'molotov') {
    const hits = [];
    for (const e of [...this.soldiers, ...this.barrels]) {
      if (!e.alive) continue;
      if (e.pos.distanceTo(pos) <= radius + e.radius * 0.5) {
        const res = this.applyHit(e.ref, damage, pos, source);
        hits.push({ name: e.name, destroyed: res.destroyed, stage: res.stage, hp: res.hp });
      }
    }
    return hits;
  }

  /** 近战打击：面朝方向 3.8m 扇形内最近的敌兵/油桶 */
  meleeHit(origin, yaw, range = 3.8) {
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
    let best = null, bestD = Infinity;
    for (const e of [...this.soldiers, ...this.barrels]) {
      if (!e.alive) continue;
      const dx = e.pos.x - origin.x, dz = e.pos.z - origin.z;
      const d = Math.hypot(dx, dz);
      if (d > range + e.radius * 0.6 || d < 0.001) continue;
      const dot = (dx * fx + dz * fz) / d;
      if (dot < 0.25) continue;
      if (d < bestD) { bestD = d; best = e; }
    }
    if (!best) return null;
    const res = this.applyHit(best.ref, 1, best.pos.clone(), 'melee');
    return { target: best.ref, res, pos: best.pos.clone() };
  }

  /** 开枪：面朝方向 60m、±12° 锥内最近敌兵/油桶（辅助瞄准，孩子更好命中） */
  gunShot(origin, yaw, range = 62, coneCos = 0.976) {
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
    let best = null, bestD = Infinity;
    for (const e of [...this.soldiers, ...this.barrels]) {
      if (!e.alive) continue;
      const dx = e.pos.x - origin.x, dz = e.pos.z - origin.z;
      const d = Math.hypot(dx, dz);
      if (d > range + e.radius || d < 0.4) continue;
      const dot = (dx * fx + dz * fz) / d;
      // 近距放宽角度：越近越容易命中
      const need = d < 12 ? 0.72 : coneCos;
      if (dot < need) continue;
      if (d < bestD) { bestD = d; best = e; }
    }
    if (!best) {
      const end = new THREE.Vector3(origin.x + fx * Math.min(range, 48), origin.y + 1.2, origin.z + fz * Math.min(range, 48));
      return { target: null, res: null, pos: end };
    }
    const res = this.applyHit(best.ref, 1, best.pos.clone(), 'gun');
    return { target: best.ref, res, pos: best.pos.clone().setY(best.pos.y + 1.2) };
  }

  /* ================= 敌方导弹 / 僚机导弹 / 干扰弹 ================= */

  _removeProjectileList(list, i, removeTrailFromRoot = true) {
    const m = list[i];
    if (!m) return;
    this.root.remove(m.group);
    if (m.trail && removeTrailFromRoot) for (const p of m.trail) this.root.remove(p);
    list.splice(i, 1);
  }

  _spawnTrailPuff(m, scale = 0.7) {
    const puff = new THREE.Mesh(this.geo.trail, this.mat.trail);
    puff.position.copy(m.pos).addScaledVector(m.vel.clone().normalize(), -2.4);
    puff.scale.setScalar(scale);
    this.root.add(puff);
    m.trail.push(puff);
    if (m.trail.length > 16) { const old = m.trail.shift(); this.root.remove(old); }
  }

  _launchEnemyMissile(f, player) {
    const L = this.level;
    let targetType = 'player';
    let target = null;
    const wings = this.wingmen.filter(w => w.alive);
    if (wings.length && Math.random() < this.wingTargetShare) {
      targetType = 'wingman';
      target = wings[Math.floor(Math.random() * wings.length)];
    }
    const tpos = targetType === 'wingman' ? target.pos : player.pos;
    const dir = _v1.copy(tpos).sub(f.pos).normalize();
    const group = new THREE.Group();
    const body = new THREE.Mesh(this.geo.missileBody, this.mat.missileBody);
    const nose = new THREE.Mesh(this.geo.missileNose, this.mat.missileNose);
    nose.position.z = -1.8;
    const flame = new THREE.Mesh(this.geo.missileFlame, this.mat.missileFlame);
    flame.position.z = 2.5;
    group.add(body, nose, flame);
    const tSpeed = targetType === 'wingman' ? 90 : (player.speed || 80);
    const m = {
      group, flame, pos: f.pos.clone().addScaledVector(dir, 8),
      vel: dir.clone().multiplyScalar(Math.min(L.enemyMissileSpeed, Math.max(95, tSpeed + 65))),
      age: 0, life: L.enemyMissileLife, targetType, target,
      turn: L.enemyMissileTurn * (0.85 + Math.random() * 0.3),
      willHit: Math.random() < L.enemyHitChance,
      source: f.name, sourcePos: f.pos.clone(), decoy: null, decoyUntil: 0,
      trail: [], trailTimer: 0, fuse: targetType === 'wingman' ? 22 : 18
    };
    if (!m.willHit) m.turn *= 0.55; else m.turn *= 1.12;
    group.position.copy(m.pos);
    group.lookAt(m.pos.clone().sub(m.vel));
    this.root.add(group);
    this.enemyMissiles.push(m);
    this.hooks.onThreat?.({ targetType, source: f.name, pos: m.pos.clone(), missile: m });
    return m;
  }

  _launchWingMissile(w, target) {
    const dir = _v1.copy(target.position).sub(w.pos).normalize();
    const group = new THREE.Group();
    const body = new THREE.Mesh(this.geo.missileBody, this.mat.wingMissileBody);
    const flame = new THREE.Mesh(this.geo.missileFlame, this.mat.wingMissileFlame);
    flame.position.z = 2.4;
    group.add(body, flame);
    const willHit = Math.random() < this.level.wingmanHitChance;
    const aimPoint = willHit ? null : target.position.clone().add(new THREE.Vector3(
      (Math.random() - 0.5) * 180, 40 + Math.random() * 60, (Math.random() - 0.5) * 180
    ));
    const m = {
      group, flame, pos: w.pos.clone().addScaledVector(dir, 7),
      vel: dir.clone().multiplyScalar(300),
      age: 0, life: 4.6, target, aimPoint, willHit,
      trail: [], trailTimer: 0
    };
    group.position.copy(m.pos);
    group.lookAt(m.pos.clone().sub(m.vel));
    this.root.add(group);
    this.wingMissiles.push(m);
  }

  _vectorStep(cur, desired, maxTurn) {
    const dot = clamp(cur.dot(desired), -1, 1);
    const ang = Math.acos(dot);
    if (ang < 1e-4) return cur;
    const t = Math.min(1, maxTurn / ang);
    return cur.lerp(desired, t).normalize();
  }

  _updateEnemyMissiles(dt, player) {
    const L = this.level;
    for (let i = this.enemyMissiles.length - 1; i >= 0; i--) {
      const m = this.enemyMissiles[i];
      m.age += dt;
      let targetPos = null, targetAlive = false;
      if (m.decoy) {
        targetPos = m.decoy;
      } else if (m.targetType === 'player') {
        targetAlive = !!(player.flying && player.alive && !this.playerDown);
        targetPos = player.pos;
      } else if (m.target && m.target.alive) {
        targetAlive = true;
        targetPos = m.target.pos;
      }
      if (targetPos) {
        _v1.copy(targetPos).sub(m.pos);
        const dTarget = _v1.length();
        _v1.normalize();
        const cur = _v2.copy(m.vel).normalize();
        const maxTurn = (m.decoy ? 1.4 : m.turn) * dt;
        this._vectorStep(cur, _v1, maxTurn);
        const spd = Math.min(L.enemyMissileSpeed, m.vel.length() + 60 * dt);
        m.vel.copy(cur).multiplyScalar(spd);
        // 预判为「不会命中」的导弹：逼近到 55m 内时近失自爆（给玩家视觉冲击但不掉血）
        if (!m.willHit && !m.decoy && m.age > 0.45 && targetAlive && dTarget < 55) {
          this.burstFn?.(m.pos.clone(), 0.7);
          this._removeProjectileList(this.enemyMissiles, i);
          continue;
        }
      } else {
        m.vel.multiplyScalar(1 + 0.1 * dt);
      }
      m.pos.addScaledVector(m.vel, dt);
      m.group.position.copy(m.pos);
      m.group.lookAt(m.pos.clone().sub(m.vel));
      m.flame.scale.set(1, 1, 0.8 + Math.random() * 0.5);
      m.trailTimer += dt;
      if (m.trailTimer >= 0.045) { m.trailTimer = 0; this._spawnTrailPuff(m, 0.62); }

      let remove = false;
      let burstScale = 1.0;
      if (m.decoy) {
        if (m.age >= m.decoyUntil) { remove = true; burstScale = 0.7; }
      } else if (m.targetType === 'player') {
        if (targetAlive && m.pos.distanceTo(player.pos) < m.fuse) {
          this.burstFn?.(m.pos.clone(), 1.25);
          this._damagePlayerPlane(1, 'enemy-missile', m.pos.clone());
          remove = true;
          burstScale = 0;
        }
      } else if (m.target && m.target.alive && m.pos.distanceTo(m.target.pos) < m.fuse) {
        this.burstFn?.(m.pos.clone(), 1.2);
        this._damageWingman(m.target, 1, m.pos.clone());
        remove = true;
        burstScale = 0;
      }
      if (!remove) {
        const gy = this.world?.groundHeight?.(m.pos.x, m.pos.z) ?? 0;
        if (m.age >= m.life) { remove = true; burstScale = 0.6; }
        else if (m.pos.y < gy + 2) { remove = true; burstScale = 0.8; }
      }
      if (remove) {
        if (burstScale > 0) this.burstFn?.(m.pos.clone(), burstScale);
        this._removeProjectileList(this.enemyMissiles, i);
      }
    }
  }

  _updateWingMissiles(dt) {
    for (let i = this.wingMissiles.length - 1; i >= 0; i--) {
      const m = this.wingMissiles[i];
      m.age += dt;
      const aim = m.aimPoint || (m.target?.alive ? m.target.position : null);
      if (aim) {
        _v1.copy(aim).sub(m.pos);
        const d = _v1.length();
        _v1.normalize();
        const cur = _v2.copy(m.vel).normalize();
        this._vectorStep(cur, _v1, 3.4 * dt);
        m.vel.copy(cur).multiplyScalar(Math.min(340, m.vel.length() + 70 * dt));
        if (m.aimPoint) {
          if (d < 26) { this.burstFn?.(m.pos.clone(), 0.6); this._removeProjectileList(this.wingMissiles, i); continue; }
        } else if (m.target?.alive && d < 24 + (m.target.radius || 0) * 0.5) {
          const hitPos = m.pos.clone();
          this.burstFn?.(hitPos, 1.0);
          this.applyHit(m.target, 1, hitPos, 'wingman');
          this._removeProjectileList(this.wingMissiles, i);
          continue;
        }
      } else {
        m.vel.y -= 6 * dt;
      }
      m.pos.addScaledVector(m.vel, dt);
      m.group.position.copy(m.pos);
      m.group.lookAt(m.pos.clone().sub(m.vel));
      m.trailTimer += dt;
      if (m.trailTimer >= 0.045) { m.trailTimer = 0; this._spawnTrailPuff(m, 0.5); }
      if (m.age >= m.life) {
        this.burstFn?.(m.pos.clone(), 0.5);
        this._removeProjectileList(this.wingMissiles, i);
      }
    }
  }

  _damageWingman(w, dmg, pos) {
    if (!w.alive) return;
    w.hp = Math.max(0, w.hp - dmg);
    if (w.hp <= 0) {
      this.fx?.remove(w.id);
      w.alive = false;
      w.ref.alive = false;
      w.holder.visible = false;
      w.respawnAt = this.clock + this.level.wingRespawn;
      this.burstFn?.(w.pos.clone(), 1.7);
      this.losses += 1;
      this.hooks.onWingmanDown?.(w, { kills: this.kills, losses: this.losses });
      return;
    }
    w.stage = stageFromHp(w.hp, w.maxHp);
    this.fx?.setStage(w, w.holder, w.stage, { y: 1.4, scale: 1.5 });
    this.hooks.onWingmanHit?.(w, w.hp, w.maxHp);
  }

  /** 玩家本机受损（敌机导弹/机炮命中） */
  _damagePlayerPlane(dmg, source, pos) {
    if (this.playerDown) return;
    this.playerHp = Math.max(0, this.playerHp - dmg);
    this.hooks.onPlayerHit?.({
      kind: 'plane', damage: dmg, source, pos,
      hp: this.playerHp, maxHp: this.playerMaxHp
    });
    if (this.playerHp <= 0) {
      this.playerDown = true;
      this.losses += 1;
      this.hooks.onPlayerKilled?.(source);
    }
  }

  /** 坠毁/被击落后停止一切对玩家的攻击（不重复计损失） */
  onPlayerCrash() {
    if (!this.playerDown) {
      this.playerDown = true;
      this.losses += 1;
    }
    for (let i = this.enemyMissiles.length - 1; i >= 0; i--) this._removeProjectileList(this.enemyMissiles, i);
  }

  /** 发射干扰弹：生成红外诱饵并诱骗附近来袭导弹 */
  useFlares(player) {
    if (this.flareCooldown > 0) return { ok: false, reason: 'cooldown' };
    if (this.flareCharges <= 0) return { ok: false, reason: 'empty' };
    this.flareCharges -= 1;
    this.flareCooldown = 1.0;
    this.hooks.onFlareFired?.();
    const yaw = player.yaw || 0, pitch = player.pitch || 0;
    const fwd = new THREE.Vector3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
    const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    const v0 = player.speed || 80;
    let decoy = null;
    for (let k = 0; k < 9; k++) {
      const off = (k - 4) * 3.2;
      const p = player.pos.clone()
        .addScaledVector(right, off)
        .addScaledVector(fwd, -5 - Math.abs(off) * 0.25);
      p.y -= 2.2;
      const g = new THREE.Group();
      const core = new THREE.Mesh(this.geo.flareCore, this.mat.flareCore);
      const halo = new THREE.Mesh(this.geo.flareHalo, this.mat.flareHalo);
      g.add(core, halo);
      g.position.copy(p);
      this.root.add(g);
      const vel = fwd.clone().multiplyScalar(v0 * 0.35 + 12)
        .addScaledVector(right, (k - 4) * 11)
        .add(new THREE.Vector3(0, -10 - Math.random() * 6, 0));
      const f = { group: g, halo, pos: p, vel, age: 0, life: 2.4 + Math.random() * 0.5, puffTimer: 0 };
      this.flares.push(f);
      if (k === 4) decoy = p.clone();
    }
    // 诱骗附近锁定玩家的导弹
    let decoyed = 0, failed = 0, total = 0;
    for (const m of this.enemyMissiles) {
      if (m.targetType !== 'player' || m.decoy) continue;
      if (m.pos.distanceTo(player.pos) > 680) continue;
      total += 1;
      if (Math.random() < this.level.flareSuccess) {
        m.decoy = decoy.clone().add(new THREE.Vector3((Math.random() - 0.5) * 26, (Math.random() - 0.5) * 16, (Math.random() - 0.5) * 26));
        m.decoyUntil = m.age + 1.3 + Math.random() * 0.7;
        m.turn = Math.max(m.turn, 1.1);
        decoyed += 1;
      } else {
        failed += 1;
      }
    }
    this.hooks.onFlares?.({ decoyed, failed, total, charges: this.flareCharges });
    return { ok: true, decoyed, failed, total, charges: this.flareCharges };
  }

  _updateFlares(dt) {
    for (let i = this.flares.length - 1; i >= 0; i--) {
      const f = this.flares[i];
      f.age += dt;
      f.vel.y -= 9 * dt;
      f.vel.multiplyScalar(1 - 0.85 * dt);
      f.pos.addScaledVector(f.vel, dt);
      f.group.position.copy(f.pos);
      const k = f.age / f.life;
      const pulse = 1 + 0.35 * Math.sin(f.age * 30 + i);
      f.group.scale.setScalar(Math.max(0.05, (1 - k * 0.6) * pulse));
      f.halo.scale.setScalar(1.5 + Math.sin(f.age * 22 + i) * 0.4);
      f.puffTimer += dt;
      if (f.puffTimer >= 0.07) {
        f.puffTimer = 0;
        const puff = new THREE.Mesh(this.geo.trail, this.mat.trail);
        puff.position.copy(f.pos);
        puff.scale.setScalar(0.5);
        this.root.add(puff);
        this.flarePuffs = this.flarePuffs || [];
        this.flarePuffs.push({ mesh: puff, age: 0 });
      }
      if (f.age >= f.life) {
        this.root.remove(f.group);
        this.flares.splice(i, 1);
      }
    }
    if (this.flarePuffs) {
      for (let i = this.flarePuffs.length - 1; i >= 0; i--) {
        const p = this.flarePuffs[i];
        p.age += dt;
        p.mesh.scale.setScalar(0.5 + p.age * 2.6);
        p.mesh.position.y += dt * 2.5;
        if (p.age >= 0.8) { this.root.remove(p.mesh); this.flarePuffs.splice(i, 1); }
      }
    }
  }

  /* ================= 敌机 / 僚机 / 敌兵更新 ================= */

  _orbitCenter() {
    const c = this.camp;
    const y = this.world?.groundHeight?.(c.x, c.z) ?? (c.y || 0);
    return { x: c.x, y, z: c.z };
  }

  _focus(player) {
    if (player.flying) return player.pos;
    if (player.ground) return player.onFoot ? player.onFootPos : (player.vehiclePos || this.camp);
    return this.camp;
  }

  _updateFighter(f, dt, player, idx) {
    if (!f.alive) {
      if (this.clock >= f.respawnAt) this._respawnFighter(f);
      return;
    }
    if (f.spawnDelay > 0) {
      f.spawnDelay -= dt;
      f.holder.visible = false;
      return;
    }
    f.holder.visible = true;
    const alive = player.flying && player.alive && !this.playerDown;
    const focus = _v1.copy(this._focus(player));

    // ---- 期望方向 ----
    let dyaw = 0, wantPitch = 0, wantSpeed = this.enemySpeed + idx * 5;
    if (alive) {
      const to = _v2.copy(player.pos).sub(f.pos);
      const dist = to.length();
      if (f.breakTimer > 0) {
        f.breakTimer -= dt;
        // 脱离：保持当前航向并稍微向外侧/上方拉开
        wantPitch = 0.1;
        f.yaw = wrapPi(f.yaw + 0.12 * dt);
      } else if (dist < 240) {
        f.breakTimer = 2.4 + Math.random() * 0.8;
        // 从目标侧上方脱离，避免与玩家机头对撞
        const away = _v3.copy(f.pos).sub(player.pos).setY(0).normalize();
        const awayYaw = Math.atan2(-away.x, -away.z);
        dyaw = wrapPi(awayYaw - f.yaw);
        wantPitch = 0.28;
      } else {
        // 追向玩家（带提前量），玩家转弯/加速时需要重新咬尾
        const lead = _v3.copy(player.pos);
        lead.x += -Math.sin(player.yaw) * (player.speed || 0) * 0.5;
        lead.z += -Math.cos(player.yaw) * (player.speed || 0) * 0.5;
        const want = _v4.copy(lead).sub(f.pos).normalize();
        const wantYaw = Math.atan2(-want.x, -want.z);
        dyaw = wrapPi(wantYaw - f.yaw);
        wantPitch = clamp(Math.asin(clamp(want.y, -0.7, 0.7)), -0.42, 0.42);
      }
    } else {
      // 玩家在地面：在机场上空盘旋待命
      const c = this._orbitCenter();
      const ang = Math.atan2(f.pos.z - c.z, f.pos.x - c.x) + 0.5;
      const tx = c.x + Math.cos(ang) * 760, tz = c.z + Math.sin(ang) * 760;
      const want = _v3.set(tx - f.pos.x, 0, tz - f.pos.z);
      if (want.lengthSq() > 1) {
        want.normalize();
        dyaw = wrapPi(Math.atan2(-want.x, -want.z) - f.yaw);
      }
      const gy = this.world?.groundHeight?.(f.pos.x, f.pos.z) ?? 0;
      const targetAlt = Math.max(gy + 430, (c.y || 0) + 560);
      wantPitch = clamp((targetAlt - f.pos.y) * 0.004, -0.3, 0.3);
      f.breakTimer = 0;
    }

    // ---- 限制转向速率 ----
    const yawRate = clamp(dyaw, -this.enemyTurnRate * dt, this.enemyTurnRate * dt);
    f.yaw = wrapPi(f.yaw + yawRate);
    f.pitch += clamp(wantPitch - f.pitch, -1.0 * dt, 1.0 * dt);
    f.speed += clamp(wantSpeed - f.speed, -80 * dt, 80 * dt);

    // ---- 积分位置 ----
    const fwd = _v4.set(
      -Math.sin(f.yaw) * Math.cos(f.pitch),
      Math.sin(f.pitch),
      -Math.cos(f.yaw) * Math.cos(f.pitch)
    );
    f.pos.addScaledVector(fwd, f.speed * dt);

    // 地面与高度保护
    const gy = this.world?.groundHeight?.(f.pos.x, f.pos.z) ?? 0;
    if (f.pos.y < gy + 230) {
      f.pos.y = gy + 230;
      if (f.pitch < 0.08) f.pitch = 0.08;
    }
    if (f.pos.y > 3200) { f.pos.y = 3200; if (f.pitch > -0.05) f.pitch = -0.05; }

    // 滚转倾斜
    const wantRoll = clamp(-(yawRate / Math.max(dt, 0.001)) * 0.5, -0.62, 0.62);
    f.roll += (wantRoll - f.roll) * Math.min(1, dt * 4.5);
    f.holder.rotation.set(f.pitch, f.yaw, f.roll, 'YXZ');

    // ---- 开火 ----
    if (alive) {
      const toPlayer = _v1.copy(player.pos).sub(f.pos);
      const dist = toPlayer.length();
      const facing = fwd.dot(toPlayer) / Math.max(dist, 1);
      f.missileCd -= dt;
      f.gunCd -= dt;
      if (f.missileCd <= 0 && dist > 240 && dist < 1250 && facing > 0.55) {
        this._launchEnemyMissile(f, player);
        f.missileCd = this.level.enemyMissileInterval * (0.8 + Math.random() * 0.45);
      }
      if (f.gunCd <= 0 && dist < 540 && facing > 0.84) {
        this._enemyGunBurst(f, player);
        f.gunCd = this.level.enemyGunInterval * (0.8 + Math.random() * 0.4);
      }
    }
    // 敌机接近提示（只对最近的敌机提示，由 main 用 getStats 计算）
  }

  _enemyGunBurst(f, player) {
    const hit = Math.random() < this.level.enemyGunChance;
    const fwd = _v1.set(-Math.sin(f.yaw), Math.sin(f.pitch), -Math.cos(f.yaw)).normalize();
    const start = f.pos.clone().addScaledVector(fwd, 6);
    for (let k = 0; k < 3; k++) {
      const miss = hit ? null : new THREE.Vector3((Math.random() - 0.5) * 46, (Math.random() - 0.2) * 30, (Math.random() - 0.5) * 46);
      const end = player.pos.clone().add(miss || new THREE.Vector3((k - 1) * 2.4, k * 0.6, 0));
      this._spawnTracerLine(start, end, true, 0.16);
    }
    this.hooks.onEnemyGun?.(f, start, hit);
    if (hit) {
      this.burstFn?.(player.pos.clone().add(new THREE.Vector3((Math.random() - 0.5) * 6, 2, (Math.random() - 0.5) * 6)), 0.55);
      this._damagePlayerPlane(1, 'enemy-gun', player.pos.clone());
    }
  }

  _spawnTracerLine(from, to, enemy = false, life = 0.14) {
    const dir = to.clone().sub(from);
    const len = dir.length();
    if (len < 0.5) return;
    dir.multiplyScalar(1 / len);
    const mesh = new THREE.Mesh(this.geo.tracer, enemy ? this.mat.tracerEnemy : this.mat.tracer);
    // 默认几何沿 Z 轴长 26m，用 scale.z 控制长度
    mesh.position.copy(from).addScaledVector(dir, len * 0.5);
    mesh.lookAt(to);
    mesh.scale.set(1, 1, clamp(len / 26, 0.15, 1.4));
    this.root.add(mesh);
    this.tracers.push({ mesh, age: 0, life });
  }

  _updateTracers(dt) {
    for (let i = this.tracers.length - 1; i >= 0; i--) {
      const t = this.tracers[i];
      t.age += dt;
      if (t.age >= t.life) {
        this.root.remove(t.mesh);
        this.tracers.splice(i, 1);
      } else {
        const k = 1 - t.age / t.life;
        t.mesh.scale.x = k; t.mesh.scale.y = k;
      }
    }
  }

  _updateWingman(w, dt, player) {
    if (!w.alive) {
      if (this.clock >= w.respawnAt) this._respawnWingman(w);
      return;
    }
    let tx, ty, tz;
    if (player.flying) {
      const rx = Math.cos(player.yaw), rz = -Math.sin(player.yaw);
      const fx = -Math.sin(player.yaw), fz = -Math.cos(player.yaw);
      const back = 46 + (w.side > 0 ? 4 : 0), sideOff = w.side * (50 + Math.abs(player.speed || 0) * 0.06);
      tx = player.pos.x + rx * sideOff - fx * back;
      ty = player.pos.y + 7 + Math.sin(this.clock * 0.8 + w.side) * 2.2;
      tz = player.pos.z + rz * sideOff - fz * back;
      w.orbitAngle = Math.atan2(w.pos.z - player.pos.z, w.pos.x - player.pos.x);
    } else {
      const c = this._orbitCenter();
      w.orbitAngle += dt * 0.42;
      tx = c.x + Math.cos(w.orbitAngle) * 320;
      tz = c.z + Math.sin(w.orbitAngle) * 320;
      ty = c.y + 200 + Math.sin(this.clock * 0.7 + w.side) * 8;
    }
    const dx = tx - w.pos.x, dy = ty - w.pos.y, dz = tz - w.pos.z;
    const dist = Math.hypot(dx, dy, dz);
    const maxSpeed = Math.max(140, ((player.flying ? (player.speed || 0) : 80) * 1.3) + 70);
    const step = Math.min(dist, maxSpeed * dt);
    if (dist > 0.5 && step > 0.0001) {
      const vx = dx / dist * step, vy = dy / dist * step, vz = dz / dist * step;
      w.pos.x += vx; w.pos.y += vy; w.pos.z += vz;
      const moveYaw = Math.atan2(-vx, -vz);
      const dyaw = wrapPi(moveYaw - w.yaw);
      w.yaw = wrapPi(w.yaw + clamp(dyaw, -6 * dt, 6 * dt));
      const movePitch = Math.asin(clamp(vy / Math.max(step, 0.001), -0.55, 0.55));
      w.pitch += (movePitch - w.pitch) * Math.min(1, dt * 6);
      const wantRoll = clamp(-dyaw * 2.0, -0.7, 0.7);
      w.roll += (wantRoll - w.roll) * Math.min(1, dt * 4.5);
    } else {
      w.roll += (0 - w.roll) * Math.min(1, dt * 4);
      if (player.flying) {
        const dyaw = wrapPi(player.yaw - w.yaw);
        w.yaw = wrapPi(w.yaw + clamp(dyaw, -1.6 * dt, 1.6 * dt));
      }
    }
    const gy = this.world?.groundHeight?.(w.pos.x, w.pos.z) ?? 0;
    if (w.pos.y < gy + 70) w.pos.y = gy + 70;
    w.holder.rotation.set(w.pitch, w.yaw, w.roll, 'YXZ');

    // 自动攻击：优先敌机；玩家在地面时也协助打击地面敌军
    w.cooldown -= dt;
    if (w.cooldown <= 0) {
      const target = this._pickWingTarget(w, player);
      if (target) {
        this._launchWingMissile(w, target);
        w.cooldown = this.level.wingmanInterval * (0.85 + Math.random() * 0.3);
        if (player.flying) {
          // 第一架僚机开火时给个提示音（由 main 处理）
          this.hooks.onWingFire?.(w, target);
        }
      }
    }
  }

  _pickWingTarget(w, player) {
    let best = null, bestD = Infinity;
    for (const f of this.fighters) {
      if (!f.alive || f.spawnDelay > 0) continue;
      const d = f.pos.distanceTo(w.pos);
      if (d < 2600 && d < bestD) { bestD = d; best = f; }
    }
    if (best) return best.ref;
    if (!player.flying) {
      for (const e of [...this.soldiers, ...this.barrels]) {
        if (!e.alive) continue;
        const d = e.pos.distanceTo(w.pos);
        if (d < 1600 && d < bestD) { bestD = d; best = e; }
      }
      if (best) return best.ref;
    }
    return null;
  }

  _updateSoldier(s, dt, player) {
    if (!s.alive) {
      if (this.clock >= s.respawnAt) this._respawnEntity(s);
      return;
    }
    // 轻微呼吸/巡逻晃动
    s.holder.position.y = (this.world?.groundHeight?.(s.baseX, s.baseZ) ?? s.pos.y) + Math.abs(Math.sin(this.clock * 2.2 + s.bob)) * 0.05;
    const beacon = s.holder.userData.beacon;
    if (beacon) { beacon.rotation.y += dt * 2.8; beacon.position.y = 2.55 + Math.sin(this.clock * 3 + s.bob) * 0.12; }
    if (!player.ground || !player.alive || this.playerDown) return;
    const pp = player.onFoot ? player.onFootPos : player.vehiclePos;
    if (!pp) return;
    const dx = pp.x - s.pos.x, dz = pp.z - s.pos.z;
    const dist = Math.hypot(dx, dz);
    if (dist > this.level.soldierRange || dist < 1.2) { s.fireCd = Math.max(s.fireCd, 0.6); return; }
    // 面向玩家
    const wantYaw = Math.atan2(-dx, -dz);
    const dyaw = wrapPi(wantYaw - s.yaw);
    s.yaw = wrapPi(s.yaw + clamp(dyaw, -3.4 * dt, 3.4 * dt));
    s.holder.rotation.y = s.yaw;
    s.fireCd -= dt;
    if (s.fireCd > 0) return;
    s.fireCd = this.level.soldierFireInterval * (0.8 + Math.random() * 0.4);
    // 命中率：距离越远越低；玩家跳跃时大幅降低；在车里更难打中
    let chance = this.level.soldierHitChance
      * clamp(1.15 - (dist / this.level.soldierRange) * 0.75, 0.25, 1);
    if (player.onFootAir) chance *= 0.42;
    if (!player.onFoot) chance *= 0.5;
    const muzzle = new THREE.Vector3(
      s.pos.x - Math.sin(s.yaw) * 0.7, s.pos.y + 1.3, s.pos.z - Math.cos(s.yaw) * 0.7
    );
    const hit = Math.random() < chance;
    const aim = new THREE.Vector3(pp.x, pp.y + (player.onFoot ? 1.0 + (player.onFootJumpY || 0) : 1.4), pp.z);
    if (!hit) aim.add(new THREE.Vector3((Math.random() - 0.5) * 3.2, (Math.random() - 0.3) * 2.2, (Math.random() - 0.5) * 3.2));
    this._spawnTracerLine(muzzle, aim, true, 0.1);
    this.hooks.onEnemyGun?.(s, muzzle, hit);
    if (hit) {
      this.hooks.onGroundHit?.({
        damage: 1, source: 'soldier', from: s.pos.clone(), pos: aim.clone()
      });
    }
  }

  /* ================= 主更新 ================= */

  update(dt, player) {
    if (this.disposed || !player) return;
    this._dbgPlayerPos = player.pos;
    this.clock += dt;
    // 干扰弹冷却与装填
    if (this.flareCooldown > 0) this.flareCooldown = Math.max(0, this.flareCooldown - dt);
    if (this.flareCharges < this.flareMax) {
      this.flareRegen += dt;
      if (this.flareRegen >= 2.6) { this.flareRegen = 0; this.flareCharges += 1; }
    }
    // 敌机
    this.fighters.forEach((f, i) => this._updateFighter(f, dt, player, i));
    // 僚机
    for (const w of this.wingmen) this._updateWingman(w, dt, player);
    // 敌兵
    for (const s of this.soldiers) this._updateSoldier(s, dt, player);
    // 油桶标记轻微旋转
    for (const b of this.barrels) {
      if (b.alive && b.holder.userData.beacon) b.holder.userData.beacon.rotation.y += dt * 2.2;
    }
    // 弹药
    this._updateEnemyMissiles(dt, player);
    this._updateWingMissiles(dt);
    this._updateFlares(dt);
    this._updateTracers(dt);
  }

  /* ================= HUD 统计 ================= */

  getStats(player) {
    const fightersAlive = this.fighters.filter(f => f.alive && f.spawnDelay <= 0).length;
    const soldiersAlive = this.soldiers.filter(s => s.alive).length;
    const barrelsAlive = this.barrels.filter(b => b.alive).length;
    const wingmenAlive = this.wingmen.filter(w => w.alive).length;

    let threat = null;
    let wingThreat = null;
    if (player) {
      for (const m of this.enemyMissiles) {
        if (m.decoy) continue;
        if (m.targetType === 'player' && player.flying) {
          const d = m.pos.distanceTo(player.pos);
          if (!threat || d < threat.dist) {
            const dx = m.pos.x - player.pos.x, dz = m.pos.z - player.pos.z;
            const rel = wrapPi(Math.atan2(-dx, -dz) - (player.yaw || 0));
            threat = { dist: d, rel, pos: m.pos.clone(), age: m.age };
          }
        } else if (m.targetType === 'wingman' && m.target?.alive) {
          const d = m.pos.distanceTo(m.target.pos);
          if (!wingThreat || d < wingThreat.dist) wingThreat = { dist: d, name: m.target.name };
        }
      }
    }

    let near = null;
    if (player) {
      const fp = player.flying ? player.pos : (player.onFoot ? player.onFootPos : (player.vehiclePos || this.camp));
      const check = (x, y, z) => Math.hypot(x - fp.x, z - fp.z);
      for (const f of this.fighters) {
        if (!f.alive || f.spawnDelay > 0) continue;
        const d = check(f.pos.x, f.pos.y, f.pos.z);
        if (!near || d < near.dist) near = { dist: d, kind: 'plane', name: f.name };
      }
      if (player.ground) {
        for (const s of this.soldiers) {
          if (!s.alive) continue;
          const d = Math.hypot(s.pos.x - fp.x, s.pos.z - fp.z);
          if (!near || d < near.dist) near = { dist: d, kind: 'soldier', name: s.name };
        }
      }
    }

    return {
      levelId: this.level.id, levelName: this.level.name,
      fightersAlive, fightersTotal: this.fighters.length,
      soldiersAlive, soldiersTotal: this.soldiers.length,
      barrelsAlive, barrelsTotal: this.barrels.length,
      wingmenAlive, wingmenTotal: this.wingmen.length,
      kills: this.kills, losses: this.losses,
      playerHp: this.playerHp, playerMaxHp: this.playerMaxHp, playerDown: this.playerDown,
      flareCharges: this.flareCharges, flareMax: this.flareMax, flareCooldown: this.flareCooldown,
      threat, wingThreat, near,
      enemyMissiles: this.enemyMissiles.length, wingMissiles: this.wingMissiles.length
    };
  }

  /* ================= 调试辅助 ================= */

  debugInfo() {
    return {
      level: this.level.id,
      kills: this.kills, losses: this.losses,
      playerHp: this.playerHp, playerMaxHp: this.playerMaxHp,
      flares: this.flareCharges, flareCooldown: +this.flareCooldown.toFixed(2),
      fighters: this.fighters.map(f => ({ name: f.name, alive: f.alive, hp: f.hp, stage: f.stage, pos: f.pos.toArray().map(v => Math.round(v)), delay: +f.spawnDelay.toFixed(1) })),
      soldiers: this.soldiers.map(s => ({ name: s.name, alive: s.alive, hp: s.hp, stage: s.stage, pos: s.pos.toArray().map(v => Math.round(v)) })),
      barrels: this.barrels.map(b => ({ name: b.name, alive: b.alive, hp: b.hp, stage: b.stage })),
      wingmen: this.wingmen.map(w => ({ name: w.name, alive: w.alive, hp: w.hp, stage: w.stage, pos: w.pos.toArray().map(v => Math.round(v)) })),
      enemyMissiles: this.enemyMissiles.map(m => ({ targetType: m.targetType, dist: +m.pos.distanceTo(m.targetType === 'player' ? (this._dbgPlayerPos || m.pos) : (m.target?.pos || m.pos)).toFixed(0), decoy: !!m.decoy, willHit: m.willHit, age: +m.age.toFixed(1) })),
      wingMissiles: this.wingMissiles.length,
      flaresActive: this.flares.length,
      tracers: this.tracers.length, kills_detail: this.kills
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    // 移除挂在这些目标上的持续特效
    for (const e of [...this.fighters, ...this.soldiers, ...this.barrels]) this.fx?.remove(e.ref.id);
    for (const w of this.wingmen) this.fx?.remove(w.id);
    this.root.parent?.remove(this.root);
    this.root.clear();
    for (const g of this.ownGeos) g.dispose?.();
    for (const m of this.ownMats) m.dispose?.();
    this.ownGeos.clear();
    this.ownMats.clear();
    this.fighters = []; this.soldiers = []; this.barrels = []; this.wingmen = [];
    this.enemyMissiles = []; this.wingMissiles = []; this.flares = []; this.tracers = []; this.flarePuffs = [];
  }
}
