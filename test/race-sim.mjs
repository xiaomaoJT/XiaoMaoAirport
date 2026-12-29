import assert from 'node:assert/strict';
import { stepKinematics, pickNitroTier, triggerNitro, advanceCheckpoints, NITRO_TIERS } from '../src/race.js';
import { RACE_CARS } from '../src/config.js';

const cfg = RACE_CARS.find(c => c.id === 'race-formula');
const fresh = () => ({
  speed: 0, yaw: 0, velYaw: 0, slip: 0, drifting: false, driftTime: 0,
  nitro: 0, nitroTier: 0, nitroTimer: 0, nitroCount: 0, driftScore: 0, justExitedDrift: null,
  miniBoostQueue: 0, miniBoostTimer: 0, miniBoostTier: 0, driftGrace: 0, combo: 0
});
const dt = 1 / 60;

// 1. 直线加速：不超极速，倒车有下限
{
  const s = fresh();
  for (let i = 0; i < 600; i++) stepKinematics(s, { dx: 0, dy: 1 }, cfg, dt);
  assert.ok(s.speed > cfg.maxSpeed * 0.95 && s.speed <= cfg.maxSpeed + 1e-6, `极速异常 ${s.speed}`);
  assert.equal(s.slip, 0);
  assert.equal(s.nitro, 0);
}
{
  const s = fresh();
  for (let i = 0; i < 120; i++) stepKinematics(s, { dx: 0, dy: -1 }, cfg, dt);
  assert.ok(s.speed >= -cfg.maxSpeed * 0.22 - 1e-6 && s.speed < 0, '倒车限速异常');
}

// 2. 手刹漂移：进入 12°~55° 侧滑，累计集气与漂移分
{
  const s = fresh();
  for (let i = 0; i < 120; i++) stepKinematics(s, { dx: 0, dy: 1 }, cfg, dt);
  let peakSlip = 0;
  for (let i = 0; i < 90; i++) {
    stepKinematics(s, { dx: 1, dy: 1, handbrake: true }, cfg, dt);
    peakSlip = Math.max(peakSlip, Math.abs(s.slip));
    assert.ok(s.drifting || i < 25, `第 ${i} 帧应处于漂移态`);
  }
  const wrap = (a) => { while (a > Math.PI) a -= Math.PI * 2; while (a < -Math.PI) a += Math.PI * 2; return a; };
  assert.ok(s.slip > 0 && wrap(s.velYaw - s.yaw) > 0, '右转侧滑方向错误');
  assert.ok(peakSlip >= 0.21 && peakSlip <= 1.10, `侧滑角越界 ${peakSlip * 180 / Math.PI}°`);
  assert.ok(s.nitro > 10, `漂移集气不足 ${s.nitro}`);
  assert.ok(s.driftScore > 40, `漂移分不足 ${s.driftScore}`);
}

// 3. 出弯回正：触发完美出弯奖励
{
  const s = fresh();
  for (let i = 0; i < 120; i++) stepKinematics(s, { dx: 0, dy: 1 }, cfg, dt);
  for (let i = 0; i < 60; i++) stepKinematics(s, { dx: 1, dy: 1, handbrake: true }, cfg, dt);
  const before = s.nitro;
  let bonus = null;
  for (let i = 0; i < 90 && !bonus; i++) {
    stepKinematics(s, { dx: 0, dy: 1, handbrake: false }, cfg, dt);
    if (s.justExitedDrift) bonus = s.justExitedDrift;
  }
  assert.ok(bonus, '未触发完美出弯');
  assert.ok(s.nitro > before + bonus.bonus - 1, '完美出弯未补充集气');
  assert.equal(s.driftTime, 0);
  for (let i = 0; i < 40; i++) stepKinematics(s, { dx: 0, dy: 1, handbrake: false }, cfg, dt);
  assert.ok(Math.abs(s.slip) < 0.05, `回正后侧滑未收敛 ${s.slip}`);
}

