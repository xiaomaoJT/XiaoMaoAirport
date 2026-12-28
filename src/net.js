import { joinRoom } from 'trystero';

/**
 * 纯前端 P2P 联机传输层：
 *  1) 首选 Trystero(Nostr 中继仅握手) + WebRTC 直连，低延迟；
 *  2) 手机/平板在 4G/5G、对称 NAT 或 Google STUN 被墙导致 ICE 失败时，
 *     自动降级到同一 Nostr WebSocket 中继转发游戏数据，保证「一定能连上」。
 */
export const NET_VERSION = 1;
export const DEFAULT_RELAY = 'wss://xm-airport-relay.xmjt.workers.dev';
const APP_ID = 'xiaomao-airport.p2p';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const HEARTBEAT_MS = 1000;
const PEER_TIMEOUT_MS = 10000;
const FALLBACK_WAIT_MS = 6500;   // 等待 WebRTC 直连的最长时间，超时切中继
const RELAY_SEND_INTERVAL = 60;  // 中继降级时约 16 帧/秒（快照与输入合并），兼顾流畅与稳定

// 国内可访问的 STUN，配合 Trystero 默认列表一起探测
const EXTRA_STUN = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.qq.com:3478' },
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' }
];

export function makeRoomCode() {
  let s = '';
  const buf = new Uint8Array(4);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(buf);
  else for (let i = 0; i < 4; i++) buf[i] = Math.floor(Math.random() * 256);
  for (let i = 0; i < 4; i++) s += ALPHABET[buf[i] % ALPHABET.length];
  return s;
}

