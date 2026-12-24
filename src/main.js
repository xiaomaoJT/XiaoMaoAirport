import * as THREE from 'three';
import { PLANES, MODES, MISSIONS } from './config.js';
import { MAPS, getMap } from './maps.js';
import { World, worldTerrainHeight, worldReady, WEATHER_PRESETS } from './world.js';
import { CameraDirector, CAMERA_VIEWS } from './camera.js';
import { Minimap } from './minimap.js';
import { createAircraft, updateAircraftVisuals, LIVERIES, applyLivery } from './aircraft.js';
import { BADGES, createStats, normalizeStats, checkAchievements } from './achievements.js';
import { createFlightState, stepFlight, getHeadingDeg, toKnots } from './physics.js';
import { Cockpit } from './cockpit.js';
import { VoiceGuide } from './voice.js';
import { Hangar } from './hangar.js';
import { Explosion } from './explosion.js';
import { QUALITY_PRESET, QUALITY_TIERS, applyQualityTier, IS_PHONE } from './device.js';
import { createFlightLog, sampleFlight, markEvent, logSummary, exportLogCSV, exportReportPNG, downloadText } from './flightlog.js';

const SAVE_KEY = 'xiaomao-airport-save-v2';
const loadSave = () => {
  try { return JSON.parse(localStorage.getItem(SAVE_KEY)) || {}; } catch (_) { return {}; }
};
const save = (data) => { try { localStorage.setItem(SAVE_KEY, JSON.stringify(data)); } catch (_) {} };

const app = document.getElementById('app');
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
const adaptiveRes = {
  enabled: true,
  current: Math.min(window.devicePixelRatio || 1, QUALITY_PRESET.maxDpr),
  min: IS_PHONE ? 0.7 : 0.85,
  max: QUALITY_PRESET.maxDpr,
  acc: 0,
  frames: 0,
  cool: 0
};
renderer.setPixelRatio(adaptiveRes.current);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
app.appendChild(renderer.domElement);

const scene = new THREE.Scene();
// 远裁剪面必须大于世界边长（64km），否则远处地形会被裁掉
const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.6, 120000);
const voice = new VoiceGuide();
const hangar = new Hangar(document.getElementById('hangar-canvas'));
const camDir = new CameraDirector(camera);
let minimap = null;
let world = null;

const store = Object.assign({
  stars: 0,
  mode: 'L1',
  plane: PLANES[0].id,
  mission: MISSIONS[0].id,
  restMinutes: 15,
  volume: 0.8,
  map: MAPS[0].id,        // 当前地图档案
  weather: 'clear',       // 当前天气
  hour: 10,               // 当前时刻（0~24）
  view: 'chase',          // 当前视角
  quality: 'auto',        // 手动画质档位：auto / low / medium / high
  advHud: false,          // 进阶仪表（燃油 / 自动驾驶 / ILS）
  livery: 'factory',      // 当前涂装
  achievements: [],       // 已解锁成就
  stats: createStats()    // 飞行统计（成就依据）
}, loadSave());
store.stats = normalizeStats(store.stats);
if (!Array.isArray(store.achievements)) store.achievements = [];
voice.volume = store.volume;

let flight = null;
let aircraft = null;
let cockpit = null;
let landingSpot = null;
let phase = 'menu';
let missionState = null;
let flightElapsed = 0;
let accumulator = 0;
let lastTime = performance.now();
let camOverride = null;   // 自由相机调试机位
let crashed = false;      // 撞击/坠毁后暂停物理，等待爆炸与重试
let pauseReason = null;   // 'manual' | 'rest'
let flightLog = null;     // 本次飞行轨迹与事件日志
let replay = null;        // 飞行回放状态
let lastSummary = null;   // 最近一次结算摘要（成绩卡导出用）
const explosion = new Explosion(scene);

const el = (id) => document.getElementById(id);
const show = (id, visible) => {
  const node = el(id);
  if (id === 'loading') {
    hideLoading._seq = (hideLoading._seq || 0) + 1;
    if (visible) {
      clearTimeout(hideLoading._t1);
      clearTimeout(hideLoading._t2);
      node.classList.remove('hidden', 'fade-out');
    } else {
      hideLoading();
    }
    return;
  }
  node.classList.toggle('hidden', !visible);
};

function hideLoading() {
  const node = el('loading');
  if (node.classList.contains('hidden')) return;
  const seq = ++hideLoading._seq;
  clearTimeout(hideLoading._t1);
  clearTimeout(hideLoading._t2);
  hideLoading._t1 = setTimeout(() => {
    if (seq !== hideLoading._seq) return;
    node.classList.add('fade-out');
    hideLoading._t2 = setTimeout(() => {
      if (seq !== hideLoading._seq) return;
      node.classList.add('hidden');
      node.classList.remove('fade-out');
    }, 460);
  }, 220);
}

const loadProgress = { done: 0, seen: new Map(), pct: 0 };

function setLoading(pct, text) {
  const n = Math.max(0, Math.min(100, Math.round(pct)));
  const bar = el('loading-bar');
  bar.style.width = `${n}%`;
  // 小飞机与进度条必须共享同一父级 .progress-wrap 上的变量，
  // 之前写在 .progress-track 上导致子元素读不到、飞机永远停在 0%
  bar.parentElement.parentElement.style.setProperty('--progress', `${n}%`);
  el('loading-plane').style.left = `${n}%`;
  if (text) el('loading-status').textContent = text;
  el('loading-text').textContent = `${n}%`;
  loadProgress.pct = Math.max(loadProgress.pct, n);
}

/** 仅更新阶段文案，进度条交给真实资源加载驱动 */
function setLoadingText(text) { el('loading-status').textContent = text; }

/** CPU 阶段保底推进（真实资源尚未开始下载时也有反馈） */
function bumpLoading(minPct) {
  if (minPct > loadProgress.pct) setLoading(minPct);
}

/**
 * 真实加载进度：按资源类型估算字节权重，统计 Three.js DefaultLoadingManager
 * 已加载 / 总请求字节，驱动进度条与小飞机，取代预设的假进度。
 */
const weightOf = (url) => {
  if (url.endsWith('.hdr')) return 5.2e6;
  if (url.endsWith('.glb')) return 1.0e6;
  if (url.endsWith('.webp')) return 0.45e6;
  return 0.2e6;
};
function refreshRealProgress() {
  let total = loadProgress.done;
  for (const w of loadProgress.seen.values()) if (w > 0) total += w;
  const ratio = total > 0 ? loadProgress.done / total : 0;
  const pct = 6 + 90 * ratio;
  if (pct > loadProgress.pct + 0.5) setLoading(pct);
}
THREE.DefaultLoadingManager.onStart = (url) => {
  if (!loadProgress.seen.has(url)) loadProgress.seen.set(url, weightOf(url));
  refreshRealProgress();
};
THREE.DefaultLoadingManager.onProgress = (url) => {
  const w = loadProgress.seen.get(url);
  if (w === undefined || w > 0) {
    loadProgress.seen.set(url, -(w ?? weightOf(url)));
    loadProgress.done += Math.abs(w ?? weightOf(url));
  }
  refreshRealProgress();
};

function showAlert(text, ms = 2500) {
  const b = el('alert-banner');
  b.textContent = text;
  b.classList.remove('hidden');
  clearTimeout(showAlert._t);
  showAlert._t = setTimeout(() => b.classList.add('hidden'), ms);
}

function setPhaseBanner(text) { el('phase-banner').textContent = text; }

/* ---------- 菜单 ---------- */
function renderMenu() {
  const pl = el('plane-list');
  pl.innerHTML = '';
  for (const p of PLANES) {
    const b = document.createElement('button');
    b.className = 'pick-card plane-card' + (store.plane === p.id ? ' active' : '');
    b.dataset.plane = p.id;
    b.innerHTML = `<span class="title">${p.name}</span><span class="sub">${p.sub}</span><span class="tag">${p.tag}</span>`;
    b.onclick = () => {
      store.plane = p.id;
      save(store);
      renderMenu();
      updateSpecs(p);
      hangar.showModel(p.model, p);
    };
    pl.appendChild(b);
  }

  const ml = el('mission-list');
  ml.innerHTML = '';
  for (const m of MISSIONS) {
    const locked = store.stars < m.unlockStars;
    const b = document.createElement('button');
    b.className = 'pick-card' + (store.mission === m.id ? ' active' : '') + (locked ? ' locked' : '');
    b.innerHTML = `<span class="title">${m.icon} ${m.name}</span><span class="sub">${locked ? `需要 ${m.unlockStars} 颗星解锁` : m.sub}</span>`;
    b.onclick = () => {
      if (locked) { showAlert(`完成更多任务，攒够 ${m.unlockStars} 颗星就能解锁啦`); return; }
      store.mission = m.id;
      save(store);
      renderMenu();
    };
    ml.appendChild(b);
  }

  const modes = el('mode-list');
  modes.innerHTML = '';
  for (const key of ['L1', 'L2', 'L3']) {
    const m = MODES[key];
    const locked = store.stars < m.unlockStars;
    const b = document.createElement('button');
    b.className = 'mode-btn' + (store.mode === key ? ' active' : '') + (locked ? ' locked' : '');
    b.textContent = locked ? `${m.name}（${m.unlockStars}星解锁）` : m.name;
    b.onclick = () => {
      if (locked) { showAlert(`完成 ${m.unlockStars} 颗星任务即可解锁 ${m.name}`); return; }
      store.mode = key;
      save(store);
      renderMenu();
    };
    modes.appendChild(b);
  }
  el('menu-stars').textContent = store.stars;

  renderMapList();
  renderWeatherList();
  renderTimeList();
  renderViewList();
  renderQualityList();
  renderLiveryRow();
  showAdvancedHUD(store.advHud);
  updateBadgeCount();
}

