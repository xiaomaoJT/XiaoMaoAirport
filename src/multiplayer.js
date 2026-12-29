import * as THREE from 'three';
import { createFlightState, stepFlight } from './physics.js';
import { createAircraft, updateAircraftVisuals } from './aircraft.js';
import { PLANES, MODES, aircraftLoadout, ammoLoadout } from './config.js';
import { MpTagLayer } from './mp-tags.js';

const Q = (n, s = 10) => Math.round((Number(n) || 0) * s);
const UQ = (n, s = 10) => (Number(n) || 0) / s;
const lerp = (a, b, t) => a + (b - a) * t;
const lerpAngle = (a, b, t) => {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
};
const SNAPSHOT_HZ = 20;          // WebRTC 直连：玩家与弹道高频快照
const RELAY_SNAPSHOT_HZ = 10;    // 中继降级：整包减半，避免 Nostr Worker 拥塞丢包
const INPUT_HZ = 20;
const RELAY_INPUT_HZ = 15;
const SLOW_EVERY = 3;            // 民航/敌军/环境每 3 个高频快照同步一次（直连 ~6.7Hz）
const INTERP_DELAY = 0.08;       // 初始 80ms 缓冲，后续按实际到达间隔与抖动自适应
const CULL_RADIUS = {
  traffic: 11000, fighters: 14000, wingmen: 14000, missiles: 9000,
  small: 5500, life: 6000
};
const WIN_SCORE = 3;
const RESPAWN_SEC = 2.5;

/** 主机权威 + 客机渲染傀儡：静态世界由同 map.seed 本地生成，仅同步动态实体与输入 */
export class MultiplayerSession {
  constructor({ net, scene, getWorld, getFlight, getAircraft, getMissiles, getEnemy, hooks }) {
    this.net = net;
    this.scene = scene;
    this.getWorld = getWorld;
    this.getFlight = getFlight;
    this.getAircraft = getAircraft;
    this.getMissiles = getMissiles;
    this.getEnemy = getEnemy;
    this.hooks = hooks || {};

    this.active = false;
    this.role = null;          // 'host' | 'guest'
    this.mode = 'coop';        // 'coop' | 'versus'
    this.running = false;
    this.tick = 0;
    this.snapAcc = 0;
    this.inpAcc = 0;
    this.pingAcc = 0;

    this.guestFlight = null;   // 主机侧：客机玩家的权威飞行状态
    this.guestAircraft = null; // 主机侧：客机玩家的 3D 模型
    this.guestInput = this._emptyInput();
    this.guestRef = null;
    this.hostRef = null;
    this.guestMissiles = null; // 客机独立武器实例，避免与主机共享冷却
    this.guestRespawn = 0;
    this.hostRespawn = 0;
    this.scores = { host: 0, guest: 0 };
    this.winner = null;
    this.events = [];
    this.latest = null;
    this.hostPos = null;       // 客机侧：远端房主飞机平滑位置
    this.guestState = null;    // 客机侧：本机输入容器（由现有摇杆/键盘驱动）
    this.guestPlaneId = PLANES[0].id;
    this._lastStage = new Map();
    this.snapQueue = [];       // 客机侧：高频快照（玩家/弹道）
    this.slowQueue = [];       // 客机侧：低频快照（民航/敌军/环境）
    this.interpDelay = INTERP_DELAY;
    this._lastArrival = 0;
    this._avgGap = 0;
    this._jitter = 0;
    this.fxRoot = new THREE.Group();
    this.fxRoot.name = 'mp-guest-fx';
    this.scene.add(this.fxRoot);
    this.fxMissiles = [];
    this.fxBombs = [];
    this.fxBursts = [];
    this.fxTracers = [];
    this.fxGeo = new THREE.CylinderGeometry(0.18, 0.22, 3.6, 6);
    this.fxGeo.rotateX(Math.PI / 2);
    this.fxBurstGeo = new THREE.IcosahedronGeometry(4.5, 1);
    this.tags = new MpTagLayer(scene);
    this.hostPlaneId = null;
  }

  get world() { return this.getWorld(); }

  _emptyInput() {
    return {
      pitch: 0, roll: 0, yaw: 0, throttle: 0, brakes: false,
      gear: false, flaps: false, boost: false, missile: false, gun: false, bomb: false, flare: false,
      seq: 0
    };
  }

