/**
 * 「蘑菇鸭设置」对话框共用的纯函数：草稿规范化、校验、插件就绪/安装摘要与文案映射。
 *
 * 保持无 React 依赖，方便单测与在 Panel 组件之间共享。
 */
import { CAPABILITY_TAGS } from '@/types/settings';
import type {
  AIModelConfig,
  AISettings,
  ComfyUIConfig,
  ImageApiProtocol,
  LocalComfyuiConfig,
  PluginUserConfig,
} from '@/types/settings';
import { IMAGE_PLUGIN_TYPE_LABELS } from '@/types/plugins';
import type {
  ImagePluginInfo,
  ImagePluginInstallMethod,
  ImagePluginType,
} from '@/types/plugins';

/** 设置对话框的三个主分区：通用配置 / 本地 ComfyUI / 插件配置 */
export type SettingsTab = 'general' | 'local-comfyui' | 'plugins';
/** 兼容旧调用方：旧值 'api' 映射到 general */
export type SettingsTabInput = SettingsTab | 'api';

export function normalizeSettingsTab(tab: string | null | undefined): SettingsTab {
  if (tab === 'plugins') return 'plugins';
  if (tab === 'local-comfyui') return 'local-comfyui';
  return 'general';
}

/** 协议下拉选项（文案与接口协议一一对应） */
export const PROTOCOL_OPTIONS: Array<{ value: ImageApiProtocol; label: string }> = [
  { value: 'openai-images', label: 'OpenAI Images Edits（/images/edits）' },
  { value: 'openai-chat', label: 'Chat Completions（多模态返回图片）' },
];

const CAPABILITY_LABELS: Record<string, string> = {};
for (const tag of CAPABILITY_TAGS) CAPABILITY_LABELS[tag.key] = tag.label;

/** 能力 tag key → 中文展示名；未知 key 原样返回 */
export function capabilityLabel(key: string): string {
  return CAPABILITY_LABELS[key] ?? key;
}

/** provider kind → 展示名 */
export function providerLabel(kind: string): string {
  if (kind === 'llm') return '大模型 API';
  if (kind === 'comfyui') return 'ComfyUI';
  return kind;
}

/** 协议展示名 */
export function protocolLabel(protocol: ImageApiProtocol | string | undefined): string {
  return protocol === 'openai-chat' ? 'Chat Completions' : 'Images Edits';
}

function randomSuffix(): string {
  return Math.random().toString(36).slice(2, 8) || 'x';
}

/**
 * antd 6 的 Select / Switch / InputNumber 等组件 Props 类型没有声明 `data-*`，但运行时会把未知属性透传到根 DOM 节点。
 * 通过对象展开传入 data-testid，避免在每个调用点写类型断言。
 */
export function testIdAttrs(id: string): { 'data-testid': string } {
  return { 'data-testid': id };
}

/** 生成在 existingIds 中不重复的配置 id */
export function uniqueProviderId(prefix: string, existingIds: Iterable<string>): string {
  const existing = new Set(existingIds);
  let id = `${prefix}_${Date.now()}_${randomSuffix()}`;
  while (existing.has(id)) id = `${prefix}_${Date.now()}_${randomSuffix()}`;
  return id;
}

/** 新建大模型 API 草稿：默认 Images Edits 协议 + 去水印/图像编辑能力 */
export function createEmptyModel(existingIds: Iterable<string>): AIModelConfig {
  return {
    id: uniqueProviderId('model', existingIds),
    name: '',
    apiUrl: '',
    apiKey: '',
    model: '',
    capabilityKeys: ['remove_watermark', 'image_edit'],
    protocol: 'openai-images',
    isLocal: false,
  };
}

/** 新建 ComfyUI 连接草稿：默认启用 */
export function createEmptyComfyConfig(existingIds: Iterable<string>): ComfyUIConfig {
  return {
    id: uniqueProviderId('comfy', existingIds),
    name: '',
    baseUrl: '',
    apiKey: '',
    defaultCheckpoint: '',
    enabled: true,
  };
}

// ---------- 本地 ComfyUI ----------

export const LOCAL_COMFYUI_DEFAULT_BASE_URL = 'http://127.0.0.1:8188';

/** 本地 ComfyUI 的默认草稿（单实例；不负责安装/启动 ComfyUI） */
export function createDefaultLocalComfyui(): LocalComfyuiConfig {
  return {
    enabled: false,
    baseUrl: LOCAL_COMFYUI_DEFAULT_BASE_URL,
    apiKey: '',
    defaultCheckpoint: '',
    installDir: '',
  };
}

/** 规范化本地 ComfyUI 配置：补齐缺省字段；已保存的空地址保持为空，交由启用校验拦截 */
export function normalizeLocalComfyui(raw: unknown): LocalComfyuiConfig {
  const defaults = createDefaultLocalComfyui();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const src = raw as Partial<LocalComfyuiConfig> & Record<string, unknown>;
  return {
    ...src,
    enabled: src.enabled === true,
    baseUrl: typeof src.baseUrl === 'string' ? src.baseUrl : defaults.baseUrl,
    apiKey: typeof src.apiKey === 'string' ? src.apiKey : '',
    defaultCheckpoint: typeof src.defaultCheckpoint === 'string' ? src.defaultCheckpoint : '',
    installDir: typeof src.installDir === 'string' ? src.installDir : '',
  };
}

