import * as THREE from 'three';
import { loadGLB } from './gltf-loader.js';
import { QUALITY_PRESET, IS_PHONE } from './device.js';
import { stageFromHp } from './damage.js';

/**
 * 自由世界生命系统：公路车流、铁路列车、海面航运、行人、地标建筑。
 *
 * 设计原则：
 * 1) 所有动态物件都遵守与 TrafficSystem 相同的目标契约
 *    { id, name, kind, radius, position: Vector3, alive, provider }，
 *    因此导弹、机枪、撞击、HUD 可以统一处理，无需分支特判。
 * 2) 真实 CC0 GLB 渐进加载：先出现轻量程序化占位体，模型到达后原地替换，
 *    不阻塞首屏加载动画；同款模型只解析/归一化一次。
 * 3) 远距剔除 + 共享几何材质：手机端自动减半数量，保证帧率稳定。
 */

const MODELS = {
  locomotive: { url: './models/train-locomotive.glb', length: 18, yaw: Math.PI },
  coach:      { url: './models/train-coach.glb', length: 22, yaw: Math.PI },
  cargoShip:  { url: './models/ship-cargo.glb', length: 150, yaw: Math.PI },
  tankerShip: { url: './models/ship-tanker.glb', length: 170, yaw: Math.PI },
  ferry:      { url: './models/ship-ferry.glb', length: 68, yaw: Math.PI },
  tugboat:    { url: './models/ship-tugboat.glb', length: 28, yaw: Math.PI },
  bus:        { url: './models/bus-shuttle.glb', length: 15, yaw: Math.PI },
  truck:      { url: './models/truck-container.glb', length: 20, yaw: Math.PI },
  taxi:       { url: './models/car-taxi.glb', length: 6.6, yaw: Math.PI },
  suv:        { url: './models/car-suv.glb', length: 6.4, yaw: Math.PI },
  man:        { url: './models/person-man.glb', height: 2.4, yaw: Math.PI },
  woman:      { url: './models/person-woman.glb', height: 2.4, yaw: Math.PI },
  turbine:    { url: './models/wind-turbine.glb', height: 85 },
  tower:      { url: './models/landmark-tower.glb', height: 58 },
  port:       { url: './models/port-terminal.glb', height: 32 },
  office:     { url: './models/office-glass.glb', height: 72 },
  gas:        { url: './models/gas-station.glb', height: 11 },
  crane:      { url: './models/port-crane.glb', height: 32 },
  stadium:    { url: './models/stadium.glb', height: 42 }
};

const CAR_COLORS = ['#e6eef5', '#2f6db5', '#d94a3d', '#f0b840', '#3a9c78', '#586474'];
const SHIP_NAMES = ['XM 远洋货轮', '海星号油轮', '蓝湾高速渡轮', '港湾拖轮', '群岛集装箱轮', '新航补给船'];
const TRAIN_NAMES = ['XM 城际快线', '蓝湾货运列车', '山海观光列车'];

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 轻量占位体：GLB 到达前保证世界不空、且同样可打击 */
function placeholder(kind, color = '#8aa2b4') {
  const g = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.7, metalness: 0.12 });
  let mesh;
  if (kind === 'ship') {
    mesh = new THREE.Mesh(new THREE.BoxGeometry(10, 6, 42), mat);
    mesh.position.y = 3;
  } else if (kind === 'train') {
    mesh = new THREE.Mesh(new THREE.BoxGeometry(3.1, 3.8, 18), mat);
    mesh.position.y = 2.4;
  } else if (kind === 'person') {
    mesh = new THREE.Mesh(new THREE.CapsuleGeometry(0.32, 1.1, 4, 8), mat);
    mesh.position.y = 0.9;
  } else if (kind === 'landmark') {
    mesh = new THREE.Mesh(new THREE.BoxGeometry(16, 28, 16), mat);
    mesh.position.y = 14;
  } else {
    mesh = new THREE.Mesh(new THREE.BoxGeometry(2.2, 1.7, 4.8), mat);
    mesh.position.y = 1.2;
  }
  g.add(mesh);
  return g;
}

