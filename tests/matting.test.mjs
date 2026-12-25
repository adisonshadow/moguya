/**
 * 抠图 Qwen-Image（qwen-image-2.1-matting，order 8，本地 ComfyUI 插件）核心测试（全部走本地 mock，不访问外网）。
 *
 * 覆盖：
 *   - manifest 契约：id/order/8/name/tags/capability、hardware（int8 12/16）、maskRequiredFor:[]、maskOutline
 *     官方红轮廓 + 两段提示词、3 个与其它 Qwen 插件完全一致的共享模型（同一 path/size/sha/url，无 6 步 LoRA）
 *     + 1 个 RGBA 工作流 = 4 项安装、无 customNodes、defaults（prompt/preserveSize/brushSize/25/1/1/seed 42/timeout 20 分钟）。
 *   - 工作流形状：9 节点（UNETLoader/CLIPLoader/VAELoader/QwenImage21Cache/LoadImage/TextEncodeQwenImage21/
 *     KSampler/VAEDecode/SaveImageAdvanced），TextEncodeQwenImage21 image_1 + prompt + resolution=0，
 *     SaveImageAdvanced 显式 RGBA 通道格式；无 {{mask_name}}/LoadImageMask/LoRA/Checkpoint。
 *   - 自动抠图（无遮罩）端到端：mock ComfyUI 返回带透明像素的 RGBA PNG；上传原图（无红轮廓）、官方提示词原样送入、
 *     meta.mattingMode='auto'/outputChannels='RGBA'/variant、结果 PNG 仍带 alpha 且 transparent 像素存在、尺寸回贴原图。
 *   - 涂抹遮罩（paint-guided）端到端：宿主把遮罩画成纯红轮廓（遮罩内部与 gap 保持原图）、只上传 1 张图片、
 *     不上传 mask 文件、提示词含「outlined in red」+ 两段追加约束（顺序/只出现一次）、meta.maskOutlineApplied=true、
 *     mattingMode='paint-guided'、alpha 保留。
 *   - preserveSize：RGBA 输出 64×48 / 输入 80×60，true 时回贴 80×60 且保留透明像素；false 时保持 64×48 且保留透明像素。
 *   - execute 直接单测：空 prompt / 非 comfyui provider / 缺工作流模板的可读错误；mask 始终不转发（mask:null）；
 *     红轮廓提示词 → paint-guided、普通提示词 → auto；默认 timeoutMs 1,200,000 与 options 透传。
 *   - 安装门槛与共享模型复用：空目录缺 4 项（3 共享模型 + 1 工作流，缺失 3 项模型 + 1 项工作流）；只装了 Qwen 的
 *     共享模型时只缺工作流（1 项）；seed 后 installed、items=4。安装器端到端：3 个模型各下载一次 + 工作流本地复制 → done。
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  checkPluginInstall,
  getPluginInstallJob,
  listPlugins,
  runPlugin,
  startPluginInstall,
} from '../server/pluginHost.mjs';
import { resetPluginInstallJobs } from '../server/pluginInstaller.mjs';
import {
  PLUGINS_ROOT,
  REAL_PLUGIN_ID,
  REAL_PLUGIN_IDS,
  REAL_PLUGIN_DIR,
  MATTING_PLUGIN_ID,
  MATTING_PLUGIN_DIR,
  MATTING_PLUGIN_NAME,
  makeImageBuffer,
  makeTransparentImageBuffer,
  makeMaskBuffer,
  toDataUrl,
  decodeDataUrl,
  readRgba,
  alphaAt,
  imageMeta,
  startMockComfyUi,
  startMockModelFiles,
  createMattingPluginFixture,
  createRealPluginsFixture,
  seedInstallDir,
  clearMoguyaEnv,
  quietLog,
} from './helpers/mockServers.mjs';

const MANIFEST = JSON.parse(
  await fs.readFile(path.join(MATTING_PLUGIN_DIR, 'plugin.json'), 'utf8'),
);
const QWEN_MANIFEST = JSON.parse(
  await fs.readFile(path.join(REAL_PLUGIN_DIR, 'plugin.json'), 'utf8'),
);
const WORKFLOW_PATH = path.join(MATTING_PLUGIN_DIR, 'workflows', 'qwen-image-2.1-matting.api.json');
const WORKFLOW = JSON.parse(await fs.readFile(WORKFLOW_PATH, 'utf8'));
const realPluginModule = await import(
  pathToFileURL(path.join(MATTING_PLUGIN_DIR, 'index.mjs')).href
);

const OFFICIAL_PROMPT = 'Remove the background, and output a PNG image';
const PRESERVE_PROMPT =
  'Keep only the subject outlined in red and remove everything else, including the background.';
const PROMPT_SUFFIX =
  'Remove the red outline as well and output a PNG image with a transparent background.';
const SHARED_MODEL_PATHS = [
  'models/diffusion_models/qwen_image_2.1_int8_convrot.safetensors',
  'models/text_encoders/qwen3vl_8b_int8_convrot.safetensors',
  'models/vae/qwen_image_2.1_vae_bf16.safetensors',
];
const SHARED_MODEL_IDS = ['qwen-image-2.1-int8', 'qwen3vl-8b-int8', 'qwen-image-2.1-vae'];
/** 3 个共享模型合计 17,283,091,112 B（不含 6 步 LoRA）。 */
const SHARED_MODEL_BYTES = 17_283_091_112;
const WORKFLOW_ID = 'qwen-image-2.1-matting-api';
const WORKFLOW_SOURCE = 'workflows/qwen-image-2.1-matting.api.json';
const WORKFLOW_TARGET = 'user/default/workflows/moguya/qwen-image-2.1-matting.api.json';
const PROMPT_PRESETS = [
  { label: '自动抠图', prompt: OFFICIAL_PROMPT },
  {
    label: '保留人物',
    prompt:
      'Remove the background and keep only the person, and output a PNG image with a transparent background.',
  },
  {
    label: '保留商品',
    prompt:
      'Remove the background and keep only the product, and output a PNG image with a transparent background.',
  },
  {
    label: '保留宠物',
    prompt:
      'Remove the background and keep only the pet, and output a PNG image with a transparent background.',
  },
];
const PROMPT_PLACEHOLDER =
  '自动抠图：直接运行（默认移除背景并输出透明 PNG）；涂抹主体：先在画布覆盖涂抹整个主体，再运行（只保留红框内主体）。可补充说明，如 keep only the person。';
const RED = [255, 0, 0, 255];
const ORIGINAL_RGB = [51, 102, 170, 255];

const INPUT_BUFFER = await makeImageBuffer({ width: 80, height: 60, color: '#3366aa' });
const INPUT_IMAGE = toDataUrl(INPUT_BUFFER);

let fixture;

before(async () => {
  fixture = await createMattingPluginFixture({ seed: true });
});

after(async () => {
  await fixture?.cleanup();
});

function pixelAt(rgba, x, y) {
  const p = (y * rgba.width + x) * 4;
  return [rgba.data[p], rgba.data[p + 1], rgba.data[p + 2], rgba.data[p + 3]];
}

