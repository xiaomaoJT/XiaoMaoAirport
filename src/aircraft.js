import * as THREE from 'three';
import { createGLTFLoader } from './gltf-loader.js';
import { createJetMaterial, glowTexture } from './fx.js';

const loader = createGLTFLoader();
const cache = new Map();

async function loadGLB(url) {
  if (cache.has(url)) return cache.get(url).clone(true);
  const gltf = await loader.loadAsync(url);
  cache.set(url, gltf.scene);
  return gltf.scene.clone(true);
}

/**
 * 自动把不同来源的客机模型归一化为：Y-up、机头朝 -Z、翼展沿 X、最低点 y=0、翼展=目标米数
 */
function normalizeAircraft(root, planeConfig) {
  const targetWingspan = planeConfig.wingspan;
  const targetLength = planeConfig.length;
  // 先计算原始包围盒
  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());

  // 判断是否为 Z-up（高度轴是 Z，且 Y 是长度轴）
  if (size.z < size.x * 0.6 && size.z < size.y * 0.6) {
    root.rotation.x = -Math.PI / 2;
    root.updateMatrixWorld(true);
  }

  // 现在高度轴应为 Y；测量长度轴 Z 两端横截面大小，小的一端是机头
  box.setFromObject(root);
  const len = box.max.z - box.min.z;
  const slice = len * 0.14;
  let frontSpan = 0, backSpan = 0;
  const v = new THREE.Vector3();
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry) return;
    obj.updateWorldMatrix(true, false);
    const pos = obj.geometry.attributes.position;
    for (let i = 0; i < pos.count; i += 3) {
      v.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld);
      if (v.z < box.min.z + slice) {
        frontSpan = Math.max(frontSpan, (box.max.x - box.min.x) * 0.02 + Math.abs(v.y - (box.min.y + box.max.y) / 2));
      } else if (v.z > box.max.z - slice) {
        backSpan = Math.max(backSpan, (box.max.x - box.min.x) * 0.02 + Math.abs(v.y - (box.min.y + box.max.y) / 2));
      }
    }
  });

  // 更稳的判据：比较两端顶点的 (|x| + |y-center|) 均值，机头端更尖
  let frontScore = 0, backScore = 0, frontN = 0, backN = 0;
  const cy = (box.min.y + box.max.y) / 2;
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry) return;
    obj.updateWorldMatrix(true, false);
    const pos = obj.geometry.attributes.position;
    for (let i = 0; i < pos.count; i += 2) {
      v.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld);
      const score = Math.abs(v.x) * 0.7 + Math.abs(v.y - cy) * 1.4;
      if (v.z < box.min.z + slice) { frontScore += score; frontN++; }
      else if (v.z > box.max.z - slice) { backScore += score; backN++; }
    }
  });
  const frontAvg = frontN ? frontScore / frontN : Infinity;
  const backAvg = backN ? backScore / backN : Infinity;
  const noseAtMinZ = frontAvg <= backAvg;

  const wrapper = new THREE.Group();
  wrapper.add(root);

  // 先平移到中心，再统一缩放与转向
  box.setFromObject(root);
  const center = box.getCenter(new THREE.Vector3());
  root.position.sub(center);
  root.position.y += (box.max.y - box.min.y) / 2; // 最低点抬到 y=0
  root.updateMatrixWorld(true);

  // 归一化朝向放在内层，避免被飞行姿态的 root.rotation 覆盖
  // 每个机型的 noseYaw 已按实机渲染逐一校准：保证机头朝 -Z、翼展沿 X
  const normYaw = planeConfig.noseYaw ?? (noseAtMinZ ? 0 : Math.PI);
  wrapper.rotation.y = normYaw;
  wrapper.updateMatrixWorld(true);

  // 必须按「旋转后的 X 跨度」换算翼展：部分 AMVLAB 模型原始机身沿 X、翼展沿 Z，
  // 旋转 90° 后翼展才落到 X 轴。先旋转再测量，避免把机身长度当翼展缩放。
  const orientedBox = new THREE.Box3().setFromObject(wrapper);
  const orientedSize = orientedBox.getSize(new THREE.Vector3());
  const scale = targetWingspan / Math.max(orientedSize.x, 1e-3);
  wrapper.scale.setScalar(scale);

  const turn = new THREE.Group();
  turn.add(wrapper);
  // 补件统一挂在已转正的 turn 下，不再额外旋转 normYaw
  const partsGroup = new THREE.Group();
  turn.add(partsGroup);

  const scaledLength = targetLength || (len * scale);
  const height = orientedSize.y * scale;
  return {
    group: turn, partsGroup, modelWrapper: wrapper,
    wingspan: targetWingspan, length: scaledLength, height,
    noseAtMinZ, hasOwnWheels: false, wheelNodes: []
  };
}

