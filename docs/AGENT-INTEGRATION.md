# Agent 接入：豆包工作 / DeepSeek Harness / MCP

蘑菇鸭通过 **MCP（Model Context Protocol）** 向 AI Agent 开放能力，并附带 DeepSeek Harness 本地 bundle、发现清单与技能说明。接入后，Agent 可以：

- 找到/启动蘑菇鸭（Web UI）并查看状态、项目、插件、安装进度；
- 按用户要求**在蘑菇鸭里制作/修改图片**（调用真实的本地 ComfyUI 插件，结果保存为蘑菇鸭项目）；
- **制作/修改插件**（脚手架 → 写 `plugin.json` / 工作流 / `index.mjs` → 校验），并在用户确认后下载安装模型/自定义节点；
- 在安装前检查本机显卡与量化版本是否匹配；不匹配时提示用户，不擅自下载。

> 实现位置：`server/agent/**`（MCP 核心与工具）、`scripts/moguya-mcp*.mjs`（HTTP/stdio 入口）、`agent/moguya-agent.json`（发现清单）、`integrations/dsh/moguya/`（DSH bundle）、`server/hardware.mjs` + `server/pluginHardware.mjs`（显卡/量化匹配）。

---

## 1. 找到并启动蘑菇鸭

- 仓库：<https://github.com/adisonshadow/moguya>（本机工作区：`D:\DEV\moguya`）
- 机器可读发现：
  - 仓库根 [`llms.txt`](../llms.txt)、[`agent/moguya-agent.json`](../agent/moguya-agent.json)
  - 网关运行时：`GET http://127.0.0.1:4399/.well-known/moguya-agent.json`、`GET http://127.0.0.1:4399/health`
- 安装（Node.js ≥ 22，推荐 24；pnpm）：

```bash
git clone https://github.com/adisonshadow/moguya.git && cd moguya
pnpm install
pnpm build:web
pnpm moguya:mcp        # 启动 MCP HTTP 网关（4399），默认同时拉起 Web UI（4173）
```

`pnpm moguya:mcp` 行为：

- 默认绑定 `127.0.0.1:4399`，端点 `POST http://127.0.0.1:4399/mcp`（Streamable HTTP）。
- 同端口还有旧版 SSE：`GET /sse` 返回 `endpoint` 事件指向 `/messages?sessionId=…`，`POST` 该地址发送 JSON-RPC，响应经 SSE `message` 事件返回；`/health` 与 `/.well-known/moguya-agent.json` 无需 initialize 即可访问（设置 `MOGUYA_AGENT_TOKEN` 时这些路由也需 Bearer token）。
- 若 `http://127.0.0.1:4173/api/health` 已有蘑菇鸭在运行，则复用；否则尝试启动 Web UI（需要 `dist-web/`，`pnpm build:web` 生成）。设置 `MOGUYA_AGENT_NO_WEB=1` 可只启动 MCP 网关。
- 同一个进程也可被 DeepSeek Harness 通过 **stdio** 自动拉起：`pnpm moguya:mcp:stdio`（`scripts/moguya-mcp-stdio.mjs`）。stdio 模式不主动启动 Web UI，Agent 可调用 `moguya_start_web` / `moguya_open_app` 按需启动。
- 豆包/DSH 都是本机连接；默认无需 API Key。**不要**把 `4399` 暴露到公网；若必须经隧道/反向代理访问，设置 `MOGUYA_AGENT_TOKEN`（HTTP 请求需带 `Authorization: Bearer <token>`）。网关默认拒绝非回环监听，除非显式设置 `MOGUYA_AGENT_HOST` 并允许远程。

环境变量（详见 [`.env.example`](../.env.example)）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `MOGUYA_AGENT_PORT` | `4399` | HTTP 网关端口（`MOGUYA_MCP_PORT` 亦识别） |
| `MOGUYA_AGENT_HOST` | `127.0.0.1` | 监听地址；默认仅本机 |
| `MOGUYA_AGENT_ALLOW_REMOTE` | 空 | 仅当设为 `1` 时才允许 `MOGUYA_AGENT_HOST` 为非回环地址；否则网关拒绝启动 |
| `MOGUYA_AGENT_TOKEN` | 空 | 可选 Bearer token；设置后 HTTP 请求必须携带 |
| `MOGUYA_AGENT_NO_WEB` | 空 | 设为 `1` 时网关不自动拉起 Web UI |
| `MOGUYA_WEB_URL` | `http://127.0.0.1:4173` | 网关检测/打开的 Web UI 地址 |
| `MOGUYA_HARDWARE_MOCK` | 空 | 测试/演示用显卡 JSON（见下文） |
| `MOGUYA_HARDWARE_DISABLE` | 空 | 设为 `1` 禁用显卡探测（状态 `unknown`，不触发显存拦截） |

