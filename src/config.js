/**
 * 机型库与玩法配置
 *
 * 气动参数（mass / wingArea / cd0 / clAlpha）用于真实感飞行模型：
 *  - mass        空重+载荷（kg）
 *  - wingArea    机翼面积（m²）
 *  - cd0         零升阻力系数
 *  - oswald      欧拉数效率（影响诱导阻力）
 *  - clAlpha     升力线斜率（/rad）
 *  - maxThrust   最大推力（N，两台发动机合计）
 */

export const PLANES = [
  {
    id: 'grab3d-a320',
    name: 'A320 客机',
    sub: '空客窄体主力 · 精密模型',
    tag: '旗舰 · CC0',
    model: './models/Grab3D-PassengerAirplane.glb',
    wingspan: 35.8,
    length: 37.6,
    mass: 64000,
    wingArea: 122,
    cd0: 0.0205,
    oswald: 0.82,
    clAlpha: 5.2,
    vRotate: 78,
    vStall: 68,
    vCruise: 245,
    vApproach: 78,
    maxThrust: 207000,
    noseYaw: Math.PI,
    detail: 'high',
    hasWheels: true
  },
  {
    id: 'fr24-an225',
    name: 'An-225 梦想号',
    sub: '六发双垂尾 · 世界最大运输机',
    tag: 'GPL v2 · 新增',
    model: './models/An225.glb',
    wingspan: 88.4,
    length: 84.0,
    mass: 380000,
    wingArea: 905,
    cd0: 0.0230,
    oswald: 0.78,
    clAlpha: 5.0,
    vRotate: 96,
    vStall: 74,
    vCruise: 228,
    vApproach: 94,
    maxThrust: 1377000,
    noseYaw: 0,
    detail: 'high',
    hasWheels: true,
    role: 'transport'
  },
  {
    id: 'mint-superjumbo',
    name: 'A380 巨无霸',
    sub: '双层宽体 · 世界最大客机',
    tag: 'CC0',
    model: './models/Mint-double-deck-superjumbo-airliner.glb',
    wingspan: 79.8,
    length: 72.7,
    mass: 240000,
    wingArea: 530,
    cd0: 0.0215,
    oswald: 0.80,
    clAlpha: 5.0,
    vRotate: 80,
    vStall: 58,
    vCruise: 255,
    vApproach: 84,
    maxThrust: 706000,
    noseYaw: Math.PI,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'mint-jumbo',
    name: 'B747 巨无霸',
    sub: '波音经典四发宽体',
    tag: 'CC0',
    model: './models/Mint-jumbo-wide-body-airliner.glb',
    wingspan: 68.4,
    length: 70.6,
    mass: 190000,
    wingArea: 460,
    cd0: 0.0225,
    oswald: 0.80,
    clAlpha: 5.1,
    vRotate: 79,
    vStall: 60,
    vCruise: 250,
    vApproach: 82,
    maxThrust: 578000,
    noseYaw: Math.PI,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'amvlab-a350',
    name: 'A350-900',
    sub: '空客远程宽体 · 复合材料机身',
    tag: 'CC BY 4.0',
    model: './models/A350_nologo.glb',
    wingspan: 64.8,
    length: 66.8,
    mass: 155000,
    wingArea: 442,
    cd0: 0.0205,
    oswald: 0.83,
    clAlpha: 5.2,
    vRotate: 79,
    vStall: 60,
    vCruise: 250,
    vApproach: 80,
    maxThrust: 487000,
    noseYaw: Math.PI / 2,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'amvlab-b787',
    name: 'B787 梦想客机',
    sub: '波音远程宽体',
    tag: 'CC BY 4.0',
    model: './models/B787_nologo.glb',
    wingspan: 60.1,
    length: 56.7,
    mass: 145000,
    wingArea: 377,
    cd0: 0.0208,
    oswald: 0.83,
    clAlpha: 5.2,
    vRotate: 79,
    vStall: 61,
    vCruise: 248,
    vApproach: 79,
    maxThrust: 455000,
    noseYaw: Math.PI / 2,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'amvlab-a380',
    name: 'A380 双层巨无霸',
    sub: '空客超大型宽体客机',
    tag: 'CC BY 4.0',
    model: './models/A380_nologo.glb',
    wingspan: 79.8,
    length: 72.7,
    mass: 235000,
    wingArea: 530,
    cd0: 0.0215,
    oswald: 0.80,
    clAlpha: 5.0,
    vRotate: 80,
    vStall: 58,
    vCruise: 255,
    vApproach: 84,
    maxThrust: 692000,
    noseYaw: Math.PI / 2,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'mint-commercial',
    name: 'B737 客机',
    sub: '波音经典窄体',
    tag: 'CC0',
    model: './models/Mint-commercial-passenger-airliner.glb',
    wingspan: 35.8,
    length: 39.5,
    mass: 62000,
    wingArea: 124,
    cd0: 0.0215,
    oswald: 0.82,
    clAlpha: 5.2,
    vRotate: 78,
    vStall: 60,
    vCruise: 243,
    vApproach: 78,
    maxThrust: 201000,
    noseYaw: Math.PI,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'cn-narrowbody',
    name: '国产窄体客机',
    sub: 'C919 级 · 非原厂模型',
    tag: 'CC0 替代',
    model: './models/Mint-low-poly-jet-airliner.glb',
    wingspan: 35.8,
    length: 38.9,
    mass: 61000,
    wingArea: 122,
    cd0: 0.0222,
    oswald: 0.80,
    clAlpha: 5.1,
    vRotate: 79,
    vStall: 61,
    vCruise: 241,
    vApproach: 78,
    maxThrust: 196000,
    noseYaw: Math.PI,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'amvlab-b737',
    name: 'B737-800',
    sub: '波音窄体主力机型',
    tag: 'CC BY 4.0',
    model: './models/B737_nologo.glb',
    wingspan: 35.8,
    length: 39.5,
    mass: 62000,
    wingArea: 124,
    cd0: 0.0215,
    oswald: 0.82,
    clAlpha: 5.2,
    vRotate: 78,
    vStall: 60,
    vCruise: 243,
    vApproach: 78,
    maxThrust: 201000,
    noseYaw: Math.PI / 2,
    detail: 'low',
    hasWheels: false
  },
  {
    id: 'mint-cargo',
    name: 'C-130 运输机',
    sub: '大型战术运输 · 四发',
    tag: 'CC0',
    model: './models/Mint-cargo-transport-plane.glb',
    wingspan: 40.4,
    length: 29.8,
    mass: 70000,
    wingArea: 162,
    cd0: 0.030,
    oswald: 0.78,
    clAlpha: 4.9,
    vRotate: 74,
    vStall: 57,
    vCruise: 210,
    vApproach: 74,
    maxThrust: 233000,
    noseYaw: Math.PI,
    detail: 'mid',
    hasWheels: false,
    role: 'transport'
  },
  {
    id: 'mint-bomber',
    name: '灭火专机',
    sub: '森林灭火 · 大载水量',
    tag: 'CC0',
    model: './models/Mint-firefighting-water-bomber-plane.glb',
    wingspan: 45.0,
    length: 32.5,
    mass: 80000,
    wingArea: 175,
    cd0: 0.029,
    oswald: 0.78,
    clAlpha: 4.9,
    vRotate: 75,
    vStall: 55,
    vCruise: 205,
    vApproach: 76,
    maxThrust: 267000,
    noseYaw: Math.PI,
    detail: 'mid',
    hasWheels: false,
    role: 'transport'
  },
  {
    id: 'mint-lowpoly-jet',
    name: '支线客机',
    sub: '轻型喷气支线运输',
    tag: 'CC0',
    model: './models/Mint-low-poly-jet-airliner.glb',
    wingspan: 26.0,
    length: 26.5,
    mass: 26000,
    wingArea: 60,
    cd0: 0.024,
    oswald: 0.80,
    clAlpha: 5.1,
    vRotate: 70,
    vStall: 52,
    vCruise: 220,
    vApproach: 72,
    maxThrust: 92000,
    noseYaw: Math.PI,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'mint-private',
    name: '公务机',
    sub: '豪华湾流 · 高速小飞机',
    tag: 'CC0',
    model: './models/Mint-black-private-jet.glb',
    wingspan: 16.5,
    length: 17.6,
    mass: 13000,
    wingArea: 32,
    cd0: 0.022,
    oswald: 0.82,
    clAlpha: 5.3,
    vRotate: 66,
    vStall: 50,
    vCruise: 250,
    vApproach: 64,
    maxThrust: 54000,
    noseYaw: Math.PI,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'zuujis-b744',
    name: 'B747-400 女王',
    sub: '波音四发远程旗舰 · 经典上层客舱',
    tag: 'CC0 · 新增',
    model: './models/B747-400.glb',
    wingspan: 64.4,
    length: 70.7,
    mass: 235000,
    wingArea: 541,
    cd0: 0.0220,
    oswald: 0.80,
    clAlpha: 5.0,
    vRotate: 80,
    vStall: 58,
    vCruise: 252,
    vApproach: 82,
    maxThrust: 820000,
    noseYaw: 0,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'zuujis-g650',
    name: 'G650 公务机',
    sub: '湾流远程豪华公务喷气',
    tag: 'CC0 · 新增',
    model: './models/G650.glb',
    wingspan: 30.4,
    length: 30.4,
    mass: 24000,
    wingArea: 91.6,
    cd0: 0.0195,
    oswald: 0.84,
    clAlpha: 5.3,
    vRotate: 68,
    vStall: 52,
    vCruise: 258,
    vApproach: 68,
    maxThrust: 85000,
    noseYaw: 0,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'zuujis-concorde',
    name: '协和号超音速',
    sub: '三角翼 · 2 倍音速传奇',
    tag: 'CC0 · 新增',
    model: './models/Concorde.glb',
    wingspan: 25.6,
    length: 61.7,
    mass: 95000,
    wingArea: 358,
    aspect: 1.8,
    cd0: 0.0160,
    oswald: 0.90,
    clAlpha: 4.2,
    vRotate: 92,
    vStall: 74,
    vCruise: 420,
    vApproach: 98,
    maxThrust: 1250000,
    noseYaw: 0,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'zuujis-f16',
    name: 'F-16 战隼',
    sub: '轻型多用途战斗机 · 可发射导弹',
    tag: 'CC0 · 战斗机',
    model: './models/F16.glb',
    role: 'fighter',
    missiles: 8,
    wingspan: 9.96,
    length: 15.03,
    mass: 12000,
    wingArea: 27.9,
    cd0: 0.022,
    oswald: 0.82,
    clAlpha: 5.2,
    vRotate: 65,
    vStall: 50,
    vCruise: 340,
    vApproach: 68,
    maxThrust: 220000,
    noseYaw: 0,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'zuujis-f22',
    name: 'F-22 猛禽',
    sub: '隐身重型战斗机 · 超音速巡航',
    tag: 'CC0 · 战斗机',
    model: './models/F22.glb',
    role: 'fighter',
    missiles: 10,
    wingspan: 13.56,
    length: 18.92,
    mass: 19700,
    wingArea: 78.0,
    cd0: 0.018,
    oswald: 0.85,
    clAlpha: 5.0,
    vRotate: 62,
    vStall: 48,
    vCruise: 400,
    vApproach: 66,
    maxThrust: 312000,
    noseYaw: 0,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'zuujis-f35',
    name: 'F-35 闪电 II',
    sub: '五代隐身联合攻击机',
    tag: 'CC0 · 战斗机',
    model: './models/F35.glb',
    role: 'fighter',
    missiles: 8,
    wingspan: 10.70,
    length: 15.70,
    mass: 13300,
    wingArea: 42.7,
    cd0: 0.020,
    oswald: 0.82,
    clAlpha: 5.2,
    vRotate: 64,
    vStall: 50,
    vCruise: 360,
    vApproach: 68,
    maxThrust: 191000,
    noseYaw: 0,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'zuujis-fa18',
    name: 'F/A-18 大黄蜂',
    sub: '舰载双发多用途战斗机',
    tag: 'CC0 · 战斗机',
    model: './models/FA18.glb',
    role: 'fighter',
    missiles: 8,
    wingspan: 12.31,
    length: 17.07,
    mass: 14500,
    wingArea: 46.5,
    cd0: 0.022,
    oswald: 0.80,
    clAlpha: 5.1,
    vRotate: 66,
    vStall: 52,
    vCruise: 340,
    vApproach: 70,
    maxThrust: 196000,
    noseYaw: 0,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'zuujis-typhoon',
    name: '台风战斗机',
    sub: '欧洲鸭式三角翼 · 敏捷格斗',
    tag: 'CC0 · 战斗机',
    model: './models/Typhoon.glb',
    role: 'fighter',
    missiles: 8,
    wingspan: 10.95,
    length: 15.96,
    mass: 11000,
    wingArea: 51.2,
    cd0: 0.019,
    oswald: 0.84,
    clAlpha: 5.1,
    vRotate: 64,
    vStall: 49,
    vCruise: 380,
    vApproach: 66,
    maxThrust: 240000,
    noseYaw: 0,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'mint-stealth6g',
    name: '六代隐身战机',
    sub: '未来概念隐身战斗机 · 矢量推力 · 可发射导弹',
    tag: 'CC0 · 六代概念',
    model: './models/stealth-fighter-6g.glb',
    role: 'fighter',
    category: 'fighter',
    missiles: 12,
    wingspan: 14.0,
    length: 19.5,
    mass: 20500,
    wingArea: 82.0,
    cd0: 0.0145,
    oswald: 0.89,
    clAlpha: 5.2,
    vRotate: 58,
    vStall: 45,
    vCruise: 440,
    vApproach: 62,
    maxThrust: 360000,
    noseYaw: Math.PI,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'mint-flying-wing',
    name: '隐身飞翼轰炸机',
    sub: '无尾飞翼 · 远程隐身打击平台',
    tag: 'CC0 · 隐身飞翼',
    model: './models/stealth-flying-wing.glb',
    role: 'fighter',
    category: 'fighter',
    missiles: 10,
    wingspan: 46.0,
    length: 21.0,
    mass: 46000,
    wingArea: 240.0,
    cd0: 0.0135,
    oswald: 0.87,
    clAlpha: 4.8,
    vRotate: 72,
    vStall: 56,
    vCruise: 320,
    vApproach: 76,
    maxThrust: 320000,
    noseYaw: Math.PI,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'mint-uav-reaper',
    name: '察打一体无人机',
    sub: '长航时无人作战平台 · 机翼挂弹',
    tag: 'CC0 · 无人机',
    model: './models/uav-surveillance.glb',
    role: 'fighter',
    category: 'uav',
    missiles: 6,
    wingspan: 20.0,
    length: 11.5,
    mass: 4800,
    wingArea: 32.0,
    cd0: 0.023,
    oswald: 0.86,
    clAlpha: 5.3,
    vRotate: 48,
    vStall: 36,
    vCruise: 180,
    vApproach: 50,
    maxThrust: 62000,
    noseYaw: Math.PI,
    detail: 'mid',
    hasWheels: false
  },
  {
    id: 'mint-recon-uav',
    name: '高空侦察机',
    sub: '高升限长航时 · 无人侦察平台',
    tag: 'CC0 · 侦察机',
    model: './models/recon-drone-jet.glb',
    category: 'uav',
    wingspan: 24.0,
    length: 14.0,
    mass: 7200,
    wingArea: 40.0,
    cd0: 0.019,
    oswald: 0.88,
    clAlpha: 5.4,
    vRotate: 54,
    vStall: 42,
    vCruise: 240,
    vApproach: 58,
    maxThrust: 96000,
    noseYaw: Math.PI,
    detail: 'mid',
    hasWheels: false
  }
];

