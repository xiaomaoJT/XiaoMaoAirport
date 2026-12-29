import * as THREE from 'three';
import { loadGLB } from './gltf-loader.js';
import { getVehicleById } from './config.js';
import { attachVehicleTurret } from './vehicle-turret.js';
import { buildKartMesh } from './kart-mesh.js';

const std = (color, opts = {}) => new THREE.MeshStandardMaterial({
  color, roughness: 0.75, metalness: 0.05, ...opts
});

/** 把外部 GLB 归一化到指定长度、底部贴地、中心对齐，长边沿 Z 轴，车头朝 -Z */
export async function normalizeProp(url, targetSize = 9, yawOffset = 0) {
  const raw = await loadGLB(url);
  const root = raw.clone(true);
  root.traverse(o => {
    if (o.isMesh && o.material) {
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        m.envMapIntensity = 1.0;
        m.needsUpdate = true;
      }
    }
  });
  const wrap = new THREE.Group();
  wrap.add(root);
  let box = new THREE.Box3().setFromObject(wrap);
  let size = box.getSize(new THREE.Vector3());
  if (size.z < size.x * 0.6 && size.z < size.y * 0.6) {
    root.rotation.x = -Math.PI / 2;
    wrap.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(wrap);
    size = box.getSize(new THREE.Vector3());
  }
  if (size.x > size.z) {
    root.rotation.y += Math.PI / 2;
    wrap.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(wrap);
    size = box.getSize(new THREE.Vector3());
  }
  // 逐车校准朝向：让车头（驾驶室/车头灯）统一指向游戏前进方向 -Z
  if (yawOffset) {
    root.rotation.y += yawOffset;
    wrap.updateMatrixWorld(true);
  }
  const scale = targetSize / Math.max(size.z, 0.001);
  wrap.scale.setScalar(scale);
  wrap.updateMatrixWorld(true);
  box = new THREE.Box3().setFromObject(wrap);
  const c = box.getCenter(new THREE.Vector3());
  wrap.position.x -= c.x;
  wrap.position.z -= c.z;
  wrap.position.y -= box.min.y;
  wrap.updateMatrixWorld(true);
  return wrap;
}

/** 程序化小飞机（用于地图沙盘与天气模拟中的参照物） */
function miniPlane(color = '#eef3f8', scale = 1) {
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.55 * scale, 4.2 * scale, 4, 10), std(color, { roughness: 0.4, metalness: 0.25 }));
  body.rotation.x = Math.PI / 2; body.position.y = 1.4 * scale; g.add(body);
  const wing = new THREE.Mesh(new THREE.BoxGeometry(9 * scale, 0.16 * scale, 1.4 * scale), std('#dce6f0'));
  wing.position.set(0, 1.35 * scale, 0.3 * scale); g.add(wing);
  const fin = new THREE.Mesh(new THREE.BoxGeometry(0.16 * scale, 2.0 * scale, 1.4 * scale), std('#1c88d8'));
  fin.position.set(0, 2.3 * scale, -1.8 * scale); g.add(fin);
  const tail = new THREE.Mesh(new THREE.BoxGeometry(3.2 * scale, 0.14 * scale, 0.8 * scale), std('#dce6f0'));
  tail.position.set(0, 1.4 * scale, -2.0 * scale); g.add(tail);
  return g;
}

/** 机场跑道 + 塔台 + 航站楼（地图沙盘 / 天气模拟共用） */
function miniAirport(water = false) {
  const g = new THREE.Group();
  const ground = new THREE.Mesh(new THREE.CylinderGeometry(15.5, 15.5, 0.5, 48),
    std(water ? '#2a6d9e' : '#5f8f58', { roughness: 0.95 }));
  ground.position.y = -0.25; g.add(ground);
  const rw = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 18), std('#404850', { roughness: 0.92 }));
  rw.rotation.x = -Math.PI / 2; rw.position.y = 0.07; g.add(rw);
  const line = new THREE.Mesh(new THREE.PlaneGeometry(0.12, 14), std('#eef2f5'));
  line.rotation.x = -Math.PI / 2; line.position.y = 0.10; g.add(line);
  for (const z of [-8.5, 8.5]) {
    const thr = new THREE.Mesh(new THREE.PlaneGeometry(2.4, 0.22), std('#ffffff'));
    thr.rotation.x = -Math.PI / 2; thr.position.set(0, 0.11, z); g.add(thr);
  }
  const taxi = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 12), std('#4b535b'));
  taxi.rotation.x = -Math.PI / 2; taxi.position.set(2.2, 0.06, 0); g.add(taxi);
  const terminal = new THREE.Mesh(new THREE.BoxGeometry(3.6, 1.2, 5), std('#d6e2ec', { metalness: 0.3, roughness: 0.45 }));
  terminal.position.set(4.6, 0.6, 1); g.add(terminal);
  const tower = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.6, 3.6, 8), std('#dfe7ef'));
  tower.position.set(4.8, 1.8, -4.4); g.add(tower);
  const cab = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 0.7, 0.8, 8), std('#38d6ff', { emissive: '#0c5670', emissiveIntensity: 0.4 }));
  cab.position.set(4.8, 3.8, -4.4); g.add(cab);
  return g;
}