/** 本地 ComfyUI 已启用且填写了地址时才可用（与运行时一致） */
export function isLocalComfyuiDraftUsable(
  local: LocalComfyuiConfig | null | undefined,
): boolean {
  return Boolean(local && local.enabled === true && local.baseUrl?.trim());
}

/** 本地 ComfyUI 模型目录提示：`<installDir 或 ComfyUI 目录>/models/checkpoints` */
export function getLocalComfyuiModelDir(
  local: LocalComfyuiConfig | null | undefined,
): string {
  const installDir = (local?.installDir ?? '').trim().replace(/[\\/]+$/, '');
  return `${installDir || 'ComfyUI 目录'}/models/checkpoints`;
}

// ---------- 草稿规范化 ----------

function normalizeModel(raw: AIModelConfig): AIModelConfig {
  const capabilityKeys = Array.isArray(raw.capabilityKeys)
    ? [
        ...new Set(
          raw.capabilityKeys.filter(
            (key): key is string => typeof key === 'string' && key.trim() !== '',
          ),
        ),
      ]
    : [];
  return {
    ...raw,
    id: typeof raw.id === 'string' ? raw.id : '',
    name: typeof raw.name === 'string' ? raw.name : '',
    apiUrl: typeof raw.apiUrl === 'string' ? raw.apiUrl : '',
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    model: typeof raw.model === 'string' ? raw.model : '',
    capabilityKeys,
    protocol: raw.protocol === 'openai-chat' ? 'openai-chat' : 'openai-images',
    isLocal: raw.isLocal === true,
  };
}

function normalizeComfyConfig(raw: ComfyUIConfig): ComfyUIConfig {
  return {
    ...raw,
    id: typeof raw.id === 'string' ? raw.id : '',
    name: typeof raw.name === 'string' ? raw.name : '',
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    defaultCheckpoint: typeof raw.defaultCheckpoint === 'string' ? raw.defaultCheckpoint : '',
    enabled: raw.enabled !== false,
  };
}

/** 规范化 pluginSettings：仅保留对象值，深拷贝一层，未知字段原样保留 */
export function normalizePluginSettings(raw: unknown): Record<string, PluginUserConfig> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, PluginUserConfig> = {};
  for (const [pluginId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!pluginId || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    out[pluginId] = { ...(value as PluginUserConfig) };
  }
  return out;
}

/**
 * 把读取到的配置复制为可编辑草稿：
 * - 深拷贝 models / comfyuiConfigs / localComfyui / pluginSettings（避免直接改到 ConfigContext 中的对象）
 * - 补齐缺省字段，并为缺失/重复 id 生成唯一 id（测试与插件匹配都依赖 id）
 * - 保留 defaultProjectRoot / canvasAutoFitViewport 等未在面板中编辑的字段，保存时原样带回
 */
export function normalizeDraft(source: AISettings | null | undefined): AISettings {
  const src: AISettings = source && typeof source === 'object' ? source : { models: [] };

  const models: AIModelConfig[] = [];
  const usedModelIds = new Set<string>();
  for (const raw of Array.isArray(src.models) ? src.models : []) {
    if (!raw || typeof raw !== 'object') continue;
    const model = normalizeModel(raw);
    if (!model.id || usedModelIds.has(model.id)) {
      model.id = uniqueProviderId('model', usedModelIds);
    }
    usedModelIds.add(model.id);
    models.push(model);
  }

  const comfyuiConfigs: ComfyUIConfig[] = [];
  const usedComfyIds = new Set<string>();
  for (const raw of Array.isArray(src.comfyuiConfigs) ? src.comfyuiConfigs : []) {
    if (!raw || typeof raw !== 'object') continue;
    const config = normalizeComfyConfig(raw);
    if (!config.id || usedComfyIds.has(config.id)) {
      config.id = uniqueProviderId('comfy', usedComfyIds);
    }
    usedComfyIds.add(config.id);
    comfyuiConfigs.push(config);
  }

  return {
    ...src,
    models,
    comfyuiConfigs,
    localComfyui: normalizeLocalComfyui(src.localComfyui),
    pluginSettings: normalizePluginSettings(src.pluginSettings),
  };
}

// ---------- 校验 ----------

export interface LlmFieldErrors {
  apiUrl?: string;
  model?: string;
  apiKey?: string;
}

/** 大模型单条配置的字段级错误（空对象 = 合法） */
export function getLlmFieldErrors(model: AIModelConfig): LlmFieldErrors {
  const errors: LlmFieldErrors = {};
  if (!model.apiUrl?.trim()) errors.apiUrl = '请填写 API 地址';
  if (!model.model?.trim()) errors.model = '请填写模型名称';
  if (model.isLocal !== true && !model.apiKey?.trim()) {
    errors.apiKey = '非本地服务必须填写 API Key';
  }
  return errors;
}

export interface ComfyFieldErrors {
  baseUrl?: string;
}

/** ComfyUI 单条连接的字段级错误（空对象 = 合法） */
export function getComfyFieldErrors(config: ComfyUIConfig): ComfyFieldErrors {
  return config.baseUrl?.trim() ? {} : { baseUrl: '请填写 ComfyUI 服务地址' };
}

export interface SettingsIssue {
  kind: 'llm' | 'comfyui' | 'local-comfyui';
  index: number;
  field: 'apiUrl' | 'model' | 'apiKey' | 'baseUrl';
  message: string;
}

