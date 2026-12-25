/**
 * ComfyUI provider + 真实 Qwen-Image 2.1 / SD 1.5 Inpainting / FLUX.1 Fill Dev / 提示词修图 / 扩图 / 提示词画图
 * 插件端到端测试（全部走本地 mock HTTP，不访问外网）。
 * 覆盖：占位符类型、Checkpoint 自动/显式选择（仅含 {{checkpoint}} 的工作流才查询 /object_info）、
 *       upload/prompt/history/view；真实插件的 17 节点 Qwen 工作流、无 checkpoint、无遮罩/有遮罩、
 *       maskOutline 红轮廓与 promptSuffix、单张 image 上传、preserveSize、pluginSettings 默认值；
 *       真实 SD 1.5 插件的 9 节点固定 checkpoint 工作流（ckpt_name 写死、不查 /object_info、不受 defaultCheckpoint 影响）、
 *       有遮罩时上传 image+mask 两张、manifest 默认 20/7.5/1、缺遮罩错误；
 *       真实 FLUX.1 Fill Dev 插件的 14 节点 fill 工作流（UNETLoader/DualCLIPLoader/VAELoader/LoRA/Guidance 30/
 *       InpaintModelConditioning/KSampler euler+normal）、上传 image+mask 两张、默认 20/1/1、缺遮罩错误；
 *       新增 3 插件：提示词修图（16 节点、无遮罩、默认 prompt、request.mask 不上传）、
 *       扩图（17 节点双 LoRA、固定指令 / Scene 追加 / 已带前缀原样三种 prompt 规则）、
 *       提示词画图（14 节点 T2I、1×1 占位图、EmptyLatentImage 使用 options 宽度/高度、preserveSize=false 保留 64×48）；
 *       provider 的 targetWidth/targetHeight 占位符（默认取输入图尺寸）；
 *       settings.localComfyui 配置错误、历史轮询、超时、node_errors、非法图片。
 * 真实插件用临时副本（manifest 模型改小）与临时 installDir，绝不写真实模型
 * （Qwen 系列约 16.4 GiB / SD 约 3.97 GiB / FLUX 约 27.3 GiB）。
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  resolveWorkflowTemplate,
  getComfyCheckpoints,
  testComfyUi,
  runComfyWorkflow,
} from '../server/providers/comfyui.mjs';
import { runPlugin, testProvider } from '../server/pluginHost.mjs';
import {
  startMockComfyUi,
  makeImageBuffer,
  makeMaskBuffer,
  makeEmptyMaskBuffer,
  toDataUrl,
  decodeDataUrl,
  imageMeta,
  readRgba,
  REAL_PLUGIN_ID,
  REAL_PLUGIN_DIR,
  SD15_PLUGIN_ID,
  SD15_PLUGIN_DIR,
  FLUX_PLUGIN_ID,
  FLUX_PLUGIN_DIR,
  PROMPT_EDIT_PLUGIN_ID,
  OUTPAINT_PLUGIN_ID,
  TEXT_TO_IMAGE_PLUGIN_ID,
  createQwenPluginFixture,
  createSd15PluginFixture,
  createFluxPluginFixture,
  createPromptEditPluginFixture,
  createOutpaintPluginFixture,
  createTextToImagePluginFixture,
  writeComfyFixturePlugin,
  makeTempDir,
  cleanupTempDir,
  quietLog,
} from './helpers/mockServers.mjs';

const INPUT_IMAGE = toDataUrl(await makeImageBuffer({ width: 32, height: 24, color: '#114488' }));
const INPUT_MASK = toDataUrl(await makeMaskBuffer({ width: 32, height: 24 }));
const EMPTY_MASK = toDataUrl(await makeEmptyMaskBuffer({ width: 32, height: 24 }));
const PLACEHOLDER_1X1 = toDataUrl(await makeImageBuffer({ width: 1, height: 1, color: '#ffffff' }));
const EXPECTED_CHECKPOINTS = ['mock-checkpoint.safetensors', 'mock-checkpoint-2.safetensors'];

const REAL_MANIFEST = JSON.parse(await fs.readFile(path.join(REAL_PLUGIN_DIR, 'plugin.json'), 'utf8'));
const PRESERVE_PROMPT = REAL_MANIFEST.maskOutline.preservePrompt;
const PROMPT_SUFFIX = REAL_MANIFEST.maskOutline.promptSuffix;
const QWEN_WORKFLOW_TEXT = await fs.readFile(
  path.join(REAL_PLUGIN_DIR, 'workflows', 'qwen-image-2.1-remove-object.api.json'),
  'utf8',
);
const SD15_WORKFLOW_TEXT = await fs.readFile(
  path.join(SD15_PLUGIN_DIR, 'workflows', 'sd15-inpainting.api.json'),
  'utf8',
);
const SD15_DEFAULT_PROMPT =
  'Remove the watermark and reconstruct the background naturally. Keep all other details unchanged.';
const SD15_DEFAULT_NEGATIVE =
  'watermark, text, logo, signature, blurry, low quality, deformed';
const SD15_CHECKPOINT_FILE = 'sd-v1-5-inpainting.ckpt';
const FLUX_WORKFLOW_TEXT = await fs.readFile(
  path.join(FLUX_PLUGIN_DIR, 'workflows', 'flux1-fill-dev.api.json'),
  'utf8',
);
const FLUX_DEFAULT_PROMPT =
  'Remove the watermark or unwanted object and reconstruct the background naturally. Keep the rest of the image unchanged.';
const PROMPT_EDIT_DEFAULT_PROMPT =
  'Refine the image naturally: improve the lighting, colors and fine details while keeping the subject, composition and all original elements unchanged.';
const OUTPAINT_INSTRUCTION =
  'Outpaint the image: replace the solid gray areas with a seamless continuation of the scene, keeping the existing picture unchanged.';
const OUTPAINT_LORA_FILE = 'p_q_image_2.1_outpaint_6_steps_v0.2_comfyui_bf16.safetensors';
const TEXT_TO_IMAGE_DEFAULT_PROMPT =
  'A serene mountain lake at sunrise, soft mist over the water, photorealistic, highly detailed.';
const ORIGINAL_PIXEL = [17, 68, 136, 255]; // #114488
const RED_PIXEL = [255, 0, 0, 255];

/** 旧的/通用 ComfyUI 工作流（带 checkpoint 与 mask 占位符），用于 provider 的 Checkpoint 解析测试。 */
const CHECKPOINT_WORKFLOW = {
  '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{checkpoint}}' } },
  '2': { class_type: 'LoadImage', inputs: { image: '{{image_name}}' } },
  '3': { class_type: 'LoadImageMask', inputs: { image: '{{mask_name}}' } },
  '4': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } },
  '5': { class_type: 'CLIPTextEncode', inputs: { text: '{{negative_prompt}}' } },
  '7': {
    class_type: 'KSampler',
    inputs: {
      seed: '{{seed}}',
      steps: '{{steps}}',
      cfg: '{{cfg}}',
      denoise: '{{denoise}}',
    },
  },
  '9': {
    class_type: 'SaveImage',
    inputs: { images: ['7', 0], filename_prefix: '{{filename_prefix}}' },
  },
};
const CHECKPOINT_WORKFLOW_TEXT = JSON.stringify(CHECKPOINT_WORKFLOW);
const NO_MASK_WORKFLOW = {
  '1': { class_type: 'LoadImage', inputs: { image: '{{image_name}}' } },
  '2': {
    class_type: 'SaveImage',
    inputs: { images: ['1', 0], filename_prefix: '{{filename_prefix}}' },
  },
};
const NO_MASK_WORKFLOW_TEXT = JSON.stringify(NO_MASK_WORKFLOW);

const EXPECTED_QWEN_CLASSES = {
  '1': 'UNETLoader',
  '2': 'CLIPLoader',
  '3': 'VAELoader',
  '4': 'LoraLoaderModelOnly',
  '5': 'LoraLoaderModelOnly',
  '6': 'QwenImage21Cache',
  '7': 'LoadImage',
  '8': 'GetImageSize',
  '9': 'TextEncodeQwenImage21',
  '10': 'CFGGuider',
  '11': 'RandomNoise',
  '12': 'KSamplerSelect',
  '13': 'ManualSigmas',
  '14': 'SamplerCustomAdvanced',
  '15': 'VAEDecode',
  '16': 'ImageScale',
  '17': 'SaveImage',
};

const EXPECTED_SD15_CLASSES = {
  '1': 'CheckpointLoaderSimple',
  '2': 'LoadImage',
  '3': 'LoadImageMask',
  '4': 'VAEEncodeForInpaint',
  '5': 'CLIPTextEncode',
  '6': 'CLIPTextEncode',
  '7': 'KSampler',
  '8': 'VAEDecode',
  '9': 'SaveImage',
};

const EXPECTED_FLUX_CLASSES = {
  '1': 'UNETLoader',
  '2': 'DualCLIPLoader',
  '3': 'VAELoader',
  '4': 'LoadImage',
  '5': 'LoadImageMask',
  '6': 'CLIPTextEncode',
  '7': 'FluxGuidance',
  '8': 'ConditioningZeroOut',
  '9': 'InpaintModelConditioning',
  '10': 'LoraLoaderModelOnly',
  '11': 'DifferentialDiffusion',
  '12': 'KSampler',
  '13': 'VAEDecode',
  '14': 'SaveImage',
};

