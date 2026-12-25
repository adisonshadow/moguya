/**
 * 宿主版本信息与插件版本兼容判断（不引入 semver 依赖）。
 * 支持常见范围：`>=0.1.0 <0.2.0`、`^0.1.0`、`~0.1.0`、`0.1.x`、`*`，可用 `||` 连接备选范围。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function readPackageVersion() {
  const fromEnv = typeof process.env.MOGUYA_APP_VERSION === 'string' ? process.env.MOGUYA_APP_VERSION.trim() : '';
  if (fromEnv) return fromEnv;
  // 模块在 server/ 下直接运行（`pnpm start:web` / tests）时 ../package.json 是项目根；
  // 被 Vite 打包进 dist-electron/main/index.js（开发态或 app.asar）后，../../package.json 才是项目根。
  const candidates = [];
  for (const rel of ['../package.json', '../../package.json', '../../../package.json']) {
    try {
      candidates.push(new URL(rel, import.meta.url));
    } catch {
      /* ignore */
    }
  }
  if (typeof process.cwd === 'function') {
    candidates.push(pathToFileURL(path.join(process.cwd(), 'package.json')));
  }
  if (typeof process.resourcesPath === 'string') {
    candidates.push(
      pathToFileURL(path.join(process.resourcesPath, 'app.asar', 'package.json')),
    );
  }
  for (const candidate of candidates) {
    try {
      const pkg = JSON.parse(fs.readFileSync(candidate, 'utf-8'));
      if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
    } catch {
      /* try next */
    }
  }
  return '0.0.0';
}

export const APP_VERSION = readPackageVersion();
/** 插件宿主 API 版本；manifest.engines.pluginApi 必须与之相等（若声明） */
export const PLUGIN_API_VERSION = 1;

export function parseVersion(input) {
  const m = /^\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?\s*$/.exec(String(input ?? ''));
  if (!m) return null;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

export function compareVersions(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va || !vb) return NaN;
  for (let i = 0; i < 3; i += 1) {
    if (va[i] !== vb[i]) return va[i] > vb[i] ? 1 : -1;
  }
  return 0;
}

function expandRangePart(part) {
  const raw = part.trim();
  if (!raw || raw === '*') return ['>=0.0.0'];
  const tokens = raw.split(/\s+/);
  const out = [];
  for (const token of tokens) {
    if (token.startsWith('^')) {
      const v = parseVersion(token.slice(1));
      if (!v) return null;
      out.push(`>=${v[0]}.${v[1]}.${v[2]}`);
      if (v[0] > 0) out.push(`<${v[0] + 1}.0.0`);
      else out.push(`<0.${v[1] + 1}.0`);
      continue;
    }
    if (token.startsWith('~')) {
      const v = parseVersion(token.slice(1));
      if (!v) return null;
      out.push(`>=${v[0]}.${v[1]}.${v[2]}`);
      out.push(`<${v[0]}.${v[1] + 1}.0`);
      continue;
    }
    out.push(token);
  }
  return out;
}

function satisfiesComparator(version, token) {
  const m = /^(>=|<=|>|<|=)?\s*v?([0-9xX]+(?:\.[0-9xX]+){0,2})$/.exec(token);
  if (!m) return false;
  const op = m[1] || '=';
  const nums = m[2].split('.').map((piece) =>
    /^[xX]$/.test(piece) ? '*' : Number(piece),
  );
  if (nums.some((n) => n !== '*' && !Number.isFinite(n))) return false;
  while (nums.length < 3) nums.push(0);
  const v = parseVersion(version);
  if (!v) return false;
  if (op === '=') {
    return nums.every((n, i) => n === '*' || n === v[i]);
  }
  // 通配符仅针对等号有意义；比较时把 * 视作 0
  const target = nums.map((n) => (n === '*' ? 0 : n));
  const cmp = v[0] - target[0] || v[1] - target[1] || v[2] - target[2];
  if (op === '>=') return cmp >= 0;
  if (op === '<=') return cmp <= 0;
  if (op === '>') return cmp > 0;
  if (op === '<') return cmp < 0;
  return false;
}

/** 判断版本是否满足范围。解析失败返回 false（不兼容，避免误放行）。 */
export function satisfiesVersionRange(version, range) {
  if (!parseVersion(version)) return false;
  const rawRange = String(range ?? '*').trim() || '*';
  const alternatives = rawRange.split('||');
  for (const alt of alternatives) {
    const expanded = expandRangePart(alt);
    if (!expanded) continue;
    if (expanded.every((token) => satisfiesComparator(version, token))) return true;
  }
  return false;
}

/**
 * 计算 manifest 与宿主版本的兼容性。
 * @param {{engines?: {app?: string, pluginApi?: number}}} manifest
 * @param {string} [appVersion]
 */
export function checkPluginCompatibility(manifest, appVersion = APP_VERSION) {
  const engines = manifest?.engines && typeof manifest.engines === 'object' ? manifest.engines : {};
  const range = typeof engines.app === 'string' && engines.app.trim() ? engines.app.trim() : '*';
  const versionSupported = satisfiesVersionRange(appVersion, range);
  const declaredApi = engines.pluginApi;
  const hasApi = declaredApi !== undefined && declaredApi !== null;
  const apiVersion = hasApi ? Number(declaredApi) : undefined;
  const pluginApiSupported = !hasApi || apiVersion === PLUGIN_API_VERSION;
  let reason = '';
  if (!versionSupported) {
    reason = `需要宿主版本 ${range}，当前为 ${appVersion}`;
  } else if (!pluginApiSupported) {
    reason = `需要插件 API v${String(declaredApi)}，当前宿主为 v${PLUGIN_API_VERSION}`;
  }
  return {
    range,
    supported: versionSupported && pluginApiSupported,
    currentAppVersion: appVersion,
    ...(hasApi && Number.isFinite(apiVersion) ? { pluginApiVersion: apiVersion } : {}),
    ...(hasApi ? { pluginApiSupported } : {}),
    ...(reason ? { reason } : {}),
  };
}
