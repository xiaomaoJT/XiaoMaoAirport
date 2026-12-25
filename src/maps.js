/**
 * 地图档案系统
 *
 * 每张地图是一份独立的生成参数：噪声种子、地形配方、调色板、机场、城市、
 * 植被密度、默认天气与时间。切换地图 = 用新档案重建整个世界。
 *
 * 关键设计：高度场与密度场都是「解析函数」，但世界实际渲染与物理判定
 * 都使用同一张离散高度网格（World.heightGrid），
 * 保证「看到的地面」与「撞到的地面」完全一致 —— 这是消除穿模的根本。
 */

/* ---------- 小工具 ---------- */

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function smoothstep(x, a, b) {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

/** 确定性伪随机 */
export function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 2D 值噪声 + 分形 + 山脊型分形 */
export function makeNoise2D(seed) {
  const rand = mulberry32(seed);
  const perm = new Uint8Array(512);
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [p[i], p[j]] = [p[j], p[i]];
  }
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255];

  const fade = t => t * t * t * (t * (t * 6 - 15) + 10);
  const lerp = (a, b, t) => a + (b - a) * t;
  const grad = (hash, x, y) => {
    switch (hash & 3) {
      case 0: return x + y;
      case 1: return -x + y;
      case 2: return x - y;
      default: return -x - y;
    }
  };

  function noise(x, y) {
    const X = Math.floor(x) & 255, Y = Math.floor(y) & 255;
    const xf = x - Math.floor(x), yf = y - Math.floor(y);
    const u = fade(xf), v = fade(yf);
    const aa = perm[perm[X] + Y], ab = perm[perm[X] + Y + 1];
    const ba = perm[perm[X + 1] + Y], bb = perm[perm[X + 1] + Y + 1];
    const x1 = lerp(grad(aa, xf, yf), grad(ba, xf - 1, yf), u);
    const x2 = lerp(grad(ab, xf, yf - 1), grad(bb, xf - 1, yf - 1), u);
    return lerp(x1, x2, v);
  }

  function fbm(x, y, octaves = 5, lacunarity = 2.03, gain = 0.5) {
    let amp = 1, freq = 1, sum = 0, norm = 0;
    for (let i = 0; i < octaves; i++) {
      sum += amp * noise(x * freq, y * freq);
      norm += amp;
      amp *= gain;
      freq *= lacunarity;
    }
    return sum / norm;
  }

  /** Ridged Multifractal：山脊互相连接，形成山脉链而非孤立锥体 */
  function ridged(x, y, octaves = 5, lacunarity = 2.07, gain = 0.52) {
    let sum = 0, freq = 1, amp = 0.55, weight = 1, norm = 0;
    for (let i = 0; i < octaves; i++) {
      let n = 1 - Math.abs(noise(x * freq, y * freq));
      n *= n;
      n *= weight;
      weight = Math.min(1, Math.max(0, n * 2.1));
      sum += n * amp;
      norm += amp;
      amp *= gain;
      freq *= lacunarity;
    }
    return sum / norm;
  }

  return { noise, fbm, ridged };
}

import { AIRPORTS } from './config.js';

/* ============================================================
   地图档案
   ============================================================ */

/**
 * 为每张地图的机场补齐多跑道配置。
 * 优先沿用 config.js 中同 id/code 机场的跑道布局并按本地图跑道尺寸缩放；
 * 其余机场按跑道长度自动生成一条平行跑道，保证每个机场都有多条可用跑道。
 */