  /** 退出联机时彻底清理，保证单机路径完全不受影响 */
  reset() {
    this.active = false;
    this.role = null;
    this.running = false;
    this.tick = 0;
    this.snapAcc = this.inpAcc = this.pingAcc = 0;
    this.guestFlight = null;
    this.guestInput = this._emptyInput();
    this.guestRef = null;
    this.hostRef = null;
    this.guestRespawn = 0;
    this.hostRespawn = 0;
    this.scores = { host: 0, guest: 0 };
    this.winner = null;
    this.events = [];
    this.latest = null;
    this.hostPos = null;
    this.snapQueue.length = 0;
    this.slowQueue.length = 0;
    this.interpDelay = INTERP_DELAY;
    this._lastArrival = 0;
    this._avgGap = 0;
    this._jitter = 0;
    this._lastStage.clear();
    this.clearFx();
    this.tags.clear();
    this.hostPlaneId = null;
    this.clearRemote();
    if (this.guestAircraft) {
      try { this.scene.remove(this.guestAircraft.root); } catch (_) {}
      this.guestAircraft = null;
    }
    if (this.guestMissiles) {
      try { this.guestMissiles.dispose?.(); } catch (_) {}
      this.guestMissiles = null;
    }
    // 还原敌军目标里注入的虚拟玩家 provider
    const missiles = this.getMissiles?.();
    if (missiles?.providers) {
      missiles.providers = missiles.providers.filter(p => p?.__mpVirtual !== true);
    }
  }

  /** 主机：创建房间时初始化，队友机型以其本人首页选择为准 */
  async setupHost({ planeId, mode }) {
    this.reset();
    this.active = true;
    this.role = 'host';
    this.mode = mode || 'coop';
    await this.ensureGuestPlane(planeId);
    const host = this.getFlight();
    if (!host) return;
    const missiles = this.getMissiles?.();
    const self = this;
    const makePlayerRef = (who, state, faction) => {
      const ref = {
        id: `mp-${who}`, name: who === 'host' ? '房主' : `队友 ${this.guestCfg?.name || ''}`,
        kind: 'player', radius: 20, position: state.pos,
        alive: true, faction, hp: 3, maxHp: 3, stage: 0,
        provider: {
          __mpVirtual: true,
          getTargets: () => [ref],
          applyHit(t, dmg) {
            if (!ref.alive) return { destroyed: false, stage: ref.stage, hp: ref.hp, maxHp: ref.maxHp };
            ref.hp = Math.max(0, ref.hp - dmg);
            ref.stage = ref.hp <= 0 ? 3 : ref.hp <= 1 ? 2 : 1;
            const pname = who === 'host' ? '房主' : `队友 ${self.guestCfg?.name || ''}`;
            self.events.push({ type: 'hit', who, stage: ref.stage, name: pname });
            if (ref.hp <= 0) self._onPlayerDown(who);
            return { destroyed: ref.hp <= 0, stage: ref.stage, hp: ref.hp, maxHp: ref.maxHp };
          },
          destroy() { return this.applyHit(ref, 3); }
        }
      };
      return ref;
    };

    if (this.mode === 'versus') {
      this.hostRef = makePlayerRef('host', host, 'enemy');
      this.guestRef = makePlayerRef('guest', this.guestFlight, 'enemy');
      if (missiles) missiles.providers.push({ __mpVirtual: true, getTargets: () => [this.guestRef] });
      if (this.guestMissiles) this.guestMissiles.providers.push({ __mpVirtual: true, getTargets: () => [this.hostRef] });
    } else {
      // 合作：队友是友方，不进入敌军/玩家的锁定池
      this.guestRef = makePlayerRef('guest', this.guestFlight, 'friendly');
    }
    this.hooks.onSetup?.(this.mode);
  }

  /** 主机：按队友实际选择的机型创建或重建权威飞行状态与 3D 模型 */
  async ensureGuestPlane(planeId) {
    const cfg = PLANES.find(p => p.id === planeId) || PLANES[0];
    if (this.guestFlight && this.guestPlaneId === cfg.id) return;
    const host = this.getFlight();
    if (!host) return;
    this.guestPlaneId = cfg.id;
    this.guestCfg = cfg;

    const spawn = host.pos.clone().add(new THREE.Vector3(140, 0, 90));
    spawn.y = Math.max(spawn.y, this.world.groundHeight(spawn.x, spawn.z) + 1);
    const g = createFlightState(cfg, spawn);
    g.yaw = host.yaw;
    g.groundHeight = (x, z) => this.world.groundHeight(x, z);
    g.overRunway = (x, z) => this.world.isOverRunway(x, z) || this.world.isOverLandingZone(x, z);
    g.mode = MODES[this.getMode?.()] || MODES.L1;
    if (this.world.windVector) g.wind.copy(this.world.windVector).multiplyScalar(g.mode.windFactor ?? 1);
    g.ilsTarget = host.ilsTarget;
    this.guestFlight = g;
    if (this.guestRef) this.guestRef.name = `队友 ${cfg.name}`;

    if (this.guestAircraft) {
      try { this.scene.remove(this.guestAircraft.root); } catch (_) {}
      this.guestAircraft = null;
    }
    try {
      const ac = await createAircraft(cfg);
      this.guestAircraft = ac;
      this.scene.add(ac.root);
      ac.root.position.copy(g.pos);
      ac.root.rotation.set(g.pitch, g.yaw, g.roll, 'YXZ');
    } catch (e) { console.warn('[mp] guest aircraft', e); }

    const missiles = this.getMissiles?.();
    if (this.guestMissiles) {
      try { this.guestMissiles.dispose?.(); } catch (_) {}
      this.guestMissiles = null;
    }
    if (missiles) {
      this.guestMissiles = new missiles.constructor(this.scene, this.world.traffic, this.world.life);
      this.guestMissiles.traffic = this.world.traffic;
      this.guestMissiles.life = this.world.life;
      this.guestMissiles.reset(0, ammoLoadout(cfg, this.getAmmoMode?.() || 'easy'));
      this.guestMissiles.onHit = missiles.onHit;
      this.guestMissiles.onExpire = missiles.onExpire;
      this.guestMissiles.providers = [...(missiles.providers || [])];
      if (this.mode === 'versus') {
        this.guestMissiles.providers.push({ __mpVirtual: true, getTargets: () => this.hostRef });
      }
    }
  }

