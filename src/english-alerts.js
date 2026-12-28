import { ENGLISH_ALERT_CLIPS } from './voice-clips.js';
import { audioCache } from './audio-cache.js';

/**
 * 独立英文座舱呼号声道
 *
 * - 与中文语音播报（VoiceGuide）物理分离：中文菜单、击落、威胁等播报的 stop()
 *   不会截断英文呼号；反之新的英文呼号只替换英文队列，不与中文叠音
 * - 飞行专业呼号（PULL UP / STALL / SINK RATE / MAYDAY 等）快速连播三次，
 *   间隔约 0.11 秒，采用更高独立增益并在呼号期间压低发动机/环境音
 * - 高级别呼号可打断低级呼号，低级呼号不覆盖正在播报的高级呼号
 */
export class EnglishAlertChannel {
  constructor({ sfx, getVolume = () => 0.8, isMuted = () => false } = {}) {
    this.sfx = sfx;
    this.getVolume = getVolume;
    this.isMuted = isMuted;
    this._audio = null;
    this._seq = 0;
    this._timer = null;
    this.current = null; // { text, repeat, played, priority }
  }

  /** 仅停止英文声道（生命周期暂停/静音时由 VoiceGuide.stopAll 调用） */
  stop() {
    this._seq++;
    clearTimeout(this._timer);
    this._timer = null;
    if (this._audio) {
      audioCache.stop(this._audio);
      this._audio = null;
    }
    this.current = null;
  }

  /** 快速连播英文呼号 repeat 次；返回是否启动 */
  play(text, repeat = 3, { priority = false } = {}) {
    const url = ENGLISH_ALERT_CLIPS[text];
    if (!url || this.isMuted()) return false;
    if (this.current && this.current.priority && !priority) return false;
    this.stop();
    const seq = ++this._seq;
    const times = Math.max(1, Math.min(4, repeat | 0));
    const vol = Math.min(1, this.getVolume() * 1.55 + 0.22);
    this.current = { text, repeat: times, played: 0, priority };
    // 呼号期间压低引擎与环境音，结束前不恢复，确保三连播完整清晰
    this.sfx?.duck?.(Math.min(6.0, 1.0 + times * 1.0));
    // 三连播复用已解码 Audio 双元素池，避免手机端重请求或 seek 造成空白
    audioCache.prewarm([url], 1, true);

    const next = (i) => {
      if (seq !== this._seq) return;
      if (i >= times) {
        clearTimeout(this._timer);
        this._timer = null;
        this.current = null;
        this._audio = null;
        return;
      }
      if (this.current) this.current.played = i + 1;
      audioCache.play(url, vol, {
        onNode: (node) => { this._audio = node; },
        onEnded: () => {
          if (seq !== this._seq) return;
          this._audio = null;
          this._timer = setTimeout(() => { if (seq === this._seq) next(i + 1); }, 110);
        }
      }).then((ok) => {
        if (!ok && seq === this._seq) {
          this._audio = null;
          next(i + 1);
        }
      });
    };
    next(0);
    return true;
  }

  debug() {
    return {
      current: this.current ? { ...this.current } : null,
      playing: !!this._audio,
      src: this._audio?.src || this._audio?._url || null,
      volume: this._audio?.volume ?? null,
      clips: Object.keys(ENGLISH_ALERT_CLIPS)
    };
  }
}