function addProceduralParts(result) {
  const group = result.partsGroup;
  const span = result.wingspan;
  const len = result.length;

  // 精模自带航行灯、襟翼、副翼、舵面与起落架；不再叠加程序补件，
  // 避免坐标系差异导致零件悬浮在机翼外。这里只保留随油门变化的发动机尾焰。
  // 多层喷气尾焰：外层长焰 + 内层白热焰心 + 喷口辉光 + 加力激波菱形
  const jets = [];
  const outerGeo = new THREE.ConeGeometry(0.62, 4.6, 14, 1, true);
  const coreGeo = new THREE.ConeGeometry(0.30, 2.9, 12, 1, true);
  const diamondGeo = new THREE.SphereGeometry(0.22, 8, 6);
  const glowTex = glowTexture();
  for (const side of [-1, 1]) {
    const jet = new THREE.Group();
    const outer = new THREE.Mesh(outerGeo, createJetMaterial({
      hot: '#ffe2a8', mid: '#ff8b28', cool: '#c4320e'
    }));
    const core = new THREE.Mesh(coreGeo, createJetMaterial({
      hot: '#ffffff', mid: '#fff0c4', cool: '#ff9b38'
    }));
    outer.rotation.x = Math.PI / 2;  // 尖端朝 +Z（机尾方向），uv.y=0 在喷口
    core.rotation.x = Math.PI / 2;
    outer.position.z = 2.0;
    core.position.z = 1.15;
    jet.add(outer, core);

    const halo = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTex, color: '#ffb257', transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
    }));
    halo.position.z = 0.25;
    jet.add(halo);

    const diamonds = [];
    for (let k = 0; k < 3; k++) {
      const dm = new THREE.Mesh(diamondGeo, new THREE.MeshBasicMaterial({
        color: '#fff4cc', transparent: true, opacity: 0,
        blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
      }));
      dm.position.z = 1.0 + k * 1.05;
      dm.scale.set(0.85 - k * 0.14, 0.85 - k * 0.14, 1.6 - k * 0.3);
      jet.add(dm);
      diamonds.push(dm);
    }
    jet.position.set(side * span * 0.175, 1.15, len * 0.055);
    jet.visible = false;
    group.add(jet);
    jets.push({ group: jet, outer, core, halo, diamonds });
  }

  // 可收放起落架：多数 GLB 把轮子烘焙进单一网格，无法单独旋转；
  // 这里增加 3 组程序化支柱+机轮，收起时向上收入机腹，
  // 同时用局部裁剪面把模型自带的低处轮子隐藏，保证「收起=轮子不见」。
  const gearHeight = Math.max(1.8, Math.min(4.2, (result.height || 6) * 0.22));
  const wheelR = Math.max(0.38, Math.min(1.15, span * 0.015));
  const strutMat = new THREE.MeshStandardMaterial({ color: '#b8c4cf', roughness: 0.35, metalness: 0.72 });
  const tireMat = new THREE.MeshStandardMaterial({ color: '#1b1f24', roughness: 0.92 });
  const rimMat = new THREE.MeshStandardMaterial({ color: '#d9e2ea', roughness: 0.32, metalness: 0.65 });
  const gear = new THREE.Group();
  const assemblies = [];
  const spots = [
    { x: 0, z: -len * 0.33, twin: false, swing: 0.9 },
    { x: -span * 0.13, z: len * 0.04, twin: true, swing: -0.9 },
    { x: span * 0.13, z: len * 0.04, twin: true, swing: -0.9 }
  ];
  for (const sp of spots) {
    const a = new THREE.Group();
    a.position.set(sp.x, 0, sp.z);
    const strut = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.22, gearHeight, 8), strutMat);
    strut.position.y = gearHeight / 2 + wheelR * 0.6;
    a.add(strut);
    const offsets = sp.twin ? [-wheelR * 0.75, wheelR * 0.75] : [0];
    for (const ox of offsets) {
      const tire = new THREE.Mesh(new THREE.CylinderGeometry(wheelR, wheelR, wheelR * 0.42, 12), tireMat);
      tire.rotation.z = Math.PI / 2;
      tire.position.set(ox, wheelR, 0);
      tire.castShadow = true;
      a.add(tire);
      const rim = new THREE.Mesh(new THREE.CylinderGeometry(wheelR * 0.46, wheelR * 0.46, wheelR * 0.44, 10), rimMat);
      rim.rotation.z = Math.PI / 2;
      rim.position.set(ox, wheelR, 0);
      a.add(rim);
    }
    a.userData.swing = sp.swing;
    gear.add(a);
    assemblies.push(a);
  }
  group.add(gear);
  const cutPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 50);

  return { jets, gear: { group: gear, assemblies, gearHeight, cutPlane } };
}

