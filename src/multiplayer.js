import * as THREE from 'three';
import { createFlightState, stepFlight } from './physics.js';
import { createAircraft, updateAircraftVisuals } from './aircraft.js';
import { PLANES } from './config.js';

const Q = (n, s = 10) => Math.round((Number(n) || 0) * s);
const UQ = (n, s = 10) => (Number(n) || 0) / s;
const SNAPSHOT_HZ = 20;
const INPUT_HZ = 30;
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
  }

  get world() { return this.getWorld(); }

  _emptyInput() {
    return {
      pitch: 0, roll: 0, yaw: 0, throttle: 0, brakes: false,
      gear: false, flaps: false, boost: false, missile: false, gun: false, flare: false,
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
    this._lastStage.clear();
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

  /** 主机：开局后为客机创建第二架飞机与对抗目标引用 */
  async setupHost({ planeId, mode }) {
    this.reset();
    this.active = true;
    this.role = 'host';
    this.mode = mode || 'coop';
    this.guestPlaneId = planeId || PLANES[0].id;
    const cfg = PLANES.find(p => p.id === this.guestPlaneId) || PLANES[0];
    const host = this.getFlight();
    if (!host) return;

    const spawn = host.pos.clone().add(new THREE.Vector3(140, 0, 90));
    spawn.y = Math.max(spawn.y, this.world.groundHeight(spawn.x, spawn.z) + 1);
    const g = createFlightState(cfg, spawn);
    g.yaw = host.yaw;
    g.groundHeight = (x, z) => this.world.groundHeight(x, z);
    g.overRunway = (x, z) => this.world.isOverRunway(x, z) || this.world.isOverLandingZone(x, z);
    if (this.world.windVector) g.wind.copy(this.world.windVector);
    g.ilsTarget = host.ilsTarget;
    this.guestFlight = g;

    try {
      const ac = await createAircraft(cfg);
      this.guestAircraft = ac;
      this.scene.add(ac.root);
      ac.root.position.copy(g.pos);
      ac.root.rotation.set(g.pitch, g.yaw, g.roll, 'YXZ');
    } catch (e) { console.warn('[mp] guest aircraft', e); }

    const missiles = this.getMissiles?.();
    if (missiles) {
      this.guestMissiles = new missiles.constructor(this.scene, this.world.traffic, this.world.life);
      this.guestMissiles.traffic = this.world.traffic;
      this.guestMissiles.life = this.world.life;
      this.guestMissiles.reset(cfg.role === 'fighter' ? (cfg.missiles || 8) : 8);
      this.guestMissiles.onHit = missiles.onHit;
      this.guestMissiles.onExpire = missiles.onExpire;
      this.guestMissiles.providers = [...(missiles.providers || [])];
    }

    const self = this;
    const makePlayerRef = (who, state, faction) => {
      const ref = {
        id: `mp-${who}`, name: who === 'host' ? '房主' : '队友',
        kind: 'player', radius: 20, position: state.pos,
        alive: true, faction, hp: 3, maxHp: 3, stage: 0,
        provider: {
          __mpVirtual: true,
          getTargets: () => [ref],
          applyHit(t, dmg) {
            if (!ref.alive) return { destroyed: false, stage: ref.stage, hp: ref.hp, maxHp: ref.maxHp };
            ref.hp = Math.max(0, ref.hp - dmg);
            ref.stage = ref.hp <= 0 ? 3 : ref.hp <= 1 ? 2 : 1;
            self.events.push({ type: 'hit', who, stage: ref.stage, name: `${who === 'host' ? '房主' : '队友'} ${cfg.name}` });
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
      this.guestRef = makePlayerRef('guest', g, 'enemy');
      if (missiles) missiles.providers.push({ __mpVirtual: true, getTargets: () => [this.guestRef] });
      if (this.guestMissiles) this.guestMissiles.providers.push({ __mpVirtual: true, getTargets: () => [this.hostRef] });
    } else {
      // 合作：队友是友方，不进入敌军/玩家的锁定池
      this.guestRef = makePlayerRef('guest', g, 'friendly');
    }
    this.hooks.onSetup?.(this.mode);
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
  onControl(data) {
    if (data.kind === 'join' && data.planeId && this.active) {
      this.guestPlaneId = data.planeId;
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
        // 客机武器由主机权威结算
        const wm = this.guestMissiles;
        if (wm) {
          if (inp.boost && g.boostCooldown <= 0) {
            // 复用主机物理的 boost 计时
            g.boostTimer = 6;
            g.boostCooldown = 22;
            this.events.push({ type: 'boost', who: 'guest' });
          }
          if (inp.missile) wm.fire(g);
          if (inp.gun) wm.gun(g);
          if (inp.flare) this.events.push({ type: 'flare', who: 'guest' });
        }
      }
    }
    this.snapAcc += dt;
    if (this.snapAcc >= 1 / SNAPSHOT_HZ && this.net.connected) {
      this.snapAcc = 0;
      this.net.sendSnapshot(this._buildSnapshot());
      this.events.length = 0;
    }
    this.pingAcc += dt;
    if (this.pingAcc >= 3) { this.pingAcc = 0; this.net.ping(); }
  }

  /** 采集本地输入并发送（客机） */
  updateGuestInput(dt) {
    if (!this.active || this.role !== 'guest' || !this.running) return;
    this.inpAcc += dt;
    if (this.inpAcc < 1 / INPUT_HZ) return;
    this.inpAcc = 0;
    const f = this.getFlight();
    if (!f) return;
    const inp = {
      pitch: Q(f.pitchInput, 1000) / 1000,
      roll: Q(f.rollInput, 1000) / 1000,
      yaw: Q(f.yawInput, 1000) / 1000,
      throttle: Q(f.throttle, 100) / 100,
      brakes: !!f.brakes,
      gear: Q(f.gear, 100) / 100,
      flaps: Q(f.flaps, 100) / 100,
      boost: !!this._pendingBoost, missile: !!this._pendingMissile,
      gun: !!this._pendingGun, flare: !!this._pendingFlare,
      seq: (this.guestInput.seq || 0) + 1
    };
    this._pendingBoost = this._pendingMissile = this._pendingGun = this._pendingFlare = false;
    this.guestInput = inp;
    this.net.sendInput(inp);
  }

  queueGuestAction(kind) {
    if (!this.active || this.role !== 'guest') return false;
    if (kind === 'boost') this._pendingBoost = true;
    else if (kind === 'missile') this._pendingMissile = true;
    else if (kind === 'gun') this._pendingGun = true;
    else if (kind === 'flare') this._pendingFlare = true;
    else return false;
    return true;
  }

  /** 主机打包权威快照：玩家 + 动态实体（量化以压带宽） */
  _buildSnapshot() {
    const host = this.getFlight();
    const g = this.guestFlight;
    const P = (s, who, id) => s ? [
      who, id, Q(s.pos.x), Q(s.pos.y), Q(s.pos.z), Q(s.pitch, 100), Q(s.yaw, 100), Q(s.roll, 100),
      Q(s.speed), Q(s.throttle, 100), Q(s.hp || 3), s.onGround ? 1 : 0, s.crashed ? 1 : 0
    ] : null;
    const pack = (arr, get) => {
      const out = [];
      if (!arr) return out;
      for (let i = 0; i < arr.length; i++) {
        const e = arr[i];
        const r = get(e);
        if (r) out.push(r);
        else out.push(null);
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
      t: this.tick++,
      m: this.mode,
      s: this.scores,
      w: this.winner,
      p: [P(host, 'host', host?.config?.id || ''), P(g, 'guest', this.guestPlaneId)],
      tr: pack(this.world.traffic?.planes, p => posRot(p.holder, [
        p.stage || 0, Q(p.holder.rotation.x, 100), Q(p.holder.rotation.z, 100)
      ])),
      ef: pack(enemy?.fighters, f => posRot(f.holder, [f.stage || 0, f.hp || 0])),
      es: pack(enemy?.soldiers, e => posRot(e.holder, [e.stage || 0])),
      ev: pack(enemy?.vehicles, v => posRot(v.holder, [v.stage || 0])),
      eb: pack(enemy?.barrels, b => posRot(b.holder, [b.stage || 0])),
      ew: pack(enemy?.wingmen, w => posRot(w.holder, [w.stage || 0])),
      em: pack(enemy?.enemyMissiles, m => posRot(m.group || m.mesh)),
      mm: pack(missiles?.missiles, m => posRot(m.group || m.mesh)),
      mb: pack(missiles?.bursts, b => posRot(b.group, [Q(b.age, 100)])),
      wl: this.tick % 5 === 0 ? pack(this.world.life?.entities, e => posRot(e.holder, [e.stage || 0])) : null,
      evts: this.events.splice(0, this.events.length)
    };
    return snap;
  }

  /** 客机：接收快照并应用到本地渲染对象（不推进任何本地逻辑） */
  applySnapshot(snap) {
    if (!this.active || this.role !== 'guest' || !snap) return;
    this.latest = snap;
    const f = this.getFlight();
    const ac = this.getAircraft();
    if (!f) return;
    for (const p of snap.p || []) {
      if (!p) continue;
      const [who, planeId, x, y, z, pit, yaw, rol, speed, thr, hp, onGround, crashed] = p;
      if (who === 'host') {
        const pos = new THREE.Vector3(UQ(x), UQ(y), UQ(z));
        const rot = [UQ(pit, 100), UQ(yaw, 100), UQ(rol, 100)];
        if (!this.hostPos) this.hostPos = pos.clone();
        this.hostPos.lerp(pos, 0.42);
        // 远端房主飞机始终用独立模型渲染，避免覆盖客机本机座机与镜头
        this.ensureRemoteAircraft(planeId);
        const remote = this.remoteAircraft;
        if (remote) {
          remote.root.position.copy(this.hostPos);
          remote.root.rotation.set(rot[0], rot[1], rot[2], 'YXZ');
          remote.root.visible = !crashed;
        }
      } else {
        f.pos.set(UQ(x), UQ(y), UQ(z));
        f.pitch = UQ(pit, 100);
        f.yaw = UQ(yaw, 100);
        f.roll = UQ(rol, 100);
        f.speed = UQ(speed);
        f.throttle = UQ(thr, 100);
        f.hp = hp;
        f.onGround = !!onGround;
        f.crashed = !!crashed;
        if (ac) {
          ac.root.position.copy(f.pos);
          ac.root.rotation.set(f.pitch, f.yaw, f.roll, 'YXZ');
          updateAircraftVisuals(ac, f, performance.now() / 1000);
        }
      }
    }

    const apply = (arr, get, getter, onExtra) => {
      if (!arr) return;
      for (let i = 0; i < arr.length && i < get().length; i++) {
        const d = arr[i];
        const o = get()[i];
        if (!d || !o) continue;
        const target = getter(o);
        if (!target) continue;
        target.position.set(UQ(d[0]), UQ(d[1]), UQ(d[2]));
        if (o.rotation && d[3] !== undefined) o.rotation.y = UQ(d[3], 100);
        if (o.visible !== undefined) o.visible = !!d[4];
        if (o.alive !== undefined) o.alive = !!d[4];
        if (d[5] !== undefined && o.stage !== undefined) {
          const prev = o.stage;
          o.stage = d[5];
          if (d[5] > prev) this.hooks.onRemoteStage?.(o, d[5], d[6]);
        }
        onExtra?.(o, d);
      }
    };
    apply(snap.tr, () => this.world.traffic?.planes || [], e => e.holder, (o, d) => {
      if (!o.rotation) return;
      if (d[6] !== undefined) o.rotation.x = UQ(d[6], 100);
      if (d[7] !== undefined) o.rotation.z = UQ(d[7], 100);
    });
    const enemy = this.getEnemy?.();
    const missiles = this.getMissiles?.();
    apply(snap.ef, () => enemy?.fighters || [], e => e.holder);
    apply(snap.es, () => enemy?.soldiers || [], e => e.holder);
    apply(snap.ev, () => enemy?.vehicles || [], e => e.holder);
    apply(snap.eb, () => enemy?.barrels || [], e => e.holder);
    apply(snap.ew, () => enemy?.wingmen || [], e => e.holder);
    apply(snap.em, () => enemy?.enemyMissiles || [], e => e.group || e.mesh);
    apply(snap.mm, () => missiles?.missiles || [], e => e.group || e.mesh);
    apply(snap.mb, () => missiles?.bursts || [], e => e.group);
    if (snap.wl) apply(snap.wl, () => this.world.life?.entities || [], e => e.holder);
    for (const ev of snap.evts || []) this.hooks.onEvent?.(ev);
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

  /** 客机侧清理远端模型 */
  clearRemote() {
    if (this.remoteAircraft) {
      try { this.scene.remove(this.remoteAircraft.root); } catch (_) {}
    }
    this.remoteAircraft = null;
    this.remotePlaneId = null;
  }

  debug() {
    return {
      active: this.active, role: this.role, mode: this.mode, running: this.running,
      tick: this.tick, latestT: this.latest?.t ?? null, scores: { ...this.scores }, winner: this.winner,
      guest: this.guestFlight ? {
        pos: this.guestFlight.pos.toArray().map(v => +v.toFixed(1)),
        speed: +this.guestFlight.speed.toFixed(1), hp: this.guestFlight.hp
      } : null,
      guestInput: { ...this.guestInput }
    };
  }
}