/* ---------- 涂装选择 ---------- */
function renderLiveryRow() {
  const box = el('livery-row');
  if (!box) return;
  box.innerHTML = '<span class="livery-label">涂装 LIVERY</span>';
  for (const lv of LIVERIES) {
    const b = document.createElement('button');
    b.className = 'livery-btn' + (store.livery === lv.id ? ' active' : '');
    b.innerHTML = `<span class="swatch" style="background:${lv.color}"></span>${lv.name}`;
    b.onclick = () => {
      store.livery = lv.id;
      save(store);
      hangar.setLivery(lv.id);
      if (aircraft) applyLivery(aircraft, lv.id);
      renderLiveryRow();
      voice.say(`已换上${lv.name}`, { force: true });
    };
    box.appendChild(b);
  }
}

/* ---------- 成就徽章 ---------- */
function updateBadgeCount() {
  const txt = `${store.achievements.length}/${BADGES.length}`;
  const a = el('badge-count'), b = el('badge-modal-count');
  if (a) a.textContent = txt;
  if (b) b.textContent = txt;
}

function renderBadgeWall() {
  const box = el('badge-grid');
  box.innerHTML = '';
  for (const badge of BADGES) {
    const got = store.achievements.includes(badge.id);
    const item = document.createElement('div');
    item.className = 'badge-item' + (got ? ' unlocked' : '');
    item.innerHTML = `<span class="b-icon">${badge.icon}</span><div><div class="b-name">${badge.name}</div><div class="b-desc">${badge.desc}</div></div>`;
    box.appendChild(item);
  }
  updateBadgeCount();
}

function toastBadge(badge) {
  const old = document.querySelector('.badge-toast');
  if (old) old.remove();
  const t = document.createElement('div');
  t.className = 'badge-toast';
  t.innerHTML = `<span class="b-icon">${badge.icon}</span><span>解锁新徽章：<b>${badge.name}</b> · ${badge.desc}</span>`;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3600);
  voice.say(`恭喜获得${badge.name}徽章！`, { force: true });
}

/** 检查并广播新解锁的成就 */
function awardAchievements() {
  const fresh = checkAchievements(store.stats, store.achievements);
  if (!fresh.length) return;
  save(store);
  updateBadgeCount();
  fresh.forEach((b, i) => setTimeout(() => toastBadge(b), i * 1400));
}

function recordVisit() {
  if (!flight || !world) return;
  let changed = false;
  for (const ap of world.map.airports) {
    if (Math.hypot(flight.pos.x - ap.x, flight.pos.z - ap.z) < 2600) {
      const key = `${world.map.id}:${ap.name}`;
      if (!store.stats.airports.includes(key)) {
        store.stats.airports.push(key);
        changed = true;
      }
    }
  }
  if (changed) { save(store); awardAchievements(); }
}


/* ---------- 地图选择 ---------- */
function renderMapList() {
  const box = el('map-list');
  if (!box) return;
  box.innerHTML = '';
  for (const m of MAPS) {
    const b = document.createElement('button');
    b.className = 'pick-card env-card' + (store.map === m.id ? ' active' : '');
    b.dataset.map = m.id;
    b.innerHTML = `<span class="title">${m.name}</span><span class="sub">${m.sub}</span>`;
    b.onclick = () => selectMap(m.id);
    box.appendChild(b);
  }
}

/* ---------- 天气选择 ---------- */
function renderWeatherList() {
  const box = el('weather-list');
  if (!box) return;
  box.innerHTML = '';
  for (const [id, w] of Object.entries(WEATHER_PRESETS)) {
    const b = document.createElement('button');
    b.className = 'env-pill' + (store.weather === id ? ' active' : '');
    b.dataset.weather = id;
    b.innerHTML = `<span class="env-icon">${w.icon}</span><span>${w.name}</span>`;
    b.onclick = () => selectWeather(id);
    box.appendChild(b);
  }
}

/* ---------- 时间选择 ---------- */
function renderTimeList() {
  const box = el('time-list');
  if (!box) return;
  const labels = [
    [0, '深夜'], [5, '黎明'], [7, '清晨'], [10, '上午'],
    [13, '正午'], [17, '黄昏'], [19, '夜晚'], [22, '深夜']
  ];
  box.innerHTML = '';
  for (const [h, label] of labels) {
    const b = document.createElement('button');
    // 以「最近的时间档」判断是否高亮
    const active = Math.abs(store.hour - h) < 2.4;
    b.className = 'env-pill' + (active ? ' active' : '');
    b.dataset.hour = h;
    b.innerHTML = `<span class="env-icon">${hourIcon(h)}</span><span>${label}</span>`;
    b.onclick = () => selectHour(h);
    box.appendChild(b);
  }
}

function hourIcon(h) {
  if (h >= 22 || h < 5) return '🌙';
  if (h < 7) return '🌅';
  if (h < 11) return '🌤';
  if (h < 15) return '☀';
  if (h < 19) return '🌇';
  return '🌙';
}

/* ---------- 视角选择 ---------- */
function renderViewList() {
  const box = el('view-list');
  if (!box) return;
  box.innerHTML = '';
  for (const v of CAMERA_VIEWS) {
    const b = document.createElement('button');
    b.className = 'env-pill' + (store.view === v.id ? ' active' : '');
    b.dataset.view = v.id;
    b.innerHTML = `<span class="env-icon">${v.icon}</span><span>${v.name}</span>`;
    b.title = v.desc;
    b.onclick = () => selectView(v.id);
    box.appendChild(b);
  }
}

/* ---------- 手动画质档位 ---------- */
function renderQualityList() {
  const box = el('quality-list');
  if (!box) return;
  const items = [
    ['auto', '⚙', '自动'],
    ['low', '🟢', '流畅'],
    ['medium', '🔵', '均衡'],
    ['high', '💎', '高清']
  ];
  box.innerHTML = '';
  for (const [id, icon, name] of items) {
    const b = document.createElement('button');
    b.className = 'env-pill' + (store.quality === id ? ' active' : '');
    b.dataset.quality = id;
    b.innerHTML = `<span class="env-icon">${icon}</span><span>${name}</span>`;
    b.onclick = () => selectQuality(id);
    box.appendChild(b);
  }
}

function selectQuality(id) {
  store.quality = id;
  save(store);
  const key = applyQualityTier(id);
  adaptiveRes.max = QUALITY_PRESET.maxDpr;
  adaptiveRes.current = Math.min(window.devicePixelRatio || 1, adaptiveRes.max);
  renderer.setPixelRatio(adaptiveRes.current);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = key !== 'low';
  if (world?.sun) world.sun.castShadow = key !== 'low';
  hangar.resize();
  renderQualityList();
  showAlert(`画质已切换为「${id === 'auto' ? '自动' : QUALITY_TIERS[key].label}」`);
}

/* ---------- 世界重建（切换地图） ---------- */
function buildWorld(mapId) {
  const map = getMap(mapId);
  if (world) {
    world.dispose();
    world = null;
  }
  world = new World(scene, renderer, map);
  world.setTimeOfDay(store.hour);
  world.setWeather(store.weather);
  minimap = new Minimap(document.getElementById('minimap-canvas'), world);
  // 物理层接入地面高度查询 —— 与渲染网格同源，杜绝穿模
  return world;
}

/* ---------- 切换地图 ---------- */
let rebuilding = false;
async function selectMap(id) {
  if (rebuilding || id === store.map) return;
  rebuilding = true;
  store.map = id;
  save(store);
  renderMenu();
  show('loading', true);
  setLoading(20, '正在生成新地图…');
  await new Promise(r => setTimeout(r, 60));
  try {
    buildWorld(id);
    await worldReady();
    setLoading(100, '新地图就绪');
    await new Promise(r => setTimeout(r, 260));
    show('loading', false);
    voice.say('新地图准备好啦，我们出发吧', { force: true });
  } catch (err) {
    console.error(err);
    show('loading', false);
    showAlert('地图加载失败，请刷新页面重试', 4000);
  }
  rebuilding = false;
}

/* ---------- 切换天气 ---------- */
function selectWeather(id) {
  store.weather = id;
  if (!store.stats.weathers.includes(id)) store.stats.weathers.push(id);
  save(store);
  renderWeatherList();
  awardAchievements();
  world?.setWeather(id);
  const w = WEATHER_PRESETS[id];
  voice.say(`天气变成${w.name}啦`, { force: true });
}

/* ---------- 切换时刻 ---------- */
function selectHour(h) {
  store.hour = h;
  save(store);
  renderTimeList();
  world?.setTimeOfDay(h);
}

/* ---------- 切换视角 ---------- */
function selectView(id) {
  store.view = id;
  save(store);
  renderViewList();
  camDir.setView(id);
  const v = CAMERA_VIEWS.find(x => x.id === id);
  voice.say(`切换到${v.name}视角`, { force: true });
}