function withRunways(aps) {
  return aps.map(ap => {
    const ref = AIRPORTS.find(a => a.id === ap.id || a.code === ap.code);
    let runways;
    if (ref?.runways?.length) {
      const sl = ap.runwayLength / (ref.runwayLength || ap.runwayLength);
      const sw = ap.runwayWidth / (ref.runwayWidth || ap.runwayWidth);
      runways = ref.runways.map(r => ({
        name: r.name,
        heading: r.heading || 0,
        offsetX: (r.offsetX || 0) * sl,
        offsetZ: (r.offsetZ || 0) * sl,
        length: Math.round((r.length || ref.runwayLength) * sl),
        width: Math.round((r.width || ref.runwayWidth) * sw)
      }));
    } else if (ap.runwayLength >= 2300) {
      const gap = ap.runwayWidth * 4.6 + 60;
      runways = [
        { name: `${ap.code} 主跑道`, heading: 0, offsetX: 0, offsetZ: 0, length: ap.runwayLength, width: ap.runwayWidth },
        { name: `${ap.code} 平行跑道`, heading: 0, offsetX: -gap, offsetZ: 0, length: Math.round(ap.runwayLength * 0.88), width: Math.round(ap.runwayWidth * 0.9) }
      ];
    } else {
      runways = [
        { name: `${ap.code} 主跑道`, heading: 0, offsetX: 0, offsetZ: 0, length: ap.runwayLength, width: ap.runwayWidth }
      ];
    }
    return { ...ap, runways };
  });
}

/**
 * @typedef {object} MapProfile
 * @property {string} id
 * @property {string} name        中文名
 * @property {string} sub         副标题
 * @property {number} seed        噪声种子
 * @property {number} size        世界边长（米）
 * @property {object} terrain     地形配方
 * @property {object} palette     调色板
 * @property {Array}  airports    机场
 * @property {Array}  cities      城市
 * @property {object} weather     默认天气与时间
 */

/** 本土大陆：山脉连绵、森林成片、4 座机场 */
const MAINLAND = {
  id: 'mainland',
  name: '本土大陆',
  sub: '连绵山脉 · 四座机场',
  seed: 20261224,
  size: 64000,
  terrain: {
    kind: 'continental',
    contAmp: 620,
    contScale: 0.55,
    hillAmp: 260,
    hillScale: 3.6,
    baseElev: 45,
    mountainAmp: 1700,
    ridgeThresh: 0.16,
    ridgePow: 1.3,
    rangeLo: 0.50,
    rangeHi: 0.80,
    rangeScale: 0.9,
    warpAmp: 1800,
    warpScale: 1.3,
    axisA: 0.52,
    axisB: 1.35,
    axisC: 1.25,
    axisD: 0.55,
    ridgeScaleA: 0.8,
    ridgeScaleB: 1.05,
    minLand: 10,
    oceanEdgeLo: 0.88,
    oceanEdgeHi: 1.02,
    oceanDrop: 60
  },
  palette: {
    grass: '#7ba85f', darkGrass: '#5d8a45', rock: '#8a7f6d',
    sand: '#c4b48c', snow: '#eef3f7', forest: '#3d6b32',
    fog: '#c9e4f7', fogDensity: 0.000045,
    sun: '#fff4dd', sunIntensity: 3.1,
    skyTop: '#1b6fc4', skyMid: '#74b8ee', skyHorizon: '#d8ecfb',
    hemiSky: '#bfe3ff', hemiGround: '#6b8f5c', hemiIntensity: 0.85
  },
  airports: [
    { id: 'xm', name: 'XiaoMao 国际机场', code: 'XM', x: 0, z: 0, heading: 0, runwayLength: 3200, runwayWidth: 60, elevation: 0 },
    { id: 'blue', name: '蓝湾国际机场', code: 'BW', x: 9800, z: -6400, heading: 0.35, runwayLength: 2800, runwayWidth: 55, elevation: 12 },
    { id: 'north', name: '北岭支线机场', code: 'BL', x: -7200, z: 11400, heading: -0.5, runwayLength: 2200, runwayWidth: 45, elevation: 60 },
    { id: 'coast', name: '东海岸通航机场', code: 'DH', x: 14200, z: 8600, heading: 1.2, runwayLength: 2400, runwayWidth: 45, elevation: 8 }
  ],
  cities: [
    { x: 2400, z: 3200, r: 900, n: 150 },
    { x: -4600, z: -2400, r: 700, n: 100 },
    { x: 11200, z: -8200, r: 800, n: 110 },
    { x: -9800, z: 13600, r: 640, n: 80 },
    { x: 6800, z: 5200, r: 560, n: 70 },
    { x: -12500, z: -6500, r: 520, n: 60 },
    { x: 15000, z: 2000, r: 480, n: 55 },
    { x: 3000, z: -14000, r: 600, n: 75 },
    // 补充：填满世界边缘的空白区域
    { x: 21500, z: -19500, r: 700, n: 85 },
    { x: -21500, z: -18500, r: 640, n: 72 },
    { x: -19500, z: 21500, r: 700, n: 80 },
    { x: 20000, z: 20000, r: 620, n: 68 },
    { x: 24500, z: 6000, r: 540, n: 58 },
    { x: -6000, z: 24500, r: 560, n: 62 }
  ],
  weather: { preset: 'clear', hour: 10 }
};

