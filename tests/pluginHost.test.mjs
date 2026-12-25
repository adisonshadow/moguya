/**
 * pluginHost 测试：
 *   - 八个真实插件的完整契约与排序：物体移除 Qwen-Image（order 1，17 节点、maskOutline）、
 *     局部重绘 SD 1.5（order 2，9 节点固定 checkpoint 工作流、1 模型 + 1 工作流、必需遮罩）
 *     局部重绘 FLUX.1（order 3，14 节点 fill 工作流、5 模型/LoRA + 1 工作流、必需遮罩、无 maskOutline）、
 *     提示词修图 Qwen-Image（order 4，16 节点、无遮罩、4 共享模型 + 1 工作流）、
 *     扩图 Qwen-Image（order 5，17 节点、双 LoRA、无遮罩、5 模型 + 1 工作流）、
 *     文生图 Qwen-Image（order 6，14 节点 T2I、ui.generation、无 image_name/mask_name、4 共享模型 + 1 工作流）、
 *     真实照片修复 RealRestorer（order 7，5 节点、无遮罩、20 模型 + 9 自定义节点文件 + 1 工作流、ui.promptPresets）、
 *     抠图 Qwen-Image（order 8，9 节点 RGBA 工作流、无 6 步 LoRA、3 个共享模型 + 1 工作流、maskOutline + promptPresets）
 *   - listPlugins 合并 settings.pluginSettings.enabled 与 installStatus（未填目录/缺失 6、2、6、5、6、5、30、4/已安装/getSettings 抛错）
 *   - 共享模型路径 fixture：Qwen / 提示词修图 / 扩图 / 提示词画图 / 抠图 的 3 个基础模型（+ 前四者 6 步 LoRA）size/sha 完全一致，8 插件可同时 installed
 *   - runPlugin 的真实插件安装门槛与 ENABLED=false 拒跑
 *   - runPlugin 真实 SD 插件：options 合并优先级（manifest.defaults < pluginSettings < request.options）、
 *     固定 checkpoint 不查询 /object_info、不随连接 defaultCheckpoint 改变
 *   - runPlugin 真实 FLUX 插件：缺失 6 项拒跑、缺 1 个模型时 installStatus 缺失 1、无遮罩可读错误
 *   - runPlugin 新增 3 插件：安装缺失分别 5 / 6 / 5 项拒跑、完整后进入 provider 校验、提示词修图空 prompt 错误
 *   - appInfo 版本范围/兼容性；fixture 覆盖 legacy 类型推断、非法 provider/manifest、版本不兼容、启停
 *   - 临时 LLM / ComfyUI fixture 覆盖通用 llm / comfyui 类型支持、provider 配置/能力 tag/错误路径
 *   - testProvider（含未保存草稿 target.config）
 * 真实插件运行用临时副本（manifest 模型改小 + 临时 installDir），不写真实模型
 * （Qwen 系列约 16.4 GiB / SD 约 3.97 GiB / FLUX 约 27.3 GiB / RealRestorer 约 38.9 GiB）。
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  ALLOWED_IMAGE_PROVIDER_KINDS,
  APP_VERSION,
  PLUGIN_API_VERSION,
  checkPluginInstall,
  listPlugins,
  runPlugin,
  testProvider,
} from '../server/pluginHost.mjs';
import { checkPluginCompatibility, satisfiesVersionRange } from '../server/appInfo.mjs';
import {
  makeImageBuffer,
  makeMaskBuffer,
  toDataUrl,
  makeTempDir,
  cleanupTempDir,
  PLUGINS_ROOT,
  REAL_PLUGIN_ID,
  REAL_PLUGIN_DIR,
  SD15_PLUGIN_ID,
  FLUX_PLUGIN_ID,
  PROMPT_EDIT_PLUGIN_ID,
  OUTPAINT_PLUGIN_ID,
  TEXT_TO_IMAGE_PLUGIN_ID,
  REALRESTORER_PLUGIN_ID,
  REALRESTORER_PLUGIN_NAME,
  MATTING_PLUGIN_ID,
  MATTING_PLUGIN_NAME,
  REAL_PLUGIN_IDS,
  quietLog,
  startMockComfyUi,
  createRealPluginsFixture,
  createQwenPluginFixture,
  createSd15PluginFixture,
  createFluxPluginFixture,
  seedInstallDir,
  sha256Hex,
  writeLlmFixturePlugin,
  writeComfyFixturePlugin,
} from './helpers/mockServers.mjs';

const IMAGE = toDataUrl(await makeImageBuffer({ width: 32, height: 24, color: '#3366aa' }));
const MASK = toDataUrl(await makeMaskBuffer({ width: 32, height: 24 }));
const REAL_PLUGIN_NAME = '物体移除 Qwen-Image';
const SD15_PLUGIN_NAME = '局部重绘 SD 1.5';
const SD15_DEFAULT_PROMPT =
  'Remove the watermark and reconstruct the background naturally. Keep all other details unchanged.';
const SD15_DEFAULT_NEGATIVE =
  'watermark, text, logo, signature, blurry, low quality, deformed';
const SD15_CHECKPOINT_FILE = 'sd-v1-5-inpainting.ckpt';
const FLUX_PLUGIN_NAME = '局部重绘 FLUX.1';
const FLUX_DEFAULT_PROMPT =
  'Remove the watermark or unwanted object and reconstruct the background naturally. Keep the rest of the image unchanged.';
const PROMPT_EDIT_PLUGIN_NAME = '提示词修图 Qwen-Image';
const PROMPT_EDIT_DEFAULT_PROMPT =
  'Refine the image naturally: improve the lighting, colors and fine details while keeping the subject, composition and all original elements unchanged.';
const OUTPAINT_PLUGIN_NAME = '扩图 Qwen-Image';
const OUTPAINT_INSTRUCTION =
  'Outpaint the image: replace the solid gray areas with a seamless continuation of the scene, keeping the existing picture unchanged.';
const OUTPAINT_LORA_FILE = 'p_q_image_2.1_outpaint_6_steps_v0.2_comfyui_bf16.safetensors';
const OUTPAINT_LORA_PATH = `models/loras/${OUTPAINT_LORA_FILE}`;
const OUTPAINT_LORA_SIZE = 167848728;
const OUTPAINT_LORA_SHA = '59f05e9e9ae333076e8959f966e57f81fbabeb6139c2e3587dd44e078af6fc74';
const TEXT_TO_IMAGE_PLUGIN_NAME = '文生图 Qwen-Image';
const TEXT_TO_IMAGE_DEFAULT_PROMPT =
  'A serene mountain lake at sunrise, soft mist over the water, photorealistic, highly detailed.';
const SHARED_QWEN_MODEL_BYTES = 17627152368;
const REALRESTORER_DEFAULT_PROMPT = 'Restore the details and keep the original composition.';
const REALRESTORER_PROMPT_PLACEHOLDER =
  '描述要修复的问题（去模糊 / 去反光 / 老照片修复 / 降噪），或点击下方常用提示词；也可直接写英文/中文修复指令';
const REALRESTORER_PROMPT_PRESETS = [
  { label: '去模糊', prompt: 'Please deblur the image and make it sharper' },
  { label: '去反光', prompt: 'Please remove the reflection from the image.' },
  {
    label: '老照片修复',
    prompt:
      'Restore this old photo: remove scratches, creases, stains and fading, and recover natural colors and fine details while keeping the original composition and facial identity.',
  },
  { label: '降噪', prompt: 'Please remove noise from the image.' },
];
const REALRESTORER_MODEL_BYTES = 41811919656;
const REALRESTORER_NODE_BYTES = 93389;
const REALRESTORER_WORKFLOW_SOURCE_SIZE = 1073;
const REALRESTORER_TOTAL_BYTES =
  REALRESTORER_MODEL_BYTES + REALRESTORER_NODE_BYTES + REALRESTORER_WORKFLOW_SOURCE_SIZE;
const REALRESTORER_WORKFLOW_TARGET = 'user/default/workflows/moguya/realrestorer.api.json';
const REALRESTORER_NODE_TARGET = 'custom_nodes/ComfyUI-RealRestorer';
const MATTING_DEFAULT_PROMPT = 'Remove the background, and output a PNG image';
const MATTING_PRESERVE_PROMPT =
  'Keep only the subject outlined in red and remove everything else, including the background.';
const MATTING_PROMPT_SUFFIX =
  'Remove the red outline as well and output a PNG image with a transparent background.';
const MATTING_WORKFLOW_TARGET =
  'user/default/workflows/moguya/qwen-image-2.1-matting.api.json';
const REALRESTORER_NODE_FILE_PATHS = [
  '__init__.py',
  'nodes.py',
  'realrestorer_model/__init__.py',
  'realrestorer_model/components.py',
  'realrestorer_model/dit.py',
  'realrestorer_model/layers.py',
  'realrestorer_model/pipeline.py',
  'realrestorer_model/scheduler.py',
  'realrestorer_model/weight_loader.py',
];

/** 共享模型的身份字段（note 文案按插件不同，不参与一致性比较）。 */
function sharedModelIdentity(model) {
  return {
    id: model.id,
    path: model.path,
    kind: model.kind,
    required: model.required,
    sizeBytes: model.sizeBytes,
    sha256: model.sha256,
    url: model.url,
  };
}
const FLUX_MODEL_PATHS = [
  'models/diffusion_models/flux1-fill-dev.safetensors',
  'models/text_encoders/clip_l.safetensors',
  'models/text_encoders/t5xxl_fp8_e4m3fn.safetensors',
  'models/vae/ae.safetensors',
  'models/loras/removal_timestep_alpha-2-1740.safetensors',
];
const FLUX_MODEL_IDS = [
  'flux1-fill-dev',
  'flux1-clip-l',
  'flux1-t5xxl-fp8',
  'flux1-ae',
  'flux1-object-removal-lora',
];
const FLUX_MODEL_KINDS = ['diffusion_model', 'text_encoder', 'text_encoder', 'vae', 'lora'];
const FLUX_MODEL_SIZES = [23804922408, 246144152, 4893934904, 335304388, 89746016];
const FLUX_MODEL_SHAS = [
  '03e289f530df51d014f48e675a9ffa2141bc003259bf5f25d75b957e920a41ca',
  '660c6f5b1abae9dc498ac2d21e1347d2abdb0cf6c0c0c8576cd796491d9a6cdd',
  '7d330da4816157540d6bb7838bf63a0f02f573fc48ca4d8de34bb0cbfd514f09',
  'afc8e28272cd15db3919bacdb6918ce9c1ed22e96cb12c4d5ed0fba823529e38',
  '9a51336bca7c6cf85a611209c4b01977a55c2add16ec4d0de2d3d7a2e00aa0fd',
];
const FLUX_TOTAL_MODEL_BYTES = 29370051868;
const FLUX_WORKFLOW_TARGET = 'user/default/workflows/moguya/flux1-fill-dev.api.json';
const LLM_FIXTURE_ID = 'fixture-llm';
const COMFY_FIXTURE_ID = 'fixture-comfyui';

const EXPECTED_MODEL_PATHS = [
  'models/diffusion_models/qwen_image_2.1_int8_convrot.safetensors',
  'models/text_encoders/qwen3vl_8b_int8_convrot.safetensors',
  'models/vae/qwen_image_2.1_vae_bf16.safetensors',
  'models/loras/p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors',
  'models/loras/p_q_image_2.1_remove_object_6_steps_v0.1_comfyui_bf16.safetensors',
];
const EXPECTED_MODEL_KINDS = ['diffusion_model', 'text_encoder', 'vae', 'lora', 'lora'];
const EXPECTED_WORKFLOW_TARGET =
  'user/default/workflows/moguya/qwen-image-2.1-remove-object.api.json';
const EXPECTED_PROMPT_SUFFIX =
  'The area to edit is outlined in red. Remove the red outline as well.';
const EXPECTED_PRESERVE_PROMPT = 'Keep everything outside the red outline exactly unchanged.';

let installedFixture;
let genericRoot;
let genericPluginsRoot;

before(async () => {
  // 真实插件列表现有 8 个；共用同一个临时 pluginsRoot / installDir，覆盖八插件列表、installStatus 与运行。
  installedFixture = await createRealPluginsFixture({ seed: true });
  genericRoot = await makeTempDir('moguya-plugin-fixtures-');
  genericPluginsRoot = path.join(genericRoot, 'plugins');
  await writeLlmFixturePlugin({ pluginsRoot: genericPluginsRoot });
  await writeComfyFixturePlugin({ pluginsRoot: genericPluginsRoot });
});

after(async () => {
  await installedFixture?.cleanup();
  await cleanupTempDir(genericRoot);
});

function settingsForInstalled(overrides = {}) {
  return {
    models: [],
    comfyuiConfigs: [],
    localComfyui: {
      enabled: true,
      baseUrl: 'http://127.0.0.1:9',
      installDir: installedFixture.installDir,
    },
    ...overrides,
  };
}

function runQwen(requestOverrides = {}, settings = settingsForInstalled()) {
  return runPlugin({
    pluginsRoot: installedFixture.pluginsRoot,
    getSettings: () => settings,
    request: {
      pluginId: REAL_PLUGIN_ID,
      image: IMAGE,
      provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
      ...requestOverrides,
    },
    log: quietLog,
  });
}

function runSd(requestOverrides = {}, settings = settingsForInstalled()) {
  return runPlugin({
    pluginsRoot: installedFixture.pluginsRoot,
    getSettings: () => settings,
    request: {
      pluginId: SD15_PLUGIN_ID,
      image: IMAGE,
      mask: MASK,
      provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
      ...requestOverrides,
    },
    log: quietLog,
  });
}

function runFixture(id, provider, settings = { models: [], comfyuiConfigs: [] }, requestOverrides = {}) {
  return runPlugin({
    pluginsRoot: genericPluginsRoot,
    getSettings: () => settings,
    request: { pluginId: id, image: IMAGE, provider, ...requestOverrides },
    log: quietLog,
  });
}

async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function writePluginFixture(root, dirName, manifest, entrySource) {
  const dir = path.join(root, dirName);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'plugin.json'),
    typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2),
    'utf8',
  );
  if (typeof entrySource === 'string') {
    await fs.writeFile(path.join(dir, manifest.entry || 'index.mjs'), entrySource, 'utf8');
  }
}

const DEFAULT_ENTRY = 'export async function execute() { return { image: "" }; }\n';

// ---------------------------------------------------------------------------
// 插件发现：八个真实插件（order 1..8）
// ---------------------------------------------------------------------------