  /** 客机：只创建输入容器，不启动任何本地模拟 */
  setupGuest({ planeId }) {
    this.reset();
    this.active = true;
    this.role = 'guest';
    this.guestPlaneId = planeId || PLANES[0].id;
  }

  _onPlayerDown(who) {
    const other = who === 'host' ? 'guest' : 'host';
    if (this.winner) return;
    this.scores[other] += 1;
    this.events.push({ type: 'down', who, by: other, scores: { ...this.scores } });
    if (this.scores[other] >= WIN_SCORE) {
      this.winner = other;
      this.events.push({ type: 'win', winner: other, scores: { ...this.scores } });
      this.hooks.onWin?.(other, this.scores);
    } else {
      if (who === 'host') this.hostRespawn = RESPAWN_SEC;
      else {
        this.guestRespawn = RESPAWN_SEC;
        if (this.guestRef) this.guestRef.alive = false;
      }
      this.events.push({ type: 'respawn', who, delay: RESPAWN_SEC });
    }
  }

  _respawn(who) {
    const host = this.getFlight();
    const state = who === 'host' ? host : this.guestFlight;
    const ref = who === 'host' ? this.hostRef : this.guestRef;
    if (!state) return;
    const anchor = who === 'host' ? (this.guestFlight?.pos || host?.pos) : host?.pos;
    if (!anchor) return;
    const p = anchor.clone().add(new THREE.Vector3(who === 'host' ? -160 : 160, 120, 0));
    p.y = Math.max(p.y, this.world.groundHeight(p.x, p.z) + 120);
    state.pos.copy(p);
    state.speed = state.config?.vCruise ? state.config.vCruise * 0.7 : 110;
    state.verticalSpeed = 0;
    state.pitch = state.roll = 0;
    state.yaw = anchor.yaw ?? 0;
    state.onGround = false;
    state.crashed = false;
    state.hp = 3;
    if (ref) { ref.hp = 3; ref.stage = 0; ref.alive = true; }
    this.events.push({ type: 'respawned', who });
  }

  /** 主机：接收客机输入 */
  onGuestInput(data) {
    if (this.role !== 'host' || !this.active) return;
    this.guestInput = { ...this.guestInput, ...data, seq: data.seq || this.guestInput.seq + 1 };
  }

  /** 主机：接收客机控制消息（选机型 / 准备） */
  async onControl(data) {
    if (data.kind === 'join' && data.planeId && this.active && this.role === 'host') {
      await this.ensureGuestPlane(data.planeId);
    }
    if (data.kind === 'start' && this.role === 'guest') {
      this.running = true;
      this.hooks.onStart?.(data);
    }
    if (data.kind === 'hello' && this.role === 'guest') {
      this.hooks.onHello?.(data);
    }
  }

