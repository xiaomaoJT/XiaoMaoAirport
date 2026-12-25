import * as THREE from 'three';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const wrapPi = (a) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

/**
 * 地面探索模式：
 *  - 从停稳的飞机舱门生成一名小机长，万向摇杆相机相对移动（绝不出现「推上却横着走」）
 *  - 靠近后按「上车 / 登机」即可驾驶车辆，或登上停放客机回到飞行
 *  - 支持首页直接选择车辆，开局即坐在驾驶座上
 *  - 全部使用世界坐标，位置与地形高度同源，不穿地
 */
export class GroundMode {
  constructor({ scene, world, camera, getFlight, onBoardPlane, onExit }) {
    this.scene = scene;
    this.world = world;
    this.camera = camera;
    this.getFlight = getFlight;
    this.onBoardPlane = onBoardPlane;
    this.onExit = onExit;
    this.active = false;
    this.mode = 'walk'; // 'walk' | 'vehicle'
    this.driven = null;
    this.driveOrig = null;
    this.vehicleCfg = null;
    this.speed = 0;
    this.move = { dx: 0, dy: 0 };
    this.yaw = 0;      // 人物朝向（模型机头 -Z）
    this.camYaw = 0;   // 相机环绕角，与人物朝向解耦
    this.prompt = '';
    this.canAct = false;
    this.nearest = null;
    this.walkPhase = 0;
    this.camPos = new THREE.Vector3();
    this.camLook = new THREE.Vector3();
    this.character = this.buildCharacter();
    this.character.visible = false;
    scene.add(this.character);
  }

