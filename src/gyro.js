/**
 * 手机陀螺仪驾驶：把设备倾斜映射为万向杆输入（dx 转向 / dy 前进倒车）。
 * 支持 iOS 13+ 的 DeviceOrientationEvent.requestPermission()（必须由用户点击触发），
 * 并对横屏方向做轴向补偿，带死区、低通滤波与一键归零校准。
 */
export class GyroController {
  constructor() {
    this.supported = typeof window !== 'undefined' && 'DeviceOrientationEvent' in window;
    this.needsPermission = this.supported && typeof DeviceOrientationEvent.requestPermission === 'function';
    this.active = false;
    this.status = 'idle'; // idle | active | denied | unsupported
    this.message = '';
    this.base = null;
    this.smooth = { dx: 0, dy: 0 };
    this.last = { dx: 0, dy: 0 };
    this._onOrient = this._onOrient.bind(this);
  }

  /** 在用户手势中调用，返回是否成功启用 */
  async enable() {
    if (!this.supported) {
      this.status = 'unsupported';
      this.message = '此设备没有陀螺仪，已继续使用万向杆';
      return false;
    }
    if (this.needsPermission) {
      try {
        const r = await DeviceOrientationEvent.requestPermission();
        if (r !== 'granted') {
          this.status = 'denied';
          this.message = '未授权动作与方向访问，已继续使用万向杆';
          return false;
        }
      } catch (_) {
        this.status = 'denied';
        this.message = '陀螺仪授权失败，已继续使用万向杆';
        return false;
      }
    }
    this.base = null;
    window.removeEventListener('deviceorientation', this._onOrient, true);
    window.addEventListener('deviceorientation', this._onOrient, true);
    this.active = true;
    this.status = 'active';
    this.message = '📱 陀螺仪已开启：前倾前进、左右倾斜转向';
    return true;
  }

  disable() {
    window.removeEventListener('deviceorientation', this._onOrient, true);
    this.active = false;
    this.status = 'idle';
    this.base = null;
    this.smooth.dx = this.smooth.dy = 0;
    this.last.dx = this.last.dy = 0;
    this.message = '';
  }

  /** 以当前握持姿态为零点重新校准 */
  calibrate() {
    this.base = null;
    this.smooth.dx = this.smooth.dy = 0;
  }

  _onOrient(e) {
    if (e.beta == null && e.gamma == null) return;
    const angle = (typeof screen !== 'undefined' && screen.orientation?.angle)
      || window.orientation || 0;
    const beta = e.beta || 0, gamma = e.gamma || 0;
    let pitch, roll;
    if (angle === 90) { pitch = gamma; roll = -beta; }
    else if (angle === -90 || angle === 270) { pitch = -gamma; roll = beta; }
    else { pitch = -beta; roll = gamma; }
    if (!this.base) this.base = { pitch, roll };
    const map = (v) => {
      const dead = 4, full = 26;
      const a = Math.abs(v);
      return a <= dead ? 0 : Math.sign(v) * Math.min(1, (a - dead) / (full - dead));
    };
    const dy = map(pitch - this.base.pitch);
    const dx = map(roll - this.base.roll);
    this.smooth.dy = this.smooth.dy * 0.78 + dy * 0.22;
    this.smooth.dx = this.smooth.dx * 0.78 + dx * 0.22;
    this.last = { dx: dx, dy: dy };
  }

  getInput() {
    if (!this.active) return { dx: 0, dy: 0 };
    // 低于阈值归零，避免停稳时车辆缓缓爬行
    const clean = (v) => Math.abs(v) < 0.04 ? 0 : v;
    return { dx: clean(this.smooth.dx), dy: clean(this.smooth.dy) };
  }

  debugInfo() {
    return {
      active: this.active, status: this.status, supported: this.supported,
      needsPermission: this.needsPermission, message: this.message,
      input: this.getInput(), raw: this.last, base: this.base
    };
  }
}
