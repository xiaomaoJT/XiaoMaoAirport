import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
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
