/**
 * 抠图 Qwen-Image（Qwen/Qwen-Image-2.1 原生 RGBA 透明通道）
 *
 * 官方背景移除路径（ComfyUI workflow_templates: image_qwen_image_2_1_background_removal）：
 *   LoadImage → TextEncodeQwenImage21(images.image_1 = 原图或带红色轮廓的引导图, resolution=0)
 *   → QwenImage21Cache → KSampler(euler/simple, cfg=1, steps=25) → VAEDecode
 *   → SaveImageAdvanced(format.channels = "RGBA (4 channels)")
 *
 * 两种使用方式（同一个工作流 / 同一套 Qwen-Image 2.1 共享模型）：
 *   1. 自动抠图：不涂抹遮罩，提示词为官方 "Remove the background, and output a PNG image"；
 *      Qwen-Image 2.1 的 4 通道 VAE 直接生成带 alpha 的透明 PNG（无需额外分割模型）。
 *   2. 涂抹主体：在画布上涂抹主体区域，宿主（manifest.maskOutline）会把遮罩画成主体外缘的红色轮廓，
 *      并在提示词后追加「只保留红框内主体、移除背景与红框、输出透明 PNG」约束，再交给同一个模型。
 *
 * 插件只调用宿主注入的 ComfyUI provider；遮罩已由宿主消费为红轮廓，因此这里不转发 mask。
 */
export const id = 'qwen-image-2.1-matting';

/** 官方背景移除模板默认 25 步；大图/24GB 以下机器可能较慢，默认给 20 分钟。 */
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;

export async function execute(ctx) {
  const { provider, image, prompt, negativePrompt, options, workflowTemplate } = ctx;
  if (!provider || provider.kind !== 'comfyui') {
    throw new Error('抠图 Qwen-Image 是本地 ComfyUI 插件，只支持 ComfyUI 后端');
  }
  if (!workflowTemplate || !String(workflowTemplate).trim()) {
    throw new Error('缺少 抠图 Qwen-Image 的 ComfyUI 工作流模板');
  }
  const instruction = String(prompt || '').trim();
  if (!instruction) {
    throw new Error('请输入抠图指令（默认：Remove the background, and output a PNG image）');
  }
  // 宿主在收到涂抹遮罩时已把红轮廓画进图片，并把「outlined in red」约束追加到提示词；ctx.mask 此时为 null。
  const paintGuided = /outlined in red/i.test(instruction);

  const out = await provider.runWorkflow({
    image,
    mask: null,
    workflowTemplate,
    prompt: instruction,
    negativePrompt: negativePrompt || '',
    seed: options?.seed,
    steps: options?.steps,
    cfg: options?.cfg,
    denoise: options?.denoise,
    timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });

  return {
    image: out.image,
    providerMeta: {
      ...(out.meta || {}),
      variant: 'qwen-image-2.1-matting-rgba',
      modelRepo: 'Qwen/Qwen-Image-2.1',
      comfyModelRepo: 'Comfy-Org/Qwen-Image-2.1',
      outputChannels: 'RGBA',
      mattingMode: paintGuided ? 'paint-guided' : 'auto',
    },
  };
}
