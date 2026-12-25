/**
 * 本地显卡 / 显存探测（蘑菇鸭启动时 + 插件安装前）。
 *
 * 设计目标：
 *   - 只做只读探测，不安装驱动、不启动任何服务；任何失败都降级为「未检测到」而不是抛错。
 *   - 首选 `nvidia-smi`（NVIDIA 显卡可获得精确总显存/空闲显存/驱动版本）。
 *   - Windows 无 nvidia-smi 时回退 PowerShell CIM 列出显卡名（AdapterRAM 在 64 位系统上常被截断，
 *     只作为「有显卡但显存未知」，不当作真实显存参与量化匹配）。
 *   - macOS 使用 system_profiler；Linux 仅 nvidia-smi。
 *   - 支持测试/演示用环境变量：
 *       MOGUYA_HARDWARE_MOCK='[{"name":"Mock RTX 4090","vramTotalMb":24576,"vramFreeMb":20000}]'
 *       MOGUYA_HARDWARE_DISABLE=1  → 视为未检测（不触发安装前显存拦截）。
 *
 * 返回的 snapshot 被 /api/hardware、插件安装校验、MCP agent 工具与前端共用。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';

const execFileAsync = promisify(execFile);
export const GIB = 1024 ** 3;
const DEFAULT_CACHE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 4000;
const MOCK_KEYS = ['MOGUYA_HARDWARE_MOCK', 'MOGUYA_HARDWARE_DISABLE'];

let cachedSnapshot = null;
let cachedAt = 0;

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function asFiniteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function mockModeActive() {
  return Boolean(asText(process.env.MOGUYA_HARDWARE_MOCK) || process.env.MOGUYA_HARDWARE_DISABLE === '1');
}

/** 识别厂商标识（仅用于展示/匹配提示，不参与驱动探测）。 */
export function detectVendor(name) {
  const text = String(name || '').toLowerCase();
  if (/nvidia|geforce|quadro|tesla|rtx|gtx/.test(text)) return 'nvidia';
  if (/amd|radeon|firepro/.test(text)) return 'amd';
  if (/intel|arc|iris|uhd/.test(text)) return 'intel';
  if (/apple|m[1-4]\b/.test(text)) return 'apple';
  return 'unknown';
}

export function formatVramGb(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  const gb = n / GIB;
  return gb >= 10 ? `${Math.round(gb)} GB` : `${(Math.round(gb * 10) / 10).toFixed(gb < 10 ? 1 : 0)} GB`;
}

function displayName(gpu) {
  if (!gpu) return '';
  const vram = formatVramGb(gpu.vramTotalBytes);
  return `${gpu.name}${vram ? ` · ${vram} 显存` : '（显存未知）'}`;
}

/** 把任意探测结果归一为对外 snapshot（保证 gpus / primary / warnings 等字段齐全）。 */
export function buildHardwareSnapshot(rawGpus, { source = 'unknown', warnings = [], error = '' } = {}) {
  const gpus = (Array.isArray(rawGpus) ? rawGpus : [])
    .filter((g) => g && typeof g === 'object' && asText(g.name))
    .map((g, index) => {
      const total = asFiniteNumber(g.vramTotalBytes);
      const free = asFiniteNumber(g.vramFreeBytes);
      return {
        index,
        name: asText(g.name),
        vendor: asText(g.vendor) || detectVendor(g.name),
        vramTotalBytes: total !== null && total > 0 ? Math.round(total) : null,
        vramFreeBytes: free !== null && free >= 0 ? Math.round(free) : null,
        driver: asText(g.driver),
        source: asText(g.source) || source,
      };
    });
  const withVram = gpus.filter((g) => g.vramTotalBytes);
  const primary =
    [...(withVram.length ? withVram : gpus)].sort(
      (a, b) => (b.vramTotalBytes || 0) - (a.vramTotalBytes || 0),
    )[0] || null;
  const totalBytes = primary?.vramTotalBytes ?? null;
  const summary = primary
    ? displayName(primary)
    : source === 'disabled'
      ? '显卡检测已禁用'
      : '未检测到本地显卡';
  return {
    ok: true,
    available: gpus.length > 0,
    source,
    gpus,
    primary,
    vramTotalBytes: totalBytes,
    vramFreeBytes: primary?.vramFreeBytes ?? null,
    vramGb: totalBytes ? Math.round((totalBytes / GIB) * 10) / 10 : null,
    systemMemoryBytes: os.totalmem(),
    summary,
    warnings: warnings.filter((w) => typeof w === 'string' && w.trim()),
    ...(error ? { error } : {}),
    checkedAt: Date.now(),
  };
}

