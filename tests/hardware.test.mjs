/**
 * 本地显卡 / 显存匹配 / 安装前显存闸门测试（全 mock，零外网）。
 *
 * 覆盖：
 *   - nvidia-smi / Windows CIM / macOS system_profiler 解析；快照归一与启动摘要
 *   - MOGUYA_HARDWARE_MOCK / MOGUYA_HARDWARE_DISABLE 与缓存 / resetHardwareCache
 *   - evaluateHardwareFit：recommended / tight / insufficient / unknown（无显卡、显存未知、未声明）
 *   - 8 个真实插件 manifest.hardware 声明；publicManifest.hardware 归一化；listPlugins 仅传入 hardware 时附加 hardwareFit
 *   - startPluginInstall 显存闸门：不足无确认 → 拦截且不创建任务/不下载；确认 true → 启动；
 *     推荐显存或未传 hardware → 照常启动；已安装后不重复拦截
 *   - HTTP：GET /api/hardware、POST /api/hardware/refresh、health.hardware、/api/plugins hardwareFit、
 *     POST /api/plugins/:id/install 的 ack 语义（200 + hardware_mismatch）与真实 8 GB 机器上的 RealRestorer 拦截
 */
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  GIB,
  buildHardwareSnapshot,
  detectHardware,
  formatHardwareStartupLine,
  formatVramGb,
  getHardwareSnapshot,
  parseNvidiaSmiOutput,
  parseSystemProfilerOutput,
  parseWindowsVideoControllers,
  resetHardwareCache,
} from '../server/hardware.mjs';
import {
  HARDWARE_FIT_STATUSES,
  describeHardwareFit,
  evaluateHardwareFit,
  hardwareFitRequiresAck,
  normalizeHardwareSpec,
} from '../server/pluginHardware.mjs';
import {
  getPluginInstallJob,
  listPlugins,
  resetPluginInstallJobs,
  startPluginInstall,
} from '../server/pluginHost.mjs';
import { createWebApi } from '../server/httpApi.mjs';
import {
  PLUGINS_ROOT,
  REALRESTORER_PLUGIN_ID,
  REAL_PLUGIN_ID,
  SD15_PLUGIN_ID,
  FLUX_PLUGIN_ID,
  PROMPT_EDIT_PLUGIN_ID,
  OUTPAINT_PLUGIN_ID,
  TEXT_TO_IMAGE_PLUGIN_ID,
  MATTING_PLUGIN_ID,
  clearMoguyaEnv,
  cleanupTempDir,
  createQwenPluginFixture,
  fetchJson,
  makeTempDir,
  quietLog,
  startApiServer,
  startMockModelFiles,
} from './helpers/mockServers.mjs';

const HARDWARE_ENV_KEYS = ['MOGUYA_HARDWARE_MOCK', 'MOGUYA_HARDWARE_DISABLE', 'MOGUYA_HARDWARE_CACHE_MS'];
const ALL_PLUGIN_IDS = [
  REAL_PLUGIN_ID,
  SD15_PLUGIN_ID,
  FLUX_PLUGIN_ID,
  PROMPT_EDIT_PLUGIN_ID,
  OUTPAINT_PLUGIN_ID,
  TEXT_TO_IMAGE_PLUGIN_ID,
  REALRESTORER_PLUGIN_ID,
  MATTING_PLUGIN_ID,
];
const EXPECTED_HARDWARE = {
  [REAL_PLUGIN_ID]: { quantization: 'int8', min: 12, rec: 16, labelIncludes: 'INT8' },
  [SD15_PLUGIN_ID]: {
    quantization: 'fp16',
    min: 4,
    rec: 6,
    label: 'FP16（SD 1.5 Inpainting 单 Checkpoint）',
  },
  [FLUX_PLUGIN_ID]: {
    quantization: 'mixed',
    min: 16,
    rec: 24,
    label: 'bf16 主模型 + FP8 T5 文本编码器',
  },
  [PROMPT_EDIT_PLUGIN_ID]: { quantization: 'int8', min: 12, rec: 16, labelIncludes: 'INT8' },
  [OUTPAINT_PLUGIN_ID]: { quantization: 'int8', min: 12, rec: 16, labelIncludes: 'INT8' },
  [TEXT_TO_IMAGE_PLUGIN_ID]: { quantization: 'int8', min: 12, rec: 16, labelIncludes: 'INT8' },
  [REALRESTORER_PLUGIN_ID]: {
    quantization: 'bf16',
    min: 24,
    rec: 40,
    label: 'bf16（12B 主模型 + Qwen2.5-VL 文本编码器）',
  },
  [MATTING_PLUGIN_ID]: {
    quantization: 'int8',
    min: 12,
    rec: 16,
    label: 'INT8（Qwen-Image 2.1 扩散 + Qwen3-VL 8B INT8）',
  },
};

let savedHardwareEnv = {};

beforeEach(() => {
  savedHardwareEnv = {};
  for (const key of HARDWARE_ENV_KEYS) {
    savedHardwareEnv[key] = process.env[key];
    delete process.env[key];
  }
  resetHardwareCache();
  resetPluginInstallJobs();
});

