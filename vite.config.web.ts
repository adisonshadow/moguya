/**
 * 本地 Web 模式（无 Electron）。
 *   pnpm dev:web   开发：Vite + 同进程挂载 /api/*（数据写入 .moguya-data/）
 *   pnpm build:web 构建静态前端到 dist-web/
 *   pnpm start:web 生产：Node 静态服务器 + /api/*（server/index.mjs）
 */
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { localWebApiPlugin } from './server/vitePlugin.mjs';

const packageVersion = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf-8'),
).version;

export default defineConfig({
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(packageVersion),
  },
  optimizeDeps: {
    // 默认会把项目根下所有 *.html 都当作扫描入口；这里的 dist/ 是 Electron 构建产物，
    // 可能含旧 bundle 的依赖（如 acorn），不应参与 Web 开发预构建。
    entries: ['index.html'],
  },
  server: {
    port: 5174,
    host: '127.0.0.1',
    strictPort: true,
    watch: {
      // 避免开发时写文件产生的临时目录/构建产物触发 Windows 文件锁（EBUSY）导致 Vite 退出
      ignored: [
        '**/.moguya-data/**',
        '**/dist/**',
        '**/dist-web/**',
        '**/dist-electron/**',
        '**/*.tmpdir/**',
        '**/*.tmp',
      ],
    },
  },
  preview: {
    port: 4173,
    host: '127.0.0.1',
    strictPort: true,
  },
  resolve: {
    alias: {
      '@': path.join(__dirname, 'src'),
    },
  },
  plugins: [react(), localWebApiPlugin()],
  build: {
    outDir: 'dist-web',
    emptyOutDir: true,
  },
});
