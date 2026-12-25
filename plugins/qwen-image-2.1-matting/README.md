# 抠图 Qwen-Image（qwen-image-2.1-matting）

`qwen-image-2.1-matting` 是蘑菇鸭的第 8 个内置插件，面向**透明背景抠图**：自动移除背景并输出带真实 alpha 通道的 PNG；也可以先在画布上涂抹整个主体，让模型只保留涂抹识别出的主体。tags：**抠图、透明背景、主体提取、Qwen-Image 2.1**。

> 结论：Qwen-Image 2.1 确实可以**原生输出 RGBA 透明 PNG**。官方 ComfyUI 的 `image_qwen_image_2_1_background_removal` 工作流使用 4 通道 VAE 解码，再经 `SaveImageAdvanced(format.channels = RGBA (4 channels))` 写入 alpha；不需要先出图再跑一次外部抠图模型。**本机 ComfyUI 0.37.0 + 真实 Qwen-Image 2.1 权重已实跑验证**：红底主体（官方 `angry_broccoli.png`）得到干净的透明背景抠图（详见「验证」）。

## 来源与许可

- 模型：[Qwen/Qwen-Image-2.1](https://huggingface.co/Qwen/Qwen-Image-2.1)（7B，原生 2K、原生 RGBA、最多 10 图编辑）
- ComfyUI 权重：[Comfy-Org/Qwen-Image-2.1](https://huggingface.co/Comfy-Org/Qwen-Image-2.1)
- 官方工作流：[image_qwen_image_2_1_background_removal.json](https://github.com/Comfy-Org/workflow_templates/blob/main/templates/image_qwen_image_2_1_background_removal.json)
- 官方教程：[Qwen-Image-2.1：ComfyUI 文生图、图像编辑与 2K 输出](https://docs.comfy.org/tutorials/image/qwen/qwen-image-2-1)（Alpha channel output / 移除背景）
- 发布说明：[Qwen-Image-2.1：小模强效，创改一体](https://qwen.ai/blog?id=qwen-image-2.1)
- 许可：**Qwen RESEARCH LICENSE AGREEMENT**（Qwen-Image-2.1 模型与衍生作品）；使用/分发前请阅读原仓库 LICENSE / NOTICE。

## 两种用法：自动抠图 / 涂抹识别主体

同一个插件、同一个 9 节点工作流、同一套共享模型：

| 模式 | 操作 | 宿主行为 | 提示词（基础 + 追加） |
| --- | --- | --- | --- |
| **自动抠图**（默认） | 选中图片图层 → 右侧栏「抠图 Qwen-Image」→ 直接开始处理，不涂抹 | 不加工图片 | 官方 `Remove the background, and output a PNG image` |
| **涂抹识别主体** | 在画布上**覆盖涂抹整个主体**（不是只点一小笔）→ 开始处理 | 宿主 `maskOutline` 把遮罩画成主体外缘的红色轮廓（红框），并把约束追加到提示词；遮罩不上传为文件 | 基础提示词 + `Keep only the subject outlined in red and remove everything else, including the background.` + `Remove the red outline as well and output a PNG image with a transparent background.` |

- 涂抹路径由宿主现有的通用 `maskOutline` 机制实现（与物体移除 Qwen-Image 相同：gap 2、宽 3/4、短边 >900 用宽 4、颜色纯红）。遮罩白笔触覆盖主体后，红轮廓沿主体边界绘制；**请涂满整个主体**，不要只画一条线。可以「清除遮罩」后重涂。
- 不涂抹时，模型直接根据原图 + 指令移除背景；这就是 Qwen-Image 2.1 的**原生主体提取**，等价于自动分割，不需要再安装 BiRefNet / RMBG / SAM 等分割模型，也**不增加额外模型下载**。
- 需要更精确指定保留对象时，可点右侧栏「常用提示词」中的「保留人物 / 保留商品 / 保留宠物」（会替换提示词），或自行改写提示词；**涂抹与提示词可以同时使用**。只靠提示词时若主体不明确（多人、多个物体），建议涂抹或写明保留对象。
- **结果预览 / 应用 / 取消**：处理完成后画布**直接显示 RGBA 抠图结果**（预览期间目标原图层在画布中暂时隐藏，透明区域显示棋盘格，不会透出原图）；此时尚未写回项目。点「应用结果」才写回图层并记入撤销历史；点「取消结果」回到抠图前原图，可重新涂抹/运行。右侧栏「常用提示词」按钮下方与画布底部调整条都提供这些操作（另有「重新处理」）。
- 未涂抹遮罩时 `maskRequiredFor: []` 不会阻止运行；插件在工作流里**不引用 `{{mask_name}}`**，因此无遮罩也能运行。

## 工作流（9 节点）

`workflows/qwen-image-2.1-matting.api.json` 对齐官方背景移除模板（官方模板用子图封装，这里展开为纯 API 节点；无需自定义节点）：

```text
LoadImage({{image_name}})
UNETLoader(qwen_image_2.1_int8_convrot.safetensors)
CLIPLoader(qwen3vl_8b_int8_convrot.safetensors, type=qwen_image)
VAELoader(qwen_image_2.1_vae_bf16.safetensors)
QwenImage21Cache(model=UNET, device=auto, dtype=default)
TextEncodeQwenImage21(clip=CLIP, vae=VAE, prompt={{prompt}}, negative_prompt={{negative_prompt}},
                      resolution=0, images.image_1=LoadImage)
KSampler(model=Cache, positive/negative=TextEncode[0/1], latent_image=TextEncode[2],
         seed={{seed}}, steps={{steps}}, cfg={{cfg}}, sampler_name=euler, scheduler=simple, denoise=1.0)
VAEDecode(samples=KSampler, vae=VAE)          # Qwen-Image 2.1 VAE 解码出 4 通道
SaveImageAdvanced(images=VAEDecode, filename_prefix=moguya_qwen_matting, format=png,
                  format.bit_depth=8-bit, format.channels="RGBA (4 channels)", format.input_color_space=sRGB)
```

- 参数：默认 **25 步**、`euler` / `simple`、`cfg 1`、`denoise 1.0`、`resolution 0`（保持输入尺寸，不额外缩放；超大图更慢/更占显存）；`ui.hideAdvancedParams: true`。
- 与其它 Qwen 插件的区别：**不使用 6 步蒸馏 LoRA**，走官方背景移除的 25 步路径，所以没有 `LoraLoaderModelOnly`；模型下载只有 3 个共享文件，而不是 4 个。
- 输入图会经宿主 `imageToPng` 上传；带遮罩时上传的是绘制了红轮廓的引导图。
- 结果由宿主 `finalizePluginResult` 校验并转为 PNG（`preserveSize:true` 时缩回原图尺寸）；`sharp → .png()` 保留 alpha，不 flatten。插件返回 `providerMeta.outputChannels = 'RGBA'`，`mattingMode = 'paint-guided' | 'auto'`。
- 默认超时 20 分钟（`defaults.timeoutMs = 1200000`）。

## 安装

`local-comfyui` 插件，安装计划共 **4 项**：

1. **3 个共享模型**（与其他 Qwen-Image 2.1 插件完全相同，已安装任一 Qwen 插件则直接复用）
   - `models/diffusion_models/qwen_image_2.1_int8_convrot.safetensors`（约 6.76 GiB，INT8）
   - `models/text_encoders/qwen3vl_8b_int8_convrot.safetensors`（约 8.71 GiB，INT8）
   - `models/vae/qwen_image_2.1_vae_bf16.safetensors`（约 644 MiB，RGBA 4 通道 VAE）
2. **1 个工作流** → `user/default/workflows/moguya/qwen-image-2.1-matting.api.json`

- 合计：未安装过 Qwen 系列时约 17.3 GB + 工作流；已安装过则只需补工作流。
- 自动安装：填写「配置 → 本地 ComfyUI → 安装目录」→ 插件详细配置或画布右侧栏「安装检查」→ 确认缺失项 → 下载并校验。支持 `MOGUYA_HF_ENDPOINT` 镜像与 hf-mirror 兜底；不会启动/重启 ComfyUI。
- **ComfyUI 版本**：需要包含 Qwen-Image 2.1 原生 RGBA VAE 支持与内置 `SaveImageAdvanced` 节点的 ComfyUI。**本机 ComfyUI 0.37.0 已实测**：`SaveImageAdvanced` 接受本工作流的 `format.*` 输入，4 通道 IMAGE 输出为 4 通道 PNG（alpha=0 的透明像素保留）；0.37.0 尚无 `format.channels` 字段时会忽略该额外键并按 auto 保存 4 通道，新版则可用它显式强制 RGBA。过旧版本会报 `SaveImageAdvanced` 不存在或 alpha 丢失；不需要自定义节点。
- **显卡**：`int8`，最低 12 GB / 推荐 16 GB；本机 RTX 5060 Laptop 8 GB 为 `insufficient`，安装前 UI 会要求勾选确认，MCP/HTTP 需要用户确认 `acknowledgeHardwareWarning:true`。8 GB 没有更低量化版本可匹配；`tight` 时可能 offload、较慢。

## 与旧「抠图」入口的关系

- 这是一个按插件名出现的**定向本地 ComfyUI 插件**：选中图片图层 → 右侧栏「插件」→「抠图 Qwen-Image」；与旧图片工具里的「AI 抠图」（仅 LLM API，入口当前隐藏）互不影响。
- 旧 `POST /api/matte` 仍保留；新插件走通用 `/api/plugins/qwen-image-2.1-matting/run`（或 MCP `moguya_edit_image`）。
- 通过 MCP 调用：`moguya_edit_image({ pluginId: 'qwen-image-2.1-matting', imagePath: '...' })` 自动抠图；带遮罩时传 `maskPath`（黑底白笔触，白色=保留主体；宿主画红轮廓）。MCP 说明见 `docs/AGENT-INTEGRATION.md`。

## 限制与提示

- 抠图是**生成式重绘**：alpha 由 Qwen-Image 2.1 直接生成，并非像素级精确的确定性 mask；复杂发丝、半透明材质、遮挡边缘、主体上有背景色时可能不完美。需要精确保留某对象时优先涂抹主体并写清保留对象。
- 官方工作流默认 `resolution=0` 保持输入尺寸；大图（如 4K）耗时和显存会显著上升。8 GB/12 GB 环境可能很慢或 OOM；建议 16 GB 以上或先缩小输入图。
- 结果是 RGBA PNG：编辑器中透明区域会透出画布/下方图层；导出 PNG 会保留 alpha；导出 JPEG 会按 JPEG 能力丢失透明通道。
- 许可提醒：Qwen-Image-2.1 权重遵循 Qwen RESEARCH LICENSE AGREEMENT；商用前请阅读并遵守原许可。

## 验证

### 自动化（mock / 浏览器 E2E）

- `tests/matting.test.mjs`（9 用例）：插件契约、4 项安装计划、9 节点工作流（含 RGBA 保存参数）、无遮罩自动模式（透明 PNG alpha 保留、尺寸）、涂抹模式（红轮廓 + 提示词追加、无 mask 上传、alpha 保留）、preserveSize、空提示词/错误 provider、安装器端到端（空目录 4 项；只装共享模型时只缺工作流）等。
- `tests/e2e.web.mjs`：8 插件列表/硬件面板/安装确认（8 GB 下 `insufficient` 需勾选）；安装后卡片与插件入口；自动抠图与涂抹主体两条路径的 RGBA 结果落盘/透明像素/回贴尺寸。详见 `tests/README.md`。

### 真实 ComfyUI 实跑（本机 ComfyUI 0.37.0，RTX 5060 Laptop 8 GB，2026-12-25）

直接使用本插件**同一份** `workflows/qwen-image-2.1-matting.api.json` 提交本机 ComfyUI（仅使用已存在的 3 个共享模型；未下载新模型；属于技术验证，不等同于浏览器 E2E 的 App 安装流程）：

1. **SaveImageAdvanced RGBA 保存链路**：`LoadImage → JoinImageWithAlpha` 构造 4 通道 IMAGE → `SaveImageAdvanced`（与本工作流完全相同的 `format.*` 输入，含 0.37.0 尚无的 `format.channels` 额外键）→ 输出 64×48 PNG：`channels=4`、`hasAlpha=true`，左半 alpha=255、右半 alpha=0。0.37.0 会忽略该额外键并按 4 通道 auto 保存；新版可显式强制 RGBA。探针输入/输出已清理。
2. **自动抠图（官方示例）**：输入官方 `angry_broccoli.png` + 官方提示词 `Remove the background, and output a PNG image`（seed 42、25 步、euler/simple、cfg 1）→ **成功，约 118 秒**；输出 896×1152 RGBA PNG（`channels=4`、`hasAlpha=true`），红色背景被移除为全透明（alpha≈0/1 约 59 万像素），主体完整保留。黑底合成见 `test-results/realrestorer/07-real-broccoli-on-black.png`。
3. **涂抹主体**：用主体轮廓生成黑底白遮罩 → 宿主 `applyMaskOutlineToImage` 画红色轮廓 → 追加 `preservePrompt` + `promptSuffix` → 同一工作流 → 成功约 118 秒，896×1152 RGBA 透明抠图，背景移除、主体保留；边缘局部可能残留轻微红边/背景反光（生成式重绘局限）。
4. **难例（重要）**：对 Qwen 生成的雪景窗台橘猫 `QwenImage21_full_00002.png`（复杂背景、低对比、窗格/雪），无论官方提示词还是保留猫的提示词，都**没有干净抠出**（全透明像素仅约 0.1%–0.4%，大量半透明、背景仍有残留）。生成式抠图不是可靠分割器：复杂/低对比背景、发丝/半透明/遮挡边缘可能不理想；此时应涂抹整个主体并写清保留对象，或更换对比更明显的图片，必要时使用传统分割工具。

真实生成均为直接 `POST /comfyui/prompt`；App 内运行/安装门槛仍由 `matting.test.mjs` 与 E2E 的 mock 覆盖。实跑输出保存在 `test-results/realrestorer/07-*.png`（gitignored）；ComfyUI 的 input/output 中探针文件已清理。本机 8 GB 虽实测可跑通 1024/896 级 25 步（约 2 分钟、ComfyUI 自动 offload），但显存指导仍为最低 12 GB / 推荐 16 GB，安装前按 `insufficient` 要求确认；更大图、并发或与其它插件同时运行可能 OOM。
