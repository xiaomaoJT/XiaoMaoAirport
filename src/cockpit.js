import { getHeadingDeg } from './physics.js';

const FLAP_STEPS = [0, 0.33, 0.66, 1];
const FLAP_LABELS = ['UP', '1', '2', 'FULL'];

export class Cockpit {
  constructor(state, callbacks) {
    this.state = state;
    this.cb = callbacks;
    this.yoke = document.getElementById('yoke');
    this.knob = document.getElementById('yoke-knob');
    this.throttle = document.getElementById('throttle');
    this.fill = document.getElementById('throttle-fill');
    this.handle = document.getElementById('throttle-handle');
    this.revBtn = document.getElementById('btn-rev');
    this.yokePointer = null;
    this.throttlePointer = null;
    this.rudPointers = new Map(); // 方向舵按住的多指集合 pointerId -> -1/1
    this.revHold = null; // 反推长按确认状态
    this.keys = new Set(); // 键盘 WASD / 方向键按住集合
    this.bind();
  }

  /** 键盘驱动飞行摇杆：W/↑ 拉杆抬头，S/↓ 推杆低头，A/← 左滚，D/→ 右滚 */
  setKey(code, down) {
    if (down) this.keys.add(code); else this.keys.delete(code);
    this._applyKeyboard();
  }

  _applyKeyboard() {
    // 触摸拖动优先，避免与手指抢杆
    if (this.yokePointer !== null) return;
    if (this.keys.size === 0) {
      this.state.rollInput = 0;
      this.state.pitchInput = 0;
      this.state.manualInput = false;
      this.knob.style.transform = 'translate(0px, 0px)';
      return;
    }
    let dx = (this.keys.has('KeyD') || this.keys.has('ArrowRight') ? 1 : 0)
      - (this.keys.has('KeyA') || this.keys.has('ArrowLeft') ? 1 : 0);
    let dy = (this.keys.has('KeyS') || this.keys.has('ArrowDown') ? 1 : 0)
      - (this.keys.has('KeyW') || this.keys.has('ArrowUp') ? 1 : 0);
    const len = Math.hypot(dx, dy);
    if (len > 1) { dx /= len; dy /= len; }
    this.state.rollInput = dx;
    this.state.pitchInput = -dy;
    this.state.manualInput = dx !== 0 || dy !== 0;
    const max = this.yoke.getBoundingClientRect().width * 0.33;
    this.knob.style.transform = `translate(${dx * max}px, ${dy * max}px)`;
  }

