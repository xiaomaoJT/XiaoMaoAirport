import * as THREE from 'three';
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js';
import { createField, makeNoise2D } from './maps.js';
import { TrafficSystem } from './traffic.js';
import { QUALITY_PRESET, IS_PHONE } from './device.js';
import { VEHICLES, PLANES } from './config.js';
import { createAircraft } from './aircraft.js';
import { normalizeProp } from './preview.js';
import { attachVehicleTurret } from './vehicle-turret.js';
import { WorldLifeSystem } from './worldlife.js';
import { SettlementSystem } from './settlements.js';
import { DamageFX } from './damage.js';

/* ============================================================
   常量
   ============================================================ */

export const WORLD_SIZE = 64000;      // 默认世界边长（米），实际尺寸由地图档案决定
export const SEA_LEVEL = 0;

/**
 * 分级网格参数：中心密、边缘疏。
 *
 * 为什么要分级？地图从 40km 扩到 64km，如果仍用均匀网格，
 * 机场附近的网格会被稀释到无法压平跑道；而全图加密又会让三角形
 * 预算爆炸。分级网格把有限的顶点集中到玩家真正会低空掠过的地方，
 * 远景则用大格子铺开 —— 面积翻 2.5 倍，三角形预算基本不变。
 */
export const GRID_SEG = QUALITY_PRESET.gridSeg;  // 每轴分段数（按设备档位自适应）
export const GRID_CENTER_BIAS = 0.34; // 中心线性权重，其余用三次曲线拉伸
export const GRID_CURVE = 3;

/* ============================================================
   工具
   ============================================================ */

/** 确定性伪随机（保证每次生成一致） */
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

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 当前生效的地图字段（高度场 + 植被密度场）。
 * 切换地图时整体替换 —— world.js 内部所有生成逻辑共用这一份数据，
 * 因此「看到的」与「算出的」永远来自同一套参数。
 */
let currentField = null;
let renderHeightFn = null; // 渲染网格三角插值：设置后全场景高度查询与碰撞共用它

/** 世界资源就绪追踪：所有异步纹理 / HDR / 模型加载完成后才允许关闭加载动画 */
let readyPromises = [];
export function trackReady(promise) { readyPromises.push(Promise.resolve(promise)); return promise; }
export function worldReady() { return Promise.all(readyPromises.map(p => p.catch(() => {}))); }
export function resetWorldReady() { readyPromises = []; supportGlbCache.clear(); }
/** 同一 GLB 只解析一次，多实例共享几何与材质，避免重复解析与贴图膨胀 */
const supportGlbCache = new Map();

/**
 * 世界地形高度。渲染网格建好后改为「渲染网格精确三角插值」，
 * 保证物理、相机、树木、建筑、跑道彩蛋与看到的地面 100% 同源、零误差。
 */
export function terrainHeight(x, z) {
  if (renderHeightFn) return renderHeightFn(x, z);
  return currentField ? currentField.height(x, z) : 0;
}

/** 植被密度场：0 = 荒原，1 = 茂密森林 */
export function forestDensity(x, z) {
  return currentField ? currentField.density(x, z) : 0;
}

/** 可平铺程序化水面法线贴图：低成本实现海面与河流的波纹闪烁 */
function makeWaterNormalMap(repeat = 1) {
  const N = 64;
  const data = new Uint8Array(N * N * 4);
  const h = (x, y) => {
    const u = x * Math.PI * 2, v = y * Math.PI * 2;
    return Math.sin(u * 3 + v * 2) * 0.45
      + Math.sin(u * 5 - v * 4 + 1.3) * 0.30
      + Math.cos(u * 7 + v * 6 + 0.7) * 0.18
      + Math.sin(u * 2 - v * 9 + 2.1) * 0.12;
  };
  const d = 1 / N;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const x = i / N, y = j / N;
      const dx = (h(x + d, y) - h(x - d, y)) * 2.2;
      const dy = (h(x, y + d) - h(x, y - d)) * 2.2;
      const inv = 1 / Math.hypot(dx, dy, 1);
      const k = (j * N + i) * 4;
      data[k] = Math.round((-dx * inv * 0.5 + 0.5) * 255);
      data[k + 1] = Math.round((-dy * inv * 0.5 + 0.5) * 255);
      data[k + 2] = Math.round((inv * 0.5 + 0.5) * 255);
      data[k + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat, repeat);
  // DataTexture 默认 NearestFilter，不开启线性+mipmap 会出现大块方格水纹
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = QUALITY_PRESET.aniso;
  tex.needsUpdate = true;
  return tex;
}

/* ============================================================
   纹理
   ============================================================ */

function loadTextureSet(base, repeat, srgb = true) {
  const loader = new THREE.TextureLoader();
  const make = (suffix) => {
    let tex = null;
    const done = new Promise(resolve => {
      tex = loader.load(base + suffix, () => resolve(), undefined, () => resolve());
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(repeat, repeat);
      // 各向异性过滤：掠射角下是消除摩尔纹的关键
      tex.anisotropy = QUALITY_PRESET.aniso;
      // 明确启用 mipmap，避免远处高频走样
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      if (srgb && suffix === '_Diffuse.webp') tex.colorSpace = THREE.SRGBColorSpace;
    });
    return { tex, done };
  };
  const d = make('_Diffuse.webp');
  const n = make('_nor_gl.webp');
  const r = make('_Rough.webp');
  trackReady(Promise.all([d.done, n.done, r.done]));
  return { map: d.tex, normalMap: n.tex, roughnessMap: r.tex };
}

/* ============================================================
   天空与光照
   ============================================================ */