/** 统计纯红不透明像素（maskOutline 轮廓为 [255,0,0,255]）。 */
function countPureRed(rgba) {
  let count = 0;
  for (let i = 0; i < rgba.data.length; i += 4) {
    if (
      rgba.data[i] === 255 &&
      rgba.data[i + 1] === 0 &&
      rgba.data[i + 2] === 0 &&
      rgba.data[i + 3] === 255
    ) {
      count += 1;
    }
  }
  return count;
}

/** 统计完全透明（alpha=0）的像素数。 */
function countTransparent(rgba) {
  let count = 0;
  for (let i = 3; i < rgba.data.length; i += 4) {
    if (rgba.data[i] === 0) count += 1;
  }
  return count;
}

function settingsForInstallDir(installDir) {
  return {
    models: [],
    comfyuiConfigs: [],
    localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir },
  };
}

/** 用真实抠图插件（已安装的临时 fixture）+ mock ComfyUI 跑一次 host 端到端。 */
async function runMatting({
  mock,
  image = INPUT_IMAGE,
  mask,
  prompt,
  options,
  installDir = fixture.installDir,
  pluginsRoot = fixture.pluginsRoot,
  provider = { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
} = {}) {
  return runPlugin({
    pluginsRoot,
    getSettings: () => ({
      models: [],
      comfyuiConfigs: [],
      localComfyui: { enabled: true, baseUrl: mock.baseUrl, installDir },
    }),
    request: {
      pluginId: MATTING_PLUGIN_ID,
      image,
      ...(mask !== undefined ? { mask } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(options !== undefined ? { options } : {}),
      provider,
    },
    log: quietLog,
  });
}

/** 断言宿主返回的 PNG data URL 为 PNG、尺寸正确、带 alpha 且存在透明像素。 */
async function assertRgbaPng(dataUrl, { width, height, label = '结果' } = {}) {
  const { mime, buffer } = decodeDataUrl(dataUrl);
  assert.equal(mime, 'image/png', `${label}应为 PNG data URL`);
  const meta = await imageMeta(buffer);
  assert.equal(meta.format, 'png', `${label}应为 PNG`);
  assert.equal(meta.hasAlpha, true, `${label}的 PNG 应带 alpha 通道`);
  assert.equal(meta.channels, 4, `${label}应为 RGBA 4 通道`);
  assert.equal(meta.width, width, `${label}宽度`);
  assert.equal(meta.height, height, `${label}高度`);
  const rgba = await readRgba(buffer);
  assert.ok(countTransparent(rgba) > 0, `${label}应至少保留一个完全透明像素`);
  return { buffer, meta, rgba };
}

// ---------------------------------------------------------------------------
// manifest 契约
// ---------------------------------------------------------------------------

test('manifest 契约：order 8 / 抠图 / tags / maskOutline / hardware int8 12-16 / 3 共享模型 + 工作流 = 4 项（无 LoRA、无 customNodes）与 defaults', async () => {
  assert.equal(MANIFEST.id, MATTING_PLUGIN_ID);
  assert.equal(MANIFEST.name, MATTING_PLUGIN_NAME);
  assert.equal(MANIFEST.version, '1.0.0');
  assert.equal(MANIFEST.order, 8);
  assert.equal(MANIFEST.capability, 'matting');
  assert.equal(MANIFEST.capabilityLabel, '抠图');
  assert.deepEqual(MANIFEST.tags, ['抠图', '透明背景', '主体提取', 'Qwen-Image 2.1']);
  assert.equal(MANIFEST.type, 'local-comfyui');
  assert.deepEqual(MANIFEST.providers, ['comfyui']);
  assert.deepEqual(MANIFEST.maskRequiredFor, []);
  assert.match(MANIFEST.description, /RGBA|alpha|透明/);
  assert.match(MANIFEST.source.license, /Qwen/i);
  assert.deepEqual(MANIFEST.ui.promptPresets, PROMPT_PRESETS);
  assert.equal(MANIFEST.ui.promptPlaceholder, PROMPT_PLACEHOLDER);

  // maskOutline：红轮廓几何 + 两段提示词（官方背景移除 + 透明 PNG 约束）
  assert.deepEqual(MANIFEST.maskOutline, {
    color: [255, 0, 0],
    gap: 2,
    width: 3,
    widthLarge: 4,
    largeShortSide: 900,
    preservePrompt: PRESERVE_PROMPT,
    promptSuffix: PROMPT_SUFFIX,
  });
  assert.match(MANIFEST.maskOutline.preservePrompt, /outlined in red/i);
  assert.match(MANIFEST.maskOutline.promptSuffix, /transparent background/);

  // hardware：int8 12/16，与其它 Qwen-Image 2.1 插件一致
  assert.equal(MANIFEST.hardware.quantization, 'int8');
  assert.equal(MANIFEST.hardware.minVramGb, 12);
  assert.equal(MANIFEST.hardware.recommendedVramGb, 16);
  assert.match(MANIFEST.hardware.label, /INT8/);
  assert.match(MANIFEST.hardware.label, /Qwen-Image 2\.1/);
  assert.match(MANIFEST.hardware.notes, /12 GB/);
  assert.match(MANIFEST.hardware.notes, /16 GB/);
  assert.match(MANIFEST.hardware.notes, /RGBA|alpha|透明/);

  // defaults（原始 manifest 含 seed/timeoutMs；publicManifest 不公开二者）
  assert.equal(MANIFEST.defaults.prompt, OFFICIAL_PROMPT);
  assert.equal(MANIFEST.defaults.preserveSize, true);
  assert.equal(MANIFEST.defaults.brushSize, 80);
  assert.equal(MANIFEST.defaults.steps, 25);
  assert.equal(MANIFEST.defaults.cfg, 1);
  assert.equal(MANIFEST.defaults.denoise, 1);
  assert.equal(MANIFEST.defaults.seed, 42);
  assert.equal(MANIFEST.defaults.timeoutMs, 1_200_000);

  // 安装计划：3 个共享模型（与 Qwen 物体移除同 path/size/sha/url/kind）+ 1 个工作流 = 4 项；无 LoRA、无自定义节点
  assert.equal(MANIFEST.install.kind, 'local-comfyui');
  assert.equal(MANIFEST.install.models.length, 3);
  assert.deepEqual(
    MANIFEST.install.models.map((model) => model.id),
    SHARED_MODEL_IDS,
  );
  assert.deepEqual(
    MANIFEST.install.models.map((model) => model.path),
    SHARED_MODEL_PATHS,
  );
  assert.deepEqual(
    MANIFEST.install.models.map((model) => model.kind),
    ['diffusion_model', 'text_encoder', 'vae'],
  );
  for (const model of MANIFEST.install.models) {
    const ref = QWEN_MANIFEST.install.models.find((item) => item.path === model.path);
    assert.ok(ref, `Qwen 物体移除 manifest 应声明共享模型 ${model.path}`);
    for (const key of ['id', 'path', 'kind', 'required', 'sizeBytes', 'sha256', 'url']) {
      assert.equal(model[key], ref[key], `共享模型 ${model.path} 的 ${key} 应与 Qwen 物体移除一致`);
    }
    assert.match(model.url, /^https:\/\/huggingface\.co\/Comfy-Org\/Qwen-Image-2\.1\//);
    assert.match(model.sha256, /^[0-9a-f]{64}$/);
    assert.equal(model.required, true);
    assert.equal(model.location, model.path);
  }
  assert.equal(
    MANIFEST.install.models.reduce((sum, model) => sum + model.sizeBytes, 0),
    SHARED_MODEL_BYTES,
    '3 个共享模型合计 17,283,091,112 B（不含 6 步 LoRA）',
  );
  assert.equal(
    MANIFEST.install.models.some((model) => model.kind === 'lora'),
    false,
    '抠图不使用 6 步蒸馏 LoRA',
  );
  assert.equal('customNodes' in MANIFEST.install, false, '抠图不需要任何自定义节点');
  assert.equal(MANIFEST.install.workflow.id, WORKFLOW_ID);
  assert.equal(MANIFEST.install.workflow.source, WORKFLOW_SOURCE);
  assert.equal(MANIFEST.install.workflow.target, WORKFLOW_TARGET);
  assert.equal(MANIFEST.install.methods.length, 2);
  assert.deepEqual(
    MANIFEST.install.methods.map((method) => method.where),
    ['local-comfyui', 'comfyui'],
  );
  assert.ok(MANIFEST.install.notes.length >= 4);
  assert.equal(MANIFEST.install.models.length + 1, 4, '安装计划共 4 项（3 模型 + 1 工作流）');

  // publicManifest：8 个真实插件按 order 1..8 排序，抠图在最后
  const list = await listPlugins({ pluginsRoot: PLUGINS_ROOT, log: quietLog });
  assert.equal(list.length, 8, '真实插件现在是 8 个');
  assert.deepEqual(
    list.map((plugin) => plugin.id),
    REAL_PLUGIN_IDS,
  );
  assert.deepEqual(
    list.map((plugin) => plugin.order),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  const p = list.at(-1);
  assert.equal(p.id, MATTING_PLUGIN_ID);
  assert.equal(p.name, MATTING_PLUGIN_NAME);
  assert.equal(p.order, 8);
  assert.equal(p.capability, 'matting');
  assert.equal(p.capabilityLabel, '抠图');
  assert.deepEqual(p.tags, ['抠图', '透明背景', '主体提取', 'Qwen-Image 2.1']);
  assert.equal(p.type, 'local-comfyui');
  assert.deepEqual(p.providers, ['comfyui']);
  assert.deepEqual(p.compatibleModelCapabilities, []);
  assert.deepEqual(p.maskRequiredFor, []);
  assert.equal('supportsWorkflowOverride' in p, false);
  assert.equal('installStatus' in p, false);
  assert.deepEqual(p.maskOutline, MANIFEST.maskOutline);
  assert.equal(p.hardware.quantization, 'int8');
  assert.equal(p.hardware.minVramGb, 12);
  assert.equal(p.hardware.recommendedVramGb, 16);
  assert.match(p.hardware.label, /INT8/);
  assert.deepEqual(p.compatibility, {
    range: '>=0.1.0 <0.3.0',
    supported: true,
    currentAppVersion: '0.2.0',
    pluginApiVersion: 1,
    pluginApiSupported: true,
  });
  assert.deepEqual(p.ui, {
    imageLayerTool: true,
    projectEntry: true,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: false,
    outpaint: false,
    promptPlaceholder: PROMPT_PLACEHOLDER,
    promptPresets: PROMPT_PRESETS,
  });
  assert.deepEqual(
    p.ui.promptPresets.map((preset) => preset.label),
    ['自动抠图', '保留人物', '保留商品', '保留宠物'],
  );
  assert.equal(p.ui.promptPresets[0].prompt, OFFICIAL_PROMPT);
  assert.ok(p.adjustPanel?.canvas?.title);
  assert.ok(p.adjustPanel?.sidebar?.title);
  assert.deepEqual(p.adjustPanel.canvas.controls, ['brushSize', 'clearMask', 'run', 'apply', 'exit']);
  assert.deepEqual(p.adjustPanel.sidebar.controls, ['prompt', 'preserveSize']);
  assert.deepEqual(p.defaults, {
    prompt: OFFICIAL_PROMPT,
    preserveSize: true,
    brushSize: 80,
    steps: 25,
    cfg: 1,
    denoise: 1,
  });
  assert.equal('seed' in p.defaults, false, 'publicManifest.defaults 不暴露 seed');
  assert.equal('timeoutMs' in p.defaults, false, 'publicManifest.defaults 不暴露 timeoutMs');
  assert.equal(p.install.kind, 'local-comfyui');
  assert.equal(p.install.models.length, 3);
  assert.deepEqual(
    p.install.models.map((model) => model.path),
    SHARED_MODEL_PATHS,
  );
  assert.equal(
    p.install.models.reduce((sum, model) => sum + model.sizeBytes, 0),
    SHARED_MODEL_BYTES,
  );
  assert.equal('customNodes' in p.install, false, 'publicManifest.install 不透传 / 不伪造 customNodes');
  assert.equal(p.install.workflow.id, WORKFLOW_ID);
  assert.equal(p.install.workflow.source, WORKFLOW_SOURCE);
  assert.equal(p.install.workflow.target, WORKFLOW_TARGET);
  assert.deepEqual(JSON.parse(p.workflowTemplate), WORKFLOW);
  assert.match(p.workflowTemplate, /"format\.channels": "RGBA \(4 channels\)"/);
  assert.equal('dir' in p, false);
  assert.equal('entryPath' in p, false);
});

// ---------------------------------------------------------------------------
// 工作流形状
// ---------------------------------------------------------------------------

test('工作流形状：9 节点官方背景移除链路，TextEncodeQwenImage21 image_1+prompt+resolution=0，SaveImageAdvanced 显式 RGBA/channels', () => {
  assert.equal(MANIFEST.workflow, WORKFLOW_SOURCE);
  assert.deepEqual(
    Object.fromEntries(Object.entries(WORKFLOW).map(([id, node]) => [id, node.class_type])),
    {
      '1': 'UNETLoader',
      '2': 'CLIPLoader',
      '3': 'VAELoader',
      '4': 'QwenImage21Cache',
      '5': 'LoadImage',
      '6': 'TextEncodeQwenImage21',
      '7': 'KSampler',
      '8': 'VAEDecode',
      '9': 'SaveImageAdvanced',
    },
  );
  assert.equal(Object.keys(WORKFLOW).length, 9, '抠图 API 工作流应恰为 9 个节点');
  assert.equal(WORKFLOW['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors');
  assert.equal(WORKFLOW['1'].inputs.weight_dtype, 'default');
  assert.equal(WORKFLOW['2'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors');
  assert.equal(WORKFLOW['2'].inputs.type, 'qwen_image');
  assert.equal(WORKFLOW['2'].inputs.device, 'default');
  assert.equal(WORKFLOW['3'].inputs.vae_name, 'qwen_image_2.1_vae_bf16.safetensors');
  assert.deepEqual(WORKFLOW['4'].inputs, {
    model: ['1', 0],
    device: 'auto',
    dtype: 'default',
  });
  assert.equal(WORKFLOW['5'].inputs.image, '{{image_name}}');
  assert.equal(WORKFLOW['6'].inputs.clip[0], '2');
  assert.deepEqual(WORKFLOW['6'].inputs.clip, ['2', 0]);
  assert.deepEqual(WORKFLOW['6'].inputs.vae, ['3', 0]);
  assert.equal(WORKFLOW['6'].inputs.prompt, '{{prompt}}');
  assert.equal(WORKFLOW['6'].inputs.negative_prompt, '{{negative_prompt}}');
  assert.equal(WORKFLOW['6'].inputs.resolution, 0, '官方背景移除模板 resolution=0（保持输入分辨率）');
  assert.deepEqual(WORKFLOW['6'].inputs['images.image_1'], ['5', 0], 'image_1 来自 LoadImage');

  // KSampler：官方 euler / simple / 25 步 / cfg 1 / denoise 1.0
  assert.deepEqual(WORKFLOW['7'].inputs.model, ['4', 0]);
  assert.deepEqual(WORKFLOW['7'].inputs.positive, ['6', 0]);
  assert.deepEqual(WORKFLOW['7'].inputs.negative, ['6', 1]);
  assert.deepEqual(WORKFLOW['7'].inputs.latent_image, ['6', 2]);
  assert.equal(WORKFLOW['7'].inputs.seed, '{{seed}}');
  assert.equal(WORKFLOW['7'].inputs.steps, '{{steps}}');
  assert.equal(WORKFLOW['7'].inputs.cfg, '{{cfg}}');
  assert.equal(WORKFLOW['7'].inputs.sampler_name, 'euler');
  assert.equal(WORKFLOW['7'].inputs.scheduler, 'simple');
  assert.equal(WORKFLOW['7'].inputs.denoise, 1.0);
  assert.equal(WORKFLOW['8'].inputs.samples[0], '7');
  assert.deepEqual(WORKFLOW['8'].inputs.samples, ['7', 0]);
  assert.deepEqual(WORKFLOW['8'].inputs.vae, ['3', 0]);

  // SaveImageAdvanced：必须显式指定 PNG 8-bit RGBA 4 通道，避免 VAE 的 alpha 被丢弃
  assert.deepEqual(WORKFLOW['9'].inputs.images, ['8', 0]);
  assert.equal(WORKFLOW['9'].inputs.filename_prefix, 'moguya_qwen_matting');
  assert.equal(WORKFLOW['9'].inputs.format, 'png');
  assert.equal(WORKFLOW['9'].inputs['format.bit_depth'], '8-bit');
  assert.equal(WORKFLOW['9'].inputs['format.channels'], 'RGBA (4 channels)');
  assert.equal(WORKFLOW['9'].inputs['format.input_color_space'], 'sRGB');

  // 占位符：仅 image_name/prompt/negative_prompt/seed/steps/cfg；无 mask_name、无 checkpoint、无 LoRA、无 6 步蒸馏
  const placeholders = [
    ...new Set((JSON.stringify(WORKFLOW).match(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g) || []).map((s) => s.trim())),
  ].sort();
  assert.deepEqual(placeholders, [
    '{{cfg}}',
    '{{image_name}}',
    '{{negative_prompt}}',
    '{{prompt}}',
    '{{seed}}',
    '{{steps}}',
  ]);
  const serialized = JSON.stringify(WORKFLOW);
  assert.equal(serialized.includes('{{mask_name}}'), false, '抠图不向 ComfyUI 上传遮罩文件');
  assert.equal(serialized.includes('LoadImageMask'), false);
  assert.equal(serialized.includes('CheckpointLoader'), false);
  assert.equal(serialized.includes('{{checkpoint}}'), false);
  assert.equal(serialized.includes('LoraLoader'), false, '抠图不使用 6 步 LoRA');
  assert.equal(serialized.includes('ManualSigmas'), false, '抠图不是 6 步蒸馏工作流');
  assert.equal(serialized.includes('SaveImage"'), false, '末尾应使用 SaveImageAdvanced 而非 SaveImage');
});

// ---------------------------------------------------------------------------
// 自动抠图（无遮罩）
// ---------------------------------------------------------------------------

test('自动抠图（无遮罩）端到端：原始图片无红轮廓、官方提示词、9 节点工作流；mock RGBA 输出经宿主后仍保留 alpha 与 80×60 尺寸', async () => {
  const rgbaOut = await makeTransparentImageBuffer({ width: 64, height: 48, color: '#e04466' });
  // 先确认 mock 输出本身带透明像素（否则后续 alpha 断言无意义）
  const outMeta0 = await imageMeta(rgbaOut);
  assert.equal(outMeta0.hasAlpha, true);
  assert.ok(countTransparent(await readRgba(rgbaOut)) > 0);
  const mock = await startMockComfyUi({ outputImage: rgbaOut });
  try {
    const result = await runMatting({ mock });
    assert.equal(result.ok, true, result.ok ? '' : result.error);

    // 上传：只上传 1 张原图（无 mask 文件），图片像素无任何红色轮廓
    assert.equal(mock.state.uploads.length, 1, '无遮罩运行只上传 1 张图片');
    const upload = mock.state.uploads[0];
    assert.equal(upload.field, 'image');
    assert.equal(mock.state.uploads.some((file) => file.field === 'mask'), false, '不应上传 mask 文件');
    assert.equal(String(upload.filename).includes('mask'), false);
    const uploaded = await readRgba(upload.buffer);
    assert.equal(uploaded.width, 80);
    assert.equal(uploaded.height, 60);
    assert.equal(countPureRed(uploaded), 0, '无遮罩上传原图不应有纯红轮廓');
    assert.deepEqual(pixelAt(uploaded, 0, 0), ORIGINAL_RGB, '上传图应保持原图像素');
    assert.deepEqual(pixelAt(uploaded, 79, 59), ORIGINAL_RGB);

    // ComfyUI 收到的 prompt：官方提示词原样送入，无红轮廓约束；9 节点、RGBA 输出格式
    assert.equal(mock.state.promptCalls.length, 1);
    const wf = mock.state.promptCalls[0].workflow;
    assert.equal(Object.keys(wf).length, 9);
    assert.equal(wf['5'].class_type, 'LoadImage');
    assert.equal(wf['5'].inputs.image, upload.filename, '工作流 LoadImage 应引用刚上传的图片');
    assert.equal(wf['6'].class_type, 'TextEncodeQwenImage21');
    assert.equal(wf['6'].inputs.prompt, OFFICIAL_PROMPT, '无遮罩应使用 manifest 默认官方提示词');
    assert.equal(wf['6'].inputs.prompt.includes('outlined in red'), false);
    assert.equal(wf['6'].inputs.prompt.includes(PRESERVE_PROMPT), false);
    assert.equal(wf['6'].inputs.prompt.includes(PROMPT_SUFFIX), false);
    assert.equal(wf['6'].inputs.resolution, 0);
    assert.deepEqual(wf['6'].inputs['images.image_1'], ['5', 0]);
    assert.equal(wf['7'].inputs.sampler_name, 'euler');
    assert.equal(wf['7'].inputs.scheduler, 'simple');
    assert.equal(wf['7'].inputs.steps, 25, '默认 25 步（不是 6 步蒸馏）');
    assert.equal(wf['7'].inputs.cfg, 1);
    assert.equal(wf['7'].inputs.denoise, 1);
    assert.equal(wf['7'].inputs.seed, 42, '默认 seed 42');
    assert.equal(wf['9'].class_type, 'SaveImageAdvanced');
    assert.equal(wf['9'].inputs.format, 'png');
    assert.equal(wf['9'].inputs['format.bit_depth'], '8-bit');
    assert.equal(wf['9'].inputs['format.channels'], 'RGBA (4 channels)');
    assert.equal(wf['9'].inputs['format.input_color_space'], 'sRGB');
    assert.equal(JSON.stringify(wf).includes('mask_name'), false);
    assert.equal(JSON.stringify(wf).includes('mask'), false, '工作流中不应出现 mask 引用');

    // meta：auto 模式 + RGBA 输出；规模/尺寸按原图回贴
    assert.equal(result.meta.mattingMode, 'auto');
    assert.equal(result.meta.outputChannels, 'RGBA');
    assert.equal(result.meta.variant, 'qwen-image-2.1-matting-rgba');
    assert.equal(result.meta.modelRepo, 'Qwen/Qwen-Image-2.1');
    assert.equal(result.meta.comfyModelRepo, 'Comfy-Org/Qwen-Image-2.1');
    assert.equal(result.meta.maskOutlineApplied, false);
    assert.equal(result.meta.pluginId, MATTING_PLUGIN_ID);
    assert.equal(result.meta.providerType, 'local-comfyui');
    assert.equal(result.meta.providerKind, 'comfyui');
    assert.equal(result.meta.providerId, 'local');
    assert.equal(result.meta.preserveSize, true);
    assert.equal(result.meta.width, 80);
    assert.equal(result.meta.height, 60);

    // 返回结果：PNG 仍为 RGBA，透明区域保留（未被 finalizePluginResult 压成不透明），尺寸缩回 80×60
    const { rgba } = await assertRgbaPng(result.image, { width: 80, height: 60, label: '自动抠图结果' });
    assert.equal(alphaAt(rgba, 0, 0), 255, '左侧不透明区域 alpha 应为 255');
    assert.equal(alphaAt(rgba, 79, 30), 0, '右侧透明区域缩放后 alpha 应为 0');
    assert.equal(alphaAt(rgba, 40, 30), 255, '中心不透明区域 alpha 应为 255');
    const center = pixelAt(rgba, 40, 30);
    assert.ok(
      Math.abs(center[0] - 224) <= 8 && Math.abs(center[1] - 68) <= 8 && Math.abs(center[2] - 102) <= 8,
      `不透明区域应保留 mock 输出颜色，实际：${center.join(',')}`,
    );
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// 涂抹遮罩（paint-guided）
// ---------------------------------------------------------------------------

test('涂抹遮罩（paint-guided）端到端：宿主画纯红轮廓且不上传 mask，提示词含 outlined in red + 两段约束，输出 alpha 保留', async () => {
  const maskBuffer = await makeMaskBuffer({ width: 80, height: 60 });
  const rgbaOut = await makeTransparentImageBuffer({ width: 64, height: 48, color: '#e04466' });
  const mock = await startMockComfyUi({ outputImage: rgbaOut });
  try {
    const result = await runMatting({
      mock,
      image: INPUT_IMAGE,
      mask: toDataUrl(maskBuffer),
    });
    assert.equal(result.ok, true, result.ok ? '' : result.error);

    // 仍只上传 1 张图片（轮廓已画进图片）；不单独上传 mask 文件
    assert.equal(mock.state.uploads.length, 1, '带遮罩运行也只上传 1 张（轮廓图），不单独上传 mask');
    assert.equal(mock.state.uploads.some((file) => file.field === 'mask'), false, '不应上传 mask 文件');
    const upload = mock.state.uploads[0];
    assert.equal(upload.field, 'image');
    assert.equal(String(upload.filename).includes('mask'), false);

    // 宿主红轮廓：左侧半图是遮罩（保持原图）；遮罩右缘外 gap=2 后 width=3 为纯红
    const uploaded = await readRgba(upload.buffer);
    assert.equal(uploaded.width, 80);
    assert.equal(uploaded.height, 60);
    const redCount = countPureRed(uploaded);
    assert.ok(redCount >= 60, `上传图应有纯红轮廓像素，实际：${redCount}`);
    assert.deepEqual(pixelAt(uploaded, 42, 30), RED, '遮罩右缘 gap=2 后第 1 圈应为纯红');
    assert.deepEqual(pixelAt(uploaded, 43, 30), RED, '遮罩右缘外第 2 圈应为纯红');
    assert.deepEqual(pixelAt(uploaded, 44, 30), RED, '遮罩右缘外第 3 圈应为纯红');
    assert.deepEqual(pixelAt(uploaded, 40, 30), ORIGINAL_RGB, 'gap 内像素应保持原图');
    assert.deepEqual(pixelAt(uploaded, 10, 10), ORIGINAL_RGB, '遮罩内部应保持原图');
    assert.deepEqual(pixelAt(uploaded, 46, 30), ORIGINAL_RGB, 'ring 外应恢复原图');

    // 提示词：官方提示词 + preservePrompt + promptSuffix（顺序、去重、含 outlined in red）
    assert.equal(mock.state.promptCalls.length, 1);
    const wf = mock.state.promptCalls[0].workflow;
    assert.equal(Object.keys(wf).length, 9);
    assert.equal(wf['5'].inputs.image, upload.filename);
    const sentPrompt = wf['6'].inputs.prompt;
    assert.ok(sentPrompt.startsWith(OFFICIAL_PROMPT), '遮罩运行应保留官方提示词');
    assert.ok(sentPrompt.endsWith(PROMPT_SUFFIX), '遮罩运行应以透明背景约束结尾');
    assert.equal(sentPrompt.split(PROMPT_SUFFIX).length - 1, 1, 'promptSuffix 只应出现一次');
    assert.ok(sentPrompt.includes(PRESERVE_PROMPT), '应追加只保留红框内主体的约束');
    assert.ok(
      sentPrompt.indexOf(PRESERVE_PROMPT) < sentPrompt.indexOf(PROMPT_SUFFIX),
      'preservePrompt 应在 promptSuffix 之前',
    );
    assert.match(sentPrompt, /outlined in red/i);
    assert.equal(
      sentPrompt,
      `${OFFICIAL_PROMPT} ${PRESERVE_PROMPT} ${PROMPT_SUFFIX}`,
      '提示词应为「默认指令 + preservePrompt + promptSuffix」',
    );
    assert.equal(JSON.stringify(wf).includes('mask_name'), false, '工作流不应收到 mask_name');
    assert.equal(JSON.stringify(wf).includes('LoadImageMask'), false);
    assert.equal(wf['7'].inputs.steps, 25);
    assert.equal(wf['9'].inputs['format.channels'], 'RGBA (4 channels)');

    // meta：paint-guided + 红轮廓已应用 + RGBA
    assert.equal(result.meta.mattingMode, 'paint-guided');
    assert.equal(result.meta.outputChannels, 'RGBA');
    assert.equal(result.meta.maskOutlineApplied, true);
    assert.equal(result.meta.variant, 'qwen-image-2.1-matting-rgba');
    assert.equal(result.meta.preserveSize, true);
    assert.equal(result.meta.width, 80);
    assert.equal(result.meta.height, 60);

    // 结果仍为带透明像素的 RGBA PNG，尺寸回贴 80×60
    const { rgba } = await assertRgbaPng(result.image, { width: 80, height: 60, label: '涂抹遮罩结果' });
    assert.equal(alphaAt(rgba, 0, 0), 255);
    assert.equal(alphaAt(rgba, 79, 30), 0);
    assert.ok(countTransparent(rgba) > 0);
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// preserveSize
// ---------------------------------------------------------------------------

test('preserveSize 对 RGBA 输出：输出 64×48 / 输入 80×60 时，true 回贴 80×60 且保留透明像素；false 保持 64×48 且保留透明像素', async () => {
  const rgbaOut = await makeTransparentImageBuffer({ width: 64, height: 48, color: '#e04466' });
  const mock = await startMockComfyUi({ outputImage: rgbaOut });
  try {
    // 默认 preserveSize=true（manifest.defaults）
    const kept = await runMatting({ mock });
    assert.equal(kept.ok, true, kept.ok ? '' : kept.error);
    assert.equal(kept.meta.preserveSize, true);
    assert.equal(kept.meta.width, 80);
    assert.equal(kept.meta.height, 60);
    assert.equal(kept.meta.outputChannels, 'RGBA');
    await assertRgbaPng(kept.image, { width: 80, height: 60, label: 'preserveSize=true 结果' });

    // 显式 preserveSize=false：保持 mock 输出的 64×48，alpha 仍保留
    const raw = await runMatting({ mock, options: { preserveSize: false } });
    assert.equal(raw.ok, true, raw.ok ? '' : raw.error);
    assert.equal(raw.meta.preserveSize, false);
    assert.equal(raw.meta.width, 64);
    assert.equal(raw.meta.height, 48);
    assert.equal(raw.meta.outputChannels, 'RGBA');
    const { rgba } = await assertRgbaPng(raw.image, { width: 64, height: 48, label: 'preserveSize=false 结果' });
    assert.equal(alphaAt(rgba, 0, 0), 255);
    assert.equal(alphaAt(rgba, 63, 24), 0);
    assert.ok(countTransparent(rgba) > 0);
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// execute 直接单测：错误路径与 meta 判定
// ---------------------------------------------------------------------------

test('execute 直接单测：空 prompt/错误 provider/缺 workflowTemplate 抛可读错误；mask 不转发；红轮廓提示词判定 paint-guided；默认 timeout 20 分钟', async () => {
  const calls = [];
  const stubProvider = {
    kind: 'comfyui',
    async runWorkflow(input) {
      calls.push(input);
      return {
        image: toDataUrl(await makeImageBuffer({ width: 16, height: 12, color: '#00ff00' })),
        meta: { width: 16, height: 12, seed: 99, variant: 'provider-variant', providerOnly: 'kept' },
      };
    },
  };
  const template = JSON.stringify(WORKFLOW);

  // 1) 空 prompt：undefined / '' / 仅空白都应抛可读错误，且不调用 provider
  for (const prompt of [undefined, null, '', '   ', '\n\t']) {
    await assert.rejects(
      () =>
        realPluginModule.execute({
          provider: stubProvider,
          image: INPUT_IMAGE,
          prompt,
          options: {},
          workflowTemplate: template,
        }),
      /请输入抠图指令/,
      `空 prompt ${JSON.stringify(prompt)} 应报可读错误`,
    );
  }
  assert.equal(calls.length, 0, '空 prompt 不应调用 provider.runWorkflow');

  // 2) provider 缺失 / kind 不是 comfyui → 明确报错
  for (const provider of [
    undefined,
    null,
    { kind: 'llm', runWorkflow: stubProvider.runWorkflow },
    { kind: 'openai', runWorkflow: stubProvider.runWorkflow },
    { kind: '', runWorkflow: stubProvider.runWorkflow },
  ]) {
    await assert.rejects(
      () =>
        realPluginModule.execute({
          provider,
          image: INPUT_IMAGE,
          prompt: OFFICIAL_PROMPT,
          options: {},
          workflowTemplate: template,
        }),
      /抠图 Qwen-Image 是本地 ComfyUI 插件，只支持 ComfyUI 后端/,
    );
  }

  // 3) workflowTemplate 缺失 / 空 → 明确报错
  for (const workflowTemplate of [undefined, null, '', '   ']) {
    await assert.rejects(
      () =>
        realPluginModule.execute({
          provider: stubProvider,
          image: INPUT_IMAGE,
          prompt: OFFICIAL_PROMPT,
          options: {},
          workflowTemplate,
        }),
      /缺少 抠图 Qwen-Image 的 ComfyUI 工作流模板/,
    );
  }
  assert.equal(calls.length, 0, '出错路径不应调用 provider.runWorkflow');

  // 4) 正常调用（自动抠图）：prompt trim、mask 不转发、options 透传；默认 timeoutMs = 20 分钟
  const auto = await realPluginModule.execute({
    provider: stubProvider,
    image: INPUT_IMAGE,
    mask: INPUT_IMAGE, // 即使宿主误传 mask，execute 也必须显式传 null（宿主已消费为红轮廓）
    prompt: `  ${OFFICIAL_PROMPT}  `,
    options: { seed: 99, steps: 13, cfg: 1.5, denoise: 0.9, timeoutMs: 12_345 },
    workflowTemplate: template,
  });
  assert.equal(calls.length, 1);
  const autoCall = calls[0];
  assert.equal(autoCall.mask, null, 'execute 应显式传 mask: null（不向 ComfyUI 上传遮罩文件）');
  assert.equal(autoCall.image, INPUT_IMAGE, '无红轮廓时应原样传递输入图片');
  assert.equal(autoCall.workflowTemplate, template);
  assert.equal(autoCall.prompt, OFFICIAL_PROMPT, 'prompt 应 trim 后原样传给 provider');
  assert.equal(autoCall.negativePrompt, '');
  assert.equal(autoCall.seed, 99);
  assert.equal(autoCall.steps, 13);
  assert.equal(autoCall.cfg, 1.5);
  assert.equal(autoCall.denoise, 0.9);
  assert.equal(autoCall.timeoutMs, 12_345);
  assert.equal(auto.providerMeta.variant, 'qwen-image-2.1-matting-rgba', '插件 variant 覆盖 provider variant');
  assert.equal(auto.providerMeta.modelRepo, 'Qwen/Qwen-Image-2.1');
  assert.equal(auto.providerMeta.comfyModelRepo, 'Comfy-Org/Qwen-Image-2.1');
  assert.equal(auto.providerMeta.outputChannels, 'RGBA');
  assert.equal(auto.providerMeta.mattingMode, 'auto');
  assert.equal(auto.providerMeta.width, 16);
  assert.equal(auto.providerMeta.height, 12);
  assert.equal(auto.providerMeta.seed, 99);
  assert.equal(auto.providerMeta.providerOnly, 'kept', 'provider meta 其它字段应保留');

  // 5) 红轮廓提示词（大小写不敏感）→ paint-guided；未传 options 时默认 timeoutMs 20 分钟
  const guidedPrompt = `${OFFICIAL_PROMPT} ${PRESERVE_PROMPT} ${PROMPT_SUFFIX}`;
  const guided = await realPluginModule.execute({
    provider: stubProvider,
    image: INPUT_IMAGE,
    prompt: guidedPrompt,
    workflowTemplate: template,
  });
  assert.equal(calls.at(-1).timeoutMs, 1_200_000, '默认超时应为 20 分钟（1,200,000 ms）');
  assert.equal(calls.at(-1).mask, null);
  assert.equal(calls.at(-1).prompt, guidedPrompt);
  assert.equal(calls.at(-1).negativePrompt, '');
  assert.equal(guided.providerMeta.mattingMode, 'paint-guided');
  assert.equal(guided.providerMeta.outputChannels, 'RGBA');

  // 仅含 outlined in red（大小写不同）也判定为 paint-guided
  const mixedCase = await realPluginModule.execute({
    provider: stubProvider,
    image: INPUT_IMAGE,
    prompt: 'Keep only the subject OUTLINED IN RED, remove background',
    workflowTemplate: template,
  });
  assert.equal(mixedCase.providerMeta.mattingMode, 'paint-guided');

  // 普通自定义提示词不含红轮廓 → auto
  const customAuto = await realPluginModule.execute({
    provider: stubProvider,
    image: INPUT_IMAGE,
    prompt: 'keep only the product and make the background transparent',
    workflowTemplate: template,
  });
  assert.equal(customAuto.providerMeta.mattingMode, 'auto');
});

test('宿主错误路径：provider kind=llm 被拒绝（不进入插件、不请求 ComfyUI）；空 prompt 由宿主回落到默认官方提示词', async () => {
  const mock = await startMockComfyUi({
    outputImage: await makeTransparentImageBuffer({ width: 64, height: 48 }),
  });
  try {
    const wrong = await runMatting({
      mock,
      provider: { kind: 'llm', id: 'mock-model', type: 'local-comfyui' },
    });
    assert.equal(wrong.ok, false);
    assert.match(wrong.error, /插件「抠图 Qwen-Image」不支持 llm 后端/);
    assert.equal(mock.state.uploads.length, 0, '被拒绝的 provider 不应上传图片');
    assert.equal(mock.state.promptCalls.length, 0, '被拒绝的 provider 不应提交工作流');

    // runPlugin 的 prompt 回落链路：request.prompt 为空 → manifest.defaults.prompt（官方提示词）
    const fallback = await runMatting({ mock, prompt: '   ' });
    assert.equal(fallback.ok, true, fallback.ok ? '' : fallback.error);
    assert.equal(mock.state.promptCalls.length, 1);
    assert.equal(mock.state.promptCalls[0].workflow['6'].inputs.prompt, OFFICIAL_PROMPT);
    assert.equal(fallback.meta.mattingMode, 'auto');
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// 安装门槛与共享模型复用
// ---------------------------------------------------------------------------

test('安装门槛与共享复用：空目录缺 4 项（3 共享模型 + 工作流）；只装了 Qwen 共享模型时只缺工作流（1 项）；seed 后 installed/items=4', async () => {
  // 只复制 Qwen 物体移除 + 抠图（不 seed），共用同一 installDir
  const pair = await createRealPluginsFixture({
    ids: [REAL_PLUGIN_ID, MATTING_PLUGIN_ID],
    seed: false,
    tmpPrefix: 'moguya-matting-install-gate-',
  });
  try {
    assert.ok(pair.qwen && pair.matting, 'fixture 应包含 qwen 与 matting');
    const settings = settingsForInstallDir(pair.installDir);
    const getSettings = () => settings;

    // 1) 空目录：缺 4 项 = 3 模型 + 1 工作流；missingBytes === totalBytes
    const empty = await checkPluginInstall({
      pluginsRoot: pair.pluginsRoot,
      pluginId: MATTING_PLUGIN_ID,
      getSettings,
    });
    assert.equal(empty.ok, true);
    assert.equal(empty.applicable, true);
    assert.equal(empty.installed, false);
    assert.equal(empty.canInstall, true);
    assert.equal(empty.items.length, 4);
    assert.equal(empty.missing.length, 4);
    assert.equal(empty.missingBytes, empty.totalBytes);
    assert.deepEqual(
      empty.missing.map((item) => item.kind),
      ['model', 'model', 'model', 'workflow'],
      '缺失项顺序：3 共享模型 → 1 工作流',
    );
    assert.deepEqual(
      empty.missing.map((item) => item.id),
      [...SHARED_MODEL_IDS, WORKFLOW_ID],
    );
    assert.deepEqual(
      empty.missing.map((item) => item.target),
      [...SHARED_MODEL_PATHS, WORKFLOW_TARGET],
    );

    // 2) 运行门槛：缺少 4 项，错误信息同时报告模型 3 项 + 工作流 1 项
    const blocked = await runPlugin({
      pluginsRoot: pair.pluginsRoot,
      getSettings,
      request: {
        pluginId: MATTING_PLUGIN_ID,
        image: INPUT_IMAGE,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
      },
      log: quietLog,
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /插件安装不完整：缺少 4 项/);
    assert.match(blocked.error, /模型 3 项/);
    assert.match(blocked.error, /工作流 1 项/);
    assert.doesNotMatch(blocked.error, /自定义节点 \d+ 项/);

    // 3) 共享复用：先按 Qwen 物体移除的 manifest seed（含 4 个共享模型 + Qwen 工作流，但不含抠图工作流）
    await seedInstallDir({
      installDir: pair.installDir,
      pluginDir: pair.qwen.pluginDir,
      manifest: pair.qwen.manifest,
      modelFiles: pair.qwen.modelFiles,
    });
    // 3 个共享模型与 Qwen manifest 的 size/sha 完全一致，磁盘字节应与 Qwen 写入的假内容一致
    for (const model of pair.matting.manifest.install.models) {
      const qwenModel = pair.qwen.manifest.install.models.find((item) => item.path === model.path);
      const mattingFile = pair.matting.modelFiles.find((file) => file.path === model.path);
      const qwenFile = pair.qwen.modelFiles.find((file) => file.path === model.path);
      assert.ok(qwenModel && mattingFile && qwenFile, `${model.path} 应在两边 modelFiles 中存在`);
      assert.equal(model.sizeBytes, qwenModel.sizeBytes);
      assert.equal(model.sha256, qwenModel.sha256);
      assert.ok(mattingFile.content.equals(qwenFile.content), '共享模型假内容应逐字节一致');
      const onDisk = await fs.readFile(path.join(pair.installDir, ...model.path.split('/')));
      assert.ok(onDisk.equals(qwenFile.content), `共享模型落盘内容应与 Qwen 写入一致：${model.path}`);
    }
    const onlyWorkflow = await checkPluginInstall({
      pluginsRoot: pair.pluginsRoot,
      pluginId: MATTING_PLUGIN_ID,
      getSettings,
    });
    assert.equal(onlyWorkflow.ok, true);
    assert.equal(onlyWorkflow.installed, false);
    assert.equal(onlyWorkflow.items.length, 4);
    assert.equal(onlyWorkflow.missing.length, 1, 'Qwen 共享模型已存在时抠图只缺 1 个工作流');
    assert.equal(onlyWorkflow.missing[0].kind, 'workflow');
    assert.equal(onlyWorkflow.missing[0].id, WORKFLOW_ID);
    assert.equal(onlyWorkflow.missing[0].target, WORKFLOW_TARGET);
    const workflowSourceSize = (
      await fs.stat(path.join(pair.matting.pluginDir, ...WORKFLOW_SOURCE.split('/')))
    ).size;
    assert.equal(
      onlyWorkflow.missingBytes,
      workflowSourceSize,
      '只缺工作流时 missingBytes 应等于工作流模板源文件大小（共享模型均已安装）',
    );

    const workflowBlocked = await runPlugin({
      pluginsRoot: pair.pluginsRoot,
      getSettings,
      request: {
        pluginId: MATTING_PLUGIN_ID,
        image: INPUT_IMAGE,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
      },
      log: quietLog,
    });
    assert.equal(workflowBlocked.ok, false);
    assert.match(workflowBlocked.error, /插件安装不完整：缺少 1 项/);
    assert.match(workflowBlocked.error, /工作流 1 项/);
    assert.doesNotMatch(workflowBlocked.error, /模型 \d+ 项|自定义节点 \d+ 项/);

    // 4) 只为抠图 seed 工作流（共享模型已在盘上）→ installed、items=4；listPlugins 合并 installStatus
    await seedInstallDir({
      installDir: pair.installDir,
      pluginDir: pair.matting.pluginDir,
      manifest: pair.matting.manifest,
      modelFiles: pair.matting.modelFiles,
    });
    const installed = await checkPluginInstall({
      pluginsRoot: pair.pluginsRoot,
      pluginId: MATTING_PLUGIN_ID,
      getSettings,
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.installed, true);
    assert.equal(installed.items.length, 4);
    assert.deepEqual(installed.missing, []);
    assert.equal(installed.missingBytes, 0);
    assert.ok(installed.items.every((item) => item.installed && item.status === 'installed'));

    const list = await listPlugins({ pluginsRoot: pair.pluginsRoot, getSettings, log: quietLog });
    const matting = list.find((plugin) => plugin.id === MATTING_PLUGIN_ID);
    assert.ok(matting);
    assert.equal(matting.installStatus.ok, true);
    assert.equal(matting.installStatus.installed, true);
    assert.equal(matting.installStatus.items.length, 4);
    assert.deepEqual(matting.installStatus.missing, []);
    // 安装元数据仍为 3 共享模型 + 工作流，无 customNodes
    assert.equal(matting.installStatus.items.filter((item) => item.kind === 'model').length, 3);
    assert.equal(matting.installStatus.items.filter((item) => item.kind === 'workflow').length, 1);
    assert.equal(matting.installStatus.items.some((item) => item.kind === 'node'), false);
  } finally {
    await pair.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 安装器端到端：3 个模型下载 + 工作流本地复制 = 4 项
// ---------------------------------------------------------------------------

test('安装器端到端：空目录缺 4 项 → 下载 3 个共享模型各一次 + 本地复制工作流 → job done、落盘 4 文件、安装完整', async () => {
  const restoreEnv = clearMoguyaEnv();
  const installFixture = await createMattingPluginFixture({
    seed: false,
    tmpPrefix: 'moguya-matting-install-e2e-',
  });
  let mock;
  try {
    const files = {};
    for (const model of installFixture.manifest.install.models) {
      const file = installFixture.modelFiles.find((item) => item.path === model.path);
      assert.ok(file, `fixture 缺少模型：${model.path}`);
      files[new URL(model.url).pathname] = file.content;
    }
    mock = await startMockModelFiles({ files });
    process.env.MOGUYA_HF_ENDPOINT = mock.baseUrl;
    const settings = settingsForInstallDir(installFixture.installDir);
    const getSettings = () => settings;
    const baseArgs = {
      pluginsRoot: installFixture.pluginsRoot,
      pluginId: MATTING_PLUGIN_ID,
      getSettings,
      log: quietLog,
    };

    const before = await checkPluginInstall(baseArgs);
    assert.equal(before.ok, true);
    assert.equal(before.installed, false);
    assert.equal(before.missing.length, 4);
    assert.equal(before.canInstall, true);

    resetPluginInstallJobs();
    const started = await startPluginInstall(baseArgs);
    assert.equal(started.ok, true, started.ok ? '' : started.error);
    assert.ok(started.job, '应返回安装任务');
    assert.equal(started.job.pluginId, MATTING_PLUGIN_ID);
    assert.equal(started.job.state, 'running');
    assert.equal(started.job.files.length, 4, '任务应包含 3 模型 + 1 工作流');

    let job = null;
    const deadline = Date.now() + 15_000;
    for (;;) {
      job = getPluginInstallJob(MATTING_PLUGIN_ID);
      if (job && (job.state === 'done' || job.state === 'error')) break;
      if (Date.now() > deadline) throw new Error('等待抠图插件安装任务超时');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(job.state, 'done', job.error || '');
    assert.equal(job.files.length, 4);
    assert.equal(mock.state.fileRequests.length, 3, '3 个共享模型各下载一次（工作流本地复制，不下载）');

    // 3 个模型真实落盘且内容/长度/SHA 与缩小的 manifest 一致
    for (const model of installFixture.manifest.install.models) {
      const target = path.join(installFixture.installDir, ...model.path.split('/'));
      const content = await fs.readFile(target);
      const expected = installFixture.modelFiles.find((file) => file.path === model.path);
      assert.ok(content.equals(expected.content), `模型 ${model.path} 内容应与 mock 下载一致`);
      assert.equal(content.length, model.sizeBytes);
    }
    // 工作流复制到 user/default/workflows/moguya/
    const installedWorkflow = path.join(
      installFixture.installDir,
      ...WORKFLOW_TARGET.split('/'),
    );
    assert.equal(
      await fs.readFile(installedWorkflow, 'utf8'),
      await fs.readFile(WORKFLOW_PATH, 'utf8'),
      '工作流应逐字节复制到目标目录',
    );
    // 无临时文件残留
    const leftovers = [];
    async function collect(dir) {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) await collect(p);
        else if (entry.name.includes('.moguya-part-')) leftovers.push(p);
      }
    }
    await collect(installFixture.installDir);
    assert.deepEqual(leftovers, [], '安装完成后不应残留 .moguya-part-* 临时文件');

    const after = await checkPluginInstall(baseArgs);
    assert.equal(after.ok, true);
    assert.equal(after.installed, true);
    assert.equal(after.items.length, 4, '安装完成后 3 模型 + 1 工作流 = 4 项');
    assert.deepEqual(after.missing, []);
    assert.equal(after.missingBytes, 0);
  } finally {
    resetPluginInstallJobs();
    await mock?.close();
    restoreEnv();
    await installFixture.cleanup();
  }
});
