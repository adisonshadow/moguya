/**
 * 传输无关的 MCP（Model Context Protocol）JSON-RPC 2.0 核心。
 *
 * - 同时被 Streamable HTTP（POST /mcp）与 stdio（newline-delimited JSON-RPC）复用。
 * - 只做协议协商、参数校验与结果包装；所有业务逻辑在 gateway.mjs。
 * - 预期内的业务失败（isError:true）不是 JSON-RPC 错误；协议/参数错误才返回 JSON-RPC error。
 *
 * 支持的协议版本：2025-06-18 / 2025-03-26 / 2024-11-05；客户端请求其他版本时回退到 2025-06-18。
 * 无状态：不要求 Mcp-Session-Id，不依赖 initialize 之后才能 tools/list / tools/call（对旧客户端更宽容）。
 */
import { APP_VERSION } from '../appInfo.mjs';
import {
  DEFAULT_MCP_PROTOCOL_VERSION,
  MAX_TEXT_LENGTH,
  MCP_PROTOCOL_VERSIONS,
} from './constants.mjs';
import { TOOL_BY_NAME, TOOLS, TOOL_NAMES } from './tools.mjs';

export const JSONRPC_VERSION = '2.0';

export const MCP_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  RESOURCE_NOT_FOUND: -32002,
});

export const MCP_INSTRUCTIONS = [
  '蘑菇鸭（Moguya）是本地优先的图片编辑器，通过 MCP 工具开放硬件/插件/项目/图像生成与插件制作能力。',
  '开始任务时先调用 moguya_status 与 moguya_hardware，再用 moguya_list_plugins 选择 pluginId。',
  '文生图用 moguya_create_image（默认 qwen-image-2.1-text-to-image）；编辑项目图层或本地图片用 moguya_edit_image；导入本地图片用 moguya_import_image。',
  '插件制作流程：moguya_plugin_scaffold → moguya_plugin_write_file → moguya_plugin_validate →（经用户确认后）moguya_install_plugin → moguya_plugin_install_status。',
  '本地 ComfyUI 插件必须先安装模型/工作流且本地 ComfyUI 已启动；下载可能数 GB～数十 GB。未经用户明确同意，不要下载模型或安装插件，也不要替用户确认显存不足。',
  '若显卡适配为 insufficient，必须向用户说明本机显存低于插件最低要求；用户明确同意后才能传 acknowledgeHardwareWarning:true。',
  '可把项目 openUrl 返回给用户，或用 moguya_open_app（open=true 仅在用户要求时）在蘑菇鸭界面查看。工具失败返回 isError:true 与可读中文原因，不要假装成功。',
  'Start with moguya_status and moguya_hardware. Never download multi-GB models or acknowledge a VRAM mismatch without explicit user consent.',
].join('\n');

// ---------------------------------------------------------------------------
// JSON-RPC helpers
// ---------------------------------------------------------------------------

export function rpcResult(id, result) {
  return { jsonrpc: JSONRPC_VERSION, id, result };
}

