/** 图像插件共享契约（前端 UI、preload、web bridge 与 Node 插件运行时共用）。 */
import type { AIModelConfig, ComfyUIConfig, LocalComfyuiConfig } from './settings';
import type { ImagePluginHardwareFit, ImagePluginHardwareSpec } from './hardware';

/**
 * 插件类型（每个插件固定一种）：
 *   - llm：通过大模型 API 执行（OpenAI 兼容图像编辑）
 *   - comfyui：通过 ComfyUI HTTP API 执行，使用「通用配置」中的远程/其他 ComfyUI 连接
 *   - local-comfyui：通过本机 ComfyUI 执行，使用「本地 ComfyUI」配置
 *
 * 运行时 provider 仍只有 llm / comfyui 两类；comfyui 与 local-comfyui 的 provider.kind 都是 comfyui，
 * 区别在于读取哪份 ComfyUI 连接配置。
 */
export type ImagePluginType = 'llm' | 'comfyui' | 'local-comfyui';

export const IMAGE_PLUGIN_TYPE_LABELS: Record<ImagePluginType, string> = {
  llm: '大模型',
  comfyui: 'ComfyUI',
  'local-comfyui': '本地 ComfyUI',
};

/** 运行时 provider 类别（硬性约束：只允许这两类，不允许本地模型推理）。 */
export type ImagePluginProviderKind = 'llm' | 'comfyui';

export interface ImagePluginDefaults {
  /** 默认提示词（用户可在右侧栏或插件配置中修改） */
  prompt: string;
  negativePrompt?: string;
  steps?: number;
  cfg?: number;
  denoise?: number;
  /** 默认将结果缩回原图尺寸，保证替换图层时不改变版式 */
  preserveSize?: boolean;
  brushSize?: number;
}

  /** 右侧栏常用提示词：点击后把对应提示词填入输入框（例如 去模糊 / 去反光 / 老照片修复 / 降噪）。 */
export interface ImagePluginPromptPreset {
  /** 按钮显示名，例如「去模糊」 */
  label: string;
  /** 点击后填入提示词输入框的完整提示词 */
  prompt: string;
}

export interface ImagePluginUi {
  /** 选中图片图层时，在右侧栏显示为该图层的操作入口 */
  imageLayerTool?: boolean;
  /** 项目列表页显示为「选择图片直接处理」入口 */
  projectEntry?: boolean;
  /** 隐藏通用 ComfyUI 高级参数（steps/cfg/denoise/checkpoint 等由插件自带工作流固定时使用） */
  hideAdvancedParams?: boolean;
  /** 工作流已固定 Checkpoint 时隐藏 Checkpoint 输入（其他高级参数仍可显示） */
  hideCheckpoint?: boolean;
  /** 文生图：不依赖图片图层；在「插件」列表显示入口卡片（未选图片也显示），点击进入右侧栏细节 */
  generation?: boolean;
  /** 扩图插件：点击右侧栏卡片进入画布扩图模式（橙色 8 向扩图框可拖到画布外 + 右侧栏配置） */
  outpaint?: boolean;
  /** 提示词输入框占位提示（缺省使用通用占位文案） */
  promptPlaceholder?: string;
  /** 常用提示词（按顺序渲染为按钮，点击填入 prompt；按钮区标题为「常用提示词」） */
  promptPresets?: ImagePluginPromptPreset[];
}

/** 插件来源 / 许可信息（仅展示；模型与工作流来自对应官方仓库） */
export interface ImagePluginSourceInfo {
  modelRepo?: string;
  comfyRepo?: string;
  distillRepo?: string;
  baseRepo?: string;
  license?: string;
}

/** 宿主按 manifest.maskOutline 把黑底白遮罩转成图片上的红色轮廓（官方几何约定） */
export interface ImagePluginMaskOutline {
  color?: number[];
  gap?: number;
  width?: number;
  widthLarge?: number;
  largeShortSide?: number;
  /** 有遮罩时追加的「保留红框外内容」约束（在官方 promptSuffix 之前） */
  preservePrompt?: string;
  promptSuffix?: string;
}

/** 插件与宿主版本兼容信息（由宿主依据 manifest.engines 计算） */
export interface ImagePluginCompatibility {
  /** 宿主版本范围，例如 >=0.1.0 <0.3.0 */
  range: string;
  /** 当前是否兼容 */
  supported: boolean;
  /** 当前宿主版本 */
  currentAppVersion: string;
  /** manifest.engines.pluginApi（可选） */
  pluginApiVersion?: number;
  pluginApiSupported?: boolean;
  reason?: string;
}

/** 插件需要/使用的模型文件（安装信息展示） */
export interface ImagePluginModelFile {
  id?: string;
  name: string;
  required?: boolean;
  /** 文件放置位置，例如 ComfyUI/models/checkpoints */
  location?: string;
  note?: string;
  /** 机器可读字段（本地 ComfyUI 自动安装使用） */
  path?: string;
  kind?: string;
  sizeBytes?: number;
  sha256?: string;
  url?: string;
}