/** 群岛海域：汪洋中的群岛，灯塔与浮标点缀 */
const ARCHIPELAGO = {
  id: 'archipelago',
  name: '群岛海域',
  sub: '汪洋群岛 · 跨海转场',
  seed: 770311,
  size: 64000,
  terrain: {
    kind: 'islands',
    baseElev: -34,
    islands: [
      { x: 0, z: 0, r: 9000, h: 620 },
      { x: 15000, z: -12000, r: 7200, h: 540 },
      { x: -15500, z: 11000, r: 7800, h: 700 },
      { x: 18500, z: 16500, r: 5600, h: 420 },
      { x: -19000, z: -17500, r: 6200, h: 480 },
      { x: 24000, z: 4000, r: 4400, h: 320 },
      { x: -24500, z: -5000, r: 4600, h: 360 },
      { x: 4000, z: 25000, r: 5000, h: 380 },
      { x: -7000, z: -24500, r: 4800, h: 340 },
      { x: 25000, z: -23500, r: 4000, h: 260 }
    ],
    detailAmp: 90,
    detailScale: 0.0042,
    ridgeAmp: 420,
    ridgeScale: 0.0016,
    minLand: 3
  },
  palette: {
    grass: '#86ac63', darkGrass: '#5f8c4a', rock: '#93897a',
    sand: '#d8c79c', snow: '#f2f6fa', forest: '#41703a',
    fog: '#cfe6f2', fogDensity: 0.00004,
    sun: '#fff2d2', sunIntensity: 3.3,
    skyTop: '#1c74c9', skyMid: '#7cbcef', skyHorizon: '#e0f0fb',
    hemiSky: '#c6e7ff', hemiGround: '#5d8a63', hemiIntensity: 0.9
  },
  airports: [
    { id: 'xm', name: 'XiaoMao 国际机场', code: 'XM', x: 0, z: 0, heading: 0, runwayLength: 3000, runwayWidth: 60, elevation: 0 },
    { id: 'east', name: '东屿通航机场', code: 'EI', x: 15000, z: -12000, heading: 0.6, runwayLength: 2400, runwayWidth: 45, elevation: 8 },
    { id: 'north', name: '北屿支线机场', code: 'NB', x: -15500, z: 11000, heading: -0.8, runwayLength: 2200, runwayWidth: 45, elevation: 12 },
    { id: 'far', name: '远洋尽头机场', code: 'FO', x: 18500, z: 16500, heading: 1.5, runwayLength: 2000, runwayWidth: 45, elevation: 6 }
  ],
  cities: [
    { x: 2600, z: 3400, r: 700, n: 80 },
    { x: 14800, z: -11700, r: 620, n: 68 },
    { x: -15200, z: 10700, r: 640, n: 72 },
    { x: 18200, z: 16100, r: 520, n: 52 },
    { x: -18700, z: -17200, r: 540, n: 56 }
  ],
  weather: { preset: 'partly', hour: 16 }
};

