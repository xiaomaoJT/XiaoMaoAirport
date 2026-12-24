import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

const loader = new GLTFLoader();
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
  const partsGroup = new THREE.Group();
  partsGroup.rotation.y = normYaw;
  turn.add(partsGroup);

  const scaledLength = targetLength || (len * scale);
  return { group: turn, partsGroup, wingspan: targetWingspan, length: scaledLength, noseAtMinZ, hasOwnWheels: false, wheelNodes: [] };
}

function addProceduralParts(result) {
  const group = result.partsGroup;
  const span = result.wingspan;
  const len = result.length;

  const flapMat = new THREE.MeshStandardMaterial({ color: '#eef3f8', roughness: 0.45, metalness: 0.2 });
  const gearMat = new THREE.MeshStandardMaterial({ color: '#3a444e', roughness: 0.7, metalness: 0.3 });
  const tireMat = new THREE.MeshStandardMaterial({ color: '#1f252b', roughness: 0.95 });
  const jetMat = new THREE.MeshBasicMaterial({ color: '#a8dcff', transparent: true, opacity: 0.32, depthWrite: false });

  // 襟翼：机翼后缘（机头 -Z，后缘在 +Z 侧）；收起时隐藏，放下才显现
  const flaps = [];
  for (const side of [-1, 1]) {
    const pivot = new THREE.Group();
    pivot.position.set(side * span * 0.24, 1.35, len * 0.06);
    const blade = new THREE.Mesh(new THREE.BoxGeometry(span * 0.16, 0.12, len * 0.05), flapMat);
    blade.position.z = len * 0.025;
    pivot.add(blade);
    pivot.visible = false;
    group.add(pivot);
    flaps.push(pivot);
  }

  // 起落架（高精模型已有可独立缩放的轮子，低模用补件）
  const gearGroup = new THREE.Group();
  if (result.hasOwnWheels) {
    gearGroup.visible = false; // 由自带 wheel 节点承担
  } else {
    const strutGeo = new THREE.CylinderGeometry(0.18, 0.18, 2.4, 6);
    const tireGeo = new THREE.CylinderGeometry(0.7, 0.7, 0.36, 10);
    for (const [x, z] of [[0, -len * 0.36], [-span * 0.1, len * 0.02], [span * 0.1, len * 0.02]]) {
      const strut = new THREE.Mesh(strutGeo, gearMat);
      strut.position.set(x, 1.2, z);
      gearGroup.add(strut);
      for (const dx of [-0.28, 0.28]) {
        const tire = new THREE.Mesh(tireGeo, tireMat);
        tire.rotation.z = Math.PI / 2;
        tire.position.set(x + dx, 0.7, z);
        gearGroup.add(tire);
      }
    }
    group.add(gearGroup);
  }

  // 引擎喷流（翼下两台）
  const jets = [];
  for (const side of [-1, 1]) {
    const jet = new THREE.Mesh(new THREE.ConeGeometry(0.65, 3.6, 10, 1, true), jetMat.clone());
    jet.rotation.x = Math.PI / 2; // 尖端朝 +Z（后方）
    jet.position.set(side * span * 0.17, 1.0, len * 0.03);
    group.add(jet);
    jets.push(jet);
  }

  // 翼尖航行灯（partsGroup 已按 normYaw 翻转，故 X 取反使左红右绿）
  const navL = new THREE.Mesh(new THREE.SphereGeometry(0.42, 8, 6), new THREE.MeshBasicMaterial({ color: '#ff5a5a' }));
  navL.position.set(span * 0.5, 1.4, len * 0.02);
  const navR = navL.clone();
  navR.material = new THREE.MeshBasicMaterial({ color: '#5ef2a0' });
  navR.position.x = -span * 0.5;
  const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.4, 8, 6), new THREE.MeshBasicMaterial({ color: '#ffffff' }));
  beacon.position.set(0, 3.6, len * 0.44);
  group.add(navL, navR, beacon);

  // 副翼（外翼后缘）：随滚转输入反向偏转
  const ailerons = [];
  for (const side of [-1, 1]) {
    const pivot = new THREE.Group();
    pivot.position.set(side * span * 0.40, 1.28, len * 0.055);
    const blade = new THREE.Mesh(new THREE.BoxGeometry(span * 0.09, 0.10, len * 0.032), flapMat);
    blade.position.z = len * 0.016;
    pivot.add(blade);
    group.add(pivot);
    ailerons.push(pivot);
  }

  // 升降舵（尾翼后缘）
  const elevator = new THREE.Group();
  elevator.position.set(0, 2.05, len * 0.475);
  const elevBlade = new THREE.Mesh(new THREE.BoxGeometry(span * 0.14, 0.10, len * 0.032), flapMat);
  elevBlade.position.z = len * 0.016;
  elevator.add(elevBlade);
  group.add(elevator);

  // 方向舵（垂直尾翼后缘）
  const rudder = new THREE.Group();
  rudder.position.set(0, 4.2, len * 0.478);
  const rudBlade = new THREE.Mesh(new THREE.BoxGeometry(0.12, 1.9, len * 0.028), flapMat);
  rudBlade.position.z = len * 0.014;
  rudder.add(rudBlade);
  group.add(rudder);

  return { flaps, gearGroup, jets, beacon, navL, navR, ailerons, elevator, rudder };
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

export function updateAircraftVisuals(aircraft, state, time) {
  const { parts, wheelNodes, config } = aircraft;
  const flapAngle = state.flaps * 0.62; // 最大约 35°
  for (const p of parts.flaps) {
    p.visible = state.flaps > 0.05;
    p.rotation.x = -flapAngle;
  }

  // 副翼（滚转输入）与升降舵（俯仰输入）真实偏转
  if (parts.ailerons) {
    const a = -state.rollInput * 0.42;
    parts.ailerons[0].rotation.x = a;  // 左副翼
    parts.ailerons[1].rotation.x = -a; // 右副翼
  }
  if (parts.elevator) {
    parts.elevator.rotation.x = -state.pitchInput * 0.34;
  }
  if (parts.rudder) {
    parts.rudder.rotation.y = state.yawInput * 0.38;
  }

  // 起落架收放（带动画过渡）
  const target = state.gear > 0.5 ? 1 : 0;
  parts.gearAnim = parts.gearAnim === undefined ? target : parts.gearAnim;
  parts.gearAnim += (target - parts.gearAnim) * Math.min(1, 0.08);
  const gearScale = Math.max(0.02, parts.gearAnim);
  if (wheelNodes.length) {
    for (const w of wheelNodes) w.scale.setScalar(gearScale);
  }
  parts.gearGroup.visible = !wheelNodes.length && parts.gearAnim > 0.05;
  parts.gearGroup.scale.setScalar(gearScale);

  // 喷流随机油量变化（仅空中可见，避免地面滑跑时遮挡跑道）
  for (const jet of parts.jets) {
    const t = state.throttle;
    jet.scale.set(0.6 + t * 0.5, 0.5 + t * 1.2, 0.6 + t * 0.5);
    jet.material.opacity = 0.06 + t * 0.2;
    jet.visible = !state.onGround && t > 0.08;
  }

  // 频闪灯
  parts.beacon.visible = Math.sin(time * 4) > 0.4;
}
