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
const formatTime = (sec) => {
  if (!Number.isFinite(sec) || sec < 0) return '--:--.-';
  const m = Math.floor(sec / 60), s = sec - m * 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`;
};

/** M3 AI 对手：不同速度、走线与涂装，沿赛道样条巡航；车车软碰撞 + AI 避让，避免叠车与卡死 */
const AI_DEFS = [
  { name: '蓝焰号', color: '#38d6ff', cabin: '#10324a', speedFactor: 0.86, lane: -4.2, kartStyle: 'neon' },
  { name: '闪电号', color: '#ffd24d', cabin: '#3a2a08', speedFactor: 0.80, lane: 4.2, kartStyle: 'cute' },
  { name: '小橘号', color: '#ff8f43', cabin: '#3a1d08', speedFactor: 0.75, lane: 0.0, kartStyle: 'cute' }
];

/** 三段氮气档位：25% / 60% / 100% 依次解锁，推力与极速递增 */
export const NITRO_TIERS = [
  { tier: 1, min: 25, cost: 25, duration: 1.4, thrust: 1.30, top: 1.18 },
  { tier: 2, min: 60, cost: 60, duration: 1.9, thrust: 1.55, top: 1.35 },
  { tier: 3, min: 100, cost: 100, duration: 2.4, thrust: 1.85, top: 1.55 }
];

export function pickNitroTier(nitro) {
  for (let i = NITRO_TIERS.length - 1; i >= 0; i--) {
    if (nitro >= NITRO_TIERS[i].min) return NITRO_TIERS[i];
  }
  return null;
}

/** 触发氮气：按当前气量选择最高档位并扣除，返回档位或 null */
export function triggerNitro(state) {
  const t = pickNitroTier(state.nitro);
  if (!t) return null;
  state.nitro = clamp(state.nitro - t.cost, 0, 100);
  state.nitroTimer = t.duration;
  state.nitroTier = t.tier;
  state.nitroCount = (state.nitroCount || 0) + 1;
  return t;
}

/** 小喷 / 双喷：出弯自动释放，不消耗氮气槽，可与三段氮气叠加 */
export const MINI_BOOST = {
  duration: 0.52,   // 每段小喷持续
  kick: 9.5,        // 触发瞬间提速 (m/s)
  thrust: 1.55,     // 小喷期间加速度倍率
  top: 1.14         // 小喷期间极速倍率
};

/**
 * 纯数值赛车运动学（QQ 飞车式漂移手感）：
 * 仅在按住手刹/漂移键时起漂 → 漂移保速 + 越漂越快的集气曲线 → 反打拉车头/连漂 → 出弯自动小喷/双喷。
 * 普通转向不打滑、不集气、不触发小喷；车头 yaw 与速度方向 velYaw = yaw + slip 双变量表达侧滑。
 * 无 DOM / Three 依赖。
 */
export function stepKinematics(state, input, cfg = {}, dt = 1 / 60) {
  dt = Math.min(Math.max(dt, 0), 0.05);
  const steer = clamp(input.dx || 0, -1, 1);
  const throttle = clamp(input.dy || 0, -1, 1);
  const handbrake = !!input.handbrake;
  const tier = NITRO_TIERS.find(t => t.tier === state.nitroTier) || null;
  const boosting = (state.nitroTimer || 0) > 0 && !!tier;
  const mini = (state.miniBoostTimer || 0) > 0;
  const thrustMul = Math.max(boosting ? tier.thrust : 1, mini ? MINI_BOOST.thrust : 1) +
    (boosting && mini ? 0.12 : 0);
  const topMul = Math.max(boosting ? tier.top : 1, mini ? MINI_BOOST.top : 1) +
    (boosting && mini ? 0.04 : 0);
  const maxSpeed = (cfg.maxSpeed || 70) * topMul;
  const accel = (cfg.accel || 32) * thrustMul;
  const grip = cfg.grip || 1;
  const driftPower = cfg.driftPower || 1;

  if (state.nitroTimer > 0) {
    state.nitroTimer = Math.max(0, state.nitroTimer - dt);
    if (state.nitroTimer === 0) state.nitroTier = 0;
  }
  if (state.miniBoostTimer > 0) {
    state.miniBoostTimer = Math.max(0, state.miniBoostTimer - dt);
    if (state.miniBoostTimer === 0 && (state.miniBoostQueue || 0) === 0) state.miniBoostTier = 0;
  }
  state.driftGrace = Math.max(0, (state.driftGrace || 0) - dt);

  // 漂移时滚动阻力更低、油门驱动略增，避免一漂就掉速
  const drag = state.drifting ? 1.5 : 3.2;
  const pull = state.drifting && throttle > 0.05 ? 1.07 : 1;
  state.speed = clamp(
    state.speed + throttle * accel * pull * dt - Math.sign(state.speed) * drag * dt,
    -maxSpeed * 0.22, maxSpeed
  );
  if (Math.abs(throttle) < 0.02) state.speed *= Math.max(0, 1 - (state.drifting ? 1.2 : 2.2) * dt);

  const speedFactor = clamp(Math.abs(state.speed) / 14, 0, 1);
  const steerFactor = clamp(Math.abs(state.speed) / 7 + 0.15, 0, 1) *
    (1 - clamp(Math.abs(state.speed) / maxSpeed, 0, 1) * 0.22);
  state.yaw = wrapPi(state.yaw - steer * (cfg.turnRate || 1.9) * steerFactor *
    (handbrake ? 1.30 : 1) * (state.drifting ? 0.92 : 1) * dt);

  // 只有按漂移键（手刹）才会起漂，普通打方向始终抓地，不甩尾、不集气
  const canDrift = handbrake && Math.abs(state.speed) > 9 && Math.abs(steer) > 0.16;
  const slipMag = canDrift
    ? clamp(Math.abs(steer) * 0.82 * speedFactor * driftPower / grip, 0, 1.05)
    : 0;
  const slipTarget = Math.sign(steer) * slipMag;
  const counterSteer = Math.abs(steer) > 0.1 && Math.sign(steer) !== Math.sign(state.slip);
  // 起漂快、反打拉车头更快；宽限期内柔和收敛，方便连漂接上下一个弯
  const rate = slipTarget === 0
    ? (state.driftGrace > 0 ? 2.6 : grip * (counterSteer ? 5.2 : 3.8))
    : 6.5;
  state.slip += clamp(slipTarget - state.slip, -rate * dt, rate * dt);
  // velYaw = yaw + slip：右转时车头更指向弯内，速度方向滞后于车头，形成可见侧滑
  state.velYaw = wrapPi(state.yaw + state.slip);

  state.drifting = Math.abs(state.slip) > 0.18 && Math.abs(state.slip) < 1.10 && Math.abs(state.speed) > 11;
  state.justExitedDrift = null;
  state.justMiniBoost = 0;
  if (state.drifting) {
    state.driftTime = (state.driftTime || 0) + dt;
    // 越漂越肥：0.12s 起即开始集气，增益随漂移时长从 0.65 递增到 1.50
    if (state.driftTime >= 0.12) {
      const ramp = Math.min(0.85, state.driftTime * 0.85);
      const gain = Math.abs(state.slip) * Math.abs(state.speed) * dt * (0.65 + ramp) * driftPower / grip;
      state.nitro = clamp((state.nitro || 0) + gain, 0, 100);
      state.driftScore = (state.driftScore || 0) + Math.abs(state.slip) * Math.abs(state.speed) * dt * 2.0;
    }
  } else if ((state.driftTime || 0) >= 0.30) {
    // 有效漂移结束：出弯自动小喷 / 双喷 + 氮气与漂移分奖励
    const t = state.driftTime;
    state.combo = (state.combo || 0) + 1;
    const comboBonus = Math.min(9, (state.combo - 1) * 3);
    const base = t >= 1.4 ? 26 : (t >= 0.7 ? 18 : 10);
    const bonus = Math.round(base + comboBonus + Math.min(10, t * 3));
    state.nitro = clamp((state.nitro || 0) + bonus, 0, 100);
    const score = Math.round(120 + t * 90 + comboBonus * 25);
    state.driftScore = (state.driftScore || 0) + score;
    const double = t >= 0.95 || state.combo >= 2;
    state.miniBoostTotal = double ? 2 : 1;
    state.miniBoostQueue = state.miniBoostTotal;
    state.miniBoostTier = 1;
    state.miniBoostTimer = 0;
    state.driftGrace = 0.55;
    const grade = double ? '双喷' : (t >= 0.7 ? '完美漂移' : '小喷');
    state.justExitedDrift = { bonus, score, miniBoost: double ? 2 : 1, combo: state.combo, grade };
    state.driftTime = 0;
  } else {
    state.driftTime = Math.max(0, (state.driftTime || 0) - dt * 2);
    if (state.driftGrace <= 0) state.combo = 0;
  }

  // 小喷队列：本帧立即点第一段，双喷第二段在前一段结束后自动接续
  if ((state.miniBoostQueue || 0) > 0 && (state.miniBoostTimer || 0) <= 0) {
    state.miniBoostQueue--;
    state.miniBoostTimer = MINI_BOOST.duration;
    state.miniBoostTier = (state.miniBoostTotal || 1) - state.miniBoostQueue;
    const kickCap = (cfg.maxSpeed || 70) * Math.max(topMul, MINI_BOOST.top);
    state.speed = Math.min(Math.max(state.speed, 0) + MINI_BOOST.kick, kickCap);
    state.justMiniBoost = state.miniBoostTier;
  }
  return state;
}

/**
 * 顺序检查点推进（防抄近路）：必须沿赛道前进且保持在赛道宽度内才计入。
 * 返回 { passed, lapDone, cpIndex }。
 */
export function advanceCheckpoints(progress, prevS, curS, distFromCenter, totalLength, cpCount = 12) {
  const orderLen = cpCount; // 目标依次为 1..cpCount-1, 0（起终点）
  let ds = (curS - prevS + totalLength) % totalLength;
  if (ds > totalLength * 0.25) ds = 0; // 逆行或瞬移忽略
  const onTrack = distFromCenter <= 22;
  if (!onTrack || ds <= 0) return { passed: 0, lapDone: false, cpIndex: progress.cpIndex };
  const nextIdx = (progress.cpIndex + 1) % cpCount;
  const targetS = nextIdx / cpCount * totalLength;
  const delta = (curS - targetS + totalLength) % totalLength;
  // 目标刚被跨过（允许少量容差适配低帧率）
  if (delta > Math.max(18, ds + 6) || delta > 120) return { passed: 0, lapDone: false, cpIndex: progress.cpIndex };
  progress.cpIndex = nextIdx;
  const lapDone = nextIdx === 0;
  return { passed: 1, lapDone, cpIndex: progress.cpIndex };
}

/**
 * 赛道中心线控制点：均在 XM 机场东侧平坦草地，距跑道 ≥ 800m。
 * - xm-loop：高速环道（3.92 km，长直道 + 连续中速弯）
 * - xm-hairpin：十一城风格紧凑赛道（约 3.81 km），4 连短促 180° 发夹（R≈28m）+ 双 S 弯 + 2 条近道，
 *   发夹两臂间距仅 56m，不再是舒缓的大 U 直道；两条赛道最近相距 > 350m，互不干扰。
 */
export const TRACKS = {
  'xm-loop': {
    id: 'xm-loop', name: 'XM 环道', desc: '平坦高速环道 · 长直道 + 连续弯',
    control: [
      [1300, 220], [1620, 160], [1720, -140], [1690, -560],
      [1470, -850], [1080, -830], [950, -470], [1050, -110],
      [930, 250], [1080, 500], [1360, 520]
    ]
  },
  'xm-hairpin': {
    id: 'xm-hairpin', name: '十一城·发夹近道', desc: '4 连局促发夹 + 双 S 弯 + 2 条近道',
    control: [
      [2080,400],[2080,370],[2080,340],[2080,310],[2080,280],[2080,250],[2080,220],[2080,190],
      [2080,160],[2080,130],[2080,100],[2080,70],[2080,40],[2080,10],[2089.63,-16.67],
      [2117.34,-21.56],[2135.43,0],[2135.43,29.77],[2135.43,59.77],[2135.43,89.77],
      [2135.43,119.77],[2135.43,149.77],[2135.43,179.77],[2145.06,206.45],[2172.77,211.33],
      [2190.86,189.77],[2190.86,160],[2190.86,130],[2190.86,100],[2190.86,70],[2190.86,40],
      [2190.86,10],[2190.86,-20],[2190.86,-50],[2190.86,-80],[2208.95,-101.56],[2236.67,-96.67],
      [2246.29,-70.23],[2246.29,-40.23],[2246.29,-10.23],[2246.29,19.77],[2246.29,49.77],
      [2246.29,79.77],[2246.29,109.77],[2246.29,139.77],[2246.29,169.77],[2246.29,199.77],
      [2246.29,229.77],[2264.38,251.33],[2292.1,246.45],[2301.72,220],[2301.72,190],
      [2301.72,160],[2301.72,130],[2301.72,100],[2301.72,70],[2301.72,40],[2301.72,10],
      [2301.72,-20],[2301.72,-50],[2301.72,-80],[2301.72,-110],[2306.67,-138.47],[2324.99,-160.31],
      [2351.78,-170.06],[2381.38,-170.06],[2411.38,-170.06],[2441.38,-170.06],[2471.38,-170.06],
      [2501.38,-170.06],[2531.38,-170.06],[2561.38,-170.06],[2591.38,-170.06],[2621.38,-170.06],
      [2650.83,-168.39],[2675.52,-154.14],[2689.77,-129.45],[2691.44,-100.4],[2691.44,-70.4],
      [2691.44,-40.4],[2691.44,-10.4],[2691.44,19.6],[2691.44,49.6],[2691.44,79.6],
      [2691.44,109.6],[2692.37,136.24],[2700.5,154.48],[2706.01,173.69],[2706.01,200.34],
      [2706.01,230.26],[2706.01,260.18],[2706.01,290.11],[2706.01,320.03],[2706.01,349.95],
      [2706.01,379.88],[2706.01,409.8],[2706.01,439.72],[2706.01,469.65],[2706.01,499.57],
      [2706.01,529.49],[2706.01,559.41],[2701.06,587.86],[2682.73,609.7],[2655.94,619.45],
      [2626.75,619.45],[2597.35,619.45],[2567.95,619.45],[2538.55,619.45],[2509.15,619.45],
      [2479.75,619.45],[2450.35,619.45],[2433,614.8],[2416.4,607.93],[2394.63,607.14],
      [2365.27,607.14],[2335.91,607.14],[2306.55,607.14],[2277.2,607.14],[2247.84,607.14],
      [2218.48,607.14],[2189.13,607.14],[2159.77,607.14],[2130.41,607.14],[2103.62,597.39],
      [2085.3,575.55],[2080.35,547.48],[2080.35,517.98],[2080.35,488.48],[2080.35,458.98],
      [2080.35,429.48]
    ],
    // 近道：首尾落在主道中心线上，映射主道弧长推进检查点；更窄、带加速带但有急弯风险
    shortcuts: [
      {
        id: 'sc-hairpin', name: '发夹内切', width: 11,
        entryT: 0.0867, exitT: 0.1444,
        control: [
          [2080,74],[2082.7,67.5],[2087.7,62.5],[2094.2,59.8],[2101.3,59.8],
          [2111.3,59.8],[2121.3,59.8],[2127.8,62.5],[2132.8,67.5],[2135.5,74],[2135.5,81.1]
        ]
      },
      {
        id: 'sc-chicane', name: '东南斜切', width: 12,
        entryT: 0.7311, exitT: 0.86,
        control: [[2706,380],[2680,440],[2630,500],[2560,548],[2490,588],[2450,615]]
      }
    ]
  }
};
export const TRACK_CONTROL = TRACKS['xm-loop'].control;

/**
 * 增量赛道：贴地生成闭环路面、路缘、标线、护栏与起终点门，
 * 只向 world.root 追加一个 Group，不改地形、跑道、机场与任务判定。
 */
export class RaceTrack {
  constructor(world, trackId = 'xm-loop') {
    this.world = world;
    this.id = TRACKS[trackId] ? trackId : 'xm-loop';
    this.name = TRACKS[this.id].name;
    // 自由模式完成一圈后开放的右侧出口（起终点之后 12~78m）
    this.exitGap = { start: 12, end: 78, side: 1 };
    this.group = new THREE.Group();
    this.group.name = 'RaceTrackGroup';
    this.width = 20;
    this.points = [];
    this.totalLength = 0;
    this.checkpoints = [];
    this.boostPads = [];
    this.shortcuts = [];
    this.railGaps = [];
    this.built = false;
  }

  /** Catmull-Rom 闭环采样 → 按弧长等距重采样，保证检查点与贴图间距均匀 */
  _buildCenterline() {
    const ctrl = TRACKS[this.id].control.map(([x, z]) => new THREE.Vector2(x, z));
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
    // 紧凑发夹道按 9m 间距密采样，保证 R≈28m 的发夹平滑；高速环道保持 240 点
    const count = Math.max(240, Math.round(this.totalLength / 9));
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

  /** 将落在赛道 26m / 近道 18m 内的树木实例缩放到 0，避免树干穿透路面（不影响其他区域） */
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
        let clear = near.dist <= 26;
        if (!clear) {
          for (const sc of this.shortcuts) {
            const r = this._projectOpen(sc.points, pos.x, pos.z);
            if (r && r.dist <= 18) { clear = true; break; }
          }
        }
        if (!clear) continue;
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

  /** 开放折线最近点投影（近道使用，返回与主道一致的 lateral / s / heading 口径） */
  _projectOpen(pts, x, z) {
    let bestD2 = Infinity, bestIdx = 0, bestF = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const len2 = dx * dx + dz * dz || 1;
      const f = clamp(((x - a.x) * dx + (z - a.z) * dz) / len2, 0, 1);
      const px = a.x + dx * f, pz = a.z + dz * f;
      const d2 = (x - px) ** 2 + (z - pz) ** 2;
      if (d2 < bestD2) { bestD2 = d2; bestIdx = i; bestF = f; }
    }
    const a = pts[bestIdx], b = pts[bestIdx + 1];
    const s = a.s + (b.s - a.s) * bestF;
    const heading = a.heading + wrapPi(b.heading - a.heading) * bestF;
    const px = a.x + (b.x - a.x) * bestF, pz = a.z + (b.z - a.z) * bestF;
    const nx = Math.cos(heading), nz = -Math.sin(heading);
    return {
      dist: Math.sqrt(bestD2), lateral: (x - px) * nx + (z - pz) * nz,
      s, heading, idx: bestIdx, f: bestF, x: px, z: pz,
      y: a.y + (b.y - a.y) * bestF
    };
  }

  /** 候选护栏点是否落在任一近道通行带内：重叠处不立主道护栏，避免立柱挡住近道 */
  _railInShortcut(x, z, margin = 5.0) {
    for (const sc of this.shortcuts) {
      const r = this._projectOpen(sc.points, x, z);
      if (r && r.dist < sc.width / 2 + margin) return true;
    }
    return false;
  }

  /** 近道路面/护栏缺口表：主道在近道分出与汇入侧永久留出开口 */
  _railGap(s, side) {
    for (const g of this.railGaps) {
      if (g.side === side && s >= g.from && s <= g.to) return true;
    }
    return false;
  }

  /** 初始化近道中心线（开放 Catmull-Rom + 弧长等距重采样）与主道护栏缺口 */
  _initShortcuts() {
    this.shortcuts = [];
    this.railGaps = [{ from: this.exitGap.start, to: this.exitGap.end, side: this.exitGap.side }];
    const defs = TRACKS[this.id].shortcuts || [];
    const gh = (x, z) => this.world.groundHeight(x, z);
    for (const def of defs) {
      const ctrl = def.control.map(([x, z]) => new THREE.Vector2(x, z));
      const raw = [];
      const sub = 16, n = ctrl.length;
      for (let i = 0; i < n - 1; i++) {
        const p0 = ctrl[Math.max(0, i - 1)], p1 = ctrl[i],
          p2 = ctrl[i + 1], p3 = ctrl[Math.min(n - 1, i + 2)];
        for (let k = 0; k < sub; k++) {
          const t = k / sub, t2 = t * t, t3 = t2 * t;
          raw.push(new THREE.Vector2(
            0.5 * ((2 * p1.x) + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
            0.5 * ((2 * p1.y) + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3)
          ));
        }
      }
      raw.push(ctrl[n - 1]);
      const cum = [0];
      for (let i = 1; i < raw.length; i++) cum.push(cum[i - 1] + raw[i - 1].distanceTo(raw[i]));
      const totalLength = cum[raw.length - 1];
      const count = Math.max(24, Math.round(totalLength / 4));
      const pts = [];
      let j = 0;
      for (let i = 0; i < count; i++) {
        const target = i / (count - 1) * totalLength;
        while (j < raw.length - 2 && cum[j + 1] < target) j++;
        const f = (target - cum[j]) / Math.max(1e-6, cum[j + 1] - cum[j]);
        const a = raw[j], b = raw[j + 1];
        pts.push({ x: a.x + (b.x - a.x) * f, z: a.y + (b.y - a.y) * f, s: target });
      }
      for (let i = 0; i < count; i++) {
        const prev = pts[Math.max(0, i - 1)], next = pts[Math.min(count - 1, i + 1)];
        const tx = next.x - prev.x, tz = next.z - prev.z;
        pts[i].y = gh(pts[i].x, pts[i].z);
        pts[i].heading = Math.atan2(-tx, -tz);
      }
      const entryS = def.entryT * this.totalLength, exitS = def.exitT * this.totalLength;
      const entry = this.sample(def.entryT), exit = this.sample(def.exitT);
      const entrySide = Math.sign((pts[6].x - entry.x) * Math.cos(entry.heading) +
        (pts[6].z - entry.z) * -Math.sin(entry.heading)) || 1;
      const exitSide = Math.sign((pts[count - 7].x - exit.x) * Math.cos(exit.heading) +
        (pts[count - 7].z - exit.z) * -Math.sin(exit.heading)) || 1;
      const sc = {
        ...def, points: pts, totalLength, entryS, exitS, entrySide, exitSide,
        boostPad: pts[Math.floor(count / 2)]
      };
      this.shortcuts.push(sc);
      this.railGaps.push({ from: entryS - 28, to: entryS + 28, side: entrySide });
      this.railGaps.push({ from: exitS - 28, to: exitS + 28, side: exitSide });
    }
  }

  /** 近道几何：窄沥青 + 橙金路缘 + 虚线 + 橙色护栏 + 入口箭头（合并几何控制绘制开销） */
  _buildShortcuts() {
    if (!this.shortcuts.length) return;
    const pos = [], col = [], idx = [];
    const railPos = [], railIdx = [];
    const asphalt = new THREE.Color('#343b42'), curbA = new THREE.Color('#ff9f43'), curbB = new THREE.Color('#ffe08a');
    const pushQuad = (a, b, c, d, color) => {
      const base = pos.length / 3;
      for (const v of [a, b, c, d]) { pos.push(v[0], v[1], v[2]); col.push(color.r, color.g, color.b); }
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    };
    const pushRail = (a, b, c, d) => {
      const base = railPos.length / 3;
      for (const v of [a, b, c, d]) railPos.push(v[0], v[1], v[2]);
      railIdx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    };
    const postGeo = new THREE.BoxGeometry(0.24, 1.2, 0.24);
    const postMat = new THREE.MeshStandardMaterial({ color: '#ffb35c', roughness: 0.6 });
    const railMat = new THREE.MeshStandardMaterial({ color: '#ff9f43', roughness: 0.55, side: THREE.DoubleSide });
    const postMatrices = [];
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(1, 1, 1);
    const up = new THREE.Vector3(0, 1, 0);

    for (const sc of this.shortcuts) {
      const pts = sc.points, n = pts.length, half = sc.width / 2, curb = 1.0;
      const lift = 0.18;
      for (let i = 0; i < n - 1; i++) {
        const p = pts[i], qp = pts[i + 1];
        const nx = Math.cos(p.heading), nz = -Math.sin(p.heading);
        const qnx = Math.cos(qp.heading), qnz = -Math.sin(qp.heading);
        const pL = [p.x - nx * half, p.y + lift, p.z - nz * half];
        const pR = [p.x + nx * half, p.y + lift, p.z + nz * half];
        const qL = [qp.x - qnx * half, qp.y + lift, qp.z - qnz * half];
        const qR = [qp.x + qnx * half, qp.y + lift, qp.z + qnz * half];
        pushQuad(pL, pR, qR, qL, asphalt);
        const cCol = (i % 4 < 2) ? curbA : curbB;
        pushQuad([p.x - nx * (half + curb), p.y + lift + 0.02, p.z - nz * (half + curb)], pL, qL,
          [qp.x - qnx * (half + curb), qp.y + lift + 0.02, qp.z - qnz * (half + curb)], cCol);
        pushQuad(pR, [p.x + nx * (half + curb), p.y + lift + 0.02, p.z + nz * (half + curb)],
          [qp.x + qnx * (half + curb), qp.y + lift + 0.02, qp.z + qnz * (half + curb)], qR, cCol);
        // 中心虚线
        if (i % 3 === 0) {
          const fx = -Math.sin(p.heading), fz = -Math.cos(p.heading);
          const w = 0.24, len = 2.2;
          pushQuad(
            [p.x - nx * w - fx * len, p.y + 0.22, p.z - nz * w - fz * len],
            [p.x + nx * w - fx * len, p.y + 0.22, p.z + nz * w - fz * len],
            [p.x + nx * w + fx * len, p.y + 0.22, p.z + nz * w + fz * len],
            [p.x - nx * w + fx * len, p.y + 0.22, p.z - nz * w + fz * len],
            curbB
          );
        }
        // 护栏：首尾 22m 留开口与主道无缝连通；落在主道路面内的段不重复立栏
        // 护栏外移至 half+4.0，与碰撞边界 half+2.0 + 车身半宽 1.8m 对齐，避免擦栏时车身穿模
        if (p.s >= 22 && p.s <= sc.totalLength - 22) {
          for (const side of [-1, 1]) {
            const x = p.x + nx * (half + 4.0) * side, z = p.z + nz * (half + 4.0) * side;
            const qx = qp.x + qnx * (half + 4.0) * side, qz = qp.z + qnz * (half + 4.0) * side;
            const main = this.nearestMain(x, z);
            if (!main.shortcut && main.dist < this.width / 2 + 5.0) continue;
            const a = [x, p.y + 0.85, z], b = [x, p.y + 1.18, z];
            const c = [qx, qp.y + 1.18, qz], d = [qx, qp.y + 0.85, qz];
            pushRail(a, b, c, d);
            if (i % 2 === 0) {
              m.compose(new THREE.Vector3(x, p.y + 0.65, z), q.setFromAxisAngle(up, p.heading), s);
              postMatrices.push(m.clone());
            }
          }
        }
      }
      // 入口青绿色发光箭头：引导玩家识别近道
      const mark = pts[Math.min(4, n - 1)];
      const fx = -Math.sin(mark.heading), fz = -Math.cos(mark.heading);
      const nx = Math.cos(mark.heading), nz = -Math.sin(mark.heading);
      const gGeo = new THREE.BufferGeometry();
      const tip = [mark.x + fx * 5.5, mark.y + 0.26, mark.z + fz * 5.5];
      const l = [mark.x - fx * 3 - nx * 3.2, mark.y + 0.26, mark.z - fz * 3 - nz * 3.2];
      const r = [mark.x - fx * 3 + nx * 3.2, mark.y + 0.26, mark.z - fz * 3 + nz * 3.2];
      gGeo.setAttribute('position', new THREE.Float32BufferAttribute([...tip, ...l, ...r], 3));
      gGeo.setIndex([0, 1, 2]);
      gGeo.computeVertexNormals();
      const arrow = new THREE.Mesh(gGeo, new THREE.MeshBasicMaterial({
        color: '#4ef2a8', transparent: true, opacity: 0.85, side: THREE.DoubleSide, toneMapped: false
      }));
      arrow.name = `race-shortcut-sign-${sc.id}`;
      this.group.add(arrow);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const road = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.92, metalness: 0.02, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2
    }));
    road.receiveShadow = true;
    road.name = 'race-shortcut-road';
    this.group.add(road);

    const rGeo = new THREE.BufferGeometry();
    rGeo.setAttribute('position', new THREE.Float32BufferAttribute(railPos, 3));
    rGeo.setIndex(railIdx);
    rGeo.computeVertexNormals();
    const rail = new THREE.Mesh(rGeo, railMat);
    rail.name = 'race-shortcut-rails';
    this.group.add(rail);
    const posts = new THREE.InstancedMesh(postGeo, postMat, postMatrices.length);
    postMatrices.forEach((pm, i) => posts.setMatrixAt(i, pm));
    posts.instanceMatrix.needsUpdate = true;
    posts.name = 'race-shortcut-posts';
    this.group.add(posts);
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
    // 右侧起终点后预留自由模式出口缺口，只在完成一圈后开放（计时赛仍由碰撞约束挡住）
    const postGeo = new THREE.BoxGeometry(0.28, 1.35, 0.28);
    const postMat = new THREE.MeshStandardMaterial({ color: '#e9eef4', roughness: 0.6 });
    const barMat = new THREE.MeshStandardMaterial({ color: '#f2f5f8', roughness: 0.55, side: THREE.DoubleSide });
    const postCount = Math.floor(n / 2) * 2;
    const posts = new THREE.InstancedMesh(postGeo, postMat, postCount);
    const barPos = [], barIdx = [];
    const exitGate = new THREE.Group();
    exitGate.name = 'race-exit-gate';
    let pi = 0;
    const half = this.width / 2 + 3.1;
    const quat = new THREE.Quaternion();
    for (let i = 0; i < n; i += 2) {
      const p = pts[i], p2 = pts[(i + 2) % n];
        const nx = Math.cos(p.heading), nz = -Math.sin(p.heading);
        const qnx = Math.cos(p2.heading), qnz = -Math.sin(p2.heading);
        for (const side of [-1, 1]) {
          const isExit = side === this.exitGap.side && p.s >= this.exitGap.start && p.s <= this.exitGap.end;
          const x = p.x + nx * half * side, z = p.z + nz * half * side;
          const qx = p2.x + qnx * half * side, qz = p2.z + qnz * half * side;
          // 横梁带（高 0.35m，位于 0.9~1.25m）
          const a = [x, p.y + 0.90, z], b = [x, p.y + 1.25, z];
          const c = [qx, p2.y + 1.25, qz];
          const d = [qx, p2.y + 0.90, qz];
        if (isExit) {
          // 出口栏默认闭合，自由模式跑完一圈后收起，视觉与碰撞保持一致
          const post = new THREE.Mesh(postGeo, postMat);
          post.position.set(x, p.y + 0.72, z);
          exitGate.add(post);
          const gGeo = new THREE.BufferGeometry();
          gGeo.setAttribute('position', new THREE.Float32BufferAttribute([...a, ...b, ...c, ...d], 3));
          gGeo.setIndex([0, 1, 2, 0, 2, 3]);
          gGeo.computeVertexNormals();
          exitGate.add(new THREE.Mesh(gGeo, barMat));
          continue;
        }
        // 近道分出 / 汇入口永久留缺口；几何重叠处同样不立护栏，防止立柱/横梁挡住近道
        if (this._railGap(p.s, side) ||
            this._railInShortcut(x, z) || this._railInShortcut(qx, qz) ||
            this._railInShortcut((x + qx) / 2, (z + qz) / 2)) continue;
        m.compose(new THREE.Vector3(x, p.y + 0.72, z), quat.setFromAxisAngle(new THREE.Vector3(0, 1, 0), p.heading), s);
        if (pi < postCount) posts.setMatrixAt(pi++, m);
        const base = barPos.length / 3;
        for (const v of [a, b, c, d]) barPos.push(v[0], v[1], v[2]);
        barIdx.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    }
    this.exitGate = exitGate;
    this.group.add(exitGate);
    posts.count = pi;
    posts.instanceMatrix.needsUpdate = true;
    posts.name = 'race-posts';
    this.group.add(posts);
    const barGeo = new THREE.BufferGeometry();
    barGeo.setAttribute('position', new THREE.Float32BufferAttribute(barPos, 3));
    barGeo.setIndex(barIdx);
    barGeo.computeVertexNormals();
    const bar = new THREE.Mesh(barGeo, barMat);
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

  /** 自由模式出口标识：一圈完成后点亮，引导玩家从终点右侧驶出赛道 */
  _buildExitSign() {
    const mid = (this.exitGap.start + this.exitGap.end) / 2;
    const p = this.sample(mid / this.totalLength);
    const nx = Math.cos(p.heading), nz = -Math.sin(p.heading);
    const g = new THREE.Group();
    g.name = 'race-exit-sign';
    const mat = new THREE.MeshBasicMaterial({ color: '#4ef2a8', transparent: true, opacity: 0.9, side: THREE.DoubleSide, toneMapped: false });
    for (const s of [this.exitGap.start, this.exitGap.end]) {
      const q = this.sample(s / this.totalLength);
      const qnx = Math.cos(q.heading), qnz = -Math.sin(q.heading);
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 3.2, 6), mat);
      pole.position.set(q.x + qnx * (this.width / 2 + 3.1), q.y + 1.6, q.z + qnz * (this.width / 2 + 3.1));
      g.add(pole);
    }
    const arrow = new THREE.Mesh(new THREE.ConeGeometry(2.4, 6, 3).rotateZ(-Math.PI / 2), mat);
    arrow.position.set(p.x + nx * (this.width / 2 + 10), p.y + 0.4, p.z + nz * (this.width / 2 + 10));
    arrow.rotation.y = p.heading - Math.PI / 2;
    g.add(arrow);
    g.visible = false;
    this.exitSign = g;
    this.group.add(g);
  }

  /** 赛道加速带：4 处发光箭头贴片，合并为 1 draw call */
  _buildBoostPads() {
    const pos = [], col = [], idx = [];
    const c1 = new THREE.Color('#38d6ff'), c2 = new THREE.Color('#ffe07a');
    for (const pad of this.boostPads) {
      const nx = Math.cos(pad.heading), nz = -Math.sin(pad.heading);
      const fx = -Math.sin(pad.heading), fz = -Math.cos(pad.heading);
      for (let k = 0; k < 3; k++) {
        const back = 6 - k * 5;
        const cx = pad.x - fx * back, cz = pad.z - fz * back;
        const w = 4.6 - k * 0.5, tip = 3.2;
        const A = [cx - nx * w, pad.y + 0.24, cz - nz * w];
        const B = [cx + nx * w, pad.y + 0.24, cz + nz * w];
        const C = [cx + fx * tip, pad.y + 0.24, cz + fz * tip];
        const base = pos.length / 3;
        for (const v of [A, B, C]) { pos.push(v[0], v[1], v[2]); col.push(c1.r, c1.g, c1.b); }
        idx.push(base, base + 1, base + 2);
        const base2 = pos.length / 3;
        const D = [cx - nx * w * 0.45, pad.y + 0.25, cz - nz * w * 0.45];
        const E = [cx + nx * w * 0.45, pad.y + 0.25, cz + nz * w * 0.45];
        const F = [cx + fx * tip * 0.55, pad.y + 0.25, cz + fz * tip * 0.55];
        for (const v of [D, E, F]) { pos.push(v[0], v[1], v[2]); col.push(c2.r, c2.g, c2.b); }
        idx.push(base2, base2 + 1, base2 + 2);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setIndex(idx);
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: 0.78,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -8, toneMapped: false
    }));
    mesh.name = 'race-boost-pads';
    this.group.add(mesh);
  }

  build() {
    if (this.built) return this.group;
    this._buildCenterline();
    this._initShortcuts();
    this._clearTrees();
    this._buildRoad();
    this._buildShortcuts();
    this._buildMarkings();
    this._buildStartGate();
    this._buildExitSign();
    this.boostPads = [0.14, 0.38, 0.63, 0.86].map(t => ({ t, s: t * this.totalLength, ...this.sample(t), cd: 0, main: true }));
    for (const sc of this.shortcuts) {
      const p = sc.boostPad;
      this.boostPads.push({ ...p, s: sc.entryS + (p.s / sc.totalLength) * (sc.exitS - sc.entryS), cd: 0, main: false, shortcut: sc.id });
    }
    this._buildBoostPads();
    const cpCount = 12;
    this.checkpoints = Array.from({ length: cpCount }, (_, i) => ({
      index: i, t: i / cpCount, s: i / cpCount * this.totalLength, ...this.sample(i / cpCount)
    }));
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

  /** 仅主道最近投影：返回横向距离、弧长、左右符号与切线朝向（用于护栏并集与复位） */
  nearestMain(x, z, hint = -1) {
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
    const main = {
      dist: Math.sqrt(bestD2), lateral, idx: bestIdx,
      s: (bestIdx + bestF) / n * this.totalLength,
      heading: a.heading + wrapPi(b.heading - a.heading) * bestF,
      x: px, z: pz, y: a.y + (b.y - a.y) * bestF,
      width: this.width, shortcut: null, scS: 0
    };
    return main;
  }

  /** 最近赛道投影：近道在分叉/汇合区优先，映射回主道弧长供检查点/名次/计时使用 */
  nearestOnTrack(x, z, hint = -1) {
    const main = this.nearestMain(x, z, hint);
    let scBest = null;
    for (const sc of this.shortcuts) {
      const r = this._projectOpen(sc.points, x, z);
      if (!r || r.dist >= sc.width / 2 + 12 || r.dist >= main.dist + 3) continue;
      if (scBest && r.dist >= scBest.dist) continue;
      scBest = {
        ...r, idx: main.idx,
        s: sc.entryS + (r.s / sc.totalLength) * (sc.exitS - sc.entryS),
        width: sc.width, shortcut: sc.id, scS: r.s
      };
    }
    return scBest || main;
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
const RACE_RECORD_KEY = 'xiaomao-race-records-v1';
const recordKey = (trackId) => trackId === 'xm-hairpin' ? `${RACE_RECORD_KEY}-hairpin` : RACE_RECORD_KEY;
function loadRaceRecords(trackId) {
  try { return JSON.parse(localStorage.getItem(recordKey(trackId)) || '{}') || {}; } catch (_) { return {}; }
}
function saveRaceRecords(rec, trackId) {
  try { localStorage.setItem(recordKey(trackId), JSON.stringify(rec)); } catch (_) {}
}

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
    this.mode = 'free';
    this.lap = 1;
    this.totalLaps = 3;
    this.cpIndex = 0;
    this.prevS = 0;
    this.lapStart = 0;
    this.lapTimes = [];
    this.bestLap = Infinity;
    this.nitro = 0;
    this.nitroTier = 0;
    this.nitroTimer = 0;
    this.nitroCount = 0;
    this.driftScore = 0;
    this.driftTime = 0;
    this.drifting = false;
    this.finished = false;
    this.position = 1;
    this.racers = 1;
    this.offTrackWarn = 0;
    this.startS = 0;
    this.freeExitOpen = false;
    this.freeRoam = false;
    this.padBoostTimer = 0;
    this.wallCooldown = 0;
    this.carCooldown = 0;
    this.carHitCount = 0;
    this._wasDrifting = false;
    this.ai = [];
    this.ghostMesh = null;
    this.ghostData = null;
    this.ghostSamples = [];
    this.ghostTick = 0;
    this._initFx();
  }

  /** 固定对象池：轮胎白烟 / 胎痕 / 氮气尾焰，不每帧新建材质与几何 */
  _initFx() {
    const smokeGeo = new THREE.SphereGeometry(0.42, 6, 5);
    const smokeMat = new THREE.MeshBasicMaterial({ color: '#e6eaee', transparent: true, opacity: 0.45, depthWrite: false });
    const skidGeo = new THREE.PlaneGeometry(0.45, 1.7).rotateX(-Math.PI / 2);
    const skidMat = new THREE.MeshBasicMaterial({ color: '#171a1f', transparent: true, opacity: 0.42, depthWrite: false });
    // 锥体尖端由 +Y 转到 +Z，再随 yaw 指向车尾后方，形成水平喷射尾焰
    const flameGeo = new THREE.ConeGeometry(0.32, 1.5, 6).rotateX(Math.PI / 2).scale(1, 0.75, 1);
    const flameMat = new THREE.MeshBasicMaterial({ color: '#ffae3c', transparent: true, opacity: 0.82, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    const sparkGeo = new THREE.SphereGeometry(0.12, 5, 4);
    const sparkMat = new THREE.MeshBasicMaterial({ color: '#ffe07a', transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    const makePool = (geo, mat, count) => {
      const list = [];
      for (let i = 0; i < count; i++) {
        const mesh = new THREE.Mesh(geo, mat);
        mesh.visible = false;
        this.scene.add(mesh);
        list.push({ mesh, age: 0, life: 0 });
      }
      return { list, cursor: 0 };
    };
    this.fx = {
      smoke: makePool(smokeGeo, smokeMat, 60),
      skid: makePool(skidGeo, skidMat, 120),
      flame: makePool(flameGeo, flameMat, 30),
      spark: makePool(sparkGeo, sparkMat, 40),
      smokeTick: 0, skidTick: 0, flameTick: 0, sparkTick: 0
    };
  }

  _spawnFx(pool, pos, life, yaw = 0, scale = 1) {
    const item = pool.list[pool.cursor++ % pool.list.length];
    item.mesh.position.copy(pos);
    item.mesh.rotation.set(0, yaw, 0);
    item.mesh.scale.setScalar(scale);
    item.mesh.visible = true;
    item.age = 0;
    item.life = life;
  }

  _updateFx(dt) {
    const gh = (x, z) => this.world.groundHeight(x, z);
    for (const key of ['smoke', 'skid', 'flame', 'spark']) {
      const pool = this.fx[key];
      for (const it of pool.list) {
        if (!it.mesh.visible) continue;
        it.age += dt;
        if (it.age >= it.life) { it.mesh.visible = false; continue; }
        if (key === 'smoke') {
          it.mesh.position.y += dt * 1.3;
          it.mesh.scale.multiplyScalar(1 + dt * 1.2);
        } else if (key === 'spark') {
          it.mesh.position.y += dt * 1.8;
          it.mesh.scale.multiplyScalar(Math.max(0.2, 1 - dt * 2.2));
        }
      }
    }
    if (!this.active || !this.car) return;
    const p = this.car.position, nx = Math.cos(this.yaw), nz = -Math.sin(this.yaw);
    const rearX = p.x + Math.sin(this.yaw) * 2.2, rearZ = p.z + Math.cos(this.yaw) * 2.2;
    const slipAbs = Math.abs(this.slip || 0);
    this.fx.smokeTick += dt;
    this.fx.skidTick += dt;
    this.fx.flameTick += dt;
    this.fx.sparkTick += dt;
    if (this.drifting && this.fx.smokeTick >= Math.max(0.028, 0.055 - slipAbs * 0.03)) {
      this.fx.smokeTick = 0;
      for (const s of [-1, 1]) {
        this._spawnFx(this.fx.smoke, new THREE.Vector3(rearX + nx * s * 1.1, p.y + 0.45, rearZ + nz * s * 1.1), 0.55, 0, 0.8 + slipAbs * 0.5);
      }
    }
    if (this.drifting && this.fx.skidTick >= Math.max(0.024, 0.045 - slipAbs * 0.025)) {
      this.fx.skidTick = 0;
      for (const s of [-1, 1]) {
        const x = rearX + nx * s * 1.1, z = rearZ + nz * s * 1.1;
        this._spawnFx(this.fx.skid, new THREE.Vector3(x, gh(x, z) + 0.19, z), 5.5, this.velYaw, 1);
      }
    }
    if (this.drifting && slipAbs > 0.35 && this.fx.sparkTick >= 0.035) {
      this.fx.sparkTick = 0;
      const s = Math.random() < 0.5 ? -1 : 1;
      this._spawnFx(this.fx.spark, new THREE.Vector3(rearX + nx * s * 1.1, gh(rearX, rearZ) + 0.28, rearZ + nz * s * 1.1), 0.32, 0, 0.8 + slipAbs * 0.8);
    }
    if ((this.nitroTimer > 0 || this.miniBoostTimer > 0) && this.fx.flameTick >= 0.03) {
      this.fx.flameTick = 0;
      const big = this.miniBoostTimer > 0 ? 1.35 : 1;
      for (const s of [-1, 1]) {
        const x = rearX + nx * s * 0.75, z = rearZ + nz * s * 0.75;
        this._spawnFx(this.fx.flame, new THREE.Vector3(x, p.y + 0.85, z), 0.22, this.yaw, big * (0.9 + Math.random() * 0.4));
      }
    }
  }

  /* ---------- M3：AI 对手 / 幽灵车 / 加速带 / 名次 ---------- */
  /** unwrapped：相对玩家起跑线的累计推进距离（负值=起跑线后方），名次与 AI 进度共用同一标尺 */
  _initAi() {
    this._disposeAi();
    if (this.mode !== 'time-trial') return;
    AI_DEFS.forEach((def, i) => {
      const mesh = buildKartMesh(def);
      mesh.name = `RaceAI-${def.name}`;
      this.scene.add(mesh);
      this.ai.push({
        ...def, mesh, unwrapped: -((i + 1) * 13), s: 0,
        lap: 1, totalTime: 0, finishTime: Infinity, padBoost: 0, speed: 0,
        laneOffset: 0, hitSlow: 0, avoidSlow: 0
      });
    });
    this._updateAi(0); // 起跑即刻摆放到发车位，避免首帧堆在原点
  }

  _disposeAi() {
    for (const a of this.ai) a.mesh?.parent?.remove(a.mesh);
    this.ai = [];
  }

  _initGhost() {
    this._disposeGhost();
    if (this.mode !== 'time-trial') return;
    const rec = loadRaceRecords(this.track?.id);
    if (!Array.isArray(rec.ghost) || rec.ghost.length < 4) return;
    this.ghostData = rec.ghost;
    const mesh = buildKartMesh({ color: '#9de8ff', cabin: '#dff7ff', kartStyle: 'neon' });
    mesh.traverse(o => {
      if (o.isMesh && o.material) {
        o.material = o.material.clone();
        o.material.transparent = true; o.material.opacity = 0.26; o.material.depthWrite = false;
      }
    });
    mesh.name = 'RaceGhost';
    this.scene.add(mesh);
    this.ghostMesh = mesh;
  }

  _disposeGhost() {
    if (this.ghostMesh) this.ghostMesh.parent?.remove(this.ghostMesh);
    this.ghostMesh = null;
    this.ghostData = null;
  }

  _updateGhost() {
    if (!this.ghostMesh || !this.ghostData) return;
    const t = this.elapsed - this.lapStart, data = this.ghostData;
    if (t > data[data.length - 1][0] + 0.5) { this.ghostMesh.visible = false; return; }
    this.ghostMesh.visible = true;
    let lo = 0, hi = data.length - 1;
    while (lo < hi - 1) { const mid = (lo + hi) >> 1; if (data[mid][0] <= t) lo = mid; else hi = mid; }
    const a = data[lo], b = data[hi];
    const k = clamp((t - a[0]) / Math.max(1e-4, b[0] - a[0]), 0, 1);
    this.ghostMesh.position.set(
      a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k, a[3] + (b[3] - a[3]) * k
    );
    this.ghostMesh.rotation.y = a[4] + wrapPi(b[4] - a[4]) * k;
  }

  _recordGhost(dt) {
    if (this.mode !== 'time-trial' || !this.car) return;
    this.ghostTick += dt;
    if (this.ghostTick < 0.25) return;
    this.ghostTick = 0;
    const p = this.car.position;
    this.ghostSamples.push([
      +(this.elapsed - this.lapStart).toFixed(2), +p.x.toFixed(1), +p.y.toFixed(1),
      +p.z.toFixed(1), +this.yaw.toFixed(3)
    ]);
  }

  /** 将 AI 摆回赛道样条：lane + laneOffset 为横向偏移，避免被顶出护栏 */
  _placeAi(a) {
    const L = this.track.totalLength;
    a.s = ((this.startS + a.unwrapped) % L + L) % L;
    const q = this.track.sample(a.s / L);
    const nx = Math.cos(q.heading), nz = -Math.sin(q.heading);
    const lane = clamp(a.lane + a.laneOffset, -7.8, 7.8);
    a.mesh.position.set(q.x + nx * lane, q.y + 0.16, q.z + nz * lane);
    a.mesh.rotation.y = q.heading + Math.sin(a.unwrapped * 0.02) * 0.03;
  }

  _updateAi(dt) {
    if (!this.ai.length) return;
    const L = this.track.totalLength, cfg = this.config || RACE_CARS[0];
    // 临时避让偏移与减速自然衰减，AI 会缓慢回到自己的基准走线
    for (const a of this.ai) {
      a.laneOffset *= Math.max(0, 1 - dt * 1.4);
      a.hitSlow = Math.max(0, (a.hitSlow || 0) - dt);
      a.avoidSlow = Math.max(0, (a.avoidSlow || 0) - dt);
      a.padBoost = Math.max(0, a.padBoost - dt);
    }
    // AI 之间软避让：后车微调车道并短暂降速，不硬碰以免顶死
    for (let i = 0; i < this.ai.length; i++) {
      for (let j = i + 1; j < this.ai.length; j++) {
        const a = this.ai[i], b = this.ai[j];
        if (a.finishTime < Infinity || b.finishTime < Infinity) continue;
        if (Math.abs(a.unwrapped - b.unwrapped) > 9) continue;
        if (Math.abs((a.lane + a.laneOffset) - (b.lane + b.laneOffset)) > 3.4) continue;
        const back = a.unwrapped < b.unwrapped ? a : b;
        const front = back === a ? b : a;
        const side = (back.lane + back.laneOffset) >= (front.lane + front.laneOffset) ? 1 : -1;
        back.laneOffset = clamp(back.laneOffset + side * 2.2 * Math.min(1, dt * 10), -4.5, 4.5);
        back.avoidSlow = 0.55;
      }
    }
    for (const a of this.ai) {
      if (a.finishTime < Infinity) continue;
      const s0 = ((this.startS + a.unwrapped) % L + L) % L;
      const t = s0 / L;
      const p = this.track.sample(t), ahead = this.track.sample((t + 36 / L) % 1);
      const curve = Math.abs(wrapPi(ahead.heading - p.heading));
      const speed = (cfg.maxSpeed || 70) * a.speedFactor *
        (1 - clamp(curve / 0.75, 0, 0.30)) *
        (a.padBoost > 0 ? 1.22 : 1) *
        (a.hitSlow > 0 ? 0.72 : 1) *
        (a.avoidSlow > 0 ? 0.85 : 1);
      a.speed = speed;
      a.unwrapped += speed * dt;
      a.totalTime += dt;
      a.lap = clamp(Math.floor(a.unwrapped / L) + 1, 1, this.totalLaps);
      if (a.unwrapped >= this.totalLaps * L) {
        a.finishTime = a.totalTime;
        a.mesh.visible = false;
        continue;
      }
      this._placeAi(a);
      if (a.padBoost <= 0) {
        for (const pad of this.track.boostPads) {
          if (pad.main === false) continue; // AI 只走主道，不吃近道加速带
          if (Math.hypot(a.mesh.position.x - pad.x, a.mesh.position.z - pad.z) < 10) {
            a.padBoost = 1.0; break;
          }
        }
      }
    }
  }

  /** 玩家 ↔ AI 软碰撞：沿连心线分离、双方减速让位、冒火花提示，再由护栏兜底 */
  _collideCars(dt) {
    if (!this.car || !this.ai.length) return false;
    this.carCooldown = Math.max(0, this.carCooldown - dt);
    const p = this.car.position, minDist = 3.6;
    let hit = false;
    for (const a of this.ai) {
      if (a.finishTime < Infinity || !a.mesh.visible) continue;
      let dx = p.x - a.mesh.position.x, dz = p.z - a.mesh.position.z;
      let d = Math.hypot(dx, dz);
      if (d >= minDist) continue;
      hit = true;
      if (d < 0.001) { dx = 1; dz = 0; d = 1; }
      const ux = dx / d, uz = dz / d, overlap = minDist - d;
      // 玩家退开 60%，AI 让出横向车道并略微回退一点进度
      p.x += ux * overlap * 0.6;
      p.z += uz * overlap * 0.6;
      p.y = this.world.groundHeight(p.x, p.z) + 0.16;
      const q = this.track.sample(a.s / this.track.totalLength);
      const nx = Math.cos(q.heading), nz = -Math.sin(q.heading);
      a.laneOffset = clamp(a.laneOffset - (ux * nx + uz * nz) * overlap * 0.9, -4.5, 4.5);
      a.unwrapped -= overlap * 0.35;
      a.hitSlow = 0.4;
      this._placeAi(a);
      if (this.carCooldown <= 0) {
        this.carCooldown = 0.6;
        this.carHitCount++;
        this.speed *= 0.72;
        this.slip *= 0.4;
        this.onEvent?.('tip', { text: `💥 碰到 ${a.name}，已减速让位`, ms: 1100 });
        const spark = new THREE.Vector3((p.x + a.mesh.position.x) / 2, p.y + 0.7, (p.z + a.mesh.position.z) / 2);
        for (let k = 0; k < 4; k++) this._spawnFx(this.fx.flame, spark, 0.28, this.yaw, 0.5);
      }
    }
    return hit;
  }

  /**
   * 护栏碰撞：主道 + 近道取「可通行区域并集」，避免分叉/汇合处两套投影互相弹车。
   * 越界时只沿法向推回超出量并顺墙滑行：不瞬移、不强行回正朝向、不每帧叠乘减速，
   * 彻底消除近道擦栏时像「自动复位」一样的顿挫感。
   */
  _collideWalls(near, dt) {
    // 自由模式跑完一圈后，从终点右侧缺口驶出即进入开放世界，不再受赛道约束
    if (this.mode === 'free' && this.freeRoam) return;
    this.wallCooldown = Math.max(0, (this.wallCooldown || 0) - dt);
    const p = this.car.position;
    const main = this.track.nearestMain
      ? this.track.nearestMain(p.x, p.z, this.trackHint)
      : this.track.nearestOnTrack(p.x, p.z, this.trackHint);
    if (this.mode === 'free' && this.freeExitOpen) {
      const gap = this.track.exitGap;
      if (main.s >= gap.start - 8 && main.s <= gap.end + 8 && (main.lateral || 0) > 0) {
        if (main.dist > this.track.width / 2 + 8) {
          this.freeRoam = true;
          this.onEvent?.('tip', { text: '🌍 已进入自由世界！可自由探索，返回机库可结束', ms: 3200 });
          this.onEvent?.('freeRoam', {});
        }
        return;
      }
    }
    const candidates = [{
      x: main.x, z: main.z, heading: main.heading, limit: this.track.width / 2 + 2.0
    }];
    for (const sc of this.track.shortcuts || []) {
      const r = this.track._projectOpen(sc.points, p.x, p.z);
      if (!r || r.dist > sc.width / 2 + 14) continue;
      candidates.push({ x: r.x, z: r.z, heading: r.heading, limit: sc.width / 2 + 2.0 });
    }
    // 用真实欧氏距离判定越界：近道端点外自然按圆形收口，不会把主道上的车误拉回近道端点
    let best = null, bestExcess = Infinity, bestLat = 0;
    for (const c of candidates) {
      const nx = Math.cos(c.heading), nz = -Math.sin(c.heading);
      const lat = (p.x - c.x) * nx + (p.z - c.z) * nz;
      const excess = Math.hypot(p.x - c.x, p.z - c.z) - c.limit;
      if (excess < bestExcess) { bestExcess = excess; best = c; bestLat = lat; }
    }
    if (!best || bestExcess <= 0) return;
    const sign = Math.sign(bestLat) || 1, nx = Math.cos(best.heading), nz = -Math.sin(best.heading);
    // 只推回越界量，保留沿墙切向位移，绝不把车瞬移钉到固定半径
    p.x -= nx * sign * bestExcess;
    p.z -= nz * sign * bestExcess;
    p.y = this.world.groundHeight(p.x, p.z) + 0.16;
    near.dist = Math.hypot(p.x - best.x, p.z - best.z);
    // 顺墙轻推朝向（每次仅 3%，且按与当前朝向最接近的切线方向，不会掉头）
    const tangent = Math.abs(wrapPi(this.yaw - best.heading)) < Math.PI / 2 ? best.heading : best.heading + Math.PI;
    this.yaw = tangent + wrapPi(this.yaw - tangent) * 0.97;
    this.velYaw = wrapPi(this.yaw + this.slip);
    this.car.rotation.y = this.yaw;
    const vx = -Math.sin(this.velYaw) * this.speed, vz = -Math.cos(this.velYaw) * this.speed;
    const vn = (vx * nx + vz * nz) * sign; // >0 表示正朝护栏外冲
    const severe = bestExcess > 4; // 被顶飞/瞬移到路面外时的兜底，与轻微擦栏区分
    if (this.wallCooldown <= 0 && (severe || vn > 0.5)) {
      const impact = Math.min(1, Math.max(0, vn) / Math.max(1, Math.abs(this.speed)));
      this.speed *= severe ? 0.55 : (1 - 0.30 * impact); // 擦栏几乎不掉速，正撞最多损失 30%
      this.slip *= 0.4;
      this.wallCooldown = 0.9;
      this.onEvent?.('tip', { text: severe ? '🛡 撞到护栏，已减速回正' : '🛡 擦到护栏，已顺墙减速', ms: 900 });
      for (const s of [-1, 1]) {
        this._spawnFx(this.fx.smoke, new THREE.Vector3(p.x + nx * s, p.y + 0.6, p.z + nz * s), 0.45, 0, 0.9);
      }
    }
  }

  /** 一键复位：把赛车放回最近所在路面（主道或近道）中心并回正朝向，清除速度/漂移/氮气状态 */
  resetToTrack() {
    if (!this.active || !this.car || !this.track?.built) return false;
    const p = this.car.position;
    const main = this.track.nearestMain
      ? this.track.nearestMain(p.x, p.z, this.trackHint)
      : this.track.nearestOnTrack(p.x, p.z, this.trackHint);
    let target = main;
    for (const sc of this.track.shortcuts || []) {
      const r = this.track._projectOpen(sc.points, p.x, p.z);
      if (r && r.dist < main.dist && r.dist < 40) {
        target = r;
        break;
      }
    }
    p.x = target.x;
    p.z = target.z;
    p.y = this.world.groundHeight(p.x, p.z) + 0.16;
    this.yaw = target.heading;
    this.velYaw = target.heading;
    this.slip = 0;
    this.speed = 0;
    this.drifting = false;
    this.driftTime = 0;
    this.nitroTimer = 0;
    this.nitroTier = 0;
    this.miniBoostTimer = 0;
    this.padBoostTimer = 0;
    this.wallCooldown = 0.8;
    this.carCooldown = 0.8;
    this.car.rotation.set(0, this.yaw, 0);
    this.trackHint = main.idx;
    this.camPos.set(p.x + Math.sin(this.yaw) * 17, p.y + 7.2, p.z + Math.cos(this.yaw) * 17);
    this.camLook.set(p.x - Math.sin(this.yaw) * 7, p.y + 1.9, p.z - Math.cos(this.yaw) * 7);
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
    this.onEvent?.('tip', { text: '↺ 已复位到赛道', ms: 1400 });
    return true;
  }

  _updateBoostPads(dt) {
    this.padBoostTimer = Math.max(0, this.padBoostTimer - dt);
    for (const pad of this.track.boostPads || []) {
      pad.cd = Math.max(0, (pad.cd || 0) - dt);
      if (pad.cd > 0 || !this.car) continue;
      if (Math.hypot(this.car.position.x - pad.x, this.car.position.z - pad.z) < 11) {
        pad.cd = 2.5;
        this.nitro = clamp(this.nitro + 12, 0, 100);
        this.speed = Math.min(this.speed + 9, (this.config?.maxSpeed || 70) * 1.5);
        this.padBoostTimer = 0.8;
        this.onEvent?.('tip', { text: '⚡ 加速带 +12 集气', ms: 1100 });
      }
    }
  }

  _updateRank(near) {
    if (!this.ai.length) { this.position = 1; return; }
    const L = this.track.totalLength;
    const my = (this.lap - 1) * L + ((near.s - this.startS + L) % L);
    let rank = 1;
    for (const a of this.ai) if (a.unwrapped > my) rank++;
    this.position = rank;
  }

  start({ car, config, mode = 'free', slot = 0 }) {
    if (!car || !this.track?.built) return false;
    this.car = car;
    this.config = config || getVehicleById(car.userData?.vehicleConfig?.id || RACE_CARS[0].id);
    this.mode = mode;
    this.active = true;
    this.finished = false;
    this.speed = 0;
    this.slip = 0;
    this.drifting = false;
    this.driftTime = 0;
    this.driftScore = 0;
    this.nitro = 0;
    this.nitroTier = 0;
    this.nitroTimer = 0;
    this.nitroCount = 0;
    this.elapsed = 0;
    this.lap = 1;
    this.cpIndex = 0;
    this.lapStart = 0;
    this.lapTimes = [];
    this.bestLap = loadRaceRecords(this.track?.id).bestLap || Infinity;
    this.trackHint = -1;
    this.offTrackWarn = 0;
    const start = this.track.getGridSlot(slot);
    this.yaw = this.velYaw = start.heading;
    car.position.set(start.x, start.y + 0.16, start.z);
    car.rotation.y = this.yaw;
    this.prevS = this.track.nearestOnTrack(start.x, start.z).s;
    this.startS = this.prevS;
    this.freeExitOpen = false;
    this.freeRoam = false;
    if (this.track.exitSign) this.track.exitSign.visible = false;
    if (this.track.exitGate) this.track.exitGate.visible = true;
    this.padBoostTimer = 0;
    this.wallCooldown = 0;
    this.carCooldown = 0;
    this.carHitCount = 0;
    this._wasDrifting = false;
    this._lastShortcut = null;
    this.ghostSamples = [];
    this.ghostTick = 0;
    this._initAi();
    this._initGhost();
    this.racers = 1 + this.ai.length;
    this.position = 1;
    this.camPos.set(start.x + Math.sin(this.yaw) * 19, start.y + 7.5, start.z + Math.cos(this.yaw) * 19);
    this.camLook.set(start.x - Math.sin(this.yaw) * 6, start.y + 1.8, start.z - Math.cos(this.yaw) * 6);
    this.snapCamera();
    return true;
  }

  stop() {
    this.active = false;
    this.car = null;
    this.speed = 0;
    this.padBoostTimer = 0;
    this.wallCooldown = 0;
    this.carCooldown = 0;
    this._wasDrifting = false;
    this._lastShortcut = null;
    this.ghostSamples = [];
    this.ghostTick = 0;
    this.position = 1;
    this.racers = 1;
    this.freeExitOpen = false;
    this.freeRoam = false;
    if (this.track?.exitSign) this.track.exitSign.visible = false;
    if (this.track?.exitGate) this.track.exitGate.visible = true;
    this._disposeAi();
    this._disposeGhost();
    for (const pad of this.track?.boostPads || []) pad.cd = 0;
    this.input = { dx: 0, dy: 0, handbrake: false, nitro: false };
    for (const key of ['smoke', 'skid', 'flame']) {
      for (const it of this.fx[key].list) it.mesh.visible = false;
    }
  }

  triggerNitro() {
    if (!this.active || this.finished) return null;
    const t = triggerNitro(this);
    if (t) {
      this.onEvent?.('tip', { text: `🔥 ${t.tier} 段氮气喷射！`, ms: 1400 });
      this.onEvent?.('nitro', { tier: t.tier });
    } else if (this.nitro < 25) {
      this.onEvent?.('tip', { text: '漂移集气后才能喷射氮气', ms: 1200 });
    }
    return t;
  }

  setInput({ dx = 0, dy = 0, handbrake = undefined, nitro = false } = {}) {
    this.input.dx = clamp(dx, -1, 1);
    this.input.dy = clamp(dy, -1, 1);
    if (handbrake !== undefined) this.input.handbrake = !!handbrake;
    if (nitro) this.triggerNitro();
  }

  snapCamera() {
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
  }

  _updateProgress(dt, near) {
    const cpCount = this.track.checkpoints.length || 12;
    const res = advanceCheckpoints(this, this.prevS, near.s, near.dist, this.track.totalLength, cpCount);
    if (this.mode === 'free') {
      // 自由试驾：顺序跑完一圈后开放终点右侧出口，不计时、不结算
      if (res.lapDone) {
        this.freeExitOpen = true;
        this.lap = 1;
        this.cpIndex = 0;
        if (this.track.exitSign) this.track.exitSign.visible = true;
        if (this.track.exitGate) this.track.exitGate.visible = false;
        this.onEvent?.('tip', { text: '🛣 一圈完成！终点右侧出口已开放，可驶出赛道进入自由世界', ms: 3400 });
        this.onEvent?.('freeExit', {});
      }
      this.prevS = near.s;
      return;
    }
    if (near.dist > (near.width || this.track.width) * 0.9) {
      this.offTrackWarn += dt;
      if (this.offTrackWarn > 1.2) {
        this.offTrackWarn = -3;
        this.onEvent?.('tip', { text: '⚠ 偏离赛道，请返回路面', ms: 1400 });
      }
    } else if (this.offTrackWarn < 0) this.offTrackWarn = 0;
    if (res.lapDone) {
      const lapTime = this.elapsed - this.lapStart;
      const rec = loadRaceRecords(this.track?.id);
      // 只保存最快单圈的幽灵轨迹，并立即用于后续圈回放
      if (lapTime < (rec.bestLap || Infinity) && this.ghostSamples.length >= 4) {
        rec.ghost = this.ghostSamples.slice(0, 600);
        this.ghostData = rec.ghost;
        saveRaceRecords(rec, this.track?.id);
        if (!this.ghostMesh && this.mode === 'time-trial') this._initGhost();
        this.ghostData = rec.ghost;
        this.onEvent?.('tip', { text: '👻 已记录最快单圈幽灵轨迹', ms: 1600 });
      }
      this.lapTimes.push(lapTime);
      this.lapStart = this.elapsed;
      this.ghostSamples = [];
      this.ghostTick = 0;
      if (lapTime < this.bestLap) this.bestLap = lapTime;
      rec.bestLap = Math.min(rec.bestLap || Infinity, this.bestLap);
      saveRaceRecords(rec, this.track?.id);
      if (this.lap >= this.totalLaps) { this.finish(); return; }
      this.lap++;
      this.onEvent?.('tip', { text: `🏁 第 ${this.lap} 圈 · 上圈 ${formatTime(lapTime)}`, ms: 2200 });
      this.onEvent?.('lap', { lap: this.lap, lapTime });
    } else if (res.passed) {
      this.onEvent?.('checkpoint', { index: this.cpIndex });
    }
    this.prevS = near.s;
  }

  finish() {
    if (this.finished) return;
    this.finished = true;
    this.active = false;
    const total = this.elapsed;
    const rec = loadRaceRecords(this.track?.id);
    const newBest = !rec.bestTotal || total < rec.bestTotal;
    rec.bestTotal = newBest ? total : rec.bestTotal;
    rec.bestLap = Math.min(rec.bestLap || Infinity, this.bestLap);
    rec.byCar = rec.byCar || {};
    const cid = this.config?.id || 'race';
    rec.byCar[cid] = Math.min(rec.byCar[cid] || Infinity, total);
    // 首次完赛且无幽灵轨迹时兜底保存当前单圈采样
    if (!Array.isArray(rec.ghost) && this.ghostSamples.length >= 4) rec.ghost = this.ghostSamples.slice(0, 600);
    const L = this.track?.totalLength || 3900;
    const cfg = this.config || RACE_CARS[0];
    const rows = [{ name: `你 · ${cfg.name || cfg.id || '赛车'}`, time: total, self: true }];
    for (const a of this.ai) {
      const remaining = Math.max(0, this.totalLaps * L - a.unwrapped);
      const est = a.finishTime < Infinity
        ? a.finishTime
        : a.totalTime + remaining / Math.max(8, a.speed || (cfg.maxSpeed || 70) * 0.7);
      rows.push({ name: a.name, time: est, self: false });
    }
    rows.sort((a, b) => a.time - b.time);
    this.position = rows.findIndex(r => r.self) + 1;
    this.racers = rows.length;
    rec.history = (Array.isArray(rec.history) ? rec.history : []);
    rec.history.push({ time: total, bestLap: this.bestLap, drift: Math.round(this.driftScore), car: cid, rank: this.position, at: Date.now() });
    rec.history.sort((a, b) => a.time - b.time);
    rec.history = rec.history.slice(0, 8);
    saveRaceRecords(rec, this.track?.id);
    const summary = {
      title: newBest ? '🏆 新纪录！冲线完成' : '🏁 竞速完成',
      stats: [
        ['总用时', formatTime(total)],
        ['最佳单圈', formatTime(this.bestLap)],
        ['漂移得分', Math.round(this.driftScore)],
        ['氮气次数', this.nitroCount],
        ['圈数', `${this.totalLaps} 圈`],
        ['名次', `第 ${this.position} / ${this.racers} 名`]
      ],
      board: rows.map(r => ({ name: r.name, time: r.time, self: r.self })),
      history: rec.history.slice(0, 5),
      position: this.position, racers: this.racers,
      total, bestLap: this.bestLap, driftScore: this.driftScore, nitroCount: this.nitroCount
    };
    this.onEvent?.('finish', summary);
  }

  update(dt) {
    this._updateFx(Math.min(dt, 0.05));
    if (!this.active || !this.car || this.finished) return;
    dt = Math.min(dt, 0.05);
    this.elapsed += dt;
    const cfg = this.config || RACE_CARS[0];
    stepKinematics(this, this.input, cfg, dt);
    if (this.justExitedDrift) {
      const d = this.justExitedDrift;
      this.onEvent?.('tip', {
        text: d.miniBoost >= 2
          ? `🔥 双喷！+${d.bonus} 集气 / +${d.score} 分`
          : `💨 ${d.grade}！+${d.bonus} 集气 / +${d.score} 分`,
        ms: 1500
      });
    }
    if (this.justMiniBoost) this.onEvent?.('miniBoost', { tier: this.justMiniBoost });
    if (!this._wasDrifting && this.drifting) this.onEvent?.('driftStart');
    this._wasDrifting = this.drifting;
    const p = this.car.position;
    p.x += -Math.sin(this.velYaw) * this.speed * dt;
    p.z += -Math.cos(this.velYaw) * this.speed * dt;
    p.y = this.world.groundHeight(p.x, p.z) + 0.16;
    this.car.rotation.y = this.yaw;
    // 车身侧倾：漂移与转向时给一点视觉反馈
    this.car.rotation.z = clamp(-this.slip * 0.24 - this.input.dx * 0.04, -0.20, 0.20);
    let near = this.track.nearestOnTrack(p.x, p.z, this.trackHint);
    this.trackHint = near.idx;
    if (near.shortcut !== this._lastShortcut) {
      this._lastShortcut = near.shortcut;
      if (near.shortcut) {
        const sc = this.track.shortcuts?.find(s => s.id === near.shortcut);
        this.onEvent?.('tip', { text: `⚡ 近道 · ${sc?.name || '捷径'}！`, ms: 1400 });
        this.onEvent?.('shortcut', { id: near.shortcut });
      }
    }
    this._collideWalls(near, dt);
    this._updateAi(dt);
    if (this._collideCars(dt)) {
      // 被对手顶开后重新投影并用护栏兜底，任何车都不会被挤出赛道
      near = this.track.nearestOnTrack(p.x, p.z, this.trackHint);
      this.trackHint = near.idx;
      this._collideWalls(near, dt);
    }
    if (this.mode === 'time-trial' || (this.mode === 'free' && !this.freeExitOpen)) {
      this._updateProgress(dt, near);
    }
    this._updateBoostPads(dt);
    if (this.active) {
      this._updateRank(near);
      this._updateGhost();
      if (this.mode === 'time-trial') this._recordGhost(dt);
    }

    // 追尾相机：随车速略微拉远并抬高，视野更开阔
    const miniOn = this.miniBoostTimer > 0;
    const dist = 17 + Math.abs(this.speed) * 0.10 + (miniOn ? 2.2 : 0);
    this.camPos.lerp(new THREE.Vector3(
      p.x + Math.sin(this.yaw) * dist, p.y + 7.2 + Math.abs(this.speed) * 0.02,
      p.z + Math.cos(this.yaw) * dist
    ), Math.min(1, dt * 6.5));
    this.camLook.lerp(new THREE.Vector3(
      p.x - Math.sin(this.yaw) * 7, p.y + 1.9, p.z - Math.cos(this.yaw) * 7
    ), Math.min(1, dt * 9));
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
    const maxSpeed = (cfg.maxSpeed || 70) * (this.nitroTimer > 0 ? (NITRO_TIERS.find(t => t.tier === this.nitroTier)?.top || 1) : 1);
    const fov = 62 + clamp(Math.abs(this.speed) / maxSpeed, 0, 1) * 5 +
      (this.nitroTimer > 0 ? 4 : 0) + (miniOn ? 6 : 0);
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
      driftScore: this.driftScore, drifting: this.drifting || this.driftTime > 0,
      bestLap: this.bestLap, position: this.position, racers: this.racers,
      nitroCount: this.nitroCount, finished: this.finished,
      miniBoostTimer: this.miniBoostTimer || 0, miniBoostTier: this.miniBoostTier || 0,
      miniBoostQueue: this.miniBoostQueue || 0, combo: this.combo || 0,
      ghostActive: !!this.ghostMesh?.visible, padBoostTimer: this.padBoostTimer,
      freeExitOpen: this.freeExitOpen, freeRoam: this.freeRoam,
      trackId: this.track?.id,
      offTrack: this.trackHint >= 0 ? (() => {
        const n = this.track.nearestOnTrack(this.car?.position.x || 0, this.car?.position.z || 0, this.trackHint);
        return n.dist > (n.width || this.track.width) * 0.8;
      })() : false
    };
  }
}
