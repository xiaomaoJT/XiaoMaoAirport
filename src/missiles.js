import * as THREE from 'three';
import { applyTargetDamage } from './damage.js';
import { glowTexture } from './fx.js';

/**
 * 导弹 / 机枪 / 自由落体反潜导弹 / 干扰弹系统（三阶段打击：冒烟 → 着火 → 爆炸）
 * 按机型装备区分：战斗机（导弹+机枪+反潜导弹+干扰弹）、运输机（反潜导弹+干扰弹）、客机（仅干扰弹）
 * 统一锁定 TrafficSystem（空中航班）、WorldLifeSystem（车辆/列车/轮船/行人/地标）
 * 与 EnemySystem（敌军飞机/士兵/油桶）。每次命中扣 1 点，第 3 次命中才击毁。
 */
/** 导弹锁定与机枪命中距离上限：必须靠近目标才能击中，不能远距离乱点命中 */
export const LOCK_RANGE = 1300;
export const LOCK_COS = 0.86;   // 约 30.7°，正面视锥更友好，孩子更容易锁定
export const GUN_RANGE = 1300;
export const GUN_COS = 0.955;   // 约 17.2°：高速掠过时留出更友好的命中窗口
// 武器命中半径：优先使用目标契约中的扩大命中体积，避免与物理碰撞半径耦合
const hitR = (t) => t?.hitRadius || t?.radius || 8;

export class MissileSystem {
  constructor(scene, traffic, life = null) {
    this.scene = scene;
    this.traffic = traffic;
    this.life = life;
    this.providers = [traffic, life].filter(Boolean);
    this.root = new THREE.Group();
    this.root.name = 'player-missiles';
    scene.add(this.root);
    this.missiles = [];
    this.bombs = [];
    this.flares = [];
    this.bPuffs = [];
    this.flareFlash = null;
    this.flareCooldown = 0;
    this.bombCooldown = 0;
    this.bursts = [];
    this.ammo = 0;
    this.maxAmmo = 0;
    this.bombAmmo = 0;
    this.maxBombAmmo = 0;
    this.gunAmmo = 0;
    this.maxGunAmmo = 0;
    this.unlimited = false;
    this.cooldown = 0;
    this.gunCooldown = 0;
    this.tracers = [];
    this.tracerGeo = new THREE.CylinderGeometry(0.10, 0.10, 140, 5);
    this.tracerGeo.rotateX(Math.PI / 2);
    this.side = 1;
    this.onHit = null;       // (target, pos, result, weapon) => void
    this.onExpire = null;    // () => void
    this.lastLock = null;    // 最近一次发射是否锁定目标（用于 HUD 提示）
    this.lastGunHit = false;
    this.lastGunHitTarget = null;
    this.lastHitResult = null;
    this.gunDamageAt = new Map(); // 同一目标两次机炮伤害的最小间隔，保证冒烟/着火阶段看得见

    this.bodyGeo = new THREE.CylinderGeometry(0.16, 0.20, 3.2, 8);
    this.bodyGeo.rotateX(Math.PI / 2); // 沿 -Z 指向前方
    this.noseGeo = new THREE.ConeGeometry(0.16, 0.8, 8);
    this.noseGeo.rotateX(-Math.PI / 2);
    this.flameGeo = new THREE.ConeGeometry(0.28, 2.6, 8, 1, true);
    this.flameGeo.rotateX(Math.PI / 2);
    this.trailGeo = new THREE.SphereGeometry(0.65, 6, 5);
    this.burstGeo = new THREE.IcosahedronGeometry(4.5, 1);
    this.sparkGeo = new THREE.IcosahedronGeometry(0.55, 0);
    this.bombBodyGeo = new THREE.CylinderGeometry(0.72, 0.9, 4.8, 8);
    this.bombBodyGeo.rotateX(Math.PI / 2);
    this.bombNoseGeo = new THREE.ConeGeometry(0.72, 1.6, 8);
    this.bombNoseGeo.rotateX(-Math.PI / 2);
    this.bombFinGeo = new THREE.BoxGeometry(2.6, 0.12, 1.1);
    this.flareCoreGeo = new THREE.SphereGeometry(1.25, 6, 5);
    this.flareHaloGeo = new THREE.SphereGeometry(2.6, 6, 5);
  }

