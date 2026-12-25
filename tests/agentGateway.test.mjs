/**
 * 蘑菇鸭 Agent 集成核心测试（MCP 网关 / 工具 / HTTP / stdio / 插件制作 / 图片与项目）。
 *
 * 全部使用临时 dataDir / pluginsRoot、注入的 8GB 显卡快照与本地 mock ComfyUI：
 * 不读写仓库真实 `.moguya-data`，不访问外网，不在固定端口起长驻服务。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import sharp from 'sharp';

import {
  REPO_ROOT,
  clearMoguyaEnv,
  cleanupTempDir,
  decodeDataUrl,
  fetchJson,
  makeImageBuffer,
  makeMaskBuffer,
  makeTempDir,
  quietLog,
  sha256Hex,
  startMockComfyUi,
  startMockModelFiles,
  toDataUrl,
} from './helpers/mockServers.mjs';
import { buildHardwareSnapshot } from '../server/hardware.mjs';
import { APP_VERSION } from '../server/appInfo.mjs';
import { createAgentGateway, computeGenerationSize } from '../server/agent/gateway.mjs';
import { createMcpCore } from '../server/agent/mcpCore.mjs';
import { createAgentHttpServer, createMcpHttpHandler, isAgentHttpPath } from '../server/agent/httpServer.mjs';
import { buildAgentManifest } from '../server/agent/manifest.mjs';
import { TOOLS, TOOL_NAMES } from '../server/agent/tools.mjs';

// 期望的 16 个原始工具名（与 lead 的契约、DSH 的 mcp__moguya__<name> 一致，不要改名）。
const EXPECTED_TOOL_NAMES = [
  'moguya_status',
  'moguya_hardware',
  'moguya_list_plugins',
  'moguya_get_plugin',
  'moguya_install_plugin',
  'moguya_plugin_install_status',
  'moguya_plugin_scaffold',
  'moguya_plugin_write_file',
  'moguya_plugin_validate',
  'moguya_list_projects',
  'moguya_get_project',
  'moguya_import_image',
  'moguya_create_image',
  'moguya_edit_image',
  'moguya_start_web',
  'moguya_open_app',
];

const ENV_KEYS = [
  'MOGUYA_HARDWARE_MOCK',
  'MOGUYA_HARDWARE_DISABLE',
  'MOGUYA_HARDWARE_CACHE_MS',
  'MOGUYA_AGENT_TOKEN',
  'MOGUYA_AGENT_PORT',
  'MOGUYA_MCP_PORT',
  'MOGUYA_AGENT_HOST',
  'MOGUYA_AGENT_ALLOW_REMOTE',
  'MOGUYA_AGENT_NO_WEB',
  'MOGUYA_AGENT_MAX_BODY_BYTES',
  'MOGUYA_WEB_URL',
  'MOGUYA_WEB_PORT',
  'MOGUYA_DATA_DIR',
  'MOGUYA_PLUGINS_DIR',
  'MOGUYA_COMFYUI_URL',
  'MOGUYA_LOCAL_COMFYUI_URL',
  'MOGUYA_LOCAL_COMFYUI_ENABLED',
  'MOGUYA_LOCAL_COMFYUI_INSTALL_DIR',
  'MOGUYA_LLM_API_URL',
  'MOGUYA_LLM_MODEL',
  'MOGUYA_MAX_IMAGE_BYTES',
];
const restoreEnv = clearMoguyaEnv(ENV_KEYS);
after(() => {
  restoreEnv();
});

// ---------------------------------------------------------------------------
// 公共 helpers
// ---------------------------------------------------------------------------

function makeSnapshot(vramGb = 8, name = 'Mock RTX 5060') {
  const total = Math.round(vramGb * 1024 ** 3);
  return buildHardwareSnapshot(
    [{ name, vramTotalBytes: total, vramFreeBytes: Math.round(total * 0.7), source: 'test' }],
    { source: 'test' },
  );
}

async function createEnv(t, { hardware = makeSnapshot(8), withComfy = false, comfyOptions = {}, openBrowser } = {}) {
  const tmp = await makeTempDir('moguya-agent-test-');
  const dataDir = path.join(tmp, 'data');
  const pluginsRoot = path.join(tmp, 'plugins');
  await fs.mkdir(pluginsRoot, { recursive: true });
  const gateway = createAgentGateway({
    dataDir,
    pluginsRoot,
    log: quietLog,
    hardwareSnapshot: hardware,
    ...(openBrowser ? { openBrowser } : {}),
  });
  const core = createMcpCore({ gateway, log: quietLog });
  let comfy = null;
  if (withComfy) comfy = await startMockComfyUi(comfyOptions);
  t.after(async () => {
    try {
      await comfy?.close?.();
    } catch {
      /* ignore */
    }
    try {
      await gateway.close();
    } catch {
      /* ignore */
    }
    try {
      await cleanupTempDir(tmp);
    } catch {
      /* ignore */
    }
  });
  return { tmp, dataDir, pluginsRoot, gateway, core, comfy };
}

async function configureComfy(gateway, comfy, extra = {}) {
  const res = await gateway.runtime.saveSettings({
    models: [],
    comfyuiConfigs: [],
    pluginSettings: {},
    localComfyui: { enabled: true, baseUrl: comfy.baseUrl, installDir: '' },
    ...extra,
  });
  assert.equal(res.ok, true, '保存测试 settings 失败');
}

async function writePlugin(pluginsRoot, { id, manifest = {}, indexSource, workflow, workflowRel = null }) {
  const dir = path.join(pluginsRoot, id);
  await fs.mkdir(dir, { recursive: true });
  const full = {
    id,
    name: manifest.name || `${id} fixture`,
    version: '1.0.0',
    description: manifest.description || `${id} 测试插件`,
    capabilityLabel: manifest.capabilityLabel || '测试',
    tags: manifest.tags || ['测试'],
    type: 'local-comfyui',
    providers: ['comfyui'],
    maskRequiredFor: [],
    entry: 'index.mjs',
    ...(workflowRel ? { workflow: workflowRel } : {}),
    ...manifest,
  };
  await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify(full, null, 2), 'utf8');
  if (indexSource !== undefined) await fs.writeFile(path.join(dir, 'index.mjs'), indexSource, 'utf8');
  if (workflow !== undefined && workflowRel) {
    const target = path.join(dir, ...workflowRel.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, JSON.stringify(workflow, null, 2), 'utf8');
  }
  return { dir, manifest: full };
}

const EDIT_INDEX = [
  'export async function execute(ctx) {',
  '  const { provider, image, mask, prompt, negativePrompt, options, workflowTemplate } = ctx;',
  '  const out = await provider.runWorkflow({',
  '    image,',
  '    mask: mask || null,',
  '    workflowTemplate,',
  "    prompt: prompt || '',",
  "    negativePrompt: negativePrompt || '',",
  '    seed: options?.seed,',
  '    steps: options?.steps,',
  '    cfg: options?.cfg,',
  '    denoise: options?.denoise,',
  '    timeoutMs: options?.timeoutMs,',
  '  });',
  '  return { image: out.image, providerMeta: { ...(out.meta || {}), variant: "test-edit" } };',
  '}',
].join('\n');

const T2I_INDEX = [
  'export async function execute(ctx) {',
  '  const { provider, image, prompt, options, workflowTemplate } = ctx;',
  '  const out = await provider.runWorkflow({',
  '    image,',
  '    workflowTemplate,',
  '    prompt,',
  '    seed: options?.seed,',
  '    steps: options?.steps,',
  '    cfg: options?.cfg,',
  '    denoise: options?.denoise,',
  '    targetWidth: options?.width,',
  '    targetHeight: options?.height,',
  '    timeoutMs: options?.timeoutMs,',
  '  });',
  '  return { image: out.image, providerMeta: { ...(out.meta || {}), variant: "test-t2i" } };',
  '}',
].join('\n');

const EDIT_WORKFLOW = {
  '1': { class_type: 'LoadImage', inputs: { image: '{{image_name}}' } },
  '2': { class_type: 'Note', inputs: { text: '{{prompt}}', negative: '{{negative_prompt}}' } },
  '3': { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'moguya_test_edit' } },
  '4': {
    class_type: 'KSampler',
    inputs: {
      seed: '{{seed}}',
      steps: '{{steps}}',
      cfg: '{{cfg}}',
      denoise: '{{denoise}}',
      positive: ['2', 0],
      latent_image: ['1', 0],
    },
  },
};

const MASK_WORKFLOW = {
  '1': { class_type: 'LoadImage', inputs: { image: '{{image_name}}' } },
  '2': { class_type: 'LoadImageMask', inputs: { image: '{{mask_name}}' } },
  '3': { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'moguya_test_mask' } },
};

const T2I_WORKFLOW = {
  '1': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } },
  '2': { class_type: 'EmptyLatentImage', inputs: { width: '{{width}}', height: '{{height}}', batch_size: 1 } },
  '3': { class_type: 'KSampler', inputs: { seed: '{{seed}}', positive: ['1', 0], latent_image: ['2', 0] } },
  '4': { class_type: 'SaveImage', inputs: { images: ['2', 0], filename_prefix: 'moguya_test_t2i' } },
};

const T2I_PLUGIN_ID = 'qwen-image-2.1-text-to-image';

/** 标准测试插件：test-edit（可运行、推荐显存）、T2I 桩（insufficient 但不阻断运行）、需要遮罩的 test-mask-edit。 */
async function installStandardFixtures(pluginsRoot) {
  await writePlugin(pluginsRoot, {
    id: 'test-edit',
    indexSource: EDIT_INDEX,
    workflow: EDIT_WORKFLOW,
    workflowRel: 'workflows/test-edit.api.json',
    manifest: {
      name: '测试编辑插件',
      order: 50,
      capability: 'image_edit',
      capabilityLabel: '测试编辑',
      tags: ['测试编辑', '测试'],
      hardware: { quantization: 'fp16', label: 'FP16 测试', minVramGb: 4, recommendedVramGb: 6, notes: '测试用' },
      defaults: { prompt: 'default edit prompt', preserveSize: true, steps: 12, cfg: 5, denoise: 0.8 },
      ui: { imageLayerTool: true, projectEntry: true, hideAdvancedParams: true },
    },
  });
  await writePlugin(pluginsRoot, {
    id: 'test-mask-edit',
    indexSource: EDIT_INDEX,
    workflow: MASK_WORKFLOW,
    workflowRel: 'workflows/test-mask-edit.api.json',
    manifest: {
      name: '测试遮罩编辑',
      order: 70,
      capability: 'image_edit',
      capabilityLabel: '测试编辑',
      tags: ['测试编辑'],
      maskRequiredFor: ['comfyui'],
      defaults: { prompt: 'mask default prompt', preserveSize: true },
    },
  });
  await writePlugin(pluginsRoot, {
    id: T2I_PLUGIN_ID,
    indexSource: T2I_INDEX,
    workflow: T2I_WORKFLOW,
    workflowRel: `workflows/${T2I_PLUGIN_ID}.api.json`,
    manifest: {
      name: '测试文生图（桩）',
      order: 60,
      capability: 'draw',
      capabilityLabel: '文生图',
      tags: ['文生图', 'Qwen-Image 2.1'],
      hardware: { quantization: 'int8', label: 'INT8 测试', minVramGb: 12, recommendedVramGb: 16 },
      defaults: { prompt: 'default t2i prompt', preserveSize: false, steps: 6, cfg: 1, denoise: 1 },
      ui: { imageLayerTool: false, projectEntry: false, hideAdvancedParams: true, generation: true },
    },
  });
}

async function tool(env, name, args = {}) {
  const response = await env.core.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  assert.ok(response && !response.error, `tools/call ${name} 不应返回 JSON-RPC error：${JSON.stringify(response?.error)}`);
  return response.result;
}

function textOf(result) {
  return (result?.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

function imageBlocks(result) {
  return (result?.content || []).filter((block) => block.type === 'image');
}

function assertOk(result, label = '') {
  assert.notEqual(
    result.isError,
    true,
    `${label} 不应失败（isError:true）：\n${textOf(result)}\n${JSON.stringify(result.structuredContent || {})}`.slice(0, 1200),
  );
  return result.structuredContent;
}

function assertToolError(result, code, label = '') {
  assert.equal(result.isError, true, `${label} 应失败（isError:true）；实际文本：${textOf(result).slice(0, 400)}`);
  const text = textOf(result);
  assert.ok(text.length > 0, `${label} 失败结果应有可读文本`);
  if (code) {
    assert.equal(result.structuredContent?.code, code, `${label} 错误码应为 ${code}，实际 ${result.structuredContent?.code}；文本：${text.slice(0, 400)}`);
  }
  return result.structuredContent || {};
}

async function readJsonFile(filePath) {
  return JSON.parse((await fs.readFile(filePath, 'utf8')).replace(/^\uFEFF/, ''));
}

async function makeProjectImage(env, { width = 64, height = 48, color = '#3366aa', format = 'png', projectName = '测试项目', fileName = 'input.png' } = {}) {
  const buffer = await makeImageBuffer({ width, height, color, format });
  const filePath = path.join(env.tmp, fileName);
  await fs.writeFile(filePath, buffer);
  const result = await tool(env, 'moguya_import_image', { imagePath: filePath, projectName });
  const data = assertOk(result, 'import_image');
  return { filePath, buffer, ...data };
}

function lastWorkflow(comfy) {
  const calls = comfy.state.promptCalls;
  assert.ok(calls.length > 0, 'mock ComfyUI 未收到 /prompt 请求');
  return calls[calls.length - 1].workflow;
}

async function waitForInstallJob(env, pluginId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    const result = await tool(env, 'moguya_plugin_install_status', { pluginId });
    if (result.isError) {
      assert.fail(`轮询安装状态失败：${textOf(result)}`);
    }
    const data = result.structuredContent;
    last = data;
    if (data.job && ['done', 'error'].includes(data.job.state)) return data;
    if (Date.now() > deadline) return data;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

// ---------------------------------------------------------------------------
// 1. 尺寸计算与协议核心
// ---------------------------------------------------------------------------

test('computeGenerationSize 与前端 1K/2K/3K + 比例规则一致', () => {
  assert.deepEqual(computeGenerationSize(), { width: 1024, height: 1024 });
  assert.deepEqual(computeGenerationSize({ resolution: '1K', aspectRatio: '1:1' }), { width: 1024, height: 1024 });
  assert.deepEqual(computeGenerationSize({ resolution: '1K', aspectRatio: '16:9' }), { width: 1024, height: 576 });
  assert.deepEqual(computeGenerationSize({ resolution: '1K', aspectRatio: '9:16' }), { width: 576, height: 1024 });
  assert.deepEqual(computeGenerationSize({ resolution: '2K', aspectRatio: '4:3' }), { width: 2048, height: 1536 });
  assert.deepEqual(computeGenerationSize({ resolution: '3K', aspectRatio: '16:9' }), { width: 3072, height: 1728 });
  assert.deepEqual(computeGenerationSize({ resolution: '3K', aspectRatio: '9:16' }), { width: 1728, height: 3072 });
  assert.deepEqual(computeGenerationSize({ resolution: '1K', aspectRatio: '3:2' }), { width: 1024, height: 672 });
  assert.deepEqual(computeGenerationSize({ resolution: '1K', aspectRatio: '2:3' }), { width: 672, height: 1024 });
  assert.deepEqual(computeGenerationSize({ width: 640, height: 480 }), { width: 640, height: 480 });
  assert.deepEqual(computeGenerationSize({ width: 800, height: 600 }), { width: 800, height: 608 });
  assert.deepEqual(computeGenerationSize({ width: 800 }), { width: 800, height: 800 });
  assert.deepEqual(computeGenerationSize({ height: 600 }), { width: 608, height: 608 });
  assert.deepEqual(computeGenerationSize({ width: 1024, height: 1024, resolution: '2K', aspectRatio: '16:9' }), { width: 1024, height: 1024 });
  assert.throws(() => computeGenerationSize({ resolution: '4K' }), /resolution/);
  assert.throws(() => computeGenerationSize({ aspectRatio: '5:4' }), /aspectRatio/);
});

test('MCP core：initialize 协商、通知、ping 与 id 类型', async (t) => {
  const env = await createEnv(t);
  const { core } = env;

  const init = await core.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
  });
  assert.equal(init.id, 1);
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.result.capabilities, {
    tools: { listChanged: false },
    resources: { listChanged: false },
    prompts: { listChanged: false },
  });
  assert.deepEqual(init.result.serverInfo, { name: 'moguya', version: APP_VERSION });
  assert.ok(init.result.instructions.includes('moguya_status'));
  assert.ok(init.result.instructions.includes('moguya_hardware'));
  assert.ok(init.result.instructions.includes('acknowledgeHardwareWarning'));

  // 客户端请求更新的/未知版本 → 回退到支持的最新版 2025-06-18。
  for (const requested of ['2026-07-28', '2099-01-01', '1999-01-01']) {
    const newer = await core.handleMessage({
      jsonrpc: '2.0',
      id: `v-${requested}`,
      method: 'initialize',
      params: { protocolVersion: requested },
    });
    assert.equal(newer.result.protocolVersion, '2025-06-18', `请求 ${requested} 应回退到 2025-06-18`);
  }
  // 旧版请求原样支持。
  for (const requested of ['2025-03-26', '2024-11-05']) {
    const older = await core.handleMessage({ jsonrpc: '2.0', id: requested, method: 'initialize', params: { protocolVersion: requested } });
    assert.equal(older.result.protocolVersion, requested);
  }
  const noVersion = await core.handleMessage({ jsonrpc: '2.0', id: 9, method: 'initialize', params: {} });
  assert.equal(noVersion.result.protocolVersion, '2025-06-18');

  // 通知：无 id → 不回复（包括 notifications/initialized）。
  assert.equal(await core.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await core.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }), null);
  assert.equal(await core.handleMessage({ jsonrpc: '2.0', method: 'notifications/unknown' }), null);

  // id 0 / 字符串 id 必须原样保留。
  const pingZero = await core.handleMessage({ jsonrpc: '2.0', id: 0, method: 'ping' });
  assert.equal(pingZero.id, 0);
  assert.deepEqual(pingZero.result, {});
  const pingStr = await core.handleMessage({ jsonrpc: '2.0', id: 'abc-1', method: 'ping' });
  assert.equal(pingStr.id, 'abc-1');

  // 未知方法 → -32601；无效请求 → -32600。
  const unknownMethod = await core.handleMessage({ jsonrpc: '2.0', id: 2, method: 'does/not/exist' });
  assert.equal(unknownMethod.error.code, -32601);
  const badVersion = await core.handleMessage({ jsonrpc: '1.0', id: 3, method: 'ping' });
  assert.equal(badVersion.error.code, -32600);
  assert.equal(badVersion.id, 3);
  const badId = await core.handleMessage({ jsonrpc: '2.0', id: { bad: true }, method: 'ping' });
  assert.equal(badId.error.code, -32600);
  assert.equal(badId.id, null);
  const nonObject = await core.handleMessage('hello');
  assert.equal(nonObject.error.code, -32600);

  // 批量：顺序返回、通知被忽略、空批量/非法成员报错。
  const batch = await core.handleMessage([
    { jsonrpc: '2.0', id: 'a', method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'prompts/list' },
  ]);
  assert.ok(Array.isArray(batch));
  assert.deepEqual(batch.map((item) => item.id), ['a', 2]);
  assert.deepEqual(batch[1].result, { prompts: [] });
  assert.equal(await core.handleMessage([{ jsonrpc: '2.0', method: 'notifications/initialized' }]), null);
  const emptyBatch = await core.handleMessage([]);
  assert.equal(emptyBatch.error.code, -32600);
  const mixedBatch = await core.handleMessage([42, { jsonrpc: '2.0', id: 5, method: 'ping' }]);
  assert.equal(mixedBatch.length, 2);
  assert.equal(mixedBatch[0].error.code, -32600);
  assert.equal(mixedBatch[1].id, 5);
});