---

## 2. 连接豆包工作（Doubao Work）

豆包工作支持为本机 HTTP 地址添加「自定义连接器」。步骤（菜单名称可能随豆包版本略有差异）：

1. 在蘑菇鸭目录运行 `pnpm moguya:mcp`，确认终端输出 `http://127.0.0.1:4399/mcp` 与 Web UI 地址；保持终端开启。
2. 打开豆包工作 → **技能 · 连接器 · 伙伴** → **新建** → **新建自定义连接器**。
3. 名称填「蘑菇鸭」；连接地址填 **`http://127.0.0.1:4399/mcp`**；传输类型优先选 **Streamable HTTP**（若界面只有“HTTP 地址”，直接填该地址即可）。若界面仅支持旧版 SSE，可改用 `http://127.0.0.1:4399/sse`（网关同时提供 `GET /sse` → `POST /messages?sessionId=…`）。保存/启用。
4. 在对话里说：「调用 `moguya_status` 看看蘑菇鸭状态」或「用蘑菇鸭给这张图去反光」；豆包会列出/调用 `moguya_*` 工具（原始工具名）。
5. Web UI 在 <http://127.0.0.1:4173/>；Agent 也可以用 `moguya_open_app({projectId})` 返回深链 `http://127.0.0.1:4173/#/image-editor?project=<id>`。

> 豆包只接受 HTTP 地址、不能直接运行本地命令；因此必须先启动 `pnpm moguya:mcp`（或 `pnpm start:web`，见下）。如果豆包运行在云端且无法访问本机回环地址，需要自行用可信隧道暴露并用 `MOGUYA_AGENT_TOKEN` 保护；默认不提供公网暴露。
>
> 网关同时提供 Streamable HTTP（`/mcp`）与旧版 SSE（`/sse`）；Web 服务（`pnpm dev:web` / `pnpm start:web`）也同源挂载这些端点，已运行时可直接填 `http://127.0.0.1:<web端口>/mcp`。

---

## 3. 接入 DeepSeek Harness

### 3.1 已安装的 bundle（推荐）

本机桌面 profile 已安装 `integrations/dsh/moguya`（包名 `@local/moguya`，bundle 名「Moguya image editor」）：

- 在 DSH **Plugins** 中可见；**新开会话**后生效。
- 自动插入 `@deepseek-ai/dsh-mcp-client`（`serverName: moguya`，**stdio** 传输，自动运行 `node scripts/moguya-mcp-stdio.mjs`，不需要手动守护进程）。
- 注册 `moguya` skill：Agent 可据此发现工具、按硬件匹配规则操作、制作插件。
- 工具名：`mcp__moguya__moguya_status`、`mcp__moguya__moguya_create_image`、`mcp__moguya__moguya_edit_image` 等（原始名加 `mcp__moguya__` 前缀）。

若在新会话里看不到 `mcp__moguya__*` 工具：检查 Plugins 中该 bundle 是否启用；或运行 `pnpm moguya:mcp:stdio` 自检；重装可执行：

```powershell
# 在 DSH 中通过插件管理安装工作区目录；或命令行：
dsh plugin install D:\DEV\moguya\integrations\dsh\moguya   # 如当前 DSH CLI 支持
```

bundle 说明见 [`integrations/dsh/moguya/README.md`](../integrations/dsh/moguya/README.md)。

### 3.2 其他 DSH 实例（手写 MCP 配置）

在任意 DSH profile 的 `cordis.patch.yml` 中加一条（HTTP 方式，需要先运行 `pnpm moguya:mcp`）：

```yaml
- insert:
    - id: moguya-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: moguya
        transport: streamable-http
        url: http://127.0.0.1:4399/mcp
        failOnStartupError: false
        toolCallTimeoutMs: 1900000
```

