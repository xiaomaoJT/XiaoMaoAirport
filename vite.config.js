import { defineConfig } from 'vite';

/** 构建时间戳（北京时间 UTC+8），写入首页底部供核对线上版本 */
function buildTimestamp() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC+8`;
}

export default defineConfig({
  base: './',
  plugins: [{
    name: 'inject-build-time',
    transformIndexHtml(html) {
      return html.replace(
        /(<span id="build-time" class="build-time">)[^<]*(<\/span>)/,
        `$1 · 构建 ${buildTimestamp()}$2`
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
  define: {
    __DEV_DEBUG__: JSON.stringify(process.env.NODE_ENV !== 'production')
  }
});