/** 地图俯视信息层：标出可降落机场、可驾驶车辆与停放飞机 */
function makeMapOverlayTexture(map) {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const ctx = c.getContext('2d');
  const archipelago = map?.id === 'archipelago';
  ctx.fillStyle = archipelago ? '#1e5b8a' : '#4d7a4a';
  ctx.fillRect(0, 0, 512, 512);
  // 地形色块
  for (let i = 0; i < 26; i++) {
    const x = (i * 97) % 480 + 16, y = (i * 151) % 480 + 16;
    const r = 24 + (i % 5) * 12;
    ctx.fillStyle = archipelago ? (i % 3 ? '#3b8759' : '#d9c79a') : (i % 4 ? '#608b55' : '#8e9778');
    ctx.beginPath(); ctx.arc(x, y, r, 0, 6.3); ctx.fill();
  }
  if (!archipelago) {
    ctx.strokeStyle = '#3aa6dc'; ctx.lineWidth = 16;
    ctx.beginPath(); ctx.moveTo(0, 110); ctx.bezierCurveTo(160, 180, 320, 40, 512, 150); ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(180,220,245,0.25)'; ctx.lineWidth = 2;
  for (let i = 0; i <= 512; i += 64) {
    ctx.beginPath(); ctx.moveTo(i, 0); ctx.lineTo(i, 512); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, i); ctx.lineTo(512, i); ctx.stroke();
  }
  // 4 座机场：蓝色跑道标记 + 代码
  const airports = [[256, 256, 'XM'], [110, 130, 'BL'], [400, 120, 'DH'], [390, 400, 'BW']];
  for (const [x, y, code] of airports) {
    ctx.save(); ctx.translate(x, y); ctx.rotate(-0.35);
    ctx.fillStyle = '#0d1c2a'; ctx.fillRect(-9, -32, 18, 64);
    ctx.strokeStyle = '#38d6ff'; ctx.lineWidth = 2; ctx.strokeRect(-9, -32, 18, 64);
    ctx.setLineDash([5, 5]); ctx.strokeStyle = '#eef8ff';
    ctx.beginPath(); ctx.moveTo(0, -28); ctx.lineTo(0, 28); ctx.stroke();
    ctx.restore();
    ctx.fillStyle = '#eaf7ff'; ctx.font = 'bold 15px monospace';
    ctx.fillText(code, x + 14, y - 12);
  }
  // 起始机坪：可驾驶车辆（黄点）与停放飞机（橙点）
  const spots = [[274, 268], [286, 275], [296, 262], [280, 288], [306, 280], [268, 284]];
  for (const [x, y] of spots) {
    ctx.fillStyle = '#ffd43b'; ctx.strokeStyle = '#1a2a38'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(x, y, 5, 0, 6.3); ctx.fill(); ctx.stroke();
  }
  for (const [x, y] of [[316, 252], [324, 268]]) {
    ctx.fillStyle = '#ff8f43';
    ctx.beginPath(); ctx.arc(x, y, 6, 0, 6.3); ctx.fill(); ctx.stroke();
  }
  // 图例
  ctx.fillStyle = 'rgba(5,18,32,0.86)'; ctx.fillRect(14, 456, 484, 44);
  ctx.font = 'bold 15px "PingFang SC", Arial, sans-serif';
  ctx.fillStyle = '#38d6ff'; ctx.fillText('▬ 可降落机场', 28, 483);
  ctx.fillStyle = '#ffd43b'; ctx.fillText('● 可驾驶车辆', 188, 483);
  ctx.fillStyle = '#ff8f43'; ctx.fillText('● 停放客机', 348, 483);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** 天气氛围（云 / 雨雪 / 夜间跑道灯 / 时刻光照）：地图沙盘与天气模拟共用一套判定 */
function weatherAtmosphere(g, weather, hour) {
  const night = hour >= 19 || hour < 6;
  const dusk = !night && (hour >= 16 && hour < 19 || hour >= 6 && hour < 8);
  const presets = {
    clear:   { sky: night ? '#0b1a32' : (dusk ? '#d98b62' : '#7fc8f5'), fog: 0.004, key: night ? 0.55 : (dusk ? 2.0 : 3.1), hemi: night ? 0.35 : 0.8, rain: 0, snow: 0, cloud: 0.25 },
    partly:  { sky: night ? '#152337' : '#9bb2c4', fog: 0.008, key: night ? 0.45 : 1.9, hemi: 0.75, rain: 0, snow: 0, cloud: 0.65 },
    overcast:{ sky: night ? '#111f30' : '#8595a4', fog: 0.012, key: night ? 0.4 : 1.5, hemi: 0.7, rain: 0, snow: 0, cloud: 0.9 },
    cloudy:  { sky: night ? '#152337' : '#9bb2c4', fog: 0.008, key: night ? 0.45 : 1.9, hemi: 0.75, rain: 0, snow: 0, cloud: 0.85 },
    rain:    { sky: night ? '#101d2d' : '#648096', fog: 0.014, key: night ? 0.4 : 1.35, hemi: 0.6, rain: 1, snow: 0, cloud: 0.95 },
    storm:   { sky: '#2a3748', fog: 0.02, key: 0.85, hemi: 0.5, rain: 1.4, snow: 0, cloud: 1.0, lightning: true },
    snow:    { sky: night ? '#1a2d44' : '#b7c9d8', fog: 0.016, key: night ? 0.5 : 1.8, hemi: 0.85, rain: 0, snow: 1, cloud: 0.8 },
    fog:     { sky: '#b7c5c9', fog: 0.06, key: 1.2, hemi: 0.8, rain: 0, snow: 0, cloud: 0.5 }
  };
  const w = presets[weather] || presets.clear;
  const cloudMat = std(w.cloud > 0.6 ? '#6d7f92' : '#f2f6fa', { transparent: true, opacity: 0.9, roughness: 1 });
  const cloudN = Math.round(3 + w.cloud * 7);
  for (let i = 0; i < cloudN; i++) {
    const a = i * 2.4, r = 4 + (i % 4) * 2.5;
    const c = new THREE.Mesh(new THREE.SphereGeometry(1.1 + (i % 3) * 0.4, 8, 6), cloudMat);
    c.scale.set(1.6, 0.55, 1.1);
    c.position.set(Math.cos(a) * r, 8.5 + (i % 3) * 0.9, Math.sin(a) * r);
    g.add(c);
  }
  if (night) {
    const glow = new THREE.MeshBasicMaterial({ color: '#ffe9a8' });
    for (let z = -8; z <= 8; z += 2) {
      for (const x of [-1.45, 1.45]) {
        const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.1, 6, 5), glow);
        bulb.position.set(x, 0.15, z); g.add(bulb);
      }
    }
  }
  const particles = [];
  if (w.rain > 0) {
    const mat = new THREE.LineBasicMaterial({ color: '#b8dcff', transparent: true, opacity: 0.55 });
    for (let i = 0; i < 140; i++) {
      const geo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, -0.9, 0)
      ]);
      const line = new THREE.Line(geo, mat);
      line.position.set((Math.random() - 0.5) * 26, Math.random() * 14, (Math.random() - 0.5) * 26);
      g.add(line); particles.push({ obj: line, speed: 16 + Math.random() * 8, kind: 'rain' });
    }
  }
  if (w.snow > 0) {
    const mat = new THREE.MeshBasicMaterial({ color: '#ffffff' });
    const geo = new THREE.SphereGeometry(0.09, 5, 4);
    for (let i = 0; i < 130; i++) {
      const flake = new THREE.Mesh(geo, mat);
      flake.position.set((Math.random() - 0.5) * 26, Math.random() * 14, (Math.random() - 0.5) * 26);
      g.add(flake); particles.push({ obj: flake, speed: 2 + Math.random() * 1.6, kind: 'snow', phase: Math.random() * 6.28 });
    }
  }
  return {
    env: { sky: w.sky, fog: w.fog, key: w.key, hemi: w.hemi },
    animate: (dt, t) => {
      for (const pt of particles) {
        const o = pt.obj;
        o.position.y -= pt.speed * dt;
        if (pt.kind === 'snow') o.position.x += Math.sin(t * 1.5 + pt.phase) * 0.6 * dt;
        if (o.position.y < 0) o.position.y = 13 + Math.random() * 2;
      }
      if (w.lightning) {
        const flash = Math.sin(t * 2.7) > 0.985 ? 4.5 : w.key;
        return { key: flash };
      }
      return null;
    }
  };
}

