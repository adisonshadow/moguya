/**
 * 局部重绘 SD 1.5（runwayml/stable-diffusion-inpainting）
 *
 * 固定类型：local-comfyui；只调用宿主注入的 comfyui provider。
 * 经典 SD1.5 Inpainting：必须提供黑底白遮罩，只重绘遮罩及少量扩展区域；资源门槛低。
 */
export const id = 'sd15-inpainting';

export async function execute(ctx) {
  const { provider, image, mask, prompt, negativePrompt, options, defaults, workflowTemplate } = ctx;
  if (!provider || provider.kind !== 'comfyui') {
    throw new Error('SD 1.5 Inpainting 是本地 ComfyUI 插件，只支持 ComfyUI 后端');
  }
  // supportsWorkflowOverride: 右侧栏自定义工作流（options.workflow）优先于 manifest 内置模板。
  const customWorkflow =
    typeof options?.workflow === 'string' && options.workflow.trim() ? options.workflow.trim() : '';
  const workflow = customWorkflow || (workflowTemplate ? String(workflowTemplate).trim() : '');
  if (!workflow) {
    throw new Error('缺少 SD 1.5 Inpainting 的 ComfyUI 工作流模板');
  }
  const needsMask = workflow.includes('{{mask_name}}');
  if (needsMask && !mask) {
    throw new Error('SD 1.5 Inpainting 需要先涂抹要重绘的水印/物体区域');
  }
  if (!prompt || !String(prompt).trim()) {
    throw new Error('请输入要移除的水印/物体描述');
  }

  const out = await provider.runWorkflow({
    image,
    mask: mask || null,
    workflowTemplate: workflow,
    prompt,
    negativePrompt: negativePrompt || defaults?.negativePrompt || '',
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
      variant: 'sd15-inpainting',
      modelRepo: 'runwayml/stable-diffusion-inpainting',
    },
  };
}
