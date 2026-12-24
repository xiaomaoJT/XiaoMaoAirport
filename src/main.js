import * as THREE from 'three';
import { PLANES, MODES, MISSIONS, AIRPORTS } from './config.js';
import { World, worldTerrainHeight } from './world.js';
import { createAircraft, updateAircraftVisuals } from './aircraft.js';
import { createFlightState, stepFlight, getHeadingDeg, toKnots } from './physics.js';
import { Cockpit } from './cockpit.js';
import { VoiceGuide } from './voice.js';
import { Hangar } from './hangar.js';

const SAVE_KEY = 'xiaomao-airport-save-v2';
const loadSave = () => {
  try { return JSON.parse(localStorage.getItem(SAVE_KEY)) || {}; } catch (_) { return {}; }
};
const save = (data) => { try { localStorage.setItem(SAVE_KEY, JSON.stringify(data)); } catch (_) {} };

const app = document.getElementById('app');
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
app.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.6, 26000);
const world = new World(scene, renderer);
const voice = new VoiceGuide();
const hangar = new Hangar(document.getElementById('hangar-canvas'));

const store = Object.assign({
  stars: 0,
  mode: 'L1',
  plane: PLANES[0].id,
  mission: MISSIONS[0].id,
  restMinutes: 15,
  volume: 0.8
}, loadSave());
voice.volume = store.volume;

let flight = null;
let aircraft = null;
let cockpit = null;
let phase = 'menu';
let missionState = null;
let flightElapsed = 0;
let accumulator = 0;
let lastTime = performance.now();
let camPos = new THREE.Vector3(0, 40, 140);
let camLook = new THREE.Vector3(0, 5, 0);
let camOverride = null;   // 自由相机调试机位
let camMode = 'chase';

const el = (id) => document.getElementById(id);
const show = (id, visible) => el(id).classList.toggle('hidden', !visible);

function setLoading(pct, text) {
  el('loading-bar').style.width = `${pct}%`;
  if (text) el('loading-text').textContent = text;
}

function showAlert(text, ms = 2500) {
  const b = el('alert-banner');
  b.textContent = text;
  b.classList.remove('hidden');
  clearTimeout(showAlert._t);
  showAlert._t = setTimeout(() => b.classList.add('hidden'), ms);
}

function setPhaseBanner(text) { el('phase-banner').textContent = text; }

/* ---------- 菜单 ---------- */
function renderMenu() {
  const pl = el('plane-list');
  pl.innerHTML = '';
  for (const p of PLANES) {
    const b = document.createElement('button');
    b.className = 'pick-card plane-card' + (store.plane === p.id ? ' active' : '');
    b.dataset.plane = p.id;
    b.innerHTML = `<span class="title">${p.name}</span><span class="sub">${p.sub}</span><span class="tag">${p.tag}</span>`;
    b.onclick = () => {
      store.plane = p.id;
      save(store);
      renderMenu();
      updateSpecs(p);
      hangar.showModel(p.model, p);
    };
    pl.appendChild(b);
  }

  const ml = el('mission-list');
  ml.innerHTML = '';
  for (const m of MISSIONS) {
    const locked = store.stars < m.unlockStars;
    const b = document.createElement('button');
    b.className = 'pick-card' + (store.mission === m.id ? ' active' : '') + (locked ? ' locked' : '');
    b.innerHTML = `<span class="title">${m.icon} ${m.name}</span><span class="sub">${locked ? `需要 ${m.unlockStars} 颗星解锁` : m.sub}</span>`;
    b.onclick = () => {
      if (locked) { showAlert(`完成更多任务，攒够 ${m.unlockStars} 颗星就能解锁啦`); return; }
      store.mission = m.id;
      save(store);
      renderMenu();
    };
    ml.appendChild(b);
  }

  const modes = el('mode-list');
  modes.innerHTML = '';
  for (const key of ['L1', 'L2', 'L3']) {
    const m = MODES[key];
    const locked = store.stars < m.unlockStars;
    const b = document.createElement('button');
    b.className = 'mode-btn' + (store.mode === key ? ' active' : '') + (locked ? ' locked' : '');
    b.textContent = locked ? `${m.name}（${m.unlockStars}星解锁）` : m.name;
    b.onclick = () => {
      if (locked) { showAlert(`完成 ${m.unlockStars} 颗星任务即可解锁 ${m.name}`); return; }
      store.mode = key;
      save(store);
      renderMenu();
    };
    modes.appendChild(b);
  }
  el('menu-stars').textContent = store.stars;
}