或使用 stdio（无需守护进程，把路径换成本机仓库路径）：

```yaml
- insert:
    - id: moguya-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: moguya
        transport: stdio
        command: C:/Program Files/nodejs/node.exe
        args: ['D:/DEV/moguya/scripts/moguya-mcp-stdio.mjs']
        cwd: D:/DEV/moguya
        toolCallTimeoutMs: 1900000
```

---

## 4. MCP 工具

工具列表以 `tools/list` 为准；原始名（豆包）与 DSH 名（加 `mcp__moguya__` 前缀）一致。所有工具都带清晰的中文描述与参数 schema。

| 工具 | 作用 | 关键参数 |
| --- | --- | --- |
| `moguya_status` | 应用/数据/插件/显卡概览、Web URL、下一步 | — |
| `moguya_hardware` | 本机显卡快照 + 8 个插件显存/量化匹配 | `refresh?` |
| `moguya_list_plugins` | 插件、启用/安装/显存匹配、缺失字节 | — |
| `moguya_get_plugin` | 插件详情：默认值、硬件需求、安装计划、工作流摘要 | `pluginId` |
| `moguya_install_plugin` | 启动模型/自定义节点/工作流安装（缺显存需确认） | `pluginId`, `acknowledgeHardwareWarning?` |
| `moguya_plugin_install_status` | 安装任务进度/状态 | `pluginId` |
| `moguya_plugin_scaffold` | 新建插件脚手架（`plugin.json` + `index.mjs` + 工作流 + README） | `id`, `name`, `description`, `tags?`, `hardware?`, `workflow?` … |
| `moguya_plugin_write_file` | 写入插件目录内文件（白名单扩展名，拒绝越界） | `pluginId`, `path`, `content` |
| `moguya_plugin_validate` | 校验插件是否可被发现、JSON/工作流/入口、硬件匹配 | `pluginId` |
| `moguya_list_projects` | 列出蘑菇鸭项目 | — |
| `moguya_get_project` | 项目文档摘要/对象列表；可返回指定图片 | `projectId`, `objectId?`, `includeImage?` |
| `moguya_import_image` | 把本地图片/Data URL 导入为新项目（或追加图层） | `imagePath?`, `imageDataUrl?`, `projectName?`, `projectId?` |
| `moguya_create_image` | 文生图（默认 `qwen-image-2.1-text-to-image`）并保存项目 | `prompt`, `pluginId?`, `width?`, `height?`, `aspectRatio?`, `resolution?`, `projectName?` |
| `moguya_edit_image` | 用插件修复/编辑图片并保存为项目 / 更新图层 | `pluginId`, `prompt?`, `projectId?`/`imagePath?`, `objectId?`, `maskPath?`, `mode?`, `options?` |
| `moguya_start_web` | 确认/启动 Web UI | `port?` |
| `moguya_open_app` | 返回项目深链，可选打开默认浏览器 | `projectId?`, `open?` |

说明：

- **`moguya_edit_image`**：`mode` 可选 `replace`（替换目标图层，默认，需 `projectId`）、`new-layer`（保留原图层，新增结果图层）、`new-project`（结果保存为新项目，适合直接传 `imagePath`）。遮罩为**黑底白笔触** PNG；Qwen 物体移除与 SD 1.5 / FLUX 中白色 = 需要重绘/移除，而**抠图 `qwen-image-2.1-matting` 中白色 = 要保留的主体**（宿主把遮罩画成主体外缘红色轮廓，提示词改为只保留红框内主体；不传遮罩则自动移除背景）。Qwen 物体移除插件可无遮罩按提示词工作，SD 1.5 / FLUX 必须提供遮罩；抠图可不传遮罩自动抠图，也可传主体遮罩引导。抠图结果是带真实 alpha 的透明 PNG（需较新 ComfyUI 的 `SaveImageAdvanced` 与 Qwen-Image 2.1 RGBA VAE）。插件 `prompt` 缺省时使用插件默认提示词。
- **`moguya_create_image`**：默认分辨率 1024×1024；也可传 `resolution`（`1K/2K/3K`）与 `aspectRatio`（`1:1/16:9/9:16/4:3/3:4/3:2/2:3`）或显式 `width/height`。需要 `qwen-image-2.1-text-to-image`（或指定其他文生图插件）已安装；本地 ComfyUI 已启动。
- **`moguya_import_image`**：`imagePath` 为运行网关的用户可读本地路径（PNG/JPEG/WebP/GIF）；也支持 `imageDataUrl` / `imageBase64`。导入后项目会生成封面并可在 Web UI 打开。
- 图片类工具默认在结果中返回 MCP `image` 内容块（base64）；可传 `includeImage:false` 只要文本/结构化结果。项目结果也会落盘到 `.moguya-data/projects/<id>/assets/` 并生成 `cover.png`。
- 返回里通常包含 `structuredContent`（`projectId`、`objectId`、`openUrl` 等）与简短中文文本。失败时 `isError:true`，不会假装成功。