test('MCP core：tools/list 契约、参数校验、resources/prompts', async (t) => {
  const env = await createEnv(t);
  const { core } = env;

  const listed = await core.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = listed.result.tools;
  assert.deepEqual(tools.map((item) => item.name), EXPECTED_TOOL_NAMES);
  assert.deepEqual(TOOL_NAMES, EXPECTED_TOOL_NAMES);
  assert.equal(new Set(tools.map((item) => item.name)).size, 16);
  for (const item of tools) {
    assert.ok(typeof item.description === 'string' && item.description.length > 10, `${item.name} 缺少描述`);
    assert.equal(item.inputSchema.type, 'object', `${item.name} schema 必须为 object`);
    assert.equal(item.inputSchema.additionalProperties, false, `${item.name} 应 additionalProperties:false`);
    assert.ok(item.inputSchema.properties && typeof item.inputSchema.properties === 'object');
    for (const required of item.inputSchema.required || []) {
      assert.ok(required in item.inputSchema.properties, `${item.name} required ${required} 不在 properties 中`);
    }
  }
  // 关键工具描述包含前置条件/限制提示。
  const desc = (name) => tools.find((item) => item.name === name).description;
  assert.match(desc('moguya_install_plugin'), /moguya_hardware|硬件/);
  assert.match(desc('moguya_install_plugin'), /用户/);
  assert.match(desc('moguya_install_plugin'), /acknowledgeHardwareWarning/);
  assert.match(desc('moguya_edit_image'), /projectId|imagePath/);
  assert.match(desc('moguya_create_image'), /qwen-image-2\.1-text-to-image/);

  // 未知工具 / 参数错误 → JSON-RPC -32602（不是 isError）。
  const unknownTool = await core.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'moguya_nope', arguments: {} } });
  assert.equal(unknownTool.error.code, -32602);
  const missing = await core.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'moguya_create_image', arguments: {} } });
  assert.equal(missing.error.code, -32602);
  assert.match(missing.error.message, /prompt/);
  const extra = await core.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'moguya_status', arguments: { foo: 1 } } });
  assert.equal(extra.error.code, -32602);
  assert.match(extra.error.message, /foo/);
  const badType = await core.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'moguya_edit_image', arguments: { pluginId: 'x', options: { steps: 0 } } } });
  assert.equal(badType.error.code, -32602);
  const badEnum = await core.handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'moguya_edit_image', arguments: { pluginId: 'x', mode: 'bad-mode' } } });
  assert.equal(badEnum.error.code, -32602);
  const notObjectArgs = await core.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'moguya_status', arguments: [] } });
  assert.equal(notObjectArgs.error.code, -32602);

  // resources：列表/读取；未知资源 -32002。
  const resources = await core.handleMessage({ jsonrpc: '2.0', id: 8, method: 'resources/list' });
  const uris = resources.result.resources.map((item) => item.uri);
  assert.ok(uris.includes('moguya://status'));
  assert.ok(uris.includes('moguya://agent-manifest'));
  const statusRes = await core.handleMessage({ jsonrpc: '2.0', id: 9, method: 'resources/read', params: { uri: 'moguya://status' } });
  const statusJson = JSON.parse(statusRes.result.contents[0].text);
  assert.equal(statusJson.appVersion, APP_VERSION);
  assert.equal(statusJson.dataDir, env.dataDir);
  const unknownRes = await core.handleMessage({ jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri: 'moguya://nope' } });
  assert.equal(unknownRes.error.code, -32002);
  const prompts = await core.handleMessage({ jsonrpc: '2.0', id: 11, method: 'prompts/list' });
  assert.deepEqual(prompts.result, { prompts: [] });
});

// ---------------------------------------------------------------------------
// 2. 状态 / 硬件 / 插件
// ---------------------------------------------------------------------------

test('moguya_status 与 moguya_hardware：8GB 快照、目录、计数与逐插件适配', async (t) => {
  const env = await createEnv(t);
  await installStandardFixtures(env.pluginsRoot);

  const statusRes = await tool(env, 'moguya_status', {});
  const status = assertOk(statusRes, 'status');
  assert.equal(status.appVersion, APP_VERSION);
  assert.equal(path.resolve(status.rootDir), path.resolve(REPO_ROOT));
  assert.equal(status.repoRoot, status.rootDir);
  assert.equal(status.dataDir, env.dataDir);
  assert.equal(status.pluginsRoot, env.pluginsRoot);
  assert.match(status.mcpUrl, /^http:\/\/127\.0\.0\.1:4399\/mcp$/);
  assert.equal(status.webUrl, 'http://127.0.0.1:4173');
  assert.equal(status.webRunning, false);
  assert.equal(status.hardware.available, true);
  assert.equal(status.hardware.vramGb, 8);
  assert.match(status.hardware.summary, /Mock RTX 5060/);
  assert.deepEqual(status.counts, { plugins: 3, installed: 3, projects: 0 });
  assert.ok(Array.isArray(status.nextSteps) && status.nextSteps.length >= 3);
  assert.match(textOf(statusRes), /蘑菇鸭 v/);
  assert.match(textOf(statusRes), /显卡：/);

  const hwRes = await tool(env, 'moguya_hardware', {});
  const hw = assertOk(hwRes, 'hardware');
  assert.equal(hw.vramGb, 8);
  assert.equal(hw.available, true);
  assert.equal(hw.hardware.vramGb, 8);
  assert.equal(hw.gpus.length, 1);
  assert.equal(hw.gpus[0].name, 'Mock RTX 5060');
  assert.ok(Array.isArray(hw.plugins));
  const byId = Object.fromEntries(hw.plugins.map((item) => [item.id, item]));
  assert.equal(byId['test-edit'].hardwareFit.status, 'recommended');
  assert.equal(byId['test-edit'].hardwareFit.quantization, 'fp16');
  assert.equal(byId[T2I_PLUGIN_ID].hardwareFit.status, 'insufficient');
  assert.equal(byId[T2I_PLUGIN_ID].hardwareFit.minVramGb, 12);
  assert.equal(byId['test-mask-edit'].hardwareFit.status, 'unknown');
  assert.match(textOf(hwRes), /显存不足/);
  assert.match(textOf(hwRes), /test-edit/);
});

test('moguya_hardware refresh 透传给硬件探测；无显卡时适配为 unknown', async (t) => {
  const calls = [];
  const snapshot = makeSnapshot(8);
  const hardwareSnapshot = async ({ refresh } = {}) => {
    calls.push(refresh);
    return snapshot;
  };
  const env = await createEnv(t, { hardware: hardwareSnapshot });
  await installStandardFixtures(env.pluginsRoot);
  const first = assertOk(await tool(env, 'moguya_hardware', {}), 'hardware default');
  assert.equal(first.vramGb, 8);
  assert.deepEqual(calls, [false]);
  const second = assertOk(await tool(env, 'moguya_hardware', { refresh: true }), 'hardware refresh');
  assert.equal(second.vramGb, 8);
  assert.deepEqual(calls, [false, true]);

  // 未检测到显卡 → fit 全为 unknown（不触发强制 ack）。
  const envNoGpu = await createEnv(t, { hardware: buildHardwareSnapshot([], { source: 'none' }) });
  await installStandardFixtures(envNoGpu.pluginsRoot);
  const hw = assertOk(await tool(envNoGpu, 'moguya_hardware', {}), 'hardware no-gpu');
  assert.equal(hw.available, false);
  assert.ok(hw.plugins.every((item) => item.hardwareFit.status === 'unknown'));
  assert.match(textOf(await tool(envNoGpu, 'moguya_hardware', {})), /未知|未检测/);
});

test('moguya_list_plugins / moguya_get_plugin：安装摘要、硬件声明、工作流摘要与 includeWorkflow', async (t) => {
  const env = await createEnv(t);
  await installStandardFixtures(env.pluginsRoot);

  const listRes = await tool(env, 'moguya_list_plugins', {});
  const list = assertOk(listRes, 'list_plugins');
  assert.equal(list.count, 3);
  assert.equal(list.installedCount, 3);
  const byId = Object.fromEntries(list.plugins.map((item) => [item.id, item]));
  assert.equal(byId['test-edit'].installed, true);
  assert.equal(byId['test-edit'].quantization, 'fp16');
  assert.equal(byId['test-edit'].hardwareFit.status, 'recommended');
  assert.equal(byId['test-edit'].installStatus, null);
  assert.equal(byId['test-edit'].enabled, true);
  assert.equal(byId['test-edit'].order, 50);
  assert.deepEqual(byId['test-edit'].tags, ['测试编辑', '测试']);
  assert.equal(byId[T2I_PLUGIN_ID].quantization, 'int8');
  assert.equal(byId[T2I_PLUGIN_ID].hardwareFit.status, 'insufficient');
  assert.equal(byId['test-mask-edit'].quantization, null);
  assert.equal(byId['test-mask-edit'].hardwareFit.status, 'unknown');
  assert.equal(byId['test-mask-edit'].type, 'local-comfyui');
  assert.equal(byId['test-mask-edit'].capability, 'image_edit');
  assert.ok(byId['test-edit'].description.length <= 303);
  assert.match(textOf(listRes), /test-edit/);
  assert.match(textOf(listRes), /显存不足/);

  const getRes = await tool(env, 'moguya_get_plugin', { pluginId: 'test-edit' });
  const plugin = assertOk(getRes, 'get_plugin');
  assert.equal(plugin.pluginId, 'test-edit');
  assert.equal(plugin.name, '测试编辑插件');
  assert.equal(plugin.version, '1.0.0');
  assert.equal(plugin.type, 'local-comfyui');
  assert.equal(plugin.capability, 'image_edit');
  assert.equal(plugin.capabilityLabel, '测试编辑');
  assert.equal(plugin.order, 50);
  assert.equal(plugin.installed, true);
  assert.equal(plugin.installStatus, null, '无 install 计划的插件没有安装状态对象');
  assert.equal(plugin.hardware.quantization, 'fp16');
  assert.equal(plugin.hardware.minVramGb, 4);
  assert.equal(plugin.hardwareFit.status, 'recommended');
  assert.equal(plugin.defaults.prompt, 'default edit prompt');
  assert.equal(plugin.defaults.steps, 12);
  assert.equal(plugin.ui.hideAdvancedParams, true);
  assert.equal(plugin.workflow.nodeCount, 4);
  assert.deepEqual([...plugin.workflow.classes].sort(), ['KSampler', 'LoadImage', 'Note', 'SaveImage']);
  assert.ok(plugin.workflow.placeholders.includes('prompt'));
  assert.equal(plugin.install.models.count, 0);
  assert.equal(plugin.install.customNodes.packCount, 0);
  assert.equal(plugin.install.workflow, null);
  assert.equal('workflowRaw' in plugin, false, '默认不应返回原始工作流');
  assert.match(textOf(getRes), /工作流：4 个节点/);
  assert.match(textOf(getRes), /includeWorkflow:true/);
  assert.match(textOf(getRes), /test-edit/);

  const withWorkflow = assertOk(await tool(env, 'moguya_get_plugin', { pluginId: 'test-edit', includeWorkflow: true }), 'get_plugin workflow');
  assert.equal(withWorkflow.workflowRaw['1'].class_type, 'LoadImage');
  assert.equal(withWorkflow.workflowPath, 'workflows/test-edit.api.json');

  // 不存在 / 非法 id → 可读 isError，不抛协议错误。
  const missing = await tool(env, 'moguya_get_plugin', { pluginId: 'no-such-plugin' });
  assertToolError(missing, 'plugin_not_found', 'get_plugin missing');
  assert.match(textOf(missing), /不存在/);
  const badId = await tool(env, 'moguya_get_plugin', { pluginId: '../etc' });
  assertToolError(badId, 'invalid_plugin_id', 'get_plugin bad id');
});

test('moguya_install_plugin：8GB 下真实 Qwen 插件为 insufficient → 无 ack 返回 hardware_mismatch 且不下载；SD1.5 走安装检查', async (t) => {
  const env = await createEnv(t);
  // 真实插件只读复制到临时 pluginsRoot（不修改仓库 plugins/）。
  for (const id of ['qwen-image-2.1-remove-object', 'sd15-inpainting', 'realrestorer']) {
    await fs.cp(path.join(REPO_ROOT, 'plugins', id), path.join(env.pluginsRoot, id), { recursive: true });
  }

  const hwRes = await tool(env, 'moguya_hardware', {});
  const hw = assertOk(hwRes, 'hardware real plugins');
  const fitById = Object.fromEntries(hw.plugins.map((item) => [item.id, item.hardwareFit]));
  assert.equal(fitById['qwen-image-2.1-remove-object'].status, 'insufficient');
  assert.equal(fitById['qwen-image-2.1-remove-object'].quantization, 'int8');
  assert.equal(fitById['qwen-image-2.1-remove-object'].minVramGb, 12);
  assert.equal(fitById['sd15-inpainting'].status, 'recommended');
  assert.equal(fitById.realrestorer.status, 'insufficient');

  // 真实插件详情：模型/路径/自定义节点摘要、工作流节点、硬件声明（而不只是 fixture）。
  const qwenDetailRes = await tool(env, 'moguya_get_plugin', { pluginId: 'qwen-image-2.1-remove-object' });
  const qwenDetail = assertOk(qwenDetailRes, 'get real qwen');
  assert.equal(qwenDetail.hardware.quantization, 'int8');
  assert.equal(qwenDetail.hardware.minVramGb, 12);
  assert.equal(qwenDetail.hardware.recommendedVramGb, 16);
  assert.equal(qwenDetail.hardwareFit.status, 'insufficient');
  assert.equal(qwenDetail.installed, false);
  assert.match(qwenDetail.installStatus.error || '', /安装目录/);
  assert.equal(qwenDetail.install.models.count, 5);
  assert.ok(qwenDetail.install.models.totalBytes > 0);
  assert.equal(qwenDetail.install.models.paths.length, 5);
  assert.ok(qwenDetail.install.models.paths.includes('models/diffusion_models/qwen_image_2.1_int8_convrot.safetensors'));
  assert.equal(qwenDetail.install.customNodes.packCount, 0);
  assert.equal(qwenDetail.install.workflow.target, 'user/default/workflows/moguya/qwen-image-2.1-remove-object.api.json');
  assert.ok(qwenDetail.workflow.nodeCount >= 10, `真实 Qwen 工作流节点数：${qwenDetail.workflow.nodeCount}`);
  assert.ok(qwenDetail.workflow.classes.includes('SaveImage'));
  assert.ok(qwenDetail.workflow.placeholders.includes('prompt'));
  assert.ok(qwenDetail.install.notes.length > 0 && qwenDetail.install.methods.length > 0);
  assert.ok(qwenDetail.install.notes.every((note) => typeof note === 'string' && note.length <= 801));

  const rrRes = await tool(env, 'moguya_get_plugin', { pluginId: 'realrestorer' });
  const rr = assertOk(rrRes, 'get real realrestorer');
  assert.equal(rr.hardwareFit.status, 'insufficient');
  assert.equal(rr.hardware.minVramGb, 24);
  assert.equal(rr.install.models.count, 20);
  assert.ok(rr.install.models.totalBytes > 0);
  assert.equal(rr.install.models.paths.length, 20, '≤30 个模型时列出路径');
  assert.equal(rr.install.customNodes.packCount, 1);
  assert.equal(rr.install.customNodes.fileCount, 9);
  assert.match(rr.install.customNodes.packs[0].target, /custom_nodes\/ComfyUI-RealRestorer/);
  assert.ok(rr.install.customNodes.packs[0].repo.includes('github.com'));
  assert.ok(rr.workflow.nodeCount >= 4);
  assert.ok(rr.install.notes.some((note) => /非商业|研究|许可/.test(note)), 'RealRestorer 的许可注意事项应保留');

  const listRes = await tool(env, 'moguya_list_plugins', {});
  const list = assertOk(listRes, 'list real plugins');
  const qwen = list.plugins.find((item) => item.id === 'qwen-image-2.1-remove-object');
  assert.equal(qwen.installed, false);
  assert.equal(qwen.quantization, 'int8');
  assert.equal(qwen.hardwareFit.status, 'insufficient');
  assert.equal(qwen.installStatus.installed, false);
  assert.match(qwen.installStatus.error || '', /安装目录/);
  assert.match(qwen.installStatus.error || '', /ComfyUI/);
  assert.match(textOf(listRes), /安装检查未通过/);

  // 显存不足 + 无 ack → 拦截，不创建任务、不发起网络请求。
  const blocked = await tool(env, 'moguya_install_plugin', { pluginId: 'qwen-image-2.1-remove-object' });
  const blockedData = assertToolError(blocked, 'hardware_mismatch', 'install gate');
  assert.equal(blockedData.acknowledgeRequired, true);
  assert.equal(blockedData.hardwareFit.status, 'insufficient');
  assert.equal(blockedData.pluginId, 'qwen-image-2.1-remove-object');
  assert.match(textOf(blocked), /显存/);
  assert.match(textOf(blocked), /acknowledgeHardwareWarning:true/);
  assert.match(textOf(blocked), /用户/);
  assert.equal(blockedData.job, undefined);
  // 无任务：install_status 的 job 为 null；插件目录里没有写入模型。
  const blockedStatus = assertOk(await tool(env, 'moguya_plugin_install_status', { pluginId: 'qwen-image-2.1-remove-object' }), 'status after block');
  assert.equal(blockedStatus.job, null);
  assert.equal(blockedStatus.installed, false);
  const qwenDirEntries = await fs.readdir(path.join(env.pluginsRoot, 'qwen-image-2.1-remove-object'));
  assert.deepEqual([...qwenDirEntries].sort(), ['index.mjs', 'plugin.json', 'workflows']);

  // 显存匹配但未配置安装目录：不是硬拦截，而是安装检查失败（可读错误 + 提示）。
  const sd15 = await tool(env, 'moguya_install_plugin', { pluginId: 'sd15-inpainting' });
  const sd15Data = assertToolError(sd15, 'install_check_failed', 'install sd15 without installDir');
  assert.equal(sd15Data.hardwareFit.status, 'recommended');
  assert.match(textOf(sd15), /安装目录/);
  assert.match(textOf(sd15), /本地 ComfyUI/);
});