function updateSpecs(p) {
  el('spec-span').textContent = `${p.wingspan} m`;
  el('spec-len').textContent = `${p.length} m`;
  el('spec-cruise').textContent = `${Math.round(p.vCruise * 1.94384)} kt`;
  el('spec-vr').textContent = `${Math.round(p.vRotate * 1.94384)} kt`;
}

/* ---------- 任务与阶段 ---------- */
function startMission() {
  const planeConfig = PLANES.find(p => p.id === store.plane) || PLANES[0];
  const missionConfig = MISSIONS.find(m => m.id === store.mission) || MISSIONS[0];
  const mode = MODES[store.mode] || MODES.L1;
  const home = AIRPORTS[0];

  voice.unlock();
  voice.stop();
  world.clearMarkers();

  el('hud-plane').textContent = planeConfig.name;
  // 起点：跑道起飞端，机头朝跑道方向
  const startZ = home.z + home.runwayLength / 2 - 120;
  flight = createFlightState(planeConfig, { x: home.x, y: home.elevation, z: startZ });
  flight.mode = mode;
  flightElapsed = 0;
  accumulator = 0;

  if (aircraft) scene.remove(aircraft.root);
  aircraft = null;

  missionState = {
    mission: missionConfig,
    mode,
    phase: 'ready',
    rings: [],
    ringIndex: 0,
    delivered: false,
    landedOnce: false,
    touchdownVS: 0,
    autoGearTimer: 0,
    lastGuide: '',
    guideTarget: null,
    assistPhase: null,
    takeoffSpeed: 0,
    maxAlt: 0
  };

  // 按任务布置航标
  const ap = home;
  if (missionConfig.kind === 'free') {
    world.addExplorerRings();
    missionState.rings = [];
  } else if (missionConfig.kind === 'line') {
    missionState.rings = [
      world.addRing(ap.x - 90, 340, ap.z - 700, 'climb'),
      world.addRing(ap.x + 140, 380, ap.z - 1500, 'climb'),
      world.addRing(ap.x + 40, 330, ap.z - 2400, 'turn'),
      world.addRing(ap.x, 210, ap.z - 2760, 'approach'),
      world.addRing(ap.x, 70, ap.z - 1200, 'final')
    ];
  } else if (missionConfig.kind === 'cross') {
    // 跨城转场：飞向蓝湾机场
    const dest = AIRPORTS[1];
    const midX = (ap.x + dest.x) / 2, midZ = (ap.z + dest.z) / 2;
    missionState.rings = [
      world.addRing(ap.x - 60, 380, ap.z - 900, 'climb'),
      world.addRing(midX - 200, 620, midZ, 'climb'),
      world.addRing(midX + 300, 700, midZ - 400, 'turn'),
      world.addRing(dest.x, 420, dest.z + 2200, 'turn'),
      world.addRing(dest.x, 200, dest.z + 900, 'approach'),
      world.addRing(dest.x, 60, dest.z + 300, 'final')
    ];
    missionState.destination = dest;
  } else if (missionConfig.kind === 'rescue') {
    missionState.rings = [
      world.addRing(ap.x - 70, 320, ap.z - 700, 'climb'),
      world.addRing(ap.x + 160, 340, ap.z - 1400, 'turn')
    ];
    world.addDropZone(ap.x + 700, ap.z - 1500);
  } else if (missionConfig.kind === 'fire') {
    missionState.rings = [
      world.addRing(ap.x - 70, 320, ap.z - 700, 'climb'),
      world.addRing(ap.x + 160, 340, ap.z - 1400, 'turn')
    ];
    world.addFireZone(ap.x - 700, ap.z - 1600);
  } else if (missionConfig.kind === 'crosswind') {
    missionState.rings = [
      world.addRing(ap.x, 300, ap.z - 800, 'climb'),
      world.addRing(ap.x + 120, 260, ap.z - 1800, 'turn'),
      world.addRing(ap.x, 190, ap.z - 2700, 'approach'),
      world.addRing(ap.x, 60, ap.z - 1200, 'final')
    ];
  }

  phase = 'flying';
  show('menu', false);
  show('result', false);
  show('hud', true);
  hangar.active = false;
  // 相机直接放到飞机后方，避免开局从远处飞入
  {
    const span = planeConfig.wingspan || 36;
    camPos.set(
      flight.pos.x + Math.sin(flight.yaw) * span * 1.45,
      flight.pos.y + span * 0.42,
      flight.pos.z + Math.cos(flight.yaw) * span * 1.45
    );
    camLook.copy(flight.pos);
    camera.position.copy(camPos);
    camera.lookAt(camLook);
  }
  cockpit = new Cockpit(flight, {
    onTouch: () => voice.unlock(),
    onFlaps: (v) => voice.chime('ok'),
    onGear: (v) => voice.chime('ok'),
    onAssist: (v) => voice.say(v ? '自动辅助已开启，我会帮你对准跑道' : '自动辅助已关闭，全部交给你啦', { force: true })
  });
  cockpit.applyMode(mode);

  setLoading(10, `正在加载 ${planeConfig.name}…`);
  show('loading', true);
  createAircraft(planeConfig).then((ac) => {
    aircraft = ac;
    scene.add(ac.root);
    ac.root.position.copy(flight.pos);
    ac.root.rotation.order = 'YXZ';
    setLoading(100, '起飞！');
    setTimeout(() => show('loading', false), 180);
    const kind = missionConfig.kind;
    const dest = kind === 'cross' ? AIRPORTS[1] : null;
    const opening = kind === 'free'
      ? `XiaoMao Airport 塔台欢迎你，小机长！今天驾驶${planeConfig.name}。这是一片开放的世界，想去哪儿就去哪儿，地图上有很多金色光环可以飞过去！`
      : kind === 'cross'
        ? `XiaoMao Airport 塔台欢迎你，小机长！今天驾驶${planeConfig.name}，我们要去${dest.name}。沿着金色的光环一路飞过去，到那边降落就算完成啦！`
        : mode.id === 'L1'
          ? `XiaoMao Airport 塔台欢迎你，小机长！今天驾驶${planeConfig.name}。自动油门已经设好，轻轻向上拖动侧杆，速度够了就起飞吧！`
          : `XiaoMao Airport 塔台欢迎你，机长！请自己把推力杆推到最大，速度够了再向上拉杆起飞。`;
    voice.say(opening, { force: true });
  }).catch((err) => {
    console.error(err);
    setLoading(100, '模型加载失败');
    showAlert('模型加载失败，请刷新页面重试', 5000);
  });
}

