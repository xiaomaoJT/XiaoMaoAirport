/**
 * 结算页 2D 航迹复盘图
 *
 * 直接读取 flightLog.samples（每 0.25 秒一条：[t,x,y,z,...]），
 * 离线绘制俯视航迹，按高度分段着色，并标注起点/终点/最高点与关键事件。
 * 零依赖、无网络请求，可在手机 / 平板结算页展开查看。
 */

const HEIGHT_BANDS = [
  { max: 150, color: '#38d6ff', label: '低空 <150米' },
  { max: 500, color: '#4ef2a8', label: '中空 150-500米' },
  { max: 1000, color: '#ffc857', label: '高空 500-1000米' },
  { max: Infinity, color: '#c792ff', label: '超1000米' }
];

const bandOf = (y) => HEIGHT_BANDS.find(b => y < b.max) || HEIGHT_BANDS[0];

export function drawTrackMap(canvas, flightLog) {
  if (!canvas) return false;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#071320';
  ctx.fillRect(0, 0, W, H);

  const samples = flightLog?.samples || [];
  ctx.strokeStyle = 'rgba(86, 196, 255, 0.09)';
  ctx.lineWidth = 1;
  for (let x = 0; x < W; x += 32) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
  for (let y = 0; y < H; y += 32) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }

  if (samples.length < 2) {
    ctx.fillStyle = '#8fa9be';
    ctx.font = '14px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('本次飞行轨迹过短，暂无航迹复盘', W / 2, H / 2);
    ctx.textAlign = 'left';
    return false;
  }

  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  let maxY = -Infinity, maxIdx = 0, maxSpeed = 0, sumSpeed = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    minX = Math.min(minX, s[1]); maxX = Math.max(maxX, s[1]);
    minZ = Math.min(minZ, s[3]); maxZ = Math.max(maxZ, s[3]);
    if (s[2] > maxY) { maxY = s[2]; maxIdx = i; }
    maxSpeed = Math.max(maxSpeed, s[7] || 0);
    sumSpeed += s[7] || 0;
  }
  const pad = 30;
  const spanX = Math.max(120, maxX - minX), spanZ = Math.max(120, maxZ - minZ);
  const scale = Math.min((W - pad * 2) / spanX, (H - pad * 2) / spanZ);
  const ox = (W - spanX * scale) / 2, oz = (H - spanZ * scale) / 2;
  const px = x => ox + (x - minX) * scale;
  const pz = z => oz + (z - minZ) * scale;

  // 按高度分段绘制航迹线（同一段合并成一条 path，降低绘制开销）
  let start = 0;
  while (start < samples.length - 1) {
    const color = bandOf(samples[start][2]).color;
    let end = start + 1;
    while (end < samples.length - 1 && bandOf(samples[end + 1][2]).color === color) end++;
    ctx.beginPath();
    ctx.moveTo(px(samples[start][1]), pz(samples[start][3]));
    for (let i = start + 1; i <= end; i++) ctx.lineTo(px(samples[i][1]), pz(samples[i][3]));
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
    start = end;
  }

  // 关键事件点
  for (const ev of flightLog.events || []) {
    const t = ev.t;
    const s = samples.find(v => v[0] >= t) || samples[samples.length - 1];
    ctx.beginPath();
    ctx.arc(px(s[1]), pz(s[3]), 3, 0, Math.PI * 2);
    ctx.fillStyle = '#ffb54d';
    ctx.fill();
  }

  // 起点 / 最高点 / 终点
  const a = samples[0], b = samples[samples.length - 1], top = samples[maxIdx];
  const mark = (s, text, color) => {
    const x = px(s[1]), y = pz(s[3]);
    ctx.beginPath(); ctx.arc(x, y, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = color; ctx.fill();
    ctx.strokeStyle = '#071320'; ctx.lineWidth = 1.5; ctx.stroke();
    ctx.fillStyle = '#eaf6ff'; ctx.font = '700 11px system-ui, sans-serif';
    ctx.fillText(text, x + 8, y - 6);
  };
  mark(a, 'S 起点', '#38d6ff');
  mark(top, `▲ ${Math.round(maxY)}米`, '#ffc857');
  mark(b, 'E 终点', '#4ef2a8');

  // 图例与尺度
  ctx.fillStyle = '#9fb8cc';
  ctx.font = '11px system-ui, sans-serif';
  let lx = 14;
  for (const band of HEIGHT_BANDS) {
    ctx.fillStyle = band.color;
    ctx.fillRect(lx, H - 16, 8, 8);
    ctx.fillStyle = '#9fb8cc';
    ctx.fillText(band.label, lx + 12, H - 9);
    lx += 102;
  }
  ctx.textAlign = 'right';
  ctx.fillStyle = '#9fb8cc';
  const km = ((maxX - minX) / 1000).toFixed(1);
  ctx.fillText(`跨度 ${km} 公里 · 均速 ${Math.round(sumSpeed / samples.length * 1.94384)} 节 · 峰值 ${Math.round(maxSpeed * 1.94384)} 节`, W - 14, 18);
  ctx.textAlign = 'left';
  return true;
}