/** 首页机型分类（切换筛选，不影响解锁与 3D 预览） */
export const PLANE_CATEGORIES = [
  { id: 'all', name: '全部', icon: '✈' },
  { id: 'airliner', name: '客机', icon: '🛫' },
  { id: 'fighter', name: '战斗机', icon: '🛩' },
  { id: 'uav', name: '无人机', icon: '🛰' },
  { id: 'utility', name: '工程 / 公务', icon: '🚒' }
];

/** 按机型用途归类：新机型显式带 category，其余按 role / 名称归类 */
export function planeCategory(p) {
  if (p?.category) return p.category;
  if (p?.role === 'fighter') return 'fighter';
  if (p?.role === 'transport' || /公务/.test(p?.name || '')) return 'utility';
  if (/无人机|侦察/.test(p?.name || '')) return 'uav';
  return 'airliner';
}

/** 可驾驶的地服车辆（首页「车辆」Tab 直接选择，从驾驶座开局） */
export const VEHICLES = [
  { id: 'follow-me', name: '机场引导车', icon: '🚑', sub: '停机坪引导 · 现成 3D 模型', color: '#ffd43b', cabin: '#1b354a', maxSpeed: 24, accel: 14, turnRate: 1.6, speedText: '86 公里/小时', model: './models/pickup-truck.glb', yawOffset: Math.PI },
  { id: 'patrol', name: '地勤巡逻车', icon: '🚓', sub: '快速巡检 · 现成 3D 模型', color: '#38d6ff', cabin: '#13324b', maxSpeed: 28, accel: 16, turnRate: 1.8, speedText: '100 公里/小时', model: './models/police-car.glb', yawOffset: Math.PI },
  { id: 'tug', name: '飞机牵引车', icon: '🚜', sub: '重型牵引 · 现成 3D 模型', color: '#ff8f43', cabin: '#223246', maxSpeed: 14, accel: 9, turnRate: 1.25, speedText: '50 公里/小时', model: './models/Scene-aircraft-tow-tug.glb', yawOffset: Math.PI },
  { id: 'fuel', name: '航空加油车', icon: '🛢', sub: '跑道补给 · 现成 3D 模型', color: '#e8eef5', cabin: '#1d4d7a', maxSpeed: 18, accel: 10, turnRate: 1.35, speedText: '65 公里/小时', model: './models/Scene-aircraft-fuel-tanker-truck.glb', yawOffset: 0 },
  { id: 'baggage', name: '行李拖车', icon: '🚚', sub: '行李转运 · 现成 3D 模型', color: '#7fb8ff', cabin: '#17324d', maxSpeed: 16, accel: 10, turnRate: 1.4, speedText: '58 公里/小时', model: './models/Scene-airport-baggage-cart.glb', yawOffset: Math.PI },
  { id: 'fire', name: '机场消防车', icon: '🚒', sub: '应急出勤 · 现成 3D 模型', color: '#ff5a5a', cabin: '#232d3b', maxSpeed: 26, accel: 15, turnRate: 1.55, speedText: '94 公里/小时', model: './models/airport-fire-truck.glb', yawOffset: Math.PI },
  { id: 'missile-truck', name: '防空导弹车', icon: '🚀', sub: '四联制导导弹 · 可打空中与地面目标', color: '#5b6b45', cabin: '#22301e', maxSpeed: 20, accel: 11, turnRate: 1.25, speedText: '72 公里/小时', model: './models/missile-truck.glb', yawOffset: Math.PI, weapon: 'missile', weaponName: '发射导弹', weaponCd: 1.15, range: 1800 },
  { id: 'machinegun-truck', name: '双管机枪车', icon: '🔫', sub: '双管高射机枪 · 可驾驶可扫射', color: '#687252', cabin: '#253024', maxSpeed: 23, accel: 13, turnRate: 1.4, speedText: '82 公里/小时', model: './models/machinegun-truck.glb', yawOffset: Math.PI, weapon: 'gun', weaponName: '机枪扫射', weaponCd: 0.18, range: 560 }
];

