export class VoiceGuide {
  constructor() {
    this.enabled = 'speechSynthesis' in window;
    this.muted = false;
    this.volume = 0.8;
    this.rate = 1.18;
    this.pitch = 0.96;
    this.lastText = '';
    this.lastTime = 0;
    this.minGap = 1500;   // 两次发声最短间隔，避免连串提示打断与反复播报
    this.subtitleEl = document.getElementById('guide-text');
    this.subtitleHost = document.getElementById('hud-top-center');
    this.subtitleTimer = null;
    this.audioCtx = null;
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
    if (text === this.lastText && now - this.lastTime < 4000) return;
    if (!priority && now - this.lastTime < this.minGap) {
      this.subtitle(text);
      return;
    }
    this.lastText = text;
    this.lastTime = now;
    this.subtitle(text);
    if (subtitleOnly || !this.enabled || this.muted || this.volume <= 0) return;
    try {
      // 每次新播报先取消旧队列，避免多条提示叠加造成误听
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'zh-CN';
      u.rate = this.rate;
      u.pitch = this.pitch;
      u.volume = Math.min(1, this.volume);
      const voices = speechSynthesis.getVoices();
      const zh = voices.find(v => /zh[-_]?CN/i.test(v.lang) &&
        /Ting[- ]?Ting|Yunxi|Yunyang|Xiaoxiao|Google 普通话|Huihui|Yaoyao/i.test(v.name))
        || voices.find(v => /zh[-_]?CN/i.test(v.lang))
        || voices.find(v => /^zh/i.test(v.lang));
      if (zh) u.voice = zh;
      speechSynthesis.speak(u);
    } catch (_) { /* 仅显示字幕 */ }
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
    if (this.enabled) speechSynthesis.cancel();
  }
}
