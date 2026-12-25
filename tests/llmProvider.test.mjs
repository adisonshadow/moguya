/**
 * LLM provider 测试（全部走本地 mock OpenAI 兼容 API，不访问外网）：
 *   - URL 解析（base / /v1 / 完整 endpoint）
 *   - OpenAI Images Edits：multipart 字段、mask alpha 语义、b64_json 与 url 下载、preserveSize
 *   - OpenAI Chat：message.images data URL / markdown 图片 URL、mask 作为第二张图、无图片错误
 *   - 临时 LLM 插件 fixture（真实 llm 插件已删除）：pluginSettings 默认提示词 / preserveSize，request 优先
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import sharp from 'sharp';
import {
  resolveImagesEditsUrl,
  resolveChatCompletionsUrl,
  resolveModelId,
  resolveProtocol,
  validateLlmConfig,
  testLlmProvider,
  extractImagesFromImagesResponse,
  extractImagesFromChatResponse,
} from '../server/providers/llm.mjs';
import { buildOpenAiMaskPng } from '../server/imageOps.mjs';
import { runPlugin } from '../server/pluginHost.mjs';
import {
  startMockOpenAi,
  makeImageBuffer,
  makeMaskBuffer,
  toDataUrl,
  decodeDataUrl,
  imageMeta,
  readRgba,
  alphaAt,
  LLM_FIXTURE_ID,
  writeLlmFixturePlugin,
  makeTempDir,
  cleanupTempDir,
  quietLog,
} from './helpers/mockServers.mjs';

const INPUT_IMAGE = toDataUrl(await makeImageBuffer({ width: 32, height: 24, color: '#2266aa' }));
const INPUT_MASK = toDataUrl(await makeMaskBuffer({ width: 32, height: 24 }));
const LLM_PLUGIN_ID = LLM_FIXTURE_ID;

let tempRoot;
let pluginsRoot;

before(async () => {
  tempRoot = await makeTempDir('moguya-llm-fixture-');
  pluginsRoot = path.join(tempRoot, 'plugins');
  await writeLlmFixturePlugin({ pluginsRoot, id: LLM_PLUGIN_ID });
});

after(async () => {
  await cleanupTempDir(tempRoot);
});

function makeModel(baseUrl, overrides = {}) {
  return {
    id: 'llm-1',
    name: 'Mock 图像模型',
    apiUrl: baseUrl,
    apiKey: 'sk-test-key',
    model: 'fallback-model-id',
    modelDisplayName: 'gpt-image',
    primaryVersion: '1',
    capabilityKeys: ['remove_watermark'],
    protocol: 'openai-images',
    ...overrides,
  };
}

/** 通过临时 LLM fixture 插件 + mock LLM 跑一次（覆盖通用 llm 类型支持与宿主默认值合并）。 */
function runLlm({
  baseUrl,
  modelOverrides = {},
  mask = true,
  prompt = 'remove the watermark',
  options,
  requestOverrides = {},
}) {
  const model = makeModel(baseUrl, modelOverrides);
  const settings = { models: [model], comfyuiConfigs: [] };
  return runPlugin({
    pluginsRoot,
    getSettings: () => settings,
    request: {
      pluginId: LLM_PLUGIN_ID,
      image: INPUT_IMAGE,
      ...(mask ? { mask: INPUT_MASK } : {}),
      provider: { kind: 'llm', id: model.id },
      prompt,
      ...(options ? { options } : {}),
      ...requestOverrides,
    },
    log: quietLog,
  });
}

// ---------------------------------------------------------------------------
// URL 解析 / 模型标识 / 配置校验
// ---------------------------------------------------------------------------

