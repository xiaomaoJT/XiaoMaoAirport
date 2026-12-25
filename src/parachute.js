import * as THREE from 'three';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const wrapPi = (a) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

/**
 * 跳伞逃生模式（飞行中途主动跳伞）
 *
 * 逻辑设计：
 * 1) 离开机舱后先短暂自由落体（约 1.1s），随后自动开伞；低空时立即开伞，
 *    也可手动提前开伞/收伞（低于安全高度不允许收伞，避免孩子误操作）。
 * 2) 伞降物理：约 6.2 m/s 柔和下降、17 m/s 前进滑翔（滑翔比约 2.7:1），
 *    受风场漂移；左右转向改变航向，上推加速滑翔、下拉刹车减速。
 *    水面会自动向最近的高地轻微修正，保证孩子安全落地。
 * 3) 落地后收伞并无缝进入地面探索，可步行、攻击、登机或上车。
 * 4) 跳伞瞬间，无人飞机立即接通自动降落（就近跑道或平地降落点），
 *    并在后台继续飞行物理；若高度不足或受损坠毁，只爆炸飞机、不判玩家失败，
 *    孩子仍可继续用降落伞安全着陆。
 */
export class ParachuteMode {
  constructor({ scene, world, flight, nav, stepFlight, hooks = {} }) {
    this.scene = scene;
    this.world = world;
    this.flight = flight;
    this.nav = nav;
    this.stepFlight = stepFlight;
    this.hooks = hooks;
    this.clock = 0;
    this.steer = { x: 0, y: 0 };
    this.phase = 'freefall'; // freefall → canopy → landed
    this.canopyOpen = false;
    this.landed = false;
    this.freefallTimer = 0;
    this.planeDestroyed = false;
    this.planeLanded = false;
    this.planeTimer = 0;
    this.planeAcc = 0;
    this.lastPos = null;
    this._camInit = false;

    const fwd = new THREE.Vector3(-Math.sin(flight.yaw || 0), 0, -Math.cos(flight.yaw || 0));
    const right = new THREE.Vector3(Math.cos(flight.yaw || 0), 0, -Math.sin(flight.yaw || 0));
    this.pos = flight.pos.clone().addScaledVector(right, 3.2).add(new THREE.Vector3(0, -1.5, 0));
    this.vel = fwd.multiplyScalar(Math.max(20, (flight.speed || 60) * 0.72)).add(new THREE.Vector3(0, -4, 0));
    this.yaw = flight.yaw || 0;
    this.bank = 0;

    this.root = new THREE.Group();
    this.root.name = 'parachutist';
    this._buildVisual();
    scene.add(this.root);
    this._syncVisual();
  }

  _buildVisual() {
    const M = (color, opts = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.68, metalness: 0.05, ...opts });
    const suit = M('#2a78d6');
    const dark = M('#1d2a38');
    const skin = M('#f0c29c');
    const helmet = M('#f5f9ff', { roughness: 0.35, metalness: 0.15 });
    const orange = M('#ff8a3c');
    this.mats = [suit, dark, skin, helmet, orange];
    this.geos = [];
    const geo = (g) => { this.geos.push(g); return g; };

    this.body = new THREE.Group();
    const add = (mesh, x, y, z) => { mesh.position.set(x, y, z); this.body.add(mesh); return mesh; };
    add(new THREE.Mesh(geo(new THREE.BoxGeometry(0.56, 0.72, 0.34)), suit), 0, 1.14, 0);
    add(new THREE.Mesh(geo(new THREE.SphereGeometry(0.23, 10, 8)), skin), 0, 1.68, 0);
    add(new THREE.Mesh(geo(new THREE.SphereGeometry(0.28, 10, 6)), helmet), 0, 1.76, 0);
    add(new THREE.Mesh(geo(new THREE.BoxGeometry(0.38, 0.46, 0.2)), orange), 0, 1.18, 0.25); // 伞包
    this.armL = add(new THREE.Mesh(geo(new THREE.BoxGeometry(0.16, 0.6, 0.16)), suit), -0.38, 1.12, 0);
    this.armR = add(new THREE.Mesh(geo(new THREE.BoxGeometry(0.16, 0.6, 0.16)), suit), 0.38, 1.12, 0);
    this.legL = add(new THREE.Mesh(geo(new THREE.BoxGeometry(0.19, 0.72, 0.2)), dark), -0.16, 0.4, 0);
    this.legR = add(new THREE.Mesh(geo(new THREE.BoxGeometry(0.19, 0.72, 0.2)), dark), 0.16, 0.4, 0);
    this.root.add(this.body);