---

## 5. 制作 / 修改插件（Agent 工作流）

插件契约见 [`plugins/README.md`](../plugins/README.md)。推荐流程：

1. 读取 `plugins/README.md` 与一个现有插件的 `plugin.json` / `index.mjs` / 工作流（例如 `plugins/qwen-image-2.1-prompt-edit/`、`plugins/realrestorer/`）。
2. 调用 `moguya_plugin_scaffold({ id, name, description, tags, hardware, workflow? })` 创建目录与合法骨架（已含 `plugin.json`、`index.mjs`、`workflows/<id>.api.json`、`README.md`）。`id` 必须匹配 `^[a-z0-9][a-z0-9.-]{0,63}$`，目录已存在时拒绝（不会覆盖内置插件）。
3. 用 `moguya_plugin_write_file` 写入真正的工作流/入口/文档；它只允许写 `plugins/<id>/` 内的 `.json/.mjs/.js/.md/.txt/.yaml/.yml/.svg`，拒绝 `..`、绝对路径与 symlink 越界；JSON 先解析再写入。可多次覆盖修改。
4. `moguya_plugin_validate({ pluginId })` 确认 `listPlugins` 能发现该插件、`plugin.json`/工作流可解析、入口存在，并查看 `hardwareFit`。
5. 若插件需要模型/自定义节点：在 `plugin.json` 的 `install` 中声明 `models[]`（`path/url/sizeBytes/sha256`）、`customNodes[]`、`workflow` 与 `hardware` 量化/显存需求。安装前先调用 `moguya_install_plugin({ pluginId })` 查看检查结果；**先向用户说明下载体积、许可与显存匹配**，用户确认后再调用（显存不足时传 `acknowledgeHardwareWarning:true`）。用 `moguya_plugin_install_status` 轮询直到 done。
6. 用 `moguya_edit_image({ pluginId, imagePath | projectId, prompt, ... })` 验证插件可真实运行（需本地 ComfyUI 已启动）。生成结果由插件 `execute(ctx)` 返回 `{ image: 'data:image/...' }`。
7. 需要保留真实模型/权重校验：不得编造 `sizeBytes`/`sha256`；模型必须来自可分发源并在 `source.license` 与 `install.notes` 写明许可（如仅限研究/非商业）。不允许插件直接 `fetch`/读文件/起进程，只调用注入的 `provider`。

注意：`moguya_plugin_scaffold` 生成的是 **local-comfyui** 骨架（含一个可运行的 `LoadImage → SaveImage` 透传工作流与 `install.workflow`）；它主要用于起步，实际能力需由工作流与 `index.mjs` 实现。运行需要本地 ComfyUI 且（若声明了安装计划）工作流/模型已安装到安装目录；也可在脚手架时传 `workflow` 替换默认透传工作流。

---

## 6. 本地显卡检测与量化匹配

- **启动时检查**：Web 服务启动（`server/index.mjs`）、Vite 开发插件启动、Electron 启动都会调用 `server/hardware.mjs` 并打印显卡摘要；「配置 → 本地 ComfyUI」提供「本地显卡」面板（型号、显存、驱动、逐插件匹配、刷新）。按用户要求，**项目列表/首页不显示显卡状态条**；检测结果用于插件列表/详情徽标与安装前确认。
- **探测顺序**：`nvidia-smi`（精确总/空闲显存、驱动）→ Windows PowerShell `Win32_VideoController` 回退（仅显卡名；显存未知）→ macOS `system_profiler` → 未检测到。`nvidia-smi` 不可用时显存为未知，不会误判为满足要求。
- **每个插件声明固定量化/精度版本**（`plugin.json` 顶层 `hardware`）：

