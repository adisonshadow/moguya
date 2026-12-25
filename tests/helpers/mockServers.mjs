/**
 * 后端测试公共工具（不引入新依赖）：
 *   - 临时目录与清理
 *   - sharp 生成测试图片 / 黑白遮罩，以及图片断言辅助
 *   - 本地 mock ComfyUI / OpenAI 兼容 API（只监听 127.0.0.1 的随机端口）
 *   - fetch / node:http 请求辅助
 *
 * 约定：mock server 必须在测试结束时 close()；所有临时目录必须在测试结束时清理。
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const PLUGINS_ROOT = path.join(REPO_ROOT, 'plugins');
export const REAL_PLUGIN_ID = 'qwen-image-2.1-remove-object';
export const REAL_PLUGIN_DIR = path.join(PLUGINS_ROOT, REAL_PLUGIN_ID);
export const SD15_PLUGIN_ID = 'sd15-inpainting';
export const SD15_PLUGIN_DIR = path.join(PLUGINS_ROOT, SD15_PLUGIN_ID);
export const FLUX_PLUGIN_ID = 'flux1-fill-dev';
export const FLUX_PLUGIN_DIR = path.join(PLUGINS_ROOT, FLUX_PLUGIN_ID);
export const PROMPT_EDIT_PLUGIN_ID = 'qwen-image-2.1-prompt-edit';
export const PROMPT_EDIT_PLUGIN_DIR = path.join(PLUGINS_ROOT, PROMPT_EDIT_PLUGIN_ID);
export const OUTPAINT_PLUGIN_ID = 'qwen-image-2.1-outpaint';
export const OUTPAINT_PLUGIN_DIR = path.join(PLUGINS_ROOT, OUTPAINT_PLUGIN_ID);
export const TEXT_TO_IMAGE_PLUGIN_ID = 'qwen-image-2.1-text-to-image';
export const TEXT_TO_IMAGE_PLUGIN_DIR = path.join(PLUGINS_ROOT, TEXT_TO_IMAGE_PLUGIN_ID);
export const REALRESTORER_PLUGIN_ID = 'realrestorer';
export const REALRESTORER_PLUGIN_DIR = path.join(PLUGINS_ROOT, REALRESTORER_PLUGIN_ID);
/** RealRestorer 的展示名（真实 plugins/realrestorer/plugin.json 的 name）。 */
export const REALRESTORER_PLUGIN_NAME = '真实照片修复 RealRestorer';
export const MATTING_PLUGIN_ID = 'qwen-image-2.1-matting';
export const MATTING_PLUGIN_DIR = path.join(PLUGINS_ROOT, MATTING_PLUGIN_ID);
/** 抠图插件的展示名（真实 plugins/qwen-image-2.1-matting/plugin.json 的 name）。 */
export const MATTING_PLUGIN_NAME = '抠图 Qwen-Image';
/** 文生图插件的短别名（与测试内常用简称一致）。 */
export const T2I_PLUGIN_ID = TEXT_TO_IMAGE_PLUGIN_ID;
export const T2I_PLUGIN_DIR = TEXT_TO_IMAGE_PLUGIN_DIR;
/**
 * 八个真实插件按 manifest.order 排序：
 * Qwen order 1、SD 1.5 order 2、FLUX.1 Fill Dev order 3、
 * 提示词修图 order 4、扩图 order 5、提示词画图 order 6、真实照片修复 RealRestorer order 7、
 * 抠图 Qwen-Image order 8。
 */
export const REAL_PLUGIN_IDS = [
  REAL_PLUGIN_ID,
  SD15_PLUGIN_ID,
  FLUX_PLUGIN_ID,
  PROMPT_EDIT_PLUGIN_ID,
  OUTPAINT_PLUGIN_ID,
  TEXT_TO_IMAGE_PLUGIN_ID,
  REALRESTORER_PLUGIN_ID,
  MATTING_PLUGIN_ID,
];

/** 插件宿主 / HTTP API 会向 console 打印警告；测试里静音以免噪音。 */
export const quietLog = {
  log() {},
  warn() {},
  error() {},
};

// ---------------------------------------------------------------------------
// 临时目录
// ---------------------------------------------------------------------------