  reset(ammo = 0, loadout = null) {
    this.clear();
    this.unlimited = loadout ? !!loadout.unlimited : ammo > 0;
    this.maxAmmo = loadout ? (loadout.missile || 0) : ammo;
    this.maxBombAmmo = loadout ? (loadout.bomb || 0) : (ammo > 0 ? 6 : 0);
    this.maxGunAmmo = loadout ? (loadout.gun || 0) : (ammo > 0 ? 600 : 0);
    this.ammo = this.unlimited ? Infinity : this.maxAmmo;
    this.bombAmmo = this.unlimited ? Infinity : this.maxBombAmmo;
    this.gunAmmo = this.unlimited ? Infinity : this.maxGunAmmo;
    this.cooldown = 0;
    this.gunCooldown = 0;
    this.bombCooldown = 0;
    this.flareCooldown = 0;
    this.side = 1;
  }

  /** 经过补给点：补满全部弹药（干扰弹始终无限） */
  refillAmmo() {
    if (this.unlimited) return false;
    const before = this.ammo + this.bombAmmo + this.gunAmmo;
    this.ammo = this.maxAmmo;
    this.bombAmmo = this.maxBombAmmo;
    this.gunAmmo = this.maxGunAmmo;
    return this.ammo + this.bombAmmo + this.gunAmmo > before;
  }

  getAmmoSnapshot() {
    return [this.unlimited ? -1 : this.ammo, this.unlimited ? -1 : this.bombAmmo, this.unlimited ? -1 : this.gunAmmo];
  }

  clear() {
    for (const m of this.missiles) {
      this.root.remove(m.group);
      m.group.traverse(o => { if (o.material) o.material.dispose(); });
    }
    this.missiles = [];
    for (const b of this.bombs) {
      this._removeBomb(b);
    }
    this.bombs = [];
    for (const p of this.bPuffs) { this.root.remove(p.mesh); p.mesh.material.dispose(); }
    this.bPuffs = [];
    this._clearFlares();
    this.gunDamageAt?.clear();
    this.lastHitResult = null;
    for (const b of this.bursts) {
      this.root.remove(b.group);
      b.group.traverse(o => { if (o.material) o.material.dispose(); });
    }
    this.bursts = [];
    for (const t of this.tracers) { this.root.remove(t.mesh); t.mesh.material.dispose(); }
    this.tracers = [];
  }

  /** 发射一发导弹；返回是否成功 */
  fire(flight) {
    if ((!this.unlimited && this.ammo <= 0) || this.cooldown > 0 || !flight) return false;
    if (!this.unlimited) this.ammo -= 1;
    this.cooldown = 0.38;
    this.side *= -1;

    const yaw = flight.yaw || 0;
    const pitch = flight.pitch || 0;
    const fwd = new THREE.Vector3(
      -Math.sin(yaw) * Math.cos(pitch),
      Math.sin(pitch),
      -Math.cos(yaw) * Math.cos(pitch)
    ).normalize();
    const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    const span = flight.config?.wingspan || 12;

    const group = new THREE.Group();
    const body = new THREE.Mesh(this.bodyGeo, new THREE.MeshStandardMaterial({ color: '#e9f3ff', metalness: 0.55, roughness: 0.35 }));
    const nose = new THREE.Mesh(this.noseGeo, new THREE.MeshStandardMaterial({ color: '#ff5a4d', metalness: 0.3, roughness: 0.4 }));
    nose.position.z = -1.9;
    const flame = new THREE.Mesh(this.flameGeo, new THREE.MeshBasicMaterial({
      color: '#ffb54d', transparent: true, opacity: 0.9,
      blending: THREE.AdditiveBlending, depthWrite: false
    }));
    flame.position.z = 2.6;
    group.add(body, nose, flame);

    const pos = flight.pos.clone()
      .addScaledVector(right, this.side * span * 0.30)
      .addScaledVector(fwd, 2.0);
    pos.y -= 0.6;
    group.position.copy(pos);
    this.root.add(group);

    const m = {
      group, flame,
      pos,
      vel: fwd.clone().multiplyScalar(Math.max(flight.speed || 80, 90) + 210),
      age: 0,
      life: 7.5,
      trailTimer: 0,
      trail: [],
      target: null
    };
    this.missiles.push(m);
    m.target = this._pickTarget(m, LOCK_RANGE, LOCK_COS);
    this.lastLock = m.target;
    m.group.lookAt(m.pos.clone().sub(m.vel)); // 模型机头朝 -Z，须让 -Z 指向速度方向
    return true;
  }

