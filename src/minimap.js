/**
 * 小地图雷达
 *
 * 开放世界里孩子很容易迷路（"妈妈我在哪？"）。
 * 一张实时雷达图能同时解决三个问题：
 *  1. 知道自己相对机场/目标在哪
 *  2. 看清附近的探索航标，任务有了方向感
 *  3. 认识地形轮廓（山、河、海）—— 这是最好的地理启蒙
 *
 * 实现：把世界高度场降采样成一张 canvas 底图（生成一次），
 * 每帧只画飞机、机场、航标这些动态元素 —— 开销极小。
 */

const MAP_SIZE = 220;

export class Minimap {
  constructor(canvas, world) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.world = world;
    this.base = null;
    this.zoom = 0;        // 0 = 全图，1 = 最近
    this.range = 24000;    // 当前显示半径（米）
    this.route = [];       // 自定义航线航点 [{x,z}]
    this.routeActive = 0;  // 当前目标航点索引
    this.buildBase();
  }

  setRoute(points = [], activeIdx = 0) {
    this.route = points;
    this.routeActive = activeIdx;
  }

  /** 小地图画布坐标 → 世界坐标（与当前 zoom 映射严格互逆） */
  worldFromCanvas(px, py, flight = null) {
    const W = this.canvas.width, H = this.canvas.height;
    const half = this.world.map.size / 2;
    if (this.zoom < 0.5) {
      const sc = W / this.world.map.size;
      return { x: (px - W / 2) / sc, z: (py - H / 2) / sc };
    }
    const sc = W / (this.range * 2);
    const cx = flight ? flight.pos.x : 0, cz = flight ? flight.pos.z : 0;
    return { x: cx + (px - W / 2) / sc, z: cz + (py - H / 2) / sc };
  }

  _drawRoute(ctx, toX, toY) {
    const pts = this.route;
    if (!pts || !pts.length) return;
    ctx.save();
    if (pts.length >= 2) {
      ctx.beginPath();
      pts.forEach((p, i) => {
        const x = toX(p.x), y = toY(p.z);
        i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      });
      ctx.strokeStyle = 'rgba(126, 230, 255, 0.95)';
      ctx.lineWidth = 2.6;
      ctx.setLineDash([6, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    pts.forEach((p, i) => {
      const x = toX(p.x), y = toY(p.z);
      const active = i === this.routeActive;
      ctx.beginPath(); ctx.arc(x, y, active ? 7.5 : 5.5, 0, 6.3);
      ctx.fillStyle = active ? '#ffc857' : '#7ee6ff';
      ctx.fill();
      ctx.strokeStyle = '#071320'; ctx.lineWidth = 1.6; ctx.stroke();
      ctx.fillStyle = '#071320'; ctx.font = 'bold 10px monospace';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), x, y + 0.5);
    });
    ctx.restore();
  }

  /** 生成地形底图：把高度场渲染成俯视配色图 */
  buildBase() {
    const w = this.world;
    const c = document.createElement('canvas');
    c.width = c.height = MAP_SIZE;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(MAP_SIZE, MAP_SIZE);
    const half = w.map.size / 2;

    for (let j = 0; j < MAP_SIZE; j++) {
      const z = (j / (MAP_SIZE - 1) * 2 - 1) * half;
      for (let i = 0; i < MAP_SIZE; i++) {
        const x = (i / (MAP_SIZE - 1) * 2 - 1) * half;
        const h = w.field.height(x, z);
        const k = (j * MAP_SIZE + i) * 4;
        let r, g, b;
        if (h <= 0) {
          // 水域：深浅随深度变化
          const d = Math.min(1, -h / 60);
          r = 26 + (1 - d) * 26; g = 74 + (1 - d) * 40; b = 122 + (1 - d) * 30;
        } else {
          const t = Math.min(1, h / 1400);
          // 低地绿 → 中部黄褐 → 高处白（雪山）
          if (t < 0.10) { r = 74; g = 116; b = 62; }
          else if (t < 0.30) { r = 104; g = 124; b = 74; }
          else if (t < 0.58) { r = 138; g = 126; b = 92; }
          else if (t < 0.80) { r = 142; g = 130; b = 118; }
          else { r = 232; g = 238; b = 246; }
          // 城市区域稍微偏灰
          const fd = w.field.density(x, z);
          if (fd < 0.18 && h < 260) { r = Math.min(255, r + 26); g = Math.min(255, g + 24); }
        }
        img.data[k] = r; img.data[k + 1] = g; img.data[k + 2] = b; img.data[k + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    // 公路与铁路线：让小地图一眼看出哪里通车、哪里可低空扫射车流与列车
    const toPx = (x, z) => [(x / half * 0.5 + 0.5) * MAP_SIZE, (z / half * 0.5 + 0.5) * MAP_SIZE];
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(226, 236, 246, 0.50)';
    ctx.lineWidth = 1.2;
    for (const p of w.roadPaths || []) {
      ctx.beginPath();
      p.points.forEach((v, i) => { const [px, py] = toPx(v.x, v.z); i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); });
      ctx.stroke();
    }
    if (w.life?.railPath) {
      ctx.strokeStyle = 'rgba(255, 186, 96, 0.75)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      w.life.railPath.points.forEach((v, i) => { const [px, py] = toPx(v.x, v.z); i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); });
      ctx.closePath();
      ctx.stroke();
    }
    this.base = c;
  }

  /** 切换缩放：全图 / 近景 */
  toggleZoom() {
    this.zoom = this.zoom > 0.5 ? 0 : 1;
    this.range = this.zoom ? 9000 : 24000;
    return this.zoom;
  }

  /** 在雷达上画青绿维修点十字（与翠绿平地降落环区分） */
  _drawRepairs(ctx, toX, toY, repairs, W, H) {
    if (!Array.isArray(repairs) || !repairs.length) return;
    for (const r of repairs) {
      const px = toX(r.pos.x), py = toY(r.pos.z);
      if (px < -12 || px > W + 12 || py < -12 || py > H + 12) continue;
      const s = r.dynamic ? 4.5 : 3.6;
      ctx.strokeStyle = r.dynamic ? '#9cfff0' : '#38e8d4';
      ctx.lineWidth = r.dynamic ? 2.2 : 1.6;
      ctx.beginPath();
      ctx.moveTo(px - s, py); ctx.lineTo(px + s, py);
      ctx.moveTo(px, py - s); ctx.lineTo(px, py + s);
      ctx.stroke();
      if (r.dynamic) {
        ctx.strokeStyle = 'rgba(56, 232, 212, 0.45)';
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.arc(px, py, s + 3, 0, 6.3); ctx.stroke();
      }
    }
  }

  /**
   * 绘制一帧
   * @param {object} flight 飞行状态
   * @param {Array} rings 航标数组
   * @param {Array} repairs 绿色维修点数组
   */
  draw(flight, rings = [], repairs = []) {
    const ctx = this.ctx;
    const W = this.canvas.width, H = this.canvas.height;
    const w = this.world;
    const half = w.map.size / 2;

    ctx.clearRect(0, 0, W, H);

    // 底图：全图模式显示整张地图；近景模式放大中心区域
    if (this.zoom < 0.5) {
      ctx.drawImage(this.base, 0, 0, W, H);
      const sc = W / w.map.size;
      const toX = (x) => W / 2 + x * sc;
      const toY = (z) => H / 2 + z * sc;

      // 机场
      for (const ap of w.map.airports) {
        const px = toX(ap.x), py = toY(ap.z);
        ctx.fillStyle = '#38d6ff';
        ctx.beginPath(); ctx.arc(px, py, 4.5, 0, 6.3); ctx.fill();
        ctx.strokeStyle = 'rgba(56,214,255,0.85)'; ctx.lineWidth = 1.5; ctx.stroke();
        ctx.fillStyle = '#eaf6ff';
        ctx.font = 'bold 9px monospace';
        ctx.fillText(ap.code, px + 6, py + 3);
      }

      // 航标
      for (const r of rings) {
        const px = toX(r.position.x), py = toY(r.position.z);
        ctx.fillStyle = r.userData?.passed ? 'rgba(120,140,150,0.7)' : '#ffb84d';
        ctx.beginPath(); ctx.arc(px, py, 2.6, 0, 6.3); ctx.fill();
      }
      this._drawRepairs(ctx, toX, toY, repairs, W, H);
      this._drawRoute(ctx, toX, toY);

      // 飞机
      if (flight) {
        const px = toX(flight.pos.x), py = toY(flight.pos.z);
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(-flight.yaw);
        ctx.fillStyle = '#ffb54d';
        ctx.beginPath();
        ctx.moveTo(0, -7); ctx.lineTo(5, 5); ctx.lineTo(0, 2.5); ctx.lineTo(-5, 5);
        ctx.closePath(); ctx.fill();
        ctx.restore();
      }
    } else {
      // 近景模式：以飞机为中心放大
      const sc = W / (this.range * 2);
      const cx = flight ? flight.pos.x : 0;
      const cz = flight ? flight.pos.z : 0;
      const srcSize = (this.range * 2 / w.map.size) * MAP_SIZE;
      // 贴近世界边缘时钳制采样源矩形，避免 drawImage 越界导致底图突然空白/闪动
      const sx = Math.max(0, Math.min(MAP_SIZE - srcSize, ((cx + half) / w.map.size) * MAP_SIZE - srcSize / 2));
      const sy = Math.max(0, Math.min(MAP_SIZE - srcSize, ((cz + half) / w.map.size) * MAP_SIZE - srcSize / 2));
      ctx.drawImage(this.base, sx, sy, srcSize, srcSize, 0, 0, W, H);
      const toX = (x) => W / 2 + (x - cx) * sc;
      const toY = (z) => H / 2 + (z - cz) * sc;

      for (const ap of w.map.airports) {
        const px = toX(ap.x), py = toY(ap.z);
        if (px < -20 || px > W + 20 || py < -20 || py > H + 20) continue;
        ctx.fillStyle = '#38d6ff';
        ctx.beginPath(); ctx.arc(px, py, 5, 0, 6.3); ctx.fill();
        ctx.fillStyle = '#eaf6ff';
        ctx.font = 'bold 10px monospace';
        ctx.fillText(ap.code, px + 7, py + 4);
      }
      for (const r of rings) {
        const px = toX(r.position.x), py = toY(r.position.z);
        if (px < -10 || px > W + 10 || py < -10 || py > H + 10) continue;
        ctx.fillStyle = r.userData?.passed ? 'rgba(120,140,150,0.7)' : '#ffb84d';
        ctx.beginPath(); ctx.arc(px, py, 3.2, 0, 6.3); ctx.fill();
      }
      this._drawRepairs(ctx, toX, toY, repairs, W, H);
      this._drawRoute(ctx, toX, toY);
      if (flight) {
        const px = W / 2, py = H / 2;
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(-flight.yaw);
        ctx.fillStyle = '#ffb54d';
        ctx.beginPath();
        ctx.moveTo(0, -9); ctx.lineTo(6, 6); ctx.lineTo(0, 3); ctx.lineTo(-6, 6);
        ctx.closePath(); ctx.fill();
        ctx.restore();
      }
    }

    // 边框
    ctx.strokeStyle = 'rgba(56,214,255,0.55)';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, W - 2, H - 2);
  }
}