test('resolveImagesEditsUrl / resolveChatCompletionsUrl：base、/v1、完整 endpoint 与空值', () => {
  const imagesCases = [
    ['http://127.0.0.1:4321', 'http://127.0.0.1:4321/v1/images/edits'],
    ['http://127.0.0.1:4321/', 'http://127.0.0.1:4321/v1/images/edits'],
    ['http://127.0.0.1:4321/v1', 'http://127.0.0.1:4321/v1/images/edits'],
    ['http://127.0.0.1:4321/v1/', 'http://127.0.0.1:4321/v1/images/edits'],
    ['http://127.0.0.1:4321/proxy/v1', 'http://127.0.0.1:4321/proxy/v1/images/edits'],
    ['http://127.0.0.1:4321/v1/images', 'http://127.0.0.1:4321/v1/images/edits'],
    ['http://127.0.0.1:4321/v1/images/edits', 'http://127.0.0.1:4321/v1/images/edits'],
    ['https://api.openai.com/v1beta', 'https://api.openai.com/v1beta/images/edits'],
    ['  http://127.0.0.1:4321/v1  ', 'http://127.0.0.1:4321/v1/images/edits'],
    ['', ''],
    ['   ', ''],
  ];
  for (const [input, expected] of imagesCases) {
    assert.equal(resolveImagesEditsUrl(input), expected, `images URL: ${JSON.stringify(input)}`);
  }

  const chatCases = [
    ['http://127.0.0.1:4321', 'http://127.0.0.1:4321/v1/chat/completions'],
    ['http://127.0.0.1:4321/', 'http://127.0.0.1:4321/v1/chat/completions'],
    ['http://127.0.0.1:4321/v1', 'http://127.0.0.1:4321/v1/chat/completions'],
    ['http://127.0.0.1:4321/v1/', 'http://127.0.0.1:4321/v1/chat/completions'],
    ['http://127.0.0.1:4321/proxy/v1', 'http://127.0.0.1:4321/proxy/v1/chat/completions'],
    ['http://127.0.0.1:4321/v1/chat/completions', 'http://127.0.0.1:4321/v1/chat/completions'],
    ['http://127.0.0.1:4321/v1/chat/completions/', 'http://127.0.0.1:4321/v1/chat/completions'],
    ['https://api.openai.com/v1beta', 'https://api.openai.com/v1beta/chat/completions'],
    ['  http://127.0.0.1:4321/v1  ', 'http://127.0.0.1:4321/v1/chat/completions'],
    ['', ''],
    ['   ', ''],
  ];
  for (const [input, expected] of chatCases) {
    assert.equal(resolveChatCompletionsUrl(input), expected, `chat URL: ${JSON.stringify(input)}`);
  }
});

test('resolveModelId / resolveProtocol：展示名与主版本拼接、协议默认值', () => {
  assert.equal(resolveModelId({ modelDisplayName: 'gpt-image', primaryVersion: '1', model: 'x' }), 'gpt-image-1');
  assert.equal(resolveModelId({ modelDisplayName: 'gpt-image', model: 'x' }), 'gpt-image');
  assert.equal(resolveModelId({ model: 'x' }), 'x');
  assert.equal(resolveModelId(null), '');
  assert.equal(resolveProtocol({ protocol: 'openai-chat' }), 'openai-chat');
  assert.equal(resolveProtocol({ protocol: 'whatever' }), 'openai-images');
  assert.equal(resolveProtocol(undefined), 'openai-images');
});

test('validateLlmConfig：补全配置检查并返回可读错误', () => {
  const valid = makeModel('http://127.0.0.1:4321/v1');
  assert.equal(validateLlmConfig(valid), '');
  assert.equal(validateLlmConfig(null), '未找到对应的大模型 API 配置');
  assert.equal(validateLlmConfig({ ...valid, apiUrl: '   ' }), '未配置 API 地址');
  assert.match(validateLlmConfig({ ...valid, apiUrl: 'not-a-url' }), /不是有效的 URL/);
  assert.match(validateLlmConfig({ ...valid, apiUrl: 'ftp://127.0.0.1/x' }), /只支持 http/);
  assert.equal(
    validateLlmConfig({ ...valid, model: '', modelDisplayName: '', primaryVersion: '' }),
    '未配置模型名称',
  );
  assert.match(validateLlmConfig({ ...valid, apiKey: '' }), /未配置 API Key/);
  // 本地服务可留空 API Key；modelDisplayName + primaryVersion 可满足模型名称
  assert.equal(validateLlmConfig({ ...valid, apiKey: '', isLocal: true }), '');
  assert.equal(
    validateLlmConfig({ ...valid, model: '', modelDisplayName: 'gpt-image', primaryVersion: '1' }),
    '',
  );
});