function updateSpecs(p) {
  el('spec-span').textContent = `${p.wingspan} m`;
  el('spec-len').textContent = `${p.length} m`;
  el('spec-cruise').textContent = `${Math.round(p.vCruise * 1.94384)} kt`;
  el('spec-vr').textContent = `${Math.round(p.vRotate * 1.94384)} kt`;
}

/* ---------- 任务与阶段 ---------- */
function startMission() {
  const planeConfig = PLANES.find(p => p.id === store.plane) || PLANES[0];
  const missionConfig = MISSIONS.find(m => m.id === store.mission) || MISSIONS[0];
  const mode = MODES[store.mode] || MODES.L1;
  const home = world.map.airports[0];

  voice.unlock();
  voice.stop();
  show('pause-modal', false);
  pauseReason = null;
  world.clearMarkers();
  // 成就统计：起飞次数、机型、天气、夜航
  store.stats.flights += 1;
  if (!store.stats.planes.includes(store.plane)) store.stats.planes.push(store.plane);
  if (!store.stats.weathers.includes(store.weather)) store.stats.weathers.push(store.weather);
  if (store.hour >= 19 || store.hour < 6) store.stats.nightFlights += 1;
  save(store);
  awardAchievements();

  el('hud-plane').textContent = planeConfig.name;
  // 起点：跑道起飞端，机头朝跑道方向
  const startZ = home.z + home.runwayLength / 2 - 120;
  flight = createFlightState(planeConfig, { x: home.x, y: home.elevation, z: startZ });
  // 接入地面高度查询与风 —— 与渲染网格同源，杜绝穿模
  flight.groundHeight = (x, z) => world.groundHeight(x, z);
  flight.overRunway = (x, z) => world.isOverRunway(x, z);
  if (world.windVector) flight.wind.copy(world.windVector);
  // ILS 目标：母港跑道入口（进近时显示航向道与下滑道偏差）
  flight.ilsTarget = {
    x: home.x,
    z: home.z + home.runwayLength / 2,
    heading: home.heading || 0,
    elevation: home.elevation || 0
  };
  flight.mode = mode;
  flightElapsed = 0;
  accumulator = 0;
  replay = null;
  show('replay-bar', false);
  flightLog = createFlightLog({
    planeName: planeConfig.name,
    missionName: missionConfig.name,
    modeName: mode.name,
    weatherName: WEATHER_PRESETS[store.weather]?.name || store.weather,
    hour: store.hour
  });
  markEvent(flightLog, 0, '起飞前准备');

  if (aircraft) scene.remove(aircraft.root);
  aircraft = null;
  landingSpot = null;
  cockpit?.clearHeldInputs();

  missionState = {
    mission: missionConfig,
    mode,
    phase: 'ready',
    rings: [],
    ringIndex: 0,
    delivered: false,
    landedOnce: false,
    touchdownVS: 0,
    autoGearTimer: 0,
    lastGuide: '',
    guideTarget: null,
    assistPhase: null,
    takeoffSpeed: 0,
    maxAlt: 0
  };

  // 按任务布置航标
  const ap = home;
  if (missionConfig.kind === 'free') {
    world.addExplorerRings();
    missionState.rings = [];
  } else if (missionConfig.kind === 'line') {
    missionState.rings = [
      world.addRing(ap.x - 90, 340, ap.z - 700, 'climb'),
      world.addRing(ap.x + 140, 380, ap.z - 1500, 'climb'),
      world.addRing(ap.x + 40, 330, ap.z - 2400, 'turn'),
      world.addRing(ap.x, 210, ap.z - 2760, 'approach'),
      world.addRing(ap.x, 70, ap.z - 1200, 'final')
    ];
  } else if (missionConfig.kind === 'cross') {
    // 跨城转场：飞向蓝湾机场
    const dest = world.map.airports[1];
    const midX = (ap.x + dest.x) / 2, midZ = (ap.z + dest.z) / 2;
    missionState.rings = [
      world.addRing(ap.x - 60, 380, ap.z - 900, 'climb'),
      world.addRing(midX - 200, 620, midZ, 'climb'),
      world.addRing(midX + 300, 700, midZ - 400, 'turn'),
      world.addRing(dest.x, 420, dest.z + 2200, 'turn'),
      world.addRing(dest.x, 200, dest.z + 900, 'approach'),
      world.addRing(dest.x, 60, dest.z + 300, 'final')
    ];
    missionState.destination = dest;
  } else if (missionConfig.kind === 'rescue') {
    missionState.rings = [
      world.addRing(ap.x - 70, 320, ap.z - 700, 'climb'),
      world.addRing(ap.x + 160, 340, ap.z - 1400, 'turn')
    ];
    world.addDropZone(ap.x + 700, ap.z - 1500);
  } else if (missionConfig.kind === 'fire') {
    missionState.rings = [
      world.addRing(ap.x - 70, 320, ap.z - 700, 'climb'),
      world.addRing(ap.x + 160, 340, ap.z - 1400, 'turn')
    ];
    world.addFireZone(ap.x - 700, ap.z - 1600);
  } else if (missionConfig.kind === 'crosswind') {
    missionState.rings = [
      world.addRing(ap.x, 300, ap.z - 800, 'climb'),
      world.addRing(ap.x + 120, 260, ap.z - 1800, 'turn'),
      world.addRing(ap.x, 190, ap.z - 2700, 'approach'),
      world.addRing(ap.x, 60, ap.z - 1200, 'final')
    ];
  }

  phase = 'flying';
  crashed = false;
  explosion.clear();
  show('crash-modal', false);
  show('menu', false);
  show('result', false);
  show('hud', true);
  hangar.active = false;
  hangar.suspend();
  // 相机直接放到对应机位，避免开局从远处飞入
  camDir.setView(store.view);
  camDir.snap(flight);
  cockpit = new Cockpit(flight, {
    onTouch: () => voice.unlock(),
    onFlaps: (v) => voice.chime('ok'),
    onGear: (v) => voice.chime('ok'),
    onAssist: (v) => voice.say(v ? '自动辅助已开启，襟翼、抬轮和起落架由我协助' : '自动辅助已关闭，油门、襟翼、抬轮、起落架全部手动', { force: true }),
    onManualThrottle: () => voice.say('油门已切换为手动控制', { force: true }),
    onBrake: (v) => voice.say(v ? '刹车已踩下' : '刹车已松开', { force: true }),
    onReverse: (v, inAir) => voice.say(inAir ? '反推只能在地面使用' : (v ? '反推已开启，正在减速' : '反推已关闭'), { force: true }),
    onTrim: (v) => { if (cockpit) el('trim-val').textContent = `TRIM ${Math.round(v * 100) > 0 ? '+' : ''}${Math.round(v * 100)}`; },
    onRudder: () => {},
    onSpoiler: (v) => voice.say(v ? '扰流板打开，正在减速下降' : '扰流板收起', { force: true }),
    onLight: (v) => {
      if (landingSpot) landingSpot.visible = v;
      voice.say(v ? '着陆灯已打开' : '着陆灯已关闭', { force: true });
    }
  });
  cockpit.applyMode(mode);

  setLoading(10, `正在加载 ${planeConfig.name}…`);
  show('loading', true);
  createAircraft(planeConfig).then((ac) => {
    aircraft = ac;
    applyLivery(ac, store.livery);
    scene.add(ac.root);
    ac.root.position.copy(flight.pos);
    ac.root.rotation.order = 'YXZ';
    // 着陆灯：随飞机姿态向前下方照射，夜间进近时照亮跑道
    landingSpot = new THREE.SpotLight('#fff3d6', 1600, 950, Math.PI / 8, 0.55, 1.1);
    landingSpot.position.set(0, -2.2, -ac.length * 0.28);
    landingSpot.target.position.set(0, -32, -420);
    landingSpot.visible = !!flight.landingLight;
    ac.root.add(landingSpot, landingSpot.target);
    setLoading(100, '起飞！');
    setTimeout(() => show('loading', false), 180);
    const kind = missionConfig.kind;
    const dest = kind === 'cross' ? world.map.airports[1] : null;
    const opening = kind === 'free'
      ? `XiaoMao Airport 塔台欢迎你，小机长！今天驾驶${planeConfig.name}。这是一片开放的世界，想去哪儿就去哪儿，地图上有很多金色光环可以飞过去！`
      : kind === 'cross'
        ? `XiaoMao Airport 塔台欢迎你，小机长！今天驾驶${planeConfig.name}，我们要去${dest.name}。沿着金色的光环一路飞过去，到那边降落就算完成啦！`
        : mode.id === 'L1'
          ? `XiaoMao Airport 塔台欢迎你，小机长！今天驾驶${planeConfig.name}。全部手动操作：先把襟翼放到 1 档，再向上推满油门，速度够了轻轻向上拖动侧杆就起飞吧！`
          : `XiaoMao Airport 塔台欢迎你，机长！请自己把推力杆推到最大，速度够了再向上拉杆起飞。`;
    voice.say(opening, { force: true });
  }).catch((err) => {
    console.error(err);
    setLoading(100, '模型加载失败');
    showAlert('模型加载失败，请刷新页面重试', 5000);
  });
}

function guideSay(text, force = false) {
  if (!missionState) return;
  if (missionState.lastGuide === text && !force) return;
  missionState.lastGuide = text;
  voice.say(text, { force });
  voice.chime('ok');
}

function currentTargetRing() {
  const ms = missionState;
  if (!ms || ms.ringIndex >= ms.rings.length) return null;
  return ms.rings[ms.ringIndex];
}

