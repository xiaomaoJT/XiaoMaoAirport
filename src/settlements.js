import * as THREE from 'three';
import { QUALITY_PRESET } from './device.js';

/**
 * 聚落系统：城市楼群、住宅小区与乡村房屋
 *
 * 全部使用 Mint CC0 真实建筑 GLB（Meshopt + WebP 压缩），按「集群」用 InstancedMesh
 * 批量渲染：每个集群 1~4 个 draw call，仅渲染相机附近集群，兼顾精致与流畅。
 * 每栋建筑注册为统一三阶段可打击目标：反潜导弹命中即着火，继续轰炸则塌陷成焦黑残骸。
 */
const ASSETS = {
  tower: { url: './models/apartment-tower.glb', height: 78 },
  city: { url: './models/city-building.glb', height: 54 },
  apartment: { url: './models/residential-apartment.glb', height: 34 },
  house: { url: './models/suburban-house.glb', height: 11 },
  villa: { url: './models/modern-villa.glb', height: 12 }
};

const PALETTE = ['#ffffff', '#f3f0e9', '#e7edf3', '#f4e9dd', '#e4ebf0', '#efe4d8'];
const CHARRED = new THREE.Color('#3b3735');

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 将量化（Int16/Int8 归一化）顶点转为 Float32，避免 applyMatrix4 写回时坐标被钳位到 ±1 */
function ensureFloatGeometry(geo) {
  for (const name of ['position', 'normal']) {
    const attr = geo.getAttribute(name);
    if (!attr || attr.array instanceof Float32Array || attr.itemSize !== 3) continue;
    const arr = new Float32Array(attr.count * 3);
    for (let i = 0; i < attr.count; i++) {
      arr[i * 3] = attr.getX(i);
      arr[i * 3 + 1] = attr.getY(i);
      arr[i * 3 + 2] = attr.getZ(i);
    }
    geo.setAttribute(name, new THREE.BufferAttribute(arr, 3, false));
  }
  return geo;
}

export class SettlementSystem {
  constructor(world, scene, rand) {
    this.world = world;
    this.scene = scene;
    this.rand = rand || mulberry32((world.map?.seed || 1) + 7717);
    this.root = new THREE.Group();
    this.root.name = 'settlements';
    scene.add(this.root);
    this.clusters = [];
    this.templates = new Map();
    this.citySpecs = [];
    this.buildingCount = 0;
    this.destroyedCount = 0;
    this.started = false;
    this.ready = Promise.resolve();
  }

  /** 首帧渲染完成后再渐进加载建筑，避免与启动期 50+ GLB / HDR PMREM 争抢主线程 */
  start() {
    if (this.started) return;
    this.started = true;
    this.ready = this._init();
  }

  /** 收集城市楼群选址（由 world.buildCities 提供，保持与台地基座一致） */
  addCitySpecs(specs) {
    this.citySpecs.push(...specs);
  }

  async _init() {
    const { createGLTFLoader } = await import('./gltf-loader.js');
    const loader = createGLTFLoader();
    const keys = Object.keys(ASSETS);
    // 串行 + 让出主线程：每载入一栋模板立即让浏览器处理其他任务，杜绝加载进度卡死
    for (const key of keys) {
      const spec = ASSETS[key];
      try {
        const gltf = await loader.loadAsync(spec.url);
        const root = gltf.scene;
        root.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(root);
        const size = box.getSize(new THREE.Vector3());
        const scale = spec.height / Math.max(0.001, size.y);
        const ox = (box.min.x + box.max.x) * 0.5;
        const oz = (box.min.z + box.max.z) * 0.5;
        const toUnit = new THREE.Matrix4()
          .makeTranslation(-ox * scale, -box.min.y * scale, -oz * scale)
          .multiply(new THREE.Matrix4().makeScale(scale, scale, scale));
        let geo = null, mat = null;
        root.traverse(o => {
          if (!o.isMesh || !o.geometry) return;
          if (!geo) {
            geo = ensureFloatGeometry(o.geometry.clone());
            geo.applyMatrix4(toUnit.clone().multiply(o.matrixWorld));
            mat = o.material.clone();
          }
        });
        if (geo && Number.isFinite(geo.attributes.position.count)) {
          geo.computeBoundingBox();
          const bb = geo.boundingBox;
          const width = Math.max(bb.max.x - bb.min.x, bb.max.z - bb.min.z);
          mat.envMapIntensity = 0.95;
          if (mat.roughness !== undefined) mat.roughness = Math.min(0.92, Math.max(0.45, mat.roughness));
          this.templates.set(key, { key, geo, mat, height: spec.height, width, radius: width * 0.55 });
        }
      } catch (_) { /* 单个模型失败不影响其他建筑 */ }
      await new Promise(r => setTimeout(r, 0));
    }
    if (!this.templates.size) return;
    this._build();
  }

