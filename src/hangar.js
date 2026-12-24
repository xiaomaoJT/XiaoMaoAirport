import * as THREE from 'three';
import { applyLiveryToRoot } from './aircraft.js';
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

/**
 * 机库 360° 全景预览
 *
 * 独立渲染器（不与主场景抢 GPU），支持：
 *  - 拖拽水平旋转 360°（无限角度）
 *  - 双指 / 滚轮缩放
 *  - 上下拖拽调整视角仰角
 *  - 空闲时自动转台旋转
 *  - 真实 IBL 环境反射 + 转台灯光 + 接触阴影
 */

const loader = new GLTFLoader();
const cache = new Map();

async function loadGLB(url) {
  if (cache.has(url)) return cache.get(url).clone(true);
  const gltf = await loader.loadAsync(url);
  cache.set(url, gltf.scene);
  return gltf.scene.clone(true);
}

/**
 * 检测机头朝向：比较机身两端的横向截面，窄的一端是机头
 * 返回 true 表示机头在 -Z 方向
 */
function detectNose(root, box) {
  const len = box.max.z - box.min.z;
  const slice = len * 0.13;
  let frontScore = 0, frontN = 0, backScore = 0, backN = 0;
  const v = new THREE.Vector3();
  const cy = (box.min.y + box.max.y) / 2;

  root.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry) return;
    obj.updateWorldMatrix(true, false);
    const pos = obj.geometry.attributes.position;
    for (let i = 0; i < pos.count; i += 3) {
      v.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld);
      const score = Math.abs(v.x) * 0.7 + Math.abs(v.y - cy) * 1.4;
      if (v.z < box.min.z + slice) { frontScore += score; frontN++; }
      else if (v.z > box.max.z - slice) { backScore += score; backN++; }
    }
  });

  if (!frontN || !backN) return true;
  return (frontScore / frontN) <= (backScore / backN);
}

export class Hangar {
  constructor(canvas) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({
      canvas, antialias: true, alpha: true, powerPreference: 'high-performance'
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.1, 500);

    this.turntable = new THREE.Group();
    this.scene.add(this.turntable);

    this.planeHolder = new THREE.Group();
    this.turntable.add(this.planeHolder);

    // 灯光
    const key = new THREE.DirectionalLight('#fff3dd', 3.0);
    key.position.set(6, 9, 7);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.camera.near = 1;
    key.shadow.camera.far = 60;
    key.shadow.camera.left = -22;
    key.shadow.camera.right = 22;
    key.shadow.camera.top = 22;
    key.shadow.camera.bottom = -22;
    key.shadow.bias = -0.0008;
    this.scene.add(key);
    this.key = key;

    const fill = new THREE.DirectionalLight('#a8ccff', 1.1);
    fill.position.set(-8, 4, -6);
    this.scene.add(fill);

    const rim = new THREE.DirectionalLight('#ffd9a0', 1.4);
    rim.position.set(-3, 5, -9);
    this.scene.add(rim);

    this.scene.add(new THREE.HemisphereLight('#bfe0ff', '#3a4350', 0.7));

    // 转台
    const disc = new THREE.Mesh(
      new THREE.CylinderGeometry(21, 21.6, 0.9, 64),
      new THREE.MeshStandardMaterial({ color: '#141b26', roughness: 0.42, metalness: 0.65 })
    );
    disc.position.y = -0.45;
    disc.receiveShadow = true;
    this.scene.add(disc);
    this.disc = disc;

    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(21.2, 0.24, 8, 96),
      new THREE.MeshBasicMaterial({ color: '#38d6ff', toneMapped: false })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.05;
    this.scene.add(ring);
    this.ring = ring;
    this.baseDiscR = 21;

    // 地平线网格
    const grid = new THREE.GridHelper(160, 40, '#1c4d66', '#12283a');
    grid.position.y = -0.92;
    grid.material.transparent = true;
    grid.material.opacity = 0.35;
    this.scene.add(grid);

    // IBL
    this.loadEnv();

    // 交互状态
    this.theta = Math.PI * 0.5;   // 水平角
    this.phi = 0.30;             // 仰角
    this.dist = 58;              // 距离
    this.autoRotate = true;
    this.idleTime = 0;
    this.dragging = false;
    this.lastX = 0;
    this.lastY = 0;
    this.active = false;
    this.current = null;
    this.pinchStart = 0;

    this.bind();
    this.resize();
  }

