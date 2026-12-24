import * as THREE from 'three';

/**
 * 多视角驾驶系统
 *
 * 真实飞行模拟器都有多个观察机位：追尾、驾驶舱、侧翼、塔台、外部环视……
 * 对 6 岁孩子来说，能"换个角度看自己的飞机"是极强的代入感来源，
 * 也能让孩子从不同角度理解飞机与地面的相对关系（这是最好的空间认知训练）。
 *
 * 设计要点：
 *  1. 所有机位都用「同一套相对坐标」描述 —— 相对飞机的位置 + 注视点
 *  2. 切换时做平滑过渡（lerp），不是硬切，避免眩晕
 *  3. 驾驶舱视角需要把飞机模型半透明化，否则会看到机身内部
 */

/** 机位定义表 */
export const CAMERA_VIEWS = [
  {
    id: 'chase',
    name: '追尾',
    icon: '▶',
    desc: '跟在飞机后面，最适合看整体',
    // 相对飞机的偏移（按翼展归一化）与注视点偏移
    offset: [0, 0.42, 1.45],     // [右, 上, 后]（后 = 机头反方向）
    look: [0, 0.16, -1.6],       // 注视点在飞机前方
    fov: 58,
    hidePlane: false,
    ground: true
  },
  {
    id: 'cockpit',
    name: '座舱',
    icon: '✈',
    desc: '坐在驾驶舱里，看机头前方',
    offset: [0, 0.16, -0.02],     // 驾驶舱位置：机头前方一点
    look: [0, 0.02, -8],         // 视线朝正前方
    fov: 72,
    hidePlane: true,             // 隐藏机身（否则会看到机壳内部）
    ground: true
  },
  {
    id: 'wing',
    name: '侧翼',
    icon: '⟷',
    desc: '从侧面看机翼，像旁观者',
    offset: [2.6, 0.55, 0.1],     // 从右翼外侧看
    look: [0, 0.18, 0],
    fov: 46,
    hidePlane: false,
    ground: true
  },
  {
    id: 'top',
    name: '俯视',
    icon: '⊤',
    desc: '从正上方往下看，像卫星视角',
    offset: [0, 4.2, 0.05],
    look: [0, 0, 0],
    fov: 52,
    hidePlane: false,
    ground: true
  },
  {
    id: 'tower',
    name: '塔台',
    icon: '⌂',
    desc: '从机场塔台观察飞机起降',
    offset: null,                // 特殊模式：由塔台位置决定
    look: null,
    fov: 30,
    hidePlane: false,
    ground: false,
    tower: true
  },
  {
    id: 'orbit',
    name: '环绕',
    icon: '◌',
    desc: '镜头绕着飞机转，看清全貌',
    offset: null,                // 特殊模式：环绕
    look: null,
    fov: 50,
    hidePlane: false,
    ground: true
  }
];

export class CameraDirector {
  constructor(camera) {
    this.camera = camera;
    this.viewId = 'chase';
    this.pos = new THREE.Vector3(0, 40, 140);
    this.look = new THREE.Vector3(0, 5, 0);
    this.blend = 1;               // 1 = 完全就位
    this.orbitAngle = 0;
    this.towerPos = new THREE.Vector3();
    this.towerLook = new THREE.Vector3();
    this.towerSet = false;
    // 用户手指滑动产生的视角偏移（与飞行姿态解耦，绝不改变操纵）
    this.lookYaw = 0;
    this.lookPitch = 0;
    this.zoom = 1;
    this.idleTime = 0;        // 松手后多久开始自动回正，避免孩子滑乱后迷失方向
    this._desiredPos = new THREE.Vector3();
    this._desiredLook = new THREE.Vector3();
    this._tmp = new THREE.Vector3();
    this._rel = new THREE.Vector3();
  }

  get view() {
    return CAMERA_VIEWS.find(v => v.id === this.viewId) || CAMERA_VIEWS[0];
  }

  /** 手指滑动：水平转视角，垂直调俯仰 */
  rotateBy(dx, dy) {
    // 限制在 ±90° 内，避免绕到机头正前方把「前后」看反
    this.lookYaw = THREE.MathUtils.clamp(this.lookYaw - dx * 0.0062, -1.55, 1.55);
    this.lookPitch = THREE.MathUtils.clamp(this.lookPitch + dy * 0.0048, -0.55, 1.05);
    this.idleTime = 0;
  }

  /** 双指捏合：缩放距离 */
  scaleBy(factor) {
    this.zoom = THREE.MathUtils.clamp(this.zoom * factor, 0.55, 2.1);
    this.idleTime = 0;
  }

  /** 重置手动视角偏移 */
  resetLook() {
    this.lookYaw = 0;
    this.lookPitch = 0;
    this.zoom = 1;
    this.idleTime = 0;
  }

  /** 切换到指定机位 */
  setView(id) {
    if (this.viewId === id) return this.view;
    this.viewId = id;
    this.blend = 0;               // 触发平滑过渡
    this.resetLook();
    if (id === 'orbit') this.orbitAngle = 0;
    return this.view;
  }