test('listPlugins 发现 8 个真实插件并按 order 排序：Qwen 1 / SD 1.5 2 / FLUX 3 / 提示词修图 4 / 扩图 5 / 提示词画图 6 / 真实照片修复 RealRestorer 7 / 抠图 Qwen-Image 8 契约完整', async () => {
  const list = await listPlugins({ pluginsRoot: PLUGINS_ROOT, log: quietLog });
  assert.ok(Array.isArray(list), 'listPlugins 应返回数组');
  assert.equal(list.length, 8, '真实插件现在是 8 个：Qwen、SD 1.5、FLUX、提示词修图、扩图、提示词画图、真实照片修复 RealRestorer、抠图 Qwen-Image');
  assert.deepEqual(
    list.map((p) => p.id),
    REAL_PLUGIN_IDS,
    '应按 manifest.order 排序：Qwen 1、SD 2、FLUX 3、提示词修图 4、扩图 5、提示词画图 6、RealRestorer 7、抠图 8',
  );
  assert.deepEqual(
    list.map((p) => p.order),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.deepEqual(
    list.map((p) => p.name),
    [
      REAL_PLUGIN_NAME,
      SD15_PLUGIN_NAME,
      FLUX_PLUGIN_NAME,
      PROMPT_EDIT_PLUGIN_NAME,
      OUTPAINT_PLUGIN_NAME,
      TEXT_TO_IMAGE_PLUGIN_NAME,
      REALRESTORER_PLUGIN_NAME,
      MATTING_PLUGIN_NAME,
    ],
  );

  // ---------- 物体移除 Qwen-Image（order 1） ----------
  const p = list[0];
  assert.equal(p.id, REAL_PLUGIN_ID);
  assert.equal(p.name, REAL_PLUGIN_NAME);
  assert.equal(p.version, '1.0.0');
  assert.equal(p.order, 1);
  assert.equal(p.capability, 'remove_watermark');
  assert.equal(p.capabilityLabel, '去水印');
  assert.deepEqual(p.tags, ['去水印']);
  assert.match(p.description, /水印/);
  assert.equal(p.enabled, true, '默认应启用');
  assert.deepEqual([...ALLOWED_IMAGE_PROVIDER_KINDS].sort(), ['comfyui', 'llm']);

  // 类型：真实插件为 local-comfyui，provider.kind 仍是 comfyui
  assert.equal(p.type, 'local-comfyui');
  assert.deepEqual(p.providers, ['comfyui']);
  assert.deepEqual(p.compatibleModelCapabilities, []);
  assert.deepEqual(p.maskRequiredFor, [], '遮罩可选');
  assert.equal('supportsWorkflowOverride' in p, false, '新插件不支持覆盖工作流');
  assert.equal('installStatus' in p, false, '未传 getSettings 时不应合并 installStatus');

  // 版本兼容信息由宿主根据 manifest.engines 计算（当前宿主 0.1.x / pluginApi 1）
  assert.deepEqual(p.compatibility, {
    range: '>=0.1.0 <0.3.0',
    supported: true,
    currentAppVersion: APP_VERSION,
    pluginApiVersion: PLUGIN_API_VERSION,
    pluginApiSupported: true,
  });

  // UI 元数据：publicManifest 始终输出 hideAdvancedParams / hideCheckpoint
  assert.deepEqual(p.ui, {
    imageLayerTool: true,
    projectEntry: true,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: false,
    outpaint: false,
  });
  assert.ok(p.adjustPanel?.canvas?.title);
  assert.ok(p.adjustPanel?.sidebar?.title);
  assert.deepEqual(p.adjustPanel.canvas.controls, ['brushSize', 'clearMask', 'run', 'apply', 'exit']);
  assert.deepEqual(p.adjustPanel.sidebar.controls, ['prompt', 'preserveSize']);

  // 默认值：6 步 Qwen 配置；不再有 negativePrompt
  assert.match(p.defaults.prompt, /Remove the watermark/);
  assert.equal(p.defaults.preserveSize, true);
  assert.equal(p.defaults.brushSize, 56);
  assert.equal(p.defaults.steps, 6);
  assert.equal(p.defaults.cfg, 1);
  assert.equal(p.defaults.denoise, 1);
  assert.equal(p.defaults.negativePrompt, undefined);

  // 来源与许可
  assert.equal(p.source.modelRepo, 'https://huggingface.co/PrunaAI/P-Q-Image-2.1-Remove-Object');
  assert.equal(p.source.comfyRepo, 'https://huggingface.co/PrunaAI/P-Q-Image-2.1-Remove-Object-Comfy');
  assert.equal(p.source.distillRepo, 'https://huggingface.co/PrunaAI/P-Q-Image-2.1-Comfy');
  assert.equal(p.source.baseRepo, 'https://huggingface.co/Comfy-Org/Qwen-Image-2.1');
  assert.match(p.source.license, /Qwen/);

  // maskOutline 契约
  assert.deepEqual(p.maskOutline, {
    color: [255, 0, 0],
    gap: 2,
    width: 3,
    widthLarge: 4,
    largeShortSide: 900,
    preservePrompt: EXPECTED_PRESERVE_PROMPT,
    promptSuffix: EXPECTED_PROMPT_SUFFIX,
  });

  // --- 工作流模板：17 节点 API 格式，仅 4 个占位符，无 mask/checkpoint ---
  assert.equal(typeof p.workflowTemplate, 'string');
  const wf = JSON.parse(p.workflowTemplate);
  const expectedClasses = {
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
  assert.equal(Object.keys(wf).length, 17);
  for (const [id, cls] of Object.entries(expectedClasses)) {
    assert.equal(wf[id].class_type, cls, `节点 ${id} class_type`);
  }
  assert.equal(wf['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors');
  assert.equal(wf['2'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors');
  assert.equal(wf['3'].inputs.vae_name, 'qwen_image_2.1_vae_bf16.safetensors');
  assert.equal(wf['4'].inputs.lora_name, 'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors');
  assert.equal(wf['5'].inputs.lora_name, 'p_q_image_2.1_remove_object_6_steps_v0.1_comfyui_bf16.safetensors');
  assert.equal(wf['7'].inputs.image, '{{image_name}}');
  assert.equal(wf['9'].inputs.prompt, '{{prompt}}');
  assert.equal(wf['9'].inputs.negative_prompt, '{{negative_prompt}}');
  assert.equal(wf['11'].inputs.noise_seed, '{{seed}}');
  assert.equal(wf['17'].inputs.filename_prefix, 'moguya_qwen_remove_object');
  const placeholders = [
    ...new Set((p.workflowTemplate.match(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g) || []).map((s) => s.trim())),
  ].sort();
  assert.deepEqual(placeholders, ['{{image_name}}', '{{negative_prompt}}', '{{prompt}}', '{{seed}}']);
  assert.equal(p.workflowTemplate.includes('{{mask_name}}'), false);
  assert.equal(p.workflowTemplate.includes('{{checkpoint}}'), false);
  assert.equal(p.workflowTemplate.includes('CheckpointLoader'), false);

  // --- 安装计划：5 个模型 + 工作流 ---
  assert.equal(p.install.kind, 'local-comfyui');
  assert.equal(p.install.models.length, 5);
  assert.deepEqual(
    p.install.models.map((m) => m.path),
    EXPECTED_MODEL_PATHS,
  );
  assert.deepEqual(
    p.install.models.map((m) => m.kind),
    EXPECTED_MODEL_KINDS,
  );
  for (const model of p.install.models) {
    assert.equal(model.required, true);
    assert.equal(model.location, model.path);
    assert.match(model.name, /Qwen|Pruna|LoRA|VAE/i);
    assert.match(model.url, /^https:\/\/huggingface\.co\//);
    assert.match(model.sha256, /^[0-9a-f]{64}$/);
    assert.ok(model.sizeBytes > 10 * 1024 * 1024);
    assert.equal(typeof model.id, 'string');
  }
  const totalModelBytes = p.install.models.reduce((sum, m) => sum + m.sizeBytes, 0);
  assert.equal(totalModelBytes, 17795001104, '5 个模型大小之和应锁定为真实安装体积');
  assert.equal(p.install.workflow.id, 'qwen-remove-object-api-workflow');
  assert.equal(p.install.workflow.source, 'workflows/qwen-image-2.1-remove-object.api.json');
  assert.equal(p.install.workflow.target, EXPECTED_WORKFLOW_TARGET);
  assert.ok(Array.isArray(p.install.methods) && p.install.methods.length === 2);
  assert.deepEqual(
    p.install.methods.map((m) => m.where),
    ['local-comfyui', 'comfyui'],
  );
  assert.ok(p.install.methods.every((m) => Array.isArray(m.steps) && m.steps.length > 0));
  assert.ok(Array.isArray(p.install.notes) && p.install.notes.length >= 4);
  assert.ok(p.install.notes.some((n) => n.includes('MOGUYA_HF_ENDPOINT')));

  // 不向渲染层泄漏内部绝对路径/入口
  assert.equal('dir' in p, false);
  assert.equal('entryPath' in p, false);

  // ---------- 局部重绘 SD 1.5（order 2） ----------
  const s = list[1];
  assert.equal(s.id, SD15_PLUGIN_ID);
  assert.equal(s.name, SD15_PLUGIN_NAME);
  assert.equal(s.version, '1.0.0');
  assert.equal(s.order, 2);
  assert.equal(s.capability, 'remove_watermark');
  assert.equal(s.capabilityLabel, '去水印');
  assert.deepEqual(s.tags, ['去水印', '轻量']);
  assert.match(s.description, /SD 1\.5 Inpainting/);
  assert.match(s.description, /局部重绘/);
  assert.equal(s.enabled, true, '默认应启用');
  assert.equal(s.type, 'local-comfyui');
  assert.deepEqual(s.providers, ['comfyui']);
  assert.deepEqual(s.compatibleModelCapabilities, []);
  assert.deepEqual(s.maskRequiredFor, ['comfyui'], 'SD 1.5 必须提供遮罩');
  assert.equal(
    s.supportsWorkflowOverride,
    true,
    'SD 1.5 manifest 声明 supportsWorkflowOverride:true，publicManifest 应透传',
  );
  assert.equal('installStatus' in s, false, '未传 getSettings 时不应合并 installStatus');
  assert.equal('maskOutline' in s, false, 'SD 1.5 不做红轮廓预处理，直接把遮罩上传给 ComfyUI');
  assert.deepEqual(s.compatibility, {
    range: '>=0.1.0 <0.3.0',
    supported: true,
    currentAppVersion: APP_VERSION,
    pluginApiVersion: PLUGIN_API_VERSION,
    pluginApiSupported: true,
  });

  // UI：hideCheckpoint=true，hideAdvancedParams=false（manifest 未声明 hideAdvancedParams）
  assert.deepEqual(s.ui, {
    imageLayerTool: true,
    projectEntry: true,
    hideAdvancedParams: false,
    hideCheckpoint: true,
    generation: false,
    outpaint: false,
  });
  assert.ok(s.adjustPanel?.canvas?.title);
  assert.ok(s.adjustPanel?.sidebar?.title);
  assert.deepEqual(s.adjustPanel.canvas.controls, ['brushSize', 'clearMask', 'run', 'apply', 'exit']);
  assert.deepEqual(s.adjustPanel.sidebar.controls, [
    'prompt',
    'negativePrompt',
    'steps',
    'cfg',
    'denoise',
    'preserveSize',
  ]);

  // 默认值：20 步 / CFG 7.5 / denoise 1（manifest 默认值，不再落到 provider 的 24 / 7）
  assert.equal(s.defaults.prompt, SD15_DEFAULT_PROMPT);
  assert.equal(s.defaults.negativePrompt, SD15_DEFAULT_NEGATIVE);
  assert.equal(s.defaults.preserveSize, true);
  assert.equal(s.defaults.brushSize, 48);
  assert.equal(s.defaults.steps, 20);
  assert.equal(s.defaults.cfg, 7.5);
  assert.equal(s.defaults.denoise, 1);

  // 来源与许可
  assert.equal(
    s.source.modelRepo,
    'https://huggingface.co/runwayml/stable-diffusion-inpainting',
  );
  assert.match(s.source.license, /CreativeML OpenRAIL-M/);

  // --- 工作流模板：9 节点 API 格式，CheckpointLoaderSimple 写死 ckpt_name，无 {{checkpoint}} ---
  assert.equal(typeof s.workflowTemplate, 'string');
  const swf = JSON.parse(s.workflowTemplate);
  const expectedSdClasses = {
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
  assert.equal(Object.keys(swf).length, 9, 'SD 1.5 工作流应为 9 个节点');
  for (const [id, cls] of Object.entries(expectedSdClasses)) {
    assert.equal(swf[id].class_type, cls, `SD 节点 ${id} class_type`);
  }
  assert.equal(swf['1'].inputs.ckpt_name, SD15_CHECKPOINT_FILE);
  assert.equal(swf['2'].inputs.image, '{{image_name}}');
  assert.equal(swf['3'].inputs.image, '{{mask_name}}');
  assert.equal(swf['3'].inputs.channel, 'red');
  assert.equal(swf['4'].inputs.grow_mask_by, 6);
  assert.deepEqual(swf['4'].inputs.pixels, ['2', 0]);
  assert.deepEqual(swf['4'].inputs.vae, ['1', 2]);
  assert.deepEqual(swf['4'].inputs.mask, ['3', 0]);
  assert.equal(swf['5'].inputs.text, '{{prompt}}');
  assert.equal(swf['6'].inputs.text, '{{negative_prompt}}');
  assert.deepEqual(swf['5'].inputs.clip, ['1', 1]);
  assert.deepEqual(swf['6'].inputs.clip, ['1', 1]);
  assert.equal(swf['7'].inputs.seed, '{{seed}}');
  assert.equal(swf['7'].inputs.steps, '{{steps}}');
  assert.equal(swf['7'].inputs.cfg, '{{cfg}}');
  assert.equal(swf['7'].inputs.denoise, '{{denoise}}');
  assert.equal(swf['7'].inputs.sampler_name, 'dpmpp_2m');
  assert.equal(swf['7'].inputs.scheduler, 'karras');
  assert.deepEqual(swf['7'].inputs.model, ['1', 0]);
  assert.deepEqual(swf['7'].inputs.positive, ['5', 0]);
  assert.deepEqual(swf['7'].inputs.negative, ['6', 0]);
  assert.deepEqual(swf['7'].inputs.latent_image, ['4', 0]);
  assert.deepEqual(swf['8'].inputs.samples, ['7', 0]);
  assert.deepEqual(swf['8'].inputs.vae, ['1', 2]);
  assert.deepEqual(swf['9'].inputs.images, ['8', 0]);
  assert.equal(swf['9'].inputs.filename_prefix, 'moguya_sd15_inpaint');

  const sdPlaceholders = [
    ...new Set((s.workflowTemplate.match(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g) || []).map((x) => x.trim())),
  ].sort();
  assert.deepEqual(sdPlaceholders, [
    '{{cfg}}',
    '{{denoise}}',
    '{{image_name}}',
    '{{mask_name}}',
    '{{negative_prompt}}',
    '{{prompt}}',
    '{{seed}}',
    '{{steps}}',
  ]);
  assert.equal(s.workflowTemplate.includes('{{checkpoint}}'), false, '固定 checkpoint 工作流不应含 {{checkpoint}}');
  assert.equal(swf['1'].inputs.ckpt_name.includes('{{'), false, 'ckpt_name 必须写死为 sd-v1-5-inpainting.ckpt');

  // --- 安装计划：仅 1 个 Checkpoint 模型 + 1 个工作流（约 3.97 GiB） ---
  assert.equal(s.install.kind, 'local-comfyui');
  assert.equal(s.install.models.length, 1);
  const sdModel = s.install.models[0];
  assert.equal(sdModel.id, 'sd15-inpainting-checkpoint');
  assert.equal(sdModel.path, 'models/checkpoints/sd-v1-5-inpainting.ckpt');
  assert.equal(sdModel.location, 'models/checkpoints/sd-v1-5-inpainting.ckpt');
  assert.equal(sdModel.kind, 'checkpoint');
  assert.equal(sdModel.required, true);
  assert.equal(sdModel.sizeBytes, 4265437280);
  assert.equal(
    sdModel.sha256,
    'c6bbc15e3224e6973459ba78de4998b80b50112b0ae5b5c67113d56b4e366b19',
  );
  assert.equal(
    sdModel.url,
    'https://huggingface.co/runwayml/stable-diffusion-inpainting/resolve/main/sd-v1-5-inpainting.ckpt',
  );
  assert.equal(sdModel.name, 'Stable Diffusion 1.5 Inpainting 模型（sd-v1-5-inpainting.ckpt）');
  const sdTotalModelBytes = s.install.models.reduce((sum, m) => sum + m.sizeBytes, 0);
  assert.equal(sdTotalModelBytes, 4265437280, '1 个 checkpoint 模型大小应锁定为真实安装体积');
  assert.ok(Math.abs(sdTotalModelBytes / 1024 ** 3 - 3.97) < 0.01, '总大小约 3.97 GiB');
  assert.equal(s.install.workflow.id, 'sd15-inpainting-api-workflow');
  assert.equal(s.install.workflow.source, 'workflows/sd15-inpainting.api.json');
  assert.equal(
    s.install.workflow.target,
    'user/default/workflows/moguya/sd15-inpainting.api.json',
  );
  assert.equal(s.install.methods.length, 2);
  assert.deepEqual(
    s.install.methods.map((m) => m.where),
    ['local-comfyui', 'comfyui'],
  );
  assert.ok(s.install.methods.every((m) => Array.isArray(m.steps) && m.steps.length > 0));
  assert.equal(s.install.notes.length, 6);

  // 不向渲染层泄漏内部绝对路径/入口
  assert.equal('dir' in s, false);
  assert.equal('entryPath' in s, false);

  // ---------- 局部重绘 FLUX.1（order 3） ----------
  const f = list[2];
  assert.equal(f.id, FLUX_PLUGIN_ID);
  assert.equal(f.name, FLUX_PLUGIN_NAME);
  assert.equal(f.version, '1.0.0');
  assert.equal(f.order, 3);
  assert.equal(f.capability, 'remove_watermark');
  assert.equal(f.capabilityLabel, '去水印');
  // public tags = capabilityLabel + manifest.tags 合并去重，保持声明顺序
  assert.deepEqual(f.tags, ['去水印', '局部重绘', '擦除']);
  assert.match(f.description, /FLUX\.1 Fill Dev/);
  assert.match(f.description, /局部重绘/);
  assert.equal(f.enabled, true, '默认应启用');
  assert.equal(f.type, 'local-comfyui');
  assert.deepEqual(f.providers, ['comfyui']);
  assert.deepEqual(f.compatibleModelCapabilities, []);
  assert.deepEqual(f.maskRequiredFor, ['comfyui'], 'FLUX Fill 必须提供遮罩');
  assert.equal('supportsWorkflowOverride' in f, false, 'FLUX 不支持覆盖工作流');
  assert.equal('maskOutline' in f, false, 'FLUX 不画红轮廓，直接上传 image + mask');
  assert.equal('installStatus' in f, false, '未传 getSettings 时不应合并 installStatus');
  assert.deepEqual(f.compatibility, {
    range: '>=0.1.0 <0.3.0',
    supported: true,
    currentAppVersion: APP_VERSION,
    pluginApiVersion: PLUGIN_API_VERSION,
    pluginApiSupported: true,
  });

  // UI：隐藏全部高级参数（hideAdvancedParams=true），无 hideCheckpoint（保持 false）
  assert.deepEqual(f.ui, {
    imageLayerTool: true,
    projectEntry: true,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: false,
    outpaint: false,
  });
  assert.ok(f.adjustPanel?.canvas?.title);
  assert.ok(f.adjustPanel?.sidebar?.title);
  assert.deepEqual(f.adjustPanel.canvas.controls, ['brushSize', 'clearMask', 'run', 'apply', 'exit']);
  assert.deepEqual(f.adjustPanel.sidebar.controls, ['prompt', 'preserveSize']);

  // 默认值：20 步 / CFG 1 / denoise 1；guidance 30 / loraStrength 1 写在模板里，不在 public defaults 中
  assert.equal(f.defaults.prompt, FLUX_DEFAULT_PROMPT);
  assert.equal(f.defaults.preserveSize, true);
  assert.equal(f.defaults.brushSize, 56);
  assert.equal(f.defaults.steps, 20);
  assert.equal(f.defaults.cfg, 1);
  assert.equal(f.defaults.denoise, 1);
  assert.equal(f.defaults.negativePrompt, undefined, 'FLUX 无负向提示词');
  assert.equal('guidance' in f.defaults, false, 'guidance 固定在工作流中，不暴露为 UI 默认值');
  assert.equal('loraStrength' in f.defaults, false, 'loraStrength 固定在工作流中，不暴露为 UI 默认值');

  // 来源与许可
  assert.equal(f.source.modelRepo, 'https://huggingface.co/black-forest-labs/FLUX.1-Fill-dev');
  assert.equal(f.source.loraRepo, 'https://huggingface.co/lrzjason/ObjectRemovalFluxFill');
  assert.match(f.source.license, /FLUX\.1 \[dev\] Non-Commercial License/);

  // --- 工作流模板：14 节点 FLUX.1 Fill Dev API 格式，guidance 30 / LoRA 1 / DifferentialDiffusion / noise_mask 固定 ---
  assert.equal(typeof f.workflowTemplate, 'string');
  const fwf = JSON.parse(f.workflowTemplate);
  const expectedFluxClasses = {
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
  assert.equal(Object.keys(fwf).length, 14, 'FLUX 工作流应为 14 个节点');
  for (const [id, cls] of Object.entries(expectedFluxClasses)) {
    assert.equal(fwf[id].class_type, cls, `FLUX 节点 ${id} class_type`);
  }
  // 模型链：UNETLoader → LoraLoaderModelOnly(1.0) → DifferentialDiffusion(1.0) → KSampler
  assert.equal(fwf['1'].inputs.unet_name, 'flux1-fill-dev.safetensors');
  assert.equal(fwf['1'].inputs.weight_dtype, 'default');
  assert.equal(fwf['10'].inputs.lora_name, 'removal_timestep_alpha-2-1740.safetensors');
  assert.equal(fwf['10'].inputs.strength_model, 1);
  assert.deepEqual(fwf['10'].inputs.model, ['1', 0]);
  assert.deepEqual(fwf['11'].inputs.model, ['10', 0]);
  assert.equal(fwf['11'].inputs.strength, 1);
  // 文本编码：DualCLIPLoader(clip_l + t5xxl_fp8_e4m3fn, flux) → CLIPTextEncode → FluxGuidance(30) / ConditioningZeroOut
  assert.equal(fwf['2'].inputs.clip_name1, 'clip_l.safetensors');
  assert.equal(fwf['2'].inputs.clip_name2, 't5xxl_fp8_e4m3fn.safetensors');
  assert.equal(fwf['2'].inputs.type, 'flux');
  assert.equal(fwf['3'].inputs.vae_name, 'ae.safetensors');
  assert.equal(fwf['6'].inputs.text, '{{prompt}}');
  assert.deepEqual(fwf['6'].inputs.clip, ['2', 0]);
  assert.equal(fwf['7'].inputs.guidance, 30);
  assert.deepEqual(fwf['7'].inputs.conditioning, ['6', 0]);
  assert.deepEqual(fwf['8'].inputs.conditioning, ['6', 0]);
  // 图像 + 遮罩：LoadImage / LoadImageMask(red) → InpaintModelConditioning(noise_mask=true)
  assert.equal(fwf['4'].inputs.image, '{{image_name}}');
  assert.equal(fwf['5'].inputs.image, '{{mask_name}}');
  assert.equal(fwf['5'].inputs.channel, 'red');
  assert.deepEqual(fwf['9'].inputs.positive, ['7', 0]);
  assert.deepEqual(fwf['9'].inputs.negative, ['8', 0]);
  assert.deepEqual(fwf['9'].inputs.vae, ['3', 0]);
  assert.deepEqual(fwf['9'].inputs.pixels, ['4', 0]);
  assert.deepEqual(fwf['9'].inputs.mask, ['5', 0]);
  assert.equal(fwf['9'].inputs.noise_mask, true);
  // KSampler：seed/steps/cfg/denoise 占位符，euler + normal 固定
  assert.deepEqual(fwf['12'].inputs.model, ['11', 0]);
  assert.equal(fwf['12'].inputs.seed, '{{seed}}');
  assert.equal(fwf['12'].inputs.steps, '{{steps}}');
  assert.equal(fwf['12'].inputs.cfg, '{{cfg}}');
  assert.equal(fwf['12'].inputs.denoise, '{{denoise}}');
  assert.equal(fwf['12'].inputs.sampler_name, 'euler');
  assert.equal(fwf['12'].inputs.scheduler, 'normal');
  assert.deepEqual(fwf['12'].inputs.positive, ['9', 0]);
  assert.deepEqual(fwf['12'].inputs.negative, ['9', 1]);
  assert.deepEqual(fwf['12'].inputs.latent_image, ['9', 2]);
  assert.deepEqual(fwf['13'].inputs.samples, ['12', 0]);
  assert.deepEqual(fwf['13'].inputs.vae, ['3', 0]);
  assert.deepEqual(fwf['14'].inputs.images, ['13', 0]);
  assert.equal(fwf['14'].inputs.filename_prefix, 'moguya_flux_fill');

  const fluxPlaceholders = [
    ...new Set((f.workflowTemplate.match(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g) || []).map((x) => x.trim())),
  ].sort();
  assert.deepEqual(fluxPlaceholders, [
    '{{cfg}}',
    '{{denoise}}',
    '{{image_name}}',
    '{{mask_name}}',
    '{{prompt}}',
    '{{seed}}',
    '{{steps}}',
  ]);
  assert.equal(f.workflowTemplate.includes('{{checkpoint}}'), false, 'FLUX 工作流不含 checkpoint 占位符');
  assert.equal(f.workflowTemplate.includes('CheckpointLoader'), false, 'FLUX 工作流不使用 CheckpointLoader');

  // --- 安装计划：5 个模型/LoRA + 1 个工作流（约 27.3 GiB） ---
  assert.equal(f.install.kind, 'local-comfyui');
  assert.equal(f.install.models.length, 5);
  assert.deepEqual(
    f.install.models.map((m) => m.path),
    FLUX_MODEL_PATHS,
  );
  assert.deepEqual(
    f.install.models.map((m) => m.id),
    FLUX_MODEL_IDS,
  );
  assert.deepEqual(
    f.install.models.map((m) => m.kind),
    FLUX_MODEL_KINDS,
  );
  assert.deepEqual(
    f.install.models.map((m) => m.sizeBytes),
    FLUX_MODEL_SIZES,
  );
  assert.deepEqual(
    f.install.models.map((m) => m.sha256),
    FLUX_MODEL_SHAS,
  );
  for (const model of f.install.models) {
    assert.equal(model.required, true);
    assert.equal(model.location, model.path);
    assert.match(model.url, /^https:\/\/huggingface\.co\//);
    assert.ok(model.name.length > 0);
  }
  assert.equal(
    f.install.models.reduce((sum, m) => sum + m.sizeBytes, 0),
    FLUX_TOTAL_MODEL_BYTES,
    '5 个模型/LoRA 大小之和应锁定为 29,370,051,868 字节（约 27.3 GiB）',
  );
  assert.ok(Math.abs(FLUX_TOTAL_MODEL_BYTES / 1024 ** 3 - 27.31) < 0.05, '模型总大小约 27.3 GiB');
  assert.equal(f.install.workflow.id, 'flux1-fill-dev-api-workflow');
  assert.equal(f.install.workflow.source, 'workflows/flux1-fill-dev.api.json');
  assert.equal(f.install.workflow.target, FLUX_WORKFLOW_TARGET);
  assert.equal(f.install.methods.length, 2);
  assert.deepEqual(
    f.install.methods.map((m) => m.where),
    ['local-comfyui', 'comfyui'],
  );
  assert.ok(f.install.methods.every((m) => Array.isArray(m.steps) && m.steps.length > 0));
  assert.equal(f.install.notes.length, 8);
  assert.ok(f.install.notes.some((n) => n.includes('MOGUYA_HF_ENDPOINT')));

  // 不向渲染层泄漏内部绝对路径/入口
  assert.equal('dir' in f, false);
  assert.equal('entryPath' in f, false);

  // ---------- 提示词修图 Qwen-Image（order 4，16 节点，无遮罩） ----------
  const pe = list[3];
  assert.equal(pe.id, PROMPT_EDIT_PLUGIN_ID);
  assert.equal(pe.name, PROMPT_EDIT_PLUGIN_NAME);
  assert.equal(pe.version, '1.0.0');
  assert.equal(pe.order, 4);
  assert.equal(pe.capability, 'image_edit');
  assert.equal(pe.capabilityLabel, '提示词修图');
  assert.deepEqual(pe.tags, ['提示词修图', '图像编辑', 'Qwen-Image 2.1']);
  assert.match(pe.description, /提示词修图/);
  assert.equal(pe.enabled, true);
  assert.equal(pe.type, 'local-comfyui');
  assert.deepEqual(pe.providers, ['comfyui']);
  assert.deepEqual(pe.compatibleModelCapabilities, []);
  assert.deepEqual(pe.maskRequiredFor, [], '提示词修图不需要遮罩');
  assert.equal('maskOutline' in pe, false);
  assert.equal('supportsWorkflowOverride' in pe, false);
  assert.equal('installStatus' in pe, false);
  assert.deepEqual(pe.compatibility, {
    range: '>=0.1.0 <0.3.0',
    supported: true,
    currentAppVersion: APP_VERSION,
    pluginApiVersion: PLUGIN_API_VERSION,
    pluginApiSupported: true,
  });
  assert.deepEqual(pe.ui, {
    imageLayerTool: true,
    projectEntry: true,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: false,
    outpaint: false,
  });
  assert.ok(pe.adjustPanel?.canvas?.title);
  assert.ok(pe.adjustPanel?.sidebar?.title);
  assert.deepEqual(pe.adjustPanel.canvas.controls, ['run', 'apply', 'exit']);
  assert.deepEqual(pe.adjustPanel.sidebar.controls, ['prompt', 'preserveSize']);
  assert.equal(pe.defaults.prompt, PROMPT_EDIT_DEFAULT_PROMPT);
  assert.equal(pe.defaults.preserveSize, true);
  assert.equal(pe.defaults.brushSize, 56);
  assert.equal(pe.defaults.steps, 6);
  assert.equal(pe.defaults.cfg, 1);
  assert.equal(pe.defaults.denoise, 1);
  assert.equal(pe.defaults.negativePrompt, undefined);
  assert.equal(pe.source.modelRepo, 'https://huggingface.co/Qwen/Qwen-Image-2.1');
  assert.equal(pe.source.distillRepo, 'https://huggingface.co/PrunaAI/P-Q-Image-2.1-Comfy');
  assert.match(pe.source.license, /Qwen/);

  const pewf = JSON.parse(pe.workflowTemplate);
  const expectedPromptEditClasses = {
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
  assert.equal(Object.keys(pewf).length, 16, '提示词修图工作流应为 16 个节点');
  for (const [id, cls] of Object.entries(expectedPromptEditClasses)) {
    assert.equal(pewf[id].class_type, cls, `提示词修图节点 ${id} class_type`);
  }
  // 模型链：UNET → 6 步蒸馏 LoRA(1.0) → QwenImage21Cache → CFGGuider(1)
  assert.equal(pewf['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors');
  assert.equal(pewf['2'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors');
  assert.equal(pewf['2'].inputs.type, 'qwen_image');
  assert.equal(pewf['3'].inputs.vae_name, 'qwen_image_2.1_vae_bf16.safetensors');
  assert.equal(
    pewf['4'].inputs.lora_name,
    'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors',
  );
  assert.equal(pewf['4'].inputs.strength_model, 1);
  assert.deepEqual(pewf['4'].inputs.model, ['1', 0]);
  assert.deepEqual(pewf['5'].inputs.model, ['4', 0]);
  assert.deepEqual(pewf['9'].inputs.model, ['5', 0]);
  assert.equal(pewf['9'].inputs.cfg, 1);
  // 图像指令编辑：LoadImage → GetImageSize / TextEncodeQwenImage21(image_1) → 6 步采样 → 按原尺寸回写
  assert.equal(pewf['6'].inputs.image, '{{image_name}}');
  assert.deepEqual(pewf['7'].inputs.image, ['6', 0]);
  assert.equal(pewf['8'].inputs.prompt, '{{prompt}}');
  assert.equal(pewf['8'].inputs.negative_prompt, '{{negative_prompt}}');
  assert.deepEqual(pewf['8'].inputs.vae, ['3', 0]);
  assert.equal(pewf['8'].inputs.resolution, 0);
  assert.deepEqual(pewf['8'].inputs['images.image_1'], ['6', 0]);
  assert.deepEqual(pewf['9'].inputs.positive, ['8', 0]);
  assert.deepEqual(pewf['9'].inputs.negative, ['8', 1]);
  assert.equal(pewf['10'].inputs.noise_seed, '{{seed}}');
  assert.equal(pewf['11'].inputs.sampler_name, 'euler');
  assert.equal(
    pewf['12'].inputs.sigmas,
    '1.0, 0.961054, 0.918949, 0.769302, 0.545554, 0.222292, 0',
  );
  assert.deepEqual(pewf['13'].inputs.noise, ['10', 0]);
  assert.deepEqual(pewf['13'].inputs.guider, ['9', 0]);
  assert.deepEqual(pewf['13'].inputs.sampler, ['11', 0]);
  assert.deepEqual(pewf['13'].inputs.sigmas, ['12', 0]);
  assert.deepEqual(pewf['13'].inputs.latent_image, ['8', 2]);
  assert.deepEqual(pewf['14'].inputs.samples, ['13', 0]);
  assert.deepEqual(pewf['14'].inputs.vae, ['3', 0]);
  assert.deepEqual(pewf['15'].inputs.image, ['14', 0]);
  assert.equal(pewf['15'].inputs.upscale_method, 'lanczos');
  assert.deepEqual(pewf['15'].inputs.width, ['7', 0]);
  assert.deepEqual(pewf['15'].inputs.height, ['7', 1]);
  assert.equal(pewf['15'].inputs.crop, 'disabled');
  assert.deepEqual(pewf['16'].inputs.images, ['15', 0]);
  assert.equal(pewf['16'].inputs.filename_prefix, 'moguya_qwen_prompt_edit');
  const pePlaceholders = [
    ...new Set((pe.workflowTemplate.match(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g) || []).map((x) => x.trim())),
  ].sort();
  assert.deepEqual(pePlaceholders, ['{{image_name}}', '{{negative_prompt}}', '{{prompt}}', '{{seed}}']);
  assert.equal(pe.workflowTemplate.includes('{{mask_name}}'), false, '提示词修图不上传/不使用遮罩');
  assert.equal(pe.workflowTemplate.includes('{{checkpoint}}'), false);
  assert.equal(pe.workflowTemplate.includes('CheckpointLoader'), false);

  // 安装计划：4 个共享模型（与 Qwen 物体移除前 4 项完全一致）+ 1 个工作流 = 5 项
  assert.equal(pe.install.kind, 'local-comfyui');
  assert.equal(pe.install.models.length, 4);
  assert.deepEqual(
    pe.install.models.map(sharedModelIdentity),
    p.install.models.slice(0, 4).map(sharedModelIdentity),
    '4 个模型应与 Qwen 物体移除共享（id/path/kind/size/sha/url 一致）',
  );
  assert.equal(pe.install.models.reduce((sum, m) => sum + m.sizeBytes, 0), SHARED_QWEN_MODEL_BYTES);
  assert.equal(pe.install.workflow.id, 'qwen-image-2.1-prompt-edit-api');
  assert.equal(pe.install.workflow.source, 'workflows/qwen-image-2.1-prompt-edit.api.json');
  assert.equal(
    pe.install.workflow.target,
    'user/default/workflows/moguya/qwen-image-2.1-prompt-edit.api.json',
  );
  assert.equal(pe.install.methods.length, 2);
  assert.deepEqual(pe.install.methods.map((m) => m.where), ['local-comfyui', 'comfyui']);
  assert.equal(pe.install.notes.length, 6);
  assert.equal('dir' in pe, false);
  assert.equal('entryPath' in pe, false);

  // ---------- 扩图 Qwen-Image（order 5，17 节点，双 LoRA，无遮罩） ----------
  const op = list[4];
  assert.equal(op.id, OUTPAINT_PLUGIN_ID);
  assert.equal(op.name, OUTPAINT_PLUGIN_NAME);
  assert.equal(op.version, '1.0.0');
  assert.equal(op.order, 5);
  assert.equal(op.capability, 'image_outpaint');
  assert.equal(op.capabilityLabel, '扩图');
  assert.deepEqual(op.tags, ['扩图', '外扩', 'Qwen-Image 2.1']);
  assert.match(op.description, /扩图/);
  assert.equal(op.enabled, true);
  assert.equal(op.type, 'local-comfyui');
  assert.deepEqual(op.providers, ['comfyui']);
  assert.deepEqual(op.compatibleModelCapabilities, []);
  assert.deepEqual(op.maskRequiredFor, [], '扩图不需要遮罩（灰底画布由面板合成到输入图里）');
  assert.equal('maskOutline' in op, false);
  assert.equal('supportsWorkflowOverride' in op, false);
  assert.equal('installStatus' in op, false);
  assert.deepEqual(op.compatibility, {
    range: '>=0.1.0 <0.3.0',
    supported: true,
    currentAppVersion: APP_VERSION,
    pluginApiVersion: PLUGIN_API_VERSION,
    pluginApiSupported: true,
  });
  assert.deepEqual(op.ui, {
    imageLayerTool: true,
    projectEntry: false,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: false,
    outpaint: true,
  });
  assert.ok(op.adjustPanel?.canvas?.title);
  assert.ok(op.adjustPanel?.sidebar?.title, '扩图面板侧栏（可选场景描述/画布宽高）');
  assert.equal(op.adjustPanel.sidebar.controls, undefined, '扩图面板由专用 UI 渲染，不声明通用控件列表');
  assert.equal(op.defaults.prompt, '', '扩图默认场景描述为空（固定指令由插件补齐）');
  assert.equal(op.defaults.preserveSize, true);
  assert.equal(op.defaults.steps, 6);
  assert.equal(op.defaults.cfg, 1);
  assert.equal(op.defaults.denoise, 1);
  assert.equal(op.defaults.brushSize, undefined);
  assert.equal(op.source.modelRepo, 'https://huggingface.co/PrunaAI/P-Q-Image-2.1-Outpaint');
  assert.equal(
    op.source.comfyRepo,
    'https://huggingface.co/PrunaAI/P-Q-Image-2.1-Outpaint-Comfy',
  );
  assert.equal(op.source.baseRepo, 'https://huggingface.co/Qwen/Qwen-Image-2.1');
  assert.match(op.source.license, /Qwen/);

  const opwf = JSON.parse(op.workflowTemplate);
  const expectedOutpaintClasses = {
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
  assert.equal(Object.keys(opwf).length, 17, '扩图工作流应为 17 个节点');
  for (const [id, cls] of Object.entries(expectedOutpaintClasses)) {
    assert.equal(opwf[id].class_type, cls, `扩图节点 ${id} class_type`);
  }
  // 模型链：UNET → 蒸馏 LoRA(1.0) → Outpaint 6 步 LoRA(1.0) → QwenImage21Cache → CFGGuider(1)
  assert.equal(opwf['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors');
  assert.equal(opwf['2'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors');
  assert.equal(opwf['2'].inputs.type, 'qwen_image');
  assert.equal(opwf['3'].inputs.vae_name, 'qwen_image_2.1_vae_bf16.safetensors');
  assert.equal(
    opwf['4'].inputs.lora_name,
    'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors',
  );
  assert.equal(opwf['4'].inputs.strength_model, 1);
  assert.deepEqual(opwf['4'].inputs.model, ['1', 0]);
  assert.equal(opwf['5'].inputs.lora_name, OUTPAINT_LORA_FILE);
  assert.equal(opwf['5'].inputs.strength_model, 1);
  assert.deepEqual(opwf['5'].inputs.model, ['4', 0]);
  assert.deepEqual(opwf['6'].inputs.model, ['5', 0]);
  assert.deepEqual(opwf['10'].inputs.model, ['6', 0]);
  assert.equal(opwf['10'].inputs.cfg, 1);
  // 灰底画布作为 image_1；TextEncodeQwenImage21(resolution=0) → 6 步采样 → 按输入画布尺寸回写
  assert.equal(opwf['7'].inputs.image, '{{image_name}}');
  assert.deepEqual(opwf['8'].inputs.image, ['7', 0]);
  assert.equal(opwf['9'].inputs.prompt, '{{prompt}}');
  assert.equal(opwf['9'].inputs.negative_prompt, '{{negative_prompt}}');
  assert.deepEqual(opwf['9'].inputs.vae, ['3', 0]);
  assert.equal(opwf['9'].inputs.resolution, 0);
  assert.deepEqual(opwf['9'].inputs['images.image_1'], ['7', 0]);
  assert.deepEqual(opwf['10'].inputs.positive, ['9', 0]);
  assert.deepEqual(opwf['10'].inputs.negative, ['9', 1]);
  assert.equal(opwf['11'].inputs.noise_seed, '{{seed}}');
  assert.equal(opwf['12'].inputs.sampler_name, 'euler');
  assert.equal(
    opwf['13'].inputs.sigmas,
    '1.0, 0.961054, 0.918949, 0.769302, 0.545554, 0.222292, 0',
  );
  assert.deepEqual(opwf['14'].inputs.noise, ['11', 0]);
  assert.deepEqual(opwf['14'].inputs.guider, ['10', 0]);
  assert.deepEqual(opwf['14'].inputs.sampler, ['12', 0]);
  assert.deepEqual(opwf['14'].inputs.sigmas, ['13', 0]);
  assert.deepEqual(opwf['14'].inputs.latent_image, ['9', 2]);
  assert.deepEqual(opwf['15'].inputs.samples, ['14', 0]);
  assert.deepEqual(opwf['15'].inputs.vae, ['3', 0]);
  assert.deepEqual(opwf['16'].inputs.image, ['15', 0]);
  assert.equal(opwf['16'].inputs.upscale_method, 'lanczos');
  assert.deepEqual(opwf['16'].inputs.width, ['8', 0]);
  assert.deepEqual(opwf['16'].inputs.height, ['8', 1]);
  assert.equal(opwf['16'].inputs.crop, 'disabled');
  assert.deepEqual(opwf['17'].inputs.images, ['16', 0]);
  assert.equal(opwf['17'].inputs.filename_prefix, 'moguya_qwen_outpaint');
  const opPlaceholders = [
    ...new Set((op.workflowTemplate.match(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g) || []).map((x) => x.trim())),
  ].sort();
  assert.deepEqual(opPlaceholders, ['{{image_name}}', '{{negative_prompt}}', '{{prompt}}', '{{seed}}']);
  assert.equal(op.workflowTemplate.includes('{{mask_name}}'), false);
  assert.equal(op.workflowTemplate.includes('{{checkpoint}}'), false);
  assert.equal(op.workflowTemplate.includes('CheckpointLoader'), false);

  // 安装计划：4 个共享模型 + Outpaint LoRA + 1 个工作流 = 6 项
  assert.equal(op.install.kind, 'local-comfyui');
  assert.equal(op.install.models.length, 5);
  assert.deepEqual(
    op.install.models.slice(0, 4).map(sharedModelIdentity),
    p.install.models.slice(0, 4).map(sharedModelIdentity),
  );
  const outpaintLora = op.install.models[4];
  assert.equal(outpaintLora.id, 'pruna-outpaint-6step-lora');
  assert.equal(outpaintLora.path, OUTPAINT_LORA_PATH);
  assert.equal(outpaintLora.location, OUTPAINT_LORA_PATH);
  assert.equal(outpaintLora.kind, 'lora');
  assert.equal(outpaintLora.required, true);
  assert.equal(outpaintLora.sizeBytes, OUTPAINT_LORA_SIZE);
  assert.equal(outpaintLora.sha256, OUTPAINT_LORA_SHA);
  assert.equal(
    outpaintLora.url,
    'https://huggingface.co/PrunaAI/P-Q-Image-2.1-Outpaint-Comfy/resolve/main/p_q_image_2.1_outpaint_6_steps_v0.2_comfyui_bf16.safetensors',
  );
  assert.equal(
    op.install.models.reduce((sum, m) => sum + m.sizeBytes, 0),
    SHARED_QWEN_MODEL_BYTES + OUTPAINT_LORA_SIZE,
  );
  assert.equal(op.install.workflow.id, 'qwen-image-2.1-outpaint-api');
  assert.equal(op.install.workflow.source, 'workflows/qwen-image-2.1-outpaint.api.json');
  assert.equal(
    op.install.workflow.target,
    'user/default/workflows/moguya/qwen-image-2.1-outpaint.api.json',
  );
  assert.equal(op.install.methods.length, 2);
  assert.deepEqual(op.install.methods.map((m) => m.where), ['local-comfyui', 'comfyui']);
  assert.equal(op.install.notes.length, 7);
  assert.ok(op.install.notes.some((n) => n.includes('167,848,728')));
  assert.equal('dir' in op, false);
  assert.equal('entryPath' in op, false);

  // ---------- 文生图 Qwen-Image（order 6，14 节点 T2I，ui.generation） ----------
  const t2i = list[5];
  assert.equal(t2i.id, TEXT_TO_IMAGE_PLUGIN_ID);
  assert.equal(t2i.name, TEXT_TO_IMAGE_PLUGIN_NAME);
  assert.equal(t2i.version, '1.0.0');
  assert.equal(t2i.order, 6);
  assert.equal(t2i.capability, 'draw');
  assert.equal(t2i.capabilityLabel, '文生图');
  assert.deepEqual(t2i.tags, ['文生图', 'Qwen-Image 2.1']);
  assert.match(t2i.description, /文生图/);
  assert.equal(t2i.enabled, true);
  assert.equal(t2i.type, 'local-comfyui');
  assert.deepEqual(t2i.providers, ['comfyui']);
  assert.deepEqual(t2i.compatibleModelCapabilities, []);
  assert.deepEqual(t2i.maskRequiredFor, [], '文生图不需要遮罩');
  assert.equal('maskOutline' in t2i, false);
  assert.equal('supportsWorkflowOverride' in t2i, false);
  assert.equal('installStatus' in t2i, false);
  assert.deepEqual(t2i.compatibility, {
    range: '>=0.1.0 <0.3.0',
    supported: true,
    currentAppVersion: APP_VERSION,
    pluginApiVersion: PLUGIN_API_VERSION,
    pluginApiSupported: true,
  });
  assert.deepEqual(t2i.ui, {
    imageLayerTool: false,
    projectEntry: false,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: true,
    outpaint: false,
  });
  assert.ok(t2i.adjustPanel?.canvas?.title);
  assert.ok(t2i.adjustPanel?.sidebar?.title);
  assert.deepEqual(t2i.adjustPanel.sidebar.controls, ['prompt', 'resolution', 'aspect']);
  assert.equal(t2i.defaults.prompt, TEXT_TO_IMAGE_DEFAULT_PROMPT);
  assert.equal(t2i.defaults.preserveSize, false, '文生图默认不缩回占位图尺寸');
  assert.equal(t2i.defaults.steps, 6);
  assert.equal(t2i.defaults.cfg, 1);
  assert.equal(t2i.defaults.denoise, 1);
  assert.equal(t2i.defaults.brushSize, undefined);
  assert.equal(t2i.defaults.negativePrompt, undefined);
  // publicManifest.defaults 只暴露通用 UI 字段；width/height 仍保留在原始 manifest.defaults，
  // 由 runPlugin 合并进 options 并驱动 EmptyLatentImage（见 comfyuiProvider 端到端用例）。
  assert.equal('width' in t2i.defaults, false);
  assert.equal('height' in t2i.defaults, false);
  assert.equal(t2i.source.modelRepo, 'https://huggingface.co/Qwen/Qwen-Image-2.1');
  assert.equal(t2i.source.distillRepo, 'https://huggingface.co/PrunaAI/P-Q-Image-2.1-Comfy');
  assert.match(t2i.source.license, /Qwen/);

  const twf = JSON.parse(t2i.workflowTemplate);
  const expectedT2iClasses = {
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
  assert.equal(Object.keys(twf).length, 14, '提示词画图工作流应为 14 个节点');
  for (const [id, cls] of Object.entries(expectedT2iClasses)) {
    assert.equal(twf[id].class_type, cls, `提示词画图节点 ${id} class_type`);
  }
  assert.equal(twf['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors');
  assert.equal(twf['2'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors');
  assert.equal(twf['2'].inputs.type, 'qwen_image');
  assert.equal(twf['3'].inputs.vae_name, 'qwen_image_2.1_vae_bf16.safetensors');
  assert.equal(
    twf['4'].inputs.lora_name,
    'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors',
  );
  assert.equal(twf['4'].inputs.strength_model, 1);
  assert.deepEqual(twf['4'].inputs.model, ['1', 0]);
  assert.deepEqual(twf['5'].inputs.model, ['4', 0]);
  // 纯文本编码：无 images.image_1、无 vae；分辨率 1024 固定
  assert.equal(twf['6'].inputs.prompt, '{{prompt}}');
  assert.equal(twf['6'].inputs.negative_prompt, '{{negative_prompt}}');
  assert.equal(twf['6'].inputs.resolution, 1024);
  assert.equal('images.image_1' in twf['6'].inputs, false);
  assert.equal('vae' in twf['6'].inputs, false);
  assert.deepEqual(twf['7'].inputs.model, ['5', 0]);
  assert.equal(twf['7'].inputs.cfg, 1);
  assert.deepEqual(twf['7'].inputs.positive, ['6', 0]);
  assert.deepEqual(twf['7'].inputs.negative, ['6', 1]);
  // 空 latent 由 options.width/height 的目标尺寸驱动
  assert.equal(twf['11'].inputs.width, '{{width}}');
  assert.equal(twf['11'].inputs.height, '{{height}}');
  assert.equal(twf['11'].inputs.batch_size, 1);
  assert.equal(twf['8'].inputs.noise_seed, '{{seed}}');
  assert.equal(twf['9'].inputs.sampler_name, 'euler');
  assert.equal(
    twf['10'].inputs.sigmas,
    '1.0, 0.961054, 0.918949, 0.769302, 0.545554, 0.222292, 0',
  );
  assert.deepEqual(twf['12'].inputs.noise, ['8', 0]);
  assert.deepEqual(twf['12'].inputs.guider, ['7', 0]);
  assert.deepEqual(twf['12'].inputs.sampler, ['9', 0]);
  assert.deepEqual(twf['12'].inputs.sigmas, ['10', 0]);
  assert.deepEqual(twf['12'].inputs.latent_image, ['11', 0]);
  assert.deepEqual(twf['13'].inputs.samples, ['12', 0]);
  assert.deepEqual(twf['13'].inputs.vae, ['3', 0]);
  assert.deepEqual(twf['14'].inputs.images, ['13', 0]);
  assert.equal(twf['14'].inputs.filename_prefix, 'moguya_qwen_text_to_image');
  const t2iPlaceholders = [
    ...new Set((t2i.workflowTemplate.match(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g) || []).map((x) => x.trim())),
  ].sort();
  assert.deepEqual(t2iPlaceholders, [
    '{{height}}',
    '{{negative_prompt}}',
    '{{prompt}}',
    '{{seed}}',
    '{{width}}',
  ]);
  assert.equal(t2i.workflowTemplate.includes('{{image_name}}'), false, 'T2I 工作流不引用 image_name');
  assert.equal(t2i.workflowTemplate.includes('{{mask_name}}'), false, 'T2I 工作流不引用 mask_name');
  assert.equal(t2i.workflowTemplate.includes('{{checkpoint}}'), false);
  assert.equal(t2i.workflowTemplate.includes('CheckpointLoader'), false);
  assert.equal(t2i.workflowTemplate.includes('LoadImage'), false);
  assert.equal(t2i.workflowTemplate.includes('GetImageSize'), false);

  // 安装计划：4 个共享模型 + 1 个工作流 = 5 项
  assert.equal(t2i.install.kind, 'local-comfyui');
  assert.equal(t2i.install.models.length, 4);
  assert.deepEqual(
    t2i.install.models.map(sharedModelIdentity),
    p.install.models.slice(0, 4).map(sharedModelIdentity),
  );
  assert.equal(t2i.install.models.reduce((sum, m) => sum + m.sizeBytes, 0), SHARED_QWEN_MODEL_BYTES);
  assert.equal(t2i.install.workflow.id, 'qwen-image-2.1-text-to-image-api');
  assert.equal(t2i.install.workflow.source, 'workflows/qwen-image-2.1-text-to-image.api.json');
  assert.equal(
    t2i.install.workflow.target,
    'user/default/workflows/moguya/qwen-image-2.1-text-to-image.api.json',
  );
  assert.equal(t2i.install.methods.length, 2);
  assert.deepEqual(t2i.install.methods.map((m) => m.where), ['local-comfyui', 'comfyui']);
  assert.equal(t2i.install.notes.length, 8);
  assert.equal('dir' in t2i, false);
  assert.equal('entryPath' in t2i, false);

  // ---------- 真实照片修复 RealRestorer（order 7，5 节点、无遮罩、promptPresets） ----------
  const rr = list[6];
  assert.equal(rr.id, REALRESTORER_PLUGIN_ID);
  assert.equal(rr.name, REALRESTORER_PLUGIN_NAME);
  assert.equal(rr.version, '1.0.0');
  assert.equal(rr.order, 7);
  assert.equal(rr.capability, 'photo_restoration');
  assert.equal(rr.capabilityLabel, '去模糊');
  assert.deepEqual(rr.tags, ['去模糊', '去反光', '老照片修复', '降噪']);
  assert.match(rr.description, /照片修复/);
  assert.match(rr.description, /RealRestorer/);
  assert.match(rr.description, /去模糊/);
  assert.match(rr.description, /老照片修复/);
  assert.match(rr.description, /降噪/);
  assert.equal(rr.enabled, true, '默认应启用');
  assert.equal(rr.type, 'local-comfyui');
  assert.deepEqual(rr.providers, ['comfyui']);
  assert.deepEqual(rr.compatibleModelCapabilities, []);
  assert.deepEqual(rr.maskRequiredFor, [], 'RealRestorer 无需遮罩');
  assert.equal('maskOutline' in rr, false, '无遮罩插件不应有 maskOutline');
  assert.equal('supportsWorkflowOverride' in rr, false);
  assert.equal('installStatus' in rr, false);
  assert.deepEqual(rr.compatibility, {
    range: '>=0.1.0 <0.3.0',
    supported: true,
    currentAppVersion: APP_VERSION,
    pluginApiVersion: PLUGIN_API_VERSION,
    pluginApiSupported: true,
  });

  // UI 元数据：promptPlaceholder / promptPresets 仅在 manifest 声明时输出
  assert.deepEqual(rr.ui, {
    imageLayerTool: true,
    projectEntry: true,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: false,
    outpaint: false,
    promptPlaceholder: REALRESTORER_PROMPT_PLACEHOLDER,
    promptPresets: REALRESTORER_PROMPT_PRESETS,
  });
  assert.deepEqual(
    rr.ui.promptPresets.map((preset) => preset.label),
    ['去模糊', '去反光', '老照片修复', '降噪'],
    '4 个快捷任务按钮的顺序与标签',
  );
  // 官方任务提示词：去模糊 / 去反光 / 降噪与 RealRestorer 官方一致；老照片修复为通用修复指令
  assert.equal(rr.ui.promptPresets[0].prompt, 'Please deblur the image and make it sharper');
  assert.equal(rr.ui.promptPresets[1].prompt, 'Please remove the reflection from the image.');
  assert.match(rr.ui.promptPresets[2].prompt, /^Restore this old photo:/);
  assert.equal(rr.ui.promptPresets[3].prompt, 'Please remove noise from the image.');
  assert.ok(rr.adjustPanel?.canvas?.title);
  assert.ok(rr.adjustPanel?.sidebar?.title);
  assert.match(rr.adjustPanel.sidebar.description, /去模糊 \/ 去反光 \/ 老照片修复 \/ 降噪/);
  assert.deepEqual(rr.adjustPanel.canvas.controls, ['run', 'apply', 'exit']);
  assert.deepEqual(rr.adjustPanel.sidebar.controls, ['prompt', 'presets', 'run', 'apply']);

  // 默认值：prompt / preserveSize / 28 步 / CFG 3 / denoise 1；seed 等仅保留在原始 manifest.defaults
  assert.equal(rr.defaults.prompt, REALRESTORER_DEFAULT_PROMPT);
  assert.equal(rr.defaults.preserveSize, true);
  assert.equal(rr.defaults.steps, 28);
  assert.equal(rr.defaults.cfg, 3);
  assert.equal(rr.defaults.denoise, 1);
  assert.equal(rr.defaults.brushSize, undefined, '无遮罩插件没有笔刷默认值');
  assert.equal(rr.defaults.negativePrompt, undefined);
  assert.equal('seed' in rr.defaults, false, 'publicManifest.defaults 不暴露 seed');
  assert.equal('timeoutMs' in rr.defaults, false, 'publicManifest.defaults 不暴露 timeoutMs');

  // 来源与许可（模型仅限非商业学术研究）
  assert.equal(rr.source.modelRepo, 'https://huggingface.co/RealRestorer/RealRestorer');
  assert.equal(rr.source.comfyRepo, 'https://github.com/yfyang007/ComfyUI-RealRestorer');
  assert.equal(rr.source.baseRepo, 'https://github.com/stepfun-ai/Step1X-Edit');
  assert.equal(rr.source.projectRepo, 'https://github.com/yfyang007/RealRestorer');
  assert.match(rr.source.license, /non-commercial academic research only/i);

  // 工作流契约：LoadImage → RealRestorerModelLoader → RealRestorerSampler → SaveImage（5 节点）
  const rrwf = JSON.parse(rr.workflowTemplate);
  assert.deepEqual(
    Object.fromEntries(Object.entries(rrwf).map(([id, node]) => [id, node.class_type])),
    {
      '1': 'LoadImage',
      '2': 'RealRestorerModelLoader',
      '3': 'RealRestorerSampler',
      '4': 'SaveImage',
    },
  );
  assert.equal(Object.keys(rrwf).length, 4, 'RealRestorer API 工作流 JSON 为 4 个节点（LoadImage/Loader/Sampler/SaveImage）');
  assert.equal(rrwf['1'].inputs.image, '{{image_name}}');
  assert.equal(rrwf['2'].inputs.model, 'RealRestorer');
  assert.equal(rrwf['2'].inputs.precision, 'bfloat16');
  assert.equal(rrwf['2'].inputs.keep_model_loaded, true);
  assert.deepEqual(rrwf['3'].inputs.RR_Model, ['2', 0]);
  assert.deepEqual(rrwf['3'].inputs.image, ['1', 0]);
  assert.equal(rrwf['3'].inputs.task_preset, 'Custom');
  assert.equal(rrwf['3'].inputs.instruction, '{{prompt}}');
  assert.equal(rrwf['3'].inputs.seed, '{{seed}}');
  assert.equal(rrwf['3'].inputs.steps, '{{steps}}');
  assert.equal(rrwf['3'].inputs.guidance_scale, '{{cfg}}');
  assert.equal(rrwf['3'].inputs.size_level, 1024);
  assert.equal(rrwf['3'].inputs.device_strategy, 'auto');
  assert.deepEqual(rrwf['4'].inputs.images, ['3', 0]);
  assert.equal(rrwf['4'].inputs.filename_prefix, 'moguya_realrestorer');
  const rrPlaceholders = [
    ...new Set((rr.workflowTemplate.match(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g) || []).map((x) => x.trim())),
  ].sort();
  assert.deepEqual(rrPlaceholders, [
    '{{cfg}}',
    '{{image_name}}',
    '{{prompt}}',
    '{{seed}}',
    '{{steps}}',
  ]);
  assert.equal(rr.workflowTemplate.includes('{{mask_name}}'), false, 'RealRestorer 不使用遮罩');
  assert.equal(rr.workflowTemplate.includes('LoadImageMask'), false);
  assert.equal(rr.workflowTemplate.includes('CheckpointLoader'), false);
  assert.equal(rr.workflowTemplate.includes('{{checkpoint}}'), false);

  // 安装计划：20 模型/Processor + 1 自定义节点包（9 文件）+ 1 工作流 = 30 项
  assert.equal(rr.install.kind, 'local-comfyui');
  assert.equal(rr.install.models.length, 20);
  assert.equal(rr.install.models[0].id, 'realrestorer-transformer-config');
  assert.equal(rr.install.models[0].path, 'models/RealRestorer/transformer/config.json');
  assert.equal(rr.install.models[0].kind, 'config');
  assert.equal(rr.install.models[0].sizeBytes, 470);
  assert.equal(
    rr.install.models[0].sha256,
    '51685bc7e01db39a35bf6ded500223069a94075e05e1632e15e676e478779d09',
  );
  assert.equal(rr.install.models.at(-1).id, 'realrestorer-processor-vocab');
  assert.equal(rr.install.models.at(-1).path, 'models/RealRestorer/processor/vocab.json');
  assert.equal(rr.install.models.at(-1).kind, 'tokenizer');
  assert.equal(rr.install.models.at(-1).sizeBytes, 2776833);
  assert.equal(
    rr.install.models.reduce((sum, model) => sum + model.sizeBytes, 0),
    REALRESTORER_MODEL_BYTES,
    '20 个模型/Processor 文件合计 41,811,919,656 字节（约 38.9 GiB）',
  );
  assert.ok(
    rr.install.models.every(
      (model) =>
        model.required === true &&
        /^models\/RealRestorer\//.test(model.path) &&
        model.url.startsWith('https://huggingface.co/RealRestorer/RealRestorer/resolve/9aa63276eedf5038cf8dc91fd644cd8388bcce7b/'),
    ),
    '所有模型均位于 models/RealRestorer/ 并指向固定 HF 提交',
  );
  assert.equal(rr.install.customNodes.length, 1);
  const rrPack = rr.install.customNodes[0];
  assert.equal(rrPack.id, 'comfyui-realrestorer');
  assert.equal(rrPack.name, 'ComfyUI-RealRestorer 自定义节点');
  assert.equal(rrPack.repo, 'https://github.com/yfyang007/ComfyUI-RealRestorer');
  assert.equal(rrPack.commit, 'da52adedd780244ff2f104899fb110ea929c06c9');
  assert.equal(rrPack.target, REALRESTORER_NODE_TARGET);
  assert.ok(rrPack.note);
  assert.equal(rrPack.files.length, 9);
  assert.deepEqual(
    rrPack.files.map((file) => file.path),
    REALRESTORER_NODE_FILE_PATHS,
    '节点包 9 个文件（含 realrestorer_model/ 子目录）',
  );
  assert.deepEqual(
    rrPack.files.map((file) => file.id),
    [
      'realrestorer-node-init',
      'realrestorer-node-nodes',
      'realrestorer-node-model-init',
      'realrestorer-node-components',
      'realrestorer-node-dit',
      'realrestorer-node-layers',
      'realrestorer-node-pipeline',
      'realrestorer-node-scheduler',
      'realrestorer-node-weight-loader',
    ],
  );
  assert.equal(
    rrPack.files.reduce((sum, file) => sum + file.sizeBytes, 0),
    REALRESTORER_NODE_BYTES,
    '9 个节点文件合计 93,389 字节',
  );
  assert.ok(
    rrPack.files.every(
      (file) =>
        file.url.startsWith(
          'https://raw.githubusercontent.com/yfyang007/ComfyUI-RealRestorer/da52adedd780244ff2f104899fb110ea929c06c9/',
        ) && /^[0-9a-f]{64}$/.test(file.sha256),
    ),
    '节点文件来自固定提交的 raw.githubusercontent.com 并带 sha256',
  );
  assert.equal(rrPack.files[0].path, '__init__.py');
  assert.equal(rrPack.files[0].name, '__init__.py');
  assert.equal(rrPack.files[0].sizeBytes, 410);
  assert.equal(rr.install.workflow.id, 'realrestorer-api');
  assert.equal(rr.install.workflow.source, 'workflows/realrestorer.api.json');
  assert.equal(rr.install.workflow.target, REALRESTORER_WORKFLOW_TARGET);
  assert.match(rr.install.workflow.name, /真实照片修复 RealRestorer/);
  assert.equal(rr.install.methods.length, 2);
  assert.deepEqual(rr.install.methods.map((m) => m.where), ['local-comfyui', 'comfyui']);
  assert.equal(rr.install.notes.length, 6);
  assert.ok(rr.install.notes.some((note) => note.includes('RealRestorer')));
  assert.ok(rr.install.notes.some((note) => note.includes('非商业')));
  assert.ok(rr.install.notes.some((note) => note.includes('custom_nodes/ComfyUI-RealRestorer')));
  assert.equal('dir' in rr, false);
  assert.equal('entryPath' in rr, false);

  // ---------- 抠图 Qwen-Image（order 8，9 节点 RGBA 工作流、3 共享模型 + 1 工作流、maskOutline） ----------
  const m = list[7];
  assert.equal(m.id, MATTING_PLUGIN_ID);
  assert.equal(m.name, MATTING_PLUGIN_NAME);
  assert.equal(m.version, '1.0.0');
  assert.equal(m.order, 8);
  assert.equal(m.capability, 'matting');
  assert.equal(m.capabilityLabel, '抠图');
  assert.deepEqual(m.tags, ['抠图', '透明背景', '主体提取', 'Qwen-Image 2.1']);
  assert.match(m.description, /RGBA|透明/);
  assert.match(m.description, /抠图/);
  assert.equal(m.enabled, true, '默认应启用');
  assert.equal(m.type, 'local-comfyui');
  assert.deepEqual(m.providers, ['comfyui']);
  assert.deepEqual(m.compatibleModelCapabilities, []);
  assert.deepEqual(m.maskRequiredFor, [], '遮罩可选（自动抠图无需遮罩）');
  assert.equal('supportsWorkflowOverride' in m, false);
  assert.equal('installStatus' in m, false);
  assert.deepEqual(m.compatibility, {
    range: '>=0.1.0 <0.3.0',
    supported: true,
    currentAppVersion: APP_VERSION,
    pluginApiVersion: PLUGIN_API_VERSION,
    pluginApiSupported: true,
  });

  // maskOutline：与其它 Qwen 插件相同的红轮廓几何；官方背景移除 + 透明 PNG 约束
  assert.deepEqual(m.maskOutline, {
    color: [255, 0, 0],
    gap: 2,
    width: 3,
    widthLarge: 4,
    largeShortSide: 900,
    preservePrompt: MATTING_PRESERVE_PROMPT,
    promptSuffix: MATTING_PROMPT_SUFFIX,
  });

  // UI：6 个通用布尔 + promptPlaceholder / 4 个快捷任务（自动抠图 / 保留人物 / 保留商品 / 保留宠物）
  assert.deepEqual(m.ui, {
    imageLayerTool: true,
    projectEntry: true,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: false,
    outpaint: false,
    promptPlaceholder:
      '自动抠图：直接运行（默认移除背景并输出透明 PNG）；涂抹主体：先在画布覆盖涂抹整个主体，再运行（只保留红框内主体）。可补充说明，如 keep only the person。',
    promptPresets: m.ui.promptPresets,
  });
  assert.deepEqual(
    m.ui.promptPresets.map((preset) => preset.label),
    ['自动抠图', '保留人物', '保留商品', '保留宠物'],
  );
  assert.equal(m.ui.promptPresets[0].prompt, MATTING_DEFAULT_PROMPT);
  assert.ok(m.adjustPanel?.canvas?.title);
  assert.ok(m.adjustPanel?.sidebar?.title);
  assert.deepEqual(m.adjustPanel.canvas.controls, ['brushSize', 'clearMask', 'run', 'apply', 'exit']);
  assert.deepEqual(m.adjustPanel.sidebar.controls, ['prompt', 'preserveSize']);

  // defaults：官方背景移除提示词；25 步 / cfg 1 / denoise 1 / brushSize 80 / preserveSize true；不公开 seed/timeoutMs
  assert.equal(m.defaults.prompt, MATTING_DEFAULT_PROMPT);
  assert.equal(m.defaults.preserveSize, true);
  assert.equal(m.defaults.brushSize, 80);
  assert.equal(m.defaults.steps, 25);
  assert.equal(m.defaults.cfg, 1);
  assert.equal(m.defaults.denoise, 1);
  assert.equal(m.defaults.negativePrompt, undefined);
  assert.equal('seed' in m.defaults, false);
  assert.equal('timeoutMs' in m.defaults, false);

  // 工作流：9 节点官方 Qwen-Image 2.1 背景移除路径；SaveImageAdvanced 显式 RGBA 4 通道；无 6 步 LoRA / mask / checkpoint
  const mwf = JSON.parse(m.workflowTemplate);
  assert.deepEqual(
    Object.fromEntries(Object.entries(mwf).map(([id, node]) => [id, node.class_type])),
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
  assert.equal(Object.keys(mwf).length, 9, '抠图工作流应为 9 个节点');
  assert.equal(mwf['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors');
  assert.equal(mwf['2'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors');
  assert.equal(mwf['2'].inputs.type, 'qwen_image');
  assert.equal(mwf['3'].inputs.vae_name, 'qwen_image_2.1_vae_bf16.safetensors');
  assert.deepEqual(mwf['4'].inputs.model, ['1', 0]);
  assert.equal(mwf['5'].inputs.image, '{{image_name}}');
  assert.equal(mwf['6'].inputs.prompt, '{{prompt}}');
  assert.equal(mwf['6'].inputs.negative_prompt, '{{negative_prompt}}');
  assert.equal(mwf['6'].inputs.resolution, 0);
  assert.deepEqual(mwf['6'].inputs['images.image_1'], ['5', 0]);
  assert.deepEqual(mwf['6'].inputs.vae, ['3', 0]);
  assert.equal(mwf['7'].inputs.steps, '{{steps}}');
  assert.equal(mwf['7'].inputs.cfg, '{{cfg}}');
  assert.equal(mwf['7'].inputs.seed, '{{seed}}');
  assert.equal(mwf['7'].inputs.sampler_name, 'euler');
  assert.equal(mwf['7'].inputs.scheduler, 'simple');
  assert.equal(mwf['7'].inputs.denoise, 1.0);
  assert.deepEqual(mwf['8'].inputs.samples, ['7', 0]);
  assert.deepEqual(mwf['9'].inputs.images, ['8', 0]);
  assert.equal(mwf['9'].inputs.filename_prefix, 'moguya_qwen_matting');
  assert.equal(mwf['9'].inputs.format, 'png');
  assert.equal(mwf['9'].inputs['format.bit_depth'], '8-bit');
  assert.equal(mwf['9'].inputs['format.channels'], 'RGBA (4 channels)');
  assert.equal(mwf['9'].inputs['format.input_color_space'], 'sRGB');
  assert.equal(m.workflowTemplate.includes('{{mask_name}}'), false);
  assert.equal(m.workflowTemplate.includes('LoadImageMask'), false);
  assert.equal(m.workflowTemplate.includes('CheckpointLoader'), false);
  assert.equal(m.workflowTemplate.includes('LoraLoader'), false, '抠图不使用 6 步蒸馏 LoRA');
  assert.equal(m.workflowTemplate.includes('ManualSigmas'), false);

  // 安装计划：3 个共享模型（不含 6 步 LoRA）+ 1 个 RGBA 工作流 = 4 项；无自定义节点
  assert.equal(m.install.kind, 'local-comfyui');
  assert.equal(m.install.models.length, 3);
  assert.deepEqual(
    m.install.models.map((model) => model.id),
    ['qwen-image-2.1-int8', 'qwen3vl-8b-int8', 'qwen-image-2.1-vae'],
  );
  assert.deepEqual(
    m.install.models.map((model) => model.path),
    EXPECTED_MODEL_PATHS.slice(0, 3),
  );
  assert.deepEqual(
    m.install.models.reduce((sum, model) => sum + model.sizeBytes, 0),
    17_283_091_112,
    '3 个共享模型合计 17,283,091,112 B（不含 6 步 LoRA）',
  );
  assert.equal(m.install.models.some((model) => model.kind === 'lora'), false);
  assert.equal('customNodes' in m.install, false, '抠图不需要自定义节点');
  assert.equal(m.install.workflow.id, 'qwen-image-2.1-matting-api');
  assert.equal(m.install.workflow.source, 'workflows/qwen-image-2.1-matting.api.json');
  assert.equal(m.install.workflow.target, MATTING_WORKFLOW_TARGET);
  assert.equal(m.install.methods.length, 2);
  assert.deepEqual(m.install.methods.map((method) => method.where), ['local-comfyui', 'comfyui']);
  assert.ok(m.install.notes.length >= 4);
  assert.equal('dir' in m, false);
  assert.equal('entryPath' in m, false);
});

// ---------------------------------------------------------------------------
// installStatus 合并 + enabled
// ---------------------------------------------------------------------------

test('listPlugins 合并 pluginSettings.enabled 与 installStatus：未填目录报错、八插件缺失 6/2/6/5/6/5/30/4、已安装、getSettings 抛错回落', async () => {
  const fluxWorkflowSourceSize = (
    await fs.stat(path.join(PLUGINS_ROOT, FLUX_PLUGIN_ID, 'workflows', 'flux1-fill-dev.api.json'))
  ).size;
  const promptEditWorkflowSourceSize = (
    await fs.stat(
      path.join(PLUGINS_ROOT, PROMPT_EDIT_PLUGIN_ID, 'workflows', 'qwen-image-2.1-prompt-edit.api.json'),
    )
  ).size;
  const outpaintWorkflowSourceSize = (
    await fs.stat(
      path.join(PLUGINS_ROOT, OUTPAINT_PLUGIN_ID, 'workflows', 'qwen-image-2.1-outpaint.api.json'),
    )
  ).size;
  const t2iWorkflowSourceSize = (
    await fs.stat(
      path.join(
        PLUGINS_ROOT,
        TEXT_TO_IMAGE_PLUGIN_ID,
        'workflows',
        'qwen-image-2.1-text-to-image.api.json',
      ),
    )
  ).size;
  const realrestorerWorkflowSourceSize = (
    await fs.stat(
      path.join(PLUGINS_ROOT, REALRESTORER_PLUGIN_ID, 'workflows', 'realrestorer.api.json'),
    )
  ).size;
  const mattingWorkflowSourceSize = (
    await fs.stat(
      path.join(PLUGINS_ROOT, MATTING_PLUGIN_ID, 'workflows', 'qwen-image-2.1-matting.api.json'),
    )
  ).size;
  assert.equal(
    realrestorerWorkflowSourceSize,
    REALRESTORER_WORKFLOW_SOURCE_SIZE,
    'RealRestorer 工作流源文件大小',
  );
  const plain = await listPlugins({ pluginsRoot: PLUGINS_ROOT, log: quietLog });
  assert.equal(plain.length, 8);
  assert.ok(plain.every((p) => p.enabled === true), '默认都应启用');
  assert.ok(plain.every((p) => !('installStatus' in p)), '没有 getSettings 不计算安装状态');

  // 空 settings：八个插件都有安装计划 → installStatus 存在，但未填 installDir → ok:false + 可读错误
  const noDirList = await listPlugins({ pluginsRoot: PLUGINS_ROOT, getSettings: () => ({}), log: quietLog });
  assert.equal(noDirList.length, 8);
  const noDirById = Object.fromEntries(noDirList.map((p) => [p.id, p]));
  for (const id of REAL_PLUGIN_IDS) {
    assert.equal(noDirById[id].enabled, true, `${id} 默认启用`);
    const status = noDirById[id].installStatus;
    assert.equal(status.ok, false, `${id}: 未填 installDir 应报错`);
    assert.equal(status.applicable, true);
    assert.equal(status.installed, false);
    assert.equal(status.canInstall, false);
    assert.equal(status.installDir, '');
    assert.deepEqual(status.items, []);
    assert.deepEqual(status.missing, []);
    assert.match(status.error, /尚未填写本地 ComfyUI 安装目录/);
    assert.ok(status.totalBytes > 0);
  }
  assert.ok(
    noDirById[REAL_PLUGIN_ID].installStatus.totalBytes > 17_000_000_000,
    'Qwen 仍按 5 个真实模型统计安装体积',
  );
  assert.ok(
    noDirById[SD15_PLUGIN_ID].installStatus.totalBytes > 4_000_000_000 &&
      noDirById[SD15_PLUGIN_ID].installStatus.totalBytes < 5_000_000_000,
    'SD 的安装体积应约为 3.97 GiB（1 个 checkpoint + 工作流）',
  );
  assert.equal(
    noDirById[FLUX_PLUGIN_ID].installStatus.totalBytes,
    FLUX_TOTAL_MODEL_BYTES + fluxWorkflowSourceSize,
    'FLUX 安装体积 = 5 个模型/LoRA（29,370,051,868 字节）+ 工作流模板',
  );
  assert.equal(
    noDirById[PROMPT_EDIT_PLUGIN_ID].installStatus.totalBytes,
    SHARED_QWEN_MODEL_BYTES + promptEditWorkflowSourceSize,
    '提示词修图安装体积 = 4 个共享模型 + 工作流模板',
  );
  assert.equal(
    noDirById[OUTPAINT_PLUGIN_ID].installStatus.totalBytes,
    SHARED_QWEN_MODEL_BYTES + OUTPAINT_LORA_SIZE + outpaintWorkflowSourceSize,
    '扩图安装体积 = 4 个共享模型 + Outpaint LoRA + 工作流模板',
  );
  assert.equal(
    noDirById[TEXT_TO_IMAGE_PLUGIN_ID].installStatus.totalBytes,
    SHARED_QWEN_MODEL_BYTES + t2iWorkflowSourceSize,
    '提示词画图安装体积 = 4 个共享模型 + 工作流模板',
  );
  assert.equal(
    noDirById[REALRESTORER_PLUGIN_ID].installStatus.totalBytes,
    REALRESTORER_TOTAL_BYTES,
    'RealRestorer 安装体积 = 20 模型/Processor（41,811,919,656）+ 9 节点文件（93,389）+ 工作流模板（1,073）= 41,812,014,118 字节',
  );
  assert.equal(
    noDirById[MATTING_PLUGIN_ID].installStatus.totalBytes,
    17_283_091_112 + mattingWorkflowSourceSize,
    '抠图安装体积 = 3 个共享基础模型（17,283,091,112 B，无 6 步 LoRA）+ 工作流模板',
  );

  // getSettings 直接传普通对象也可；禁用 Qwen 不影响其他 7 个默认启用，八个 installStatus 各自合并
  const disabledSettings = {
    pluginSettings: { [REAL_PLUGIN_ID]: { enabled: false } },
    localComfyui: { installDir: installedFixture.installDir },
  };
  const disabledList = await listPlugins({
    pluginsRoot: installedFixture.pluginsRoot,
    getSettings: disabledSettings,
    log: quietLog,
  });
  assert.equal(disabledList.length, 8);
  const disabledById = Object.fromEntries(disabledList.map((p) => [p.id, p]));
  assert.equal(disabledById[REAL_PLUGIN_ID].enabled, false);
  assert.equal(disabledById[SD15_PLUGIN_ID].enabled, true, '未配置的 SD 插件默认启用');
  assert.equal(disabledById[FLUX_PLUGIN_ID].enabled, true, '未配置的 FLUX 插件默认启用');
  for (const id of REAL_PLUGIN_IDS) {
    assert.equal(disabledById[id].installStatus.ok, true, `${id}: installStatus 仍合并`);
    assert.equal(disabledById[id].installStatus.installed, true, `${id}: 共用 installDir 已安装`);
  }
  assert.deepEqual(
    REAL_PLUGIN_IDS.map((id) => disabledById[id].installStatus.items.length),
    [6, 2, 6, 5, 6, 5, 30, 4],
    '八插件安装项数：Qwen 6 / SD 2 / FLUX 6 / 提示词修图 5 / 扩图 6 / 提示词画图 5 / RealRestorer 30 / 抠图 4',
  );

  // 读取设置抛错：仍返回 8 个插件元数据，enabled 回落 true，且不合并 installStatus
  const failing = await listPlugins({
    pluginsRoot: PLUGINS_ROOT,
    getSettings: () => {
      throw new Error('settings boom');
    },
    log: quietLog,
  });
  assert.equal(failing.length, 8);
  assert.ok(failing.every((p) => p.enabled === true));
  assert.ok(failing.every((p) => !('installStatus' in p)));

  // 临时小模型副本：空 installDir → 依次缺失 6 / 2 / 6 / 5 / 6 / 5 / 30 / 4；写小文件后 → installed
  const missingDir = path.join(installedFixture.tmp, 'empty-install');
  const missingSettings = {
    localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir: missingDir },
  };
  const missing = await listPlugins({
    pluginsRoot: installedFixture.pluginsRoot,
    getSettings: () => missingSettings,
    log: quietLog,
  });
  assert.equal(missing.length, 8);
  const missingById = Object.fromEntries(missing.map((p) => [p.id, p]));
  const qwenMissing = missingById[REAL_PLUGIN_ID].installStatus;
  assert.equal(qwenMissing.ok, true);
  assert.equal(qwenMissing.installed, false);
  assert.equal(qwenMissing.missing.length, 6);
  assert.equal(qwenMissing.items.length, 6);
  assert.equal(qwenMissing.missingBytes, qwenMissing.totalBytes);
  assert.equal(qwenMissing.canInstall, true);
  assert.deepEqual(
    qwenMissing.missing.map((item) => item.kind),
    ['model', 'model', 'model', 'model', 'model', 'workflow'],
  );

  const sdMissing = missingById[SD15_PLUGIN_ID].installStatus;
  assert.equal(sdMissing.ok, true);
  assert.equal(sdMissing.installed, false);
  assert.equal(sdMissing.missing.length, 2, 'SD 只有 1 个 checkpoint 模型 + 1 个工作流');
  assert.equal(sdMissing.items.length, 2);
  assert.equal(sdMissing.missingBytes, sdMissing.totalBytes);
  assert.equal(sdMissing.canInstall, true);
  assert.deepEqual(
    sdMissing.missing.map((item) => item.kind),
    ['model', 'workflow'],
  );
  assert.deepEqual(
    sdMissing.missing.map((item) => item.id),
    ['sd15-inpainting-checkpoint', 'sd15-inpainting-api-workflow'],
  );
  assert.equal(sdMissing.missing[0].target, 'models/checkpoints/sd-v1-5-inpainting.ckpt');
  assert.equal(sdMissing.missing[1].target, 'user/default/workflows/moguya/sd15-inpainting.api.json');
  const sdWorkflowSourceSize = (
    await fs.stat(path.join(installedFixture.sd15.pluginDir, 'workflows', 'sd15-inpainting.api.json'))
  ).size;
  assert.equal(
    sdMissing.totalBytes,
    installedFixture.sd15.modelFiles[0].sizeBytes + sdWorkflowSourceSize,
    'SD 总大小 = 1 个模型 + 工作流模板大小',
  );

  const fluxMissing = missingById[FLUX_PLUGIN_ID].installStatus;
  assert.equal(fluxMissing.ok, true);
  assert.equal(fluxMissing.installed, false);
  assert.equal(fluxMissing.missing.length, 6, 'FLUX 有 5 个模型/LoRA + 1 个工作流');
  assert.equal(fluxMissing.items.length, 6);
  assert.equal(fluxMissing.missingBytes, fluxMissing.totalBytes);
  assert.equal(fluxMissing.canInstall, true);
  assert.deepEqual(
    fluxMissing.missing.map((item) => item.kind),
    ['model', 'model', 'model', 'model', 'model', 'workflow'],
  );
  assert.deepEqual(
    fluxMissing.missing.map((item) => item.id),
    [...FLUX_MODEL_IDS, 'flux1-fill-dev-api-workflow'],
  );
  assert.deepEqual(
    fluxMissing.missing.map((item) => item.target),
    [...FLUX_MODEL_PATHS, FLUX_WORKFLOW_TARGET],
  );
  assert.equal(
    fluxMissing.totalBytes,
    installedFixture.flux.modelFiles.reduce((sum, file) => sum + file.sizeBytes, 0) +
      fluxWorkflowSourceSize,
    'FLUX 总大小 = 5 个缩小的模型文件 + 工作流模板大小',
  );

  // 提示词修图：4 个共享模型 + 1 个工作流 = 5 项；模型与 Qwen 前 4 项 size/sha 一致
  const peMissing = missingById[PROMPT_EDIT_PLUGIN_ID].installStatus;
  assert.equal(peMissing.ok, true);
  assert.equal(peMissing.installed, false);
  assert.equal(peMissing.missing.length, 5, '提示词修图有 4 个共享模型 + 1 个工作流');
  assert.equal(peMissing.items.length, 5);
  assert.equal(peMissing.missingBytes, peMissing.totalBytes);
  assert.deepEqual(
    peMissing.missing.map((item) => item.kind),
    ['model', 'model', 'model', 'model', 'workflow'],
  );
  assert.deepEqual(
    peMissing.missing.slice(0, 4).map((item) => item.target),
    EXPECTED_MODEL_PATHS.slice(0, 4),
  );
  assert.equal(peMissing.missing[4].id, 'qwen-image-2.1-prompt-edit-api');
  assert.equal(
    peMissing.missing[4].target,
    'user/default/workflows/moguya/qwen-image-2.1-prompt-edit.api.json',
  );
  assert.equal(
    peMissing.totalBytes,
    installedFixture.promptEdit.modelFiles.reduce((sum, file) => sum + file.sizeBytes, 0) +
      promptEditWorkflowSourceSize,
  );

  // 扩图：4 个共享模型 + Outpaint LoRA + 1 个工作流 = 6 项
  const opMissing = missingById[OUTPAINT_PLUGIN_ID].installStatus;
  assert.equal(opMissing.ok, true);
  assert.equal(opMissing.installed, false);
  assert.equal(opMissing.missing.length, 6, '扩图有 5 个模型/LoRA + 1 个工作流');
  assert.equal(opMissing.items.length, 6);
  assert.equal(opMissing.missingBytes, opMissing.totalBytes);
  assert.deepEqual(
    opMissing.missing.map((item) => item.kind),
    ['model', 'model', 'model', 'model', 'model', 'workflow'],
  );
  assert.deepEqual(
    opMissing.missing.map((item) => item.id),
    [
      'qwen-image-2.1-int8',
      'qwen3vl-8b-int8',
      'qwen-image-2.1-vae',
      'pruna-distill-6step-lora',
      'pruna-outpaint-6step-lora',
      'qwen-image-2.1-outpaint-api',
    ],
  );
  assert.equal(opMissing.missing[4].target, OUTPAINT_LORA_PATH);
  assert.equal(
    opMissing.missing[4].sizeBytes,
    installedFixture.outpaint.manifest.install.models[4].sizeBytes,
  );
  assert.equal(
    opMissing.totalBytes,
    installedFixture.outpaint.modelFiles.reduce((sum, file) => sum + file.sizeBytes, 0) +
      outpaintWorkflowSourceSize,
  );

  // 提示词画图：4 个共享模型 + 1 个工作流 = 5 项
  const t2iMissing = missingById[TEXT_TO_IMAGE_PLUGIN_ID].installStatus;
  assert.equal(t2iMissing.ok, true);
  assert.equal(t2iMissing.installed, false);
  assert.equal(t2iMissing.missing.length, 5, '提示词画图有 4 个共享模型 + 1 个工作流');
  assert.equal(t2iMissing.items.length, 5);
  assert.equal(t2iMissing.missingBytes, t2iMissing.totalBytes);
  assert.deepEqual(
    t2iMissing.missing.map((item) => item.kind),
    ['model', 'model', 'model', 'model', 'workflow'],
  );
  assert.equal(t2iMissing.missing[4].id, 'qwen-image-2.1-text-to-image-api');
  assert.equal(
    t2iMissing.missing[4].target,
    'user/default/workflows/moguya/qwen-image-2.1-text-to-image.api.json',
  );
  assert.equal(
    t2iMissing.totalBytes,
    installedFixture.textToImage.modelFiles.reduce((sum, file) => sum + file.sizeBytes, 0) +
      t2iWorkflowSourceSize,
  );

  // RealRestorer：20 模型/Processor + 9 自定义节点文件 + 1 工作流 = 30 项
  const rrMissing = missingById[REALRESTORER_PLUGIN_ID].installStatus;
  assert.equal(rrMissing.ok, true);
  assert.equal(rrMissing.installed, false);
  assert.equal(rrMissing.missing.length, 30, 'RealRestorer 有 20 模型 + 9 节点文件 + 1 工作流');
  assert.equal(rrMissing.items.length, 30);
  assert.equal(rrMissing.missingBytes, rrMissing.totalBytes);
  assert.equal(rrMissing.canInstall, true);
  assert.deepEqual(
    rrMissing.missing.map((item) => item.kind),
    [
      ...Array.from({ length: 20 }, () => 'model'),
      ...Array.from({ length: 9 }, () => 'node'),
      'workflow',
    ],
    'RealRestorer 缺失项顺序：20 模型 → 9 自定义节点 → 1 工作流',
  );
  assert.deepEqual(
    rrMissing.missing.slice(0, 20).map((item) => item.target),
    installedFixture.realrestorer.manifest.install.models.map((model) => model.path),
  );
  assert.equal(rrMissing.missing[0].id, 'realrestorer-transformer-config');
  assert.equal(
    rrMissing.missing[0].target,
    'models/RealRestorer/transformer/config.json',
  );
  assert.equal(rrMissing.missing[19].id, 'realrestorer-processor-vocab');
  assert.equal(
    rrMissing.missing[19].target,
    'models/RealRestorer/processor/vocab.json',
  );
  assert.deepEqual(
    rrMissing.missing.slice(20, 29).map((item) => item.target),
    REALRESTORER_NODE_FILE_PATHS.map((filePath) => `${REALRESTORER_NODE_TARGET}/${filePath}`),
    '9 个节点文件落到 custom_nodes/ComfyUI-RealRestorer/ 下（含 realrestorer_model/ 子目录）',
  );
  assert.equal(rrMissing.missing[20].kind, 'node');
  assert.equal(rrMissing.missing[20].id, 'realrestorer-node-init');
  assert.equal(rrMissing.missing[28].kind, 'node');
  assert.equal(rrMissing.missing[28].id, 'realrestorer-node-weight-loader');
  assert.equal(
    rrMissing.missing[28].target,
    'custom_nodes/ComfyUI-RealRestorer/realrestorer_model/weight_loader.py',
  );
  assert.ok(
    rrMissing.missing
      .filter((item) => item.kind === 'node')
      .every((item) => item.target.startsWith('custom_nodes/ComfyUI-RealRestorer/')),
    '所有节点文件 target 均在 custom_nodes/ComfyUI-RealRestorer/ 下',
  );
  assert.equal(rrMissing.missing[29].kind, 'workflow');
  assert.equal(rrMissing.missing[29].id, 'realrestorer-api');
  assert.equal(rrMissing.missing[29].target, REALRESTORER_WORKFLOW_TARGET);
  assert.equal(
    rrMissing.totalBytes,
    installedFixture.realrestorer.modelFiles.reduce((sum, file) => sum + file.sizeBytes, 0) +
      installedFixture.realrestorer.nodeFiles.reduce((sum, file) => sum + file.sizeBytes, 0) +
      realrestorerWorkflowSourceSize,
    'RealRestorer 总大小 = 20 模型 + 9 节点文件 + 工作流模板大小',
  );

  // 抠图：3 个共享基础模型 + 1 个工作流 = 4 项（无 6 步 LoRA、无自定义节点）
  const mMissing = missingById[MATTING_PLUGIN_ID].installStatus;
  assert.equal(mMissing.ok, true);
  assert.equal(mMissing.installed, false);
  assert.equal(mMissing.missing.length, 4, '抠图有 3 个共享模型 + 1 个工作流');
  assert.equal(mMissing.items.length, 4);
  assert.equal(mMissing.missingBytes, mMissing.totalBytes);
  assert.equal(mMissing.canInstall, true);
  assert.deepEqual(
    mMissing.missing.map((item) => item.kind),
    ['model', 'model', 'model', 'workflow'],
    '抠图缺失项顺序：3 共享模型 → 1 工作流',
  );
  assert.deepEqual(
    mMissing.missing.map((item) => item.id),
    ['qwen-image-2.1-int8', 'qwen3vl-8b-int8', 'qwen-image-2.1-vae', 'qwen-image-2.1-matting-api'],
  );
  assert.deepEqual(
    mMissing.missing.map((item) => item.target),
    [...EXPECTED_MODEL_PATHS.slice(0, 3), MATTING_WORKFLOW_TARGET],
  );
  assert.equal(mMissing.missing[3].sizeBytes, mattingWorkflowSourceSize);
  for (const model of installedFixture.matting.manifest.install.models) {
    const qwenModel = installedFixture.qwen.manifest.install.models.find(
      (item) => item.path === model.path,
    );
    assert.ok(qwenModel, `Qwen manifest 应声明共享模型 ${model.path}`);
    assert.equal(model.sizeBytes, qwenModel.sizeBytes, `抠图与 Qwen 共享模型大小应一致：${model.path}`);
    assert.equal(model.sha256, qwenModel.sha256, `抠图与 Qwen 共享模型 sha256 应一致：${model.path}`);
  }
  assert.equal(
    mMissing.totalBytes,
    installedFixture.matting.modelFiles.reduce((sum, file) => sum + file.sizeBytes, 0) +
      mattingWorkflowSourceSize,
    '抠图总大小 = 3 个共享基础模型（无 6 步 LoRA）+ 工作流模板大小',
  );

  for (const entry of [
    installedFixture.qwen,
    installedFixture.sd15,
    installedFixture.flux,
    installedFixture.promptEdit,
    installedFixture.outpaint,
    installedFixture.textToImage,
    installedFixture.realrestorer,
    installedFixture.matting,
  ]) {
    await seedInstallDir({
      installDir: missingDir,
      pluginDir: entry.pluginDir,
      manifest: entry.manifest,
      modelFiles: entry.modelFiles,
      nodeFiles: entry.nodeFiles,
    });
  }
  const installed = await listPlugins({
    pluginsRoot: installedFixture.pluginsRoot,
    getSettings: () => missingSettings,
    log: quietLog,
  });
  assert.equal(installed.length, 8);
  const installedById = Object.fromEntries(installed.map((p) => [p.id, p]));
  for (const [id, expectedItems] of [
    [REAL_PLUGIN_ID, 6],
    [SD15_PLUGIN_ID, 2],
    [FLUX_PLUGIN_ID, 6],
    [PROMPT_EDIT_PLUGIN_ID, 5],
    [OUTPAINT_PLUGIN_ID, 6],
    [TEXT_TO_IMAGE_PLUGIN_ID, 5],
    [REALRESTORER_PLUGIN_ID, 30],
    [MATTING_PLUGIN_ID, 4],
  ]) {
    const status = installedById[id].installStatus;
    assert.equal(status.ok, true, `${id}: ok`);
    assert.equal(status.installed, true, `${id}: 已安装`);
    assert.deepEqual(status.missing, []);
    assert.equal(status.missingBytes, 0);
    assert.equal(status.items.length, expectedItems);
    assert.ok(status.items.every((item) => item.installed && item.status === 'installed'));
  }
});

test('共享模型 fixture 一致性：Qwen / 提示词修图 / 扩图 / 提示词画图 / 抠图的 3 个基础模型 + 前四者 6 步 LoRA size/sha/字节一致，八插件可同时 installed', async () => {
  const sharedPaths = EXPECTED_MODEL_PATHS.slice(0, 4);
  // 3 个基础模型（unet / 文本编码器 / VAE）由 5 个 Qwen 系列插件共享；6 步蒸馏 LoRA 仅前四个使用，抠图不带 LoRA。
  const groups = [
    {
      ids: [
        REAL_PLUGIN_ID,
        PROMPT_EDIT_PLUGIN_ID,
        OUTPAINT_PLUGIN_ID,
        TEXT_TO_IMAGE_PLUGIN_ID,
        MATTING_PLUGIN_ID,
      ],
      paths: EXPECTED_MODEL_PATHS.slice(0, 3),
    },
    {
      ids: [REAL_PLUGIN_ID, PROMPT_EDIT_PLUGIN_ID, OUTPAINT_PLUGIN_ID, TEXT_TO_IMAGE_PLUGIN_ID],
      paths: [EXPECTED_MODEL_PATHS[3]],
    },
  ];
  for (const { ids: sharedIds, paths } of groups) {
    for (const relPath of paths) {
      const rows = sharedIds.map((id) => {
        const entry = installedFixture.plugins[id];
        assert.ok(entry, `fixture 应包含 ${id}`);
        const model = entry.manifest.install.models.find((m) => m.path === relPath);
        const file = entry.modelFiles.find((f) => f.path === relPath);
        assert.ok(model, `${id} 应声明共享模型 ${relPath}`);
        assert.ok(file, `${id} 的 modelFiles 应包含 ${relPath}`);
        return { id, model, file };
      });
      const [ref, ...rest] = rows;
      for (const row of rest) {
        assert.equal(row.model.sizeBytes, ref.model.sizeBytes, `${row.id} 共享模型大小应一致：${relPath}`);
        assert.equal(row.model.sha256, ref.model.sha256, `${row.id} 共享模型 sha256 应一致：${relPath}`);
        assert.equal(row.model.url, ref.model.url, `${row.id} 共享模型 URL 应一致：${relPath}`);
        assert.equal(row.model.kind, ref.model.kind);
        assert.ok(row.file.content.equals(ref.file.content), `${row.id} 共享模型假内容应逐字节一致：${relPath}`);
      }
      // seed 之后磁盘文件必须仍是所有插件共同声明的那一份内容（后写入的共享路径不能覆盖成别的内容）
      const onDisk = await fs.readFile(
        path.join(installedFixture.installDir, ...relPath.split('/')),
      );
      assert.ok(onDisk.equals(ref.file.content), `installDir 中共享文件应与 manifest 一致：${relPath}`);
      assert.equal(onDisk.length, ref.model.sizeBytes);
      assert.equal(sha256Hex(onDisk), ref.model.sha256);
    }
  }
  // 抠图只声明 3 个基础模型 + 工作流，不应带 6 步蒸馏 LoRA。
  assert.deepEqual(
    installedFixture.matting.manifest.install.models.map((model) => model.path),
    EXPECTED_MODEL_PATHS.slice(0, 3),
  );
  assert.equal(
    installedFixture.matting.manifest.install.models.some((model) => model.kind === 'lora'),
    false,
  );
  // 只应写一份共享模型文件（而不是按插件重复/覆盖）。
  const sharedDiskFiles = await Promise.all(
    sharedPaths.map((relPath) =>
      fs.stat(path.join(installedFixture.installDir, ...relPath.split('/'))).then((st) => st.size),
    ),
  );
  assert.deepEqual(
    sharedDiskFiles,
    sharedPaths.map((relPath) => {
      const model = installedFixture.qwen.manifest.install.models.find((m) => m.path === relPath);
      return model.sizeBytes;
    }),
  );
  const list = await listPlugins({
    pluginsRoot: installedFixture.pluginsRoot,
    getSettings: () => settingsForInstalled(),
    log: quietLog,
  });
  assert.equal(list.length, 8);
  assert.deepEqual(
    list.map((p) => [p.id, p.installStatus.ok, p.installStatus.installed, p.installStatus.missing.length]),
    REAL_PLUGIN_IDS.map((id) => [id, true, true, 0]),
    '八个插件应能在同一个 installDir 中同时处于 installed 状态（共享路径不互相覆盖）',
  );
});

test('runPlugin 新增 3 插件：安装缺失分别 5 / 6 / 5 项拒跑；完整后进入 provider 校验；T2I 仍要求 request.image', async () => {
  const missingDir = path.join(installedFixture.tmp, 'empty-install-new-plugins');
  const missingSettings = {
    models: [],
    comfyuiConfigs: [],
    localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir: missingDir },
  };
  const cases = [
    {
      id: PROMPT_EDIT_PLUGIN_ID,
      missing: 5,
      kinds: ['model', 'model', 'model', 'model', 'workflow'],
      workflowId: 'qwen-image-2.1-prompt-edit-api',
    },
    {
      id: OUTPAINT_PLUGIN_ID,
      missing: 6,
      kinds: ['model', 'model', 'model', 'model', 'model', 'workflow'],
      workflowId: 'qwen-image-2.1-outpaint-api',
    },
    {
      id: TEXT_TO_IMAGE_PLUGIN_ID,
      missing: 5,
      kinds: ['model', 'model', 'model', 'model', 'workflow'],
      workflowId: 'qwen-image-2.1-text-to-image-api',
    },
  ];
  for (const item of cases) {
    const checked = await checkPluginInstall({
      pluginsRoot: installedFixture.pluginsRoot,
      pluginId: item.id,
      getSettings: () => missingSettings,
    });
    assert.equal(checked.ok, true, `${item.id}: check ok`);
    assert.equal(checked.installed, false);
    assert.equal(checked.missing.length, item.missing, `${item.id} 缺失数`);
    assert.equal(checked.items.length, item.missing);
    assert.equal(checked.missingBytes, checked.totalBytes);
    assert.equal(checked.canInstall, true);
    assert.deepEqual(
      checked.missing.map((x) => x.kind),
      item.kinds,
      `${item.id} 缺失项顺序`,
    );
    assert.equal(checked.missing.at(-1).id, item.workflowId);

    const run = await runPlugin({
      pluginsRoot: installedFixture.pluginsRoot,
      getSettings: () => missingSettings,
      request: {
        pluginId: item.id,
        image: IMAGE,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
      },
      log: quietLog,
    });
    assert.equal(run.ok, false, `${item.id}: 空安装目录应拒跑`);
    assert.match(run.error, /插件安装不完整/);
    assert.match(run.error, new RegExp(`缺少 ${item.missing} 项`));
    assert.match(run.error, /安装检查/);

    // 安装完整但本地 ComfyUI 未填地址 → 通过安装门槛，进入 provider 配置校验（三个插件都不需要遮罩）
    const cfg = await runPlugin({
      pluginsRoot: installedFixture.pluginsRoot,
      getSettings: () => settingsForInstalled({ localComfyui: { enabled: true, baseUrl: '   ', installDir: installedFixture.installDir } }),
      request: {
        pluginId: item.id,
        image: IMAGE,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
      },
      log: quietLog,
    });
    assert.equal(cfg.ok, false, `${item.id}: baseUrl 为空应报配置错误`);
    assert.match(cfg.error, /本地 ComfyUI 未填写地址/);
    assert.doesNotMatch(cfg.error, /安装不完整|需要先涂抹|需要先提供遮罩/);
  }

  // 通用宿主仍强制 request.image（即使 T2I 工作流不引用 image_name）：缺失时给出可读输入错误且不进入 provider。
  const noImage = await runPlugin({
    pluginsRoot: installedFixture.pluginsRoot,
    getSettings: () => settingsForInstalled(),
    request: {
      pluginId: TEXT_TO_IMAGE_PLUGIN_ID,
      prompt: 'a red fox in snow',
      provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
    },
    log: quietLog,
  });
  assert.equal(noImage.ok, false);
  assert.match(noImage.error, /输入图片/);
});

test('runPlugin 真实插件：ENABLED=false 先于安装检查拒跑；缺失安装目录/模型时报安装不完整；完整后才进入 provider 校验', async () => {
  // 1) 禁用：即使没有 installDir 也先报「已禁用」
  const disabledNoDir = await runPlugin({
    pluginsRoot: PLUGINS_ROOT,
    getSettings: () => ({ pluginSettings: { [REAL_PLUGIN_ID]: { enabled: false } } }),
    request: { pluginId: REAL_PLUGIN_ID, image: IMAGE, provider: { kind: 'comfyui', id: 'local' } },
    log: quietLog,
  });
  assert.equal(disabledNoDir.ok, false);
  assert.match(disabledNoDir.error, /已禁用/);
  assert.match(disabledNoDir.error, /插件配置/);
  assert.doesNotMatch(disabledNoDir.error, /安装/);

  // 2) 未填 installDir：安装检查失败，可读错误
  const noDir = await runPlugin({
    pluginsRoot: installedFixture.pluginsRoot,
    getSettings: () => ({
      localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir: '' },
    }),
    request: { pluginId: REAL_PLUGIN_ID, image: IMAGE, provider: { kind: 'comfyui', id: 'local' } },
    log: quietLog,
  });
  assert.equal(noDir.ok, false);
  assert.match(noDir.error, /尚未填写本地 ComfyUI 安装目录/);
  assert.doesNotMatch(noDir.error, /已禁用/);

  // 3) 安装不完整：把一个模型截断（大小不符）→ 缺少 1 项
  const firstModel = installedFixture.manifest.install.models[0];
  const firstTarget = path.join(installedFixture.installDir, ...firstModel.path.split('/'));
  const savedContent = await fs.readFile(firstTarget);
  try {
    await fs.writeFile(firstTarget, savedContent.subarray(0, Math.max(1, savedContent.length - 10)));
    const incomplete = await runQwen();
    assert.equal(incomplete.ok, false);
    assert.match(incomplete.error, /插件安装不完整/);
    assert.match(incomplete.error, /缺少 1 项/);
    assert.match(incomplete.error, /安装检查/);
    // list/check 给出同一缺失项
    const checked = await checkPluginInstall({
      pluginsRoot: installedFixture.pluginsRoot,
      pluginId: REAL_PLUGIN_ID,
      getSettings: () => settingsForInstalled(),
    });
    assert.equal(checked.ok, true);
    assert.equal(checked.installed, false);
    assert.equal(checked.missing.length, 1);
    assert.equal(checked.missing[0].id, firstModel.id);
  } finally {
    await fs.writeFile(firstTarget, savedContent);
  }

  // 4) 安装恢复完整 → 进入 provider 校验（本地 ComfyUI 启用但未填地址）
  const cfgError = await runQwen(
    {},
    settingsForInstalled({
      localComfyui: {
        enabled: true,
        baseUrl: '   ',
        installDir: installedFixture.installDir,
      },
    }),
  );
  assert.equal(cfgError.ok, false);
  assert.match(cfgError.error, /本地 ComfyUI 未填写地址/);
  assert.doesNotMatch(cfgError.error, /安装不完整/);
});

test('安装目录被删且设置仍指向它：list/check 报缺失 6（ok:true 不上抛），runPlugin 报安装不完整；重新 seed 后恢复', async () => {
  const fixture = await createQwenPluginFixture({ seed: true });
  try {
    const settings = {
      localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir: fixture.installDir },
    };
    const getSettings = () => settings;
    let list = await listPlugins({ pluginsRoot: fixture.pluginsRoot, getSettings, log: quietLog });
    assert.equal(list[0].installStatus.installed, true);

    // 删除整个 installDir（mv 走以便观察设置仍指向原绝对路径）
    const moved = `${fixture.installDir}-moved`;
    await fs.rename(fixture.installDir, moved);

    list = await listPlugins({ pluginsRoot: fixture.pluginsRoot, getSettings, log: quietLog });
    const status = list[0].installStatus;
    assert.equal(status.ok, true, '目录不存在时 evaluate 仍返回 ok:true（按缺失项报告）');
    assert.equal(status.applicable, true);
    assert.equal(status.installed, false);
    assert.equal(status.missing.length, 6);
    assert.equal(status.installDir, path.resolve(fixture.installDir));
    assert.ok(status.missing.every((item) => item.missingReason === '文件不存在'));

    const checked = await checkPluginInstall({
      pluginsRoot: fixture.pluginsRoot,
      pluginId: REAL_PLUGIN_ID,
      getSettings,
    });
    assert.equal(checked.ok, true);
    assert.equal(checked.installed, false);
    assert.equal(checked.missing.length, 6);

    const run = await runPlugin({
      pluginsRoot: fixture.pluginsRoot,
      getSettings,
      request: {
        pluginId: REAL_PLUGIN_ID,
        image: IMAGE,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
      },
      log: quietLog,
    });
    assert.equal(run.ok, false);
    assert.match(run.error, /插件安装不完整/);
    assert.match(run.error, /缺少 6 项/);

    // 重新写入安装目录后恢复
    await seedInstallDir({
      installDir: fixture.installDir,
      pluginDir: fixture.pluginDir,
      manifest: fixture.manifest,
      modelFiles: fixture.modelFiles,
    });
    list = await listPlugins({ pluginsRoot: fixture.pluginsRoot, getSettings, log: quietLog });
    assert.equal(list[0].installStatus.installed, true);
  } finally {
    await fixture.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 真实 SD 1.5 Inpainting 插件：安装门槛 / 遮罩要求 / options 合并优先级
// ---------------------------------------------------------------------------

test('runPlugin 真实 SD 插件：安装缺失（1 模型 + 1 工作流 → 缺少 2 项）拒跑；无遮罩可读错误；完整安装后进入 provider 校验', async () => {
  const fixture = await createSd15PluginFixture({ seed: false });
  try {
    const settingsFor = (overrides = {}) => ({
      models: [],
      comfyuiConfigs: [],
      pluginSettings: { [SD15_PLUGIN_ID]: { enabled: true } },
      localComfyui: {
        enabled: true,
        baseUrl: 'http://127.0.0.1:9',
        installDir: fixture.installDir,
        ...overrides,
      },
    });
    const runWith = (settings = settingsFor(), requestOverrides = {}) =>
      runPlugin({
        pluginsRoot: fixture.pluginsRoot,
        getSettings: () => settings,
        request: {
          pluginId: SD15_PLUGIN_ID,
          image: IMAGE,
          mask: MASK,
          prompt: 'sd15 test prompt',
          provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
          ...requestOverrides,
        },
        log: quietLog,
      });

    // 1) 目录为空（尚未下载）：SD 只缺 1 个 checkpoint + 1 个工作流（共 2 项）
    const before = await checkPluginInstall({
      pluginsRoot: fixture.pluginsRoot,
      pluginId: SD15_PLUGIN_ID,
      getSettings: () => settingsFor(),
    });
    assert.equal(before.ok, true);
    assert.equal(before.installed, false);
    assert.equal(before.missing.length, 2);
    assert.deepEqual(
      before.missing.map((item) => item.kind),
      ['model', 'workflow'],
    );
    assert.equal(before.missing[0].id, 'sd15-inpainting-checkpoint');
    assert.equal(before.missing[0].target, 'models/checkpoints/sd-v1-5-inpainting.ckpt');
    assert.equal(before.missing[1].id, 'sd15-inpainting-api-workflow');
    assert.equal(
      before.missing[1].target,
      'user/default/workflows/moguya/sd15-inpainting.api.json',
    );
    assert.equal(before.missingBytes, before.totalBytes);
    assert.equal(before.canInstall, true);

    let res = await runWith();
    assert.equal(res.ok, false);
    assert.match(res.error, /插件安装不完整/);
    assert.match(res.error, /缺少 2 项/);
    assert.match(res.error, /安装检查/);

    // 2) 写入 1 个模型 + 工作流后 installed；listPlugins 的 SD installStatus 同步为已安装
    await seedInstallDir({
      installDir: fixture.installDir,
      pluginDir: fixture.pluginDir,
      manifest: fixture.manifest,
      modelFiles: fixture.modelFiles,
    });
    const after = await checkPluginInstall({
      pluginsRoot: fixture.pluginsRoot,
      pluginId: SD15_PLUGIN_ID,
      getSettings: () => settingsFor(),
    });
    assert.equal(after.ok, true);
    assert.equal(after.installed, true);
    assert.deepEqual(after.missing, []);
    assert.equal(after.missingBytes, 0);
    assert.equal(after.items.length, 2);
    assert.ok(after.items.every((item) => item.installed && item.status === 'installed'));
    const list = await listPlugins({
      pluginsRoot: fixture.pluginsRoot,
      getSettings: () => settingsFor(),
      log: quietLog,
    });
    assert.equal(list.length, 1);
    assert.equal(list[0].id, SD15_PLUGIN_ID);
    assert.equal(list[0].installStatus.installed, true);
    assert.equal(list[0].installStatus.items.length, 2);

    // 3) 安装完整但请求没有遮罩：SD 插件先给出可读错误（不会发起 ComfyUI 请求）
    res = await runWith(settingsFor(), { mask: undefined });
    assert.equal(res.ok, false);
    assert.match(res.error, /SD 1\.5 Inpainting/);
    assert.match(res.error, /需要先涂抹/);
    assert.match(res.error, /水印/);

    // 4) 有遮罩但本地 ComfyUI 启用未填地址 → 安装门槛通过，进入 provider 配置校验
    res = await runWith(settingsFor({ baseUrl: '   ' }));
    assert.equal(res.ok, false);
    assert.match(res.error, /本地 ComfyUI 未填写地址/);
    assert.doesNotMatch(res.error, /安装不完整/);
  } finally {
    await fixture.cleanup();
  }
});

test('runPlugin 真实 SD 插件 options 合并优先级：manifest.defaults(20/7.5/1) < pluginSettings < request.options；固定 checkpoint 不查 /object_info、不受 defaultCheckpoint 影响', async () => {
  const mock = await startMockComfyUi();
  try {
    const settingsFor = (pluginSettings = {}) =>
      settingsForInstalled({
        localComfyui: {
          enabled: true,
          baseUrl: mock.baseUrl,
          installDir: installedFixture.installDir,
          // 固定 checkpoint 的 SD 工作流不应受连接默认值影响
          defaultCheckpoint: 'connection-default-should-not-be-used.safetensors',
        },
        pluginSettings: { [SD15_PLUGIN_ID]: { enabled: true, ...pluginSettings } },
      });
    const workflowAt = (index) => mock.state.promptCalls[index].workflow;

    // 1) 只给 seed：steps/cfg/denoise 来自 manifest.defaults（20 / 7.5 / 1），而非 provider 兜底 24 / 7
    const fromManifest = await runSd(
      { options: { seed: 20250301, timeoutMs: 10_000 } },
      settingsFor(),
    );
    assert.equal(fromManifest.ok, true, fromManifest.ok ? '' : fromManifest.error);
    assert.equal(fromManifest.meta.pluginId, SD15_PLUGIN_ID);
    assert.equal(fromManifest.meta.variant, 'sd15-inpainting');
    assert.equal(fromManifest.meta.modelRepo, 'runwayml/stable-diffusion-inpainting');
    assert.equal(fromManifest.meta.preserveSize, true, 'manifest.defaults.preserveSize 默认 true');
    assert.equal(fromManifest.meta.width, 32);
    assert.equal(fromManifest.meta.height, 24);
    let wf = workflowAt(0);
    assert.equal(wf['7'].inputs.steps, 20);
    assert.equal(wf['7'].inputs.cfg, 7.5);
    assert.equal(wf['7'].inputs.denoise, 1);
    assert.equal(wf['7'].inputs.seed, 20250301);
    assert.equal(wf['5'].inputs.text, SD15_DEFAULT_PROMPT);
    assert.equal(wf['6'].inputs.text, SD15_DEFAULT_NEGATIVE);
    assert.equal(wf['1'].inputs.ckpt_name, SD15_CHECKPOINT_FILE);
    assert.equal(mock.state.checkpointCalls.length, 0, '固定 checkpoint 不应查询 /object_info');
    assert.equal(
      mock.state.requests.some((r) => r.path.includes('object_info')),
      false,
      '请求记录中不应出现 /object_info',
    );
    assert.equal(fromManifest.meta.checkpoint, '', '未动态解析 checkpoint 时 meta.checkpoint 为空');

    // 2) pluginSettings 的 prompt/negativePrompt/steps/cfg/denoise 覆盖 manifest 默认值
    const settings = settingsFor({
      prompt: 'settings sd15 prompt',
      negativePrompt: 'settings sd15 negative',
      steps: 13,
      cfg: 5.5,
      denoise: 0.75,
    });
    const fromSettings = await runSd(
      { options: { seed: 20250301, timeoutMs: 10_000 } },
      settings,
    );
    assert.equal(fromSettings.ok, true, fromSettings.ok ? '' : fromSettings.error);
    wf = workflowAt(1);
    assert.equal(wf['7'].inputs.steps, 13, 'pluginSettings.steps 应覆盖 manifest.defaults.steps=20');
    assert.equal(wf['7'].inputs.cfg, 5.5);
    assert.equal(wf['7'].inputs.denoise, 0.75);
    assert.equal(wf['5'].inputs.text, 'settings sd15 prompt');
    assert.equal(wf['6'].inputs.text, 'settings sd15 negative');
    assert.equal(wf['1'].inputs.ckpt_name, SD15_CHECKPOINT_FILE);
    assert.equal(mock.state.checkpointCalls.length, 0);

    // 3) request.options 覆盖 pluginSettings 与 manifest：steps=8、cfg=6.25、denoise=0.65；
    //    请求里的 checkpoint 对固定 ckpt_name 的工作流同样不生效
    const requestWins = await runSd(
      {
        prompt: 'request sd15 prompt',
        negativePrompt: 'request sd15 negative',
        options: {
          seed: 20250302,
          steps: 8,
          cfg: 6.25,
          denoise: 0.65,
          checkpoint: 'request-checkpoint-should-not-be-used.safetensors',
          timeoutMs: 10_000,
        },
      },
      settings,
    );
    assert.equal(requestWins.ok, true, requestWins.ok ? '' : requestWins.error);
    wf = workflowAt(2);
    assert.equal(wf['7'].inputs.steps, 8, 'request.options.steps 应覆盖 pluginSettings 的 13');
    assert.equal(wf['7'].inputs.cfg, 6.25);
    assert.equal(wf['7'].inputs.denoise, 0.65);
    assert.equal(wf['7'].inputs.seed, 20250302);
    assert.equal(wf['5'].inputs.text, 'request sd15 prompt');
    assert.equal(wf['6'].inputs.text, 'request sd15 negative');
    assert.equal(
      wf['1'].inputs.ckpt_name,
      SD15_CHECKPOINT_FILE,
      '固定 checkpoint 不受 request checkpoint / defaultCheckpoint 影响',
    );
    assert.equal(mock.state.checkpointCalls.length, 0, '任何一层都不应触发 /object_info');
    assert.equal(
      mock.state.requests.some((r) => r.path.includes('object_info')),
      false,
    );
    assert.equal(mock.state.promptCalls.length, 3);
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// 真实 FLUX.1 Fill Dev 插件：安装门槛 / 缺失单个模型 / 遮罩要求
// ---------------------------------------------------------------------------

test('runPlugin 真实 FLUX 插件：缺失 6 项拒跑；缺 1 个模型时 installStatus 缺失 1 并拒跑；无遮罩可读错误；完整后进入 provider 校验', async () => {
  const fixture = await createFluxPluginFixture({ seed: false });
  try {
    const settingsFor = (overrides = {}) => ({
      models: [],
      comfyuiConfigs: [],
      pluginSettings: { [FLUX_PLUGIN_ID]: { enabled: true } },
      localComfyui: {
        enabled: true,
        baseUrl: 'http://127.0.0.1:9',
        installDir: fixture.installDir,
        ...overrides,
      },
    });
    const runWith = (settings = settingsFor(), requestOverrides = {}) =>
      runPlugin({
        pluginsRoot: fixture.pluginsRoot,
        getSettings: () => settings,
        request: {
          pluginId: FLUX_PLUGIN_ID,
          image: IMAGE,
          mask: MASK,
          prompt: 'flux test prompt',
          provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
          ...requestOverrides,
        },
        log: quietLog,
      });
    const check = () =>
      checkPluginInstall({
        pluginsRoot: fixture.pluginsRoot,
        pluginId: FLUX_PLUGIN_ID,
        getSettings: () => settingsFor(),
      });
    const seed = () =>
      seedInstallDir({
        installDir: fixture.installDir,
        pluginDir: fixture.pluginDir,
        manifest: fixture.manifest,
        modelFiles: fixture.modelFiles,
      });

    // 1) 空目录：5 个模型/LoRA + 1 个工作流全部缺失（共 6 项）
    const before = await check();
    assert.equal(before.ok, true);
    assert.equal(before.installed, false);
    assert.equal(before.missing.length, 6);
    assert.equal(before.items.length, 6);
    assert.deepEqual(
      before.missing.map((item) => item.kind),
      ['model', 'model', 'model', 'model', 'model', 'workflow'],
    );
    assert.deepEqual(
      before.missing.map((item) => item.id),
      [...FLUX_MODEL_IDS, 'flux1-fill-dev-api-workflow'],
    );
    assert.deepEqual(
      before.missing.map((item) => item.target),
      [...FLUX_MODEL_PATHS, FLUX_WORKFLOW_TARGET],
    );
    assert.equal(before.missingBytes, before.totalBytes);
    assert.equal(before.canInstall, true);

    let res = await runWith();
    assert.equal(res.ok, false);
    assert.match(res.error, /插件安装不完整/);
    assert.match(res.error, /缺少 6 项/);
    assert.match(res.error, /安装检查/);

    // 2) 写入 5 个模型/LoRA 与工作流后 installed；listPlugins 合并到 FLUX 的 installStatus
    await seed();
    const after = await check();
    assert.equal(after.ok, true);
    assert.equal(after.installed, true);
    assert.deepEqual(after.missing, []);
    assert.equal(after.missingBytes, 0);
    assert.equal(after.items.length, 6);
    assert.ok(after.items.every((item) => item.installed && item.status === 'installed'));
    const list = await listPlugins({
      pluginsRoot: fixture.pluginsRoot,
      getSettings: () => settingsFor(),
      log: quietLog,
    });
    assert.equal(list.length, 1);
    assert.equal(list[0].id, FLUX_PLUGIN_ID);
    assert.equal(list[0].installStatus.installed, true);
    assert.equal(list[0].installStatus.items.length, 6);
    assert.equal(list[0].installStatus.missing.length, 0);

    // 3) 只缺 LoRA 一个模型：installStatus/missing 精确指向该模型，runPlugin 以缺少 1 项拒跑
    const loraModel = fixture.manifest.install.models.find((m) => m.kind === 'lora');
    assert.ok(loraModel);
    const loraFile = fixture.modelFiles.find((file) => file.path === loraModel.path);
    const loraTarget = path.join(fixture.installDir, ...loraModel.path.split('/'));
    await fs.rm(loraTarget);
    const missingOne = await check();
    assert.equal(missingOne.ok, true);
    assert.equal(missingOne.installed, false);
    assert.equal(missingOne.missing.length, 1, '只应把被删除的 LoRA 计为缺失');
    assert.equal(missingOne.missing[0].id, 'flux1-object-removal-lora');
    assert.equal(missingOne.missing[0].kind, 'model');
    assert.equal(missingOne.missing[0].target, loraModel.path);
    assert.match(missingOne.missing[0].missingReason, /文件不存在/);
    assert.equal(missingOne.missingBytes, loraFile.sizeBytes);
    const listMissingOne = await listPlugins({
      pluginsRoot: fixture.pluginsRoot,
      getSettings: () => settingsFor(),
      log: quietLog,
    });
    assert.equal(listMissingOne[0].installStatus.installed, false);
    assert.equal(listMissingOne[0].installStatus.missing.length, 1);
    assert.equal(listMissingOne[0].installStatus.missing[0].id, 'flux1-object-removal-lora');
    res = await runWith();
    assert.equal(res.ok, false);
    assert.match(res.error, /插件安装不完整/);
    assert.match(res.error, /缺少 1 项/);
    await seed();
    assert.equal((await check()).installed, true, '重新写入缺失 LoRA 后恢复已安装');

    // 4) 安装完整但请求没有遮罩：FLUX 插件给出可读错误（不会进入 provider 配置校验）
    res = await runWith(settingsFor(), { mask: undefined });
    assert.equal(res.ok, false);
    assert.match(res.error, /FLUX\.1 Fill Dev 需要先涂抹要重绘的水印\/杂物\/物体区域/);
    assert.doesNotMatch(res.error, /本地 ComfyUI/);

    // 5) 有遮罩但本地 ComfyUI 启用未填地址 → 安装门槛通过，进入 provider 配置校验
    res = await runWith(settingsFor({ baseUrl: '   ' }));
    assert.equal(res.ok, false);
    assert.match(res.error, /本地 ComfyUI 未填写地址/);
    assert.doesNotMatch(res.error, /安装不完整/);
  } finally {
    await fixture.cleanup();
  }
});

test('runPlugin options 通用合并优先级（探针 fixture，Qwen/FLUX 形状的 6/1/1 默认值 + guidance/loraStrength 透传）：manifest.defaults < pluginSettings 默认 < request.options', async () => {
  const tmp = await makeTempDir('moguya-options-fixture-');
  const pluginsRoot = path.join(tmp, 'plugins');
  try {
    await writeComfyFixturePlugin({
      pluginsRoot,
      id: 'fixture-options',
      manifest: {
        defaults: {
          prompt: 'fixture default prompt',
          negativePrompt: 'fixture default negative',
          preserveSize: true,
          brushSize: 77,
          steps: 6,
          cfg: 1,
          denoise: 1,
          guidance: 30,
          loraStrength: 1,
        },
      },
      entrySource: `export async function execute(ctx) {
  return {
    image: ctx.image,
    providerMeta: {
      seenOptions: ctx.options,
      seenDefaults: ctx.defaults,
      seenPrompt: ctx.prompt,
      seenNegativePrompt: ctx.negativePrompt,
    },
  };
}
`,
    });
    const settingsFor = (pluginSettings = {}) => ({
      models: [],
      comfyuiConfigs: [{ id: 'probe-comfy', name: 'Probe ComfyUI', baseUrl: 'http://127.0.0.1:9' }],
      pluginSettings: { 'fixture-options': { enabled: true, ...pluginSettings } },
    });
    const runProbe = (settings, requestOverrides = {}) =>
      runPlugin({
        pluginsRoot,
        getSettings: () => settings,
        request: {
          pluginId: 'fixture-options',
          image: IMAGE,
          provider: { kind: 'comfyui', id: 'probe-comfy' },
          ...requestOverrides,
        },
        log: quietLog,
      });

    // 1) 只有 manifest.defaults：6/1/1 以及 prompt/negativePrompt/brushSize/preserveSize 都在 options 里
    const base = await runProbe(settingsFor());
    assert.equal(base.ok, true, base.ok ? '' : base.error);
    assert.equal(base.meta.seenOptions.steps, 6);
    assert.equal(base.meta.seenOptions.cfg, 1);
    assert.equal(base.meta.seenOptions.denoise, 1);
    assert.equal(base.meta.seenOptions.brushSize, 77);
    assert.equal(base.meta.seenOptions.preserveSize, true);
    assert.equal(base.meta.seenOptions.prompt, 'fixture default prompt');
    assert.equal(base.meta.seenOptions.negativePrompt, 'fixture default negative');
    assert.equal(base.meta.seenOptions.guidance, 30, 'manifest.defaults 的 guidance 原样进入 options');
    assert.equal(base.meta.seenOptions.loraStrength, 1, 'manifest.defaults 的 loraStrength 原样进入 options');
    assert.equal(base.meta.seenPrompt, 'fixture default prompt');
    assert.equal(base.meta.seenNegativePrompt, 'fixture default negative');
    assert.equal(base.meta.seenDefaults.steps, 6, 'ctx.defaults 仍是 manifest 默认值');
    assert.equal(base.meta.seenDefaults.guidance, 30);

    // 2) pluginSettings 默认值覆盖 manifest 默认值
    const fromSettings = await runProbe(
      settingsFor({
        prompt: 'settings prompt',
        negativePrompt: 'settings negative',
        steps: 13,
        cfg: 5.5,
        denoise: 0.75,
        preserveSize: false,
      }),
    );
    assert.equal(fromSettings.ok, true, fromSettings.ok ? '' : fromSettings.error);
    assert.equal(fromSettings.meta.seenOptions.steps, 13, 'pluginSettings.steps 覆盖 manifest.defaults.steps');
    assert.equal(fromSettings.meta.seenOptions.cfg, 5.5);
    assert.equal(fromSettings.meta.seenOptions.denoise, 0.75);
    assert.equal(fromSettings.meta.seenOptions.preserveSize, false);
    assert.equal(fromSettings.meta.seenOptions.brushSize, 77, 'pluginSettings 未提供的字段仍取 manifest 默认');
    assert.equal(fromSettings.meta.seenOptions.prompt, 'settings prompt');
    assert.equal(fromSettings.meta.seenOptions.negativePrompt, 'settings negative');
    assert.equal(fromSettings.meta.seenPrompt, 'settings prompt');
    assert.equal(fromSettings.meta.seenNegativePrompt, 'settings negative');

    // 3) request.options 覆盖 pluginSettings 与 manifest；request prompt/negativePrompt 优先
    const fromRequest = await runProbe(
      settingsFor({ steps: 13, cfg: 5.5, denoise: 0.75, prompt: 'settings prompt' }),
      {
        prompt: 'request prompt',
        negativePrompt: 'request negative',
        options: {
          steps: 8,
          cfg: 6.25,
          denoise: 0.65,
          seed: 42,
          guidance: 99,
          loraStrength: 0.1,
          timeoutMs: 5_000,
        },
      },
    );
    assert.equal(fromRequest.ok, true, fromRequest.ok ? '' : fromRequest.error);
    assert.equal(fromRequest.meta.seenOptions.steps, 8, 'request.options.steps 覆盖 pluginSettings 的 13');
    assert.equal(fromRequest.meta.seenOptions.cfg, 6.25);
    assert.equal(fromRequest.meta.seenOptions.denoise, 0.65);
    assert.equal(fromRequest.meta.seenOptions.seed, 42);
    assert.equal(fromRequest.meta.seenOptions.timeoutMs, 5_000);
    assert.equal(fromRequest.meta.seenOptions.guidance, 99);
    assert.equal(fromRequest.meta.seenOptions.loraStrength, 0.1);
    assert.equal(fromRequest.meta.seenPrompt, 'request prompt');
    assert.equal(fromRequest.meta.seenNegativePrompt, 'request negative');
    assert.equal(fromRequest.meta.seenDefaults.steps, 6, 'ctx.defaults 不随覆盖变化');
    assert.equal(fromRequest.meta.seenDefaults.guidance, 30, 'ctx.defaults 保持 manifest 原始 guidance');
  } finally {
    await cleanupTempDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// appInfo：版本范围 / 兼容性计算
// ---------------------------------------------------------------------------

test('appInfo：satisfiesVersionRange 支持常见范围，checkPluginCompatibility 计算宿主版本与 pluginApi 兼容性', () => {
  assert.match(APP_VERSION, /^\d+\.\d+\.\d+/);
  assert.equal(APP_VERSION, '0.2.0');
  assert.equal(PLUGIN_API_VERSION, 1);

  for (const range of ['>=0.1.0 <0.3.0', '^0.2.0', '~0.2.0', '0.2.x', '*', '']) {
    assert.equal(
      satisfiesVersionRange(APP_VERSION, range),
      true,
      `范围 ${JSON.stringify(range)} 应匹配当前宿主 ${APP_VERSION}`,
    );
  }
  for (const range of ['>=9.0.0', '<0.1.0', '>=0.1.0 <0.2.0', '0.1.x', '^0.1.0', '~0.1.0']) {
    assert.equal(satisfiesVersionRange(APP_VERSION, range), false, `范围 ${range} 不应匹配 ${APP_VERSION}`);
  }
  assert.equal(satisfiesVersionRange('0.2.0', '>=0.1.0 <0.2.0'), false);
  assert.equal(satisfiesVersionRange('0.2.0', '^0.1.0'), false);
  assert.equal(satisfiesVersionRange('0.1.3', '>=9.0.0 || >=0.1.0 <0.2.0'), true, '|| 备选范围');
  assert.equal(satisfiesVersionRange('not-a-version', '*'), false, '无法解析的版本不兼容');

  const ok = checkPluginCompatibility({ engines: { app: '>=0.1.0 <0.3.0', pluginApi: 1 } });
  assert.equal(ok.supported, true);
  assert.equal(ok.range, '>=0.1.0 <0.3.0');
  assert.equal(ok.currentAppVersion, APP_VERSION);
  assert.equal(ok.pluginApiVersion, 1);
  assert.equal(ok.pluginApiSupported, true);
  assert.equal('reason' in ok, false);

  const noEngines = checkPluginCompatibility({});
  assert.equal(noEngines.supported, true);
  assert.equal(noEngines.range, '*');
  assert.equal('pluginApiVersion' in noEngines, false);

  const futureApp = checkPluginCompatibility({ engines: { app: '>=9.0.0', pluginApi: 1 } });
  assert.equal(futureApp.supported, false);
  assert.match(futureApp.reason, />=9\.0\.0/);
  assert.match(futureApp.reason, new RegExp(APP_VERSION.replace(/\./g, '\\.')));

  const futureApi = checkPluginCompatibility({ engines: { app: '>=0.1.0 <0.3.0', pluginApi: 99 } });
  assert.equal(futureApi.supported, false);
  assert.equal(futureApi.pluginApiSupported, false);
  assert.equal(futureApi.pluginApiVersion, 99);
  assert.equal(futureApi.range, '>=0.1.0 <0.3.0');
  assert.match(futureApi.reason, /插件 API v99/);
  assert.match(futureApi.reason, /v1/);
});

// ---------------------------------------------------------------------------
// 非法插件（临时 plugins 目录）
// ---------------------------------------------------------------------------

test('非法插件（不支持的 provider / 越界 entry 与 workflow / 目录不符 / 缺入口 / 坏 JSON）不会被列出或执行', async () => {
  const tmp = await makeTempDir('moguya-plugins-');
  const pluginsRoot = path.join(tmp, 'plugins');
  const executedMarker = path.join(tmp, 'local-onnx-executed.txt');
  const escapedMarker = path.join(tmp, 'escaped-entry-executed.txt');
  const escapedEntry = path.join(tmp, 'escaped-entry.mjs');
  const outsideWorkflow = path.join(tmp, 'outside-workflow.json');

  try {
    await fs.mkdir(pluginsRoot, { recursive: true });

    // 合法插件：应被列出，作为对照组（显式声明 type）
    await writePluginFixture(
      pluginsRoot,
      'good-plugin',
      {
        id: 'good-plugin',
        name: '合法插件',
        version: '1.2.3',
        capability: 'image_edit',
        type: 'llm',
        providers: ['llm'],
        entry: 'index.mjs',
        defaults: { prompt: 'hello' },
      },
      DEFAULT_ENTRY,
    );

    // 非法 1：provider 含 local-onnx（入口若被执行会写 marker）
    await writePluginFixture(
      pluginsRoot,
      'local-onnx',
      {
        id: 'local-onnx',
        name: '本地 ONNX',
        capability: 'remove_watermark',
        type: 'llm',
        providers: ['local-onnx'],
        entry: 'index.mjs',
      },
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(executedMarker)}, 'executed');\nexport async function execute() { return { image: '' }; }\n`,
    );

    // 越界入口（写在 pluginsRoot 之外）
    await fs.writeFile(
      escapedEntry,
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(escapedMarker)}, 'executed');\nexport async function execute() { return { image: '' }; }\n`,
      'utf8',
    );
    await writePluginFixture(
      pluginsRoot,
      'escaping-entry',
      {
        id: 'escaping-entry',
        name: '越界入口',
        capability: 'remove_watermark',
        type: 'llm',
        providers: ['llm'],
        entry: '../escaped-entry.mjs',
      },
      null,
    );

    // 越界 workflow 文件（写在 pluginsRoot 之外，内容是合法 JSON）
    await fs.writeFile(
      outsideWorkflow,
      JSON.stringify({ '1': { class_type: 'SaveImage', inputs: {} } }),
      'utf8',
    );
    await writePluginFixture(
      pluginsRoot,
      'escaping-workflow',
      {
        id: 'escaping-workflow',
        name: '越界工作流',
        capability: 'remove_watermark',
        type: 'comfyui',
        providers: ['comfyui'],
        entry: 'index.mjs',
        workflow: '../outside-workflow.json',
      },
      DEFAULT_ENTRY,
    );

    // 其它应被跳过的插件
    await writePluginFixture(
      pluginsRoot,
      'missing-entry',
      {
        id: 'missing-entry',
        name: '缺入口',
        capability: 'remove_watermark',
        type: 'llm',
        providers: ['llm'],
        entry: 'nope.mjs',
      },
      null,
    );
    await writePluginFixture(
      pluginsRoot,
      'wrong-dir',
      {
        id: 'different-id',
        name: '目录名不符',
        capability: 'remove_watermark',
        type: 'llm',
        providers: ['llm'],
        entry: 'index.mjs',
      },
      DEFAULT_ENTRY,
    );
    await writePluginFixture(pluginsRoot, 'broken-json', '{ "id": "broken-json", ', null);
    await fs.writeFile(path.join(pluginsRoot, 'README.md'), 'not a plugin', 'utf8');

    const list = await listPlugins({ pluginsRoot, log: quietLog });
    assert.deepEqual(
      list.map((p) => p.id),
      ['good-plugin'],
      '只应列出合法插件',
    );
    assert.equal(list[0].defaults.prompt, 'hello');
    assert.equal(list[0].type, 'llm');

    const invalidCases = [
      ['local-onnx', /不允许的 provider/, 'local-onnx'],
      ['escaping-entry', /entry 必须位于插件目录内/, 'entry'],
      ['escaping-workflow', /workflow 必须位于插件目录内/, 'workflow'],
      ['missing-entry', /找不到入口文件/, '入口'],
      ['wrong-dir', /插件目录名必须与 id 一致/, '目录'],
      ['broken-json', /读取 plugin.json 失败/, 'plugin.json'],
    ];
    for (const [pluginId, pattern] of invalidCases) {
      const result = await runPlugin({
        pluginsRoot,
        getSettings: () => ({ models: [], comfyuiConfigs: [] }),
        request: { pluginId, image: IMAGE, provider: { kind: 'llm', id: 'x' } },
        log: quietLog,
      });
      assert.equal(result.ok, false, `${pluginId} 不应执行成功`);
      assert.equal(typeof result.error, 'string');
      assert.match(result.error, pattern, `${pluginId}: ${result.error}`);
    }
    // local-onnx 报错应说明允许的 provider
    const localOnnx = await runPlugin({
      pluginsRoot,
      getSettings: () => ({}),
      request: { pluginId: 'local-onnx', image: IMAGE, provider: { kind: 'llm', id: 'x' } },
      log: quietLog,
    });
    assert.match(localOnnx.error, /comfyui/);
    assert.match(localOnnx.error, /llm/);

    // 安全：非法入口的代码从未被 import/执行
    assert.equal(await pathExists(executedMarker), false, 'local-onnx 入口不应被执行');
    assert.equal(await pathExists(escapedMarker), false, '越界 entry 不应被执行');

    // 不存在的插件与非法 pluginId
    const missing = await runPlugin({
      pluginsRoot,
      getSettings: () => ({}),
      request: { pluginId: 'no-such-plugin', image: IMAGE, provider: { kind: 'llm', id: 'x' } },
      log: quietLog,
    });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /读取 plugin.json 失败/);

    for (const badId of ['../escaped-entry', 'UPPER_CASE', '', 'a/b']) {
      const result = await runPlugin({
        pluginsRoot,
        getSettings: () => ({}),
        request: { pluginId: badId, image: IMAGE, provider: { kind: 'llm', id: 'x' } },
        log: quietLog,
      });
      assert.equal(result.ok, false, `非法 pluginId ${JSON.stringify(badId)} 应被拒绝`);
      assert.match(result.error, /插件 id 非法/);
    }
  } finally {
    await cleanupTempDir(tmp);
  }
});

test('插件类型校验：legacy 单 provider 推断 type；缺 type 的多 provider、type/provider 不匹配与未知 type 被拒绝', async () => {
  const tmp = await makeTempDir('moguya-plugin-types-');
  const pluginsRoot = path.join(tmp, 'plugins');
  try {
    await fs.mkdir(pluginsRoot, { recursive: true });

    // 旧版 manifest：不声明 type，仅声明唯一 provider → 按 provider 推断 type
    await writePluginFixture(
      pluginsRoot,
      'legacy-llm',
      {
        id: 'legacy-llm',
        name: '旧版 LLM 插件',
        capability: 'remove_watermark',
        providers: ['llm'],
        entry: 'index.mjs',
      },
      DEFAULT_ENTRY,
    );
    await writePluginFixture(
      pluginsRoot,
      'legacy-comfy',
      {
        id: 'legacy-comfy',
        name: '旧版 ComfyUI 插件',
        capability: 'remove_watermark',
        providers: ['comfyui'],
        entry: 'index.mjs',
      },
      DEFAULT_ENTRY,
    );

    // 缺 type 且声明多个 provider：无法推断，应拒绝
    await writePluginFixture(
      pluginsRoot,
      'ambiguous',
      {
        id: 'ambiguous',
        name: '缺类型多后端',
        capability: 'remove_watermark',
        providers: ['llm', 'comfyui'],
        entry: 'index.mjs',
      },
      DEFAULT_ENTRY,
    );
    // type 与 provider 不匹配
    await writePluginFixture(
      pluginsRoot,
      'llm-with-comfy',
      {
        id: 'llm-with-comfy',
        name: 'LLM 却只声明 comfyui',
        capability: 'remove_watermark',
        type: 'llm',
        providers: ['comfyui'],
        entry: 'index.mjs',
      },
      DEFAULT_ENTRY,
    );
    await writePluginFixture(
      pluginsRoot,
      'comfy-with-llm',
      {
        id: 'comfy-with-llm',
        name: 'ComfyUI 却混入 llm',
        capability: 'remove_watermark',
        type: 'comfyui',
        providers: ['llm', 'comfyui'],
        entry: 'index.mjs',
      },
      DEFAULT_ENTRY,
    );
    await writePluginFixture(
      pluginsRoot,
      'local-with-llm',
      {
        id: 'local-with-llm',
        name: '本地 ComfyUI 却声明 llm',
        capability: 'remove_watermark',
        type: 'local-comfyui',
        providers: ['llm'],
        entry: 'index.mjs',
      },
      DEFAULT_ENTRY,
    );
    // 未知 type
    await writePluginFixture(
      pluginsRoot,
      'weird-type',
      {
        id: 'weird-type',
        name: '未知类型',
        capability: 'remove_watermark',
        type: 'local-onnx',
        providers: ['llm'],
        entry: 'index.mjs',
      },
      DEFAULT_ENTRY,
    );

    const list = await listPlugins({ pluginsRoot, log: quietLog });
    assert.deepEqual(
      list.map((p) => p.id),
      ['legacy-comfy', 'legacy-llm'],
      '只有可推断/合法的插件被列出',
    );
    const byId = Object.fromEntries(list.map((p) => [p.id, p]));
    assert.equal(byId['legacy-llm'].type, 'llm');
    assert.deepEqual(byId['legacy-llm'].providers, ['llm']);
    assert.equal(byId['legacy-llm'].compatibility.supported, true);
    assert.equal(byId['legacy-comfy'].type, 'comfyui');
    assert.deepEqual(byId['legacy-comfy'].providers, ['comfyui']);
    assert.deepEqual(byId['legacy-comfy'].maskRequiredFor, []);

    const invalidCases = [
      ['ambiguous', /缺少插件类型 type/],
      ['llm-with-comfy', /插件类型 llm 必须声明 provider llm/],
      ['comfy-with-llm', /插件类型 comfyui 只能使用 provider comfyui/],
      ['local-with-llm', /插件类型 local-comfyui 必须声明 provider comfyui/],
      ['weird-type', /不支持的插件类型：local-onnx/],
    ];
    for (const [pluginId, pattern] of invalidCases) {
      const result = await runPlugin({
        pluginsRoot,
        getSettings: () => ({ models: [], comfyuiConfigs: [] }),
        request: { pluginId, image: IMAGE, provider: { kind: 'llm', id: 'x' } },
        log: quietLog,
      });
      assert.equal(result.ok, false, `${pluginId} 不应执行成功`);
      assert.match(result.error, pattern, `${pluginId}: ${result.error}`);
    }

    // legacy 推断的插件可以通过类型校验并进入 provider 配置校验（证明 type 推断生效）
    const legacyLlm = await runPlugin({
      pluginsRoot,
      getSettings: () => ({ models: [], comfyuiConfigs: [] }),
      request: { pluginId: 'legacy-llm', image: IMAGE, provider: { kind: 'llm', id: 'x' } },
      log: quietLog,
    });
    assert.equal(legacyLlm.ok, false);
    assert.match(legacyLlm.error, /未找到所选的大模型 API 配置/);

    const legacyComfy = await runPlugin({
      pluginsRoot,
      getSettings: () => ({ models: [], comfyuiConfigs: [] }),
      request: { pluginId: 'legacy-comfy', image: IMAGE, provider: { kind: 'comfyui', id: 'x' } },
      log: quietLog,
    });
    assert.equal(legacyComfy.ok, false);
    assert.match(legacyComfy.error, /未找到所选 ComfyUI 连接/);
  } finally {
    await cleanupTempDir(tmp);
  }
});

test('插件兼容与启停：engines 不兼容被 listPlugins 标记、runPlugin 拒绝；pluginSettings.enabled=false 时禁用且拒绝运行', async () => {
  const tmp = await makeTempDir('moguya-plugin-compat-');
  const pluginsRoot = path.join(tmp, 'plugins');
  try {
    await fs.mkdir(pluginsRoot, { recursive: true });
    const base = {
      capability: 'remove_watermark',
      type: 'llm',
      providers: ['llm'],
      entry: 'index.mjs',
    };
    await writePluginFixture(
      pluginsRoot,
      'compatible',
    { ...base, id: 'compatible', name: '兼容插件', engines: { app: '>=0.1.0 <0.3.0', pluginApi: 1 } },
      DEFAULT_ENTRY,
    );
    await writePluginFixture(
      pluginsRoot,
      'future-app',
      { ...base, id: 'future-app', name: '要求未来宿主', engines: { app: '>=9.0.0', pluginApi: 1 } },
      DEFAULT_ENTRY,
    );
    await writePluginFixture(
      pluginsRoot,
      'future-api',
    { ...base, id: 'future-api', name: '要求未来插件 API', engines: { app: '>=0.1.0 <0.3.0', pluginApi: 99 } },
      DEFAULT_ENTRY,
    );

    const list = await listPlugins({ pluginsRoot, log: quietLog });
    const byId = Object.fromEntries(list.map((p) => [p.id, p]));
    assert.ok(byId.compatible && byId['future-app'] && byId['future-api'], '不兼容插件仍应被列出并带 compatibility 标记');

    assert.equal(byId.compatible.compatibility.supported, true);
  assert.equal(byId.compatible.compatibility.range, '>=0.1.0 <0.3.0');
    assert.equal(byId.compatible.compatibility.currentAppVersion, APP_VERSION);
    assert.equal(byId.compatible.compatibility.pluginApiSupported, true);

    assert.equal(byId['future-app'].compatibility.supported, false);
    assert.match(byId['future-app'].compatibility.reason, /需要宿主版本 >=9\.0\.0/);
    assert.equal(byId['future-app'].compatibility.pluginApiSupported, true);

    assert.equal(byId['future-api'].compatibility.supported, false);
    assert.equal(byId['future-api'].compatibility.pluginApiSupported, false);
    assert.equal(byId['future-api'].compatibility.pluginApiVersion, 99);
  assert.equal(byId['future-api'].compatibility.range, '>=0.1.0 <0.3.0');
    assert.match(byId['future-api'].compatibility.reason, /插件 API v99/);

    const runCompat = (pluginId, settings) =>
      runPlugin({
        pluginsRoot,
        getSettings: () => settings,
        request: { pluginId, image: IMAGE, provider: { kind: 'llm', id: 'x' } },
        log: quietLog,
      });

    const futureApp = await runCompat('future-app', { models: [], comfyuiConfigs: [] });
    assert.equal(futureApp.ok, false);
    assert.match(futureApp.error, /不兼容/);
    assert.match(futureApp.error, />=9\.0\.0/);

    const futureApi = await runCompat('future-api', { models: [], comfyuiConfigs: [] });
    assert.equal(futureApi.ok, false);
    assert.match(futureApi.error, /不兼容/);
    assert.match(futureApi.error, /插件 API v99/);

    // 不兼容检查优先于 enabled：即使设置了 enabled=false，也只报不兼容
    const futureDisabled = await runCompat('future-app', {
      pluginSettings: { 'future-app': { enabled: false } },
    });
    assert.equal(futureDisabled.ok, false);
    assert.match(futureDisabled.error, /不兼容/);

    // enabled=false：列表标记禁用 + runPlugin 拒绝
    const disabledSettings = {
      models: [],
      comfyuiConfigs: [],
      pluginSettings: { compatible: { enabled: false } },
    };
    const flags = Object.fromEntries(
      (await listPlugins({ pluginsRoot, getSettings: () => disabledSettings, log: quietLog })).map(
        (p) => [p.id, p.enabled],
      ),
    );
    assert.deepEqual(flags, { compatible: false, 'future-api': true, 'future-app': true });

    const disabledRun = await runCompat('compatible', disabledSettings);
    assert.equal(disabledRun.ok, false);
    assert.match(disabledRun.error, /已禁用/);
    assert.match(disabledRun.error, /插件配置/);

    // 显式 enabled=true 或未配置时不会被禁用，继续走 provider 配置校验
    const enabledRun = await runCompat('compatible', {
      models: [],
      comfyuiConfigs: [],
      pluginSettings: { compatible: { enabled: true } },
    });
    assert.equal(enabledRun.ok, false);
    assert.match(enabledRun.error, /未找到所选的大模型 API 配置/);

    const defaultRun = await runCompat('compatible', { models: [], comfyuiConfigs: [] });
    assert.equal(defaultRun.ok, false);
    assert.match(defaultRun.error, /未找到所选的大模型 API 配置/);
  } finally {
    await cleanupTempDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// 运行时请求校验 / provider 选择
// ---------------------------------------------------------------------------

test('runPlugin 对请求、provider 配置与图片输入给出可读错误（真实插件 + 临时 llm/comfyui fixture）', async () => {
  const emptySettings = { models: [], comfyuiConfigs: [] };
  const runLlm = (provider, overrides = {}) => runFixture(LLM_FIXTURE_ID, provider, emptySettings, overrides);
  const runComfy = (provider, overrides = {}) => runFixture(COMFY_FIXTURE_ID, provider, emptySettings, overrides);

  // 请求缺失
  const noRequest = await runPlugin({
    pluginsRoot: PLUGINS_ROOT,
    getSettings: () => emptySettings,
    request: null,
    log: quietLog,
  });
  assert.equal(noRequest.ok, false);
  assert.match(noRequest.error, /请求参数无效/);

  // 插件不支持的 provider kind（真实插件只支持 comfyui）
  const unsupported = await runPlugin({
    pluginsRoot: PLUGINS_ROOT,
    getSettings: () => emptySettings,
    request: {
      pluginId: REAL_PLUGIN_ID,
      image: IMAGE,
      provider: { kind: 'local-onnx', id: 'x' },
    },
    log: quietLog,
  });
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.error, /不支持/);
  assert.match(unsupported.error, /local-onnx/);

  // 完全缺少 provider 对象：按插件类型兜底时 kind 为空 → 只允许 ComfyUI / 大模型 API
  const noProvider = await runPlugin({
    pluginsRoot: installedFixture.pluginsRoot,
    getSettings: () => settingsForInstalled(),
    request: { pluginId: REAL_PLUGIN_ID, image: IMAGE },
    log: quietLog,
  });
  assert.equal(noProvider.ok, false);
  assert.match(noProvider.error, /只允许使用 ComfyUI 或大模型 API/);

  // 缺少 LLM 配置 / 缺少 ComfyUI 连接
  const noLlm = await runLlm({ kind: 'llm', id: 'missing-llm' });
  assert.equal(noLlm.ok, false);
  assert.match(noLlm.error, /未找到所选的大模型 API 配置/);

  const noComfy = await runComfy({ kind: 'comfyui', id: 'missing-comfy' });
  assert.equal(noComfy.ok, false);
  assert.match(noComfy.error, /未找到所选 ComfyUI 连接/);

  const disabled = await runFixture(
    COMFY_FIXTURE_ID,
    { kind: 'comfyui', id: 'c-off' },
    {
      models: [],
      comfyuiConfigs: [
        { id: 'c-off', name: '停用连接', baseUrl: 'http://127.0.0.1:9', enabled: false },
      ],
    },
  );
  assert.equal(disabled.ok, false);
  assert.match(disabled.error, /已停用/);

  const noBaseUrl = await runFixture(
    COMFY_FIXTURE_ID,
    { kind: 'comfyui', id: 'c-empty' },
    {
      models: [],
      comfyuiConfigs: [{ id: 'c-empty', name: '无地址', baseUrl: '   ' }],
    },
  );
  assert.equal(noBaseUrl.ok, false);
  assert.match(noBaseUrl.error, /未填写地址/);

  // 图片 / 遮罩输入校验
  const noImage = await runLlm({ kind: 'llm', id: 'llm-1' }, { image: undefined });
  assert.equal(noImage.ok, false);
  assert.match(noImage.error, /输入图片必须是 data URL/);

  const badImage = await runLlm({ kind: 'llm', id: 'llm-1' }, { image: 'not-a-data-url' });
  assert.equal(badImage.ok, false);
  assert.match(badImage.error, /输入图片不是有效的 base64 data URL/);

  const badMask = await runLlm({ kind: 'llm', id: 'llm-1' }, { mask: 'not-a-data-url' });
  assert.equal(badMask.ok, false);
  assert.match(badMask.error, /遮罩不是有效的 base64 data URL/);

  // 有合法 mask 但无 provider config 时，仍给出可读配置错误
  const validMaskNoConfig = await runLlm({ kind: 'llm', id: 'llm-1' }, { mask: MASK });
  assert.equal(validMaskNoConfig.ok, false);
  assert.match(validMaskNoConfig.error, /未找到所选的大模型 API 配置/);
});

test('request.provider.type 与插件类型不一致时拒绝；kind 与插件类型不匹配同样拒绝（真实插件 + fixture）', async () => {
  const llmModel = {
    id: 'llm-1',
    name: 'Mock LLM',
    apiUrl: 'http://127.0.0.1:9/v1',
    apiKey: '',
    model: 'mock-model',
    capabilityKeys: ['remove_watermark'],
  };
  const settings = {
    models: [llmModel],
    comfyuiConfigs: [{ id: 'c-1', name: 'Mock ComfyUI', baseUrl: 'http://127.0.0.1:9' }],
    localComfyui: {
      enabled: true,
      baseUrl: 'http://127.0.0.1:9',
      installDir: installedFixture.installDir,
    },
  };

  // 真实插件（local-comfyui）不能声明 comfyui / llm 类型
  let res = await runPlugin({
    pluginsRoot: installedFixture.pluginsRoot,
    getSettings: () => settings,
    request: {
      pluginId: REAL_PLUGIN_ID,
      image: IMAGE,
      provider: { kind: 'comfyui', id: 'local', type: 'comfyui' },
    },
    log: quietLog,
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /插件「物体移除 Qwen-Image」类型为 local-comfyui，不能使用 comfyui 后端/);

  res = await runPlugin({
    pluginsRoot: installedFixture.pluginsRoot,
    getSettings: () => settings,
    request: {
      pluginId: REAL_PLUGIN_ID,
      image: IMAGE,
      provider: { kind: 'comfyui', id: 'local', type: 'llm' },
    },
    log: quietLog,
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /插件「物体移除 Qwen-Image」类型为 local-comfyui，不能使用 llm 后端/);

  // 真实插件 kind=llm：kind 与插件类型不匹配（先于安装/配置校验）
  res = await runPlugin({
    pluginsRoot: installedFixture.pluginsRoot,
    getSettings: () => settings,
    request: { pluginId: REAL_PLUGIN_ID, image: IMAGE, provider: { kind: 'llm', id: 'llm-1' } },
    log: quietLog,
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /插件「物体移除 Qwen-Image」不支持 llm 后端/);

  // fixture llm 插件收到 type=comfyui 的 ref
  res = await runFixture(LLM_FIXTURE_ID, { kind: 'llm', id: 'llm-1', type: 'comfyui' }, settings);
  assert.equal(res.ok, false);
  assert.match(res.error, /插件「Fixture 大模型去水印插件」类型为 llm，不能使用 comfyui 后端/);

  // fixture comfyui 插件收到 type=llm 的 ref
  res = await runFixture(COMFY_FIXTURE_ID, { kind: 'comfyui', id: 'c-1', type: 'llm' }, settings);
  assert.equal(res.ok, false);
  assert.match(res.error, /插件「Fixture ComfyUI 插件」类型为 comfyui，不能使用 llm 后端/);

  // provider.type 缺省时按插件类型处理：kind 与插件声明的 provider 不一致 → 拒绝
  res = await runFixture(LLM_FIXTURE_ID, { kind: 'comfyui', id: 'c-1' }, settings);
  assert.equal(res.ok, false);
  assert.match(res.error, /插件「Fixture 大模型去水印插件」不支持 comfyui 后端/);

  res = await runFixture(COMFY_FIXTURE_ID, { kind: 'llm', id: 'llm-1' }, settings);
  assert.equal(res.ok, false);
  assert.match(res.error, /插件「Fixture ComfyUI 插件」不支持 llm 后端/);

  // 未知 type 也视为与插件类型不一致
  res = await runFixture(COMFY_FIXTURE_ID, { kind: 'comfyui', id: 'c-1', type: 'local-onnx' }, settings);
  assert.equal(res.ok, false);
  assert.match(res.error, /类型为 comfyui，不能使用 local-onnx 后端/);

  // 对照：type 与插件类型一致时通过类型校验并进入 provider 执行前的配置校验（apiKey 为空，不联网）
  res = await runFixture(LLM_FIXTURE_ID, { kind: 'llm', id: 'llm-1', type: 'llm' }, settings);
  assert.equal(res.ok, false);
  assert.match(res.error, /未配置 API Key/);
});

test('runPlugin 按能力 tag 校验大模型（fixture）：未勾选兼容能力时拒绝，任一兼容能力即可通过', async () => {
  const runWithModel = (model, providerId = 'llm-1') =>
    runFixture(LLM_FIXTURE_ID, { kind: 'llm', id: providerId }, { models: [model], comfyuiConfigs: [] });
  const baseModel = {
    id: 'llm-1',
    name: '能力不匹配模型',
    apiUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-test',
    model: 'mock-image-model',
    capabilityKeys: ['matting'],
  };

  // 1) 只有 matting：应被拒绝
  const rejected = await runWithModel(baseModel);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /未启用/);
  assert.match(rejected.error, /能力 tag/);
  assert.match(rejected.error, /能力不匹配模型/);
  assert.match(rejected.error, /去水印/);

  // 2) 完全没有 capabilityKeys：同样拒绝
  const noCaps = { ...baseModel, id: 'llm-no-caps', name: '无能力模型' };
  delete noCaps.capabilityKeys;
  const rejectedNoCaps = await runWithModel(noCaps, 'llm-no-caps');
  assert.equal(rejectedNoCaps.ok, false);
  assert.match(rejectedNoCaps.error, /能力 tag/);

  // 3) remove_watermark / image_edit 任一匹配即通过能力校验；
  //    把 apiKey 留空让下一步 validateLlmConfig 失败，从而不发出任何网络请求。
  for (const capability of ['remove_watermark', 'image_edit']) {
    const model = {
      ...baseModel,
      id: `llm-${capability}`,
      name: `模型-${capability}`,
      apiKey: '',
      capabilityKeys: [capability],
    };
    const result = await runWithModel(model, model.id);
    assert.equal(result.ok, false);
    assert.match(result.error, /未配置 API Key/, `能力 ${capability} 应通过能力校验: ${result.error}`);
    assert.doesNotMatch(result.error, /能力 tag/);
  }
});

// ---------------------------------------------------------------------------
// testProvider
// ---------------------------------------------------------------------------

test('testProvider：缺失目标/未知类型返回可读结果；LLM 仅做配置检查（不联网）', async () => {
  const emptySettings = async () => ({ models: [], comfyuiConfigs: [] });

  assert.deepEqual(await testProvider({ getSettings: emptySettings, target: null }), {
    ok: false,
    message: '缺少测试目标',
  });
  assert.deepEqual(await testProvider({ getSettings: emptySettings, target: { kind: 'llm', id: '' } }), {
    ok: false,
    message: '缺少连接 id',
  });
  assert.deepEqual(
    await testProvider({ getSettings: emptySettings, target: { kind: 'llm', id: 'nope' } }),
    { ok: false, message: '未找到该大模型 API 配置' },
  );
  assert.deepEqual(
    await testProvider({ getSettings: emptySettings, target: { kind: 'comfyui', id: 'nope' } }),
    { ok: false, message: '未找到该 ComfyUI 连接' },
  );
  assert.deepEqual(
    await testProvider({ getSettings: emptySettings, target: { kind: 'local-onnx', id: 'x' } }),
    { ok: false, message: '不支持的 provider 类型' },
  );

  const model = {
    id: 'llm-check',
    name: '配置检查模型',
    apiUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-test',
    model: 'mock-model',
    capabilityKeys: ['remove_watermark'],
  };
  const settingsFor = (m) => async () => ({ models: [m], comfyuiConfigs: [] });

  const ok = await testProvider({
    getSettings: settingsFor(model),
    target: { kind: 'llm', id: 'llm-check' },
  });
  assert.equal(ok.ok, true);
  assert.match(ok.message, /配置完整/);
  assert.match(ok.message, /未发起计费请求/);
  assert.equal(ok.details.protocol, 'openai-images');
  assert.equal(ok.details.model, 'mock-model');
  assert.equal(ok.details.endpoint, 'http://127.0.0.1:9/v1/images/edits');

  const chat = await testProvider({
    getSettings: settingsFor({ ...model, protocol: 'openai-chat' }),
    target: { kind: 'llm', id: 'llm-check' },
  });
  assert.equal(chat.ok, true);
  assert.equal(chat.details.protocol, 'openai-chat');
  assert.equal(chat.details.endpoint, 'http://127.0.0.1:9/v1/chat/completions');

  const bad = await testProvider({
    getSettings: settingsFor({ ...model, apiKey: '' }),
    target: { kind: 'llm', id: 'llm-check' },
  });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /未配置 API Key/);
});

test('testProvider 支持未保存的草稿 target.config（优先于已保存配置，缺省时回落已保存配置）', async () => {
  const emptySettings = async () => ({ models: [], comfyuiConfigs: [] });
  const draftModel = {
    id: 'draft-llm',
    name: '草稿模型',
    apiUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-draft',
    model: 'draft-model',
    capabilityKeys: ['remove_watermark'],
  };

  // 保存的 settings 为空，但草稿配置完整 → 应返回配置完整（不联网）
  const llmDraft = await testProvider({
    getSettings: emptySettings,
    target: { kind: 'llm', id: 'draft-llm', config: draftModel },
  });
  assert.equal(llmDraft.ok, true);
  assert.match(llmDraft.message, /配置完整/);
  assert.equal(llmDraft.details.model, 'draft-model');
  assert.equal(llmDraft.details.endpoint, 'http://127.0.0.1:9/v1/images/edits');

  // 草稿缺 API Key：报草稿的配置错误，而不是“未找到配置”
  const badDraft = await testProvider({
    getSettings: emptySettings,
    target: { kind: 'llm', id: 'draft-llm', config: { ...draftModel, apiKey: '' } },
  });
  assert.equal(badDraft.ok, false);
  assert.match(badDraft.message, /未配置 API Key/);

  // 同名 id 的已保存配置是坏的，但草稿优先 → 通过
  const savedBad = { ...draftModel, apiKey: '', model: 'saved-model' };
  const draftWins = await testProvider({
    getSettings: async () => ({ models: [savedBad], comfyuiConfigs: [] }),
    target: { kind: 'llm', id: 'draft-llm', config: draftModel },
  });
  assert.equal(draftWins.ok, true);
  assert.equal(draftWins.details.model, 'draft-model');

  // ComfyUI 草稿：无效地址说明确实用了草稿，而不是“未找到该 ComfyUI 连接”
  const badComfyDraft = await testProvider({
    getSettings: emptySettings,
    target: { kind: 'comfyui', id: 'draft-comfy', config: { id: 'draft-comfy', baseUrl: 'not-a-url' } },
  });
  assert.equal(badComfyDraft.ok, false);
  assert.match(badComfyDraft.message, /不是有效的 URL/);

  // ComfyUI 草稿：真实 mock 连接可测试成功
  const mock = await startMockComfyUi();
  try {
    const comfyDraft = await testProvider({
      getSettings: emptySettings,
      target: {
        kind: 'comfyui',
        id: 'draft-comfy',
        config: { id: 'draft-comfy', name: '草稿 ComfyUI', baseUrl: mock.baseUrl },
      },
    });
    assert.equal(comfyDraft.ok, true, comfyDraft.ok ? '' : comfyDraft.message);
    assert.match(comfyDraft.message, /已连接 ComfyUI/);
    assert.deepEqual(comfyDraft.details.checkpoints, [
      'mock-checkpoint.safetensors',
      'mock-checkpoint-2.safetensors',
    ]);
  } finally {
    await mock.close();
  }
});

test('plugins 目录不存在时 listPlugins 返回 []，runPlugin 返回可读错误', async () => {
  const tmp = await makeTempDir('moguya-no-plugins-');
  const missingRoot = path.join(tmp, 'does-not-exist', 'plugins');
  try {
    assert.deepEqual(await listPlugins({ pluginsRoot: missingRoot, log: quietLog }), []);

    const result = await runPlugin({
      pluginsRoot: missingRoot,
      getSettings: () => ({}),
      request: {
        pluginId: REAL_PLUGIN_ID,
        image: IMAGE,
        provider: { kind: 'comfyui', id: 'x' },
      },
      log: quietLog,
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /读取 plugin.json 失败/);
  } finally {
    await cleanupTempDir(tmp);
  }
});