// 4. 三段氮气：档位判定、扣气、喷射期极速提升、到期复位
{
  assert.equal(pickNitroTier(10), null);
  assert.equal(pickNitroTier(25).tier, 1);
  assert.equal(pickNitroTier(60).tier, 2);
  assert.equal(pickNitroTier(100).tier, 3);
  const s = fresh();
  s.nitro = 100;
  const t = triggerNitro(s);
  assert.equal(t.tier, 3);
  assert.equal(s.nitro, 0);
  assert.equal(s.nitroTimer, NITRO_TIERS[2].duration);
  assert.equal(s.nitroCount, 1);
  let peak = 0;
  for (let i = 0; i < 600; i++) {
    stepKinematics(s, { dx: 0, dy: 1 }, cfg, dt);
    peak = Math.max(peak, s.speed);
  }
  assert.ok(peak > cfg.maxSpeed * 1.45, `三段氮气极速提升不足 ${peak}`);
  assert.equal(s.nitroTimer, 0);
  assert.equal(s.nitroTier, 0);
  assert.equal(triggerNitro(s), null);
}

// 5. 顺序检查点：正常推进 / 逆行忽略 / 偏离赛道忽略 / 完成一圈
{
  const L = 3900, N = 12;
  const p = { cpIndex: 0 };
  const r1 = advanceCheckpoints(p, 0, L / N + 3, 5, L, N);
  assert.equal(r1.passed, 1);
  assert.equal(p.cpIndex, 1);
  const r2 = advanceCheckpoints(p, L / N + 3, L / N - 4, 5, L, N);
  assert.equal(r2.passed, 0, '逆行不应推进检查点');
  const r3 = advanceCheckpoints(p, L / N, 2 * L / N + 3, 40, L, N);
  assert.equal(r3.passed, 0, '偏离赛道不应推进检查点');
  // 依次走完剩余 11 个检查点（含起终点）
  for (let k = 2; k <= N; k++) {
    const prev = (k - 1) / N * L, cur = (k === N ? 2 : k / N * L + 3);
    const r = advanceCheckpoints(p, prev % L, cur % L, 4, L, N);
    assert.equal(r.passed, 1, `第 ${k} 个检查点未命中`);
    if (k === N) assert.equal(r.lapDone, true, '跨越起终点应完成一圈');
  }
  assert.equal(p.cpIndex, 0);
}

// 6. 起漂干脆 + 集气提速：≤0.12s 进入有效漂移，1 秒漂移攒够 1 段以上氮气
{
  const s = fresh();
  for (let i = 0; i < 120; i++) stepKinematics(s, { dx: 0, dy: 1 }, cfg, dt);
  let enter = -1;
  for (let i = 0; i < 90; i++) {
    stepKinematics(s, { dx: 1, dy: 1, handbrake: true }, cfg, dt);
    if (enter < 0 && s.drifting) enter = i;
  }
  assert.ok(enter >= 0 && enter <= 7, `起漂不够干脆：第 ${enter} 帧才进入漂移`);
  assert.ok(s.nitro > 25, `1.5s 漂移集气偏低 ${s.nitro}`);
}

// 7. 短漂出弯自动小喷：不消耗氮气槽，瞬时提速并进入小喷计时
{
  const s = fresh();
  for (let i = 0; i < 120; i++) stepKinematics(s, { dx: 0, dy: 1 }, cfg, dt);
  for (let i = 0; i < 28; i++) stepKinematics(s, { dx: 1, dy: 1, handbrake: true }, cfg, dt);
  const nitroBefore = s.nitro, speedBefore = s.speed;
  let exit = null;
  for (let i = 0; i < 80 && !exit; i++) {
    stepKinematics(s, { dx: 0, dy: 1, handbrake: false }, cfg, dt);
    if (s.justExitedDrift) exit = s.justExitedDrift;
  }
  assert.ok(exit && exit.miniBoost === 1, '短漂未触发 1 段小喷');
  assert.equal(s.justMiniBoost, 1, '小喷事件未触发');
  assert.ok(s.miniBoostTimer > 0 && s.speed > speedBefore, '小喷未瞬时提速');
  assert.ok(s.nitro > nitroBefore, '出弯未奖励集气');
}

