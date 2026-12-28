import { nearestRunway } from './nav.js';

/**
 * 驾驶舱告警系统（画面纯中文简洁显示，播报保留相关中英文座舱语音）
 *
 * 按「机体战损阶段 + 飞行状态 + 着陆环境」触发分级告警：
 *  - 视觉：右侧边缘通知栈内的中文告警条（不占中间视野），主警告/警戒/提示三级配色
 *  - 听觉：中文说明走主声道（所选音色），英文飞行呼号走独立声道快速连播三次，
 *    互不覆盖，并配合机载告警音与环境音压低
 *  - 节流：每条告警独立冷却 + 全局播报间隔，避免刷屏与互相打断
 */
export const COCKPIT_ALERTS = {
  smoke: {
    severity: 'caution', tag: '警戒',
    cn: '警告，机体受损冒烟，请尽快降落检修',
    enCall: 'SMOKE DETECTED', enRepeat: 3,
    cue: 'masterWarn', cooldown: 22, hold: 5
  },
  fire: {
    severity: 'critical', tag: '主警告',
    cn: '主警告，机体起火，立即迫降或穿过绿色维修环',
    enCall: 'AIRCRAFT FIRE', enRepeat: 3,
    cue: 'firebell', cooldown: 11, hold: 6
  },
  fire20: {
    severity: 'critical', tag: '火势蔓延',
    cn: '火势蔓延，剩余二十秒，立即迫降',
    enCall: 'LAND NOW', enRepeat: 3,
    cue: 'firebell', cooldown: 30, hold: 5
  },
  fire10: {
    severity: 'critical', tag: '火势危急',
    cn: '火势危急，剩余十秒，立即迫降',
    enCall: 'LAND NOW', enRepeat: 3,
    cue: 'firebell', cooldown: 30, hold: 5
  },
  fire5: {
    severity: 'critical', tag: '紧急迫降',
    cn: '五秒，立即迫降！',
    enCall: 'MAYDAY', enRepeat: 3,
    cue: 'firebell', cooldown: 30, hold: 5
  },
  repair: {
    severity: 'info', tag: '系统正常',
    cn: '机体战损已修复，系统恢复正常',
    enCall: 'SYSTEMS NORMAL', enRepeat: 1,
    cue: 'ok', cooldown: 8, hold: 3.5
  },
  stall: {
    severity: 'critical', tag: '失速',
    cn: '失速，压低机头，加大油门',
    enCall: 'STALL', enRepeat: 3,
    cue: 'stall', cooldown: 7, hold: 4.5
  },
  nearStall: {
    severity: 'caution', tag: '速度过低',
    cn: '接近失速，注意空速',
    enCall: 'AIRSPEED LOW', enRepeat: 3,
    cue: 'warn', cooldown: 12, hold: 4
  },
  terrain: {
    severity: 'critical', tag: '拉起',
    cn: '拉起，注意地形',
    enCall: 'PULL UP', enRepeat: 3,
    cue: 'pullup', cooldown: 6, hold: 4
  },
  overspeed: {
    severity: 'warning', tag: '超速',
    cn: '超速，收小油门',
    enCall: 'OVERSPEED', enRepeat: 3,
    cue: 'warn', cooldown: 10, hold: 4
  },
  gear: {
    severity: 'warning', tag: '起落架',
    cn: '起落架未放下',
    enCall: 'GEAR NOT DOWN', enRepeat: 3,
    cue: 'masterWarn', cooldown: 10, hold: 4
  },
  sink: {
    severity: 'critical', tag: '下沉过快',
    cn: '下沉过快，加油门拉平',
    enCall: 'SINK RATE', enRepeat: 3,
    cue: 'pullup', cooldown: 7, hold: 4
  },
  offstrip: {
    severity: 'caution', tag: '非跑道',
    cn: '前方没有跑道，寻找平坦地面或复飞',
    enCall: 'NO RUNWAY', enRepeat: 3,
    cue: 'warn', cooldown: 12, hold: 4.5
  },
  fuel: {
    severity: 'warning', tag: '燃油不足',
    cn: '燃油不足，请尽快降落',
    enCall: 'FUEL LOW', enRepeat: 3,
    cue: 'warn', cooldown: 25, hold: 4
  }
};

