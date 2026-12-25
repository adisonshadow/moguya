/**
 * 物体移除 Qwen-Image（PrunaAI/P-Q-Image-2.1-Remove-Object）
 *
 * 固定类型：local-comfyui（只调用宿主注入的 comfyui provider；通过本机 ComfyUI 执行 6 步工作流）。
 * 遮罩预处理（红色轮廓 + 英文后缀）由宿主按 manifest.maskOutline 完成；本插件只负责校验并调用工作流。
 */
export const id = 'qwen-image-2.1-remove-object';

export async function execute(ctx) {
  const { provider, image, prompt, negativePrompt, options, workflowTemplate } = ctx;
  if (!provider || provider.kind !== 'comfyui') {
    throw new Error('物体移除 Qwen-Image 是本地 ComfyUI 插件，只支持 ComfyUI 后端');
  }
  if (!workflowTemplate || !String(workflowTemplate).trim()) {
    throw new Error('缺少 物体移除 Qwen-Image 的 ComfyUI 工作流模板');
  }
  if (!prompt || !String(prompt).trim()) {
    throw new Error('请输入要移除的水印 / 物体描述（例如 Remove the watermark.）');
  }

  const out = await provider.runWorkflow({
    image,
    // 遮罩已经由宿主转换为图片上的红色轮廓（manifest.maskOutline），无需再向 ComfyUI 上传遮罩文件。
    mask: null,
    workflowTemplate,
    prompt,
    negativePrompt: negativePrompt || '',
    seed: options?.seed,
    timeoutMs: options?.timeoutMs,
  });

  return {
    image: out.image,
    providerMeta: {
      ...(out.meta || {}),
      variant: 'qwen-image-2.1-remove-object-6step',
      modelRepo: 'PrunaAI/P-Q-Image-2.1-Remove-Object',
    },
  };
}