function guideSay(text, force = false) {
  if (!missionState) return;
  if (missionState.lastGuide === text && !force) return;
  missionState.lastGuide = text;
  voice.say(text, { force });
  voice.chime('ok');
}

function currentTargetRing() {
  const ms = missionState;
  if (!ms || ms.ringIndex >= ms.rings.length) return null;
  return ms.rings[ms.ringIndex];
}

function updateMission(dt) {
  const ms = missionState;
  const s = flight;
  if (!ms || !s) return;
  const c = s.config;
  const target = currentTargetRing();
  ms.guideTarget = target ? target.position : null;

  // 航标穿越检测（带飞过容错，避免孩子漏环后卡住）
  if (target) {
    const d = s.pos.distanceTo(target.position);
    const label = target.userData.label;
    const inbound = label === 'approach' || label === 'final';
    const passedZ = inbound ? (s.pos.z > target.position.z + 160) : (s.pos.z < target.position.z - 160);
    if (d < 74 || passedZ) {
      target.userData.passed = true;
      target.visible = false;
      ms.ringIndex++;
      voice.chime('ok');
      const next = currentTargetRing();
      if (next && next.userData.label === 'approach') {
        guideSay('很棒！现在放襟翼、放下起落架，跟着金色的环对准跑道降落', true);
      } else if (next && next.userData.label === 'final') {
        guideSay('保持方向，慢慢降低高度，准备接地！', true);
      } else if (next) {
        guideSay('穿过下一个金色光环，保持平稳飞行！');
      }
    }
  }

  // 跨城转场：接近目的地时播报剩余距离，让孩子知道还有多远
  if (ms.mission.kind === 'cross' && ms.destination && !s.onGround) {
    const d = ms.destination;
    const dist = Math.hypot(s.pos.x - d.x, s.pos.z - d.z);
    const km = (dist / 1000).toFixed(1);
    if (dist < 6000 && dist > 1200) {
      guideSay(`快到${d.name}啦，还剩${km}公里，准备好降落！`);
    }
  }

  // 自由飞行：探索光环
  if (ms.mission.kind === 'free') {
    for (const r of world.explorerRings) {
      if (!r.visible || r.userData.passed) continue;
      if (s.pos.distanceTo(r.position) < 78) {
        r.userData.passed = true;
        r.visible = false;
        ms.explored = (ms.explored || 0) + 1;
        voice.chime('ok');
        guideSay(`发现第 ${ms.explored} 个目的地，真棒！继续往前飞吧`);
      }
    }
    if (ms.phase === 'ready' && s.speed > c.vRotate * 0.5) {
      ms.phase = 'takeoff';
      guideSay('飞机加速啦！速度够了就轻轻向上拉动侧杆', true);
    }
    if (ms.phase === 'takeoff' && !s.onGround) {
      ms.phase = 'climb';
      guideSay('飞起来啦！按一下「起落架」把它收起来，去看看外面的世界！', true);
    }
    if (ms.phase === 'climb' && s.gear > 0.5) {
      ms.autoGearTimer += dt;
      if (ms.mode.id === 'L1' && ms.autoGearTimer > 8) {
        s.gear = 0;
        guideSay('我帮你收好起落架啦，飞机更轻快了', true);
      }
    } else if (ms.phase === 'climb') ms.autoGearTimer = 0;
    if (ms.phase === 'climb' && s.pos.y > 300) {
      ms.phase = 'cruise';
      guideSay('高度刚刚好！看看前方有没有金色的光环，飞过去看看吧', true);
    }
    if (ms.phase === 'cruise') setPhaseBanner('FREE FLIGHT · 自由探索');
    return;
  }

  // 空投 / 灭火任务目标
  if (ms.mission.kind === 'rescue' && !ms.delivered) {
    const dz = world.dropZone?.position;
    if (dz && s.pos.y < 240 && Math.hypot(s.pos.x - dz.x, s.pos.z - dz.z) < 100) {
      ms.delivered = true;
      world.dropZone.visible = false;
      guideSay('物资投送成功！现在跟着光环返航，安全降落吧', true);
      ms.rings.push(world.addRing(AIRPORTS[0].x, 210, AIRPORTS[0].z - 2760, 'approach'));
      ms.rings.push(world.addRing(AIRPORTS[0].x, 70, AIRPORTS[0].z - 1200, 'final'));
    }
  }

  // 阶段推进与语音引导
  if (ms.phase === 'ready') {
    setPhaseBanner('STANDBY · 准备起飞');
    if (s.speed > c.vRotate * 0.5) {
      ms.phase = 'takeoff';
      guideSay('飞机加速啦！速度够了就轻轻向上拉动侧杆', true);
    }
  } else if (ms.phase === 'takeoff') {
    setPhaseBanner('TAKEOFF · 起飞滑跑');
    // L1 容错：速度足够但孩子没拉杆时，自动温和抬轮
    if (ms.mode.id === 'L1' && s.onGround && s.speed > c.vRotate * 1.02) {
      ms.autoGearTimer += dt;
      if (ms.autoGearTimer > 1.6) {
        s.pitch = 0.14;
        guideSay('我帮你轻轻抬起机头，飞起来啦！', true);
      }
    }
    if (!s.onGround) {
      ms.phase = 'climb';
      ms.autoGearTimer = 0;
      guideSay('飞起来啦！按一下「起落架」把它收起来，跟着金色光环爬升', true);
    }
  } else if (ms.phase === 'climb') {
    setPhaseBanner('CLIMB · 爬升');
    if (s.gear > 0.5) {
      ms.autoGearTimer += dt;
      if (ms.mode.id === 'L1' && ms.autoGearTimer > 8) {
        s.gear = 0;
        guideSay('我帮你收好起落架啦，飞机更轻快了', true);
      }
    } else ms.autoGearTimer = 0;
    if (s.pos.y > 300) {
      ms.phase = 'cruise';
      guideSay('高度刚刚好！飞过前面的金色大光环吧', true);
    }
  } else if (ms.phase === 'cruise') {
    setPhaseBanner('CRUISE · 穿越航标');
    const next = currentTargetRing();
    if (next && next.userData.label === 'approach') {
      ms.phase = 'approach';
      if (s.gear < 0.5 || s.flaps < 0.3) {
        guideSay('准备降落：按「襟翼」放到 2 档，再按「起落架」放下轮子', true);
      } else {
        guideSay('很好，襟翼和起落架都准备好了，跟着光环对准跑道', true);
      }
    }
  } else if (ms.phase === 'approach') {
    setPhaseBanner('APPROACH · 对准跑道');
    if (s.gear < 0.5) showAlert('别忘了放下起落架哦', 1600);
    if (s.pos.y < 100 && s.speed < c.vApproach * 1.25) ms.phase = 'landing';
  } else if (ms.phase === 'landing') {
    setPhaseBanner('FLARE · 拉平接地');
  } else if (ms.phase === 'rollout') {
    setPhaseBanner('ROLLOUT · 滑跑减速');
    if (s.speed < 14 || flightElapsed - ms.touchdownTime > 14) {
      finishMission();
    }
  }

  // 失速告警
  if (s.stall && !s.onGround) {
    showAlert('速度太低啦，轻轻压低机头加油门', 1200);
  }
}

