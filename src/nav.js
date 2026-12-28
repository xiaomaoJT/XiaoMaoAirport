import * as THREE from 'three';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const wrapPi = (a) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

/** 计算机场某条跑道的世界坐标、方向与入口 */
export function getRunwayInfo(ap, idx = 0) {
  const rws = ap.runways && ap.runways.length
    ? ap.runways
    : [{ name: `${ap.code || ap.id} 主跑道`, heading: 0, offsetX: 0, offsetZ: 0, length: ap.runwayLength || 3000, width: ap.runwayWidth || 60 }];
  const rw = rws[idx % rws.length];
  const h = ap.heading || 0;
  const H = h + (rw.heading || 0);
  const ox = rw.offsetX || 0, oz = rw.offsetZ || 0;
  const cx = ap.x + ox * Math.cos(h) + oz * Math.sin(h);
  const cz = ap.z - ox * Math.sin(h) + oz * Math.cos(h);
  const dir = new THREE.Vector3(-Math.sin(H), 0, -Math.cos(H));
  const threshold = new THREE.Vector3(cx, ap.elevation || 0, cz).addScaledVector(dir, -(rw.length || 3000) / 2);
  return { name: rw.name, cx, cz, dir, heading: H, length: rw.length || 3000, width: rw.width || 60, threshold, ap };
}

/** 列举全部机场的全部跑道（供导航与机场选择） */
export function listRunways(airports) {
  const out = [];
  for (const ap of airports || []) {
    const n = ap.runways?.length || 1;
    for (let i = 0; i < n; i++) out.push({ ap, index: i, info: getRunwayInfo(ap, i) });
  }
  return out;
}

/**
 * 距飞机最近的一条跑道（按跑道线段的水平距离，而非只比机场中心）
 * 返回 info 全部字段 + dist（到跑道段最短距离）、along / cross（沿线与侧向偏移）、
 * distToThreshold（到入口距离），供手动着陆引导与告警使用。
 */
export function nearestRunway(airports, x, z) {
  let best = null;
  for (const r of listRunways(airports)) {
    const info = r.info;
    const dx = x - info.cx, dz = z - info.cz;
    const along = dx * info.dir.x + dz * info.dir.z;
    const cross = -dx * info.dir.z + dz * info.dir.x;
    const clamped = clamp(along, -info.length / 2, info.length / 2);
    const dist = Math.hypot(dx - clamped * info.dir.x, dz - clamped * info.dir.z);
    if (!best || dist < best.dist) {
      best = {
        ...info,
        dist, along, cross, index: r.index,
        distToThreshold: Math.hypot(x - info.threshold.x, z - info.threshold.z)
      };
    }
  }
  return best;
}

/**
 * 自动飞行导航：无限巡航、自动掉头、自动降落（对准跑道 + 下滑道 + 接地刹车）
 * 直接写入 physics 的操纵输入，手动操纵时自动让位。
 */
export class NavController {
  constructor(getAirports, getHeight) {
    this.getAirports = getAirports;
    this.getHeight = getHeight;
  }

  _runway(state) {
    // 一键就近降落：使用临时平坦安全区构造等效跑道
    const spot = state?.nav?.landingSpot;
    if (spot) {
      const dir = new THREE.Vector3(-Math.sin(spot.yaw), 0, -Math.cos(spot.yaw));
      const threshold = new THREE.Vector3(spot.x, spot.y, spot.z).addScaledVector(dir, -700);
      return {
        name: spot.name, dir, heading: spot.yaw, length: 1400, width: 90,
        threshold, ap: { elevation: spot.y, code: 'FLAT', name: spot.name }
      };
    }
    const list = listRunways(this.getAirports());
    const r = list.find(x => x.ap.id === state.nav?.targetAirport && x.index === state.nav?.targetRunway)
      || list[0];
    if (r) {
      state.nav.targetAirport = r.ap.id;
      state.nav.targetRunway = r.index;
    }
    return r?.info || null;
  }

