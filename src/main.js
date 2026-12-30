import * as THREE from 'three';
import { PLANES, PLANE_CATEGORIES, planeCategory, MODES, MISSIONS, ENEMY_LEVELS, AMMO_MODES, canFlatLand, aircraftLoadout, ammoLoadout, RACE_CARS, ALL_VEHICLES, getVehicleById } from './config.js';
import { SupplySystem } from './supply.js';
import { RefuelSystem } from './refuel.js';
import { EnemySystem } from './enemy.js';
import { MAPS, getMap } from './maps.js';
import { World, worldTerrainHeight, worldReady, WEATHER_PRESETS } from './world.js';
import { CameraDirector, CAMERA_VIEWS } from './camera.js';
import { Minimap } from './minimap.js';
import { createAircraft, updateAircraftVisuals, LIVERIES, applyLivery } from './aircraft.js';
import { BADGES, createStats, normalizeStats, checkAchievements } from './achievements.js';
import { createFlightState, stepFlight, activateBoost, getHeadingDeg, toKnots } from './physics.js';
import { VEHICLES } from './config.js';
import { Cockpit } from './cockpit.js';
import { VoiceGuide } from './voice.js';
import { VOICE_CLIPS } from './voice-clips.js';
import { audioCache } from './audio-cache.js';
import { SoundEngine } from './audio.js';
import { Hangar } from './hangar.js';
import { Explosion } from './explosion.js';
import { MissileSystem, LOCK_RANGE, LOCK_COS, GUN_RANGE, GUN_COS } from './missiles.js';
import { NavController, listRunways, getRunwayInfo, nearestRunway } from './nav.js';
import { GroundMode } from './ground.js';
import { TRACKS, RaceTrack, RaceController, loadRaceCarModel } from './race.js';
import { buildKartMesh } from './kart-mesh.js';
import { RaceHUD } from './race-hud.js';
import { ParachuteMode } from './parachute.js';
import { GyroController } from './gyro.js';
import { isStandalonePwa, measureVisibleViewport } from './viewport-metrics.js';
import { WaterDropFX } from './water-fx.js';
import { AirdropSystem } from './airdrop.js';
import { FlightChecklist } from './checklist.js';
import { drawTrackMap } from './track-map.js';
import { QUALITY_PRESET, QUALITY_TIERS, applyQualityTier, IS_PHONE } from './device.js';
import { applyTargetDamage } from './damage.js';
import { PlayerDamageSystem, PLAYER_STAGE_LABELS } from './player-damage.js';
import { CockpitAlertSystem } from './alerts.js';
import { createFlightLog, sampleFlight, markEvent, logSummary, exportLogCSV, exportReportPNG, downloadText } from './flightlog.js';
import { NetSession, makeRoomCode, inviteUrl, normalizeRoomCode } from './net.js';
import { MultiplayerSession } from './multiplayer.js';
import {
  GROWTH_TIERS, GROWTH_ITEMS, growthActive, tierForPoints, nextTier,
  isUnlocked, unlockedKeys, sanitizeSelection, awardPoints, redeemItem
} from './growth.js';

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
  cool: 0,
  baseCull: QUALITY_PRESET.cull,
  baseTrafficVis: QUALITY_PRESET.trafficVis
};
renderer.setPixelRatio(adaptiveRes.current);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.localClippingEnabled = true;
app.appendChild(renderer.domElement);

const scene = new THREE.Scene();
// 补给 / 加油期间的青色护盾（视觉提示无敌状态）
const refuelShield = new THREE.Mesh(
  new THREE.SphereGeometry(24, 16, 12),
  new THREE.MeshBasicMaterial({
    color: '#4fe3ff', transparent: true, opacity: 0.2,
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
  })
);
refuelShield.visible = false;
scene.add(refuelShield);
// 远裁剪面必须大于世界边长（64km），否则远处地形会被裁掉
const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.6, 120000);
// 相机加入场景图，使挂载在相机上的 3D 航线指引箭头能被渲染
scene.add(camera);
const voice = new VoiceGuide();
const sfx = new SoundEngine(() => voice.audioCtx);
voice.attachSfx(sfx);
const cockpitAlerts = new CockpitAlertSystem({
  voice, sfx,
  hudEl: document.getElementById('cockpit-alert'),
  getAirports: () => world?.map?.airports || [],
  getLandingSpot: () => landingSpot
});
const checklist = new FlightChecklist(document.getElementById('checklist-panel'), {
  onToast: (text) => showAlert(text, 2200)
});
const hangar = new Hangar(document.getElementById('hangar-canvas'));
const camDir = new CameraDirector(camera);
let minimap = null;
let world = null;
let raceTrack = null, race = null, raceHud = null, raceCar = null;

const store = Object.assign({
  stars: 0,
  mode: 'L1',
  plane: PLANES[0].id,
  planeCat: 'all',        // 首页机型分类筛选
  voiceId: 'kokoro-xiaoxiao', // 语音播报音色（默认 Kokoro 亲切女声）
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
  startMode: 'plane',     // 'plane' | 'vehicle' | 'race'：首页直接选汽车/赛车时从驾驶座开局
  vehicle: VEHICLES[0].id,
  vehicleCat: 'all',      // 首页车辆分类：all | ground | race
  raceMode: 'time-trial', // 赛车玩法：time-trial 3 圈计时赛 | free 自由试驾
  raceTrack: 'xm-loop',   // 赛道：xm-loop 环道 | xm-hairpin 十一城·4 连短促发夹 + 2 条近道
  controlMode: 'stick',   // 'stick' | 'gyro'：地面驾驶操控方式
  gyroFlipX: false,       // 陀螺仪左右反向兜底开关（特殊机型方向上报异常时手动纠正）
  showEnglishCall: false, // 座舱告警英文呼号字幕开关（默认关，仅语音三连播）
  enemyEnabled: false,    // 敌军演习开关：开启后有敌机/敌兵进攻，并配僚机护航
  enemyLevel: 'normal',   // 敌军难度：easy / normal / hard
  ammoMode: 'easy',       // 弹药难度：easy 无限 / normal 空中密集补给 / hard 仅机场补给
  achievements: [],       // 已解锁成就
  stats: createStats(),   // 飞行统计（成就依据）
  unlockAll: false,       // 家长控制：全解锁（默认关闭）
  growthEnabled: false,   // 家长控制：成长加分机制（默认关闭）
  parentGateMode: 'math', // 家长门禁强度：math / hold / custom
  parentCustomQuestion: '',
  parentCustomAnswer: '',
  points: 0,              // 当前可用成长积分（家长手动加分）
  totalPoints: 0,         // 累计成长积分（决定成长阶段）
  unlocked: [],           // 家长用积分兑换的条目 key
  pointLog: []            // 家长加分记录
}, loadSave());
store.stats = normalizeStats(store.stats);
if (!Array.isArray(store.achievements)) store.achievements = [];
if (!Array.isArray(store.unlocked)) store.unlocked = [];
if (!Array.isArray(store.pointLog)) store.pointLog = [];
if (!AMMO_MODES[store.ammoMode]) store.ammoMode = 'easy';
if (!PLANE_CATEGORIES.some(c => c.id === store.planeCat)) store.planeCat = 'all';
voice.volume = store.volume;
voice.setVoice(store.voiceId);
voice.prime(); // 与 3D 资源并行静默预热首页核心短句，首次点击播报零等待
sfx.setVolume(store.volume);
cockpitAlerts.setShowEnglish(!!store.showEnglishCall);
(() => {
  const enSub = document.getElementById('setting-en-sub');
  if (!enSub) return;
  enSub.checked = !!store.showEnglishCall;
  enSub.addEventListener('change', () => {
    store.showEnglishCall = !!enSub.checked;
    cockpitAlerts.setShowEnglish(store.showEnglishCall);
    save(store);
    sfx.cue('ui');
  });
})();

/** 首页点击播报：只播单条已录 Kokoro 短句（无动态拼接延迟）；未适配的文案改用点击音效，不再播通用兜底语音 */
const MENU_SPOKEN_FALLBACK = null;
function menuSay(text) {
  if (!text || phase !== 'menu') return;
  voice.unlock();
  const map = VOICE_CLIPS[voice.voiceId] || VOICE_CLIPS['kokoro-xiaoxiao'];
  const raw = String(text).trim();
  const spoken = map[raw]
    ? raw
    : ([`已选择${raw}`, `已切换到${raw}`, `已打开${raw}页面`].find(k => map[k]) || MENU_SPOKEN_FALLBACK);
  window.__lastMenuSpoken = spoken;
  if (spoken) voice.say(spoken, { force: true, priority: true });
  else sfx.cue('ui');
}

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
let flightStats = null;   // 本次飞行统计（击落/航标/维修/受击等，用于结算评级）

/** 重置单次飞行统计 */
function resetFlightStats() {
  flightStats = {
    kills: 0, hits: 0, rings: 0, landmarks: 0, repairs: 0,
    damageTaken: 0, flares: 0, hardLandings: 0, landings: 0, emergencyLandings: 0, training: 0
  };
}

/** 计算综合飞行评级（S/A/B/C/D）与评分明细，便于结算页透明展示着陆星级的影响 */
function gradeFlight(summary, crashed = false) {
  const st = flightStats || resetFlightStats();
  const r1 = v => Math.round(v * 10) / 10;
  if (crashed) {
    const kb = Math.min(14, (st.kills || 0) * 3);
    return { grade: 'D', score: Math.min(34, 20 + kb), breakdown: [['坠毁基础分', 20], ['击落记录', kb]] };
  }
  const parts = [['基础分', 46]];
  const add = (label, val) => { const v = r1(val); parts.push([label, v]); return v; };
  let score = 46;
  score += add('飞行时长（上限 18）', Math.min(18, (summary.duration / 60) * 2.4));
  score += add('击落记录（上限 16）', Math.min(16, (st.kills || 0) * 4));
  score += add('航标通过（上限 8）', Math.min(8, (st.rings || 0) * 2.5));
  score += add('地标打卡（上限 8）', Math.min(8, (st.landmarks || 0) * 2));
  score += add('飞行航程（上限 8）', Math.min(8, summary.distanceKm * 0.5));
  if (st.training > 0) score += add(`训练场得分（${st.training}分）`, Math.min(12, st.training * 0.12));
  score += add('机体受创', -(st.damageTaken || 0) * 6);
  score += add('重着陆扣分', -(st.hardLandings || 0) * 10);
  if (summary.stars >= 3) score += add('着陆三星奖励', 10);
  if (!st.damageTaken && st.landings > 0) score += add('无伤完好降落', 6);
  score = Math.max(0, Math.min(100, Math.round(score)));
  const grade = score >= 90 ? 'S' : score >= 75 ? 'A' : score >= 55 ? 'B' : score >= 35 ? 'C' : 'D';
  return { grade, score, breakdown: parts };
}

/** 渲染结算统计与综合飞行评级（着陆星级单独计入总分，口径与「着陆星级」区分） */
function renderResultStats(summary, crashed = false) {
  const st = flightStats || resetFlightStats();
  const g = gradeFlight(summary, crashed);
  const gradeEl = el('result-grade');
  if (gradeEl) {
    gradeEl.textContent = g.grade;
    gradeEl.className = `result-grade grade-${g.grade}`;
  }
  const title = el('result-grade-title');
  if (title) title.textContent = crashed ? '任务中断 · 综合飞行评级 D' : `综合飞行评级 · ${g.grade}`;
  const scoreEl = el('result-grade-score');
  const verdict = ['S', 'A'].includes(g.grade) ? '表现优异' : ['B', 'C'].includes(g.grade) ? '稳步提升' : '继续练习';
  const starPart = crashed ? '' : ` · 着陆 ${summary.stars || 0}★ 已计入`;
  if (scoreEl) scoreEl.textContent = `综合评分 ${g.score} / 100 · ${verdict}${starPart}`;
  const bd = el('result-breakdown');
  if (bd) {
    bd.innerHTML = `<summary>评分明细 · 着陆星级 ${crashed ? 0 : (summary.stars || 0)}★ 已计入</summary>` +
      `<div class="rb-list">${g.breakdown.map(([k, v]) =>
        `<span><b class="${v >= 0 ? 'plus' : 'minus'}">${v >= 0 ? '+' : ''}${v}</b>${k}</span>`).join('')}</div>`;
  }
  drawTrackMap(el('track-canvas'), flightLog);
  const mins = Math.floor(summary.duration / 60), secs = Math.round(summary.duration % 60);
  const dur = mins > 0 ? `${mins}分${secs}秒` : `${secs}秒`;
  const items = [
    ['飞行时长', dur],
    ['击落记录', `${st.kills || 0} 架`],
    ['飞行航程', `${summary.distanceKm} 公里`],
    ['最高高度', `${summary.maxAlt} 米`],
    ['最高空速', `${summary.maxSpeedKnots} 节`],
    ['航标 / 地标', `${st.rings || 0} / ${st.landmarks || 0}`],
    ['机体维修', `${st.repairs || 0} 次`],
    ['受击次数', `${st.damageTaken || 0} 次`],
    ['干扰弹', `${st.flares || 0} 次`]
  ];
  if ((st.training || 0) > 0) items.push(['训练得分', `${st.training} 分`]);
  const host = el('result-stats');
  if (host) host.innerHTML = items.map(([label, val]) =>
    `<div class="result-stat"><b>${val}</b><span>${label}</span></div>`).join('');
  return { ...summary, grade: g.grade, score: g.score, stats: { ...st } };
}
const explosion = new Explosion(scene);
let missiles = null;      // 战斗机导弹系统
let supply = null;        // 弹药 / 燃油 / 维修补给点系统
let playerDamage = null;  // 本机多阶段战损（冒烟 → 着火迫降 → 爆炸）
let lastSupplySig = '';   // 联机动态点同步去重，避免每帧重建对象
let refuel = null;        // 空中加油机系统
let nav = null;           // 自动导航 / 掉头 / 降落
let waterFx = null;       // 森林灭火洒水粒子
let airdrop = null;       // 空投救援物资包动画
let ground = null;        // 地面人物步行与车辆驾驶
let chute = null;         // 飞行中途跳伞模式
let clearMoveKeys = () => {}; // 切换飞行/地面时清空摇杆键盘按住状态
let enemy = null;         // 敌军演习系统（EnemySystem）
let enemyHudSig = '';     // 敌军 HUD 上次渲染特征，避免每帧重排 DOM
let enemyArrowSig = '';   // 敌机方位箭头节点集合特征，避免每帧重建 DOM
let enemyArrowsTick = 0;  // 敌机箭头 DOM 位更新限流：每 3 帧一次
const _arrowCamDir = new THREE.Vector3();
let threatVoiceAt = 0;
let threatAlarmAt = 0;
let nearWarnAt = 0;
let rangeLockAt = 0;
let lastRangeTargetId = null;
let lastRangeSig = '';
let groundRangeAt = 0;
let lastGroundRangeTargetId = null;
let lastGroundRangeSig = '';
let lastEnemyGunSfx = 0;
let lastEnemyFireSfx = 0;
let lastWingFireSfx = 0;
let lastExplodeSfx = 0;
let lastHitFlashAt = 0;
let selectedRunway = { airport: 'xm', index: 0 };

const el = (id) => document.getElementById(id);
const gyro = new GyroController();
let manualMoveUntil = 0; // 手动摇杆/键盘优先，避免陀螺仪与手指抢控制权
const net = new NetSession();
const MP_PROTO = 'xm-mp-1'; // 联机协议语义版本
const BUILD_ID = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'dev';
const MP_BUILD = __DEV_DEBUG__ ? `${MP_PROTO}-dev` : `${MP_PROTO}@${BUILD_ID}`;
let mp = null;
let mpMode = 'coop';
let guestLocal = null; // 联机客机本地操纵杆（与主机快照回放隔离，避免油门反馈抖动）

/**
 * 多点触控安全的按钮绑定：用 pointerdown 直接响应，避免 iOS Safari 在另一指按住摇杆时
 * 抑制第二指的 click；同时保留键盘/辅助技术的 click 通路并防重复触发。
 */
function bindTap(id, fn) {
  const b = el(id);
  if (!b) return;
  let lastPointerAt = 0;
  b.onclick = null;
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    lastPointerAt = performance.now();
    voice.unlock();
    fn(e);
  });
  b.addEventListener('click', (e) => {
    if (performance.now() - lastPointerAt < 450) { e.preventDefault(); return; }
    fn(e);
  });
}

/**
 * 需要 iOS 用户手势的权限按钮绑定：用 click / touchend 通路。
 * iOS Safari 的 DeviceOrientationEvent.requestPermission() 只接受 click/touchend 手势，
 * 若在 pointerdown（≈touchstart）中调用会直接被拒绝，导致明明是 HTTPS 仍提示授权失败。
 */
function bindGestureClick(id, fn) {
  const b = el(id);
  if (!b) return;
  b.addEventListener('click', (e) => { voice.unlock(); fn(e); });
}

/**
 * 长按确认绑定：用于「返回飞行」等高影响操作，防止单指误触直接把玩家从地面拉回飞机。
 * 按住满 holdMs 才执行；中途松手 / 移出 / 取消都会立即中止并复位进度条。
 */
function bindHold(id, holdMs, fn) {
  const b = el(id);
  if (!b) return;
  let timer = null;
  let started = false;
  const cancel = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (started) {
      started = false;
      // 强制回流后再移除 class，保证下次按住重新播放进度动画
      void b.offsetWidth;
    }
    b.classList.remove('holding', 'confirmed');
  };
  b.onclick = null;
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    if (started) return;
    voice.unlock();
    started = true;
    b.classList.remove('confirmed');
    void b.offsetWidth;
    b.classList.add('holding');
    timer = setTimeout(() => {
      timer = null;
      started = false;
      b.classList.add('confirmed');
      sfx.cue('ui');
      voice.subtitle('返回飞行');
      fn(e);
      setTimeout(() => b.classList.remove('holding', 'confirmed'), 350);
    }, holdMs);
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave', 'blur']) {
    b.addEventListener(ev, cancel);
  }
  window.addEventListener('blur', cancel);
  b.addEventListener('click', (e) => e.preventDefault());
}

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

const groundStickEl = el('ground-stick');
const groundStickHome = groundStickEl?.parentElement || null;
/** 复用同一只万向摇杆：地面模式与伞降模式之间搬运 DOM，保持指针事件绑定不变 */
function moveStickToChute() {
  if (groundStickEl) el('chute-stick-slot')?.appendChild(groundStickEl);
}
function restoreStickToGround() {
  if (groundStickEl && groundStickHome && groundStickEl.parentElement !== groundStickHome) {
    groundStickHome.appendChild(groundStickEl);
  }
}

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
let hangarLoadSeq = 0;
async function selectHangarPlane(p) {
  const seq = ++hangarLoadSeq;
  store.plane = p.id;
  save(store);
  menuSay(p.name);
  renderMenu();
  scrollMenuSelection();
  updateSpecs(p);
  const veil = el('hangar-loading');
  el('hangar-loading-text').textContent = `正在装配 ${p.name}…`;
  veil.classList.remove('hidden');
  const started = performance.now();
  const ok = await hangar.showModel(p.model, p);
  // 缓存命中时也要短暂展示装配动画，避免一闪而过让人以为没反应
  const rest = 340 - (performance.now() - started);
  if (rest > 0) await new Promise(r => setTimeout(r, rest));
  if (seq !== hangarLoadSeq) return;
  veil.classList.add('hidden');
  if (!ok) showAlert('这架飞机没装好，再点一次试试');
}

/** 成长锁：标记卡片并在点击时给出家长加分解锁提示 */
function decorateLock(btn, kind, id) {
  if (isUnlocked(store, kind, id)) return true;
  const item = GROWTH_ITEMS.find(i => i.kind === kind && i.id === id);
  btn.classList.add('locked');
  const tag = document.createElement('span');
  tag.className = 'lock-tag';
  tag.textContent = `🔒 ${item ? `Lv.${item.tier}·${item.min}分` : '待解锁'}`;
  (btn.querySelector('.title') || btn).appendChild(tag);
  return false;
}
function lockedAlert(kind, id) {
  const item = GROWTH_ITEMS.find(i => i.kind === kind && i.id === id);
  showAlert(item
    ? `🔒「${item.name}」需累计 ${item.min} 分（或家长用 ${item.cost} 分提前兑换）`
    : '🔒 请家长在「家长」Tab 解锁', 2600);
  sfx.cue('ui');
  menuSay('这架飞机尚未解锁');
}

/** 首页开局模式始终跟随当前 Tab：在飞机页绝不残留「上车出发」 */
function syncStartModeWithTab() {
  if (activeMenuTab === 'planes' && store.startMode !== 'plane') {
    store.startMode = 'plane'; save(store);
  } else if (activeMenuTab === 'vehicles' && store.startMode === 'plane') {
    store.startMode = 'vehicle'; save(store);
  }
}

/** 菜单面板细粒度渲染：按面板签名跳过无变化的 DOM 重建，减少手机切换卡顿 */
const _menuPanelSigs = Object.create(null);
function menuPanelChanged(key, extra) {
  const sig = JSON.stringify([
    growthActive(store), store.unlockAll, store.unlocked, store.points, store.totalPoints, store.stars,
    extra
  ]);
  if (_menuPanelSigs[key] === sig) return false;
  _menuPanelSigs[key] = sig;
  return true;
}

function renderPlanePanel() {
  if (!menuPanelChanged('planes', [store.planeCat, store.plane])) return;
  const pl = el('plane-list');
  const keepScroll = pl.scrollTop;
  const cl = el('plane-cat-list');
  if (cl) {
    cl.innerHTML = '';
    for (const c of PLANE_CATEGORIES) {
      const count = c.id === 'all' ? PLANES.length : PLANES.filter(p => planeCategory(p) === c.id).length;
      const b = document.createElement('button');
      b.className = 'plane-cat-btn' + (store.planeCat === c.id ? ' active' : '');
      b.dataset.cat = c.id;
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', store.planeCat === c.id ? 'true' : 'false');
      b.innerHTML = `<span>${c.icon} ${c.name}</span><small>${count}</small>`;
      b.onclick = () => {
        if (store.planeCat === c.id) return;
        store.planeCat = c.id;
        save(store);
        menuSay('已切换机型分类');
        renderMenu();
      };
      cl.appendChild(b);
    }
  }
  pl.innerHTML = '';
  const shown = store.planeCat === 'all' ? PLANES : PLANES.filter(p => planeCategory(p) === store.planeCat);
  for (const p of shown) {
    const b = document.createElement('button');
    b.className = 'pick-card plane-card' + (store.plane === p.id ? ' active' : '');
    b.dataset.plane = p.id;
    b.innerHTML = `<span class="title">${p.name}</span><span class="sub">${p.sub}</span><span class="tag">${p.tag}</span>`;
    const open = decorateLock(b, 'planes', p.id);
    b.onclick = () => open ? selectHangarPlane(p) : lockedAlert('planes', p.id);
    pl.appendChild(b);
  }
  pl.scrollTop = keepScroll;
}

function renderMissionPanel() {
  if (!menuPanelChanged('missions', [store.mission, store.mode])) return;
  const ml = el('mission-list');
  ml.innerHTML = '';
  for (const m of MISSIONS) {
    const b = document.createElement('button');
    b.className = 'pick-card' + (store.mission === m.id ? ' active' : '');
    b.innerHTML = `<span class="title">${m.icon} ${m.name}</span><span class="sub">${m.sub}</span>`;
    const open = decorateLock(b, 'missions', m.id);
    b.onclick = () => {
      if (!open) return lockedAlert('missions', m.id);
      store.mission = m.id;
      save(store);
      menuSay(m.kind === 'train' ? '已打开任务页面' : m.name);
      renderMenu();
      scrollMenuSelection();
    };
    ml.appendChild(b);
  }

  const modes = el('mode-list');
  modes.innerHTML = '';
  for (const key of ['L1', 'L2', 'L3']) {
    const m = MODES[key];
    const b = document.createElement('button');
    b.className = 'mode-btn' + (store.mode === key ? ' active' : '');
    b.textContent = m.name;
    b.title = m.desc;
    const open = decorateLock(b, 'modes', key);
    b.onclick = () => {
      if (!open) return lockedAlert('modes', key);
      store.mode = key;
      save(store);
      menuSay(`已选择${m.name}`);
      renderMenu();
      scrollMenuSelection();
    };
    modes.appendChild(b);
  }
}

function renderAmmoPanel() {
  if (!menuPanelChanged('ammo', [store.ammoMode])) return;
  const al = el('ammo-mode-list');
  if (al) {
    al.innerHTML = '';
    for (const key of ['easy', 'normal', 'hard']) {
      const m = AMMO_MODES[key];
      const b = document.createElement('button');
      b.className = 'mode-btn' + (store.ammoMode === key ? ' active' : '');
      b.textContent = `${m.icon} ${m.short}`;
      b.title = m.desc;
      b.onclick = () => {
        sfx.cue('ui');
        store.ammoMode = key;
        save(store);
        menuSay(`弹药模式，${m.short}`);
        renderMenu();
        refreshMenuPreview(true);
        scrollMenuSelection();
      };
      al.appendChild(b);
    }
    const ab = el('ammo-brief');
    if (ab) ab.textContent = AMMO_MODES[store.ammoMode].desc;
  }
}

const VEHICLE_CATS = [
  { id: 'all', name: '全部', icon: '🚗' },
  { id: 'ground', name: '地勤车', icon: '🚑' },
  { id: 'race', name: '🏁 赛车', icon: '🏎' }
];

function renderVehiclePanel() {
  if (!menuPanelChanged('vehicles', [store.startMode, store.vehicle, store.vehicleCat, store.raceMode, store.raceTrack])) return;
  const cl = el('vehicle-cat-list');
  if (cl) {
    cl.innerHTML = '';
    for (const c of VEHICLE_CATS) {
      const count = c.id === 'all' ? ALL_VEHICLES.length
        : c.id === 'race' ? RACE_CARS.length : VEHICLES.length;
      const b = document.createElement('button');
      b.className = 'plane-cat-btn' + (store.vehicleCat === c.id ? ' active' : '');
      b.dataset.cat = c.id;
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', store.vehicleCat === c.id ? 'true' : 'false');
      b.innerHTML = `<span>${c.icon} ${c.name}</span><small>${count}</small>`;
      b.onclick = () => {
        if (store.vehicleCat === c.id) return;
        store.vehicleCat = c.id;
        save(store);
        menuSay('已切换车辆分类');
        renderMenu();
        refreshMenuPreview(true);
      };
      cl.appendChild(b);
    }
  }
  const vl = el('vehicle-list');
  if (vl) {
    vl.innerHTML = '';
    const shown = store.vehicleCat === 'race' ? RACE_CARS
      : store.vehicleCat === 'ground' ? VEHICLES : ALL_VEHICLES;
    for (const v of shown) {
      const b = document.createElement('button');
      const selected = store.vehicle === v.id && (v.race ? store.startMode === 'race' : store.startMode === 'vehicle');
      b.className = 'pick-card' + (selected ? ' active' : '');
      b.innerHTML = `<span class="title">${v.icon} ${v.name}<i class="vehicle-swatch" style="background:${v.color}"></i></span><span class="sub">${v.sub} · ${v.speedText}</span>`;
      const open = decorateLock(b, 'vehicles', v.id);
      b.onclick = () => {
        if (!open) return lockedAlert('vehicles', v.id);
        store.startMode = v.race ? 'race' : 'vehicle';
        store.vehicle = v.id;
        save(store);
        renderMenu();
        refreshMenuPreview();
        scrollMenuSelection();
        menuSay(v.name);
      };
      vl.appendChild(b);
    }
  }
  const modeRow = el('race-mode-row');
  if (modeRow) modeRow.classList.toggle('hidden', store.startMode !== 'race');
  const trackRow = el('race-track-row');
  if (trackRow) trackRow.classList.toggle('hidden', store.startMode !== 'race');
  for (const b of document.querySelectorAll('.race-mode-btn[data-race-mode]')) {
    b.classList.toggle('active', b.dataset.raceMode === store.raceMode);
  }
  for (const b of document.querySelectorAll('.race-track-btn[data-race-track]')) {
    b.classList.toggle('active', b.dataset.raceTrack === store.raceTrack);
  }
  const hint = el('vehicle-hint');
  if (hint) {
    const track = TRACKS[store.raceTrack] || TRACKS['xm-loop'];
    const scNote = track.shortcuts?.length
      ? `赛道内有 ${track.shortcuts.length} 条橙金窄道近道（入口绿色箭头），可省 100 米以上，弯急需减速或漂移切入；`
      : '';
    hint.textContent = store.startMode === 'race'
      ? `🏁 已选「${track.name}」（${track.desc}），位于 XM 机场东侧平坦草地。开局即坐进赛车：万向摇杆 / 陀螺仪前进转向，空格手刹漂移集气，E 键三段氮气喷射，R 键或右上角「复位」回到赛道；${scNote}自由试驾跑完一圈后可从终点右侧出口驶入开放世界。`
      : '选择汽车并开始后，会直接坐进驾驶座；用万向摇杆或手机陀螺仪前进转向，随时可下车走向停放飞机并登机起飞。操纵方式可在「🕹 操纵」Tab 切换。';
  }
}

el('race-mode-row')?.addEventListener('click', (e) => {
  const b = e.target.closest('.race-mode-btn[data-race-mode]');
  if (!b) return;
  sfx.cue('ui');
  store.raceMode = b.dataset.raceMode;
  save(store);
  renderMenu();
});

el('race-track-row')?.addEventListener('click', (e) => {
  const b = e.target.closest('.race-track-btn[data-race-track]');
  if (!b || !TRACKS[b.dataset.raceTrack]) return;
  sfx.cue('ui');
  store.raceTrack = b.dataset.raceTrack;
  save(store);
  menuSay('地图已就绪');
  renderMenu();
});

function renderMenu() {
  syncStartModeWithTab();
  renderPlanePanel();
  renderMissionPanel();
  renderAmmoPanel();
  renderVehiclePanel();

  // 从「汽车」Tab 直接点开始即坐进驾驶座；点「飞机」Tab 恢复飞行开局
  const startBtn = el('start-btn');
  if (startBtn) {
    startBtn.innerHTML = store.startMode === 'race'
      ? '上车开赛 <span>START RACE</span>'
      : store.startMode === 'vehicle'
        ? '上车出发 <span>DRIVE VEHICLE</span>'
        : '开始飞行 <span>START FLIGHT</span>';
  }
  el('menu-stars').textContent = store.stars;
  const gChip = el('menu-growth-chip');
  if (gChip) {
    gChip.classList.toggle('hidden', !growthActive(store));
    const t = tierForPoints(store.totalPoints || 0);
    el('menu-points').textContent = `${store.points || 0}分 · Lv.${t.level}`;
  }

  renderMapList();
  renderWeatherList();
  renderTimeList();
  renderViewList();
  renderVoiceOptions();
  renderQualityList();
  renderLiveryRow();
  renderEnemyOptions();
  showAdvancedHUD(store.advHud);
  updateBadgeCount();
  updateLaunchSummary();
  refreshControlModeUI();
  document.querySelector('.menu-tab[data-tab="multiplayer"]')?.classList.toggle('locked', !isUnlocked(store, 'features', 'mp'));
}

/** 开始入口常驻底栏：任意 Tab 配好选项后都能直接起飞，无需退回飞机/汽车页 */
function updateLaunchStart() {
  syncStartModeWithTab();
  const btn = el('start-btn'), hint = el('launch-hint'), sum = el('launch-summary');
  if (btn) { btn.classList.remove('hidden'); btn.disabled = false; }
  if (hint) hint.classList.add('hidden');
  if (sum) sum.classList.remove('hidden');
}

/** 起飞栏显示当前飞行配置摘要，避免进入游戏前还要逐个 Tab 核对 */
function updateLaunchSummary() {
  updateLaunchStart();
  const box = el('launch-summary');
  if (!box) return;
  const plane = PLANES.find(p => p.id === store.plane)?.name || '—';
  const mission = MISSIONS.find(m => m.id === store.mission)?.name || '—';
  const mode = MODES[store.mode]?.name || '—';
  const map = MAPS.find(m => m.id === store.map)?.name || '—';
  const weather = WEATHER_PRESETS[store.weather]?.name || '—';
  const hour = `${String(store.hour).padStart(2, '0')}:00`;
  const vehicle = getVehicleById(store.vehicle).name;
  const items = store.startMode === 'race'
    ? [['赛车', vehicle], ['赛道', (TRACKS[store.raceTrack] || TRACKS['xm-loop']).name], ['天气', `${weather} ${hour}`],
      ['玩法', store.raceMode === 'time-trial' ? '3 圈计时赛 · 漂移集气' : '自由试驾 · 漂移集气']]
    : store.startMode === 'vehicle'
      ? [['车辆', vehicle], ['地图', map], ['天气', `${weather} ${hour}`], ['玩法', '驾驶开局 · 可下车登机']]
      : [['机型', plane], ['任务', mission], ['地图', map], ['天气', `${weather} ${hour}`]];
  if (store.enemyEnabled) {
    const lv = ENEMY_LEVELS[store.enemyLevel] || ENEMY_LEVELS.normal;
    items.push(['敌军', `${lv.name} · 战损比 ${lv.targetRatio}`]);
  }
  box.innerHTML = items.map(([k, v]) =>
    `<span class="sum-item"><span class="sum-label">${k}</span><b>${v}</b></span>`
  ).join('');
  const bm = el('brief-mission'), bo = el('brief-mode');
  if (bm) bm.textContent = mission;
  if (bo) bo.textContent = mode;
  const ba = el('brief-ammo'), bf = el('brief-fuel');
  const am = AMMO_MODES[store.ammoMode] || AMMO_MODES.easy;
  const md = MODES[store.mode] || MODES.L1;
  if (ba) ba.textContent = am.unlimited ? '简单 · 无限弹药' : (am.groundOnly ? '困难 · 仅机场补给' : '普通 · 空中+地面补给');
  if (bf) bf.textContent = `地面/空中加油 · 油耗 ${md.fuelRate}× · 风 ${md.windFactor}×`;
}

/* ---------- 首页「敌方」Tab：敌军开关与难度（含战损比说明） ---------- */
function renderEnemyOptions() {
  const tog = el('enemy-toggle');
  if (tog) {
    tog.classList.toggle('active', !!store.enemyEnabled);
    tog.setAttribute('aria-pressed', store.enemyEnabled ? 'true' : 'false');
    tog.innerHTML = store.enemyEnabled
      ? '<span class="et-dot on"></span><span class="et-text"><b>敌军演习：已开启</b><small>敌机 / 敌兵会进攻，僚机伴飞护航</small></span><span class="et-state">ON</span>'
      : '<span class="et-dot"></span><span class="et-text"><b>敌军演习：已关闭</b><small>自由飞行，不会受到攻击</small></span><span class="et-state">OFF</span>';
    tog.classList.toggle('locked', !isUnlocked(store, 'features', 'enemy'));
    tog.onclick = () => {
      if (!isUnlocked(store, 'features', 'enemy')) return lockedAlert('features', 'enemy');
      sfx.cue('ui');
      store.enemyEnabled = !store.enemyEnabled;
      save(store);
      renderMenu();
      refreshMenuPreview(true);
      menuSay(store.enemyEnabled ? '敌军演习开启，僚机会跟着你' : '敌军演习关闭，自由飞行');
    };
  }
  const box = el('enemy-level-list');
  if (box) {
    box.innerHTML = '';
    for (const id of ['easy', 'normal', 'hard']) {
      const lv = ENEMY_LEVELS[id];
      const b = document.createElement('button');
      b.className = 'pick-card enemy-level-card' + (store.enemyLevel === id ? ' active' : '');
      b.dataset.level = id;
      b.innerHTML =
        `<span class="title">${lv.icon} ${lv.name}</span>` +
        `<span class="sub">${lv.sub}</span>` +
        `<span class="enemy-level-stats">` +
          `<i class="ratio">战损比 ${lv.targetRatio}</i>` +
          `<i>敌机 ${lv.planes}</i><i>僚机 ${lv.wingmen}</i><i>机体 ${lv.playerHp}</i>` +
        `</span>`;
      b.onclick = () => {
        store.enemyLevel = id;
        save(store);
        menuSay(`已选择${lv.name}`);
        renderMenu();
        refreshMenuPreview(true);
      };
      box.appendChild(b);
    }
  }
  const info = el('enemy-brief');
  if (info) {
    const lv = ENEMY_LEVELS[store.enemyLevel] || ENEMY_LEVELS.normal;
    info.textContent = store.enemyEnabled
      ? `${lv.hint}。本档：战损比目标 ${lv.targetRatio}，敌机 ${lv.planes} 架 / 敌兵 ${lv.soldiers} 人 / 油桶 ${lv.barrels} 个，僚机 ${lv.wingmen} 架。`
      : '开启后：敌机会发射导弹与机炮、地面敌兵会射击，我方会多出跟随的僚机；按「干扰弹」可诱骗来袭导弹，用摇杆急转弯也能躲开。';
  }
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
      menuSay('已选择涂装');
    };
    box.appendChild(b);
  }
}

