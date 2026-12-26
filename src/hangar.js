import * as THREE from 'three';
import { applyLiveryToRoot, addLiveryDecals } from './aircraft.js';
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js';
import { createGLTFLoader } from './gltf-loader.js';
import { QUALITY_PRESET } from './device.js';
import { buildPreview } from './preview.js';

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

const loader = createGLTFLoader();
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
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, QUALITY_PRESET.maxDpr));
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
    this.hemi = this.scene.children[this.scene.children.length - 1];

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
    this.previewKind = 'planes';
    this.previewAnim = null;
    this.baseKeyIntensity = 3.0;
    this.pinchStart = 0;

    this.bind();
    this.resize();
    this.envReady = this.loadEnv();
  }

  loadEnv() {
    const rgbe = new HDRLoader();
    return new Promise(resolve => {
      rgbe.load('./textures/kloofendal_48d_partly_cloudy_puresky_2k.hdr', (hdr) => {
        hdr.mapping = THREE.EquirectangularReflectionMapping;
        const pmrem = new THREE.PMREMGenerator(this.renderer);
        const rt = pmrem.fromEquirectangular(hdr);
        this._envTexture = rt.texture;
        this.scene.environment = rt.texture;
        this.scene.environmentIntensity = 0.9;
        pmrem.dispose();
        resolve();
      }, undefined, () => resolve());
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
      const z = (this.zoom || 1) * (1 + e.deltaY * 0.0012);
      this.zoom = Math.max(0.55, Math.min(2.2, z));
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
          const z = (this.zoom || 1) * (this.pinchStart / Math.max(1, d));
          this.zoom = Math.max(0.55, Math.min(2.2, z));
        }
        this.pinchStart = d;
      }
    }, { passive: true });
    c.addEventListener('touchend', (e) => {
      for (const t of e.changedTouches) touches.delete(t.identifier);
      if (touches.size < 2) this.pinchStart = 0;
    }, { passive: true });
  }

  /** 进入飞行时释放机库 WebGL 上下文，避免 iOS Safari 双上下文内存爆掉 */
  suspend() {
    if (!this.renderer) return;
    try {
      this.renderer.dispose();
      this.renderer.forceContextLoss();
    } catch (_) {}
    this.renderer = null;
    this._lastW = 0; this._lastH = 0;
  }

  /** 返回机库时重建上下文（模型与场景对象保留） */
  resume() {
    if (this.renderer) return;
    this._lastW = 0; this._lastH = 0;
    // forceContextLoss 之后的画布无法再取回 WebGL 上下文，换一块全新画布再绑定事件
    const old = this.canvas;
    if (old && old.parentNode) {
      const fresh = old.cloneNode(false);
      old.parentNode.replaceChild(fresh, old);
      this.canvas = fresh;
      this.bind();
    }
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas, antialias: true, alpha: true, powerPreference: 'high-performance'
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, QUALITY_PRESET.maxDpr));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    if (this._envTexture) this.scene.environment = this._envTexture;
    this.resize();
  }

  resize() {
    if (!this.renderer || !this.canvas?.isConnected) return;
    const r = this.canvas.getBoundingClientRect();
    const w = Math.round(r.width);
    const h = Math.round(r.height);
    // 旋转/隐藏过渡中 rect 可能为 0，跳过以免生成 1×1 黑预览；下一帧 syncViewport 会补做
    if (w < 2 || h < 2) return;
    if (w === this._lastW && h === this._lastH) return;
    this._lastW = w; this._lastH = h;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    // 展示区尺寸变化后重新取景，避免放大/窗口变化时裁切机头机尾
    if (this.fit) this.framePlane();
  }

  /**
   * 切换展示的飞机
   * @param {object} planeConfig 机型配置
   * @param {THREE.Object3D} normalizedRoot 已归一化的模型根节点
   */
  /** 还原机库默认灯光与透明背景 */
  resetEnvironment() {
    if (!this.renderer) return;
    this.scene.background = null;
    this.scene.fog = null;
    this.key.intensity = 3.0;
    this.baseKeyIntensity = 3.0;
    if (this.hemi) this.hemi.intensity = 0.7;
    this.renderer.toneMappingExposure = 1.05;
  }

  /** 首页中央模拟展示：汽车 / 地图 / 天气 / 视角共用同一块 3D 舞台 */
  async showPreview(kind, data = {}) {
    const token = (this._previewToken = (this._previewToken || 0) + 1);
    this.previewKind = kind;
    this.previewAnim = null;
    this.resetEnvironment();
    let built;
    try { built = await buildPreview(kind, data); } catch (e) { console.error('模拟展示加载失败', e); return false; }
    if (token !== this._previewToken || !this.renderer) return false;

    this.planeHolder.clear();
    // 沙盘底面抬高 8cm，避免与转台顶面共面产生 Z-fighting 屏闪
    built.group.position.y = 0.08;
    this.planeHolder.add(built.group);
    this.discR = this.baseDiscR;
    this.disc.scale.set(1, 1, 1);
    this.ring.scale.set(1, 1, 1);
    this.key.shadow.camera.left = -24;
    this.key.shadow.camera.right = 24;
    this.key.shadow.camera.top = 24;
    this.key.shadow.camera.bottom = -24;
    this.key.shadow.camera.updateProjectionMatrix();

    const box = new THREE.Box3().setFromObject(this.planeHolder);
    const s = box.getSize(new THREE.Vector3());
    this.targetY = Math.max(1.6, s.y * 0.42);
    this.samples = this.collectSamples();
    this.fit = { halfH: s.y * 0.5, span: Math.max(s.x, s.z) };
    this.theta = built.viewAngle ? built.viewAngle.theta : Math.PI * 0.5;
    this.phi = built.viewAngle ? built.viewAngle.phi : 0.32;
    this.zoom = 1;
    this.autoRotate = built.viewAngle ? !built.viewAngle.autoRotate : true;
    this.idleTime = 0;
    this.baseDist = null;
    this.framePlane();

    if (built.env) {
      this.scene.background = new THREE.Color(built.env.sky);
      this.scene.fog = built.env.fog ? new THREE.FogExp2(built.env.sky, built.env.fog) : null;
      this.key.intensity = built.env.key;
      this.baseKeyIntensity = built.env.key;
      if (this.hemi) this.hemi.intensity = built.env.hemi;
      this.renderer.toneMappingExposure = built.env.key < 1 ? 1.2 : 1.05;
    }
    this.previewAnim = built.animate || null;
    return true;
  }

  async setPlane(planeConfig, normalizedRoot) {
    this.previewKind = 'planes';
    this.previewAnim = null;
    this.resetEnvironment();
    this.current = planeConfig;
    if (this.planeHolder.children.length) {
      this.planeHolder.clear();
    }
    if (normalizedRoot) {
      this.planeHolder.add(normalizedRoot);
      this.planeHolder.updateMatrixWorld(true);

      // 圆盘与镜头距离同时考虑翼展与机长，避免协和号等细长机型被裁切
      const box2 = new THREE.Box3().setFromObject(this.planeHolder);
      const s2 = box2.getSize(new THREE.Vector3());
      const span = planeConfig?.wingspan || 36;
      const footprint = Math.max(s2.x, s2.z, span);
      this.discR = Math.max(11, Math.max(span * 0.62, footprint * 0.52));
      const k = this.discR / this.baseDiscR;
      this.disc.scale.set(k, 1, k);
      this.ring.scale.set(k, k, 1);
      this.key.shadow.camera.left = -(this.discR + 3);
      this.key.shadow.camera.right = this.discR + 3;
      this.key.shadow.camera.top = this.discR + 3;
      this.key.shadow.camera.bottom = -(this.discR + 3);
      this.key.shadow.camera.updateProjectionMatrix();

      // 取景：采样真实外形顶点，逐帧按当前角度计算最小安全距离，保证任意角度整机不被裁切
      const halfH = s2.y * 0.5;
      // 视线中心略低于机身中心，给底部规格条让出位置
      this.targetY = halfH * 0.86;
      this.samples = this.collectSamples();
      this.fit = { halfH, span: Math.max(s2.x, s2.z) };
    }
    this.theta = Math.PI * 0.5;
    this.phi = 0.22;
    this.zoom = 1;
    this.discR = this.discR || this.baseDiscR;
    this.baseDist = null;
    this.framePlane();
    this.idleTime = 0;
    this.autoRotate = true;
  }

  /** 采样模型顶点（相对视线中心的局部坐标），用于精确计算取景距离 */
  collectSamples() {
    const pts = [];
    const v = new THREE.Vector3();
    const meshes = [];
    this.planeHolder.traverse((o) => {
      if (o.isMesh && o.geometry?.attributes?.position) meshes.push(o);
    });
    if (!meshes.length) return pts;
    this.planeHolder.updateMatrixWorld(true);
    const per = Math.max(80, Math.floor(1200 / meshes.length));
    for (const m of meshes) {
      const pos = m.geometry.attributes.position;
      const stride = Math.max(1, Math.floor(pos.count / per));
      for (let i = 0; i < pos.count; i += stride) {
        v.fromBufferAttribute(pos, i).applyMatrix4(m.matrixWorld);
        pts.push(v.x, v.y - this.targetY, v.z);
      }
    }
    return pts;
  }

  /** 计算当前角度下让整机完整入画所需的最小相机距离 */
  computeFitDist() {
    const s = this.samples;
    if (!s || !s.length) return 58;
    const rect = this.canvas.getBoundingClientRect();
    const cw = Math.max(1, rect.width || 1);
    const ch = Math.max(1, rect.height || 1);
    const aspect = cw / ch;
    const vFov = THREE.MathUtils.degToRad(this.camera.fov);
    // 底部规格条遮挡区域不计入有效视野
    const specPad = Math.min(86, ch * 0.24);
    const eff = Math.max(0.5, (ch - specPad) / ch);
    const tanV = Math.tan(vFov / 2) * eff;
    const tanH = Math.tan(vFov / 2) * aspect;
    const k = 0.9; // 安全边距，避免贴边
    const phi = this.phi || 0.22;
    const theta = this.theta || 0;
    const cp = Math.cos(phi), sp = Math.sin(phi);
    const st = Math.sin(theta), ct = Math.cos(theta);
    // 相机方向（由目标指向相机）
    const dx = cp * st, dy = sp, dz = cp * ct;
    // 相机右向量与上向量
    const rx = ct, rz = -st;
    const ux = -sp * st, uy = cp, uz = -sp * ct;
    let req = 0;
    const limH = tanH * k, limV = tanV * k;
    for (let i = 0; i < s.length; i += 3) {
      const px = s[i], py = s[i + 1], pz = s[i + 2];
      const along = px * dx + py * dy + pz * dz;
      const lat = Math.abs(px * rx + pz * rz);
      const vert = Math.abs(px * ux + py * uy + pz * uz);
      const dH = along + lat / limH;
      const dV = along + vert / limV;
      if (dH > req) req = dH;
      if (dV > req) req = dV;
    }
    return Math.max(12, req);
  }

  /** 立即把相机距离对齐到当前取景（切换机型 / 尺寸变化时调用） */
  framePlane() {
    const d = this.computeFitDist();
    this.baseDist = d;
    this.dist = d * (this.zoom || 1);
  }

  /**
   * 直接从 GLB 加载并展示（用于机库列表即时预览）
   */
  async showModel(url, planeConfig) {
    // 请求序号防竞态：连续快速点选机型时，只接受最后一次点击
    const token = (this._loadToken = (this._loadToken || 0) + 1);
    try {
      const raw = await loadGLB(url);
      if (token !== this._loadToken || !this.renderer) return false;
      // 归一化到真实米制：按翼展缩放，机头朝 -Z，底面贴转台
      const normalized = this.normalizeForHangar(raw, planeConfig);
      const holder = new THREE.Group();
      holder.add(normalized);
      const b = new THREE.Box3().setFromObject(normalized);
      addLiveryDecals(holder, {
        wingspan: planeConfig?.wingspan || 36,
        length: planeConfig?.length || 40,
        height: b.max.y - b.min.y,
        role: planeConfig?.role
      });
      if (this.livery) {
        // setPlane 内部会设置 this.planeHolder
        const prev = this.livery;
        this.livery = null;
        this.setPlane(planeConfig, holder);
        this.setLivery(prev);
      } else {
        this.setPlane(planeConfig, holder);
      }
      return true;
    } catch (e) {
      console.error('机库预览加载失败', e);
      return false;
    }
  }

  /** 机库预览换涂装 */
  setLivery(id) {
    this.livery = id;
    if (this.planeHolder) applyLiveryToRoot(this.planeHolder, id);
  }

  /** 把任意来源的模型归一化成一致的展示姿态（与飞行场景共用 noseYaw） */
  normalizeForHangar(root, planeConfig) {
    let box = new THREE.Box3().setFromObject(root);
    let size = box.getSize(new THREE.Vector3());
    // Z-up 模型先转正，与 aircraft.js 一致
    if (size.z < size.x * 0.6 && size.z < size.y * 0.6) {
      root.rotation.x = -Math.PI / 2;
      root.updateMatrixWorld(true);
      box = new THREE.Box3().setFromObject(root);
    }

    // 优先使用机型配置中已逐一校准的 noseYaw，保证机库与飞行朝向一致
    const noseAtMinZ = detectNose(root, box);
    const normYaw = planeConfig?.noseYaw ?? (noseAtMinZ ? 0 : Math.PI);
    const wrapper = new THREE.Group();
    wrapper.add(root);
    wrapper.rotation.y = normYaw;
    wrapper.updateMatrixWorld(true);

    // 先转向再按旋转后的 X 跨度换算翼展，避免把机身长度当翼展
    const oriented = new THREE.Box3().setFromObject(wrapper);
    const orientedSize = oriented.getSize(new THREE.Vector3());
    const targetSpan = planeConfig?.wingspan || 36;
    wrapper.scale.setScalar(targetSpan / Math.max(orientedSize.x, 1e-3));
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
    if (!this.active || !this.renderer) return;

    if (!this.dragging) {
      this.idleTime += dt;
      if (this.idleTime > 2.5) this.autoRotate = true;
    }
    if (this.autoRotate) this.theta += dt * 0.32;

    // 相机：随旋转角度实时求最小安全距离并平滑跟随，任意角度都能完整看到整机
    const target = this.computeFitDist();
    if (!this.baseDist) this.baseDist = target;
    else this.baseDist += (target - this.baseDist) * Math.min(1, dt * 7);
    this.dist = this.baseDist * (this.zoom || 1);
    const r = this.dist;
    const x = Math.cos(this.phi) * Math.sin(this.theta) * r;
    const y = Math.sin(this.phi) * r + this.targetY;
    const z = Math.cos(this.phi) * Math.cos(this.theta) * r;
    this.camera.position.set(x, y, z);
    this.camera.lookAt(0, this.targetY, 0);

    // 天气模拟动画（雨雪下落、闪电）
    if (this.previewAnim) {
      this.key.intensity = this.baseKeyIntensity;
      const extra = this.previewAnim(dt, performance.now() / 1000);
      if (extra && extra.key) this.key.intensity = extra.key;
    }

    // 转台发光呼吸
    const pulse = 0.55 + Math.sin(performance.now() * 0.0022) * 0.35;
    this.ring.material.color.setHSL(0.52, 0.85, 0.35 + pulse * 0.22);

    this.renderer.render(this.scene, this.camera);
  }
}