export function normalizeRoomCode(code = '') {
  return String(code).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

export function inviteUrl(code) {
  const u = new URL(location.href);
  u.searchParams.set('room', code);
  u.hash = '';
  return u.toString();
}

/** 降级中继通道：复用已验证可用的 Nostr WebSocket 中继转发轻量游戏数据 */
class RelayFallback {
  constructor(relayUrl, roomCode, onMessage, onStatus) {
    this.url = relayUrl;
    this.roomCode = roomCode;
    this.topic = `xmrt:${roomCode}`;
    this.selfId = Math.random().toString(36).slice(2, 10);
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.ws = null;
    this.ready = false;
    this.queue = null;          // 高频快照/输入只保留最新一条
    this.timer = null;
    this.closed = false;
    this.connectedAt = 0;
  }

  start() {
    try {
      this.ws = new WebSocket(this.url);
      this.ws.onopen = () => {
        this.ready = true;
        this.ws.send(JSON.stringify(['REQ', `sub-${this.selfId}`, {
          kinds: [30078], '#x': [this.topic], since: Math.floor(Date.now() / 1000) - 120
        }]));
        this.timer = setInterval(() => this._flush(), RELAY_SEND_INTERVAL);
      };
      this.ws.onmessage = (e) => {
        let msg;
        try { msg = JSON.parse(e.data); } catch (_) { return; }
        if (!Array.isArray(msg) || msg[0] !== 'EVENT' || !msg[2]?.content) return;
        let body;
        try { body = JSON.parse(msg[2].content); } catch (_) { return; }
        if (!body || body.from === this.selfId || body.to) return;
        this.onMessage(body.ch, body.d);
      };
      this.ws.onerror = () => this.onStatus?.('中继通道暂时不可用，正在重试…', 'warn');
      this.ws.onclose = () => {
        this.ready = false;
        if (!this.closed) this.onStatus?.('中继连接断开，正在重连…', 'warn');
      };
    } catch (_) { /* 由上层状态提示兜底 */ }
  }

  send(ch, payload) {
    if (this.closed || !this.ready) return;
    const msg = { ch, d: payload, from: this.selfId };
    // snapshot/input 高频，做「最新覆盖」合并；其余控制/事件立即排队
    if (ch === 'snapshot' || ch === 'input') {
      this.queue = this.queue || {};
      this.queue[ch] = msg;
    } else {
      this._post(msg);
    }
  }

  _flush() {
    if (!this.queue) return;
    const q = this.queue;
    this.queue = null;
    for (const msg of Object.values(q)) this._post(msg);
  }

  _post(msg) {
    if (!this.ready || !this.ws || this.ws.readyState !== 1) return;
    const event = {
      id: '0'.repeat(64), pubkey: '0'.repeat(64),
      created_at: Math.floor(Date.now() / 1000), kind: 30078,
      tags: [['x', this.topic]],
      content: JSON.stringify(msg), sig: '0'.repeat(128)
    };
    // Nostr 中继按 event.id 去重，每条消息必须使用唯一 id（否则同秒消息会被丢弃）
    this._seq = (this._seq || 0) + 1;
    event.id = (Math.random().toString(16).slice(2) + Date.now().toString(16) + this._seq.toString(16)).padEnd(64, '0').slice(0, 64);
    try { this.ws.send(JSON.stringify(['EVENT', event])); } catch (_) {}
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.timer = null;
    this.ready = false;
    try { this.ws?.close(); } catch (_) {}
    this.ws = null;
  }
}

export class NetSession {
  constructor() {
    this.room = null;
    this.roomCode = '';
    this.role = null;          // 'host' | 'guest'
    this.peerId = null;
    this.connected = false;
    this.started = false;
    this.mode = 'coop';        // 'coop' | 'versus'
    this.build = '';           // 构建版本号，校验两端一致
    this.joinPlaneId = '';     // 客机加入房间时自己的机型，连接建立后上报房主
    this.lastPeerSeen = 0;
    this.latency = null;
    this.transport = 'webrtc'; // 'webrtc' | 'relay'
    this.channels = {};
    this.handlers = {
      control: [], input: [], snapshot: [], event: [], peer: [], leave: [], status: []
    };
    this._heartbeat = null;
    this._watchdog = null;
    this._fallbackTimer = null;
    this._relay = null;
    this._relayUrl = DEFAULT_RELAY;
  }

  on(type, fn) {
    if (this.handlers[type]) this.handlers[type].push(fn);
    return () => {
      const arr = this.handlers[type];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    };
  }

  _emit(type, payload, ctx) {
    for (const fn of this.handlers[type] || []) {
      try { fn(payload, ctx); } catch (e) { console.warn('[net] handler', type, e); }
    }
  }

  _status(text, level = 'info') {
    this._emit('status', { text, level });
  }

  /** 统一接收入口：WebRTC 与中继降级共用版本校验、心跳与连接状态 */
  _dispatch(name, data, ctx = {}) {
    if (!data || data.v !== NET_VERSION) {
      this._status('联机版本不一致，请两端刷新页面', 'warn');
      return;
    }
    if (data.b && this.build && data.b !== this.build) {
      this._status('两端游戏版本不同，请同时刷新', 'warn');
      return;
    }
    this.lastPeerSeen = performance.now();
    if (!this.connected) {
      this.connected = true;
      this._status(this.transport === 'relay' ? '已通过中继连接队友' : '已连接队友', 'ok');
      this._emit('peer', { peerId: ctx.peerId || this.peerId || 'relay', connected: true });
    }
    this._emit(name, data, ctx);
  }

  /** 启动中继降级：WebRTC 直连超时或失败时自动接管 */
  _activateRelay(reason) {
    if (this._relay || !this.room || this.connected) return;
    this.transport = 'relay';
    this.peerId = 'relay';
    this._status(reason || 'WebRTC 直连受阻，已自动切换中继通道…', 'warn');
    this._relay = new RelayFallback(this._relayUrl, this.roomCode,
      (ch, payload) => this._dispatch(ch, payload, { peerId: 'relay' }),
      (text, level) => this._status(text, level));
    this._relay.start();
    // 主动打一声招呼，让另一端也能立刻感知到我们
    if (this.role === 'host') this.sendControl({ kind: 'hello', mode: this.mode });
    else this.sendControl({ kind: 'join', planeId: this.joinPlaneId });
  }

  /** 创建或加入房间；role 决定谁是主机权威 */
  async open({ code, role, mode = 'coop', build = '', relay = DEFAULT_RELAY, planeId = '', turn = null }) {
    this.close();
    const clean = normalizeRoomCode(code);
    if (!clean) throw new Error('房间码无效');
    this.roomCode = clean;
    this.role = role;
    this.mode = mode;
    this.build = build;
    this.joinPlaneId = planeId;
    this._relayUrl = /^wss?:\/\//i.test(relay) ? relay : DEFAULT_RELAY;
    this.started = false;
    this.connected = false;
    this.transport = 'webrtc';
    this.peerId = null;

    this._status(role === 'host' ? '正在创建房间…' : '正在连接房间…');
    const config = {
      appId: APP_ID,
      password: `xm-airport-${clean}`,
      maxUsers: 2,
      identity: 'none',
      relayConfig: { urls: [this._relayUrl], warnOnRelayFailure: false },
      rtcConfig: { iceServers: turn?.urls ? [...EXTRA_STUN, turn] : EXTRA_STUN }
    };
    const room = joinRoom(config, clean);
    this.room = room;
    this.channels.control = room.makeAction('ctl');
    this.channels.input = room.makeAction('inp');
    this.channels.snapshot = room.makeAction('snap');
    this.channels.event = room.makeAction('evt');

    const bind = (name, ch) => {
      ch.onMessage((data, ctx) => {
        if (this.transport === 'relay') return; // 已降级时不再被残余 WebRTC 消息干扰
        this._dispatch(name, data, ctx);
      });
    };
    bind('control', this.channels.control);
    bind('input', this.channels.input);
    bind('snapshot', this.channels.snapshot);
    bind('event', this.channels.event);

    room.onPeerJoin(({ peerId }) => {
      if (this.transport === 'relay') return;
      this.peerId = peerId;
      this.lastPeerSeen = performance.now();
      this._status('队友已进入房间，正在建立直连…', 'ok');
      this._emit('peer', { peerId, connected: true });
      if (this.role === 'host') this.sendControl({ kind: 'hello', mode: this.mode });
      else this.sendControl({ kind: 'join', planeId: this.joinPlaneId });
    });
    room.onPeerLeave(({ peerId }) => {
      if (this.peerId && peerId !== this.peerId) return;
      this.peerId = null;
      this.connected = false;
      this._status('队友已断开，等待重连…', 'warn');
      this._emit('leave', { peerId });
    });
    room.onError((err) => {
      console.warn('[net] room error', err);
      if (!this.connected && !this._relay) {
        this._activateRelay('直连建立失败，已自动切换中继通道…');
      } else {
        this._status('公共中继连接不稳定，请稍候或重试', 'warn');
      }
    });

    this._heartbeat = setInterval(() => {
      if (!this.peerId) return;
      this.sendControl({ kind: 'ping', at: performance.now() });
      // 客机机型周期性重发，避免首次 join 撞上 DataChannel 建立窗口而丢失
      if (this.role === 'guest' && this.joinPlaneId) {
        this.sendControl({ kind: 'join', planeId: this.joinPlaneId });
      }
    }, HEARTBEAT_MS);
    this._watchdog = setInterval(() => {
      if (this.peerId && this.connected && performance.now() - this.lastPeerSeen > PEER_TIMEOUT_MS) {
        this.connected = false;
        this._status('队友无响应，等待重连…', 'warn');
        this._emit('leave', { peerId: this.peerId, timeout: true });
      }
    }, 1000);
    // 手机跨网 NAT 下 ICE 可能长时间不成功；超时自动启用中继通道
    this._fallbackTimer = setTimeout(() => {
      if (!this.connected) this._activateRelay('直连建立较慢，已启用中继通道保证联机…');
    }, FALLBACK_WAIT_MS);

    try { await room.ready; } catch (e) { console.warn('[net] ready', e); }
    this._status('房间已就绪，等待队友加入…');
    return this;
  }

  async send(type, data, target = null) {
    const payload = { ...data, v: NET_VERSION, b: this.build };
    if (this.transport === 'relay') {
      this._relay?.send(type, payload);
      return;
    }
    const ch = this.channels[type];
    if (!ch || !this.peerId) return;
    try {
      await ch.send(payload, target ? { target } : undefined);
    } catch (e) { /* 丢包由上层快照/心跳自愈 */ }
  }

  sendControl(data, target = null) { return this.send('control', data, target); }
  sendInput(data) { return this.send('input', data, this.peerId); }
  sendSnapshot(data) { return this.send('snapshot', data, this.peerId); }
  sendEvent(data) { return this.send('event', data, this.peerId); }

  async ping() {
    if (this.transport === 'relay') {
      this.latency = Math.max(1, Math.min(999, Math.round(performance.now() - this.lastPeerSeen)));
      return this.latency;
    }
    if (!this.room || !this.peerId) return null;
    try { this.latency = Math.round(await this.room.ping(this.peerId)); } catch (_) { this.latency = null; }
    return this.latency;
  }

  close() {
    clearInterval(this._heartbeat);
    clearInterval(this._watchdog);
    clearTimeout(this._fallbackTimer);
    this._heartbeat = this._watchdog = this._fallbackTimer = null;
    this._relay?.close();
    this._relay = null;
    const room = this.room;
    this.room = null;
    this.peerId = null;
    this.connected = false;
    this.started = false;
    this.role = null;
    this.transport = 'webrtc';
    this.channels = {};
    if (room) Promise.resolve(room.leave()).catch(() => {});
  }

  debug() {
    return {
      active: !!this.room, code: this.roomCode, role: this.role, mode: this.mode,
      connected: this.connected, started: this.started, peerId: this.peerId,
      transport: this.transport, latency: this.latency, build: this.build
    };
  }
}