test('moguya_install_plugin：已安装/仅工作流的插件 → alreadyInstalled；安装状态与进度字段', async (t) => {
  const env = await createEnv(t);
  await installStandardFixtures(env.pluginsRoot);
  // 无 install 计划的插件（test-edit）视为已安装。
  const noPlan = assertOk(await tool(env, 'moguya_install_plugin', { pluginId: 'test-edit' }), 'install no plan');
  assert.equal(noPlan.alreadyInstalled, true);
  assert.equal(noPlan.started, false);
  assert.equal(noPlan.job, null);
  assert.equal(noPlan.hardwareFit.status, 'recommended');

  // 脚手架（仅 install.workflow）＋ 已把工作流放进 installDir → 已安装。
  const scaffolded = assertOk(
    await tool(env, 'moguya_plugin_scaffold', { id: 'agent-ready', name: '已安装骨架', description: '测试已安装路径' }),
    'scaffold ready',
  );
  assert.equal(scaffolded.validation.ok, true);
  const pluginDir = path.join(env.pluginsRoot, 'agent-ready');
  const raw = await readJsonFile(path.join(pluginDir, 'plugin.json'));
  const installDir = path.join(env.tmp, 'ComfyUI');
  const targetWorkflow = path.join(installDir, ...raw.install.workflow.target.split('/'));
  await fs.mkdir(path.dirname(targetWorkflow), { recursive: true });
  await fs.copyFile(path.join(pluginDir, ...raw.install.workflow.source.split('/')), targetWorkflow);
  const saved = await env.gateway.runtime.saveSettings({
    models: [],
    comfyuiConfigs: [],
    pluginSettings: {},
    localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:8188', installDir },
  });
  assert.equal(saved.ok, true);

  const statusRes = await tool(env, 'moguya_plugin_install_status', { pluginId: 'agent-ready' });
  const status = assertOk(statusRes, 'install status ready');
  assert.equal(status.installed, true);
  assert.equal(status.installStatus.missingCount, 0);
  assert.equal(status.job, null);
  assert.match(textOf(statusRes), /已安装完整/);

  const installRes = await tool(env, 'moguya_install_plugin', { pluginId: 'agent-ready' });
  const installData = assertOk(installRes, 'install ready');
  assert.equal(installData.alreadyInstalled, true);
  assert.equal(installData.started, false);
  assert.equal(installData.job, null);
  assert.match(textOf(installRes), /无需下载/);

  // 不存在的插件 → 可读错误。
  const missing = await tool(env, 'moguya_plugin_install_status', { pluginId: 'nope-nope' });
  assertToolError(missing, 'plugin_not_found', 'install status missing');
});

test('moguya_install_plugin：insufficient 且用户确认 ack=true 后可启动下载（本地 mock 文件、小文件）', async (t) => {
  const env = await createEnv(t);
  const modelContent = Buffer.from('moguya-tiny-model-content-for-agent-install-test\n'.repeat(4), 'utf8');
  const modelFile = await startMockModelFiles({ files: { '/tiny-agent-model.bin': modelContent } });
  t.after(async () => {
    try {
      await modelFile.close();
    } catch {
      /* ignore */
    }
  });

  const installDir = path.join(env.tmp, 'ComfyUI');
  const workflow = {
    '1': { class_type: 'LoadImage', inputs: { image: '{{image_name}}' } },
    '2': { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'moguya_test_big' } },
  };
  await writePlugin(env.pluginsRoot, {
    id: 'test-big-install',
    indexSource: EDIT_INDEX,
    workflow,
    workflowRel: 'workflows/test-big-install.api.json',
    manifest: {
      name: '测试大显存安装插件',
      order: 80,
      capability: 'image_edit',
      capabilityLabel: '测试安装',
      hardware: { quantization: 'int8', label: 'INT8 测试', minVramGb: 12, recommendedVramGb: 16 },
      install: {
        kind: 'local-comfyui',
        models: [
          {
            id: 'tiny-model',
            name: '极小测试模型',
            kind: 'diffusion_model',
            required: true,
            path: `models/test/${'tiny-agent-model.bin'}`,
            url: `${modelFile.baseUrl}/tiny-agent-model.bin`,
            sizeBytes: modelContent.length,
            sha256: sha256Hex(modelContent),
          },
        ],
        workflow: {
          id: 'test-big-workflow',
          name: '测试大显存工作流',
          source: 'workflows/test-big-install.api.json',
          target: 'user/default/workflows/moguya/test-big-install.api.json',
        },
        methods: [{ id: 'auto-install', label: '自动安装', where: 'local-comfyui' }],
        notes: ['仅测试用极小文件。'],
      },
    },
  });
  const saved = await env.gateway.runtime.saveSettings({
    models: [],
    comfyuiConfigs: [],
    pluginSettings: {},
    localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:8188', installDir },
  });
  assert.equal(saved.ok, true);

  // 先看状态：缺 2 项（模型 + 工作流），1 个缺失模型。
  const before = assertOk(await tool(env, 'moguya_plugin_install_status', { pluginId: 'test-big-install' }), 'status before');
  assert.equal(before.installed, false);
  assert.equal(before.installStatus.missingCount, 2);
  assert.equal(before.job, null);
  assert.equal(before.missing.length, 2);

  const hw = assertOk(await tool(env, 'moguya_hardware', {}), 'hardware big');
  assert.equal(hw.plugins.find((item) => item.id === 'test-big-install').hardwareFit.status, 'insufficient');

  // 无 ack：拦截且不请求模型文件。
  const blocked = await tool(env, 'moguya_install_plugin', { pluginId: 'test-big-install' });
  assertToolError(blocked, 'hardware_mismatch', 'blocked big install');
  assert.equal(modelFile.state.requests.length, 0, '无 ack 时不应发起任何下载请求');
  assert.equal((await tool(env, 'moguya_plugin_install_status', { pluginId: 'test-big-install' })).structuredContent.job, null);

  // 用户明确确认后 ack=true：启动后台安装并轮询到 done。
  const startedRes = await tool(env, 'moguya_install_plugin', {
    pluginId: 'test-big-install',
    acknowledgeHardwareWarning: true,
  });
  const started = assertOk(startedRes, 'acked install start');
  assert.equal(started.started, true);
  assert.equal(started.acknowledgedHardwareWarning, true);
  assert.ok(started.job && ['running', 'done'].includes(started.job.state), `job state: ${started.job?.state}`);
  assert.match(textOf(startedRes), /后台安装/);

  const final = await waitForInstallJob(env, 'test-big-install');
  assert.equal(final.job?.state, 'done', `安装未完成：${JSON.stringify(final.job)}`);
  assert.equal(final.job?.percent, 100);
  assert.equal(final.installed, true);
  assert.equal(final.installStatus.missingCount, 0);
  assert.equal(final.missing.length, 0);
  assert.match(textOf(await tool(env, 'moguya_plugin_install_status', { pluginId: 'test-big-install' })), /已安装完整/);

  // 文件已按 install 计划写入 installDir（校验大小/内容），下载确实走了本地 mock。
  const targetModel = path.join(installDir, 'models', 'test', 'tiny-agent-model.bin');
  assert.deepEqual(await fs.readFile(targetModel), modelContent);
  const targetWorkflow = path.join(installDir, 'user', 'default', 'workflows', 'moguya', 'test-big-install.api.json');
  assert.deepEqual(JSON.parse(await fs.readFile(targetWorkflow, 'utf8')), workflow);
  assert.ok(modelFile.state.requests.length >= 1);
  assert.ok(modelFile.state.requests.some((request) => request.path === '/tiny-agent-model.bin'), '下载应走本地 mock 文件服务');

  // 再次安装 → alreadyInstalled。
  const again = assertOk(await tool(env, 'moguya_install_plugin', { pluginId: 'test-big-install', acknowledgeHardwareWarning: true }), 'reinstall');
  assert.equal(again.alreadyInstalled, true);
});

// ---------------------------------------------------------------------------
// 3. 插件制作：scaffold / write_file / validate
// ---------------------------------------------------------------------------

test('moguya_plugin_scaffold：生成合法骨架、自定义工作流、拒绝重复/非法 id', async (t) => {
  const env = await createEnv(t);
  await installStandardFixtures(env.pluginsRoot); // 现有最大 order 70 → 下一个 71

  const res = await tool(env, 'moguya_plugin_scaffold', {
    id: 'agent-demo',
    name: 'Agent 演示插件',
    description: '由 Agent 创建的最小演示插件',
    tags: ['测试', '演示', '测试'],
    hardware: { quantization: 'fp16', label: 'FP16 测试', minVramGb: 4, recommendedVramGb: 6, notes: '仅测试' },
    prompt: '把图片变成水彩风格',
  });
  const data = assertOk(res, 'scaffold');
  assert.equal(data.ok, true);
  assert.equal(data.pluginId, 'agent-demo');
  assert.equal(data.order, 71);
  assert.equal(data.customWorkflow, false);
  assert.deepEqual([...data.files].sort(), ['README.md', 'index.mjs', 'plugin.json', 'workflows/agent-demo.api.json'].sort());
  assert.equal(data.validation.ok, true);
  assert.equal(data.validation.discovered, true);
  assert.equal(data.validation.hardwareFit.status, 'recommended');
  assert.equal(data.validation.workflow.nodeCount, 2);
  assert.deepEqual(data.validation.workflow.classes, ['LoadImage', 'SaveImage']);
  assert.ok(Array.isArray(data.nextSteps) && data.nextSteps.length >= 3);
  assert.match(textOf(res), /已创建插件脚手架/);
  assert.match(textOf(res), /install\.workflow/);

  const dir = path.join(env.pluginsRoot, 'agent-demo');
  const manifest = await readJsonFile(path.join(dir, 'plugin.json'));
  assert.equal(manifest.id, 'agent-demo');
  assert.equal(manifest.name, 'Agent 演示插件');
  assert.equal(manifest.version, '0.1.0');
  assert.equal(manifest.order, 71);
  assert.equal(manifest.description, '由 Agent 创建的最小演示插件');
  assert.equal(manifest.capability, 'custom');
  assert.equal(manifest.capabilityLabel, 'Agent 演示插件');
  assert.ok(manifest.tags.includes(manifest.capabilityLabel), 'tags 必须包含 capabilityLabel');
  assert.deepEqual(manifest.tags, ['Agent 演示插件', '测试', '演示']);
  assert.equal(manifest.type, 'local-comfyui');
  assert.deepEqual(manifest.providers, ['comfyui']);
  assert.deepEqual(manifest.maskRequiredFor, []);
  assert.equal(manifest.entry, 'index.mjs');
  assert.equal(manifest.workflow, 'workflows/agent-demo.api.json');
  assert.deepEqual(manifest.engines, { app: '>=0.1.0 <0.3.0', pluginApi: 1 });
  assert.deepEqual(manifest.hardware, { quantization: 'fp16', label: 'FP16 测试', minVramGb: 4, recommendedVramGb: 6, notes: '仅测试' });
  assert.deepEqual(manifest.defaults, {
    prompt: '把图片变成水彩风格',
    preserveSize: true,
    steps: 20,
    cfg: 7,
    denoise: 1,
  });
  assert.deepEqual(manifest.ui, { imageLayerTool: true, projectEntry: true, hideAdvancedParams: true });
  assert.equal(manifest.install.kind, 'local-comfyui');
  assert.deepEqual(manifest.install.models, []);
  assert.equal(manifest.install.workflow.source, 'workflows/agent-demo.api.json');
  assert.equal(manifest.install.workflow.target, 'user/default/workflows/moguya/agent-demo.api.json');
  assert.ok(manifest.install.workflow.id);
  assert.ok(manifest.install.workflow.name);
  assert.ok(Array.isArray(manifest.install.methods) && manifest.install.methods.length >= 1);
  assert.ok(Array.isArray(manifest.install.notes) && manifest.install.notes.length >= 1);

  const workflow = await readJsonFile(path.join(dir, 'workflows', 'agent-demo.api.json'));
  assert.equal(workflow['1'].class_type, 'LoadImage');
  assert.equal(workflow['1'].inputs.image, '{{image_name}}');
  assert.equal(workflow['2'].class_type, 'SaveImage');
  assert.equal(workflow['2'].inputs.filename_prefix, 'moguya_agent-demo');
  assert.deepEqual(workflow['2'].inputs.images, ['1', 0]);

  const indexSource = await fs.readFile(path.join(dir, 'index.mjs'), 'utf8');
  assert.match(indexSource, /export async function execute/);
  assert.match(indexSource, /provider\.runWorkflow/);
  assert.match(indexSource, /timeoutMs/);
  const readme = await fs.readFile(path.join(dir, 'README.md'), 'utf8');
  assert.match(readme, /agent-demo/);
  assert.match(readme, /moguya_plugin_write_file/);
  assert.match(readme, /install\.workflow/);
  assert.match(readme, /LoadImage/);

  // 可被发现、校验通过。
  const validateRes = await tool(env, 'moguya_plugin_validate', { pluginId: 'agent-demo' });
  const validation = assertOk(validateRes, 'validate scaffold');
  assert.equal(validation.ok, true);
  assert.equal(validation.discovered, true);
  assert.equal(validation.plugin.id, 'agent-demo');
  assert.equal(validation.workflow.nodeCount, 2);
  assert.equal(validation.hardwareFit.status, 'recommended');
  assert.match(textOf(validateRes), /校验通过/);
  const list = assertOk(await tool(env, 'moguya_list_plugins', {}), 'list after scaffold');
  const listed = list.plugins.find((item) => item.id === 'agent-demo');
  assert.ok(listed, '新插件应出现在 list_plugins 中');
  assert.equal(listed.installed, false, '含 install.workflow 且未安装 → installed:false');
  assert.equal(listed.hardwareFit.status, 'recommended');

  // 重复 id → 拒绝且不覆盖。
  const beforeManifest = await fs.readFile(path.join(dir, 'plugin.json'), 'utf8');
  const duplicate = await tool(env, 'moguya_plugin_scaffold', { id: 'agent-demo', name: '覆盖尝试', description: '不应覆盖' });
  const dupData = assertToolError(duplicate, 'plugin_exists', 'scaffold duplicate');
  assert.match(textOf(duplicate), /已存在/);
  assert.equal(await fs.readFile(path.join(dir, 'plugin.json'), 'utf8'), beforeManifest);
  assert.equal(dupData.pluginId, 'agent-demo');

  // 非法 id → 拒绝。
  for (const badId of ['Bad_ID', '../evil', '-bad', 'a'.repeat(65), 'has space']) {
    const bad = await tool(env, 'moguya_plugin_scaffold', { id: badId, name: 'x', description: 'x' });
    const badData = assertToolError(bad, 'invalid_plugin_id', `scaffold bad id ${badId}`);
    assert.match(textOf(bad), /id 非法/);
    assert.equal(badData.pluginId, undefined);
  }
  assert.equal(await fs.stat(path.join(env.tmp, 'evil')).then(() => true).catch(() => false), false, '不得在 pluginsRoot 外创建目录');

  // 自定义工作流（对象）+ capability/capabilityLabel/order/tags/hardware 省略。
  const customWorkflow = {
    '1': { class_type: 'LoadImage', inputs: { image: '{{image_name}}' } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } },
    '3': { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'moguya_custom' } },
  };
  const customRes = await tool(env, 'moguya_plugin_scaffold', {
    id: 'agent-custom',
    name: '自定义编辑',
    description: '自定义工作流 + 能力标签',
    tags: ['测试'],
    capability: 'image_edit',
    capabilityLabel: '自定义编辑',
    order: 5,
    workflow: customWorkflow,
  });
  const custom = assertOk(customRes, 'scaffold custom');
  assert.equal(custom.order, 5);
  assert.equal(custom.customWorkflow, true);
  assert.equal(custom.validation.ok, true);
  assert.equal(custom.validation.workflow.nodeCount, 3);
  assert.equal(custom.validation.hardwareFit.status, 'unknown');
  const customManifest = await readJsonFile(path.join(env.pluginsRoot, 'agent-custom', 'plugin.json'));
  assert.equal(customManifest.capability, 'image_edit');
  assert.equal(customManifest.capabilityLabel, '自定义编辑');
  assert.deepEqual(customManifest.tags, ['自定义编辑', '测试']);
  assert.equal(customManifest.order, 5);
  assert.equal('hardware' in customManifest, false, '未传 hardware 时不写 hardware 字段');
  assert.deepEqual(await readJsonFile(path.join(env.pluginsRoot, 'agent-custom', 'workflows', 'agent-custom.api.json')), customWorkflow);
  assert.equal(customManifest.defaults.prompt, 'Describe the desired edit or generation result in detail.');

  // 字符串形式的 workflow 也接受；非法 workflow 拒绝且不建目录。
  const asString = assertOk(
    await tool(env, 'moguya_plugin_scaffold', {
      id: 'agent-string-wf',
      name: '字符串工作流',
      description: 'workflow 传 JSON 字符串',
      workflow: JSON.stringify(customWorkflow),
    }),
    'scaffold string workflow',
  );
  assert.equal(asString.customWorkflow, true);
  assert.equal(asString.validation.workflow.nodeCount, 3);

  const badJsonWf = await tool(env, 'moguya_plugin_scaffold', {
    id: 'agent-bad-wf',
    name: '坏工作流',
    description: 'x',
    workflow: '{not-json',
  });
  assertToolError(badJsonWf, 'invalid_workflow', 'scaffold bad workflow json');
  assert.equal(await fs.stat(path.join(env.pluginsRoot, 'agent-bad-wf')).then(() => true).catch(() => false), false);
  const badStructWf = await tool(env, 'moguya_plugin_scaffold', {
    id: 'agent-bad-wf2',
    name: '坏工作流2',
    description: 'x',
    workflow: { '1': { inputs: {} } },
  });
  assertToolError(badStructWf, 'invalid_workflow', 'scaffold bad workflow structure');
  assert.equal(await fs.stat(path.join(env.pluginsRoot, 'agent-bad-wf2')).then(() => true).catch(() => false), false);

  // 空 workflow 字符串 → 拒绝。
  const emptyWf = await tool(env, 'moguya_plugin_scaffold', { id: 'agent-empty-wf', name: '空', description: 'x', workflow: '   ' });
  assertToolError(emptyWf, 'invalid_workflow', 'scaffold empty workflow');
});

