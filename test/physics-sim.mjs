/**
 * 飞行物理离线仿真：不依赖浏览器渲染，直接验证物理模型正确性
 * 运行：node test/physics-sim.mjs
 */
import { createFlightState, stepFlight, aeroFor } from '../src/physics.js';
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

/* --- 测试 1：L1 全自动起飞 --- */
{
  const r = simulate(A320, L1, 40, (s, t) => {
    s.__phase = s.onGround ? 'ready' : (s.pos.y < 300 ? 'climb' : 'cruise');
  });
  printTable('【测试1】L1 自动模式：能否自行起飞并爬升', r.log);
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
console.log('\n【测试5】全机型 45 秒起飞健全性检查（L1 自动模式）');
for (const p of PLANES) {
  const r = simulate(p, L1, 45, (s) => {
    s.__phase = s.onGround ? 'ready' : (s.pos.y < 300 ? 'climb' : 'cruise');
  });
  const ok = !r.landed && r.final.pos.y > 80;
  console.log(
    `  ${ok ? '✓' : '✗'} ${p.name.padEnd(14)} ` +
    `45s后 高度=${r.final.pos.y.toFixed(0).padStart(5)}m ` +
    `速度=${(r.final.speed * 1.94384).toFixed(0).padStart(4)}kt ` +
    `vs=${r.final.verticalSpeed.toFixed(1).padStart(5)}m/s ` +
    `stall=${r.final.stall ? 'YES' : 'no'}` +
    (r.landed ? `  [接地 t=${r.landed.t}s]` : '')
  );
}