/** 地图沙盘：按地图档案生成不同地貌（绿色群山 / 蓝海群岛），并实时响应天气与时刻 */
function buildMapDiorama(map, weather = 'clear', hour = 10) {
  const g = new THREE.Group();
  const archipelago = map?.id === 'archipelago';
  const info = new THREE.Mesh(
    new THREE.PlaneGeometry(28, 28),
    new THREE.MeshBasicMaterial({ map: makeMapOverlayTexture(map), transparent: true, opacity: 0.92 })
  );
  info.rotation.x = -Math.PI / 2;
  info.position.y = 0.02;
  g.add(info);
  g.add(miniAirport(archipelago));
  const hillMat = std(archipelago ? '#d8c79a' : '#4e7a48', { roughness: 0.95 });
  const peakMat = std(archipelago ? '#6f9c5a' : '#7f8d76', { roughness: 0.95 });
  const treeMat = std('#2f6b3a', { roughness: 0.9 });
  const trunkMat = std('#6b4b32');
  const spots = archipelago
    ? [[-8, -7, 2.6], [-10, 5, 2.2], [7, -9, 2.0], [9, 8, 1.8]]
    : [[-9, -8, 3.4], [-11, 3, 2.8], [-6, 9, 2.4], [8, -9, 2.6], [10, 7, 3.0]];
  for (const [x, z, h] of spots) {
    const hill = new THREE.Mesh(new THREE.ConeGeometry(h * 1.35, h, 7), hillMat);
    hill.position.set(x, h * 0.5, z); hill.castShadow = true; g.add(hill);
    if (!archipelago) {
      const cap = new THREE.Mesh(new THREE.ConeGeometry(h * 0.55, h * 0.45, 7), peakMat);
      cap.position.set(x, h * 0.85, z); g.add(cap);
    }
  }
  if (!archipelago) {
    const river = new THREE.Mesh(new THREE.PlaneGeometry(21, 1.5), std('#3aa0d8', { roughness: 0.2, metalness: 0.2 }));
    river.rotation.x = -Math.PI / 2; river.rotation.z = 0.28; river.position.set(0, 0.03, -10); g.add(river);
    for (let i = 0; i < 18; i++) {
      const a = i * 2.399, r = 7 + (i % 5) * 1.4;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      if (Math.abs(x) < 4 || Math.abs(z) < 9) continue;
      const tr = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.14, 0.5, 5), trunkMat);
      tr.position.set(x, 0.25, z); g.add(tr);
      const crown = new THREE.Mesh(new THREE.ConeGeometry(0.55, 1.3, 6), treeMat);
      crown.position.set(x, 0.95, z); g.add(crown);
    }
  } else {
    for (let i = 0; i < 6; i++) {
      const wave = new THREE.Mesh(new THREE.TorusGeometry(2 + i * 0.4, 0.04, 4, 24), std('#9ce2ff', { transparent: true, opacity: 0.45 }));
      wave.rotation.x = -Math.PI / 2; wave.position.set(-8 + i * 3, 0.04, 10 - i * 0.8); g.add(wave);
    }
  }
  const p = miniPlane('#f4f7fa', 0.75);
  p.position.set(-3, 5.5, -2); p.rotation.z = 0.12; g.add(p);
  const wx = weatherAtmosphere(g, weather, hour);
  return { group: g, env: wx.env, animate: wx.animate };
}