test('moguya_plugin_write_file：写入/覆盖、JSON 预校验、语义校验失败可回滚、路径沙箱与扩展名白名单', async (t) => {
  const env = await createEnv(t);
  const scaffolded = assertOk(
    await tool(env, 'moguya_plugin_scaffold', { id: 'agent-write', name: '写文件测试', description: '测试插件写入沙箱' }),
    'scaffold write',
  );
  assert.equal(scaffolded.validation.ok, true);
  const pluginDir = path.join(env.pluginsRoot, 'agent-write');

  // 覆盖工作流为真实参数化工作流。
  const newWorkflow = {
    '1': { class_type: 'LoadImage', inputs: { image: '{{image_name}}' } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } },
    '3': { class_type: 'KSampler', inputs: { seed: '{{seed}}', steps: '{{steps}}', latent_image: ['1', 0] } },
    '4': { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'moguya_agent_write' } },
  };
  const workflowContent = `${JSON.stringify(newWorkflow, null, 2)}\n`;
  const writeWf = await tool(env, 'moguya_plugin_write_file', {
    pluginId: 'agent-write',
    path: 'workflows/agent-write.api.json',
    content: workflowContent,
  });
  const wfData = assertOk(writeWf, 'write workflow');
  assert.equal(wfData.ok, true);
  assert.equal(wfData.written, true);
  assert.equal(wfData.path, 'workflows/agent-write.api.json');
  assert.equal(wfData.bytes, Buffer.byteLength(workflowContent));
  assert.equal(wfData.validation.ok, true);
  assert.equal(wfData.validation.workflow.nodeCount, 4);
  assert.equal(await fs.readFile(path.join(pluginDir, 'workflows', 'agent-write.api.json'), 'utf8'), workflowContent);
  assert.match(textOf(writeWf), /校验通过/);

  // 覆盖 index.mjs / README.md / 新建嵌套文本文件 / yml。
  const newIndex = `${EDIT_INDEX}\n// updated by agent\n`;
  assertOk(await tool(env, 'moguya_plugin_write_file', { pluginId: 'agent-write', path: 'index.mjs', content: newIndex }), 'write index');
  assert.equal(await fs.readFile(path.join(pluginDir, 'index.mjs'), 'utf8'), newIndex);
  assertOk(await tool(env, 'moguya_plugin_write_file', { pluginId: 'agent-write', path: 'README.md', content: '# 更新后的说明\n' }), 'write readme');
  assertOk(await tool(env, 'moguya_plugin_write_file', { pluginId: 'agent-write', path: 'docs/notes.txt', content: 'notes', }), 'write nested txt');
  assert.equal(await fs.readFile(path.join(pluginDir, 'docs', 'notes.txt'), 'utf8'), 'notes');
  assertOk(await tool(env, 'moguya_plugin_write_file', { pluginId: 'agent-write', path: 'config.yaml', content: 'a: 1\n' }), 'write yaml');

  // 非法 JSON：拒绝、不写、原文件保持不变。
  const beforeBad = await fs.readFile(path.join(pluginDir, 'plugin.json'), 'utf8');
  const badJson = await tool(env, 'moguya_plugin_write_file', { pluginId: 'agent-write', path: 'plugin.json', content: '{ not valid json' });
  const badJsonData = assertToolError(badJson, 'invalid_json', 'write invalid json');
  assert.equal(badJsonData.written, false);
  assert.match(textOf(badJson), /不是有效 JSON/);
  assert.equal(await fs.readFile(path.join(pluginDir, 'plugin.json'), 'utf8'), beforeBad);
  const badWfJson = await tool(env, 'moguya_plugin_write_file', { pluginId: 'agent-write', path: 'workflows/agent-write.api.json', content: '{"1": ' });
  assertToolError(badWfJson, 'invalid_json', 'write invalid workflow json');
  assert.equal(await fs.readFile(path.join(pluginDir, 'workflows', 'agent-write.api.json'), 'utf8'), workflowContent);
  // plugin.json 必须是对象。
  const arrayManifest = await tool(env, 'moguya_plugin_write_file', { pluginId: 'agent-write', path: 'plugin.json', content: '[]' });
  assertToolError(arrayManifest, 'invalid_json', 'write array manifest');
  assert.equal(await fs.readFile(path.join(pluginDir, 'plugin.json'), 'utf8'), beforeBad);

  // 语义校验失败：文件会写入，但返回 isError + written:true + validation.ok:false；validate 也能看到原因；listPlugins 跳过。
  const validManifest = JSON.parse(beforeBad);
  const brokenManifest = { ...validManifest, capability: '' };
  const brokenWrite = await tool(env, 'moguya_plugin_write_file', {
    pluginId: 'agent-write',
    path: 'plugin.json',
    content: JSON.stringify(brokenManifest, null, 2),
  });
  const brokenData = assertToolError(brokenWrite, undefined, 'write semantically invalid manifest');
  assert.equal(brokenData.written, true);
  assert.equal(brokenData.validation.ok, false);
  assert.match(brokenData.validation.error || '', /capability/);
  assert.match(textOf(brokenWrite), /校验未通过/);
  assert.equal((await readJsonFile(path.join(pluginDir, 'plugin.json'))).capability, '');

  const validateBroken = await tool(env, 'moguya_plugin_validate', { pluginId: 'agent-write' });
  const validateBrokenData = assertToolError(validateBroken, undefined, 'validate broken manifest');
  assert.equal(validateBrokenData.discovered, false);
  assert.match(validateBrokenData.error || '', /capability/);
  assert.match(textOf(validateBroken), /校验失败/);
  const listBroken = assertOk(await tool(env, 'moguya_list_plugins', {}), 'list during broken');
  assert.ok(!listBroken.plugins.some((item) => item.id === 'agent-write'), '无效插件不应出现在 list_plugins');

  // 修复回来 → 通过。
  const fixed = assertOk(
    await tool(env, 'moguya_plugin_write_file', { pluginId: 'agent-write', path: 'plugin.json', content: beforeBad }),
    'restore manifest',
  );
  assert.equal(fixed.validation.ok, true);
  assert.equal(assertOk(await tool(env, 'moguya_plugin_validate', { pluginId: 'agent-write' }), 'validate restored').ok, true);

  // 路径越界 / 绝对路径 / node_modules / 扩展名白名单：全部拒绝，且不落盘。
  const outsideFile = path.join(env.tmp, 'escaped.json');
  const badPaths = [
    ['../escaped.json', 'invalid_path'],
    ['..\\escaped.json', 'invalid_path'],
    ['workflows/../../escaped.json', 'invalid_path'],
    [outsideFile, 'invalid_path'],
    ['C:\\Windows\\Temp\\moguya-escape.json', 'invalid_path'],
    ['node_modules/evil.json', 'invalid_path'],
    ['workflows/node_modules/evil.json', 'invalid_path'],
    ['workflows/../index.mjs', 'invalid_path'],
    ['foo.exe', 'extension_not_allowed'],
    ['index.ts', 'extension_not_allowed'],
    ['no-extension', 'extension_not_allowed'],
  ];
  for (const [badPath, expectedCode] of badPaths) {
    const res = await tool(env, 'moguya_plugin_write_file', { pluginId: 'agent-write', path: badPath, content: '{}' });
    assertToolError(res, expectedCode, `write bad path ${badPath}`);
  }
  assert.equal(await fs.stat(outsideFile).then(() => true).catch(() => false), false, '不得写到 plugins/<id>/ 之外');
  assert.equal(await fs.stat(path.join(env.tmp, 'node_modules')).then(() => true).catch(() => false), false);

  // 写入不存在的插件 → plugin_not_found。
  const noPlugin = await tool(env, 'moguya_plugin_write_file', { pluginId: 'no-such', path: 'index.mjs', content: 'x' });
  assertToolError(noPlugin, 'plugin_not_found', 'write nonexistent plugin');

  // 内容过大（>5MB）→ 拒绝。
  const tooLarge = await tool(env, 'moguya_plugin_write_file', {
    pluginId: 'agent-write',
    path: 'big.txt',
    content: 'x'.repeat(5 * 1024 * 1024 + 10),
  });
  assertToolError(tooLarge, 'content_too_large', 'write too large');
  assert.equal(await fs.stat(path.join(pluginDir, 'big.txt')).then(() => true).catch(() => false), false);

  // 符号链接/junction 逃逸：在插件目录内建目录联接指向外部 → 写 linkdir/evil.json 必须拒绝。
  const outsideDir = path.join(env.tmp, 'outside-dir');
  await fs.mkdir(outsideDir, { recursive: true });
  let linked = false;
  try {
    await fs.symlink(outsideDir, path.join(pluginDir, 'linkdir'), 'junction');
    linked = true;
  } catch {
    linked = false;
  }
  if (linked) {
    const escape = await tool(env, 'moguya_plugin_write_file', {
      pluginId: 'agent-write',
      path: 'linkdir/evil.json',
      content: '{"evil":true}',
    });
    assertToolError(escape, 'path_escape', 'write via junction escape');
    assert.equal(await fs.stat(path.join(outsideDir, 'evil.json')).then(() => true).catch(() => false), false, '不得通过 junction 写到外部');
  } else {
    t.diagnostic('当前环境无法创建 junction，跳过符号链接逃逸用例（逻辑仍由 realpath 校验覆盖）');
  }

  // 新插件（无 install 计划）与 write 后的 validate 也能通过。
  const scaffolded2 = assertOk(
    await tool(env, 'moguya_plugin_scaffold', { id: 'agent-validate', name: '校验测试', description: '校验与占位符' }),
    'scaffold validate',
  );
  assert.equal(scaffolded2.validation.ok, true);
  const v2dir = path.join(env.pluginsRoot, 'agent-validate');

  // 工作流节点结构无效：JSON 可解析 → 写入，但 validation 失败（isError）。
  const invalidStructure = { '1': { inputs: {} } };
  const structWrite = await tool(env, 'moguya_plugin_write_file', {
    pluginId: 'agent-validate',
    path: 'workflows/agent-validate.api.json',
    content: JSON.stringify(invalidStructure, null, 2),
  });
  const structData = assertToolError(structWrite, undefined, 'write invalid workflow structure');
  assert.equal(structData.written, true);
  assert.equal(structData.validation.ok, false);
  assert.match(structData.validation.error || '', /节点结构无效/);
  const validateStruct = await tool(env, 'moguya_plugin_validate', { pluginId: 'agent-validate' });
  const validateStructData = assertToolError(validateStruct, undefined, 'validate invalid workflow structure');
  assert.equal(validateStructData.discovered, true, '工作流结构问题由 validate 逻辑发现；listPlugins 仍能发现（JSON 可解析）');
  assert.match(validateStructData.error || '', /节点结构无效/);

  // 未知占位符 → 警告，不阻止通过；写回合法工作流。
  const warnWorkflow = {
    '1': { class_type: 'LoadImage', inputs: { image: '{{image_name}}', note: '{{mystery_value}}' } },
    '2': { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'moguya_warn' } },
  };
  const warnWrite = await tool(env, 'moguya_plugin_write_file', {
    pluginId: 'agent-validate',
    path: 'workflows/agent-validate.api.json',
    content: JSON.stringify(warnWorkflow, null, 2),
  });
  const warnData = assertOk(warnWrite, 'write warn workflow');
  assert.equal(warnData.validation.ok, true);
  assert.ok(warnData.validation.warnings.some((w) => w.includes('未知占位符') && w.includes('mystery_value')));
  const warnValidate = assertOk(await tool(env, 'moguya_plugin_validate', { pluginId: 'agent-validate' }), 'validate warn workflow');
  assert.ok(warnValidate.warnings.some((w) => w.includes('未知占位符')));
  assert.match(textOf(await tool(env, 'moguya_plugin_validate', { pluginId: 'agent-validate' })), /警告/);

  // 直接破坏 plugin.json（模拟外部/手动写坏）→ validate 报告 JSON 解析失败。
  await fs.writeFile(path.join(v2dir, 'plugin.json'), '{broken', 'utf8');
  const validateRaw = await tool(env, 'moguya_plugin_validate', { pluginId: 'agent-validate' });
  const rawData = assertToolError(validateRaw, undefined, 'validate raw broken json');
  assert.equal(rawData.discovered, false);
  assert.match(rawData.error || '', /JSON 解析失败/);
  // 缺失插件 / 非法 id。
  assertToolError(await tool(env, 'moguya_plugin_validate', { pluginId: 'missing-plugin' }), 'plugin_not_found', 'validate missing');
  assertToolError(await tool(env, 'moguya_plugin_validate', { pluginId: '..' }), 'invalid_plugin_id', 'validate bad id');
});

// ---------------------------------------------------------------------------
// 4. 导入 / 项目 / 编辑 / 文生图
// ---------------------------------------------------------------------------