  _flatEnough(x, z, baseY, tol = 18) {
    const gh = this.world.groundHeight.bind(this.world);
    const h = gh(x, z);
    if (h < 4) return null;
    if (Math.abs(h - baseY) > tol) return null;
    const slope = Math.abs(gh(x + 30, z) - h) + Math.abs(gh(x, z + 30) - h);
    if (slope > 26) return null;
    const fd = this.world.forestDensityFn?.(x, z) ?? 0;
    if (fd > 0.36) return null;
    return h;
  }

  _newCluster(name, cx, cz) {
    const group = new THREE.Group();
    group.name = `settlement-${name}`;
    this.root.add(group);
    const cluster = { name, group, center: new THREE.Vector3(cx, 0, cz), items: [], meshes: [] };
    this.clusters.push(cluster);
    return cluster;
  }

  /** 在集群中摆放一栋建筑并登记为可打击目标 */
  _place(cluster, key, x, y, z, yaw, sx, sy, sz, name) {
    const tpl = this.templates.get(key);
    if (!tpl) return;
    const color = new THREE.Color(PALETTE[Math.floor(this.rand() * PALETTE.length)]);
    const item = { cluster, key, x, y, z, yaw, sx, sy, sz, color, name, instances: [] };
    cluster.items.push(item);
    this.buildingCount++;

    // 轻量锚点：承载 DamageFX 火焰挂点与统一目标契约，自身不产生渲染开销
    const holder = new THREE.Group();
    holder.name = name;
    holder.position.set(x, y, z);
    holder.matrixAutoUpdate = false; // 静态建筑无需每帧重算矩阵
    holder.updateMatrix();
    cluster.group.add(holder);
    const height = tpl.height * sy;
    const width = tpl.width * Math.max(sx, sz);
    const e = this.world.life?.registerStatic({
      name, kind: 'building', radius: Math.max(9, width * 0.42),
      x, y, z, holder, respawnDelay: 0
    });
    if (e) {
      e.height = height;
      e.width = width;
      e.ref.height = height;
      e.ref.width = width;
      e.noRespawn = true;
      e.ref.hitRadius = Math.max(20, width * 1.35);
      e.onDestroy = () => {
        this.destroyedCount++;
        for (const inst of item.instances) {
          const m = inst.baseMatrix.clone();
          const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
          m.decompose(p, q, s);
          s.y *= 0.18;
          p.y -= height * 0.41;
          m.compose(p, q, s);
          inst.mesh.setMatrixAt(inst.index, m);
          inst.mesh.instanceMatrix.needsUpdate = true;
          inst.mesh.setColorAt(inst.index, CHARRED);
          if (inst.mesh.instanceColor) inst.mesh.instanceColor.needsUpdate = true;
        }
      };
      e.onRespawn = () => {
        for (const inst of item.instances) {
          inst.mesh.setMatrixAt(inst.index, inst.baseMatrix);
          inst.mesh.setColorAt(inst.index, item.color);
          inst.mesh.instanceMatrix.needsUpdate = true;
          if (inst.mesh.instanceColor) inst.mesh.instanceColor.needsUpdate = true;
        }
      };
    }
  }