  /** 主机每帧：驱动客机飞机与输入，并按需广播快照 */
  updateHost(dt, now) {
    if (!this.active || this.role !== 'host') return;
    if (this.running) {
      if (this.hostRespawn > 0) {
        this.hostRespawn -= dt;
        if (this.hostRespawn <= 0) this._respawn('host');
      }
      if (this.guestRespawn > 0) {
        this.guestRespawn -= dt;
        if (this.guestRespawn <= 0) this._respawn('guest');
      }
      const g = this.guestFlight;
      if (g && this.guestRef?.alive !== false) {
        const inp = this.guestInput;
        this.hooks.syncRaceGuest?.(inp.rc || null);
        g.pitchInput = inp.pitch || 0;
        g.rollInput = inp.roll || 0;
        g.yawInput = inp.yaw || 0;
        if (inp.throttle) g.throttle = inp.throttle;
        g.brakes = !!inp.brakes;
        if (inp.gear) g.gear = inp.gear;
        if (inp.flaps) g.flaps = inp.flaps;
        const mode = this.getFlight()?.mode || { id: 'L1' };
        const step = 1 / 120;
        let acc = Math.min(dt, 0.05);
        let guard = 0;
        while (acc >= step && guard++ < 8) {
          stepFlight(g, mode, step, null);
          acc -= step;
        }
        if (this.guestAircraft) {
          this.guestAircraft.root.position.copy(g.pos);
          this.guestAircraft.root.rotation.set(g.pitch, g.yaw, g.roll, 'YXZ');
          updateAircraftVisuals(this.guestAircraft, g, now / 1000);
        }
        // 客机武器由主机权威结算（推进导弹飞行、命中与爆炸）
        const wm = this.guestMissiles;
        if (wm) {
          wm.update(dt);
          if (inp.boost && g.boostCooldown <= 0) {
            // 复用主机物理的 boost 计时
            g.boostTimer = 6;
            g.boostCooldown = 22;
            this.events.push({ type: 'boost', who: 'guest' });
          }
          const loadout = aircraftLoadout(this.guestCfg || {});
          if (loadout.missile && inp.missile) wm.fire(g);
          if (loadout.missile && inp.gun) wm.gun(g);
          if (loadout.bomb && inp.bomb) wm.dropBomb(g);
          if (loadout.flare && inp.flare) {
            wm.fireFlares(g);
            this.events.push({ type: 'flare', who: 'guest' });
          }
        }
      }
    }
    const hz = this.net.transport === 'relay' ? RELAY_SNAPSHOT_HZ : SNAPSHOT_HZ;
    this.snapAcc += dt;
    if (this.snapAcc >= 1 / hz && this.net.connected) {
      this.snapAcc = 0;
      this.net.sendSnapshot(this._buildSnapshot());
      this.events.length = 0;
    } else if (this.events.length > 64) {
      this.events.splice(0, this.events.length - 64);
    }
    this.pingAcc += dt;
    if (this.pingAcc >= 3) { this.pingAcc = 0; this.net.ping(); }
  }

  /** 采集本地输入并发送（客机） */
  updateGuestInput(dt) {
    if (!this.active || this.role !== 'guest' || !this.running) return;
    this.inpAcc += dt;
    const hz = this.net.transport === 'relay' ? RELAY_INPUT_HZ : INPUT_HZ;
    if (this.inpAcc < 1 / hz) return;
    this.inpAcc = 0;
    const f = this.getFlight();
    if (!f) return;
    // 本地操纵杆值由 hook 提供，避免把主机回放的油门/起落架又当输入回传造成抖动
    const local = this.hooks.getLocalInput?.() || {};
    const get = (k, fallback) => local[k] !== undefined ? local[k] : fallback;
    const inp = {
      pitch: Q(f.pitchInput, 1000) / 1000,
      roll: Q(f.rollInput, 1000) / 1000,
      yaw: Q(f.yawInput, 1000) / 1000,
      throttle: Q(get('throttle', f.throttle), 100) / 100,
      brakes: !!get('brakes', f.brakes),
      gear: Q(get('gear', f.gear), 100) / 100,
      flaps: Q(get('flaps', f.flaps), 100) / 100,
      boost: !!this._pendingBoost, missile: !!this._pendingMissile,
      gun: !!this._pendingGun, bomb: !!this._pendingBomb, flare: !!this._pendingFlare,
      seq: (this.guestInput.seq || 0) + 1
    };
    const rc = this.hooks.getRace?.();
    if (rc?.active && rc.car) {
      const p = rc.car.position;
      inp.rc = [Q(p.x), Q(p.y), Q(p.z), Q(rc.yaw, 100), Q(rc.speed), Q(rc.nitro, 1)];
    }
    this._pendingBoost = this._pendingMissile = this._pendingGun = this._pendingBomb = this._pendingFlare = false;
    this.guestInput = inp;
    this.net.sendInput(inp);
  }

  queueGuestAction(kind) {
    if (!this.active || this.role !== 'guest') return false;
    if (kind === 'boost') this._pendingBoost = true;
    else if (kind === 'missile') this._pendingMissile = true;
    else if (kind === 'gun') this._pendingGun = true;
    else if (kind === 'bomb') this._pendingBomb = true;
    else if (kind === 'flare') this._pendingFlare = true;
    else return false;
    return true;
  }