/** 天气实时模拟：晴 / 多云 / 雨 / 雷暴 / 雪 / 雾 + 时刻光照 */
function buildWeatherDiorama(weather, hour) {
  const g = new THREE.Group();
  g.add(miniAirport(false));
  const p = miniPlane('#f3f7fb', 0.9);
  p.position.set(-1.5, 5.2, -1); p.rotation.z = 0.18; g.add(p);
  const wx = weatherAtmosphere(g, weather, hour);
  return { group: g, env: wx.env, animate: wx.animate };
}

/** 弹药补给沙盘：演示简单无限 / 普通空中密集补给 / 困难仅机场补给 */
function buildAmmoDiorama(data = {}) {
  const mode = data.mode || 'easy';
  const g = new THREE.Group();
  g.add(miniAirport(false));
  const p = miniPlane('#e8f4ff', 0.85);
  p.position.set(-2.5, 5.6, -1.5); p.rotation.z = 0.14; g.add(p);
  const gold = std('#ffd15a', { emissive: '#ff9f2e', emissiveIntensity: 0.8, roughness: 0.3 });
  const rings = [];
  const addRing = (x, y, z, scale = 1) => {
    const r = new THREE.Mesh(new THREE.TorusGeometry(1.6 * scale, 0.14 * scale, 8, 28), gold);
    r.rotation.x = Math.PI / 2;
    r.position.set(x, y, z);
    g.add(r); rings.push(r);
  };
  addRing(0.5, 0.3, 2.2, 1.1); // 机场地面补给点
  if (mode === 'normal') {
    addRing(2.5, 5.7, -2.5, 0.8);
    addRing(-5.5, 6.6, 3.5, 0.8);
    addRing(6.0, 7.2, 4.0, 0.8);
  } else if (mode === 'easy') {
    addRing(2.5, 6.2, -2.0, 1.3);
  }
  return {
    group: g,
    env: { sky: '#7fc8f5', fog: 0.004, key: 2.8, hemi: 0.85 },
    animate: (dt) => { for (let i = 0; i < rings.length; i++) rings[i].rotation.z += dt * (0.8 + i * 0.2); return null; }
  };
}

