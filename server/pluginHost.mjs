/**
 * 图像插件宿主（Node 运行时，Electron 与本地 Web 模式共用）。
 *
 * 约定：
 *   - 每个插件位于 <pluginsRoot>/<dir>/，含 plugin.json 与 ESM 入口（默认 index.mjs）。
 *   - 每个插件固定一种 `type`：`llm` / `comfyui` / `local-comfyui`。
 *   - 运行时 provider 只允许 `llm`（大模型 API）或 `comfyui`（ComfyUI HTTP API）；
 *     `local-comfyui` 使用 comfyui provider，但连接配置来自 settings.localComfyui。
 *     其余 provider（本地 ONNX、本地 Python 服务等）会被拒绝。
 *   - manifest.engines 声明与宿主版本/插件 API 的兼容范围；不兼容插件会被标记且拒绝执行。
 *   - 插件入口调用 `execute(ctx)`，返回 `{ image: 'data:image/...' }`。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  applyMaskOutlineToImage,
  finalizePluginResult,
  inspectImage,
  parseImageDataUrl,
} from './imageOps.mjs';
import {
  evaluateInstallStatus,
  getPluginInstallJob as getInstallJob,
  isInstallableManifest,
  resetPluginInstallJobs,
  startPluginInstall as startInstallJob,
} from './pluginInstaller.mjs';
import { editImageWithLlm, testLlmProvider, validateLlmConfig } from './providers/llm.mjs';
import { runComfyWorkflow, testComfyUi } from './providers/comfyui.mjs';
import { checkPluginCompatibility, APP_VERSION, PLUGIN_API_VERSION } from './appInfo.mjs';
import { evaluateHardwareFit, normalizeHardwareSpec } from './pluginHardware.mjs';

export const ALLOWED_IMAGE_PROVIDER_KINDS = Object.freeze(['comfyui', 'llm']);
export const ALLOWED_PLUGIN_TYPES = Object.freeze(['llm', 'comfyui', 'local-comfyui']);

const PLUGIN_TYPE_TO_PROVIDER = Object.freeze({
  llm: 'llm',
  comfyui: 'comfyui',
  'local-comfyui': 'comfyui',
});

// 允许点号以便 id 直接体现模型版本（如 qwen-image-2.1-remove-object）；不允许路径分隔符。
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const DEFAULT_MAX_IMAGE_BYTES = 40 * 1024 * 1024;

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function asNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function normalizeRoot(pluginsRoot) {
  if (!pluginsRoot) throw new Error('未配置插件目录（pluginsRoot）');
  return path.resolve(pluginsRoot);
}

async function readJson(filePath) {
  const raw = await fs.readFile(filePath, 'utf-8');
  return JSON.parse(raw.replace(/^\uFEFF/, ''));
}

function isInside(parent, target) {
  const rel = path.relative(parent, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))];
}

function publicInstall(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const models = (Array.isArray(raw.models) ? raw.models : [])
    .filter((item) => item && typeof item === 'object' && asText(item.name))
    .map((item) => ({
      ...(asText(item.id) ? { id: asText(item.id) } : {}),
      name: asText(item.name),
      required: item.required !== false,
      ...(asText(item.location) ? { location: asText(item.location) } : {}),
      ...(asText(item.note) ? { note: asText(item.note) } : {}),
      ...(asText(item.path) ? { path: asText(item.path) } : {}),
      ...(asText(item.kind) ? { kind: asText(item.kind) } : {}),
      ...(asNumber(item.sizeBytes) ? { sizeBytes: asNumber(item.sizeBytes) } : {}),
      ...(asText(item.sha256) ? { sha256: asText(item.sha256) } : {}),
      ...(asText(item.url) ? { url: asText(item.url) } : {}),
    }));
  // 社区 ComfyUI 自定义节点包：只透传展示/安装所需字段；非法包或缺少 path/url 的文件直接丢弃。
  const customNodes = (Array.isArray(raw.customNodes) ? raw.customNodes : [])
    .filter(
      (pack) =>
        pack && typeof pack === 'object' && asText(pack.id) && asText(pack.name) && asText(pack.target),
    )
    .map((pack) => {
      const files = (Array.isArray(pack.files) ? pack.files : [])
        .filter((file) => file && typeof file === 'object' && asText(file.path) && asText(file.url))
        .map((file) => {
          const filePath = asText(file.path);
          return {
            ...(asText(file.id) ? { id: asText(file.id) } : {}),
            name: asText(file.name) || filePath,
            path: filePath,
            url: asText(file.url),
            ...(asNumber(file.sizeBytes) ? { sizeBytes: asNumber(file.sizeBytes) } : {}),
            ...(asText(file.sha256) ? { sha256: asText(file.sha256) } : {}),
            ...(asText(file.note) ? { note: asText(file.note) } : {}),
          };
        });
      return {
        id: asText(pack.id),
        name: asText(pack.name),
        target: asText(pack.target),
        ...(asText(pack.repo) ? { repo: asText(pack.repo) } : {}),
        ...(asText(pack.commit) ? { commit: asText(pack.commit) } : {}),
        ...(asText(pack.note) ? { note: asText(pack.note) } : {}),
        files,
      };
    })
    .filter((pack) => pack.files.length > 0);
  const methods = (Array.isArray(raw.methods) ? raw.methods : [])
    .filter((item) => item && typeof item === 'object' && asText(item.label))
    .map((item, index) => ({
      id: asText(item.id) || `method-${index + 1}`,
      label: asText(item.label),
      ...(asText(item.description) ? { description: asText(item.description) } : {}),
      ...(Array.isArray(item.steps)
        ? { steps: item.steps.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()) }
        : {}),
      ...(asText(item.where) ? { where: asText(item.where) } : {}),
    }));
  const notes = normalizeStringList(raw.notes);
  const workflow =
    raw.workflow && typeof raw.workflow === 'object' && asText(raw.workflow.source) && asText(raw.workflow.target)
      ? {
          ...(asText(raw.workflow.id) ? { id: asText(raw.workflow.id) } : {}),
          name: asText(raw.workflow.name) || 'ComfyUI 工作流',
          source: asText(raw.workflow.source),
          target: asText(raw.workflow.target),
          ...(asText(raw.workflow.note) ? { note: asText(raw.workflow.note) } : {}),
        }
      : undefined;
  if (!models.length && !customNodes.length && !methods.length && !notes.length && !workflow) {
    return undefined;
  }
  return {
    ...(asText(raw.kind) ? { kind: asText(raw.kind) } : {}),
    ...(models.length ? { models } : {}),
    ...(customNodes.length ? { customNodes } : {}),
    ...(workflow ? { workflow } : {}),
    ...(methods.length ? { methods } : {}),
    ...(notes.length ? { notes } : {}),
  };
}

function publicAdjustPanelPart(part) {
  if (!part || typeof part !== 'object' || !asText(part.title)) return null;
  const controls = normalizeStringList(part.controls);
  return {
    title: asText(part.title),
    ...(asText(part.description) ? { description: asText(part.description) } : {}),
    ...(controls.length ? { controls } : {}),
  };
}

function publicAdjustPanel(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const canvas = publicAdjustPanelPart(raw.canvas);
  const sidebar = publicAdjustPanelPart(raw.sidebar);
  if (!canvas && !sidebar) return undefined;
  return { ...(canvas ? { canvas } : {}), ...(sidebar ? { sidebar } : {}) };
}

function publicManifest(loaded, settings) {
  const manifest = loaded.manifest;
  const compatibleModelCapabilities =
    manifest.type === 'llm'
      ? normalizeStringList(manifest.compatibleModelCapabilities).length
        ? normalizeStringList(manifest.compatibleModelCapabilities)
        : [manifest.capability]
      : normalizeStringList(manifest.compatibleModelCapabilities);
  const pluginPreference =
    settings && typeof settings === 'object' && settings.pluginSettings
      ? settings.pluginSettings[manifest.id]
      : undefined;
  const install = publicInstall(manifest.install);
  const adjustPanel = publicAdjustPanel(manifest.adjustPanel);
  // 只透传归一化后的量化/显存声明；非法或缺失时不下发 hardware 字段。
  const hardware = normalizeHardwareSpec(manifest.hardware);
  const capabilityLabel = asText(manifest.capabilityLabel) || manifest.capability;
  const tags = [
    ...new Set([capabilityLabel, ...normalizeStringList(manifest.tags)].filter(Boolean)),
  ];
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version || '0.0.0',
    description: manifest.description || '',
    capability: manifest.capability,
    capabilityLabel,
    tags,
    type: manifest.type,
    providers: manifest.providers,
    compatibleModelCapabilities,
    maskRequiredFor: manifest.maskRequiredFor || [],
    defaults: {
      prompt: asText(manifest.defaults?.prompt),
      ...(asText(manifest.defaults?.negativePrompt)
        ? { negativePrompt: asText(manifest.defaults?.negativePrompt) }
        : {}),
      ...(Number.isFinite(manifest.defaults?.steps) ? { steps: manifest.defaults.steps } : {}),
      ...(Number.isFinite(manifest.defaults?.cfg) ? { cfg: manifest.defaults.cfg } : {}),
      ...(Number.isFinite(manifest.defaults?.denoise) ? { denoise: manifest.defaults.denoise } : {}),
      ...(typeof manifest.defaults?.preserveSize === 'boolean'
        ? { preserveSize: manifest.defaults.preserveSize }
        : {}),
      ...(Number.isFinite(manifest.defaults?.brushSize)
        ? { brushSize: manifest.defaults.brushSize }
        : {}),
    },
    ui: {
      imageLayerTool: manifest.ui?.imageLayerTool !== false,
      projectEntry: manifest.ui?.projectEntry === true,
      hideAdvancedParams: manifest.ui?.hideAdvancedParams === true,
      hideCheckpoint: manifest.ui?.hideCheckpoint === true,
      generation: manifest.ui?.generation === true,
      outpaint: manifest.ui?.outpaint === true,
      ...(asText(manifest.ui?.promptPlaceholder)
        ? { promptPlaceholder: asText(manifest.ui?.promptPlaceholder) }
        : {}),
      ...(Array.isArray(manifest.ui?.promptPresets)
        ? {
            promptPresets: manifest.ui.promptPresets
              .filter(
                (preset) =>
                  preset &&
                  typeof preset === 'object' &&
                  asText(preset.label) &&
                  asText(preset.prompt),
              )
              .map((preset) => ({
                label: asText(preset.label),
                prompt: asText(preset.prompt),
              })),
          }
        : {}),
    },
    ...(manifest.source && typeof manifest.source === 'object'
      ? { source: manifest.source }
      : {}),
    ...(manifest.maskOutline && typeof manifest.maskOutline === 'object'
      ? {
          maskOutline: {
            ...(Array.isArray(manifest.maskOutline.color)
              ? { color: manifest.maskOutline.color }
              : {}),
            ...(Number.isFinite(Number(manifest.maskOutline.gap))
              ? { gap: Number(manifest.maskOutline.gap) }
              : {}),
            ...(Number.isFinite(Number(manifest.maskOutline.width))
              ? { width: Number(manifest.maskOutline.width) }
              : {}),
            ...(Number.isFinite(Number(manifest.maskOutline.widthLarge))
              ? { widthLarge: Number(manifest.maskOutline.widthLarge) }
              : {}),
            ...(Number.isFinite(Number(manifest.maskOutline.largeShortSide))
              ? { largeShortSide: Number(manifest.maskOutline.largeShortSide) }
              : {}),
            ...(asText(manifest.maskOutline.preservePrompt)
              ? { preservePrompt: asText(manifest.maskOutline.preservePrompt) }
              : {}),
            ...(asText(manifest.maskOutline.promptSuffix)
              ? { promptSuffix: asText(manifest.maskOutline.promptSuffix) }
              : {}),
          },
        }
      : {}),
    ...(loaded.workflowTemplate !== undefined ? { workflowTemplate: loaded.workflowTemplate } : {}),
    ...(manifest.supportsWorkflowOverride === true ? { supportsWorkflowOverride: true } : {}),
    compatibility: loaded.compatibility,
    ...(hardware ? { hardware } : {}),
    ...(install ? { install } : {}),
    ...(adjustPanel ? { adjustPanel } : {}),
    enabled: pluginPreference?.enabled !== false,
    ...(Number.isFinite(Number(manifest.order)) ? { order: Number(manifest.order) } : {}),
  };
}

/**
 * 读取并校验单个插件目录。非法插件返回 { error }；调用方决定跳过或报错。
 */