test('testLlmProvider：仅做配置检查（不联网）并给出协议、模型与 endpoint', async () => {
  const valid = makeModel('http://127.0.0.1:4321/v1');

  const ok = await testLlmProvider(valid);
  assert.equal(ok.ok, true);
  assert.match(ok.message, /配置完整/);
  assert.match(ok.message, /Images 协议/);
  assert.match(ok.message, /gpt-image-1/);
  assert.match(ok.message, /未发起计费请求/);
  assert.equal(ok.details.protocol, 'openai-images');
  assert.equal(ok.details.model, 'gpt-image-1');
  assert.equal(ok.details.endpoint, 'http://127.0.0.1:4321/v1/images/edits');

  const chat = await testLlmProvider({ ...valid, protocol: 'openai-chat' });
  assert.equal(chat.ok, true);
  assert.match(chat.message, /Chat 协议/);
  assert.equal(chat.details.protocol, 'openai-chat');
  assert.equal(chat.details.endpoint, 'http://127.0.0.1:4321/v1/chat/completions');

  const bad = await testLlmProvider({ ...valid, apiKey: '' });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /未配置 API Key/);
});

// ---------------------------------------------------------------------------
// 响应解析（纯函数）
// ---------------------------------------------------------------------------

test('extractImagesFromImagesResponse：解析 b64_json / url / data URL，忽略无效项', async () => {
  const outBuf = await makeImageBuffer({ width: 8, height: 8, color: '#ff0000' });
  const b64 = outBuf.toString('base64');
  const dataUrl = `data:image/png;base64,${b64}`;

  assert.deepEqual(extractImagesFromImagesResponse({ data: [{ b64_json: b64 }] }), [dataUrl]);
  assert.deepEqual(extractImagesFromImagesResponse({ data: [{ b64_json: dataUrl }] }), [dataUrl]);
  assert.deepEqual(
    extractImagesFromImagesResponse({ data: [{ url: 'http://127.0.0.1:1/files/a.png' }] }),
    ['http://127.0.0.1:1/files/a.png'],
  );
  assert.deepEqual(extractImagesFromImagesResponse({ images: [dataUrl] }), [dataUrl]);
  assert.deepEqual(extractImagesFromImagesResponse({ data: [{ b64_json: 'not base64!!!' }] }), []);
  assert.deepEqual(extractImagesFromImagesResponse(null), []);
  assert.deepEqual(extractImagesFromImagesResponse({}), []);
});

test('extractImagesFromChatResponse：解析 message.images[].image_url.url 与 markdown 图片', async () => {
  const outBuf = await makeImageBuffer({ width: 8, height: 8, color: '#00cc44' });
  const dataUrl = `data:image/png;base64,${outBuf.toString('base64')}`;

  const withImages = {
    choices: [
      {
        message: {
          role: 'assistant',
          content: '',
          images: [{ type: 'image_url', image_url: { url: dataUrl } }],
        },
      },
    ],
  };
  assert.deepEqual(extractImagesFromChatResponse(withImages), [dataUrl]);

  // image_url 直接为字符串时也能识别
  assert.deepEqual(
    extractImagesFromChatResponse({ choices: [{ message: { images: [{ image_url: dataUrl }] } }] }),
    [dataUrl],
  );

  const markdown = {
    choices: [
      {
        message: {
          role: 'assistant',
          content: '编辑完成\n\n![result](http://127.0.0.1:4321/files/out.png)\n',
        },
      },
    ],
  };
  assert.deepEqual(extractImagesFromChatResponse(markdown), ['http://127.0.0.1:4321/files/out.png']);

  assert.deepEqual(
    extractImagesFromChatResponse({ choices: [{ message: { content: '只有文字，没有图片' } }] }),
    [],
  );
  assert.deepEqual(extractImagesFromChatResponse(null), []);
});

// ---------------------------------------------------------------------------
// OpenAI mask alpha 语义
// ---------------------------------------------------------------------------