function onLanded(result) {
  const ms = missionState;
  if (!ms || ms.phase === 'rollout') return;

  // 跨城转场：只有降落在目的地机场才算完成任务
  if (ms.mission.kind === 'cross' && ms.destination) {
    const d = ms.destination;
    const dist = Math.hypot(flight.pos.x - d.x, flight.pos.z - d.z);
    if (dist > d.runwayLength * 0.9 + 600) {
      // 落错地方了：不算完成，让飞机停住并提示重新出发
      ms.phase = 'rollout';
      ms.touchdownTime = flightElapsed;
      ms.touchdownVS = result.impactVS ?? 0;
      ms.earnedStars = 0;
      ms.wrongLanding = true;
      guideSay(`这里不是${d.name}哦，我们要把飞机开到${d.name}去。等停稳了再重新出发吧！`, true);
      voice.chime('warn');
      return;
    }
  }

  ms.phase = 'rollout';
  ms.touchdownTime = flightElapsed;
  ms.touchdownVS = result.impactVS ?? 0;
  const vs = ms.touchdownVS;
  let stars = 3;
  if (result.hard) stars = 1;
  else if (vs < -3.5) stars = 2;
  ms.earnedStars = stars;
  const detail = result.hard
    ? '落地有点颠，多练一次就会更稳啦！'
    : stars === 3 ? '完美的平稳接地，你真是厉害的小机长！'
      : '安全落地！再试着更轻一点接地吧。';
  guideSay(detail, true);
  voice.chime(result.hard ? 'warn' : 'win');
}

