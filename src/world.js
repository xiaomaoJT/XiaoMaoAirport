import * as THREE from 'three';
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js';
import { createField, makeNoise2D } from './maps.js';
import { TrafficSystem } from './traffic.js';
import { QUALITY_PRESET, IS_PHONE } from './device.js';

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
    this.dropZone = null;
    this.fireZone = null;
    this.explorerRings = [];
    this.loadedScenery = new Set();
    this.supportHolders = [];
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
    this.clock = 0;
    this.traffic = new TrafficSystem(scene, map, (x, z) => this.groundHeight(x, z));
    trackReady(this.traffic.ready);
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
    const norm = makeWaterNormalMap(180);
    this.waterNormals = this.waterNormals || [];
    this.waterNormals.push(norm);
    const mat = new THREE.MeshStandardMaterial({
      color: '#1a5c8c',
      roughness: 0.13,
      metalness: 0.62,
      normalMap: norm,
      normalScale: new THREE.Vector2(0.42, 0.42),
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
    for (const ap of this.map.airports) {
      const g = this.buildOneAirport(ap);
      this.root.add(g);
      this.airportGroups.push(g);
    }
  }

  buildOneAirport(ap) {
    const group = new THREE.Group();
    group.position.set(ap.x, 0, ap.z);
    group.rotation.y = ap.heading;

    const asphalt = loadTextureSet('./textures/asphalt_01', 26);
    const concrete = loadTextureSet('./textures/concrete', 12);

    const y = ap.elevation + 0.4;

    // 跑道（带程序化标线纹理）
    const rw = ap.runwayLength, rwid = ap.runwayWidth;
    const runway = new THREE.Mesh(
      new THREE.PlaneGeometry(rwid, rw),
      new THREE.MeshStandardMaterial({
        map: this.makeRunwayTexture(),
        roughnessMap: asphalt.roughnessMap,
        normalMap: asphalt.normalMap,
        normalScale: new THREE.Vector2(0.25, 0.25),
        roughness: 0.92,
        metalness: 0.02
      })
    );
    runway.rotation.x = -Math.PI / 2;
    runway.position.y = y;
    runway.receiveShadow = true;
    group.add(runway);

    // 跑道两侧沥青道肩
    for (const s of [-1, 1]) {
      const shoulder = new THREE.Mesh(
        new THREE.PlaneGeometry(14, rw + 120),
        new THREE.MeshStandardMaterial({
          map: asphalt.map, normalMap: asphalt.normalMap,
          roughnessMap: asphalt.roughnessMap, roughness: 0.95
        })
      );
      shoulder.rotation.x = -Math.PI / 2;
      shoulder.position.set(s * (rwid / 2 + 7), y - 0.05, 0);
      shoulder.receiveShadow = true;
      group.add(shoulder);
    }

    // 平行滑行道
    const taxi = new THREE.Mesh(
      new THREE.PlaneGeometry(24, rw * 0.72),
      new THREE.MeshStandardMaterial({
        map: asphalt.map, normalMap: asphalt.normalMap,
        roughnessMap: asphalt.roughnessMap, roughness: 0.94
      })
    );
    taxi.rotation.x = -Math.PI / 2;
    taxi.position.set(rwid / 2 + 46, y - 0.02, rw * 0.1);
    taxi.receiveShadow = true;
    group.add(taxi);

    // 停机坪
    const apron = new THREE.Mesh(
      new THREE.PlaneGeometry(150, 190),
      new THREE.MeshStandardMaterial({
        map: concrete.map, normalMap: concrete.normalMap,
        roughnessMap: concrete.roughnessMap, roughness: 0.9
      })
    );
    apron.rotation.x = -Math.PI / 2;
    apron.position.set(rwid / 2 + 130, y - 0.01, rw * 0.05);
    apron.receiveShadow = true;
    group.add(apron);

    group.add(this.buildRunwayLights(ap, y));
    group.add(this.buildAirportBuildings(ap, y, rwid, rw));
    group.add(this.buildParkedAircraft(ap, y, rwid, rw));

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

  buildRunwayLights(ap, y) {
    const g = new THREE.Group();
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
    const half = ap.runwayLength / 2;
    const step = 60;
    const n = Math.floor(ap.runwayLength / step);
    const edge = new THREE.InstancedMesh(bulb, white, (n + 1) * 2);
    let i = 0;
    for (let z = -half; z <= half; z += step) {
      for (const x of [-ap.runwayWidth / 2 - 2.5, ap.runwayWidth / 2 + 2.5]) {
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
      m.makeTranslation(-ap.runwayWidth / 2 + 5 + k * (ap.runwayWidth / 13), y + 1.0, -half + 10);
      thr.setMatrixAt(k, m);
    }
    g.add(thr);
    const end = new THREE.InstancedMesh(bulb, red, 14);
    for (let k = 0; k < 14; k++) {
      m.makeTranslation(-ap.runwayWidth / 2 + 5 + k * (ap.runwayWidth / 13), y + 1.0, half - 10);
      end.setMatrixAt(k, m);
    }
    g.add(end);

    // 进近灯光阵列
    const approach = new THREE.InstancedMesh(bulb, amber, 26);
    for (let k = 0; k < 26; k++) {
      m.makeTranslation(0, y + 1.4 + k * 0.06, -half - 60 - k * 45);
      approach.setMatrixAt(k, m);
    }
    g.add(approach);

    // 滑行道蓝灯
    const taxi = new THREE.InstancedMesh(bulb, blue, 40);
    for (let k = 0; k < 40; k++) {
      m.makeTranslation(ap.runwayWidth / 2 + 34, y + 0.9, -ap.runwayLength * 0.3 + k * (ap.runwayLength * 0.6 / 39));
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

    // 航站楼（弧形玻璃幕墙）
    const term = new THREE.Group();
    const termW = 190, termD = 62, termH = 26;
    const shell = new THREE.Mesh(new THREE.BoxGeometry(termW, termH, termD), wallMat);
    shell.position.set(0, termH / 2, 0);
    shell.castShadow = true; shell.receiveShadow = true;
    term.add(shell);
    const glass = new THREE.Mesh(new THREE.BoxGeometry(termW - 6, termH * 0.62, termD + 0.6), glassMat);
    glass.position.set(0, termH * 0.58, 0);
    term.add(glass);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(termW + 10, 2.6, termD + 10), roofMat);
    roof.position.set(0, termH + 1.1, 0);
    roof.castShadow = true;
    term.add(roof);
    term.position.set(rwid / 2 + 120, y, rw * 0.06);
    term.rotation.y = Math.PI / 2;
    g.add(term);

    // 塔台
    const tower = new THREE.Group();
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(4.2, 6.2, 52, 14), wallMat);
    shaft.position.y = 26; shaft.castShadow = true;
    tower.add(shaft);
    const cab = new THREE.Mesh(new THREE.CylinderGeometry(9.5, 8.2, 10, 14), glassMat);
    cab.position.y = 57;
    tower.add(cab);
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(10.5, 10.5, 2.2, 14), roofMat);
    cap.position.y = 63;
    tower.add(cap);
    const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 16, 6), roofMat);
    mast.position.y = 72;
    tower.add(mast);
    const radar = new THREE.Mesh(new THREE.BoxGeometry(6, 1.2, 0.6), wallMat);
    radar.position.y = 78;
    tower.add(radar);
    tower.position.set(rwid / 2 + 58, y, rw * 0.06 + 88);
    g.add(tower);

    // 机库
    for (let k = 0; k < 2; k++) {
      const hangar = new THREE.Group();
      const body = new THREE.Mesh(new THREE.BoxGeometry(84, 22, 58), wallMat);
      body.position.y = 11; body.castShadow = true;
      hangar.add(body);
      const arch = new THREE.Mesh(new THREE.CylinderGeometry(29, 29, 84, 14, 1, false, 0, Math.PI), roofMat);
      arch.rotation.z = Math.PI / 2;
      arch.rotation.y = Math.PI / 2;
      arch.position.y = 22;
      hangar.add(arch);
      hangar.position.set(rwid / 2 + 168, y, -rw * 0.18 + k * 74);
      g.add(hangar);
    }

    // XiaoMao 灯牌
    const signTex = this.makeSignTexture();
    const sign = new THREE.Mesh(
      new THREE.PlaneGeometry(84, 21),
      new THREE.MeshBasicMaterial({ map: signTex, toneMapped: false })
    );
    sign.position.set(rwid / 2 + 120, y + 40, rw * 0.06 + 32);
    g.add(sign);

    // ---- 地面保障设备（CC0 外部模型）----
    g.add(this.buildGroundSupport(ap, y, rwid, rw));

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
      { url: './models/Scene-airport-passenger-stairs-truck.glb', scale: 0.045, off: [-46, 0, 4], ry: -0.1, y: 0 },
      { url: './models/Scene-airport-baggage-cart.glb', scale: 0.05, off: [-60, 0, 26], ry: 0.9, y: 0 },
      { url: './models/Scene-aircraft-fuel-tanker-truck.glb', scale: 0.05, off: [-44, 0, 46], ry: 1.7, y: 0 },
      { url: './models/Scene-aircraft-tow-tug.glb', scale: 0.05, off: [-30, 0, -14], ry: -0.5, y: 0 },
      { url: './models/Scene-aircraft-cargo-loader.glb', scale: 0.045, off: [-56, 0, -22], ry: 0.4, y: 0 },
      { url: './models/Scene-airport-catering-truck.glb', scale: 0.045, off: [-48, 0, 38], ry: 2.4, y: 0 }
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

    // 异步载入并归一化尺寸；加入世界就绪追踪，避免进入游戏时地服仍是空的
    trackReady(this.loadSupportModels(g));
    return g;
  }

  /** 载入地面保障设备模型：同 URL 只解析一次，多机场共享几何与材质 */
  async loadSupportModels(group) {
    const { createGLTFLoader } = await import('./gltf-loader.js');
    const loader = createGLTFLoader();
    const holders = group.children.filter(c => c.userData.modelUrl);
    const loadNormalized = (url, modelScale) => {
      const key = `${url}|${modelScale}`;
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
        // 目标：最长边约 9~13 米的地面设备
        const target = 9 + (modelScale * 100) % 5;
        root.scale.setScalar(target / longest);
        const box2 = new THREE.Box3().setFromObject(root);
        root.position.y -= box2.min.y;
        return root;
      }).catch(() => null);
      supportGlbCache.set(key, p);
      return p;
    };
    await Promise.all(holders.map(async (holder) => {
      const root = await loadNormalized(holder.userData.modelUrl, holder.userData.modelScale);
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
      g.add(p);
    }
    return g;
  }

  /* ---------- 云 ---------- */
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

    // 高层卷云
    const cirrusMat = new THREE.MeshBasicMaterial({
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
    // 河流用弯曲的带状网格，贴着地形高度
    const riverNorm = makeWaterNormalMap(1);
    this.waterNormals = this.waterNormals || [];
    this.waterNormals.push(riverNorm);
    const waterMat = new THREE.MeshStandardMaterial({
      color: '#2b7fa8', roughness: 0.12, metalness: 0.6,
      normalMap: riverNorm, normalScale: new THREE.Vector2(0.35, 0.35),
      transparent: true, opacity: 0.9
    });
    const rand = mulberry32(3311);

    const rivers = [
      { from: [-16000, -12000], to: [16000, 6000], width: 260, bend: 5 },
      { from: [-14000, 14000], to: [12000, -14000], width: 190, bend: 7 }
    ];

    for (const r of rivers) {
      const pts = [];
      const N = 120;
      const dx = (r.to[0] - r.from[0]) / N;
      const dz = (r.to[1] - r.from[1]) / N;
      const nx = -dz, nz = dx;
      const len = Math.hypot(nx, nz);
      for (let i = 0; i <= N; i++) {
        const t = i / N;
        const wobble = Math.sin(t * Math.PI * r.bend) * 1400 * (rand() * 0.5 + 0.6);
        const x = r.from[0] + dx * i + (nx / len) * wobble;
        const z = r.from[1] + dz * i + (nz / len) * wobble;
        pts.push(new THREE.Vector2(x, z));
      }

      // 构建带状几何
      const positions = [];
      const indices = [];
      const uvs = [];
      for (let i = 0; i <= N; i++) {
        const cur = pts[i];
        const prev = pts[Math.max(0, i - 1)];
        const next = pts[Math.min(N, i + 1)];
        const tx = next.x - prev.x, tz = next.y - prev.y;
        const tl = Math.hypot(tx, tz) || 1;
        const px = -tz / tl, pz = tx / tl;
        const w = r.width * (0.55 + Math.sin(i * 0.21) * 0.2 + 0.45);
        for (const side of [-1, 1]) {
          const x = cur.x + px * w * side;
          const z = cur.y + pz * w * side;
          positions.push(x, terrainHeight(x, z) + 3, z);
          uvs.push(side > 0 ? 1 : 0, i / 6);
        }
      }
      for (let i = 0; i < N; i++) {
        const a = i * 2, b = i * 2 + 1, c = i * 2 + 2, d = i * 2 + 3;
        indices.push(a, c, b, b, c, d);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      geo.setIndex(indices);
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(geo, waterMat);
      mesh.receiveShadow = true;
      this.root.add(mesh);
    }
  }

  /* ---------- 公路网 ---------- */
  buildRoads() {
    const asphalt = loadTextureSet('./textures/asphalt_01', 40);
    const roadMat = new THREE.MeshStandardMaterial({
      map: asphalt.map, normalMap: asphalt.normalMap,
      roughnessMap: asphalt.roughnessMap, roughness: 0.9, metalness: 0.02
    });
    const rand = mulberry32(6161);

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
        for (const side of [-1, 1]) {
          const rx = x + px * halfW * side;
          const rz = z + pz * halfW * side;
          positions.push(rx, terrainHeight(rx, rz) + 1.2, rz);
          uvs.push(side > 0 ? 1 : 0, t * 60);
        }
      }
      for (let i = 0; i < N; i++) {
        const p0 = i * 2, p1 = i * 2 + 1, p2 = i * 2 + 2, p3 = i * 2 + 3;
        indices.push(p0, p2, p1, p1, p2, p3);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      geo.setIndex(indices);
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(geo, roadMat);
      mesh.receiveShadow = true;
      this.root.add(mesh);
    }
  }

  buildCities(rand) {
    const cityMat = new THREE.MeshStandardMaterial({ color: '#9aa3ad', roughness: 0.68, metalness: 0.12 });
    const glassMat = new THREE.MeshStandardMaterial({ color: '#3d5f7a', roughness: 0.14, metalness: 0.72 });
    const boxGeo = new THREE.BoxGeometry(1, 1, 1);
    const concrete = loadTextureSet('./textures/concrete', 8);
    // 夜间玻璃幕墙透出暖黄灯光，白天只保留镜面反射
    glassMat.emissive = new THREE.Color('#ffd48a');
    glassMat.emissiveIntensity = 0;
    this.nightLights = this.nightLights || [];
    this.nightLights.push({ material: glassMat, userData: { nightEmissive: 0.72 } });

    const cities = this.map.cities;

    for (const c of cities) {
      const group = new THREE.Group();
      const buildings = new THREE.InstancedMesh(boxGeo, cityMat, c.n);
      const windows = new THREE.InstancedMesh(boxGeo, glassMat, c.n);
      const m = new THREE.Matrix4();
      const q = new THREE.Quaternion();
      const s = new THREE.Vector3();
      const p = new THREE.Vector3();
      let placed = 0;
      let guard = 0;
      // 城市基面：取城区中心高度，城区整体建在平地上而不是顺着山坡起伏
      const baseY = terrainHeight(c.x, c.z);
      while (placed < c.n && guard++ < c.n * 30) {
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
        const w = 14 + rand() * 26;
        const d = 14 + rand() * 26;
        const ht = 16 + Math.pow(rand(), 2.4) * 150;
        s.set(w, ht, d);
        // 楼底统一落在基面上，形成平整的城市台地
        p.set(x, baseY + ht / 2 - 1.5, z);
        q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.floor(rand() * 4) * Math.PI / 2);
        m.compose(p, q, s);
        buildings.setMatrixAt(placed, m);
        // 玻璃幕墙贴在楼顶下方一点
        s.set(w * 1.005, ht * 0.66, d * 1.005);
        p.set(x, baseY + ht * 0.5 - 1.5, z);
        m.compose(p, q, s);
        windows.setMatrixAt(placed, m);
        placed++;
      }
      buildings.count = windows.count = placed;
      buildings.instanceMatrix.needsUpdate = true;
      windows.instanceMatrix.needsUpdate = true;
      buildings.castShadow = true;
      buildings.receiveShadow = true;
      group.add(buildings, windows);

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
    }
  }

  /* ---------- 任务标记 ---------- */
  clearMarkers() {
    for (const m of this.markers) this.root.remove(m);
    this.markers = [];
    this.animated = [];
    if (this.dropZone) { this.root.remove(this.dropZone); this.dropZone = null; }
    if (this.fireZone) { this.root.remove(this.fireZone); this.fireZone = null; }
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
    for (let i = 0; i < 9; i++) {
      const flame = new THREE.Mesh(
        new THREE.ConeGeometry(18 + (i % 3) * 6, 46 + (i % 4) * 14, 7),
        new THREE.MeshBasicMaterial({ color: i % 2 ? '#ff7b3d' : '#ffb347', toneMapped: false })
      );
      flame.position.set((i - 4) * 32, 26, ((i * 53) % 70 - 35));
      g.add(flame);
    }
    const smoke = new THREE.Mesh(
      new THREE.CylinderGeometry(10, 34, 180, 14),
      new THREE.MeshBasicMaterial({ color: '#5a5a5e', transparent: true, opacity: 0.22, depthWrite: false })
    );
    smoke.position.y = 110;
    g.add(smoke);
    this.root.add(g);
    this.fireZone = g;
    return g;
  }

  /* ---------- 每帧更新 ---------- */
  update(dt, planePos) {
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
    // 地服车辆巡回
    if (this.groundVehicles) {
      for (const v of this.groundVehicles) {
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
    // AI 空中交通
    if (this.traffic) this.traffic.update(dt, planePos);
    if (!planePos) return;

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

    // 阴影相机跟随飞机，保证近处阴影清晰
    this.sun.position.set(planePos.x + 420, 820, planePos.z - 640);
    this.sun.target.position.set(planePos.x, 0, planePos.z);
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
  /** 判断坐标是否位于任一机场跑道范围（接地判定用于区分正常着陆与撞山） */
  isOverRunway(x, z) {
    for (const ap of this.map.airports) {
      const dx = x - ap.x, dz = z - ap.z;
      const c = Math.cos(-ap.heading), sn = Math.sin(-ap.heading);
      const lx = dx * c + dz * sn;
      const lz = -dx * sn + dz * c;
      if (Math.abs(lx) <= (ap.runwayWidth || 60) * 0.5 + 22 &&
          Math.abs(lz) <= (ap.runwayLength || 3000) * 0.5 + 60) return true;
    }
    return false;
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
    this.updateEnvironment(this.hour);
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
    if (this.cirrus) {
      for (const c of this.cirrus) c.material.opacity = 0.26 * W.cloud;
    }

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
    if (this.traffic) { this.traffic.dispose(); this.traffic = null; }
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