/* ---------- 本地飞行记录本（最近 10 次，持久化到 localStorage） ---------- */
const LOGBOOK_KEY = 'xiaomao-airport-logbook-v1';
function loadLogbook() {
  try { const a = JSON.parse(localStorage.getItem(LOGBOOK_KEY)); return Array.isArray(a) ? a : []; }
  catch (_) { return []; }
}
function saveLogbook(summary, stars, crashed) {
  if (!summary) return;
  const entry = {
    date: summary.date || new Date().toISOString().slice(0, 10),
    plane: summary.planeName || '—',
    mission: summary.missionName || '—',
    duration: Math.round(summary.duration || 0),
    distanceKm: summary.distanceKm || 0,
    stars: crashed ? 0 : stars,
    grade: crashed ? 'D' : (summary.grade || '—'),
    crashed: !!crashed
  };
  try { localStorage.setItem(LOGBOOK_KEY, JSON.stringify([entry, ...loadLogbook()].slice(0, 10))); }
  catch (_) {}
}
function renderLogbook() {
  const host = el('logbook-list');
  if (!host) return;
  const list = loadLogbook();
  host.innerHTML = list.length
    ? list.map(e => `<div class="logbook-row"><span>${String(e.date || '').slice(5)} · ${e.plane} · ${e.mission}</span>` +
        `<b>${e.crashed ? '坠毁 D' : `${'★'.repeat(e.stars || 0)}${'☆'.repeat(3 - (e.stars || 0))} · ${e.grade}`}</b>` +
        `<small>${Math.floor((e.duration || 0) / 60)}分${Math.round((e.duration || 0) % 60)}秒 · ${e.distanceKm || 0}公里</small></div>`).join('')
    : '<div class="logbook-empty">还没有飞行记录，完成一次飞行后会自动记入最近成绩。</div>';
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
  renderLogbook();
}

let badgeVoiceAt = 0;
function toastBadge(badge) {
  const old = document.querySelector('.badge-toast');
  if (old) old.remove();
  const t = document.createElement('div');
  t.className = 'badge-toast';
  t.innerHTML = `<span class="b-icon">${badge.icon}</span><span>解锁新徽章：<b>${badge.name}</b> · ${badge.desc}</span>`;
  const stack = document.getElementById('hud-notices');
  const hudEl = document.getElementById('hud');
  if (stack && hudEl && !hudEl.classList.contains('hidden')) {
    t.classList.add('in-stack');
    stack.appendChild(t);
  } else {
    document.body.appendChild(t);
  }
  setTimeout(() => t.remove(), 3600);
  // 徽章播报排在起飞短句之后，并逐条排队，避免开局语音被立即打断或多枚徽章互相截音
  const now = performance.now();
  badgeVoiceAt = Math.max(now + 1100, badgeVoiceAt + 1400);
  const delay = Math.round(badgeVoiceAt - now);
  setTimeout(() => voice.say(`获得徽章，${badge.name}`, { priority: true }), delay);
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
    const open = decorateLock(b, 'maps', m.id);
    b.onclick = () => open ? selectMap(m.id) : lockedAlert('maps', m.id);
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
    const open = decorateLock(b, 'weather', id);
    b.onclick = () => open ? selectWeather(id) : lockedAlert('weather', id);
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
    const open = decorateLock(b, 'views', v.id);
    b.onclick = () => open ? selectView(v.id) : lockedAlert('views', v.id);
    box.appendChild(b);
  }
}

/* ---------- 首页「语音」Tab：播报音色选择与试听 ---------- */
function renderVoiceOptions() {
  const box = el('voice-list');
  if (!box) return;
  box.innerHTML = '';
  for (const opt of voice.listOptions()) {
    const b = document.createElement('button');
    b.className = 'pick-card voice-card' + (voice.voiceId === opt.id ? ' active' : '');
    b.dataset.voice = opt.id;
    b.innerHTML =
      `<span class="title"><i class="voice-ico" style="color:${opt.color || '#8fd3ff'}">${opt.icon}</i>${opt.name}</span>` +
      `<span class="sub">${opt.sub}</span>` +
      `<span class="tag">${voice.voiceId === opt.id ? '✓ 当前使用 · 点击试听' : '点击试听并选用'}</span>`;
    b.onclick = () => {
      sfx.cue('ui');
      store.voiceId = opt.id;
      save(store);
      voice.preview(opt.id, true);
      voice.subtitle(`已切换到${opt.name}音色`);
      renderVoiceOptions();
    };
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
  adaptiveRes.baseCull = QUALITY_PRESET.cull;
  adaptiveRes.baseTrafficVis = QUALITY_PRESET.trafficVis;
  adaptiveRes.current = Math.min(window.devicePixelRatio || 1, adaptiveRes.max);
  syncViewport(true);
  renderer.shadowMap.enabled = key !== 'low';
  if (world?.sun) world.sun.castShadow = key !== 'low';
  if (mp?.active) applyMpRenderBudget(true);
  hangar.resize();
  renderQualityList();
  showAlert(`画质已切换为「${id === 'auto' ? '自动' : QUALITY_TIERS[key].label}」`);
  menuSay(`画质已设为${id === 'auto' ? '自动' : QUALITY_TIERS[key].label}`);
}

/* ---------- 世界重建（切换地图） ---------- */
function buildWorld(mapId) {
  const map = getMap(mapId);
  if (world) {
    world.dispose();
    world = null;
  }
  raceTrack?.dispose(); raceTrack = null;
  world = new World(scene, renderer, map);
  world.setTimeOfDay(store.hour);
  world.setWeather(store.weather);
  minimap = new Minimap(document.getElementById('minimap-canvas'), world);
  nav = new NavController(() => world.map.airports, (x, z) => world.groundHeight(x, z));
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
  // 切换地图在中央模拟区显示 loading，不弹全屏加载遮罩
  lastPreviewKey = '';
  await stageLoading(`正在生成 ${MAPS.find(m => m.id === id)?.name || '新地图'}…`, (async () => {
    await new Promise(r => setTimeout(r, 40));
    buildWorld(id);
    await worldReady();
    refreshMenuPreview(true);
  })());
  menuSay(`已切换地图，${MAPS.find(m => m.id === id)?.name || '新地图'}`);
  rebuilding = false;
}

/* ---------- 切换天气 ---------- */
function selectWeather(id) {
  store.weather = id;
  // 天气体验只在真正开始飞行时计入成就，避免在首页点选就解锁徽章
  save(store);
  renderWeatherList();
  world?.setWeather(id);
  updateLaunchSummary();
  refreshEnvChips();
  refreshMenuPreview();
  const w = WEATHER_PRESETS[id];
  sfx.cue(id === 'storm' ? 'thunder' : 'ui');
  menuSay(`天气：${w.name}`);
}

/* ---------- 切换时刻 ---------- */
function selectHour(h) {
  sfx.cue('ui');
  store.hour = h;
  save(store);
  renderTimeList();
  updateLaunchSummary();
  world?.setTimeOfDay(h);
  refreshEnvChips();
  refreshMenuPreview();
  menuSay('已切换时间');
}

/* ---------- 切换视角 ---------- */
function selectView(id) {
  store.view = id;
  save(store);
  renderViewList();
  updateLaunchSummary();
  refreshEnvChips();
  refreshMenuPreview();
  camDir.setView(id);
  const v = CAMERA_VIEWS.find(x => x.id === id);
  showAlert(`${v.name}视角`, 1100);
  menuSay(`已切换视角，${v.name}`);
}

function updateSpecs(p) {
  setPreviewSpecs(['翼展', '机长', '巡航', '起飞速度'], [
    `${p.wingspan} 米`, `${p.length} 米`,
    `${Math.round(p.vCruise * 1.94384)} 节`, `${Math.round(p.vRotate * 1.94384)} 节`
  ]);
}

let activeMenuTab = 'planes';
document.body.dataset.menuTab = 'planes';
let lastPreviewKey = '';

/** 中央模拟展示区局部 loading：地图/汽车/机型切换有加载延迟时显示，不遮全屏 */
function stageLoading(text, work) {
  const veil = el('hangar-loading');
  if (veil) {
    el('hangar-loading-text').textContent = text;
    veil.classList.remove('hidden');
  }
  const started = performance.now();
  return Promise.resolve(work).finally(async () => {
    const rest = 260 - (performance.now() - started);
    if (rest > 0) await new Promise(r => setTimeout(r, rest));
    if (veil) veil.classList.add('hidden');
  });
}

function setPreviewSpecs(keys, vals, badge) {
  const ks = ['spec-k1', 'spec-k2', 'spec-k3', 'spec-k4'];
  const vs = ['spec-span', 'spec-len', 'spec-cruise', 'spec-vr'];
  for (let i = 0; i < 4; i++) {
    const k = el(ks[i]), v = el(vs[i]);
    if (k) k.textContent = keys[i] || '—';
    if (v) v.textContent = vals[i] || '—';
  }
  const b = el('preview-badge');
  if (b && badge) b.textContent = badge;
}

/** 首页中央 3D 模拟展示：按当前 Tab 与选择实时切换 */
function refreshMenuPreview(force = false) {
  if (phase !== 'menu' || !hangar?.renderer || activeMenuTab === 'planes') return;
  const key = activeMenuTab === 'vehicles' ? `veh:${store.vehicle}`
    : activeMenuTab === 'controls' ? `ctrl:${store.controlMode}`
      : activeMenuTab === 'missions' ? `mission:${store.mission}:${store.mode}`
      : activeMenuTab === 'multiplayer' ? `mp:${mpMode}:${net.connected ? 1 : 0}`
        : activeMenuTab === 'parent' ? `parent:${store.restMinutes || 0}`
          : activeMenuTab === 'ammo' ? `ammo:${store.ammoMode}`
            : activeMenuTab === 'maps' ? `map:${store.map}:${store.weather}:${store.hour}`
            : activeMenuTab === 'enemy' ? `enemy:${store.enemyEnabled ? 1 : 0}:${store.enemyLevel}`
              : `view:${store.view}`;
  if (!force && key === lastPreviewKey) return;
  lastPreviewKey = key;
  if (activeMenuTab === 'controls') {
    const gyro = store.controlMode === 'gyro';
    setPreviewSpecs(['当前方式', '飞机', '汽车', '联机'], [
      gyro ? '📱 手机陀螺仪' : '🕹 万向杆', gyro ? '倾斜滚转 / 俯仰' : '驾驶杆俯仰滚转',
      gyro ? '倾斜前进转向' : '圆盘前进转向', '自动万向杆'
    ], gyro ? '📱 陀螺仪操纵模拟' : '🕹 万向杆操纵模拟');
    stageLoading('正在装载操纵演示…', hangar.showPreview('controls', { mode: store.controlMode }));
  } else if (activeMenuTab === 'missions') {
    const m = MISSIONS.find(x => x.id === store.mission) || MISSIONS[0];
    const mode = MODES[store.mode]?.name || '自由飞行';
    setPreviewSpecs(['任务', '玩法', '地图', '天气'], [m.name, mode, (MAPS.find(x => x.id === store.map) || MAPS[0]).name, (WEATHER_PRESETS[store.weather] || WEATHER_PRESETS.clear).name], '🎯 任务航线模拟');
    stageLoading(`正在规划 ${m.name}…`, hangar.showPreview('missions', { missionId: store.mission, modeId: store.mode }));
  } else if (activeMenuTab === 'multiplayer') {
    const versus = mpMode === 'versus';
    setPreviewSpecs(['模式', '房间', '状态', '操控'], [
      versus ? '双人对抗' : '双人合作', net.roomCode || '未创建', net.connected ? '已连接' : '等待加入', '万向杆'
    ], versus ? '🌐 双人对抗模拟' : '🌐 双人合作模拟');
    stageLoading('正在装载联机演示…', hangar.showPreview('multiplayer', { mode: mpMode, connected: net.connected }));
  } else if (activeMenuTab === 'parent') {
    setPreviewSpecs(['守护', '休息提醒', '难度', '敌军'], [
      '家长门禁已开启', store.restMinutes ? `${store.restMinutes} 分钟` : '未设置',
      (ENEMY_LEVELS[store.enemyLevel] || ENEMY_LEVELS.normal).name, store.enemyEnabled ? '开启' : '关闭'
    ], '⚙ 家长守护模拟');
    stageLoading('正在装载家长守护…', hangar.showPreview('parent', {}));
  } else if (activeMenuTab === 'vehicles') {
    const v = getVehicleById(store.vehicle);
    setPreviewSpecs(
      v.race ? ['赛车', '最高时速', '加速', '抓地'] : ['车辆', '最高时速', '加速', '转向'],
      [v.name, v.speedText, v.accel.toFixed(0), (v.race ? v.grip : v.turnRate).toFixed(2)],
      v.race ? '🏁 3D 赛车模拟' : '🚗 3D 车辆模拟'
    );
    stageLoading(`正在装载 ${v.name}…`, hangar.showPreview('vehicles', { vehicleId: v.id }));
  } else if (activeMenuTab === 'ammo') {
    const a = AMMO_MODES[store.ammoMode] || AMMO_MODES.easy;
    setPreviewSpecs(['弹药', '补给', '初始导弹', '初始炸弹'], [
      a.short, a.unlimited ? '无需补给' : (a.groundOnly ? '仅机场地面' : '空中 + 地面'),
      a.unlimited ? '∞' : '8 / 5 发', a.unlimited ? '∞' : '6 / 4 枚'
    ], '📦 弹药补给模拟');
    stageLoading(`正在装载 ${a.short} 弹药规则…`, hangar.showPreview('ammo', { mode: a.id }));
  } else if (activeMenuTab === 'maps') {
    const m = MAPS.find(x => x.id === store.map) || MAPS[0];
    const w = WEATHER_PRESETS[store.weather] || WEATHER_PRESETS.clear;
    const h = `${String(store.hour).padStart(2, '0')}:00`;
    setPreviewSpecs(['地图', '天气 · 时刻', '机场', '范围'], [
      m.name, `${w.name} · ${h}`, `${world?.map?.airports?.length || 2} 座`, '64 公里'
    ], '🗺 环境实时沙盘');
    stageLoading(`正在装载 ${m.name} · ${w.name}…`, hangar.showPreview('maps', {
      map: m, weather: store.weather, hour: store.hour
    }));
  } else if (activeMenuTab === 'enemy') {
    const lv = ENEMY_LEVELS[store.enemyLevel] || ENEMY_LEVELS.normal;
    setPreviewSpecs(['难度', '战损比', '敌方兵力', '我方僚机'], [
      `${lv.icon} ${lv.name}`, lv.targetRatio, `敌机 ${lv.planes} · 敌兵 ${lv.soldiers}`, `${lv.wingmen} 架`
    ], store.enemyEnabled ? '⚔ 空战对抗模拟' : '🕊 和平巡航模拟');
    stageLoading(`正在装载 ${lv.name} 敌军演习…`, hangar.showPreview('enemy', { enabled: !!store.enemyEnabled, levelId: store.enemyLevel }));
  } else if (activeMenuTab === 'view') {
    const v = CAMERA_VIEWS.find(x => x.id === store.view) || CAMERA_VIEWS[0];
    setPreviewSpecs(['视角', '视野', '位置', '操作'], [v.name, `FOV ${v.fov}°`, '见蓝色机位', '飞行中滑动可环视'], '🎥 机位模拟展示');
    stageLoading(`正在切换 ${v.name} 视角…`, hangar.showPreview('view', { viewId: v.id }));
  }
}

/* ---------- 任务与阶段 ---------- */
/* ---------- 赛车竞速子系统（复用现有地面摇杆与音频，不改动飞行物理/任务） ---------- */
function ensureRaceHud() {
  if (raceHud) return raceHud;
  raceHud = new RaceHUD({
    root: el('race-hud'),
    onNitro: () => race?.triggerNitro?.(),
    onDrift: (held) => { if (race) race.input.handbrake = held; },
    onReset: () => race?.resetToTrack?.(),
    onRestart: () => startRace(store.raceMode || 'time-trial'),
    onExit: (toMenu) => {
      if (toMenu) backToMenu();
      else raceStop();
    }
  });
  return raceHud;
}

/** 联机竞速轻同步：远端玩家车体代理，只有收到快照时才创建/显示 */
let remoteKarts = {};
function syncRemoteKart(who, data) {
  if (!data) {
    if (remoteKarts[who]) remoteKarts[who].visible = false;
    return;
  }
  if (!remoteKarts[who]) {
    const holder = new THREE.Group();
    holder.name = `RemoteRaceCar-${who}`;
    holder.add(buildKartMesh({ color: who === 'host' ? '#38d6ff' : '#ff8f43', cabin: '#203040', kartStyle: 'neon' }));
    scene.add(holder);
    remoteKarts[who] = holder;
  }
  const k = remoteKarts[who];
  k.visible = true;
  k.position.set(data[0], data[1], data[2]);
  k.rotation.y = data[3];
}

function raceStop(clearTrack = false) {
  race?.stop();
  race = null;
  for (const k of Object.values(remoteKarts)) k.visible = false;
  raceHud?.hide();
  document.body.classList.remove('in-race');
  show('ground-hud', false);
  if (raceCar) {
    raceCar.parent?.remove(raceCar);
    raceCar.clear();
    raceCar = null;
  }
  ground?.stop();
  if (clearTrack) { raceTrack?.dispose(); raceTrack = null; }
}

function startRace(mode = store.raceMode || 'time-trial') {
  raceStop();
  const cfg = getVehicleById(store.vehicle);
  if (!cfg.race) return false;
  if (!world) return false;
  // 赛道固定在 XM 机场东侧，其他地图退化为自由试驾，绝不破坏原地图
  const isXm = world.map?.airports?.[0]?.id === 'xm';
  if (!isXm) mode = 'free';
  const wantTrack = TRACKS[store.raceTrack] ? store.raceTrack : 'xm-loop';
  if (isXm) {
    if (raceTrack?.id !== wantTrack) {
      raceTrack?.dispose();
      raceTrack = null;
    }
    if (!raceTrack) {
      raceTrack = new RaceTrack(world, wantTrack);
      raceTrack.build();
      world.root.add(raceTrack.group);
    }
  }
  const holder = new THREE.Group();
  holder.name = 'PlayerRaceCar';
  holder.userData.vehicleConfig = cfg;
  // 立即放置程序化车身，GLB 加载完成后原地替换，避免首帧出现空车
  holder.add(buildKartMesh(cfg));
  scene.add(holder);
  raceCar = holder;
  loadRaceCarModel(cfg).then(model => {
    if (raceCar !== holder) return;
    holder.clear();
    holder.add(model);
    const near = raceTrack?.nearestOnTrack(holder.position.x, holder.position.z);
    if (near) holder.position.y = near.y + 0.16;
  }).catch(() => {});
  race = new RaceController({
    scene, world, camera, track: raceTrack,
    onEvent: (type, data) => {
      if (type === 'tip') raceHud?.tip(data?.text, data?.ms);
      else if (type === 'driftStart') sfx.cue('driftStart');
      else if (type === 'miniBoost') sfx.cue('miniBoost');
      else if (type === 'finish') {
        raceHud?.update(race?.getHudState());
        raceHud?.showResult(data);
        showAlert(data.title || '🏁 竞速完成', 2400);
        voice.subtitle('冲线完成');
        sfx.cue('ok');
      } else if (type === 'lap') {
        voice.subtitle(`第 ${data.lap} 圈`);
      }
    }
  });
  for (const k of Object.values(remoteKarts)) k.visible = false;
  ensureRaceHud().show(mode);
  document.body.classList.add('in-race');
  show('ground-hud', true);
  show('cockpit', false);
  checklist.hide();
  sfx.silence();
  const ok = race.start({ car: holder, config: cfg, mode, slot: 0 });
  if (!ok) { raceStop(); return false; }
  voice.subtitle('赛车就位，出发吧');
  showAlert(mode === 'time-trial'
    ? `🏁 ${raceTrack?.name || '赛道'} · 3 圈计时赛开始，漂移集气，氮气加速！`
    : `🏁 ${raceTrack?.name || '赛道'} · 自由试驾，跑完一圈后终点右侧出口开放`, 2400);
  raceHud?.tip('🧊 空格 / 漂移键起漂 · 出弯小喷/双喷 · 🔥 E 键三段氮气 · ↺ R 键复位', 3400);
  return true;
}

function startMission(spawn = null, planeId = null) {
  const planeConfig = PLANES.find(p => p.id === (planeId || store.plane)) || PLANES[0];
  const missionConfig = MISSIONS.find(m => m.id === store.mission) || MISSIONS[0];
  const mode = MODES[store.mode] || MODES.L1;
  const home = world.map.airports[0];
  // 若所选机场属于当前地图，则使用其指定跑道作为起点与 ILS 目标
  const navAirports = listRunways(world.map.airports);
  const sel = navAirports.find(r => r.ap.id === selectedRunway.airport && r.index === selectedRunway.index)
    || navAirports[0];
  const startRw = sel?.info || getRunwayInfo(home, 0);
  selectedRunway = { airport: sel?.ap.id || home.id, index: sel?.index || 0 };

  voice.unlock();
  voice.stopAll();
  voice.prewarmAlerts(); // 起飞手势后预热告警与英文呼号，消除手机端首播空白
  sfx.start();
  show('pause-modal', false);
  pauseReason = null;
  chute?.dispose();
  chute = null;
  show('chute-hud', false);
  show('eject-modal', false);
  restoreStickToGround();
  el('ground-exit')?.classList.remove('hidden');
  document.body.classList.remove('in-chute');
  world.clearMarkers();
  // 起飞会清空任务标记，重建已保存的自定义航线航标
  clearPlanBeacons();
  refreshPlanBeacons();
  // 成就统计：起飞次数、机型、天气、夜航
  store.stats.flights += 1;
  if (!store.stats.planes.includes(store.plane)) store.stats.planes.push(store.plane);
  if (!store.stats.weathers.includes(store.weather)) store.stats.weathers.push(store.weather);
  if (store.hour >= 19 || store.hour < 6) store.stats.nightFlights += 1;
  save(store);
  awardAchievements();

  el('hud-plane').textContent = planeConfig.name;
  // 起点：落在所选跑道沥青内（入口内 180m），机头朝跑道方向；地面探索返回时可用自定义机位
  const customSpawn = spawn && typeof spawn.x === 'number' && typeof spawn.z === 'number' ? spawn : null;
  const runwayPt = {
    x: startRw.threshold.x + startRw.dir.x * 180,
    y: startRw.ap.elevation || 0,
    z: startRw.threshold.z + startRw.dir.z * 180
  };
  const startPt = customSpawn
    ? { x: customSpawn.x, y: world.groundHeight(customSpawn.x, customSpawn.z), z: customSpawn.z }
    : runwayPt;
  flight = createFlightState(planeConfig, startPt);
  flight.yaw = customSpawn ? (customSpawn.yaw ?? 0) : startRw.heading;
  // 接入地面高度查询与风 —— 与渲染网格同源，杜绝穿模
  flight.groundHeight = (x, z) => world.groundHeight(x, z);
  flight.overRunway = (x, z) => world.isOverRunway(x, z) || world.isOverLandingZone(x, z)
    || (canFlatLand(planeConfig) && (world.flatSpots || []).some(s => Math.hypot(x - s.x, z - s.z) <= s.radius));
  if (world.windVector) flight.wind.copy(world.windVector).multiplyScalar(mode.windFactor ?? 1);
  // ILS 目标：所选跑道入口（进近时显示航向道与下滑道偏差）
  const th = startRw.threshold;
  flight.ilsTarget = {
    x: th.x,
    z: th.z,
    heading: startRw.heading,
    elevation: startRw.ap.elevation || 0
  };
  nav?.cancel(flight);
  if (nav) {
    flight.nav.targetAirport = selectedRunway.airport;
    flight.nav.targetRunway = selectedRunway.index;
  }
  show('nav-status', false);
  ground?.stop();
  show('ground-hud', false);
  flight.mode = mode;
  // 档位差异：L1 默认开启自动油门与辅助，L2/L3 全手动
  flight.autoAssist = mode.id === 'L1';
  // 战斗机导弹系统（每次开局重置弹药，绑定当前地图的 AI 交通）
  if (!missiles) missiles = new MissileSystem(scene, world.traffic, world.life);
  missiles.traffic = world.traffic;
  missiles.life = world.life;
  missiles.providers = [world.traffic, world.life].filter(Boolean);
  const al = ammoLoadout(planeConfig, store.ammoMode);
  missiles.reset(al.missile, al);
  if (!supply) {
    supply = new SupplySystem(scene, world.map, (x, z) => world.groundHeight(x, z), {
      onSupply: (info) => handleSupplyCollected(info)
    });
  } else {
    supply.map = world.map;
    supply.getHeight = (x, z) => world.groundHeight(x, z);
  }
  supply.configure(store.ammoMode);
  if (!playerDamage) {
    playerDamage = new PlayerDamageSystem(world.damageFX, {
      onStage: handlePlayerDamageStage,
      onBurnout: (reason) => { if (phase === 'flying' && !crashed) triggerCrash(reason); }
    });
  } else {
    playerDamage.fx = world.damageFX;
  }
  playerDamage.reset();
  cockpitAlerts?.reset();
  if (!refuel) {
    refuel = new RefuelSystem(scene, world.map, (x, z) => world.groundHeight(x, z), {
      onRefuel: (info) => handleRefuelDone(info)
    });
  } else {
    refuel.map = world.map;
    refuel.getHeight = (x, z) => world.groundHeight(x, z);
    refuel.time = 0;
    refuel.dockTimer = 0;
    refuel.docking = false;
    refuel.cooldown = 0;
  }
  missiles.onHit = (target, pos, res, weapon) => {
    if (!res) return;
    // 三阶段打击：冒烟 → 着火 → 爆炸击毁；只有最终击毁才加星
    if (res.destroyed) {
      sfx.hit();
      store.stars += 1;
      if (flightStats) flightStats.kills += 1;
      save(store);
      renderMenu();
      markEvent(flightLog, flightElapsed, `击毁 ${target.name}`);
      showAlert(`🎯 击毁 ${target.name}！ ★+1`, 1800);
      voice.say(`击落 ${voiceTargetName(target.name)}`, { priority: true });
    } else if (res.stage === 1) {
      sfx.cue('smoke');
      if (flightStats) flightStats.hits += 1;
      markEvent(flightLog, flightElapsed, `命中 ${target.name}（冒烟）`);
      showAlert(`💥 命中 ${target.name}：冒烟了！再打 2 次就爆炸`, 1500);
      voice.subtitle('命中，目标冒烟了');
    } else if (res.stage === 2) {
      sfx.cue('fire');
      if (flightStats) flightStats.hits += 1;
      markEvent(flightLog, flightElapsed, `命中 ${target.name}（着火）`);
      showAlert(`🔥 ${target.name} 着火啦！再打 1 次就爆炸`, 1600);
      voice.subtitle('目标着火啦，再来一下');
    }
    updateBoostMissileHUD();
  };
  missiles.onExpire = () => {
    const now = performance.now();
    if (now - lastExplodeSfx > 140) { lastExplodeSfx = now; sfx.explode(0.45); }
  };
  // 客机击落后坠毁：大范围长余焰爆炸，并同步给联机队友
  world.traffic.onCrash = (pos, ref) => {
    missiles.spawnBurst(pos, 2.2, 3.2);
    sfx.explode(1);
    if (mp?.active && mp.role === 'host') {
      mp.events.push({ type: 'burst', pos: pos.toArray().map(v => +v.toFixed(1)), scale: 2.2, long: true });
    }
  };
  // 敌军演习：按首页开关与难度创建敌机/敌兵/僚机，并把敌军目标并入统一打击目标池
  setupEnemy(startPt);
  missiles.providers = [world.traffic, world.life, enemy].filter(Boolean);
  updateBoostMissileHUD();
  flightElapsed = 0;
  resetFlightStats();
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
    fireProgress: 0,
    fireExtinguished: false,
    fireWarned: false,
    waterSpray: true,
    waterOffWarned: false,
    landedOnce: false,
    touchdownVS: 0,
    autoGearTimer: 0,
    lastGuide: '',
    guideTarget: null,
    assistPhase: null,
    takeoffSpeed: 0,
    maxAlt: 0
  };

  waterFx?.dispose(); waterFx = null;
  airdrop?.dispose(); airdrop = null;
  checklist.reset(store.mode);
  stopFlightPlan();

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
    airdrop = new AirdropSystem(scene, () => guideSay('物资包已安全落地', true));
  } else if (missionConfig.kind === 'fire') {
    missionState.rings = [
      world.addRing(ap.x - 70, 320, ap.z - 700, 'climb'),
      world.addRing(ap.x + 160, 340, ap.z - 1400, 'turn')
    ];
    world.addFireZone(ap.x - 700, ap.z - 1600);
    waterFx = new WaterDropFX(scene);
  } else if (missionConfig.kind === 'crosswind') {
    missionState.rings = [
      world.addRing(ap.x, 300, ap.z - 800, 'climb'),
      world.addRing(ap.x + 120, 260, ap.z - 1800, 'turn'),
      world.addRing(ap.x, 190, ap.z - 2700, 'approach'),
      world.addRing(ap.x, 60, ap.z - 1200, 'final')
    ];
  } else if (missionConfig.kind === 'train') {
    const tt = missionConfig.trainType;
    missionState.train = {
      type: tt, t0: flightElapsed, passed: false, score: 0,
      stallEntered: false, stallAlt: 0, airborne: false, ringTotal: 0, msg: ''
    };
    if (tt === 'stall') {
      missionState.rings = [
        world.addRing(ap.x - 80, 350, ap.z - 900, 'climb'),
        world.addRing(ap.x + 60, 1100, ap.z - 2600, 'climb')
      ];
      missionState.train.msg = '爬升至 900 米以上，收油门进入失速，再压低机头改出';
    } else if (tt === 'short') {
      missionState.rings = [
        world.addRing(ap.x - 60, 120, ap.z - 600, 'climb'),
        world.addRing(ap.x + 260, 60, ap.z - 780, 'final')
      ];
      missionState.train.target = { x: ap.x + 260, z: ap.z - 780 };
      missionState.train.msg = '短场起飞后绕行，在标记为终点的区域内柔和接地';
    } else if (tt === 'rings') {
      missionState.rings = [];
      for (let i = 0; i < 6; i++) {
        const ang = i * 0.72, r = 900 + i * 220;
        missionState.rings.push(world.addRing(
          ap.x + Math.sin(ang) * r, 240 + i * 45, ap.z - 1100 - Math.cos(ang) * r, 'train'
        ));
      }
      missionState.train.ringTotal = 6;
      missionState.train.msg = '限时 150 秒，依次穿过 6 个特技光环';
    }
  }
  el('training-panel')?.classList.toggle('hidden', missionConfig.kind !== 'train');

  raceStop();
  phase = 'flying';
  crashed = false;
  explosion.clear();
  world?.clearLandingZone();
  el('quick-land')?.classList.remove('active');
  show('crash-modal', false);
  show('menu', false);
  show('result', false);
  show('hud', true);
  el('squad-bar')?.classList.toggle('hidden', !(mp?.active && phase === 'flying'));
  // 地面探索/跳伞会隐藏底部操作面板，重新开局必须恢复，避免「进入游戏没有操作按钮」
  show('cockpit', true);
  document.body.classList.remove('in-ground', 'in-chute');
  hangar.active = false;
  hangar.suspend();
  // 相机直接放到对应机位，避免开局从远处飞入
  camDir.setView(store.view);
  camDir.snap(flight);
  cockpit = new Cockpit(flight, {
    onTouch: () => { voice.unlock(); manualMoveUntil = performance.now() + 600; },
    onFlaps: () => { voice.chime('ok'); sfx.cue('flaps'); voice.subtitle('襟翼调整'); },
    onGear: () => { voice.chime('ok'); sfx.cue('gear'); voice.subtitle('起落架收放'); },
    onAssist: (v) => { sfx.cue('ui'); voice.subtitle(v ? '自动辅助接通' : '自动辅助关闭，全手动'); },
    onManualThrottle: () => voice.subtitle('手动油门'),
    onBrake: (v) => { sfx.cue('brake'); voice.subtitle(v ? '刹车接通' : '刹车松开'); },
    onReverse: (v, inAir) => { sfx.cue('ui'); voice.subtitle(inAir ? '反推仅限地面使用' : (v ? '反推接通' : '反推关闭')); },
    onTrim: (v) => { if (cockpit) el('trim-val').textContent = `配平 ${Math.round(v * 100) > 0 ? '+' : ''}${Math.round(v * 100)}`; },
    onRudder: () => {},
    onSpoiler: (v) => voice.subtitle(v ? '扰流板打开' : '扰流板收起'),
    onLight: (v) => {
      if (landingSpot) landingSpot.visible = v;
      voice.subtitle(v ? '着陆灯打开' : '着陆灯关闭');
    }
  });
  cockpit.applyMode(mode);

  // 首页选了汽车：直接坐进起始机坪上对应车辆的驾驶座开局
  const wantVehicle = !customSpawn && store.startMode === 'vehicle';
  if (wantVehicle) {
    const car = world.startVehicles?.[store.vehicle] || world.startVehicles?.[VEHICLES[0].id];
    if (car) {
      const gm = ensureGround();
      gm.startVehicle(car);
      phase = 'ground';
      checklist.hide();
      show('cockpit', false);
      show('ground-hud', true);
      sfx.silence();
      voice.subtitle(`坐进${car.userData.vehicleConfig?.name || '地勤车辆'}`);
    }
  }
  // 首页选了赛车：赛道开局（复用地面摇杆、相机与音频，不改飞行流程）
  const wantRace = !customSpawn && store.startMode === 'race';
  if (wantRace && startRace(store.raceMode || 'time-trial')) {
    phase = 'ground';
  }

  setLoading(10, `正在加载 ${planeConfig.name}…`);
  show('loading', true);
  createAircraft(planeConfig).then((ac) => {
    aircraft = ac;
    applyLivery(ac, store.livery);
    if (flight) flight.groundRef = ac.root;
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
    // 模型加载可能打断移动端的音频会话，开播前兜底恢复一次
    voice.unlock();
    if (phase === 'flying') sfx.start();
    // 起飞播报只用已预热的单条短句，避免多段拼接带来的首播延迟与句间空白
    if (phase === 'flying') voice.say('准备起飞', { priority: true });
    if (mp?.active && phase === 'flying') {
      if (mp.role === 'host') mp.setupHost({ planeId: mp.guestPlaneId || store.plane, mode: mpMode });
      else mp.setupGuest({ planeId: store.plane });
      mp.running = true;
      applyMpRenderBudget(true);
      mpUpdateHud();
    }
  }).catch((err) => {
    console.error(err);
    setLoading(100, '模型加载失败');
    showAlert('模型加载失败，请刷新页面重试', 5000);
  });
}