  /** 主机打包权威快照：玩家与弹道高频，NPC/环境低频并按距离裁剪，显著压低带宽与 JSON 开销 */
  _buildSnapshot() {
    const host = this.getFlight();
    const g = this.guestFlight;
    const tick = this.tick++;
    const relay = this.net.transport === 'relay';
    const slowTick = tick % (relay ? 2 : SLOW_EVERY) === 0;
    const hp = host?.pos, gp = g?.pos;
    const near = (p, r) => {
      if (!p || r <= 0) return true;
      const r2 = r * r;
      if (hp && (p.x - hp.x) ** 2 + (p.z - hp.z) ** 2 <= r2) return true;
      return !!(gp && (p.x - gp.x) ** 2 + (p.z - gp.z) ** 2 <= r2);
    };
    const P = (s, who, id) => s ? [
      who, id, Q(s.pos.x), Q(s.pos.y), Q(s.pos.z), Q(s.pitch, 100), Q(s.yaw, 100), Q(s.roll, 100),
      Q(s.speed), Q(s.throttle, 100), Q(s.hp || 3), s.onGround ? 1 : 0, s.crashed ? 1 : 0
    ] : null;
    // 保留数组下标对齐（远距离实体填 null），客机端按索引映射到本地对象
    const pack = (arr, radius, get) => {
      if (!arr) return null;
      const out = new Array(arr.length);
      for (let i = 0; i < arr.length; i++) {
        const e = arr[i];
        const o = e?.holder || e?.group || e?.mesh || e;
        const p = o?.position || o?.pos || e?.pos;
        out[i] = near(p, radius) ? (get(e) || null) : null;
      }
      return out;
    };
    const posRot = (o, extra = []) => {
      if (!o) return null;
      const p = o.position || o.pos;
      if (!p) return null;
      return [Q(p.x), Q(p.y), Q(p.z), Q(o.rotation?.y ?? o.yaw ?? 0, 100),
        o.visible === false || o.alive === false ? 0 : 1, ...extra];
    };
    const enemy = this.getEnemy?.();
    const missiles = this.getMissiles?.();
    const snap = {
      t: tick,
      m: this.mode,
      s: this.scores,
      w: this.winner,
      p: [P(host, 'host', host?.config?.id || ''), P(g, 'guest', this.guestPlaneId)],
      // 高频：玩家武器弹道、爆炸、曳光
      mm: pack(missiles?.missiles, 0, m => posRot(m.group || m.mesh)),
      bd: pack(missiles?.bombs, 0, b => posRot(b.group)),
      mb: pack(missiles?.bursts, 0, b => posRot(b.group, [Q(b.age, 100)])),
      gm: pack(this.guestMissiles?.missiles, 0, m => posRot(m.group || m.mesh)),
      gd: pack(this.guestMissiles?.bombs, 0, b => posRot(b.group)),
      gb: pack(this.guestMissiles?.bursts, 0, b => posRot(b.group, [Q(b.age, 100)])),
      gt: pack(this.guestMissiles?.tracers, 0, t => posRot(t.mesh)),
      sh: (host?.refuelShieldTimer || 0) > 0 ? 1 : 0,
      fu: Math.round((host?.fuel ?? 1) * 100),
      evts: this.events.splice(0, this.events.length)
    };
    // M3 竞速轻同步：仅在双方处于赛车时附加 10 个数字，飞行联机快照零增量
    const rc = this.hooks.getRace?.();
    if (rc?.active && rc.car) {
      const p = rc.car.position;
      snap.rc = [
        Q(p.x), Q(p.y), Q(p.z), Q(rc.yaw, 100), Q(rc.speed),
        Q(rc.nitro, 1), rc.lap || 1, rc.cpIndex || 0, Q(rc.elapsed),
        rc.mode === 'time-trial' ? 1 : 0
      ];
    }
    if (slowTick) {
      snap.tr = pack(this.world.traffic?.planes, CULL_RADIUS.traffic, p => posRot(p.holder, [
        p.stage || 0, Q(p.holder.rotation.x, 100), Q(p.holder.rotation.z, 100)
      ]));
      snap.ef = pack(enemy?.fighters, CULL_RADIUS.fighters, f => posRot(f.holder, [f.stage || 0, f.hp || 0]));
      snap.es = pack(enemy?.soldiers, CULL_RADIUS.small, e => posRot(e.holder, [e.stage || 0]));
      snap.ev = pack(enemy?.vehicles, CULL_RADIUS.small, v => posRot(v.holder, [v.stage || 0]));
      snap.eb = pack(enemy?.barrels, CULL_RADIUS.small, b => posRot(b.holder, [b.stage || 0]));
      snap.ew = pack(enemy?.wingmen, CULL_RADIUS.wingmen, w => posRot(w.holder, [w.stage || 0]));
      snap.em = pack(enemy?.enemyMissiles, CULL_RADIUS.missiles, m => posRot(m.group || m.mesh));
      snap.wl = pack(this.world.life?.entities, CULL_RADIUS.life, e => posRot(e.holder, [e.stage || 0]));
      snap.sa = missiles?.getAmmoSnapshot?.() || null;
      snap.ga = this.guestMissiles?.getAmmoSnapshot?.() || null;
      snap.am = this.getAmmoMode?.() || 'easy';
      snap.dy = this.getSupplyPoints?.() || [];
      snap.tk = this.getTankers?.() || [];
    }
    return snap;
  }

  /** 是否包含低频实体字段（用于拆出慢速插值队列） */
  _isSlowSnapshot(s) {
    return !!(s.tr || s.ef || s.es || s.ev || s.eb || s.ew || s.em || s.wl || s.dy || s.tk || s.sa || s.ga || s.am);
  }