export async function makeTempDir(prefix = 'moguya-test-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function cleanupTempDir(dir) {
  if (!dir) return;
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// ---------------------------------------------------------------------------
// 图片生成与读取（sharp）
// ---------------------------------------------------------------------------

/** 生成纯色图片（默认 32x24 PNG）。 */
export async function makeImageBuffer({
  width = 32,
  height = 24,
  color = '#3366aa',
  format = 'png',
} = {}) {
  let pipeline = sharp({ create: { width, height, channels: 3, background: color } });
  if (format === 'jpeg') pipeline = pipeline.jpeg({ quality: 90 });
  else if (format === 'webp') pipeline = pipeline.webp();
  else pipeline = pipeline.png();
  return pipeline.toBuffer();
}

/**
 * 生成带真实透明像素的 RGBA PNG（默认 64x48：左侧 75% 为纯色不透明，右侧 25% 全透明）。
 * 用于验证 Qwen-Image 2.1 抠图输出的 alpha 在宿主 finalizePluginResult / preserveSize 缩放后仍保留。
 */
export async function makeTransparentImageBuffer({
  width = 64,
  height = 48,
  color = '#e04466',
  transparentFrom = 0.75,
} = {}) {
  const hex = /^#?([0-9a-f]{6})$/i.exec(String(color || ''));
  const rgb = hex
    ? [
        parseInt(hex[1].slice(0, 2), 16),
        parseInt(hex[1].slice(2, 4), 16),
        parseInt(hex[1].slice(4, 6), 16),
      ]
    : [224, 68, 102];
  const cut = Math.max(0, Math.min(width, Math.floor(width * transparentFrom)));
  const data = Buffer.alloc(width * height * 4, 0);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      if (x < cut) {
        data[p] = rgb[0];
        data[p + 1] = rgb[1];
        data[p + 2] = rgb[2];
        data[p + 3] = 255;
      }
    }
  }
  return sharp(data, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

/** 生成不可压缩的随机噪点 PNG（远大于 64KB 的内联阈值，用于验证大图抽离为 asset 引用）。 */
export async function makeNoiseImageBuffer(width = 256, height = 256) {
  const data = randomBytes(width * height * 3);
  return sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

/**
 * 生成黑底白笔触遮罩 PNG：默认左半边（x < width/2）为白色（需要修复），右半边为黑色（保留）。
 * 输入图片与遮罩使用同一尺寸。
 */
export async function makeMaskBuffer({ width = 32, height = 24 } = {}) {
  const data = Buffer.alloc(width * height * 3, 0);
  const half = Math.floor(width / 2);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < half; x += 1) {
      const p = (y * width + x) * 3;
      data[p] = 255;
      data[p + 1] = 255;
      data[p + 2] = 255;
    }
  }
  return sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

/** 生成全黑（空）遮罩 PNG；用于验证空遮罩不会绘制轮廓。 */
export async function makeEmptyMaskBuffer({ width = 32, height = 24 } = {}) {
  const data = Buffer.alloc(width * height * 3, 0);
  return sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

export function toDataUrl(buffer, mime = 'image/png') {
  return `data:${mime};base64,${Buffer.from(buffer).toString('base64')}`;
}

export function decodeDataUrl(dataUrl) {
  const m = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(String(dataUrl || '').trim());
  if (!m) throw new Error('不是有效的 base64 data URL');
  return { mime: m[1].toLowerCase(), buffer: Buffer.from(m[2].replace(/\s+/g, ''), 'base64') };
}

/** 读取图片基本元数据。 */
export async function imageMeta(buffer) {
  const meta = await sharp(buffer).metadata();
  return {
    width: meta.width,
    height: meta.height,
    format: meta.format,
    channels: meta.channels,
    hasAlpha: Boolean(meta.hasAlpha),
  };
}

/** 读取 PNG 的 RGBA 原始像素（用于断言 OpenAI mask 的 alpha 语义）。 */
export async function readRgba(buffer) {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

/** 读取 RGBA 像素的 alpha（越界抛错，避免静默通过）。 */
export function alphaAt(rgba, x, y) {
  if (x < 0 || y < 0 || x >= rgba.width || y >= rgba.height) {
    throw new Error(`像素坐标越界：(${x}, ${y})`);
  }
  return rgba.data[(y * rgba.width + x) * 4 + 3];
}

// ---------------------------------------------------------------------------
// 环境变量保护（避免宿主环境中的 MOGUYA_* 干扰确定性测试）
// ---------------------------------------------------------------------------

const MOGUYA_ENV_KEYS = [
  'MOGUYA_DATA_DIR',
  'MOGUYA_PLUGINS_DIR',
  'MOGUYA_LLM_API_URL',
  'MOGUYA_LLM_MODEL',
  'MOGUYA_LLM_NAME',
  'MOGUYA_LLM_API_KEY',
  'MOGUYA_LLM_PROTOCOL',
  'MOGUYA_LLM_IS_LOCAL',
  'MOGUYA_COMFYUI_URL',
  'MOGUYA_COMFYUI_NAME',
  'MOGUYA_COMFYUI_API_KEY',
  'MOGUYA_COMFYUI_CHECKPOINT',
  'MOGUYA_LOCAL_COMFYUI_URL',
  'MOGUYA_COMFYUI_URL_LOCAL',
  'MOGUYA_LOCAL_COMFYUI_ENABLED',
  'MOGUYA_LOCAL_COMFYUI_API_KEY',
  'MOGUYA_LOCAL_COMFYUI_CHECKPOINT',
  'MOGUYA_LOCAL_COMFYUI_INSTALL_DIR',
  'MOGUYA_HF_ENDPOINT',
  'MOGUYA_MAX_IMAGE_BYTES',
  'MOGUYA_MAX_BODY_BYTES',
  // 本地显卡探测：测试默认清除，避免宿主环境中的 mock/禁用变量污染断言；需要确定性时在用例内显式设置。
  'MOGUYA_HARDWARE_MOCK',
  'MOGUYA_HARDWARE_DISABLE',
  'MOGUYA_HARDWARE_CACHE_MS',
];

/** 清除并保存与本地 Web / 插件相关的环境变量；返回恢复函数。 */
export function clearMoguyaEnv(keys = MOGUYA_ENV_KEYS) {
  const saved = {};
  for (const key of keys) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  return () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
}

// ---------------------------------------------------------------------------
// 插件临时副本 / 安装 fixture 辅助（真实插件会复制到 os.tmpdir，绝不改真实 plugins/）
// ---------------------------------------------------------------------------

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** 把真实插件目录（默认 Qwen，可传任一 REAL_PLUGIN_IDS）复制到 <pluginsRoot>/<id>，返回原始 manifest。 */
export async function copyRealPlugin({ pluginsRoot, id = REAL_PLUGIN_ID } = {}) {
  if (!pluginsRoot) throw new Error('copyRealPlugin 需要 pluginsRoot');
  const pluginDir = path.join(pluginsRoot, id);
  await fs.mkdir(pluginsRoot, { recursive: true });
  await fs.rm(pluginDir, { recursive: true, force: true });
  await fs.cp(path.join(PLUGINS_ROOT, id), pluginDir, { recursive: true });
  const manifestPath = path.join(pluginDir, 'plugin.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  return { id, pluginsRoot, pluginDir, manifestPath, manifest };
}

/**
 * 把副本 manifest 的模型改写成小占位文件（真实模型数 GB+：Qwen 约 16.6 GiB / SD 约 3.97 GiB / FLUX 约 27.3 GiB，
 * RealRestorer 约 38.9 GiB，测试不能真写大文件）：
 * 保留 path/url/kind/workflow，仅把每个模型的 sizeBytes/sha256 改成实际生成内容的值。
 *
 * 假内容的长度与字节**只由模型 path + contentPrefix 决定**（不依赖 index / 插件）：
 * Qwen 物体移除、提示词修图、扩图、提示词画图共享同一批模型路径，只有这样才能保证
 * 多插件共用 installDir 时，各自 manifest 里的 sizeBytes/sha256 完全一致，seed 不会互相覆盖。
 *
 * 自定义节点包（manifest.install.customNodes[].files[]）同样改写为小占位文件：
 * 每个文件的 sizeBytes/sha256 按「包 target + 包内 file.path」确定性生成，并汇总到 nodeFiles；
 * nodeFiles[].path 是相对 installDir 的完整落盘路径（`<pack.target>/<file.path>`），
 * 额外带 packId / packTarget / filePath 便于断言。共享模型路径的生成方式保持不变。
 * @returns {{
 *   manifest: object,
 *   modelFiles: Array<{path: string, content: Buffer, sizeBytes: number, sha256: string}>,
 *   nodeFiles: Array<{path: string, packId: string, packTarget: string, filePath: string, content: Buffer, sizeBytes: number, sha256: string}>,
 * }}
 */
export async function shrinkInstallModels(pluginDir, { contentPrefix = 'moguya-test-model' } = {}) {
  const manifestPath = path.join(pluginDir, 'plugin.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const modelFiles = [];
  for (const model of manifest.install?.models || []) {
    // 由 path 的稳定哈希决定行数：同一路径在不同插件副本中得到完全相同的字节/大小/hash；
    // 不同路径长度通常不同，仍可观察下载进度与 totalBytes。
    const digest = createHash('sha256').update(model.path).digest();
    const lines = 18 + (digest[0] % 12);
    const content = Buffer.from(`${contentPrefix}:${model.path}\n`.repeat(lines), 'utf8');
    model.sizeBytes = content.length;
    model.sha256 = sha256Hex(content);
    modelFiles.push({
      path: model.path,
      content,
      sizeBytes: content.length,
      sha256: model.sha256,
    });
  }
  const nodeFiles = [];
  for (const pack of manifest.install?.customNodes || []) {
    if (!pack || typeof pack !== 'object' || !pack.target) continue;
    for (const file of pack.files || []) {
      if (!file || typeof file !== 'object' || !file.path) continue;
      const packTarget = String(pack.target).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      const filePath = String(file.path).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      const installPath = `${packTarget}/${filePath}`;
      // 与模型相同：由稳定的 installPath 哈希决定行数，同一份 manifest 得到同一份假内容。
      const digest = createHash('sha256').update(installPath).digest();
      const lines = 3 + (digest[0] % 5);
      const content = Buffer.from(`${contentPrefix}:node:${installPath}\n`.repeat(lines), 'utf8');
      file.sizeBytes = content.length;
      file.sha256 = sha256Hex(content);
      nodeFiles.push({
        path: installPath,
        packId: String(pack.id || ''),
        packTarget,
        filePath,
        content,
        sizeBytes: content.length,
        sha256: file.sha256,
      });
    }
  }
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return { manifest, modelFiles, nodeFiles };
}

/**
 * 把模型小文件、自定义节点小文件与工作流模板写入 installDir（模拟安装已完成）。
 * modelFiles 落在各自的 path；nodeFiles 落在 `<pack.target>/<file.path>`（即其 path）；workflow 复制到 target。
 */
export async function seedInstallDir({ installDir, pluginDir, manifest, modelFiles = [], nodeFiles = [] }) {
  for (const file of modelFiles) {
    const target = path.join(installDir, ...file.path.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file.content);
  }
  for (const file of nodeFiles) {
    const target = path.join(installDir, ...file.path.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file.content);
  }
  const wf = manifest.install?.workflow;
  let workflowTarget = '';
  if (wf && wf.source && wf.target) {
    workflowTarget = path.join(installDir, ...wf.target.split('/'));
    await fs.mkdir(path.dirname(workflowTarget), { recursive: true });
    await fs.copyFile(path.join(pluginDir, ...wf.source.split('/')), workflowTarget);
  }
  return { workflowTarget };
}

/**
 * 创建单个真实插件的临时 fixture：复制插件 → manifest 改小模型 → 可选写入 installDir。
 * 返回 { tmp, id, pluginsRoot, pluginDir, manifest, modelFiles, nodeFiles, installDir, cleanup() }。
 */
export async function createRealPluginFixture({
  id = REAL_PLUGIN_ID,
  installDir,
  seed = true,
  tmpPrefix = 'moguya-real-plugin-fixture-',
} = {}) {
  const tmp = await makeTempDir(tmpPrefix);
  const pluginsRoot = path.join(tmp, 'plugins');
  const resolvedInstallDir = installDir ? path.resolve(installDir) : path.join(tmp, 'ComfyUI');
  try {
    const copy = await copyRealPlugin({ pluginsRoot, id });
    const { manifest, modelFiles, nodeFiles } = await shrinkInstallModels(copy.pluginDir);
    if (seed) {
      await seedInstallDir({
        installDir: resolvedInstallDir,
        pluginDir: copy.pluginDir,
        manifest,
        modelFiles,
        nodeFiles,
      });
    }
    return {
      tmp,
      id: copy.id,
      pluginsRoot,
      pluginDir: copy.pluginDir,
      manifest,
      modelFiles,
      nodeFiles,
      installDir: resolvedInstallDir,
      async cleanup() {
        await cleanupTempDir(tmp);
      },
    };
  } catch (e) {
    await cleanupTempDir(tmp);
    throw e;
  }
}

/** Qwen 真实插件 fixture（旧签名保持兼容）。 */
export async function createQwenPluginFixture({ tmpPrefix = 'moguya-qwen-fixture-', ...options } = {}) {
  return createRealPluginFixture({ ...options, id: REAL_PLUGIN_ID, tmpPrefix });
}

/** SD 1.5 Inpainting 真实插件 fixture：只有 1 个 checkpoint 模型 + 1 个工作流。 */
export async function createSd15PluginFixture({ tmpPrefix = 'moguya-sd15-fixture-', ...options } = {}) {
  return createRealPluginFixture({ ...options, id: SD15_PLUGIN_ID, tmpPrefix });
}

/** FLUX.1 Fill Dev 真实插件 fixture：5 个模型/LoRA + 1 个工作流。 */
export async function createFluxPluginFixture({ tmpPrefix = 'moguya-flux-fixture-', ...options } = {}) {
  return createRealPluginFixture({ ...options, id: FLUX_PLUGIN_ID, tmpPrefix });
}

/** 提示词修图 Qwen-Image真实插件 fixture：4 个共享模型 + 1 个工作流（共 5 项）。 */
export async function createPromptEditPluginFixture({
  tmpPrefix = 'moguya-prompt-edit-fixture-',
  ...options
} = {}) {
  return createRealPluginFixture({ ...options, id: PROMPT_EDIT_PLUGIN_ID, tmpPrefix });
}

/** 扩图 Qwen-Image真实插件 fixture：5 个模型（含 Outpaint LoRA）+ 1 个工作流（共 6 项）。 */
export async function createOutpaintPluginFixture({
  tmpPrefix = 'moguya-outpaint-fixture-',
  ...options
} = {}) {
  return createRealPluginFixture({ ...options, id: OUTPAINT_PLUGIN_ID, tmpPrefix });
}

/** 文生图 Qwen-Image真实插件 fixture：4 个共享模型 + 1 个工作流（共 5 项）。 */
export async function createTextToImagePluginFixture({
  tmpPrefix = 'moguya-text-to-image-fixture-',
  ...options
} = {}) {
  return createRealPluginFixture({ ...options, id: TEXT_TO_IMAGE_PLUGIN_ID, tmpPrefix });
}

/** 真实照片修复 RealRestorer fixture：20 个模型/Processor + 9 个自定义节点文件 + 1 个工作流（共 30 项）。 */
export async function createRealRestorerPluginFixture({
  tmpPrefix = 'moguya-realrestorer-fixture-',
  ...options
} = {}) {
  return createRealPluginFixture({ ...options, id: REALRESTORER_PLUGIN_ID, tmpPrefix });
}

/** 抠图 Qwen-Image fixture：3 个共享模型（与其它 Qwen 插件同路径）+ 1 个工作流（共 4 项）。 */
export async function createMattingPluginFixture({
  tmpPrefix = 'moguya-matting-fixture-',
  ...options
} = {}) {
  return createRealPluginFixture({ ...options, id: MATTING_PLUGIN_ID, tmpPrefix });
}

/**
 * 同时复制 8 个真实插件到同一个临时 pluginsRoot / installDir（用于真实插件列表为 8 的场景）。
 * 返回 { tmp, pluginsRoot, installDir, plugins: { [id]: { id, pluginDir, manifest, modelFiles, nodeFiles } },
 *        qwen, sd15, flux, promptEdit, outpaint, textToImage, realrestorer, matting, cleanup() }；
 * 为兼容旧 Qwen fixture 用法，顶层同时带 Qwen 的 id / pluginDir / manifest / modelFiles。
 *
 * 共享模型路径：Qwen 物体移除 / 提示词修图 / 扩图 / 提示词画图 / 抠图使用同一组路径（抠图只用基础 3 个，无 LoRA）。shrinkInstallModels
 * 按 path 生成同一份假内容，因此各 manifest 的 sizeBytes/sha256 一致；seed 时对共享路径只写一次。
 * RealRestorer 的模型与自定义节点文件都是独有路径，单独写入。
 */
export async function createRealPluginsFixture({
  ids = REAL_PLUGIN_IDS,
  installDir,
  seed = true,
  tmpPrefix = 'moguya-real-plugins-fixture-',
} = {}) {
  const tmp = await makeTempDir(tmpPrefix);
  const pluginsRoot = path.join(tmp, 'plugins');
  const resolvedInstallDir = installDir ? path.resolve(installDir) : path.join(tmp, 'ComfyUI');
  try {
    const entries = [];
    for (const rawId of ids) {
      const id = String(rawId);
      const copy = await copyRealPlugin({ pluginsRoot, id });
      const { manifest, modelFiles, nodeFiles } = await shrinkInstallModels(copy.pluginDir);
      entries.push({ id, pluginDir: copy.pluginDir, manifest, modelFiles, nodeFiles });
    }
    // 共享路径的假内容必须完全一致，否则后写的插件会让先写插件的 size/sha 校验失败。
    const sharedPaths = new Map();
    for (const entry of entries) {
      for (const file of [...entry.modelFiles, ...entry.nodeFiles]) {
        const known = sharedPaths.get(file.path);
        if (known && (known.sizeBytes !== file.sizeBytes || known.sha256 !== file.sha256)) {
          throw new Error(`共享模型/节点路径的 fake 内容不一致：${file.path}`);
        }
        sharedPaths.set(file.path, file);
      }
    }
    if (seed) {
      const seededPaths = new Set();
      for (const entry of entries) {
        const pendingModelFiles = entry.modelFiles.filter((file) => {
          if (seededPaths.has(file.path)) return false;
          seededPaths.add(file.path);
          return true;
        });
        const pendingNodeFiles = entry.nodeFiles.filter((file) => {
          if (seededPaths.has(file.path)) return false;
          seededPaths.add(file.path);
          return true;
        });
        await seedInstallDir({
          installDir: resolvedInstallDir,
          pluginDir: entry.pluginDir,
          manifest: entry.manifest,
          modelFiles: pendingModelFiles,
          nodeFiles: pendingNodeFiles,
        });
      }
    }
    const plugins = Object.fromEntries(entries.map((entry) => [entry.id, entry]));
    const qwen = plugins[REAL_PLUGIN_ID] || null;
    const sd15 = plugins[SD15_PLUGIN_ID] || null;
    const flux = plugins[FLUX_PLUGIN_ID] || null;
    const promptEdit = plugins[PROMPT_EDIT_PLUGIN_ID] || null;
    const outpaint = plugins[OUTPAINT_PLUGIN_ID] || null;
    const textToImage = plugins[TEXT_TO_IMAGE_PLUGIN_ID] || null;
    const realrestorer = plugins[REALRESTORER_PLUGIN_ID] || null;
    const matting = plugins[MATTING_PLUGIN_ID] || null;
    return {
      tmp,
      pluginsRoot,
      installDir: resolvedInstallDir,
      plugins,
      qwen,
      sd15,
      flux,
      promptEdit,
      outpaint,
      textToImage,
      realrestorer,
      matting,
      t2i: textToImage,
      ...(qwen
        ? {
            id: qwen.id,
            pluginDir: qwen.pluginDir,
            manifest: qwen.manifest,
            modelFiles: qwen.modelFiles,
          }
        : {}),
      async cleanup() {
        await cleanupTempDir(tmp);
      },
    };
  } catch (e) {
    await cleanupTempDir(tmp);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// 通用插件 fixture（真实 llm / comfyui 插件已删除，仅用于覆盖通用类型支持）
// ---------------------------------------------------------------------------

export const LLM_FIXTURE_ID = 'fixture-llm';

export const LLM_FIXTURE_ENTRY = `export async function execute(ctx) {
  const { provider, image, mask, prompt, options } = ctx;
  const out = await provider.editImage({
    image,
    mask: mask || null,
    prompt,
    timeoutMs: options?.timeoutMs,
    background: options?.background,
  });
  return { image: out.image, providerMeta: { ...(out.meta || {}), variant: 'fixture-llm' } };
}
`;

/** 写一个临时 LLM 插件 fixture（manifest + 调用 provider.editImage 的入口）。 */
export async function writeLlmFixturePlugin({
  pluginsRoot,
  id = LLM_FIXTURE_ID,
  manifest = {},
  entrySource = LLM_FIXTURE_ENTRY,
} = {}) {
  const dir = path.join(pluginsRoot, id);
  await fs.mkdir(dir, { recursive: true });
  const full = {
    id,
    name: 'Fixture 大模型去水印插件',
    version: '1.0.0',
    capability: 'remove_watermark',
    capabilityLabel: '去水印',
    type: 'llm',
    providers: ['llm'],
    compatibleModelCapabilities: ['remove_watermark', 'image_edit'],
    entry: 'index.mjs',
    defaults: { prompt: 'fixture default prompt', preserveSize: true },
    ...manifest,
  };
  await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify(full, null, 2), 'utf8');
  await fs.writeFile(path.join(dir, full.entry || 'index.mjs'), entrySource, 'utf8');
  return { id, dir, manifest: full };
}

export const COMFY_FIXTURE_ENTRY = `export async function execute(ctx) {
  const { provider, image, mask, prompt, negativePrompt, options, workflowTemplate } = ctx;
  const out = await provider.runWorkflow({
    image,
    mask: mask || null,
    workflowTemplate: (options && options.workflow) || workflowTemplate,
    prompt,
    negativePrompt: negativePrompt || '',
    checkpoint: options?.checkpoint,
    steps: options?.steps,
    cfg: options?.cfg,
    denoise: options?.denoise,
    seed: options?.seed,
    timeoutMs: options?.timeoutMs,
  });
  return { image: out.image, providerMeta: out.meta };
}
`;

/** 写一个临时 ComfyUI 插件 fixture（可附带工作流模板文件）。 */
export async function writeComfyFixturePlugin({
  pluginsRoot,
  id = 'fixture-comfyui',
  manifest = {},
  entrySource = COMFY_FIXTURE_ENTRY,
  workflowTemplate,
} = {}) {
  const dir = path.join(pluginsRoot, id);
  await fs.mkdir(dir, { recursive: true });
  const full = {
    id,
    name: 'Fixture ComfyUI 插件',
    version: '1.0.0',
    capability: 'remove_watermark',
    capabilityLabel: '去水印',
    type: 'comfyui',
    providers: ['comfyui'],
    entry: 'index.mjs',
    defaults: { prompt: 'fixture default prompt', preserveSize: true },
    ...manifest,
  };
  await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify(full, null, 2), 'utf8');
  await fs.writeFile(path.join(dir, full.entry || 'index.mjs'), entrySource, 'utf8');
  if (workflowTemplate !== undefined && full.workflow) {
    const wfPath = path.join(dir, ...String(full.workflow).split('/'));
    await fs.mkdir(path.dirname(wfPath), { recursive: true });
    await fs.writeFile(
      wfPath,
      typeof workflowTemplate === 'string' ? workflowTemplate : JSON.stringify(workflowTemplate, null, 2),
      'utf8',
    );
  }
  return { id, dir, manifest: full };
}

// ---------------------------------------------------------------------------
// HTTP 辅助
// ---------------------------------------------------------------------------

/**
 * 用 fetch 请求并解析响应；返回 status / headers / buffer / text / json。
 * body 为对象时自动 JSON 序列化；为字符串/Buffer 时原样发送（用于非法 JSON 测试）。
 */
export async function fetchJson(baseUrl, pathname, { method = 'GET', body, headers = {} } = {}) {
  const h = { ...headers };
  let payload;
  if (body !== undefined) {
    if (typeof body === 'string' || Buffer.isBuffer(body)) {
      payload = body;
      if (!Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) {
        h['content-type'] = 'application/json';
      }
    } else {
      payload = JSON.stringify(body);
      h['content-type'] = 'application/json';
    }
  }
  const res = await fetch(new URL(pathname, baseUrl), { method, headers: h, body: payload });
  const buffer = Buffer.from(await res.arrayBuffer());
  const text = buffer.toString('utf8');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, buffer, text, json };
}

/** 用 node:http 发请求（不自动加 content-length，body 走 chunked），用于超大 body 测试。 */
export function rawHttpRequest(baseUrl, { method = 'GET', path: requestPath = '/', headers = {}, body } = {}) {
  const url = new URL(requestPath, baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// 本地 HTTP server 基座
// ---------------------------------------------------------------------------

function sendRaw(res, status, body, contentType, extraHeaders = {}) {
  // 一律 Connection: close，避免 keep-alive 连接导致 close() 等待或测试进程不退出。
  const headers = {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(body),
    Connection: 'close',
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(body);
}

function sendJson(res, status, body) {
  sendRaw(res, status, JSON.stringify(body), 'application/json; charset=utf-8');
}

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function listenLocal(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      if (!res.writableEnded) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address();
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** 启动一个通用本地 HTTP server（127.0.0.1:0），返回 { server, port, baseUrl, close }。 */
export async function startHttpServer(handler) {
  return listenLocal(handler);
}

/** 把 createWebApi() 返回的 { handle } 包成真实 HTTP server。 */
export async function startApiServer(api) {
  return listenLocal((req, res) => api.handle(req, res));
}

/** 解析 multipart/form-data（用 Node 内置 Request.formData，不引入依赖）。 */
async function parseMultipart(req) {
  const raw = await readRawBody(req);
  const contentType = req.headers['content-type'] || '';
  const form = await new Request('http://127.0.0.1/parse-multipart', {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: raw,
  }).formData();
  const fields = {};
  const files = [];
  for (const [field, value] of form.entries()) {
    if (typeof value === 'string') {
      fields[field] = value;
    } else {
      const buffer = Buffer.from(await value.arrayBuffer());
      files.push({
        field,
        filename: value.name,
        contentType: value.type || '',
        size: buffer.length,
        buffer,
      });
    }
  }
  return { fields, files };
}

// ---------------------------------------------------------------------------
// Mock ComfyUI
// ---------------------------------------------------------------------------

/**
 * 启动 mock ComfyUI：
 *   POST /upload/image            记录 multipart 的 image / mask 文件，返回 {name, subfolder, type}
 *   POST /prompt                  记录 workflow，返回 {prompt_id, node_errors:{}}
 *   GET  /history/{prompt_id}     默认首次即成功；可配置 pendingHistoryPolls / error / no-output
 *   GET  /view                    返回一张 64x48 PNG
 *   GET  /object_info/CheckpointLoaderSimple（及 /object_info 回退）
 *   GET  /system_stats
 *
 * @param {object} [options]
 * @param {Buffer} [options.outputImage]         /view 返回图片，默认 64x48 纯色 PNG
 * @param {string[]} [options.checkpoints]       Checkpoint 列表
 * @param {'single'|'aggregate-only'|'none'} [options.checkpointMode] 默认 single
 * @param {Array} [options.outputImages]         history outputs.images 内容
 * @param {number} [options.pendingHistoryPolls] 前 N 次 history 返回 {}（模拟排队），默认 0
 * @param {boolean} [options.neverFinish]        永远返回 {}（超时测试）
 * @param {'success'|'error'|'no-output'|'http-error'} [options.historyMode]
 * @param {object} [options.historyErrorEntry]   historyMode=error 时的 entry 覆盖
 * @param {{status?:number, body?:any}} [options.promptResponse] 自定义 /prompt 响应（node_errors 测试等）
 * @param {number} [options.systemStatsStatus]   /system_stats 状态码（失败测试）
 * @param {any} [options.systemStatsBody]
 */
export async function startMockComfyUi(options = {}) {
  const initialOutputImage =
    options.outputImage || (await makeImageBuffer({ width: 64, height: 48, color: '#e04466' }));
  const outputImages = options.outputImages || [
    { filename: 'mock-output.png', subfolder: '', type: 'output' },
  ];
  const checkpoints = options.checkpoints || ['mock-checkpoint.safetensors', 'mock-checkpoint-2.safetensors'];
  const checkpointMode = options.checkpointMode || 'single';
  const version = options.version || '0.3.99';
  const deviceName = options.deviceName || 'Mock GPU';
  const checkpointNode = {
    input: { required: { ckpt_name: [checkpoints, { tooltip: 'mock checkpoints' }] } },
    input_order: { required: ['ckpt_name'] },
    output: ['MODEL', 'CLIP', 'VAE'],
    output_name: ['MODEL', 'CLIP', 'VAE'],
  };
  const DEFAULT_ERROR_ENTRY = {
    status: {
      status_str: 'error',
      completed: false,
      messages: [
        [
          'execution_error',
          {
            node_type: 'KSampler',
            node_id: '7',
            exception_message: 'CUDA out of memory',
            exception_type: 'RuntimeError',
          },
        ],
      ],
    },
    outputs: {},
  };

  const state = {
    baseUrl: '',
    outputImage: initialOutputImage,
    requests: [],
    uploads: [],
    promptCalls: [],
    historyCalls: [],
    viewCalls: [],
    checkpointCalls: [],
    systemStatsCalls: 0,
    historyCounts: new Map(),
    promptCounter: 0,
  };

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    state.requests.push({ method: req.method, path: pathname });

    // ---- POST /upload/image ----
    if (req.method === 'POST' && pathname === '/upload/image') {
      const { fields, files } = await parseMultipart(req);
      for (const file of files) {
        state.uploads.push({ ...file, fields: { ...fields }, headers: req.headers });
      }
      const main = files.find((f) => f.field === 'image') || files[0];
      if (options.uploadStatus && options.uploadStatus !== 200) {
        sendJson(res, options.uploadStatus, { error: 'mock upload failed' });
        return;
      }
      sendJson(res, 200, {
        name: main?.filename || 'uploaded.png',
        subfolder: '',
        type: 'input',
      });
      return;
    }

    // ---- POST /prompt ----
    if (req.method === 'POST' && pathname === '/prompt') {
      const raw = await readRawBody(req);
      let body = null;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        body = null;
      }
      state.promptCalls.push({ body, workflow: body?.prompt ?? null, headers: req.headers });

      if (options.promptResponse) {
        const custom =
          typeof options.promptResponse === 'function'
            ? await options.promptResponse(body, state)
            : options.promptResponse;
        sendJson(res, custom.status ?? 200, custom.body ?? {});
        return;
      }

      state.promptCounter += 1;
      const promptId = `mock-prompt-${state.promptCounter}`;
      state.lastPromptId = promptId;
      sendJson(res, 200, { prompt_id: promptId, number: state.promptCounter, node_errors: {} });
      return;
    }

    // ---- GET /history/{prompt_id} ----
    const historyMatch = /^\/history\/([^/]+)$/.exec(pathname);
    if (req.method === 'GET' && historyMatch) {
      const promptId = decodeURIComponent(historyMatch[1]);
      const call = (state.historyCounts.get(promptId) || 0) + 1;
      state.historyCounts.set(promptId, call);
      state.historyCalls.push({ promptId, call, headers: req.headers });

      if (options.neverFinish || call <= (options.pendingHistoryPolls ?? 0)) {
        sendJson(res, 200, {});
        return;
      }
      if (options.historyMode === 'error') {
        const entry = options.historyErrorEntry || DEFAULT_ERROR_ENTRY;
        sendJson(res, 200, { [promptId]: entry });
        return;
      }
      if (options.historyMode === 'no-output') {
        sendJson(res, 200, {
          [promptId]: { status: { status_str: 'success', completed: true, messages: [] }, outputs: {} },
        });
        return;
      }
      if (options.historyMode === 'http-error') {
        sendJson(res, options.historyHttpStatus ?? 500, { error: 'mock history failure' });
        return;
      }
      sendJson(res, 200, {
        [promptId]: {
          status: { status_str: 'success', completed: true, messages: [] },
          outputs: { '9': { images: outputImages } },
        },
      });
      return;
    }

    // ---- GET /view ----
    if (req.method === 'GET' && pathname === '/view') {
      state.viewCalls.push({
        filename: url.searchParams.get('filename'),
        subfolder: url.searchParams.get('subfolder'),
        type: url.searchParams.get('type'),
        headers: req.headers,
      });
      if (options.viewStatus && options.viewStatus !== 200) {
        sendJson(res, options.viewStatus, { error: 'mock view failed' });
        return;
      }
      sendRaw(res, 200, state.outputImage, 'image/png');
      return;
    }

    // ---- Checkpoint 列表 ----
    if (req.method === 'GET' && pathname === '/object_info/CheckpointLoaderSimple') {
      state.checkpointCalls.push({ path: pathname });
      if (checkpointMode === 'single') {
        sendJson(res, 200, { CheckpointLoaderSimple: checkpointNode });
      } else {
        sendJson(res, 404, { error: 'not found' });
      }
      return;
    }
    if (req.method === 'GET' && pathname === '/object_info') {
      state.checkpointCalls.push({ path: pathname });
      if (checkpointMode === 'aggregate-only' || checkpointMode === 'single') {
        sendJson(res, 200, { CheckpointLoaderSimple: checkpointNode });
      } else {
        sendJson(res, 404, { error: 'not found' });
      }
      return;
    }

    // ---- GET /system_stats ----
    if (req.method === 'GET' && pathname === '/system_stats') {
      state.systemStatsCalls += 1;
      if (options.systemStatsStatus && options.systemStatsStatus !== 200) {
        sendJson(res, options.systemStatsStatus, options.systemStatsBody || { error: 'mock system stats failure' });
        return;
      }
      sendJson(
        res,
        200,
        options.systemStatsBody || {
          system: { comfyui_version: version, os: 'nt' },
          devices: [{ name: deviceName, type: 'cuda', index: 0 }],
        },
      );
      return;
    }

    sendJson(res, 404, { error: `mock ComfyUI: no route for ${req.method} ${pathname}` });
  }

  const info = await listenLocal(handle);
  state.baseUrl = info.baseUrl;
  return {
    ...info,
    state,
    get outputImage() {
      return state.outputImage;
    },
    /** 运行中替换 /view 返回的图片（E2E 需要在同一 mock 上切换到 RGBA 透明输出时使用）。 */
    setOutputImage(buffer) {
      if (!Buffer.isBuffer(buffer)) throw new Error('setOutputImage 需要 Buffer');
      state.outputImage = buffer;
    },
    outputImages,
    checkpoints,
    /** 返回已记录的上传文件名（便于断言工作流占位符）。 */
    uploadedByName(name) {
      return state.uploads.find((u) => u.filename === name) || null;
    },
  };
}

// ---------------------------------------------------------------------------
// Mock 模型文件下载（供 pluginInstaller 测试，安装时所有网络只连这里）
// ---------------------------------------------------------------------------

/**
 * 启动通用的本地模型文件服务：
 *   GET <pathname> → 按 files 返回字节（默认 200，可覆盖 status / contentType / delayMs），未知路径 404。
 * files 形如 { ['/Comfy-Org/.../model.safetensors']: Buffer } 或 { path: { body, status } }。
 * 记录 state.requests / state.fileRequests，便于断言 MOGUYA_HF_ENDPOINT 重写与镜像回退。
 */
export async function startMockModelFiles({ files = {}, delayMs = 0 } = {}) {
  const entries = new Map();
  for (const [rawPath, rawValue] of Object.entries(files)) {
    const key = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const value =
      rawValue &&
      typeof rawValue === 'object' &&
      !Buffer.isBuffer(rawValue) &&
      !(rawValue instanceof Uint8Array)
        ? rawValue
        : { body: rawValue };
    const body =
      Buffer.isBuffer(value.body) || value.body instanceof Uint8Array
        ? Buffer.from(value.body)
        : Buffer.from(String(value.body ?? ''), 'utf8');
    entries.set(key, {
      status: value.status ?? 200,
      body,
      contentType: value.contentType || 'application/octet-stream',
      delayMs: value.delayMs ?? 0,
    });
  }

  const state = {
    baseUrl: '',
    requests: [],
    fileRequests: [],
  };

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const record = { method: req.method, path: url.pathname, headers: req.headers };
    state.requests.push(record);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'mock model files: method not allowed' });
      return;
    }
    state.fileRequests.push(record);
    const entry = entries.get(url.pathname);
    const wait = entry?.delayMs ?? delayMs;
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    if (!entry) {
      sendJson(res, 404, { error: `mock model file not found: ${url.pathname}` });
      return;
    }
    if (entry.status !== 200) {
      sendJson(res, entry.status, { error: `mock model file status ${entry.status}` });
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': entry.contentType,
        'Content-Length': entry.body.length,
        Connection: 'close',
      });
      res.end();
      return;
    }
    sendRaw(res, 200, entry.body, entry.contentType);
  }

  const info = await listenLocal(handle);
  state.baseUrl = info.baseUrl;
  return {
    ...info,
    state,
    /** 给某个 pathname 的 mock 内容（未配置则 undefined）。 */
    fileBuffer(pathname) {
      const key = pathname.startsWith('/') ? pathname : `/${pathname}`;
      return entries.get(key)?.body;
    },
    /** 某个 pathname 被请求的次数。 */
    hitCount(pathname) {
      const key = pathname.startsWith('/') ? pathname : `/${pathname}`;
      return state.fileRequests.filter((r) => r.path === key).length;
    },
  };
}

