/**
 * 设备档位检测：iPhone / iPad Safari 单标签 WebGL 内存有限，
 * 用轻量档位避免显存超限被 iOS 回收导致「玩着玩着页面刷新」。
 */
const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
const touch = typeof navigator !== 'undefined' ? navigator.maxTouchPoints || 0 : 0;
const minScreen = typeof screen !== 'undefined' ? Math.min(screen.width, screen.height) : 9999;

export const IS_PHONE = /iPhone|iPod|Android/i.test(ua) || (touch > 1 && minScreen < 520);
export const IS_MOBILE = IS_PHONE || /iPad|Tablet/i.test(ua) || (touch > 1 && minScreen < 900);
export const QUALITY = IS_PHONE ? 'low' : IS_MOBILE ? 'medium' : 'high';

/** 各档位渲染预算 */
export const QUALITY_PRESET = QUALITY === 'low'
  ? { gridSeg: 256, trees: 3200, rocks: 160, clouds: 50, shadow: 512, maxDpr: 1.0, aniso: 2, precip: 1200, snow: 800 }
  : QUALITY === 'medium'
    ? { gridSeg: 320, trees: 6000, rocks: 300, clouds: 80, shadow: 768, maxDpr: 1.25, aniso: 4, precip: 1800, snow: 1200 }
    : { gridSeg: 384, trees: 10000, rocks: 480, clouds: 110, shadow: 1024, maxDpr: 1.5, aniso: 8, precip: 2600, snow: 1800 };

export const QUALITY_LABEL = QUALITY === 'low' ? '流畅（手机）' : QUALITY === 'medium' ? '均衡（平板）' : '高清（桌面）';

/** 手动画质档位：auto 表示按设备自动检测，其余覆盖渲染预算 */
export const QUALITY_TIERS = {
  low:    { gridSeg: 256, trees: 3200,  rocks: 160, clouds: 50,  shadow: 512,  maxDpr: 1.0,  aniso: 2, precip: 1200, snow: 800,  label: '流畅' },
  medium: { gridSeg: 320, trees: 6000,  rocks: 300, clouds: 80,  shadow: 768,  maxDpr: 1.25, aniso: 4, precip: 1800, snow: 1200, label: '均衡' },
  high:   { gridSeg: 384, trees: 10000, rocks: 480, clouds: 110, shadow: 1024, maxDpr: 1.5,  aniso: 8, precip: 2600, snow: 1800, label: '高清' }
};

export function applyQualityTier(tier) {
  const key = tier === 'auto' ? QUALITY : (QUALITY_TIERS[tier] ? tier : QUALITY);
  Object.assign(QUALITY_PRESET, QUALITY_TIERS[key]);
  return key;
}