/* ---------- 程序化飞机贴图：腰线 / 尾徽 / 翼标（无需改 GLB，随涂装变色） ---------- */
const decalTextures = new Map();
function decalTexture(key, w, h, draw) {
  if (decalTextures.has(key)) return decalTextures.get(key);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  draw(ctx, w, h);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  decalTextures.set(key, tex);
  return tex;
}

function stripeTexture(isFighter) {
  return decalTexture(isFighter ? 'stripe-fighter' : 'stripe-airliner', 512, 1024, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    // 竖向色带（canvas X = 弧角方向，Y = 机身长度方向）
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(140, 0, 232, h);
    ctx.fillStyle = '#0b2740';
    ctx.fillRect(128, 0, 8, h);
    ctx.fillRect(376, 0, 8, h);
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.font = 'bold 96px "PingFang SC", "Helvetica Neue", Arial, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineWidth = 9; ctx.strokeStyle = 'rgba(6, 26, 44, 0.85)';
    ctx.fillStyle = '#ffffff';
    const text = isFighter ? 'XIAOMAO AIR FORCE' : 'XIAOMAO AIRPORT';
    ctx.strokeText(text, 0, 4);
    ctx.fillText(text, 0, 4);
    ctx.restore();
    // 两端小箭头
    for (const y of [130, 894]) {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.moveTo(w * 0.5, y - 34); ctx.lineTo(w * 0.5 + 40, y);
      ctx.lineTo(w * 0.5, y + 34); ctx.lineTo(w * 0.5 - 40, y);
      ctx.closePath(); ctx.fill();
    }
  });
}

function tailBadgeTexture() {
  return decalTexture('tail-badge', 256, 256, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 10; ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(128, 22); ctx.lineTo(224, 64); ctx.lineTo(224, 168);
    ctx.lineTo(128, 234); ctx.lineTo(32, 168); ctx.lineTo(32, 64);
    ctx.closePath(); ctx.stroke();
    ctx.strokeStyle = '#38d6ff'; ctx.lineWidth = 16; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(64, 138); ctx.lineTo(128, 96); ctx.lineTo(192, 138); ctx.stroke();
    ctx.strokeStyle = '#ffb54d'; ctx.lineWidth = 14;
    ctx.beginPath(); ctx.moveTo(82, 172); ctx.lineTo(128, 140); ctx.lineTo(174, 172); ctx.stroke();
    ctx.fillStyle = '#ffb54d';
    ctx.beginPath(); ctx.arc(128, 62, 8, 0, Math.PI * 2); ctx.fill();
  });
}

function roundelTexture() {
  return decalTexture('wing-roundel', 256, 256, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    const cx = 128, cy = 128;
    ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.arc(cx, cy, 104, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#38d6ff'; ctx.beginPath(); ctx.arc(cx, cy, 82, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.arc(cx, cy, 56, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#ffb54d'; ctx.beginPath(); ctx.arc(cx, cy, 30, 0, Math.PI * 2); ctx.fill();
  });
}