/** 归一化 GLB：长边沿 Z（人物/建筑保高），底部贴地，中心对齐 */
async function normalizeModel(key) {
  const cfg = MODELS[key];
  const raw = await loadGLB(cfg.url);
  const wrap = new THREE.Group();
  wrap.add(raw);
  let box = new THREE.Box3().setFromObject(wrap);
  let size = box.getSize(new THREE.Vector3());
  // 载具类：把最长轴统一转到 Z 轴，避免竖立/横躺导致缩放爆掉
  if (!cfg.height) {
    if (size.y >= size.x && size.y >= size.z) {
      raw.rotation.x = -Math.PI / 2;
      wrap.updateMatrixWorld(true);
      box = new THREE.Box3().setFromObject(wrap);
      size = box.getSize(new THREE.Vector3());
    }
    if (size.x > size.z) {
      raw.rotation.y += Math.PI / 2;
      wrap.updateMatrixWorld(true);
      box = new THREE.Box3().setFromObject(wrap);
      size = box.getSize(new THREE.Vector3());
    }
  }
  if (cfg.yaw) {
    raw.rotation.y += cfg.yaw;
    wrap.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(wrap);
    size = box.getSize(new THREE.Vector3());
  }
  const ref = cfg.height ? Math.max(size.y, 0.001) : Math.max(size.z, 0.001);
  const scale = (cfg.height || cfg.length) / ref;
  wrap.scale.setScalar(scale);
  wrap.updateMatrixWorld(true);
  box = new THREE.Box3().setFromObject(wrap);
  const c = box.getCenter(new THREE.Vector3());
  wrap.position.set(-c.x, -box.min.y, -c.z);
  wrap.updateMatrixWorld(true);
  wrap.userData.size = box.getSize(new THREE.Vector3());
  return wrap;
}

/** 沿折线按弧长取点（预计算前缀和 + 二分查找，移动端每帧 O(log n)） */
function samplePath(path, t) {
  if (!path.cum) makePath(path.points, path.closed);
  const pts = path.points, cum = path.cum;
  const n = pts.length;
  const target = ((t % 1) + 1) % 1 * path.total;
  let lo = 0, hi = n - 2;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cum[mid + 1] < target) lo = mid + 1; else hi = mid;
  }
  const i = lo;
  const a = pts[i], b = pts[Math.min(i + 1, n - 1)];
  const seg = cum[i + 1] - cum[i];
  const f = seg > 0 ? (target - cum[i]) / seg : 0;
  return {
    x: THREE.MathUtils.lerp(a.x, b.x, f),
    z: THREE.MathUtils.lerp(a.z, b.z, f),
    y: a.y !== undefined && b.y !== undefined ? THREE.MathUtils.lerp(a.y, b.y, f) : 0,
    dx: (b.x - a.x) / (seg || 1),
    dz: (b.z - a.z) / (seg || 1)
  };
}

function makePath(points, closed = false) {
  if (closed && points.length > 2) points = [...points, points[0]];
  const cum = [0];
  let total = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    total += Math.hypot(points[i + 1].x - points[i].x, points[i + 1].z - points[i].z);
    cum.push(total);
  }
  return { points, total, closed, cum };
}

export class WorldLifeSystem {
  constructor(world, scene) {
    this.world = world;
    this.scene = scene;
    this.map = world.map;
    this.root = new THREE.Group();
    this.root.name = 'world-life';
    scene.add(this.root);

    this.entities = [];
    this.clock = 0;
    this.rand = mulberry32(this.map.seed + 9091);
    this.templates = new Map();
    this._loadQueue = [];
    this.cullDist = IS_PHONE ? 9500 : 15000;
    this.counts = { car: 0, train: 0, ship: 0, person: 0, landmark: 0 };
    this.seaLanes = this._buildSeaLanes();

    this._buildRoadTraffic();
    this._buildRailway();
    this._buildShips();
    this._buildPedestrians();
    this._buildLandmarks();
    this.ready = this._loadTemplates();
  }

  /* ---------- 目标注册 ---------- */

  _addEntity(opts) {
    const holder = new THREE.Group();
    holder.name = opts.name;
    const visual = placeholder(opts.kind, opts.color || '#8aa2b4');
    holder.add(visual);
    this.root.add(holder);
    const e = {
      ...opts,
      holder,
      visual,
      alive: true,
      respawnAt: 0,
      baseT: opts.t || 0,
      yaw: 0,
      bob: this.rand() * Math.PI * 2,
      collider: null,
      hp: 3,
      maxHp: 3,
      stage: 0
    };
    e.ref = {
      id: `life-${this.entities.length}`,
      name: opts.name,
      kind: opts.kind,
      radius: opts.radius,
      // 武器命中半径 > 物理碰撞半径：高速掠过时留出足够命中窗口，撞击判定仍按真实体积
      hitRadius: Math.max(16, (opts.radius || 8) * 2.3),
      position: holder.position,
      alive: true,
      faction: 'neutral',
      hp: e.hp,
      maxHp: e.maxHp,
      stage: 0,
      provider: this,
      entity: e
    };
    // 高耸地标把锁定中心抬到半高，避免导弹瞄着地面从塔顶掠过
    if (opts.kind === 'landmark' && opts.height) {
      e.ref.position = new THREE.Vector3(opts.x, opts.y + opts.height * 0.5, opts.z);
    }
    this.entities.push(e);
    this.counts[opts.kind] = (this.counts[opts.kind] || 0) + 1;
    if (opts.model) this._loadQueue.push({ entity: e, model: opts.model });
    return e;
  }

