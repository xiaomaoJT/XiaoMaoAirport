import { PLANES, MODES, MISSIONS } from './config.js';
import { MAPS } from './maps.js';
import { WEATHER_PRESETS } from './world.js';
import { CAMERA_VIEWS } from './camera.js';

/**
 * 成长加分体系（家长手动加分，默认关闭）：
 *  - 家长通过「加分奖励」给累计积分 totalPoints，达到阶段门槛自动开放对应内容；
 *  - 也可用当前可用积分 points 在成长商店直接兑换单项，提前解锁；
 *  - 全解锁开关打开或成长开关关闭时，所有内容保持开放（兼容原单机体验）。
 */
export const GROWTH_TIERS = [
  {
    level: 1, min: 0, name: '启航小飞侠', icon: '🌱',
    planes: ['grab3d-a320', 'mint-commercial'],
    vehicles: ['follow-me'],
    modes: ['L1'], missions: ['free-flight'], maps: ['xm'],
    weather: ['clear', 'partly'], views: ['chase', 'cockpit'], features: []
  },
  {
    level: 2, min: 20, name: '见习机长', icon: '✈',
    planes: ['mint-superjumbo', 'mint-jumbo', 'amvlab-a350', 'zuujis-g650'],
    vehicles: ['patrol', 'tug'],
    modes: [], missions: ['line-flight'], maps: ['blue'],
    weather: ['overcast', 'rain'], views: ['wing', 'top'], features: []
  },
  {
    level: 3, min: 60, name: '巡航达人', icon: '🛫',
    planes: ['amvlab-b787', 'amvlab-a380', 'mint-bomber'],
    vehicles: ['fuel', 'baggage'],
    modes: ['L2'], missions: ['cross-country', 'rescue-drop'], maps: ['north'],
    weather: ['snow', 'fog'], views: ['tower'], features: ['enemy']
  },
  {
    level: 4, min: 120, name: '特技飞鹰', icon: '🦅',
    planes: ['zuujis-b744', 'zuujis-f16', 'zuujis-fa18', 'zuujis-concorde'],
    vehicles: ['fire', 'machinegun-truck'],
    modes: [], missions: ['fire-fight'], maps: ['coast'],
    weather: ['storm'], views: ['orbit'], features: ['parachute', 'boost']
  },
  {
    level: 5, min: 220, name: '王牌机长', icon: '🏆',
    planes: ['zuujis-f22', 'zuujis-f35', 'zuujis-typhoon', 'fr24-an225'],
    vehicles: ['missile-truck'],
    modes: ['L3'], missions: ['crosswind'], maps: [],
    weather: [], views: [], features: ['mp', 'versus']
  }
];

const FEATURE_NAMES = {
  enemy: '敌军演习', parachute: '空中跳伞', boost: '车辆超级加速',
  mp: '双人对抗/合作联机', versus: '对抗模式', gyro: '陀螺仪驾驶'
};

function buildCatalog() {
  const tierOf = new Map();
  for (const t of GROWTH_TIERS) {
    for (const key of ['planes', 'vehicles', 'modes', 'missions', 'maps', 'weather', 'views', 'features']) {
      for (const id of t[key]) tierOf.set(`${key}:${id}`, t.level);
    }
  }
  const items = [];
  const add = (kind, id, name, emoji = '') => {
    const key = `${kind}:${id}`;
    const tier = tierOf.get(key) || 5;
    // 兑换价：随阶段递增，已通过阶段自动开放的项目无需兑换
    const cost = tier <= 1 ? 0 : (tier - 1) * 15 + 10;
    items.push({ key, kind, id, name: `${emoji}${name}`, tier, cost, min: GROWTH_TIERS[tier - 1].min });
  };
  for (const p of PLANES) add('planes', p.id, p.name, '✈ ');
  for (const v of ['follow-me', 'patrol', 'tug', 'fuel', 'baggage', 'fire', 'missile-truck', 'machinegun-truck']) {
    const names = { 'follow-me': '机场引导车', patrol: '地勤巡逻车', tug: '飞机牵引车', fuel: '航空加油车', baggage: '行李拖车', fire: '机场消防车', 'missile-truck': '防空导弹车', 'machinegun-truck': '双管机枪车' };
    add('vehicles', v, names[v] || v, '🚗 ');
  }
  for (const key of ['L1', 'L2', 'L3']) add('modes', key, MODES[key].name, '🎮 ');
  for (const m of MISSIONS) add('missions', m.id, m.name, '🎯 ');
  for (const m of MAPS) add('maps', m.id, m.name, '🗺 ');
  for (const [id, w] of Object.entries(WEATHER_PRESETS)) add('weather', id, w.name, '🌤 ');
  for (const v of CAMERA_VIEWS) add('views', v.id, v.name, '🎥 ');
  for (const id of Object.keys(FEATURE_NAMES)) add('features', id, FEATURE_NAMES[id], '✨ ');
  return items;
}