test('moguya_import_image / get_project / list_projects：图片导入、追加图层、封面与图片内容块', async (t) => {
  const env = await createEnv(t);

  // 空项目列表。
  const emptyList = assertOk(await tool(env, 'moguya_list_projects', {}), 'empty list');
  assert.equal(emptyList.count, 0);
  assert.deepEqual(emptyList.projects, []);

  // 1) 本地路径导入 PNG → 新项目 + 封面。
  const inputBuffer = await makeImageBuffer({ width: 40, height: 30, color: '#3366aa' });
  const inputPath = path.join(env.tmp, 'import-me.png');
  await fs.writeFile(inputPath, inputBuffer);
  const importRes = await tool(env, 'moguya_import_image', { imagePath: inputPath, projectName: '导入测试' });
  const imported = assertOk(importRes, 'import png');
  assert.equal(imported.mode, 'new-project');
  assert.match(imported.projectId, /^img_/);
  assert.ok(imported.objectId);
  assert.equal(imported.docWidth, 40);
  assert.equal(imported.docHeight, 30);
  assert.equal(imported.image.width, 40);
  assert.equal(imported.image.height, 30);
  assert.equal(imported.image.mimeType, 'image/png');
  assert.equal(imported.coverSaved, true);
  assert.equal(imported.openUrl, `http://127.0.0.1:4173/#/image-editor?project=${imported.projectId}`);
  assert.match(textOf(importRes), /已导入/);
  assert.equal(imageBlocks(importRes).length, 0, 'import 不返回图片内容块');

  const projectDir = path.join(env.dataDir, 'projects', imported.projectId);
  const document = await readJsonFile(path.join(projectDir, 'document.json'));
  assert.equal(document.docWidth, 40);
  assert.equal(document.docHeight, 30);
  assert.equal(document.docBackgroundColor, 'transparent');
  assert.equal(document.objects.length, 1);
  const layer = document.objects[0];
  assert.equal(layer.type, 'image');
  assert.equal(layer.id, imported.objectId);
  assert.equal(layer.x, 0);
  assert.equal(layer.y, 0);
  assert.equal(layer.width, 40);
  assert.equal(layer.height, 30);
  assert.equal(layer.rotation, 0);
  assert.equal(layer.opacity, 1);
  assert.equal(layer.blurRadius, 0);
  assert.equal(layer.stylePreset, 'none');
  assert.equal(layer.naturalW, 40);
  assert.equal(layer.naturalH, 30);
  assert.match(layer.src, /^(data:image\/png;base64,|asset:)/);
  const coverStat = await fs.stat(path.join(projectDir, 'cover.png'));
  assert.ok(coverStat.size > 0);
  const coverMeta = await sharp(await fs.readFile(path.join(projectDir, 'cover.png'))).metadata();
  assert.equal(coverMeta.format, 'png');
  assert.ok(coverMeta.width <= 640 && coverMeta.height <= 640);

  // 项目列表 / 详情。
  const listRes = await tool(env, 'moguya_list_projects', {});
  const list = assertOk(listRes, 'list after import');
  assert.equal(list.count, 1);
  const row = list.projects[0];
  assert.equal(row.id, imported.projectId);
  assert.equal(row.name, '导入测试');
  assert.equal(row.docWidth, 40);
  assert.equal(row.docHeight, 30);
  assert.ok(row.docBytes > 0);
  assert.ok(
    row.coverUrl.startsWith(`http://127.0.0.1:4173/api/image-projects/${imported.projectId}/cover`),
    `coverUrl 应以 Web 绝对地址开头：${row.coverUrl}`,
  );
  assert.ok(row.coverPath && row.coverPath.endsWith('cover.png'));
  assert.equal(row.openUrl, imported.openUrl);
  assert.ok(row.updatedAt);
  assert.match(textOf(listRes), /导入测试/);

  const getRes = await tool(env, 'moguya_get_project', { projectId: imported.projectId });
  const project = assertOk(getRes, 'get project');
  assert.equal(project.projectId, imported.projectId);
  assert.equal(project.name, '导入测试');
  assert.equal(project.docWidth, 40);
  assert.equal(project.docHeight, 30);
  assert.equal(project.docBackgroundColor, 'transparent');
  assert.equal(project.objectCount, 1);
  assert.equal(project.imageCount, 1);
  assert.equal(project.objects.length, 1);
  assert.equal(project.objects[0].id, imported.objectId);
  assert.equal(project.objects[0].type, 'image');
  assert.ok(['data', 'asset'].includes(project.objects[0].srcKind));
  assert.equal('src' in project.objects[0], false, '图层摘要不应包含大图 src');
  assert.equal(project.selectedObjectId, null);
  assert.equal('image' in project, false);
  assert.equal(imageBlocks(getRes).length, 0);
  assert.ok(project.cover && project.cover.url.includes(`/api/image-projects/${imported.projectId}/cover`));
  assert.equal(project.openUrl, imported.openUrl);

  // includeImage:true → 返回最上层（这里唯一）图片。
  const withImage = await tool(env, 'moguya_get_project', { projectId: imported.projectId, includeImage: true });
  const withImageData = assertOk(withImage, 'get project image');
  assert.equal(withImageData.selectedObjectId, imported.objectId);
  assert.equal(withImageData.image.objectId, imported.objectId);
  assert.equal(withImageData.image.width, 40);
  assert.equal(withImageData.image.height, 30);
  assert.equal(withImageData.image.mimeType, 'image/png');
  const blocks = imageBlocks(withImage);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].mimeType, 'image/png');
  assert.ok(!blocks[0].data.startsWith('data:'), 'image block data 不能带 data: 前缀');
  const decoded = Buffer.from(blocks[0].data, 'base64');
  const meta = await sharp(decoded).metadata();
  assert.equal(meta.format, 'png');
  assert.equal(meta.width, 40);
  assert.equal(meta.height, 30);

  // 2) 追加到已有项目：新图层置顶、原点、画布扩展到 max。
  const appendRes = await tool(env, 'moguya_import_image', {
    projectId: imported.projectId,
    imageDataUrl: toDataUrl(await makeImageBuffer({ width: 64, height: 48, color: '#aa3366' }), 'image/png'),
    projectName: '追加后名称',
  });
  const appended = assertOk(appendRes, 'append image');
  assert.equal(appended.mode, 'append');
  assert.equal(appended.projectId, imported.projectId);
  assert.notEqual(appended.objectId, imported.objectId);
  assert.equal(appended.docWidth, 64);
  assert.equal(appended.docHeight, 48);
  assert.equal(appended.image.width, 64);
  assert.equal(appended.coverSaved, true);
  const appendedDoc = await readJsonFile(path.join(projectDir, 'document.json'));
  assert.equal(appendedDoc.objects.length, 2);
  assert.equal(appendedDoc.objects[0].id, imported.objectId, '原有图层保持不变');
  assert.equal(appendedDoc.objects[0].width, 40);
  const newLayer = appendedDoc.objects[1];
  assert.equal(newLayer.id, appended.objectId);
  assert.equal(newLayer.x, 0);
  assert.equal(newLayer.y, 0);
  assert.equal(newLayer.width, 64);
  assert.equal(newLayer.height, 48);
  assert.equal(appendedDoc.docWidth, 64);
  assert.equal(appendedDoc.docHeight, 48);
  const renamedMeta = await readJsonFile(path.join(projectDir, 'meta.json'));
  assert.equal(renamedMeta.name, '追加后名称');

  // get_project 默认取最上层（数组最后）图片；objectId 可指定。
  const top = assertOk(await tool(env, 'moguya_get_project', { projectId: imported.projectId, includeImage: true }), 'topmost image');
  assert.equal(top.selectedObjectId, appended.objectId);
  assert.equal(top.image.width, 64);
  assert.equal(top.image.height, 48);
  assert.ok(imageBlocks(await tool(env, 'moguya_get_project', { projectId: imported.projectId, includeImage: true }))[0].data.length > 0);
  const chosen = assertOk(
    await tool(env, 'moguya_get_project', { projectId: imported.projectId, includeImage: true, objectId: imported.objectId }),
    'chosen image',
  );
  assert.equal(chosen.selectedObjectId, imported.objectId);
  assert.equal(chosen.image.width, 40);
  assert.equal(chosen.objectCount, 2);
  assert.equal(chosen.imageCount, 2);
  assert.equal(imageBlocks(await tool(env, 'moguya_get_project', { projectId: imported.projectId, includeImage: false, objectId: imported.objectId })).length, 0);

  // 3) imageBase64（无 mimeType，由 sharp 识别 WEBP）→ 新项目。
  const webp = await sharp(await makeImageBuffer({ width: 24, height: 18, color: '#22aa66' })).webp().toBuffer();
  const b64Res = await tool(env, 'moguya_import_image', { imageBase64: webp.toString('base64'), projectName: 'WEBP 导入' });
  const b64Imported = assertOk(b64Res, 'import base64 webp');
  assert.equal(b64Imported.mode, 'new-project');
  assert.equal(b64Imported.image.mimeType, 'image/webp');
  assert.equal(b64Imported.image.width, 24);
  assert.equal(b64Imported.image.height, 18);
  const b64Doc = await readJsonFile(path.join(env.dataDir, 'projects', b64Imported.projectId, 'document.json'));
  assert.equal(b64Doc.objects[0].width, 24);
  assert.equal(b64Doc.objects[0].height, 18);

  // 4) imageDataUrl JPEG → 新项目。
  const jpeg = await makeImageBuffer({ width: 32, height: 20, color: '#eeaa22', format: 'jpeg' });
  const jpegRes = await tool(env, 'moguya_import_image', {
    imageDataUrl: toDataUrl(jpeg, 'image/jpeg'),
    projectName: 'JPEG 导入',
  });
  const jpegImported = assertOk(jpegRes, 'import jpeg data url');
  assert.equal(jpegImported.image.mimeType, 'image/jpeg');
  assert.equal(jpegImported.image.width, 32);
  assert.equal(jpegImported.image.height, 20);
  const jpegDoc = await readJsonFile(path.join(env.dataDir, 'projects', jpegImported.projectId, 'document.json'));
  assert.equal(jpegDoc.objects[0].src.slice(0, 23), 'data:image/jpeg;base64,');

  // 5) 错误输入：全部为可读 isError（不是协议错误），不创建项目。
  const beforeCount = (assertOk(await tool(env, 'moguya_list_projects', {}), 'list before errors')).count;
  const cases = [
    [{}, /缺少图片输入/],
    [{ imagePath: 'relative.png' }, /绝对路径/],
    [{ imagePath: path.join(env.tmp, 'does-not-exist.png') }, /不存在|无法访问/],
    [{ imageBase64: '!!!not-base64!!!' }, /base64/],
    [{ imageBase64: '' }, /缺少图片输入/],
    [{ imagePath: inputPath, imageDataUrl: 'data:image/png;base64,AAAA' }, /只能提供一个/],
    [{ imageDataUrl: 'data:image/png;base64,AAAA' }, /无法解码|内容|图片/],
    [{ imagePath: path.join(env.tmp, 'not-image.txt') }, /无法|图片|格式/],
  ];
  await fs.writeFile(path.join(env.tmp, 'not-image.txt'), 'hello world', 'utf8');
  for (const [args, pattern] of cases) {
    const res = await tool(env, 'moguya_import_image', args);
    assert.equal(res.isError, true, `导入 ${JSON.stringify(args).slice(0, 120)} 应失败`);
    assert.match(textOf(res), pattern);
  }
  const tiff = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#334455' } }).tiff().toBuffer();
  const tiffRes = await tool(env, 'moguya_import_image', { imageBase64: tiff.toString('base64'), mimeType: 'image/tiff' });
  assert.equal(tiffRes.isError, true);
  assert.match(textOf(tiffRes), /仅支持 PNG|格式不受支持/);
  assert.equal((assertOk(await tool(env, 'moguya_list_projects', {}), 'list after errors')).count, beforeCount, '失败导入不应创建项目');

  // 6) 不存在的项目 / 不存在的图层 → isError。
  assertToolError(await tool(env, 'moguya_get_project', { projectId: 'img_does_not_exist' }), 'project_not_found', 'get missing project');
  assertToolError(
    await tool(env, 'moguya_get_project', { projectId: imported.projectId, objectId: 'no-such-object' }),
    'object_not_found',
    'get missing object',
  );
  assertToolError(
    await tool(env, 'moguya_import_image', { projectId: 'img_missing', imageBase64: webp.toString('base64') }),
    'project_not_found',
    'import to missing project',
  );
});

