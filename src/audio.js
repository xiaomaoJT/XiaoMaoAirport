/**
 * 程序化飞行音效引擎（Web Audio，无外部音频文件）
 *
 * 与 VoiceGuide 共用同一个 AudioContext（首次触摸时由 voice.unlock() 解锁），
 * 所有持续音在初始化时创建一次，每帧只更新参数，不产生临时节点。
 *
 * 声音分层：
 *  - 发动机低频轰鸣（双失谐振荡器 + 低通滤波，随油门/空速变化）
 *  - 喷气嘶声（带通白噪声，随油门打开）
 *  - 风噪（随空速平方增强，地面静音）
 *  - 地面滑跑/刹车摩擦声
 *  - 失速/超速/地形告警蜂鸣
 *  - 起落架、襟翼、刹车等机械动作提示音
 *  - 撞击爆炸声（低频轰 + 噪声衰减 + 高频碎裂）
 */
export class SoundEngine {
  constructor(getContext) {
    this.getContext = getContext;
    this.ctx = null;
    this.master = null;
    this.muted = false;
    this.volume = 0.8;
    this.active = false;
    this.noiseBuffer = null;
    this.nodes = null;
    this._prevThrottle = 0;
    this._spool = 0;
    this.lastCue = null;
  }

  /** 全部可用一次性音效（含调试自检） */
  static get CUE_KINDS() {
    return ['impact', 'rifle', 'alarm', 'flare', 'throw', 'molotov', 'grenade', 'warn',
      'smoke', 'fire', 'decoy', 'enemyMissile', 'enemyGun', 'jump', 'land', 'step',
      'thunder', 'board', 'ui', 'boost', 'gun', 'missile', 'flaps', 'gear', 'brake', 'lock',
      'masterWarn', 'firebell', 'stall', 'pullup'];
  }

  /** 惰性创建音频图；重复调用安全 */
  ensure() {
    if (this.ctx) {
      if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
      return this.ctx;
    }
    const ctx = this.getContext?.();
    if (!ctx) return null;
    this.ctx = ctx;

    // 2 秒白噪声，循环复用于喷气、风噪、滑跑、爆炸
    const len = Math.floor(ctx.sampleRate * 2);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    this.noiseBuffer = buf;

    const master = ctx.createGain();
    master.gain.value = this.muted ? 0 : this.volume * 0.72;
    master.connect(ctx.destination);
    this.master = master;

    // 电影级战斗音效总线：干声 + 程序化空间混响（空旷机场 / 高空回响）
    const fx = ctx.createGain();
    fx.gain.value = 1;
    fx.connect(master);
    const conv = ctx.createConvolver();
    const irLen = Math.floor(ctx.sampleRate * 1.7);
    const ir = ctx.createBuffer(2, irLen, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = ir.getChannelData(ch);
      for (let i = 0; i < irLen; i++) {
        d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / irLen, 2.6) * 0.55;
      }
    }
    conv.buffer = ir;
    const wet = ctx.createGain();
    wet.gain.value = 0.42;
    fx.connect(conv).connect(wet).connect(master);
    this.fx = fx;

    const loopNoise = () => {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      src.start();
      return src;
    };

    // 发动机：失谐锯齿 + 三角波 -> 低通
    const engFilter = ctx.createBiquadFilter();
    engFilter.type = 'lowpass';
    engFilter.frequency.value = 260;
    const engGain = ctx.createGain();
    engGain.gain.value = 0;
    engFilter.connect(engGain).connect(master);

    const osc1 = ctx.createOscillator();
    osc1.type = 'sawtooth';
    osc1.frequency.value = 42;
    osc1.connect(engFilter);
    osc1.start();

    const osc2 = ctx.createOscillator();
    osc2.type = 'triangle';
    osc2.frequency.value = 63;
    osc2.connect(engFilter);
    osc2.start();

    // 喷气嘶声
    const jetFilter = ctx.createBiquadFilter();
    jetFilter.type = 'bandpass';
    jetFilter.frequency.value = 900;
    jetFilter.Q.value = 0.6;
    const jetGain = ctx.createGain();
    jetGain.gain.value = 0;
    loopNoise().connect(jetFilter).connect(jetGain).connect(master);