  /** 所有可打击目标（空中 + 地面 + 海面 + 敌军），排除我方僚机等友军单位 */
  getTargets() {
    const out = [];
    for (const p of this.providers) {
      if (p?.getTargets) out.push(...p.getTargets());
    }
    return out.filter(t => t && t.alive !== false && t.faction !== 'friendly');
  }

  _destroyTarget(target) {
    if (target?.provider?.destroy) return target.provider.destroy(target);
    return this.traffic?.destroy(target) || this.life?.destroy(target);
  }

  /** 机枪扫射：发射 3 条曳光弹，命准前方锥内目标可将其击毁 */
  gun(flight) {
    if (!flight || this.gunCooldown > 0 || (!this.unlimited && this.gunAmmo <= 0)) return false;
    this.gunCooldown = 0.16;
    if (!this.unlimited) this.gunAmmo = Math.max(0, this.gunAmmo - 3);
    const yaw = flight.yaw || 0;
    const pitch = flight.pitch || 0;
    const fwd = new THREE.Vector3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)).normalize();
    const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    const span = flight.config?.wingspan || 12;
    for (let k = 0; k < 3; k++) {
      const mesh = new THREE.Mesh(this.tracerGeo, new THREE.MeshBasicMaterial({
        color: '#ffd479', transparent: true, opacity: 0.95,
        blending: THREE.AdditiveBlending, depthWrite: false
      }));
      const start = flight.pos.clone().addScaledVector(right, (k - 1) * Math.min(2.2, span * 0.12)).addScaledVector(fwd, span * 0.5);
      mesh.position.copy(start).addScaledVector(fwd, 70);
      mesh.lookAt(mesh.position.clone().sub(fwd));
      this.root.add(mesh);
      this.tracers.push({ mesh, age: 0 });
    }
    // 前方 1100m / 9° 锥内命中判定：必须抵近扫射才能命中
    let hit = null, best = Infinity;
    for (const t of this.getTargets()) {
      const to = t.position.clone().sub(flight.pos);
      const d = to.length();
      if (d > GUN_RANGE || d < 1) continue;
      const cos = to.dot(fwd) / d;
      if (cos < GUN_COS) continue;
      if (d < best) { best = d; hit = t; }
    }
    this.lastGunHit = !!hit;
    this.lastGunHitTarget = hit || null;
    this.lastHitResult = null;
    if (hit) {
      const now = performance.now();
      const prev = this.gunDamageAt.get(hit.id) || 0;
      // 同一目标 0.26s 内只结算一次伤害：连射时也能依次看到冒烟 → 着火 → 爆炸
      if (now - prev >= 260) {
        this.gunDamageAt.set(hit.id, now);
        if (this.gunDamageAt.size > 96) this.gunDamageAt.clear();
        const res = applyTargetDamage(hit, 1, hit.position, 'gun');
        this.lastHitResult = res;
        const airlinerKill = res.destroyed && hit.kind === 'traffic';
        this.spawnBurst(hit.position, airlinerKill ? 0.85 : (res.destroyed
          ? Math.min(1.4, Math.max(0.7, (hit.radius || 8) / 22))
          : 0.5));
        this.onHit?.(hit, hit.position.clone(), res, 'gun');
      }
    }
    return true;
  }

  /** 自由落体投放「反潜导弹」（无动力航弹）：继承载机水平速度后受重力下落，触地或近炸产生范围杀伤 */
  dropBomb(flight) {
    if (!flight || this.bombCooldown > 0 || (!this.unlimited && this.bombAmmo <= 0)) return false;
    this.bombCooldown = 0.55;
    if (!this.unlimited) this.bombAmmo = Math.max(0, this.bombAmmo - 1);
    const yaw = flight.yaw || 0, pitch = flight.pitch || 0;
    const fwd = new THREE.Vector3(
      -Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)
    ).normalize();

    const group = new THREE.Group();
    const body = new THREE.Mesh(this.bombBodyGeo, new THREE.MeshStandardMaterial({ color: '#d8e4f0', metalness: 0.6, roughness: 0.32 }));
    const nose = new THREE.Mesh(this.bombNoseGeo, new THREE.MeshStandardMaterial({ color: '#ff6b2b', emissive: '#ff5a1f', emissiveIntensity: 0.35, metalness: 0.25, roughness: 0.4 }));
    nose.position.z = -3.2;
    const fins = new THREE.Mesh(this.bombFinGeo, new THREE.MeshStandardMaterial({ color: '#8fa4b8', metalness: 0.5, roughness: 0.45 }));
    fins.position.z = 2.0;
    const glow = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTexture(), color: '#ffb35c', transparent: true, opacity: 0.9,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    }));
    glow.position.z = 3.2;
    glow.scale.setScalar(8);
    group.add(body, nose, fins, glow);

    const pos = flight.pos.clone().addScaledVector(fwd, -1.5);
    pos.y -= Math.max(3.5, (flight.config?.height || 8) * 0.35);
    group.position.copy(pos);
    this.root.add(group);

    const vel = fwd.clone().multiplyScalar(Math.max(flight.speed || 80, 60) * 0.82);
    vel.y = Math.min(vel.y, 0) - 8;
    group.lookAt(pos.clone().sub(vel)); // 模型机头朝 -Z
    // 投放瞬间亮闪，让「已投放」在追尾视角也有明确反馈
    const flash = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTexture(), color: '#ffe0a0', transparent: true, opacity: 0.95,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    }));
    flash.position.copy(pos);
    flash.scale.setScalar(22);
    this.root.add(flash);
    this.bPuffs.push({ mesh: flash, age: 0, flash: true });
    this.bombs.push({ group, pos, vel, glow, age: 0, life: 14, trailTimer: 0, trail: [] });
    return true;
  }

  _removeBomb(b) {
    for (const p of b.trail) { this.root.remove(p.mesh); p.mesh.material.dispose(); }
    this.root.remove(b.group);
    b.group.traverse(o => { if (o.material) o.material.dispose(); });
  }

  _detonateBomb(b, pos) {
    this.spawnBurst(pos, 1.75);
    const blast = 78;
    let hitAny = false;
    for (const t of this.getTargets()) {
      const dist = t.position.distanceTo(pos);
      if (dist > Math.max(blast, hitR(t) + 45)) continue;
      const res = applyTargetDamage(t, 1, pos, 'bomb');
      if (!res || res.skipped) continue;
      hitAny = true;
      this.lastHitResult = res;
      this.onHit?.(t, pos.clone(), res, 'bomb');
    }
    if (!hitAny) this.onExpire?.();
  }

  /** 发射干扰弹：无敌军演习时也可投放红外诱饵，敌军演习时由 EnemySystem 负责诱骗导弹 */
  fireFlares(flight) {
    if (!flight || this.flareCooldown > 0) return { ok: false, reason: 'cooldown' };
    this.flareCooldown = 1.0;
    this.spawnFlareVisual(flight);
    return { ok: true, decoyed: 0, failed: 0, total: 0 };
  }

  /** 干扰弹视觉唯一实现：单机/敌军演习/联机回放均走这里，保证观感一致 */
  spawnFlareVisual(flight) {
    if (!flight) return;
    const yaw = flight.yaw || 0, pitch = flight.pitch || 0;
    const fwd = new THREE.Vector3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)).normalize();
    const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    const v0 = flight.speed || 80;
    const span = flight.config?.wingspan || 14;
    const glowTex = glowTexture();
    // 左右翼下交替喷发，相对载机只略慢一点（留在追尾视野内数秒），形成金色扇面 + 浓烟幕
    for (let k = 0; k < 14; k++) {
      const side = k % 2 ? 1 : -1;
      const idx = Math.floor(k / 2);
      const off = side * (span * 0.42 + idx * 2.0);
      const p = flight.pos.clone()
        .addScaledVector(right, off)
        .addScaledVector(fwd, -5 - idx * 1.7);
      p.y -= 2.0;
      const g = new THREE.Group();
      const core = new THREE.Mesh(this.flareCoreGeo, new THREE.MeshBasicMaterial({ color: '#fffbe0', toneMapped: false }));
      const halo = new THREE.Mesh(this.flareHaloGeo, new THREE.MeshBasicMaterial({
        color: '#ff9c2a', transparent: true, opacity: 0.55,
        blending: THREE.AdditiveBlending, depthWrite: false
      }));
      const glow = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glowTex, color: '#fff0a8', transparent: true, opacity: 0.98,
        blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
      }));
      glow.scale.setScalar(24);
      const tail = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glowTex, color: '#ff8c2e', transparent: true, opacity: 0.75,
        blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
      }));
      tail.scale.set(10, 22, 1);
      tail.position.set(0, -1.2, 0);
      g.add(core, halo, glow, tail);
      g.position.copy(p);
      this.root.add(g);
      const vel = fwd.clone().multiplyScalar(v0 * 0.86 + 6)
        .addScaledVector(right, side * (10 + idx * 4))
        .add(new THREE.Vector3(0, -12 - Math.random() * 6, 0));
      this.flares.push({ group: g, halo, glow, tail, pos: p, vel, age: 0, life: 3.6 + Math.random() * 0.6, puffTimer: 0 });
    }
    const flash = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTex, color: '#ffe29a', transparent: true, opacity: 0.95,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    }));
    flash.position.copy(flight.pos).addScaledVector(fwd, -9);
    flash.scale.setScalar(42);
    this.root.add(flash);
    this.flareFlash = { sprite: flash, age: 0, life: 0.95 };
    for (const side of [-1, 1]) {
      const wing = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glowTex, color: '#fff2c0', transparent: true, opacity: 1,
        blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
      }));
      wing.position.copy(flight.pos).addScaledVector(right, side * span * 0.42).addScaledVector(fwd, -5);
      wing.scale.setScalar(30);
      this.root.add(wing);
      this.bPuffs.push({ mesh: wing, age: 0, flash: true });
    }
  }

  _clearFlares() {
    for (const f of this.flares) {
      this.root.remove(f.group);
      f.group.traverse(o => { if (o.material) o.material.dispose(); });
    }
    this.flares = [];
    if (this.flareFlash) {
      this.root.remove(this.flareFlash.sprite);
      this.flareFlash.sprite.material.dispose();
      this.flareFlash = null;
    }
  }

  _updateFlares(dt) {
    for (let i = this.flares.length - 1; i >= 0; i--) {
      const f = this.flares[i];
      f.age += dt;
      f.vel.y -= 5 * dt;
      f.vel.multiplyScalar(1 - 0.35 * dt);
      f.pos.addScaledVector(f.vel, dt);
      f.group.position.copy(f.pos);
      const k = f.age / f.life;
      const pulse = 1 + 0.28 * Math.sin(f.age * 26 + i);
      f.group.scale.setScalar(Math.max(0.15, (1 - k * 0.35) * pulse));
      f.halo.scale.setScalar(1.6 + Math.sin(f.age * 20 + i) * 0.35);
      f.glow.material.opacity = Math.max(0, 0.98 * (1 - k * 0.85));
      f.glow.scale.setScalar(24 + Math.sin(f.age * 22 + i) * 5);
      f.tail.material.opacity = Math.max(0, 0.75 * (1 - k));
      f.puffTimer += dt;
      if (f.puffTimer >= 0.06) {
        f.puffTimer = 0;
        const puff = new THREE.Mesh(this.trailGeo, new THREE.MeshBasicMaterial({
          color: '#e2e8f0', transparent: true, opacity: 0.76, depthWrite: false
        }));
        puff.position.copy(f.pos);
        puff.scale.setScalar(0.9);
        this.root.add(puff);
        this.bPuffs.push({ mesh: puff, age: 0 });
      }
      if (f.age >= f.life) {
        this.root.remove(f.group);
        f.group.traverse(o => { if (o.material) o.material.dispose(); });
        this.flares.splice(i, 1);
      }
    }
    if (this.flareFlash) {
      const ff = this.flareFlash;
      ff.age += dt;
      const k = ff.age / ff.life;
      ff.sprite.material.opacity = Math.max(0, 0.95 * (1 - k));
      ff.sprite.scale.setScalar(42 + k * 86);
      if (ff.age >= ff.life) {
        this.root.remove(ff.sprite);
        ff.sprite.material.dispose();
        this.flareFlash = null;
      }
    }
    for (let i = this.bPuffs.length - 1; i >= 0; i--) {
      const p = this.bPuffs[i];
      p.age += dt;
      if (p.flash) {
        p.mesh.scale.setScalar(30 + p.age * 45);
        p.mesh.material.opacity = Math.max(0, 1 - p.age / 0.45);
        if (p.age >= 0.45) {
          this.root.remove(p.mesh); p.mesh.material.dispose(); this.bPuffs.splice(i, 1);
        }
      } else {
        p.mesh.scale.setScalar(0.9 + p.age * 3.0);
        p.mesh.position.y += dt * 2.5;
        p.mesh.material.opacity = Math.max(0, 0.76 * (1 - p.age / 1.6));
        if (p.age >= 1.6) {
          this.root.remove(p.mesh); p.mesh.material.dispose(); this.bPuffs.splice(i, 1);
        }
      }
    }
  }

  /** 在指定位置生成一次爆炸（可多个并存）；duration 用于击落大型客机时的长余焰/浓烟 */
  spawnBurst(pos, scale = 1, duration = 1) {
    const group = new THREE.Group();
    group.position.copy(pos);
    const s = THREE.MathUtils.clamp(scale, 0.7, 2.4);
    const d = Math.max(0.6, duration);
    const parts = [];
    const core = new THREE.Mesh(this.burstGeo, new THREE.MeshBasicMaterial({
      color: '#ffd05a', transparent: true, opacity: 0.95, depthWrite: false
    }));
    group.add(core);
    parts.push({ mesh: core, vel: new THREE.Vector3(), from: 0.4 * s, to: 13 * s, life: 0.9 * d, drag: 0.8, gravity: 16 });
    const halo = new THREE.Mesh(this.burstGeo, new THREE.MeshBasicMaterial({
      color: '#ff6b2b', transparent: true, opacity: 0.6, depthWrite: false
    }));
    group.add(halo);
    parts.push({ mesh: halo, vel: new THREE.Vector3(), from: 0.6 * s, to: 18 * s, life: 1.2 * d, drag: 0.8, gravity: 16 });
    for (let i = 0; i < (d > 1.5 ? 22 : 14); i++) {
      const a = Math.random() * Math.PI * 2;
      const e = (Math.random() - 0.2) * 1.3;
      const sp = (20 + Math.random() * 28) * s;
      const spark = new THREE.Mesh(this.sparkGeo, new THREE.MeshBasicMaterial({
        color: i % 3 === 0 ? '#6ee8ff' : '#ffb23d', transparent: true, opacity: 1, depthWrite: false
      }));
      group.add(spark);
      parts.push({
        mesh: spark,
        vel: new THREE.Vector3(Math.cos(a) * Math.cos(e) * sp, Math.sin(e) * sp + 8, Math.sin(a) * Math.cos(e) * sp),
        from: 1, to: 0.15, life: (0.9 + Math.random() * 0.7) * d, drag: 0.8, gravity: 16
      });
    }
    if (d > 1.5) {
      // 击落大型客机：叠加缓慢膨胀的火球与黑烟，让爆炸余韵明显多持续一会
      for (let i = 0; i < 10; i++) {
        const a = Math.random() * Math.PI * 2;
        const e = (Math.random() - 0.3) * 1.1;
        const isSmoke = i >= 4;
        const puff = new THREE.Mesh(this.burstGeo, new THREE.MeshBasicMaterial({
          color: isSmoke ? (i % 2 ? '#3a3f45' : '#2a2e33') : '#ff8a28',
          transparent: true, opacity: isSmoke ? 0.66 : 0.85, depthWrite: false
        }));
        group.add(puff);
        parts.push({
          mesh: puff,
          vel: new THREE.Vector3(Math.cos(a) * (9 + Math.random() * 16) * s, (Math.sin(e) * 12 + 9) * s, Math.sin(a) * (9 + Math.random() * 16) * s),
          from: 2.2 * s, to: (isSmoke ? 34 : 24) * s,
          life: (isSmoke ? 3.4 : 2.4) * Math.min(d / 3, 1.35),
          drag: 0.45, gravity: isSmoke ? -2 : 4,
          baseOpacity: isSmoke ? 0.66 : 0.85
        });
      }
    }
    this.root.add(group);
    this.bursts.push({ group, parts, age: 0, duration: d });
  }

  _pickTarget(m, maxDist = LOCK_RANGE, minCos = LOCK_COS) {
    const dir = m.vel.clone().normalize();
    let best = null, bestScore = Infinity;
    for (const t of this.getTargets()) {
      if (t.faction === 'friendly') continue;
      const to = t.position.clone().sub(m.pos);
      const dist = to.length();
      if (dist > maxDist || dist < 1) continue;
      const cos = to.dot(dir) / dist;
      if (cos < minCos) continue;
      const score = dist * (1.4 - cos);
      if (score < bestScore) { bestScore = score; best = t; }
    }
    return best;
  }

  update(dt) {
    if (this.cooldown > 0) this.cooldown = Math.max(0, this.cooldown - dt);
    if (this.gunCooldown > 0) this.gunCooldown = Math.max(0, this.gunCooldown - dt);
    if (this.bombCooldown > 0) this.bombCooldown = Math.max(0, this.bombCooldown - dt);
    if (this.flareCooldown > 0) this.flareCooldown = Math.max(0, this.flareCooldown - dt);

    // 自由落体反潜导弹：无动力、受重力下落，近炸/触地爆裂并造成范围伤害
    for (let i = this.bombs.length - 1; i >= 0; i--) {
      const b = this.bombs[i];
      b.age += dt;
      b.vel.y -= 26 * dt;
      b.vel.multiplyScalar(Math.max(0, 1 - dt * 0.12));
      b.pos.addScaledVector(b.vel, dt);
      b.group.position.copy(b.pos);
      b.group.lookAt(b.pos.clone().sub(b.vel));
      if (b.glow) b.glow.scale.setScalar(8 + Math.sin(b.age * 24) * 2.5);
      b.trailTimer += dt;
      if (b.trailTimer >= 0.045) {
        b.trailTimer = 0;
        const puff = new THREE.Mesh(this.trailGeo, new THREE.MeshBasicMaterial({
          color: '#eef4ff', transparent: true, opacity: 0.72, depthWrite: false
        }));
        puff.position.copy(b.pos);
        puff.scale.setScalar(1.1);
        this.root.add(puff);
        b.trail.push({ mesh: puff, age: 0 });
        // 内层白热细尾，强化下坠轨迹的方向感
        const hot = new THREE.Sprite(new THREE.SpriteMaterial({
          map: glowTexture(), color: '#ffd089', transparent: true, opacity: 0.8,
          blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
        }));
        hot.position.copy(b.pos);
        hot.scale.setScalar(4.5);
        this.root.add(hot);
        b.trail.push({ mesh: hot, age: 0, hot: true });
      }
      for (let k = b.trail.length - 1; k >= 0; k--) {
        const p = b.trail[k];
        p.age += dt;
        const life = p.hot ? 0.55 : 2.4;
        p.mesh.scale.setScalar(p.hot ? 4.5 * (1 - p.age / life) : 1.1 + p.age * 2.6);
        p.mesh.material.opacity = Math.max(0, (p.hot ? 0.8 : 0.72) * (1 - p.age / life));
        if (p.age >= life) {
          this.root.remove(p.mesh); p.mesh.material.dispose();
          b.trail.splice(k, 1);
        }
      }
      const groundY = this.traffic?.getHeight?.(b.pos.x, b.pos.z) || 0;
      let near = null, best = Infinity;
      for (const t of this.getTargets()) {
        const d = t.position.distanceTo(b.pos);
        if (d < hitR(t) + 28 && d < best) { best = d; near = t; }
      }
      if (near) {
        this._detonateBomb(b, b.pos.clone());
        this._removeBomb(b);
        this.bombs.splice(i, 1);
      } else if (b.pos.y <= groundY + 1.5 || b.age >= b.life) {
        b.pos.y = Math.max(b.pos.y, groundY);
        this._detonateBomb(b, b.pos.clone());
        this._removeBomb(b);
        this.bombs.splice(i, 1);
      }
    }
    for (let i = this.tracers.length - 1; i >= 0; i--) {
      const t = this.tracers[i];
      t.age += dt;
      t.mesh.material.opacity = Math.max(0, 0.95 * (1 - t.age / 0.13));
      if (t.age >= 0.13) {
        this.root.remove(t.mesh); t.mesh.material.dispose();
        this.tracers.splice(i, 1);
      }
    }

    for (let i = this.missiles.length - 1; i >= 0; i--) {
      const m = this.missiles[i];
      m.age += dt;
      // 简易制导：只追踪发射时锁定的近距离目标；飞行中最多重新截获 450m 内目标
      if (!m.target || !m.target.alive) m.target = this._pickTarget(m, 450, 0.85);
      const speed = m.vel.length(); // 必须先保存速度，copy(cur) 会把模长归一成 1
      if (m.target) {
        const desired = m.target.position.clone().sub(m.pos).normalize();
        const cur = m.vel.clone().normalize();
        cur.lerp(desired, Math.min(1, dt * 4.2)).normalize();
        m.vel.copy(cur).multiplyScalar(Math.min(420, speed + 60 * dt));
      } else {
        m.vel.setLength(Math.min(420, speed + 45 * dt));
      }
      m.pos.addScaledVector(m.vel, dt);
      m.group.position.copy(m.pos);
      m.group.lookAt(m.pos.clone().sub(m.vel));
      m.flame.scale.set(1, 1, 0.8 + Math.random() * 0.5);

      // 尾迹烟团
      m.trailTimer += dt;
      if (m.trailTimer >= 0.05) {
        m.trailTimer = 0;
        const puff = new THREE.Mesh(this.trailGeo, new THREE.MeshBasicMaterial({
          color: '#e8f2ff', transparent: true, opacity: 0.55, depthWrite: false
        }));
        puff.position.copy(m.pos).addScaledVector(m.vel.clone().normalize(), -2.2);
        puff.scale.setScalar(0.7);
        this.root.add(puff);
        m.trail.push({ mesh: puff, age: 0 });
      }
      for (let k = m.trail.length - 1; k >= 0; k--) {
        const p = m.trail[k];
        p.age += dt;
        p.mesh.scale.setScalar(0.7 + p.age * 2.4);
        p.mesh.material.opacity = Math.max(0, 0.55 * (1 - p.age / 1.1));
        if (p.age >= 1.1) {
          this.root.remove(p.mesh); p.mesh.material.dispose();
          m.trail.splice(k, 1);
        }
      }

      // 命中判定：仅当已锁定目标且进入近炸引信范围才算命中，杜绝远距离乱点命中
      let hit = null;
      const fuse = Math.max(30, Math.min(72, hitR(m.target) * 1.35));
      if (m.target && m.target.alive && m.target.position.distanceTo(m.pos) < fuse) hit = m.target;
      if (hit) {
        const res = applyTargetDamage(hit, m.damage || 1, m.pos, 'missile');
        const airlinerKill = res.destroyed && hit.kind === 'traffic';
        this.spawnBurst(m.pos, airlinerKill ? 1.0 : (res.destroyed
          ? Math.min(1.8, Math.max(0.9, (hit.radius || 12) / 22))
          : (hit.kind === 'landmark' ? 1.25 : 0.75)));
        this.lastHitResult = res;
        this.onHit?.(hit, m.pos.clone(), res, 'missile');
      }
      const groundY = this.traffic?.getHeight?.(m.pos.x, m.pos.z) || 0;
      const hitGround = m.pos.y < groundY + 2;
      if (hitGround && !hit) this.spawnBurst(m.pos, 0.9);
      if (hit || m.age >= m.life || hitGround || m.pos.y < groundY - 5) {
        if (!hit) this.onExpire?.();
        for (const p of m.trail) { this.root.remove(p.mesh); p.mesh.material.dispose(); }
        this.root.remove(m.group);
        m.group.traverse(o => { if (o.material) o.material.dispose(); });
        this.missiles.splice(i, 1);
      }
    }

    this.updateBursts(dt);
  }

  /** 单独更新爆裂特效：联机客机端只回放爆炸，不推进本地物理/导弹 */
  updateBursts(dt) {
    this._updateFlares(dt);
    for (let i = this.bursts.length - 1; i >= 0; i--) {
      const b = this.bursts[i];
      b.age += dt;
      let alive = 0;
      for (const p of b.parts) {
        const t = b.age / p.life;
        if (t >= 1) { p.mesh.visible = false; continue; }
        alive++;
        p.mesh.visible = true;
        const e = 1 - Math.pow(1 - t, 3);
        p.mesh.scale.setScalar(p.from + (p.to - p.from) * e);
        p.mesh.position.addScaledVector(p.vel, dt);
        p.vel.y -= (p.gravity ?? 16) * dt;
        p.vel.multiplyScalar(Math.max(0, 1 - dt * (p.drag ?? 0.8)));
        const base = p.baseOpacity ?? (p.mesh.material.color.getHex() === 0xff6b2b ? 0.6 : 1);
        p.mesh.material.opacity = base * (1 - t * t);
      }
      if (!alive) {
        this.root.remove(b.group);
        b.group.traverse(o => { if (o.material) o.material.dispose(); });
        this.bursts.splice(i, 1);
      }
    }
  }

  dispose() {
    this.clear();
    this.scene.remove(this.root);
    for (const g of [this.bodyGeo, this.noseGeo, this.flameGeo, this.trailGeo, this.burstGeo, this.sparkGeo, this.tracerGeo,
      this.bombBodyGeo, this.bombNoseGeo, this.bombFinGeo, this.flareCoreGeo, this.flareHaloGeo]) g.dispose();
  }
}