/** 语音播报用的目标简称：仅去掉 XM 航班编号，完整保留「波音 737 / 空客 A320」等具体机型 */
function voiceTargetName(name = '') {
  return String(name)
    .replace(/^XM\d+\s*/, '')
    .replace(/\s+#\d+$/, '')
    .replace(/\s+\d+$/, '')
    .trim() || '目标';
}

// 任务引导只走字幕：重要事件才发声，避免每局反复朗读教学语
function guideSay(text, force = false) {
  if (!missionState) return;
  if (missionState.lastGuide === text && !force) return;
  missionState.lastGuide = text;
  voice.subtitle(text);
}

function currentTargetRing() {
  const ms = missionState;
  if (!ms || ms.ringIndex >= ms.rings.length) return null;
  return ms.rings[ms.ringIndex];
}

/** 训练场与自由特技：失速改出 / 短场起降 / 穿环竞速，复用告警与评分体系单项打分 */
function updateTraining(dt, ms, s) {
  const t = ms.train;
  const panel = el('training-panel');
  if (!t || !panel) return;
  let extra = '';
  const pass = (score, text) => {
    if (t.passed) return;
    t.passed = true;
    t.score = Math.max(0, Math.min(100, Math.round(score)));
    if (flightStats) flightStats.training = Math.max(flightStats.training || 0, t.score);
    markEvent(flightLog, flightElapsed, `训练通过 ${t.score}分`);
    showAlert(`🎓 ${text} · ${t.score} 分`, 3200);
    voice.subtitle(`${text}，${t.score} 分`);
    voice.chime('ok');
  };
  if (t.type === 'stall') {
    if (s.stall && s.pos.y > 700 && !t.stallEntered) {
      t.stallEntered = true; t.stallAlt = s.pos.y;
      showAlert('⚠ 失速已触发！压低机头 + 加大油门改出', 2600);
      guideSay('失速，压低机头，加大油门', true);
    }
    if (t.stallEntered && !s.stall && (s.stallMargin || 1) > 1.15 && s.pos.y > 180) {
      pass(100 - Math.max(0, t.stallAlt - s.pos.y) * 0.12, '失速改出成功');
    }
    extra = t.stallEntered ? ` · 失速高度 ${Math.round(t.stallAlt)} 米` : ' · 待进入失速';
  } else if (t.type === 'short') {
    if (!s.onGround && s.pos.y > 25) t.airborne = true;
    if (t.airborne && s.onGround && t.target) {
      const d = Math.hypot(s.pos.x - t.target.x, s.pos.z - t.target.z);
      if (d < 160) pass(100 - d * 0.15 - Math.abs(s.verticalSpeed || 0) * 5, '短场柔和接地成功');
    }
    extra = t.airborne ? ' · 已离地，飞向终点区域降落' : ' · 待起飞';
  } else if (t.type === 'rings') {
    const left = Math.max(0, 150 - (flightElapsed - t.t0));
    if (ms.ringIndex >= t.ringTotal) pass(40 + left * 0.4, '穿环特技完成');
    else if (left <= 0 && !t.passed) {
      t.passed = true; t.score = 0;
      showAlert('⏱ 穿环超时，可再试一次', 2400);
    }
    extra = ` · 航标 ${ms.ringIndex} / ${t.ringTotal} · 剩余 ${Math.ceil(left)} 秒`;
  }
  panel.innerHTML = `<div>${t.passed ? '✅ 训练通过' : '🎓 训练场'} <b>${t.score || 0} 分</b></div>` +
    `<div>${t.msg}${extra}</div>`;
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
      if (flightStats) flightStats.rings += 1;
      voice.chime('ok');
      const next = currentTargetRing();
      if (next && next.userData.label === 'approach') {
        guideSay('放襟翼、放起落架，对准跑道', true);
      } else if (next && next.userData.label === 'final') {
        guideSay('保持下滑，准备接地', true);
      } else if (next) {
        guideSay('保持航向，飞向下一航标');
      }
    }
  }

  // 跨城转场：接近目的地时播报剩余距离
  if (ms.mission.kind === 'cross' && ms.destination && !s.onGround) {
    const d = ms.destination;
    const dist = Math.hypot(s.pos.x - d.x, s.pos.z - d.z);
    const km = (dist / 1000).toFixed(1);
    if (dist < 6000 && dist > 1200) {
      guideSay(`距离${d.name} ${km}公里，准备进近`);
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
        if (flightStats) flightStats.landmarks += 1;
      markEvent(flightLog, flightElapsed, `打卡 ${name}`);
        if (!store.stats.landmarks.includes(name)) {
          store.stats.landmarks.push(name);
          const total = store.stats.landmarks.length;
          guideSay(`打卡成功：${name}，已收集 ${total} 处地标`, true);
          if (total % 3 === 0) {
            store.stars += 1;
            showAlert(`★ 收集 ${total} 处地标，奖励 1 颗星！`);
          }
          awardAchievements();
        } else {
          guideSay(`${name}，已打卡`);
        }
      }
    }
    if (ms.phase === 'ready' && s.speed > c.vRotate * 0.5) {
      ms.phase = 'takeoff';
      guideSay('加速滑跑，达到抬轮速度后拉杆', true);
    }
    if (ms.phase === 'takeoff' && !s.onGround) {
      ms.phase = 'climb';
      guideSay('起飞完成，收起起落架', true);
    }
    if (ms.phase === 'climb' && s.gear > 0.5) {
      ms.autoGearTimer += dt;
      if (ms.mode.id === 'L1' && s.autoAssist && ms.autoGearTimer > 8) {
        s.gear = 0;
        guideSay('已收起落架', true);
      }
    } else if (ms.phase === 'climb') ms.autoGearTimer = 0;
    if (ms.phase === 'climb' && s.pos.y > 300) {
      ms.phase = 'cruise';
      guideSay('到达巡航高度，飞向航标', true);
    }
    if (ms.phase === 'cruise') setPhaseBanner('FREE FLIGHT · 自由探索');
    return;
  }

  // 空投救援：低空经过投放区即投出物资包，物资包开伞飘向目标区并落地
  if (ms.mission.kind === 'rescue' && !ms.delivered) {
    const dz = world.dropZone?.position;
    if (dz && s.pos.y - world.groundHeight(s.pos.x, s.pos.z) < 240
      && Math.hypot(s.pos.x - dz.x, s.pos.z - dz.z) < 100) {
      ms.delivered = true;
      const heavy = c.role === 'transport';
      airdrop?.spawn(s.pos, { x: dz.x, y: dz.y, z: dz.z }, heavy);
      world.dropZone.visible = false;
      guideSay(heavy ? '满载物资已投放，返航降落' : '物资已投放，返航降落', true);
      const homeAirport = world.map.airports[0];
      ms.rings.push(world.addRing(homeAirport.x, 210, homeAirport.z - 2760, 'approach'));
      ms.rings.push(world.addRing(homeAirport.x, 70, homeAirport.z - 1200, 'final'));
    }
  }

  // 森林灭火：灭火专机 / 运输机低空低速掠过火场持续洒水，扑灭后额外奖励 1 星
  if (ms.mission.kind === 'fire' && !ms.fireExtinguished) {
    const fz = world.fireZone?.position;
    if (fz) {
      const dist = Math.hypot(s.pos.x - fz.x, s.pos.z - fz.z);
      const agl = s.pos.y - world.groundHeight(s.pos.x, s.pos.z);
      if (dist < 150 && agl < 180 && s.speed < 125) {
        if (c.role !== 'transport') {
          if (!ms.fireWarned) {
            ms.fireWarned = true;
            guideSay('本机型无洒水能力，请换用灭火专机或运输机', true);
          }
        } else if (ms.waterSpray === false) {
          if (!ms.waterOffWarned) {
            ms.waterOffWarned = true;
            showAlert('💧 点击右下角「洒水灭火」按钮开启洒水', 2200);
            voice.subtitle('请先开启洒水灭火');
          }
        } else {
          const prevStep = Math.floor((ms.fireProgress || 0) / 25);
          ms.fireProgress = Math.min(100, (ms.fireProgress || 0) + dt * 26);
          world.setFireIntensity(1 - ms.fireProgress / 100);
          waterFx?.emit(dt, s.pos, fz);
          const nextStep = Math.floor(ms.fireProgress / 25);
          if (nextStep > prevStep) {
            if (ms.fireProgress >= 100) {
              ms.fireExtinguished = true;
              guideSay('火势已扑灭，返航降落', true);
              showAlert('🔥 火场已扑灭 · 结算额外奖励 1 颗星', 3200);
              const homeAirport = world.map.airports[0];
              ms.rings.push(world.addRing(homeAirport.x, 210, homeAirport.z - 2760, 'approach'));
              ms.rings.push(world.addRing(homeAirport.x, 70, homeAirport.z - 1200, 'final'));
            } else {
              guideSay(`洒水中，火势已控制 ${Math.round(ms.fireProgress)}%`, true);
            }
          }
        }
      }
    }
  }

  if (ms.mission.kind === 'train') updateTraining(dt, ms, s);

  // 阶段推进与语音引导
  if (ms.phase === 'ready') {
    setPhaseBanner('STANDBY · 准备起飞');
    if (s.speed > c.vRotate * 0.5) {
      ms.phase = 'takeoff';
      guideSay('加速滑跑，达到抬轮速度后拉杆', true);
    }
  } else if (ms.phase === 'takeoff') {
    setPhaseBanner('TAKEOFF · 起飞滑跑');
    // L1 容错：速度足够但孩子没拉杆时，自动温和抬轮
    if (ms.mode.id === 'L1' && s.autoAssist && s.onGround && s.speed > c.vRotate * 1.02) {
      ms.autoGearTimer += dt;
      if (ms.autoGearTimer > 1.6) {
        s.pitch = 0.14;
        guideSay('已协助抬轮', true);
      }
    }
    if (!s.onGround) {
      ms.phase = 'climb';
      ms.autoGearTimer = 0;
      guideSay('起飞完成，收起起落架，沿航标爬升', true);
    }
  } else if (ms.phase === 'climb') {
    setPhaseBanner('CLIMB · 爬升');
    if (s.gear > 0.5) {
      ms.autoGearTimer += dt;
      if (ms.mode.id === 'L1' && s.autoAssist && ms.autoGearTimer > 8) {
        s.gear = 0;
        guideSay('已收起落架', true);
      }
    } else ms.autoGearTimer = 0;
    if (s.pos.y > 300) {
      ms.phase = 'cruise';
      guideSay('到达巡航高度，飞向航标', true);
    }
  } else if (ms.phase === 'cruise') {
    setPhaseBanner('CRUISE · 穿越航标');
    const next = currentTargetRing();
    if (next && next.userData.label === 'approach') {
      ms.phase = 'approach';
      if (s.gear < 0.5 || s.flaps < 0.3) {
        guideSay('准备进近：襟翼二档，放下起落架', true);
      } else {
        guideSay('襟翼与起落架就绪，对准跑道', true);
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
  sfx.cue('land'); // 机轮接地沉闷摩擦声

  // 起火迫降且安全接地：地面勤务扑灭火情并修复机体，避免落地后仍冒烟/倒计时爆炸
  if (playerDamage && playerDamage.stage >= 1 && enemy) {
    const wasFire = playerDamage.stage === 2;
    enemy.repairPlayerPlane(enemy.playerMaxHp);
    playerDamage.sync(enemy.playerHp, enemy.playerMaxHp, aircraft?.root, aircraft?.config, { force: true });
    if (wasFire) {
      showAlert('🛬 紧急迫降成功！地面勤务已扑灭火情并修复机体', 2400);
      voice.say('紧急迫降成功，机体已修复', { priority: true });
      if (flightStats) flightStats.emergencyLandings += 1;
    markEvent(flightLog, flightElapsed, '起火紧急迫降成功');
    }
  }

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
      guideSay(`降错机场，本次目标为${d.name}，请重新出发`, true);
      voice.chime('warn');
      return;
    }
  }

  ms.phase = 'rollout';
  ms.touchdownTime = flightElapsed;
  ms.touchdownVS = result.impactVS ?? 0;
  store.stats.landings += 1;
  if (!result.hard) store.stats.safeLandings += 1;
  if (flightStats) { flightStats.landings += 1; if (result.hard) flightStats.hardLandings += 1; }
  const vs = ms.touchdownVS;
  let stars = 3;
  if (result.hard) stars = 1;
  else if (vs < -3.5) stars = 2;
  ms.earnedStars = stars;
  if (stars === 3) store.stats.perfect += 1;
  save(store);
  awardAchievements();
  const vsTxt = `下沉 ${Math.abs(vs).toFixed(1)} 米/秒`;
  const detail = result.hard
    ? `重着陆（${vsTxt}），着陆一星，请重试`
    : stars === 3 ? `平稳接地（${vsTxt}），着陆三星`
      : `安全落地（${vsTxt}），着陆二星`;
  guideSay(detail, true);
  voice.chime(result.hard ? 'warn' : 'win');
}

/** 撞击 / 坠毁：爆炸、震屏、柔和语音安抚，1.8 秒后弹出重试面板 */
function triggerCrash(reason = '') {
  if (crashed) return;
  crashed = true;
  el('landing-guide')?.classList.add('hidden');
  el('repair-guide')?.classList.add('hidden');
  cockpitAlerts?.reset();
  clearGunHold();
  enemy?.onPlayerCrash();
  updateEnemyHUD();
  markEvent(flightLog, flightElapsed, reason || '发生碰撞');
  cockpit?.clearHeldInputs();
  store.stats.crashes += 1;
  save(store);
  const span = flight?.config?.wingspan || 36;
  explosion.trigger(flight.pos, span / 36);
  sfx.explode();
  sfx.silence();
  if (aircraft) aircraft.root.visible = false;
  lastSummary = logSummary(flightLog, { stars: 0, crashed: true });
  const crashSummary = renderResultStats(lastSummary, true);
  saveLogbook(crashSummary, 0, true);
  const csEl = el('crash-summary');
  if (csEl) csEl.innerHTML =
    `<span>时长 ${Math.floor(crashSummary.duration / 60)}分${Math.round(crashSummary.duration % 60)}秒</span>` +
    `<span>最高 ${crashSummary.maxAlt} 米</span>` +
    `<span>航程 ${crashSummary.distanceKm} 公里</span>` +
    `<span class="summary-grade">综合评级 ${crashSummary.grade}</span>`;
  const cstEl = el('crash-stats');
  if (cstEl) cstEl.innerHTML = '';
  show('crash-flash', true);
  setTimeout(() => show('crash-flash', false), 350);
  const shotDown = /击落|击中|导弹|敌军|敌机/.test(reason || '');
  setPhaseBanner(shotDown ? `HIT · ${reason}` : (reason ? `CRASH · ${reason}` : 'CRASH · 发生碰撞'));
  const kicker = el('crash-kicker'), title = el('crash-title'), p = el('crash-modal')?.querySelector('p');
  if (shotDown) {
    if (kicker) kicker.textContent = 'HIT · 被击中提醒';
    if (title) title.textContent = '飞机被击中啦';
    if (p) p.textContent = `没关系，小机长！${reason}。下次记得按「干扰弹」或急转弯躲避哦！`;
  } else {
    if (kicker) kicker.textContent = 'CRASH · 碰撞提醒';
    if (title) title.textContent = '飞机撞到啦';
    if (p) p.textContent = reason
      ? `没关系，小机长！${reason}。我们再飞一次，这次一定会更稳！`
      : '没关系，小机长！每次失败都是练习的一部分。我们再飞一次，这次一定会更稳！';
  }
  voice.chime('warn');
  const spokenReason = !reason ? '发生碰撞，请重试'
    : shotDown ? `${reason}，注意规避，及时释放干扰弹`
      : /^机体|^燃油|^发生|^失控|^坠毁/.test(reason) ? reason
        : `撞上 ${voiceTargetName(reason.replace(/^撞上了?\s*/, ''))}`;
  voice.say(spokenReason, { priority: true });
  setTimeout(() => {
    if (crashed) show('crash-modal', true);
  }, 1800);
}

function finishMission() {
  raceStop();
  const ms = missionState;
  clearGunHold();
  phase = 'result';
  checklist.hide();
  el('enemy-panel')?.classList.add('hidden');
  el('landing-guide')?.classList.add('hidden');
  el('repair-guide')?.classList.add('hidden');
  cockpitAlerts?.reset();
  el('threat-bar')?.classList.add('hidden');
  el('range-hint')?.classList.add('hidden');
  voice.stopAll();
  sfx.silence();

  // 跨城转场落错机场：不结算星星，直接引导重新出发
  if (ms.wrongLanding) {
    el('result-title').textContent = '这次降错地方啦';
    el('result-stars').textContent = '☆☆☆';
    el('result-detail').textContent =
      `我们要飞的是${ms.destination.name}。再试一次吧，飞机停稳后点「再来一次」重新出发。`;
    lastSummary = renderResultStats(logSummary(flightLog, { stars: 0, crashed: false }), false);
    show('result', true);
    renderMenu();
    return;
  }

  let stars = ms.earnedStars || 2;
  if (ms.mission.kind === 'free') stars = Math.max(1, Math.min(3, Math.ceil((ms.explored || 0) / 4)));
  if (ms.mission.kind === 'rescue' && !ms.delivered) stars = 1;
  if (ms.mission.kind === 'fire' && ms.fireExtinguished) stars = Math.min(3, stars + 1);
  store.stars = store.stars + stars;
  save(store);
  el('result-title').textContent = stars === 3 ? '太棒了，完美降落！' : '飞行完成！';
  el('result-stars').textContent = '★'.repeat(stars) + '☆'.repeat(3 - stars);
  el('result-detail').textContent = `本次获得 ${stars} 颗星（着陆星级），累计 ${store.stars} 颗星。` +
    (store.growthEnabled ? '解锁更多机型和操作档位吧！' : '继续练习，冲击更高综合飞行评级！');
  lastSummary = renderResultStats(logSummary(flightLog, { stars, crashed: false }), false);
  saveLogbook(lastSummary, stars, false);
  el('result-summary').innerHTML =
    `<span>时长 ${Math.floor(lastSummary.duration / 60)}分${Math.round(lastSummary.duration % 60)}秒</span>` +
    `<span>最高 ${lastSummary.maxAlt} 米</span>` +
    `<span>最快 ${lastSummary.maxSpeedKnots} 节</span>` +
    `<span>航程 ${lastSummary.distanceKm} 公里</span>`;
  show('result', true);
  renderMenu();
}

function backToMenu() {
  if (mp?.active) mpStop();
  clearGunHold();
  phase = 'menu';
  replay = null;
  show('replay-bar', false);
  crashed = false;
  explosion.clear();
  missiles?.clear();
  disposeEnemy();
  playerDamage?.reset();
  cockpitAlerts?.reset();
  updateEnemyHUD();
  el('damage-flash')?.classList.remove('show');
  chute?.dispose();
  chute = null;
  show('chute-hud', false);
  show('eject-modal', false);
  restoreStickToGround();
  document.body.classList.remove('in-chute');
  raceStop();
  ground?.stop();
  show('ground-hud', false);
  show('nav-modal', false);
  show('nav-status', false);
  show('plan-status', false);
  voice.stopAll();
  sfx.silence();
  show('crash-modal', false);
  show('crash-flash', false);
  show('pause-modal', false);
  pauseReason = null;
  show('hud', false);
  show('cockpit', true);
  setAuxOpen(false, false);
  document.body.classList.remove('in-ground', 'in-chute');
  show('result', false);
  show('menu', true);
  updateMenuScale();
  hangar.resume();
  hangar.active = true;
  hangar.resize();
  renderMenu();
  refreshMenuPreview(true);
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
      ? `航向 ${String(Math.round(ap.targetHdg)).padStart(3, '0')}° · 高度 ${Math.round(ap.targetAlt)} 米 · ${Math.round(ap.targetSpd * 1.94384)} 节`
      : '自驾 关 · 全手动';
  }
  const ils = flight.ils;
  const panel = el('ils-panel');
  panel.classList.toggle('hidden', !ils?.active);
  if (ils?.active) {
    el('ils-dist').textContent = `${(ils.dist / 1000).toFixed(1)} 公里`;
    el('ils-loc').style.left = `${(50 + ils.loc * 44).toFixed(1)}%`;
    el('ils-gs').style.left = `${(50 + ils.gs * 44).toFixed(1)}%`;
  }
  const wind = flight.wind, windEl = el('wind-readout');
  if (wind && windEl) {
    const wspd = Math.hypot(wind.x, wind.z);
    if (wspd < 0.05) {
      windEl.textContent = '风况 · 静风';
    } else {
      const yaw = flight.yaw || 0;
      const tail = wind.x * (-Math.sin(yaw)) + wind.z * (-Math.cos(yaw));
      const cross = wind.x * Math.cos(yaw) + wind.z * (-Math.sin(yaw));
      windEl.textContent = `风况 ${wspd.toFixed(1)} 米/秒 · ${tail >= 0 ? '顺风' : '逆风'} ${Math.abs(tail).toFixed(1)} · 侧风 ${Math.abs(cross).toFixed(1)} ${cross >= 0 ? '→' : '←'}`;
    }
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
      voice.subtitle('自动驾驶接通');
    } else {
      ap.hdg = ap.alt = ap.spd = false;
      voice.subtitle('自动驾驶断开');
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

/* ---------- 家长锁（首页独立 Tag + 算术问答）与休息提醒 ---------- */
let parentQuestion = null;

/** 切到「家长」Tag 或离开时重新上锁：每次展示设置都需先答对算术题 */
let parentHoldDone = false;
let parentHoldTimer = null;

/** 家长门禁：算术题（默认）/ 长按 1.2 秒 + 算术 / 自定义问题 */
function openParentGate() {
  parentHoldDone = false;
  const mode = store.parentGateMode || 'math';
  const input = el('parent-answer');
  if (mode === 'custom' && store.parentCustomQuestion && store.parentCustomAnswer) {
    parentQuestion = null;
    el('parent-question').textContent = store.parentCustomQuestion;
    input.type = 'text';
    input.placeholder = '输入答案';
    el('parent-ok').textContent = '确认答案';
    el('parent-gate-hint').textContent = '答对后可调整档位、全解锁、成长加分与重置进度；切走再回来需重新答题';
  } else {
    const a = 3 + Math.floor(Math.random() * 8);
    const b = 2 + Math.floor(Math.random() * 9);
    parentQuestion = a + b;
    el('parent-question').textContent = `请回答：${a} + ${b} = ？`;
    input.type = 'number';
    input.placeholder = '输入答案';
    el('parent-ok').textContent = mode === 'hold' ? '长按确认答案' : '确认答案';
    el('parent-gate-hint').textContent = mode === 'hold'
      ? '本档位需答对算术题并长按「长按确认答案」1.2 秒；切走再回来需重新答题'
      : '答对后可调整档位、全解锁、成长加分与重置进度；切走再回来需重新答题';
  }
  input.value = '';
  el('parent-gate').classList.remove('hidden');
  el('parent-controls').classList.add('hidden');
  setTimeout(() => input?.focus(), 80);
}

el('parent-ok').onclick = () => {
  if ((store.parentGateMode || 'math') === 'hold' && !parentHoldDone) {
    showAlert('请按住「长按确认答案」1.2 秒');
    return;
  }
  parentHoldDone = false;
  const mode = store.parentGateMode || 'math';
  const raw = String(el('parent-answer').value).trim();
  const ok = mode === 'custom' && parentQuestion === null
    ? (raw.length > 0 && raw === String(store.parentCustomAnswer || '').trim())
    : (raw !== '' && Number(raw) === parentQuestion);
  if (ok) {
    el('parent-gate').classList.add('hidden');
    el('parent-controls').classList.remove('hidden');
    el('setting-mode').value = store.mode;
    el('setting-rest').value = String(store.restMinutes);
    el('setting-volume').value = String(store.volume);
    el('setting-unlock-all').checked = !!store.unlockAll;
    el('setting-growth').checked = !!store.growthEnabled;
    el('setting-gate-mode').value = mode;
    el('setting-gate-question').value = store.parentCustomQuestion || '';
    el('setting-gate-answer').value = store.parentCustomAnswer || '';
    el('parent-custom-gate').classList.toggle('hidden', mode !== 'custom');
    disarmReset();
    renderGrowthPanel();
    sfx.cue('ui');
  } else {
    showAlert('答案不对哦，请再试一次');
    el('parent-gate-hint').textContent = '答案不对，请重新计算后再输入';
    el('parent-answer').value = '';
    el('parent-answer')?.focus();
  }
};
el('parent-ok').addEventListener('pointerdown', () => {
  if ((store.parentGateMode || 'math') !== 'hold') return;
  clearTimeout(parentHoldTimer);
  const b = el('parent-ok');
  b.classList.add('holding');
  parentHoldTimer = setTimeout(() => {
    b.classList.remove('holding');
    parentHoldDone = true;
    b.click();
  }, 1200);
});
for (const t of ['pointerup', 'pointercancel', 'pointerleave']) {
  el('parent-ok').addEventListener(t, () => {
    clearTimeout(parentHoldTimer);
    el('parent-ok').classList.remove('holding');
  });
}
el('parent-answer').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (store.parentGateMode || 'math') !== 'hold') el('parent-ok').click();
});
el('setting-gate-mode')?.addEventListener('change', () => {
  el('parent-custom-gate')?.classList.toggle('hidden', el('setting-gate-mode').value !== 'custom');
});

/** 家长成长面板：阶段进度、加分、积分兑换与记录 */
function renderGrowthPanel() {
  const panel = el('growth-panel');
  panel?.classList.toggle('hidden', !store.growthEnabled);
  if (!store.growthEnabled) return;
  const total = store.totalPoints || 0;
  const tier = tierForPoints(total);
  const next = nextTier(total);
  const lv = el('growth-level'), pts = el('growth-points'), bar = el('growth-bar-fill'), nt = el('growth-next');
  if (lv) lv.textContent = `${tier.icon} Lv.${tier.level} ${tier.name}`;
  if (pts) pts.textContent = `可用 ${store.points || 0} 分 · 累计 ${total} 分`;
  if (bar) bar.style.width = next ? `${Math.min(100, (total - tier.min) / (next.min - tier.min) * 100)}%` : '100%';
  if (nt) nt.textContent = next ? `再获得 ${next.min - total} 分解锁 Lv.${next.level} ${next.name}` : '已解锁全部成长阶段';

  const shop = el('growth-shop');
  if (shop) {
    shop.innerHTML = '';
    const locked = GROWTH_ITEMS.filter(i => !isUnlocked(store, i.kind, i.id) && i.cost > 0);
    for (const item of locked) {
      const row = document.createElement('div');
      row.className = 'growth-shop-row';
      const label = document.createElement('span');
      label.innerHTML = `${item.name} <small>Lv.${item.tier}</small>`;
      const btn = document.createElement('button');
      btn.className = 'mp-btn';
      btn.textContent = `兑换 ${item.cost}分`;
      btn.disabled = (store.points || 0) < item.cost;
      btn.onclick = () => {
        const r = redeemItem(store, item.key);
        if (!r.ok) return;
        save(store);
        sfx.cue('ok');
        showAlert(`已解锁 ${r.item.name}`);
        renderGrowthPanel();
        renderMenu();
      };
      row.append(label, btn);
      shop.appendChild(row);
    }
    if (!locked.length) shop.innerHTML = '<div class="growth-log">当前累计积分已开放全部内容，无需兑换。</div>';
  }
  const log = el('growth-log');
  if (log) {
    log.innerHTML = (store.pointLog || []).slice(0, 5)
      .map(e => `+${e.amount} 分 · ${e.reason} · ${new Date(e.at).toLocaleDateString()}`).join('<br/>')
      || '暂无加分记录，家长完成奖励后会自动记录在此';
  }
}

function parentAward(amount, reason) {
  const n = awardPoints(store, amount, reason);
  if (!n) return showAlert('请输入 1~200 之间的分值');
  save(store);
  sfx.cue('ok');
  const tier = tierForPoints(store.totalPoints || 0);
  showAlert(`已加 ${n} 分！当前 ${tier.icon} Lv.${tier.level} ${tier.name}`, 2200);
  renderGrowthPanel();
  renderMenu();
}
for (const b of document.querySelectorAll('[data-growth-add]')) {
  b.onclick = () => parentAward(Number(b.dataset.growthAdd), b.dataset.growthReason);
}
el('growth-add-btn').onclick = () => {
  parentAward(Number(el('growth-amount').value), el('growth-reason').value);
  el('growth-amount').value = '';
  el('growth-reason').value = '';
};

function saveParentSettings() {
  const wasGrowing = growthActive(store);
  store.mode = el('setting-mode').value;
  store.restMinutes = Number(el('setting-rest').value);
  store.volume = Number(el('setting-volume').value);
  store.unlockAll = !!el('setting-unlock-all')?.checked;
  store.growthEnabled = !!el('setting-growth')?.checked;
  const gateMode = el('setting-gate-mode')?.value || 'math';
  const q = (el('setting-gate-question')?.value || '').trim();
  const a = (el('setting-gate-answer')?.value || '').trim();
  if (gateMode === 'custom' && (!q || !a)) {
    showAlert('自定义门禁需要同时填写问题与答案，已保留原门禁强度');
    el('setting-gate-mode').value = store.parentGateMode || 'math';
  } else {
    store.parentGateMode = gateMode;
    store.parentCustomQuestion = q;
    store.parentCustomAnswer = a;
  }
  if (growthActive(store)) sanitizeSelection(store);
  voice.volume = store.volume;
  sfx.setVolume(store.volume);
  save(store);
  if (flight && cockpit) {
    flight.mode = MODES[store.mode];
    cockpit.applyMode(flight.mode);
    if (missionState) missionState.mode = flight.mode;
  }
  renderGrowthPanel();
  if (wasGrowing !== growthActive(store)) {
    lastPreviewKey = '';
    refreshMenuPreview(true);
  }
  sfx.cue('ok');
  showAlert('家长设置已保存');
  renderMenu();
}
el('parent-save').onclick = saveParentSettings;

let resetArmTimer = null;
function disarmReset() {
  clearTimeout(resetArmTimer);
  resetArmTimer = null;
  el('parent-reset')?.classList.remove('hidden');
  el('parent-reset-confirm')?.classList.add('hidden');
}
el('parent-reset').onclick = () => {
  el('parent-reset').classList.add('hidden');
  el('parent-reset-confirm').classList.remove('hidden');
  resetArmTimer = setTimeout(disarmReset, 6000);
};
el('parent-reset-confirm').onclick = () => {
  disarmReset();
  store.stars = 0;
  store.mode = 'L1';
  store.points = 0;
  store.totalPoints = 0;
  store.unlocked = [];
  store.pointLog = [];
  store.achievements = [];
  store.stats = createStats();
  save(store);
  renderGrowthPanel();
  renderMenu();
  showAlert('进度、星星与成长积分已重置');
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
  if (minimap) el('minimap-caption').textContent = flightPlan?.planning
    ? `规划中 ${flightPlan.points.length}/8 · 点击地图添加`
    : `${world.map.name} · ${minimap.zoom ? '近景' : '全图'}`;
}

function hourLabel(h) {
  if (h >= 22 || h < 5) return '深夜';
  if (h < 7) return '黎明';
  if (h < 11) return '上午';
  if (h < 15) return '正午';
  if (h < 19) return '黄昏';
  return '夜晚';
}

bindTap('view-cycle', () => {
  sfx.cue('ui');
  const i = CAMERA_VIEWS.findIndex(x => x.id === store.view);
  const next = CAMERA_VIEWS[(i + 1) % CAMERA_VIEWS.length];
  selectView(next.id);
});
bindTap('view-reset', () => camDir.resetLook());
bindTap('weather-cycle', () => {
  const i = WEATHER_ORDER.indexOf(store.weather);
  selectWeather(WEATHER_ORDER[(i + 1) % WEATHER_ORDER.length]);
});
bindTap('hour-cycle', () => {
  sfx.cue('ui');
  const i = HOUR_ORDER.indexOf(store.hour);
  selectHour(HOUR_ORDER[(i + 1) % HOUR_ORDER.length]);
});
bindTap('minimap-toggle', () => {
  sfx.cue('ui');
  if (!minimap) return;
  minimap.toggleZoom();
  const panel = el('minimap-panel');
  panel.classList.toggle('hidden');
  el('flightplan-bar')?.classList.toggle('hidden', panel.classList.contains('hidden'));
  refreshEnvChips();
  syncFlightPlanUI();
  keepEnvDrawerOpen();
});
bindTap('minimap-close', () => {
  sfx.cue('ui');
  const panel = el('minimap-panel');
  panel.classList.add('hidden');
  el('flightplan-bar')?.classList.add('hidden');
  refreshEnvChips();
  syncFlightPlanUI();
  keepEnvDrawerOpen();
});

/* ---------- 不常用工具自动收纳：点击展开，闲置后自动收起 ---------- */
let envDrawerTimer = null;
let auxDrawerTimer = null;
function keepEnvDrawerOpen() {
  const host = el('hud-env');
  if (!host?.classList.contains('expanded')) return;
  clearTimeout(envDrawerTimer);
  envDrawerTimer = setTimeout(closeEnvDrawer, 7000);
}
function closeEnvDrawer() {
  clearTimeout(envDrawerTimer);
  el('hud-env')?.classList.remove('expanded');
  const more = el('env-more');
  more?.classList.remove('active');
  more?.setAttribute('aria-expanded', 'false');
}
function setAuxOpen(open, autoClose = true) {
  const host = el('aux-panel'), btn = el('aux-toggle');
  host?.classList.toggle('expanded', open);
  btn?.classList.toggle('active', open);
  btn?.setAttribute('aria-expanded', open ? 'true' : 'false');
  // 拓展面板展开会向上撑高左下栏，战况卡片暂让位淡出，避免两者重叠
  document.body.classList.toggle('aux-open', open);
  clearTimeout(auxDrawerTimer);
  if (open && autoClose) auxDrawerTimer = setTimeout(() => setAuxOpen(false, false), 7000);
}
bindTap('env-more', () => {
  const host = el('hud-env');
  if (host?.classList.contains('expanded')) closeEnvDrawer();
  else {
    host?.classList.add('expanded');
    el('env-more')?.classList.add('active');
    el('env-more')?.setAttribute('aria-expanded', 'true');
    keepEnvDrawerOpen();
  }
});
el('hud-env')?.addEventListener('pointerdown', keepEnvDrawerOpen, true);
bindTap('aux-toggle', () => {
  setAuxOpen(!el('aux-panel')?.classList.contains('expanded'));
});
el('aux-panel')?.addEventListener('pointerdown', () => {
  if (el('aux-panel')?.classList.contains('expanded')) setAuxOpen(true);
}, true);

/* ---------- 暂停菜单与成就墙 ---------- */
let pauseReturnPhase = 'flying';
function pauseGame(reason = 'manual') {
  if ((phase !== 'flying' && phase !== 'ground' && phase !== 'parachute') || crashed) return;
  pauseReturnPhase = phase;
  phase = 'paused';
  clearGunHold();
  pauseReason = reason;
  voice.stopAll();
  sfx.silence();
  cockpit?.clearHeldInputs();
  if (reason === 'manual') {
    el('pause-info').textContent =
      `${world.map.name} · ${WEATHER_PRESETS[store.weather]?.name || ''} · ${hourLabel(store.hour)} · 海拔 ${Math.round(flight.pos.y)} 米 · 速度 ${Math.round(flight.speed * 3.6)} 公里/小时` +
      (mp?.active ? ` · ${net.transport === 'relay' ? '联机中继模式' : '联机直连模式'}` : '');
    show('pause-modal', true);
  }
}

function resumeGame() {
  if (phase !== 'paused') return;
  voice.unlock(); // 手机从后台返回后的点击是解锁 AudioContext 的用户手势
  phase = pauseReturnPhase || 'flying';
  pauseReason = null;
  lastTime = performance.now();
  accumulator = 0;
  show('pause-modal', false);
  show('rest-modal', false);
  if (!crashed) sfx.start();
}

bindTap('pause-btn', () => pauseGame('manual'));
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
    if (phase !== 'flying' && phase !== 'ground') return;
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
    if (!p || (phase !== 'flying' && phase !== 'ground')) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (pointers.size === 1) {
      if (phase === 'ground') ground?.rotateCamera(dx * 0.005);
      else camDir.rotateBy(dx, dy);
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

bindTap('mute-btn', () => {
  voice.muted = !voice.muted;
  el('mute-btn').style.opacity = voice.muted ? '0.5' : '1';
  if (voice.muted) voice.stopAll();
  sfx.setMuted(voice.muted);
});
bindTap('home-btn', backToMenu);
el('start-btn').onclick = () => startMission();
el('retry-btn').onclick = () => startMission();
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
bindTap('adv-toggle', () => showAdvancedHUD(!store.advHud));
el('ap-master').onclick = () => toggleAP('master');
el('ap-hdg').onclick = () => toggleAP('hdg');
el('ap-alt').onclick = () => toggleAP('alt');
el('ap-spd').onclick = () => toggleAP('spd');

/* ---------- 超级加速 & 战斗机导弹发射 ---------- */
el('btn-boost').addEventListener('pointerdown', (e) => {
  e.preventDefault(); e.stopPropagation();
  voice.unlock();
  if (mp?.active && mp.role === 'guest') { mp.queueGuestAction('boost'); return; }
  if (phase !== 'flying' || !flight) return;
  if (activateBoost(flight)) {
    sfx.cue('boost');
    voice.say('超级加速', { priority: true });
    showAlert('⚡ 超级加速启动！', 1100);
    markEvent(flightLog, flightElapsed, '超级加速');
  } else if (flight.boostCooldown > 0) {
    voice.subtitle('加速还在冷却');
  }
});
el('btn-missile').addEventListener('pointerdown', (e) => {
  e.preventDefault(); e.stopPropagation();
  voice.unlock();
  if (mp?.active && mp.role === 'guest') { mp.queueGuestAction('missile'); return; }
  if (phase !== 'flying' || !flight || !missiles) return;
  if (missiles.fire(flight)) {
    sfx.cue('missile');
    voice.subtitle(missiles.lastLock ? '锁定目标 · 导弹发射' : '导弹发射 · 未锁定');
    if (!missiles.lastLock) showAlert('目标太远，靠近到 1.3 公里内再发射', 1400);
    markEvent(flightLog, flightElapsed, '发射导弹');
    updateBoostMissileHUD();
  } else if (!missiles.unlimited && missiles.ammo <= 0) {
    showAlert('导弹用完啦，回机库再装满', 1400);
  }
});

let gunHoldTimer = null;
function clearGunHold() { if (gunHoldTimer) { clearInterval(gunHoldTimer); gunHoldTimer = null; } }
let lastGunHitSfx = 0;
const fireGun = () => {
  if (mp?.active && mp.role === 'guest') { mp.queueGuestAction('gun'); return; }
  if (phase !== 'flying' || !flight || !missiles || crashed) { clearGunHold(); return; }
  if (missiles.gun(flight)) {
    sfx.cue('gun');
    markEvent(flightLog, flightElapsed, '机枪扫射');
    const res = missiles.lastHitResult;
    if (res && performance.now() - lastGunHitSfx > 200) {
      lastGunHitSfx = performance.now();
      // 命中与击毁的统一播报由 missiles.onHit 负责，这里只补音效避免重复刷屏
      if (res.destroyed) sfx.hit();
      else if (res.stage === 1) sfx.cue('smoke');
      else if (res.stage === 2) sfx.cue('fire');
    }
  }
};
el('btn-gun').addEventListener('pointerdown', (e) => {
  e.preventDefault(); e.stopPropagation();
  voice.unlock();
  fireGun();
  clearInterval(gunHoldTimer);
  gunHoldTimer = setInterval(fireGun, 160);
});
for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
  el('btn-gun').addEventListener(type, clearGunHold);
}
window.addEventListener('blur', clearGunHold);

