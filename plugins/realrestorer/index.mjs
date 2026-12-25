/**
 * 真实照片修复 RealRestorer（本地 ComfyUI 插件）
 *
 * 模型：RealRestorer/RealRestorer（12B 真实世界图像修复模型，Step1X-Edit / Qwen2.5-VL 底座）
 * 节点：社区 ComfyUI-RealRestorer（RealRestorerModelLoader + RealRestorerSampler）
 * 工作流：LoadImage → RealRestorerModelLoader → RealRestorerSampler(task_preset=Custom,
 *         instruction={{prompt}}, seed={{seed}}, steps={{steps}}, guidance_scale={{cfg}},
 *         size_level=1024, device_strategy=auto) → SaveImage
 *
 * 提示词直接作为 Custom 指令交给 RealRestorer：右侧栏的常用提示词会填入官方推荐的英文提示词；
 * 用户也可以自行输入任意自然语言修复指令（官方同时支持中文提示词）。
 * 插件只调用宿主注入的 ComfyUI provider，不做本地推理，也不直接访问网络/文件系统。
 */
export const id = 'realrestorer';

/** 单次修复的默认超时：24 GB 显卡 sequential_offload 下 28 步可能超过 10 分钟。 */
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * 右侧栏「常用提示词」的提示词（与 plugin.json 的 ui.promptPresets 保持一致）。
 * 去模糊 / 去反光 / 降噪使用 RealRestorer 官方任务提示词；老照片修复使用通用修复指令。
 */
export const TASK_PRESETS = Object.freeze([
  {
    label: '去模糊',
    prompt: 'Please deblur the image and make it sharper',
  },
  {
    label: '去反光',
    prompt: 'Please remove the reflection from the image.',
  },
  {
    label: '老照片修复',
    prompt:
      'Restore this old photo: remove scratches, creases, stains and fading, and recover natural colors and fine details while keeping the original composition and facial identity.',
  },
  {
    label: '降噪',
    prompt: 'Please remove noise from the image.',
  },
]);

export async function execute(ctx) {
  const { provider, image, prompt, options, workflowTemplate } = ctx;
  if (!provider || provider.kind !== 'comfyui') {
    throw new Error('真实照片修复 RealRestorer 是本地 ComfyUI 插件，只支持 ComfyUI 后端');
  }
  if (!workflowTemplate || !String(workflowTemplate).trim()) {
    throw new Error('缺少 真实照片修复 RealRestorer 的 ComfyUI 工作流模板');
  }
  const instruction = String(prompt || '').trim();
  if (!instruction) {
    throw new Error(
      '请输入修复指令，例如「去模糊」「去反光」「老照片修复」或「降噪」',
    );
  }

  const out = await provider.runWorkflow({
    image,
    mask: null,
    workflowTemplate,
    prompt: instruction,
    negativePrompt: '',
    seed: options?.seed,
    steps: options?.steps,
    cfg: options?.cfg,
    denoise: options?.denoise,
    timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });

  const matchedPreset = TASK_PRESETS.find((preset) => preset.prompt === instruction);

  return {
    image: out.image,
    providerMeta: {
      ...(out.meta || {}),
      variant: 'realrestorer-28step',
      modelRepo: 'RealRestorer/RealRestorer',
      comfyNodePack: 'yfyang007/ComfyUI-RealRestorer',
      taskPreset: 'Custom',
      ...(matchedPreset ? { taskLabel: matchedPreset.label } : {}),
    },
  };
}
