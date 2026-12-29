import * as THREE from 'three';
import { RACE_CARS, getVehicleById } from './config.js';
import { loadGLB } from './gltf-loader.js';
import { normalizeProp } from './preview.js';
import { buildKartMesh } from './kart-mesh.js';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const wrapPi = (a) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

/** 赛车跑道中心线控制点：位于 XM 机场东侧约 1.0~1.9 km 的平坦无林草地，距跑道 ≥ 800m */
const TRACK_CONTROL = [
  [1300, 220], [1620, 160], [1720, -140], [1690, -560],
  [1470, -850], [1080, -830], [950, -470], [1050, -110],
  [930, 250], [1080, 500], [1360, 520]
];

/**
 * 增量赛道：贴地生成闭环路面、路缘、标线、护栏与起终点门，
 * 只向 world.root 追加一个 Group，不改地形、跑道、机场与任务判定。
 */
export class RaceTrack {
  constructor(world) {
    this.world = world;
    this.group = new THREE.Group();
    this.group.name = 'RaceTrackGroup';
    this.width = 20;
    this.points = [];
    this.totalLength = 0;
    this.checkpoints = [];
    this.boostPads = [];
    this.built = false;
  }

  /** Catmull-Rom 闭环采样 → 按弧长等距重采样，保证检查点与贴图间距均匀 */
  _buildCenterline() {
    const ctrl = TRACK_CONTROL.map(([x, z]) => new THREE.Vector2(x, z));
    const raw = [];
    const sub = 32;
    const n = ctrl.length;
    for (let i = 0; i < n; i++) {
      const p0 = ctrl[(i - 1 + n) % n], p1 = ctrl[i],
        p2 = ctrl[(i + 1) % n], p3 = ctrl[(i + 2) % n];
      for (let k = 0; k < sub; k++) {
        const t = k / sub, t2 = t * t, t3 = t2 * t;
        const x = 0.5 * ((2 * p1.x) + (-p0.x + p2.x) * t +
          (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
          (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3);
        const z = 0.5 * ((2 * p1.y) + (-p0.y + p2.y) * t +
          (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
          (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3);
        raw.push(new THREE.Vector2(x, z));
      }
    }
    const cum = [0];
    for (let i = 1; i <= raw.length; i++) {
      const a = raw[i - 1], b = raw[i % raw.length];
      cum.push(cum[i - 1] + a.distanceTo(b));
    }
    this.totalLength = cum[raw.length];
    const count = 240;
    const pts = [];
    let j = 0;
    for (let i = 0; i < count; i++) {
      const target = i / count * this.totalLength;
      while (j < raw.length - 1 && cum[j + 1] < target) j++;
      const seg = Math.max(1e-6, cum[j + 1] - cum[j]);
      const f = (target - cum[j]) / seg;
      const a = raw[j], b = raw[(j + 1) % raw.length];
      pts.push(new THREE.Vector2(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f));
    }
    const gh = (x, z) => this.world.groundHeight(x, z);
    this.points = pts.map((p, i) => {
      const prev = pts[(i - 1 + count) % count], next = pts[(i + 1) % count];
      // 切线方向（前进方向），heading 与游戏车辆 yaw 一致：前进 = (-sin yaw, -cos yaw)
      const tx = next.x - prev.x, tz = next.y - prev.y;
      const len = Math.hypot(tx, tz) || 1;
      const heading = Math.atan2(-tx / len, -tz / len);
      return { x: p.x, z: p.y, y: gh(p.x, p.y), heading, s: i / count * this.totalLength };
    });
  }

  /** 将落在赛道 26m 内的树木实例缩放到 0，避免树干穿透路面（不影响其他区域） */
  _clearTrees() {
    const mat = new THREE.Matrix4();
    const pos = new THREE.Vector3(), quat = new THREE.Quaternion(), scl = new THREE.Vector3();
    const zero = new THREE.Matrix4().makeScale(0, 0, 0);
    for (const im of this.world.trees || []) {
      if (!im.isInstancedMesh) continue;
      let changed = false;
      for (let i = 0; i < im.count; i++) {
        im.getMatrixAt(i, mat);
        mat.decompose(pos, quat, scl);
        if (scl.x < 1e-4) continue;
        const near = this.nearestOnTrack(pos.x, pos.z);
        if (near.dist > 26) continue;
        im.setMatrixAt(i, zero);
        changed = true;
      }
      if (changed) im.instanceMatrix.needsUpdate = true;
    }
  }

  /** 合并生成贴地路面 + 红白路缘（1 draw call） */
  _buildRoad() {
    const pts = this.points, n = pts.length;
    const half = this.width / 2, curb = 1.4;
    const asphalt = new THREE.Color('#3b4249'), curbA = new THREE.Color('#e54b4b'), curbB = new THREE.Color('#f3f4f6');
    const pos = [], col = [], idx = [];
    const pushQuad = (a, b, c, d, color) => {
      const base = pos.length / 3;
      for (const v of [a, b, c, d]) { pos.push(v[0], v[1], v[2]); col.push(color.r, color.g, color.b); }
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    };
    for (let i = 0; i < n; i++) {
      const p = pts[i], q = pts[(i + 1) % n];
      const nx = Math.cos(p.heading), nz = -Math.sin(p.heading);
      const qnx = Math.cos(q.heading), qnz = -Math.sin(q.heading);
      const lift = 0.16;
      const pL = [p.x - nx * half, p.y + lift, p.z - nz * half];
      const pR = [p.x + nx * half, p.y + lift, p.z + nz * half];
      const qL = [q.x - qnx * half, q.y + lift, q.z - qnz * half];
      const qR = [q.x + qnx * half, q.y + lift, q.z + qnz * half];
      pushQuad(pL, pR, qR, qL, asphalt);
      const cCol = (i % 4 < 2) ? curbA : curbB;
      const pLL = [p.x - nx * (half + curb), p.y + lift + 0.02, p.z - nz * (half + curb)];
      const qLL = [q.x - qnx * (half + curb), q.y + lift + 0.02, q.z - qnz * (half + curb)];
      const pRR = [p.x + nx * (half + curb), p.y + lift + 0.02, p.z + nz * (half + curb)];
      const qRR = [q.x + qnx * (half + curb), q.y + lift + 0.02, q.z + qnz * (half + curb)];
      pushQuad(pLL, pL, qL, qLL, cCol);
      pushQuad(pR, pRR, qRR, qR, cCol);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.92, metalness: 0.02, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2
    }));
    mesh.receiveShadow = true;
    mesh.name = 'race-road';
    this.group.add(mesh);
  }

  /** 中心虚线 + 护栏立柱（InstancedMesh，2 draw call） */
  _buildMarkings() {
    const pts = this.points, n = pts.length;
    const dashGeo = new THREE.PlaneGeometry(0.55, 5.2).rotateX(-Math.PI / 2);
    const dashMat = new THREE.MeshBasicMaterial({ color: '#f7f2d8', polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -4 });
    const dashCount = Math.floor(n / 3);
    const dashes = new THREE.InstancedMesh(dashGeo, dashMat, dashCount);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(1, 1, 1);
    let k = 0;
    for (let i = 0; i < n && k < dashCount; i += 3) {
      const p = pts[i];
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), p.heading);
      m.compose(new THREE.Vector3(p.x, p.y + 0.20, p.z), q, s);
      dashes.setMatrixAt(k++, m);
    }
    dashes.count = k;
    dashes.instanceMatrix.needsUpdate = true;
    dashes.name = 'race-dashes';
    this.group.add(dashes);

    // 护栏：两侧立柱 + 连续横梁（合并为 1 个几何，避免大量 draw call）
    const postGeo = new THREE.BoxGeometry(0.28, 1.35, 0.28);
    const postCount = Math.floor(n / 2) * 2;
    const posts = new THREE.InstancedMesh(postGeo, new THREE.MeshStandardMaterial({ color: '#e9eef4', roughness: 0.6 }), postCount);
    const barPos = [], barIdx = [];
    let pi = 0;
    const half = this.width / 2 + 3.1;
    const quat = new THREE.Quaternion();
    for (let i = 0; i < n; i += 2) {
      const p = pts[i], p2 = pts[(i + 2) % n];
      const nx = Math.cos(p.heading), nz = -Math.sin(p.heading);
      const qnx = Math.cos(p2.heading), qnz = -Math.sin(p2.heading);
      for (const side of [-1, 1]) {
        const x = p.x + nx * half * side, z = p.z + nz * half * side;
        m.compose(new THREE.Vector3(x, p.y + 0.72, z), quat.setFromAxisAngle(new THREE.Vector3(0, 1, 0), p.heading), s);
        if (pi < postCount) posts.setMatrixAt(pi++, m);
        // 横梁带（高 0.35m，位于 0.9~1.25m）
        const a = [x, p.y + 0.90, z], b = [x, p.y + 1.25, z];
        const c = [p2.x + qnx * half * side, p2.y + 1.25, p2.z + qnz * half * side];
        const d = [p2.x + qnx * half * side, p2.y + 0.90, p2.z + qnz * half * side];
        const base = barPos.length / 3;
        for (const v of [a, b, c, d]) barPos.push(v[0], v[1], v[2]);
        barIdx.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    }
    posts.count = pi;
    posts.instanceMatrix.needsUpdate = true;
    posts.name = 'race-posts';
    this.group.add(posts);
    const barGeo = new THREE.BufferGeometry();
    barGeo.setAttribute('position', new THREE.Float32BufferAttribute(barPos, 3));
    barGeo.setIndex(barIdx);
    barGeo.computeVertexNormals();
    const bar = new THREE.Mesh(barGeo, new THREE.MeshStandardMaterial({
      color: '#f2f5f8', roughness: 0.55, side: THREE.DoubleSide
    }));
    bar.name = 'race-rails';
    this.group.add(bar);
  }

  /** 起点/终点拱门与地面格子线 */
  _buildStartGate() {
    const p = this.points[0];
    const g = new THREE.Group();
    const nx = Math.cos(p.heading), nz = -Math.sin(p.heading);
    const span = this.width + 8;
    const pillarMat = new THREE.MeshStandardMaterial({ color: '#1f2937', roughness: 0.5, metalness: 0.3 });
    const bannerMat = new THREE.MeshStandardMaterial({ color: '#ff8f43', emissive: '#a84c00', emissiveIntensity: 0.35, roughness: 0.4 });
    for (const s of [-1, 1]) {
      const pil = new THREE.Mesh(new THREE.BoxGeometry(1.2, 11, 1.2), pillarMat);
      pil.position.set(nx * span / 2 * s, p.y + 5.5, nz * span / 2 * s);
      g.add(pil);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(span + 1.2, 2.4, 1.1), bannerMat);
    beam.position.set(0, p.y + 10.2, 0);
    beam.rotation.y = p.heading;
    g.add(beam);
    const grid = new THREE.Mesh(
      new THREE.PlaneGeometry(this.width, 3.6).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: '#f8fafc', transparent: true, opacity: 0.9, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -6 })
    );
    grid.position.set(0, p.y + 0.22, 0);
    grid.rotation.y = p.heading;
    g.add(grid);
    g.position.set(p.x, 0, p.z);
    g.name = 'race-start-gate';
    this.group.add(g);
  }

  build() {
    if (this.built) return this.group;
    this._buildCenterline();
    this._clearTrees();
    this._buildRoad();
    this._buildMarkings();
    this._buildStartGate();
    this.built = true;
    return this.group;
  }

  /** 按弧长比例 t ∈ [0,1) 取赛道点与朝向 */
  sample(t) {
    const n = this.points.length;
    const f = ((t % 1) + 1) % 1 * n;
    const i = Math.floor(f), j = (i + 1) % n, k = f - i;
    const a = this.points[i], b = this.points[j];
    return {
      x: a.x + (b.x - a.x) * k,
      z: a.z + (b.z - a.z) * k,
      y: a.y + (b.y - a.y) * k,
      heading: a.heading + wrapPi(b.heading - a.heading) * k,
      s: ((t % 1) + 1) % 1 * this.totalLength
    };
  }

  /** 最近赛道投影：返回横向距离、弧长、左右符号与切线朝向 */
  nearestOnTrack(x, z, hint = -1) {
    const pts = this.points, n = pts.length;
    let bestD2 = Infinity, bestIdx = 0, bestF = 0;
    const scan = (i) => {
      const a = pts[i], b = pts[(i + 1) % n];
      const dx = b.x - a.x, dz = b.z - a.z;
      const len2 = dx * dx + dz * dz || 1;
      const f = clamp(((x - a.x) * dx + (z - a.z) * dz) / len2, 0, 1);
      const px = a.x + dx * f, pz = a.z + dz * f;
      const d2 = (x - px) ** 2 + (z - pz) ** 2;
      if (d2 < bestD2) { bestD2 = d2; bestIdx = i; bestF = f; }
    };
    if (hint >= 0) {
      for (let k = -14; k <= 14; k++) scan((hint + k + n) % n);
      if (bestD2 > 70 * 70) { bestD2 = Infinity; for (let i = 0; i < n; i++) scan(i); }
    } else {
      for (let i = 0; i < n; i++) scan(i);
    }
    const a = pts[bestIdx], b = pts[(bestIdx + 1) % n];
    const px = a.x + (b.x - a.x) * bestF, pz = a.z + (b.z - a.z) * bestF;
    const nx = Math.cos(a.heading), nz = -Math.sin(a.heading);
    const lateral = (x - px) * nx + (z - pz) * nz;
    return {
      dist: Math.sqrt(bestD2), lateral, idx: bestIdx,
      s: (bestIdx + bestF) / n * this.totalLength,
      heading: a.heading + wrapPi(b.heading - a.heading) * bestF,
      x: px, z: pz, y: a.y + (b.y - a.y) * bestF
    };
  }

  /** 起跑格位置：起点线后方按名次交错排列 */
  getGridSlot(slot = 0) {
    const back = 18 + slot * 13;
    const t = 1 - back / this.totalLength;
    const p = this.sample(t);
    const nx = Math.cos(p.heading), nz = -Math.sin(p.heading);
    const side = (slot % 2 === 0 ? -1 : 1) * 3.6;
    return { x: p.x + nx * side, y: p.y, z: p.z + nz * side, heading: p.heading };
  }

  dispose() {
    if (this.group.parent) this.group.parent.remove(this.group);
    this.group.traverse(o => {
      if (o.isMesh) {
        o.geometry?.dispose?.();
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (const m of mats) m?.dispose?.();
      }
    });
    this.built = false;
  }
}