/** 敌军演习沙盘：蓝方僚机编队 vs 红方敌机/敌兵/油桶，演示三阶段命中与干扰弹 */
function buildEnemyDiorama(data = {}) {
  const enabled = data.enabled !== false;
  const levelId = data.levelId || 'normal';
  const difficulty = { easy: 1, normal: 2, hard: 3 }[levelId] || 2;
  const g = new THREE.Group();
  g.add(miniAirport(false));

  const blue = std('#2b9fe8', { roughness: 0.35, metalness: 0.45 });
  const red = std('#e03a2f', { roughness: 0.4, metalness: 0.35 });
  const bright = std('#ffd24a', { emissive: '#ff9a2a', emissiveIntensity: 0.8 });
  const dark = std('#343e48', { roughness: 0.6, metalness: 0.3 });

  // 我方主机 + 僚机（开启敌军时才有僚机编队）
  const hero = miniPlane('#e8f4ff', 1.0);
  hero.position.set(0, 6.2, 0);
  g.add(hero);
  const wingmen = [];
  if (enabled) {
    for (const side of [-1, 1]) {
      const w = miniPlane('#39c4f5', 0.62);
      w.position.set(side * 5.2, 5.6, 2.5);
      g.add(w);
      wingmen.push({ mesh: w, side, baseY: 5.6 });
    }
  }

  // 敌机（数量随难度 1~3），围着我方盘旋
  const fighters = [];
  if (enabled) {
    for (let i = 0; i < difficulty; i++) {
      const f = miniPlane('#e03a2f', 0.62);
      f.traverse(o => {
        if (o.isMesh && o.material && o.material.color && o.material.color.getHexString() !== '1c88d8') {
          o.material = red;
        }
      });
      g.add(f);
      fighters.push({ mesh: f, angle: i * (Math.PI * 2 / difficulty) + 0.6, radius: 9.6 + i * 1.4 });
    }
  }

  // 营地：红色油桶 + 小人 + 三阶段受损示意（烟雾 → 火焰 → 爆炸星）
  const camp = new THREE.Group();
  camp.position.set(7.2, 0, 4.4);
  g.add(camp);
  const barrels = [];
  for (let i = 0; i < 3; i++) {
    const b = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 0.9, 10), red);
    b.position.set((i - 1) * 0.95, 0.45, -0.6);
    camp.add(b);
    barrels.push(b);
  }
  const soldiers = [];
  for (let i = 0; i < 3; i++) {
    const s = new THREE.Group();
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.18, 0.55, 3, 8), red);
    body.position.y = 0.5; s.add(body);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.16, 8, 8), dark);
    head.position.y = 1.05; s.add(head);
    s.position.set((i - 1) * 1.15, 0, 1.2);
    camp.add(s);
    soldiers.push(s);
  }
  // 冒烟 + 火焰阶段示意（仅敌军开启时）
  const damageFx = new THREE.Group();
  damageFx.position.set(7.2, 0, 3.6);
  g.add(damageFx);
  const smoke = [];
  const flames = [];
  if (enabled) {
    const smokeMat = std('#7b8790', { transparent: true, opacity: 0.65 });
    const fireMat = std('#ff7a2f', { emissive: '#ff4a12', emissiveIntensity: 1.4, transparent: true, opacity: 0.9 });
    for (let i = 0; i < 5; i++) {
      const s = new THREE.Mesh(new THREE.SphereGeometry(0.28 + i * 0.04, 8, 6), smokeMat.clone());
      s.position.set((i % 2 ? 0.25 : -0.25), 0.7 + i * 0.45, 0);
      damageFx.add(s); smoke.push(s);
      const f = new THREE.Mesh(new THREE.ConeGeometry(0.2, 0.85, 6), fireMat.clone());
      f.position.set(Math.sin(i * 2) * 0.32, 0.45, Math.cos(i * 2) * 0.32);
      damageFx.add(f); flames.push(f);
    }
  }

  // 追踪导弹 + 干扰弹
  const missiles = [];
  const flares = [];
  if (enabled) {
    for (let i = 0; i < 2; i++) {
      const m = new THREE.Group();
      const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.11, 0.7, 3, 8), bright);
      body.rotation.x = Math.PI / 2; m.add(body);
      const trail = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.9, 6),
        std('#ffb35c', { emissive: '#ff7a2f', emissiveIntensity: 1.1, transparent: true, opacity: 0.65 }));
      trail.rotation.x = -Math.PI / 2; trail.position.z = 0.8; m.add(trail);
      g.add(m);
      missiles.push({ mesh: m, phase: i * 0.5 });
    }
    const flareMat = std('#fff1b0', { emissive: '#ffae3a', emissiveIntensity: 2 });
    for (let i = 0; i < 6; i++) {
      const f = new THREE.Mesh(new THREE.SphereGeometry(0.13, 6, 6), flareMat);
      g.add(f); flares.push({ mesh: f, i });
    }
  }

  return {
    group: g,
    env: enabled
      ? { sky: '#213a56', fog: 0.004, key: 2.4, hemi: 0.7 }
      : { sky: '#5f93c4', fog: 0.003, key: 2.8, hemi: 0.8 },
    viewAngle: { theta: 0.85, phi: 0.48, autoRotate: false },
    animate: (dt, t) => {
      hero.position.y = 6.2 + Math.sin(t * 1.3) * 0.3;
      hero.rotation.z = Math.sin(t * 0.9) * 0.08;
      for (const w of wingmen) {
        w.mesh.position.x = w.side * (5.2 + Math.sin(t * 1.1 + w.side) * 0.35);
        w.mesh.position.y = w.baseY + Math.sin(t * 1.6 + w.side) * 0.25;
        w.mesh.rotation.z = Math.sin(t * 1.1 + w.side) * 0.09;
      }
      for (const f of fighters) {
        const a = f.angle + t * 0.42;
        f.mesh.position.set(Math.cos(a) * f.radius, 6.8 + Math.sin(a * 2) * 0.9, Math.sin(a) * f.radius);
        f.mesh.rotation.y = -a + Math.PI / 2;
        f.mesh.rotation.z = 0.22;
      }
      smoke.forEach((s, i) => {
        const p = (t * 0.55 + i * 0.2) % 1;
        s.position.y = 0.7 + p * 2.7;
        s.scale.setScalar(0.7 + p * 1.1);
        s.material.opacity = 0.65 * (1 - p);
      });
      flames.forEach((f, i) => {
        f.scale.y = 0.8 + Math.sin(t * 11 + i * 1.7) * 0.35;
        f.rotation.y = t * 2 + i;
      });
      missiles.forEach((m, i) => {
        const p = (t * (0.55 + i * 0.12) + m.phase) % 1;
        const a = fighters[i % fighters.length]?.angle + t * 0.42 || 0;
        const sx = Math.cos(a) * (9.6 + i * 1.4), sy = 6.8, sz = Math.sin(a) * (9.6 + i * 1.4);
        const ex = Math.sin(t * 0.5 + i) * 2.5, ey = 6.2, ez = 0;
        m.mesh.position.set(sx + (ex - sx) * p, sy + (ey - sy) * p, sz + (ez - sz) * p);
        m.mesh.lookAt(ex, ey, ez);
      });
      flares.forEach((f, i) => {
        const p = (t * 0.9 + i * 0.16) % 1;
        f.mesh.position.set(
          -2.2 + Math.sin(i * 2.1) * 1.8 * p,
          6.2 - p * 3.2,
          1.5 + Math.cos(i * 2.1) * 1.8 * p
        );
        f.mesh.scale.setScalar(Math.max(0.05, 1 - p));
      });
      barrels.forEach((b, i) => { b.rotation.y = Math.sin(t * 0.7 + i) * 0.12; });
    }
  };
}