  /** 客机：接收快照入队（离散事件立即分发，位置交给每帧插值） */
  applySnapshot(snap) {
    if (!this.active || this.role !== 'guest' || !snap) return;
    this.latest = snap;
    const at = performance.now();
    // 按真实到达间隔与抖动自适应插值缓冲：直连约 90ms，中继抖动大时自动拉长，消除卡顿
    if (this._lastArrival) {
      const gap = at - this._lastArrival;
      if (gap > 5 && gap < 2000) {
        this._avgGap = this._avgGap ? this._avgGap * 0.8 + gap * 0.2 : gap;
        this._jitter = this._jitter * 0.85 + Math.abs(gap - this._avgGap) * 0.15;
      }
    }
    this._lastArrival = at;
    this.interpDelay = Math.min(0.22, Math.max(INTERP_DELAY, this._avgGap * 1.45 + this._jitter * 0.8));
    const item = { snap, at };
    this.snapQueue.push(item);
    if (this.snapQueue.length > 8) this.snapQueue.shift();
    if (this._isSlowSnapshot(snap)) {
      this.slowQueue.push(item);
      if (this.slowQueue.length > 4) this.slowQueue.shift();
    }
    for (const ev of snap.evts || []) this.hooks.onEvent?.(ev);
  }

  /** 从队列中取出覆盖 renderT 的前后两份快照与插值系数 */
  _interpPair(queue, renderT) {
    let prev = queue[0], curr = queue[queue.length - 1];
    for (let i = 0; i < queue.length - 1; i++) {
      if (queue[i].at <= renderT && queue[i + 1].at >= renderT) { prev = queue[i]; curr = queue[i + 1]; break; }
    }
    const a = prev === curr ? 1 : Math.min(1, Math.max(0, (renderT - prev.at) / Math.max(1, curr.at - prev.at)));
    return { prev: prev.snap, curr: curr.snap, a };
  }

  /** 客机每帧：玩家/弹道与 NPC/环境各自在前后两份权威快照之间插值 */
  interpolate(dt, now = performance.now()) {
    if (!this.active || this.role !== 'guest') return;
    if (!this.snapQueue.length) return;
    const fast = this._interpPair(this.snapQueue, now - this.interpDelay * 1000);
    const slowQ = this.slowQueue.length >= 2 ? this.slowQueue : this.snapQueue;
    const slowDelay = Math.min(0.42, this.interpDelay + (this.net.transport === 'relay' ? 0.20 : 0.15));
    const slow = this._interpPair(slowQ, now - slowDelay * 1000);
    this._renderInterpolated(fast.prev, fast.curr, fast.a, slow.prev, slow.curr, slow.a, now);
  }