function finishMission() {
  const ms = missionState;
  phase = 'result';
  voice.stop();

  // 跨城转场落错机场：不结算星星，直接引导重新出发
  if (ms.wrongLanding) {
    el('result-title').textContent = '这次降错地方啦';
    el('result-stars').textContent = '☆☆☆';
    el('result-detail').textContent =
      `我们要飞的是${ms.destination.name}。再试一次吧，飞机停稳后点「再来一次」重新出发。`;
    show('result', true);
    renderMenu();
    return;
  }

  let stars = ms.earnedStars || 2;
  if (ms.mission.kind === 'free') stars = Math.max(1, Math.min(3, Math.ceil((ms.explored || 0) / 4)));
  if (ms.mission.kind === 'rescue' && !ms.delivered) stars = 1;
  store.stars = store.stars + stars;
  save(store);
  el('result-title').textContent = stars === 3 ? '太棒了，完美降落！' : '飞行完成！';
  el('result-stars').textContent = '★'.repeat(stars) + '☆'.repeat(3 - stars);
  el('result-detail').textContent = `本次获得 ${stars} 颗星，累计 ${store.stars} 颗星。解锁更多机型和操作档位吧！`;
  show('result', true);
  renderMenu();
}

function backToMenu() {
  phase = 'menu';
  voice.stop();
  show('hud', false);
  show('result', false);
  show('menu', true);
  hangar.active = true;
  hangar.resize();
  renderMenu();
}