/** 解析 `nvidia-smi --query-gpu=name,memory.total,memory.free,driver_version --format=csv,noheader,nounits`。 */
export function parseNvidiaSmiOutput(text) {
  const gpus = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(',').map((p) => p.trim());
    if (parts.length < 4) continue;
    const driver = parts[parts.length - 1];
    const freeMb = Number(parts[parts.length - 2]);
    const totalMb = Number(parts[parts.length - 3]);
    const name = parts
      .slice(0, parts.length - 3)
      .join(', ')
      .replace(/^"|"$/g, '')
      .trim();
    if (!name || !Number.isFinite(totalMb) || totalMb <= 0) continue;
    gpus.push({
      name,
      vendor: detectVendor(name),
      vramTotalBytes: Math.round(totalMb * 1024 * 1024),
      vramFreeBytes: Number.isFinite(freeMb) ? Math.round(Math.max(0, freeMb) * 1024 * 1024) : null,
      driver: driver || '',
      source: 'nvidia-smi',
    });
  }
  return gpus;
}

/** 解析 Windows `Win32_VideoController` 的 PowerShell JSON（显存不可靠，统一留 null）。 */
export function parseWindowsVideoControllers(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text || '').trim());
  } catch {
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
  const ignored = /oray|virtual|remote|parsec|basic display|microsoft basic|id driver|vmware|citrix|hyper-v/i;
  const gpus = [];
  for (const item of list) {
    const name = asText(item?.Name || item?.name);
    if (!name || ignored.test(name)) continue;
    gpus.push({
      name,
      vendor: detectVendor(name),
      vramTotalBytes: null,
      vramFreeBytes: null,
      driver: asText(item?.DriverVersion || item?.driverVersion),
      source: 'windows-cim',
    });
  }
  return gpus;
}

function parseVramText(text) {
  const raw = asText(text);
  if (!raw) return null;
  const m = /([\d.]+)\s*(GB|MB|GiB|MiB)/i.exec(raw);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = m[2].toLowerCase();
  return Math.round(value * (unit === 'gb' || unit === 'gib' ? GIB : 1024 * 1024));
}

/** 解析 macOS `system_profiler SPDisplaysDataType -json`。 */
export function parseSystemProfilerOutput(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text || '').trim());
  } catch {
    return [];
  }
  const entries = Array.isArray(parsed?.SPDisplaysDataType) ? parsed.SPDisplaysDataType : [];
  const gpus = [];
  for (const entry of entries) {
    const name = asText(entry?.sppci_model || entry?._name);
    if (!name) continue;
    const vramText =
      entry?._spdisplays_vram ||
      entry?.spdisplays_vram ||
      entry?._spdisplays_vram_shared ||
      entry?.spdisplays_vram_shared ||
      '';
    gpus.push({
      name,
      vendor: detectVendor(name),
      vramTotalBytes: parseVramText(vramText),
      vramFreeBytes: null,
      driver: '',
      source: 'system_profiler',
    });
  }
  return gpus;
}

async function runProbe(command, args) {
  const { stdout } = await execFileAsync(command, args, {
    timeout: PROBE_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    encoding: 'utf8',
  });
  return stdout;
}

function mockSnapshot() {
  if (process.env.MOGUYA_HARDWARE_DISABLE === '1' && !asText(process.env.MOGUYA_HARDWARE_MOCK)) {
    return buildHardwareSnapshot([], {
      source: 'disabled',
      warnings: ['已通过 MOGUYA_HARDWARE_DISABLE 禁用本地显卡检测。'],
    });
  }
  const raw = asText(process.env.MOGUYA_HARDWARE_MOCK);
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.gpus) ? parsed.gpus : [];
    const gpus = list.map((g) => {
      const totalMb = asFiniteNumber(g?.vramTotalMb ?? g?.memoryTotalMb);
      const totalBytes =
        asFiniteNumber(g?.vramTotalBytes) ??
        (totalMb !== null ? Math.round(totalMb * 1024 * 1024) : null);
      const freeMb = asFiniteNumber(g?.vramFreeMb ?? g?.memoryFreeMb);
      const freeBytes =
        asFiniteNumber(g?.vramFreeBytes) ?? (freeMb !== null ? Math.round(freeMb * 1024 * 1024) : null);
      return {
        name: asText(g?.name) || 'Mock GPU',
        vendor: asText(g?.vendor) || detectVendor(g?.name || ''),
        vramTotalBytes: totalBytes,
        vramFreeBytes: freeBytes,
        driver: asText(g?.driver),
        source: 'mock',
      };
    });
    return buildHardwareSnapshot(gpus, { source: 'mock' });
  } catch (e) {
    return buildHardwareSnapshot([], {
      source: 'mock',
      warnings: [`MOGUYA_HARDWARE_MOCK 不是有效 JSON：${e instanceof Error ? e.message : String(e)}`],
    });
  }
}

