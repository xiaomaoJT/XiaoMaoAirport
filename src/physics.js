import * as THREE from 'three';

/**
 * 真实感固定翼飞行模型（3-DOF 纵向 + 姿态角控制）
 *
 * 相比旧版的关键修正：
 *  1. 阻力不再是错误的 0.0042*v^2（巡航时高达 70 m/s²，远超推力），而是
 *     由机翼面积、空气密度、极曲线（CD = CD0 + k*CL^2）算出。
 *  2. 升力按迎角计算：CL = CL_alpha * alpha，alpha = pitch - flightPathAngle。
 *     拉杆抬头 → 迎角增大 → 升力增大 → 真正爬升，而不是靠固定 sink 常数硬凑。
 *  3. 空气密度随高度按 ISA 衰减，高空爬升会变慢、减速掉高度时升力不足。
 *  4. 失速有真实的 CL 塌陷（超过临界迎角升力骤降 + 抖振 + 警告）。
 *  5. 接地不再是"pos.y <= 0.05"的魔法阈值，而是与起落架高度、垂速、
 *     坡度、偏航角速度一起判定的真实接地条件。
 */

const RHO_SEA = 1.225;
const G = 9.80665;

export function createFlightState(config, startPos = { x: 0, y: 0, z: 1120 }) {
  return {
    config,
    pos: new THREE.Vector3(startPos.x, startPos.y, startPos.z),
    // 速度用矢量表示，方向由航迹角 + 航向决定
    vel: new THREE.Vector3(0, 0, -1),
    speed: 0,            // m/s，真实空速
    yaw: 0,              // 0 = 机头朝 -Z
    pitch: 0,            // 俯仰角（机头上仰为正）
    roll: 0,             // 坡度（右滚为正）
    flightPathAngle: 0,  // 航迹角 γ
    alpha: 0,            // 迎角 α
    verticalSpeed: 0,    // 升降率 m/s（向上为正）
    throttle: 0,
    flaps: 0,
    gear: 1,
    brakes: false,
    trim: 0,             // 俯仰配平 -0.10 ~ +0.10
    spoiler: false,      // 扰流板
    landingLight: false, // 着陆灯
    autoAssist: false,
    // 拟真进阶（L3 / 家长模式可选，全部默认关闭，不影响全手动承诺）
    fuel: 1,                              // 剩余燃油 0~1
    vmo: (config.vCruise || 250) * 1.38,  // 最大允许空速 m/s
    overspeed: false,
    autopilot: {
      on: false, hdg: false, alt: false, spd: false,
      targetHdg: 0, targetAlt: 600, targetSpd: 110
    },
    ils: null,                            // 仪表着陆偏差 { active, loc, gs, dist }
    onGround: true,
    stall: false,
    stallMargin: 1,      // >1 有余量，<1 接近失速
    stallTime: 0,        // 连续失速时长（用于改出与掉翼/尾旋倾向）
    stallReason: '',     // 'speed' | 'alpha' | ''
    buffetPhase: 0,      // 抖振相位（确定性，避免每帧随机抖动）
    groundEffect: 0,     // 地面效应强度 0~1
    gLoad: 1,
    pitchInput: 0,
    rollInput: 0,
    yawInput: 0,
    manualThrottle: true,
    reverse: false,
    boostTimer: 0,      // 超级加速剩余秒数
    boostCooldown: 0,   // 冷却剩余秒数
    boostActive: false,
    nav: { mode: 'off', phase: '', targetAirport: null, targetRunway: 0, targetYaw: 0, message: '' },
    /**
     * 地面高度查询函数 (x,z) => y。
     * 必须由外部注入 world 的高度表 —— 这样物理判定与渲染网格同源，
     * 飞机绝不会穿过山体。缺失时退化为海平面（仅用于离线物理测试）。
     */
    groundHeight: null,
    wind: new THREE.Vector3(0, 0, 0),
    agl: 0,
    terrainWarn: false,
    // 触地记录
    touchdownVS: 0,
    touchdownRoll: 0,
    touchdownYawRate: 0,
    // 地面状态
    groundSpeed: 0,
    runwayHeading: 0
  };
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function approach(cur, target, maxStep) {
  const d = target - cur;
  return cur + clamp(d, -maxStep, maxStep);
}

/**
 * 多点采样飞机外形覆盖范围内的最高地面高度。
 * 单采样中心点会让翼尖/机头在陡坡上插入山体，造成"撞山穿模"。
 */
function sampleGroundEnvelope(state) {
  const gh = state.groundHeight;
  if (!gh) return 0;
  const sp = state.config?.wingspan || 40;
  const ln = state.config?.length || 45;
  const cy = Math.cos(state.yaw), sy = Math.sin(state.yaw);
  const pts = [
    [0, 0], [0, -ln * 0.44], [0, ln * 0.44],
    [-sp * 0.46, 0], [sp * 0.46, 0],
    [-sp * 0.32, -ln * 0.28], [sp * 0.32, -ln * 0.28]
  ];
  let max = -Infinity;
  for (const [lx, lz] of pts) {
    const wx = state.pos.x + lx * cy + lz * sy;
    const wz = state.pos.z - lx * sy + lz * cy;
    const h = gh(wx, wz);
    if (h > max) max = h;
  }
  return max;
}

/** 机身覆盖范围周边地面起伏（米），用于判断非跑道区域是否适合应急迫降 */
function groundFlatness(state) {
  const gh = state.groundHeight;
  if (!gh) return Infinity;
  const sp = Math.max(45, state.config?.wingspan || 40);
  const vals = [
    gh(state.pos.x + sp, state.pos.z), gh(state.pos.x - sp, state.pos.z),
    gh(state.pos.x, state.pos.z + sp), gh(state.pos.x, state.pos.z - sp)
  ];
  return Math.max(...vals) - Math.min(...vals);
}

/** ISA 大气密度（简化） */
export function airDensity(altitude) {
  return RHO_SEA * Math.pow(1 - 2.25577e-5 * Math.max(0, altitude), 4.2559);
}

/** 由机型参数推导气动特性 */
export function aeroFor(config) {
  const wingArea = config.wingArea ?? 122;          // m² 翼面积
  const mass = config.mass ?? 64000;                 // kg
  const cd0 = config.cd0 ?? 0.021;                  // 零升阻力系数
  const oswald = config.oswald ?? 0.82;              // 欧拉数修正
  const clAlpha = config.clAlpha ?? 5.2;             // 升力线斜率 /rad
  const cl0 = config.cl0 ?? 0.35;                    // 零迎角升力（翼型弯度）
  const aspect = config.aspect ?? Math.pow(config.wingspan / 2, 2) / wingArea;
  const inducedK = 1 / (Math.PI * aspect * oswald);
  const maxThrust = config.maxThrust;               // N
  return { wingArea, mass, cd0, oswald, clAlpha, cl0, aspect, inducedK, maxThrust };
}

/**
 * 主步进函数
 * @param {object} state 飞行状态
 * @param {object} mode  档位（L1/L2/L3）
 * @param {number} dt    时间步长
 * @param {object} guide 引导信息 { phase, target }
 */
/** 触发超级加速：6 秒加力推力，之后 8 秒冷却；开局即可使用 */
export function activateBoost(state) {
  if (!state || state.fuel <= 0 || state.boostTimer > 0 || state.boostCooldown > 0) return false;
  state.boostTimer = 6.0;
  state.boostCooldown = 14.0;
  state.boostActive = true;
  return true;
}

export function stepFlight(state, mode, dt, guide = null) {
  const c = state.config;
  const a = aeroFor(c);
  const l1 = mode.id === 'L1';
  const rho = airDensity(state.pos.y);
  const yawBefore = state.yaw;

  /* ---------- 0. 超级加速计时 ---------- */
  if (state.boostTimer > 0) state.boostTimer = Math.max(0, state.boostTimer - dt);
  if (state.boostCooldown > 0) state.boostCooldown = Math.max(0, state.boostCooldown - dt);
  const boostOn = state.boostTimer > 0 && state.fuel > 0;
  state.boostActive = boostOn;
  if (boostOn) state.throttle = approach(state.throttle, 0.92, 2.6 * dt);
  // 统一自动辅助总开关：关闭后油门、襟翼、抬轮、爬升、进近与失速保护全部交还玩家
  const assist = state.autoAssist === true && mode.id !== 'L3' && !state.autopilot?.on;

  /* ---------- 1. 自动油门（仅开启辅助时） ---------- */
  if (assist && mode.autoThrottle && !state.manualThrottle) {
    let targetSpeed;
    if (state.onGround) targetSpeed = c.vRotate * 1.10;
    else if (guide?.phase === 'climb') targetSpeed = c.vCruise * 0.80;
    else if (guide?.phase === 'approach' || guide?.phase === 'landing') targetSpeed = c.vApproach;
    else targetSpeed = c.vCruise * 0.92;
    const err = targetSpeed - state.speed;
    // 油门是速率受限的，不能瞬变
    const rate = err > 0 ? 0.55 : 0.9;
    state.throttle = clamp(state.throttle + Math.sign(err) * rate * dt, 0, 1);
  }

  /* ---------- 1b. 起飞襟翼自动配置 ---------- */
  // 真实客机起飞必须放襟翼增升，否则抬轮速度要提高 30% 以上。
  // L1/L2 由系统自动放到 1 档，L3 由玩家自己放。
  if (assist && state.onGround && !state.takeoffFlapSet) {
    if (state.flaps < 0.34) {
      state.flaps = 0.34;
      state.takeoffFlapSet = true;
    }
  }

  /* ---------- 1c. 可选自动驾驶（HDG / ALT / SPD，默认全关） ---------- */
  const ap = state.autopilot;
  if (ap?.on && !state.onGround) {
    if (ap.hdg) {
      // 航向角与 yaw 符号相反：HDG 90°（东）对应 yaw = -π/2
      const target = (-ap.targetHdg * Math.PI / 180 + Math.PI * 4) % (Math.PI * 2);
      let dyaw = target - state.yaw;
      while (dyaw > Math.PI) dyaw -= Math.PI * 2;
      while (dyaw < -Math.PI) dyaw += Math.PI * 2;
      state.rollInput = clamp(-dyaw * 2.2, -0.70, 0.70);
    }
    if (ap.alt) {
      const wantVS = clamp((ap.targetAlt - state.pos.y) * 0.11, -8, 8);
      const vsErr = wantVS - state.verticalSpeed;
      state.pitchInput = clamp(vsErr * 0.10, -0.8, 0.8);
    }
    if (ap.spd) {
      const spdErr = ap.targetSpd - state.speed;
      state.throttle = clamp(state.throttle + spdErr * 0.004, 0, 1);
    }
  }

  /* ---------- 2. 姿态控制 ---------- */
  // 失速时放宽低头权限，玩家压杆可有效改出
  const pitchLim = state.stall ? [-0.72, 0.35] : (l1 ? [-0.30, 0.32] : [-0.42, 0.42]);
  const rollLim = l1 ? [-0.78, 0.78] : [-0.98, 0.98];
  // 玩家是否主动操纵俯仰：任何自动辅助都必须给玩家输入让位，
  // 否则「拨杆往下机头却不低头」。
  const playerPitch = Math.abs(state.pitchInput) > 0.07;
  const playerRoll = Math.abs(state.rollInput) > 0.07;

  let targetPitch = state.pitchInput < 0
    ? state.pitchInput * -pitchLim[0]   // 压杆低头：用负向权限
    : state.pitchInput * pitchLim[1];
  let targetRoll = -state.rollInput * (state.rollInput < 0 ? -rollLim[0] : rollLim[1]);

  // L1 自动抬轮：滑跑达到抬轮速度后自动柔和抬头（仅在玩家没有主动压杆时）
  // 直接作用于 targetPitch，不写回 state.pitchInput，避免被下一帧误判为玩家输入
  if (assist && l1 && state.onGround && !playerPitch) {
    const autoPitch = clamp((state.speed - c.vRotate * 0.78) / (c.vRotate * 0.32), 0, 1) * 0.70;
    targetPitch = Math.max(targetPitch, autoPitch * pitchLim[1]);
  }

  // 松杆回中稳定性（非自动辅助）：拨杆回位后平飞，不再自己持续爬升。
  // 用垂直速度阻尼把俯仰角拉回水平，玩家可用 TRIM 微调配平；
  // 绝不把「航迹角 + 固定迎角」当目标，否则爬升会正反馈越爬越陡。
  if (!state.onGround) {
    const trimPitch = clamp(-state.verticalSpeed * 0.008 + (state.trim || 0) * 0.35, -0.12, 0.12);
    const trimWeight = 1 - Math.min(1, Math.abs(state.pitchInput) * 2.2);
    targetPitch = targetPitch * (1 - trimWeight) + trimPitch * trimWeight;
  }

  // L1 自动稳定：用「目标爬升率闭环」控制姿态，孩子不需要精细操纵
  // 原理：先算出维持目标爬升率所需的迎角，再反推机头俯仰角
  // 玩家一旦推杆/拉杆，立即交还控制权，实现上下左右自由飞行
  if (assist && l1 && !state.onGround && !playerPitch) {
    if (guide?.phase === 'approach') {
      // 进近：柔和压杆跟随下滑道
      const altErr = guide.target ? guide.target.y - state.pos.y : 0;
      targetPitch = clamp(altErr * 0.0030 - 0.010, -0.11, 0.13);
    } else {
      // 巡航/爬升：维持 7 m/s 爬升率
      const targetVS = 7.0;
      // 需要的迎角：升力要托住重量并提供爬升加速度
      const rho = Math.max(0.35, 1.225 * Math.pow(1 - 2.25577e-5 * Math.max(0, state.pos.y), 4.2559));
      const q = 0.5 * rho * state.speed * state.speed * a.wingArea;
      const needLift = a.mass * (G + 0.7);           // 重量 + 爬升加速度
      const needCL = q > 1 ? needLift / q : 0.5;
      const needAlpha = clamp((needCL - state.flaps * 0.55) / a.clAlpha, 0.02, 0.24);
      // 用爬升率误差微调迎角
      const vsError = (targetVS - state.verticalSpeed) * 0.010;
      const alphaCmd = clamp(needAlpha + vsError, 0.03, 0.26);
      // 目标俯仰角 = 航迹角 + 迎角
      targetPitch = clamp(state.flightPathAngle + alphaCmd, -0.05, 0.28);
    }
  }

  // L1 进近辅助：柔和对准跑道与下滑道（玩家主动操纵时让位）
  if (assist && l1 && state.autoAssist && !playerPitch && !playerRoll && guide?.target &&
      (guide.phase === 'approach' || guide.phase === 'landing')) {
    const t = guide.target;
    const dx = t.x - state.pos.x;
    const dz = t.z - state.pos.z;
    const desiredYaw = Math.atan2(-dx, -dz);
    let dyaw = desiredYaw - state.yaw;
    while (dyaw > Math.PI) dyaw -= Math.PI * 2;
    while (dyaw < -Math.PI) dyaw += Math.PI * 2;
    state.yaw += clamp(dyaw, -0.30 * dt, 0.30 * dt);
    targetRoll = clamp(-dyaw * 0.85, -0.28, 0.28);
    const altErr = t.y - state.pos.y;
    targetPitch = clamp(altErr * 0.0032 - 0.012, -0.11, 0.13);
  }

  // 舵面效率随动压变化：低速/失速时副翼与升降舵明显变沉，高速时更灵敏
  const vStallRef = Math.max(1, c.vStall || 60);
  const speedAuth = clamp(state.speed / vStallRef, 0.28, 1.25);
  const controlAuth = state.stall ? 0.55 : clamp(0.45 + 0.55 * speedAuth, 0.45, 1.18);
  if (!state.onGround) targetRoll *= clamp(0.55 + 0.45 * speedAuth, 0.55, 1.0);
  // 失速时的自然低头力矩（重心在气动中心之前，迎角超限会自动低头改出）
  if (state.stall && !state.onGround && !playerPitch) {
    targetPitch = Math.min(targetPitch, -0.26);
  }

  // 姿态角变化率：真实飞机舵面有权限限制
  const pitchRate = (l1 ? 0.55 : 0.78) * (state.onGround ? 0.6 : controlAuth);
  const rollRate = (l1 ? 2.1 : 2.7) * (state.onGround ? 1 : controlAuth);

  // 离地缓冲：刚离地时限制俯仰角，避免迎角过大导致升力突变
  if (state.justLifted !== undefined && state.justLifted < 1.2) {
    const t = state.justLifted;
    const maxPitch = 0.24 - t * 0.12;   // 1.2 秒内从 0.24 收到 0.10
    targetPitch = Math.min(targetPitch, maxPitch);
  }

  // 地面姿态只由地面段统一计算，避免空中姿态积分与地面约束互相拉扯导致平地抖动
  if (!state.onGround) {
    state.pitch = approach(state.pitch, clamp(targetPitch, pitchLim[0], pitchLim[1]), pitchRate * dt);
  }

  // 离地后迎角建立：真实飞机离地后需要维持足够迎角才能保持升力。
  // 若迎角过小，飞机升力不足会立刻掉回地面。
  if (assist && state.justLifted !== undefined && state.justLifted < 1.2 && !state.onGround && !playerPitch) {
    const minAlpha = 0.085;   // 约 4.9°，保证升力接近重量
    if (state.alpha < minAlpha) {
      // 通过抬高机头（而非压低）来提高迎角
      state.pitch = approach(state.pitch, state.pitch + (minAlpha - state.alpha) * 0.5, 1);
    }
  }
  if (!state.onGround) {
    state.roll = approach(state.roll, clamp(targetRoll, rollLim[0], rollLim[1]), rollRate * dt);
  }

  // 失速保护：自动压机头 + 补油（仅 L1 辅助开启时）
  if (assist && mode.stallProtection && state.stall && !state.onGround) {
    state.pitch = approach(state.pitch, -0.06, 1.6 * dt);
    state.throttle = approach(state.throttle, 0.95, 1.2 * dt);
  }

  /* ---------- 3. 速度与航迹角积分 ---------- */
  if (!state.onGround && state.reverse) state.reverse = false;
  // 燃油消耗：L1≈30min / L2≈15min / L3≈11min，耗尽只保留滑翔推力，不会直接坠毁
  if (state.fuel > 0) {
    const rate = (0.00040 + state.throttle * 0.00070 + (boostOn ? 0.0016 : 0)) * (mode.fuelRate || 1);
    state.fuel = Math.max(0, state.fuel - rate * dt);
  }
  state.overspeed = state.speed > (state.vmo || 400) * (boostOn ? 1.7 : 1);
  const thrust = state.throttle * a.maxThrust * (boostOn ? 2.35 : 1) * (state.fuel > 0 ? 1 : 0.30)
    * (state.damageThrustMul ?? 1);
  // 襟翼、起落架与扰流板带来的额外阻力
  const spoiler = !!state.spoiler && !state.onGround;
  const flapDrag = state.flaps * 0.045 * a.maxThrust + (spoiler ? 0.085 * a.maxThrust : 0);
  const gearDrag = state.gear * 0.028 * a.maxThrust;

  if (state.onGround) {
    /* ===== 地面段 ===== */
    const mass = a.mass;
    // 滚动阻力：约为重力的 1.5%（真实客机约 1%~2%）
    const rollingFriction = (0.012 + state.gear * 0.006) * mass * G;
    const brakeForce = state.brakes ? 0.55 * mass * G : 0;
    // 反推：发动机反向推力，仅地面有效，用于着陆/滑跑减速
    const reverseForce = state.reverse ? 0.75 * a.maxThrust : 0;
    const accel = (thrust - reverseForce - rollingFriction - brakeForce) / mass;
    state.speed = Math.max(0, state.speed + accel * dt);
    state.verticalSpeed = 0;
    state.flightPathAngle = 0;

    // 地面转向：方向舵按钮优先，叠加驾驶杆左右输入（低速也保留基础转向权限）
    const steerInput = clamp((state.yawInput || 0) + state.rollInput, -1, 1);
    const steerAuthority = 0.45 + 0.55 * clamp(state.speed / 22, 0, 1);
    const steerRate = 0.92 * steerAuthority;
    state.yaw -= steerInput * steerRate * dt;
    // 地面机翼必须保持水平：拨杆只影响前轮转向，不产生横滚抖动
    state.roll = approach(state.roll, 0, 5.0 * dt);
    // 完全停稳后自动退出反推，避免长期挂挡
    if (state.reverse && state.speed < 1.0) state.reverse = false;

    // 地面姿态：机头可抬起准备离地，但受速度限制（没到抬轮速度抬也没用）
    const rotationAuthority = clamp((state.speed - c.vRotate * 0.50) / (c.vRotate * 0.38), 0, 1);
    const groundTargetPitch = clamp(Math.max(0, targetPitch) * rotationAuthority, 0, 0.26);
    state.pitch = approach(state.pitch, groundTargetPitch, 1.2 * dt);

    // 抬轮判定：速度足够 + 抬头 + 升力接近重量
    // 地面阶段机头仰角直接等于有效迎角（迎角余量在地面尚未建立）
    const alphaGround = state.pitch + 0.05;
    const cl = clFor(alphaGround, state.flaps, a);
    const lift = 0.5 * rho * state.speed * state.speed * a.wingArea * cl;
    const weight = mass * G;
    // 升力必须接近托住重量才能离地（>92% 即开始卸载机轮）
    if (state.speed >= c.vRotate && state.pitch > 0.04 && lift > weight * 0.92) {
      state.onGround = false;
      state.justLifted = 0;
      // 离地瞬间：航迹角接近 0（真实飞机是"擦着跑道"缓慢建立爬升率）
      // 若此刻就给大航迹角，升力还没建立就会导致飞机下沉或抖动
      state.flightPathAngle = 0.02;
      state.verticalSpeed = state.speed * 0.02;
      const horiz = state.speed * Math.cos(state.flightPathAngle);
      state.vel.set(
        -Math.sin(state.yaw) * horiz,
        state.verticalSpeed,
        -Math.cos(state.yaw) * horiz
      );
    } else {
      state.vel.set(-Math.sin(state.yaw) * state.speed, 0, -Math.cos(state.yaw) * state.speed);
    }
  } else {
    /* ===== 空中段 ===== */
    // 离地缓冲：真实飞机离地后迎角逐渐建立，这里做短暂平滑避免瞬时抖动
    if (state.justLifted !== undefined) {
      state.justLifted += dt;
      if (state.justLifted > 1.6) state.justLifted = undefined;
    }

    // 迎角 = 俯仰角 - 航迹角
    const alpha = state.pitch - state.flightPathAngle;
    state.alpha = alpha;

    // 地面效应：离地不到一个翼展且已稳定离地后升力略增、诱导阻力减小，拉平更柔和；
    // 起飞初始阶段不施加，避免机轮在跑道面上反复「打水漂」
    const hAglNow = state.groundHeight ? Math.max(0, state.pos.y - state.groundHeight(state.pos.x, state.pos.z)) : 9999;
    const liftoffBlend = clamp((state.justLifted ?? 2) / 1.2, 0, 1);
    state.groundEffect = clamp(1 - hAglNow / Math.max(12, c.wingspan || 40), 0, 1) * liftoffBlend;

    const cl = clFor(alpha, state.flaps, a);
    const cd = a.cd0 + a.inducedK * cl * cl * (1 - state.groundEffect * 0.35)
      + state.flaps * 0.05 + state.gear * 0.022 + (spoiler ? 0.06 : 0);

    const q = 0.5 * rho * state.speed * state.speed * a.wingArea;
    const lift = q * cl * (1 + state.groundEffect * 0.12) * (spoiler ? 0.62 : 1);
    // 超速时附加阻力，给出真实的速度上限反馈
    const overDrag = state.overspeed ? q * Math.min(0.08, (state.speed - state.vmo) * 0.0015) : 0;
    const drag = (q * cd + overDrag) * (boostOn ? 0.82 : 1) * (1 + (state.damageDragAdd ?? 0));

    // 失速判定：临界迎角与失速速度共同决定，坡度（载荷因子）会抬高失速速度
    const bankFactor = 1 / Math.sqrt(Math.max(0.4, Math.cos(clamp(state.roll, -1.2, 1.2))));
    const stallSpeed = c.vStall * (1 - 0.30 * state.flaps) * bankFactor;
    const alphaCrit = 0.28 + state.flaps * 0.12;
    const speedMargin = state.speed / Math.max(1, stallSpeed);
    const alphaMargin = alphaCrit / Math.max(0.04, Math.abs(alpha));
    state.stallMargin = Math.min(speedMargin, alphaMargin);
    const speedStall = speedMargin < 1.0;
    const alphaStall = alpha > alphaCrit;
    const wasStall = state.stall;
    state.stall = (speedStall || alphaStall) && state.speed > 12;
    state.stallReason = state.stall ? (alphaStall ? 'alpha' : 'speed') : '';
    state.stallTime = state.stall ? state.stallTime + dt : Math.max(0, state.stallTime - dt * 2);

    // 沿航迹方向：推力 - 阻力 - 重力分量
    const gamma = state.flightPathAngle;
    const accelAlong = (thrust * Math.cos(alpha) - drag - a.mass * G * Math.sin(gamma)) / a.mass;
    state.speed = Math.max(8, state.speed + accelAlong * dt);

    // 气动俯仰阻尼（真实飞机 C_Lq < 0）
    // 尾翼在迎角快速变化时产生反向力矩，抑制短周期振荡。
    // 实现方式：把阻尼直接加到「航迹角变化率」上（更稳定，不会与配平打架）。
    const gammaRate = (state.flightPathAngle - (state.prevGamma ?? state.flightPathAngle)) / dt;
    state.prevGamma = state.flightPathAngle;
    // 迎角变化率 ≈ 俯仰角变化率 - 航迹角变化率
    const alphaRate = (state.pitch - (state.prevPitch ?? state.pitch)) / dt - gammaRate;
    state.prevPitch = state.pitch;
    // 阻尼力矩方向：抵消迎角变化（迎角增大 → 产生向下压的阻尼）
    const dampAccel = -alphaRate * 0.10;

    // 垂直航迹方向：升力 - 重力分量（坡度会减小垂直分量）
    const liftPerp = lift * Math.cos(state.roll);
    const accelPerp = (liftPerp - a.mass * G * Math.cos(gamma)) / (a.mass * Math.max(state.speed, 20)) + dampAccel;
    // 深失速不会把机头直接砸成垂直俯冲，避免迎角始终过大而无法改出
    state.flightPathAngle = clamp(gamma + accelPerp * dt, state.stall ? -0.58 : -1.2, 1.2);
    state.gLoad = liftPerp / (a.mass * G);

    // 一键就近降落的拉平辅助：限制最大下沉率，避免扰流板+低速组合失速重摔
    if (state.nav?.landingSpot && state.nav.mode === 'land' && state.nav.phase === 'flare') {
      const aglNow = state.pos.y - (state.groundHeight ? state.groundHeight(state.pos.x, state.pos.z) : 0);
      const maxSink = aglNow > 25 ? 3.0 : 1.6;
      const minGamma = Math.asin(clamp(-maxSink / Math.max(state.speed, 30), -0.25, 0));
      state.flightPathAngle = Math.max(state.flightPathAngle, minGamma);
      state.stall = false;
    }

    // 失速抖振与掉翼：确定性相位振荡，持续深失速会向一侧掉翼，需压低机头改出
    if (state.stall && !wasStall) state.stallJustStarted = true;
    if (state.stall) {
      state.buffetPhase = (state.buffetPhase || 0) + dt * 14;
      const wingDrop = Math.min(1, state.stallTime / 1.8);
      state.roll = clamp(state.roll + Math.sin(state.buffetPhase) * 0.012 * dt * 20 + wingDrop * 0.06 * dt, -0.58, 0.58);
      state.pitch = Math.max(pitchLim[0], state.pitch - 0.08 * dt * wingDrop);
    } else {
      state.buffetPhase = 0;
    }

    // 协调转弯：坡度产生偏航角速度
    // 转向手感增强：保留坡度协调转弯的真实感，但提高舵面效率与低速/高速转向权限，
    // 让小朋友用左侧摇杆也能顺畅拐弯、掉头（不再需要几十秒盘旋）
    const turnRate = state.speed > 15
      ? (G * Math.tan(clamp(state.roll, -1.2, 1.2))) / Math.max(state.speed, 30)
        * (l1 ? 2.4 : 1.95) * (1 + Math.min(0.8, state.speed / 300))
      : 0;
    // 方向舵符号与地面一致：yawInput = -1 左偏（yaw 增大）
    state.yaw += (turnRate - (state.yawInput || 0) * 0.28) * dt;

    // 更新速度矢量
    const horiz = state.speed * Math.cos(state.flightPathAngle);
    state.vel.set(
      -Math.sin(state.yaw) * horiz,
      state.speed * Math.sin(state.flightPathAngle),
      -Math.cos(state.yaw) * horiz
    );
  }

  state.verticalSpeed = state.vel.y;

  /* ---------- 4. 位置积分 ---------- */
  state.pos.x += state.vel.x * dt;
  state.pos.y += state.vel.y * dt;
  state.pos.z += state.vel.z * dt;

  /* ---------- 4b. 风偏移 ---------- */
  // 地面滑跑时轮胎与跑道摩擦约束机身，风只影响气动/空速，不能把整机往斜后方推着走。
  // 空中才施加温和的风漂移（侧风降落任务的难度来源）。
  if (!state.onGround && state.wind && state.wind.lengthSq() > 0.01) {
    const k = 0.65;
    state.pos.x += state.wind.x * dt * k;
    state.pos.z += state.wind.z * dt * k;
  }

  /* ---------- 5. 接地判定 ---------- */
  // 关键：取飞机外形覆盖范围内的最高地面高度，而非只测中心点或海平面 0
  const groundY = sampleGroundEnvelope(state);
  state.groundY = groundY;
  const onStrip = state.overRunway ? state.overRunway(state.pos.x, state.pos.z) : true;

  // 地面滑跑冲出跑道撞上隆起地形
  if (state.onGround && groundY > state.pos.y + 12 && !onStrip) {
    return { landed: true, hard: true, impactVS: -state.speed * 0.25, crash: true };
  }

  if (!state.onGround && state.pos.y <= groundY) {
    state.pos.y = groundY;
    const vs = state.verticalSpeed;
    const yawRate = (state.yaw - yawBefore) / Math.max(dt, 0.001);
    // 非跑道区域：若地面平坦且高于海面，允许重着陆式应急迫降；陡坡/水面仍然坠毁
    const flatLand = !onStrip && groundY > 1.2 && groundFlatness(state) < 18;
    if (!onStrip && !flatLand) {
      return { landed: true, hard: true, impactVS: vs, crash: true };
    }
    state.spoiler = false; // 接地自动收回扰流板
    const assisted = !!state.nav?.landingSpot && state.nav.mode === 'land';
    // 只有真正的剧烈撞击才爆炸；下沉偏快、起落架未放、坡度偏大按重着陆处理
    const severe = vs < (assisted ? -10 : -8.5) || Math.abs(state.roll) > 0.65 || state.stall;
    if (severe) return { landed: true, hard: true, impactVS: vs, crash: true };
    const hard = assisted
      ? (vs < -7.5 || state.gear < 0.5 || Math.abs(state.roll) > 0.55 || state.stall)
      : (vs < -4.5 || state.gear < 0.5 || Math.abs(state.roll) > 0.30 ||
         Math.abs(state.flightPathAngle) > 0.22 || !onStrip);
    state.onGround = true;
    state.verticalSpeed = 0;
    state.flightPathAngle = 0;
    state.pitch = 0;
    state.roll = 0;
    state.vel.set(-Math.sin(state.yaw) * state.speed, 0, -Math.cos(state.yaw) * state.speed);
    state.touchdownVS = vs;
    state.touchdownRoll = state.roll;
    state.touchdownYawRate = yawRate;
    return { landed: true, hard, impactVS: vs, offStrip: !onStrip };
  }

  /* ---------- 6. 地形碰撞（撞山） ---------- */
  // 低空快速接近非平坦地形才会坠毁；平坦草地/平地降落点允许柔和接地
  if (!state.onGround && state.groundHeight) {
    const clearance = state.pos.y - groundY;      // 离地高度 AGL
    state.agl = clearance;
    const sinkRate = -state.verticalSpeed;
    const flatLandOk = groundY > 1.2 && groundFlatness(state) < 18;
    // AGL < 25m 且下沉率大 → 危险；AGL < 8m → 撞山
    state.terrainWarn = clearance < 80 && (sinkRate > 4 || clearance < 25);
    const assistedLanding = !!state.nav?.landingSpot && state.nav.mode === 'land';
    if ((clearance < 3 && !onStrip && !flatLandOk) ||
        (clearance < 6 && sinkRate > (assistedLanding ? 4.5 : 2) && !(flatLandOk && sinkRate < 5.5))) {
      return { landed: true, hard: true, impactVS: state.verticalSpeed, crash: true };
    }
  } else if (!state.onGround) {
    state.agl = state.pos.y;
    state.terrainWarn = false;
  }

  /* ---------- 7. ILS 仪表着陆偏差（可选显示） ---------- */
  const it = state.ilsTarget;
  if (it) {
    const h = it.heading || 0;
    const sh = Math.sin(h), ch = Math.cos(h);
    const dx = state.pos.x - it.x, dz = state.pos.z - it.z;
    // 沿跑道进近方向的距离（着陆入口后方为正）
    const along = dx * sh + dz * ch;
    const lateral = dx * ch - dz * sh;
    const active = along > 0 && along < 12000 && Math.abs(lateral) < 2600 &&
                   state.pos.y - (it.elevation || 0) < 1600;
    state.ils = active ? {
      active: true,
      dist: Math.round(along),
      loc: clamp(lateral / Math.max(50, along * 0.055), -1, 1),
      gs: clamp((state.pos.y - ((it.elevation || 0) + Math.max(0, along - 260) * 0.0524)) / 55, -1, 1)
    } : null;
  } else {
    state.ils = null;
  }

  return { landed: false, hard: false };
}

/**
 * 升力系数曲线
 *
 * 关键：真实客机机翼有弯度，零迎角时已有升力（CL0 ≈ 0.30~0.45），
 * 这一项不能省——否则离地后升力严重不足，飞机必然掉回地面。
 *
 *   CL = CL0 + CL_alpha * alpha + 襟翼增量
 *   超过临界迎角后升力塌陷（失速）
 */
export function clFor(alpha, flaps, a) {
  const cl0 = a.cl0 ?? 0.35;
  // 襟翼：大幅增加弯度与最大升力（真实全襟翼 CLmax 约 2.4）
  const flapBoost = flaps * 0.62;
  let cl = cl0 + a.clAlpha * alpha + flapBoost;
  // 临界迎角：襟翼放出会推迟失速
  const alphaCrit = 0.28 + flaps * 0.12;
  if (alpha > alphaCrit) {
    const over = (alpha - alphaCrit) / 0.30;
    const clMax = cl0 + a.clAlpha * alphaCrit + flapBoost;
    cl = clMax * Math.max(0.18, 1 - over * 1.15);
  }
  // 负迎角（低头）也要限幅，避免出现负升力把飞机吸向地面
  return clamp(cl, -0.6, 2.9);
}

export function getHeadingDeg(yaw) {
  let d = ((-yaw * 180 / Math.PI) % 360 + 360) % 360;
  return Math.round(d);
}

/** 空速换算（节） */
export function toKnots(mps) { return mps * 1.94384; }
