/**
 * 真实照片修复 RealRestorer（order 7，本地 ComfyUI 插件）插件核心测试（全部走本地 mock，不访问外网）。
 *
 * 覆盖：
 *   - 发现元数据：listPlugins 按 order 1..8 返回（RealRestorer 仍是第 7 个）；tags 恰为 4 个；ui.promptPresets / promptPlaceholder；
 *     publicManifest.install.customNodes 暴露 1 个节点包（9 文件，target=custom_nodes/ComfyUI-RealRestorer）。
 *   - 端到端 runPlugin（真实 plugins/realrestorer + 临时小模型/节点 fixture + mock ComfyUI）：
 *     默认 prompt/seed（manifest.defaults：seed 42 / steps 28 / cfg 3 / denoise 1）不显式传入；
 *     4 节点工作流类/链路/输入；只上传 1 张原图；不查 /object_info、不查 checkpoint；结果按原图 32×24 回贴；
 *     meta（variant / modelRepo / comfyNodePack / taskPreset / preserveSize / providerType）。
 *   - request.mask：RealRestorer 不使用遮罩（maskRequiredFor=[]、无 maskOutline），不画红轮廓、不传 mask、不追加后缀。
 *   - 4 个快捷任务提示词：instruction 原样送入 + taskLabel 精确匹配；自定义提示词没有 taskLabel；
 *     pluginSettings 默认值 < request.options 的优先级；request.options 覆盖 steps/cfg/seed。
 *   - execute 直接单测：空 prompt / 非 comfyui provider / 缺 workflowTemplate 的可读错误；
 *     execute 不向 provider 传 mask；默认 timeoutMs 1800000；meta 合并。
 *   - 安装门槛：真实 RealRestorer 空安装目录缺 30 项（20 模型 + 9 节点 + 1 工作流）；
 *     seed 后节点文件真实落盘到 custom_nodes/ComfyUI-RealRestorer/；仅缺 1 个节点文件时 runPlugin 也拒跑并报告节点缺失。
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkPluginInstall, listPlugins, runPlugin } from '../server/pluginHost.mjs';
import {
  PLUGINS_ROOT,
  REALRESTORER_PLUGIN_DIR,
  REALRESTORER_PLUGIN_ID,
  REALRESTORER_PLUGIN_NAME,
  REAL_PLUGIN_IDS,
  makeImageBuffer,
  makeMaskBuffer,
  toDataUrl,
  decodeDataUrl,
  imageMeta,
  readRgba,
  startMockComfyUi,
  createRealRestorerPluginFixture,
  seedInstallDir,
  sha256Hex,
  quietLog,
} from './helpers/mockServers.mjs';

const INPUT_IMAGE = toDataUrl(await makeImageBuffer({ width: 32, height: 24, color: '#3366aa' }));
const INPUT_MASK = toDataUrl(await makeMaskBuffer({ width: 32, height: 24 }));

const REALRESTORER_DEFAULT_PROMPT = 'Restore the details and keep the original composition.';
/** 与 plugin.json 的 ui.promptPresets / index.mjs 的 TASK_PRESETS 保持一致的 4 个快捷任务。 */
const EXPECTED_PROMPT_PRESETS = [
  { label: '去模糊', prompt: 'Please deblur the image and make it sharper' },
  { label: '去反光', prompt: 'Please remove the reflection from the image.' },
  {
    label: '老照片修复',
    prompt:
      'Restore this old photo: remove scratches, creases, stains and fading, and recover natural colors and fine details while keeping the original composition and facial identity.',
  },
  { label: '降噪', prompt: 'Please remove noise from the image.' },
];
const EXPECTED_PROMPT_PLACEHOLDER =
  '描述要修复的问题（去模糊 / 去反光 / 老照片修复 / 降噪），或点击下方常用提示词；也可直接写英文/中文修复指令';