/** 操纵 Tab：万向杆 + 倾斜手机 + 飞机/汽车双载体演示 */
function buildControlsDiorama(data = {}) {
  const g = new THREE.Group();
  g.add(miniAirport(false));
  const isGyro = data.mode === 'gyro';
  const cyan = std('#38d6ff', { emissive: '#38d6ff', emissiveIntensity: 0.6 });
  const amber = std('#ffd24a', { emissive: '#ff9a2a', emissiveIntensity: 0.5 });

  // 万向杆底座 + 摇杆头
  const base = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 2.7, 0.5, 28), std('#243545', { metalness: 0.4 }));
  base.position.set(-5.2, 0.25, 1.5); g.add(base);
  const stick = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.3, 2.8, 12), std('#a7b9ca', { metalness: 0.5 }));
  stick.position.set(-5.2, 1.6, 1.5); g.add(stick);
  const knob = new THREE.Mesh(new THREE.SphereGeometry(0.75, 16, 12), isGyro ? std('#63788a') : cyan);
  knob.position.set(-5.2, 3.1, 1.5); g.add(knob);

  // 倾斜手机（陀螺仪）
  const phone = new THREE.Mesh(new THREE.BoxGeometry(2.1, 3.6, 0.32), std('#182838', { metalness: 0.5 }));
  phone.position.set(5.2, 4.2, 1.5); phone.rotation.z = -0.26; g.add(phone);
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(1.8, 3.1), isGyro ? cyan : std('#3a5368'));
  screen.position.set(0, 0, 0.18); phone.add(screen);

  // 上方飞机与下方汽车，表示两种载体都支持
  const plane = miniPlane('#f2f7ff', 0.85);
  plane.position.set(-2.2, 6.4, -3.2); g.add(plane);
  const car = new THREE.Mesh(new THREE.BoxGeometry(2.3, 1.2, 4.0), amber);
  car.position.set(2.8, 1.4, -4.2); g.add(car);

  return {
    group: g,
    env: { sky: '#1a3d5e', fog: 0.003, key: 2.7, hemi: 0.75 },
    animate: (t) => {
      knob.position.x = -5.2 + Math.sin(t * 1.6) * (isGyro ? 0.12 : 0.7);
      knob.position.z = 1.5 + Math.cos(t * 1.6) * (isGyro ? 0.12 : 0.7);
      phone.rotation.z = -0.26 + Math.sin(t * 1.4) * (isGyro ? 0.18 : 0.02);
      plane.position.y = 6.4 + Math.sin(t * 1.5) * 0.25;
      plane.rotation.z = Math.sin(t * 1.5) * 0.1;
    }
  };
}