  /** 按插值系数把两份快照渲染到本地对象，不推进任何本地模拟 */
  _renderInterpolated(prev, curr, a, sPrev, sCurr, sa, now) {
    const f = this.getFlight();
    const ac = this.getAircraft();
    if (!f) return;
    const rcNow = curr.rc || prev.rc;
    if (rcNow) {
      const o = prev.rc && curr.rc ? prev.rc : null;
      const mixRc = (i, s = 10) => o ? lerp(UQ(o[i], s), UQ(rcNow[i], s), a) : UQ(rcNow[i], s);
      this.hooks.syncRaceRemote?.([mixRc(0), mixRc(1), mixRc(2), mixRc(3, 100), mixRc(4),
        UQ(rcNow[5], 1), rcNow[6], rcNow[7], UQ(rcNow[8]), rcNow[9]]);
    } else this.hooks.syncRaceRemote?.(null);
    const cp = curr.p || [], pp = prev.p || [];
    if (cp[0]?.[1]) this.hostPlaneId = cp[0][1];
    for (let i = 0; i < cp.length; i++) {
      const p = cp[i];
      if (!p) continue;
      const o = pp[i];
      const mix = (idx, s = 10) => o ? lerp(UQ(o[idx], s), UQ(p[idx], s), a) : UQ(p[idx], s);
      const [who, planeId, , , , , yaw, , , , hp, onGround, crashed] = p;
      const pos = new THREE.Vector3(mix(2), mix(3), mix(4));
      const rot = [mix(5, 100), lerpAngle(UQ(o?.[6] ?? yaw, 100), UQ(yaw, 100), a), mix(7, 100)];
      if (who === 'host') {
        // 远端房主飞机始终用独立模型渲染，避免覆盖客机本机座机与镜头
        this.ensureRemoteAircraft(planeId);
        const remote = this.remoteAircraft;
        if (remote) {
          remote.root.position.copy(pos);
          remote.root.rotation.set(rot[0], rot[1], rot[2], 'YXZ');
          remote.root.visible = !crashed;
        }
      } else {
        f.pos.copy(pos);
        f.pitch = rot[0];
        f.yaw = rot[1];
        f.roll = rot[2];
        f.speed = mix(8);
        f.throttle = mix(9, 100);
        f.hp = hp;
        f.onGround = !!onGround;
        f.crashed = !!crashed;
        if (ac) {
          ac.root.position.copy(f.pos);
          ac.root.rotation.set(f.pitch, f.yaw, f.roll, 'YXZ');
          updateAircraftVisuals(ac, f, now / 1000);
        }
      }
    }

    const apply = (cArr, pArr, get, getter, alpha, onExtra) => {
      if (!cArr) return;
      const list = get();
      const n = Math.min(cArr.length, list.length);
      for (let i = 0; i < n; i++) {
        const d = cArr[i];
        const o = list[i];
        if (!d || !o) continue;
        const pd = pArr?.[i];
        const target = getter(o);
        if (!target) continue;
        const mix = (idx, s = 10) => pd ? lerp(UQ(pd[idx], s), UQ(d[idx], s), alpha) : UQ(d[idx], s);
        target.position.set(mix(0), mix(1), mix(2));
        if (o.rotation && d[3] !== undefined) o.rotation.y = lerpAngle(UQ(pd?.[3] ?? d[3], 100), UQ(d[3], 100), alpha);
        if (o.visible !== undefined) o.visible = !!d[4];
        if (o.alive !== undefined) o.alive = !!d[4];
        if (d[5] !== undefined && o.stage !== undefined) {
          const prevStage = o.stage;
          o.stage = d[5];
          if (d[5] > prevStage) this.hooks.onRemoteStage?.(o, d[5], d[6]);
        }
        onExtra?.(o, d, mix);
      }
    };
    apply(sCurr?.tr, sPrev?.tr, () => this.world.traffic?.planes || [], e => e.holder, sa, (o, d, mix) => {
      if (!o.rotation) return;
      if (d[6] !== undefined) o.rotation.x = mix(6, 100);
      if (d[7] !== undefined) o.rotation.z = mix(7, 100);
    });
    const enemy = this.getEnemy?.();
    const missiles = this.getMissiles?.();
    // 弹药与动态补给点由主机权威同步，保证双端弹药数、补给位置一致
    if (sCurr?.am) this.syncAmmoMode?.(sCurr.am);
    if (Array.isArray(sCurr?.ga) && missiles && missiles.unlimited !== (sCurr.ga[0] < 0)) {
      missiles.unlimited = sCurr.ga[0] < 0;
      missiles.maxAmmo = missiles.maxBombAmmo = missiles.maxGunAmmo = Infinity;
    }
    if (Array.isArray(sCurr?.ga) && missiles && !missiles.unlimited) {
      missiles.ammo = sCurr.ga[0];
      missiles.bombAmmo = sCurr.ga[1];
      missiles.gunAmmo = sCurr.ga[2];
    }
    if (sCurr?.dy) this.syncSupplyPoints?.(sCurr.dy);
    if (sCurr?.tk) this.syncTankers?.(sCurr.tk);
    if (f) {
      if (curr.fu !== undefined) f.fuel = curr.fu / 100;
      if (curr.sh) f.refuelShieldTimer = Math.max(f.refuelShieldTimer || 0, 0.25);
    }
    apply(sCurr?.ef, sPrev?.ef, () => enemy?.fighters || [], e => e.holder, sa);
    apply(sCurr?.es, sPrev?.es, () => enemy?.soldiers || [], e => e.holder, sa);
    apply(sCurr?.ev, sPrev?.ev, () => enemy?.vehicles || [], e => e.holder, sa);
    apply(sCurr?.eb, sPrev?.eb, () => enemy?.barrels || [], e => e.holder, sa);
    apply(sCurr?.ew, sPrev?.ew, () => enemy?.wingmen || [], e => e.holder, sa);
    apply(sCurr?.em, sPrev?.em, () => enemy?.enemyMissiles || [], e => e.group || e.mesh, sa);
    apply(curr.mm, prev.mm, () => missiles?.missiles || [], e => e.group || e.mesh, a);
    apply(curr.bd, prev.bd, () => missiles?.bombs || [], e => e.group, a);
    apply(curr.mb, prev.mb, () => missiles?.bursts || [], e => e.group, a);
    if (sCurr?.wl) apply(sCurr.wl, sPrev?.wl, () => this.world.life?.entities || [], e => e.holder, sa);

    // 客机自己发射的导弹 / 爆炸 / 曳光由独立快照字段驱动
    this._syncFx(curr.gm, this.fxMissiles, () => new THREE.Mesh(
      this.fxGeo,
      new THREE.MeshBasicMaterial({ color: '#ffd05a', transparent: true, opacity: 0.95 })
    ));
    this._syncFx(curr.gd, this.fxBombs, () => new THREE.Mesh(
      this.fxGeo,
      new THREE.MeshBasicMaterial({ color: '#ffb45c', transparent: true, opacity: 0.95 })
    ));
    this._syncFx(curr.gb, this.fxBursts, () => new THREE.Mesh(
      this.fxBurstGeo,
      new THREE.MeshBasicMaterial({ color: '#ff7a2b', transparent: true, opacity: 0.85, depthWrite: false })
    ), true);
    this._syncFx(curr.gt, this.fxTracers, () => new THREE.Mesh(
      this.fxGeo,
      new THREE.MeshBasicMaterial({ color: '#ffe6a0', transparent: true, opacity: 0.8 })
    ));
  }

