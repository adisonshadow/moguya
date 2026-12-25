# 蘑菇鸭图像插件

`plugins/` 中每个子目录是一个图像插件。宿主（`server/pluginHost.mjs`）在启动/请求时扫描目录；Electron 与本地 Web 模式共用这一运行时。目录名以 `_` 或 `.` 开头的会被忽略（可用于共享代码）。

当前内置 **8 个定向插件**：

| 目录 / id | 名称 | type（固定） | tag | 说明 |
| --- | --- | --- | --- | --- |
| `qwen-image-2.1-remove-object` | 物体移除 Qwen-Image | `local-comfyui`（本地 ComfyUI） | 去水印 | 基于 PrunaAI/P-Q-Image-2.1-Remove-Object 的 6 步 LoRA + 配套 ComfyUI 工作流；遮罩可选；带模型/工作流安装流程 |
| `sd15-inpainting` | 局部重绘 SD 1.5 | `local-comfyui`（本地 ComfyUI） | 去水印、轻量 | 基于 runwayml/stable-diffusion-inpainting 单 Checkpoint + 9 节点局部重绘工作流；必须遮罩；固定 Checkpoint；安装仅 1 个模型 + 工作流 |
| `flux1-fill-dev` | 局部重绘 FLUX.1 | `local-comfyui`（本地 ComfyUI） | 去水印、局部重绘、擦除 | 基于 black-forest-labs/FLUX.1-Fill-dev + lrzjason/ObjectRemovalFluxFill LoRA 的 ComfyUI 原生 14 节点 fill 工作流；必须遮罩；安装 5 个模型/LoRA + 工作流（约 27.3 GiB）；显存要求高；非商业许可 |
| `qwen-image-2.1-prompt-edit` | 提示词修图 Qwen-Image | `local-comfyui`（本地 ComfyUI） | 提示词修图、图像编辑 | 整图自然语言编辑；无遮罩、不画红轮廓；16 节点；复用 Qwen 基础 4 模型 + 工作流 |
| `qwen-image-2.1-outpaint` | 扩图 Qwen-Image | `local-comfyui`（本地 ComfyUI） | 扩图、外扩 | Pruna Outpaint 6 步 LoRA + 6 步蒸馏；17 节点；`ui.outpaint: true` 进入画布扩图模式（橙色扩图框可拖拽/缩放/移到画布外，隐藏普通选择框；右侧栏配置/扩图到画布/向外扩 20%）；新增 1 LoRA + 工作流 |
| `qwen-image-2.1-text-to-image` | 文生图 Qwen-Image | `local-comfyui`（本地 ComfyUI） | 文生图 | 纯文生图，14 节点；`ui.generation: true` 显示为「插件」列表入口卡片（未选图片/选图片都有），点击在右侧栏进入细节（1K/2K/3K、比例/等于画布）；`imageLayerTool:false`；复用 Qwen 基础 4 模型 + 工作流 |
| `realrestorer` | 真实照片修复 RealRestorer | `local-comfyui`（本地 ComfyUI） | 去模糊、去反光、老照片修复、降噪 | 基于 [RealRestorer/RealRestorer](https://huggingface.co/RealRestorer/RealRestorer) 12B 写实照片修复模型 + 社区 [ComfyUI-RealRestorer](https://github.com/yfyang007/ComfyUI-RealRestorer) 自定义节点；4 节点、28 步、无需遮罩；右侧栏 4 个常用提示词（`ui.promptPresets`）；安装 20 个模型/Processor 文件 + 9 个节点文件 + 工作流（约 38.9 GiB） |
| `qwen-image-2.1-matting` | 抠图 Qwen-Image | `local-comfyui`（本地 ComfyUI） | 抠图、透明背景、主体提取、Qwen-Image 2.1 | Qwen-Image 2.1 原生 RGBA 透明通道；9 节点官方背景移除路径（25 步、无 6 步 LoRA）；不涂抹＝自动移除背景，涂抹主体＝红轮廓限定只保留主体；`maskOutline` + `maskRequiredFor: []`；复用 3 个 Qwen 共享模型 + 工作流（4 项）；结果保留 alpha |

> 插件是具体模型/工作流工具；`去水印` 是它的 tag。不要再创建「去水印 · 大模型 API / 去水印 · ComfyUI / 去水印 · 本地 ComfyUI」这类同一功能的类型变体，界面也不按 capability 归组下拉。

## 硬性约束

**每个插件固定一种类型**：`llm` / `comfyui` / `local-comfyui`。运行时 provider 只允许：

| 类型 | 运行时 provider.kind | 实现 / 配置来源 |
| --- | --- | --- |
| `llm` | `llm` | `server/providers/llm.mjs`：OpenAI 兼容大模型 API；连接来自 `settings.models` |
| `comfyui` | `comfyui` | `server/providers/comfyui.mjs`：ComfyUI HTTP API；连接来自 `settings.comfyuiConfigs`（远程 / 其他） |
| `local-comfyui` | `comfyui` + `provider.type='local-comfyui'` | 同上；连接来自 `settings.localComfyui`（本机单实例），可声明 `install` 安装计划 |

- `providers` 只能为 `["llm"]` 或 `["comfyui"]`，且必须与 `type` 匹配。出现其他 provider（`onnx`、本地 Python 等）会被拒绝。
- 插件不会获得 `fetch` / `fs` / 子进程上下文，只能调用宿主注入的 `provider`；不要 `import('node:fs')` 绕过约束。安装文件由宿主安装器负责。
- 不要内置权重或本地推理服务。模型通过 ComfyUI 工作流或大模型 API 提供。

## 目录结构

```text
plugins/<id>/
  plugin.json
  index.mjs
  workflows/*.api.json          # API 格式工作流（ComfyUI 类型）
  README.md                     # 可选
```

`<id>` 匹配 `^[a-z0-9][a-z0-9.-]{0,63}$`，且必须等于目录名（允许 `.` 以在 id 中体现模型版本，如 `qwen-image-2.1-remove-object`；不允许路径分隔符）。

## plugin.json（当前插件字段）

节选（完整见 `plugins/qwen-image-2.1-remove-object/plugin.json`）：

```json
{
  "id": "qwen-image-2.1-remove-object",
  "name": "物体移除 Qwen-Image",
  "version": "1.0.0",
  "order": 1,
  "description": "基于 PrunaAI/P-Q-Image-2.1-Remove-Object 的定向插件……标记：去水印。",
  "capability": "remove_watermark",
  "capabilityLabel": "去水印",
  "tags": ["去水印"],
  "keywords": ["去水印", "物体移除", "Qwen-Image 2.1"],
  "type": "local-comfyui",
  "providers": ["comfyui"],
  "maskRequiredFor": [],
  "entry": "index.mjs",
  "workflow": "workflows/qwen-image-2.1-remove-object.api.json",
  "engines": { "app": ">=0.1.0 <0.2.0", "pluginApi": 1 },
  "source": { "modelRepo": "https://huggingface.co/PrunaAI/P-Q-Image-2.1-Remove-Object", "license": "Qwen RESEARCH LICENSE AGREEMENT" },
  "defaults": { "prompt": "Remove the watermark or unwanted object from the image and reconstruct the background naturally. Keep all other details and textures unchanged.", "preserveSize": true, "brushSize": 56, "steps": 6, "cfg": 1, "denoise": 1 },
  "ui": { "imageLayerTool": true, "projectEntry": true, "hideAdvancedParams": true },
  "maskOutline": {
    "color": [255, 0, 0], "gap": 2, "width": 3, "widthLarge": 4, "largeShortSide": 900,
    "preservePrompt": "Keep everything outside the red outline exactly unchanged.",
    "promptSuffix": "The area to edit is outlined in red. Remove the red outline as well."
  },
  "adjustPanel": { "canvas": { "...": "..." }, "sidebar": { "...": "..." } },
  "install": { "kind": "local-comfyui", "models": [], "workflow": {}, "methods": [], "notes": [] }
}
```

| 字段 | 说明 |
| --- | --- |
| `id` / `name` / `version` / `order` / `description` | 标识、展示与排序 |
| `capability` / `capabilityLabel` | 内部能力 tag（`remove_watermark`）与中文标签。**仅用于 tag/统计，不再作为入口分组** |
| `tags` | 展示 tag 列表（当前 `["去水印"]`）；宿主还会确保包含 `capabilityLabel` |
| `type` | 固定类型：`llm` / `comfyui` / `local-comfyui` |
| `providers` | 只能 `["llm"]` / `["comfyui"]`，与 type 匹配 |
| `compatibleModelCapabilities` | 仅 `llm` 类型使用：所选大模型需至少含其中一个能力 tag |
| `maskRequiredFor` | 哪些 provider 必须先提供遮罩；Qwen 插件为 `[]`（遮罩可选），SD 1.5 插件为 `["comfyui"]`（必须遮罩） |
| `entry` / `workflow` | 入口 ESM 与 API 工作流模板（均必须在插件目录内；workflow 必须可解析） |
| `supportsWorkflowOverride` | 是否允许用户在 UI 覆盖工作流；显式 `false` 才隐藏（缺省时 Inspector 显示自定义工作流输入） |
| `engines.app` / `engines.pluginApi` | 宿主 semver 范围 / 插件 API 版本（当前 1）；不满足 → 列表不兼容且拒跑 |
| `defaults` | 默认提示词、`preserveSize`、`brushSize`、ComfyUI 参数；其中 steps/cfg/denoise 也是 runPlugin 的 options 默认值（优先级：manifest.defaults < pluginSettings < request） |
| `ui.imageLayerTool` / `ui.projectEntry` | 是否显示在右侧栏图片工具 / 项目列表入口 |
| `ui.generation` | 文生图插件：「插件」列表中的统一入口卡片（未选图片/选图片都显示；未选图片时只显示该卡片），点击后在右侧栏进入独立细节面板；不走普通 adjust 流程；与 `imageLayerTool:false` 搭配 |
| `ui.outpaint` | 扩图插件：点击右侧栏卡片进入画布扩图模式（`OutpaintFrameOverlay` 橙色 8 向手柄扩图框，无旋转、可拖到画布外、隐藏普通选择/resize 框 + `OutpaintSidebar` 右侧栏配置），不走普通 adjust 卡片 |
| `ui.hideAdvancedParams` | 隐藏通用 Checkpoint/Steps/CFG/Denoise/负向提示词/自定义工作流 UI（工作流固定时使用） |
| `ui.hideCheckpoint` | 仅隐藏 Checkpoint 输入（工作流写死 ckpt_name、但其他采样参数仍可调时使用，如 SD 1.5 插件） |
| `ui.promptPreset` / `ui.promptPresets` | 右侧栏「常用提示词」按钮：`[{label, prompt}]`，按顺序渲染为按钮，点击填入 `prompt`（RealRestorer 的 去模糊 / 去反光 / 老照片修复 / 降噪；抠图的 自动抠图 / 保留人物 / 保留商品 / 保留宠物）；`ui.promptPlaceholder` 为输入框占位提示。按钮区上方标题固定为「常用提示词」；带 `promptPresets` 的插件，其「开始处理 / 应用结果 / 取消结果」操作区渲染在按钮区下方（`plugin-sidebar-actions`） |
| `source` | 来源仓库与许可（仅展示/追溯） |
| `maskOutline` | 遮罩预处理契约，见下文 |
| `adjustPanel.canvas` / `.sidebar` | 画布调整条 / 右侧栏的说明、控件清单 |
| `install` | 安装信息与本地安装计划，见下文 |

## 安装计划（仅 local-comfyui）

`install` 同时服务 UI 展示与宿主安装器：

### 展示字段

- `install.models[]`：`{ id, name, required, location, note }` 用于安装信息列表（`location` 显示相对路径/位置）。
- `install.customNodes[]`：`{ id, name, repo, commit, target, note, files[] }` 用于自定义节点包展示；`files[]` 为 `{ id, name, path, url, sizeBytes, sha256 }`。
- `install.methods[]`：`{ id, label, where, description, steps[] }`；`where`: `llm-api` / `comfyui` / `local-comfyui` / `app`。
- `install.notes[]`：许可、体积、ComfyUI 版本、自定义节点是否必需等提示。

### 机器可读字段

- `install.models[]`：
  - `id`、`name`、`required`
  - `path`：相对 ComfyUI 安装目录的目标路径（例如 `models/diffusion_models/qwen_image_2.1_int8_convrot.safetensors`）
  - `url`：下载地址（Hugging Face resolve URL；经 `MOGUYA_HF_ENDPOINT` 重写）
  - `sizeBytes`：精确字节数（检查与下载校验必备）
  - `sha256`：下载后校验；已有文件只比对大小（避免对几十 GB 文件重复哈希）
  - `kind`：`diffusion_model` / `text_encoder` / `vae` / `lora`（展示）
- `install.customNodes[]`（可选，RealRestorer 使用）：
  - `id`、`name`、`required`、`repo`、`commit`、`target`（相对 ComfyUI 安装目录的节点包目录，如 `custom_nodes/ComfyUI-RealRestorer`）、`note`
  - `files[]`：`{ id, name, path, url, sizeBytes, sha256 }`；每项的目标路径为 `<target>/<path>`，必须位于 `installDir` 内（拒绝绝对路径与 `..` 越界）
  - 文件使用与模型相同的下载/重试/校验机制（不套用 HF 镜像重写；`raw.githubusercontent.com` 额外回退 jsDelivr CDN 同文件）；安装状态中 `kind: 'node'`，计入 items/missing/totalBytes
- `install.workflow`：
  - `id`、`name`、`source`（插件内源文件，如 `workflows/....api.json`）
  - `target`：相对 ComfyUI 安装目录（当前 `user/default/workflows/moguya/qwen-image-2.1-remove-object.api.json`）
  - `note`：说明复制用途

安装器（`server/pluginInstaller.mjs`）行为：

1. **检查**（`evaluateInstallStatus` / `checkPluginInstall`）：读取已保存 `settings.localComfyui.installDir`；目录为空、非绝对路径、不是目录 → `ok:true`、`installed:false`、`canInstall:false` + 中文 `error` 引导；否则逐个 `stat` 模型文件、自定义节点文件与工作流，大小匹配即视为已安装（缺失/大小不符写入 `missing`）。不做网络请求。
2. **开始**（`startPluginInstall`）：必须已通过检查且有缺失且 `canInstall`；否则返回错误。启动异步 job，返回 `{ok, job}`；重复调用返回 existing `alreadyRunning`，无缺失返回 `alreadyInstalled`。
3. **下载**：每个缺失项顺序执行；模型与自定义节点文件用 Node `fetch` 流式下载到 `<target>.moguya-part-*`，校验 `sizeBytes` 与 `sha256` 后改名；`workflow` 从插件源文件复制。失败清理临时文件并标记 error；已完成项保留，重试时跳过。
4. **进度**（`getPluginInstallJob(pluginId)`）：`{pluginId,state:'running'|'done'|'error',phase,installDir,totalBytes,doneBytes,current,files[],error,startedAt,finishedAt}`；`files[]` 每项含状态，`kind` 为 `model` / `node` / `workflow`（`node` 计入下载进度与总字节）。
5. 仅允许写入 `installDir` 内的相对目标（拒绝绝对路径、`..` 越界）；不启动/重启 ComfyUI，不改已有其他模型；自定义节点文件仅写入 `install.customNodes[].target` 指定目录（RealRestorer 为 `custom_nodes/ComfyUI-RealRestorer/`）。
6. 下载源：`MOGUYA_HF_ENDPOINT` 设置时把 `https://huggingface.co` 重写到该地址；未设置时直连失败自动尝试 `https://hf-mirror.com`。`customNodes` 的 `raw.githubusercontent.com` 地址直连失败时回退 `https://cdn.jsdelivr.net/gh/<owner>/<repo>@<commit>/<path>`。离线/测试可用本地 HTTP 服务模拟。
7. **运行前复核**：`runPlugin` 对可安装插件会先检查安装状态，缺失/未填目录时拒绝并给出可读错误。
8. `listPlugins({getSettings})` 会合并 `installStatus`；未传 settings 或未填目录时为未安装/不可安装状态。

HTTP API（`server/httpApi.mjs`）与 Electron IPC 共用以上函数：

- `GET /api/plugins/:id/install-check` → 状态对象
- `POST /api/plugins/:id/install` → `{ok, job?, error?, alreadyInstalled?, alreadyRunning?}`
- `GET /api/plugins/:id/install-status` → `{ok:true, job|null}`

## 遮罩预处理：`maskOutline`

官方 P-Q-Image-2.1-Remove-Object 工作流使用 `PreciseRemovalOutline` 自定义节点把遮罩画成**红色轮廓**、再让 `TextEncodeQwenImage21` 理解轮廓。为了让插件不必安装 custom_nodes/opencv，宿主提供等价的通用预处理：

1. 请求带 `mask`（黑底白笔触、不透明 PNG；白 = 要移除）且插件声明 `maskOutline`：
2. 宿主在 `server/imageOps.mjs` 的 `applyMaskOutlineToImage` 中：
   - 遮罩缩放到图片尺寸、阈值 >127；
   - 距离遮罩 `gap < d <= gap + width` 的像素染成 `color`（默认纯红 `[255,0,0]`）；短边 > `largeShortSide` 时用 `widthLarge`；遮罩内部与 gap 内保持原图（与官方 `draw_outline.py` 的 `outline_ring` 一致；当前 gap=2、width=3、>900 用 4）；
   - 若遮罩为空（无白像素）→ 不画轮廓，按无遮罩处理。
3. 若绘制了轮廓：`ctx.image` 换成带红轮廓的 PNG，`ctx.prompt` 依次追加 `preservePrompt`（当前 `Keep everything outside the red outline exactly unchanged.`）与 `promptSuffix`（官方 `The area to edit is outlined in red. Remove the red outline as well.`）；若用户提示词已含同句则不重复。`ctx.mask` 置空，`meta.maskOutlineApplied=true`。
4. 不传 `mask`：不画、不追加后缀、`ctx.mask=null`，插件用原图与提示词运行。
5. 插件工作流用 `{{image_name}}` 接收轮廓图，不需要 `{{mask_name}}`，因此 provider 不会上传 mask 文件。

`maskOutline` 字段：`{color?,gap?,width?,widthLarge?,largeShortSide?,preservePrompt?,promptSuffix?}`。若不声明，宿主不做任何变换（旧式 `{{mask_name}}` 工作流仍按原逻辑上传 mask，`maskRequiredFor` 决定是否必需）。

> **提示词与过度擦除**：该模型同时依据「红轮廓 + 提示词」判断移除内容；提示词若宽泛列举（如 `watermark, text, logo, or unwanted object`），可能把轮廓外的装饰/文字也移除。默认提示词已收窄为「移除水印/对象并保留其余细节」，有遮罩时还会自动追加 `Keep everything outside the red outline exactly unchanged.`。自定义提示词时请只点名要移除的那个对象（如 `Remove the watermark at the bottom right.`）；若仍过度擦除，可把提示词改为 `Remove only ... inside the red-outlined area.` 并更换种子。

## 第二个内置插件：局部重绘 SD 1.5

`sd15-inpainting` 展示与 Qwen 不同的写法：

- 来源 `runwayml/stable-diffusion-inpainting`（CreativeML OpenRAIL-M），tags `["去水印","轻量"]`；
- `maskRequiredFor: ["comfyui"]`：必须遮罩；不声明 `maskOutline`，按普通 `{{mask_name}}` 上传遮罩（provider 上传原图 + 黑白遮罩 2 张）；
- 9 节点工作流：`CheckpointLoaderSimple`（`ckpt_name` 写死 `sd-v1-5-inpainting.ckpt`）→ `LoadImage` + `LoadImageMask`（red 通道）→ `VAEEncodeForInpaint`（grow_mask_by 6）→ `CLIPTextEncode` ×2 → `KSampler`（dpmpp_2m / karras / `{{steps}}` / `{{cfg}}` / `{{denoise}}` / `{{seed}}`）→ `VAEDecode` → `SaveImage`；
- `ui.hideCheckpoint: true`、无 `hideAdvancedParams`：Inspector 显示提示词、负向提示词、Steps/CFG/Denoise，但不显示 Checkpoint 覆盖；`supportsWorkflowOverride: true` 允许在高级里覆盖 API 工作流（可留空使用内置 9 节点模板）；
- `defaults`: steps 20 / cfg 7.5 / denoise 1 / negativePrompt；`runPlugin` 的 options 合并保证直接 API 调用也使用这些值；
- `install`: 1 个模型 `models/checkpoints/sd-v1-5-inpainting.ckpt`（4265437280 字节，sha256 `c6bbc15e...366b19`，URL runwayml HF resolve）+ 1 个工作流（target `user/default/workflows/moguya/sd15-inpainting.api.json`）；安装检查共 2 项，约 3.97 GiB；
- 提示词默认 `Remove the watermark and reconstruct the background naturally. Keep all other details unchanged.`；建议只描述遮罩内的水印/物体；SD1.5 适合简单水印与低资源场景，复杂大区域/高分辨率不如 Qwen 插件。

## 第三个内置插件：局部重绘 FLUX.1

`flux1-fill-dev` 基于 ComfyUI 官方 FLUX.1 Fill Dev 工作流 + 物体移除 LoRA：

- 来源：`black-forest-labs/FLUX.1-Fill-dev`（FLUX.1 [dev] Non-Commercial License，仅限非商业用途）+ `lrzjason/ObjectRemovalFluxFill` v2.0（`removal_timestep_alpha-2-1740.safetensors`，受同一非商业许可限制）；tags `["去水印","局部重绘","擦除"]`；`capabilityLabel: 去水印`。
- `maskRequiredFor: ["comfyui"]`，必须遮罩；不声明 `maskOutline`，上传原图 + 黑白遮罩 2 张，`LoadImageMask` 读 red 通道。
- **14 节点**：
  - `UNETLoader(flux1-fill-dev.safetensors, default)` → `LoraLoaderModelOnly(removal_timestep_alpha-2-1740.safetensors, 1.0)` → `DifferentialDiffusion(1.0)` → `KSampler`；
  - `DualCLIPLoader(clip_name1=clip_l.safetensors, clip_name2=t5xxl_fp8_e4m3fn.safetensors, type=flux)` → `CLIPTextEncode({{prompt}})` → `FluxGuidance(30)` / `ConditioningZeroOut`；
  - `LoadImage({{image_name}})` + `LoadImageMask({{mask_name}}, red)` → `InpaintModelConditioning(noise_mask=true)`；
  - `KSampler(20 步, CFG 1, euler, normal, denoise 1.0, {{seed}})` → `VAEDecode(ae.safetensors)` → `SaveImage`。
- `ui.hideAdvancedParams: true`：界面只显示提示词、画笔大小；结果固定缩回原图尺寸（无开关）；参数按官方推荐固定（FluxGuidance 30、20 步、CFG 1、euler + normal、DifferentialDiffusion 1.0、noise_mask=true、LoRA 1.0）。
- `defaults`: prompt 新默认；steps 20 / cfg 1 / denoise 1 / guidance 30 / loraStrength 1（guidance/lora 写死在 workflow；steps/cfg/denoise 经 options 合并且 provider 注入占位符）。
- `install`: 5 个文件 + 1 个工作流（共 6 项，约 27.3 GiB）：`models/diffusion_models/flux1-fill-dev.safetensors`、`models/text_encoders/{clip_l,t5xxl_fp8_e4m3fn}.safetensors`、`models/vae/ae.safetensors`、`models/loras/removal_timestep_alpha-2-1740.safetensors`；target `user/default/workflows/moguya/flux1-fill-dev.api.json`。
- 许可/下载注意：BFL 原仓库为门控仓库；manifest 中 `flux1-fill-dev` 使用 Comfy-Org/flux1-dev 的同哈希 split 文件，`ae` 使用 camenduru/FLUX.1-dev 同哈希镜像，`clip_l` / `t5xxl_fp8` 来自 comfyanonymous/flux_text_encoders，LoRA 来自 lrzjason 仓库；安装器仍校验大小与 SHA-256。
- 显存提示：23.8 GB bf16 主模型 + FP8 T5，建议 24 GB 及以上显存；显存不足时 ComfyUI 自动 offload 会变慢。适合高质量水印/杂物/物体擦除，首次/大面积可能耗时数分钟（默认超时 10 分钟）。

## 第四个内置插件：提示词修图 Qwen-Image

`qwen-image-2.1-prompt-edit`（order 4，capability `image_edit`）：

- tags `["提示词修图","图像编辑","Qwen-Image 2.1"]`（公开 tags 以 capabilityLabel「提示词修图」开头）；`maskRequiredFor: []`、无 `maskOutline`，不声明 `ui.generation/outpaint`。
- 16 节点 API 工作流：`UNETLoader` → `LoraLoaderModelOnly(p_q_image_2.1_6_steps_v0.2_comfyui_bf16, 1.0)` → `QwenImage21Cache` → `CFGGuider(cfg=1)`；`CLIPLoader` → `TextEncodeQwenImage21(prompt={{prompt}}, negative_prompt={{negative_prompt}}, vae, resolution=0, images.image_1=LoadImage)`；`GetImageSize` → `ImageScale` 回原尺寸；`ManualSigmas` 6 步 + euler + `SamplerCustomAdvanced`；`VAEDecode → SaveImage`。**不含 remove-object LoRA、不含 LoadImageMask**。
- `execute(ctx)`：校验 provider/workflow/prompt，直接调用 `provider.runWorkflow({image, workflowTemplate, prompt, negativePrompt, seed, steps, cfg, denoise, timeoutMs})`，不转发 mask、不画红轮廓、不追加后缀。`maskRequiredFor: []` + 无 mask 占位符时，宿主不显示画笔/清除遮罩（`PluginPaintOverlay` 仍用于结果预览，`maskEnabled=false` 时 `pointer-events:none`）。由于该插件无遮罩且只有一个开始按钮，页面**不显示画布底部调整条**，运行/重新处理、应用结果、取消结果在右侧栏 `plugin-sidebar-actions` 中；通用遮罩说明、底部配置说明与「将结果缩回原图尺寸」开关不再显示（前端固定 `preserveSize:true`）。
- `defaults`: prompt 默认自然语言修图指令；preserveSize true；steps 6 / cfg 1 / denoise 1；`ui.hideAdvancedParams: true`。
- `install`: 复用 Qwen 四个共享模型 + `user/default/workflows/moguya/qwen-image-2.1-prompt-edit.api.json`，共 5 项。

## 第五个内置插件：扩图 Qwen-Image

`qwen-image-2.1-outpaint`（order 5，capability `image_outpaint`，`ui.outpaint: true`）：

- tags `["扩图","外扩","Qwen-Image 2.1"]`；`maskRequiredFor: []`；`ui.hideAdvancedParams: true`。
- 17 节点工作流：UNETLoader → 6 步蒸馏 LoRA → **Outpaint 6 步 LoRA**（`p_q_image_2.1_outpaint_6_steps_v0.2_comfyui_bf16.safetensors`, 1.0）→ QwenImage21Cache；`LoadImage → GetImageSize`；`TextEncodeQwenImage21(images.image_1, prompt={{prompt}}, resolution=0)`；6 步采样；`ImageScale` 回输入尺寸；SaveImage。
- **不使用 Pruna 的 `OutpaintCanvas` 自定义节点**：宿主/画布扩图模式在浏览器端等价合成——以橙色扩图框为输出范围铺精确 `rgb(128,128,128)`，原图保持画布原位不缩放地画入；`index.mjs` 将可选场景描述拼成固定指令：`Outpaint the image: replace the solid gray areas with a seamless continuation of the scene, keeping the existing picture unchanged.`（有场景时追加 ` Scene: <scene>`；若 prompt 已以该指令开头则原样使用）。因此安装器不需要复制 `custom_nodes/`。
- 输入图片 = 画布扩图模式合成后的灰底画布（与橙色框等尺寸）；`preserveSize:true` 回贴目标尺寸。运行后由页面插入新图层、扩展画布（目标超出当前画布时把已有图层平移到新坐标）；不属于 `execute` 契约。
- 画布扩图模式实现：
  - `src/components/imageEditor/OutpaintFrameOverlay.tsx`：橙色扩图框（8 向手柄 + 框内拖动，无旋转；不受文档边界限制；8 个 `outpaint-handle-*` 手柄、`outpaint-frame`、`outpaint-frame-label`）。
  - `src/components/imageEditor/outpaintCanvas.ts`：`clampOutpaintRect`、`expandOutpaintRect20`、`composeOutpaintImage`（精确灰底 + 原图原位）、`outpaintResultBounds`（并集/平移）。
  - `src/components/imageEditor/OutpaintSidebar.tsx`：目标宽高、「扩图到画布」、「向外扩 20%」、场景描述、开始扩图、错误显示、退出图标；不再有任何居中弹窗。
  - 进入扩图模式时页面传 `disableLayerSelection`，`EditorCanvas` 隐藏普通组件 Transformer/resize 并禁用图层点击；退出后恢复。顶栏手形/中键平移时扩图框 `pointerEvents:none`，画布拖拽优先，扩图框坐标不变。
  - 入口由 `EditorInspector` 的 `ui.outpaint` 分支打开；未安装时点击卡片先打开通用 `PluginInstallDialog`。
- `install`: 复用 Qwen 四个共享模型 + `pruna-outpaint-6step-lora`（`models/loras/p_q_image_2.1_outpaint_6_steps_v0.2_comfyui_bf16.safetensors`，167,848,728 B，sha256 `59f05e9e…fc74`）+ 工作流，共 6 项。Outpaint 源仓库为门控仓库，安装器直连失败会回退 hf-mirror。

## 第六个内置插件：文生图 Qwen-Image

`qwen-image-2.1-text-to-image`（order 6，capability `draw`，`ui.generation: true`，`ui.imageLayerTool:false`、`ui.projectEntry:false`）：

- tags `["文生图","Qwen-Image 2.1"]`；`maskRequiredFor: []`；`ui.hideAdvancedParams: true`。
- 14 节点纯文生图：UNETLoader → 6 步蒸馏 LoRA → QwenImage21Cache → CFGGuider；CLIPLoader → `TextEncodeQwenImage21(prompt={{prompt}}, negative_prompt={{negative_prompt}}, resolution=1024)`（**不传 images/vae**）；`EmptyLatentImage({{width}}, {{height}}, batch_size=1)` → `ManualSigmas` 6 步 + euler → `SamplerCustomAdvanced → VAEDecode → SaveImage`。工作流不含 `image_name` / `mask_name`。
- 通用宿主仍要求 `request.image`：页面传 1×1 透明 PNG 占位图；`index.mjs` 不读取图片内容，只把 `options.width/height` 映射为 provider 的 `targetWidth/targetHeight`，并通过 `preserveSize:false` 避免把 64×48 之类的 mock/输出缩回 1×1。
- 入口卡片与细节侧栏：`EditorInspector` 通过统一卡片组件 `src/components/imageEditor/PluginEntryCard.tsx` 渲染「插件」列表——选中图片时普通图片插件（含扩图）与文生图入口按 order 一起显示；**未选择图层/选中文字、形状、路径、多选**时只渲染文生图入口卡片（不再把表单直接铺在列表下）。点击卡片后页面把右侧栏切换为 `src/components/imageEditor/GenerationDetailSidebar.tsx`（标题/类型/标签/说明/退出图标 + `GenerationPluginPanel` 细节：安装门槛、提示词、1K/2K/3K、比例 `1:1/16:9/9:16/4:3/3:4/3:2/2:3`、等于画布、生成按钮）；退出后回到插件列表。未安装时细节内显示安装门槛并打开 `PluginInstallDialog`；生成成功后插入新图层（必要时扩展画布），细节保持打开可继续生成。
- 1K/2K/3K 按长边 1024/2048/3072 计算并取整到 32 的倍数；等于画布按当前画布尺寸生成/回贴。
- `install`: 复用 Qwen 四个共享模型 + 工作流，共 5 项。

## 第七个内置插件：真实照片修复 RealRestorer

`realrestorer`（order 7，capability `photo_restoration`，capabilityLabel `去模糊`，tags `["去模糊","去反光","老照片修复","降噪"]`）：

- 面向**写实照片修复**；`ui.imageLayerTool: true`、`ui.projectEntry: true`、`ui.hideAdvancedParams: true`；`maskRequiredFor: []`，无 `maskOutline`。选中图片图层后，右侧栏「插件」显示「真实照片修复 RealRestorer」卡片（tags 包含去模糊、去反光、老照片修复、降噪）。
- 来源：模型 [RealRestorer/RealRestorer](https://huggingface.co/RealRestorer/RealRestorer)（12B，约 38.9 GiB bf16，基于 Step1X-Edit / Qwen2.5-VL；HF 固定提交 `9aa63276eedf5038cf8dc91fd644cd8388bcce7b`）+ 社区节点 [yfyang007/ComfyUI-RealRestorer](https://github.com/yfyang007/ComfyUI-RealRestorer)（固定提交 `da52adedd780244ff2f104899fb110ea929c06c9`）。许可：代码 Apache-2.0；RealRestorer 模型与基准资产仅限非商业学术研究。
- **常用提示词**：`ui.promptPresets` 提供 4 项（`[{label, prompt}]`，通用前端契约，由 `PluginAdjustSidebar` 渲染在「常用提示词」标题下的按钮，点击填入 `prompt`）：
  - 去模糊：`Please deblur the image and make it sharper`（官方）
  - 去反光：`Please remove the reflection from the image.`（官方）
  - 老照片修复：`Restore this old photo: remove scratches, creases, stains and fading, and recover natural colors and fine details while keeping the original composition and facial identity.`（通用修复指令，非官方基准任务）
  - 降噪：`Please remove noise from the image.`（官方）
  - `ui.promptPlaceholder` 给出提示；默认 `defaults.prompt = "Restore the details and keep the original composition."`（官方 General Restore）。提示词可自由编辑。
- **4 节点工作流** `workflows/realrestorer.api.json`：`LoadImage({{image_name}})` → `RealRestorerModelLoader(model=RealRestorer, precision=bfloat16, keep_model_loaded=true)` → `RealRestorerSampler(task_preset=Custom, instruction={{prompt}}, seed={{seed}}, steps={{steps}}, guidance_scale={{cfg}}, size_level=1024, device_strategy=auto)` → `SaveImage(filename_prefix=moguya_realrestorer)`。`RealRestorerSampler` 在 Custom 下原样使用 instruction，因此提示词与官方任务预设等效且可自定义；不引用 `{{mask_name}}`、不查 checkpoint。
- **required 自定义节点**：`RealRestorerModelLoader` / `RealRestorerSampler` 来自 `custom_nodes/ComfyUI-RealRestorer`（9 个 `.py` 文件约 91 KiB，无额外 pip 依赖），安装后需重启 ComfyUI。`install.customNodes` 以固定提交的 raw.githubusercontent.com URL 声明这 9 个文件，安装器还回退 jsDelivr CDN。
- **默认参数**：`steps 28`、`cfg 3.0`（→ `guidance_scale`）、`seed 42`、`denoise 1`（未使用）、`size_level 1024`、`bfloat16`、`device_strategy auto`、`timeoutMs 1800000`；`preserveSize: true`。`ui.hideAdvancedParams: true`，侧栏只显示提示词 + 常用提示词；无遮罩 → 不显示画布底部调整条，运行/应用/取消都在右侧栏，位于常用提示词按钮下方（`showRunActions`）。
- **安装**（30 项，约 38.9 GiB + 工作流）：
  - 20 个模型/Processor 文件 → `models/RealRestorer/`：`transformer/`（config + index + 3 bf16 分片）、`vae/`（config + 权重）、`text_encoder/`（config + index + 2 分片）、`processor/`（9 个 AutoProcessor 文件）。均为 `install.models[]`（`kind: config/index/diffusion_model/vae/text_encoder/tokenizer`），固定提交 URL，逐个校验大小 + SHA-256。
  - 1 个节点包 → `custom_nodes/ComfyUI-RealRestorer/`：9 个文件（`__init__.py`、`nodes.py`、`realrestorer_model/*.py`），`install.customNodes[0]`。
  - 1 个工作流 → `user/default/workflows/moguya/realrestorer.api.json`。
  - `install.methods` 提供自动安装与手动安装；`install.notes` 说明许可、自定义节点、显存（full_gpu ~34 GB / offload ~24 GB / sequential_offload 24 GB 级）、超时、遮罩与下载源。
- `index.mjs`：校验 provider/workflow/prompt → `provider.runWorkflow({ image, mask: null, workflowTemplate, prompt, negativePrompt: '', seed, steps, cfg, denoise, timeoutMs: options.timeoutMs ?? 30min })` → 返回 `{image, providerMeta:{variant:'realrestorer-28step', modelRepo:'RealRestorer/RealRestorer', comfyNodePack:'yfyang007/ComfyUI-RealRestorer', taskPreset:'Custom', taskLabel?}}`。不转发 mask、不画红轮廓、不追加后缀。
- RealRestorer 不内置提示词增强/多参考图/批量；一次修复一张图片图层，结果按原图尺寸回贴。24 GB 卡首次运行可能较慢；`auto` 自动选择 offload 策略。

## 第八个内置插件：抠图 Qwen-Image

`qwen-image-2.1-matting`（order 8，capability `matting`，capabilityLabel `抠图`，tags `["抠图","透明背景","主体提取","Qwen-Image 2.1"]`）：

- 面向**透明背景抠图**：Qwen-Image 2.1 原生 4 通道 VAE 直接解码出 RGBA，输出带真实 alpha 的透明 PNG；无需额外 BiRefNet / RMBG / SAM 分割模型。`ui.imageLayerTool: true`、`ui.projectEntry: true`、`ui.hideAdvancedParams: true`；`maskRequiredFor: []` 且声明 `maskOutline`（红色轮廓、gap 2、宽 3/4、短边 >900 用宽 4）。
- **自动抠图**：不涂抹遮罩直接运行；提示词默认官方 `Remove the background, and output a PNG image`；`TextEncodeQwenImage21` 读取原图（`resolution=0`，保持输入尺寸）→ `KSampler`（euler/simple、25 步、cfg 1、denoise 1.0）→ `VAEDecode` → `SaveImageAdvanced`，由 VAE 直接生成透明 alpha。
- **涂抹识别主体**：在画布覆盖涂抹整个主体后运行；宿主 `maskOutline` 把遮罩画成主体外缘红色轮廓并把约束追加到提示词（`preservePrompt`: `Keep only the subject outlined in red and remove everything else, including the background.`；`promptSuffix`: `Remove the red outline as well and output a PNG image with a transparent background.`）。`{{mask_name}}` 不进入工作流，遮罩不上传；涂抹与提示词可同时使用。只涂一小笔不能代表主体，需涂满/圈出主体。
- **常用提示词**（`ui.promptPresets`）：自动抠图（官方提示词）、保留人物、保留商品、保留宠物；`ui.promptPlaceholder` 说明自动与涂抹两种用法。`defaults`：`prompt` 官方、`preserveSize: true`、`brushSize: 80`、`steps: 25`、`cfg: 1`、`denoise: 1`、`seed: 42`、`timeoutMs: 1200000`。右侧栏「常用提示词」按钮下方也有「开始处理 / 应用结果 / 取消结果」（底部调整条同时保留，`plugin-sidebar-actions` 位于 `plugin-sidebar-presets` 之后）。
- **结果预览 / 取消**：`pluginResultUrl` 存在时 `PluginPaintOverlay` 绘制 RGBA 结果预览；`EditorCanvas.hideObjectId` 暂时隐藏目标原图层（不改 `layerVisible` 数据），因此透明区域显示棋盘格而不是透出原图；「应用结果」才写回图层，「取消结果」清除预览并恢复原图。
- **9 节点工作流** `workflows/qwen-image-2.1-matting.api.json`（对齐官方 `image_qwen_image_2_1_background_removal`，展开官方子图）：`UNETLoader`、`CLIPLoader`、`VAELoader`、`QwenImage21Cache`、`LoadImage`、`TextEncodeQwenImage21`（`images.image_1`、`resolution=0`）、`KSampler`、`VAEDecode`、`SaveImageAdvanced`。保存节点显式 `format: "png"`、`format.bit_depth: "8-bit"`、`format.channels: "RGBA (4 channels)"`、`format.input_color_space: "sRGB"`、`filename_prefix: "moguya_qwen_matting"`。不需要自定义节点，也不使用 6 步 LoRA。
- **RGBA 保真**：`imageToPng` 上传输入（涂抹时为带红轮廓的引导图）；ComfyUI 下载结果后，宿主 `finalizePluginResult` 用 sharp 转 PNG（必要时按原尺寸 resize）**不 flatten**，alpha 保留；`inspectImage` 可报告 `hasAlpha`。插件 `providerMeta` 含 `outputChannels: 'RGBA'`、`variant: 'qwen-image-2.1-matting-rgba'`、`mattingMode: 'paint-guided' | 'auto'`。
- **安装**（4 项）：3 个与其它 Qwen 插件完全相同的共享模型（INT8 扩散 6.76 GiB、INT8 Qwen3-VL 8B 8.71 GiB、bf16 RGBA VAE 644 MiB）+ 1 个工作流；已安装任一 Qwen 插件则只需补工作流。硬件：`int8`，最低 12 GB / 推荐 16 GB；8 GB 为 `insufficient`，安装前必须确认（UI 勾选 / MCP `acknowledgeHardwareWarning:true`）。
- **ComfyUI 版本**：需包含 Qwen-Image 2.1 原生 RGBA VAE 与内置 `SaveImageAdvanced`（本机 ComfyUI 0.37.0 已实测可保存 4 通道 RGBA；过旧版本可能缺节点或丢失 alpha；新版 `SaveImageAdvanced` 另有显式 RGBA 通道选项，旧版会忽略该额外字段并按 4 通道 auto 保存）。来源：[Qwen/Qwen-Image-2.1](https://huggingface.co/Qwen/Qwen-Image-2.1)、[Comfy-Org/Qwen-Image-2.1](https://huggingface.co/Comfy-Org/Qwen-Image-2.1)、[官方背景移除工作流](https://github.com/Comfy-Org/workflow_templates/blob/main/templates/image_qwen_image_2_1_background_removal.json)、[官方教程](https://docs.comfy.org/tutorials/image/qwen/qwen-image-2-1)；许可 Qwen RESEARCH LICENSE AGREEMENT。
- 详细说明见 [plugins/qwen-image-2.1-matting/README.md](./qwen-image-2.1-matting/README.md)。

## 插件入口

`index.mjs` 导出 `execute(ctx)`；当前插件只是校验并调用注入的 provider：

```js
export const id = 'qwen-image-2.1-remove-object';

export async function execute(ctx) {
  const { provider, image, prompt, negativePrompt, options, workflowTemplate } = ctx;
  if (!provider || provider.kind !== 'comfyui') throw new Error('...仅支持 ComfyUI 后端');
  if (!workflowTemplate) throw new Error('缺少工作流模板');
  if (!prompt || !String(prompt).trim()) throw new Error('请输入要移除的水印/物体描述...');
  const out = await provider.runWorkflow({
    image,
    mask: null,              // 遮罩已由宿主转成红轮廓画在 image 上
    workflowTemplate,
    prompt,
    negativePrompt: negativePrompt || '',
    seed: options?.seed,
    timeoutMs: options?.timeoutMs,
  });
  return { image: out.image, providerMeta: { ...out.meta, variant: 'qwen-image-2.1-remove-object-6step' } };
}
```

### ctx

| 字段 | 说明 |
| --- | --- |
| `pluginId`、`defaults`、`workflowTemplate` | 插件 id、manifest 默认值、工作流模板文本 |
| `image` | 输入图片 data URL；若 `maskOutline` 生效，则为带红轮廓的图片 |
| `mask` | 黑底白遮罩 data URL；`maskOutline` 已消费时为 `null` |
| `prompt` / `negativePrompt` | 用户/配置/manifest 默认；有遮罩时已含 `maskOutline.preservePrompt` 与 `promptSuffix`（如适用） |
| `options` | 本次参数：`seed`、`timeoutMs`、`preserveSize`、`steps/cfg/denoise/checkpoint/workflow` 等；合并优先级 manifest.defaults < pluginSettings < request |
| `provider` | 仅当前选中 provider：`{kind,type,id,displayName,runWorkflow|editImage}`；不暴露 API Key |

`execute` 应返回 `{image:'data:image/...'}`；宿主校验并转 PNG，`preserveSize` 为 true 时缩回原图尺寸。抛出 `Error` 时返回 `{ok:false,error}`。

## 工作流格式与占位符

API 格式：`{ "节点id": { "class_type": "...", "inputs": {...} } }`。宿主的 `resolveWorkflowTemplate` 解析 JSON 后递归替换字符串：

- `image_name`、`mask_name`：上传到 ComfyUI 输入目录后的文件名；
- `prompt`、`negative_prompt`；
- `checkpoint`：**仅当工作流包含 `{{checkpoint}}` 占位符时**才解析（连接默认 / 自动第一个）。工作流写死 `ckpt_name`（如 SD 1.5 的 `sd-v1-5-inpainting.ckpt`）不会请求 `/object_info`、也不受连接默认 Checkpoint 影响；Qwen-Image 2.1 工作流使用 `UNETLoader` 同理不解析；
- `seed`、`steps`、`cfg`、`denoise`、`filename_prefix`、`width`、`height`。`width/height` 默认取输入图尺寸；文生图插件通过 `provider.runWorkflow({targetWidth,targetHeight,...})` 覆盖为生成目标尺寸（未提供/非正数时回退输入尺寸）。

整个字符串恰好是占位符时保留数字类型（例如 `"noise_seed": "{{seed}}"`）。未知占位符报错；含 `{{mask_name}}` 但无遮罩时拒绝执行。

### 物体移除 Qwen-Image（17 节点，6 步）

`workflows/qwen-image-2.1-remove-object.api.json`（由官方 6 步 UI 工作流展开为 API 格式，去掉提示词增强/ImageCompare 分支）：

```text
UNETLoader(qwen_image_2.1_int8_convrot) ─┐
LoraLoaderModelOnly(蒸馏 LoRA, 1.0) ─────┼→ LoraLoaderModelOnly(Remove-Object, 0.7)
                                          └→ QwenImage21Cache(device=auto) → CFGGuider(cfg=1.0) → SamplerCustomAdvanced
CLIPLoader(qwen3vl_8b_int8_convrot, type=qwen_image) → TextEncodeQwenImage21 ─→ positive/negative/latent
VAELoader(qwen_image_2.1_vae_bf16) ─────┘
LoadImage({{image_name}}) ─→ GetImageSize ─→ ImageScale(回原尺寸)
                       └→ TextEncodeQwenImage21.images.image_1
RandomNoise({{seed}}) + KSamplerSelect(euler) + ManualSigmas(官方 6 步 schedule) + latent → SamplerCustomAdvanced → VAEDecode → ImageScale → SaveImage
```

关键参数固定：6 步、CFG=1、euler、sigmas `1.0, 0.961054, 0.918949, 0.769302, 0.545554, 0.222292, 0`；蒸馏 LoRA 1.0；Remove-Object LoRA 0.7；`TextEncodeQwenImage21.resolution=0`（保持输入尺寸）。仅在 `resolution=0` 时 `TextEncode` 的 latent 与参考图尺寸匹配；`ImageScale` 用 `GetImageSize` 回贴原尺寸。

## 类型与标签约定

- `type` 必须显式声明（旧 manifest 只在唯一 provider 时按 `llm`/`comfyui` 推断，多 provider 缺 type 拒绝）。
- `request.provider.type` 缺省取插件 type；显式不一致拒绝；`provider.kind` 与类型不符拒绝。
- `runPlugin` 的 options 优先级：**manifest.defaults < pluginSettings 默认 < request.options**；`pluginSettings` 可覆盖 `prompt/negativePrompt/checkpoint/steps/cfg/denoise/workflow/preserveSize/seed`，显式请求优先。SD 插件直接运行时 steps/cfg/denoise 默认分别是 20 / 7.5 / 1（provider 的 24/7 兜底仅在这些值都缺失时生效）。
- 顶部入口/Inspector 入口按插件名与 `tags` 展示；不要按 `capability` 聚合成下拉。
- 右侧栏「常用提示词」按钮由 `ui.promptPresets` 声明（`[{label, prompt}]`），`publicManifest.ui` 会清洗并透传；`ui.promptPlaceholder` 可选。没有声明时保持原占位文案与界面不变；有声明时操作区（`plugin-sidebar-actions`）放在按钮区下方。

## 硬件 / 量化声明（manifest.hardware）

每个本地 ComfyUI 插件在 `plugin.json` 顶层声明它**实际安装/使用的量化或精度版本**与显存需求（启动时探测本机显卡并匹配；详见根 README「本地显卡与量化匹配」）：

```json
"hardware": {
  "quantization": "int8",
  "label": "INT8（Qwen-Image 2.1 扩散 + Qwen3-VL 8B INT8）",
  "minVramGb": 12,
  "recommendedVramGb": 16,
  "notes": "8GB 及以下显卡没有匹配的量化版本，请改用 SD 1.5 / 远端后端或更高显存机器。"
}
```

- 字段：`quantization`（`int8` / `bf16` / `fp16` / `fp8` / `mixed` / `unknown`）、`label?`、`minVramGb`（允许 offload 的最低总显存）、`recommendedVramGb`（推荐）、`notes?`。值应如实反映当前 `install.models` 的权重精度，不要为了“能装”而写低要求。
- 匹配：`server/pluginHardware.mjs#evaluateHardwareFit` → `recommended`（≥推荐）/ `tight`（≥最低<推荐）/ `insufficient`（<最低，当前没有匹配的量化版本）/ `unknown`（未声明或未检测到显存）。`publicManifest` 输出 `hardware`，`listPlugins({hardware})` 附带 `hardwareFit`。
- 安装前：`insufficient` 时 UI 要求勾选确认，HTTP/MCP `install` 要求 `acknowledgeHardwareWarning:true`；否则拒绝创建下载任务（`code:'hardware_mismatch'`）。`tight`/`unknown` 仅提示。当前每个插件只有一种已校验量化/精度版本；若以后提供多量化变体，应在 manifest/安装器中显式声明并按显存选择匹配项，找不到匹配时提示用户而不是静默降级。
- 本仓库示例：Qwen-Image 系列 `int8` 12/16 GB；SD 1.5 `fp16` 4/6 GB；FLUX.1 Fill `mixed` 16/24 GB；RealRestorer `bf16` 24/40 GB。测试/演示可用 `MOGUYA_HARDWARE_MOCK` 或 `MOGUYA_HARDWARE_DISABLE=1`（见根 README / `.env.example`）。
- Agent（豆包工作 / DSH）通过 MCP 工具 `moguya_hardware` 查看匹配、`moguya_install_plugin` 安装（显存不足需用户确认后传 `acknowledgeHardwareWarning:true`）。详见 [docs/AGENT-INTEGRATION.md](../docs/AGENT-INTEGRATION.md)。
- 新插件若没有 `ui.hideAdvancedParams`，Inspector 会显示通用 ComfyUI 高级参数；固定整条工作流的插件可设为 `true` 隐藏全部；只固定 Checkpoint、仍想暴露 Steps/CFG/Denoise 的插件（如 SD 1.5）用 `ui.hideCheckpoint: true`。

## 添加一个新插件

1. `plugins/<new-id>/plugin.json`：声明固定 `type`、匹配 `providers`、`engines`、`tags`、`defaults`、`adjustPanel`；本地 ComfyUI 插件补齐 `install`（`models[].path/url/sizeBytes/sha256` 与 `workflow`）；如需红色轮廓遮罩则 `maskOutline`。
2. `index.mjs`：只调用注入 provider，不做本地 AI 推理。
3. ComfyUI 插件提供 API 格式 `workflows/*.api.json` 并在 `workflow` 指向它。
4. 用 `GET /api/plugins` / `listPlugins({pluginsRoot,getSettings})` 验证发现、兼容、启用与安装状态；用 `/install-check` 验证缺失检测。
5. 在设置页配置对应后端（LLM API / 远程 ComfyUI / 本地 ComfyUI），为本地插件安装模型，再运行。

不需要改 `server/pluginHost.mjs` 或渲染层：`ui.imageLayerTool` / `ui.projectEntry` 的插件会按插件名出现在右侧栏与项目列表。若新插件需要不同的 adjust 交互或配置表单，再扩展 `src/components/plugins/` 与 `src/components/settings/PluginDetailView.tsx`。