export const GROWTH_ITEMS = buildCatalog();
const ITEM_MAP = new Map(GROWTH_ITEMS.map(i => [i.key, i]));

export function growthActive(store) {
  return !!(store?.growthEnabled && !store?.unlockAll);
}

export function tierForPoints(totalPoints = 0) {
  let tier = GROWTH_TIERS[0];
  for (const t of GROWTH_TIERS) if (totalPoints >= t.min) tier = t;
  return tier;
}

export function nextTier(totalPoints = 0) {
  return GROWTH_TIERS.find(t => t.min > totalPoints) || null;
}

export function itemInfo(kind, id) {
  return ITEM_MAP.get(`${kind}:${id}`) || null;
}

/** 判断某项内容是否开放（全解锁 / 成长关闭时一律开放） */
export function isUnlocked(store, kind, id) {
  if (!growthActive(store)) return true;
  if ((store.unlocked || []).includes(`${kind}:${id}`)) return true;
  const item = ITEM_MAP.get(`${kind}:${id}`);
  if (!item) return true;
  return tierForPoints(store.totalPoints || 0).level >= item.tier;
}

/** 当前阶段已解锁条目 + 家长手动兑换条目 */
export function unlockedKeys(store) {
  if (!growthActive(store)) return new Set(GROWTH_ITEMS.map(i => i.key));
  const set = new Set(store.unlocked || []);
  const tier = tierForPoints(store.totalPoints || 0).level;
  for (const i of GROWTH_ITEMS) if (i.tier <= tier) set.add(i.key);
  return set;
}

/** 把已保存的选中项收敛到已开放内容，避免家长开启成长后直接停留在锁定项 */
export function sanitizeSelection(store) {
  if (!growthActive(store)) return;
  const pick = (kind, cur, fallback) => isUnlocked(store, kind, cur) ? cur : fallback;
  store.plane = pick('planes', store.plane, PLANES[0].id);
  store.vehicle = pick('vehicles', store.vehicle, 'follow-me');
  store.mode = pick('modes', store.mode, 'L1');
  store.mission = pick('missions', store.mission, MISSIONS[0].id);
  store.map = pick('maps', store.map, MAPS[0].id);
  store.weather = pick('weather', store.weather, 'clear');
  store.view = pick('views', store.view, 'chase');
  if (!isUnlocked(store, 'features', 'enemy')) store.enemyEnabled = false;
  if (!isUnlocked(store, 'features', 'mp')) store.mpMode = 'coop';
}

/** 家长手动加分：同时增加可用积分与累计积分，并记录原因 */
export function awardPoints(store, amount, reason = '家长奖励') {
  const n = Math.max(1, Math.min(200, Math.floor(Number(amount) || 0)));
  if (!n) return null;
  store.points = (store.points || 0) + n;
  store.totalPoints = (store.totalPoints || 0) + n;
  if (!Array.isArray(store.pointLog)) store.pointLog = [];
  store.pointLog.unshift({ at: Date.now(), amount: n, reason: String(reason).slice(0, 24) || '家长奖励' });
  if (store.pointLog.length > 20) store.pointLog.length = 20;
  return n;
}

/** 家长用可用积分直接兑换单项 */
export function redeemItem(store, key) {
  const item = ITEM_MAP.get(key);
  if (!item || !growthActive(store)) return { ok: false, reason: 'invalid' };
  if (isUnlocked(store, item.kind, item.id)) return { ok: false, reason: 'owned' };
  if ((store.points || 0) < item.cost) return { ok: false, reason: 'points' };
  store.points -= item.cost;
  if (!Array.isArray(store.unlocked)) store.unlocked = [];
  store.unlocked.push(key);
  return { ok: true, item };
}
