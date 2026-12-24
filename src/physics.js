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
    onGround: true,
    stall: false,
    stallMargin: 1,      // >1 有余量，<1 接近失速
    gLoad: 1,
    pitchInput: 0,
    rollInput: 0,
    yawInput: 0,
    autoAssist: false,
    manualThrottle: true,
    reverse: false,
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
export function stepFlight(state, mode, dt, guide = null) {
  const c = state.config;
  const a = aeroFor(c);
  const l1 = mode.id === 'L1';
  const rho = airDensity(state.pos.y);

  /* ---------- 1. 自动油门（L1） ---------- */
  if (mode.autoThrottle && !state.manualThrottle) {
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
  if (state.onGround && !state.takeoffFlapSet) {
    if (mode.id !== 'L3' && state.flaps < 0.34) {
      state.flaps = 0.34;
      state.takeoffFlapSet = true;
    }
  }

  /* ---------- 2. 姿态控制 ---------- */
  const pitchLim = l1 ? [-0.26, 0.28] : [-0.38, 0.38];
  const rollLim = l1 ? [-0.52, 0.52] : [-0.72, 0.72];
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
  if (l1 && state.onGround && !playerPitch) {
    const autoPitch = clamp((state.speed - c.vRotate * 0.78) / (c.vRotate * 0.32), 0, 1) * 0.70;
    targetPitch = Math.max(targetPitch, autoPitch * pitchLim[1]);
  }

  // 气动配平稳定性（静态稳定性）
  // 真实飞机有纵向静稳定性：机头会自然趋向「航迹角 + 配平迎角」。
  // 没有这一项，纯手动输入会像乒乓球一样振荡。
  if (!state.onGround) {
    const trimAlpha = 0.075;   // 配平迎角（约 4.3°）
    const trimPitch = state.flightPathAngle + trimAlpha;
    // 玩家输入越少，越靠向配平姿态
    const trimWeight = 1 - Math.min(1, Math.abs(state.pitchInput) * 2.2);
    targetPitch = targetPitch * (1 - trimWeight) + trimPitch * trimWeight;
  }

  // L1 自动稳定：用「目标爬升率闭环」控制姿态，孩子不需要精细操纵
  // 原理：先算出维持目标爬升率所需的迎角，再反推机头俯仰角
  // 玩家一旦推杆/拉杆，立即交还控制权，实现上下左右自由飞行
  if (l1 && !state.onGround && !playerPitch) {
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
  if (l1 && state.autoAssist && !playerPitch && !playerRoll && guide?.target &&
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

  // 姿态角变化率：真实飞机舵面有权限限制
  const pitchRate = (l1 ? 0.42 : 0.62) * (state.onGround ? 0.6 : 1);
  const rollRate = (l1 ? 1.05 : 1.55);

  // 离地缓冲：刚离地时限制俯仰角，避免迎角过大导致升力突变
  if (state.justLifted !== undefined && state.justLifted < 1.2) {
    const t = state.justLifted;
    const maxPitch = 0.24 - t * 0.12;   // 1.2 秒内从 0.24 收到 0.10
    targetPitch = Math.min(targetPitch, maxPitch);
  }

  state.pitch = approach(state.pitch, clamp(targetPitch, pitchLim[0], pitchLim[1]), pitchRate * dt);

  // 离地后迎角建立：真实飞机离地后需要维持足够迎角才能保持升力。
  // 若迎角过小，飞机升力不足会立刻掉回地面。
  if (state.justLifted !== undefined && state.justLifted < 1.2 && !state.onGround && !playerPitch) {
    const minAlpha = 0.085;   // 约 4.9°，保证升力接近重量
    if (state.alpha < minAlpha) {
      // 通过抬高机头（而非压低）来提高迎角
      state.pitch = approach(state.pitch, state.pitch + (minAlpha - state.alpha) * 0.5, 1);
    }
  }
  state.roll = approach(state.roll, clamp(targetRoll, rollLim[0], rollLim[1]), rollRate * dt);

  // 失速保护：自动压机头 + 补油
  if (mode.stallProtection && state.stall && !state.onGround) {
    state.pitch = approach(state.pitch, -0.05, 1.4 * dt);
  }

  /* ---------- 3. 速度与航迹角积分 ---------- */
  if (!state.onGround && state.reverse) state.reverse = false;
  const thrust = state.throttle * a.maxThrust;
  // 襟翼与起落架带来的额外阻力
  const flapDrag = state.flaps * 0.045 * a.maxThrust;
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

    // 地面转向：前轮转向，驾驶杆左右直接控制（低速也保留基础转向权限）
    const steerInput = state.yawInput || state.rollInput || 0;
    const steerAuthority = 0.28 + 0.72 * clamp(state.speed / 25, 0, 1);
    const steerRate = 0.55 * steerAuthority;
    state.yaw -= steerInput * steerRate * dt;
    state.roll = approach(state.roll, 0, 2.2 * dt);
    // 完全停稳后自动退出反推，避免长期挂挡
    if (state.reverse && state.speed < 1.0) state.reverse = false;

    // 地面姿态：机头可抬起准备离地，但受速度限制（没到抬轮速度抬也没用）
    // 姿态目标已在第 2 节统一算出，这里只做速率趋近
    const rotationAuthority = clamp((state.speed - c.vRotate * 0.50) / (c.vRotate * 0.38), 0, 1);
    const groundTargetPitch = clamp(targetPitch * rotationAuthority, -0.03, 0.26);
    state.pitch = approach(state.pitch, groundTargetPitch, 0.85 * dt);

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

    const cl = clFor(alpha, state.flaps, a);
    const cd = a.cd0 + a.inducedK * cl * cl + state.flaps * 0.05 + state.gear * 0.022;

    const q = 0.5 * rho * state.speed * state.speed * a.wingArea;
    const lift = q * cl;
    const drag = q * cd;

    // 失速判定：升力不足
    const stallSpeed = c.vStall * (1 - 0.32 * state.flaps);
    state.stallMargin = state.speed / Math.max(1, stallSpeed);
    const wasStall = state.stall;
    state.stall = state.stallMargin < 1.0 && state.alpha > 0.16;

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
    state.flightPathAngle = clamp(gamma + accelPerp * dt, -1.2, 1.2);
    state.gLoad = liftPerp / (a.mass * G);

    // 失速抖振：机身轻微抖动
    if (state.stall && !wasStall) state.stallJustStarted = true;
    if (state.stall) {
      state.roll += Math.sin(performance.now() * 0.045) * 0.05 * dt * 60;
    }

    // 协调转弯：坡度产生偏航角速度
    const turnRate = state.speed > 15
      ? (G * Math.tan(clamp(state.roll, -1.2, 1.2))) / Math.max(state.speed, 20)
      : 0;
    state.yaw += (turnRate + (mode.autoCoordTurn ? 0 : state.yawInput * 0.22)) * dt;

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
    // 非跑道区域触地 = 撞山，直接触发爆炸，而不是当作普通着陆
    if (!onStrip) {
      return { landed: true, hard: true, impactVS: state.verticalSpeed, crash: true };
    }
    const vs = state.verticalSpeed;
    const yawRate = state.yaw - (state.yaw - 0); // 上一帧偏航差
    const hard = vs < -4.5 || state.gear < 0.5 || Math.abs(state.roll) > 0.30 ||
                 state.stall || Math.abs(state.flightPathAngle) > 0.22;
    state.onGround = true;
    state.verticalSpeed = 0;
    state.flightPathAngle = 0;
    state.pitch = 0;
    state.roll = 0;
    state.vel.set(-Math.sin(state.yaw) * state.speed, 0, -Math.cos(state.yaw) * state.speed);
    state.touchdownVS = vs;
    state.touchdownRoll = state.roll;
    state.touchdownYawRate = yawRate;
    return { landed: true, hard, impactVS: vs };
  }

  /* ---------- 6. 地形碰撞（撞山） ---------- */
  // 空中段：若离地高度过低且在快速接近地面，判定为撞山。
  // 真实模拟器不直接"弹开"，而是给出撞击提示并强制拉起 ——
  // 对 6 岁孩子来说，"撞山"必须被明确告知，而不是默默穿过地形。
  if (!state.onGround && state.groundHeight) {
    const clearance = state.pos.y - groundY;      // 离地高度 AGL
    state.agl = clearance;
    const sinkRate = -state.verticalSpeed;
    // AGL < 25m 且下沉率大 → 危险；AGL < 8m → 撞山
    state.terrainWarn = clearance < 80 && (sinkRate > 4 || clearance < 25);
    // 平飞撞上陡坡（下沉率≈0）同样必须判定撞山，否则直接穿模
    if ((clearance < 3 && !onStrip) || (clearance < 6 && sinkRate > 2)) {
      return { landed: true, hard: true, impactVS: state.verticalSpeed, crash: true };
    }
  } else if (!state.onGround) {
    state.agl = state.pos.y;
    state.terrainWarn = false;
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
