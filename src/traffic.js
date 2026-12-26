import * as THREE from 'three';
import { createAircraft } from './aircraft.js';
import { PLANES } from './config.js';
import { stageFromHp } from './damage.js';
import { QUALITY_PRESET } from './device.js';

/**
 * AI 空中交通：复用已有机型 GLB，在机场周边生成等待航线、城际巡航与低空过场航班。
 * 支持与玩家碰撞，以及被战斗机导弹/机炮三阶段击毁（冒烟→着火→爆炸）；被击毁后数秒自动补班。
 */
export class TrafficSystem {
  constructor(scene, map, getHeight, fx = null) {
    this.scene = scene;
    this.map = map;
    this.getHeight = getHeight;
    this.fx = fx;
    this.root = new THREE.Group();
    this.root.name = 'ai-traffic';
    scene.add(this.root);
    this.clock = 0;
    this.planes = [];
    this.onCrash = null; // 击落坠地回调：(pos, ref) => 长余焰爆炸
    this._buildRoutes();
    this.ready = this._loadModels();
  }

  _buildRoutes() {
    const aps = this.map.airports;
    const ap0 = aps[0];
    const routes = [];
    // 关键：按「离主机场由近到远」排序后再按档位截断，
    // 保证低配档位也保留起飞后触手可及的近场航班，而不会全被远处等待航线吃掉配额。
    const shuttle = (a, dist, span, alt, speed, phase) => {
      const ca = Math.cos(a), sa = Math.sin(a);
      return {
        type: 'shuttle',
        from: { x: ap0.x + ca * dist - sa * span, z: ap0.z + sa * dist + ca * span },
        to: { x: ap0.x + ca * dist + sa * span, z: ap0.z + sa * dist - ca * span },
        alt, speed, phase
      };
    };
    // 0. 起降走廊低空迎面航班：沿起飞方向 1.8~7.6km 布置不同高度层，
    //    保证玩家离地爬升时前方始终有同高度、可直接锁定的客机（高度 ≥350m，不挡跑道）
    const corridor = [
      { x1: -2800, z1: -2800, x2: 2800, z2: -2300, alt: 360, speed: 0.062, phase: 0.3 },
      { x1: 2800, z1: -3600, x2: -2600, z2: -3100, alt: 460, speed: 0.056, phase: 2.1 },
      { x1: -3000, z1: -4600, x2: 3000, z2: -4000, alt: 540, speed: 0.050, phase: 4.0 },
      { x1: 2400, z1: -5600, x2: -2800, z2: -5000, alt: 620, speed: 0.060, phase: 1.2 },
      { x1: -2600, z1: -1600, x2: 2600, z2: -2000, alt: 720, speed: 0.054, phase: 3.4 },
      { x1: 2800, z1: -6800, x2: -2800, z2: -6200, alt: 480, speed: 0.058, phase: 5.1 },
      { x1: 380, z1: -1800, x2: 380, z2: -7200, alt: 400, speed: 0.052, phase: 0.9 },
      { x1: -420, z1: -2200, x2: -420, z2: -7600, alt: 580, speed: 0.048, phase: 3.7 }
    ];
    for (const c of corridor) {
      routes.push({
        type: 'shuttle',
        from: { x: ap0.x + c.x1, z: ap0.z + c.z1 },
        to: { x: ap0.x + c.x2, z: ap0.z + c.z2 },
        alt: c.alt, speed: c.speed, phase: c.phase
      });
    }
    // 1. 起落走廊两侧贴场航班（距场 1.2~4.5km、高度 300~1350m：起飞爬升即可锁定）
    for (let k = 0; k < 18; k++) {
      const a = (k / 18) * Math.PI * 2 + 0.12;
      routes.push(shuttle(a, 1200 + (k % 5) * 680, 1300 + (k % 4) * 420,
        300 + k * 60, 0.044 + (k % 4) * 0.006, k * 0.59));
    }
    // 2. 机场近场盘旋靶机航线：半径小、高度分层，绕场飞行，抬头就能看到一串目标
    for (let k = 0; k < 12; k++) {
      const a = ap0.heading + 0.35 + k * 0.52;
      routes.push({
        type: 'ellipse',
        cx: ap0.x + Math.cos(a) * (1350 + (k % 4) * 520),
        cz: ap0.z + Math.sin(a) * (1350 + (k % 4) * 520),
        rx: 950 + (k % 4) * 280,
        rz: 780 + (k % 3) * 240,
        rot: a + 0.3,
        alt: 380 + k * 92,
        speed: 0.052 + (k % 4) * 0.008,
        phase: k * 1.47
      });
    }
    // 3. 中近场穿梭航线（覆盖不同方位与高度层）
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      routes.push(shuttle(a, 4200 + (k % 3) * 1400, 3000 + (k % 4) * 650,
        420 + k * 105, 0.048 + (k % 5) * 0.007, k * 0.83));
    }
    // 4. 进近/离场加密客机：尺寸醒目、速度适中，方便练习导弹与机炮
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2 + 0.17;
      routes.push(shuttle(a, 2600 + (k % 4) * 650, 2400 + (k % 3) * 700,
        480 + k * 130, 0.052 + (k % 4) * 0.006, k * 0.71));
    }
    // 5. 近场低空环线（机场小镇上方，低空扫射与狗斗都容易接敌）
    for (let k = 0; k < 8; k++) {
      const a = ap0.heading + 0.3 + k * 0.78;
      routes.push({
        type: 'ellipse',
        cx: ap0.x + Math.cos(a) * (1900 + (k % 3) * 520),
        cz: ap0.z + Math.sin(a) * (1900 + (k % 3) * 520),
        rx: 1450 + (k % 3) * 320,
        rz: 1150 + (k % 2) * 350,
        rot: a + 0.35,
        alt: 560 + k * 110,
        speed: 0.058 + (k % 3) * 0.007,
        phase: k * 1.37
      });
    }
    // 6. 主机场周边低空/中空过场航班
    const near = [
      { dx: -3600, dz: -4200, ex: 3600, ez: -2000, alt: 620, speed: 0.075, phase: 0.4 },
      { dx: 4200, dz: -3600, ex: -3800, ez: -2600, alt: 780, speed: 0.062, phase: 2.2 },
      { dx: -5200, dz: 2200, ex: 4800, ez: -1200, alt: 940, speed: 0.055, phase: 4.1 },
      { dx: -4400, dz: 4600, ex: 4400, ez: 2400, alt: 1100, speed: 0.068, phase: 1.1 },
      { dx: 5400, dz: 2800, ex: -4600, ez: 3800, alt: 1260, speed: 0.058, phase: 3.5 },
      { dx: -2600, dz: -5600, ex: 2800, ez: 5200, alt: 840, speed: 0.049, phase: 5.0 },
      { dx: 2600, dz: -5400, ex: -2800, ez: 5400, alt: 1020, speed: 0.052, phase: 0.8 },
      { dx: -6200, dz: -1200, ex: 6200, ez: 1600, alt: 1380, speed: 0.064, phase: 2.9 }
    ];
    for (const n of near) {
      routes.push({
        type: 'shuttle',
        from: { x: ap0.x + n.dx, z: ap0.z + n.dz },
        to: { x: ap0.x + n.ex, z: ap0.z + n.ez },
        alt: n.alt, speed: n.speed, phase: n.phase
      });
    }
    // 7. 高密度中空进离场走廊
    for (let k = 0; k < 4; k++) {
      const a = ap0.heading + 0.25 + k * 1.55;
      routes.push({
        type: 'ellipse',
        cx: ap0.x + Math.cos(a) * (7200 + k * 900),
        cz: ap0.z + Math.sin(a) * (7200 + k * 900),
        rx: 4600 + k * 400,
        rz: 3400 + k * 300,
        rot: a + 0.3,
        alt: 1450 + k * 260,
        speed: 0.042 + k * 0.005,
        phase: k * 2.1
      });
    }
    // 8. 高空航路层（1800~3400m）：爬升到巡航高度后仍有成群航班
    for (let k = 0; k < 14; k++) {
      const a = (k / 14) * Math.PI * 2 + 0.21;
      const dist = 2800 + (k % 5) * 1100;
      routes.push({
        type: 'ellipse',
        cx: ap0.x + Math.cos(a) * dist,
        cz: ap0.z + Math.sin(a) * dist,
        rx: 2200 + (k % 4) * 700,
        rz: 1800 + (k % 3) * 600,
        rot: a + 0.5,
        alt: 1800 + k * 115,
        speed: 0.045 + (k % 5) * 0.006,
        phase: k * 1.13
      });
    }
    // 9. 高空交叉航道
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2 + 0.4;
      routes.push(shuttle(a, 3600 + (k % 3) * 1500, 4200 + (k % 4) * 700,
        1950 + k * 165, 0.055 + (k % 4) * 0.008, k * 0.71));
    }
    // 10. 每个机场两条盘旋等待航线（不同高度层，远离跑道起降走廊）
    for (let i = 0; i < Math.min(aps.length, 4); i++) {
      const ap = aps[i];
      for (let k = 0; k < 2; k++) {
        const a = ap.heading + 0.6 + k * 1.1;
        routes.push({
          type: 'ellipse',
          cx: ap.x + Math.cos(a) * (5800 + k * 1800),
          cz: ap.z + Math.sin(a) * (5800 + k * 1800),
          rx: 3800 + (i % 2) * 1200 + k * 900,
          rz: 2800 + (i % 3) * 800 + k * 600,
          rot: ap.heading + k * 0.4,
          alt: 850 + i * 190 + k * 430,
          speed: 0.036 + (i % 3) * 0.006 + k * 0.009,
          phase: i * 1.65 + k * 2.4
        });
      }
    }
    // 11. 相邻机场之间的往返巡航航班
    for (let i = 0; i + 1 < Math.min(aps.length, 3); i++) {
      routes.push({
        type: 'shuttle',
        from: aps[i],
        to: aps[i + 1],
        alt: 1650 + i * 220,
        speed: 0.11 + i * 0.02,
        phase: i * 0.9
      });
    }
    // 按画质档位限制航班数；近场航线已排在最前，低配也能保证可打击密度
    const cap = QUALITY_PRESET.traffic || 40;
    this.routes = routes.slice(0, cap);
  }

  /** 把可击落航班染成醒目的高对比靶标色（同材质同色复用，避免上千份材质克隆） */
  _tintTarget(root, tint) {
    const cache = this._tintCache || (this._tintCache = new Map());
    const c = new THREE.Color(tint);
    root.traverse(o => {
      if (!o.isMesh || !o.material) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      const cloned = mats.map(m => {
        const key = `${m.uuid}|${tint}`;
        let n = cache.get(key);
        if (!n) {
          n = m.clone();
          if (n.color) n.color.copy(c);
          if (n.emissive) { n.emissive.copy(c).multiplyScalar(0.35); n.emissiveIntensity = 0.7; }
          cache.set(key, n);
        }
        return n;
      });
      o.material = Array.isArray(o.material) ? cloned : cloned[0];
    });
  }

  async _loadModels() {
    const kinds = [
      PLANES.find(p => p.id === 'grab3d-a320') || PLANES[0],
      PLANES.find(p => p.id === 'mint-commercial') || PLANES[0],
      PLANES.find(p => p.id === 'mint-private') || PLANES[0]
    ];
    const models = [];
    for (const cfg of kinds) {
      try { models.push((await createAircraft(cfg)).root); } catch (_) { /* 离线降级 */ }
    }
    if (!models.length) return;
    const names = [
      'XM102 空客 A320', 'XM218 波音 737', 'XM306 湾流公务机',
      'XM415 波音 747', 'XM520 空客 A380', 'XM618 货运航班',
      'XM704 训练靶机', 'XM809 巡航客机'
    ];
    const tints = ['#ff5a2b', '#ffd23f', '#ff3f7a'];
    for (let i = 0; i < this.routes.length; i++) {
      const holder = new THREE.Group();
      // 空中客机 / 科技靶机等比放大，远距离依然清晰可见、易于锁定
      holder.scale.setScalar(1.6);
      const model = models[i % models.length].clone(true);
      const tint = tints[i % tints.length];
      this._tintTarget(model, tint);
      holder.add(model);
      const box = new THREE.Box3().setFromObject(holder);
      const beacon = new THREE.Mesh(
        new THREE.SphereGeometry(5.0, 8, 6),
        new THREE.MeshBasicMaterial({ color: tint, toneMapped: false })
      );
      beacon.position.set(0, Math.max(20, box.max.y + 9), 0);
      holder.add(beacon);
      holder.visible = false;
      this.root.add(holder);
      const cfg = kinds[i % models.length];
      const p = {
        holder,
        route: this.routes[i],
        y: this.routes[i].alt,
        yaw: 0,
        initialized: false,
        alive: true,
        respawnAt: 0,
        radius: Math.max(24, (cfg.wingspan || 35) * 0.9),
        hp: 3,
        maxHp: 3,
        stage: 0,
        ref: null
      };
      p.ref = {
        id: `traffic-${i}`,
        name: names[i % names.length],
        kind: 'traffic',
        radius: p.radius,
        hitRadius: (p.radius || 24) * 1.6,
        position: holder.position,
        alive: true,
        faction: 'neutral',
        hp: p.hp,
        maxHp: p.maxHp,
        stage: 0,
        provider: this
      };
      this.planes.push(p);
    }
  }

  _sample(route, t) {
    if (route.type === 'ellipse') {
      const a = t * route.speed + route.phase;
      const ca = Math.cos(a), sa = Math.sin(a);
      const cr = Math.cos(route.rot), sr = Math.sin(route.rot);
      const lx = route.rx * ca, lz = route.rz * sa;
      const dxl = -route.rx * sa, dzl = route.rz * ca;
      return {
        x: route.cx + lx * cr - lz * sr,
        z: route.cz + lx * sr + lz * cr,
        vx: dxl * cr - dzl * sr,
        vz: dxl * sr + dzl * cr
      };
    }
    const a = t * route.speed + route.phase;
    const p = (Math.sin(a) + 1) * 0.5;
    const dx = route.to.x - route.from.x;
    const dz = route.to.z - route.from.z;
    return {
      x: route.from.x + dx * p,
      z: route.from.z + dz * p,
      vx: dx * Math.cos(a),
      vz: dz * Math.cos(a)
    };
  }

  /** 当前仍存活的航班目标（供导弹锁定与 HUD 显示） */
  getTargets() {
    return this.planes.filter(p => p.alive).map(p => p.ref);
  }

  /** 检测 worldPos 附近是否有可命中的航班，返回目标引用或 null */
  checkHit(worldPos, radius = 0) {
    for (const p of this.planes) {
      if (!p.alive) continue;
      const d = p.holder.position.distanceTo(worldPos);
      if (d < p.radius + radius) return p.ref;
    }
    return null;
  }

  /** 三阶段受击：冒烟 → 着火 → 爆炸击毁；返回 { destroyed, stage, hp, maxHp } */
  applyHit(target, damage = 1, pos = null, source = 'player') {
    const p = this.planes.find(x => x.ref === target || x === target);
    if (!p || !p.alive) return { destroyed: false, stage: 0, hp: 0, maxHp: 3, skipped: true };
    p.hp = Math.max(0, p.hp - Math.max(0.5, damage));
    if (p.hp <= 0) {
      this.destroy(target);
      return { destroyed: true, stage: 3, hp: 0, maxHp: p.maxHp };
    }
    p.stage = stageFromHp(p.hp, p.maxHp);
    p.ref.hp = p.hp;
    p.ref.stage = p.stage;
    this.fx?.setStage(p.ref, p.holder, p.stage, { y: 2.2, scale: 1.7 });
    return { destroyed: false, stage: p.stage, hp: p.hp, maxHp: p.maxHp };
  }

  /** 击落/撞毁一架 AI 航班：先明显失控下坠再爆炸，坠幕后 5 秒自动补班 */
  destroy(target) {
    const p = this.planes.find(x => x.ref === target || x === target);
    if (!p || !p.alive) return false;
    p.alive = false;
    p.ref.alive = false;
    p.hp = 0;
    p.ref.hp = 0;
    p.stage = 3;
    p.ref.stage = 3;
    // 客机被击落：保留机体与火焰，播放一段俯冲翻滚的下坠动画后再爆开
    p.falling = {
      t: 0,
      duration: 2.6,
      vy: -16,
      yaw: p.yaw,
      roll: p.roll || 0,
      spin: (Math.random() < 0.5 ? -1 : 1) * (0.55 + Math.random() * 0.35)
    };
    this.fx?.setStage(p.ref, p.holder, 2, { y: 2.2, scale: 2.1 });
    p.holder.visible = true;
    return true;
  }

  _updateFalling(p, dt, focus) {
    const f = p.falling;
    f.t += dt;
    const s = this._sample(p.route, this.clock);
    const ground = this.getHeight ? this.getHeight(s.x, s.z) : 0;
    f.vy -= 36 * dt;
    p.y += f.vy * dt;
    const dive = Math.min(1, f.t / 1.4);
    const pitch = -0.18 - dive * 0.92;
    const roll = f.roll + f.spin * f.t * (0.6 + dive * 0.8);
    const yaw = f.yaw + f.spin * f.t * 0.22;
    p.holder.position.set(s.x, p.y, s.z);
    p.holder.rotation.set(pitch, yaw, roll, 'YXZ');
    p.holder.visible = !focus || Math.hypot(s.x - focus.x, s.z - focus.z) < 24000;
    if (p.y <= ground + 8 || f.t >= f.duration) {
      const pos = p.holder.position.clone();
      this.fx?.remove(p.ref.id);
      p.holder.visible = false;
      p.falling = null;
      p.respawnAt = this.clock + 5;
      p.initialized = false;
      this.onCrash?.(pos, p.ref);
    }
  }

  update(dt, focus) {
    this.clock += dt;
    for (const p of this.planes) {
      if (p.falling) {
        this._updateFalling(p, dt, focus);
        continue;
      }
      if (!p.alive) {
        if (this.clock >= p.respawnAt) {
          p.alive = true;
          p.ref.alive = true;
          p.hp = p.maxHp;
          p.stage = 0;
          p.ref.hp = p.hp;
          p.ref.stage = 0;
          p.descentRate = 0;
          p.pitch = 0;
          p.roll = 0;
          p.initialized = false;
        } else continue;
      }
      const s = this._sample(p.route, this.clock);
      const ground = this.getHeight ? this.getHeight(s.x, s.z) : 0;
      const targetY = Math.max(p.route.alt, ground + 420);
      if (p.stage >= 2) {
        // 第二次命中（着火）：缓慢失控下降，机头微低、轻微摇摆，仍沿航线前进
        p.descentRate = Math.min(30, (p.descentRate || 0) + 7 * dt);
        p.y = p.initialized ? Math.max(ground + 20, p.y - p.descentRate * dt) : targetY;
        if (p.y <= ground + 20.5) p.descentRate = 0;
      } else {
        p.y = p.initialized ? p.y + (targetY - p.y) * Math.min(1, dt * 0.9) : targetY;
        p.descentRate = 0;
      }
      const yaw = Math.atan2(-s.vx, -s.vz);
      let dyaw = yaw - p.yaw;
      while (dyaw > Math.PI) dyaw -= Math.PI * 2;
      while (dyaw < -Math.PI) dyaw += Math.PI * 2;
      const bank = THREE.MathUtils.clamp(-dyaw / Math.max(dt, 0.016) * 0.35, -0.30, 0.30);
      p.yaw = p.initialized ? p.yaw + dyaw * Math.min(1, dt * 6) : yaw;
      const pitch = p.stage >= 2 ? -0.13 - Math.min(0.12, (p.descentRate || 0) * 0.004) : 0;
      const roll = p.stage >= 2 ? Math.sin(this.clock * 1.4 + p.route.phase) * 0.10 : bank;
      p.pitch = pitch;
      p.roll = roll;
      p.holder.position.set(s.x, p.y, s.z);
      p.holder.rotation.set(pitch, p.yaw, roll, 'YXZ');
      p.initialized = true;
      // 远处不渲染，省 drawCalls；航线逻辑仍继续推进。
      // 进出阈值分离（滞回），避免飞机在边界反复闪现/消失。
      const maxVis = (QUALITY_PRESET.trafficVis || 11000) * (p.visible ? 1.18 : 1);
      const visible = !focus || Math.hypot(s.x - focus.x, s.z - focus.z) < maxVis;
      p.visible = visible;
      p.holder.visible = visible;
    }
  }

  dispose() {
    this.root.parent?.remove(this.root);
    this.root.clear();
    this.planes = [];
  }
}