/**
 * 立即探测本机显卡（不使用缓存）。任何异常都转换为可读 warnings，不抛出。
 * @returns {Promise<ReturnType<typeof buildHardwareSnapshot>>}
 */
export async function detectHardware({ useMock = true } = {}) {
  if (useMock && mockModeActive()) return mockSnapshot();
  const warnings = [];
  try {
    const stdout = await runProbe('nvidia-smi', [
      '--query-gpu=name,memory.total,memory.free,driver_version',
      '--format=csv,noheader,nounits',
    ]);
    const gpus = parseNvidiaSmiOutput(stdout);
    if (gpus.length) return buildHardwareSnapshot(gpus, { source: 'nvidia-smi', warnings });
  } catch (e) {
    if (e && e.code !== 'ENOENT') {
      const brief = String(e.message || e).split('\n')[0].slice(0, 200);
      warnings.push(`nvidia-smi 探测失败：${brief}`);
    }
  }
  if (process.platform === 'win32') {
    try {
      const stdout = await runProbe('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion | ConvertTo-Json -Compress',
      ]);
      const gpus = parseWindowsVideoControllers(stdout);
      if (gpus.length) {
        warnings.push('已通过 Windows 设备信息识别显卡，但无法读取准确显存；请安装 NVIDIA 驱动后重试以启用显存匹配。');
        return buildHardwareSnapshot(gpus, { source: 'windows-cim', warnings });
      }
    } catch (e) {
      const brief = String(e.message || e).split('\n')[0].slice(0, 200);
      warnings.push(`Windows 显卡信息读取失败：${brief}`);
    }
  } else if (process.platform === 'darwin') {
    try {
      const stdout = await runProbe('system_profiler', ['SPDisplaysDataType', '-json']);
      const gpus = parseSystemProfilerOutput(stdout);
      if (gpus.length) return buildHardwareSnapshot(gpus, { source: 'system_profiler', warnings });
    } catch (e) {
      const brief = String(e.message || e).split('\n')[0].slice(0, 200);
      warnings.push(`system_profiler 探测失败：${brief}`);
    }
  }
  return buildHardwareSnapshot([], { source: 'none', warnings });
}

/** 启动时打印显卡摘要（供 server/index.mjs 等使用）。 */
export function formatHardwareStartupLine(snapshot) {
  if (!snapshot) return '本地显卡：尚未检测';
  if (!snapshot.available) {
    return snapshot.source === 'disabled'
      ? '本地显卡：检测已禁用（MOGUYA_HARDWARE_DISABLE=1）'
      : '本地显卡：未检测到可用显卡（本地 ComfyUI 插件可能需要 NVIDIA 显卡，安装前会给出提示）';
  }
  return `本地显卡：${snapshot.summary}${snapshot.warnings?.length ? `（${snapshot.warnings[0]}）` : ''}`;
}

/**
 * 读取缓存快照（默认 60 秒）。`{ refresh: true }` 强制重新探测。
 * 测试/演示用 mock 环境变量下不缓存，便于动态切换。
 */
export async function getHardwareSnapshot({ refresh = false } = {}) {
  const ttl = Number(process.env.MOGUYA_HARDWARE_CACHE_MS) || DEFAULT_CACHE_TTL_MS;
  const now = Date.now();
  if (!refresh && !mockModeActive() && cachedSnapshot && now - cachedAt < ttl) {
    return { ...cachedSnapshot, cached: true };
  }
  const snapshot = await detectHardware();
  if (!mockModeActive()) {
    cachedSnapshot = snapshot;
    cachedAt = now;
  }
  return { ...snapshot, cached: false };
}

export function resetHardwareCache() {
  cachedSnapshot = null;
  cachedAt = 0;
}

export const HARDWARE_MOCK_ENV_KEYS = [...MOCK_KEYS];
