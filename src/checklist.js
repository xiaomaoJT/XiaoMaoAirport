/**
 * 起飞前飞行检查单（Checklist）
 *
 * L1：按真实开关状态自动打勾教学，离地后自动收起；
 * L2 / L3：同样实时反映开关状态，但允许玩家点击「我已核对」手动确认剩余项，
 * 建立程序化起飞习惯。仅读取现有飞行状态，不改动任何物理/控制逻辑。
 */

const ITEMS = [
  { key: 'flaps', label: '襟翼 1 / 2 档', test: s => s.flaps >= 0.3 && s.flaps <= 0.7 },
  { key: 'gear', label: '起落架 DOWN', test: s => s.gear > 0.5 },
  { key: 'brake', label: '刹车 OFF', test: s => !s.brakes },
  { key: 'throttle', label: '油门 ≥ 75%', test: s => s.throttle >= 0.75 },
  { key: 'light', label: '着陆灯 ON', test: s => !!s.landingLight }
];

export class FlightChecklist {
  constructor(root, { onToast } = {}) {
    this.root = root;
    this.onToast = onToast;
    this.mode = 'L1';
    this.visible = false;
    this.done = false;
    this.confirmed = new Set();
    this._sig = '';
    this._built = false;
  }

  _build() {
    if (this._built || !this.root) return;
    this.root.innerHTML = `
      <div class="cl-head"><span>📋 起飞检查单</span><button id="cl-close" class="cl-close" aria-label="收起检查单">✕</button></div>
      <div class="cl-items"></div>
      <div class="cl-foot"><span id="cl-count">0 / 5</span><button id="cl-confirm" class="cl-confirm">✓ 我已核对</button></div>
    `;
    this.itemsEl = this.root.querySelector('.cl-items');
    this.countEl = this.root.querySelector('#cl-count');
    this.confirmBtn = this.root.querySelector('#cl-confirm');
    this.root.querySelector('#cl-close')?.addEventListener('click', () => this.hide());
    this.confirmBtn?.addEventListener('click', () => {
      for (const it of ITEMS) this.confirmed.add(it.key);
      this.done = true;
      this._sig = '';
      this.onToast?.('✅ 起飞检查单已核对完成');
      this.hide();
    });
    this._built = true;
  }

  reset(mode = 'L1') {
    this.mode = mode;
    this.confirmed.clear();
    this.done = false;
    this._sig = '';
    this.visible = false;
    this.root?.classList.add('hidden');
  }

  show(mode) {
    if (mode) this.mode = mode;
    this._build();
    this.visible = true;
    this.root?.classList.remove('hidden');
    if (this.confirmBtn) this.confirmBtn.classList.toggle('hidden', this.mode === 'L1');
  }

  hide() {
    this.visible = false;
    this.root?.classList.add('hidden');
  }

  /** 每帧调用；内部按状态签名去重，避免无谓 DOM 写入 */
  update(flight, phase) {
    if (!flight || phase !== 'flying') { this.hide(); return; }
    if (!this.visible && !this.done && flight.onGround) this.show(this.mode);
    if (!this.visible || this.done) return;

    const autoPass = this.mode === 'L1';
    const doneKeys = new Set(this.confirmed);
    for (const it of ITEMS) if (it.test(flight)) doneKeys.add(it.key);
    const sig = `${this.mode}|${[...doneKeys].join(',')}|${flight.onGround}`;
    if (sig === this._sig) return;
    this._sig = sig;

    this._build();
    if (this.itemsEl) {
      this.itemsEl.innerHTML = ITEMS.map(it =>
        `<div class="cl-item ${doneKeys.has(it.key) ? 'ok' : ''}">` +
        `<span class="cl-tick">${doneKeys.has(it.key) ? '✓' : '○'}</span>` +
        `<span>${it.label}</span></div>`
      ).join('');
    }
    const n = doneKeys.size;
    if (this.countEl) this.countEl.textContent = `${n} / ${ITEMS.length}`;

    if (!flight.onGround) {
      // 离地后：L1 自动完成；L2/L3 未全部核对则给一次温和提醒
      if (!autoPass && n < ITEMS.length) {
        this.onToast?.('📋 起飞检查单尚未全部完成，后续注意仪表状态');
      } else if (autoPass) {
        this.onToast?.('✅ L1 自动起飞检查完成');
      }
      this.done = true;
      this.hide();
    }
  }
}
