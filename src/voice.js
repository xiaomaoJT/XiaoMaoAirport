import { VOICE_CLIPS, ENGLISH_ALERT_CLIPS } from './voice-clips.js';
import { COCKPIT_ALERTS } from './alerts.js';
import { EnglishAlertChannel } from './english-alerts.js';
import { audioCache } from './audio-cache.js';

/**
 * 语音播报音色库（全量 Kokoro 神经语音，零系统 TTS）：
 *  - 6 个中文神经音色均由 Kokoro-82M v1.0 离线预生成 MP3，按需加载
 *  - 预生成表未覆盖的动态文案自动拆分为「Prefix + 名称」片段顺序播放，
 *    仍由同一 Kokoro 音色发声；最后兜底也是 Kokoro 通用短句，绝不回退到浏览器系统音色
 *  - 座舱告警的英文专业呼号走独立声道（EnglishAlertChannel），快速连播三次，
 *    不会被中文播报打断或覆盖，且使用更高响度并压低引擎环境音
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
  '击落', '击毁', '导弹击毁', '手榴弹击毁', '燃烧瓶击毁', '车载机枪击毁', '攻击击毁',
  '撞上', '登上', '获得徽章', '前往'
];
/** 首页高频短句：页面初始化即静默预热，保证首次点击也能立即发声 */
const MENU_PRIORITY_CLIPS = [
  '准备起飞', '这架飞机尚未解锁', '已切换机型分类', '已选择涂装', '已切换时间',
  '已打开机型页面', '已打开汽车页面', '已打开操纵页面', '已打开任务页面',
  '已打开地图页面', '已打开视角页面', '已打开语音页面', '已打开弹药页面',
  '已打开敌军页面', '已打开联机页面', '已打开家长页面', '已打开设置页面',
  '已选择自由飞行', '已选择第一次起飞', '已选择手机陀螺仪', '已选择万向杆',
  '已选择合作模式', '已选择对抗模式', '敌军演习开启，僚机会跟着你',
  '敌军演习关闭，自由飞行', '天气：晴', '画质已设为自动', '收到，请保持注意',
  '杏色方程式', '红纹 F1 飞车', '条纹跑车', '小小卡丁', '霓虹飞车'
];
const scheduleIdle = (fn) => (typeof requestIdleCallback === 'function'
  ? requestIdleCallback(fn, { timeout: 1800 })
  : setTimeout(fn, 350));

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
    this.minGap = 550;    // 两次发声最短间隔：足够防抖，又不会让手机快速切换出现「哑声」
    this.subtitleEl = document.getElementById('guide-text');
    this.subtitleHost = document.getElementById('hud-top-center');
    this.subtitleTimer = null;
    this.audioCtx = null;
    this._audio = null;
    this._seq = 0;        // 顺序播放令牌，stop() 时递增使旧回调失效
    this._enSeq = 0;      // 英文呼号触发令牌，防止同一告警重复触发
    this._pendingEnglish = null;
    // 独立英文座舱呼号声道：不随中文播报的 stop() 中断
    this.english = new EnglishAlertChannel({
      getVolume: () => this.volume,
      isMuted: () => this.muted || this.volume <= 0
    });
    audioCache.setUnlockHandler(() => this.unlock());
  }

  /** 绑定音效引擎，使英文呼号期间可压低发动机/环境音 */
  attachSfx(sfx) {
    this.english.sfx = sfx;
  }

  /** 生命周期级停止（暂停、坠毁、切后台、静音）：同时停掉中文与英文声道 */
  stopAll() {
    this._pendingEnglish = null;
    this.stop();
    this.english.stop();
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
    this._menuPrewarmed = false;
    this._allWarmVoice = null;
    this.prewarmAlerts();
    if (this.audioCtx) {
      this.prewarmMenu();
      this._warmAll();
    }
    return this.voiceId;
  }

  /**
   * 页面初始化时仅用 HTMLAudio 静默预热首页核心短句（HTTP 缓存）：
   * 不在用户手势前创建 AudioContext，避免 iOS Safari 偶发音频会话被锁死、进入游戏后无声。
   * 首次手势时 unlock() 再创建/恢复 AudioContext 并直接解码已缓存的短句。
   */
  prime() {
    if (this.audioCtx) return;
    const map = VOICE_CLIPS[this.voiceId] || VOICE_CLIPS[VOICE_PRESETS[0].id];
    const urls = MENU_PRIORITY_CLIPS.map(k => map[k]).filter(Boolean);
    audioCache.prewarm(urls, 6);
  }

  unlock() {
    try {
      if (!this.audioCtx) this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      audioCache.attachContext(this.audioCtx);
      // iOS 后台/中断后可能进入 'interrupted'，仅判断 'suspended' 会漏恢复导致全程无声
      if (this.audioCtx.state !== 'running') this.audioCtx.resume().catch(() => {});
      if (!this._menuPrewarmed) {
        this._menuPrewarmed = true;
        this.prewarmMenu();
      }
      this._warmAll();
    } catch (_) { /* 忽略不支持的环境 */ }
  }

  /** 预热当前音色的首页高频短句：点击时直接命中已解码缓冲，避免首次点击等待 fetch+decode */
  prewarmMenu() {
    if (!this.audioCtx) return 0;
    const map = VOICE_CLIPS[this.voiceId] || VOICE_CLIPS[VOICE_PRESETS[0].id];
    const urls = MENU_PRIORITY_CLIPS.map(k => map[k]).filter(Boolean);
    audioCache.prewarm(urls, 6);
    return urls.length;
  }

  /** 首次手势后后台预热当前音色全部离线短句，消除动态拼接与后续切换的首播延迟 */
  _warmAll() {
    if (this._allWarmVoice === this.voiceId || navigator.connection?.saveData) return;
    this._allWarmVoice = this.voiceId;
    scheduleIdle(() => {
      if (this._allWarmVoice !== this.voiceId || !this.audioCtx) return;
      const map = VOICE_CLIPS[this.voiceId] || VOICE_CLIPS[VOICE_PRESETS[0].id];
      audioCache.prewarm(Object.values(map), 2);
    });
  }

  /** 预热当前音色的告警中文 + 全部英文呼号 + 常用飞行短句，消除手机端首播空白 */
  prewarmAlerts() {
    const map = VOICE_CLIPS[this.voiceId] || VOICE_CLIPS[VOICE_PRESETS[0].id];
    const common = [
      VOICE_SAMPLE, '准备起飞', '收到，请保持注意', '发生碰撞，请重试',
      '被敌军导弹击落，注意规避，及时释放干扰弹'
    ];
    const urls = [
      ...Object.values(COCKPIT_ALERTS).map(a => map[a.cn]).filter(Boolean),
      ...Object.values(ENGLISH_ALERT_CLIPS),
      ...common.map(t => map[t]).filter(Boolean)
    ];
    audioCache.prewarm(urls, 4, true); // 告警与呼号双元素轮播，三连播零 seek
    return urls.length;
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
   * 驾驶舱中英文告警播报：
   *  - 中文说明走主声道（Kokoro 所选音色，增强响度）
   *  - 英文飞行专业呼号（PULL UP / STALL 等）走独立声道，中文播完后快速连播三次，
   *    不会被普通中文播报打断或覆盖；英文呼号期间再次压低引擎环境音
   */
  sayBilingual(cn, enCall, { force = false, priority = false, enRepeat = 3 } = {}) {
    if (!cn) return;
    const now = performance.now();
    if (!force && cn === this.lastText && now - this.lastTime < 4000) return;
    this.lastText = cn;
    this.lastTime = now;
    this.subtitle(cn);
    this._pendingEnglish = null; // 新告警取代旧告警的待播英文呼号
    if (this.muted || this.volume <= 0) return;
    const token = ++this._enSeq;
    let fired = false;
    const fire = () => {
      if (fired || token !== this._enSeq) return;
      fired = true;
      this._pendingEnglish = null;
      this.english.play(enCall, enRepeat, { priority });
    };
    const clips = this._playText(cn, { boost: true, onComplete: fire });
    if (!clips) fire();
    else this._pendingEnglish = { fire, priority };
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

  _playText(text, { boost = false, onComplete = null } = {}) {
    const map = VOICE_CLIPS[this.voiceId] || VOICE_CLIPS[VOICE_PRESETS[0].id];
    let clips = this._resolveClips(text, map);
    if (!clips.length && map[GENERIC_FALLBACK]) clips = [map[GENERIC_FALLBACK]];
    if (!clips.length) return false;
    this._playClips(clips, boost, onComplete);
    return true;
  }

  _playClips(urls, boost = false, onComplete = null) {
    this.stop();
    if (this.audioCtx?.state === 'suspended') this.unlock();
    const seq = ++this._seq;
    // 座舱警报提高响度（最高 1.0），普通播报沿用用户音量
    const vol = boost ? Math.min(1, this.volume * 1.5 + 0.15) : Math.min(1, this.volume);
    // 预热全部片段（含首段），避免多段合成文案在手机上出现句间空白
    audioCache.prewarm(urls, 3);
    const next = (i) => {
      if (seq !== this._seq) return;
      if (i >= urls.length) {
        if (onComplete) onComplete();
        return;
      }
      const url = urls[i];
      audioCache.play(url, vol, {
        onNode: (node) => { this._audio = node; },
        onEnded: () => { if (seq === this._seq) next(i + 1); }
      }).then((ok) => {
        if (!ok && seq === this._seq) next(i + 1);
      });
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
      audioCache.stop(this._audio);
      this._audio = null;
    }
    // 普通中文播报打断了告警中文说明时，关键英文呼号仍由独立声道兑现，避免被吞掉
    const pending = this._pendingEnglish;
    if (pending && pending.priority) {
      this._pendingEnglish = null;
      setTimeout(pending.fire, 260);
    }
  }

  /** 调试探针：返回某文案将播放的 Kokoro 片段 */
  debugResolve(text) {
    const map = VOICE_CLIPS[this.voiceId] || VOICE_CLIPS[VOICE_PRESETS[0].id];
    return this._resolveClips(text, map);
  }
}
