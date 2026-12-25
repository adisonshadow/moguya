/**
 * 局部重绘 FLUX.1（black-forest-labs/FLUX.1-Fill-dev + lrzjason/ObjectRemovalFluxFill）
 *
 * 固定类型：local-comfyui；只调用宿主注入的 comfyui provider。
 * 必须提供黑底白遮罩；工作流使用 ComfyUI 原生 FLUX Fill 节点链（InpaintModelConditioning +
 * FluxGuidance + DifferentialDiffusion），并加载 ObjectRemovalFluxFill 物体移除 LoRA。
 */
export const id = 'flux1-fill-dev';

export async function execute(ctx) {
  const { provider, image, mask, prompt, options, workflowTemplate } = ctx;
  if (!provider || provider.kind !== 'comfyui') {
    throw new Error('FLUX.1 Fill Dev 是本地 ComfyUI 插件，只支持 ComfyUI 后端');
  }
  if (!workflowTemplate || !String(workflowTemplate).trim()) {
    throw new Error('缺少 FLUX.1 Fill Dev 的 ComfyUI 工作流模板');
  }
  if (!mask) {
    throw new Error('FLUX.1 Fill Dev 需要先涂抹要重绘的水印/杂物/物体区域');
  }
  if (!prompt || !String(prompt).trim()) {
    throw new Error('请输入要移除或重绘的内容描述');
  }

  const out = await provider.runWorkflow({
    image,
    mask,
    workflowTemplate,
    prompt,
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
      variant: 'flux1-fill-dev-object-removal',
      modelRepo: 'black-forest-labs/FLUX.1-Fill-dev',
      loraRepo: 'lrzjason/ObjectRemovalFluxFill',
    },
  };
}
