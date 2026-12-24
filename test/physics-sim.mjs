/**
 * 飞行物理离线仿真：不依赖浏览器渲染，直接验证物理模型正确性
 * 运行：node test/physics-sim.mjs
 */
import { createFlightState, stepFlight, aeroFor, getHeadingDeg } from '../src/physics.js';
import { PLANES, MODES } from '../src/config.js';

function simulate(plane, mode, seconds, controls) {
  const s = createFlightState(plane, { x: 0, y: 0, z: 1200 });
  s.mode = mode;
  const dt = 1 / 120;
  const steps = Math.round(seconds / dt);
  const log = [];
  let landed = null;

  for (let i = 0; i < steps; i++) {
    const t = i * dt;
    controls?.(s, t);
    const guide = { phase: s.__phase, target: s.__target };
    const res = stepFlight(s, mode, dt, guide);
    if (res.landed) { landed = { t: +t.toFixed(2), vs: +res.impactVS.toFixed(2), hard: res.hard }; }

    if (i % Math.round(1 / dt) === 0) {
      log.push({
        t: +t.toFixed(1),
        kt: Math.round(s.speed * 1.94384),
        alt: +s.pos.y.toFixed(1),
        vs: +s.verticalSpeed.toFixed(2),
        pitch: +s.pitch.toFixed(3),
        gamma: +s.flightPathAngle.toFixed(3),
        alpha: +s.alpha.toFixed(3),
        stall: s.stall ? 'Y' : '-',
        gnd: s.onGround ? 'G' : '-',
        thr: +s.throttle.toFixed(2)
      });
    }
  }
  return { log, landed, final: s };
}

function printTable(title, log) {
  console.log('\n' + title);
  console.log('  t(s)  kt    alt(m)  vs(m/s)  pitch   gamma   alpha  stall gnd thr');
  for (const r of log) {
    console.log(
      `  ${String(r.t).padStart(5)} ${String(r.kt).padStart(4)} ${String(r.alt).padStart(8)} ` +
      `${String(r.vs).padStart(7)} ${String(r.pitch).padStart(7)} ${String(r.gamma).padStart(7)} ` +
      `${String(r.alpha).padStart(6)}  ${r.stall}    ${r.gnd}  ${r.thr}`
    );
  }
}

const A320 = PLANES[0];
const L1 = MODES.L1;
const L2 = MODES.L2;
const L3 = MODES.L3;

console.log('============================================');
console.log('A320 气动参数：', aeroFor(A320));
console.log('============================================');

/* --- 测试 1：L1 手动满油门 + 姿态辅助起飞 --- */
{
  const r = simulate(A320, L1, 40, (s, t) => {
    s.throttle = 1;
    s.__phase = s.onGround ? 'ready' : (s.pos.y < 300 ? 'climb' : 'cruise');
  });
  printTable('【测试1】L1 手动满油门：能否起飞并爬升', r.log);
  console.log('  结果：', r.landed ? `接地 t=${r.landed.t}s vs=${r.landed.vs}` : '未接地（持续飞行）');
  console.log(`  30s 后：高度 ${r.final.pos.y.toFixed(0)}m，速度 ${(r.final.speed * 1.94384).toFixed(0)}kt`);
}

/* --- 测试 2：L2 手动油门起飞 + 拉杆 --- */
{
  const r = simulate(A320, L2, 45, (s, t) => {
    if (s.onGround) {
      s.throttle = 1;
      // 速度到 70 m/s 后开始拉杆
      s.pitchInput = s.speed > 70 ? Math.min(1, (s.speed - 70) / 12) : 0;
    } else {
      s.pitchInput = s.pos.y < 400 ? 0.12 : 0.03;
    }
    s.__phase = s.onGround ? 'takeoff' : (s.pos.y < 300 ? 'climb' : 'cruise');
  });
  printTable('【测试2】L2 手动油门 + 拉杆起飞', r.log);
  console.log('  结果：', r.landed ? `接地 t=${r.landed.t}s vs=${r.landed.vs}` : '未接地（持续飞行）');
  console.log(`  45s 后：高度 ${r.final.pos.y.toFixed(0)}m，速度 ${(r.final.speed * 1.94384).toFixed(0)}kt`);
}

/* --- 测试 3：巡航配平（能否稳住高度） --- */
{
  const r = simulate(A320, L2, 30, (s, t) => {
    s.throttle = 0.62;
    s.pitchInput = 0;
    s.__phase = 'cruise';
  });
  printTable('【测试3】巡航配平测试（油门 0.62，无输入）', r.log.slice(0, 16));
}

/* --- 测试 4：失速测试（急拉杆） --- */
{
  const r = simulate(A320, L3, 25, (s, t) => {
    s.throttle = t > 6 ? 0.15 : 1;
    s.pitchInput = t > 6 ? 1 : 0.3;
    s.__phase = 'cruise';
  });
  printTable('【测试4】失速测试（收油门 + 猛拉杆）', r.log.slice(0, 20));
}

