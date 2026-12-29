/** 竞速 HUD：独立挂载，不占用飞行 HUD / 地勤 HUD 的按钮槽位 */
export class RaceHUD {
  constructor({ root, onNitro, onDrift, onReset, onRestart, onExit }) {
    this.root = root;
    this.callbacks = { onNitro, onDrift, onReset, onRestart, onExit };
    this._driftHeld = false;
    this._build();
  }

  _build() {
    this.root.innerHTML = `
      <div class="race-top">
        <span class="race-chip" id="race-lap">🏁 自由试驾</span>
        <span class="race-chip" id="race-time">00:00.0</span>
        <span class="race-chip" id="race-speed">0 km/h</span>
        <span class="race-chip race-best hidden" id="race-best">最佳 --:--.-</span>
        <span class="race-chip race-rank hidden" id="race-rank">第 1 / 4 名</span>
        <span class="race-chip race-drift hidden" id="race-drift-score">漂移 0 分</span>
        <button class="race-reset" id="race-reset" aria-label="复位赛车">↺ 复位 <span>R</span></button>
        <button class="race-exit" id="race-exit" aria-label="结束竞速">🚶 结束</button>
      </div>
      <div class="race-tip" id="race-tip"></div>
      <div class="race-nitro-dock hidden" id="race-nitro-dock">
        <div class="race-nitro-caption"><span id="race-nitro-text">集气 0%</span><span class="race-nitro-tier-tip">25 / 60 / 100 三段</span></div>
        <div class="race-nitro-bar"><div id="race-nitro-fill" class="race-nitro-fill"></div>
          <i class="race-tier t1"></i><i class="race-tier t2"></i><i class="race-tier t3"></i>
        </div>
      </div>
      <div class="race-pad hidden" id="race-pad">
        <button id="race-drift-btn" class="race-btn drift-btn" aria-label="手刹漂移">
          <span class="rb-hint">空格</span><span class="rb-ico">🧊</span><span class="rb-label">漂移</span>
        </button>
        <button id="race-nitro-btn" class="race-btn nitro-btn" aria-label="氮气喷射">
          <span class="rb-hint">E</span><span class="rb-ico">🔥</span><span class="rb-label">氮气</span>
        </button>
      </div>
      <div class="race-result hidden" id="race-result">
        <div class="race-result-card">
          <h3 id="race-result-title">🏁 竞速完成</h3>
          <div class="race-result-grid" id="race-result-stats"></div>
          <div class="race-result-board hidden" id="race-result-board"></div>
          <div class="race-result-actions">
            <button id="race-retry" class="primary-btn">再来一局</button>
            <button id="race-to-menu" class="secondary-btn">返回机库</button>
          </div>
        </div>
      </div>
    `;
    this.el = (id) => this.root.querySelector(`#${id}`);
    this.el('race-reset')?.addEventListener('pointerdown', e => {
      e.preventDefault(); e.stopPropagation(); this.callbacks.onReset?.();
    });
    this.el('race-exit')?.addEventListener('click', () => this.callbacks.onExit?.());
    this.el('race-retry')?.addEventListener('click', () => this.callbacks.onRestart?.());
    this.el('race-to-menu')?.addEventListener('click', () => this.callbacks.onExit?.(true));
    const driftBtn = this.el('race-drift-btn');
    const setDrift = (on) => {
      this._driftHeld = on;
      driftBtn?.classList.toggle('active', on);
      this.callbacks.onDrift?.(on);
    };
    driftBtn?.addEventListener('pointerdown', e => { e.preventDefault(); e.stopPropagation(); setDrift(true); });
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) driftBtn?.addEventListener(ev, () => setDrift(false));
    this.el('race-nitro-btn')?.addEventListener('pointerdown', e => {
      e.preventDefault(); e.stopPropagation(); this.callbacks.onNitro?.();
    });
    this.flashTimer = null;
  }

  show(mode = 'free') {
    this.root.classList.remove('hidden');
    this.el('race-result')?.classList.add('hidden');
    // 自由试驾也开放漂移与氮气，只有圈数/最佳圈/名次属于计时赛
    this.el('race-nitro-dock')?.classList.remove('hidden');
    this.el('race-pad')?.classList.remove('hidden');
    this.el('race-best')?.classList.toggle('hidden', mode !== 'time-trial');
    this.el('race-rank')?.classList.toggle('hidden', mode !== 'time-trial');
    this.el('race-drift-score')?.classList.remove('hidden');
    this.el('race-lap').textContent = mode === 'time-trial' ? '🏁 第 1 / 3 圈' : '🏁 自由试驾';
  }

  hide() {
    this.root.classList.add('hidden');
    this.el('race-result')?.classList.add('hidden');
    this._driftHeld = false;
  }

  tip(text, ms = 1600) {
    const t = this.el('race-tip');
    if (!t) return;
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => t.classList.remove('show'), ms);
  }

  static formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '--:--.-';
    const m = Math.floor(sec / 60), s = sec - m * 60;
    return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`;
  }

  update(state) {
    if (!state) return;
    const kmh = Math.round(Math.abs(state.speed || 0) * 3.6);
    const sp = this.el('race-speed');
    if (sp) sp.textContent = `${kmh} km/h`;
    const tm = this.el('race-time');
    if (tm) tm.textContent = RaceHUD.formatTime(state.elapsed || 0);
    const lap = this.el('race-lap');
    if (state.mode === 'time-trial') {
      if (lap) lap.textContent = `🏁 第 ${Math.min(state.lap || 1, state.totalLaps || 3)} / ${state.totalLaps || 3} 圈`;
      const best = this.el('race-best');
      if (best) best.textContent = `最佳 ${RaceHUD.formatTime(state.bestLap)}`;
      const rank = this.el('race-rank');
      if (rank) rank.textContent = `第 ${state.position || 1} / ${state.racers || 4} 名`;
    } else if (lap) {
      lap.textContent = state.freeRoam ? '🌍 自由世界'
        : (state.freeExitOpen ? '🛣 出口已开放' : '🏁 自由试驾 · 第 1 圈');
    }
    const ds = this.el('race-drift-score');
    if (ds) ds.textContent = `漂移 ${Math.round(state.driftScore || 0)} 分`;
    const fill = this.el('race-nitro-fill');
    if (fill) fill.style.width = `${Math.round(clamp01((state.nitro || 0) / 100) * 100)}%`;
    const mini = (state.miniBoostTimer || 0) > 0;
    const nt = this.el('race-nitro-text');
    if (nt) nt.textContent = mini
      ? `💨 ${state.miniBoostTier >= 2 ? '双喷' : '小喷'}加速！`
      : (state.nitroTimer > 0 ? `🔥 ${state.nitroTier} 段喷射！`
        : (state.nitro >= 100 ? '🔥 三段就绪 · 按 E' : `集气 ${Math.round(state.nitro || 0)}%`));
    const tip = this.el('race-nitro-tier-tip');
    if (tip) tip.textContent = (state.combo || 0) >= 2 ? `连漂 ×${state.combo}` : '25 / 60 / 100 三段';
    this.el('race-nitro-dock')?.classList.toggle('boosting', mini || (state.nitroTimer || 0) > 0);
    this.el('race-nitro-btn')?.classList.toggle('ready', (state.nitro || 0) >= 25);
    this.el('race-nitro-btn')?.classList.toggle('firing', (state.nitroTimer || 0) > 0 || mini);
    this.el('race-drift-btn')?.classList.toggle('active', !!state.drifting || this._driftHeld);
  }

  showResult(data) {
    this.el('race-result')?.classList.remove('hidden');
    const title = this.el('race-result-title');
    if (title) title.textContent = data.title || '🏁 竞速完成';
    const stats = this.el('race-result-stats');
    if (stats) stats.innerHTML = (data.stats || []).map(([k, v]) =>
      `<div><span>${k}</span><b>${v}</b></div>`).join('');
    const board = this.el('race-result-board');
    if (board) {
      const rows = data.board || [], hist = data.history || [];
      board.classList.toggle('hidden', !rows.length && !hist.length);
      let html = rows.map((row, i) =>
        `<div class="rb-row${row.self ? ' self' : ''}"><span>${i + 1}. ${row.name}</span><b>${RaceHUD.formatTime(row.time)}</b></div>`).join('');
      if (hist.length) {
        html += `<div class="rb-title">个人最佳成绩</div>` + hist.map((h, i) =>
          `<div class="rb-row"><span>${i + 1}. ${RaceHUD.formatTime(h.time)} · 第 ${h.rank || '-'} 名</span><b>漂移 ${Math.round(h.drift || 0)}</b></div>`).join('');
      }
      board.innerHTML = html;
    }
  }
}

function clamp01(v) { return Math.max(0, Math.min(1, v)); }