    // 风噪
    const windFilter = ctx.createBiquadFilter();
    windFilter.type = 'bandpass';
    windFilter.frequency.value = 500;
    windFilter.Q.value = 0.75;
    const windGain = ctx.createGain();
    windGain.gain.value = 0;
    loopNoise().connect(windFilter).connect(windGain).connect(master);

    // 地面滑跑与摩擦
    const rollFilter = ctx.createBiquadFilter();
    rollFilter.type = 'lowpass';
    rollFilter.frequency.value = 200;
    const rollGain = ctx.createGain();
    rollGain.gain.value = 0;
    loopNoise().connect(rollFilter).connect(rollGain).connect(master);

    // 告警蜂鸣
    const warnOsc = ctx.createOscillator();
    warnOsc.type = 'square';
    warnOsc.frequency.value = 880;
    const warnGain = ctx.createGain();
    warnGain.gain.value = 0;
    warnOsc.connect(warnGain).connect(master);
    warnOsc.start();

    // 地面车辆引擎（低频锯齿 + 低通，随车速变化）
    const vehFilter = ctx.createBiquadFilter();
    vehFilter.type = 'lowpass';
    vehFilter.frequency.value = 240;
    const vehGain = ctx.createGain();
    vehGain.gain.value = 0;
    vehFilter.connect(vehGain).connect(master);
    const vehOsc = ctx.createOscillator();
    vehOsc.type = 'sawtooth';
    vehOsc.frequency.value = 54;
    vehOsc.connect(vehFilter);
    vehOsc.start();

    // 环境雨声（带通白噪声，雷雨/雨天渐入）
    const rainFilter = ctx.createBiquadFilter();
    rainFilter.type = 'bandpass';
    rainFilter.frequency.value = 2400;
    rainFilter.Q.value = 0.45;
    const rainGain = ctx.createGain();
    rainGain.gain.value = 0;
    loopNoise().connect(rainFilter).connect(rainGain).connect(master);

