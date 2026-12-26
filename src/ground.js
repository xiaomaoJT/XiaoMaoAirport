import * as THREE from 'three';
import { applyTargetDamage } from './damage.js';
import { createFireMaterial, glowTexture } from './fx.js';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const wrapPi = (a) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

/**
 * 地面探索模式：
 *  - 从停稳的飞机舱门生成一名小机长，万向摇杆相机相对移动（绝不出现「推上却横着走」）
 *  - 靠近后按「上车 / 登机」即可驾驶车辆，或登上停放客机回到飞行
 *  - 支持首页直接选择车辆，开局即坐在驾驶座上
 *  - 全部使用世界坐标，位置与地形高度同源，不穿地
 */
export class GroundMode {
  constructor({ scene, world, camera, getFlight, onBoardPlane, onExit, onEvent }) {
    this.scene = scene;
    this.world = world;
    this.camera = camera;
    this.getFlight = getFlight;
    this.onBoardPlane = onBoardPlane;
    this.onExit = onExit;
    this.onEvent = onEvent || null;
    this.active = false;
    this.mode = 'walk'; // 'walk' | 'vehicle'
    this.driven = null;
    this.driveOrig = null;
    this.vehicleCfg = null;
    this.selfTarget = null;
    this.speed = 0;
    this.boostTimer = 0;      // 车辆超级加速剩余时长
    this.boostCooldown = 0;   // 车辆超级加速冷却
    this.boostDuration = 3.2;
    this.boostCooldownMax = 11;
    this.move = { dx: 0, dy: 0 };
    this.yaw = 0;      // 人物朝向（模型机头 -Z）
    this.camYaw = 0;   // 相机环绕角，与人物朝向解耦
    this.prompt = '';
    this.canAct = false;
    this.nearest = null;
    this.walkPhase = 0;
    this.camPos = new THREE.Vector3();
    this.camLook = new THREE.Vector3();
    // ---- 人物战斗状态 ----
    this.maxHp = 5;
    this.hp = this.maxHp;
    this.invuln = 0;                                  // 受击后的短暂无敌
    this.cd = { jump: 0, melee: 0, shoot: 0, molotov: 0, grenade: 0, vehicleWeapon: 0 };
    this.airborne = false;                            // 跳跃中（大幅降低敌兵命中率）
    this.vy = 0;
    this.jumpY = 0;
    this.armSwing = 0;                                // 近战挥臂计时
    this.throwTimer = 0;                              // 投掷抬臂计时
    this.shootKick = 0;                               // 开枪后坐力（枪口上跳）
    this.projectiles = [];                            // 燃烧瓶 / 手榴弹
    this.fires = [];                                  // 燃烧区域
    this.blasts = [];                                 // 爆炸闪光
    this.puffs = [];                                  // 尾烟
    this.tracers = [];                                // 弹道曳光
    this.vehicleMissiles = [];                        // 车载制导导弹
    this.lastAim = null;                              // 炮塔最近一次瞄准结果（供 HUD 锁定提示）
    this._initFx();
    this.character = this.buildCharacter();
    this.character.visible = false;
    scene.add(this.character);
  }

