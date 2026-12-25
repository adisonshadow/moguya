/**
 * Agent 发现清单（agent/moguya-agent.json）的唯一生成器。
 *
 * - 静态文件 `agent/moguya-agent.json` 由本函数以默认参数生成并提交到仓库。
 * - HTTP 网关的 `GET /.well-known/moguya-agent.json` 用同一函数按实际端口/仓库路径动态生成。
 * - tools 名称/描述直接来自 tools.mjs（TOOLS），保证与 tools/list 不漂移。
 */
import { APP_VERSION } from '../appInfo.mjs';
import {
  AGENT_DISPLAY_NAME,
  AGENT_HOMEPAGE,
  AGENT_ID,
  AGENT_REPOSITORY,
  DEFAULT_MCP_PORT,
  DEFAULT_WEB_PORT,
  MCP_PROTOCOL_VERSIONS,
} from './constants.mjs';
import { TOOLS, TOOL_NAMES } from './tools.mjs';

export const AGENT_MANIFEST_SCHEMA_VERSION = 1;

const CAPABILITY_GROUPS = [
  {
    id: 'overview',
    name: '环境与插件概览',
    tools: ['moguya_status', 'moguya_hardware', 'moguya_list_plugins', 'moguya_get_plugin'],
  },
  {
    id: 'images',
    name: '生成与编辑图片',
    tools: [
      'moguya_create_image',
      'moguya_edit_image',
      'moguya_import_image',
      'moguya_list_plugins',
    ],
  },
  {
    id: 'projects',
    name: '查看与导入项目',
    tools: ['moguya_list_projects', 'moguya_get_project', 'moguya_import_image'],
  },
  {
    id: 'plugin-authoring',
    name: '制作与安装插件',
    tools: [
      'moguya_plugin_scaffold',
      'moguya_plugin_write_file',
      'moguya_plugin_validate',
      'moguya_install_plugin',
      'moguya_plugin_install_status',
    ],
  },
  {
    id: 'app-ui',
    name: '启动/打开蘑菇鸭界面',
    tools: ['moguya_start_web', 'moguya_open_app'],
  },
];

function originOf(url, fallback) {
  try {
    return new URL(url).origin;
  } catch {
    return fallback;
  }
}

/**
 * @param {{mcpUrl?: string, sseUrl?: string, healthUrl?: string, discoveryUrl?: string,
 *          webUrl?: string, repoRoot?: string, version?: string}} [options]
 */