async function readPluginDir(pluginsRoot, dirName) {
  const root = normalizeRoot(pluginsRoot);
  const dir = path.join(root, dirName);
  const manifestPath = path.join(dir, 'plugin.json');
  let manifest;
  try {
    manifest = await readJson(manifestPath);
  } catch (e) {
    return { error: `读取 plugin.json 失败：${e instanceof Error ? e.message : String(e)}` };
  }
  if (!manifest || typeof manifest !== 'object') return { error: 'plugin.json 不是对象' };
  const id = asText(manifest.id);
  if (!PLUGIN_ID_RE.test(id)) return { error: `插件 id 非法：${id || '(空)'}` };
  if (id !== dirName) return { error: `插件目录名必须与 id 一致（期望 ${id}）` };
  if (!asText(manifest.name)) return { error: '缺少插件名称 name' };
  if (!asText(manifest.capability)) return { error: '缺少能力标识 capability' };

  // provider 白名单：任何非 llm / comfyui 的声明都拒绝（不执行入口）
  const declaredProviders = normalizeStringList(manifest.providers);
  if (!declaredProviders.length) return { error: '必须声明 providers（comfyui / llm）' };
  const invalidProviders = declaredProviders.filter((p) => !ALLOWED_IMAGE_PROVIDER_KINDS.includes(p));
  if (invalidProviders.length) {
    return {
      error: `不允许的 provider：${invalidProviders.join('、')}；图像操作只能使用 comfyui 或 llm`,
    };
  }

  // 插件类型：每个插件固定一种；兼容旧的仅声明 providers 的 manifest（按唯一 provider 推断）
  let type = asText(manifest.type);
  if (!type) {
    if (declaredProviders.length === 1) {
      type = declaredProviders[0] === 'llm' ? 'llm' : 'comfyui';
    } else {
      return { error: '缺少插件类型 type（llm / comfyui / local-comfyui）' };
    }
  }
  if (!ALLOWED_PLUGIN_TYPES.includes(type)) {
    return { error: `不支持的插件类型：${type}；只允许 llm / comfyui / local-comfyui` };
  }
  const expectedProvider = PLUGIN_TYPE_TO_PROVIDER[type];
  if (!declaredProviders.includes(expectedProvider)) {
    return { error: `插件类型 ${type} 必须声明 provider ${expectedProvider}` };
  }
  const mismatched = declaredProviders.filter((p) => p !== expectedProvider);
  if (mismatched.length) {
    return {
      error: `插件类型 ${type} 只能使用 provider ${expectedProvider}（声明的 ${mismatched.join('、')} 不允许）`,
    };
  }
  const providers = [expectedProvider];

  const entryRel = asText(manifest.entry) || 'index.mjs';
  const entryPath = path.resolve(dir, entryRel);
  if (!isInside(dir, entryPath)) return { error: 'entry 必须位于插件目录内' };
  try {
    const st = await fs.stat(entryPath);
    if (!st.isFile()) return { error: 'entry 不是文件' };
  } catch {
    return { error: `找不到入口文件：${entryRel}` };
  }
  let workflowTemplate;
  const workflowRel = asText(manifest.workflow);
  if (workflowRel) {
    const workflowPath = path.resolve(dir, workflowRel);
    if (!isInside(dir, workflowPath)) return { error: 'workflow 必须位于插件目录内' };
    try {
      workflowTemplate = await fs.readFile(workflowPath, 'utf-8');
      JSON.parse(workflowTemplate);
    } catch (e) {
      return { error: `读取或解析工作流失败：${e instanceof Error ? e.message : String(e)}` };
    }
  }
  const maskRequiredFor = normalizeStringList(manifest.maskRequiredFor).filter((p) =>
    providers.includes(p),
  );
  const compatibility = checkPluginCompatibility(manifest);
  const normalizedManifest = {
    ...manifest,
    id,
    name: asText(manifest.name),
    version: asText(manifest.version) || '0.0.0',
    description: asText(manifest.description),
    capability: asText(manifest.capability),
    capabilityLabel: asText(manifest.capabilityLabel) || asText(manifest.capability),
    type,
    providers,
    compatibleModelCapabilities: normalizeStringList(manifest.compatibleModelCapabilities),
    maskRequiredFor,
    engines: manifest.engines && typeof manifest.engines === 'object' ? manifest.engines : {},
    hardware: normalizeHardwareSpec(manifest.hardware),
  };
  return {
    id,
    dir,
    entryPath,
    manifest: normalizedManifest,
    workflowTemplate,
    compatibility,
  };
}