  /** 按模板把集群内所有建筑烘成 InstancedMesh（每模板 1 个 draw call） */
  _finalizeCluster(cluster) {
    const byKey = new Map();
    for (const item of cluster.items) {
      if (!byKey.has(item.key)) byKey.set(item.key, []);
      byKey.get(item.key).push(item);
    }
    for (const [key, items] of byKey) {
      const tpl = this.templates.get(key);
      const mesh = new THREE.InstancedMesh(tpl.geo, tpl.mat, items.length);
      mesh.name = `settlement-inst-${cluster.name}-${key}`;
      mesh.castShadow = false; // 聚落建筑只接收阴影，避免大量实例重复进入阴影 pass
      mesh.receiveShadow = true;
      const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3();
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), it.yaw);
        p.set(it.x, it.y, it.z);
        s.set(it.sx, it.sy, it.sz);
        m.compose(p, q, s);
        mesh.setMatrixAt(i, m);
        mesh.setColorAt(i, it.color);
        it.instances.push({ mesh, index: i, baseMatrix: m.clone() });
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
      cluster.group.add(mesh);
      cluster.meshes.push(mesh);
    }
  }

  /** 城市楼群：用真实公寓 / 写字楼 GLB 替换原来的纯方块 */
  _buildCities() {
    const rand = this.rand;
    for (let ci = 0; ci < this.citySpecs.length; ci++) {
      const c = this.citySpecs[ci];
      const cluster = this._newCluster(`city-${ci}`, c.x, c.z);
      const baseY = c.baseY;
      for (let i = 0; i < c.placements.length; i++) {
        const sp = c.placements[i];
        const ht = sp.ht;
        const key = ht > 82 ? 'tower' : (ht > 40 ? 'city' : 'apartment');
        const sy = THREE.MathUtils.clamp(ht / ASSETS[key].height, 0.65, 1.45);
        this._place(cluster, key, sp.x, baseY, sp.z, sp.yaw,
          THREE.MathUtils.clamp(sp.w / 22, 0.7, 1.45), sy,
          THREE.MathUtils.clamp(sp.d / 20, 0.7, 1.45),
          `居民楼 ${ci + 1}-${i + 1}`);
      }
      this._finalizeCluster(cluster);
    }
  }

  /** 住宅小区：整齐排布的公寓 + 独栋 + 别墅，配小区地坪与内部道路 */
  _buildNeighborhood(cx, cz, name, urban = false) {
    const rand = this.rand;
    const baseY = this._flatEnough(cx, cz, this.world.groundHeight(cx, cz), 30);
    if (baseY === null) return;
    const cluster = this._newCluster(name, cx, cz);
    const maxHomes = QUALITY_PRESET.hood || 9;
    const cols = urban ? Math.min(4, Math.ceil(maxHomes / 3)) : 3;
    const rows = urban ? 3 : Math.min(3, Math.ceil(maxHomes / 3));
    const step = urban ? 42 : 34;
    const pad = new THREE.Mesh(
      new THREE.BoxGeometry(cols * step + 16, 1.2, rows * step + 16),
      new THREE.MeshStandardMaterial({ color: '#9aa09e', roughness: 0.94 })
    );
    pad.position.set(cx, baseY - 0.6, cz);
    pad.receiveShadow = true;
    cluster.group.add(pad);
    // 小区主路
    for (const dz of [-step * 0.5, step * 0.5]) {
      const road = new THREE.Mesh(
        new THREE.BoxGeometry(cols * step + 16, 0.18, 6),
        new THREE.MeshStandardMaterial({ color: '#6c7175', roughness: 0.92 })
      );
      road.position.set(cx, baseY + 0.08, cz + dz);
      cluster.group.add(road);
    }
    let n = 0;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (n >= maxHomes) break;
        const px = cx + (c - (cols - 1) / 2) * step + (rand() - 0.5) * 3;
        const pz = cz + (r - (rows - 1) / 2) * step + (rand() - 0.5) * 3;
        let key = 'house';
        const roll = rand();
        if (urban) key = roll < 0.45 ? 'apartment' : (roll < 0.75 ? 'house' : 'villa');
        else key = roll < 0.25 ? 'apartment' : (roll < 0.7 ? 'house' : 'villa');
        const sc = key === 'apartment' ? (0.75 + rand() * 0.45) : (0.85 + rand() * 0.4);
        this._place(cluster, key, px, baseY, pz, Math.floor(rand() * 4) * Math.PI / 2,
          sc, sc, sc, `${name}住宅 ${++n}`);
      }
    }
    this._finalizeCluster(cluster);
  }

  /** 乡村村落：按片区聚集建房（每片 8~16 栋），保证按集群中心距离剔除准确且视野内有成片房屋 */
  _buildCountryside() {
    const rand = this.rand;
    const map = this.world.map;
    const gh = this.world.groundHeight.bind(this.world);
    let placed = 0;
    const maxRural = QUALITY_PRESET.rural || 75;
    for (let region = 0; region < 55 && placed < maxRural; region++) {
      const cx = (rand() - 0.5) * 44000;
      const cz = (rand() - 0.5) * 44000;
      let skip = false;
      for (const ap of map.airports) {
        if (Math.hypot(cx - ap.x, cz - ap.z) < 2100) { skip = true; break; }
      }
      if (skip) continue;
      for (const c of map.cities) {
        if (Math.hypot(cx - c.x, cz - c.z) < c.r * 1.45) { skip = true; break; }
      }
      if (skip) continue;
      const baseY = this._flatEnough(cx, cz, gh(cx, cz), 14);
      if (baseY === null) continue;
      const cluster = this._newCluster(`rural-${region}`, cx, cz);
      const target = 8 + Math.floor(rand() * 9);
      let count = 0;
      for (let tries = 0; tries < target * 8 && count < target && placed < maxRural; tries++) {
        const x = cx + (rand() - 0.5) * 1100;
        const z = cz + (rand() - 0.5) * 1100;
        const y = this._flatEnough(x, z, baseY, 12);
        if (y === null) continue;
        const key = rand() < 0.62 ? 'house' : 'villa';
        const sc = 0.85 + rand() * 0.45;
        this._place(cluster, key, x, y, z, rand() * Math.PI * 2,
          sc, sc, sc, `乡间小屋 ${placed + 1}`);
        count++;
        placed++;
      }
      if (cluster.items.length) this._finalizeCluster(cluster);
      else { this.root.remove(cluster.group); this.clusters.pop(); }
    }
  }

  _build() {
    this._buildCities();
    const map = this.world.map;
    const rand = this.rand;
    // 每个城市周边配一个住宅小区
    map.cities.forEach((c, i) => {
      const a = rand() * Math.PI * 2;
      const d = c.r * 1.35 + 180;
      this._buildNeighborhood(c.x + Math.cos(a) * d, c.z + Math.sin(a) * d, `小区-${i + 1}`, i < 6);
    });
    // 机场附近的小镇，起降时就能看到更多房屋而非空地
    map.airports.forEach((ap, i) => {
      const a = (ap.heading || 0) + (i % 2 ? 0.9 : -0.9);
      const d = 2600 + rand() * 1200;
      this._buildNeighborhood(ap.x + Math.cos(a) * d, ap.z + Math.sin(a) * d, `机场小镇-${i + 1}`, false);
    });
    this._buildCountryside();
    // 清理未放建筑的空集群
    this.clusters = this.clusters.filter(c => c.items.length > 0);
  }

  /** 按相机距离剔除远处集群，仅渲染可视范围内的建筑实例 */
  update(dt, focus) {
    if (!focus || !this.clusters.length) return;
    const maxDist = QUALITY_PRESET.cull || 3400;
    let changed = false;
    for (const c of this.clusters) {
      const d = Math.hypot(c.center.x - focus.x, c.center.z - focus.z);
      // 滞回：进入与退出距离分离，避免建筑集群在剔除边界反复闪现
      const vis = d < maxDist * (c.group.visible ? 1.20 : 1);
      if (c.group.visible !== vis) { c.group.visible = vis; changed = true; }
    }
    if (changed) this.world.life?.invalidateTargets?.();
  }

  dispose() {
    this.scene.remove(this.root);
    for (const tpl of this.templates.values()) { tpl.geo.dispose(); tpl.mat.dispose(); }
    this.templates.clear();
    this.clusters = [];
  }
}