  /** 无限巡航：持续引导飞往目标机场跑道，不限距离与时间 */
  startCruise(state, airportId, runwayIdx = 0, autoland = false) {
    if (!state?.nav) return false;
    state.nav.mode = 'cruise';
    state.nav.phase = autoland ? 'enroute' : 'cruise';
    state.nav.targetAirport = airportId || state.nav.targetAirport;
    state.nav.targetRunway = runwayIdx ?? 0;
    state.nav.autoland = !!autoland;
    delete state.nav.landingSpot;
    state.nav.message = '自动导航已接通';
    return true;
  }

  /** 一键自动掉头 180° */
  startTurnaround(state) {
    if (!state?.nav) return false;
    state.nav.mode = 'turn';
    state.nav.phase = 'turn';
    state.nav.targetYaw = wrapPi(state.yaw + Math.PI);
    delete state.nav.landingSpot;
    state.nav.message = '自动掉头中';
    return true;
  }

  /** 一键就近降落：飞向附近最近平坦点并自动对准、下滑、接地刹停 */
  startQuickLand(state, spot) {
    if (!state?.nav || !spot) return false;
    state.nav.mode = 'land';
    state.nav.phase = 'quick';
    state.nav.autoland = true;
    state.nav.landingSpot = { ...spot, yaw: state.yaw };
    state.nav.message = `就近降落 → ${spot.name}`;
    return true;
  }

  cancel(state) {
    if (!state?.nav) return;
    state.nav.mode = 'off';
    state.nav.phase = '';
    state.nav.message = '';
    delete state.nav.landingSpot;
    delete state.nav._selfInput;
    state.pitchInput = 0;
    state.rollInput = 0;
    state.yawInput = 0;
    state.manualInput = false;
    if (state.onGround) state.brakes = false;
  }