// 投放航弹：自由落体无动力航弹（战斗机 / 运输机配备）
el('btn-bomb')?.addEventListener('pointerdown', (e) => {
  e.preventDefault(); e.stopPropagation();
  voice.unlock();
  if (mp?.active && mp.role === 'guest') { mp.queueGuestAction('bomb'); return; }
  if (phase !== 'flying' || !flight || !missiles || !aircraftLoadout(flight.config).bomb || crashed) return;
  if (missiles.dropBomb(flight)) {
    sfx.cue('throw');
    voice.subtitle('航弹已投放');
    markEvent(flightLog, flightElapsed, '投放航弹');
    updateBoostMissileHUD();
  }
});

// 干扰弹：全机型配备，敌军演习时还可诱骗来袭导弹
el('btn-flare')?.addEventListener('pointerdown', (e) => {
  e.preventDefault(); e.stopPropagation();
  voice.unlock();
  if (phase !== 'flying' || crashed) return;
  fireFlares();
});

// 洒水灭火：森林灭火任务专用开关，低空低速掠过火场时按开关状态持续洒水
el('btn-water')?.addEventListener('pointerdown', (e) => {
  e.preventDefault(); e.stopPropagation();
  voice.unlock();
  if (phase !== 'flying' || !missionState || missionState.mission.kind !== 'fire' || crashed) return;
  missionState.waterSpray = !missionState.waterSpray;
  if (missionState.waterSpray) missionState.waterOffWarned = false;
  const on = missionState.waterSpray;
  showAlert(on ? '💧 洒水已开启 · 低空低速掠过火场灭火' : '💧 已关闭洒水', 1800);
  voice.subtitle(on ? '洒水已开启' : '洒水已关闭');
  updateBoostMissileHUD();
});

/** 本机战损阶段变化：冒烟 / 起火迫降 / 修复完成 */
function handlePlayerDamageStage(stage, info = {}) {
  // 中英文座舱告警统一由 CockpitAlertSystem 播报（中文随所选音色，英文为固定 ATC 音色）
  cockpitAlerts?.onStage(stage);
  if (stage === 1 || stage === 2) sfx.cue('impact');
  updatePlayerDamageHUD();
  updateRepairGuide();
}

/** 每帧刷新起火倒计时提示 */
function updatePlayerDamageHUD() {
  const warn = el('damage-warning');
  if (!warn) return;
  const st = playerDamage?.getState();
  const visible = phase === 'flying' && !crashed && st && st.stage >= 1;
  warn.classList.toggle('hidden', !visible);
  if (!visible) return;
  warn.classList.toggle('critical', st.stage >= 2);
  warn.textContent = st.stage === 1
    ? '⚠ 机体冒烟 · 穿过绿色维修环或降落检修'
    : `🔥 机体起火 · 立即迫降 / 维修环（${Math.ceil(st.fireTimer)} 秒）`;
}

/** 受损时在右侧通知栈显示最近绿色维修环的方位与距离（不占中间视野） */
function updateRepairGuide() {
  const chip = el('repair-guide');
  if (!chip) return;
  const st = playerDamage?.getState();
  const visible = phase === 'flying' && !crashed && st && st.stage >= 1;
  chip.classList.toggle('hidden', !visible);
  if (!visible) return;
  const list = supply?.getRepairPoints?.() || [];
  if (!flight?.pos || !list.length) {
    chip.textContent = '🛠 寻找绿色维修环，或就近降落检修';
    return;
  }
  let best = null, bestD = Infinity;
  for (const p of list) {
    const d = p.pos.distanceTo(flight.pos);
    if (d < bestD) { bestD = d; best = p; }
  }
  if (!best || bestD > 16000) {
    chip.textContent = '🛠 附近暂无维修环，可就近降落检修';
    return;
  }
  const dx = best.pos.x - flight.pos.x, dz = best.pos.z - flight.pos.z;
  const targetYaw = Math.atan2(-dx, -dz);
  let diff = targetYaw - (flight.yaw || 0);
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  const dir = Math.abs(diff) < 0.32 ? '正前方'
    : (Math.abs(diff) < 1.15 ? (diff > 0 ? '左前方' : '右前方')
      : (Math.abs(diff) < 2.3 ? (diff > 0 ? '左侧' : '右侧') : (diff > 0 ? '左后方' : '右后方')));
  const dist = bestD >= 1000 ? `${(bestD / 1000).toFixed(1)} 公里` : `${Math.round(bestD)} 米`;
  const dy = best.pos.y - flight.pos.y;
  const alt = Math.abs(dy) > 60 ? (dy > 0 ? ' 偏高' : ' 偏低') : '';
  chip.textContent = `🛠 维修环 ${dir} ${dist}${alt} · 对准绿色光环穿过`;
}

/** 手动进近引导：离地高度 / 升降速度 / 就近跑道或平地降落点 / 起降配置，边缘显示 */
function updateLandingGuide() {
  const box = el('landing-guide');
  if (!box) return;
  const agl = flight && world ? flight.pos.y - world.groundHeight(flight.pos.x, flight.pos.z) : 9999;
  const visible = phase === 'flying' && !crashed && flight && !flight.onGround && agl < 280;
  box.classList.toggle('hidden', !visible);
  if (!visible) return;
  const vs = flight.verticalSpeed || 0;
  const sink = -vs;
  const danger = (agl < 90 && sink > 6) || (agl < 40 && sink > 4.2) || flight.stall;
  box.classList.toggle('danger', danger);
  box.classList.toggle('good', !danger && agl < 120 && sink >= 1.2 && sink <= 4.2 && flight.gear >= 0.5);
  const rw = nearestRunway(world?.map?.airports, flight.pos.x, flight.pos.z);
  let targetLine = '';
  if (rw && rw.dist < 7000) {
    const d = Math.round(rw.dist);
    const side = Math.abs(rw.cross) < 120 ? '对正跑道' : (rw.cross > 0 ? '偏左' : '偏右');
    const distTxt = d >= 1000 ? `${(d / 1000).toFixed(1)} 公里` : `${d} 米`;
    const gs = flight.ils?.active ? (flight.ils.gs > 0.25 ? ' · 高于下滑道' : flight.ils.gs < -0.25 ? ' · 低于下滑道' : ' · 下滑道正常') : '';
    targetLine = `跑道 ${distTxt} · ${side}${gs}`;
  } else {
    let best = null, bestD = Infinity;
    for (const s of world?.flatSpots || []) {
      const d = Math.hypot(s.x - flight.pos.x, s.z - flight.pos.z);
      if (d < bestD) { bestD = d; best = s; }
    }
    targetLine = best && bestD < 6000
      ? `非跑道 · 平地降落点 ${(bestD / 1000).toFixed(1)} 公里（绿色圆环）`
      : '非跑道 · 寻找绿色平地圆环或返回机场';
  }
  const gear = flight.gear >= 0.5 ? '<em>起落架 ✓</em>' : '<i>起落架未放</i>';
  const flap = flight.flaps > 0.2 ? '襟翼已放' : '襟翼收起';
  const hint = danger ? '拉平 / 补油门，避免重摔' : (sink > 4.2 ? '压低下沉率至 3 米/秒' : '保持 2～3 米/秒柔和接地');
  const vsTxt = Math.abs(vs) < 0.15 ? '升降平稳' : (vs > 0 ? `上升 ${vs.toFixed(1)} 米/秒` : `下沉 ${Math.abs(vs).toFixed(1)} 米/秒`);
  box.innerHTML =
    `<div class="lg-head"><span>离地高</span><b>${Math.max(0, Math.round(agl))} 米</b><span>${vsTxt}</span></div>` +
    `<div class="lg-row">${targetLine}</div>` +
    `<div class="lg-row">${gear} · ${flap} · ${hint}</div>`;
}

/** 维修结算：恢复本机血量并同步战损特效与护盾 */
function applySupplyRepair(info = {}) {
  if (!enemy) return false;
  const amount = info.fullRepair ? enemy.playerMaxHp : (info.amount || 1);
  const r = enemy.repairPlayerPlane(amount);
  if (r.repaired > 0) {
    playerDamage?.sync(enemy.playerHp, enemy.playerMaxHp, aircraft?.root, aircraft?.config, { force: true });
    if (flight) flight.refuelShieldTimer = Math.max(flight.refuelShieldTimer || 0, 2.5);
  }
  updateEnemyHUD();
  return r.repaired > 0;
}

/** 经过补给点：补满弹药，绿色维修环修复机体战损（地面点同时加油/全修并给短时护盾） */
function handleSupplyCollected(info = {}) {
  sfx.cue('decoy');
  if (info.pos) missiles?.spawnBurst(info.pos, 1.0);
  const isGroundPoint = info.kind === 'ground';
  const isHost = !info.who || info.who === 'host';
  // 主机端只给本机结算；客机的地面补给由主机回放事件给客机端自行结算
  if (isGroundPoint && isHost) {
    if (flight) { flight.fuel = 1; flight.refuelShieldTimer = 3.5; }
  }
  const repaired = info.repair && isHost ? applySupplyRepair(info) : false;
  if (info.repair && repaired) {
    if (flightStats) flightStats.repairs += 1;
    showAlert(info.fullRepair ? '🛠 机场维修完成：机体战损已全部修复！' : '🛠 维修完成：机体战损恢复 1 点！', 1800);
    cockpitAlerts?.onStage(playerDamage?.stage ?? 0);
    voice.say('机体已修复', { priority: true });
  } else if (!info.repair) {
    showAlert(isGroundPoint ? '⛽ 机场补给完成：燃油与弹药已补满，护盾保护中！' : '📦 补给完成：弹药已补满！', 1600);
    voice.say(isGroundPoint ? '地面补给完成' : '弹药补满', { priority: false });
  }
  if (mp?.active && mp.role === 'host') {
    mp.events.push({
      type: 'supply', who: info.who || 'host', kind: info.kind || 'air',
      pos: info.pos ? info.pos.toArray() : null,
      repair: !!info.repair, fullRepair: !!info.fullRepair, amount: info.amount || 1
    });
  }
  updateBoostMissileHUD();
}

/** 空中加油对接完成 */
function handleRefuelDone(info = {}) {
  sfx.cue('decoy');
  if (info.pos) missiles?.spawnBurst(info.pos, 1.1);
  showAlert('⛽ 空中加油完成：燃油已补满，护盾保护中！', 1800);
  voice.say('空中加油完成', { priority: true });
  if (mp?.active && mp.role === 'host') {
    mp.events.push({ type: 'refuel', who: info.who || 'host', pos: info.pos ? info.pos.toArray() : null });
  }
  updateBoostMissileHUD();
}

function updateRefuelHUD() {
  const e = el('refuel-status');
  if (!e) return;
  const shielded = (flight?.refuelShieldTimer || 0) > 0;
  const docking = !!refuel?.docking;
  const show = phase === 'flying' && (shielded || docking);
  e.classList.toggle('hidden', !show);
  if (!show) return;
  if (docking) {
    const pct = Math.round((refuel.dockTimer / (flight?.mode?.refuelSeconds || 2.8)) * 100);
    e.textContent = `⛽ 空中加油对接中 ${pct}% · 护盾保护`;
  } else {
    e.textContent = `🛡 补给护盾保护中 ${Math.ceil(flight.refuelShieldTimer)}s`;
  }
}

function updateBoostMissileHUD() {
  const b = el('btn-boost'), bv = el('boost-val');
  if (flight && b) {
    if (flight.boostTimer > 0) {
      bv.textContent = `${Math.ceil(flight.boostTimer)}s`;
      b.classList.add('active'); b.classList.remove('warn');
    } else if (flight.boostCooldown > 0) {
      bv.textContent = `CD ${Math.ceil(flight.boostCooldown - 6)}`;
      b.classList.remove('active'); b.classList.add('warn');
    } else {
      bv.textContent = 'READY';
      b.classList.remove('active', 'warn');
    }
  }
  const flying = phase === 'flying' && !!flight && !crashed && !chute && !flight.ejected;
  const loadout = aircraftLoadout(flight?.config || PLANES.find(p => p.id === store.plane) || PLANES[0]);
  const m = el('btn-missile'), mv = el('missile-val'), gun = el('btn-gun');
  const bomb = el('btn-bomb'), bombVal = el('bomb-val'), fb = el('btn-flare'), fv = el('flare-val');
  if (missiles) {
    const showGuided = flying && loadout.missile;
    m?.classList.toggle('hidden', !showGuided);
    gun?.classList.toggle('hidden', !showGuided);
    bomb?.classList.toggle('hidden', !(flying && loadout.bomb));
    fb?.classList.toggle('hidden', !(flying && loadout.flare));
    const tc = el('target-count');
    if (tc) {
      tc.classList.toggle('hidden', !(flying && (loadout.missile || loadout.bomb)));
      tc.textContent = loadout.missile
        ? `🎯 ${missiles.getTargets().length} 个可打击目标`
        : '🛢️ 自由落体投放';
    }
    const sw = el('switches');
    if (sw) {
      const visibleBtns = [...sw.querySelectorAll('.sw-btn')].filter(btn => !btn.classList.contains('hidden')).length;
      // 全部可见按钮始终排成紧凑一排，靠缩小按键而非折行占满视野
      sw.style.setProperty('--sw-cols', String(visibleBtns || 5));
    }
    const dock = el('combat-dock');
    if (dock) {
      const visibleCombat = [...dock.querySelectorAll('.sw-btn')].filter(btn => !btn.classList.contains('hidden')).length;
      dock.classList.toggle('hidden', visibleCombat === 0);
    }
    if (showGuided && mv) mv.textContent = missiles.unlimited ? '∞' : String(missiles.ammo);
    const gv = el('gun-val');
    if (showGuided && gv) gv.textContent = missiles.unlimited ? 'HOLD' : String(missiles.gunAmmo);
    if (bomb && !bomb.classList.contains('hidden') && bombVal) {
      const cd = missiles.bombCooldown || 0;
      bombVal.textContent = missiles.unlimited
        ? (cd > 0 ? `CD ${cd.toFixed(1)}` : 'READY')
        : `${missiles.bombAmmo} 枚`;
      bomb.classList.toggle('active', cd <= 0 && (missiles.unlimited || missiles.bombAmmo > 0));
      bomb.classList.toggle('warn', cd > 0 || (!missiles.unlimited && missiles.bombAmmo <= 0));
    }
    if (fb && !fb.classList.contains('hidden') && fv) {
      const cd = Math.max(enemy?.flareCooldown || 0, missiles.flareCooldown || 0);
      fv.textContent = cd > 0 ? 'CD' : '∞';
      fb.classList.toggle('active', cd <= 0);
      fb.classList.toggle('warn', cd > 0);
    }
    const wb = el('btn-water'), wv = el('water-val');
    const showWater = flying && missionState?.mission?.kind === 'fire'
      && (flight?.config?.role === 'transport') && !missionState.fireExtinguished;
    wb?.classList.toggle('hidden', !showWater);
    if (showWater) {
      const on = missionState.waterSpray !== false;
      const pct = Math.round(missionState.fireProgress || 0);
      if (wv) wv.textContent = on ? `${pct}%` : 'OFF';
      wb.classList.toggle('active', on);
      wb.classList.toggle('warn', !on);
    }
  }
}

/* ---------- 敌军演习：创建 / 玩家状态 / 受击 / 干扰弹 / HUD ---------- */
function enemyPlayerState() {
  if (phase === 'ground' && ground?.active) {
    const walking = ground.mode === 'walk';
    const p = walking ? ground.character.position : ground.driven?.position;
    if (!p) return null;
    return {
      flying: false, alive: true, pos: p, yaw: ground.yaw || 0, speed: ground.speed || 0, pitch: 0,
      ground: true, onFoot: walking,
      onFootPos: ground.character.position,
      vehiclePos: walking ? null : (ground.driven?.position || null),
      onFootAir: !!ground.airborne, onFootJumpY: ground.jumpY || 0
    };
  }
  if (!flight) return null;
  const onGround = !!flight.onGround;
  return {
    flying: true, alive: !crashed, pos: flight.pos, yaw: flight.yaw, speed: flight.speed, pitch: flight.pitch,
    ground: onGround, onFoot: false, onFootPos: null,
    vehiclePos: onGround ? flight.pos : null, onFootAir: false, onFootJumpY: 0
  };
}

function flashDamage() {
  const now = performance.now();
  if (now - lastHitFlashAt < 120) return;
  lastHitFlashAt = now;
  const f = el('damage-flash');
  if (!f) return;
  f.classList.remove('show');
  void f.offsetWidth;
  f.classList.add('show');
  clearTimeout(flashDamage._t);
  flashDamage._t = setTimeout(() => f.classList.remove('show'), 320);
}

function disposeEnemy() {
  if (enemy) {
    try { enemy.dispose(); } catch (e) { console.warn('enemy dispose', e); }
    enemy = null;
  }
  if (world) world.enemy = null;
  enemyHudSig = '';
}

/** 在起始机位周边 190~290m 选一处避开跑道/停放设备的平坦地作为敌军营地，避免开局贴脸挨打 */
function pickEnemyCamp(startPt) {
  const sx = startPt?.x || 0, sz = startPt?.z || 0;
  const gh = (x, z) => world.groundHeight(x, z);
  const items = world.groundInteractables || [];
  let best = null, bestScore = -Infinity;
  for (const dist of [210, 245, 185, 280]) {
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2 + 0.18;
      const x = sx + Math.cos(a) * dist, z = sz + Math.sin(a) * dist;
      if (world.isOverRunway?.(x, z)) continue;
      const y0 = gh(x, z);
      let flat = 0;
      for (const [dx, dz] of [[40, 0], [-40, 0], [0, 40], [0, -40], [60, 60], [-60, -60]]) {
        flat = Math.max(flat, Math.abs(gh(x + dx, z + dz) - y0));
      }
      let nearItem = Infinity;
      for (const it of items) {
        const p = it.position;
        if (p) nearItem = Math.min(nearItem, Math.hypot(p.x - x, p.z - z));
      }
      // 优先：平坦、离停放设备远、离跑道边缘远
      const score = -flat * 2.5 + Math.min(nearItem, 120) * 0.35 - Math.abs(dist - 225) * 0.08;
      if (score > bestScore) { bestScore = score; best = { x, y: y0, z }; }
    }
  }
  return best || { x: sx + 210, y: gh(sx + 210, sz), z: sz };
}

/** 按首页敌军开关与难度创建 EnemySystem（camp = 远离起点的敌军营地，僚机在我方空域待命） */
function setupEnemy(startPt) {
  disposeEnemy();
  if (!store.enemyEnabled) { updateEnemyHUD(); return; }
  const level = ENEMY_LEVELS[store.enemyLevel] || ENEMY_LEVELS.normal;
  const camp = pickEnemyCamp(startPt);
  enemy = new EnemySystem({
    scene, world, level, fx: world.damageFX, camp,
    burst: (p, s) => missiles?.spawnBurst(p, s),
    hooks: {
      onPlayerHit: (info) => {
        sfx.cue('impact');
        flashDamage();
        if (flightStats) flightStats.damageTaken += 1;
        playerDamage?.sync(info.hp, info.maxHp, aircraft?.root, aircraft?.config, { source: info.source });
        const src = info.source === 'enemy-missile' ? '导弹' : info.source === 'enemy-gun' ? '机炮' : '敌军';
        const stageTxt = info.stage === 2 ? ' · 起火迫降！' : info.stage === 1 ? ' · 机体冒烟' : '';
        showAlert(`💢 机体被${src}击中！剩余 ${info.hp}/${info.maxHp}${stageTxt}`, 1500);
        voice.subtitle(`机体受损，还剩 ${info.hp} 点`);
        markEvent(flightLog, flightElapsed, `被${src}击中`);
      },
      onPlayerKilled: (source) => {
        playerDamage?.markDestroyed();
        triggerCrash(source === 'enemy-missile' ? '被敌军导弹击落' : '被敌机击落');
      },
      onWingmanDown: (w, st) => {
        sfx.explode();
        showAlert(`💥 僚机 ${w.name} 被击落！稍后会有僚机来支援`, 1800);
        voice.say('僚机被击落', { priority: true });
        markEvent(flightLog, flightElapsed, `僚机 ${w.name} 被击落`);
      },
      onWingmanHit: (w, hp, max) => { sfx.cue('impact'); voice.subtitle(`僚机 ${w.name} 受损 ${hp}/${max}`); },
      onWingmanUp: (w) => { showAlert(`✈ 僚机 ${w.name} 重新归队`, 1500); },
      onAllyKill: (ref) => {
        voice.chime('ok');
        store.stars += 1;
        save(store);
        renderMenu();
        showAlert(`🎯 僚机击毁 ${ref.name}！ ★+1`, 1600);
        markEvent(flightLog, flightElapsed, `僚机击毁 ${ref.name}`);
      },
      onExplosion: (pos, scale, type) => {
        const now = performance.now();
        if (now - lastExplodeSfx > 140) { lastExplodeSfx = now; sfx.explode(); }
      },
      onThreat: (info) => {
        if (info.targetType !== 'player') return;
        const now = performance.now();
        if (now - threatVoiceAt > 5200) {
          threatVoiceAt = now;
          threatAlarmAt = now;
          sfx.cue('alarm');
          voice.say('导弹来袭，快放干扰弹', { priority: true });
        }
      },
      onFlareFired: (player) => { sfx.cue('flare'); missiles?.spawnFlareVisual(player || flight); },
      isInvulnerable: () => (flight?.refuelShieldTimer || 0) > 0,
      onWingFire: () => {
        const now = performance.now();
        if (now - lastWingFireSfx > 900) { lastWingFireSfx = now; sfx.cue('missile'); }
      },
      onEnemyFire: () => {
        const now = performance.now();
        if (now - lastEnemyFireSfx > 220) { lastEnemyFireSfx = now; sfx.cue('enemyMissile'); }
      },
      onEnemyGun: (src, from, hit, source) => {
        const now = performance.now();
        if (now - lastEnemyGunSfx > 90) {
          lastEnemyGunSfx = now;
          sfx.cue(source === 'soldier' ? 'rifle' : 'enemyGun');
        }
      },
      onGroundHit: (info) => handleGroundHit(info)
    }
  });
  world.enemy = enemy;
  threatVoiceAt = 0; threatAlarmAt = 0; nearWarnAt = 0;
  showAlert(`⚔ 敌军演习开始 · ${level.icon} ${level.name}（战损比目标 ${level.targetRatio}）`, 2200);
}

/** 敌兵/敌机打中地面上的小机长或车辆 */
function handleGroundHit(info) {
  if (ground?.active) {
    const r = ground.takeHit(info || {});
    if (r?.down) {
      showAlert('💥 被敌军击中！已经撤回飞机旁休息，体力恢复啦', 2400);
      voice.say('被击中', { priority: true });
    } else if (r?.hit) {
      flashDamage();
      sfx.cue('impact');
      showAlert(`💢 被敌军打中了！体力 ${r.hp}/${r.maxHp}`, 1200);
      voice.subtitle(`被击中了，还剩 ${r.hp} 点体力`);
    }
    updateGroundHUD();
    return;
  }
  if (enemy && phase === 'flying') enemy._damagePlayerPlane?.(info?.damage || 1, info?.source || 'soldier', info?.pos || null);
}

/** 相对机头方位角（0 正前，正数偏左）转成孩子能懂的方位词 */
function dirLabel(rel) {
  const a = Math.abs(rel);
  if (a < 0.6) return '正前方';
  if (a > Math.PI - 0.7) return '正后方';
  const side = rel > 0 ? '左' : '右';
  return a < 1.95 ? `${side}侧` : `${side}后方`;
}

function fireFlares() {
  if (mp?.active && mp.role === 'guest') { mp.queueGuestAction('flare'); return { ok: true }; }
  if (phase !== 'flying' || !flight || crashed) return null;
  const r = enemy ? enemy.useFlares(flight) : missiles?.fireFlares(flight);
  if (!r) return null;
  if (!r.ok) {
    if (r.reason === 'cooldown') voice.subtitle('干扰弹冷却中，稍等一下');
    return r;
  }
  if (!enemy) sfx.cue('flare');
  if (r.decoyed > 0) {
    sfx.cue('decoy');
    showAlert(`✨ 干扰弹诱骗了 ${r.decoyed} 枚导弹！`, 1500);
    voice.subtitle('干扰弹成功诱骗导弹');
  } else if (r.total > 0) {
    sfx.cue('warn');
    showAlert('干扰弹发射！导弹没被骗到，快用摇杆急转！', 1600);
    voice.subtitle('导弹没被骗到，快急转弯');
  } else {
    showAlert('✨ 干扰弹发射！', 1000);
    voice.subtitle('发射干扰弹');
  }
  if (flightStats) flightStats.flares += 1;
  markEvent(flightLog, flightElapsed, '发射干扰弹');
  if (mp?.active && mp.role === 'host') mp.events.push({ type: 'flare', who: 'host' });
  updateBoostMissileHUD();
  return r;
}

/** 前方可打击目标进入射程检测（与导弹/机炮锁定锥保持同一判定） */
function findInRangeTarget() {
  if (!missiles || !flight || phase !== 'flying' || !missiles.unlimited) return null;
  const yaw = flight.yaw || 0, pitch = flight.pitch || 0;
  const fwd = new THREE.Vector3(
    -Math.sin(yaw) * Math.cos(pitch),
    Math.sin(pitch),
    -Math.cos(yaw) * Math.cos(pitch)
  );
  let best = null, bestScore = Infinity;
  for (const t of missiles.getTargets()) {
    const to = t.position.clone().sub(flight.pos);
    const d = to.length();
    if (d > LOCK_RANGE * (t.kind === 'traffic' ? 1.35 : 1) || d < 1) continue;
    const cos = to.dot(fwd) / d;
    if (cos < LOCK_COS) continue;
    const score = d * (1.5 - cos);
    if (score < bestScore) {
      bestScore = score;
      best = { target: t, dist: d, cos, gun: d <= GUN_RANGE && cos >= GUN_COS };
    }
  }
  return best;
}

/** 射程提示：无论敌军模式是否开启，只要有可打击目标进入前方锁定锥就高亮提示 + 锁定音效 */
function updateRangeHint() {
  const box = el('range-hint');
  const gbox = el('ground-range-hint');
  const now = performance.now();

  // 空中飞行：前方锁定锥内的目标
  if (phase === 'flying' && flight && !crashed && !chute) {
    const inRange = findInRangeTarget();
    box?.classList.toggle('hidden', !inRange);
    gbox?.classList.add('hidden');
    if (!inRange) {
      lastRangeSig = '';
      lastRangeTargetId = null;
      return;
    }
    const weapon = inRange.gun ? '导弹 / 机炮' : '导弹';
    const sig = `${inRange.target.id}|${weapon}|${Math.round(inRange.dist / 25)}`;
    if (sig !== lastRangeSig) {
      lastRangeSig = sig;
      const compact = window.innerWidth < 1180 || window.innerHeight < 600;
      el('range-text').textContent = compact
        ? `🎯 ${Math.round(inRange.dist)} 米 · 可发射${weapon}`
        : `🎯 进入射程：${inRange.target.name} · ${Math.round(inRange.dist)} 米 · 可发射${weapon}`;
    }
    box?.classList.toggle('gun', !!inRange.gun);
    if (inRange.target.id !== lastRangeTargetId && now - rangeLockAt > 1000) {
      lastRangeTargetId = inRange.target.id;
      rangeLockAt = now;
      sfx.cue('lock');
      voice.subtitle('目标进入射程，可以开火');
    }
    return;
  }
  box?.classList.add('hidden');

  // 地面步行 / 车载武器：发现可打击目标或进入射程时同样给出明显提示与音效
  if (phase === 'ground' && ground?.active) {
    let target = null, dist = 0, hint = '', isGun = false;
    const cfg = ground.mode === 'vehicle' ? ground.vehicleCfg : null;
    if (cfg?.weapon) {
      target = ground.lastAim?.target || null;
      if (target?.position) {
        dist = target.position.distanceTo(ground.driven?.position || target.position);
        if (dist > (cfg.range || 1800)) target = null;
      }
      if (target) hint = `🎯 ${cfg.weapon === 'missile' ? '导弹锁定' : '机枪瞄准'}：${target.name} · ${Math.round(dist)} 米 · 可开火`;
      isGun = cfg.weapon === 'gun';
    } else {
      let bestD = 60;
      for (const t of ground._targetPool()) {
        if (!t.position) continue;
        const d = Math.hypot(t.position.x - ground.character.position.x, t.position.z - ground.character.position.z);
        if (d < bestD) { bestD = d; target = t; dist = d; }
      }
      if (target) hint = `🎯 发现可打击目标：${target.name} · ${Math.round(dist)} 米 · 可打击 / 开枪 / 投掷`;
    }
    gbox?.classList.toggle('hidden', !target);
    if (!target) {
      lastGroundRangeSig = '';
      lastGroundRangeTargetId = null;
      return;
    }
    const sig = `${target.id}|${Math.round(dist / 10)}|${hint.slice(0, 6)}`;
    if (sig !== lastGroundRangeSig) {
      lastGroundRangeSig = sig;
      el('ground-range-text').textContent = hint;
    }
    gbox?.classList.toggle('gun', isGun);
    if (target.id !== lastGroundRangeTargetId && now - groundRangeAt > 1200) {
      lastGroundRangeTargetId = target.id;
      groundRangeAt = now;
      sfx.cue('lock');
      voice.subtitle('发现目标，可以攻击');
    }
    return;
  }
  gbox?.classList.add('hidden');
}

/** 敌军 HUD：左侧战况面板 + 顶部威胁警告条 */
function updateEnemyHUD() {
  const panel = el('enemy-panel'), bar = el('threat-bar');
  if (!panel || !bar) return;
  const active = !!enemy && (phase === 'flying' || phase === 'ground');
  panel.classList.toggle('hidden', !active);
  if (!active) {
    bar.classList.add('hidden');
    bar.classList.remove('danger', 'near');
    el('enemy-indicators')?.classList.add('hidden');
    enemyHudSig = '';
    enemyArrowSig = '';
    return;
  }
  const st = enemy.getStats(enemyPlayerState());
  const now = performance.now();
  const threatTxt = st.threat ? `${dirLabel(st.threat.rel)} ${Math.round(st.threat.dist)} 米` : '';

  // 警告条在飞行时挂在通知栈里、地面时挂到地面 HUD（避免与横幅重叠）
  const barHost = phase === 'ground' ? el('ground-hud') : el('hud-notices');
  if (barHost && bar.parentElement !== barHost) barHost.appendChild(bar);

  // ---- 威胁警告条 ----
  let barTxt = '', barCls = '';
  if (st.threat) {
    barTxt = `🚀 导弹来袭 · ${threatTxt} · 发射干扰弹或急转躲避！`;
    barCls = 'danger';
    if (now - threatAlarmAt > 950) { threatAlarmAt = now; sfx.cue('alarm'); }
  } else if (st.wingThreat) {
    barTxt = `🚀 敌导弹追击僚机 ${st.wingThreat.name} · ${Math.round(st.wingThreat.dist)} 米`;
    barCls = 'danger';
  } else if (st.near && st.near.kind === 'plane' && st.near.dist < 1500) {
    barTxt = `⚠ 敌机接近 · ${st.near.name} ${Math.round(st.near.dist)} 米`;
    barCls = 'near';
    if (now - nearWarnAt > 2600) { nearWarnAt = now; sfx.cue('warn'); }
  } else if (st.near && (st.near.kind === 'soldier' || st.near.kind === 'vehicle') && st.near.dist < 140) {
    barTxt = `⚠ ${st.near.kind === 'vehicle' ? '敌军战车' : '敌军'}接近 · ${Math.round(st.near.dist)} 米 · 按「打击」或「投掷」反击`;
    barCls = 'near';
    if (now - nearWarnAt > 2600) { nearWarnAt = now; sfx.cue('warn'); }
  }
  bar.classList.toggle('hidden', !barTxt);
  bar.classList.toggle('danger', barCls === 'danger');
  bar.classList.toggle('near', barCls === 'near');
  el('threat-text').textContent = barTxt;

  // ---- 战况面板（按特征串比对，变化才写 DOM） ----
  const hpPct = Math.max(0, Math.min(100, Math.round(st.playerHp / st.playerMaxHp * 100)));
  const sig = [st.levelId, st.kills, st.losses, st.playerHp, st.playerMaxHp, playerDamage?.stage || 0, st.fightersAlive, st.fightersTotal, st.soldiersAlive, st.soldiersTotal,
    st.barrelsAlive, st.barrelsTotal, st.vehiclesAlive, st.vehiclesTotal, st.wingmenAlive, st.wingmenTotal].join('|');
  if (sig !== enemyHudSig) {
    enemyHudSig = sig;
    el('ep-level').textContent = `${enemy.level.icon} 敌军 · ${st.levelName}`;
    el('ep-ratio').textContent = `${st.kills} : ${st.losses}`;
    el('ep-hp-fill').style.width = `${hpPct}%`;
    el('ep-hp-fill').classList.toggle('low', hpPct <= 34);
    const dmgIcon = playerDamage?.stage === 2 ? ' 🔥' : playerDamage?.stage === 1 ? ' 💨' : '';
    el('ep-hp-val').textContent = `${st.playerHp}/${st.playerMaxHp}${dmgIcon}`;
    el('ep-planes').textContent = `${st.fightersAlive}/${st.fightersTotal}`;
    el('ep-wings').textContent = `${st.wingmenAlive}/${st.wingmenTotal}`;
    el('ep-soldiers').textContent = `${st.soldiersAlive}/${st.soldiersTotal}`;
    el('ep-barrels').textContent = `${st.barrelsAlive}/${st.barrelsTotal}`;
    el('ep-vehicles').textContent = `${st.vehiclesAlive}/${st.vehiclesTotal}`;
    el('ep-flares').textContent = st.flareUnlimited ? '∞ 无限' : `${st.flareCharges}/${st.flareMax}`;
    el('ep-flares').title = '干扰弹无限，仅 1 秒发射冷却';
  }
  updateEnemyArrows();
}