/** 都市三角洲：平坦三角洲、密集城市、运河纵横 */
const DELTA = {
  id: 'delta',
  name: '都市三角洲',
  sub: '平原都市 · 河网密布',
  seed: 551033,
  size: 64000,
  terrain: {
    kind: 'continental',
    contAmp: 150,
    contScale: 0.42,
    hillAmp: 55,
    hillScale: 3.2,
    baseElev: 12,
    mountainAmp: 260,
    ridgeThresh: 0.34,
    ridgePow: 1.8,
    rangeLo: 0.70,
    rangeHi: 0.92,
    rangeScale: 0.75,
    warpAmp: 900,
    warpScale: 1.1,
    axisA: 0.7,
    axisB: 1.1,
    axisC: 1.0,
    axisD: 0.8,
    ridgeScaleA: 1.1,
    ridgeScaleB: 0.95,
    minLand: 4,
    oceanEdgeLo: 0.92,
    oceanEdgeHi: 1.06,
    oceanDrop: 30
  },
  palette: {
    grass: '#8fae66', darkGrass: '#74954f', rock: '#8d8578',
    sand: '#c8b78f', snow: '#eef3f7', forest: '#497a3c',
    fog: '#d3e2ea', fogDensity: 0.00006,
    sun: '#fff0d0', sunIntensity: 2.9,
    skyTop: '#4d86b8', skyMid: '#9cc3dd', skyHorizon: '#e7eef2',
    hemiSky: '#d3e6f2', hemiGround: '#7c8f60', hemiIntensity: 1.0
  },
  airports: [
    { id: 'xm', name: 'XiaoMao 国际机场', code: 'XM', x: 0, z: 0, heading: 0, runwayLength: 3400, runwayWidth: 60, elevation: 0 },
    { id: 'west', name: '西洲国际机场', code: 'WS', x: -12500, z: 8500, heading: -0.4, runwayLength: 2800, runwayWidth: 55, elevation: 4 },
    { id: 'east', name: '东城通用机场', code: 'EC', x: 13500, z: -7500, heading: 0.45, runwayLength: 2400, runwayWidth: 45, elevation: 3 },
    { id: 'south', name: '南湾支线机场', code: 'SW', x: 5000, z: 16500, heading: 1.1, runwayLength: 2200, runwayWidth: 45, elevation: 5 }
  ],
  cities: [
    { x: 2200, z: 2900, r: 1400, n: 260 },
    { x: -4200, z: -2100, r: 900, n: 130 },
    { x: 11500, z: -8400, r: 1000, n: 140 },
    { x: -9800, z: 13600, r: 780, n: 95 },
    { x: 6800, z: 5200, r: 700, n: 85 },
    { x: -12500, z: -6500, r: 660, n: 78 },
    { x: 15000, z: 2000, r: 620, n: 70 },
    { x: 3000, z: -14000, r: 760, n: 92 },
    { x: 21500, z: -19500, r: 860, n: 105 },
    { x: -21500, z: -18500, r: 800, n: 92 },
    { x: -19500, z: 21500, r: 840, n: 98 },
    { x: 20000, z: 20000, r: 780, n: 88 },
    { x: 24500, z: 6000, r: 680, n: 76 },
    { x: -6000, z: 24500, r: 700, n: 80 }
  ],
  weather: { preset: 'overcast', hour: 14 }
};

