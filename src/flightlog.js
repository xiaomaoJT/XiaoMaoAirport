/**
 * 飞行日志、成绩卡与回放数据
 *
 * 每 0.25 秒采样一条精简轨迹（10 个数字），一次 5 分钟飞行约 1200 条 ≈ 60KB，
 * 内存与性能开销极低；任务结束可导出 CSV 日志、PNG 成绩卡，并可按轨迹回放。
 */

const SAMPLE_DT = 0.25;

export function createFlightLog(meta = {}) {
  return {
    meta: { ...meta, date: new Date().toISOString() },
    samples: [],
    events: [],
    maxAlt: 0,
    maxSpeed: 0,
    distance: 0,
    lastSample: -1,
    lastPos: null
  };
}

/** 采样飞行轨迹；返回 true 表示新增一条记录 */
export function sampleFlight(log, t, s) {
  if (!log) return false;
  const y = Math.max(0, s.pos.y);
  if (y > log.maxAlt) log.maxAlt = y;
  if (s.speed > log.maxSpeed) log.maxSpeed = s.speed;
  if (log.lastPos) {
    const d = Math.hypot(s.pos.x - log.lastPos.x, s.pos.z - log.lastPos.z);
    if (d < 400) log.distance += d; // 过滤异常跳变
  }
  log.lastPos = { x: s.pos.x, z: s.pos.z };
  if (t - log.lastSample < SAMPLE_DT) return false;
  log.lastSample = t;
  log.samples.push([
    +t.toFixed(2),
    +s.pos.x.toFixed(1), +y.toFixed(1), +s.pos.z.toFixed(1),
    +s.yaw.toFixed(3), +s.pitch.toFixed(3), +s.roll.toFixed(3),
    +s.speed.toFixed(1), +s.throttle.toFixed(2),
    +(s.verticalSpeed || 0).toFixed(1)
  ]);
  return true;
}

export function markEvent(log, t, text) {
  if (!log) return;
  log.events.push({ t: +t.toFixed(1), text });
  if (log.events.length > 40) log.events.shift();
}

export function logSummary(log, { stars = 0, crashed = false } = {}) {
  return {
    ...log.meta,
    duration: log.samples.length ? log.samples[log.samples.length - 1][0] : 0,
    maxAlt: Math.round(log.maxAlt),
    maxSpeedKnots: Math.round(log.maxSpeed * 1.94384),
    distanceKm: +(log.distance / 1000).toFixed(2),
    stars,
    crashed,
    events: log.events.slice(-8),
    samples: log.samples.length
  };
}

export function downloadText(filename, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function exportLogCSV(log) {
  const rows = ['time_s,x_m,alt_m,z_m,yaw_rad,pitch_rad,roll_rad,speed_mps,throttle,vs_mps'];
  for (const r of log.samples) rows.push(r.join(','));
  return '\ufeff' + rows.join('\n');
}

/** 离线生成科技风格 PNG 成绩卡（无外部库、无网络请求） */
export function exportReportPNG(summary) {
  const W = 960, H = 540;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const c = cv.getContext('2d');

  // 背景渐变 + 网格
  const bg = c.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#071320');
  bg.addColorStop(1, '#0d2438');
  c.fillStyle = bg;
  c.fillRect(0, 0, W, H);
  c.strokeStyle = 'rgba(86, 196, 255, 0.08)';
  c.lineWidth = 1;
  for (let x = 0; x < W; x += 40) { c.beginPath(); c.moveTo(x, 0); c.lineTo(x, H); c.stroke(); }
  for (let y = 0; y < H; y += 40) { c.beginPath(); c.moveTo(0, y); c.lineTo(W, y); c.stroke(); }

  // 顶部发光边框
  c.strokeStyle = '#38d6ff';
  c.lineWidth = 2;
  c.strokeRect(18, 18, W - 36, H - 36);

  c.fillStyle = '#38d6ff';
  c.font = '600 16px system-ui, sans-serif';
  c.fillText('XIAOMAO AIRPORT  ·  FLIGHT REPORT', 46, 62);
  c.fillStyle = '#e8f4ff';
  c.font = '700 34px system-ui, sans-serif';
  c.fillText(summary.crashed ? '飞行训练记录' : '飞行成绩卡', 46, 112);

  // 星级
  c.fillStyle = '#ffc857';
  c.font = '700 38px system-ui, sans-serif';
  c.fillText('★'.repeat(summary.stars) + '☆'.repeat(3 - summary.stars), 46, 168);

  // 基础信息
  c.fillStyle = '#9fb8cc';
  c.font = '400 17px system-ui, sans-serif';
  c.fillText(`机型：${summary.planeName || '-'}    任务：${summary.missionName || '-'}    档位：${summary.modeName || '-'}`, 46, 208);
  c.fillText(`天气/时刻：${summary.weatherName || '-'} · ${summary.hour ?? '-'} 时    日期：${(summary.date || '').slice(0, 10)}`, 46, 236);

  // 四项核心数据
  const stats = [
    ['飞行时长', `${Math.floor(summary.duration / 60)} 分 ${Math.round(summary.duration % 60)} 秒`],
    ['最高高度', `${summary.maxAlt} m`],
    ['最高速度', `${summary.maxSpeedKnots} kt`],
    ['飞行距离', `${summary.distanceKm} km`]
  ];
  stats.forEach(([label, val], i) => {
    const x = 46 + (i % 2) * 440, y = 286 + Math.floor(i / 2) * 82;
    c.fillStyle = 'rgba(56, 214, 255, 0.08)';
    c.fillRect(x, y, 412, 66);
    c.strokeStyle = 'rgba(56, 214, 255, 0.28)';
    c.strokeRect(x, y, 412, 66);
    c.fillStyle = '#8fa9be';
    c.font = '400 14px system-ui, sans-serif';
    c.fillText(label, x + 18, y + 25);
    c.fillStyle = '#eaf6ff';
    c.font = '700 26px system-ui, sans-serif';
    c.fillText(val, x + 18, y + 54);
  });

  // 事件摘要
  c.fillStyle = '#8fa9be';
  c.font = '400 14px system-ui, sans-serif';
  const ev = (summary.events || []).slice(-3).map(e => `${e.t}s ${e.text}`).join('   ·   ');
  c.fillText(ev || '平稳完成本次飞行训练', 46, 486);

  c.fillStyle = 'rgba(56,214,255,0.6)';
  c.font = '500 13px system-ui, sans-serif';
  c.fillText('XiaoMao 大飞机飞行训练系统 · 本地生成', 640, 508);

  cv.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `XiaoMao-飞行成绩卡-${(summary.date || '').slice(0, 10)}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }, 'image/png');
}