/* --- 测试 5：所有机型基本健全性 --- */
console.log('\n【测试5】全机型 60 秒起飞健全性检查（关闭自动：手动油门+襟翼+拉杆）');
for (const p of PLANES) {
  const r = simulate(p, L1, 60, (s) => {
    s.throttle = 1;
    if (s.onGround && s.flaps < 0.34) s.flaps = 0.34;
    if (s.onGround && s.speed > p.vRotate * 1.04) s.pitchInput = 0.72;
    else if (!s.onGround) s.pitchInput = 0.50;
    else s.pitchInput = 0;
    s.__phase = s.onGround ? 'ready' : (s.pos.y < 300 ? 'climb' : 'cruise');
  });
  const ok = !r.landed && r.final.pos.y > 80;
  console.log(
    `  ${ok ? '✓' : '✗'} ${p.name.padEnd(14)} ` +
    `60s后 高度=${r.final.pos.y.toFixed(0).padStart(5)}m ` +
    `速度=${(r.final.speed * 1.94384).toFixed(0).padStart(4)}kt ` +
    `vs=${r.final.verticalSpeed.toFixed(1).padStart(5)}m/s ` +
    `stall=${r.final.stall ? 'YES' : 'no'}` +
    (r.landed ? `  [接地 t=${r.landed.t}s]` : '')
  );
}

/* --- 测试 6：刹车与反推减速 --- */
{
  const s = createFlightState(A320, { x: 0, y: 0, z: 1200 });
  s.throttle = 0; s.speed = 60;
  for (let i = 0; i < 120; i++) stepFlight(s, L2, 1/120);
  const coast = s.speed;
  const s2 = createFlightState(A320, { x: 0, y: 0, z: 1200 });
  s2.throttle = 0; s2.speed = 60; s2.brakes = true;
  for (let i = 0; i < 120; i++) stepFlight(s2, L2, 1/120);
  const braked = s2.speed;
  const s3 = createFlightState(A320, { x: 0, y: 0, z: 1200 });
  s3.throttle = 0; s3.speed = 60; s3.reverse = true;
  for (let i = 0; i < 120; i++) stepFlight(s3, L2, 1/120);
  const reversed = s3.speed;
  console.log('\n【测试6】1秒减速对比（起始 60m/s）：',
    `自然滑行 ${coast.toFixed(1)}m/s | 刹车 ${braked.toFixed(1)}m/s | 反推 ${reversed.toFixed(1)}m/s`);
}

/* --- 测试 7：关闭自动后零隐式自动行为 --- */
{
  const s = createFlightState(A320, { x: 0, y: 0, z: 1200 });
  s.throttle = 1;
  for (let i = 0; i < 120 * 40; i++) stepFlight(s, L1, 1 / 120, { phase: 'climb' });
  const noAuto = {
    flaps: s.flaps,
    onGround: s.onGround,
    pitch: +s.pitch.toFixed(3),
    throttle: s.throttle
  };
  // 打开辅助时，同样的满油门应能自动抬轮与放襟翼
  const a = createFlightState(A320, { x: 0, y: 0, z: 1200 });
  a.throttle = 1;
  a.autoAssist = true;
  for (let i = 0; i < 120 * 40; i++) stepFlight(a, L1, 1 / 120, { phase: 'climb' });
  const withAuto = {
    flaps: a.flaps,
    onGround: a.onGround,
    pitch: +a.pitch.toFixed(3)
  };
  const ok = noAuto.flaps === 0 && noAuto.onGround && noAuto.pitch < 0.02 &&
             withAuto.flaps >= 0.34 && !withAuto.onGround;
  console.log('\n【测试7】自动辅助开关隔离：', ok ? '✓ 通过' : '✗ 失败',
    '\n  关闭自动(40s满油门):', JSON.stringify(noAuto),
    '\n  开启自动(40s满油门):', JSON.stringify(withAuto));
  if (!ok) process.exitCode = 1;
}

/* --- 测试 8：拟真进阶（自动驾驶 HDG/ALT/SPD、燃油、超速、ILS） --- */
{
  const s = createFlightState(A320, { x: 0, y: 600, z: 1200 });
  s.onGround = false;
  s.speed = 120;
  s.throttle = 0.6;
  s.flightPathAngle = 0;
  s.vel.set(0, 0, -120);
  s.autopilot = { on: true, hdg: true, alt: true, spd: true, targetHdg: 90, targetAlt: 900, targetSpd: 130 };
  for (let i = 0; i < 120 * 70; i++) {
    const r = stepFlight(s, L3, 1 / 120);
    if (r.crash) break;
  }
  const hdg = (getHeadingDeg(s.yaw) + 360) % 360;
  const apOk = Math.abs(hdg - 90) < 12 && Math.abs(s.pos.y - 900) < 60 &&
               Math.abs(s.speed - 130) < 10 && s.fuel < 1;
  console.log('\n【测试8】自动驾驶 + 燃油：', apOk ? '✓ 通过' : '✗ 失败',
    `\n  HDG=${hdg.toFixed(0)}°(目标90°) ALT=${s.pos.y.toFixed(0)}m(目标900m) ` +
    `SPD=${s.speed.toFixed(0)}m/s(目标130m/s) FUEL=${(s.fuel * 100).toFixed(1)}%`);

  const g = createFlightState(A320, { x: 120, y: 300, z: 5000 });
  g.onGround = false; g.speed = 90; g.throttle = 0.3;
  g.ilsTarget = { x: 0, z: 2000, heading: 0, elevation: 0 };
  stepFlight(g, L3, 1 / 120);
  const ilsOk = g.ils?.active && g.ils.loc > 0 && g.ils.gs > 0;
  console.log('【测试8b】ILS 航向道/下滑道偏差：', ilsOk ? '✓ 通过' : '✗ 失败',
    '\n ', JSON.stringify(g.ils));
  if (!apOk || !ilsOk) process.exitCode = 1;
}
