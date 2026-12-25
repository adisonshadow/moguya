/** 解析项目/插件/本地 Web 数据目录（支持环境变量覆盖，便于测试与部署）。 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SERVER_DIR, '..');

export function resolveServerPaths({ rootDir = DEFAULT_ROOT, env = process.env } = {}) {
  const root = path.resolve(rootDir);
  const dataDir = path.resolve(env.MOGUYA_DATA_DIR || path.join(root, '.moguya-data'));
  const pluginsRoot = path.resolve(env.MOGUYA_PLUGINS_DIR || path.join(root, 'plugins'));
  const webDistDir = path.resolve(env.MOGUYA_WEB_DIST || path.join(root, 'dist-web'));
  return { root, dataDir, pluginsRoot, webDistDir };
}

export { DEFAULT_ROOT };