/** 首页「汽车 · 赛车」子分类：3 款 CC0 现成赛车 + 2 款原创卡通飞车 */
export const RACE_CARS = [
  {
    id: 'race-formula', name: '杏色方程式', icon: '🏎', sub: 'CC0 开放式方程式 · 灵活过弯',
    color: '#ffbf69', cabin: '#1f2530', maxSpeed: 74, accel: 34, turnRate: 1.9,
    grip: 0.92, driftPower: 1.05, nitroPower: 1.35, speedText: '266 公里/小时',
    model: './models/race-formula.glb', yawOffset: Math.PI, race: true
  },
  {
    id: 'race-f1', name: '红纹 F1 飞车', icon: '🏁', sub: 'CC0 一级方程式 · 极速直线',
    color: '#e04b3a', cabin: '#1b1f26', maxSpeed: 82, accel: 36, turnRate: 1.75,
    grip: 0.88, driftPower: 1.0, nitroPower: 1.45, speedText: '295 公里/小时',
    model: './models/race-f1.glb', yawOffset: Math.PI, race: true
  },
  {
    id: 'race-sports', name: '条纹跑车', icon: '🚘', sub: 'CC0 双门赛车 · 稳健抓地',
    color: '#ff8f75', cabin: '#202a36', maxSpeed: 70, accel: 32, turnRate: 1.72,
    grip: 1.0, driftPower: 0.95, nitroPower: 1.3, speedText: '252 公里/小时',
    model: './models/race-sports.glb', yawOffset: Math.PI, race: true
  },
  {
    id: 'kart-cute', name: '小小卡丁', icon: '🛺', sub: 'Q 版卡通飞车 · 轻松漂移',
    color: '#ff5fa2', cabin: '#fff3d4', maxSpeed: 58, accel: 30, turnRate: 2.25,
    grip: 1.08, driftPower: 1.25, nitroPower: 1.28, speedText: '209 公里/小时',
    kart: true, kartStyle: 'cute', race: true
  },
  {
    id: 'kart-neon', name: '霓虹飞车', icon: '⚡', sub: 'Q 版尾翼飞车 · 集气超快',
    color: '#38d6ff', cabin: '#122c4a', maxSpeed: 64, accel: 33, turnRate: 2.1,
    grip: 1.0, driftPower: 1.2, nitroPower: 1.4, speedText: '230 公里/小时',
    kart: true, kartStyle: 'neon', race: true
  }
];