/* ---------- 家长锁与休息提醒 ---------- */
let parentQuestion = null;
let gearPressTimer = null;

function openParent() {
  const a = 3 + Math.floor(Math.random() * 8);
  const b = 2 + Math.floor(Math.random() * 9);
  parentQuestion = a + b;
  el('parent-question').textContent = `请回答：${a} + ${b} = ？`;
  el('parent-answer').value = '';
  el('parent-controls').classList.add('hidden');
  el('parent-ok').textContent = '确认';
  show('parent-modal', true);
  setTimeout(() => el('parent-answer').focus(), 100);
}

el('gear-btn').addEventListener('pointerdown', () => {
  gearPressTimer = setTimeout(openParent, 1600);
});
const cancelGear = () => clearTimeout(gearPressTimer);
el('gear-btn').addEventListener('pointerup', cancelGear);
el('gear-btn').addEventListener('pointerleave', cancelGear);
el('gear-btn').addEventListener('pointercancel', cancelGear);

el('parent-ok').onclick = () => {
  if (el('parent-controls').classList.contains('hidden')) {
    if (Number(el('parent-answer').value) === parentQuestion) {
      el('parent-question').textContent = '设置已解锁';
      el('parent-controls').classList.remove('hidden');
      el('setting-mode').value = store.mode;
      el('setting-rest').value = String(store.restMinutes);
      el('setting-volume').value = String(store.volume);
    } else {
      showAlert('答案不对哦，请再试一次');
      el('parent-answer').value = '';
    }
  } else {
    store.mode = el('setting-mode').value;
    store.restMinutes = Number(el('setting-rest').value);
    store.volume = Number(el('setting-volume').value);
    voice.volume = store.volume;
    save(store);
    if (flight && cockpit) {
      flight.mode = MODES[store.mode];
      cockpit.applyMode(flight.mode);
      if (missionState) missionState.mode = flight.mode;
    }
    show('parent-modal', false);
    renderMenu();
  }
};
el('parent-cancel').onclick = () => show('parent-modal', false);
el('parent-reset').onclick = () => {
  store.stars = 0;
  store.mode = 'L1';
  save(store);
  renderMenu();
  showAlert('进度已重置');
};

el('mute-btn').onclick = () => {
  voice.muted = !voice.muted;
  el('mute-btn').style.opacity = voice.muted ? '0.5' : '1';
  if (voice.muted) voice.stop();
};
el('home-btn').onclick = backToMenu;
el('start-btn').onclick = startMission;
el('retry-btn').onclick = startMission;
el('next-btn').onclick = backToMenu;
el('rest-ok').onclick = () => { show('rest-modal', false); flightElapsed = 0; };

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  hangar.resize();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) voice.stop();
});