export function buildAgentManifest(options = {}) {
  const port = DEFAULT_MCP_PORT;
  const base = `http://127.0.0.1:${port}`;
  const mcpUrl = options.mcpUrl || `${base}/mcp`;
  const sseUrl = options.sseUrl || `${base}/sse`;
  const origin = originOf(mcpUrl, base);
  const healthUrl = options.healthUrl || `${origin}/health`;
  const discoveryUrl = options.discoveryUrl || `${origin}/.well-known/moguya-agent.json`;
  const webUrl = (options.webUrl || `http://127.0.0.1:${DEFAULT_WEB_PORT}`).replace(/\/+$/, '');
  const repoRoot = options.repoRoot || '<repo>';
  const knownToolNames = new Set(TOOL_NAMES);

  const capabilities = CAPABILITY_GROUPS.map((group) => ({
    id: group.id,
    name: group.name,
    tools: group.tools.filter((name) => knownToolNames.has(name)),
  }));

  return {
    schemaVersion: AGENT_MANIFEST_SCHEMA_VERSION,
    id: AGENT_ID,
    displayName: AGENT_DISPLAY_NAME,
    description:
      '蘑菇鸭（Moguya）是本地优先的图片编辑器（Electron 桌面端 + 本地 Web 模式）。本清单描述其 MCP Agent 接入：检查显卡/插件/项目、通过 ComfyUI 插件生成与编辑图片、导入图片、以及脚手架/校验/安装新插件。MCP 默认只监听 127.0.0.1；本地 ComfyUI 插件需要用户已安装模型/节点并启动 ComfyUI。',
    version: options.version || APP_VERSION,
    repository: AGENT_REPOSITORY,
    homepage: AGENT_HOMEPAGE,
    mcp: {
      serverName: 'moguya',
      transport: 'streamable-http',
      url: mcpUrl,
      sseUrl,
      healthUrl,
      discoveryUrl,
      protocolVersions: [...MCP_PROTOCOL_VERSIONS],
      defaultProtocolVersion: MCP_PROTOCOL_VERSIONS[0],
      stateless: true,
      auth: {
        optional: true,
        env: 'MOGUYA_AGENT_TOKEN',
        header: 'Authorization: Bearer <token>',
        note: '默认本机回环无需鉴权；设置 MOGUYA_AGENT_TOKEN 后所有 HTTP 请求（含 /health 与发现清单）必须携带 Bearer token。',
      },
      stdio: {
        command: 'node',
        args: ['scripts/moguya-mcp-stdio.mjs'],
        cwd: repoRoot,
        note: 'stdio 使用换行分隔的 JSON-RPC；日志只写 stderr；不会自动启动 Web UI。',
      },
    },
    install: {
      runtime: 'Node.js >= 22（推荐 24）',
      requirements: [
        'Node.js >= 22（推荐 24）与 pnpm',
        '仓库依赖已安装（pnpm install；sharp 为原生依赖）',
        '可选：本地 ComfyUI 已启动且插件所需模型/工作流/自定义节点已安装（仅本地图像插件需要）',
        '可选：pnpm build:web 生成 dist-web/（仅 Web UI 需要）',
      ],
      commands: ['pnpm install', 'pnpm build:web', 'pnpm moguya:mcp'],
      stdioCommand: ['pnpm moguya:mcp:stdio'],
      standaloneHttp: 'pnpm moguya:mcp  # 127.0.0.1:4399/mcp，并默认尝试启动/复用 Web UI（4173）',
      disableAutoWeb: 'MOGUYA_AGENT_NO_WEB=1 pnpm moguya:mcp',
      env: {
        MOGUYA_AGENT_PORT: 'HTTP 网关端口（默认 4399；MOGUYA_MCP_PORT 亦识别）',
        MOGUYA_AGENT_HOST: '监听地址（默认 127.0.0.1；非回环需 MOGUYA_AGENT_ALLOW_REMOTE=1）',
        MOGUYA_AGENT_TOKEN: '可选 Bearer token（设置后所有 HTTP 请求需携带）',
        MOGUYA_AGENT_NO_WEB: '设为 1 时 pnpm moguya:mcp 不自动启动 Web UI',
        MOGUYA_WEB_URL: 'Web UI 地址（默认 http://127.0.0.1:4173；用于探测/打开链接）',
        MOGUYA_DATA_DIR: '数据目录（默认 <repo>/.moguya-data）',
        MOGUYA_PLUGINS_DIR: '插件目录（默认 <repo>/plugins）',
        MOGUYA_HARDWARE_MOCK: '测试/演示用显卡 JSON，如 [{"name":"Mock RTX 5060","vramTotalMb":8192}]',
        MOGUYA_HARDWARE_DISABLE: '设为 1 禁用显卡探测（适配状态 unknown，不触发显存拦截）',
      },
    },
    capabilities,
    tools: TOOLS.map((tool) => ({ name: tool.name, description: tool.description })),
    docs: {
      agentGuide: 'docs/AGENT-INTEGRATION.md',
      readme: 'README.md',
      plugins: 'plugins/README.md',
      dshBundle: 'integrations/dsh/moguya/README.md',
      llms: 'llms.txt',
      manifest: 'agent/moguya-agent.json',
    },
    hardware: {
      detection: 'server/hardware.mjs（nvidia-smi → 系统回退；MOGUYA_HARDWARE_MOCK / MOGUYA_HARDWARE_DISABLE 可覆盖）',
      fit: 'server/pluginHardware.mjs：recommended | tight | insufficient | unknown',
      requiredAckStatuses: ['insufficient'],
      note: '每个插件在 plugin.json 的 hardware 声明固定量化/精度与 minVramGb/recommendedVramGb。显存低于最低要求（insufficient）时没有匹配的量化版本：安装前必须向用户说明并取得明确确认，moguya_install_plugin 需 acknowledgeHardwareWarning:true。未经用户同意不要下载多 GB 模型。本机 8 GB RTX 5060 Laptop 上 Qwen-Image 2.1 INT8（≥12 GB）、FLUX.1 Fill Dev（≥16 GB）、RealRestorer bf16（≥24 GB）为 insufficient；SD 1.5（≥4 GB）匹配。',
      noteEn:
        'Hardware fit is guidance, not a benchmark. Never acknowledge a VRAM mismatch or download multi-GB models without explicit user consent.',
    },
    security: {
      bind: '127.0.0.1 only by default; non-loopback requires MOGUYA_AGENT_ALLOW_REMOTE=1',
      pluginWrites: 'moguya_plugin_write_file 仅能写 plugins/<id>/ 内的白名单文本文件（.json/.mjs/.js/.cjs/.md/.txt/.yaml/.yml/.svg），拒绝绝对路径、..、node_modules 与符号链接越界',
      imageInputs: '只接受本地文件或 base64/data URL 图片（PNG/JPEG/WebP/GIF，≤40MB）；不抓取远程 URL',
      installs: 'moguya_install_plugin 会下载模型/节点到用户配置的本地 ComfyUI 安装目录；下载体积可达数 GB～数十 GB，须用户确认',
    },
  };
}