const SEVERITY_RANK = { info: 0, caution: 1, warning: 2, critical: 3 };

export class CockpitAlertSystem {
  constructor({ voice, sfx, hudEl, getAirports, getLandingSpot }) {
    this.voice = voice;
    this.sfx = sfx;
    this.hudEl = hudEl;
    this.getAirports = getAirports;
    this.getLandingSpot = getLandingSpot;
    this.reset();
  }

  reset() {
    this.lastFired = new Map();
    this.lastSpokenAt = 0;
    this.active = null;       // { id, until }
    this.stageSeen = 0;
    this.fireMilestone = 0;
    this._rwCacheAt = -1;
    this._rwCache = null;
    this.showEn = false;      // 默认不显示英文呼号字幕，仅语音播报
    this._hide();
  }

  /** 可选：在座舱告警中显示英文专业呼号字幕（默认关闭，避免打扰纯中文画面） */
  setShowEnglish(on) {
    this.showEn = !!on;
    if (this.active) {
      const cfg = COCKPIT_ALERTS[this.active.id];
      if (cfg) this._render(cfg);
    }
  }

  _hide() {
    if (this.hudEl) {
      this.hudEl.classList.add('hidden');
      this.hudEl.classList.remove('critical', 'warning', 'caution', 'info');
    }
  }

  /** 触发一条告警：可强制播报，否则受自身冷却与全局间隔约束 */
  trigger(id, { force = false, speak = true } = {}) {
    const cfg = COCKPIT_ALERTS[id];
    if (!cfg) return false;
    const now = performance.now();
    const last = this.lastFired.get(id) || -1e9;
    if (!force && now - last < cfg.cooldown * 1000) return false;
    const rank = SEVERITY_RANK[cfg.severity] || 0;
    const activeRank = this.active ? (SEVERITY_RANK[COCKPIT_ALERTS[this.active.id]?.severity] || 0) : -1;
    // 高级别告警可直接顶掉正在显示低级告警；低级不打断高级显示
    if (this.active && activeRank > rank && this.active.until > now && !force) return false;
    this.lastFired.set(id, now);
    this.active = { id, until: now + cfg.hold * 1000 };
    this._render(cfg);
    if (speak && this.voice) {
      const globalGap = cfg.severity === 'critical' ? 2600 : 4600;
      if (force || now - this.lastSpokenAt >= globalGap) {
        this.lastSpokenAt = now;
        // 压低引擎等环境音，提高中文说明与独立英文呼号的清晰度
        this.sfx?.duck?.(cfg.severity === 'critical' ? 2.8 : 2.1);
        this.voice.sayBilingual(cfg.cn, cfg.enCall, {
          priority: cfg.severity === 'critical',
          enRepeat: cfg.enRepeat ?? 3
        });
      }
    }
    if (this.sfx && cfg.cue) {
      if (cfg.cue === 'ok') this.sfx.cue('lock');
      else this.sfx.cue(cfg.cue);
    }
    return true;
  }

  _render(cfg) {
    const el = this.hudEl;
    if (!el) return;
    el.classList.remove('hidden', 'critical', 'warning', 'caution', 'info');
    el.classList.add(cfg.severity);
    const tag = el.querySelector('.ca-tag');
    const cn = el.querySelector('.ca-cn');
    const en = el.querySelector('.ca-en');
    // 画面文案去掉与标签重复的开头，保持简洁；播报仍使用完整 cfg.cn
    const body = cfg.cn.startsWith(cfg.tag) ? cfg.cn.slice(cfg.tag.length).replace(/^[，,]\s*/, '') : cfg.cn;
    if (tag) tag.textContent = cfg.tag;
    if (cn) cn.textContent = body;
    if (en) en.textContent = cfg.enCall || '';
    el.classList.toggle('show-en', this.showEn);
  }