afterEach(() => {
  for (const key of HARDWARE_ENV_KEYS) {
    if (savedHardwareEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedHardwareEnv[key];
  }
  resetHardwareCache();
  resetPluginInstallJobs();
});

/** 直接构造一个「已探测」的硬件快照（不读环境、不探测系统）。 */
function snapshotWithVram(vramGb, name = 'Mock GPU') {
  const bytes = Math.round(vramGb * GIB);
  return buildHardwareSnapshot(
    [
      {
        name,
        vendor: 'nvidia',
        vramTotalBytes: bytes,
        vramFreeBytes: Math.round(bytes * 0.75),
        driver: '572.83',
        source: 'mock',
      },
    ],
    { source: 'mock' },
  );
}

/** 按 manifest 的 HF URL pathname 构造 mock 文件表（安装器会把 HF 地址重写到 MOGUYA_HF_ENDPOINT）。 */
function modelFilesToHfMap(manifest, modelFiles) {
  const files = {};
  for (const model of manifest.install.models) {
    const file = modelFiles.find((f) => f.path === model.path);
    assert.ok(file, `fixture 缺少模型文件：${model.path}`);
    files[new URL(model.url).pathname] = file.content;
  }
  return files;
}

async function waitForJob(pluginId, { timeoutMs = 15_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = getPluginInstallJob(pluginId);
    if (job && (job.state === 'done' || job.state === 'error')) return job;
    if (Date.now() > deadline) {
      throw new Error(`等待安装任务超时（${pluginId}，最后状态 ${job?.state || 'null'}）`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function listDirFiles(dir) {
  const out = [];
  async function walk(current, prefix) {
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(current, entry.name), rel);
      else out.push(rel);
    }
  }
  await walk(dir, '');
  return out.sort();
}

// ---------------------------------------------------------------------------
// 解析与快照
// ---------------------------------------------------------------------------

test('parseNvidiaSmiOutput：解析多卡名称/总显存/空闲显存/驱动（MB → 字节），忽略非法行', () => {
  const text = [
    'NVIDIA GeForce RTX 5060 Laptop GPU, 8188, 7200, 572.83',
    'NVIDIA GeForce RTX 4090, 24564, 20000, 572.83',
    '',
    'garbage line without numbers',
    'Broken GPU, 0, 0, 572.83',
  ].join('\n');
  const gpus = parseNvidiaSmiOutput(text);
  assert.equal(gpus.length, 2);
  const [laptop, desktop] = gpus;
  assert.equal(laptop.name, 'NVIDIA GeForce RTX 5060 Laptop GPU');
  assert.equal(laptop.vendor, 'nvidia');
  assert.equal(laptop.vramTotalBytes, 8188 * 1024 * 1024);
  assert.equal(laptop.vramFreeBytes, 7200 * 1024 * 1024);
  assert.equal(laptop.driver, '572.83');
  assert.equal(laptop.source, 'nvidia-smi');
  assert.equal(desktop.name, 'NVIDIA GeForce RTX 4090');
  assert.equal(desktop.vramTotalBytes, 24564 * 1024 * 1024);
  assert.deepEqual(parseNvidiaSmiOutput(''), []);
  assert.deepEqual(parseNvidiaSmiOutput(null), []);
});

test('parseWindowsVideoControllers：解析 CIM JSON（数组/单对象），过滤虚拟显示设备并保留显存未知；非法 JSON 返回 []', () => {
  const json = JSON.stringify([
    { Name: 'NVIDIA GeForce RTX 5060 Laptop GPU', DriverVersion: '32.0.15.7283' },
    { Name: 'OrayIddDriver Device', DriverVersion: '1.0.0.0' },
    { Name: 'Microsoft Basic Display Adapter', DriverVersion: '10.0' },
    { Name: 'Intel(R) UHD Graphics', DriverVersion: '31.0.101' },
  ]);
  const gpus = parseWindowsVideoControllers(json);
  assert.equal(gpus.length, 2);
  assert.equal(gpus[0].name, 'NVIDIA GeForce RTX 5060 Laptop GPU');
  assert.equal(gpus[0].vendor, 'nvidia');
  assert.equal(gpus[0].vramTotalBytes, null, 'CIM 显存不可靠，不能参与匹配');
  assert.equal(gpus[0].vramFreeBytes, null);
  assert.equal(gpus[0].driver, '32.0.15.7283');
  assert.equal(gpus[0].source, 'windows-cim');
  assert.equal(gpus[1].name, 'Intel(R) UHD Graphics');
  assert.equal(gpus[1].vendor, 'intel');

  const single = parseWindowsVideoControllers(
    JSON.stringify({ Name: 'AMD Radeon RX 7900 XTX', DriverVersion: '31.0' }),
  );
  assert.equal(single.length, 1);
  assert.equal(single[0].vendor, 'amd');
  assert.deepEqual(parseWindowsVideoControllers('not json'), []);
  assert.deepEqual(parseWindowsVideoControllers('[]'), []);
});

test('parseSystemProfilerOutput：解析 macOS SPDisplaysDataType 的型号与 VRAM 文本（GB/MB）', () => {
  const json = JSON.stringify({
    SPDisplaysDataType: [
      { sppci_model: 'Apple M3 Max', _spdisplays_vram: '48 GB' },
      { _name: 'Apple M2', spdisplays_vram: '8 GB' },
      { sppci_model: 'Mystery GPU', _spdisplays_vram: '8192 MB' },
    ],
  });
  const gpus = parseSystemProfilerOutput(json);
  assert.equal(gpus.length, 3);
  assert.equal(gpus[0].name, 'Apple M3 Max');
  assert.equal(gpus[0].vendor, 'apple');
  assert.equal(gpus[0].vramTotalBytes, 48 * GIB);
  assert.equal(gpus[0].source, 'system_profiler');
  assert.equal(gpus[1].name, 'Apple M2');
  assert.equal(gpus[1].vramTotalBytes, 8 * GIB);
  assert.equal(gpus[2].vramTotalBytes, 8192 * 1024 * 1024);
  assert.equal(gpus[2].vramFreeBytes, null);
  assert.deepEqual(parseSystemProfilerOutput('nope'), []);
});

test('buildHardwareSnapshot / formatVramGb / formatHardwareStartupLine：主显卡取总显存最大者、无显存降级、摘要与提示', () => {
  const snapshot = buildHardwareSnapshot(
    [
      { name: 'Intel UHD', vendor: 'intel', vramTotalBytes: null },
      { name: 'RTX 5060 Laptop', vendor: 'nvidia', vramTotalBytes: 8 * GIB, vramFreeBytes: 6 * GIB, driver: '572.83' },
      { name: 'RTX 4090', vendor: 'nvidia', vramTotalBytes: 24 * GIB },
    ],
    { source: 'nvidia-smi', warnings: ['w1', '', 42] },
  );
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.gpus.length, 3);
  assert.equal(snapshot.primary.name, 'RTX 4090');
  assert.equal(snapshot.vramGb, 24);
  assert.equal(snapshot.vramFreeBytes, null);
  assert.equal(snapshot.summary, 'RTX 4090 · 24 GB 显存');
  assert.deepEqual(snapshot.warnings, ['w1']);
  assert.equal(formatVramGb(8 * GIB), '8.0 GB');
  assert.equal(formatVramGb(24 * GIB), '24 GB');
  assert.equal(formatVramGb(0), '');

  const thin = buildHardwareSnapshot([{ name: 'Intel UHD', vramTotalBytes: null }], { source: 'windows-cim' });
  assert.equal(thin.available, true);
  assert.equal(thin.primary.name, 'Intel UHD');
  assert.equal(thin.vramGb, null);
  assert.equal(thin.summary, 'Intel UHD（显存未知）');

  const empty = buildHardwareSnapshot([], { source: 'none', warnings: ['未找到显卡'] });
  assert.equal(empty.available, false);
  assert.equal(empty.primary, null);
  assert.equal(empty.summary, '未检测到本地显卡');
  assert.match(formatHardwareStartupLine(empty), /未检测到可用显卡/);
  assert.match(formatHardwareStartupLine(snapshot), /本地显卡：RTX 4090 · 24 GB 显存/);
  const disabled = buildHardwareSnapshot([], { source: 'disabled' });
  assert.match(formatHardwareStartupLine(disabled), /检测已禁用/);
  assert.equal(formatHardwareStartupLine(null), '本地显卡：尚未检测');
});

// ---------------------------------------------------------------------------
// 环境变量 / 缓存
// ---------------------------------------------------------------------------

test('MOGUYA_HARDWARE_MOCK 覆盖真实探测：8 GB mock → 快照/摘要/不缓存；MOGUYA_HARDWARE_DISABLE=1 → 未检测且不拦截', async () => {
  process.env.MOGUYA_HARDWARE_MOCK = JSON.stringify([
    { name: 'Mock 8GB', vramTotalMb: 8192, vramFreeMb: 6144, driver: '999.1' },
  ]);
  const mock = await getHardwareSnapshot();
  assert.equal(mock.source, 'mock');
  assert.equal(mock.available, true);
  assert.equal(mock.gpus.length, 1);
  assert.equal(mock.primary.name, 'Mock 8GB');
  assert.equal(mock.vramGb, 8);
  assert.equal(mock.vramTotalBytes, 8 * GIB);
  assert.equal(mock.summary, 'Mock 8GB · 8.0 GB 显存');
  assert.equal(mock.cached, false, 'mock 模式不缓存');
  assert.equal((await detectHardware()).primary.name, 'Mock 8GB');

  // mock 优先级高于 disable（便于测试显式指定显卡）
  process.env.MOGUYA_HARDWARE_DISABLE = '1';
  const mockWins = await getHardwareSnapshot();
  assert.equal(mockWins.source, 'mock');
  assert.equal(mockWins.available, true);

  // 只有 DISABLE：未检测到，不触发 insufficient
  delete process.env.MOGUYA_HARDWARE_MOCK;
  const disabled = await getHardwareSnapshot();
  assert.equal(disabled.source, 'disabled');
  assert.equal(disabled.available, false);
  assert.equal(disabled.primary, null);
  assert.equal(disabled.vramGb, null);
  assert.equal(disabled.summary, '显卡检测已禁用');
  assert.match(disabled.warnings[0], /MOGUYA_HARDWARE_DISABLE/);
  const fit = evaluateHardwareFit({ hardware: { minVramGb: 24 } }, disabled);
  assert.equal(fit.status, 'unknown');
  assert.equal(fit.requiredAck, false);

  // 非法 MOGUYA_HARDWARE_MOCK：降级为不可用 + 可读 warning，不抛错
  process.env.MOGUYA_HARDWARE_MOCK = '{not-json';
  const broken = await getHardwareSnapshot();
  assert.equal(broken.available, false);
  assert.match(broken.warnings.join(' '), /MOGUYA_HARDWARE_MOCK 不是有效 JSON/);
});

test('getHardwareSnapshot 默认缓存 60 秒；resetHardwareCache 后重新探测；refresh:true 强制刷新', async () => {
  const first = await getHardwareSnapshot();
  assert.equal(first.cached, false);
  const second = await getHardwareSnapshot();
  assert.equal(second.cached, true);
  assert.equal(second.checkedAt, first.checkedAt);
  const forced = await getHardwareSnapshot({ refresh: true });
  assert.equal(forced.cached, false);
  resetHardwareCache();
  const afterReset = await getHardwareSnapshot();
  assert.equal(afterReset.cached, false);
  assert.ok(afterReset.checkedAt >= first.checkedAt);
});

// ---------------------------------------------------------------------------
// 适配判定
// ---------------------------------------------------------------------------

test('normalizeHardwareSpec：归一化合法声明；非法/空返回 null；不回传未声明字段', () => {
  const spec = normalizeHardwareSpec({
    quantization: 'int8',
    label: ' INT8 扩散 ',
    minVramGb: '12',
    recommendedVramGb: 16,
    notes: ' 说明 ',
    extra: 'drop-me',
  });
  assert.deepEqual(spec, {
    quantization: 'int8',
    label: 'INT8 扩散',
    minVramGb: 12,
    recommendedVramGb: 16,
    notes: '说明',
  });
  assert.deepEqual(normalizeHardwareSpec({ minVramBytes: 12 * GIB }), {
    quantization: 'unknown',
    label: 'unknown',
    minVramGb: 12,
    recommendedVramGb: null,
  });
  assert.equal(normalizeHardwareSpec(null), null);
  assert.equal(normalizeHardwareSpec('int8'), null);
  assert.equal(normalizeHardwareSpec({}), null);
  assert.equal(normalizeHardwareSpec({ notes: 'only notes' }), null);
  assert.equal(normalizeHardwareSpec({ minVramGb: 0, recommendedVramGb: -3 }), null);
});

test('evaluateHardwareFit：recommended / tight / insufficient / unknown（无显卡、显存未知、未声明 spec）与 requiredAck 语义', () => {
  assert.deepEqual([...HARDWARE_FIT_STATUSES].sort(), [
    'insufficient',
    'recommended',
    'tight',
    'unknown',
  ]);
  const qwen = { hardware: { quantization: 'int8', label: 'INT8（Qwen）', minVramGb: 12, recommendedVramGb: 16 } };

  const insufficient = evaluateHardwareFit(qwen, snapshotWithVram(8, 'RTX 5060 Laptop'));
  assert.equal(insufficient.status, 'insufficient');
  assert.equal(insufficient.matched, false);
  assert.equal(insufficient.requiredAck, true);
  assert.equal(insufficient.quantization, 'int8');
  assert.equal(insufficient.quantizationLabel, 'INT8（Qwen）');
  assert.equal(insufficient.minVramGb, 12);
  assert.equal(insufficient.recommendedVramGb, 16);
  assert.equal(insufficient.gpu.name, 'RTX 5060 Laptop');
  assert.equal(insufficient.gpu.vramGb, 8);
  assert.match(insufficient.message, /低于 .*最低要求 12 GB/);
  assert.match(insufficient.message, /推荐 16 GB/);
  assert.match(insufficient.message, /没有合适的量化版本/);
  assert.equal(hardwareFitRequiresAck(insufficient), true);

  const tight = evaluateHardwareFit(qwen, snapshotWithVram(14, 'RTX 4070'));
  assert.equal(tight.status, 'tight');
  assert.equal(tight.matched, true);
  assert.equal(tight.requiredAck, false);
  assert.match(tight.message, /低于推荐 16 GB/);
  assert.equal(hardwareFitRequiresAck(tight), false);

  // 边界：恰好等于 min 视为 tight；恰好等于 recommended 视为 recommended
  assert.equal(evaluateHardwareFit(qwen, snapshotWithVram(12)).status, 'tight');
  assert.equal(evaluateHardwareFit(qwen, snapshotWithVram(16)).status, 'recommended');
  const recommended = evaluateHardwareFit(qwen, snapshotWithVram(24, 'RTX 4090'));
  assert.equal(recommended.status, 'recommended');
  assert.equal(recommended.matched, true);
  assert.equal(recommended.requiredAck, false);
  assert.match(recommended.message, /与 INT8（Qwen） 版本匹配/);
  assert.equal(hardwareFitRequiresAck(recommended), false);

  // 无显卡（未检测到 / 禁用）→ unknown，不要求确认
  const noGpu = evaluateHardwareFit(qwen, buildHardwareSnapshot([], { source: 'none' }));
  assert.equal(noGpu.status, 'unknown');
  assert.equal(noGpu.matched, false);
  assert.equal(noGpu.requiredAck, false);
  assert.equal(noGpu.gpu, null);
  assert.match(noGpu.message, /未检测到可用的本地显卡显存/);

  // 有显卡但显存未知（CIM）→ unknown
  const unknownVram = buildHardwareSnapshot([{ name: 'Intel UHD', vramTotalBytes: null }], {
    source: 'windows-cim',
  });
  const unknownFit = evaluateHardwareFit(qwen, unknownVram);
  assert.equal(unknownFit.status, 'unknown');
  assert.equal(unknownFit.requiredAck, false);
  assert.equal(unknownFit.gpu.name, 'Intel UHD');
  assert.equal(unknownFit.gpu.vramGb, null);
  assert.match(unknownFit.message, /无法读取显存大小/);

  // 未声明 hardware 的插件 → unknown（传 public plugin 或大模型插件均可）
  const noSpec = evaluateHardwareFit({ hardware: null }, snapshotWithVram(24));
  assert.equal(noSpec.status, 'unknown');
  assert.equal(noSpec.requiredAck, false);
  assert.equal(noSpec.minVramGb, null);
  assert.match(noSpec.message, /未声明量化版本与显存需求/);
  assert.equal(evaluateHardwareFit(null, snapshotWithVram(24)).status, 'unknown');

  // 直接传 spec 也支持
  assert.equal(evaluateHardwareFit(qwen.hardware, snapshotWithVram(24)).status, 'recommended');

  // 只有最低显存、无推荐值 → 达到最低即 recommended
  const minOnly = evaluateHardwareFit({ hardware: { quantization: 'fp16', minVramGb: 4 } }, snapshotWithVram(8));
  assert.equal(minOnly.status, 'recommended');
  assert.equal(minOnly.requiredAck, false);

  // 人类可读摘要
  assert.match(describeHardwareFit(insufficient), /显存不足（不匹配）：/);
  assert.match(describeHardwareFit(tight), /勉强可用：/);
  assert.match(describeHardwareFit(recommended), /匹配：/);
  assert.match(describeHardwareFit(noGpu), /未知：/);
  assert.equal(describeHardwareFit(null), '未评估');
});

// ---------------------------------------------------------------------------
// 8 个真实插件 manifest 与 listPlugins
// ---------------------------------------------------------------------------

test('全部 8 个插件 plugin.json 声明合法 hardware（固定量化/显存/说明），不改变安装计划与工作流', async () => {
  const byId = {};
  for (const id of ALL_PLUGIN_IDS) {
    const manifest = JSON.parse(await fs.readFile(path.join(PLUGINS_ROOT, id, 'plugin.json'), 'utf8'));
    byId[id] = manifest;
    const expected = EXPECTED_HARDWARE[id];
    const hw = manifest.hardware;
    assert.ok(hw && typeof hw === 'object', `${id} 缺少 hardware`);
    assert.equal(hw.quantization, expected.quantization, `${id} quantization`);
    assert.equal(hw.minVramGb, expected.min, `${id} minVramGb`);
    assert.equal(hw.recommendedVramGb, expected.rec, `${id} recommendedVramGb`);
    assert.ok(hw.minVramGb <= hw.recommendedVramGb, `${id} min 不应大于 recommended`);
    if (expected.label) assert.equal(hw.label, expected.label, `${id} label`);
    if (expected.labelIncludes) assert.match(hw.label, new RegExp(expected.labelIncludes), `${id} label`);
    assert.ok(typeof hw.notes === 'string' && hw.notes.trim().length > 10, `${id} 缺少 notes`);
    assert.deepEqual(normalizeHardwareSpec(hw), hw, `${id} hardware 应与 normalize 结果一致（无额外字段）`);
    assert.equal(manifest.type, 'local-comfyui', `${id} 仍为本地 ComfyUI 插件`);
    assert.ok(manifest.install && Array.isArray(manifest.install.models), `${id} 安装计划保留`);
  }
  // 说明里明确量化/offload 与 8 GB 不匹配的关键提示
  assert.match(byId[REAL_PLUGIN_ID].hardware.notes, /INT8/);
  assert.match(byId[REAL_PLUGIN_ID].hardware.notes, /offload/i);
  assert.match(byId[REALRESTORER_PLUGIN_ID].hardware.notes, /24 GB/);
  assert.match(byId[REALRESTORER_PLUGIN_ID].hardware.notes, /8 GB/);
  assert.match(byId[REALRESTORER_PLUGIN_ID].hardware.notes, /不提供更低量化/);
  assert.match(byId[FLUX_PLUGIN_ID].hardware.notes, /FP8/);
  assert.match(byId[SD15_PLUGIN_ID].hardware.notes, /轻量/);
  assert.match(byId[MATTING_PLUGIN_ID].hardware.notes, /12 GB/);
  assert.match(byId[MATTING_PLUGIN_ID].hardware.notes, /16 GB/);
  assert.match(byId[MATTING_PLUGIN_ID].hardware.notes, /RGBA|透明/);
});

test('listPlugins：publicManifest 暴露归一化 hardware（不含 dir/entryPath）；不传 hardware 时绝不附加 hardwareFit', async () => {
  const list = await listPlugins({ pluginsRoot: PLUGINS_ROOT, log: quietLog });
  assert.equal(list.length, 8);
  assert.deepEqual(
    list.map((p) => p.id),
    ALL_PLUGIN_IDS,
  );
  for (const plugin of list) {
    const expected = EXPECTED_HARDWARE[plugin.id];
    assert.ok(plugin.hardware, `${plugin.id} publicManifest 缺少 hardware`);
    assert.equal(plugin.hardware.quantization, expected.quantization);
    assert.equal(plugin.hardware.minVramGb, expected.min);
    assert.equal(plugin.hardware.recommendedVramGb, expected.rec);
    assert.equal(plugin.hardware.label, expected.label || plugin.hardware.label);
    assert.equal('hardwareFit' in plugin, false, `${plugin.id} 未传 hardware 时不应有 hardwareFit`);
    assert.equal('dir' in plugin, false);
    assert.equal('entryPath' in plugin, false);
  }
  // 空 hardware / 非对象同样不附加
  for (const hardware of [undefined, null, 'nope', 0]) {
    const plain = await listPlugins({ pluginsRoot: PLUGINS_ROOT, hardware, log: quietLog });
    assert.ok(plain.every((p) => !('hardwareFit' in p)), `hardware=${String(hardware)} 不应附加 hardwareFit`);
  }
});

test('listPlugins({hardware})：8 GB → Qwen/FLUX/RealRestorer/抠图 insufficient、SD recommended；14 GB → Qwen/抠图 tight；24/40 GB → 推荐并立即满足', async () => {
  const gb8 = await listPlugins({
    pluginsRoot: PLUGINS_ROOT,
    hardware: snapshotWithVram(8, 'RTX 5060 Laptop'),
    log: quietLog,
  });
  const fit8 = Object.fromEntries(gb8.map((p) => [p.id, p.hardwareFit]));
  for (const id of ALL_PLUGIN_IDS) assert.ok(fit8[id], `${id} 应附加 hardwareFit`);
  for (const id of [
    REAL_PLUGIN_ID,
    PROMPT_EDIT_PLUGIN_ID,
    OUTPAINT_PLUGIN_ID,
    TEXT_TO_IMAGE_PLUGIN_ID,
    FLUX_PLUGIN_ID,
    REALRESTORER_PLUGIN_ID,
    MATTING_PLUGIN_ID,
  ]) {
    assert.equal(fit8[id].status, 'insufficient', `${id} 在 8 GB 下应显存不足`);
    assert.equal(fit8[id].requiredAck, true, `${id} 应要求确认`);
    assert.equal(fit8[id].gpu.name, 'RTX 5060 Laptop');
    assert.equal(fit8[id].gpu.vramGb, 8);
  }
  assert.equal(fit8[SD15_PLUGIN_ID].status, 'recommended', 'SD 1.5（4/6 GB）在 8 GB 下应匹配');
  assert.equal(fit8[SD15_PLUGIN_ID].requiredAck, false);
  assert.equal(fit8[REALRESTORER_PLUGIN_ID].minVramGb, 24);
  assert.match(fit8[REALRESTORER_PLUGIN_ID].message, /最低要求 24 GB/);
  assert.match(fit8[REALRESTORER_PLUGIN_ID].message, /推荐 40 GB/);
  assert.equal(fit8[MATTING_PLUGIN_ID].minVramGb, 12);
  assert.equal(fit8[MATTING_PLUGIN_ID].recommendedVramGb, 16);
  assert.match(fit8[MATTING_PLUGIN_ID].message, /最低要求 12 GB/);
  assert.match(fit8[MATTING_PLUGIN_ID].message, /推荐 16 GB/);

  // 14 GB：Qwen 系列（12/16，含抠图）tight，FLUX（16/24）不足，RealRestorer（24/40）不足，SD 推荐
  const fit14 = Object.fromEntries(
    (
      await listPlugins({
        pluginsRoot: PLUGINS_ROOT,
        hardware: snapshotWithVram(14),
        log: quietLog,
      })
    ).map((p) => [p.id, p.hardwareFit]),
  );
  assert.equal(fit14[REAL_PLUGIN_ID].status, 'tight');
  assert.equal(fit14[REAL_PLUGIN_ID].requiredAck, false);
  assert.equal(fit14[MATTING_PLUGIN_ID].status, 'tight');
  assert.equal(fit14[MATTING_PLUGIN_ID].requiredAck, false);
  assert.equal(fit14[FLUX_PLUGIN_ID].status, 'insufficient');
  assert.equal(fit14[FLUX_PLUGIN_ID].requiredAck, true);
  assert.equal(fit14[REALRESTORER_PLUGIN_ID].status, 'insufficient');
  assert.equal(fit14[SD15_PLUGIN_ID].status, 'recommended');

  // 40 GB：全部 recommended；24 GB：RealRestorer 恰为 tight（推荐 40）
  const fit40 = Object.fromEntries(
    (
      await listPlugins({ pluginsRoot: PLUGINS_ROOT, hardware: snapshotWithVram(40), log: quietLog })
    ).map((p) => [p.id, p.hardwareFit]),
  );
  for (const id of ALL_PLUGIN_IDS) {
    assert.equal(fit40[id].status, 'recommended', `${id} 在 40 GB 下应推荐`);
    assert.equal(fit40[id].requiredAck, false);
  }
  const fit24 = Object.fromEntries(
    (
      await listPlugins({ pluginsRoot: PLUGINS_ROOT, hardware: snapshotWithVram(24), log: quietLog })
    ).map((p) => [p.id, p.hardwareFit]),
  );
  assert.equal(fit24[REALRESTORER_PLUGIN_ID].status, 'tight', '24 GB 满足 RealRestorer 最低 24 GB，但低于推荐 40 GB');
  assert.equal(fit24[FLUX_PLUGIN_ID].status, 'recommended', '24 GB 恰为 FLUX 推荐值');
  assert.equal(fit24[MATTING_PLUGIN_ID].status, 'recommended', '24 GB 高于抠图推荐 16 GB');

  // 未检测到显卡：全部 unknown、不强制确认
  const noGpu = await listPlugins({
    pluginsRoot: PLUGINS_ROOT,
    hardware: buildHardwareSnapshot([], { source: 'none' }),
    log: quietLog,
  });
  assert.ok(noGpu.every((p) => p.hardwareFit.status === 'unknown' && p.hardwareFit.requiredAck === false));
});

// ---------------------------------------------------------------------------
// startPluginInstall 显存闸门（直接调用 pluginHost）
// ---------------------------------------------------------------------------

test('startPluginInstall 闸门：8 GB 无确认 → hardware_mismatch 且不建任务/不下载；ack=true → 启动并完成；已安装后不再拦截', async () => {
  const restoreEnv = clearMoguyaEnv();
  const fixture = await createQwenPluginFixture({ seed: false });
  let mock;
  try {
    const files = modelFilesToHfMap(fixture.manifest, fixture.modelFiles);
    mock = await startMockModelFiles({ files });
    process.env.MOGUYA_HF_ENDPOINT = mock.baseUrl;
    const settings = {
      localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir: fixture.installDir },
    };
    const getSettings = () => settings;
    const gb8 = snapshotWithVram(8, 'Mock 8GB');
    const baseArgs = {
      pluginsRoot: fixture.pluginsRoot,
      pluginId: REAL_PLUGIN_ID,
      getSettings,
      log: quietLog,
    };

    // 1) 8 GB + 未确认：拦截、不创建 job、不发起任何下载、不写安装目录
    let blocked = await startPluginInstall({ ...baseArgs, hardware: gb8 });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'hardware_mismatch');
    assert.equal(blocked.hardware.status, 'insufficient');
    assert.equal(blocked.hardware.requiredAck, true);
    assert.equal(blocked.hardware.minVramGb, 12);
    assert.match(blocked.error, /显存不足/);
    assert.match(blocked.error, /不匹配/);
    assert.match(blocked.error, /12 GB/);
    assert.match(blocked.error, /要求确认后重试/);
    assert.equal(getPluginInstallJob(REAL_PLUGIN_ID), null, '被拦截不应创建安装任务');
    assert.equal(mock.state.fileRequests.length, 0, '被拦截不应发起下载');
    assert.deepEqual(await listDirFiles(fixture.installDir), [], '被拦截不应写入安装目录');

    // 2) 显式 acknowledgeHardwareWarning:false 仍拦截
    blocked = await startPluginInstall({
      ...baseArgs,
      hardware: gb8,
      acknowledgeHardwareWarning: false,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'hardware_mismatch');
    assert.equal(getPluginInstallJob(REAL_PLUGIN_ID), null);
    assert.equal(mock.state.fileRequests.length, 0);

    // 3) 其他真值（字符串 'true' / 1）不能绕过，必须严格 === true
    for (const bogus of ['true', 1, 'yes', {}]) {
      const res = await startPluginInstall({
        ...baseArgs,
        hardware: gb8,
        acknowledgeHardwareWarning: bogus,
      });
      assert.equal(res.ok, false, `ack=${JSON.stringify(bogus)} 不应通过闸门`);
      assert.equal(res.code, 'hardware_mismatch');
    }
    assert.equal(getPluginInstallJob(REAL_PLUGIN_ID), null);

    // 4) 用户实际确认（ack=true）→ 启动安装并完成
    const started = await startPluginInstall({
      ...baseArgs,
      hardware: gb8,
      acknowledgeHardwareWarning: true,
    });
    assert.equal(started.ok, true, started.ok ? '' : started.error);
    assert.ok(started.job, '确认后应返回安装任务');
    assert.equal(started.job.state, 'running');
    assert.equal(started.job.files.length, 6);
    const done = await waitForJob(REAL_PLUGIN_ID);
    assert.equal(done.state, 'done', done.error || '');
    assert.equal(mock.state.fileRequests.length, 5);
    assert.equal((await listDirFiles(fixture.installDir)).length, 6);

    // 5) 安装完整后：即使 8 GB 未确认也不再拦截（没有缺失项，不会启动安装）
    const already = await startPluginInstall({ ...baseArgs, hardware: gb8 });
    assert.equal(already.ok, true);
    assert.equal(already.alreadyInstalled, true);
    assert.equal(already.job, null);
    assert.equal('code' in already, false);
    assert.equal(mock.state.fileRequests.length, 5, '已安装后不应重新下载');
  } finally {
    resetPluginInstallJobs();
    await mock?.close();
    restoreEnv();
    await fixture.cleanup();
  }
});

test('startPluginInstall 闸门：推荐显存（24 GB）无需确认即启动；不传 hardware 保持旧行为；tight/unknown 不拦截', async () => {
  const restoreEnv = clearMoguyaEnv();
  const fixtures = [];
  let mock;
  try {
    // 三份 Qwen fixture：推荐显存 / 不传 hardware / 14 GB 偏紧
    const recommendedFixture = await createQwenPluginFixture({ seed: false });
    fixtures.push(recommendedFixture);
    const omittedFixture = await createQwenPluginFixture({ seed: false });
    fixtures.push(omittedFixture);
    const tightFixture = await createQwenPluginFixture({ seed: false });
    fixtures.push(tightFixture);

    const files = {};
    for (const fixture of fixtures) {
      Object.assign(files, modelFilesToHfMap(fixture.manifest, fixture.modelFiles));
    }
    mock = await startMockModelFiles({ files });
    process.env.MOGUYA_HF_ENDPOINT = mock.baseUrl;

    const argsFor = (fixture) => ({
      pluginsRoot: fixture.pluginsRoot,
      pluginId: REAL_PLUGIN_ID,
      getSettings: () => ({
        localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir: fixture.installDir },
      }),
      log: quietLog,
    });

    // 推荐显存（24 GB，无需 ack）
    const recommended = await startPluginInstall({
      ...argsFor(recommendedFixture),
      hardware: snapshotWithVram(24, 'Mock 24GB'),
    });
    assert.equal(recommended.ok, true, recommended.ok ? '' : recommended.error);
    assert.ok(recommended.job);
    let done = await waitForJob(REAL_PLUGIN_ID);
    assert.equal(done.state, 'done', done.error || '');
    resetPluginInstallJobs();

    // 不传 hardware：即使本机是 8 GB / mock 8 GB，也照旧直接启动（旧行为）
    process.env.MOGUYA_HARDWARE_MOCK = JSON.stringify([{ name: 'Mock 8GB', vramTotalMb: 8192 }]);
    resetHardwareCache();
    const oldBehavior = await startPluginInstall(argsFor(omittedFixture));
    assert.equal(oldBehavior.ok, true, oldBehavior.ok ? '' : oldBehavior.error);
    assert.ok(oldBehavior.job);
    done = await waitForJob(REAL_PLUGIN_ID);
    assert.equal(done.state, 'done', done.error || '');
    resetPluginInstallJobs();

    // 14 GB（Qwen min 12 / rec 16 → tight）：不要求确认，直接启动
    const tight = await startPluginInstall({
      ...argsFor(tightFixture),
      hardware: snapshotWithVram(14, 'Mock 14GB'),
    });
    assert.equal(tight.ok, true, tight.ok ? '' : tight.error);
    assert.ok(tight.job);
    assert.equal(tight.code, undefined);
    done = await waitForJob(REAL_PLUGIN_ID);
    assert.equal(done.state, 'done', done.error || '');
  } finally {
    resetPluginInstallJobs();
    await mock?.close();
    restoreEnv();
    for (const fixture of fixtures) await fixture.cleanup();
  }
});

