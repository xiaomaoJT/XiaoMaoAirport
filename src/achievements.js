/**
 * 小宇仔飞行成就徽章系统
 * 统计随存档持久化，解锁时由主界面弹出提示并语音表扬
 */

export const BADGES = [
  { id: 'first',    icon: '🛫', name: '首次起飞',   desc: '完成人生第一次飞行',           test: s => s.flights >= 1 },
  { id: 'smooth',   icon: '🛬', name: '平稳落地',   desc: '拿到一次三星完美着陆',         test: s => s.perfect >= 1 },
  { id: 'pilot',    icon: '✈️', name: '飞行发烧友', desc: '累计完成 5 次飞行',            test: s => s.flights >= 5 },
  { id: 'voyager',  icon: '🌍', name: '环球旅行家', desc: '累计飞行 100 公里',            test: s => s.distanceKm >= 100 },
  { id: 'explorer', icon: '🗺️', name: '机场探险家', desc: '到访 4 座不同机场',            test: s => s.airports.length >= 4 },
  { id: 'weather',  icon: '🌦️', name: '全天候机长', desc: '体验 4 种不同天气',            test: s => s.weathers.length >= 4 },
  { id: 'night',    icon: '🌙', name: '夜航小英雄', desc: '在夜晚或清晨起飞一次',         test: s => s.nightFlights >= 1 },
  { id: 'high',     icon: '🚀', name: '冲上云霄',   desc: '飞到 3000 米以上高空',         test: s => s.maxAlt >= 3000 },
  { id: 'collector',icon: '🏷️', name: '机型收藏家', desc: '体验 5 种不同飞机',            test: s => s.planes.length >= 5 },
  { id: 'safe',     icon: '🏆', name: '安全小机长', desc: '零坠毁且平稳落地 3 次',         test: s => s.crashes === 0 && s.safeLandings >= 3 },
  { id: 'landmark', icon: '🧭', name: '地标收藏家', desc: '打卡 8 处开放世界神秘地标',      test: s => s.landmarks.length >= 8 }
];

export function createStats() {
  return {
    flights: 0,
    landings: 0,
    safeLandings: 0,
    perfect: 0,
    crashes: 0,
    distanceKm: 0,
    maxAlt: 0,
    nightFlights: 0,
    airports: [],
    weathers: [],
    planes: [],
    landmarks: []
  };
}

/** 合并老存档中缺失的统计字段 */
export function normalizeStats(raw) {
  const base = createStats();
  if (!raw || typeof raw !== 'object') return base;
  for (const k of Object.keys(base)) {
    if (Array.isArray(base[k])) {
      if (Array.isArray(raw[k])) base[k] = [...new Set(raw[k])];
    } else if (typeof raw[k] === 'number' && Number.isFinite(raw[k])) {
      base[k] = raw[k];
    }
  }
  return base;
}

/** 返回本次新解锁的徽章列表 */
export function checkAchievements(stats, unlocked) {
  const fresh = [];
  for (const b of BADGES) {
    if (unlocked.includes(b.id)) continue;
    if (b.test(stats)) {
      unlocked.push(b.id);
      fresh.push(b);
    }
  }
  return fresh;
}