function updateMission(dt) {
  const ms = missionState;
  const s = flight;
  if (!ms || !s) return;
  const c = s.config;
  const target = currentTargetRing();
  ms.guideTarget = target ? target.position : null;

  // 航标穿越检测（带飞过容错，避免孩子漏环后卡住）
  if (target) {
    const d = s.pos.distanceTo(target.position);
    const label = target.userData.label;
    const inbound = label === 'approach' || label === 'final';
    const passedZ = inbound ? (s.pos.z > target.position.z + 160) : (s.pos.z < target.position.z - 160);
    if (d < 74 || passedZ) {
      target.userData.passed = true;
      target.visible = false;
      ms.ringIndex++;
      voice.chime('ok');
      const next = currentTargetRing();
      if (next && next.userData.label === 'approach') {
        guideSay('很棒！现在放襟翼、放下起落架，跟着金色的环对准跑道降落', true);
      } else if (next && next.userData.label === 'final') {
        guideSay('保持方向，慢慢降低高度，准备接地！', true);
      } else if (next) {
        guideSay('穿过下一个金色光环，保持平稳飞行！');
      }
    }
  }

  // 跨城转场：接近目的地时播报剩余距离，让孩子知道还有多远
  if (ms.mission.kind === 'cross' && ms.destination && !s.onGround) {
    const d = ms.destination;
    const dist = Math.hypot(s.pos.x - d.x, s.pos.z - d.z);
    const km = (dist / 1000).toFixed(1);
    if (dist < 6000 && dist > 1200) {
      guideSay(`快到${d.name}啦，还剩${km}公里，准备好降落！`);
    }
  }

  // 自由飞行：探索光环
  if (ms.mission.kind === 'free') {
    for (const r of world.explorerRings) {
      if (!r.visible || r.userData.passed) continue;
      if (s.pos.distanceTo(r.position) < 78) {
        r.userData.passed = true;
        r.visible = false;
        ms.explored = (ms.explored || 0) + 1;
        voice.chime('ok');
        // 神秘地标收集：命名打卡 + 每 3 处奖励 1 颗星，写进存档
        const name = r.userData.name || `神秘航标 ${ms.explored}`;
        markEvent(flightLog, flightElapsed, `打卡 ${name}`);
        if (!store.stats.landmarks.includes(name)) {
          store.stats.landmarks.push(name);
          const total = store.stats.landmarks.length;
          guideSay(`打卡成功！${name}，已收集 ${total} 处地标，真棒！`, true);
          if (total % 3 === 0) {
            store.stars += 1;
            showAlert(`★ 收集 ${total} 处地标，奖励 1 颗星！`);
          }
          awardAchievements();
        } else {
          guideSay(`又飞过 ${name} 啦，继续探索吧`);
        }
      }
    }
    if (ms.phase === 'ready' && s.speed > c.vRotate * 0.5) {
      ms.phase = 'takeoff';
      guideSay('飞机加速啦！速度够了就轻轻向上拉动侧杆', true);
    }
    if (ms.phase === 'takeoff' && !s.onGround) {
      ms.phase = 'climb';
      guideSay('飞起来啦！按一下「起落架」把它收起来，去看看外面的世界！', true);
    }
    if (ms.phase === 'climb' && s.gear > 0.5) {
      ms.autoGearTimer += dt;
      if (ms.mode.id === 'L1' && s.autoAssist && ms.autoGearTimer > 8) {
        s.gear = 0;
        guideSay('我帮你收好起落架啦，飞机更轻快了', true);
      }
    } else if (ms.phase === 'climb') ms.autoGearTimer = 0;
    if (ms.phase === 'climb' && s.pos.y > 300) {
      ms.phase = 'cruise';
      guideSay('高度刚刚好！看看前方有没有金色的光环，飞过去看看吧', true);
    }
    if (ms.phase === 'cruise') setPhaseBanner('FREE FLIGHT · 自由探索');
    return;
  }

  // 空投 / 灭火任务目标
  if (ms.mission.kind === 'rescue' && !ms.delivered) {
    const dz = world.dropZone?.position;
    if (dz && s.pos.y < 240 && Math.hypot(s.pos.x - dz.x, s.pos.z - dz.z) < 100) {
      ms.delivered = true;
      world.dropZone.visible = false;
      guideSay('物资投送成功！现在跟着光环返航，安全降落吧', true);
      ms.rings.push(world.addRing(home.x, 210, home.z - 2760, 'approach'));
      ms.rings.push(world.addRing(home.x, 70, home.z - 1200, 'final'));
    }
  }

  // 阶段推进与语音引导
  if (ms.phase === 'ready') {
    setPhaseBanner('STANDBY · 准备起飞');
    if (s.speed > c.vRotate * 0.5) {
      ms.phase = 'takeoff';
      guideSay('飞机加速啦！速度够了就轻轻向上拉动侧杆', true);
    }
  } else if (ms.phase === 'takeoff') {
    setPhaseBanner('TAKEOFF · 起飞滑跑');
    // L1 容错：速度足够但孩子没拉杆时，自动温和抬轮
    if (ms.mode.id === 'L1' && s.autoAssist && s.onGround && s.speed > c.vRotate * 1.02) {
      ms.autoGearTimer += dt;
      if (ms.autoGearTimer > 1.6) {
        s.pitch = 0.14;
        guideSay('我帮你轻轻抬起机头，飞起来啦！', true);
      }
    }
    if (!s.onGround) {
      ms.phase = 'climb';
      ms.autoGearTimer = 0;
      guideSay('飞起来啦！按一下「起落架」把它收起来，跟着金色光环爬升', true);
    }
  } else if (ms.phase === 'climb') {
    setPhaseBanner('CLIMB · 爬升');
    if (s.gear > 0.5) {
      ms.autoGearTimer += dt;
      if (ms.mode.id === 'L1' && s.autoAssist && ms.autoGearTimer > 8) {
        s.gear = 0;
        guideSay('我帮你收好起落架啦，飞机更轻快了', true);
      }
    } else ms.autoGearTimer = 0;
    if (s.pos.y > 300) {
      ms.phase = 'cruise';
      guideSay('高度刚刚好！飞过前面的金色大光环吧', true);
    }
  } else if (ms.phase === 'cruise') {
    setPhaseBanner('CRUISE · 穿越航标');
    const next = currentTargetRing();
    if (next && next.userData.label === 'approach') {
      ms.phase = 'approach';
      if (s.gear < 0.5 || s.flaps < 0.3) {
        guideSay('准备降落：按「襟翼」放到 2 档，再按「起落架」放下轮子', true);
      } else {
        guideSay('很好，襟翼和起落架都准备好了，跟着光环对准跑道', true);
      }
    }
  } else if (ms.phase === 'approach') {
    setPhaseBanner('APPROACH · 对准跑道');
    if (s.gear < 0.5) showAlert('别忘了放下起落架哦', 1600);
    if (s.pos.y < 100 && s.speed < c.vApproach * 1.25) ms.phase = 'landing';
  } else if (ms.phase === 'landing') {
    setPhaseBanner('FLARE · 拉平接地');
  } else if (ms.phase === 'rollout') {
    setPhaseBanner('ROLLOUT · 滑跑减速');
    if (s.speed < 14 || flightElapsed - ms.touchdownTime > 14) {
      finishMission();
    }
  }

  // 失速告警
  if (s.stall && !s.onGround) {
    showAlert('速度太低啦，轻轻压低机头加油门', 1200);
  }
}

function onLanded(result) {
  const ms = missionState;
  if (!ms || ms.phase === 'rollout') return;

  // 跨城转场：只有降落在目的地机场才算完成任务
  if (ms.mission.kind === 'cross' && ms.destination) {
    const d = ms.destination;
    const dist = Math.hypot(flight.pos.x - d.x, flight.pos.z - d.z);
    if (dist > d.runwayLength * 0.9 + 600) {
      // 落错地方了：不算完成，让飞机停住并提示重新出发
      ms.phase = 'rollout';
      ms.touchdownTime = flightElapsed;
      ms.touchdownVS = result.impactVS ?? 0;
      ms.earnedStars = 0;
      ms.wrongLanding = true;
      guideSay(`这里不是${d.name}哦，我们要把飞机开到${d.name}去。等停稳了再重新出发吧！`, true);
      voice.chime('warn');
      return;
    }
  }

  ms.phase = 'rollout';
  ms.touchdownTime = flightElapsed;
  ms.touchdownVS = result.impactVS ?? 0;
  store.stats.landings += 1;
  if (!result.hard) store.stats.safeLandings += 1;
  const vs = ms.touchdownVS;
  let stars = 3;
  if (result.hard) stars = 1;
  else if (vs < -3.5) stars = 2;
  ms.earnedStars = stars;
  if (stars === 3) store.stats.perfect += 1;
  save(store);
  awardAchievements();
  const detail = result.hard
    ? '落地有点颠，多练一次就会更稳啦！'
    : stars === 3 ? '完美的平稳接地，你真是厉害的小机长！'
      : '安全落地！再试着更轻一点接地吧。';
  guideSay(detail, true);
  voice.chime(result.hard ? 'warn' : 'win');
}

