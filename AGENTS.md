# AGENTS.md · 蘑菇鸭（Moguya）图片编辑器

本文件面向在本仓库工作或通过 Agent 接入蘑菇鸭的 AI 代理（DeepSeek Harness、豆包工作等）。

## 软件是什么

蘑菇鸭是一个**本地优先**的图片编辑器（Electron 桌面端 + 不依赖 Electron 的本地 Web 模式）。图像 AI 能力来自 `plugins/` 中的定向插件，插件只通过 **ComfyUI HTTP API** 或 **OpenAI 兼容大模型 API** 执行；不在应用进程内做本地推理。

- 当前内置 8 个本地 ComfyUI 插件：物体移除 Qwen-Image、局部重绘 SD 1.5、局部重绘 FLUX.1、提示词修图 Qwen-Image、扩图 Qwen-Image、文生图 Qwen-Image、真实照片修复 RealRestorer、抠图 Qwen-Image（`qwen-image-2.1-matting`，Qwen-Image 2.1 原生 RGBA：不涂抹自动抠图；涂抹整个主体后由宿主画红轮廓只保留主体；输出带 alpha 的透明 PNG，轻量复用 Qwen 共享模型，无需额外分割模型）。
- 入口按插件名展示；`去水印`、`去模糊`、`去反光`、`老照片修复`、`降噪` 等是插件 tag，不是分组下拉。
- 项目数据在 `.moguya-data/`，插件在 `plugins/`，运行期不修改 `node_modules/`。
- 详细说明先读 [README.md](./README.md)、[plugins/README.md](./plugins/README.md) 与 [docs/AGENT-INTEGRATION.md](./docs/AGENT-INTEGRATION.md)。

## 常用命令

```bash
pnpm install            # Node.js ≥ 22（建议 24）
pnpm dev:web            # 本地 Web 开发（Vite + API，5174）
pnpm build:web          # 构建 dist-web/
pnpm start:web          # 本地 Web 生产服务（4173）
pnpm moguya:mcp         # MCP HTTP 网关（4399；默认同时拉起 Web UI）
pnpm moguya:mcp:stdio   # MCP stdio（供 DeepSeek Harness 自动拉起）
pnpm typecheck          # tsc --noEmit
pnpm test               # node:test，全 mock、零外网
pnpm test:e2e           # 构建 Web + 真实浏览器端到端
```

## Agent 如何“找到”并操作蘑菇鸭

- **DeepSeek Harness**：安装本仓库的 `integrations/dsh/moguya` 本地 bundle（已为当前桌面 profile 安装则出现在 Plugins，并注册 `moguya` skill）。它用 stdio 自动启动 MCP 网关，工具名形如 `mcp__moguya__moguya_edit_image`。新会话中可用。
- **豆包工作 / 其他 MCP 客户端**：先运行 `pnpm moguya:mcp`，把 **Streamable HTTP** 端点 `http://127.0.0.1:4399/mcp` 添加为自定义连接器；发现文件在 `http://127.0.0.1:4399/.well-known/moguya-agent.json` 与仓库根 `agent/moguya-agent.json`。旧版 SSE 客户端可用 `http://127.0.0.1:4399/sse`。Web 服务（`dev:web` / `start:web`）也同源挂载 `/mcp`、`/sse`、`/health`、`/.well-known/moguya-agent.json` 与 `GET /api/agent/discovery`。
- **机器可读发现**：仓库根 [llms.txt](./llms.txt)、[agent/moguya-agent.json](./agent/moguya-agent.json)；Web 服务也提供 `GET /api/agent/discovery`（已挂载，随当前 origin 返回 `/mcp` 地址）。
- **常见操作**（MCP 原始工具名，DSH 加 `mcp__moguya__` 前缀）：
  - `moguya_status` / `moguya_hardware` / `moguya_list_plugins` / `moguya_list_projects`
  - 生成：`moguya_create_image`（默认文生图 Qwen-Image）
  - 修改：`moguya_edit_image`（按 `pluginId` 调用；支持 `imagePath` 或 `projectId`；`mode: replace|new-layer|new-project`）
  - 导入：`moguya_import_image`；查看/打开：`moguya_get_project` / `moguya_open_app`
  - 插件制作：`moguya_plugin_scaffold` → `moguya_plugin_write_file` → `moguya_plugin_validate`；安装：`moguya_install_plugin` + `moguya_plugin_install_status`
  - 豆包 / 无 UI 时也可用 `moguya_start_web` 拉起 Web UI。
