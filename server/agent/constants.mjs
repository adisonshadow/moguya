/**
 * Agent / MCP 网关共享常量（无副作用，可被 manifest 生成器、传输层、测试共同引用）。
 */

export const AGENT_ID = 'moguya';
export const AGENT_SERVER_NAME = 'moguya';
export const AGENT_DISPLAY_NAME = '蘑菇鸭 · 图片编辑器';
export const AGENT_REPOSITORY = 'https://github.com/adisonshadow/moguya.git';
export const AGENT_HOMEPAGE = 'https://github.com/adisonshadow/moguya';

/** 默认 MCP HTTP 网关端口（仅本机回环）。 */
export const DEFAULT_MCP_PORT = 4399;
/** 默认蘑菇鸭 Web UI 端口（仅本机回环）。 */
export const DEFAULT_WEB_PORT = 4173;

/**
 * 支持的 MCP 协议版本，按新→旧排列。initialize 时若客户端请求其中之一则原样返回，
 * 否则回退到最新支持版本（例如 2026-07-28 → 2025-06-18）。
 */
export const MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
export const DEFAULT_MCP_PROTOCOL_VERSION = MCP_PROTOCOL_VERSIONS[0];

/** 默认文生图插件（与内置 plugins/ 中一致）。 */
export const DEFAULT_T2I_PLUGIN_ID = 'qwen-image-2.1-text-to-image';

/** 本地 ComfyUI 生成可能很慢：默认工具调用超时（毫秒）。 */
export const DEFAULT_LOCAL_TIMEOUT_MS = 30 * 60 * 1000;
/** 远程 ComfyUI / 大模型插件未显式给 timeoutMs 时留给 provider 自己的默认值。 */
export const MAX_IMAGE_INPUT_BYTES = 40 * 1024 * 1024;
export const MAX_MASK_INPUT_BYTES = 20 * 1024 * 1024;
export const MAX_PLUGIN_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_TEXT_LENGTH = 20_000;
export const DEFAULT_MAX_BODY_BYTES = 96 * 1024 * 1024;

/** 插件目录内允许写入的扩展名。 */
export const PLUGIN_WRITE_EXTENSIONS = Object.freeze([
  '.json',
  '.mjs',
  '.js',
  '.cjs',
  '.md',
  '.txt',
  '.yaml',
  '.yml',
  '.svg',
]);

export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9.-]{0,63}$/;

/** 工具允许访问的图片格式（与 sharp 识别结果对应）。 */
export const ALLOWED_IMAGE_FORMATS = Object.freeze(['png', 'jpeg', 'webp', 'gif']);