export const ALL_VEHICLES = [...VEHICLES, ...RACE_CARS];
export function getVehicleById(id) {
  return ALL_VEHICLES.find(v => v.id === id) || VEHICLES[0];
}

export const MODES = {
  L1: {
    id: 'L1',
    name: 'L1 小小副驾',
    desc: '自动油门 + 失速保护 + 无风，空中加油自动吸附',
    autoThrottle: true,
    autoCoordTurn: true,
    stallProtection: true,
    showFullInstruments: false,
    fuelRate: 0.5,
    windFactor: 0,
    refuelRadius: 150,
    refuelSeconds: 2.0,
    unlockStars: 0
  },
  L2: {
    id: 'L2',
    name: 'L2 实习机长',
    desc: '手动油门、标准油耗、轻风与常规空中加油对接',
    autoThrottle: false,
    autoCoordTurn: true,
    stallProtection: false,
    showFullInstruments: false,
    fuelRate: 1.0,
    windFactor: 0.6,
    refuelRadius: 115,
    refuelSeconds: 2.8,
    unlockStars: 2
  },
  L3: {
    id: 'L3',
    name: 'L3 真实机长',
    desc: '全手动、1.4× 油耗、强侧风、精准对接加油',
    autoThrottle: false,
    autoCoordTurn: false,
    stallProtection: false,
    showFullInstruments: true,
    fuelRate: 1.4,
    windFactor: 1.3,
    refuelRadius: 72,
    refuelSeconds: 3.5,
    unlockStars: 5
  }
};

