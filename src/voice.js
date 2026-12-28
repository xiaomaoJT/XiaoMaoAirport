import { VOICE_CLIPS } from './voice-clips.js';

/**
 * 语音播报音色库（全量 Kokoro 神经语音，零系统 TTS）：
 *  - 6 个中文神经音色均由 Kokoro-82M v1.0 离线预生成 MP3，按需加载
 *  - 预生成表未覆盖的动态文案自动拆分为「Prefix + 名称」片段顺序播放，
 *    仍由同一 Kokoro 音色发声；最后兜底也是 Kokoro 通用短句，绝不回退到浏览器系统音色
 *  - 座舱中英文双语告警使用更高响度，并短暂压低引擎环境音
 *  - 所有播报同时带字幕，无音频或静音时仅显示字幕
 */
export const VOICE_PRESETS = [
  { id: 'kokoro-xiaoxiao', name: '晓晓', sub: 'Kokoro 神经语音 · 亲切女声（默认）', icon: '👩‍✈️', engine: 'kokoro', color: '#4ef2a8' },
  { id: 'kokoro-xiaoyi', name: '晓伊', sub: 'Kokoro 神经语音 · 活泼女声', icon: '✨', engine: 'kokoro', color: '#ffd166' },
  { id: 'kokoro-yunyang', name: '云扬', sub: 'Kokoro 神经语音 · 沉稳男声', icon: '👨‍✈️', engine: 'kokoro', color: '#74c0fc' },
  { id: 'kokoro-yunxi', name: '云希', sub: 'Kokoro 神经语音 · 清朗男声', icon: '🎙', engine: 'kokoro', color: '#ffa94d' },
  { id: 'kokoro-xiaoni', name: '晓妮', sub: 'Kokoro 神经语音 · 温柔女声', icon: '🌸', engine: 'kokoro', color: '#ffa8d6' },
  { id: 'kokoro-yunjian', name: '云健', sub: 'Kokoro 神经语音 · 浑厚男声', icon: '🎧', engine: 'kokoro', color: '#a5d8ff' }
];

export const VOICE_SAMPLE = '准备起飞，祝你飞行愉快';
const GENERIC_FALLBACK = '收到，请保持注意';
const COMPOSE_PREFIXES = [
  '击落', '导弹击毁', '手榴弹击毁', '燃烧瓶击毁', '车载机枪击毁', '攻击击毁',
  '撞上', '登上', '获得徽章', '前往'
];

export class VoiceGuide {
  constructor() {
    this.enabled = true;
    this.muted = false;
    this.volume = 0.8;
    this.rate = 1.08;
    this.pitch = 1.0;
    this.voiceId = 'kokoro-xiaoxiao';
    this.preset = VOICE_PRESETS[0];
    this.lastText = '';
    this.lastTime = 0;
    this.minGap = 1500;   // 两次发声最短间隔，避免连串提示打断与反复播报
    this.subtitleEl = document.getElementById('guide-text');
    this.subtitleHost = document.getElementById('hud-top-center');
    this.subtitleTimer = null;
    this.audioCtx = null;
    this._audio = null;
    this._seq = 0;        // 顺序播放令牌，stop() 时递增使旧回调失效
  }

  /** 音色选项：固定保留前 6 个，全部为 Kokoro 神经语音 */
  listOptions() {
    return VOICE_PRESETS.slice(0, 6);
  }

  setVoice(id) {
    const opt = this.listOptions().find(o => o.id === id);
    this.voiceId = opt ? opt.id : VOICE_PRESETS[0].id;
    this.preset = opt || VOICE_PRESETS[0];
    this.stop();
    return this.voiceId;
  }

  unlock() {
    try {
      if (!this.audioCtx) this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (this.audioCtx.state === 'suspended') this.audioCtx.resume();
    } catch (_) { /* 忽略不支持的环境 */ }
  }

  /** 仅显示字幕，不发声（用于高频按钮反馈，避免误播报与刷屏） */
  subtitle(text) {
    if (this.subtitleEl) this.subtitleEl.textContent = text;
    if (this.subtitleHost) {
      this.subtitleHost.classList.add('live');
      clearTimeout(this.subtitleTimer);
      this.subtitleTimer = setTimeout(() => this.subtitleHost.classList.remove('live'), 4800);
    }
  }