  async _loadTemplates() {
    const keys = [...new Set(this._loadQueue.map(x => x.model))];
    // 并发 4 路渐进加载，首屏不被大批量 GLB 拖慢
    const limit = 4;
    let idx = 0;
    const worker = async () => {
      while (idx < keys.length) {
        const key = keys[idx++];
        try {
          const tpl = await normalizeModel(key);
          this.templates.set(key, tpl);
          for (const job of this._loadQueue) {
            if (job.model !== key || !job.entity.alive) continue;
            const j = job.entity;
            j.holder.remove(j.visual);
            const inst = tpl.clone(true);
            inst.traverse(o => {
              if (o.isMesh) { o.castShadow = false; o.receiveShadow = false; }
              if (key === 'turbine' && /blade|rotor|fan|prop/i.test(o.name || '')) inst.userData.rotor = o;
            });
            j.visual = inst;
            j.holder.add(inst);
          }
        } catch (_) { /* 离线降级保留占位体 */ }
      }
    };
    await Promise.all(Array.from({ length: limit }, worker));
  }

  /* ---------- 公路车流 ---------- */

  /** 截取远离跑道的公路段，避免社会车辆驶入起降区 */
  _safeRoadSegments(path) {
    const w = this.world;
    const near = (p) => w.isOverRunway(p.x, p.z)
      || w.isOverRunway(p.x + 340, p.z) || w.isOverRunway(p.x - 340, p.z)
      || w.isOverRunway(p.x, p.z + 340) || w.isOverRunway(p.x, p.z - 340);
    const segs = [];
    let cur = [];
    for (const p of path.points) {
      if (near(p)) {
        if (cur.length >= 12) segs.push(cur);
        cur = [];
      } else cur.push(p);
    }
    if (cur.length >= 12) segs.push(cur);
    return segs.map(s => makePath(s, false));
  }

  _buildRoadTraffic() {
    const safePaths = (this.world.roadPaths || []).flatMap(p => this._safeRoadSegments(p));
    if (!safePaths.length) return;
    const models = ['taxi', 'suv', 'bus', 'truck'];
    const perRoad = IS_PHONE ? 4 : 7;
    const names = ['出租车', '城市 SUV', '机场摆渡车', '集装箱卡车'];
    safePaths.forEach((path, ri) => {
      for (let k = 0; k < perRoad; k++) {
        const mi = (ri * 3 + k) % models.length;
        const model = models[mi];
        const dir = k % 2 ? 1 : -1;
        const lane = dir > 0 ? 4.5 : -4.5;
        const length = model === 'truck' ? 16 : model === 'bus' ? 12 : 5;
        const e = this._addEntity({
          kind: 'car',
          name: `${names[mi]} ${ri + 1}-${k + 1}`,
          model,
          radius: length * 0.55,
          path,
          t: (k / perRoad + ri * 0.13) % 1,
          dir,
          lane,
          speed: (model === 'truck' ? 17 : model === 'bus' ? 20 : 26) + this.rand() * 8,
          cullDist: 9000,
          color: CAR_COLORS[(ri + k) % CAR_COLORS.length]
        });
        e.respawnDelay = 10;
      }
    });
  }

  /* ---------- 铁路与列车 ---------- */

  _buildRailway() {
    const ap = this.map.airports[0];
    const cx = ap.x + 6200, cz = ap.z + 5800;
    const rx = 4100, rz = 2950;
    const N = 160;
    const pts = [];
    for (let i = 0; i < N; i++) {
      const a = i / N * Math.PI * 2;
      const x = cx + Math.cos(a) * rx;
      const z = cz + Math.sin(a) * rz;
      pts.push({ x, z, y: this.world.groundHeight(x, z) + 1.4 });
    }
    const path = makePath(pts, true);
    this.railPath = path;
    this._renderRailway(path);

    const trainCount = IS_PHONE ? 2 : 3;
    for (let tr = 0; tr < trainCount; tr++) {
      const baseT = tr / trainCount + 0.12;
      const speed = 24 + tr * 3;
      const cars = IS_PHONE ? 3 : 4;
      for (let c = 0; c <= cars; c++) {
        const isLoco = c === 0;
        const model = isLoco ? 'locomotive' : 'coach';
        this._addEntity({
          kind: 'train',
          name: `${TRAIN_NAMES[tr % TRAIN_NAMES.length]} ${isLoco ? '机车' : `${c} 号车厢`}`,
          model,
          radius: isLoco ? 11 : 13,
          path,
          t: baseT,
          spacing: c * 25,
          dir: 1,
          speed,
          lane: 0,
          cullDist: 12000,
          color: isLoco ? '#2b5d8c' : '#c7d2dc',
          respawnDelay: 14
        });
      }
    }
  }