/** 随插件提供的 ComfyUI API 工作流（安装时复制到 ComfyUI 的用户工作流目录） */
export interface ImagePluginWorkflowAsset {
  id?: string;
  name: string;
  source: string;
  target: string;
  note?: string;
}

/** 社区 ComfyUI 自定义节点包中的单个源码文件（安装时从固定 commit 下载到 custom_nodes/<包>/） */
export interface ImagePluginCustomNodeFile {
  id?: string;
  name: string;
  /** 相对节点包目标目录的文件路径，例如 realrestorer_model/nodes.py */
  path: string;
  /** 源文件下载地址（通常为 raw.githubusercontent.com 固定 commit；失败时回退 jsDelivr） */
  url: string;
  sizeBytes?: number;
  sha256?: string;
  note?: string;
}

/** 社区 ComfyUI 自定义节点包（安装到 <ComfyUI>/custom_nodes/<包>） */
export interface ImagePluginCustomNodePack {
  id: string;
  name: string;
  repo?: string;
  commit?: string;
  /** 相对 ComfyUI 安装目录的目标目录，例如 custom_nodes/ComfyUI-RealRestorer */
  target: string;
  note?: string;
  files: ImagePluginCustomNodeFile[];
}

/** 插件安装方式（含「安装在 ComfyUI 内」） */
export interface ImagePluginInstallMethod {
  id: string;
  label: string;
  description?: string;
  steps?: string[];
  /** 安装位置/方式分类 */
  where?: 'llm-api' | 'comfyui' | 'local-comfyui' | 'app';
}

export interface ImagePluginInstallInfo {
  kind?: string;
  models?: ImagePluginModelFile[];
  /** 社区 ComfyUI 自定义节点包（逐个文件下载到 custom_nodes/<包>/） */
  customNodes?: ImagePluginCustomNodePack[];
  workflow?: ImagePluginWorkflowAsset;
  methods?: ImagePluginInstallMethod[];
  notes?: string[];
}

export interface ImagePluginInstallItem {
  id: string;
  kind: 'model' | 'node' | 'workflow';
  name: string;
  required: boolean;
  /** 相对 ComfyUI 安装目录的路径 */
  target: string;
  /** 解析后的绝对目标路径 */
  targetPath: string;
  sizeBytes: number;
  installed: boolean;
  status: 'installed' | 'missing';
  url?: string;
  sha256?: string;
  note?: string;
  missingReason?: string;
}

/** 插件安装检查结果（GET /api/plugins/:id/install-check，或 listPlugins 合并） */
export interface ImagePluginInstallStatus {
  ok: boolean;
  applicable: boolean;
  installed: boolean;
  canInstall: boolean;
  installDir: string;
  items: ImagePluginInstallItem[];
  missing: ImagePluginInstallItem[];
  missingBytes: number;
  totalBytes: number;
  checkedAt?: number;
  error?: string;
}

export interface ImagePluginInstallJobFile {
  id: string;
  kind: 'model' | 'node' | 'workflow';
  name: string;
  sizeBytes: number;
  doneBytes: number;
  status: 'pending' | 'downloading' | 'copying' | 'done' | 'error';
  error?: string;
}