/** 任务 Tab：跑道起飞 + 目标航点航线沙盘 */
function buildMissionDiorama(data = {}) {
  const g = new THREE.Group();
  g.add(miniAirport(false));
  const mission = String(data.missionId || 'cross');
  const colors = { cross: '#38d6ff', sight: '#ffd24a', carrier: '#ff8a3d', free: '#65e5a0' };
  const accent = colors[mission] || '#38d6ff';
  const glow = std(accent, { emissive: accent, emissiveIntensity: 0.7, roughness: 0.3 });
  const ring = new THREE.Mesh(new THREE.TorusGeometry(4.2, 0.22, 10, 40), glow);
  ring.rotation.x = Math.PI / 2; ring.position.set(6.5, 5.6, -4.5); g.add(ring);
  const ring2 = new THREE.Mesh(new THREE.TorusGeometry(2.6, 0.14, 8, 32), glow);
  ring2.rotation.x = Math.PI / 2; ring2.position.set(6.5, 5.6, -4.5); g.add(ring2);
  const beacon = new THREE.Mesh(new THREE.ConeGeometry(0.8, 2.4, 8), glow);
  beacon.position.set(6.5, 8.2, -4.5); beacon.rotation.x = Math.PI; g.add(beacon);
  const plane = miniPlane('#f4f8ff', 1.05);
  plane.position.set(-4.5, 4.8, 3.5); g.add(plane);
  const pts = [new THREE.Vector3(-4.5, 4.8, 3.5), new THREE.Vector3(1, 6.2, 0), new THREE.Vector3(6.5, 5.6, -4.5)];
  const route = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts),
    new THREE.LineDashedMaterial({ color: accent, dashSize: 0.55, gapSize: 0.35 }));
  route.computeLineDistances(); g.add(route);
  return {
    group: g,
    env: { sky: '#1d4264', fog: 0.003, key: 2.8, hemi: 0.75 },
    animate: (t) => {
      const p = (t * 0.16) % 1;
      const a = new THREE.Vector3().lerpVectors(pts[0], pts[1], Math.min(1, p * 2));
      const pos = p < 0.5 ? a : new THREE.Vector3().lerpVectors(pts[1], pts[2], (p - 0.5) * 2);
      plane.position.copy(pos);
      plane.rotation.y = -0.65 + Math.sin(t * 0.8) * 0.08;
      ring.rotation.z = t * 0.5;
      ring2.rotation.z = -t * 0.8;
      beacon.position.y = 8.2 + Math.sin(t * 2.4) * 0.35;
    }
  };
}

/** 联机 Tab：两架飞机 + 数据链路，合作蓝色 / 对抗红蓝 */
function buildMultiplayerDiorama(data = {}) {
  const g = new THREE.Group();
  g.add(miniAirport(false));
  const versus = data.mode === 'versus';
  const linked = data.connected !== false;
  const a = miniPlane('#e8f5ff', 0.95);
  const b = miniPlane(versus ? '#ff6b57' : '#45d9a0', 0.95);
  a.position.set(-4.6, 5.4, 0); b.position.set(4.6, 5.4, 0);
  g.add(a, b);
  const linkColor = linked ? (versus ? '#ff9a5a' : '#38d6ff') : '#8899aa';
  const link = new THREE.Line(new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(-4.6, 5.4, 0), new THREE.Vector3(0, 7.8, 0), new THREE.Vector3(4.6, 5.4, 0)
  ]), new THREE.LineDashedMaterial({ color: linkColor, dashSize: 0.5, gapSize: 0.3 }));
  link.computeLineDistances(); g.add(link);
  const orb = new THREE.Mesh(new THREE.SphereGeometry(0.45, 12, 10),
    std(linkColor, { emissive: linkColor, emissiveIntensity: 0.9 }));
  orb.position.set(0, 7.8, 0); g.add(orb);
  return {
    group: g,
    env: { sky: '#173a5a', fog: 0.003, key: 2.6, hemi: 0.75 },
    animate: (t) => {
      a.position.y = 5.4 + Math.sin(t * 1.4) * 0.35;
      b.position.y = 5.4 + Math.sin(t * 1.4 + Math.PI) * 0.35;
      a.rotation.z = Math.sin(t * 1.1) * 0.10;
      b.rotation.z = -Math.sin(t * 1.1) * 0.10;
      orb.scale.setScalar(linked ? 1 + Math.sin(t * 3.5) * 0.18 : 0.7);
    }
  };
}

