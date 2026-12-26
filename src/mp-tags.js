import * as THREE from 'three';

const CW = 512, CH = 96;

/** 用 Canvas 生成清晰圆角悬浮标签纹理，按文案与配色缓存复用 */
function makeLabelTexture(text, accent, bg) {
  const canvas = document.createElement('canvas');
  canvas.width = CW;
  canvas.height = CH;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, CW, CH);

  const r = 22;
  ctx.beginPath();
  ctx.moveTo(r + 4, 8);
  ctx.lineTo(CW - r - 4, 8);
  ctx.quadraticCurveTo(CW - 4, 8, CW - 4, r + 8);
  ctx.lineTo(CW - 4, CH - r - 8);
  ctx.quadraticCurveTo(CW - 4, CH - 8, CW - r - 4, CH - 8);
  ctx.lineTo(r + 4, CH - 8);
  ctx.quadraticCurveTo(4, CH - 8, 4, CH - r - 8);
  ctx.lineTo(4, r + 8);
  ctx.quadraticCurveTo(4, 8, r + 4, 8);
  ctx.closePath();
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = accent;
  ctx.stroke();

  // 左侧阵营色条
  ctx.fillStyle = accent;
  ctx.fillRect(18, 22, 8, CH - 44);

  ctx.font = '600 38px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f2f8ff';
  ctx.textAlign = 'left';
  ctx.fillText(text, 40, CH / 2 + 2, CW - 60);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  return tex;
}

/** 联机悬浮识别标签层：只在联机时启用，单机不创建任何标签对象 */
export class MpTagLayer {
  constructor(scene) {
    this.root = new THREE.Group();
    this.root.name = 'mp-tags';
    scene.add(this.root);
    this.cache = new Map();
    this.items = [];
    this._v = new THREE.Vector3();
    this._candidates = [];
  }

  _texture(text, accent, bg) {
    const key = `${text}|${accent}|${bg}`;
    let tex = this.cache.get(key);
    if (!tex) {
      tex = makeLabelTexture(text, accent, bg);
      this.cache.set(key, tex);
    }
    return tex;
  }

  _item(i) {
    if (!this.items[i]) {
      const mat = new THREE.SpriteMaterial({
        transparent: true, depthTest: false, depthWrite: false, opacity: 0.95
      });
      const sprite = new THREE.Sprite(mat);
      sprite.renderOrder = 999;
      this.root.add(sprite);
      this.items[i] = { sprite, key: '' };
    }
    return this.items[i];
  }

  /** 收集一个标签候选；由 update 按距离统一裁剪与摆放 */
  add(obj, text, accent, height, bg = 'rgba(6, 20, 34, 0.80)', priority = 0) {
    if (!obj || !obj.visible) return;
    const p = this._v.setFromMatrixPosition(obj.matrixWorld);
    const dist = this._camPos.distanceTo(p);
    if (dist > 1800) return;
    this._candidates.push({ obj, text, accent, height, bg, dist, priority });
  }

  /** 每帧刷新：玩家战机优先，其余按距离取最近若干个，避免满屏标签 */
  update(camera, entries) {
    camera.updateMatrixWorld();
    this._camPos = camera.position;
    this._candidates.length = 0;

    for (const e of entries) {
      if (e.obj) e.obj.updateMatrixWorld();
      this.add(e.obj, e.text, e.accent, e.height, e.bg, e.priority || 0);
    }

    this._candidates.sort((a, b) => (b.priority - a.priority) || (a.dist - b.dist));
    const max = Math.min(16, this._candidates.length);
    const aspect = CH / CW;
    for (let i = 0; i < max; i++) {
      const c = this._candidates[i];
      const it = this._item(i);
      const key = `${c.text}|${c.accent}|${c.bg}`;
      if (it.key !== key) {
        it.sprite.material.map = this._texture(c.text, c.accent, c.bg);
        it.sprite.material.needsUpdate = true;
        it.key = key;
      }
      const p = this._v.setFromMatrixPosition(c.obj.matrixWorld);
      it.sprite.position.set(p.x, p.y + c.height, p.z);
      const scale = Math.max(16, Math.min(110, c.dist * 0.055));
      it.sprite.scale.set(scale, scale * aspect, 1);
      it.sprite.visible = true;
    }
    for (let i = max; i < this.items.length; i++) this.items[i].sprite.visible = false;
  }

  clear() {
    for (const it of this.items) {
      this.root.remove(it.sprite);
      it.sprite.material.dispose();
    }
    this.items.length = 0;
    this._candidates.length = 0;
  }
}