/** 高原雪山：高海拔、强雪山线、稀疏植被 */
const ALPINE = {
  id: 'alpine',
  name: '高原雪山',
  sub: '高海拔山系 · 冰川地貌',
  seed: 904512,
  size: 64000,
  terrain: {
    kind: 'continental',
    contAmp: 900,
    contScale: 0.62,
    hillAmp: 420,
    hillScale: 3.0,
    baseElev: 720,
    mountainAmp: 2300,
    ridgeThresh: 0.10,
    ridgePow: 1.15,
    rangeLo: 0.38,
    rangeHi: 0.72,
    rangeScale: 0.82,
    warpAmp: 2200,
    warpScale: 1.15,
    axisA: 0.6,
    axisB: 1.2,
    axisC: 1.15,
    axisD: 0.62,
    ridgeScaleA: 0.72,
    ridgeScaleB: 0.92,
    minLand: 60,
    oceanEdgeLo: 0.90,
    oceanEdgeHi: 1.04,
    oceanDrop: 40
  },
  palette: {
    grass: '#6f8f57', darkGrass: '#55713f', rock: '#7d776c',
    sand: '#b3a486', snow: '#f4f8fc', forest: '#35603a',
    fog: '#dceaf5', fogDensity: 0.000055,
    sun: '#fff8ea', sunIntensity: 3.4,
    skyTop: '#12508f', skyMid: '#6ba6dd', skyHorizon: '#e4f1fb',
    hemiSky: '#cfe8ff', hemiGround: '#8d9aa0', hemiIntensity: 1.05
  },
  airports: [
    { id: 'xm', name: 'XiaoMao 国际机场', code: 'XM', x: 0, z: 0, heading: 0, runwayLength: 3400, runwayWidth: 60, elevation: 720 },
    { id: 'peak', name: '雪峰高原机场', code: 'SP', x: 10500, z: -10500, heading: 0.7, runwayLength: 2600, runwayWidth: 55, elevation: 1180 },
    { id: 'valley', name: '幽谷支线机场', code: 'VL', x: -12000, z: 13500, heading: -0.6, runwayLength: 2200, runwayWidth: 45, elevation: 940 },
    { id: 'glacier', name: '冰川尽头机场', code: 'GL', x: 20000, z: 18000, heading: 1.3, runwayLength: 2400, runwayWidth: 45, elevation: 1560 }
  ],
  cities: [
    { x: 2600, z: 3400, r: 760, n: 78 },
    { x: 10200, z: -10200, r: 680, n: 66 },
    { x: -11700, z: 13200, r: 640, n: 60 },
    { x: 19700, z: 17700, r: 560, n: 50 },
    { x: -20000, z: -19000, r: 620, n: 58 },
    { x: 23000, z: -21000, r: 540, n: 48 }
  ],
  weather: { preset: 'snow', hour: 8 }
};

/** 只保留两张精品地图：内容更集中、细节更精细，性能更稳 */
export const MAPS = [MAINLAND, ARCHIPELAGO].map(m => ({ ...m, airports: withRunways(m.airports) }));

export function getMap(id) {
  return MAPS.find(m => m.id === id) || MAPS[0];
}

/* ============================================================
   高度场 / 密度场
   ============================================================ */

/**
 * 生成一张地图的高度场与植被密度场。
 * @param {MapProfile} map
 */
