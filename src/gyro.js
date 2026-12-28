/**
 * 手机陀螺仪驾驶：把设备倾斜映射为万向杆输入（dx 转向 / dy 前进倒车）。
 * 授权要点：
 *  - 必须在 HTTPS（或 localhost）安全上下文中，由用户点击同步触发 iOS 的
 *    DeviceOrientationEvent.requestPermission()；
 *  - iOS 13+ 若曾拒绝，需要到「设置 → Safari → 运动与方向」重新开启；
 *  - 安卓 Chrome/Edge 无须弹窗，但同样要求 HTTPS，且部分机型需要开启系统「陀螺仪」开关。
 *  - 授权后若 3 秒内没有收到任何传感器事件，明确提示原因，避免静默失效。
 */
export class GyroController {
  constructor() {
    this.supported = typeof window !== 'undefined' && 'DeviceOrientationEvent' in window;
    this.needsPermission = this.supported && typeof DeviceOrientationEvent.requestPermission === 'function';
    this.secure = typeof window === 'undefined' || window.isSecureContext === true;
    this.active = false;
    this.status = 'idle'; // idle | active | denied | unsupported | insecure | no-data
    this.message = '';
    this.base = null;
    this.smooth = { dx: 0, dy: 0 };
    this.last = { dx: 0, dy: 0 };
    this.hasData = false;
    this.eventCount = 0;
    this._watchdog = null;
    this._onOrient = this._onOrient.bind(this);
  }

  /** 在用户手势（pointerdown/click）中调用，返回是否成功启用 */
  async enable() {
    clearTimeout(this._watchdog);
    this.hasData = false;
    this.eventCount = 0;
    this.base = null;
    this.smooth.dx = this.smooth.dy = 0;
    this.last.dx = this.last.dy = 0;

    if (!this.secure) {
      this.active = false;
      this.status = 'insecure';
      this.message = '⚠️ 陀螺仪需要 HTTPS 安全连接：请打开线上 https 链接，不要用局域网 http 地址访问';
      return false;
    }
    if (!this.supported) {
      this.active = false;
      this.status = 'unsupported';
      this.message = '此设备或浏览器没有陀螺仪，已继续使用万向杆';
      return false;
    }
    if (this.needsPermission) {
      try {
        // 必须在用户手势中同步调用，不能放在任何 await 之后
        const r = await DeviceOrientationEvent.requestPermission();
        if (r !== 'granted') {
          this.active = false;
          this.status = 'denied';
          this.message = '未授权「运动与方向」：iOS 请到 设置 → Safari → 运动与方向 开启，再点「重新授权陀螺仪」';
          return false;
        }
      } catch (e) {
        this.active = false;
        this.status = 'denied';
        this.message = /secure|https|gesture/i.test(String(e))
          ? '授权失败：请用 HTTPS 打开并直接点击按钮授权'
          : '陀螺仪授权失败：请到 设置 → Safari → 运动与方向 开启后重试';
        return false;
      }
    }
    window.removeEventListener('deviceorientation', this._onOrient, true);
    window.addEventListener('deviceorientation', this._onOrient, true);
    this.active = true;
    this.status = 'active';
    this.message = this.needsPermission
      ? '📱 已授权，正在接收倾斜数据…'
      : '📱 陀螺仪已开启，正在接收倾斜数据…';
    this._watchdog = setTimeout(() => {
      if (this.active && !this.hasData) {
        this.status = 'no-data';
        this.message = '已授权但未收到传感器数据：请确认设备支持陀螺仪、已开启系统「运动与方向」，并用 HTTPS 打开；可点「重新授权陀螺仪」';
      }
    }, 3000);
    return true;
  }

  disable() {
    clearTimeout(this._watchdog);
    window.removeEventListener('deviceorientation', this._onOrient, true);
    this.active = false;
    this.status = 'idle';
    this.base = null;
    this.hasData = false;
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
    if (!this.hasData) {
      this.hasData = true;
      clearTimeout(this._watchdog);
      this.status = 'active';
      this.message = '📱 陀螺仪已就绪：前倾前进、左右倾斜转向（手触摇杆时自动优先手动）';
    }
    this.eventCount++;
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
    if (!this.active || !this.hasData) return { dx: 0, dy: 0 };
    // 低于阈值归零，避免停稳时车辆缓缓爬行
    const clean = (v) => Math.abs(v) < 0.04 ? 0 : v;
    return { dx: clean(this.smooth.dx), dy: clean(this.smooth.dy) };
  }

  debugInfo() {
    return {
      active: this.active, status: this.status, supported: this.supported,
      secure: this.secure, needsPermission: this.needsPermission,
      hasData: this.hasData, eventCount: this.eventCount,
      message: this.message, input: this.getInput(), raw: this.last, base: this.base
    };
  }
}