/** 按需加载赛车模型（GLB 经 Meshopt + 归一化；卡通车直接程序化构建） */
export async function loadRaceCarModel(cfg) {
  if (cfg.kart) return buildKartMesh(cfg);
  const model = await normalizeProp(cfg.model, 9.5, cfg.yawOffset || 0);
  const holder = new THREE.Group();
  holder.add(model);
  return holder;
}

/**
 * M1 竞速控制器：自由试驾运动学与追尾相机，
 * 后续阶段在此基础上叠加漂移集气、氮气、检查点计时与 AI 对手。
 */
export class RaceController {
  constructor({ scene, world, camera, track, onEvent }) {
    this.scene = scene;
    this.world = world;
    this.camera = camera;
    this.track = track;
    this.onEvent = onEvent || null;
    this.active = false;
    this.car = null;
    this.config = null;
    this.speed = 0;
    this.yaw = 0;
    this.velYaw = 0;
    this.slip = 0;
    this.input = { dx: 0, dy: 0, handbrake: false, nitro: false };
    this.camPos = new THREE.Vector3();
    this.camLook = new THREE.Vector3();
    this.trackHint = -1;
    this.elapsed = 0;
    // 预留给后续阶段的玩法状态
    this.mode = 'free';
    this.lap = 0;
    this.totalLaps = 3;
    this.cpIndex = 0;
    this.nitro = 0;
    this.nitroTier = 0;
    this.nitroTimer = 0;
    this.driftScore = 0;
    this.driftTime = 0;
  }