| 插件 | quantization | 最低显存 | 推荐显存 | 本机 8 GB 判定 |
| --- | --- | --- | --- | --- |
| 物体移除 / 提示词修图 / 扩图 / 文生图 Qwen-Image 2.1 | `int8` | 12 GB | 16 GB | insufficient（不匹配） |
| 抠图 Qwen-Image 2.1 | `int8` | 12 GB | 16 GB | insufficient（不匹配；25 步官方背景移除路径） |
| 局部重绘 SD 1.5 | `fp16` | 4 GB | 6 GB | recommended（匹配） |
| 局部重绘 FLUX.1 Fill Dev | `mixed`（bf16 主模型 + FP8 T5） | 16 GB | 24 GB | insufficient（不匹配） |
| 真实照片修复 RealRestorer | `bf16` | 24 GB | 40 GB | insufficient（不匹配；官方未分发更低量化版本） |

- **匹配等级**（`server/pluginHardware.mjs`）：
  - `recommended`：显存 ≥ 推荐值，匹配；
  - `tight`：最低值 ≤ 显存 < 推荐值，可运行但可能 offload/降分辨率/更慢；
  - `insufficient`：显存 < 最低值，当前没有匹配的量化版本；
  - `unknown`：未声明显存需求 / 未检测到显卡或显存。
- **下载安装前提示**：
  - UI：插件管理/详情显示匹配徽标；安装确认弹窗显示硬件警告；`insufficient` 时必须勾选「我已了解本机显存不足…仍要下载安装」，否则「确认下载并安装」禁用；`tight`/`unknown` 给出提示但不强制勾选。`PluginInstallPanel` 顶部也会显示匹配提示。
  - HTTP：`POST /api/plugins/:id/install` 接受 `{ acknowledgeHardwareWarning: true }`；`insufficient` 且未确认时返回 `{ ok:false, code:'hardware_mismatch', error, hardware: <fit> }`，不创建任务。
  - MCP：`moguya_install_plugin` 同样先判定；`insufficient` 需 `acknowledgeHardwareWarning:true`，否则返回 `isError` + `code:'hardware_mismatch'`。
  - 直接调用 `startPluginInstall` 的低层单元测试若不传 `hardware` 快照则跳过该门槛（老测试兼容）；HTTP/MCP/UI 均会传。
- **测试/覆盖**：`MOGUYA_HARDWARE_MOCK='[{"name":"Mock RTX 4090","vramTotalMb":49152,"vramFreeMb":40000}]'` 可模拟高显存；`MOGUYA_HARDWARE_DISABLE=1` 返回 `unknown`。`pnpm test` 有 `tests/hardware.test.mjs` 覆盖解析、匹配、门槛、HTTP/MCP；E2E 在本机 8 GB 环境验证确认框禁用/勾选流程。
- 说明：`minVramGb` / `recommendedVramGb` 是依据模型体积、官方说明与常见运行经验的**指导值**，不是硬件基准；不同 ComfyUI 版本、offload 策略、分辨率与步骤都会影响实际占用。`quantization` 为当前插件实际下载的精度；如果未来提供多量化变体，应由 manifest 声明并由安装器选择匹配项（当前每个插件仅一种已校验版本）。

---

## 7. 典型对话示例

**生成图片（文生图）**

> 用户：用蘑菇鸭画一张 16:9 的雪山日出，1024 宽，保存为新项目。
> Agent：`moguya_status` → `moguya_list_plugins`（确认 `qwen-image-2.1-text-to-image` 已安装）→ `moguya_create_image({ prompt: '...', aspectRatio: '16:9', resolution: '1K', projectName: '雪山日出' })` → 返回 `projectId` / `openUrl` / 图片内容。

**修改已有图片（写实修复）**

> 用户：把 `D:\photos\old.jpg` 去反光，保留人物。
> Agent：`moguya_hardware`（本机 8 GB，RealRestorer 为 `insufficient`）→ 如实告知用户「RealRestorer 最低 24 GB，当前 8 GB 无法匹配，且官方无更低量化版本」；如用户仍要求尝试/已有安装，可用已安装的插件调用 `moguya_edit_image({ imagePath: 'D:\\photos\\old.jpg', pluginId: 'realrestorer', prompt: 'Please remove the reflection from the image.', projectName: '老照片去反光' })`。若插件未安装，不要擅自下载 42 GB；先征求确认。