  /** 在 stepFlight 之前调用，设置本帧操纵输入 */
  update(state, dt) {
    const nav = state?.nav;
    if (!nav || nav.mode === 'off') return null;
    // 手动操纵优先：只认玩家摇杆/方向舵的真实输入，
    // 不把自动驾驶上一帧写入 pitchInput/rollInput 误判成「手动接管」。
    const manual = state.manualInput || (!nav._selfInput && (
      Math.abs(state.pitchInput) > 0.12 || Math.abs(state.rollInput) > 0.12 ||
      Math.abs(state.yawInput || 0) > 0.12));
    if (manual) {
      const msg = '已交还手动操纵';
      this.cancel(state);
      return msg;
    }
    nav._selfInput = true;
    const rw = this._runway(state);
    if (!rw) { this.cancel(state); return null; }

    if (nav.mode === 'turn') {
      if (state.onGround) {
        // 地面掉头：慢速满舵 + 小油门
        state.throttle = 0.18;
        state.brakes = false;
        const dyaw = wrapPi(nav.targetYaw - state.yaw);
        state.rollInput = clamp(-dyaw * 2.2, -1, 1);
        state.yawInput = clamp(-dyaw * 1.5, -0.7, 0.7);
        if (Math.abs(dyaw) < 0.10) { this.cancel(state); return '掉头完成'; }
      } else {
        const dyaw = wrapPi(nav.targetYaw - state.yaw);
        state.rollInput = clamp(-dyaw * 2.4, -1, 1);
        state.yawInput = 0;
        state.pitchInput = clamp((state.altHold || 350) - state.pos.y, -0.4, 0.4) * 0.02
          - state.flightPathAngle * 0.8;
        state.throttle = clamp(0.55 + (110 - state.speed) * 0.006, 0.3, 0.95);
        if (Math.abs(dyaw) < 0.12) { this.cancel(state); return '掉头完成'; }
      }
      nav.message = state.onGround ? '地面掉头中' : '空中掉头中';
      return nav.message;
    }

    const px = state.pos.x, py = state.pos.y, pz = state.pos.z;

    // 一键就近降落：直飞最近平坦区，按距离自动下降，抵近后拉平、接地、刹停
    if (nav.landingSpot && nav.phase !== 'flare' && nav.phase !== 'rollout') {
      const spot = nav.landingSpot;
      const dx = spot.x - px, dz = spot.z - pz;
      const dist = Math.hypot(dx, dz);
      const desiredYaw = Math.atan2(-dx, -dz);
      const dyaw = wrapPi(desiredYaw - state.yaw);
      state.gear = 1;
      state.flaps = 1;
      state.brakes = false;
      state.reverse = false;
      state.rollInput = clamp(-dyaw * 2.2, -0.7, 0.7);
      const agl = py - spot.y;
      // 以「目标下沉率」闭环控制俯仰：高空快速下降、近地柔和拉平，避免猛扎地面
      const maxSink = agl > 150 ? 22 : agl > 80 ? 10 : agl > 35 ? 5 : 2.5;
      const targetVS = clamp(-Math.max(0, agl - 5) * 0.12, -maxSink, 2);
      state.pitchInput = clamp((targetVS - state.verticalSpeed) * 0.22 - state.flightPathAngle * 0.3, -0.55, 0.55);
      const wantSpd = state.config.vApproach * 1.05;
      state.throttle = clamp(0.22 + (wantSpd - state.speed) * 0.008, 0.05, 0.75);
      nav.message = `一键降落 → ${spot.name} · ${Math.round(dist)} 米`;
      if ((dist < 480 && agl < 95) || (dist < 300 && agl < 120)) {
        nav.phase = 'flare';
        nav.message = '一键降落 · 拉平接地';
      }
      return nav.message;
    }

    // 一键降落的拉平段：儿童向柔和接地辅助，限制下沉率并缓慢减速，杜绝重摔
    if (nav.landingSpot && nav.phase === 'flare') {
      const spot = nav.landingSpot;
      const dx = spot.x - px, dz = spot.z - pz;
      const desiredYaw = Math.atan2(-dx, -dz);
      const dyaw = wrapPi(desiredYaw - state.yaw);
      state.gear = 1;
      state.flaps = 1;
      state.spoiler = true;
      state.throttle = 0;
      state.brakes = false;
      state.reverse = false;
      state.rollInput = clamp(-dyaw * 0.9, -0.28, 0.28);
      state.yawInput = clamp(-dyaw * 0.3, -0.2, 0.2);
      state.pitchInput = 0.18;
      state.speed = Math.max(34, state.speed - 9 * dt);
      const groundY = this.getHeight ? this.getHeight(px, pz) : spot.y;
      const agl = py - groundY;
      const maxSink = agl > 25 ? 3.2 : 1.8;
      if (state.verticalSpeed < -maxSink) {
        state.pos.y += (-maxSink - state.verticalSpeed) * dt;
        state.verticalSpeed = -maxSink;
      }
      nav.message = '一键降落 · 拉平接地';
      if (state.onGround) { nav.phase = 'rollout'; nav.message = '接地减速'; }
      return nav.message;
    }
    const approach = rw.threshold.clone().addScaledVector(rw.dir, -3200);
    const target = nav.phase === 'enroute' || nav.phase === 'cruise' ? approach : rw.threshold.clone().addScaledVector(rw.dir, 1200);
    const dx = target.x - px, dz = target.z - pz;
    const dist = Math.hypot(dx, dz);
    const desiredYaw = Math.atan2(-dx, -dz);
    const dyaw = wrapPi(desiredYaw - state.yaw);
    const gY = this.getHeight ? this.getHeight(px, pz) : 0;

    if (nav.mode === 'cruise') {
      const alt = Math.max(rw.ap.elevation + 550, gY + 400);
      state.rollInput = clamp(-dyaw * 2.0, -0.9, 0.9);
      state.pitchInput = clamp((alt - py) * 0.010 - state.flightPathAngle * 1.6, -0.7, 0.7);
      state.throttle = clamp(0.62 + (state.config.vCruise * 0.72 - state.speed) * 0.006, 0.3, 1);
      state.brakes = false; state.reverse = false;
      if (state.gear > 0.5 && py > gY + 220) state.gear = 0;
      nav.message = `导航 → ${rw.ap.code} ${rw.name} · ${(dist / 1000).toFixed(1)} 公里`;
      if (nav.autoland && dist < 2200) {
        nav.phase = 'align';
        nav.mode = 'land';
      }
      return nav.message;
    }

    /* ===== 自动降落 ===== */
    state.gear = 1;
    state.brakes = false;
    state.reverse = false;
    const alignDist = Math.hypot(approach.x - px, approach.z - pz);
    const toTh = rw.threshold.clone().sub(new THREE.Vector3(px, 0, pz));
    const along = -(toTh.x * rw.dir.x + toTh.z * rw.dir.z); // 距入口的沿航道距离（正=未到入口）
    const cross = toTh.x * (-rw.dir.z) + toTh.z * rw.dir.x;

    if (nav.phase === 'align') {
      // 先飞向 3.2km 进近点，同时下降到跑道上方 320m
      const targetAlt = rw.ap.elevation + 320;
      state.rollInput = clamp(-dyaw * 2.0, -0.8, 0.8);
      state.pitchInput = clamp((targetAlt - py) * 0.010 - state.flightPathAngle * 1.6, -0.6, 0.6);
      const wantSpd = state.config.vApproach * 1.35;
      state.throttle = clamp(0.48 + (wantSpd - state.speed) * 0.006, 0.2, 0.9);
      state.flaps = 0.34;
      nav.message = `进近对准 ${rw.ap.code} ${rw.name} · ${(dist / 1000).toFixed(1)} 公里`;
      if (alignDist < 900 || (along > 600 && along < 3600 && Math.abs(cross) < 320)) {
        nav.phase = 'glide';
      }
      return nav.message;
    }

    if (nav.phase === 'glide') {
      // 3° 下滑道：沿跑道入口前 1.2km 处指向跑道中心
      const aim = rw.threshold.clone().addScaledVector(rw.dir, 900);
      const aimYaw = Math.atan2(-(aim.x - px), -(aim.z - pz));
      const aDyaw = wrapPi(aimYaw - state.yaw);
      state.rollInput = clamp(-aDyaw * 1.8 - cross * 0.0008, -0.65, 0.65);
      const glideAlt = rw.ap.elevation + Math.max(0, along) * 0.055 + 12;
      state.pitchInput = clamp((glideAlt - py) * 0.022 - state.flightPathAngle * 1.8, -0.6, 0.6);
      const wantSpd = state.config.vApproach * 1.06;
      state.throttle = clamp(0.36 + (wantSpd - state.speed) * 0.008, 0.12, 0.85);
      state.flaps = 0.66;
      nav.message = `下滑道 ${rw.ap.code} ${rw.name} · ${Math.max(0, Math.round(py - rw.ap.elevation))} 米`;
      if (py - gY < 16 && along < 500) nav.phase = 'flare';
      return nav.message;
    }

    if (nav.phase === 'flare') {
      state.pitchInput = 0.22;
      state.throttle = 0.10;
      state.rollInput = clamp(-dyaw * 1.2, -0.35, 0.35);
      state.flaps = 1;
      nav.message = '拉平接地';
      if (state.onGround) { nav.phase = 'rollout'; nav.message = '接地减速'; }
      return nav.message;
    }

    if (nav.phase === 'rollout') {
      state.throttle = 0;
      state.brakes = true;
      state.reverse = state.speed > 8;
      state.pitchInput = 0;
      state.rollInput = 0;
      nav.message = '自动刹车减速';
      if (state.speed < 2.5) {
        this.cancel(state);
        return '自动降落完成';
      }
      return nav.message;
    }
    return null;
  }
}
