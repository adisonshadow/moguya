/**
 * webRuntime（本地 Web 模式数据层）测试：
 *   - settings 默认值 / 保存 / 读取 / 规范化 / 无效输入（含 localComfyui 与 pluginSettings）
 *   - 项目 create/list/saveDoc/loadDoc/rename/cover/delete，大图抽离为 asset: 引用并还原
 *   - 大图 asset 按内容 SHA-256 复用：连续/并发保存相同图片不重复落盘，不同图片各自新增
 *   - 非法项目 id、缺失项目、目录中的杂项/伪造 meta
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createWebRuntime } from '../server/webRuntime.mjs';
import {
  makeImageBuffer,
  makeNoiseImageBuffer,
  toDataUrl,
  decodeDataUrl,
  makeTempDir,
  cleanupTempDir,
  clearMoguyaEnv,
} from './helpers/mockServers.mjs';

let restoreEnv;
before(() => {
  // 默认 settings 不应受宿主 MOGUYA_* 环境变量影响
  restoreEnv = clearMoguyaEnv();
});
after(() => {
  restoreEnv?.();
});

const jsonCopy = (value) => JSON.parse(JSON.stringify(value));

const DEFAULT_LOCAL_COMFYUI = {
  enabled: false,
  baseUrl: 'http://127.0.0.1:8188',
  apiKey: '',
  defaultCheckpoint: '',
  installDir: '',
};

const EMPTY_SETTINGS = {
  models: [],
  comfyuiConfigs: [],
  localComfyui: DEFAULT_LOCAL_COMFYUI,
  pluginSettings: {},
};

test('getSettings 默认返回空 models / comfyuiConfigs 与 localComfyui / pluginSettings 默认值，且不创建 settings.json', async () => {
  const dir = await makeTempDir('moguya-rt-');
  try {
    assert.throws(() => createWebRuntime(), /需要 dataDir/);
    assert.throws(() => createWebRuntime({ dataDir: '' }), /需要 dataDir/);

    const rt = createWebRuntime({ dataDir: dir });
    const settings = await rt.getSettings();
    assert.deepEqual(settings, EMPTY_SETTINGS);
    assert.equal(rt.settingsPath, path.join(path.resolve(dir), 'settings.json'));
    assert.equal(rt.projectsRoot, path.join(path.resolve(dir), 'projects'));
    // 只是读取默认设置，不应顺手写文件
    await assert.rejects(fs.access(rt.settingsPath));

    // 旧版 settings.json（无 localComfyui / pluginSettings）读取时补齐新字段默认值
    await fs.writeFile(
      rt.settingsPath,
      JSON.stringify({ models: [], comfyuiConfigs: [] }),
      'utf8',
    );
    assert.deepEqual(await rt.getSettings(), EMPTY_SETTINGS);
  } finally {
    await cleanupTempDir(dir);
  }
});

test('getSettings 默认 localComfyui 可由 MOGUYA_LOCAL_COMFYUI_* 环境变量提供，且仍不写 settings.json', async () => {
  const dir = await makeTempDir('moguya-rt-env-');
  const envKeys = [
    'MOGUYA_LOCAL_COMFYUI_URL',
    'MOGUYA_COMFYUI_URL_LOCAL',
    'MOGUYA_LOCAL_COMFYUI_ENABLED',
    'MOGUYA_LOCAL_COMFYUI_API_KEY',
    'MOGUYA_LOCAL_COMFYUI_CHECKPOINT',
    'MOGUYA_LOCAL_COMFYUI_INSTALL_DIR',
  ];
  const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const restore = () => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  try {
    for (const key of envKeys) delete process.env[key];

    // 显式启用 + URL / Key / Checkpoint / 安装目录
    process.env.MOGUYA_LOCAL_COMFYUI_ENABLED = '1';
    process.env.MOGUYA_LOCAL_COMFYUI_URL = ' http://127.0.0.1:9999 ';
    process.env.MOGUYA_LOCAL_COMFYUI_API_KEY = 'env-local-key';
    process.env.MOGUYA_LOCAL_COMFYUI_CHECKPOINT = ' env-local.ckpt ';
    process.env.MOGUYA_LOCAL_COMFYUI_INSTALL_DIR = ' D:\\ComfyUI ';
    const rt = createWebRuntime({ dataDir: dir });
    let settings = await rt.getSettings();
    assert.deepEqual(settings.localComfyui, {
      enabled: true,
      baseUrl: 'http://127.0.0.1:9999',
      apiKey: 'env-local-key',
      defaultCheckpoint: 'env-local.ckpt',
      installDir: 'D:\\ComfyUI',
    });
    assert.deepEqual(settings.pluginSettings, {});
    await assert.rejects(fs.access(rt.settingsPath), '只读默认设置不应写文件');

    // 未显式 ENABLED，但给了本地 URL → 视为启用；同时支持 MOGUYA_COMFYUI_URL_LOCAL 别名
    delete process.env.MOGUYA_LOCAL_COMFYUI_ENABLED;
    delete process.env.MOGUYA_LOCAL_COMFYUI_URL;
    process.env.MOGUYA_COMFYUI_URL_LOCAL = 'http://127.0.0.1:7777';
    settings = await rt.getSettings();
    assert.equal(settings.localComfyui.enabled, true);
    assert.equal(settings.localComfyui.baseUrl, 'http://127.0.0.1:7777');

    // 无本地环境变量 → 回落默认 localComfyui
    for (const key of envKeys) delete process.env[key];
    settings = await rt.getSettings();
    assert.deepEqual(settings.localComfyui, DEFAULT_LOCAL_COMFYUI);
  } finally {
    restore();
    await cleanupTempDir(dir);
  }
});

test('saveSettings 规范化并持久化 models / comfyuiConfigs / localComfyui / pluginSettings，新 runtime 可读回', async () => {
  const dir = await makeTempDir('moguya-rt-');
  try {
    const rt = createWebRuntime({ dataDir: dir });
    const input = {
      models: [
        {
          id: 'm-1',
          name: ' 模型一 ',
          apiUrl: ' http://127.0.0.1:9000/v1 ',
          apiKey: 'sk-secret',
          model: 'gpt-image-1',
          capabilityKeys: ['remove_watermark', 'image_edit', 'remove_watermark', 42],
          protocol: 'openai-chat',
          isLocal: true,
          customFlag: 'keep-me',
        },
        {
          id: 'm-2',
          name: '',
          apiUrl: 'http://127.0.0.1:9001',
          apiKey: '',
          model: 'local-model',
          isLocal: true,
        },
      ],
      comfyuiConfigs: [
        {
          id: 'c-1',
          name: ' 本地 ComfyUI ',
          baseUrl: ' http://127.0.0.1:8188 ',
          enabled: false,
          defaultCheckpoint: ' model.ckpt ',
          apiKey: 'comfy-key',
        },
        { id: 'c-2', baseUrl: 'http://127.0.0.1:8189' },
      ],
      localComfyui: {
        enabled: true,
        baseUrl: ' http://127.0.0.1:8199 ',
        apiKey: 'local-key',
        defaultCheckpoint: ' local-checkpoint.ckpt ',
        installDir: ' D:\\ComfyUI ',
        unknownLocalField: 'drop-me',
      },
      pluginSettings: {
        'qwen-image-2.1-remove-object': {
          enabled: false,
          prompt: '  settings prompt  ',
          preserveSize: false,
          steps: '30',
          cfg: '5.5',
          denoise: 'bad-number',
          llmModelId: ' m-1 ',
          showCanvasAdjustBar: false,
          showSidebarConfig: false,
          customPluginFlag: 'keep-me',
        },
        'another-plugin': {
          enabled: true,
          prompt: '  comfy prompt ',
          negativePrompt: ' negative prompt ',
          checkpoint: ' ckpt.safetensors ',
          steps: 12,
          cfg: 6,
          denoise: 0.6,
          workflow: ' {"1":{}} ',
          brushSize: '40',
          seed: '9',
          comfyuiConfigId: ' c-1 ',
        },
      },
      canvasAutoFitViewport: true,
      unknownSetting: { a: 1 },
    };

    assert.deepEqual(await rt.saveSettings(input), { ok: true });
    const got = await rt.getSettings();
    assert.equal(got.models.length, 2);

    const m1 = got.models[0];
    assert.equal(m1.id, 'm-1');
    assert.equal(m1.name, '模型一');
    assert.equal(m1.apiUrl, 'http://127.0.0.1:9000/v1');
    assert.equal(m1.apiKey, 'sk-secret');
    assert.equal(m1.model, 'gpt-image-1');
    assert.deepEqual(m1.capabilityKeys, ['remove_watermark', 'image_edit']);
    assert.equal(m1.protocol, 'openai-chat');
    assert.equal(m1.isLocal, true);
    assert.equal(m1.customFlag, 'keep-me');

    const c1 = got.comfyuiConfigs[0];
    assert.equal(c1.name, '本地 ComfyUI');
    assert.equal(c1.baseUrl, 'http://127.0.0.1:8188');
    assert.equal(c1.enabled, false);
    assert.equal(c1.defaultCheckpoint, 'model.ckpt');
    assert.equal(c1.apiKey, 'comfy-key');
    const c2 = got.comfyuiConfigs[1];
    assert.equal(c2.id, 'c-2');
    assert.equal(c2.enabled, true);
    assert.equal('defaultCheckpoint' in c2, false);

    // localComfyui：只保留契约字段，baseUrl/defaultCheckpoint/installDir trim，enabled 仅 true 才启用
    assert.deepEqual(got.localComfyui, {
      enabled: true,
      baseUrl: 'http://127.0.0.1:8199',
      apiKey: 'local-key',
      defaultCheckpoint: 'local-checkpoint.ckpt',
      installDir: 'D:\\ComfyUI',
    });
    assert.equal('unknownLocalField' in got.localComfyui, false);

    // pluginSettings：字符串 trim、数字字符串转 number、非法数字丢弃、布尔字段修正、未知配置项保留
    const psLlm = got.pluginSettings['qwen-image-2.1-remove-object'];
    assert.equal(psLlm.enabled, false);
    assert.equal(psLlm.prompt, 'settings prompt');
    assert.equal(psLlm.preserveSize, false);
    assert.equal(psLlm.steps, 30);
    assert.equal(psLlm.cfg, 5.5);
    assert.equal('denoise' in psLlm, false, '非法数字字段应被丢弃');
    assert.equal(psLlm.llmModelId, 'm-1');
    assert.equal(psLlm.showCanvasAdjustBar, false);
    assert.equal(psLlm.showSidebarConfig, false);
    assert.equal(psLlm.customPluginFlag, 'keep-me');

    const psComfy = got.pluginSettings['another-plugin'];
    assert.equal(psComfy.enabled, true);
    assert.equal(psComfy.prompt, 'comfy prompt');
    assert.equal(psComfy.negativePrompt, 'negative prompt');
    assert.equal(psComfy.checkpoint, 'ckpt.safetensors');
    assert.equal(psComfy.steps, 12);
    assert.equal(psComfy.cfg, 6);
    assert.equal(psComfy.denoise, 0.6);
    assert.equal(psComfy.workflow, '{"1":{}}');
    assert.equal(psComfy.brushSize, 40);
    assert.equal(psComfy.seed, 9);
    assert.equal(psComfy.comfyuiConfigId, 'c-1');

    assert.equal(got.canvasAutoFitViewport, true);
    assert.deepEqual(got.unknownSetting, { a: 1 });

    // settings.json 落盘内容
    const raw = JSON.parse(await fs.readFile(rt.settingsPath, 'utf8'));
    assert.equal(raw.models[0].apiKey, 'sk-secret');
    assert.equal(raw.models[0].capabilityKeys.length, 2);
    assert.equal(raw.comfyuiConfigs[0].apiKey, 'comfy-key');
    assert.equal(raw.comfyuiConfigs[0].defaultCheckpoint, 'model.ckpt');
    assert.equal(raw.localComfyui.baseUrl, 'http://127.0.0.1:8199');
    assert.equal(raw.localComfyui.defaultCheckpoint, 'local-checkpoint.ckpt');
    assert.equal(raw.localComfyui.installDir, 'D:\\ComfyUI');
    assert.equal(raw.pluginSettings['qwen-image-2.1-remove-object'].prompt, 'settings prompt');
    assert.equal(raw.pluginSettings['qwen-image-2.1-remove-object'].steps, 30);
    assert.equal(raw.pluginSettings['qwen-image-2.1-remove-object'].enabled, false);
    assert.equal(raw.pluginSettings['another-plugin'].checkpoint, 'ckpt.safetensors');
    assert.equal(raw.canvasAutoFitViewport, true);

    // 新 runtime 从同一 dataDir 读回（JSON 往返会丢掉 undefined 字段，用 JSON 规范化比较）
    const rt2 = createWebRuntime({ dataDir: dir });
    assert.deepEqual(jsonCopy(await rt2.getSettings()), jsonCopy(got));
  } finally {
    await cleanupTempDir(dir);
  }
});

test('saveSettings 对非法顶层输入返回 ok:false，并规范化坏数组/缺省字段', async () => {
  const dir = await makeTempDir('moguya-rt-');
  try {
    const rt = createWebRuntime({ dataDir: dir });

    for (const bad of [null, [], 'text', 42]) {
      const res = await rt.saveSettings(bad);
      assert.equal(res.ok, false, `应拒绝 ${JSON.stringify(bad)}`);
      assert.equal(typeof res.error, 'string');
      assert.ok(res.error.length > 0);
    }

    // 非数组的 models / comfyuiConfigs 归一化为 []，其余字段保留
    assert.deepEqual(await rt.saveSettings({ models: null, comfyuiConfigs: 'bad', keep: 1 }), {
      ok: true,
    });
    let got = await rt.getSettings();
    assert.deepEqual(got.models, []);
    assert.deepEqual(got.comfyuiConfigs, []);
    assert.deepEqual(got.localComfyui, DEFAULT_LOCAL_COMFYUI);
    assert.deepEqual(got.pluginSettings, {});
    assert.equal(got.keep, 1);

    // 非对象条目被过滤；缺省值/非法枚举值被规范化
    assert.deepEqual(
      await rt.saveSettings({
        models: [
          null,
          'x',
          42,
          {
            id: 'm3',
            apiUrl: ' http://a ',
            capabilityKeys: 'bad',
            isLocal: 'yes',
            protocol: 'nope',
          },
        ],
        comfyuiConfigs: [null, 'x', {}, { baseUrl: 'http://c', defaultCheckpoint: '  ' }],
        keep: 2,
      }),
      { ok: true },
    );
    got = await rt.getSettings();
    assert.equal(got.models.length, 1);
    const model = got.models[0];
    assert.equal(model.id, 'm3');
    assert.equal(model.apiUrl, 'http://a');
    assert.equal(model.apiKey, '');
    assert.deepEqual(model.capabilityKeys, []);
    assert.equal(model.isLocal, false);
    assert.equal(model.protocol, 'openai-images');
    assert.equal(got.comfyuiConfigs.length, 1);
    const comfy = got.comfyuiConfigs[0];
    assert.match(comfy.id, /^comfy_[0-9a-f]+$/);
    assert.equal(comfy.baseUrl, 'http://c');
    assert.equal(comfy.enabled, true);
    assert.equal('defaultCheckpoint' in comfy, false);
    assert.equal(got.keep, 2);

    // {} 模型条目会补生成 id（不是被丢弃）；空名称的 ComfyUI 条目被过滤
    assert.deepEqual(
      await rt.saveSettings({
        models: [{}, { id: 'm4', apiUrl: 'http://b' }],
        comfyuiConfigs: [{}],
      }),
      { ok: true },
    );
    got = await rt.getSettings();
    assert.equal(got.models.length, 2);
    assert.match(got.models[0].id, /^model_[0-9a-f]+$/);
    assert.equal(got.models[1].id, 'm4');
    assert.deepEqual(got.comfyuiConfigs, []);

    // 无效的 localComfyui / pluginSettings：回落默认对象，过滤非对象插件条目并规范字段
    assert.deepEqual(
      await rt.saveSettings({
        models: [],
        comfyuiConfigs: [],
        localComfyui: 'bad',
        pluginSettings: ['bad'],
        keep: 3,
      }),
      { ok: true },
    );
    got = await rt.getSettings();
    assert.deepEqual(got.localComfyui, DEFAULT_LOCAL_COMFYUI);
    assert.deepEqual(got.pluginSettings, {});
    assert.equal(got.keep, 3);

    assert.deepEqual(
      await rt.saveSettings({
        models: [],
        comfyuiConfigs: [],
        localComfyui: {
          enabled: 'yes',
          baseUrl: '   ',
          apiKey: 42,
          defaultCheckpoint: '  ckpt.ckpt  ',
          installDir: null,
        },
        pluginSettings: {
          'qwen-image-2.1-remove-object': {
            enabled: true,
            prompt: 7,
            steps: 'abc',
            extraField: 'kept',
          },
          'another-plugin': { enabled: false, steps: '8', cfg: 'not-a-number' },
          'bad-number-entry': 42,
          'bad-null-entry': null,
          'bad-array-entry': [],
        },
      }),
      { ok: true },
    );
    got = await rt.getSettings();
    assert.deepEqual(got.localComfyui, {
      enabled: false,
      baseUrl: 'http://127.0.0.1:8188',
      apiKey: '',
      defaultCheckpoint: 'ckpt.ckpt',
      installDir: '',
    });
    assert.deepEqual(
      Object.keys(got.pluginSettings).sort(),
      ['another-plugin', 'qwen-image-2.1-remove-object'],
      '非对象插件配置条目应被过滤',
    );
    const realCfg = got.pluginSettings['qwen-image-2.1-remove-object'];
    assert.equal(realCfg.enabled, true);
    assert.equal('prompt' in realCfg, false, '非字符串 prompt 应删除');
    assert.equal('steps' in realCfg, false, '非法数字 steps 应删除');
    assert.equal(realCfg.extraField, 'kept');
    const otherCfg = got.pluginSettings['another-plugin'];
    assert.equal(otherCfg.enabled, false);
    assert.equal(otherCfg.steps, 8);
    assert.equal('cfg' in otherCfg, false, '非法数字 cfg 应删除');

    // 数值覆盖项为空串 / null / undefined 时应删除字段（回退插件默认值），不能被 Number() 变成 0；
    // 显式 0 与带空白的数字字符串仍应正常归一化
    assert.deepEqual(
      await rt.saveSettings({
        models: [],
        comfyuiConfigs: [],
        pluginSettings: {
          'another-plugin': {
            steps: '',
            cfg: null,
            denoise: undefined,
            brushSize: ' 40 ',
            seed: 0,
          },
        },
      }),
      { ok: true },
    );
    got = await rt.getSettings();
    const numericCfg = got.pluginSettings['another-plugin'];
    assert.equal('steps' in numericCfg, false, 'steps="" 应删除而不是变成 0');
    assert.equal('cfg' in numericCfg, false, 'cfg=null 应删除而不是变成 0');
    assert.equal('denoise' in numericCfg, false, 'denoise=undefined 应删除');
    assert.equal(numericCfg.brushSize, 40);
    assert.equal(numericCfg.seed, 0, '显式 0 应保留');

    // settings.json 损坏时 getSettings 抛出可读错误
    await fs.writeFile(rt.settingsPath, '{ this is not json', 'utf8');
    await assert.rejects(() => rt.getSettings(), /读取设置失败/);
  } finally {
    await cleanupTempDir(dir);
  }
});

test('项目全生命周期：create → list → saveDoc 大图抽离 → loadDoc 还原 → rename → cover → delete', async () => {
  const dir = await makeTempDir('moguya-rt-projects-');
  try {
    const rt = createWebRuntime({ dataDir: dir });

    // --- create ---
    const created = await rt.createProject({
      name: '测试项目',
      docWidth: 800,
      docHeight: 600,
      docBackgroundColor: '#102030',
    });
    assert.equal(created.ok, true);
    assert.match(created.id, /^img_[A-Za-z0-9_]+$/);
    const id = created.id;

    const doc0 = await rt.loadProjectDoc(id);
    assert.equal(doc0.ok, true);
    assert.equal(doc0.name, '测试项目');
    assert.equal(doc0.docWidth, 800);
    assert.equal(doc0.docHeight, 600);
    assert.equal(doc0.docBackgroundColor, '#102030');
    assert.deepEqual(doc0.objects, []);

    let rows = await rt.listProjects();
    let row = rows.find((r) => r.id === id);
    assert.ok(row, '新建项目应出现在列表中');
    assert.equal(row.name, '测试项目');
    assert.equal(row.cover_path, null);
    assert.equal('cover_url' in row, false);

    // --- saveDoc：大图 data URL 抽离为 asset: 引用；小图保持内联 ---
    const bigBuffer = await makeNoiseImageBuffer(256, 256);
    assert.ok(bigBuffer.length > 64 * 1024, '噪声大图应超过 64KB 内联阈值');
    const bigDataUrl = toDataUrl(bigBuffer, 'image/png');
    const smallBuffer = await makeImageBuffer({ width: 8, height: 8, color: '#ff0000' });
    const smallDataUrl = toDataUrl(smallBuffer, 'image/png');
    assert.ok(smallBuffer.length < 64 * 1024, '小图应低于 64KB 内联阈值');

    const bigObject = {
      id: 'obj-big',
      type: 'image',
      name: '大图',
      src: bigDataUrl,
      x: 10,
      y: 20,
      width: 256,
      height: 256,
      rotation: 0,
      opacity: 1,
    };
    const smallObject = {
      id: 'obj-small',
      type: 'image',
      src: smallDataUrl,
      x: 1,
      y: 2,
      width: 8,
      height: 8,
    };
    const textObject = { id: 'obj-text', type: 'text', text: 'hello', x: 0, y: 0 };

    const saved = await rt.saveProjectDoc({
      id,
      name: '改名后的项目',
      docWidth: 1024,
      docHeight: 768,
      docBackgroundColor: '#000000',
      objects: [bigObject, smallObject, textObject],
    });
    assert.deepEqual(saved, { ok: true });

    // document.json：大图变 asset: 引用，不含大段 base64；小图/非图片对象保持原样
    const projectDir = path.join(rt.projectsRoot, id);
    const raw = JSON.parse(await fs.readFile(path.join(projectDir, 'document.json'), 'utf8'));
    assert.equal(raw.docWidth, 1024);
    assert.equal(raw.docHeight, 768);
    assert.equal(raw.docBackgroundColor, '#000000');
    assert.equal(raw.objects.length, 3);
    assert.match(raw.objects[0].src, /^asset:[0-9a-f-]{36}\.png$/);
    assert.equal(raw.objects[0].src.includes('base64'), false);
    assert.equal(JSON.stringify(raw).includes(bigBuffer.toString('base64').slice(0, 120)), false);
    assert.equal(raw.objects[1].src, smallDataUrl);
    assert.deepEqual(raw.objects[2], textObject);

    // 资源文件写入 assets/<uuid>.png，内容与原图字节一致
    const assetsDir = path.join(projectDir, 'assets');
    const assetFiles = await fs.readdir(assetsDir);
    assert.equal(assetFiles.length, 1);
    const assetUuid = raw.objects[0].src.slice('asset:'.length);
    assert.ok(assetFiles[0].startsWith(assetUuid));
    assert.equal(path.extname(assetFiles[0]), '.png');
    const assetDisk = await fs.readFile(path.join(assetsDir, assetFiles[0]));
    assert.ok(assetDisk.equals(bigBuffer), 'asset 文件应保存原始 PNG 字节');

    // --- loadDoc：asset: 还原为 data URL ---
    const loaded = await rt.loadProjectDoc(id);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.name, '改名后的项目');
    assert.equal(loaded.docWidth, 1024);
    assert.equal(loaded.docHeight, 768);
    assert.equal(loaded.docBackgroundColor, '#000000');
    assert.equal(loaded.objects.length, 3);
    assert.deepEqual(loaded.objects[0], { ...bigObject, src: bigDataUrl });
    assert.ok(decodeDataUrl(loaded.objects[0].src).buffer.equals(bigBuffer));
    assert.equal(loaded.objects[1].src, smallDataUrl);
    assert.deepEqual(loaded.objects[2], textObject);

    // list 同步显示新名称 / 新尺寸
    rows = await rt.listProjects();
    row = rows.find((r) => r.id === id);
    assert.equal(row.name, '改名后的项目');
    assert.equal(row.doc_width, 1024);
    assert.equal(row.doc_height, 768);
    assert.equal(row.cover_path, null);

    // --- rename ---
    assert.deepEqual(await rt.renameProject(id, ' 新名字 '), { ok: true });
    const renamedRow = (await rt.listProjects()).find((r) => r.id === id);
    assert.equal(renamedRow.name, '新名字');
    assert.deepEqual(await rt.renameProject(id, '   '), { ok: false, error: '名称不能为空' });
    assert.equal((await rt.loadProjectDoc(id)).name, '新名字');

    // --- cover ---
    const coverBuffer = await makeImageBuffer({ width: 160, height: 120, color: '#abcdef' });
    const coverDataUrl = toDataUrl(coverBuffer, 'image/png');
    assert.deepEqual(await rt.saveProjectCover(id, coverDataUrl), { ok: true });
    const coverRead = await rt.readProjectCover(id);
    assert.ok(Buffer.isBuffer(coverRead));
    assert.ok(coverRead.equals(coverBuffer), '读回的封面字节应与写入一致');

    rows = await rt.listProjects();
    const coveredRow = rows.find((r) => r.id === id);
    assert.equal(coveredRow.cover_path, 'cover.png');
    assert.equal(
      coveredRow.cover_url,
      `/api/image-projects/${encodeURIComponent(id)}/cover?v=${encodeURIComponent(coveredRow.updated_at)}`,
    );
    assert.ok(coveredRow.cover_url.startsWith('/api/image-projects/'));

    // 无 data URL 前缀的纯 base64 也可保存；空封面返回可读错误
    assert.deepEqual(await rt.saveProjectCover(id, coverBuffer.toString('base64')), { ok: true });
    assert.ok((await rt.readProjectCover(id)).equals(coverBuffer));
    assert.deepEqual(await rt.saveProjectCover(id, '   '), { ok: false, error: '封面为空' });
    assert.ok((await rt.readProjectCover(id)).equals(coverBuffer), '空封面保存失败不应破坏旧封面');

    // --- delete ---
    assert.deepEqual(await rt.deleteProject(id), { ok: true });
    assert.deepEqual(await rt.listProjects(), []);
    const gone = await rt.loadProjectDoc(id);
    assert.equal(gone.ok, false);
    assert.match(gone.error, /项目不存在/);
    assert.equal(await rt.readProjectCover(id), null);
    assert.deepEqual(await rt.deleteProject(id), { ok: false, error: '项目不存在' });
    await assert.rejects(fs.access(projectDir), '删除后项目目录应被移除');
  } finally {
    await cleanupTempDir(dir);
  }
});

test('项目 asset 内容复用：同一项目连续保存相同大图只落盘 1 个 asset（内容一致、loadDoc 还原），不同图片各自新增', async () => {
  const dir = await makeTempDir('moguya-rt-asset-reuse-');
  try {
    const rt = createWebRuntime({ dataDir: dir });
    const created = await rt.createProject({ name: '资源复用项目' });
    assert.equal(created.ok, true);
    const id = created.id;
    const projectDir = path.join(rt.projectsRoot, id);
    const assetsDir = path.join(projectDir, 'assets');

    const bigBuffer = await makeNoiseImageBuffer(256, 256);
    const bigDataUrl = toDataUrl(bigBuffer, 'image/png');
    assert.ok(bigBuffer.length > 64 * 1024, '噪声大图应超过 64KB 内联阈值');
    const bigObject = {
      id: 'obj-big',
      type: 'image',
      name: '大图',
      src: bigDataUrl,
      x: 10,
      y: 20,
      width: 256,
      height: 256,
      rotation: 0,
      opacity: 1,
    };
    const docBase = {
      name: '自动保存',
      docWidth: 800,
      docHeight: 600,
      docBackgroundColor: '#102030',
    };
    const readDiskDoc = async () =>
      JSON.parse(await fs.readFile(path.join(projectDir, 'document.json'), 'utf8'));
    const readAssets = async () => (await fs.readdir(assetsDir)).sort();

    // 1) 首次保存：UUID 命名 + .png 扩展，资源内容 == 原图字节
    assert.deepEqual(await rt.saveProjectDoc({ id, ...docBase, objects: [bigObject] }), { ok: true });
    const firstDoc = await readDiskDoc();
    const firstSrc = firstDoc.objects[0].src;
    assert.match(firstSrc, /^asset:[0-9a-f-]{36}\.png$/);
    const firstFileName = firstSrc.slice('asset:'.length);
    assert.deepEqual(await readAssets(), [firstFileName]);
    const assetPath = path.join(assetsDir, firstFileName);
    const firstStat = await fs.stat(assetPath);
    assert.ok((await fs.readFile(assetPath)).equals(bigBuffer), 'asset 文件应保存原图字节');

    // 2) 第二次保存相同大图（客户端仍发 data URL，如自动保存）：复用原 asset，不新增文件、不重写内容
    assert.deepEqual(
      await rt.saveProjectDoc({
        id,
        ...docBase,
        name: '自动保存 2',
        objects: [{ ...bigObject, x: 42 }],
      }),
      { ok: true },
    );
    const secondDoc = await readDiskDoc();
    assert.equal(secondDoc.objects[0].src, firstSrc, '第二次保存应复用同一个 asset: 引用');
    assert.equal(secondDoc.objects[0].x, 42, '其他对象字段应随新文档保存');
    assert.deepEqual(await readAssets(), [firstFileName], 'assets 目录仍应只有 1 个文件');
    const secondStat = await fs.stat(assetPath);
    assert.equal(secondStat.size, firstStat.size);
    assert.equal(secondStat.mtimeMs, firstStat.mtimeMs, '复用时不应重新写 asset 文件');
    assert.ok((await fs.readFile(assetPath)).equals(bigBuffer), '复用后文件内容应保持一致');

    // 3) loadDoc：asset 还原为 data URL，字节一致
    const loaded = await rt.loadProjectDoc(id);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.name, '自动保存 2', '名称随第二次保存更新（meta.json）');
    assert.equal(loaded.objects.length, 1);
    assert.equal(loaded.objects[0].src, bigDataUrl);
    assert.ok(decodeDataUrl(loaded.objects[0].src).buffer.equals(bigBuffer));
    assert.equal(loaded.objects[0].x, 42);

    // 4) 新图：内容不同 → 新增第二个 asset，原 asset 仍在且内容不变
    const otherBuffer = await makeNoiseImageBuffer(240, 240);
    assert.ok(otherBuffer.length > 64 * 1024, '第二张噪声大图也应超过 64KB 内联阈值');
    const otherDataUrl = toDataUrl(otherBuffer, 'image/png');
    const otherObject = {
      id: 'obj-other',
      type: 'image',
      src: otherDataUrl,
      x: 0,
      y: 0,
      width: 240,
      height: 240,
    };
    assert.deepEqual(
      await rt.saveProjectDoc({ id, ...docBase, objects: [bigObject, otherObject] }),
      { ok: true },
    );
    const thirdDoc = await readDiskDoc();
    assert.equal(thirdDoc.objects[0].src, firstSrc, '相同大图应继续复用');
    assert.match(thirdDoc.objects[1].src, /^asset:[0-9a-f-]{36}\.png$/);
    assert.notEqual(thirdDoc.objects[1].src, firstSrc);
    const threeFiles = await readAssets();
    assert.equal(threeFiles.length, 2, '不同图片应各自新增 asset');
    assert.ok(threeFiles.includes(firstFileName));
    assert.ok((await fs.readFile(path.join(assetsDir, firstFileName))).equals(bigBuffer));
    const otherFileName = thirdDoc.objects[1].src.slice('asset:'.length);
    assert.ok((await fs.readFile(path.join(assetsDir, otherFileName))).equals(otherBuffer));

    // 5) 再次保存这两张图 → 仍为 2 个文件
    assert.deepEqual(
      await rt.saveProjectDoc({ id, ...docBase, objects: [bigObject, otherObject] }),
      { ok: true },
    );
    assert.equal((await readAssets()).length, 2, '两张相同图片再次保存不应新增 asset');
    const loadedTwo = await rt.loadProjectDoc(id);
    assert.equal(loadedTwo.objects[0].src, bigDataUrl);
    assert.equal(loadedTwo.objects[1].src, otherDataUrl);
    assert.ok(decodeDataUrl(loadedTwo.objects[1].src).buffer.equals(otherBuffer));

    // 6) 删除项目：整个项目目录/asset 被移除；哈希索引也应清理
    const savedMeta = JSON.parse(await fs.readFile(path.join(projectDir, 'meta.json'), 'utf8'));
    assert.deepEqual(await rt.deleteProject(id), { ok: true });
    await assert.rejects(fs.access(projectDir), '删除后项目目录应被移除');
    await assert.rejects(fs.access(assetsDir), '删除后 asset 目录应被移除');

    // 7) 模拟从备份恢复同一项目目录，但旧 asset 文件名下已是不同内容：
    //    若 deleteProject 没清理哈希索引，相同大图会被误判为已存在而复用旧文件；正确行为是重新落盘新 asset。
    await fs.mkdir(assetsDir, { recursive: true });
    await fs.writeFile(path.join(projectDir, 'meta.json'), JSON.stringify(savedMeta, null, 2), 'utf8');
    const staleBytes = Buffer.from('stale-content-from-old-asset', 'utf8');
    await fs.writeFile(path.join(assetsDir, firstFileName), staleBytes);
    assert.deepEqual(
      await rt.saveProjectDoc({ id, ...docBase, objects: [bigObject] }),
      { ok: true },
    );
    const recreatedDoc = await readDiskDoc();
    assert.match(recreatedDoc.objects[0].src, /^asset:[0-9a-f-]{36}\.png$/);
    assert.notEqual(
      recreatedDoc.objects[0].src,
      firstSrc,
      'deleteProject 应清理哈希索引，不能把旧文件名当作相同大图复用',
    );
    const recreatedFiles = await readAssets();
    assert.equal(recreatedFiles.length, 2, '旧文件内容不同 → 大图应写入新的 asset 文件');
    assert.ok(
      (await fs.readFile(path.join(assetsDir, firstFileName))).equals(staleBytes),
      '旧 asset 文件不应被误复用或覆盖',
    );
    const recreatedSrcFile = recreatedDoc.objects[0].src.slice('asset:'.length);
    assert.notEqual(recreatedSrcFile, firstFileName);
    assert.ok((await fs.readFile(path.join(assetsDir, recreatedSrcFile))).equals(bigBuffer));
    assert.equal((await rt.loadProjectDoc(id)).objects[0].src, bigDataUrl);

    // 8) 之后新项目保存同一大图会生成自己的新 asset 引用（不复用已删项目的资源）
    const next = await rt.createProject({ name: '删除后新项目' });
    assert.equal(next.ok, true);
    assert.deepEqual(
      await rt.saveProjectDoc({ id: next.id, ...docBase, objects: [bigObject] }),
      { ok: true },
    );
    const nextProjectDir = path.join(rt.projectsRoot, next.id);
    const nextDoc = JSON.parse(
      await fs.readFile(path.join(nextProjectDir, 'document.json'), 'utf8'),
    );
    assert.match(nextDoc.objects[0].src, /^asset:[0-9a-f-]{36}\.png$/);
    assert.notEqual(
      nextDoc.objects[0].src,
      firstSrc,
      '新项目应生成自己的 asset，不应指向已删除项目的文件',
    );
    const nextAssetFiles = await fs.readdir(path.join(nextProjectDir, 'assets'));
    assert.equal(nextAssetFiles.length, 1);
    assert.ok(
      (await fs.readFile(path.join(nextProjectDir, 'assets', nextAssetFiles[0]))).equals(bigBuffer),
    );
    assert.equal((await rt.loadProjectDoc(next.id)).objects[0].src, bigDataUrl);
  } finally {
    await cleanupTempDir(dir);
  }
});

test('项目 asset 复用（并发保存）：同一项目并发两次 saveProjectDoc 相同大图 → 串行落盘只生成 1 个 asset，两次均返回 {ok:true}', async () => {
  const dir = await makeTempDir('moguya-rt-asset-concurrent-');
  try {
    const rt = createWebRuntime({ dataDir: dir });
    const created = await rt.createProject({ name: '并发保存项目' });
    assert.equal(created.ok, true);
    const id = created.id;
    const projectDir = path.join(rt.projectsRoot, id);
    const assetsDir = path.join(projectDir, 'assets');
    const bigBuffer = await makeNoiseImageBuffer(256, 256);
    const bigDataUrl = toDataUrl(bigBuffer, 'image/png');
    const imageObject = {
      id: 'obj-big',
      type: 'image',
      src: bigDataUrl,
      x: 0,
      y: 0,
      width: 256,
      height: 256,
    };

    // 模拟自动保存与手动保存同时触发：两个 data URL 请求几乎同时进入写入队列
    const [first, second] = await Promise.all([
      rt.saveProjectDoc({
        id,
        name: '自动保存 A',
        docWidth: 800,
        docHeight: 600,
        objects: [{ ...imageObject, x: 1 }],
      }),
      rt.saveProjectDoc({
        id,
        name: '自动保存 B',
        docWidth: 800,
        docHeight: 600,
        objects: [{ ...imageObject, x: 2 }],
      }),
    ]);
    assert.deepEqual(first, { ok: true }, '第一个并发保存应返回 {ok:true}');
    assert.deepEqual(second, { ok: true }, '第二个并发保存应返回 {ok:true}');

    const files = await fs.readdir(assetsDir);
    assert.equal(files.length, 1, '串行写入后相同大图只应落盘 1 个 asset');
    const diskDoc = JSON.parse(
      await fs.readFile(path.join(projectDir, 'document.json'), 'utf8'),
    );
    assert.equal(diskDoc.objects[0].x, 2);
    assert.equal(diskDoc.objects[0].src, `asset:${files[0]}`);
    assert.ok((await fs.readFile(path.join(assetsDir, files[0]))).equals(bigBuffer));

    const loaded = await rt.loadProjectDoc(id);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.name, '自动保存 B');
    assert.equal(loaded.objects[0].src, bigDataUrl);
    assert.ok(decodeDataUrl(loaded.objects[0].src).buffer.equals(bigBuffer));
  } finally {
    await cleanupTempDir(dir);
  }
});

test('createProject 默认值/尺寸边界；非法项目 id、缺失项目与 list 杂项过滤', async () => {
  const dir = await makeTempDir('moguya-rt-invalid-');
  try {
    const rt = createWebRuntime({ dataDir: dir });

    // create 默认值
    const defaulted = await rt.createProject(null);
    assert.equal(defaulted.ok, true);
    assert.match(defaulted.id, /^img_[A-Za-z0-9_]+$/);
    let doc = await rt.loadProjectDoc(defaulted.id);
    assert.equal(doc.name, '未命名项目');
    assert.equal(doc.docWidth, 1024);
    assert.equal(doc.docHeight, 768);
    assert.equal(doc.docBackgroundColor, '#ffffff');
    assert.deepEqual(doc.objects, []);

    // create 边界：名称 trim、宽高 clamp
    const bounded = await rt.createProject({
      name: '  边界项目  ',
      docWidth: 999999,
      docHeight: -10,
      docBackgroundColor: '#123456',
    });
    assert.equal(bounded.ok, true);
    doc = await rt.loadProjectDoc(bounded.id);
    assert.equal(doc.name, '边界项目');
    assert.equal(doc.docWidth, 20000);
    assert.equal(doc.docHeight, 1);
    assert.equal(doc.docBackgroundColor, '#123456');

    // 非法 id：所有入口都应拒绝，且不触碰文件系统
    const invalidIds = [
      '../evil',
      '..\\evil',
      'img_ok/../../x',
      'bad-id',
      '',
      'img_ok;rm',
      'img_ok?x',
      'img_ok space',
      'img_',
    ];
    for (const bad of invalidIds) {
      const loaded = await rt.loadProjectDoc(bad);
      assert.equal(loaded.ok, false);
      assert.match(loaded.error, /项目 id 非法/, `loadProjectDoc(${JSON.stringify(bad)})`);

      const renamed = await rt.renameProject(bad, 'x');
      assert.equal(renamed.ok, false);
      assert.match(renamed.error, /项目 id 非法/);

      const deleted = await rt.deleteProject(bad);
      assert.equal(deleted.ok, false);
      assert.match(deleted.error, /项目 id 非法/);

      const savedDoc = await rt.saveProjectDoc({ id: bad, objects: [] });
      assert.equal(savedDoc.ok, false);
      assert.match(savedDoc.error, /项目 id 非法/);

      const savedCover = await rt.saveProjectCover(bad, 'AAAA');
      assert.equal(savedCover.ok, false);
      assert.match(savedCover.error, /项目 id 非法/);

      assert.equal(await rt.readProjectCover(bad), null);
    }

    // 合法格式但不存在的项目
    const missingId = 'img_missing_project';
    const missingResults = [
      await rt.loadProjectDoc(missingId),
      await rt.renameProject(missingId, 'x'),
      await rt.deleteProject(missingId),
      await rt.saveProjectDoc({ id: missingId, objects: [] }),
      await rt.saveProjectCover(missingId, 'AAAA'),
    ];
    for (const res of missingResults) {
      assert.equal(res.ok, false);
      assert.match(res.error, /项目不存在/);
    }
    assert.equal(await rt.readProjectCover(missingId), null);

    // saveProjectDoc 的基本输入校验
    assert.deepEqual(await rt.saveProjectDoc(null), { ok: false, error: '请求无效' });
    assert.deepEqual(await rt.saveProjectDoc({ id: defaulted.id, objects: 'not-array' }), {
      ok: false,
      error: 'objects 必须为数组',
    });

    // list 忽略非项目目录、伪造 meta 与普通文件
    await fs.mkdir(path.join(rt.projectsRoot, 'junk-not-project'), { recursive: true });
    await fs.writeFile(
      path.join(rt.projectsRoot, 'junk-not-project', 'meta.json'),
      JSON.stringify({ id: 'junk-not-project' }),
    );
    await fs.mkdir(path.join(rt.projectsRoot, 'img_spoof'), { recursive: true });
    await fs.writeFile(
      path.join(rt.projectsRoot, 'img_spoof', 'meta.json'),
      JSON.stringify({ id: 'img_other' }),
    );
    await fs.writeFile(path.join(rt.projectsRoot, 'stray.txt'), 'x');

    const rows = await rt.listProjects();
    assert.deepEqual(
      rows.map((r) => r.id).sort(),
      [defaulted.id, bounded.id].sort(),
    );
  } finally {
    await cleanupTempDir(dir);
  }
});
