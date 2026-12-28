import { VOICE_CLIPS } from './voice-clips.js';

/**
 * 语音播报音色库：
 *  - Kokoro 神经语音：中文离线预生成 MP3，音色自然亲切，不依赖系统 TTS
 *  - 系统音色：按性别/自然度偏好自动挑选，也支持直接指定设备内置中文音色
 * 所有播报同时带字幕，无音频或静音时仅显示字幕。
 */
export const VOICE_PRESETS = [
  { id: 'kokoro-xiaoxiao', name: '晓晓', sub: 'Kokoro 神经语音 · 亲切女声（默认）', icon: '👩‍✈️', engine: 'kokoro', color: '#4ef2a8' },
  { id: 'kokoro-xiaoyi', name: '晓伊', sub: 'Kokoro 神经语音 · 活泼女声', icon: '✨', engine: 'kokoro', color: '#ffd166' },
  { id: 'kokoro-yunyang', name: '云扬', sub: 'Kokoro 神经语音 · 沉稳男声', icon: '👨‍✈️', engine: 'kokoro', color: '#74c0fc' },
  { id: 'kokoro-yunxi', name: '云希', sub: 'Kokoro 神经语音 · 清朗男声', icon: '🎙', engine: 'kokoro', color: '#ffa94d' },
  { id: 'sys-natural', name: '系统自然女声', sub: '设备内置 · 自动优选自然音色', icon: '🔊', engine: 'sys', prefer: 'female', rate: 1.08, pitch: 1.04 },
  { id: 'sys-calm', name: '系统沉稳男声', sub: '设备内置 · 低沉机长播报', icon: '🎚', engine: 'sys', prefer: 'male', rate: 1.04, pitch: 0.88 }
];

export const VOICE_SAMPLE = '准备起飞，祝你飞行愉快';

export class VoiceGuide {
  constructor() {
    this.enabled = 'speechSynthesis' in window;
    this.muted = false;
    this.volume = 0.8;
    this.rate = 1.18;
    this.pitch = 0.96;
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
    if (this.enabled && speechSynthesis.onvoiceschanged !== undefined) {
      speechSynthesis.onvoiceschanged = () => this._refreshVoices();
    }
  }

  /** 系统已安装的中文音色（供两个「系统」预设自动挑选） */
  systemVoices() {
    if (!this.enabled) return [];
    try {
      return speechSynthesis.getVoices().filter(v => /^zh/i.test(v.lang || ''));
    } catch (_) { return []; }
  }

  /** 音色选项：固定保留前 6 个（4 个 Kokoro 神经音色 + 2 个系统优选） */
  listOptions() {
    return VOICE_PRESETS.slice(0, 6);
  }

  setVoice(id) {
    const opt = this.listOptions().find(o => o.id === id);
    this.voiceId = opt ? opt.id : VOICE_PRESETS[0].id;
    this.preset = opt || VOICE_PRESETS[0];
    this.rate = this.preset.rate ?? 1.08;
    this.pitch = this.preset.pitch ?? 1.0;
    this.stop();
    return this.voiceId;
  }

  _refreshVoices() {
    const opt = this.listOptions().find(o => o.id === this.voiceId);
    if (opt) this.preset = opt;
  }

  unlock() {
    try {
      if (!this.audioCtx) this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (this.audioCtx.state === 'suspended') this.audioCtx.resume();
      if (this.enabled) {
        const u = new SpeechSynthesisUtterance('');
        u.lang = 'zh-CN';
        speechSynthesis.speak(u);
      }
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
    const clip = this.preset?.engine === 'kokoro' ? VOICE_CLIPS[this.voiceId]?.[text] : null;
    if (clip) {
      this._playClip(clip, text);
    } else {
      this._speakSystem(text);
    }
  }

  /**
   * 驾驶舱中英文双语播报：Kokoro 音色直接播放预生成的「中文 + 英文」双语片段，
   * 系统音色回退为连续朗读中英文；ATC 字幕只显示精简中文，避免顶栏拥挤。
   */
  sayBilingual(cn, en, { force = false, priority = false } = {}) {
    if (!cn) return;
    const now = performance.now();
    if (!force && cn === this.lastText && now - this.lastTime < 4000) return;
    this.lastText = cn;
    this.lastTime = now;
    this.subtitle(cn);
    if (this.muted || this.volume <= 0) return;
    const clip = this.preset?.engine === 'kokoro' ? VOICE_CLIPS[this.voiceId]?.[cn] : null;
    if (clip) {
      this._playClip(clip, cn);
    } else {
      this._speakSystem(en ? `${cn}。${en}` : cn);
    }
  }

  /** 试听指定音色（不改变当前生效音色，除非传入 commit=true） */
  preview(id, commit = false) {
    const opt = this.listOptions().find(o => o.id === id);
    if (!opt) return;
    const prev = this.voiceId;
    this.setVoice(id);
    const clip = opt.engine === 'kokoro' ? VOICE_CLIPS[id]?.[VOICE_SAMPLE] : null;
    if (clip) this._playClip(clip, VOICE_SAMPLE);
    else this._speakSystem(VOICE_SAMPLE);
    if (!commit) {
      // 试听结束后恢复原音色，避免按钮误切换
      setTimeout(() => { if (this.voiceId === id) this.setVoice(prev); }, 3200);
    }
  }

  _playClip(url, text) {
    try {
      this.stop();
      const a = new Audio(url);
      a.volume = Math.min(1, this.volume);
      this._audio = a;
      a.play().catch(() => this._speakSystem(text));
    } catch (_) {
      this._speakSystem(text);
    }
  }

  _speakSystem(text) {
    if (!this.enabled) return;
    try {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'zh-CN';
      u.rate = this.rate;
      u.pitch = this.pitch;
      u.volume = Math.min(1, this.volume);
      const voices = this.systemVoices();
      const preferred = this.preset?.voiceURI
        ? voices.find(v => (v.voiceURI || v.name) === this.preset.voiceURI)
        : this._pickZhVoice(voices);
      if (preferred) u.voice = preferred;
      speechSynthesis.speak(u);
    } catch (_) { /* 仅显示字幕 */ }
  }

  _pickZhVoice(voices) {
    const cn = voices.filter(v => /zh[-_]?CN/i.test(v.lang || ''));
    const pool = cn.length ? cn : voices;
    if (!pool.length) return null;
    const female = /Xiaoxiao|晓晓|Xiaoyi|晓伊|Meijia|美佳|Google 普通话|Ting[- ]?Ting|婷婷|Huihui|Yaoyao|Online \(Natural\)/i;
    const male = /Yunyang|云扬|Yunxi|云希|Yunjian|云健|Sinji|Daniel|Kangkang|Online \(Natural\)/i;
    const prefer = this.preset?.prefer;
    if (prefer === 'male') {
      return pool.find(v => /Yunyang|云扬|Yunxi|云希|Sinji|Daniel|Kangkang/i.test(v.name))
        || pool.find(v => male.test(v.name)) || pool.find(v => /male|男/i.test(v.name)) || pool[0];
    }
    // 优先自然/在线神经音色，避免老式 Tingting 的机械感
    return pool.find(v => /Online \(Natural\)|Xiaoxiao|晓晓|Meijia|美佳|Google 普通话/i.test(v.name))
      || pool.find(v => female.test(v.name)) || pool[0];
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
    if (this._audio) {
      try { this._audio.pause(); } catch (_) {}
      this._audio = null;
    }
    if (this.enabled) speechSynthesis.cancel();
  }
}
