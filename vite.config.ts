/**
 * 蘑菇鸭 - 主构建配置（Electron + React + Vite）
 * 三入口结构（main / preload / renderer）。
 * 图像 AI 操作已迁移到 plugins/（ComfyUI / 大模型 API）；本地 Web 模式见 vite.config.web.ts。
 */
import { rmSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import electron from 'vite-plugin-electron/simple';

const packageVersion = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf-8'),
).version;

export default defineConfig(({ command }) => {
  try {
    rmSync('dist-electron', { recursive: true, force: true });
  } catch {
    /* 目录可能被占用，忽略 */
  }

  const isBuild = command === 'build';
  const sourcemap = !isBuild;

  return {
    base: './',
    define: {
      __APP_VERSION__: JSON.stringify(packageVersion),
    },
    server: {
      port: 5174,
      host: '127.0.0.1',
    },
    resolve: {
      alias: {
        '@': path.join(__dirname, 'src'),
      },
    },
    plugins: [
      react(),
      electron({
        main: {
          entry: 'electron/main/index.ts',
          onstart(args) {
            args.startup();
          },
          vite: {
            build: {
              sourcemap,
              minify: isBuild,
              outDir: 'dist-electron/main',
              rollupOptions: {
                external: [
                  'electron',
                  'better-sqlite3',
                  'ws',
                  'bufferutil',
                  'utf-8-validate',
                  'node:fs',
                  'node:path',
                  'node:url',
                  'node:http',
                  'node:https',
                  'node:fs/promises',
                  'node:stream',
                  'node:os',
                  'node:child_process',
                  'node:crypto',
                  'sharp',
                  'font-list',
                ],
              },
            },
          },
        },
        preload: {
          input: 'electron/preload/index.ts',
          vite: {
            build: {
              sourcemap: sourcemap ? 'inline' : undefined,
              minify: isBuild,
              outDir: 'dist-electron/preload',
              rollupOptions: {
                output: {
                  format: 'cjs',
                  entryFileNames: 'index.cjs',
                },
              },
            },
          },
        },
        renderer: {},
      }),
    ],
    clearScreen: false,
  };
});
