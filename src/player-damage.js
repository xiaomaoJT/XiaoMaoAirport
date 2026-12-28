import { stageFromHp } from './damage.js';

/**
 * 玩家本机多阶段战损系统：
 *   0 完好  → 1 冒烟（轻度受损）→ 2 着火（紧急迫降倒计时）→ 3 爆炸坠毁
 *
 * 血量权威仍在 EnemySystem.playerHp；本模块负责把血量映射成随机体移动的
 * 烟/火特效、飞行性能衰减、迫降倒计时与阶段事件，并在维修/迫降后完整复原。
 */
export const PLAYER_STAGE_LABELS = { 0: '完好', 1: '受损冒烟', 2: '起火迫降', 3: '坠毁爆炸' };
export const FIRE_LIMIT_SECONDS = 32;

export class PlayerDamageSystem {
  constructor(fx, hooks = {}) {
    this.fx = fx;              // DamageFX 实例（与空中/地面目标共用）
    this.hooks = hooks;
    this.id = 'player-self';
    this.stage = 0;
    this.hp = 0;
    this.maxHp = 0;
    this.fireTimer = 0;
    this.holder = null;
    this._fxStage = 0;
  }

  /** 开新局 / 回机库 / 跳伞后彻底复原 */
  reset() {
    this.stage = 0;
    this.hp = 0;
    this.maxHp = 0;
    this.fireTimer = 0;
    this.holder = null;
    this._fxStage = 0;
    this.fx?.remove(this.id);
    this.hooks.onStage?.(0, { hp: 0, maxHp: 0, fireTimer: 0 });
  }

  /** 被摧毁：移除持续特效并标记爆炸阶段 */
  markDestroyed() {
    this.stage = 3;
    this.fireTimer = 0;
    this._fxStage = 0;
    this.fx?.remove(this.id);
    this.hooks.onStage?.(3, { hp: 0, maxHp: this.maxHp, fireTimer: 0 });
  }

  /** 同步血量 → 阶段、烟/火特效、迫降倒计时 */
  sync(hp, maxHp, aircraftRoot = null, config = null, opts = {}) {
    if (typeof hp !== 'number' || typeof maxHp !== 'number') return null;
    if (this.stage === 3 && !opts.force) return null;
    this.hp = Math.max(0, hp);
    this.maxHp = Math.max(1, maxHp);
    if (aircraftRoot) this.holder = aircraftRoot;
    const stage = stageFromHp(this.hp, this.maxHp);
    const changed = stage !== this.stage;
    this.stage = stage;
    if (stage === 2) {
      // 首次进入着火阶段时启动倒计时；阶段内维修回血后重置，避免反复刷新
      if (changed || this.fireTimer <= 0) this.fireTimer = FIRE_LIMIT_SECONDS;
    } else {
      this.fireTimer = 0;
    }
    if (this.holder && this.fx) {
      const span = config?.wingspan || 24;
      const height = config?.length ? Math.min(12, Math.max(3.2, config.length * 0.16)) : 5.5;
      const scale = Math.max(1.1, Math.min(3.2, span / 20));
      this.fx.setStage(this.id, this.holder, stage, { y: height, scale });
      this._fxStage = stage;
    }
    if (changed) {
      this.hooks.onStage?.(stage, {
        hp: this.hp, maxHp: this.maxHp, fireTimer: this.fireTimer, source: opts.source || ''
      });
    }
    return { stage, changed };
  }

  /** 每帧更新：性能衰减写回 flight，火势失控则触发迫降爆炸 */
  update(dt, flight, hpInfo = null, aircraftRoot = null, config = null) {
    if (hpInfo && typeof hpInfo.hp === 'number') {
      this.sync(hpInfo.hp, hpInfo.maxHp, aircraftRoot, config);
    }
    if (flight) {
      flight.damageThrustMul = this.stage === 2 ? 0.82 : this.stage === 1 ? 0.94 : 1;
      flight.damageDragAdd = this.stage === 2 ? 0.18 : this.stage === 1 ? 0.06 : 0;
    }
    if (this.stage === 2 && this.fireTimer > 0) {
      this.fireTimer = Math.max(0, this.fireTimer - dt);
      if (this.fireTimer <= 0) this.hooks.onBurnout?.('机体起火失控坠毁');
    }
  }

  getState() {
    return {
      hp: this.hp, maxHp: this.maxHp, stage: this.stage,
      label: PLAYER_STAGE_LABELS[this.stage] || '完好',
      fireTimer: +this.fireTimer.toFixed(1), fxStage: this._fxStage
    };
  }
}
