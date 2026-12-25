/**
 * 加载项目根目录的 .env / .env.local（不覆盖已有环境变量），
 * 让 `pnpm dev:web`（Vite 进程）与 `pnpm start:web` 都能使用相同配置。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_ROOT } from './paths.mjs';

export function loadLocalEnv(rootDir = DEFAULT_ROOT) {
  if (typeof process.loadEnvFile !== 'function') return;
  for (const name of ['.env', '.env.local']) {
    const file = path.join(rootDir, name);
    try {
      if (fs.existsSync(file)) process.loadEnvFile(file);
    } catch (e) {
      console.warn(`[moguya] 读取 ${name} 失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