/** 撞击 / 坠毁：爆炸、震屏、柔和语音安抚，1.8 秒后弹出重试面板 */
function triggerCrash() {
  if (crashed) return;
  crashed = true;
  markEvent(flightLog, flightElapsed, '发生碰撞');
  cockpit?.clearHeldInputs();
  store.stats.crashes += 1;
  save(store);
  const span = flight?.config?.wingspan || 36;
  explosion.trigger(flight.pos, span / 36);
  if (aircraft) aircraft.root.visible = false;
  lastSummary = logSummary(flightLog, { stars: 0, crashed: true });
  show('crash-flash', true);
  setTimeout(() => show('crash-flash', false), 350);
  setPhaseBanner('CRASH · 发生碰撞');
  voice.chime('warn');
  voice.say('哎呀，飞机撞到啦！别怕，我们再试一次吧', { force: true });
  setTimeout(() => {
    if (crashed) show('crash-modal', true);
  }, 1800);
}

function finishMission() {
  const ms = missionState;
  phase = 'result';
  voice.stop();

  // 跨城转场落错机场：不结算星星，直接引导重新出发
  if (ms.wrongLanding) {
    el('result-title').textContent = '这次降错地方啦';
    el('result-stars').textContent = '☆☆☆';
    el('result-detail').textContent =
      `我们要飞的是${ms.destination.name}。再试一次吧，飞机停稳后点「再来一次」重新出发。`;
    show('result', true);
    renderMenu();
    return;
  }

  let stars = ms.earnedStars || 2;
  if (ms.mission.kind === 'free') stars = Math.max(1, Math.min(3, Math.ceil((ms.explored || 0) / 4)));
  if (ms.mission.kind === 'rescue' && !ms.delivered) stars = 1;
  store.stars = store.stars + stars;
  save(store);
  el('result-title').textContent = stars === 3 ? '太棒了，完美降落！' : '飞行完成！';
  el('result-stars').textContent = '★'.repeat(stars) + '☆'.repeat(3 - stars);
  el('result-detail').textContent = `本次获得 ${stars} 颗星，累计 ${store.stars} 颗星。解锁更多机型和操作档位吧！`;
  lastSummary = logSummary(flightLog, { stars, crashed: false });
  el('result-summary').innerHTML =
    `<span>时长 ${Math.floor(lastSummary.duration / 60)}分${Math.round(lastSummary.duration % 60)}秒</span>` +
    `<span>最高 ${lastSummary.maxAlt} m</span>` +
    `<span>最快 ${lastSummary.maxSpeedKnots} kt</span>` +
    `<span>航程 ${lastSummary.distanceKm} km</span>`;
  show('result', true);
  renderMenu();
}

function backToMenu() {
  phase = 'menu';
  replay = null;
  show('replay-bar', false);
  crashed = false;
  explosion.clear();
  voice.stop();
  show('crash-modal', false);
  show('crash-flash', false);
  show('pause-modal', false);
  pauseReason = null;
  show('hud', false);
  show('result', false);
  show('menu', true);
  hangar.resume();
  hangar.active = true;
  hangar.resize();
  renderMenu();
}

/* ---------- 飞行回放与成绩卡导出 ---------- */
function startReplay() {
  if (!flightLog || flightLog.samples.length < 4) {
    showAlert('本次飞行太短，暂时没有回放哦');
    return;
  }
  const wasCrashed = crashed;
  show('result', false);
  show('crash-modal', false);
  show('replay-bar', true);
  phase = 'replay';
  cockpit?.clearHeldInputs();
  replay = { idx: 0, playing: true, speed: 1, wasCrashed };
  el('replay-toggle').textContent = '⏸ 暂停';
  el('replay-speed').textContent = '1×';
  if (aircraft && !wasCrashed) aircraft.root.visible = true;
}

function exitReplay() {
  if (!replay) return;
  const wasCrashed = replay.wasCrashed;
  replay = null;
  show('replay-bar', false);
  phase = 'result';
  crashed = wasCrashed;
  if (aircraft) aircraft.root.visible = !wasCrashed;
  show('crash-modal', wasCrashed);
  show('result', !wasCrashed);
}