  /** 机体战损阶段变化：仅在阶段跃迁时播报，倒计时里程碑由 update() 负责 */
  onStage(stage) {
    if (stage === this.stageSeen) return;
    if (stage === 1) {
      this.fireMilestone = 0;
      this.trigger('smoke', { force: true });
    } else if (stage === 2) {
      this.fireMilestone = 0;
      this.trigger('fire', { force: true });
    } else if (stage === 0 && this.stageSeen >= 1) {
      this.fireMilestone = 0;
      this.trigger('repair', { force: true });
    }
    this.stageSeen = stage;
  }

  /** 最近跑道信息（每 0.25 秒重算一次，避免每帧遍历全图跑道） */
  _nearestRunway(flight, now) {
    if (now - this._rwCacheAt < 250 && this._rwCache) return this._rwCache;
    this._rwCacheAt = now;
    this._rwCache = nearestRunway(this.getAirports?.(), flight.pos.x, flight.pos.z);
    return this._rwCache;
  }

  /**
   * 每帧评估持续状态告警
   * @param {number} dt
   * @param {object} flight 飞行状态
   * @param {object} damage PlayerDamageSystem.getState()
   * @param {object} opts { flying, onStrip, groundY, groundSlope }
   */
  update(dt, flight, damage, opts = {}) {
    if (!this.hudEl || !flight || !opts.flying) {
      if (this.active && performance.now() > this.active.until) this._hide();
      return;
    }
    this.onStage(damage?.stage ?? 0);
    const now = performance.now();
    const agl = Math.max(0, flight.pos.y - (opts.groundY ?? (flight.groundY || 0)));
    const vs = flight.verticalSpeed || 0;
    const sink = -vs;
    const onStrip = !!opts.onStrip;
    const water = (opts.groundY ?? 0) < 0.6 && !onStrip;

    // 1. 起火倒计时里程碑（20 / 10 / 5 秒各播一次，不打断其他关键告警的视觉显示）
    if (damage?.stage === 2 && damage.fireTimer > 0) {
      const t = damage.fireTimer;
      if (t <= 20 && this.fireMilestone < 20) { this.fireMilestone = 20; this.trigger('fire20', { force: true }); }
      else if (t <= 10 && this.fireMilestone < 10) { this.fireMilestone = 10; this.trigger('fire10', { force: true }); }
      else if (t <= 5 && this.fireMilestone < 5) { this.fireMilestone = 5; this.trigger('fire5', { force: true }); }
    }

    // 2. 飞行危险状态（按严重度从高到低，单次触发最高优先级）
    if (flight.stall && !flight.onGround) {
      this.trigger('stall');
    } else if (flight.terrainWarn && !flight.onGround) {
      this.trigger('terrain');
    } else if (agl < 42 && sink > 5.0 && !flight.onGround && !opts.assisted) {
      this.trigger('sink');
    } else if (flight.overspeed && !flight.onGround) {
      this.trigger('overspeed');
    } else if (flight.stallMargin < 1.28 && flight.alpha > 0.14 && !flight.onGround) {
      this.trigger('nearStall');
    }

    // 3. 着陆配置与环境提示（仅在低空或进近时）
    if (!flight.onGround && agl < 160) {
      const rw = this._nearestRunway(flight, now);
      const dist = rw?.dist ?? Infinity;
      const spot = this.getLandingSpot?.();
      if (water && agl < 110) {
        this.trigger('offstrip');
      } else if (flight.gear < 0.5 && agl < 120 && flight.speed > (flight.config?.vStall || 60) * 1.2) {
        this.trigger('gear');
      } else if (!onStrip && !spot && dist > 1500 && agl < 100) {
        this.trigger('offstrip');
      }
    }
    if ((flight.fuel ?? 1) < 0.16) this.trigger('fuel');

    // 4. 到期自动收起
    if (this.active && now > this.active.until) {
      this.active = null;
      this._hide();
    }
  }

  /** 调试探针 */
  debug() {
    return {
      active: this.active?.id || null,
      lastFired: Object.fromEntries(this.lastFired),
      stageSeen: this.stageSeen
    };
  }
}