// 8. 长漂出弯双喷：两段小喷自动接续
{
  const s = fresh();
  for (let i = 0; i < 120; i++) stepKinematics(s, { dx: 0, dy: 1 }, cfg, dt);
  for (let i = 0; i < 75; i++) stepKinematics(s, { dx: 1, dy: 1, handbrake: true }, cfg, dt);
  let exit = null;
  for (let i = 0; i < 80 && !exit; i++) {
    stepKinematics(s, { dx: 0, dy: 1, handbrake: false }, cfg, dt);
    if (s.justExitedDrift) exit = s.justExitedDrift;
  }
  assert.ok(exit && exit.miniBoost === 2, '长漂未触发双喷');
  assert.equal(s.justMiniBoost, 1, '双喷第一段未触发');
  let second = 0;
  for (let i = 0; i < 60 && !second; i++) {
    stepKinematics(s, { dx: 0, dy: 1 }, cfg, dt);
    if (s.justMiniBoost === 2) second = s.justMiniBoost;
  }
  assert.equal(second, 2, '双喷第二段未自动接续');
}

// 9. 连漂：0.55 秒宽限内接第二次有效漂移，combo 递增并触发双喷
{
  const s = fresh();
  for (let i = 0; i < 120; i++) stepKinematics(s, { dx: 0, dy: 1 }, cfg, dt);
  for (let i = 0; i < 26; i++) stepKinematics(s, { dx: 1, dy: 1, handbrake: true }, cfg, dt);
  for (let i = 0; i < 20; i++) stepKinematics(s, { dx: 0, dy: 1 }, cfg, dt); // 出弯回正
  assert.equal(s.combo, 1);
  assert.ok(s.driftGrace > 0, '连漂宽限期未开启');
  for (let i = 0; i < 26; i++) stepKinematics(s, { dx: 1, dy: 1, handbrake: true }, cfg, dt);
  let exit = null;
  for (let i = 0; i < 80 && !exit; i++) {
    stepKinematics(s, { dx: 0, dy: 1, handbrake: false }, cfg, dt);
    if (s.justExitedDrift) exit = s.justExitedDrift;
  }
  assert.ok(exit && exit.combo >= 2 && exit.miniBoost === 2, '连漂未叠加 combo/双喷');
}

// 10. 漂移保速：持续手刹漂移速度不低于同期直线速度的 92%
{
  const a = fresh(), b = fresh();
  for (let i = 0; i < 120; i++) { stepKinematics(a, { dx: 0, dy: 1 }, cfg, dt); stepKinematics(b, { dx: 0, dy: 1 }, cfg, dt); }
  for (let i = 0; i < 45; i++) {
    stepKinematics(a, { dx: 1, dy: 1, handbrake: true }, cfg, dt);
    stepKinematics(b, { dx: 0, dy: 1 }, cfg, dt);
  }
  assert.ok(a.speed >= b.speed * 0.92, `漂移掉速过多 ${a.speed} vs ${b.speed}`);
}

// 11. 不点漂移键时，满舵转弯也不得甩尾/集气/小喷
{
  const s = fresh();
  for (let i = 0; i < 120; i++) stepKinematics(s, { dx: 0, dy: 1 }, cfg, dt);
  for (let i = 0; i < 180; i++) {
    stepKinematics(s, { dx: 1, dy: 1, handbrake: false }, cfg, dt);
    assert.equal(s.drifting, false, `第 ${i} 帧未点漂移却进入漂移态`);
    assert.equal(s.nitro, 0, '普通转弯不应集气');
    assert.equal(s.driftScore, 0, '普通转弯不应得漂移分');
    assert.equal(s.justExitedDrift, null);
    assert.equal(s.justMiniBoost, 0);
    assert.equal(s.miniBoostQueue, 0);
    assert.ok(Math.abs(s.slip) < 1e-6, `普通转弯出现侧滑 ${s.slip}`);
  }
}

// 12. 按住漂移键但不打方向，也不应起漂
{
  const s = fresh();
  for (let i = 0; i < 120; i++) stepKinematics(s, { dx: 0, dy: 1 }, cfg, dt);
  for (let i = 0; i < 60; i++) stepKinematics(s, { dx: 0, dy: 1, handbrake: true }, cfg, dt);
  assert.equal(s.drifting, false);
  assert.equal(s.slip, 0);
  assert.equal(s.nitro, 0);
}

console.log('RACE SIM TEST PASS · 直线/手刹起漂/普通转弯不漂移/集气/小喷/双喷/连漂/保速/氮气/检查点全部通过');