**局部去水印（Qwen 物体移除）**

> `moguya_edit_image({ projectId, pluginId: 'qwen-image-2.1-remove-object', prompt: 'Remove the watermark at the bottom right.', mode: 'replace' })`；精确遮罩可传 `maskPath`（黑底，白色要移除区域）。

**透明背景抠图（Qwen-Image 2.1 原生 RGBA）**

> 自动：`moguya_edit_image({ imagePath: 'D:\\photos\\product.jpg', pluginId: 'qwen-image-2.1-matting', projectName: '商品抠图' })` → 返回/保存带真实 alpha 的透明 PNG（不传遮罩即自动移除背景；默认 25 步官方路径，约 20 分钟超时，需 ≥12 GB 显存与较新 ComfyUI）。
> 涂抹主体：按原图尺寸生成黑底白遮罩（**白色覆盖整个主体**），传 `maskPath`；宿主会把遮罩画成主体外缘红轮廓并追加只保留红框内主体、移除背景与红框的提示词。例：`moguya_edit_image({ imagePath: 'D:\\photos\\group.jpg', pluginId: 'qwen-image-2.1-matting', maskPath: 'D:\\masks\\subject.png', prompt: 'Remove the background, and output a PNG image', projectName: '主体抠图' })`。MCP 里 `maskPath` 的白色代表**保留**，与物体移除/SD/FLUX 的白色=移除相反，务必在回复中说明。

**制作插件**

> `moguya_plugin_scaffold({ id: 'my-restorer', name: '我的修复', description: '...', tags: ['去模糊'], hardware: { quantization: 'int8', minVramGb: 8, recommendedVramGb: 12 } })` → `moguya_plugin_write_file` 写入真实工作流与 `index.mjs` → `moguya_plugin_validate` → 与用户确认后 `moguya_install_plugin` → `moguya_edit_image({ pluginId:'my-restorer', imagePath, prompt })` 验证。

---

## 8. 安全与限制

- 网关默认只监听 `127.0.0.1`；MCP 工具可修改本地项目、`plugins/` 与触发下载。不要把端口暴露到不可信网络；非回环绑定需显式允许并配置 `MOGUYA_AGENT_TOKEN`。
- 插件是由宿主以本地 Node ESM 加载的代码（与主程序同权限）。只安装/运行可信来源的插件；Agent 生成/修改的插件代码在运行前应审查。
- `moguya_plugin_write_file` 仅能写 `plugins/<id>/` 内的文本/JSON 等白名单文件；不提供任意文件删除、进程执行或远程抓图。
- 本地 ComfyUI、模型/工作流安装目录由用户在「配置 → 本地 ComfyUI」填写；安装器只写该目录内声明路径。模型下载需用户确认（体积、许可、显存匹配）。
- 当前本地项目的生成/编辑依赖已安装插件与运行中的本地 ComfyUI；没有可用后端时工具返回可读错误而非伪造结果。
- 许可：RealRestorer 模型与基准仅限非商业学术研究；FLUX.1 Fill Dev 为非商业许可；其余见各插件 README。

---

## 9. 验证 / 测试

```bash
pnpm typecheck
pnpm test                 # 单元/集成（硬件、MCP 网关、插件、安装、项目）
pnpm test:e2e             # 真实浏览器（首页无显卡条、配置中心显卡面板、安装显存确认、插件/项目流程）
# 手工验证 MCP（网关运行中）：
curl http://127.0.0.1:4399/health
curl http://127.0.0.1:4399/.well-known/moguya-agent.json
```

- MCP 协议：`POST /mcp`（JSON-RPC 2.0，`initialize` / `tools/list` / `tools/call`）；`notifications/initialized` 返回 HTTP 202。
- 发现：`GET /health`、`GET /.well-known/moguya-agent.json`；Web 服务 `/api/agent/discovery`（若挂载）见 README API 表。
- 测试全部本地 mock、零外网；不会下载真实模型（除了手动安装）。
