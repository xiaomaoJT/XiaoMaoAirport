import assert from 'node:assert/strict';
import { GyroController } from '../src/gyro.js';

function setup({ secure = true, protocol = 'https:', permission = 'absent', rejectError = null, response = 'granted', winOrientation = 0, screenAngle = 0, ua = 'NodeTest' } = {}) {
  const listeners = new Map();
  globalThis.window = {
    isSecureContext: secure,
    matchMedia: () => ({ matches: false }),
    navigator: { userAgent: ua, maxTouchPoints: 0 },
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    orientation: winOrientation === null ? undefined : winOrientation
  };
  globalThis.location = { protocol };
  globalThis.screen = { orientation: { angle: screenAngle } };
  globalThis.DeviceOrientationEvent = class DeviceOrientationEvent {};
  window.DeviceOrientationEvent = globalThis.DeviceOrientationEvent;
  if (permission === 'present') {
    globalThis.DeviceOrientationEvent.requestPermission = async () => {
      if (rejectError) throw rejectError;
      return response;
    };
  }
  return { listeners, cleanup: () => { delete globalThis.window; delete globalThis.location; delete globalThis.DeviceOrientationEvent; } };
}

// 1. HTTPS 下安卓/桌面：直接监听，提示如实反映 HTTPS 状态
{
  const { listeners, cleanup } = setup({ secure: true, permission: 'absent' });
  const g = new GyroController();
  assert.equal(g.hint().includes('安全连接 ✓'), true);
  assert.equal(g.hint().includes('请用 https 打开'), false);
  assert.equal(await g.enable(), true);
  assert.equal(g.active, true);
  assert.equal(listeners.has('deviceorientation'), true);
  listeners.get('deviceorientation')({ beta: 20, gamma: 0 });
  assert.equal(g.hasData, true);
  listeners.get('deviceorientation')({ beta: 40, gamma: 0 });
  const input = g.getInput();
  assert.ok(Math.abs(input.dy) > 0);
  cleanup();
}

// 2. iOS HTTPS 下缺少 click 手势：明确提示手势，不再误报 HTTPS
{
  const { cleanup } = setup({
    secure: true, permission: 'present',
    rejectError: new Error('Requesting device orientation access requires a user gesture')
  });
  const g = new GyroController();
  assert.equal(await g.enable(), false);
  assert.equal(g.status, 'denied');
  assert.match(g.message, /点击手势/);
  assert.doesNotMatch(g.message, /HTTPS/);
  assert.match(g.hint(), /安全连接 ✓/);
  cleanup();
}

// 3. iOS 缓存拒绝：给出设置/清站点数据路径，不误报 HTTPS
{
  const { cleanup } = setup({ secure: true, permission: 'present', response: 'denied' });
  const g = new GyroController();
  assert.equal(await g.enable(), false);
  assert.match(g.message, /运动与方向/);
  assert.match(g.message, /网站数据/);
  assert.doesNotMatch(g.message, /HTTPS/);
  cleanup();
}

// 4. 非安全上下文：仍准确提示 HTTPS
{
  const { cleanup } = setup({ secure: false, protocol: 'http:' });
  const g = new GyroController();
  assert.equal(await g.enable(), false);
  assert.equal(g.status, 'insecure');
  assert.match(g.message, /HTTPS/);
  cleanup();
}

// 5. HTTPS 但 WebView 判定非安全：区分说明，不笼统说「网址不是 https」
{
  const { cleanup } = setup({ secure: false, protocol: 'https:' });
  const g = new GyroController();
  assert.equal(await g.enable(), false);
  assert.match(g.message, /网址已是 HTTPS/);
  cleanup();
}

// 6. iOS 16.4+ 横屏向左：screen.orientation.angle 与 window.orientation 相反，优先用 window.orientation
{
  const { listeners, cleanup } = setup({ winOrientation: 90, screenAngle: 270, ua: 'iPhone Safari' });
  const g = new GyroController();
  await g.enable();
  listeners.get('deviceorientation')({ beta: 0, gamma: 0 });
  listeners.get('deviceorientation')({ beta: -20, gamma: 0 });
  assert.equal(g.angle, 90);
  assert.ok(g.getInput().dx > 0, '横屏向右倾应向右滚转');
  cleanup();
}

// 7. iOS 16.4+ 横屏向右：window.orientation=-90，向右倾仍应向右滚转
{
  const { listeners, cleanup } = setup({ winOrientation: -90, screenAngle: 90, ua: 'iPhone Safari' });
  const g = new GyroController();
  await g.enable();
  listeners.get('deviceorientation')({ beta: 0, gamma: 0 });
  listeners.get('deviceorientation')({ beta: 20, gamma: 0 });
  assert.equal(g.angle, -90);
  assert.ok(g.getInput().dx > 0, '横屏向右倾应向右滚转');
  cleanup();
}

// 8. iOS 缺失 window.orientation 时，按 iOS 特征翻转 screen.orientation.angle
{
  const { listeners, cleanup } = setup({ winOrientation: null, screenAngle: 270, ua: 'iPhone Safari' });
  const g = new GyroController();
  await g.enable();
  listeners.get('deviceorientation')({ beta: 0, gamma: 0 });
  listeners.get('deviceorientation')({ beta: -20, gamma: 0 });
  assert.equal(g.angle, 90);
  assert.ok(g.getInput().dx > 0);
  cleanup();
}

// 9. 特殊机型左右反向兜底开关
{
  const { listeners, cleanup } = setup({ winOrientation: 90, screenAngle: 270, ua: 'iPhone Safari' });
  const g = new GyroController();
  await g.enable();
  listeners.get('deviceorientation')({ beta: 0, gamma: 0 });
  listeners.get('deviceorientation')({ beta: -20, gamma: 0 });
  assert.ok(g.getInput().dx > 0);
  g.setFlipX(true);
  assert.ok(g.getInput().dx < 0);
  g.setFlipX(false);
  assert.ok(g.getInput().dx > 0);
  cleanup();
}

console.log('gyro tests OK');