export interface ImagePluginInstallJob {
  pluginId: string;
  state: 'running' | 'done' | 'error';
  phase: 'downloading' | 'copying' | 'done' | 'error';
  installDir: string;
  totalBytes: number;
  doneBytes: number;
  current: { id: string; kind: string; name: string; sizeBytes: number; doneBytes: number } | null;
  files: ImagePluginInstallJobFile[];
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface ImagePluginInstallStartResult {
  ok: boolean;
  job?: ImagePluginInstallJob | null;
  error?: string;
  alreadyInstalled?: boolean;
  alreadyRunning?: boolean;
  /** 安装被硬件闸门拦截时为 'hardware_mismatch'（否则无此字段；兼容旧调用方） */
  code?: 'hardware_mismatch' | string;
  /** 被拦截时附带的量化/显存适配结果 */
  hardware?: ImagePluginHardwareFit;
  /** 启动安装的确认选项 */
}

/** startImagePluginInstall / IPC installStart 的可选确认参数 */
export interface ImagePluginInstallStartOptions {
  /** 仅在用户明确了解「显存不足」风险并勾选确认后传 true */
  acknowledgeHardwareWarning?: boolean;
}

export interface ImagePluginInstallJobResponse {
  ok: boolean;
  job?: ImagePluginInstallJob | null;
  error?: string;
}

/** adjust 面板中画布上/侧边栏的配置说明 */
export interface ImagePluginAdjustPanelPart {
  title: string;
  description?: string;
  controls?: string[];
}

export interface ImagePluginAdjustPanelInfo {
  /** 画布上的调整条（底部浮层） */
  canvas?: ImagePluginAdjustPanelPart;
  /** 右侧栏配置 */
  sidebar?: ImagePluginAdjustPanelPart;
}

export interface ImagePluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  /** 主能力 tag，例如 remove_watermark */
  capability: string;
  /** 能力展示名，例如 去水印 */
  capabilityLabel?: string;
  /** 展示 tag（例如 去水印）；capabilityLabel 始终包含在内 */
  tags?: string[];
  /** 插件类型（固定一种） */
  type: ImagePluginType;
  /** 运行时 provider 类别（由类型推导；只可能是 llm / comfyui） */
  providers: ImagePluginProviderKind[];
  /** 可作为该插件后端的大模型能力 tag（仅 llm 类型使用） */
  compatibleModelCapabilities: string[];
  /** 哪些 provider 必须先提供遮罩 */
  maskRequiredFor: ImagePluginProviderKind[];
  defaults: ImagePluginDefaults;
  ui: ImagePluginUi;
  source?: ImagePluginSourceInfo;
  maskOutline?: ImagePluginMaskOutline;
  /** ComfyUI API 格式工作流模板文本 */
  workflowTemplate?: string;
  supportsWorkflowOverride?: boolean;
  /** 版本兼容信息 */
  compatibility: ImagePluginCompatibility;
  /** 安装信息：模型文件、安装方式、说明 */
  install?: ImagePluginInstallInfo;
  /** 插件固定使用的量化/精度版本与显存需求（manifest.hardware 归一化后透传） */
  hardware?: ImagePluginHardwareSpec;
  /** 宿主按本机显卡评估的量化/显存适配结果（listPlugins 传入 hardware 快照时附加） */
  hardwareFit?: ImagePluginHardwareFit;
  /** 宿主计算的安装状态（本地 ComfyUI 安装计划；listPlugins 时合并） */
  installStatus?: ImagePluginInstallStatus;
  /** adjust 面板说明（画布调整条 + 右侧栏配置） */
  adjustPanel?: ImagePluginAdjustPanelInfo;
  /** 是否启用（来自 settings.pluginSettings；由宿主在列出时合并） */
  enabled?: boolean;
  /** 额外展示顺序（可选） */
  order?: number;
}

export interface ImagePluginProviderRef {
  /** 运行时 provider 类别：llm 或 comfyui（local-comfyui 也用 comfyui） */
  kind: ImagePluginProviderKind;
  /** llm: AIModelConfig.id；comfyui: ComfyUIConfig.id；local-comfyui 固定为 'local' */
  id: string;
  /** 插件类型；用于区分 comfyui（远程）与 local-comfyui。缺省取插件自身类型 */
  type?: ImagePluginType;
}

export interface ImagePluginRunOptions {
  /** ComfyUI Checkpoint（留空使用连接默认或自动选择） */
  checkpoint?: string;
  steps?: number;
  cfg?: number;
  denoise?: number;
  seed?: number;
  /** 自定义 ComfyUI API 工作流 JSON 文本 */
  workflow?: string;
  /** 是否将结果缩回输入图片尺寸（默认 true） */
  preserveSize?: boolean;
  /** 文生图（generation 插件）目标输出尺寸（像素）；由宿主注入工作流的 width/height 占位符 */
  width?: number;
  height?: number;
  /** 单次请求超时（毫秒），缺省由 provider 决定 */
  timeoutMs?: number;
}

export interface ImagePluginRunRequest {
  pluginId: string;
  /** 输入图片 data URL */
  image: string;
  /** 可选：透明背景白笔触遮罩 PNG data URL（白色/不透明 = 需要修复的区域） */
  mask?: string | null;
  provider: ImagePluginProviderRef;
  prompt?: string;
  negativePrompt?: string;
  options?: ImagePluginRunOptions;
}

export interface ImagePluginRunMeta {
  providerKind: ImagePluginProviderKind;
  providerType?: ImagePluginType;
  providerId: string;
  pluginId: string;
  durationMs: number;
  width?: number;
  height?: number;
  [key: string]: unknown;
}

export type ImagePluginRunResult =
  | { ok: true; image: string; meta: ImagePluginRunMeta }
  | { ok: false; error: string; meta?: Partial<ImagePluginRunMeta> };

export type ImageProviderTestTarget =
  | {
      kind: 'llm';
      id: string;
      /** 可选：用表单当前草稿测试，未保存也可检查 */
      config?: AIModelConfig;
    }
  | { kind: 'comfyui'; id: string; config?: ComfyUIConfig | LocalComfyuiConfig };

export interface ImageProviderTestResult {
  ok: boolean;
  message: string;
  details?: Record<string, unknown>;
}
