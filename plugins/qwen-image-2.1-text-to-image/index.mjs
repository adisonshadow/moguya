/**
 * 文生图 Qwen-Image（Qwen/Qwen-Image-2.1 + Pruna 6 步蒸馏）
 *
 * 纯文生图：调用方会传入一张 1×1 占位图（满足通用 provider 的输入约定），
 * 工作流不引用 image_name / mask_name；输出尺寸由 options.width / options.height 决定。
 */
export const id = 'qwen-image-2.1-text-to-image';

export async function execute(ctx) {
  const { provider, image, prompt, options, workflowTemplate } = ctx;
  if (!provider || provider.kind !== 'comfyui') {
    throw new Error('文生图 Qwen-Image 是本地 ComfyUI 插件，只支持 ComfyUI 后端');
  }
  if (!workflowTemplate || !String(workflowTemplate).trim()) {
    throw new Error('缺少 文生图 Qwen-Image 的 ComfyUI 工作流模板');
  }
  if (!prompt || !String(prompt).trim()) {
    throw new Error('请输入画面描述（提示词）');
  }
  const width = Number(options?.width);
  const height = Number(options?.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new Error('缺少有效的输出尺寸（1K / 2K / 3K 或等于画布）');
  }

  const out = await provider.runWorkflow({
    image,
    workflowTemplate,
    prompt,
    seed: options?.seed,
    steps: options?.steps,
    cfg: options?.cfg,
    denoise: options?.denoise,
    targetWidth: Math.round(width),
    targetHeight: Math.round(height),
    timeoutMs: options?.timeoutMs,
  });

  return {
    image: out.image,
    providerMeta: {
      ...(out.meta || {}),
      variant: 'qwen-image-2.1-text-to-image-6step',
      modelRepo: 'Qwen/Qwen-Image-2.1',
      distillRepo: 'PrunaAI/P-Q-Image-2.1-Comfy',
    },
  };
}
