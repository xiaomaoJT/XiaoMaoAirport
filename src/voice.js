export class VoiceGuide {
  constructor() {
    this.enabled = 'speechSynthesis' in window;
    this.muted = false;
    this.volume = 0.8;
    this.lastText = '';
    this.lastTime = 0;
    this.subtitleEl = document.getElementById('guide-text');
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

  say(text, { force = false, priority = false } = {}) {
    if (!text) return;
    const now = performance.now();
    if (!force && text === this.lastText && now - this.lastTime < 3500) return;
    this.lastText = text;
    this.lastTime = now;
    if (this.subtitleEl) this.subtitleEl.textContent = text;
    if (!this.enabled || this.muted || this.volume <= 0) return;
    try {
      if (priority) speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'zh-CN';
      u.rate = 0.98;
      u.pitch = 1.06;
      u.volume = this.volume;
      const voices = speechSynthesis.getVoices();
      const zh = voices.find(v => /zh[-_]?CN/i.test(v.lang)) || voices.find(v => /^zh/i.test(v.lang));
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