test('moguya_edit_image：replace / new-layer / new-project，参数透传、遮罩、失败提示', async (t) => {
  const env = await createEnv(t, {
    withComfy: true,
    comfyOptions: { outputImage: await makeImageBuffer({ width: 64, height: 48, color: '#e04466' }) },
  });
  await installStandardFixtures(env.pluginsRoot);
  await configureComfy(env.gateway, env.comfy);

  const base = await makeProjectImage(env, { width: 64, height: 48, projectName: '编辑测试' });
  const projectId = base.projectId;
  const originalObjectId = base.objectId;
  const projectDir = path.join(env.dataDir, 'projects', projectId);
  const originalDoc = await readJsonFile(path.join(projectDir, 'document.json'));
  const originalSrc = originalDoc.objects[0].src;

  // 1) replace（默认模式）+ prompt/negativePrompt/options 透传 + 参数渲染 + 图片块。
  const replaceRes = await tool(env, 'moguya_edit_image', {
    pluginId: 'test-edit',
    projectId,
    prompt: 'remove the watermark',
    negativePrompt: 'blurry, low quality',
    options: { steps: 8, cfg: 3.5, denoise: 0.7, seed: 42 },
  });
  const replaced = assertOk(replaceRes, 'edit replace');
  assert.equal(replaced.ok, true);
  assert.equal(replaced.mode, 'replace');
  assert.equal(replaced.saved, true);
  assert.equal(replaced.projectId, projectId);
  assert.equal(replaced.objectId, originalObjectId);
  assert.equal(replaced.openUrl, `http://127.0.0.1:4173/#/image-editor?project=${projectId}`);
  assert.equal(replaced.image.mimeType, 'image/png');
  assert.equal(replaced.image.width, 64);
  assert.equal(replaced.image.height, 48);
  assert.ok(replaced.docBytes > 0);
  assert.equal(replaced.coverSaved, true);
  assert.match(textOf(replaceRes), /编辑完成/);
  assert.match(textOf(replaceRes), /replace/);
  const replaceBlocks = imageBlocks(replaceRes);
  assert.equal(replaceBlocks.length, 1);
  assert.equal(replaceBlocks[0].mimeType, 'image/png');
  const resultBuf = Buffer.from(replaceBlocks[0].data, 'base64');
  const resultMeta = await sharp(resultBuf).metadata();
  assert.equal(resultMeta.width, 64);
  assert.equal(resultMeta.height, 48);

  const wf = lastWorkflow(env.comfy);
  assert.equal(wf['2'].inputs.text, 'remove the watermark');
  assert.equal(wf['2'].inputs.negative, 'blurry, low quality');
  assert.equal(wf['4'].inputs.steps, 8);
  assert.equal(wf['4'].inputs.cfg, 3.5);
  assert.equal(wf['4'].inputs.denoise, 0.7);
  assert.equal(wf['4'].inputs.seed, 42);
  assert.match(wf['1'].inputs.image, /^moguya-.+-image\.png$/);
  assert.equal(env.comfy.state.uploads.length, 1, '无遮罩时只上传图片');
  assert.equal(env.comfy.state.promptCalls.length, 1);

  const afterReplace = await readJsonFile(path.join(projectDir, 'document.json'));
  assert.equal(afterReplace.objects.length, 1);
  const replacedLayer = afterReplace.objects[0];
  assert.equal(replacedLayer.id, originalObjectId);
  assert.equal(replacedLayer.x, 0);
  assert.equal(replacedLayer.y, 0);
  assert.equal(replacedLayer.width, 64);
  assert.equal(replacedLayer.height, 48);
  assert.equal('naturalW' in replacedLayer, false, 'replace 后应清除旧 naturalW');
  assert.equal('naturalH' in replacedLayer, false, 'replace 后应清除旧 naturalH');
  assert.notEqual(replacedLayer.src, originalSrc, 'replace 后 src 应为新结果');
  assert.equal(replacedLayer.opacity, 1);
  const replacedSrcBuf = decodeDataUrl(replacedLayer.src).buffer;
  const replacedSrcMeta = await sharp(replacedSrcBuf).metadata();
  assert.equal(replacedSrcMeta.width, 64);
  assert.equal(replacedSrcMeta.height, 48);
  assert.equal(afterReplace.docWidth, 64);
  assert.equal(afterReplace.docHeight, 48);
  assert.equal((await fs.stat(path.join(projectDir, 'cover.png'))).size > 0, true);
  const getAfterReplace = assertOk(await tool(env, 'moguya_get_project', { projectId, includeImage: true }), 'get after replace');
  assert.equal(getAfterReplace.objectId, undefined);
  assert.equal(getAfterReplace.image.objectId, originalObjectId);
  assert.equal(getAfterReplace.imageCount, 1);

  // 2) new-layer：保留原图层，追加结果图层到相同 x/y/w/h。
  const firstLayerSrc = replacedLayer.src;
  const newLayerRes = await tool(env, 'moguya_edit_image', {
    pluginId: 'test-edit',
    projectId,
    mode: 'new-layer',
  });
  const newLayer = assertOk(newLayerRes, 'edit new-layer');
  assert.equal(newLayer.mode, 'new-layer');
  assert.equal(newLayer.projectId, projectId);
  assert.notEqual(newLayer.objectId, originalObjectId);
  assert.equal(newLayer.saved, true);
  assert.equal(newLayer.image.width, 64);
  assert.equal(newLayer.image.height, 48);
  assert.equal(imageBlocks(newLayerRes).length, 1);
  const afterNewLayer = await readJsonFile(path.join(projectDir, 'document.json'));
  assert.equal(afterNewLayer.objects.length, 2);
  assert.equal(afterNewLayer.objects[0].id, originalObjectId);
  assert.equal(afterNewLayer.objects[0].src, firstLayerSrc, '原图层 src 不应被 new-layer 修改');
  const added = afterNewLayer.objects[1];
  assert.equal(added.id, newLayer.objectId);
  assert.equal(added.type, 'image');
  assert.equal(added.x, afterNewLayer.objects[0].x);
  assert.equal(added.y, afterNewLayer.objects[0].y);
  assert.equal(added.width, afterNewLayer.objects[0].width);
  assert.equal(added.height, afterNewLayer.objects[0].height);
  assert.equal(added.naturalW, 64);
  assert.equal(added.naturalH, 48);
  assert.match(added.src, /^(data:image\/png;base64,|asset:)/, '新图层应包含结果图片数据');
  // 默认 prompt 使用插件 defaults.prompt。
  assert.equal(lastWorkflow(env.comfy)['2'].inputs.text, 'default edit prompt');
  const topAfterNewLayer = assertOk(await tool(env, 'moguya_get_project', { projectId, includeImage: true }), 'get after new-layer');
  assert.equal(topAfterNewLayer.objectCount, 2);
  assert.equal(topAfterNewLayer.selectedObjectId, newLayer.objectId);
  assert.equal(topAfterNewLayer.image.objectId, newLayer.objectId);
  const newLayerSrc = added.src;

  // 3) new-project：以项目图层为源保存为新项目，原项目不变。
  const newProjectRes = await tool(env, 'moguya_edit_image', {
    pluginId: 'test-edit',
    projectId,
    prompt: 'make it a painting',
    mode: 'new-project',
    projectName: '绘画风格',
  });
  const newProject = assertOk(newProjectRes, 'edit new-project');
  assert.equal(newProject.mode, 'new-project');
  assert.equal(newProject.saved, true);
  assert.match(newProject.projectId, /^img_/);
  assert.notEqual(newProject.projectId, projectId);
  assert.equal(newProject.sourceProjectId, projectId);
  assert.ok(newProject.objectId);
  assert.notEqual(newProject.objectId, originalObjectId);
  assert.equal(newProject.image.width, 64);
  assert.equal(newProject.image.height, 48);
  assert.equal(newProject.docWidth, 64);
  assert.equal(newProject.docHeight, 48);
  assert.equal(newProject.openUrl, `http://127.0.0.1:4173/#/image-editor?project=${newProject.projectId}`);
  assert.equal(imageBlocks(newProjectRes).length, 1);
  const newProjectDir = path.join(env.dataDir, 'projects', newProject.projectId);
  const newProjectDoc = await readJsonFile(path.join(newProjectDir, 'document.json'));
  assert.equal(newProjectDoc.objects.length, 1);
  assert.equal(newProjectDoc.objects[0].id, newProject.objectId);
  assert.equal(newProjectDoc.objects[0].x, 0);
  assert.equal(newProjectDoc.objects[0].width, 64);
  assert.equal(newProjectDoc.objects[0].height, 48);
  assert.equal((await fs.stat(path.join(newProjectDir, 'cover.png'))).size > 0, true);
  const originalAfterNewProject = await readJsonFile(path.join(projectDir, 'document.json'));
  assert.equal(originalAfterNewProject.objects.length, 2, '原项目应保持不变');
  assert.equal(originalAfterNewProject.objects[1].src, newLayerSrc);
  const list = assertOk(await tool(env, 'moguya_list_projects', {}), 'list after edits');
  assert.equal(list.count, 2);
  assert.ok(list.projects.some((item) => item.id === newProject.projectId && item.name === '绘画风格'));
  assert.match(textOf(newProjectRes), /新项目/);

  // 4) 独立图片输入：默认保存为新项目；saveProject:false 只返回结果；includeImage:false 不返回图片块。
  const standaloneFile = path.join(env.tmp, 'standalone.png');
  await fs.writeFile(standaloneFile, await makeImageBuffer({ width: 64, height: 48, color: '#2266aa' }));
  const promptCallsBefore = env.comfy.state.promptCalls.length;
  const standaloneRes = await tool(env, 'moguya_edit_image', {
    pluginId: 'test-edit',
    imagePath: standaloneFile,
    prompt: 'restore old photo',
    projectName: '独立图片编辑',
  });
  const standalone = assertOk(standaloneRes, 'edit standalone save');
  assert.equal(standalone.mode, 'new-project');
  assert.equal(standalone.saved, true);
  assert.match(standalone.projectId, /^img_/);
  assert.ok(standalone.objectId);
  assert.equal(standalone.docWidth, 64);
  assert.equal(standalone.image.width, 64);
  assert.equal(standalone.image.height, 48);
  assert.equal(standalone.sourceProjectId, undefined);
  assert.equal(imageBlocks(standaloneRes).length, 1);
  assert.match(textOf(standaloneRes), /已保存为新项目/);
  assert.equal(env.comfy.state.promptCalls.length, promptCallsBefore + 1);
  assert.equal(lastWorkflow(env.comfy)['2'].inputs.text, 'restore old photo');

  // saveProject:false + preserveSize:false：mock 输出为 64x48，而输入图是 32x24 → 结果不被缩回 32x24。
  const smallFile = path.join(env.tmp, 'small.png');
  await fs.writeFile(smallFile, await makeImageBuffer({ width: 32, height: 24, color: '#22aa66' }));
  const beforeUnsaved = assertOk(await tool(env, 'moguya_list_projects', {}), 'list before unsaved').count;
  const unsavedRes = await tool(env, 'moguya_edit_image', {
    pluginId: 'test-edit',
    imagePath: smallFile,
    prompt: 'upscale style',
    saveProject: false,
    options: { preserveSize: false },
  });
  const unsaved = assertOk(unsavedRes, 'edit standalone unsaved');
  assert.equal(unsaved.mode, 'standalone');
  assert.equal(unsaved.saved, false);
  assert.equal(unsaved.projectId, undefined);
  assert.equal(unsaved.objectId, undefined);
  assert.equal(unsaved.openUrl, undefined);
  assert.equal(unsaved.image.width, 64, 'preserveSize:false 应保留 mock 输出尺寸 64');
  assert.equal(unsaved.image.height, 48);
  assert.equal(imageBlocks(unsavedRes).length, 1);
  assert.equal((await sharp(Buffer.from(imageBlocks(unsavedRes)[0].data, 'base64')).metadata()).width, 64);
  const afterUnsaved = assertOk(await tool(env, 'moguya_list_projects', {}), 'list after unsaved');
  assert.equal(afterUnsaved.count, beforeUnsaved, 'saveProject:false 不应创建项目');
  assert.match(textOf(unsavedRes), /未保存/);

  // includeImage:false → 无 image 内容块；saveProject:false 避免落盘。
  const noImageRes = await tool(env, 'moguya_edit_image', {
    pluginId: 'test-edit',
    imagePath: smallFile,
    saveProject: false,
    includeImage: false,
  });
  const noImage = assertOk(noImageRes, 'edit includeImage false');
  assert.equal(imageBlocks(noImageRes).length, 0);
  assert.equal(noImage.image.width, 32, '默认 preserveSize=true → 结果缩回输入图尺寸 32×24');
  assert.equal(noImage.image.height, 24);
  assert.equal(noImage.saved, false);

  // 5) 遮罩：maskPath → 上传 image + mask；maskDataUrl 也可用。
  const maskFile = path.join(env.tmp, 'mask.png');
  await fs.writeFile(maskFile, await makeMaskBuffer({ width: 64, height: 48 }));
  const uploadsBefore = env.comfy.state.uploads.length;
  const maskedRes = await tool(env, 'moguya_edit_image', {
    pluginId: 'test-mask-edit',
    imagePath: standaloneFile,
    maskPath: maskFile,
    prompt: 'remove the object',
    saveProject: false,
  });
  const masked = assertOk(maskedRes, 'edit with maskPath');
  assert.equal(masked.mode, 'standalone');
  assert.equal(masked.saved, false);
  assert.equal(env.comfy.state.uploads.length, uploadsBefore + 2, '应上传原图 + 遮罩');
  const newUploads = env.comfy.state.uploads.slice(uploadsBefore);
  assert.ok(newUploads.some((u) => /-image\.png$/.test(u.filename || '')));
  assert.ok(newUploads.some((u) => /-mask\.png$/.test(u.filename || '')));
  const maskWf = lastWorkflow(env.comfy);
  assert.match(maskWf['2'].inputs.image, /^moguya-.+-mask\.png$/);
  assert.match(maskWf['1'].inputs.image, /^moguya-.+-image\.png$/);

  const maskDataUrlRes = await tool(env, 'moguya_edit_image', {
    pluginId: 'test-mask-edit',
    imageDataUrl: toDataUrl(await makeImageBuffer({ width: 64, height: 48, color: '#2277aa' }), 'image/png'),
    maskDataUrl: toDataUrl(await makeMaskBuffer({ width: 64, height: 48 }), 'image/png'),
    prompt: 'via data url',
    saveProject: false,
  });
  const maskDataUrlEdit = assertOk(maskDataUrlRes, 'edit with maskDataUrl');
  assert.equal(maskDataUrlEdit.mode, 'standalone');
  assert.match(lastWorkflow(env.comfy)['2'].inputs.image, /-mask\.png$/);

  // 需要遮罩的插件未给遮罩 → 可读错误 + 遮罩提示。
  const missingMask = await tool(env, 'moguya_edit_image', {
    pluginId: 'test-mask-edit',
    imagePath: standaloneFile,
    prompt: 'no mask given',
    saveProject: false,
  });
  assert.equal(missingMask.isError, true);
  assert.equal(missingMask.structuredContent.code, 'plugin_run_failed');
  assert.match(textOf(missingMask), /遮罩|涂抹|mask/i);
  assert.ok(Array.isArray(missingMask.structuredContent.hints) && missingMask.structuredContent.hints.some((hint) => /遮罩|mask|涂抹/i.test(hint)));

  // 6) 错误：插件不存在 / 缺少目标 / 同时给 projectId 与 imagePath / 项目不存在 / 未安装插件。
  const noPlugin = await tool(env, 'moguya_edit_image', { pluginId: 'no-such-plugin', imagePath: standaloneFile });
  assertToolError(noPlugin, 'plugin_not_found', 'edit missing plugin');
  assert.match(textOf(noPlugin), /不存在|list_plugins/);

  assertToolError(await tool(env, 'moguya_edit_image', { pluginId: 'test-edit' }), 'missing_image', 'edit no target');
  assertToolError(
    await tool(env, 'moguya_edit_image', { pluginId: 'test-edit', projectId, imagePath: standaloneFile }),
    'invalid_params',
    'edit both sources',
  );
  assertToolError(
    await tool(env, 'moguya_edit_image', { pluginId: 'test-edit', projectId: 'img_missing' }),
    'project_not_found',
    'edit missing project',
  );
  assertToolError(
    await tool(env, 'moguya_edit_image', { pluginId: 'test-edit', projectId, objectId: 'no-such-object' }),
    'object_not_found',
    'edit missing object',
  );
  assertToolError(
    await tool(env, 'moguya_edit_image', { pluginId: 'test-edit', imagePath: path.join(env.tmp, 'nope.png'), saveProject: false }),
    'invalid_image',
    'edit missing image file',
  );

  // 有 install.workflow 但未安装的插件：运行失败并给出安装/硬件提示，不写项目。
  await writePlugin(env.pluginsRoot, {
    id: 'test-needs-install',
    indexSource: EDIT_INDEX,
    workflow: EDIT_WORKFLOW,
    workflowRel: 'workflows/test-needs-install.api.json',
    manifest: {
      name: '未安装插件',
      capability: 'image_edit',
      defaults: { prompt: 'needs install' },
      install: {
        kind: 'local-comfyui',
        models: [],
        workflow: {
          id: 'wf',
          name: 'wf',
          source: 'workflows/test-needs-install.api.json',
          target: 'user/default/workflows/moguya/test-needs-install.api.json',
        },
      },
    },
  });
  const notInstalled = await tool(env, 'moguya_edit_image', {
    pluginId: 'test-needs-install',
    imagePath: standaloneFile,
    prompt: 'should fail',
    saveProject: false,
  });
  const notInstalledData = assertToolError(notInstalled, 'plugin_run_failed', 'edit not installed plugin');
  assert.match(textOf(notInstalled), /安装|ComfyUI/);
  assert.ok(notInstalledData.hints.some((hint) => /安装/.test(hint)), '应提示如何检查/安装插件');
  assert.ok(notInstalledData.hints.some((hint) => /moguya_plugin_install_status|moguya_install_plugin/.test(hint)));
  assert.ok(!notInstalledData.projectId, '失败时不应创建项目');
});

test('moguya_create_image：默认 T2I 插件、尺寸映射、结果保存为项目并返回 image 块；失败可读', async (t) => {
  const env = await createEnv(t, {
    withComfy: true,
    comfyOptions: { outputImage: await makeImageBuffer({ width: 128, height: 96, color: '#22aa66' }) },
  });
  await installStandardFixtures(env.pluginsRoot);
  // 额外启用一个可用的自定义文生图插件（验证 pluginId 参数）。
  await writePlugin(env.pluginsRoot, {
    id: 'test-draw',
    indexSource: T2I_INDEX,
    workflow: T2I_WORKFLOW,
    workflowRel: 'workflows/test-draw.api.json',
    manifest: { name: '测试自定文生图', order: 61, capability: 'draw', capabilityLabel: '文生图', defaults: { prompt: 'custom draw', preserveSize: false, steps: 4, cfg: 1, denoise: 1 } },
  });
  await configureComfy(env.gateway, env.comfy);

  // 1) 默认插件 + 16:9 1K + 显式项目名。
  const res = await tool(env, 'moguya_create_image', {
    prompt: 'a serene mountain lake at sunrise',
    aspectRatio: '16:9',
    resolution: '1K',
    projectName: '雪山日出',
    seed: 1234,
  });
  const created = assertOk(res, 'create image');
  assert.equal(created.mode, 'new-project');
  assert.equal(created.pluginId, T2I_PLUGIN_ID);
  assert.equal(created.prompt, 'a serene mountain lake at sunrise');
  assert.deepEqual(created.request, { width: 1024, height: 576 });
  assert.equal(created.image.width, 128);
  assert.equal(created.image.height, 96);
  assert.equal(created.image.mimeType, 'image/png');
  assert.match(created.projectId, /^img_/);
  assert.ok(created.objectId);
  assert.equal(created.docWidth, 128);
  assert.equal(created.docHeight, 96);
  assert.equal(created.coverSaved, true);
  assert.equal(created.openUrl, `http://127.0.0.1:4173/#/image-editor?project=${created.projectId}`);
  assert.equal(created.provider.kind, 'comfyui');
  assert.equal(created.provider.id, 'local');
  assert.match(textOf(res), /文生图完成/);
  assert.match(textOf(res), /128×96/);
  const blocks = imageBlocks(res);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].mimeType, 'image/png');
  const decodedMeta = await sharp(Buffer.from(blocks[0].data, 'base64')).metadata();
  assert.equal(decodedMeta.width, 128);
  assert.equal(decodedMeta.height, 96);

  const wf1 = lastWorkflow(env.comfy);
  assert.equal(wf1['1'].inputs.text, 'a serene mountain lake at sunrise');
  assert.equal(wf1['2'].inputs.width, 1024);
  assert.equal(wf1['2'].inputs.height, 576);
  assert.equal(wf1['3'].inputs.seed, 1234);
  // 文生图工作流不引用 image_name：provider 仍会按通用约定上传 1×1 透明占位图（不参与生成）。
  assert.equal(env.comfy.state.uploads.length, 1, 'T2I 只上传 1×1 占位图（通用 provider 输入约定）');
  const placeholderMeta = await sharp(env.comfy.state.uploads[0].buffer).metadata();
  assert.equal(placeholderMeta.width, 1);
  assert.equal(placeholderMeta.height, 1);

  const createdDoc = await readJsonFile(path.join(env.dataDir, 'projects', created.projectId, 'document.json'));
  assert.equal(createdDoc.objects.length, 1);
  assert.equal(createdDoc.objects[0].id, created.objectId);
  assert.equal(createdDoc.objects[0].x, 0);
  assert.equal(createdDoc.objects[0].y, 0);
  assert.equal(createdDoc.objects[0].width, 128);
  assert.equal(createdDoc.objects[0].height, 96);
  const createdMeta = await readJsonFile(path.join(env.dataDir, 'projects', created.projectId, 'meta.json'));
  assert.equal(createdMeta.name, '雪山日出');
  assert.equal((await fs.stat(path.join(env.dataDir, 'projects', created.projectId, 'cover.png'))).size > 0, true);

  // 2) 显式 width/height（对齐 32）+ 自定义 pluginId。
  const explicitRes = await tool(env, 'moguya_create_image', {
    prompt: 'wide landscape',
    pluginId: 'test-draw',
    width: 640,
    height: 480,
    projectName: '显式尺寸',
  });
  const explicit = assertOk(explicitRes, 'create explicit size');
  assert.equal(explicit.pluginId, 'test-draw');
  assert.deepEqual(explicit.request, { width: 640, height: 480 });
  const wf2 = lastWorkflow(env.comfy);
  assert.equal(wf2['2'].inputs.width, 640);
  assert.equal(wf2['2'].inputs.height, 480);
  assert.equal(wf2['1'].inputs.text, 'wide landscape');
  assert.ok(explicit.projectId !== created.projectId);

  // 3) 3K 9:16 → 1728×3072（不实际生成大图，仅断言请求尺寸；mock 输出仍 128x96）。
  const tallRes = await tool(env, 'moguya_create_image', { prompt: 'tall poster', resolution: '3K', aspectRatio: '9:16' });
  const tall = assertOk(tallRes, 'create tall');
  assert.deepEqual(tall.request, { width: 1728, height: 3072 });
  const wf3 = lastWorkflow(env.comfy);
  assert.equal(wf3['2'].inputs.width, 1728);
  assert.equal(wf3['2'].inputs.height, 3072);
  assert.equal(tall.docWidth, 128, '保存的项目尺寸跟随结果图尺寸（mock 输出）');

  // 4) 失败：插件不存在 / 未安装（install.workflow 未复制）/ 未配置本地 ComfyUI。
  const missingPlugin = await tool(env, 'moguya_create_image', { prompt: 'x', pluginId: 'no-such-t2i' });
  const missingData = assertToolError(missingPlugin, 'plugin_not_found', 'create missing plugin');
  assert.match(textOf(missingPlugin), /不存在|list_plugins/);

  await writePlugin(env.pluginsRoot, {
    id: 'test-draw-needs-install',
    indexSource: T2I_INDEX,
    workflow: T2I_WORKFLOW,
    workflowRel: 'workflows/test-draw-needs-install.api.json',
    manifest: {
      name: '未安装文生图',
      capability: 'draw',
      defaults: { prompt: 'x', preserveSize: false },
      install: {
        kind: 'local-comfyui',
        models: [],
        workflow: {
          id: 'wf',
          name: 'wf',
          source: 'workflows/test-draw-needs-install.api.json',
          target: 'user/default/workflows/moguya/test-draw-needs-install.api.json',
        },
      },
    },
  });
  const notInstalledRes = await tool(env, 'moguya_create_image', { prompt: 'x', pluginId: 'test-draw-needs-install' });
  const notInstalledData = assertToolError(notInstalledRes, 'plugin_run_failed', 'create not installed');
  assert.ok(notInstalledData.hints.some((hint) => /安装/.test(hint)));
  assert.match(textOf(notInstalledRes), /建议/);

  // 未配置本地 ComfyUI（清空 settings）→ provider 解析失败，可读错误。
  await env.gateway.runtime.saveSettings({ models: [], comfyuiConfigs: [], pluginSettings: {}, localComfyui: { enabled: false, baseUrl: '', installDir: '' } });
  const noProvider = await tool(env, 'moguya_create_image', { prompt: 'x' });
  const noProviderData = assertToolError(noProvider, 'provider_not_configured', 'create no provider');
  assert.match(textOf(noProvider), /本地 ComfyUI/);
  assert.match(noProviderData.code, /provider_not_configured/);
});