/* ---------- 相机 ---------- */
function updateCamera(dt) {
  if (!flight) return;
  const s = flight;

  // 自由相机覆盖（调试用）：忽略追尾视角，锁定到指定机位
  if (camOverride) {
    camera.position.set(camOverride.x, camOverride.y, camOverride.z);
    camera.lookAt(camOverride.tx, camOverride.ty, camOverride.tz);
    return;
  }

  // 外部追尾视角：距离按翼展缩放，保证大飞机也能看到全貌
  const span = s.config.wingspan || 36;
  const backDist = (s.onGround ? 1.45 : 1.85) * span;
  const height = (s.onGround ? 0.42 : 0.58) * span;

  // 机头朝 -Z，所以「后方」是 +Z 方向
  // 相机位置直接跟随（避免插值滞后导致飞机飞出画面），只有视线做平滑
  const desired = s.pos.clone().add(new THREE.Vector3(
    Math.sin(s.yaw) * backDist,
    height,
    Math.cos(s.yaw) * backDist
  ));
  camPos.copy(desired);

  // 视线落在飞机前方一点，让飞机在画面下方、跑道在前方
  const lookDist = 1.6 * span;
  const lookAt = s.pos.clone().add(new THREE.Vector3(
    -Math.sin(s.yaw) * lookDist,
    span * 0.16,
    -Math.cos(s.yaw) * lookDist
  ));
  const k = 1 - Math.exp(-dt * 6.0);
  camLook.lerp(lookAt, k);
  camera.position.copy(camPos);
  camera.lookAt(camLook);
}

/* ---------- 主循环 ---------- */
function tick(now) {
  requestAnimationFrame(tick);
  const dt = Math.min((now - lastTime) / 1000, 0.05);
  lastTime = now;

  if (phase === 'flying' && flight) {
    flightElapsed += dt;
    if (store.restMinutes > 0 && flightElapsed > store.restMinutes * 60) {
      phase = 'paused';
      voice.say('小飞机飞了好久啦，休息一下眼睛吧', { force: true });
      show('rest-modal', true);
    }
    accumulator += dt;
    const step = 1 / 120;
    let guard = 0;
    while (accumulator >= step && guard++ < 8) {
      const guide = { phase: missionState?.phase, target: missionState?.guideTarget };
      const res = stepFlight(flight, flight.mode, step, guide);
      if (res.landed) onLanded(res);
      accumulator -= step;
    }
    updateMission(dt);
    if (aircraft) {
      aircraft.root.position.copy(flight.pos);
      aircraft.root.rotation.set(flight.pitch, flight.yaw, flight.roll, 'YXZ');
      updateAircraftVisuals(aircraft, flight, now / 1000);
    }
    cockpit.update();
    updateCamera(dt);
    world.update(dt, flight.pos);
  } else if (aircraft) {
    updateCamera(dt);
    world.update(dt, aircraft.root.position);
  } else {
    // 菜单背景：机场上空缓慢巡航，展示真实世界画面
    const t = now / 1000;
    camera.position.set(120 + Math.sin(t * 0.07) * 130, 78, 1250 + Math.cos(t * 0.05) * 180);
    camera.lookAt(0, 26, 520);
    world.update(dt, camera.position);
  }

  if (hangar.active) hangar.update(dt);
  renderer.render(scene, camera);
}

/* ---------- 启动 ---------- */
async function init() {
  setLoading(15, '正在准备机场…');
  renderMenu();
  const p = PLANES.find(x => x.id === store.plane) || PLANES[0];
  updateSpecs(p);
  hangar.active = true;
  hangar.resize();
  await hangar.showModel(p.model, p);
  setLoading(100, '准备就绪');
  show('loading', false);
  requestAnimationFrame(tick);
}

window.addEventListener('pointerdown', () => voice.unlock(), { once: true });