/** 画面中央轻量小箭头：每架存活敌机一枚，指向其相对当前镜头的水平方位并显示距离 */
function updateEnemyArrows() {
  const root = el('enemy-indicators'), layer = el('enemy-arrow-layer'), chip = el('enemy-count-chip');
  if (!root || !layer || !chip) return;
  const show = !!enemy && (phase === 'flying' || phase === 'ground');
  if (!show) {
    root.classList.add('hidden');
    enemyArrowSig = '';
    enemyArrowsTick = 0;
    return;
  }
  // 每 3 帧更新一次箭头坐标与距离文本，隐藏/显示仍立即生效
  if (enemyArrowsTick++ % 3 !== 0) return;
  root.classList.remove('hidden');
  const live = enemy.fighters.filter(f => f.alive && f.spawnDelay <= 0);
  const ids = live.map(f => f.id).join(',');
  if (ids !== enemyArrowSig) {
    enemyArrowSig = ids;
    layer.innerHTML = live.map(f =>
      `<div class="enemy-arrow" data-id="${f.id}"><svg viewBox="0 0 20 20"><path d="M10 1.5 17.5 18 10 14 2.5 18Z" fill="currentColor"/></svg><span class="ea-dist"></span></div>`
    ).join('');
  }
  const vw = window.innerWidth, vh = window.innerHeight;
  const cx = vw / 2, cy = vh / 2;
  const R = Math.min(vw * 0.30, vh * 0.26, 220);
  // 计数胶囊位置由 CSS 按视口实时计算，避免旋转/缩放后残留旧坐标而越界
  chip.style.removeProperty('top');
  chip.textContent = `✈ 敌机 ${live.length}`;
  camera.getWorldDirection(_arrowCamDir);
  const fl = Math.hypot(_arrowCamDir.x, _arrowCamDir.z) || 1;
  const ux = _arrowCamDir.x / fl, uz = _arrowCamDir.z / fl;
  const rx = -uz, rz = ux; // 屏幕右方向（Three.js 右手系）
  const cam = camera.position;
  // 正前方射程内敌机箭头高亮为青绿色，配合射程提示一眼找到可锁定目标
  const inRangeIds = new Set();
  if (flight && missiles?.unlimited && phase === 'flying') {
    const yaw = flight.yaw || 0, pitch = flight.pitch || 0;
    const fwd = new THREE.Vector3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
    for (const f of live) {
      const to = f.pos.clone().sub(flight.pos);
      const d = to.length();
      if (d <= LOCK_RANGE && d >= 1 && to.dot(fwd) / d >= LOCK_COS) inRangeIds.add(f.id);
    }
  }
  for (const f of live) {
    const node = layer.querySelector(`[data-id="${f.id}"]`);
    if (!node) continue;
    node.classList.toggle('in-range', inRangeIds.has(f.id));
    const dx = f.pos.x - cam.x, dz = f.pos.z - cam.z;
    const dotF = dx * ux + dz * uz;
    const dotR = dx * rx + dz * rz;
    const ang = Math.atan2(dotR, dotF); // 0=正前(屏幕上方)，正=右
    const x = cx + Math.sin(ang) * R;
    const y = cy - Math.cos(ang) * R;
    node.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
    node.querySelector('svg').style.transform = `rotate(${ang.toFixed(3)}rad)`;
    const dist = Math.hypot(dx, f.pos.y - cam.y, dz);
    node.classList.toggle('near', dist < 700);
    const dEl = node.querySelector('.ea-dist');
    const dTxt = dist >= 1000 ? `${(dist / 1000).toFixed(1)}公里` : `${Math.round(dist)}米`;
    if (dEl && dEl.textContent !== dTxt) dEl.textContent = dTxt;
  }
}

/* ---------- 自动导航 / 掉头 / 降落 / 多跑道选择 ---------- */
function populateNavSelectors() {
  const apSel = el('nav-airport'), rwSel = el('nav-runway');
  if (!apSel || !rwSel || !world) return;
  const aps = world.map.airports;
  if (!aps.some(a => a.id === selectedRunway.airport)) {
    selectedRunway = { airport: aps[0].id, index: 0 };
  }
  apSel.innerHTML = '';
  for (const ap of aps) {
    const o = document.createElement('option');
    o.value = ap.id;
    o.textContent = `${ap.code} · ${ap.name}`;
    apSel.appendChild(o);
  }
  apSel.value = selectedRunway.airport;
  const fillRunways = () => {
    const ap = aps.find(a => a.id === apSel.value) || aps[0];
    const rws = ap.runways?.length ? ap.runways : [{ name: '主跑道' }];
    if (selectedRunway.index >= rws.length) selectedRunway.index = 0;
    rwSel.innerHTML = '';
    rws.forEach((r, i) => {
      const o = document.createElement('option');
      o.value = String(i);
      o.textContent = `${r.name} · ${r.length || ap.runwayLength}m`;
      rwSel.appendChild(o);
    });
    rwSel.value = String(selectedRunway.index);
    selectedRunway.airport = ap.id;
  };
  fillRunways();
  apSel.onchange = () => { fillRunways(); save(store); };
  // 平地降落点按与当前飞机的距离排序，支持平地机型可任选
  const fsSel = el('nav-flatspot');
  if (fsSel) {
    const flatCapable = canFlatLand(flight?.config);
    const fp = flight?.pos || { x: aps[0].x, z: aps[0].z };
    const spots = (world.flatSpots || []).slice().sort((a, b) =>
      Math.hypot(a.x - fp.x, a.z - fp.z) - Math.hypot(b.x - fp.x, b.z - fp.z));
    fsSel.innerHTML = '';
    if (!flatCapable) {
      const o = document.createElement('option');
      o.value = ''; o.textContent = '当前机型需跑道降落';
      fsSel.appendChild(o);
      fsSel.disabled = true;
    } else if (!spots.length) {
      const o = document.createElement('option');
      o.value = ''; o.textContent = '附近暂无标记平地';
      fsSel.appendChild(o);
      fsSel.disabled = true;
    } else {
      fsSel.disabled = false;
      spots.forEach((s, i) => {
        const o = document.createElement('option');
        o.value = String(i);
        const d = Math.round(Math.hypot(s.x - fp.x, s.z - fp.z));
        o.textContent = `${s.name} · ${(d / 1000).toFixed(1)}公里`;
        fsSel.appendChild(o);
      });
    }
  }
  rwSel.onchange = () => {
    selectedRunway = { airport: apSel.value, index: Number(rwSel.value) };
    const r = getRunwayInfo(aps.find(a => a.id === apSel.value), selectedRunway.index);
    if (flight && r) {
      flight.nav.targetAirport = selectedRunway.airport;
      flight.nav.targetRunway = selectedRunway.index;
      flight.ilsTarget = { x: r.threshold.x, z: r.threshold.z, heading: r.heading, elevation: r.ap.elevation || 0 };
    }
  };
}

function updateNavHUD() {
  const box = el('nav-status'), txt = el('nav-status-text');
  if (!box || !txt) return;
  const n = flight?.nav;
  const on = phase === 'flying' && n && n.mode !== 'off' && !ground?.active;
  box.classList.toggle('hidden', !on);
  if (on) txt.textContent = n.message || '导航接通';
}

function runNavAction(action) {
  if (!flight || !nav || phase !== 'flying') return;
  world.clearLandingZone();
  el('quick-land')?.classList.remove('active');
  if (action === 'turn') {
    nav.startTurnaround(flight);
    showAlert('↩ 自动掉头中', 1400);
    voice.subtitle('自动掉头');
  } else if (action === 'cruise' || action === 'land') {
    nav.startCruise(flight, selectedRunway.airport, selectedRunway.index, action === 'land');
    const r = getRunwayInfo(world.map.airports.find(a => a.id === selectedRunway.airport), selectedRunway.index);
    if (r) flight.ilsTarget = { x: r.threshold.x, z: r.threshold.z, heading: r.heading, elevation: r.ap.elevation || 0 };
    showAlert(action === 'land' ? '🛬 自动降落程序启动' : '∞ 无限巡航已接通', 1500);
    voice.subtitle(action === 'land' ? '自动降落开始' : '自动巡航接通');
  } else {
    nav.cancel(flight);
    showAlert('导航已关闭', 1100);
    voice.subtitle('导航已关闭');
  }
  updateNavHUD();
}

/** 一键就近降落：搜索最近平坦区域（含命名平地降落点），点亮安全区并自动引导接地刹停 */
function runQuickLand(forcedSpot = null) {
  if (phase !== 'flying' || !flight || crashed) return;
  const spot = forcedSpot || world.findFlatLandingSpot(flight.pos, flight.yaw, {
    flatCapable: canFlatLand(flight.config)
  });
  if (!spot) {
    showAlert('附近没有足够平坦的降落点，请继续飞行寻找', 1800);
    voice.subtitle('未找到平坦降落点');
    return;
  }
  world.showLandingZone(spot);
  nav.startQuickLand(flight, spot);
  el('quick-land')?.classList.add('active');
  showAlert(`🛬 一键降落 → ${spot.name}`, 1800);
  voice.subtitle('一键降落开始');
  updateNavHUD();
}

el('quick-land').addEventListener('pointerdown', (e) => {
  e.preventDefault(); e.stopPropagation();
  runQuickLand(null);
});
el('nav-quickland').onclick = () => { show('nav-modal', false); runQuickLand(); };
el('nav-flatland').onclick = () => {
  show('nav-modal', false);
  if (!canFlatLand(flight?.config)) {
    showAlert('🌿 当前机型需要跑道降落，换用小型/公务/战斗机可体验平地降落', 2200);
    return;
  }
  const spots = (world.flatSpots || []).slice().sort((a, b) =>
    Math.hypot(a.x - flight.pos.x, a.z - flight.pos.z) - Math.hypot(b.x - flight.pos.x, b.z - flight.pos.z));
  const idx = Number(el('nav-flatspot')?.value ?? 0);
  const spot = spots[idx] || spots[0];
  if (spot) runQuickLand(spot);
};

bindTap('nav-toggle', () => {
  if (phase !== 'flying' || ground?.active) return;
  populateNavSelectors();
  show('nav-modal', true);
});
bindTap('nav-close', () => show('nav-modal', false));
bindTap('nav-cancel', () => runNavAction('off'));
el('nav-cruise').onclick = () => { runNavAction('cruise'); show('nav-modal', false); };
el('nav-land').onclick = () => { runNavAction('land'); show('nav-modal', false); };
el('nav-turn').onclick = () => { runNavAction('turn'); show('nav-modal', false); };
el('nav-off').onclick = () => { runNavAction('off'); show('nav-modal', false); };

/* ---------- 首页 Tag 分类切换 ---------- */
{
  const tabs = document.querySelectorAll('.menu-tab');
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      const name = tab.dataset.tab;
      if (name === 'multiplayer' && !isUnlocked(store, 'features', 'mp')) {
        lockedAlert('features', 'mp');
        return;
      }
      sfx.cue('ui');
      const TAB_LABELS = {
        planes: '机型', vehicles: '汽车', controls: '操纵', missions: '任务',
        maps: '地图', view: '视角', voice: '语音', ammo: '弹药',
        enemy: '敌军', multiplayer: '联机', parent: '家长'
      };
      menuSay(`已打开${TAB_LABELS[name] || '设置'}页面`);
      activeMenuTab = name;
      document.body.dataset.menuTab = name;
      for (const t of tabs) t.classList.toggle('active', t === tab);
      for (const pane of document.querySelectorAll('.menu-tab-pane')) {
        pane.classList.toggle('active', pane.dataset.tab === name);
      }
      if (name === 'parent') {
        openParentGate();
        lastPreviewKey = '';
        refreshMenuPreview(true);
      } else {
        // 离开家长 Tab 立即重新上锁，孩子切回来无法直接看到设置
        el('parent-gate')?.classList.remove('hidden');
        el('parent-controls')?.classList.add('hidden');
      }
      if (name === 'planes') {
        if (store.startMode !== 'plane') { store.startMode = 'plane'; save(store); }
        const p = PLANES.find(x => x.id === store.plane) || PLANES[0];
        updateSpecs(p);
        el('preview-badge').textContent = '✈ 3D 机库预览';
        // 从汽车/地图等预览切回飞机时，必须重新装配当前机型，否则预览窗仍停留在上一类对象
        if (hangar.previewKind !== 'planes' || hangar.current?.id !== p.id) {
          selectHangarPlane(p);
        } else {
          hangar.resize();
        }
        renderMenu();
        scrollMenuSelection();
      } else {
        // 切到汽车 Tab 即代表以车辆/赛车开局，与「飞机」Tab 对称
        if (name === 'vehicles' && store.startMode === 'plane') {
          store.startMode = 'vehicle';
          save(store);
          renderMenu();
        }
        if (name === 'multiplayer') refreshMpUI();
        lastPreviewKey = '';
        refreshMenuPreview(true);
        scrollMenuSelection();
      }
      updateLaunchStart();
    });
  }
}

/** 把当前面板中已选中的条目滚动到可视区中央，切 Tag 或换选项后不会找不到选中项 */
function scrollMenuSelection() {
  const pane = document.querySelector('.menu-tab-pane.active');
  const active = pane?.querySelector('.pick-card.active') || pane?.querySelector('.mode-btn.active');
  if (!active) return;
  // 仅滚动 .menu-panel 内部容器，绝不触碰外层 .menu（弹窗整体固定）
  const panel = document.querySelector('.menu-panel');
  let node = active.parentElement;
  while (node && node !== document.body && node !== panel) {
    const ov = getComputedStyle(node).overflowY;
    if (/(auto|scroll)/.test(ov) && node.scrollHeight > node.clientHeight + 4) {
      const nr = node.getBoundingClientRect();
      const ar = active.getBoundingClientRect();
      const delta = (ar.top - nr.top) - (nr.height - ar.height) / 2;
      node.scrollTop = Math.max(0, node.scrollTop + delta);
    }
    node = node.parentElement;
  }
}

function planeConfigName(id) {
  return PLANES.find(p => p.id === id)?.name || '停放飞机';
}

/* ---------- 地面探索：人物步行 / 车辆驾驶 / 登上停放飞机 ---------- */
function ensureGround() {
  if (ground) return ground;
  ground = new GroundMode({
    scene, world, camera,
    getFlight: () => flight,
    onEvent: (type, data) => {
      if (type === 'explode') {
        explosion.trigger(data.pos, data.scale || 0.5);
        sfx.explode();
      } else if (type === 'ignite') {
        sfx.cue('molotov');
      } else if (type === 'step') {
        sfx.cue('step');
      } else if (type === 'land') {
        sfx.cue('land');
      } else if (type === 'board') {
        sfx.cue('board');
      } else if (type === 'boost') {
        sfx.cue('boost');
        voice.say('超级加速', { priority: true });
        showAlert('⚡ 车辆超级加速！', 1100);
      } else if (type === 'hit') {
        if (data.stage === 1) sfx.cue('smoke');
        else if (data.stage === 2) sfx.cue('fire');
        voice.subtitle(data.stage === 2 ? `${data.name} 着火啦` : `${data.name} 冒烟了`);
      } else if (type === 'kill') {
        const w = data.source === 'grenade' ? '手榴弹' : data.source === 'molotov' ? '燃烧瓶'
          : data.source === 'missile' ? '导弹' : data.source === 'vehicle-gun' ? '车载机枪' : '攻击';
        showAlert(`🎯 ${w}击毁 ${data.name}！`, 1500);
        voice.say(`${w}击毁 ${voiceTargetName(data.name)}`, { priority: true });
      }
    },
    onExit: () => {
      clearMoveKeys();
      ground.stop();
      show('ground-hud', false);
      show('cockpit', true);
      phase = 'flying';
      lastTime = performance.now();
      camDir.setView(store.view);
      camDir.snap(flight);
      voice.subtitle('回到驾驶舱');
    },
    onBoardPlane: (obj) => {
      const wp = new THREE.Vector3();
      obj.getWorldPosition(wp);
      const e = new THREE.Euler().setFromQuaternion(obj.getWorldQuaternion(new THREE.Quaternion()), 'YXZ');
      const data = obj.userData.groundInteractable || {};
      const planeId = data.planeId || null;
      if (planeId) { store.plane = planeId; save(store); }
      // 移除那架停放飞机，避免与即将生成的玩家飞机重叠成两架
      world.removeParkedPlane?.(obj);
      clearMoveKeys();
      ground.stop();
      show('ground-hud', false);
      show('cockpit', true);
      startMission({ x: wp.x, z: wp.z, yaw: e.y }, planeId);
      voice.say(`登上${voiceTargetName(planeConfigName(planeId))}`, { priority: true });
    }
  });
  return ground;
}

function toggleGroundMode() {
  if (mp?.active) { showAlert('联机时请先退出房间再进入地面探索', 1500); return; }
  if ((phase !== 'flying' && phase !== 'ground') || !flight) return;
  if (flight.ejected) {
    showAlert('这架飞机已无人，请登上停放飞机或返回机库', 1800);
    return;
  }
  clearMoveKeys();
  sfx.cue('board');
  if (ground?.active) {
    ground.stop();
    show('ground-hud', false);
    show('cockpit', true);
    phase = 'flying';
    lastTime = performance.now();
    camDir.setView(store.view);
    camDir.snap(flight);
    voice.subtitle('返回驾驶舱');
    return;
  }
  if (!flight.onGround) {
    showAlert('请先降落到地面，再下飞机', 1800);
    voice.subtitle('落地后才能下飞机');
    return;
  }
  // 在地面时自动帮孩子刹停，避免「还在滑跑」挡住下飞机入口
  if (flight.speed > 0.1) {
    flight.throttle = 0;
    flight.brakes = true;
    flight.reverse = false;
    flight.speed = 0;
    flight.vel.set(0, 0, 0);
  }
  nav?.cancel(flight);
  const gm = ensureGround();
  gm.start();
  phase = 'ground';
  checklist.hide();
  show('cockpit', false);
  show('ground-hud', true);
  sfx.silence();
  voice.subtitle('下飞机啦，去停机坪看看');
}
bindTap('ground-toggle', toggleGroundMode);
bindHold('ground-exit', 1100, () => toggleGroundMode());

/* ---------- 飞行中途跳伞：伞降操控 + 无人飞机自动降落 ---------- */
function startParachute() {
  if (mp?.active) return;
  if (phase !== 'flying' || !flight || crashed || chute) return;
  show('eject-modal', false);
  const agl = flight.pos.y - world.groundHeight(flight.pos.x, flight.pos.z);
  if (flight.onGround || agl < 45) {
    showAlert('飞到 45 米以上再跳伞哦', 1800);
    voice.subtitle('飞高一点再跳伞');
    return;
  }
  clearMoveKeys();
  nav?.cancel(flight);
  cockpit?.clearHeldInputs();
  // 跳伞后不再跟随玩家显示本机战损特效，交给无人飞机自动降落
  playerDamage?.reset();
  cockpitAlerts?.reset();
  // 无人飞机立即接通就近自动降落（跑道或平地降落点）
  const spot = world.findFlatLandingSpot(flight.pos, flight.yaw, {
    flatCapable: canFlatLand(flight.config)
  });
  if (spot) {
    world.showLandingZone(spot);
    nav.startQuickLand(flight, spot);
  } else {
    nav.startCruise(flight, selectedRunway.airport, selectedRunway.index, true);
  }
  chute = new ParachuteMode({
    scene, world, flight, nav, stepFlight,
    hooks: {
      getGuide: () => ({ phase: missionState?.phase, target: missionState?.guideTarget }),
      onCanopy: (open) => {
        sfx.cue(open ? 'board' : 'ui');
        voice.subtitle(open ? '降落伞打开啦，慢慢滑翔吧' : '收起降落伞');
      },
      onPlaneLanded: () => {
        world.clearLandingZone();
        el('quick-land')?.classList.remove('active');
        showAlert('🛬 飞机已自动安全降落', 1800);
        voice.subtitle('无人飞机已自动降落');
      },
      onPlaneCrash: () => {
        world.clearLandingZone();
        el('quick-land')?.classList.remove('active');
        if (aircraft) aircraft.root.visible = false;
        explosion.trigger(flight.pos, 2.0);
        sfx.explode();
        showAlert('💥 无人飞机坠落了，别担心，用降落伞安全落地吧', 2400);
        voice.subtitle('飞机坠落，降落伞会带你安全着陆');
      },
      onPlaneVisual: () => {
        if (!aircraft) return;
        aircraft.root.position.copy(flight.pos);
        aircraft.root.rotation.set(flight.pitch, flight.yaw, flight.roll, 'YXZ');
        updateAircraftVisuals(aircraft, flight, performance.now() / 1000);
      },
      onLanded: (pos, yaw) => onChuteLanded(pos, yaw)
    }
  });
  phase = 'parachute';
  // 保留 HUD 顶部通用操作按钮（暂停 / 视角 / 更多 / 静音 / 主页），只隐藏飞行专属面板
  show('hud', true);
  show('cockpit', false);
  document.body.classList.add('in-chute');
  updateHudButtons();
  show('nav-modal', false);
  show('pause-modal', false);
  show('chute-hud', true);
  moveStickToChute();
  sfx.silence();
  voice.say('跳伞', { priority: true });
  markEvent(flightLog, flightElapsed, '飞行中途跳伞');
}

function onChuteLanded(pos, yaw) {
  if (!chute) return;
  // 保留实例在后台继续托管无人飞机自动降落，只隐藏伞兵模型并归还摇杆
  chute.hideVisual();
  restoreStickToGround();
  show('chute-hud', false);
  document.body.classList.remove('in-chute');
  show('hud', true);
  show('ground-hud', true);
  show('cockpit', false);
  setPhaseBanner('GROUND · 地面探索');
  const gt = el('guide-text');
  if (gt) gt.textContent = '地面自由探索';
  const gm = ensureGround();
  gm.start({ pos, yaw });
  phase = 'ground';
  checklist.hide();
  updateHudButtons();
  // 跳伞后本架飞机已无人/坠落，禁止从地面 HUD 直接「返回飞行」
  el('ground-exit')?.classList.add('hidden');
  lastTime = performance.now();
  clearMoveKeys();
  updateGroundHUD();
  showAlert('🪂 安全着陆！可以步行探索或登上停放飞机', 2200);
  voice.say('安全着陆', { priority: true });
  markEvent(flightLog, flightElapsed, '跳伞安全着陆');
}

el('btn-parachute').addEventListener('pointerdown', (e) => {
  e.preventDefault(); e.stopPropagation();
  if (phase !== 'flying' || !flight || crashed || chute) return;
  show('eject-modal', true);
});
/** 全 HUD 按钮状态自洽：按阶段 / 离地 / 跳伞统一显示与禁用，杜绝「点了没反应」 */
function updateHudButtons() {
  const flying = phase === 'flying' && !!flight && !crashed && !chute;
  const onGround = flying && !!flight.onGround;
  const agl = flight ? flight.pos.y - world.groundHeight(flight.pos.x, flight.pos.z) : 0;
  const show = (id, visible) => el(id)?.classList.toggle('hidden', !visible);

  // 通用顶部按钮：飞行 / 地面 / 跳伞全程保留，杜绝「跳伞或落地后顶部按钮全不见」
  const activeSession = phase === 'flying' || phase === 'ground' || phase === 'parachute';
  show('pause-btn', activeSession && !crashed && !mp?.active);
  show('view-cycle', activeSession);
  show('minimap-toggle', activeSession);
  show('weather-cycle', activeSession);
  show('hour-cycle', activeSession);
  show('view-reset', flying);
  show('adv-toggle', flying);
  show('nav-toggle', flying);
  // 下飞机仅地面可用；跳伞仅离地且达到安全高度才出现
  show('ground-toggle', flying && onGround && !flight.ejected);
  show('btn-parachute', flying && !onGround && !flight.ejected && agl >= 45);

  // 驾驶舱：一键降落仅空中可用，反推仅地面可用
  show('quick-land', flying && !onGround && !flight.ejected);
  const rev = el('btn-rev');
  if (rev) rev.disabled = !onGround;
}
bindTap('eject-cancel', () => show('eject-modal', false));
bindTap('eject-confirm', () => startParachute());
bindTap('btn-canopy', () => { if (chute) chute.toggleCanopy(); });
bindTap('chute-home', () => backToMenu());
bindTap('ground-action', () => {
  if (!ground?.active) return;
  const msg = ground.action();
  if (msg) { showAlert(msg, 1200); voice.subtitle(msg); }
  updateGroundHUD();
});
bindTap('vw-exit', () => {
  if (!ground?.active || ground.mode !== 'vehicle') return;
  const msg = ground.action();
  if (msg) { showAlert(msg, 1200); voice.subtitle(msg); }
  updateGroundHUD();
});
bindTap('btn-vehicle-boost', () => {
  if (!ground?.active) return;
  const r = ground.activateBoost();
  if (!r.ok && r.reason === 'cooldown') voice.subtitle('加速还在冷却');
  updateGroundHUD();
});
/* 人物动作：跳跃 / 打击 / 开枪 / 燃烧瓶 / 手榴弹 */
function groundAction(kind) {
  if (!ground?.active) return null;
  if (kind === 'vehicleWeapon') {
    if (ground.mode !== 'vehicle') return null;
  } else if (ground.mode !== 'walk') return null;
  const r = ground.doAction(kind);
  if (!r) return null;
  if (r.msg) { showAlert(r.msg, 1200); voice.subtitle(r.msg); }
  if (r.sfx === 'hit') sfx.hit(); else if (r.sfx) sfx.cue(r.sfx);
  if (r.sfx2 === 'explode') sfx.explode();
  else if (r.sfx2 === 'hit') sfx.hit();
  else if (r.sfx2) sfx.cue(r.sfx2);
  if (r.explode) {
    explosion.trigger(r.explode, r.explodeScale || 0.45);
    sfx.explode();
  }
  updateGroundHUD();
  return r;
}
{
  const btns = { 'btn-jump': 'jump', 'btn-melee': 'melee', 'btn-shoot': 'shoot', 'btn-molotov': 'molotov', 'btn-grenade': 'grenade' };
  for (const [id, kind] of Object.entries(btns)) {
    const b = el(id);
    if (!b) continue;
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault(); e.stopPropagation();
      voice.unlock();
      groundAction(kind);
    });
  }
  // 车载武器按钮：导弹点射，机枪按住连发
  const wbtn = el('btn-vehicle-weapon');
  if (wbtn) {
    let wHold = null;
    const stopW = () => { if (wHold) { clearInterval(wHold); wHold = null; } };
    wbtn.addEventListener('pointerdown', (e) => {
      e.preventDefault(); e.stopPropagation();
      voice.unlock();
      groundAction('vehicleWeapon');
      const gun = ground?.vehicleCfg?.weapon === 'gun';
      if (gun) wHold = setInterval(() => groundAction('vehicleWeapon'), 200);
    });
    for (const t of ['pointerup', 'pointercancel', 'pointerleave']) wbtn.addEventListener(t, stopW);
    window.addEventListener('blur', stopW);
  }
  // 开枪支持按住连发
  let shootHold = null;
  const stopShoot = () => { if (shootHold) { clearInterval(shootHold); shootHold = null; } };
  const sb = el('btn-shoot');
  if (sb) {
    sb.addEventListener('pointerdown', () => {
      stopShoot();
      shootHold = setInterval(() => groundAction('shoot'), 240);
    });
    for (const t of ['pointerup', 'pointercancel', 'pointerleave']) sb.addEventListener(t, stopShoot);
    window.addEventListener('blur', stopShoot);
  }
}
// 桌面键盘快捷操作：飞行 F=干扰弹；地面 空格=跳 / Q=打击 / F=开枪 / G=手榴弹 / V=燃烧瓶
// 驾驶防空车时 E / F / 空格开火，机枪车支持按住连发
let vehicleFireHold = null;
const stopVehicleFire = () => { if (vehicleFireHold) { clearInterval(vehicleFireHold); vehicleFireHold = null; } };
window.addEventListener('keydown', (e) => {
  if (e.repeat) return;
  const k = e.key.toLowerCase();
  if (phase === 'flying' && k === 'f') { fireFlares(); return; }
  if (phase === 'flying' && k === 'b') {
    if (mp?.active && mp.role === 'guest') mp.queueGuestAction('bomb');
    else if (flight && missiles && aircraftLoadout(flight.config).bomb && missiles.dropBomb(flight)) {
      sfx.cue('throw');
      voice.subtitle('航弹已投放');
      markEvent(flightLog, flightElapsed, '投放航弹');
      updateBoostMissileHUD();
    }
    return;
  }
  if (phase === 'ground' && race?.active) {
    if (k === ' ' || k === 'shift') { e.preventDefault(); race.input.handbrake = true; return; }
    if (k === 'e' || k === 'n') { race.triggerNitro?.(); return; }
    if (k === 'r') { race.resetToTrack?.(); return; }
    return;
  }
  if (phase === 'ground' && ground?.active && ground.mode === 'vehicle') {
    if (k === 'r') { ground.activateBoost(); return; }
    if (ground.vehicleCfg?.weapon && (k === 'e' || k === 'f' || k === ' ')) {
      e.preventDefault(); groundAction('vehicleWeapon');
      if (ground.vehicleCfg.weapon === 'gun') {
        stopVehicleFire();
        vehicleFireHold = setInterval(() => {
          if (phase !== 'ground' || ground?.mode !== 'vehicle') { stopVehicleFire(); return; }
          groundAction('vehicleWeapon');
        }, 200);
      }
    }
  } else if (phase === 'ground' && ground?.active && ground.mode === 'walk') {
    if (k === ' ') { e.preventDefault(); groundAction('jump'); }
    else if (k === 'q' || k === 'j') groundAction('melee');
    else if (k === 'f' || k === 'k') groundAction('shoot');
    else if (k === 'g') groundAction('grenade');
    else if (k === 'v' || k === 'b') groundAction('molotov');
  }
});
window.addEventListener('keyup', (e) => {
  const k = e.key.toLowerCase();
  if (['e', 'f', ' '].includes(k) || e.code === 'Space') stopVehicleFire();
  if (k === ' ' || k === 'shift') { if (race) race.input.handbrake = false; if (raceHud) raceHud._driftHeld = false; }
});
window.addEventListener('blur', stopVehicleFire);
/* 万向操纵杆：按住拖动或 WASD / 方向键，任意角度连续控制人物行走与车辆行驶 */
{
  const stick = el('ground-stick');
  const knob = el('ground-stick-knob');
  let activeId = null;
  const keys = new Set();
  const MOVE_CODES = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
  const setStick = (dx, dy) => {
    if (Math.abs(dx) + Math.abs(dy) > 0.04) manualMoveUntil = performance.now() + 450;
    const maxR = stick.getBoundingClientRect().width * 0.34;
    knob.style.transform = `translate(${dx * maxR}px, ${-dy * maxR}px)`;
    ground?.setMove(dx, dy);
    race?.setInput({ dx, dy });
    chute?.setSteer(dx, dy);
  };
  const applyKeys = () => {
    if (activeId !== null) return;
    if (keys.size === 0) { setStick(0, 0); return; }
    let dx = (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0)
      - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0);
    let dy = (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0)
      - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0);
    const len = Math.hypot(dx, dy);
    if (len > 1) { dx /= len; dy /= len; }
    setStick(dx, dy);
  };
  const applyPointer = (e) => {
    const r = stick.getBoundingClientRect();
    const maxR = r.width * 0.34;
    let dx = (e.clientX - (r.left + r.width / 2)) / maxR;
    let dy = -((e.clientY - (r.top + r.height / 2)) / maxR);
    const len = Math.hypot(dx, dy);
    if (len > 1) { dx /= len; dy /= len; }
    setStick(dx, dy);
  };
  const reset = () => {
    activeId = null;
    if (keys.size > 0) applyKeys(); else setStick(0, 0);
  };
  stick.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    try { stick.setPointerCapture(e.pointerId); } catch (_) {}
    activeId = e.pointerId;
    applyPointer(e);
  });
  stick.addEventListener('pointermove', (e) => {
    if (e.pointerId !== activeId) return;
    e.preventDefault();
    applyPointer(e);
  });
  for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    stick.addEventListener(t, (e) => { if (e.pointerId === activeId) reset(); });
  }
  // 键盘 WASD / 方向键：飞行时驱动驾驶杆，地面时驱动万向杆；触摸拖动始终优先
  const onMoveKey = (e, down) => {
    if (!MOVE_CODES.has(e.code)) return;
    const t = e.target;
    if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '') || t.isContentEditable)) return;
    if (phase === 'flying') {
      e.preventDefault();
      cockpit?.setKey(e.code, down);
    } else if (phase === 'ground' && (ground?.active || race?.active)) {
      e.preventDefault();
      if (down) keys.add(e.code); else keys.delete(e.code);
      applyKeys();
    } else if (phase === 'parachute' && chute) {
      e.preventDefault();
      if (down) keys.add(e.code); else keys.delete(e.code);
      applyKeys();
    }
  };
  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && phase === 'parachute' && chute) { e.preventDefault(); chute.toggleCanopy(); }
  });
  window.addEventListener('keydown', (e) => onMoveKey(e, true));
  window.addEventListener('keyup', (e) => onMoveKey(e, false));
  window.addEventListener('blur', () => {
    keys.clear();
    cockpit?.keys?.clear();
    if (race) race.input.handbrake = false;
    if (activeId === null) setStick(0, 0);
    cockpit?._applyKeyboard?.();
  });
  clearMoveKeys = () => {
    keys.clear();
    activeId = null;
    setStick(0, 0);
    cockpit?.clearHeldInputs?.();
  };
  window.__groundKeyState = () => ({ keys: [...keys], move: ground?.move, knob: knob.style.transform });
}
/* ---------- 首页驾驶操控模式：万向杆 / 手机陀螺仪 ---------- */
function refreshControlModeUI() {
  const stick = el('ctrl-stick'), gbtn = el('ctrl-gyro'), status = el('ctrl-gyro-status');
  const locked = !!mp?.active;
  gbtn?.classList.toggle('disabled', locked);
  const isGyro = !locked && store.controlMode === 'gyro' && gyro.active;
  stick?.classList.toggle('active', !isGyro);
  stick?.setAttribute('aria-pressed', String(!isGyro));
  gbtn?.classList.toggle('active', isGyro);
  gbtn?.setAttribute('aria-pressed', String(isGyro));
  if (status) {
    status.textContent = locked
      ? '联机模式下陀螺仪已禁用，自动使用万向杆以保证稳定操控'
      : gyro.hint();
  }
  const authBtn = el('gyro-permission-btn');
  if (authBtn) authBtn.disabled = locked;
  const flipBtn = el('gyro-flip-btn');
  if (flipBtn) {
    flipBtn.classList.toggle('active', !!store.gyroFlipX);
    flipBtn.setAttribute('aria-pressed', String(!!store.gyroFlipX));
    flipBtn.textContent = store.gyroFlipX ? '⇄ 左右反向：开' : '⇄ 左右反向：关';
  }
  const toggle = el('gyro-toggle');
  if (toggle) {
    toggle.classList.toggle('hidden', locked || !((phase === 'ground' || phase === 'flying') && gyro.supported));
    toggle.textContent = isGyro ? '📱 陀螺仪 · 切回万向杆' : '🕹 万向杆 · 开陀螺仪';
    toggle.classList.toggle('off', !isGyro);
  }
  if (phase === 'menu' && activeMenuTab === 'controls' && hangar?.renderer) {
    lastPreviewKey = '';
    refreshMenuPreview(true);
  }
}
function setControlMode(mode) {
  if (mode === 'gyro') {
    if (mp?.active) {
      showAlert('联机时自动使用万向杆', 1400);
      voice.subtitle('联机时自动使用万向杆');
      return;
    }
    // 必须在用户手势中同步调用 requestPermission()，故不在 Promise 之后再请求
    const p = gyro.enable();
    p.then((ok) => {
      store.controlMode = ok ? 'gyro' : 'stick';
      save(store);
      if (ok && (phase === 'ground' || phase === 'flying')) gyro.calibrate();
      refreshControlModeUI();
      showAlert(gyro.message, 2200);
      if (ok) menuSay('已选择手机陀螺仪');
      else voice.subtitle(gyro.message);
    });
  } else {
    gyro.disable();
    store.controlMode = 'stick';
    save(store);
    refreshControlModeUI();
    showAlert('🕹 已切换为万向杆操控', 1400);
    menuSay('已选择万向杆');
  }
}
bindTap('ctrl-stick', () => setControlMode('stick'));
bindGestureClick('ctrl-gyro', () => setControlMode('gyro'));
bindGestureClick('gyro-toggle', () => setControlMode(gyro.active ? 'stick' : 'gyro'));
bindGestureClick('gyro-permission-btn', () => setControlMode('gyro'));
bindTap('gyro-calibrate-btn', () => {
  gyro.calibrate();
  showAlert('🎯 已以当前握持姿态校准水平', 1400);
  voice.chime('ok');
});
bindTap('gyro-flip-btn', () => {
  store.gyroFlipX = !store.gyroFlipX;
  gyro.setFlipX(store.gyroFlipX);
  gyro.calibrate();
  save(store);
  refreshControlModeUI();
  showAlert(store.gyroFlipX ? '⇄ 陀螺仪左右已反转' : '⇄ 陀螺仪左右已恢复默认', 1400);
  voice.chime('ok');
});

