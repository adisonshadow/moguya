/**
 * HTTP API（createWebApi + 真实 http server）测试：
 *   health（appVersion/pluginCount=8）/ settings（localComfyui / pluginSettings）/
 *   plugins（Qwen 1 + SD 1.5 2 + FLUX 3 + 提示词修图 4 + 扩图 5 + 提示词画图 6 + 真实照片修复 RealRestorer 7 + 抠图 Qwen-Image 8，
 *            meta/installStatus/enabled；RealRestorer 含 ui.promptPresets 与 install.customNodes；抠图含 maskOutline + RGBA 工作流）/
 *   plugins/run（真实 Qwen 插件 + mock ComfyUI、maskOutline prompt 后缀、pluginSettings/禁用/本地配置；
 *              真实 SD 1.5 插件 + mock ComfyUI、image+mask 两张上传、固定 checkpoint 与 20/7.5/1 默认值；
 *              真实 FLUX.1 Fill Dev 插件 + mock ComfyUI、image+mask 两张上传、14 节点 fill 工作流与 20/1/1 默认值；
 *              新插件 HTTP 运行：提示词修图 / 扩图 prompt 规则 / 提示词画图 target 尺寸）/
 *   local-comfyui/check-install-dir（真实目录 / 不存在路径，只读不创建）/
 *   providers/test（含草稿 config）/ 新增安装路由（install-check / install / install-status，含未知/不可安装插件错误）/
 *   image-projects 全流程 / 封面；404、非法 JSON、非法项目 id、插件目录缺失、超大请求体（413）。
 * 使用临时真实插件副本（8 插件小模型/节点文件 + 临时 installDir）与临时 dataDir；所有网络只连本地 mock，不访问外网。
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  makeImageBuffer,
  makeMaskBuffer,
  makeNoiseImageBuffer,
  toDataUrl,
  decodeDataUrl,
  imageMeta,
  makeTempDir,
  cleanupTempDir,
  clearMoguyaEnv,
  startApiServer,
  startMockComfyUi,
  startMockModelFiles,
  fetchJson,
  rawHttpRequest,
  PLUGINS_ROOT,
  REPO_ROOT,
  REAL_PLUGIN_ID,
  REAL_PLUGIN_DIR,
  SD15_PLUGIN_ID,
  FLUX_PLUGIN_ID,
  PROMPT_EDIT_PLUGIN_ID,
  OUTPAINT_PLUGIN_ID,
  TEXT_TO_IMAGE_PLUGIN_ID,
  REALRESTORER_PLUGIN_ID,
  MATTING_PLUGIN_ID,
  REAL_PLUGIN_IDS,
  quietLog,
  createQwenPluginFixture,
  createRealPluginsFixture,
  writeLlmFixturePlugin,
} from './helpers/mockServers.mjs';
import { APP_VERSION } from '../server/appInfo.mjs';
import { resetPluginInstallJobs } from '../server/pluginInstaller.mjs';

const INPUT_IMAGE = toDataUrl(await makeImageBuffer({ width: 32, height: 24, color: '#3366aa' }));
const INPUT_MASK = toDataUrl(await makeMaskBuffer({ width: 32, height: 24 }));
const PLACEHOLDER_1X1 = toDataUrl(await makeImageBuffer({ width: 1, height: 1, color: '#ffffff' }));
const REAL_MANIFEST = JSON.parse(await fs.readFile(path.join(REAL_PLUGIN_DIR, 'plugin.json'), 'utf8'));
const REAL_REALRESTORER_MANIFEST = JSON.parse(
  await fs.readFile(path.join(PLUGINS_ROOT, REALRESTORER_PLUGIN_ID, 'plugin.json'), 'utf8'),
);
const REAL_MATTING_MANIFEST = JSON.parse(
  await fs.readFile(path.join(PLUGINS_ROOT, MATTING_PLUGIN_ID, 'plugin.json'), 'utf8'),
);
const PRESERVE_PROMPT = REAL_MANIFEST.maskOutline.preservePrompt;
const PROMPT_SUFFIX = REAL_MANIFEST.maskOutline.promptSuffix;
const SD15_DEFAULT_PROMPT =
  'Remove the watermark and reconstruct the background naturally. Keep all other details unchanged.';
const SD15_DEFAULT_NEGATIVE =
  'watermark, text, logo, signature, blurry, low quality, deformed';
const SD15_CHECKPOINT_FILE = 'sd-v1-5-inpainting.ckpt';
const FLUX_DEFAULT_PROMPT =
  'Remove the watermark or unwanted object and reconstruct the background naturally. Keep the rest of the image unchanged.';
const FLUX_MODEL_PATHS = [
  'models/diffusion_models/flux1-fill-dev.safetensors',
  'models/text_encoders/clip_l.safetensors',
  'models/text_encoders/t5xxl_fp8_e4m3fn.safetensors',
  'models/vae/ae.safetensors',
  'models/loras/removal_timestep_alpha-2-1740.safetensors',
];
const PROMPT_EDIT_DEFAULT_PROMPT =
  'Refine the image naturally: improve the lighting, colors and fine details while keeping the subject, composition and all original elements unchanged.';
const OUTPAINT_INSTRUCTION =
  'Outpaint the image: replace the solid gray areas with a seamless continuation of the scene, keeping the existing picture unchanged.';
const TEXT_TO_IMAGE_DEFAULT_PROMPT =
  'A serene mountain lake at sunrise, soft mist over the water, photorealistic, highly detailed.';
const REALRESTORER_DEFAULT_PROMPT = 'Restore the details and keep the original composition.';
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
const REALRESTORER_WORKFLOW_TARGET = 'user/default/workflows/moguya/realrestorer.api.json';
const REALRESTORER_NODE_TARGET = 'custom_nodes/ComfyUI-RealRestorer';
const MATTING_DEFAULT_PROMPT = 'Remove the background, and output a PNG image';
const MATTING_WORKFLOW_TARGET = 'user/default/workflows/moguya/qwen-image-2.1-matting.api.json';

const DEFAULT_LOCAL_COMFYUI = {
  enabled: false,
  baseUrl: 'http://127.0.0.1:8188',
  apiKey: '',
  defaultCheckpoint: '',
  installDir: '',
};

const DEFAULT_SETTINGS = {
  models: [],
  comfyuiConfigs: [],
  localComfyui: DEFAULT_LOCAL_COMFYUI,
  pluginSettings: {},
};

let baseUrl = '';
let dataDir = '';
let sharedServer;
let restoreEnv;
let createWebApiFn;
let packageVersion = '';
let fixture;

before(async () => {
  // 先清环境变量，再动态加载 httpApi，确保超时/体积上限等模块级常量取默认值
  restoreEnv = clearMoguyaEnv();
  const mod = await import('../server/httpApi.mjs');
  createWebApiFn = mod.createWebApi;
  packageVersion = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
  fixture = await createRealPluginsFixture({ seed: true });
  dataDir = path.join(fixture.tmp, 'http-data');
  const api = createWebApiFn({ dataDir, pluginsRoot: fixture.pluginsRoot, log: quietLog });
  sharedServer = await startApiServer(api);
  baseUrl = sharedServer.baseUrl;
});

after(async () => {
  await sharedServer?.close();
  await fixture?.cleanup();
  restoreEnv?.();
});

// ---------------------------------------------------------------------------
// 基础路由
// ---------------------------------------------------------------------------

test('GET /api/health：返回 web 模式、appVersion、dataDir、pluginCount=8；未知 API 与错误方法返回 404', async () => {
  const health = await fetchJson(baseUrl, '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.mode, 'web');
  assert.equal(health.json.appVersion, APP_VERSION);
  assert.equal(health.json.appVersion, packageVersion, 'appVersion 应与 package.json version 一致');
  assert.match(health.json.appVersion, /^\d+\.\d+\.\d+/);
  assert.equal(health.json.dataDir, path.resolve(dataDir));
  assert.equal(health.json.node, process.version);
  assert.equal(
    health.json.pluginCount,
    8,
    '真实插件现在是 Qwen + SD 1.5 + FLUX + 提示词修图 + 扩图 + 提示词画图 + 真实照片修复 RealRestorer + 抠图 Qwen-Image 八个',
  );

  const plugins = await fetchJson(baseUrl, '/api/plugins');
  assert.equal(plugins.status, 200);
  assert.equal(plugins.json.length, 8);
  assert.deepEqual(
    plugins.json.map((p) => p.id),
    REAL_PLUGIN_IDS,
    '/api/plugins 应按 order 排序：Qwen 1、SD 2、FLUX 3、提示词修图 4、扩图 5、提示词画图 6、RealRestorer 7、抠图 8',
  );
  assert.deepEqual(
    plugins.json.map((p) => p.order),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.equal(health.json.pluginCount, plugins.json.length, 'pluginCount 应与 /api/plugins 数量一致');

  const nope = await fetchJson(baseUrl, '/api/does-not-exist');
  assert.equal(nope.status, 404);
  assert.equal(nope.json.ok, false);
  assert.match(nope.json.error, /未找到 API：GET \/api\/does-not-exist/);

  const wrongMethod = await fetchJson(baseUrl, '/api/health', { method: 'POST' });
  assert.equal(wrongMethod.status, 404);
  assert.equal(wrongMethod.json.ok, false);
  assert.match(wrongMethod.json.error, /POST \/api\/health/);

  const wrongMethod2 = await fetchJson(baseUrl, '/api/plugins/run');
  assert.equal(wrongMethod2.status, 404);
  assert.match(wrongMethod2.json.error, /未找到 API：GET \/api\/plugins\/run/);
});

test('GET/PUT /api/settings：默认值（含 localComfyui / pluginSettings）、保存后持久化、非法 JSON 400、非法结构 200 ok:false', async () => {
  // 初始默认（环境变量已在 before 清除）
  const initial = await fetchJson(baseUrl, '/api/settings');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.json, DEFAULT_SETTINGS);

  const input = {
    models: [
      {
        id: 'm-http',
        name: 'HTTP 模型',
        apiUrl: 'http://127.0.0.1:9/v1',
        apiKey: 'sk-http',
        model: 'gpt-image-1',
        capabilityKeys: ['remove_watermark'],
        protocol: 'openai-images',
      },
    ],
    comfyuiConfigs: [{ id: 'c-http', name: 'HTTP ComfyUI', baseUrl: 'http://127.0.0.1:8188' }],
    localComfyui: {
      enabled: true,
      baseUrl: ' http://127.0.0.1:8199 ',
      apiKey: 'local-http-key',
      defaultCheckpoint: ' local-http.ckpt ',
      installDir: ' D:\\ComfyUI ',
    },
    pluginSettings: {
      [REAL_PLUGIN_ID]: {
        enabled: false,
        prompt: '  http prompt  ',
        preserveSize: false,
      },
      'another-plugin': {
        enabled: true,
        steps: '16',
        checkpoint: ' http-ckpt.ckpt ',
      },
    },
  };
  const put = await fetchJson(baseUrl, '/api/settings', { method: 'PUT', body: input });
  assert.equal(put.status, 200);
  assert.deepEqual(put.json, { ok: true });

  const got = await fetchJson(baseUrl, '/api/settings');
  assert.equal(got.status, 200);
  assert.equal(got.json.models.length, 1);
  assert.equal(got.json.models[0].id, 'm-http');
  assert.equal(got.json.models[0].apiKey, 'sk-http');
  assert.deepEqual(got.json.models[0].capabilityKeys, ['remove_watermark']);
  assert.equal(got.json.comfyuiConfigs.length, 1);
  assert.equal(got.json.comfyuiConfigs[0].id, 'c-http');
  assert.equal(got.json.comfyuiConfigs[0].enabled, true);

  // 新增设置字段：localComfyui 归一化、pluginSettings 归一化后持久化
  assert.deepEqual(got.json.localComfyui, {
    enabled: true,
    baseUrl: 'http://127.0.0.1:8199',
    apiKey: 'local-http-key',
    defaultCheckpoint: 'local-http.ckpt',
    installDir: 'D:\\ComfyUI',
  });
  const realConfig = got.json.pluginSettings[REAL_PLUGIN_ID];
  assert.equal(realConfig.enabled, false);
  assert.equal(realConfig.prompt, 'http prompt');
  assert.equal(realConfig.preserveSize, false);
  const otherConfig = got.json.pluginSettings['another-plugin'];
  assert.equal(otherConfig.enabled, true);
  assert.equal(otherConfig.steps, 16);
  assert.equal(otherConfig.checkpoint, 'http-ckpt.ckpt');

  // 落盘
  const disk = JSON.parse(await fs.readFile(path.join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(disk.models[0].id, 'm-http');
  assert.equal(disk.comfyuiConfigs[0].id, 'c-http');
  assert.equal(disk.localComfyui.enabled, true);
  assert.equal(disk.localComfyui.baseUrl, 'http://127.0.0.1:8199');
  assert.equal(disk.localComfyui.defaultCheckpoint, 'local-http.ckpt');
  assert.equal(disk.pluginSettings[REAL_PLUGIN_ID].enabled, false);
  assert.equal(disk.pluginSettings[REAL_PLUGIN_ID].prompt, 'http prompt');
  assert.equal(disk.pluginSettings['another-plugin'].steps, 16);

  // 非法 JSON → 400
  const badJson = await fetchJson(baseUrl, '/api/settings', {
    method: 'PUT',
    body: '{ this is not valid json',
  });
  assert.equal(badJson.status, 400);
  assert.deepEqual(badJson.json, { ok: false, error: '请求体不是有效的 JSON' });

  // 顶层数组 → 200 {ok:false}，且不破坏已有设置
  const badShape = await fetchJson(baseUrl, '/api/settings', { method: 'PUT', body: [] });
  assert.equal(badShape.status, 200);
  assert.deepEqual(badShape.json, { ok: false, error: '设置格式无效' });

  const still = await fetchJson(baseUrl, '/api/settings');
  assert.equal(still.json.models[0].id, 'm-http');
  assert.equal(still.json.comfyuiConfigs[0].id, 'c-http');
  assert.equal(still.json.localComfyui.baseUrl, 'http://127.0.0.1:8199');
  assert.equal(still.json.pluginSettings[REAL_PLUGIN_ID].enabled, false);
});

test('POST /api/local-comfyui/check-install-dir：真实 ComfyUI 临时目录返回 isComfyUi=true；不存在路径 exists=false 且绝不创建；普通目录/文件/空/相对路径可读', async () => {
  const tmp = await makeTempDir('moguya-http-install-dir-');
  const exists = async (p) => {
    try {
      await fs.access(p);
      return true;
    } catch {
      return false;
    }
  };
  try {
    const installDir = path.join(tmp, 'ComfyUI');
    await fs.mkdir(path.join(installDir, 'models'), { recursive: true });
    await fs.mkdir(path.join(installDir, 'comfy'), { recursive: true });
    await fs.writeFile(path.join(installDir, 'main.py'), 'print("comfy")\n', 'utf8');
    const beforeEntries = (await fs.readdir(installDir)).sort();
    const beforeStats = await fs.stat(installDir);

    // 带引号/前后空格的绝对路径也能识别（设置页从资源管理器粘贴时常带引号）
    const ok = await fetchJson(baseUrl, '/api/local-comfyui/check-install-dir', {
      method: 'POST',
      body: { installDir: `  "${installDir}"  ` },
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, {
      ok: true,
      installDir: path.resolve(installDir),
      exists: true,
      isDirectory: true,
      isComfyUi: true,
      markers: {
        mainPy: true,
        nodesPy: false,
        comfyDir: true,
        modelsDir: true,
        customNodesDir: false,
        userDir: false,
      },
      reason: '',
    });

    // 检查只读：不新增/删除条目，也不改目录 mtime。
    assert.deepEqual((await fs.readdir(installDir)).sort(), beforeEntries);
    assert.equal((await fs.stat(installDir)).mtimeMs, beforeStats.mtimeMs);

    // 不存在的绝对路径：exists=false 且不会创建目录（连父目录也不创建）
    const missingDir = path.join(tmp, 'not-created', 'ComfyUI');
    const missing = await fetchJson(baseUrl, '/api/local-comfyui/check-install-dir', {
      method: 'POST',
      body: { installDir: missingDir },
    });
    assert.equal(missing.status, 200);
    assert.equal(missing.json.ok, true);
    assert.equal(missing.json.installDir, path.resolve(missingDir));
    assert.equal(missing.json.exists, false);
    assert.equal(missing.json.isDirectory, false);
    assert.equal(missing.json.isComfyUi, false);
    assert.deepEqual(missing.json.markers, {});
    assert.match(missing.json.reason, /目录不存在/);
    assert.equal(await exists(missingDir), false, '检查不应创建不存在的 ComfyUI 目录');
    assert.equal(await exists(path.dirname(missingDir)), false, '检查也不应创建父目录');

    // 普通目录（只有 models/，缺 main.py/nodes.py/comfy）：存在但不是 ComfyUI 安装目录
    const plainDir = path.join(tmp, 'plain-dir');
    await fs.mkdir(path.join(plainDir, 'models'), { recursive: true });
    const plain = await fetchJson(baseUrl, '/api/local-comfyui/check-install-dir', {
      method: 'POST',
      body: { installDir: plainDir },
    });
    assert.equal(plain.status, 200);
    assert.equal(plain.json.ok, true);
    assert.equal(plain.json.exists, true);
    assert.equal(plain.json.isDirectory, true);
    assert.equal(plain.json.isComfyUi, false);
    assert.equal(plain.json.markers.modelsDir, true);
    assert.equal(plain.json.markers.mainPy, false);
    assert.match(plain.json.reason, /未在该目录中发现 ComfyUI 标志/);

    // 文件路径：exists=true 但 isDirectory=false
    const filePath = path.join(tmp, 'not-a-dir.txt');
    await fs.writeFile(filePath, 'hello', 'utf8');
    const file = await fetchJson(baseUrl, '/api/local-comfyui/check-install-dir', {
      method: 'POST',
      body: { installDir: filePath },
    });
    assert.equal(file.status, 200);
    assert.equal(file.json.ok, true);
    assert.equal(file.json.exists, true);
    assert.equal(file.json.isDirectory, false);
    assert.equal(file.json.isComfyUi, false);
    assert.equal(file.json.installDir, path.resolve(filePath));
    assert.match(file.json.reason, /不是文件夹/);

    // 空值与相对路径：可读提示，不抛 500
    const empty = await fetchJson(baseUrl, '/api/local-comfyui/check-install-dir', {
      method: 'POST',
      body: { installDir: '   ' },
    });
    assert.equal(empty.status, 200);
    assert.equal(empty.json.ok, true);
    assert.equal(empty.json.exists, false);
    assert.equal(empty.json.isComfyUi, false);
    assert.equal(empty.json.installDir, '');
    assert.match(empty.json.reason, /未填写安装目录/);

    const relative = await fetchJson(baseUrl, '/api/local-comfyui/check-install-dir', {
      method: 'POST',
      body: { installDir: 'ComfyUI' },
    });
    assert.equal(relative.status, 200);
    assert.equal(relative.json.ok, true);
    assert.equal(relative.json.exists, false);
    assert.equal(relative.json.isComfyUi, false);
    assert.equal(relative.json.installDir, 'ComfyUI');
    assert.match(relative.json.reason, /需填写绝对路径/);
  } finally {
    await cleanupTempDir(tmp);
  }
});

test('GET /api/plugins：八插件（Qwen 1 / SD 2 / FLUX 3 / 提示词修图 4 / 扩图 5 / 提示词画图 6 / 真实照片修复 RealRestorer 7 / 抠图 Qwen-Image 8）完整元数据、UI 标志与 installStatus', async () => {
  // 先通过 PUT settings 禁用插件且不填 installDir：列表仍返回插件，installStatus 提示未填安装目录
  const put = await fetchJson(baseUrl, '/api/settings', {
    method: 'PUT',
    body: {
      models: [],
      comfyuiConfigs: [],
      pluginSettings: { [REAL_PLUGIN_ID]: { enabled: false } },
    },
  });
  assert.deepEqual(put.json, { ok: true });

  const res = await fetchJson(baseUrl, '/api/plugins');
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.json));
  assert.equal(res.json.length, 8);
  assert.deepEqual(
    res.json.map((p) => p.id),
    REAL_PLUGIN_IDS,
    '应按 order 排序：Qwen 1、SD 2、FLUX 3、提示词修图 4、扩图 5、提示词画图 6、RealRestorer 7、抠图 8',
  );
  assert.deepEqual(
    res.json.map((p) => p.order),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.equal(res.json[0].id, REAL_PLUGIN_ID);
  assert.equal(res.json[0].name, '物体移除 Qwen-Image');
  assert.equal(res.json[0].type, 'local-comfyui');
  assert.deepEqual(res.json[0].providers, ['comfyui']);
  assert.equal(res.json[0].order, 1);
  assert.equal(res.json[0].enabled, false, 'enabled 应来自 settings.pluginSettings');
  assert.deepEqual(res.json[0].tags, ['去水印']);
  assert.equal(res.json[0].capability, 'remove_watermark');
  assert.equal(res.json[0].capabilityLabel, '去水印');
  assert.match(res.json[0].description, /水印/);
  assert.equal(res.json[0].compatibility.supported, true);
  assert.equal(res.json[0].compatibility.range, '>=0.1.0 <0.3.0');
  assert.equal(res.json[0].compatibility.currentAppVersion, APP_VERSION);
  assert.equal(res.json[0].compatibility.pluginApiVersion, 1);
  assert.deepEqual(res.json[0].ui, {
    imageLayerTool: true,
    projectEntry: true,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: false,
    outpaint: false,
  });
  assert.deepEqual(res.json[0].maskOutline, REAL_MANIFEST.maskOutline);
  assert.ok(res.json[0].adjustPanel?.canvas?.title);
  assert.ok(res.json[0].adjustPanel?.sidebar?.title);
  assert.match(res.json[0].defaults.prompt, /Remove the watermark/);
  assert.equal(res.json[0].defaults.preserveSize, true);
  assert.equal(res.json[0].defaults.steps, 6);
  assert.equal(res.json[0].defaults.cfg, 1);
  assert.equal(res.json[0].defaults.denoise, 1);

  // 工作流：17 节点 Qwen-Image 2.1 API 格式，无 mask/checkpoint 占位符
  const wf = JSON.parse(res.json[0].workflowTemplate);
  assert.equal(Object.keys(wf).length, 17);
  assert.equal(wf['1'].class_type, 'UNETLoader');
  assert.equal(wf['9'].class_type, 'TextEncodeQwenImage21');
  assert.equal(wf['11'].class_type, 'RandomNoise');
  assert.equal(wf['12'].class_type, 'KSamplerSelect');
  assert.equal(wf['13'].class_type, 'ManualSigmas');
  assert.equal(wf['14'].class_type, 'SamplerCustomAdvanced');
  assert.equal(wf['17'].class_type, 'SaveImage');
  assert.equal(wf['7'].inputs.image, '{{image_name}}');
  assert.equal(wf['9'].inputs.prompt, '{{prompt}}');
  assert.equal(wf['9'].inputs.negative_prompt, '{{negative_prompt}}');
  assert.equal(wf['11'].inputs.noise_seed, '{{seed}}');
  const template = res.json[0].workflowTemplate;
  assert.equal(template.includes('{{mask_name}}'), false);
  assert.equal(template.includes('{{checkpoint}}'), false);
  assert.equal(template.includes('CheckpointLoader'), false);
  assert.equal('supportsWorkflowOverride' in res.json[0], false);

  // 安装计划：5 个模型 + 工作流
  const install = res.json[0].install;
  assert.equal(install.kind, 'local-comfyui');
  assert.equal(install.models.length, 5);
  assert.deepEqual(
    install.models.map((m) => m.path),
    [
      'models/diffusion_models/qwen_image_2.1_int8_convrot.safetensors',
      'models/text_encoders/qwen3vl_8b_int8_convrot.safetensors',
      'models/vae/qwen_image_2.1_vae_bf16.safetensors',
      'models/loras/p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors',
      'models/loras/p_q_image_2.1_remove_object_6_steps_v0.1_comfyui_bf16.safetensors',
    ],
  );
  assert.ok(install.models.every((m) => m.required === true && m.sizeBytes > 0 && m.sha256 && m.url));
  assert.equal(install.workflow.source, 'workflows/qwen-image-2.1-remove-object.api.json');
  assert.equal(
    install.workflow.target,
    'user/default/workflows/moguya/qwen-image-2.1-remove-object.api.json',
  );
  assert.equal(install.methods.length, 2);
  assert.deepEqual(
    install.methods.map((m) => m.where),
    ['local-comfyui', 'comfyui'],
  );
  assert.equal(install.models.some((m) => m.location === 'ComfyUI安装目录/models/checkpoints'), false);

  // ---------- 局部重绘 SD 1.5（order 2） ----------
  const sd = res.json[1];
  assert.equal(sd.id, SD15_PLUGIN_ID);
  assert.equal(sd.name, '局部重绘 SD 1.5');
  assert.equal(sd.type, 'local-comfyui');
  assert.deepEqual(sd.providers, ['comfyui']);
  assert.equal(sd.order, 2);
  assert.equal(sd.enabled, true, '未在 pluginSettings 中配置 → 默认启用');
  assert.deepEqual(sd.tags, ['去水印', '轻量']);
  assert.deepEqual(sd.maskRequiredFor, ['comfyui']);
  assert.equal(sd.capability, 'remove_watermark');
  assert.equal(sd.capabilityLabel, '去水印');
  assert.equal(sd.compatibility.supported, true);
  assert.equal(sd.compatibility.range, '>=0.1.0 <0.3.0');
  assert.equal(sd.supportsWorkflowOverride, true);
  // UI：hideCheckpoint 也在 publicManifest 中；SD 未声明 hideAdvancedParams → false
  assert.deepEqual(sd.ui, {
    imageLayerTool: true,
    projectEntry: true,
    hideAdvancedParams: false,
    hideCheckpoint: true,
    generation: false,
    outpaint: false,
  });
  assert.equal('maskOutline' in sd, false);
  assert.equal(sd.defaults.prompt, SD15_DEFAULT_PROMPT);
  assert.equal(sd.defaults.negativePrompt, SD15_DEFAULT_NEGATIVE);
  assert.equal(sd.defaults.preserveSize, true);
  assert.equal(sd.defaults.brushSize, 48);
  assert.equal(sd.defaults.steps, 20);
  assert.equal(sd.defaults.cfg, 7.5);
  assert.equal(sd.defaults.denoise, 1);

  // 工作流：9 节点固定 checkpoint 工作流（ckpt_name 写死、无 {{checkpoint}}、有 {{mask_name}}）
  const swf = JSON.parse(sd.workflowTemplate);
  assert.equal(Object.keys(swf).length, 9);
  assert.equal(swf['1'].class_type, 'CheckpointLoaderSimple');
  assert.equal(swf['1'].inputs.ckpt_name, SD15_CHECKPOINT_FILE);
  assert.equal(swf['2'].class_type, 'LoadImage');
  assert.equal(swf['2'].inputs.image, '{{image_name}}');
  assert.equal(swf['3'].class_type, 'LoadImageMask');
  assert.equal(swf['3'].inputs.image, '{{mask_name}}');
  assert.equal(swf['3'].inputs.channel, 'red');
  assert.equal(swf['4'].class_type, 'VAEEncodeForInpaint');
  assert.equal(swf['4'].inputs.grow_mask_by, 6);
  assert.equal(swf['5'].class_type, 'CLIPTextEncode');
  assert.equal(swf['6'].class_type, 'CLIPTextEncode');
  assert.equal(swf['7'].class_type, 'KSampler');
  assert.equal(swf['7'].inputs.sampler_name, 'dpmpp_2m');
  assert.equal(swf['7'].inputs.scheduler, 'karras');
  assert.equal(swf['8'].class_type, 'VAEDecode');
  assert.equal(swf['9'].class_type, 'SaveImage');
  assert.equal(sd.workflowTemplate.includes('{{checkpoint}}'), false);

  // 安装计划：1 个 checkpoint 模型 + 1 个工作流（真实体积约 3.97 GiB；此处为临时副本，已改小 sizeBytes/sha256）
  const sdInstall = sd.install;
  assert.equal(sdInstall.kind, 'local-comfyui');
  assert.equal(sdInstall.models.length, 1);
  const sdModel = sdInstall.models[0];
  assert.equal(sdModel.id, 'sd15-inpainting-checkpoint');
  assert.equal(sdModel.kind, 'checkpoint');
  assert.equal(sdModel.path, 'models/checkpoints/sd-v1-5-inpainting.ckpt');
  assert.equal(sdModel.sizeBytes, fixture.sd15.manifest.install.models[0].sizeBytes);
  assert.equal(sdModel.sha256, fixture.sd15.manifest.install.models[0].sha256);
  assert.match(sdModel.sha256, /^[0-9a-f]{64}$/);
  assert.ok(sdModel.sizeBytes > 0 && sdModel.sizeBytes < 10_000, '临时副本只写小占位模型');
  assert.equal(
    sdModel.url,
    'https://huggingface.co/runwayml/stable-diffusion-inpainting/resolve/main/sd-v1-5-inpainting.ckpt',
  );
  assert.equal(sdInstall.workflow.source, 'workflows/sd15-inpainting.api.json');
  assert.equal(
    sdInstall.workflow.target,
    'user/default/workflows/moguya/sd15-inpainting.api.json',
  );
  assert.equal(sdInstall.methods.length, 2);

  // ---------- 局部重绘 FLUX.1（order 3） ----------
  const flux = res.json[2];
  assert.equal(flux.id, FLUX_PLUGIN_ID);
  assert.equal(flux.name, '局部重绘 FLUX.1');
  assert.equal(flux.type, 'local-comfyui');
  assert.deepEqual(flux.providers, ['comfyui']);
  assert.equal(flux.order, 3);
  assert.equal(flux.enabled, true, '未在 pluginSettings 中配置 → 默认启用');
  assert.equal(flux.capability, 'remove_watermark');
  assert.equal(flux.capabilityLabel, '去水印');
  assert.deepEqual(flux.tags, ['去水印', '局部重绘', '擦除']);
  assert.deepEqual(flux.maskRequiredFor, ['comfyui'], 'FLUX 必须遮罩');
  assert.equal(flux.compatibility.supported, true);
  assert.equal(flux.compatibility.range, '>=0.1.0 <0.3.0');
  assert.equal('supportsWorkflowOverride' in flux, false);
  assert.equal('maskOutline' in flux, false);
  // hideAdvancedParams=true（隐藏全部高级参数），无 hideCheckpoint
  assert.deepEqual(flux.ui, {
    imageLayerTool: true,
    projectEntry: true,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: false,
    outpaint: false,
  });
  assert.equal(flux.defaults.prompt, FLUX_DEFAULT_PROMPT);
  assert.equal(flux.defaults.preserveSize, true);
  assert.equal(flux.defaults.brushSize, 56);
  assert.equal(flux.defaults.steps, 20);
  assert.equal(flux.defaults.cfg, 1);
  assert.equal(flux.defaults.denoise, 1);
  assert.equal(flux.defaults.negativePrompt, undefined);
  assert.equal(flux.source.modelRepo, 'https://huggingface.co/black-forest-labs/FLUX.1-Fill-dev');
  assert.equal(flux.source.loraRepo, 'https://huggingface.co/lrzjason/ObjectRemovalFluxFill');

  // 工作流：14 节点 FLUX.1 Fill Dev API 格式；有 {{mask_name}}，无 {{checkpoint}}/CheckpointLoader
  const fwf = JSON.parse(flux.workflowTemplate);
  assert.equal(Object.keys(fwf).length, 14);
  assert.deepEqual(
    Object.values(fwf).map((node) => node.class_type),
    [
      'UNETLoader',
      'DualCLIPLoader',
      'VAELoader',
      'LoadImage',
      'LoadImageMask',
      'CLIPTextEncode',
      'FluxGuidance',
      'ConditioningZeroOut',
      'InpaintModelConditioning',
      'LoraLoaderModelOnly',
      'DifferentialDiffusion',
      'KSampler',
      'VAEDecode',
      'SaveImage',
    ],
  );
  assert.equal(fwf['1'].inputs.unet_name, 'flux1-fill-dev.safetensors');
  assert.equal(fwf['2'].inputs.clip_name1, 'clip_l.safetensors');
  assert.equal(fwf['2'].inputs.clip_name2, 't5xxl_fp8_e4m3fn.safetensors');
  assert.equal(fwf['2'].inputs.type, 'flux');
  assert.equal(fwf['3'].inputs.vae_name, 'ae.safetensors');
  assert.equal(fwf['4'].inputs.image, '{{image_name}}');
  assert.equal(fwf['5'].inputs.image, '{{mask_name}}');
  assert.equal(fwf['5'].inputs.channel, 'red');
  assert.equal(fwf['6'].inputs.text, '{{prompt}}');
  assert.equal(fwf['7'].inputs.guidance, 30);
  assert.equal(fwf['9'].inputs.noise_mask, true);
  assert.equal(fwf['10'].inputs.lora_name, 'removal_timestep_alpha-2-1740.safetensors');
  assert.equal(fwf['10'].inputs.strength_model, 1);
  assert.equal(fwf['11'].inputs.strength, 1);
  assert.equal(fwf['12'].inputs.seed, '{{seed}}');
  assert.equal(fwf['12'].inputs.steps, '{{steps}}');
  assert.equal(fwf['12'].inputs.cfg, '{{cfg}}');
  assert.equal(fwf['12'].inputs.denoise, '{{denoise}}');
  assert.equal(fwf['12'].inputs.sampler_name, 'euler');
  assert.equal(fwf['12'].inputs.scheduler, 'normal');
  assert.equal(fwf['14'].inputs.filename_prefix, 'moguya_flux_fill');
  assert.equal(flux.workflowTemplate.includes('{{checkpoint}}'), false);
  assert.equal(flux.workflowTemplate.includes('{{mask_name}}'), true);
  assert.equal(flux.workflowTemplate.includes('CheckpointLoader'), false);

  // 安装计划：5 个模型/LoRA + 1 个工作流（临时副本已改小 sizeBytes/sha256）
  const fluxInstall = flux.install;
  assert.equal(fluxInstall.kind, 'local-comfyui');
  assert.equal(fluxInstall.models.length, 5);
  assert.deepEqual(
    fluxInstall.models.map((m) => m.path),
    FLUX_MODEL_PATHS,
  );
  assert.deepEqual(
    fluxInstall.models.map((m) => m.kind),
    ['diffusion_model', 'text_encoder', 'text_encoder', 'vae', 'lora'],
  );
  assert.ok(fluxInstall.models.every((m) => m.required === true && m.sizeBytes > 0 && m.sha256));
  assert.ok(fluxInstall.models.every((m) => m.sizeBytes < 10_000), '临时副本只写小占位模型');
  assert.equal(fluxInstall.workflow.id, 'flux1-fill-dev-api-workflow');
  assert.equal(fluxInstall.workflow.source, 'workflows/flux1-fill-dev.api.json');
  assert.equal(
    fluxInstall.workflow.target,
    'user/default/workflows/moguya/flux1-fill-dev.api.json',
  );
  assert.equal(fluxInstall.methods.length, 2);

  // ---------- 提示词修图 Qwen-Image（order 4） ----------
  const pe = res.json[3];
  assert.equal(pe.id, PROMPT_EDIT_PLUGIN_ID);
  assert.equal(pe.name, '提示词修图 Qwen-Image');
  assert.equal(pe.order, 4);
  assert.equal(pe.capability, 'image_edit');
  assert.equal(pe.capabilityLabel, '提示词修图');
  assert.deepEqual(pe.tags, ['提示词修图', '图像编辑', 'Qwen-Image 2.1']);
  assert.deepEqual(pe.maskRequiredFor, []);
  assert.equal('maskOutline' in pe, false);
  assert.equal('supportsWorkflowOverride' in pe, false);
  assert.deepEqual(pe.ui, {
    imageLayerTool: true,
    projectEntry: true,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: false,
    outpaint: false,
  });
  assert.equal(pe.defaults.prompt, PROMPT_EDIT_DEFAULT_PROMPT);
  assert.equal(pe.defaults.preserveSize, true);
  assert.equal(pe.defaults.steps, 6);
  assert.equal(pe.defaults.cfg, 1);
  assert.equal(pe.defaults.denoise, 1);
  const pewf = JSON.parse(pe.workflowTemplate);
  assert.equal(Object.keys(pewf).length, 16);
  assert.equal(pewf['8'].class_type, 'TextEncodeQwenImage21');
  assert.equal(pewf['8'].inputs.resolution, 0);
  assert.deepEqual(pewf['8'].inputs['images.image_1'], ['6', 0]);
  assert.equal(pewf['4'].inputs.lora_name, 'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors');
  assert.equal(pewf['16'].inputs.filename_prefix, 'moguya_qwen_prompt_edit');
  assert.equal(pe.workflowTemplate.includes('{{mask_name}}'), false);
  assert.equal(pe.workflowTemplate.includes('{{checkpoint}}'), false);
  assert.equal(pe.install.models.length, 4);
  assert.deepEqual(
    pe.install.models.map((m) => m.path),
    [
      'models/diffusion_models/qwen_image_2.1_int8_convrot.safetensors',
      'models/text_encoders/qwen3vl_8b_int8_convrot.safetensors',
      'models/vae/qwen_image_2.1_vae_bf16.safetensors',
      'models/loras/p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors',
    ],
  );
  assert.equal(pe.install.workflow.source, 'workflows/qwen-image-2.1-prompt-edit.api.json');
  assert.equal(
    pe.install.workflow.target,
    'user/default/workflows/moguya/qwen-image-2.1-prompt-edit.api.json',
  );

  // ---------- 扩图 Qwen-Image（order 5） ----------
  const op = res.json[4];
  assert.equal(op.id, OUTPAINT_PLUGIN_ID);
  assert.equal(op.name, '扩图 Qwen-Image');
  assert.equal(op.order, 5);
  assert.equal(op.capability, 'image_outpaint');
  assert.equal(op.capabilityLabel, '扩图');
  assert.deepEqual(op.tags, ['扩图', '外扩', 'Qwen-Image 2.1']);
  assert.deepEqual(op.maskRequiredFor, []);
  assert.equal('maskOutline' in op, false);
  assert.deepEqual(op.ui, {
    imageLayerTool: true,
    projectEntry: false,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: false,
    outpaint: true,
  });
  assert.equal(op.defaults.prompt, '');
  assert.equal(op.defaults.preserveSize, true);
  assert.equal(op.defaults.steps, 6);
  assert.equal(op.defaults.cfg, 1);
  assert.equal(op.defaults.denoise, 1);
  const opwf = JSON.parse(op.workflowTemplate);
  assert.equal(Object.keys(opwf).length, 17);
  assert.equal(opwf['5'].inputs.lora_name, 'p_q_image_2.1_outpaint_6_steps_v0.2_comfyui_bf16.safetensors');
  assert.equal(opwf['5'].inputs.strength_model, 1);
  assert.equal(opwf['9'].inputs.resolution, 0);
  assert.equal(opwf['17'].inputs.filename_prefix, 'moguya_qwen_outpaint');
  assert.equal(op.workflowTemplate.includes('{{mask_name}}'), false);
  assert.equal(op.install.models.length, 5);
  assert.equal(op.install.models[4].path, 'models/loras/p_q_image_2.1_outpaint_6_steps_v0.2_comfyui_bf16.safetensors');
  assert.equal(op.install.workflow.source, 'workflows/qwen-image-2.1-outpaint.api.json');

  // ---------- 文生图 Qwen-Image（order 6，T2I） ----------
  const t2i = res.json[5];
  assert.equal(t2i.id, TEXT_TO_IMAGE_PLUGIN_ID);
  assert.equal(t2i.name, '文生图 Qwen-Image');
  assert.equal(t2i.order, 6);
  assert.equal(t2i.capability, 'draw');
  assert.equal(t2i.capabilityLabel, '文生图');
  assert.deepEqual(t2i.tags, ['文生图', 'Qwen-Image 2.1']);
  assert.deepEqual(t2i.maskRequiredFor, []);
  assert.equal('maskOutline' in t2i, false);
  assert.deepEqual(t2i.ui, {
    imageLayerTool: false,
    projectEntry: false,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: true,
    outpaint: false,
  });
  assert.equal(t2i.defaults.prompt, TEXT_TO_IMAGE_DEFAULT_PROMPT);
  assert.equal(t2i.defaults.preserveSize, false);
  assert.equal(t2i.defaults.steps, 6);
  const twf = JSON.parse(t2i.workflowTemplate);
  assert.equal(Object.keys(twf).length, 14);
  assert.equal(twf['11'].class_type, 'EmptyLatentImage');
  assert.equal(twf['11'].inputs.width, '{{width}}');
  assert.equal(twf['11'].inputs.height, '{{height}}');
  assert.equal(twf['6'].inputs.resolution, 1024);
  assert.equal('vae' in twf['6'].inputs, false);
  assert.equal('images.image_1' in twf['6'].inputs, false);
  assert.equal(t2i.workflowTemplate.includes('{{image_name}}'), false);
  assert.equal(t2i.workflowTemplate.includes('{{mask_name}}'), false);
  assert.equal(t2i.install.models.length, 4);
  assert.equal(t2i.install.workflow.source, 'workflows/qwen-image-2.1-text-to-image.api.json');
  assert.equal(
    t2i.install.workflow.target,
    'user/default/workflows/moguya/qwen-image-2.1-text-to-image.api.json',
  );

  // ---------- 真实照片修复 RealRestorer（order 7，无遮罩、promptPresets、customNodes 安装） ----------
  const rr = res.json[6];
  assert.equal(rr.id, REALRESTORER_PLUGIN_ID);
  assert.equal(rr.name, '真实照片修复 RealRestorer');
  assert.equal(rr.version, '1.0.0');
  assert.equal(rr.order, 7);
  assert.equal(rr.type, 'local-comfyui');
  assert.deepEqual(rr.providers, ['comfyui']);
  assert.equal(rr.capability, 'photo_restoration');
  assert.equal(rr.capabilityLabel, '去模糊');
  assert.deepEqual(rr.tags, ['去模糊', '去反光', '老照片修复', '降噪']);
  assert.match(rr.description, /RealRestorer/);
  assert.match(rr.description, /照片修复/);
  assert.deepEqual(rr.maskRequiredFor, []);
  assert.equal('maskOutline' in rr, false);
  assert.equal('supportsWorkflowOverride' in rr, false);
  assert.equal(rr.enabled, true);
  assert.equal(rr.compatibility.supported, true);
  assert.deepEqual(rr.ui, {
    imageLayerTool: true,
    projectEntry: true,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: false,
    outpaint: false,
    promptPlaceholder:
      '描述要修复的问题（去模糊 / 去反光 / 老照片修复 / 降噪），或点击下方常用提示词；也可直接写英文/中文修复指令',
    promptPresets: REALRESTORER_PROMPT_PRESETS,
  });
  assert.deepEqual(
    rr.ui.promptPresets.map((preset) => preset.label),
    ['去模糊', '去反光', '老照片修复', '降噪'],
  );
  assert.equal(rr.ui.promptPresets[0].prompt, 'Please deblur the image and make it sharper');
  assert.equal(rr.ui.promptPresets[1].prompt, 'Please remove the reflection from the image.');
  assert.equal(rr.ui.promptPresets[3].prompt, 'Please remove noise from the image.');
  assert.equal(rr.defaults.prompt, REALRESTORER_DEFAULT_PROMPT);
  assert.equal(rr.defaults.preserveSize, true);
  assert.equal(rr.defaults.steps, 28);
  assert.equal(rr.defaults.cfg, 3);
  assert.equal(rr.defaults.denoise, 1);
  assert.equal(rr.defaults.brushSize, undefined);
  assert.equal('seed' in rr.defaults, false);

  // 4 节点 RealRestorer 自定义节点工作流：无遮罩、无 checkpoint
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
  assert.equal(rr.workflowTemplate.includes('{{mask_name}}'), false);
  assert.equal(rr.workflowTemplate.includes('LoadImageMask'), false);
  assert.equal(rr.workflowTemplate.includes('CheckpointLoader'), false);

  // 安装计划：20 模型/Processor + 1 自定义节点包（9 文件）+ 1 工作流（HTTP 透传 customNodes）
  assert.equal(rr.install.kind, 'local-comfyui');
  assert.equal(rr.install.models.length, 20);
  assert.equal(rr.install.models[0].path, 'models/RealRestorer/transformer/config.json');
  assert.equal(rr.install.models[19].path, 'models/RealRestorer/processor/vocab.json');
  // 注意：HTTP 测试用缩小后的 fixture manifest，sizeBytes/sha256 已被改写为小假文件的值；
  // 真实字节数（41,811,919,656 + 93,389 + 1,073）在 pluginHost.test.mjs 的真实 PLUGINS_ROOT 契约中校验。
  assert.equal(
    rr.install.models.reduce((sum, model) => sum + model.sizeBytes, 0),
    fixture.realrestorer.manifest.install.models.reduce((sum, model) => sum + model.sizeBytes, 0),
  );
  assert.equal(rr.install.customNodes.length, 1);
  const rrPack = rr.install.customNodes[0];
  assert.equal(rrPack.id, 'comfyui-realrestorer');
  assert.equal(rrPack.name, 'ComfyUI-RealRestorer 自定义节点');
  assert.equal(rrPack.target, REALRESTORER_NODE_TARGET);
  assert.equal(rrPack.repo, 'https://github.com/yfyang007/ComfyUI-RealRestorer');
  assert.equal(rrPack.commit, 'da52adedd780244ff2f104899fb110ea929c06c9');
  assert.equal(rrPack.files.length, 9);
  assert.deepEqual(
    rrPack.files.map((file) => file.path),
    [
      '__init__.py',
      'nodes.py',
      'realrestorer_model/__init__.py',
      'realrestorer_model/components.py',
      'realrestorer_model/dit.py',
      'realrestorer_model/layers.py',
      'realrestorer_model/pipeline.py',
      'realrestorer_model/scheduler.py',
      'realrestorer_model/weight_loader.py',
    ],
  );
  assert.equal(
    rrPack.files.reduce((sum, file) => sum + file.sizeBytes, 0),
    fixture.realrestorer.nodeFiles.reduce((sum, file) => sum + file.sizeBytes, 0),
  );
  assert.ok(rrPack.files.every((file) => file.url.startsWith('https://raw.githubusercontent.com/')));
  // 真实 manifest 的字节数不受 fixture shrink 影响：20 模型 41,811,919,656 + 9 节点文件 93,389 + 工作流 1,073 = 41,812,014,118
  assert.equal(
    REAL_REALRESTORER_MANIFEST.install.models.reduce((sum, model) => sum + model.sizeBytes, 0),
    41811919656,
  );
  assert.equal(
    REAL_REALRESTORER_MANIFEST.install.customNodes[0].files.reduce(
      (sum, file) => sum + file.sizeBytes,
      0,
    ),
    93389,
  );
  const rrWorkflowSourceStat = await fs.stat(
    path.join(PLUGINS_ROOT, REALRESTORER_PLUGIN_ID, 'workflows', 'realrestorer.api.json'),
  );
  assert.equal(
    REAL_REALRESTORER_MANIFEST.install.models.reduce((sum, model) => sum + model.sizeBytes, 0) +
      REAL_REALRESTORER_MANIFEST.install.customNodes[0].files.reduce(
        (sum, file) => sum + file.sizeBytes,
        0,
      ) +
      rrWorkflowSourceStat.size,
    41812014118,
    'RealRestorer 安装体积 41,812,014,118 字节',
  );
  assert.equal(rr.install.workflow.id, 'realrestorer-api');
  assert.equal(rr.install.workflow.source, 'workflows/realrestorer.api.json');
  assert.equal(rr.install.workflow.target, REALRESTORER_WORKFLOW_TARGET);
  assert.equal(rr.install.methods.length, 2);
  assert.deepEqual(rr.install.methods.map((m) => m.where), ['local-comfyui', 'comfyui']);
  assert.equal(rr.install.notes.length, 6);
  assert.equal(rr.installStatus.ok, false, '未填 installDir 时应报错');
  assert.ok(rr.installStatus.totalBytes > 0);
  const rrShrunkTotalBytes = rr.installStatus.totalBytes;

  // ---------- 抠图 Qwen-Image（order 8，3 共享模型 + 1 工作流、maskOutline、9 节点 RGBA 工作流） ----------
  const m = res.json[7];
  assert.equal(m.id, MATTING_PLUGIN_ID);
  assert.equal(m.name, '抠图 Qwen-Image');
  assert.equal(m.version, '1.0.0');
  assert.equal(m.order, 8);
  assert.equal(m.type, 'local-comfyui');
  assert.deepEqual(m.providers, ['comfyui']);
  assert.equal(m.capability, 'matting');
  assert.equal(m.capabilityLabel, '抠图');
  assert.deepEqual(m.tags, ['抠图', '透明背景', '主体提取', 'Qwen-Image 2.1']);
  assert.match(m.description, /RGBA|透明/);
  assert.deepEqual(m.maskRequiredFor, []);
  assert.deepEqual(m.maskOutline, REAL_MATTING_MANIFEST.maskOutline);
  assert.equal('supportsWorkflowOverride' in m, false);
  assert.equal(m.enabled, true);
  assert.equal(m.compatibility.supported, true);
  assert.deepEqual(m.ui, {
    imageLayerTool: true,
    projectEntry: true,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: false,
    outpaint: false,
    promptPlaceholder: REAL_MATTING_MANIFEST.ui.promptPlaceholder,
    promptPresets: REAL_MATTING_MANIFEST.ui.promptPresets,
  });
  assert.deepEqual(
    m.ui.promptPresets.map((preset) => preset.label),
    ['自动抠图', '保留人物', '保留商品', '保留宠物'],
  );
  assert.equal(m.defaults.prompt, MATTING_DEFAULT_PROMPT);
  assert.equal(m.defaults.preserveSize, true);
  assert.equal(m.defaults.brushSize, 80);
  assert.equal(m.defaults.steps, 25);
  assert.equal(m.defaults.cfg, 1);
  assert.equal(m.defaults.denoise, 1);
  assert.equal('seed' in m.defaults, false);
  assert.equal('timeoutMs' in m.defaults, false);

  // 9 节点官方背景移除工作流：TextEncodeQwenImage21 image_1 + resolution 0 → SaveImageAdvanced 显式 RGBA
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
  assert.equal(Object.keys(mwf).length, 9);
  assert.equal(mwf['5'].inputs.image, '{{image_name}}');
  assert.equal(mwf['6'].inputs.prompt, '{{prompt}}');
  assert.equal(mwf['6'].inputs.resolution, 0);
  assert.deepEqual(mwf['6'].inputs['images.image_1'], ['5', 0]);
  assert.equal(mwf['7'].inputs.steps, '{{steps}}');
  assert.equal(mwf['7'].inputs.sampler_name, 'euler');
  assert.equal(mwf['7'].inputs.scheduler, 'simple');
  assert.equal(mwf['9'].inputs.filename_prefix, 'moguya_qwen_matting');
  assert.equal(mwf['9'].inputs.format, 'png');
  assert.equal(mwf['9'].inputs['format.bit_depth'], '8-bit');
  assert.equal(mwf['9'].inputs['format.channels'], 'RGBA (4 channels)');
  assert.equal(mwf['9'].inputs['format.input_color_space'], 'sRGB');
  assert.equal(m.workflowTemplate.includes('{{mask_name}}'), false);
  assert.equal(m.workflowTemplate.includes('LoadImageMask'), false);
  assert.equal(m.workflowTemplate.includes('LoraLoader'), false, '抠图不使用 6 步 LoRA');
  assert.equal(m.workflowTemplate.includes('CheckpointLoader'), false);

  // 安装计划：3 个共享基础模型（与 Qwen 物体移除同 path/sha）+ 1 个 RGBA 工作流 = 4 项；无 LoRA、无 customNodes
  assert.equal(m.install.kind, 'local-comfyui');
  assert.equal(m.install.models.length, 3);
  assert.deepEqual(
    m.install.models.map((model) => model.path),
    [
      'models/diffusion_models/qwen_image_2.1_int8_convrot.safetensors',
      'models/text_encoders/qwen3vl_8b_int8_convrot.safetensors',
      'models/vae/qwen_image_2.1_vae_bf16.safetensors',
    ],
  );
  assert.deepEqual(
    m.install.models.map((model) => model.id),
    ['qwen-image-2.1-int8', 'qwen3vl-8b-int8', 'qwen-image-2.1-vae'],
  );
  for (const model of m.install.models) {
    const qwenModel = res.json[0].install.models.find((item) => item.path === model.path);
    assert.ok(qwenModel, `Qwen 物体移除应声明共享模型 ${model.path}`);
    assert.equal(model.sizeBytes, qwenModel.sizeBytes, `共享模型 ${model.path} 的 fixture size 应一致`);
    assert.equal(model.sha256, qwenModel.sha256, `共享模型 ${model.path} 的 fixture sha 应一致`);
  }
  assert.equal(
    m.install.models.reduce((sum, model) => sum + model.sizeBytes, 0),
    fixture.matting.manifest.install.models.reduce((sum, model) => sum + model.sizeBytes, 0),
  );
  // 真实 manifest（未被 fixture shrink）的 3 模型合计：17,283,091,112 B，无 6 步 LoRA
  assert.equal(
    REAL_MATTING_MANIFEST.install.models.reduce((sum, model) => sum + model.sizeBytes, 0),
    17283091112,
  );
  assert.equal(REAL_MATTING_MANIFEST.install.models.some((model) => model.kind === 'lora'), false);
  assert.equal(REAL_MATTING_MANIFEST.install.models.length, 3);
  assert.equal('customNodes' in m.install, false, '抠图不需要自定义节点');
  assert.equal('customNodes' in REAL_MATTING_MANIFEST.install, false);
  assert.equal(m.install.workflow.id, 'qwen-image-2.1-matting-api');
  assert.equal(m.install.workflow.source, 'workflows/qwen-image-2.1-matting.api.json');
  assert.equal(m.install.workflow.target, MATTING_WORKFLOW_TARGET);
  assert.equal(m.install.methods.length, 2);
  assert.deepEqual(m.install.methods.map((item) => item.where), ['local-comfyui', 'comfyui']);
  assert.ok(m.install.notes.length >= 4);
  assert.equal(m.installStatus.ok, false, '未填 installDir 时应报错');
  assert.ok(m.installStatus.totalBytes > 0);
  const mattingShrunkTotalBytes = m.installStatus.totalBytes;
  const mattingWorkflowSourceStat = await fs.stat(
    path.join(PLUGINS_ROOT, MATTING_PLUGIN_ID, 'workflows', 'qwen-image-2.1-matting.api.json'),
  );
  assert.equal(
    mattingShrunkTotalBytes,
    fixture.matting.manifest.install.models.reduce((sum, model) => sum + model.sizeBytes, 0) +
      mattingWorkflowSourceStat.size,
    '抠图总大小 = 3 个缩小后的共享模型 + 工作流模板',
  );

  // 未填 installDir → 八个插件都有 installStatus，但 ok:false 可读错误
  for (const p of res.json) {
    const noDirStatus = p.installStatus;
    assert.equal(noDirStatus.ok, false, `${p.id}: 未填 installDir 应报错`);
    assert.equal(noDirStatus.applicable, true);
    assert.equal(noDirStatus.installed, false);
    assert.equal(noDirStatus.canInstall, false);
    assert.match(noDirStatus.error, /尚未填写本地 ComfyUI 安装目录/);
  }

  // 空 installDir：RealRestorer 缺失 30 项（20 模型 + 9 节点文件 + 1 工作流）
  const emptyRealRestorerDir = path.join(fixture.tmp, 'empty-realrestorer-install');
  await fs.mkdir(emptyRealRestorerDir, { recursive: true });
  const emptyPut = await fetchJson(baseUrl, '/api/settings', {
    method: 'PUT',
    body: {
      models: [],
      comfyuiConfigs: [],
      localComfyui: {
        enabled: true,
        baseUrl: 'http://127.0.0.1:8188',
        installDir: emptyRealRestorerDir,
      },
    },
  });
  assert.deepEqual(emptyPut.json, { ok: true });
  const emptyList = await fetchJson(baseUrl, '/api/plugins');
  const rrEmpty = emptyList.json.find((p) => p.id === REALRESTORER_PLUGIN_ID);
  assert.ok(rrEmpty, '应返回 RealRestorer');
  assert.equal(rrEmpty.installStatus.ok, true);
  assert.equal(rrEmpty.installStatus.installed, false);
  assert.equal(rrEmpty.installStatus.canInstall, true);
  assert.equal(rrEmpty.installStatus.items.length, 30);
  assert.equal(rrEmpty.installStatus.missing.length, 30);
  assert.equal(rrEmpty.installStatus.missingBytes, rrEmpty.installStatus.totalBytes);
  assert.equal(rrEmpty.installStatus.totalBytes, rrShrunkTotalBytes);
  assert.deepEqual(
    rrEmpty.installStatus.missing.map((item) => item.kind),
    [
      ...Array.from({ length: 20 }, () => 'model'),
      ...Array.from({ length: 9 }, () => 'node'),
      'workflow',
    ],
  );
  assert.ok(
    rrEmpty.installStatus.missing
      .filter((item) => item.kind === 'node')
      .every((item) => item.target.startsWith(`${REALRESTORER_NODE_TARGET}/`)),
    '节点文件 target 应在 custom_nodes/ComfyUI-RealRestorer/ 下',
  );
  assert.equal(rrEmpty.installStatus.missing[20].target, 'custom_nodes/ComfyUI-RealRestorer/__init__.py');
  assert.equal(
    rrEmpty.installStatus.missing[28].target,
    'custom_nodes/ComfyUI-RealRestorer/realrestorer_model/weight_loader.py',
  );
  assert.equal(rrEmpty.installStatus.missing[29].target, REALRESTORER_WORKFLOW_TARGET);

  // 空 installDir：抠图缺失 4 项（3 共享模型 + 1 工作流）
  const mattingEmpty = emptyList.json.find((p) => p.id === MATTING_PLUGIN_ID);
  assert.ok(mattingEmpty, '应返回抠图 Qwen-Image');
  assert.equal(mattingEmpty.installStatus.ok, true);
  assert.equal(mattingEmpty.installStatus.installed, false);
  assert.equal(mattingEmpty.installStatus.canInstall, true);
  assert.equal(mattingEmpty.installStatus.items.length, 4);
  assert.equal(mattingEmpty.installStatus.missing.length, 4);
  assert.equal(mattingEmpty.installStatus.missingBytes, mattingEmpty.installStatus.totalBytes);
  assert.equal(mattingEmpty.installStatus.totalBytes, mattingShrunkTotalBytes);
  assert.deepEqual(
    mattingEmpty.installStatus.missing.map((item) => item.kind),
    ['model', 'model', 'model', 'workflow'],
  );
  assert.deepEqual(
    mattingEmpty.installStatus.missing.map((item) => item.id),
    ['qwen-image-2.1-int8', 'qwen3vl-8b-int8', 'qwen-image-2.1-vae', 'qwen-image-2.1-matting-api'],
  );
  assert.deepEqual(
    mattingEmpty.installStatus.missing.map((item) => item.target),
    [
      'models/diffusion_models/qwen_image_2.1_int8_convrot.safetensors',
      'models/text_encoders/qwen3vl_8b_int8_convrot.safetensors',
      'models/vae/qwen_image_2.1_vae_bf16.safetensors',
      MATTING_WORKFLOW_TARGET,
    ],
  );
  assert.equal(mattingEmpty.installStatus.missing[3].id, 'qwen-image-2.1-matting-api');
  assert.equal(mattingEmpty.installStatus.missing.some((item) => item.kind === 'node'), false);
  for (const p of emptyList.json) {
    assert.equal(p.installStatus.ok, true, `${p.id}: 空 installDir 应能检查`);
    assert.equal(p.installStatus.installed, false, `${p.id}: 空 installDir 应未安装`);
  }

  // 填好小模型 installDir 并启用 → 八个插件 enabled=true、installStatus.installed=true
  const enabledPut = await fetchJson(baseUrl, '/api/settings', {
    method: 'PUT',
    body: {
      models: [],
      comfyuiConfigs: [],
      localComfyui: {
        enabled: true,
        baseUrl: 'http://127.0.0.1:8188',
        installDir: fixture.installDir,
      },
      pluginSettings: { [REAL_PLUGIN_ID]: { enabled: true } },
    },
  });
  assert.deepEqual(enabledPut.json, { ok: true });
  const after = await fetchJson(baseUrl, '/api/plugins');
  assert.equal(after.json.length, 8);
  assert.deepEqual(
    after.json.map((p) => p.id),
    REAL_PLUGIN_IDS,
  );
  for (const p of after.json) {
    assert.equal(p.enabled, true, `${p.id} 应启用`);
    assert.equal(p.installStatus.ok, true);
    assert.equal(p.installStatus.installed, true);
    assert.equal(p.installStatus.missing.length, 0);
  }
  assert.deepEqual(
    after.json.map((p) => p.installStatus.items.length),
    [6, 2, 6, 5, 6, 5, 30, 4],
    '安装项数：Qwen 6 / SD 2 / FLUX 6 / 提示词修图 5 / 扩图 6 / 提示词画图 5 / RealRestorer 30 / 抠图 4',
  );
});

// ---------------------------------------------------------------------------
// 插件运行 + provider test（mock ComfyUI）
// ---------------------------------------------------------------------------

test('POST /api/plugins/run（真实 Qwen 插件 + mock ComfyUI）与 /api/providers/test；错误以 {ok:false,error} 返回', async () => {
  const mock = await startMockComfyUi();
  try {
    const set = await fetchJson(baseUrl, '/api/settings', {
      method: 'PUT',
      body: {
        models: [],
        comfyuiConfigs: [{ id: 'http-comfy', name: 'HTTP Mock ComfyUI', baseUrl: mock.baseUrl }],
        localComfyui: {
          enabled: true,
          baseUrl: mock.baseUrl,
          apiKey: 'local-http-key',
          installDir: fixture.installDir,
        },
      },
    });
    assert.deepEqual(set.json, { ok: true });

    // provider 连通性测试（保存的远程 comfyuiConfigs 仍走通用 testProvider）
    const tested = await fetchJson(baseUrl, '/api/providers/test', {
      method: 'POST',
      body: { kind: 'comfyui', id: 'http-comfy' },
    });
    assert.equal(tested.status, 200);
    assert.equal(tested.json.ok, true);
    assert.match(tested.json.message, /已连接 ComfyUI/);
    assert.deepEqual(tested.json.details.checkpoints, [
      'mock-checkpoint.safetensors',
      'mock-checkpoint-2.safetensors',
    ]);
    assert.equal(tested.json.details.firstCheckpoint, 'mock-checkpoint.safetensors');

    // provider 测试支持未保存草稿 config（target.config 优先于已保存配置）
    const draftComfy = await fetchJson(baseUrl, '/api/providers/test', {
      method: 'POST',
      body: { kind: 'comfyui', id: 'draft-comfy', config: { id: 'draft-comfy', baseUrl: mock.baseUrl } },
    });
    assert.equal(draftComfy.status, 200);
    assert.equal(draftComfy.json.ok, true, draftComfy.json.ok ? '' : draftComfy.json.message);
    assert.equal(draftComfy.json.details.baseUrl, mock.baseUrl);
    assert.equal(draftComfy.json.details.firstCheckpoint, 'mock-checkpoint.safetensors');

    const draftLlm = await fetchJson(baseUrl, '/api/providers/test', {
      method: 'POST',
      body: {
        kind: 'llm',
        id: 'draft-llm',
        config: {
          id: 'draft-llm',
          apiUrl: 'http://127.0.0.1:9/v1',
          apiKey: 'sk-draft',
          model: 'draft-model',
          capabilityKeys: ['remove_watermark'],
        },
      },
    });
    assert.equal(draftLlm.status, 200);
    assert.equal(draftLlm.json.ok, true, draftLlm.json.ok ? '' : draftLlm.json.message);
    assert.equal(draftLlm.json.details.model, 'draft-model');
    assert.equal(draftLlm.json.details.endpoint, 'http://127.0.0.1:9/v1/images/edits');

    // 运行插件：真实 Qwen 插件 + localComfyui；有 mask 时宿主画红轮廓并追加 promptSuffix
    const checkpointCallsBeforeRun = mock.state.checkpointCalls.length;
    const run = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: REAL_PLUGIN_ID,
        image: INPUT_IMAGE,
        mask: INPUT_MASK,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
        prompt: 'via http api',
        options: { seed: 13579, steps: 12, timeoutMs: 10_000 },
      },
    });
    assert.equal(run.status, 200);
    assert.equal(run.json.ok, true, run.json.ok ? '' : run.json.error);
    assert.match(run.json.image, /^data:image\/png;base64,/);
    const outMeta = await imageMeta(decodeDataUrl(run.json.image).buffer);
    assert.equal(outMeta.width, 32);
    assert.equal(outMeta.height, 24);
    assert.equal(run.json.meta.pluginId, REAL_PLUGIN_ID);
    assert.equal(run.json.meta.providerKind, 'comfyui');
    assert.equal(run.json.meta.providerType, 'local-comfyui');
    assert.equal(run.json.meta.providerId, 'local');
    assert.equal(run.json.meta.maskOutlineApplied, true);
    assert.equal(run.json.meta.preserveSize, true);
    assert.equal(run.json.meta.width, 32);
    assert.equal(run.json.meta.height, 24);
    assert.equal(run.json.meta.checkpoint, '');

    // 仅上传 1 张红轮廓图（不传 mask）；17 节点 Qwen 工作流；不查询 checkpoint
    assert.equal(mock.state.uploads.length, 1);
    assert.equal(mock.state.uploads[0].headers.authorization, 'Bearer local-http-key');
    assert.equal(mock.state.uploads.some((u) => /-mask\.png$/.test(u.filename)), false);
    assert.equal(mock.state.promptCalls.length, 1);
    assert.equal(mock.state.promptCalls[0].headers.authorization, 'Bearer local-http-key');
    const wf = mock.state.promptCalls[0].workflow;
    assert.equal(Object.keys(wf).length, 17);
    assert.equal(wf['9'].class_type, 'TextEncodeQwenImage21');
    assert.equal(wf['9'].inputs.prompt, `via http api ${PRESERVE_PROMPT} ${PROMPT_SUFFIX}`);
    assert.equal(wf['9'].inputs.negative_prompt, '');
    assert.equal(wf['11'].class_type, 'RandomNoise');
    assert.equal(wf['11'].inputs.noise_seed, 13579);
    assert.equal(typeof wf['11'].inputs.noise_seed, 'number');
    assert.equal(wf['10'].inputs.cfg, 1, 'Qwen 工作流 cfg 固定为 1，options.steps 等不参与');
    assert.equal(JSON.stringify(wf).includes('{{'), false);
    assert.equal(JSON.stringify(wf).includes('CheckpointLoader'), false);
    assert.equal(
      mock.state.checkpointCalls.length,
      checkpointCallsBeforeRun,
      '运行 Qwen 工作流不应额外查询 /object_info',
    );

    // 非法 JSON → 400
    const badJson = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: '{ not json',
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.ok, false);
    assert.match(badJson.json.error, /不是有效的 JSON/);

    // 插件不存在 → HTTP 200 + ok:false
    const missingPlugin = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: 'no-such-plugin',
        image: INPUT_IMAGE,
        provider: { kind: 'comfyui', id: 'local' },
      },
    });
    assert.equal(missingPlugin.status, 200);
    assert.equal(missingPlugin.json.ok, false);
    assert.match(missingPlugin.json.error, /读取 plugin.json 失败/);

    // 缺图片 → 可读错误（安装检查通过后才会检查图片）
    const noImage = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: { pluginId: REAL_PLUGIN_ID, provider: { kind: 'comfyui', id: 'local' } },
    });
    assert.equal(noImage.status, 200);
    assert.equal(noImage.json.ok, false);
    assert.match(noImage.json.error, /输入图片必须是 data URL/);

    // 以上失败都发生在调用 mock 之前：mock 的调用次数不应变化
    assert.equal(mock.state.promptCalls.length, 1);
    assert.equal(mock.state.uploads.length, 1);
  } finally {
    await mock.close();
  }
});

test('POST /api/plugins/run（本地 ComfyUI）：pluginSettings 默认值生效、禁用插件/停用本地配置返回错误', async () => {
  const mock = await startMockComfyUi();
  try {
    const settingsFor = (pluginEnabled = true) => ({
      models: [],
      comfyuiConfigs: [],
      localComfyui: {
        enabled: true,
        baseUrl: mock.baseUrl,
        apiKey: 'local-http-key',
        defaultCheckpoint: 'local-http.ckpt',
        installDir: fixture.installDir,
      },
      pluginSettings: {
        [REAL_PLUGIN_ID]: {
          enabled: pluginEnabled,
          prompt: 'local http prompt',
          steps: 9,
          preserveSize: false,
        },
      },
    });

    const put = await fetchJson(baseUrl, '/api/settings', {
      method: 'PUT',
      body: settingsFor(true),
    });
    assert.deepEqual(put.json, { ok: true });

    // 不传 prompt / negativePrompt：使用 pluginSettings 的 prompt 与 preserveSize（false → 保留 64x48）
    // 连接、apiKey 来自 settings.localComfyui（comfyuiConfigs 为空）
    const run = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: REAL_PLUGIN_ID,
        image: INPUT_IMAGE,
        mask: INPUT_MASK,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
        options: { seed: 24680, timeoutMs: 10_000 },
      },
    });
    assert.equal(run.status, 200);
    assert.equal(run.json.ok, true, run.json.ok ? '' : run.json.error);
    assert.match(run.json.image, /^data:image\/png;base64,/);
    const outMeta = await imageMeta(decodeDataUrl(run.json.image).buffer);
    assert.equal(outMeta.width, 64);
    assert.equal(outMeta.height, 48);
    assert.equal(run.json.meta.pluginId, REAL_PLUGIN_ID);
    assert.equal(run.json.meta.providerKind, 'comfyui');
    assert.equal(run.json.meta.providerType, 'local-comfyui');
    assert.equal(run.json.meta.providerId, 'local');
    assert.equal(run.json.meta.preserveSize, false);
    assert.equal(run.json.meta.width, 64);
    assert.equal(run.json.meta.height, 48);
    assert.equal(run.json.meta.maskOutlineApplied, true);
    assert.equal(run.json.meta.checkpoint, '');

    assert.equal(mock.state.uploads.length, 1);
    assert.equal(mock.state.promptCalls.length, 1);
    assert.equal(mock.state.promptCalls[0].headers.authorization, 'Bearer local-http-key');
    assert.equal(mock.state.checkpointCalls.length, 0, 'Qwen 工作流不应查询 checkpoint');
    const wf = mock.state.promptCalls[0].workflow;
    assert.equal(Object.keys(wf).length, 17);
    assert.equal(wf['9'].inputs.prompt, `local http prompt ${PRESERVE_PROMPT} ${PROMPT_SUFFIX}`);
    assert.equal(wf['9'].inputs.negative_prompt, '');
    assert.equal(wf['11'].inputs.noise_seed, 24680);
    assert.equal(wf['10'].inputs.cfg, 1);
    assert.equal(JSON.stringify(wf).includes('{{'), false);

    // 插件列表反映 enabled=true 且安装完成
    let plugins = await fetchJson(baseUrl, '/api/plugins');
    const listed = plugins.json.find((p) => p.id === REAL_PLUGIN_ID);
    assert.equal(listed.enabled, true);
    assert.equal(listed.installStatus.installed, true);

    // 通过 PUT settings 禁用插件：列表 enabled=false，运行返回可读错误且不再发起 ComfyUI 请求
    const putDisabled = await fetchJson(baseUrl, '/api/settings', {
      method: 'PUT',
      body: settingsFor(false),
    });
    assert.deepEqual(putDisabled.json, { ok: true });
    plugins = await fetchJson(baseUrl, '/api/plugins');
    assert.equal(plugins.json.find((p) => p.id === REAL_PLUGIN_ID).enabled, false);

    const disabledRun = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: REAL_PLUGIN_ID,
        image: INPUT_IMAGE,
        mask: INPUT_MASK,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
      },
    });
    assert.equal(disabledRun.status, 200);
    assert.equal(disabledRun.json.ok, false);
    assert.match(disabledRun.json.error, /已禁用/);
    assert.equal(mock.state.uploads.length, 1, '禁用后不应再上传');
    assert.equal(mock.state.promptCalls.length, 1, '禁用后不应再提交工作流');

    // 插件启用但本地 ComfyUI 停用：返回可读配置错误，不发起请求
    const putLocalOff = await fetchJson(baseUrl, '/api/settings', {
      method: 'PUT',
      body: {
        ...settingsFor(true),
        localComfyui: { ...settingsFor(true).localComfyui, enabled: false },
      },
    });
    assert.deepEqual(putLocalOff.json, { ok: true });
    const localOffRun = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: REAL_PLUGIN_ID,
        image: INPUT_IMAGE,
        mask: INPUT_MASK,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
      },
    });
    assert.equal(localOffRun.status, 200);
    assert.equal(localOffRun.json.ok, false);
    assert.match(localOffRun.json.error, /本地 ComfyUI 已停用/);
    assert.equal(mock.state.uploads.length, 1);
    assert.equal(mock.state.promptCalls.length, 1);
  } finally {
    await mock.close();
  }
});

test('POST /api/plugins/run（真实 SD 1.5 插件 + mock ComfyUI）：image+mask 两张上传、9 节点固定 checkpoint、默认 20/7.5/1、request.options 覆盖、无 mask 可读错误', async () => {
  const mock = await startMockComfyUi();
  try {
    const set = await fetchJson(baseUrl, '/api/settings', {
      method: 'PUT',
      body: {
        models: [],
        comfyuiConfigs: [],
        localComfyui: {
          enabled: true,
          baseUrl: mock.baseUrl,
          apiKey: 'local-sd-http-key',
          defaultCheckpoint: 'connection-default-should-not-be-used.safetensors',
          installDir: fixture.installDir,
        },
        pluginSettings: { [SD15_PLUGIN_ID]: { enabled: true } },
      },
    });
    assert.deepEqual(set.json, { ok: true });

    // 1) 默认：只给 seed；manifest.defaults 的 prompt/negativePrompt 与 20/7.5/1 生效；上传 image+mask 两张
    const defaultsRun = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: SD15_PLUGIN_ID,
        image: INPUT_IMAGE,
        mask: INPUT_MASK,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
        options: { seed: 13579, timeoutMs: 10_000 },
      },
    });
    assert.equal(defaultsRun.status, 200);
    assert.equal(defaultsRun.json.ok, true, defaultsRun.json.ok ? '' : defaultsRun.json.error);
    assert.match(defaultsRun.json.image, /^data:image\/png;base64,/);
    assert.equal(defaultsRun.json.meta.pluginId, SD15_PLUGIN_ID);
    assert.equal(defaultsRun.json.meta.providerKind, 'comfyui');
    assert.equal(defaultsRun.json.meta.providerType, 'local-comfyui');
    assert.equal(defaultsRun.json.meta.providerId, 'local');
    assert.equal(defaultsRun.json.meta.variant, 'sd15-inpainting');
    assert.equal(defaultsRun.json.meta.preserveSize, true);
    assert.equal(defaultsRun.json.meta.width, 32);
    assert.equal(defaultsRun.json.meta.height, 24);
    assert.equal(defaultsRun.json.meta.checkpoint, '');
    assert.equal('maskOutlineApplied' in defaultsRun.json.meta, false, 'SD 没有 maskOutline');

    assert.equal(mock.state.uploads.length, 2, 'SD 有遮罩时上传 image 与 mask 两张（Qwen 只传 1 张红轮廓图）');
    const imageUpload = mock.state.uploads.find((u) => /-image\.png$/.test(u.filename));
    const maskUpload = mock.state.uploads.find((u) => /-mask\.png$/.test(u.filename));
    assert.ok(imageUpload, '应上传 -image.png');
    assert.ok(maskUpload, '应上传 -mask.png');
    assert.notEqual(imageUpload.filename, maskUpload.filename);
    assert.equal(imageUpload.field, 'image');
    assert.equal(maskUpload.field, 'image');
    assert.equal(imageUpload.headers.authorization, 'Bearer local-sd-http-key');
    assert.equal(maskUpload.headers.authorization, 'Bearer local-sd-http-key');

    assert.equal(mock.state.promptCalls.length, 1);
    assert.equal(mock.state.promptCalls[0].headers.authorization, 'Bearer local-sd-http-key');
    const wf = mock.state.promptCalls[0].workflow;
    assert.equal(Object.keys(wf).length, 9);
    assert.equal(wf['1'].class_type, 'CheckpointLoaderSimple');
    assert.equal(wf['1'].inputs.ckpt_name, SD15_CHECKPOINT_FILE);
    assert.equal(wf['2'].class_type, 'LoadImage');
    assert.equal(wf['3'].class_type, 'LoadImageMask');
    assert.equal(wf['2'].inputs.image, imageUpload.filename);
    assert.equal(wf['3'].inputs.image, maskUpload.filename);
    assert.equal(wf['3'].inputs.channel, 'red');
    assert.equal(wf['4'].class_type, 'VAEEncodeForInpaint');
    assert.equal(wf['4'].inputs.grow_mask_by, 6);
    assert.equal(wf['5'].class_type, 'CLIPTextEncode');
    assert.equal(wf['5'].inputs.text, SD15_DEFAULT_PROMPT);
    assert.equal(wf['6'].class_type, 'CLIPTextEncode');
    assert.equal(wf['6'].inputs.text, SD15_DEFAULT_NEGATIVE);
    assert.equal(wf['7'].class_type, 'KSampler');
    assert.equal(wf['7'].inputs.seed, 13579);
    assert.equal(typeof wf['7'].inputs.seed, 'number');
    assert.equal(wf['7'].inputs.steps, 20);
    assert.equal(wf['7'].inputs.cfg, 7.5);
    assert.equal(wf['7'].inputs.denoise, 1);
    assert.equal(wf['7'].inputs.sampler_name, 'dpmpp_2m');
    assert.equal(wf['7'].inputs.scheduler, 'karras');
    assert.equal(wf['9'].class_type, 'SaveImage');
    assert.equal(JSON.stringify(wf).includes('{{'), false);
    assert.equal(mock.state.checkpointCalls.length, 0, '固定 checkpoint 不查询 /object_info');
    assert.equal(mock.state.requests.some((r) => r.path.includes('object_info')), false);

    // 2) request.options 覆盖 manifest 默认值（steps=8、cfg=6.5、denoise=0.6），提示词也由请求覆盖
    const overrideRun = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: SD15_PLUGIN_ID,
        image: INPUT_IMAGE,
        mask: INPUT_MASK,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
        prompt: 'via http sd15',
        negativePrompt: 'http sd15 negative',
        options: { seed: 24680, steps: 8, cfg: 6.5, denoise: 0.6, timeoutMs: 10_000 },
      },
    });
    assert.equal(overrideRun.status, 200);
    assert.equal(overrideRun.json.ok, true, overrideRun.json.ok ? '' : overrideRun.json.error);
    assert.equal(mock.state.uploads.length, 4, '第二次运行再上传 image+mask 两张');
    assert.equal(mock.state.promptCalls.length, 2);
    const wf2 = mock.state.promptCalls[1].workflow;
    assert.equal(wf2['7'].inputs.seed, 24680);
    assert.equal(wf2['7'].inputs.steps, 8);
    assert.equal(wf2['7'].inputs.cfg, 6.5);
    assert.equal(wf2['7'].inputs.denoise, 0.6);
    assert.equal(wf2['5'].inputs.text, 'via http sd15');
    assert.equal(wf2['6'].inputs.text, 'http sd15 negative');
    assert.equal(wf2['1'].inputs.ckpt_name, SD15_CHECKPOINT_FILE);
    assert.equal(mock.state.checkpointCalls.length, 0);

    // 3) 无 mask：SD 插件给出可读错误，不再上传/提交
    const noMaskRun = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: SD15_PLUGIN_ID,
        image: INPUT_IMAGE,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
      },
    });
    assert.equal(noMaskRun.status, 200);
    assert.equal(noMaskRun.json.ok, false);
    assert.match(noMaskRun.json.error, /SD 1\.5 Inpainting 需要先涂抹/);
    assert.equal(mock.state.uploads.length, 4, '无遮罩时不应再上传');
    assert.equal(mock.state.promptCalls.length, 2, '无遮罩时不应再提交工作流');
  } finally {
    await mock.close();
  }
});

test('POST /api/plugins/run（真实 FLUX.1 Fill Dev 插件 + mock ComfyUI）：image+mask 两张上传、14 节点 fill 工作流、默认 20/1/1、guidance 30 / LoRA 1 固定、无 /object_info、无 mask 可读错误', async () => {
  const mock = await startMockComfyUi();
  try {
    const set = await fetchJson(baseUrl, '/api/settings', {
      method: 'PUT',
      body: {
        models: [],
        comfyuiConfigs: [],
        localComfyui: {
          enabled: true,
          baseUrl: mock.baseUrl,
          apiKey: 'local-flux-http-key',
          defaultCheckpoint: 'connection-default-should-not-be-used.safetensors',
          installDir: fixture.installDir,
        },
        pluginSettings: { [FLUX_PLUGIN_ID]: { enabled: true } },
      },
    });
    assert.deepEqual(set.json, { ok: true });

    // 1) 默认：只给 seed；manifest 默认提示词与 20/1/1 生效；guidance 30 / LoRA 1 固定
    const defaultsRun = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: FLUX_PLUGIN_ID,
        image: INPUT_IMAGE,
        mask: INPUT_MASK,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
        options: { seed: 97531, timeoutMs: 10_000 },
      },
    });
    assert.equal(defaultsRun.status, 200);
    assert.equal(defaultsRun.json.ok, true, defaultsRun.json.ok ? '' : defaultsRun.json.error);
    assert.match(defaultsRun.json.image, /^data:image\/png;base64,/);
    assert.equal(defaultsRun.json.meta.pluginId, FLUX_PLUGIN_ID);
    assert.equal(defaultsRun.json.meta.providerKind, 'comfyui');
    assert.equal(defaultsRun.json.meta.providerType, 'local-comfyui');
    assert.equal(defaultsRun.json.meta.providerId, 'local');
    assert.equal(defaultsRun.json.meta.variant, 'flux1-fill-dev-object-removal');
    assert.equal(defaultsRun.json.meta.modelRepo, 'black-forest-labs/FLUX.1-Fill-dev');
    assert.equal(defaultsRun.json.meta.loraRepo, 'lrzjason/ObjectRemovalFluxFill');
    assert.equal(defaultsRun.json.meta.preserveSize, true);
    assert.equal(defaultsRun.json.meta.width, 32);
    assert.equal(defaultsRun.json.meta.height, 24);
    assert.equal(defaultsRun.json.meta.checkpoint, '');
    assert.equal('maskOutlineApplied' in defaultsRun.json.meta, false, 'FLUX 没有 maskOutline');

    assert.equal(mock.state.uploads.length, 2, 'FLUX 有遮罩时上传 image 与 mask 两张');
    const imageUpload = mock.state.uploads.find((u) => /-image\.png$/.test(u.filename));
    const maskUpload = mock.state.uploads.find((u) => /-mask\.png$/.test(u.filename));
    assert.ok(imageUpload, '应上传 -image.png');
    assert.ok(maskUpload, '应上传 -mask.png');
    assert.notEqual(imageUpload.filename, maskUpload.filename);
    assert.equal(imageUpload.field, 'image');
    assert.equal(maskUpload.field, 'image');
    assert.equal(imageUpload.headers.authorization, 'Bearer local-flux-http-key');
    assert.equal(maskUpload.headers.authorization, 'Bearer local-flux-http-key');

    assert.equal(mock.state.promptCalls.length, 1);
    assert.equal(mock.state.promptCalls[0].headers.authorization, 'Bearer local-flux-http-key');
    const wf = mock.state.promptCalls[0].workflow;
    assert.equal(Object.keys(wf).length, 14);
    assert.equal(wf['1'].class_type, 'UNETLoader');
    assert.equal(wf['1'].inputs.unet_name, 'flux1-fill-dev.safetensors');
    assert.equal(wf['2'].class_type, 'DualCLIPLoader');
    assert.equal(wf['2'].inputs.clip_name1, 'clip_l.safetensors');
    assert.equal(wf['2'].inputs.clip_name2, 't5xxl_fp8_e4m3fn.safetensors');
    assert.equal(wf['2'].inputs.type, 'flux');
    assert.equal(wf['3'].class_type, 'VAELoader');
    assert.equal(wf['3'].inputs.vae_name, 'ae.safetensors');
    assert.equal(wf['4'].class_type, 'LoadImage');
    assert.equal(wf['4'].inputs.image, imageUpload.filename);
    assert.equal(wf['5'].class_type, 'LoadImageMask');
    assert.equal(wf['5'].inputs.image, maskUpload.filename);
    assert.equal(wf['5'].inputs.channel, 'red');
    assert.equal(wf['6'].class_type, 'CLIPTextEncode');
    assert.equal(wf['6'].inputs.text, FLUX_DEFAULT_PROMPT);
    assert.equal(wf['7'].class_type, 'FluxGuidance');
    assert.equal(wf['7'].inputs.guidance, 30);
    assert.equal(wf['8'].class_type, 'ConditioningZeroOut');
    assert.equal(wf['9'].class_type, 'InpaintModelConditioning');
    assert.equal(wf['9'].inputs.noise_mask, true);
    assert.deepEqual(wf['9'].inputs.positive, ['7', 0]);
    assert.deepEqual(wf['9'].inputs.negative, ['8', 0]);
    assert.equal(wf['10'].class_type, 'LoraLoaderModelOnly');
    assert.equal(wf['10'].inputs.lora_name, 'removal_timestep_alpha-2-1740.safetensors');
    assert.equal(wf['10'].inputs.strength_model, 1);
    assert.equal(wf['11'].class_type, 'DifferentialDiffusion');
    assert.equal(wf['11'].inputs.strength, 1);
    assert.equal(wf['12'].class_type, 'KSampler');
    assert.equal(wf['12'].inputs.seed, 97531);
    assert.equal(typeof wf['12'].inputs.seed, 'number');
    assert.equal(wf['12'].inputs.steps, 20);
    assert.equal(wf['12'].inputs.cfg, 1);
    assert.equal(wf['12'].inputs.denoise, 1);
    assert.equal(wf['12'].inputs.sampler_name, 'euler');
    assert.equal(wf['12'].inputs.scheduler, 'normal');
    assert.equal(wf['13'].class_type, 'VAEDecode');
    assert.equal(wf['14'].class_type, 'SaveImage');
    assert.equal(JSON.stringify(wf).includes('{{'), false);
    assert.equal(mock.state.checkpointCalls.length, 0, 'FLUX 固定 UNET 工作流不查 /object_info');
    assert.equal(mock.state.requests.some((r) => r.path.includes('object_info')), false);

    // 2) request.options 覆盖 prompt/steps/cfg/denoise；guidance 30 与 LoRA 1 仍由模板固定
    const overrideRun = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: FLUX_PLUGIN_ID,
        image: INPUT_IMAGE,
        mask: INPUT_MASK,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
        prompt: 'via http flux',
        options: {
          seed: 24680,
          steps: 12,
          cfg: 2.5,
          denoise: 0.8,
          guidance: 99,
          loraStrength: 0.1,
          timeoutMs: 10_000,
        },
      },
    });
    assert.equal(overrideRun.status, 200);
    assert.equal(overrideRun.json.ok, true, overrideRun.json.ok ? '' : overrideRun.json.error);
    assert.equal(mock.state.uploads.length, 4, '第二次运行再上传 image+mask 两张');
    assert.equal(mock.state.promptCalls.length, 2);
    const wf2 = mock.state.promptCalls[1].workflow;
    assert.equal(wf2['6'].inputs.text, 'via http flux');
    assert.equal(wf2['12'].inputs.seed, 24680);
    assert.equal(wf2['12'].inputs.steps, 12);
    assert.equal(wf2['12'].inputs.cfg, 2.5);
    assert.equal(wf2['12'].inputs.denoise, 0.8);
    assert.equal(wf2['7'].inputs.guidance, 30, 'FluxGuidance 30 固定，不被 request.options 覆盖');
    assert.equal(wf2['10'].inputs.strength_model, 1, 'LoRA 强度 1 固定，不被 request.options 覆盖');
    assert.equal(wf2['9'].inputs.noise_mask, true);
    assert.equal(wf2['12'].inputs.sampler_name, 'euler');
    assert.equal(wf2['12'].inputs.scheduler, 'normal');
    assert.equal(mock.state.checkpointCalls.length, 0);

    // 3) 无 mask：FLUX 插件给出可读错误，不再上传/提交
    const noMaskRun = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: FLUX_PLUGIN_ID,
        image: INPUT_IMAGE,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
      },
    });
    assert.equal(noMaskRun.status, 200);
    assert.equal(noMaskRun.json.ok, false);
    assert.match(noMaskRun.json.error, /FLUX\.1 Fill Dev 需要先涂抹要重绘的水印\/杂物\/物体区域/);
    assert.equal(mock.state.uploads.length, 4, '无遮罩时不应再上传');
    assert.equal(mock.state.promptCalls.length, 2, '无遮罩时不应再提交工作流');
    assert.equal(mock.state.requests.some((r) => r.path.includes('object_info')), false);
  } finally {
    await mock.close();
  }
});

test('POST /api/plugins/run（新增 3 插件 + mock ComfyUI）：提示词修图无遮罩默认 prompt/16 节点、扩图 Scene 拼接、提示词画图 target 尺寸与 preserveSize=false', async () => {
  const mock = await startMockComfyUi();
  try {
    const set = await fetchJson(baseUrl, '/api/settings', {
      method: 'PUT',
      body: {
        models: [],
        comfyuiConfigs: [],
        localComfyui: {
          enabled: true,
          baseUrl: mock.baseUrl,
          installDir: fixture.installDir,
        },
      },
    });
    assert.deepEqual(set.json, { ok: true });

    // 1) 提示词修图：无遮罩、默认 prompt、16 节点、上传 1 张、不查 /object_info
    const peRun = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: PROMPT_EDIT_PLUGIN_ID,
        image: INPUT_IMAGE,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
        options: { seed: 31415, timeoutMs: 10_000 },
      },
    });
    assert.equal(peRun.status, 200);
    assert.equal(peRun.json.ok, true, peRun.json.ok ? '' : peRun.json.error);
    assert.equal(peRun.json.meta.pluginId, PROMPT_EDIT_PLUGIN_ID);
    assert.equal(peRun.json.meta.variant, 'qwen-image-2.1-prompt-edit-6step');
    assert.equal(peRun.json.meta.modelRepo, 'Qwen/Qwen-Image-2.1');
    assert.equal(peRun.json.meta.distillRepo, 'PrunaAI/P-Q-Image-2.1-Comfy');
    assert.equal(peRun.json.meta.preserveSize, true);
    assert.equal(peRun.json.meta.width, 32);
    assert.equal(peRun.json.meta.height, 24);
    assert.equal(peRun.json.meta.checkpoint, '');
    assert.equal('maskOutlineApplied' in peRun.json.meta, false);
    assert.equal(mock.state.uploads.length, 1, '提示词修图无遮罩：只上传原图 1 张');
    assert.equal(mock.state.uploads.some((u) => /-mask\.png$/.test(u.filename)), false);
    const pewf = mock.state.promptCalls[0].workflow;
    assert.equal(Object.keys(pewf).length, 16);
    assert.equal(pewf['6'].inputs.image, mock.state.uploads[0].filename);
    assert.equal(pewf['8'].inputs.prompt, PROMPT_EDIT_DEFAULT_PROMPT);
    assert.equal(pewf['8'].inputs.negative_prompt, '');
    assert.equal(pewf['10'].inputs.noise_seed, 31415);
    assert.equal(pewf['9'].inputs.cfg, 1);
    assert.equal(pewf['12'].inputs.sigmas.split(',').length, 7, '6 步 ManualSigmas');
    assert.equal(JSON.stringify(pewf).includes('{{'), false);
    assert.equal(mock.state.checkpointCalls.length, 0);

    // 2) 扩图：场景文本拼在固定指令后的 Scene:；双 LoRA、17 节点、上传 1 张
    const opRun = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: OUTPAINT_PLUGIN_ID,
        image: INPUT_IMAGE,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
        prompt: 'sunset beach',
        options: { seed: 27182, timeoutMs: 10_000 },
      },
    });
    assert.equal(opRun.status, 200);
    assert.equal(opRun.json.ok, true, opRun.json.ok ? '' : opRun.json.error);
    assert.equal(opRun.json.meta.pluginId, OUTPAINT_PLUGIN_ID);
    assert.equal(opRun.json.meta.variant, 'qwen-image-2.1-outpaint-6step');
    assert.equal(opRun.json.meta.modelRepo, 'PrunaAI/P-Q-Image-2.1-Outpaint');
    assert.equal(opRun.json.meta.comfyRepo, 'PrunaAI/P-Q-Image-2.1-Outpaint-Comfy');
    assert.equal(opRun.json.meta.baseModelRepo, 'Qwen/Qwen-Image-2.1');
    assert.equal(mock.state.uploads.length, 2, '扩图无遮罩：再上传 1 张灰底画布图');
    const opwf = mock.state.promptCalls[1].workflow;
    assert.equal(Object.keys(opwf).length, 17);
    assert.equal(opwf['9'].inputs.prompt, `${OUTPAINT_INSTRUCTION} Scene: sunset beach`);
    assert.equal(
      opwf['5'].inputs.lora_name,
      'p_q_image_2.1_outpaint_6_steps_v0.2_comfyui_bf16.safetensors',
    );
    assert.equal(opwf['10'].inputs.cfg, 1);
    assert.equal(opwf['11'].inputs.noise_seed, 27182);
    assert.equal(JSON.stringify(opwf).includes('{{'), false);
    assert.equal(mock.state.checkpointCalls.length, 0);

    // 3) 提示词画图：1×1 占位图仅满足通用宿主输入约定；目标尺寸来自 options；preserveSize=false 保留 mock 64×48
    const t2iRun = await fetchJson(baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: TEXT_TO_IMAGE_PLUGIN_ID,
        image: PLACEHOLDER_1X1,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
        prompt: 'a lighthouse at dusk',
        options: { seed: 16180, width: 1024, height: 576, preserveSize: false, timeoutMs: 10_000 },
      },
    });
    assert.equal(t2iRun.status, 200);
    assert.equal(t2iRun.json.ok, true, t2iRun.json.ok ? '' : t2iRun.json.error);
    assert.equal(t2iRun.json.meta.pluginId, TEXT_TO_IMAGE_PLUGIN_ID);
    assert.equal(t2iRun.json.meta.variant, 'qwen-image-2.1-text-to-image-6step');
    assert.equal(t2iRun.json.meta.preserveSize, false);
    assert.equal(t2iRun.json.meta.width, 64, '不缩回 1×1 占位图尺寸');
    assert.equal(t2iRun.json.meta.height, 48);
    const t2iOut = await imageMeta(decodeDataUrl(t2iRun.json.image).buffer);
    assert.equal(t2iOut.width, 64);
    assert.equal(t2iOut.height, 48);
    assert.equal(mock.state.uploads.length, 3, 'T2I 也上传 1 张 1×1 占位图（不参与生成）');
    assert.equal(mock.state.uploads[2].size < 200, true, '占位图应为很小的 1×1 PNG');
    const twf = mock.state.promptCalls[2].workflow;
    assert.equal(Object.keys(twf).length, 14);
    assert.equal(twf['11'].inputs.width, 1024);
    assert.equal(twf['11'].inputs.height, 576);
    assert.equal(twf['6'].inputs.prompt, 'a lighthouse at dusk');
    assert.equal(twf['6'].inputs.resolution, 1024);
    assert.equal(twf['8'].inputs.noise_seed, 16180);
    assert.equal(JSON.stringify(twf).includes('{{'), false);
    assert.equal(JSON.stringify(twf).length > 0 && JSON.stringify(twf).includes('moguya-'), false);
    assert.equal(mock.state.requests.some((r) => r.path.includes('object_info')), false);
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// 安装路由（隔离 server + 本地 mock 模型文件）
// ---------------------------------------------------------------------------

test('HTTP 安装路由（Qwen）：install-check / install / install-status（缺失 6 → 下载 → 已安装 → 可运行）；未知/非法/不可安装插件错误路径', async () => {
  const restoreInstallEnv = clearMoguyaEnv();
  let installFixture;
  let modelMock;
  let comfyMock;
  let server;
  try {
    installFixture = await createQwenPluginFixture({ seed: false });
    // 同时放一个非安装插件，覆盖 install-check/start 的 applicable=false 路径
    await writeLlmFixturePlugin({ pluginsRoot: installFixture.pluginsRoot });

    const files = {};
    for (const model of installFixture.manifest.install.models) {
      const file = installFixture.modelFiles.find((f) => f.path === model.path);
      files[new URL(model.url).pathname] = file.content;
    }
    modelMock = await startMockModelFiles({ files });
    process.env.MOGUYA_HF_ENDPOINT = modelMock.baseUrl;
    comfyMock = await startMockComfyUi();

    const api = createWebApiFn({
      dataDir: path.join(installFixture.tmp, 'install-http-data'),
      pluginsRoot: installFixture.pluginsRoot,
      log: quietLog,
    });
    server = await startApiServer(api);
    const installUrl = (suffix) => `/api/plugins/${REAL_PLUGIN_ID}/${suffix}`;

    // 默认设置无 installDir：check 返回 ok:false 的安装目录提示
    let check = await fetchJson(server.baseUrl, installUrl('install-check'));
    assert.equal(check.status, 200);
    assert.equal(check.json.ok, false);
    assert.equal(check.json.applicable, true);
    assert.equal(check.json.installed, false);
    assert.equal(check.json.canInstall, false);
    assert.match(check.json.error, /尚未填写本地 ComfyUI 安装目录/);

    // 尚未启动时 status 返回 {ok:true, job:null}
    let statusRes = await fetchJson(server.baseUrl, installUrl('install-status'));
    assert.equal(statusRes.status, 200);
    assert.deepEqual(statusRes.json, { ok: true, job: null });

    // 保存 installDir（绝对路径）与本地 ComfyUI 连接
    const put = await fetchJson(server.baseUrl, '/api/settings', {
      method: 'PUT',
      body: {
        models: [],
        comfyuiConfigs: [],
        localComfyui: {
          enabled: true,
          baseUrl: comfyMock.baseUrl,
          apiKey: 'local-install-key',
          installDir: installFixture.installDir,
        },
      },
    });
    assert.deepEqual(put.json, { ok: true });

    // check：缺失 6 项（5 模型 + 工作流）
    check = await fetchJson(server.baseUrl, installUrl('install-check'));
    assert.equal(check.status, 200);
    assert.equal(check.json.ok, true);
    assert.equal(check.json.applicable, true);
    assert.equal(check.json.installed, false);
    assert.equal(check.json.canInstall, true);
    assert.equal(check.json.installDir, path.resolve(installFixture.installDir));
    assert.equal(check.json.items.length, 6);
    assert.equal(check.json.missing.length, 6);
    assert.equal(check.json.missingBytes, check.json.totalBytes);
    assert.ok(check.json.missingBytes > 0);
    assert.deepEqual(
      check.json.missing.map((item) => item.kind),
      ['model', 'model', 'model', 'model', 'model', 'workflow'],
    );
    assert.ok(check.json.missing.every((item) => item.status === 'missing' && !item.installed));
    assert.match(check.json.missing[0].missingReason, /文件不存在/);

    // start：返回 {ok, job}，任务运行中。
    // 本机为 8 GB 显卡时 Qwen（最低 12 GB）会被显存闸门拦下，这里代表用户已勾选确认（acknowledgeHardwareWarning: true）；
    // 显存充足或未检测到显卡时该确认不产生副作用。
    resetPluginInstallJobs();
    const started = await fetchJson(server.baseUrl, installUrl('install'), {
      method: 'POST',
      body: { acknowledgeHardwareWarning: true },
    });
    assert.equal(started.status, 200);
    assert.equal(started.json.ok, true, started.json.ok ? '' : started.json.error);
    assert.ok(started.json.job);
    assert.equal(started.json.job.pluginId, REAL_PLUGIN_ID);
    assert.equal(started.json.job.state, 'running');
    assert.equal(started.json.job.totalBytes, check.json.totalBytes);
    assert.equal(started.json.job.files.length, 6);
    assert.equal(started.json.job.installDir, path.resolve(installFixture.installDir));

    // 轮询 install-status 直到 done
    let job = null;
    const deadline = Date.now() + 15_000;
    for (;;) {
      statusRes = await fetchJson(server.baseUrl, installUrl('install-status'));
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.json.ok, true);
      job = statusRes.json.job;
      if (job && (job.state === 'done' || job.state === 'error')) break;
      if (Date.now() > deadline) throw new Error('等待 HTTP 安装任务超时');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(job.state, 'done', job.error || '');
    assert.equal(job.doneBytes, job.totalBytes);
    assert.equal(job.files.length, 6);
    assert.ok(job.files.every((file) => file.status === 'done' && file.doneBytes === file.sizeBytes));
    assert.equal(modelMock.state.fileRequests.length, 5, '5 个模型只应各下载一次');
    assert.ok(
      modelMock.state.fileRequests.every((r) => files[r.path]),
      'MOGUYA_HF_ENDPOINT 应将 HF 地址全部重写到本地 mock',
    );

    // check 已安装；list 合并 installStatus
    check = await fetchJson(server.baseUrl, installUrl('install-check'));
    assert.equal(check.status, 200);
    assert.equal(check.json.ok, true);
    assert.equal(check.json.installed, true);
    assert.deepEqual(check.json.missing, []);
    assert.equal(check.json.missingBytes, 0);
    assert.equal(check.json.items.length, 6);
    assert.ok(check.json.items.every((item) => item.installed && item.status === 'installed'));

    const plugins = await fetchJson(server.baseUrl, '/api/plugins');
    const real = plugins.json.find((p) => p.id === REAL_PLUGIN_ID);
    assert.ok(real);
    assert.equal(real.enabled, true);
    assert.equal(real.installStatus.installed, true);
    assert.equal(real.installStatus.missing.length, 0);

    // status 保留最近一次 done 任务；再次 start 返回 alreadyInstalled 且不下载
    statusRes = await fetchJson(server.baseUrl, installUrl('install-status'));
    assert.equal(statusRes.json.job.state, 'done');
    const again = await fetchJson(server.baseUrl, installUrl('install'), { method: 'POST' });
    assert.equal(again.status, 200);
    assert.equal(again.json.ok, true);
    assert.equal(again.json.alreadyInstalled, true);
    assert.equal(again.json.job, null);
    assert.equal(modelMock.state.fileRequests.length, 5);

    // 安装完成 → 通过 HTTP 运行真实插件（mock ComfyUI）
    const run = await fetchJson(server.baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: REAL_PLUGIN_ID,
        image: INPUT_IMAGE,
        mask: INPUT_MASK,
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
        prompt: 'installed then run',
        options: { seed: 777, timeoutMs: 10_000 },
      },
    });
    assert.equal(run.status, 200);
    assert.equal(run.json.ok, true, run.json.ok ? '' : run.json.error);
    assert.equal(run.json.meta.maskOutlineApplied, true);
    assert.equal(comfyMock.state.uploads.length, 1, '有 mask 时也只上传红轮廓输入图');
    assert.equal(comfyMock.state.promptCalls.length, 1);
    const wf = comfyMock.state.promptCalls[0].workflow;
    assert.equal(Object.keys(wf).length, 17);
    assert.equal(wf['9'].inputs.prompt, `installed then run ${PRESERVE_PROMPT} ${PROMPT_SUFFIX}`);
    assert.equal(wf['11'].inputs.noise_seed, 777);
    assert.equal(comfyMock.state.checkpointCalls.length, 0);
    assert.equal(comfyMock.state.promptCalls[0].headers.authorization, 'Bearer local-install-key');

    // ---- 错误路径 ----
    // 未知插件
    let r = await fetchJson(server.baseUrl, '/api/plugins/no-such-plugin/install-check');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.match(r.json.error, /读取 plugin.json 失败/);

    r = await fetchJson(server.baseUrl, '/api/plugins/no-such-plugin/install', { method: 'POST' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.match(r.json.error, /读取 plugin.json 失败/);

    r = await fetchJson(server.baseUrl, '/api/plugins/no-such-plugin/install-status');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, job: null });

    // 非法插件 id
    r = await fetchJson(server.baseUrl, '/api/plugins/bad_id/install-check');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.match(r.json.error, /插件 id 非法/);

    // 非安装插件：check applicable=false/installed=true；start 拒绝；status 无任务
    r = await fetchJson(server.baseUrl, '/api/plugins/fixture-llm/install-check');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.applicable, false);
    assert.equal(r.json.installed, true);
    assert.equal(r.json.canInstall, false);
    assert.deepEqual(r.json.items, []);
    assert.deepEqual(r.json.missing, []);
    assert.equal(r.json.totalBytes, 0);

    r = await fetchJson(server.baseUrl, '/api/plugins/fixture-llm/install', { method: 'POST' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: false, error: '该插件没有可执行的本地安装计划' });

    r = await fetchJson(server.baseUrl, '/api/plugins/fixture-llm/install-status');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, job: null });
  } finally {
    await server?.close();
    await comfyMock?.close();
    await modelMock?.close();
    resetPluginInstallJobs();
    restoreInstallEnv();
    await installFixture?.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 项目 HTTP 流程
// ---------------------------------------------------------------------------

test('HTTP 项目流程：create → list → saveDoc（大图 asset 引用）→ loadDoc 还原 → rename', async () => {
  const created = await fetchJson(baseUrl, '/api/image-projects', {
    method: 'POST',
    body: { name: 'HTTP 项目', docWidth: 640, docHeight: 480, docBackgroundColor: '#123456' },
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.ok, true);
  assert.match(created.json.id, /^img_[A-Za-z0-9_]+$/);
  const id = created.json.id;

  try {
    let list = await fetchJson(baseUrl, '/api/image-projects');
    assert.equal(list.status, 200);
    let row = list.json.find((r) => r.id === id);
    assert.ok(row);
    assert.equal(row.name, 'HTTP 项目');
    assert.equal(row.cover_path, null);
    assert.equal('cover_url' in row, false);
    assert.equal(row.doc_width, 640);
    assert.equal(row.doc_height, 480);

    // 大图（>64KB）抽离为 asset 引用；小图保持内联
    const bigBuffer = await makeNoiseImageBuffer(256, 256);
    assert.ok(bigBuffer.length > 64 * 1024);
    const bigDataUrl = toDataUrl(bigBuffer, 'image/png');
    const smallBuffer = await makeImageBuffer({ width: 8, height: 8, color: '#00ff00' });
    const smallDataUrl = toDataUrl(smallBuffer, 'image/png');

    const save = await fetchJson(baseUrl, `/api/image-projects/${id}/doc`, {
      method: 'POST',
      body: {
        name: 'HTTP 项目改名',
        docWidth: 800,
        docHeight: 600,
        docBackgroundColor: '#000000',
        objects: [
          { id: 'big', type: 'image', src: bigDataUrl, x: 1, y: 2, width: 256, height: 256 },
          { id: 'small', type: 'image', src: smallDataUrl, x: 3, y: 4, width: 8, height: 8 },
          { id: 'txt', type: 'text', text: 'hi', x: 0, y: 0 },
        ],
      },
    });
    assert.equal(save.status, 200);
    assert.deepEqual(save.json, { ok: true });

    // document.json：大图为 asset: 引用，不含大段 base64
    const projectDir = path.join(dataDir, 'projects', id);
    const disk = JSON.parse(await fs.readFile(path.join(projectDir, 'document.json'), 'utf8'));
    assert.equal(disk.docWidth, 800);
    assert.equal(disk.docHeight, 600);
    assert.equal(disk.docBackgroundColor, '#000000');
    assert.equal(disk.objects.length, 3);
    assert.match(disk.objects[0].src, /^asset:[0-9a-f-]{36}\.png$/);
    assert.equal(JSON.stringify(disk).includes(bigBuffer.toString('base64').slice(0, 120)), false);
    assert.equal(disk.objects[1].src, smallDataUrl);
    assert.equal(disk.objects[2].text, 'hi');
    const assetFiles = await fs.readdir(path.join(projectDir, 'assets'));
    assert.equal(assetFiles.length, 1);
    assert.ok(assetFiles[0].endsWith('.png'));

    // loadDoc：还原大图 data URL 与文档字段
    const loaded = await fetchJson(baseUrl, `/api/image-projects/${id}/doc`);
    assert.equal(loaded.status, 200);
    assert.equal(loaded.json.ok, true);
    assert.equal(loaded.json.name, 'HTTP 项目改名');
    assert.equal(loaded.json.docWidth, 800);
    assert.equal(loaded.json.docHeight, 600);
    assert.equal(loaded.json.docBackgroundColor, '#000000');
    assert.equal(loaded.json.objects.length, 3);
    assert.equal(loaded.json.objects[0].src, bigDataUrl);
    assert.equal(loaded.json.objects[0].x, 1);
    assert.equal(loaded.json.objects[1].src, smallDataUrl);
    assert.deepEqual(loaded.json.objects[2], { id: 'txt', type: 'text', text: 'hi', x: 0, y: 0 });

    // 重复保存同一张大图（自动保存场景）：按内容复用已有 asset，不新增文件、内容一致
    const resave = await fetchJson(baseUrl, `/api/image-projects/${id}/doc`, {
      method: 'POST',
      body: {
        name: 'HTTP 项目改名',
        docWidth: 800,
        docHeight: 600,
        docBackgroundColor: '#000000',
        objects: [
          { id: 'big', type: 'image', src: bigDataUrl, x: 1, y: 2, width: 256, height: 256 },
          { id: 'small', type: 'image', src: smallDataUrl, x: 3, y: 4, width: 8, height: 8 },
          { id: 'txt', type: 'text', text: 'hi', x: 0, y: 0 },
        ],
      },
    });
    assert.equal(resave.status, 200);
    assert.deepEqual(resave.json, { ok: true });
    const afterResave = JSON.parse(
      await fs.readFile(path.join(projectDir, 'document.json'), 'utf8'),
    );
    assert.equal(afterResave.objects[0].src, disk.objects[0].src, '重复保存应复用原 asset 引用');
    assert.equal(
      (await fs.readdir(path.join(projectDir, 'assets'))).length,
      1,
      '重复保存不应新增 asset 文件',
    );
    assert.ok((await fs.readFile(path.join(projectDir, 'assets', assetFiles[0]))).equals(bigBuffer));
    const reloaded = await fetchJson(baseUrl, `/api/image-projects/${id}/doc`);
    assert.equal(reloaded.json.objects[0].src, bigDataUrl);

    // list 反映新名称/尺寸
    list = await fetchJson(baseUrl, '/api/image-projects');
    row = list.json.find((r) => r.id === id);
    assert.equal(row.name, 'HTTP 项目改名');
    assert.equal(row.doc_width, 800);
    assert.equal(row.doc_height, 600);

    // rename
    const renamed = await fetchJson(baseUrl, `/api/image-projects/${id}/rename`, {
      method: 'POST',
      body: { name: 'HTTP 最终名' },
    });
    assert.equal(renamed.status, 200);
    assert.deepEqual(renamed.json, { ok: true });
    list = await fetchJson(baseUrl, '/api/image-projects');
    assert.equal(list.json.find((r) => r.id === id).name, 'HTTP 最终名');

    const badRename = await fetchJson(baseUrl, `/api/image-projects/${id}/rename`, {
      method: 'POST',
      body: { name: '   ' },
    });
    assert.equal(badRename.status, 200);
    assert.deepEqual(badRename.json, { ok: false, error: '名称不能为空' });
  } finally {
    await fetchJson(baseUrl, `/api/image-projects/${id}`, { method: 'DELETE' });
  }
});

test('HTTP 封面：保存/GET 原始 PNG/list cover_url/删除项目；非法 id 被拒绝', async () => {
  const created = await fetchJson(baseUrl, '/api/image-projects', {
    method: 'POST',
    body: { name: 'HTTP 封面项目' },
  });
  assert.equal(created.json.ok, true);
  const id = created.json.id;

  try {
    // 尚未保存封面 → 404
    const noCover = await fetchJson(baseUrl, `/api/image-projects/${id}/cover`);
    assert.equal(noCover.status, 404);
    assert.deepEqual(noCover.json, { ok: false, error: '没有封面' });

    // 保存封面（data URL）并读取原始 PNG
    const coverBuffer = await makeImageBuffer({ width: 96, height: 64, color: '#fedcba' });
    const coverDataUrl = toDataUrl(coverBuffer, 'image/png');
    const saved = await fetchJson(baseUrl, `/api/image-projects/${id}/cover`, {
      method: 'POST',
      body: { base64Png: coverDataUrl },
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.json, { ok: true });

    const cover = await fetchJson(baseUrl, `/api/image-projects/${id}/cover`);
    assert.equal(cover.status, 200);
    assert.match(cover.headers.get('content-type') || '', /^image\/png/);
    assert.equal(cover.headers.get('cache-control'), 'no-store');
    assert.equal(cover.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(cover.buffer.equals(coverBuffer), 'GET cover 应返回保存的 PNG 字节');

    // list 带 cover_url，且该 URL 可直接 GET
    const list = await fetchJson(baseUrl, '/api/image-projects');
    const row = list.json.find((r) => r.id === id);
    assert.ok(row);
    assert.equal(row.cover_path, 'cover.png');
    assert.ok(row.cover_url.startsWith(`/api/image-projects/${id}/cover`));
    const viaUrl = await fetchJson(baseUrl, row.cover_url);
    assert.equal(viaUrl.status, 200);
    assert.ok(viaUrl.buffer.equals(coverBuffer));

    // 非法项目 id（URL 编码的 ../evil）：各入口都要拒绝
    const badId = encodeURIComponent('../evil');
    const badDoc = await fetchJson(baseUrl, `/api/image-projects/${badId}/doc`);
    assert.equal(badDoc.status, 200);
    assert.equal(badDoc.json.ok, false);
    assert.match(badDoc.json.error, /项目 id 非法/);

    const badSaveDoc = await fetchJson(baseUrl, `/api/image-projects/${badId}/doc`, {
      method: 'POST',
      body: { objects: [] },
    });
    assert.equal(badSaveDoc.status, 200);
    assert.equal(badSaveDoc.json.ok, false);
    assert.match(badSaveDoc.json.error, /项目 id 非法/);

    const badCoverGet = await fetchJson(baseUrl, `/api/image-projects/${badId}/cover`);
    assert.equal(badCoverGet.status, 404);
    assert.deepEqual(badCoverGet.json, { ok: false, error: '没有封面' });

    const badCoverPost = await fetchJson(baseUrl, `/api/image-projects/${badId}/cover`, {
      method: 'POST',
      body: { base64Png: coverDataUrl },
    });
    assert.equal(badCoverPost.status, 200);
    assert.equal(badCoverPost.json.ok, false);
    assert.match(badCoverPost.json.error, /项目 id 非法/);

    const badRename = await fetchJson(baseUrl, `/api/image-projects/${badId}/rename`, {
      method: 'POST',
      body: { name: 'x' },
    });
    assert.equal(badRename.status, 200);
    assert.equal(badRename.json.ok, false);
    assert.match(badRename.json.error, /项目 id 非法/);

    const badDelete = await fetchJson(baseUrl, `/api/image-projects/${badId}`, { method: 'DELETE' });
    assert.equal(badDelete.status, 200);
    assert.equal(badDelete.json.ok, false);
    assert.match(badDelete.json.error, /项目 id 非法/);

    // 删除项目
    const deleted = await fetchJson(baseUrl, `/api/image-projects/${id}`, { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.json, { ok: true });

    const afterList = await fetchJson(baseUrl, '/api/image-projects');
    assert.equal(afterList.json.some((r) => r.id === id), false);

    const goneDoc = await fetchJson(baseUrl, `/api/image-projects/${id}/doc`);
    assert.equal(goneDoc.status, 200);
    assert.equal(goneDoc.json.ok, false);
    assert.match(goneDoc.json.error, /项目不存在/);

    const goneCover = await fetchJson(baseUrl, `/api/image-projects/${id}/cover`);
    assert.equal(goneCover.status, 404);
    assert.deepEqual(goneCover.json, { ok: false, error: '没有封面' });

    const deleteAgain = await fetchJson(baseUrl, `/api/image-projects/${id}`, { method: 'DELETE' });
    assert.equal(deleteAgain.status, 200);
    assert.deepEqual(deleteAgain.json, { ok: false, error: '项目不存在' });

    const deleteMissing = await fetchJson(baseUrl, '/api/image-projects/img_does_not_exist', {
      method: 'DELETE',
    });
    assert.equal(deleteMissing.status, 200);
    assert.deepEqual(deleteMissing.json, { ok: false, error: '项目不存在' });
  } finally {
    await fetchJson(baseUrl, `/api/image-projects/${id}`, { method: 'DELETE' });
  }
});

// ---------------------------------------------------------------------------
// 边界：plugins 目录缺失、超大请求体
// ---------------------------------------------------------------------------

test('pluginsRoot 不存在：health.pluginCount=0、/api/plugins=[]、run/install-check 返回可读错误', async () => {
  const tmp = await makeTempDir('moguya-http-noplugins-');
  let server;
  try {
    const api = createWebApiFn({
      dataDir: path.join(tmp, 'data'),
      pluginsRoot: path.join(tmp, 'missing-plugins'),
      log: quietLog,
    });
    server = await startApiServer(api);

    const health = await fetchJson(server.baseUrl, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.pluginCount, 0);

    const plugins = await fetchJson(server.baseUrl, '/api/plugins');
    assert.equal(plugins.status, 200);
    assert.deepEqual(plugins.json, []);

    const settings = await fetchJson(server.baseUrl, '/api/settings');
    assert.deepEqual(settings.json, DEFAULT_SETTINGS);

    const projects = await fetchJson(server.baseUrl, '/api/image-projects');
    assert.equal(projects.status, 200);
    assert.deepEqual(projects.json, []);

    const run = await fetchJson(server.baseUrl, '/api/plugins/run', {
      method: 'POST',
      body: {
        pluginId: REAL_PLUGIN_ID,
        image: INPUT_IMAGE,
        mask: INPUT_MASK,
        provider: { kind: 'comfyui', id: 'x' },
      },
    });
    assert.equal(run.status, 200);
    assert.equal(run.json.ok, false);
    assert.match(run.json.error, /读取 plugin.json 失败/);

    const check = await fetchJson(server.baseUrl, `/api/plugins/${REAL_PLUGIN_ID}/install-check`);
    assert.equal(check.status, 200);
    assert.equal(check.json.ok, false);
    assert.match(check.json.error, /读取 plugin.json 失败/);

    const status = await fetchJson(server.baseUrl, `/api/plugins/${REAL_PLUGIN_ID}/install-status`);
    assert.equal(status.status, 200);
    assert.deepEqual(status.json, { ok: true, job: null });
  } finally {
    await server?.close();
    await cleanupTempDir(tmp);
  }
});

test('超大请求体返回 413（MOGUYA_MAX_BODY_BYTES 生效），限制内请求仍成功', async () => {
  const tmp = await makeTempDir('moguya-http-limit-');
  const prevLimit = process.env.MOGUYA_MAX_BODY_BYTES;
  let server;
  try {
    // 用 query 导入独立模块实例，让模块级 MAX_BODY_BYTES 读到 1024
    process.env.MOGUYA_MAX_BODY_BYTES = '1024';
    const modUrl = `${pathToFileURL(path.join(REPO_ROOT, 'server', 'httpApi.mjs')).href}?maxBodyTest=${Date.now()}`;
    const limitedMod = await import(modUrl);
    const api = limitedMod.createWebApi({
      dataDir: path.join(tmp, 'data'),
      pluginsRoot: PLUGINS_ROOT,
      log: quietLog,
    });
    server = await startApiServer(api);

    // 声明的 content-length 超过上限 → readBody 早退 413
    const bigBody = JSON.stringify({ models: [], padding: 'x'.repeat(3000) });
    const tooBig = await rawHttpRequest(server.baseUrl, {
      method: 'PUT',
      path: '/api/settings',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(bigBody)),
      },
      body: bigBody,
    });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.json?.ok, false);
    assert.match(tooBig.json?.error || '', /请求体过大/);

    // 未声明 content-length（chunked）但实际超过上限 → 流式读取时 413
    const tooBigChunked = await rawHttpRequest(server.baseUrl, {
      method: 'PUT',
      path: '/api/settings',
      headers: { 'content-type': 'application/json' },
      body: bigBody,
    });
    assert.equal(tooBigChunked.status, 413);
    assert.equal(tooBigChunked.json?.ok, false);
    assert.match(tooBigChunked.json?.error || '', /请求体过大/);

    // 限制内的小请求仍正常
    const okBody = JSON.stringify({ models: [], comfyuiConfigs: [] });
    const okRes = await rawHttpRequest(server.baseUrl, {
      method: 'PUT',
      path: '/api/settings',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(okBody)),
      },
      body: okBody,
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(okRes.json, { ok: true });
  } finally {
    await server?.close();
    if (prevLimit === undefined) delete process.env.MOGUYA_MAX_BODY_BYTES;
    else process.env.MOGUYA_MAX_BODY_BYTES = prevLimit;
    await cleanupTempDir(tmp);
  }
});