  /** 战斗特效共享几何 / 材质（一次性创建） */
  _initFx() {
    const flameGeo = new THREE.ConeGeometry(0.52, 2.4, 10, 1, true);
    flameGeo.translate(0, 1.2, 0); // 底部对齐原点，便于从地面窜起
    this.fx = {
      flameGeo,
      glowGeo: new THREE.CircleGeometry(1, 24).rotateX(-Math.PI / 2),
      charGeo: new THREE.CircleGeometry(1, 20).rotateX(-Math.PI / 2),
      puffGeo: new THREE.SphereGeometry(0.42, 6, 5),
      emberGeo: new THREE.IcosahedronGeometry(0.10, 0),
      tracerGeo: new THREE.BoxGeometry(0.18, 0.18, 1),
      projGeo: new THREE.SphereGeometry(0.17, 8, 6),
      blastGeo: new THREE.SphereGeometry(1, 12, 10),
      ringGeo: new THREE.RingGeometry(0.82, 1, 28).rotateX(-Math.PI / 2),
      glowTex: glowTexture(),
      fireCoreMat: createFireMaterial({ hot: '#fffbe0', mid: '#ffd45a', cool: '#ff8a22', opacity: 0.95 }),
      fireMidMat: createFireMaterial({ hot: '#ffe39a', mid: '#ff7e1c', cool: '#b62a08', opacity: 0.82 }),
      fireOuterMat: createFireMaterial({ hot: '#ffae45', mid: '#e64a12', cool: '#7a1a06', opacity: 0.55 }),
      smokeMat: new THREE.MeshBasicMaterial({ color: '#d7dde3', transparent: true, opacity: 0.5, depthWrite: false }),
      boostMat: new THREE.MeshBasicMaterial({ color: '#ffb240', transparent: true, opacity: 0.92, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
      tracerMat: new THREE.MeshBasicMaterial({ color: '#ffe08a', transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
      blastMat: new THREE.MeshBasicMaterial({ color: '#ffb347', transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
      ringMat: new THREE.MeshBasicMaterial({ color: '#ffd9a0', transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }),
      molotovMat: new THREE.MeshStandardMaterial({ color: '#ffb347', emissive: '#ff6a00', emissiveIntensity: 0.8, roughness: 0.3 }),
      grenadeMat: new THREE.MeshStandardMaterial({ color: '#33482f', roughness: 0.55, metalness: 0.45 }),
      missileBodyGeo: new THREE.CylinderGeometry(0.28, 0.34, 4.6, 8),
      missileTipGeo: new THREE.ConeGeometry(0.28, 1.0, 8),
      missileFlameGeo: new THREE.ConeGeometry(0.55, 3.2, 8, 1, true).rotateX(Math.PI / 2),
      missileMat: new THREE.MeshStandardMaterial({ color: '#e6edf5', roughness: 0.36, metalness: 0.55 }),
      missileTipMat: new THREE.MeshStandardMaterial({ color: '#d94b3d', roughness: 0.4, emissive: '#5a1008', emissiveIntensity: 0.4 }),
      missileFlameMat: new THREE.MeshBasicMaterial({ color: '#ffb347', transparent: true, opacity: 0.78, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false })
    };
  }

  buildCharacter() {
    const g = new THREE.Group();
    const uniform = new THREE.MeshStandardMaterial({ color: '#2468b8', roughness: 0.65 });
    const vest = new THREE.MeshStandardMaterial({ color: '#38d6ff', roughness: 0.5, emissive: '#0c3e55', emissiveIntensity: 0.35 });
    const skin = new THREE.MeshStandardMaterial({ color: '#f4c7a1', roughness: 0.75 });
    const capMat = new THREE.MeshStandardMaterial({ color: '#0e2b44', roughness: 0.5 });
    const pants = new THREE.MeshStandardMaterial({ color: '#16324f', roughness: 0.8 });

    const torso = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.72, 0.38), uniform);
    torso.position.y = 1.12; torso.castShadow = true; g.add(torso);
    const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.64, 0.14, 0.40), vest);
    stripe.position.y = 1.16; g.add(stripe);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.24, 12, 10), skin);
    head.position.y = 1.68; head.castShadow = true; g.add(head);
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.26, 0.14, 12), capMat);
    cap.position.y = 1.87; g.add(cap);
    const brim = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.04, 0.22), capMat);
    brim.position.set(0, 1.80, -0.22); g.add(brim);

    const makeLimb = (x, y, mat, len = 0.62) => {
      const pivot = new THREE.Group();
      pivot.position.set(x, y, 0);
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.18, len, 0.18), mat);
      mesh.position.y = -len / 2;
      mesh.castShadow = true;
      pivot.add(mesh);
      g.add(pivot);
      return pivot;
    };
    this.legL = makeLimb(-0.16, 0.76, pants, 0.74);
    this.legR = makeLimb(0.16, 0.76, pants, 0.74);
    this.armL = makeLimb(-0.40, 1.42, uniform, 0.58);
    this.armR = makeLimb(0.40, 1.42, uniform, 0.58);
    // 右手的水枪/玩具步枪：平时垂在身侧，抬臂时用枪座反向补偿，枪口始终朝前
    const gunPivot = new THREE.Group();
    gunPivot.position.set(0, -0.58, 0);
    const gunMat = new THREE.MeshStandardMaterial({ color: '#1d2530', roughness: 0.45, metalness: 0.5 });
    const gunBody = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.14, 0.74), gunMat);
    gunBody.position.set(0, -0.04, -0.28); gunBody.castShadow = true;
    const gunGrip = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.24, 0.14), gunMat);
    gunGrip.position.set(0, 0.02, -0.06);
    const gunMuzzle = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.2, 6), new THREE.MeshStandardMaterial({ color: '#ffb347', emissive: '#7a3c00', emissiveIntensity: 0.4 }));
    gunMuzzle.rotation.x = Math.PI / 2; gunMuzzle.position.set(0, -0.04, -0.72);
    gunPivot.add(gunBody, gunGrip, gunMuzzle);
    this.armR.add(gunPivot);
    this.gunPivot = gunPivot;
    this.rifle = gunBody;
    // 背包，让背影也更好认
    const pack = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.5, 0.2), new THREE.MeshStandardMaterial({ color: '#ff8f43', roughness: 0.6 }));
    pack.position.set(0, 1.16, 0.27); g.add(pack);
    return g;
  }

  /** 从飞机右侧舱门走下；传入 spawn={pos,yaw} 时从跳伞落点开始地面探索 */
  start(spawn = null) {
    const flight = this.getFlight();
    if (!flight && !spawn) return false;
    this.active = true;
    this.mode = 'walk';
    this.speed = 0;
    this.boostTimer = 0;
    this.boostCooldown = 0;
    this.move = { dx: 0, dy: 0 };
    this.driven = null;
    this.driveOrig = null;
    this.vehicleCfg = null;
    this.selfTarget = null;
    this.lastAim = null;
    // 重置人物战斗状态
    this.hp = this.maxHp;
    this.invuln = 1.5;
    this.airborne = false; this.vy = 0; this.jumpY = 0;
    for (const k of Object.keys(this.cd)) this.cd[k] = 0;
    this._clearCombatFx();
    if (spawn?.pos) {
      const y = this.world.groundHeight(spawn.pos.x, spawn.pos.z);
      this.character.position.set(spawn.pos.x, y, spawn.pos.z);
      this.yaw = spawn.yaw ?? 0;
      this.camYaw = wrapPi(this.yaw + Math.PI);
      this.camDist = 15;
      this.character.rotation.y = this.yaw;
      this.character.visible = true;
      this.camPos.set(
        this.character.position.x + Math.sin(this.camYaw) * this.camDist,
        y + 6.4,
        this.character.position.z + Math.cos(this.camYaw) * this.camDist
      );
      this.camLook.set(this.character.position.x, y + 1.8, this.character.position.z);
      this.snapCamera();
      this.updatePrompt();
    } else {
      this._placeAtPlane(flight);
    }
    return true;
  }

  /** 把人物放到飞机右侧舱门旁（开局与受击撤回共用） */
  _placeAtPlane(flight) {
    const cy = Math.cos(flight.yaw), sy = Math.sin(flight.yaw);
    const span = flight.config.wingspan || 16;
    // 放到机翼外侧（超过发动机短舱），避免人物与相机被发动机/机翼挡住
    const side = Math.max(3.4, span * 0.36);
    const camDist = Math.max(13, span * 0.22 + 6);
    // 右舷方向 = (cos(yaw), -sin(yaw))，机坪就在跑道右侧
    const x = flight.pos.x + side * cy;
    const z = flight.pos.z - side * sy;
    const y = this.world.groundHeight(x, z);
    this.character.position.set(x, y, z);
    this.yaw = flight.yaw - Math.PI / 2; // 朝右舷机坪
    // 相机放在人物右前方（机坪一侧），人物在前景、机身在背景，绝不被飞机遮挡
    this.camYaw = flight.yaw + Math.PI / 2;
    this.camDist = camDist;
    this.character.rotation.y = this.yaw;
    this.character.visible = true;
    this.camPos.set(x + Math.sin(this.camYaw) * camDist, y + 6.4, z + Math.cos(this.camYaw) * camDist);
    this.camLook.set(x, y + 1.8, z);
    this.snapCamera();
    this.updatePrompt();
  }

  /** 首页直接选车开局：把指定车辆挂到世界坐标并进入驾驶模式 */
  startVehicle(obj) {
    if (!obj) return false;
    this.active = true;
    this.mode = 'vehicle';
    this.hp = this.maxHp;
    this.invuln = 1.0;
    this.airborne = false; this.vy = 0; this.jumpY = 0;
    for (const k of Object.keys(this.cd)) this.cd[k] = 0;
    this.character.visible = false;
    this.speed = 0;
    this.move = { dx: 0, dy: 0 };
    this.driven = obj;
    this.vehicleCfg = obj.userData.vehicleConfig || null;
    // 机坪车辆在自由世界目标池里也登记了静态目标，必须记录自身引用避免自锁
    this.selfTarget = this.world.life?.entities?.find(e => e.holder === obj)?.ref || null;
    this.lastAim = null;
    this.driveOrig = {
      parent: obj.parent,
      pos: obj.position.clone(),
      rot: obj.rotation.clone(),
      driven: !!obj.userData.groundDriven
    };
    obj.userData.groundDriven = true;
    this.scene.attach(obj);
    const wp = new THREE.Vector3();
    obj.getWorldPosition(wp);
    const e = new THREE.Euler().setFromQuaternion(obj.getWorldQuaternion(new THREE.Quaternion()), 'YXZ');
    this.yaw = e.y;
    this.camYaw = this.yaw;
    const dist = 23;
    this.camPos.set(wp.x + Math.sin(this.camYaw) * dist, wp.y + 9.0, wp.z + Math.cos(this.camYaw) * dist);
    this.camLook.set(wp.x - Math.sin(this.yaw) * 3, wp.y + 2.8, wp.z - Math.cos(this.yaw) * 3);
    this.snapCamera();
    this.updatePrompt();
    return true;
  }

  stop() {
    if (this.driven) this.exitVehicle();
    this.active = false;
    this.character.visible = false;
    this.boostTimer = 0;
    this.boostCooldown = 0;
    this.move = { dx: 0, dy: 0 };
    this.prompt = '';
    this.canAct = false;
    this.nearest = null;
    this.lastAim = null;
    this.airborne = false; this.vy = 0; this.jumpY = 0;
    this._clearCombatFx();
  }

  /** 清理投掷物 / 火焰 / 爆炸 / 曳光等临时特效 */
  _clearCombatFx() {
    for (const p of this.projectiles) this.scene.remove(p.mesh);
    for (const f of this.fires) {
      this.scene.remove(f.group);
      f.charMat?.dispose(); f.bedMat?.dispose(); f.smokeMat?.dispose(); f.emberMat?.dispose();
      for (const s of f.smoke || []) s.mesh.material.dispose();
      for (const em of f.embers || []) em.mesh.material.dispose();
    }
    for (const m of this.vehicleMissiles) { this.scene.remove(m.mesh); m.sprite?.material?.dispose(); }
    this.vehicleMissiles.length = 0;
    for (const b of this.blasts) this.scene.remove(b.group);
    for (const p of this.puffs) { this.scene.remove(p.mesh); if (p.ownMat) p.mesh.material.dispose(); }
    for (const t of this.tracers) this.scene.remove(t.mesh);
    this.projectiles = []; this.fires = []; this.blasts = []; this.puffs = []; this.tracers = [];
  }

  /** 万向摇杆输入：dx 右为正，dy 前为正，范围 [-1, 1] */
  setMove(dx, dy) {
    this.move.dx = clamp(dx, -1, 1);
    this.move.dy = clamp(dy, -1, 1);
  }

  /** 手指在画面上滑动可转动地面视角 */
  rotateCamera(delta) {
    this.camYaw = wrapPi(this.camYaw + delta);
  }

  /** 找到最近的可交互目标（含玩家自己的飞机） */
  updatePrompt() {
    const p = this.mode === 'vehicle'
      ? this.driven.position
      : this.character.position;
    let best = null, bestD = Infinity;
    const consider = (obj, data, maxDist) => {
      if (!obj || obj === this.driven || obj.visible === false) return;
      const wp = new THREE.Vector3();
      obj.getWorldPosition(wp);
      const d = Math.hypot(wp.x - p.x, wp.z - p.z);
      if (d < maxDist && d < bestD) { bestD = d; best = { obj, ...data, dist: d }; }
    };
    const flight = this.getFlight();
    if (flight && this.mode === 'walk') {
      consider(flight.groundRef || null, { kind: 'own-plane', name: '回到我的飞机' }, 42);
    }
    for (const obj of this.world.groundInteractables || []) {
      const data = obj.userData.groundInteractable;
      if (!data) continue;
      const maxDist = data.kind === 'parked-plane' ? 32 : 16;
      consider(obj, data, maxDist);
    }
    this.nearest = best;
    if (this.mode === 'vehicle') {
      const w = this.vehicleCfg?.weaponName;
      this.prompt = w ? `万向摇杆驾驶 · ${w} · 🚶下车` : '万向摇杆驾驶 · ▲前进 ▼倒车 ◀▶转向';
      this.canAct = true;
    } else if (best) {
      this.prompt = `${best.name} · 距离 ${Math.round(best.dist)}m`;
      this.canAct = true;
    } else {
      this.prompt = '走向黄色引导车、地服车辆或停放客机';
      this.canAct = false;
    }
  }

  action() {
    if (!this.active) return null;
    if (this.mode === 'vehicle') {
      this.exitVehicle();
      return '已下车，可以步行了';
    }
    const n = this.nearest;
    if (!n) return '再靠近一点';
    if (n.kind === 'own-plane') {
      this.onExit();
      return '回到驾驶舱';
    }
    if (n.kind === 'parked-plane') {
      this.onBoardPlane(n.obj);
      return `登上 ${n.name}`;
    }
    if (n.kind === 'vehicle') {
      this.enterVehicle(n.obj);
      return `开始驾驶 ${n.name}`;
    }
    return null;
  }

  /* ================= 人物战斗动作：跳跃 / 打击 / 开枪 / 燃烧瓶 / 手榴弹 ================= */

  getHudState() {
    return {
      hp: this.hp, maxHp: this.maxHp, airborne: this.airborne,
      boostTimer: this.boostTimer, boostCooldown: this.boostCooldown,
      cd: { ...this.cd }
    };
  }

  /** 车辆超级加速：仅驾驶中可用，持续 3.2 秒，冷却 11 秒 */
  activateBoost() {
    if (!this.active || this.mode !== 'vehicle' || !this.driven) return { ok: false, reason: 'not-vehicle' };
    if (this.boostTimer > 0) return { ok: false, reason: 'active' };
    if (this.boostCooldown > 0) return { ok: false, reason: 'cooldown' };
    this.boostTimer = this.boostDuration;
    this.boostCooldown = this.boostDuration + this.boostCooldownMax;
    this.onEvent?.('boost', { name: this.vehicleCfg?.name || '车辆' });
    return { ok: true };
  }

  /** 供 HUD / 调试 / 键盘调用的统一动作入口；返回 { kind, msg?, sfx?, sfx2? } */
  doAction(kind) {
    if (!this.active) return null;
    if (kind === 'vehicleWeapon') {
      if (this.mode !== 'vehicle' || !this.driven?.userData.vehicleConfig?.weapon) return null;
      if (this.cd.vehicleWeapon > 0) return null;
      return this._fireVehicleWeapon();
    }
    if (this.mode !== 'walk' || !(kind in this.cd)) return null;
    if (this.cd[kind] > 0) return null;
    const p = this.character.position;

    if (kind === 'jump') {
      if (this.airborne) return null;
      this.airborne = true;
      this.vy = 7.8;
      this.jumpY = 0.01;
      this.cd.jump = 0.35;
      return { kind, sfx: 'jump', msg: null };
    }

    if (kind === 'melee') {
      this.cd.melee = 0.5;
      this.armSwing = 0.32;
      this._faceNearest(5.4);
      const hit = this._meleeTargets(p, this.yaw, 4.0);
      if (!hit) return { kind, sfx: 'throw', msg: '挥拳！靠近目标再打' };
      const name = hit.target?.name || '目标';
      const msg = hit.res?.destroyed ? `👊 一拳击毁 ${name}！`
        : hit.res?.stage === 2 ? `👊 打中 ${name}，着火啦！` : `👊 打中 ${name}，冒烟了！`;
      return { kind, sfx: hit.res?.destroyed ? 'hit' : hit.res?.stage === 2 ? 'fire' : hit.res?.stage === 1 ? 'smoke' : 'impact', msg };
    }

    if (kind === 'shoot') {
      this.cd.shoot = 0.22;
      this.shootKick = 0.12;
      this._faceNearest(60);
      const m = this._muzzle();
      const shot = this._gunTargets(m, this.yaw, 62);
      const end = shot?.pos ? shot.pos.clone() : new THREE.Vector3(m.x - Math.sin(this.yaw) * 60, m.y - 0.4, m.z - Math.cos(this.yaw) * 60);
      this._spawnTracer(m, end);
      if (!shot?.target) return { kind, sfx: 'rifle', msg: '砰！' };
      const name = shot.target.name;
      const msg = shot.res?.destroyed ? `🔫 击毁 ${name}！`
        : shot.res?.stage === 2 ? `🔫 打中 ${name}，着火啦！` : `🔫 打中 ${name}，冒烟了！`;
      return {
        kind, sfx: 'rifle',
        sfx2: shot.res?.destroyed ? 'hit' : shot.res?.stage === 2 ? 'fire' : shot.res?.stage === 1 ? 'smoke' : 'impact',
        msg
      };
    }

    if (kind === 'molotov') {
      this.cd.molotov = 1.15;
      this.throwTimer = 0.34;
      this._throw('molotov');
      return { kind, sfx: 'throw', msg: '🔥 投出燃烧瓶！' };
    }

    if (kind === 'grenade') {
      this.cd.grenade = 1.55;
      this.throwTimer = 0.34;
      this._throw('grenade');
      return { kind, sfx: 'throw', msg: '💣 投出手榴弹！' };
    }
    return null;
  }

  /* ================= 车载武器：防空导弹车 / 双管机枪车 ================= */

  /** 当前驾驶的车辆在自由世界目标池里也有登记，必须排除，避免自锁/自伤 */
  _isSelfTarget(t) {
    return !!(this.driven && (t === this.driven || t === this.selfTarget));
  }

  /** 车载武器目标池：地面目标 + 空中敌机（防空车可打飞机），排除自身车辆 */
  _weaponTargetPool() {
    const out = [], seen = new Set();
    const add = (t) => {
      if (!t || t.alive === false || this._isSelfTarget(t) || seen.has(t.id)) return;
      seen.add(t.id);
      out.push(t);
    };
    for (const t of this._targetPool()) add(t);
    for (const t of this.world.enemy?.getTargets?.() || []) add(t);
    for (const p of this.world.traffic?.planes || []) add(p?.ref);
    return out;
  }

  /** 炮塔自动追踪最近/前方目标，返回瞄准信息与炮口世界坐标 */
  _aimVehicleTurret(maxRange = 600, snap = false) {
    const car = this.driven;
    const turret = car?.userData?.turret;
    if (!car || !turret) return null;
    const origin = new THREE.Vector3();
    car.updateWorldMatrix(true, true);
    turret.getWorldPosition(origin);
    const fx = -Math.sin(this.yaw), fz = -Math.cos(this.yaw);
    let best = null, bestScore = Infinity;
    for (const t of this._weaponTargetPool()) {
      const tp = t.position;
      if (!tp) continue;
      const dx = tp.x - origin.x, dz = tp.z - origin.z;
      const dh = Math.hypot(dx, dz);
      const dy = tp.y - origin.y;
      const d = Math.hypot(dh, dy);
      if (d > maxRange || dh < 1) continue;
      const dot = (dx * fx + dz * fz) / dh;
      // 防空车优先截击天空目标（敌军战机 / 客机），其次地面停放飞机，避免被脚边小车一直抢锁定
      const isAir = (t.faction === 'enemy' && t.kind === 'enemy-plane') || t.kind === 'traffic' || dy > 80;
      const missile = this.vehicleCfg?.weapon === 'missile';
      const priority = missile ? (isAir ? 1600 : t.kind === 'parked-plane' ? 400 : 0) : (isAir ? 480 : 0);
      const score = d * (1.45 - dot * 0.55) + Math.max(0, dy) * 0.15 - priority;
      if (score < bestScore) { bestScore = score; best = t; }
    }
    let worldYaw = this.yaw, pitch = 0.12;
    if (best) {
      const dx = best.position.x - origin.x, dz = best.position.z - origin.z;
      const dh = Math.hypot(dx, dz);
      worldYaw = Math.atan2(-dx, -dz);
      pitch = clamp(Math.atan2(best.position.y - origin.y, Math.max(1, dh)) + 0.04, 0.04, 0.78);
    }
    const wantYaw = clamp(wrapPi(worldYaw - this.yaw), -2.2, 2.2);
    const rate = snap ? 1 : 0.16;
    turret.rotation.y = wrapPi(turret.rotation.y + wrapPi(wantYaw - turret.rotation.y) * rate);
    const pivot = turret.userData.pitchPivot;
    if (pivot) pivot.rotation.x += (pitch - pivot.rotation.x) * rate;
    car.updateWorldMatrix(true, true);
    const mLocal = turret.userData.muzzleLocal || new THREE.Vector3(0, 1.2, -2.5);
    const muzzle = turret.localToWorld(mLocal.clone());
    return { target: best, worldYaw, pitch, muzzle, carPos: origin };
  }

  /** 车载武器开火：导弹发射制导弹 / 机枪双管曳光 */
  _fireVehicleWeapon() {
    const cfg = this.vehicleCfg || {};
    const kind = cfg.weapon;
    const range = cfg.range || (kind === 'missile' ? 1800 : 560);
    const aim = this._aimVehicleTurret(range, true);
    if (!aim) return null;
    this.lastAim = aim;
    this.cd.vehicleWeapon = cfg.weaponCd || (kind === 'missile' ? 1.15 : 0.18);
    const fx = -Math.sin(aim.worldYaw), fz = -Math.cos(aim.worldYaw);

    if (kind === 'missile') {
      const g = new THREE.Group();
      const body = new THREE.Mesh(this.fx.missileBodyGeo, this.fx.missileMat);
      body.rotation.x = Math.PI / 2; g.add(body);
      const tip = new THREE.Mesh(this.fx.missileTipGeo, this.fx.missileTipMat);
      tip.rotation.x = -Math.PI / 2; tip.position.z = -2.8; g.add(tip);
      const flame = new THREE.Mesh(this.fx.missileFlameGeo, this.fx.missileFlameMat);
      flame.position.z = 3.9; g.add(flame);
      const spr = new THREE.Sprite(new THREE.SpriteMaterial({
        map: this.fx.glowTex, color: '#ff9e3c', transparent: true, opacity: 0.6,
        blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
      }));
      spr.scale.setScalar(5.0); spr.position.z = 3.2; g.add(spr);
      g.position.copy(aim.muzzle);
      const dir = new THREE.Vector3(fx * Math.cos(aim.pitch), Math.sin(aim.pitch), fz * Math.cos(aim.pitch)).normalize();
      // 导弹模型机头朝 -Z，lookAt 让 +Z 指向速度反方向，机头才朝飞行方向
      g.lookAt(aim.muzzle.clone().sub(dir));
      this.scene.add(g);
      this._spawnMuzzleFlash(aim.muzzle, 4.5, 0.3, '#ff9e3c');
      this.vehicleMissiles.push({
        mesh: g, sprite: spr, pos: aim.muzzle.clone(), vel: dir.multiplyScalar(115),
        target: aim.target, age: 0, life: 16, trail: 0
      });
      return { kind: 'vehicleWeapon', sfx: 'missile', msg: aim.target ? `🚀 导弹锁定 ${aim.target.name}！` : '🚀 导弹发射！' };
    }

    const end = aim.target ? aim.target.position.clone()
      : aim.muzzle.clone().add(new THREE.Vector3(fx * 300, Math.sin(aim.pitch) * 300, fz * 300));
    const right = new THREE.Vector3(Math.cos(aim.worldYaw), 0, -Math.sin(aim.worldYaw));
    // 双管三连发曳光：让车载机枪扫射在追尾视角有清晰的连射束感
    for (let burst = 0; burst < 3; burst++) {
      const spread = (burst - 1) * 0.9;
      for (const side of [-0.3, 0.3]) {
        const from = aim.muzzle.clone().addScaledVector(right, side);
        const to = end.clone().addScaledVector(right, spread * (end.distanceTo(from) / 300));
        this._spawnTracer(from, to, burst === 0);
      }
    }
    const hit = this._vehicleGunTargets(aim.muzzle, aim.worldYaw, range);
    if (!hit) return { kind: 'vehicleWeapon', sfx: 'rifle', msg: '🔫 机枪扫射！' };
    const name = hit.target.name;
    const msg = hit.res?.destroyed ? `🔫 击毁 ${name}！`
      : hit.res?.stage === 2 ? `🔫 打中 ${name}，着火啦！` : `🔫 打中 ${name}，冒烟了！`;
    this.onEvent?.(hit.res?.destroyed ? 'kill' : 'hit', { name, stage: hit.res?.stage, source: 'vehicle-gun' });
    return {
      kind: 'vehicleWeapon', sfx: 'rifle',
      sfx2: hit.res?.destroyed ? 'hit' : hit.res?.stage === 2 ? 'fire' : 'impact',
      msg
    };
  }

  /** 车载机枪命中锥（含空中目标，射程远于步枪） */
  _vehicleGunTargets(origin, yaw, range = 420, coneCos = 0.94) {
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
    let best = null, bestD = Infinity;
    for (const t of this._weaponTargetPool()) {
      const tp = t.position;
      if (!tp) continue;
      const dx = tp.x - origin.x, dz = tp.z - origin.z;
      const dh = Math.hypot(dx, dz);
      const d = Math.hypot(dx, (tp.y - origin.y) * 0.5, dz);
      if (d > range || dh < 1) continue;
      const cos = (dx * fx + dz * fz) / dh;
      if (cos < (d < 25 ? 0.72 : coneCos)) continue;
      if (d < bestD) { bestD = d; best = t; }
    }
    if (!best) return null;
    const res = applyTargetDamage(best, 1, best.position, 'vehicle-gun');
    return { target: best, res };
  }

  /** 车载制导导弹逐帧推进：追目标、尾烟、命中范围爆炸 */
  _updateVehicleMissiles(dt, gh) {
    for (let i = this.vehicleMissiles.length - 1; i >= 0; i--) {
      const m = this.vehicleMissiles[i];
      m.age += dt;
      m.trail += dt;
      if (m.target && m.target.alive !== false && m.target.position) {
        const want = m.target.position.clone().sub(m.pos).normalize().multiplyScalar(115);
        m.vel.lerp(want, Math.min(1, dt * 3.4));
        m.vel.setLength(115);
      }
      m.pos.addScaledVector(m.vel, dt);
      m.mesh.position.copy(m.pos);
      m.mesh.lookAt(m.pos.clone().sub(m.vel));
      if (m.trail > 0.045) {
        m.trail = 0;
        this._spawnPuff(m.pos, 2.4);
        this._spawnMuzzleFlash(m.pos, 4.0, 0.32, '#ff9e3c');
      }
      const ground = gh(m.pos.x, m.pos.z);
      let hitTarget = null;
      if (m.target && m.target.alive !== false && m.target.position) {
        if (m.pos.distanceTo(m.target.position) < (m.target.radius || 2) + 4.5) hitTarget = m.target;
      }
      if (hitTarget || m.pos.y <= ground + 0.5 || m.age >= m.life) {
        this._blast(hitTarget ? hitTarget.position.clone() : m.pos.clone(), ground, hitTarget, hitTarget ? 3 : 1, 'missile');
        this.scene.remove(m.mesh);
        m.sprite.material.dispose();
        this.vehicleMissiles.splice(i, 1);
      }
    }
  }

  /** 投掷辅助：优先锁定身前/近处目标（含大型停放飞机、车辆、NPC） */
  _throwAimTarget(maxDist = 52) {
    const p = this.character.position;
    const fx = -Math.sin(this.yaw), fz = -Math.cos(this.yaw);
    let best = null, bestScore = Infinity;
    for (const t of this._targetPool()) {
      const tp = t.position;
      if (!tp) continue;
      const dx = tp.x - p.x, dz = tp.z - p.z;
      const d = Math.hypot(dx, dz);
      const reach = maxDist + (t.radius || 1) * 0.5;
      if (d > reach || d < 0.8) continue;
      const dot = d > 0.001 ? (dx * fx + dz * fz) / d : 1;
      // 身前优先，正后方大幅降权，避免把背后目标当作瞄准点
      const score = d * (1.35 - dot);
      if (score < bestScore) { bestScore = score; best = t; }
    }
    if (best) {
      this.yaw = Math.atan2(-(best.position.x - p.x), -(best.position.z - p.z));
      this.character.rotation.y = this.yaw;
    }
    return best;
  }

  /** 受击：扣体力；归零则撤回飞机旁并恢复（孩子不会卡死） */
  takeHit(info = {}) {
    if (!this.active) return { hit: false, hp: this.hp, maxHp: this.maxHp };
    if (this.invuln > 0) return { hit: false, invuln: true, hp: this.hp, maxHp: this.maxHp };
    const dmg = Math.max(1, info.damage || 1);
    this.hp = Math.max(0, this.hp - dmg);
    this.invuln = 1.1;
    // 被击退一小步
    if (info.from && this.mode === 'walk') {
      const p = this.character.position;
      const dx = p.x - info.from.x, dz = p.z - info.from.z;
      const d = Math.hypot(dx, dz) || 1;
      p.x += dx / d * 0.6; p.z += dz / d * 0.6;
    }
    if (this.hp <= 0) {
      this._down();
      return { hit: true, down: true, hp: this.hp, maxHp: this.maxHp };
    }
    return { hit: true, down: false, hp: this.hp, maxHp: this.maxHp };
  }

  /** 体力归零：退出车辆（若有）、清空来袭曳光，回到飞机旁恢复满血 */
  _down() {
    if (this.driven) this.exitVehicle();
    const flight = this.getFlight();
    this.mode = 'walk';
    this.hp = this.maxHp;
    this.invuln = 2.4;
    this.airborne = false; this.vy = 0; this.jumpY = 0;
    for (const k of Object.keys(this.cd)) this.cd[k] = 0;
    if (flight) this._placeAtPlane(flight);
  }

  /** 地面可打击统一目标池：敌军士兵/油桶 + 自由世界车辆/行人/地标/停放飞机 */
  _targetPool() {
    const out = [], seen = new Set();
    const add = (t) => {
      if (!t || t.alive === false || this._isSelfTarget(t) || seen.has(t.id)) return;
      seen.add(t.id);
      out.push(t);
    };
    for (const t of this.world.life?.getTargets?.() || []) add(t);
    for (const t of this.world.enemy?.getGroundTargets?.() || []) add(t);
    return out;
  }

  /** 是否大型飞行器（手榴弹/燃烧瓶直接命中可一次性引爆，孩子玩起来更痛快） */
  _isAircraftTarget(t) {
    return t?.kind === 'parked-plane' || t?.kind === 'plane' || t?.kind === 'enemy-plane' || t?.kind === 'traffic';
  }

  /** 范围伤害：所有地面目标统一走三阶段（每次 1 点，第 3 次爆炸） */
  _aoeTargets(pos, radius, damage, source, damageFor = null) {
    const hits = [];
    for (const t of this._targetPool()) {
      const tp = t.position;
      if (!tp) continue;
      const r = t.radius || 1;
      if (this._isSelfTarget(t)) continue;
      // 大型飞机/地标按机身尺度放宽范围，避免站在机翼外投掷「打空」
      const reach = radius + (this._isAircraftTarget(t) || t.kind === 'landmark' ? r * 0.85 : r * 0.55);
      const dh = Math.hypot(tp.x - pos.x, tp.z - pos.z);
      if (dh > reach) continue;
      if (Math.abs(tp.y - pos.y) > 18) continue;
      const dmg = damageFor ? damageFor(t, dh) : damage;
      const res = applyTargetDamage(t, dmg, pos, source);
      if (!res || res.skipped) continue;
      hits.push({ name: t.name, target: t, destroyed: res.destroyed, stage: res.stage, hp: res.hp });
    }
    return hits;
  }

  /** 近战扇形：面朝方向内最近目标，扣 1 点 */
  _meleeTargets(origin, yaw, range = 3.8) {
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
    let best = null, bestD = Infinity;
    for (const t of this._targetPool()) {
      const tp = t.position;
      if (!tp) continue;
      const dx = tp.x - origin.x, dz = tp.z - origin.z;
      const d = Math.hypot(dx, dz);
      if (d > range + (t.radius || 1) * 0.6 || d < 0.001) continue;
      if ((dx * fx + dz * fz) / d < 0.25) continue;
      if (d < bestD) { bestD = d; best = t; }
    }
    if (!best) return null;
    // 拳头破坏力弱：需多次命中才冒烟、着火、击毁（手榴弹仍保持高爆）
    const res = applyTargetDamage(best, 0.5, best.position, 'melee');
    return { target: best, res, pos: best.position.clone() };
  }

  /** 开枪辅助瞄准锥：最近目标扣 1 点，近距放宽锥角 */
  _gunTargets(origin, yaw, range = 62, coneCos = 0.976) {
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
    let best = null, bestD = Infinity;
    for (const t of this._targetPool()) {
      const tp = t.position;
      if (!tp) continue;
      const dx = tp.x - origin.x, dz = tp.z - origin.z;
      const dh = Math.hypot(dx, dz);
      const d = Math.hypot(dx, (tp.y - origin.y) * 0.4, dz);
      if (d > range || d < 0.4) continue;
      const cos = (dx * fx + dz * fz) / Math.max(dh, 1e-4);
      if (cos < (d < 12 ? 0.72 : coneCos)) continue;
      if (d < bestD) { bestD = d; best = t; }
    }
    if (!best) return null;
    // 单发步枪威力有限，需要连续多次命中
    const res = applyTargetDamage(best, 0.5, best.position, 'gun');
    return { target: best, res, pos: best.position.clone() };
  }

  /** 辅助瞄准：把人物转向 maxDist 内最近的地面可打击目标 */
  _faceNearest(maxDist) {
    if (this.mode !== 'walk') return null;
    const p = this.character.position;
    let best = null, bestD = Infinity;
    for (const t of this._targetPool()) {
      const tp = t.position;
      if (!tp) continue;
      const d = Math.hypot(tp.x - p.x, tp.z - p.z);
      if (d < maxDist && d < bestD) { bestD = d; best = t; }
    }
    if (best) {
      this.yaw = Math.atan2(-(best.position.x - p.x), -(best.position.z - p.z));
      this.character.rotation.y = this.yaw;
    }
    return best;
  }

  _muzzle() {
    const p = this.character.position;
    return new THREE.Vector3(p.x - Math.sin(this.yaw) * 0.75, p.y + 1.32, p.z - Math.cos(this.yaw) * 0.75);
  }

  /** 枪口 / 炮口短促光点：克制亮度，让开火在追尾视角清晰可见而不闪白 */
  _spawnMuzzleFlash(pos, size = 2.0, life = 0.16, color = '#ffd27a') {
    const mat = new THREE.SpriteMaterial({
      map: this.fx.glowTex, color, transparent: true, opacity: 0.6,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    });
    const mesh = new THREE.Sprite(mat);
    mesh.position.copy(pos);
    mesh.scale.setScalar(size);
    this.scene.add(mesh);
    this.puffs.push({ mesh, age: 0, life, flash: true, ownMat: true, size });
  }

  _spawnTracer(from, to, flash = true) {
    const dir = to.clone().sub(from);
    const len = dir.length();
    if (len < 0.4) return;
    const mesh = new THREE.Mesh(this.fx.tracerGeo, this.fx.tracerMat);
    mesh.position.copy(from).addScaledVector(dir, 0.5);
    mesh.lookAt(to);
    mesh.scale.z = len;
    this.scene.add(mesh);
    this.tracers.push({ mesh, age: 0, life: 0.22 });
    if (flash) this._spawnMuzzleFlash(from, 1.8, 0.14);
  }

  /** 投出抛物线道具（燃烧瓶 / 手榴弹）：自动瞄准最近目标并计算落点 */
  _throw(kind) {
    const aim = this._throwAimTarget(kind === 'molotov' ? 48 : 52);
    const p = this.character.position;
    const fx = -Math.sin(this.yaw), fz = -Math.cos(this.yaw);
    const mesh = new THREE.Mesh(this.fx.projGeo, kind === 'molotov' ? this.fx.molotovMat : this.fx.grenadeMat);
    if (kind === 'grenade') mesh.scale.set(1.5, 1.8, 1.5);
    const pos = new THREE.Vector3(p.x + fx * 0.7, p.y + 1.55, p.z + fz * 0.7);
    mesh.position.copy(pos);
    this.scene.add(mesh);
    // 目标距离决定飞行时间，保证能越过 21m 的机坪安全距离落在飞机机身附近
    let dist = kind === 'molotov' ? 12 : 15;
    let targetY = p.y;
    if (aim?.position) {
      dist = clamp(Math.hypot(aim.position.x - p.x, aim.position.z - p.z), 5, 48);
      targetY = aim.position.y + (this._isAircraftTarget(aim) ? 3.2 : 1.2);
    }
    const flightT = clamp(0.42 + dist / 34, 0.45, 1.32);
    const speed = clamp(dist / flightT, 10, 34);
    const lift = clamp(0.5 * 18 * flightT - (targetY - pos.y) / flightT, 4.2, 12);
    this.projectiles.push({
      kind, mesh, pos, age: 0, trail: 0, aim: aim || null,
      vel: new THREE.Vector3(fx * speed, lift, fz * speed)
    });
  }

  /** 燃烧瓶落地：焦痕 + 炭火余烬 + 多层渐变火舌 + 黑烟火星 + 持续灼烧（三阶段照常生效） */
  _ignite(pos, gy, directTarget = null) {
    const radius = 5.4;
    const group = new THREE.Group();
    // 地面焦痕与红热炭火
    const charMat = new THREE.MeshBasicMaterial({ color: '#1b1410', transparent: true, opacity: 0.55, depthWrite: false });
    const char = new THREE.Mesh(this.fx.charGeo, charMat);
    char.position.set(pos.x, gy + 0.04, pos.z);
    char.scale.setScalar(radius * 1.05);
    group.add(char);
    const bedMat = new THREE.MeshBasicMaterial({
      map: this.fx.glowTex, color: '#ff6b1c', transparent: true, opacity: 0.85,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    });
    const bed = new THREE.Mesh(this.fx.glowGeo, bedMat);
    bed.position.set(pos.x, gy + 0.08, pos.z);
    bed.scale.setScalar(radius * 2.1);
    group.add(bed);

    const flames = [];
    for (let i = 0; i < 15; i++) {
      const a = i * 2.399 + Math.random() * 0.3;
      const r = i < 3 ? Math.random() * 0.6 : radius * (0.16 + Math.random() * 0.68);
      const mat = i < 4 ? this.fx.fireCoreMat : i < 10 ? this.fx.fireMidMat : this.fx.fireOuterMat;
      const fm = new THREE.Mesh(this.fx.flameGeo, mat);
      const base = (i < 4 ? 1.55 : 0.9) + Math.random() * 0.9;
      fm.position.set(pos.x + Math.cos(a) * r, gy + 0.06, pos.z + Math.sin(a) * r);
      const rad = (i < 4 ? 0.85 : 0.55) + Math.random() * 0.35;
      fm.scale.set(rad, base, rad);
      fm.rotation.y = Math.random() * Math.PI * 2;
      group.add(fm);
      flames.push({ mesh: fm, rad, base, phase: i * 1.37 + Math.random() * 2, lean: (Math.random() - 0.5) * 0.32 });
    }
    const smoke = [];
    const smokeMat = new THREE.MeshBasicMaterial({ color: '#3c3a38', transparent: true, opacity: 0.35, depthWrite: false });
    for (let i = 0; i < 8; i++) {
      const sm = new THREE.Mesh(this.fx.puffGeo, smokeMat.clone());
      group.add(sm);
      smoke.push({ mesh: sm, phase: i / 8, a: Math.random() * 6.28, r: Math.random() * radius * 0.5, rate: 0.26 + Math.random() * 0.14 });
    }
    const embers = [];
    const emberMat = new THREE.MeshBasicMaterial({ color: '#ffd05a', transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    for (let i = 0; i < 12; i++) {
      const em = new THREE.Mesh(this.fx.emberGeo, emberMat.clone());
      group.add(em);
      embers.push({ mesh: em, phase: Math.random(), rate: 0.45 + Math.random() * 0.5, a: Math.random() * 6.28, r: Math.random() * radius * 0.9, rise: 3 + Math.random() * 3.5 });
    }
    this.scene.add(group);
    // 燃烧瓶主要制造持续火场，单次伤害较弱，需要多次灼烧才能摧毁目标
    const hitAt = new Map();
    const hits = this._aoeTargets(new THREE.Vector3(pos.x, gy, pos.z), radius, 0.5, 'molotov', (t) =>
      (directTarget === t && this._isAircraftTarget(t)) ? 0.75 : 0.5);
    for (const h of hits) {
      hitAt.set(h.target.id, 0);
      this.onEvent?.(h.destroyed ? 'kill' : 'hit', { name: h.name, stage: h.stage, source: 'molotov' });
    }
    this.fires.push({
      group, x: pos.x, y: gy, z: pos.z, radius, age: 0, life: 6.5,
      charMat, bedMat, smokeMat, emberMat, flames, smoke, embers, tick: 0.05, hitAt
    });
    this.onEvent?.('ignite', { pos: pos.clone(), radius });
  }

  /** 手榴弹 / 车载导弹落地爆炸：范围伤害，油桶连锁引爆 */
  _blast(pos, gy, directTarget = null, directDamage = null, source = 'grenade') {
    const radius = source === 'missile' ? 14 : 9.5;
    const hits = this._aoeTargets(pos, radius, 1, source, (t) =>
      (directTarget === t) ? (directDamage ?? (this._isAircraftTarget(t) ? 3 : 1)) : 1);
    const hitIds = new Set(hits.map(h => h.target.id));
    // 空中敌军与客机不在地面目标池内，车载导弹直击/近炸同样走统一三阶段扣血
    if (source === 'missile') {
      const airList = [
        ...(this.world.enemy?.getTargets?.() || []),
        ...(this.world.traffic?.planes || []).map(p => p?.ref)
      ];
      for (const t of airList) {
        if (!t?.position || hitIds.has(t.id)) continue;
        const d = new THREE.Vector3(t.position.x, t.position.y, t.position.z).distanceTo(pos);
        if (d > radius + (t.radius || 2) + 4) continue;
        const dmg = directTarget === t ? (directDamage ?? 3) : 1;
        const res = applyTargetDamage(t, dmg, pos, source);
        if (!res || res.skipped) continue;
        hits.push({ name: t.name, target: t, destroyed: res.destroyed, stage: res.stage, hp: res.hp });
        hitIds.add(t.id);
      }
    }
    for (const h of hits) this.onEvent?.(h.destroyed ? 'kill' : 'hit', { name: h.name, stage: h.stage, source });
    // 爆炸闪光 + 冲击环
    const group = new THREE.Group();
    const bm = this.fx.blastMat.clone(); bm.opacity = 0.72;
    const rm = this.fx.ringMat.clone(); rm.opacity = 0.75;
    const ball = new THREE.Mesh(this.fx.blastGeo, bm);
    ball.position.set(pos.x, pos.y + 0.6, pos.z);
    ball.scale.setScalar(source === 'missile' ? 2.8 : 2.0);
    const ring = new THREE.Mesh(this.fx.ringGeo, rm);
    ring.position.set(pos.x, gy + 0.12, pos.z);
    ring.scale.setScalar(source === 'missile' ? 3.4 : 2.6);
    group.add(ball, ring);
    this.scene.add(group);
    this.blasts.push({
      group, mats: [bm, rm], age: 0, life: 0.55, radius,
      baseBall: source === 'missile' ? 2.8 : 2.0,
      baseRing: source === 'missile' ? 3.4 : 2.6
    });
    this.onEvent?.('explode', { pos: new THREE.Vector3(pos.x, Math.max(pos.y, gy + 0.5), pos.z), scale: 0.5 });
  }

  _spawnPuff(pos, scale = 1) {
    const mesh = new THREE.Mesh(this.fx.puffGeo, this.fx.smokeMat);
    mesh.position.copy(pos);
    const s = (0.35 + Math.random() * 0.25) * scale;
    mesh.scale.setScalar(s);
    this.scene.add(mesh);
    this.puffs.push({ mesh, age: 0, life: 0.55 * Math.max(1, scale * 0.8), baseScale: s });
  }

  _spawnBoostFlame(pos) {
    const mesh = new THREE.Mesh(this.fx.puffGeo, this.fx.boostMat);
    mesh.position.copy(pos);
    mesh.scale.setScalar(0.7 + Math.random() * 0.45);
    this.scene.add(mesh);
    this.puffs.push({ mesh, age: 0, life: 0.22, boost: true });
  }

  /** 冷却、无敌时间、投掷物 / 火焰 / 爆炸 / 曳光的逐帧推进 */
  _updateCombat(dt, gh) {
    for (const k of Object.keys(this.cd)) if (this.cd[k] > 0) this.cd[k] = Math.max(0, this.cd[k] - dt);
    this._updateVehicleMissiles(dt, gh);
    if (this.invuln > 0) this.invuln = Math.max(0, this.invuln - dt);
    if (this.armSwing > 0) this.armSwing = Math.max(0, this.armSwing - dt);
    if (this.throwTimer > 0) this.throwTimer = Math.max(0, this.throwTimer - dt);
    if (this.shootKick > 0) this.shootKick = Math.max(0, this.shootKick - dt);

    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const pr = this.projectiles[i];
      pr.age += dt;
      pr.vel.y -= 18 * dt;
      pr.pos.addScaledVector(pr.vel, dt);
      pr.mesh.position.copy(pr.pos);
      pr.mesh.rotation.x += dt * 8; pr.mesh.rotation.z += dt * 5;
      pr.trail += dt;
      if (pr.trail >= 0.055) { pr.trail = 0; this._spawnPuff(pr.pos); }
      const gy = gh(pr.pos.x, pr.pos.z);
      // 途中撞到机身/车辆/NPC 直接引爆，避免从机体内穿过才落地
      let direct = null;
      for (const t of this._targetPool()) {
        const tp = t.position;
        if (!tp || this._isSelfTarget(t)) continue;
        const r = t.radius || 1;
        const dh = Math.hypot(tp.x - pr.pos.x, tp.z - pr.pos.z);
        const top = this._isAircraftTarget(t) ? 11 : 2.6;
        if (dh <= r * 0.85 && pr.pos.y >= tp.y - 1 && pr.pos.y <= tp.y + top) {
          direct = t; break;
        }
      }
      const hitGround = pr.pos.y <= gy + 0.35;
      if (direct || hitGround || pr.age > 3.4) {
        const detY = direct ? Math.max(gy, Math.min(pr.pos.y, gy + 4.5)) : Math.max(pr.pos.y, gy + 0.25);
        const detPos = new THREE.Vector3(pr.pos.x, detY, pr.pos.z);
        if (pr.kind === 'molotov') this._ignite(detPos, gy, direct); else this._blast(detPos, gy, direct);
        this.scene.remove(pr.mesh);
        this.projectiles.splice(i, 1);
      }
    }

    for (let i = this.fires.length - 1; i >= 0; i--) {
      const f = this.fires[i];
      f.age += dt;
      const fade = clamp((f.life - f.age) / 1.4, 0, 1);
      const t = f.age;
      f.charMat.opacity = 0.55 * Math.min(1, t * 3) * fade;
      f.bedMat.opacity = (0.68 + 0.2 * Math.sin(t * 11)) * fade;
      f.bedMat.color.set(t % 0.5 < 0.25 ? '#ff7a22' : '#ff9d34');
      // 火舌着色器的湍流时间统一推进（共享材质，只设一次）
      this.fx.fireCoreMat.uniforms.uTime.value = t;
      this.fx.fireMidMat.uniforms.uTime.value = t + 1.7;
      this.fx.fireOuterMat.uniforms.uTime.value = t + 3.4;
      for (const fl of f.flames) {
        const flick = 0.78 + 0.22 * Math.sin(t * 14 + fl.phase) + 0.12 * Math.sin(t * 29 + fl.phase * 2.1);
        const w = fl.rad * (0.86 + 0.16 * Math.sin(t * 10 + fl.phase));
        fl.mesh.scale.set(w, fl.base * (0.75 + 0.3 * fade) * flick, w);
        fl.mesh.rotation.y += dt * 2.6;
        fl.mesh.rotation.z = fl.lean + Math.sin(t * 6.5 + fl.phase) * 0.16;
      }
      for (const s of f.smoke) {
        const a = (t * s.rate + s.phase) % 1;
        s.mesh.position.set(
          f.x + Math.cos(s.a) * s.r * (0.6 + a * 1.4) + Math.sin(t * 2 + s.a) * 0.35 * a,
          f.y + 1.4 + a * 6.2,
          f.z + Math.sin(s.a) * s.r * (0.6 + a * 1.4)
        );
        s.mesh.scale.setScalar(0.35 + a * 1.45);
        s.mesh.material.opacity = 0.32 * Math.sin(Math.PI * a) * fade;
      }
      for (const em of f.embers) {
        const a = (t * em.rate + em.phase) % 1;
        const ang = em.a + a * 2.4;
        em.mesh.position.set(
          f.x + Math.cos(ang) * em.r * (0.4 + a * 0.9),
          f.y + 0.5 + em.rise * a,
          f.z + Math.sin(ang) * em.r * (0.4 + a * 0.9)
        );
        em.mesh.scale.setScalar(Math.max(0.01, (1 - a) * 1.25));
        em.mesh.material.opacity = (1 - a) * fade;
      }
      f.tick -= dt;
      if (f.tick <= 0) {
        f.tick = 0.36;
        // 先按目标节流再扣血，避免火场每 0.36s 叠加伤害导致一瓶秒杀
        const fp = new THREE.Vector3(f.x, f.y, f.z);
        for (const t of this._targetPool()) {
          const tp = t.position;
          if (!tp) continue;
          const last = f.hitAt.get(t.id) ?? -99;
          if (f.age - last < 2.8) continue;
          const r = t.radius || 1;
          const reach = f.radius + (this._isAircraftTarget(t) || t.kind === 'landmark' ? r * 0.85 : r * 0.55);
          if (Math.hypot(tp.x - fp.x, tp.z - fp.z) > reach || Math.abs(tp.y - fp.y) > 18) continue;
          const res = applyTargetDamage(t, 0.5, fp, 'molotov');
          if (!res || res.skipped) continue;
          f.hitAt.set(t.id, f.age);
          this.onEvent?.(res.destroyed ? 'kill' : 'hit', { name: t.name, stage: res.stage, source: 'molotov' });
        }
      }
      if (f.age >= f.life) {
        this.scene.remove(f.group);
        f.charMat.dispose();
        f.bedMat.dispose();
        f.smokeMat.dispose();
        f.emberMat.dispose();
        for (const s of f.smoke) s.mesh.material.dispose();
        for (const em of f.embers) em.mesh.material.dispose();
        this.fires.splice(i, 1);
      }
    }

    for (let i = this.blasts.length - 1; i >= 0; i--) {
      const b = this.blasts[i];
      b.age += dt;
      const k = clamp(b.age / b.life, 0, 1);
      b.group.children[0].scale.setScalar((b.baseBall || 1.4) + k * b.radius * 0.55);
      b.group.children[1].scale.setScalar((b.baseRing || 2) + k * b.radius);
      b.mats[0].opacity = 0.72 * (1 - k);
      b.mats[1].opacity = 0.75 * (1 - k);
      if (b.age >= b.life) {
        this.scene.remove(b.group);
        b.mats.forEach(m => m.dispose());
        this.blasts.splice(i, 1);
      }
    }

    for (let i = this.puffs.length - 1; i >= 0; i--) {
      const p = this.puffs[i];
      p.age += dt;
      if (p.flash) {
        p.mesh.scale.setScalar(p.size * (1 + p.age * 1.2));
        p.mesh.material.opacity = Math.max(0, 0.6 * (1 - p.age / p.life));
      } else if (p.boost) {
        p.mesh.scale.setScalar(Math.max(0.05, 0.95 - p.age * 3.2));
        p.mesh.position.y += dt * 0.25;
      } else {
        p.mesh.scale.setScalar((p.baseScale || 0.35) + p.age * 1.6);
        p.mesh.position.y += dt * 0.5;
      }
      if (p.age >= p.life) { this.scene.remove(p.mesh); if (p.ownMat) p.mesh.material.dispose(); this.puffs.splice(i, 1); }
    }

    for (let i = this.tracers.length - 1; i >= 0; i--) {
      const t = this.tracers[i];
      t.age += dt;
      if (t.age >= t.life) { this.scene.remove(t.mesh); this.tracers.splice(i, 1); }
      else t.mesh.scale.x = t.mesh.scale.y = 1 - t.age / t.life * 0.7;
    }
  }

  enterVehicle(obj) {
    this.driven = obj;
    this.vehicleCfg = obj.userData.vehicleConfig || null;
    // 机坪车辆在自由世界目标池里也登记了静态目标，记录自身引用以便攻击时排除
    this.selfTarget = this.world.life?.entities?.find(e => e.holder === obj)?.ref || null;
    this.mode = 'vehicle';
    this.speed = 0;
    this.driveOrig = {
      parent: obj.parent,
      pos: obj.position.clone(),
      rot: obj.rotation.clone(),
      driven: !!obj.userData.groundDriven
    };
    obj.userData.groundDriven = true;
    this.scene.attach(obj);
    this.character.visible = false;
    const wp = new THREE.Vector3();
    obj.getWorldPosition(wp);
    const e = new THREE.Euler().setFromQuaternion(obj.getWorldQuaternion(new THREE.Quaternion()), 'YXZ');
    this.yaw = this.camYaw = e.y;
    this.camPos.set(wp.x + Math.sin(this.yaw) * 23, wp.y + 9.0, wp.z + Math.cos(this.yaw) * 23);
    this.snapCamera();
    this.updatePrompt();
    this.onEvent?.('board', { mode: 'vehicle' });
  }

  exitVehicle() {
    const obj = this.driven;
    if (!obj || !this.driveOrig) return;
    const o = this.driveOrig;
    o.parent.attach(obj);
    obj.position.copy(o.pos);
    obj.rotation.copy(o.rot);
    obj.userData.groundDriven = o.driven;
    // 人物站到车左侧
    const wp = new THREE.Vector3();
    obj.getWorldPosition(wp);
    const sx = wp.x + Math.cos(this.yaw) * 4;
    const sz = wp.z - Math.sin(this.yaw) * 4;
    this.character.position.set(sx, this.world.groundHeight(sx, sz), sz);
    this.yaw = this.camYaw;
    this.character.rotation.y = this.yaw;
    this.character.visible = true;
    this.driven = null;
    this.driveOrig = null;
    this.vehicleCfg = null;
    this.boostTimer = 0;
    this.selfTarget = null;
    this.lastAim = null;
    this.mode = 'walk';
    this.speed = 0;
    this.updatePrompt();
    this.onEvent?.('board', { mode: 'walk' });
  }

  snapCamera() {
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
  }

  /** 推出飞机/车辆碰撞圆，避免人物行走或车辆行驶穿模 */
  _avoidObstacles(pos, radius = 0.9) {
    const list = this.world.groundInteractables || [];
    for (let pass = 0; pass < 2; pass++) {
      for (const obj of list) {
        if (obj === this.driven) continue;
        const d = obj.userData.groundInteractable || {};
        const r = (d.kind === 'parked-plane' ? 21 : d.kind === 'vehicle' ? 4.6 : 0) + radius;
        if (!r) continue;
        const wp = new THREE.Vector3();
        obj.getWorldPosition(wp);
        const dx = pos.x - wp.x, dz = pos.z - wp.z;
        const dist = Math.hypot(dx, dz);
        if (dist < r) {
          const nx = dist > 0.001 ? dx / dist : 1, nz = dist > 0.001 ? dz / dist : 0;
          pos.x = wp.x + nx * r;
          pos.z = wp.z + nz * r;
        }
      }
      // 自己飞机的机身（刚下机时离舱门很近，只挡机身核心）
      const own = this.getFlight?.()?.groundRef;
      if (own && own !== this.driven) {
        const wp = new THREE.Vector3();
        own.getWorldPosition(wp);
        const dx = pos.x - wp.x, dz = pos.z - wp.z;
        const dist = Math.hypot(dx, dz);
        const r = 4.2 + radius;
        if (dist < r) {
          const nx = dist > 0.001 ? dx / dist : 1, nz = dist > 0.001 ? dz / dist : 0;
          pos.x = wp.x + nx * r;
          pos.z = wp.z + nz * r;
        }
      }
    }
  }

  update(dt, time) {
    if (!this.active) return;
    const gh = (x, z) => this.world.groundHeight(x, z);
    this._updateCombat(dt, gh);

    if (this.mode === 'vehicle' && this.driven) {
      this.boostTimer = Math.max(0, this.boostTimer - dt);
      this.boostCooldown = Math.max(0, this.boostCooldown - dt);
      const boosting = this.boostTimer > 0;
      const cfg = this.vehicleCfg || {};
      const maxSpeed = (cfg.maxSpeed || 18) * (boosting ? 2.1 : 1);
      const accel = (cfg.accel || 11) * (boosting ? 2.6 : 1);
      const turnRate = cfg.turnRate || 1.35;
      const throttle = boosting ? Math.max(this.move.dy, 0.85) : this.move.dy; // 加速期间自动推进
      const steer = this.move.dx;      // +1 右转，-1 左转
      this.speed = clamp(
        this.speed + throttle * accel * dt - Math.sign(this.speed) * 1.8 * dt,
        -maxSpeed * 0.3, maxSpeed
      );
      if (Math.abs(throttle) < 0.01) this.speed *= Math.max(0, 1 - 3.4 * dt);
      if (Math.abs(steer) > 0.02) {
        this.yaw = wrapPi(this.yaw - steer * turnRate * dt * clamp(Math.abs(this.speed) / 3 + 0.18, 0, 1));
      }
      const p = this.driven.position;
      p.x += -Math.sin(this.yaw) * this.speed * dt;
      p.z += -Math.cos(this.yaw) * this.speed * dt;
      this._avoidObstacles(p, 2.6);
      p.y = gh(p.x, p.z) + 0.05;
      this.driven.rotation.y = this.yaw;
      if (boosting && Math.random() < dt * 34) {
        const bx = p.x + Math.sin(this.yaw) * 3.4 + (Math.random() - 0.5) * 1.2;
        const bz = p.z + Math.cos(this.yaw) * 3.4 + (Math.random() - 0.5) * 1.2;
        this._spawnBoostFlame(new THREE.Vector3(bx, p.y + 1.0, bz));
      }
      // 防空车炮塔持续追踪射程内目标，开火前已对准方向
      this.lastAim = cfg.weapon ? this._aimVehicleTurret(cfg.range || 600) : null;
      // 相机缓慢跟到车身后方，转弯时不会把车甩出画面
      this.camYaw = wrapPi(this.camYaw + wrapPi(this.yaw - this.camYaw) * Math.min(1, dt * 2.4));
      // 跟拍距离随车速略微拉开，留出足够视野看炮塔发射、导弹尾迹与前方目标
      const dist = 21 + Math.abs(this.speed) * 0.28;
      const wantPos = new THREE.Vector3(
        p.x + Math.sin(this.camYaw) * dist,
        p.y + 8.8,
        p.z + Math.cos(this.camYaw) * dist
      );
      wantPos.y = Math.max(wantPos.y, gh(wantPos.x, wantPos.z) + 2.2);
      this.camPos.lerp(wantPos, Math.min(1, dt * 4.8));
      this.camLook.lerp(new THREE.Vector3(
        p.x - Math.sin(this.yaw) * 3, p.y + 2.8, p.z - Math.cos(this.yaw) * 3
      ), Math.min(1, dt * 7));
    } else {
      // 相机相对万向移动：F = 相机前方，R = 相机右方
      const { dx, dy } = this.move;
      const mag = Math.min(1, Math.hypot(dx, dy));
      const moving = mag > 0.04;
      if (moving) {
        const fx = -Math.sin(this.camYaw), fz = -Math.cos(this.camYaw);
        const rx = Math.cos(this.camYaw), rz = -Math.sin(this.camYaw);
        const mx = (fx * dy + rx * dx) / Math.max(mag, 1e-4);
        const mz = (fz * dy + rz * dx) / Math.max(mag, 1e-4);
        const spd = (this.airborne ? 8.2 : 9.2) * mag;
        const p = this.character.position;
        p.x += mx * spd * dt;
        p.z += mz * spd * dt;
        this._avoidObstacles(p, 0.8);
        // 人物朝移动方向转身，相机只在「向前推」时缓慢跟到背后，避免转向打转
        const targetYaw = Math.atan2(-mx, -mz);
        this.yaw = wrapPi(this.yaw + clamp(wrapPi(targetYaw - this.yaw), -7 * dt, 7 * dt));
        if (dy > 0.25) {
          this.camYaw = wrapPi(this.camYaw + wrapPi(this.yaw - this.camYaw) * Math.min(1, dt * 0.85));
        }
        const prevPhase = this.walkPhase;
        this.walkPhase += dt * (7 + 6 * mag);
        if (!this.airborne && Math.floor(this.walkPhase / Math.PI) !== Math.floor(prevPhase / Math.PI)) {
          this.onEvent?.('step', { moving: true });
        }
      } else {
        this.walkPhase *= Math.max(0, 1 - 8 * dt);
      }
      // 跳跃：重力抛物线（落地后恢复贴地）
      if (this.airborne) {
        this.vy -= 24 * dt;
        this.jumpY += this.vy * dt;
        if (this.jumpY <= 0) {
          this.jumpY = 0; this.airborne = false; this.vy = 0;
          this.onEvent?.('land', {});
        }
      }
      this.character.rotation.y = this.yaw;
      const p = this.character.position;
      p.y = gh(p.x, p.z) + (this.airborne ? this.jumpY : 0);
      const swing = Math.sin(this.walkPhase) * 0.55 * (moving ? 1 : 0);
      if (this.airborne) {
        // 腾空姿态：屈膝收腿、双臂张开
        this.legL.rotation.x += (-0.65 - this.legL.rotation.x) * Math.min(1, dt * 12);
        this.legR.rotation.x += (0.38 - this.legR.rotation.x) * Math.min(1, dt * 12);
        this.armL.rotation.x += (-0.5 - this.armL.rotation.x) * Math.min(1, dt * 10);
      } else {
        this.legL.rotation.x = swing;
        this.legR.rotation.x = -swing;
        this.armL.rotation.x = -swing * 0.7;
      }
      // 右臂：+rotation.x 为朝身前(-Z)挥出，-rotation.x 才是向后蓄力
      let armTarget = swing * 0.7;
      if (this.throwTimer > 0) {
        const k = 1 - this.throwTimer / 0.34;
        armTarget = k < 0.32 ? -0.95 * (k / 0.32) : -0.95 + 2.65 * ((k - 0.32) / 0.68);
      } else if (this.armSwing > 0) {
        const k = 1 - this.armSwing / 0.32;
        // 打击：先小幅收拳蓄力，随即正直向前出拳
        armTarget = k < 0.18 ? -0.35 * (k / 0.18) : -0.35 + 2.15 * ((k - 0.18) / 0.82);
      } else if (this.shootKick > 0) {
        armTarget = 0.55 + this.shootKick * 1.6;
      }
      this.armR.rotation.x += (armTarget - this.armR.rotation.x) * Math.min(1, dt * (this.throwTimer > 0 || this.armSwing > 0 || this.shootKick > 0 ? 34 : 9));
      // 枪座反向补偿，抬臂开枪时枪口仍指向前方
      if (this.gunPivot) this.gunPivot.rotation.x = -this.armR.rotation.x * 0.92;
      const cd = this.camDist || 15;
      const wantPos = new THREE.Vector3(
        p.x + Math.sin(this.camYaw) * cd,
        p.y + 6.4,
        p.z + Math.cos(this.camYaw) * cd
      );
      wantPos.y = Math.max(wantPos.y, gh(wantPos.x, wantPos.z) + 1.6);
      this.camPos.lerp(wantPos, Math.min(1, dt * 5));
      this.camLook.lerp(new THREE.Vector3(p.x, p.y + 1.8, p.z), Math.min(1, dt * 7));
    }
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
    this.camera.fov = 62;
    this.camera.updateProjectionMatrix();
    if (Math.floor(time * 4) !== Math.floor((time - dt) * 4)) this.updatePrompt();
  }
}
