import assert from 'node:assert/strict';
import { isStandalonePwa, measureVisibleViewport } from '../src/viewport-metrics.js';

function makeEnv({ innerW, innerH, screenW, screenH, standalone = false, vv = null }) {
  const win = {
    innerWidth: innerW,
    innerHeight: innerH,
    visualViewport: vv,
    matchMedia: (q) => ({ matches: standalone && /standalone|fullscreen|minimal-ui/.test(q) })
  };
  const doc = { documentElement: { clientWidth: innerW, clientHeight: innerH } };
  return { win, doc, screenObj: { width: screenW, height: screenH }, nav: { standalone: false } };
}

// 1. 普通浏览器标签页：绝不用 screen 尺寸放大画布
let e = makeEnv({ innerW: 915, innerH: 360, screenW: 915, screenH: 412 });
assert.equal(isStandalonePwa(e.win, e.nav), false);
assert.deepEqual(measureVisibleViewport(e), { w: 915, h: 360 });

// 2. PWA 横屏冷启动：布局视口少算底部系统栏，按屏幕尺寸兜底
e = makeEnv({ innerW: 915, innerH: 360, screenW: 915, screenH: 412, standalone: true });
assert.equal(isStandalonePwa(e.win, e.nav), true);
assert.deepEqual(measureVisibleViewport(e), { w: 915, h: 412 });

// 3. PWA 竖屏：不放大也不缩小
e = makeEnv({ innerW: 412, innerH: 915, screenW: 412, screenH: 915, standalone: true });
assert.deepEqual(measureVisibleViewport(e), { w: 412, h: 915 });

// 4. 横 → 竖 → 横来回旋转：尺寸不粘滞（测量不读 #app.clientWidth/Height）
let cur = makeEnv({ innerW: 915, innerH: 360, screenW: 915, screenH: 412, standalone: true });
assert.deepEqual(measureVisibleViewport(cur), { w: 915, h: 412 });
cur = makeEnv({ innerW: 412, innerH: 915, screenW: 412, screenH: 915, standalone: true });
assert.deepEqual(measureVisibleViewport(cur), { w: 412, h: 915 });
cur = makeEnv({ innerW: 915, innerH: 360, screenW: 915, screenH: 412, standalone: true });
assert.deepEqual(measureVisibleViewport(cur), { w: 915, h: 412 });

// 5. visualViewport 偏移（浏览器工具条/安全区）：取实际可见表面
e = makeEnv({ innerW: 915, innerH: 360, screenW: 915, screenH: 412, standalone: true,
  vv: { width: 915, height: 380, offsetLeft: 0, offsetTop: 32 } });
assert.deepEqual(measureVisibleViewport(e), { w: 915, h: 412 });

// 6. 异常值保护
e = makeEnv({ innerW: 0, innerH: 0, screenW: 0, screenH: 0, standalone: true });
assert.deepEqual(measureVisibleViewport(e), { w: 1, h: 1 });

console.log('viewport tests OK · 6 组 PWA/旋转/标签页场景');
