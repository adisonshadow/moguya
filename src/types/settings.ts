/**
 * AI 模型配置类型。
 *
 * 图像类 AI 操作只允许两类推理来源：
 *   - `llm`：OpenAI 兼容的大模型 API（`models` 中的配置，按能力 tag 选择）
 *   - `comfyui`：ComfyUI HTTP API（`comfyuiConfigs` 中的连接）
 * 插件（plugins/*）通过能力 tag 选择可用的模型/连接。
 */

/** OpenAI 兼容图像编辑接口协议：Images API（/images/edits）或 Chat Completions（多模态返回图片） */
export type ImageApiProtocol = 'openai-images' | 'openai-chat';

export interface AIModelConfig {
  id: string;
  name?: string;
  provider?: string;
  apiUrl: string;
  apiKey: string;
  /** 已保存的完整 model（兼容旧版）；有 modelDisplayName 时以 resolveRequestModelId 为准 */
  model?: string;
  modelDisplayName?: string;
  /** 易变主版本，如 260328；可单独编辑，请求时与 modelDisplayName 用「-」拼接 */
  primaryVersion?: string;
  /** 能力 tag 的 key 列表，一个模型可拥有多种能力 */
  capabilityKeys: string[];
  /** 常见模型预设 key，自定义模型无此字段 */
  presetKey?: string;
  vendorKey?: string;
  /** 本地部署：可无密钥，请求不带 Authorization */
  isLocal?: boolean;
  minimaxGroupId?: string;
  /**
   * 图像编辑接口协议。缺省为 `openai-images`（OpenAI Images Edits 兼容接口）。
   * 部分模型只支持多模态 Chat 返回图片（例如 Gemini 兼容网关），可切换为 `openai-chat`。
   */
  protocol?: ImageApiProtocol;
}

/** ComfyUI 连接配置（图像操作通过 ComfyUI HTTP API 执行） */
export interface ComfyUIConfig {
  id: string;
  name?: string;
  /** 例如 http://127.0.0.1:8188（可带 /api 前缀） */
  baseUrl: string;
  /** 远程 ComfyUI / Comfy Cloud 才需要；不要写进日志 */
  apiKey?: string;
  enabled?: boolean;
  /** 默认 Checkpoint 名称；留空时自动使用 ComfyUI 返回的第一个 Checkpoint */
  defaultCheckpoint?: string;
}

/** 本地 ComfyUI 配置（设置 → 本地 ComfyUI；供“本地 ComfyUI”类型插件使用） */
export interface LocalComfyuiConfig {
  enabled: boolean;
  /** 例如 http://127.0.0.1:8188 */
  baseUrl: string;
  apiKey?: string;
  /** 默认 Checkpoint；留空时自动使用 ComfyUI 第一个 Checkpoint */
  defaultCheckpoint?: string;
  /** 可选：ComfyUI 安装目录，仅用于安装信息/模型路径提示 */
  installDir?: string;
}

/** 本地 ComfyUI 安装目录即时检查结果 */
export interface ComfyuiInstallDirCheck {
  ok: boolean;
  installDir: string;
  exists: boolean;
  isDirectory: boolean;
  isComfyUi: boolean;
  markers: {
    mainPy?: boolean;
    nodesPy?: boolean;
    comfyDir?: boolean;
    modelsDir?: boolean;
    customNodesDir?: boolean;
    userDir?: boolean;
  };
  reason: string;
}

/** 单个插件的用户配置（settings.pluginSettings[pluginId]） */
export interface PluginUserConfig {
  /** 是否启用（默认 true；与宿主版本不兼容时始终不可用） */
  enabled?: boolean;
  /** llm 类型插件选择的大模型 API id */
  llmModelId?: string;
  /** comfyui 类型插件选择的（远程）ComfyUI 连接 id */
  comfyuiConfigId?: string;
  /** 默认提示词（留空用插件 manifest 默认值） */
  prompt?: string;
  negativePrompt?: string;
  /** ComfyUI 参数覆盖 */
  checkpoint?: string;
  steps?: number;
  cfg?: number;
  denoise?: number;
  /** 自定义工作流 JSON 覆盖 */
  workflow?: string;
  preserveSize?: boolean;
  /** 画笔大小（画布调整条默认） */
  brushSize?: number;
  /** 是否显示画布上的 adjust 调整条（默认 true） */
  showCanvasAdjustBar?: boolean;
  /** 是否启用右侧栏配置（默认 true） */
  showSidebarConfig?: boolean;
}

export interface CapabilityTag {
  key: string;
  label: string;
}

/** 预设能力 tag（key | label）—— 蘑菇鸭仅用到 matting，但保留完整列表以便设置面板复用 */
export const CAPABILITY_TAGS: CapabilityTag[] = [
  { key: 'matting', label: '抠图' },
  { key: 'draw', label: '绘图' },
  { key: 'image_edit', label: '图像编辑' },
  { key: 'remove_watermark', label: '去水印' },
  { key: 'image_outpaint', label: '扩图' },
  { key: 'image_clarity', label: '图像变清晰' },
  { key: 'extract_image_elements', label: '提取图像元素' },
];

export interface AISettings {
  models: AIModelConfig[];
  /** ComfyUI 连接列表；图像插件可通过 ComfyUI HTTP API 执行工作流 */
  comfyuiConfigs?: ComfyUIConfig[];
  /** 本地 ComfyUI（设置 → 本地 ComfyUI） */
  localComfyui?: LocalComfyuiConfig;
  /** 各插件启用状态与详细配置：pluginId → PluginUserConfig */
  pluginSettings?: Record<string, PluginUserConfig>;
  /** 新建项目时本地目录默认父路径（可选） */
  defaultProjectRoot?: string;
  /** 画布视口尺寸变化时自动按画布适配缩放 */
  canvasAutoFitViewport?: boolean;
  /** 弹窗遮罩是否使用模糊效果；默认 true */
  modalMaskBlur?: boolean;
}