async function listPluginDirs(pluginsRoot) {
  const root = normalizeRoot(pluginsRoot);
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw new Error(`读取插件目录失败：${e instanceof Error ? e.message : String(e)}`);
  }
  return entries
    .filter(
      (e) =>
        e.isDirectory() &&
        !e.name.startsWith('.') &&
        !e.name.startsWith('_') &&
        e.name !== 'node_modules',
    )
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * 列出 plugins/ 中合法的图像插件。非法插件会被跳过并打印原因。
 * 传入 getSettings 时会合并每个插件的 enabled 状态；否则 enabled 默认为 true。
 * 传入 hardware（getHardwareSnapshot 的返回值）时，为每个插件附加 hardwareFit（量化/显存适配判定）；
 * 不传时不附加 hardwareFit，保持既有调用方与测试的输出稳定。
 * @param {{pluginsRoot?: string, getSettings?: (() => any) | any, hardware?: any, log?: {warn?: (msg: string) => void}}} [options]
 */
export async function listPlugins({ pluginsRoot, getSettings, hardware, log = console } = {}) {
  const dirs = await listPluginDirs(pluginsRoot);
  const hasHardware = Boolean(hardware && typeof hardware === 'object');
  let settings = null;
  if (getSettings !== undefined) {
    try {
      settings = (typeof getSettings === 'function' ? await getSettings() : getSettings) || {};
    } catch (e) {
      log?.warn?.(
        `[plugins] 读取设置失败，仅返回插件元数据：${e instanceof Error ? e.message : String(e)}`,
      );
      settings = null;
    }
  }
  const out = [];
  for (const dirName of dirs) {
    const loaded = await readPluginDir(pluginsRoot, dirName);
    if (loaded.error) {
      log?.warn?.(`[plugins] 跳过 ${dirName}：${loaded.error}`);
      continue;
    }
    const pub = publicManifest(loaded, settings);
    if (hasHardware) {
      pub.hardwareFit = evaluateHardwareFit(pub, hardware);
    }
    if (isInstallableManifest(loaded.manifest) && settings) {
      try {
        pub.installStatus = await evaluateInstallStatus({
          manifest: loaded.manifest,
          pluginDir: loaded.dir,
          settings,
        });
      } catch (e) {
        log?.warn?.(
          `[plugins] 检查 ${dirName} 安装状态失败：${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    out.push(pub);
  }
  out.sort((a, b) => {
    const ao = Number.isFinite(a.order) ? a.order : 1000;
    const bo = Number.isFinite(b.order) ? b.order : 1000;
    if (ao !== bo) return ao - bo;
    return a.id.localeCompare(b.id);
  });
  return out;
}

async function loadPlugin(pluginsRoot, pluginId) {
  const id = asText(pluginId);
  if (!PLUGIN_ID_RE.test(id)) throw new Error('插件 id 非法');
  const loaded = await readPluginDir(pluginsRoot, id);
  if (loaded.error) throw new Error(loaded.error);
  let stat;
  try {
    stat = await fs.stat(loaded.entryPath);
  } catch {
    throw new Error('插件入口文件不存在');
  }
  let mod;
  try {
    // mtime 查询参数让开发时修改插件代码后下一次运行即可生效
    const modUrl = `${pathToFileURL(loaded.entryPath).href}?v=${Math.floor(stat.mtimeMs)}`;
    mod = await import(modUrl);
  } catch (e) {
    throw new Error(`加载插件入口失败：${e instanceof Error ? e.message : String(e)}`);
  }
  const execute = typeof mod.execute === 'function' ? mod.execute : mod.default?.execute;
  if (typeof execute !== 'function') {
    throw new Error('插件入口必须导出 execute(ctx) 函数');
  }
  return { ...loaded, execute };
}

function modelCapabilities(model) {
  return Array.isArray(model?.capabilityKeys)
    ? model.capabilityKeys.filter((x) => typeof x === 'string')
    : [];
}

function assertImageInput(image, label, maxBytes) {
  const { buffer } = parseImageDataUrl(image, label);
  if (buffer.length > maxBytes) {
    throw new Error(
      `${label}过大（${(buffer.length / 1024 / 1024).toFixed(1)} MB），上限 ${Math.round(maxBytes / 1024 / 1024)} MB`,
    );
  }
}

function resolveProvider(manifest, settings, ref) {
  if (!ref || typeof ref !== 'object') throw new Error('缺少 provider 选择');
  const kind = asText(ref.kind);
  const id = asText(ref.id);
  const requestedType = asText(ref.type) || manifest.type;
  if (!ALLOWED_IMAGE_PROVIDER_KINDS.includes(kind)) {
    throw new Error('图像操作只允许使用 ComfyUI 或大模型 API');
  }
  if (requestedType !== manifest.type) {
    throw new Error(
      `插件「${manifest.name}」类型为 ${manifest.type}，不能使用 ${requestedType || '未知'} 后端`,
    );
  }

  if (manifest.type === 'llm') {
    if (kind !== 'llm') throw new Error('该插件仅支持大模型 API 后端');
    const models = Array.isArray(settings?.models) ? settings.models : [];
    const model = models.find((m) => m?.id === id);
    if (!model) throw new Error('未找到所选的大模型 API 配置，请到「通用配置 → 大模型 API」检查');
    const accepted = normalizeStringList(manifest.compatibleModelCapabilities).length
      ? normalizeStringList(manifest.compatibleModelCapabilities)
      : [manifest.capability];
    const caps = modelCapabilities(model);
    if (!accepted.some((c) => caps.includes(c))) {
      const display = asText(model.name) || asText(model.model) || id;
      throw new Error(
        `模型「${display}」未启用「${manifest.capabilityLabel || manifest.capability}」所需的图像能力，请在「通用配置 → 大模型 API」中勾选能力 tag`,
      );
    }
    const configError = validateLlmConfig(model);
    if (configError) throw new Error(configError);
    return {
      kind: 'llm',
      type: 'llm',
      id,
      displayName: asText(model.name) || asText(model.model) || id,
      editImage: async (input) => editImageWithLlm({ model, ...input }),
    };
  }

  if (kind !== 'comfyui') throw new Error('该插件仅支持 ComfyUI 后端');

  if (manifest.type === 'local-comfyui') {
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
    return {
      kind: 'comfyui',
      type: 'local-comfyui',
      id: 'local',
      displayName: asText(cfg.name) || '本地 ComfyUI',
      runWorkflow: async (input) => runComfyWorkflow({ config: cfg, ...input }),
    };
  }

  // manifest.type === 'comfyui'：使用「通用配置」中的远程/其他 ComfyUI 连接
  const configs = Array.isArray(settings?.comfyuiConfigs) ? settings.comfyuiConfigs : [];
  const config = configs.find((c) => c?.id === id);
  if (!config) {
    throw new Error('未找到所选 ComfyUI 连接，请到「配置 → 通用配置 → ComfyUI 连接」添加或选择');
  }
  if (config.enabled === false) throw new Error('所选 ComfyUI 连接已停用');
  if (!asText(config.baseUrl)) throw new Error('所选 ComfyUI 连接未填写地址');
  return {
    kind: 'comfyui',
    type: 'comfyui',
    id,
    displayName: asText(config.name) || asText(config.baseUrl) || id,
    runWorkflow: async (input) => runComfyWorkflow({ config, ...input }),
  };
}

function pickPluginDefaults(pc, pluginDefaults) {
  const out = {};
  if (pc && typeof pc === 'object') {
    if (asText(pc.prompt)) out.prompt = asText(pc.prompt);
    if (asText(pc.negativePrompt)) out.negativePrompt = asText(pc.negativePrompt);
    if (asText(pc.checkpoint)) out.checkpoint = asText(pc.checkpoint);
    if (Number.isFinite(Number(pc.steps))) out.steps = Number(pc.steps);
    if (Number.isFinite(Number(pc.cfg))) out.cfg = Number(pc.cfg);
    if (Number.isFinite(Number(pc.denoise))) out.denoise = Number(pc.denoise);
    if (asText(pc.workflow)) out.workflow = asText(pc.workflow);
    if (typeof pc.preserveSize === 'boolean') out.preserveSize = pc.preserveSize;
    if (Number.isFinite(Number(pc.seed))) out.seed = Number(pc.seed);
  }
  return out;
}

/**
 * 执行一次图像插件。所有预期内错误都会以 {ok:false,error} 返回，不向调用方抛异常。
 * @param {{pluginsRoot?: string, getSettings?: (() => any) | any, request?: any, log?: {warn?: (msg: string) => void}}} [options]
 */
export async function runPlugin({ pluginsRoot, getSettings, request, log = console } = {}) {
  const started = Date.now();
  let pluginId = '';
  try {
    if (!request || typeof request !== 'object') throw new Error('请求参数无效');
    pluginId = asText(request.pluginId);
    const providerRef = {
      kind: asText(request.provider?.kind),
      id: asText(request.provider?.id),
      type: asText(request.provider?.type),
    };
    const plugin = await loadPlugin(pluginsRoot, pluginId);
    if (!plugin.compatibility.supported) {
      throw new Error(`插件与当前应用版本不兼容：${plugin.compatibility.reason || '版本范围不匹配'}`);
    }
    const settings = (typeof getSettings === 'function' ? await getSettings() : getSettings) || {};
    const pluginConfig =
      settings.pluginSettings && typeof settings.pluginSettings === 'object'
        ? settings.pluginSettings[pluginId] || {}
        : {};
    if (pluginConfig.enabled === false) {
      throw new Error('该插件已禁用，请到「配置 → 插件配置」中启用后再试');
    }
    if (providerRef.kind && providerRef.kind !== PLUGIN_TYPE_TO_PROVIDER[plugin.manifest.type]) {
      throw new Error(`插件「${plugin.manifest.name}」不支持 ${providerRef.kind} 后端`);
    }
    if (isInstallableManifest(plugin.manifest)) {
      const installStatus = await evaluateInstallStatus({
        manifest: plugin.manifest,
        pluginDir: plugin.dir,
        settings,
      });
      if (!installStatus.ok) {
        throw new Error(installStatus.error || '插件安装检查失败');
      }
      if (!installStatus.installed) {
        const missingByKind = (kind) =>
          installStatus.missing.filter((item) => item.kind === kind).length;
        const breakdown = [
          missingByKind('model') > 0 ? `模型 ${missingByKind('model')} 项` : '',
          missingByKind('node') > 0 ? `自定义节点 ${missingByKind('node')} 项` : '',
          missingByKind('workflow') > 0 ? `工作流 ${missingByKind('workflow')} 项` : '',
        ].filter(Boolean);
        throw new Error(
          `插件安装不完整：缺少 ${installStatus.missing.length} 项模型/工作流/自定义节点${
            breakdown.length ? `（${breakdown.join(' + ')}）` : ''
          }。请到「配置 → 插件配置 → 详细配置 → 安装检查」中下载安装后再运行。`,
        );
      }
    }
    const maxBytes = Number(process.env.MOGUYA_MAX_IMAGE_BYTES) || DEFAULT_MAX_IMAGE_BYTES;
    assertImageInput(request.image, '输入图片', maxBytes);
    if (request.mask) assertImageInput(request.mask, '遮罩', 20 * 1024 * 1024);
    const resolvedProvider = resolveProvider(plugin.manifest, settings, providerRef);

    const defaultsFromConfig = pickPluginDefaults(pluginConfig, plugin.manifest.defaults || {});
    const requestOptions =
      request.options && typeof request.options === 'object' ? { ...request.options } : {};
    // 优先级：manifest 默认值 < 插件配置默认值 < 本次请求显式参数。
    // （SD 1.5 Inpainting 等插件的 steps/cfg/denoise 默认值来自 manifest.defaults；
    //   不能只依赖 provider 的兜底 24 步 / 7 CFG。）
    const options = {
      ...(plugin.manifest.defaults && typeof plugin.manifest.defaults === 'object'
        ? plugin.manifest.defaults
        : {}),
      ...defaultsFromConfig,
      ...requestOptions,
    };
    const prompt =
      asText(request.prompt) ||
      asText(pluginConfig.prompt) ||
      asText(plugin.manifest.defaults?.prompt);
    const negativePrompt =
      asText(request.negativePrompt) ||
      asText(pluginConfig.negativePrompt) ||
      asText(plugin.manifest.defaults?.negativePrompt);

    // 某些插件（如 P-Q-Image-2.1-Remove-Object）需要把遮罩画成图片上的红色轮廓，而不是上传遮罩文件。
    // 这属于宿主提供的通用遮罩预处理：manifest.maskOutline 声明轮廓几何与提示词后缀。
    let imageForPlugin = request.image;
    let maskForPlugin = request.mask || null;
    let promptForPlugin = prompt;
    let maskOutlineApplied = false;
    const maskOutline = plugin.manifest.maskOutline;
    if (maskOutline && request.mask) {
      const outlined = await applyMaskOutlineToImage({
        imageDataUrl: request.image,
        maskDataUrl: request.mask,
        outline: maskOutline,
      });
      if (outlined.drawn) {
        imageForPlugin = outlined.image;
        maskOutlineApplied = true;
        // 先追加「保留红框外内容」的约束，再追加官方轮廓说明（官方后缀保持在末尾）。
        // 若用户提示词已包含同一句，则不重复追加。
        const clauses = [asText(maskOutline.preservePrompt), asText(maskOutline.promptSuffix)].filter(
          Boolean,
        );
        for (const clause of clauses) {
          if (!promptForPlugin.toLowerCase().includes(clause.toLowerCase())) {
            promptForPlugin = `${promptForPlugin.trim()} ${clause}`.trim();
          }
        }
      }
      // 遮罩已消费为图片轮廓，不再作为 ComfyUI 的 mask 文件上传。
      maskForPlugin = null;
    }

    const ctx = {
      pluginId,
      image: imageForPlugin,
      mask: maskForPlugin,
      provider: resolvedProvider,
      prompt: promptForPlugin,
      negativePrompt,
      options,
      defaults: plugin.manifest.defaults || {},
      workflowTemplate: plugin.workflowTemplate,
    };
    const result = await plugin.execute(ctx);
    if (!result || typeof result !== 'object' || typeof result.image !== 'string' || !result.image) {
      throw new Error('插件未返回图片结果');
    }

    const { buffer: originalBuffer } = parseImageDataUrl(request.image, '输入图片');
    const originalInfo = await inspectImage(originalBuffer, '输入图片');
    const preserveSize =
      typeof options.preserveSize === 'boolean'
        ? options.preserveSize
        : typeof plugin.manifest.defaults?.preserveSize === 'boolean'
          ? plugin.manifest.defaults.preserveSize
          : true;
    const finalized = await finalizePluginResult({
      image: result.image,
      originalBuffer,
      originalSize: { width: originalInfo.width, height: originalInfo.height },
      preserveSize,
    });
    const providerMeta =
      result.providerMeta && typeof result.providerMeta === 'object' ? result.providerMeta : {};
    return {
      ok: true,
      image: finalized.image,
      meta: {
        ...providerMeta,
        pluginId,
        providerKind: resolvedProvider.kind,
        providerType: plugin.manifest.type,
        providerId: resolvedProvider.id,
        durationMs: Date.now() - started,
        width: finalized.width,
        height: finalized.height,
        preserveSize,
        ...(maskOutline ? { maskOutlineApplied } : {}),
      },
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log?.warn?.(`[plugins] 运行 ${pluginId || '(unknown)'} 失败：${msg}`);
    return { ok: false, error: msg || '插件执行失败' };
  }
}

/**
 * 测试 provider 连通性/配置完整性；不发起会产生费用的生成请求。
 * 设置页可在未保存时传入当前草稿 config；其他调用方只传 id，使用已保存配置。
 * @param {{getSettings?: (() => any) | any, target?: any}} [options]
 */
export async function testProvider({ getSettings, target } = {}) {
  try {
    if (!target || typeof target !== 'object') return { ok: false, message: '缺少测试目标' };
    const settings = (typeof getSettings === 'function' ? await getSettings() : getSettings) || {};
    const id = asText(target.id);
    if (!id) return { ok: false, message: '缺少连接 id' };
    if (target.kind === 'llm') {
      const draft =
        target.config && typeof target.config === 'object' && !Array.isArray(target.config)
          ? target.config
          : null;
      const model =
        draft ||
        (Array.isArray(settings.models) ? settings.models : []).find((m) => m?.id === id);
      if (!model) return { ok: false, message: '未找到该大模型 API 配置' };
      return await testLlmProvider(model);
    }
    if (target.kind === 'comfyui') {
      const draft =
        target.config && typeof target.config === 'object' && !Array.isArray(target.config)
          ? target.config
          : null;
      const config =
        draft ||
        (Array.isArray(settings.comfyuiConfigs) ? settings.comfyuiConfigs : []).find(
          (c) => c?.id === id,
        );
      if (!config) return { ok: false, message: '未找到该 ComfyUI 连接' };
      return await testComfyUi(config);
    }
    return { ok: false, message: '不支持的 provider 类型' };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

// ---------- 本地 ComfyUI 插件安装 ----------

async function loadPluginDescriptor(pluginsRoot, pluginId) {
  const id = asText(pluginId);
  if (!PLUGIN_ID_RE.test(id)) throw new Error('插件 id 非法');
  const loaded = await readPluginDir(pluginsRoot, id);
  if (loaded.error) throw new Error(loaded.error);
  return loaded;
}

/**
 * 检查本地 ComfyUI 插件所需模型/自定义节点/工作流是否已安装（基于已保存的 settings.localComfyui.installDir）。
 * 返回 { ok, applicable, installed, canInstall, installDir, items, missing, missingBytes, totalBytes, error? }。
 */
export async function checkPluginInstall({ pluginsRoot, pluginId, getSettings } = {}) {
  try {
    const loaded = await loadPluginDescriptor(pluginsRoot, pluginId);
    if (!isInstallableManifest(loaded.manifest)) {
      return {
        ok: true,
        applicable: false,
        installed: true,
        canInstall: false,
        installDir: '',
        items: [],
        missing: [],
        missingBytes: 0,
        totalBytes: 0,
      };
    }
    const settings = (typeof getSettings === 'function' ? await getSettings() : getSettings) || {};
    return await evaluateInstallStatus({
      manifest: loaded.manifest,
      pluginDir: loaded.dir,
      settings,
    });
  } catch (e) {
    return {
      ok: false,
      applicable: true,
      installed: false,
      canInstall: false,
      installDir: '',
      items: [],
      missing: [],
      missingBytes: 0,
      totalBytes: 0,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * 用户确认后启动安装（下载缺失模型与自定义节点 + 复制工作流）；进度通过 getPluginInstallJob 查询。
 *
 * 显存安装闸门：传入 hardware 快照时，若插件有待安装的缺失项且当前量化版本显存不足
 * （fit.requiredAck === true），必须先以 acknowledgeHardwareWarning: true 明确确认，否则不创建任务。
 * 不传 hardware 时跳过闸门（兼容既有直接调用/测试）；已安装完整或无需安装的插件不会被拦截。
 * @param {{pluginsRoot?: string, pluginId?: string, getSettings?: (() => any) | any, hardware?: any, acknowledgeHardwareWarning?: boolean, log?: {info?: (msg: string) => void, warn?: (msg: string) => void, error?: (...args: any[]) => void}}} [options]
 */
export async function startPluginInstall({
  pluginsRoot,
  pluginId,
  getSettings,
  hardware,
  acknowledgeHardwareWarning,
  log,
} = {}) {
  try {
    const loaded = await loadPluginDescriptor(pluginsRoot, pluginId);
    if (!isInstallableManifest(loaded.manifest)) {
      return { ok: false, error: '该插件没有可执行的本地安装计划' };
    }
    const settings = (typeof getSettings === 'function' ? await getSettings() : getSettings) || {};
    if (hardware && typeof hardware === 'object') {
      // 已确认并启动的安装任务（同一插件正在运行）不重复拦截，交由底层返回 alreadyRunning。
      const runningJob = getInstallJob(loaded.id);
      if (!runningJob || runningJob.state !== 'running') {
        let status = null;
        try {
          status = await evaluateInstallStatus({
            manifest: loaded.manifest,
            pluginDir: loaded.dir,
            settings,
          });
        } catch {
          status = null;
        }
        const wouldStart = Boolean(
          status &&
            status.ok === true &&
            status.installed !== true &&
            status.canInstall === true &&
            Array.isArray(status.missing) &&
            status.missing.length > 0,
        );
        if (wouldStart) {
          const fit = evaluateHardwareFit(loaded.manifest, hardware);
          if (fit.requiredAck && acknowledgeHardwareWarning !== true) {
            return {
              ok: false,
              code: 'hardware_mismatch',
              error: `显存不足/不匹配：${fit.message} 要求确认后重试（请勾选“我已了解本机显存不足”并重新提交安装）。`,
              hardware: fit,
            };
          }
        }
      }
    }
    return await startInstallJob({
      manifest: loaded.manifest,
      pluginDir: loaded.dir,
      settings,
      log: log || console,
    });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 当前/最近一次安装任务（无则 null） */
export function getPluginInstallJob(pluginId) {
  return getInstallJob(pluginId);
}

export { resetPluginInstallJobs };

/** 供入口/调试使用：给出新的 provider id（纯工具函数）。 */
export function newProviderId(prefix = 'provider') {
  return `${prefix}_${randomUUID().slice(0, 8)}`;
}

export { APP_VERSION, PLUGIN_API_VERSION };