export function createField(map) {
  const P = map.terrain;
  const n1 = makeNoise2D(map.seed);
  const n2 = makeNoise2D(map.seed + 991);
  const s = 1 / 2600;
  const half = map.size / 2;

  /** 机场压平：覆盖每一条跑道（含平行跑道），否则跑道会被地形埋掉 */
  function flattenAirports(h, x, z) {
    for (const ap of map.airports) {
      const ch = Math.cos(ap.heading || 0), sh = Math.sin(ap.heading || 0);
      const rws = ap.runways || [{ offsetX: 0, offsetZ: 0, length: ap.runwayLength, width: ap.runwayWidth }];
      for (const rw of rws) {
        const ox = rw.offsetX || 0, oz = rw.offsetZ || 0;
        const cx = ap.x + ox * ch + oz * sh;
        const cz = ap.z - ox * sh + oz * ch;
        const d = Math.hypot(x - cx, z - cz);
        const flatR = (rw.length || ap.runwayLength || 3000) * 0.5 + 900;
        const flat = 1 - smoothstep(d, flatR, flatR + 2600);
        h = h + (ap.elevation - h) * flat;
      }
    }
    return h;
  }

  function height(x, z) {
    let h;

    if (P.kind === 'islands') {
      // 群岛：海洋基底 + 若干岛屿的高斯隆起；山脊与细节只作用于岛内，避免整片海被抬成高原
      h = P.baseElev;
      let landMask = 0;
      for (const isl of P.islands) {
        const d = Math.hypot(x - isl.x, z - isl.z);
        const t = 1 - d / isl.r;
        if (t <= 0) continue;
        h += Math.pow(t, 1.7) * isl.h;
        landMask = Math.max(landMask, smoothstep(t, 0, 0.32));
      }
      if (landMask > 0) {
        const ridge = n1.ridged(x * s * P.ridgeScale + 50, z * s * P.ridgeScale + 50, 5);
        h += Math.pow(Math.max(0, ridge - 0.30), 1.4) * P.ridgeAmp * landMask;
        const detail = n1.fbm(x * s * P.detailScale * 2600 + 300, z * s * P.detailScale * 2600 + 300, 4);
        h += detail * P.detailAmp * landMask;
        h = Math.max(h, P.baseElev);
      } else {
        // 海床轻微起伏，保持在海平面以下
        const seabed = n1.fbm(x * 0.0006 + 300, z * 0.0006 + 300, 3);
        h += seabed * 4;
      }
    } else {
      // 大陆型
      const continental = n1.fbm(x * s * P.contScale + 100, z * s * P.contScale + 100, 4);
      const rmRaw = n1.fbm(x * s * P.rangeScale + 4000, z * s * P.rangeScale + 4000, 3);
      const rangeMask = smoothstep(rmRaw * 0.5 + 0.5, P.rangeLo, P.rangeHi);
      const warpX = n1.fbm(x * s * P.warpScale + 700, z * s * P.warpScale + 700, 3);
      const warpZ = n1.fbm(x * s * P.warpScale + 1700, z * s * P.warpScale + 1700, 3);
      const wx = (x + warpX * P.warpAmp) * P.axisA;
      const wz = (z + warpZ * P.warpAmp) * P.axisB;
      const ridgeA = n1.ridged(wx * s * P.ridgeScaleA + 50, wz * s * P.ridgeScaleA + 50, 6);
      const ux = (x - warpZ * P.warpAmp * 0.85) * P.axisC;
      const uz = (z + warpX * P.warpAmp * 0.85) * P.axisD;
      const ridgeB = n1.ridged(ux * s * P.ridgeScaleB + 900, uz * s * P.ridgeScaleB + 900, 5);
      const ridge = Math.max(ridgeA, ridgeB * 0.86);
      const mountains = Math.pow(Math.max(0, ridge - P.ridgeThresh), P.ridgePow) * P.mountainAmp * rangeMask;
      const hills = n1.fbm(x * s * P.hillScale + 900, z * s * P.hillScale + 900, 4) * P.hillAmp;
      const rolling = continental * P.contAmp + hills + P.baseElev;

      // 边缘下降成海洋
      const edge = Math.max(Math.abs(x), Math.abs(z)) / (half * 0.92);
      const oceanFade = 1 - smoothstep(edge, P.oceanEdgeLo, P.oceanEdgeHi);
      h = (rolling + mountains) * oceanFade;
      if (oceanFade > 0.5) h = Math.max(h, P.minLand * oceanFade);
      h -= P.oceanDrop * (1 - oceanFade);
    }

    return flattenAirports(h, x, z);
  }

  /**
   * 植被密度场：0 = 荒原/草原，1 = 茂密森林。
   * 与地形共用同一份噪声 —— 森林因此与山脉同区分布，形成成片森林。
   */
  function density(x, z) {
    const n = n2.fbm(x * s * 2.1 + 7700, z * s * 2.1 + 7700, 4) * 0.5 + 0.5;
    const cluster = n2.fbm(x * s * 0.75 + 3300, z * s * 0.75 + 3300, 3) * 0.5 + 0.5;
    let d = 0.18 + 0.82 * smoothstep(n, 0.28, 0.62);
    d *= 0.45 + 0.55 * smoothstep(cluster, 0.30, 0.62);
    // 高海拔森林稀疏（树线）
    const h = height(x, z);
    const treeLine = map.id === 'alpine' ? 1500 : 1050;
    d *= 1 - smoothstep(h, treeLine * 0.7, treeLine) * 0.8;
    // 城市与机场周边不长林
    for (const ap of map.airports) {
      const dist = Math.hypot(x - ap.x, z - ap.z);
      d *= smoothstep(dist, 1800, 3800);
    }
    for (const c of map.cities) {
      const dist = Math.hypot(x - c.x, z - c.z);
      d *= smoothstep(dist, c.r * 0.75, c.r * 1.35);
    }
    return d;
  }

  return { height, density, map };
}