/** 给归一化后的飞机叠加涂装贴花（机身腰线、垂尾徽章、机翼圆标） */
export function addLiveryDecals(parent, info) {
  const g = new THREE.Group();
  g.name = 'livery-decals';
  const span = info.wingspan, len = info.length, h = info.height || 6;
  const isFighter = info.role === 'fighter';
  const stripeMat = new THREE.MeshStandardMaterial({
    map: stripeTexture(isFighter), color: '#38d6ff', transparent: true,
    roughness: 0.42, metalness: 0.12, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -2
  });
  stripeMat.userData.__decal = true;
  stripeMat.userData.__decalTint = true;

  // 机身两侧弧形腰线：CylinderGeometry 的 θ=0 在 +Z，旋转到 Z 轴后需以 θ=π/2 对准 +X 侧面
  const r = len * 0.055;
  const cylLen = len * 0.46;
  for (const side of [1, -1]) {
    const geo = new THREE.CylinderGeometry(r, r, cylLen, 16, 1, true, Math.PI / 2 - 0.52, 1.04);
    geo.rotateX(Math.PI / 2);
    if (side < 0) geo.rotateY(Math.PI);
    const mesh = new THREE.Mesh(geo, stripeMat);
    mesh.position.set(0, h * 0.48, len * 0.02);
    mesh.renderOrder = 2;
    g.add(mesh);
  }

  // 垂尾徽章（战斗机双垂尾取两侧，客机单垂尾贴两面）
  const badgeMat = new THREE.MeshStandardMaterial({
    map: tailBadgeTexture(), transparent: true, roughness: 0.45,
    depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2
  });
  badgeMat.userData.__decal = true;
  const badgeSize = isFighter ? h * 0.20 : h * 0.28;
  const tailX = isFighter ? span * 0.14 : span * 0.012;
  const tailY = isFighter ? h * 0.62 : h * 0.78;
  for (const side of [1, -1]) {
    const badge = new THREE.Mesh(new THREE.PlaneGeometry(badgeSize, badgeSize), badgeMat);
    badge.position.set(side * tailX, tailY, len * 0.40);
    badge.rotation.y = side * Math.PI / 2;
    badge.renderOrder = 2;
    g.add(badge);
  }

  // 机翼上表面圆标
  const roundelMat = new THREE.MeshStandardMaterial({
    map: roundelTexture(), transparent: true, roughness: 0.45,
    depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2
  });
  roundelMat.userData.__decal = true;
  const rSize = Math.min(span * 0.075, len * 0.11);
  for (const side of [1, -1]) {
    const rd = new THREE.Mesh(new THREE.PlaneGeometry(rSize, rSize), roundelMat);
    rd.position.set(side * span * 0.30, h * 0.32, len * 0.06);
    rd.rotation.x = -Math.PI / 2;
    rd.renderOrder = 2;
    g.add(rd);
  }
  parent.add(g);
  return g;
}

export async function createAircraft(planeConfig) {
  const raw = await loadGLB(planeConfig.model);
  const result = normalizeAircraft(raw, planeConfig);

  // 检测自带独立轮子节点（Grab3D 精模）
  const wheelNodes = [];
  result.group.traverse((obj) => {
    if (/wheel/i.test(obj.name)) wheelNodes.push(obj);
  });
  result.hasOwnWheels = wheelNodes.length >= 2;
  result.wheelNodes = wheelNodes;

  // 优化材质：开启环境反射，修正金属度与粗糙度，让蒙皮质感真实
  result.group.traverse((obj) => {
    if (obj.isMesh) {
      obj.castShadow = true;
      obj.receiveShadow = true;
      if (obj.material) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          m.envMapIntensity = 1.15;
          if (m.metalness === undefined || m.metalness > 0.9) m.metalness = 0.35;
          if (m.roughness === undefined || m.roughness > 0.95) m.roughness = 0.55;
          // 客机蒙皮：银白色金属漆
          if (m.metalness > 0.2 && m.metalness < 0.6 && m.roughness < 0.7) {
            m.metalness = 0.55;
            m.roughness = Math.max(m.roughness, 0.32);
          }
          m.needsUpdate = true;
        }
      }
    }
  });

  const parts = addProceduralParts(result, planeConfig.detail);
  addLiveryDecals(result.partsGroup, {
    wingspan: result.wingspan, length: result.length, height: result.height, role: planeConfig.role
  });
  // 每架飞机独立克隆材质，避免局部裁剪面影响机库预览或 AI 交通
  result.modelWrapper?.traverse((obj) => {
    if (!obj.isMesh || !obj.material) return;
    if (Array.isArray(obj.material)) {
      obj.material = obj.material.map(m => {
        const c = m.clone();
        c.clippingPlanes = [parts.gear.cutPlane];
        delete c.userData.__baseColor;
        return c;
      });
    } else {
      const c = obj.material.clone();
      c.clippingPlanes = [parts.gear.cutPlane];
      delete c.userData.__baseColor;
      obj.material = c;
    }
  });
  return { root: result.group, parts, wheelNodes, config: planeConfig };
}