- **硬件前置**：启动时探测本地显卡（`server/hardware.mjs`）。每个插件在 `plugin.json` 的 `hardware` 中声明量化版本与 `minVramGb` / `recommendedVramGb`。若本机显存低于最低要求（本机 8 GB 时 Qwen/FLUX/RealRestorer 均不匹配），安装前必须提示用户；`moguya_install_plugin` 需要用户确认后传 `acknowledgeHardwareWarning: true`，UI 需勾选确认框。**不要自动替用户确认显存不足，也不要未经同意下载多 GB 模型。**
- **Agent 网关安全**：默认绑定 `127.0.0.1:4399`；非回环绑定需 `MOGUYA_AGENT_HOST` + `MOGUYA_AGENT_ALLOW_REMOTE=1`；设置 `MOGUYA_AGENT_TOKEN` 后所有 MCP HTTP 路由（含 `/health`、发现清单）需 `Authorization: Bearer <token>`。`/api/*` 与 Web UI 不受该 token 保护。不要无保护暴露到公网。
- 本地 ComfyUI 必须已启动且插件模型/自定义节点已安装；图片生成可能几分钟，默认超时较长。

## 代码结构

```text
plugins/<id>/          # plugin.json + index.mjs + workflows/*.api.json（+ README）
server/
  hardware.mjs         # nvidia-smi/系统回退探测；启动检查与快照
  pluginHardware.mjs   # manifest.hardware 与显存/量化匹配（recommended/tight/insufficient/unknown）
  pluginHost.mjs       # 插件校验、发现、运行、安装门槛
  pluginInstaller.mjs  # 下载/校验/工作流复制/自定义节点文件
  httpApi.mjs          # 本地 Web API（/api/*）
  webRuntime.mjs       # 设置与项目持久化（.moguya-data）
  agent/               # MCP 网关核心、HTTP/stdio 传输、工具实现（独立进程）
  index.mjs            # Web 服务入口（挂 /api、静态资源、/mcp）
  vitePlugin.mjs       # 开发模式挂载 API / MCP
scripts/moguya-mcp.mjs       # MCP HTTP 网关（4399）+ 可选 Web UI
scripts/moguya-mcp-stdio.mjs # MCP stdio（DSH 使用）
integrations/dsh/moguya/     # DSH bundle（MCP client 配置 + moguya skill + icon/locale）
agent/moguya-agent.json      # Agent 发现清单
src/
  pages/ProjectList.tsx      # 项目列表：顶栏「新建 / 打开图片 / 插件管理 / 配置」（无刷新；新建与打开图片同为主按钮）；卡片见 ProjectCard.tsx
  components/ProjectCard.tsx # 封面卡片：静止仅封面、悬停/聚焦渐显标题/尺寸日期 + More 菜单（重命名/删除）；触屏常显；无旧底部操作栏
  components/settings/       # 配置中心：本地 ComfyUI、显卡面板、插件管理/安装
  components/plugins/        # 画布右侧栏插件面板 + 安装弹窗
  components/imageEditor/    # 画布、图层、深链（#/image-editor?project=）
electron/                    # Electron 主进程/preload（与 Web 共用 server 模块）
tests/                       # node:test：插件、安装、硬件、Agent 网关、MCP、E2E
```

## 修改约束 / 注意

- 插件不要使用 `fetch`/`fs`/子进程；只调用宿主注入的 provider。新增模型/工作流优先新增 `plugins/<id>/`，别写专用推理代码。
- 新插件固定一种 `type`（`llm` / `comfyui` / `local-comfyui`）；`providers` 必须匹配。`plugins/README.md` 是契约来源。
- `local-comfyui` 安装计划可含 `models[]`、`customNodes[]`、`workflow`；所有目标相对 `installDir` 且拒绝 `..`/绝对路径。新增资源必须有准确 `sizeBytes`/`sha256`。
- 不修改 `.moguya-data/` 中用户的真实项目/设置来做测试；测试用 `tests/helpers/mockServers.mjs` 的临时目录与 mock。E2E 的临时 plugin 副本会缩小模型/节点文件且不访问外网。
- 不提交 `.env`、`.moguya-data/`、API Key 或含密钥的配置；`agent` 网关默认只监听 `127.0.0.1`。
- 模型许可各不相同：RealRestorer 与 FLUX 等为**非商业/研究许可**；详情见各插件 README 与根 README。新增插件须在 `source`/`install.notes` 如实标注。
- 本文提到 8 GB 机器时，指本机 RTX 5060 Laptop；硬件检测结果以运行时 `GET /api/hardware` 为准。无显卡/显存未知时状态为 `unknown`，不应假装已匹配。