/* ---------- 双人联机：纯前端 P2P（Trystero）+ 主机权威同步 ---------- */
let lastMpChannelToast = '';
function mpSetStatus(text, level = '') {
  const s = el('mp-status');
  if (!s) return;
  s.textContent = text;
  s.classList.toggle('ok', level === 'ok');
  s.classList.toggle('warn', level === 'warn');
  // 飞行中不再显示联机芯片，仅在通道状态变化时给一条短暂中文提示
  if ((text === '已通过中继连接队友' || text === '已连接队友') && text !== lastMpChannelToast) {
    lastMpChannelToast = text;
    if (phase === 'flying') {
      showAlert(text === '已通过中继连接队友' ? '中继模式 · 已自动降频保证流畅' : '已直连队友 · 联机就绪', 2600);
    }
  }
}

function mpDisableGyro() {
  gyro.disable();
  store.controlMode = 'stick';
  save(store);
  refreshControlModeUI();
}

/* ---------- 双人联机编队指令 ---------- */
const SQUAD_LABELS = { follow: '跟随我', rally: '编队集合', split: '分工攻击' };
function removeTempRing(r) {
  if (!r || !world) return;
  world.root?.remove(r);
  const i = world.markers?.indexOf(r);
  if (i >= 0) world.markers.splice(i, 1);
  if (Array.isArray(world.animated)) world.animated = world.animated.filter(a => a.obj !== r.children[0]);
}
function handleSquadCommand(cmd, from) {
  const label = SQUAD_LABELS[cmd];
  if (!label) return;
  const who = from === 'host' ? '房主' : '队友';
  showAlert(`🤝 ${who}指令：${label}`, 2200);
  voice.subtitle(`${who}指令：${label}`);
  sfx.cue('decoy');
  if (cmd === 'rally' && flight?.pos) {
    const r = world.addRing(flight.pos.x, Math.max(60, flight.pos.y), flight.pos.z, 'rally');
    setTimeout(() => removeTempRing(r), 20000);
  }
}
function sendSquadCommand(cmd) {
  if (!mp?.active || !SQUAD_LABELS[cmd]) return;
  voice.unlock();
  showAlert(`📢 已下达编队指令：${SQUAD_LABELS[cmd]}`, 1800);
  voice.subtitle(`编队指令：${SQUAD_LABELS[cmd]}`);
  net.sendEvent({ type: 'squad', cmd, from: net.role });
}
document.querySelectorAll('.squad-btn').forEach(btn => {
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    sendSquadCommand(btn.dataset.cmd);
  });
});

function mpEnsureSession() {
  if (mp) return mp;
  mp = new MultiplayerSession({
    net, scene, getWorld: () => world,
    getFlight: () => flight,
    getAircraft: () => aircraft,
    getMissiles: () => missiles,
    getEnemy: () => enemy,
    getMode: () => store.mode,
    getAmmoMode: () => store.ammoMode,
    getSupplyPoints: () => supply?.getDynamicPoints?.() || [],
    getTankers: () => refuel?.getTankerSnapshots?.() || [],
    getRace: () => race,
    syncRaceRemote: (data) => syncRemoteKart('host', data),
    syncRaceGuest: (data) => syncRemoteKart('guest', data),
    syncTankers: (list) => refuel?.applyTankerSnapshots?.(list),
    syncAmmoMode: (m) => {
      if (!AMMO_MODES[m] || (m === store.ammoMode && supply?.mode === m)) return;
      store.ammoMode = m;
      supply?.configure(m);
      if (mp?.active && mp.role === 'guest' && flight?.config) {
        missiles?.reset(0, ammoLoadout(flight.config, m));
      }
      renderMenu();
    },
    syncSupplyPoints: (list) => {
      const sig = JSON.stringify(list || []);
      if (sig === lastSupplySig) return;
      lastSupplySig = sig;
      supply?.setDynamicPoints?.(list);
    },
    hooks: {
      getLocalInput: () => guestLocal,
      onSetup: (mode) => {
        mpSetStatus(`房间 ${net.roomCode} · ${mode === 'versus' ? '对抗' : '合作'}已开始`, 'ok');
      },
      onStart: async (cfg) => {
        if (cfg?.store) {
          if (cfg.store.map && cfg.store.map !== store.map) {
            store.map = cfg.store.map;
            buildWorld(store.map);
            await worldReady();
          }
          // 机型由队友自己首页选择，不跟随房主覆盖
          for (const k of ['mode', 'mission', 'weather', 'hour', 'enemyEnabled', 'enemyLevel', 'ammoMode']) {
            if (cfg.store[k] !== undefined) store[k] = cfg.store[k];
          }
          save(store);
          refreshMenuPreview();
        }
        mpMode = cfg?.mode || 'coop';
        startMission();
        showAlert('🌐 已加入双人飞行', 1600);
        voice.say('联机已开始', { priority: true });
      },
      onEvent: (ev) => {
        if (ev.type === 'hit') {
          showAlert(`💥 ${ev.name} ${ev.stage === 3 ? '被击毁' : ev.stage === 2 ? '着火' : '冒烟'}`, 1200);
          if (ev.stage === 3) voice.say(`击毁 ${voiceTargetName(ev.name)}`, { priority: true });
        } else if (ev.type === 'down') {
          showAlert(`🎯 ${ev.by === 'host' ? '房主' : '队友'} 击落对手！`, 1800);
        } else if (ev.type === 'win') {
          const won = (ev.winner === 'host' && net.role === 'host') || (ev.winner === 'guest' && net.role === 'guest');
          showAlert(won ? '🏆 对抗胜利！' : '🏁 对抗结束，再来一局？', 3200);
          voice.say(won ? '对抗胜利' : '对抗结束', { priority: true });
        } else if (ev.type === 'boost') {
          sfx.cue('boost');
        } else if (ev.type === 'flare') {
          sfx.cue('flare');
          // 客机端按权威快照/本机位置补一份干扰弹视觉（房主与本机投放都要看得见）
          if (mp?.role === 'guest') {
            const hp = ev.who === 'host' ? mp.latest?.p?.[0] : null;
            const src = hp ? {
              pos: new THREE.Vector3(hp[2], hp[3], hp[4]), yaw: hp[6], pitch: hp[5], speed: hp[8],
              config: mp.guestCfg || flight?.config
            } : (ev.who === 'guest' && mp.guestFlight ? mp.guestFlight : null);
            if (src?.pos) missiles?.spawnFlareVisual(src);
          }
        } else if (ev.type === 'supply') {
          sfx.cue('decoy');
          if (Array.isArray(ev.pos)) missiles?.spawnBurst(new THREE.Vector3(ev.pos[0], ev.pos[1], ev.pos[2]), 1.0);
          const g = ev.kind === 'ground';
          if (g && flight) { flight.fuel = 1; flight.refuelShieldTimer = 3.5; }
          if (ev.repair) applySupplyRepair(ev);
          showAlert(ev.repair
            ? (ev.fullRepair ? '🛠 机场维修完成：机体战损已全部修复！' : '🛠 维修完成：机体战损恢复 1 点！')
            : (g ? '⛽ 机场补给完成：燃油与弹药已补满，护盾保护中！' : '📦 补给完成：弹药已补满！'), 1600);
          voice.say(ev.repair ? '机体已修复' : (g ? '地面补给完成' : '弹药补满'));
        } else if (ev.type === 'refuel') {
          sfx.cue('decoy');
          if (ev.who === 'guest' && mp?.role === 'host') {
            showAlert('🤝 队友完成空中加油', 1400);
          } else if (ev.who === 'host' && mp?.role === 'guest') {
            showAlert('🤝 房主完成空中加油', 1400);
          } else {
            if (flight) { flight.fuel = 1; flight.refuelShieldTimer = 3.5; }
            if (Array.isArray(ev.pos)) missiles?.spawnBurst(new THREE.Vector3(ev.pos[0], ev.pos[1], ev.pos[2]), 1.1);
            showAlert('⛽ 空中加油完成：燃油已补满，护盾保护中！', 1800);
            voice.say('空中加油完成');
          }
        } else if (ev.type === 'burst' && Array.isArray(ev.pos)) {
          missiles?.spawnBurst(new THREE.Vector3(ev.pos[0], ev.pos[1], ev.pos[2]), ev.scale || 2.2, ev.long ? 3.2 : 1);
          sfx.explode(0.85);
        }
      },
      onRemoteStage: () => {}
    }
  });

  net.on('status', ({ text, level }) => mpSetStatus(text, level));
  net.on('event', (data) => { if (data?.type === 'squad') handleSquadCommand(data.cmd, data.from); });
  net.on('control', (data) => mp?.onControl(data));
  net.on('input', (data) => mp?.onGuestInput(data));
  net.on('snapshot', (data) => {
    if (mp?.role === 'guest') mp.applySnapshot(data);
  });
  net.on('peer', () => {
    // 数据通道真正打通后再次上报客机机型，确保房主按队友所选机型建模
    if (net.role === 'guest') net.sendControl({ kind: 'join', planeId: mp?.guestPlaneId || store.plane });
    refreshMpUI();
    voice.say('队友已连接', { priority: true });
    mpUpdateHud();
  });
  net.on('leave', () => {
    refreshMpUI();
    showAlert('队友断开，等待重连…', 1800);
    mpUpdateHud();
  });
  return mp;
}

function refreshMpUI() {
  const active = !!net.room;
  const code = el('mp-code'), invite = el('mp-invite'), ic = el('mp-invite-code');
  const start = el('mp-start'), leave = el('mp-leave'), create = el('mp-create'), join = el('mp-join');
  if (code) code.value = net.roomCode || code.value;
  if (invite) invite.classList.toggle('hidden', !active);
  if (ic) ic.textContent = net.roomCode;
  if (start) start.classList.toggle('hidden', !active || net.role !== 'host');
  if (leave) leave.classList.toggle('hidden', !active);
  if (create) create.disabled = active;
  if (join) join.disabled = active;
  for (const id of ['mp-coop', 'mp-versus']) {
    const b = el(id);
    if (!b) continue;
    const on = (id === 'mp-versus') === (mpMode === 'versus');
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  }
  refreshControlModeUI();
  mpUpdateHud();
  el('squad-bar')?.classList.toggle('hidden', !(mp?.active && phase === 'flying'));
  if (phase === 'menu' && activeMenuTab === 'multiplayer' && hangar?.renderer) {
    lastPreviewKey = '';
    refreshMenuPreview(true);
  }
}

// 联机画面只保留两个玩家头顶标签，不再显示右上角联机芯片，也避免每帧 DOM 写入
function mpUpdateHud() {
  el('mp-hud')?.classList.add('hidden');
}

/** 联机时收紧手机渲染预算：关阴影、限像素比与民航视距，换取稳定帧率（退出房间后还原） */
function applyMpRenderBudget(on) {
  if (IS_PHONE) {
    if (on) {
      renderer.shadowMap.enabled = false;
      adaptiveRes.max = Math.min(adaptiveRes.max, 0.85);
      adaptiveRes.current = Math.min(adaptiveRes.current, adaptiveRes.max);
      adaptiveRes.baseTrafficVis = Math.min(adaptiveRes.baseTrafficVis || 8000, 5500);
      QUALITY_PRESET.trafficVis = Math.min(QUALITY_PRESET.trafficVis || 8000, 5500);
    } else {
      const key = applyQualityTier(store.quality);
      adaptiveRes.max = QUALITY_PRESET.maxDpr;
      adaptiveRes.baseTrafficVis = QUALITY_PRESET.trafficVis;
      adaptiveRes.current = Math.min(window.devicePixelRatio || 1, adaptiveRes.max);
      renderer.shadowMap.enabled = key !== 'low';
    }
  }
  syncViewport(true);
}

async function mpOpenRoom(role) {
  mpEnsureSession();
  const code = role === 'host' ? makeRoomCode() : normalizeRoomCode(el('mp-code')?.value || '');
  if (role === 'guest' && code.length !== 4 && code.length !== 8) {
    mpSetStatus('请输入 4 位房间码', 'warn');
    return;
  }
  mpDisableGyro();
  try {
    const relay = (el('mp-relay')?.value || '').trim();
    try { if (relay) localStorage.setItem('xm-mp-relay', relay); } catch (_) {}
    await net.open({ code, role, mode: mpMode, build: MP_BUILD, relay, planeId: store.plane });
    if (role === 'host') {
      el('mp-code').value = code;
      mpSetStatus(`房间 ${code} 已创建，把邀请链接发给队友`, 'ok');
      mpEnsureSession().setupHost({ planeId: store.plane, mode: mpMode });
    } else {
      mpSetStatus(`正在加入房间 ${code}…`);
      mpEnsureSession().setupGuest({ planeId: store.plane });
      net.sendControl({ kind: 'join', planeId: store.plane });
    }
    refreshMpUI();
  } catch (e) {
    console.warn('[mp] open', e);
    mpSetStatus('连接失败，请检查网络后重试', 'warn');
  }
}

async function mpStartGame() {
  if (!net.room || net.role !== 'host') return;
  if (!net.connected) {
    mpSetStatus('等待队友加入后再开始', 'warn');
    return;
  }
  // 主机侧以队友实际选择的机型生成权威客机，避免 Guest 被强制换成房主机型
  const guestPlane = mp?.guestPlaneId || store.plane;
  await mp?.ensureGuestPlane?.(guestPlane);
  net.sendControl({
    kind: 'start', mode: mpMode, planeId: guestPlane,
    store: {
      map: store.map, mode: store.mode, mission: store.mission,
      weather: store.weather, hour: store.hour,
      enemyEnabled: store.enemyEnabled, enemyLevel: store.enemyLevel
    }
  });
  show('menu', false);
  startMission();
  voice.say('双人飞行开始', { priority: true });
}

function mpStop() {
  net.close();
  mp?.reset();
  lastMpChannelToast = '';
  applyMpRenderBudget(false);
  show('mp-hud', false);
  mpSetStatus('已退出房间，可继续单人飞行');
  refreshMpUI();
}

bindTap('mp-coop', () => { mpMode = 'coop'; refreshMpUI(); menuSay('已选择合作模式'); });
bindTap('mp-versus', () => { mpMode = 'versus'; refreshMpUI(); menuSay('已选择对抗模式'); });
bindTap('mp-create', () => mpOpenRoom('host'));
bindTap('mp-join', () => mpOpenRoom('guest'));
bindTap('mp-start', () => mpStartGame());
bindTap('mp-leave', () => mpStop());
bindTap('mp-copy', async () => {
  const url = inviteUrl(net.roomCode);
  try {
    await navigator.clipboard.writeText(url);
    showAlert('邀请链接已复制，发给队友打开即可', 1800);
  } catch (_) {
    showAlert(url, 4000);
  }
});

function updateGroundHUD() {
  if (!ground?.active) return;
  refreshControlModeUI();
  el('ground-mode-label').textContent = ground.mode === 'vehicle' ? '🚗 车辆驾驶' : '🚶 地面探索';
  el('ground-prompt').textContent = ground.prompt;
  const btn = el('ground-action');
  btn.disabled = !ground.canAct;
  btn.textContent = ground.mode === 'vehicle' ? '🚶 下车' : '上车 / 登机';
  const wbtn = el('btn-vehicle-weapon');
  const wpad = el('vehicle-fire-pad');
  const wcfg = ground.mode === 'vehicle' ? ground.vehicleCfg : null;
  const hasWeapon = !!wcfg?.weapon;
  wpad?.classList.toggle('hidden', ground.mode !== 'vehicle');
  if (wbtn) {
    wbtn.classList.toggle('hidden', !hasWeapon);
    if (hasWeapon) {
      const missile = wcfg.weapon === 'missile';
      const ico = el('vw-ico'), label = el('vw-label'), hint = el('vw-hint');
      if (ico) ico.textContent = missile ? '🚀' : '🔫';
      if (label) label.textContent = missile ? '发射导弹' : '机枪扫射';
      if (hint) hint.textContent = missile ? 'E / 点射' : 'E / 长按';
    }
  }
  // 人物体力条与动作按钮（步行时显示，乘车时隐藏）
  const st = ground.getHudState?.();
  if (st) {
    const fill = el('ground-hp-fill'), val = el('ground-hp-val');
    const pct = Math.max(0, Math.min(100, Math.round(st.hp / st.maxHp * 100)));
    if (fill) { fill.style.width = `${pct}%`; fill.classList.toggle('low', st.hp <= 2); }
    if (val) val.textContent = `${st.hp}/${st.maxHp}`;
    const acts = el('ground-actions');
    acts?.classList.toggle('hidden', ground.mode !== 'walk');
    el('btn-jump')?.classList.toggle('cd', st.cd.jump > 0 || st.airborne);
    el('btn-melee')?.classList.toggle('cd', st.cd.melee > 0);
    el('btn-shoot')?.classList.toggle('cd', st.cd.shoot > 0);
    el('btn-molotov')?.classList.toggle('cd', st.cd.molotov > 0);
    el('btn-grenade')?.classList.toggle('cd', st.cd.grenade > 0);
    const cd = st.cd.vehicleWeapon || 0;
    const cdMax = wcfg?.weaponCd || (wcfg?.weapon === 'missile' ? 1.15 : 0.18);
    wbtn?.classList.toggle('cd', cd > 0);
    const cdBar = el('vw-cd');
    if (cdBar) cdBar.style.width = hasWeapon && cd > 0 ? `${Math.round(cd / cdMax * 100)}%` : '0%';
    const status = el('vw-status');
    if (status) {
      const lock = ground.lastAim?.target;
      if (hasWeapon) {
        status.textContent = lock ? `🎯 已锁定 ${lock.name}` : `${wcfg.weaponName || '武器'}待命 · 射程 ${wcfg.range || 600}m`;
        status.classList.toggle('locked', !!lock);
      } else {
        status.textContent = st.boostTimer > 0 ? '⚡ 超级加速中' : '车辆待命';
        status.classList.remove('locked');
      }
    }
    const bbtn = el('btn-vehicle-boost'), bcd = el('vboost-cd');
    if (bbtn) {
      const boosting = st.boostTimer > 0;
      const cooling = st.boostCooldown > 0;
      bbtn.classList.toggle('cd', cooling && !boosting);
      const lbl = bbtn.querySelector('.vw-label');
      if (lbl) lbl.textContent = boosting ? '加速中' : cooling ? `冷却 ${Math.ceil(st.boostCooldown - ground.boostDuration)}s` : '超级加速';
      if (bcd) bcd.style.width = cooling ? `${Math.round(st.boostCooldown / ground.boostCooldownMax * 100)}%` : '0%';
    }
  }
}

/* ---------- 禁止 iOS 双击 / 捏合放大页面（保留画布内自有视角手势） ---------- */
for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
  document.addEventListener(type, e => e.preventDefault(), { passive: false });
}
document.addEventListener('dblclick', e => {
  if (!/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName || '')) e.preventDefault();
}, { passive: false });

/* ---------- 手机竖屏：提示旋转横屏并暂停渲染 ---------- */
const portraitPhone = () => window.matchMedia('(orientation: portrait) and (max-width: 600px)').matches;
let wasPortrait = false;
function checkOrientation() {
  const p = portraitPhone();
  if (p && !wasPortrait) {
    // 竖屏只显示旋转提示，把弹窗暂藏；暂停状态仍由 pauseReason 保留
    if (phase === 'flying' || phase === 'ground' || phase === 'parachute') pauseGame('manual');
    show('pause-modal', false);
    hangar.suspend();
  } else if (!p && wasPortrait) {
    if (phase === 'menu') hangar.resume();
    // 切回横屏时补显暂停弹窗，避免 phase 停在 paused 却无按钮可继续
    if (phase === 'paused' && pauseReason === 'manual') show('pause-modal', true);
    syncViewport(true);
  }
  wasPortrait = p;
  return p;
}

/** 主界面按 1220×720（矮屏 1220×560）设计稿等比缩放，适配平板与手机横屏，避免卡片挤压重叠 */
function updateMenuScale() {
  const vw = app.clientWidth || window.innerWidth, vh = app.clientHeight || window.innerHeight;
  const compact = vh <= 520 || vw <= 780;
  const designH = compact ? 560 : 720;
  // 按 .menu 实际内边距（含刘海屏安全区）计算可用区域，保证缩放后的整窗始终落在视口内、外层无需滚动
  const menuEl = document.getElementById('menu');
  const cs = menuEl ? getComputedStyle(menuEl) : null;
  const padX = cs ? (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) : 24;
  const padY = cs ? (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0) : 24;
  const sw = Math.max(120, vw - padX) / 1220;
  const sh = Math.max(120, vh - padY) / designH;
  const s = Math.min(compact ? 1.05 : 1.08, Math.max(0.30, Math.min(sw, sh)));
  document.documentElement.style.setProperty('--menu-scale', s.toFixed(4));
  document.documentElement.style.setProperty('--menu-design-h', `${designH}px`);
  document.documentElement.classList.toggle('menu-compact', compact);
}

/* ---------- 视口与画布同步：横竖屏来回切换不出现黑块 / 显示不完整 ----------
   iOS/Android 旋转与 PWA 独立窗口横屏冷启动时，window.innerWidth/innerHeight、
   visualViewport、resize 事件和 CSS 布局往往不同步；以实际可见表面为准同步
   --full-w/--full-h，让所有全屏层与 WebGL 绘制缓冲、相机宽高比始终一致。 */
function applyViewportMetrics() {
  const { w, h } = measureVisibleViewport();
  const root = document.documentElement;
  const cssW = `${w}px`, cssH = `${h}px`;
  if (root.style.getPropertyValue('--full-w') !== cssW) root.style.setProperty('--full-w', cssW);
  if (root.style.getPropertyValue('--full-h') !== cssH) root.style.setProperty('--full-h', cssH);
  return { w, h };
}

let lastViewW = 0, lastViewH = 0, lastViewPr = 0;
function syncViewport(force = false) {
  const { w, h } = applyViewportMetrics();
  const pr = Math.min(adaptiveRes.current, window.devicePixelRatio || 1, adaptiveRes.max);
  if (!force && w === lastViewW && h === lastViewH && Math.abs(pr - lastViewPr) < 0.001) return false;
  lastViewW = w; lastViewH = h; lastViewPr = pr;
  adaptiveRes.current = pr;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(pr);
  renderer.setSize(w, h, false);
  updateMenuScale();
  hangar.resize();
  updateBoostMissileHUD();
  requestAnimationFrame(updateEnemyArrows);
  return true;
}
// 旋转期间浏览器可能延迟派发 resize，短窗口内连续跟踪直到尺寸稳定
let viewportWatch = 0;
function watchViewportSettling() {
  const end = performance.now() + 1400;
  const step = () => {
    syncViewport();
    if (performance.now() < end) requestAnimationFrame(step);
    else viewportWatch = 0;
  };
  if (!viewportWatch) { viewportWatch = 1; requestAnimationFrame(step); }
}
window.addEventListener('orientationchange', () => {
  checkOrientation();
  syncViewport(true);
  watchViewportSettling();
  for (const ms of [60, 200, 450, 900]) setTimeout(() => syncViewport(true), ms);
});
window.addEventListener('resize', () => {
  checkOrientation();
  syncViewport(true);
  watchViewportSettling();
});
window.visualViewport?.addEventListener('resize', () => {
  syncViewport();
  watchViewportSettling();
});
window.addEventListener('pageshow', () => syncViewport(true));
window.addEventListener('focus', () => syncViewport());
// ResizeObserver 直接监听 #app 布局盒：即使旋转时 resize/orientationchange 延迟或丢失、
// 或主线程正忙于长帧，也能在布局变化的第一时间纠正绘制缓冲，避免黑块残留
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => { syncViewport(true); watchViewportSettling(); }).observe(app);
}
// 保底轮询：部分移动 WebView 旋转时 resize / rAF 均可能被节流，定时幂等校正兜底
setInterval(() => syncViewport(), 250);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    voice.stopAll();
    sfx.silence();
    // 切后台自动暂停：避免 iOS 回收 WebGL 或返回时物理时间大跳变；联机时不冻结主机，防止队友卡住
    if (phase === 'flying' && !mp?.active) pauseGame('manual');
  } else {
    // 返回前台：重新解锁音频上下文、重置时间步并补显暂停弹窗，避免卡在 paused 无响应
    voice.unlock();
    voice.prewarmAlerts();
    lastTime = performance.now();
    accumulator = 0;
    if (phase === 'paused' && pauseReason === 'manual' && !portraitPhone()) {
      show('pause-modal', true);
    } else if (phase === 'flying' || phase === 'ground' || phase === 'parachute') {
      sfx.start();
    }
    syncViewport(true);
    watchViewportSettling();
  }
});

