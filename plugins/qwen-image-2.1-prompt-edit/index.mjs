/**
 * 提示词修图 Qwen-Image（Qwen/Qwen-Image-2.1 + PrunaAI/P-Q-Image-2.1-Comfy 6 步蒸馏）
 *
 * 整图指令编辑：不需要遮罩；原图作为 image_1 传入 TextEncodeQwenImage21，按提示词修改。
 */
export const id = 'qwen-image-2.1-prompt-edit';

export async function execute(ctx) {
  const { provider, image, prompt, negativePrompt, options, workflowTemplate } = ctx;
  if (!provider || provider.kind !== 'comfyui') {
    throw new Error('提示词修图 Qwen-Image 是本地 ComfyUI 插件，只支持 ComfyUI 后端');
  }
  if (!workflowTemplate || !String(workflowTemplate).trim()) {
    throw new Error('缺少 提示词修图 Qwen-Image 的 ComfyUI 工作流模板');
  }
  if (!prompt || !String(prompt).trim()) {
    throw new Error('请输入修图指令（例如：把背景换成傍晚的海边，保留人物不变）');
  }

  const out = await provider.runWorkflow({
    image,
    workflowTemplate,
    prompt,
    negativePrompt: negativePrompt || '',
    seed: options?.seed,
    steps: options?.steps,
    cfg: options?.cfg,
    denoise: options?.denoise,
    timeoutMs: options?.timeoutMs,
  });

  return {
    image: out.image,
    providerMeta: {
      ...(out.meta || {}),
      variant: 'qwen-image-2.1-prompt-edit-6step',
      modelRepo: 'Qwen/Qwen-Image-2.1',
      distillRepo: 'PrunaAI/P-Q-Image-2.1-Comfy',
    },
  };
}