  say(text, { force = false, priority = false, subtitleOnly = false } = {}) {
    if (!text) return;
    const now = performance.now();
    // 相同文案 4 秒内不重复；不同文案也受最短间隔约束，只保留字幕
    if (!force && text === this.lastText && now - this.lastTime < 4000) return;
    if (!force && !priority && now - this.lastTime < this.minGap) {
      this.subtitle(text);
      return;
    }
    this.lastText = text;
    this.lastTime = now;
    this.subtitle(text);
    if (subtitleOnly || this.muted || this.volume <= 0) return;
    this._playText(text, { boost: false });
  }

  /**
   * 驾驶舱中英文双语播报：Kokoro 音色播放预生成的「中文 + 英文」双语片段，
   * 使用更高音量并让音效引擎短暂压低环境音，确保机体警报清晰可辨。
   */
  sayBilingual(cn, en, { force = false, priority = false } = {}) {
    if (!cn) return;
    const now = performance.now();
    if (!force && cn === this.lastText && now - this.lastTime < 4000) return;
    this.lastText = cn;
    this.lastTime = now;
    this.subtitle(cn);
    if (this.muted || this.volume <= 0) return;
    this._playText(cn, { boost: true });
  }

  /** 试听指定音色（不改变当前生效音色，除非传入 commit=true） */
  preview(id, commit = false) {
    const opt = this.listOptions().find(o => o.id === id);
    if (!opt) return;
    const prev = this.voiceId;
    this.setVoice(id);
    this._playText(VOICE_SAMPLE, { boost: false });
    if (!commit) {
      // 试听结束后恢复原音色，避免按钮误切换
      setTimeout(() => { if (this.voiceId === id) this.setVoice(prev); }, 3200);
    }
  }

  /** 将任意文案解析为当前 Kokoro 音色的一个或多个音频片段（无系统 TTS 回退） */
  _resolveClips(text, map) {
    const t = String(text || '').trim();
    if (!t) return [];
    if (map[t]) return [map[t]];
    const parts = t.split(/[，,]/).map(s => s.trim()).filter(Boolean);
    if (parts.length > 1) {
      const out = [];
      for (const p of parts) {
        const sub = this._resolveClips(p, map);
        if (!sub.length) return [];
        out.push(...sub);
      }
      return out;
    }
    for (const prefix of COMPOSE_PREFIXES) {
      if (t.startsWith(prefix) && t.length > prefix.length) {
        const rest = t.slice(prefix.length).trim();
        if (map[prefix] && map[rest]) return [map[prefix], map[rest]];
      }
    }
    return [];
  }

  _playText(text, { boost = false } = {}) {
    const map = VOICE_CLIPS[this.voiceId] || VOICE_CLIPS[VOICE_PRESETS[0].id];
    let clips = this._resolveClips(text, map);
    if (!clips.length && map[GENERIC_FALLBACK]) clips = [map[GENERIC_FALLBACK]];
    if (!clips.length) return;
    this._playClips(clips, boost);
  }

  _playClips(urls, boost = false) {
    this.stop();
    const seq = ++this._seq;
    // 座舱警报提高响度（最高 1.0），普通播报沿用用户音量
    const vol = boost ? Math.min(1, this.volume * 1.5 + 0.15) : Math.min(1, this.volume);
    const next = (i) => {
      if (seq !== this._seq || i >= urls.length) return;
      const a = new Audio(urls[i]);
      a.volume = vol;
      this._audio = a;
      a.onended = () => { if (seq === this._seq) next(i + 1); };
      a.play().catch(() => { if (seq === this._seq) next(i + 1); });
    };
    next(0);
  }

  chime(kind = 'ok') {
    if (this.muted || !this.audioCtx) return;
    try {
      const ctx = this.audioCtx;
      const notes = kind === 'ok' ? [660, 880] : kind === 'warn' ? [440, 370] : [523, 659, 784];
      notes.forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const t = ctx.currentTime + i * 0.11;
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(0.12 * this.volume, t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
        osc.connect(gain).connect(ctx.destination);
        osc.start(t);
        osc.stop(t + 0.24);
      });
    } catch (_) { /* 忽略 */ }
  }

  stop() {
    this._seq++;
    if (this._audio) {
      try { this._audio.pause(); } catch (_) {}
      this._audio = null;
    }
  }

  /** 调试探针：返回某文案将播放的 Kokoro 片段 */
  debugResolve(text) {
    const map = VOICE_CLIPS[this.voiceId] || VOICE_CLIPS[VOICE_PRESETS[0].id];
    return this._resolveClips(text, map);
  }
}