export function rpcError(id, code, message, data) {
  return {
    jsonrpc: JSONRPC_VERSION,
    id: id === undefined ? null : id,
    error: {
      code,
      message: String(message || '未知错误'),
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidId(id) {
  return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id)) || id === null;
}

// ---------------------------------------------------------------------------
// 轻量 JSON Schema 校验（只覆盖工具 schema 用到的子集）
// ---------------------------------------------------------------------------

function matchesType(value, type) {
  switch (type) {
    case 'object':
      return isPlainObject(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

/**
 * 按工具 schema 校验参数，返回可读错误列表（空数组 = 通过）。
 * 支持 type / properties / required / additionalProperties / items / enum / anyOf / minLength / maxLength / minimum / maximum。
 */
export function validateAgainstSchema(schema, value, path = 'arguments') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;

  if (Array.isArray(schema.anyOf)) {
    const all = schema.anyOf.map((sub) => validateAgainstSchema(sub, value, path));
    if (!all.some((list) => list.length === 0)) {
      errors.push(`${path} 不符合允许的格式（应为 ${schema.anyOf.map((s) => s.type || 'value').join(' 或 ')}）`);
    }
    return errors;
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) {
      const label = types.includes('integer') ? 'number' : types.join(' / ');
      errors.push(`${path} 类型应为 ${label}`);
      return errors;
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((item) => item === value)) {
      errors.push(`${path} 必须为 ${schema.enum.map((item) => JSON.stringify(item)).join('、')} 之一`);
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path} 不能为空`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path} 超过最大长度 ${schema.maxLength}`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path} 不能小于 ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path} 不能大于 ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path} 至少需要 ${schema.minItems} 项`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path} 最多允许 ${schema.maxItems} 项`);
    }
    if (schema.items && typeof schema.items === 'object') {
      value.forEach((item, index) => {
        errors.push(...validateAgainstSchema(schema.items, item, `${path}[${index}]`));
      });
    }
  }

  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
        errors.push(`缺少必填参数 ${path === 'arguments' ? key : `${path}.${key}`}`);
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        errors.push(...validateAgainstSchema(properties[key], child, `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`不支持的参数 ${path}.${key}`);
      }
    }
  }

  return errors;
}

// ---------------------------------------------------------------------------
// 资源（只读 JSON 视图；便于客户端直接读取状态快照）
// ---------------------------------------------------------------------------

export const RESOURCE_DEFINITIONS = Object.freeze([
  {
    uri: 'moguya://status',
    name: 'Moguya status',
    description: '蘑菇鸭状态：版本、目录、Web/MCP 地址、显卡摘要、插件/项目数量',
    mimeType: 'application/json',
  },
  {
    uri: 'moguya://hardware',
    name: 'Moguya hardware',
    description: '本机显卡/显存快照与每个插件的量化适配判定',
    mimeType: 'application/json',
  },
  {
    uri: 'moguya://plugins',
    name: 'Moguya plugins',
    description: '已发现插件列表（安装状态、硬件适配摘要）',
    mimeType: 'application/json',
  },
  {
    uri: 'moguya://projects',
    name: 'Moguya projects',
    description: '图片项目列表（id、名称、画布尺寸、更新时间、封面/打开链接）',
    mimeType: 'application/json',
  },
  {
    uri: 'moguya://agent-manifest',
    name: 'Moguya agent manifest',
    description: 'Agent 发现清单（工具列表、连接方式、文档）',
    mimeType: 'application/json',
  },
]);

// ---------------------------------------------------------------------------
// 协议协商 + 结果包装
// ---------------------------------------------------------------------------

/** 请求版本受支持则原样返回；否则回退到最新支持版本（2025-06-18）。 */
export function negotiateProtocolVersion(requested) {
  const value = typeof requested === 'string' ? requested.trim() : '';
  return MCP_PROTOCOL_VERSIONS.includes(value) ? value : DEFAULT_MCP_PROTOCOL_VERSION;
}

function truncateText(text, fallback) {
  let out = typeof text === 'string' && text.trim() ? text : fallback;
  if (out.length > MAX_TEXT_LENGTH) {
    out = `${out.slice(0, MAX_TEXT_LENGTH)}\n…（内容过长已截断）`;
  }
  return out;
}

/**
 * 把 gateway 的工具返回值（{ok,text,data,images}）包装为 MCP CallToolResult。
 * - 成功：text + 可选 image 内容块 + structuredContent
 * - 预期失败（ok:false）：isError:true、仅 text（不附带图片），structuredContent 仍保留机器可读错误码
 */
export function toMcpToolResult(outcome) {
  const ok = !(outcome && outcome.ok === false);
  const content = [
    { type: 'text', text: truncateText(outcome?.text, ok ? '完成' : '操作失败') },
  ];
  if (ok && Array.isArray(outcome?.images)) {
    for (const image of outcome.images) {
      if (!image || typeof image.data !== 'string' || !image.data) continue;
      content.push({
        type: 'image',
        data: image.data,
        mimeType: typeof image.mimeType === 'string' && image.mimeType ? image.mimeType : 'image/png',
      });
    }
  }
  const result = { content };
  if (outcome && isPlainObject(outcome.data)) result.structuredContent = outcome.data;
  if (!ok) result.isError = true;
  return result;
}

function toolResultFromError(message, data) {
  return toMcpToolResult({
    ok: false,
    text: message || '操作失败',
    data: isPlainObject(data) ? data : undefined,
  });
}

// ---------------------------------------------------------------------------
// createMcpCore
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   gateway: { callTool: (name: string, args: object) => Promise<any>, readResource?: (uri: string) => Promise<any> },
 *   serverInfo?: {name?: string, version?: string},
 *   instructions?: string,
 *   log?: {warn?: Function, error?: Function},
 * }} options
 */
export function createMcpCore({ gateway, serverInfo, instructions, log = console } = {}) {
  if (!gateway || typeof gateway.callTool !== 'function') {
    throw new Error('createMcpCore 需要 gateway（含 callTool）');
  }
  const info = {
    name: typeof serverInfo?.name === 'string' && serverInfo.name ? serverInfo.name : 'moguya',
    version:
      typeof serverInfo?.version === 'string' && serverInfo.version
        ? serverInfo.version
        : APP_VERSION,
  };
  const instructionText = typeof instructions === 'string' ? instructions : MCP_INSTRUCTIONS;

  function handleInitialize(params) {
    if (params !== undefined && params !== null && !isPlainObject(params)) {
      return { error: { code: MCP_ERROR_CODES.INVALID_PARAMS, message: 'initialize 参数必须是对象' } };
    }
    if (params && params.protocolVersion !== undefined && typeof params.protocolVersion !== 'string') {
      return { error: { code: MCP_ERROR_CODES.INVALID_PARAMS, message: 'protocolVersion 必须是字符串' } };
    }
    return {
      result: {
        protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: info,
        instructions: instructionText,
      },
    };
  }

  async function handleToolsCall(params) {
    if (!isPlainObject(params)) {
      return { error: { code: MCP_ERROR_CODES.INVALID_PARAMS, message: 'tools/call 参数必须是对象' } };
    }
    const name = typeof params.name === 'string' ? params.name.trim() : '';
    if (!name) {
      return { error: { code: MCP_ERROR_CODES.INVALID_PARAMS, message: '缺少工具名 name' } };
    }
    const tool = TOOL_BY_NAME[name];
    if (!tool) {
      return {
        error: {
          code: MCP_ERROR_CODES.INVALID_PARAMS,
          message: `未知工具：${name}`,
          data: { code: 'tool_not_found', availableTools: TOOL_NAMES },
        },
      };
    }
    let args = params.arguments;
    if (args === undefined || args === null) args = {};
    if (!isPlainObject(args)) {
      return { error: { code: MCP_ERROR_CODES.INVALID_PARAMS, message: 'tools/call 的 arguments 必须是对象' } };
    }
    const errors = validateAgainstSchema(tool.inputSchema, args, 'arguments');
    if (errors.length) {
      return {
        error: {
          code: MCP_ERROR_CODES.INVALID_PARAMS,
          message: `参数校验失败（${name}）：${errors.join('；')}`,
          data: { code: 'invalid_params', tool: name, errors },
        },
      };
    }
    try {
      const outcome = await gateway.callTool(name, args);
      return { result: toMcpToolResult(outcome) };
    } catch (e) {
      const brief = e instanceof Error ? e.message : String(e);
      log?.warn?.(`[moguya-mcp] 工具 ${name} 执行异常：${brief}`);
      return {
        result: toolResultFromError(`工具执行失败：${brief || '未知错误'}`, {
          code: 'internal_error',
          tool: name,
        }),
      };
    }
  }

  async function handleResourcesRead(params) {
    if (!isPlainObject(params) || typeof params.uri !== 'string' || !params.uri.trim()) {
      return { error: { code: MCP_ERROR_CODES.INVALID_PARAMS, message: 'resources/read 需要 uri' } };
    }
    const uri = params.uri.trim();
    if (!RESOURCE_DEFINITIONS.some((item) => item.uri === uri)) {
      return {
        error: {
          code: MCP_ERROR_CODES.RESOURCE_NOT_FOUND,
          message: `未知资源：${uri}`,
          data: { uri, available: RESOURCE_DEFINITIONS.map((item) => item.uri) },
        },
      };
    }
    if (typeof gateway.readResource !== 'function') {
      return { error: { code: MCP_ERROR_CODES.INTERNAL_ERROR, message: '资源读取未实现' } };
    }
    try {
      const resource = await gateway.readResource(uri);
      if (!resource || typeof resource.text !== 'string') {
        return { error: { code: MCP_ERROR_CODES.RESOURCE_NOT_FOUND, message: `资源暂无内容：${uri}` } };
      }
      return {
        result: {
          contents: [
            {
              uri,
              mimeType: resource.mimeType || 'application/json',
              text: resource.text,
            },
          ],
        },
      };
    } catch (e) {
      const brief = e instanceof Error ? e.message : String(e);
      log?.warn?.(`[moguya-mcp] 读取资源 ${uri} 失败：${brief}`);
      return { error: { code: MCP_ERROR_CODES.INTERNAL_ERROR, message: `读取资源失败：${brief}` } };
    }
  }

  async function handleRequest(message) {
    const result = (value) => rpcResult(message.id, value);
    const error = (code, text, data) => rpcError(message.id, code, text, data);
    try {
      switch (message.method) {
        case 'initialize': {
          const out = handleInitialize(message.params);
          return out.error ? error(out.error.code, out.error.message, out.error.data) : result(out.result);
        }
        case 'ping':
          return result({});
        case 'tools/list':
          return result({ tools: TOOLS });
        case 'tools/call': {
          const out = await handleToolsCall(message.params);
          return out.error ? error(out.error.code, out.error.message, out.error.data) : result(out.result);
        }
        case 'resources/list':
          return result({ resources: RESOURCE_DEFINITIONS });
        case 'resources/read': {
          const out = await handleResourcesRead(message.params);
          return out.error ? error(out.error.code, out.error.message, out.error.data) : result(out.result);
        }
        case 'prompts/list':
          return result({ prompts: [] });
        case 'logging/setLevel':
          return result({});
        case 'notifications/initialized':
        case 'notifications/cancelled':
        case 'notifications/roots/list_changed':
          // 通知通常没有 id；若客户端误带 id，也返回空结果而不是报错。
          return result({});
        default:
          return error(MCP_ERROR_CODES.METHOD_NOT_FOUND, `未知方法：${message.method}`);
      }
    } catch (e) {
      const brief = e instanceof Error ? e.message : String(e);
      log?.warn?.(`[moguya-mcp] 处理 ${message.method} 异常：${brief}`);
      return error(MCP_ERROR_CODES.INTERNAL_ERROR, '服务器内部错误');
    }
  }

  async function handleSingle(message) {
    if (!isPlainObject(message)) {
      return rpcError(null, MCP_ERROR_CODES.INVALID_REQUEST, '无效请求：必须是 JSON-RPC 2.0 对象');
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    const id = isValidId(message.id) ? message.id : null;
    if (message.jsonrpc !== JSONRPC_VERSION || typeof message.method !== 'string' || !message.method.trim()) {
      return rpcError(hasId ? id : null, MCP_ERROR_CODES.INVALID_REQUEST, '无效请求：需要 jsonrpc:"2.0" 与字符串 method');
    }
    if (!hasId) {
      // 合法的 notification（无 id）：不回复、不执行（notifications/initialized 等无需副作用）。
      return null;
    }
    if (!isValidId(message.id)) {
      return rpcError(null, MCP_ERROR_CODES.INVALID_REQUEST, '无效请求：id 必须为字符串、数字或 null');
    }
    return handleRequest(message);
  }

  const core = {
    serverInfo: info,
    instructions: instructionText,
    protocolVersions: [...MCP_PROTOCOL_VERSIONS],
    defaultProtocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
    tools: TOOLS,
    toolNames: TOOL_NAMES,
    /**
     * 处理单条或批量 JSON-RPC 消息。
     * - 请求：返回 response 对象（或批量时数组）
     * - 通知（无 id）：返回 null（批量中只有通知时也返回 null）
     * - 批量：按输入顺序返回非 null 响应数组
     */
    async handleMessage(message) {
      if (Array.isArray(message)) {
        if (message.length === 0) {
          return rpcError(null, MCP_ERROR_CODES.INVALID_REQUEST, '无效请求：批量请求不能为空');
        }
        const responses = [];
        for (const item of message) {
          // 顺序处理，保证同一连接里的 initialize → tools/list 等保持顺序；通知不会产生响应。
          const response = await handleSingle(item);
          if (response !== null) responses.push(response);
        }
        return responses.length ? responses : null;
      }
      return handleSingle(message);
    },
  };

  return core;
}