export const MISSIONS = [
  {
    id: 'free-flight',
    name: '自由飞行',
    sub: '开放世界 · 想去哪就去哪',
    icon: '01',
    kind: 'free',
    unlockStars: 0
  },
  {
    id: 'line-flight',
    name: '第一次起飞',
    sub: '滑跑 · 爬升 · 穿航标 · 平稳降落',
    icon: '02',
    kind: 'line',
    unlockStars: 0
  },
  {
    id: 'cross-country',
    name: '跨城转场',
    sub: '飞往另一座机场的中途任务',
    icon: '03',
    kind: 'cross',
    unlockStars: 2
  },
  {
    id: 'rescue-drop',
    name: '空投救援',
    sub: '低空投放物资包，再安全返航',
    icon: '04',
    kind: 'rescue',
    unlockStars: 4
  },
  {
    id: 'fire-fight',
    name: '森林灭火',
    sub: '沿火场低空洒水，考验转弯',
    icon: '05',
    kind: 'fire',
    unlockStars: 7
  },
  {
    id: 'crosswind',
    name: '侧风降落',
    sub: 'L3 专属 · 真实侧风进近',
    icon: '06',
    kind: 'crosswind',
    unlockStars: 10
  },
  {
    id: 'train-stall',
    name: '训练 · 失速改出',
    sub: '高空进入失速后压低机头、加大油门恢复速度',
    icon: 'T1',
    kind: 'train',
    trainType: 'stall',
    unlockStars: 0
  },
  {
    id: 'train-short',
    name: '训练 · 短场起降',
    sub: '在紧凑起降区内完成起飞与柔和接地',
    icon: 'T2',
    kind: 'train',
    trainType: 'short',
    unlockStars: 0
  },
  {
    id: 'train-rings',
    name: '训练 · 穿环特技',
    sub: '限时依次穿过 6 个特技光环',
    icon: 'T3',
    kind: 'train',
    trainType: 'rings',
    unlockStars: 0
  }
];

