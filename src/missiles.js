import * as THREE from 'three';
import { applyTargetDamage } from './damage.js';
import { createFireMaterial, glowTexture, smokeTexture } from './fx.js';

/**
 * 导弹 / 机枪 / 自由落体投放航弹 / 干扰弹系统（三阶段打击：冒烟 → 着火 → 爆炸）
 * 按机型装备区分：战斗机（导弹+机枪+投放航弹+干扰弹）、运输机（投放航弹+干扰弹）、客机（仅干扰弹）
 * 统一锁定 TrafficSystem（空中航班）、WorldLifeSystem（车辆/列车/轮船/行人/地标）
 * 与 EnemySystem（敌军飞机/士兵/油桶）。每次命中扣 1 点，第 3 次命中才击毁。
 */
/** 导弹锁定与机枪命中距离上限：必须靠近目标才能击中，不能远距离乱点命中 */
export const LOCK_RANGE = 1300;
export const LOCK_COS = 0.86;   // 约 30.7°，正面视锥更友好，孩子更容易锁定
export const GUN_RANGE = 1300;
export const GUN_COS = 0.955;   // 约 17.2°：高速掠过时留出更友好的命中窗口
/** 空中航班体型大、高度分层，给更宽松的接战距离；地面目标仍保持原射程 */
const rangeFor = (base, t) => base * (t?.kind === 'traffic' ? 1.35 : 1);
// 武器命中半径：优先使用目标契约中的扩大命中体积，避免与物理碰撞半径耦合
const hitR = (t) => t?.hitRadius || t?.radius || 8;
// 建筑锚点在楼底，按「楼底→楼顶」的立体包围盒计算距离，避免轰炸楼顶时判定落空
const targetDist = (t, p) => {
  if (!t?.position) return Infinity;
  if (t.kind === 'building' && t.height) {
    const top = t.position.y + t.height;
    const dy = Math.max(t.position.y - p.y, 0, p.y - top);
    return Math.hypot(t.position.x - p.x, dy, t.position.z - p.z);
  }
  return t.position.distanceTo(p);
};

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
    this.firePatches = [];  // 航弹触地后的地面持续燃烧火场
    this.bPuffs = [];
    this.launchGlows = [];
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
    this.tracerGeo = new THREE.CylinderGeometry(0.22, 0.22, 180, 6);
    this.tracerGeo.rotateX(Math.PI / 2);
    this.side = 1;
    this.onHit = null;       // (target, pos, result, weapon) => void
    this.onExpire = null;    // () => void
    this.lastLock = null;    // 最近一次发射是否锁定目标（用于 HUD 提示）
    this.lastGunHit = false;
    this.lastGunHitTarget = null;
    this.lastHitResult = null;
    this.gunDamageAt = new Map(); // 同一目标两次机炮伤害的最小间隔，保证冒烟/着火阶段看得见

    // 弹体与特效按「追尾镜头下清晰可见」定尺寸，不再跟着小翼展一起缩成看不见的小点
    this.bodyGeo = new THREE.CylinderGeometry(0.36, 0.46, 5.6, 8);
    this.bodyGeo.rotateX(Math.PI / 2); // 沿 -Z 指向前方
    this.noseGeo = new THREE.ConeGeometry(0.36, 1.5, 8);
    this.noseGeo.rotateX(-Math.PI / 2);
    this.flameGeo = new THREE.ConeGeometry(0.72, 5.2, 8, 1, true);
    this.flameGeo.rotateX(Math.PI / 2);
    this.trailGeo = new THREE.SphereGeometry(0.65, 6, 5);
    this.burstGeo = new THREE.IcosahedronGeometry(4.5, 1);
    this.sparkGeo = new THREE.IcosahedronGeometry(0.55, 0);
    this.bombBodyGeo = new THREE.CylinderGeometry(1.05, 1.3, 6.2, 10);
    this.bombBodyGeo.rotateX(Math.PI / 2);
    this.bombNoseGeo = new THREE.ConeGeometry(1.05, 2.2, 10);
    this.bombNoseGeo.rotateX(-Math.PI / 2);
    this.bombFinGeo = new THREE.BoxGeometry(3.8, 0.16, 1.6);
    this.bombFlameGeo = new THREE.ConeGeometry(1.5, 6.5, 8, 1, true);
    this.bombFlameGeo.rotateX(Math.PI / 2);
    this.flareCoreGeo = new THREE.SphereGeometry(0.35, 8, 6);
    this.flareHaloGeo = new THREE.SphereGeometry(0.75, 8, 6);
    this.fireConeGeo = new THREE.ConeGeometry(1.1, 3.6, 7, 1, true).translate(0, 1.8, 0);
    this.emberGeo = new THREE.CircleGeometry(5.5, 16).rotateX(-Math.PI / 2);
  }

  /** 小翼展机型的武器特效放大系数：战斗机适度放大，客机/运输机保持原尺度 */
  _fxScale(flight) {
    const span = flight?.config?.wingspan || 14;
    return span < 26 ? THREE.MathUtils.clamp(24 / span, 1, 1.8) : 1;
  }

  /** 发射/投放瞬间的局部光点：克制亮度，避免夕阳高亮场景整屏闪白 */
  _spawnLaunchGlow(pos, color = '#ffb860', size = 8, life = 0.35, opacity = 0.45) {
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTexture(), color, transparent: true, opacity,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    }));
    sprite.position.copy(pos);
    sprite.scale.setScalar(size);
    this.root.add(sprite);
    this.launchGlows.push({ sprite, age: 0, life, size, opacity });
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
    for (const g of this.launchGlows) { this.root.remove(g.sprite); g.sprite.material.dispose(); }
    this.launchGlows = [];
    for (const f of this.firePatches) this._removeGroundFire(f);
    this.firePatches = [];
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
    const nose = new THREE.Mesh(this.noseGeo, new THREE.MeshStandardMaterial({ color: '#ff5a4d', emissive: '#ff3a2a', emissiveIntensity: 0.35, metalness: 0.3, roughness: 0.4 }));
    nose.position.z = -3.35;
    const flame = new THREE.Mesh(this.flameGeo, new THREE.MeshBasicMaterial({
      color: '#ffb54d', transparent: true, opacity: 0.95,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    }));
    flame.position.z = 4.6;
    const tailGlow = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTexture(), color: '#ff9a3c', transparent: true, opacity: 0.6,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    }));
    tailGlow.position.z = 4.4;
    tailGlow.scale.setScalar(7);
    group.add(body, nose, flame, tailGlow);

    const fxScale = this._fxScale(flight);
    const pos = flight.pos.clone()
      .addScaledVector(right, this.side * Math.max(span * 0.30, 3.6))
      .addScaledVector(fwd, 2.0);
    pos.y -= 0.8;
    group.position.copy(pos);
    this.root.add(group);
    this._spawnLaunchGlow(pos, '#ffd98a', 6 * fxScale, 0.32, 0.38);
    this._spawnLaunchGlow(pos, '#ff8c2e', 9 * fxScale, 0.45, 0.28);

    const m = {
      group, flame, tailGlow, fxScale,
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
      mesh.position.copy(start).addScaledVector(fwd, 90);
      mesh.lookAt(mesh.position.clone().sub(fwd));
      this.root.add(mesh);
      this.tracers.push({ mesh, age: 0 });
      if (k === 0) this._spawnLaunchGlow(start, '#ffd27a', 4.5 * this._fxScale(flight), 0.2, 0.32);
    }
    // 前方 1100m / 9° 锥内命中判定：必须抵近扫射才能命中
    let hit = null, best = Infinity;
    for (const t of this.getTargets()) {
      const to = t.position.clone().sub(flight.pos);
      const d = targetDist(t, flight.pos);
      if (d > rangeFor(GUN_RANGE, t) || d < 1) continue;
      const cos = to.dot(fwd) / Math.max(to.length(), 1);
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

  /** 自由落体投放航弹（无动力）：继承载机水平速度后受重力下落，触地或近炸产生范围杀伤 */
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
    const nose = new THREE.Mesh(this.bombNoseGeo, new THREE.MeshStandardMaterial({ color: '#ff6b2b', emissive: '#ff5a1f', emissiveIntensity: 0.5, metalness: 0.25, roughness: 0.4 }));
    nose.position.z = -4.2;
    const fins = new THREE.Mesh(this.bombFinGeo, new THREE.MeshStandardMaterial({ color: '#8fa4b8', metalness: 0.5, roughness: 0.45 }));
    fins.position.z = 2.6;
    const flame = new THREE.Mesh(this.bombFlameGeo, new THREE.MeshBasicMaterial({
      color: '#ffb44d', transparent: true, opacity: 0.7,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    }));
    flame.position.z = 5.7;
    const glow = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTexture(), color: '#ffb35c', transparent: true, opacity: 0.6,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    }));
    glow.position.z = 5.4;
    glow.scale.setScalar(8);
    group.add(body, nose, fins, flame, glow);

    const fxScale = this._fxScale(flight);
    const pos = flight.pos.clone().addScaledVector(fwd, -2.5);
    pos.y -= Math.max(4.5, (flight.config?.height || 8) * 0.45);
    group.position.copy(pos);
    this.root.add(group);

    const vel = fwd.clone().multiplyScalar(Math.max(flight.speed || 80, 60) * 0.82);
    vel.y = Math.min(vel.y, 0) - 16;
    group.lookAt(pos.clone().sub(vel)); // 模型机头朝 -Z
    // 投放瞬间的局部橙色光点：清晰提示已投放，但不做大面积闪白
    this._spawnLaunchGlow(pos, '#ffd98a', 10 * fxScale, 0.35, 0.4);
    this._spawnLaunchGlow(pos, '#ff8a2e', 16 * fxScale, 0.5, 0.3);
    this.bombs.push({ group, pos, vel, glow, flame, fxScale, age: 0, life: 14, trailTimer: 0, trail: [] });
    return true;
  }

  _removeBomb(b) {
    for (const p of b.trail) { this.root.remove(p.mesh); p.mesh.material.dispose(); }
    this.root.remove(b.group);
    b.group.traverse(o => { if (o.material) o.material.dispose(); });
  }

  _detonateBomb(b, pos) {
    this.spawnBurst(pos, 2.0);
    // 触地或近地引爆：留下持续燃烧的地面火场（高空引爆不在地面凭空起火）
    const groundY = this.traffic?.getHeight?.(pos.x, pos.z) || 0;
    if (pos.y <= groundY + 32) this.spawnGroundFire(pos, 1.0 + Math.min(0.35, ((b.fxScale || 1) - 1) * 0.35));
    const blast = 78;
    let hitAny = false;
    for (const t of this.getTargets()) {
      const dist = targetDist(t, pos);
      if (dist > Math.max(blast, hitR(t) + 45)) continue;
      const res = applyTargetDamage(t, 1, pos, 'bomb');
      if (!res || res.skipped) continue;
      hitAny = true;
      this.lastHitResult = res;
      this.onHit?.(t, pos.clone(), res, 'bomb');
    }
    if (!hitAny) this.onExpire?.();
  }

  /** 航弹触地火场：余烬 + 7 簇动态火焰舌 + 克制暖光 + 上升烟柱，约 7.5 秒渐熄 */
  spawnGroundFire(pos, scale = 1.0, life = 7.5) {
    const s = THREE.MathUtils.clamp(scale, 0.7, 1.5);
    const groundY = this.traffic?.getHeight?.(pos.x, pos.z) || 0;
    const group = new THREE.Group();
    group.position.set(pos.x, groundY + 0.12, pos.z);

    const ember = new THREE.Mesh(this.emberGeo, new THREE.MeshBasicMaterial({
      color: '#ff5b1f', transparent: true, opacity: 0.32,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    }));
    ember.scale.setScalar(s * 0.9);
    group.add(ember);

    const fireMat = createFireMaterial({ opacity: 0.72 });
    const flames = [];
    for (let i = 0; i < 7; i++) {
      const a = (i / 7) * Math.PI * 2 + Math.random() * 0.5;
      const rad = i === 0 ? 0 : (0.8 + Math.random() * 1.8) * s;
      const cone = new THREE.Mesh(this.fireConeGeo, fireMat);
      const bx = Math.cos(a) * rad, bz = Math.sin(a) * rad;
      cone.position.set(bx, 0, bz);
      cone.rotation.y = Math.random() * Math.PI * 2;
      const baseH = (i === 0 ? 1.15 : 0.62 + Math.random() * 0.4) * s;
      cone.scale.set(0.72 * s, baseH, 0.72 * s);
      group.add(cone);
      flames.push({ mesh: cone, bx, bz, baseH, phase: Math.random() * Math.PI * 2, radius: 0.72 * s });
    }
    const glow = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTexture(), color: '#ff9c3c', transparent: true, opacity: 0.32,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    }));
    glow.position.y = 1.8 * s;
    glow.scale.setScalar(8 * s);
    group.add(glow);

    const smokes = [];
    for (let i = 0; i < 5; i++) {
      const puff = new THREE.Sprite(new THREE.SpriteMaterial({
        map: smokeTexture(), color: '#3c4147', transparent: true, opacity: 0.18, depthWrite: false
      }));
      const a = Math.random() * Math.PI * 2, rad = Math.random() * 1.6 * s;
      puff.position.set(Math.cos(a) * rad, Math.random() * 5 * s, Math.sin(a) * rad);
      puff.scale.setScalar((2.2 + Math.random() * 1.2) * s);
      group.add(puff);
      smokes.push({ mesh: puff, bx: puff.position.x, bz: puff.position.z, phase: Math.random() * 3 });
    }
    this.root.add(group);
    const patch = { group, ember, fireMat, flames, glow, smokes, scale: s, age: 0, life };
    this.firePatches.push(patch);
    return patch;
  }

  _removeGroundFire(f) {
    this.root.remove(f.group);
    f.ember.material.dispose();
    f.fireMat.dispose();
    f.glow.material.dispose();
    for (const s of f.smokes) s.mesh.material.dispose();
  }

  _updateGroundFires(dt) {
    for (let i = this.firePatches.length - 1; i >= 0; i--) {
      const f = this.firePatches[i];
      f.age += dt;
      const t = f.age / f.life;
      if (t >= 1) { this._removeGroundFire(f); this.firePatches.splice(i, 1); continue; }
      // 前 0.8s 旺燃，随后约 6.7s 缓慢衰减至熄灭
      const intensity = t < 0.11 ? (0.45 + 0.55 * t / 0.11) : Math.pow(1 - (t - 0.11) / 0.89, 1.35);
      f.fireMat.uniforms.uTime.value = f.age;
      f.fireMat.uniforms.uOpacity.value = 0.72 * intensity;
      f.ember.material.opacity = 0.32 * Math.pow(intensity, 0.7);
      f.ember.scale.setScalar(f.scale * (0.9 + 0.06 * Math.sin(f.age * 5)));
      f.glow.material.opacity = 0.32 * intensity;
      f.glow.scale.setScalar(8 * f.scale * (0.65 + 0.35 * intensity));
      for (const fl of f.flames) {
        const flick = 0.72 + 0.2 * Math.sin(f.age * 11 + fl.phase) + 0.12 * Math.cos(f.age * 17 + fl.phase * 1.7);
        fl.mesh.visible = intensity > 0.01;
        fl.mesh.scale.set(fl.radius * (0.9 + 0.1 * flick), Math.max(0.03, fl.baseH * flick * intensity), fl.radius * (0.9 + 0.1 * flick));
        fl.mesh.position.x = fl.bx + Math.sin(f.age * 4.5 + fl.phase) * 0.2 * f.scale;
        fl.mesh.position.z = fl.bz + Math.cos(f.age * 5.2 + fl.phase) * 0.2 * f.scale;
      }
      for (const sm of f.smokes) {
        const h = ((f.age * 2.4 + sm.phase) % (14 * f.scale));
        sm.mesh.position.set(sm.bx + Math.sin(f.age * 1.4 + sm.phase) * 0.6, 0.8 + h, sm.bz);
        sm.mesh.scale.setScalar((2.2 + h * 0.14) * f.scale);
        sm.mesh.material.opacity = 0.18 * intensity * (1 - h / (14 * f.scale));
      }
    }
  }

  /** 发射干扰弹：无敌军演习时也可投放红外诱饵，敌军演习时由 EnemySystem 负责诱骗导弹 */
  fireFlares(flight) {
    if (!flight || this.flareCooldown > 0) return { ok: false, reason: 'cooldown' };
    this.flareCooldown = 1.0;
    this.spawnFlareVisual(flight);
    return { ok: true, decoyed: 0, failed: 0, total: 0 };
  }

  /** 干扰弹视觉唯一实现：从机尾向正后方扇形撒开，单机/敌军演习/联机回放均走这里 */
  spawnFlareVisual(flight) {
    if (!flight) return;
    const yaw = flight.yaw || 0, pitch = flight.pitch || 0;
    const fwd = new THREE.Vector3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)).normalize();
    const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    const v0 = flight.speed || 80;
    const span = flight.config?.wingspan || 14;
    const length = flight.config?.length || span * 1.1;
    // 大飞机（如 An-225）的焰点与烟幕要随翼展同步放大，小战斗机保持精致
    const fs = THREE.MathUtils.clamp(span / 26, 0.9, 2.8);
    const glowTex = glowTexture();
    const smokeTex = smokeTexture();
    // 发射点为机尾喷口：沿机身向后半个机长，绝不在翼尖/机翼两侧
    const tailOffset = Math.max(6, length * 0.5);
    const tail = flight.pos.clone().addScaledVector(fwd, -tailOffset);
    tail.y -= Math.max(0.8, (flight.config?.height || 8) * 0.08);
    // 相对载机后飘速度：大飞机追尾镜头更远，后飘更快；小飞机保留更长可视时间
    const backRatio = THREE.MathUtils.clamp(0.86 - span * 0.0028, 0.58, 0.86);
    const lateral = Math.max(9, v0 * 0.15);
    const count = 18;
    for (let k = 0; k < count; k++) {
      // 交替左右、由内向外依次点火，形成以机尾为顶点的对称后向扇形
      const side = k % 2 ? 1 : -1;
      const fan = ((k >> 1) / (count / 2 - 1)) * 2 - 1; // -1（先）→ +1（后）
      const p = tail.clone()
        .addScaledVector(right, side * (0.6 + Math.abs(fan) * 1.4) + (Math.random() - 0.5) * 0.8)
        .addScaledVector(fwd, -Math.random() * 1.6);
      p.y += (Math.random() - 0.5) * 0.8;
      const g = new THREE.Group();
      // 纯柔边光点精灵：避免低面数球体在近相机处变成硬边大圆盘
      const halo = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glowTex, color: '#ff9c2a', transparent: true, opacity: 0.55,
        blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
      }));
      halo.scale.setScalar(0.75);
      const core = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glowTex, color: '#fff2c0', transparent: true, opacity: 0.9,
        blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
      }));
      core.scale.setScalar(0.3);
      const tailGlow = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glowTex, color: '#ff8c2e', transparent: true, opacity: 0.4,
        blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
      }));
      tailGlow.scale.set(0.35, 1.1, 1);
      tailGlow.position.set(0, -0.5, 0);
      g.add(halo, core, tailGlow);
      g.position.copy(p);
      const size = fs * 1.4;
      g.scale.setScalar(size);
      g.visible = false;
      this.root.add(g);
      const vel = fwd.clone().multiplyScalar(v0 * (backRatio + (Math.random() - 0.5) * 0.06))
        .addScaledVector(right, side * lateral * (0.35 + Math.abs(fan) * 0.65) * (0.85 + Math.random() * 0.3))
        .add(new THREE.Vector3(0, -4 - Math.random() * 4, 0));
      this.flares.push({
        group: g, halo, core, tail: tailGlow, pos: p, vel,
        carrier: flight, tailOffset,
        fx: fs, size, delay: k * 0.028, age: 0,
        life: 3.4 + Math.random() * 0.6, puffTimer: 0
      });
    }
    // 机尾小光点：低亮度提示已投放，不覆盖全屏
    this._spawnLaunchGlow(tail, '#ffd27a', 1.6 * fs, 0.28, 0.22);
    this._spawnLaunchGlow(tail, '#ff8c2e', 2.4 * fs, 0.36, 0.16);
    // 机尾先铺少量灰烟，点击瞬间就有喷发反馈而不闪白
    for (let i = 0; i < 3; i++) {
      const puff = new THREE.Sprite(new THREE.SpriteMaterial({
        map: smokeTex, color: '#b8c2ce', transparent: true, opacity: 0.26, depthWrite: false
      }));
      puff.position.copy(tail)
        .addScaledVector(right, (i - 1) * 1.6 * fs)
        .addScaledVector(fwd, -2 - i * 1.4);
      puff.scale.setScalar(2.4 * fs);
      this.root.add(puff);
      this.bPuffs.push({ mesh: puff, age: 0, smoke: true, fx: fs, baseOpacity: 0.26, life: 1.4 });
    }
  }

  _clearFlares() {
    for (const f of this.flares) {
      this.root.remove(f.group);
      f.group.traverse(o => { if (o.material) o.material.dispose(); });
    }
    this.flares = [];
  }

  _updateFlares(dt) {
    for (let i = this.flares.length - 1; i >= 0; i--) {
      const f = this.flares[i];
      // 未点火前随载机一起前进，保证每一颗都从「当前机尾」射出，而不是留在旧位置
      if (f.delay > 0) {
        f.delay -= dt;
        // 点火前始终贴在载机当前机尾，即使转向/变速也不会错位
        if (f.carrier) {
          const cy = f.carrier.yaw || 0, cp = f.carrier.pitch || 0;
          const cf = new THREE.Vector3(-Math.sin(cy) * Math.cos(cp), Math.sin(cp), -Math.cos(cy) * Math.cos(cp)).normalize();
          f.pos.copy(f.carrier.pos).addScaledVector(cf, -f.tailOffset);
          f.pos.y -= Math.max(0.8, (f.carrier.config?.height || 8) * 0.08);
        }
        f.group.position.copy(f.pos);
        continue;
      }
      if (!f.group.visible) f.group.visible = true;
      f.age += dt;
      f.vel.y -= 6.5 * dt;
      f.vel.multiplyScalar(1 - 0.22 * dt);
      f.pos.addScaledVector(f.vel, dt);
      f.group.position.copy(f.pos);
      const k = f.age / f.life;
      const pulse = 1 + 0.28 * Math.sin(f.age * 26 + i);
      f.group.scale.setScalar(Math.max(0.15, (1 - k * 0.32) * pulse) * (f.size || f.fx));
      f.halo.scale.setScalar(0.75 + Math.sin(f.age * 20 + i) * 0.15);
      f.core.material.opacity = Math.max(0, 0.9 * (1 - k * 0.8));
      f.core.scale.setScalar(0.3 + Math.sin(f.age * 22 + i) * 0.06);
      f.tail.material.opacity = Math.max(0, 0.4 * (1 - k));
      // 柔和灰烟精灵：少量粒子形成烟幕，不叠加纯白光晕
      f.puffTimer += dt;
      if (f.puffTimer >= 0.12) {
        f.puffTimer = 0;
        const puff = new THREE.Sprite(new THREE.SpriteMaterial({
          map: smokeTexture(), color: '#b8c2ce', transparent: true, opacity: 0.26, depthWrite: false
        }));
        puff.position.copy(f.pos);
        puff.scale.setScalar(2.6 * f.fx);
        this.root.add(puff);
        this.bPuffs.push({ mesh: puff, age: 0, smoke: true, fx: f.fx, baseOpacity: 0.26, life: 1.4 });
      }
      if (f.age >= f.life) {
        this.root.remove(f.group);
        f.group.traverse(o => { if (o.material) o.material.dispose(); });
        this.flares.splice(i, 1);
      }
    }
    for (let i = this.bPuffs.length - 1; i >= 0; i--) {
      const p = this.bPuffs[i];
      p.age += dt;
      const life = p.life || 1.5;
      const k = p.age / life;
      if (k >= 1) {
        this.root.remove(p.mesh); p.mesh.material.dispose(); this.bPuffs.splice(i, 1);
        continue;
      }
      if (p.smoke) {
        p.mesh.scale.setScalar((2.0 + p.age * 3.0) * (p.fx || 1));
        p.mesh.position.y += dt * 2.5;
        p.mesh.material.opacity = (p.baseOpacity || 0.72) * (1 - k * k);
      } else {
        p.mesh.scale.setScalar(0.9 + p.age * 3.0);
        p.mesh.position.y += dt * 2.5;
        p.mesh.material.opacity = Math.max(0, 0.76 * (1 - k));
      }
    }
  }

  _updateLaunchGlows(dt) {
    for (let i = this.launchGlows.length - 1; i >= 0; i--) {
      const g = this.launchGlows[i];
      g.age += dt;
      const k = g.age / g.life;
      if (k >= 1) {
        this.root.remove(g.sprite);
        g.sprite.material.dispose();
        this.launchGlows.splice(i, 1);
        continue;
      }
      g.sprite.scale.setScalar(g.size * (1 + k * 0.6));
      g.sprite.material.opacity = (g.opacity ?? 0.45) * Math.pow(1 - k, 1.8);
    }
  }

  /** 在指定位置生成一次爆炸（可多个并存）；duration 用于击落大型客机时的长余焰/浓烟 */
  spawnBurst(pos, scale = 1, duration = 1) {
    const group = new THREE.Group();
    group.position.copy(pos);
    const s = THREE.MathUtils.clamp(scale, 0.7, 2.4);
    const d = Math.max(0.6, duration);
    const parts = [];
    // 中心暖光：明显但不刺眼，避免近距离引爆时整屏泛白
    const flash = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTexture(), color: '#ffe0a0', transparent: true, opacity: 0.55,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    }));
    group.add(flash);
    parts.push({ mesh: flash, vel: new THREE.Vector3(), from: 5 * s, to: 18 * s, life: 0.6 * d, drag: 0, gravity: 0, baseOpacity: 0.55 });
    const core = new THREE.Mesh(this.burstGeo, new THREE.MeshBasicMaterial({
      color: '#ffd05a', transparent: true, opacity: 0.9, depthWrite: false
    }));
    group.add(core);
    parts.push({ mesh: core, vel: new THREE.Vector3(), from: 0.5 * s, to: 12 * s, life: 0.95 * d, drag: 0.8, gravity: 16 });
    const halo = new THREE.Mesh(this.burstGeo, new THREE.MeshBasicMaterial({
      color: '#ff6b2b', transparent: true, opacity: 0.5, depthWrite: false
    }));
    group.add(halo);
    parts.push({ mesh: halo, vel: new THREE.Vector3(), from: 0.7 * s, to: 17 * s, life: 1.25 * d, drag: 0.8, gravity: 16, baseOpacity: 0.5 });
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
      const dist = targetDist(t, m.pos);
      if (dist > rangeFor(maxDist, t) || dist < 1) continue;
      const cos = to.dot(dir) / Math.max(to.length(), 1);
      if (cos < minCos) continue;
      // 空中/移动目标优先，建筑只在明显更近时接管锁定
      const score = dist * (1.4 - cos) * (t.kind === 'building' ? 1.45 : 1);
      if (score < bestScore) { bestScore = score; best = t; }
    }
    return best;
  }

  update(dt) {
    if (this.cooldown > 0) this.cooldown = Math.max(0, this.cooldown - dt);
    if (this.gunCooldown > 0) this.gunCooldown = Math.max(0, this.gunCooldown - dt);
    if (this.bombCooldown > 0) this.bombCooldown = Math.max(0, this.bombCooldown - dt);
    if (this.flareCooldown > 0) this.flareCooldown = Math.max(0, this.flareCooldown - dt);

    // 自由落体投放航弹：无动力、受重力下落，近炸/触地爆裂并造成范围伤害
    for (let i = this.bombs.length - 1; i >= 0; i--) {
      const b = this.bombs[i];
      b.age += dt;
      b.vel.y -= 26 * dt;
      b.vel.multiplyScalar(Math.max(0, 1 - dt * 0.12));
      b.pos.addScaledVector(b.vel, dt);
      b.group.position.copy(b.pos);
      b.group.lookAt(b.pos.clone().sub(b.vel));
      if (b.glow) b.glow.scale.setScalar((8 + Math.sin(b.age * 24) * 2) * (b.fxScale || 1));
      if (b.flame) b.flame.scale.set(1, 1, 0.8 + Math.random() * 0.45);
      b.trailTimer += dt;
      if (b.trailTimer >= 0.045) {
        b.trailTimer = 0;
        const fx = b.fxScale || 1;
        // 外层灰烟弧线：在追尾视角能清楚看到投放航弹的下坠轨迹，但不发白
        const puff = new THREE.Sprite(new THREE.SpriteMaterial({
          map: smokeTexture(), color: '#c8d0da', transparent: true, opacity: 0.5, depthWrite: false
        }));
        puff.position.copy(b.pos);
        puff.scale.setScalar(2.6 * fx);
        this.root.add(puff);
        b.trail.push({ mesh: puff, age: 0, baseScale: 2.6 * fx, grow: 2.4, life: 2.4, baseOpacity: 0.5 });
        // 内层橙色小尾焰，强化下坠方向感
        const hot = new THREE.Sprite(new THREE.SpriteMaterial({
          map: glowTexture(), color: '#ffb054', transparent: true, opacity: 0.55,
          blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
        }));
        hot.position.copy(b.pos);
        hot.scale.setScalar(5 * fx);
        this.root.add(hot);
        b.trail.push({ mesh: hot, age: 0, baseScale: 5 * fx, hot: true, life: 0.5, baseOpacity: 0.55 });
      }
      for (let k = b.trail.length - 1; k >= 0; k--) {
        const p = b.trail[k];
        p.age += dt;
        const life = p.life || 2.6;
        const k2 = p.age / life;
        p.mesh.scale.setScalar(p.baseScale * (p.hot ? (1 - k2 * 0.7) : (1 + p.age * p.grow)));
        p.mesh.material.opacity = Math.max(0, (p.baseOpacity || 0.78) * (1 - k2 * k2));
        if (p.age >= life) {
          this.root.remove(p.mesh); p.mesh.material.dispose();
          b.trail.splice(k, 1);
        }
      }
      const groundY = this.traffic?.getHeight?.(b.pos.x, b.pos.z) || 0;
      let near = null, best = Infinity;
      for (const t of this.getTargets()) {
        const d = targetDist(t, b.pos);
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
      t.mesh.material.opacity = Math.max(0, 0.95 * (1 - t.age / 0.18));
      if (t.age >= 0.18) {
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
      if (m.tailGlow) m.tailGlow.scale.setScalar((7 + Math.random() * 2) * (m.fxScale || 1));

      // 双层尾迹：灰白烟拖尾 + 橙色小焰核，醒目但不刺眼
      m.trailTimer += dt;
      if (m.trailTimer >= 0.045) {
        m.trailTimer = 0;
        const fx = m.fxScale || 1;
        const back = m.vel.clone().normalize().multiplyScalar(-3.4);
        const puff = new THREE.Sprite(new THREE.SpriteMaterial({
          map: smokeTexture(), color: '#cfd7e2', transparent: true, opacity: 0.52, depthWrite: false
        }));
        puff.position.copy(m.pos).add(back);
        puff.scale.setScalar(2.2 * fx);
        this.root.add(puff);
        m.trail.push({ mesh: puff, age: 0, baseScale: 2.2 * fx, grow: 2.2, life: 1.5, baseOpacity: 0.52 });
        const hot = new THREE.Sprite(new THREE.SpriteMaterial({
          map: glowTexture(), color: '#ffb054', transparent: true, opacity: 0.55,
          blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
        }));
        hot.position.copy(m.pos).addScaledVector(back, 0.5);
        hot.scale.setScalar(5 * fx);
        this.root.add(hot);
        m.trail.push({ mesh: hot, age: 0, baseScale: 5 * fx, hot: true, life: 0.4, baseOpacity: 0.55 });
      }
      for (let k = m.trail.length - 1; k >= 0; k--) {
        const p = m.trail[k];
        p.age += dt;
        const life = p.life || 1.6;
        const k2 = p.age / life;
        p.mesh.scale.setScalar(p.baseScale * (p.hot ? (1 - k2 * 0.75) : (1 + p.age * p.grow)));
        p.mesh.material.opacity = Math.max(0, (p.baseOpacity || 0.72) * (1 - k2 * k2));
        if (p.age >= life) {
          this.root.remove(p.mesh); p.mesh.material.dispose();
          m.trail.splice(k, 1);
        }
      }

      // 命中判定：仅当已锁定目标且进入近炸引信范围才算命中，杜绝远距离乱点命中
      let hit = null;
      const fuse = Math.max(30, Math.min(72, hitR(m.target) * 1.35));
      if (m.target && m.target.alive && targetDist(m.target, m.pos) < fuse) hit = m.target;
      if (hit) {
        const res = applyTargetDamage(hit, m.damage || 1, m.pos, 'missile');
        const airlinerKill = res.destroyed && hit.kind === 'traffic';
        this.spawnBurst(m.pos, airlinerKill ? 1.15 : (res.destroyed
          ? Math.min(2.0, Math.max(1.05, (hit.radius || 12) / 20))
          : (hit.kind === 'landmark' ? 1.45 : 0.95)));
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
    this._updateLaunchGlows(dt);
    this._updateGroundFires(dt);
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
      this.bombBodyGeo, this.bombNoseGeo, this.bombFinGeo, this.bombFlameGeo, this.flareCoreGeo, this.flareHaloGeo,
      this.fireConeGeo, this.emberGeo]) g.dispose();
  }
}