function updateReplay(dt) {
  if (!replay || !flightLog) return;
  const arr = flightLog.samples;
  if (replay.playing) {
    replay.idx += dt * 4 * replay.speed;
    if (replay.idx >= arr.length - 1) {
      replay.idx = arr.length - 1;
      replay.playing = false;
      el('replay-toggle').textContent = '▶ 重播';
    }
  }
  const i = Math.min(arr.length - 2, Math.floor(replay.idx));
  const f = Math.max(0, Math.min(1, replay.idx - i));
  const a = arr[i], b = arr[i + 1];
  const L = (k) => a[k] + (b[k] - a[k]) * f;
  flight.pos.set(L(1), L(2), L(3));
  flight.yaw = L(4); flight.pitch = L(5); flight.roll = L(6);
  flight.speed = L(7); flight.throttle = L(8); flight.verticalSpeed = L(9);
  flight.onGround = flight.pos.y < world.groundHeight(flight.pos.x, flight.pos.z) + 3;
  if (aircraft) {
    aircraft.root.position.copy(flight.pos);
    aircraft.root.rotation.set(flight.pitch, flight.yaw, flight.roll, 'YXZ');
    updateAircraftVisuals(aircraft, flight, replay.idx / 4);
  }
  cockpit?.update();
  updateAdvancedHUD();
  updateCamera(dt);
  world.update(dt, flight.pos);
  const pct = (replay.idx / Math.max(1, arr.length - 1)) * 100;
  el('replay-fill').style.width = pct.toFixed(1) + '%';
  const t = L(0);
  el('replay-time').textContent =
    `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
}

function doExportCard() {
  if (lastSummary) exportReportPNG(lastSummary);
  else showAlert('完成一次飞行后就能导出成绩卡啦');
}
function doExportLog() {
  if (flightLog && flightLog.samples.length) {
    downloadText(`XiaoMao-飞行日志-${(lastSummary?.date || '').slice(0, 10)}.csv`, exportLogCSV(flightLog), 'text/csv;charset=utf-8');
  } else {
    showAlert('完成一次飞行后就能导出日志啦');
  }
}

/* ---------- 进阶仪表：燃油 / 超速 / 自动驾驶 / ILS ---------- */
function showAdvancedHUD(on) {
  store.advHud = !!on;
  save(store);
  el('adv-panel').classList.toggle('hidden', !store.advHud);
  el('adv-toggle').classList.toggle('active', store.advHud);
}

function updateAdvancedHUD() {
  if (!store.advHud || !flight) return;
  const fuel = Math.round((flight.fuel ?? 1) * 100);
  el('fuel-val').textContent = fuel + '%';
  const fill = el('fuel-fill');
  fill.style.width = fuel + '%';
  fill.classList.toggle('low', fuel < 20);
  const warn = [];
  if (flight.overspeed) warn.push('OVERSPEED · 超速');
  if (fuel < 18) warn.push('FUEL LOW · 燃油不足');
  if (flight.terrainWarn) warn.push('TERRAIN · 注意地形');
  el('adv-warn').textContent = warn.join('  ');

  const ap = flight.autopilot;
  if (ap) {
    el('ap-master').classList.toggle('active', ap.on);
    el('ap-hdg').classList.toggle('active', ap.on && ap.hdg);
    el('ap-alt').classList.toggle('active', ap.on && ap.alt);
    el('ap-spd').classList.toggle('active', ap.on && ap.spd);
    el('ap-targets').textContent = ap.on
      ? `HDG ${String(Math.round(ap.targetHdg)).padStart(3, '0')}° · ALT ${Math.round(ap.targetAlt)}m · ${Math.round(ap.targetSpd * 1.94384)}kt`
      : 'AP OFF · 全手动';
  }
  const ils = flight.ils;
  const panel = el('ils-panel');
  panel.classList.toggle('hidden', !ils?.active);
  if (ils?.active) {
    el('ils-dist').textContent = `${(ils.dist / 1000).toFixed(1)} km`;
    el('ils-loc').style.left = `${(50 + ils.loc * 44).toFixed(1)}%`;
    el('ils-gs').style.left = `${(50 + ils.gs * 44).toFixed(1)}%`;
  }
}

function toggleAP(axis) {
  if (!flight?.autopilot) return;
  const ap = flight.autopilot;
  if (axis === 'master') {
    ap.on = !ap.on;
    if (ap.on) {
      ap.targetHdg = Math.round(getHeadingDeg(flight.yaw)) % 360;
      ap.targetAlt = Math.max(120, Math.round(flight.pos.y / 100) * 100);
      ap.targetSpd = Math.max(55, Math.min(180, Math.round(flight.speed / 5) * 5));
      ap.hdg = ap.alt = ap.spd = true;
      voice.say('自动驾驶已接通，保持当前航向高度与速度', { force: true });
    } else {
      ap.hdg = ap.alt = ap.spd = false;
      voice.say('自动驾驶已断开', { force: true });
    }
  } else {
    if (!ap.on) { ap.on = true; ap.hdg = ap.alt = ap.spd = false; }
    ap[axis] = !ap[axis];
    if (ap[axis]) {
      if (axis === 'hdg') ap.targetHdg = Math.round(getHeadingDeg(flight.yaw)) % 360;
      if (axis === 'alt') ap.targetAlt = Math.max(120, Math.round(flight.pos.y / 100) * 100);
      if (axis === 'spd') ap.targetSpd = Math.max(55, Math.min(180, Math.round(flight.speed / 5) * 5));
    }
  }
  updateAdvancedHUD();
}

/* ---------- 家长锁与休息提醒 ---------- */
let parentQuestion = null;
let gearPressTimer = null;

function openParent() {
  const a = 3 + Math.floor(Math.random() * 8);
  const b = 2 + Math.floor(Math.random() * 9);
  parentQuestion = a + b;
  el('parent-question').textContent = `请回答：${a} + ${b} = ？`;
  el('parent-answer').value = '';
  el('parent-controls').classList.add('hidden');
  el('parent-ok').textContent = '确认';
  show('parent-modal', true);
  setTimeout(() => el('parent-answer').focus(), 100);
}

el('gear-btn').addEventListener('pointerdown', () => {
  gearPressTimer = setTimeout(openParent, 1600);
});
const cancelGear = () => clearTimeout(gearPressTimer);
el('gear-btn').addEventListener('pointerup', cancelGear);
el('gear-btn').addEventListener('pointerleave', cancelGear);
el('gear-btn').addEventListener('pointercancel', cancelGear);

el('parent-ok').onclick = () => {
  if (el('parent-controls').classList.contains('hidden')) {
    if (Number(el('parent-answer').value) === parentQuestion) {
      el('parent-question').textContent = '设置已解锁';
      el('parent-controls').classList.remove('hidden');
      el('setting-mode').value = store.mode;
      el('setting-rest').value = String(store.restMinutes);
      el('setting-volume').value = String(store.volume);
    } else {
      showAlert('答案不对哦，请再试一次');
      el('parent-answer').value = '';
    }
  } else {
    store.mode = el('setting-mode').value;
    store.restMinutes = Number(el('setting-rest').value);
    store.volume = Number(el('setting-volume').value);
    voice.volume = store.volume;
    save(store);
    if (flight && cockpit) {
      flight.mode = MODES[store.mode];
      cockpit.applyMode(flight.mode);
      if (missionState) missionState.mode = flight.mode;
    }
    show('parent-modal', false);
    renderMenu();
  }
};
el('parent-cancel').onclick = () => show('parent-modal', false);
el('parent-reset').onclick = () => {
  store.stars = 0;
  store.mode = 'L1';
  save(store);
  renderMenu();
  showAlert('进度已重置');
};

/* ---------- HUD 快捷条：视角 / 天气 / 时间 / 小地图 ---------- */
const WEATHER_ORDER = ['clear', 'partly', 'overcast', 'rain', 'snow', 'fog', 'storm'];
const HOUR_ORDER = [5, 8, 11, 14, 17, 19, 22, 3];

function refreshEnvChips() {
  const v = CAMERA_VIEWS.find(x => x.id === store.view) || CAMERA_VIEWS[0];
  el('view-chip-icon').textContent = v.icon;
  el('view-chip-name').textContent = v.name;
  const w = WEATHER_PRESETS[store.weather] || WEATHER_PRESETS.clear;
  el('weather-chip-icon').textContent = w.icon;
  el('weather-chip-name').textContent = w.name;
  el('hour-chip-icon').textContent = hourIcon(store.hour);
  el('hour-chip-name').textContent = hourLabel(store.hour);
  const mp = el('minimap-panel');
  if (minimap) el('minimap-caption').textContent = `${world.map.name} · ${minimap.zoom ? '近景' : '全图'}`;
}

function hourLabel(h) {
  if (h >= 22 || h < 5) return '深夜';
  if (h < 7) return '黎明';
  if (h < 11) return '上午';
  if (h < 15) return '正午';
  if (h < 19) return '黄昏';
  return '夜晚';
}

el('view-cycle').onclick = () => {
  const i = CAMERA_VIEWS.findIndex(x => x.id === store.view);
  const next = CAMERA_VIEWS[(i + 1) % CAMERA_VIEWS.length];
  selectView(next.id);
};
el('view-reset').onclick = () => camDir.resetLook();
el('weather-cycle').onclick = () => {
  const i = WEATHER_ORDER.indexOf(store.weather);
  selectWeather(WEATHER_ORDER[(i + 1) % WEATHER_ORDER.length]);
};
el('hour-cycle').onclick = () => {
  const i = HOUR_ORDER.indexOf(store.hour);
  selectHour(HOUR_ORDER[(i + 1) % HOUR_ORDER.length]);
};
el('minimap-toggle').onclick = () => {
  if (!minimap) return;
  minimap.toggleZoom();
  const panel = el('minimap-panel');
  panel.classList.toggle('hidden');
  refreshEnvChips();
};

/* ---------- 暂停菜单与成就墙 ---------- */
function pauseGame(reason = 'manual') {
  if (phase !== 'flying' || crashed) return;
  phase = 'paused';
  pauseReason = reason;
  voice.stop();
  cockpit?.clearHeldInputs();
  if (reason === 'manual') {
    const ap = world.map.airports[0];
    el('pause-info').textContent =
      `${world.map.name} · ${WEATHER_PRESETS[store.weather]?.name || ''} · ${hourLabel(store.hour)} · 海拔 ${Math.round(flight.pos.y)} m · 速度 ${Math.round(flight.speed * 3.6)} km/h`;
    show('pause-modal', true);
  }
}

function resumeGame() {
  if (phase !== 'paused') return;
  phase = 'flying';
  pauseReason = null;
  lastTime = performance.now();
  accumulator = 0;
  show('pause-modal', false);
  show('rest-modal', false);
}

el('pause-btn').onclick = () => pauseGame('manual');
el('pause-resume').onclick = () => resumeGame();
el('pause-restart').onclick = () => {
  show('pause-modal', false);
  phase = 'flying';
  pauseReason = null;
  startMission();
};
el('pause-home').onclick = () => {
  show('pause-modal', false);
  phase = 'flying';
  pauseReason = null;
  backToMenu();
};
el('badge-btn').onclick = () => { renderBadgeWall(); show('badge-modal', true); };
el('badge-close').onclick = () => show('badge-modal', false);
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!el('badge-modal').classList.contains('hidden')) { show('badge-modal', false); return; }
  if (phase === 'flying') pauseGame('manual');
  else if (phase === 'paused') resumeGame();
});

/* ---------- 滑动屏幕旋转视角 ----------
 * 飞行中在画面空白处滑动 = 转动观察视角（绕飞机环视 / 座舱转头 / 塔台扫视），
 * 双指捏合 = 拉近拉远，双击 = 视角复位。
 * 完全不影响驾驶杆操纵：驾驶杆是独立 DOM 控件，手势只绑定在 WebGL 画布上。
 */
{
  const cv = renderer.domElement;
  const pointers = new Map();
  let lastPinch = 0;
  let lastTap = 0;

  cv.addEventListener('pointerdown', (e) => {
    if (phase !== 'flying') return;
    try { cv.setPointerCapture(e.pointerId); } catch (_) { /* 合成事件可能无活跃指针 */ }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      lastPinch = Math.hypot(a.x - b.x, a.y - b.y);
    }
    // 双击复位视角
    const now = performance.now();
    if (pointers.size === 1 && now - lastTap < 320) {
      camDir.resetLook();
      lastTap = 0;
    } else if (pointers.size === 1) {
      lastTap = now;
    }
  });

  cv.addEventListener('pointermove', (e) => {
    const p = pointers.get(e.pointerId);
    if (!p || phase !== 'flying') return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (pointers.size === 1) {
      camDir.rotateBy(dx, dy);
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (lastPinch > 0 && d > 0) camDir.scaleBy(d / lastPinch);
      lastPinch = d;
    }
  });

  const endPointer = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) lastPinch = 0;
  };
  cv.addEventListener('pointerup', endPointer);
  cv.addEventListener('pointercancel', endPointer);
  cv.addEventListener('lostpointercapture', endPointer);
}

el('mute-btn').onclick = () => {
  voice.muted = !voice.muted;
  el('mute-btn').style.opacity = voice.muted ? '0.5' : '1';
  if (voice.muted) voice.stop();
};
el('home-btn').onclick = backToMenu;
el('start-btn').onclick = startMission;
el('retry-btn').onclick = startMission;
el('next-btn').onclick = backToMenu;
el('rest-ok').onclick = () => { flightElapsed = 0; resumeGame(); };
el('crash-retry').onclick = () => { show('crash-modal', false); startMission(); };
el('crash-home').onclick = backToMenu;
el('result-replay').onclick = startReplay;
el('crash-replay').onclick = startReplay;
el('result-card').onclick = doExportCard;
el('crash-card').onclick = doExportCard;
el('result-log').onclick = doExportLog;
el('replay-exit').onclick = exitReplay;
el('replay-toggle').onclick = () => {
  if (!replay) return;
  if (replay.idx >= flightLog.samples.length - 1) replay.idx = 0;
  replay.playing = !replay.playing;
  el('replay-toggle').textContent = replay.playing ? '⏸ 暂停' : '▶ 播放';
};
el('replay-speed').onclick = () => {
  if (!replay) return;
  replay.speed = replay.speed === 1 ? 2 : replay.speed === 2 ? 4 : 1;
  el('replay-speed').textContent = `${replay.speed}×`;
};
el('adv-toggle').onclick = () => showAdvancedHUD(!store.advHud);
el('ap-master').onclick = () => toggleAP('master');
el('ap-hdg').onclick = () => toggleAP('hdg');
el('ap-alt').onclick = () => toggleAP('alt');
el('ap-spd').onclick = () => toggleAP('spd');

/* ---------- 手机竖屏：提示旋转横屏并暂停渲染 ---------- */
const portraitPhone = () => window.matchMedia('(orientation: portrait) and (max-width: 600px)').matches;
let wasPortrait = false;
function checkOrientation() {
  const p = portraitPhone();
  if (p && !wasPortrait) {
    cockpit?.clearHeldInputs();
    if (phase === 'flying') { phase = 'paused'; voice.stop(); }
    show('pause-modal', false);
    hangar.suspend();
  } else if (!p && wasPortrait) {
    if (phase === 'menu') hangar.resume();
  }
  wasPortrait = p;
  return p;
}

/** 主界面按 1220px 设计稿等比例缩放，适配平板与手机横屏，避免卡片挤压重叠 */
function updateMenuScale() {
  const vw = window.innerWidth;
  const s = Math.min(1, Math.max(0.42, (vw - 16) / 1220));
  document.documentElement.style.setProperty('--menu-scale', s.toFixed(4));
}

// 横竖屏切换后视口尺寸可能延迟更新，补两次重算保证缩放与机库取景正确
window.addEventListener('orientationchange', () => {
  const refresh = () => { updateMenuScale(); hangar.resize(); };
  setTimeout(refresh, 60);
  setTimeout(refresh, 320);
});

window.addEventListener('resize', () => {
  updateMenuScale();
  checkOrientation();
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(adaptiveRes.current);
  renderer.setSize(window.innerWidth, window.innerHeight);
  hangar.resize();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    voice.stop();
    // 切后台自动暂停：避免 iOS 回收 WebGL 或返回时物理时间大跳变
    if (phase === 'flying') pauseGame('manual');
  }
});

// WebGL 上下文丢失（iOS 内存吃紧时）→ 降分辨率并提示，尽量保住会话
renderer.domElement.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  showAlert('图形内存紧张，已自动降低画质，请稍候…', 4000);
  adaptiveRes.current = Math.max(0.6, adaptiveRes.current - 0.25);
  renderer.setPixelRatio(adaptiveRes.current);
  renderer.setSize(window.innerWidth, window.innerHeight);
});

/* ---------- 相机 ---------- */
function updateCamera(dt) {
  if (!flight) return;

  // 自由相机覆盖（调试用）：忽略视角系统，锁定到指定机位
  if (camOverride) {
    camera.position.set(camOverride.x, camOverride.y, camOverride.z);
    camera.lookAt(camOverride.tx, camOverride.ty, camOverride.tz);
    return;
  }

  // 塔台机位：取母港塔台位置
  const tower = towerPosition();
  camDir.update(dt, flight, aircraft, { towerPos: tower, groundHeight: (x, z) => world.groundHeight(x, z) });

  // 座舱视角下隐藏飞机模型（否则会看到机壳内部）
  if (aircraft) {
    const hide = camDir.view.hidePlane;
    if (aircraft.root.visible === hide) aircraft.root.visible = !hide;
  }
  // 有手动滑动偏移时显示「回正」按钮
  const resetBtn = el('view-reset');
  const moved = Math.abs(camDir.lookYaw) > 0.02 || Math.abs(camDir.lookPitch) > 0.02 || Math.abs(camDir.zoom - 1) > 0.02;
  if (resetBtn.classList.contains('hidden') === moved) resetBtn.classList.toggle('hidden', !moved);
}

/** 母港塔台顶端的世界坐标 */
const _towerV = new THREE.Vector3();
function towerPosition() {
  const ap = world?.map?.airports?.[0];
  if (!ap) return _towerV.set(0, 70, 0);
  // 与 world.js 中塔台的相对位置一致：跑道右侧偏后
  const h = ap.heading || 0;
  const off = ap.runwayWidth / 2 + 58;
  _towerV.set(
    ap.x + Math.cos(h) * off,
    ap.elevation + 72,
    ap.z - Math.sin(h) * off + 90
  );
  return _towerV;
}

/* ---------- 自适应分辨率：帧率优先，避免 iPad 高 DPI 下掉帧 ---------- */
function updateAdaptiveResolution(dt) {
  const d = adaptiveRes;
  if (!d.enabled) return;
  if (d.cool > 0) { d.cool = Math.max(0, d.cool - dt); return; }
  d.acc += dt;
  d.frames++;
  if (d.acc < 1.0) return;
  const fps = d.frames / d.acc;
  d.acc = 0;
  d.frames = 0;
  let next = d.current;
  if (fps < 48) next = Math.max(d.min, d.current - 0.2);
  else if (fps > 57 && d.current < d.max) next = Math.min(d.max, d.current + 0.1);
  if (Math.abs(next - d.current) > 0.001) {
    d.current = next;
    d.cool = 3.0;
    renderer.setPixelRatio(next);
    renderer.setSize(window.innerWidth, window.innerHeight);
    hangar.resize();
  }
}

/* ---------- 主循环 ---------- */
let minimapTick = 0;

function tick(now) {
  requestAnimationFrame(tick);
  if (portraitPhone()) return; // 竖屏提示旋转，暂停渲染
  const dt = Math.min((now - lastTime) / 1000, 0.05);
  lastTime = now;

  if (phase === 'flying' && flight) {
    flightElapsed += dt;
    if (store.restMinutes > 0 && flightElapsed > store.restMinutes * 60) {
      pauseGame('rest');
      voice.say('小飞机飞了好久啦，休息一下眼睛吧', { force: true });
      show('rest-modal', true);
    }
    accumulator += dt;
    const step = 1 / 120;
    let guard = 0;
    while (accumulator >= step && guard++ < 8 && !crashed) {
      const guide = { phase: missionState?.phase, target: missionState?.guideTarget };
      const res = stepFlight(flight, flight.mode, step, guide);
      if (res.crash) { triggerCrash(); break; }
      if (res.landed) onLanded(res);
      accumulator -= step;
    }
    if (!crashed) {
      if (!flight.onGround) {
        store.stats.distanceKm += flight.speed * dt / 1000;
        if (flight.pos.y > store.stats.maxAlt) store.stats.maxAlt = flight.pos.y;
      }
      if (Math.floor(flightElapsed * 2) !== Math.floor((flightElapsed - dt) * 2)) {
        recordVisit();
        awardAchievements();
      }
      updateMission(dt);
      sampleFlight(flightLog, flightElapsed, flight);
      const mp = missionState?.phase;
      if (mp && mp !== flightLog.lastPhase) {
        flightLog.lastPhase = mp;
        const labels = {
          takeoff: '开始滑跑', climb: '离地爬升', cruise: '进入巡航',
          approach: '开始进近', landing: '最终进近', rollout: '接地滑跑'
        };
        if (labels[mp]) markEvent(flightLog, flightElapsed, labels[mp]);
      }
      if (aircraft) {
        aircraft.root.position.copy(flight.pos);
        aircraft.root.rotation.set(flight.pitch, flight.yaw, flight.roll, 'YXZ');
        updateAircraftVisuals(aircraft, flight, now / 1000);
      }
      cockpit.update();
      updateAdvancedHUD();
    }
    updateCamera(dt);
    world.update(dt, flight.pos);
    // 小地图：每 3 帧刷新一次即可（地图不随帧率抖动）
    if (minimap && !el('minimap-panel').classList.contains('hidden')) {
      minimapTick = (minimapTick + 1) % 3;
      if (minimapTick === 0) minimap.draw(flight, missionState?.rings || []);
    }
  } else if (phase === 'replay' && flight) {
    updateReplay(dt);
  } else if (phase === 'paused' && flight) {
    // 暂停：冻结物理、计时、天气粒子与相机，只保留画面渲染
  } else if (aircraft) {
    updateCamera(dt);
    world.update(dt, aircraft.root.position);
  } else {
    // 菜单背景：机场上空缓慢巡航，展示真实世界画面
    const t = now / 1000;
    const ap = world.map.airports[0];
    camera.position.set(
      ap.x + 120 + Math.sin(t * 0.07) * 130,
      ap.elevation + 78,
      ap.z + 1250 + Math.cos(t * 0.05) * 180
    );
    camera.lookAt(ap.x, ap.elevation + 26, ap.z + 520);
    camera.fov = 58;
    camera.updateProjectionMatrix();
    world.update(dt, camera.position);
  }

  if (hangar.active) hangar.update(dt);
  // 爆炸粒子与相机震动
  const shake = explosion.update(dt);
  if (shake > 0) {
    const amp = shake * shake * 1.6;
    camera.position.x += (Math.random() - 0.5) * amp;
    camera.position.y += (Math.random() - 0.5) * amp;
    camera.position.z += (Math.random() - 0.5) * amp;
  }
  updateAdaptiveResolution(dt);
  renderer.render(scene, camera);
}

/* ---------- 启动 ---------- */
// 后台标签页 rAF 会被浏览器冻结，加超时兜底避免初始化卡在「正在唤醒」
const nextFrame = () => new Promise(r => {
  let done = false;
  const finish = () => { if (!done) { done = true; r(); } };
  requestAnimationFrame(() => setTimeout(finish, 30));
  setTimeout(finish, 120);
});

async function init() {
  // 资源离线缓存：首次加载后写入 Cache Storage，刷新页面无需重下模型与贴图
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  }
  updateMenuScale();
  const qKey = applyQualityTier(store.quality);
  adaptiveRes.max = QUALITY_PRESET.maxDpr;
  adaptiveRes.current = Math.min(window.devicePixelRatio || 1, adaptiveRes.max);
  renderer.setPixelRatio(adaptiveRes.current);
  renderer.shadowMap.enabled = qKey !== 'low';
  setLoading(6, '正在唤醒 XiaoMao 机场…');
  await nextFrame();
  bumpLoading(14);
  setLoadingText('正在生成地形与山脉…');
  await nextFrame();
  // 先建世界（地图档案决定地形、机场、天气、时刻）
  buildWorld(store.map);
  bumpLoading(34);
  setLoadingText('正在铺设跑道、城市与彩蛋…');
  await nextFrame();
  renderMenu();
  refreshEnvChips();
  const p = PLANES.find(x => x.id === store.plane) || PLANES[0];
  updateSpecs(p);
  bumpLoading(52);
  setLoadingText('正在加载 3D 飞机模型…');
  await nextFrame();
  hangar.active = true;
  hangar.resize();
  hangar.setLivery(store.livery);
  await Promise.all([
    hangar.showModel(p.model, p),
    hangar.envReady,
    worldReady()
  ]);
  bumpLoading(96);
  setLoading(100, '准备就绪，欢迎小机长！');
  await nextFrame();
  show('loading', false);
  checkOrientation();
  requestAnimationFrame(tick);
}

window.addEventListener('pointerdown', () => voice.unlock(), { once: true });

// 调试探针（本地测试用）——仅在开发模式暴露，生产构建自动剔除
if (__DEV_DEBUG__) {
// 调试探针（本地测试用）
window.__flightState = () => flight;
window.__setFlight = (x, y, z, speed = 120) => {
  if (!flight) return 'no flight';
  flight.pos.set(x, y, z);
  flight.speed = speed;
  flight.onGround = false;
  flight.flightPathAngle = 0;
  flight.pitch = 0;
  flight.vel.set(0, 0, -speed);
  return 'ok';
};
window.__flightDebug = () => flight ? {
  phase: missionState?.phase,
  onGround: flight.onGround,
  speed: +flight.speed.toFixed(1),
  kt: Math.round(flight.speed * 1.94384),
  alt: +flight.pos.y.toFixed(1),
  vs: +flight.verticalSpeed.toFixed(2),
  pitch: +flight.pitch.toFixed(3),
  roll: +flight.roll.toFixed(3),
  alpha: +flight.alpha.toFixed(3),
  gamma: +flight.flightPathAngle.toFixed(3),
  stall: flight.stall,
  stallMargin: +flight.stallMargin.toFixed(2),
  throttle: +flight.throttle.toFixed(2),
  gear: flight.gear,
  flaps: flight.flaps
} : null;

// 调试：渲染统计（draw call / 三角面数，与 GPU 无关，用于评估 iPad 负载）
window.__renderDebug = () => ({
  drawCalls: renderer.info.render.calls,
  triangles: renderer.info.render.triangles,
  geometries: renderer.info.memory.geometries,
  textures: renderer.info.memory.textures,
  programs: renderer.info.programs ? renderer.info.programs.length : 0,
  pixelRatio: renderer.getPixelRatio(),
  adaptiveRes: adaptiveRes.enabled,
  size: renderer.getSize(new THREE.Vector2()).toArray()
});

// 调试：按对象统计三角面数，找出画面负载的大头
window.__triDebug = () => {
  const rows = [];
  scene.traverse(o => {
    if (!o.isMesh && !o.isInstancedMesh) return;
    const g = o.geometry;
    if (!g || !g.attributes.position) return;
    const tris = (g.index ? g.index.count : g.attributes.position.count) / 3;
    const count = o.isInstancedMesh ? o.count : 1;
    rows.push({
      name: o.name || g.type,
      geo: g.type,
      inst: count,
      trisEach: Math.round(tris),
      total: Math.round(tris * count)
    });
  });
  rows.sort((a, b) => b.total - a.total);
  return rows.slice(0, 14);
};

// 调试：阴影开关（用于定位地面条纹伪影来源）
window.__setShadow = (on) => {
  renderer.shadowMap.enabled = !!on;
  scene.traverse(o => { if (o.isMesh) o.material.needsUpdate = true; });
  return !!on;
};

// 调试：地面贴图开关
window.__setGroundMap = (on) => {
  if (world.ground && world.ground.material.map) world.ground.material.map = on ? world.ground.userData.map : null;
  if (world.ground) world.ground.material.needsUpdate = true;
  return !!on;
};

// 调试：地形高度采样（检查跑道是否被地形埋没）
window.__terrainDebug = (pts) => pts.map(([x, z]) => ({ x, z, h: +worldTerrainHeight(x, z).toFixed(1) }));

// 调试：自由相机机位（本地测试用）
window.__setCam = (x, y, z, tx = 0, ty = 20, tz = 0) => {
  camOverride = { x, y, z, tx, ty, tz };
  return 'ok';
};
window.__clearCam = () => { camOverride = null; return 'ok'; };
window.__triggerCrash = () => { triggerCrash(); return 'boom'; };

// 调试：手动视角偏移状态（验证滑动旋转）
window.__camDebug = () => ({
  view: camDir.viewId,
  lookYaw: +camDir.lookYaw.toFixed(3),
  lookPitch: +camDir.lookPitch.toFixed(3),
  zoom: +camDir.zoom.toFixed(3),
  camPos: camera.position.toArray().map(v => +v.toFixed(1)),
  camDir: camera.getWorldDirection(new THREE.Vector3()).toArray().map(v => +v.toFixed(3)),
  ground: +(world?.groundHeight(camera.position.x, camera.position.z) ?? 0).toFixed(1),
  clearance: +(camera.position.y - (world?.groundHeight(camera.position.x, camera.position.z) ?? 0)).toFixed(1),
  resetVisible: !el('view-reset').classList.contains('hidden')
});

// 调试：实时飞行状态（定位开局轨迹偏移）
window.__flightDebug = () => flight ? ({
  pos: flight.pos.toArray().map(v => +v.toFixed(1)),
  vel: flight.vel.toArray().map(v => +v.toFixed(1)),
  yaw: +flight.yaw.toFixed(4),
  pitch: +flight.pitch.toFixed(4),
  roll: +flight.roll.toFixed(4),
  speed: +flight.speed.toFixed(1),
  onGround: flight.onGround,
  wind: flight.wind.toArray().map(v => +v.toFixed(2)),
  inputs: [flight.pitchInput, flight.rollInput, flight.yawInput],
  mode: flight.mode?.id,
  throttle: +flight.throttle.toFixed(2),
  brakes: !!flight.brakes,
  reverse: !!flight.reverse,
  manualThrottle: !!flight.manualThrottle,
  autoAssist: !!flight.autoAssist,
  groundY: +(flight.groundY || 0).toFixed(1)
}) : null;

// 调试：世界场景对象统计（本地测试用）
window.__worldDebug = () => {
  const counts = {};
  const im = [];
  scene.traverse(o => {
    if (o.isInstancedMesh) im.push({ geo: o.geometry.type, count: o.count });
    if (o.isMesh || o.isGroup) counts[o.type] = (counts[o.type] || 0) + 1;
  });
  return { counts, instanced: im, children: scene.children.length };
};

// 调试：返回前若干个林子中心（用于快速定位森林区域截图验证）
window.__groveDebug = (n = 10) => (world.groveSeeds || []).slice(0, n).map(g => ({
  x: Math.round(g.x), z: Math.round(g.z), r: Math.round(g.r), fd: +g.fd.toFixed(2)
}));

// 调试：飞机模型实际尺寸与相机距离
window.__modelDebug = () => {
  if (!aircraft) return 'no aircraft';
  const box = new THREE.Box3().setFromObject(aircraft.root);
  const size = box.getSize(new THREE.Vector3());
  return {
    modelSize: { x: +size.x.toFixed(1), y: +size.y.toFixed(1), z: +size.z.toFixed(1) },
    planePos: { x: +flight.pos.x.toFixed(1), y: +flight.pos.y.toFixed(1), z: +flight.pos.z.toFixed(1) },
    camPos: { x: +camera.position.x.toFixed(1), y: +camera.position.y.toFixed(1), z: +camera.position.z.toFixed(1) },
    dist: +camera.position.distanceTo(flight.pos).toFixed(1),
    visible: aircraft.root.visible,
    wingspan: flight.config.wingspan
  };
};
}

init();

// 调试：验证渲染网格与物理高度函数是否严格同源（射线命中 vs groundHeight）
window.__rayCheck = (pts) => {
  const ray = new THREE.Raycaster();
  return pts.map(([x, z]) => {
    ray.set(new THREE.Vector3(x, 4000, z), new THREE.Vector3(0, -1, 0));
    const hit = ray.intersectObject(world.ground, false)[0];
    return {
      x, z,
      meshY: hit ? +hit.point.y.toFixed(2) : null,
      fnY: +world.groundHeight(x, z).toFixed(2)
    };
  });
};

// 调试：验证渲染网格与物理高度函数是否严格同源（射线命中 vs groundHeight）
window.__rayCheck = (pts) => {
  const ray = new THREE.Raycaster();
  return pts.map(([x, z]) => {
    ray.set(new THREE.Vector3(x, 4000, z), new THREE.Vector3(0, -1, 0));
    const hit = ray.intersectObject(world.ground, false)[0];
    return {
      x, z,
      meshY: hit ? +hit.point.y.toFixed(2) : null,
      fnY: +world.groundHeight(x, z).toFixed(2)
    };
  });
};
