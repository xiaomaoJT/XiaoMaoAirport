import { joinRoom } from 'trystero';

/** 纯前端 P2P 联机传输层：Trystero(Nostr 公共中继) 仅用于握手，游戏数据走 WebRTC 直连 */
export const NET_VERSION = 1;
export const DEFAULT_RELAY = 'wss://xm-airport-relay.xmjt.workers.dev';
const APP_ID = 'xiaomao-airport.p2p';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const HEARTBEAT_MS = 1000;
const PEER_TIMEOUT_MS = 10000;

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
    this.channels = {};
    this.handlers = {
      control: [], input: [], snapshot: [], event: [], peer: [], leave: [], status: []
    };
    this._heartbeat = null;
    this._watchdog = null;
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

  /** 创建或加入房间；role 决定谁是主机权威 */
  async open({ code, role, mode = 'coop', build = '', relay = DEFAULT_RELAY, planeId = '' }) {
    this.close();
    const clean = normalizeRoomCode(code);
    if (!clean) throw new Error('房间码无效');
    this.roomCode = clean;
    this.role = role;
    this.mode = mode;
    this.build = build;
    this.joinPlaneId = planeId;
    this.started = false;
    this.connected = false;
    this.peerId = null;

    this._status(role === 'host' ? '正在创建房间…' : '正在连接房间…');
    const config = {
      appId: APP_ID,
      password: `xm-airport-${clean}`,
      maxUsers: 2,
      identity: 'none'
    };
    if (relay && /^wss?:\/\//i.test(relay)) config.relayConfig = { urls: [relay] };
    const room = joinRoom(config, clean);
    this.room = room;
    this.channels.control = room.makeAction('ctl');
    this.channels.input = room.makeAction('inp');
    this.channels.snapshot = room.makeAction('snap');
    this.channels.event = room.makeAction('evt');

    const bind = (name, ch) => {
      ch.onMessage((data, ctx) => {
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
          this._status('已连接队友', 'ok');
          this._emit('peer', { peerId: ctx.peerId, connected: true });
        }
        this._emit(name, data, ctx);
      });
    };
    bind('control', this.channels.control);
    bind('input', this.channels.input);
    bind('snapshot', this.channels.snapshot);
    bind('event', this.channels.event);

    room.onPeerJoin(({ peerId }) => {
      this.peerId = peerId;
      this.lastPeerSeen = performance.now();
      this._status('队友已进入房间', 'ok');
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
      this._status('公共中继连接不稳定，请稍候或重试', 'warn');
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

    try { await room.ready; } catch (e) { console.warn('[net] ready', e); }
    this._status('房间已就绪，等待队友加入…');
    return this;
  }

  async send(type, data, target = null) {
    const ch = this.channels[type];
    if (!ch || !this.peerId) return;
    try {
      const payload = { ...data, v: NET_VERSION, b: this.build };
      await ch.send(payload, target ? { target } : undefined);
    } catch (e) { /* 丢包由上层快照/心跳自愈 */ }
  }

  sendControl(data, target = null) { return this.send('control', data, target); }
  sendInput(data) { return this.send('input', data, this.peerId); }
  sendSnapshot(data) { return this.send('snapshot', data, this.peerId); }
  sendEvent(data) { return this.send('event', data, this.peerId); }

  async ping() {
    if (!this.room || !this.peerId) return null;
    try { this.latency = Math.round(await this.room.ping(this.peerId)); } catch (_) { this.latency = null; }
    return this.latency;
  }

  close() {
    clearInterval(this._heartbeat);
    clearInterval(this._watchdog);
    this._heartbeat = this._watchdog = null;
    const room = this.room;
    this.room = null;
    this.peerId = null;
    this.connected = false;
    this.started = false;
    this.role = null;
    this.channels = {};
    if (room) Promise.resolve(room.leave()).catch(() => {});
  }

  debug() {
    return {
      active: !!this.room, code: this.roomCode, role: this.role, mode: this.mode,
      connected: this.connected, started: this.started, peerId: this.peerId,
      latency: this.latency, build: this.build
    };
  }
}
