/**
 * 手机陀螺仪驾驶：把设备倾斜映射为万向杆输入（dx 转向 / dy 前进倒车）。
 * 授权要点：
 *  - 必须在 HTTPS（或 localhost）安全上下文中，由用户点击同步触发 iOS 的
 *    DeviceOrientationEvent.requestPermission()；
 *    ⚠️ iOS Safari 要求该调用发生在 click / touchend 手势中，pointerdown/touchstart 会被判定为缺少手势；
 *  - iOS 13+ 若曾拒绝，Safari 会缓存结果，需要到「设置 → Safari → 运动与方向」重新开启，
 *    或删除该站点的 Safari 网站数据后重新打开；
 *  - 安卓 Chrome/Edge 无须弹窗，但同样要求 HTTPS，且部分机型需要开启系统「陀螺仪」开关；
 *  - 授权后若 3 秒内没有收到任何传感器事件，明确提示原因，避免静默失效。
 *  - 文案按真实环境（HTTPS / 设备支持 / 权限状态）给出，HTTPS 下不再笼统提示「请用 HTTPS」。
 */
export class GyroController {
  constructor() {
    this.supported = typeof window !== 'undefined' && 'DeviceOrientationEvent' in window;
    this.needsPermission = this.supported && typeof DeviceOrientationEvent.requestPermission === 'function';
    this.secure = this._checkSecure();
    this.protocol = typeof location !== 'undefined' ? location.protocol : 'unknown';
    this.standalone = typeof window !== 'undefined' && (
      window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator?.standalone === true
    );
    this.active = false;
    this.status = 'idle'; // idle | active | denied | unsupported | insecure | no-data
    this.message = '';
    this.lastError = '';
    this.base = null;
    this.smooth = { dx: 0, dy: 0 };
    this.last = { dx: 0, dy: 0 };
    this.hasData = false;
    this.eventCount = 0;
    this.angle = 0;
    this.flipX = false;
    this._watchdog = null;
    this._onOrient = this._onOrient.bind(this);
  }

  _checkSecure() {
    if (typeof window === 'undefined') return true;
    return window.isSecureContext === true;
  }

  /**
   * 统一横屏角度语义：90 = 设备向左转（逆时针），-90/270 = 设备向右转（顺时针）。
   * iOS 16.4+ 的 screen.orientation.angle 与 window.orientation 符号相反
   * （WebKit Bug 254863），优先用各平台一致的 window.orientation；
   * 缺失时再按 iOS 特征翻转 screen.orientation.angle，避免横屏左右/前后反向。
   */
  _screenAngle() {
    if (typeof window !== 'undefined' && typeof window.orientation === 'number') {
      return window.orientation;
    }
    const a = (typeof screen !== 'undefined' && screen.orientation?.angle) || 0;
    const nav = (typeof window !== 'undefined' && window.navigator) || (typeof navigator !== 'undefined' ? navigator : null);
    const ua = nav?.userAgent || '';
    const ios = /iP(hone|ad|od)/.test(ua)
      || (nav?.platform === 'MacIntel' && nav?.maxTouchPoints > 1);
    return ios ? ((360 - a) % 360) : a;
  }

  /** 特殊机型/系统 WebView 方向上报异常时的左右反转兜底 */
  setFlipX(flip) {
    this.flipX = !!flip;
  }

  /** 首页操控面板的状态说明：始终如实反映当前 HTTPS / 传感器 / 权限状态 */
  hint() {
    const env = this.secure
      ? '当前环境：安全连接 ✓（HTTPS / localhost）'
      : `当前环境：${this.protocol}（非安全上下文）`;
    if (this.active) {
      return `${env} · ${this.message || '陀螺仪已开启，前倾/左右倾斜控制'}。手触摇杆或键盘输入时自动优先手动。`;
    }
    if (this.message) return `${this.message}（${env}）`;
    if (!this.secure) {
      return this.protocol === 'https:'
        ? `${env}，但浏览器未将本页视为安全上下文：请改用系统浏览器直接打开 https://xiaomaojt.github.io/XiaoMaoAirport/`
        : `${env}。陀螺仪需要 HTTPS：请打开线上 https 链接或 localhost，不要用局域网 http 地址访问`;
    }
    if (!this.supported) {
      return `${env}，但此浏览器未提供陀螺仪接口：请用系统浏览器（Safari / Chrome）打开，并确认设备支持陀螺仪`;
    }
    return `${env} · 点上方「📱 手机陀螺仪」或「重新授权陀螺仪」，在弹出权限请求时选「允许」。iPhone 若曾点「不允许」，请到 设置 → Safari → 运动与方向 开启，或清除该网站数据后重试；安卓请确认系统已开启陀螺仪。手触摇杆或键盘输入时自动优先手动，联机时陀螺仪自动禁用。`;
  }