/** 开放世界里的机场（世界坐标，单位米） */
export const AIRPORTS = [
  {
    id: 'xm',
    name: 'XiaoMao 国际机场',
    code: 'XM',
    x: 0, z: 0,
    heading: 0,
    runwayLength: 3200,
    runwayWidth: 60,
    elevation: 0,
    runways: [
      { name: '18L/36R', heading: 0, offsetX: 0, offsetZ: 0, length: 3200, width: 60 },
      { name: '18R/36L', heading: 0, offsetX: -340, offsetZ: 0, length: 3000, width: 55 }
    ]
  },
  {
    id: 'blue',
    name: '蓝湾国际机场',
    code: 'BW',
    x: 9800, z: -6400,
    heading: 0.35,
    runwayLength: 2800,
    runwayWidth: 55,
    elevation: 12,
    runways: [
      { name: '09/27', heading: 0, offsetX: 0, offsetZ: 0, length: 2800, width: 55 },
      { name: '09R/27L', heading: 0, offsetX: -300, offsetZ: 0, length: 2600, width: 50 }
    ]
  },
  {
    id: 'north',
    name: '北岭支线机场',
    code: 'BL',
    x: -7200, z: 11400,
    heading: -0.5,
    runwayLength: 2200,
    runwayWidth: 45,
    elevation: 60,
    runways: [
      { name: '14/32', heading: 0, offsetX: 0, offsetZ: 0, length: 2200, width: 45 }
    ]
  },
  {
    id: 'coast',
    name: '东海岸通航机场',
    code: 'DH',
    x: 14200, z: 8600,
    heading: 1.2,
    runwayLength: 2400,
    runwayWidth: 45,
    elevation: 8,
    runways: [
      { name: '07/25', heading: 0, offsetX: 0, offsetZ: 0, length: 2400, width: 45 },
      { name: '07R/25L', heading: 0, offsetX: -280, offsetZ: 0, length: 2200, width: 42 }
    ]
  }
];

