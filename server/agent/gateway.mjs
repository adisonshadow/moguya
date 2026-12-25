/**
 * 蘑菇鸭 Agent 网关：实现 16 个 moguya_* 工具（业务层，与传输无关）。
 *
 * - mcpCore.mjs 负责 JSON-RPC / MCP 协议；httpServer.mjs / stdio.mjs 负责传输。
 * - 默认目录来自 server/paths.mjs（<repo>/.moguya-data 与 <repo>/plugins），测试可注入临时 dataDir/pluginsRoot。
 * - 不修改仓库真实数据：只有显式传入的 dataDir/pluginsRoot 会被写入；测试请用临时目录。
 * - 工具返回统一的 outcome：{ ok, text, data?, images? }，由 mcpCore 包装为 MCP CallToolResult。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import sharp from 'sharp';

import { APP_VERSION } from '../appInfo.mjs';
import { resolveServerPaths } from '../paths.mjs';
import { createWebRuntime } from '../webRuntime.mjs';
import { getHardwareSnapshot } from '../hardware.mjs';
import {
  describeHardwareFit,
  evaluateHardwareFit,
  normalizeHardwareSpec,
} from '../pluginHardware.mjs';
import {
  checkPluginInstall,
  getPluginInstallJob,
  listPlugins,
  runPlugin,
  startPluginInstall,
} from '../pluginHost.mjs';
import {
  bufferToDataUrl,
  inspectImage,
  mimeForFormat,
  parseImageDataUrl,
} from '../imageOps.mjs';
import {
  ALLOWED_IMAGE_FORMATS,
  DEFAULT_LOCAL_TIMEOUT_MS,
  DEFAULT_MCP_PORT,
  DEFAULT_T2I_PLUGIN_ID,
  DEFAULT_WEB_PORT,
  MAX_IMAGE_INPUT_BYTES,
  MAX_MASK_INPUT_BYTES,
  MAX_PLUGIN_FILE_BYTES,
  PLUGIN_ID_RE,
  PLUGIN_WRITE_EXTENSIONS,
} from './constants.mjs';
import { buildAgentManifest } from './manifest.mjs';

const GIB = 1024 ** 3;

/** 生成提示词占位符白名单（与 server/providers/comfyui.mjs 的 resolveWorkflowTemplate 对齐）。 */
const ALLOWED_PLACEHOLDERS = new Set([
  'image_name',
  'mask_name',
  'prompt',
  'negative_prompt',
  'checkpoint',
  'seed',
  'steps',
  'cfg',
  'denoise',
  'filename_prefix',
  'width',
  'height',
]);

const SIZE_TIER_LONG_SIDE = Object.freeze({ '1K': 1024, '2K': 2048, '3K': 3072 });
const ASPECT_RATIOS = Object.freeze({
  '1:1': [1, 1],
  '16:9': [16, 9],
  '9:16': [9, 16],
  '4:3': [4, 3],
  '3:4': [3, 4],
  '3:2': [3, 2],
  '2:3': [2, 3],
});

// ---------------------------------------------------------------------------
// 小型纯工具函数
// ---------------------------------------------------------------------------

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function errText(error) {
  return error instanceof Error ? error.message : String(error);
}

function boundText(value, max = 400) {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function humanBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n >= GIB) return `${(n / GIB).toFixed(n >= 10 * GIB ? 1 : 2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${Math.round(n)} B`;
}

function fitBadge(fit) {
  switch (fit?.status) {
    case 'recommended':
      return '匹配';
    case 'tight':
      return '勉强可用';
    case 'insufficient':
      return '显存不足';
    default:
      return '显存未知';
  }
}

function uniqueStrings(values) {
  return [...new Set(values.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()))];
}

function roundTo32(n) {
  return Math.max(32, Math.round(n / 32) * 32);
}

/** 读取端口类环境变量；空/未设置/非法 → null（注意 0 是合法的“临时端口”，不能当 falsy 丢掉）。 */
function envPortNumber(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : null;
}

/** 渲染工具结果：ok / 失败。失败结果由 mcpCore 标记 isError:true，仅保留文本。 */
function okOutcome(text, data, images) {
  return { ok: true, text, data, ...(Array.isArray(images) && images.length ? { images } : {}) };
}

function failOutcome(text, data) {
  return { ok: false, text, ...(data !== undefined ? { data } : {}) };
}

/**
 * 计算文生图目标尺寸（与前端 GenerationPluginPanel 的规则一致）：
 *   - resolution=1K/2K/3K → 长边 1024/2048/3072；aspectRatio 决定短边
 *   - 显式 width/height 优先；只给一边时按比例推导另一边
 *   - 所有边长按 32 对齐，限制在 32..8192
 * 默认 1K + 1:1 → 1024×1024。
 */
export function computeGenerationSize({ width, height, resolution, aspectRatio } = {}) {
  const tierRaw = resolution === undefined || resolution === null ? '1K' : resolution;
  const tier = typeof tierRaw === 'string' ? tierRaw.toUpperCase() : '';
  if (!SIZE_TIER_LONG_SIDE[tier]) {
    throw new Error(`resolution 只支持 1K / 2K / 3K，收到：${String(resolution)}`);
  }
  const aspectRaw = aspectRatio === undefined || aspectRatio === null ? '1:1' : String(aspectRatio);
  const ratio = ASPECT_RATIOS[aspectRaw];
  if (!ratio) {
    throw new Error(`aspectRatio 只支持 ${Object.keys(ASPECT_RATIOS).join(' / ')}，收到：${aspectRaw}`);
  }
  const [rw, rh] = ratio;
  const hasW = width !== undefined && width !== null;
  const hasH = height !== undefined && height !== null;
  if (hasW && (!Number.isFinite(Number(width)) || Number(width) <= 0)) {
    throw new Error('width 必须是大于 0 的数字');
  }
  if (hasH && (!Number.isFinite(Number(height)) || Number(height) <= 0)) {
    throw new Error('height 必须是大于 0 的数字');
  }
  let w;
  let h;
  if (hasW && hasH) {
    w = roundTo32(Number(width));
    h = roundTo32(Number(height));
  } else if (hasW) {
    w = roundTo32(Number(width));
    h = roundTo32((w * rh) / rw);
  } else if (hasH) {
    h = roundTo32(Number(height));
    w = roundTo32((h * rw) / rh);
  } else {
    const long = SIZE_TIER_LONG_SIDE[tier];
    if (rw >= rh) {
      w = long;
      h = roundTo32((long * rh) / rw);
    } else {
      w = roundTo32((long * rw) / rh);
      h = long;
    }
  }
  w = Math.max(32, Math.min(8192, w));
  h = Math.max(32, Math.min(8192, h));
  return { width: w, height: h };
}

/** 递归收集工作流里的 {{placeholder}}。 */
function collectPlaceholders(node, set) {
  if (typeof node === 'string') {
    const re = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
    let m;
    while ((m = re.exec(node)) !== null) set.add(m[1]);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectPlaceholders(item, set);
    return;
  }
  if (node && typeof node === 'object') {
    for (const value of Object.values(node)) collectPlaceholders(value, set);
  }
}

/** 校验 ComfyUI API 工作流（节点 id → { class_type, inputs }），返回摘要或可读错误。 */
function inspectWorkflowObject(raw) {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      error: '工作流必须是 ComfyUI API 格式的 JSON 对象（节点 id → {class_type, inputs}）',
    };
  }
  const entries = Object.entries(raw);
  if (!entries.length) return { ok: false, error: '工作流为空：至少需要一个节点（如 LoadImage → SaveImage）' };
  const classes = [];
  const placeholders = new Set();
  const structural = [];
  for (const [nodeId, node] of entries) {
    if (
      !isPlainObject(node) ||
      typeof node.class_type !== 'string' ||
      !node.class_type.trim() ||
      !isPlainObject(node.inputs)
    ) {
      structural.push(String(nodeId));
      continue;
    }
    classes.push(node.class_type.trim());
    collectPlaceholders(node.inputs, placeholders);
  }
  if (structural.length) {
    return {
      ok: false,
      error: `工作流节点结构无效（缺少 class_type 或 inputs）：${structural.slice(0, 10).join('、')}`,
    };
  }
  const list = [...placeholders].sort();
  return {
    ok: true,
    info: {
      nodeCount: entries.length,
      classes: [...new Set(classes)],
      placeholders: list,
      unknownPlaceholders: list.filter((name) => !ALLOWED_PLACEHOLDERS.has(name)),
    },
  };
}

/** 安全的插件相对路径规范化（拒绝绝对路径、盘符、..、node_modules/.git、Windows 非法字符）。 */
function normalizePluginRelativePath(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) throw new Error('path 不能为空');
  if (raw.includes('\0')) throw new Error('path 包含非法字符');
  if (
    path.isAbsolute(raw) ||
    path.posix.isAbsolute(raw) ||
    path.win32.isAbsolute(raw) ||
    /^[a-zA-Z]:/.test(raw) ||
    raw.startsWith('\\\\')
  ) {
    throw new Error('path 必须是插件目录内的相对路径，不能是绝对路径');
  }
  const segments = raw.replace(/\\/g, '/').split('/');
  const out = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') throw new Error('path 不能包含 ..');
    if (/[<>:"|?*\u0000-\u001f]/.test(seg)) throw new Error('path 含 Windows 非法字符');
    if (seg.trim() !== seg || /[. ]$/.test(seg)) throw new Error('path 片段不能以空格或点结尾');
    const lower = seg.toLowerCase();
    if (lower === 'node_modules' || lower === '.git') throw new Error(`path 不能包含 ${seg}`);
    out.push(seg);
  }
  if (!out.length) throw new Error('path 不能为空');
  return out.join('/');
}

function isInsideDir(parent, target) {
  const rel = path.relative(parent, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// ---------------------------------------------------------------------------
// 浏览器打开（仅 moguya_open_app open=true 时调用；工具输入不参与命令拼接）
// ---------------------------------------------------------------------------

/** 用系统默认浏览器打开 URL（脱离当前进程）。仅在用户明确要求打开界面时调用。 */
export function openUrlInBrowser(url) {
  return new Promise((resolve) => {
    try {
      let command;
      let args;
      if (process.platform === 'win32') {
        command = 'cmd.exe';
        args = ['/c', 'start', '', url];
      } else if (process.platform === 'darwin') {
        command = 'open';
        args = [url];
      } else {
        command = 'xdg-open';
        args = [url];
      }
      const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      child.once('error', (error) => finish({ ok: false, error: errText(error) }));
      child.once('spawn', () => {
        try {
          child.unref();
        } catch {
          /* ignore */
        }
        finish({ ok: true });
      });
      const timer = setTimeout(() => finish({ ok: true }), 800);
      timer.unref?.();
    } catch (error) {
      resolve({ ok: false, error: errText(error) });
    }
  });
}

// ---------------------------------------------------------------------------
// 网关
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   dataDir?: string, pluginsRoot?: string, rootDir?: string,
 *   log?: {log?: Function, info?: Function, warn?: Function, error?: Function},
 *   hardwareSnapshot?: object | ((opts: {refresh?: boolean}) => object | Promise<object>),
 *   autoWeb?: boolean,
 *   mcpUrl?: string, sseUrl?: string, mcpPort?: number,
 *   webUrl?: string,
 *   startWeb?: Function,
 *   openBrowser?: (url: string) => Promise<{ok?: boolean, error?: string}> | {ok?: boolean, error?: string},
 * }} [options]
 */