    // 橙白相间伞衣（8 片伞瓣）+ 伞绳
    const domeGeo = geo(new THREE.SphereGeometry(4.3, 24, 10, 0, Math.PI * 2, 0, Math.PI * 0.54));
    const colors = [];
    const p = domeGeo.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const ang = Math.atan2(p.getZ(i), p.getX(i));
      const seg = Math.floor(((ang + Math.PI) / (Math.PI * 2)) * 8) % 2;
      const c = seg ? new THREE.Color('#ff8a3c') : new THREE.Color('#f7fbff');
      colors.push(c.r, c.g, c.b);
    }
    domeGeo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    const domeMat = new THREE.MeshStandardMaterial({
      vertexColors: true, side: THREE.DoubleSide, roughness: 0.72,
      emissive: '#ff9a52', emissiveIntensity: 0.12
    });
    this.mats.push(domeMat);
    this.canopy = new THREE.Group();
    const dome = new THREE.Mesh(domeGeo, domeMat);
    dome.position.y = 7.4; // 伞衣在伞绳顶端，人物悬挂其下
    dome.scale.set(1.18, 0.58, 1.18);
    this.canopy.add(dome);

    const lineMat = new THREE.LineBasicMaterial({ color: '#e8eef5', transparent: true, opacity: 0.75 });
    this.mats.push(lineMat);
    const pts = [];
    for (let k = 0; k < 8; k++) {
      const a = k / 8 * Math.PI * 2;
      pts.push(Math.cos(a) * 4.9, 7.4, Math.sin(a) * 4.9);
      pts.push((k % 2 ? 0.24 : -0.24), 1.55, 0);
    }
    const lineGeo = geo(new THREE.BufferGeometry());
    lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    this.canopy.add(new THREE.LineSegments(lineGeo, lineMat));
    this.root.add(this.canopy);
    this.canopy.visible = false;
  }

  /** 手动开伞/收伞：低于 30m AGL 禁止收伞 */
  toggleCanopy() {
    if (this.landed || this.phase === 'freefall') {
      this._openCanopy();
      return true;
    }
    const agl = this.pos.y - this.world.groundHeight(this.pos.x, this.pos.z);
    if (this.canopyOpen && agl < 30) return false;
    this.canopyOpen = !this.canopyOpen;
    this.phase = this.canopyOpen ? 'canopy' : 'freefall';
    this.canopy.visible = this.canopyOpen;
    this.hooks.onCanopy?.(this.canopyOpen);
    return true;
  }

  _openCanopy() {
    this.canopyOpen = true;
    this.phase = 'canopy';
    this.canopy.visible = true;
    this.vel.y = Math.max(this.vel.y, -9);
    this.hooks.onCanopy?.(true);
  }

  setSteer(x, y) {
    this.steer.x = clamp(x || 0, -1, 1);
    this.steer.y = clamp(y || 0, -1, 1);
  }

  _groundY(x, z) {
    return this.world.groundHeight ? this.world.groundHeight(x, z) : 0;
  }

  /** 水面 avoidance：接近地面且下方是水时，向周围最近高地柔和修正 */
  _waterAssist(dt, agl) {
    if (agl > 220 || this._groundY(this.pos.x, this.pos.z) >= 0.8) return;
    let best = null, bestScore = -Infinity;
    for (let k = 0; k < 8; k++) {
      const a = k / 8 * Math.PI * 2;
      const x = this.pos.x + Math.cos(a) * 320, z = this.pos.z + Math.sin(a) * 320;
      const h = this._groundY(x, z);
      const score = h - Math.hypot(x - this.pos.x, z - this.pos.z) * 0.002;
      if (score > bestScore) { bestScore = score; best = a; }
    }
    if (best === null) return;
    const tx = Math.cos(best), tz = Math.sin(best);
    this.pos.x += tx * 6 * dt;
    this.pos.z += tz * 6 * dt;
    const wantYaw = Math.atan2(-tx, -tz);
    this.yaw = wrapPi(this.yaw + clamp(wrapPi(wantYaw - this.yaw), -0.65 * dt, 0.65 * dt));
  }

  /** 伞兵落地后隐藏伞兵模型，但仍由本实例继续托管无人飞机自动降落 */
  hideVisual() {
    this.root.visible = false;
  }

  /** 地面探索期间在后台继续推进无人飞机自动降落 */
  updatePlaneOnly(dt) {
    this._updatePlane(dt);
  }

  /** 无人飞机自动降落与坠毁处理（不判玩家失败） */
  _updatePlane(dt) {
    const f = this.flight;
    if (!f || this.planeDestroyed || this.planeLanded) return;
    this.planeTimer += dt;
    this.planeAcc += dt;
    const step = 1 / 120;
    let guard = 0;
    while (this.planeAcc >= step && guard++ < 8 && !this.planeDestroyed && !this.planeLanded) {
      this.nav?.update(f, step);
      const res = this.stepFlight(f, f.mode, step, this.hooks.getGuide?.() || {});
      if (res?.crash) {
        this._crashPlane();
        break;
      }
      if (res?.landed) {
        this.planeLanded = true;
        this.hooks.onPlaneLanded?.();
        break;
      }
      this.planeAcc -= step;
    }
    // 坠机保护：自动降落超过 3 分钟仍未接地则视为失踪，避免无限后台模拟
    if (!this.planeDestroyed && !this.planeLanded && this.planeTimer > 180) {
      this._crashPlane();
    }
    this.hooks.onPlaneVisual?.();
  }

  _crashPlane() {
    if (this.planeDestroyed) return;
    this.planeDestroyed = true;
    this.flight.ejected = true;
    this.flight.destroyed = true;
    this.flight.groundRef = null;
    this.hooks.onPlaneCrash?.();
  }

  update(dt, prevPos = null) {
    this.clock += dt;
    this.lastPos = prevPos;
    this._updatePlane(dt);

    if (this.landed) {
      this._syncVisual();
      return { landed: false };
    }
    const gy = this._groundY(this.pos.x, this.pos.z);
    const agl = this.pos.y - gy;

    if (this.phase === 'freefall') {
      this.freefallTimer += dt;
      this.vel.y = Math.max(-42, this.vel.y - 9.8 * dt);
      this.vel.x *= 1 - 0.25 * dt;
      this.vel.z *= 1 - 0.25 * dt;
      const wind = this.world.windVector || null;
      if (wind) { this.pos.x += wind.x * 0.5 * dt; this.pos.z += wind.z * 0.5 * dt; }
      if ((this.freefallTimer > 1.1 && agl < 1200) || agl < 110) this._openCanopy();
    } else {
      // 开伞滑翔：高空稍快以便尽快落地、近地自动柔和减速 + 稳定前进 + 风漂移
      this.yaw -= this.steer.x * 0.95 * dt;
      const fwdX = -Math.sin(this.yaw), fwdZ = -Math.cos(this.yaw);
      const high = clamp((agl - 120) / 420, 0, 1);
      const glideSpd = clamp(17 + high * 9 + this.steer.y * 5.5, 9, 30);
      const wind = this.world.windVector || { x: 0, z: 0 };
      const wantVx = fwdX * glideSpd + wind.x * 0.7;
      const wantVz = fwdZ * glideSpd + wind.z * 0.7;
      const wantVy = -((6.2 + high * 6.8) - Math.max(0, -this.steer.y) * 1.6);
      const k = Math.min(1, dt * 1.6);
      this.vel.x += (wantVx - this.vel.x) * k;
      this.vel.z += (wantVz - this.vel.z) * k;
      this.vel.y += (wantVy - this.vel.y) * Math.min(1, dt * 2.4);
      this.bank += (clamp(-this.steer.x * 0.30, -0.3, 0.3) - this.bank) * Math.min(1, dt * 4);
      this._waterAssist(dt, agl);
    }

    this.pos.addScaledVector(this.vel, dt);
    const newGy = this._groundY(this.pos.x, this.pos.z);
    if (this.pos.y <= newGy + 0.15) {
      this.pos.y = newGy;
      this.landed = true;
      this.phase = 'landed';
      this.canopyOpen = false;
      this.canopy.visible = false;
      this.hooks.onLanded?.(this.pos.clone(), this.yaw);
    }
    this._syncVisual();
    return { landed: this.landed, pos: this.pos.clone(), agl: Math.max(0, this.pos.y - newGy) };
  }

  _syncVisual() {
    this.root.position.copy(this.pos);
    this.root.rotation.set(0, this.yaw, this.bank, 'YXZ');
    const spread = this.canopyOpen ? 0.5 : 1.25;
    this.armL.rotation.z = spread;
    this.armR.rotation.z = -spread;
    this.armL.rotation.x = this.canopyOpen ? -0.6 : 0;
    this.armR.rotation.x = this.canopyOpen ? -0.6 : 0;
    this.legL.rotation.x = this.canopyOpen ? 0.1 : 0.35;
    this.legR.rotation.x = this.canopyOpen ? -0.1 : -0.35;
    if (this.canopyOpen) {
      const pulse = 1 + Math.sin(this.clock * 5) * 0.025;
      this.canopy.scale.set(pulse, 1, pulse);
      this.canopy.rotation.z = this.bank * 0.6;
    }
  }

  /** 跳伞跟拍镜头：人物与伞衣清晰在画面中，能看到下方地面 */
  updateCamera(camera, dt) {
    const fwdX = -Math.sin(this.yaw), fwdZ = -Math.cos(this.yaw);
    const dist = this.canopyOpen ? 17 : 9;
    const height = this.canopyOpen ? 9.2 : 3.8;
    const tx = this.pos.x - fwdX * dist;
    const ty = this.pos.y + height;
    const tz = this.pos.z - fwdZ * dist;
    const want = new THREE.Vector3(tx, ty, tz);
    if (!this._camInit) { camera.position.copy(want); this._camInit = true; }
    else camera.position.lerp(want, Math.min(1, dt * 6));
    camera.lookAt(this.pos.x + fwdX * 2.5, this.pos.y + (this.canopyOpen ? 4.4 : 1.2), this.pos.z + fwdZ * 2.5);
    if (camera.fov !== 62) { camera.fov = 62; camera.updateProjectionMatrix(); }
  }

  debugInfo() {
    return {
      phase: this.phase, canopyOpen: this.canopyOpen, landed: this.landed,
      pos: this.pos.toArray().map(v => +v.toFixed(1)),
      vel: this.vel.toArray().map(v => +v.toFixed(1)),
      agl: +(this.pos.y - this._groundY(this.pos.x, this.pos.z)).toFixed(1),
      yaw: +this.yaw.toFixed(2),
      planeDestroyed: this.planeDestroyed, planeLanded: this.planeLanded,
      planePos: this.flight?.pos?.toArray().map(v => Math.round(v)) || null,
      planeNav: this.flight?.nav?.mode || null
    };
  }

  dispose() {
    this.root.parent?.remove(this.root);
    this.root.clear();
    for (const g of this.geos) g.dispose?.();
    for (const m of this.mats) m.dispose?.();
    this.geos = []; this.mats = [];
  }
}