  /** 在用户手势（click / touchend）中调用，返回是否成功启用 */
  async enable() {
    clearTimeout(this._watchdog);
    this.secure = this._checkSecure();
    this.supported = typeof window !== 'undefined' && 'DeviceOrientationEvent' in window;
    this.needsPermission = this.supported && typeof DeviceOrientationEvent.requestPermission === 'function';
    this.lastError = '';
    this.hasData = false;
    this.eventCount = 0;
    this.base = null;
    this.smooth.dx = this.smooth.dy = 0;
    this.last.dx = this.last.dy = 0;

    if (!this.secure) {
      this.active = false;
      this.status = 'insecure';
      this.message = this.protocol === 'https:'
        ? '⚠️ 网址已是 HTTPS，但浏览器未将本页判定为安全上下文：请改用系统浏览器（Safari / Chrome）直接打开线上链接'
        : '⚠️ 陀螺仪需要 HTTPS 安全连接：请打开线上 https 链接，不要用局域网 http 地址访问';
      return false;
    }
    if (!this.supported) {
      this.active = false;
      this.status = 'unsupported';
      this.message = '此设备或浏览器没有陀螺仪接口：请确认系统已开启「运动与方向」，并换用系统浏览器（Safari / Chrome）打开';
      return false;
    }
    if (this.needsPermission) {
      try {
        // 必须在 click / touchend 用户手势中同步调用，不能放在任何 await 之后
        const r = await DeviceOrientationEvent.requestPermission();
        if (r !== 'granted') {
          this.active = false;
          this.status = 'denied';
          this.message = '未授权「运动与方向」：iPhone 请到 设置 → Safari → 运动与方向 允许；若曾点「不允许」，需清除该网站数据后重新打开再点授权';
          return false;
        }
      } catch (e) {
        this.lastError = String(e);
        this.active = false;
        this.status = 'denied';
        this.message = /gesture|activation|user interaction/i.test(this.lastError)
          ? '未捕获到点击手势：请直接点「📱 手机陀螺仪」或「重新授权陀螺仪」，不要长按或先切到其它页面'
          : /secure|https/i.test(this.lastError)
            ? '浏览器拒绝在非安全上下文授权：请确认地址栏为 https，并用系统浏览器打开线上链接'
            : '系统拒绝了「运动与方向」权限：iPhone 请到 设置 → Safari → 运动与方向 允许，或清除 Safari 网站数据后重试';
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
        this.message = '已授权但未收到传感器数据：当前已是安全连接（HTTPS / localhost），请确认系统「运动与方向」/陀螺仪开关已打开、浏览器允许传感器权限；可点「重新授权陀螺仪」重试';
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
    this.lastError = '';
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
    const angle = this._screenAngle();
    this.angle = angle;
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
    const dx = clean(this.smooth.dx);
    return { dx: this.flipX ? -dx : dx, dy: clean(this.smooth.dy) };
  }

  debugInfo() {
    return {
      active: this.active, status: this.status, supported: this.supported,
      secure: this.secure, protocol: this.protocol, standalone: this.standalone,
      needsPermission: this.needsPermission,
      hasData: this.hasData, eventCount: this.eventCount,
      angle: this.angle, flipX: this.flipX,
      message: this.message, lastError: this.lastError,
      input: this.getInput(), raw: this.last, base: this.base
    };
  }
}