  buildCharacter() {
    const g = new THREE.Group();
    const uniform = new THREE.MeshStandardMaterial({ color: '#2468b8', roughness: 0.65 });
    const vest = new THREE.MeshStandardMaterial({ color: '#38d6ff', roughness: 0.5, emissive: '#0c3e55', emissiveIntensity: 0.35 });
    const skin = new THREE.MeshStandardMaterial({ color: '#f4c7a1', roughness: 0.75 });
    const capMat = new THREE.MeshStandardMaterial({ color: '#0e2b44', roughness: 0.5 });
    const pants = new THREE.MeshStandardMaterial({ color: '#16324f', roughness: 0.8 });

    const torso = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.72, 0.38), uniform);
    torso.position.y = 1.12; torso.castShadow = true; g.add(torso);
    const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.64, 0.14, 0.40), vest);
    stripe.position.y = 1.16; g.add(stripe);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.24, 12, 10), skin);
    head.position.y = 1.68; head.castShadow = true; g.add(head);
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.26, 0.14, 12), capMat);
    cap.position.y = 1.87; g.add(cap);
    const brim = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.04, 0.22), capMat);
    brim.position.set(0, 1.80, -0.22); g.add(brim);

    const makeLimb = (x, y, mat, len = 0.62) => {
      const pivot = new THREE.Group();
      pivot.position.set(x, y, 0);
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.18, len, 0.18), mat);
      mesh.position.y = -len / 2;
      mesh.castShadow = true;
      pivot.add(mesh);
      g.add(pivot);
      return pivot;
    };
    this.legL = makeLimb(-0.16, 0.76, pants, 0.74);
    this.legR = makeLimb(0.16, 0.76, pants, 0.74);
    this.armL = makeLimb(-0.40, 1.42, uniform, 0.58);
    this.armR = makeLimb(0.40, 1.42, uniform, 0.58);
    return g;
  }

  /** 从飞机右侧舱门走下，面朝起始机坪 */
  start() {
    const flight = this.getFlight();
    if (!flight) return false;
    this.active = true;
    this.mode = 'walk';
    this.speed = 0;
    this.move = { dx: 0, dy: 0 };
    this.driven = null;
    this.driveOrig = null;
    const cy = Math.cos(flight.yaw), sy = Math.sin(flight.yaw);
    const side = flight.config.wingspan > 50 ? 3.4 : 2.6;
    // 右舷方向 = (cos(yaw), -sin(yaw))，机坪就在跑道右侧
    const x = flight.pos.x + side * cy;
    const z = flight.pos.z - side * sy;
    const y = this.world.groundHeight(x, z);
    this.character.position.set(x, y, z);
    this.yaw = flight.yaw - Math.PI / 2; // 朝右舷机坪
    // 相机放在人物右前方（机坪一侧），人物在前景、机身在背景，绝不被飞机遮挡
    this.camYaw = flight.yaw + Math.PI / 2;
    this.character.rotation.y = this.yaw;
    this.character.visible = true;
    this.camPos.set(x + Math.sin(this.camYaw) * 8.5, y + 5.2, z + Math.cos(this.camYaw) * 8.5);
    this.camLook.set(x, y + 1.5, z);
    this.snapCamera();
    this.updatePrompt();
    return true;
  }

  /** 首页直接选车开局：把指定车辆挂到世界坐标并进入驾驶模式 */
  startVehicle(obj) {
    if (!obj) return false;
    this.active = true;
    this.mode = 'vehicle';
    this.character.visible = false;
    this.speed = 0;
    this.move = { dx: 0, dy: 0 };
    this.driven = obj;
    this.vehicleCfg = obj.userData.vehicleConfig || null;
    this.driveOrig = {
      parent: obj.parent,
      pos: obj.position.clone(),
      rot: obj.rotation.clone(),
      driven: !!obj.userData.groundDriven
    };
    obj.userData.groundDriven = true;
    this.scene.attach(obj);
    const wp = new THREE.Vector3();
    obj.getWorldPosition(wp);
    const e = new THREE.Euler().setFromQuaternion(obj.getWorldQuaternion(new THREE.Quaternion()), 'YXZ');
    this.yaw = e.y;
    this.camYaw = this.yaw;
    const dist = 14;
    this.camPos.set(wp.x + Math.sin(this.camYaw) * dist, wp.y + 6.2, wp.z + Math.cos(this.camYaw) * dist);
    this.camLook.set(wp.x, wp.y + 2.2, wp.z);
    this.snapCamera();
    this.updatePrompt();
    return true;
  }

  stop() {
    if (this.driven) this.exitVehicle();
    this.active = false;
    this.character.visible = false;
    this.move = { dx: 0, dy: 0 };
    this.prompt = '';
    this.canAct = false;
    this.nearest = null;
  }

  /** 万向摇杆输入：dx 右为正，dy 前为正，范围 [-1, 1] */
  setMove(dx, dy) {
    this.move.dx = clamp(dx, -1, 1);
    this.move.dy = clamp(dy, -1, 1);
  }

  /** 手指在画面上滑动可转动地面视角 */
  rotateCamera(delta) {
    this.camYaw = wrapPi(this.camYaw + delta);
  }

  /** 找到最近的可交互目标（含玩家自己的飞机） */
  updatePrompt() {
    const p = this.mode === 'vehicle'
      ? this.driven.position
      : this.character.position;
    let best = null, bestD = Infinity;
    const consider = (obj, data, maxDist) => {
      if (!obj || obj === this.driven) return;
      const wp = new THREE.Vector3();
      obj.getWorldPosition(wp);
      const d = Math.hypot(wp.x - p.x, wp.z - p.z);
      if (d < maxDist && d < bestD) { bestD = d; best = { obj, ...data, dist: d }; }
    };
    const flight = this.getFlight();
    if (flight && this.mode === 'walk') {
      consider(flight.groundRef || null, { kind: 'own-plane', name: '回到我的飞机' }, 22);
    }
    for (const obj of this.world.groundInteractables || []) {
      const data = obj.userData.groundInteractable;
      if (!data) continue;
      const maxDist = data.kind === 'parked-plane' ? 32 : 16;
      consider(obj, data, maxDist);
    }
    this.nearest = best;
    if (this.mode === 'vehicle') {
      this.prompt = '万向摇杆驾驶 · ▲前进 ▼倒车 ◀▶转向';
      this.canAct = true;
    } else if (best) {
      this.prompt = `${best.name} · 距离 ${Math.round(best.dist)}m`;
      this.canAct = true;
    } else {
      this.prompt = '走向黄色引导车、地服车辆或停放客机';
      this.canAct = false;
    }
  }

  action() {
    if (!this.active) return null;
    if (this.mode === 'vehicle') {
      this.exitVehicle();
      return '已下车，可以步行了';
    }
    const n = this.nearest;
    if (!n) return '再靠近一点';
    if (n.kind === 'own-plane') {
      this.onExit();
      return '回到驾驶舱';
    }
    if (n.kind === 'parked-plane') {
      this.onBoardPlane(n.obj);
      return `登上 ${n.name}`;
    }
    if (n.kind === 'vehicle') {
      this.enterVehicle(n.obj);
      return `开始驾驶 ${n.name}`;
    }
    return null;
  }

  enterVehicle(obj) {
    this.driven = obj;
    this.vehicleCfg = obj.userData.vehicleConfig || null;
    this.mode = 'vehicle';
    this.speed = 0;
    this.driveOrig = {
      parent: obj.parent,
      pos: obj.position.clone(),
      rot: obj.rotation.clone(),
      driven: !!obj.userData.groundDriven
    };
    obj.userData.groundDriven = true;
    this.scene.attach(obj);
    this.character.visible = false;
    const wp = new THREE.Vector3();
    obj.getWorldPosition(wp);
    const e = new THREE.Euler().setFromQuaternion(obj.getWorldQuaternion(new THREE.Quaternion()), 'YXZ');
    this.yaw = this.camYaw = e.y;
    this.camPos.set(wp.x + Math.sin(this.yaw) * 14, wp.y + 6, wp.z + Math.cos(this.yaw) * 14);
    this.snapCamera();
    this.updatePrompt();
  }

  exitVehicle() {
    const obj = this.driven;
    if (!obj || !this.driveOrig) return;
    const o = this.driveOrig;
    o.parent.attach(obj);
    obj.position.copy(o.pos);
    obj.rotation.copy(o.rot);
    obj.userData.groundDriven = o.driven;
    // 人物站到车左侧
    const wp = new THREE.Vector3();
    obj.getWorldPosition(wp);
    const sx = wp.x + Math.cos(this.yaw) * 4;
    const sz = wp.z - Math.sin(this.yaw) * 4;
    this.character.position.set(sx, this.world.groundHeight(sx, sz), sz);
    this.yaw = this.camYaw;
    this.character.rotation.y = this.yaw;
    this.character.visible = true;
    this.driven = null;
    this.driveOrig = null;
    this.vehicleCfg = null;
    this.mode = 'walk';
    this.speed = 0;
    this.updatePrompt();
  }

  snapCamera() {
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
  }

  /** 推出飞机/车辆碰撞圆，避免人物行走或车辆行驶穿模 */
  _avoidObstacles(pos, radius = 0.9) {
    const list = this.world.groundInteractables || [];
    for (let pass = 0; pass < 2; pass++) {
      for (const obj of list) {
        if (obj === this.driven) continue;
        const d = obj.userData.groundInteractable || {};
        const r = (d.kind === 'parked-plane' ? 21 : d.kind === 'vehicle' ? 4.6 : 0) + radius;
        if (!r) continue;
        const wp = new THREE.Vector3();
        obj.getWorldPosition(wp);
        const dx = pos.x - wp.x, dz = pos.z - wp.z;
        const dist = Math.hypot(dx, dz);
        if (dist < r) {
          const nx = dist > 0.001 ? dx / dist : 1, nz = dist > 0.001 ? dz / dist : 0;
          pos.x = wp.x + nx * r;
          pos.z = wp.z + nz * r;
        }
      }
      // 自己飞机的机身（刚下机时离舱门很近，只挡机身核心）
      const own = this.getFlight?.()?.groundRef;
      if (own && own !== this.driven) {
        const wp = new THREE.Vector3();
        own.getWorldPosition(wp);
        const dx = pos.x - wp.x, dz = pos.z - wp.z;
        const dist = Math.hypot(dx, dz);
        const r = 4.2 + radius;
        if (dist < r) {
          const nx = dist > 0.001 ? dx / dist : 1, nz = dist > 0.001 ? dz / dist : 0;
          pos.x = wp.x + nx * r;
          pos.z = wp.z + nz * r;
        }
      }
    }
  }

  update(dt, time) {
    if (!this.active) return;
    const gh = (x, z) => this.world.groundHeight(x, z);

    if (this.mode === 'vehicle' && this.driven) {
      const cfg = this.vehicleCfg || {};
      const maxSpeed = cfg.maxSpeed || 18;
      const accel = cfg.accel || 11;
      const turnRate = cfg.turnRate || 1.35;
      const throttle = this.move.dy;   // +1 前进，-1 刹车/倒车
      const steer = this.move.dx;      // +1 右转，-1 左转
      this.speed = clamp(
        this.speed + throttle * accel * dt - Math.sign(this.speed) * 1.8 * dt,
        -maxSpeed * 0.3, maxSpeed
      );
      if (Math.abs(throttle) < 0.01) this.speed *= Math.max(0, 1 - 3.4 * dt);
      if (Math.abs(steer) > 0.02) {
        this.yaw = wrapPi(this.yaw - steer * turnRate * dt * clamp(Math.abs(this.speed) / 3 + 0.18, 0, 1));
      }
      const p = this.driven.position;
      p.x += -Math.sin(this.yaw) * this.speed * dt;
      p.z += -Math.cos(this.yaw) * this.speed * dt;
      this._avoidObstacles(p, 2.6);
      p.y = gh(p.x, p.z) + 0.05;
      this.driven.rotation.y = this.yaw;
      // 相机缓慢跟到车身后方，转弯时不会把车甩出画面
      this.camYaw = wrapPi(this.camYaw + wrapPi(this.yaw - this.camYaw) * Math.min(1, dt * 2.4));
      const dist = 13 + Math.abs(this.speed) * 0.22;
      const wantPos = new THREE.Vector3(
        p.x + Math.sin(this.camYaw) * dist,
        p.y + 5.5,
        p.z + Math.cos(this.camYaw) * dist
      );
      wantPos.y = Math.max(wantPos.y, gh(wantPos.x, wantPos.z) + 1.6);
      this.camPos.lerp(wantPos, Math.min(1, dt * 4.8));
      this.camLook.lerp(new THREE.Vector3(p.x, p.y + 2.1, p.z), Math.min(1, dt * 7));
    } else {
      // 相机相对万向移动：F = 相机前方，R = 相机右方
      const { dx, dy } = this.move;
      const mag = Math.min(1, Math.hypot(dx, dy));
      const moving = mag > 0.04;
      if (moving) {
        const fx = -Math.sin(this.camYaw), fz = -Math.cos(this.camYaw);
        const rx = Math.cos(this.camYaw), rz = -Math.sin(this.camYaw);
        const mx = (fx * dy + rx * dx) / Math.max(mag, 1e-4);
        const mz = (fz * dy + rz * dx) / Math.max(mag, 1e-4);
        const spd = 9.2 * mag;
        const p = this.character.position;
        p.x += mx * spd * dt;
        p.z += mz * spd * dt;
        this._avoidObstacles(p, 0.8);
        p.y = gh(p.x, p.z);
        // 人物朝移动方向转身，相机只在「向前推」时缓慢跟到背后，避免转向打转
        const targetYaw = Math.atan2(-mx, -mz);
        this.yaw = wrapPi(this.yaw + clamp(wrapPi(targetYaw - this.yaw), -7 * dt, 7 * dt));
        if (dy > 0.25) {
          this.camYaw = wrapPi(this.camYaw + wrapPi(this.yaw - this.camYaw) * Math.min(1, dt * 0.85));
        }
        this.walkPhase += dt * (7 + 6 * mag);
      } else {
        this.walkPhase *= Math.max(0, 1 - 8 * dt);
      }
      this.character.rotation.y = this.yaw;
      const swing = Math.sin(this.walkPhase) * 0.55 * (moving ? 1 : 0);
      this.legL.rotation.x = swing;
      this.legR.rotation.x = -swing;
      this.armL.rotation.x = -swing * 0.7;
      this.armR.rotation.x = swing * 0.7;
      const p = this.character.position;
      const wantPos = new THREE.Vector3(
        p.x + Math.sin(this.camYaw) * 9.5,
        p.y + 4.4,
        p.z + Math.cos(this.camYaw) * 9.5
      );
      wantPos.y = Math.max(wantPos.y, gh(wantPos.x, wantPos.z) + 1.2);
      this.camPos.lerp(wantPos, Math.min(1, dt * 5));
      this.camLook.lerp(new THREE.Vector3(p.x, p.y + 1.5, p.z), Math.min(1, dt * 7));
    }
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
    this.camera.fov = 62;
    this.camera.updateProjectionMatrix();
    if (Math.floor(time * 4) !== Math.floor((time - dt) * 4)) this.updatePrompt();
  }
}