// WebGL 上下文丢失（iOS 内存吃紧或横竖屏切换时）→ 降分辨率并提示，恢复后重建缓冲
renderer.domElement.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  showAlert('图形内存紧张，已自动降低画质，请稍候…', 4000);
  adaptiveRes.current = Math.max(0.6, adaptiveRes.current - 0.25);
  syncViewport(true);
});
renderer.domElement.addEventListener('webglcontextrestored', () => {
  lastTime = performance.now();
  accumulator = 0;
  syncViewport(true);
  watchViewportSettling();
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
  // 超级加速时轻微拉宽视野，强化速度感
  const wantFov = 58 + (flight.boostActive ? 9 : 0);
  if (Math.abs(camera.fov - wantFov) > 0.05) {
    camera.fov += (wantFov - camera.fov) * Math.min(1, dt * 4);
    camera.updateProjectionMatrix();
  }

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
  d.acc += dt;
  d.frames++;
  if (d.acc < 1.0) return;
  const fps = d.frames / d.acc;
  d.acc = 0;
  d.frames = 0;
  // 平滑帧率 + 连续低/高帧计数，避免阈值附近来回抖动造成分辨率与建筑显隐闪烁
  d.fps = d.fps ? d.fps * 0.55 + fps * 0.45 : fps;
  d.lowStreak = d.fps < 42 ? (d.lowStreak || 0) + 1 : 0;
  d.highStreak = d.fps > 56 ? (d.highStreak || 0) + 1 : 0;
  if (d.cool > 0) { d.cool = Math.max(0, d.cool - dt); return; }
  let next = d.current;
  if (d.lowStreak >= 3) next = Math.max(d.min, d.current - 0.15);
  else if (d.highStreak >= 4 && d.current < d.max) next = Math.min(d.max, d.current + 0.1);
  // 只有持续低/高帧才缓慢收紧或放开可视距离，且保留足够下限，杜绝地图元素忽隐忽现
  if (d.lowStreak >= 3) {
    QUALITY_PRESET.cull = Math.max(2000, (QUALITY_PRESET.cull || 3400) * 0.92);
    QUALITY_PRESET.trafficVis = Math.max(8500, (QUALITY_PRESET.trafficVis || 10000) * 0.94);
  } else if (d.highStreak >= 4) {
    QUALITY_PRESET.cull = Math.min(d.baseCull || 3400, (QUALITY_PRESET.cull || 3400) * 1.06);
    QUALITY_PRESET.trafficVis = Math.min(d.baseTrafficVis || 10000, (QUALITY_PRESET.trafficVis || 10000) * 1.06);
  }
  if (Math.abs(next - d.current) > 0.001) {
    d.current = next;
    d.cool = 5.0;
    syncViewport(true);
  }
}

/* ---------- 主循环 ---------- */
let minimapTick = 0;
let mpGuestHudFrame = 0;
let audioWatchdogAt = 0;

function tick(now) {
  requestAnimationFrame(tick);
  // 竖屏暂停渲染前仍同步画布：否则旋转期间缓冲停留在旧尺寸，切回横屏出现黑块/拉伸
  syncViewport();
  if (portraitPhone()) return; // 竖屏提示旋转，暂停渲染
  const dt = Math.min((now - lastTime) / 1000, 0.05);
  lastTime = now;
  // 音频看门狗：移动端重载机型后偶发音频会话被中断，定时兜底恢复上下文与引擎音，避免全程无声
  audioWatchdogAt += dt;
  if (audioWatchdogAt >= 1) {
    audioWatchdogAt = 0;
    if (!voice.muted && voice.audioCtx && voice.audioCtx.state !== 'running') {
      voice.audioCtx.resume().catch(() => {});
    }
    if ((phase === 'flying' || phase === 'ground' || phase === 'parachute') && !crashed && !sfx.active) {
      sfx.start();
    }
    if (sfx.muted !== voice.muted) sfx.setMuted(voice.muted);
  }
  document.body.classList.toggle('in-ground', phase === 'ground');
  document.body.classList.toggle('in-chute', phase === 'parachute');
  // 联机客机：不跑任何本地世界/物理逻辑，只上报输入并插值回放主机快照
  if (mp?.active && mp.role === 'guest' && phase === 'flying' && flight) {
    // 在快照回放覆盖前保存本地操纵杆，避免油门/起落架反馈环导致一顿一顿
    guestLocal = {
      throttle: flight.throttle, brakes: !!flight.brakes,
      gear: flight.gear, flaps: flight.flaps
    };
    mp.updateGuestInput(dt);
    mp.interpolate(dt);
    world.update(dt, flight.pos, flight.pos, false); // 只推进天空/波纹/地服/降水等环境动画
    missiles?.updateBursts(dt);
    cockpit?.update();
    updateCamera(dt);
    mp?.updateTags?.(camera);
    // 客机端不跑本地模拟，HUD 每 3 帧刷新一次即可，省下大量 DOM 与敌军统计开销
    if (++mpGuestHudFrame % 3 === 0) {
      updateHudButtons();
      updateBoostMissileHUD();
      if (store.enemyEnabled) updateEnemyHUD();
    }
    updatePlanArrow();
    updateAdaptiveResolution(dt);
    renderer.render(scene, camera);
    return;
  }
  // 陀螺仪驾驶：手指/键盘输入优先，无手动输入时由设备倾斜接管飞机与汽车的万向杆
  if (gyro.active && performance.now() > manualMoveUntil) {
    const gi = gyro.getInput();
    if (phase === 'ground' || phase === 'parachute') {
      ground?.setMove(gi.dx, gi.dy);
      race?.setInput({ dx: gi.dx, dy: gi.dy });
      chute?.setSteer(gi.dx, gi.dy);
    } else if (phase === 'flying' && flight && !crashed) {
      const roll = gi.dx * 0.65;
      const pitch = -gi.dy * 0.65; // 前倾推杆低头，后仰拉杆抬头
      flight.rollInput = roll;
      flight.pitchInput = pitch;
      flight.manualInput = Math.abs(roll) + Math.abs(pitch) > 0.08;
      if (cockpit?.knob) cockpit.knob.style.transform = `translate(${gi.dx * 28}px, ${gi.dy * 28}px)`;
    }
  }

  if (phase === 'flying' && flight) {
    checklist.update(flight, phase);
    updateFlightPlan();
    flightElapsed += dt;
    if (store.restMinutes > 0 && flightElapsed > store.restMinutes * 60) {
      pauseGame('rest');
      voice.say('飞行时间较长，请休息眼睛', { priority: true });
      show('rest-modal', true);
    }
    accumulator += dt;
    const step = 1 / 120;
    let guard = 0;
    while (accumulator >= step && guard++ < 8 && !crashed) {
      const navMsg = nav?.update(flight, step);
      if (navMsg === '自动降落完成' || navMsg === '掉头完成') {
        showAlert(navMsg === '自动降落完成' ? '🛬 自动降落完成' : '↩ 掉头完成', 1800);
      }
      if (navMsg && (flight.nav?.mode === 'off' || navMsg === '已交还手动操纵')) {
        world.clearLandingZone();
        el('quick-land')?.classList.remove('active');
      }
      const guide = { phase: missionState?.phase, target: missionState?.guideTarget };
      const res = stepFlight(flight, flight.mode, step, guide);
      if (res.crash) { flight.lastCrashRes = res; triggerCrash(); break; }
      if (res.landed) onLanded(res);
      accumulator -= step;
    }
    // 与天空中的 AI 航班相撞：双方爆炸
    if (!crashed && world?.traffic) {
      const hit = world.traffic.checkHit(flight.pos, Math.min(flight.config.wingspan * 0.34, 20));
      if (hit) {
        world.traffic.destroy(hit);
        missiles?.spawnBurst(hit.position, 1.4);
        triggerCrash(`撞上了 ${hit.name}`);
      }
    }
    // 与机场建筑（航站楼 / 塔台 / 机库 / 地标）相撞：直接爆炸，不再穿模
    if (!crashed && world?.checkBuildingHit) {
      const building = world.checkBuildingHit(flight.pos, Math.min(flight.config.wingspan * 0.32, 18));
      if (building) triggerCrash(`撞上了${building}`);
    }
    // 与自由世界地面/海面目标相撞：撞毁目标，大型载具还会引发本机爆炸
    if (!crashed && world?.life) {
      const lifeHit = world.life.checkHit(flight.pos, Math.min(flight.config.wingspan * 0.28, 16));
      if (lifeHit) {
        world.life.destroy(lifeHit);
        missiles?.spawnBurst(lifeHit.position, 1.5);
        if (lifeHit.kind !== 'person') {
          triggerCrash(`撞上了 ${lifeHit.name}`);
        } else {
          sfx.hit();
          showAlert(`撞到了 ${lifeHit.name}`, 1200);
        }
      }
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
      waterFx?.update(dt);
      airdrop?.update(dt);
      if (missionState?.mission?.kind === 'fire' && missionState.fireProgress > 0 && !missionState.fireExtinguished) {
        el('phase-banner').textContent = `FIRE FIGHTING · 火势已控制 ${Math.round(missionState.fireProgress)}%`;
      }
      sampleFlight(flightLog, flightElapsed, flight);
      const missionPhase = missionState?.phase;
      if (missionPhase && missionPhase !== flightLog.lastPhase) {
        flightLog.lastPhase = missionPhase;
        const labels = {
          takeoff: '开始滑跑', climb: '离地爬升', cruise: '进入巡航',
          approach: '开始进近', landing: '最终进近', rollout: '接地滑跑'
        };
        if (labels[missionPhase]) markEvent(flightLog, flightElapsed, labels[missionPhase]);
      }
      if (aircraft) {
        aircraft.root.position.copy(flight.pos);
        aircraft.root.rotation.set(flight.pitch, flight.yaw, flight.roll, 'YXZ');
        updateAircraftVisuals(aircraft, flight, now / 1000);
      }
      cockpit.update();
      updateAdvancedHUD();
      updateBoostMissileHUD();
      updateNavHUD();
    }
    updateCamera(dt);
    sfx.update(dt, flight);
    sfx.updateAmbient(dt, {
      rain: WEATHER_PRESETS[store.weather]?.precip === 'rain' ? (store.weather === 'storm' ? 1 : 0.65) : 0,
      thunder: store.weather === 'storm'
    });
    world.update(dt, flight.pos, camera.position);
    mp?.updateHost?.(dt, now);
    mp?.updateTags?.(camera);
    if (missiles) missiles.update(dt);
    if (supply) {
      const extra = mp?.active && mp.role === 'host' && mp.guestFlight?.pos
        ? [{
          pos: mp.guestFlight.pos,
          onGround: (mp.guestFlight.speed || 0) < 25,
          speed: mp.guestFlight.speed,
          missiles: mp.guestMissiles,
          who: 'guest'
        }]
        : [];
      supply.update(dt, flight, missiles, {
        authority: !(mp?.active && mp.role === 'guest'), extraTargets: extra,
        playerHp: enemy ? enemy.playerHp : 1,
        playerMaxHp: enemy ? enemy.playerMaxHp : 1
      });
    }
    if (refuel) {
      const extra = mp?.active && mp.role === 'host' && mp.guestFlight
        ? [{ pos: mp.guestFlight.pos, state: mp.guestFlight, missiles: mp.guestMissiles, who: 'guest' }]
        : [];
      refuel.update(dt, flight, missiles, {
        authority: !(mp?.active && mp.role === 'guest'), extraTargets: extra
      });
    }
    if (flight) {
      if (flight.refuelShieldTimer > 0) flight.refuelShieldTimer = Math.max(0, flight.refuelShieldTimer - dt);
      const shielded = (flight.refuelShieldTimer || 0) > 0;
      refuelShield.visible = shielded && phase === 'flying';
      if (refuelShield.visible) {
        refuelShield.position.copy(flight.pos);
        const s = Math.max(1, (flight.config?.wingspan || 24) / 24);
        refuelShield.scale.setScalar(s * (1 + Math.sin(now * 0.006) * 0.04));
        refuelShield.material.opacity = 0.16 + Math.sin(now * 0.008) * 0.06;
      }
    }
    updateRefuelHUD();
    if (enemy) {
      const ps = enemyPlayerState();
      if (ps) { enemy.update(dt, ps); updateEnemyHUD(); }
    }
    if (playerDamage) {
      playerDamage.update(dt, flight,
        enemy ? { hp: enemy.playerHp, maxHp: enemy.playerMaxHp } : null,
        aircraft?.root, aircraft?.config);
      updatePlayerDamageHUD();
      updateRepairGuide();
      updateLandingGuide();
      cockpitAlerts?.update(dt, flight, playerDamage.getState(), {
        flying: !crashed,
        onStrip: world?.isOverRunway?.(flight.pos.x, flight.pos.z) || !!landingSpot,
        groundY: world?.groundHeight?.(flight.pos.x, flight.pos.z),
        assisted: !!flight.autoAssist
      });
    }
    updateRangeHint();
    // 小地图：每 3 帧刷新一次即可（地图不随帧率抖动）
    if (minimap && !el('minimap-panel').classList.contains('hidden')) {
      minimapTick = (minimapTick + 1) % 3;
      if (minimapTick === 0) minimap.draw(flight, missionState?.rings || [], supply?.getRepairPoints?.() || []);
    }
  } else if (phase === 'ground' && race?.active) {
    race.update(dt);
    raceHud?.update(race.getHudState());
    sfx.updateGround(dt, {
      driving: true, speed: Math.abs(race.speed),
      drifting: race.drifting, slip: Math.abs(race.slip)
    });
    sfx.updateAmbient(dt, {
      rain: WEATHER_PRESETS[store.weather]?.precip === 'rain' ? (store.weather === 'storm' ? 1 : 0.65) : 0,
      thunder: store.weather === 'storm'
    });
    world.update(dt, race.car?.position || ground?.character.position);
    updateRangeHint();
  } else if (phase === 'ground' && ground?.active) {
    chute?.updatePlaneOnly(dt);
    ground.update(dt, now / 1000);
    updateGroundHUD();
    sfx.updateGround(dt, { driving: ground.mode === 'vehicle', speed: ground.speed });
    sfx.updateAmbient(dt, {
      rain: WEATHER_PRESETS[store.weather]?.precip === 'rain' ? (store.weather === 'storm' ? 1 : 0.65) : 0,
      thunder: store.weather === 'storm'
    });
    world.update(dt, ground.character.position);
    if (enemy) {
      const ps = enemyPlayerState();
      if (ps) { enemy.update(dt, ps); updateEnemyHUD(); }
    }
    updateRangeHint();
  } else if (phase === 'parachute' && chute) {
    const c = chute;
    const res = c.update(dt, flight?.pos);
    if (chute === c) {
      c.updateCamera(camera, dt);
      el('chute-phase').textContent = c.canopyOpen ? '☂ 伞降滑翔' : '🪂 自由落体';
      el('chute-alt').textContent = `高度 ${Math.round(res?.agl ?? 0)}m`;
      el('btn-canopy').textContent = c.canopyOpen ? '✂ 收伞' : '☂ 开伞';
    }
    world.update(dt, c.pos, camera.position);
    if (missiles) missiles.update(dt);
    if (enemy) {
      const ps = enemyPlayerState();
      // 跳伞期间敌军继续巡逻，但不会把伞兵当作可击落目标
      if (ps) { enemy.update(dt, { ...ps, alive: false }); updateEnemyHUD(); }
    }
    sfx.updateAmbient(dt, {
      rain: WEATHER_PRESETS[store.weather]?.precip === 'rain' ? (store.weather === 'storm' ? 1 : 0.65) : 0,
      thunder: store.weather === 'storm'
    });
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

  updateHudButtons();
  if (hangar.active) hangar.update(dt);
  // 爆炸粒子与相机震动
  const shake = explosion.update(dt);
  if (shake > 0) {
    const amp = shake * shake * 1.6;
    camera.position.x += (Math.random() - 0.5) * amp;
    camera.position.y += (Math.random() - 0.5) * amp;
    camera.position.z += (Math.random() - 0.5) * amp;
  }
  updatePlanArrow();
  updateAdaptiveResolution(dt);
  renderer.render(scene, camera);
}

/* ---------- 自定义航线 / 飞行计划 ---------- */
const ROUTE_KEY = 'xiaomao-airport-route-v1';
const flightPlan = { points: [], active: 0, running: false, ring: null, beacons: [], planning: false, tick: 0 };
const PLAN_ARROWS = ['↑', '↗', '→', '↘', '↓', '↙', '←', '↖'];

/* ---------- 视角中上位置的蓝色立体折面导航指针（相机挂载，真实三维指向） ---------- */
const planArrow = (() => {
  const root = new THREE.Group();
  root.name = 'PlanArrowHUD';
  root.position.set(0, 1.95, -8);
  root.visible = false;

  // 闭合 8 面立体箭镞：尖端沿 -Z 指向目标，前脊 C + 后脊 D 构成真实体积，尾部内凹成 V
  const T = [0, -0.30, -0.30];
  const L = [-0.21, 0.20, 0.02];
  const R = [0.21, 0.20, 0.02];
  const C = [0, 0.02, -0.10];
  const D = [0, 0.10, 0.24];
  const B = [0, 0.12, 0.02];
  const faces = [
    [T, C, L, '#ffd97a'], // 正面左主（亮）
    [T, R, C, '#e07b1a'], // 正面右主（暗）
    [C, B, L, '#ffb547'], // 正面左尾
    [C, R, B, '#b85a0e'], // 正面右尾
    [T, L, D, '#f29e35'], // 背面左主
    [T, D, R, '#a64b0a'], // 背面右主
    [L, B, D, '#d97c1c'], // 背面左尾
    [R, D, B, '#7d3406']  // 背面右尾
  ];
  const positions = [], colors = [];
  for (const [a, b, c, hex] of faces) {
    const col = new THREE.Color(hex);
    for (const v of [a, b, c]) {
      positions.push(v[0], v[1], v[2]);
      colors.push(col.r, col.g, col.b);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  const pointer = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
    vertexColors: true, side: THREE.DoubleSide,
    transparent: true, opacity: 0.96,
    depthTest: false, depthWrite: false, fog: false, toneMapped: false
  }));
  pointer.renderOrder = 999;
  root.add(pointer);
  camera.add(root);
  return { root, pointer };
})();
const _arrowTo = new THREE.Vector3();
const _arrowInv = new THREE.Quaternion();
const _arrowFwd = new THREE.Vector3(0, 0, -1);
const _arrowUp = new THREE.Vector3(0, 1, 0);
const _arrowU = new THREE.Vector3();
const _arrowOpen = new THREE.Vector3();
const _arrowRollAxis = new THREE.Vector3();
const _arrowRoll = new THREE.Quaternion();
/** 用四元数让指针尖端沿真实三维方向指向目标，并自动滚转让折面始终正对视线 */
function updatePlanArrow() {
  const p = flightPlan.running && phase === 'flying' && flight?.pos && world
    ? flightPlan.points[flightPlan.active] : null;
  if (!p) { planArrow.root.visible = false; return; }
  const y = (world.groundHeight?.(p.x, p.z) ?? 0) + 320;
  _arrowTo.set(p.x - camera.position.x, y - camera.position.y, p.z - camera.position.z).normalize();
  _arrowInv.copy(camera.quaternion).invert();
  _arrowTo.applyQuaternion(_arrowInv); // 相机局部：前方 -Z、右 +X、上 +Y
  const azimuth = Math.atan2(_arrowTo.x, -_arrowTo.z);
  const elevation = Math.atan2(_arrowTo.y, Math.hypot(_arrowTo.x, _arrowTo.z));
  // 侧后方压到相机前半空间，避免指针穿到脸前；正后方朝下提示掉头
  if (_arrowTo.z > -0.18) {
    const horiz = Math.hypot(_arrowTo.x, _arrowTo.y);
    if (horiz < 0.001) _arrowTo.set(0, -1, -0.18).normalize();
    else {
      _arrowTo.x = _arrowTo.x / horiz * 0.984;
      _arrowTo.y = _arrowTo.y / horiz * 0.984;
      _arrowTo.z = -0.18;
    }
  }
  planArrow.pointer.quaternion.setFromUnitVectors(_arrowFwd, _arrowTo);
  // 绕指针轴滚转，使两翼张开方向 (+Y) 在屏幕投影上尽量朝下，保持折面可读
  _arrowU.copy(_arrowUp).applyQuaternion(planArrow.pointer.quaternion);
  _arrowOpen.set(0, -1, 0).addScaledVector(_arrowTo, _arrowTo.y);
  if (_arrowOpen.lengthSq() < 1e-5) _arrowOpen.set(1, 0, 0).addScaledVector(_arrowTo, -_arrowTo.x);
  _arrowOpen.normalize();
  const cos = Math.max(-1, Math.min(1, _arrowU.dot(_arrowOpen)));
  let roll = Math.acos(cos);
  _arrowRollAxis.crossVectors(_arrowU, _arrowOpen);
  if (_arrowRollAxis.dot(_arrowTo) < 0) roll = -roll;
  if (Math.abs(roll) > 1e-4) {
    _arrowRoll.setFromAxisAngle(_arrowTo, roll);
    planArrow.pointer.quaternion.premultiply(_arrowRoll);
  }

  const compact = window.innerHeight < 520;
  planArrow.root.position.y = compact ? 2.05 : 1.95;
  planArrow.root.scale.setScalar(compact ? 0.82 : 0.98);
  planArrow.root.visible = true;
}

function loadFlightPlan() {
  try {
    const arr = JSON.parse(localStorage.getItem(ROUTE_KEY) || '[]');
    if (Array.isArray(arr)) flightPlan.points = arr.filter(p =>
      Number.isFinite(p?.x) && Number.isFinite(p?.z)).slice(0, 8);
  } catch (_) { flightPlan.points = []; }
}
function saveFlightPlan() {
  try { localStorage.setItem(ROUTE_KEY, JSON.stringify(flightPlan.points)); } catch (_) {}
}
function clearPlanBeacons() {
  for (const b of flightPlan.beacons) removeTempRing(b);
  flightPlan.beacons = [];
  flightPlan.ring = null;
}
/** 为每个已规划航点建立 3D 光环 + 光柱；规划阶段即可见，当前目标高亮橙色 */
function refreshPlanBeacons() {
  if (!world) return;
  while (flightPlan.beacons.length > flightPlan.points.length) {
    removeTempRing(flightPlan.beacons.pop());
  }
  flightPlan.points.forEach((p, i) => {
    const y = (world.groundHeight?.(p.x, p.z) ?? 0) + 320;
    let b = flightPlan.beacons[i];
    if (!b) {
      b = world.addPlanBeacon(p.x, y, p.z, i === flightPlan.active);
      flightPlan.beacons.push(b);
    } else {
      b.position.set(p.x, y, p.z);
      world.setPlanBeaconActive(b, i === flightPlan.active);
    }
  });
  flightPlan.ring = flightPlan.beacons[flightPlan.active] || null;
  minimap?.setRoute(flightPlan.points, flightPlan.active);
}
function stopFlightPlan() {
  flightPlan.running = false;
  refreshPlanBeacons();
  const startBtn = el('fp-start');
  if (startBtn) startBtn.textContent = '▶ 开始航线';
  updatePlanStatusHUD();
}
function syncFlightPlanUI() {
  const modeBtn = el('fp-mode'), startBtn = el('fp-start'), clearBtn = el('fp-clear');
  modeBtn?.classList.toggle('active', flightPlan.planning);
  if (modeBtn) modeBtn.textContent = flightPlan.planning ? '✓ 完成规划' : '✎ 规划航线';
  if (startBtn) {
    startBtn.classList.toggle('hidden', flightPlan.points.length < 2);
    startBtn.textContent = flightPlan.running ? '⏹ 停止航线' : '▶ 开始航线';
  }
  clearBtn?.classList.toggle('hidden', flightPlan.points.length === 0);
  refreshPlanBeacons();
  const cap = el('minimap-caption');
  if (cap) cap.textContent = flightPlan.planning
    ? `规划中 ${flightPlan.points.length}/8 · 点击地图添加`
    : `${world?.map?.name || 'XiaoMao 领空'} · ${minimap?.zoom ? '近景' : '全图'}`;
  updatePlanStatusHUD();
}
/** 航线目标方位与距离提示，帮助孩子在天空里找到航标 */
function updatePlanStatusHUD() {
  const box = el('plan-status'), txt = el('plan-status-text');
  if (!box || !txt) return;
  const p = flightPlan.running && phase === 'flying' && flight?.pos
    ? flightPlan.points[flightPlan.active] : null;
  if (!p) { box.classList.add('hidden'); return; }
  const dx = p.x - flight.pos.x, dz = p.z - flight.pos.z;
  const dist = Math.hypot(dx, dz);
  const rel = Math.atan2(dx, -dz) + (flight.yaw || 0);
  const idx = ((Math.round(rel / (Math.PI / 4)) % 8) + 8) % 8;
  const d = dist >= 1000 ? `${(dist / 1000).toFixed(1)} 公里` : `${Math.round(dist)} 米`;
  txt.textContent = `🗺 航点 ${flightPlan.active + 1}/${flightPlan.points.length} ${PLAN_ARROWS[idx]} ${d}`;
  box.classList.remove('hidden');
}
function updateFlightPlan() {
  if (!flightPlan.running || phase !== 'flying' || !flight?.pos) { updatePlanStatusHUD(); return; }
  updatePlanStatusHUD(); // 方位与距离每帧刷新，低帧率设备也不滞后
  if (++flightPlan.tick % 8 !== 0) return; // 航点穿越判定约每 0.13 秒一次
  const p = flightPlan.points[flightPlan.active];
  if (!p) { stopFlightPlan(); return; }
  const dist = Math.hypot(flight.pos.x - p.x, flight.pos.z - p.z);
  if (dist > 180) return;
  flightPlan.active++;
  if (flightPlan.active >= flightPlan.points.length) {
    showAlert('🗺 自定义航线全部完成！', 2400);
    voice.subtitle('自定义航线完成');
    stopFlightPlan();
    flightPlan.active = 0;
    syncFlightPlanUI();
    return;
  }
  showAlert(`🗺 航点 ${flightPlan.active} / ${flightPlan.points.length} 已通过，前往下一航点`, 1600);
  syncFlightPlanUI();
}
loadFlightPlan();
el('fp-mode')?.addEventListener('click', () => {
  flightPlan.planning = !flightPlan.planning;
  if (flightPlan.planning) {
    if (flightPlan.running) stopFlightPlan();
    if (minimap?.zoom > 0.5) minimap.toggleZoom();
  }
  showAlert(flightPlan.planning ? '🗺 点击小地图添加航点（最多 8 个）' : '🗺 航线规划已结束', 1800);
  syncFlightPlanUI();
});
el('fp-clear')?.addEventListener('click', () => {
  flightPlan.points = [];
  flightPlan.active = 0;
  clearPlanBeacons();
  stopFlightPlan();
  saveFlightPlan();
  syncFlightPlanUI();
});
el('fp-start')?.addEventListener('click', () => {
  if (flightPlan.running) { stopFlightPlan(); syncFlightPlanUI(); return; }
  if (flightPlan.points.length < 2) return;
  flightPlan.planning = false;
  flightPlan.active = 0;
  flightPlan.running = true;
  syncFlightPlanUI();
  showAlert('🗺 自定义航线已接通，跟随橙色航标飞行', 2200);
});
el('minimap-canvas')?.addEventListener('pointerdown', (e) => {
  if (!flightPlan.planning || !minimap) return;
  e.preventDefault(); e.stopPropagation();
  const cv = e.currentTarget, rect = cv.getBoundingClientRect();
  const px = (e.clientX - rect.left) * cv.width / rect.width;
  const py = (e.clientY - rect.top) * cv.height / rect.height;
  const p = minimap.worldFromCanvas(px, py, flight);
  if (flightPlan.points.length >= 8) {
    showAlert('🗺 最多规划 8 个航点，请先清空或开始航线', 1800);
    return;
  }
  flightPlan.points.push({ x: Math.round(p.x), z: Math.round(p.z) });
  saveFlightPlan();
  syncFlightPlanUI();
  showAlert(`🗺 已添加航点 ${flightPlan.points.length}，天空中出现对应光环`, 1400);
});
syncFlightPlanUI();

/* ---------- 启动 ---------- */
// 后台标签页 rAF 会被浏览器冻结，加超时兜底避免初始化卡在「正在唤醒」
const nextFrame = () => new Promise(r => {
  let done = false;
  const finish = () => { if (!done) { done = true; r(); } };
  requestAnimationFrame(() => setTimeout(finish, 30));
  setTimeout(finish, 120);
});

async function init() {
  gyro.setFlipX(!!store.gyroFlipX);
  // 陀螺仪存档恢复：Android/桌面可直接启用；iOS 需用户点击首页按钮授权
  if (store.controlMode === 'gyro' && gyro.supported && !gyro.needsPermission) gyro.enable();
  // 资源离线缓存：首次加载后写入 Cache Storage，刷新页面无需重下模型与贴图
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  }
  sanitizeSelection(store);
  renderGrowthPanel();
  updateMenuScale();
  const qKey = applyQualityTier(store.quality);
  adaptiveRes.max = QUALITY_PRESET.maxDpr;
  adaptiveRes.baseCull = QUALITY_PRESET.cull;
  adaptiveRes.baseTrafficVis = QUALITY_PRESET.trafficVis;
  adaptiveRes.current = Math.min(window.devicePixelRatio || 1, adaptiveRes.max);
  renderer.setPixelRatio(adaptiveRes.current);
  // 尽早铺满真实可见表面（含 PWA 冷启动时延迟生效的安全区 / 系统栏）
  syncViewport(true);
  watchViewportSettling();
  for (const ms of [200, 600, 1200, 2000]) setTimeout(() => syncViewport(true), ms);
  renderer.shadowMap.enabled = qKey !== 'low';
  setLoading(6, '正在唤醒 XiaoMao 机场…');
  // 首帧品牌启动屏完成交接：此后由 #loading 接管，彻底消除桌面快捷方式启动白屏
  const bootSplash = el('boot-splash');
  if (bootSplash) {
    const drop = () => bootSplash.remove();
    requestAnimationFrame(drop);
    setTimeout(drop, 250);
  }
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
  // 邀请链接 ?room=XXXX：自动切到联机 Tab 并预填房间码，不自动加入避免误连
  try { const savedRelay = localStorage.getItem('xm-mp-relay'); if (savedRelay && el('mp-relay')) el('mp-relay').value = savedRelay; } catch (_) {}
  const inviteCode = normalizeRoomCode(new URLSearchParams(location.search).get('room') || '');
  if (inviteCode) {
    document.querySelector('.menu-tab[data-tab="multiplayer"]')?.click();
    el('mp-code').value = inviteCode;
    mpSetStatus(`检测到房间 ${inviteCode}，点「加入房间」即可与队友联机`, 'ok');
  }
  requestAnimationFrame(tick);
}

// 切后台返回后 AudioContext 会再次被挂起/中断：每次首次触摸都兜底解锁，而不只限页面首次
window.addEventListener('pointerdown', () => { if (!voice.audioCtx || voice.audioCtx.state !== 'running') voice.unlock(); });

// 调试探针（本地测试用）——仅在开发模式暴露，生产构建自动剔除
if (__DEV_DEBUG__) {
window.__audioDebug = () => ({
  state: voice.audioCtx?.state || null, sfxActive: sfx.active,
  muted: voice.muted, sfxMuted: sfx.muted, cache: audioCache.debug()
});
window.__audioSuspendTest = () => voice.audioCtx?.suspend();
// 调试探针（本地测试用）
window.__vpDebug = () => ({ w: lastViewW, h: lastViewH, pr: lastViewPr, appW: app.clientWidth, appH: app.clientHeight, bufW: renderer.domElement.width, bufH: renderer.domElement.height, fullW: document.documentElement.style.getPropertyValue('--full-w'), fullH: document.documentElement.style.getPropertyValue('--full-h'), standalone: isStandalonePwa(), innerW: window.innerWidth, innerH: window.innerHeight, screenW: screen.width, screenH: screen.height, phase, portrait: portraitPhone(), hidden: document.hidden });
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
window.__zoneDebug = () => ({
  fire: world.fireZone?.position?.toArray?.().map(Math.round) || null,
  fireIntensity: world.fireZoneState?.intensity ?? null,
  drop: world.dropZone?.position?.toArray?.().map(Math.round) || null,
  airdropPacks: airdrop?.packs?.length || 0,
  waterDrops: waterFx?.drops?.filter(d => d.life > 0).length || 0,
  mission: missionState ? {
    kind: missionState.mission?.kind,
    fireProgress: missionState.fireProgress,
    fireExtinguished: missionState.fireExtinguished,
    waterSpray: missionState.waterSpray,
    delivered: missionState.delivered
  } : null
});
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

// 调试：音效引擎状态
window.__sfxDebug = () => ({
  active: sfx.active, muted: sfx.muted, volume: sfx.volume,
  ctxState: sfx.ctx?.state || 'unbound',
  engineGain: +(sfx.nodes?.engGain.gain.value ?? 0).toFixed(4),
  oscFreq: +(sfx.nodes?.osc1.frequency.value ?? 0).toFixed(1),
  windGain: +(sfx.nodes?.windGain.gain.value ?? 0).toFixed(4),
  jetGain: +(sfx.nodes?.jetGain.gain.value ?? 0).toFixed(4)
});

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

// 调试：空中交通与导弹状态
window.__decalDebug = () => {
  const count = (root) => {
    let n = 0;
    root?.traverse(o => { if (o.name === 'livery-decals') n += o.children.length; });
    return n;
  };
  return { hangar: count(hangar?.planeHolder), flight: count(aircraft?.root) };
};
window.__trafficDebug = () => ({
  total: world?.traffic?.planes?.length || 0,
  alive: world?.traffic?.getTargets?.().length || 0,
  targets: (world?.traffic?.getTargets?.() || []).map(t => ({
    id: t.id, name: t.name, radius: t.radius,
    x: Math.round(t.position.x), y: Math.round(t.position.y), z: Math.round(t.position.z)
  }))
});
// 调试：自由世界动态生命与统一目标池
window.__gyroDebug = () => gyro.debugInfo();
window.__gyroSim = (beta = 0, gamma = 0) => {
  const e = new Event('deviceorientation');
  Object.defineProperty(e, 'beta', { value: beta });
  Object.defineProperty(e, 'gamma', { value: gamma });
  window.dispatchEvent(e);
  return gyro.debugInfo();
};
window.__previewTurretDebug = () => {
  const root = hangar?.planeHolder;
  if (!root) return null;
  const box = new THREE.Box3().setFromObject(root);
  let turret = null;
  root.traverse(o => { if (o.userData?.turret) turret = o.userData.turret; });
  const tb = turret ? new THREE.Box3().setFromObject(turret) : null;
  return {
    kind: hangar.previewKind,
    rootBox: { min: box.min.toArray().map(v => +v.toFixed(2)), max: box.max.toArray().map(v => +v.toFixed(2)) },
    turretBox: tb ? {
      min: tb.min.toArray().map(v => +v.toFixed(2)),
      max: tb.max.toArray().map(v => +v.toFixed(2)),
      center: tb.getCenter(new THREE.Vector3()).toArray().map(v => +v.toFixed(2))
    } : null,
    turretInsideRoot: !!(tb && box.containsBox(tb))
  };
};
window.__lifeDebug = () => ({
  counts: world?.life?.counts || {},
  total: world?.life?.entities?.length || 0,
  alive: world?.life?.getTargets?.().length || 0,
  allTargets: (world?.traffic?.getTargets?.().length || 0) + (world?.life?.getTargets?.().length || 0),
  templates: world?.life?.templates ? [...world.life.templates.keys()] : [],
  colliders: world?.buildingColliders?.length || 0,
  roadPaths: world?.roadPaths?.length || 0,
  riverPaths: world?.riverPaths?.length || 0,
  seaDeep: (() => {
    const p = world?.life?.seaLanes?.[0];
    if (!p) return 0;
    const pts = p.points;
    return +(pts.filter(v => world.groundHeight(v.x, v.z) < -24).length / pts.length).toFixed(2);
  })(),
  sample: (world?.life?.entities || []).slice(0, 6).map(e => ({
    name: e.name, kind: e.kind, model: e.model,
    x: Math.round(e.holder.position.x), y: +e.holder.position.y.toFixed(1), z: Math.round(e.holder.position.z)
  }))
});
window.__settlementsDebug = () => {
  const s = world?.settlements;
  if (!s) return null;
  return {
    templates: [...s.templates.keys()].map(k => ({
      key: k, height: s.templates.get(k).height, width: +s.templates.get(k).width.toFixed(1),
      verts: s.templates.get(k).geo.attributes.position.count,
      box: s.templates.get(k).geo.boundingBox ?
        [s.templates.get(k).geo.boundingBox.min.toArray().map(v => +v.toFixed(1)),
         s.templates.get(k).geo.boundingBox.max.toArray().map(v => +v.toFixed(1))] : null,
      attrType: s.templates.get(k).geo.attributes.position.array.constructor.name
    })),
    clusters: s.clusters.length,
    visibleClusters: s.clusters.filter(c => c.group.visible).length,
    buildings: s.buildingCount,
    destroyed: s.destroyedCount,
    damaged: (world?.life?.entities || []).filter(e => e.kind === 'building' && (e.stage > 0 || !e.alive)).length,
    targets: world?.life?.getTargets?.().filter(t => t.kind === 'building').length || 0,
    visibleBuildings: s.clusters.filter(c => c.group.visible).reduce((n, c) => n + c.items.length, 0),
    citySpecs: s.citySpecs.length,
    started: s.started,
    flightPos: flight ? flight.pos.toArray().map(Math.round) : null
  };
};
window.__rendererInfo = () => renderer?.info?.render ? {
  calls: renderer.info.render.calls,
  triangles: renderer.info.render.triangles,
  geometries: renderer.info.memory.geometries,
  textures: renderer.info.memory.textures
} : null;
window.__sceneStats = () => {
  const groups = {};
  let objs = 0;
  scene.traverseVisible(o => {
    if (!o.isMesh && !o.isSprite && !o.isLine && !o.isPoints) return;
    objs++;
    let p = o, root = '';
    while (p && !root) { if (p.name) root = p.name; p = p.parent; }
    const key = root.startsWith('settlement-') ? 'settlements' : (root || '(scene)');
    const g = groups[key] || (groups[key] = { count: 0, tris: 0 });
    g.count++;
    const geo = o.geometry;
    const tri = geo ? (geo.index ? geo.index.count : (geo.attributes.position?.count || 0)) / 3 : 2;
    g.tris += Math.round(tri * (o.isInstancedMesh ? o.count : 1));
  });
  return { objs, groups };
};
window.__settlementInspect = (name = 'city-0') => {
  const s = world?.settlements;
  const c = s?.clusters.find(x => x.name === name);
  if (!c) return { names: s?.clusters.slice(0, 8).map(x => x.name) };
  return {
    name: c.name, visible: c.group.visible, center: c.center.toArray().map(Math.round),
    items: c.items.length,
    meshes: c.meshes.map(m => ({
      name: m.name, count: m.count, visible: m.visible,
      sphere: m.boundingSphere ? { c: m.boundingSphere.center.toArray().map(Math.round), r: Math.round(m.boundingSphere.radius) } : null,
      map: !!m.material?.map, matColor: m.material?.color?.getHexString(),
      geoBox: m.geometry?.boundingBox ? {
        min: m.geometry.boundingBox.min.toArray().map(v => +v.toFixed(1)),
        max: m.geometry.boundingBox.max.toArray().map(v => +v.toFixed(1))
      } : null
    })),
    firstItem: c.items[0] ? { pos: [c.items[0].x, c.items[0].y, c.items[0].z], key: c.items[0].key } : null
  };
};
window.__lifeStep = (dt = 0.1) => { world?.life?.update(dt, camera.position); return window.__lifeDebug(); };
window.__hitLifeTarget = (kind, weapon = 'missile') => {
  if (!flight || !world?.life || !missiles) return null;
  const e = world.life.entities.find(x => x.kind === kind && x.alive);
  if (!e) return null;
  const p = e.holder.position;
  const starsBefore = store.stars;
  flight.pos.set(p.x, p.y + (weapon === 'gun' ? 6 : 45), p.z + (weapon === 'gun' ? 180 : 220));
  flight.yaw = Math.atan2(-(p.x - flight.pos.x), -(p.z - flight.pos.z));
  flight.pitch = weapon === 'gun' ? 0 : -0.18;
  flight.speed = 120;
  let fired = false, locked = null, gunHit = false;
  if (weapon === 'gun') {
    missiles.gunCooldown = 0;
    fired = missiles.gun(flight);
    gunHit = missiles.lastGunHit;
  } else {
    missiles.cooldown = 0;
    fired = missiles.fire(flight);
    locked = missiles.lastLock?.name || null;
    for (let k = 0; k < 60; k++) missiles.update(0.05);
  }
  return { fired, locked, gunHit, hitName: missiles.lastGunHitTarget?.name || null,
    name: e.name, alive: e.alive, starsGain: store.stars - starsBefore };
};
window.__landmarkHitCheck = () => {
  const e = world?.life?.entities?.find(x => x.kind === 'landmark' && x.alive && x.collider);
  if (!e) return null;
  const c = e.collider;
  return { name: e.name, hit: world.checkBuildingHit({ x: (c.minX + c.maxX) / 2, y: c.minY + 5, z: (c.minZ + c.maxZ) / 2 }, 10) };
};
window.__lifeLook = (kind, dist = 60, modelFilter = null) => {
  const e = (world?.life?.entities || []).find(x => x.kind === kind && x.alive && (!modelFilter || x.model === modelFilter));
  if (!e) return null;
  const p = e.holder.position;
  const d = Math.max(dist, (e.radius || 8) * 2.4);
  const lookY = p.y + (e.kind === 'person' ? 1 : e.kind === 'car' ? 1.5 : e.kind === 'landmark' ? (e.height || 30) * 0.45 : e.kind === 'building' ? (e.height || 24) * 0.5 : e.kind === 'ship' ? 10 : 4);
  const cx = p.x + d * 0.45, cz = p.z + d;
  const ground = world.groundHeight(cx, cz);
  const cy = Math.max(p.y + d * 0.32, ground + 12, e.kind === 'ship' ? 45 : e.kind === 'building' ? (e.height || 24) * 0.75 : 0);
  window.__setCam(cx, cy, cz, p.x, lookY, p.z);
  return { name: e.name, kind: e.kind, model: e.model, pos: p.toArray().map(v => +v.toFixed(1)), yaw: +e.yaw.toFixed(2) };
};
window.__missileDebug = () => ({
  ammo: missiles?.unlimited ? '∞' : (missiles?.ammo ?? 0),
  active: missiles?.missiles?.length ?? 0,
  bombs: missiles?.bombs?.length ?? 0,
  flares: missiles?.flares?.length ?? 0,
  bursts: missiles?.bursts?.length ?? 0,
  boostActive: !!flight?.boostActive,
  boostTimer: +(flight?.boostTimer || 0).toFixed(2),
  boostCooldown: +(flight?.boostCooldown || 0).toFixed(2)
});

window.__flareDebug = () => {
  if (!flight || !missiles) return null;
  const yaw = flight.yaw || 0, pitch = flight.pitch || 0;
  const fwd = new THREE.Vector3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)).normalize();
  const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
  const tailOffset = Math.max(6, (flight.config?.length || (flight.config?.wingspan || 14) * 1.1) * 0.5);
  const active = missiles.flares.filter(f => f.group.visible && f.delay <= 0);
  const rel = active.map(f => {
    const d = f.pos.clone().sub(flight.pos);
    return { back: +(-d.dot(fwd)).toFixed(1), side: +d.dot(right).toFixed(1), down: +(-d.y).toFixed(1) };
  });
  return {
    count: missiles.flares.length, active: active.length,
    tailOffset: +tailOffset.toFixed(1), span: flight.config?.wingspan, length: flight.config?.length,
    minBack: rel.length ? Math.min(...rel.map(r => r.back)) : null,
    maxSide: rel.length ? Math.max(...rel.map(r => Math.abs(r.side))) : null,
    left: rel.filter(r => r.side < 0).length, right: rel.filter(r => r.side > 0).length,
    sample: rel.slice(0, 6)
  };
};
window.__stepMissiles = (dt = 0.05) => {
  const before = missiles?.missiles?.[0]?.pos?.clone?.();
  missiles?.update(dt);
  const m = missiles?.missiles?.[0];
  const dz = (m && before) ? Number((m.pos.z - before.z).toFixed(3)) : null;
  const velLen = m ? Number(m.vel.length().toFixed(1)) : null;
  const age = m ? Number(m.age.toFixed(2)) : null;
  return { ...window.__missileDebug(), dz, velLen, age };
};
window.__cameraScreenCheck = () => {
  if (!flight) return null;
  const p = flight.pos.clone().project(camera);
  return {
    view: camDir.viewId,
    yaw: +flight.yaw.toFixed(3),
    ndc: [+p.x.toFixed(3), +p.y.toFixed(3), +p.z.toFixed(3)],
    inView: Math.abs(p.x) < 0.95 && Math.abs(p.y) < 0.95 && p.z > -1 && p.z < 1,
    camPos: camera.position.toArray().map(v => +v.toFixed(1)),
    planePos: flight.pos.toArray().map(v => +v.toFixed(1))
  };
};
window.__camStep = (dt = 0.05) => {
  updateCamera(dt);
  camera.updateMatrixWorld(true);
  return window.__cameraScreenCheck();
};
window.__setYaw = (yaw) => {
  if (!flight) return null;
  flight.yaw = yaw;
  flight.vel.set(-Math.sin(yaw) * flight.speed, 0, -Math.cos(yaw) * flight.speed);
  camDir.snap(flight);
  camera.updateMatrixWorld(true);
  return window.__cameraScreenCheck();
};
window.__navAction = (action) => { runNavAction(action); return flight?.nav; };
window.__setRunway = (airport, index) => {
  selectedRunway = { airport, index };
  populateNavSelectors();
  return selectedRunway;
};
window.__groundStepOnce = (dt = 0.05) => {
  if (!ground?.active) return 'inactive';
  ground.update(dt, performance.now() / 1000);
  updateGroundHUD();
  return window.__groundDebug();
};
window.__groundAction = () => {
  const msg = ground?.action();
  updateGroundHUD();
  return { msg, ...window.__groundDebug() };
};
window.__groundWeapon = () => {
  const r = groundAction('vehicleWeapon');
  return { fired: !!r, msg: r?.msg || null, sfx: r?.sfx || null, ...window.__groundDebug() };
};
window.__vehicleWeaponDebug = () => {
  const btn = document.querySelector('#btn-vehicle-weapon');
  const pad = document.querySelector('#vehicle-fire-pad');
  const rect = btn?.getBoundingClientRect();
  const m = ground?.vehicleMissiles?.[0];
  return {
    mode: ground?.mode,
    vehicleId: ground?.vehicleCfg?.id || null,
    weapon: ground?.vehicleCfg?.weapon || null,
    cd: ground?.cd?.vehicleWeapon || 0,
    missiles: ground?.vehicleMissiles?.length || 0,
    missileHeading: m ? { vel: m.vel.toArray().map(v => +v.toFixed(1)), nose: m.mesh.getWorldDirection(new THREE.Vector3()).negate().toArray().map(v => +v.toFixed(1)) } : null,
    turretYaw: ground?.driven?.userData?.turret?.rotation.y || 0,
    aim: ground?.lastAim?.target?.name || null,
    aimKind: ground?.lastAim?.target?.kind || null,
    aimDist: ground?.lastAim?.target?.position ? +ground.lastAim.target.position.distanceTo(ground.driven?.position || ground.lastAim.target.position).toFixed(0) : null,
    hudVisible: !!btn && !btn.classList.contains('hidden'),
    hudLabel: document.querySelector('#vw-label')?.textContent || btn?.textContent || '',
    padVisible: !!pad && !pad.classList.contains('hidden'),
    padBox: rect ? { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height), right: Math.round(window.innerWidth - rect.right), bottom: Math.round(window.innerHeight - rect.bottom) } : null,
    status: document.querySelector('#vw-status')?.textContent || ''
  };
};
window.__vehiclePositions = () => Object.entries(world?.startVehicles || {}).map(([id, o]) => ({
  id, pos: o.position.toArray().map(Math.round), children: o.children.length, turret: !!o.userData.turret
}));
window.__vehicleWeaponStep = (seconds = 8, dt = 1 / 30) => {
  if (!ground?.active) return 'inactive';
  for (let t = 0; t < seconds; t += dt) ground.update(dt, performance.now() / 1000);
  return window.__vehicleWeaponDebug();
};
window.__groundMove = (dx, dy) => { ground?.setMove(dx, dy); race?.setInput({ dx, dy }); return window.__groundDebug(); };
window.__groundTeleport = (x, z) => {
  if (!ground) return 'no ground';
  const y = world.groundHeight(x, z);
  if (ground.mode === 'vehicle' && ground.driven) ground.driven.position.set(x, y + 0.4, z);
  else ground.character.position.set(x, y, z);
  ground.updatePrompt();
  updateGroundHUD();
  return window.__groundDebug();
};
window.__gearToggle = () => { document.getElementById('btn-gear').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); return flight?.gear; };
window.__gearStep = (n = 40) => {
  if (aircraft && flight) {
    aircraft.root.position.copy(flight.pos);
    aircraft.root.rotation.set(flight.pitch, flight.yaw, flight.roll, 'YXZ');
  }
  for (let i = 0; i < n; i++) updateAircraftVisuals(aircraft, flight, performance.now() / 1000);
  return window.__groundDebug();
};
window.__previewDebug = () => ({
  tab: activeMenuTab,
  kind: hangar?.previewKind,
  current: hangar?.current?.id || null,
  badge: document.getElementById('preview-badge')?.textContent,
  startBtnVisible: !document.getElementById('start-btn')?.classList.contains('hidden'),
  launchHintVisible: !document.getElementById('launch-hint')?.classList.contains('hidden'),
  specs: [1, 2, 3, 4].map(i => document.getElementById(`spec-k${i}`)?.textContent + ':' + document.getElementById(['spec-span', 'spec-len', 'spec-cruise', 'spec-vr'][i - 1])?.textContent),
  objects: hangar?.planeHolder?.children?.[0]?.children?.length || 0,
  offsetY: hangar?.planeHolder?.children?.[0]?.position?.y ?? 0,
  traffic: world?.traffic?.planes?.length || 0,
  parked: (world?.parkedPlanes || []).map(o => o.userData.groundInteractable),
  startVehicles: Object.keys(world?.startVehicles || {}).map(id => ({ id, children: world.startVehicles[id].children.length }))
});
window.__spawnCheck = () => {
  if (!flight || !world) return null;
  const rws = listRunways(world.map.airports);
  const sel = rws.find(r => r.ap.id === selectedRunway.airport && r.index === selectedRunway.index) || rws[0];
  const rw = sel.info;
  const rel = flight.pos.clone().sub(rw.threshold);
  const along = rel.dot(rw.dir);
  const across = Math.abs(rel.x * rw.dir.z - rel.z * rw.dir.x);
  const near = (world.groundInteractables || []).map(o => {
    const wp = new THREE.Vector3(); o.getWorldPosition(wp);
    return { name: o.userData.groundInteractable?.name, kind: o.userData.groundInteractable?.kind, d: Math.round(Math.hypot(wp.x - flight.pos.x, wp.z - flight.pos.z)) };
  }).sort((a, b) => a.d - b.d).slice(0, 12);
  return {
    runway: rw.name, along: +along.toFixed(1), across: +across.toFixed(1),
    width: rw.width, overRunway: world.isOverRunway(flight.pos.x, flight.pos.z),
    near, startVehicles: Object.keys(world.startVehicles || {})
  };
};
window.__worldInteractables = () => (world?.groundInteractables || []).map(o => {
  const wp = new THREE.Vector3();
  o.getWorldPosition(wp);
  return { ...o.userData.groundInteractable, x: +wp.x.toFixed(1), y: +wp.y.toFixed(1), z: +wp.z.toFixed(1) };
});
window.__groundDebug = () => ({
  active: !!ground?.active,
  mode: ground?.mode,
  phase,
  pos: ground ? (ground.mode === 'vehicle' ? ground.driven?.position : ground.character.position)?.toArray().map(v => +v.toFixed(1)) : null,
  prompt: ground?.prompt,
  canAct: ground?.canAct,
  nearest: ground?.nearest?.name || null,
  yaw: ground ? +ground.yaw.toFixed(3) : null,
  camYaw: ground ? +ground.camYaw.toFixed(3) : null,
  move: ground ? { ...ground.move } : null,
  vehicleId: ground?.vehicleCfg?.id || ground?.driven?.userData?.groundInteractable?.vehicleId || null,
  startVehicles: Object.keys(world?.startVehicles || {}).length,
  interactables: world?.groundInteractables?.length || 0,
  gearCutPlane: aircraft?.parts?.gear?.cutPlane?.constant ?? null,
  gearAnim: aircraft?.parts?.gearAnim ?? null,
  gearAssemblies: aircraft?.parts?.gear?.assemblies?.length || 0
});
window.__missileTrace = () => ({
  flight: flight ? { x: Math.round(flight.pos.x), y: Math.round(flight.pos.y), z: Math.round(flight.pos.z), yaw: flight.yaw, pitch: flight.pitch } : null,
  mine: (missiles?.missiles || []).map(m => ({ pos: m.pos.toArray().map(Math.round), vel: m.vel.toArray().map(Math.round), target: m.target?.name || null })),
  traffic: missiles?.traffic === world?.traffic,
  firstTargets: (world?.traffic?.getTargets?.() || []).slice(6, 8).map(t => ({ name: t.name, pos: t.position.toArray().map(Math.round) }))
});

