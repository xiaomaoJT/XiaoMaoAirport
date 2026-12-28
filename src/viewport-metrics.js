/**
 * 可见视口测量（纯函数，便于 Node 回归测试）
 *
 * PWA / 桌面快捷网页横屏冷启动时，Android/WebView 的布局视口可能比实际绘制表面
 * 矮一截（少算底部系统栏），而 #app 与画布都按 --full-w/--full-h 铺满；若不校正，
 * 底部会露出背景色块。这里综合布局视口、visualViewport 与独立窗口模式下的屏幕尺寸，
 * 且在普通标签页中绝不用 screen 尺寸放大画布。
 */

export function isStandalonePwa(win = window, nav = navigator) {
  if (!win) return false;
  return Boolean(
    win.matchMedia?.('(display-mode: standalone)')?.matches ||
    win.matchMedia?.('(display-mode: fullscreen)')?.matches ||
    win.matchMedia?.('(display-mode: minimal-ui)')?.matches ||
    nav?.standalone === true
  );
}

export function measureVisibleViewport({
  win = window,
  doc = document,
  screenObj = typeof screen !== 'undefined' ? screen : null,
  nav = typeof navigator !== 'undefined' ? navigator : null
} = {}) {
  const root = doc?.documentElement;
  const vv = win?.visualViewport;
  // 不能读 #app.clientWidth/Height：它受 --full-w/--full-h 影响，会导致旋转后尺寸粘滞在旧值
  const layoutW = Math.max(root?.clientWidth || 0, win?.innerWidth || 0);
  const layoutH = Math.max(root?.clientHeight || 0, win?.innerHeight || 0);
  let w = Math.max(layoutW, vv ? vv.width + Math.max(0, vv.offsetLeft || 0) : 0);
  let h = Math.max(layoutH, vv ? vv.height + Math.max(0, vv.offsetTop || 0) : 0);
  if (isStandalonePwa(win, nav)) {
    const sw = screenObj?.width || 0, sh = screenObj?.height || 0;
    const long = Math.max(sw, sh), short = Math.min(sw, sh);
    const landscape = w >= h;
    const targetW = landscape ? long : short;
    const targetH = landscape ? short : long;
    if (targetW > w && targetW <= w * 1.5) w = targetW;
    if (targetH > h && targetH <= h * 1.5) h = targetH;
  }
  return { w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) };
}