  _syncFx(arr, pool, make, isBurst = false) {
    const n = Math.min(arr?.length || 0, 40);
    while (pool.length < n) {
      const o = make();
      this.fxRoot.add(o);
      pool.push(o);
    }
    for (let i = 0; i < pool.length; i++) {
      const o = pool[i];
      const d = i < n ? arr[i] : null;
      o.visible = !!d && d[4] !== 0;
      if (!d) continue;
      o.position.set(UQ(d[0]), UQ(d[1]), UQ(d[2]));
      if (o.rotation && d[3] !== undefined) o.rotation.y = UQ(d[3], 100);
      if (isBurst) {
        const age = d[5] !== undefined ? UQ(d[5], 100) : 0;
        const t = Math.min(1, age / 3.4);
        o.scale.setScalar(0.7 + t * 4.2);
        if (o.material) o.material.opacity = Math.max(0, 0.9 * (1 - t * t));
      }
    }
  }

  async ensureRemoteAircraft(planeId) {
    if (this.remotePlaneId === planeId && this.remoteAircraft) return;
    if (this.remoteAircraft) {
      try { this.scene.remove(this.remoteAircraft.root); } catch (_) {}
    }
    this.remotePlaneId = planeId;
    this.remoteAircraft = null;
    const cfg = PLANES.find(p => p.id === planeId) || PLANES[0];
    try {
      const ac = await createAircraft(cfg);
      if (this.remotePlaneId !== planeId) { this.scene.remove(ac.root); return; }
      this.remoteAircraft = ac;
      this.scene.add(ac.root);
    } catch (_) { /* 模型加载失败时远端飞机暂不显示 */ }
  }

  /** 清理客机侧由快照驱动的远端导弹/爆炸/曳光 */
  clearFx() {
    const drop = (arr) => {
      for (const o of arr) {
        try { this.fxRoot.remove(o); } catch (_) {}
        if (o.material) o.material.dispose();
      }
      arr.length = 0;
    };
    drop(this.fxMissiles);
    drop(this.fxBombs);
    drop(this.fxBursts);
    drop(this.fxTracers);
  }

  /** 客机侧清理远端模型 */
  clearRemote() {
    if (this.remoteAircraft) {
      try { this.scene.remove(this.remoteAircraft.root); } catch (_) {}
    }
    this.remoteAircraft = null;
    this.remotePlaneId = null;
  }

  /** 联机悬浮识别标签：只在本机与队友/房主两架战机头顶显示，其余单位不创建标签 */
  updateTags(camera) {
    if (!this.active || !camera) return;
    const versus = this.mode === 'versus';
    const pAccent = versus ? '#ff6b6b' : '#6ef0a8';
    const pBg = versus ? 'rgba(48, 12, 18, 0.84)' : 'rgba(8, 34, 26, 0.82)';
    const entries = [];

    const self = this.getAircraft?.();
    const selfName = this.role === 'host'
      ? (this.getFlight?.()?.config?.name || '房主战机')
      : (PLANES.find(p => p.id === this.guestPlaneId)?.name || '战机');
    if (self?.root) {
      entries.push({
        obj: self.root, text: `我 · ${selfName}`,
        accent: '#38d6ff', bg: 'rgba(8, 26, 44, 0.82)', height: 30, priority: 10
      });
    }
    if (this.role === 'host' && this.guestAircraft) {
      entries.push({
        obj: this.guestAircraft.root,
        text: `${versus ? '⚔ 对手' : '🤝 队友'} · ${this.guestCfg?.name || '战机'}`,
        accent: pAccent, bg: pBg, height: 30, priority: 10
      });
    } else if (this.role === 'guest' && this.remoteAircraft) {
      const name = PLANES.find(p => p.id === this.hostPlaneId)?.name || '战机';
      entries.push({
        obj: this.remoteAircraft.root,
        text: `${versus ? '⚔ 对手' : '🤝 房主'} · ${name}`,
        accent: pAccent, bg: pBg, height: 30, priority: 10
      });
    }
    this.tags.update(camera, entries);
  }

  debug() {
    return {
      active: this.active, role: this.role, mode: this.mode, running: this.running,
      tick: this.tick, latestT: this.latest?.t ?? null, scores: { ...this.scores }, winner: this.winner,
      guest: this.guestFlight ? {
        pos: this.guestFlight.pos.toArray().map(v => +v.toFixed(1)),
        speed: +this.guestFlight.speed.toFixed(1), hp: this.guestFlight.hp
      } : null,
      guestInput: { ...this.guestInput },
      interpDelay: +this.interpDelay.toFixed(3),
      fastQ: this.snapQueue.length, slowQ: this.slowQueue.length,
      transport: this.net.transport
    };
  }
}