/* ---------- 涂装方案 ---------- */
export const LIVERIES = [
  { id: 'factory', name: '原厂涂装', color: '#e8eef5', h: null, s: null, l: 1.0 },
  { id: 'xiaomao', name: '小宇仔蓝', color: '#3aa8ff', h: 0.57, s: 0.72, l: 0.62 },
  { id: 'sunset',  name: '朝阳橙',   color: '#ff9440', h: 0.065, s: 0.85, l: 0.64 },
  { id: 'aurora',  name: '极光青',   color: '#38e0c8', h: 0.47, s: 0.70, l: 0.60 },
  { id: 'crimson', name: '赤霞红',   color: '#d8323c', h: 0.985, s: 0.72, l: 0.56 },
  { id: 'ocean',   name: '沧海蓝',   color: '#2468b8', h: 0.60, s: 0.70, l: 0.52 },
  { id: 'jade',    name: '青云绿',   color: '#1f9f86', h: 0.465, s: 0.68, l: 0.48 },
  { id: 'silver',  name: '星辉银',   color: '#c8d4e2', h: 0.58, s: 0.22, l: 0.78 }
];

/** 收集模型可换色的蒙皮材质（跳过玻璃、轮胎、深色部件） */
function collectSkinMaterials(root) {
  const list = [];
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.material) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    mats.forEach((m, i) => {
      // 注意：MeshStandardMaterial 默认 emissiveIntensity=1（即使没有自发光），不能用它过滤
      if (!m.color || m.transparent || m.userData.__decal) return;
      if (!m.userData.__baseColor) m.userData.__baseColor = m.color.clone();
      const hsl = {};
      m.userData.__baseColor.getHSL(hsl);
      // 只给浅色、低饱和的机身蒙皮上色，保留舷窗、起落架、发动机细节
      if (hsl.l < 0.42 || hsl.s > 0.55) return;
      if (!list.includes(m)) list.push(m);
    });
  });
  return list;
}

/** 对任意 3D 模型根节点应用涂装（机库预览与飞行场景共用） */
export function applyLiveryToRoot(root, id) {
  if (!root) return;
  const lv = LIVERIES.find(x => x.id === id) || LIVERIES[0];
  const mats = collectSkinMaterials(root);
  for (const m of mats) {
    const base = m.userData.__baseColor;
    if (lv.h === null) {
      m.color.copy(base);
    } else {
      const hsl = {};
      base.getHSL(hsl);
      m.color.setHSL(lv.h, Math.max(hsl.s, lv.s), lv.l);
    }
    m.needsUpdate = true;
  }
  // 贴花腰线跟随涂装染色（原厂涂装用品牌青）
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.material) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if (m.userData.__decalTint) {
        m.color.set(lv.h === null ? '#38d6ff' : lv.color);
        m.needsUpdate = true;
      }
    }
  });
}

/** 对飞行中的飞机模型应用涂装 */
export function applyLivery(aircraft, id) {
  applyLiveryToRoot(aircraft?.root, id);
}

