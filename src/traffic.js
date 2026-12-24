import * as THREE from 'three';
import { createAircraft } from './aircraft.js';
import { PLANES } from './config.js';

/**
 * AI 空中交通：复用已有机型 GLB，在机场周边生成等待航线与城际巡航航班。
 * 只做观景与开放世界氛围，不参与玩家碰撞（避免低龄玩家被莫名撞毁）。
 */
export class TrafficSystem {
  constructor(scene, map, getHeight) {
    this.scene = scene;
    this.map = map;
    this.getHeight = getHeight;
    this.root = new THREE.Group();
    this.root.name = 'ai-traffic';
    scene.add(this.root);
    this.clock = 0;
    this.planes = [];
    this._buildRoutes();
    this.ready = this._loadModels();
  }

  _buildRoutes() {
    const aps = this.map.airports;
    const routes = [];
    // 每个机场一条盘旋等待航线（高度 850~1600m，远离跑道起降走廊）
    for (let i = 0; i < Math.min(aps.length, 4); i++) {
      const ap = aps[i];
      const a = ap.heading + 0.6;
      routes.push({
        type: 'ellipse',
        cx: ap.x + Math.cos(a) * 6400,
        cz: ap.z + Math.sin(a) * 6400,
        rx: 4400 + (i % 2) * 1300,
        rz: 3200 + (i % 3) * 900,
        rot: ap.heading,
        alt: 900 + i * 190,
        speed: 0.036 + (i % 3) * 0.006,
        phase: i * 1.65
      });
    }
    // 相邻机场之间的往返巡航航班
    for (let i = 0; i + 1 < Math.min(aps.length, 3); i++) {
      routes.push({
        type: 'shuttle',
        from: aps[i],
        to: aps[i + 1],
        alt: 1650 + i * 220,
        speed: 0.11 + i * 0.02,
        phase: i * 0.9
      });
    }
    this.routes = routes;
  }

  async _loadModels() {
    const kinds = [
      PLANES.find(p => p.id === 'grab3d-a320') || PLANES[0],
      PLANES.find(p => p.id === 'mint-commercial') || PLANES[0],
      PLANES.find(p => p.id === 'mint-private') || PLANES[0]
    ];
    const models = [];
    for (const cfg of kinds.slice(0, 2)) {
      try { models.push((await createAircraft(cfg)).root); } catch (_) { /* 离线降级 */ }
    }
    if (!models.length) return;
    for (let i = 0; i < this.routes.length; i++) {
      const holder = new THREE.Group();
      const model = models[i % models.length].clone(true);
      holder.add(model);
      holder.visible = false;
      this.root.add(holder);
      this.planes.push({
        holder,
        route: this.routes[i],
        y: this.routes[i].alt,
        yaw: 0,
        initialized: false
      });
    }
  }

  _sample(route, t) {
    if (route.type === 'ellipse') {
      const a = t * route.speed + route.phase;
      const ca = Math.cos(a), sa = Math.sin(a);
      const cr = Math.cos(route.rot), sr = Math.sin(route.rot);
      const lx = route.rx * ca, lz = route.rz * sa;
      const dxl = -route.rx * sa, dzl = route.rz * ca;
      return {
        x: route.cx + lx * cr - lz * sr,
        z: route.cz + lx * sr + lz * cr,
        vx: dxl * cr - dzl * sr,
        vz: dxl * sr + dzl * cr
      };
    }
    const a = t * route.speed + route.phase;
    const p = (Math.sin(a) + 1) * 0.5;
    const dx = route.to.x - route.from.x;
    const dz = route.to.z - route.from.z;
    return {
      x: route.from.x + dx * p,
      z: route.from.z + dz * p,
      vx: dx * Math.cos(a),
      vz: dz * Math.cos(a)
    };
  }

  update(dt, focus) {
    this.clock += dt;
    for (const p of this.planes) {
      const s = this._sample(p.route, this.clock);
      const ground = this.getHeight ? this.getHeight(s.x, s.z) : 0;
      const targetY = Math.max(p.route.alt, ground + 420);
      p.y = p.initialized ? p.y + (targetY - p.y) * Math.min(1, dt * 0.9) : targetY;
      const yaw = Math.atan2(-s.vx, -s.vz);
      let dyaw = yaw - p.yaw;
      while (dyaw > Math.PI) dyaw -= Math.PI * 2;
      while (dyaw < -Math.PI) dyaw += Math.PI * 2;
      const bank = THREE.MathUtils.clamp(-dyaw / Math.max(dt, 0.016) * 0.35, -0.30, 0.30);
      p.yaw = p.initialized ? p.yaw + dyaw * Math.min(1, dt * 6) : yaw;
      p.holder.position.set(s.x, p.y, s.z);
      p.holder.rotation.set(0, p.yaw, bank, 'YXZ');
      p.initialized = true;
      // 远处不渲染，省 drawCalls；航线逻辑仍继续推进
      const visible = !focus || Math.hypot(s.x - focus.x, s.z - focus.z) < 16000;
      p.holder.visible = visible;
    }
  }

  dispose() {
    this.root.parent?.remove(this.root);
    this.root.clear();
    this.planes = [];
  }
}