  _renderRailway(path) {
    const pts = path.points.slice(0, -1);
    const railMat = new THREE.MeshStandardMaterial({ color: '#7d848b', metalness: 0.82, roughness: 0.34 });
    const bedMat = new THREE.MeshStandardMaterial({ color: '#6a6258', roughness: 0.96 });
    const g = new THREE.Group();
    g.name = 'railway';
    const N = pts.length;
    for (const offset of [-1.4, 1.4]) {
      const railPts = pts.map((p, i) => {
        const q = pts[(i + 1) % N];
        const dx = q.x - p.x, dz = q.z - p.z;
        const l = Math.hypot(dx, dz) || 1;
        return new THREE.Vector3(p.x - dz / l * offset, p.y + 0.35, p.z + dx / l * offset);
      });
      const curve = new THREE.CatmullRomCurve3(railPts, true, 'catmullrom', 0.2);
      g.add(new THREE.Mesh(new THREE.TubeGeometry(curve, N * 2, 0.18, 4, true), railMat));
    }
    // 道床（碎石带）
    const bedPos = [], bedIdx = [];
    for (let i = 0; i <= N; i++) {
      const p = pts[i % N], q = pts[(i + 1) % N];
      const dx = q.x - p.x, dz = q.z - p.z;
      const l = Math.hypot(dx, dz) || 1;
      const nx = -dz / l, nz = dx / l;
      for (const side of [-1, 1]) {
        bedPos.push(p.x + nx * side * 3.2, p.y - 0.15, p.z + nz * side * 3.2);
        bedPos.push(q.x + nx * side * 3.2, q.y - 0.15, q.z + nz * side * 3.2);
      }
      bedIdx.push(i * 4, i * 4 + 2, i * 4 + 1, i * 4 + 1, i * 4 + 2, i * 4 + 3);
    }
    const bedGeo = new THREE.BufferGeometry();
    bedGeo.setAttribute('position', new THREE.Float32BufferAttribute(bedPos, 3));
    bedGeo.setIndex(bedIdx);
    bedGeo.computeVertexNormals();
    g.add(new THREE.Mesh(bedGeo, bedMat));
    // 枕木实例化
    const sleeperGeo = new THREE.BoxGeometry(4.6, 0.3, 0.6);
    const sleeperMat = new THREE.MeshStandardMaterial({ color: '#4b4239', roughness: 0.95 });
    const count = Math.floor(path.total / 7);
    const sleepers = new THREE.InstancedMesh(sleeperGeo, sleeperMat, count);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(1, 1, 1), p = new THREE.Vector3();
    for (let i = 0; i < count; i++) {
      const pt = samplePath(path, i / count);
      p.set(pt.x, pt.y - 0.02, pt.z);
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(-pt.dx, -pt.dz));
      m.compose(p, q, s);
      sleepers.setMatrixAt(i, m);
    }
    sleepers.instanceMatrix.needsUpdate = true;
    g.add(sleepers);
    this.world.root.add(g);
  }

  /* ---------- 海面航运 ---------- */

  _buildSeaLanes() {
    const ap = this.map.airports[0];
    const cx = ap.x, cz = ap.z;
    const N = 96;
    // 大陆型海洋沿方形世界边缘，群岛型海洋环绕主岛：两种轮廓都试，取深水覆盖率最高的
    const shapes = [
      { kind: 'circle', radii: [4500, 6500, 8500, 11000, 15000, 20000, 26000, 30000] },
      { kind: 'square', radii: [6000, 9000, 13000, 18000, 24000, 28500, 30000, 31000] }
    ];
    let best = null;
    for (const shape of shapes) {
      for (const R of shape.radii) {
        const pts = [];
        let deep = 0;
        for (let i = 0; i < N; i++) {
          const a = i / N * Math.PI * 2;
          const k = shape.kind === 'square'
            ? Math.max(Math.abs(Math.cos(a)), Math.abs(Math.sin(a))) : 1;
          const base = R / k;
          let chosenR = base, bestH = Infinity;
          for (let dr = -1800; dr <= 1800; dr += 400) {
            const rr = base + dr;
            const h = this.world.groundHeight(cx + Math.cos(a) * rr, cz + Math.sin(a) * rr);
            if (h < bestH) { bestH = h; chosenR = rr; }
          }
          const x = cx + Math.cos(a) * chosenR, z = cz + Math.sin(a) * chosenR;
          if (this.world.groundHeight(x, z) < -24) deep++;
          pts.push({ x, z, y: -16.2 });
        }
        const ratio = deep / N;
        const score = ratio - R * 0.000001;
        if (!best || score > best.score) best = { ratio, score, path: makePath(pts, true) };
        if (ratio >= 0.98) break;
      }
      if (best && best.ratio >= 0.98) break;
    }
    return best && best.ratio >= 0.75 ? [best.path] : [];
  }

  _buildShips() {
    const lanes = this.seaLanes;
    if (!lanes.length) return;
    const kinds = ['cargoShip', 'tankerShip', 'ferry', 'tugboat'];
    const labels = ['远洋集装箱货轮', '大型原油轮', '高速双体渡轮', '港口拖轮'];
    const radii = [80, 90, 36, 16];
    const count = IS_PHONE ? 8 : 13;
    for (let i = 0; i < count; i++) {
      const k = i % kinds.length;
      const dir = i % 2 ? 1 : -1;
      this._addEntity({
        kind: 'ship',
        name: `${SHIP_NAMES[i % SHIP_NAMES.length]} ${i + 1}`,
        model: kinds[k],
        radius: radii[k],
        path: lanes[0],
        t: (i / count + 0.07) % 1,
        dir,
        lane: (i % 3 - 1) * 55,
        speed: (kinds[k] === 'ferry' ? 16 : kinds[k] === 'tugboat' ? 11 : 9) + this.rand() * 4,
        cullDist: 20000,
        color: '#c04a3a',
        respawnDelay: 18
      });
    }
    // 内河渡轮 / 拖轮（若世界生成了河流路径）
    for (const rpath of (this.world.riverPaths || []).slice(0, 2)) {
      for (let i = 0; i < 2; i++) {
        this._addEntity({
          kind: 'ship',
          name: `内河航行船 ${i + 1}`,
          model: i ? 'tugboat' : 'ferry',
          radius: i ? 16 : 34,
          path: rpath,
          t: 0.2 + i * 0.45,
          dir: i ? -1 : 1,
          lane: 0,
          speed: 10,
          river: true,
          cullDist: 12000,
          color: '#4478a0',
          respawnDelay: 16
        });
      }
    }
  }

  /* ---------- 行人 ---------- */

  _buildRampPedestrians(ap) {
    // 起始机坪环绕巡逻的地勤/旅客：玩家下飞机即可看到并攻击，击毁后按倒计时重生
    const rw = ap.runways?.[0] || {};
    const rampX = ap.x + (rw.width || 60) / 2 + 82;
    const rampZ = ap.z + (rw.length || 3200) / 2 - 290;
    const loops = [
      { x: rampX - 12, z: rampZ - 72, r: 9 },
      { x: rampX + 38, z: rampZ - 74, r: 9 },
      { x: rampX + 94, z: rampZ - 40, r: 10 },
      { x: rampX + 102, z: rampZ + 26, r: 10 },
      { x: rampX + 60, z: rampZ + 78, r: 9 },
      { x: rampX - 18, z: rampZ + 66, r: 9 },
      { x: rampX - 42, z: rampZ - 10, r: 8 },
      { x: rampX + 78, z: rampZ + 10, r: 8 }
    ];
    const roles = ['地勤人员', '机场旅客', '机务工程师', '行李引导员', '塔台调度员'];
    const count = IS_PHONE ? 12 : 22;
    for (let i = 0; i < count; i++) {
      const s = loops[i % loops.length];
      const a0 = this.rand() * Math.PI * 2;
      const rr = s.r * (0.7 + this.rand() * 0.3);
      const pts = [];
      for (let k = 0; k < 14; k++) {
        const ang = a0 + k / 14 * Math.PI * 2;
        const x = s.x + Math.cos(ang) * rr;
        const z = s.z + Math.sin(ang) * rr;
        pts.push({ x, z, y: this.world.groundHeight(x, z) + 0.2 });
      }
      this._addEntity({
        kind: 'person',
        name: `${roles[i % roles.length]} ${i + 1}`,
        model: i % 3 === 0 ? 'woman' : 'man',
        radius: 2.2,
        path: makePath(pts, true),
        t: this.rand(),
        dir: i % 2 ? 1 : -1,
        lane: 0,
        speed: 1.6 + this.rand() * 1.1,
        cullDist: 1800,
        color: i % 2 ? '#e09146' : '#4e8fd0',
        respawnDelay: 7
      });
    }
  }

  _buildPedestrians() {
    const ap = this.map.airports[0];
    const cities = this.map.cities || [];
    this._buildRampPedestrians(ap);
    const spots = [
      { x: ap.x + 340, z: ap.z + 180, r: 70 },
      { x: ap.x - 320, z: ap.z - 220, r: 60 }
    ];
    for (const c of cities.slice(0, 3)) spots.push({ x: c.x, z: c.z, r: 90 });
    const count = IS_PHONE ? 10 : 18;
    for (let i = 0; i < count; i++) {
      const s = spots[i % spots.length];
      const a = this.rand() * Math.PI * 2;
      const rr = s.r * (0.4 + this.rand() * 0.6);
      const pts = [];
      for (let k = 0; k < 16; k++) {
        const ang = a + k / 16 * Math.PI * 2;
        const x = s.x + Math.cos(ang) * rr;
        const z = s.z + Math.sin(ang) * rr;
        pts.push({ x, z, y: this.world.groundHeight(x, z) + 0.2 });
      }
      this._addEntity({
        kind: 'person',
        name: i % 2 ? '机场旅客' : '地勤人员',
        model: i % 2 ? 'woman' : 'man',
        radius: 2.2,
        path: makePath(pts, true),
        t: this.rand(),
        dir: 1,
        lane: 0,
        speed: 1.3 + this.rand() * 0.8,
        cullDist: 3200,
        color: '#e09146',
        respawnDelay: 8
      });
    }
  }

  /* ---------- 地标建筑（可打击、可撞击） ---------- */

  _buildLandmarks() {
    const ap = this.map.airports[0];
    const cities = this.map.cities || [];
    const placements = [];

    // 风电场：主跑道侧后方，叶片旋转、远景辨识度极高
    const windSpots = [
      [ap.x + 4400, ap.z + 5600], [ap.x + 5100, ap.z + 6200],
      [ap.x + 5800, ap.z + 5300], [ap.x - 5200, ap.z - 5800]
    ];
    for (const [x, z] of windSpots) {
      placements.push({ model: 'turbine', name: '风力发电机', x, z, radius: 26, height: 85, width: 30 });
    }
    // 城市地标：玻璃办公楼、体育场、加油站、塔台
    const cityModels = ['office', 'stadium', 'tower', 'gas', 'office', 'gas'];
    for (let i = 0; i < Math.min(cities.length, 8); i++) {
      const c = cities[i];
      const a = i * 1.37 + 0.4;
      const x = c.x + Math.cos(a) * (c.r * 1.12);
      const z = c.z + Math.sin(a) * (c.r * 1.12);
      const m = cityModels[i % cityModels.length];
      const size = m === 'office' ? 42 : m === 'stadium' ? 90 : m === 'tower' ? 22 : 18;
      placements.push({ model: m, name: `${m === 'office' ? '商务中心' : m === 'stadium' ? '城市体育场' : m === 'tower' ? '地标观光塔' : '公路加油站'} ${i + 1}`,
        x, z, radius: size * 0.7, height: size, width: size });
    }
    // 港口设施：集装箱码头与港口起重机（沿海边）
    const sea = this.seaLanes[0];
    if (sea) {
      for (let k = 0; k < 4; k++) {
        const s = samplePath(sea, (k * 0.23 + 0.06) % 1);
        const dirX = s.x - ap.x, dirZ = s.z - ap.z;
        const d = Math.hypot(dirX, dirZ) || 1;
        const x = s.x - dirX / d * 260, z = s.z - dirZ / d * 260;
        const y = this.world.groundHeight(x, z);
        if (y < -15) continue; // 仍在海里则不硬塞建筑
        const m = k % 2 ? 'crane' : 'port';
        placements.push({ model: m, name: m === 'crane' ? '港口起重机' : '集装箱码头',
          x, z, radius: 38, height: 32, width: 55 });
      }
    }

    for (const p of placements) {
      // 避开跑道保护区
      if (this.world.isOverRunway(p.x, p.z)) continue;
      const y = this.world.groundHeight(p.x, p.z);
      const e = this._addEntity({
        kind: 'landmark',
        name: p.name,
        model: p.model,
        radius: p.radius,
        x: p.x, y, z: p.z,
        height: p.height,
        cullDist: Math.min(16000, (QUALITY_PRESET.cull || 3400) * 3),
        color: '#9aa9b6',
        respawnDelay: 26
      });
      e.holder.position.set(p.x, y, p.z);
      e.holder.rotation.y = this.rand() * Math.PI * 2;
      const collider = {
        name: p.name,
        minX: p.x - p.width * 0.5, maxX: p.x + p.width * 0.5,
        minY: y, maxY: y + p.height * 1.1,
        minZ: p.z - p.width * 0.5, maxZ: p.z + p.width * 0.5
      };
      this.world.buildingColliders = this.world.buildingColliders || [];
      this.world.buildingColliders.push(collider);
      e.collider = collider;
    }
  }

  /** 注册外部已建好的静态可打击物（如机坪停放飞机），纳入统一三阶段目标池 */
  registerStatic(opts) {
    const e = {
      name: opts.name,
      kind: opts.kind || 'parked-plane',
      radius: opts.radius || 12,
      x: opts.x, y: opts.y, z: opts.z,
      holder: opts.holder,
      visual: null,
      alive: true,
      respawnAt: 0,
      respawnDelay: opts.respawnDelay ?? 28,
      baseT: 0, yaw: 0, bob: 0,
      collider: null,
      hp: 3, maxHp: 3, stage: 0,
      external: true
    };
    e.ref = {
      id: `life-static-${this.entities.length}`,
      name: e.name,
      kind: e.kind,
      radius: e.radius,
      hitRadius: Math.max(16, (e.radius || 8) * 2.3),
      position: e.holder.position,
      alive: true,
      faction: 'neutral',
      hp: e.hp, maxHp: e.maxHp, stage: 0,
      provider: this,
      entity: e
    };
    this.entities.push(e);
    this.counts[e.kind] = (this.counts[e.kind] || 0) + 1;
    this.invalidateTargets();
    return e;
  }

  /** 移除外部静态目标（如停放飞机被登上后，避免与玩家飞机重复） */
  removeStatic(holder) {
    const i = this.entities.findIndex(x => x.external && x.holder === holder);
    if (i < 0) return false;
    const e = this.entities[i];
    this.world.damageFX?.remove(e.ref.id);
    e.alive = false;
    e.ref.alive = false;
    this.entities.splice(i, 1);
    this.counts[e.kind] = Math.max(0, (this.counts[e.kind] || 1) - 1);
    this.invalidateTargets();
    return true;
  }

  /* ---------- 统一目标接口 ---------- */

  /** 目标池按帧缓存：武器频繁查询时避免反复遍历数百个静态建筑 */
  invalidateTargets() { this._targetsDirty = true; }

  getTargets() {
    if (this._targetsDirty || !this._targets) {
      const out = [];
      for (const e of this.entities) {
        if (!e.alive) continue;
        // 聚落建筑按集群距离剔除，被剔除的集群不进入打击目标池
        if (e.kind === 'building' && e.holder.parent && !e.holder.parent.visible) continue;
        out.push(e.ref);
      }
      this._targets = out;
      this._targetsDirty = false;
    }
    return this._targets;
  }

  checkHit(worldPos, radius = 0) {
    let best = null, bestD = Infinity;
    for (const e of this.entities) {
      if (!e.alive) continue;
      if (e.kind === 'building') {
        if (e.holder.parent && !e.holder.parent.visible) continue;
        // 建筑按立体包围盒判定：撞到屋顶或楼身都算命中，而不只是楼底锚点
        const dx = e.holder.position.x - worldPos.x;
        const dz = e.holder.position.z - worldPos.z;
        const top = e.holder.position.y + (e.height || 24);
        const dy = Math.max(e.holder.position.y - worldPos.y, 0, worldPos.y - top);
        const d = Math.hypot(dx, dy, dz);
        if (d < e.radius + radius && d < bestD) {
          bestD = d;
          best = e.ref;
        }
        continue;
      }
      const d = e.holder.position.distanceTo(worldPos);
      // 高度差按实体自身高度放宽（地标很高，空中擦过塔顶也算命中）
      const extraY = e.kind === 'landmark' ? (e.height || 30) * 0.5 : 0;
      if (d < e.radius + radius + extraY && d < bestD) {
        bestD = d;
        best = e.ref;
      }
    }
    return best;
  }

  /** 持续特效的挂点高度与整体缩放（按目标类型/尺寸） */
  _fxY(e) {
    switch (e.kind) {
      case 'person': return 2.1;
      case 'car': return 2.0;
      case 'train': return 3.4;
      case 'ship': return 13;
      case 'landmark': return (e.height || 30) * 0.82;
      case 'building': return (e.height || 24) * 0.78;
      case 'parked-plane': return 4.5;
      case 'parked-car': return 1.8;
      default: return 2;
    }
  }

  _fxScale(e) {
    switch (e.kind) {
      case 'person': return 0.55;
      case 'car': return 1.0;
      case 'train': return 1.35;
      case 'ship': return 2.6;
      case 'landmark': return Math.max(2.0, (e.width || e.radius * 2 || 30) * 0.085);
      case 'building': return Math.max(1.4, Math.min(4.2, (e.width || 24) * 0.085));
      case 'parked-plane': return 3.8;
      case 'parked-car': return 1.0;
      default: return 1;
    }
  }

  /** 三阶段受击：冒烟 → 着火 → 爆炸击毁 */
  applyHit(target, damage = 1, pos = null, source = 'player') {
    const e = this.entities.find(x => x.ref === target || x === target);
    if (!e || !e.alive) return { destroyed: false, stage: 0, hp: 0, maxHp: 3, skipped: true };
    e.hp = Math.max(0, e.hp - Math.max(0.5, damage));
    if (e.hp <= 0) {
      this.destroy(target);
      return { destroyed: true, stage: 3, hp: 0, maxHp: e.maxHp };
    }
    e.stage = stageFromHp(e.hp, e.maxHp);
    e.ref.hp = e.hp;
    e.ref.stage = e.stage;
    this.world.damageFX?.setStage(e.ref, e.holder, e.stage, { y: this._fxY(e), scale: this._fxScale(e) });
    return { destroyed: false, stage: e.stage, hp: e.hp, maxHp: e.maxHp };
  }

  destroy(target) {
    const e = this.entities.find(x => x.ref === target || x === target);
    if (!e || !e.alive) return false;
    this.world.damageFX?.remove(e.ref.id);
    e.alive = false;
    e.ref.alive = false;
    e.onDestroy?.();
    if (!e.onDestroy) e.holder.visible = false;
    e.respawnAt = this.clock + (e.respawnDelay || 12);
    this.invalidateTargets();
    if (e.collider) {
      const arr = this.world.buildingColliders;
      const i = arr.indexOf(e.collider);
      if (i >= 0) arr.splice(i, 1);
    }
    return true;
  }

  _respawn(e) {
    if (e.noRespawn) return;
    e.alive = true;
    e.ref.alive = true;
    e.hp = e.maxHp;
    e.stage = 0;
    e.ref.hp = e.hp;
    e.ref.stage = 0;
    e.holder.visible = true;
    e.onRespawn?.();
    this.invalidateTargets();
    if (e.collider) {
      this.world.buildingColliders = this.world.buildingColliders || [];
      if (!this.world.buildingColliders.includes(e.collider)) this.world.buildingColliders.push(e.collider);
    }
  }

  /* ---------- 每帧更新 ---------- */

  update(dt, focus) {
    this.clock += dt;
    for (const e of this.entities) {
      // 静态建筑无需每帧遍历：集群显隐由 SettlementSystem 管理
      if (e.external && e.kind === 'building') continue;
      if (!e.alive) {
        if (e.noRespawn) continue;
        if (this.clock >= e.respawnAt) this._respawn(e);
        else continue;
      }
      if (e.path) {
        const dist = (e.speed * dt) / Math.max(e.path.total, 1) * e.dir;
        e.baseT = (e.baseT + dist + 1) % 1;
        // 列车编组：各车厢沿同一条轨道保持固定间距
        if (e.kind === 'train') {
          e.t = (e.baseT + e.spacing * e.dir / e.path.total + 1) % 1;
        } else {
          e.t = e.baseT;
        }
        const pt = samplePath(e.path, e.t);
        const nx = -pt.dz, nz = pt.dx;
        const x = pt.x + nx * e.lane;
        const z = pt.z + nz * e.lane;
        const y = e.river ? pt.y + 0.4 : (e.kind === 'ship' ? -16.2 : pt.y);
        e.holder.position.set(x, y, z);
        const yaw = Math.atan2(-pt.dx * e.dir, -pt.dz * e.dir);
        let dyaw = yaw - e.yaw;
        while (dyaw > Math.PI) dyaw -= Math.PI * 2;
        while (dyaw < -Math.PI) dyaw += Math.PI * 2;
        e.yaw = e.initialized ? e.yaw + dyaw * Math.min(1, dt * 5) : yaw;
        e.holder.rotation.y = e.yaw;
        e.initialized = true;
        if (e.kind === 'ship') {
          e.holder.position.y += Math.sin(this.clock * 1.4 + e.bob) * 0.55;
          e.holder.rotation.z = Math.sin(this.clock * 1.1 + e.bob) * 0.018;
        } else if (e.kind === 'person') {
          e.holder.position.y += Math.abs(Math.sin(this.clock * 5 + e.bob)) * 0.08;
        }
      }
      // 距离剔除：外部静态目标常驻可见，停放飞机由 alive 控制；聚落建筑由集群显隐控制
      if (e.external) {
        if (e.kind !== 'building') e.holder.visible = e.alive;
        continue;
      }
      const d = focus ? Math.hypot(e.holder.position.x - focus.x, e.holder.position.z - focus.z) : 0;
      const cullDist = (e.cullDist || this.cullDist) * (e.holder.visible ? 1.18 : 1);
      e.holder.visible = d < cullDist;
      // 风车叶轮缓慢转动（用整个模型绕 Y 转不合适，改由 placeholder 之外的叶片节点驱动）
      if (e.model === 'turbine' && e.visual?.userData?.rotor) {
        e.visual.userData.rotor.rotation.z += dt * 0.7;
      }
    }
  }

  dispose() {
    this.root.parent?.remove(this.root);
    this.root.clear();
    this.entities = [];
    this.templates.clear();
    this._loadQueue = [];
  }
}
