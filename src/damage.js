import * as THREE from 'three';
import { createFireMaterial, glowTexture } from './fx.js';

/**
 * 三阶段打击系统（全游戏统一）：
 *   满血  → 第 1 次命中「冒烟」→ 第 2 次命中「着火」→ 第 3 次命中「爆炸击毁」
 *
 * 每个可打击目标（空中航班、自由世界车辆/列车/轮船/行人/地标、敌军飞机/士兵/油桶）
 * 都带 hp / maxHp / stage，由各自的 provider.applyHit() 扣血并更新阶段。
 * 阶段 1/2 的持续特效由 DamageFX 挂在目标 holder 上（随目标移动），爆炸交给爆炸粒子/音效。
 */

export const HIT_STAGES = 3;
export const STAGE_LABELS = { 0: '完好', 1: '冒烟', 2: '着火', 3: '击毁' };

const SMOKE_GEO = new THREE.SphereGeometry(1, 6, 5);
const FLAME_GEO = new THREE.ConeGeometry(0.9, 2.6, 7, 1, true);
FLAME_GEO.translate(0, 1.3, 0); // 底部对齐原点，便于从目标顶部向上窜
const EMBER_GEO = new THREE.IcosahedronGeometry(0.2, 0);

const SMOKE_COLORS = ['#6d7680', '#4a525a', '#8b939b', '#333a41', '#5c666f'];

/** 由血量推导阶段：0 完好 / 1 冒烟 / 2 着火 / 3 击毁 */
export function stageFromHp(hp, maxHp) {
  if (hp <= 0) return 3;
  if (maxHp <= 1 || hp >= maxHp) return 0;
  return hp <= 1 ? 2 : 1;
}

/**
 * 统一扣血入口：所有武器（导弹、机炮、地面枪械/手榴弹/燃烧瓶/近战、僚机）都走这里。
 * provider 实现 applyHit 时返回 { destroyed, stage, hp, maxHp }；否则退化为直接销毁。
 */
export function applyTargetDamage(target, damage = 1, pos = null, source = 'player') {
  if (!target || target.alive === false) return { destroyed: false, stage: 0, hp: 0, maxHp: 0, skipped: true };
  const provider = target.provider;
  if (provider && typeof provider.applyHit === 'function') {
    return provider.applyHit(target, damage, pos, source);
  }
  if (provider && typeof provider.destroy === 'function') {
    provider.destroy(target);
    return { destroyed: true, stage: 3, hp: 0, maxHp: 1 };
  }
  return { destroyed: false, stage: 0, hp: 0, maxHp: 0, skipped: true };
}

export class DamageFX {
  constructor(scene) {
    this.scene = scene;
    this.root = new THREE.Group();
    this.root.name = 'damage-fx';
    scene.add(this.root);
    this.emitters = new Map();
    this.time = 0;
  }

  /**
   * 设置目标受损阶段（0 移除；1 冒烟；2 着火）
   * @param {object|string} target 目标引用（取 id）
   * @param {THREE.Object3D} holder 目标 3D 载体（特效会挂在其局部坐标）
   * @param {number} stage 0/1/2
   * @param {object} opts { y: 特效相对 holder 的高度, scale: 特效整体缩放 }
   */
  setStage(target, holder, stage, opts = {}) {
    const id = target && typeof target === 'object' ? target.id : String(target);
    if (!id || !holder) return;
    let em = this.emitters.get(id);
    if (!stage) {
      if (em) this._remove(id);
      return;
    }
    if (em && em.holder !== holder) {
      this._remove(id);
      em = null;
    }
    if (!em) {
      em = {
        id, holder, stage: 0,
        y: opts.y ?? 2,
        scale: opts.scale ?? 1,
        group: new THREE.Group(),
        puffs: [], flames: [], embers: [], glow: null,
        seed: Math.random() * 10
      };
      em.group.name = `damage-stage-${id}`;
      holder.add(em.group);
      this.emitters.set(id, em);
    }
    if (opts.y !== undefined) em.y = opts.y;
    if (opts.scale !== undefined) em.scale = opts.scale;
    if (em.stage === stage) return;
    em.stage = stage;
    this._build(em, stage);
  }

  _clearGroup(em) {
    for (const child of [...em.group.children]) {
      em.group.remove(child);
      if (child.material) child.material.dispose();
    }
    em.puffs = [];
    em.flames = [];
    em.embers = [];
    em.glow = null;
  }

