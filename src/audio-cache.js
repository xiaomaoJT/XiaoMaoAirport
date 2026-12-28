/**
 * 移动端语音音频缓存与预热池
 *
 * 手机（尤其 iOS Safari / 微信 WebView）上反复 new Audio(url).play() 会重新请求、
 * 重新解码；复用同一个 Audio 元素连播又会因 seek 回零触发重新缓冲，导致
 * 多片段串联与英文三连播之间出现明显空白段。
 *
 * 主路径使用 Web Audio 预解码 AudioBuffer：
 *  - 起飞手势后一次性 fetch + decodeAudioData 预热常用告警与英文呼号
 *  - 每次播放创建轻量 BufferSource，零网络、零 seek、可任意并发与连播
 *  - 与 SoundEngine 共用同一个已解锁的 AudioContext，切后台返回统一 resume
 *
 * 回退路径使用强引用 HTMLAudioElement 缓存池（含双元素轮播），
 * 适用于 AudioContext 不可用或解码失败的环境。
 */
const MAX_CACHE = 120;

export class AudioCache {
  constructor() {
    this.ctx = null;
    this.buffers = new Map();     // url -> AudioBuffer
    this.loading = new Map();     // url -> Promise<AudioBuffer|null>
    this.map = new Map();         // url -> { audio, lastUsed }（回退池）
    this.pool = new Map();        // url -> Audio[]（回退池双元素）
    this.active = new Set();      // 正在播放的 BufferSource / Audio
    this._lastPlayed = new WeakMap();
    this._onEnd = new WeakMap();
    this._unlock = null;
    this._playSeq = 0;            // 停止时递增，取消尚未启动的等待播放
  }

  setUnlockHandler(fn) {
    this._unlock = fn;
  }

  attachContext(ctx) {
    this.ctx = ctx || null;
  }