/**
 * 敌军对战难度配置（首页「敌军」Tab 选择，默认关闭）
 * 战损比定义：击毁敌军数量 : 我方损失数量（僚机被击落 + 本机被击落）
 * 设计目标：新手 ≈ 4:1（我方明显占优） / 标准 ≈ 2:1（势均力敌偏我方） / 困难 ≈ 1:1（硬仗）
 */
export const ENEMY_LEVELS = {
  easy: {
    id: 'easy',
    name: '新手',
    icon: '🌱',
    sub: '敌军较少 · 2 架僚机护航',
    hint: '敌军出手慢、命中率低，适合第一次体验空战',
    planes: 2,
    soldiers: 4,
    barrels: 2,
    wingmen: 2,
    playerHp: 5,
    wingmanHp: 4,
    enemyMissileInterval: 9.0,
    enemyGunInterval: 5.5,
    enemyGunChance: 0.22,
    enemyMissileTurn: 0.62,
    enemyMissileSpeed: 145,
    enemyMissileLife: 8.5,
    enemyHitChance: 0.42,
    wingmanInterval: 2.5,
    wingmanHitChance: 0.88,
    flareSuccess: 0.92,
    flareUnlimited: true,
    planeRespawn: 18,
    wingRespawn: 12,
    soldierFireInterval: 3.2,
    soldierHitChance: 0.26,
    soldierRange: 62,
    targetRatio: '4 : 1',
    ratioTarget: 4
  },
  normal: {
    id: 'normal',
    name: '标准',
    icon: '⚔',
    sub: '势均力敌 · 1 架僚机',
    hint: '敌军会主动进攻与规避，需要配合干扰弹和摇杆急转',
    planes: 3,
    soldiers: 6,
    barrels: 3,
    wingmen: 1,
    playerHp: 4,
    wingmanHp: 3,
    enemyMissileInterval: 6.5,
    enemyGunInterval: 4.0,
    enemyGunChance: 0.30,
    enemyMissileTurn: 0.85,
    enemyMissileSpeed: 172,
    enemyMissileLife: 9.5,
    enemyHitChance: 0.64,
    wingmanInterval: 3.4,
    wingmanHitChance: 0.82,
    flareSuccess: 0.80,
    flareUnlimited: true,
    planeRespawn: 14,
    wingRespawn: 16,
    soldierFireInterval: 2.3,
    soldierHitChance: 0.36,
    soldierRange: 70,
    targetRatio: '2 : 1',
    ratioTarget: 2
  },
  hard: {
    id: 'hard',
    name: '困难',
    icon: '🔥',
    sub: '敌军成群 · 火力凶猛',
    hint: '敌机更多、导弹更准，考验摇杆规避与干扰弹时机',
    planes: 5,
    soldiers: 8,
    barrels: 4,
    wingmen: 1,
    playerHp: 3,
    wingmanHp: 2,
    enemyMissileInterval: 4.6,
    enemyGunInterval: 3.0,
    enemyGunChance: 0.40,
    enemyMissileTurn: 1.05,
    enemyMissileSpeed: 200,
    enemyMissileLife: 10.0,
    enemyHitChance: 0.82,
    wingmanInterval: 4.2,
    wingmanHitChance: 0.72,
    flareSuccess: 0.65,
    flareUnlimited: true,
    planeRespawn: 11,
    wingRespawn: 22,
    soldierFireInterval: 1.6,
    soldierHitChance: 0.48,
    soldierRange: 78,
    targetRatio: '1 : 1',
    ratioTarget: 1
  }
};