// ---------------------------------------------------------------------------
// 5. Web UI 生命周期
// ---------------------------------------------------------------------------

test('moguya_start_web / moguya_open_app：按需启动 Web（临时端口）、复用、深链与注入的浏览器打开', async (t) => {
  const openedUrls = [];
  const env = await createEnv(t, {
    openBrowser: async (url) => {
      openedUrls.push(url);
      return { ok: true };
    },
  });
  t.after(() => {
    if (process.env.MOGUYA_HARDWARE_DISABLE === '1') delete process.env.MOGUYA_HARDWARE_DISABLE;
  });
  // 让新启动的 Web 进程内 /api/health 的显卡探测走禁用路径，避免测试触发真实 nvidia-smi。
  process.env.MOGUYA_HARDWARE_DISABLE = '1';

  // 先导入一个项目用于深链。
  const buffer = await makeImageBuffer({ width: 32, height: 24, color: '#4488cc' });
  const filePath = path.join(env.tmp, 'web-project.png');
  await fs.writeFile(filePath, buffer);
  const imported = assertOk(await tool(env, 'moguya_import_image', { imagePath: filePath, projectName: 'Web 测试' }), 'import for web');

  // 启动：port=0 → 临时端口，避免固定端口冲突。
  const startRes = await tool(env, 'moguya_start_web', { port: 0 });
  const started = assertOk(startRes, 'start web');
  assert.equal(started.ok, true);
  assert.equal(started.started, true);
  assert.equal(started.webRunning, true);
  assert.ok(started.port > 0);
  assert.equal(started.url, `http://127.0.0.1:${started.port}`);
  assert.match(textOf(startRes), /已启动/);

  // 与 gateway 启动的真实 Web /api/health 同源、同 dataDir。
  const health = await fetchJson(started.url, '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(path.resolve(health.json.dataDir), path.resolve(env.dataDir));

  // 再次调用：复用已启动实例（不重启、端口不变）。
  const again = assertOk(await tool(env, 'moguya_start_web', {}), 'start web again');
  assert.equal(again.started, false);
  assert.equal(again.alreadyRunning, true);
  assert.equal(again.url, started.url);
  assert.equal(again.port, started.port);
  assert.match(textOf(await tool(env, 'moguya_start_web', {})), /已在运行|复用/);

  // status 现在应体现 webRunning。
  const status = assertOk(await tool(env, 'moguya_status', {}), 'status web running');
  assert.equal(status.webRunning, true);
  assert.equal(status.webUrl, started.url);

  // open_app：open=false 只返回 URL，不调用浏览器；open=true 调用注入的 opener（不会真的开浏览器）。
  const openRes = await tool(env, 'moguya_open_app', { projectId: imported.projectId });
  const opened = assertOk(openRes, 'open app link');
  assert.equal(opened.opened, false);
  assert.equal(opened.url, `${started.url}/#/image-editor?project=${imported.projectId}`);
  assert.equal(opened.projectId, imported.projectId);
  assert.equal(opened.webStarted, false);
  assert.equal(openedUrls.length, 0);
  assert.match(textOf(openRes), /打开链接/);

  const openTrueRes = await tool(env, 'moguya_open_app', { projectId: imported.projectId, open: true });
  const openTrue = assertOk(openTrueRes, 'open app browser');
  assert.equal(openTrue.opened, true);
  assert.equal(openedUrls.length, 1);
  assert.equal(openedUrls[0], `${started.url}/#/image-editor?project=${imported.projectId}`);

  const rootOpen = assertOk(await tool(env, 'moguya_open_app', {}), 'open app root');
  assert.equal(rootOpen.url, `${started.url}/`);
  assert.equal(rootOpen.projectId, undefined);
  assert.equal(openedUrls.length, 1, 'open 缺省 false 不应打开浏览器');

  // 不存在的项目 → 可读错误。
  assertToolError(await tool(env, 'moguya_open_app', { projectId: 'img_missing' }), 'project_not_found', 'open missing project');

  // 关闭 gateway → 本次启动的 Web 一并关闭（外部/复用实例不受影响）。
  await env.gateway.close();
  let reachable = true;
  try {
    await fetchJson(started.url, '/api/health');
  } catch {
    reachable = false;
  }
  assert.equal(reachable, false, 'gateway.close() 后应关闭本次启动的 Web');
});

// ---------------------------------------------------------------------------
// 6. HTTP 传输（Streamable HTTP / 发现 / 健康 / 405 / 批量 / 401）
// ---------------------------------------------------------------------------

test('HTTP /mcp：initialize、通知 202、批量、id 0、tools/call、405/204、健康检查与发现清单', async (t) => {
  const env = await createEnv(t);
  await installStandardFixtures(env.pluginsRoot);
  const httpServer = createAgentHttpServer({
    gateway: env.gateway,
    core: env.core,
    port: 0,
    webUrl: 'http://127.0.0.1:4173',
    log: quietLog,
  });
  await httpServer.listen();
  t.after(async () => {
    try {
      await httpServer.close();
    } catch {
      /* ignore */
    }
  });
  const base = httpServer.url.replace(/\/+$/, '');
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(httpServer.mcpUrl, `${base}/mcp`);
  assert.equal(httpServer.sseUrl, `${base}/sse`);

  // initialize
  const init = await fetchJson(base, '/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'http-test', version: '1' } } },
  });
  assert.equal(init.status, 200);
  assert.match(init.headers.get('content-type') || '', /^application\/json/);
  assert.equal(init.json.jsonrpc, '2.0');
  assert.equal(init.json.id, 1);
  assert.equal(init.json.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.json.result.serverInfo, { name: 'moguya', version: APP_VERSION });
  assert.equal(init.json.result.capabilities.tools.listChanged, false);

  // 新版本请求 → 回退 2025-06-18。
  const newer = await fetchJson(base, '/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 'init-newer', method: 'initialize', params: { protocolVersion: '2026-07-28' } },
  });
  assert.equal(newer.json.result.protocolVersion, '2025-06-18');

  // notifications/initialized → 202 且无 body。
  const notified = await fetchJson(base, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
  assert.equal(notified.status, 202);
  assert.equal(notified.text, '');
  assert.equal(notified.buffer.length, 0);

  // ping id 0。
  const ping = await fetchJson(base, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 0, method: 'ping' } });
  assert.equal(ping.status, 200);
  assert.equal(ping.json.id, 0);
  assert.deepEqual(ping.json.result, {});

  // tools/list。
  const listed = await fetchJson(base, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 2, method: 'tools/list' } });
  assert.deepEqual(listed.json.result.tools.map((item) => item.name), EXPECTED_TOOL_NAMES);

  // 批量（含通知）：响应为数组，按顺序、通知不产生响应。
  const batch = await fetchJson(base, '/mcp', {
    method: 'POST',
    body: [
      { jsonrpc: '2.0', id: 'b1', method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ],
  });
  assert.equal(batch.status, 200);
  assert.ok(Array.isArray(batch.json));
  assert.deepEqual(batch.json.map((item) => item.id), ['b1', 2]);
  assert.equal(batch.json[1].result.tools.length, 16);

  // tools/call → MCP result（text + structuredContent）。
  const statusCall = await fetchJson(base, '/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'moguya_status', arguments: {} } },
  });
  assert.equal(statusCall.status, 200);
  assert.equal(statusCall.json.result.isError, undefined);
  assert.equal(statusCall.json.result.structuredContent.appVersion, APP_VERSION);
  assert.equal(statusCall.json.result.structuredContent.dataDir, env.dataDir);
  assert.equal(statusCall.json.result.structuredContent.counts.plugins, 3);
  assert.equal(statusCall.json.result.content[0].type, 'text');

  // 预期业务失败 → 200 + isError:true（不是 JSON-RPC error）。
  const failCall = await fetchJson(base, '/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'moguya_get_project', arguments: { projectId: 'img_nope' } } },
  });
  assert.equal(failCall.status, 200);
  assert.equal(failCall.json.result.isError, true);
  assert.equal(failCall.json.result.structuredContent.code, 'project_not_found');
  assert.match(failCall.json.result.content[0].text, /项目/);

  // 协议错误：未知工具 -32602、未知方法 -32601、无效请求 -32600。
  const unknownTool = await fetchJson(base, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope', arguments: {} } } });
  assert.equal(unknownTool.status, 200);
  assert.equal(unknownTool.json.error.code, -32602);
  const unknownMethod = await fetchJson(base, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 6, method: 'unknown/method' } });
  assert.equal(unknownMethod.json.error.code, -32601);
  const invalidRequest = await fetchJson(base, '/mcp', { method: 'POST', body: '{"jsonrpc":"1.0","id":7,"method":"ping"}' });
  assert.equal(invalidRequest.json.error.code, -32600);

  // 解析错误：-32700（HTTP 400）。
  const parseError = await fetchJson(base, '/mcp', { method: 'POST', body: '{"jsonrpc": "2.0", ' });
  assert.equal(parseError.status, 400);
  assert.equal(parseError.json.error.code, -32700);
  assert.equal(parseError.json.id, null);
  const emptyBody = await fetchJson(base, '/mcp', { method: 'POST', body: '' });
  assert.equal(emptyBody.status, 400);
  assert.equal(emptyBody.json.error.code, -32700);

  // GET /mcp → 405 JSON；DELETE /mcp → 204；PUT → 405；未知路由 → 404。
  const getMcp = await fetchJson(base, '/mcp');
  assert.equal(getMcp.status, 405);
  assert.match(getMcp.headers.get('content-type') || '', /application\/json/);
  assert.equal(getMcp.json.error.code, -32000);
  assert.match(getMcp.headers.get('allow') || '', /POST/);
  const del = await fetchJson(base, '/mcp', { method: 'DELETE' });
  assert.equal(del.status, 204);
  assert.equal(del.buffer.length, 0);
  const putMcp = await fetchJson(base, '/mcp', { method: 'PUT', body: {} });
  assert.equal(putMcp.status, 405);
  const notFound = await fetchJson(base, '/no-such-route');
  assert.equal(notFound.status, 404);

  // CORS 预检（本地 Origin）→ 204 + 允许头；非本地 Origin 不加 CORS 头。
  const preflight = await fetchJson(base, '/mcp', {
    method: 'OPTIONS',
    headers: { origin: 'http://127.0.0.1:53078', 'access-control-request-method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://127.0.0.1:53078');
  assert.match(preflight.headers.get('access-control-allow-methods') || '', /POST/);
  const evilPreflight = await fetchJson(base, '/mcp', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } });
  assert.equal(evilPreflight.status, 204);
  assert.equal(evilPreflight.headers.get('access-control-allow-origin'), null);

  // GET /health。
  const health = await fetchJson(base, '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.name, 'moguya-agent');
  assert.equal(health.json.version, APP_VERSION);
  assert.equal(health.json.mcpUrl, `${base}/mcp`);
  assert.equal(health.json.sseUrl, `${base}/sse`);
  assert.equal(health.json.webUrl, 'http://127.0.0.1:4173');
  assert.equal(health.json.tokenRequired, false);
  assert.equal(health.json.tools, 16);
  assert.equal(health.json.counts.plugins, 3);
  assert.match(health.json.hardware.summary, /Mock RTX 5060/);
  assert.equal(health.json.hardware.vramGb, 8);

  // 发现清单（无需 MCP initialize）。
  const discovery = await fetchJson(base, '/.well-known/moguya-agent.json');
  assert.equal(discovery.status, 200);
  const manifest = discovery.json;
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.id, 'moguya');
  assert.equal(manifest.version, APP_VERSION);
  assert.deepEqual(manifest.tools.map((item) => item.name), EXPECTED_TOOL_NAMES);
  assert.equal(manifest.mcp.url, `${base}/mcp`);
  assert.equal(manifest.mcp.sseUrl, `${base}/sse`);
  assert.equal(manifest.mcp.healthUrl, `${base}/health`);
  assert.equal(manifest.mcp.discoveryUrl, `${base}/.well-known/moguya-agent.json`);
  assert.equal(manifest.mcp.serverName, 'moguya');
  assert.equal(manifest.mcp.transport, 'streamable-http');
  assert.deepEqual(manifest.mcp.stdio.args, ['scripts/moguya-mcp-stdio.mjs']);
  assert.equal(manifest.mcp.stdio.cwd, path.resolve(REPO_ROOT));
  assert.ok(manifest.docs.agentGuide);
  assert.ok(manifest.capabilities.length >= 4);
  const covered = new Set(manifest.capabilities.flatMap((group) => group.tools));
  for (const name of EXPECTED_TOOL_NAMES) assert.ok(covered.has(name), `capabilities 应覆盖 ${name}`);

  // 首页 / 文本 HTML。
  const home = await fetchJson(base, '/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type') || '', /text\/html/);
  assert.ok(home.text.includes(`${base}/mcp`));
  assert.ok(home.text.includes('moguya_edit_image'));

  // 非回环 host 默认拒绝。
  assert.throws(() => createAgentHttpServer({ host: '0.0.0.0', port: 0, log: quietLog }), /非回环|ALLOW_REMOTE/);
  assert.equal(isAgentHttpPath('/mcp'), true);
  assert.equal(isAgentHttpPath('/messages'), true);
  assert.equal(isAgentHttpPath('/api/health'), false);
  assert.equal(isAgentHttpPath('/mcp/foo'), false);
});

test('HTTP token 鉴权：设置 MOGUYA_AGENT_TOKEN 后所有路由需 Authorization: Bearer；401 不泄漏 token', async (t) => {
  const env = await createEnv(t);
  const token = 'moguya-test-token-9f3c';
  const httpServer = createAgentHttpServer({
    gateway: env.gateway,
    core: env.core,
    port: 0,
    token,
    log: quietLog,
  });
  await httpServer.listen();
  t.after(async () => {
    try {
      await httpServer.close();
    } catch {
      /* ignore */
    }
  });
  const base = httpServer.url.replace(/\/+$/, '');
  const auth = { authorization: `Bearer ${token}` };

  for (const pathname of ['/health', '/.well-known/moguya-agent.json', '/', '/mcp']) {
    const res = await fetchJson(base, pathname);
    assert.equal(res.status, 401, `未带 token 访问 ${pathname} 应 401`);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error, 'unauthorized');
    assert.match(res.headers.get('www-authenticate') || '', /^Bearer/);
    assert.ok(!res.text.includes(token), '401 响应不得包含 token');
  }
  const wrong = await fetchJson(base, '/health', { headers: { authorization: 'Bearer wrong-token' } });
  assert.equal(wrong.status, 401);
  const wrongScheme = await fetchJson(base, '/health', { headers: { authorization: `Basic ${token}` } });
  assert.equal(wrongScheme.status, 401);

  const health = await fetchJson(base, '/health', { headers: auth });
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.tokenRequired, true);
  const discovery = await fetchJson(base, '/.well-known/moguya-agent.json', { headers: auth });
  assert.equal(discovery.status, 200);
  assert.equal(discovery.json.id, 'moguya');
  const home = await fetchJson(base, '/', { headers: auth });
  assert.equal(home.status, 200);
  assert.ok(!home.text.includes(token), '首页不应输出实际 token');
  assert.ok(home.text.includes('MOGUYA_AGENT_TOKEN'));

  // 带 token 的 tools/call 正常；POST 无 token → 401。
  const call = await fetchJson(base, '/mcp', {
    method: 'POST',
    headers: auth,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'moguya_status', arguments: {} } },
  });
  assert.equal(call.status, 200);
  assert.equal(call.json.result.structuredContent.appVersion, APP_VERSION);
  const noAuthCall = await fetchJson(base, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(noAuthCall.status, 401);
  // 预检不要求 token。
  const preflight = await fetchJson(base, '/mcp', { method: 'OPTIONS', headers: { origin: 'http://127.0.0.1:53078' } });
  assert.equal(preflight.status, 204);
});