// ---------------------------------------------------------------------------
// HTTP：/api/hardware、/api/health、/api/plugins、install ack
// ---------------------------------------------------------------------------

test('HTTP：GET /api/hardware、POST refresh、health.hardware、plugins.hardwareFit 与 RealRestorer 8 GB 拦截（不创建 job）', async () => {
  const restoreEnv = clearMoguyaEnv();
  const tmp = await makeTempDir('moguya-hardware-http-');
  let server;
  try {
    process.env.MOGUYA_HARDWARE_MOCK = JSON.stringify([
      { name: 'Mock 8GB', vramTotalMb: 8192, vramFreeMb: 6144, driver: '572.83' },
    ]);
    resetHardwareCache();
    const installDir = path.join(tmp, 'ComfyUI');
    await fs.mkdir(installDir, { recursive: true });
    const api = createWebApi({
      dataDir: path.join(tmp, 'data'),
      pluginsRoot: PLUGINS_ROOT,
      log: quietLog,
    });
    server = await startApiServer(api);

    // GET /api/hardware
    const hw = await fetchJson(server.baseUrl, '/api/hardware');
    assert.equal(hw.status, 200);
    assert.equal(hw.json.ok, true);
    assert.equal(hw.json.available, true);
    assert.equal(hw.json.source, 'mock');
    assert.equal(hw.json.vramGb, 8);
    assert.equal(hw.json.primary.name, 'Mock 8GB');
    assert.equal(hw.json.summary, 'Mock 8GB · 8.0 GB 显存');

    // POST /api/hardware/refresh（mock 模式不缓存；refresh 仍返回同一快照且 cached=false）
    const refreshed = await fetchJson(server.baseUrl, '/api/hardware/refresh', { method: 'POST' });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.json.ok, true);
    assert.equal(refreshed.json.source, 'mock');
    assert.equal(refreshed.json.cached, false);
    assert.equal(refreshed.json.vramGb, 8);

    // health 附加 hardware 摘要
    const health = await fetchJson(server.baseUrl, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.pluginCount, 8);
    assert.equal(health.json.hardware.available, true);
    assert.equal(health.json.hardware.vramGb, 8);
    assert.equal(health.json.hardware.summary, 'Mock 8GB · 8.0 GB 显存');

    // GET /api/plugins：附带 hardware + hardwareFit
    const list = await fetchJson(server.baseUrl, '/api/plugins');
    assert.equal(list.status, 200);
    assert.equal(list.json.length, 8);
    const byId = Object.fromEntries(list.json.map((p) => [p.id, p]));
    for (const id of ALL_PLUGIN_IDS) {
      assert.ok(byId[id].hardware, `${id} 应返回 hardware`);
      assert.ok(byId[id].hardwareFit, `${id} 应返回 hardwareFit`);
      assert.equal(byId[id].hardwareFit.gpu.name, 'Mock 8GB');
    }
    assert.equal(byId[REAL_PLUGIN_ID].hardwareFit.status, 'insufficient');
    assert.equal(byId[REAL_PLUGIN_ID].hardwareFit.requiredAck, true);
    assert.equal(byId[FLUX_PLUGIN_ID].hardwareFit.status, 'insufficient');
    assert.equal(byId[REALRESTORER_PLUGIN_ID].hardwareFit.status, 'insufficient');
    assert.equal(byId[REALRESTORER_PLUGIN_ID].hardwareFit.minVramGb, 24);
    assert.equal(byId[MATTING_PLUGIN_ID].hardwareFit.status, 'insufficient');
    assert.equal(byId[MATTING_PLUGIN_ID].hardwareFit.requiredAck, true);
    assert.equal(byId[MATTING_PLUGIN_ID].hardwareFit.minVramGb, 12);
    assert.equal(byId[SD15_PLUGIN_ID].hardwareFit.status, 'recommended');
    assert.equal(byId[SD15_PLUGIN_ID].hardwareFit.requiredAck, false);

    // 保存 installDir（让安装检查可以进入「有缺失且可安装」状态）
    const put = await fetchJson(server.baseUrl, '/api/settings', {
      method: 'PUT',
      body: {
        models: [],
        comfyuiConfigs: [],
        localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir },
      },
    });
    assert.deepEqual(put.json, { ok: true });

    // RealRestorer：8 GB 无确认 → 200 + hardware_mismatch；不创建任务、不写文件
    const blocked = await fetchJson(server.baseUrl, `/api/plugins/${REALRESTORER_PLUGIN_ID}/install`, {
      method: 'POST',
      body: {},
    });
    assert.equal(blocked.status, 200, '保持 200 以兼容现有 UI 的结果判断');
    assert.equal(blocked.json.ok, false);
    assert.equal(blocked.json.code, 'hardware_mismatch');
    assert.equal(blocked.json.hardware.status, 'insufficient');
    assert.equal(blocked.json.hardware.minVramGb, 24);
    assert.equal(blocked.json.hardware.recommendedVramGb, 40);
    assert.equal(blocked.json.hardware.requiredAck, true);
    assert.match(blocked.json.error, /显存不足/);
    assert.match(blocked.json.error, /24 GB/);
    assert.match(blocked.json.error, /要求确认后重试/);
    assert.equal(blocked.json.job, undefined, '被拦截的响应不应包含 job');

    const rrStatus = await fetchJson(
      server.baseUrl,
      `/api/plugins/${REALRESTORER_PLUGIN_ID}/install-status`,
    );
    assert.deepEqual(rrStatus.json, { ok: true, job: null });
    assert.deepEqual(await listDirFiles(installDir), [], '被拦截时不应写入任何文件');

    // 未传请求体（无 content-type）同样按「未确认」处理
    const noBody = await fetchJson(server.baseUrl, `/api/plugins/${REAL_PLUGIN_ID}/install`, {
      method: 'POST',
    });
    assert.equal(noBody.status, 200);
    assert.equal(noBody.json.ok, false);
    assert.equal(noBody.json.code, 'hardware_mismatch');
    assert.deepEqual(
      (await fetchJson(server.baseUrl, `/api/plugins/${REALRESTORER_PLUGIN_ID}/install-status`)).json,
      { ok: true, job: null },
    );

    // 非法 JSON 请求体：400 可读错误（不影响其它路由）
    const badJson = await fetchJson(server.baseUrl, `/api/plugins/${REALRESTORER_PLUGIN_ID}/install`, {
      method: 'POST',
      body: '{bad',
    });
    assert.equal(badJson.status, 400);
    assert.match(badJson.json.error, /JSON/);
  } finally {
    await server?.close();
    restoreEnv();
    await cleanupTempDir(tmp);
  }
});

