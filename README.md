# 蘑菇鸭 · 图片编辑器

轻量图片编辑应用，支持 **Electron 桌面端** 与 **不依赖 Electron 的本地 Web 模式**。

图像 AI 能力采用插件化架构：`plugins/` 中的插件只能通过 **ComfyUI HTTP API** 或 **大模型 API（OpenAI 兼容）** 执行，不内置本地推理模型。

当前内置八个**定向的本地 ComfyUI 插件**：

| 插件 | 类型（固定） | 标签 | 模型 / 工作流 |
| --- | --- | --- | --- |
| **物体移除 Qwen-Image** (`qwen-image-2.1-remove-object`) | `local-comfyui`（本地 ComfyUI） | 去水印 | 基于 [PrunaAI/P-Q-Image-2.1-Remove-Object](https://huggingface.co/PrunaAI/P-Q-Image-2.1-Remove-Object) 的 Qwen-Image 2.1 物体移除 LoRA（6 步）+ 配套 ComfyUI API 工作流 |
| **局部重绘 SD 1.5** (`sd15-inpainting`) | `local-comfyui`（本地 ComfyUI） | 去水印、轻量 | 基于 [runwayml/stable-diffusion-inpainting](https://huggingface.co/runwayml/stable-diffusion-inpainting)（SD 1.5 Inpainting）单 Checkpoint + 经典局部重绘工作流；资源门槛低，适合简单水印 |
| **局部重绘 FLUX.1** (`flux1-fill-dev`) | `local-comfyui`（本地 ComfyUI） | 去水印、局部重绘、擦除 | 基于 [black-forest-labs/FLUX.1-Fill-dev](https://huggingface.co/black-forest-labs/FLUX.1-Fill-dev) 的 ComfyUI 原生 fill 工作流 + [lrzjason/ObjectRemovalFluxFill](https://huggingface.co/lrzjason/ObjectRemovalFluxFill) 物体移除 LoRA；效果强、显存/下载要求高 |
| **提示词修图 Qwen-Image** (`qwen-image-2.1-prompt-edit`) | `local-comfyui`（本地 ComfyUI） | 提示词修图、图像编辑 | Qwen-Image 2.1 + Pruna 6 步蒸馏 LoRA；自然语言指令整图编辑，**无需遮罩**；16 节点 |
| **扩图 Qwen-Image** (`qwen-image-2.1-outpaint`) | `local-comfyui`（本地 ComfyUI） | 扩图、外扩 | [PrunaAI/P-Q-Image-2.1-Outpaint](https://huggingface.co/PrunaAI/P-Q-Image-2.1-Outpaint) 的 6 步 fast LoRA + Qwen-Image 2.1 + 6 步蒸馏；17 节点；画布上橙色扩图框（拖拽/缩放/可到画布外）+ 右侧栏配置 |
| **文生图 Qwen-Image** (`qwen-image-2.1-text-to-image`) | `local-comfyui`（本地 ComfyUI） | 文生图 | Qwen-Image 2.1 文生图 + 6 步蒸馏 LoRA；14 节点 T2I；1K/2K/3K、常用比例或等于画布；**未选择图片/选择图片都在「插件」列表显示入口卡片**，点击在右侧栏进入细节 |
| **真实照片修复 RealRestorer** (`realrestorer`) | `local-comfyui`（本地 ComfyUI） | 去模糊、去反光、老照片修复、降噪 | [RealRestorer/RealRestorer](https://huggingface.co/RealRestorer/RealRestorer) 12B 真实世界图像修复模型（Step1X-Edit / Qwen2.5-VL 底座）+ 社区 [ComfyUI-RealRestorer](https://github.com/yfyang007/ComfyUI-RealRestorer) 节点；4 节点 28 步；**无需遮罩**；选中图片后右侧栏提供常用提示词（去模糊 / 去反光 / 老照片修复 / 降噪） |
| **抠图 Qwen-Image** (`qwen-image-2.1-matting`) | `local-comfyui`（本地 ComfyUI） | 抠图、透明背景、主体提取、Qwen-Image 2.1 | Qwen-Image 2.1 **原生 RGBA 透明通道**（4 通道 VAE + SaveImageAdvanced）；9 节点官方背景移除路径、25 步；**不涂抹＝自动抠图，涂抹整个主体＝红轮廓只保留主体**；结果带真实 alpha，可直接叠放 |

> 插件是具体的模型/工作流工具，而不是「去水印」这种功能名。界面按**插件名**展示入口，不再有「一个去水印功能 + 三种类型切换」的下拉。`去水印` 是插件的 tag（能力标签）。

> **本地显卡与量化匹配**：软件/Web 启动时会检测本机显卡；每个插件在 `hardware` 中声明量化/精度版本与最低/推荐显存。显存不足（没有匹配的量化版本）时会在下载安装前明确提示并要求确认（详见下文「本地显卡与量化匹配」）。
>
> **Agent 接入**：蘑菇鸭提供 MCP 服务（Streamable HTTP + stdio）、DeepSeek Harness bundle/skill 与豆包工作连接说明 —— 让豆包工作 / DeepSeek Harness 可以找到并操作本软件：查看显卡/插件/项目、生成/编辑图片、制作并安装插件。见 [`docs/AGENT-INTEGRATION.md`](./docs/AGENT-INTEGRATION.md)、[`llms.txt`](./llms.txt)。

---

## 快速开始

环境要求：Node.js ≥ 22（推荐 24）、pnpm。

```bash
pnpm install
```

> 只使用本地 Web 模式时可用 `pnpm install --ignore-scripts` 跳过 Electron 原生模块编译；`pnpm dev:web` / `pnpm web` 不依赖 Electron。

### 本地 Web 模式（无需 Electron）

```bash
# 开发（Vite + 同进程本地 API，HMR）
pnpm dev:web
# 打开 http://127.0.0.1:5174/

# 构建并启动生产式本地服务
pnpm web
# 浏览器打开 http://127.0.0.1:4173/

pnpm build:web
pnpm start:web
```

- 默认只监听 `127.0.0.1`，无登录鉴权；不要把未受保护的实例暴露到不可信网络。
- 设置、项目和封面存于 `.moguya-data/`（可用 `MOGUYA_DATA_DIR` 修改），已加入 `.gitignore`。
- 浏览器无法枚举系统字体，Web 模式使用一组常见系统字体；旧「漫剧素材库」接口为空实现；导出走浏览器下载（文件名来自导出弹窗）。
- 可用 `.env`（参考 [.env.example](./.env.example)）配置端口、数据目录，以及首次启动时的默认大模型 / 远程 ComfyUI / 本地 ComfyUI 配置。

### Electron 桌面端

```bash
pnpm dev       # 原桌面开发流程
pnpm build     # 构建并打包（electron-builder）
```

桌面端与本地 Web 模式共用 `plugins/`、`server/pluginHost.mjs`、`server/providers/*`、`server/pluginInstaller.mjs` 与设置结构；Electron 通过 preload IPC 调用同一套插件运行时与安装器。打包配置会把 `plugins/` 复制到 `resources/plugins`。`MOGUYA_DATA_DIR` 同样可覆盖 Electron 的 userData 目录。

---

## 配置中心（三个分区）

顶栏「配置」打开设置中心：

### 1. 通用配置

- **应用信息**：版本号（`__APP_VERSION__`，当前 0.2.0）、运行模式（Web 本地 / Electron）。
- **大模型 API**：OpenAI 兼容的图像编辑服务（名称、API 地址、API Key、模型名、协议、能力 tag、本地服务开关）。供 `llm` 类型插件选择（通用能力保留，当前内置插件不使用）。
  - `openai-images`（默认）：`POST {base}/v1/images/edits`（multipart）。
  - `openai-chat`：`POST /v1/chat/completions`（多模态输入，从响应中提取图片）。
  - 能力 tag：`remove_watermark` / `image_edit` / `matting` / `draw` 等。
- **ComfyUI 连接（远程 / 其他）**：供 `comfyui` 类型插件使用的远程/局域网/Comfy Cloud 等 ComfyUI HTTP API；可填写地址、API Key、默认 Checkpoint，并可测试连接。当前八个内置插件都是本地类型，不使用此项。
- 配置/密钥仅保存在本机数据目录。大模型「测试配置」只检查字段完整、不发起计费请求；ComfyUI「测试连接」会真实访问 `/system_stats`。**测试使用当前表单草稿（未保存也可测试）**；插件执行与安装使用已保存配置，修改后请先保存。

### 2. 本地 ComfyUI

- 单实例本机 ComfyUI 配置：启用开关、地址（默认 `http://127.0.0.1:8188`）、API Key（可空）、默认 Checkpoint（可空）、**ComfyUI 安装目录**（例如 `C:\ComfyUI`）。
- **安装目录**是本地 ComfyUI 插件检查与安装模型/工作流/自定义节点的根目录；插件安装器只写入该目录下的 `models/`、`custom_nodes/` 与 `user/default/workflows/`。
- **本地显卡**：启动时自动探测（`nvidia-smi` 优先；Windows 回退设备信息；macOS `system_profiler`），页面显示 GPU 型号/显存/驱动与逐插件匹配；在「配置 → 本地 ComfyUI → 本地显卡」可查看详情与刷新。显存不足或无匹配量化版本时，下载安装前会弹出警告并要求确认（见「本地显卡与量化匹配」）。
- **安装目录即时检查**：输入后自动校验（防抖 350ms）是否为 ComfyUI 目录（存在 `models/` 且含 `main.py` / `nodes.py` / `comfy/` 之一）；有效时在输入框右侧显示**绿色勾**，无效时显示琥珀色提示与原因（目录不存在/相对路径/缺少 ComfyUI 标志）。校验只读目录，不创建、不修改。Web 模式受浏览器限制不显示目录浏览按钮（手动粘贴绝对路径）；Electron 下输入框右侧有文件夹按钮，可通过系统目录选择框浏览填入。接口：`POST /api/local-comfyui/check-install-dir`，Electron IPC `app:local-comfyui:checkInstallDir`。
- 标题下方状态：`已启用/未启用` + `连接正常/连接失败`；测试结果（成功/失败）紧跟标题，通过但未启用时可直接点「启用本地 ComfyUI」。
- 本应用**不下载模型、不安装或启动 ComfyUI**（模型下载由插件安装检查在用户确认后执行）；请先自行准备并启动本地 ComfyUI。

### 3. 插件配置

- 插件列表：按类型筛选（只显示实际存在的类型；当前为「全部 8」「本地 ComfyUI 8」）；每个插件固定一种类型。当前有「物体移除 Qwen-Image」（去水印）、「局部重绘 SD 1.5」（去水印、轻量）、「局部重绘 FLUX.1」（去水印、局部重绘、擦除）、「提示词修图 Qwen-Image」（提示词修图、图像编辑）、「扩图 Qwen-Image」（扩图、外扩）、「文生图 Qwen-Image」（文生图）、「真实照片修复 RealRestorer」（去模糊、去反光、老照片修复、降噪）、「抠图 Qwen-Image」（抠图、透明背景、主体提取）。
- 每张插件卡片展示：名称/版本、类型 tag、能力（去水印）、**与宿主版本兼容范围**、**安装/就绪状态**、**启用开关或安装按钮**、后端摘要、模型文件摘要、详细配置入口。列表顶部的类型/保存说明副标题与「插件从 plugins/ 自动发现」提示条不再显示。
- **未安装插件的入口**：列表中不显示启用开关，改为显示「**安装**」按钮；点击后打开该插件详细配置，并自动滚动到「插件安装检查」（自动检测缺失项），可继续确认下载安装。详情页头部同样暂不显示启用开关（显示「安装完成后可启用」）；安装完成且列表刷新后，列表与详情自动恢复「启用」开关。
- 状态优先级：`版本不兼容 > 已禁用 > 待安装/未配置 > 已就绪`；模型/工作流缺失时显示「待安装」。
- **启用/禁用**：修改写入 `pluginSettings[id].enabled`，点击底部保存后生效；禁用插件不会出现在执行入口，宿主也会拒绝运行。
- **版本兼容**：由 `manifest.engines` 与宿主版本计算；不兼容插件仍列在列表中并展示原因，但不能启用或运行。当前八个插件都声明 `>=0.1.0 <0.3.0`、`pluginApi: 1`（宿主从 0.1.3 升至 0.2.0，插件 API 未变，插件兼容范围同步放宽到 0.2.x；MCP 插件脚手架也生成 `<0.3.0` 范围）。
- **详细配置**：
  - 版本兼容性（当前宿主/支持范围/插件 API）；
  - **安装信息**：模型文件（名称、大小、放置位置、说明）、安装方式、说明、当前就绪摘要；
  - **插件安装检查**：检查模型与工作流是否齐全 → 缺少则确认下载 → 下载/校验/复制并显示进度（详见下文）；
  - **配置**：Qwen 物体移除插件为提示词、画笔默认大小（6 步固定，不显示高级参数）；SD 1.5 插件为提示词、负向提示词、Steps/CFG/Denoise、画笔默认大小（Checkpoint 固定，不显示 Checkpoint 覆盖）；FLUX 插件为提示词、画笔默认大小（官方 fill 参数固定，不显示高级参数）；提示词修图插件为提示词（无遮罩、6 步固定）；扩图插件通过画布橙色扩图框 + 右侧栏配置使用；文生图插件点击「插件」列表入口后，在右侧栏细节中使用（提示词、1K/2K/3K、比例/等于画布）；真实照片修复 RealRestorer 为提示词 + 常用提示词（去模糊 / 去反光 / 老照片修复 / 降噪；无遮罩、28 步固定、不显示高级参数）；抠图 Qwen-Image 为提示词 + 常用提示词（自动抠图 / 保留人物 / 保留商品 / 保留宠物）+ 可选主体涂抹（官方 RGBA 路径，25 步固定、不显示高级参数）。结果一律按原图尺寸回贴（界面不再提供「将结果缩回原图尺寸」开关）。
  - **Adjust 面板**：画布调整条与右侧栏配置的说明及显示开关。

---

## 本地显卡与量化匹配

启动时（Web 服务 / Vite 开发服务 / Electron 主进程）都会探测一次本地显卡；结果缓存 60 秒，可在「配置 → 本地 ComfyUI → 本地显卡」查看/刷新，并在插件列表、详情与安装确认中使用。**项目列表/首页不显示显卡状态条**（按用户要求保持首页简洁）。

- **探测**（`server/hardware.mjs`）：优先 `nvidia-smi --query-gpu=name,memory.total,memory.free,driver_version`（精确显存/驱动）；Windows 无 `nvidia-smi` 时回退 PowerShell `Win32_VideoController`（仅显卡名、显存未知）；macOS 用 `system_profiler`；都没有则「未检测到」。不安装驱动、不启动服务，探测失败不影响启动。
- **量化/显存声明**：每个 `plugin.json` 的顶层 `hardware` 写明当前实际下载的量化/精度版本与显存需求（`quantization`、`label`、`minVramGb`、`recommendedVramGb`、`notes`）。`server/pluginHardware.mjs` 统一评估：

| 插件 | 量化/精度 | 最低显存 | 推荐显存 | 本机 8 GB（RTX 5060 Laptop） |
| --- | --- | --- | --- | --- |
| 物体移除 / 提示词修图 / 扩图 / 文生图 Qwen-Image 2.1 | `int8` | 12 GB | 16 GB | 不匹配（insufficient） |
| 抠图 Qwen-Image 2.1 | `int8` | 12 GB | 16 GB | 不匹配（insufficient） |
| 局部重绘 SD 1.5 | `fp16` | 4 GB | 6 GB | 匹配（recommended） |
| 局部重绘 FLUX.1 Fill Dev | `mixed`（bf16 主模型 + FP8 T5） | 16 GB | 24 GB | 不匹配（insufficient） |
| 真实照片修复 RealRestorer | `bf16` | 24 GB | 40 GB | 不匹配（insufficient；官方未提供更低量化权重） |

- **状态**：`recommended`（≥ 推荐显存，匹配）、`tight`（≥ 最低值但 < 推荐值，可运行但可能 offload/降分辨率/更慢）、`insufficient`（< 最低值，当前没有匹配的量化版本）、`unknown`（未声明/未检测到显存，无法确认）。`minVramGb`/`recommendedVramGb` 是依据模型体积、官方说明和常见运行经验的**指导值**，不是硬件基准；实际占用还取决于 ComfyUI 版本、offload、分辨率与步数。
- **安装前提示**（关键）：
  - 插件管理列表/详情与安装面板会显示硬件匹配徽标与原因；
  - 安装确认弹窗显示本机显卡与匹配结果：`insufficient` 时必须勾选「我已了解本机显存不足…仍要下载安装」，否则「确认下载并安装」禁用；`tight` / `unknown` 给出提示但不强制勾选；
  - HTTP `POST /api/plugins/:id/install` 支持 `{ acknowledgeHardwareWarning: true }`；`insufficient` 且未确认时返回 `{ ok:false, code:'hardware_mismatch', error, hardware }`，不创建下载任务；
  - MCP `moguya_install_plugin` 同样先判定，`insufficient` 需要用户确认后传 `acknowledgeHardwareWarning:true`，否则返回 `isError` + `code:'hardware_mismatch'`；
  - 低层 `startPluginInstall` 只有传入 `hardware` 快照时才执行该门槛（兼容旧单元测试）；HTTP/UI/MCP 都会传。
- **量化版本**：当前每个插件只声明一种已校验的量化/精度版本（如上表）。若未来提供多种量化变体，应在 manifest 中声明并由安装器按显存选择匹配项；**没有匹配项时不会静默改用不合规权重**，而是提示用户。8 GB 机器可选择 SD 1.5，或使用远端 ComfyUI / 大模型 API；RealRestorer/Qwen/FLUX 需 ≥ 表中最低显存或使用更高显存的机器。
- **测试/模拟**：`MOGUYA_HARDWARE_MOCK='[{"name":"Mock RTX 4090","vramTotalMb":24576}]'` 可模拟显卡；`MOGUYA_HARDWARE_DISABLE=1` 返回 `unknown`（不拦截）。API：`GET /api/hardware`、`POST /api/hardware/refresh`；`GET /api/plugins` 会附带每个插件的 `hardwareFit`。

---

## 插件：物体移除 Qwen-Image

来源与许可：

- 模型/LoRA：[PrunaAI/P-Q-Image-2.1-Remove-Object](https://huggingface.co/PrunaAI/P-Q-Image-2.1-Remove-Object)（ComfyUI 导出包：[PrunaAI/P-Q-Image-2.1-Remove-Object-Comfy](https://huggingface.co/PrunaAI/P-Q-Image-2.1-Remove-Object-Comfy)）
- 蒸馏 LoRA：[PrunaAI/P-Q-Image-2.1-Comfy](https://huggingface.co/PrunaAI/P-Q-Image-2.1-Comfy)
- 基础模型：[Comfy-Org/Qwen-Image-2.1](https://huggingface.co/Comfy-Org/Qwen-Image-2.1)（[Qwen/Qwen-Image-2.1](https://huggingface.co/Qwen/Qwen-Image-2.1)）
- 许可：Qwen RESEARCH LICENSE AGREEMENT（Qwen-Image-2.1 衍生作品），使用/分发前请阅读原仓库 LICENSE / NOTICE。

### 需要准备的文件（6 项，约 16.6 GiB）

| # | 文件 | 放置位置（相对 ComfyUI 安装目录） | 大小 |
| --- | --- | --- | --- |
| 1 | `qwen_image_2.1_int8_convrot.safetensors`（Qwen-Image 2.1 扩散模型 INT8） | `models/diffusion_models/` | 6.76 GiB |
| 2 | `qwen3vl_8b_int8_convrot.safetensors`（Qwen3-VL 8B 编码器 INT8） | `models/text_encoders/` | 8.71 GiB |
| 3 | `qwen_image_2.1_vae_bf16.safetensors`（VAE） | `models/vae/` | 644 MiB |
| 4 | `p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors`（Pruna 6 步蒸馏 LoRA） | `models/loras/` | 328 MiB |
| 5 | `p_q_image_2.1_remove_object_6_steps_v0.1_comfyui_bf16.safetensors`（Remove-Object LoRA） | `models/loras/` | 160 MiB |
| 6 | `qwen-image-2.1-remove-object.api.json`（配套 API 工作流） | `user/default/workflows/moguya/` | 数 KB |

- 需要较新的 ComfyUI（内置 `TextEncodeQwenImage21`、`QwenImage21Cache`、`GetImageSize`、`ManualSigmas`、`SamplerCustomAdvanced` 等）。官方工作流的 **Precise Removal Outline** 自定义节点在本插件中由宿主等价实现，**无需安装 custom_nodes 或 opencv**。
- 官方工作流中的提示词增强（Qwen3.5 9B）与 ImageCompare 已省略；只保留 6 步物体移除主链路。渲染/解码仍使用 6 步蒸馏 LoRA（强度 1.0）与 Remove-Object LoRA（强度 0.7），CFG=1、euler、官方 ManualSigmas。
- 模型文件名必须与上表一致；可自行从上面的官方仓库下载后放到对应目录，再在插件详情里点「检查安装」。

### 安装流程（检查 → 确认 → 下载 → 完成）

1. 在「配置 → 本地 ComfyUI」填写 **安装目录**（例如 `C:\ComfyUI`）并保存（启用状态与本插件安装检查独立，但插件运行需要本地 ComfyUI 已启用且地址可访问）。
2. 打开「配置 → 插件管理 → 物体移除 Qwen-Image → 详细配置」，在「插件安装检查」中查看 6 项文件状态。
3. 缺少文件时点击「下载并安装缺失文件（N 项，约 X GiB）」→ 弹出确认框，列出文件、大小、相对目标路径、安装目录、注意事项与**本机显卡/量化匹配结果**。若当前插件声明的量化版本与本机显存不匹配（`insufficient`，如 8 GB 机器安装最低 12 GB 的 Qwen-INT8、最低 16 GB 的 FLUX 或最低 24 GB 的 RealRestorer），必须勾选「我已了解本机显存不足…仍要下载安装」后「确认下载并安装」才可点击；`tight`/`unknown` 会提示但不强制勾选 → 点击「确认下载并安装」。
4. 安装器逐个下载缺失模型到临时 `*.moguya-part-*` 文件，完成后校验**字节数**与 **SHA-256**，再原子改名为正式文件；工作流从插件包复制到 `user/default/workflows/moguya/`。界面显示当前文件、总进度与字节进度。
5. 完成后安装状态变为「安装完整」，插件就绪状态刷新为「已就绪」。**安装器不会启动或重启 ComfyUI**；若 ComfyUI 已在运行，请在 ComfyUI 中刷新模型/节点缓存或重启后再执行。
6. 再次点击「检查安装」可重新核对；如果只缺个别文件，安装器会只下载缺失的项。

实现细节：

- 检查以**已保存的** `settings.localComfyui.installDir` 为准；未填/相对路径/不是已存在目录都会给出中文引导。模型按文件大小判定；下载后额外校验 SHA-256。磁盘上已有且大小正确的文件不会重复下载。
- 下载地址来自 manifest 的官方 Hugging Face URL；支持环境变量 `MOGUYA_HF_ENDPOINT` 重写 `https://huggingface.co` 到镜像（如 `https://hf-mirror.com`）；未设置时直连失败后会自动尝试 `hf-mirror.com`。
- 只允许写入 `installDir` 内的相对路径（防 `..`/绝对路径越界）；临时文件在失败时清理，已成功完成的文件保留，重试时跳过。
- 运行插件前宿主会再次检查安装完整性，缺失时拒绝并提示到详情安装（不会让 ComfyUI 报隐晦的模型缺失错误）。
- HTTP API：`GET /api/plugins/:id/install-check`、`POST /api/plugins/:id/install`、`GET /api/plugins/:id/install-status`；Electron 通过 `window.yiman.plugins.installCheck/installStart/installStatus` 走同一实现。
- 当前安装器不做断点续传（`MOGUYA_HF_ENDPOINT` 下的大文件需一次下载完成；失败后重试会重新开始该文件）。

### 使用流程（画布调整条 + 右侧栏）

1. **入口按插件名**：
   - 项目列表顶栏的「插件」导入下拉**已完全隐藏**；顶栏按钮精简并重排为 **「新建 / 打开图片 / 插件管理 / 配置」**：移除「刷新」；「新建项目」按钮文案改为「新建」；「打开图片」改为与「新建」相同的主按钮样式；「插件管理」在「打开图片」之后，「配置」移到「插件管理」后面。**「打开图片」**紧跟在「新建」之后：选择一张图片即可按图片尺寸创建项目、生成初始图层与封面并打开编辑器，效果与把图片拖进项目列表相同。
   - **项目列表封面卡片（重设计）**：静止时只显示 4:3 作品封面——不显示标题、尺寸日期，也没有底部「打开 / 重命名 / 更多」操作栏；鼠标悬停或键盘聚焦时，底部渐变遮罩上才渐显项目名与「宽 × 高 · 日期」，右上角出现圆形「更多操作」按钮（下拉：重命名 / 删除）；点击封面任意位置打开项目。触屏/无 hover 设备自动常显信息与操作。打开/重命名/删除能力完整保留（重命名/删除走 More 菜单 + 原有确认弹窗）。
   - 编辑器中选中图片图层，右侧栏「插件」下显示各具体插件卡片：物体移除（去水印）、SD 1.5（去水印 / 轻量）、FLUX.1 Fill Dev（去水印 / 局部重绘 / 擦除）、提示词修图（提示词修图 / 图像编辑）、扩图（扩图 / 外扩）、文生图、**真实照片修复 RealRestorer（去模糊 / 去反光 / 老照片修复 / 降噪）**、**抠图 Qwen-Image（抠图 / 透明背景 / 主体提取）**。**未选择图片时也显示「插件」列表中的文生图入口卡片**（需要图片的工具插件不显示）；点击文生图卡片后，右侧栏进入该插件的细节面板（不再把提示词、分辨率、比例等表单直接铺在列表下方）；点击右上角退出图标回到插件列表。
   - 图片工具中的旧「AI 抠图」（仅 LLM API）与「转矢量」入口**暂时隐藏**（对应代码与流程保留，`EditorInspector.tsx` 顶部开关改回 `true` 即可恢复）；新的**抠图 Qwen-Image** 在「插件」列表中，不需要恢复旧入口。
   - 不再存在「去水印」分组下拉，也没有「大模型 / ComfyUI / 本地 ComfyUI」三种类型切换。
2. 进入**调整模式**：需要/可选遮罩或笔刷的插件（物体移除、SD、FLUX、抠图）在画布底部显示调整条（笔刷大小、清除遮罩、开始处理、应用结果/取消结果、退出调整）；**提示词修图与真实照片修复 RealRestorer 没有遮罩、只有一个开始按钮，因此不显示底部调整条**，开始处理/重新处理、应用结果、取消结果直接在右侧栏操作。**带常用提示词的插件（RealRestorer、抠图 Qwen-Image）把「开始处理 / 应用结果 / 取消结果」放在「常用提示词」按钮下方**（抠图同时保留底部调整条）。右侧栏是本次调整配置（提示词、本地 ComfyUI 摘要与运行操作）；不再显示「将结果缩回原图尺寸」开关，也不再显示「此插件不使用遮罩…」「配置在右侧栏仅用于本次调整…」等说明文字。
3. **提示词引导**：默认提示词为 `Remove the watermark or unwanted object from the image and reconstruct the background naturally. Keep all other details and textures unchanged.`。请**具体描述要移除的那个对象**（例如 `Remove the watermark at the bottom right.`、`Remove the man on the left.`），**不要**宽泛地列举「watermark, text, logo, or unwanted object」——该 LoRA 主要依据「红框 + 提示词」判断移除范围，提示词过宽时会把画面里其他装饰、Logo、文字（实测如指甲上的金色花纹/亮片）也当成移除目标。
4. **遮罩（可选）**：
   - 不涂抹也能仅凭提示词移除；
   - 涂抹后宿主按官方几何约定生成纯红轮廓（遮罩外 `gap=2px`、宽 `3px`，图片短边 >900px 时 `4px`）；在提示词后先追加防误改约束 `Keep everything outside the red outline exactly unchanged.`，再追加官方句子 `The area to edit is outlined in red. Remove the red outline as well.`（若提示词已包含同句则不重复）。图片随后作为 `LoadImage` 输入送入 `TextEncodeQwenImage21`。遮罩本身不再作为 ComfyUI mask 文件上传。
   - 这与官方 `PreciseRemovalOutline` / `draw_outline.py` 的轮廓规则一致（宿主等价实现，无需自定义节点）。涂抹时尽量只覆盖要移除的物体，避免覆盖要保留的内容。
   - **若仍出现涂抹区域外被过度擦除**：先把提示词收窄为只描述涂抹区的那个对象（可在句中加 `inside the red-outlined area` / `only`）；确认遮罩没有覆盖要保留的内容；再试更换种子。官方模型本身存在「可能移除超出轮廓内容」的局限，提示词和遮罩越精准越稳。本插件默认提示词已按此调整，并会自动追加「保留红框外内容」的约束。
5. 运行后画布显示结果覆盖预览；可「应用结果」替换图层（可撤销）或「取消结果」重新涂抹/调整提示词。
6. 结果始终缩回原图尺寸（`preserveSize` 固定按 true 请求，界面不提供开关），避免替换后版式改变；保存项目后刷新仍可恢复。

> **模型/工作流/自定义节点未安装完整时**：进入 adjust 模式后不再显示大段报错。右侧栏显示「插件尚未安装完整 · 缺少 N 项」与「安装检查」按钮，底部调整条也提供「安装检查」按钮并禁用「开始处理」；点击「安装检查」直接在画布上打开安装检查弹窗（检查 → 确认 → 下载/校验/复制 → 完成），不会发起无效运行请求。弹窗中**有可安装的缺失项时**，「下载并安装缺失文件（N 项，约 X GiB）」主按钮位于**弹窗底部 footer、紧挨「关闭」左侧**（不再占据 body 内容区）；没有可安装项时 footer 只显示「关闭」。安装完成后安装入口自动消失、开始处理恢复可用。若安装目录未填，安装检查弹窗会给出「去本地 ComfyUI 配置」按钮。

> Qwen 插件是 6 步固定工作流：`removal_strength=0.7`、蒸馏 LoRA 1.0、CFG=1、euler、官方 ManualSigmas；不提供 Steps/CFG/Denoise/Checkpoint 等通用高级参数，也没有自定义工作流输入。保持原图尺寸是工作流内置的 ImageScale 回贴与宿主 `preserveSize` 双重保障。

> **调整条 UI 细节**：调整条只显示插件名与遮罩状态 tag（`遮罩可选` / `需涂抹遮罩`），涂抹后 `已涂抹遮罩` tag 紧跟在遮罩状态 tag 后显示（右侧栏不重复显示）；不再显示类型 tag（如「本地 ComfyUI」）；退出调整按钮为纯图标（aria-label / 悬浮提示「退出调整」），不占文字。所有插件的 adjust 侧栏已移除通用说明/提示段落与底部「配置在右侧栏仅用于本次调整…」文字；`preserveSize` 后端能力保留供 API 使用，但前端固定回贴原图尺寸。

### 插件：局部重绘 SD 1.5

来源：[runwayml/stable-diffusion-inpainting](https://huggingface.co/runwayml/stable-diffusion-inpainting)（SD 1.5 Inpainting，许可 CreativeML OpenRAIL-M）。经典轻量方案：**只重绘遮罩及少量扩展区域**，显存占用 / 下载体积远低于 Qwen-Image 2.1，适合简单水印、小范围文字/物体。

- 标签：**去水印**、**轻量**；类型：本地 ComfyUI（`local-comfyui`）。
- 需要的文件（2 项，约 3.97 GiB）：
  - `models/checkpoints/sd-v1-5-inpainting.ckpt`（`4265437280` 字节，`sha256 c6bbc15e...366b19`；官方单文件 Checkpoint，无需拆分 UNet/CLIP/VAE）；
  - `user/default/workflows/moguya/sd15-inpainting.api.json`（随插件复制）。
- 工作流（9 节点，全部 ComfyUI 核心节点，无需 custom_nodes）：
  `CheckpointLoaderSimple(sd-v1-5-inpainting.ckpt) → LoadImage + LoadImageMask(red, {{mask_name}}) → VAEEncodeForInpaint(grow_mask_by=6) → CLIPTextEncode ×2 → KSampler(dpmpp_2m, karras, 20 步, CFG 7.5, denoise 1.0) → VAEDecode → SaveImage`。
- **必须涂抹遮罩**：未涂抹时「开始处理」禁用；运行时上传原图 + 黑白遮罩（2 个文件）。与 Qwen 插件不同，不做红色轮廓预处理，也不追加轮廓后缀。
- 可调参数（右侧栏 / 插件详细配置）：提示词、负向提示词（默认 `watermark, text, logo, signature, blurry, low quality, deformed`）、Steps（默认 20）、CFG（默认 7.5）、Denoise（默认 1.0）。Checkpoint 固定为 `sd-v1-5-inpainting.ckpt`，界面隐藏 Checkpoint 覆盖；结果固定缩回原图尺寸（界面无开关）。
- 安装流程与 Qwen 插件一致：安装目录缺失会引导配置；检查发现缺 1 个模型 + 1 个工作流 → 确认 → 下载/校验/复制 → 安装完整。也可从画布右侧栏/调整条直接点「安装检查」完成。
- 局限：SD1.5 训练分辨率为 512，高分辨率或复杂大区域的效果不如 物体移除 Qwen-Image；适合轻量简单去水印。`manifest.defaults` 的 steps/cfg/denoise 会作为运行时默认值（优先级：manifest defaults < pluginSettings < 本次请求）。

### 插件：局部重绘 FLUX.1

来源与许可：

- 基础模型：[black-forest-labs/FLUX.1-Fill-dev](https://huggingface.co/black-forest-labs/FLUX.1-Fill-dev)（ComfyUI 官方文档：[FLUX.1 Fill Dev in ComfyUI](https://docs.comfy.org/tutorials/flux/flux-1-fill-dev)）
- 物体移除 LoRA：[lrzjason/ObjectRemovalFluxFill](https://huggingface.co/lrzjason/ObjectRemovalFluxFill)（v2.0：`removal_timestep_alpha-2-1740.safetensors`）
- 许可：**FLUX.1 [dev] Non-Commercial License**，仅限非商业用途；ObjectRemovalFluxFill README 同样声明受该非商业许可限制。使用/分发前请阅读原仓库许可。

标签：**去水印、局部重绘、擦除**；类型：本地 ComfyUI。适合高质量局部重绘、水印 / 杂物 / 物体擦除；效果强，但**显存与下载体积要求高**。

需要的文件（5 个模型/LoRA + 1 个工作流，合计约 **27.3 GiB**）：

| # | 文件 | 放置位置（相对 ComfyUI 安装目录） | 大小 |
| --- | --- | --- | --- |
| 1 | `flux1-fill-dev.safetensors`（FLUX.1 Fill Dev，bf16） | `models/diffusion_models/` | 22.17 GiB |
| 2 | `clip_l.safetensors`（CLIP-L） | `models/text_encoders/` | 235 MiB |
| 3 | `t5xxl_fp8_e4m3fn.safetensors`（T5-XXL FP8） | `models/text_encoders/` | 4.56 GiB |
| 4 | `ae.safetensors`（FLUX VAE） | `models/vae/` | 320 MiB |
| 5 | `removal_timestep_alpha-2-1740.safetensors`（ObjectRemovalFluxFill v2.0 LoRA） | `models/loras/` | 86 MiB |
| 6 | `user/default/workflows/moguya/flux1-fill-dev.api.json` | 随插件安装复制 | — |

安装来源说明：

- `flux1-fill-dev.safetensors` 使用 [Comfy-Org/flux1-dev](https://huggingface.co/Comfy-Org/flux1-dev) 的 `split_files`（与 BFL 官方文件 SHA-256 完全一致）；
- `clip_l` / `t5xxl_fp8_e4m3fn` 来自 [comfyanonymous/flux_text_encoders](https://huggingface.co/comfyanonymous/flux_text_encoders)；
- `ae.safetensors` 来自 `camenduru/FLUX.1-dev` 镜像（与 BFL 官方 `ae.safetensors` SHA-256 一致）；
- ObjectRemoval LoRA 来自 `lrzjason/ObjectRemovalFluxFill`。
- 因为 BFL 官方仓库是门控仓库（需登录同意许可），安装器无法自动完成 HF 登录，所以自动安装使用**同哈希的非门控分发**，并仍严格校验大小与 SHA-256；`t5xxl` 使用 FP8 版以减少约 4.7 GiB 下载与显存。

工作流（14 节点，均为 ComfyUI 核心节点，无需 custom_nodes）：

`UNETLoader(flux1-fill-dev.safetensors) → LoraLoaderModelOnly(removal_timestep_alpha-2-1740.safetensors, 1.0) → DifferentialDiffusion(1.0) → KSampler`

`DualCLIPLoader(clip_l.safetensors + t5xxl_fp8_e4m3fn.safetensors, type=flux) → CLIPTextEncode → FluxGuidance(30) / ConditioningZeroOut`

`LoadImage(原图) + LoadImageMask({{mask_name}}, red) → InpaintModelConditioning(noise_mask=true) → KSampler(20 步, CFG 1, euler, normal, denoise 1.0) → VAEDecode(ae.safetensors) → SaveImage`

- **必须涂抹遮罩**：运行时上传原图 + 黑白遮罩（2 个文件）；不做红轮廓预处理，也不追加轮廓后缀。
- 固定参数按 ComfyUI 官方 FLUX.1 Fill Dev 工作流：FluxGuidance 30、20 步、CFG 1、euler + normal、DifferentialDiffusion 1.0、noise_mask=true；界面只显示提示词、画笔大小（`ui.hideAdvancedParams: true`）；结果固定缩回原图尺寸。
- 默认提示词：`Remove the watermark or unwanted object and reconstruct the background naturally. Keep the rest of the image unchanged.`。请描述要移除的对象并保留其余画面。
- 安装流程与其它插件一致：缺 6 项（5 文件 + 工作流）→ 确认 → 下载/校验/复制 → 安装完整；默认超时 10 分钟。
- **性能提示**：FLUX Fill Dev 为 23.8 GB bf16 模型，建议 24 GB 及以上显存（或接受 ComfyUI 自动 offload / `--lowvram` 的较慢速度）；大面积遮罩、超高分辨率可能变慢或失败，建议遮罩贴近目标。实际出图效果/显存占用需在安装模型后按本机显卡验证。

## 插件：提示词修图 Qwen-Image

- `qwen-image-2.1-prompt-edit`：Qwen-Image 2.1 + Pruna 6 步蒸馏 LoRA；**不需要遮罩**，用自然语言指令编辑整张图片（如「把背景换成傍晚的海边，保留人物不变」）。
- 复用 Qwen 物体移除的 4 个模型/LoRA（扩散模型 INT8、Qwen3-VL 8B 文本/视觉编码器 INT8、VAE、6 步蒸馏 LoRA）与 1 个工作流，共 5 项；已安装物体移除插件时通常只缺工作流。`maskRequiredFor: []`。
- 16 节点 API 工作流：`LoadImage → GetImageSize`，`TextEncodeQwenImage21(images.image_1, resolution=0, prompt={{prompt}})`，`CFGGuider(cfg=1)`，`RandomNoise → KSamplerSelect(euler) → ManualSigmas(6步) → SamplerCustomAdvanced → VAEDecode → ImageScale(回原尺寸) → SaveImage`。**不加载 remove-object LoRA**、不画红轮廓、不上传 mask；提示词原样发送，不追加去水印后缀。
- 界面：选中图片 → 右侧栏「提示词修图 Qwen-Image」。该插件只有一个开始按钮，**不再在画布底部显示调整条**；右侧栏顶部直接提供「开始处理 / 重新处理」「应用结果」「取消结果」。隐藏笔刷/清除遮罩/高级参数；遮罩叠加层不接收涂抹（只用于结果预览）；已移除通用遮罩说明、缩回原图尺寸开关与底部配置说明。结果可「应用结果」替换图层（可撤销）或「取消结果」。
- 默认修图指令为 `Refine the image naturally: improve the lighting, colors and fine details while keeping the subject, composition and all original elements unchanged.`，可按需改写；未提及的细节也可能出现轻微变化，需要严格局部保真时用物体移除（红轮廓）或 FLUX Fill（遮罩）。

## 插件：扩图 Qwen-Image

- `qwen-image-2.1-outpaint`：基于 [PrunaAI/P-Q-Image-2.1-Outpaint](https://huggingface.co/PrunaAI/P-Q-Image-2.1-Outpaint) 的 **6 步 fast LoRA**（`p_q_image_2.1_outpaint_6_steps_v0.2_comfyui_bf16.safetensors`，167,848,728 B，SHA-256 `59f05e9e…fc74`）+ Qwen-Image 2.1 + 6 步蒸馏 LoRA；17 节点，无需自定义节点。
- **画布扩图模式**（点击右侧栏「扩图 Qwen-Image」进入，需要先选中图片图层；不再使用弹窗）：
  - 进入后**隐藏普通组件选择/resize 框**，画布上出现**橙色扩图框**：8 向手柄 + 框内拖动、无旋转，可拖到画布外（初始框 = 当前画布）。
  - 右侧栏配置：目标宽高、「**扩图到画布**」（复位为当前画布 800×600）、「向外扩 20%」（以框中心长宽 ×1.2，原图保持原位不缩放）、可选场景描述、开始扩图。不占用画布底部调整条。
  - 灰色区域（框内未被原图覆盖的部分）为待扩图范围；原图按其在画布上的位置画入，不随扩图框缩放。合成规则等价官方 OutpaintCanvas 节点：精确灰 `(128,128,128)` 铺底，提示词固定为 `Outpaint the image: replace the solid gray areas with a seamless continuation of the scene, keeping the existing picture unchanged.`（可再追加 Scene）。
- 工作流：UNETLoader → 6 步蒸馏 LoRA → Outpaint LoRA（均 strength 1.0）→ QwenImage21Cache → `TextEncodeQwenImage21(images.image_1=合成灰底画布, resolution=0)` → 6 步采样 → `ImageScale` 回目标尺寸 → SaveImage。无需把 `outpaint_canvas/` 复制到 `custom_nodes/`。
- 安装：复用 Qwen 基础 4 项 + 新增 Outpaint LoRA + 工作流，共 6 项；已装物体移除插件时通常只缺 Outpaint LoRA（约 160 MiB）与工作流。Pruna 源仓库可能门控，安装器直连失败会自动尝试 hf-mirror 同路径并校验大小/SHA-256。
- 应用后结果作为新图层加入（原图层保留，可撤销），新图层落在橙色框位置。目标范围超出当前画布时会自动扩展文档，并把已有图层平移到新画布坐标（例如 800×600 画布 + 向外扩 20% → 960×720、原图层移到 (80,60)、结果图层 (0,0)）。原图保留区域由模型尽量保持像素不变，四周延展延续光影/纹理；场景越具体越可控。

## 插件：文生图 Qwen-Image

- `qwen-image-2.1-text-to-image`：纯文生图（无参考图），Qwen-Image 2.1 + Pruna 6 步蒸馏 LoRA；14 节点 T2I 工作流：`TextEncodeQwenImage21`（无 `images`、无 `vae`，resolution 1024）+ `EmptyLatentImage({{width}}×{{height}})` + 6 步采样 + VAEDecode + SaveImage。
- **入口是「插件」列表卡片，点击进入右侧栏细节**：未选择图片与选择图片时，右侧栏「插件」列表都显示「文生图 Qwen-Image」入口卡片（与其它插件同款样式；未选择图片时只展示该入口，不直接展开表单）。点击卡片后右侧栏切换为文生图细节面板（标题/标签/说明、右上角退出图标、安装检查、提示词、1K/2K/3K、比例/等于画布、生成按钮）；生成后仍停留在细节面板，可连续生成，退出后回到插件列表。不需要遮罩。未安装时细节面板内显示「插件尚未安装完整 · 缺少 N 项」与「安装检查」，可直接在画布上完成安装。
- 选项：
  - 分辨率 **1K / 2K / 3K**（长边约 1024 / 2048 / 3072 px；短边按比例取整到 32 的倍数）；3K 超过模型原生 2K 训练尺寸，显存/耗时更高。
  - 比例 **1:1、16:9、9:16、4:3、3:4、3:2、2:3**，或 **等于画布**（输出覆盖当前画布；工作流按画布尺寸取整到 32 后生成，再回贴当前画布）。
  - 实时显示「生成尺寸：宽 × 高 px」；选「等于画布」时分辨率档位不可用。
- 生成结果：作为**新图片图层**插入并自动选中（不替换原图）；目标大于当前画布时扩展画布，否则居中放置；写入撤销历史；自动保存与封面更新生效。
- 通用宿主仍要求 `request.image`：细节面板传入 1×1 透明占位图，T2I 工作流不引用它（`preserveSize:false`，不会把结果缩回 1×1）；`options.width/height` 由 provider 的 `targetWidth/targetHeight` 注入 `{{width}}/{{height}}`。
- 安装：复用 Qwen 基础 4 项 + 工作流，共 5 项；已装物体移除插件时通常只缺工作流。

## 插件：真实照片修复 RealRestorer

- `realrestorer`：面向**写实照片修复**的本地 ComfyUI 插件，tags 为 **去模糊、去反光、老照片修复、降噪**。基于 [RealRestorer/RealRestorer](https://huggingface.co/RealRestorer/RealRestorer)（12B，Step1X-Edit / Qwen2.5-VL 底座，约 38.9 GiB bf16）与社区节点包 [ComfyUI-RealRestorer](https://github.com/yfyang007/ComfyUI-RealRestorer)（固定提交 `da52ade`）。论文：[arXiv:2603.25502](https://arxiv.org/abs/2603.25502)。
- **入口与交互**：选中图片图层 → 右侧栏「插件」→「真实照片修复 RealRestorer」。无遮罩、只有一个开始按钮，与提示词修图一致：不显示底部调整条，运行/重新处理、应用结果、取消结果在右侧栏「常用提示词」下方；`ui.hideAdvancedParams: true`，只显示提示词与常用提示词。
- **常用提示词**：右侧栏提示词下方提供「去模糊 / 去反光 / 老照片修复 / 降噪」四个按钮（`ui.promptPresets`，通用契约），点击后填入对应提示词：
  - 去模糊：`Please deblur the image and make it sharper`
  - 去反光：`Please remove the reflection from the image.`
  - 老照片修复：`Restore this old photo: remove scratches, creases, stains and fading, and recover natural colors and fine details while keeping the original composition and facial identity.`
  - 降噪：`Please remove noise from the image.`
  - 去模糊 / 去反光 / 降噪使用 RealRestorer 官方英文任务提示词；老照片修复为通用修复指令（官方基准未单列该任务）。提示词原样作为 ComfyUI 节点的 `instruction`（`task_preset: Custom`），可自由改写；默认提示词为官方 General Restore 指令 `Restore the details and keep the original composition.`。
- **工作流**（4 节点，`workflows/realrestorer.api.json`）：`LoadImage({{image_name}}) → RealRestorerModelLoader(model=RealRestorer, bfloat16, keep_model_loaded=true) → RealRestorerSampler(task_preset=Custom, instruction={{prompt}}, seed={{seed}}, steps={{steps}}, guidance_scale={{cfg}}, size_level=1024, device_strategy=auto) → SaveImage`。其中 `RealRestorerModelLoader` / `RealRestorerSampler` 来自 `ComfyUI-RealRestorer` 自定义节点（**必需**，装到 `custom_nodes/ComfyUI-RealRestorer` 并重启 ComfyUI）。
- **默认参数**：28 步、guidance_scale 3.0（映射自 `cfg`）、seed 42、`size_level=1024`、`bfloat16`、`device_strategy=auto`、超时 30 分钟；结果按原图尺寸回贴（节点内部按 1024 面积处理后再缩回，宿主 `preserveSize` 再次保证）。`maskRequiredFor: []`，不画红轮廓、不上传 mask。
- **显存**：1024 / bf16 / 28 步下 full_gpu 峰值约 34 GB；offload_to_cpu 约 24 GB；`sequential_offload` 面向 24 GB 卡（按显存预载 Transformer 分片、其余流式加载，速度较慢，首次可能超过 10 分钟）。`auto` 按显存自动选择。
- **安装**（30 项，约 38.9 GiB + 工作流）：
  - 20 个模型/Processor 文件 → `models/RealRestorer/`：`transformer/`（config + index + 3 分片）、`vae/`（config + 权重）、`text_encoder/`（Qwen2.5-VL config + index + 2 分片）、`processor/`（9 个 AutoProcessor 文件）；来自 HF 固定提交 `9aa6327`，逐个校验大小与 SHA-256。
  - `install.customNodes`：1 个节点包 `comfyui-realrestorer`（`ComfyUI-RealRestorer`，固定提交 `da52ade`，9 个 `.py` 文件约 91 KiB，无额外 pip 依赖）→ `custom_nodes/ComfyUI-RealRestorer/`；从 raw.githubusercontent.com 固定提交下载并回退 jsDelivr CDN。
  - 1 个工作流 → `user/default/workflows/moguya/realrestorer.api.json`。
  - 安装后需重启 ComfyUI 加载自定义节点；安装器不启动/不重启 ComfyUI。
- **许可**：代码 Apache-2.0；**RealRestorer 模型与基准资产仅限非商业学术研究**（non-commercial academic research only），底模 Step1X-Edit / Qwen2.5-VL 遵循各自原始许可。使用/分发前请阅读原仓库许可。

## 插件：抠图 Qwen-Image

- `qwen-image-2.1-matting`（order 8，capability `matting`，tags：**抠图、透明背景、主体提取、Qwen-Image 2.1**）：基于 Qwen-Image 2.1 **原生 RGBA 透明通道**的抠图插件。Qwen-Image 2.1 的 VAE 解码出 4 通道，官方背景移除工作流直接生成带真实 alpha 的透明 PNG，无需先出图再跑外部抠图模型。来源：[Qwen/Qwen-Image-2.1](https://huggingface.co/Qwen/Qwen-Image-2.1)、[Comfy-Org/Qwen-Image-2.1](https://huggingface.co/Comfy-Org/Qwen-Image-2.1)、[官方背景移除工作流](https://github.com/Comfy-Org/workflow_templates/blob/main/templates/image_qwen_image_2_1_background_removal.json)、[官方教程](https://docs.comfy.org/tutorials/image/qwen/qwen-image-2-1)。许可：Qwen RESEARCH LICENSE AGREEMENT。
- **入口与交互**：选中图片图层 → 右侧栏「插件」→「抠图 Qwen-Image」。`maskRequiredFor: []` + `maskOutline`：画布底部显示调整条（笔刷大小 / 清除遮罩 / 开始处理 / 应用结果 / 退出），**遮罩可选**；`ui.hideAdvancedParams: true`，右侧栏只显示提示词、**常用提示词**与运行操作（「开始处理 / 应用结果 / 取消结果」位于常用提示词按钮下方；底部调整条同时保留）。`ui.promptPresets`：自动抠图（官方 `Remove the background, and output a PNG image`）、保留人物、保留商品、保留宠物；默认提示词为官方句。
- **结果预览 / 应用 / 取消**：处理完成后，画布**立即以 RGBA 结果预览替换目标图层**（预览期间原目标图层在画布中隐藏，透明区域显示棋盘格，不会透出原图）；此时尚未写回项目。点「应用结果」才把结果写回图层并进入撤销历史；点「取消结果」清除预览并恢复抠图前的原图与可重涂状态。
- **两种用法（同一工作流、同一套共享模型）**：
  - **自动抠图（不涂抹）**：直接运行；Qwen-Image 2.1 根据原图与提示词原生移除背景并生成 alpha，等价于自动主体提取/分割，**不需要 BiRefNet / RMBG / SAM 等额外分割模型**，也不增加模型下载。
  - **涂抹识别主体**：先在画布上**覆盖涂抹整个主体**（不是只点一小笔），宿主 `maskOutline` 把遮罩画成主体外缘的**红色轮廓**，并追加 `Keep only the subject outlined in red and remove everything else, including the background.` 与 `Remove the red outline as well and output a PNG image with a transparent background.`；随后带红轮廓的引导图作为 `images.image_1` 送入同一模型，只保留红框内主体。遮罩不进入 `{{mask_name}}`、不上传为 mask 文件；可清除后重涂，也可与「保留人物 / 保留商品 / 保留宠物」或自定义提示词同时使用。
  - **为什么这样选**：Qwen-Image 2.1 自身同时具备「原生 RGBA 生成」与「涂抹/红框区域引导」能力，自动模式已能覆盖大多数主体的分割式抠图；涂抹模式补足多人/多物体/主体不明确时的可控性。额外接一个分割模型只会增加数 GB 下载、自定义节点与第二套失败面，因此不采用。
- **工作流**（9 节点，`workflows/qwen-image-2.1-matting.api.json`，对齐官方背景移除模板并展开官方子图，无需自定义节点）：`UNETLoader(INT8 扩散) + CLIPLoader(Qwen3-VL 8B INT8) + VAELoader(bf16 RGBA VAE) → QwenImage21Cache → LoadImage({{image_name}}) → TextEncodeQwenImage21(images.image_1, resolution=0, prompt/negative_prompt) → KSampler(euler / simple / 25 步 / cfg 1 / denoise 1.0 / seed) → VAEDecode → SaveImageAdvanced(filename_prefix=moguya_qwen_matting, png 8-bit sRGB, format.channels="RGBA (4 channels)")`。
- **默认参数**：`steps 25`、`cfg 1`、`denoise 1`、`seed 42`、`preserveSize: true`、`brushSize: 80`、`timeoutMs: 1200000`（20 分钟）；`resolution=0` 保持输入尺寸（不额外缩放，超大图更慢/更占显存）。与 6 步提示词修图不同：本插件使用官方背景移除 25 步路径，**不使用 6 步蒸馏 LoRA**。
- **RGBA 保真**：ComfyUI 结果 PNG 的 alpha 经宿主 `imageToPng` / `finalizePluginResult`（sharp 转 PNG、必要时按原尺寸 resize，不 flatten）保留；插件 `providerMeta` 返回 `outputChannels: 'RGBA'`、`mattingMode: 'paint-guided' | 'auto'`。透明区域在编辑器中透出画布/下方图层；导出 PNG 保留透明，导出 JPEG 会丢失 alpha。
- **安装**（4 项）：3 个与其它 Qwen 插件完全相同的共享模型（INT8 扩散约 6.76 GiB、INT8 Qwen3-VL 8B 约 8.71 GiB、RGBA VAE 约 644 MiB）+ 1 个工作流；已安装过任一 Qwen 插件通常只缺工作流。**ComfyUI 需包含 Qwen-Image 2.1 原生 RGBA VAE 与内置 `SaveImageAdvanced`**：本机 ComfyUI 0.37.0 已实测可保存 4 通道 RGBA；过旧版本可能缺节点或丢失 alpha。无需自定义节点。
- **显存**：`int8`，最低 12 GB / 推荐 16 GB；本机 8 GB 为 `insufficient`，安装前必须确认（UI 勾选 / MCP `acknowledgeHardwareWarning:true`）；8 GB 没有更低量化版本。复杂发丝/半透明材质/遮挡边缘仍可能有瑕疵——抠图是生成式重绘而非确定性 mask；需要精确保留时优先涂抹主体并写清保留对象。详细说明见 [plugins/qwen-image-2.1-matting/README.md](./plugins/qwen-image-2.1-matting/README.md)。
- **本机真实实测**（ComfyUI 0.37.0，RTX 5060 8 GB，2026-12-25；直接提交同一 9 节点工作流，非 mock）：官方示例红底西兰花 `angry_broccoli.png` + 官方提示词 → **干净透明抠图**（896×1152 RGBA，约 118 秒，背景 alpha≈0/1）；涂抹主体路径（红轮廓 + 追加提示词）同样成功（边缘可能轻微红边）。复杂雪景窗台猫难例：两种提示词都未干净抠出（仅约 0.1%–0.4% 全透明、大量半透明/背景残留）→ 生成式抠图并非可靠分割器，复杂/低对比背景请涂抹整个主体并明确保留对象或改用其它工具。黑底合成与原始文件见 `test-results/realrestorer/07-*.png`（gitignored）。8 GB 虽实测能跑通 1024 级 25 步（约 2 分钟、ComfyUI 自动 offload），硬件指导值仍为最低 12 GB / 推荐 16 GB；更大图/并发可能 OOM，安装前仍按 `insufficient` 确认。

### 旧能力变化

- 删除旧 3 个 `watermark-removal-*` 插件及其「去水印 · 大模型 API / ComfyUI / 本地 ComfyUI」三类型入口；
- 保留通用 `llm` / `comfyui` 类型与「通用配置 → 大模型 API / 远程 ComfyUI」配置，供未来定向插件使用；当前八个内置插件都使用本地 ComfyUI；
- 不再有生成式「AI 生成图片」占位，也不再使用旧居中插件弹窗。

---

## 画布交互模式：图层选择 / 平移

顶栏中部新增单选 segment（样式分组按钮）：

- **鼠标图标（默认）**：图层选择模式。点击/框选图层、拖拽、缩放与旋转组件的蓝色选择/resize 框正常工作。
- **手形图标**：平移浏览模式。在画布区域按住左键拖拽即可平移查看画布（`viewPan`，不改变图层坐标）；此时不选择、不拖动图层，扩图模式下橙色扩图框也不拦截拖拽。
- **按住鼠标中键**：任何模式下按住中键即临时进入平移状态（顶栏手形项同步高亮，可拖拽）；释放中键自动退出，恢复到之前的模式。中键自动滚动已禁用。
- **鼠标滚轮 / 触控板双指放大缩小**：均为**画布缩放**（以指针位置为锚点；触控板 pinch 浏览器会以 `ctrlKey+wheel` 派发，统一处理并 `preventDefault`，不会触发浏览器页面缩放）。平移浏览改为手形模式左键拖拽 / 中键拖拽；触摸屏双指捏合与单指拖动仍保留。
- **居中并 fit 按钮**：segment 后面（**不是 segment 的一部分**）新增独立图标按钮（`FullscreenExitOutlined`，`data-testid="editor-center-fit-button"`）；点击后回到 `zoomMode='fit'` 且 `viewPan={0,0}`（画布居中并适合视口）。**已经居中 fit 时按钮隐藏**（`zoomMode==='fit'` 且 `viewPan≈0`）；滚轮/双指缩放或手形/中键平移后出现。segment 图标做了垂直居中校正（`imageEditor.css` 的 `.yiman-image-editor-mode-switch` 规则）。
- 平移时选择/resize 框与扩图框都随视野移动，但图层/扩图框的文档坐标与目标尺寸不变。实现：`EditorHeader` 的 `editor-interaction-mode` segment + `EditorCanvas` 的 pointer 捕获平移；E2E 用橙色扩图框在平移前后的屏幕位移验证（目标尺寸保持不变）。
- 进入扩图模式时，普通组件选择/resize 框隐藏（画布 `data-layer-selection="off"`），退出后恢复。

### 顶栏「原始图片 / 文件」菜单暂隐藏

- 顶栏「原始图片」下拉按钮（`ant-dropdown-trigger`，内含「新建空白画布 / 打开本地图片… / 从素材库选择… / 保存项目 / 另存为新项目…」）**已隐藏**。
- 对应代码保留留底：`EditorHeader.tsx` 的 `SHOW_ORIGINAL_IMAGE_MENU_BUTTON = false` 与注释；`fileMenu` / `Dropdown` JSX 未删除。准备放弃该部分功能；如需恢复把开关改回 `true` 即可。保存仍由自动保存承担（顶部状态 + 返回前 flush），不再有手动「保存项目」菜单入口。
- **另删除顶栏「保存到素材」按钮**（禁用时显示 Tooltip「暂无漫剧项目，请先在项目列表创建或导入」）及相关代码：`EditorHeader` 的 `onSaveToAsset` / `saveToAssetDisabled` 与按钮、`ImageEditorPage` 的 `openSaveToAsset` / `confirmSaveToAsset` / `saveToAssetOpen` / `formSave` /「保存到素材库」弹窗、`imageEditor.css` 的 `.yiman-editor-header-icon-wrap` 均已移除。`window.yiman.project.saveAssetFromBase64` 底层接口保留（供其它功能使用）。

### 插件 adjust 侧栏精简

- 移除所有 adjust 侧栏的「将结果缩回原图尺寸」开关与说明：前端的 `preserveSize` 固定为 `true`（后端 `preserveSize` 能力保留供 API 直接调用），结果一律缩回原图尺寸。
- 移除通用提示文案：「此插件不使用遮罩…」「遮罩可选…」「当前去水印工作流需要遮罩…」「配置在右侧栏仅用于本次调整；默认值可在…保存」等；保留功能性状态（缺少 N 项、安装检查、遮罩必需时的禁用/开始按钮）。
- 侧边栏「插件」列表入口卡片**不再使用鼠标悬停 popover / Tooltip**（点击卡片进入对应功能/细节；说明文字仍在后续细节面板的顶部标题区域）。
- **提示词修图**不再显示画布底部调整条：该插件无遮罩、只有一个「开始处理」按钮，运行/重新处理、应用结果、取消结果统一放在右侧栏顶部；Qwen 物体移除、SD、FLUX 因需要笔刷/遮罩，仍保留底部调整条。

---

## 画布缩小

选中图片图层后，右侧栏「适合画布」前新增「**缩小**」按钮，打开「缩小画布」弹窗（[CanvasShrinkModal.tsx](./src/components/imageEditor/CanvasShrinkModal.tsx)）：

- **比例滑块**：20%–90%，步进 5%；同时有百分比输入框可直接输入（如 30%）。
- **宽 / 高输入**：可直接指定缩小后的像素尺寸；范围限制在**当前画布的 20%–90%**（只缩小、不放大；要扩大请用「编辑画布」）。
- **是否等比（默认勾选）**：
  - 锁定等比时：修改比例、宽度、高度任意一项，其它项自动联动（如填 30% → 宽高同步变为当前画布的 30%；改宽 → 高按原比例更新）。
  - 解锁等比后：宽、高可分别设置；拖动滑块/输入比例仍会把宽高同时重置为该比例的等比尺寸；比例输入按宽度换算。
- 应用后**画布尺寸与全部图层一起按比例缩小**：图片框、形状、文本框、矢量路径的位置/尺寸，以及标题字号、描边宽度、阴影/模糊半径等都会等比缩放；图片源像素不变（只改文档几何），导出/PDF 按新画布尺寸生成。
- **应用后视觉效果**：若当前缩放是「适合画布」，会保留缩小前的实际缩放比例并切换为固定比例（不再自动放大铺满视口），因此会直接看到画布在屏幕上变小；需要重新铺满时在右上角缩放里选「适合画布」即可（两者叠加会看起来像没变小，已按此修正）。
- 整个操作写入撤销栈：可「撤销」恢复原画布与图层，再「重做」回到缩小结果；保存后尺寸与缩放后的图层会持久化。
- 实现位于 [editorCanvasShrink.ts](./src/components/imageEditor/editorCanvasShrink.ts)（纯函数缩放）与 [ImageEditorPage.tsx](./src/components/imageEditor/ImageEditorPage.tsx)；E2E 覆盖滑块/输入联动、等比切换、图片+文字缩放、保存与撤销/重做。

---

## 自动保存

打开项目后的所有文档修改会**自动保存**，不再依赖手动点「保存项目」：

- 文档（画布尺寸/背景、图层、图片、插件结果等）变化后约 **0.9 秒防抖**自动写回当前项目（手动「保存项目」菜单已随「原始图片」菜单一起隐藏；保存/返回前 flush 仍走同一条串行保存队列）。
- **顶部状态（灰字、精简）**：`自动保存` → `保存中…` → `已保存 HH:mm`；失败时显示 `保存失败，点击重试`（点击重试），不会静默丢数据。该状态整体位于顶栏中部模式组内（居中 fit 按钮后面；fit 按钮隐藏时紧接 segment），**不再使用绿色**，恢复为灰色 `rgba(255,255,255,0.48)`。
- **返回项目列表**（左上返回按钮）前会先 flush 未落盘的修改再跳转；若保存失败会留在编辑器并提示错误。
- 切到后台（`visibilitychange`）、关闭页面（`pagehide`）、组件卸载（如浏览器后退离开路由）时也会尽力 flush；项目加载完成的基线会跳过首帧自动保存，避免刚打开就覆盖。
- 重新进入项目会从磁盘恢复自动保存后的图层/尺寸；E2E 覆盖：插入文字后**立即返回**、重新进入恢复图层、周期自动保存与顶部状态、缩小画布后的自动保存。
- **资源复用**：项目保存（Web `server/webRuntime.mjs` 与 Electron `electron/main/imageProjectStore.ts`）现在按内容 SHA-256 复用已有 `assets/` 文件——反复自动保存同一张大图不会不断新增拷贝；首次仍使用 `asset:<uuid>`，原有项目格式不变。
- **项目封面（列表截图）自动更新**：每次自动保存/手动保存/返回列表前都会导出当前画布缩略图（最长边 **640 px** PNG）并调用 `saveCover`，项目列表卡片因此显示最新画布而非旧图/占位图；即使用户没有改动、只是返回列表，也会刷新一次封面。`saveCover` 失败静默处理，不影响文档保存状态。封面 URL 带版本号，列表加载时直接显示新图。E2E 已断言 Qwen 应用后封面中心像素变为结果色、T2I 后封面尺寸随画布变为 640×450，并验证列表卡片背景图更新。

> 仅对已有项目（从项目列表打开，或通过「打开图片」/ 拖拽图片创建的项目）启用自动保存。直接访问 `#/image-editor` 且未绑定项目的临时画布不会写回项目，请从项目入口进入。

---

## 插件化架构

```text
plugins/                              # 插件目录（每个插件独立文件夹；_开头目录忽略）
  qwen-image-2.1-remove-object/       # 物体移除 Qwen-Image（local-comfyui，tag 去水印）
    plugin.json                       # 契约、engines、install（5 模型 + 工作流）、maskOutline、adjustPanel
    index.mjs                         # 只调用注入的 comfyui provider
    workflows/qwen-image-2.1-remove-object.api.json   # 17 节点 6 步 API 工作流
  sd15-inpainting/                    # 局部重绘 SD 1.5（local-comfyui，tags 去水印、轻量）
    plugin.json                       # 契约、engines、install（1 个 Checkpoint + 工作流）、adjustPanel
    index.mjs                         # 只调用注入的 comfyui provider
    workflows/sd15-inpainting.api.json   # 9 节点 SD1.5 Inpainting API 工作流
  flux1-fill-dev/                     # 局部重绘 FLUX.1（local-comfyui，tags 去水印、局部重绘、擦除）
    plugin.json                       # 契约、engines、install（5 模型/LoRA + 工作流）、adjustPanel
    index.mjs                         # 只调用注入的 comfyui provider
    workflows/flux1-fill-dev.api.json    # 14 节点官方 FLUX Fill + ObjectRemoval LoRA API 工作流
  qwen-image-2.1-prompt-edit/         # 提示词修图 Qwen-Image（无遮罩整图编辑，16 节点）
    workflows/qwen-image-2.1-prompt-edit.api.json
  qwen-image-2.1-outpaint/            # 扩图 Qwen-Image（Outpaint 6 步 LoRA，17 节点）
    workflows/qwen-image-2.1-outpaint.api.json
  qwen-image-2.1-text-to-image/       # 文生图 Qwen-Image（文生图，14 节点）
    workflows/qwen-image-2.1-text-to-image.api.json
  realrestorer/                       # 真实照片修复 RealRestorer（local-comfyui，tags 去模糊、去反光、老照片修复、降噪）
    plugin.json                       # 契约、engines、install（20 模型/Processor + 自定义节点 9 文件 + 工作流）、promptPresets
    index.mjs                         # 只调用注入的 comfyui provider
    workflows/realrestorer.api.json   # 4 节点 RealRestorerModelLoader + RealRestorerSampler API 工作流
    README.md                         # 模型/节点/许可/显存/安装说明
  qwen-image-2.1-matting/             # 抠图 Qwen-Image（local-comfyui，tags 抠图、透明背景、主体提取）
    plugin.json                       # 契约、engines、hardware、maskOutline、promptPresets、install（3 共享模型 + 工作流）
    index.mjs                         # 调用注入的 comfyui provider；RGBA 抠图
    workflows/qwen-image-2.1-matting.api.json   # 9 节点官方背景移除 / RGBA 输出工作流（SaveImageAdvanced 4 通道）
    README.md                         # 两种用法、RGBA 保真、ComfyUI 版本/显存/许可说明
  README.md                           # 插件契约、安装计划、maskOutline、工作流占位符与开发指南
server/
  hardware.mjs                        # 启动时显卡探测（nvidia-smi / 系统回退 / mock 环境变量）
  pluginHardware.mjs                  # manifest.hardware 与显存/量化匹配（recommended/tight/insufficient/unknown）
  pluginHost.mjs                      # 扫描/校验、类型与版本兼容、启停、provider、插件执行、maskOutline
  pluginInstaller.mjs                 # 安装检查、下载（进度/大小/SHA-256）、自定义节点文件与工作流复制
  agent/                              # MCP 网关核心、HTTP/stdio 传输、工具实现（独立进程；见 docs/AGENT-INTEGRATION.md）
  comfyuiInstallDir.mjs               # 安装目录是否为 ComfyUI 根目录（models/ + main.py/nodes.py/comfy/）
  appInfo.mjs                         # APP_VERSION / PLUGIN_API_VERSION / semver 兼容检查
  providers/comfyui.mjs               # ComfyUI HTTP API（仅工作流含 {{checkpoint}} 时才解析/自动选择 Checkpoint）
  providers/llm.mjs                   # OpenAI 兼容大模型 API
  imageOps.mjs                        # 遮罩转换、红色轮廓绘制、图片校验、结果归一化
  imageMatting.mjs                    # 旧“AI 抠图”（仅 LLM API）
  webRuntime.mjs / httpApi.mjs / index.mjs / vitePlugin.mjs   # 本地 Web 数据层、API、服务器（保存时按内容哈希复用 assets）
electron/main/imageProjectStore.ts    # Electron 项目持久化（同样按内容哈希复用 assets）
scripts/moguya-mcp.mjs / moguya-mcp-stdio.mjs   # MCP HTTP（4399）/ stdio 入口
integrations/dsh/moguya/              # DeepSeek Harness bundle：MCP client 配置 + moguya skill + icon/locale
agent/moguya-agent.json               # Agent 发现清单（/.well-known/moguya-agent.json）
docs/AGENT-INTEGRATION.md / llms.txt / AGENTS.md   # Agent 接入文档与机器可读入口
src/
  platform/webBridge.ts               # 无 Electron 时注入等价 window.yiman
  components/settings/                # 配置中心（通用 / 本地 ComfyUI+本地显卡 / 插件管理 / 插件详情 / 安装面板）
  components/plugins/                 # adjust 模式：画布调整条 + 右侧栏配置
  components/imageEditor/PluginPaintOverlay.tsx   # 画布遮罩涂抹/结果预览
  components/imageEditor/CanvasShrinkModal.tsx / editorCanvasShrink.ts   # 缩小画布设置与纯函数缩放
  utils/pluginApi.ts / types/plugins.ts / types/settings.ts
```

**硬性约束（详见 [plugins/README.md](./plugins/README.md)）**

- 每个插件固定一种 `type`：`llm` / `comfyui` / `local-comfyui`；运行时 provider 只允许 `llm` 或 `comfyui`。`local-comfyui` 使用 comfyui provider，但配置来源为 `settings.localComfyui`。
- 插件不会获得网络/文件系统/子进程上下文，只能调用宿主注入的 provider；`plugin.json` 出现其他 provider 会被拒绝。
- 插件声明 `engines.app`（semver 范围）与 `engines.pluginApi`；宿主计算兼容性并拒绝不兼容插件运行。
- 插件可启用/禁用；禁用或版本不兼容时不会出现在插件入口，直接调用 `runPlugin` 也会被拒绝。
- 本地 ComfyUI 插件可声明机器可读的 `install`（`models[].path/url/sizeBytes/sha256` + `customNodes[].target/files[]` + `workflow` target）；宿主据此检查和下载安装（含自定义节点文件）。
- 每个插件可声明顶层 `hardware`（量化/精度 `quantization`、`minVramGb`、`recommendedVramGb`）；启动时检测的本机显存与之匹配，不匹配时在下载安装前提示/要求确认。
- 可声明 `maskOutline`（gap/width/preservePrompt/suffix），由宿主在运行前把黑底白遮罩转换为红色轮廓并追加提示词约束/后缀；当前 Qwen 插件使用。SD 插件不声明，按普通 `{{mask_name}}` 上传遮罩。
- `manifest.defaults`（steps/cfg/denoise 等）参与运行时 options 合并：manifest.defaults < pluginSettings < 本次请求。工作流写死 Checkpoint 时可用 `ui.hideCheckpoint:true` 隐藏 Checkpoint 输入。
- 新增图像操作优先新增 `plugins/<id>/`，而不是写专用推理代码。

**已移除的旧本地图像推理**

- 本地 ONNX 抠图（BiRefNet / RMBG2 / RVM 等）与本地 `ai-model-service` 子进程；
- 火山引擎抠图配置与代码；
- 本地 IOPaint / Lama Cleaner 擦除服务、安装流程及旧 `LamaErasePaintOverlay`；
- 原「AI 生成图片」占位按钮与旧的居中插件执行弹窗。

**保留的本地基础编辑**

裁剪、变换、文字、形状、调色、矢量化、即时透明（四角颜色采样）等确定性工具仍在浏览器本地完成。「即时透明」标注为“本地基础编辑，不调用模型”；AI 抠图仍仅使用大模型 API（需勾选 `matting` 能力），不再提供内置 ONNX 模型或火山引擎。

---

## Agent 接入：豆包工作 / DeepSeek Harness / MCP

蘑菇鸭可以作为一个 **MCP（Model Context Protocol）服务器** 被 AI Agent 使用，覆盖“找到软件 → 查看显卡/插件 → 生成/编辑图片 → 制作并安装插件”的完整链路。完整指南见 [`docs/AGENT-INTEGRATION.md`](./docs/AGENT-INTEGRATION.md)；机器可读入口见 [`agent/moguya-agent.json`](./agent/moguya-agent.json)、[`llms.txt`](./llms.txt) 与 [`AGENTS.md`](./AGENTS.md)。

### 启动 MCP 网关

```bash
pnpm moguya:mcp        # HTTP 网关：http://127.0.0.1:4399/mcp（默认同时拉起 Web UI 4173）
pnpm moguya:mcp:stdio  # stdio（DeepSeek Harness 自动拉起；不主动启动 Web UI）
```

- 端点：`POST http://127.0.0.1:4399/mcp`（Streamable HTTP）；`GET /health`、`GET /.well-known/moguya-agent.json`；旧版 SSE：`GET /sse`（返回 endpoint 事件）→ `POST /messages?sessionId=…`（响应经 SSE 返回）。Web 服务（`dev:web` / `start:web`）同源挂载相同端点：`http://127.0.0.1:<web端口>/mcp`、`/sse`、`/health`、`/.well-known/moguya-agent.json`、`GET /api/agent/discovery`。
- 默认只监听 `127.0.0.1`；如经可信隧道访问请设置 `MOGUYA_AGENT_TOKEN`（`Authorization: Bearer <token>`；会保护 `/mcp`、`/sse`、`/health` 与发现清单），不要无保护暴露。监听非回环地址需同时设置 `MOGUYA_AGENT_HOST` 与 `MOGUYA_AGENT_ALLOW_REMOTE=1`。环境变量：`MOGUYA_AGENT_PORT`（4399）、`MOGUYA_AGENT_HOST`、`MOGUYA_AGENT_ALLOW_REMOTE`、`MOGUYA_AGENT_TOKEN`、`MOGUYA_AGENT_NO_WEB`、`MOGUYA_WEB_URL`。
- **豆包工作**：在 `pnpm moguya:mcp` 保持运行时，打开豆包工作 → 技能·连接器·伙伴 → 新建 → 新建自定义连接器 → 地址填 `http://127.0.0.1:4399/mcp`（优先 Streamable HTTP）→ 保存。之后对话中调用 `moguya_status` 等工具。
- **DeepSeek Harness**：本仓库提供本地 bundle [`integrations/dsh/moguya`](./integrations/dsh/moguya/README.md)（已安装到当前桌面 profile）。它在 Plugins 中显示为 **Moguya image editor**，自动通过 stdio 启动 MCP（无需守护进程）并注册 `moguya` skill；新会话中工具名形如 `mcp__moguya__moguya_status`、`mcp__moguya__moguya_edit_image`。其他 DSH 实例可按 `docs/AGENT-INTEGRATION.md` 手写 `@deepseek-ai/dsh-mcp-client` 配置。
- Web 服务（`pnpm dev:web` / `pnpm start:web`）也直接挂载 `/mcp`、`/.well-known/moguya-agent.json` 与 `GET /api/agent/discovery`；已有 Web 服务运行时，豆包也可直接连接 `http://127.0.0.1:<web 端口>/mcp`。

### MCP 能力（原始工具名；DSH 加 `mcp__moguya__` 前缀）

| 类别 | 工具 |
| --- | --- |
| 发现/状态 | `moguya_status`、`moguya_hardware`、`moguya_list_plugins`、`moguya_get_plugin`、`moguya_list_projects`、`moguya_get_project` |
| 生成/修改图片 | `moguya_import_image`、`moguya_create_image`（默认文生图 Qwen-Image）、`moguya_edit_image`（按 `pluginId` 调用 Qwen 物体移除 / SD 1.5 / FLUX.1 / 提示词修图 / 扩图 / RealRestorer / 抠图 Qwen-Image；支持遮罩与 replace/new-layer/new-project） |
| 项目/打开 | `moguya_get_project`（可返回图片内容块）、`moguya_start_web`、`moguya_open_app`（返回 `http://127.0.0.1:4173/#/image-editor?project=<id>` 深链） |
| 插件制作/安装 | `moguya_plugin_scaffold`、`moguya_plugin_write_file`、`moguya_plugin_validate`、`moguya_install_plugin`、`moguya_plugin_install_status` |

编辑/生成结果会保存为真实的蘑菇鸭项目（`.moguya-data/projects/<id>/document.json` + `assets/` + `cover.png`），可在 Web UI 中继续编辑；`moguya_open_app` 支持项目深链 `#/image-editor?project=<id>`。插件制作工具只允许写入 `plugins/<id>/` 内的白名单文本/JSON 文件，拒绝路径越界。安装/下载遵循本机显卡匹配：显存不足时 MCP 会返回 `hardware_mismatch`，需用户确认后传 `acknowledgeHardwareWarning:true`。

> 安全提醒：MCP 工具可修改本地项目、插件目录并触发模型下载；只在本机使用，或配合 token 与可信隧道使用。插件是本地 Node ESM 代码，运行前请审查来源。

---

## 本地 Web 模式实现说明

- `src/main.tsx` 启动时调用 `installWebBridge()`：没有 Electron preload 时注入 `window.yiman` 兼容对象。
- 文件选择用浏览器 `<input type=file>`；拖拽走原生 `File`。
- 设置 / 项目 / 插件 / 插件安装 / 抠图走同源 `/api/*`；`pnpm dev:web` 由 `server/vitePlugin.mjs` 挂载 API；`pnpm start:web` 由 `server/index.mjs` 提供静态资源与 API。
- 数据目录结构：`.moguya-data/settings.json`、`projects/<id>/{meta.json,document.json,assets/,cover.png}`。
- 刷新页面后设置、插件启用/安装状态、项目及处理结果仍在（E2E 覆盖）。

### 导出文件（Web 下载 / Electron 保存）

- **Web 模式**：导出不弹保存路径选择，直接交给浏览器下载（`Blob` + `<a download>`）。导出弹窗会提示「Web 模式：将直接交给浏览器下载」；下载开始后右上角通知显示 `已开始浏览器下载`、文件名，并提示到**浏览器下载栏 / 系统「下载」文件夹**查看（实际位置由浏览器设置决定）。E2E 监听真实 `download` 事件并校验文件已写入。
- **Electron 模式**：点击导出会弹出系统保存对话框，可选择导出目录与文件名；写入成功后通知 `导出完成 · 已保存到：<完整路径>`。导出弹窗同样会提示该行为。
- 若浏览器没有弹出下载：查看浏览器右上角下载栏/下载记录，确认站点允许下载；无痕/策略设置可能改变默认目录。

### API 摘要（本地 Web）

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 / 模式 / appVersion / 插件数量 / 显卡摘要 |
| GET | `/api/hardware` | 当前本地显卡快照（缓存；GPU 型号/显存/驱动/警告） |
| POST | `/api/hardware/refresh` | 重新探测本地显卡 |
| GET / PUT | `/api/settings` | 读取 / 保存 AISettings（含 `localComfyui`、`pluginSettings`） |
| GET | `/api/plugins` | 列出插件（合并 enabled、compatibility、install、installStatus、adjustPanel、hardware、hardwareFit） |
| POST | `/api/plugins/run` | 执行插件（含类型/兼容/启停/安装完整性校验；maskOutline 预处理） |
| GET | `/api/plugins/:id/install-check` | 检查模型/工作流是否齐全 |
| POST | `/api/plugins/:id/install` | 确认后开始下载安装（返回 job，异步执行）；显存不足需 body `{ acknowledgeHardwareWarning: true }` |
| GET | `/api/plugins/:id/install-status` | 查询安装任务进度/结果 |
| POST | `/api/providers/test` | 测试 provider（支持草稿 config；LLM 仅校验配置，ComfyUI 实际连接） |
| POST | `/api/matte` | 旧“AI 抠图”（仅 LLM API） |
| GET / POST / DELETE | `/api/image-projects...` | 项目列表、文档、重命名、封面、删除 |
| GET | `/api/agent/discovery` | Agent 发现清单（同 `agent/moguya-agent.json` / `/.well-known/moguya-agent.json`） |
| POST | `/mcp` | MCP Streamable HTTP 端点（与 `pnpm moguya:mcp` 网关同一实现；`GET /health`、`GET /.well-known/moguya-agent.json` 同源挂载） |

---

## 脚本

| 命令 | 说明 |
| --- | --- |
| `pnpm dev:web` | 本地 Web 开发（Vite + API，5174） |
| `pnpm build:web` | 构建 Web 前端到 `dist-web/` |
| `pnpm start:web` | 启动本地 Web 生产服务（默认 4173） |
| `pnpm preview:web` | `vite preview`（同样挂载 API） |
| `pnpm web` | `build:web` + `start:web` |
| `pnpm moguya:mcp` | 启动 MCP HTTP 网关（4399）+ 默认拉起/复用 Web UI（4173） |
| `pnpm moguya:mcp:stdio` | 启动 MCP stdio 网关（DeepSeek Harness bundle 自动使用） |
| `pnpm dev` | Electron 开发 |
| `pnpm build` | Electron 打包（包含 `plugins/` 额外资源） |
| `pnpm test` | Node 测试（见 [tests/README.md](./tests/README.md)） |
| `pnpm test:e2e` | 构建 Web 并用真实浏览器跑端到端验收（插件安装 + Qwen 去水印；截图 `test-results/e2e/`） |
| `pnpm typecheck` | TypeScript 全量检查 |

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `MOGUYA_WEB_PORT` | `4173`（生产）/ `5174`（dev） | 本地 Web 监听端口 |
| `MOGUYA_WEB_HOST` | `127.0.0.1` | 监听地址；默认仅本机 |
| `MOGUYA_DATA_DIR` | `<root>/.moguya-data` | 数据目录（Web；Electron 也支持覆盖 userData） |
| `MOGUYA_PLUGINS_DIR` | `<root>/plugins` | 插件目录 |
| `MOGUYA_WEB_DIST` | `<root>/dist-web` | 静态文件目录（生产服务器） |
| `MOGUYA_HF_ENDPOINT` | 空 | 插件模型下载源重写（如 `https://hf-mirror.com`）；未设置时 HF 失败后自动尝试 hf-mirror |
| `MOGUYA_HARDWARE_MOCK` | 空 | 测试/演示用显卡 JSON（如 `[{"name":"Mock RTX 4090","vramTotalMb":24576}]`） |
| `MOGUYA_HARDWARE_DISABLE` | 空 | `1` = 禁用显卡探测（`unknown`，不触发显存拦截） |
| `MOGUYA_HARDWARE_CACHE_MS` | `60000` | 显卡探测缓存毫秒数（MOCK 模式不缓存） |
| `MOGUYA_AGENT_PORT` | `4399` | MCP HTTP 网关端口（`MOGUYA_MCP_PORT` 亦识别） |
| `MOGUYA_AGENT_HOST` | `127.0.0.1` | MCP 网关监听地址；默认仅本机；非回环需显式允许 |
| `MOGUYA_AGENT_ALLOW_REMOTE` | 空 | 设为 `1` 才允许 `MOGUYA_AGENT_HOST` 为非回环地址；否则拒绝启动网关 |
| `MOGUYA_AGENT_TOKEN` | 空 | 设置后 MCP HTTP 请求须带 `Authorization: Bearer <token>` |
| `MOGUYA_AGENT_NO_WEB` | 空 | `1` = `pnpm moguya:mcp` 不自动拉起 Web UI |
| `MOGUYA_WEB_URL` | `http://127.0.0.1:4173` | Agent 网关检测/打开 Web UI 使用的地址 |
| `MOGUYA_LLM_*` / `MOGUYA_COMFYUI_*` / `MOGUYA_LOCAL_COMFYUI_*` | 空 | 首次启动（无 `settings.json`）时生成默认连接配置；本地 `*_INSTALL_DIR` 用于插件安装路径 |
| `MOGUYA_MAX_BODY_BYTES` | `100663296`（96 MB） | Web API 请求体上限 |

详见 [.env.example](./.env.example)。

## 测试

```bash
pnpm test        # Node 内置 node:test；零外网、mock provider / mock HF 文件服务
pnpm test:e2e    # 构建 Web + 真实浏览器端到端（需本机 Chrome/Edge 或 PLAYWRIGHT_CHROMIUM_EXECUTABLE）
```

当前 `pnpm test` 共 **169 个用例**（全绿）：`matting` 9（抠图 Qwen-Image：manifest、9 节点 RGBA 工作流、自动/涂抹红轮廓、透明 PNG alpha 保留与 preserveSize、共享模型 + 工作流安装）、`pluginHost` 20、`comfyuiProvider` 30、`llmProvider` 14、`webRuntime` 8、`httpApi` 14、`pluginInstaller` 11、`maskOutline` 4、`comfyuiInstallDir` 3、`realrestorer` 7、`realrestorerInstall` 11、`hardware` 16（nvidia-smi / CIM / system_profiler 解析、`MOGUYA_HARDWARE_MOCK`/`DISABLE`、量化-显存匹配四态、`publicManifest.hardware`、`listPlugins.hardwareFit`、`startPluginInstall` 显存闸门、`/api/hardware` 与安装 ack）、`agentGateway` 22（MCP initialize/tools/list/tools/call、16 个工具、项目导入/编辑/文生图与封面、`includeImage`、插件 scaffold/write/validate 沙箱、安装显存闸门与 ack、token/远程拒绝、HTTP + 旧版 SSE + stdio + Web 同源 `/mcp` 挂载）。`tests/realrestorer.test.mjs`/`realrestorerInstall.test.mjs` 覆盖 RealRestorer 30 项真实安装与 4 节点工作流。

E2E 为了快速验证：临时复制八个插件并把模型/自定义节点文件替换为很小的假文件（共享模型按 `model.path` 生成同一份假文件，保证 size/SHA 一致；RealRestorer 的 9 个节点文件 URL 也改写到本地 mock 源，不访问 raw.githubusercontent / jsDelivr），经本地 mock 下载源（`MOGUYA_HF_ENDPOINT`）真实走完安装检查 → 确认 → 下载/SHA 校验 → 工作流复制 → 已安装；再经 mock ComfyUI 验证 Qwen 6 步（无遮罩/有遮罩红轮廓）、SD 1.5 Inpainting 9 节点（必须遮罩、固定 Checkpoint）、FLUX.1 Fill Dev 14 节点（必须遮罩、ObjectRemoval LoRA、官方 fill 参数）、提示词修图 16 节点（无遮罩；底部无调整条、侧栏运行/应用、无说明/无 preserveSize 开关）、扩图 17 节点（Outpaint LoRA + 灰底合成画布/Scene 指令；画布橙色扩图框可拖拽/缩放/移到画布外，隐藏普通选择框，右侧栏配置与扩图到画布/向外扩 20%，结果图层/画布扩展/原图层平移）、文生图 14 节点（EmptyLatentImage 1024×576 + 1×1 占位图）、抠图 9 节点（自动 / 涂抹红轮廓、SaveImageAdvanced RGBA 输出）工作流；还覆盖首页顶栏重排（新建 / 打开图片 / 插件管理 / 配置，无刷新；新建/打开图片同为 primary）、**封面卡片重设计**（静止只显示封面、信息/操作透明度为 0；悬停渐显项目名/尺寸日期/更多操作；重命名与删除经 More 菜单完成并校验 API 同步）、顶栏鼠标/手形 segment、手形拖拽平移、中键临时平移释放恢复、安装目录无效/有效校验、打开图片、八插件安装门槛、**真实照片修复 RealRestorer**（卡片 4 个 tag、侧栏「常用提示词」+ 4 个提示词回填、开始/应用/取消位于常用提示词下方、无底部调整条、安装弹窗缺 30 项/自定义节点 `nodes.py`）、**抠图 Qwen-Image**（卡片 4 个 tag → 共享模型复用、只缺 1 个 RGBA 工作流（8 GB 需勾选显存确认）→ 安装成功 `items=4`/工作流落盘 → 遮罩可选笔刷 +「常用提示词」4 个按钮 + 下方开始处理 → 自动抠图（官方提示词、上传原图无红轮廓、9 节点 RGBA）→ **未应用前画布直接预览 RGBA 结果：原图层隐藏、透明区显示棋盘格（截图像素验证不透出原图蓝色）→ 取消结果恢复原图（像素恢复 #335577）→ 再次运行并应用** → 结果保存后仍带 alpha/透明像素且 800×600 回贴 → 涂抹主体（红轮廓上传、提示词追加、RGBA 结果、预览透明区棋盘格）→ 应用与项目封面更新）、**本地显卡**（首页/项目列表**不显示** `project-hardware-status` 状态条；配置中心本地显卡面板/刷新/8 插件适配表；插件列表与详情硬件徽标；安装确认弹窗在 8GB 下显存不足需勾选确认，RealRestorer / 抠图未勾选时禁用、勾选后可点；SD 1.5 匹配无需确认；截图 `test-results/e2e/02c-settings-hardware-panel.png`、`36c-realrestorer-hardware-warning.png`、`36e-matting-install-gate.png`–`36m-matting-paint-applied.png`、`36i2-matting-auto-cancelled.png`、`38-project-cards-rest.png`、`38b-project-cards-hover.png`）、文生图入口卡片（未选图片/选图片）→ 点击进入右侧栏细节 → 1K/2K/3K/比例/等于画布 → 生成 → 退出回列表、新图层与画布扩展、自动保存/立即返回/重开恢复、项目封面自动更新、模型缺失时的安装入口、Web 导出真实下载与提示。详见 [tests/README.md](./tests/README.md) 与 `test-results/e2e/`。

## 安全提示

- 本地 Web 服务默认只绑定 `127.0.0.1`，没有账号鉴权；改为 `0.0.0.0` 前请确认网络可信。
- MCP Agent 网关默认只监听 `127.0.0.1`；它可修改本地项目/插件并触发模型下载。不要把 `4399` 暴露到不可信网络；经隧道使用时设置 `MOGUYA_AGENT_TOKEN`。Agent 生成的插件代码需审查后再运行。
- 插件入口是本地 Node ESM 代码（与主程序同权限）；只安装/添加你信任的插件。插件安装器只会写入所配置 `installDir` 的 `models/`、`custom_nodes/` 与 `user/default/workflows/moguya/`，并校验路径越界。
- API Key 保存在本机数据文件；不要把 `.env`、`.moguya-data/` 或含密钥的设置文件提交到版本库。
- 大模型 / ComfyUI 地址由本机用户填写，请求由 Node 服务发起；不要将不可信输入接入公网服务。