test('createMcpHttpHandler 可挂载到已有 HTTP 站点（只接管 agent 路径，可关闭首页）', async (t) => {
  const env = await createEnv(t);
  await installStandardFixtures(env.pluginsRoot);
  const handler = createMcpHttpHandler({
    gateway: env.gateway,
    core: env.core,
    mcpUrl: 'http://127.0.0.1:4173/mcp',
    sseUrl: 'http://127.0.0.1:4173/sse',
    webUrl: 'http://127.0.0.1:4173',
    log: quietLog,
    serveIndex: false,
  });
  assert.equal(typeof handler, 'function');
  assert.equal(handler.gateway, env.gateway);
  assert.equal(handler.ownedGateway, false);

  const site = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (isAgentHttpPath(pathname)) {
      void handler(req, res);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('existing-site');
  });
  await new Promise((resolve, reject) => {
    site.once('error', reject);
    site.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    try {
      await handler.close();
    } catch {
      /* ignore */
    }
    try {
      site.closeAllConnections?.();
      await new Promise((resolve) => site.close(resolve));
    } catch {
      /* ignore */
    }
  });
  const { port } = site.address();
  const base = `http://127.0.0.1:${port}`;

  // 已有站点的其它路由仍归站点；agent 路径由 handler 处理。
  const other = await fetchJson(base, '/api/health');
  assert.equal(other.status, 200);
  assert.equal(other.text, 'existing-site');
  const health = await fetchJson(base, '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.mcpUrl, 'http://127.0.0.1:4173/mcp');
  assert.equal(health.json.webUrl, 'http://127.0.0.1:4173');
  const discovery = await fetchJson(base, '/.well-known/moguya-agent.json');
  assert.equal(discovery.json.mcp.url, 'http://127.0.0.1:4173/mcp');
  assert.equal(discovery.json.mcp.sseUrl, 'http://127.0.0.1:4173/sse');
  const init = await fetchJson(base, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } } });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, '2025-06-18');
  // serveIndex:false → 直接把 handler 当全站入口时，'/' 返回 404 JSON（不抢占已有站点首页）。
  const handlerOnly = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise((resolve, reject) => {
    handlerOnly.once('error', reject);
    handlerOnly.listen(0, '127.0.0.1', resolve);
  });
  try {
    const handlerPort = handlerOnly.address().port;
    const noHome = await fetchJson(`http://127.0.0.1:${handlerPort}`, '/');
    assert.equal(noHome.status, 404);
    assert.equal(noHome.json.ok, false);
    const healthViaHandler = await fetchJson(`http://127.0.0.1:${handlerPort}`, '/health');
    assert.equal(healthViaHandler.status, 200);
    assert.equal(healthViaHandler.json.mcpUrl, 'http://127.0.0.1:4173/mcp');
  } finally {
    handlerOnly.closeAllConnections?.();
    await new Promise((resolve) => handlerOnly.close(resolve));
  }
});

test('Web 站点同源挂载：startWebServer 提供 /mcp、/sse 发现、/health 与 /api/agent/discovery', async (t) => {
  // 与 lead 的 server/index.mjs 集成：Web 服务（port 0、临时目录）挂载同一套 Agent HTTP handler。
  const { startWebServer } = await import('../server/index.mjs');
  const tmp = await makeTempDir('moguya-agent-web-mount-');
  const dataDir = path.join(tmp, 'data');
  const pluginsRoot = path.join(tmp, 'plugins');
  await fs.mkdir(pluginsRoot, { recursive: true });
  const previousMock = process.env.MOGUYA_HARDWARE_MOCK;
  process.env.MOGUYA_HARDWARE_MOCK = JSON.stringify([{ name: 'Mock RTX 5060', vramTotalMb: 8192, vramFreeMb: 6000 }]);
  t.after(async () => {
    if (previousMock === undefined) delete process.env.MOGUYA_HARDWARE_MOCK;
    else process.env.MOGUYA_HARDWARE_MOCK = previousMock;
    try {
      await cleanupTempDir(tmp);
    } catch {
      /* ignore */
    }
  });

  const web = await startWebServer({ port: 0, host: '127.0.0.1', dataDir, pluginsRoot, quiet: true });
  t.after(async () => {
    try {
      await web.agent?.close?.();
    } catch {
      /* ignore */
    }
    try {
      web.server.closeAllConnections?.();
      await new Promise((resolve) => web.server.close(resolve));
    } catch {
      /* ignore */
    }
  });
  assert.ok(web.port > 0);
  const base = `http://127.0.0.1:${web.port}`;
  assert.ok(web.agent, 'startWebServer 应挂载 Agent handler（server/index.mjs）');

  // 原有 /api/health 不受影响。
  const apiHealth = await fetchJson(base, '/api/health');
  assert.equal(apiHealth.status, 200);
  assert.equal(apiHealth.json.ok, true);
  assert.equal(apiHealth.json.mode, 'web');
  assert.equal(path.resolve(apiHealth.json.dataDir), path.resolve(dataDir));

  // Web 站点的发现清单（/api/agent/discovery）指向 Web 自身 origin。
  const discoveryFromApi = await fetchJson(base, '/api/agent/discovery');
  assert.equal(discoveryFromApi.status, 200);
  assert.equal(discoveryFromApi.json.id, 'moguya');
  assert.equal(discoveryFromApi.json.mcp.url, `${base}/mcp`);
  assert.equal(discoveryFromApi.json.mcp.sseUrl, `${base}/sse`);
  assert.equal(discoveryFromApi.json.mcp.stdio.args[0], 'scripts/moguya-mcp-stdio.mjs');
  assert.deepEqual(discoveryFromApi.json.tools.map((item) => item.name), EXPECTED_TOOL_NAMES);

  // 同源 /health 与 /.well-known。
  const agentHealth = await fetchJson(base, '/health');
  assert.equal(agentHealth.status, 200);
  assert.equal(agentHealth.json.ok, true);
  assert.equal(agentHealth.json.name, 'moguya-agent');
  assert.equal(agentHealth.json.mcpUrl, `${base}/mcp`);
  assert.equal(agentHealth.json.sseUrl, `${base}/sse`);
  assert.equal(agentHealth.json.webUrl, base);
  assert.equal(agentHealth.json.counts.plugins, 0);
  assert.match(agentHealth.json.hardware.summary, /Mock RTX 5060/);
  const wellKnown = await fetchJson(base, '/.well-known/moguya-agent.json');
  assert.equal(wellKnown.status, 200);
  assert.equal(wellKnown.json.mcp.url, `${base}/mcp`);

  // 同源 /mcp：initialize + tools/list + tools/call status（dataDir 与 Web 相同）。
  const init = await fetchJson(base, '/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } },
  });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.json.result.serverInfo, { name: 'moguya', version: APP_VERSION });
  const list = await fetchJson(base, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 2, method: 'tools/list' } });
  assert.deepEqual(list.json.result.tools.map((item) => item.name), EXPECTED_TOOL_NAMES);
  const statusCall = await fetchJson(base, '/mcp', {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'moguya_status', arguments: {} } },
  });
  assert.equal(statusCall.status, 200);
  assert.equal(statusCall.json.result.isError, undefined);
  assert.equal(path.resolve(statusCall.json.result.structuredContent.dataDir), path.resolve(dataDir));
  assert.equal(statusCall.json.result.structuredContent.mcpUrl, `${base}/mcp`);
  assert.equal(statusCall.json.result.structuredContent.webUrl, base);
  // 同源 GET /mcp 仍为 405 JSON。
  const getMcp = await fetchJson(base, '/mcp');
  assert.equal(getMcp.status, 405);
  assert.equal(getMcp.json.error.code, -32000);
});

// ---------------------------------------------------------------------------
// 7. 旧版 SSE
// ---------------------------------------------------------------------------

function readSseUntil(reader, predicate, timeoutMs = 6000) {
  const decoder = new TextDecoder();
  let text = '';
  const startedAt = Date.now();
  return (async () => {
    for (;;) {
      if (predicate(text)) return text;
      const remaining = timeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) throw new Error(`SSE 读取超时；已收到：${text.slice(0, 300)}`);
      let timer;
      const read = reader.read();
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`SSE 读取超时；已收到：${text.slice(0, 300)}`)), remaining);
        timer.unref?.();
      });
      let result;
      try {
        result = await Promise.race([read, timeout]);
      } finally {
        clearTimeout(timer);
      }
      if (result.done) {
        if (predicate(text)) return text;
        throw new Error(`SSE 流提前结束；已收到：${text.slice(0, 300)}`);
      }
      text += decoder.decode(result.value, { stream: true });
    }
  })();
}

test('旧版 SSE：GET /sse 返回 endpoint 事件，POST /messages 的响应经 SSE message 事件返回', async (t) => {
  const env = await createEnv(t);
  await installStandardFixtures(env.pluginsRoot);
  const httpServer = createAgentHttpServer({ gateway: env.gateway, core: env.core, port: 0, log: quietLog });
  await httpServer.listen();
  t.after(async () => {
    try {
      await httpServer.close();
    } catch {
      /* ignore */
    }
  });
  const base = httpServer.url.replace(/\/+$/, '');

  // 无 session 的 POST → 404 JSON。
  const noSession = await fetchJson(base, '/messages', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(noSession.status, 404);
  assert.equal(noSession.json.error, 'unknown_session');

  const controller = new AbortController();
  t.after(() => controller.abort());
  const sseResponse = await fetch(`${base}/sse`, {
    headers: { accept: 'text/event-stream' },
    signal: controller.signal,
  });
  assert.equal(sseResponse.status, 200);
  assert.match(sseResponse.headers.get('content-type') || '', /text\/event-stream/);
  const reader = sseResponse.body.getReader();
  try {
    const first = await readSseUntil(reader, (text) => text.includes('event: endpoint') && /data: \/messages\?sessionId=/.test(text));
    const endpointMatch = /data: (\/messages\?sessionId=[^\n]+)/.exec(first);
    assert.ok(endpointMatch, `endpoint 事件格式异常：${first}`);
    const endpoint = endpointMatch[1];
    const sessionId = new URL(endpoint, 'http://127.0.0.1').searchParams.get('sessionId');
    assert.ok(sessionId && sessionId.length > 8);

    // POST 一条 ping → 202；响应经 SSE 返回，id 保持 7。
    const pingPost = await fetchJson(base, endpoint, { method: 'POST', body: { jsonrpc: '2.0', id: 7, method: 'ping' } });
    assert.equal(pingPost.status, 202);
    const second = await readSseUntil(reader, (text) => text.includes('"id":7'));
    const sseMessages = (text) =>
      [...text.matchAll(/event: message\ndata: ([^\n]+)/g)].map((match) => JSON.parse(match[1]));
    const message = sseMessages(second).find((item) => item.id === 7);
    assert.ok(message, `message 事件格式异常：${second.slice(0, 400)}`);
    assert.equal(message.jsonrpc, '2.0');
    assert.equal(message.id, 7);
    assert.deepEqual(message.result, {});

    // tools/list 也可经 SSE 调用；通知不产生 message 事件，但 POST 仍是 202。
    const listPost = await fetchJson(base, endpoint, { method: 'POST', body: { jsonrpc: '2.0', id: 'sse-list', method: 'tools/list' } });
    assert.equal(listPost.status, 202);
    const third = await readSseUntil(reader, (text) => text.includes('"id":"sse-list"'));
    const listMessage = sseMessages(third).find((item) => item.id === 'sse-list');
    assert.ok(listMessage, `tools/list 的 SSE 响应缺失：${third.slice(-400)}`);
    assert.deepEqual(listMessage.result.tools.map((item) => item.name), EXPECTED_TOOL_NAMES);

    const notifyPost = await fetchJson(base, endpoint, { method: 'POST', body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
    assert.equal(notifyPost.status, 202);
    assert.equal(notifyPost.buffer.length, 0);

    // 非法 JSON → 400 JSON。
    const badBody = await fetchJson(base, endpoint, { method: 'POST', body: '{bad' });
    assert.equal(badBody.status, 400);
    assert.equal(badBody.json.error.code, -32700);
  } finally {
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
  // 断开后未知 session → 404。
  const afterClose = await fetchJson(base, '/messages?sessionId=closed-session', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(afterClose.status, 404);
});

// ---------------------------------------------------------------------------
// 8. stdio（真实子进程 smoke）
// ---------------------------------------------------------------------------

function spawnNodeScript(scriptPath, args, { env = {}, cwd = REPO_ROOT, timeoutMs = 30000 } = {}) {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      reject(new Error(`子进程超时（${timeoutMs}ms）：stdout=${stdout.slice(0, 300)} stderr=${stderr.slice(0, 500)}`));
    }, timeoutMs);
    timer.unref?.();
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
  return { child, done };
}

test('stdio：换行分隔 JSON-RPC、解析错误、通知、id 0、tools/list 与 tools/call；stdout 只有 JSON', async (t) => {
  const tmp = await makeTempDir('moguya-agent-stdio-');
  const dataDir = path.join(tmp, 'data');
  const pluginsRoot = path.join(tmp, 'plugins');
  await fs.mkdir(pluginsRoot, { recursive: true });
  t.after(async () => {
    try {
      await cleanupTempDir(tmp);
    } catch {
      /* ignore */
    }
  });

  const script = path.join(REPO_ROOT, 'scripts', 'moguya-mcp-stdio.mjs');
  const { child, done } = spawnNodeScript(script, [], {
    env: {
      MOGUYA_DATA_DIR: dataDir,
      MOGUYA_PLUGINS_DIR: pluginsRoot,
      MOGUYA_HARDWARE_MOCK: JSON.stringify([{ name: 'Mock RTX 5060', vramTotalMb: 8192, vramFreeMb: 6000 }]),
      MOGUYA_AGENT_NO_WEB: '1',
    },
  });
  const lines = [
    'not valid json at all',
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stdio-test', version: '1' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
    JSON.stringify({ jsonrpc: '2.0', id: 'list', method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'moguya_status', arguments: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'moguya_hardware', arguments: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'moguya_get_project', arguments: { projectId: 'img_missing' } } }),
    '',
  ];
  for (const line of lines) child.stdin.write(`${line}\n`);
  child.stdin.end();

  const { code, stdout, stderr } = await done;
  assert.equal(code, 0, `stdio 进程应正常退出；stderr=${stderr.slice(0, 800)}`);

  // stdout 只能有 JSON 行（不能有 banner/日志）；stderr 可以有日志。
  const rawLines = stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
  assert.equal(rawLines.length, 7, `应收到 7 条响应（解析错误 + initialize + ping + tools/list + 3 次 tools/call）；实际：\n${stdout.slice(0, 1500)}`);
  const responses = rawLines.map((line, index) => {
    try {
      return JSON.parse(line);
    } catch {
      assert.fail(`stdout 第 ${index + 1} 行不是 JSON（stdout 不应有日志）：${line.slice(0, 200)}`);
    }
  });
  assert.ok(stderr.includes('[moguya-mcp:stdio]'), '启动信息应写到 stderr');
  assert.ok(!stdout.includes('[moguya-mcp:stdio]'), 'stdout 不得包含日志');

  const [parseErr, init, ping, list, status, hardware, failCall] = responses;
  assert.equal(parseErr.jsonrpc, '2.0');
  assert.equal(parseErr.id, null);
  assert.equal(parseErr.error.code, -32700);

  assert.equal(init.id, 1);
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.result.serverInfo, { name: 'moguya', version: APP_VERSION });

  assert.equal(ping.id, 0);
  assert.deepEqual(ping.result, {});

  assert.equal(list.id, 'list');
  assert.deepEqual(list.result.tools.map((item) => item.name), EXPECTED_TOOL_NAMES);

  assert.equal(status.id, 5);
  assert.equal(status.result.isError, undefined);
  const statusData = status.result.structuredContent;
  assert.equal(statusData.appVersion, APP_VERSION);
  assert.equal(path.resolve(statusData.dataDir), path.resolve(dataDir));
  assert.equal(path.resolve(statusData.pluginsRoot), path.resolve(pluginsRoot));
  assert.equal(statusData.counts.plugins, 0);
  assert.equal(statusData.counts.projects, 0);
  assert.equal(statusData.webRunning, false, 'stdio 不应自动启动 Web');

  assert.equal(hardware.id, 6);
  assert.equal(hardware.result.isError, undefined);
  assert.equal(hardware.result.structuredContent.vramGb, 8);
  assert.match(hardware.result.structuredContent.summary, /Mock RTX 5060/);

  // 预期业务失败在 stdio 下也是正常 result + isError:true。
  assert.equal(failCall.id, 7);
  assert.equal(failCall.result.isError, true);
  assert.equal(failCall.result.structuredContent.code, 'project_not_found');
  assert.match(failCall.result.content[0].text, /项目/);
});

// ---------------------------------------------------------------------------
// 9. 发现清单静态文件
// ---------------------------------------------------------------------------

test('agent/moguya-agent.json 与 tools.mjs / manifest.mjs 保持一致（静态清单不漂移）', async () => {
  const staticPath = path.join(REPO_ROOT, 'agent', 'moguya-agent.json');
  const staticManifest = await readJsonFile(staticPath);
  const generated = buildAgentManifest();
  assert.deepEqual(staticManifest, generated, 'agent/moguya-agent.json 应等于 buildAgentManifest() 的默认输出（改动后请重新生成）');
  assert.equal(staticManifest.schemaVersion, 1);
  assert.equal(staticManifest.id, 'moguya');
  assert.equal(staticManifest.displayName, '蘑菇鸭 · 图片编辑器');
  assert.equal(staticManifest.version, APP_VERSION);
  assert.equal(staticManifest.repository, 'https://github.com/adisonshadow/moguya.git');
  assert.equal(staticManifest.homepage, 'https://github.com/adisonshadow/moguya');
  assert.equal(staticManifest.mcp.serverName, 'moguya');
  assert.equal(staticManifest.mcp.transport, 'streamable-http');
  assert.equal(staticManifest.mcp.url, 'http://127.0.0.1:4399/mcp');
  assert.equal(staticManifest.mcp.sseUrl, 'http://127.0.0.1:4399/sse');
  assert.deepEqual(staticManifest.mcp.stdio.args, ['scripts/moguya-mcp-stdio.mjs']);
  assert.equal(staticManifest.mcp.stdio.cwd, '<repo>');
  assert.deepEqual(staticManifest.tools.map((item) => item.name), EXPECTED_TOOL_NAMES);
  assert.equal(new Set(staticManifest.tools.map((item) => item.name)).size, 16);
  assert.ok(staticManifest.install.requirements.length >= 1);
  assert.ok(staticManifest.install.commands.includes('pnpm moguya:mcp'));
  assert.ok(staticManifest.docs.agentGuide);
  assert.ok(staticManifest.hardware.note.includes('acknowledgeHardwareWarning'));
  assert.deepEqual(TOOLS.map((item) => item.name), EXPECTED_TOOL_NAMES);
});