  start({ car, config, mode = 'free', slot = 0 }) {
    if (!car || !this.track?.built) return false;
    this.car = car;
    this.config = config || getVehicleById(car.userData?.vehicleConfig?.id || RACE_CARS[0].id);
    this.mode = mode;
    this.active = true;
    this.speed = 0;
    this.slip = 0;
    this.elapsed = 0;
    this.trackHint = -1;
    // 无论自由试驾还是计时赛，只要赛道已就绪就落在起跑格，绝不占用机场跑道
    const start = this.track?.built ? this.track.getGridSlot(slot) : {
      x: car.position.x, y: this.world.groundHeight(car.position.x, car.position.z),
      z: car.position.z, heading: car.rotation.y
    };
    this.yaw = this.velYaw = start.heading;
    car.position.set(start.x, start.y + 0.16, start.z);
    car.rotation.y = this.yaw;
    this.camPos.set(start.x + Math.sin(this.yaw) * 19, start.y + 7.5, start.z + Math.cos(this.yaw) * 19);
    this.camLook.set(start.x - Math.sin(this.yaw) * 6, start.y + 1.8, start.z - Math.cos(this.yaw) * 6);
    this.snapCamera();
    return true;
  }

  stop() {
    this.active = false;
    this.car = null;
    this.speed = 0;
    this.input = { dx: 0, dy: 0, handbrake: false, nitro: false };
  }

