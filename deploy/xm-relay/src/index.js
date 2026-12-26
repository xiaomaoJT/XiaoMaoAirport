/**
 * XiaoMao Airport 联机握手中继（Nostr 协议子集，兼容 Trystero Nostr 策略）
 * 仅用于浏览器之间交换 WebRTC 连接信息；游戏数据始终 P2P 直连，不经此 Worker。
 */
const MAX_EVENTS = 600;
const MAX_EVENT_AGE_MS = 180000;

function matchFilter(ev, f) {
  if (!f || typeof f !== 'object') return false;
  if (Array.isArray(f.kinds) && !f.kinds.includes(ev.kind)) return false;
  if (typeof f.since === 'number' && (ev.created_at || 0) < f.since) return false;
  if (typeof f.until === 'number' && (ev.created_at || 0) > f.until) return false;
  if (Array.isArray(f.authors) && !f.authors.includes(ev.pubkey)) return false;
  for (const [key, vals] of Object.entries(f)) {
    if (!key.startsWith('#') || !Array.isArray(vals)) continue;
    const tagName = key.slice(1);
    const tagVals = (ev.tags || [])
      .filter(t => Array.isArray(t) && t[0] === tagName)
      .map(t => t[1]);
    if (!vals.some(v => tagVals.includes(v))) return false;
  }
  return true;
}

function matchFilters(ev, filters) {
  if (!Array.isArray(filters) || filters.length === 0) return false;
  return filters.some(f => matchFilter(ev, f));
}

export class NostrRelay {
  constructor(state) {
    this.state = state;
    this.sockets = new Set();
    this.events = [];
    this.seen = new Set();
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426 });
    }
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    this.sockets.add(server);
    server.__subs = [];

    const prune = () => {
      const cutoff = Math.floor(Date.now() / 1000) - Math.floor(MAX_EVENT_AGE_MS / 1000);
      while (this.events.length && this.events[0].created_at < cutoff) {
        const old = this.events.shift();
        this.seen.delete(old.id);
      }
      while (this.events.length > MAX_EVENTS) {
        const old = this.events.shift();
        this.seen.delete(old.id);
      }
    };

    server.addEventListener('message', (event) => {
      let m;
      try { m = JSON.parse(event.data); } catch { return; }
      if (!Array.isArray(m)) return;
      const [type, subId] = m;

      // 客户端 -> 中继：["EVENT", event]；也兼容 ["EVENT", subId, event]
      if (type === 'EVENT') {
        const ev = m[1] && typeof m[1] === 'object' && m[1].id ? m[1] : (m[2]?.id ? m[2] : null);
        if (!ev || !ev.id) return;
        try { server.send(JSON.stringify(['OK', ev.id, true, ''])); } catch (_) {}
        if (this.seen.has(ev.id)) return;
        this.seen.add(ev.id);
        this.events.push(ev);
        prune();
        for (const s of this.sockets) {
          if (s === server || s.readyState !== WebSocket.OPEN) continue;
          const sub = (s.__subs || []).find(x => matchFilters(ev, x.filters));
          if (sub) {
            try { s.send(JSON.stringify(['EVENT', sub.id, ev])); } catch (_) {}
          }
        }
      } else if (type === 'REQ') {
        const filters = m.slice(2).filter(f => f && typeof f === 'object');
        server.__subs.push({ id: subId, filters });
        // 回放近期事件，模拟标准 Nostr 中继的 since 查询，让后加入者立即发现主机
        for (const ev of this.events) {
          if (matchFilters(ev, filters)) {
            try { server.send(JSON.stringify(['EVENT', subId, ev])); } catch (_) {}
          }
        }
        try { server.send(JSON.stringify(['EOSE', subId])); } catch (_) {}
      } else if (type === 'CLOSE') {
        server.__subs = server.__subs.filter(s => s.id !== subId);
      }
    });

    const drop = () => this.sockets.delete(server);
    server.addEventListener('close', drop);
    server.addEventListener('error', drop);
    return new Response(null, { status: 101, webSocket: client });
  }
}

export default {
  async fetch(request, env) {
    return env.RELAY.get(env.RELAY.idFromName('xm-airport')).fetch(request);
  }
};