export function updateAircraftVisuals(aircraft, state, time) {
  const { parts, wheelNodes } = aircraft;

  // 起落架收放：程序化轮组向上收入机腹，并隐藏模型自带的低处轮子
  const target = state.gear > 0.5 ? 1 : 0;
  parts.gearAnim = parts.gearAnim === undefined ? target : parts.gearAnim;
  parts.gearAnim += (target - parts.gearAnim) * Math.min(1, 0.08);
  const g = parts.gearAnim;
  if (parts.gear) {
    const { assemblies, gearHeight, cutPlane } = parts.gear;
    const tuck = (1 - g) * (gearHeight + 0.8);
    for (const a of assemblies) {
      a.visible = g > 0.04;
      a.position.y = tuck;
      a.rotation.x = (1 - g) * (a.userData.swing || 0);
      a.scale.setScalar(Math.max(0.05, g));
    }
    // 模型自带起落架/轮子位于底部：收起时抬高裁剪面将其隐去。
    // Three.js 的 clippingPlanes 是「世界空间」平面，必须随飞机矩阵变换到世界坐标，
    // 否则飞到空中后平面仍留在地面高度，轮子根本不会被裁掉。
    const cutY = (1 - g) * (gearHeight * 0.62);
    const root = aircraft.root;
    root.updateMatrixWorld(true);
    const wn = new THREE.Vector3(0, 1, 0).transformDirection(root.matrixWorld);
    const wp = new THREE.Vector3(0, cutY, 0).applyMatrix4(root.matrixWorld);
    cutPlane.setFromNormalAndCoplanarPoint(wn, wp);
  }
  if (wheelNodes.length) {
    for (const w of wheelNodes) w.scale.setScalar(Math.max(0.02, g));
  }

  // 发动机尾焰：随油门与加力拉长、变亮，高频脉动 + 激波菱形
  const t = state.throttle || 0;
  const thrustFx = Math.max(0, (t - 0.30) / 0.70);
  const boostFx = state.boostActive ? 1 : 0;
  const flicker = 0.92 + Math.sin(time * 37) * 0.06 + Math.sin(time * 63) * 0.03;
  const speedBoost = 1 + Math.min(0.45, (state.speed || 0) / 280);
  const power = Math.min(1.6, thrustFx + boostFx * 0.65);
  for (const jet of parts.jets) {
    jet.group.visible = thrustFx > 0.02 || boostFx > 0;
    if (!jet.group.visible) continue;
    const lenScale = (0.50 + thrustFx * 1.25 + boostFx * 1.45) * speedBoost * flicker;
    const rad = 0.72 + thrustFx * 0.42 + boostFx * 0.30;
    jet.outer.scale.set(rad, rad, lenScale);
    jet.core.scale.set(rad * 0.88, rad * 0.88, lenScale * 0.86);
    // 加力时整体转为蓝白等离子色，巡航为琥珀色
    jet.outer.material.uniforms.uTime.value = time;
    jet.outer.material.uniforms.uPower.value = power;
    jet.outer.material.uniforms.uBoost.value = boostFx;
    jet.outer.material.uniforms.uHot.value.set(boostFx ? '#e8fbff' : '#ffe6ab');
    jet.outer.material.uniforms.uMid.value.set(boostFx ? '#52c8ff' : '#ff8f2c');
    jet.outer.material.uniforms.uCool.value.set(boostFx ? '#1f6dff' : '#b8320d');
    jet.core.material.uniforms.uTime.value = time + 0.37;
    jet.core.material.uniforms.uPower.value = power;
    jet.core.material.uniforms.uBoost.value = boostFx;
    jet.core.material.uniforms.uHot.value.set('#ffffff');
    jet.core.material.uniforms.uMid.value.set(boostFx ? '#b9f4ff' : '#fff0c6');
    jet.core.material.uniforms.uCool.value.set(boostFx ? '#4fd4ff' : '#ff9c35');

    const haloK = Math.min(1, 0.16 + thrustFx * 0.52 + boostFx * 0.42);
    jet.halo.material.opacity = haloK * (0.9 + 0.1 * Math.sin(time * 41));
    jet.halo.material.color.set(boostFx ? '#7ce2ff' : '#ffa94d');
    jet.halo.scale.setScalar((1.2 + thrustFx * 1.1 + boostFx * 1.6) * (0.95 + 0.05 * Math.sin(time * 29)));

    const showDiamonds = boostFx > 0 || thrustFx > 0.55;
    for (let k = 0; k < jet.diamonds.length; k++) {
      const dm = jet.diamonds[k];
      dm.visible = showDiamonds;
      if (!showDiamonds) continue;
      const pulse = 0.75 + 0.25 * Math.sin(time * 47 - k * 2.1);
      dm.material.opacity = Math.min(0.95, (0.25 + thrustFx * 0.35 + boostFx * 0.5) * pulse);
      dm.material.color.set(boostFx ? '#c8f7ff' : '#fff0c2');
      const sc = (0.8 + boostFx * 0.45) * pulse * (1 - k * 0.12);
      dm.scale.set(sc, sc, sc * 1.7);
    }
  }
}