test('buildOpenAiMaskPng：白色涂抹区 alpha≈0（可重绘），黑色区域 alpha≈255（保留）', async () => {
  const png = await buildOpenAiMaskPng(INPUT_IMAGE, INPUT_MASK);
  const rgba = await readRgba(png);
  assert.equal(rgba.width, 32);
  assert.equal(rgba.height, 24);
  assert.equal(rgba.channels, 4);

  // 遮罩左半边白色 → alpha 0（允许重绘）
  for (const [x, y] of [
    [0, 0],
    [8, 12],
    [15, 23],
  ]) {
    const alpha = alphaAt(rgba, x, y);
    assert.ok(alpha <= 2, `白色涂抹区 (${x},${y}) alpha 应≈0，实际 ${alpha}`);
  }
  // 遮罩右半边黑色 → alpha 255（保留原图）
  for (const [x, y] of [
    [16, 0],
    [24, 12],
    [31, 23],
  ]) {
    const alpha = alphaAt(rgba, x, y);
    assert.ok(alpha >= 253, `黑色保留区 (${x},${y}) alpha 应≈255，实际 ${alpha}`);
  }

  // 中间灰度也按 255 - gray 映射（约 127）
  const grayMask = await sharp({
    create: { width: 32, height: 24, channels: 3, background: { r: 128, g: 128, b: 128 } },
  })
    .png()
    .toBuffer();
  const grayRgba = await readRgba(await buildOpenAiMaskPng(INPUT_IMAGE, toDataUrl(grayMask)));
  const grayAlpha = alphaAt(grayRgba, 10, 10);
  assert.ok(grayAlpha >= 123 && grayAlpha <= 131, `128 灰遮罩 alpha 应≈127，实际 ${grayAlpha}`);
});

// ---------------------------------------------------------------------------
// 端到端：openai-images
// ---------------------------------------------------------------------------

test('openai-images b64_json + mask：multipart 字段正确、上传的 mask alpha 正确、preserveSize 返回 32x24', async () => {
  const mock = await startMockOpenAi({ imagesMode: 'b64' });
  try {
    const result = await runLlm({
      baseUrl: mock.baseUrl,
      prompt: 'remove the watermark',
      options: { timeoutMs: 10_000 },
    });
    assert.equal(result.ok, true, result.ok ? '' : result.error);

    assert.match(result.image, /^data:image\/png;base64,/);
    const outMeta = await imageMeta(decodeDataUrl(result.image).buffer);
    assert.equal(outMeta.width, 32);
    assert.equal(outMeta.height, 24);
    assert.equal(outMeta.format, 'png');

    assert.equal(result.meta.pluginId, LLM_PLUGIN_ID);
    assert.equal(result.meta.providerKind, 'llm');
    assert.equal(result.meta.providerType, 'llm');
    assert.equal(result.meta.providerId, 'llm-1');
    assert.equal(result.meta.protocol, 'openai-images');
    assert.equal(result.meta.model, 'gpt-image-1');
    assert.equal(result.meta.endpoint, `${mock.baseUrl}/v1/images/edits`);
    assert.equal(result.meta.maskUsed, true);
    assert.equal(result.meta.preserveSize, true);
    assert.equal(result.meta.width, 32);
    assert.equal(result.meta.height, 24);
    assert.equal(typeof result.meta.durationMs, 'number');

    assert.equal(mock.state.imageEditCalls.length, 1);
    assert.ok(mock.state.requests.some((r) => r.method === 'POST' && r.path === '/v1/images/edits'));
    const call = mock.state.imageEditCalls[0];

    // 鉴权
    assert.equal(call.headers.authorization, 'Bearer sk-test-key');

    // multipart 字段：prompt / model / image / mask
    assert.equal(call.fields.model, 'gpt-image-1');
    // fixture 原样转交 prompt；provider 不修改 images edits 的 prompt
    assert.equal(call.fields.prompt, 'remove the watermark');

    assert.ok(call.files.image, 'multipart 应包含 image 文件');
    assert.ok(call.files.mask, 'multipart 应包含 mask 文件');
    assert.equal(call.files.image.filename, 'image.png');
    assert.equal(call.files.image.contentType, 'image/png');
    assert.equal(call.files.mask.filename, 'mask.png');
    assert.equal(call.files.mask.contentType, 'image/png');

    const uploadedImage = await imageMeta(call.files.image.buffer);
    assert.equal(uploadedImage.width, 32);
    assert.equal(uploadedImage.height, 24);
    assert.equal(uploadedImage.format, 'png');

    const uploadedMask = await imageMeta(call.files.mask.buffer);
    assert.equal(uploadedMask.width, 32);
    assert.equal(uploadedMask.height, 24);
    assert.equal(uploadedMask.format, 'png');
    assert.equal(uploadedMask.hasAlpha, true);
    // 端到端验证上传的 mask：白区 alpha≈0，黑区 alpha≈255
    const uploadedRgba = await readRgba(call.files.mask.buffer);
    const whiteAlpha = alphaAt(uploadedRgba, 4, 4);
    const blackAlpha = alphaAt(uploadedRgba, 28, 4);
    assert.ok(whiteAlpha <= 2, `上传 mask 白色区 alpha 应≈0，实际 ${whiteAlpha}`);
    assert.ok(blackAlpha >= 253, `上传 mask 黑色区 alpha 应≈255，实际 ${blackAlpha}`);
  } finally {
    await mock.close();
  }
});