// ---------------------------------------------------------------------------
// Mock OpenAI 兼容 API（Images Edits + Chat Completions）
// ---------------------------------------------------------------------------

/**
 * 启动 mock OpenAI 兼容服务：
 *   POST /v1/images/edits       解析 multipart，记录 model/prompt/image/mask，按 imagesMode 返回
 *   POST /v1/chat/completions   记录 JSON 请求，按 chatMode 返回
 *   GET  /files/{name}          返回 64x48 PNG（用于 url / markdown 图片下载）
 *
 * @param {object} [options]
 * @param {Buffer} [options.outputImage]           mock 返回的图片，默认 64x48 PNG
 * @param {'b64'|'url'|'error'|'no-image'} [options.imagesMode]
 * @param {'inline-data'|'markdown-url'|'no-image'|'error'} [options.chatMode]
 * @param {number} [options.imagesErrorStatus]     默认 429
 * @param {number} [options.chatErrorStatus]       默认 429
 * @param {string} [options.imagesErrorMessage]
 * @param {string} [options.chatErrorMessage]
 */
export async function startMockOpenAi(options = {}) {
  const outputImage =
    options.outputImage || (await makeImageBuffer({ width: 64, height: 48, color: '#22aa66' }));
  const imagesMode = options.imagesMode || 'b64';
  const chatMode = options.chatMode || 'inline-data';
  const imagesErrorStatus = options.imagesErrorStatus ?? 429;
  const chatErrorStatus = options.chatErrorStatus ?? 429;
  const imagesErrorMessage = options.imagesErrorMessage || 'mock images quota exceeded';
  const chatErrorMessage = options.chatErrorMessage || 'mock chat quota exceeded';

  const state = {
    baseUrl: '',
    requests: [],
    imageEditCalls: [],
    chatCalls: [],
    fileRequests: [],
  };

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    state.requests.push({ method: req.method, path: pathname });

    // ---- POST /v1/images/edits ----
    if (req.method === 'POST' && pathname === '/v1/images/edits') {
      const { fields, files } = await parseMultipart(req);
      const call = { headers: req.headers, fields, files: {}, filesList: files };
      for (const file of files) call.files[file.field] = file;
      state.imageEditCalls.push(call);

      if (imagesMode === 'error') {
        sendJson(res, imagesErrorStatus, {
          error: { message: imagesErrorMessage, type: 'rate_limit_error', code: 'mock_rate_limit' },
        });
        return;
      }
      if (imagesMode === 'no-image') {
        sendJson(res, 200, { created: 1, data: [{ revised_prompt: 'mock produced no image' }] });
        return;
      }
      if (imagesMode === 'url') {
        sendJson(res, 200, { created: 1, data: [{ url: `${state.baseUrl}/files/edited.png` }] });
        return;
      }
      // 默认 b64_json
      sendJson(res, 200, {
        created: 1,
        data: [{ b64_json: outputImage.toString('base64'), revised_prompt: 'mock edited image' }],
      });
      return;
    }

    // ---- POST /v1/chat/completions ----
    if (req.method === 'POST' && pathname === '/v1/chat/completions') {
      const raw = await readRawBody(req);
      let body = null;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        body = null;
      }
      state.chatCalls.push({ headers: req.headers, body });

      if (chatMode === 'error') {
        sendJson(res, chatErrorStatus, {
          error: { message: chatErrorMessage, type: 'rate_limit_error', code: 'mock_chat_rate_limit' },
        });
        return;
      }
      if (chatMode === 'no-image') {
        sendJson(res, 200, {
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: '抱歉，我无法生成图片。' }, finish_reason: 'stop' },
          ],
        });
        return;
      }
      if (chatMode === 'markdown-url') {
        sendJson(res, 200, {
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: `编辑完成：\n\n![edited](${state.baseUrl}/files/chat-edited.png)\n`,
              },
              finish_reason: 'stop',
            },
          ],
        });
        return;
      }
      // 默认 inline-data：choices[0].message.images[0].image_url.url = data:image/png;base64,...
      sendJson(res, 200, {
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: '',
              images: [
                {
                  type: 'image_url',
                  image_url: { url: `data:image/png;base64,${outputImage.toString('base64')}` },
                },
              ],
            },
            finish_reason: 'stop',
          },
        ],
      });
      return;
    }

    // ---- GET /files/{name} ----
    if (req.method === 'GET' && pathname.startsWith('/files/')) {
      state.fileRequests.push({ path: pathname, headers: req.headers });
      sendRaw(res, 200, outputImage, 'image/png');
      return;
    }

    sendJson(res, 404, { error: `mock OpenAI: no route for ${req.method} ${pathname}` });
  }

  const info = await listenLocal(handle);
  state.baseUrl = info.baseUrl;
  return { ...info, state, outputImage };
}