  setInput({ dx = 0, dy = 0, handbrake = false, nitro = false } = {}) {
    this.input.dx = clamp(dx, -1, 1);
    this.input.dy = clamp(dy, -1, 1);
    this.input.handbrake = !!handbrake;
    this.input.nitro = !!nitro;
  }

  snapCamera() {
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
  }

  update(dt) {
    if (!this.active || !this.car) return;
    dt = Math.min(dt, 0.05);
    this.elapsed += dt;
    const cfg = this.config || RACE_CARS[0];
    const { dx, dy } = this.input;
    const maxSpeed = cfg.maxSpeed || 70;
    const accel = cfg.accel || 32;
    const turnRate = cfg.turnRate || 1.9;
    // 前进/倒车与阻力
    this.speed = clamp(
      this.speed + dy * accel * dt - Math.sign(this.speed) * 3.2 * dt,
      -maxSpeed * 0.22, maxSpeed
    );
    if (Math.abs(dy) < 0.02) this.speed *= Math.max(0, 1 - 2.2 * dt);
    // 低速转向收敛，高速转向略收敛，保证稳定好开
    if (Math.abs(dx) > 0.02) {
      const steerFactor = clamp(Math.abs(this.speed) / 8 + 0.12, 0, 1) * (1 - clamp(Math.abs(this.speed) / maxSpeed, 0, 1) * 0.28);
      this.yaw = wrapPi(this.yaw - dx * turnRate * steerFactor * dt);
    }
    this.velYaw = this.yaw;
    const p = this.car.position;
    p.x += -Math.sin(this.velYaw) * this.speed * dt;
    p.z += -Math.cos(this.velYaw) * this.speed * dt;
    p.y = this.world.groundHeight(p.x, p.z) + 0.16;
    this.car.rotation.y = this.yaw;
    const near = this.track.nearestOnTrack(p.x, p.z, this.trackHint);
    this.trackHint = near.idx;

    // 追尾相机：随车速略微拉远并抬高，视野更开阔
    const dist = 17 + Math.abs(this.speed) * 0.10;
    this.camPos.lerp(new THREE.Vector3(
      p.x + Math.sin(this.yaw) * dist, p.y + 7.2 + Math.abs(this.speed) * 0.02,
      p.z + Math.cos(this.yaw) * dist
    ), Math.min(1, dt * 6.5));
    this.camLook.lerp(new THREE.Vector3(
      p.x - Math.sin(this.yaw) * 7, p.y + 1.9, p.z - Math.cos(this.yaw) * 7
    ), Math.min(1, dt * 9));
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
    const fov = 62 + clamp(Math.abs(this.speed) / maxSpeed, 0, 1) * 5;
    if (Math.abs(this.camera.fov - fov) > 0.05) {
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
    }
  }

  getHudState() {
    return {
      active: this.active, mode: this.mode, speed: this.speed,
      lap: this.lap, totalLaps: this.totalLaps, elapsed: this.elapsed,
      nitro: this.nitro, nitroTier: this.nitroTier, nitroTimer: this.nitroTimer,
      driftScore: this.driftScore, drifting: this.driftTime > 0,
      offTrack: this.trackHint >= 0 ? this.track.nearestOnTrack(this.car?.position.x || 0, this.car?.position.z || 0, this.trackHint).dist > this.track.width * 0.8 : false
    };
  }
}