/** 家长 Tab：夜间守护机场 + 安全锁与休息时钟 */
function buildParentDiorama() {
  const g = new THREE.Group();
  g.add(miniAirport(false));
  const gold = std('#ffd24a', { emissive: '#ff9a2a', emissiveIntensity: 0.55, metalness: 0.5 });
  const body = new THREE.Mesh(new THREE.BoxGeometry(3.4, 2.8, 1.2), gold);
  body.position.set(0, 8.4, 0); g.add(body);
  const shackle = new THREE.Mesh(new THREE.TorusGeometry(1.15, 0.28, 10, 28, Math.PI), gold);
  shackle.position.set(0, 9.8, 0); g.add(shackle);
  const dial = new THREE.Mesh(new THREE.TorusGeometry(5.4, 0.16, 8, 44),
    std('#38d6ff', { emissive: '#38d6ff', emissiveIntensity: 0.6 }));
  dial.rotation.x = Math.PI / 2; dial.position.y = 6.4; g.add(dial);
  return {
    group: g,
    env: { sky: '#14253d', fog: 0.005, key: 1.7, hemi: 0.55 },
    animate: (t) => {
      body.position.y = 8.4 + Math.sin(t * 1.2) * 0.2;
      shackle.position.y = 9.8 + Math.sin(t * 1.2) * 0.2;
      dial.rotation.z = t * 0.25;
    }
  };
}

/**
 * 首页中央模拟展示：按 Tab 与当前选择生成实时 3D 内容
 * @returns {Promise<{group, env?, animate?}>}
 */
export async function buildPreview(kind, data = {}) {
  if (kind === 'vehicles') {
    const v = getVehicleById(data.vehicleId);
    const g = new THREE.Group();
    // 归一化后的 GLB 自带缩放与平移，炮塔必须挂在外层未缩放的 holder 上，
    // 才能与车体共享同一套世界坐标（与游戏内 world.js 的挂载方式完全一致）
    const holder = new THREE.Group();
    try {
      if (v.kart) holder.add(buildKartMesh(v));
      else holder.add(await normalizeProp(v.model, 9.5, v.yawOffset));
    } catch (_) {
      const body = new THREE.Mesh(new THREE.BoxGeometry(2.9, 4.2, 8.8), std(v.color));
      body.position.y = 2.1; holder.add(body);
      const cabin = new THREE.Mesh(new THREE.BoxGeometry(2.5, 1.3, 2.4), std(v.cabin));
      cabin.position.set(0, 4.75, -2.4); holder.add(cabin);
    }
    attachVehicleTurret(holder, v);
    g.add(holder);
    // 车轮下的机坪标线
    const pad = new THREE.Mesh(new THREE.PlaneGeometry(14, 14), std('#3b4650', { roughness: 0.95 }));
    pad.rotation.x = -Math.PI / 2; pad.position.y = 0.03; g.add(pad);
    const ring = new THREE.Mesh(new THREE.RingGeometry(5.2, 5.5, 32), std('#ffd24d'));
    ring.rotation.x = -Math.PI / 2; ring.position.y = 0.06; g.add(ring);
    return { group: g };
  }
  if (kind === 'controls') return buildControlsDiorama(data);
  if (kind === 'missions') return buildMissionDiorama(data);
  if (kind === 'multiplayer') return buildMultiplayerDiorama(data);
  if (kind === 'parent') return buildParentDiorama();
  if (kind === 'enemy') return buildEnemyDiorama(data);
  if (kind === 'ammo') return buildAmmoDiorama(data.mode);
  if (kind === 'maps') return buildMapDiorama(data.map, data.weather, data.hour);
  if (kind === 'weather') return buildWeatherDiorama(data.weather, data.hour);
  if (kind === 'view') {
    const g = new THREE.Group();
    g.add(miniAirport(false));
    const plane = miniPlane('#f4f7fb', 1.45);
    plane.position.set(0, 3.2, 0);
    g.add(plane);
    // 按所选视角在飞机周围放置「摄像机」模型与视线，直观展示机位
    const offsets = {
      chase:   [0, 3.2, 9.5],
      cockpit: [0, 1.2, -2.6],
      wing:    [9.5, 3.0, 1.0],
      top:     [0, 14.5, 0.5],
      tower:   [10, 8.5, -10],
      orbit:   [8, 4.5, 8]
    };
    const o = offsets[data.viewId] || offsets.chase;
    const cam = new THREE.Group();
    const body = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.8, 1.6), std('#18c8f5', { emissive: '#0b5e78', emissiveIntensity: 0.5 }));
    cam.add(body);
    const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.45, 0.7, 10), std('#eaf7ff', { emissive: '#38d6ff', emissiveIntensity: 0.4 }));
    lens.rotation.x = Math.PI / 2; lens.position.z = -1.05; cam.add(lens);
    cam.position.set(o[0], 3.2 + o[1], o[2]);
    cam.lookAt(0, 4.2, 0);
    g.add(cam);
    const pts = [new THREE.Vector3(...cam.position), new THREE.Vector3(0, 4.2, 0)];
    const sight = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineDashedMaterial({ color: '#38d6ff', dashSize: 0.5, gapSize: 0.3 }));
    sight.computeLineDistances(); g.add(sight);
    return { group: g, env: { sky: '#244b6c', fog: 0.004, key: 2.6, hemi: 0.8 }, viewAngle: { theta: 0.7, phi: 0.42, autoRotate: false } };
  }
  return buildMapDiorama(null);
}