test('HTTP 安装全流程：8 GB Qwen 无确认 → hardware_mismatch（无 job/无下载）；ack=true → 启动、下载完成、再检查已安装', async () => {
  const restoreEnv = clearMoguyaEnv();
  const fixture = await createQwenPluginFixture({ seed: false });
  let mock;
  let server;
  try {
    const files = modelFilesToHfMap(fixture.manifest, fixture.modelFiles);
    mock = await startMockModelFiles({ files });
    process.env.MOGUYA_HF_ENDPOINT = mock.baseUrl;
    process.env.MOGUYA_HARDWARE_MOCK = JSON.stringify([
      { name: 'Mock 8GB', vramTotalMb: 8192, vramFreeMb: 6144 },
    ]);
    resetHardwareCache();
    const api = createWebApi({
      dataDir: path.join(fixture.tmp, 'http-data'),
      pluginsRoot: fixture.pluginsRoot,
      log: quietLog,
    });
    server = await startApiServer(api);
    const installUrl = (suffix) => `/api/plugins/${REAL_PLUGIN_ID}/${suffix}`;

    await fetchJson(server.baseUrl, '/api/settings', {
      method: 'PUT',
      body: {
        models: [],
        comfyuiConfigs: [],
        localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir: fixture.installDir },
      },
    });

    // install-check：可安装的 6 个缺失项
    const check = await fetchJson(server.baseUrl, installUrl('install-check'));
    assert.equal(check.json.ok, true);
    assert.equal(check.json.canInstall, true);
    assert.equal(check.json.installed, false);
    assert.equal(check.json.missing.length, 6);

    // 1) 无确认：被拦截，HTTP 200 + ok:false + code/hardware；不创建 job、不下载
    let blocked = await fetchJson(server.baseUrl, installUrl('install'), {
      method: 'POST',
      body: { acknowledgeHardwareWarning: false },
    });
    assert.equal(blocked.status, 200);
    assert.equal(blocked.json.ok, false);
    assert.equal(blocked.json.code, 'hardware_mismatch');
    assert.equal(blocked.json.hardware.status, 'insufficient');
    assert.equal(blocked.json.hardware.quantizationLabel.includes('INT8'), true);
    assert.match(blocked.json.error, /显存不足/);
    assert.match(blocked.json.error, /最低要求 12 GB/);
    assert.match(blocked.json.error, /要求确认后重试/);
    assert.equal(mock.state.fileRequests.length, 0);
    assert.deepEqual(
      (await fetchJson(server.baseUrl, installUrl('install-status'))).json,
      { ok: true, job: null },
    );
    assert.deepEqual(await listDirFiles(fixture.installDir), []);

    // 2) ack=true：通过闸门，创建任务并下载完成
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
    assert.equal(started.json.job.files.length, 6);

    let job = null;
    const deadline = Date.now() + 15_000;
    for (;;) {
      const statusRes = await fetchJson(server.baseUrl, installUrl('install-status'));
      job = statusRes.json.job;
      if (job && (job.state === 'done' || job.state === 'error')) break;
      if (Date.now() > deadline) throw new Error('等待 HTTP 安装任务超时');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(job.state, 'done', job.error || '');
    assert.equal(job.files.length, 6);
    assert.equal(mock.state.fileRequests.length, 5, '5 个模型各下载一次');
    assert.equal((await listDirFiles(fixture.installDir)).length, 6);

    // 3) 已安装后再 start（无 ack）：不拦截、不重复下载，返回 alreadyInstalled
    resetPluginInstallJobs();
    const again = await fetchJson(server.baseUrl, installUrl('install'), { method: 'POST' });
    assert.equal(again.status, 200);
    assert.equal(again.json.ok, true, again.json.ok ? '' : again.json.error);
    assert.equal(again.json.alreadyInstalled, true);
    assert.equal(again.json.job, null);
    assert.equal(again.json.code, undefined);
    assert.equal(mock.state.fileRequests.length, 5);

    // 4) 列表安装状态 + hardwareFit 同步
    const plugins = await fetchJson(server.baseUrl, '/api/plugins');
    const qwen = plugins.json.find((p) => p.id === REAL_PLUGIN_ID);
    assert.equal(qwen.installStatus.installed, true);
    assert.equal(qwen.hardwareFit.status, 'insufficient');
  } finally {
    await server?.close();
    resetPluginInstallJobs();
    await mock?.close();
    restoreEnv();
    await fixture.cleanup();
  }
});