  /** 预解码单个 URL 的 AudioBuffer；失败返回 null */
  async loadBuffer(url) {
    if (!url || !this.ctx) return null;
    if (this.buffers.has(url)) return this.buffers.get(url);
    if (this.loading.has(url)) return this.loading.get(url);
    const p = (async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) return null;
        const ab = await res.arrayBuffer();
        const buf = await this.ctx.decodeAudioData(ab);
        this.buffers.set(url, buf);
        return buf;
      } catch (_) {
        return null;
      } finally {
        this.loading.delete(url);
      }
    })();
    this.loading.set(url, p);
    return p;
  }

  /** 有限并发预热一批音频（Web Audio 预解码优先，失败时回退 HTMLAudio） */
  prewarm(urls, concurrency = 4, double = false) {
    const list = [...new Set((urls || []).filter(Boolean))];
    let i = 0;
    const worker = async () => {
      while (i < list.length) {
        const url = list[i++];
        if (!this.ctx) {
          this._prewarmHtml(url, double);
          continue;
        }
        const buf = await this.loadBuffer(url);
        if (!buf) this._prewarmHtml(url, double);
      }
    };
    const n = Math.min(concurrency, list.length);
    for (let k = 0; k < n; k++) worker();
  }

  _prewarmHtml(url, double) {
    const audios = double ? (this.ensureDouble(url), this.pool.get(url)) : [this.get(url)];
    for (const audio of audios) {
      if (audio.readyState >= 2) continue;
      try { audio.load(); } catch (_) {}
      audio.addEventListener('loadeddata', () => {}, { once: true });
    }
  }

  /* ---------- HTMLAudio 回退池 ---------- */

  _create(url) {
    const audio = new Audio();
    audio.preload = 'auto';
    audio.src = url;
    try { audio.load(); } catch (_) {}
    return audio;
  }

  get(url) {
    if (!url) return null;
    let entry = this.map.get(url);
    if (!entry) {
      const audio = this._create(url);
      entry = { audio, lastUsed: performance.now() };
      this.map.set(url, entry);
      this.pool.set(url, [audio]);
      this._trim();
    }
    entry.lastUsed = performance.now();
    return entry.audio;
  }

  ensureDouble(url) {
    const first = this.get(url);
    const list = this.pool.get(url);
    if (list.length < 2) list.push(this._create(url));
    return first;
  }

  acquire(url) {
    const list = this.pool.get(url);
    if (!list) return this.get(url);
    let best = null, bestAt = Infinity;
    for (const a of list) {
      if (this.active.has(a) || a.readyState < 2) continue;
      const at = this._lastPlayed.get(a) || 0;
      if (at < bestAt) { best = a; bestAt = at; }
    }
    return best || list[0];
  }

  _trim() {
    while (this.map.size > MAX_CACHE) {
      let victim = null;
      for (const [url, entry] of this.map) {
        if ([...(this.pool.get(url) || [])].some(a => this.active.has(a))) continue;
        if (!victim || entry.lastUsed < victim.entry.lastUsed) victim = { url, entry };
      }
      if (!victim) break;
      for (const a of this.pool.get(victim.url) || []) {
        this._clear(a);
        a.removeAttribute('src');
        try { a.load(); } catch (_) {}
      }
      this.pool.delete(victim.url);
      this.map.delete(victim.url);
    }
  }

  _clear(node) {
    const fn = this._onEnd.get(node);
    if (fn) {
      if (node instanceof Audio) node.removeEventListener('ended', fn);
      else node.onended = null;
      this._onEnd.delete(node);
    }
  }

  /**
   * 停止指定音频并清理其回调（不影响缓存）
   * 注意：这里不递增全局 _playSeq，否则中文声道 stop() 会连带取消英文告警声道
   * 正在等待解码/恢复的 play()，破坏双声道独立性。全局取消仅用于 stopAll()。
   */
  stop(node) {
    if (!node) return;
    this._clear(node);
    try {
      if (node instanceof Audio) node.pause();
      else node.stop();
    } catch (_) {}
    this.active.delete(node);
  }

  /** 停止所有正在播放的音频，保留已解码缓存 */
  stopAll() {
    this._playSeq++;
    for (const node of [...this.active]) this.stop(node);
  }

  /**
   * 播放缓存音频；返回 Promise<boolean> 表示是否成功启动播放。
   * 优先 Web Audio BufferSource（零延迟、可并发重播），否则回退 HTMLAudio。
   */
  async play(url, volume = 1, { audio = null, onNode = null, onEnded = null, retry = true } = {}) {
    const token = this._playSeq;
    const buf = this.ctx ? (this.buffers.get(url) || await this.loadBuffer(url)) : null;
    if (token !== this._playSeq) return false;
    if (buf) return this._playBuffer(buf, url, volume, { onNode, onEnded, retry });
    return this._playHtml(url, volume, { audio, onNode, onEnded, retry });
  }

  _playBuffer(buf, url, volume, { onNode, onEnded, retry }) {
    const token = this._playSeq;
    return new Promise((resolve) => {
      let finished = false;
      const finish = (ok) => { if (finished) return; finished = true; resolve(ok); };
      const start = () => {
        if (token !== this._playSeq || !this.ctx) return finish(false);
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src._url = url;
        const gain = this.ctx.createGain();
        gain.gain.value = Math.max(0, Math.min(1.5, volume));
        src.connect(gain).connect(this.ctx.destination);
        this.active.add(src);
        this._lastPlayed.set(src, performance.now());
        onNode?.(src);
        const onEnd = () => {
          this._clear(src);
          this.active.delete(src);
          try { src.disconnect(); gain.disconnect(); } catch (_) {}
          onEnded?.();
          finish(true);
        };
        this._onEnd.set(src, onEnd);
        src.onended = onEnd;
        try {
          src.start(0);
          finish(true);
        } catch (_) {
          this._clear(src);
          this.active.delete(src);
          if (retry && this._unlock) {
            this._unlock();
            setTimeout(() => {
              if (token !== this._playSeq || !this.ctx) return finish(false);
              const s2 = this.ctx.createBufferSource();
              s2.buffer = buf;
              s2._url = url;
              const g2 = this.ctx.createGain();
              g2.gain.value = Math.max(0, Math.min(1.5, volume));
              s2.connect(g2).connect(this.ctx.destination);
              this.active.add(s2);
              onNode?.(s2);
              const end2 = () => {
                this._clear(s2);
                this.active.delete(s2);
                try { s2.disconnect(); g2.disconnect(); } catch (_) {}
                onEnded?.();
                finish(true);
              };
              this._onEnd.set(s2, end2);
              s2.onended = end2;
              try { s2.start(0); finish(true); } catch (_) { finish(false); }
            }, 140);
          } else finish(false);
        }
      };
      if (this.ctx.state === 'suspended') {
        this._unlock?.();
        this.ctx.resume().then(start, start);
      } else start();
    });
  }

  _playHtml(url, volume, { audio, onNode, onEnded, retry }) {
    const target = audio || this.acquire(url);
    if (!target) return Promise.resolve(false);
    return new Promise((resolve) => {
      const token = this._playSeq;
      let finished = false;
      const settle = (ok) => {
        if (finished) return;
        finished = true;
        resolve(ok);
      };
      const start = () => {
        if (token !== this._playSeq) return settle(false);
        this._clear(target);
        try { target.pause(); } catch (_) {}
        if (target.currentTime > 0.02) {
          try { target.currentTime = 0; } catch (_) {}
        }
        target.volume = Math.max(0, Math.min(1, volume));
        this._lastPlayed.set(target, performance.now());
        this.active.add(target);
        onNode?.(target);
        const onEnd = () => {
          this._clear(target);
          this.active.delete(target);
          onEnded?.();
          settle(true);
        };
        this._onEnd.set(target, onEnd);
        target.addEventListener('ended', onEnd, { once: true });
        target.play().then(() => settle(true)).catch(() => {
          this._clear(target);
          this.active.delete(target);
          if (retry && this._unlock) {
            this._unlock();
            setTimeout(() => {
              if (finished || token !== this._playSeq || !this.map.has(url)) return settle(false);
              this.active.add(target);
              const retryEnd = () => {
                this._clear(target);
                this.active.delete(target);
                onEnded?.();
                settle(true);
              };
              this._onEnd.set(target, retryEnd);
              target.addEventListener('ended', retryEnd, { once: true });
              target.play().then(() => settle(true)).catch(() => settle(false));
            }, 140);
          } else settle(false);
        });
      };
      if (target.readyState >= 2) { start(); return; }
      let waited = false;
      const onReady = () => {
        if (waited) return;
        waited = true;
        target.removeEventListener('loadeddata', onReady);
        target.removeEventListener('canplay', onReady);
        target.removeEventListener('error', onReady);
        clearTimeout(timer);
        start();
      };
      const timer = setTimeout(onReady, 2200);
      target.addEventListener('loadeddata', onReady, { once: true });
      target.addEventListener('canplay', onReady, { once: true });
      target.addEventListener('error', onReady, { once: true });
    });
  }

  debug() {
    return {
      mode: this.ctx ? 'webaudio' : 'htmlaudio',
      buffers: this.buffers.size,
      loading: this.loading.size,
      cached: this.map.size,
      active: this.active.size
    };
  }
}

export const audioCache = new AudioCache();