export function createAgentGateway(options = {}) {
  const log = options.log || console;
  const env = process.env;
  const resolved = resolveServerPaths({ rootDir: options.rootDir, env });
  const rootDir = resolved.root;
  const dataDir = options.dataDir ? path.resolve(options.dataDir) : resolved.dataDir;
  const pluginsRoot = options.pluginsRoot ? path.resolve(options.pluginsRoot) : resolved.pluginsRoot;

  const runtime = createWebRuntime({ dataDir });

  const mcpPort =
    options.mcpPort !== undefined && options.mcpPort !== null && Number.isInteger(Number(options.mcpPort))
      ? Number(options.mcpPort)
      : envPortNumber('MOGUYA_AGENT_PORT') ?? envPortNumber('MOGUYA_MCP_PORT') ?? DEFAULT_MCP_PORT;
  const state = {
    rootDir,
    dataDir,
    pluginsRoot,
    mcpPort,
    mcpUrl: options.mcpUrl || `http://127.0.0.1:${mcpPort}/mcp`,
    sseUrl: options.sseUrl || `http://127.0.0.1:${mcpPort}/sse`,
    configuredWebUrl: options.webUrl ? String(options.webUrl).trim().replace(/\/+$/, '') : '',
    web: { server: null, url: null, port: null, startedByAgent: false, external: false },
  };

  // ------------------------------ 硬件 / 路径 ---------------------------------

  async function getHardware({ refresh = false } = {}) {
    const injected = options.hardwareSnapshot;
    if (typeof injected === 'function') {
      const snap = await injected({ refresh });
      if (snap && typeof snap === 'object') return snap;
    } else if (injected && typeof injected === 'object') {
      return injected;
    }
    return getHardwareSnapshot({ refresh });
  }

  function hardwareSummaryOf(snapshot) {
    const primary = snapshot?.primary && typeof snapshot.primary === 'object' ? snapshot.primary : null;
    const primaryVramGb =
      Number.isFinite(Number(snapshot?.vramGb)) && Number(snapshot?.vramGb) > 0
        ? Number(snapshot.vramGb)
        : primary && Number(primary.vramTotalBytes) > 0
          ? Math.round((Number(primary.vramTotalBytes) / GIB) * 10) / 10
          : null;
    return {
      available: snapshot?.available === true,
      summary: asText(snapshot?.summary) || '未检测到本地显卡',
      vramGb: primaryVramGb,
      source: asText(snapshot?.source) || 'unknown',
      ...(primary ? { primary: { name: asText(primary.name), vramGb: primaryVramGb } } : {}),
      warnings: Array.isArray(snapshot?.warnings) ? snapshot.warnings.slice(0, 10).map((w) => boundText(w, 300)) : [],
    };
  }

  /** 读取原始 plugin.json（用于 hardware 声明等 publicManifest 未暴露的字段）。 */
  async function readRawManifest(pluginId) {
    const id = asText(pluginId);
    if (!PLUGIN_ID_RE.test(id)) return null;
    try {
      const text = await fs.readFile(path.join(pluginsRoot, id, 'plugin.json'), 'utf8');
      const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * listPlugins + 网关自己计算的 hardwareFit（即便 listPlugins 忽略 hardware 参数也能工作）。
   * 返回 { plugins, warnings }；plugins 保留 publicManifest 字段并附加 hardwareFit。
   */
  async function loadPluginsWithFit(snapshot) {
    const warnings = [];
    const capture = {
      log() {},
      info() {},
      warn: (message) => warnings.push(String(message)),
      error: (message) => warnings.push(String(message)),
    };
    const rawList = await listPlugins({
      pluginsRoot,
      getSettings: runtime.getSettings,
      log: capture,
      // 硬件队友的新签名会用到；旧签名会忽略它 —— 下面仍会自己计算 hardwareFit。
      hardware: snapshot,
    });
    const plugins = [];
    for (const plugin of rawList) {
      let installStatus = plugin.installStatus;
      if (!installStatus && plugin.install) {
        try {
          installStatus = await checkPluginInstall({
            pluginsRoot,
            pluginId: plugin.id,
            getSettings: runtime.getSettings,
          });
        } catch {
          installStatus = undefined;
        }
      }
      const raw = await readRawManifest(plugin.id);
      const fit = evaluateHardwareFit(
        { hardware: raw?.hardware ?? plugin.hardware ?? null },
        snapshot,
      );
      plugins.push({
        ...plugin,
        ...(installStatus ? { installStatus } : {}),
        hardwareFit: fit,
      });
    }
    return { plugins, warnings: uniqueStrings(warnings) };
  }

  function isPluginInstalled(plugin) {
    if (!plugin) return false;
    if (!plugin.installStatus) return true;
    return plugin.installStatus.installed === true;
  }

  function summarizeInstallStatus(status) {
    if (!status || typeof status !== 'object') return null;
    const missing = Array.isArray(status.missing) ? status.missing : [];
    return {
      applicable: status.applicable === true,
      installed: status.installed === true,
      canInstall: status.canInstall === true,
      missingCount: missing.length,
      missingBytes: Number.isFinite(Number(status.missingBytes)) ? Number(status.missingBytes) : 0,
      totalBytes: Number.isFinite(Number(status.totalBytes)) ? Number(status.totalBytes) : 0,
      ...(asText(status.installDir) ? { installDir: asText(status.installDir) } : {}),
      ...(status.error ? { error: String(status.error) } : {}),
      ...(status.checkedAt ? { checkedAt: status.checkedAt } : {}),
    };
  }

  function summarizeJob(job) {
    if (!job || typeof job !== 'object') return null;
    const totalBytes = Number(job.totalBytes) || 0;
    const doneBytes = Number(job.doneBytes) || 0;
    const percent =
      totalBytes > 0
        ? Math.max(0, Math.min(100, Math.round((doneBytes / totalBytes) * 100)))
        : job.state === 'done'
          ? 100
          : 0;
    return {
      pluginId: asText(job.pluginId),
      state: asText(job.state) || 'unknown',
      phase: asText(job.phase) || '',
      totalBytes,
      doneBytes,
      percent,
      current: isPlainObject(job.current)
        ? {
            id: asText(job.current.id),
            kind: asText(job.current.kind),
            name: asText(job.current.name),
            sizeBytes: Number(job.current.sizeBytes) || 0,
            doneBytes: Number(job.current.doneBytes) || 0,
          }
        : null,
      files: Array.isArray(job.files)
        ? job.files.slice(0, 50).map((file) => ({
            id: asText(file?.id),
            kind: asText(file?.kind),
            name: asText(file?.name),
            status: asText(file?.status),
            sizeBytes: Number(file?.sizeBytes) || 0,
            doneBytes: Number(file?.doneBytes) || 0,
            ...(file?.error ? { error: String(file.error) } : {}),
          }))
        : [],
      error: job.error ? String(job.error) : null,
      startedAt: job.startedAt ?? null,
      finishedAt: job.finishedAt ?? null,
    };
  }

  function summarizePluginForTool(plugin) {
    return {
      id: plugin.id,
      name: plugin.name,
      version: plugin.version,
      description: boundText(plugin.description, 2000),
      tags: Array.isArray(plugin.tags) ? plugin.tags : [],
      type: plugin.type,
      capability: plugin.capability,
      capabilityLabel: plugin.capabilityLabel,
      order: Number.isFinite(Number(plugin.order)) ? Number(plugin.order) : null,
      enabled: plugin.enabled !== false,
      installed: isPluginInstalled(plugin),
      installStatus: summarizeInstallStatus(plugin.installStatus),
      hardwareFit: plugin.hardwareFit || null,
    };
  }

  // ------------------------------ Web UI 生命周期 -----------------------------

  function webBaseUrl() {
    const configuredPort = envPortNumber('MOGUYA_WEB_PORT');
    const raw =
      state.web.url ||
      state.configuredWebUrl ||
      asText(env.MOGUYA_WEB_URL) ||
      `http://127.0.0.1:${configuredPort && configuredPort > 0 ? configuredPort : DEFAULT_WEB_PORT}`;
    return String(raw).replace(/\/+$/, '');
  }

  function openUrlFor(projectId) {
    const base = webBaseUrl();
    return projectId ? `${base}/#/image-editor?project=${encodeURIComponent(projectId)}` : `${base}/`;
  }

  function isLoopbackHost(host) {
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(host || '').toLowerCase());
  }

  function parseUrlSafe(raw) {
    try {
      return new URL(String(raw));
    } catch {
      return null;
    }
  }

  function portOfUrl(url) {
    const parsed = parseUrlSafe(url);
    if (!parsed) return null;
    const p = Number(parsed.port);
    if (Number.isFinite(p) && p > 0) return p;
    return parsed.protocol === 'https:' ? 443 : 80;
  }

  /** 探测 Web UI 的 /api/health；返回 null 或 {health, mismatch}（数据目录不同的蘑菇鸭实例不可复用）。 */
  async function probeWebHealth(baseUrl, timeoutMs = 1500) {
    const base = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (!base) return null;
    try {
      const res = await fetch(`${base}/api/health`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const json = await res.json();
      if (!json || json.ok !== true) return null;
      let mismatch = false;
      if (asText(json.dataDir)) {
        try {
          mismatch = path.resolve(String(json.dataDir)) !== path.resolve(dataDir);
        } catch {
          mismatch = false;
        }
      }
      return { health: json, mismatch };
    } catch {
      return null;
    }
  }

  async function closeAgentWeb() {
    const server = state.web.server;
    state.web = {
      ...state.web,
      server: null,
      url: null,
      port: null,
      startedByAgent: false,
      external: false,
    };
    if (!server) return;
    try {
      server.closeAllConnections?.();
    } catch {
      /* ignore */
    }
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        server.close(() => done());
      } catch {
        done();
      }
      const timer = setTimeout(done, 2000);
      timer.unref?.();
    });
  }

  /**
   * 确保 Web UI 在运行：先探测已有实例（同 dataDir 则复用），否则在 127.0.0.1 上启动。
   * 不打开浏览器；不会关闭不是本网关启动的实例（除非再次指定不同端口）。
   */
  async function ensureWeb({ port } = {}) {
    const explicitPort = port === undefined || port === null ? null : Number(port);
    if (explicitPort !== null && (!Number.isInteger(explicitPort) || explicitPort < 0 || explicitPort > 65535)) {
      return { ok: false, error: `端口无效：${String(port)}（应为 0–65535 的整数）`, code: 'invalid_port' };
    }
    if (state.web.server) {
      if (explicitPort === null || explicitPort === 0 || explicitPort === state.web.port) {
        return {
          ok: true,
          url: state.web.url || webBaseUrl(),
          port: state.web.port,
          started: false,
          alreadyRunning: true,
          reused: true,
        };
      }
      await closeAgentWeb();
    }

    const envWebUrl = state.configuredWebUrl || asText(env.MOGUYA_WEB_URL) || '';
    const envWebPort = envPortNumber('MOGUYA_WEB_PORT') ?? DEFAULT_WEB_PORT;
    let candidateUrl = '';
    let startPort = null;
    if (explicitPort === 0) {
      startPort = 0;
    } else if (explicitPort !== null) {
      candidateUrl = `http://127.0.0.1:${explicitPort}`;
      startPort = explicitPort;
    } else if (envWebUrl) {
      candidateUrl = envWebUrl.replace(/\/+$/, '');
      const parsed = parseUrlSafe(candidateUrl);
      if (parsed && isLoopbackHost(parsed.hostname)) startPort = portOfUrl(candidateUrl);
    } else {
      candidateUrl = envWebPort > 0 ? `http://127.0.0.1:${envWebPort}` : '';
      startPort = envWebPort;
    }

    // 1) 已有实例？仅当 dataDir 相同（或健康检查未暴露 dataDir）才复用。
    if (candidateUrl) {
      const probed = await probeWebHealth(candidateUrl);
      if (probed && !probed.mismatch) {
        const existingPort = portOfUrl(candidateUrl);
        state.web = { server: null, url: candidateUrl, port: existingPort, startedByAgent: false, external: true };
        return {
          ok: true,
          url: candidateUrl,
          port: existingPort,
          started: false,
          alreadyRunning: true,
          reused: true,
        };
      }
      if (probed && probed.mismatch) {
        state.web.lastStatus = 'mismatch';
        log?.warn?.(
          `[moguya-agent] ${candidateUrl} 上已有蘑菇鸭实例，但数据目录不同（${probed.health?.dataDir}），不复用。`,
        );
      }
    }

    if (startPort === null) {
      return {
        ok: false,
        error: `无法启动 Web UI：MOGUYA_WEB_URL（${envWebUrl}）不是本机回环地址。请先手动启动该服务，或改用本机地址（如 http://127.0.0.1:4173）并设置 MOGUYA_WEB_URL / MOGUYA_WEB_PORT。`,
        code: 'web_start_failed',
      };
    }

    // 2) 尝试启动（动态 import，避免 gateway → index → httpApi 的潜在循环依赖）。
    const startFn =
      typeof options.startWeb === 'function'
        ? options.startWeb
        : (await import('../index.mjs')).startWebServer;
    let started;
    try {
      started = await startFn({
        port: startPort,
        host: '127.0.0.1',
        rootDir,
        dataDir,
        pluginsRoot,
        quiet: true,
      });
    } catch (error) {
      // 竞态：启动瞬间别的进程已在此端口提供同一 dataDir 的蘑菇鸭 → 复用。
      if (candidateUrl) {
        const probed = await probeWebHealth(candidateUrl);
        if (probed && !probed.mismatch) {
          state.web = {
            server: null,
            url: candidateUrl,
            port: portOfUrl(candidateUrl),
            startedByAgent: false,
            external: true,
          };
          return {
            ok: true,
            url: candidateUrl,
            port: portOfUrl(candidateUrl),
            started: false,
            alreadyRunning: true,
            reused: true,
          };
        }
      }
      const message = errText(error);
      let friendly = `启动 Web UI 失败：${message}`;
      if (/EADDRINUSE|已被占用|address already in use/i.test(message)) {
        friendly = `无法启动 Web UI：端口 ${startPort} 已被占用${
          candidateUrl ? `（${candidateUrl} 不是可复用的蘑菇鸭实例，或它使用了不同的数据目录）` : ''
        }。可设置 MOGUYA_WEB_PORT / MOGUYA_WEB_URL，或调用 moguya_start_web({port:<其他端口>}) 重试。`;
      } else if (/EACCES|permission denied/i.test(message)) {
        friendly = `无法启动 Web UI：没有监听端口 ${startPort} 的权限（${message}）。可传 port 使用可用端口。`;
      }
      log?.warn?.(`[moguya-agent] ${friendly}`);
      return { ok: false, error: friendly, code: 'web_start_failed' };
    }
    if (!started || !started.server) {
      return { ok: false, error: '启动 Web UI 失败：未返回 server 句柄', code: 'web_start_failed' };
    }
    const actualUrl = String(started.url || `http://127.0.0.1:${started.port}/`).replace(/\/+$/, '');
    const actualPort = Number(started.port) || startPort;
    state.web = { server: started.server, url: actualUrl, port: actualPort, startedByAgent: true, external: false };
    return { ok: true, url: actualUrl, port: actualPort, started: true, alreadyRunning: false, reused: false };
  }

  // ------------------------------ 图片 / 项目 helpers ------------------------------

  async function docBytesOf(projectId) {
    try {
      const st = await fs.stat(path.join(dataDir, 'projects', projectId, 'document.json'));
      return st.size;
    } catch {
      return 0;
    }
  }

  async function readProjectDocOrError(projectId) {
    const pid = asText(projectId);
    if (!pid) return { ok: false, error: '缺少 projectId' };
    try {
      const doc = await runtime.loadProjectDoc(pid);
      if (!doc || doc.ok !== true) return { ok: false, error: doc?.error || '项目不存在' };
      return { ok: true, projectId: pid, doc };
    } catch (error) {
      return { ok: false, error: errText(error) };
    }
  }

  function makeImageLayer({
    id = randomUUID(),
    src,
    x = 0,
    y = 0,
    width,
    height,
    naturalW,
    naturalH,
  }) {
    const layer = {
      type: 'image',
      id,
      src,
      x: Math.round(Number(x) || 0),
      y: Math.round(Number(y) || 0),
      width: Math.max(1, Math.round(Number(width) || 1)),
      height: Math.max(1, Math.round(Number(height) || 1)),
      rotation: 0,
      opacity: 1,
      blurRadius: 0,
      stylePreset: 'none',
    };
    if (Number.isFinite(Number(naturalW)) && Number(naturalW) > 0) {
      layer.naturalW = Math.round(Number(naturalW));
    }
    if (Number.isFinite(Number(naturalH)) && Number(naturalH) > 0) {
      layer.naturalH = Math.round(Number(naturalH));
    }
    return layer;
  }

  async function saveCoverFromDataUrl(projectId, imageDataUrl) {
    const { buffer } = parseImageDataUrl(imageDataUrl, '封面来源');
    const png = await sharp(buffer)
      .rotate()
      .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer();
    const saved = await runtime.saveProjectCover(projectId, png.toString('base64'));
    return saved?.ok === true;
  }

  /** 新建项目 + 单个图片图层（0,0 铺满画布）+ 封面。 */
  async function saveImageAsNewProject({ imageDataUrl, width, height, name }) {
    const docW = Math.max(1, Math.round(Number(width) || 1));
    const docH = Math.max(1, Math.round(Number(height) || 1));
    const projectName = asText(name) || 'AI 生成图片';
    const created = await runtime.createProject({
      name: projectName,
      docWidth: docW,
      docHeight: docH,
      docBackgroundColor: 'transparent',
    });
    if (!created || created.ok !== true || !created.id) {
      return { ok: false, error: created?.error || '创建项目失败' };
    }
    const projectId = created.id;
    const objectId = randomUUID();
    const layer = makeImageLayer({
      id: objectId,
      src: imageDataUrl,
      x: 0,
      y: 0,
      width: docW,
      height: docH,
      naturalW: docW,
      naturalH: docH,
    });
    const saved = await runtime.saveProjectDoc({
      id: projectId,
      name: projectName,
      docWidth: docW,
      docHeight: docH,
      docBackgroundColor: 'transparent',
      objects: [layer],
    });
    if (!saved || saved.ok !== true) {
      try {
        await runtime.deleteProject(projectId);
      } catch {
        /* ignore cleanup errors */
      }
      return { ok: false, error: saved?.error || '保存项目文档失败' };
    }
    let coverSaved = false;
    try {
      coverSaved = await saveCoverFromDataUrl(projectId, imageDataUrl);
    } catch (error) {
      log?.warn?.(`[moguya-agent] 生成封面失败：${errText(error)}`);
    }
    const docBytes = await docBytesOf(projectId);
    return {
      ok: true,
      projectId,
      objectId,
      docWidth: docW,
      docHeight: docH,
      docBytes,
      coverSaved,
      coverPath: coverSaved ? path.join(dataDir, 'projects', projectId, 'cover.png') : null,
      openUrl: openUrlFor(projectId),
    };
  }

  /**
   * 读取图片输入（imagePath / imageDataUrl / imageBase64 三选一），校验格式与大小。
   * 错误以可读 Error 抛出，由工具入口统一转成 isError。
   */
  async function readImageInput(args, { label = '图片', maxBytes = MAX_IMAGE_INPUT_BYTES } = {}) {
    const pathValue = typeof args.imagePath === 'string' && args.imagePath.trim() ? args.imagePath.trim() : '';
    const dataUrlValue =
      typeof args.imageDataUrl === 'string' && args.imageDataUrl.trim() ? args.imageDataUrl.trim() : '';
    const base64Value =
      typeof args.imageBase64 === 'string' && args.imageBase64.trim() ? args.imageBase64.trim() : '';
    const provided = [pathValue, dataUrlValue, base64Value].filter(Boolean).length;
    if (provided === 0) {
      throw new Error('缺少图片输入：请提供 imagePath、imageDataUrl 或 imageBase64 之一');
    }
    if (provided > 1) {
      throw new Error('imagePath / imageDataUrl / imageBase64 只能提供一个');
    }

    let buffer;
    let source = '';
    if (pathValue) {
      if (!path.isAbsolute(pathValue) && !path.win32.isAbsolute(pathValue)) {
        throw new Error('imagePath 必须是本机绝对路径（相对路径不受支持；请传完整路径或改用 imageDataUrl）');
      }
      let stat;
      try {
        stat = await fs.stat(pathValue);
      } catch {
        throw new Error(`图片不存在或无法访问：${pathValue}`);
      }
      if (!stat.isFile()) throw new Error(`imagePath 不是文件：${pathValue}`);
      if (stat.size > maxBytes) {
        throw new Error(`${label}过大（${humanBytes(stat.size)}），上限 ${humanBytes(maxBytes)}`);
      }
      try {
        buffer = await fs.readFile(pathValue);
      } catch (error) {
        throw new Error(`读取图片失败：${errText(error)}`);
      }
      source = 'path';
    } else if (dataUrlValue) {
      if (!/^data:image\//i.test(dataUrlValue)) {
        throw new Error('imageDataUrl 必须是 data:image/...;base64,... 格式');
      }
      const parsed = parseImageDataUrl(dataUrlValue, label);
      buffer = parsed.buffer;
      source = 'dataUrl';
    } else {
      const raw = base64Value;
      if (/^data:image\//i.test(raw)) {
        const parsed = parseImageDataUrl(raw, label);
        buffer = parsed.buffer;
      } else {
        const clean = raw.replace(/\s+/g, '');
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4 === 1) {
          throw new Error('imageBase64 不是有效的 base64 数据');
        }
        buffer = Buffer.from(clean, 'base64');
      }
      if (args.mimeType !== undefined && args.mimeType !== null && args.mimeType !== '') {
        if (typeof args.mimeType !== 'string' || !/^image\//i.test(args.mimeType.trim())) {
          throw new Error('mimeType 必须是 image/* 类型');
        }
      }
      source = 'base64';
    }

    if (!buffer || !buffer.length) throw new Error(`${label}内容为空`);
    if (buffer.length > maxBytes) {
      throw new Error(`${label}过大（${humanBytes(buffer.length)}），上限 ${humanBytes(maxBytes)}`);
    }
    let meta;
    try {
      meta = await inspectImage(buffer, label);
    } catch (error) {
      throw new Error(errText(error));
    }
    const format = String(meta.format || '').toLowerCase();
    if (!ALLOWED_IMAGE_FORMATS.includes(format)) {
      throw new Error(`${label}格式不受支持（检测到 ${format || '未知'}）；仅支持 PNG / JPEG / WebP / GIF`);
    }
    const mimeType = mimeForFormat(format);
    return {
      buffer,
      dataUrl: bufferToDataUrl(buffer, mimeType),
      mimeType,
      width: meta.width,
      height: meta.height,
      format,
      bytes: buffer.length,
      source,
    };
  }

  async function readMaskInput(args) {
    const hasPath = typeof args.maskPath === 'string' && args.maskPath.trim();
    const hasData = typeof args.maskDataUrl === 'string' && args.maskDataUrl.trim();
    if (hasPath && hasData) throw new Error('maskPath 与 maskDataUrl 只能提供一个');
    if (!hasPath && !hasData) throw new Error('缺少遮罩输入');
    return readImageInput(
      { imagePath: hasPath ? args.maskPath : undefined, imageDataUrl: hasData ? args.maskDataUrl : undefined },
      { label: '遮罩', maxBytes: MAX_MASK_INPUT_BYTES },
    );
  }

  // ------------------------------ 插件校验 / 运行 helpers ------------------------------

  function compactValidation(validation) {
    return {
      ok: validation.ok === true,
      discovered: validation.discovered === true,
      ...(validation.error ? { error: validation.error } : {}),
      ...(validation.code ? { code: validation.code } : {}),
      warnings: Array.isArray(validation.warnings) ? validation.warnings : [],
      hardwareFit: validation.hardwareFit || null,
      workflow: validation.workflow || null,
      plugin: validation.plugin || null,
    };
  }

  /**
   * 深度校验插件（不要求已安装）：manifest/入口/工作流解析、节点结构、占位符、
   * listPlugins 可发现性、版本兼容与 hardwareFit。
   */
  async function validatePluginDetailed(pluginIdRaw) {
    const id = asText(pluginIdRaw);
    const base = {
      ok: false,
      pluginId: id,
      discovered: false,
      warnings: [],
      hardwareFit: null,
      workflow: null,
      plugin: null,
      compatibility: null,
    };
    if (!PLUGIN_ID_RE.test(id)) {
      return { ...base, code: 'invalid_plugin_id', error: `插件 id 非法：${id || '(空)'}（需匹配 ^[a-z0-9][a-z0-9.-]{0,63}$）` };
    }
    const pluginDir = path.join(pluginsRoot, id);
    let dirStat = null;
    try {
      dirStat = await fs.stat(pluginDir);
    } catch {
      dirStat = null;
    }
    if (!dirStat || !dirStat.isDirectory()) {
      return { ...base, code: 'plugin_not_found', error: `插件不存在：plugins/${id}/` };
    }

    // 1) plugin.json 解析
    let manifest = null;
    let manifestError = '';
    try {
      const text = await fs.readFile(path.join(pluginDir, 'plugin.json'), 'utf8');
      try {
        manifest = JSON.parse(text.replace(/^\uFEFF/, ''));
      } catch (error) {
        manifestError = `plugin.json JSON 解析失败：${errText(error)}`;
      }
      if (!manifestError && !isPlainObject(manifest)) {
        manifestError = 'plugin.json 必须是 JSON 对象';
        manifest = null;
      }
    } catch (error) {
      manifestError = `读取 plugin.json 失败：${errText(error)}`;
    }

    // 2) 入口文件存在性
    let entryError = '';
    if (manifest) {
      const entryRel = asText(manifest.entry) || 'index.mjs';
      const entryPath = path.resolve(pluginDir, entryRel);
      if (!isInsideDir(pluginDir, entryPath)) {
        entryError = `entry 必须位于插件目录内：${entryRel}`;
      } else {
        try {
          const st = await fs.stat(entryPath);
          if (!st.isFile()) entryError = `入口不是文件：${entryRel}`;
        } catch {
          entryError = `找不到入口文件：${entryRel}`;
        }
      }
    }

    // 3) 工作流解析 + 节点/占位符检查
    let workflowError = '';
    let workflow = null;
    let workflowRaw = null;
    if (manifest && asText(manifest.workflow)) {
      const wfRel = asText(manifest.workflow);
      const wfPath = path.resolve(pluginDir, wfRel);
      if (!isInsideDir(pluginDir, wfPath)) {
        workflowError = `workflow 必须位于插件目录内：${wfRel}`;
      } else {
        let parsed = null;
        try {
          parsed = JSON.parse((await fs.readFile(wfPath, 'utf8')).replace(/^\uFEFF/, ''));
        } catch (error) {
          workflowError = `读取或解析工作流失败：${errText(error)}`;
        }
        if (!workflowError) {
          const inspected = inspectWorkflowObject(parsed);
          if (!inspected.ok) {
            workflowError = inspected.error;
          } else {
            workflowRaw = parsed;
            workflow = { path: wfRel, ...inspected.info };
          }
        }
      }
    }

    // 4) listPlugins 发现（捕获跳过原因）
    const warnings = [];
    const capture = {
      log() {},
      info() {},
      warn: (message) => warnings.push(String(message)),
      error: (message) => warnings.push(String(message)),
    };
    let discoveredPlugins = [];
    let listError = '';
    try {
      discoveredPlugins = await listPlugins({
        pluginsRoot,
        getSettings: runtime.getSettings,
        log: capture,
      });
    } catch (error) {
      listError = `读取插件目录失败：${errText(error)}`;
    }
    const pub = discoveredPlugins.find((plugin) => plugin.id === id) || null;
    const dirLog = warnings.filter((line) => line.includes(`跳过 ${id}`) || line.includes(`[plugins] ${id}`));
    let pluginError = '';
    if (!pub) {
      pluginError =
        dirLog[0] ||
        listError ||
        '插件未被 listPlugins 发现：请检查 plugin.json（id 与目录名一致、name、capability、providers、type、entry、workflow）';
    }

    // 5) 硬件适配
    let snapshot = null;
    try {
      snapshot = await getHardware();
    } catch {
      snapshot = null;
    }
    const fit = evaluateHardwareFit({ hardware: manifest?.hardware ?? null }, snapshot);

    // 6) 兼容性
    let compatError = '';
    const compatibility = pub?.compatibility || null;
    if (pub && compatibility && compatibility.supported === false) {
      compatError = `插件与当前应用版本不兼容：${compatibility.reason || '版本范围不匹配'}`;
    }

    const softWarnings = [];
    if (workflow) {
      if (workflow.unknownPlaceholders?.length) {
        softWarnings.push(
          `工作流包含未知占位符：${workflow.unknownPlaceholders.map((p) => `{{${p}}}`).join('、')}（会被原样提交给 ComfyUI；支持：${[...ALLOWED_PLACEHOLDERS].join('、')}）`,
        );
      }
      const common = ['prompt', 'image_name', 'width', 'height', 'mask_name', 'seed'];
      if (!workflow.placeholders?.some((p) => common.includes(p))) {
        softWarnings.push('工作流未使用任何常见占位符（{{prompt}} / {{image_name}} / {{width}} 等），参数将无法注入，工作流会被原样提交');
      }
      if (workflow.placeholders?.includes('mask_name')) {
        const declared = Array.isArray(manifest?.maskRequiredFor) ? manifest.maskRequiredFor : [];
        if (!declared.includes('comfyui')) {
          softWarnings.push(
            '工作流引用 {{mask_name}}，但 manifest.maskRequiredFor 未包含 "comfyui"：未提供遮罩时运行会报错；建议声明 maskRequiredFor:["comfyui"] 或去掉 {{mask_name}}',
          );
        }
      }
      if (workflow.placeholders?.includes('checkpoint') && !manifest?.workflow) {
        softWarnings.push('工作流引用 {{checkpoint}}，但插件未声明 workflow 文件路径');
      }
    }
    if (fit.status === 'insufficient') {
      softWarnings.push(`显卡适配为 insufficient：${fit.message}（安装前需向用户说明并取得确认；不影响插件校验通过）`);
    }
    const allWarnings = uniqueStrings([...softWarnings]).slice(0, 20);
    const error = manifestError || entryError || workflowError || pluginError || compatError;

    return {
      ok: !error && Boolean(pub) && compatibility?.supported !== false,
      pluginId: id,
      discovered: Boolean(pub),
      ...(error ? { error } : {}),
      ...(error && !pub ? { code: 'plugin_invalid' } : {}),
      warnings: allWarnings,
      compatibility,
      hardwareFit: fit,
      workflow,
      workflowRaw,
      plugin: pub
        ? summarizePluginForTool({ ...pub, hardwareFit: fit })
        : null,
    };
  }

  /** 读取插件原始 manifest（用于运行前确定 provider 类型等），错误可读。 */
  async function loadPluginForRun(pluginId) {
    if (!PLUGIN_ID_RE.test(pluginId)) {
      return { ok: false, code: 'invalid_plugin_id', error: `插件 id 非法：${pluginId || '(空)'}` };
    }
    let stat = null;
    try {
      stat = await fs.stat(path.join(pluginsRoot, pluginId));
    } catch {
      stat = null;
    }
    if (!stat || !stat.isDirectory()) {
      return {
        ok: false,
        code: 'plugin_not_found',
        error: `插件不存在：${pluginId}（先调用 moguya_list_plugins 查看可用插件）`,
      };
    }
    const raw = await readRawManifest(pluginId);
    if (!raw) {
      return {
        ok: false,
        code: 'plugin_invalid',
        error: `插件 ${pluginId} 的 plugin.json 不存在或不是有效 JSON（先用 moguya_plugin_validate 检查）`,
      };
    }
    return { ok: true, raw, pluginId };
  }

  function resolveProviderRef(manifest, settings) {
    const type = asText(manifest?.type);
    if (type === 'local-comfyui') {
      // 与 pluginHost.resolveProvider 同一口径的前置校验：给出更明确的 provider_not_configured 错误。
      const cfg = settings?.localComfyui;
      if (!cfg || typeof cfg !== 'object' || (!asText(cfg.baseUrl) && cfg.enabled !== true)) {
        throw new Error('未配置本地 ComfyUI，请到「配置 → 本地 ComfyUI」填写地址并启用');
      }
      if (cfg.enabled === false) {
        throw new Error('本地 ComfyUI 已停用，请到「配置 → 本地 ComfyUI」启用');
      }
      if (!asText(cfg.baseUrl)) {
        throw new Error('本地 ComfyUI 未填写地址，请到「配置 → 本地 ComfyUI」补充');
      }
      return { kind: 'comfyui', id: 'local', type: 'local-comfyui' };
    }
    if (type === 'comfyui') {
      const configs = Array.isArray(settings?.comfyuiConfigs) ? settings.comfyuiConfigs : [];
      const config = configs.find((c) => c && c.enabled !== false && asText(c.baseUrl));
      if (!config) {
        throw new Error('未配置可用的 ComfyUI 连接：请到「配置 → 通用配置 → ComfyUI 连接」添加并启用');
      }
      return { kind: 'comfyui', id: asText(config.id), type: 'comfyui' };
    }
    if (type === 'llm') {
      const models = Array.isArray(settings?.models) ? settings.models : [];
      const capability = asText(manifest?.capability);
      const accepted =
        Array.isArray(manifest?.compatibleModelCapabilities) && manifest.compatibleModelCapabilities.length
          ? manifest.compatibleModelCapabilities.filter((x) => typeof x === 'string')
          : [capability].filter(Boolean);
      const usable = models.filter(
        (model) =>
          model &&
          asText(model.apiUrl) &&
          asText(model.model) &&
          Array.isArray(model.capabilityKeys) &&
          model.capabilityKeys.some((key) => accepted.includes(key)),
      );
      const model = usable[0];
      if (!model) {
        throw new Error(
          `未找到可用的大模型 API 配置（需要能力：${accepted.join('、') || '未知'}）；请到「配置 → 大模型 API」检查并勾选相应能力 tag`,
        );
      }
      return { kind: 'llm', id: asText(model.id), type: 'llm' };
    }
    throw new Error(`不支持的插件类型：${type || '未知'}（只支持 local-comfyui / comfyui / llm）`);
  }

  function runFailureHints(error) {
    const message = String(error || '');
    const hints = [];
    if (/安装不完整|安装检查|安装目录|工作流模板缺失|缺少 \d+ 项/.test(message)) {
      hints.push(
        '插件资源未安装完整：先调用 moguya_plugin_install_status 检查；下载模型/节点前必须先向用户说明体积与许可并取得同意，再调用 moguya_install_plugin（显存不足还需 acknowledgeHardwareWarning:true）。',
      );
    }
    if (/未配置本地 ComfyUI|本地 ComfyUI 已停用|未填写地址|本地 ComfyUI 未填写/.test(message)) {
      hints.push(
        '请用户在蘑菇鸭「配置 → 本地 ComfyUI」填写 ComfyUI 地址并启用（默认 http://127.0.0.1:8188），并确认本地 ComfyUI 已启动。',
      );
    }
    if (/大模型 API|大模型|模型「|未启用.*能力/.test(message)) {
      hints.push('请用户在蘑菇鸭「配置 → 大模型 API」配置可用模型并勾选相应图像能力 tag。');
    }
    if (/未找到所选.*ComfyUI|所选 ComfyUI 连接|ComfyUI 连接/.test(message)) {
      hints.push('请用户在「配置 → 通用配置 → ComfyUI 连接」添加并启用连接。');
    }
    if (/不兼容|版本范围/.test(message)) {
      hints.push('插件与当前应用版本不兼容：检查 plugin.json 的 engines.app / engines.pluginApi。');
    }
    if (/超时|timeout/i.test(message)) {
      hints.push('本地生成可能较慢；可适当提高 options.timeoutMs（最大 3600000，即 60 分钟）后重试。');
    }
    if (/CUDA out of memory|显存|OOM/i.test(message)) {
      hints.push('可能是显存不足：调用 moguya_hardware 查看显卡与插件适配；降低分辨率/步数，或换用显存要求更低的插件。');
    }
    if (/遮罩|mask|涂抹/i.test(message)) {
      hints.push('该插件需要遮罩：用 maskPath（本地绝对路径）或 maskDataUrl 传入黑底白笔触 PNG（白色 = 需要处理/重绘的区域），并确认 manifest.maskRequiredFor 与工作流占位符一致。');
    }
    if (!hints.length) {
      hints.push('可调用 moguya_plugin_install_status / moguya_plugin_validate 检查插件，或 moguya_hardware 查看显卡适配。');
    }
    return hints;
  }

  async function fetchTransparentPixelDataUrl() {
    const png = await sharp({ create: { width: 1, height: 1, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .png()
      .toBuffer();
    return bufferToDataUrl(png, 'image/png');
  }

  // ------------------------------ 工具：状态 / 硬件 / 插件 ------------------------------

  async function toolStatus() {
    let snapshot = null;
    let plugins = [];
    let pluginWarnings = [];
    let projects = [];
    try {
      snapshot = await getHardware();
      const loaded = await loadPluginsWithFit(snapshot);
      plugins = loaded.plugins;
      pluginWarnings = loaded.warnings;
    } catch (error) {
      log?.warn?.(`[moguya-agent] status 读取插件/硬件失败：${errText(error)}`);
    }
    try {
      projects = await runtime.listProjects();
    } catch {
      projects = [];
    }
    const installedCount = plugins.filter((plugin) => isPluginInstalled(plugin)).length;
    const hardware = hardwareSummaryOf(snapshot);
    const webRunning = Boolean(state.web.url);
    const nextSteps = [
      '调用 moguya_hardware 查看本机显卡与每个插件的显存/量化适配（安装/运行本地插件前必看）。',
      '调用 moguya_list_plugins 选择 pluginId；moguya_get_plugin 查看默认参数、安装状态与工作流摘要。',
      '文生图：moguya_create_image（默认 qwen-image-2.1-text-to-image）；编辑图片/项目：moguya_edit_image；导入本地图片：moguya_import_image。',
      '制作插件：moguya_plugin_scaffold → moguya_plugin_write_file → moguya_plugin_validate；安装模型需先获用户同意：moguya_install_plugin → moguya_plugin_install_status。',
      webRunning
        ? 'Web UI 运行中：用 moguya_open_app 返回/打开项目链接。'
        : 'Web UI 未启动：用 moguya_start_web 启动，再用 moguya_open_app 获取项目链接。',
    ];
    const data = {
      ok: true,
      appVersion: APP_VERSION,
      name: '蘑菇鸭',
      rootDir,
      repoRoot: rootDir,
      dataDir,
      pluginsRoot,
      mcpUrl: state.mcpUrl,
      webUrl: webRunning ? state.web.url : webBaseUrl(),
      webRunning,
      webStartedByAgent: state.web.startedByAgent === true,
      hardware,
      counts: {
        plugins: plugins.length,
        installed: installedCount,
        projects: projects.length,
      },
      ...(pluginWarnings.length ? { pluginWarnings: pluginWarnings.slice(0, 10) } : {}),
      nextSteps,
    };
    const lines = [
      `蘑菇鸭 v${APP_VERSION} · MCP 工具 16 个（moguya_*）`,
      `目录：仓库 ${rootDir}；数据 ${dataDir}；插件 ${pluginsRoot}`,
      `MCP：${state.mcpUrl}`,
      `Web：${data.webUrl}（${webRunning ? '运行中' : '未启动，可用 moguya_start_web 启动'}）`,
      `显卡：${hardware.summary}${hardware.vramGb ? `（${hardware.vramGb} GB 显存）` : ''}${hardware.available ? '' : '；未检测到可用显卡，显存未知不触发强制确认'}`,
      `插件：${plugins.length} 个（已安装/可用 ${installedCount} 个）；项目：${projects.length} 个`,
      pluginWarnings.length ? `注意：${pluginWarnings.length} 个插件目录无效或读取告警（详见 structuredContent.pluginWarnings）。` : '',
      '下一步：',
      ...nextSteps.map((step, index) => `${index + 1}. ${step}`),
    ].filter(Boolean);
    return okOutcome(lines.join('\n'), data);
  }

  async function toolHardware(args) {
    const refresh = args?.refresh === true;
    const snapshot = await getHardware({ refresh });
    const { plugins } = await loadPluginsWithFit(snapshot);
    const pluginLines = plugins.map((plugin) => ({
      id: plugin.id,
      name: plugin.name,
      hardwareFit: plugin.hardwareFit,
    }));
    const summary = hardwareSummaryOf(snapshot);
    const data = {
      ok: true,
      ...snapshot,
      hardware: snapshot,
      ...summary,
      primary: snapshot?.primary ?? null,
      gpus: Array.isArray(snapshot?.gpus) ? snapshot.gpus : [],
      plugins: pluginLines,
      generatedAt: Date.now(),
    };
    const lines = [
      `本机显卡：${summary.summary}${summary.vramGb ? `（${summary.vramGb} GB 显存）` : ''}；来源：${summary.source}${refresh ? '（本次强制刷新）' : ''}`,
      ...(summary.warnings.length ? ['警告：', ...summary.warnings.map((w) => `- ${w}`)] : []),
      `插件硬件适配（${pluginLines.length} 个）：`,
      ...pluginLines.map(
        (item) => `- ${item.id} · ${item.name} — ${fitBadge(item.hardwareFit)}：${item.hardwareFit?.message || '未评估'}`,
      ),
      summary.available
        ? '提示：安装/运行本地插件前先看适配结果；insufficient 时安装需向用户说明并取得明确确认。'
        : '提示：未检测到可用显卡（或显存未知）时适配为 unknown，不触发强制确认，但本地 ComfyUI 插件可能无法运行。',
    ];
    return okOutcome(lines.join('\n'), data);
  }

  async function toolListPlugins() {
    const snapshot = await getHardware();
    const { plugins, warnings } = await loadPluginsWithFit(snapshot);
    const rows = plugins.map((plugin) => {
      const fit = plugin.hardwareFit || evaluateHardwareFit(plugin, snapshot);
      const installSummary = summarizeInstallStatus(plugin.installStatus);
      return {
        id: plugin.id,
        name: plugin.name,
        version: plugin.version,
        tags: Array.isArray(plugin.tags) ? plugin.tags : [],
        type: plugin.type,
        capability: plugin.capability,
        capabilityLabel: plugin.capabilityLabel,
        order: Number.isFinite(Number(plugin.order)) ? Number(plugin.order) : null,
        enabled: plugin.enabled !== false,
        installed: isPluginInstalled(plugin),
        quantization: fit.quantization ?? null,
        hardwareFit: fit,
        installStatus: installSummary,
        description: boundText(plugin.description, 300),
      };
    });
    const data = {
      ok: true,
      count: rows.length,
      installedCount: rows.filter((row) => row.installed).length,
      hardwareSummary: hardwareSummaryOf(snapshot),
      plugins: rows,
      ...(warnings.length ? { warnings: warnings.slice(0, 20) } : {}),
      generatedAt: Date.now(),
    };
    const lines = [
      `共 ${rows.length} 个插件（已安装/可用 ${data.installedCount} 个）；显卡：${data.hardwareSummary.summary}`,
      ...(warnings.length ? [`注意：${warnings.length} 个插件目录无效或读取告警（详见 warnings）。`] : []),
      ...rows.map((row) => {
        const installText = row.installed
          ? '已安装/可用'
          : row.installStatus?.error
            ? `安装检查未通过：${boundText(row.installStatus.error, 140)}`
            : `未安装：缺 ${row.installStatus?.missingCount ?? 0} 项${
                row.installStatus?.missingBytes ? `，约 ${humanBytes(row.installStatus.missingBytes)}` : ''
              }`;
        return `- ${row.id} · ${row.name}${row.enabled ? '' : '（已禁用）'} — ${fitBadge(row.hardwareFit)}（量化 ${row.quantization || '未声明'}）；${installText}`;
      }),
      '用 moguya_get_plugin 查看单个插件的默认参数/模型/工作流摘要；moguya_hardware 查看显存适配详情。',
    ];
    return okOutcome(lines.join('\n'), data);
  }

  async function toolGetPlugin(args) {
    const pluginId = asText(args.pluginId);
    if (!PLUGIN_ID_RE.test(pluginId)) {
      return failOutcome(`插件 id 非法：${pluginId || '(空)'}`, { code: 'invalid_plugin_id', pluginId });
    }
    let snapshot = null;
    try {
      snapshot = await getHardware();
    } catch {
      snapshot = null;
    }
    const { plugins } = await loadPluginsWithFit(snapshot);
    const pub = plugins.find((plugin) => plugin.id === pluginId);
    const raw = await readRawManifest(pluginId);
    if (!pub || !raw) {
      const validation = await validatePluginDetailed(pluginId);
      return failOutcome(validation.error || `插件不存在或无效：${pluginId}`, {
        code: validation.code || 'plugin_not_found',
        pluginId,
        validation: compactValidation(validation),
      });
    }
    const fit = pub.hardwareFit || evaluateHardwareFit({ hardware: raw.hardware ?? null }, snapshot);
    const installed = isPluginInstalled(pub);
    const installSummary = summarizeInstallStatus(pub.installStatus);

    const rawInstall = isPlainObject(raw.install) ? raw.install : isPlainObject(pub.install) ? pub.install : {};
    const modelsRaw = (Array.isArray(rawInstall.models) ? rawInstall.models : []).filter(isPlainObject);
    const modelPaths = modelsRaw.map((m) => asText(m.path)).filter(Boolean);
    const models = {
      count: modelsRaw.length,
      totalBytes: modelsRaw.reduce((sum, m) => sum + (Number.isFinite(Number(m.sizeBytes)) ? Number(m.sizeBytes) : 0), 0),
      ...(modelsRaw.length <= 30
        ? {
            paths: modelPaths,
            items: modelsRaw.map((m) => ({
              id: asText(m.id) || null,
              name: asText(m.name) || asText(m.path) || '模型文件',
              kind: asText(m.kind) || null,
              path: asText(m.path) || null,
              sizeBytes: Number.isFinite(Number(m.sizeBytes)) ? Number(m.sizeBytes) : 0,
              required: m.required !== false,
            })),
          }
        : { note: `共 ${modelsRaw.length} 个模型文件，路径清单已省略（>30）；可用 moguya_plugin_install_status 查看缺失项` }),
    };
    const packsRaw = (Array.isArray(rawInstall.customNodes) ? rawInstall.customNodes : []).filter(isPlainObject);
    const customNodes = {
      packCount: packsRaw.length,
      fileCount: packsRaw.reduce((sum, pack) => sum + (Array.isArray(pack.files) ? pack.files.length : 0), 0),
      packs: packsRaw.slice(0, 30).map((pack) => ({
        id: asText(pack.id),
        name: asText(pack.name),
        target: asText(pack.target),
        repo: asText(pack.repo) || null,
        commit: asText(pack.commit) || null,
        fileCount: Array.isArray(pack.files) ? pack.files.length : 0,
      })),
    };
    const methods = (Array.isArray(rawInstall.methods) ? rawInstall.methods : [])
      .filter(isPlainObject)
      .slice(0, 20)
      .map((method, index) => ({
        id: asText(method.id) || `method-${index + 1}`,
        label: boundText(asText(method.label) || '安装/使用方法', 200),
        ...(asText(method.description) ? { description: boundText(asText(method.description), 800) } : {}),
        ...(asText(method.where) ? { where: asText(method.where) } : {}),
        ...(Array.isArray(method.steps)
          ? { steps: method.steps.filter((s) => typeof s === 'string' && s.trim()).slice(0, 12).map((s) => boundText(s.trim(), 500)) }
          : {}),
      }));
    const notes = (Array.isArray(rawInstall.notes) ? rawInstall.notes : [])
      .filter((n) => typeof n === 'string' && n.trim())
      .slice(0, 30)
      .map((n) => boundText(n.trim(), 800));
    const installWorkflow = isPlainObject(rawInstall.workflow)
      ? {
          id: asText(rawInstall.workflow.id) || null,
          name: asText(rawInstall.workflow.name) || null,
          source: asText(rawInstall.workflow.source) || null,
          target: asText(rawInstall.workflow.target) || null,
          note: asText(rawInstall.workflow.note) ? boundText(asText(rawInstall.workflow.note), 500) : null,
        }
      : null;

    let workflow = { path: asText(raw.workflow) || null, nodeCount: 0, classes: [], placeholders: [], unknownPlaceholders: [] };
    let workflowRaw = null;
    if (asText(raw.workflow)) {
      try {
        const wfPath = path.resolve(pluginsRoot, pluginId, asText(raw.workflow));
        const rawText = await fs.readFile(wfPath, 'utf8');
        const parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
        const inspected = inspectWorkflowObject(parsed);
        if (inspected.ok) {
          workflow = { path: asText(raw.workflow), ...inspected.info };
          workflowRaw = parsed;
        } else {
          workflow = { path: asText(raw.workflow), nodeCount: 0, classes: [], placeholders: [], unknownPlaceholders: [], error: inspected.error };
        }
      } catch (error) {
        workflow = { path: asText(raw.workflow), nodeCount: 0, classes: [], placeholders: [], unknownPlaceholders: [], error: `读取或解析工作流失败：${errText(error)}` };
      }
    }

    const defaults = isPlainObject(pub.defaults) ? pub.defaults : {};
    const ui = isPlainObject(pub.ui) ? pub.ui : {};
    const rawHardware = isPlainObject(raw.hardware) ? raw.hardware : null;
    const data = {
      ok: true,
      pluginId,
      id: pluginId,
      name: pub.name,
      version: pub.version,
      description: boundText(pub.description, 4000),
      tags: Array.isArray(pub.tags) ? pub.tags : [],
      type: pub.type,
      capability: pub.capability,
      capabilityLabel: pub.capabilityLabel,
      order: Number.isFinite(Number(pub.order)) ? Number(pub.order) : null,
      enabled: pub.enabled !== false,
      installed,
      installStatus: installSummary,
      hardware: rawHardware,
      hardwareFit: fit,
      defaults,
      ui,
      compatibility: pub.compatibility || null,
      workflow,
      install: {
        models,
        customNodes,
        workflow: installWorkflow,
        methods,
        notes,
      },
      ...(args.includeWorkflow === true ? { workflowRaw, workflowPath: asText(raw.workflow) || null } : {}),
      generatedAt: Date.now(),
    };
    if (args.includeWorkflow === true && workflowRaw === null) {
      data.workflowRaw = null;
    }
    const installLine = installed
      ? '已安装/可用'
      : `未安装完整：缺 ${installSummary?.missingCount ?? 0} 项${
          installSummary?.missingBytes ? `，约 ${humanBytes(installSummary.missingBytes)}` : ''
        }${installSummary?.error ? `（${boundText(installSummary.error, 160)}）` : ''}`;
    const lines = [
      `插件 ${pub.name}（${pluginId}）v${pub.version} · ${pub.type} · ${pub.capabilityLabel || pub.capability}（${pub.capability}）`,
      `描述：${boundText(pub.description, 300)}`,
      `显卡适配：${fitBadge(fit)} — ${fit.message}`,
      `安装状态：${installLine}${installSummary?.installDir ? `；安装目录 ${installSummary.installDir}` : ''}`,
      `工作流：${workflow.nodeCount} 个节点${workflow.classes?.length ? `（${workflow.classes.slice(0, 12).join('、')}）` : ''}${workflow.error ? `；错误：${workflow.error}` : ''}`,
      `默认参数：${Object.keys(defaults).length ? JSON.stringify(defaults).slice(0, 400) : '（无）'}`,
      `模型：${models.count} 个${models.totalBytes ? `，约 ${humanBytes(models.totalBytes)}` : ''}；自定义节点包：${customNodes.packCount} 个/${customNodes.fileCount} 个文件；安装工作流：${installWorkflow?.target || '无'}`,
      ...(methods.length ? ['安装/使用方法：', ...methods.map((m) => `- ${m.label}${m.description ? `：${boundText(m.description, 120)}` : ''}`)] : []),
      ...(notes.length ? [`注意事项（前 ${Math.min(notes.length, 4)} 条，共 ${notes.length} 条）：`, ...notes.slice(0, 4).map((n) => `- ${boundText(n, 220)}`)] : []),
      args.includeWorkflow === true
        ? '已按 includeWorkflow:true 返回原始工作流（structuredContent.workflowRaw）。'
        : '原始工作流未返回（需要时传 includeWorkflow:true）。',
      installed
        ? '可调用 moguya_edit_image / moguya_create_image 使用它（需本地 ComfyUI 已启动并配置）。'
        : '如需安装：先确认硬件适配与下载体积/许可并征得用户同意，再调用 moguya_install_plugin（显存不足需 acknowledgeHardwareWarning:true）。',
    ];
    return okOutcome(lines.join('\n'), data);
  }

  async function toolInstallPlugin(args) {
    const pluginId = asText(args.pluginId);
    if (!PLUGIN_ID_RE.test(pluginId)) {
      return failOutcome(`插件 id 非法：${pluginId || '(空)'}`, { code: 'invalid_plugin_id', pluginId });
    }
    const ack = args.acknowledgeHardwareWarning === true;
    const snapshot = await getHardware();
    const { plugins } = await loadPluginsWithFit(snapshot);
    const plugin = plugins.find((p) => p.id === pluginId);
    if (!plugin) {
      const validation = await validatePluginDetailed(pluginId);
      return failOutcome(validation.error || `插件不存在或无效：${pluginId}`, {
        code: validation.code || 'plugin_not_found',
        pluginId,
        validation: compactValidation(validation),
      });
    }
    const fit = plugin.hardwareFit || evaluateHardwareFit({ hardware: null }, snapshot);

    // 1) 先做显存门槛：不匹配且未确认 → 绝不做安装检查/下载。
    if (fit.status === 'insufficient' && !ack) {
      const text = [
        `显卡不匹配，已阻止安装：${fit.message}`,
        `本机显卡：${snapshot?.summary || '未知'}。`,
        '请先向用户说明“本机显存低于插件最低要求、当前量化版本很可能无法运行”，并确认用户仍要继续；用户明确同意后，再调用 moguya_install_plugin 并传 acknowledgeHardwareWarning:true。不要替用户确认。',
        '（本次未启动任何下载/安装任务。）',
      ].join('\n');
      return failOutcome(text, {
        code: 'hardware_mismatch',
        pluginId,
        acknowledgeRequired: true,
        hardwareFit: fit,
        hardware: hardwareSummaryOf(snapshot),
      });
    }

    // 2) 检查安装状态
    let check;
    try {
      check = await checkPluginInstall({
        pluginsRoot,
        pluginId,
        getSettings: runtime.getSettings,
      });
    } catch (error) {
      check = { ok: false, error: errText(error), applicable: true };
    }
    if (!check || check.ok !== true) {
      return failOutcome(`无法检查插件安装状态：${check?.error || '未知错误'}`, {
        code: 'install_check_failed',
        pluginId,
        hardwareFit: fit,
        installStatus: summarizeInstallStatus(check),
      });
    }
    if (check.installed === true) {
      const data = {
        ok: true,
        pluginId,
        alreadyInstalled: true,
        started: false,
        job: null,
        hardwareFit: fit,
        installStatus: summarizeInstallStatus(check),
      };
      return okOutcome(
        `插件 ${plugin.name}（${pluginId}）已安装完整，无需下载。可用 moguya_edit_image / moguya_create_image 运行（需本地 ComfyUI 已启动并配置）。`,
        data,
      );
    }
    if (check.canInstall !== true) {
      const missing = summarizeInstallStatus(check);
      return failOutcome(
        `无法自动安装 ${pluginId}：缺少下载地址或工作流模板（缺失 ${missing?.missingCount ?? 0} 项，约 ${humanBytes(missing?.missingBytes)}）。请检查 plugin.json 的 install.models / customNodes / workflow 声明。`,
        { code: 'cannot_install', pluginId, hardwareFit: fit, installStatus: missing },
      );
    }

    // 3) 启动后台安装（低级安装器自身也会做硬件门槛；这里传 hardware + ack，双重保障）。
    let result;
    try {
      result = await startPluginInstall({
        pluginsRoot,
        pluginId,
        getSettings: runtime.getSettings,
        log,
        hardware: snapshot,
        acknowledgeHardwareWarning: ack,
      });
    } catch (error) {
      result = { ok: false, error: errText(error) };
    }
    if (!result || result.ok !== true) {
      const message = result?.error || '启动安装任务失败';
      const isHardware = /显存|硬件|hardware|acknowledge/i.test(message);
      return failOutcome(`启动安装失败：${message}`, {
        code: isHardware ? 'hardware_mismatch' : 'install_failed',
        pluginId,
        error: message,
        hardwareFit: fit,
        ...(isHardware ? { acknowledgeRequired: true } : {}),
      });
    }
    if (result.alreadyInstalled === true) {
      return okOutcome(`插件 ${plugin.name}（${pluginId}）已安装完整，无需下载。`, {
        ok: true,
        pluginId,
        alreadyInstalled: true,
        started: false,
        job: null,
        hardwareFit: fit,
        installStatus: summarizeInstallStatus(check),
      });
    }
    const job = summarizeJob(result.job);
    const data = {
      ok: true,
      pluginId,
      started: job?.state === 'running' || result.alreadyRunning === true,
      alreadyInstalled: false,
      alreadyRunning: result.alreadyRunning === true,
      acknowledgedHardwareWarning: fit.status === 'insufficient' ? ack : undefined,
      job,
      hardwareFit: fit,
      installStatus: summarizeInstallStatus(check),
    };
    if (data.acknowledgedHardwareWarning === undefined) delete data.acknowledgedHardwareWarning;
    const lines = [
      `已启动后台安装：${plugin.name}（${pluginId}）${result.alreadyRunning ? '（复用进行中的任务）' : ''}。`,
      `待下载 ${data.installStatus?.missingCount ?? 0} 项，约 ${humanBytes(data.installStatus?.missingBytes)}；安装目录：${data.installStatus?.installDir || '（未配置）'}。`,
      `硬件适配：${fitBadge(fit)} — ${fit.message}`,
      ...(fit.status === 'insufficient' && ack ? ['已按用户确认，在显存不足的情况下继续安装。'] : []),
      '下载在后台进行；请用 moguya_plugin_install_status 轮询进度（state=done/error），完成后确认本地 ComfyUI 已启动并可加载新模型/节点。',
    ];
    return okOutcome(lines.join('\n'), data);
  }

  async function toolPluginInstallStatus(args) {
    const pluginId = asText(args.pluginId);
    if (!PLUGIN_ID_RE.test(pluginId)) {
      return failOutcome(`插件 id 非法：${pluginId || '(空)'}`, { code: 'invalid_plugin_id', pluginId });
    }
    let dirStat = null;
    try {
      dirStat = await fs.stat(path.join(pluginsRoot, pluginId));
    } catch {
      dirStat = null;
    }
    if (!dirStat || !dirStat.isDirectory()) {
      return failOutcome(`插件不存在：plugins/${pluginId}/（先调用 moguya_list_plugins 查看可用插件）`, {
        code: 'plugin_not_found',
        pluginId,
      });
    }
    const job = summarizeJob(getPluginInstallJob(pluginId));
    let check;
    try {
      check = await checkPluginInstall({ pluginsRoot, pluginId, getSettings: runtime.getSettings });
    } catch (error) {
      check = { ok: false, error: errText(error), applicable: true };
    }
    if (!check || check.ok !== true) {
      // 查询本身成功：把“无法检查安装状态”的原因作为状态返回（便于轮询/诊断），而不是让整个状态查询失败。
      const errorText = check?.error || '未知错误';
      const data = {
        ok: true,
        pluginId,
        installed: false,
        checkOk: false,
        error: errorText,
        installStatus: summarizeInstallStatus(check),
        missing: [],
        job,
        checkedAt: Date.now(),
      };
      const lines = [
        `插件 ${pluginId}：无法检查安装状态 — ${errorText}`,
        job
          ? `安装任务：state=${job.state}${job.phase ? `，phase=${job.phase}` : ''}；进度 ${job.percent}%（${humanBytes(job.doneBytes)} / ${humanBytes(job.totalBytes)}）${job.current ? `；当前：${job.current.name}` : ''}${job.error ? `；错误：${job.error}` : ''}`
          : '安装任务：当前没有进行中/最近一次安装任务（null）。',
        '请根据错误修正配置/插件后重试（例如填写本地 ComfyUI 安装目录，或修复 plugin.json）。',
      ];
      return okOutcome(lines.join('\n'), data);
    }
    const missing = (Array.isArray(check.missing) ? check.missing : []).slice(0, 40).map((item) => ({
      id: asText(item.id),
      kind: asText(item.kind),
      name: asText(item.name),
      sizeBytes: Number.isFinite(Number(item.sizeBytes)) ? Number(item.sizeBytes) : 0,
      required: item.required !== false,
      ...(item.missingReason ? { missingReason: boundText(String(item.missingReason), 200) } : {}),
    }));
    const data = {
      ok: true,
      pluginId,
      installed: check.installed === true,
      checkOk: true,
      installStatus: summarizeInstallStatus(check),
      missing,
      job,
      checkedAt: Date.now(),
    };
    const status = data.installStatus;
    const lines = [
      `插件 ${pluginId}：${data.installed ? '已安装完整' : `未安装完整（缺 ${status?.missingCount ?? 0} 项，约 ${humanBytes(status?.missingBytes)}）`}。`,
      ...(status?.installDir ? [`安装目录：${status.installDir}`] : []),
      ...(status?.error ? [`检查错误：${status.error}`] : []),
      ...(missing.length
        ? [`缺失项（前 ${Math.min(missing.length, 8)} 个，共 ${status?.missingCount ?? missing.length} 项）：`, ...missing.slice(0, 8).map((m) => `- [${m.kind}] ${m.name}（${humanBytes(m.sizeBytes)}）${m.missingReason ? `：${m.missingReason}` : ''}`)]
        : []),
      job
        ? `安装任务：state=${job.state}${job.phase ? `，phase=${job.phase}` : ''}；进度 ${job.percent}%（${humanBytes(job.doneBytes)} / ${humanBytes(job.totalBytes)}）${job.current ? `；当前：${job.current.name}` : ''}${job.error ? `；错误：${job.error}` : ''}`
        : '安装任务：当前没有进行中/最近一次安装任务（null）。',
      data.installed
        ? '插件已安装完整，可运行 moguya_edit_image / moguya_create_image。'
        : '需要安装时：先确认用户同意（含下载体积/许可/显存适配），再调用 moguya_install_plugin（显存不足需 acknowledgeHardwareWarning:true）。',
    ];
    return okOutcome(lines.join('\n'), data);
  }

  // ------------------------------ 工具：插件制作 ------------------------------

  async function nextPluginOrder() {
    let entries = [];
    try {
      entries = await fs.readdir(pluginsRoot, { withFileTypes: true });
    } catch {
      return 1;
    }
    let max = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
      const raw = await readRawManifest(entry.name);
      const order = Number(raw?.order);
      if (Number.isFinite(order) && order > max) max = order;
    }
    return Math.max(1, Math.min(9999, Math.floor(max) + 1));
  }

  function buildScaffoldIndexSource(id) {
    return [
      '/**',
      ' * Moguya 插件入口骨架（由 moguya_plugin_scaffold 生成）。',
      ' *',
      ' * 约定：execute(ctx) 调用宿主注入的 provider.runWorkflow，返回 { image: dataUrl }。',
      ' * 只使用 ctx 提供的 provider / options / workflowTemplate；不要直接 fetch、读文件或起进程。',
      ' */',
      `export const id = '${id}';`,
      '',
      'export async function execute(ctx) {',
      '  const { provider, image, mask, prompt, negativePrompt, options, workflowTemplate } = ctx;',
      "  if (!provider || provider.kind !== 'comfyui') {",
      "    throw new Error('该插件是本地 ComfyUI 插件，只支持 comfyui 后端');",
      '  }',
      '  if (!workflowTemplate || !String(workflowTemplate).trim()) {',
      "    throw new Error('缺少 ComfyUI 工作流模板（plugin.json 的 workflow 字段）');",
      '  }',
      '  // 默认透传骨架：LoadImage → SaveImage；替换为真实工作流后按需传更多参数。',
      '  const out = await provider.runWorkflow({',
      '    image,',
      '    mask: mask || null,',
      '    workflowTemplate: (options && options.workflow) || workflowTemplate,',
      '    prompt,',
      '    negativePrompt: negativePrompt || \'\',',
      '    seed: options?.seed,',
      '    steps: options?.steps,',
      '    cfg: options?.cfg,',
      '    denoise: options?.denoise,',
      '    targetWidth: options?.width,',
      '    targetHeight: options?.height,',
      '    timeoutMs: options?.timeoutMs,',
      '  });',
      '  return { image: out.image, providerMeta: out.meta || {} };',
      '}',
      '',
    ].join('\n');
  }

  function buildScaffoldReadme({ id, name, description, workflowIsCustom, hardware }) {
    const lines = [
      `# ${name}（${id}）`,
      '',
      description,
      '',
      `> 本目录由蘑菇鸭 MCP 工具 \`moguya_plugin_scaffold\` 生成，是一个可工作的起始骨架；请用真实工作流/入口替换后再发布。`,
      '',
      '## 文件',
      '',
      '- `plugin.json`：插件清单（类型固定为 `local-comfyui`，provider `comfyui`；含 `hardware` 显存/量化声明、`install` 安装计划）。',
      '- `index.mjs`：插件入口 `execute(ctx)`，调用宿主注入的 `provider.runWorkflow(...)` 并返回 `{ image }`。',
      `- \`workflows/${id}.api.json\`：ComfyUI **API 格式**工作流（节点 id → \`{ class_type, inputs }\`）。${workflowIsCustom ? '已使用 scaffold 传入的自定义工作流。' : '当前是 LoadImage → SaveImage 的透传骨架，仅用于验证插件能被发现/加载/运行。'}`,
      '- `README.md`：本说明。',
      '',
      '## 如何替换为真实工作流',
      '',
      '1. 在 ComfyUI 中搭好流程，使用「Save (API Format)」导出 API 工作流 JSON（不是界面 workflow 格式）。',
      `2. 用 MCP 工具 \`moguya_plugin_write_file({ pluginId: "${id}", path: "workflows/${id}.api.json", content: <JSON 字符串> })\` 覆盖工作流（JSON 会先解析校验）。`,
      '3. 工作流里可用的占位符（字符串值中写 `{{name}}`，运行时会替换）：',
      '',
      '| 占位符 | 来源 |',
      '| --- | --- |',
      '| `{{image_name}}` | 输入图片上传到 ComfyUI 后的文件名（LoadImage） |',
      '| `{{mask_name}}` | 遮罩上传后的文件名（LoadImageMask；必须提供遮罩，并在 `maskRequiredFor` 声明 `"comfyui"`） |',
      '| `{{prompt}}` / `{{negative_prompt}}` | 提示词 / 负面提示词 |',
      '| `{{width}}` / `{{height}}` | 输入图尺寸；传 `options.width` / `options.height`（targetWidth/targetHeight）时用其值 |',
      '| `{{seed}}` / `{{steps}}` / `{{cfg}}` / `{{denoise}}` | 采样参数（来自 `defaults`、插件配置或 `moguya_edit_image.options`） |',
      '| `{{checkpoint}}` | 仅当工作流引用时由 ComfyUI checkpoint 列表解析（默认取连接配置或第一个可用） |',
      '| `{{filename_prefix}}` | 固定为 `moguya_watermark` |',
      '',
      '4. 若新工作流需要额外模型/自定义节点，在 `plugin.json` 的 `install` 里声明 `models[]`（`path`/`url`/`sizeBytes`/`sha256`）、`customNodes[]` 与 `workflow`；不要编造大小或校验和。',
      '5. 用 `moguya_plugin_validate({ pluginId })` 自检：`listPlugins` 能否发现、JSON/入口/工作流、占位符与 `hardwareFit`。',
      '',
      '## 安装与运行',
      '',
      '- **配置**：用户需要在蘑菇鸭「配置 → 本地 ComfyUI」填写 ComfyUI 安装目录（如 `C:\\ComfyUI`）并启用本地 ComfyUI 地址；ComfyUI 需已启动。',
      '- **为什么需要安装**：骨架的 `plugin.json` 声明了 `install.workflow`（把随附工作流复制到 `user/default/workflows/moguya/`）。`runPlugin` 会做安装检查：`installDir` 未配置或工作流未复制时，运行会提示“插件安装不完整”。',
      `  - 先调用 \`moguya_plugin_install_status({ pluginId: "${id}" })\` 查看缺失项；确认用户同意后调用 \`moguya_install_plugin({ pluginId: "${id}" })\`（本骨架只缺工作流，不下载模型；若添加了模型/节点则可能下载数 GB～数十 GB，必须先获用户同意；显存不足还需 \`acknowledgeHardwareWarning:true\`）。`,
      '- **不想走安装流程？** 如果只是本地验证透传骨架，可按需删除 `plugin.json` 中的 `install.workflow`（或用 `moguya_plugin_write_file` 重写 `plugin.json`）——没有 `install` 计划时 `runPlugin` 不做安装检查。真实插件建议保留 `install.workflow`。',
      '- **运行**：',
      `  - 编辑/项目图层：\`moguya_edit_image({ pluginId: "${id}", projectId: "img_...", prompt: "..." })\` 或传 \`imagePath\`；`,
      `  - 若做成文生图插件：\`moguya_create_image({ prompt: "...", pluginId: "${id}", width: 1024, height: 1024 })\`（入口需读取 \`options.width/height\` 并作为 targetWidth/targetHeight 传给 provider）。`,
      '- 运行前建议先 `moguya_hardware` 查看显存适配；`insufficient` 时必须先向用户说明。',
      '',
      '## 显存/量化声明',
      '',
      hardware
        ? `当前 \`hardware\`：\`${JSON.stringify(hardware)}\`。请确保 \`minVramGb\` / \`recommendedVramGb\` / \`quantization\` 与实际权重一致（这是安装前显存门槛与提示的依据）。`
        : '脚手架未传 `hardware`（适配状态为 `unknown`，不触发强制确认）。请在 `plugin.json` 中补充 `hardware: { quantization, label, minVramGb, recommendedVramGb, notes }`，否则安装前无法给出量化/显存匹配判定。',
      '',
      '## 安全与限制',
      '',
      '- 插件代码由宿主以本地 Node ESM 加载，拥有与应用相同的权限：只运行可信来源的插件；Agent 改写后的代码在运行前应人工审查。',
      '- 插件不要直接 `fetch`、读文件、起子进程；只通过 `ctx.provider` 调用 ComfyUI / 大模型 API。',
      '- `moguya_plugin_write_file` 只能写本目录内的 `.json/.mjs/.js/.cjs/.md/.txt/.yaml/.yml/.svg`，拒绝绝对路径、`..`、`node_modules` 与符号链接越界；不提供删除或执行能力。',
      '- 模型/工作流/自定义节点来自第三方的，请在 `source` 与 `install.notes` 写明来源与许可；安装前向用户说明下载体积与许可。',
      '',
    ];
    return lines.join('\n');
  }

  async function toolScaffold(args) {
    const id = asText(args.id);
    if (!PLUGIN_ID_RE.test(id)) {
      return failOutcome(
        `插件 id 非法：${id || '(空)'}；必须匹配 ^[a-z0-9][a-z0-9.-]{0,63}$（小写字母/数字/点/连字符，不能以点/连字符开头）`,
        { code: 'invalid_plugin_id' },
      );
    }
    const name = asText(args.name);
    const description = asText(args.description);
    if (!name) return failOutcome('缺少插件名称 name', { code: 'invalid_params' });
    if (!description) return failOutcome('缺少插件描述 description', { code: 'invalid_params' });
    if (name.length > 120) return failOutcome('name 过长（上限 120 字符）', { code: 'invalid_params' });
    if (description.length > 4000) return failOutcome('description 过长（上限 4000 字符）', { code: 'invalid_params' });
    const prompt = asText(args.prompt);
    if (prompt.length > 4000) return failOutcome('prompt 过长（上限 4000 字符）', { code: 'invalid_params' });
    const capability = asText(args.capability) || 'custom';
    if (!/^[a-z0-9_][a-z0-9_-]{0,63}$/i.test(capability)) {
      return failOutcome('capability 只能包含字母/数字/下划线/连字符（如 image_edit、remove_watermark）', {
        code: 'invalid_params',
      });
    }
    const capabilityLabel = asText(args.capabilityLabel) || (asText(args.capability) ? capability : name);
    if (capabilityLabel.length > 80) return failOutcome('capabilityLabel 过长（上限 80 字符）', { code: 'invalid_params' });
    const rawTags = Array.isArray(args.tags) ? args.tags : [];
    if (rawTags.some((tag) => typeof tag !== 'string')) {
      return failOutcome('tags 必须是字符串数组', { code: 'invalid_params' });
    }
    const tags = uniqueStrings([
      capabilityLabel,
      ...rawTags.map((tag) => boundText(tag.trim(), 40)),
    ]).slice(0, 20);

    // hardware（可选）：归一化后写回；空对象视为未提供。
    let hardware = null;
    if (args.hardware !== undefined && args.hardware !== null) {
      const normalized = normalizeHardwareSpec(args.hardware);
      if (normalized) {
        hardware = {
          quantization: boundText(normalized.quantization || 'unknown', 32),
          label: boundText(normalized.label || normalized.quantization || 'unknown', 160),
          ...(normalized.minVramGb !== null ? { minVramGb: normalized.minVramGb } : {}),
          ...(normalized.recommendedVramGb !== null ? { recommendedVramGb: normalized.recommendedVramGb } : {}),
          ...(normalized.notes ? { notes: boundText(normalized.notes, 2000) } : {}),
        };
      }
    }

    // workflow（可选）
    let workflow = null;
    let workflowIsCustom = false;
    if (args.workflow !== undefined && args.workflow !== null) {
      let candidate = args.workflow;
      if (typeof candidate === 'string') {
        const text = candidate.trim();
        if (!text) return failOutcome('workflow 字符串为空', { code: 'invalid_workflow' });
        try {
          candidate = JSON.parse(text);
        } catch (error) {
          return failOutcome(`workflow 不是有效 JSON：${errText(error)}`, { code: 'invalid_workflow' });
        }
      }
      const inspected = inspectWorkflowObject(candidate);
      if (!inspected.ok) {
        return failOutcome(`workflow 无效：${inspected.error}`, { code: 'invalid_workflow' });
      }
      workflow = candidate;
      workflowIsCustom = true;
    } else {
      workflow = {
        '1': {
          class_type: 'LoadImage',
          inputs: { image: '{{image_name}}' },
        },
        '2': {
          class_type: 'SaveImage',
          inputs: {
            images: ['1', 0],
            filename_prefix: `moguya_${id}`,
          },
        },
      };
    }

    const pluginDir = path.join(pluginsRoot, id);
    let order;
    if (args.order !== undefined && args.order !== null) {
      if (!Number.isInteger(args.order) || args.order < 1 || args.order > 9999) {
        return failOutcome('order 必须是 1–9999 的整数', { code: 'invalid_params' });
      }
      order = args.order;
    } else {
      order = await nextPluginOrder();
    }

    await fs.mkdir(pluginsRoot, { recursive: true });
    let createdDir = false;
    try {
      await fs.mkdir(pluginDir, { recursive: false });
      createdDir = true;
    } catch (error) {
      if (error && error.code === 'EEXIST') {
        return failOutcome(`插件目录已存在：plugins/${id}/（不会覆盖已有插件；请用 moguya_plugin_write_file 修改，或换一个 id）`, {
          code: 'plugin_exists',
          pluginId: id,
        });
      }
      return failOutcome(`创建插件目录失败：${errText(error)}`, { code: 'scaffold_failed' });
    }

    const workflowRel = `workflows/${id}.api.json`;
    const manifest = {
      id,
      name,
      version: '0.1.0',
      order,
      description,
      capability,
      capabilityLabel,
      tags,
      type: 'local-comfyui',
      providers: ['comfyui'],
      maskRequiredFor: [],
      entry: 'index.mjs',
      workflow: workflowRel,
      engines: { app: '>=0.1.0 <0.3.0', pluginApi: 1 },
      ...(hardware ? { hardware } : {}),
      defaults: {
        prompt: prompt || 'Describe the desired edit or generation result in detail.',
        preserveSize: true,
        steps: 20,
        cfg: 7,
        denoise: 1,
      },
      ui: {
        imageLayerTool: true,
        projectEntry: true,
        hideAdvancedParams: true,
      },
      install: {
        kind: 'local-comfyui',
        models: [],
        workflow: {
          id: `${id}-api-workflow`,
          name: `${name} · API 工作流`,
          source: workflowRel,
          target: `user/default/workflows/moguya/${id}.api.json`,
          note: '脚手架随附工作流；安装时复制到本地 ComfyUI 的 user/default/workflows/moguya/。替换为真实工作流后请同步更新此说明。',
        },
        methods: [
          {
            id: 'auto-install',
            label: '通过蘑菇鸭安装工作流/模型（moguya_install_plugin）',
            where: 'local-comfyui',
            description:
              '先在「配置 → 本地 ComfyUI」填写 ComfyUI 安装目录；Agent 调用 moguya_plugin_install_status 检查，确认用户同意后调用 moguya_install_plugin 复制工作流/下载缺失模型。',
            steps: [
              '在蘑菇鸭「配置 → 本地 ComfyUI」填写 ComfyUI 安装目录并保存',
              '调用 moguya_plugin_install_status 查看缺失项与下载体积',
              '先向用户说明下载体积/许可/显存适配并取得同意，再调用 moguya_install_plugin',
              '等待状态变为 done 后，确认本地 ComfyUI 已启动并可加载新模型/节点',
            ],
          },
          {
            id: 'manual-install',
            label: '手动准备（不使用自动安装）',
            where: 'comfyui',
            description:
              '自行把工作流/模型/自定义节点放入 ComfyUI 安装目录；或对纯透传骨架移除 install.workflow 后直接运行（不需要安装检查）。',
            steps: [
              `把 workflows/${id}.api.json 复制到 <ComfyUI>/user/default/workflows/moguya/`,
              '按需把模型/自定义节点放入对应目录',
              '调用 moguya_plugin_validate 自检，再用 moguya_edit_image 运行',
            ],
          },
        ],
        notes: [
          '本目录是 moguya_plugin_scaffold 生成的起始骨架；默认工作流为 LoadImage → SaveImage 透传，仅用于验证发现/加载/运行链路。请替换为真实工作流并完善 index.mjs。',
          '骨架声明了 install.workflow：运行前需要工作流已安装（或按 README 说明移除 install 计划后直接运行）。',
          '若添加模型/自定义节点，请如实填写 sizeBytes/sha256 与来源/许可；下载数 GB～数十 GB 前必须征得用户同意，显存不足（insufficient）还需 acknowledgeHardwareWarning:true。',
        ],
      },
    };

    const filesToWrite = [
      { rel: 'plugin.json', content: `${JSON.stringify(manifest, null, 2)}\n` },
      { rel: 'index.mjs', content: buildScaffoldIndexSource(id) },
      { rel: workflowRel, content: `${JSON.stringify(workflow, null, 2)}\n` },
      {
        rel: 'README.md',
        content: buildScaffoldReadme({ id, name, description, workflowIsCustom, hardware }),
      },
    ];
    const files = [];
    try {
      for (const file of filesToWrite) {
        const target = path.join(pluginDir, ...file.rel.split('/'));
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, file.content, 'utf8');
        files.push(file.rel);
      }
    } catch (error) {
      // 只清理本次新建的目录（已确认 pluginDir 位于 pluginsRoot 内且由 mkdir 新建）。
      if (createdDir) {
        try {
          await fs.rm(pluginDir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
      return failOutcome(`写入脚手架文件失败：${errText(error)}`, { code: 'scaffold_failed', pluginId: id });
    }

    const validation = await validatePluginDetailed(id);
    const nextSteps = [
      `用 moguya_plugin_write_file({ pluginId: "${id}", path: "workflows/${id}.api.json", content: <ComfyUI API JSON> }) 替换为真实工作流（可用 {{image_name}}、{{prompt}}、{{width}}、{{height}} 等占位符）。`,
      `按需改写 index.mjs（自定义参数/多步调用）与 plugin.json（真实 defaults、hardware、install.models、customNodes、maskRequiredFor）。`,
      `调用 moguya_plugin_validate({ pluginId: "${id}" }) 自检；确认 listPlugins 能发现、占位符与 hardwareFit 正确。`,
      `运行前先看 moguya_hardware；调用 moguya_plugin_install_status 检查安装状态；需要下载/复制时先征得用户同意，再调用 moguya_install_plugin。`,
      `用 moguya_edit_image({ pluginId: "${id}", imagePath | projectId, prompt }) 或 moguya_create_image（文生图插件）验证真实运行。`,
    ];
    const data = {
      ok: validation.ok,
      pluginId: id,
      order,
      files,
      customWorkflow: workflowIsCustom,
      nextSteps,
      validation: compactValidation(validation),
    };
    if (!validation.ok) {
      return failOutcome(
        `脚手架文件已写入 plugins/${id}/，但自动校验未通过：${validation.error || '未知错误'}\n请按提示修复后调用 moguya_plugin_validate。`,
        { ...data, written: true },
      );
    }
    const lines = [
      `已创建插件脚手架：plugins/${id}/（${name}，order ${order}）。`,
      `文件：${files.join('、')}`,
      `校验：通过；工作流 ${validation.workflow?.nodeCount ?? 0} 个节点（${(validation.workflow?.classes || []).join('、')}）；显卡适配：${fitBadge(validation.hardwareFit)}。`,
      ...(validation.warnings?.length ? ['警告：', ...validation.warnings.map((w) => `- ${w}`)] : []),
      '说明：骨架含 install.workflow（LoadImage→SaveImage 透传），运行前需安装工作流或按 README 调整 install；不会覆盖已有插件。',
      '下一步：',
      ...nextSteps.map((step, index) => `${index + 1}. ${step}`),
    ];
    return okOutcome(lines.join('\n'), data);
  }

  async function toolWriteFile(args) {
    const pluginId = asText(args.pluginId);
    if (!PLUGIN_ID_RE.test(pluginId)) {
      return failOutcome(`插件 id 非法：${pluginId || '(空)'}`, { code: 'invalid_plugin_id', pluginId });
    }
    const pluginDir = path.join(pluginsRoot, pluginId);
    let realRoot;
    let realDir;
    try {
      realRoot = await fs.realpath(pluginsRoot);
    } catch {
      realRoot = path.resolve(pluginsRoot);
    }
    try {
      const st = await fs.stat(pluginDir);
      if (!st.isDirectory()) {
        return failOutcome(`插件路径不是目录：plugins/${pluginId}/`, { code: 'plugin_not_found', pluginId });
      }
      realDir = await fs.realpath(pluginDir);
    } catch {
      return failOutcome(`插件不存在：plugins/${pluginId}/（先用 moguya_plugin_scaffold 创建）`, {
        code: 'plugin_not_found',
        pluginId,
      });
    }
    if (!(realDir === realRoot || isInsideDir(realRoot, realDir))) {
      return failOutcome(`插件目录 plugins/${pluginId}/ 越出 pluginsRoot（可能是符号链接），拒绝写入`, {
        code: 'path_escape',
        pluginId,
      });
    }

    let rel;
    try {
      rel = normalizePluginRelativePath(args.path);
    } catch (error) {
      return failOutcome(`路径非法：${errText(error)}`, { code: 'invalid_path', pluginId });
    }
    const ext = path.extname(rel.split('/').pop() || '').toLowerCase();
    if (!PLUGIN_WRITE_EXTENSIONS.includes(ext)) {
      return failOutcome(
        `不允许写入该文件类型（${ext || '无扩展名'}）：${rel}；允许的扩展名：${PLUGIN_WRITE_EXTENSIONS.join(' ')}`,
        { code: 'extension_not_allowed', pluginId, path: rel },
      );
    }
    if (typeof args.content !== 'string') {
      return failOutcome('content 必须是字符串', { code: 'invalid_params', pluginId });
    }
    const content = args.content;
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_PLUGIN_FILE_BYTES) {
      return failOutcome(`content 过大（${humanBytes(bytes)}），上限 ${humanBytes(MAX_PLUGIN_FILE_BYTES)}；模型/大资源请走安装计划下载`, {
        code: 'content_too_large',
        pluginId,
        path: rel,
      });
    }
    if (ext === '.json') {
      let parsed;
      try {
        parsed = JSON.parse(content.replace(/^\uFEFF/, ''));
      } catch (error) {
        return failOutcome(`${rel} 不是有效 JSON，未写入：${errText(error)}`, {
          code: 'invalid_json',
          pluginId,
          path: rel,
          written: false,
        });
      }
      if (rel === 'plugin.json' && !isPlainObject(parsed)) {
        return failOutcome('plugin.json 必须是 JSON 对象，未写入', {
          code: 'invalid_json',
          pluginId,
          path: rel,
          written: false,
        });
      }
    }

    const target = path.resolve(realDir, ...rel.split('/'));
    if (!isInsideDir(realDir, target)) {
      return failOutcome('目标路径越出插件目录，拒绝写入', { code: 'path_escape', pluginId, path: rel });
    }
    // 已存在的目标：拒绝符号链接（防止借此写到插件目录之外）/ 目录。
    try {
      const lst = await fs.lstat(target);
      if (lst.isSymbolicLink()) {
        return failOutcome(`拒绝写入符号链接文件：${rel}`, { code: 'symlink_not_allowed', pluginId, path: rel });
      }
      if (lst.isDirectory()) {
        return failOutcome(`目标路径是目录，不能写入：${rel}`, { code: 'target_is_directory', pluginId, path: rel });
      }
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        return failOutcome(`检查目标文件失败：${errText(error)}`, { code: 'write_failed', pluginId, path: rel });
      }
    }
    const parent = path.dirname(target);
    try {
      await fs.mkdir(parent, { recursive: true });
    } catch (error) {
      return failOutcome(`创建目录失败：${errText(error)}`, { code: 'write_failed', pluginId, path: rel });
    }
    let realParent;
    try {
      realParent = await fs.realpath(parent);
    } catch {
      return failOutcome('无法解析目标父目录，拒绝写入', { code: 'path_escape', pluginId, path: rel });
    }
    if (!(realParent === realDir || isInsideDir(realDir, realParent))) {
      return failOutcome(`目标父目录越出插件目录（符号链接逃逸），拒绝写入：${rel}`, {
        code: 'path_escape',
        pluginId,
        path: rel,
      });
    }

    try {
      await fs.writeFile(target, content, 'utf8');
    } catch (error) {
      return failOutcome(`写入失败：${errText(error)}`, { code: 'write_failed', pluginId, path: rel });
    }

    const validation = await validatePluginDetailed(pluginId);
    const data = {
      ok: validation.ok,
      written: true,
      pluginId,
      path: rel,
      bytes,
      validation: compactValidation(validation),
    };
    if (!validation.ok) {
      const lines = [
        `已写入 plugins/${pluginId}/${rel}（${humanBytes(bytes)}），但插件校验未通过：${validation.error || '未知错误'}`,
        '文件已保存；请修复后重新写入（或回滚），并用 moguya_plugin_validate 确认通过。',
        ...(validation.warnings?.length ? ['警告：', ...validation.warnings.map((w) => `- ${w}`)] : []),
      ];
      return failOutcome(lines.join('\n'), data);
    }
    const lines = [
      `已写入 plugins/${pluginId}/${rel}（${humanBytes(bytes)}）；插件校验通过。`,
      `显卡适配：${fitBadge(validation.hardwareFit)}${validation.hardwareFit?.message ? ` — ${validation.hardwareFit.message}` : ''}`,
      ...(validation.warnings?.length ? ['警告：', ...validation.warnings.map((w) => `- ${w}`)] : []),
      '可继续修改其它文件，或用 moguya_plugin_validate 复查、用 moguya_edit_image 验证运行。',
    ];
    return okOutcome(lines.join('\n'), data);
  }

  async function toolValidatePlugin(args) {
    const pluginId = asText(args.pluginId);
    const validation = await validatePluginDetailed(pluginId);
    const data = {
      ok: validation.ok,
      pluginId: validation.pluginId,
      discovered: validation.discovered,
      ...(validation.error ? { error: validation.error } : {}),
      ...(validation.code ? { code: validation.code } : {}),
      warnings: validation.warnings,
      compatibility: validation.compatibility,
      hardwareFit: validation.hardwareFit,
      workflow: validation.workflow,
      plugin: validation.plugin,
    };
    if (!validation.ok) {
      const lines = [
        `插件校验失败：${validation.pluginId || '(空)'} — ${validation.error || '未知错误'}`,
        ...(validation.warnings?.length ? ['警告：', ...validation.warnings.map((w) => `- ${w}`)] : []),
        '请修正后重新调用 moguya_plugin_validate；插件未被 listPlugins 发现时不会出现在 moguya_list_plugins 中。',
      ];
      return failOutcome(lines.join('\n'), data);
    }
    const lines = [
      `插件校验通过：${validation.pluginId}（${validation.plugin?.name || ''}）；listPlugins 可发现。`,
      `工作流：${validation.workflow ? `${validation.workflow.nodeCount} 个节点${validation.workflow.classes?.length ? `（${validation.workflow.classes.slice(0, 12).join('、')}）` : ''}` : '未声明 workflow 文件'}`,
      `显卡适配：${fitBadge(validation.hardwareFit)}${validation.hardwareFit?.message ? ` — ${validation.hardwareFit.message}` : ''}`,
      `安装状态：${validation.plugin?.installed ? '已安装/可用' : `未安装完整（缺 ${validation.plugin?.installStatus?.missingCount ?? 0} 项，约 ${humanBytes(validation.plugin?.installStatus?.missingBytes)}）`}`,
      ...(validation.warnings?.length ? ['警告（不阻止校验通过）：', ...validation.warnings.map((w) => `- ${w}`)] : []),
      validation.plugin?.installed
        ? '可运行：moguya_edit_image / moguya_create_image（需本地 ComfyUI 已启动并配置）。'
        : '需要安装才能运行：先确认用户同意（体积/许可/显存），再调用 moguya_install_plugin（显存不足需 acknowledgeHardwareWarning:true）。',
    ];
    return okOutcome(lines.join('\n'), data);
  }

  // ------------------------------ 工具：项目 / 图片 ------------------------------

  async function toolListProjects() {
    let rows = [];
    try {
      rows = await runtime.listProjects();
    } catch (error) {
      return failOutcome(`读取项目列表失败：${errText(error)}`, { code: 'projects_read_failed' });
    }
    const base = webBaseUrl();
    const projects = [];
    for (const row of rows.slice(0, 200)) {
      const coverFile = path.join(dataDir, 'projects', row.id, 'cover.png');
      let hasCover = false;
      try {
        const st = await fs.stat(coverFile);
        hasCover = st.isFile() && st.size > 0;
      } catch {
        hasCover = false;
      }
      const relativeCover = asText(row.cover_url) || `/api/image-projects/${encodeURIComponent(row.id)}/cover`;
      projects.push({
        id: row.id,
        name: row.name,
        docWidth: Number(row.doc_width) || 0,
        docHeight: Number(row.doc_height) || 0,
        docBytes: await docBytesOf(row.id),
        createdAt: row.created_at || null,
        updatedAt: row.updated_at || null,
        coverUrl: hasCover ? `${base}${relativeCover}` : null,
        coverPath: hasCover ? coverFile : null,
        openUrl: openUrlFor(row.id),
      });
    }
    const data = { ok: true, count: projects.length, total: rows.length, webUrl: base, projects };
    const lines = [
      `共 ${rows.length} 个图片项目${rows.length > projects.length ? `（仅列出前 ${projects.length} 个）` : ''}。`,
      ...projects.slice(0, 30).map(
        (project) =>
          `- ${project.id} · ${project.name}（${project.docWidth}×${project.docHeight}，${humanBytes(project.docBytes)}，更新于 ${project.updatedAt || '未知'}）${project.coverUrl ? '' : '（无封面）'}`,
      ),
      rows.length > 30 ? `… 其余 ${rows.length - 30} 个见 structuredContent.projects。` : '',
      '用 moguya_get_project 查看图层/图片；moguya_open_app 返回或打开项目链接。',
    ].filter(Boolean);
    return okOutcome(lines.join('\n'), data);
  }

  function srcKindOf(object) {
    const src = typeof object?.src === 'string' ? object.src : '';
    if (src.startsWith('data:')) return 'data';
    if (src.startsWith('asset:')) return 'asset';
    return src ? 'other' : 'none';
  }

  function summarizeProjectObject(object) {
    const base = {
      id: asText(object?.id) || null,
      type: asText(object?.type) || 'unknown',
      x: Number(object?.x) || 0,
      y: Number(object?.y) || 0,
      width: Number(object?.width) || 0,
      height: Number(object?.height) || 0,
    };
    if (object?.type === 'image') {
      return {
        ...base,
        srcKind: srcKindOf(object),
        rotation: Number(object?.rotation) || 0,
        opacity: Number.isFinite(Number(object?.opacity)) ? Number(object.opacity) : 1,
        blurRadius: Number(object?.blurRadius) || 0,
        stylePreset: asText(object?.stylePreset) || 'none',
        ...(Number.isFinite(Number(object?.naturalW)) ? { naturalW: Number(object.naturalW) } : {}),
        ...(Number.isFinite(Number(object?.naturalH)) ? { naturalH: Number(object.naturalH) } : {}),
      };
    }
    return base;
  }

  async function toolGetProject(args) {
    const projectId = asText(args.projectId);
    if (!projectId) return failOutcome('缺少 projectId', { code: 'invalid_params' });
    const docRes = await readProjectDocOrError(projectId);
    if (!docRes.ok) {
      return failOutcome(`读取项目失败：${docRes.error}${/id 非法/.test(docRes.error) ? '' : '（先用 moguya_list_projects 查看项目 id）'}`, {
        code: 'project_not_found',
        projectId,
      });
    }
    const doc = docRes.doc;
    const objects = Array.isArray(doc.objects) ? doc.objects : [];
    const includeImage = args.includeImage === true;
    const wantedObjectId = asText(args.objectId);
    let selected = null;
    if (wantedObjectId) {
      selected = objects.find((o) => o && o.id === wantedObjectId) || null;
      if (!selected) {
        return failOutcome(`项目 ${projectId} 中未找到图层：${wantedObjectId}`, {
          code: 'object_not_found',
          projectId,
          objectId: wantedObjectId,
        });
      }
      if (selected.type !== 'image') {
        return failOutcome(`图层 ${wantedObjectId} 不是图片图层（type=${selected.type}）；只能读取图片图层`, {
          code: 'object_not_image',
          projectId,
          objectId: wantedObjectId,
        });
      }
    } else if (includeImage) {
      selected = [...objects].reverse().find((o) => o && o.type === 'image') || null;
      if (!selected) {
        return failOutcome(`项目 ${projectId}「${doc.name || '未命名项目'}」中没有图片图层，无法返回图片`, {
          code: 'no_image_layer',
          projectId,
          objectCount: objects.length,
        });
      }
    }

    let imageMeta = null;
    let images;
    if (includeImage && selected) {
      const src = typeof selected.src === 'string' ? selected.src : '';
      if (!src.startsWith('data:image/')) {
        return failOutcome(
          `图层 ${selected.id} 的图片数据缺失或未解析为 data URL（srcKind=${srcKindOf(selected)}）；资源文件可能丢失，无法返回图片。`,
          { code: 'target_image_missing', projectId, objectId: selected.id },
        );
      }
      let parsed;
      let meta;
      try {
        parsed = parseImageDataUrl(src, '图层图片');
        meta = await inspectImage(parsed.buffer, '图层图片');
      } catch (error) {
        return failOutcome(`图层 ${selected.id} 的图片无法解码：${errText(error)}`, {
          code: 'target_image_invalid',
          projectId,
          objectId: selected.id,
        });
      }
      const mimeType = mimeForFormat(meta.format) || parsed.mime || 'image/png';
      imageMeta = {
        objectId: selected.id,
        mimeType,
        width: meta.width,
        height: meta.height,
        bytes: parsed.buffer.length,
        format: meta.format,
      };
      images = [{ data: parsed.buffer.toString('base64'), mimeType }];
    }

    const coverFile = path.join(dataDir, 'projects', projectId, 'cover.png');
    let cover = null;
    try {
      const st = await fs.stat(coverFile);
      if (st.isFile() && st.size > 0) {
        cover = {
          path: coverFile,
          relativePath: `projects/${projectId}/cover.png`,
          url: `${webBaseUrl()}/api/image-projects/${encodeURIComponent(projectId)}/cover`,
          bytes: st.size,
        };
      }
    } catch {
      cover = null;
    }

    const data = {
      ok: true,
      projectId,
      name: doc.name || '未命名项目',
      docWidth: Number(doc.docWidth) || 0,
      docHeight: Number(doc.docHeight) || 0,
      docBackgroundColor: doc.docBackgroundColor || 'transparent',
      docBytes: await docBytesOf(projectId),
      objectCount: objects.length,
      imageCount: objects.filter((o) => o && o.type === 'image').length,
      objects: objects.slice(0, 300).map(summarizeProjectObject),
      selectedObjectId: selected?.id || null,
      cover,
      openUrl: openUrlFor(projectId),
      ...(imageMeta ? { image: imageMeta } : {}),
      ...(objects.length > 300 ? { objectsTruncated: true } : {}),
    };
    const lines = [
      `项目 ${projectId}「${data.name}」：画布 ${data.docWidth}×${data.docHeight}，${data.objectCount} 个图层（${data.imageCount} 张图片），文档 ${humanBytes(data.docBytes)}。`,
      ...data.objects.slice(0, 12).map(
        (o) =>
          `- ${o.id} · ${o.type}${o.type === 'image' ? `（${o.width}×${o.height}，src=${o.srcKind}）` : ''}`,
      ),
      data.objectCount > 12 ? `… 其余 ${data.objectCount - 12} 个图层见 structuredContent.objects。` : '',
      cover ? `封面：${cover.url}` : '封面：无',
      `打开：${data.openUrl}`,
      includeImage && imageMeta
        ? `已返回图层 ${imageMeta.objectId} 的图片内容（${imageMeta.width}×${imageMeta.height}，${imageMeta.mimeType}）。`
        : '未返回图片内容（需要时传 includeImage:true）。',
    ].filter(Boolean);
    return okOutcome(lines.join('\n'), data, images);
  }

  async function toolImportImage(args) {
    let image;
    try {
      image = await readImageInput(args, { label: '图片' });
    } catch (error) {
      return failOutcome(`导入图片失败：${errText(error)}`, { code: 'invalid_image' });
    }
    const existingProjectId = asText(args.projectId);
    if (existingProjectId) {
      const docRes = await readProjectDocOrError(existingProjectId);
      if (!docRes.ok) {
        return failOutcome(`读取目标项目失败：${docRes.error}`, {
          code: 'project_not_found',
          projectId: existingProjectId,
        });
      }
      const doc = docRes.doc;
      const objects = Array.isArray(doc.objects) ? doc.objects : [];
      const objectId = randomUUID();
      const layer = makeImageLayer({
        id: objectId,
        src: image.dataUrl,
        x: 0,
        y: 0,
        width: image.width,
        height: image.height,
        naturalW: image.width,
        naturalH: image.height,
      });
      const docWidth = objects.length ? Math.max(Number(doc.docWidth) || 1, image.width) : image.width;
      const docHeight = objects.length ? Math.max(Number(doc.docHeight) || 1, image.height) : image.height;
      const name = asText(args.projectName) || doc.name || '未命名项目';
      const saved = await runtime.saveProjectDoc({
        id: existingProjectId,
        name,
        docWidth,
        docHeight,
        docBackgroundColor: doc.docBackgroundColor || 'transparent',
        objects: [...objects, layer],
      });
      if (!saved || saved.ok !== true) {
        return failOutcome(`保存项目失败：${saved?.error || '未知错误'}`, {
          code: 'project_save_failed',
          projectId: existingProjectId,
        });
      }
      let coverSaved = false;
      try {
        coverSaved = await saveCoverFromDataUrl(existingProjectId, image.dataUrl);
      } catch (error) {
        log?.warn?.(`[moguya-agent] 生成封面失败：${errText(error)}`);
      }
      const data = {
        ok: true,
        mode: 'append',
        projectId: existingProjectId,
        objectId,
        docWidth,
        docHeight,
        docBytes: await docBytesOf(existingProjectId),
        coverSaved,
        image: { mimeType: image.mimeType, width: image.width, height: image.height, bytes: image.bytes },
        openUrl: openUrlFor(existingProjectId),
      };
      return okOutcome(
        `已把 ${image.width}×${image.height} ${image.mimeType} 图片导入项目 ${existingProjectId} 并追加为新图层 ${objectId}（画布 ${docWidth}×${docHeight}${docWidth > doc.docWidth || docHeight > doc.docHeight ? '，已扩展' : ''}）。\n打开：${data.openUrl}`,
        data,
      );
    }

    const projectName = asText(args.projectName) || '导入图片';
    const saved = await saveImageAsNewProject({
      imageDataUrl: image.dataUrl,
      width: image.width,
      height: image.height,
      name: projectName,
    });
    if (!saved.ok) {
      return failOutcome(`导入图片失败：${saved.error || '保存项目失败'}`, { code: 'project_save_failed' });
    }
    const data = {
      ok: true,
      mode: 'new-project',
      projectId: saved.projectId,
      objectId: saved.objectId,
      docWidth: saved.docWidth,
      docHeight: saved.docHeight,
      docBytes: saved.docBytes,
      coverSaved: saved.coverSaved,
      image: { mimeType: image.mimeType, width: image.width, height: image.height, bytes: image.bytes },
      openUrl: saved.openUrl,
    };
    return okOutcome(
      `已导入 ${image.width}×${image.height} ${image.mimeType} 图片为新项目 ${saved.projectId}「${projectName}」，生成封面${saved.coverSaved ? '' : '（失败）'}并保存图层 ${saved.objectId}。\n打开：${saved.openUrl}`,
      data,
    );
  }

  async function toolCreateImage(args) {
    const prompt = asText(args.prompt);
    if (!prompt) return failOutcome('缺少提示词 prompt（不能为空）', { code: 'invalid_params' });
    let size;
    try {
      size = computeGenerationSize({
        width: args.width,
        height: args.height,
        resolution: args.resolution === undefined ? '1K' : args.resolution,
        aspectRatio: args.aspectRatio === undefined ? '1:1' : args.aspectRatio,
      });
    } catch (error) {
      return failOutcome(`尺寸参数无效：${errText(error)}`, { code: 'invalid_params' });
    }
    const pluginId = asText(args.pluginId) || DEFAULT_T2I_PLUGIN_ID;
    const loaded = await loadPluginForRun(pluginId);
    if (!loaded.ok) return failOutcome(loaded.error, { code: loaded.code, pluginId });
    const raw = loaded.raw;

    let settings;
    try {
      settings = await runtime.getSettings();
    } catch (error) {
      return failOutcome(`读取蘑菇鸭设置失败：${errText(error)}`, { code: 'settings_read_failed', pluginId });
    }
    let providerRef;
    try {
      providerRef = resolveProviderRef(raw, settings);
    } catch (error) {
      return failOutcome(`无法确定运行后端：${errText(error)}`, {
        code: 'provider_not_configured',
        pluginId,
      });
    }
    const placeholder = await fetchTransparentPixelDataUrl();
    const options = {
      width: size.width,
      height: size.height,
      preserveSize: false,
      ...(args.seed !== undefined && args.seed !== null ? { seed: Math.round(Number(args.seed)) } : {}),
      ...(raw.type === 'local-comfyui' ? { timeoutMs: DEFAULT_LOCAL_TIMEOUT_MS } : {}),
    };
    const request = {
      pluginId,
      image: placeholder,
      provider: providerRef,
      prompt,
      options,
    };
    const result = await runPlugin({
      pluginsRoot,
      getSettings: runtime.getSettings,
      request,
      log,
    });
    if (!result || result.ok !== true) {
      const message = result?.error || '插件执行失败';
      const hints = runFailureHints(message);
      const data = {
        code: 'plugin_run_failed',
        pluginId,
        error: message,
        hints,
        request: { width: size.width, height: size.height },
      };
      return failOutcome(
        [`文生图失败：插件 ${pluginId} 运行失败：${message}`, '', '建议：', ...hints.map((hint) => `- ${hint}`)].join('\n'),
        data,
      );
    }
    let resultImage;
    try {
      const parsed = parseImageDataUrl(result.image, '结果图片');
      const meta = await inspectImage(parsed.buffer, '结果图片');
      resultImage = {
        buffer: parsed.buffer,
        width: meta.width,
        height: meta.height,
        mimeType: mimeForFormat(meta.format) || parsed.mime || 'image/png',
      };
    } catch (error) {
      return failOutcome(`插件返回的结果图片无效：${errText(error)}`, { code: 'invalid_plugin_result', pluginId });
    }
    const projectName = asText(args.projectName) || `文生图 · ${boundText(prompt.replace(/\s+/g, ' '), 24)}`;
    const saved = await saveImageAsNewProject({
      imageDataUrl: result.image,
      width: resultImage.width,
      height: resultImage.height,
      name: projectName,
    });
    if (!saved.ok) {
      return failOutcome(`图片已生成但保存项目失败：${saved.error || '未知错误'}`, {
        code: 'project_save_failed',
        pluginId,
        request: { width: size.width, height: size.height },
      });
    }
    const data = {
      ok: true,
      mode: 'new-project',
      pluginId,
      prompt,
      request: { width: size.width, height: size.height },
      image: { mimeType: resultImage.mimeType, width: resultImage.width, height: resultImage.height },
      projectId: saved.projectId,
      objectId: saved.objectId,
      docWidth: saved.docWidth,
      docHeight: saved.docHeight,
      docBytes: saved.docBytes,
      coverSaved: saved.coverSaved,
      openUrl: saved.openUrl,
      provider: { kind: providerRef.kind, id: providerRef.id },
      ...(Number.isFinite(Number(result.meta?.durationMs)) ? { durationMs: Number(result.meta.durationMs) } : {}),
    };
    const text = [
      `文生图完成：插件 ${pluginId}，请求 ${size.width}×${size.height}，结果 ${resultImage.width}×${resultImage.height}（${resultImage.mimeType}）。`,
      `已保存为新项目 ${saved.projectId}「${projectName}」${saved.coverSaved ? '（含封面）' : '（封面生成失败）'}，打开：${saved.openUrl}`,
      '结果图片见 image 内容块。可在蘑菇鸭界面继续编辑，或调用 moguya_edit_image 基于项目图层继续处理。',
    ].join('\n');
    return okOutcome(text, data, [
      { data: resultImage.buffer.toString('base64'), mimeType: resultImage.mimeType },
    ]);
  }

  async function toolEditImage(args) {
    const pluginId = asText(args.pluginId);
    if (!PLUGIN_ID_RE.test(pluginId)) {
      return failOutcome(`插件 id 非法：${pluginId || '(空)'}`, { code: 'invalid_plugin_id', pluginId });
    }
    const loaded = await loadPluginForRun(pluginId);
    if (!loaded.ok) return failOutcome(loaded.error, { code: loaded.code, pluginId });
    const raw = loaded.raw;

    let settings;
    try {
      settings = await runtime.getSettings();
    } catch (error) {
      return failOutcome(`读取蘑菇鸭设置失败：${errText(error)}`, { code: 'settings_read_failed', pluginId });
    }
    let providerRef;
    try {
      providerRef = resolveProviderRef(raw, settings);
    } catch (error) {
      return failOutcome(`无法确定运行后端：${errText(error)}`, {
        code: 'provider_not_configured',
        pluginId,
      });
    }

    const hasProject = typeof args.projectId === 'string' && args.projectId.trim().length > 0;
    const imageKeys = ['imagePath', 'imageDataUrl', 'imageBase64'].filter(
      (key) => typeof args[key] === 'string' && args[key].trim(),
    );
    if (hasProject && imageKeys.length) {
      return failOutcome(
        '不能同时提供 projectId 与 imagePath/imageDataUrl/imageBase64：编辑项目图层请传 projectId（可选 objectId），编辑独立图片请只传图片输入。',
        { code: 'invalid_params', pluginId },
      );
    }
    if (!hasProject && imageKeys.length === 0) {
      return failOutcome(
        '缺少编辑目标：请提供 projectId（编辑项目图层）或 imagePath/imageDataUrl/imageBase64（编辑独立图片）之一。',
        { code: 'missing_image', pluginId },
      );
    }

    const modeArg = asText(args.mode);
    if (modeArg && !['replace', 'new-layer', 'new-project'].includes(modeArg)) {
      return failOutcome(`mode 只支持 replace / new-layer / new-project，收到：${modeArg}`, {
        code: 'invalid_params',
        pluginId,
      });
    }

    // ---- 目标图片 ----
    let targetProjectId = '';
    let doc = null;
    let target = null;
    let inputImage = null;
    let mode = 'new-project';
    let saveStandalone = true;

    if (hasProject) {
      const docRes = await readProjectDocOrError(args.projectId);
      if (!docRes.ok) {
        return failOutcome(`读取项目失败：${docRes.error}（先用 moguya_list_projects 查看项目 id）`, {
          code: 'project_not_found',
          pluginId,
          projectId: asText(args.projectId),
        });
      }
      targetProjectId = docRes.projectId;
      doc = docRes.doc;
      const objects = Array.isArray(doc.objects) ? doc.objects : [];
      const wantedObjectId = asText(args.objectId);
      if (wantedObjectId) {
        target = objects.find((o) => o && o.id === wantedObjectId) || null;
        if (!target) {
          return failOutcome(`项目 ${targetProjectId} 中未找到图层：${wantedObjectId}`, {
            code: 'object_not_found',
            pluginId,
            projectId: targetProjectId,
          });
        }
        if (target.type !== 'image') {
          return failOutcome(`图层 ${wantedObjectId} 不是图片图层（type=${target.type}）；只能编辑图片图层`, {
            code: 'object_not_image',
            pluginId,
            projectId: targetProjectId,
          });
        }
      } else {
        target = [...objects].reverse().find((o) => o && o.type === 'image') || null;
        if (!target) {
          return failOutcome(`项目 ${targetProjectId}「${doc.name || '未命名项目'}」中没有图片图层可编辑；可先用 moguya_import_image 导入图片`, {
            code: 'no_image_layer',
            pluginId,
            projectId: targetProjectId,
          });
        }
      }
      const src = typeof target.src === 'string' ? target.src : '';
      if (!src.startsWith('data:image/')) {
        return failOutcome(
          `目标图层 ${target.id} 的图片数据缺失或未解析为 data URL（srcKind=${srcKindOf(target)}）；资源文件可能丢失，无法编辑。`,
          { code: 'target_image_missing', pluginId, projectId: targetProjectId, objectId: target.id },
        );
      }
      try {
        const parsed = parseImageDataUrl(src, '目标图层图片');
        const meta = await inspectImage(parsed.buffer, '目标图层图片');
        inputImage = {
          dataUrl: src,
          buffer: parsed.buffer,
          width: meta.width,
          height: meta.height,
          mimeType: mimeForFormat(meta.format) || parsed.mime || 'image/png',
        };
      } catch (error) {
        return failOutcome(`目标图层 ${target.id} 的图片无法解码：${errText(error)}`, {
          code: 'target_image_invalid',
          pluginId,
          projectId: targetProjectId,
          objectId: target.id,
        });
      }
      mode = modeArg || 'replace';
    } else {
      try {
        inputImage = await readImageInput(args, { label: '图片' });
      } catch (error) {
        return failOutcome(`读取图片失败：${errText(error)}`, { code: 'invalid_image', pluginId });
      }
      saveStandalone = args.saveProject !== false;
      mode = saveStandalone ? 'new-project' : 'standalone';
    }

    // ---- 遮罩（可选） ----
    let maskDataUrl = null;
    const hasMaskInput =
      (typeof args.maskDataUrl === 'string' && args.maskDataUrl.trim()) ||
      (typeof args.maskPath === 'string' && args.maskPath.trim());
    if (hasMaskInput) {
      try {
        const mask = await readMaskInput(args);
        maskDataUrl = mask.dataUrl;
      } catch (error) {
        return failOutcome(`读取遮罩失败：${errText(error)}`, { code: 'invalid_mask', pluginId });
      }
    }

    // ---- options ----
    const optionInput = isPlainObject(args.options) ? args.options : {};
    const options = {
      preserveSize: typeof optionInput.preserveSize === 'boolean' ? optionInput.preserveSize : true,
    };
    for (const key of ['steps', 'cfg', 'denoise', 'seed']) {
      if (optionInput[key] !== undefined && optionInput[key] !== null && Number.isFinite(Number(optionInput[key]))) {
        options[key] = Number(optionInput[key]);
      }
    }
    if (optionInput.timeoutMs !== undefined && optionInput.timeoutMs !== null && Number.isFinite(Number(optionInput.timeoutMs))) {
      options.timeoutMs = Math.round(Number(optionInput.timeoutMs));
    } else if (raw.type === 'local-comfyui') {
      options.timeoutMs = DEFAULT_LOCAL_TIMEOUT_MS;
    }

    const request = {
      pluginId,
      image: inputImage.dataUrl,
      mask: maskDataUrl || null,
      provider: providerRef,
      ...(asText(args.prompt) ? { prompt: asText(args.prompt) } : {}),
      ...(asText(args.negativePrompt) ? { negativePrompt: asText(args.negativePrompt) } : {}),
      options,
    };

    const result = await runPlugin({
      pluginsRoot,
      getSettings: runtime.getSettings,
      request,
      log,
    });
    if (!result || result.ok !== true) {
      const message = result?.error || '插件执行失败';
      const hints = runFailureHints(message);
      const data = {
        code: 'plugin_run_failed',
        pluginId,
        error: message,
        hints,
        ...(hasProject ? { projectId: targetProjectId, ...(target ? { objectId: target.id } : {}), mode } : { mode }),
      };
      return failOutcome(
        [`编辑失败：插件 ${pluginId} 运行失败：${message}`, '', '建议：', ...hints.map((hint) => `- ${hint}`)].join('\n'),
        data,
      );
    }
    let resultImage;
    try {
      const parsed = parseImageDataUrl(result.image, '结果图片');
      const meta = await inspectImage(parsed.buffer, '结果图片');
      resultImage = {
        dataUrl: result.image,
        buffer: parsed.buffer,
        width: meta.width,
        height: meta.height,
        mimeType: mimeForFormat(meta.format) || parsed.mime || 'image/png',
      };
    } catch (error) {
      return failOutcome(`插件返回的结果图片无效：${errText(error)}`, { code: 'invalid_plugin_result', pluginId });
    }

    const durationMs = Number.isFinite(Number(result.meta?.durationMs)) ? Number(result.meta.durationMs) : null;
    const includeImage = args.includeImage !== false;
    const imageBlock = { data: resultImage.buffer.toString('base64'), mimeType: resultImage.mimeType };
    const baseData = {
      ok: true,
      pluginId,
      provider: { kind: providerRef.kind, id: providerRef.id },
      image: { mimeType: resultImage.mimeType, width: resultImage.width, height: resultImage.height },
      ...(durationMs !== null ? { durationMs } : {}),
    };

    // ---- 保存：项目目标 ----
    if (hasProject && doc) {
      if (mode === 'replace' || mode === 'new-layer') {
        let objectId;
        let objects;
        if (mode === 'replace') {
          objectId = target.id;
          objects = doc.objects.map((object) => {
            if (!object || object.id !== target.id) return object;
            const next = { ...object, src: resultImage.dataUrl };
            // 替换后源图尺寸可能变化：清除旧 naturalW/H，让画布按新图重新写入/或按显示框缩放。
            delete next.naturalW;
            delete next.naturalH;
            return next;
          });
        } else {
          objectId = randomUUID();
          const layer = makeImageLayer({
            id: objectId,
            src: resultImage.dataUrl,
            x: target.x,
            y: target.y,
            width: target.width,
            height: target.height,
            naturalW: resultImage.width,
            naturalH: resultImage.height,
          });
          objects = [...doc.objects, layer];
        }
        const projectName = asText(args.projectName) || doc.name || '未命名项目';
        const saved = await runtime.saveProjectDoc({
          id: targetProjectId,
          name: projectName,
          docWidth: doc.docWidth,
          docHeight: doc.docHeight,
          docBackgroundColor: doc.docBackgroundColor || 'transparent',
          objects,
        });
        if (!saved || saved.ok !== true) {
          return failOutcome(`插件已生成结果，但保存项目失败：${saved?.error || '未知错误'}`, {
            code: 'project_save_failed',
            pluginId,
            projectId: targetProjectId,
            mode,
          });
        }
        let coverSaved = false;
        try {
          coverSaved = await saveCoverFromDataUrl(targetProjectId, resultImage.dataUrl);
        } catch (error) {
          log?.warn?.(`[moguya-agent] 生成封面失败：${errText(error)}`);
        }
        const data = {
          ...baseData,
          mode,
          saved: true,
          projectId: targetProjectId,
          objectId,
          openUrl: openUrlFor(targetProjectId),
          docWidth: doc.docWidth,
          docHeight: doc.docHeight,
          docBytes: await docBytesOf(targetProjectId),
          coverSaved,
        };
        const text = [
          `编辑完成：插件 ${pluginId}，模式 ${mode}，结果 ${resultImage.width}×${resultImage.height}（${resultImage.mimeType}）。`,
          mode === 'replace'
            ? `已替换项目 ${targetProjectId} 的图层 ${objectId}（保持位置/显示尺寸不变）。`
            : `已在项目 ${targetProjectId} 追加新图层 ${objectId}（位于原图层 ${target.id} 的 x/y/宽高处）。`,
          `打开：${data.openUrl}`,
          includeImage ? '结果图片见 image 内容块。' : '（includeImage=false，未返回图片内容。）',
        ].join('\n');
        return okOutcome(text, data, includeImage ? [imageBlock] : []);
      }
      // mode === 'new-project'（以项目图层为源，保存为新项目；原项目不变）
      const name = asText(args.projectName) || `${doc.name || '未命名项目'} · 编辑`;
      const saved = await saveImageAsNewProject({
        imageDataUrl: resultImage.dataUrl,
        width: resultImage.width,
        height: resultImage.height,
        name,
      });
      if (!saved.ok) {
        return failOutcome(`插件已生成结果，但保存新项目失败：${saved.error || '未知错误'}`, {
          code: 'project_save_failed',
          pluginId,
          mode: 'new-project',
          sourceProjectId: targetProjectId,
        });
      }
      const data = {
        ...baseData,
        mode: 'new-project',
        saved: true,
        projectId: saved.projectId,
        objectId: saved.objectId,
        sourceProjectId: targetProjectId,
        openUrl: saved.openUrl,
        docWidth: saved.docWidth,
        docHeight: saved.docHeight,
        docBytes: saved.docBytes,
        coverSaved: saved.coverSaved,
      };
      const text = [
        `编辑完成：插件 ${pluginId}，结果 ${resultImage.width}×${resultImage.height}（${resultImage.mimeType}），已保存为新项目 ${saved.projectId}「${name}」（源项目 ${targetProjectId} 保持不变）。`,
        `打开：${saved.openUrl}`,
        includeImage ? '结果图片见 image 内容块。' : '（includeImage=false，未返回图片内容。）',
      ].join('\n');
      return okOutcome(text, data, includeImage ? [imageBlock] : []);
    }

    // ---- 保存：独立图片输入 ----
    if (!saveStandalone) {
      const data = {
        ...baseData,
        mode: 'standalone',
        saved: false,
      };
      const text = [
        `编辑完成：插件 ${pluginId}，结果 ${resultImage.width}×${resultImage.height}（${resultImage.mimeType}）。`,
        'saveProject=false：未保存到项目/未生成封面。',
        includeImage ? '结果图片见 image 内容块。' : '（includeImage=false，未返回图片内容。）',
      ].join('\n');
      return okOutcome(text, data, includeImage ? [imageBlock] : []);
    }
    const name = asText(args.projectName) || `图片编辑 · ${pluginId}`;
    const saved = await saveImageAsNewProject({
      imageDataUrl: resultImage.dataUrl,
      width: resultImage.width,
      height: resultImage.height,
      name,
    });
    if (!saved.ok) {
      return failOutcome(`插件已生成结果，但保存新项目失败：${saved.error || '未知错误'}`, {
        code: 'project_save_failed',
        pluginId,
        mode: 'new-project',
      });
    }
    const data = {
      ...baseData,
      mode: 'new-project',
      saved: true,
      projectId: saved.projectId,
      objectId: saved.objectId,
      openUrl: saved.openUrl,
      docWidth: saved.docWidth,
      docHeight: saved.docHeight,
      docBytes: saved.docBytes,
      coverSaved: saved.coverSaved,
    };
    const text = [
      `编辑完成：插件 ${pluginId}，结果 ${resultImage.width}×${resultImage.height}（${resultImage.mimeType}），已保存为新项目 ${saved.projectId}「${name}」${saved.coverSaved ? '（含封面）' : '（封面生成失败）'}。`,
      `打开：${saved.openUrl}`,
      includeImage ? '结果图片见 image 内容块。' : '（includeImage=false，未返回图片内容。）',
    ].join('\n');
    return okOutcome(text, data, includeImage ? [imageBlock] : []);
  }

  // ------------------------------ 工具：Web UI ------------------------------

  async function toolStartWeb(args) {
    const result = await ensureWeb({ port: args?.port });
    if (!result.ok) return failOutcome(result.error, { code: result.code || 'web_start_failed' });
    const data = {
      ok: true,
      url: result.url,
      port: result.port,
      started: result.started === true,
      alreadyRunning: result.alreadyRunning === true,
      webRunning: true,
    };
    const text = result.started
      ? `蘑菇鸭 Web UI 已启动：${result.url}\n（由本次 MCP 调用启动；网关退出时会关闭它。打开项目可用 moguya_open_app({projectId})。）`
      : `蘑菇鸭 Web UI 已在运行，已复用：${result.url}\n（不是本次调用启动的，MCP 网关退出时不会关闭它。）`;
    return okOutcome(text, data);
  }

  async function toolOpenApp(args) {
    const projectId = asText(args.projectId);
    let projectName = '';
    if (projectId) {
      const docRes = await readProjectDocOrError(projectId);
      if (!docRes.ok) {
        return failOutcome(`项目不存在或无法读取：${projectId}（${docRes.error}）`, {
          code: 'project_not_found',
          projectId,
        });
      }
      projectName = docRes.doc.name || '';
    }
    const web = await ensureWeb();
    if (!web.ok) return failOutcome(web.error, { code: web.code || 'web_start_failed' });
    const url = projectId
      ? `${String(web.url).replace(/\/+$/, '')}/#/image-editor?project=${encodeURIComponent(projectId)}`
      : `${String(web.url).replace(/\/+$/, '')}/`;
    const shouldOpen = args?.open === true;
    let opened = false;
    let openError = '';
    if (shouldOpen) {
      const opener = typeof options.openBrowser === 'function' ? options.openBrowser : openUrlInBrowser;
      try {
        const outcome = await opener(url);
        if (outcome && outcome.ok === false) openError = outcome.error || '无法打开默认浏览器';
        else opened = true;
      } catch (error) {
        openError = errText(error);
      }
    }
    const data = {
      ok: true,
      url,
      opened,
      ...(projectId ? { projectId, ...(projectName ? { projectName } : {}) } : {}),
      webStarted: web.started === true,
      ...(openError ? { openError } : {}),
    };
    let text = projectId
      ? `项目 ${projectId}${projectName ? `「${projectName}」` : ''} 的打开链接：${url}`
      : `蘑菇鸭 Web UI：${url}`;
    if (shouldOpen) {
      text += opened
        ? '\n已请求系统默认浏览器打开（如未弹出，请手动复制链接）。'
        : `\n未能自动打开浏览器：${openError || '未知错误'}；请手动复制上面的链接。`;
    } else {
      text += '\n未自动打开浏览器（open=false）；可手动访问该链接，或传 open:true 由系统浏览器打开。';
    }
    if (web.started) text += '\n（本次调用启动了本地 Web UI，MCP 网关退出时会一并关闭它。）';
    return okOutcome(text, data);
  }

  // ------------------------------ 资源 / 健康 / 清单 ------------------------------

  function getManifest(overrides = {}) {
    return buildAgentManifest({
      mcpUrl: overrides.mcpUrl || state.mcpUrl,
      sseUrl: overrides.sseUrl || state.sseUrl,
      webUrl: overrides.webUrl || webBaseUrl(),
      repoRoot: overrides.repoRoot || rootDir,
      ...(overrides.healthUrl ? { healthUrl: overrides.healthUrl } : {}),
      ...(overrides.discoveryUrl ? { discoveryUrl: overrides.discoveryUrl } : {}),
    });
  }

  async function getHealth() {
    let snapshot = null;
    let plugins = [];
    let projects = [];
    try {
      snapshot = await getHardware();
      plugins = (await loadPluginsWithFit(snapshot)).plugins;
    } catch (error) {
      log?.warn?.(`[moguya-agent] health 读取插件/硬件失败：${errText(error)}`);
    }
    try {
      projects = await runtime.listProjects();
    } catch {
      projects = [];
    }
    return {
      ok: true,
      name: 'moguya-agent',
      version: APP_VERSION,
      mcpUrl: state.mcpUrl,
      sseUrl: state.sseUrl,
      webUrl: webBaseUrl(),
      webRunning: Boolean(state.web.url),
      dataDir,
      pluginsRoot,
      hardware: hardwareSummaryOf(snapshot),
      counts: {
        plugins: plugins.length,
        installed: plugins.filter((plugin) => isPluginInstalled(plugin)).length,
        projects: projects.length,
      },
      transport: 'streamable-http',
      tools: 16,
    };
  }

  async function readResource(uri) {
    switch (uri) {
      case 'moguya://status':
        return { mimeType: 'application/json', text: JSON.stringify((await toolStatus({})).data, null, 2) };
      case 'moguya://hardware':
        return { mimeType: 'application/json', text: JSON.stringify((await toolHardware({ refresh: false })).data, null, 2) };
      case 'moguya://plugins':
        return { mimeType: 'application/json', text: JSON.stringify((await toolListPlugins({})).data, null, 2) };
      case 'moguya://projects':
        return { mimeType: 'application/json', text: JSON.stringify((await toolListProjects({})).data, null, 2) };
      case 'moguya://agent-manifest':
        return { mimeType: 'application/json', text: JSON.stringify(getManifest(), null, 2) };
      default:
        return null;
    }
  }

  // ------------------------------ 工具分发 ------------------------------

  const toolHandlers = Object.freeze({
    moguya_status: toolStatus,
    moguya_hardware: toolHardware,
    moguya_list_plugins: toolListPlugins,
    moguya_get_plugin: toolGetPlugin,
    moguya_install_plugin: toolInstallPlugin,
    moguya_plugin_install_status: toolPluginInstallStatus,
    moguya_plugin_scaffold: toolScaffold,
    moguya_plugin_write_file: toolWriteFile,
    moguya_plugin_validate: toolValidatePlugin,
    moguya_list_projects: toolListProjects,
    moguya_get_project: toolGetProject,
    moguya_import_image: toolImportImage,
    moguya_create_image: toolCreateImage,
    moguya_edit_image: toolEditImage,
    moguya_start_web: toolStartWeb,
    moguya_open_app: toolOpenApp,
  });

  async function callTool(name, args = {}) {
    const handler = toolHandlers[name];
    if (typeof handler !== 'function') {
      return failOutcome(`未知工具：${name}`, { code: 'tool_not_found' });
    }
    try {
      return await handler(isPlainObject(args) ? args : {});
    } catch (error) {
      log?.error?.(`[moguya-agent] 工具 ${name} 执行异常：${errText(error)}`);
      return failOutcome(`工具 ${name} 执行失败：${errText(error) || '未知错误'}`, {
        code: 'internal_error',
        tool: name,
      });
    }
  }

  async function close() {
    if (state.web.startedByAgent && state.web.server) {
      await closeAgentWeb();
    }
  }

  return {
    appVersion: APP_VERSION,
    rootDir,
    dataDir,
    pluginsRoot,
    state,
    runtime,
    mcpUrl: state.mcpUrl,
    sseUrl: state.sseUrl,
    autoWeb: options.autoWeb === true,
    callTool,
    getManifest,
    getHealth,
    readResource,
    ensureWeb,
    probeWebHealth,
    close,
    closeAgentWeb,
    toolNames: Object.keys(toolHandlers),
  };
}