init();

// 调试：一键就近降落 / 建筑碰撞 / 起落架裁剪面
window.__quickLand = () => {
  runQuickLand();
  return { spot: world.activeLandingZone, nav: flight?.nav, mode: flight?.nav?.mode };
};
window.__landDebug = () => ({
  flatCapable: canFlatLand(flight?.config),
  flatSpots: (world?.flatSpots || []).map(s => ({ name: s.name, x: Math.round(s.x), y: +s.y.toFixed(1), z: Math.round(s.z), spread: +s.spread.toFixed(1) })),
  nearest: world?.activeLandingZone || null,
  nav: flight?.nav || null
});
window.__chuteDebug = () => ({
  phase,
  eject: chute?.debugInfo() || null,
  stickInChute: groundStickEl?.parentElement?.id === 'chute-stick-slot',
  groundPos: ground?.active ? ground.character.position.toArray().map(v => +v.toFixed(1)) : null
});
window.__startParachute = () => { startParachute(); return window.__chuteDebug(); };
window.__chuteStep = (seconds = 10, dt = 1 / 60) => {
  let n = 0;
  for (let t = 0; t < seconds && chute; t += dt) { chute.update(dt, flight?.pos); n++; }
  return { steps: n, ...window.__chuteDebug() };
};
window.__chutePlaneStep = (seconds = 60, dt = 1 / 60) => {
  let n = 0;
  for (let t = 0; t < seconds && chute; t += dt) { chute.updatePlaneOnly(dt); n++; }
  return { steps: n, ...window.__chuteDebug() };
};
window.__parentDebug = () => ({
  activeTab: activeMenuTab,
  question: document.getElementById('parent-question')?.textContent,
  answer: parentQuestion,
  gateOpen: !document.getElementById('parent-gate')?.classList.contains('hidden'),
  controlsOpen: !document.getElementById('parent-controls')?.classList.contains('hidden'),
  gearInHud: !!document.getElementById('gear-btn')
});
window.__hitBuilding = (x, y, z) => world.checkBuildingHit({ x, y, z }, 12);
window.__simSteps = (n = 60, dt = 1 / 60) => {
  for (let i = 0; i < n && flight && !crashed; i++) {
    nav?.update(flight, dt);
    const r = stepFlight(flight, flight.mode, dt, { phase: missionState?.phase, target: missionState?.guideTarget });
    if (r?.crash) { flight.lastCrashRes = r; triggerCrash(); break; }
    cockpit?.update();
    aircraft && updateAircraftVisuals(aircraft, flight, performance.now() / 1000);
  }
  return { pos: flight?.pos?.toArray().map(v => +v.toFixed(1)), speed: +flight?.speed?.toFixed(1), onGround: flight?.onGround, navMode: flight?.nav?.mode, crashed };
};
window.__tester = () => {
  const b = aircraft?.parts?.gear?.cutPlane;
  const { parts, wheelNodes } = aircraft || {};
  return {
    buildingColliders: world.buildingColliders?.length || 0,
    firstBuilding: world.buildingColliders?.[0] || null,
    cutPlane: b ? { normal: b.normal.toArray().map(v => +v.toFixed(3)), constant: +b.constant.toFixed(2) } : null,
    gearAnim: parts?.gearAnim,
    wheelNodes: wheelNodes?.length || 0,
    landingZone: world.activeLandingZone,
    lockRange: missiles?.lastLock ? 'locked' : 'none'
  };
};

/* ---------- 敌军演习 / 三阶段伤害 / 地面战斗调试探针（本地验证用） ---------- */
window.__enemyDebug = () => ({
  enabled: !!enemy,
  level: store.enemyLevel,
  storeEnabled: store.enemyEnabled,
  stats: enemy ? enemy.getStats(enemyPlayerState()) : null,
  info: enemy ? enemy.debugInfo() : null,
  fx: world?.damageFX?.debug() || null,
  panelHidden: el('enemy-panel')?.classList.contains('hidden'),
  threatText: el('threat-text')?.textContent || '',
  flareHidden: el('btn-flare')?.classList.contains('hidden')
});
window.__enemyStep = (n = 30, dt = 1 / 30) => {
  const ps = enemyPlayerState();
  for (let i = 0; i < n && enemy && ps; i++) {
    enemy.update(dt, ps);
    world?.damageFX?.update(dt);
    updateEnemyHUD();
  }
  return window.__enemyDebug();
};
window.__enemyToggle = (on = true, level = 'normal') => {
  store.enemyEnabled = !!on;
  store.enemyLevel = level;
  renderMenu();
  return { enabled: store.enemyEnabled, level: store.enemyLevel };
};
window.__enemyRestart = (on = true, level = 'normal') => {
  store.enemyEnabled = !!on;
  store.enemyLevel = level;
  const pt = flight ? { x: flight.pos.x, y: world.groundHeight(flight.pos.x, flight.pos.z), z: flight.pos.z } : null;
  setupEnemy(pt ? pickEnemyCamp(pt) : null);
  updateBoostMissileHUD();
  return window.__enemyDebug();
};
window.__enemyHit = (kind = 'plane', damage = 1, index = 0) => {
  const e = enemy;
  if (!e) return null;
  const arr = kind === 'plane' || kind === 'fighter' ? e.fighters
    : kind === 'soldier' ? e.soldiers
      : kind === 'barrel' ? e.barrels
        : kind === 'vehicle' ? e.vehicles
          : kind === 'wingman' ? e.wingmen : [];
  const ent = arr[index];
  if (!ent) return null;
  const t = ent.ref || ent;
  const res = e.applyHit(t, damage, ent.pos, 'player');
  return { id: ent.id, res, hp: ent.hp, stage: ent.stage, alive: ent.alive, fx: world?.damageFX?.debug().filter(x => x.id === ent.id) };
};
window.__enemyFlare = () => fireFlares();
window.__enemyGroundAction = (kind) => {
  const r = ground?.doAction(kind);
  updateGroundHUD();
  return { r, hud: ground?.getHudState?.(), pos: ground?.character?.position?.toArray().map(v => +v.toFixed(1)) };
};
window.__groundHitTest = (kind = 'melee') => {
  if (!ground?.active) return null;
  const t = ground._targetPool().find(x => x.kind === 'parked-plane' && x.alive);
  if (!t) return null;
  ground.character.position.set(t.position.x, t.position.y, t.position.z + 3.2);
  ground.yaw = 0;
  ground.character.rotation.y = 0;
  for (const k of Object.keys(ground.cd)) ground.cd[k] = 0;
  const before = t.hp, maxHp = t.maxHp;
  const r = ground.doAction(kind === 'gun' ? 'shoot' : kind);
  return { kind, name: t.name, before, maxHp, after: t.hp, alive: t.alive, msg: r?.msg };
};
window.__groundProjectileTest = (kind = 'grenade') => {
  if (!ground?.active) return null;
  const t = ground._targetPool().find(x => x.kind === 'parked-plane' && x.alive);
  if (!t) return null;
  ground.character.position.set(t.position.x, t.position.y, t.position.z + 5);
  ground.yaw = 0;
  ground.character.rotation.y = 0;
  for (const k of Object.keys(ground.cd)) ground.cd[k] = 0;
  const before = t.hp, maxHp = t.maxHp, name = t.name;
  ground.doAction(kind);
  for (let i = 0; i < 75; i++) ground.update(1 / 30, performance.now() / 1000 + i / 30);
  return { kind, name, before, maxHp, after: t.hp, alive: t.alive };
};
window.__groundStep = (n = 30, dt = 1 / 30) => {
  for (let i = 0; i < n && ground?.active; i++) ground.update(dt, performance.now() / 1000 + i * dt);
  updateGroundHUD();
  return { hud: ground?.getHudState?.(), pos: ground?.character?.position?.toArray().map(v => +v.toFixed(1)), projectiles: ground?.projectiles?.length, fires: ground?.fires?.length };
};
window.__enemyForceMissile = () => {
  if (!enemy || !flight) return null;
  const f = enemy.fighters.find(x => x.alive && x.spawnDelay <= 0) || enemy.fighters[0];
  f.pos.set(flight.pos.x + 180, flight.pos.y + 40, flight.pos.z + 180);
  f.spawnDelay = 0;
  enemy._launchEnemyMissile(f, enemyPlayerState());
  updateEnemyHUD();
  return { missiles: enemy.enemyMissiles.length, threatText: el('threat-text')?.textContent };
};
window.__enemyForcePlayerMissile = () => {
  if (!enemy || !flight) return null;
  const f = enemy.fighters.find(x => x.alive && x.spawnDelay <= 0) || enemy.fighters[0];
  const share = enemy.wingTargetShare;
  enemy.wingTargetShare = 0;
  f.spawnDelay = 0;
  enemy._launchEnemyMissile(f, enemyPlayerState());
  enemy.wingTargetShare = share;
  updateEnemyHUD();
  return { missiles: enemy.enemyMissiles.length, threatText: el('threat-text')?.textContent };
};
window.__enemyArrowsDebug = () => {
  const root = el('enemy-indicators');
  return {
    hidden: root?.classList.contains('hidden'),
    chip: el('enemy-count-chip')?.textContent,
    arrows: [...(el('enemy-arrow-layer')?.querySelectorAll('.enemy-arrow') || [])].map(a => ({
      id: a.dataset.id,
      dist: a.querySelector('.ea-dist')?.textContent,
      rot: a.querySelector('svg')?.style.transform,
      transform: a.style.transform,
      near: a.classList.contains('near')
    })),
    fightersAlive: enemy?.fighters.filter(f => f.alive && f.spawnDelay <= 0).length || 0
  };
};
window.__audioCheck = () => {
  const kinds = SoundEngine.CUE_KINDS;
  const failed = [];
  sfx.ensure();
  for (const k of kinds) {
    try { sfx.cue(k); if (sfx.lastCue !== k) failed.push(k); }
    catch (e) { failed.push(k + ':' + e.message); }
  }
  try { sfx.hit(); sfx.explode(0.3); sfx.updateGround(0.016, { driving: true, speed: 12 }); sfx.updateAmbient(0.016, { rain: 1, thunder: true }); }
  catch (e) { failed.push('continuous:' + e.message); }
  return {
    ctxState: sfx.ctx?.state || null,
    muted: sfx.muted,
    hasContinuousNodes: !!(sfx.nodes?.vehGain && sfx.nodes?.rainGain),
    kinds: kinds.length,
    failed,
    lastCue: sfx.lastCue
  };
};
window.__lastCue = () => sfx.lastCue;
window.__enemyArrowsRefresh = () => updateEnemyHUD();
window.__stageCueTest = () => {
  const e = enemy, f = e?.fighters?.[0];
  if (!f || !missiles?.onHit) return null;
  const ref = f.ref;
  const out = [];
  for (let k = 0; k < 3; k++) {
    const res = applyTargetDamage(ref, 1, f.pos, 'missile');
    missiles.onHit(ref, f.pos.clone(), res, 'missile');
    out.push({ stage: res.stage, destroyed: res.destroyed, cue: sfx.lastCue });
  }
  return out;
};
window.__moveKeysDebug = () => ({
  phase,
  roll: +(cockpit?.state?.rollInput ?? 0).toFixed(3),
  pitch: +(cockpit?.state?.pitchInput ?? 0).toFixed(3),
  manual: !!cockpit?.state?.manualInput,
  yokeKnob: el('yoke-knob')?.style.transform,
  ground: window.__groundKeyState?.() || null,
  pos: ground?.active ? ground.character.position.toArray().map(v => +v.toFixed(2)) : null
});
window.__lifeTargetsDebug = () => ({
  parkedPlanes: world?.parkedPlanes?.length || 0,
  interactables: world?.groundInteractables?.length || 0,
  cars: (world?.life?.entities || []).filter(e => e.kind === 'car').slice(0, 4).map(e => ({
    id: e.ref.id, name: e.name, hp: e.hp, stage: e.stage, alive: e.alive,
    pos: e.holder.position.toArray().map(v => +v.toFixed(1))
  })),
  parked: (world?.life?.entities || []).filter(e => e.kind === 'parked-plane').map(e => ({
    id: e.ref.id, name: e.name, hp: e.hp, stage: e.stage, alive: e.alive,
    pos: e.holder.position.toArray().map(v => +v.toFixed(1))
  })),
  startCars: (world?.life?.entities || []).filter(e => e.kind === 'parked-car').map(e => ({
    id: e.ref.id, name: e.name, hp: e.hp, stage: e.stage, alive: e.alive,
    pos: e.holder.position.toArray().map(v => +v.toFixed(1))
  })),
  fx: world?.damageFX?.debug() || []
});
window.__groundAimAt = (kind = 'car', idx = 0) => {
  const e = (world?.life?.entities || []).filter(x => x.kind === kind && x.alive)[idx];
  if (!e || !ground?.active) return null;
  const p = e.holder.position;
  const x = p.x + 5, z = p.z + 5;
  ground.character.position.set(x, world.groundHeight(x, z), z);
  ground.yaw = Math.atan2(-(p.x - x), -(p.z - z));
  ground.character.rotation.y = ground.yaw;
  ground.setMove(0, 0);
  ground.updatePrompt();
  updateGroundHUD();
  return { id: e.ref.id, name: e.name, dist: +Math.hypot(x - p.x, z - p.z).toFixed(1) };
};
window.__npcDebug = () => {
  const people = (world?.life?.entities || []).filter(e => e.kind === 'person');
  const p = ground?.active ? ground.character.position : null;
  const near = people.filter(e => e.alive && p && Math.hypot(e.holder.position.x - p.x, e.holder.position.z - p.z) < 120);
  return {
    total: people.length, alive: people.filter(e => e.alive).length,
    near: near.length,
    sample: near.slice(0, 6).map(e => ({ id: e.ref.id, name: e.name, hp: e.hp, stage: e.stage,
      pos: e.holder.position.toArray().map(v => +v.toFixed(1)) }))
  };
};
window.__skyDebug = () => ({
  traffic: world?.traffic?.planes?.length || 0,
  trafficScale: world?.traffic?.planes?.[0]?.holder?.scale?.x || 0,
  trafficRadius: world?.traffic?.planes?.[0]?.ref?.radius || 0,
  fighters: enemy?.fighters?.length || 0,
  fighterScale: enemy?.fighters?.[0]?.holder?.scale?.x || 0,
  fighterRadius: enemy?.fighters?.[0]?.ref?.radius || 0,
  parkedPlanes: (world?.parkedPlanes || []).map(o => o.userData.groundInteractable?.name),
  parkedPlaneTargets: (world?.life?.getTargets?.() || []).filter(t => t.kind === 'parked-plane').length,
  weaponRange: (VEHICLES.find(v => v.id === 'missile-truck') || {}).range
});
window.__rangeDebug = () => {
  updateRangeHint();
  const r = findInRangeTarget();
  return {
    show: !el('range-hint')?.classList.contains('hidden'),
    text: el('range-text')?.textContent || '',
    groundShow: !el('ground-range-hint')?.classList.contains('hidden'),
    groundText: el('ground-range-text')?.textContent || '',
    cue: sfx.lastCue,
    target: r ? { id: r.target.id, name: r.target.name, dist: Math.round(r.dist), gun: r.gun } : null,
    inRangeArrows: [...(el('enemy-arrow-layer')?.querySelectorAll('.enemy-arrow.in-range') || [])].map(a => a.dataset.id)
  };
};
window.__respawnDebug = () => {
  const life = world?.life?.entities || [];
  const traffic = world?.traffic?.planes || [];
  return {
    lifeDead: life.filter(e => !e.alive).map(e => ({ kind: e.kind, in: +(e.respawnAt - world.life.clock).toFixed(1) })).slice(0, 8),
    trafficDead: traffic.filter(p => !p.alive).map(p => ({ name: p.ref.name, in: +(p.respawnAt - world.traffic.clock).toFixed(1) })),
    enemyDead: enemy ? [...enemy.fighters, ...enemy.soldiers, ...enemy.barrels, ...enemy.vehicles]
      .filter(e => !e.alive).map(e => ({ type: e.type, in: +(e.respawnAt - enemy.clock).toFixed(1) })) : []
  };
};
window.__jetDebug = () => {
  const jets = aircraft?.parts?.jets || [];
  return jets.map(j => ({
    visible: j.group.visible,
    power: +j.outer.material.uniforms.uPower.value.toFixed(2),
    boost: +j.outer.material.uniforms.uBoost.value.toFixed(2),
    halo: +j.halo.material.opacity.toFixed(2),
    diamonds: j.diamonds.filter(d => d.visible).length
  }));
};
window.__armDebug = () => ({
  armR: +(ground?.armR?.rotation.x ?? 0).toFixed(3),
  gunPivot: +(ground?.gunPivot?.rotation.x ?? 0).toFixed(3),
  armSwing: +(ground?.armSwing ?? 0).toFixed(3)
});
window.__crashReason = (reason = '被敌军导弹击落') => {
  triggerCrash(reason);
  return { kicker: el('crash-kicker')?.textContent, title: el('crash-title')?.textContent, desc: el('crash-modal')?.querySelector('p')?.textContent };
};
window.__trafficStageDebug = () => ({
  phase, flightElapsed: +flightElapsed.toFixed(1), clock: +world?.traffic?.clock?.toFixed(2),
  planes: (world?.traffic?.planes || []).slice(0, 6).map(p => ({
    name: p.ref.name, stage: p.stage, hp: p.hp, alive: p.alive,
    y: +p.y.toFixed(1), pitch: +(p.holder.rotation.x || 0).toFixed(3),
    roll: +(p.holder.rotation.z || 0).toFixed(3),
    descentRate: +(p.descentRate || 0).toFixed(1),
    falling: p.falling ? +p.falling.t.toFixed(2) : null,
    visible: p.holder.visible
  })),
  bursts: (missiles?.bursts || []).map(b => ({ age: +b.age.toFixed(2), duration: b.duration, parts: b.parts.length }))
});
window.__trafficStep = (dt = 0.05) => { world?.traffic?.update(dt, null); return window.__trafficStageDebug(); };
window.__hitTraffic = (index = 0, damage = 1) => {
  const p = world?.traffic?.planes?.[index];
  if (!p) return null;
  const res = applyTargetDamage(p.ref, damage, p.holder.position.clone(), 'gun');
  return { ...res, y: +p.y.toFixed(1), falling: !!p.falling };
};
window.__growthDebug = () => ({
  unlockAll: !!store.unlockAll, growthEnabled: !!store.growthEnabled,
  points: store.points || 0, totalPoints: store.totalPoints || 0,
  tier: tierForPoints(store.totalPoints || 0).level,
  unlockedCount: unlockedKeys(store).size,
  planeLocked: GROWTH_ITEMS.filter(i => i.kind === 'planes' && !isUnlocked(store, 'planes', i.id)).map(i => i.id),
  mpLocked: !isUnlocked(store, 'features', 'mp'),
  resetArmed: !el('parent-reset-confirm')?.classList.contains('hidden')
});
window.__mpDebug = () => ({
  net: net.debug(),
  mp: mp?.debug() || null,
  snapAcc: mp?.snapAcc ?? null,
  snapQueue: mp?.snapQueue?.length || 0,
  guestPlaneId: mp?.guestPlaneId || null,
  guestCfg: mp?.guestCfg?.name || null,
  hostPlaneId: mp?.hostPlaneId || null,
  visibleTags: mp?.tags?.items?.filter(i => i.sprite.visible).length || 0,
  guestMissileCount: mp?.guestMissiles?.missiles?.length || 0,
  phase,
  mode: mpMode,
  hud: el('mp-hud')?.classList.contains('hidden') ? 'hidden' : 'visible',
  gyroDisabled: el('ctrl-gyro')?.classList.contains('disabled'),
  flightPos: flight ? flight.pos.toArray().map(v => +v.toFixed(1)) : null,
  instSpeed: el('inst-speed')?.textContent,
  missileBtnHidden: el('btn-missile')?.classList.contains('hidden'),
  weaponButtons: ['btn-missile', 'btn-gun', 'btn-bomb', 'btn-flare']
    .reduce((o, id) => { o[id] = !el(id)?.classList.contains('hidden'); return o; }, {}),
  bombCount: missiles?.bombs?.length || 0,
  topButtons: ['pause-btn', 'view-cycle', 'env-more', 'minimap-toggle', 'weather-cycle',
    'hour-cycle', 'adv-toggle', 'nav-toggle', 'ground-toggle', 'btn-parachute', 'quick-land']
    .reduce((o, id) => { o[id] = !el(id)?.classList.contains('hidden'); return o; }, {}),
  vehicleBoost: ground ? { timer: +ground.boostTimer.toFixed(2), cd: +ground.boostCooldown.toFixed(2), speed: +ground.speed.toFixed(1) } : null
});
window.__voiceDebug = () => ({
  lastText: voice.lastText, minGap: voice.minGap, enabled: voice.enabled,
  names: ['XM218 波音 737', 'XM102 空客 A320', 'XM415 波音 747'].map(voiceTargetName)
});
window.__supplyDebug = () => ({
  mode: supply?.mode, points: supply?.points?.length || 0, dynamic: supply?.dynamic?.length || 0,
  repairPoints: supply?.points?.filter(p => p.kind === 'repair').length || 0,
  dynamicRepair: supply?.dynamic?.filter(p => p.kind === 'repair').length || 0,
  repairList: supply?.points?.filter(p => p.kind === 'repair').slice(0, 12).map(p => p.pos.toArray().map(Math.round)) || [],
  repairClearances: supply?.points?.filter(p => p.kind === 'repair').map(p => ({
    pos: p.pos.toArray().map(Math.round),
    clearance: Math.round(supply._runwayClearance(p.pos.x, p.pos.z)),
    radius: p.radius
  })) || [],
  visibleRepairs: supply ? [...supply.points, ...supply.dynamic].filter(p => (p.kind === 'repair' || p.fullRepair) && p.group.visible).length : 0,
  ammoMode: store.ammoMode, ammo: missiles?.getAmmoSnapshot?.() || null,
  lifeHitRadius: world?.life?.entities?.[0]?.ref?.hitRadius || null
});
window.__mpDebug = () => net.debug();
window.__voiceDebug = () => ({
  voiceId: voice.voiceId, lastText: voice.lastText,
  options: voice.listOptions().map(o => o.id),
  engines: voice.listOptions().map(o => o.engine),
  audioSrc: voice._audio?.src || null, muted: voice.muted, volume: voice.volume,
  resolve: (text) => voice.debugResolve(text),
  playResolve: (text) => {
    const clips = voice.debugResolve(text);
    return clips.length ? clips : voice.debugResolve('收到，请保持注意');
  },
  english: () => voice.english.debug(),
  cache: () => audioCache.debug()
});
window.__englishDebug = () => voice.english.debug();
window.__bgDebug = () => ({
  phase, pauseReason, pauseModalVisible: !el('pause-modal')?.classList.contains('hidden'),
  hidden: document.hidden, lastTime: Math.round(lastTime), now: Math.round(performance.now()),
  audioState: voice.audioCtx?.state || null, sfxActive: sfx.active
});
window.__sayDebug = (text) => voice.say(text);
window.__gyroDebug = () => gyro.debugInfo();
window.__finishDebug = () => {
  if (phase === 'flying' || phase === 'rollout') finishMission();
  return lastSummary;
};
window.__landingDebug = () => {
  updateLandingGuide();
  return {
  phase, crashed, onGround: flight?.onGround,
  pos: flight?.pos?.toArray?.().map(Math.round),
  groundY: world?.groundHeight?.(flight?.pos?.x, flight?.pos?.z),
  agl: flight && world ? Math.round(flight.pos.y - world.groundHeight(flight.pos.x, flight.pos.z)) : null,
  hidden: el('landing-guide')?.classList.contains('hidden'),
  text: el('landing-guide')?.textContent || ''
  };
};
window.__alertDebug = () => ({
  ...cockpitAlerts.debug(),
  hud: document.getElementById('cockpit-alert')?.textContent || '',
  repairGuide: document.getElementById('repair-guide')?.textContent || ''
});
window.__alertTrigger = (id) => cockpitAlerts?.trigger(id, { force: true });
window.__playerDamageDebug = () => ({
  ...(playerDamage?.getState() || { stage: 0, hp: 0, maxHp: 0, fireTimer: 0, fxStage: 0 }),
  enemyHp: enemy?.playerHp ?? null,
  thrustMul: flight?.damageThrustMul ?? 1, dragAdd: flight?.damageDragAdd ?? 0,
  fx: world?.damageFX?.debug().filter(x => x.id === 'player-self') || []
});
window.__hitPlayer = (dmg = 1, source = 'enemy-missile') => {
  if (enemy) enemy.startGraceUntil = -1; // 调试钩子：跳过起飞 12 秒免伤与维修护盾，便于直接验证战损阶段
  if (flight) flight.refuelShieldTimer = 0;
  enemy?._damagePlayerPlane(dmg, source, flight?.pos?.clone());
  return window.__playerDamageDebug();
};
window.__repairPlayer = (amount = 1) => {
  applySupplyRepair({ amount });
  return window.__playerDamageDebug();
};
window.__refuelDebug = () => ({
  tankers: refuel?.tankers?.length || 0, docking: !!refuel?.docking,
  dockTimer: +(refuel?.dockTimer || 0).toFixed(2), fuel: +(flight?.fuel ?? 1).toFixed(3),
  shield: +(flight?.refuelShieldTimer || 0).toFixed(2), mode: flight?.mode?.id,
  windFactor: flight?.mode?.windFactor, fuelRate: flight?.mode?.fuelRate
});
window.__riverDebug = () => {
  const path = world?.riverPaths?.[0]?.points || [];
  let maxTurn = 0;
  for (let i = 2; i < path.length; i++) {
    const ax = path[i - 1].x - path[i - 2].x, az = path[i - 1].z - path[i - 2].z;
    const bx = path[i].x - path[i - 1].x, bz = path[i].z - path[i - 1].z;
    const la = Math.hypot(ax, az), lb = Math.hypot(bx, bz);
    if (la > 0 && lb > 0) {
      const deg = Math.acos(Math.max(-1, Math.min(1, (ax * bx + az * bz) / (la * lb)))) * 180 / Math.PI;
      if (deg > maxTurn) maxTurn = deg;
    }
  }
  return { count: world?.riverPaths?.length || 0, points: path.length, maxTurnDeg: +maxTurn.toFixed(2) };
};
window.__extDebug = () => ({
  checklist: { visible: checklist.visible, done: checklist.done, mode: checklist.mode },
  flightPlan: {
    points: flightPlan.points.length, active: flightPlan.active,
    running: flightPlan.running, planning: flightPlan.planning,
    arrowVisible: planArrow.root.visible,
    arrowDir: (() => {
      const v = new THREE.Vector3(0, 0, -1).applyQuaternion(planArrow.pointer.quaternion);
      return [+v.x.toFixed(2), +v.y.toFixed(2), +v.z.toFixed(2)];
    })(),
    arrowOpenDir: (() => {
      const v = new THREE.Vector3(0, 1, 0).applyQuaternion(planArrow.pointer.quaternion);
      return [+v.x.toFixed(2), +v.y.toFixed(2), +v.z.toFixed(2)];
    })()
  },
  phase,
  bombs: missiles?.bombs?.length || 0,
  groundFires: missiles?.firePatches?.length || 0,
  raceFinish: () => race?.finish?.(),
  raceTeleport: (t, lateral = 0, yawDelta = 0) => {
    if (!race?.active || !raceTrack || !race.car) return null;
    const p = raceTrack.sample(t);
    const nx = Math.cos(p.heading), nz = -Math.sin(p.heading);
    race.car.position.set(p.x + nx * lateral, p.y + 0.16, p.z + nz * lateral);
    race.yaw = race.velYaw = p.heading + yawDelta;
    race.car.rotation.y = race.yaw;
    race.trackHint = -1;
    return window.__extDebug().race;
  },
  raceNitro: () => race?.triggerNitro?.(),
  raceReset: () => race?.resetToTrack?.(),
  raceAddNitro: (v) => { if (race) race.nitro = Math.max(0, Math.min(100, v)); },
  raceStep: (steps, input) => {
    if (!race?.active) return null;
    race.setInput(input || {});
    for (let i = 0; i < Math.min(steps, 900); i++) race.update(1 / 60);
    raceHud?.update(race.getHudState());
    return window.__extDebug().race;
  },
  raceWarp: (x, z) => {
    if (!race?.car || !world) return null;
    race.car.position.set(x, world.groundHeight(x, z) + 0.16, z);
    race.trackHint = -1;
    return window.__extDebug().race;
  },
  training: missionState?.train ? { ...missionState.train, target: undefined } : null,
  squadVisible: !el('squad-bar')?.classList.contains('hidden'),
  waterVisible: !el('btn-water')?.classList.contains('hidden'),
  waterSpray: missionState?.waterSpray,
  race: {
    active: !!race?.active, mode: race?.mode, config: race?.config?.id,
    speed: +(race?.speed || 0).toFixed(2), yaw: +(race?.yaw || 0).toFixed(3),
    slipDeg: +((race?.slip || 0) * 180 / Math.PI).toFixed(1),
    nitro: +(race?.nitro || 0).toFixed(1), nitroTier: race?.nitroTier || 0,
    nitroTimer: +(race?.nitroTimer || 0).toFixed(2), nitroCount: race?.nitroCount || 0,
    driftScore: +(race?.driftScore || 0).toFixed(1), drifting: !!race?.drifting,
    miniBoostTimer: +(race?.miniBoostTimer || 0).toFixed(2),
    miniBoostTier: race?.miniBoostTier || 0, combo: race?.combo || 0,
    handbrake: !!race?.input?.handbrake,
    lap: race?.lap || 0, cpIndex: race?.cpIndex || 0, finished: !!race?.finished,
    position: race?.position || 1, racers: race?.racers || 1,
    aiCount: race?.ai?.length || 0, ghostActive: !!race?.ghostMesh?.visible,
    padBoostTimer: +(race?.padBoostTimer || 0).toFixed(2),
    carHits: race?.carHitCount || 0,
    aiLanes: race?.ai?.map(a => +(a.lane + a.laneOffset).toFixed(2)) || [],
    aiPos: race?.ai?.map(a => [+a.mesh.position.x.toFixed(1), +a.mesh.position.z.toFixed(1)]) || [],
    offCenter: race?.car && raceTrack ? +raceTrack.nearestOnTrack(race.car.position.x, race.car.position.z).dist.toFixed(1) : 0,
    onShortcut: race?.car && raceTrack ? raceTrack.nearestOnTrack(race.car.position.x, race.car.position.z).shortcut || null : null,
    shortcuts: raceTrack?.shortcuts?.map(s => ({ id: s.id, name: s.name, width: s.width, len: +s.totalLength.toFixed(1), save: +((s.exitS - s.entryS) - s.totalLength).toFixed(1) })) || [],
    wallLimit: raceTrack ? raceTrack.width / 2 + 2 : 0,
    boostPads: raceTrack?.boostPads?.length || 0,
    padPos: raceTrack?.boostPads?.map(p => [+p.x.toFixed(1), +p.z.toFixed(1)]) || [],
    remoteKarts: Object.values(remoteKarts).filter(k => k.visible).length,
    pos: race?.car ? [+race.car.position.x.toFixed(1), +race.car.position.y.toFixed(1), +race.car.position.z.toFixed(1)] : null,
    cam: [+camera.position.x.toFixed(1), +camera.position.y.toFixed(1), +camera.position.z.toFixed(1)],
    trackLen: +(raceTrack?.totalLength || 0).toFixed(1),
    trackBuilt: !!raceTrack?.built,
    trackId: raceTrack?.id, trackName: raceTrack?.name,
    exitGap: raceTrack?.exitGap,
    freeExitOpen: !!race?.freeExitOpen, freeRoam: !!race?.freeRoam,
    exitSignVisible: !!raceTrack?.exitSign?.visible,
    exitGateVisible: !!raceTrack?.exitGate?.visible,
    hudVisible: !!el('race-hud') && !el('race-hud').classList.contains('hidden')
  }
});
window.__squadTest = (cmd, from) => handleSquadCommand(cmd, from);