test('openai-images url 返回：下载 mock 图片并缩回 32x24；无 mask 时不上传 mask', async () => {
  const mock = await startMockOpenAi({ imagesMode: 'url' });
  try {
    const result = await runLlm({
      baseUrl: `${mock.baseUrl}/v1`, // apiUrl 带 /v1：endpoint 不应重复拼接
      mask: false,
      prompt: 'clean logo',
      options: { timeoutMs: 10_000 },
    });
    assert.equal(result.ok, true, result.ok ? '' : result.error);
    const outMeta = await imageMeta(decodeDataUrl(result.image).buffer);
    assert.equal(outMeta.width, 32);
    assert.equal(outMeta.height, 24);

    assert.equal(result.meta.maskUsed, false);
    assert.equal(result.meta.model, 'gpt-image-1');
    assert.equal(result.meta.endpoint, `${mock.baseUrl}/v1/images/edits`);
    assert.equal(mock.state.requests[0].path, '/v1/images/edits');

    const call = mock.state.imageEditCalls[0];
    assert.ok(call.files.image, 'multipart 应包含 image 文件');
    assert.equal(call.files.mask, undefined, '无 mask 时不应上传 mask 文件');
    assert.equal(call.fields.model, 'gpt-image-1');
    assert.equal(call.fields.prompt, 'clean logo');

    // mock 返回 {data:[{url}]}，provider 应下载该 URL 对应的图片
    assert.ok(
      mock.state.fileRequests.some((r) => r.path === '/files/edited.png'),
      '应下载 url 字段指向的 /files/edited.png',
    );
  } finally {
    await mock.close();
  }
});