function createSkyDome(pal) {
  // 远景天空穹顶：与 HDRI 色调匹配的渐变，配合 HDRI 做 IBL。
  // 半径必须大于世界边长（64km），否则玩家会看到"天边"——那是最出戏的破绽。
  const geo = new THREE.SphereGeometry(90000, 48, 28);
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      topColor: { value: new THREE.Color(pal.skyTop) },
      midColor: { value: new THREE.Color(pal.skyMid) },
      horizonColor: { value: new THREE.Color(pal.skyHorizon) },
      sunDir: { value: new THREE.Vector3(0.42, 0.52, -0.74).normalize() },
      sunColor: { value: new THREE.Color('#fff6e2') },
      nightMix: { value: 0 }
    },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 topColor;
      uniform vec3 midColor;
      uniform vec3 horizonColor;
      uniform vec3 sunDir;
      uniform vec3 sunColor;
      uniform float nightMix;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        float h = clamp(d.y, 0.0, 1.0);
        vec3 col = mix(horizonColor, midColor, smoothstep(0.0, 0.22, h));
        col = mix(col, topColor, smoothstep(0.18, 0.75, h));
        // 地平线以下略微压暗
        col = mix(col * 0.72, col, smoothstep(-0.12, 0.02, d.y));
        float sd = max(dot(d, sunDir), 0.0);
        col += sunColor * (pow(sd, 900.0) * 6.0 + pow(sd, 22.0) * 0.35 + pow(sd, 5.0) * 0.10);
        // 夜间：整体压暗并偏冷蓝（保留月光下可辨认的地形轮廓）
        col = mix(col, col * vec3(0.34, 0.42, 0.62), nightMix);
        gl_FragColor = vec4(col, 1.0);
      }
    `
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = -1000;
  return mesh;
}

/**
 * 天气预设。
 * fog      —— 雾浓度倍数
 * cloud    —— 云不透明度 / cloudCount 云量 / cloudColor 云色
 * precip   —— 降水类型（none / rain / snow）
 * wind     —— 风速（m/s），影响飞行中的侧风偏移
 */
export const WEATHER_PRESETS = {
  clear: {
    name: '晴', icon: '☀', fog: 1.0, fogColor: null, cloud: 0.85, cloudCount: 0.55,
    cloudColor: '#fdfdff', precip: 'none', precipSpeed: 0, wind: 1.2, windDir: 0.92, windDir2: -0.38, sun: 1.0
  },
  partly: {
    name: '多云', icon: '⛅', fog: 1.5, fogColor: '#d3e6f5', cloud: 0.95, cloudCount: 1.0,
    cloudColor: '#f4f7fb', precip: 'none', precipSpeed: 0, wind: 3.5, windDir: 0.94, windDir2: -0.34, sun: 0.82
  },
  overcast: {
    name: '阴', icon: '☁', fog: 2.6, fogColor: '#c2ccd4', cloud: 1.0, cloudCount: 1.35,
    cloudColor: '#c8d0d8', precip: 'none', precipSpeed: 0, wind: 5.0, windDir: 0.88, windDir2: -0.47, sun: 0.5
  },
  rain: {
    name: '雨', icon: '🌧', fog: 4.2, fogColor: '#93a5b0', cloud: 1.0, cloudCount: 1.5,
    cloudColor: '#9aa8b4', precip: 'rain', precipSpeed: 34, wind: 7.0, windDir: 0.90, windDir2: -0.44, sun: 0.35
  },
  snow: {
    name: '雪', icon: '❄', fog: 3.4, fogColor: '#cfdae4', cloud: 1.0, cloudCount: 1.4,
    cloudColor: '#e8eef4', precip: 'snow', precipSpeed: 4.5, wind: 4.5, windDir: 0.93, windDir2: -0.37, sun: 0.45
  },
  fog: {
    name: '雾', icon: '🌫', fog: 9.0, fogColor: '#c9d3da', cloud: 0.7, cloudCount: 0.4,
    cloudColor: '#dde4ea', precip: 'none', precipSpeed: 0, wind: 1.0, windDir: 0.98, windDir2: -0.20, sun: 0.55
  },
  storm: {
    name: '雷暴', icon: '⛈', fog: 5.0, fogColor: '#5d6b78', cloud: 1.0, cloudCount: 1.8,
    cloudColor: '#5c6874', precip: 'rain', precipSpeed: 46, wind: 12.0, windDir: 0.86, windDir2: -0.51, sun: 0.22
  }
};

/* ============================================================
   World
   ============================================================ */

export class World {
  /**
   * @param {THREE.Scene} scene
   * @param {THREE.WebGLRenderer} renderer
   * @param {object} map 地图档案（见 maps.js）
   */
  constructor(scene, renderer, map) {
    this.scene = scene;
    this.renderer = renderer;
    this.map = map;
    this.markers = [];
    this.animated = [];
    this._citySpecs = [];
    this.dropZone = null;
    this.fireZone = null;
    this.fireZoneState = null;
    this.explorerRings = [];
    this.loadedScenery = new Set();
    this.supportHolders = [];
    this.groundInteractables = [];
    resetWorldReady();

    // 高度场与植被场来自当前地图档案
    this.field = createField(map);
    currentField = this.field;
    this.terrainNoise = makeNoise2D(map.seed + 31);

    // 所有生成对象挂到根节点，切换地图时整体释放
    this.root = new THREE.Group();
    this.root.name = 'world-root';
    scene.add(this.root);

    this.buildLighting();
    this.buildTerrain();
    this.buildOcean();
    this.buildAirports();
    this.buildClouds();
    this.buildFarScenery();
    this.buildEasterEggs();
    this.flatSpots = [];
    this._buildFlatLandingSpots();
    this.clock = 0;
    // 三阶段打击持续特效（冒烟/着火）挂在目标上，交通、自由世界生命与敌军共用
    this.damageFX = new DamageFX(scene);
    this.traffic = new TrafficSystem(scene, map, (x, z) => this.groundHeight(x, z), this.damageFX);
    trackReady(this.traffic.ready);
    // 自由世界动态生命：车流、列车、航运、行人、可打击地标（真实 GLB 渐进替换）
    this.life = new WorldLifeSystem(this, scene);
    // 所有停机坪停放飞机（含航站楼机坪与起始机坪的战斗机）纳入统一三阶段目标池
    const registeredHolders = new Set();
    for (const holder of [
      ...(this.parkedPlanes || []),
      ...(this.groundInteractables || []).filter(o => o?.userData?.groundInteractable?.kind === 'parked-plane')
    ]) {
      const data = holder.userData.groundInteractable;
      if (!data || registeredHolders.has(holder)) continue;
      registeredHolders.add(holder);
      const cfg = PLANES.find(p => p.id === data.planeId);
      const radius = cfg ? Math.max(10, Math.min(22, (cfg.wingspan || 34) * 0.5)) : 15;
      this.life.registerStatic({
        name: data.name, kind: 'parked-plane', radius,
        x: holder.position.x, y: holder.position.y, z: holder.position.z,
        holder, respawnDelay: 28
      });
    }
    // 起始机坪的可驾驶车辆同样纳入统一三阶段目标池
    for (const car of Object.values(this.startVehicles || {})) {
      const data = car.userData.groundInteractable;
      if (!data) continue;
      this.life.registerStatic({
        name: data.name, kind: 'parked-car', radius: 4.5,
        x: car.position.x, y: car.position.y, z: car.position.z,
        holder: car, respawnDelay: 18
      });
    }
    // 聚落系统：真实 CC0 建筑替换方块楼群，含城市/住宅小区/乡村房屋与轰炸着火
    this.forestDensityFn = forestDensity;
    this.settlements = new SettlementSystem(this, scene, this.life.rand);
    this.settlements.addCitySpecs(this._citySpecs || []);
    this._citySpecs = [];
  }

  /* ---------- 地图彩蛋：「小宇仔」等专属地标 ---------- */
  buildEasterEggs() {
    const makeTex = (text, sub = '', theme = 'gold') => {
      const cv = document.createElement('canvas');
      cv.width = 1024; cv.height = 384;
      const ctx = cv.getContext('2d');
      ctx.clearRect(0, 0, cv.width, cv.height);
      const pal = theme === 'gold'
        ? { bg: 'rgba(18, 32, 52, 0.42)', line: '#ffd977', fill: '#fff6d6', glow: '#ffb43c' }
        : { bg: 'rgba(16, 48, 72, 0.38)', line: '#7fe6ff', fill: '#eafcff', glow: '#3bc4ff' };
      // 圆角底板
      ctx.fillStyle = pal.bg;
      ctx.beginPath();
      ctx.roundRect(18, 18, 988, 348, 44);
      ctx.fill();
      ctx.strokeStyle = pal.line;
      ctx.lineWidth = 8;
      ctx.stroke();
      // 主标题
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '900 172px "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.shadowColor = pal.glow;
      ctx.shadowBlur = 28;
      ctx.lineWidth = 12;
      ctx.strokeStyle = 'rgba(10, 22, 40, 0.75)';
      ctx.strokeText(text, 512, sub ? 168 : 192);
      ctx.fillStyle = pal.fill;
      ctx.fillText(text, 512, sub ? 168 : 192);
      ctx.shadowBlur = 0;
      if (sub) {
        ctx.font = '700 54px "PingFang SC", sans-serif';
        ctx.fillStyle = pal.line;
        ctx.fillText(sub, 512, 296);
      }
      const tex = new THREE.CanvasTexture(cv);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 4;
      return tex;
    };

    const makeGround = (tex, x, z, y, w, h, rot = 0) => {
      const m = new THREE.Mesh(
        new THREE.PlaneGeometry(w, h),
        new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.92, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3 })
      );
      m.rotation.x = -Math.PI / 2;
      m.rotation.z = rot;
      m.position.set(x, Math.max(y, this.groundHeight(x, z)) + 1.2, z);
      this.root.add(m);
    };

    const makeSign = (tex, x, y, z, w = 260) => {
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
      sp.scale.set(w, w * 0.375, 1);
      sp.position.set(x, y + w * 0.36, z);
      this.root.add(sp);
    };

    const home = this.map.airports[0];
    // 跑道两侧平整区的巨型地面彩绘（起飞瞬间就能看到）
    makeGround(makeTex('小宇仔', 'XIAOMAO · 6岁机长专属', 'gold'),
      home.x + 190, home.z + 420, home.elevation, 170, 64, -Math.PI / 2);
    makeGround(makeTex('XIAOMAO', '小宇仔的机场', 'blue'),
      home.x - 190, home.z - 380, home.elevation, 190, 71, Math.PI / 2);
    makeGround(makeTex('加油！', '飞向蓝天', 'gold'),
      home.x + 210, home.z - 620, home.elevation, 120, 45, -Math.PI / 2);

    // 各机场上空的悬浮欢迎牌
    const greetings = ['小宇仔 · 到此一飞', '小宇仔的天空', '小宇仔加油站', '小宇仔降落点'];
    this.map.airports.forEach((ap, i) => {
      const tex = makeTex(i === 0 ? '小宇仔' : greetings[i % greetings.length], ap.name, i % 2 ? 'blue' : 'gold');
      makeSign(tex, ap.x + (ap.runwayWidth || 60) * 0.5 + 120, ap.elevation + 35, ap.z - 260, 240);
    });

    // 在地图山脊上找几处高地，立「小宇仔」地标牌供探索
    const H = this.field.height;
    const half = 22000;
    let peaks = [];
    for (let gx = -3; gx <= 3; gx++) {
      for (let gz = -3; gz <= 3; gz++) {
        const x = gx * half / 3, z = gz * half / 3;
        const h = H(x, z);
        peaks.push({ x, z, h });
      }
    }
    peaks.sort((a, b) => b.h - a.h);
    const peakTex = makeTex('⭐ 小宇仔 ⭐', '山顶彩蛋 · 找到我啦', 'gold');
    for (const p of peaks.slice(0, 3)) {
      if (p.h < 120) continue;
      makeSign(peakTex, p.x, this.groundHeight(p.x, p.z), p.z, 320);
    }
  }

  /* ---------- 光照 ---------- */
  buildLighting() {
    const scene = this.scene;

    // HDRI 环境光：按时刻按需加载一张（共三张 4~6.7MB，避免首屏全量拉取）
    this._envLoader = new HDRLoader();
    this._envCache = new Map();
    this._envKey = null;
    this.updateEnvironment(this.hour ?? 10);

    // 太阳平行光（与 HDRI 主光方向大致一致，阴影靠它）
    const pal = this.map.palette;
    this.sun = new THREE.DirectionalLight(pal.sun, pal.sunIntensity);
    this.sun.position.set(600, 900, -900);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(QUALITY_PRESET.shadow, QUALITY_PRESET.shadow);
    this.sun.shadow.camera.near = 20;
    this.sun.shadow.camera.far = 3200;
    // 阴影相机覆盖范围：以飞机为中心的 520m 见方。
    // 范围太小会在边界产生放射状条纹伪影，太大又会降低近处阴影精度。
    this.sun.shadow.camera.left = -260;
    this.sun.shadow.camera.right = 260;
    this.sun.shadow.camera.top = 260;
    this.sun.shadow.camera.bottom = -260;
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.8;
    scene.add(this.sun);
    scene.add(this.sun.target);

    // 天空穹顶（半径需大于世界边长，否则会看到天边）
    this.sky = createSkyDome(this.map.palette);
    scene.add(this.sky);
    this.skyUniforms = this.sky.material.uniforms;

    // 补光：模拟天空散射，让背光面不死黑
    this.hemi = new THREE.HemisphereLight(pal.hemiSky, pal.hemiGround, pal.hemiIntensity);
    scene.add(this.hemi);

    // 体积感雾：远处淡入地平线
    scene.fog = new THREE.FogExp2(pal.fog, pal.fogDensity);
    this.baseFogDensity = pal.fogDensity;
    this.baseFogColor = new THREE.Color(pal.fog);
  }

  /* ---------- 地形 ---------- */
  /* ---------- 地形 ---------- */
  /**
   * 分级网格地形
   *
   * 均匀网格在 64km 世界上会把机场附近的网格稀释到无法压平跑道；
   * 全图加密则三角形预算爆炸。这里用「中心密、边缘疏」的分级网格：
   *   - 中心区（玩家低空掠过的地方）网格密，跑道压平精确
   *   - 外围网格疏，铺满远景而不爆预算
   *
   * 关键：高度同时写入 heightTable（一张规则分辨率的高度表），
   * 物理层用它做地面碰撞 —— 渲染的地面与撞到的地面完全一致，
   * 从根本上消除低空掠过山体时穿透地形（穿模）。
   */
  buildTerrain() {
    renderHeightFn = null; // 顶点采样用解析函数，网格建完再切换为网格插值
    const seg = GRID_SEG;
    const half = this.map.size / 2;
    const pal = this.map.palette;

    // 分级坐标：t ∈ [-1,1] → 靠近中心时压缩采样密度
    const warp = (t) => {
      const a = Math.abs(t);
      const s = Math.sign(t);
      return s * (GRID_CENTER_BIAS * a + (1 - GRID_CENTER_BIAS) * a * a * a) * half;
    };
    this.warp = warp;

    const n = seg + 1;
    const xs = new Float32Array(n);
    const zs = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = (i / seg) * 2 - 1;
      xs[i] = warp(t);
      zs[i] = warp(t);
    }

    const positions = new Float32Array(n * n * 3);
    const uvs = new Float32Array(n * n * 2);
    const colors = new Float32Array(n * n * 3);
    const c = new THREE.Color();

    const rockC = new THREE.Color(pal.rock);
    const grassC = new THREE.Color(pal.grass);
    const darkGrassC = new THREE.Color(pal.darkGrass);
    const sandC = new THREE.Color(pal.sand);
    const snowC = new THREE.Color(pal.snow);
    const forestC = new THREE.Color(pal.forest);
    const treeLine = this.map.id === 'alpine' ? 1500 : 1050;

    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const k = j * n + i;
        const x = xs[i], z = zs[j];
        const h = terrainHeight(x, z);
        positions[k * 3] = x;
        positions[k * 3 + 1] = h;
        positions[k * 3 + 2] = z;
        // UV 按世界坐标铺开，贴图密度与地形分级保持一致
        uvs[k * 2] = x / 1200;
        uvs[k * 2 + 1] = z / 1200;

        const t = THREE.MathUtils.clamp((h + 20) / 1050, 0, 1);
        c.copy(darkGrassC).lerp(grassC, THREE.MathUtils.smoothstep(t, 0.0, 0.18));
        c.lerp(rockC, THREE.MathUtils.smoothstep(t, 0.24, 0.52));
        c.lerp(snowC, THREE.MathUtils.smoothstep(t, 0.60, 0.86));
        const fd = forestDensity(x, z);
        if (fd > 0.02 && h < treeLine) {
          c.lerp(forestC, THREE.MathUtils.smoothstep(fd, 0.02, 0.55) * 0.85);
        }
        if (h < 30) c.lerp(sandC, THREE.MathUtils.smoothstep(h, 6, 28));
        colors[k * 3] = c.r; colors[k * 3 + 1] = c.g; colors[k * 3 + 2] = c.b;
      }
    }

    // 索引：标准网格三角化
    const indices = [];
    for (let j = 0; j < seg; j++) {
      for (let i = 0; i < seg; i++) {
        const a = j * n + i, b = j * n + i + 1;
        const d = (j + 1) * n + i, e = (j + 1) * n + i + 1;
        indices.push(a, d, b, b, d, e);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();

    // 草地 PBR 贴图 + 顶点色叠加
    // 重复次数过大会在大平面掠射角下产生明显摩尔纹（放射状条纹）。
    // 64km 世界用 130 次重复 → 每格约 490m，配合各向异性过滤即可平滑。
    const grassSet = loadTextureSet('./textures/grass_ground', 130);
    const mat = new THREE.MeshStandardMaterial({
      map: grassSet.map,
      normalMap: grassSet.normalMap,
      roughnessMap: grassSet.roughnessMap,
      normalScale: new THREE.Vector2(0.35, 0.35),
      vertexColors: true,
      roughness: 1.0,
      metalness: 0.0,
      dithering: true,
      side: THREE.DoubleSide
    });
    const ground = new THREE.Mesh(geo, mat);
    ground.receiveShadow = true;
    ground.position.y = 0;
    ground.userData.map = mat.map;
    this.root.add(ground);
    this.ground = ground;
    this.groundMat = mat;

    // 直接复用渲染网格的顶点高度数组：物理碰撞、相机防穿地、物件散布
    // 全部走 groundHeight() 的三角重心插值，与 GPU 绘制的三角形严格一致。
    this.gridHeights = positions;
    this.gridSeg = seg;
    this.gridHalf = half;
    this.heightTable = { half, warp };
    renderHeightFn = (x, z) => this.groundHeight(x, z);
  }

  /* ---------- 海洋 ---------- */
  buildOcean() {
    // 海洋位于世界外围，用一个巨大的平面覆盖，地形边缘会沉入其中
    const geo = new THREE.PlaneGeometry(this.map.size * 3.4, this.map.size * 3.4, 1, 1);
    geo.rotateX(-Math.PI / 2);
    const norm = makeWaterNormalMap(720);
    this.waterNormals = this.waterNormals || [];
    this.waterNormals.push(norm);
    const mat = new THREE.MeshStandardMaterial({
      color: '#1a5c8c',
      roughness: 0.13,
      metalness: 0.62,
      normalMap: norm,
      normalScale: new THREE.Vector2(0.22, 0.22),
      transparent: true,
      opacity: 0.95
    });
    const ocean = new THREE.Mesh(geo, mat);
    ocean.position.y = -18;
    ocean.renderOrder = -10;
    this.root.add(ocean);
    this.ocean = ocean;
  }

  /* ---------- 机场 ---------- */
  buildAirports() {
    this.airportGroups = [];
    this.buildingColliders = [];
    this.map.airports.forEach((ap, idx) => {
      const g = this.buildOneAirport(ap, idx === 0);
      this.root.add(g);
      this.airportGroups.push(g);
      // 收集机场建筑世界包围盒，用于撞击爆炸判定
      g.updateMatrixWorld(true);
      g.traverse(o => {
        const name = o.userData?.collideBuilding;
        if (!name || !o.isMesh) return;
        const b = new THREE.Box3().setFromObject(o);
        this.buildingColliders.push({
          name, minX: b.min.x, maxX: b.max.x,
          minY: b.min.y, maxY: b.max.y,
          minZ: b.min.z, maxZ: b.max.z
        });
      });
    });
  }

  /** 检测飞机是否撞上航站楼 / 塔台 / 机库，返回建筑名或 null */
  checkBuildingHit(pos, radius = 12) {
    for (const b of this.buildingColliders || []) {
      if (pos.y + radius < b.minY || pos.y - radius > b.maxY) continue;
      const cx = Math.max(b.minX, Math.min(pos.x, b.maxX));
      const cz = Math.max(b.minZ, Math.min(pos.z, b.maxZ));
      const dx = pos.x - cx, dz = pos.z - cz;
      if (dx * dx + dz * dz < radius * radius) return b.name;
    }
    return null;
  }

  buildOneAirport(ap, withStartRamp = false) {
    const group = new THREE.Group();
    group.position.set(ap.x, 0, ap.z);
    group.rotation.y = ap.heading;

    const asphalt = loadTextureSet('./textures/asphalt_01', 26);
    const concrete = loadTextureSet('./textures/concrete', 12);
    // 贴地铺装统一开启多边形偏移：相机远裁剪面达 120km，仅靠 0.01~0.05m 高差无法避免深度打架
    const asphaltMat = new THREE.MeshStandardMaterial({
      map: asphalt.map, normalMap: asphalt.normalMap,
      roughnessMap: asphalt.roughnessMap, roughness: 0.94,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2
    });
    const runwayTex = this.makeRunwayTexture();
    const runwayMat = new THREE.MeshStandardMaterial({
      map: runwayTex,
      roughnessMap: asphalt.roughnessMap,
      normalMap: asphalt.normalMap,
      normalScale: new THREE.Vector2(0.25, 0.25),
      roughness: 0.92,
      metalness: 0.02,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4
    });
    const shoulderMat = new THREE.MeshStandardMaterial({
      map: asphalt.map, normalMap: asphalt.normalMap,
      roughnessMap: asphalt.roughnessMap, roughness: 0.95,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2
    });

    const y = ap.elevation + 0.4;
    const rws = ap.runways?.length ? ap.runways : [
      { name: '主跑道', heading: 0, offsetX: 0, offsetZ: 0, length: ap.runwayLength, width: ap.runwayWidth }
    ];
    const primary = rws[0];
    const rw = primary.length || ap.runwayLength;
    const rwid = primary.width || ap.runwayWidth;

    // 逐条渲染跑道（含平行跑道、道肩、灯光、PAPI 与进近灯）
    for (const r of rws) {
      const sub = new THREE.Group();
      sub.position.set(r.offsetX || 0, 0, r.offsetZ || 0);
      sub.rotation.y = r.heading || 0;
      const len = r.length || rw, wid = r.width || rwid;

      const runway = new THREE.Mesh(new THREE.PlaneGeometry(wid, len), runwayMat);
      runway.rotation.x = -Math.PI / 2;
      runway.position.y = y;
      runway.receiveShadow = true;
      sub.add(runway);

      for (const s of [-1, 1]) {
        const shoulder = new THREE.Mesh(new THREE.PlaneGeometry(14, len + 120), shoulderMat);
        shoulder.rotation.x = -Math.PI / 2;
        shoulder.position.set(s * (wid / 2 + 7), y - 0.05, 0);
        shoulder.receiveShadow = true;
        sub.add(shoulder);
      }
      sub.add(this.buildRunwayLights(r, y));
      group.add(sub);
    }

    // 平行滑行道（主跑道右侧）与快速脱离道，连接各条平行跑道
    const taxi = new THREE.Mesh(new THREE.PlaneGeometry(24, rw * 0.78), asphaltMat);
    taxi.rotation.x = -Math.PI / 2;
    taxi.position.set(rwid / 2 + 46, y - 0.02, rw * 0.06);
    taxi.receiveShadow = true;
    group.add(taxi);
    for (const r of rws) {
      if (Math.abs(r.offsetX || 0) < 1) continue;
      const ox = r.offsetX || 0;
      const leftTaxi = new THREE.Mesh(new THREE.PlaneGeometry(22, (r.length || rw) * 0.72), asphaltMat);
      leftTaxi.rotation.x = -Math.PI / 2;
      leftTaxi.position.set(ox - (r.width || rwid) / 2 - 40, y - 0.03, (r.offsetZ || 0) + (r.length || rw) * 0.06);
      leftTaxi.receiveShadow = true;
      group.add(leftTaxi);
      for (const z of [-(r.length || rw) * 0.32, (r.length || rw) * 0.32]) {
        const link = new THREE.Mesh(new THREE.PlaneGeometry(Math.abs(ox) + 120, 22), asphaltMat);
        link.rotation.x = -Math.PI / 2;
        link.position.set(ox / 2 + rwid / 2 + 8, y - 0.035, (r.offsetZ || 0) + z);
        link.receiveShadow = true;
        group.add(link);
      }
    }

    // 停机坪
    const apron = new THREE.Mesh(
      new THREE.PlaneGeometry(150, 190),
      new THREE.MeshStandardMaterial({
        map: concrete.map, normalMap: concrete.normalMap,
        roughnessMap: concrete.roughnessMap, roughness: 0.9,
        polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2
      })
    );
    apron.rotation.x = -Math.PI / 2;
    apron.position.set(rwid / 2 + 130, y - 0.01, rw * 0.05);
    apron.receiveShadow = true;
    group.add(apron);

    group.add(this.buildAirportBuildings(ap, y, rwid, rw));
    group.add(this.buildParkedAircraft(ap, y, rwid, rw));
    if (withStartRamp) group.add(this.buildStartRamp(ap, y, rwid, rw));

    group.userData.airport = ap;
    return group;
  }

  makeRunwayTexture() {
    const c = document.createElement('canvas');
    c.width = 1024; c.height = 4096;
    const ctx = c.getContext('2d');
    // 沥青底色（叠加真实贴图的底）
    ctx.fillStyle = '#4a5259';
    ctx.fillRect(0, 0, c.width, c.height);
    // 沥青颗粒与接缝
    ctx.fillStyle = 'rgba(255,255,255,0.020)';
    for (let i = 0; i < 2600; i++) {
      ctx.fillRect((i * 79) % c.width, (i * 157) % c.height, 2 + (i % 3), 18 + (i % 5) * 6);
    }
    ctx.fillStyle = 'rgba(0,0,0,0.16)';
    for (let y = 0; y < c.height; y += 220) ctx.fillRect(0, y, c.width, 3);
    // 边线
    ctx.fillStyle = '#eef2f5';
    ctx.fillRect(44, 0, 10, c.height);
    ctx.fillRect(c.width - 54, 0, 10, c.height);
    // 中心线虚线
    for (let y = 300; y < c.height - 300; y += 150) {
      ctx.fillRect(c.width / 2 - 7, y, 14, 84);
    }
    // 接地带
    for (const [y1, y2] of [[420, 900], [c.height - 900, c.height - 420]]) {
      for (let y = y1; y < y2; y += 88) {
        ctx.fillRect(120, y, 66, 40);
        ctx.fillRect(c.width - 186, y, 66, 40);
      }
    }
    // 入口斑马线
    for (const base of [110, c.height - 240]) {
      for (let i = 0; i < 12; i++) {
        ctx.fillRect(72 + i * 76, base, 44, 108);
      }
    }
    // 跑道号（两个方向各一个，用正常绘制避免镜像）
    ctx.save();
    ctx.fillStyle = '#f4f7fa';
    ctx.font = 'bold 170px "Helvetica Neue", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('27', c.width / 2, 330);
    // 下端跑道号：从下往上看应为 09，需要上下翻转而非旋转
    ctx.translate(c.width / 2, c.height - 300);
    ctx.scale(1, -1);
    ctx.fillText('09', 0, 0);
    ctx.restore();
    // 触摸安全区标线
    ctx.strokeStyle = 'rgba(240,180,60,0.75)';
    ctx.lineWidth = 8;
    for (const s of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(s < 0 ? 150 : c.width - 150, 0);
      ctx.lineTo(s < 0 ? 150 : c.width - 150, c.height);
      ctx.stroke();
    }

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    return tex;
  }

  buildRunwayLights(rw, y) {
    const g = new THREE.Group();
    const len = rw.length || 3000, wid = rw.width || 60;
    const bulb = new THREE.SphereGeometry(0.75, 6, 5);
    // 用 MeshStandard + emissive，夜里可调亮度，白天几乎不可见
    const white = new THREE.MeshStandardMaterial({
      color: '#3a3a34', emissive: '#fff4d6', emissiveIntensity: 1.0, roughness: 0.5
    });
    const green = new THREE.MeshBasicMaterial({ color: '#5ef2a4' });
    const red = new THREE.MeshBasicMaterial({ color: '#ff5f5f' });
    const amber = new THREE.MeshBasicMaterial({ color: '#ffb347' });
    const blue = new THREE.MeshBasicMaterial({ color: '#4aa8ff' });
    const m = new THREE.Matrix4();

    // 跑道边灯
    const half = len / 2;
    const step = 60;
    const n = Math.floor(len / step);
    const edge = new THREE.InstancedMesh(bulb, white, (n + 1) * 2);
    let i = 0;
    for (let z = -half; z <= half; z += step) {
      for (const x of [-wid / 2 - 2.5, wid / 2 + 2.5]) {
        m.makeTranslation(x, y + 1.0, z);
        edge.setMatrixAt(i++, m);
      }
    }
    edge.instanceMatrix.needsUpdate = true;
    g.add(edge);
    this.nightLights = this.nightLights || [];
    this.nightLights.push(edge);

    // 入口绿灯 / 末端红灯
    const thr = new THREE.InstancedMesh(bulb, green, 14);
    for (let k = 0; k < 14; k++) {
      m.makeTranslation(-wid / 2 + 5 + k * (wid / 13), y + 1.0, -half + 10);
      thr.setMatrixAt(k, m);
    }
    g.add(thr);
    const end = new THREE.InstancedMesh(bulb, red, 14);
    for (let k = 0; k < 14; k++) {
      m.makeTranslation(-wid / 2 + 5 + k * (wid / 13), y + 1.0, half - 10);
      end.setMatrixAt(k, m);
    }
    g.add(end);

    // 进近灯光阵列 + PAPI 四点下滑道灯
    const approach = new THREE.InstancedMesh(bulb, amber, 26);
    for (let k = 0; k < 26; k++) {
      m.makeTranslation(0, y + 1.4 + k * 0.06, -half - 60 - k * 45);
      approach.setMatrixAt(k, m);
    }
    g.add(approach);
    const papi = new THREE.InstancedMesh(bulb, white, 4);
    for (let k = 0; k < 4; k++) {
      m.makeTranslation(-wid / 2 - 20 - k * 6, y + 1.2, -half + 220);
      papi.setMatrixAt(k, m);
    }
    g.add(papi);

    // 滑行道蓝灯
    const taxi = new THREE.InstancedMesh(bulb, blue, 40);
    for (let k = 0; k < 40; k++) {
      m.makeTranslation(wid / 2 + 34, y + 0.9, -len * 0.3 + k * (len * 0.6 / 39));
      taxi.setMatrixAt(k, m);
    }
    g.add(taxi);

    return g;
  }

  buildAirportBuildings(ap, y, rwid, rw) {
    const g = new THREE.Group();
    const concreteSet = loadTextureSet('./textures/concrete', 8);
    const wallMat = new THREE.MeshStandardMaterial({
      map: concreteSet.map, normalMap: concreteSet.normalMap,
      roughnessMap: concreteSet.roughnessMap, color: '#cfd6dc', roughness: 0.72, metalness: 0.08
    });
    const glassMat = new THREE.MeshStandardMaterial({
      color: '#3f7fa8', roughness: 0.08, metalness: 0.72,
      envMapIntensity: 1.6
    });
    const roofMat = new THREE.MeshStandardMaterial({ color: '#8e9aa6', roughness: 0.55, metalness: 0.35 });

    // 程序化占位体只用于稳定的撞击碰撞盒；外观由 CC0 GLB 建筑异步替换
    const addBuilding = (url, target, x, y0, z, ry = 0) => {
      const h = new THREE.Group();
      h.position.set(x, y0, z);
      h.rotation.y = ry;
      h.userData.modelUrl = url;
      h.userData.modelTarget = target;
      h.visible = false;
      g.add(h);
      this.supportHolders = this.supportHolders || [];
      this.supportHolders.push({ obj: h, apron: { x: ap.x, z: ap.z } });
      return h;
    };

    // 航站楼（弧形玻璃幕墙）
    const term = new THREE.Group();
    const termW = 190, termD = 62, termH = 26;
    const shell = new THREE.Mesh(new THREE.BoxGeometry(termW, termH, termD), wallMat);
    shell.position.set(0, termH / 2, 0);
    shell.userData.collideBuilding = '航站楼';
    shell.visible = false;
    term.add(shell);
    const glass = new THREE.Mesh(new THREE.BoxGeometry(termW - 6, termH * 0.62, termD + 0.6), glassMat);
    glass.position.set(0, termH * 0.58, 0);
    glass.visible = false;
    term.add(glass);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(termW + 10, 2.6, termD + 10), roofMat);
    roof.position.set(0, termH + 1.1, 0);
    roof.visible = false;
    term.add(roof);
    term.position.set(rwid / 2 + 120, y, rw * 0.06);
    term.rotation.y = Math.PI / 2;
    g.add(term);
    addBuilding('./models/airport-terminal-building.glb', 140, rwid / 2 + 120, y, rw * 0.06, Math.PI / 2);

    // 塔台
    const tower = new THREE.Group();
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(4.2, 6.2, 52, 14), wallMat);
    shaft.position.y = 26;
    shaft.userData.collideBuilding = '塔台';
    shaft.visible = false;
    tower.add(shaft);
    const cab = new THREE.Mesh(new THREE.CylinderGeometry(9.5, 8.2, 10, 14), glassMat);
    cab.position.y = 57;
    cab.userData.collideBuilding = '塔台';
    cab.visible = false;
    tower.add(cab);
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(10.5, 10.5, 2.2, 14), roofMat);
    cap.position.y = 63; cap.visible = false;
    tower.add(cap);
    const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 16, 6), roofMat);
    mast.position.y = 72; mast.visible = false;
    tower.add(mast);
    const radar = new THREE.Mesh(new THREE.BoxGeometry(6, 1.2, 0.6), wallMat);
    radar.position.y = 78; radar.visible = false;
    tower.add(radar);
    tower.position.set(rwid / 2 + 58, y, rw * 0.06 + 88);
    g.add(tower);
    addBuilding('./models/airport-control-tower.glb', 78, rwid / 2 + 58, y, rw * 0.06 + 88);

    // 机库 + 货运仓库
    for (let k = 0; k < 2; k++) {
      const hangar = new THREE.Group();
      const body = new THREE.Mesh(new THREE.BoxGeometry(84, 22, 58), wallMat);
      body.position.y = 11;
      body.userData.collideBuilding = '机库';
      body.visible = false;
      hangar.add(body);
      const arch = new THREE.Mesh(new THREE.CylinderGeometry(29, 29, 84, 14, 1, false, 0, Math.PI), roofMat);
      arch.rotation.z = Math.PI / 2;
      arch.rotation.y = Math.PI / 2;
      arch.position.y = 22;
      arch.visible = false;
      hangar.add(arch);
      hangar.position.set(rwid / 2 + 168, y, -rw * 0.18 + k * 74);
      g.add(hangar);
      addBuilding('./models/aircraft-hangar.glb', 90, rwid / 2 + 168, y, -rw * 0.18 + k * 74);
    }
    addBuilding('./models/low-poly-warehouse.glb', 52, rwid / 2 + 230, y, rw * 0.18 + 120, 0.3);

    // XiaoMao 屋顶灯牌：架在航站楼屋顶上方（约 44m）并留出净空，避免与楼体穿插重叠
    // 正反两面各放一块单面牌，保证从跑道与背面看文字都不会左右镜像
    const signTex = this.makeSignTexture();
    const signW = 84, signH = 21;
    const roofTop = 44;
    const signBaseY = y + roofTop + 3.5;
    const sx = rwid / 2 + 120, sz = rw * 0.06, sy = signBaseY + signH / 2;
    const signGeo = new THREE.PlaneGeometry(signW, signH);
    const signMat = new THREE.MeshBasicMaterial({ map: signTex, toneMapped: false });
    const signNorth = new THREE.Mesh(signGeo, signMat);
    signNorth.position.set(sx, sy, sz + 0.12);
    const signSouth = new THREE.Mesh(signGeo, signMat);
    signSouth.rotation.y = Math.PI; // 朝向跑道/停机坪一侧
    signSouth.position.set(sx, sy, sz - 0.12);
    g.add(signNorth, signSouth);
    // 屋顶支架：让灯牌看起来是立在屋顶上而非悬浮穿模
    for (const dx of [-26, 26]) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(1.4, 3.6, 1.4), roofMat);
      post.position.set(sx + dx, y + roofTop + 1.8, sz);
      g.add(post);
    }

    // ---- 地面保障设备与建筑 CC0 模型 ----
    g.add(this.buildGroundSupport(ap, y, rwid, rw));
    trackReady(this.loadSupportModels(g));

    return g;
  }

  /**
   * 地面保障设备：登机桥、客梯车、行李拖车、加油车、拖车、货运装载机。
   * 使用 Mint.gg 的 CC0 模型（可商用、免署名），为停机坪增加真实细节。
   */
  buildGroundSupport(ap, y, rwid, rw) {
    const g = new THREE.Group();
    g.userData.apron = { x: ap.x, z: ap.z };
    const R = mulberry32(31337 + Math.round(ap.x));
    const apronX = rwid / 2 + 96;
    const apronZ = rw * 0.06;

    const items = [
      { url: './models/Scene-airport-jet-bridge.glb', scale: 0.05, off: [-52, 0, -46], ry: 0.15, y: 0 },
      { url: './models/Scene-airport-passenger-stairs-truck.glb', scale: 0.045, off: [-46, 0, 4], ry: -0.1, y: 0, name: '客梯车', drive: true },
      { url: './models/Scene-airport-baggage-cart.glb', scale: 0.05, off: [-60, 0, 26], ry: 0.9, y: 0, name: '行李拖车', drive: true },
      { url: './models/Scene-aircraft-fuel-tanker-truck.glb', scale: 0.05, off: [-44, 0, 46], ry: 1.7, y: 0, name: '加油车', drive: true },
      { url: './models/Scene-aircraft-tow-tug.glb', scale: 0.05, off: [-30, 0, -14], ry: -0.5, y: 0, name: '牵引车', drive: true },
      { url: './models/Scene-aircraft-cargo-loader.glb', scale: 0.045, off: [-56, 0, -22], ry: 0.4, y: 0, name: '货运装载车', drive: true },
      { url: './models/Scene-airport-catering-truck.glb', scale: 0.045, off: [-48, 0, 38], ry: 2.4, y: 0, name: '配餐车', drive: true },
      { url: './models/airport-windsock.glb', scale: 0.02, target: 14, off: [4, 0, -rw * 0.35], ry: 0.4, y: 0 }
    ];

    // 3 辆地服车沿停机坪巡回行驶（行李拖车 / 加油车 / 拖车），让机场动起来
    const patrols = new Map([
      [2, { ampX: 20, ampZ: 12, speed: 0.22 }],
      [3, { ampX: 28, ampZ: 10, speed: 0.16 }],
      [4, { ampX: 16, ampZ: 22, speed: 0.26 }]
    ]);
    this.groundVehicles = this.groundVehicles || [];
    items.forEach((it, i) => {
      const holder = new THREE.Group();
      const ox = apronX + it.off[0];
      const oy = y + it.y;
      const oz = apronZ + it.off[2];
      const baseRy = it.ry + R() * 0.3;
      holder.position.set(ox, oy, oz);
      holder.rotation.y = baseRy;
      holder.userData.modelUrl = it.url;
      holder.userData.modelScale = it.scale;
      if (it.target) holder.userData.modelTarget = it.target;
      if (it.drive) {
        holder.userData.groundInteractable = { kind: 'vehicle', name: it.name || '地服车辆' };
        this.groundInteractables.push(holder);
      }
      holder.visible = false; // 由 update() 按与飞机的距离开启，远处机场不渲染
      g.add(holder);
      this.supportHolders = this.supportHolders || [];
      this.supportHolders.push({ obj: holder, apron: g.userData.apron });
      if (i === 0) {
        // 登机桥：在附近机场缓慢伸缩，模拟对接与撤离
        this.bridges = this.bridges || [];
        this.bridges.push({ obj: holder, ox, oy, oz, baseRy, phase: R() * 6.28 });
      }
      const patrol = patrols.get(i);
      if (patrol) {
        this.groundVehicles.push({
          obj: holder, ox, oy, oz, baseRy,
          ampX: patrol.ampX, ampZ: patrol.ampZ,
          speed: patrol.speed, phase: R() * 6.28
        });
      }
    });

    // 两辆程序化机场引导车（即使 GLB 未加载也一定可驾驶）
    const makeCar = (name, color, ox, oz, ry) => {
      const car = new THREE.Group();
      const body = new THREE.Mesh(
        new THREE.BoxGeometry(2.4, 1.3, 5.4),
        new THREE.MeshStandardMaterial({ color, roughness: 0.35, metalness: 0.35 })
      );
      body.position.y = 1.05; body.castShadow = true; car.add(body);
      const cab = new THREE.Mesh(
        new THREE.BoxGeometry(2.2, 1.0, 2.4),
        new THREE.MeshStandardMaterial({ color: '#1b354a', roughness: 0.1, metalness: 0.7 })
      );
      cab.position.set(0, 2.1, -0.3); cab.castShadow = true; car.add(cab);
      const wheelGeo = new THREE.CylinderGeometry(0.55, 0.55, 0.36, 12);
      const wheelMat = new THREE.MeshStandardMaterial({ color: '#1d2228', roughness: 0.9 });
      for (const wx of [-1.2, 1.2]) for (const wz of [-1.7, 1.7]) {
        const w = new THREE.Mesh(wheelGeo, wheelMat);
        w.rotation.z = Math.PI / 2;
        w.position.set(wx, 0.55, wz);
        car.add(w);
      }
      car.position.set(apronX + ox, y, apronZ + oz);
      car.rotation.y = ry;
      car.userData.groundInteractable = { kind: 'vehicle', name };
      this.groundInteractables.push(car);
      g.add(car);
      return car;
    };
    makeCar('机场引导车', '#ffd43b', -12, -62, 0.4);
    makeCar('地勤巡逻车', '#38d6ff', 10, -68, -0.6);

    // 异步载入并归一化尺寸；加入世界就绪追踪，避免进入游戏时地服仍是空的
    trackReady(this.loadSupportModels(g));
    return g;
  }

  /** 载入地面保障设备模型：同 URL 只解析一次，多机场共享几何与材质 */
  async loadSupportModels(group) {
    const { createGLTFLoader } = await import('./gltf-loader.js');
    const loader = createGLTFLoader();
    const holders = group.children.filter(c => c.userData.modelUrl);
    const loadNormalized = (url, modelScale, modelTarget) => {
      const key = `${url}|${modelScale}|${modelTarget || 0}`;
      if (supportGlbCache.has(key)) return supportGlbCache.get(key);
      const p = loader.loadAsync(url).then(gltf => {
        const root = gltf.scene;
        root.traverse(o => {
          if (o.isMesh) {
            o.castShadow = true;
            o.receiveShadow = true;
            if (o.material) {
              o.material.envMapIntensity = 1.0;
              o.material.roughness = Math.min(0.85, o.material.roughness ?? 0.7);
              o.material.metalness = Math.min(0.6, o.material.metalness ?? 0.1);
            }
          }
        });
        const box = new THREE.Box3().setFromObject(root);
        const size = box.getSize(new THREE.Vector3());
        const longest = Math.max(size.x, size.y, size.z) || 1;
        // 地面设备归一到 9~13 米；建筑按 modelTarget 指定真实尺度
        const target = modelTarget || (9 + (modelScale * 100) % 5);
        root.scale.setScalar(target / longest);
        const box2 = new THREE.Box3().setFromObject(root);
        root.position.y -= box2.min.y;
        return root;
      }).catch(() => null);
      supportGlbCache.set(key, p);
      return p;
    };
    await Promise.all(holders.map(async (holder) => {
      const root = await loadNormalized(holder.userData.modelUrl, holder.userData.modelScale, holder.userData.modelTarget);
      if (root) holder.add(root.clone(true));
    }));
  }

  makeSignTexture() {
    const c = document.createElement('canvas');
    c.width = 1024; c.height = 256;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#04101c'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.strokeStyle = '#38d6ff'; ctx.lineWidth = 7; ctx.strokeRect(12, 12, c.width - 24, c.height - 24);
    ctx.fillStyle = '#38d6ff';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = 'bold 92px "Helvetica Neue", Arial, sans-serif';
    ctx.fillText('XIAOMAO AIRPORT', c.width / 2, c.height / 2 - 20);
    ctx.fillStyle = '#8ea8c2';
    ctx.font = '28px monospace';
    ctx.fillText('FLIGHT TRAINING SYSTEM', c.width / 2, c.height / 2 + 62);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  buildParkedAircraft(ap, y, rwid, rw) {
    const g = new THREE.Group();
    // 停机坪上的简化客机剪影（用几何体拼一个可信的轮廓）
    const bodyMat = new THREE.MeshStandardMaterial({ color: '#eef2f6', roughness: 0.35, metalness: 0.28 });
    const wingMat = new THREE.MeshStandardMaterial({ color: '#dde4ec', roughness: 0.4, metalness: 0.25 });
    const tailMat = new THREE.MeshStandardMaterial({ color: '#d94f4f', roughness: 0.4, metalness: 0.2 });
    const glassMat = new THREE.MeshStandardMaterial({ color: '#1c3448', roughness: 0.08, metalness: 0.8 });

    for (const [dx, dz, ry] of [[rwid / 2 + 96, rw * 0.06 - 46, 0.15], [rwid / 2 + 96, rw * 0.06 + 6, -0.1]]) {
      const p = new THREE.Group();
      const fus = new THREE.Mesh(new THREE.CapsuleGeometry(2.6, 30, 6, 14), bodyMat);
      fus.rotation.x = Math.PI / 2;
      fus.position.y = 4.2;
      fus.castShadow = true;
      p.add(fus);
      const win = new THREE.Mesh(new THREE.BoxGeometry(4.6, 1.1, 26), glassMat);
      win.position.set(0, 5.4, 1);
      p.add(win);
      for (const s of [-1, 1]) {
        const wing = new THREE.Mesh(new THREE.BoxGeometry(17, 0.55, 5), wingMat);
        wing.position.set(s * 9, 3.6, 4);
        wing.rotation.z = s * 0.05;
        wing.castShadow = true;
        p.add(wing);
        const eng = new THREE.Mesh(new THREE.CylinderGeometry(1.5, 1.7, 4.4, 12), bodyMat);
        eng.rotation.x = Math.PI / 2;
        eng.position.set(s * 7.4, 2.4, 3);
        p.add(eng);
      }
      const fin = new THREE.Mesh(new THREE.BoxGeometry(0.6, 8.5, 6), tailMat);
      fin.position.set(0, 8.6, -13);
      fin.castShadow = true;
      p.add(fin);
      const hstab = new THREE.Mesh(new THREE.BoxGeometry(10, 0.45, 3), wingMat);
      hstab.position.set(0, 5.2, -14);
      p.add(hstab);
      p.position.set(dx, y, dz);
      p.rotation.y = ry;
      p.userData.groundInteractable = { kind: 'parked-plane', name: '停放客机', planeId: 'grab3d-a320' };
      this.groundInteractables.push(p);
      g.add(p);
    }
    return g;
  }

  /**
   * 跑道起飞端旁的「起始机坪」：开局第一眼就能看到的停放飞机与可驾驶车辆。
   * 与跑道以滑行道相连，全部注册为地面可交互目标。
   */
  buildStartRamp(ap, y, rwid, rw) {
    const g = new THREE.Group();
    g.name = 'start-ramp';
    const rampX = rwid / 2 + 82;
    const rampZ = rw / 2 - 290;
    const concrete = loadTextureSet('./textures/concrete', 12);
    const asphalt = loadTextureSet('./textures/asphalt_01', 26);
    this.startVehicles = this.startVehicles || {};

    const apronMat = new THREE.MeshStandardMaterial({
      map: concrete.map, normalMap: concrete.normalMap,
      roughnessMap: concrete.roughnessMap, roughness: 0.88,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2
    });
    const taxiMat = new THREE.MeshStandardMaterial({
      map: asphalt.map, normalMap: asphalt.normalMap,
      roughnessMap: asphalt.roughnessMap, roughness: 0.94,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2
    });

    // 连接跑道与起始机坪的快速脱离滑行道
    const link = new THREE.Mesh(new THREE.PlaneGeometry(rwid / 2 + 130, 30), taxiMat);
    link.rotation.x = -Math.PI / 2;
    link.position.set(rwid / 2 + 65, y - 0.03, rampZ + 42);
    link.receiveShadow = true;
    g.add(link);

    // 起始机坪混凝土板（扩展以容纳战斗机停机排）
    const apron = new THREE.Mesh(new THREE.PlaneGeometry(250, 265), apronMat);
    apron.rotation.x = -Math.PI / 2;
    apron.position.set(rampX + 32, y - 0.01, rampZ + 32);
    apron.receiveShadow = true;
    g.add(apron);

    // 机坪黄色引导线与机位标线
    const lineMat = new THREE.MeshBasicMaterial({
      color: '#ffd24d',
      polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -6
    });
    const guide = new THREE.Mesh(new THREE.PlaneGeometry(135, 1.2), lineMat);
    guide.rotation.x = -Math.PI / 2;
    guide.position.set(rampX + 20, y + 0.06, rampZ + 42);
    g.add(guide);
    for (const [px, pz] of [[rampX + 12, rampZ - 40], [rampX + 64, rampZ - 40]]) {
      const stand = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 44), lineMat);
      stand.rotation.x = -Math.PI / 2;
      stand.position.set(px, y + 0.06, pz);
      g.add(stand);
    }

    // 两架真实 GLB 停放客机 + 一排战斗机：走上前可直接登机，也可打击
    const parkedDefs = [
      { planeId: 'grab3d-a320', dx: rampX + 12, dz: rampZ - 40, ry: 0.12 },
      { planeId: 'zuujis-b744', dx: rampX + 66, dz: rampZ - 40, ry: -0.15 },
      { planeId: 'zuujis-f22', dx: rampX - 42, dz: rampZ + 98, ry: 0.08 },
      { planeId: 'zuujis-f16', dx: rampX + 4, dz: rampZ + 98, ry: -0.06 },
      { planeId: 'zuujis-f35', dx: rampX + 50, dz: rampZ + 98, ry: 0.1 },
      { planeId: 'zuujis-typhoon', dx: rampX + 96, dz: rampZ + 98, ry: -0.08 }
    ];
    this.parkedPlanes = this.parkedPlanes || [];
    for (const def of parkedDefs) {
      const cfg = PLANES.find(p => p.id === def.planeId) || PLANES[0];
      const holder = new THREE.Group();
      holder.position.set(def.dx, y, def.dz);
      holder.rotation.y = def.ry;
      holder.userData.groundInteractable = { kind: 'parked-plane', name: cfg.name, planeId: cfg.id };
      this.groundInteractables.push(holder);
      this.parkedPlanes.push(holder);
      g.add(holder);
      // 异步载入真实机型 GLB，加入世界就绪追踪，避免进入游戏时停机坪还是空的
      trackReady(createAircraft(cfg).then((ac) => {
        const box = new THREE.Box3().setFromObject(ac.root);
        ac.root.position.y -= box.min.y;
        holder.add(ac.root);
      }).catch(() => {}));
    }

    // 把首页可选的全部真实模型车辆（含防空导弹车 / 双管机枪车）摆到起始机坪
    const vehicleSpots = [
      [-34, 14, 0.35], [-6, 20, -0.25], [22, 16, 0.5],
      [46, 24, -0.4], [-24, 56, 0.9], [12, 58, -0.8],
      [-48, 42, 0.2], [56, 48, -0.55]
    ];
    VEHICLES.forEach((v, i) => {
      const [ox, oz, ry] = vehicleSpots[i % vehicleSpots.length];
      const car = this.makeDrivableCar(v);
      car.position.set(rampX + ox, y, rampZ + oz);
      car.rotation.y = ry;
      car.userData.groundInteractable = { kind: 'vehicle', name: v.name, vehicleId: v.id };
      car.userData.vehicleConfig = v;
      attachVehicleTurret(car, v);
      this.groundInteractables.push(car);
      this.startVehicles[v.id] = car;
      g.add(car);
      // 现成 CC0 GLB 模型加载完成后替换程序化占位车身，武器塔重新挂到货箱上方
      trackReady(normalizeProp(v.model, 9.5, v.yawOffset).then((model) => {
        car.clear();
        car.add(model);
        attachVehicleTurret(car, v);
      }).catch(() => {}));
    });

    return g;
  }

  /** 登机时移除那架停放飞机，避免与玩家驾驶的飞机同时出现两架 */
  removeParkedPlane(obj) {
    if (!obj) return false;
    let removed = false;
    for (const arr of [this.groundInteractables, this.parkedPlanes]) {
      if (!arr) continue;
      const i = arr.indexOf(obj);
      if (i >= 0) { arr.splice(i, 1); removed = true; }
    }
    if (this.life?.removeStatic?.(obj)) removed = true;
    if (removed) {
      obj.visible = false;
      obj.parent?.remove(obj);
    }
    return removed;
  }

  /** 生成一辆可驾驶的地服车辆（有车身、驾驶舱、车轮、车灯与条纹） */
  makeDrivableCar(v) {
    const car = new THREE.Group();
    const paint = new THREE.MeshStandardMaterial({ color: v.color, roughness: 0.32, metalness: 0.35 });
    const cabinMat = new THREE.MeshStandardMaterial({ color: v.cabin || '#1b354a', roughness: 0.1, metalness: 0.7 });
    const wheelGeo = new THREE.CylinderGeometry(0.58, 0.58, 0.38, 12);
    const wheelMat = new THREE.MeshStandardMaterial({ color: '#1d2228', roughness: 0.9 });
    const lampMat = new THREE.MeshBasicMaterial({ color: '#fff3c4' });

    const body = new THREE.Mesh(new THREE.BoxGeometry(2.6, 1.35, 5.6), paint);
    body.position.y = 1.1; body.castShadow = true; car.add(body);
    const cab = new THREE.Mesh(new THREE.BoxGeometry(2.35, 1.05, 2.5), cabinMat);
    cab.position.set(0, 2.25, -0.3); cab.castShadow = true; car.add(cab);
    const stripe = new THREE.Mesh(new THREE.BoxGeometry(2.66, 0.18, 5.62), cabinMat);
    stripe.position.y = 1.28; car.add(stripe);
    const beacon = new THREE.Mesh(
      new THREE.CylinderGeometry(0.18, 0.18, 0.26, 8),
      new THREE.MeshBasicMaterial({ color: '#ffb43d' })
    );
    beacon.position.set(0, 2.92, -0.3); car.add(beacon);
    for (const sx of [-0.85, 0.85]) {
      const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.28, 0.12), lampMat);
      lamp.position.set(sx, 1.15, -2.84); car.add(lamp);
    }
    for (const wx of [-1.28, 1.28]) for (const wz of [-1.75, 1.75]) {
      const w = new THREE.Mesh(wheelGeo, wheelMat);
      w.rotation.z = Math.PI / 2;
      w.position.set(wx, 0.58, wz);
      car.add(w);
    }
    return car;
  }

  /* ---------- 云 ---------- */
  /** 丝缕卷云软边贴图：边缘 alpha 渐隐到 0，避免高空出现硬边灰色矩形块 */
  makeCirrusTexture() {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 128;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.height);
    const blobs = [
      [0.24, 0.56, 0.24, 0.22, 0.52],
      [0.46, 0.46, 0.30, 0.26, 0.74],
      [0.68, 0.54, 0.26, 0.22, 0.50],
      [0.40, 0.62, 0.22, 0.16, 0.36]
    ];
    for (const [cx, cy, rx, ry, a] of blobs) {
      ctx.save();
      ctx.translate(cx * c.width, cy * c.height);
      ctx.scale(rx * c.width, ry * c.height);
      const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      g.addColorStop(0, `rgba(255,255,255,${a})`);
      g.addColorStop(0.5, `rgba(255,255,255,${a * 0.45})`);
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(0, 0, 1, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  buildClouds() {
    // 分层体积云：低层积云 + 高层卷云
    const cumulus = this.makeCloudGeometry(7, 1);
    const cumulusMat = new THREE.MeshStandardMaterial({
      color: '#fdfdff', roughness: 1, metalness: 0, flatShading: true,
      transparent: true, opacity: 0.95
    });
    const count = QUALITY_PRESET.clouds;
    const clouds = new THREE.InstancedMesh(cumulus, cumulusMat, count);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    const p = new THREE.Vector3();
    const rand = mulberry32(4242);
    for (let i = 0; i < count; i++) {
      const a = rand() * Math.PI * 2;
      const rad = 400 + rand() * 19000;
      // 云底高度跟随地形：始终浮在山谷之上，避免"贴地"的棉花团
      const groundHere = terrainHeight(Math.cos(a) * rad, Math.sin(a) * rad);
      const floor = Math.max(700, groundHere + 320);
      p.set(Math.cos(a) * rad, floor + rand() * 900, Math.sin(a) * rad);
      const sc = 55 + rand() * 130;
      s.set(sc * 1.9, sc * 0.42, sc);
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), rand() * 6);
      m.compose(p, q, s);
      clouds.setMatrixAt(i, m);
    }
    clouds.instanceMatrix.needsUpdate = true;
    clouds.frustumCulled = false;
    this.root.add(clouds);
    this.clouds = clouds;

    // 高层卷云：软边渐变贴图，夜间压暗，不再是一块突兀的灰色矩形
    const cirrusMat = new THREE.MeshBasicMaterial({
      map: this.makeCirrusTexture(),
      color: '#ffffff', transparent: true, opacity: 0.26,
      depthWrite: false, side: THREE.DoubleSide, fog: false
    });
    this.cirrus = [];
    const rand2 = mulberry32(717);
    for (let i = 0; i < 8; i++) {
      const cirrus = new THREE.Mesh(
        new THREE.PlaneGeometry(1100 + rand2() * 900, 260 + rand2() * 200),
        cirrusMat
      );
      cirrus.rotation.x = -Math.PI / 2;
      cirrus.rotation.z = rand2() * 6.28;
      cirrus.position.set((rand2() - 0.5) * 26000, 1500 + rand2() * 500, (rand2() - 0.5) * 26000);
      cirrus.userData.baseX = cirrus.position.x;
      cirrus.userData.baseZ = cirrus.position.z;
      this.root.add(cirrus);
      this.cirrus.push(cirrus);
    }
  }

  makeCloudGeometry(spheres, detail) {
    const parts = [
      [0, 0, 0, 1.0], [-1.35, -0.16, 0.2, 0.76], [1.4, -0.12, -0.1, 0.8],
      [0.45, 0.46, 0.36, 0.7], [-0.6, 0.42, -0.32, 0.64], [0.15, 0.72, -0.2, 0.5]
    ];
    const geos = parts.map(([x, y, z, r]) => {
      const g = new THREE.IcosahedronGeometry(r, detail);
      g.translate(x, y, z);
      return g;
    });
    let posCount = 0;
    for (const g of geos) posCount += g.attributes.position.count;
    const pos = new Float32Array(posCount * 3);
    const nor = new Float32Array(posCount * 3);
    let po = 0;
    for (const g of geos) {
      pos.set(g.attributes.position.array, po * 3);
      nor.set(g.attributes.normal.array, po * 3);
      po += g.attributes.position.count;
    }
    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    merged.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    return merged;
  }

  /* ---------- 远景植被（实例化散布） ---------- */
  buildFarScenery() {
    const rand = mulberry32(9137);

    // ---- 树：程序化低多边形，阔叶 + 针叶两种形态 ----
    // 三角面预算：单棵阔叶约 64 面、针叶约 66 面，
    // 30000 棵总量控制在 2M 面以内（iPad Air M3 需留出阴影与主场景预算）
    const trunkGeo = new THREE.CylinderGeometry(0.45, 0.8, 5.5, 5, 1, true);
    trunkGeo.translate(0, 2.75, 0);
    // 阔叶树冠：二十面体（低多边形块面感），半径略放大补偿细分减少
    const canopyGeo = new THREE.IcosahedronGeometry(4.8, 0);
    canopyGeo.translate(0, 8.2, 0);
    const canopyTopGeo = new THREE.IcosahedronGeometry(3.2, 0);
    canopyTopGeo.translate(0, 11.6, 0);
    // 针叶树冠：三层锥体叠加，典型云杉轮廓
    const coniferGeo = new THREE.ConeGeometry(3.4, 6.2, 6);
    coniferGeo.translate(0, 7.2, 0);
    const coniferMidGeo = new THREE.ConeGeometry(2.5, 5.0, 6);
    coniferMidGeo.translate(0, 10.6, 0);
    const coniferTopGeo = new THREE.ConeGeometry(1.5, 3.4, 6);
    coniferTopGeo.translate(0, 13.4, 0);

    const trunkMat = new THREE.MeshStandardMaterial({ color: '#5b4632', roughness: 0.95 });
    const leafMat = new THREE.MeshStandardMaterial({ color: '#4f7d3c', roughness: 0.92, flatShading: true });
    const leafTopMat = new THREE.MeshStandardMaterial({ color: '#5f9147', roughness: 0.9, flatShading: true });
    const coniferMat = new THREE.MeshStandardMaterial({ color: '#2f5a3a', roughness: 0.93, flatShading: true });
    const coniferTopMat = new THREE.MeshStandardMaterial({ color: '#3a6b45', roughness: 0.92, flatShading: true });

    const TREES = QUALITY_PRESET.trees;
    // 4×4 空间分块：每块独立 InstancedMesh 并计算真实包围球，
    // 让视锥剔除真正生效（全局单批实例包围盒覆盖 64km，等于永不剔除）。
    // 同时不再为针叶/阔叶占位零缩放实例，总实例数从 60000 降到约 25000。
    const CHUNK_DIV = 4;
    const chunkCount = CHUNK_DIV * CHUNK_DIV;
    const treeBuckets = Array.from({ length: chunkCount }, () => ({ all: [], broad: [], conifer: [] }));
    const rockBuckets = Array.from({ length: chunkCount }, () => []);
    const halfWorld = this.map.size * 0.5;
    const chunkSpan = this.map.size / CHUNK_DIV;
    const chunkOf = (x, z) => {
      const cx = THREE.MathUtils.clamp(Math.floor((x + halfWorld) / chunkSpan), 0, CHUNK_DIV - 1);
      const cz = THREE.MathUtils.clamp(Math.floor((z + halfWorld) / chunkSpan), 0, CHUNK_DIV - 1);
      return cz * CHUNK_DIV + cx;
    };
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    const p = new THREE.Vector3();

    // 林区中心点：在植被密度场上做拒绝采样，挑出森林最密的地方作为林子中心
    // 每棵树从某个林子中心附近生成 → 树聚成团，远看是成片森林而不是均匀撒点
    const groveSeeds = [];
    const gr = mulberry32(555);
    let seedGuard = 0;
    while (groveSeeds.length < 220 && seedGuard++ < 60000) {
      const x = (gr() - 0.5) * this.map.size * 0.90;
      const z = (gr() - 0.5) * this.map.size * 0.90;
      const fd = forestDensity(x, z);
      if (fd < 0.45) continue;
      const h = terrainHeight(x, z);
      if (h < 14 || h > 1050) continue;
      groveSeeds.push({ x, z, r: 260 + gr() * 520, fd });
    }
    // 备用：若林子中心不足，用全图随机补齐
    if (groveSeeds.length === 0) {
      for (let i = 0; i < 60; i++) {
        groveSeeds.push({
          x: (gr() - 0.5) * this.map.size * 0.88,
          z: (gr() - 0.5) * this.map.size * 0.88,
          r: 400 + gr() * 900,
          fd: 0.8
        });
      }
    }

    let placed = 0;
    let guard = 0;
    while (placed < TREES && guard++ < TREES * 60) {
      const g = groveSeeds[placed % groveSeeds.length];
      const a = rand() * Math.PI * 2;
      // 平方根分布 → 林子中心密、边缘疏
      const rad = Math.sqrt(rand()) * g.r;
      const x = g.x + Math.cos(a) * rad;
      const z = g.z + Math.sin(a) * rad;
      const h = terrainHeight(x, z);
      // 树线：低于 1050m 都能长树（高山顶是裸岩）
      if (h < 14 || h > 1050) continue;
      // 陡坡不长树
      const slope = Math.abs(terrainHeight(x + 40, z) - h) + Math.abs(terrainHeight(x, z + 40) - h);
      if (slope > 140) continue;
      // 植被密度决定这里有没有树
      const fd = forestDensity(x, z);
      if (rand() > fd * 1.25) continue;
      // 避开机场
      let skip = false;
      for (const ap of this.map.airports) {
        if (Math.hypot(x - ap.x, z - ap.z) < 2200) { skip = true; break; }
      }
      if (skip) continue;
      // 树高 9~24 米，接近真实乔木
      const sc = 1.5 + rand() * 2.1;
      s.set(sc, sc * (0.85 + rand() * 0.7), sc);
      p.set(x, h - 0.4, z);
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), rand() * 6.28);
      m.compose(p, q, s);
      // 高海拔与高纬度倾向针叶林，低海拔为阔叶林 —— 垂直地带性植被分异
      const coniferChance = THREE.MathUtils.clamp(
        (h - 180) / 500 + (rand() - 0.5) * 0.55, 0, 1);
      const isConifer = rand() < coniferChance;
      const bucket = treeBuckets[chunkOf(x, z)];
      const entry = { m: m.clone(), isConifer };
      bucket.all.push(entry);
      (isConifer ? bucket.conifer : bucket.broad).push(entry);
      placed++;
    }
    // 按块生成实例网格：只保留一层投影（阔叶树冠），省下阴影 pass 的一半三角面
    const treeParts = [
      [trunkGeo, trunkMat, 'all', false, false],
      [canopyGeo, leafMat, 'broad', true, true],
      [canopyTopGeo, leafTopMat, 'broad', false, false],
      [coniferGeo, coniferMat, 'conifer', false, false],
      [coniferMidGeo, coniferMat, 'conifer', false, false],
      [coniferTopGeo, coniferTopMat, 'conifer', false, false]
    ];
    this.trees = [];
    for (let ci = 0; ci < chunkCount; ci++) {
      const bucket = treeBuckets[ci];
      if (!bucket.all.length) continue;
      for (const [geo, mat, key, cast, receive] of treeParts) {
        const list = bucket[key];
        if (!list.length) continue;
        const mesh = new THREE.InstancedMesh(geo, mat, list.length);
        mesh.name = `trees-${key}-c${ci}`;
        for (let i = 0; i < list.length; i++) mesh.setMatrixAt(i, list[i].m);
        mesh.instanceMatrix.needsUpdate = true;
        mesh.computeBoundingSphere();
        mesh.castShadow = cast;
        mesh.receiveShadow = receive;
        this.root.add(mesh);
        this.trees.push(mesh);
      }
    }
    // 调试：林子中心坐标，方便在飞行中快速定位到有森林的地方
    this.groveSeeds = groveSeeds;

    // 岩石（同样分块）
    const rockGeo = new THREE.DodecahedronGeometry(2.4, 0);
    const rockMat = new THREE.MeshStandardMaterial({ color: '#8a8377', roughness: 0.96, flatShading: true });
    const ROCKS = QUALITY_PRESET.rocks;
    placed = 0; guard = 0;
    while (placed < ROCKS && guard++ < ROCKS * 40) {
      const x = (rand() - 0.5) * this.map.size * 0.86;
      const z = (rand() - 0.5) * this.map.size * 0.86;
      const h = terrainHeight(x, z);
      if (h < 60 || h > 1500) continue;
      let skip = false;
      for (const ap of this.map.airports) {
        if (Math.hypot(x - ap.x, z - ap.z) < 1600) { skip = true; break; }
      }
      if (skip) continue;
      const sc = 0.7 + rand() * 2.6;
      s.set(sc, sc * (0.6 + rand() * 0.6), sc * (0.8 + rand() * 0.5));
      p.set(x, h - sc * 0.5, z);
      q.setFromEuler(new THREE.Euler(rand() * 0.6, rand() * 6.28, rand() * 0.6));
      m.compose(p, q, s);
      rockBuckets[chunkOf(x, z)].push(m.clone());
      placed++;
    }
    this.rocks = [];
    for (let ci = 0; ci < chunkCount; ci++) {
      const list = rockBuckets[ci];
      if (!list.length) continue;
      const rocks = new THREE.InstancedMesh(rockGeo, rockMat, list.length);
      rocks.name = `rocks-c${ci}`;
      for (let i = 0; i < list.length; i++) rocks.setMatrixAt(i, list[i]);
      rocks.instanceMatrix.needsUpdate = true;
      rocks.computeBoundingSphere();
      rocks.castShadow = true;
      this.root.add(rocks);
      this.rocks.push(rocks);
    }

    this.buildRivers();
    this.buildCities(rand);
    this.buildRoads();
  }

  /* ---------- 河流 ---------- */
  buildRivers() {
    // 河流用弯曲的带状网格，贴着地形高度；降低法线平铺频率并抬高水面，避免掠射角摩尔纹与地形穿插闪动
    const riverNorm = makeWaterNormalMap(8);
    this.waterNormals = this.waterNormals || [];
    this.waterNormals.push(riverNorm);
    const waterMat = new THREE.MeshStandardMaterial({
      color: '#2b7fa8', roughness: 0.16, metalness: 0.55,
      normalMap: riverNorm, normalScale: new THREE.Vector2(0.14, 0.14),
      transparent: true, opacity: 0.9,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2
    });
    const rand = mulberry32(3311);
    this.riverPaths = [];

    const rivers = [
      { from: [-16000, -12000], to: [16000, 6000], width: 260, bend: 5 },
      { from: [-14000, 14000], to: [12000, -14000], width: 190, bend: 7 }
    ];

    for (const r of rivers) {
      const pts = [];
      const N = 240;
      const dx = (r.to[0] - r.from[0]) / N;
      const dz = (r.to[1] - r.from[1]) / N;
      const nx = -dz, nz = dx;
      const len = Math.hypot(nx, nz) || 1;
      // 平滑多频正弦（固定相位），不再逐点随机抖动，彻底消除河道尖角
      const p1 = rand() * Math.PI * 2;
      const p2 = rand() * Math.PI * 2;
      const p3 = rand() * Math.PI * 2;
      for (let i = 0; i <= N; i++) {
        const t = i / N;
        const wobble =
          Math.sin(t * Math.PI * r.bend + p1) * 1150 +
          Math.sin(t * Math.PI * (r.bend * 2.1) + p2) * 360 +
          Math.sin(t * Math.PI * 1.15 + p3) * 220;
        const x = r.from[0] + dx * i + (nx / len) * wobble;
        const z = r.from[1] + dz * i + (nz / len) * wobble;
        pts.push(new THREE.Vector2(x, z));
      }

      // 构建圆润带状几何：法线取隔点中心差分，宽度平滑收放
      const positions = [];
      const indices = [];
      const uvs = [];
      for (let i = 0; i <= N; i++) {
        const cur = pts[i];
        const prev = pts[Math.max(0, i - 2)];
        const next = pts[Math.min(N, i + 2)];
        const tx = next.x - prev.x, tz = next.y - prev.y;
        const tl = Math.hypot(tx, tz) || 1;
        const px = -tz / tl, pz = tx / tl;
        const t = i / N;
        const w = r.width * (0.92 + Math.sin(t * Math.PI * 5 + p2) * 0.11 + Math.sin(t * Math.PI * 9 + p3) * 0.05);
        for (const side of [-1, 1]) {
          const x = cur.x + px * w * side;
          const z = cur.y + pz * w * side;
          positions.push(x, terrainHeight(x, z) + 5, z);
          uvs.push(side > 0 ? 1 : 0, i / 18);
        }
      }
      for (let i = 0; i < N; i++) {
        const a = i * 2, b = i * 2 + 1, c = i * 2 + 2, d = i * 2 + 3;
        indices.push(a, b, c, b, d, c);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      geo.setIndex(indices);
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(geo, waterMat);
      mesh.receiveShadow = true;
      this.root.add(mesh);
      // 供内河船只沿真实河道航行
      this.riverPaths.push(makePath(pts.map(v => ({
        x: v.x, z: v.y, y: terrainHeight(v.x, v.y) + 5.2
      })), false));
    }
  }

  /* ---------- 公路网 ---------- */
  buildRoads() {
    const asphalt = loadTextureSet('./textures/asphalt_01', 40);
    const roadMat = new THREE.MeshStandardMaterial({
      map: asphalt.map, normalMap: asphalt.normalMap,
      roughnessMap: asphalt.roughnessMap, roughness: 0.9, metalness: 0.02,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2
    });
    const rand = mulberry32(6161);
    this.roadPaths = [];

    // 连接所有机场的公路网（全连接，保证每座机场都能开车到其它机场）
    const aps = this.map.airports;
    const roads = [];
    for (let i = 0; i < aps.length; i++) {
      for (let j = i + 1; j < aps.length; j++) roads.push([aps[i], aps[j]]);
    }

    for (const [a, b] of roads) {
      const N = 90;
      const positions = [];
      const indices = [];
      const uvs = [];
      const centerPts = [];
      const halfW = 16;
      for (let i = 0; i <= N; i++) {
        const t = i / N;
        // 用平滑曲线让公路自然弯曲
        const x = THREE.MathUtils.lerp(a.x, b.x, t) + Math.sin(t * Math.PI * 2) * 700 * (rand() * 0.4 + 0.5);
        const z = THREE.MathUtils.lerp(a.z, b.z, t) + Math.cos(t * Math.PI * 3) * 600 * (rand() * 0.4 + 0.5);
        const x2 = THREE.MathUtils.lerp(a.x, b.x, Math.min(1, t + 0.01)) + Math.sin(Math.min(1, t + 0.01) * Math.PI * 2) * 700;
        const z2 = THREE.MathUtils.lerp(a.z, b.z, Math.min(1, t + 0.01)) + Math.cos(Math.min(1, t + 0.01) * Math.PI * 3) * 600;
        const tx = x2 - x, tz = z2 - z;
        const tl = Math.hypot(tx, tz) || 1;
        const px = -tz / tl, pz = tx / tl;
        // 路面中心高度取两侧顶点的平均，保证车流贴着真实沥青而非嵌入/悬空
        const sideHeights = [-1, 1].map(side => terrainHeight(x + px * halfW * side, z + pz * halfW * side) + 2.2);
        centerPts.push({ x, z, y: (sideHeights[0] + sideHeights[1]) * 0.5 });
        for (const side of [-1, 1]) {
          const rx = x + px * halfW * side;
          const rz = z + pz * halfW * side;
          positions.push(rx, terrainHeight(rx, rz) + 2.2, rz);
          uvs.push(side > 0 ? 1 : 0, t * 60);
        }
      }
      for (let i = 0; i < N; i++) {
        const p0 = i * 2, p1 = i * 2 + 1, p2 = i * 2 + 2, p3 = i * 2 + 3;
        // 法线朝上（逆时针），否则单面材质从空中看会整条公路消失
        indices.push(p0, p1, p2, p1, p3, p2);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      geo.setIndex(indices);
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(geo, roadMat);
      mesh.receiveShadow = true;
      this.root.add(mesh);
      // 供自由世界车流沿真实沥青路面行驶
      this.roadPaths.push(makePath(centerPts, false));
    }
  }

  /** 收集城市楼群选址与水泥台地基座，交给 SettlementSystem 用真实 CC0 建筑 GLB 渲染 */
  buildCities(rand) {
    const concrete = loadTextureSet('./textures/concrete', 8);
    for (const c of this.map.cities) {
      const group = new THREE.Group();
      const placements = [];
      let guard = 0;
      // 城市基面：取城区中心高度，城区整体建在平地上而不是顺着山坡起伏
      const baseY = terrainHeight(c.x, c.z);
      const cap = Math.min(c.n, QUALITY_PRESET.cityPer || 14); // 按画质档位控制单城栋数
      while (placements.length < cap && guard++ < cap * 40) {
        const a = rand() * Math.PI * 2;
        const rad = Math.sqrt(rand()) * c.r;
        const x = c.x + Math.cos(a) * rad;
        const z = c.z + Math.sin(a) * rad;
        const h = terrainHeight(x, z);
        if (h < 4) continue;
        // 只建在接近城区基面的平地上，避免楼群挂在山坡上
        if (Math.abs(h - baseY) > 22) continue;
        // 陡坡不建
        const slope = Math.abs(terrainHeight(x + 30, z) - h) + Math.abs(terrainHeight(x, z + 30) - h);
        if (slope > 26) continue;
        // 森林区不建楼
        if (forestDensity(x, z) > 0.35) continue;
        placements.push({
          x, z,
          w: 14 + rand() * 26,
          d: 14 + rand() * 26,
          ht: 16 + Math.pow(rand(), 2.4) * 150,
          yaw: Math.floor(rand() * 4) * Math.PI / 2
        });
      }

      // 城市台地基座：把城区基面与周边山地的接缝填平，
      // 避免楼群"悬浮"在山坡上；同时给城区一块水泥地坪
      const padH = Math.max(3, baseY - Math.min(baseY, terrainHeight(c.x + c.r * 1.2, c.z)) + 4);
      const pad = new THREE.Mesh(
        new THREE.CylinderGeometry(c.r * 1.05, c.r * 1.12, padH, 40, 1),
        new THREE.MeshStandardMaterial({
          color: '#6f7377', roughness: 0.94, metalness: 0.02,
          map: concrete.map, normalMap: concrete.normalMap, roughnessMap: concrete.roughnessMap
        })
      );
      pad.position.set(c.x, baseY - padH / 2 + 0.5, c.z);
      pad.receiveShadow = true;
      group.add(pad);
      this.root.add(group);
      this._citySpecs.push({ x: c.x, z: c.z, baseY, placements });
    }
  }

  /* ---------- 任务标记 ---------- */
  clearMarkers() {
    for (const m of this.markers) this.root.remove(m);
    this.markers = [];
    this.animated = [];
    if (this.dropZone) { this.root.remove(this.dropZone); this.dropZone = null; }
    if (this.fireZone) { this.root.remove(this.fireZone); this.fireZone = null; }
    this.fireZoneState = null;
    for (const r of this.explorerRings) this.root.remove(r);
    this.explorerRings = [];
  }

  addRing(x, y, z, label = '') {
    const group = new THREE.Group();
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(30, 2.6, 12, 44),
      new THREE.MeshStandardMaterial({
        color: '#ffb84d', emissive: '#ff9f43', emissiveIntensity: 0.85,
        roughness: 0.28, metalness: 0.3
      })
    );
    group.add(ring);
    const inner = new THREE.Mesh(
      new THREE.TorusGeometry(25.5, 0.7, 8, 40),
      new THREE.MeshBasicMaterial({ color: '#fff3d4', toneMapped: false })
    );
    group.add(inner);
    group.position.set(x, y, z);
    group.userData = { radius: 30, label, passed: false };
    this.root.add(group);
    this.markers.push(group);
    this.animated.push({ obj: ring, type: 'spin' });
    return group;
  }

  /** 自定义航线航标：轻盈的橙色光环 + 淡光柱，近处不刺眼、远处仍可辨 */
  addPlanBeacon(x, y, z, active = false) {
    const group = new THREE.Group();
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(30, 1.8, 10, 40),
      new THREE.MeshStandardMaterial({
        color: active ? '#ffb84d' : '#7ee6ff',
        emissive: active ? '#ff9f43' : '#38d6ff',
        emissiveIntensity: active ? 0.55 : 0.24,
        transparent: true, opacity: active ? 0.72 : 0.38,
        roughness: 0.25, metalness: 0.25, depthWrite: false, toneMapped: false
      })
    );
    group.add(ring);
    const inner = new THREE.Mesh(
      new THREE.TorusGeometry(23, 0.55, 8, 32),
      new THREE.MeshBasicMaterial({
        color: active ? '#fff3d4' : '#d6f7ff',
        transparent: true, opacity: active ? 0.55 : 0.25,
        depthWrite: false, toneMapped: false
      })
    );
    group.add(inner);
    const beam = new THREE.Mesh(
      new THREE.CylinderGeometry(2.2, 2.2, 220, 10, 1, true),
      new THREE.MeshBasicMaterial({
        color: active ? '#ffc857' : '#7ee6ff',
        transparent: true, opacity: active ? 0.09 : 0.04,
        depthWrite: false, side: THREE.DoubleSide, fog: false,
        blending: THREE.AdditiveBlending, toneMapped: false
      })
    );
    beam.position.y = 110;
    group.add(beam);
    group.position.set(x, y, z);
    group.userData = { radius: 30, label: 'flightplan', active, ring, inner, beam };
    this.root.add(group);
    this.markers.push(group);
    this.animated.push({ obj: ring, type: 'spin' });
    if (!active) group.scale.setScalar(0.85);
    return group;
  }

  /** 切换自定义航线航标的高亮状态（当前目标橙色，其余青色预览） */
  setPlanBeaconActive(group, active) {
    if (!group?.userData?.ring) return;
    const u = group.userData;
    u.active = active;
    u.ring.material.color.set(active ? '#ffb84d' : '#7ee6ff');
    u.ring.material.emissive.set(active ? '#ff9f43' : '#38d6ff');
    u.ring.material.emissiveIntensity = active ? 0.55 : 0.24;
    u.ring.material.opacity = active ? 0.72 : 0.38;
    u.inner.material.color.set(active ? '#fff3d4' : '#d6f7ff');
    u.inner.material.opacity = active ? 0.55 : 0.25;
    u.beam.material.color.set(active ? '#ffc857' : '#7ee6ff');
    u.beam.material.opacity = active ? 0.09 : 0.04;
    group.scale.setScalar(active ? 1 : 0.85);
  }

  /** 开放世界探索航标：沿地图撒一圈 */
  addExplorerRings() {
    for (const r of this.explorerRings) this.root.remove(r);
    this.explorerRings = [];
    const rand = mulberry32(5150);
    const landmarkNames = [
      '小宇仔秘密基地', '云顶观测站', '蓝湾灯塔', '雪山之巅', '彩虹谷',
      '星尘停机坪', '长风峡谷', '翡翠湖心', '晨曦航标', '小机长瞭望台'
    ];
    for (let i = 0; i < 26; i++) {
      const a = rand() * Math.PI * 2;
      const rad = 1800 + rand() * 14000;
      const x = Math.cos(a) * rad;
      const z = Math.sin(a) * rad;
      const ground = terrainHeight(x, z);
      const y = Math.max(ground + 220, 260 + rand() * 700);
      const r = this.addRing(x, y, z, 'explore');
      r.userData.isExplorer = true;
      r.userData.name = landmarkNames[i] || `神秘航标 ${i + 1}`;
      this.explorerRings.push(r);
    }
  }

  addDropZone(x, z) {
    const g = new THREE.Group();
    g.position.set(x, terrainHeight(x, z) + 1, z);
    const pad = new THREE.Mesh(
      new THREE.CylinderGeometry(45, 45, 1.4, 32),
      new THREE.MeshStandardMaterial({ color: '#ffe08a', emissive: '#ffb84d', emissiveIntensity: 0.45 })
    );
    pad.position.y = 0.7;
    g.add(pad);
    const beam = new THREE.Mesh(
      new THREE.CylinderGeometry(7, 42, 280, 18, 1, true),
      new THREE.MeshBasicMaterial({
        color: '#ffd97d', transparent: true, opacity: 0.24,
        side: THREE.DoubleSide, depthWrite: false
      })
    );
    beam.position.y = 140;
    g.add(beam);
    this.root.add(g);
    this.dropZone = g;
    return g;
  }

  addFireZone(x, z) {
    const g = new THREE.Group();
    g.position.set(x, terrainHeight(x, z), z);
    const flames = [];
    for (let i = 0; i < 9; i++) {
      const flame = new THREE.Mesh(
        new THREE.ConeGeometry(18 + (i % 3) * 6, 46 + (i % 4) * 14, 7),
        new THREE.MeshBasicMaterial({ color: i % 2 ? '#ff7b3d' : '#ffb347', toneMapped: false })
      );
      flame.position.set((i - 4) * 32, 26, ((i * 53) % 70 - 35));
      g.add(flame);
      flames.push(flame);
    }
    const smoke = new THREE.Mesh(
      new THREE.CylinderGeometry(10, 34, 180, 14),
      new THREE.MeshBasicMaterial({ color: '#5a5a5e', transparent: true, opacity: 0.22, depthWrite: false })
    );
    smoke.position.y = 110;
    g.add(smoke);
    this.root.add(g);
    this.fireZone = g;
    this.fireZoneState = { x, z, intensity: 1, flames, smoke };
    return g;
  }

  /** 按洒水进度（1 → 0）实时缩小火苗、淡化烟柱，扑灭后隐藏火场 */
  setFireIntensity(ratio) {
    const st = this.fireZoneState;
    if (!st) return;
    const v = Math.max(0, Math.min(1, ratio));
    st.intensity = v;
    for (const f of st.flames) {
      f.visible = v > 0.01;
      f.scale.y = Math.max(0.05, v);
    }
    if (st.smoke) {
      st.smoke.visible = v > 0.01;
      st.smoke.material.opacity = 0.22 * v;
    }
  }

  /* ---------- 每帧更新 ---------- */
  update(dt, planePos, lifeFocus = planePos, syncEntities = true) {
    this.clock = (this.clock || 0) + dt;
    for (const a of this.animated) {
      if (a.type === 'spin') a.obj.rotation.z += dt * 0.85;
    }
    // 只渲染玩家附近机场的地服模型（远处机场隐藏，省约 75% 地服三角面与 drawCalls）
    if (this.supportHolders) {
      for (const v of this.supportHolders) {
        v.obj.visible = Math.hypot(v.apron.x - planePos.x, v.apron.z - planePos.z) < 6500;
      }
    }
    // 地服车辆巡回（被玩家驾驶时暂停自动巡回）
    if (this.groundVehicles) {
      for (const v of this.groundVehicles) {
        if (v.obj.userData.groundDriven) continue;
        const a = this.clock * v.speed + v.phase;
        const dx = -Math.sin(a) * v.ampX;
        const dz = Math.cos(a) * v.ampZ;
        v.obj.position.set(v.ox + Math.cos(a) * v.ampX, v.oy, v.oz + Math.sin(a) * v.ampZ);
        v.obj.rotation.y = Math.atan2(-dx, -dz) + v.baseRy;
      }
    }
    // 登机桥缓慢伸缩（仅在可见的附近机场更新）
    if (this.bridges) {
      for (const b of this.bridges) {
        if (!b.obj.visible) continue;
        const ext = (Math.sin(this.clock * 0.18 + b.phase) * 0.5 + 0.5) * 4.5;
        b.obj.position.set(
          b.ox + Math.cos(b.baseRy) * ext,
          b.oy,
          b.oz - Math.sin(b.baseRy) * ext
        );
      }
    }
    // 水面波纹缓慢漂移
    if (this.waterNormals) {
      for (const n of this.waterNormals) {
        n.offset.x = this.clock * 0.012;
        n.offset.y = this.clock * 0.008 + Math.sin(this.clock * 0.11) * 0.04;
      }
    }
    // AI 空中交通与自由世界动态生命（联机客机只回放主机快照，不跑本地模拟）
    if (syncEntities) {
      if (this.traffic) this.traffic.update(dt, planePos);
      if (this.life) this.life.update(dt, lifeFocus || planePos);
    }
    if (this.damageFX) this.damageFX.update(dt);
    if (!planePos) return;
    // 首帧已渲染，渐进载入建筑模板，不阻塞启动进度
    if (this.settlements && !this.settlements.started) this.settlements.start();
    if (this.settlements) this.settlements.update(dt, planePos);

    // 天空穹顶跟随（永远看不到边界），云层保持世界坐标
    this.sky.position.set(planePos.x, 0, planePos.z);
    if (this.cirrus) for (const c of this.cirrus) {
      if (c.userData.baseX === undefined) {
        c.userData.baseX = c.position.x;
        c.userData.baseZ = c.position.z;
      }
      c.position.x = c.userData.baseX;
      c.position.z = c.userData.baseZ;
    }

    // 阴影相机跟随飞机，按 ~8m 纹素网格对齐，
    // 避免连续平移时阴影采样点每帧漂移导致地面阴影边缘闪烁
    const shadowSnap = 8;
    const sx = Math.round(planePos.x / shadowSnap) * shadowSnap;
    const sz = Math.round(planePos.z / shadowSnap) * shadowSnap;
    this.sun.position.set(sx + 420, 820, sz - 640);
    this.sun.target.position.set(sx, 0, sz);
    this.sun.target.updateMatrixWorld();

    // 降水粒子：跟随飞机的盒式粒子场（超出边界即回卷）
    if (this.precip && planePos) {
      const arr = this.precip.geometry.attributes.position.array;
      const box = this.precipBox;
      const fall = this.precipSpeed || 20;
      const drift = this.weatherWind ? this.weatherWind * 0.55 : 2;
      const snow = this.precipType === 'snow';
      for (let i = 0; i < arr.length / 3; i++) {
        const v = this.precipVel[i];
        arr[i * 3 + 1] -= fall * v * dt;
        arr[i * 3] += drift * v * dt;
        arr[i * 3 + 2] += (snow ? Math.sin(performance.now() * 0.001 + i) * 3 : 0) * dt;
        // 相对飞机的位置回卷
        const dx = arr[i * 3] - (planePos.x - this.precipOrigin.x);
        const dy = arr[i * 3 + 1] - planePos.y;
        const dz = arr[i * 3 + 2] - (planePos.z - this.precipOrigin.z);
        if (dy < -box * 0.55) {
          arr[i * 3 + 1] += box * 1.1;
        }
        if (Math.abs(dx) > box) arr[i * 3] -= Math.sign(dx) * box * 2;
        if (Math.abs(dz) > box) arr[i * 3 + 2] -= Math.sign(dz) * box * 2;
      }
      this.precip.geometry.attributes.position.needsUpdate = true;
      // 粒子场跟随飞机（保持在相机附近才看得见）
      this.precip.position.set(planePos.x, planePos.y - box * 0.3, planePos.z);
    }
  }

  /* ============================================================
     高度查询（物理层碰撞用）
     ============================================================ */

  /**
   * 地面高度：与渲染网格同源的双线性插值。
   *
   * 物理层必须用这个值判断接地，否则会出现两种穿模：
   *  1) 用 y<=0 判断 → 低空飞越山体时直接穿山
   *  2) 用解析高度判断 → 与渲染网格有偏差，飞机贴着山面却判定还在空中
   * 用同一张高度表，两者永远不会脱节。
   */
  /** 判断坐标是否位于任一机场的任一条跑道范围（接地判定用于区分正常着陆与撞山） */
  isOverRunway(x, z) {
    for (const ap of this.map.airports) {
      const dx = x - ap.x, dz = z - ap.z;
      const c = Math.cos(ap.heading || 0), sn = Math.sin(ap.heading || 0);
      const ax = dx * c - dz * sn;
      const az = dx * sn + dz * c;
      const rws = ap.runways || [{ offsetX: 0, offsetZ: 0, length: ap.runwayLength, width: ap.runwayWidth }];
      for (const rw of rws) {
        const rx = ax - (rw.offsetX || 0), rz = az - (rw.offsetZ || 0);
        const rc = Math.cos(rw.heading || 0), rs = Math.sin(rw.heading || 0);
        const lx = rx * rc - rz * rs;
        const lz = rx * rs + rz * rc;
        if (Math.abs(lx) <= (rw.width || ap.runwayWidth || 60) * 0.5 + 22 &&
            Math.abs(lz) <= (rw.length || ap.runwayLength || 3000) * 0.5 + 60) return true;
      }
    }
    return false;
  }

  /** 一键降落生成的临时平坦安全区 */
  isOverLandingZone(x, z) {
    const z0 = this.activeLandingZone;
    if (!z0) return false;
    return Math.hypot(x - z0.x, z - z0.z) <= z0.radius;
  }

  /** 检查某点周围是否足够平坦、无建筑、不是海面 */
  _isFlatSpot(x, z, spreadLimit = 5, allowLow = false, minY = null) {
    const heights = [];
    for (const dx of [-110, 0, 110]) {
      for (const dz of [-110, 0, 110]) heights.push(this.groundHeight(x + dx, z + dz));
    }
    const min = Math.min(...heights), max = Math.max(...heights);
    if (max - min > spreadLimit) return false;
    const floor = minY !== null ? minY : (allowLow ? -999 : 1.5);
    if (max < floor) return false; // 海面不可降落（跑道低海拔除外）
    for (const b of this.buildingColliders || []) {
      const cx = Math.max(b.minX, Math.min(x, b.maxX));
      const cz = Math.max(b.minZ, Math.min(z, b.maxZ));
      if (Math.hypot(x - cx, z - cz) < 140) return false;
    }
    return { y: (min + max) / 2, spread: max - min };
  }

  /** 远离跑道保护区（含 180m 缓冲），供平地降落点选址 */
  _isClearOfRunways(x, z, margin = 180) {
    for (const dx of [-margin, 0, margin]) {
      for (const dz of [-margin, 0, margin]) {
        if (this.isOverRunway(x + dx, z + dz)) return false;
      }
    }
    return true;
  }

  /** 在地图里预先勘测并标记多处真正的「平地降落点」（非跑道） */
  _buildFlatLandingSpots() {
    const rand = mulberry32((this.map.seed || 1) + 7717);
    const names = [
      '蓝湾草坪降落点', '西岭草甸', '东岸沙洲', '晨光平原', '云影牧场地',
      '银湖平坦地带', '亲子露营草坪', '风车谷平地', '白沙海岸', '货运广场',
      '南丘停机草坪', '星港补给平地', '林间空地', '河谷平坦牧场', '远山平台'
    ];
    const anchors = [];
    for (const ap of this.map.airports || []) {
      for (let k = 0; k < 14; k++) {
        const a = (k / 14) * Math.PI * 2 + rand() * 0.3;
        const r = 620 + rand() * 2400;
        anchors.push({ x: ap.x + Math.cos(a) * r, z: ap.z + Math.sin(a) * r });
      }
    }
    for (const c of (this.map.cities || []).slice(0, 5)) {
      for (let k = 0; k < 4; k++) {
        const a = (k / 4) * Math.PI * 2 + rand() * 0.6;
        const r = 320 + rand() * 700;
        anchors.push({ x: c.x + Math.cos(a) * r, z: c.z + Math.sin(a) * r });
      }
    }
    // 打乱后筛选，保证分布均匀而不是全挤在第一个机场旁
    for (let i = anchors.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [anchors[i], anchors[j]] = [anchors[j], anchors[i]];
    }
    const spots = [];
    for (const a of anchors) {
      if (spots.length >= 14) break;
      if (!this._isClearOfRunways(a.x, a.z)) continue;
      if (spots.some(s => Math.hypot(s.x - a.x, s.z - a.z) < 850)) continue;
      const f = this._isFlatSpot(a.x, a.z, 9, false, 2.2);
      if (!f) continue;
      const spot = {
        x: a.x, z: a.z, y: f.y, spread: f.spread,
        name: names[spots.length % names.length],
        isRunway: false, flat: true, radius: 380, yaw: rand() * Math.PI * 2
      };
      spots.push(spot);
    }
    this.flatSpots = spots;
    this._renderFlatSpotMarkers();
  }

  /** 在平坦降落点渲染轻量地面标识（绿色圆环 + 白色十字，方便孩子肉眼识别） */
  _renderFlatSpotMarkers() {
    if (!this.flatSpots.length) return;
    const g = new THREE.Group();
    g.name = 'flat-landing-spots';
    const ringGeo = new THREE.RingGeometry(52, 56, 36);
    const crossGeo = new THREE.PlaneGeometry(4, 76);
    const ringMat = new THREE.MeshBasicMaterial({ color: '#4ef2a8', transparent: true, opacity: 0.62, side: THREE.DoubleSide, depthWrite: false, toneMapped: false });
    const crossMat = new THREE.MeshBasicMaterial({ color: '#e8fff4', transparent: true, opacity: 0.42, side: THREE.DoubleSide, depthWrite: false, toneMapped: false });
    for (const s of this.flatSpots) {
      const pad = new THREE.Group();
      pad.position.set(s.x, s.y + 0.65, s.z);
      pad.rotation.y = s.yaw;
      const ring = new THREE.Mesh(ringGeo, ringMat); ring.rotation.x = -Math.PI / 2; pad.add(ring);
      const bar = new THREE.Mesh(crossGeo, crossMat); bar.rotation.x = -Math.PI / 2; pad.add(bar);
      const bar2 = new THREE.Mesh(crossGeo, crossMat); bar2.rotation.x = -Math.PI / 2; bar2.rotation.z = Math.PI / 2; pad.add(bar2);
      g.add(pad);
    }
    this.root.add(g);
    this.flatPadGroup = g;
    this.flatPadGeos = [ringGeo, crossGeo];
    this.flatPadMats = [ringMat, crossMat];
  }

  /**
   * 搜索离飞机最近的降落点：跑道 + 已勘测平地降落点 + 实时环形探测。
   * flatCapable=false（大型客机）时只返回跑道与高要求平坦区；
   * 支持平地的小型机型可放宽平坦度并优先就近的命名平地。
   */
  findFlatLandingSpot(pos, yaw, opts = {}) {
    const fwdX = -Math.sin(yaw || 0), fwdZ = -Math.cos(yaw || 0);
    const flatCapable = opts.flatCapable !== false;
    const spreadLimit = flatCapable ? 9 : 4.5;
    const candidates = [];
    // 候选 1：所有机场跑道中心（最安全，给予距离优惠）
    if (!opts.flatOnly) {
      for (const ap of this.map.airports) {
        const h = ap.heading || 0;
        const c = Math.cos(h), s = Math.sin(h);
        const rws = ap.runways?.length ? ap.runways : [{ offsetX: 0, offsetZ: 0 }];
        for (const rw of rws) {
          const x = ap.x + (rw.offsetX || 0) * c + (rw.offsetZ || 0) * s;
          const z = ap.z - (rw.offsetX || 0) * s + (rw.offsetZ || 0) * c;
          const f = this._isFlatSpot(x, z, 8, true);
          if (f) candidates.push({ x, z, y: f.y, name: `${ap.code || ap.id} ${rw.name || '跑道'}`, isRunway: true, flat: false, spread: f.spread });
        }
      }
    }
    // 候选 2：预勘测的命名平地降落点（机型支持时才开放）
    if (flatCapable) {
      for (const s of this.flatSpots || []) {
        candidates.push({ ...s, isRunway: false, flat: true });
      }
    }
    // 候选 3：以飞机为中心的环形平坦探测（支持平地时放宽坡度与海拔）
    for (const dist of [350, 700, 1200, 1900, 2800, 4000, 5600, 7500]) {
      for (let k = 0; k < 12; k++) {
        const a = (k / 12) * Math.PI * 2;
        const x = pos.x + Math.cos(a) * dist;
        const z = pos.z + Math.sin(a) * dist;
        const f = this._isFlatSpot(x, z, spreadLimit, false, flatCapable ? 2.2 : 1.5);
        if (f) {
          const label = f.y > 160 ? '高地平坦草地' : f.y > 45 ? '青草平原' : '就近平坦地带';
          candidates.push({ x, z, y: f.y, name: label, isRunway: false, flat: true, spread: f.spread });
        }
      }
    }
    if (!candidates.length) return null;
    let best = null, bestScore = Infinity;
    for (const c of candidates) {
      const dx = c.x - pos.x, dz = c.z - pos.z;
      const dist = Math.hypot(dx, dz);
      const ahead = (dx * fwdX + dz * fwdZ) / Math.max(1, dist);
      const score = dist + (ahead < 0.2 ? 900 : 0) + c.spread * 22
        - (c.isRunway ? 620 : 0) - (c.flat && c.name.includes('降落点') ? 260 : 0);
      if (score < bestScore) { bestScore = score; best = c; }
    }
    return best;
  }

  /** 在世界中点亮临时降落区（绿色发光圆环 + 中线） */
  showLandingZone(spot) {
    this.clearLandingZone();
    if (!spot) return;
    spot.radius = spot.radius || 380;
    this.activeLandingZone = spot;
    const g = new THREE.Group();
    g.position.set(spot.x, spot.y + 0.6, spot.z);
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(spot.radius * 0.42, spot.radius * 0.45, 48),
      new THREE.MeshBasicMaterial({ color: '#4ef2a8', transparent: true, opacity: 0.85, side: THREE.DoubleSide, toneMapped: false })
    );
    ring.rotation.x = -Math.PI / 2; g.add(ring);
    const bar = new THREE.Mesh(
      new THREE.PlaneGeometry(12, spot.radius * 0.82),
      new THREE.MeshBasicMaterial({ color: '#4ef2a8', transparent: true, opacity: 0.45, side: THREE.DoubleSide, toneMapped: false })
    );
    bar.rotation.x = -Math.PI / 2; g.add(bar);
    this.root.add(g);
    this.landingZoneMesh = g;
  }

  clearLandingZone() {
    this.activeLandingZone = null;
    if (this.landingZoneMesh) {
      this.root.remove(this.landingZoneMesh);
      this.landingZoneMesh.traverse(o => { if (o.material) o.material.dispose(); if (o.geometry) o.geometry.dispose(); });
      this.landingZoneMesh = null;
    }
  }

  /**
   * 渲染网格精确高度：反解分级 warp → 找到所在网格单元 → 按实际三角化做重心插值。
   * 与 GPU 绘制的三角形完全一致，从根源消除「物理/相机/物件与地面脱节」型穿模。
   */
  groundHeight(x, z) {
    const G = this.gridHeights;
    if (!G) return 0;
    const seg = this.gridSeg, half = this.gridHalf;
    const n = seg + 1;
    const inv = (v) => {
      const a = Math.abs(v) / half;
      if (a <= 0) return 0;
      if (a >= 1) return Math.sign(v);
      let lo = 0, hi = 1;
      for (let k = 0; k < 26; k++) {
        const mid = (lo + hi) / 2;
        const w = GRID_CENTER_BIAS * mid + (1 - GRID_CENTER_BIAS) * mid * mid * mid;
        if (w < a) lo = mid; else hi = mid;
      }
      return Math.sign(v) * (lo + hi) / 2;
    };
    const tx = inv(x), tz = inv(z);
    const fx = THREE.MathUtils.clamp((tx + 1) * 0.5 * seg, 0, seg - 1e-6);
    const fz = THREE.MathUtils.clamp((tz + 1) * 0.5 * seg, 0, seg - 1e-6);
    const i0 = Math.floor(fx), j0 = Math.floor(fz);
    const u = fx - i0, v = fz - j0;
    const h = (i, j) => G[(j * n + i) * 3 + 1];
    const hA = h(i0, j0), hB = h(i0 + 1, j0);
    const hD = h(i0, j0 + 1), hE = h(i0 + 1, j0 + 1);
    // 索引为 (a,d,b) 与 (b,d,e)：对角线 u+v=1
    return u + v <= 1
      ? hA * (1 - u - v) + hB * u + hD * v
      : hE * (u + v - 1) + hB * (1 - v) + hD * (1 - u);
  }

  /* ============================================================
     昼夜 / 天气
     ============================================================ */

  /**
   * 设置一天中的时刻（0~24）。
   * 太阳沿东→西轨迹运动，高度角决定正午与深夜的差异；
   * 天空渐变色与雾色同步变化，夜里打开机场灯光。
   */
  setTimeOfDay(hour) {
    this.hour = ((hour % 24) + 24) % 24;
    const t = this.hour / 24;

    // 太阳方位：6 点东升、12 点正南、18 点西落
    const angle = (t - 0.25) * Math.PI * 2;
    const elev = Math.sin(angle);
    const azim = Math.cos(angle);

    // 白天强度：正午 1.0，夜半 0.0，晨昏有柔和过渡
    const dayness = THREE.MathUtils.smoothstep(elev, -0.18, 0.22);
    const goldenness = Math.max(0, 1 - Math.abs(elev) * 4.5);   // 日出日落的暖色权重

    const sunColor = new THREE.Color(this.map.palette.sun);
    const warm = new THREE.Color('#ff9a4d');
    sunColor.lerp(warm, goldenness * 0.85);

    const sunDist = 1400;
    this.sun.position.set(
      Math.cos(azim * 0.5) * sunDist,
      Math.max(60, elev * sunDist * 0.9 + 300),
      Math.sin(azim * 0.5) * sunDist
    );
    this.sun.color.copy(sunColor).lerp(new THREE.Color('#9db8e8'), (1 - dayness) * 0.85);
    this.sun.intensity = this.map.palette.sunIntensity * (0.30 + dayness * 0.80);

    // 天空穹顶渐变：夜 → 晨昏 → 正午
    const night = new THREE.Color('#162744');
    const dusk = new THREE.Color('#e8804a');
    const day = new THREE.Color(this.map.palette.skyTop);
    const top = night.clone().lerp(day, dayness);
    if (goldenness > 0) top.lerp(dusk, goldenness * 0.4);
    this.skyUniforms.topColor.value.copy(top);

    const mid = night.clone().lerp(new THREE.Color(this.map.palette.skyMid), dayness);
    if (goldenness > 0) mid.lerp(dusk, goldenness * 0.45);
    this.skyUniforms.midColor.value.copy(mid);

    const hor = night.clone().lerp(new THREE.Color(this.map.palette.skyHorizon), dayness);
    if (goldenness > 0) hor.lerp(dusk, goldenness * 0.55);
    this.skyUniforms.horizonColor.value.copy(hor);
    this.skyUniforms.nightMix.value = 1 - dayness;

    // 太阳方向（供天空高光用）
    const sd = new THREE.Vector3(
      Math.cos(azim * 0.5),
      Math.max(-0.2, elev),
      Math.sin(azim * 0.5)
    ).normalize();
    this.skyUniforms.sunDir.value.copy(sd);
    this.skyUniforms.sunColor.value.copy(sunColor);

    // 雾色跟随天空
    const fog = this.scene.fog;
    if (fog) {
      fog.color.copy(hor).lerp(new THREE.Color(this.map.palette.fog), 0.45);
      // 夜间减弱雾浓度，避免与暗天空叠加后完全看不见地形
      fog.density = this.baseFogDensity * (this.weatherFogScale ?? 1) * (0.62 + dayness * 0.38);
    }

    // 半球光：夜里保留冷调月光环境光，保证跑道与地形可辨认
    this.hemi.intensity = this.map.palette.hemiIntensity * (0.42 + dayness * 0.68);
    this.hemi.color.set(this.map.palette.hemiSky);
    if (dayness < 0.4) this.hemi.color.lerp(new THREE.Color('#4a5e8c'), (0.4 - dayness) * 2.2);

    // 环境反射强度：夜里降低，避免金属蒙皮过亮
    this.scene.environmentIntensity = 0.30 + dayness * 0.80;

    // 机场与城市灯光：夜里点亮
    const nightLit = dayness < 0.35;
    if (this.nightLights) {
      for (const m of this.nightLights) {
        m.material.emissiveIntensity = nightLit ? (m.userData.nightEmissive ?? 1.2) : 0;
      }
    }
    this.isNight = nightLit;
    this.dayness = dayness;
    this._updateCirrusAppearance();
    this.updateEnvironment(this.hour);
  }

  /** 卷云颜色/透明度跟随天气与昼夜，夜里不出现发亮的灰色硬块 */
  _updateCirrusAppearance() {
    if (!this.cirrus?.length) return;
    const W = WEATHER_PRESETS[this.weather] || WEATHER_PRESETS.clear;
    const day = this.dayness ?? 1;
    const m = this.cirrus[0].material;
    m.color.set(W.cloudColor || '#fdfdff').lerp(new THREE.Color('#2a3a54'), (1 - day) * 0.78);
    m.opacity = 0.32 * W.cloud * (0.30 + day * 0.70);
  }

  /** 按时刻选择环境 HDR 并缓存 PMREM 结果，切换时刻无需重复解码 */
  updateEnvironment(hour) {
    const h = ((hour ?? 10) % 24 + 24) % 24;
    const key = (h >= 19 || h < 5) ? 'night' : (h >= 5 && h < 8) ? 'morning' : 'day';
    if (key === this._envKey) return;
    this._envKey = key;
    const apply = (tex) => {
      if (this._envKey === key) this.scene.environment = tex;
    };
    if (this._envCache.has(key)) { apply(this._envCache.get(key)); return; }
    // 手机只保留 1 张 PMREM 环境贴图，切换时刻换掉旧的，避免显存累积触发 iOS 回收
    if (IS_PHONE) {
      for (const [k, tex] of this._envCache) {
        if (k !== key) { tex.dispose(); this._envCache.delete(k); }
      }
    }
    const url = key === 'night' ? './textures/dikhololo_night_2k.hdr'
      : key === 'morning' ? './textures/qwantani_mid_morning_puresky_2k.hdr'
      : './textures/kloofendal_48d_partly_cloudy_puresky_2k.hdr';
    const done = new Promise(resolve => {
      this._envLoader.load(url, (hdr) => {
        hdr.mapping = THREE.EquirectangularReflectionMapping;
        const pmrem = new THREE.PMREMGenerator(this.renderer);
        pmrem.compileEquirectangularShader();
        const envRT = pmrem.fromEquirectangular(hdr);
        pmrem.dispose();
        hdr.dispose();
        this._envCache.set(key, envRT.texture);
        apply(envRT.texture);
        resolve();
      }, undefined, () => resolve());
    });
    if (!this._envReadyTracked) { this._envReadyTracked = true; trackReady(done); }
  }

  /**
   * 设置天气。
   * 每种天气改变：雾浓度、云量、雨雪粒子、太阳强度与风速。
   */
  setWeather(preset) {
    const W = WEATHER_PRESETS[preset] || WEATHER_PRESETS.clear;
    this.weather = preset;
    this.weatherFogScale = W.fog;
    this.weatherWind = W.wind;

    // 雾
    const fog = this.scene.fog;
    if (fog) {
      fog.density = this.baseFogDensity * W.fog;
      fog.color.set(W.fogColor || this.map.palette.fog);
    }

    // 云量
    if (this.clouds) {
      this.clouds.material.opacity = W.cloud;
      this.clouds.material.color.set(W.cloudColor || '#fdfdff');
      this.clouds.count = Math.round(QUALITY_PRESET.clouds * W.cloudCount);
    }
    this._updateCirrusAppearance();

    // 雨雪粒子
    this.setPrecipitation(W.precip, W.precipSpeed);

    // 太阳强度（阴天/雨雪削弱直射光）
    if (this.hour !== undefined) {
      const saved = this.hour;
      this.setTimeOfDay(saved);
      this.sun.intensity *= W.sun;
    }

    // 风影响物理（侧风）
    this.windVector = new THREE.Vector3(W.windDir, 0, W.windDir2).normalize().multiplyScalar(W.wind);
  }

  /**
   * 雨/雪粒子系统：跟随飞机的盒式粒子场。
   * 用 Points + 简单的每帧位置更新，比 shader 粒子更省，兼容性更好。
   */
  setPrecipitation(type, speed) {
    if (this.precip) {
      this.root.remove(this.precip);
      this.precip.geometry.dispose();
      this.precip.material.dispose();
      this.precip = null;
    }
    this.precipType = type;
    this.precipSpeed = speed;
    if (!type || type === 'none') return;

    const COUNT = type === 'snow' ? QUALITY_PRESET.snow : QUALITY_PRESET.precip;
    const BOX = 420;
    const pos = new Float32Array(COUNT * 3);
    const vel = new Float32Array(COUNT);
    for (let i = 0; i < COUNT; i++) {
      pos[i * 3] = (Math.random() - 0.5) * BOX * 2;
      pos[i * 3 + 1] = Math.random() * BOX;
      pos[i * 3 + 2] = (Math.random() - 0.5) * BOX * 2;
      vel[i] = 0.7 + Math.random() * 0.6;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const mat = new THREE.PointsMaterial({
      color: type === 'snow' ? '#ffffff' : '#b8d4e8',
      size: type === 'snow' ? 2.4 : 1.5,
      transparent: true,
      opacity: type === 'snow' ? 0.85 : 0.55,
      sizeAttenuation: true,
      depthWrite: false
    });
    const pts = new THREE.Points(geo, mat);
    pts.frustumCulled = false;
    this.root.add(pts);
    this.precip = pts;
    this.precipVel = vel;
    this.precipBox = BOX;
    this.precipOrigin = new THREE.Vector3();
  }

  /* ============================================================
     资源释放（切换地图时调用）
     ============================================================ */

  dispose() {
    this.root.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
      for (const m of mats) {
        for (const k of ['map', 'normalMap', 'roughnessMap', 'emissiveMap', 'alphaMap']) {
          if (m[k]) m[k].dispose();
        }
        m.dispose();
      }
    });
    this.root.parent?.remove(this.root);
    this.root.clear();
    this.markers = [];
    this.animated = [];
    this.groundVehicles = [];
    this.supportHolders = [];
    this.bridges = [];
    this.waterNormals = [];
    this.explorerRings = [];
    if (this.settlements) { this.settlements.dispose(); this.settlements = null; }
    if (this.life) { this.life.dispose(); this.life = null; }
    if (this.traffic) { this.traffic.dispose(); this.traffic = null; }
    if (this.damageFX) { this.damageFX.dispose(); this.damageFX = null; }
    if (this._envCache) {
      for (const tex of this._envCache.values()) tex.dispose();
      this._envCache.clear();
    }
    this.heightTable = null;
    this.gridHeights = null;
    renderHeightFn = null;
  }
}

export { terrainHeight as worldTerrainHeight };