  _build(em, stage) {
    this._clearGroup(em);
    const s = em.scale;
    const rnd = () => Math.random();
    // 烟团：着火阶段烟更黑、更多、更急
    const puffCount = stage >= 2 ? 9 : 6;
    for (let i = 0; i < puffCount; i++) {
      const color = stage >= 2
        ? (i % 3 === 0 ? '#2a2e33' : '#3a4046')
        : SMOKE_COLORS[i % SMOKE_COLORS.length];
      const mesh = new THREE.Mesh(SMOKE_GEO, new THREE.MeshBasicMaterial({
        color, transparent: true, opacity: 0, depthWrite: false
      }));
      mesh.renderOrder = 3;
      em.group.add(mesh);
      em.puffs.push({
        mesh,
        phase: rnd(),
        rate: (stage >= 2 ? 0.52 : 0.34) + rnd() * 0.16,
        rise: (5.2 + rnd() * 4.2) * s,
        ox: (rnd() - 0.5) * 1.5 * s,
        oz: (rnd() - 0.5) * 1.5 * s,
        size: (0.55 + rnd() * 0.5) * s,
        op: stage >= 2 ? 0.72 : 0.55
      });
    }
    if (stage >= 2) {
      // 火源辉光 + 多层渐变火焰舌（白黄焰心 → 橙焰 → 暗红焰尖）
      const glow = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glowTexture(), color: '#ff9c3c', transparent: true, opacity: 0.7,
        blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
      }));
      glow.position.y = 0.45 * s;
      glow.scale.setScalar(4.6 * s);
      em.group.add(glow);
      em.glow = glow;

      for (let i = 0; i < 9; i++) {
        const isCore = i < 3;
        const mesh = new THREE.Mesh(FLAME_GEO, createFireMaterial(isCore
          ? { hot: '#fff8d4', mid: '#ffd45c', cool: '#ff8a24', opacity: 0.92 }
          : { hot: '#ffe09a', mid: '#ff7c1e', cool: '#b62a0a', opacity: 0.78 }));
        mesh.renderOrder = 4;
        em.group.add(mesh);
        const ang = (i / 9) * Math.PI * 2 + rnd();
        const rad = isCore ? rnd() * 0.35 * s : (0.45 + rnd() * 0.95) * s;
        mesh.position.set(Math.cos(ang) * rad, (i === 0 ? 0.1 : 0.12) * s, Math.sin(ang) * rad);
        em.flames.push({
          mesh,
          phase: rnd() * 6.28,
          scale: (isCore ? 0.95 + rnd() * 0.25 : 0.5 + rnd() * 0.45) * s,
          height: (isCore ? 1.75 + rnd() * 0.4 : 1.0 + rnd() * 0.7) * s,
          lean: (rnd() - 0.5) * 0.28
        });
      }
      // 火星：从火源向外上方飞散
      for (let i = 0; i < 12; i++) {
        const mesh = new THREE.Mesh(EMBER_GEO, new THREE.MeshBasicMaterial({
          color: i % 2 ? '#ffd05a' : '#ff7a2b', transparent: true, opacity: 1,
          blending: THREE.AdditiveBlending, depthWrite: false
        }));
        em.group.add(mesh);
        em.embers.push({
          mesh,
          phase: rnd(),
          rate: 0.55 + rnd() * 0.6,
          ang: rnd() * 6.28,
          rad: (0.6 + rnd() * 1.1) * s,
          rise: (2.2 + rnd() * 2.6) * s,
          size: (0.7 + rnd() * 0.8) * s
        });
      }
    }
  }

  update(dt) {
    if (!this.emitters.size) return;
    this.time += dt;
    const t = this.time;
    for (const em of this.emitters.values()) {
      em.group.position.y = em.y;
      for (const p of em.puffs) {
        const a = ((t * p.rate + p.phase) % 1 + 1) % 1;
        const grow = Math.pow(a, 0.72);
        p.mesh.position.set(
          p.ox * (0.5 + a * 2.4) + Math.sin(t * 1.7 + p.phase * 9) * 0.35 * a,
          p.rise * grow,
          p.oz * (0.5 + a * 2.2) + Math.cos(t * 1.3 + p.phase * 7) * 0.35 * a
        );
        const sc = p.size * (0.4 + grow * 2.0);
        p.mesh.scale.setScalar(sc);
        p.mesh.material.opacity = p.op * Math.sin(Math.PI * Math.min(1, a * 1.04));
      }
      if (em.glow) {
        em.glow.material.opacity = 0.52 + 0.18 * Math.sin(t * 9 + em.seed);
        em.glow.scale.setScalar((4.3 + 0.5 * Math.sin(t * 13 + em.seed)) * em.scale);
      }
      for (const f of em.flames) {
        const flick = 0.72 + 0.28 * Math.sin(t * 15 + f.phase) + 0.14 * Math.sin(t * 33 + f.phase * 2.3);
        const r = f.scale * (0.86 + 0.18 * Math.sin(t * 11 + f.phase));
        f.mesh.scale.set(r, f.height * Math.max(0.35, flick), r);
        f.mesh.rotation.y += dt * 3.8;
        f.mesh.rotation.z = f.lean + Math.sin(t * 8 + f.phase) * 0.14;
        f.mesh.material.uniforms.uTime.value = t + f.phase;
      }
      for (const e of em.embers) {
        const a = ((t * e.rate + e.phase) % 1 + 1) % 1;
        const ang = e.ang + a * 3.6;
        e.mesh.position.set(
          Math.cos(ang) * e.rad * (0.35 + a * 1.1),
          e.rise * a + 0.2,
          Math.sin(ang) * e.rad * (0.35 + a * 1.1)
        );
        e.mesh.scale.setScalar(Math.max(0.01, (1 - a) * e.size));
        e.mesh.material.opacity = 1 - a;
      }
    }
  }

  _remove(id) {
    const em = this.emitters.get(id);
    if (!em) return;
    this._clearGroup(em);
    em.holder?.remove(em.group);
    this.emitters.delete(id);
  }

  remove(target) {
    const id = target && typeof target === 'object' ? target.id : String(target);
    this._remove(id);
  }

  clear() {
    for (const id of [...this.emitters.keys()]) this._remove(id);
  }

  /** 调试：当前挂着持续特效的目标 */
  debug() {
    return [...this.emitters.values()].map(em => ({
      id: em.id, stage: em.stage,
      puffs: em.puffs.length, flames: em.flames.length, embers: em.embers.length,
      attached: !!em.holder?.children?.includes(em.group),
      y: em.y
    }));
  }

  dispose() {
    this.clear();
    this.scene.remove(this.root);
  }
}