/** 断言已解析的 Qwen 17 节点 API 工作流（无 mask/checkpoint 占位符）。 */
function assertQwenWorkflow(workflow, { imageName, prompt, negativePrompt, seed }) {
  assert.deepEqual(
    Object.keys(workflow).sort((a, b) => Number(a) - Number(b)),
    Object.keys(EXPECTED_QWEN_CLASSES).sort((a, b) => Number(a) - Number(b)),
    '应为 17 个 Qwen 节点',
  );
  for (const [id, cls] of Object.entries(EXPECTED_QWEN_CLASSES)) {
    assert.equal(workflow[id].class_type, cls, `节点 ${id} class_type`);
  }

  assert.equal(workflow['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors');
  assert.equal(workflow['2'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors');
  assert.equal(workflow['2'].inputs.type, 'qwen_image');
  assert.equal(workflow['3'].inputs.vae_name, 'qwen_image_2.1_vae_bf16.safetensors');
  assert.equal(
    workflow['4'].inputs.lora_name,
    'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors',
  );
  assert.equal(workflow['4'].inputs.strength_model, 1);
  assert.equal(
    workflow['5'].inputs.lora_name,
    'p_q_image_2.1_remove_object_6_steps_v0.1_comfyui_bf16.safetensors',
  );
  assert.equal(workflow['5'].inputs.strength_model, 0.7);
  assert.deepEqual(workflow['5'].inputs.model, ['4', 0]);
  assert.deepEqual(workflow['6'].inputs.model, ['5', 0]);

  assert.equal(workflow['7'].inputs.image, imageName);
  assert.deepEqual(workflow['8'].inputs.image, ['7', 0]);
  assert.equal(workflow['9'].inputs.prompt, prompt);
  assert.equal(workflow['9'].inputs.negative_prompt, negativePrompt);
  assert.deepEqual(workflow['9'].inputs['images.image_1'], ['7', 0]);
  assert.equal(workflow['9'].inputs.clip[0], '2');
  assert.equal(workflow['9'].inputs.vae[0], '3');
  assert.equal(workflow['10'].inputs.cfg, 1);
  assert.equal(workflow['10'].inputs.positive[0], '9');
  assert.equal(workflow['10'].inputs.negative[0], '9');
  assert.equal(workflow['11'].inputs.noise_seed, seed);
  assert.equal(typeof workflow['11'].inputs.noise_seed, 'number');
  assert.equal(workflow['12'].inputs.sampler_name, 'euler');
  assert.equal(
    workflow['13'].inputs.sigmas,
    '1.0, 0.961054, 0.918949, 0.769302, 0.545554, 0.222292, 0',
  );
  assert.deepEqual(workflow['14'].inputs.guider, ['10', 0]);
  assert.deepEqual(workflow['14'].inputs.latent_image, ['9', 2]);
  assert.deepEqual(workflow['15'].inputs.samples, ['14', 0]);
  assert.deepEqual(workflow['16'].inputs.width, ['8', 0]);
  assert.deepEqual(workflow['16'].inputs.height, ['8', 1]);
  assert.equal(workflow['17'].inputs.filename_prefix, 'moguya_qwen_remove_object');

  const serialized = JSON.stringify(workflow);
  assert.equal(serialized.includes('{{'), false, '占位符应全部被替换');
  assert.equal(serialized.includes('mask_name'), false, '新工作流不应出现 mask 占位符');
  assert.equal(serialized.includes('CheckpointLoader'), false, '新工作流不应引用 CheckpointLoader');
}

/** 断言已解析的 SD 1.5 Inpainting 9 节点 API 工作流（固定 checkpoint、image+mask 两张输入）。 */
function assertSd15Workflow(
  workflow,
  { imageName, maskName, prompt, negativePrompt, seed, steps, cfg, denoise },
) {
  assert.deepEqual(
    Object.keys(workflow).sort((a, b) => Number(a) - Number(b)),
    Object.keys(EXPECTED_SD15_CLASSES).sort((a, b) => Number(a) - Number(b)),
    '应为 9 个 SD 1.5 节点',
  );
  for (const [id, cls] of Object.entries(EXPECTED_SD15_CLASSES)) {
    assert.equal(workflow[id].class_type, cls, `SD 节点 ${id} class_type`);
  }

  // CheckpointLoaderSimple 的 ckpt_name 写死，不来自占位符 / 连接默认值
  assert.equal(workflow['1'].inputs.ckpt_name, SD15_CHECKPOINT_FILE);
  assert.equal(workflow['1'].inputs.ckpt_name.includes('{{'), false);
  // 两张上传：image 与 mask 各占一个 LoadImage / LoadImageMask
  assert.equal(workflow['2'].inputs.image, imageName);
  assert.equal(workflow['3'].inputs.image, maskName);
  assert.equal(workflow['3'].inputs.channel, 'red');
  assert.notEqual(workflow['2'].inputs.image, workflow['3'].inputs.image);
  // VAEEncodeForInpaint 接线与 grow_mask_by=6
  assert.deepEqual(workflow['4'].inputs.pixels, ['2', 0]);
  assert.deepEqual(workflow['4'].inputs.vae, ['1', 2]);
  assert.deepEqual(workflow['4'].inputs.mask, ['3', 0]);
  assert.equal(workflow['4'].inputs.grow_mask_by, 6);
  // 正/负提示词
  assert.equal(workflow['5'].inputs.text, prompt);
  assert.equal(workflow['6'].inputs.text, negativePrompt);
  assert.deepEqual(workflow['5'].inputs.clip, ['1', 1]);
  assert.deepEqual(workflow['6'].inputs.clip, ['1', 1]);
  // KSampler：seed/steps/cfg/denoise 为数字，采样器/调度器固定
  assert.equal(workflow['7'].inputs.seed, seed);
  assert.equal(typeof workflow['7'].inputs.seed, 'number');
  assert.equal(workflow['7'].inputs.steps, steps);
  assert.equal(typeof workflow['7'].inputs.steps, 'number');
  assert.equal(workflow['7'].inputs.cfg, cfg);
  assert.equal(typeof workflow['7'].inputs.cfg, 'number');
  assert.equal(workflow['7'].inputs.denoise, denoise);
  assert.equal(typeof workflow['7'].inputs.denoise, 'number');
  assert.equal(workflow['7'].inputs.sampler_name, 'dpmpp_2m');
  assert.equal(workflow['7'].inputs.scheduler, 'karras');
  assert.deepEqual(workflow['7'].inputs.model, ['1', 0]);
  assert.deepEqual(workflow['7'].inputs.positive, ['5', 0]);
  assert.deepEqual(workflow['7'].inputs.negative, ['6', 0]);
  assert.deepEqual(workflow['7'].inputs.latent_image, ['4', 0]);
  // VAEDecode → SaveImage
  assert.deepEqual(workflow['8'].inputs.samples, ['7', 0]);
  assert.deepEqual(workflow['8'].inputs.vae, ['1', 2]);
  assert.deepEqual(workflow['9'].inputs.images, ['8', 0]);
  assert.equal(workflow['9'].inputs.filename_prefix, 'moguya_sd15_inpaint');

  const serialized = JSON.stringify(workflow);
  assert.equal(serialized.includes('{{'), false, '占位符应全部被替换');
  assert.equal(serialized.includes('{{checkpoint}}'), false);
  assert.equal(serialized.includes('{{mask_name}}'), false);
}

/** 断言已解析的 FLUX.1 Fill Dev 14 节点 API 工作流（guidance 30 / LoRA 1 / noise_mask / euler+normal 固定）。 */
function assertFluxWorkflow(
  workflow,
  { imageName, maskName, prompt, seed, steps, cfg, denoise },
) {
  assert.deepEqual(
    Object.keys(workflow).sort((a, b) => Number(a) - Number(b)),
    Object.keys(EXPECTED_FLUX_CLASSES).sort((a, b) => Number(a) - Number(b)),
    '应为 14 个 FLUX 节点',
  );
  for (const [id, cls] of Object.entries(EXPECTED_FLUX_CLASSES)) {
    assert.equal(workflow[id].class_type, cls, `FLUX 节点 ${id} class_type`);
  }

  // 模型链：UNETLoader → LoraLoaderModelOnly(1.0) → DifferentialDiffusion(1.0)
  assert.equal(workflow['1'].inputs.unet_name, 'flux1-fill-dev.safetensors');
  assert.equal(workflow['1'].inputs.weight_dtype, 'default');
  assert.equal(workflow['10'].inputs.lora_name, 'removal_timestep_alpha-2-1740.safetensors');
  assert.equal(workflow['10'].inputs.strength_model, 1);
  assert.deepEqual(workflow['10'].inputs.model, ['1', 0]);
  assert.deepEqual(workflow['11'].inputs.model, ['10', 0]);
  assert.equal(workflow['11'].inputs.strength, 1);

  // 文本编码器与 VAE：DualCLIPLoader(clip_l + t5xxl_fp8_e4m3fn, flux) / VAELoader(ae)
  assert.equal(workflow['2'].inputs.clip_name1, 'clip_l.safetensors');
  assert.equal(workflow['2'].inputs.clip_name2, 't5xxl_fp8_e4m3fn.safetensors');
  assert.equal(workflow['2'].inputs.type, 'flux');
  assert.equal(workflow['3'].inputs.vae_name, 'ae.safetensors');

  // 图像 + 遮罩：LoadImage / LoadImageMask(red) 各引用一张上传文件
  assert.equal(workflow['4'].inputs.image, imageName);
  assert.equal(workflow['5'].inputs.image, maskName);
  assert.equal(workflow['5'].inputs.channel, 'red');
  assert.notEqual(workflow['4'].inputs.image, workflow['5'].inputs.image);

  // 提示词 → FluxGuidance(30) / ConditioningZeroOut → InpaintModelConditioning(noise_mask=true)
  assert.equal(workflow['6'].inputs.text, prompt);
  assert.deepEqual(workflow['6'].inputs.clip, ['2', 0]);
  assert.equal(workflow['7'].inputs.guidance, 30);
  assert.deepEqual(workflow['7'].inputs.conditioning, ['6', 0]);
  assert.deepEqual(workflow['8'].inputs.conditioning, ['6', 0]);
  assert.deepEqual(workflow['9'].inputs.positive, ['7', 0]);
  assert.deepEqual(workflow['9'].inputs.negative, ['8', 0]);
  assert.deepEqual(workflow['9'].inputs.vae, ['3', 0]);
  assert.deepEqual(workflow['9'].inputs.pixels, ['4', 0]);
  assert.deepEqual(workflow['9'].inputs.mask, ['5', 0]);
  assert.equal(workflow['9'].inputs.noise_mask, true);

  // KSampler：占位符解析为数字；euler + normal 固定
  assert.deepEqual(workflow['12'].inputs.model, ['11', 0]);
  assert.equal(workflow['12'].inputs.seed, seed);
  assert.equal(typeof workflow['12'].inputs.seed, 'number');
  assert.equal(workflow['12'].inputs.steps, steps);
  assert.equal(typeof workflow['12'].inputs.steps, 'number');
  assert.equal(workflow['12'].inputs.cfg, cfg);
  assert.equal(typeof workflow['12'].inputs.cfg, 'number');
  assert.equal(workflow['12'].inputs.denoise, denoise);
  assert.equal(typeof workflow['12'].inputs.denoise, 'number');
  assert.equal(workflow['12'].inputs.sampler_name, 'euler');
  assert.equal(workflow['12'].inputs.scheduler, 'normal');
  assert.deepEqual(workflow['12'].inputs.positive, ['9', 0]);
  assert.deepEqual(workflow['12'].inputs.negative, ['9', 1]);
  assert.deepEqual(workflow['12'].inputs.latent_image, ['9', 2]);

  // VAEDecode → SaveImage
  assert.deepEqual(workflow['13'].inputs.samples, ['12', 0]);
  assert.deepEqual(workflow['13'].inputs.vae, ['3', 0]);
  assert.deepEqual(workflow['14'].inputs.images, ['13', 0]);
  assert.equal(workflow['14'].inputs.filename_prefix, 'moguya_flux_fill');

  const serialized = JSON.stringify(workflow);
  assert.equal(serialized.includes('{{'), false, '占位符应全部被替换');
  assert.equal(serialized.includes('CheckpointLoader'), false, 'FLUX 工作流不引用 CheckpointLoader');
  assert.equal(serialized.includes('object_info'), false);
}

const EXPECTED_PROMPT_EDIT_CLASSES = {
  '1': 'UNETLoader',
  '2': 'CLIPLoader',
  '3': 'VAELoader',
  '4': 'LoraLoaderModelOnly',
  '5': 'QwenImage21Cache',
  '6': 'LoadImage',
  '7': 'GetImageSize',
  '8': 'TextEncodeQwenImage21',
  '9': 'CFGGuider',
  '10': 'RandomNoise',
  '11': 'KSamplerSelect',
  '12': 'ManualSigmas',
  '13': 'SamplerCustomAdvanced',
  '14': 'VAEDecode',
  '15': 'ImageScale',
  '16': 'SaveImage',
};

const EXPECTED_OUTPAINT_CLASSES = {
  '1': 'UNETLoader',
  '2': 'CLIPLoader',
  '3': 'VAELoader',
  '4': 'LoraLoaderModelOnly',
  '5': 'LoraLoaderModelOnly',
  '6': 'QwenImage21Cache',
  '7': 'LoadImage',
  '8': 'GetImageSize',
  '9': 'TextEncodeQwenImage21',
  '10': 'CFGGuider',
  '11': 'RandomNoise',
  '12': 'KSamplerSelect',
  '13': 'ManualSigmas',
  '14': 'SamplerCustomAdvanced',
  '15': 'VAEDecode',
  '16': 'ImageScale',
  '17': 'SaveImage',
};

const EXPECTED_T2I_CLASSES = {
  '1': 'UNETLoader',
  '2': 'CLIPLoader',
  '3': 'VAELoader',
  '4': 'LoraLoaderModelOnly',
  '5': 'QwenImage21Cache',
  '6': 'TextEncodeQwenImage21',
  '7': 'CFGGuider',
  '8': 'RandomNoise',
  '9': 'KSamplerSelect',
  '10': 'ManualSigmas',
  '11': 'EmptyLatentImage',
  '12': 'SamplerCustomAdvanced',
  '13': 'VAEDecode',
  '14': 'SaveImage',
};

/** 断言已解析的提示词修图 16 节点工作流（无 mask/checkpoint，image_1 驱动指令编辑 + 按原尺寸回写）。 */
function assertPromptEditWorkflow(workflow, { imageName, prompt, negativePrompt, seed }) {
  assert.deepEqual(
    Object.keys(workflow).sort((a, b) => Number(a) - Number(b)),
    Object.keys(EXPECTED_PROMPT_EDIT_CLASSES).sort((a, b) => Number(a) - Number(b)),
    '应为 16 个提示词修图节点',
  );
  for (const [id, cls] of Object.entries(EXPECTED_PROMPT_EDIT_CLASSES)) {
    assert.equal(workflow[id].class_type, cls, `提示词修图节点 ${id} class_type`);
  }
  assert.equal(workflow['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors');
  assert.equal(workflow['2'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors');
  assert.equal(workflow['2'].inputs.type, 'qwen_image');
  assert.equal(workflow['3'].inputs.vae_name, 'qwen_image_2.1_vae_bf16.safetensors');
  assert.equal(
    workflow['4'].inputs.lora_name,
    'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors',
  );
  assert.equal(workflow['4'].inputs.strength_model, 1);
  assert.deepEqual(workflow['4'].inputs.model, ['1', 0]);
  assert.deepEqual(workflow['5'].inputs.model, ['4', 0]);
  assert.deepEqual(workflow['9'].inputs.model, ['5', 0]);
  assert.equal(workflow['9'].inputs.cfg, 1);
  assert.deepEqual(workflow['9'].inputs.positive, ['8', 0]);
  assert.deepEqual(workflow['9'].inputs.negative, ['8', 1]);
  assert.equal(workflow['6'].inputs.image, imageName);
  assert.deepEqual(workflow['7'].inputs.image, ['6', 0]);
  assert.equal(workflow['8'].inputs.prompt, prompt);
  assert.equal(workflow['8'].inputs.negative_prompt, negativePrompt);
  assert.equal(workflow['8'].inputs.resolution, 0);
  assert.deepEqual(workflow['8'].inputs.vae, ['3', 0]);
  assert.deepEqual(workflow['8'].inputs['images.image_1'], ['6', 0]);
  assert.equal(workflow['10'].inputs.noise_seed, seed);
  assert.equal(typeof workflow['10'].inputs.noise_seed, 'number');
  assert.equal(workflow['11'].inputs.sampler_name, 'euler');
  assert.equal(
    workflow['12'].inputs.sigmas,
    '1.0, 0.961054, 0.918949, 0.769302, 0.545554, 0.222292, 0',
    '固定 6 步 ManualSigmas',
  );
  assert.deepEqual(workflow['13'].inputs.noise, ['10', 0]);
  assert.deepEqual(workflow['13'].inputs.guider, ['9', 0]);
  assert.deepEqual(workflow['13'].inputs.sampler, ['11', 0]);
  assert.deepEqual(workflow['13'].inputs.sigmas, ['12', 0]);
  assert.deepEqual(workflow['13'].inputs.latent_image, ['8', 2]);
  assert.deepEqual(workflow['14'].inputs.samples, ['13', 0]);
  assert.deepEqual(workflow['14'].inputs.vae, ['3', 0]);
  assert.deepEqual(workflow['15'].inputs.image, ['14', 0]);
  assert.equal(workflow['15'].inputs.upscale_method, 'lanczos');
  assert.deepEqual(workflow['15'].inputs.width, ['7', 0]);
  assert.deepEqual(workflow['15'].inputs.height, ['7', 1]);
  assert.equal(workflow['15'].inputs.crop, 'disabled');
  assert.deepEqual(workflow['16'].inputs.images, ['15', 0]);
  assert.equal(workflow['16'].inputs.filename_prefix, 'moguya_qwen_prompt_edit');
  const serialized = JSON.stringify(workflow);
  assert.equal(serialized.includes('{{'), false, '占位符应全部被替换');
  assert.equal(serialized.includes('mask_name'), false);
  assert.equal(serialized.includes('CheckpointLoader'), false);
  assert.equal(serialized.includes('LoadImageMask'), false);
}

/** 断言已解析的扩图 17 节点工作流（双 LoRA 1.0、同步进采样、按灰底画布尺寸回写）。 */
function assertOutpaintWorkflow(workflow, { imageName, prompt, negativePrompt, seed }) {
  assert.deepEqual(
    Object.keys(workflow).sort((a, b) => Number(a) - Number(b)),
    Object.keys(EXPECTED_OUTPAINT_CLASSES).sort((a, b) => Number(a) - Number(b)),
    '应为 17 个扩图节点',
  );
  for (const [id, cls] of Object.entries(EXPECTED_OUTPAINT_CLASSES)) {
    assert.equal(workflow[id].class_type, cls, `扩图节点 ${id} class_type`);
  }
  assert.equal(workflow['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors');
  assert.equal(workflow['2'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors');
  assert.equal(workflow['2'].inputs.type, 'qwen_image');
  assert.equal(workflow['3'].inputs.vae_name, 'qwen_image_2.1_vae_bf16.safetensors');
  assert.equal(
    workflow['4'].inputs.lora_name,
    'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors',
  );
  assert.equal(workflow['4'].inputs.strength_model, 1);
  assert.deepEqual(workflow['4'].inputs.model, ['1', 0]);
  assert.equal(workflow['5'].inputs.lora_name, OUTPAINT_LORA_FILE);
  assert.equal(workflow['5'].inputs.strength_model, 1);
  assert.deepEqual(workflow['5'].inputs.model, ['4', 0]);
  assert.deepEqual(workflow['6'].inputs.model, ['5', 0]);
  assert.deepEqual(workflow['10'].inputs.model, ['6', 0]);
  assert.equal(workflow['10'].inputs.cfg, 1);
  assert.deepEqual(workflow['10'].inputs.positive, ['9', 0]);
  assert.deepEqual(workflow['10'].inputs.negative, ['9', 1]);
  assert.equal(workflow['7'].inputs.image, imageName);
  assert.deepEqual(workflow['8'].inputs.image, ['7', 0]);
  assert.equal(workflow['9'].inputs.prompt, prompt);
  assert.equal(workflow['9'].inputs.negative_prompt, negativePrompt);
  assert.equal(workflow['9'].inputs.resolution, 0);
  assert.deepEqual(workflow['9'].inputs.vae, ['3', 0]);
  assert.deepEqual(workflow['9'].inputs['images.image_1'], ['7', 0]);
  assert.equal(workflow['11'].inputs.noise_seed, seed);
  assert.equal(typeof workflow['11'].inputs.noise_seed, 'number');
  assert.equal(workflow['12'].inputs.sampler_name, 'euler');
  assert.equal(
    workflow['13'].inputs.sigmas,
    '1.0, 0.961054, 0.918949, 0.769302, 0.545554, 0.222292, 0',
    '固定 6 步 ManualSigmas',
  );
  assert.deepEqual(workflow['14'].inputs.noise, ['11', 0]);
  assert.deepEqual(workflow['14'].inputs.guider, ['10', 0]);
  assert.deepEqual(workflow['14'].inputs.sampler, ['12', 0]);
  assert.deepEqual(workflow['14'].inputs.sigmas, ['13', 0]);
  assert.deepEqual(workflow['14'].inputs.latent_image, ['9', 2]);
  assert.deepEqual(workflow['15'].inputs.samples, ['14', 0]);
  assert.deepEqual(workflow['15'].inputs.vae, ['3', 0]);
  assert.deepEqual(workflow['16'].inputs.image, ['15', 0]);
  assert.equal(workflow['16'].inputs.upscale_method, 'lanczos');
  assert.deepEqual(workflow['16'].inputs.width, ['8', 0]);
  assert.deepEqual(workflow['16'].inputs.height, ['8', 1]);
  assert.equal(workflow['16'].inputs.crop, 'disabled');
  assert.deepEqual(workflow['17'].inputs.images, ['16', 0]);
  assert.equal(workflow['17'].inputs.filename_prefix, 'moguya_qwen_outpaint');
  const serialized = JSON.stringify(workflow);
  assert.equal(serialized.includes('{{'), false, '占位符应全部被替换');
  assert.equal(serialized.includes('mask_name'), false);
  assert.equal(serialized.includes('CheckpointLoader'), false);
  assert.equal(serialized.includes('LoadImageMask'), false);
}

/** 断言已解析的提示词画图 14 节点 T2I 工作流（EmptyLatentImage 使用目标宽高、不引用 image_name/mask_name）。 */
function assertT2iWorkflow(workflow, { prompt, negativePrompt, seed, width, height }) {
  assert.deepEqual(
    Object.keys(workflow).sort((a, b) => Number(a) - Number(b)),
    Object.keys(EXPECTED_T2I_CLASSES).sort((a, b) => Number(a) - Number(b)),
    '应为 14 个提示词画图节点',
  );
  for (const [id, cls] of Object.entries(EXPECTED_T2I_CLASSES)) {
    assert.equal(workflow[id].class_type, cls, `提示词画图节点 ${id} class_type`);
  }
  assert.equal(workflow['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors');
  assert.equal(workflow['2'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors');
  assert.equal(workflow['2'].inputs.type, 'qwen_image');
  assert.equal(workflow['3'].inputs.vae_name, 'qwen_image_2.1_vae_bf16.safetensors');
  assert.equal(
    workflow['4'].inputs.lora_name,
    'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors',
  );
  assert.equal(workflow['4'].inputs.strength_model, 1);
  assert.deepEqual(workflow['4'].inputs.model, ['1', 0]);
  assert.deepEqual(workflow['5'].inputs.model, ['4', 0]);
  assert.equal(workflow['6'].inputs.prompt, prompt);
  assert.equal(workflow['6'].inputs.negative_prompt, negativePrompt);
  assert.equal(workflow['6'].inputs.resolution, 1024);
  assert.equal('images.image_1' in workflow['6'].inputs, false, 'T2I 不应带参考图 image_1');
  assert.equal('vae' in workflow['6'].inputs, false);
  assert.deepEqual(workflow['7'].inputs.model, ['5', 0]);
  assert.equal(workflow['7'].inputs.cfg, 1);
  assert.deepEqual(workflow['7'].inputs.positive, ['6', 0]);
  assert.deepEqual(workflow['7'].inputs.negative, ['6', 1]);
  assert.equal(workflow['11'].class_type, 'EmptyLatentImage');
  assert.equal(workflow['11'].inputs.width, width);
  assert.equal(workflow['11'].inputs.height, height);
  assert.equal(typeof workflow['11'].inputs.width, 'number');
  assert.equal(typeof workflow['11'].inputs.height, 'number');
  assert.equal(workflow['11'].inputs.batch_size, 1);
  assert.equal(workflow['8'].inputs.noise_seed, seed);
  assert.equal(typeof workflow['8'].inputs.noise_seed, 'number');
  assert.equal(workflow['9'].inputs.sampler_name, 'euler');
  assert.equal(
    workflow['10'].inputs.sigmas,
    '1.0, 0.961054, 0.918949, 0.769302, 0.545554, 0.222292, 0',
    '固定 6 步 ManualSigmas',
  );
  assert.deepEqual(workflow['12'].inputs.noise, ['8', 0]);
  assert.deepEqual(workflow['12'].inputs.guider, ['7', 0]);
  assert.deepEqual(workflow['12'].inputs.sampler, ['9', 0]);
  assert.deepEqual(workflow['12'].inputs.sigmas, ['10', 0]);
  assert.deepEqual(workflow['12'].inputs.latent_image, ['11', 0]);
  assert.deepEqual(workflow['13'].inputs.samples, ['12', 0]);
  assert.deepEqual(workflow['13'].inputs.vae, ['3', 0]);
  assert.deepEqual(workflow['14'].inputs.images, ['13', 0]);
  assert.equal(workflow['14'].inputs.filename_prefix, 'moguya_qwen_text_to_image');
  const serialized = JSON.stringify(workflow);
  assert.equal(serialized.includes('{{'), false, '占位符应全部被替换');
  assert.equal(serialized.includes('image_name'), false, 'T2I 工作流不应引用 image_name');
  assert.equal(serialized.includes('mask_name'), false);
  assert.equal(serialized.includes('LoadImage'), false);
  assert.equal(serialized.includes('GetImageSize'), false);
  assert.equal(serialized.includes('CheckpointLoader'), false);
}

let fixture;
let sdFixture;
let fluxFixture;
let promptEditFixture;
let outpaintFixture;
let textToImageFixture;

before(async () => {
  fixture = await createQwenPluginFixture({ seed: true });
  sdFixture = await createSd15PluginFixture({ seed: true });
  fluxFixture = await createFluxPluginFixture({ seed: true });
  promptEditFixture = await createPromptEditPluginFixture({ seed: true });
  outpaintFixture = await createOutpaintPluginFixture({ seed: true });
  textToImageFixture = await createTextToImagePluginFixture({ seed: true });
});

after(async () => {
  await fixture?.cleanup();
  await sdFixture?.cleanup();
  await fluxFixture?.cleanup();
  await promptEditFixture?.cleanup();
  await outpaintFixture?.cleanup();
  await textToImageFixture?.cleanup();
});

function localSettingsFor(activeFixture, baseUrl, overrides = {}) {
  return {
    models: [],
    comfyuiConfigs: [],
    localComfyui: {
      enabled: true,
      baseUrl,
      apiKey: 'local-secret',
      installDir: activeFixture.installDir,
      ...overrides,
    },
  };
}

function localSettings(baseUrl, overrides = {}) {
  return localSettingsFor(fixture, baseUrl, overrides);
}

/**
 * 用真实 Qwen 插件跑一次本地 ComfyUI。
 * mask: 'left'（默认，左半边白遮罩）| 'empty'（全黑遮罩）| 'none'（不传 mask）。
 */
function runQwen({
  baseUrl,
  settings,
  mask = 'left',
  options,
  requestOverrides = {},
  provider,
}) {
  const resolvedSettings = settings || localSettings(baseUrl);
  const request = {
    pluginId: REAL_PLUGIN_ID,
    image: INPUT_IMAGE,
    ...(mask === 'left' ? { mask: INPUT_MASK } : mask === 'empty' ? { mask: EMPTY_MASK } : {}),
    provider: provider || { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
    prompt: 'remove the local watermark',
    options: { seed: 2024, timeoutMs: 10_000, ...(options || {}) },
    ...requestOverrides,
  };
  return runPlugin({
    pluginsRoot: fixture.pluginsRoot,
    getSettings: () => resolvedSettings,
    request,
    log: quietLog,
  });
}

/**
 * 用真实 SD 1.5 插件跑一次本地 ComfyUI。
 * mask: 'left'（默认，左半边白遮罩）| 'empty'（全黑遮罩）| 'none'（不传 mask）。
 */
function runSd({
  baseUrl,
  settings,
  mask = 'left',
  options,
  prompt,
  requestOverrides = {},
  provider,
} = {}) {
  const resolvedSettings = settings || localSettingsFor(sdFixture, baseUrl);
  const request = {
    pluginId: SD15_PLUGIN_ID,
    image: INPUT_IMAGE,
    ...(mask === 'left' ? { mask: INPUT_MASK } : mask === 'empty' ? { mask: EMPTY_MASK } : {}),
    provider: provider || { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
    ...(prompt !== undefined ? { prompt } : {}),
    options: { seed: 2025, timeoutMs: 10_000, ...(options || {}) },
    ...requestOverrides,
  };
  return runPlugin({
    pluginsRoot: sdFixture.pluginsRoot,
    getSettings: () => resolvedSettings,
    request,
    log: quietLog,
  });
}

/**
 * 用真实 FLUX.1 Fill Dev 插件跑一次本地 ComfyUI。
 * mask: 'left'（默认，左半边白遮罩）| 'empty'（全黑遮罩）| 'none'（不传 mask）。
 */
function runFlux({
  baseUrl,
  settings,
  mask = 'left',
  options,
  prompt,
  requestOverrides = {},
  provider,
} = {}) {
  const resolvedSettings = settings || localSettingsFor(fluxFixture, baseUrl);
  const request = {
    pluginId: FLUX_PLUGIN_ID,
    image: INPUT_IMAGE,
    ...(mask === 'left' ? { mask: INPUT_MASK } : mask === 'empty' ? { mask: EMPTY_MASK } : {}),
    provider: provider || { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
    ...(prompt !== undefined ? { prompt } : {}),
    options: { seed: 2026, timeoutMs: 10_000, ...(options || {}) },
    ...requestOverrides,
  };
  return runPlugin({
    pluginsRoot: fluxFixture.pluginsRoot,
    getSettings: () => resolvedSettings,
    request,
    log: quietLog,
  });
}

/** 用真实提示词修图插件跑一次本地 ComfyUI；默认无遮罩（mask 可选传入，用于验证不会被使用）。 */
function runPromptEdit({
  baseUrl,
  settings,
  mask,
  options,
  prompt,
  requestOverrides = {},
  provider,
} = {}) {
  const resolvedSettings = settings || localSettingsFor(promptEditFixture, baseUrl);
  const request = {
    pluginId: PROMPT_EDIT_PLUGIN_ID,
    image: INPUT_IMAGE,
    ...(mask ? { mask } : {}),
    provider: provider || { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
    ...(prompt !== undefined ? { prompt } : {}),
    options: { seed: 2027, timeoutMs: 10_000, ...(options || {}) },
    ...requestOverrides,
  };
  return runPlugin({
    pluginsRoot: promptEditFixture.pluginsRoot,
    getSettings: () => resolvedSettings,
    request,
    log: quietLog,
  });
}

/** 用真实扩图插件跑一次本地 ComfyUI；默认不传 prompt（由插件补齐固定扩图指令）。 */
function runOutpaint({
  baseUrl,
  settings,
  options,
  prompt,
  requestOverrides = {},
  provider,
} = {}) {
  const resolvedSettings = settings || localSettingsFor(outpaintFixture, baseUrl);
  const request = {
    pluginId: OUTPAINT_PLUGIN_ID,
    image: INPUT_IMAGE,
    provider: provider || { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
    ...(prompt !== undefined ? { prompt } : {}),
    options: { seed: 2028, timeoutMs: 10_000, ...(options || {}) },
    ...requestOverrides,
  };
  return runPlugin({
    pluginsRoot: outpaintFixture.pluginsRoot,
    getSettings: () => resolvedSettings,
    request,
    log: quietLog,
  });
}

/** 用真实提示词画图插件跑一次本地 ComfyUI；默认传 1×1 占位图满足通用 request.image 约定。 */
function runTextToImage({
  baseUrl,
  settings,
  options,
  prompt,
  image = PLACEHOLDER_1X1,
  requestOverrides = {},
  provider,
} = {}) {
  const resolvedSettings = settings || localSettingsFor(textToImageFixture, baseUrl);
  const request = {
    pluginId: TEXT_TO_IMAGE_PLUGIN_ID,
    image,
    provider: provider || { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
    ...(prompt !== undefined ? { prompt } : {}),
    options: { seed: 2029, timeoutMs: 10_000, ...(options || {}) },
    ...requestOverrides,
  };
  return runPlugin({
    pluginsRoot: textToImageFixture.pluginsRoot,
    getSettings: () => resolvedSettings,
    request,
    log: quietLog,
  });
}

// ---------------------------------------------------------------------------
// 纯函数：占位符替换
// ---------------------------------------------------------------------------

test('resolveWorkflowTemplate 替换占位符并保留数字/字符串类型', () => {
  const template = JSON.stringify({
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{checkpoint}}' } },
    '2': { class_type: 'LoadImage', inputs: { image: '{{image_name}}' } },
    '3': { class_type: 'LoadImageMask', inputs: { image: '{{mask_name}}' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } },
    '5': { class_type: 'CLIPTextEncode', inputs: { text: '{{negative_prompt}}' } },
    '7': {
      class_type: 'KSampler',
      inputs: {
        seed: '{{seed}}',
        steps: '{{steps}}',
        cfg: '{{cfg}}',
        denoise: '{{denoise}}',
        note: 'seed={{seed}}, steps={{steps}}',
        sampler_name: 'dpmpp_2m',
      },
    },
  });
  const values = {
    checkpoint: 'model-v1.safetensors',
    image_name: 'input image.png',
    mask_name: 'mask.png',
    prompt: '去水印\n第二行 "quoted"',
    negative_prompt: '',
    seed: 424242,
    steps: 24,
    cfg: 7.5,
    denoise: 0.65,
  };

  const wf = resolveWorkflowTemplate(template, values);
  assert.equal(wf['1'].inputs.ckpt_name, 'model-v1.safetensors');
  assert.equal(wf['2'].inputs.image, 'input image.png');
  assert.equal(wf['3'].inputs.image, 'mask.png');
  assert.equal(wf['4'].inputs.text, '去水印\n第二行 "quoted"');
  assert.equal(wf['5'].inputs.text, '');

  // 整个字符串恰为占位符时保留数字类型（ComfyUI KSampler 要求 number）
  assert.equal(wf['7'].inputs.seed, 424242);
  assert.equal(typeof wf['7'].inputs.seed, 'number');
  assert.equal(wf['7'].inputs.steps, 24);
  assert.equal(typeof wf['7'].inputs.steps, 'number');
  assert.equal(wf['7'].inputs.cfg, 7.5);
  assert.equal(typeof wf['7'].inputs.cfg, 'number');
  assert.equal(wf['7'].inputs.denoise, 0.65);
  assert.equal(typeof wf['7'].inputs.denoise, 'number');

  // 嵌在字符串中的占位符按文本替换
  assert.equal(wf['7'].inputs.note, 'seed=424242, steps=24');
  assert.equal(wf['7'].inputs.sampler_name, 'dpmpp_2m');
  assert.ok(!JSON.stringify(wf).includes('{{'), '不应残留占位符');
  assert.ok(template.includes('{{seed}}'), '原模板不应被修改');
});

test('resolveWorkflowTemplate 对无法填充的占位符、非法 JSON、非对象工作流报错', () => {
  assert.throws(
    () => resolveWorkflowTemplate('{"a":{"inputs":{"x":"{{missing_key}}"}}}', { seed: 1 }),
    (err) => {
      assert.match(err.message, /无法填充的占位符/);
      assert.match(err.message, /missing_key/);
      return true;
    },
  );
  // 值为 null 也视为缺失
  assert.throws(
    () => resolveWorkflowTemplate('{"a":{"inputs":{"x":"{{prompt}}"}}}', { prompt: null }),
    /无法填充的占位符/,
  );
  assert.throws(() => resolveWorkflowTemplate('not-json', {}), /不是有效的 JSON/);
  assert.throws(() => resolveWorkflowTemplate('[]', {}), /API 格式的对象/);
  assert.throws(() => resolveWorkflowTemplate('"string"', {}), /API 格式的对象/);
  assert.throws(() => resolveWorkflowTemplate('null', {}), /API 格式的对象/);
});

// ---------------------------------------------------------------------------
// Checkpoint 列表
// ---------------------------------------------------------------------------

test('getComfyCheckpoints 读取 /object_info/CheckpointLoaderSimple，缺失时回退 /object_info', async () => {
  const single = await startMockComfyUi();
  try {
    const list = await getComfyCheckpoints({ baseUrl: single.baseUrl });
    assert.deepEqual(list, EXPECTED_CHECKPOINTS);
    assert.equal(single.state.checkpointCalls.length, 1);
    assert.equal(single.state.checkpointCalls[0].path, '/object_info/CheckpointLoaderSimple');
  } finally {
    await single.close();
  }

  const aggregateOnly = await startMockComfyUi({ checkpointMode: 'aggregate-only' });
  try {
    const list = await getComfyCheckpoints({ baseUrl: aggregateOnly.baseUrl });
    assert.deepEqual(list, EXPECTED_CHECKPOINTS);
    assert.deepEqual(
      aggregateOnly.state.checkpointCalls.map((c) => c.path),
      ['/object_info/CheckpointLoaderSimple', '/object_info'],
    );
  } finally {
    await aggregateOnly.close();
  }

  const none = await startMockComfyUi({ checkpointMode: 'none' });
  try {
    assert.deepEqual(await getComfyCheckpoints({ baseUrl: none.baseUrl }), []);
  } finally {
    await none.close();
  }
});

// ---------------------------------------------------------------------------
// testComfyUi / testProvider
// ---------------------------------------------------------------------------

test('testComfyUi 成功：返回版本、设备与 Checkpoint 详情（pluginHost.testProvider 同路径）', async () => {
  const mock = await startMockComfyUi();
  try {
    const result = await testComfyUi({ baseUrl: mock.baseUrl });
    assert.equal(result.ok, true);
    assert.match(result.message, /已连接 ComfyUI 0\.3\.99/);
    assert.match(result.message, /Mock GPU/);
    assert.match(result.message, /发现 2 个 Checkpoint/);
    assert.equal(result.details.baseUrl, mock.baseUrl);
    assert.equal(result.details.version, '0.3.99');
    assert.deepEqual(result.details.checkpoints, EXPECTED_CHECKPOINTS);
    assert.equal(result.details.firstCheckpoint, EXPECTED_CHECKPOINTS[0]);
    assert.equal(mock.state.systemStatsCalls, 1);

    const viaHost = await testProvider({
      getSettings: () => ({
        models: [],
        comfyuiConfigs: [{ id: 'comfy-1', name: 'Mock ComfyUI', baseUrl: mock.baseUrl }],
      }),
      target: { kind: 'comfyui', id: 'comfy-1' },
    });
    assert.equal(viaHost.ok, true);
    assert.match(viaHost.message, /已连接 ComfyUI/);
    assert.deepEqual(viaHost.details.checkpoints, EXPECTED_CHECKPOINTS);
    assert.equal(viaHost.details.firstCheckpoint, EXPECTED_CHECKPOINTS[0]);
  } finally {
    await mock.close();
  }
});

test('testComfyUi 失败：HTTP 401/500、非法地址与连接被拒绝均返回 ok:false 与可读消息', async () => {
  const unauthorized = await startMockComfyUi({
    systemStatsStatus: 401,
    systemStatsBody: { error: 'unauthorized mock' },
  });
  try {
    const result = await testComfyUi({ baseUrl: unauthorized.baseUrl });
    assert.equal(result.ok, false);
    assert.match(result.message, /HTTP 401/);
    assert.match(result.message, /unauthorized mock/);
    assert.match(result.message, /请检查 API Key/);

    const viaHost = await testProvider({
      getSettings: () => ({
        models: [],
        comfyuiConfigs: [{ id: 'comfy-1', name: 'Mock ComfyUI', baseUrl: unauthorized.baseUrl }],
      }),
      target: { kind: 'comfyui', id: 'comfy-1' },
    });
    assert.equal(viaHost.ok, false);
    assert.match(viaHost.message, /HTTP 401/);
  } finally {
    await unauthorized.close();
  }

  const serverError = await startMockComfyUi({ systemStatsStatus: 500 });
  try {
    const result = await testComfyUi({ baseUrl: serverError.baseUrl });
    assert.equal(result.ok, false);
    assert.match(result.message, /HTTP 500/);
  } finally {
    await serverError.close();
  }

  const invalidUrl = await testComfyUi({ baseUrl: 'not-a-valid-url' });
  assert.equal(invalidUrl.ok, false);
  assert.match(invalidUrl.message, /不是有效的 URL/);

  const invalidProtocol = await testComfyUi({ baseUrl: 'ftp://127.0.0.1:21' });
  assert.equal(invalidProtocol.ok, false);
  assert.match(invalidProtocol.message, /只支持 http/);

  // 启动后立刻关闭 → 拿到一个没有监听的本地端口
  const dead = await startMockComfyUi();
  const deadUrl = dead.baseUrl;
  await dead.close();
  const refused = await testComfyUi({ baseUrl: deadUrl });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /无法连接 ComfyUI|连接被拒绝|ECONNREFUSED/);
});

// ---------------------------------------------------------------------------
// 带 Checkpoint 的通用 ComfyUI 工作流（provider 层）
// ---------------------------------------------------------------------------

test('runComfyWorkflow（含 CheckpointLoader 的工作流）：自动取 checkpoint、上传 image+mask、占位符类型正确', async () => {
  const mock = await startMockComfyUi();
  try {
    const result = await runComfyWorkflow({
      config: { baseUrl: mock.baseUrl, apiKey: 'comfy-secret' },
      image: INPUT_IMAGE,
      mask: INPUT_MASK,
      workflowTemplate: CHECKPOINT_WORKFLOW_TEXT,
      prompt: 'remove the watermark text',
      negativePrompt: 'blurry, low quality',
      seed: 424242,
      steps: 30,
      cfg: 6.5,
      denoise: 0.8,
      timeoutMs: 10_000,
    });

    assert.equal(result.meta.checkpoint, EXPECTED_CHECKPOINTS[0]);
    assert.equal(result.meta.promptId, 'mock-prompt-1');
    assert.equal(result.meta.output.filename, 'mock-output.png');
    assert.equal(typeof result.meta.durationMs, 'number');
    assert.match(result.image, /^data:image\/png;base64,/);
    assert.equal((await imageMeta(decodeDataUrl(result.image).buffer)).width, 64);

    // 自动查询 Checkpoint 列表
    assert.deepEqual(
      mock.state.checkpointCalls.map((c) => c.path),
      ['/object_info/CheckpointLoaderSimple'],
    );

    // 上传 image + mask 各一次
    assert.equal(mock.state.uploads.length, 2);
    const imageUpload = mock.state.uploads.find((u) => /-image\.png$/.test(u.filename));
    const maskUpload = mock.state.uploads.find((u) => /-mask\.png$/.test(u.filename));
    assert.ok(imageUpload, '应上传输入图（-image.png）');
    assert.ok(maskUpload, '应上传 mask（-mask.png）');
    assert.equal(imageUpload.field, 'image');
    assert.equal(maskUpload.field, 'image');
    assert.notEqual(imageUpload.filename, maskUpload.filename);
    assert.ok(!imageUpload.buffer.equals(maskUpload.buffer), '遮罩内容应与输入图不同');
    assert.equal(imageUpload.contentType, 'image/png');
    assert.equal(maskUpload.contentType, 'image/png');
    assert.equal(imageUpload.fields.type, 'input');
    assert.equal(imageUpload.fields.overwrite, 'true');
    assert.equal((await imageMeta(imageUpload.buffer)).width, 32);
    assert.equal((await imageMeta(maskUpload.buffer)).height, 24);

    // /prompt 提交的工作流
    assert.equal(mock.state.promptCalls.length, 1);
    const { body, workflow } = mock.state.promptCalls[0];
    assert.ok(body && typeof body === 'object');
    assert.match(body.client_id, /^moguya-/);
    assert.equal(workflow['1'].inputs.ckpt_name, EXPECTED_CHECKPOINTS[0]);
    assert.equal(typeof workflow['1'].inputs.ckpt_name, 'string');
    assert.equal(workflow['2'].inputs.image, imageUpload.filename);
    assert.equal(workflow['3'].inputs.image, maskUpload.filename);
    assert.equal(workflow['4'].inputs.text, 'remove the watermark text');
    assert.equal(typeof workflow['4'].inputs.text, 'string');
    assert.equal(workflow['5'].inputs.text, 'blurry, low quality');
    assert.equal(workflow['7'].inputs.seed, 424242);
    assert.equal(typeof workflow['7'].inputs.seed, 'number');
    assert.equal(workflow['7'].inputs.steps, 30);
    assert.equal(typeof workflow['7'].inputs.steps, 'number');
    assert.equal(workflow['7'].inputs.cfg, 6.5);
    assert.equal(typeof workflow['7'].inputs.cfg, 'number');
    assert.equal(workflow['7'].inputs.denoise, 0.8);
    assert.equal(typeof workflow['7'].inputs.denoise, 'number');
    assert.equal(workflow['9'].inputs.filename_prefix, 'moguya_watermark');
    assert.equal(JSON.stringify(workflow).includes('{{'), false, '占位符应全部被替换');

    // apiKey → Authorization
    assert.equal(mock.state.promptCalls[0].headers.authorization, 'Bearer comfy-secret');
    assert.equal(imageUpload.headers.authorization, 'Bearer comfy-secret');

    // 首次 history 即返回结果；随后只请求一次 /view
    assert.equal(mock.state.historyCalls.length, 1);
    assert.equal(mock.state.historyCalls[0].promptId, 'mock-prompt-1');
    assert.equal(mock.state.viewCalls.length, 1);
    assert.equal(mock.state.viewCalls[0].filename, 'mock-output.png');
    assert.equal(mock.state.viewCalls[0].type, 'output');
  } finally {
    await mock.close();
  }
});

test('Checkpoint 优先级：options.checkpoint > config.defaultCheckpoint > 自动取列表第一个', async () => {
  // 1) options.checkpoint 显式指定
  const explicit = await startMockComfyUi();
  try {
    const result = await runComfyWorkflow({
      config: { baseUrl: explicit.baseUrl },
      image: INPUT_IMAGE,
      mask: INPUT_MASK,
      workflowTemplate: CHECKPOINT_WORKFLOW_TEXT,
      prompt: 'remove watermark',
      checkpoint: 'explicit-checkpoint.safetensors',
      timeoutMs: 10_000,
    });
    assert.equal(result.meta.checkpoint, 'explicit-checkpoint.safetensors');
    assert.equal(
      explicit.state.promptCalls[0].workflow['1'].inputs.ckpt_name,
      'explicit-checkpoint.safetensors',
    );
    assert.equal(explicit.state.checkpointCalls.length, 0, '显式 checkpoint 不应触发自动查询');
  } finally {
    await explicit.close();
  }

  // 2) config.defaultCheckpoint
  const configured = await startMockComfyUi();
  try {
    const result = await runComfyWorkflow({
      config: { baseUrl: configured.baseUrl, defaultCheckpoint: 'config-default.safetensors' },
      image: INPUT_IMAGE,
      mask: INPUT_MASK,
      workflowTemplate: CHECKPOINT_WORKFLOW_TEXT,
      prompt: 'remove watermark',
      timeoutMs: 10_000,
    });
    assert.equal(result.meta.checkpoint, 'config-default.safetensors');
    assert.equal(
      configured.state.promptCalls[0].workflow['1'].inputs.ckpt_name,
      'config-default.safetensors',
    );
    assert.equal(configured.state.checkpointCalls.length, 0, '已配置默认 checkpoint 不应查询列表');
  } finally {
    await configured.close();
  }
});

test('带 checkpoint 的工作流缺遮罩时 provider 拒绝；不引用 mask 的工作流无遮罩可运行', async () => {
  const mock = await startMockComfyUi();
  try {
    const config = { baseUrl: mock.baseUrl, defaultCheckpoint: 'mock-checkpoint.safetensors' };

    await assert.rejects(
      () =>
        runComfyWorkflow({
          config,
          image: INPUT_IMAGE,
          workflowTemplate: CHECKPOINT_WORKFLOW_TEXT,
          prompt: 'remove watermark',
          timeoutMs: 2_000,
        }),
      (err) => {
        assert.match(err.message, /ComfyUI 去水印需要先涂抹水印区域/);
        return true;
      },
    );
    assert.equal(mock.state.promptCalls.length, 0, '缺少遮罩时不应提交工作流');
    assert.equal(mock.state.uploads.length, 1, 'provider 先上传输入图，然后才检查遮罩');

    // 自定义不引用 {{mask_name}} 的工作流：无遮罩也可运行，只上传 image
    const uploadsBefore = mock.state.uploads.length;
    const result = await runComfyWorkflow({
      config: { baseUrl: mock.baseUrl },
      image: INPUT_IMAGE,
      workflowTemplate: NO_MASK_WORKFLOW_TEXT,
      prompt: 'remove watermark',
      seed: 99,
      timeoutMs: 10_000,
    });
    assert.equal(mock.state.uploads.length, uploadsBefore + 1);
    assert.equal(mock.state.uploads.at(-1).field, 'image');
    const workflow = mock.state.promptCalls.at(-1).workflow;
    assert.equal(workflow['1'].inputs.image, mock.state.uploads.at(-1).filename);
    assert.equal(workflow['2'].inputs.filename_prefix, 'moguya_watermark');
    assert.equal(JSON.stringify(workflow).includes('{{'), false);
    assert.equal(result.meta.checkpoint, '', '无 checkpoint 工作流不应解析 checkpoint');
    assert.equal(mock.state.checkpointCalls.length, 0);
  } finally {
    await mock.close();
  }
});

test('自动选择 Checkpoint 失败：带 checkpoint 的工作流返回可读错误且不提交工作流', async () => {
  const noCheckpoint = await startMockComfyUi({ checkpointMode: 'none' });
  try {
    await assert.rejects(
      () =>
        runComfyWorkflow({
          config: { baseUrl: noCheckpoint.baseUrl },
          image: INPUT_IMAGE,
          mask: INPUT_MASK,
          workflowTemplate: CHECKPOINT_WORKFLOW_TEXT,
          prompt: 'remove watermark',
          timeoutMs: 2_000,
        }),
      /未找到可用的 Checkpoint/,
    );
    assert.equal(noCheckpoint.state.uploads.length, 0, 'checkpoint 解析在 upload 之前');
    assert.equal(noCheckpoint.state.promptCalls.length, 0);
    assert.ok(
      noCheckpoint.state.checkpointCalls.some((c) => c.path === '/object_info/CheckpointLoaderSimple'),
    );
  } finally {
    await noCheckpoint.close();
  }
});

// ---------------------------------------------------------------------------
// 通用 comfyui 类型插件 fixture（真实远程 ComfyUI 插件已删除，仅用于覆盖类型/工作流覆盖/pluginSettings）
// ---------------------------------------------------------------------------

test('临时 comfyui fixture：远程 comfyui 类型 + checkpoint 工作流 + pluginSettings/request 覆盖 + options.workflow', async () => {
  const tmp = await makeTempDir('moguya-comfy-fixture-');
  const pluginsRoot = path.join(tmp, 'plugins');
  const mock = await startMockComfyUi();
  try {
    await writeComfyFixturePlugin({
      pluginsRoot,
      id: 'fixture-comfyui',
      manifest: {
        workflow: 'workflows/inpaint.json',
        supportsWorkflowOverride: true,
        defaults: { prompt: 'fixture default prompt', preserveSize: true },
      },
      workflowTemplate: CHECKPOINT_WORKFLOW_TEXT,
    });
    const settings = {
      models: [],
      comfyuiConfigs: [
        { id: 'comfy-1', name: 'Mock Remote ComfyUI', baseUrl: mock.baseUrl, apiKey: 'comfy-secret' },
      ],
      pluginSettings: {
        'fixture-comfyui': {
          enabled: true,
          prompt: 'settings prompt for watermark',
          negativePrompt: 'settings negative',
          checkpoint: 'settings-checkpoint.safetensors',
          steps: 11,
          cfg: 5.5,
          denoise: 0.5,
          preserveSize: false,
        },
      },
    };
    const runFixture = (requestOverrides = {}) =>
      runPlugin({
        pluginsRoot,
        getSettings: () => settings,
        request: {
          pluginId: 'fixture-comfyui',
          image: INPUT_IMAGE,
          mask: INPUT_MASK,
          provider: { kind: 'comfyui', id: 'comfy-1' },
          options: { seed: 20250101, timeoutMs: 10_000 },
          ...requestOverrides,
        },
        log: quietLog,
      });

    // 1) 只给 seed：提示词/负向/checkpoint/采样参数/preserveSize 都来自 pluginSettings
    const fromSettings = await runFixture();
    assert.equal(fromSettings.ok, true, fromSettings.ok ? '' : fromSettings.error);
    assert.equal(fromSettings.meta.pluginId, 'fixture-comfyui');
    assert.equal(fromSettings.meta.providerType, 'comfyui');
    assert.equal(fromSettings.meta.providerId, 'comfy-1');
    assert.equal(fromSettings.meta.checkpoint, 'settings-checkpoint.safetensors');
    assert.equal(fromSettings.meta.preserveSize, false);
    assert.equal(fromSettings.meta.width, 64);
    assert.equal(fromSettings.meta.height, 48);
    const firstWorkflow = mock.state.promptCalls[0].workflow;
    assert.equal(firstWorkflow['1'].inputs.ckpt_name, 'settings-checkpoint.safetensors');
    assert.equal(firstWorkflow['4'].inputs.text, 'settings prompt for watermark');
    assert.equal(firstWorkflow['5'].inputs.text, 'settings negative');
    assert.equal(firstWorkflow['7'].inputs.steps, 11);
    assert.equal(firstWorkflow['7'].inputs.cfg, 5.5);
    assert.equal(firstWorkflow['7'].inputs.denoise, 0.5);
    assert.equal(firstWorkflow['7'].inputs.seed, 20250101);
    assert.equal(mock.state.checkpointCalls.length, 0, 'pluginSettings.checkpoint 生效后不应自动查询');
    assert.equal(mock.state.uploads.length, 2);
    assert.equal(mock.state.promptCalls[0].headers.authorization, 'Bearer comfy-secret');

    // 2) request 的 prompt / negativePrompt / options 覆盖 pluginSettings
    const overridden = await runFixture({
      prompt: 'request prompt wins',
      negativePrompt: 'request negative wins',
      options: {
        checkpoint: 'request-checkpoint.safetensors',
        steps: 22,
        cfg: 8,
        denoise: 0.8,
        preserveSize: true,
        seed: 20250102,
        timeoutMs: 10_000,
      },
    });
    assert.equal(overridden.ok, true, overridden.ok ? '' : overridden.error);
    const secondWorkflow = mock.state.promptCalls[1].workflow;
    assert.equal(secondWorkflow['1'].inputs.ckpt_name, 'request-checkpoint.safetensors');
    assert.equal(secondWorkflow['4'].inputs.text, 'request prompt wins');
    assert.equal(secondWorkflow['5'].inputs.text, 'request negative wins');
    assert.equal(secondWorkflow['7'].inputs.steps, 22);
    assert.equal(secondWorkflow['7'].inputs.cfg, 8);
    assert.equal(secondWorkflow['7'].inputs.denoise, 0.8);
    assert.equal(secondWorkflow['7'].inputs.seed, 20250102);
    assert.equal(overridden.meta.checkpoint, 'request-checkpoint.safetensors');
    assert.equal(overridden.meta.preserveSize, true);
    assert.equal(overridden.meta.width, 32);
    assert.equal(overridden.meta.height, 24);

    // 3) options.workflow 覆盖模板（无遮罩也可运行，只上传 image）
    const uploadsBefore = mock.state.uploads.length;
    const customRun = await runFixture({
      mask: undefined,
      prompt: 'custom workflow prompt',
      options: { workflow: NO_MASK_WORKFLOW_TEXT, seed: 9, timeoutMs: 10_000 },
    });
    assert.equal(customRun.ok, true, customRun.ok ? '' : customRun.error);
    assert.equal(mock.state.uploads.length, uploadsBefore + 1, '无遮罩只上传输入图');
    const customWf = mock.state.promptCalls.at(-1).workflow;
    assert.deepEqual(Object.keys(customWf).sort(), ['1', '2'], '应使用 options.workflow');
    assert.equal(customWf['1'].inputs.image, mock.state.uploads.at(-1).filename);
    assert.equal(customWf['2'].inputs.filename_prefix, 'moguya_watermark');
  } finally {
    await mock.close();
    await cleanupTempDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// 真实 Qwen-Image 2.1 插件 + 本地 ComfyUI（mock）
// ---------------------------------------------------------------------------

test('端到端 runPlugin(Qwen 真实插件，有遮罩)：单张 image 上传（红轮廓）、prompt 后缀、17 节点工作流、不查 checkpoint', async () => {
  const mock = await startMockComfyUi();
  try {
    // 故意放同 id 的远程 comfyuiConfigs：本地插件必须只读 localComfyui，不能回落它。
    const settings = {
      ...localSettings(mock.baseUrl),
      comfyuiConfigs: [
        {
          id: 'local',
          name: '同 id 的远程连接（不应被使用）',
          baseUrl: 'http://127.0.0.1:9',
          apiKey: 'remote-key',
        },
      ],
    };
    const result = await runQwen({
      settings,
      mask: 'left',
      options: { seed: 424242 },
    });
    assert.equal(result.ok, true, result.ok ? '' : result.error);

    // 输出图：preserveSize=true，把 mock 的 64x48 缩回输入 32x24
    assert.match(result.image, /^data:image\/png;base64,/);
    const outMeta = await imageMeta(decodeDataUrl(result.image).buffer);
    assert.equal(outMeta.width, 32);
    assert.equal(outMeta.height, 24);
    assert.equal(outMeta.format, 'png');

    assert.equal(result.meta.pluginId, REAL_PLUGIN_ID);
    assert.equal(result.meta.providerKind, 'comfyui');
    assert.equal(result.meta.providerType, 'local-comfyui');
    assert.equal(result.meta.providerId, 'local');
    assert.equal(result.meta.variant, 'qwen-image-2.1-remove-object-6step');
    assert.equal(result.meta.modelRepo, 'PrunaAI/P-Q-Image-2.1-Remove-Object');
    assert.equal(result.meta.preserveSize, true);
    assert.equal(result.meta.width, 32);
    assert.equal(result.meta.height, 24);
    assert.equal(result.meta.maskOutlineApplied, true);
    assert.equal(result.meta.checkpoint, '');
    assert.equal(result.meta.promptId, 'mock-prompt-1');
    assert.equal(result.meta.output.filename, 'mock-output.png');
    assert.equal(typeof result.meta.durationMs, 'number');

    // 上传：仅 1 张处理后的输入图；遮罩被宿主转成红轮廓，不再上传 mask 文件
    assert.equal(mock.state.uploads.length, 1, '有 mask 时也只会调用一次 /upload/image（仅输入图）');
    const imageUpload = mock.state.uploads[0];
    assert.equal(imageUpload.field, 'image');
    assert.match(imageUpload.filename, /-image\.png$/);
    assert.equal(imageUpload.contentType, 'image/png');
    assert.equal(imageUpload.fields.type, 'input');
    assert.equal(imageUpload.fields.overwrite, 'true');
    assert.equal(imageUpload.headers.authorization, 'Bearer local-secret');
    assert.equal(mock.state.uploads.some((u) => /-mask\.png$/.test(u.filename)), false);

    // 上传图应是画了红轮廓的图：mask 左半边（x<16）为白色，轮廓在 x=18..20；gap x=16..17 保持原图
    const uploadedMeta = await imageMeta(imageUpload.buffer);
    assert.equal(uploadedMeta.width, 32);
    assert.equal(uploadedMeta.height, 24);
    const uploadedRgba = await readRgba(imageUpload.buffer);
    for (const x of [18, 19, 20]) {
      const p = (12 * uploadedRgba.width + x) * 4;
      assert.deepEqual(
        [...uploadedRgba.data.subarray(p, p + 4)],
        RED_PIXEL,
        `上传图 (${x},12) 应为纯红轮廓`,
      );
    }
    for (const x of [10, 15, 16, 17, 21]) {
      const p = (12 * uploadedRgba.width + x) * 4;
      assert.deepEqual(
        [...uploadedRgba.data.subarray(p, p + 4)],
        ORIGINAL_PIXEL,
        `上传图 (${x},12) 应保持原图（mask 内部/gap/ring 外）`,
      );
    }
    // 遮罩原本左半边也是白色；处理后 mask 文件未上传，因此这里只看上传图已画轮廓。

    // /prompt：17 节点 Qwen 工作流 + 宿主追加英文后缀
    assert.equal(mock.state.promptCalls.length, 1);
    const { body, workflow } = mock.state.promptCalls[0];
    assert.ok(body && typeof body === 'object');
    assert.match(body.client_id, /^moguya-/);
    assert.equal(mock.state.promptCalls[0].headers.authorization, 'Bearer local-secret');
    assertQwenWorkflow(workflow, {
      imageName: imageUpload.filename,
      prompt: `remove the local watermark ${PRESERVE_PROMPT} ${PROMPT_SUFFIX}`,
      negativePrompt: '',
      seed: 424242,
    });
    assert.equal(
      workflow['9'].inputs.prompt,
      `remove the local watermark ${PRESERVE_PROMPT} ${PROMPT_SUFFIX}`,
    );
    assert.equal(workflow['9'].inputs.prompt.includes('outside the red outline'), true);
    assert.equal(workflow['9'].inputs.prompt.includes('The area to edit is outlined in red'), true);

    // 新工作流不引用 checkpoint：不应查询 /object_info，也不会有 checkpoint 占位符/节点
    assert.equal(mock.state.checkpointCalls.length, 0, '新工作流不得请求 /object_info');
    assert.equal(
      mock.state.requests.some((r) => r.path.includes('object_info')),
      false,
      '请求记录中不应出现 /object_info',
    );
    assert.equal(JSON.stringify(workflow).includes('CheckpointLoader'), false);

    // 首次 history 即返回；只请求一次 /view
    assert.equal(mock.state.historyCalls.length, 1);
    assert.equal(mock.state.historyCalls[0].promptId, 'mock-prompt-1');
    assert.equal(mock.state.viewCalls.length, 1);
    assert.equal(mock.state.viewCalls[0].filename, 'mock-output.png');
    assert.equal(mock.state.viewCalls[0].type, 'output');
  } finally {
    await mock.close();
  }
});

test('Qwen 真实插件无遮罩与空遮罩：均成功、不加 promptSuffix、maskOutlineApplied=false、仅上传原图', async () => {
  const mock = await startMockComfyUi();
  try {
    // 1) 不带 mask
    const noMask = await runQwen({ baseUrl: mock.baseUrl, mask: 'none', options: { seed: 11 } });
    assert.equal(noMask.ok, true, noMask.ok ? '' : noMask.error);
    assert.equal(noMask.meta.maskOutlineApplied, false);
    assert.equal(noMask.meta.pluginId, REAL_PLUGIN_ID);
    let wf = mock.state.promptCalls[0].workflow;
    assertQwenWorkflow(wf, {
      imageName: mock.state.uploads[0].filename,
      prompt: 'remove the local watermark',
      negativePrompt: '',
      seed: 11,
    });
    assert.equal(wf['9'].inputs.prompt, 'remove the local watermark', '无 mask 不应追加后缀');
    assert.equal(wf['9'].inputs.prompt.includes(PROMPT_SUFFIX), false);
    assert.equal(mock.state.uploads.length, 1);

    // 2) 传入全黑空遮罩：drawn=false → 与无遮罩等效（不追加后缀、不上传遮罩、不算错）
    const empty = await runQwen({ baseUrl: mock.baseUrl, mask: 'empty', options: { seed: 12 } });
    assert.equal(empty.ok, true, empty.ok ? '' : empty.error);
    assert.equal(empty.meta.maskOutlineApplied, false);
    wf = mock.state.promptCalls[1].workflow;
    assertQwenWorkflow(wf, {
      imageName: mock.state.uploads[1].filename,
      prompt: 'remove the local watermark',
      negativePrompt: '',
      seed: 12,
    });
    assert.equal(wf['9'].inputs.prompt, 'remove the local watermark');
    assert.equal(wf['9'].inputs.prompt.includes(PROMPT_SUFFIX), false);
    assert.equal(mock.state.uploads.length, 2, '空遮罩也不应上传 mask 文件');
    assert.equal(mock.state.uploads.some((u) => /-mask\.png$/.test(u.filename)), false);
    // 无遮罩时上传的是原图，不应出现红轮廓
    const noMaskRgba = await readRgba(mock.state.uploads[0].buffer);
    const p = (12 * noMaskRgba.width + 18) * 4;
    assert.deepEqual([...noMaskRgba.data.subarray(p, p + 4)], ORIGINAL_PIXEL);
  } finally {
    await mock.close();
  }
});

test('Qwen pluginSettings 默认值（prompt/negativePrompt/preserveSize）生效；request 优先；steps/cfg/checkpoint/workflow 被忽略', async () => {
  const mock = await startMockComfyUi();
  try {
    const customWorkflow = JSON.stringify(NO_MASK_WORKFLOW);
    const settings = {
      ...localSettings(mock.baseUrl),
      pluginSettings: {
        [REAL_PLUGIN_ID]: {
          enabled: true,
          prompt: 'settings prompt for watermark',
          negativePrompt: 'settings negative',
          checkpoint: 'settings-checkpoint-should-not-use.safetensors',
          steps: 22,
          cfg: 8,
          denoise: 0.5,
          preserveSize: false,
          workflow: customWorkflow,
        },
      },
    };
    const run = ({ prompt, negativePrompt, options } = {}) =>
      runPlugin({
        pluginsRoot: fixture.pluginsRoot,
        getSettings: () => settings,
        request: {
          pluginId: REAL_PLUGIN_ID,
          image: INPUT_IMAGE,
          provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
          ...(prompt !== undefined ? { prompt } : {}),
          ...(negativePrompt !== undefined ? { negativePrompt } : {}),
          options: {
            seed: 20250101,
            timeoutMs: 10_000,
            workflow: customWorkflow,
            ...(options || {}),
          },
        },
        log: quietLog,
      });

    // 1) 只给 seed：prompt/negativePrompt/preserveSize 来自 pluginSettings；
    //    steps/cfg/checkpoint/workflow 是旧契约字段，Qwen 插件忽略（仍 17 节点内置工作流、cfg=1、不查 checkpoint）
    const fromSettings = await run();
    assert.equal(fromSettings.ok, true, fromSettings.ok ? '' : fromSettings.error);
    assert.equal(fromSettings.meta.maskOutlineApplied, false);
    assert.equal(fromSettings.meta.checkpoint, '');
    assert.equal(fromSettings.meta.preserveSize, false);
    assert.equal(fromSettings.meta.width, 64);
    assert.equal(fromSettings.meta.height, 48);
    assert.equal((await imageMeta(decodeDataUrl(fromSettings.image).buffer)).width, 64);
    let wf = mock.state.promptCalls[0].workflow;
    assertQwenWorkflow(wf, {
      imageName: mock.state.uploads[0].filename,
      prompt: 'settings prompt for watermark',
      negativePrompt: 'settings negative',
      seed: 20250101,
    });
    assert.equal(wf['10'].inputs.cfg, 1, 'Qwen 插件忽略 pluginSettings.cfg，工作流保持内置 cfg=1');
    assert.equal(mock.state.checkpointCalls.length, 0, '忽略 checkpoint，不应查询 /object_info');
    assert.equal(mock.state.uploads.length, 1);

    // 2) request prompt/negativePrompt 与 options.preserveSize 覆盖 pluginSettings
    const overridden = await run({
      prompt: 'request prompt wins',
      negativePrompt: 'request negative wins',
      options: { preserveSize: true, seed: 20250102 },
    });
    assert.equal(overridden.ok, true, overridden.ok ? '' : overridden.error);
    assert.equal(overridden.meta.preserveSize, true);
    assert.equal(overridden.meta.width, 32);
    assert.equal(overridden.meta.height, 24);
    wf = mock.state.promptCalls[1].workflow;
    assertQwenWorkflow(wf, {
      imageName: mock.state.uploads[1].filename,
      prompt: 'request prompt wins',
      negativePrompt: 'request negative wins',
      seed: 20250102,
    });
    assert.equal(mock.state.uploads.length, 2);
    assert.equal(mock.state.checkpointCalls.length, 0);
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// 真实 SD 1.5 Inpainting 插件 + 固定 checkpoint 工作流
// ---------------------------------------------------------------------------

test('SD 1.5 固定 checkpoint 工作流（provider 层）：ckpt_name 写死、不查 /object_info、忽略 defaultCheckpoint 与显式 checkpoint；上传 image+mask 两张', async () => {
  const mock = await startMockComfyUi();
  try {
    const result = await runComfyWorkflow({
      config: {
        baseUrl: mock.baseUrl,
        defaultCheckpoint: 'connection-default-should-not-be-used.safetensors',
      },
      image: INPUT_IMAGE,
      mask: INPUT_MASK,
      workflowTemplate: SD15_WORKFLOW_TEXT,
      prompt: 'remove sd15 watermark',
      negativePrompt: 'sd15 negative',
      checkpoint: 'explicit-should-not-be-used.safetensors',
      seed: 424242,
      steps: 8,
      cfg: 6.25,
      denoise: 0.65,
      timeoutMs: 10_000,
    });

    assert.equal(result.meta.checkpoint, '', '固定 ckpt 不进入 meta.checkpoint（仅动态解析时回填）');
    assert.equal(result.meta.promptId, 'mock-prompt-1');
    assert.equal(result.meta.output.filename, 'mock-output.png');
    assert.match(result.image, /^data:image\/png;base64,/);

    // 不应查询 /object_info（工作流不含 {{checkpoint}}；defaultCheckpoint / 显式 checkpoint 都不触发解析）
    assert.equal(mock.state.checkpointCalls.length, 0);
    assert.equal(mock.state.requests.some((r) => r.path.includes('object_info')), false);

    // 上传两张：-image.png 与 -mask.png，均为 field=image + type=input
    assert.equal(mock.state.uploads.length, 2);
    const imageUpload = mock.state.uploads.find((u) => /-image\.png$/.test(u.filename));
    const maskUpload = mock.state.uploads.find((u) => /-mask\.png$/.test(u.filename));
    assert.ok(imageUpload, '应上传输入图（-image.png）');
    assert.ok(maskUpload, '应上传遮罩 mask（-mask.png）');
    assert.notEqual(imageUpload.filename, maskUpload.filename);
    assert.ok(!imageUpload.buffer.equals(maskUpload.buffer));
    for (const upload of [imageUpload, maskUpload]) {
      assert.equal(upload.field, 'image');
      assert.equal(upload.contentType, 'image/png');
      assert.equal(upload.fields.type, 'input');
      assert.equal(upload.fields.overwrite, 'true');
    }
    assert.equal((await imageMeta(imageUpload.buffer)).width, 32);
    assert.equal((await imageMeta(maskUpload.buffer)).height, 24);
    // 遮罩原样转灰度 PNG（左半边白=重绘，右半边黑=保留）；输入图原样上传，不画红轮廓
    const maskRgba = await readRgba(maskUpload.buffer);
    assert.ok(maskRgba.data[(12 * maskRgba.width + 4) * 4] > 240, '遮罩白色涂抹区应保持白色');
    assert.ok(maskRgba.data[(12 * maskRgba.width + 28) * 4] < 15, '遮罩黑色保留区应保持黑色');
    const imageRgba = await readRgba(imageUpload.buffer);
    const p = (12 * imageRgba.width + 18) * 4;
    assert.deepEqual([...imageRgba.data.subarray(p, p + 4)], ORIGINAL_PIXEL);

    // /prompt：9 节点固定 checkpoint 工作流；LoadImageMask 引用第二张上传文件名
    assert.equal(mock.state.promptCalls.length, 1);
    const { body, workflow } = mock.state.promptCalls[0];
    assert.ok(body && typeof body === 'object');
    assert.match(body.client_id, /^moguya-/);
    assertSd15Workflow(workflow, {
      imageName: imageUpload.filename,
      maskName: maskUpload.filename,
      prompt: 'remove sd15 watermark',
      negativePrompt: 'sd15 negative',
      seed: 424242,
      steps: 8,
      cfg: 6.25,
      denoise: 0.65,
    });
    assert.equal(mock.state.historyCalls.length, 1);
    assert.equal(mock.state.viewCalls.length, 1);
  } finally {
    await mock.close();
  }
});

test('端到端 runPlugin(SD 1.5 真实插件，有遮罩)：9 节点固定 checkpoint 工作流、上传 image+mask 两张、默认 20/7.5/1、不查 /object_info', async () => {
  const mock = await startMockComfyUi();
  try {
    // 即使连接带 defaultCheckpoint、也有同 id 的远程 comfyuiConfigs，SD 仍使用工作流里写死的 ckpt。
    const settings = {
      ...localSettingsFor(sdFixture, mock.baseUrl, {
        apiKey: 'local-sd-secret',
        defaultCheckpoint: 'connection-default-should-not-be-used.safetensors',
      }),
      comfyuiConfigs: [
        {
          id: 'local',
          name: '同 id 的远程连接（不应被使用）',
          baseUrl: 'http://127.0.0.1:9',
          apiKey: 'remote-key',
        },
      ],
    };
    const result = await runSd({ settings, mask: 'left', options: { seed: 424242 } });
    assert.equal(result.ok, true, result.ok ? '' : result.error);

    // 输出图：默认 preserveSize=true，把 mock 的 64x48 缩回输入 32x24
    assert.match(result.image, /^data:image\/png;base64,/);
    const outMeta = await imageMeta(decodeDataUrl(result.image).buffer);
    assert.equal(outMeta.width, 32);
    assert.equal(outMeta.height, 24);
    assert.equal(outMeta.format, 'png');

    assert.equal(result.meta.pluginId, SD15_PLUGIN_ID);
    assert.equal(result.meta.providerKind, 'comfyui');
    assert.equal(result.meta.providerType, 'local-comfyui');
    assert.equal(result.meta.providerId, 'local');
    assert.equal(result.meta.variant, 'sd15-inpainting');
    assert.equal(result.meta.modelRepo, 'runwayml/stable-diffusion-inpainting');
    assert.equal(result.meta.preserveSize, true);
    assert.equal(result.meta.width, 32);
    assert.equal(result.meta.height, 24);
    assert.equal('maskOutlineApplied' in result.meta, false, 'SD 没有 maskOutline 红轮廓预处理');
    assert.equal(result.meta.checkpoint, '');
    assert.equal(result.meta.promptId, 'mock-prompt-1');
    assert.equal(result.meta.output.filename, 'mock-output.png');
    assert.equal(typeof result.meta.durationMs, 'number');

    // 上传：image + mask 各 1 张（与 Qwen 有遮罩时只上传 1 张红轮廓图不同）
    assert.equal(mock.state.uploads.length, 2, 'SD 1.5 有 mask 应上传 image 与 mask 两张');
    const imageUpload = mock.state.uploads.find((u) => /-image\.png$/.test(u.filename));
    const maskUpload = mock.state.uploads.find((u) => /-mask\.png$/.test(u.filename));
    assert.ok(imageUpload && maskUpload);
    assert.equal(imageUpload.headers.authorization, 'Bearer local-sd-secret');
    assert.equal(maskUpload.headers.authorization, 'Bearer local-sd-secret');
    assert.equal(imageUpload.field, 'image');
    assert.equal(maskUpload.field, 'image');
    assert.notEqual(imageUpload.filename, maskUpload.filename);
    assert.ok(!imageUpload.buffer.equals(maskUpload.buffer));
    // 上传图不应出现红轮廓（SD 没有 maskOutline）；原始颜色保留
    const imageRgba = await readRgba(imageUpload.buffer);
    const p = (12 * imageRgba.width + 18) * 4;
    assert.deepEqual([...imageRgba.data.subarray(p, p + 4)], ORIGINAL_PIXEL);
    // mask 为灰度 PNG：左半边白、右半边黑
    const maskRgba = await readRgba(maskUpload.buffer);
    assert.ok(maskRgba.data[(12 * maskRgba.width + 4) * 4] > 240, 'mask 白色涂抹区');
    assert.ok(maskRgba.data[(12 * maskRgba.width + 28) * 4] < 15, 'mask 黑色保留区');

    // /prompt：9 节点 + 固定 checkpoint + manifest 默认 20/7.5/1 + manifest 默认正/负提示词
    assert.equal(mock.state.promptCalls.length, 1);
    assert.equal(mock.state.promptCalls[0].headers.authorization, 'Bearer local-sd-secret');
    const workflow = mock.state.promptCalls[0].workflow;
    assertSd15Workflow(workflow, {
      imageName: imageUpload.filename,
      maskName: maskUpload.filename,
      prompt: SD15_DEFAULT_PROMPT,
      negativePrompt: SD15_DEFAULT_NEGATIVE,
      seed: 424242,
      steps: 20,
      cfg: 7.5,
      denoise: 1,
    });

    // 固定 checkpoint 工作流：不查询 /object_info；工作流里没有 checkpoint 占位符
    assert.equal(mock.state.checkpointCalls.length, 0, 'SD 工作流不得请求 /object_info');
    assert.equal(mock.state.requests.some((r) => r.path.includes('object_info')), false);
    assert.equal(JSON.stringify(workflow).includes('{{checkpoint}}'), false);

    assert.equal(mock.state.historyCalls.length, 1);
    assert.equal(mock.state.viewCalls.length, 1);
  } finally {
    await mock.close();
  }
});

test('SD 1.5 无遮罩：真实插件先给涂抹提示且零请求；provider 层引用 {{mask_name}} 的 SD 工作流拒绝提交', async () => {
  const mock = await startMockComfyUi();
  try {
    // 1) 真实 SD 插件：execute 先校验 mask，错误可读且不发起任何 ComfyUI 请求
    const viaPlugin = await runSd({ baseUrl: mock.baseUrl, mask: 'none' });
    assert.equal(viaPlugin.ok, false);
    assert.match(viaPlugin.error, /SD 1\.5 Inpainting 需要先涂抹要重绘的水印\/物体区域/);
    assert.equal(mock.state.requests.length, 0, '插件无遮罩时不应对 ComfyUI 发起任何请求');

    // 2) provider 层：SD 工作流引用 {{mask_name}}，无 mask → 上传输入图后拒绝，不提交工作流
    await assert.rejects(
      () =>
        runComfyWorkflow({
          config: {
            baseUrl: mock.baseUrl,
            defaultCheckpoint: 'ignored-default.safetensors',
          },
          image: INPUT_IMAGE,
          workflowTemplate: SD15_WORKFLOW_TEXT,
          prompt: 'remove sd15 watermark',
          timeoutMs: 2_000,
        }),
      (err) => {
        assert.match(err.message, /ComfyUI 去水印需要先涂抹水印区域/);
        return true;
      },
    );
    assert.equal(mock.state.uploads.length, 1, 'provider 先上传输入图，然后才检查 {{mask_name}}');
    assert.equal(mock.state.promptCalls.length, 0, '缺少遮罩时不应提交工作流');
    assert.equal(mock.state.checkpointCalls.length, 0);
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// 真实 FLUX.1 Fill Dev 插件 + 14 节点 fill 工作流
// ---------------------------------------------------------------------------

test('端到端 runPlugin(FLUX.1 Fill Dev 真实插件，有遮罩)：14 节点 fill 工作流、image+mask 两张上传、默认 20/1/1、guidance 30 / LoRA 1、不查 /object_info', async () => {
  const mock = await startMockComfyUi();
  try {
    // 0) 无遮罩：真实插件 execute 先报可读错误，且不向 ComfyUI 发起任何请求
    const noMask = await runFlux({ baseUrl: mock.baseUrl, mask: 'none' });
    assert.equal(noMask.ok, false);
    assert.match(noMask.error, /FLUX\.1 Fill Dev 需要先涂抹要重绘的水印\/杂物\/物体区域/);
    assert.equal(mock.state.requests.length, 0, 'FLUX 无遮罩时不应发起任何 ComfyUI 请求');

    // 连接带 defaultCheckpoint、也有同 id 的远程 comfyuiConfigs：固定 UNET 工作流都不应使用它们。
    const settings = {
      ...localSettingsFor(fluxFixture, mock.baseUrl, {
        apiKey: 'local-flux-secret',
        defaultCheckpoint: 'connection-default-should-not-be-used.safetensors',
      }),
      comfyuiConfigs: [
        {
          id: 'local',
          name: '同 id 的远程连接（不应被使用）',
          baseUrl: 'http://127.0.0.1:9',
          apiKey: 'remote-key',
        },
      ],
    };
    const result = await runFlux({ settings, mask: 'left', options: { seed: 424242 } });
    assert.equal(result.ok, true, result.ok ? '' : result.error);

    // 输出图：preserveSize=true 把 mock 的 64x48 缩回输入 32x24
    assert.match(result.image, /^data:image\/png;base64,/);
    const outMeta = await imageMeta(decodeDataUrl(result.image).buffer);
    assert.equal(outMeta.width, 32);
    assert.equal(outMeta.height, 24);
    assert.equal(outMeta.format, 'png');

    assert.equal(result.meta.pluginId, FLUX_PLUGIN_ID);
    assert.equal(result.meta.providerKind, 'comfyui');
    assert.equal(result.meta.providerType, 'local-comfyui');
    assert.equal(result.meta.providerId, 'local');
    assert.equal(result.meta.variant, 'flux1-fill-dev-object-removal');
    assert.equal(result.meta.modelRepo, 'black-forest-labs/FLUX.1-Fill-dev');
    assert.equal(result.meta.loraRepo, 'lrzjason/ObjectRemovalFluxFill');
    assert.equal(result.meta.preserveSize, true);
    assert.equal(result.meta.width, 32);
    assert.equal(result.meta.height, 24);
    assert.equal('maskOutlineApplied' in result.meta, false, 'FLUX 没有 maskOutline 红轮廓预处理');
    assert.equal(result.meta.checkpoint, '', '固定 UNET 工作流不解析 checkpoint');
    assert.equal(result.meta.promptId, 'mock-prompt-1');
    assert.equal(result.meta.output.filename, 'mock-output.png');
    assert.equal(typeof result.meta.durationMs, 'number');

    // 上传：image + mask 各 1 张（不像 Qwen 那样只上传 1 张红轮廓图）
    assert.equal(mock.state.uploads.length, 2, 'FLUX 有 mask 应上传 image 与 mask 两张');
    const imageUpload = mock.state.uploads.find((u) => /-image\.png$/.test(u.filename));
    const maskUpload = mock.state.uploads.find((u) => /-mask\.png$/.test(u.filename));
    assert.ok(imageUpload && maskUpload);
    assert.notEqual(imageUpload.filename, maskUpload.filename);
    assert.ok(!imageUpload.buffer.equals(maskUpload.buffer));
    for (const upload of [imageUpload, maskUpload]) {
      assert.equal(upload.field, 'image');
      assert.equal(upload.contentType, 'image/png');
      assert.equal(upload.headers.authorization, 'Bearer local-flux-secret');
    }
    // 输入图原样上传（不画红轮廓）；mask 转灰度 PNG：左半边白=重绘，右半边黑=保留
    const imageRgba = await readRgba(imageUpload.buffer);
    const originalAt = (12 * imageRgba.width + 18) * 4;
    assert.deepEqual([...imageRgba.data.subarray(originalAt, originalAt + 4)], ORIGINAL_PIXEL);
    const maskRgba = await readRgba(maskUpload.buffer);
    assert.ok(maskRgba.data[(12 * maskRgba.width + 4) * 4] > 240, 'mask 白色涂抹区');
    assert.ok(maskRgba.data[(12 * maskRgba.width + 28) * 4] < 15, 'mask 黑色保留区');

    // /prompt：14 节点 fill 工作流 + manifest 默认 prompt 与 20/1/1 + 固定 guidance 30 / LoRA 1
    assert.equal(mock.state.promptCalls.length, 1);
    assert.equal(mock.state.promptCalls[0].headers.authorization, 'Bearer local-flux-secret');
    assertFluxWorkflow(mock.state.promptCalls[0].workflow, {
      imageName: imageUpload.filename,
      maskName: maskUpload.filename,
      prompt: FLUX_DEFAULT_PROMPT,
      seed: 424242,
      steps: 20,
      cfg: 1,
      denoise: 1,
    });

    // UNET 工作流不查 /object_info；默认值不落到 provider 兜底 24 / 7
    assert.equal(mock.state.checkpointCalls.length, 0, 'FLUX 工作流不得请求 /object_info');
    assert.equal(mock.state.requests.some((r) => r.path.includes('object_info')), false);
    assert.equal(mock.state.historyCalls.length, 1);
    assert.equal(mock.state.viewCalls.length, 1);
  } finally {
    await mock.close();
  }
});

test('FLUX 真实插件 options：pluginSettings 与 request.options 覆盖 prompt/steps/cfg/denoise；FluxGuidance 30、LoRA 1、noise_mask 与 euler+normal 保持固定', async () => {
  const mock = await startMockComfyUi();
  try {
    const settingsFor = (pluginSettings = {}) => ({
      ...localSettingsFor(fluxFixture, mock.baseUrl, { apiKey: 'local-flux-secret' }),
      pluginSettings: { [FLUX_PLUGIN_ID]: { enabled: true, ...pluginSettings } },
    });
    const workflowAt = (index) => mock.state.promptCalls[index].workflow;

    // 1) pluginSettings 覆盖 manifest.defaults 的 prompt / steps / cfg / denoise
    const fromSettings = await runFlux({
      settings: settingsFor({
        prompt: 'settings flux prompt',
        steps: 13,
        cfg: 2.5,
        denoise: 0.7,
      }),
      options: { seed: 111 },
    });
    assert.equal(fromSettings.ok, true, fromSettings.ok ? '' : fromSettings.error);
    assert.equal(fromSettings.meta.pluginId, FLUX_PLUGIN_ID);
    assert.equal(fromSettings.meta.variant, 'flux1-fill-dev-object-removal');
    let wf = workflowAt(0);
    assert.equal(wf['6'].inputs.text, 'settings flux prompt');
    assert.equal(wf['12'].inputs.steps, 13);
    assert.equal(wf['12'].inputs.cfg, 2.5);
    assert.equal(wf['12'].inputs.denoise, 0.7);
    assert.equal(wf['12'].inputs.seed, 111);
    // 固定项不随 pluginSettings 变化
    assert.equal(wf['7'].inputs.guidance, 30);
    assert.equal(wf['10'].inputs.strength_model, 1);
    assert.equal(wf['9'].inputs.noise_mask, true);
    assert.equal(wf['12'].inputs.sampler_name, 'euler');
    assert.equal(wf['12'].inputs.scheduler, 'normal');
    assert.equal(mock.state.uploads.length, 2);
    assert.equal(mock.state.checkpointCalls.length, 0);

    // 2) request.options 优先；即使同时传 guidance/loraStrength 也不改动写死的 30 / 1
    const requestWins = await runFlux({
      settings: settingsFor({ prompt: 'settings flux prompt', steps: 13, cfg: 2.5, denoise: 0.7 }),
      prompt: 'request flux prompt',
      options: {
        seed: 222,
        steps: 8,
        cfg: 1.5,
        denoise: 0.5,
        guidance: 99,
        loraStrength: 0.1,
      },
    });
    assert.equal(requestWins.ok, true, requestWins.ok ? '' : requestWins.error);
    wf = workflowAt(1);
    assert.equal(wf['6'].inputs.text, 'request flux prompt');
    assert.equal(wf['12'].inputs.steps, 8, 'request.options.steps 应覆盖 pluginSettings 的 13');
    assert.equal(wf['12'].inputs.cfg, 1.5);
    assert.equal(wf['12'].inputs.denoise, 0.5);
    assert.equal(wf['12'].inputs.seed, 222);
    assert.equal(wf['7'].inputs.guidance, 30, 'FluxGuidance 30 固定在工作流中，不被 request.options 覆盖');
    assert.equal(wf['10'].inputs.strength_model, 1, 'LoRA 强度 1 固定在工作流中，不被 request.options 覆盖');
    assert.equal(wf['9'].inputs.noise_mask, true);
    assert.equal(wf['12'].inputs.sampler_name, 'euler');
    assert.equal(wf['12'].inputs.scheduler, 'normal');
    assert.equal(mock.state.uploads.length, 4);
    assert.equal(mock.state.promptCalls.length, 2);
    assert.equal(mock.state.checkpointCalls.length, 0);
    assert.equal(mock.state.requests.some((r) => r.path.includes('object_info')), false);
  } finally {
    await mock.close();
  }
});

test('端到端 runPlugin(提示词修图真实插件，无遮罩)：16 节点工作流、1 张上传、默认 prompt/6 步；request.mask 不上传、不画红轮廓、不追加后缀', async () => {
  const mock = await startMockComfyUi();
  try {
    // 1) 完全按 manifest 默认：无遮罩、默认自然语言修图指令、6 步配置（cfg 1 / ManualSigmas 6 步 / euler）
    const first = await runPromptEdit({ baseUrl: mock.baseUrl, options: { seed: 1111 } });
    assert.equal(first.ok, true, first.ok ? '' : first.error);
    assert.equal(first.meta.pluginId, PROMPT_EDIT_PLUGIN_ID);
    assert.equal(first.meta.providerType, 'local-comfyui');
    assert.equal(first.meta.variant, 'qwen-image-2.1-prompt-edit-6step');
    assert.equal(first.meta.modelRepo, 'Qwen/Qwen-Image-2.1');
    assert.equal(first.meta.distillRepo, 'PrunaAI/P-Q-Image-2.1-Comfy');
    assert.equal(first.meta.preserveSize, true);
    assert.equal(first.meta.width, 32);
    assert.equal(first.meta.height, 24);
    assert.equal(first.meta.checkpoint, '');
    assert.equal(mock.state.uploads.length, 1, '无遮罩时只上传 1 张原图');
    assert.equal(mock.state.uploads[0].field, 'image');
    assert.equal(mock.state.promptCalls.length, 1);
    assertPromptEditWorkflow(mock.state.promptCalls[0].workflow, {
      imageName: mock.state.uploads[0].filename,
      prompt: PROMPT_EDIT_DEFAULT_PROMPT,
      negativePrompt: '',
      seed: 1111,
    });
    assert.equal(mock.state.checkpointCalls.length, 0, '提示词修图不查 /object_info');
    assert.equal(mock.state.requests.some((r) => r.path.includes('object_info')), false);

    // 2) 请求带 mask：插件 execute 不转发 mask，仍只上传原图；不画红轮廓、不上传 mask、不追加保留/轮廓后缀
    const originalUpload = mock.state.uploads[0].buffer;
    const masked = await runPromptEdit({
      baseUrl: mock.baseUrl,
      mask: INPUT_MASK,
      prompt: 'Make the jacket red and keep the face unchanged',
      options: { seed: 1112 },
    });
    assert.equal(masked.ok, true, masked.ok ? '' : masked.error);
    assert.equal(masked.meta.pluginId, PROMPT_EDIT_PLUGIN_ID);
    assert.equal(masked.meta.preserveSize, true);
    assert.equal('maskOutlineApplied' in masked.meta, false, '提示词修图没有 maskOutline 契约');
    assert.equal(mock.state.uploads.length, 2, '带 mask 的请求也只上传 1 张（本次新增 1 张）');
    assert.equal(mock.state.uploads.some((u) => /-mask\.png$/.test(u.filename)), false);
    assert.equal(mock.state.promptCalls.length, 2);
    assert.ok(
      mock.state.uploads[1].buffer.equals(originalUpload),
      '上传图应保持原图（未被宿主画红轮廓）',
    );
    const wf2 = mock.state.promptCalls[1].workflow;
    assertPromptEditWorkflow(wf2, {
      imageName: mock.state.uploads[1].filename,
      prompt: 'Make the jacket red and keep the face unchanged',
      negativePrompt: '',
      seed: 1112,
    });
    assert.equal(
      wf2['8'].inputs.prompt.includes('Keep everything outside the red outline'),
      false,
      '不追加 preservePrompt',
    );
    assert.equal(wf2['8'].inputs.prompt.includes('outlined in red'), false);
    assert.equal(mock.state.checkpointCalls.length, 0);
  } finally {
    await mock.close();
  }
});

test('端到端 runPlugin(扩图真实插件，无遮罩)：17 节点双 LoRA、1 张上传；空 prompt→固定指令、场景→Scene 追加、已带前缀→原样使用', async () => {
  const mock = await startMockComfyUi();
  try {
    // 1) 空 prompt（manifest 默认 ""）→ 使用固定扩图指令
    const empty = await runOutpaint({ baseUrl: mock.baseUrl, options: { seed: 2101 } });
    assert.equal(empty.ok, true, empty.ok ? '' : empty.error);
    assert.equal(empty.meta.pluginId, OUTPAINT_PLUGIN_ID);
    assert.equal(empty.meta.providerType, 'local-comfyui');
    assert.equal(empty.meta.variant, 'qwen-image-2.1-outpaint-6step');
    assert.equal(empty.meta.modelRepo, 'PrunaAI/P-Q-Image-2.1-Outpaint');
    assert.equal(empty.meta.comfyRepo, 'PrunaAI/P-Q-Image-2.1-Outpaint-Comfy');
    assert.equal(empty.meta.baseModelRepo, 'Qwen/Qwen-Image-2.1');
    assert.equal(empty.meta.preserveSize, true);
    assert.equal(empty.meta.width, 32);
    assert.equal(empty.meta.height, 24);
    assert.equal(empty.meta.checkpoint, '');
    assert.equal(mock.state.uploads.length, 1, '扩图无遮罩时只上传 1 张灰底画布图');
    assert.equal(mock.state.promptCalls.length, 1);
    assertOutpaintWorkflow(mock.state.promptCalls[0].workflow, {
      imageName: mock.state.uploads[0].filename,
      prompt: OUTPAINT_INSTRUCTION,
      negativePrompt: '',
      seed: 2101,
    });
    assert.equal(mock.state.checkpointCalls.length, 0, '扩图不查 /object_info');
    assert.equal(mock.state.requests.some((r) => r.path.includes('object_info')), false);

    // 2) 场景文本 → `${固定指令} Scene: sunset beach`
    const scene = await runOutpaint({
      baseUrl: mock.baseUrl,
      prompt: 'sunset beach',
      options: { seed: 2102 },
    });
    assert.equal(scene.ok, true, scene.ok ? '' : scene.error);
    assert.equal(scene.meta.pluginId, OUTPAINT_PLUGIN_ID);
    assert.equal(mock.state.uploads.length, 2);
    assert.equal(mock.state.promptCalls.length, 2);
    assertOutpaintWorkflow(mock.state.promptCalls[1].workflow, {
      imageName: mock.state.uploads[1].filename,
      prompt: `${OUTPAINT_INSTRUCTION} Scene: sunset beach`,
      negativePrompt: '',
      seed: 2102,
    });

    // 3) prompt 已以 `Outpaint the image:` 开头 → 原样使用（trim 后），不再重复拼接 Scene
    const prefixedPrompt =
      'Outpaint the image: extend the left side with a lighthouse, keep the couple unchanged.';
    const prefixed = await runOutpaint({
      baseUrl: mock.baseUrl,
      prompt: `  ${prefixedPrompt}  `,
      options: { seed: 2103 },
    });
    assert.equal(prefixed.ok, true, prefixed.ok ? '' : prefixed.error);
    assert.equal(prefixed.meta.pluginId, OUTPAINT_PLUGIN_ID);
    assert.equal(mock.state.uploads.length, 3);
    assert.equal(mock.state.promptCalls.length, 3);
    assertOutpaintWorkflow(mock.state.promptCalls[2].workflow, {
      imageName: mock.state.uploads[2].filename,
      prompt: prefixedPrompt,
      negativePrompt: '',
      seed: 2103,
    });
    assert.equal(mock.state.uploads.some((u) => /-mask\.png$/.test(u.filename)), false);
    assert.equal(mock.state.uploads.every((u) => u.field === 'image'), true);
    assert.equal(mock.state.checkpointCalls.length, 0);
    assert.equal(mock.state.requests.some((r) => r.path.includes('object_info')), false);
  } finally {
    await mock.close();
  }
});

test('端到端 runPlugin(提示词画图真实插件，1×1 占位图)：14 节点 T2I、默认 1024×1024、options 1024×576 写入 EmptyLatentImage、输出 64×48 不缩回', async () => {
  const mock = await startMockComfyUi();
  try {
    // 1) 默认：prompt/width/height/preserveSize 来自 manifest.defaults（1024×1024、preserveSize:false）
    const defaults = await runTextToImage({ baseUrl: mock.baseUrl, options: { seed: 2201 } });
    assert.equal(defaults.ok, true, defaults.ok ? '' : defaults.error);
    assert.equal(defaults.meta.pluginId, TEXT_TO_IMAGE_PLUGIN_ID);
    assert.equal(defaults.meta.providerType, 'local-comfyui');
    assert.equal(defaults.meta.variant, 'qwen-image-2.1-text-to-image-6step');
    assert.equal(defaults.meta.modelRepo, 'Qwen/Qwen-Image-2.1');
    assert.equal(defaults.meta.distillRepo, 'PrunaAI/P-Q-Image-2.1-Comfy');
    assert.equal(defaults.meta.preserveSize, false);
    assert.equal(defaults.meta.width, 64, '默认输出保留 mock 64×48，不缩回 1×1 占位图');
    assert.equal(defaults.meta.height, 48);
    assert.equal(defaults.meta.checkpoint, '');
    const defaultOut = await imageMeta(decodeDataUrl(defaults.image).buffer);
    assert.equal(defaultOut.width, 64);
    assert.equal(defaultOut.height, 48);
    assert.equal(mock.state.uploads.length, 1, 'T2I 仍上传 1 张 1×1 占位图');
    assert.equal(mock.state.uploads[0].field, 'image');
    assert.ok(mock.state.uploads[0].size < 300, '占位图应为很小的 1×1 PNG');
    assert.equal(mock.state.promptCalls.length, 1);
    assertT2iWorkflow(mock.state.promptCalls[0].workflow, {
      prompt: TEXT_TO_IMAGE_DEFAULT_PROMPT,
      negativePrompt: '',
      seed: 2201,
      width: 1024,
      height: 1024,
    });
    assert.equal(
      JSON.stringify(mock.state.promptCalls[0].workflow).includes(mock.state.uploads[0].filename),
      false,
      '1×1 占位图文件名不应出现在 T2I 工作流中（LoadImage 不存在）',
    );
    assert.equal(mock.state.checkpointCalls.length, 0, 'T2I 不查 /object_info');
    assert.equal(mock.state.requests.some((r) => r.path.includes('object_info')), false);

    // 2) options.width/height=1024×576、preserveSize:false → EmptyLatentImage 用目标尺寸；输出保持 64×48
    const custom = await runTextToImage({
      baseUrl: mock.baseUrl,
      prompt: 'a lighthouse at dusk',
      options: { seed: 2202, width: 1024, height: 576, preserveSize: false },
    });
    assert.equal(custom.ok, true, custom.ok ? '' : custom.error);
    assert.equal(custom.meta.preserveSize, false);
    assert.equal(custom.meta.width, 64);
    assert.equal(custom.meta.height, 48);
    assert.equal(mock.state.uploads.length, 2, '第二次运行再上传 1 张占位图');
    assert.equal(mock.state.promptCalls.length, 2);
    const wf2 = mock.state.promptCalls[1].workflow;
    assertT2iWorkflow(wf2, {
      prompt: 'a lighthouse at dusk',
      negativePrompt: '',
      seed: 2202,
      width: 1024,
      height: 576,
    });
    assert.equal(
      JSON.stringify(wf2).includes(mock.state.uploads[1].filename),
      false,
      '占位图不参与 T2I 工作流',
    );
    const customOut = await imageMeta(decodeDataUrl(custom.image).buffer);
    assert.equal(customOut.width, 64);
    assert.equal(customOut.height, 48);
    assert.equal(mock.state.checkpointCalls.length, 0);
  } finally {
    await mock.close();
  }
});

test('runComfyWorkflow 的 {{width}}/{{height}}：默认取输入图尺寸；targetWidth/targetHeight 覆盖目标尺寸，{{image_name}} 仍为上传图', async () => {
  const template = JSON.stringify({
    '1': { class_type: 'LoadImage', inputs: { image: '{{image_name}}' } },
    '2': {
      class_type: 'EmptyLatentImage',
      inputs: { width: '{{width}}', height: '{{height}}', batch_size: 1 },
    },
    '3': {
      class_type: 'SaveImage',
      inputs: { images: ['2', 0], filename_prefix: '{{filename_prefix}}' },
    },
  });
  const mock = await startMockComfyUi();
  try {
    const baseArgs = {
      config: { baseUrl: mock.baseUrl },
      image: INPUT_IMAGE,
      workflowTemplate: template,
      prompt: 'target size test',
      timeoutMs: 10_000,
    };

    // 未传 targetWidth/targetHeight：回退到输入图尺寸 32×24（保持旧行为）
    const plain = await runComfyWorkflow({ ...baseArgs, seed: 1 });
    assert.match(plain.image, /^data:image\/png;base64,/);
    const wf0 = mock.state.promptCalls[0].workflow;
    assert.equal(wf0['2'].inputs.width, 32);
    assert.equal(wf0['2'].inputs.height, 24);
    assert.equal(wf0['1'].inputs.image, mock.state.uploads[0].filename);

    // targetWidth/targetHeight 覆盖 {{width}}/{{height}}；原 image 仍上传并用于 {{image_name}}
    const targeted = await runComfyWorkflow({
      ...baseArgs,
      seed: 2,
      targetWidth: 1024,
      targetHeight: 576,
    });
    assert.match(targeted.image, /^data:image\/png;base64,/);
    const wf1 = mock.state.promptCalls[1].workflow;
    assert.equal(wf1['2'].inputs.width, 1024);
    assert.equal(wf1['2'].inputs.height, 576);
    assert.equal(wf1['2'].inputs.batch_size, 1);
    assert.equal(wf1['1'].inputs.image, mock.state.uploads[1].filename);
    assert.notEqual(wf1['1'].inputs.image, wf0['1'].inputs.image);
    assert.equal(mock.state.uploads[1].field, 'image');

    // 非正/非有限目标尺寸回退到输入图尺寸（不产生 0 或 NaN 节点值）
    const fallback = await runComfyWorkflow({
      ...baseArgs,
      seed: 3,
      targetWidth: 0,
      targetHeight: Number.NaN,
    });
    assert.match(fallback.image, /^data:image\/png;base64,/);
    const wf2 = mock.state.promptCalls[2].workflow;
    assert.equal(wf2['2'].inputs.width, 32);
    assert.equal(wf2['2'].inputs.height, 24);

    assert.equal(mock.state.promptCalls.length, 3);
    assert.equal(mock.state.checkpointCalls.length, 0);
  } finally {
    await mock.close();
  }
});

test('本地 ComfyUI 配置缺失/停用/缺地址：安装检查通过后返回可读错误，不发起任何 ComfyUI 请求', async () => {
  const mock = await startMockComfyUi();
  try {
    const remoteOnly = {
      models: [],
      comfyuiConfigs: [
        { id: 'local', name: '远程连接（不应回落）', baseUrl: mock.baseUrl, enabled: true, apiKey: 'remote-key' },
      ],
    };
    const cases = [
      // 没有 localComfyui（也就没有 installDir）→ 安装检查先失败
      ['缺少 localComfyui 配置（安装检查先于 provider 校验）', remoteOnly, /尚未填写本地 ComfyUI 安装目录/],
      ['localComfyui 为 null', { ...remoteOnly, localComfyui: null }, /尚未填写本地 ComfyUI 安装目录/],
      [
        'localComfyui 已停用（有 installDir，不回落 comfyuiConfigs）',
        {
          ...remoteOnly,
          localComfyui: { ...localSettings(mock.baseUrl).localComfyui, enabled: false },
        },
        /本地 ComfyUI 已停用/,
      ],
      [
        'localComfyui 启用但未填写地址',
        {
          ...localSettings(mock.baseUrl),
          localComfyui: { ...localSettings(mock.baseUrl).localComfyui, baseUrl: '   ' },
        },
        /本地 ComfyUI 未填写地址/,
      ],
      [
        'localComfyui 停用且未填写地址',
        {
          ...localSettings(mock.baseUrl),
          localComfyui: { ...localSettings(mock.baseUrl).localComfyui, enabled: false, baseUrl: '' },
        },
        /未配置本地 ComfyUI/,
      ],
    ];
    for (const [label, settings, pattern] of cases) {
      const result = await runQwen({ settings });
      assert.equal(result.ok, false, `${label} 应失败`);
      assert.match(result.error, pattern, `${label}: ${result.error}`);
      assert.match(result.error, /本地 ComfyUI/);
      assert.match(result.error, /配置/, `${label}: 错误信息应指向「配置 → 本地 ComfyUI」`);
    }
    assert.equal(mock.state.requests.length, 0, '配置错误时不应发起任何 ComfyUI 请求');
  } finally {
    await mock.close();
  }
});

test('ComfyUI history 轮询：第一次返回 {} 后继续轮询，第二次拿到 outputs 后下载图片', async () => {
  const mock = await startMockComfyUi({ pendingHistoryPolls: 1 });
  try {
    const startedAt = Date.now();
    const result = await runQwen({ baseUrl: mock.baseUrl, options: { seed: 1, timeoutMs: 10_000 } });
    assert.equal(result.ok, true, result.ok ? '' : result.error);

    assert.equal(mock.state.historyCalls.length, 2, '应轮询两次 /history');
    assert.deepEqual(
      mock.state.historyCalls.map((c) => c.call),
      [1, 2],
    );
    assert.equal(mock.state.viewCalls.length, 1);
    assert.equal(mock.state.promptCalls.length, 1);
    assert.equal(result.meta.promptId, 'mock-prompt-1');
    const outMeta = await imageMeta(decodeDataUrl(result.image).buffer);
    assert.equal(outMeta.width, 32);
    assert.equal(outMeta.height, 24);
    assert.ok(Date.now() - startedAt < 10_000, '轮询应在超时内完成');
  } finally {
    await mock.close();
  }
});

test('preserveSize=false 时保留 mock 返回的 64x48，不缩回输入尺寸', async () => {
  const mock = await startMockComfyUi();
  try {
    const result = await runQwen({
      baseUrl: mock.baseUrl,
      options: { preserveSize: false, seed: 7 },
    });
    assert.equal(result.ok, true, result.ok ? '' : result.error);
    assert.equal(result.meta.preserveSize, false);
    assert.equal(result.meta.width, 64);
    assert.equal(result.meta.height, 48);
    const outMeta = await imageMeta(decodeDataUrl(result.image).buffer);
    assert.equal(outMeta.width, 64);
    assert.equal(outMeta.height, 48);
  } finally {
    await mock.close();
  }
});

test('ComfyUI /prompt 返回 node_errors 时把节点与错误详情返回给 UI（HTTP 400 与 200 两种情况）', async () => {
  const nodeErrorsBody = {
    error: {
      message: 'Prompt outputs failed validation',
      type: 'prompt_outputs_failed_validation',
    },
    node_errors: {
      '1': {
        class_type: 'UNETLoader',
        errors: [
          {
            message: 'Value not in list',
            details: 'unet_name: qwen_image_2.1_int8_convrot.safetensors not in []',
          },
        ],
      },
    },
  };

  for (const status of [400, 200]) {
    const mock = await startMockComfyUi({ promptResponse: { status, body: nodeErrorsBody } });
    try {
      const result = await runQwen({ baseUrl: mock.baseUrl, options: { seed: 1, timeoutMs: 2_000 } });
      assert.equal(result.ok, false, `HTTP ${status} 的 node_errors 应失败`);
      assert.match(result.error, /ComfyUI 工作流提交失败/);
      assert.match(result.error, /Prompt outputs failed validation/);
      assert.match(result.error, /UNETLoader/);
      assert.match(result.error, /节点 1/);
      assert.match(result.error, /Value not in list/);
      assert.match(result.error, /unet_name/);
      assert.doesNotMatch(result.error, /\[object Object\]/);
      assert.equal(mock.state.historyCalls.length, 0, '提交失败后不应轮询 history');
      assert.equal(mock.state.viewCalls.length, 0);
    } finally {
      await mock.close();
    }
  }
});

test('ComfyUI history status_str=error 时返回节点与异常信息（runPlugin → ok:false）', async () => {
  const mock = await startMockComfyUi({
    historyMode: 'error',
    historyErrorEntry: {
      status: {
        status_str: 'error',
        completed: false,
        messages: [
          [
            'execution_error',
            {
              node_type: 'SamplerCustomAdvanced',
              node_id: '14',
              exception_message: 'CUDA out of memory',
              exception_type: 'RuntimeError',
            },
          ],
        ],
      },
      outputs: {},
    },
  });
  try {
    const result = await runQwen({ baseUrl: mock.baseUrl, options: { seed: 1, timeoutMs: 2_000 } });
    assert.equal(result.ok, false);
    assert.match(result.error, /ComfyUI 工作流执行失败/);
    assert.match(result.error, /SamplerCustomAdvanced/);
    assert.match(result.error, /节点 14/);
    assert.match(result.error, /CUDA out of memory/);
    assert.equal(mock.state.viewCalls.length, 0, '失败后不应下载输出图');
  } finally {
    await mock.close();
  }
});

test('ComfyUI history 完成但无输出图时返回可读错误', async () => {
  const mock = await startMockComfyUi({ historyMode: 'no-output' });
  try {
    const result = await runQwen({ baseUrl: mock.baseUrl, options: { seed: 1, timeoutMs: 2_000 } });
    assert.equal(result.ok, false);
    assert.match(result.error, /已完成，但输出中没有图片/);
    assert.match(result.error, /SaveImage/);
    assert.equal(mock.state.viewCalls.length, 0);
  } finally {
    await mock.close();
  }
});

test('ComfyUI 轮询超时：很小的 timeoutMs 快速失败并返回可读错误', async () => {
  const mock = await startMockComfyUi({ neverFinish: true });
  try {
    const startedAt = Date.now();
    const result = await runQwen({ baseUrl: mock.baseUrl, options: { seed: 1, timeoutMs: 300 } });
    const elapsed = Date.now() - startedAt;
    assert.equal(result.ok, false);
    assert.match(result.error, /ComfyUI 工作流执行超时/);
    assert.match(result.error, /超时/);
    assert.equal(mock.state.viewCalls.length, 0);
    assert.ok(elapsed < 5_000, `超时测试耗时过长：${elapsed}ms`);
  } finally {
    await mock.close();
  }
});

test('非法图片输入：解码失败时返回可读错误且不发起任何 ComfyUI 请求', async () => {
  const mock = await startMockComfyUi();
  try {
    const nonImage = toDataUrl(Buffer.from('this is not a png'));
    const result = await runQwen({
      baseUrl: mock.baseUrl,
      mask: 'none',
      requestOverrides: { image: nonImage },
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /输入图片无法解码为图片/);
    assert.equal(mock.state.requests.length, 0, '图片解码失败时不应发起 HTTP 请求');

    // 带遮罩时优先在宿主 maskOutline 预处理中解码失败
    const badMask = await runQwen({
      baseUrl: mock.baseUrl,
      mask: 'left',
      requestOverrides: { mask: toDataUrl(Buffer.from('not a mask')) },
    });
    assert.equal(badMask.ok, false);
    assert.match(badMask.error, /遮罩无法解码/);
    assert.equal(mock.state.requests.length, 0);
  } finally {
    await mock.close();
  }
});