  cycleView(dir = 1) {
    const i = CAMERA_VIEWS.findIndex(v => v.id === this.viewId);
    const n = CAMERA_VIEWS.length;
    const next = (i + dir + n) % n;
    return this.setView(CAMERA_VIEWS[next].id);
  }

  /**
   * 每帧更新相机
   * @param {number} dt
   * @param {object} flight 飞行状态（pos / yaw / pitch / roll / speed / onGround）
   * @param {object} aircraft 飞机模型（用于座舱视角的精确机位）
   * @param {object} opts { towerPos: THREE.Vector3 }
   */
  update(dt, flight, aircraft, opts = {}) {
    if (!flight) return;
    // 松手 2.5 秒后自动柔和回正，孩子滑乱视角也不会迷失方向
    this.idleTime += dt;
    if (this.idleTime > 2.5 && (this.lookYaw || this.lookPitch || this.zoom !== 1)) {
      const k = 1 - Math.exp(-dt * 1.6);
      this.lookYaw += (0 - this.lookYaw) * k;
      this.lookPitch += (0 - this.lookPitch) * k;
      this.zoom += (1 - this.zoom) * k;
      if (Math.abs(this.lookYaw) < 0.004) this.lookYaw = 0;
      if (Math.abs(this.lookPitch) < 0.004) this.lookPitch = 0;
      if (Math.abs(this.zoom - 1) < 0.004) this.zoom = 1;
    }
    const v = this.view;
    const span = flight.config.wingspan || 36;

    // 机头朝 -Z；yaw=0 时机头指向 -Z
    const cy = Math.cos(flight.yaw), sy = Math.sin(flight.yaw);

    // 把「机体系偏移」转换到世界坐标
    const toWorld = (local, out) => {
      const [rx, ry, rz] = local;
      // 局部 X = 右，局部 Z = 后（机头反方向）
      // yaw 旋转：世界 x = rx*cos - rz*sin ; 世界 z = rx*sin + rz*cos
      out.set(
        rx * cy - rz * sy,
        ry,
        rx * sy + rz * cy
      );
      return out;
    };

    if (v.tower) {
      // 塔台视角：固定在塔台位置，用长焦镜头看飞机
      if (opts.towerPos) {
        this.towerPos.copy(opts.towerPos);
        this.towerSet = true;
      }
      if (!this.towerSet) {
        // 还没有塔台信息时，先退回追尾视角，避免镜头乱飞
        this.setView('chase');
        return this.update(dt, flight, aircraft, opts);
      }
      this._desiredPos.copy(this.towerPos);
      this._desiredLook.copy(flight.pos);
      // 塔台固定机位：手指滑动可左右扫视、上下俯仰，但限制角度避免完全丢失飞机
      if (this.lookYaw || this.lookPitch) {
        const y = THREE.MathUtils.clamp(this.lookYaw, -0.72, 0.72);
        const p = THREE.MathUtils.clamp(this.lookPitch, -0.35, 0.55);
        this._rel.copy(flight.pos).sub(this.towerPos);
        const d = this._rel.length();
        const yaw = Math.atan2(this._rel.x, this._rel.z) + y;
        const elev = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(this._rel.y / Math.max(1e-3, d), -1, 1)) + p, -0.7, 0.9);
        this._desiredLook.set(
          this.towerPos.x + Math.sin(yaw) * Math.cos(elev) * d,
          this.towerPos.y + Math.sin(elev) * d,
          this.towerPos.z + Math.cos(yaw) * Math.cos(elev) * d
        );
      }
      // 目标 FOV
      const dist = this.towerPos.distanceTo(flight.pos);
      this._fovTarget = THREE.MathUtils.clamp(
        30 - Math.log2(Math.max(1, dist / 400)) * 6, 9, 34
      );
    } else if (v.id === 'orbit') {
      // 环绕视角：镜头绕飞机水平旋转（滑动可手动拨动角度与高度）
      this.orbitAngle += dt * 0.42;
      const dist = span * 2.5 * this.zoom;
      const h = span * (0.85 + this.lookPitch * 1.4);
      this._desiredPos.set(
        flight.pos.x + Math.sin(this.orbitAngle + this.lookYaw) * dist,
        flight.pos.y + Math.max(span * 0.12, h),
        flight.pos.z + Math.cos(this.orbitAngle + this.lookYaw) * dist
      );
      this._desiredLook.copy(flight.pos);
      this._fovTarget = v.fov;
    } else {
      // 常规相对机位
      const ground = flight.onGround ? 0.86 : 1.0;   // 地面时拉近一点
      const off = [v.offset[0] * span * ground, v.offset[1] * span * ground, v.offset[2] * span * ground];
      toWorld(off, this._tmp);
      this._desiredPos.copy(flight.pos).add(this._tmp);

      const lk = [v.look[0] * span, v.look[1] * span, v.look[2] * span];
      toWorld(lk, this._tmp);
      this._desiredLook.copy(flight.pos).add(this._tmp);

      // 绕注视点做球坐标旋转：手指滑动 = 绕飞机自由看，不改变飞行姿态
      if (this.lookYaw || this.lookPitch || this.zoom !== 1) {
        this._rel.copy(this._desiredPos).sub(this._desiredLook);
        const dist = this._rel.length();
        if (dist > 1e-3) {
          const yaw = Math.atan2(this._rel.x, this._rel.z) + this.lookYaw;
          const pitch = THREE.MathUtils.clamp(
            Math.asin(THREE.MathUtils.clamp(this._rel.y / dist, -1, 1)) + this.lookPitch,
            -0.20, 1.38
          );
          const d = dist * this.zoom;
          this._desiredPos.set(
            this._desiredLook.x + Math.sin(yaw) * Math.cos(pitch) * d,
            this._desiredLook.y + Math.sin(pitch) * d,
            this._desiredLook.z + Math.cos(yaw) * Math.cos(pitch) * d
          );
        }
      }
      this._fovTarget = v.fov;
    }

    // 平滑过渡：切换瞬间用较短的时间常数，之后快速贴合
    this.blend = Math.min(1, this.blend + dt * 2.2);
    const k = 1 - Math.exp(-dt * (this.blend < 0.99 ? 4.5 : 12));
    this.pos.lerp(this._desiredPos, k);
    this.look.lerp(this._desiredLook, k);

    // 相机防穿地：所有视角（含滑动旋转、塔台、环绕、俯视）都不允许钻到地面以下。
    // 高度与渲染网格严格同源，留出 near 裁剪面以上的安全余量。
    if (opts.groundHeight) {
      const margin = v.id === 'cockpit' ? 2.5 : 6;
      const clampCam = (p) => {
        const g = opts.groundHeight(p.x, p.z);
        const minY = (Number.isFinite(g) ? g : 0) + margin;
        if (p.y < minY) p.y = minY;
      };
      clampCam(this._desiredPos);
      clampCam(this.pos);
    }

    // 座舱视角：飞机几乎贴在镜头处，用 lookAt 会抖动 → 改用朝向向量
    if (v.id === 'cockpit') {
      this.camera.position.copy(this.pos);
      // 视线沿机头方向（带俯仰），滑动可左右转头、抬头低头
      const yaw = flight.yaw + this.lookYaw;
      const pitchLift = THREE.MathUtils.clamp(flight.pitch + this.lookPitch, -1.0, 1.0);
      const dir = this._tmp.set(
        -Math.sin(yaw) * Math.cos(pitchLift),
        Math.sin(pitchLift),
        -Math.cos(yaw) * Math.cos(pitchLift)
      );
      this.camera.lookAt(this.pos.x + dir.x * 100, this.pos.y + dir.y * 100, this.pos.z + dir.z * 100);
    } else {
      this.camera.position.copy(this.pos);
      this.camera.lookAt(this.look);
    }

    // FOV 平滑
    const targetFov = this._fovTarget ?? 58;
    this.camera.fov += (targetFov - this.camera.fov) * Math.min(1, dt * 6);
    this.camera.updateProjectionMatrix();
  }

  /** 立即就位（开局用，避免从远处飞入） */
  snap(flight) {
    const v = this.view;
    const span = flight.config.wingspan || 36;
    const cy = Math.cos(flight.yaw), sy = Math.sin(flight.yaw);
    const toWorld = (local, out) => {
      const [rx, ry, rz] = local;
      out.set(rx * cy - rz * sy, ry, rx * sy + rz * cy);
      return out;
    };
    if (v.offset) {
      const off = [v.offset[0] * span, v.offset[1] * span, v.offset[2] * span];
      toWorld(off, this._tmp);
      this.pos.copy(flight.pos).add(this._tmp);
      const lk = [v.look[0] * span, v.look[1] * span, v.look[2] * span];
      toWorld(lk, this._tmp);
      this.look.copy(flight.pos).add(this._tmp);
      if (flight.groundHeight) {
        const g = flight.groundHeight(this.pos.x, this.pos.z);
        const minY = (Number.isFinite(g) ? g : 0) + 6;
        if (this.pos.y < minY) this.pos.y = minY;
      }
      if (flight.groundHeight) {
        const g = flight.groundHeight(this.pos.x, this.pos.z);
        const minY = (Number.isFinite(g) ? g : 0) + 6;
        if (this.pos.y < minY) this.pos.y = minY;
      }
      if (flight.groundHeight) {
        const g = flight.groundHeight(this.pos.x, this.pos.z);
        const minY = (Number.isFinite(g) ? g : 0) + 6;
        if (this.pos.y < minY) this.pos.y = minY;
      }
      this.camera.position.copy(this.pos);
      this.camera.lookAt(this.look);
    }
    this.blend = 1;
  }
}
