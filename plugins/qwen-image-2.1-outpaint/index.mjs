/**
 * 扩图 Qwen-Image（PrunaAI/P-Q-Image-2.1-Outpaint 6-step LoRA + 6 步蒸馏）
 *
 * 输入 image 是扩图面板合成好的「灰底画布 + 原图」PNG；prompt 是可选场景描述。
 * 宿主/面板等价实现了官方 OutpaintCanvas 节点：灰 (128,128,128) 区域为待生成，
 * 指令固定为下句，可追加 Scene: <场景描述>。
 */
export const id = 'qwen-image-2.1-outpaint';

const OUTPAINT_INSTRUCTION =
  'Outpaint the image: replace the solid gray areas with a seamless continuation of the scene, keeping the existing picture unchanged.';

export async function execute(ctx) {
  const { provider, image, prompt, options, workflowTemplate } = ctx;
  if (!provider || provider.kind !== 'comfyui') {
    throw new Error('扩图 Qwen-Image 是本地 ComfyUI 插件，只支持 ComfyUI 后端');
  }
  if (!workflowTemplate || !String(workflowTemplate).trim()) {
    throw new Error('缺少 扩图 Qwen-Image 的 ComfyUI 工作流模板');
  }
  const scene = String(prompt || '').trim();
  const finalPrompt = scene.toLowerCase().startsWith('outpaint the image:')
    ? scene
    : scene
      ? `${OUTPAINT_INSTRUCTION} Scene: ${scene}`
      : OUTPAINT_INSTRUCTION;

  const out = await provider.runWorkflow({
    image,
    workflowTemplate,
    prompt: finalPrompt,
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
      variant: 'qwen-image-2.1-outpaint-6step',
      modelRepo: 'PrunaAI/P-Q-Image-2.1-Outpaint',
      comfyRepo: 'PrunaAI/P-Q-Image-2.1-Outpaint-Comfy',
      baseModelRepo: 'Qwen/Qwen-Image-2.1',
    },
  };
}