  loadEnv() {
    const rgbe = new HDRLoader();
    rgbe.load('./textures/kloofendal_48d_partly_cloudy_puresky_2k.hdr', (hdr) => {
      hdr.mapping = THREE.EquirectangularReflectionMapping;
      const pmrem = new THREE.PMREMGenerator(this.renderer);
      const rt = pmrem.fromEquirectangular(hdr);
      this.scene.environment = rt.texture;
      this.scene.environmentIntensity = 0.9;
      pmrem.dispose();
    });
  }

  bind() {
    const c = this.canvas;

    const onDown = (e) => {
      this.dragging = true;
      this.idleTime = 0;
      this.autoRotate = false;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      c.setPointerCapture?.(e.pointerId);
    };
    const onMove = (e) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.theta -= dx * 0.011;
      this.phi = Math.max(-0.32, Math.min(0.85, this.phi + dy * 0.005));
    };
    const onUp = (e) => {
      this.dragging = false;
      c.releasePointerCapture?.(e.pointerId);
    };

    c.addEventListener('pointerdown', onDown);
    c.addEventListener('pointermove', onMove);
    c.addEventListener('pointerup', onUp);
    c.addEventListener('pointercancel', onUp);
    c.addEventListener('pointerleave', onUp);

    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const minD = this.discR * 1.45, maxD = this.discR * 5.5;
      this.dist = Math.max(minD, Math.min(maxD, this.dist + e.deltaY * 0.06));
    }, { passive: false });

    // 双指缩放
    const touches = new Map();
    c.addEventListener('touchstart', (e) => {
      for (const t of e.changedTouches) touches.set(t.identifier, t);
      if (touches.size === 2) {
        const [a, b] = [...touches.values()];
        this.pinchStart = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      }
    }, { passive: true });
    c.addEventListener('touchmove', (e) => {
      for (const t of e.changedTouches) touches.set(t.identifier, t);
      if (touches.size === 2) {
        const [a, b] = [...touches.values()];
        const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        if (this.pinchStart) {
          const minD = this.discR * 1.45, maxD = this.discR * 5.5;
          this.dist = Math.max(minD, Math.min(maxD, this.dist * (this.pinchStart / Math.max(1, d))));
        }
        this.pinchStart = d;
      }
    }, { passive: true });
    c.addEventListener('touchend', (e) => {
      for (const t of e.changedTouches) touches.delete(t.identifier);
      if (touches.size < 2) this.pinchStart = 0;
    }, { passive: true });
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width));
    const h = Math.max(1, Math.round(r.height));
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /**
   * 切换展示的飞机
   * @param {object} planeConfig 机型配置
   * @param {THREE.Object3D} normalizedRoot 已归一化的模型根节点
   */
  async setPlane(planeConfig, normalizedRoot) {
    this.current = planeConfig;
    if (this.planeHolder.children.length) {
      this.planeHolder.clear();
    }
    if (normalizedRoot) {
      this.planeHolder.add(normalizedRoot);
      this.planeHolder.updateMatrixWorld(true);

      // 圆盘与镜头距离随翼展自适应：翼展约占圆盘直径 80%，各机型视觉比例一致
      const span = planeConfig?.wingspan || 36;
      this.discR = Math.max(11, span * 0.62);
      const k = this.discR / this.baseDiscR;
      this.disc.scale.set(k, 1, k);
      this.ring.scale.set(k, k, 1);
      this.key.shadow.camera.left = -(this.discR + 3);
      this.key.shadow.camera.right = this.discR + 3;
      this.key.shadow.camera.top = this.discR + 3;
      this.key.shadow.camera.bottom = -(this.discR + 3);
      this.key.shadow.camera.updateProjectionMatrix();
      this.baseDist = Math.max(22, this.discR * 2.8);
      const box2 = new THREE.Box3().setFromObject(this.planeHolder);
      const s2 = box2.getSize(new THREE.Vector3());
      this.targetY = s2.y * 0.45;
    }
    this.theta = Math.PI * 0.5;
    this.phi = 0.22;
    this.discR = this.discR || this.baseDiscR;
    this.dist = this.baseDist || 58;
    this.idleTime = 0;
    this.autoRotate = true;
  }

  /**
   * 直接从 GLB 加载并展示（用于机库列表即时预览）
   */
  async showModel(url, planeConfig) {
    try {
      const raw = await loadGLB(url);
      // 归一化到真实米制：按翼展缩放，机头朝 -Z，底面贴转台
      const normalized = this.normalizeForHangar(raw, planeConfig);
      if (this.livery) {
        // setPlane 内部会设置 this.planeHolder
        const prev = this.livery;
        this.livery = null;
        this.setPlane(planeConfig, normalized);
        this.setLivery(prev);
      } else {
        this.setPlane(planeConfig, normalized);
      }
    } catch (e) {
      console.error('机库预览加载失败', e);
    }
  }

  /** 机库预览换涂装 */
  setLivery(id) {
    this.livery = id;
    if (this.planeHolder) applyLiveryToRoot(this.planeHolder, id);
  }

  /** 把任意来源的模型归一化成一致的展示姿态 */
  normalizeForHangar(root, planeConfig) {
    const box = new THREE.Box3().setFromObject(root);
    const size = box.getSize(new THREE.Vector3());
    // 统一按翼展缩放到米制
    const targetSpan = planeConfig?.wingspan || 36;
    const horiz = Math.max(size.x, size.z);
    const scale = targetSpan / Math.max(horiz, 1e-3);

    // 判断机头朝向（用两端的横向跨度对比，窄的一端是机头）
    const noseAtMinZ = detectNose(root, box);
    const wrapper = new THREE.Group();
    wrapper.add(root);
    wrapper.scale.setScalar(scale);
    wrapper.rotation.y = noseAtMinZ ? 0 : Math.PI;
    wrapper.updateMatrixWorld(true);

    // 材质优化：客机蒙皮质感
    wrapper.traverse((obj) => {
      if (!obj.isMesh || !obj.material) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        m.envMapIntensity = 1.2;
        if (m.metalness === undefined || m.metalness > 0.9) m.metalness = 0.4;
        if (m.roughness === undefined || m.roughness > 0.95) m.roughness = 0.5;
        m.needsUpdate = true;
      }
    });

    // 平移使底面贴 y=0，中心对齐原点
    const b2 = new THREE.Box3().setFromObject(wrapper);
    const c2 = b2.getCenter(new THREE.Vector3());
    wrapper.position.x -= c2.x;
    wrapper.position.z -= c2.z;
    wrapper.position.y -= b2.min.y;
    wrapper.updateMatrixWorld(true);

    this.hangarRoot = wrapper;
    return wrapper;
  }

  update(dt) {
    if (!this.active) return;

    if (!this.dragging) {
      this.idleTime += dt;
      if (this.idleTime > 2.5) this.autoRotate = true;
    }
    if (this.autoRotate) this.theta += dt * 0.32;

    // 相机
    const r = this.dist;
    const x = Math.cos(this.phi) * Math.sin(this.theta) * r;
    const y = Math.sin(this.phi) * r + this.targetY;
    const z = Math.cos(this.phi) * Math.cos(this.theta) * r;
    this.camera.position.set(x, y, z);
    this.camera.lookAt(0, this.targetY, 0);

    // 转台发光呼吸
    const pulse = 0.55 + Math.sin(performance.now() * 0.0022) * 0.35;
    this.ring.material.color.setHSL(0.52, 0.85, 0.35 + pulse * 0.22);

    this.renderer.render(this.scene, this.camera);
  }
}
