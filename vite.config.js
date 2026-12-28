import { defineConfig } from 'vite';

/** 构建时间戳（北京时间 UTC+8），写入首页底部供核对线上版本 */
function buildTimestamp() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC+8`;
}

/** 构建号（北京时间 UTC+8），与联机协议版本共同校验两端一致性 */
function buildId() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

const online = process.env.VITE_BUILD_CHANNEL === 'online';

export default defineConfig({
  base: './',
  plugins: [{
    name: 'inject-build-time',
    transformIndexHtml(html) {
      return html
        .replace(
          /(<div class="build-tag"><i class="status-dot"><\/i>)[^<]*(<\/div>)/,
          `$1${online ? '线上版本 · 正式部署' : 'LOCAL BUILD · 本地测试'}$2`
        )
        .replace(
          /(<span id="build-time" class="build-time">)[^<]*(<\/span>)/,
          `$1 · 构建 ${buildTimestamp()}$2`
        )
        .replace(
          /XiaoMao Airport · (?:仅本地个人测试|正式版) ·/,
          `XiaoMao Airport · ${online ? '正式版' : '仅本地个人测试'} ·`
        );
    }
  }],
  server: {
    host: '127.0.0.1',
    port: 5173
  },
  build: {
    target: 'es2022',
    assetsInlineLimit: 0
  },
  // 开发模式保留调试探针（window.__flightDebug 等），生产构建自动剔除
  // 构建号同时注入联机协议校验，避免协议变更但忘记升版本号导致旧客户端静默错乱
  define: {
    __DEV_DEBUG__: JSON.stringify(process.env.NODE_ENV !== 'production'),
    __BUILD_ID__: JSON.stringify(buildId())
  }
});