test('HTTP：MOGUYA_HARDWARE_DISABLE=1 → /api/hardware 未检测、hardwareFit 为 unknown 且安装不被强制拦截（未知不要求确认）', async () => {
  const restoreEnv = clearMoguyaEnv();
  const tmp = await makeTempDir('moguya-hardware-disabled-');
  let server;
  try {
    process.env.MOGUYA_HARDWARE_DISABLE = '1';
    resetHardwareCache();
    const api = createWebApi({
      dataDir: path.join(tmp, 'data'),
      pluginsRoot: PLUGINS_ROOT,
      log: quietLog,
    });
    server = await startApiServer(api);

    const hw = await fetchJson(server.baseUrl, '/api/hardware');
    assert.equal(hw.status, 200);
    assert.equal(hw.json.available, false);
    assert.equal(hw.json.source, 'disabled');
    assert.equal(hw.json.vramGb, null);
    assert.equal(hw.json.summary, '显卡检测已禁用');

    const health = await fetchJson(server.baseUrl, '/api/health');
    assert.equal(health.json.hardware.available, false);
    assert.equal(health.json.hardware.vramGb, null);

    const list = await fetchJson(server.baseUrl, '/api/plugins');
    for (const plugin of list.json) {
      assert.equal(plugin.hardwareFit.status, 'unknown', `${plugin.id} 应为 unknown`);
      assert.equal(plugin.hardwareFit.requiredAck, false);
    }
    const qwen = list.json.find((p) => p.id === REAL_PLUGIN_ID);
    assert.match(qwen.hardwareFit.message, /未检测到可用的本地显卡显存/);

    // 无显卡时安装闸门不强制拦截：缺少安装目录 → 走原有安装检查错误，而不是 hardware_mismatch
    const install = await fetchJson(server.baseUrl, `/api/plugins/${REAL_PLUGIN_ID}/install`, {
      method: 'POST',
      body: {},
    });
    assert.equal(install.status, 200);
    assert.equal(install.json.ok, false);
    assert.equal(install.json.code, undefined);
    assert.match(install.json.error, /尚未填写本地 ComfyUI 安装目录/);
    assert.equal(install.json.hardware, undefined);
  } finally {
    await server?.close();
    restoreEnv();
    await cleanupTempDir(tmp);
  }
});
