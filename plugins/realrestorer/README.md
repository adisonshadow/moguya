# 真实照片修复 RealRestorer

`realrestorer` 是蘑菇鸭的第 7 个内置插件，面向**写实照片修复**：去模糊、去反光、老照片修复、降噪。选中图片图层后，右侧栏「插件」下会出现「真实照片修复 RealRestorer」卡片（tags：去模糊、去反光、老照片修复、降噪）。

- 模型：[RealRestorer/RealRestorer](https://huggingface.co/RealRestorer/RealRestorer)（12B，基于 Step1X-Edit / Qwen2.5-VL；约 38.9 GiB，bf16）
- 论文：[RealRestorer: Towards Generalizable Real-World Image Restoration with Large-Scale Image Editing Models](https://arxiv.org/abs/2603.25502)
- 官方仓库：[yfyang007/RealRestorer](https://github.com/yfyang007/RealRestorer)
- ComfyUI 节点：[yfyang007/ComfyUI-RealRestorer](https://github.com/yfyang007/ComfyUI-RealRestorer)（固定提交 `da52adedd780244ff2f104899fb110ea929c06c9`）
- 许可：代码 Apache-2.0；**RealRestorer 模型与基准资产仅限非商业学术研究**（non-commercial academic research only），底模 Step1X-Edit / Qwen2.5-VL 遵循各自原始许可。

## 使用

1. 在画布中选中一张图片图层 → 右侧栏「插件」→「真实照片修复 RealRestorer」。
2. 在右侧栏选择常用提示词（去模糊 / 去反光 / 老照片修复 / 降噪），或自行填写修复指令（英文或中文均可）；「开始处理」位于常用提示词按钮下方。
3. 点击开始处理；完成后应用结果，结果按原图尺寸回贴到同一图层。

不使用遮罩（`maskRequiredFor: []`）——整张照片交给 RealRestorer 修复。写实修复可能对未提及细节产生轻微生成式变化；若需严格局部修改，请使用遮罩类插件（物体移除 / 局部重绘）。

### 常用提示词

| 任务 | 提示词 | 来源 |
| --- | --- | --- |
| 去模糊 | `Please deblur the image and make it sharper` | RealRestorer 官方任务提示词 |
| 去反光 | `Please remove the reflection from the image.` | RealRestorer 官方任务提示词 |
| 老照片修复 | `Restore this old photo: remove scratches, creases, stains and fading, and recover natural colors and fine details while keeping the original composition and facial identity.` | 通用修复指令（非官方基准任务） |
| 降噪 | `Please remove noise from the image.` | RealRestorer 官方任务提示词 |

默认提示词为官方 General Restore 指令：`Restore the details and keep the original composition.`

`index.mjs` 把右侧栏提示词原样作为 ComfyUI 节点的 `instruction`，`task_preset` 固定为 `Custom`（Custom 下节点直接使用 instruction；传入官方任务提示词与选择对应预设等效）。这样用户可以自由改写提示词，且不需要宿主扩展参数。

## 工作流

`workflows/realrestorer.api.json`（4 节点）：

```text
LoadImage({{image_name}}) ──────────────────────────────┐
RealRestorerModelLoader(model=RealRestorer,            │
  precision=bfloat16, keep_model_loaded=true) ── RR_Model┤
                                                        ▼
RealRestorerSampler(task_preset=Custom, instruction={{prompt}}, seed={{seed}},
  steps={{steps}}, guidance_scale={{cfg}}, size_level=1024, device_strategy=auto)
                                                        │
                                                        ▼
SaveImage(filename_prefix=moguya_realrestorer)
```

- `steps` 默认 28、`cfg`（映射为 `guidance_scale`）默认 3.0、`seed` 默认 42，均为 RealRestorer 论文推荐默认值。`ui.hideAdvancedParams: true`，右侧栏只显示提示词与常用提示词；开始处理 / 应用结果 / 取消结果位于常用提示词按钮下方（不显示画布底部调整条）。
- `size_level=1024`：RealRestorer 节点内部把输入按 1024×1024 面积等比缩放处理，再缩回原尺寸；宿主 `preserveSize` 再保证图层尺寸不变。
- `device_strategy=auto`：节点按显存自动选择 full_gpu（>40 GB）/ offload_to_cpu（>26 GB）/ sequential_offload（24 GB 级）。1024 / bf16 / 28 步下峰值显存约 34 GB（full_gpu）或 24 GB（offload）。
- 默认超时 30 分钟（24 GB 显卡 sequential_offload 首次运行可能超过 10 分钟）。
- 插件只调用宿主注入的 ComfyUI provider，不做本地推理；`maskRequiredFor: []`、无 `maskOutline`、不发送遮罩。

## 安装

插件是 `local-comfyui` 类型，安装计划包含三部分（共 30 项，约 38.9 GiB + 工作流）：

1. **20 个模型/Processor 文件** → `models/RealRestorer/`
   - `transformer/`：`config.json`、权重索引、3 个 bf16 分片（约 24.9 GB）
   - `vae/`：`config.json`、`diffusion_pytorch_model.safetensors`（约 320 MiB）
   - `text_encoder/`：`config.json`、权重索引、2 个分片（Qwen2.5-VL-7B，约 15.4 GiB）
   - `processor/`：Qwen2.5-VL AutoProcessor 的 9 个配置/分词器文件
   - 全部来自 HF 固定提交 `9aa63276eedf5038cf8dc91fd644cd8388bcce7b`，逐个校验大小与 SHA-256；支持 `MOGUYA_HF_ENDPOINT` 与 hf-mirror 兜底。
2. **9 个自定义节点文件** → `custom_nodes/ComfyUI-RealRestorer/`
   - `__init__.py`、`nodes.py`、`realrestorer_model/{__init__,components,dit,layers,pipeline,scheduler,weight_loader}.py`
   - 来自 `yfyang007/ComfyUI-RealRestorer` 固定提交 `da52adedd780244ff2f104899fb110ea929c06c9`（约 91 KiB，无额外 pip 依赖）；安装器从 raw.githubusercontent.com 下载，并回退 jsDelivr CDN。
   - 安装后**需重启 ComfyUI**，节点才会出现在 RealRestorer 分类。
3. **工作流** → `user/default/workflows/moguya/realrestorer.api.json`。

自动安装：填好「配置 → 本地 ComfyUI → 安装目录」后，在插件详细配置或画布右侧栏点击「安装检查」→ 确认 → 下载并安装缺失文件。

手动安装：

```bash
huggingface-cli download RealRestorer/RealRestorer --local-dir ComfyUI/models/RealRestorer
git clone https://github.com/yfyang007/ComfyUI-RealRestorer ComfyUI/custom_nodes/ComfyUI-RealRestorer
# 推荐：git -C ComfyUI/custom_nodes/ComfyUI-RealRestorer checkout da52adedd780244ff2f104899fb110ea929c06c9
# 重启 ComfyUI
```

手动准备后点击「检查安装」确认 20 个模型文件 + 9 个节点文件 + 工作流均存在。

安装器只写入本地 ComfyUI 目录内的 `models/RealRestorer/`、`custom_nodes/ComfyUI-RealRestorer/` 与 `user/default/workflows/moguya/`，不会启动或重启 ComfyUI。

## 文件

```text
plugins/realrestorer/
  plugin.json
  index.mjs
  workflows/realrestorer.api.json
  README.md
```