/**
 * 是否支持「平地降落」（非跑道平坦区域）。
 * 翼展较小、失速速度较低的机型（运输机、水轰机、支线/公务机、战斗机）
 * 起落架更耐冲击、滑跑距离更短，可在经过校验的平坦草地/沙洲/广场降落；
 * 大型宽体客机与超音速客机仍必须使用正规跑道。
 */
export function canFlatLand(plane) {
  if (!plane) return false;
  return (plane.wingspan || 40) <= 46 && (plane.vStall || 70) <= 58;
}

/**
 * 机载攻击装备配置（按机型用途区分）：
 *  - 战斗机：制导导弹 + 机枪 + 自由落体投放航弹 + 干扰弹
 *  - 运输机（含 An-225 / C-130 / 灭火专机）：自由落体投放航弹 + 干扰弹
 *  - 客机 / 公务机 / 其他：仅干扰弹
 */
export function aircraftLoadout(plane) {
  const role = plane?.role;
  return {
    missile: role === 'fighter',
    gun: role === 'fighter',
    bomb: role === 'fighter' || role === 'transport',
    flare: true
  };
}

/** 弹药难度：简单无限 / 普通空中密集补给 / 困难仅机场地面整备 */
export const AMMO_MODES = {
  easy: {
    id: 'easy', name: '简单 · 无限弹药', short: '简单', icon: '∞',
    desc: '导弹、航弹、机枪全部无限，放心开火；干扰弹始终无限',
    unlimited: true, groundOnly: false, scale: 1
  },
  normal: {
    id: 'normal', name: '普通 · 空中补给', short: '普通', icon: '🛰',
    desc: '弹药有限；天空与地面都有很多补给光环，飞过即补满，不用减速对准',
    unlimited: false, groundOnly: false, scale: 1
  },
  hard: {
    id: 'hard', name: '困难 · 机场整备', short: '困难', icon: '🛢',
    desc: '弹药更少且取消空中补给；需降落机场或低空掠过跑道补给点，并同步加油',
    unlimited: false, groundOnly: true, scale: 0.65
  }
};

/** 按机型与弹药档位返回初始弹药上限；干扰弹不设上限 */
export function ammoLoadout(plane, modeId = 'easy') {
  const loadout = aircraftLoadout(plane);
  const mode = AMMO_MODES[modeId] || AMMO_MODES.easy;
  const scale = mode.unlimited ? 1 : mode.scale;
  const base = {
    missile: loadout.missile ? Math.round(8 * scale) : 0,
    bomb: loadout.bomb ? Math.round((plane?.role === 'transport' ? 10 : 6) * scale) : 0,
    gun: loadout.gun ? Math.round(600 * scale) : 0
  };
  return { ...base, unlimited: mode.unlimited, groundOnly: mode.groundOnly };
}