  bind() {
    const rectOf = el => el.getBoundingClientRect();

    const DEADZONE = 0.14;
    const onYoke = (e) => {
      const r = rectOf(this.yoke);
      const max = r.width * 0.33;
      let dx = (e.clientX - this.yokeStart.x) / max;
      let dy = (e.clientY - this.yokeStart.y) / max;
      const d = Math.hypot(dx, dy);
      if (d > 1) { dx /= d; dy /= d; }
      // 死区：手指刚落在圆盘上或轻微抖动不产生侧滚/俯仰
      const apply = (v) => Math.abs(v) < DEADZONE
        ? 0
        : Math.sign(v) * (Math.abs(v) - DEADZONE) / (1 - DEADZONE);
      dx = apply(dx); dy = apply(dy);
      this.state.rollInput = dx;
      this.state.pitchInput = -dy; // 向上拖 = 拉杆抬头
      this.state.manualInput = true; // 玩家真实操纵优先，自动导航须让位
      this.knob.style.transform = `translate(${dx * max}px, ${dy * max}px)`;
    };

    this.yoke.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      // 多指保护：已有手指在操纵驾驶杆时，第二根手指不能抢占/重置起点
      if (this.yokePointer !== null) return;
      this.yokePointer = e.pointerId;
      this.yokeStart = { x: e.clientX, y: e.clientY };
      try { this.yoke.setPointerCapture(e.pointerId); } catch (_) {}
      this.state.rollInput = 0;
      this.state.pitchInput = 0;
      this.knob.style.transform = 'translate(0px, 0px)';
      this.cb.onTouch?.();
    });
    this.yoke.addEventListener('pointermove', (e) => {
      if (e.pointerId === this.yokePointer) { e.preventDefault(); onYoke(e); }
    });
    const endYoke = (e) => {
      if (e.pointerId !== this.yokePointer) return;
      this.yokePointer = null;
      if (this.keys.size > 0) { this._applyKeyboard(); return; }
      this.state.rollInput = 0;
      this.state.pitchInput = 0;
      this.state.manualInput = false;
      this.knob.style.transform = 'translate(0px, 0px)';
    };
    this.yoke.addEventListener('pointerup', endYoke);
    this.yoke.addEventListener('pointercancel', endYoke);

    const onThrottle = (e) => {
      // 玩家一碰油门杆即接管推力，自动油门让位
      if (this.state.manualThrottle !== true) {
        this.state.manualThrottle = true;
        this.cb.onManualThrottle?.();
      }
      const r = rectOf(this.throttle.querySelector('.throttle-track'));
      let v = 1 - (e.clientY - r.top) / r.height;
      // 反推与正推力互斥：推油门即自动退出反推
      if (this.state.reverse && v > 0.04) {
        this.state.reverse = false;
        this.cb.onReverse?.(false);
      }
      if (this.state.reverse) v = 0;
      this.state.throttle = Math.max(0, Math.min(1, v));
      this.renderThrottle();
    };
    this.throttle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      // 多指保护：一边转向一边推油门时互不抢占
      if (this.throttlePointer !== null) return;
      this.throttlePointer = e.pointerId;
      try { this.throttle.setPointerCapture(e.pointerId); } catch (_) {}
      onThrottle(e);
      this.cb.onTouch?.();
    });
    this.throttle.addEventListener('pointermove', (e) => {
      if (e.pointerId === this.throttlePointer) { e.preventDefault(); onThrottle(e); }
    });
    const endThrottle = (e) => { if (e.pointerId === this.throttlePointer) this.throttlePointer = null; };
    this.throttle.addEventListener('pointerup', endThrottle);
    this.throttle.addEventListener('pointercancel', endThrottle);

    const flapsBtn = document.getElementById('btn-flaps');
    const gearBtn = document.getElementById('btn-gear');
    const brakeBtn = document.getElementById('btn-brake');
    const assistBtn = document.getElementById('btn-assist');

    flapsBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.cb.onTouch?.();
      let idx = FLAP_STEPS.findIndex(v => Math.abs(v - this.state.flaps) < 0.1);
      idx = (idx + 1) % FLAP_STEPS.length;
      this.state.flaps = FLAP_STEPS[idx];
      this.cb.onFlaps?.(this.state.flaps);
    });

    gearBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.cb.onTouch?.();
      this.state.gear = this.state.gear > 0.5 ? 0 : 1;
      this.cb.onGear?.(this.state.gear);
    });

    // 刹车：点按切换，适合iPad单手操作，也避免按住时无法同时推油门/侧杆
    brakeBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.cb.onTouch?.();
      this.state.brakes = !this.state.brakes;
      this.cb.onBrake?.(this.state.brakes);
    });

    // 反推是高风险操作：必须长按 0.55s 才接通，误碰一下不会触发；
    // 已接通时短按即可关闭，避免落地滑跑中误开反推
    const REV_HOLD_MS = 550;
    const finishRevHold = (commit) => {
      const h = this.revHold;
      if (!h) return;
      clearTimeout(h.timer);
      this.revHold = null;
      this.revBtn.classList.remove('holding');
      if (!commit) {
        if (this.state.reverse) {
          this.state.reverse = false;
          this.cb.onReverse?.(false);
          this.syncReverseUI();
        }
        return;
      }
      if (!this.state.onGround) {
        this.cb.onReverse?.(false, true);
        return;
      }
      const next = !this.state.reverse;
      this.state.reverse = next;
      if (next) this.state.throttle = 0;
      this.cb.onReverse?.(next);
      this.syncReverseUI();
    };
    this.revBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation(); // 按钮在油门容器内，阻止冒泡触发 onThrottle 取消反推
      this.cb.onTouch?.();
      if (this.revHold) return;
      try { this.revBtn.setPointerCapture(e.pointerId); } catch {}
      this.revBtn.classList.add('holding');
      const timer = setTimeout(() => finishRevHold(true), REV_HOLD_MS);
      this.revHold = { pointerId: e.pointerId, timer, startedAt: performance.now() };
    });
    const onRevRelease = (e) => {
      if (!this.revHold || this.revHold.pointerId !== e.pointerId) return;
      e.stopPropagation();
      const elapsed = performance.now() - (this.revHold.startedAt || 0);
      finishRevHold(elapsed >= REV_HOLD_MS);
    };
    this.revBtn.addEventListener('pointerup', onRevRelease);
    this.revBtn.addEventListener('pointercancel', onRevRelease);

    assistBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.cb.onTouch?.();
      this.state.autoAssist = !this.state.autoAssist;
      this.cb.onAssist?.(this.state.autoAssist);
    });

    /* ---------- 扩展操纵：配平 / 方向舵 / 扰流板 / 着陆灯 ---------- */
    const auxTap = (id, fn) => {
      const b = document.getElementById(id);
      b?.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.cb.onTouch?.();
        fn();
      });
    };
    const setTrim = (delta) => {
      this.state.trim = Math.max(-0.10, Math.min(0.10, (this.state.trim || 0) + delta));
      this.cb.onTrim?.(this.state.trim);
    };
    auxTap('btn-trim-up', () => setTrim(0.02));
    auxTap('btn-trim-dn', () => setTrim(-0.02));
    auxTap('btn-spoiler', () => {
      if (this.state.onGround) return; // 地面禁止放扰流板
      this.state.spoiler = !this.state.spoiler;
      this.cb.onSpoiler?.(this.state.spoiler);
    });
    auxTap('btn-light', () => {
      this.state.landingLight = !this.state.landingLight;
      this.cb.onLight?.(this.state.landingLight);
    });

    const rudL = document.getElementById('btn-rud-l');
    const rudR = document.getElementById('btn-rud-r');
    const syncRud = () => {
      const vals = [...this.rudPointers.values()];
      this.state.yawInput = vals.length ? vals[vals.length - 1] : 0;
      if (vals.length) this.state.manualInput = true;
      rudL?.classList.toggle('active', this.state.yawInput < 0);
      rudR?.classList.toggle('active', this.state.yawInput > 0);
      this.cb.onRudder?.(this.state.yawInput);
    };
    for (const [btn, val] of [[rudL, -1], [rudR, 1]]) {
      btn?.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.cb.onTouch?.();
        this.rudPointers.set(e.pointerId, val);
        syncRud();
      });
    }
    const endRud = (e) => {
      if (!this.rudPointers.has(e.pointerId)) return;
      this.rudPointers.delete(e.pointerId);
      syncRud();
    };
    for (const btn of [rudL, rudR]) {
      btn?.addEventListener('pointerup', endRud);
      btn?.addEventListener('pointercancel', endRud);
      btn?.addEventListener('lostpointercapture', endRud);
    }
  }

  /** 暂停/重置时清空所有按住的输入，避免卡键 */
  clearHeldInputs() {
    this.keys.clear();
    this.yokePointer = null;
    this.throttlePointer = null;
    this.rudPointers.clear();
    this.state.rollInput = 0;
    this.state.pitchInput = 0;
    this.state.yawInput = 0;
    this.state.manualInput = false;
    this.knob.style.transform = 'translate(0px, 0px)';
    document.getElementById('btn-rud-l')?.classList.remove('active');
    document.getElementById('btn-rud-r')?.classList.remove('active');
  }

  applyMode(mode) {
    const l1 = mode.id === 'L1';
    document.getElementById('btn-assist').classList.toggle('hidden', !l1);
    document.getElementById('hud-mode').textContent = mode.name;
    document.getElementById('assist-val').textContent = this.state.autoAssist ? 'ON' : 'OFF';
    this.throttle.style.opacity = '1';
  }

  syncReverseUI() {
    const rev = !!this.state.reverse;
    this.renderThrottle();
    const val = document.getElementById('reverse-val');
    if (val) val.textContent = rev ? 'ON' : 'OFF';
    this.revBtn.classList.toggle('warn', rev);
  }

  renderThrottle() {
    const rev = !!this.state.reverse;
    const pct = Math.round(this.state.throttle * 100);
    this.fill.style.height = `${pct}%`;
    this.handle.style.bottom = `${pct}%`;
    this.throttle.classList.toggle('reverse', rev);
    const n1 = document.getElementById('inst-n1');
    if (n1) n1.textContent = rev ? 'REV' : String(pct).padStart(2, '0');
  }

  update() {
    const s = this.state;
    this.renderThrottle();
    document.getElementById('inst-speed').textContent = String(Math.round(s.speed * 1.94384)).padStart(3, '0');
    document.getElementById('inst-alt').textContent = String(Math.round(Math.max(0, s.pos.y))).padStart(4, '0');
    document.getElementById('inst-hdg').textContent = String(getHeadingDeg(s.yaw)).padStart(3, '0') + '°';

    const vs = s.verticalSpeed || 0;
    const vsEl = document.getElementById('inst-vs');
    if (vsEl) {
      vsEl.textContent = (vs >= 0 ? '+' : '') + Math.round(vs);
      vsEl.style.color = vs > 0.6 ? '#6ef0a8' : vs < -4 ? '#ff8b6f' : '';
    }

    // 失速警告灯
    const stallEl = document.getElementById('stall-warn');
    if (stallEl) stallEl.classList.toggle('hidden', !s.stall || s.onGround);

    // 姿态仪：真实地平线随俯仰/滚转变化
    const rollEl = document.getElementById('attitude-roll');
    const horizonEl = document.getElementById('attitude-horizon');
    if (rollEl) rollEl.style.setProperty('--roll', `${(-s.roll * 180 / Math.PI).toFixed(1)}deg`);
    if (horizonEl) horizonEl.style.setProperty('--pitch', `${(s.pitch * 160).toFixed(1)}px`);

    const flapIdx = FLAP_STEPS.findIndex(v => Math.abs(v - s.flaps) < 0.1);
    const flapsBtn = document.getElementById('btn-flaps');
    document.getElementById('flaps-val').textContent = FLAP_LABELS[flapIdx] || 'UP';
    flapsBtn.classList.toggle('active', s.flaps > 0.05);

    const gearBtn = document.getElementById('btn-gear');
    document.getElementById('gear-val').textContent = s.gear > 0.5 ? 'DOWN' : 'UP';
    gearBtn.classList.toggle('active', s.gear > 0.5);

    const brakeBtn = document.getElementById('btn-brake');
    document.getElementById('brake-val').textContent = s.brakes ? 'ON' : 'OFF';
    brakeBtn.classList.toggle('warn', s.brakes);
    // 离地自动解除刹车与反推
    if (!s.onGround && (s.brakes || s.reverse)) {
      s.brakes = false;
      s.reverse = false;
    }
    document.getElementById('reverse-val').textContent = s.reverse ? 'ON' : 'OFF';
    this.revBtn.classList.toggle('warn', !!s.reverse);

    const assistBtn = document.getElementById('btn-assist');
    document.getElementById('assist-val').textContent = s.autoAssist ? 'ON' : 'OFF';
    assistBtn.classList.toggle('active', s.autoAssist);

    document.getElementById('btn-spoiler')?.classList.toggle('warn', !!s.spoiler);
    document.getElementById('btn-light')?.classList.toggle('active', !!s.landingLight);
    const trimEl = document.getElementById('trim-val');
    if (trimEl) {
      const t = Math.round((s.trim || 0) * 100);
      trimEl.textContent = `配平 ${t > 0 ? '+' : ''}${t}`;
    }
  }
}