/** 汇总保存前需要拦下的全部问题（按列表顺序） */
export function collectSettingsIssues(draft: AISettings): SettingsIssue[] {
  const issues: SettingsIssue[] = [];

  draft.models.forEach((model, index) => {
    const errors = getLlmFieldErrors(model);
    const prefix = `第 ${index + 1} 个大模型 API 配置：`;
    if (errors.apiUrl) {
      issues.push({ kind: 'llm', index, field: 'apiUrl', message: `${prefix}${errors.apiUrl}` });
    }
    if (errors.model) {
      issues.push({ kind: 'llm', index, field: 'model', message: `${prefix}${errors.model}` });
    }
    if (errors.apiKey) {
      issues.push({ kind: 'llm', index, field: 'apiKey', message: `${prefix}${errors.apiKey}` });
    }
  });

  (draft.comfyuiConfigs ?? []).forEach((config, index) => {
    const errors = getComfyFieldErrors(config);
    if (errors.baseUrl) {
      issues.push({
        kind: 'comfyui',
        index,
        field: 'baseUrl',
        message: `第 ${index + 1} 个 ComfyUI 连接：${errors.baseUrl}`,
      });
    }
  });

  const local = draft.localComfyui;
  if (local?.enabled === true && !local.baseUrl?.trim()) {
    issues.push({
      kind: 'local-comfyui',
      index: 0,
      field: 'baseUrl',
      message: '本地 ComfyUI 已启用，请填写服务地址',
    });
  }

  return issues;
}

/** 校验问题对应字段的 data-testid，保存失败时用于滚动/聚焦到第一处错误 */
export function issueFieldTestId(issue: SettingsIssue): string {
  if (issue.kind === 'local-comfyui') return 'local-comfyui-base-url';
  if (issue.kind === 'comfyui') return `comfy-base-url-${issue.index}`;
  if (issue.field === 'apiUrl') return `llm-api-url-${issue.index}`;
  if (issue.field === 'apiKey') return `llm-api-key-${issue.index}`;
  return `llm-model-${issue.index}`;
}

/** 校验问题应定位到的页签 */
export function issueTargetTab(issue: SettingsIssue): SettingsTab {
  return issue.kind === 'local-comfyui' ? 'local-comfyui' : 'general';
}

// ---------- 保存前清理 ----------

function normalizePluginConfigForSave(entry: PluginUserConfig): PluginUserConfig {
  const out: PluginUserConfig = { ...entry };

  const cleanText = (
    key: 'llmModelId' | 'comfyuiConfigId' | 'prompt' | 'negativePrompt' | 'checkpoint' | 'workflow',
  ): void => {
    const value = out[key];
    if (typeof value !== 'string') {
      delete out[key];
      return;
    }
    const trimmed = value.trim();
    if (trimmed) out[key] = trimmed;
    else delete out[key];
  };
  (
    ['llmModelId', 'comfyuiConfigId', 'prompt', 'negativePrompt', 'checkpoint', 'workflow'] as const
  ).forEach(cleanText);

  const cleanBoolean = (
    key: 'enabled' | 'preserveSize' | 'showCanvasAdjustBar' | 'showSidebarConfig',
  ): void => {
    if (typeof out[key] !== 'boolean') delete out[key];
  };
  (
    ['enabled', 'preserveSize', 'showCanvasAdjustBar', 'showSidebarConfig'] as const
  ).forEach(cleanBoolean);

  const cleanNumber = (key: 'steps' | 'cfg' | 'denoise' | 'brushSize'): void => {
    const value = out[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      delete out[key];
      return;
    }
    if (key === 'brushSize') out.brushSize = Math.min(120, Math.max(8, Math.round(value)));
  };
  (['steps', 'cfg', 'denoise', 'brushSize'] as const).forEach(cleanNumber);

  return out;
}