// 调试探针（本地测试用）——仅在开发模式暴露，生产构建自动剔除
if (__DEV_DEBUG__) {
// 调试探针（本地测试用）
window.__flightState = () => flight;
window.__setFlight = (x, y, z, speed = 120) => {
  if (!flight) return 'no flight';
  flight.pos.set(x, y, z);
  flight.speed = speed;
  flight.onGround = false;
  flight.flightPathAngle = 0;
  flight.pitch = 0;
  flight.vel.set(0, 0, -speed);
  return 'ok';
};
window.__flightDebug = () => flight ? {
  phase: missionState?.phase,
  onGround: flight.onGround,
  speed: +flight.speed.toFixed(1),
  kt: Math.round(flight.speed * 1.94384),
  alt: +flight.pos.y.toFixed(1),
  vs: +flight.verticalSpeed.toFixed(2),
  pitch: +flight.pitch.toFixed(3),
  roll: +flight.roll.toFixed(3),
  alpha: +flight.alpha.toFixed(3),
  gamma: +flight.flightPathAngle.toFixed(3),
  stall: flight.stall,
  stallMargin: +flight.stallMargin.toFixed(2),
  throttle: +flight.throttle.toFixed(2),
  gear: flight.gear,
  flaps: flight.flaps
} : null;

// 调试：渲染统计（draw call / 三角面数，与 GPU 无关，用于评估 iPad 负载）
window.__renderDebug = () => ({
  drawCalls: renderer.info.render.calls,
  triangles: renderer.info.render.triangles,
  geometries: renderer.info.memory.geometries,
  textures: renderer.info.memory.textures,
  programs: renderer.info.programs ? renderer.info.programs.length : 0,
  pixelRatio: renderer.getPixelRatio(),
  size: renderer.getSize(new THREE.Vector2()).toArray()
});

// 调试：按对象统计三角面数，找出画面负载的大头
window.__triDebug = () => {
  const rows = [];
  scene.traverse(o => {
    if (!o.isMesh && !o.isInstancedMesh) return;
    const g = o.geometry;
    if (!g || !g.attributes.position) return;
    const tris = (g.index ? g.index.count : g.attributes.position.count) / 3;
    const count = o.isInstancedMesh ? o.count : 1;
    rows.push({
      name: o.name || g.type,
      geo: g.type,
      inst: count,
      trisEach: Math.round(tris),
      total: Math.round(tris * count)
    });
  });
  rows.sort((a, b) => b.total - a.total);
  return rows.slice(0, 14);
};

// 调试：阴影开关（用于定位地面条纹伪影来源）
window.__setShadow = (on) => {
  renderer.shadowMap.enabled = !!on;
  scene.traverse(o => { if (o.isMesh) o.material.needsUpdate = true; });
  return !!on;
};

// 调试：地面贴图开关
window.__setGroundMap = (on) => {
  if (world.ground && world.ground.material.map) world.ground.material.map = on ? world.ground.userData.map : null;
  if (world.ground) world.ground.material.needsUpdate = true;
  return !!on;
};

// 调试：地形高度采样（检查跑道是否被地形埋没）
window.__terrainDebug = (pts) => pts.map(([x, z]) => ({ x, z, h: +worldTerrainHeight(x, z).toFixed(1) }));

// 调试：自由相机机位（本地测试用）
window.__setCam = (x, y, z, tx = 0, ty = 20, tz = 0) => {
  camOverride = { x, y, z, tx, ty, tz };
  return 'ok';
};
window.__clearCam = () => { camOverride = null; return 'ok'; };

// 调试：世界场景对象统计（本地测试用）
window.__worldDebug = () => {
  const counts = {};
  const im = [];
  scene.traverse(o => {
    if (o.isInstancedMesh) im.push({ geo: o.geometry.type, count: o.count });
    if (o.isMesh || o.isGroup) counts[o.type] = (counts[o.type] || 0) + 1;
  });
  return { counts, instanced: im, children: scene.children.length };
};

// 调试：返回前若干个林子中心（用于快速定位森林区域截图验证）
window.__groveDebug = (n = 10) => (world.groveSeeds || []).slice(0, n).map(g => ({
  x: Math.round(g.x), z: Math.round(g.z), r: Math.round(g.r), fd: +g.fd.toFixed(2)
}));

// 调试：飞机模型实际尺寸与相机距离
window.__modelDebug = () => {
  if (!aircraft) return 'no aircraft';
  const box = new THREE.Box3().setFromObject(aircraft.root);
  const size = box.getSize(new THREE.Vector3());
  return {
    modelSize: { x: +size.x.toFixed(1), y: +size.y.toFixed(1), z: +size.z.toFixed(1) },
    planePos: { x: +flight.pos.x.toFixed(1), y: +flight.pos.y.toFixed(1), z: +flight.pos.z.toFixed(1) },
    camPos: { x: +camera.position.x.toFixed(1), y: +camera.position.y.toFixed(1), z: +camera.position.z.toFixed(1) },
    dist: +camera.position.distanceTo(flight.pos).toFixed(1),
    visible: aircraft.root.visible,
    wingspan: flight.config.wingspan
  };
};
}

init();