    this.nodes = {
      osc1, osc2, engFilter, engGain,
      jetFilter, jetGain, windFilter, windGain,
      rollFilter, rollGain, warnOsc, warnGain,
      vehOsc, vehFilter, vehGain, rainFilter, rainGain
    };
    return ctx;
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, v ?? 0.8));
    if (this.master) {
      const t = this.ctx.currentTime;
      this.master.gain.cancelScheduledValues(t);
      this.master.gain.setTargetAtTime(this.muted ? 0 : this.volume * 0.72, t, 0.05);
    }
  }

  setMuted(m) {
    this.muted = !!m;
    if (this.master) {
      const t = this.ctx.currentTime;
      this.master.gain.cancelScheduledValues(t);
      this.master.gain.setTargetAtTime(this.muted ? 0 : this.volume * 0.72, t, 0.05);
    }
  }

  /** 座舱语音告警播报期间短暂压低发动机/环境音，让中英文警报清晰可辨 */
  duck(seconds = 2.4) {
    if (!this.ctx || !this.master || this.muted) return;
    const t = this.ctx.currentTime;
    const base = this.volume * 0.72;
    this.master.gain.cancelScheduledValues(t);
    this.master.gain.setTargetAtTime(base * 0.42, t, 0.06);
    this.master.gain.setTargetAtTime(base, t + Math.max(0.6, seconds), 0.35);
  }

  start() {
    this.active = true;
    this.ensure();
    this._prevThrottle = 0;
    this._spool = 0;
  }

  /** 静音所有持续音（暂停、结算、返回机库、切后台） */
  silence() {
    this.active = false;
    if (!this.ctx || !this.nodes) return;
    const t = this.ctx.currentTime;
    for (const k of ['engGain', 'jetGain', 'windGain', 'rollGain', 'warnGain', 'vehGain', 'rainGain']) {
      this.nodes[k].gain.setTargetAtTime(0, t, 0.06);
    }
  }

  /** 地面探索/车辆驾驶的持续音：车辆引擎 + 轮胎滚动（飞行时由 update 接管） */
  updateGround(dt, g) {
    if (!this.ctx || !this.nodes || !g) return;
    const n = this.nodes, t = this.ctx.currentTime;
    const spd = Math.abs(g.speed || 0);
    const driving = !!g.driving;
    const slip = Math.max(0, Math.min(1, g.slip || 0));
    const drift = !!g.drifting ? slip : 0;
    n.vehOsc.frequency.setTargetAtTime(48 + spd * 5.2 + drift * 26, t, 0.12);
    n.vehFilter.frequency.setTargetAtTime(180 + spd * 28 + drift * 320, t, 0.14);
    n.vehGain.gain.setTargetAtTime(driving ? 0.045 + Math.min(0.08, spd * 0.004) + drift * 0.03 : 0, t, 0.12);
    // 漂移时抬高通带并加大摩擦噪声，形成持续「呲呲」胎响
    n.rollFilter.frequency.setTargetAtTime(200 + drift * 1500, t, 0.08);
    n.rollGain.gain.setTargetAtTime(driving ? Math.min(0.055, spd * 0.0035) + drift * 0.085 : 0, t, 0.08);
    n.engGain.gain.setTargetAtTime(0, t, 0.08);
    n.jetGain.gain.setTargetAtTime(0, t, 0.08);
    n.windGain.gain.setTargetAtTime(0, t, 0.08);
    n.warnGain.gain.setTargetAtTime(0, t, 0.05);
  }

  /** 天气环境音：雨/暴雨持续雨声，雷雨随机远雷；其余天气静音 */
  updateAmbient(dt, w) {
    if (!this.ctx || !this.nodes || !w) return;
    const n = this.nodes, t = this.ctx.currentTime;
    const rain = Math.max(0, Math.min(1, w.rain || 0));
    n.rainGain.gain.setTargetAtTime(rain * 0.05, t, 0.4);
    if (w.thunder) {
      this._thunderCd = (this._thunderCd || 0) - (dt || 0.016);
      if (this._thunderCd <= 0) {
        this._thunderCd = 7 + Math.random() * 11;
        this.cue('thunder');
      }
    } else {
      this._thunderCd = 3;
    }
  }

  /** 每帧按飞行状态更新音色 */
  update(dt, f) {
    if (!this.active || !f) return;
    const ctx = this.ensure();
    if (!ctx || !this.nodes) return;
    const n = this.nodes;
    const t = ctx.currentTime;

    const thr = Math.max(0, Math.min(1, f.throttle || 0));
    // 油门快速推满时触发 1.5 秒左右的发动机起旋扫频
    if (this._prevThrottle < 0.25 && thr > 0.8) this._spool = 1.0;
    this._prevThrottle = thr;
    this._spool = Math.max(0, this._spool - (dt || 0.016) * 0.7);
    const n1 = Math.min(1.25, 0.18 + 0.82 * thr + this._spool * 0.22);

    const rev = !!f.reverse;
    const f1 = rev ? 32 + 30 * n1 : 36 + 78 * n1;
    n.osc1.frequency.setTargetAtTime(f1, t, 0.12);
    n.osc2.frequency.setTargetAtTime(f1 * 1.5, t, 0.12);
    n.engFilter.frequency.setTargetAtTime(160 + 900 * n1, t, 0.15);
    n.engGain.gain.setTargetAtTime(0.03 + 0.19 * n1 * (f.onGround ? 1.05 : 0.85), t, 0.12);

    n.jetFilter.frequency.setTargetAtTime(600 + 1800 * n1, t, 0.15);
    n.jetGain.gain.setTargetAtTime(0.012 + 0.085 * n1 + (rev ? 0.06 : 0), t, 0.14);

    const spd = Math.max(0, f.speed || 0);
    const wind = f.onGround ? 0 : Math.min(0.16, (spd / 180) ** 2 * 0.14);
    n.windFilter.frequency.setTargetAtTime(300 + spd * 5, t, 0.2);
    n.windGain.gain.setTargetAtTime(wind, t, 0.2);

    const roll = f.onGround
      ? Math.min(0.09, (spd / 80) * 0.04 + (f.brakes ? 0.035 : 0) + (rev ? 0.02 : 0))
      : 0;
    n.rollGain.gain.setTargetAtTime(roll, t, 0.1);

    // 持续告警按危险类型区分音高与脉冲节奏：近地「拉起」最急，失速次之，超速最低
    const warnWanted = !f.onGround && (f.stall || f.overspeed || f.terrainWarn);
    if (warnWanted) {
      const hz = f.terrainWarn ? 1080 : f.stall ? 780 : 620;
      const speed = f.terrainWarn ? 13 : f.stall ? 8 : 4;
      const pulse = Math.sin(t * speed) > -0.25 ? 0.028 : 0.002;
      n.warnOsc.frequency.setTargetAtTime(hz, t, 0.02);
      n.warnGain.gain.setTargetAtTime(pulse, t, 0.015);
    } else {
      n.warnGain.gain.setTargetAtTime(0, t, 0.02);
    }
  }

  /** 爆炸声：超低频冲击波 + 宽频轰鸣 + 金属碎裂 + 空间回声 */
  explode(intensity = 1) {
    const ctx = this.ensure();
    if (!ctx || !this.master || this.muted) return;
    const t = ctx.currentTime;
    const v = this.volume * intensity;
    const out = this.fx || this.master;

    // 主爆轰：白噪声从明亮扫到低沉，持续 2 秒
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(2600, t);
    lp.frequency.exponentialRampToValueAtTime(80, t + 1.8);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.68 * v, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.95);
    src.connect(lp).connect(g).connect(out);
    src.start(t); src.stop(t + 2.0);

    // 冲击波次低频：双层正弦下潜，带来胸腔震动感
    for (const [f0, f1, amp, dur] of [[110, 22, 0.58, 1.35], [58, 18, 0.36, 1.7]]) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f0, t);
      osc.frequency.exponentialRampToValueAtTime(f1, t + dur);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0.0001, t);
      og.gain.exponentialRampToValueAtTime(amp * v, t + 0.018);
      og.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(og).connect(out);
      osc.start(t); osc.stop(t + dur + 0.05);
    }

    // 初始爆裂与金属碎片
    const crack = ctx.createBufferSource();
    crack.buffer = this.noiseBuffer;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 1400;
    const cg = ctx.createGain();
    cg.gain.setValueAtTime(0.26 * v, t);
    cg.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    crack.connect(hp).connect(cg).connect(out);
    crack.start(t); crack.stop(t + 0.24);
  }

  /** 导弹命中：爆轰 + 金属撕裂 + 远处余震 */
  hit() {
    this.explode(1.15);
    const ctx = this.ensure();
    if (!ctx || !this.master || this.muted) return;
    const t = ctx.currentTime;
    const out = this.fx || this.master;
    for (let k = 0; k < 3; k++) {
      const st = t + 0.03 + k * 0.045;
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(620 - k * 130, st);
      osc.frequency.exponentialRampToValueAtTime(90, st + 0.24);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.frequency.value = 1200 - k * 200; bp.Q.value = 2.4;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.12 * this.volume, st);
      g.gain.exponentialRampToValueAtTime(0.0001, st + 0.26);
      osc.connect(bp).connect(g).connect(out);
      osc.start(st); osc.stop(st + 0.28);
    }
  }

  /** 机械动作与战斗提示音：gear / flaps / brake / impact / rifle / alarm / flare / throw / molotov / grenade */
  cue(kind) {
    this.lastCue = kind;
    const ctx = this.ensure();
    if (!ctx || !this.master || this.muted) return;
    const t = ctx.currentTime;
    const out = this.fx || this.master;
    const noise = (type, f0, f1, q, gain, dur, delay = 0) => {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const f = ctx.createBiquadFilter();
      f.type = type; f.Q.value = q;
      f.frequency.setValueAtTime(f0, t + delay);
      f.frequency.exponentialRampToValueAtTime(Math.max(40, f1), t + delay + dur);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t + delay);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain * this.volume), t + delay + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + delay + dur);
      src.connect(f).connect(g).connect(out);
      src.start(t + delay); src.stop(t + delay + dur + 0.02);
    };
    const tone = (type, f0, f1, gain, dur, delay = 0) => {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.setValueAtTime(f0, t + delay);
      o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + delay + dur);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t + delay);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain * this.volume), t + delay + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + delay + dur);
      o.connect(g).connect(out);
      o.start(t + delay); o.stop(t + delay + dur + 0.02);
    };

    if (kind === 'impact') {
      // 命中但未击毁：金属被击中的「铛」+ 短促爆裂
      noise('bandpass', 2600, 700, 2.2, 0.16, 0.09);
      tone('triangle', 520, 130, 0.1, 0.1);
      return;
    }
    if (kind === 'rifle') {
      // 单发步枪：枪口爆裂 + 低频后坐
      noise('bandpass', 2400, 420, 0.8, 0.24, 0.1);
      tone('sine', 190, 52, 0.16, 0.09);
      return;
    }
    if (kind === 'alarm') {
      // 导弹来袭告警：急促双音「滴嘟」
      for (let k = 0; k < 2; k++) tone('square', k ? 660 : 940, k ? 660 : 940, 0.06, 0.11, k * 0.13);
      return;
    }
    if (kind === 'masterWarn') {
      // 主警戒：经典「叮—咚」双音提示
      for (let k = 0; k < 2; k++) {
        tone('triangle', k ? 620 : 880, k ? 620 : 880, 0.16, 0.18, k * 0.18);
      }
      return;
    }
    if (kind === 'firebell') {
      // 机舱火警铃：连续高频金属铃
      for (let k = 0; k < 5; k++) {
        tone('triangle', 1240, 1180, 0.145, 0.13, k * 0.16);
        tone('sine', 2480, 2360, 0.055, 0.11, k * 0.16);
      }
      return;
    }
    if (kind === 'stall') {
      // 失速抖振杆告警喇叭：两段断续低频蜂鸣
      tone('sawtooth', 720, 690, 0.095, 0.22);
      tone('sawtooth', 720, 690, 0.095, 0.22, 0.30);
      return;
    }
    if (kind === 'pullup') {
      // 近地拉起：两声上扬「呜—呜」
      for (let k = 0; k < 2; k++) {
        tone('sawtooth', 420, 880, 0.11, 0.24, k * 0.30);
      }
      return;
    }
    if (kind === 'flare') {
      // 干扰弹：爆闪「噗」+ 高频火花嘶嘶
      noise('highpass', 2200, 4200, 0.6, 0.18, 0.32);
      noise('bandpass', 5200, 2600, 1.4, 0.1, 0.5, 0.04);
      return;
    }
    if (kind === 'throw') {
      // 投掷破空
      noise('bandpass', 320, 1500, 1.2, 0.14, 0.26);
      return;
    }
    if (kind === 'molotov') {
      // 燃烧瓶：玻璃碎裂 + 火焰轰燃
      noise('highpass', 3200, 5200, 0.8, 0.2, 0.12);
      noise('lowpass', 900, 160, 0.7, 0.22, 0.9, 0.05);
      tone('sine', 140, 46, 0.16, 0.3, 0.04);
      return;
    }
    if (kind === 'grenade') {
      this.explode(0.8);
      return;
    }
    if (kind === 'warn') {
      // 敌机接近提示：短促低鸣
      tone('sine', 520, 380, 0.07, 0.2);
      return;
    }
    if (kind === 'lock') {
      // 目标进入射程：三连上行雷达锁定音 + 明亮确认和弦，远距离也听得清
      tone('sine', 760, 1020, 0.085, 0.08);
      tone('sine', 1020, 1380, 0.09, 0.09, 0.09);
      tone('sine', 1380, 1860, 0.095, 0.11, 0.18);
      tone('triangle', 1320, 1760, 0.045, 0.22, 0.2);
      return;
    }
    if (kind === 'smoke') {
      // 一阶段命中：钝击 + 漏气嘶嘶（明显区别于击毁爆炸）
      noise('bandpass', 1500, 420, 1.5, 0.14, 0.12);
      tone('triangle', 320, 110, 0.09, 0.12);
      noise('highpass', 1800, 3200, 0.7, 0.07, 0.45, 0.04);
      return;
    }
    if (kind === 'fire') {
      // 二阶段命中：金属穿刺 + 火焰轰燃
      noise('bandpass', 2800, 600, 1.8, 0.18, 0.1);
      noise('lowpass', 1200, 180, 0.6, 0.2, 0.62, 0.03);
      tone('sine', 210, 60, 0.12, 0.26, 0.02);
      return;
    }
    if (kind === 'decoy') {
      // 干扰弹诱骗成功：双音上行确认
      tone('triangle', 620, 880, 0.08, 0.12);
      tone('triangle', 940, 1320, 0.07, 0.16, 0.09);
      return;
    }
    if (kind === 'enemyMissile') {
      // 敌方导弹点火：远处闷响 + 尾焰扫频（比我方发射更沉、更远）
      tone('sine', 96, 32, 0.16, 0.34);
      noise('bandpass', 1600, 320, 1.0, 0.11, 0.55);
      tone('sawtooth', 820, 210, 0.045, 0.5);
      return;
    }
    if (kind === 'enemyGun') {
      // 敌机机炮：两连发远距炮声（与地面步枪区分）
      for (let k = 0; k < 2; k++) {
        const d = k * 0.07;
        noise('bandpass', 1700, 300, 0.9, 0.13, 0.09, d);
        tone('sine', 125, 42, 0.1, 0.08, d);
      }
      return;
    }
    if (kind === 'jump') {
      // 起跳：短促上扬破空 + 脚掌蹬地
      noise('lowpass', 700, 220, 0.8, 0.06, 0.09);
      tone('sine', 220, 420, 0.05, 0.14);
      return;
    }
    if (kind === 'land') {
      // 落地：鞋底闷响
      noise('lowpass', 900, 150, 0.8, 0.1, 0.12);
      tone('sine', 130, 48, 0.07, 0.1);
      return;
    }
    if (kind === 'step') {
      // 脚步：低沉短噪声
      noise('lowpass', 520, 160, 0.9, 0.042, 0.065);
      return;
    }
    if (kind === 'thunder') {
      // 远雷：低频滚动 + 延迟噼啪
      noise('lowpass', 420, 60, 0.7, 0.24, 1.9);
      tone('sine', 62, 26, 0.16, 1.6);
      noise('bandpass', 1800, 400, 0.8, 0.08, 0.45, 0.24);
      return;
    }
    if (kind === 'board') {
      // 上下车 / 登机：舱门锁扣 + 轻提示
      noise('bandpass', 1100, 380, 2.0, 0.1, 0.09);
      tone('triangle', 480, 660, 0.05, 0.11, 0.06);
      return;
    }
    if (kind === 'ui') {
      // 轻量界面切换反馈
      tone('sine', 720, 960, 0.035, 0.06);
      return;
    }

    if (kind === 'driftStart') {
      // 起漂呲胎：短促高频摩擦 + 轻微甩尾闷响
      noise('bandpass', 1400, 2900, 1.4, 0.11, 0.22);
      tone('triangle', 210, 120, 0.045, 0.14);
      return;
    }
    if (kind === 'miniBoost') {
      // 出弯小喷 / 双喷：短促点火「嘭」+ 明亮气流扫频
      tone('sine', 180, 62, 0.13, 0.28);
      noise('highpass', 1200, 3400, 0.7, 0.13, 0.32);
      tone('triangle', 480, 960, 0.04, 0.16, 0.02);
      return;
    }

    if (kind === 'boost') {
      // 加力点火：低频轰鸣抬升 + 气流呼啸
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(70, t);
      osc.frequency.exponentialRampToValueAtTime(220, t + 0.65);
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass'; lp.frequency.value = 620;
      const og = ctx.createGain();
      og.gain.setValueAtTime(0.0001, t);
      og.gain.exponentialRampToValueAtTime(0.12 * this.volume, t + 0.08);
      og.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
      osc.connect(lp).connect(og).connect(this.master);
      osc.start(t); osc.stop(t + 0.92);
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.Q.value = 0.9;
      bp.frequency.setValueAtTime(400, t);
      bp.frequency.exponentialRampToValueAtTime(2200, t + 0.7);
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.0001, t);
      ng.gain.exponentialRampToValueAtTime(0.075 * this.volume, t + 0.12);
      ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.95);
      src.connect(bp).connect(ng).connect(this.master);
      src.start(t); src.stop(t + 0.98);
      return;
    }

    if (kind === 'gun') {
      // 机炮扫射：4 连发低频炮口冲击 + 破空脆响 + 金属弹壳 + 空间回声
      for (let k = 0; k < 4; k++) {
        const st = t + k * 0.05;
        const src = ctx.createBufferSource();
        src.buffer = this.noiseBuffer;
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass'; bp.Q.value = 0.8;
        bp.frequency.setValueAtTime(2100, st);
        bp.frequency.exponentialRampToValueAtTime(260, st + 0.11);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.22 * this.volume, st);
        g.gain.exponentialRampToValueAtTime(0.0001, st + 0.125);
        src.connect(bp).connect(g).connect(out);
        src.start(st); src.stop(st + 0.13);

        const punch = ctx.createOscillator();
        punch.type = 'sine';
        punch.frequency.setValueAtTime(150, st);
        punch.frequency.exponentialRampToValueAtTime(42, st + 0.09);
        const pg = ctx.createGain();
        pg.gain.setValueAtTime(0.18 * this.volume, st);
        pg.gain.exponentialRampToValueAtTime(0.0001, st + 0.1);
        punch.connect(pg).connect(out);
        punch.start(st); punch.stop(st + 0.11);

        const clink = ctx.createOscillator();
        clink.type = 'square';
        clink.frequency.setValueAtTime(2400 + k * 90, st + 0.02);
        clink.frequency.exponentialRampToValueAtTime(980, st + 0.08);
        const cg = ctx.createGain();
        cg.gain.setValueAtTime(0.028 * this.volume, st + 0.02);
        cg.gain.exponentialRampToValueAtTime(0.0001, st + 0.085);
        clink.connect(cg).connect(out);
        clink.start(st + 0.02); clink.stop(st + 0.09);
      }
      return;
    }

    if (kind === 'missile') {
      // 导弹点火：发射筒闷响 + 火箭推背轰鸣 + 尾啸扫频 + 气流撕裂
      const thump = ctx.createOscillator();
      thump.type = 'sine';
      thump.frequency.setValueAtTime(130, t);
      thump.frequency.exponentialRampToValueAtTime(30, t + 0.42);
      const tg = ctx.createGain();
      tg.gain.setValueAtTime(0.34 * this.volume, t);
      tg.gain.exponentialRampToValueAtTime(0.0001, t + 0.45);
      thump.connect(tg).connect(out);
      thump.start(t); thump.stop(t + 0.48);

      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(1450, t + 0.02);
      osc.frequency.exponentialRampToValueAtTime(240, t + 0.95);
      const of = ctx.createBiquadFilter();
      of.type = 'bandpass'; of.frequency.value = 1100; of.Q.value = 2.2;
      const og = ctx.createGain();
      og.gain.setValueAtTime(0.0001, t);
      og.gain.exponentialRampToValueAtTime(0.14 * this.volume, t + 0.06);
      og.gain.exponentialRampToValueAtTime(0.0001, t + 1.0);
      osc.connect(of).connect(og).connect(out);
      osc.start(t); osc.stop(t + 1.02);

      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.Q.value = 0.7;
      bp.frequency.setValueAtTime(3200, t);
      bp.frequency.exponentialRampToValueAtTime(480, t + 0.85);
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.0001, t);
      ng.gain.exponentialRampToValueAtTime(0.26 * this.volume, t + 0.03);
      ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.92);
      src.connect(bp).connect(ng).connect(out);
      src.start(t); src.stop(t + 0.95);
      return;
    }

    if (kind === 'flaps') {
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(140, t);
      osc.frequency.linearRampToValueAtTime(112, t + 0.32);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0.0001, t);
      og.gain.exponentialRampToValueAtTime(0.045 * this.volume, t + 0.02);
      og.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
      osc.connect(og).connect(this.master);
      osc.start(t);
      osc.stop(t + 0.37);
      return;
    }

    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filt = ctx.createBiquadFilter();
    const g = ctx.createGain();
    src.connect(filt).connect(g).connect(this.master);

    if (kind === 'gear') {
      filt.type = 'bandpass';
      filt.frequency.setValueAtTime(900, t);
      filt.frequency.exponentialRampToValueAtTime(2600, t + 0.4);
      filt.Q.value = 2.0;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.09 * this.volume, t + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.48);
      src.start(t);
      src.stop(t + 0.5);
    } else {
      filt.type = 'highpass';
      filt.frequency.value = 1800;
      g.gain.setValueAtTime(0.06 * this.volume, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      src.start(t);
      src.stop(t + 0.24);
    }
  }
}