test('pluginSettings 默认提示词 / preserveSize 生效，request.prompt 与 options 优先；meta.providerType=llm', async () => {
  const mock = await startMockOpenAi({ imagesMode: 'b64' });
  try {
    const model = makeModel(mock.baseUrl);
    const settings = {
      models: [model],
      comfyuiConfigs: [],
      pluginSettings: {
        [LLM_PLUGIN_ID]: {
          enabled: true,
          prompt: 'settings watermark prompt',
          preserveSize: false,
        },
      },
    };
    const run = ({ prompt, options } = {}) =>
      runPlugin({
        pluginsRoot,
        getSettings: () => settings,
        request: {
          pluginId: LLM_PLUGIN_ID,
          image: INPUT_IMAGE,
          mask: INPUT_MASK,
          provider: { kind: 'llm', id: model.id },
          ...(prompt !== undefined ? { prompt } : {}),
          options: { timeoutMs: 10_000, ...(options || {}) },
        },
        log: quietLog,
      });

    // 不传 prompt：使用 pluginSettings.prompt；preserveSize=false 保留 mock 返回的 64x48
    const fromSettings = await run();
    assert.equal(fromSettings.ok, true, fromSettings.ok ? '' : fromSettings.error);
    assert.equal(fromSettings.meta.pluginId, LLM_PLUGIN_ID);
    assert.equal(fromSettings.meta.providerKind, 'llm');
    assert.equal(fromSettings.meta.providerType, 'llm');
    assert.equal(fromSettings.meta.preserveSize, false);
    assert.equal(fromSettings.meta.width, 64);
    assert.equal(fromSettings.meta.height, 48);
    assert.equal(mock.state.imageEditCalls.length, 1);
    let call = mock.state.imageEditCalls[0];
    assert.equal(call.fields.prompt, 'settings watermark prompt');
    assert.equal((await imageMeta(decodeDataUrl(fromSettings.image).buffer)).width, 64);

    // request.prompt / options.preserveSize 覆盖 pluginSettings
    const overridden = await run({
      prompt: 'request watermark prompt',
      options: { preserveSize: true },
    });
    assert.equal(overridden.ok, true, overridden.ok ? '' : overridden.error);
    assert.equal(overridden.meta.preserveSize, true);
    assert.equal(overridden.meta.width, 32);
    assert.equal(overridden.meta.height, 24);
    assert.equal(mock.state.imageEditCalls.length, 2);
    call = mock.state.imageEditCalls[1];
    assert.equal(call.fields.prompt, 'request watermark prompt');
    assert.equal((await imageMeta(decodeDataUrl(overridden.image).buffer)).width, 32);
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// 端到端：openai-chat
// ---------------------------------------------------------------------------

test('openai-chat：解析 message.images[0].image_url.url 的 data URL，返回 32x24', async () => {
  const mock = await startMockOpenAi({ chatMode: 'inline-data' });
  try {
    const result = await runLlm({
      baseUrl: `${mock.baseUrl}/v1`,
      mask: false,
      prompt: 'remove the watermark',
      modelOverrides: {
        protocol: 'openai-chat',
        modelDisplayName: '',
        primaryVersion: '',
        model: 'mock-chat-model',
      },
      options: { timeoutMs: 10_000 },
    });
    assert.equal(result.ok, true, result.ok ? '' : result.error);
    const outMeta = await imageMeta(decodeDataUrl(result.image).buffer);
    assert.equal(outMeta.width, 32);
    assert.equal(outMeta.height, 24);

    assert.equal(result.meta.protocol, 'openai-chat');
    assert.equal(result.meta.model, 'mock-chat-model');
    assert.equal(result.meta.endpoint, `${mock.baseUrl}/v1/chat/completions`);
    assert.equal(result.meta.maskUsed, false);

    assert.equal(mock.state.chatCalls.length, 1);
    assert.equal(mock.state.imageEditCalls.length, 0);
    assert.ok(mock.state.requests.some((r) => r.path === '/v1/chat/completions'));
    const call = mock.state.chatCalls[0];
    assert.equal(call.headers.authorization, 'Bearer sk-test-key');
    assert.equal(call.body.model, 'mock-chat-model');
    assert.equal(call.body.stream, false);
    assert.equal(call.body.messages.length, 1);
    const message = call.body.messages[0];
    assert.equal(message.role, 'user');
    assert.ok(Array.isArray(message.content));
    assert.equal(message.content.length, 2, '无 mask 时 content = 文本 + 输入图');
    assert.equal(message.content[0].type, 'text');
    assert.match(message.content[0].text, /^remove the watermark/);
    assert.match(message.content[0].text, /直接返回编辑后的图片/);
    assert.equal(message.content[1].type, 'image_url');
    assert.equal(message.content[1].image_url.url, INPUT_IMAGE);
  } finally {
    await mock.close();
  }
});

test('openai-chat：markdown 图片 URL 可下载；带 mask 时把黑白遮罩作为第二张图发送', async () => {
  const mock = await startMockOpenAi({ chatMode: 'markdown-url' });
  try {
    const result = await runLlm({
      baseUrl: mock.baseUrl,
      mask: true,
      modelOverrides: { protocol: 'openai-chat' },
      options: { timeoutMs: 10_000 },
    });
    assert.equal(result.ok, true, result.ok ? '' : result.error);
    const outMeta = await imageMeta(decodeDataUrl(result.image).buffer);
    assert.equal(outMeta.width, 32);
    assert.equal(outMeta.height, 24);

    assert.equal(result.meta.protocol, 'openai-chat');
    assert.equal(result.meta.endpoint, `${mock.baseUrl}/v1/chat/completions`);
    assert.equal(result.meta.maskUsed, true);
    assert.ok(
      mock.state.fileRequests.some((r) => r.path === '/files/chat-edited.png'),
      '应下载 markdown 中的图片 URL',
    );

    const call = mock.state.chatCalls[0];
    const content = call.body.messages[0].content;
    assert.equal(content.length, 4, 'text + 输入图 + 遮罩说明 + 遮罩图');
    assert.equal(content[0].type, 'text');
    assert.equal(content[1].type, 'image_url');
    assert.equal(content[1].image_url.url, INPUT_IMAGE);
    assert.equal(content[2].type, 'text');
    assert.match(content[2].text, /第二张图是遮罩/);
    assert.equal(content[3].type, 'image_url');
    assert.match(content[3].image_url.url, /^data:image\/png;base64,/);

    const maskPng = decodeDataUrl(content[3].image_url.url).buffer;
    const maskMeta = await imageMeta(maskPng);
    assert.equal(maskMeta.width, 32);
    assert.equal(maskMeta.height, 24);
    // Chat 协议发送的是黑底白遮罩（白=255 需修复，黑=0 保留）
    const rgba = await readRgba(maskPng);
    const whiteArea = rgba.data[(4 * 32 + 4) * 4];
    const blackArea = rgba.data[(4 * 32 + 28) * 4];
    assert.ok(whiteArea >= 250, `遮罩白色区域应保持白色，实际 ${whiteArea}`);
    assert.ok(blackArea <= 5, `遮罩黑色区域应保持黑色，实际 ${blackArea}`);
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// 错误路径
// ---------------------------------------------------------------------------

test('LLM 响应无图片时返回可读错误（chat 与 images 两种协议）', async () => {
  const chatMock = await startMockOpenAi({ chatMode: 'no-image' });
  try {
    const result = await runLlm({
      baseUrl: chatMock.baseUrl,
      mask: false,
      modelOverrides: { protocol: 'openai-chat' },
      options: { timeoutMs: 10_000 },
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /Chat 响应中未找到图片/);
    assert.match(result.error, /openai-images/);
    assert.doesNotMatch(result.error, /\[object Object\]/);
  } finally {
    await chatMock.close();
  }

  const imagesMock = await startMockOpenAi({ imagesMode: 'no-image' });
  try {
    const result = await runLlm({
      baseUrl: imagesMock.baseUrl,
      mask: false,
      options: { timeoutMs: 10_000 },
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /大模型响应中未找到图片/);
    assert.doesNotMatch(result.error, /\[object Object\]/);
  } finally {
    await imagesMock.close();
  }
});

test('LLM HTTP 错误（429 / 401）把接口错误消息返回给 UI', async () => {
  const imagesMock = await startMockOpenAi({
    imagesMode: 'error',
    imagesErrorStatus: 429,
    imagesErrorMessage: 'quota exceeded for images mock',
  });
  try {
    const result = await runLlm({
      baseUrl: imagesMock.baseUrl,
      mask: false,
      options: { timeoutMs: 10_000 },
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /HTTP 429/);
    assert.match(result.error, /quota exceeded for images mock/);
  } finally {
    await imagesMock.close();
  }

  const chatMock = await startMockOpenAi({
    chatMode: 'error',
    chatErrorStatus: 401,
    chatErrorMessage: 'chat quota exceeded mock',
  });
  try {
    const result = await runLlm({
      baseUrl: chatMock.baseUrl,
      mask: false,
      modelOverrides: { protocol: 'openai-chat' },
      options: { timeoutMs: 10_000 },
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /HTTP 401/);
    assert.match(result.error, /chat quota exceeded mock/);
  } finally {
    await chatMock.close();
  }
});