/** 保存前清理 pluginSettings：裁剪文本、去掉空覆盖项、约束画笔大小 */
export function normalizePluginSettingsForSave(
  pluginSettings: Record<string, PluginUserConfig> | undefined,
): Record<string, PluginUserConfig> {
  const out: Record<string, PluginUserConfig> = {};
  if (!pluginSettings || typeof pluginSettings !== 'object') return out;
  for (const [pluginId, entry] of Object.entries(pluginSettings)) {
    if (!pluginId || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const cleaned = normalizePluginConfigForSave(entry);
    if (Object.keys(cleaned).length > 0) out[pluginId] = cleaned;
  }
  return out;
}

/** 保存前清理首尾空白并补齐缺省值（不改动 draft 本身）；保留其它所有字段 */
export function normalizeForSave(draft: AISettings): AISettings {
  const models: AIModelConfig[] = draft.models.map(
    (model): AIModelConfig => ({
      ...model,
      name: (model.name ?? '').trim(),
      apiUrl: (model.apiUrl ?? '').trim(),
      apiKey: (model.apiKey ?? '').trim(),
      model: (model.model ?? '').trim(),
      capabilityKeys: Array.isArray(model.capabilityKeys)
        ? [...new Set(model.capabilityKeys)]
        : [],
      protocol: model.protocol === 'openai-chat' ? 'openai-chat' : 'openai-images',
      isLocal: model.isLocal === true,
    }),
  );

  const comfyuiConfigs: ComfyUIConfig[] = (draft.comfyuiConfigs ?? []).map(
    (config): ComfyUIConfig => ({
      ...config,
      name: (config.name ?? '').trim(),
      baseUrl: (config.baseUrl ?? '').trim(),
      apiKey: (config.apiKey ?? '').trim(),
      defaultCheckpoint: (config.defaultCheckpoint ?? '').trim(),
      enabled: config.enabled !== false,
    }),
  );

  const localSource = draft.localComfyui;
  const localComfyui: LocalComfyuiConfig = {
    ...(localSource && typeof localSource === 'object' ? localSource : {}),
    enabled: localSource?.enabled === true,
    baseUrl: (localSource?.baseUrl ?? '').trim(),
    apiKey: (localSource?.apiKey ?? '').trim(),
    defaultCheckpoint: (localSource?.defaultCheckpoint ?? '').trim(),
    installDir: (localSource?.installDir ?? '').trim(),
  };

  const pluginSettings = normalizePluginSettingsForSave(draft.pluginSettings);

  return { ...draft, models, comfyuiConfigs, localComfyui, pluginSettings };
}

// ---------- 插件后端/就绪计算 ----------

/** 与保存校验一致的「该大模型配置是否可被插件调用」判断 */
export function isLlmDraftUsable(model: AIModelConfig): boolean {
  const errors = getLlmFieldErrors(model);
  return !errors.apiUrl && !errors.model && !errors.apiKey;
}

/** 与运行时一致：未显式停用且填写了地址的 ComfyUI 连接才可用 */
export function isComfyDraftUsable(config: ComfyUIConfig): boolean {
  return config.enabled !== false && Boolean(config.baseUrl?.trim());
}

/** 大模型展示名：name || model || id */
export function llmDisplayName(model: Pick<AIModelConfig, 'name' | 'model' | 'id'>): string {
  return (model.name ?? '').trim() || (model.model ?? '').trim() || model.id;
}

/** ComfyUI 连接展示名：name || baseUrl */
export function comfyDisplayName(config: Pick<ComfyUIConfig, 'name' | 'baseUrl'>): string {
  return (config.name ?? '').trim() || (config.baseUrl ?? '').trim();
}

/** 模型的 capabilityKeys 是否命中插件声明的兼容能力 */
export function modelMatchesPlugin(plugin: ImagePluginInfo, model: AIModelConfig): boolean {
  const declared = Array.isArray(plugin.compatibleModelCapabilities)
    ? plugin.compatibleModelCapabilities
    : [];
  const caps = declared.length > 0 ? declared : plugin.capability ? [plugin.capability] : [];
  if (caps.length === 0) return false;
  return (model.capabilityKeys ?? []).some((key) => caps.includes(key));
}

/**
 * 可作为 llm 插件后端/选项的大模型：匹配能力 tag 且必填项完整
 * （API 地址、模型名称，非本地服务还需要 API Key）。
 */
export function getSelectableLlmModels(
  plugin: ImagePluginInfo,
  draft: AISettings | null | undefined,
): AIModelConfig[] {
  if (plugin.type !== 'llm') return [];
  return (draft?.models ?? []).filter(
    (model) => modelMatchesPlugin(plugin, model) && isLlmDraftUsable(model),
  );
}

/** 可用的（远程/其他）ComfyUI 连接：已启用且填写了地址 */
export function getSelectableComfyConfigs(
  draft: AISettings | null | undefined,
): ComfyUIConfig[] {
  return (draft?.comfyuiConfigs ?? []).filter(isComfyDraftUsable);
}

/** 读取某插件的用户配置（缺省空对象） */
export function getPluginUserConfig(
  pluginId: string,
  draft: AISettings | null | undefined,
): PluginUserConfig {
  const entry = draft?.pluginSettings?.[pluginId];
  return entry && typeof entry === 'object' ? entry : {};
}

/** 插件当前是否启用：draft.pluginSettings[id].enabled 优先，默认 true */
export function isPluginEnabled(
  plugin: ImagePluginInfo,
  draft: AISettings | null | undefined,
): boolean {
  const entry = draft?.pluginSettings?.[plugin.id];
  if (entry && typeof entry.enabled === 'boolean') return entry.enabled;
  return plugin.enabled !== false;
}

/** 插件配置里选中的大模型（必须匹配能力且配置完整） */
export function getSelectedLlmModel(
  plugin: ImagePluginInfo,
  draft: AISettings | null | undefined,
): AIModelConfig | undefined {
  const id = draft?.pluginSettings?.[plugin.id]?.llmModelId;
  if (!id) return undefined;
  return getSelectableLlmModels(plugin, draft).find((model) => model.id === id);
}

/** 插件配置里选中的 ComfyUI 连接（必须可用） */
export function getSelectedComfyConfig(
  plugin: ImagePluginInfo,
  draft: AISettings | null | undefined,
): ComfyUIConfig | undefined {
  const id = draft?.pluginSettings?.[plugin.id]?.comfyuiConfigId;
  if (!id) return undefined;
  return getSelectableComfyConfigs(draft).find((config) => config.id === id);
}

export type PluginReadinessState = 'incompatible' | 'disabled' | 'not-ready' | 'ready';

export const PLUGIN_READINESS_LABELS: Record<PluginReadinessState, string> = {
  incompatible: '版本不兼容',
  disabled: '已禁用',
  'not-ready': '待安装或配置',
  ready: '已就绪',
};

// ---------- 本地 ComfyUI 插件安装：体积格式化 / 待安装信息 ----------

/** 把安装清单的字节数格式化为可读体积（与 manifest 说明里的 GiB/MiB 口径一致）。 */
export function formatInstallBytes(bytes: number | null | undefined): string {
  const value = typeof bytes === 'number' && Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${Math.round(value)} B`;
}

/** 清单里可安装的自定义节点文件数（同时具备目标目录、相对路径与下载地址的才算）。 */
function countCustomNodeFiles(plugin: ImagePluginInfo): number {
  const packs = plugin.install?.customNodes ?? [];
  return packs.reduce((sum, pack) => {
    if (!pack || !pack.target) return sum;
    const files = Array.isArray(pack.files) ? pack.files : [];
    return sum + files.filter((file) => file && file.path && file.url).length;
  }, 0);
}

/** 没有后端 totalBytes 时，自定义节点文件大小的兜底求和。 */
function estimateCustomNodeBytes(plugin: ImagePluginInfo): number {
  const packs = plugin.install?.customNodes ?? [];
  return packs.reduce((sum, pack) => {
    if (!pack || !pack.target) return sum;
    const files = Array.isArray(pack.files) ? pack.files : [];
    return (
      sum +
      files.reduce((fileSum, file) => {
        if (!file || !file.path || !file.url) return fileSum;
        const size = Number(file.sizeBytes);
        return fileSum + (Number.isFinite(size) && size > 0 ? size : 0);
      }, 0)
    );
  }, 0);
}

/** 清单里「必需项」数量：优先用后端返回的 items，失败/未生成时按 manifest 估算（含自定义节点文件）。 */
function countRequiredInstallItems(plugin: ImagePluginInfo): number {
  const items = plugin.installStatus?.items;
  if (Array.isArray(items) && items.length > 0) {
    return items.filter((item) => item.required !== false).length;
  }
  const models = plugin.install?.models ?? [];
  const modelCount = models.filter(
    (model) => model && model.required !== false && Boolean(model.path) && Boolean(model.url),
  ).length;
  const workflow = plugin.install?.workflow;
  const workflowCount = workflow && workflow.source && workflow.target ? 1 : 0;
  return modelCount + countCustomNodeFiles(plugin) + workflowCount;
}

/** 没有后端 totalBytes 时的体积兜底：按 manifest 模型与自定义节点文件的 sizeBytes 求和。 */
function estimateInstallTotalBytes(plugin: ImagePluginInfo): number {
  const models = plugin.install?.models ?? [];
  const modelBytes = models.reduce((sum, model) => {
    if (!model || model.required === false) return sum;
    const size = Number(model.sizeBytes);
    return sum + (Number.isFinite(size) && size > 0 ? size : 0);
  }, 0);
  return modelBytes + estimateCustomNodeBytes(plugin);
}

export interface PluginInstallPendingInfo {
  /** 该插件是否有可执行的本地安装计划 */
  applicable: boolean;
  /** 有安装计划且尚未安装完整（应视为 not-ready） */
  pending: boolean;
  /** 缺少/待安装的必需项数量 */
  missingCount: number;
  /** 缺少/待安装字节数（安装目录错误时用 totalBytes 兜底） */
  missingBytes: number;
  /** 未填写本地 ComfyUI 安装目录 */
  noInstallDir: boolean;
  /** 填写了安装目录但不是合法绝对路径 */
  installDirInvalid: boolean;
  /** 后端检查返回的错误（无则空字符串） */
  error: string;
}

/**
 * 汇总「插件安装是否待处理」的信息，供就绪状态、列表提示、安装摘要与安装面板共用。
 * 注意：listPlugins 的 installStatus 基于已保存设置；草稿修改后需保存并刷新。
 */
export function getPluginInstallPendingInfo(
  plugin: ImagePluginInfo,
): PluginInstallPendingInfo {
  const status = plugin.installStatus;
  const applicable = status?.applicable === true;
  const pending = applicable && status?.installed !== true;
  const error = typeof status?.error === 'string' ? status.error.trim() : '';
  if (!pending) {
    return {
      applicable,
      pending: false,
      missingCount: 0,
      missingBytes: 0,
      noInstallDir: false,
      installDirInvalid: false,
      error: '',
    };
  }

  const noInstallDir =
    /未填写|尚未填写/.test(error) || (!error && !status?.installDir);
  const installDirInvalid =
    !noInstallDir && Boolean(error) && /安装目录|绝对路径/.test(error);
  const missingCount =
    status && status.missing.length > 0
      ? status.missing.length
      : countRequiredInstallItems(plugin);
  let missingBytes = Number(status?.missingBytes) || 0;
  if (missingBytes <= 0 && (!status || status.missing.length === 0)) {
    missingBytes =
      Number(status?.totalBytes) || estimateInstallTotalBytes(plugin);
  }

  return {
    applicable,
    pending,
    missingCount,
    missingBytes,
    noInstallDir,
    installDirInvalid,
    error,
  };
}

export interface PluginReadinessInfo {
  state: PluginReadinessState;
  label: string;
  compatible: boolean;
  enabled: boolean;
  ready: boolean;
}

/**
 * 计算插件状态（优先级：版本不兼容 > 已禁用 > 待安装或配置 > 已就绪）：
 * - llm：有匹配能力且必填完整的大模型 API（或已选中的匹配模型）
 * - comfyui：有已启用且填写地址的远程/其他 ComfyUI 连接
 * - local-comfyui：本地 ComfyUI 已启用且填写地址
 * - 带本地安装计划的插件（installStatus.applicable）：模型/工作流未安装完整时同样为待安装或配置
 */
export function getPluginReadiness(
  plugin: ImagePluginInfo,
  draft: AISettings | null | undefined,
): PluginReadinessInfo {
  const compatible = plugin.compatibility?.supported === true;
  const enabled = isPluginEnabled(plugin, draft);
  const installPending = getPluginInstallPendingInfo(plugin).pending;

  let hasBackend = false;
  if (plugin.type === 'llm') {
    hasBackend = getSelectableLlmModels(plugin, draft).length > 0;
  } else if (plugin.type === 'comfyui') {
    hasBackend = getSelectableComfyConfigs(draft).length > 0;
  } else if (plugin.type === 'local-comfyui') {
    hasBackend = isLocalComfyuiDraftUsable(draft?.localComfyui);
  }

  let state: PluginReadinessState;
  if (!compatible) state = 'incompatible';
  else if (!enabled) state = 'disabled';
  else if (installPending || !hasBackend) state = 'not-ready';
  else state = 'ready';

  return {
    state,
    label: PLUGIN_READINESS_LABELS[state],
    compatible,
    enabled,
    ready: state === 'ready',
  };
}

/** 列表卡片上的简短「后端」摘要 */
export function getPluginBackendSummary(
  plugin: ImagePluginInfo,
  draft: AISettings | null | undefined,
): string {
  if (plugin.type === 'llm') {
    const options = getSelectableLlmModels(plugin, draft);
    const selected = options.find(
      (model) => model.id === draft?.pluginSettings?.[plugin.id]?.llmModelId,
    );
    if (selected) return `大模型 API「${llmDisplayName(selected)}」`;
    if (options.length > 0) return `大模型 API（可用 ${options.length} 个）`;
    return '大模型 API（未配置可用模型）';
  }
  if (plugin.type === 'comfyui') {
    const options = getSelectableComfyConfigs(draft);
    const selected = options.find(
      (config) => config.id === draft?.pluginSettings?.[plugin.id]?.comfyuiConfigId,
    );
    if (selected) return `ComfyUI 连接「${comfyDisplayName(selected)}」`;
    if (options.length > 0) return `远程 / 其他 ComfyUI（可用 ${options.length} 个）`;
    return '远程 / 其他 ComfyUI（未配置）';
  }
  if (plugin.type === 'local-comfyui') {
    const local = draft?.localComfyui;
    if (isLocalComfyuiDraftUsable(local)) {
      return `本地 ComfyUI（${(local?.baseUrl ?? '').trim()}）`;
    }
    if (local?.enabled === true) return '本地 ComfyUI（未填写地址）';
    return '本地 ComfyUI（未启用）';
  }
  return '未声明后端类型';
}

/** 列表卡片上的简短「模型文件」摘要（模型较多时显示数量与体积，不再拼接全部长文件名） */
export function getPluginModelSummary(plugin: ImagePluginInfo): string {
  const models = plugin.install?.models ?? [];
  const hasWorkflow = Boolean(plugin.install?.workflow);
  const nodeFileCount = countCustomNodeFiles(plugin);
  const nodeBytes = estimateCustomNodeBytes(plugin);
  if (models.length === 0) {
    if (nodeFileCount > 0) {
      const parts = [`${nodeFileCount} 个自定义节点文件`];
      if (hasWorkflow) parts.push('工作流');
      if (nodeBytes > 0) parts.push(`约 ${formatInstallBytes(nodeBytes)}`);
      return parts.join(' · ');
    }
    return hasWorkflow ? '1 个工作流 · 无本地模型文件' : '无需本地模型文件';
  }

  const required = models.filter((model) => model && model.required !== false);
  const optional = models.filter((model) => model && model.required === false);
  const sumBytes = (list: typeof models): number =>
    list.reduce((sum, model) => {
      const size = Number(model?.sizeBytes);
      return sum + (Number.isFinite(size) && size > 0 ? size : 0);
    }, 0);
  const requiredBytes = sumBytes(required) + nodeBytes;
  const totalBytes = requiredBytes > 0 ? requiredBytes : sumBytes(models) + nodeBytes;

  // 单个模型保留文件名，便于一眼识别；多个模型改为数量 + 体积摘要。
  // 含自定义节点包时改用数量摘要，避免只显示单个模型而漏掉节点文件。
  if (models.length === 1 && required.length === 1 && nodeFileCount === 0) {
    const model = models[0]!;
    const name = (model.name ?? '').trim() || (model.path ?? '').trim() || '模型文件';
    const parts = [`${name}（必需）`];
    if (hasWorkflow) parts.push('工作流');
    if (totalBytes > 0) parts.push(`约 ${formatInstallBytes(totalBytes)}`);
    return parts.join(' · ');
  }

  const parts: string[] = [];
  const countParts: string[] = [];
  if (required.length > 0) countParts.push(`${required.length} 个必需模型`);
  if (optional.length > 0) countParts.push(`${optional.length} 个可选模型`);
  if (nodeFileCount > 0) countParts.push(`${nodeFileCount} 个自定义节点文件`);
  if (countParts.length > 0) {
    // 自定义节点与模型并列计数（如「20 个必需模型 + 9 个自定义节点文件」）；无节点时保持原有分隔符。
    parts.push(countParts.join(nodeFileCount > 0 ? ' + ' : ' · '));
  }
  if (hasWorkflow) parts.push('工作流');
  if (totalBytes > 0) parts.push(`约 ${formatInstallBytes(totalBytes)}`);
  return parts.length > 0 ? parts.join(' · ') : '见安装信息';
}

export interface PluginInstallSummary {
  state: PluginReadinessState;
  stateLabel: string;
  compatible: boolean;
  enabled: boolean;
  remoteDisabled: boolean;
  ready: boolean;
  backendConfigured: boolean;
  backendText: string;
  modelSourceText: string;
  modelText: string;
  /** 例：安装情况：插件代码已安装；后端已配置；模型文件由 ComfyUI 提供 */
  summaryLine: string;
}

/** 插件详情「安装信息 → 当前安装/就绪情况」摘要（依据草稿与所选配置实时计算） */
export function getPluginInstallSummary(
  plugin: ImagePluginInfo,
  draft: AISettings | null | undefined,
): PluginInstallSummary {
  const readiness = getPluginReadiness(plugin, draft);
  const pc = getPluginUserConfig(plugin.id, draft);
  const manifestModels = plugin.install?.models ?? [];
  const modelNames = manifestModels.map((model) => model?.name).filter(Boolean) as string[];
  const tooMany = (items: string[]): string =>
    items.length > 3 ? `${items.slice(0, 3).join('、')} 等 ${items.length} 个` : items.join('、');
  const installStatus = plugin.installStatus;
  const installInfo = getPluginInstallPendingInfo(plugin);
  const installApplicable = installInfo.applicable;
  const installNoun = countCustomNodeFiles(plugin) > 0 ? '模型/工作流/自定义节点' : '模型/工作流';
  const requiredInstallCount =
    installStatus && installStatus.items.length > 0
      ? installStatus.items.filter((item) => item.required !== false).length
      : installInfo.missingCount;
  const installTotalBytes =
    installStatus && installStatus.totalBytes > 0
      ? installStatus.totalBytes
      : estimateInstallTotalBytes(plugin);

  let backendConfigured = false;
  let backendText = '';
  let modelSourceText = '由后端提供';
  let modelText = '';

  if (plugin.type === 'llm') {
    const options = getSelectableLlmModels(plugin, draft);
    const selected = options.find((model) => model.id === pc.llmModelId);
    backendConfigured = options.length > 0;
    if (selected) {
      backendText = `已配置：大模型 API「${llmDisplayName(selected)}」（${protocolLabel(selected.protocol)}）`;
    } else if (options.length > 0) {
      backendText = `已配置：可用大模型 API ${options.length} 个（未指定时自动选择）`;
    } else {
      backendText = '未配置：没有可用的大模型 API';
    }
    modelSourceText = '由大模型 API 服务商提供';
    modelText =
      modelNames.length > 0
        ? `由大模型 API 服务商提供（${tooMany(modelNames)}），无需本地模型文件`
        : '无需本地模型文件（由大模型 API 服务商提供）';
  } else if (plugin.type === 'comfyui') {
    const options = getSelectableComfyConfigs(draft);
    const selected = options.find((config) => config.id === pc.comfyuiConfigId);
    backendConfigured = options.length > 0;
    if (selected) {
      backendText = `已配置：ComfyUI 连接「${comfyDisplayName(selected)}」`;
    } else if (options.length > 0) {
      backendText = `已配置：可用 ComfyUI 连接 ${options.length} 个（请在下方选择）`;
    } else {
      backendText = '未配置：请添加并启用远程 / 其他 ComfyUI 连接';
    }
    modelSourceText = '由 ComfyUI 提供';
    const locations = [
      ...new Set(
        manifestModels
          .map((model) => model?.location)
          .filter((value): value is string => Boolean(value && value.trim())),
      ),
    ];
    if (modelNames.length > 0) {
      modelText = `由 ComfyUI 提供（${tooMany(modelNames)}${locations.length > 0 ? `，位于 ${locations.join('、')}` : ''}）`;
    } else {
      modelText = '由 ComfyUI 提供，无需额外本地模型文件';
    }
  } else if (plugin.type === 'local-comfyui') {
    const local = normalizeLocalComfyui(draft?.localComfyui);
    backendConfigured = isLocalComfyuiDraftUsable(local);
    const modelDir = getLocalComfyuiModelDir(local);
    if (backendConfigured) {
      backendText = `已配置：本地 ComfyUI（${local.baseUrl.trim()}）`;
    } else if (local.enabled !== true) {
      backendText = '未配置：本地 ComfyUI 未启用';
    } else {
      backendText = '未配置：本地 ComfyUI 未填写地址';
    }
    modelSourceText = '由本地 ComfyUI 提供';
    if (installApplicable) {
      // 本地安装计划：显示安装状态与数量/体积摘要，完整文件名见「插件安装检查」文件清单。
      const totalSuffix =
        installTotalBytes > 0 ? `（约 ${formatInstallBytes(installTotalBytes)}）` : '';
      if (installStatus?.installed) {
        modelText = `${installNoun}安装完整（${requiredInstallCount} 项${
          installTotalBytes > 0 ? `，约 ${formatInstallBytes(installTotalBytes)}` : ''
        }）`;
      } else if (installInfo.noInstallDir) {
        modelText = `待安装：${requiredInstallCount} 项${totalSuffix}，尚未填写安装目录`;
      } else if (installInfo.installDirInvalid) {
        modelText = `待安装：${requiredInstallCount} 项${totalSuffix}，安装目录无效`;
      } else if (installStatus?.error) {
        modelText = `安装检查失败，待安装 ${requiredInstallCount} 项`;
      } else {
        modelText = `缺少 ${installStatus?.missing.length ?? requiredInstallCount} 项${
          installInfo.missingBytes > 0
            ? `（约 ${formatInstallBytes(installInfo.missingBytes)}）`
            : ''
        }，共 ${requiredInstallCount} 项`;
      }
    } else if (modelNames.length > 0) {
      modelText = `由本地 ComfyUI 提供（${tooMany(modelNames)}，位于 ${modelDir}）`;
    } else {
      modelText = `由本地 ComfyUI 提供（模型目录：${modelDir}）`;
    }
  } else {
    backendText = '未声明后端类型';
    modelText = modelNames.length > 0 ? tooMany(modelNames) : '无需本地模型文件';
  }

  let summaryLine: string;
  if (installInfo.pending) {
    const sizeSuffix =
      installInfo.missingBytes > 0
        ? `（约 ${formatInstallBytes(installInfo.missingBytes)}）`
        : '';
    let installText: string;
    if (installInfo.noInstallDir) {
      installText = `未填写安装目录，${installNoun}缺失 ${requiredInstallCount} 项${sizeSuffix}`;
    } else if (installInfo.installDirInvalid) {
      installText = `安装目录无效，${installNoun}缺失 ${requiredInstallCount} 项${sizeSuffix}`;
    } else if (installStatus?.error) {
      installText = `安装检查失败：${installStatus.error}`;
    } else {
      installText = `${installNoun}缺失 ${requiredInstallCount} 项${sizeSuffix}`;
    }
    summaryLine = `安装情况：插件代码已安装；后端${backendConfigured ? '已配置' : '未配置'}；${installText}`;
  } else if (installApplicable && installStatus?.installed) {
    summaryLine = `安装情况：插件代码已安装；后端${backendConfigured ? '已配置' : '未配置'}；${installNoun}安装完整`;
  } else {
    summaryLine = `安装情况：插件代码已安装；后端${backendConfigured ? '已配置' : '未配置'}；模型文件${modelSourceText}`;
  }

  return {
    state: readiness.state,
    stateLabel: readiness.label,
    compatible: readiness.compatible,
    enabled: readiness.enabled,
    remoteDisabled: readiness.compatible && !readiness.enabled,
    ready: readiness.ready,
    backendConfigured,
    backendText,
    modelSourceText,
    modelText,
    summaryLine,
  };
}

// ---------- 插件类型 / 安装方式 / Adjust 控件文案映射 ----------

/** 插件类型中文名；未知类型原样返回 */
export function getPluginTypeLabel(type: ImagePluginType | string | undefined): string {
  if (type === 'llm' || type === 'comfyui' || type === 'local-comfyui') {
    return IMAGE_PLUGIN_TYPE_LABELS[type];
  }
  return type || '未知类型';
}

/** 插件类型 Tag 颜色 */
export function getPluginTypeColor(type: string | undefined): string {
  if (type === 'llm') return 'geekblue';
  if (type === 'comfyui') return 'cyan';
  if (type === 'local-comfyui') return 'purple';
  return 'default';
}

/** 插件类型的一句话说明 */
export function getPluginTypeDescription(type: string | undefined): string {
  if (type === 'llm') return '通过「通用配置」中的大模型 API 执行（OpenAI 兼容图像编辑接口）。';
  if (type === 'comfyui') {
    return '通过「通用配置」中的远程 / 其他 ComfyUI 连接执行工作流。';
  }
  if (type === 'local-comfyui') {
    return '通过「本地 ComfyUI」配置执行本机工作流（单实例）。';
  }
  return '未知的插件类型。';
}

/** 安装方式 where → 中文 */
export const INSTALL_WHERE_LABELS: Record<string, string> = {
  'llm-api': '大模型 API',
  comfyui: 'ComfyUI 内安装',
  'local-comfyui': '本地 ComfyUI',
  app: '应用内',
};

export function installWhereLabel(where: string | undefined): string {
  if (!where) return '';
  return INSTALL_WHERE_LABELS[where] ?? where;
}

export function installWhereColor(where: string | undefined): string {
  if (where === 'llm-api') return 'geekblue';
  if (where === 'comfyui') return 'cyan';
  if (where === 'local-comfyui') return 'purple';
  if (where === 'app') return 'default';
  return 'default';
}

/** 取安装方式数组（容错：manifest 缺省/非法值） */
export function getPluginInstallMethods(
  plugin: ImagePluginInfo,
): ImagePluginInstallMethod[] {
  return Array.isArray(plugin.install?.methods) ? plugin.install.methods : [];
}

/** Adjust 面板控件 key → 中文；未知 key 原样返回 */
export const ADJUST_CONTROL_LABELS: Record<string, string> = {
  brushSize: '画笔大小',
  clearMask: '清除遮罩',
  run: '开始去水印',
  apply: '应用结果',
  exit: '退出调整',
  provider: '后端 / 连接',
  model: '模型',
  prompt: '提示词',
  negativePrompt: '负向提示词',
  checkpoint: 'Checkpoint',
  steps: 'Steps',
  cfg: 'CFG',
  denoise: 'Denoise',
  workflow: '工作流',
  preserveSize: '保持原图尺寸',
  showCanvasAdjustBar: '显示画布调整条',
  showSidebarConfig: '显示右侧栏配置',
};

export function adjustControlLabel(key: string): string {
  return ADJUST_CONTROL_LABELS[key] ?? key;
}

/** 把设置对话框主体滚动回顶部（切换页签 / 进入或退出插件详情时使用） */
export function scrollSettingsBodyToTop(): void {
  if (typeof document === 'undefined') return;
  const root = document.querySelector('[data-testid="api-settings-modal"]');
  const body = root?.closest('.ant-modal-body') as HTMLElement | null;
  body?.scrollTo({ top: 0 });
}
