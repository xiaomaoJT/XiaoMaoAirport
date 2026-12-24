import * as THREE from 'three';
import { createGLTFLoader } from './gltf-loader.js';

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
  return { group: turn, partsGroup, wingspan: targetWingspan, length: scaledLength, noseAtMinZ, hasOwnWheels: false, wheelNodes: [] };
}

function addProceduralParts(result) {
  const group = result.partsGroup;
  const span = result.wingspan;
  const len = result.length;

  // 精模自带航行灯、襟翼、副翼、舵面与起落架；不再叠加程序补件，
  // 避免坐标系差异导致零件悬浮在机翼外。这里只保留随油门变化的发动机尾焰。
  const jets = [];
  const outerMat = new THREE.MeshBasicMaterial({
    color: '#ff9b3d', transparent: true, opacity: 0,
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
  });
  const coreMat = new THREE.MeshBasicMaterial({
    color: '#cdeaff', transparent: true, opacity: 0,
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
  });
  for (const side of [-1, 1]) {
    const jet = new THREE.Group();
    const outer = new THREE.Mesh(new THREE.ConeGeometry(0.52, 3.4, 12, 1, true), outerMat.clone());
    const core = new THREE.Mesh(new THREE.ConeGeometry(0.26, 2.1, 10, 1, true), coreMat.clone());
    outer.rotation.x = Math.PI / 2;  // 尖端朝 +Z（机尾方向）
    core.rotation.x = Math.PI / 2;
    outer.position.z = 1.3;
    core.position.z = 0.75;
    jet.add(outer, core);
    jet.position.set(side * span * 0.175, 1.15, len * 0.055);
    jet.visible = false;
    group.add(jet);
    jets.push({ group: jet, outer, core });
  }

  return { jets };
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
      if (!m.color || m.transparent) return;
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
}

/** 对飞行中的飞机模型应用涂装 */
export function applyLivery(aircraft, id) {
  applyLiveryToRoot(aircraft?.root, id);
}

export function updateAircraftVisuals(aircraft, state, time) {
  const { parts, wheelNodes } = aircraft;

  // 起落架收放（仅针对自带独立轮子的模型）
  const target = state.gear > 0.5 ? 1 : 0;
  parts.gearAnim = parts.gearAnim === undefined ? target : parts.gearAnim;
  parts.gearAnim += (target - parts.gearAnim) * Math.min(1, 0.08);
  const gearScale = Math.max(0.02, parts.gearAnim);
  if (wheelNodes.length) {
    for (const w of wheelNodes) w.scale.setScalar(gearScale);
  }

  // 发动机尾焰：随油门推力增长而拉长、变亮，带轻微高频抖动
  const t = state.throttle || 0;
  const thrustFx = Math.max(0, (t - 0.35) / 0.65);
  const flicker = 0.92 + Math.sin(time * 37) * 0.06 + Math.sin(time * 63) * 0.03;
  const speedBoost = 1 + Math.min(0.5, (state.speed || 0) / 260);
  for (const jet of parts.jets) {
    jet.group.visible = thrustFx > 0.02;
    if (!jet.group.visible) continue;
    const lenScale = (0.45 + thrustFx * 1.35) * speedBoost * flicker;
    jet.outer.scale.set(0.7 + thrustFx * 0.45, 0.7 + thrustFx * 0.45, lenScale);
    jet.core.scale.set(0.65 + thrustFx * 0.35, 0.65 + thrustFx * 0.35, lenScale * 0.9);
    jet.outer.material.opacity = 0.14 + thrustFx * 0.42;
    jet.core.material.opacity = 0.18 + thrustFx * 0.55;
  }
}