const NODE_PACK_TARGET = 'custom_nodes/ComfyUI-RealRestorer';
const WORKFLOW_TARGET = 'user/default/workflows/moguya/realrestorer.api.json';
const NODE_FILE_PATHS = [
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

const REAL_MANIFEST = JSON.parse(
  await fs.readFile(path.join(REALRESTORER_PLUGIN_DIR, 'plugin.json'), 'utf8'),
);
const realPluginModule = await import(
  pathToFileURL(path.join(REALRESTORER_PLUGIN_DIR, 'index.mjs')).href
);

let fixture;

before(async () => {
  fixture = await createRealRestorerPluginFixture({ seed: true });
});

after(async () => {
  await fixture?.cleanup();
});

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------

function settingsFor(baseUrl, { installDir = fixture.installDir, localComfyui = {}, pluginSettings } = {}) {
  return {
    models: [],
    comfyuiConfigs: [],
    localComfyui: {
      enabled: true,
      baseUrl,
      apiKey: 'local-secret',
      installDir,
      ...localComfyui,
    },
    ...(pluginSettings ? { pluginSettings } : {}),
  };
}

/** 用真实 RealRestorer 插件 + 已安装的临时 fixture 跑一次本地 mock ComfyUI。 */
function runRealRestorer({
  baseUrl,
  settings,
  prompt,
  options,
  requestOverrides = {},
  provider,
  pluginsRoot = fixture.pluginsRoot,
  installDir = fixture.installDir,
} = {}) {
  const resolvedSettings = settings || settingsFor(baseUrl, { installDir });
  const request = {
    pluginId: REALRESTORER_PLUGIN_ID,
    image: INPUT_IMAGE,
    provider: provider || { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
    ...(prompt !== undefined ? { prompt } : {}),
    options: { timeoutMs: 10_000, ...(options || {}) },
    ...requestOverrides,
  };
  return runPlugin({
    pluginsRoot,
    getSettings: () => resolvedSettings,
    request,
    log: quietLog,
  });
}

/** 校验 RealRestorer 提交的 4 节点工作流：类、链路、输入与占位符结果。 */
function assertRealRestorerWorkflow(
  workflow,
  { imageName, instruction, seed = 42, steps = 28, cfg = 3 },
) {
  assert.ok(workflow && typeof workflow === 'object', '应提交 API 格式工作流对象');
  assert.deepEqual(
    Object.fromEntries(Object.entries(workflow).map(([id, node]) => [id, node.class_type])),
    {
      '1': 'LoadImage',
      '2': 'RealRestorerModelLoader',
      '3': 'RealRestorerSampler',
      '4': 'SaveImage',
    },
    'RealRestorer 工作流应只有 LoadImage → RealRestorerModelLoader → RealRestorerSampler → SaveImage 四个节点',
  );
  assert.equal(Object.keys(workflow).length, 4);

  // LoadImage：上传的原图名
  assert.equal(workflow['1'].inputs.image, imageName);
  assert.deepEqual(Object.keys(workflow['1'].inputs).sort(), ['image']);

  // RealRestorerModelLoader：模型 RealRestorer / bfloat16 / 常驻显存
  assert.deepEqual(workflow['2'].inputs, {
    model: 'RealRestorer',
    precision: 'bfloat16',
    keep_model_loaded: true,
  });

  // RealRestorerSampler：RR_Model ← 2、image ← 1；task_preset=Custom；instruction/seed/steps/guidance_scale 已替换
  assert.deepEqual(workflow['3'].inputs, {
    RR_Model: ['2', 0],
    image: ['1', 0],
    task_preset: 'Custom',
    instruction,
    seed,
    steps,
    guidance_scale: cfg,
    size_level: 1024,
    device_strategy: 'auto',
  });

  // SaveImage ← Sampler
  assert.deepEqual(workflow['4'].inputs, {
    images: ['3', 0],
    filename_prefix: 'moguya_realrestorer',
  });

  const serialized = JSON.stringify(workflow);
  assert.equal(serialized.includes('{{'), false, '所有占位符都应被替换');
  assert.equal(serialized.includes('mask'), false, 'RealRestorer 工作流不使用遮罩');
  assert.equal(serialized.includes('CheckpointLoader'), false, 'RealRestorer 工作流不加载 checkpoint');
}

/** 统计上传图中接近纯红的像素（用于确认没有画红轮廓）。 */
async function countRedPixels(buffer) {
  const rgba = await readRgba(buffer);
  let count = 0;
  for (let i = 0; i < rgba.data.length; i += rgba.channels) {
    if (rgba.data[i] > 200 && rgba.data[i + 1] < 60 && rgba.data[i + 2] < 60) count += 1;
  }
  return count;
}

// ---------------------------------------------------------------------------
// 发现元数据
// ---------------------------------------------------------------------------

test('发现元数据：listPlugins 第 7 个真实插件 RealRestorer，tags 恰为 4 个，ui.promptPresets / promptPlaceholder / install.customNodes 9 文件', async () => {
  const list = await listPlugins({ pluginsRoot: PLUGINS_ROOT, log: quietLog });
  assert.equal(list.length, 8, '真实插件现在是 8 个（RealRestorer 仍为 order 7，抠图 Qwen-Image 为 order 8）');
  assert.deepEqual(list.map((p) => p.id), REAL_PLUGIN_IDS);
  assert.deepEqual(list.map((p) => p.order), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(list[6].id, REALRESTORER_PLUGIN_ID);
  assert.equal(list[6].order, 7);
  assert.equal(list[6].name, REALRESTORER_PLUGIN_NAME);
  assert.equal(list[6].capability, 'photo_restoration');
  assert.equal(list[6].capabilityLabel, '去模糊');
  assert.deepEqual(list[6].tags, ['去模糊', '去反光', '老照片修复', '降噪'], 'tags 恰为 4 个');
  assert.equal(list[6].type, 'local-comfyui');
  assert.deepEqual(list[6].providers, ['comfyui']);
  assert.deepEqual(list[6].maskRequiredFor, []);
  assert.equal('maskOutline' in list[6], false);
  assert.equal(list[7].id, 'qwen-image-2.1-matting', '第 8 个真实插件为抠图 Qwen-Image');
  assert.equal(list[7].order, 8);

  const rr = list[6];
  // 快捷任务 / 提示词占位文案：publicManifest 仅在 manifest 声明时透传
  assert.equal(rr.ui.promptPlaceholder, EXPECTED_PROMPT_PLACEHOLDER);
  assert.deepEqual(rr.ui.promptPresets, EXPECTED_PROMPT_PRESETS, 'ui.promptPresets 应精确为 4 个快捷任务');
  assert.deepEqual(
    rr.ui.promptPresets.map((p) => p.label),
    ['去模糊', '去反光', '老照片修复', '降噪'],
  );
  // 去模糊 / 去反光 / 降噪使用 RealRestorer 官方英文任务提示词
  assert.equal(rr.ui.promptPresets[0].prompt, 'Please deblur the image and make it sharper');
  assert.equal(rr.ui.promptPresets[1].prompt, 'Please remove the reflection from the image.');
  assert.equal(rr.ui.promptPresets[3].prompt, 'Please remove noise from the image.');
  assert.equal(rr.ui.promptPresets[2].prompt, EXPECTED_PROMPT_PRESETS[2].prompt);
  assert.deepEqual(rr.ui, {
    imageLayerTool: true,
    projectEntry: true,
    hideAdvancedParams: true,
    hideCheckpoint: false,
    generation: false,
    outpaint: false,
    promptPlaceholder: EXPECTED_PROMPT_PLACEHOLDER,
    promptPresets: EXPECTED_PROMPT_PRESETS,
  });

  // index.mjs 的 TASK_PRESETS 与 manifest.ui.promptPresets 必须一致，否则 taskLabel 会与快捷按钮对不上
  assert.equal(realPluginModule.id, 'realrestorer');
  assert.deepEqual([...realPluginModule.TASK_PRESETS], EXPECTED_PROMPT_PRESETS);
  assert.deepEqual([...realPluginModule.TASK_PRESETS], rr.ui.promptPresets);
  assert.deepEqual(REAL_MANIFEST.ui.promptPresets, EXPECTED_PROMPT_PRESETS);

  // 默认值：公开 defaults 只暴露通用字段（seed 保留在原始 manifest.defaults）
  assert.equal(rr.defaults.prompt, REALRESTORER_DEFAULT_PROMPT);
  assert.equal(rr.defaults.preserveSize, true);
  assert.equal(rr.defaults.steps, 28);
  assert.equal(rr.defaults.cfg, 3);
  assert.equal(rr.defaults.denoise, 1);
  assert.equal('seed' in rr.defaults, false);
  assert.equal(REAL_MANIFEST.defaults.seed, 42);
  assert.equal(REAL_MANIFEST.defaults.timeoutMs, 1_800_000);

  // 安装计划：customNodes 透传 1 个包 × 9 文件，target 固定为 custom_nodes/ComfyUI-RealRestorer
  assert.equal(rr.install.models.length, 20);
  assert.equal(rr.install.customNodes.length, 1);
  const pack = rr.install.customNodes[0];
  assert.equal(pack.id, 'comfyui-realrestorer');
  assert.equal(pack.name, 'ComfyUI-RealRestorer 自定义节点');
  assert.equal(pack.target, NODE_PACK_TARGET);
  assert.equal(pack.repo, 'https://github.com/yfyang007/ComfyUI-RealRestorer');
  assert.equal(pack.commit, 'da52adedd780244ff2f104899fb110ea929c06c9');
  assert.equal(pack.files.length, 9);
  assert.deepEqual(pack.files.map((file) => file.path), NODE_FILE_PATHS);
  assert.ok(
    pack.files.every(
      (file) =>
        file.id &&
        file.name &&
        file.url.startsWith(
          'https://raw.githubusercontent.com/yfyang007/ComfyUI-RealRestorer/da52adedd780244ff2f104899fb110ea929c06c9/',
        ) &&
        file.sizeBytes > 0 &&
        /^[0-9a-f]{64}$/.test(file.sha256),
    ),
    '每个节点文件都应带 id/name/url/sizeBytes/sha256',
  );
  assert.equal(rr.install.workflow.target, WORKFLOW_TARGET);
  assert.equal(rr.install.workflow.source, 'workflows/realrestorer.api.json');
  assert.equal(rr.install.methods.length, 2);
  assert.equal(rr.install.notes.length, 6);
  assert.equal(rr.workflowTemplate.includes('{{mask_name}}'), false);
  assert.equal(rr.workflowTemplate.includes('LoadImageMask'), false);
});

// ---------------------------------------------------------------------------
// runPlugin 端到端：默认 prompt / seed / steps / cfg
// ---------------------------------------------------------------------------

test('端到端 runPlugin(默认值)：不显式传 prompt/steps/cfg/seed → 默认 prompt + seed 42 + 28 步 + CFG 3；4 节点工作流、1 张上传、32×24 回贴、无 /object_info', async () => {
  const mock = await startMockComfyUi();
  try {
    const result = await runRealRestorer({ baseUrl: mock.baseUrl, options: { timeoutMs: 10_000 } });
    assert.equal(result.ok, true, result.ok ? '' : result.error);

    // meta：插件与 provider 元数据
    assert.equal(result.meta.pluginId, REALRESTORER_PLUGIN_ID);
    assert.equal(result.meta.providerType, 'local-comfyui');
    assert.equal(result.meta.providerKind, 'comfyui');
    assert.equal(result.meta.providerId, 'local');
    assert.equal(result.meta.variant, 'realrestorer-28step');
    assert.equal(result.meta.modelRepo, 'RealRestorer/RealRestorer');
    assert.equal(result.meta.comfyNodePack, 'yfyang007/ComfyUI-RealRestorer');
    assert.equal(result.meta.taskPreset, 'Custom');
    assert.equal('taskLabel' in result.meta, false, '默认 prompt 不属于 4 个快捷任务，不应有 taskLabel');
    assert.equal(result.meta.preserveSize, true);
    assert.equal(result.meta.width, 32);
    assert.equal(result.meta.height, 24);
    assert.equal('maskOutlineApplied' in result.meta, false, 'RealRestorer 没有 maskOutline 契约');
    assert.equal(result.meta.checkpoint, '', 'RealRestorer 不解析 checkpoint（meta.checkpoint 为空）');
    assert.ok(Number.isFinite(result.meta.durationMs));

    // 请求：只上传 1 张原图；只提交 1 次 /prompt；不查 /object_info / checkpoint
    assert.equal(mock.state.uploads.length, 1, '只上传 1 张原图');
    assert.equal(mock.state.uploads[0].field, 'image');
    assert.equal(String(mock.state.uploads[0].filename).includes('mask'), false);
    assert.equal(mock.state.promptCalls.length, 1);
    assert.equal(mock.state.checkpointCalls.length, 0, 'RealRestorer 工作流无 checkpoint，不应查询 /object_info');
    assert.equal(
      mock.state.requests.some((r) => r.path.includes('object_info')),
      false,
      '不应请求 /object_info',
    );
    assert.equal(mock.state.requests.some((r) => r.path.includes('system_stats')), false);

    // 提交的工作流：默认 prompt + seed 42 + steps 28 + guidance_scale 3
    assertRealRestorerWorkflow(mock.state.promptCalls[0].workflow, {
      imageName: mock.state.uploads[0].filename,
      instruction: REALRESTORER_DEFAULT_PROMPT,
      seed: 42,
      steps: 28,
      cfg: 3,
    });

    // 结果：mock 输出 64×48，preserveSize=true 应缩回输入 32×24
    const out = await imageMeta(decodeDataUrl(result.image).buffer);
    assert.equal(out.width, 32);
    assert.equal(out.height, 24);
    assert.equal(out.format, 'png');
  } finally {
    await mock.close();
  }
});

test('request.mask 被忽略：RealRestorer 不画红轮廓、不上传 mask、不追加后缀，仍只上传 1 张原图', async () => {
  const mock = await startMockComfyUi();
  try {
    const customPrompt = 'Remove the glare on the window and keep the face unchanged';
    const result = await runRealRestorer({
      baseUrl: mock.baseUrl,
      prompt: customPrompt,
      requestOverrides: { mask: INPUT_MASK },
      options: { timeoutMs: 10_000 },
    });
    assert.equal(result.ok, true, result.ok ? '' : result.error);

    assert.equal(mock.state.uploads.length, 1, '带 mask 的请求也只上传 1 张（原图）');
    const upload = mock.state.uploads[0];
    assert.equal(upload.field, 'image');
    assert.equal(String(upload.filename).includes('mask'), false, '不应上传遮罩文件');
    assert.equal(await countRedPixels(upload.buffer), 0, '上传图不应被宿主画红色轮廓');
    const uploadInfo = await imageMeta(upload.buffer);
    assert.equal(uploadInfo.width, 32);
    assert.equal(uploadInfo.height, 24);
    const rgba = await readRgba(upload.buffer);
    assert.deepEqual(
      [rgba.data[0], rgba.data[1], rgba.data[2]],
      [0x33, 0x66, 0xaa],
      '上传图应保持原图内容（纯色 #3366aa）',
    );

    const workflow = mock.state.promptCalls[0].workflow;
    assertRealRestorerWorkflow(workflow, {
      imageName: upload.filename,
      instruction: customPrompt,
      seed: 42,
      steps: 28,
      cfg: 3,
    });
    assert.equal(
      workflow['3'].inputs.instruction.includes('outlined in red'),
      false,
      '不应追加红轮廓后缀',
    );
    assert.equal(
      workflow['3'].inputs.instruction.includes('Keep everything outside the red outline'),
      false,
      '不应追加 preservePrompt',
    );
    assert.equal(workflow['3'].inputs.instruction, customPrompt, '提示词应原样送入（仅 trim）');
    assert.equal(
      Object.values(workflow).some((node) => node.class_type === 'LoadImageMask'),
      false,
    );
    assert.equal(mock.state.uploads.some((u) => /-mask\.png$/.test(u.filename)), false);
    assert.equal(mock.state.checkpointCalls.length, 0);
    assert.equal(result.meta.maskOutlineApplied, undefined);
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// 快捷任务提示词
// ---------------------------------------------------------------------------

test('4 个快捷任务提示词：instruction 精确等于 preset.prompt、taskLabel 正确、每次 1 张上传；自定义提示词无 taskLabel', async () => {
  const mock = await startMockComfyUi();
  try {
    const labelsSeen = [];
    for (const [index, preset] of EXPECTED_PROMPT_PRESETS.entries()) {
      const uploadsBefore = mock.state.uploads.length;
      const result = await runRealRestorer({
        baseUrl: mock.baseUrl,
        prompt: preset.prompt,
        options: { timeoutMs: 10_000 },
      });
      assert.equal(result.ok, true, `${preset.label}: ${result.ok ? '' : result.error}`);
      assert.equal(result.meta.taskPreset, 'Custom');
      assert.equal(result.meta.taskLabel, preset.label, `${preset.label}: taskLabel 应精确匹配`);
      assert.equal(result.meta.variant, 'realrestorer-28step');
      assert.equal(mock.state.uploads.length, uploadsBefore + 1, `${preset.label}: 只上传 1 张`);
      const upload = mock.state.uploads.at(-1);
      assert.equal(String(upload.filename).includes('mask'), false);
      const workflow = mock.state.promptCalls.at(-1).workflow;
      assertRealRestorerWorkflow(workflow, {
        imageName: upload.filename,
        instruction: preset.prompt,
        seed: 42,
        steps: 28,
        cfg: 3,
      });
      assert.equal(
        workflow['3'].inputs.instruction,
        preset.prompt,
        `${preset.label}: instruction 应原样等于快捷任务提示词`,
      );
      labelsSeen.push(result.meta.taskLabel);
    }
    assert.deepEqual(labelsSeen, ['去模糊', '去反光', '老照片修复', '降噪']);

    // 自定义提示词：instruction 原样送入，没有 taskLabel
    const customPrompt = '去模糊，同时把天空调得更蓝一点';
    const custom = await runRealRestorer({
      baseUrl: mock.baseUrl,
      prompt: customPrompt,
      options: { timeoutMs: 10_000 },
    });
    assert.equal(custom.ok, true, custom.ok ? '' : custom.error);
    assert.equal(custom.meta.taskPreset, 'Custom');
    assert.equal('taskLabel' in custom.meta, false, '自定义提示词不应有 taskLabel');
    assert.equal(custom.meta.taskLabel, undefined);
    assert.equal(mock.state.uploads.length, 5);
    const customWf = mock.state.promptCalls.at(-1).workflow;
    assertRealRestorerWorkflow(customWf, {
      imageName: mock.state.uploads.at(-1).filename,
      instruction: customPrompt,
      seed: 42,
      steps: 28,
      cfg: 3,
    });

    // 非精确匹配（快捷任务提示词 + 额外约束）也不应标记 taskLabel，但 instruction 原样保留
    const extendedPrompt = `${EXPECTED_PROMPT_PRESETS[0].prompt} Keep the original composition.`;
    const extended = await runRealRestorer({
      baseUrl: mock.baseUrl,
      prompt: extendedPrompt,
      options: { timeoutMs: 10_000 },
    });
    assert.equal(extended.ok, true, extended.ok ? '' : extended.error);
    assert.equal('taskLabel' in extended.meta, false, '只有与快捷任务精确相等才带 taskLabel');
    assert.equal(mock.state.promptCalls.at(-1).workflow['3'].inputs.instruction, extendedPrompt);
    // 提示词前后空白会被 trim 后再匹配
    const padded = await runRealRestorer({
      baseUrl: mock.baseUrl,
      prompt: `  ${EXPECTED_PROMPT_PRESETS[1].prompt}  `,
      options: { timeoutMs: 10_000 },
    });
    assert.equal(padded.ok, true, padded.ok ? '' : padded.error);
    assert.equal(padded.meta.taskLabel, '去反光');
    assert.equal(
      mock.state.promptCalls.at(-1).workflow['3'].inputs.instruction,
      EXPECTED_PROMPT_PRESETS[1].prompt,
    );
  } finally {
    await mock.close();
  }
});

test('选项优先级：manifest.defaults < pluginSettings < request.options；request.options 覆盖 steps/cfg/seed，固定项保持不变', async () => {
  const mock = await startMockComfyUi();
  try {
    // 1) pluginSettings.prompt 覆盖默认 prompt（无 request.prompt）→ instruction = 快捷任务 去反光，taskLabel 随之匹配
    const settingsPromptOnly = settingsFor(mock.baseUrl, {
      pluginSettings: { [REALRESTORER_PLUGIN_ID]: { prompt: EXPECTED_PROMPT_PRESETS[1].prompt } },
    });
    const first = await runRealRestorer({ baseUrl: mock.baseUrl, settings: settingsPromptOnly });
    assert.equal(first.ok, true, first.ok ? '' : first.error);
    assert.equal(first.meta.taskLabel, '去反光');
    let wf = mock.state.promptCalls.at(-1).workflow;
    assertRealRestorerWorkflow(wf, {
      imageName: mock.state.uploads.at(-1).filename,
      instruction: EXPECTED_PROMPT_PRESETS[1].prompt,
      seed: 42,
      steps: 28,
      cfg: 3,
    });

    // 2) pluginSettings 的 steps/cfg/seed 覆盖 manifest 默认值（28/3/42）
    const settingsWithNumbers = settingsFor(mock.baseUrl, {
      pluginSettings: {
        [REALRESTORER_PLUGIN_ID]: {
          prompt: EXPECTED_PROMPT_PRESETS[3].prompt,
          steps: 9,
          cfg: 4,
          seed: 321,
        },
      },
    });
    const second = await runRealRestorer({ baseUrl: mock.baseUrl, settings: settingsWithNumbers });
    assert.equal(second.ok, true, second.ok ? '' : second.error);
    assert.equal(second.meta.taskLabel, '降噪');
    wf = mock.state.promptCalls.at(-1).workflow;
    assertRealRestorerWorkflow(wf, {
      imageName: mock.state.uploads.at(-1).filename,
      instruction: EXPECTED_PROMPT_PRESETS[3].prompt,
      seed: 321,
      steps: 9,
      cfg: 4,
    });

    // 3) request.options 覆盖 pluginSettings 的 steps/cfg/seed；request.prompt 覆盖 pluginSettings.prompt
    const third = await runRealRestorer({
      baseUrl: mock.baseUrl,
      settings: settingsWithNumbers,
      prompt: EXPECTED_PROMPT_PRESETS[0].prompt,
      options: { steps: 12, cfg: 5, seed: 777, timeoutMs: 10_000 },
    });
    assert.equal(third.ok, true, third.ok ? '' : third.error);
    assert.equal(third.meta.taskLabel, '去模糊');
    wf = mock.state.promptCalls.at(-1).workflow;
    assertRealRestorerWorkflow(wf, {
      imageName: mock.state.uploads.at(-1).filename,
      instruction: EXPECTED_PROMPT_PRESETS[0].prompt,
      seed: 777,
      steps: 12,
      cfg: 5,
    });
    // 固定项不随 options 改变：task_preset=Custom、size_level=1024、device_strategy=auto、模型 bfloat16 / keep_model_loaded
    assert.equal(wf['3'].inputs.task_preset, 'Custom');
    assert.equal(wf['3'].inputs.size_level, 1024);
    assert.equal(wf['3'].inputs.device_strategy, 'auto');
    assert.equal(wf['2'].inputs.model, 'RealRestorer');
    assert.equal(wf['2'].inputs.precision, 'bfloat16');
    assert.equal(wf['2'].inputs.keep_model_loaded, true);

    // 4) 自定义 request.prompt 覆盖 pluginSettings 中的快捷任务提示词 → 不再带 taskLabel
    const fourth = await runRealRestorer({
      baseUrl: mock.baseUrl,
      settings: settingsWithNumbers,
      prompt: 'Please remove the reflection and keep the original composition.',
      options: { seed: 778, timeoutMs: 10_000 },
    });
    assert.equal(fourth.ok, true, fourth.ok ? '' : fourth.error);
    assert.equal('taskLabel' in fourth.meta, false);
    assert.equal(
      mock.state.promptCalls.at(-1).workflow['3'].inputs.instruction,
      'Please remove the reflection and keep the original composition.',
    );
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// execute 直接单测（不经过宿主 runPlugin）
// ---------------------------------------------------------------------------

test('execute 直接单测：空 prompt / 非 comfyui provider / 缺 workflowTemplate 抛可读错误；不向 provider 传 mask', async () => {
  const calls = [];
  const stubProvider = {
    kind: 'comfyui',
    async runWorkflow(input) {
      calls.push(input);
      return {
        image: toDataUrl(await makeImageBuffer({ width: 16, height: 12, color: '#00ff00' })),
        meta: { width: 16, height: 12, seed: 99, variant: 'provider-variant' },
      };
    },
  };
  const template = '{"1":{"class_type":"LoadImage","inputs":{"image":"{{image_name}}"}}}';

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
      /请输入修复指令/,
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
          prompt: 'Please deblur the image and make it sharper',
          options: {},
          workflowTemplate: template,
        }),
      /真实照片修复 RealRestorer 是本地 ComfyUI 插件，只支持 ComfyUI 后端/,
    );
  }

  // 3) workflowTemplate 缺失 / 空 → 明确报错
  for (const workflowTemplate of [undefined, null, '', '   ']) {
    await assert.rejects(
      () =>
        realPluginModule.execute({
          provider: stubProvider,
          image: INPUT_IMAGE,
          prompt: 'Please deblur the image and make it sharper',
          options: {},
          workflowTemplate,
        }),
      /缺少 真实照片修复 RealRestorer 的 ComfyUI 工作流模板/,
    );
  }
  assert.equal(calls.length, 0, '出错路径不应调用 provider.runWorkflow');

  // 4) 正常调用：prompt trim、mask 不转发（ctx.mask 即使存在也传 null）、options 透传、默认 timeoutMs 30 分钟
  const ctxMask = INPUT_MASK;
  const result = await realPluginModule.execute({
    provider: stubProvider,
    image: INPUT_IMAGE,
    mask: ctxMask,
    prompt: `  ${EXPECTED_PROMPT_PRESETS[0].prompt}  `,
    options: { seed: 99, steps: 13, cfg: 4.5, denoise: 0.8, timeoutMs: 12_345 },
    workflowTemplate: template,
  });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.mask, null, 'execute 应显式传 mask: null（插件不使用遮罩）');
  assert.equal(call.image, INPUT_IMAGE);
  assert.equal(call.workflowTemplate, template);
  assert.equal(call.prompt, EXPECTED_PROMPT_PRESETS[0].prompt, 'prompt 应 trim 后原样传给 provider');
  assert.equal(call.negativePrompt, '');
  assert.equal(call.seed, 99);
  assert.equal(call.steps, 13);
  assert.equal(call.cfg, 4.5);
  assert.equal(call.denoise, 0.8);
  assert.equal(call.timeoutMs, 12_345);
  assert.equal('mask_name' in call, false);

  // 返回的 meta：插件字段覆盖/补充 provider meta（provider 的 variant 被 realrestorer-28step 覆盖；其他保留）
  assert.equal(result.image.startsWith('data:image/png;base64,'), true);
  assert.equal(result.providerMeta.variant, 'realrestorer-28step');
  assert.equal(result.providerMeta.modelRepo, 'RealRestorer/RealRestorer');
  assert.equal(result.providerMeta.comfyNodePack, 'yfyang007/ComfyUI-RealRestorer');
  assert.equal(result.providerMeta.taskPreset, 'Custom');
  assert.equal(result.providerMeta.taskLabel, '去模糊');
  assert.equal(result.providerMeta.width, 16);
  assert.equal(result.providerMeta.height, 12);
  assert.equal(result.providerMeta.seed, 99);

  // 5) 自定义 prompt：无 taskLabel；未传 options / timeoutMs 时默认 timeoutMs = 30 分钟（1800000）
  const custom = await realPluginModule.execute({
    provider: stubProvider,
    image: INPUT_IMAGE,
    prompt: 'Restore this photo carefully',
    workflowTemplate: template,
  });
  assert.equal(calls.at(-1).timeoutMs, 1_800_000, '默认超时应为 manifest 的 30 分钟');
  assert.equal('taskLabel' in custom.providerMeta, false, '自定义提示词无 taskLabel');
  assert.equal(custom.providerMeta.taskPreset, 'Custom');

  const explicitTimeout = await realPluginModule.execute({
    provider: stubProvider,
    image: INPUT_IMAGE,
    prompt: EXPECTED_PROMPT_PRESETS[2].prompt,
    options: { timeoutMs: 2_000 },
    workflowTemplate: template,
  });
  assert.equal(calls.at(-1).timeoutMs, 2_000);
  assert.equal(explicitTimeout.providerMeta.taskLabel, '老照片修复');
  assert.equal(calls.at(-1).prompt, EXPECTED_PROMPT_PRESETS[2].prompt);
  assert.equal(calls.at(-1).mask, null);
});

// ---------------------------------------------------------------------------
// 安装门槛 + fixture seed（真实 20 模型 + 9 节点 + 1 工作流）
// ---------------------------------------------------------------------------

test('安装门槛与 seed：空目录缺 30 项（20 模型 + 9 节点 + 1 工作流）；seed 后节点文件真实落盘；仅删 1 个节点文件也拒跑并报告自定义节点缺失', async () => {
  const empty = await createRealRestorerPluginFixture({ seed: false });
  try {
    const emptySettings = {
      models: [],
      comfyuiConfigs: [],
      localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir: empty.installDir },
    };
    const list = await listPlugins({
      pluginsRoot: empty.pluginsRoot,
      getSettings: () => emptySettings,
      log: quietLog,
    });
    const rr = list.find((p) => p.id === REALRESTORER_PLUGIN_ID);
    assert.ok(rr, '应列出 RealRestorer');
    assert.equal(rr.install.customNodes.length, 1);
    assert.equal(rr.install.customNodes[0].files.length, 9, 'publicManifest 应暴露节点包 9 个文件');
    assert.equal(rr.installStatus.ok, true);
    assert.equal(rr.installStatus.installed, false);
    assert.equal(rr.installStatus.canInstall, true);
    assert.equal(rr.installStatus.items.length, 30);
    assert.equal(rr.installStatus.missing.length, 30);
    assert.equal(rr.installStatus.missingBytes, rr.installStatus.totalBytes);
    assert.deepEqual(
      rr.installStatus.missing.map((item) => item.kind),
      [
        ...Array.from({ length: 20 }, () => 'model'),
        ...Array.from({ length: 9 }, () => 'node'),
        'workflow',
      ],
    );
    assert.deepEqual(
      rr.installStatus.missing.slice(20, 29).map((item) => item.target),
      NODE_FILE_PATHS.map((filePath) => `${NODE_PACK_TARGET}/${filePath}`),
      '节点文件 target 应为 custom_nodes/ComfyUI-RealRestorer/<file.path>',
    );
    assert.equal(rr.installStatus.missing[29].target, WORKFLOW_TARGET);

    // 未安装时 runPlugin 拒跑，错误同时报告模型/自定义节点/工作流缺失数
    const blocked = await runRealRestorer({
      pluginsRoot: empty.pluginsRoot,
      installDir: empty.installDir,
      baseUrl: 'http://127.0.0.1:9',
      settings: emptySettings,
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /插件安装不完整：缺少 30 项模型\/工作流\/自定义节点/);
    assert.match(blocked.error, /模型 20 项/);
    assert.match(blocked.error, /自定义节点 9 项/);
    assert.match(blocked.error, /工作流 1 项/);

    // seedInstallDir 应把 20 个模型、9 个节点文件、1 个工作流全部写入 installDir
    await seedInstallDir({
      installDir: empty.installDir,
      pluginDir: empty.pluginDir,
      manifest: empty.manifest,
      modelFiles: empty.modelFiles,
      nodeFiles: empty.nodeFiles,
    });
    assert.equal(empty.nodeFiles.length, 9);
    for (const nodeFile of empty.nodeFiles) {
      assert.equal(nodeFile.path, `${NODE_PACK_TARGET}/${nodeFile.filePath}`);
      assert.equal(nodeFile.path.startsWith(`${NODE_PACK_TARGET}/`), true);
      const onDisk = await fs.readFile(path.join(empty.installDir, ...nodeFile.path.split('/')));
      assert.ok(onDisk.equals(nodeFile.content), `节点文件应写入 ${nodeFile.path}`);
      assert.equal(onDisk.length, nodeFile.sizeBytes);
      assert.equal(sha256Hex(onDisk), nodeFile.sha256);
    }
    const installed = await listPlugins({
      pluginsRoot: empty.pluginsRoot,
      getSettings: () => emptySettings,
      log: quietLog,
    });
    const rrInstalled = installed.find((p) => p.id === REALRESTORER_PLUGIN_ID);
    assert.equal(rrInstalled.installStatus.installed, true);
    assert.deepEqual(rrInstalled.installStatus.missing, []);
    assert.equal(rrInstalled.installStatus.items.length, 30);
    assert.ok(rrInstalled.installStatus.items.every((item) => item.installed));

    // 仅删 1 个自定义节点文件 → 缺 1 项 node；runPlugin 拒跑并明确报告「自定义节点 1 项」
    const nodesPy = empty.nodeFiles.find((file) => file.filePath === 'nodes.py');
    assert.ok(nodesPy);
    await fs.rm(path.join(empty.installDir, ...nodesPy.path.split('/')));
    const checked = await checkPluginInstall({
      pluginsRoot: empty.pluginsRoot,
      pluginId: REALRESTORER_PLUGIN_ID,
      getSettings: () => emptySettings,
    });
    assert.equal(checked.ok, true);
    assert.equal(checked.installed, false);
    assert.equal(checked.missing.length, 1);
    assert.equal(checked.missing[0].kind, 'node');
    assert.equal(checked.missing[0].target, `${NODE_PACK_TARGET}/nodes.py`);
    assert.equal(checked.missing[0].id, 'realrestorer-node-nodes');
    assert.match(checked.missing[0].missingReason, /文件不存在/);

    const nodeBlocked = await runRealRestorer({
      pluginsRoot: empty.pluginsRoot,
      installDir: empty.installDir,
      baseUrl: 'http://127.0.0.1:9',
      settings: emptySettings,
    });
    assert.equal(nodeBlocked.ok, false);
    assert.match(nodeBlocked.error, /插件安装不完整：缺少 1 项/);
    assert.match(nodeBlocked.error, /自定义节点 1 项/);
    assert.doesNotMatch(nodeBlocked.error, /模型 \d+ 项|工作流 \d+ 项/);
  } finally {
    await empty.cleanup();
  }
});
