#!/usr/bin/env node
/**
 * 本地 Web 模式端到端验收（无 Electron）：
 *   pnpm test:e2e
 *
 * 覆盖八个定向本地 ComfyUI 插件：
 *   · 物体移除 Qwen-Image（PrunaAI/P-Q-Image-2.1-Remove-Object + 6 步 ComfyUI 工作流，tag 去水印）
 *   · 局部重绘 SD 1.5（runwayml/stable-diffusion-inpainting，tag 去水印 + 轻量）
 *   · 局部重绘 FLUX.1（FLUX.1 Fill Dev + ObjectRemovalFluxFill LoRA，tags 去水印 + 局部重绘 + 擦除）
 *   · 提示词修图 Qwen-Image（Qwen-Image-2.1 + 6 步蒸馏 LoRA，16 节点无遮罩整图编辑）
 *   · 扩图 Qwen-Image（PrunaAI/P-Q-Image-2.1-Outpaint 6 步 LoRA + 6 步蒸馏，17 节点；画布橙色扩图框可拖拽/缩放/移到画布外，右侧栏配置 + 扩图到画布 + 向外扩 20%）
 *   · 文生图 Qwen-Image（Qwen-Image-2.1 文生图，14 节点 T2I；1K/2K/3K、比例/等于画布；未选图片/选图片都在「插件」列表显示入口卡片，点击进入右侧栏细节）
 *   · 真实照片修复 RealRestorer（order 7，无遮罩、4 节点自定义节点工作流、20 模型 + 9 节点文件 + 1 工作流；ui.promptPlaceholder + 4 个 ui.promptPresets 快捷任务；卡片进入右侧栏，画布底部无调整条）
 *   · 抠图 Qwen-Image（order 8，Qwen-Image 2.1 原生 RGBA 透明通道，9 节点官方背景移除工作流、无 6 步 LoRA；3 共享模型 + 1 工作流；不涂抹自动抠图 / 涂抹整个主体后宿主画红轮廓只保留主体；输出带 alpha 的透明 PNG）
 *   1. 首页：插件下拉完全隐藏；顶栏为「新建 / 打开图片 / 插件管理 / 配置」（无刷新；新建与打开图片同为主按钮）；八个插件契约/排序；插件配置：未安装显示「安装」、安装后恢复启用
 *   2. 本地 ComfyUI 安装流程：未填安装目录 → 去配置；安装目录输入即时校验（无效琥珀提示 / 有效绿色勾；Web 不显示浏览目录）；缺 6 项 → 下载/校验/复制 → 就绪
 *   3. 画布调整：具体插件入口（非去水印功能下拉）；遮罩可选；无高级参数
 *   4. 无遮罩运行：提示词原样送入 6 步工作流（无红色轮廓、无 suffix、无 mask 上传）
 *   5. 涂抹遮罩运行：宿主绘制纯红轮廓（gap 2 / width 3）+ prompt suffix；上传原图（轮廓图）1 张；应用并保存
 *   6. 模型缺失时：不显示长错误；安装检查入口 + 运行禁用；画布内弹窗完成安装
 *   7. 局部重绘 SD 1.5（SD 1.5 Inpainting）：安装/遮罩必需/9 节点固定 checkpoint 工作流/高级参数（无 Checkpoint 覆盖）
 *   8. Web 导出：浏览器下载 + 明确文件名/位置提示；工具栏 tag / 纯图标退出等 UI 细节
 *   9. 缩小画布：按钮在「适合画布」前；20%–90% / 5% 步进滑块、比例输入、宽高输入与等比联动；缩放图片+文字；撤销/重做
 *   10. 插件列表/右侧栏 UI：未安装显示安装按钮→滚到安装检查；隐藏列表说明/通知；右侧栏「插件」、暂时隐藏抠图/转矢量
 *   11. 自动保存：防抖自动写回 + 顶部状态；编辑后立即返回会 flush；重开恢复；周期自动保存
 *   12. 局部重绘 FLUX.1（FLUX.1 Fill Dev）：安装 5 模型/LoRA+工作流 → 必须遮罩 → 14 节点官方 fill 工作流+ObjectRemoval LoRA → 应用
 *   13. 提示词修图：共享模型只补 16 节点工作流；安装门槛 → 无遮罩/无笔刷/无高级参数；画布底部不显示调整条，开始处理/应用结果在右侧栏；已移除通用说明与缩回原图尺寸开关 → 指令原样送入 → 应用
 *   14. 扩图：共享模型 + Outpaint LoRA/工作流安装 → 画布上橙色扩图框（无旋转、8 向手柄、可拖到画布外；隐藏普通选择/resize 框）→ 拖拽/缩放/扩图到画布/向外扩 20% → 灰底 (128,128,128) 画布 + Scene 指令 → 17 节点 → 新图层/扩展画布/图层平移
 *   15. 提示词画图：未选图片与选图片都显示插件入口卡片（不直接展开）；点击卡片 → 右侧栏细节；安装门槛；1K/2K/3K + 7 比例/等于画布；14 节点 T2I（1024×576 + 1×1 占位图）→ 新图层；退出细节回插件列表
 *   15b. 真实照片修复 RealRestorer：插件卡片带 4 个 tags；进入右侧栏后显示 promptPlaceholder + 4 个快捷任务按钮；点击预设回填 textarea；无画布底部调整条（开始处理/应用在右侧栏）；安装弹窗显示缺 30 项（20 模型 + 9 自定义节点 + 1 工作流）；全程不访问 raw.githubusercontent / jsDelivr
 *   15c. 抠图 Qwen-Image：卡片带 4 个 tags → 安装弹窗只缺 1 个工作流（3 个共享模型随 Qwen 已装，8 GB 需勾选显存确认）→ 安装后显示笔刷/清除遮罩（遮罩可选）+ 4 个快捷任务 → 自动抠图（官方提示词、上传原图无红轮廓、9 节点 RGBA 工作流）→ 结果保存后仍带 alpha/透明像素且尺寸回贴 800×600 → 涂抹主体（宿主红轮廓、prompt 追加 outlined in red 两段约束、不上传 mask）→ 结果仍为透明 RGBA
 *   16. 项目封面：打开图片即有封面；自动保存后封面自动更新为 640 长边缩略图；Qwen 与 T2I 后内容/尺寸/URL 版本均更新，列表卡片显示最新截图
 *   17. 顶栏交互模式：中部鼠标（图层选择）/ 手形（平移画布）单选 segment（图标垂直居中）；手形拖拽平移；按住中键临时进入平移、释放恢复；平移时扩图框随视野移动而目标尺寸不变；鼠标滚轮、触控板双指缩放（ctrl+wheel）= 画布缩放；segment 后独立「居中并适合画布」按钮（已居中 fit 隐藏）；原始图片/文件菜单按钮隐藏（代码留底）；自动保存状态改为灰字精简「已保存 HH:mm」并移到居中 fit 按钮后；「暂无漫剧项目」保存到素材按钮及相关弹窗/处理代码删除
 *
 * 八个插件中 Qwen 系列共享 3 个基础模型（同 size/sha 假文件由 model.path 确定性生成）+ 各自 LoRA（抠图只用共享基础模型、无 LoRA）；RealRestorer 使用独有模型 + 自定义节点包；
 * E2E 复制 plugins 到临时目录改写为很小的假模型文件 + 本地 mock 下载源，通过 MOGUYA_HF_ENDPOINT 指到本地 HTTP 服务器（模型）；
 * RealRestorer 的自定义节点文件 URL 也被改写到同一个本地 mock 服务器（`/moguya-e2e-nodes/...`），绝不访问 raw.githubusercontent / jsDelivr。
 * 安装器真实执行检查/下载/hash/写入/轮询流程。真实模型合计约 83 GiB+。
 * 真实 Chrome/Edge + 本地 Web 服务 + mock ComfyUI。截图输出 test-results/e2e/。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import { startWebServer } from '../server/index.mjs';
import {
  startMockComfyUi,
  makeTempDir,
  cleanupTempDir,
  makeImageBuffer,
  makeTransparentImageBuffer,
} from './helpers/mockServers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCREENSHOT_DIR = path.join(REPO_ROOT, 'test-results', 'e2e');
const PLUGIN_ID = 'qwen-image-2.1-remove-object';
const SD_PLUGIN_ID = 'sd15-inpainting';
const FLUX_PLUGIN_ID = 'flux1-fill-dev';
const PROMPT_EDIT_PLUGIN_ID = 'qwen-image-2.1-prompt-edit';
const OUTPAINT_PLUGIN_ID = 'qwen-image-2.1-outpaint';
const T2I_PLUGIN_ID = 'qwen-image-2.1-text-to-image';
const REALRESTORER_PLUGIN_ID = 'realrestorer';
const REALRESTORER_PLUGIN_NAME = '真实照片修复 RealRestorer';
const MATTING_PLUGIN_ID = 'qwen-image-2.1-matting';
const MATTING_PLUGIN_NAME = '抠图 Qwen-Image';
const MATTING_DEFAULT_PROMPT = 'Remove the background, and output a PNG image';
const MATTING_PRESERVE_PROMPT =
  'Keep only the subject outlined in red and remove everything else, including the background.';
const MATTING_PROMPT_SUFFIX =
  'Remove the red outline as well and output a PNG image with a transparent background.';
const MATTING_TAGS = ['抠图', '透明背景', '主体提取', 'Qwen-Image 2.1'];
const MATTING_PROMPT_PRESETS = [
  { label: '自动抠图', prompt: MATTING_DEFAULT_PROMPT },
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
const REALRESTORER_NODE_TARGET = 'custom_nodes/ComfyUI-RealRestorer';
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
const ALL_INSTALL_IDS = [
  PLUGIN_ID,
  SD_PLUGIN_ID,
  FLUX_PLUGIN_ID,
  PROMPT_EDIT_PLUGIN_ID,
  OUTPAINT_PLUGIN_ID,
  T2I_PLUGIN_ID,
  REALRESTORER_PLUGIN_ID,
  MATTING_PLUGIN_ID,
];
const COMFY_COLOR = '#cc7733';
const SAMPLE_W = 800;
const SAMPLE_H = 600;
const MODEL_SERVER_DELAY_MS = 120;

function findBrowserExecutable() {
  const env = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || process.env.CHROME_PATH;
  const candidates = [
    env,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const file of candidates) {
    if (file && path.isAbsolute(file)) {
      try {
        if (fsSync.existsSync(file)) return file;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

async function waitUntil(fn, { timeout = 8000, interval = 120, label = 'condition' } = {}) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`等待超时：${label}${last instanceof Error ? `（最后错误：${last.message}）` : ''}`);
}

async function waitToastsGone(page, timeout = 12000) {
  await waitUntil(async () => (await page.locator('.ant-message-notice').count()) === 0, {
    timeout,
    label: 'AntD 提示消失',
  });
}

async function apiJson(baseUrl, pathname, init) {
  const res = await fetch(new URL(pathname, baseUrl), {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!res.ok) {
    throw new Error(
      `HTTP ${res.status} ${pathname}: ${typeof body === 'string' ? body : JSON.stringify(body)}`,
    );
  }
  return body;
}

async function centerPixelOfDataUrl(dataUrl) {
  const m = /^data:image\/[\w.+-]+;base64,([\s\S]+)$/i.exec(dataUrl);
  assert(m, '图片应为 data URL');
  const buffer = Buffer.from(m[1], 'base64');
  const { data, info } = await sharp(buffer).raw().toBuffer({ resolveWithObject: true });
  const x = Math.floor(info.width / 2);
  const y = Math.floor(info.height / 2);
  const idx = (y * info.width + x) * info.channels;
  return { r: data[idx], g: data[idx + 1], b: data[idx + 2], width: info.width, height: info.height };
}

function nearColor(actual, expected, tolerance = 4) {
  assert.ok(Math.abs(actual.r - expected.r) <= tolerance, `R ${actual.r} != ${expected.r}`);
  assert.ok(Math.abs(actual.g - expected.g) <= tolerance, `G ${actual.g} != ${expected.g}`);
  assert.ok(Math.abs(actual.b - expected.b) <= tolerance, `B ${actual.b} != ${expected.b}`);
}

async function countRedPixels(buffer) {
  const { data, info } = await sharp(buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let count = 0;
  for (let i = 0; i < data.length; i += info.channels) {
    if (data[i] > 240 && data[i + 1] < 25 && data[i + 2] < 25) count += 1;
  }
  return count;
}

/** 本地 mock 模型文件服务器：按 HF 原始 URL 的 pathname 提供很小的假模型文件 */
async function startMockModelServer({ files, delayMs = MODEL_SERVER_DELAY_MS }) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    requests.push({ method: req.method, path: url.pathname });
    const body = files.get(url.pathname);
    if (!body) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('not found');
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(body.length));
    res.setHeader('Cache-Control', 'no-store');
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    res.end(body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  return { server, url, requests };
}

async function main() {
  const browserPath = findBrowserExecutable();
  if (!browserPath) {
    throw new Error(
      '未找到 Chrome/Edge。请设置 PLAYWRIGHT_CHROMIUM_EXECUTABLE 指向可用的 Chromium 内核浏览器后重试。',
    );
  }
  if (!(await fs.stat(path.join(REPO_ROOT, 'dist-web', 'index.html')).catch(() => null))) {
    throw new Error('未找到 dist-web/index.html，请先运行 pnpm build:web（或直接运行 pnpm test:e2e）');
  }

  await fs.mkdir(SCREENSHOT_DIR, { recursive: true });
  const dataDir = await makeTempDir('moguya-e2e-web-');
  const tempRoot = await makeTempDir('moguya-e2e-plugin-');
  const installDir = path.join(tempRoot, 'ComfyUI');
  const pluginsRoot = path.join(tempRoot, 'plugins');
  const samplePath = path.join(dataDir, 'sample-watermark.png');

  const samplePng = await sharp({
    create: { width: SAMPLE_W, height: SAMPLE_H, channels: 3, background: '#335577' },
  })
    .composite([
      {
        input: Buffer.from(
          `<svg width="${SAMPLE_W}" height="${SAMPLE_H}"><rect x="240" y="270" width="320" height="60" rx="6" fill="#ffffff" opacity="0.82"/></svg>`,
        ),
        top: 0,
        left: 0,
      },
    ])
    .png()
    .toBuffer();
  await fs.writeFile(samplePath, samplePng);

  // 复制真实插件到临时 pluginsRoot，并把模型替换为很小的假文件（不改动真实 plugins/）
  await fs.cp(path.join(REPO_ROOT, 'plugins'), pluginsRoot, { recursive: true });
  const modelFiles = new Map();
  const manifestsById = new Map();
  const pendingNodeFiles = [];
  // 八个插件共用的 Qwen 基础模型/LoRA 使用同一份假文件（同一 size/sha），避免逐插件 shrink 时互相覆盖。
  for (const id of ALL_INSTALL_IDS) {
    const dir = path.join(pluginsRoot, id);
    const mfPath = path.join(dir, 'plugin.json');
    const mf = JSON.parse(await fs.readFile(mfPath, 'utf-8'));
    for (const [index, model] of mf.install.models.entries()) {
      const key = new URL(model.url).pathname;
      let body = modelFiles.get(key);
      if (!body) {
        body = Buffer.from(
          `MOGUYA-E2E-MODEL:${key}\n${'x'.repeat(900 + modelFiles.size * 113 + index * 17)}`,
        );
        modelFiles.set(key, body);
      }
      model.sizeBytes = body.length;
      model.sha256 = crypto.createHash('sha256').update(body).digest('hex');
    }
    // 自定义节点包（目前只有 RealRestorer）：逐个文件改写为很小的假 Python 源码。
    // 节点 URL 不受 MOGUYA_HF_ENDPOINT 影响；这里先指向占位地址，等本地 mock 服务器启动后
    // 再改写成 `${modelServer.url}/moguya-e2e-nodes/...`，确保 e2e 绝不访问 raw.githubusercontent / jsDelivr。
    for (const pack of mf.install.customNodes ?? []) {
      for (const file of pack.files ?? []) {
        const key = `/moguya-e2e-nodes/${id}/${pack.target}/${file.path}`;
        const body = Buffer.from(
          `MOGUYA-E2E-NODE:${key}\n${'y'.repeat(180 + pendingNodeFiles.length * 29)}`,
        );
        modelFiles.set(key, body);
        file.sizeBytes = body.length;
        file.sha256 = crypto.createHash('sha256').update(body).digest('hex');
        file.url = `http://127.0.0.1:9${key}`;
        pendingNodeFiles.push({ id, file, key });
      }
    }
    await fs.writeFile(mfPath, JSON.stringify(mf, null, 2));
    manifestsById.set(id, mf);
  }
  const manifest = manifestsById.get(PLUGIN_ID);
  const sdManifest = manifestsById.get(SD_PLUGIN_ID);
  const fluxManifest = manifestsById.get(FLUX_PLUGIN_ID);
  const promptEditManifest = manifestsById.get(PROMPT_EDIT_PLUGIN_ID);
  const outpaintManifest = manifestsById.get(OUTPAINT_PLUGIN_ID);
  const t2iManifest = manifestsById.get(T2I_PLUGIN_ID);
  const mattingManifest = manifestsById.get(MATTING_PLUGIN_ID);
  const pluginDir = path.join(pluginsRoot, PLUGIN_ID);

  const modelServer = await startMockModelServer({ files: modelFiles });
  // 本地 mock 服务器端口已知：把自定义节点文件 URL 指向同一台本地服务器，并重写 manifest。
  for (const { file, key } of pendingNodeFiles) file.url = `${modelServer.url}${key}`;
  for (const id of ALL_INSTALL_IDS) {
    await fs.writeFile(
      path.join(pluginsRoot, id, 'plugin.json'),
      JSON.stringify(manifestsById.get(id), null, 2),
    );
  }
  const previousHfEndpoint = process.env.MOGUYA_HF_ENDPOINT;
  process.env.MOGUYA_HF_ENDPOINT = modelServer.url;

  const comfyMock = await startMockComfyUi({
    outputImage: await makeImageBuffer({ width: 420, height: 320, color: COMFY_COLOR }),
  });
  const web = await startWebServer({ port: 0, dataDir, pluginsRoot, quiet: true });
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    acceptDownloads: true,
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  const shot = async (name) => {
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, name), fullPage: false });
  };

  /** 截图像素（CSS px，与 page.screenshot 视口坐标一致）。 */
  const screenshotPixel = async (x, y) => {
    const buf = await page.screenshot({
      clip: { x: Math.round(x), y: Math.round(y), width: 1, height: 1 },
    });
    const { data } = await sharp(buf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    return { r: data[0], g: data[1], b: data[2] };
  };

  /** 侧栏「开始处理/应用结果」操作区是否位于「常用提示词」按钮区之后（DOM 顺序 + 视觉纵向位置）。 */
  const sidebarActionsBelowPresets = async () => {
    return page.evaluate(() => {
      const presets = document.querySelector('[data-testid="plugin-sidebar-presets"]');
      const actions = document.querySelector('[data-testid="plugin-sidebar-actions"]');
      if (!presets || !actions) return false;
      const follows = Boolean(
        presets.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING,
      );
      const pr = presets.getBoundingClientRect();
      const ar = actions.getBoundingClientRect();
      return follows && ar.top >= pr.bottom - 1;
    });
  };

  const openSettings = async (tab) => {
    await page.locator('[data-testid="project-open-settings-button"]').click();
    await page.locator('[data-testid="api-settings-modal"]').waitFor({ timeout: 15000 });
    if (tab === 'plugins') await page.locator('[data-testid="settings-tab-plugins"]').click();
  };

  const saveSettings = async () => {
    await page.locator('[data-testid="settings-save"]').click();
    await page.locator('[data-testid="api-settings-modal"]').waitFor({
      state: 'hidden',
      timeout: 15000,
    });
    await waitToastsGone(page);
  };

  const openPluginManager = async () => {
    await page.locator('[data-testid="project-open-plugins-button"]').click();
    await page.locator('[data-testid="api-settings-modal"]').waitFor({ timeout: 15000 });
    await page.locator('[data-testid="plugin-list-view"]').waitFor({ timeout: 15000 });
  };

  const openPluginDetail = async () => {
    await openPluginManager();
    await page.locator(`[data-testid="plugin-config-${PLUGIN_ID}"]`).click();
    await page.locator(`[data-testid="plugin-detail-${PLUGIN_ID}"]`).waitFor({ timeout: 15000 });
  };

  /**
   * 安装确认框的显存不足确认（本机 8 GB：Qwen / FLUX / 提示词修图 / 扩图 / 文生图 / RealRestorer 必须勾选后才能下载；
   * SD 1.5（最低 4 GB / 推荐 6 GB）匹配，不出现勾选框）。返回是否出现勾选框，便于按实际显存做容错断言。
   */
  const ackInstallHardwareWarningIfPresent = async () => {
    // 画布上可能存在隐藏的旧弹窗/确认框（destroyOnHidden 动画期间）；只操作当前可见的确认框。
    const confirm = page.locator('[data-testid="plugin-install-confirm"]:visible').last();
    await confirm.waitFor({ timeout: 8000 });
    const ack = confirm.locator('[data-testid="plugin-install-hardware-ack"]');
    if ((await ack.count()) === 0) return false;
    // antd Checkbox 的 data-testid 可能在 input 上，也可能在 label 包装层；优先定位原生 input。
    const input = ack.locator('input[type="checkbox"]').first();
    const box = (await input.count()) > 0 ? input : ack;
    const readChecked = () => box.isChecked().catch(() => false);
    if (!(await readChecked())) {
      await box.check({ force: true }).catch(() => {});
      await box.click({ force: true }).catch(() => {});
      await page.waitForTimeout(120);
      if (!(await readChecked())) {
        // 兜底：点击 checkbox 的可视外框 / label
        await ack
          .locator('xpath=ancestor::label[1]')
          .click({ force: true })
          .catch(() => {});
      }
    }
    await waitUntil(async () => (await readChecked()) === true, {
      timeout: 5000,
      label: '勾选「我已了解本机显存不足…」',
    });
    await waitUntil(
      async () =>
        !(await page
          .locator('[data-testid="plugin-install-confirm-start"]:visible')
          .last()
          .isDisabled()),
      { timeout: 5000, label: '勾选显存确认后「确认下载并安装」按钮可用' },
    );
    return true;
  };

  /** 「打开图片」：与拖拽图片相同，按图片尺寸创建项目并进入编辑器（替代已隐藏的首页插件下拉）。 */
  const openImageProject = async (filePath = samplePath) => {
    await page.locator('[data-testid="project-open-image-input"]').setInputFiles(filePath);
    await page.waitForURL(/#\/image-editor/, { timeout: 30000 });
    await page.locator('.yiman-image-editor-layer-item').first().waitFor({ timeout: 30000 });
    await page.waitForTimeout(500);
  };
  const selectImageLayer = async (name = null) => {
    const item = name
      ? page.locator('.yiman-image-editor-layer-item').filter({ hasText: name }).first()
      : page.locator('.yiman-image-editor-layer-item').first();
    await item.waitFor({ timeout: 15000 });
    await item.click();
    await page.waitForTimeout(350);
  };
  const enterImagePlugin = async (pluginId) => {
    await selectImageLayer();
    const entry = page.locator(`[data-testid="image-plugin-${pluginId}"]`);
    await entry.waitFor({ timeout: 15000 });
    await entry.click();
    await page.locator('[data-testid="plugin-sidebar"]').waitFor({ timeout: 15000 });
    await page.waitForTimeout(400);
  };
  /**
   * 画布上的插件安装弹窗：有可安装缺失项时，「下载并安装缺失文件」按钮必须位于
   * modal footer 内、紧挨「关闭」左侧（不在 body 的 plugin-install-dialog 内容区）。
   */
  const assertInstallStartButtonInFooter = async (installDialog) => {
    const modalContainer = installDialog.locator(
      'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " ant-modal-container ")][1]',
    );
    const footer = modalContainer.locator('.ant-modal-footer');
    await footer.locator('[data-testid="plugin-install-start-button"]').waitFor({ timeout: 10000 });
    const buttonIds = await footer
      .locator('button')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));
    assert.ok(
      buttonIds.length >= 2 &&
        buttonIds[buttonIds.length - 2] === 'plugin-install-start-button' &&
        buttonIds[buttonIds.length - 1] === 'plugin-install-dialog-close',
      `安装按钮应在弹窗 footer 中紧挨「关闭」左侧：${JSON.stringify(buttonIds)}`,
    );
    assert.equal(
      await installDialog.locator('[data-testid="plugin-install-start-button"]').count(),
      0,
      '安装按钮不应再出现在弹窗 body 内容区（plugin-install-dialog）',
    );
  };
  const coverCenterPixel = async (coverUrl) => {
    const res = await fetch(new URL(coverUrl, web.url));
    assert.equal(res.ok, true, `封面 URL 应可访问：${coverUrl}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const meta = await sharp(buf).metadata();
    const left = Math.max(0, Math.floor((meta.width ?? 1) / 2));
    const top = Math.max(0, Math.floor((meta.height ?? 1) / 2));
    const pixel = await sharp(buf)
      .extract({ left, top, width: 1, height: 1 })
      .removeAlpha()
      .raw()
      .toBuffer();
    return { width: meta.width, height: meta.height, pixel: [...pixel] };
  };

  /** 等待最新项目保存的图片结果带 alpha 且存在透明像素（RGBA 抠图结果落盘验证）。 */
  const waitForSavedRgbaImage = async (label) =>
    waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        if (!list.length) return null;
        const doc = await apiJson(web.url, `/api/image-projects/${list[0].id}/doc`);
        if (!doc.ok || !Array.isArray(doc.objects)) return null;
        const img = doc.objects.find((o) => o.type === 'image');
        if (!img || typeof img.src !== 'string' || !img.src.startsWith('data:')) return null;
        const buffer = Buffer.from(img.src.split(',')[1], 'base64');
        const meta = await sharp(buffer).metadata();
        if (meta.hasAlpha !== true || meta.channels !== 4) return null;
        const rgba = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        let transparent = 0;
        for (let i = 3; i < rgba.data.length; i += 4) {
          if (rgba.data[i] === 0) transparent += 1;
        }
        if (transparent <= 0) return null;
        return { img, buffer, meta, rgba, transparent };
      },
      { timeout: 15000, label },
    );

  try {
    let initialCoverUrl = '';
    let initialCoverPixel = null;
    let hardware0 = null;
    // ===================== 1. 首页：隐藏插件下拉；顶栏「新建 / 打开图片 / 插件管理 / 配置」；八插件契约 =====================
    await page.goto(web.url, { waitUntil: 'networkidle' });
    await page.getByText('蘑菇鸭', { exact: true }).waitFor();
    const homePluginButton = page.locator('[data-testid="project-plugin-button"]');
    await page.locator('[data-testid="project-open-image-button"]').waitFor({ timeout: 10000 });
    assert.equal(await homePluginButton.count(), 0, '首页「插件」下拉应完全不显示');
    assert.equal(await page.locator('[data-testid="project-plugin-qwen-image-2.1-remove-object"]').count(), 0);
    assert.match(
      (await page.locator('[data-testid="project-open-image-button"]').innerText()).trim(),
      /^打开图片$/,
    );
    const homeButtonTexts = (await page.locator('header button').allInnerTexts()).map((t) =>
      t.replace(/\s/g, ''),
    );
    assert.deepEqual(
      homeButtonTexts,
      ['新建', '打开图片', '插件管理', '配置'],
      '首页顶栏按钮顺序应为：新建 / 打开图片 / 插件管理 / 配置（刷新已移除，配置移到插件管理后面）',
    );
    assert.equal(
      await page.locator('header').getByText('刷新', { exact: true }).count(),
      0,
      '首页顶栏不再显示「刷新」按钮',
    );
    const homeNewButton = page.locator('[data-testid="project-new-button"]');
    const homeOpenImageButton = page.locator('[data-testid="project-open-image-button"]');
    assert.equal((await homeNewButton.innerText()).trim(), '新建', '新建项目按钮文案应为「新建」');
    assert.equal(
      await homeOpenImageButton.evaluate((el) => getComputedStyle(el).backgroundColor),
      await homeNewButton.evaluate((el) => getComputedStyle(el).backgroundColor),
      '「打开图片」应与「新建」使用相同的主按钮样式',
    );
    assert.match(await homeOpenImageButton.getAttribute('class'), /ant-btn-primary/, '打开图片应为 primary 按钮');
    assert.match(await homeNewButton.getAttribute('class'), /ant-btn-primary/, '新建应为 primary 按钮');
    assert.equal(await page.locator('[data-testid="project-watermark-button"]').count(), 0);
    assert.equal(await page.locator('[data-testid="project-watermark-plugin-watermark-removal-llm"]').count(), 0);
    assert.equal(await page.locator('.ant-dropdown:not(.ant-dropdown-hidden)').count(), 0);
    await shot('01-home.png');

    // 显卡检测仍在启动/后端进行（GET /api/hardware 供安装闸门与配置中心使用），
    // 但按用户要求不再在项目列表/首页显示显卡状态条。
    hardware0 = await apiJson(web.url, '/api/hardware');
    assert.equal(hardware0.ok, true, 'GET /api/hardware 应返回 ok:true');
    assert.equal(
      await page.locator('[data-testid="project-hardware-status"]').count(),
      0,
      '项目列表/首页不应显示显卡状态条（用户要求移除；检测结果只在配置中心与安装确认中使用）',
    );
    assert.equal(
      await page.locator('[data-testid="project-hardware-summary"]').count(),
      0,
      '项目列表不应残留显卡摘要',
    );
    if (hardware0.available) assert.ok(hardware0.primary?.name, '已检测到显卡时应返回 primary.name');

    const apiPlugins0 = await apiJson(web.url, '/api/plugins');
    assert.equal(apiPlugins0.length, 8, '应有八个定向插件');
    assert.deepEqual(
      apiPlugins0.map((p) => p.id),
      ALL_INSTALL_IDS,
      '插件顺序：Qwen 物体移除、SD、FLUX、提示词修图、扩图、提示词画图、真实照片修复 RealRestorer、抠图 Qwen-Image',
    );
    assert.equal(apiPlugins0[0].name, '物体移除 Qwen-Image');
    assert.equal(apiPlugins0[0].type, 'local-comfyui');
    assert.deepEqual(apiPlugins0[0].tags, ['去水印']);
    assert.equal(apiPlugins0[0].installStatus.installed, false);
    assert.equal(apiPlugins0[0].installStatus.applicable, true);
    // 新需求：/api/plugins 必须附带 hardware 与 hardwareFit，并按当前显存给出语义正确的状态
    assert.equal(apiPlugins0[0].hardware.quantization, 'int8');
    assert.equal(apiPlugins0[0].hardware.minVramGb, 12);
    assert.equal(apiPlugins0[0].hardware.recommendedVramGb, 16);
    assert.match(apiPlugins0[0].hardware.label, /INT8/);
    assert.ok(apiPlugins0[0].hardwareFit, 'GET /api/plugins 应附带 hardwareFit');
    const qwenFit0 = apiPlugins0[0].hardwareFit;
    if (hardware0.available && typeof hardware0.vramGb === 'number') {
      const expectedQwen =
        hardware0.vramGb + 0.05 < 12
          ? 'insufficient'
          : hardware0.vramGb + 0.05 < 16
            ? 'tight'
            : 'recommended';
      assert.equal(qwenFit0.status, expectedQwen, 'Qwen hardwareFit 应按显存阈值判定');
      assert.equal(qwenFit0.requiredAck, expectedQwen === 'insufficient');
      assert.equal(qwenFit0.gpu.name, hardware0.primary.name);
      if (expectedQwen === 'insufficient') assert.match(qwenFit0.message, /低于 .*最低要求 12 GB/);
      if (hardware0.vramGb <= 8) {
        assert.equal(
          apiPlugins0.find((p) => p.id === FLUX_PLUGIN_ID).hardwareFit.status,
          'insufficient',
          '8 GB 机器上 FLUX（最低 16 GB）应显存不足',
        );
        assert.equal(
          apiPlugins0.find((p) => p.id === REALRESTORER_PLUGIN_ID).hardwareFit.status,
          'insufficient',
          '8 GB 机器上 RealRestorer（最低 24 GB）应显存不足',
        );
        assert.equal(
          apiPlugins0.find((p) => p.id === REALRESTORER_PLUGIN_ID).hardwareFit.minVramGb,
          24,
        );
        assert.equal(
          apiPlugins0.find((p) => p.id === MATTING_PLUGIN_ID).hardwareFit.status,
          'insufficient',
          '8 GB 机器上抠图（最低 12 GB）应显存不足',
        );
        assert.equal(
          apiPlugins0.find((p) => p.id === MATTING_PLUGIN_ID).hardwareFit.requiredAck,
          true,
          '8 GB 机器上抠图安装前应要求确认显存不足',
        );
      }
    } else {
      assert.equal(qwenFit0.status, 'unknown');
      assert.equal(qwenFit0.requiredAck, false);
    }
    // 本机显存是否低于 Qwen 最低 12 GB（8 GB 机器为 true）；其它显存机器按此变量容错
    const qwenNeedsAck = Boolean(
      hardware0.available && typeof hardware0.vramGb === 'number' && hardware0.vramGb + 0.05 < 12,
    );
    const sdPlugin0 = apiPlugins0.find((p) => p.id === SD_PLUGIN_ID);
    assert.equal(sdPlugin0.name, '局部重绘 SD 1.5');
    assert.equal(sdPlugin0.type, 'local-comfyui');
    assert.deepEqual(sdPlugin0.tags, ['去水印', '轻量']);
    assert.deepEqual(sdPlugin0.maskRequiredFor, ['comfyui']);
    assert.equal(sdPlugin0.ui.hideCheckpoint, true);
    assert.equal(sdPlugin0.ui.hideAdvancedParams, false);
    assert.equal(sdPlugin0.install.models.length, 1);
    assert.equal(sdPlugin0.installStatus.applicable, true);
    assert.equal(sdPlugin0.installStatus.installed, false);
    assert.match(sdPlugin0.installStatus.error || '', /安装目录/);
    assert.equal(sdPlugin0.hardware.quantization, 'fp16');
    assert.equal(sdPlugin0.hardware.minVramGb, 4);
    assert.equal(sdPlugin0.hardware.recommendedVramGb, 6);
    assert.equal(sdPlugin0.hardware.label, 'FP16（SD 1.5 Inpainting 单 Checkpoint）');
    if (hardware0.available && typeof hardware0.vramGb === 'number') {
      const expectedSd =
        hardware0.vramGb + 0.05 < 4
          ? 'insufficient'
          : hardware0.vramGb + 0.05 < 6
            ? 'tight'
            : 'recommended';
      assert.equal(sdPlugin0.hardwareFit.status, expectedSd, 'SD 1.5 hardwareFit 应按显存阈值判定');
      assert.equal(sdPlugin0.hardwareFit.requiredAck, expectedSd === 'insufficient');
    }
    assert.equal(sdPlugin0.workflowTemplate.includes('{{mask_name}}'), true);
    assert.equal(sdPlugin0.workflowTemplate.includes('{{checkpoint}}'), false);
    assert.match(sdPlugin0.workflowTemplate, /"ckpt_name": "sd-v1-5-inpainting\.ckpt"/);
    assert.equal(Object.keys(JSON.parse(sdPlugin0.workflowTemplate)).length, 9);
    const fluxPlugin0 = apiPlugins0.find((p) => p.id === FLUX_PLUGIN_ID);
    assert.equal(fluxPlugin0.name, '局部重绘 FLUX.1');
    assert.equal(fluxPlugin0.type, 'local-comfyui');
    assert.deepEqual(fluxPlugin0.tags, ['去水印', '局部重绘', '擦除']);
    assert.deepEqual(fluxPlugin0.maskRequiredFor, ['comfyui']);
    assert.equal(fluxPlugin0.ui.hideAdvancedParams, true);
    assert.equal(fluxPlugin0.install.models.length, 5);
    assert.equal(fluxPlugin0.installStatus.applicable, true);
    assert.equal(fluxPlugin0.installStatus.installed, false);
    assert.match(fluxPlugin0.installStatus.error || '', /安装目录/);
    const fluxWorkflow = JSON.parse(fluxPlugin0.workflowTemplate);
    assert.equal(Object.keys(fluxWorkflow).length, 14);
    assert.equal(fluxWorkflow['1'].class_type, 'UNETLoader');
    assert.equal(fluxWorkflow['1'].inputs.unet_name, 'flux1-fill-dev.safetensors');
    assert.equal(fluxWorkflow['2'].class_type, 'DualCLIPLoader');
    assert.equal(fluxWorkflow['2'].inputs.clip_name1, 'clip_l.safetensors');
    assert.equal(fluxWorkflow['2'].inputs.clip_name2, 't5xxl_fp8_e4m3fn.safetensors');
    assert.equal(fluxWorkflow['3'].inputs.vae_name, 'ae.safetensors');
    assert.equal(fluxWorkflow['5'].class_type, 'LoadImageMask');
    assert.equal(fluxWorkflow['5'].inputs.channel, 'red');
    assert.equal(fluxWorkflow['7'].class_type, 'FluxGuidance');
    assert.equal(fluxWorkflow['7'].inputs.guidance, 30);
    assert.equal(fluxWorkflow['9'].class_type, 'InpaintModelConditioning');
    assert.equal(fluxWorkflow['9'].inputs.noise_mask, true);
    assert.equal(fluxWorkflow['10'].class_type, 'LoraLoaderModelOnly');
    assert.equal(fluxWorkflow['10'].inputs.lora_name, 'removal_timestep_alpha-2-1740.safetensors');
    assert.equal(fluxWorkflow['10'].inputs.strength_model, 1);
    assert.equal(fluxWorkflow['11'].class_type, 'DifferentialDiffusion');
    assert.equal(fluxWorkflow['12'].class_type, 'KSampler');
    assert.equal(fluxWorkflow['12'].inputs.sampler_name, 'euler');
    assert.equal(fluxWorkflow['12'].inputs.scheduler, 'normal');
    assert.equal(fluxWorkflow['14'].class_type, 'SaveImage');

    // 三个新插件（提示词修图 / 扩图 / 提示词画图）的契约
    const promptEdit0 = apiPlugins0.find((p) => p.id === PROMPT_EDIT_PLUGIN_ID);
    assert.equal(promptEdit0.name, '提示词修图 Qwen-Image');
    assert.equal(promptEdit0.type, 'local-comfyui');
    assert.equal(promptEdit0.capability, 'image_edit');
    assert.equal(promptEdit0.capabilityLabel, '提示词修图');
    assert.deepEqual(promptEdit0.tags, ['提示词修图', '图像编辑', 'Qwen-Image 2.1']);
    assert.deepEqual(promptEdit0.maskRequiredFor, []);
    assert.equal(promptEdit0.ui.hideAdvancedParams, true);
    assert.equal(promptEdit0.ui.generation, false);
    assert.equal(promptEdit0.ui.outpaint, false);
    assert.equal(promptEdit0.install.models.length, 4);
    assert.equal(promptEdit0.installStatus.applicable, true);
    assert.equal(promptEdit0.installStatus.installed, false);
    assert.match(promptEdit0.installStatus.error || '', /安装目录/);
    const promptEditWorkflow = JSON.parse(promptEdit0.workflowTemplate);
    assert.equal(Object.keys(promptEditWorkflow).length, 16, '提示词修图应为 16 节点 API 工作流');
    assert.equal(promptEditWorkflow['4'].inputs.lora_name, 'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors');
    assert.equal(promptEditWorkflow['4'].inputs.strength_model, 1);
    assert.equal(promptEditWorkflow['8'].class_type, 'TextEncodeQwenImage21');
    assert.equal(promptEditWorkflow['8'].inputs.prompt, '{{prompt}}');
    assert.ok(promptEditWorkflow['8'].inputs['images.image_1']);
    assert.equal(promptEditWorkflow['8'].inputs.resolution, 0);
    assert.equal(promptEditWorkflow['12'].inputs.sigmas.split(',').length, 7, '6 步 ManualSigmas 应有 7 个断点');
    assert.equal(promptEditWorkflow['9'].inputs.cfg, 1);
    assert.equal(promptEdit0.workflowTemplate.includes('{{mask_name}}'), false);
    assert.equal(promptEdit0.workflowTemplate.includes('LoadImageMask'), false);
    assert.equal(promptEdit0.workflowTemplate.includes('remove_object'), false, '提示词修图不叠加 remove-object LoRA');

    const outpaint0 = apiPlugins0.find((p) => p.id === OUTPAINT_PLUGIN_ID);
    assert.equal(outpaint0.name, '扩图 Qwen-Image');
    assert.equal(outpaint0.type, 'local-comfyui');
    assert.equal(outpaint0.capability, 'image_outpaint');
    assert.equal(outpaint0.capabilityLabel, '扩图');
    assert.deepEqual(outpaint0.tags, ['扩图', '外扩', 'Qwen-Image 2.1']);
    assert.deepEqual(outpaint0.maskRequiredFor, []);
    assert.equal(outpaint0.ui.hideAdvancedParams, true);
    assert.equal(outpaint0.ui.outpaint, true);
    assert.equal(outpaint0.install.models.length, 5);
    assert.equal(outpaint0.installStatus.applicable, true);
    assert.equal(outpaint0.installStatus.installed, false);
    const outpaintLora0 = outpaint0.install.models.find((m) => m.id === 'pruna-outpaint-6step-lora');
    // 上述 size/sha 是 E2E 改写后的假模型；真实元数据从仓库 manifest 校验
    const realOutpaintManifest = JSON.parse(
      await fs.readFile(path.join(REPO_ROOT, 'plugins', OUTPAINT_PLUGIN_ID, 'plugin.json'), 'utf-8'),
    );
    const realOutpaintLora = realOutpaintManifest.install.models.find(
      (m) => m.id === 'pruna-outpaint-6step-lora',
    );
    assert.equal(realOutpaintLora.sizeBytes, 167848728);
    assert.equal(realOutpaintLora.sha256, '59f05e9e9ae333076e8959f966e57f81fbabeb6139c2e3587dd44e078af6fc74');
    assert.match(outpaintLora0.url, /PrunaAI\/P-Q-Image-2\.1-Outpaint-Comfy/);
    assert.equal(
      outpaintLora0.path,
      'models/loras/p_q_image_2.1_outpaint_6_steps_v0.2_comfyui_bf16.safetensors',
    );
    const outpaintWorkflow = JSON.parse(outpaint0.workflowTemplate);
    assert.equal(Object.keys(outpaintWorkflow).length, 17, '扩图应为 17 节点 API 工作流');
    assert.equal(outpaintWorkflow['4'].inputs.lora_name, 'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors');
    assert.equal(outpaintWorkflow['5'].class_type, 'LoraLoaderModelOnly');
    assert.equal(
      outpaintWorkflow['5'].inputs.lora_name,
      'p_q_image_2.1_outpaint_6_steps_v0.2_comfyui_bf16.safetensors',
    );
    assert.equal(outpaintWorkflow['5'].inputs.strength_model, 1);
    assert.equal(outpaintWorkflow['9'].inputs.prompt, '{{prompt}}');
    assert.equal(outpaintWorkflow['9'].inputs.resolution, 0);
    assert.equal(outpaint0.workflowTemplate.includes('{{mask_name}}'), false);
    assert.equal(outpaint0.workflowTemplate.includes('OutpaintCanvas'), false, '无需 Pruna 自定义节点');
    assert.equal(outpaint0.workflowTemplate.includes('custom_nodes'), false);

    const t2i0 = apiPlugins0.find((p) => p.id === T2I_PLUGIN_ID);
    assert.equal(t2i0.name, '文生图 Qwen-Image');
    assert.equal(t2i0.type, 'local-comfyui');
    assert.equal(t2i0.capability, 'draw');
    assert.equal(t2i0.capabilityLabel, '文生图');
    assert.deepEqual(t2i0.tags, ['文生图', 'Qwen-Image 2.1']);
    assert.deepEqual(t2i0.maskRequiredFor, []);
    assert.equal(t2i0.ui.generation, true);
    assert.equal(t2i0.ui.imageLayerTool, false);
    assert.equal(t2i0.ui.hideAdvancedParams, true);
    assert.equal(t2i0.install.models.length, 4);
    assert.equal(t2i0.installStatus.applicable, true);
    assert.equal(t2i0.installStatus.installed, false);
    const t2iWorkflow = JSON.parse(t2i0.workflowTemplate);
    assert.equal(Object.keys(t2iWorkflow).length, 14, '提示词画图应为 14 节点 T2I 工作流');
    assert.equal(t2iWorkflow['4'].inputs.lora_name, 'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors');
    assert.equal(t2iWorkflow['6'].class_type, 'TextEncodeQwenImage21');
    assert.equal(t2iWorkflow['6'].inputs.prompt, '{{prompt}}');
    assert.equal(t2iWorkflow['6'].inputs.images, undefined, '文生图不向 TextEncode 传参考图');
    assert.equal(t2iWorkflow['11'].class_type, 'EmptyLatentImage');
    assert.equal(t2iWorkflow['11'].inputs.width, '{{width}}');
    assert.equal(t2iWorkflow['11'].inputs.height, '{{height}}');
    assert.equal(t2i0.workflowTemplate.includes('{{image_name}}'), false);
    assert.equal(t2i0.workflowTemplate.includes('{{mask_name}}'), false);

    // 真实照片修复 RealRestorer（order 7）：无遮罩、4 个 tags、promptPresets、20 模型 + 9 节点文件 + 1 工作流
    const realrestorer0 = apiPlugins0.find((p) => p.id === REALRESTORER_PLUGIN_ID);
    assert.ok(realrestorer0, '应有真实照片修复 RealRestorer 插件');
    assert.equal(realrestorer0.name, REALRESTORER_PLUGIN_NAME);
    assert.equal(realrestorer0.order, 7);
    assert.equal(realrestorer0.type, 'local-comfyui');
    assert.equal(realrestorer0.capability, 'photo_restoration');
    assert.equal(realrestorer0.capabilityLabel, '去模糊');
    assert.deepEqual(realrestorer0.tags, ['去模糊', '去反光', '老照片修复', '降噪']);
    assert.deepEqual(realrestorer0.maskRequiredFor, []);
    assert.equal('maskOutline' in realrestorer0, false);
    assert.equal(realrestorer0.ui.imageLayerTool, true);
    assert.equal(realrestorer0.ui.projectEntry, true);
    assert.equal(realrestorer0.ui.hideAdvancedParams, true);
    assert.equal(realrestorer0.ui.generation, false);
    assert.equal(realrestorer0.ui.outpaint, false);
    assert.match(realrestorer0.ui.promptPlaceholder, /去模糊 \/ 去反光 \/ 老照片修复 \/ 降噪/);
    assert.deepEqual(realrestorer0.ui.promptPresets, REALRESTORER_PROMPT_PRESETS);
    assert.equal(realrestorer0.defaults.prompt, 'Restore the details and keep the original composition.');
    assert.equal(realrestorer0.defaults.preserveSize, true);
    assert.equal(realrestorer0.defaults.steps, 28);
    assert.equal(realrestorer0.defaults.cfg, 3);
    assert.equal(realrestorer0.defaults.denoise, 1);
    assert.equal('seed' in realrestorer0.defaults, false);
    assert.equal(realrestorer0.install.models.length, 20);
    assert.equal(realrestorer0.install.models[0].path, 'models/RealRestorer/transformer/config.json');
    assert.equal(realrestorer0.install.models[19].path, 'models/RealRestorer/processor/vocab.json');
    assert.equal(realrestorer0.install.customNodes.length, 1, '应暴露 1 个自定义节点包');
    const rrPack0 = realrestorer0.install.customNodes[0];
    assert.equal(rrPack0.id, 'comfyui-realrestorer');
    assert.equal(rrPack0.target, REALRESTORER_NODE_TARGET);
    assert.equal(rrPack0.files.length, 9);
    assert.deepEqual(rrPack0.files.map((file) => file.path), REALRESTORER_NODE_FILE_PATHS);
    assert.ok(
      rrPack0.files.every(
        (file) =>
          file.url.startsWith(`${modelServer.url}/moguya-e2e-nodes/${REALRESTORER_PLUGIN_ID}/`) &&
          file.sizeBytes > 0 &&
          /^[0-9a-f]{64}$/.test(file.sha256),
      ),
      'e2e 中节点文件 URL 应改写为本地 mock（绝不访问 raw.githubusercontent / jsDelivr），并带假文件大小/SHA',
    );
    // 下载地址只能是本地 mock（models 走 MOGUYA_HF_ENDPOINT；nodes 直接指向 modelServer）；
    // notes 文案里仍会提到「来源 raw.githubusercontent.com」，因此只检查真正的 URL 字段。
    const rrInstallUrls = [
      ...realrestorer0.install.models.map((model) => model.url),
      ...rrPack0.files.map((file) => file.url),
    ];
    assert.ok(
      rrInstallUrls.every(
        (url) => !url.includes('raw.githubusercontent.com') && !url.includes('cdn.jsdelivr.net'),
      ),
      'e2e 改写后 install 的模型/节点下载 URL 不应再指向 raw.githubusercontent / jsDelivr',
    );
    assert.equal(realrestorer0.install.workflow.id, 'realrestorer-api');
    assert.equal(
      realrestorer0.install.workflow.target,
      'user/default/workflows/moguya/realrestorer.api.json',
    );
    assert.equal(
      (await fs.stat(path.join(REPO_ROOT, 'plugins', REALRESTORER_PLUGIN_ID, 'workflows', 'realrestorer.api.json'))).size,
      1073,
      '真实 RealRestorer 工作流源文件为 1073 字节',
    );
    assert.equal(realrestorer0.installStatus.applicable, true);
    assert.equal(realrestorer0.installStatus.installed, false);
    assert.match(realrestorer0.installStatus.error || '', /安装目录/);
    const realrestorerWorkflow0 = JSON.parse(realrestorer0.workflowTemplate);
    assert.deepEqual(
      Object.fromEntries(Object.entries(realrestorerWorkflow0).map(([id, node]) => [id, node.class_type])),
      {
        '1': 'LoadImage',
        '2': 'RealRestorerModelLoader',
        '3': 'RealRestorerSampler',
        '4': 'SaveImage',
      },
      'RealRestorer 工作流：LoadImage → RealRestorerModelLoader → RealRestorerSampler → SaveImage',
    );
    assert.equal(realrestorerWorkflow0['1'].inputs.image, '{{image_name}}');
    assert.equal(realrestorerWorkflow0['2'].inputs.model, 'RealRestorer');
    assert.equal(realrestorerWorkflow0['2'].inputs.precision, 'bfloat16');
    assert.equal(realrestorerWorkflow0['2'].inputs.keep_model_loaded, true);
    assert.deepEqual(realrestorerWorkflow0['3'].inputs.RR_Model, ['2', 0]);
    assert.deepEqual(realrestorerWorkflow0['3'].inputs.image, ['1', 0]);
    assert.equal(realrestorerWorkflow0['3'].inputs.task_preset, 'Custom');
    assert.equal(realrestorerWorkflow0['3'].inputs.instruction, '{{prompt}}');
    assert.equal(realrestorerWorkflow0['3'].inputs.guidance_scale, '{{cfg}}');
    assert.equal(realrestorerWorkflow0['3'].inputs.size_level, 1024);
    assert.equal(realrestorerWorkflow0['3'].inputs.device_strategy, 'auto');
    assert.deepEqual(realrestorerWorkflow0['4'].inputs.images, ['3', 0]);
    assert.equal(realrestorer0.workflowTemplate.includes('{{mask_name}}'), false);
    assert.equal(realrestorer0.workflowTemplate.includes('LoadImageMask'), false);
    assert.equal(realrestorer0.workflowTemplate.includes('CheckpointLoader'), false);

    // 抠图 Qwen-Image（order 8）：3 共享模型 + 1 工作流 = 4 项；maskOutline + 官方红轮廓/透明 PNG 约束；9 节点 RGBA 工作流
    const matting0 = apiPlugins0.find((p) => p.id === MATTING_PLUGIN_ID);
    assert.ok(matting0, '应有抠图 Qwen-Image 插件');
    assert.equal(matting0.name, MATTING_PLUGIN_NAME);
    assert.equal(matting0.version, '1.0.0');
    assert.equal(matting0.order, 8, '抠图 Qwen-Image 应为 order 8（最后一个）');
    assert.equal(matting0.type, 'local-comfyui');
    assert.deepEqual(matting0.providers, ['comfyui']);
    assert.equal(matting0.capability, 'matting');
    assert.equal(matting0.capabilityLabel, '抠图');
    assert.deepEqual(matting0.tags, MATTING_TAGS);
    assert.deepEqual(matting0.maskRequiredFor, []);
    assert.equal('supportsWorkflowOverride' in matting0, false);
    assert.equal(matting0.enabled, true);
    assert.equal(matting0.hardware.quantization, 'int8');
    assert.equal(matting0.hardware.minVramGb, 12);
    assert.equal(matting0.hardware.recommendedVramGb, 16);
    assert.match(matting0.hardware.label, /INT8/);
    assert.equal(matting0.ui.imageLayerTool, true);
    assert.equal(matting0.ui.projectEntry, true);
    assert.equal(matting0.ui.hideAdvancedParams, true);
    assert.equal(matting0.ui.generation, false);
    assert.equal(matting0.ui.outpaint, false);
    assert.match(matting0.ui.promptPlaceholder, /自动抠图/);
    assert.match(matting0.ui.promptPlaceholder, /涂抹主体/);
    assert.deepEqual(matting0.ui.promptPresets, MATTING_PROMPT_PRESETS);
    assert.deepEqual(
      matting0.ui.promptPresets.map((preset) => preset.label),
      ['自动抠图', '保留人物', '保留商品', '保留宠物'],
    );
    assert.equal(matting0.defaults.prompt, MATTING_DEFAULT_PROMPT);
    assert.equal(matting0.defaults.preserveSize, true);
    assert.equal(matting0.defaults.brushSize, 80);
    assert.equal(matting0.defaults.steps, 25);
    assert.equal(matting0.defaults.cfg, 1);
    assert.equal(matting0.defaults.denoise, 1);
    assert.equal('seed' in matting0.defaults, false);
    assert.equal('timeoutMs' in matting0.defaults, false);
    // maskOutline：红轮廓几何 + 两段提示词（官方背景移除约束 + 透明 PNG 输出约束）
    assert.deepEqual(matting0.maskOutline, {
      color: [255, 0, 0],
      gap: 2,
      width: 3,
      widthLarge: 4,
      largeShortSide: 900,
      preservePrompt: MATTING_PRESERVE_PROMPT,
      promptSuffix: MATTING_PROMPT_SUFFIX,
    });
    assert.match(matting0.maskOutline.preservePrompt, /outlined in red/i);
    assert.match(matting0.maskOutline.promptSuffix, /transparent background/);

    // 安装计划：3 个共享基础模型（无 6 步 LoRA）+ 1 个 RGBA 工作流 = 4 项；无自定义节点
    assert.equal(matting0.install.kind, 'local-comfyui');
    assert.equal(matting0.install.models.length, 3);
    assert.deepEqual(
      matting0.install.models.map((model) => model.id),
      ['qwen-image-2.1-int8', 'qwen3vl-8b-int8', 'qwen-image-2.1-vae'],
    );
    assert.deepEqual(
      matting0.install.models.map((model) => model.path),
      [
        'models/diffusion_models/qwen_image_2.1_int8_convrot.safetensors',
        'models/text_encoders/qwen3vl_8b_int8_convrot.safetensors',
        'models/vae/qwen_image_2.1_vae_bf16.safetensors',
      ],
    );
    for (const model of matting0.install.models) {
      const qwenModel = apiPlugins0[0].install.models.find((item) => item.path === model.path);
      assert.ok(qwenModel, `Qwen 物体移除应声明共享模型 ${model.path}`);
      assert.equal(model.sizeBytes, qwenModel.sizeBytes, `e2e 共享模型 ${model.path} 假文件大小应一致`);
      assert.equal(model.sha256, qwenModel.sha256, `e2e 共享模型 ${model.path} 假文件 SHA 应一致`);
    }
    assert.equal(matting0.install.models.some((model) => model.kind === 'lora'), false);
    assert.equal('customNodes' in matting0.install, false, '抠图不需要自定义节点');
    const realMattingManifest = JSON.parse(
      await fs.readFile(path.join(REPO_ROOT, 'plugins', MATTING_PLUGIN_ID, 'plugin.json'), 'utf-8'),
    );
    assert.equal(realMattingManifest.install.models.length, 3);
    assert.equal(realMattingManifest.install.models.some((model) => model.kind === 'lora'), false);
    assert.equal('customNodes' in realMattingManifest.install, false);
    assert.equal(
      realMattingManifest.install.models.reduce((sum, model) => sum + model.sizeBytes, 0),
      17283091112,
      '真实 manifest 的 3 个共享基础模型合计 17,283,091,112 B（不含 6 步 LoRA）',
    );
    assert.equal(realMattingManifest.install.workflow.id, 'qwen-image-2.1-matting-api');
    assert.equal(matting0.install.workflow.id, 'qwen-image-2.1-matting-api');
    assert.equal(matting0.install.workflow.source, 'workflows/qwen-image-2.1-matting.api.json');
    assert.equal(
      matting0.install.workflow.target,
      'user/default/workflows/moguya/qwen-image-2.1-matting.api.json',
    );
    assert.equal(matting0.install.methods.length, 2);
    assert.ok(matting0.install.notes.length >= 4);
    assert.equal(matting0.installStatus.applicable, true);
    assert.equal(matting0.installStatus.installed, false);
    assert.match(matting0.installStatus.error || '', /安装目录/);

    const mattingWorkflow0 = JSON.parse(matting0.workflowTemplate);
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(mattingWorkflow0).map(([id, node]) => [id, node.class_type]),
      ),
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
      '抠图工作流：UNETLoader/CLIPLoader/VAELoader → QwenImage21Cache → TextEncodeQwenImage21(res=0) → KSampler → VAEDecode → SaveImageAdvanced',
    );
    assert.equal(Object.keys(mattingWorkflow0).length, 9, '抠图应为 9 节点官方背景移除工作流');
    assert.equal(mattingWorkflow0['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors');
    assert.equal(mattingWorkflow0['2'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors');
    assert.equal(mattingWorkflow0['2'].inputs.type, 'qwen_image');
    assert.equal(mattingWorkflow0['3'].inputs.vae_name, 'qwen_image_2.1_vae_bf16.safetensors');
    assert.equal(mattingWorkflow0['5'].inputs.image, '{{image_name}}');
    assert.equal(mattingWorkflow0['6'].inputs.prompt, '{{prompt}}');
    assert.equal(mattingWorkflow0['6'].inputs.negative_prompt, '{{negative_prompt}}');
    assert.equal(mattingWorkflow0['6'].inputs.resolution, 0);
    assert.deepEqual(mattingWorkflow0['6'].inputs['images.image_1'], ['5', 0]);
    assert.equal(mattingWorkflow0['7'].inputs.sampler_name, 'euler');
    assert.equal(mattingWorkflow0['7'].inputs.scheduler, 'simple');
    assert.equal(mattingWorkflow0['7'].inputs.steps, '{{steps}}');
    assert.equal(mattingWorkflow0['7'].inputs.cfg, '{{cfg}}');
    assert.equal(mattingWorkflow0['7'].inputs.denoise, 1.0);
    assert.equal(mattingWorkflow0['9'].inputs.filename_prefix, 'moguya_qwen_matting');
    assert.equal(mattingWorkflow0['9'].inputs.format, 'png');
    assert.equal(mattingWorkflow0['9'].inputs['format.bit_depth'], '8-bit');
    assert.equal(mattingWorkflow0['9'].inputs['format.channels'], 'RGBA (4 channels)');
    assert.equal(mattingWorkflow0['9'].inputs['format.input_color_space'], 'sRGB');
    assert.equal(matting0.workflowTemplate.includes('{{mask_name}}'), false, '抠图不向 ComfyUI 上传 mask 文件');
    assert.equal(matting0.workflowTemplate.includes('LoadImageMask'), false);
    assert.equal(matting0.workflowTemplate.includes('LoraLoader'), false, '抠图不使用 6 步 LoRA');
    assert.equal(matting0.workflowTemplate.includes('CheckpointLoader'), false);
    // 与 e2e 改写后的 manifest 保持一致（source 文件大小 / 3 个缩小后模型 + 工作流）
    assert.equal(
      matting0.install.workflow.source,
      mattingManifest.install.workflow.source,
      'e2e 临时 manifest 的 workflow.source 应与真实插件一致',
    );

    for (const oldId of ['watermark-removal-llm', 'watermark-removal-comfyui', 'watermark-removal-local-comfyui']) {
      assert.equal(apiPlugins0.some((p) => p.id === oldId), false, `旧通用插件 ${oldId} 不应再存在`);
    }

    // ===================== 2. 插件详情：未填安装目录 → 去本地 ComfyUI 配置 =====================
    await openPluginManager();
    const pluginListText0 = await page.locator('[data-testid="plugin-list-view"]').innerText();
    assert.equal(await page.locator('[data-testid="plugins-notice"]').count(), 0, '插件列表说明提示已隐藏');
    assert.equal(pluginListText0.includes('每个插件固定一种类型'), false, '插件列表副标题已隐藏');
    assert.equal(pluginListText0.includes('插件从项目'), false, '插件自动发现说明已隐藏');
    assert.equal(
      await page.locator(`[data-testid="plugin-enable-${PLUGIN_ID}"]`).count(),
      0,
      '未安装的 Qwen 插件不显示启用开关',
    );
    assert.equal(
      await page.locator(`[data-testid="plugin-enable-${SD_PLUGIN_ID}"]`).count(),
      0,
      '未安装的 SD 插件不显示启用开关',
    );
    assert.equal(
      await page.locator(`[data-testid="plugin-enable-${FLUX_PLUGIN_ID}"]`).count(),
      0,
      '未安装的 FLUX 插件不显示启用开关',
    );
    const qwenInstallButton = page.locator(`[data-testid="plugin-install-${PLUGIN_ID}"]`);
    const sdInstallButton = page.locator(`[data-testid="plugin-install-${SD_PLUGIN_ID}"]`);
    const fluxInstallButton = page.locator(`[data-testid="plugin-install-${FLUX_PLUGIN_ID}"]`);
    const promptEditInstallButton = page.locator(`[data-testid="plugin-install-${PROMPT_EDIT_PLUGIN_ID}"]`);
    const outpaintInstallButton = page.locator(`[data-testid="plugin-install-${OUTPAINT_PLUGIN_ID}"]`);
    const t2iInstallButton = page.locator(`[data-testid="plugin-install-${T2I_PLUGIN_ID}"]`);
    const realrestorerInstallButton = page.locator(
      `[data-testid="plugin-install-${REALRESTORER_PLUGIN_ID}"]`,
    );
    const mattingInstallButton = page.locator(
      `[data-testid="plugin-install-${MATTING_PLUGIN_ID}"]`,
    );
    await qwenInstallButton.waitFor({ timeout: 5000 });
    await sdInstallButton.waitFor({ timeout: 5000 });
    await fluxInstallButton.waitFor({ timeout: 5000 });
    await promptEditInstallButton.waitFor({ timeout: 5000 });
    await outpaintInstallButton.waitFor({ timeout: 5000 });
    await t2iInstallButton.waitFor({ timeout: 5000 });
    await realrestorerInstallButton.waitFor({ timeout: 5000 });
    await mattingInstallButton.waitFor({ timeout: 5000 });
    assert.equal((await qwenInstallButton.innerText()).replace(/\s/g, ''), '安装');
    assert.equal((await sdInstallButton.innerText()).replace(/\s/g, ''), '安装');
    assert.equal((await fluxInstallButton.innerText()).replace(/\s/g, ''), '安装');
    assert.equal((await promptEditInstallButton.innerText()).replace(/\s/g, ''), '安装');
    assert.equal((await outpaintInstallButton.innerText()).replace(/\s/g, ''), '安装');
    assert.equal((await t2iInstallButton.innerText()).replace(/\s/g, ''), '安装');
    assert.equal((await realrestorerInstallButton.innerText()).replace(/\s/g, ''), '安装');
    assert.equal((await mattingInstallButton.innerText()).replace(/\s/g, ''), '安装');
    // 插件列表每个插件都应显示显存适配徽标（适配 8GB / 显存不足 · 需 ≥24GB / 未知）
    for (const id of ALL_INSTALL_IDS) {
      const badge = page.locator(`[data-testid="plugin-hardware-fit-${id}"]`);
      await badge.waitFor({ timeout: 5000 });
      assert.ok(
        (await badge.innerText()).trim().length > 0,
        `${id} 插件卡片应显示显存适配徽标`,
      );
      assert.ok(
        ['recommended', 'tight', 'insufficient', 'unknown'].includes(
          await badge.getAttribute('data-hardware-status'),
        ),
        `${id} 显存适配徽标应带 data-hardware-status`,
      );
    }
    if (hardware0.available && typeof hardware0.vramGb === 'number') {
      const rrBadgeText = await page
        .locator(`[data-testid="plugin-hardware-fit-${REALRESTORER_PLUGIN_ID}"]`)
        .innerText();
      if (hardware0.vramGb + 0.05 < 24) {
        assert.match(rrBadgeText, /显存不足/);
        assert.match(rrBadgeText, /24GB|≥24/);
      } else {
        assert.match(rrBadgeText, /适配|勉强/);
      }
      const sdBadgeText = await page
        .locator(`[data-testid="plugin-hardware-fit-${SD_PLUGIN_ID}"]`)
        .innerText();
      if (hardware0.vramGb + 0.05 >= 6) assert.match(sdBadgeText, /适配/);
    } else {
      for (const id of ALL_INSTALL_IDS) {
        assert.match(
          await page.locator(`[data-testid="plugin-hardware-fit-${id}"]`).innerText(),
          /未知/,
          `${id} 无显存信息时应显示「未知」`,
        );
      }
    }
    for (const id of [
      PROMPT_EDIT_PLUGIN_ID,
      OUTPAINT_PLUGIN_ID,
      T2I_PLUGIN_ID,
      REALRESTORER_PLUGIN_ID,
      MATTING_PLUGIN_ID,
    ]) {
      assert.equal(
        await page.locator(`[data-testid="plugin-enable-${id}"]`).count(),
        0,
        `未安装的新插件 ${id} 不显示启用开关`,
      );
    }
    await page.waitForTimeout(400); // 等设置弹窗展开动画完成
    await shot('01c-plugin-list-install-buttons.png');

    // 点「安装」→ 直接打开插件详情并滚动到「插件安装检查」
    await qwenInstallButton.click();
    await page.locator(`[data-testid="plugin-detail-${PLUGIN_ID}"]`).waitFor({ timeout: 15000 });
    assert.equal(
      await page.locator(`[data-testid="plugin-enable-${PLUGIN_ID}"]`).count(),
      0,
      '未安装时详情页也不显示启用开关',
    );
    await page.locator('[data-testid="plugin-detail-install-first-hint"]').waitFor({ timeout: 5000 });
    const qwenInstallPanel = page.locator('[data-testid="plugin-install-panel"]');
    await qwenInstallPanel.waitFor({ timeout: 15000 });
    await page.waitForTimeout(550);
    const qwenInstallPanelBox = await qwenInstallPanel.boundingBox();
    assert.ok(
      qwenInstallPanelBox && qwenInstallPanelBox.y >= 0 && qwenInstallPanelBox.y < 1000,
      `点击「安装」应进入详情并滚动到插件安装检查（panel y=${qwenInstallPanelBox?.y}）`,
    );
    assert.match(await page.locator(`[data-testid="plugin-detail-${PLUGIN_ID}"]`).innerText(), /物体移除 Qwen-Image/);
    assert.match(await page.locator(`[data-testid="plugin-detail-${PLUGIN_ID}"]`).innerText(), /去水印/);
    assert.match(await page.locator(`[data-testid="plugin-detail-type"]`).innerText(), /本地 ComfyUI/);
    assert.match(await page.locator('[data-testid="plugin-detail-current-version"]').innerText(), /v0\.2\.0/);
    assert.match(await page.locator('[data-testid="plugin-detail-range"]').innerText(), />=0\.1\.0 <0\.3\.0/);
    assert.match(await page.locator('[data-testid="plugin-detail-install"]').innerText(), /PrunaAI\/P-Q-Image-2\.1-Remove-Object|Qwen-Image 2\.1/);
    // 详情页展示量化版本与最低/推荐显存 + 本机适配结果
    const qwenDetailHardwareText = await page.locator('[data-testid="plugin-detail-hardware"]').innerText();
    assert.match(qwenDetailHardwareText, /INT8/);
    assert.match(qwenDetailHardwareText, /12 GB/);
    assert.match(qwenDetailHardwareText, /16 GB/);
    assert.equal(
      await page.locator('[data-testid="plugin-detail-hardware-label"]').innerText(),
      'INT8（Qwen-Image 2.1 扩散 + Qwen3-VL 8B INT8）',
    );
    assert.match(qwenDetailHardwareText, /最低显存|推荐显存|本机适配/);
    if (hardware0.available && typeof hardware0.vramGb === 'number' && hardware0.vramGb < 12) {
      assert.match(qwenDetailHardwareText, /显存不足/);
      assert.match(qwenDetailHardwareText, /最低要求 12 GB/);
    }
    await page.locator('[data-testid="plugin-install-panel"]').waitFor({ timeout: 15000 });
    // 初始未填写安装目录：安装面板应提示并引导到「本地 ComfyUI」页签
    await page.locator('[data-testid="plugin-install-go-local"]').waitFor({ timeout: 10000 });
    assert.match(await page.locator('[data-testid="plugin-install-panel"]').innerText(), /安装目录|本地 ComfyUI/);
    await shot('02-plugin-install-needs-local.png');
    await page.locator('[data-testid="plugin-install-go-local"]').click();
    await page.locator('[data-testid="local-comfyui-panel"]').waitFor({ timeout: 10000 });

    // 设置 → 本地 ComfyUI：新增「本地显卡」卡片（GPU 名称 / 总显存与空闲显存 / 驱动 / 检测来源 / 刷新）与 8 插件适配表
    const hardwarePanel = page.locator('[data-testid="hardware-panel"]');
    await hardwarePanel.waitFor({ timeout: 15000 });
    await waitUntil(
      async () =>
        (await page.locator('[data-testid="hardware-panel"] [data-hardware-status]').count()) === 8,
      { timeout: 15000, label: '本地显卡面板显示 8 个插件的显存适配' },
    );
    const hardwarePanelText = await hardwarePanel.innerText();
    assert.match(hardwarePanelText, /本地显卡/);
    assert.match(hardwarePanelText, /总显存|空闲显存/);
    assert.match(hardwarePanelText, /驱动/);
    assert.match(hardwarePanelText, /检测来源/);
    assert.match(hardwarePanelText, /估算|指导值/);
    assert.equal(await page.locator('[data-testid="hardware-plugin-list"] [data-hardware-status]').count(), 8);
    if (hardware0.available) {
      assert.ok(
        hardwarePanelText.includes(hardware0.primary.name),
        `本地显卡面板应显示 GPU 名称「${hardware0.primary.name}」`,
      );
      if (typeof hardware0.vramGb === 'number' && hardware0.vramGb > 0) {
        assert.match(hardwarePanelText, /显存/, '本地显卡面板应显示显存信息（RTX/8 GB）');
        const totalText = await page.locator('[data-testid="hardware-vram-total"]').innerText();
        assert.match(totalText, /GB/);
        const expectedGb = `${hardware0.vramGb.toFixed(1)} GB`;
        assert.ok(
          hardwarePanelText.includes(expectedGb) || totalText.includes('GB'),
          `本地显卡面板应显示约 ${expectedGb} 总显存`,
        );
      }
      if (hardware0.primary.driver) {
        assert.ok(hardwarePanelText.includes(hardware0.primary.driver), '面板应显示驱动版本');
      }
      if (typeof hardware0.vramGb === 'number') {
        const rrRow = page.locator(`[data-testid="hardware-plugin-${REALRESTORER_PLUGIN_ID}"]`);
        assert.equal(await rrRow.getAttribute('data-hardware-status'), hardware0.vramGb + 0.05 < 24 ? 'insufficient' : hardware0.vramGb + 0.05 < 40 ? 'tight' : 'recommended');
        const sdRow = page.locator(`[data-testid="hardware-plugin-${SD_PLUGIN_ID}"]`);
        assert.equal(await sdRow.getAttribute('data-hardware-status'), hardware0.vramGb + 0.05 < 4 ? 'insufficient' : hardware0.vramGb + 0.05 < 6 ? 'tight' : 'recommended');
        const mattingRow = page.locator(`[data-testid="hardware-plugin-${MATTING_PLUGIN_ID}"]`);
        assert.equal(
          await mattingRow.getAttribute('data-hardware-status'),
          hardware0.vramGb + 0.05 < 12
            ? 'insufficient'
            : hardware0.vramGb + 0.05 < 16
              ? 'tight'
              : 'recommended',
          '显卡面板抠图行应按最低 12 GB / 推荐 16 GB 判定',
        );
      }
    } else {
      assert.match(hardwarePanelText, /未检测到|检测已禁用/);
    }
    // 重新检测按钮：触发 POST /api/hardware/refresh，并刷新插件适配
    const refreshResp = page.waitForResponse(
      (res) =>
        res.url().includes('/api/hardware/refresh') && res.request().method() === 'POST',
      { timeout: 15000 },
    );
    await page.locator('[data-testid="hardware-refresh-button"]').click();
    const refreshed = await refreshResp;
    assert.equal(refreshed.status(), 200);
    await waitUntil(
      async () =>
        (await page.locator('[data-testid="hardware-refresh-button"] .anticon-loading').count()) === 0 &&
        (await page.locator('[data-testid="hardware-plugin-list"] [data-hardware-status]').count()) === 8,
      { timeout: 15000, label: '重新检测完成并刷新 8 个插件适配状态' },
    );
    // 滚动到「本地显卡」卡片并移开鼠标（避免刷新按钮 Tooltip 遮挡截图）
    await hardwarePanel.scrollIntoViewIfNeeded();
    await page.mouse.move(80, 520);
    await page.waitForTimeout(450);
    await shot('02c-settings-hardware-panel.png');

    // 填本地 ComfyUI 地址 + 安装目录；安装目录输入后自动检查并显示绿勾 / 无效提示
    await page.locator('[data-testid="local-comfyui-base-url"]').fill(comfyMock.baseUrl);
    // Web 模式浏览器拿不到绝对路径：不显示 Electron 的目录浏览按钮
    assert.equal(
      await page.locator('[data-testid="local-comfyui-install-dir-browse"]').count(),
      0,
      'Web 模式不显示目录浏览按钮',
    );
    // 先填一个存在但不是 ComfyUI 的目录：显示琥珀色无效标记与原因，不出现绿勾
    await page.locator('[data-testid="local-comfyui-install-dir"]').fill(tempRoot);
    await page.locator('[data-testid="local-comfyui-install-dir-invalid"]').waitFor({ timeout: 8000 });
    assert.equal(await page.locator('[data-testid="local-comfyui-install-dir-valid"]').count(), 0);
    assert.match(
      await page.locator('[data-testid="local-comfyui-install-dir-hint"]').innerText(),
      /ComfyUI|models|main\.py/,
    );
    await shot('02a-install-dir-invalid.png');

    // 准备一个带 ComfyUI 标志（models/ + main.py + nodes.py）的有效目录：输入后显示绿色勾
    await fs.mkdir(path.join(installDir, 'models'), { recursive: true });
    await fs.writeFile(path.join(installDir, 'main.py'), '# mock ComfyUI main\n');
    await fs.writeFile(path.join(installDir, 'nodes.py'), '# mock ComfyUI nodes\n');
    await page.locator('[data-testid="local-comfyui-install-dir"]').fill(installDir);
    await page.locator('[data-testid="local-comfyui-install-dir-valid"]').waitFor({ timeout: 8000 });
    assert.equal(await page.locator('[data-testid="local-comfyui-install-dir-invalid"]').count(), 0);
    assert.equal(
      await page.locator('[data-testid="local-comfyui-install-dir-valid"]').evaluate(
        (el) => getComputedStyle(el).color,
      ),
      'rgb(82, 196, 26)',
      '目录有效标记应为绿色勾',
    );
    await shot('02b-install-dir-valid.png');

    await page.locator('[data-testid="local-comfyui-test"]').click();
    await waitUntil(
      async () => {
        const text = await page.locator('[data-testid="local-comfyui-test-result"]').innerText().catch(() => '');
        return /连接测试通过/.test(text) && /已连接 ComfyUI/.test(text);
      },
      { timeout: 10000, label: '本地 ComfyUI 测试通过' },
    );
    await page.locator('[data-testid="local-comfyui-enable-from-test"]').click();
    await waitUntil(
      async () => (await page.locator('[data-testid="local-comfyui-enabled"]').getAttribute('aria-checked')) === 'true',
      { label: '启用本地 ComfyUI' },
    );
    await saveSettings();
    const savedLocal = (await apiJson(web.url, '/api/settings')).localComfyui;
    assert.equal(savedLocal.enabled, true);
    assert.equal(path.resolve(savedLocal.installDir), path.resolve(installDir));

    // ===================== 3. 安装检查 → 确认 → 下载安装 → 已完整 =====================
    await openPluginDetail();
    const installPanel = page.locator('[data-testid="plugin-install-panel"]');
    await installPanel.waitFor({ timeout: 15000 });
    assert.equal(
      await page.locator(`[data-testid="plugin-enable-${PLUGIN_ID}"]`).count(),
      0,
      '安装前详情不显示启用开关',
    );
    await page.locator('[data-testid="plugin-install-start-button"]').waitFor({ timeout: 15000 });
    const missingText = await installPanel.innerText();
    assert.match(missingText, /缺少\s*6\s*项|缺少 6|6 项/);
    assert.match(missingText, /Qwen-Image 2\.1/);
    assert.match(missingText, /工作流/);
    await shot('03-plugin-install-missing.png');
    // 安装面板顶部（打开确认框之前）就提示显存不足与量化版本要求
    if (qwenNeedsAck) {
      const qwenNotice = page.locator('[data-testid="plugin-install-hardware-notice"]');
      await qwenNotice.waitFor({ timeout: 6000 });
      const qwenNoticeText = await qwenNotice.innerText();
      assert.match(qwenNoticeText, /显存不足/);
      assert.match(qwenNoticeText, /INT8/);
      assert.match(qwenNoticeText, /最低 ≥12 GB/);
      assert.match(qwenNoticeText, /推荐 ≥16 GB/);
      assert.match(qwenNoticeText, /最低要求 12 GB/);
    }

    await page.locator('[data-testid="plugin-install-start-button"]').click();
    const confirmModal = page.locator('[data-testid="plugin-install-confirm"]');
    await confirmModal.waitFor({ timeout: 8000 });
    const confirmText = await confirmModal.innerText();
    assert.match(confirmText, /Qwen-Image 2\.1/);
    assert.match(confirmText, /确认下载并安装|下载并安装/);
    assert.ok(confirmText.includes(installDir), '确认框应展示安装目录');
    await page.waitForTimeout(350); // 等确认 Modal 展开动画结束再截图
    if (qwenNeedsAck) {
      // 8 GB 机器：显存不足确认框显示警告 + 必选勾选框；未勾选前禁止开始下载
      const qwenWarning = confirmModal.locator('[data-testid="plugin-install-hardware-warning"]');
      await qwenWarning.waitFor({ timeout: 5000 });
      const qwenWarningText = await qwenWarning.innerText();
      assert.match(qwenWarningText, /显存不足/);
      assert.match(qwenWarningText, /当前 8 GB，需要 ≥12 GB/);
      assert.match(qwenWarningText, /仍要下载安装/);
      assert.match(qwenWarningText, /最低要求 12 GB/);
      assert.match(qwenWarningText, /推荐 16 GB/);
      await confirmModal.locator('[data-testid="plugin-install-hardware-ack"]').waitFor({ timeout: 5000 });
      assert.equal(
        await page.locator('[data-testid="plugin-install-confirm-start"]:visible').last().isDisabled(),
        true,
        '显存不足且未勾选确认前，「确认下载并安装」必须禁用',
      );
      await shot('04-plugin-install-confirm.png');
      assert.equal(await ackInstallHardwareWarningIfPresent(), true);
      await shot('04b-plugin-install-confirm-acked.png');
    } else {
      await shot('04-plugin-install-confirm.png');
      if (await ackInstallHardwareWarningIfPresent()) {
        await shot('04b-plugin-install-confirm-acked.png');
      }
    }

    await page.locator('[data-testid="plugin-install-confirm-start"]:visible').last().click();
    // 确认后应显示进度（mock 每个文件延迟 120ms）
    await page.locator('[data-testid="plugin-install-progress"]').waitFor({ timeout: 6000 });
    await page.waitForTimeout(350);
    await shot('05-plugin-install-progress.png');
    await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/plugins');
        return list[0]?.installStatus?.installed === true;
      },
      { timeout: 30000, label: '后端安装完成' },
    );
    await waitUntil(
      async () => {
        const successCount = await page.locator('[data-testid="plugin-install-success"]').count();
        const tag = await page.locator('[data-testid="plugin-install-status-tag"]').innerText().catch(() => '');
        return successCount > 0 || /安装完整/.test(tag);
      },
      { timeout: 15000, label: '安装面板显示安装完整' },
    );
    const installedStatus = (await apiJson(web.url, '/api/plugins'))[0].installStatus;
    assert.equal(installedStatus.installed, true);
    assert.equal(installedStatus.missing.length, 0);
    assert.equal(installedStatus.items.length, 6);

    // 磁盘上的模型与工作流应真实写入（假模型：字节与 hash 均通过安装器校验）
    for (const model of manifest.install.models) {
      const file = path.join(installDir, model.path);
      const st = await fs.stat(file);
      assert.equal(st.size, model.sizeBytes, `模型 ${model.id} 大小应写入`);
      const content = await fs.readFile(file);
      assert.equal(crypto.createHash('sha256').update(content).digest('hex'), model.sha256);
    }
    assert.ok(modelServer.requests.some((r) => r.path.includes('/Comfy-Org/Qwen-Image-2.1/')), '应经本地 mock HF 源下载');
    const installedWorkflow = path.join(installDir, manifest.install.workflow.target);
    assert.ok((await fs.stat(installedWorkflow)).isFile(), '工作流应复制到 ComfyUI 用户工作流目录');
    assert.equal(
      await fs.readFile(installedWorkflow, 'utf-8'),
      await fs.readFile(path.join(pluginDir, manifest.install.workflow.source), 'utf-8'),
    );
    await shot('06-plugin-installed.png');

    // 返回列表：插件应为已就绪；头像是具体插件名与 tag
    await page.locator('[data-testid="plugin-back-to-list"]').click();
    await page.locator('[data-testid="plugin-list-view"]').waitFor({ timeout: 10000 });
    await waitUntil(
      async () => /已就绪/.test(await page.locator(`[data-testid="plugin-status-${PLUGIN_ID}"]`).innerText()),
      { timeout: 10000, label: '安装后插件就绪' },
    );
    // 安装完成后才出现启用开关；未安装的 SD 插件仍显示「安装」按钮
    await page.locator(`[data-testid="plugin-enable-${PLUGIN_ID}"]`).waitFor({ timeout: 5000 });
    assert.equal(await page.locator(`[data-testid="plugin-install-${PLUGIN_ID}"]`).count(), 0);
    assert.equal(await page.locator(`[data-testid="plugin-enable-${SD_PLUGIN_ID}"]`).count(), 0);
    assert.equal(await page.locator(`[data-testid="plugin-install-${SD_PLUGIN_ID}"]`).count(), 1);
    assert.equal(await page.locator(`[data-testid="plugin-enable-${FLUX_PLUGIN_ID}"]`).count(), 0);
    assert.equal(await page.locator(`[data-testid="plugin-install-${FLUX_PLUGIN_ID}"]`).count(), 1);
    assert.match(await page.locator(`[data-testid="plugin-name-${PLUGIN_ID}"]`).innerText(), /物体移除 Qwen-Image/);
    assert.match(await page.locator(`[data-testid="plugin-type-${PLUGIN_ID}"]`).innerText(), /本地 ComfyUI/);
    assert.match(await page.locator(`[data-testid="plugin-capability-${PLUGIN_ID}"]`).innerText(), /去水印/);
    await shot('07-plugins-ready.png');
    await page.locator('[data-testid="settings-cancel"]').click();
    await page.locator('[data-testid="api-settings-modal"]').waitFor({ state: 'hidden', timeout: 10000 });
    await waitToastsGone(page);

    // ===================== 4. 进入画布调整模式：具体插件入口 + 遮罩可选 + 无高级参数 =====================
    await openImageProject();
    // 记录初始封面（由打开图片创建项目时生成），后续验证应用/自动保存后封面自动更新
    const initialProjects = await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        return list.length && list[0].cover_url ? list : null;
      },
      { timeout: 10000, label: '打开图片后项目封面已生成' },
    );
    initialCoverUrl = initialProjects[0].cover_url;
    initialCoverPixel = await coverCenterPixel(initialCoverUrl);
    assert.ok(initialCoverPixel.width > 0 && initialCoverPixel.height > 0, '初始封面应可读取');
    await enterImagePlugin(PLUGIN_ID);
    await page.locator('[data-testid="plugin-adjust-toolbar"]').waitFor({ timeout: 15000 });
    await page.locator('[data-testid="plugin-mask-overlay"]').waitFor({ timeout: 15000 });
    await page.waitForTimeout(600);
    assert.equal(await page.locator('[data-testid="plugin-modal"]').count(), 0, '仍不应使用居中弹窗');
    assert.equal(await page.locator('[data-testid="image-plugin-group-remove_watermark"]').count(), 0);
    const sidebarText = await page.locator('[data-testid="plugin-sidebar"]').innerText();
    assert.match(sidebarText, /物体移除 Qwen-Image/);
    assert.match(sidebarText, /去水印/);
    assert.doesNotMatch(sidebarText, /高级参数|Checkpoint|Steps|CFG|Denoise/, '6 步固定工作流不应显示高级参数');
    const defaultPrompt = await page.locator('[data-testid="plugin-sidebar-prompt"]').inputValue();
    assert.ok(defaultPrompt.length > 20 && /watermark/i.test(defaultPrompt), '应带出插件默认提示词');
    const toolbarText0 = await page.locator('[data-testid="plugin-adjust-toolbar"]').innerText();
    assert.match(toolbarText0, /遮罩可选/);
    assert.equal(toolbarText0.includes('本地 ComfyUI'), false, '底部调整条不显示类型 tag');
    assert.equal(toolbarText0.includes('已涂抹遮罩'), false);
    assert.equal(await page.locator('[data-testid="plugin-adjust-mask-tag"]').count(), 0);
    assert.equal(
      (await page.locator('[data-testid="plugin-adjust-exit"]').innerText()).trim(),
      '',
      '底部退出按钮应为纯图标，不显示「退出调整」文字',
    );
    assert.equal(
      await page.locator('[data-testid="plugin-adjust-exit"]').getAttribute('aria-label'),
      '退出调整',
    );
    assert.equal(
      (await page.locator('[data-testid="plugin-sidebar-exit"]').innerText()).trim(),
      '',
      '右侧栏退出按钮应为纯图标',
    );
    assert.equal(await page.locator('[data-testid="plugin-adjust-run"]').isDisabled(), false, '遮罩可选时无遮罩也可运行');

    // 本地 ComfyUI 单行摘要（状态点/悬停详情/设置按钮）
    const localSummary = page.locator('[data-testid="plugin-sidebar-local-summary"]');
    await localSummary.waitFor();
    assert.equal(
      await page.locator('[data-testid="plugin-sidebar-local-status-dot"]').evaluate((el) => getComputedStyle(el).backgroundColor),
      'rgb(82, 196, 26)',
    );
    await localSummary.hover();
    const localTooltip = page.locator('.ant-tooltip-container').filter({ hasText: '启用状态' }).last();
    await localTooltip.waitFor({ timeout: 5000 });
    const localTipText = await localTooltip.innerText();
    for (const expected of ['启用状态', '已启用', '服务地址', comfyMock.baseUrl, '默认 Checkpoint', '自动选择']) {
      assert.ok(localTipText.includes(expected), `悬停详情应包含「${expected}」`);
    }
    await shot('08-adjust-comfyui.png');

    // ===================== 5. 无遮罩运行：提示词引导（不画轮廓） =====================
    await page.locator('[data-testid="plugin-adjust-run"]').click();
    await page.locator('[data-testid="plugin-result-preview"]').waitFor({ timeout: 60000 });
    assert.equal(comfyMock.state.promptCalls.length, 1);
    assert.equal(comfyMock.state.uploads.length, 1, '无遮罩运行只上传 1 张图片');
    const callNoMask = comfyMock.state.promptCalls[0].workflow;
    assert.equal(callNoMask['7'].inputs.image, comfyMock.state.uploads[0].filename);
    assert.deepEqual(callNoMask['9'].inputs['images.image_1'], ['7', 0]);
    assert.equal(callNoMask['9'].inputs.prompt, defaultPrompt, '无遮罩时提示词不应追加轮廓后缀');
    assert.ok(!callNoMask['9'].inputs.prompt.includes('outlined in red'));
    assert.ok(!callNoMask['9'].inputs.prompt.includes('outside the red outline'));
    assert.equal(callNoMask['9'].inputs.negative_prompt, '');
    assert.equal(typeof callNoMask['11'].inputs.noise_seed, 'number');
    assert.equal(callNoMask['13'].inputs.sigmas, '1.0, 0.961054, 0.918949, 0.769302, 0.545554, 0.222292, 0');
    assert.equal(callNoMask['14'].inputs.latent_image[0], '9');
    assert.equal(callNoMask['14'].inputs.latent_image[1], 2);
    assert.equal(callNoMask['17'].class_type, 'SaveImage');
    assert.equal(Object.keys(callNoMask).length, 17, '应使用精简后的 17 节点 Qwen-Image 2.1 API 工作流');
    for (const classType of [
      'UNETLoader',
      'CLIPLoader',
      'VAELoader',
      'LoraLoaderModelOnly',
      'QwenImage21Cache',
      'TextEncodeQwenImage21',
      'CFGGuider',
      'ManualSigmas',
      'SamplerCustomAdvanced',
      'ImageScale',
    ]) {
      assert.ok(
        Object.values(callNoMask).some((node) => node.class_type === classType),
        `工作流应包含 ${classType}`,
      );
    }
    assert.ok(!Object.values(callNoMask).some((n) => String(n.class_type).includes('Checkpoint')));
    assert.equal(await countRedPixels(comfyMock.state.uploads[0].buffer), 0, '无遮罩上传原图不应有红轮廓');
    await shot('09-adjust-no-mask-result.png');

    await page.locator('[data-testid="plugin-adjust-discard"]').click();
    await page.locator('[data-testid="plugin-result-preview"]').waitFor({ state: 'hidden', timeout: 10000 });
    await page.locator('[data-testid="plugin-mask-overlay"]').waitFor({ timeout: 5000 });

    // ===================== 6. 涂抹遮罩运行：宿主绘制红轮廓 + 提示词后缀 =====================
    const overlay = page.locator('[data-testid="plugin-mask-overlay"]');
    const bb = await overlay.boundingBox();
    assert(bb && bb.width > 100 && bb.height > 100, '遮罩 overlay 应可见且有尺寸');
    await page.mouse.move(bb.x + bb.width * 0.28, bb.y + bb.height * 0.46);
    await page.mouse.down();
    await page.mouse.move(bb.x + bb.width * 0.72, bb.y + bb.height * 0.5, { steps: 12 });
    await page.mouse.move(bb.x + bb.width * 0.72, bb.y + bb.height * 0.56, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(350);
    const maskTag = page.locator('[data-testid="plugin-adjust-mask-tag"]');
    await maskTag.waitFor({ timeout: 5000 });
    assert.equal((await maskTag.innerText()).trim(), '已涂抹遮罩');
    const toolbarTextMasked = await page.locator('[data-testid="plugin-adjust-toolbar"]').innerText();
    assert.ok(
      toolbarTextMasked.indexOf('遮罩可选') < toolbarTextMasked.indexOf('已涂抹遮罩'),
      '「已涂抹遮罩」应显示在「遮罩可选」之后',
    );
    assert.equal(
      await page.locator('[data-testid="plugin-sidebar"]').getByText('已涂抹遮罩', { exact: true }).count(),
      0,
      '「已涂抹遮罩」tag 已移到调整条，不在右侧栏重复显示',
    );
    await shot('10-adjust-masked.png');

    await page.locator('[data-testid="plugin-adjust-run"]').click();
    await page.locator('[data-testid="plugin-result-preview"]').waitFor({ timeout: 60000 });
    assert.equal(comfyMock.state.promptCalls.length, 2);
    assert.equal(comfyMock.state.uploads.length, 2, '带遮罩运行仍只上传 1 张（轮廓已画在图上），不单独上传 mask');
    const callMask = comfyMock.state.promptCalls[1].workflow;
    const maskPrompt = callMask['9'].inputs.prompt;
    const suffix = manifest.maskOutline.promptSuffix;
    const preservePrompt = manifest.maskOutline.preservePrompt;
    assert.ok(maskPrompt.startsWith(defaultPrompt), '遮罩运行应保留默认提示词');
    assert.ok(maskPrompt.endsWith(suffix), '遮罩运行应追加官方轮廓提示后缀');
    assert.equal(maskPrompt.split(suffix).length - 1, 1, '后缀只应出现一次');
    assert.ok(maskPrompt.includes(preservePrompt), '遮罩运行应追加保留红框外内容的约束');
    assert.ok(
      maskPrompt.indexOf(preservePrompt) < maskPrompt.indexOf(suffix),
      '保留约束应在官方轮廓后缀之前',
    );
    assert.equal(callMask['7'].inputs.image, comfyMock.state.uploads[1].filename);
    assert.ok(!comfyMock.state.uploads[1].filename.includes('mask'), '不应上传 mask 文件');
    const redCount = await countRedPixels(comfyMock.state.uploads[1].buffer);
    assert.ok(redCount > 50, `遮罩轮廓应绘制在图片上（红色像素 ${redCount}）`);
    await shot('11-adjust-mask-result.png');

    assert.equal(await page.locator('[data-testid="plugin-adjust-apply"]').isDisabled(), false);
    await page.locator('[data-testid="plugin-adjust-apply"]').click();
    await page.locator('[data-testid="plugin-sidebar"]').waitFor({ state: 'hidden', timeout: 10000 });
    await page.getByText('已应用处理结果').waitFor({ timeout: 8000 });
    await shot('12-editor-applied.png');

    // ===================== 6b. Web 导出：浏览器下载 + 明确提示下载文件名与位置 =====================
    await page.locator('[aria-label="导出图片"]').click();
    const exportModal = page.locator('.ant-modal').filter({ hasText: '导出图片' });
    await exportModal.waitFor({ timeout: 5000 });
    assert.match(
      await page.locator('[data-testid="export-save-mode-hint"]').innerText(),
      /Web 模式.*浏览器下载/,
    );
    await page.waitForTimeout(250);
    const downloadPromise = page.waitForEvent('download', { timeout: 20000 });
    await page.getByRole('button', { name: /^导\s*出$/ }).last().click();
    const download = await downloadPromise;
    const exportName = download.suggestedFilename();
    assert.match(exportName, /\.png$/);
    const exportedPath = path.join(tempRoot, 'web-export.png');
    await download.saveAs(exportedPath);
    assert.ok((await fs.stat(exportedPath)).size > 1000, '浏览器下载文件应实际写入且有内容');
    await page.getByText('已开始浏览器下载').waitFor({ timeout: 8000 });
    const exportNoticeText = await page.locator('.ant-notification-notice').last().innerText();
    assert.ok(exportNoticeText.includes(exportName), '导出提示应包含下载文件名');
    assert.match(exportNoticeText, /下载栏|「下载」文件夹/);
    await page.waitForTimeout(250);
    await shot('12a-export-download-notice.png');
    const closeNotice = page.locator('.ant-notification-notice-close').last();
    if (await closeNotice.count()) await closeNotice.click();
    await exportModal.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});

    // 自动保存并校验写回的像素为 mock ComfyUI 输出色、尺寸保持原图（原始图片/文件菜单按钮已隐藏）
    await waitUntil(
      async () => (await page.locator('header.yiman-image-editor-toolbar .ant-dropdown-trigger').count()) === 0,
      { timeout: 3000, label: '原始图片文件菜单按钮保持隐藏' },
    );
    const saved = await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        if (!list.length) return null;
        const doc = await apiJson(web.url, `/api/image-projects/${list[0].id}/doc`);
        if (!doc.ok) return null;
        const img = doc.objects.find((o) => o.type === 'image');
        if (!img || typeof img.src !== 'string' || !img.src.startsWith('data:')) return null;
        const pixel = await centerPixelOfDataUrl(img.src);
        return { list, doc, pixel };
      },
      { timeout: 15000, label: '保存后的结果图' },
    );
    nearColor(saved.pixel, { r: 204, g: 119, b: 51 });
    assert.deepEqual({ w: saved.pixel.width, h: saved.pixel.height }, { w: SAMPLE_W, h: SAMPLE_H });
    // 项目封面应随保存/自动保存更新为最新画布缩略图（最长边 640；中心为 mock 输出橙色）
    const coverAfterQwen = await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        if (!list.length || !list[0].cover_url || list[0].cover_url === initialCoverUrl) return null;
        const cover = await coverCenterPixel(list[0].cover_url);
        return { url: list[0].cover_url, ...cover };
      },
      { timeout: 12000, label: 'Qwen 应用后项目封面自动更新' },
    );
    assert.equal(coverAfterQwen.width, 640, '封面缩略图最长边 640');
    assert.equal(coverAfterQwen.height, 480, '800×600 画布封面应为 640×480');
    nearColor(
      { r: coverAfterQwen.pixel[0], g: coverAfterQwen.pixel[1], b: coverAfterQwen.pixel[2] },
      { r: 204, g: 119, b: 51 },
      8,
    );
    assert.notEqual(coverAfterQwen.url, initialCoverUrl, '封面 URL 应带新版本，避免列表缓存旧图');
    assert.notDeepEqual(coverAfterQwen.pixel, initialCoverPixel.pixel, '封面内容应从原图变为处理后的画布');

    // 刷新后项目仍在；首页入口仍是具体插件
    await page.goto(web.url, { waitUntil: 'networkidle' });
    await page.getByText('sample-watermark', { exact: true }).first().waitFor({ timeout: 10000 });
    await page.locator('[data-testid="project-open-image-button"]').waitFor({ timeout: 10000 });
    assert.equal(await page.locator('[data-testid="project-plugin-button"]').count(), 0);
    await shot('13-home-with-project.png');

    // ===================== 7. 右侧栏插件入口：具体插件按钮（非「去水印」分组下拉） =====================
    // 打开已有项目进入编辑器；选择图片图层后，右侧栏应显示 物体移除 Qwen-Image 的单独入口。
    await page.locator('[data-testid="project-card-open"]').first().click();
    await page.waitForURL(/#\/image-editor/, { timeout: 30000 });
    await page.locator('.yiman-image-editor-layer-item').first().waitFor({ timeout: 10000 });
    await page.locator('.yiman-image-editor-layer-item').first().click();
    const inspectorEntry = page.locator(`[data-testid="image-plugin-${PLUGIN_ID}"]`);
    await inspectorEntry.waitFor({ timeout: 10000 });
    // 侧边栏插件列表不使用鼠标悬停 popover / Tooltip
    await page.mouse.move(720, 930);
    await page.waitForTimeout(300);
    await inspectorEntry.hover();
    await page.waitForTimeout(600);
    assert.equal(
      await page.locator('.ant-tooltip-container').count(),
      0,
      '侧边栏插件卡片悬停不应显示 popover/Tooltip',
    );
    const cardBgColor = await inspectorEntry.evaluate((el) => getComputedStyle(el).backgroundColor);
    const cardTagBgColor = await inspectorEntry
      .locator('.ant-tag')
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    const channelOf = (color) => {
      const nums = (color.match(/[\d.]+/g) || []).map(Number);
      return nums.slice(0, 3);
    };
    assert.ok(
      Math.max(...channelOf(cardBgColor).map((v, i) => Math.abs(v - channelOf(cardTagBgColor)[i]))) >= 12,
      `插件卡片背景 ${cardBgColor} 应与 tag 背景 ${cardTagBgColor} 有明显区分`,
    );
    assert.equal(await page.locator('[data-testid="image-plugin-group-remove_watermark"]').count(), 0);
    const sdInspectorEntry = page.locator(`[data-testid="image-plugin-${SD_PLUGIN_ID}"]`);
    await sdInspectorEntry.waitFor({ timeout: 10000 });
    const sdEntryText = await sdInspectorEntry.innerText();
    assert.match(sdEntryText, /局部重绘 SD 1\.5/);
    assert.match(sdEntryText, /去水印/);
    assert.match(sdEntryText, /轻量/);
    const fluxInspectorEntry = page.locator(`[data-testid="image-plugin-${FLUX_PLUGIN_ID}"]`);
    await fluxInspectorEntry.waitFor({ timeout: 10000 });
    const fluxEntryText = await fluxInspectorEntry.innerText();
    assert.match(fluxEntryText, /局部重绘 FLUX\.1/);
    assert.match(fluxEntryText, /去水印/);
    assert.match(fluxEntryText, /局部重绘/);
    assert.match(fluxEntryText, /擦除/);
    const entryText = await inspectorEntry.innerText();
    assert.match(entryText, /物体移除 Qwen-Image/);
    assert.match(entryText, /去水印/);
    assert.match(entryText, /本地 ComfyUI/);
    const inspector = page.locator('.yiman-image-editor-inspector');
    assert.equal(
      await inspector.locator('.ant-typography-secondary').filter({ hasText: /^插件$/ }).count(),
      1,
      '右侧栏标题应改为「插件」',
    );
    assert.equal((await inspector.innerText()).includes('AI 插件'), false, '不再显示「AI 插件」');
    const inspectorButtonTexts = (await inspector.locator('button').allInnerTexts()).map((t) =>
      t.replace(/\s/g, ''),
    );
    assert.equal(inspectorButtonTexts.includes('抠图'), false, '「抠图」按钮暂时隐藏');
    assert.equal(inspectorButtonTexts.includes('转矢量'), false, '「转矢量」按钮暂时隐藏');
    await shot('14-inspector-plugin-entry.png');

    // ===================== 8. 模型缺失时：不显示长错误；侧栏「安装检查」入口 + 运行禁用 =====================
    const deletedModel = manifest.install.models[0];
    await fs.rm(path.join(installDir, deletedModel.path));
    const staleApi = (await apiJson(web.url, '/api/plugins'))[0].installStatus;
    assert.equal(staleApi.installed, false, '删除一个模型后安装检查应为未安装');
    assert.equal(staleApi.missing.length, 1);

    await inspectorEntry.click();
    await page.locator('[data-testid="plugin-sidebar"]').waitFor({ timeout: 15000 });
    await page.locator('[data-testid="plugin-sidebar-install-gate"]').waitFor({ timeout: 15000 });
    assert.equal(await page.locator('[data-testid="plugin-sidebar-error"]').count(), 0, '缺模型时不显示长错误 Alert');
    assert.equal(await page.locator('[data-testid="plugin-adjust-error"]').count(), 0, '缺模型时不显示 toolbar 长错误');
    assert.equal(await page.locator('[data-testid="plugin-adjust-run"]').isDisabled(), true, '缺模型时开始处理必须禁用');
    const gateText = await page.locator('[data-testid="plugin-sidebar-install-gate"]').innerText();
    assert.match(gateText, /插件尚未安装完整/);
    assert.match(gateText, /缺少 1 项/);
    assert.match(gateText, /安装检查/);
    await page.locator('[data-testid="plugin-adjust-install-check"]').waitFor({ timeout: 5000 });
    await shot('15-adjust-install-gate.png');

    // 点击调整条上的「安装检查」→ 直接在 adjust 模式内显示安装面板，并可完成确认/下载
    await page.locator('[data-testid="plugin-adjust-install-check"]').click();
    const installDialog = page.locator('[data-testid="plugin-install-dialog"]');
    await installDialog.waitFor({ timeout: 10000 });
    await page.locator('[data-testid="plugin-install-start-button"]').waitFor({ timeout: 15000 });
    await assertInstallStartButtonInFooter(installDialog);
    assert.match(await installDialog.innerText(), /缺少 1 项|Qwen-Image 2\.1 扩散模型/);
    await page.waitForTimeout(350); // 等弹窗展开动画结束再截图
    await shot('16-adjust-install-dialog.png');
    await page.locator('[data-testid="plugin-install-start-button"]').click();
    await page.locator('[data-testid="plugin-install-confirm"]').waitFor({ timeout: 8000 });
    const qwenReinstallAck = await ackInstallHardwareWarningIfPresent();
    if (qwenNeedsAck) {
      assert.equal(qwenReinstallAck, true, 'Qwen 画布内重装确认框应要求勾选显存不足确认');
    }
    await page.locator('[data-testid="plugin-install-confirm-start"]:visible').last().click();
    await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/plugins');
        return list[0]?.installStatus?.installed === true;
      },
      { timeout: 30000, label: '画布内安装完成' },
    );
    await page.locator('[data-testid="plugin-install-success"]').waitFor({ timeout: 15000 });
    await shot('17-adjust-install-done.png');
    await page.locator('[data-testid="plugin-install-dialog-close"]').click();
    await installDialog.waitFor({ state: 'hidden', timeout: 10000 });
    await waitUntil(
      async () => (await page.locator('[data-testid="plugin-sidebar-install-gate"]').count()) === 0,
      { timeout: 10000, label: '安装完成后侧栏安装入口消失' },
    );
    await waitUntil(async () => !(await page.locator('[data-testid="plugin-adjust-run"]').isDisabled()), {
      timeout: 10000,
      label: '安装完成后开始处理恢复可用',
    });
    assert.equal(await page.locator('[data-testid="plugin-adjust-install-check"]').count(), 0);
    assert.equal(await page.locator('[data-testid="plugin-adjust-install-status"]').count(), 0);
    assert.equal(await page.locator('[data-testid="plugin-adjust-error"]').count(), 0);
    await shot('18-adjust-ready-after-install.png');

    // ===================== 9. 第二个插件：局部重绘 SD 1.5（SD 1.5 Inpainting，去水印 + 轻量） =====================
    await page.locator('[data-testid="plugin-adjust-exit"]').click();
    await page.locator('[data-testid="plugin-sidebar"]').waitFor({ state: 'hidden', timeout: 10000 });
    await page.locator('[aria-label="返回项目列表"]').click();
    await page.locator('[data-testid="project-open-image-button"]').waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);

    await openImageProject();
    await enterImagePlugin(SD_PLUGIN_ID);
    await page.locator('[data-testid="plugin-adjust-toolbar"]').waitFor({ timeout: 15000 });
    await page.locator('[data-testid="plugin-mask-overlay"]').waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);

    const sdSidebarBefore = await page.locator('[data-testid="plugin-sidebar"]').innerText();
    assert.match(sdSidebarBefore, /局部重绘 SD 1\.5/);
    assert.match(sdSidebarBefore, /轻量/);
    assert.match(sdSidebarBefore, /去水印/);
    await page.locator('[data-testid="plugin-sidebar-install-gate"]').waitFor({ timeout: 15000 });
    assert.equal(await page.locator('[data-testid="plugin-adjust-run"]').isDisabled(), true);

    // 画布内安装检查：SD 插件缺 1 个 Checkpoint + 1 个工作流
    await page.locator('[data-testid="plugin-adjust-install-check"]').click();
    const sdInstallDialog = page.locator('[data-testid="plugin-install-dialog"]');
    await sdInstallDialog.waitFor({ timeout: 10000 });
    await page.locator('[data-testid="plugin-install-start-button"]').waitFor({ timeout: 15000 });
    const sdInstallDialogText = await sdInstallDialog.innerText();
    assert.match(sdInstallDialogText, /局部重绘 SD 1\.5/);
    assert.match(sdInstallDialogText, /sd-v1-5-inpainting\.ckpt/);
    assert.match(sdInstallDialogText, /缺少\s*2\s*项/);
    await page.locator('[data-testid="plugin-install-start-button"]').click();
    await page.locator('[data-testid="plugin-install-confirm"]').waitFor({ timeout: 8000 });
    // SD 1.5（最低 4 GB / 推荐 6 GB）在 8 GB 机器上匹配：不应出现显存不足勾选框
    const sdAckPresent = await ackInstallHardwareWarningIfPresent();
    if (hardware0.available && typeof hardware0.vramGb === 'number' && hardware0.vramGb + 0.05 >= 6) {
      assert.equal(sdAckPresent, false, 'SD 1.5 在 6 GB 及以上显存匹配，不应要求显存确认');
    }
    await page.locator('[data-testid="plugin-install-confirm-start"]:visible').last().click();
    await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/plugins');
        return list.find((p) => p.id === SD_PLUGIN_ID)?.installStatus?.installed === true;
      },
      { timeout: 30000, label: 'SD 插件安装完成' },
    );
    await page.locator('[data-testid="plugin-install-success"]').waitFor({ timeout: 15000 });
    await page.locator('[data-testid="plugin-install-dialog-close"]').click();
    await sdInstallDialog.waitFor({ state: 'hidden', timeout: 10000 });
    await waitUntil(
      async () => (await page.locator('[data-testid="plugin-sidebar-install-gate"]').count()) === 0,
      { timeout: 10000, label: 'SD 安装完成后安装入口消失' },
    );
    const sdInstalled = (await apiJson(web.url, '/api/plugins')).find((p) => p.id === SD_PLUGIN_ID);
    assert.equal(sdInstalled.installStatus.installed, true);
    assert.equal(sdInstalled.installStatus.items.length, 2);
    assert.equal(sdInstalled.installStatus.missing.length, 0);
    assert.ok((await fs.stat(path.join(installDir, sdManifest.install.models[0].path))).isFile());
    assert.ok(
      (await fs.stat(path.join(installDir, sdManifest.install.workflow.target))).isFile(),
      'SD 工作流应复制到用户工作流目录',
    );

    // SD 高级参数可见（无 Checkpoint 覆盖）；必须涂抹遮罩才能运行
    await page.locator('[data-testid="plugin-sidebar-negative-prompt"]').waitFor({ timeout: 8000 });
    assert.equal(await page.locator('[data-testid="plugin-sidebar-checkpoint"]').count(), 0);
    assert.equal(await page.locator('[data-testid="plugin-sidebar-steps"]').inputValue(), '20');
    assert.equal(Number(await page.locator('[data-testid="plugin-sidebar-cfg"]').inputValue()), 7.5);
    assert.equal(Number(await page.locator('[data-testid="plugin-sidebar-denoise"]').inputValue()), 1);
    const sdDefaultPrompt = await page.locator('[data-testid="plugin-sidebar-prompt"]').inputValue();
    const sdDefaultNegative = await page
      .locator('[data-testid="plugin-sidebar-negative-prompt"]')
      .inputValue();
    assert.match(sdDefaultPrompt, /Remove the watermark/);
    assert.match(sdDefaultNegative, /watermark/);
    assert.equal(await page.locator('[data-testid="plugin-adjust-run"]').isDisabled(), true, 'SD 插件必须遮罩');
    const sdToolbarBefore = await page.locator('[data-testid="plugin-adjust-toolbar"]').innerText();
    assert.match(sdToolbarBefore, /需涂抹遮罩/);
    assert.equal(sdToolbarBefore.includes('本地 ComfyUI'), false);
    assert.equal(sdToolbarBefore.includes('已涂抹遮罩'), false);
    assert.equal(await page.locator('[data-testid="plugin-adjust-mask-tag"]').count(), 0);

    const sdOverlay = page.locator('[data-testid="plugin-mask-overlay"]');
    const sdBox = await sdOverlay.boundingBox();
    assert(sdBox && sdBox.width > 100 && sdBox.height > 100);
    await page.mouse.move(sdBox.x + sdBox.width * 0.3, sdBox.y + sdBox.height * 0.46);
    await page.mouse.down();
    await page.mouse.move(sdBox.x + sdBox.width * 0.7, sdBox.y + sdBox.height * 0.52, { steps: 12 });
    await page.mouse.up();
    await page.waitForTimeout(350);
    await page.locator('[data-testid="plugin-adjust-mask-tag"]').waitFor({ timeout: 5000 });
    const sdToolbarMasked = await page.locator('[data-testid="plugin-adjust-toolbar"]').innerText();
    assert.ok(
      sdToolbarMasked.indexOf('需涂抹遮罩') < sdToolbarMasked.indexOf('已涂抹遮罩'),
      '「已涂抹遮罩」应显示在遮罩状态 tag 后面',
    );
    assert.equal(
      await page.locator('[data-testid="plugin-sidebar"]').getByText('已涂抹遮罩', { exact: true }).count(),
      0,
    );
    assert.equal(await page.locator('[data-testid="plugin-adjust-run"]').isDisabled(), false);
    await shot('19-sd-adjust-masked.png');

    const promptCallsBeforeSd = comfyMock.state.promptCalls.length;
    const uploadsBeforeSd = comfyMock.state.uploads.length;
    const checkpointCallsBeforeSd = comfyMock.state.checkpointCalls.length;
    await page.locator('[data-testid="plugin-adjust-run"]').click();
    await page.locator('[data-testid="plugin-result-preview"]').waitFor({ timeout: 60000 });
    assert.equal(comfyMock.state.promptCalls.length, promptCallsBeforeSd + 1);
    assert.equal(comfyMock.state.uploads.length, uploadsBeforeSd + 2, 'SD Inpainting 上传原图 + 遮罩');
    const sdCall = comfyMock.state.promptCalls[promptCallsBeforeSd].workflow;
    const sdImageUpload = comfyMock.state.uploads[uploadsBeforeSd];
    const sdMaskUpload = comfyMock.state.uploads[uploadsBeforeSd + 1];
    assert.equal(Object.keys(sdCall).length, 9, 'SD 1.5 Inpainting 应为 9 节点工作流');
    assert.equal(sdCall['1'].class_type, 'CheckpointLoaderSimple');
    assert.equal(sdCall['1'].inputs.ckpt_name, 'sd-v1-5-inpainting.ckpt');
    assert.equal(sdCall['2'].inputs.image, sdImageUpload.filename);
    assert.equal(sdCall['3'].class_type, 'LoadImageMask');
    assert.equal(sdCall['3'].inputs.channel, 'red');
    assert.equal(sdCall['3'].inputs.image, sdMaskUpload.filename);
    assert.match(sdMaskUpload.filename, /-mask\.png$/);
    assert.equal(sdCall['4'].class_type, 'VAEEncodeForInpaint');
    assert.equal(sdCall['4'].inputs.grow_mask_by, 6);
    assert.deepEqual(sdCall['4'].inputs.pixels, ['2', 0]);
    assert.equal(sdCall['5'].inputs.text, sdDefaultPrompt);
    assert.equal(sdCall['5'].inputs.clip[0], '1');
    assert.equal(sdCall['6'].inputs.text, sdDefaultNegative);
    assert.equal(sdCall['7'].class_type, 'KSampler');
    assert.equal(sdCall['7'].inputs.steps, 20);
    assert.equal(sdCall['7'].inputs.cfg, 7.5);
    assert.equal(sdCall['7'].inputs.denoise, 1);
    assert.equal(typeof sdCall['7'].inputs.seed, 'number');
    assert.equal(sdCall['7'].inputs.sampler_name, 'dpmpp_2m');
    assert.equal(sdCall['7'].inputs.scheduler, 'karras');
    assert.equal(sdCall['8'].class_type, 'VAEDecode');
    assert.equal(sdCall['9'].class_type, 'SaveImage');
    assert.equal(Object.values(sdCall).some((n) => n.class_type === 'TextEncodeQwenImage21'), false);
    assert.equal(
      comfyMock.state.checkpointCalls.length,
      checkpointCallsBeforeSd,
      'Checkpoint 写死的 SD 工作流不应新增 /object_info 自动解析',
    );
    await shot('20-sd-result.png');

    await page.locator('[data-testid="plugin-adjust-apply"]').click();
    await page.locator('[data-testid="plugin-sidebar"]').waitFor({ state: 'hidden', timeout: 10000 });
    await page.getByText('已应用处理结果').waitFor({ timeout: 8000 });
    await page.waitForTimeout(400);
    assert.match(
      await page.locator(`[data-testid="image-plugin-${SD_PLUGIN_ID}"]`).innerText(),
      /轻量/,
    );
    await shot('21-editor-sd-applied.png');

    // ===================== 10. 缩小画布：按钮顺序 / 20–90% 步进 5% / 宽高联动 / 等比 / 缩放全部图层 / 撤销重做 =====================
    // 插入一个文字图层，验证缩小画布会同步缩放图片、文字（位置/尺寸/字号）。
    await page.locator('[aria-label="插入文本框"]').click();
    await page.waitForTimeout(350);
    await page.locator('.yiman-image-editor-layer-item').filter({ hasText: '图片 1' }).click();
    const shrinkButton = page.locator('[data-testid="image-shrink-canvas-button"]');
    await shrinkButton.waitFor({ timeout: 8000 });
    const shrinkButtonOrder = await shrinkButton.evaluate((el) => {
      const space = el.closest('.ant-space');
      return space
        ? Array.from(space.querySelectorAll('button')).map((b) =>
            (b.textContent || '').replace(/\s/g, ''),
          )
        : [];
    });
    const shrinkIdx = shrinkButtonOrder.indexOf('缩小');
    const fitIdx = shrinkButtonOrder.indexOf('适合画布');
    assert.ok(shrinkIdx >= 0, '图片侧栏应出现「缩小」按钮');
    assert.equal(fitIdx, shrinkIdx + 1, '「缩小」应紧挨在「适合画布」之前');
    const zoomSelect = page.locator('.yiman-image-editor-toolbar [aria-label^="画布缩放"]');
    const zoomLabelBeforeShrink = await zoomSelect.getAttribute('aria-label');
    assert.match(zoomLabelBeforeShrink || '', /^画布缩放 \d+%$/);

    // 等自动保存落盘，拿到当前文档（画布尺寸 + 图片/文字图层的原始几何）作为缩放基准
    const shrinkBaseline = await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        if (!list.length) return null;
        const doc = await apiJson(web.url, `/api/image-projects/${list[0].id}/doc`);
        const textObj = doc.objects.find((o) => o.type === 'text');
        const imageObj = doc.objects.find((o) => o.type === 'image');
        return doc.ok && textObj && imageObj ? { doc, textObj, imageObj } : null;
      },
      { timeout: 15000, label: '缩画面前的图片+文字文档' },
    );
    const sourceW = shrinkBaseline.doc.docWidth;
    const sourceH = shrinkBaseline.doc.docHeight;
    const round2 = (n) => Math.round(n * 100) / 100;

    await shrinkButton.click();
    const shrinkModal = page.locator('[data-testid="canvas-shrink-modal"]');
    await shrinkModal.waitFor({ timeout: 5000 });
    await page.waitForTimeout(400); // 等弹窗缩放动画完成，截图/坐标稳定
    // 弹窗保持精简：不显示「当前画布」「缩小后预览」「联动说明」三段文案
    assert.equal(await page.locator('[data-testid="canvas-shrink-current-size"]').count(), 0);
    assert.equal(await page.locator('[data-testid="canvas-shrink-preview"]').count(), 0);
    const shrinkModalText = await shrinkModal.innerText();
    assert.equal(shrinkModalText.includes('当前画布'), false, '不显示「当前画布」说明');
    assert.equal(shrinkModalText.includes('缩小后：'), false, '不显示「缩小后」预览');
    assert.equal(shrinkModalText.includes('三者联动'), false, '不显示底部联动说明');
    assert.equal(shrinkModalText.includes('缩小比例（'), false, '不显示比例说明标签');
    const shrinkPercentInput = page.locator('[data-testid="canvas-shrink-percent-input"]');
    const shrinkWidthInput = page.locator('[data-testid="canvas-shrink-width-input"]');
    const shrinkHeightInput = page.locator('[data-testid="canvas-shrink-height-input"]');
    const shrinkSlider = page.locator(
      '[data-testid="canvas-shrink-percent-slider"] [role="slider"]',
    );
    assert.equal(await shrinkPercentInput.inputValue(), '50', '默认比例 50%');
    assert.equal(
      await shrinkWidthInput.inputValue(),
      String(Math.round(sourceW / 2)),
      '默认宽度为当前画布 50%',
    );
    assert.equal(
      await shrinkHeightInput.inputValue(),
      String(Math.round(sourceH / 2)),
      '默认高度为当前画布 50%',
    );
    assert.equal(
      await shrinkModal.locator('input[type="checkbox"]').isChecked(),
      true,
      '是否等比默认勾选',
    );

    // 指定 30%：下面宽高联动更新，滑块同步到 30
    await shrinkPercentInput.fill('30');
    await shrinkPercentInput.press('Enter');
    await page.waitForTimeout(300);
    const targetW = Math.round(sourceW * 0.3);
    const targetH = Math.round(sourceH * 0.3);
    assert.equal(await shrinkWidthInput.inputValue(), String(targetW));
    assert.equal(await shrinkHeightInput.inputValue(), String(targetH));
    assert.equal(await shrinkSlider.getAttribute('aria-valuenow'), '30');
    await page.waitForTimeout(200);
    await shot('22-shrink-modal.png');

    // 滑块 → Input：方向键 +5% 到 35%，宽高与比例输入同步
    await shrinkSlider.focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(300);
    assert.equal(await shrinkPercentInput.inputValue(), '35');
    assert.equal(await shrinkWidthInput.inputValue(), String(Math.round(sourceW * 0.35)));
    assert.equal(await shrinkHeightInput.inputValue(), String(Math.round(sourceH * 0.35)));

    // 关闭等比：只改宽度、不联动高度；比例按宽度换算
    await page.getByText('锁定宽高比（等比）', { exact: true }).click();
    await page.waitForTimeout(250);
    const unlockedW = Math.round(sourceW * 0.45);
    await shrinkWidthInput.fill(String(unlockedW));
    await shrinkWidthInput.press('Enter');
    await page.waitForTimeout(300);
    const unlockedH = Math.round(sourceH * 0.35);
    assert.equal(await shrinkWidthInput.inputValue(), String(unlockedW));
    assert.equal(await shrinkHeightInput.inputValue(), String(unlockedH), '非等比重置宽度不应改高度');
    assert.equal(await shrinkPercentInput.inputValue(), '45');
    await page.waitForTimeout(200);
    await shot('23-shrink-modal-unlocked.png');

    // 重新锁定等比：高度按宽度比例联动
    await page.getByText('锁定宽高比（等比）', { exact: true }).click();
    await page.waitForTimeout(300);
    const relockedH = Math.round((unlockedW * sourceH) / sourceW);
    assert.equal(await shrinkWidthInput.inputValue(), String(unlockedW));
    assert.equal(await shrinkHeightInput.inputValue(), String(relockedH));
    assert.equal(await shrinkPercentInput.inputValue(), '45');

    // 再指定 30% 作为最终值并应用
    await shrinkPercentInput.fill('30');
    await shrinkPercentInput.press('Enter');
    await page.waitForTimeout(350);
    await page.locator('[data-testid="canvas-shrink-apply"]').click();
    await shrinkModal.waitFor({ state: 'hidden', timeout: 5000 });
    await page.getByText(`画布已缩小为 ${targetW} × ${targetH}`).waitFor({ timeout: 8000 });
    assert.equal(
      await zoomSelect.getAttribute('aria-label'),
      zoomLabelBeforeShrink,
      '缩小后应保留原视口缩放比例（切到固定比例），画布应在屏幕上真实变小，而不是被“适合画布”自动放大铺满',
    );
    await page.waitForTimeout(300);
    await shot('24-shrink-applied.png');

    // 等自动保存并校验：文档尺寸与图片/文字位置、尺寸、字号全部按 30% 缩放
    const shrunkDoc = await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        if (!list.length) return null;
        const doc = await apiJson(web.url, `/api/image-projects/${list[0].id}/doc`);
        return doc.ok && doc.docWidth === targetW && doc.docHeight === targetH ? doc : null;
      },
      { timeout: 15000, label: '缩小后的文档已保存' },
    );
    assert.equal(shrunkDoc.docWidth, targetW);
    assert.equal(shrunkDoc.docHeight, targetH);
    const shrunkImage = shrunkDoc.objects.find((o) => o.type === 'image');
    const shrunkText = shrunkDoc.objects.find((o) => o.type === 'text');
    const sx = targetW / sourceW;
    const sy = targetH / sourceH;
    for (const key of ['x', 'y', 'width', 'height']) {
      assert.ok(
        Math.abs(shrunkImage[key] - round2(shrinkBaseline.imageObj[key] * (key === 'x' || key === 'width' ? sx : sy))) <= 0.01,
        `图片 ${key} 应按比例缩放`,
      );
    }
    for (const [key, factor] of [
      ['x', sx],
      ['y', sy],
      ['width', sx],
      ['height', sy],
      ['fontSize', Math.min(sx, sy)],
    ]) {
      assert.ok(
        Math.abs(shrunkText[key] - round2(shrinkBaseline.textObj[key] * factor)) <= 0.01,
        `文字 ${key} 应按比例缩放`,
      );
    }
    assert.ok(shrunkText.fontSize < shrinkBaseline.textObj.fontSize, '文字字号应随画布缩小');

    // 撤销 → 自动保存后恢复原画布与原图层几何；重做 → 回到缩小后的尺寸
    await page.locator('[aria-label="撤销"]').click();
    await page.waitForTimeout(450);
    const undoneDoc = await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        if (!list.length) return null;
        const doc = await apiJson(web.url, `/api/image-projects/${list[0].id}/doc`);
        return doc.ok && doc.docWidth === sourceW && doc.docHeight === sourceH ? doc : null;
      },
      { timeout: 15000, label: '撤销后恢复原画布' },
    );
    const undoneText = undoneDoc.objects.find((o) => o.type === 'text');
    assert.equal(undoneText.fontSize, shrinkBaseline.textObj.fontSize);
    await page.locator('[aria-label="重做"]').click();
    await page.waitForTimeout(450);
    await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        if (!list.length) return null;
        const doc = await apiJson(web.url, `/api/image-projects/${list[0].id}/doc`);
        return doc.ok && doc.docWidth === targetW && doc.docHeight === targetH;
      },
      { timeout: 15000, label: '重做后恢复缩小画布' },
    );
    await page.waitForTimeout(300);
    await shot('25-shrink-saved.png');

    // ===================== 11. 自动保存：立即返回不丢 / 重新进入可恢复 / 周期自动保存 =====================
    const autoSaveStatus = page.locator('[data-testid="editor-autosave-status"]');
    await autoSaveStatus.waitFor({ timeout: 5000 });
    assert.equal(
      await autoSaveStatus.evaluate((el) => getComputedStyle(el).color),
      'rgba(255, 255, 255, 0.48)',
      '自动保存状态应为之前的灰色（不再使用绿色）',
    );
    assert.equal(
      await autoSaveStatus.evaluate((el) => !!el.closest('.yiman-image-editor-mode-switch')),
      true,
      '自动保存状态应位于顶栏中部（模式切换/居中按钮旁）',
    );
    // 插入第 2 个文字后立刻返回（不点「保存项目」、不等 900ms 防抖）：退出前应 flush。
    await page.locator('[aria-label="插入文本框"]').click();
    await page.waitForTimeout(120);
    assert.match(await autoSaveStatus.innerText(), /自动保存|保存中|已保存/);
    await page.locator('[aria-label="返回项目列表"]').click();
    await page.locator('[data-testid="project-open-image-button"]').waitFor({ timeout: 15000 });
    await page.waitForTimeout(300);
    const afterExitDoc = await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        if (!list.length) return null;
        const doc = await apiJson(web.url, `/api/image-projects/${list[0].id}/doc`);
        const texts = doc.ok && Array.isArray(doc.objects) ? doc.objects.filter((o) => o.type === 'text') : [];
        return texts.length === 2 && doc.docWidth === targetW && doc.docHeight === targetH ? doc : null;
      },
      { timeout: 15000, label: '立即返回项目列表时自动 flush 保存' },
    );
    assert.equal(afterExitDoc.docWidth, targetW);
    assert.equal(afterExitDoc.docHeight, targetH);

    // 重新进入同一个项目：2 个文字图层都在（之前“退出去再进来什么都没有”的回归）
    await page.locator('[data-testid="project-card-open"]').first().waitFor({ timeout: 10000 });
    await page.locator('[data-testid="project-card-open"]').first().click();
    await page.waitForURL(/#\/image-editor/, { timeout: 30000 });
    await page.locator('.yiman-image-editor-layer-item').first().waitFor({ timeout: 10000 });
    await page.waitForTimeout(550);
    const reopenedLayerTexts = await page.locator('.yiman-image-editor-layer-item').allInnerTexts();
    assert.equal(
      reopenedLayerTexts.filter((t) => /^文字/.test(t.trim())).length,
      2,
      `重新进入项目应恢复 2 个文字图层，实际：${JSON.stringify(reopenedLayerTexts)}`,
    );
    assert.equal(reopenedLayerTexts.length, 3, '重新进入项目应有 2 个文字 + 1 个图片图层');

    // 周期自动保存：再插入第 3 个文字、不点保存不离开，等待状态变为精简的「已保存 HH:mm」并校验文档
    await page.locator('[aria-label="插入文本框"]').click();
    const autosavedDoc = await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        if (!list.length) return null;
        const doc = await apiJson(web.url, `/api/image-projects/${list[0].id}/doc`);
        const texts = doc.ok && Array.isArray(doc.objects) ? doc.objects.filter((o) => o.type === 'text') : [];
        return texts.length === 3 ? doc : null;
      },
      { timeout: 12000, label: '周期自动保存写入第 3 个文字图层' },
    );
    assert.equal(autosavedDoc.docWidth, targetW, '周期自动保存不应改变缩小后的画布尺寸');
    await waitUntil(
      async () => /^已保存\s+\d{2}:\d{2}$/.test((await autoSaveStatus.innerText().catch(() => '')).trim()),
      { timeout: 8000, label: '顶部显示精简的「已保存 HH:mm」' },
    );
    assert.equal(
      await autoSaveStatus.evaluate((el) => getComputedStyle(el).color),
      'rgba(255, 255, 255, 0.48)',
      '自动保存完成态应为灰色，不再绿色',
    );
    await shot('26-autosave-reopened.png');

    // 返回项目列表，准备进入 FLUX Fill 流程
    await page.locator('[aria-label="返回项目列表"]').click();
    await page.locator('[data-testid="project-open-image-button"]').waitFor({ timeout: 15000 });
    await page.waitForTimeout(300);

    // ===================== 12. 局部重绘 FLUX.1（FLUX.1 Fill Dev，局部重绘 / 擦除 / 去水印）+ ObjectRemovalFluxFill LoRA =====================
    await openImageProject();
    await enterImagePlugin(FLUX_PLUGIN_ID);
    await page.locator('[data-testid="plugin-adjust-toolbar"]').waitFor({ timeout: 15000 });
    await page.locator('[data-testid="plugin-mask-overlay"]').waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    const fluxSidebarBefore = await page.locator('[data-testid="plugin-sidebar"]').innerText();
    assert.match(fluxSidebarBefore, /局部重绘 FLUX\.1/);
    assert.match(fluxSidebarBefore, /去水印/);
    assert.match(fluxSidebarBefore, /局部重绘/);
    assert.match(fluxSidebarBefore, /擦除/);
    assert.doesNotMatch(fluxSidebarBefore, /高级参数|Checkpoint|Steps|CFG|Denoise/);
    await page.locator('[data-testid="plugin-sidebar-install-gate"]').waitFor({ timeout: 15000 });
    assert.equal(await page.locator('[data-testid="plugin-adjust-run"]').isDisabled(), true);

    // 画布内安装检查：FLUX 插件缺 5 个模型/LoRA + 1 个工作流
    await page.locator('[data-testid="plugin-adjust-install-check"]').click();
    const fluxInstallDialog = page.locator('[data-testid="plugin-install-dialog"]');
    await fluxInstallDialog.waitFor({ timeout: 10000 });
    await page.locator('[data-testid="plugin-install-start-button"]').waitFor({ timeout: 15000 });
    const fluxInstallDialogText = await fluxInstallDialog.innerText();
    assert.match(fluxInstallDialogText, /FLUX\.1 Fill Dev/);
    assert.match(fluxInstallDialogText, /flux1-fill-dev\.safetensors/);
    assert.match(fluxInstallDialogText, /removal_timestep_alpha-2-1740\.safetensors/);
    assert.match(fluxInstallDialogText, /缺少\s*6\s*项/);
    await page.locator('[data-testid="plugin-install-start-button"]').click();
    await page.locator('[data-testid="plugin-install-confirm"]').waitFor({ timeout: 8000 });
    assert.match(await page.locator('[data-testid="plugin-install-confirm"]').innerText(), /flux1-fill-dev\.safetensors/);
    const fluxAckPresent = await ackInstallHardwareWarningIfPresent();
    if (hardware0.available && typeof hardware0.vramGb === 'number' && hardware0.vramGb + 0.05 < 16) {
      assert.equal(fluxAckPresent, true, 'FLUX（最低 16 GB）在不足 16 GB 时应显示显存不足并要求勾选确认');
    }
    await page.locator('[data-testid="plugin-install-confirm-start"]:visible').last().click();
    await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/plugins');
        return list.find((p) => p.id === FLUX_PLUGIN_ID)?.installStatus?.installed === true;
      },
      { timeout: 30000, label: 'FLUX 插件安装完成' },
    );
    await page.locator('[data-testid="plugin-install-success"]').waitFor({ timeout: 15000 });
    await page.locator('[data-testid="plugin-install-dialog-close"]').click();
    await fluxInstallDialog.waitFor({ state: 'hidden', timeout: 10000 });
    await waitUntil(
      async () => (await page.locator('[data-testid="plugin-sidebar-install-gate"]').count()) === 0,
      { timeout: 10000, label: 'FLUX 安装完成后安装入口消失' },
    );
    const fluxInstalledPlugin = (await apiJson(web.url, '/api/plugins')).find((p) => p.id === FLUX_PLUGIN_ID);
    assert.equal(fluxInstalledPlugin.installStatus.installed, true);
    assert.equal(fluxInstalledPlugin.installStatus.items.length, 6);
    assert.equal(fluxInstalledPlugin.installStatus.missing.length, 0);
    for (const model of fluxManifest.install.models) {
      assert.ok((await fs.stat(path.join(installDir, model.path))).isFile(), `FLUX 模型 ${model.id} 应已落盘`);
    }
    assert.ok(
      (await fs.stat(path.join(installDir, fluxManifest.install.workflow.target))).isFile(),
      'FLUX 工作流应复制到用户工作流目录',
    );

    const fluxDefaultPrompt = await page.locator('[data-testid="plugin-sidebar-prompt"]').inputValue();
    assert.match(fluxDefaultPrompt, /Remove the watermark/);
    assert.equal(await page.locator('[data-testid="plugin-adjust-run"]').isDisabled(), true, 'FLUX 插件必须遮罩');
    const fluxToolbarBefore = await page.locator('[data-testid="plugin-adjust-toolbar"]').innerText();
    assert.match(fluxToolbarBefore, /需涂抹遮罩/);
    assert.equal(fluxToolbarBefore.includes('本地 ComfyUI'), false);
    assert.equal(fluxToolbarBefore.includes('已涂抹遮罩'), false);

    const fluxOverlay = page.locator('[data-testid="plugin-mask-overlay"]');
    const fluxBox = await fluxOverlay.boundingBox();
    assert(fluxBox && fluxBox.width > 100 && fluxBox.height > 100);
    await page.mouse.move(fluxBox.x + fluxBox.width * 0.3, fluxBox.y + fluxBox.height * 0.46);
    await page.mouse.down();
    await page.mouse.move(fluxBox.x + fluxBox.width * 0.7, fluxBox.y + fluxBox.height * 0.52, { steps: 12 });
    await page.mouse.up();
    await page.waitForTimeout(350);
    await page.locator('[data-testid="plugin-adjust-mask-tag"]').waitFor({ timeout: 5000 });
    assert.equal(await page.locator('[data-testid="plugin-adjust-run"]').isDisabled(), false);
    await shot('27-flux-adjust-masked.png');

    const promptCallsBeforeFlux = comfyMock.state.promptCalls.length;
    const uploadsBeforeFlux = comfyMock.state.uploads.length;
    const checkpointCallsBeforeFlux = comfyMock.state.checkpointCalls.length;
    await page.locator('[data-testid="plugin-adjust-run"]').click();
    await page.locator('[data-testid="plugin-result-preview"]').waitFor({ timeout: 60000 });
    assert.equal(comfyMock.state.promptCalls.length, promptCallsBeforeFlux + 1);
    assert.equal(comfyMock.state.uploads.length, uploadsBeforeFlux + 2, 'FLUX Fill 上传原图 + 遮罩');
    const fluxCall = comfyMock.state.promptCalls[promptCallsBeforeFlux].workflow;
    const fluxImageUpload = comfyMock.state.uploads[uploadsBeforeFlux];
    const fluxMaskUpload = comfyMock.state.uploads[uploadsBeforeFlux + 1];
    assert.equal(Object.keys(fluxCall).length, 14, 'FLUX Fill 应为 14 节点工作流');
    assert.equal(fluxCall['1'].class_type, 'UNETLoader');
    assert.equal(fluxCall['1'].inputs.unet_name, 'flux1-fill-dev.safetensors');
    assert.equal(fluxCall['1'].inputs.weight_dtype, 'default');
    assert.equal(fluxCall['2'].class_type, 'DualCLIPLoader');
    assert.equal(fluxCall['2'].inputs.clip_name1, 'clip_l.safetensors');
    assert.equal(fluxCall['2'].inputs.clip_name2, 't5xxl_fp8_e4m3fn.safetensors');
    assert.equal(fluxCall['2'].inputs.type, 'flux');
    assert.equal(fluxCall['3'].class_type, 'VAELoader');
    assert.equal(fluxCall['3'].inputs.vae_name, 'ae.safetensors');
    assert.equal(fluxCall['4'].class_type, 'LoadImage');
    assert.equal(fluxCall['4'].inputs.image, fluxImageUpload.filename);
    assert.equal(fluxCall['5'].class_type, 'LoadImageMask');
    assert.equal(fluxCall['5'].inputs.channel, 'red');
    assert.equal(fluxCall['5'].inputs.image, fluxMaskUpload.filename);
    assert.match(fluxMaskUpload.filename, /-mask\.png$/);
    assert.equal(fluxCall['6'].class_type, 'CLIPTextEncode');
    assert.equal(fluxCall['6'].inputs.text, fluxDefaultPrompt);
    assert.deepEqual(fluxCall['6'].inputs.clip, ['2', 0]);
    assert.equal(fluxCall['7'].class_type, 'FluxGuidance');
    assert.equal(fluxCall['7'].inputs.guidance, 30);
    assert.deepEqual(fluxCall['7'].inputs.conditioning, ['6', 0]);
    assert.equal(fluxCall['8'].class_type, 'ConditioningZeroOut');
    assert.deepEqual(fluxCall['8'].inputs.conditioning, ['6', 0]);
    assert.equal(fluxCall['9'].class_type, 'InpaintModelConditioning');
    assert.deepEqual(fluxCall['9'].inputs.positive, ['7', 0]);
    assert.deepEqual(fluxCall['9'].inputs.negative, ['8', 0]);
    assert.deepEqual(fluxCall['9'].inputs.vae, ['3', 0]);
    assert.deepEqual(fluxCall['9'].inputs.pixels, ['4', 0]);
    assert.deepEqual(fluxCall['9'].inputs.mask, ['5', 0]);
    assert.equal(fluxCall['9'].inputs.noise_mask, true);
    assert.equal(fluxCall['10'].class_type, 'LoraLoaderModelOnly');
    assert.deepEqual(fluxCall['10'].inputs.model, ['1', 0]);
    assert.equal(fluxCall['10'].inputs.lora_name, 'removal_timestep_alpha-2-1740.safetensors');
    assert.equal(fluxCall['10'].inputs.strength_model, 1);
    assert.equal(fluxCall['11'].class_type, 'DifferentialDiffusion');
    assert.deepEqual(fluxCall['11'].inputs.model, ['10', 0]);
    assert.equal(fluxCall['11'].inputs.strength, 1);
    assert.equal(fluxCall['12'].class_type, 'KSampler');
    assert.deepEqual(fluxCall['12'].inputs.model, ['11', 0]);
    assert.equal(fluxCall['12'].inputs.steps, 20);
    assert.equal(fluxCall['12'].inputs.cfg, 1);
    assert.equal(fluxCall['12'].inputs.denoise, 1);
    assert.equal(typeof fluxCall['12'].inputs.seed, 'number');
    assert.equal(fluxCall['12'].inputs.sampler_name, 'euler');
    assert.equal(fluxCall['12'].inputs.scheduler, 'normal');
    assert.deepEqual(fluxCall['12'].inputs.positive, ['9', 0]);
    assert.deepEqual(fluxCall['12'].inputs.negative, ['9', 1]);
    assert.deepEqual(fluxCall['12'].inputs.latent_image, ['9', 2]);
    assert.equal(fluxCall['13'].class_type, 'VAEDecode');
    assert.deepEqual(fluxCall['13'].inputs.samples, ['12', 0]);
    assert.deepEqual(fluxCall['13'].inputs.vae, ['3', 0]);
    assert.equal(fluxCall['14'].class_type, 'SaveImage');
    assert.deepEqual(fluxCall['14'].inputs.images, ['13', 0]);
    assert.equal(
      comfyMock.state.checkpointCalls.length,
      checkpointCallsBeforeFlux,
      'FLUX Fill 写死模型名，不应新增 /object_info 自动解析',
    );
    await shot('28-flux-result.png');

    await page.locator('[data-testid="plugin-adjust-apply"]').click();
    await page.locator('[data-testid="plugin-sidebar"]').waitFor({ state: 'hidden', timeout: 10000 });
    await page.getByText('已应用处理结果').waitFor({ timeout: 8000 });
    await page.waitForTimeout(400);
    assert.match(
      await page.locator(`[data-testid="image-plugin-${FLUX_PLUGIN_ID}"]`).innerText(),
      /局部重绘 FLUX\.1/,
    );
    await shot('29-flux-applied.png');

    // ===================== 13. 提示词修图 Qwen-Image（无遮罩整图指令编辑，16 节点） =====================
    await page.locator('[aria-label="返回项目列表"]').click();
    await page.locator('[data-testid="project-open-image-button"]').waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    await openImageProject();
    await enterImagePlugin(PROMPT_EDIT_PLUGIN_ID);

    // Qwen 共享模型已随物体移除安装；提示词修图只缺 1 个工作流
    await page.locator('[data-testid="plugin-sidebar-install-gate"]').waitFor({ timeout: 15000 });
    assert.equal(await page.locator('[data-testid="plugin-adjust-toolbar"]').count(), 0);
    assert.equal(await page.locator('[data-testid="plugin-sidebar-run"]').isDisabled(), true);
    const peGateText = await page.locator('[data-testid="plugin-sidebar"]').innerText();
    assert.match(peGateText, /提示词修图 Qwen-Image/);
    assert.match(peGateText, /缺少 1 项/);
    await page.locator('[data-testid="plugin-sidebar-install-check"]').click();
    const peInstallDialog = page.locator('[data-testid="plugin-install-dialog"]');
    await peInstallDialog.waitFor({ timeout: 10000 });
    await page.locator('[data-testid="plugin-install-start-button"]').waitFor({ timeout: 15000 });
    assert.match(await peInstallDialog.innerText(), /提示词修图 Qwen-Image/);
    assert.match(await peInstallDialog.innerText(), /缺少\s*1\s*项/);
    await page.locator('[data-testid="plugin-install-start-button"]').click();
    await page.locator('[data-testid="plugin-install-confirm"]').waitFor({ timeout: 8000 });
    const peAckPresent = await ackInstallHardwareWarningIfPresent();
    if (qwenNeedsAck) {
      assert.equal(peAckPresent, true, '提示词修图（INT8，最低 12 GB）在 8 GB 机器上应要求勾选显存确认');
    }
    await page.locator('[data-testid="plugin-install-confirm-start"]:visible').last().click();
    await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/plugins');
        return list.find((p) => p.id === PROMPT_EDIT_PLUGIN_ID)?.installStatus?.installed === true;
      },
      { timeout: 30000, label: '提示词修图安装完成' },
    );
    await page.locator('[data-testid="plugin-install-success"]').waitFor({ timeout: 15000 });
    await page.locator('[data-testid="plugin-install-dialog-close"]').click();
    await peInstallDialog.waitFor({ state: 'hidden', timeout: 10000 });
    await waitUntil(
      async () => (await page.locator('[data-testid="plugin-sidebar-install-gate"]').count()) === 0,
      { timeout: 10000, label: '提示词修图安装后侧栏安装入口消失' },
    );

    // 无遮罩/仅一个按钮：画布底部调整条不再显示，开始处理/应用结果直接在右侧栏；无笔刷、无缩回原图尺寸开关、无说明文字
    assert.equal(
      await page.locator('[data-testid="plugin-adjust-toolbar"]').count(),
      0,
      '提示词修图只有一个按钮，不应占用画布底部调整条（已移到右侧栏）',
    );
    assert.equal(await page.locator('[data-testid="plugin-adjust-brush"]').count(), 0, '提示词修图不显示笔刷');
    assert.equal(await page.locator('[data-testid="plugin-adjust-clear"]').count(), 0, '提示词修图不显示清除遮罩');
    assert.equal(await page.locator('[data-testid="plugin-sidebar-preserve-size"]').count(), 0, '不再显示「将结果缩回原图尺寸」开关');
    assert.equal(await page.locator('[data-testid="plugin-sidebar-actions"]').count(), 1, '运行/应用操作显示在右侧栏');
    const peRunButton = page.locator('[data-testid="plugin-sidebar-run"]');
    await peRunButton.waitFor({ timeout: 8000 });
    assert.equal(await peRunButton.isDisabled(), false, '无遮罩可在右侧栏直接开始处理');
    const peOverlay = page.locator('[data-testid="plugin-mask-overlay"]');
    assert.equal(
      await peOverlay.evaluate((el) => getComputedStyle(el).pointerEvents),
      'none',
      '提示词修图的遮罩层不应接收涂抹（只用于结果预览）',
    );
    const peSidebarText = await page.locator('[data-testid="plugin-sidebar"]').innerText();
    assert.match(peSidebarText, /提示词修图 Qwen-Image/);
    assert.match(peSidebarText, /提示词修图/);
    assert.doesNotMatch(
      peSidebarText,
      /此插件不使用遮罩|配置在右侧栏仅用于本次调整|将结果缩回原图尺寸|默认开启，保证替换图层/,
      '已移除通用的遮罩说明、缩回原图尺寸说明与底部配置说明',
    );
    assert.doesNotMatch(peSidebarText, /高级参数|Checkpoint|Steps|CFG|Denoise/, '提示词修图无高级参数');
    assert.equal(await page.locator('[data-testid="plugin-sidebar-checkpoint"]').count(), 0);
    const peDefaultPrompt = await page.locator('[data-testid="plugin-sidebar-prompt"]').inputValue();
    assert.ok(peDefaultPrompt.length > 20, '应带出提示词修图默认修图指令');
    const pePromptText = '把背景换成傍晚的海边，保留人物不变';
    await page.locator('[data-testid="plugin-sidebar-prompt"]').fill(pePromptText);
    const callsBeforePe = comfyMock.state.promptCalls.length;
    const uploadsBeforePe = comfyMock.state.uploads.length;
    await peRunButton.click();
    await page.locator('[data-testid="plugin-result-preview"]').waitFor({ timeout: 60000 });
    assert.equal(comfyMock.state.promptCalls.length, callsBeforePe + 1);
    assert.equal(comfyMock.state.uploads.length, uploadsBeforePe + 1, '提示词修图只上传原图 1 张（无遮罩）');
    const peCall = comfyMock.state.promptCalls[callsBeforePe].workflow;
    const peUpload = comfyMock.state.uploads[uploadsBeforePe];
    assert.equal(Object.keys(peCall).length, 16, '提示词修图应为 16 节点');
    assert.equal(peCall['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors');
    assert.equal(peCall['4'].inputs.lora_name, 'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors');
    assert.equal(peCall['4'].inputs.strength_model, 1);
    assert.equal(peCall['6'].class_type, 'LoadImage');
    assert.equal(peCall['6'].inputs.image, peUpload.filename);
    assert.equal(peCall['8'].inputs.prompt, pePromptText, '提示词应原样送入（无去水印 suffix）');
    assert.equal(peCall['8'].inputs.resolution, 0, '保持原图分辨率');
    assert.deepEqual(peCall['8'].inputs['images.image_1'], ['6', 0]);
    assert.deepEqual(peCall['8'].inputs.vae, ['3', 0]);
    assert.equal(peCall['9'].inputs.cfg, 1);
    assert.equal(peCall['11'].inputs.sampler_name, 'euler');
    assert.equal(peCall['12'].inputs.sigmas.split(',').length, 7);
    assert.deepEqual(peCall['13'].inputs.latent_image, ['8', 2]);
    assert.equal(peCall['15'].class_type, 'ImageScale');
    assert.deepEqual(peCall['15'].inputs.width, ['7', 0]);
    assert.deepEqual(peCall['15'].inputs.height, ['7', 1]);
    assert.equal(
      Object.values(peCall).some((n) => String(n.inputs?.lora_name || '').includes('remove_object')),
      false,
      '提示词修图不加载 remove-object LoRA',
    );
    assert.equal(Object.values(peCall).some((n) => n.class_type === 'LoadImageMask'), false);
    assert.equal(String(peUpload.filename).includes('mask'), false);
    await shot('30-prompt-edit-result.png');
    const peApplyButton = page.locator('[data-testid="plugin-sidebar-apply"]');
    await peApplyButton.waitFor({ timeout: 8000 });
    assert.equal(await page.locator('[data-testid="plugin-adjust-toolbar"]').count(), 0);
    await peApplyButton.click();
    await page.locator('[data-testid="plugin-sidebar"]').waitFor({ state: 'hidden', timeout: 10000 });
    await page.getByText('已应用处理结果').waitFor({ timeout: 8000 });
    await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        if (!list.length) return false;
        const doc = await apiJson(web.url, `/api/image-projects/${list[0].id}/doc`);
        const img = doc.ok && Array.isArray(doc.objects) ? doc.objects.find((o) => o.type === 'image') : null;
        if (!img?.src) return false;
        const px = await centerPixelOfDataUrl(img.src);
        return Math.abs(px.r - 204) <= 8 && Math.abs(px.g - 119) <= 8 && Math.abs(px.b - 51) <= 8;
      },
      { timeout: 15000, label: '提示词修图结果写入保存文档' },
    );
    await shot('31-prompt-edit-applied.png');

    // ===================== 14. 扩图 Qwen-Image（Outpaint LoRA；选择框可拖拽/缩放；扩图到画布） =====================
    await page.locator('[aria-label="返回项目列表"]').click();
    await page.locator('[data-testid="project-open-image-button"]').waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    await openImageProject();
    await selectImageLayer();

    // 扩图插件尚未安装（缺 Outpaint LoRA + 工作流）：点击卡片先走安装检查，不直接打开扩图面板
    await page.locator(`[data-testid="image-plugin-${OUTPAINT_PLUGIN_ID}"]`).click();
    const outInstallDialog = page.locator('[data-testid="plugin-install-dialog"]');
    await outInstallDialog.waitFor({ timeout: 10000 });
    assert.equal(await page.locator('[data-testid="outpaint-dialog"]').count(), 0);
    assert.match(await outInstallDialog.innerText(), /扩图 Qwen-Image/);
    assert.match(await outInstallDialog.innerText(), /缺少\s*2\s*项/);
    assert.match(await outInstallDialog.innerText(), /Outpaint|outpaint/);
    await page.locator('[data-testid="plugin-install-start-button"]').click();
    await page.locator('[data-testid="plugin-install-confirm"]').waitFor({ timeout: 8000 });
    const outpaintAckPresent = await ackInstallHardwareWarningIfPresent();
    if (qwenNeedsAck) {
      assert.equal(outpaintAckPresent, true, '扩图（INT8，最低 12 GB）在 8 GB 机器上应要求勾选显存确认');
    }
    await page.locator('[data-testid="plugin-install-confirm-start"]:visible').last().click();
    await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/plugins');
        return list.find((p) => p.id === OUTPAINT_PLUGIN_ID)?.installStatus?.installed === true;
      },
      { timeout: 30000, label: '扩图插件安装完成' },
    );
    await page.locator('[data-testid="plugin-install-success"]').waitFor({ timeout: 15000 });
    const installedOutpaintPlugin = (await apiJson(web.url, '/api/plugins')).find(
      (p) => p.id === OUTPAINT_PLUGIN_ID,
    );
    assert.equal(installedOutpaintPlugin.installStatus.items.length, 6);
    assert.ok(
      (await fs.stat(path.join(installDir, outpaintManifest.install.workflow.target))).isFile(),
      '扩图工作流应复制到用户工作流目录',
    );
    await page.locator('[data-testid="plugin-install-dialog-close"]').click();
    await outInstallDialog.waitFor({ state: 'hidden', timeout: 10000 });

    // 顶栏中部：图层选择（鼠标）/ 平移（手形）单选 segment
    const modeSwitch = page.locator('[data-testid="editor-interaction-mode"]');
    await modeSwitch.waitFor({ timeout: 8000 });
    assert.equal(await page.locator('[data-testid="editor-mode-select"]').count(), 1);
    assert.equal(await page.locator('[data-testid="editor-mode-pan"]').count(), 1);
    assert.deepEqual(
      await modeSwitch.locator('[data-testid^="editor-mode-"]').evaluateAll((els) =>
        els.map((e) => e.getAttribute('data-testid')),
      ),
      ['editor-mode-select', 'editor-mode-pan'],
      '顶栏中部应先鼠标（图层选择）后手形（平移画布）',
    );
    const canvasWrap = page.locator('.yiman-image-editor-canvas-wrap');
    assert.equal(await canvasWrap.getAttribute('data-interaction-mode'), 'select');
    assert.equal(await canvasWrap.getAttribute('data-layer-selection'), 'on');
    // 图标在 segment 中垂直居中
    const modeIconBox = await page.locator('[data-testid="editor-mode-select"]').boundingBox();
    const modeItemBox = await page.locator('[data-testid="editor-interaction-mode"] .ant-segmented-item').first().boundingBox();
    assert(
      modeIconBox &&
        modeItemBox &&
        Math.abs(modeIconBox.y + modeIconBox.height / 2 - (modeItemBox.y + modeItemBox.height / 2)) <= 2,
      `segment 图标应垂直居中（icon center=${modeIconBox ? Math.round(modeIconBox.y + modeIconBox.height / 2) : 'n/a'}, item center=${modeItemBox ? Math.round(modeItemBox.y + modeItemBox.height / 2) : 'n/a'}）`,
    );
    // 原始图片/文件菜单按钮已隐藏（准备放弃该部分功能，代码留底）
    assert.equal(
      await page.locator('header.yiman-image-editor-toolbar .ant-dropdown-trigger').count(),
      0,
      '原始图片菜单按钮应隐藏',
    );
    assert.equal(
      await page.locator('header.yiman-image-editor-toolbar [aria-label="保存到素材"]').count(),
      0,
      '「暂无漫剧项目」提示的保存到素材按钮应删除',
    );
    assert.equal(
      await page.locator('header.yiman-image-editor-toolbar [aria-label="导出图片"]').count(),
      1,
      '导出按钮仍保留',
    );
    // 已居中 fit 时不显示「居中并适合画布」按钮
    const centerFitButton = page.locator('[data-testid="editor-center-fit-button"]');
    assert.equal(await centerFitButton.count(), 0, '已经居中 fit 时不应显示居中按钮');
    const modeZoomSelect = page.locator('.yiman-image-editor-toolbar [aria-label^="画布缩放"]');
    const initialZoomLabel = await modeZoomSelect.getAttribute('aria-label');
    const wheelWrapBox = await canvasWrap.boundingBox();
    assert(wheelWrapBox);
    // 鼠标滚轮 = 画布缩放（以指针为锚点），随后出现独立于 segment 的居中 fit 按钮
    await page.mouse.move(wheelWrapBox.x + wheelWrapBox.width / 2, wheelWrapBox.y + wheelWrapBox.height / 2);
    await page.mouse.wheel(0, -120);
    await waitUntil(
      async () => (await centerFitButton.count()) === 1,
      { timeout: 5000, label: '滚轮缩放后出现居中并适合画布按钮' },
    );
    assert.notEqual(await modeZoomSelect.getAttribute('aria-label'), initialZoomLabel, '鼠标滚轮应缩放画布');
    assert.equal(
      await modeSwitch.locator('[data-testid="editor-center-fit-button"]').count(),
      0,
      '居中 fit 按钮不属于 segment',
    );
    await autoSaveStatus.waitFor({ timeout: 5000 });
    const modeGroupLayout = await page.locator('.yiman-image-editor-mode-switch').evaluate((group) => {
      const fitBtn = group.querySelector('[data-testid="editor-center-fit-button"]');
      const status = group.querySelector('[data-testid="editor-autosave-status"]');
      return {
        autoSaveInModeSwitch: !!status && status.closest('.yiman-image-editor-mode-switch') === group,
        autoSaveAfterCenterFit:
          !!fitBtn &&
          !!status &&
          !!(fitBtn.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING),
      };
    });
    assert.deepEqual(
      modeGroupLayout,
      { autoSaveInModeSwitch: true, autoSaveAfterCenterFit: true },
      '自动保存状态应整体移动到顶栏中部，并在居中 fit 按钮之后',
    );
    await centerFitButton.click();
    await centerFitButton.waitFor({ state: 'hidden', timeout: 5000 });
    assert.equal(await modeZoomSelect.getAttribute('aria-label'), initialZoomLabel, '点击居中并 fit 后恢复初始缩放');
    // 触控板双指放大缩小（浏览器 pinch → ctrl+wheel）= 画布缩放
    await canvasWrap.dispatchEvent('wheel', {
      deltaY: -8,
      deltaX: 0,
      ctrlKey: true,
      clientX: wheelWrapBox.x + wheelWrapBox.width / 2,
      clientY: wheelWrapBox.y + wheelWrapBox.height / 2,
    });
    await centerFitButton.waitFor({ timeout: 5000 });
    assert.notEqual(await modeZoomSelect.getAttribute('aria-label'), initialZoomLabel, '触控板双指 pinch 应缩放画布');
    await centerFitButton.click();
    await centerFitButton.waitFor({ state: 'hidden', timeout: 5000 });
    assert.equal(await modeZoomSelect.getAttribute('aria-label'), initialZoomLabel);
    await waitToastsGone(page);
    await shot('31b-header-mode-switch.png');

    await selectImageLayer();
    await page.locator(`[data-testid="image-plugin-${OUTPAINT_PLUGIN_ID}"]`).click();
    const outSidebar = page.locator('[data-testid="outpaint-sidebar"]');
    await outSidebar.waitFor({ timeout: 10000 });
    await page.waitForTimeout(500);
    assert.equal(await page.locator('[data-testid="outpaint-dialog"]').count(), 0, '扩图不再使用居中弹窗');
    assert.equal(await page.locator('[data-testid="outpaint-frame-overlay"]').count(), 1, '扩图模式在画布上显示橙色扩图框');
    assert.equal(await page.locator('[data-testid="plugin-adjust-toolbar"]').count(), 0, '扩图配置在侧栏，不占用画布底部');
    assert.equal(await canvasWrap.getAttribute('data-layer-selection'), 'off', '扩图模式隐藏普通组件选择/resize');
    assert.equal(await page.locator('[data-testid="outpaint-target-width"]').inputValue(), String(SAMPLE_W));
    assert.equal(await page.locator('[data-testid="outpaint-target-height"]').inputValue(), String(SAMPLE_H));
    const outFrame = page.locator('[data-testid="outpaint-frame"]');
    const outHandle = page.locator('[data-testid="outpaint-handle-se"]');
    const outOverlay = page.locator('[data-testid="outpaint-frame-overlay"]');
    const outBox0 = await outFrame.boundingBox();
    assert(outBox0 && outBox0.width > 100 && outBox0.height > 100);
    assert.match(
      await page.locator('[data-testid="outpaint-frame-label"]').innerText(),
      new RegExp(`扩图范围 ${SAMPLE_W} × ${SAMPLE_H}`),
      '初始橙色框 = 当前画布 800×600',
    );
    await waitToastsGone(page);
    await shot('32-outpaint-canvas-mode-initial.png');

    // 拖右下角手柄自由缩放橙色框：可超出画布范围（初始框 = 画布边界）
    const outHandleBox = await outHandle.boundingBox();
    assert(outHandleBox && outHandleBox.width >= 8 && outHandleBox.height >= 8, '橙色框缩放手柄应完整可点');
    await page.mouse.move(outHandleBox.x + outHandleBox.width / 2, outHandleBox.y + outHandleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(outHandleBox.x + outHandleBox.width / 2 + 80, outHandleBox.y + outHandleBox.height / 2 + 60, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(350);
    const resizedW = Number(await page.locator('[data-testid="outpaint-target-width"]').inputValue());
    const resizedH = Number(await page.locator('[data-testid="outpaint-target-height"]').inputValue());
    assert.ok(resizedW > SAMPLE_W + 30 && resizedH > SAMPLE_H + 20, `拖手柄应放大目标尺寸（实际 ${resizedW}×${resizedH}）`);
    const outBox1 = await outFrame.boundingBox();
    assert.ok(
      outBox1 &&
        outBox1.width > outBox0.width + 40 &&
        outBox1.height > outBox0.height + 30 &&
        Math.abs(outBox1.x - outBox0.x) < 4 &&
        Math.abs(outBox1.y - outBox0.y) < 4,
      'SE 手柄应只向右下扩大橙色框（超出原画布边界），左上角保持',
    );
    assert.match(
      await page.locator('[data-testid="outpaint-frame-label"]').innerText(),
      new RegExp(`扩图范围 ${resizedW} × ${resizedH}`),
    );

    // 拖动橙色框本体移动（尺寸不变）
    await page.mouse.move(outBox1.x + outBox1.width / 2, outBox1.y + outBox1.height / 2);
    await page.mouse.down();
    await page.mouse.move(outBox1.x + outBox1.width / 2 + 30, outBox1.y + outBox1.height / 2 + 20, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    const outBox2 = await outFrame.boundingBox();
    assert.ok(outBox2 && outBox2.x > outBox1.x + 15 && outBox2.y > outBox1.y + 10, '拖动应移动橙色扩图框');
    assert.equal(Number(await page.locator('[data-testid="outpaint-target-width"]').inputValue()), resizedW);
    assert.equal(Number(await page.locator('[data-testid="outpaint-target-height"]').inputValue()), resizedH);

    // 扩图到画布：橙色框复位为当前画布 800×600
    await page.locator('[data-testid="outpaint-to-canvas"]').click();
    await page.waitForTimeout(350);
    assert.equal(await page.locator('[data-testid="outpaint-target-width"]').inputValue(), String(SAMPLE_W));
    assert.equal(await page.locator('[data-testid="outpaint-target-height"]').inputValue(), String(SAMPLE_H));
    const outBox3 = await outFrame.boundingBox();
    assert.ok(
      outBox3 &&
        Math.abs(outBox3.x - outBox0.x) < 3 &&
        Math.abs(outBox3.y - outBox0.y) < 3 &&
        Math.abs(outBox3.width - outBox0.width) < 3 &&
        Math.abs(outBox3.height - outBox0.height) < 3,
      '扩图到画布应复位橙色框',
    );

    // 向外扩 20%：橙色框在画布四周向外扩展（可到画布外面）
    await page.locator('[data-testid="outpaint-expand-20"]').click();
    await page.waitForTimeout(400);
    assert.equal(await page.locator('[data-testid="outpaint-target-width"]').inputValue(), '960');
    assert.equal(await page.locator('[data-testid="outpaint-target-height"]').inputValue(), '720');
    const outBox4 = await outFrame.boundingBox();
    assert.ok(
      outBox4 &&
        outBox4.x < outBox3.x - 20 &&
        outBox4.y < outBox3.y - 15 &&
        outBox4.width > outBox3.width + 20,
      '向外扩 20% 后橙色框应超出原画布边界（x/y 更小、宽高更大）',
    );

    // 手形模式：拖拽平移画布，橙色框跟随视野移动但目标尺寸不变
    await page.locator('[data-testid="editor-mode-pan"]').click();
    await page.locator('.ant-segmented-item-selected [data-testid="editor-mode-pan"]').waitFor({ timeout: 5000 });
    assert.equal(await canvasWrap.getAttribute('data-interaction-mode'), 'pan');
    assert.equal(await canvasWrap.evaluate((el) => getComputedStyle(el).cursor), 'grab');
    assert.equal(await outOverlay.getAttribute('data-pan-active'), 'true');
    const frameBeforeHandPan = await outFrame.boundingBox();
    const wrapBox1 = await canvasWrap.boundingBox();
    assert(wrapBox1);
    await page.mouse.move(wrapBox1.x + wrapBox1.width / 2, wrapBox1.y + wrapBox1.height / 2);
    await page.mouse.down();
    await page.mouse.move(wrapBox1.x + wrapBox1.width / 2 + 60, wrapBox1.y + wrapBox1.height / 2 + 35, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(350);
    const frameAfterHandPan = await outFrame.boundingBox();
    assert.ok(
      frameAfterHandPan &&
        frameBeforeHandPan &&
        frameAfterHandPan.x > frameBeforeHandPan.x + 35 &&
        frameAfterHandPan.y > frameBeforeHandPan.y + 20,
      '手形模式下拖拽画布应平移视野（橙色框随视野移动）',
    );
    assert.equal(await page.locator('[data-testid="outpaint-target-width"]').inputValue(), '960');
    assert.equal(await page.locator('[data-testid="outpaint-target-height"]').inputValue(), '720');
    await shot('32-outpaint-hand-pan.png');

    // 切回图层选择（鼠标）
    await page.locator('[data-testid="editor-mode-select"]').click();
    await page.locator('.ant-segmented-item-selected [data-testid="editor-mode-select"]').waitFor({ timeout: 5000 });
    assert.equal(await canvasWrap.getAttribute('data-interaction-mode'), 'select');
    assert.equal(await outOverlay.getAttribute('data-pan-active'), 'false');

    // 按住鼠标中键：临时进入平移（手形高亮/可拖拽）；释放中键自动恢复图层选择
    const frameBeforeMiddlePan = await outFrame.boundingBox();
    const wrapBox2 = await canvasWrap.boundingBox();
    assert(wrapBox2);
    await page.mouse.move(wrapBox2.x + wrapBox2.width / 2, wrapBox2.y + wrapBox2.height / 2);
    await page.mouse.down({ button: 'middle' });
    await page.locator('.ant-segmented-item-selected [data-testid="editor-mode-pan"]').waitFor({ timeout: 5000 });
    assert.equal(await canvasWrap.getAttribute('data-interaction-mode'), 'pan', '按住中键应进入平移状态');
    assert.equal(await outOverlay.getAttribute('data-pan-active'), 'true');
    await page.mouse.move(wrapBox2.x + wrapBox2.width / 2 + 35, wrapBox2.y + wrapBox2.height / 2 + 20, { steps: 5 });
    await page.waitForTimeout(200);
    await page.mouse.up({ button: 'middle' });
    await page.locator('.ant-segmented-item-selected [data-testid="editor-mode-select"]').waitFor({ timeout: 5000 });
    assert.equal(await canvasWrap.getAttribute('data-interaction-mode'), 'select', '释放中键应退出临时平移');
    assert.equal(await outOverlay.getAttribute('data-pan-active'), 'false');
    await page.waitForTimeout(200);
    const frameAfterMiddlePan = await outFrame.boundingBox();
    assert.ok(
      frameAfterMiddlePan &&
        frameBeforeMiddlePan &&
        frameAfterMiddlePan.x > frameBeforeMiddlePan.x + 20 &&
        frameAfterMiddlePan.y > frameBeforeMiddlePan.y + 10,
      '中键拖拽也应平移视野（橙色框随视野移动）',
    );
    assert.equal(await page.locator('[data-testid="outpaint-target-width"]').inputValue(), '960');
    assert.equal(await page.locator('[data-testid="outpaint-target-height"]').inputValue(), '720');
    // 平移后出现居中并 fit 按钮；点击后画布居中适合画布、按钮隐藏、扩图目标尺寸不变
    await centerFitButton.waitFor({ timeout: 5000 });
    await centerFitButton.click();
    await centerFitButton.waitFor({ state: 'hidden', timeout: 5000 });
    await page.waitForTimeout(400);
    assert.equal(await page.locator('[data-testid="outpaint-target-width"]').inputValue(), '960');
    assert.equal(await page.locator('[data-testid="outpaint-target-height"]').inputValue(), '720');
    await page.locator('[data-testid="outpaint-scene"]').fill('sunset beach, warm light');
    await page.mouse.move(720, 170);
    await page.waitForTimeout(350);
    await shot('32-outpaint-canvas-mode.png');

    const callsBeforeOut = comfyMock.state.promptCalls.length;
    const uploadsBeforeOut = comfyMock.state.uploads.length;
    await page.locator('[data-testid="outpaint-run-button"]').click();
    await outSidebar.waitFor({ state: 'hidden', timeout: 60000 });
    await page.getByText('扩图完成（960 × 720）').waitFor({ timeout: 8000 });
    assert.equal(await page.locator('[data-testid="outpaint-frame-overlay"]').count(), 0, '完成后退出扩图模式，橙色框消失');
    assert.equal(await canvasWrap.getAttribute('data-layer-selection'), 'on', '退出扩图后恢复普通组件选择/resize');
    assert.equal(await canvasWrap.getAttribute('data-interaction-mode'), 'select');
    assert.equal(comfyMock.state.promptCalls.length, callsBeforeOut + 1);
    assert.equal(comfyMock.state.uploads.length, uploadsBeforeOut + 1, '扩图只上传合成后的灰底画布 1 张（无 mask）');
    const outCall = comfyMock.state.promptCalls[callsBeforeOut].workflow;
    const outUpload = comfyMock.state.uploads[uploadsBeforeOut];
    const outInstruction = 'Outpaint the image: replace the solid gray areas with a seamless continuation of the scene, keeping the existing picture unchanged.';
    assert.equal(Object.keys(outCall).length, 17, '扩图应为 17 节点');
    assert.equal(outCall['4'].inputs.lora_name, 'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors');
    assert.equal(outCall['5'].inputs.lora_name, 'p_q_image_2.1_outpaint_6_steps_v0.2_comfyui_bf16.safetensors');
    assert.equal(outCall['5'].inputs.strength_model, 1);
    assert.equal(outCall['7'].inputs.image, outUpload.filename);
    assert.equal(outCall['9'].inputs.prompt, `${outInstruction} Scene: sunset beach, warm light`);
    assert.equal(outCall['9'].inputs.resolution, 0);
    assert.deepEqual(outCall['9'].inputs['images.image_1'], ['7', 0]);
    assert.equal(outCall['10'].inputs.cfg, 1);
    assert.equal(outCall['12'].inputs.sampler_name, 'euler');
    assert.equal(outCall['13'].inputs.sigmas.split(',').length, 7);
    assert.equal(outCall['16'].class_type, 'ImageScale');
    assert.deepEqual(outCall['16'].inputs.width, ['8', 0]);
    assert.deepEqual(outCall['16'].inputs.height, ['8', 1]);
    assert.equal(Object.values(outCall).some((n) => n.class_type === 'LoadImageMask'), false);
    const outUploadMeta = await sharp(outUpload.buffer).metadata();
    assert.deepEqual({ w: outUploadMeta.width, h: outUploadMeta.height }, { w: 960, h: 720 }, '上传的合成画布应为 960×720');
    const outCorner = await sharp(outUpload.buffer)
      .extract({ left: 0, top: 0, width: 1, height: 1 })
      .removeAlpha()
      .raw()
      .toBuffer();
    assert.deepEqual([...outCorner], [128, 128, 128], '扩图合成画布灰底必须精确为 (128,128,128)');

    const outSaved = await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        if (!list.length) return null;
        const doc = await apiJson(web.url, `/api/image-projects/${list[0].id}/doc`);
        if (!doc.ok || doc.docWidth !== 960 || doc.docHeight !== 720) return null;
        if (!Array.isArray(doc.objects) || doc.objects.length !== 2) return null;
        const resultLayer = doc.objects.find((o) => o.width === 960 && o.height === 720);
        const originLayer = doc.objects.find((o) => o.width === 800 && o.height === 600);
        if (!resultLayer || !originLayer) return null;
        if (resultLayer.x !== 0 || resultLayer.y !== 0) return null;
        return originLayer.x === 80 && originLayer.y === 60
          ? { doc, resultLayer, originLayer }
          : null;
      },
      { timeout: 15000, label: '扩图完成后自动保存：结果 960×720 新图层，原图层右移/下移到 (80,60)，画布扩展为 960×720' },
    );
    assert.equal(outSaved.doc.objects.length, 2, '扩图结果作为新图层加入（原图层保留）');
    assert.equal(outSaved.resultLayer.type, 'image');
    assert.equal(outSaved.originLayer.type, 'image');
    assert.equal(
      await page.locator('.yiman-image-editor-layer-item.active').count(),
      1,
      '扩图完成后选中新结果图层',
    );
    assert.match(await page.locator('.yiman-image-editor-layer-item.active').innerText(), /图片 2/);
    await page.waitForTimeout(400);
    await shot('33-outpaint-applied.png');

    // ===================== 15. 提示词画图（插件列表卡片 → 点击进入右侧栏细节；1K/2K/3K + 比例/等于画布；14 节点 T2I；新图层） =====================
    const genPanel = page.locator('[data-testid="generation-plugin-panel"]');
    const genEntry = page.locator(`[data-testid="image-plugin-${T2I_PLUGIN_ID}"]`);
    const genSidebar = page.locator('[data-testid="generation-sidebar"]');
    // 先记录扩图后的封面（960×720 → 640×480），供 T2I 后对比更新
    const coverBeforeGen = await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        if (!list.length || !list[0].cover_url) return null;
        return await coverCenterPixel(list[0].cover_url);
      },
      { timeout: 12000, label: '扩图后封面已生成' },
    );
    assert.deepEqual({ w: coverBeforeGen.width, h: coverBeforeGen.height }, { w: 640, h: 480 });
    const coverBeforeGenUrl = (await apiJson(web.url, '/api/image-projects'))[0].cover_url;

    // 未选择图片：点击画布空白取消选择 → 「插件」列表仍显示提示词画图入口卡片（不再直接展开面板）
    const canvasWrapBox = await canvasWrap.boundingBox();
    assert(canvasWrapBox);
    await page.mouse.click(canvasWrapBox.x + 8, canvasWrapBox.y + 8);
    await waitUntil(
      async () => (await page.locator('.yiman-image-editor-inspector').innerText()).includes('编辑画布'),
      { timeout: 8000, label: '取消图层选择（未选择图片状态）' },
    );
    assert.equal(await genPanel.count(), 0, '未选择图片时不再直接展开提示词画图面板');
    await genEntry.waitFor({ timeout: 8000 });
    assert.equal(await genEntry.count(), 1, '未选择图片时侧栏「插件」列表显示提示词画图入口');
    assert.match(await genEntry.innerText(), /文生图 Qwen-Image/);
    assert.match(await genEntry.innerText(), /文生图/);
    assert.match(await genEntry.innerText(), /文生图/);
    await page.locator('.yiman-image-editor-inspector').getByText('插件', { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(
      await page.locator(`[data-testid="image-plugin-${PROMPT_EDIT_PLUGIN_ID}"]`).count(),
      0,
      '未选择图片时不显示需要图片的工具插件',
    );
    await shot('34-generation-plugin-entry.png');

    // 选择图片：提示词画图入口仍显示在「插件」列表中，与其它插件卡片同样式
    await selectImageLayer();
    assert.equal(await genPanel.count(), 0, '选择图片时也不直接展开提示词画图面板');
    await genEntry.waitFor({ timeout: 8000 });
    assert.equal(await genEntry.count(), 1, '选择图片时侧栏也显示提示词画图入口');
    await page.locator(`[data-testid="image-plugin-${PROMPT_EDIT_PLUGIN_ID}"]`).waitFor({ timeout: 10000 });
    const genEntryText = await genEntry.innerText();
    assert.match(genEntryText, /文生图 Qwen-Image/);
    assert.match(genEntryText, /本地 ComfyUI/);

    // 再次取消选择，从「未选择图片」状态点击卡片 → 在右侧栏进入提示词画图细节
    await page.mouse.click(canvasWrapBox.x + 8, canvasWrapBox.y + 8);
    await waitUntil(
      async () => (await page.locator('.yiman-image-editor-inspector').innerText()).includes('编辑画布'),
      { timeout: 8000, label: '再次取消选择以从未选图片进入提示词画图细节' },
    );
    await genEntry.click();
    await genSidebar.waitFor({ timeout: 10000 });
    assert.equal(await genEntry.count(), 0, '进入细节后插件列表被细节侧栏替换');
    assert.match(await genSidebar.innerText(), /文生图 Qwen-Image/);
    assert.match(await genSidebar.innerText(), /文生图/);
    assert.match(await genSidebar.innerText(), /文生图/);
    assert.match(await genSidebar.innerText(), /本地 ComfyUI/);
    assert.equal(await page.locator('[data-testid="generation-sidebar-exit"]').count(), 1);
    assert.equal(await genPanel.count(), 1, '提示词画图面板只出现在点击后的右侧栏细节中');
    assert.equal(await genSidebar.locator(genPanel).count(), 1);
    await shot('34b-generation-detail-before-install.png');

    // 未安装：细节面板显示安装检查入口（缺 1 个工作流）；通过面板内安装检查完成
    await page.locator('[data-testid="generation-install-gate"]').waitFor({ timeout: 10000 });
    assert.match(await page.locator('[data-testid="generation-install-gate"]').innerText(), /缺少 1 项/);
    assert.equal(await page.locator('[data-testid="generation-run-button"]').isDisabled(), true);
    await page.locator('[data-testid="generation-install-button"]').click();
    const t2iDialog = page.locator('[data-testid="plugin-install-dialog"]');
    await t2iDialog.waitFor({ timeout: 10000 });
    await page.locator('[data-testid="plugin-install-start-button"]').waitFor({ timeout: 15000 });
    assert.match(await t2iDialog.innerText(), /文生图 Qwen-Image/);
    assert.match(await t2iDialog.innerText(), /缺少\s*1\s*项/);
    await page.locator('[data-testid="plugin-install-start-button"]').click();
    await page.locator('[data-testid="plugin-install-confirm"]').waitFor({ timeout: 8000 });
    const t2iAckPresent = await ackInstallHardwareWarningIfPresent();
    if (qwenNeedsAck) {
      assert.equal(t2iAckPresent, true, '文生图（INT8，最低 12 GB）在 8 GB 机器上应要求勾选显存确认');
    }
    await page.locator('[data-testid="plugin-install-confirm-start"]:visible').last().click();
    await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/plugins');
        return list.find((p) => p.id === T2I_PLUGIN_ID)?.installStatus?.installed === true;
      },
      { timeout: 30000, label: '提示词画图安装完成' },
    );
    await page.locator('[data-testid="plugin-install-success"]').waitFor({ timeout: 15000 });
    await page.locator('[data-testid="plugin-install-dialog-close"]').click();
    await t2iDialog.waitFor({ state: 'hidden', timeout: 10000 });
    await waitUntil(
      async () => (await page.locator('[data-testid="generation-install-gate"]').count()) === 0,
      { timeout: 10000, label: '安装后提示词画图面板恢复可用' },
    );
    await waitUntil(async () => !(await page.locator('[data-testid="generation-run-button"]').isDisabled()), {
      timeout: 10000,
      label: '提示词画图生成按钮可用',
    });

    // 仍在未选择图片状态：直接在本细节面板内选参数并生成（验证无源图文生图）
    assert.equal(await genSidebar.count(), 1, '安装完成后仍停留在提示词画图细节侧栏');
    await page.locator('[data-testid="generation-prompt"]').fill('A cozy cabin in snowy forest at dusk, warm window light');
    const genPanelNew = page.locator('[data-testid="generation-plugin-panel"]');
    await genPanelNew.getByText('1K', { exact: true }).waitFor({ timeout: 5000 });
    await genPanelNew.getByText('2K', { exact: true }).waitFor({ timeout: 5000 });
    await genPanelNew.getByText('3K', { exact: true }).waitFor({ timeout: 5000 });
    await genPanelNew.locator('[data-testid="generation-aspect-select"]').click();
    for (const label of ['1:1 方形', '16:9 横屏', '9:16 竖屏', '4:3 横屏', '3:4 竖屏', '3:2 横屏', '2:3 竖屏', '等于画布']) {
      await page.locator('.ant-select-item-option').filter({ hasText: label }).waitFor({ timeout: 5000 });
    }
    await page.locator('.ant-select-item-option').filter({ hasText: '等于画布' }).click();
    await waitUntil(
      async () => /960 × 720 px（等于画布）/.test(await page.locator('[data-testid="generation-size-preview"]').innerText()),
      { timeout: 5000, label: '等于画布预览 960×720' },
    );
    await genPanelNew.locator('[data-testid="generation-aspect-select"]').click();
    await page.locator('.ant-select-item-option').filter({ hasText: '16:9 横屏' }).click();
    await genPanelNew.getByText('2K', { exact: true }).click();
    await waitUntil(
      async () => /2048 × 1152 px（2K · 16:9）/.test(await page.locator('[data-testid="generation-size-preview"]').innerText()),
      { timeout: 5000, label: '2K 16:9 预览 2048×1152' },
    );
    await genPanelNew.getByText('1K', { exact: true }).click();
    await waitUntil(
      async () => /1024 × 576 px（1K · 16:9）/.test(await page.locator('[data-testid="generation-size-preview"]').innerText()),
      { timeout: 5000, label: '1K 16:9 预览 1024×576' },
    );
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
    await shot('35-generation-detail.png');

    const callsBeforeGen = comfyMock.state.promptCalls.length;
    const uploadsBeforeGen = comfyMock.state.uploads.length;
    await page.locator('[data-testid="generation-run-button"]').click();
    await page.getByText('已生成图片（1024 × 576）').waitFor({ timeout: 60000 });
    assert.equal(comfyMock.state.promptCalls.length, callsBeforeGen + 1);
    assert.equal(comfyMock.state.uploads.length, uploadsBeforeGen + 1, '文生图上传 1×1 占位图（工作流不引用）');
    const genCall = comfyMock.state.promptCalls[callsBeforeGen].workflow;
    const genUpload = comfyMock.state.uploads[uploadsBeforeGen];
    assert.equal(Object.keys(genCall).length, 14, '提示词画图应为 14 节点 T2I 工作流');
    assert.equal(genCall['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors');
    assert.equal(genCall['4'].inputs.lora_name, 'p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors');
    assert.equal(genCall['6'].inputs.prompt, 'A cozy cabin in snowy forest at dusk, warm window light');
    assert.equal(genCall['6'].inputs.images, undefined, '文生图不向 TextEncodeQwenImage21 传参考图');
    assert.equal(genCall['6'].inputs.resolution, 1024);
    assert.equal(genCall['7'].inputs.cfg, 1);
    assert.equal(genCall['9'].inputs.sampler_name, 'euler');
    assert.equal(genCall['10'].inputs.sigmas.split(',').length, 7);
    assert.equal(genCall['11'].inputs.width, 1024, 'EmptyLatentImage 宽度来自侧栏 1K 16:9');
    assert.equal(genCall['11'].inputs.height, 576, 'EmptyLatentImage 高度来自侧栏 1K 16:9');
    assert.equal(genCall['11'].inputs.batch_size, 1);
    assert.deepEqual(genCall['12'].inputs.latent_image, ['11', 0]);
    assert.equal(Object.values(genCall).some((n) => n.class_type === 'LoadImage'), false);
    assert.equal(Object.values(genCall).some((n) => n.class_type === 'LoadImageMask'), false);
    assert.equal(comfyMock.state.uploads[uploadsBeforeGen].filename.includes('mask'), false);
    const genUploadMeta = await sharp(genUpload.buffer).metadata();
    assert.deepEqual({ w: genUploadMeta.width, h: genUploadMeta.height }, { w: 1, h: 1 }, '占位输入应为 1×1 PNG');
    const genSaved = await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        if (!list.length) return null;
        const doc = await apiJson(web.url, `/api/image-projects/${list[0].id}/doc`);
        if (!doc.ok || doc.docWidth !== 1024 || doc.docHeight !== 720 || doc.objects.length !== 3) return null;
        const newLayer = doc.objects.find((o) => o.width === 1024 && o.height === 576);
        return newLayer && newLayer.x === 0 && newLayer.y === 72
          ? { doc, newLayer, projectId: list[0].id }
          : null;
      },
      { timeout: 15000, label: '提示词画图结果保存为 1024×576 新图层，画布扩展为 1024×720' },
    );
    assert.equal(genSaved.doc.objects.filter((o) => o.type === 'image').length, 3, '文生图结果插入为新图层，不替换原图');
    await page.waitForTimeout(400);
    assert.equal(await genSidebar.count(), 1, '生成完成后仍停留在细节侧栏');
    await page.locator('[data-testid="generation-sidebar-exit"]').click();
    await genSidebar.waitFor({ state: 'hidden', timeout: 10000 });
    await genEntry.waitFor({ timeout: 8000 });
    assert.match(await genEntry.innerText(), /文生图 Qwen-Image/);
    assert.equal(
      await page.locator('[data-testid="generation-plugin-panel"]').count(),
      0,
      '退出提示词画图细节后回到插件列表，不直接展开面板',
    );
    await shot('36-generation-applied.png');

    // ===================== 15b. 真实照片修复 RealRestorer（order 7）：卡片 / 快捷任务 / 无底部调整条 =====================
    await selectImageLayer();
    const rrEntry = page.locator(`[data-testid="image-plugin-${REALRESTORER_PLUGIN_ID}"]`);
    await rrEntry.waitFor({ timeout: 15000 });
    const rrEntryText = await rrEntry.innerText();
    assert.match(rrEntryText, /真实照片修复 RealRestorer/);
    for (const tag of ['去模糊', '去反光', '老照片修复', '降噪']) {
      assert.ok(rrEntryText.includes(tag), `RealRestorer 图片图层卡片应显示 tag：${tag}`);
    }
    await rrEntry.click();
    const rrSidebar = page.locator('[data-testid="plugin-sidebar"]');
    await rrSidebar.waitFor({ timeout: 15000 });
    await page.locator('[data-testid="plugin-sidebar-install-gate"]').waitFor({ timeout: 15000 });
    assert.equal(await page.locator('[data-testid="plugin-adjust-toolbar"]').count(), 0, 'RealRestorer 无遮罩：不应显示画布底部调整条');
    assert.equal(await page.locator('[data-testid="plugin-adjust-brush"]').count(), 0, 'RealRestorer 不显示笔刷');
    assert.equal(await page.locator('[data-testid="plugin-adjust-clear"]').count(), 0, 'RealRestorer 不显示清除遮罩');
    assert.equal(await page.locator('[data-testid="plugin-sidebar-actions"]').count(), 1, '开始处理/应用操作应显示在右侧栏');
    const rrRunButton = page.locator('[data-testid="plugin-sidebar-run"]');
    await rrRunButton.waitFor({ timeout: 8000 });
    assert.equal(await rrRunButton.isDisabled(), true, 'RealRestorer 未安装完整时开始处理应禁用');
    const rrSidebarText = await rrSidebar.innerText();
    assert.match(rrSidebarText, /真实照片修复 RealRestorer/);
    assert.match(rrSidebarText, /常用提示词/, 'RealRestorer 提示词按钮区标题应为「常用提示词」');
    assert.doesNotMatch(rrSidebarText, /快捷任务/, '界面不再使用「快捷任务」文案');
    assert.match(rrSidebarText, /缺少 30 项/);
    assert.doesNotMatch(rrSidebarText, /高级参数 · Checkpoint|Checkpoint|Denoise/, 'RealRestorer 无高级参数');
    assert.equal(await page.locator('[data-testid="plugin-sidebar-checkpoint"]').count(), 0);

    // promptPlaceholder + 4 个快捷任务按钮；点击预设回填 textarea
    const rrPrompt = page.locator('[data-testid="plugin-sidebar-prompt"]');
    assert.equal(
      await rrPrompt.getAttribute('placeholder'),
      '描述要修复的问题（去模糊 / 去反光 / 老照片修复 / 降噪），或点击下方常用提示词；也可直接写英文/中文修复指令',
      'RealRestorer 应使用 manifest 的 ui.promptPlaceholder',
    );
    assert.equal(await rrPrompt.inputValue(), 'Restore the details and keep the original composition.');
    assert.equal(await page.locator('[data-testid="plugin-sidebar-presets"]').count(), 1, '应显示常用提示词区');
    assert.equal(
      await sidebarActionsBelowPresets(),
      true,
      'RealRestorer 的「开始处理」操作应位于常用提示词下方',
    );
    for (const preset of REALRESTORER_PROMPT_PRESETS) {
      const presetButton = page.locator(`[data-testid="plugin-sidebar-preset-${preset.label}"]`);
      await presetButton.waitFor({ timeout: 5000 });
      // AntD Button 会在两个汉字之间自动插入空格（「降噪」显示为「降 噪」），比较时去掉空白。
      assert.equal((await presetButton.innerText()).replace(/\s+/g, ''), preset.label);
    }
    for (const preset of REALRESTORER_PROMPT_PRESETS) {
      await page.locator(`[data-testid="plugin-sidebar-preset-${preset.label}"]`).click();
      await waitUntil(async () => (await rrPrompt.inputValue()) === preset.prompt, {
        timeout: 5000,
        label: `RealRestorer 快捷任务「${preset.label}」回填提示词`,
      });
      assert.equal(
        await page
          .locator(`[data-testid="plugin-sidebar-preset-${preset.label}"]`)
          .getAttribute('aria-pressed'),
        'true',
        `点击「${preset.label}」后该快捷任务应处于选中态`,
      );
    }
    const rrCustomPrompt = '去掉照片里的反光，保留人物面部细节';
    await rrPrompt.fill(rrCustomPrompt);
    assert.equal(await rrPrompt.inputValue(), rrCustomPrompt);
    await shot('36a-realrestorer-sidebar.png');

    // 安装弹窗：缺 30 项（20 模型 + 9 自定义节点 + 1 工作流）；仅检查不下载，关闭即可
    await page.locator('[data-testid="plugin-sidebar-install-check"]').click();
    const rrInstallDialog = page.locator('[data-testid="plugin-install-dialog"]');
    await rrInstallDialog.waitFor({ timeout: 10000 });
    await page.locator('[data-testid="plugin-install-start-button"]').waitFor({ timeout: 15000 });
    await assertInstallStartButtonInFooter(rrInstallDialog);
    const rrDialogText = await rrInstallDialog.innerText();
    assert.match(rrDialogText, /真实照片修复 RealRestorer/);
    assert.match(rrDialogText, /缺少\s*30\s*项/);
    assert.match(rrDialogText, /自定义节点/);
    assert.match(rrDialogText, /nodes\.py/);
    assert.match(rrDialogText, /9 个自定义节点文件/);
    await shot('36b-realrestorer-install-dialog.png');

    // 新需求（本机 8 GB）：RealRestorer bf16 最低 24 GB / 推荐 40 GB → 主面板与确认框都提示显存不足；
    // 确认框必须带必选勾选，未勾选前「确认下载并安装」禁用，勾选后才可用；只验证不下载（随后取消）。
    const rrApiPlugin = (await apiJson(web.url, '/api/plugins')).find(
      (p) => p.id === REALRESTORER_PLUGIN_ID,
    );
    const rrFit = rrApiPlugin?.hardwareFit ?? null;
    if (rrFit?.status === 'insufficient') {
      assert.match(rrDialogText, /显存不足/);
      assert.match(rrDialogText, /最低 ≥24 GB/);
      assert.match(rrDialogText, /bf16|RealRestorer/);
      const rrNotice = rrInstallDialog.locator('[data-testid="plugin-install-hardware-notice"]');
      await rrNotice.waitFor({ timeout: 5000 });
      const rrNoticeText = await rrNotice.innerText();
      assert.match(rrNoticeText, /显存不足/);
      assert.match(rrNoticeText, /24 GB/);
      assert.match(rrNoticeText, /bf16/);
    }
    await page.locator('[data-testid="plugin-install-start-button"]').click();
    const rrConfirm = page.locator('[data-testid="plugin-install-confirm"]');
    await rrConfirm.waitFor({ timeout: 8000 });
    const rrConfirmText = await rrConfirm.innerText();
    assert.match(rrConfirmText, /30 个缺失文件/);
    assert.match(rrConfirmText, /真实照片修复 RealRestorer/);
    assert.match(rrConfirmText, /nodes\.py/);
    const rrAck = rrConfirm.locator('[data-testid="plugin-install-hardware-ack"]');
    const rrAckPresent = (await rrAck.count()) > 0;
    if (rrAckPresent) {
      assert.notEqual(rrFit?.status, 'recommended', '显存匹配时不应出现显存不足勾选');
      const rrWarning = rrConfirm.locator('[data-testid="plugin-install-hardware-warning"]');
      await rrWarning.waitFor({ timeout: 5000 });
      const rrWarningText = await rrWarning.innerText();
      assert.match(rrWarningText, /显存不足/);
      assert.match(rrWarningText, /当前 8 GB|当前 \d+(\.\d+)? GB/);
      assert.match(rrWarningText, /需要 ≥24 GB/);
      assert.match(rrWarningText, /最低要求 24 GB/);
      assert.match(rrWarningText, /推荐 40 GB/);
      assert.match(rrWarningText, /bf16/);
      const rrAckLabel = await rrAck.evaluate(
        (el) => el.closest('label')?.innerText || el.parentElement?.parentElement?.innerText || '',
      );
      assert.match(rrAckLabel, /我已了解本机显存不足/);
      assert.match(rrAckLabel, /24 GB/);
      assert.equal(
        await page.locator('[data-testid="plugin-install-confirm-start"]:visible').last().isDisabled(),
        true,
        'RealRestorer 显存不足且未勾选确认前，「确认下载并安装」必须禁用',
      );
      await page.waitForTimeout(350);
      await shot('36c-realrestorer-hardware-warning.png');
      assert.equal(await ackInstallHardwareWarningIfPresent(), true);
      await waitUntil(
        async () => !(await page.locator('[data-testid="plugin-install-confirm-start"]:visible').last().isDisabled()),
        { timeout: 5000, label: 'RealRestorer 勾选显存确认后开始安装按钮可用' },
      );
      await shot('36d-realrestorer-hardware-acked.png');
      // 不实际点击安装（约 38.9 GiB 真实模型）；取消确认框
      await page.locator('[data-testid="plugin-install-confirm-cancel"]').click();
      await rrConfirm.waitFor({ state: 'hidden', timeout: 8000 });
    } else {
      if (rrFit) {
        assert.notEqual(
          rrFit.status,
          'insufficient',
          'API 判定 RealRestorer 显存不足时确认框必须出现必选勾选框',
        );
      }
      assert.equal(
        await page.locator('[data-testid="plugin-install-confirm-start"]:visible').last().isDisabled(),
        false,
        '无需显存确认时「确认下载并安装」应可用',
      );
      await page.waitForTimeout(350);
      await shot('36c-realrestorer-hardware-warning.png');
      await page.locator('[data-testid="plugin-install-confirm-cancel"]').click();
      await rrConfirm.waitFor({ state: 'hidden', timeout: 8000 });
    }
    assert.equal(
      await page.locator('[data-testid="plugin-install-confirm"]').count(),
      0,
      '取消 RealRestorer 确认框后不应留下弹窗',
    );
    await page.locator('[data-testid="plugin-install-dialog-close"]').click();
    await rrInstallDialog.waitFor({ state: 'hidden', timeout: 10000 });

    // 退出 RealRestorer 调整 → 回到插件列表（不安装/不运行，不改变已保存文档）
    await page.locator('[data-testid="plugin-sidebar-exit"]').click();
    await rrSidebar.waitFor({ state: 'hidden', timeout: 10000 });
    assert.equal(
      modelServer.requests.some((r) => r.path.startsWith('/moguya-e2e-nodes/')),
      false,
      '未点击下载安装前不应请求任何自定义节点文件（更不应访问 raw.githubusercontent / jsDelivr）',
    );
    assert.equal(
      modelServer.requests.some((r) => r.path.includes('/RealRestorer/RealRestorer/')),
      false,
      'RealRestorer 确认框只验证显存确认与取消流程，不应下载任何模型/Processor 文件',
    );

    // ===================== 15c. 抠图 Qwen-Image（order 8）：安装工作流 → 自动抠图 / 涂抹主体 → RGBA 透明 PNG =====================
    await page.locator('[aria-label="返回项目列表"]').click();
    await page.locator('[data-testid="project-open-image-button"]').waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    await openImageProject();
    await selectImageLayer();

    // 图片图层卡片：具体插件名 + 4 个 tags
    const mattingEntry = page.locator(`[data-testid="image-plugin-${MATTING_PLUGIN_ID}"]`);
    await mattingEntry.waitFor({ timeout: 15000 });
    const mattingEntryText = await mattingEntry.innerText();
    assert.match(mattingEntryText, /抠图 Qwen-Image/);
    for (const tag of MATTING_TAGS) {
      assert.ok(mattingEntryText.includes(tag), `抠图图片图层卡片应显示 tag：${tag}`);
    }
    await mattingEntry.click();
    const mattingSidebar = page.locator('[data-testid="plugin-sidebar"]');
    await mattingSidebar.waitFor({ timeout: 15000 });

    // 3 个共享 Qwen 模型已随物体移除安装；抠图只缺 1 个工作流 → 安装门槛拦截 + 画布底部调整条（遮罩可选）
    await page.locator('[data-testid="plugin-adjust-toolbar"]').waitFor({ timeout: 15000 });
    await page.locator('[data-testid="plugin-sidebar-install-gate"]').waitFor({ timeout: 15000 });
    const mattingGateText = await mattingSidebar.innerText();
    assert.match(mattingGateText, /抠图 Qwen-Image/);
    assert.match(mattingGateText, /缺少 1 项/);
    assert.equal(
      await page.locator('[data-testid="plugin-adjust-run"]').isDisabled(),
      true,
      '抠图未安装完整时开始处理应禁用',
    );
    const mattingInstallCheck = page.locator('[data-testid="plugin-adjust-install-check"]');
    await mattingInstallCheck.waitFor({ timeout: 8000 });
    await shot('36e-matting-install-gate.png');

    // 安装弹窗：抠图只缺 1 个工作流（3 个共享模型复用现有文件）；8 GB 机器必须勾选显存确认后才能下载
    await mattingInstallCheck.click();
    const mattingInstallDialog = page.locator('[data-testid="plugin-install-dialog"]');
    await mattingInstallDialog.waitFor({ timeout: 10000 });
    await page.locator('[data-testid="plugin-install-start-button"]').waitFor({ timeout: 15000 });
    await assertInstallStartButtonInFooter(mattingInstallDialog);
    const mattingDialogText = await mattingInstallDialog.innerText();
    assert.match(mattingDialogText, /抠图 Qwen-Image/);
    assert.match(mattingDialogText, /缺少\s*1\s*项/);
    assert.match(mattingDialogText, /RGBA/);
    assert.match(mattingDialogText, /工作流/);
    assert.doesNotMatch(mattingDialogText, /缺少\s*4\s*项/, '共享 Qwen 模型已安装，抠图只应补工作流');
    await page.waitForTimeout(350);
    await shot('36f-matting-install-dialog.png');
    await page.locator('[data-testid="plugin-install-start-button"]').click();
    await page.locator('[data-testid="plugin-install-confirm"]').waitFor({ timeout: 8000 });
    const mattingAckPresent = await ackInstallHardwareWarningIfPresent();
    if (qwenNeedsAck) {
      assert.equal(
        mattingAckPresent,
        true,
        '抠图（INT8，最低 12 GB）在 8 GB 机器上应要求勾选显存确认后才能安装',
      );
    }
    await page.locator('[data-testid="plugin-install-confirm-start"]:visible').last().click();
    await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/plugins');
        return list.find((p) => p.id === MATTING_PLUGIN_ID)?.installStatus?.installed === true;
      },
      { timeout: 30000, label: '抠图插件安装完成' },
    );
    await page.locator('[data-testid="plugin-install-success"]').waitFor({ timeout: 15000 });
    await shot('36g-matting-install-success.png');
    await page.locator('[data-testid="plugin-install-dialog-close"]').click();
    await mattingInstallDialog.waitFor({ state: 'hidden', timeout: 10000 });
    await waitUntil(
      async () => (await page.locator('[data-testid="plugin-sidebar-install-gate"]').count()) === 0,
      { timeout: 10000, label: '抠图安装完成后侧栏安装入口消失' },
    );
    await waitUntil(
      async () => !(await page.locator('[data-testid="plugin-adjust-run"]').isDisabled()),
      { timeout: 10000, label: '抠图安装完成后开始处理恢复可用' },
    );

    // 安装结果：4 项（3 共享模型 + 1 工作流）已完整；工作流真实写入 user/default/workflows/moguya/
    const mattingInstalled = (await apiJson(web.url, '/api/plugins')).find(
      (p) => p.id === MATTING_PLUGIN_ID,
    );
    assert.equal(mattingInstalled.installStatus.installed, true);
    assert.equal(mattingInstalled.installStatus.missing.length, 0);
    assert.equal(mattingInstalled.installStatus.items.length, 4);
    assert.equal(mattingInstalled.installStatus.missingBytes, 0);
    const mattingInstalledWorkflow = path.join(
      installDir,
      'user',
      'default',
      'workflows',
      'moguya',
      'qwen-image-2.1-matting.api.json',
    );
    assert.equal(
      await fs.readFile(mattingInstalledWorkflow, 'utf-8'),
      await fs.readFile(
        path.join(REPO_ROOT, 'plugins', MATTING_PLUGIN_ID, 'workflows', 'qwen-image-2.1-matting.api.json'),
        'utf-8',
      ),
      '抠图 RGBA 工作流应逐字节复制到 ComfyUI 用户工作流目录',
    );

    // 调整模式：遮罩可选 → 显示笔刷大小 / 清除遮罩 / 遮罩可选 tag；官方默认提示词 + 4 个快捷任务
    await page.locator('[data-testid="plugin-adjust-toolbar"]').waitFor({ timeout: 15000 });
    const mattingToolbar = page.locator('[data-testid="plugin-adjust-toolbar"]');
    const mattingToolbarReadyText = await mattingToolbar.innerText();
    assert.match(mattingToolbarReadyText, /遮罩可选/);
    assert.match(mattingToolbarReadyText, /笔刷大小/, '抠图应显示笔刷大小控制');
    assert.match(mattingToolbarReadyText, /80px/, '抠图默认笔刷大小应为 manifest 的 80px');
    assert.match(mattingToolbarReadyText, /清除遮罩/, '抠图应显示清除遮罩按钮');
    // AntD Slider 不透传 data-testid，按渲染出的 .ant-slider 断言笔刷滑块存在
    assert.equal(await mattingToolbar.locator('.ant-slider').count(), 1, '抠图应显示笔刷大小滑块');
    const mattingSidebarText = await mattingSidebar.innerText();
    assert.match(mattingSidebarText, /抠图 Qwen-Image/);
    assert.match(mattingSidebarText, /抠图/);
    assert.match(mattingSidebarText, /常用提示词/, '抠图提示词按钮区标题应为「常用提示词」');
    assert.doesNotMatch(mattingSidebarText, /快捷任务/, '界面不再使用「快捷任务」文案');
    assert.doesNotMatch(mattingSidebarText, /高级参数|Checkpoint|Denoise/, '抠图无高级参数');
    assert.equal(await page.locator('[data-testid="plugin-sidebar-checkpoint"]').count(), 0);
    const mattingPrompt = page.locator('[data-testid="plugin-sidebar-prompt"]');
    assert.equal(
      await mattingPrompt.inputValue(),
      MATTING_DEFAULT_PROMPT,
      '抠图应带出官方背景移除默认提示词',
    );
    assert.equal(await page.locator('[data-testid="plugin-sidebar-presets"]').count(), 1, '应显示快捷任务区');
    assert.equal(
      await page.locator('[data-testid="plugin-sidebar-run"]').count(),
      1,
      '抠图的「开始处理」应同样显示在右侧栏常用提示词下方',
    );
    assert.equal(
      await page.locator('[data-testid="plugin-sidebar-run"]').isDisabled(),
      false,
      '抠图已安装且遮罩可选，侧栏开始处理应可用',
    );
    assert.equal(
      await sidebarActionsBelowPresets(),
      true,
      '抠图的开始处理操作应位于常用提示词按钮区下方',
    );
    for (const preset of MATTING_PROMPT_PRESETS) {
      const presetButton = page.locator(`[data-testid="plugin-sidebar-preset-${preset.label}"]`);
      await presetButton.waitFor({ timeout: 5000 });
      assert.equal((await presetButton.innerText()).replace(/\s+/g, ''), preset.label);
    }
    await page.locator('[data-testid="plugin-sidebar-preset-保留人物"]').click();
    await waitUntil(
      async () => (await mattingPrompt.inputValue()) === MATTING_PROMPT_PRESETS[1].prompt,
      { timeout: 5000, label: '抠图快捷任务「保留人物」回填提示词' },
    );
    await page.locator('[data-testid="plugin-sidebar-preset-自动抠图"]').click();
    await waitUntil(
      async () => (await mattingPrompt.inputValue()) === MATTING_DEFAULT_PROMPT,
      { timeout: 5000, label: '抠图快捷任务「自动抠图」回填官方提示词' },
    );
    await shot('36h-matting-sidebar-brush.png');

    // ---- 自动抠图（无遮罩）：mock ComfyUI 返回 RGBA 透明 PNG（420×320，右侧 25% 透明） ----
    comfyMock.setOutputImage(
      await makeTransparentImageBuffer({ width: 420, height: 320, color: '#e04466', transparentFrom: 0.75 }),
    );
    const mattingAutoCallsBefore = comfyMock.state.promptCalls.length;
    const mattingAutoUploadsBefore = comfyMock.state.uploads.length;
    await page.locator('[data-testid="plugin-adjust-run"]').click();
    await page.locator('[data-testid="plugin-result-preview"]').waitFor({ timeout: 60000 });
    assert.equal(comfyMock.state.promptCalls.length, mattingAutoCallsBefore + 1);
    assert.equal(
      comfyMock.state.uploads.length,
      mattingAutoUploadsBefore + 1,
      '自动抠图只上传 1 张原图（无 mask 文件）',
    );
    const mattingAutoCall = comfyMock.state.promptCalls[mattingAutoCallsBefore].workflow;
    const mattingAutoUpload = comfyMock.state.uploads[mattingAutoUploadsBefore];
    assert.equal(Object.keys(mattingAutoCall).length, 9, '抠图应为 9 节点官方背景移除工作流');
    assert.equal(mattingAutoCall['1'].class_type, 'UNETLoader');
    assert.equal(mattingAutoCall['1'].inputs.unet_name, 'qwen_image_2.1_int8_convrot.safetensors');
    assert.equal(mattingAutoCall['2'].class_type, 'CLIPLoader');
    assert.equal(mattingAutoCall['2'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors');
    assert.equal(mattingAutoCall['2'].inputs.type, 'qwen_image');
    assert.equal(mattingAutoCall['3'].class_type, 'VAELoader');
    assert.equal(mattingAutoCall['3'].inputs.vae_name, 'qwen_image_2.1_vae_bf16.safetensors');
    assert.equal(mattingAutoCall['4'].class_type, 'QwenImage21Cache');
    assert.deepEqual(mattingAutoCall['4'].inputs.model, ['1', 0]);
    assert.equal(mattingAutoCall['5'].class_type, 'LoadImage');
    assert.equal(mattingAutoCall['5'].inputs.image, mattingAutoUpload.filename);
    assert.equal(mattingAutoCall['6'].class_type, 'TextEncodeQwenImage21');
    assert.equal(
      mattingAutoCall['6'].inputs.prompt,
      MATTING_DEFAULT_PROMPT,
      '自动抠图应原样送入官方提示词',
    );
    assert.equal(mattingAutoCall['6'].inputs.prompt.includes('outlined in red'), false);
    assert.equal(mattingAutoCall['6'].inputs.prompt.includes(MATTING_PRESERVE_PROMPT), false);
    assert.equal(mattingAutoCall['6'].inputs.prompt.includes(MATTING_PROMPT_SUFFIX), false);
    assert.equal(mattingAutoCall['6'].inputs.resolution, 0);
    assert.deepEqual(mattingAutoCall['6'].inputs['images.image_1'], ['5', 0]);
    assert.deepEqual(mattingAutoCall['6'].inputs.vae, ['3', 0]);
    assert.equal(mattingAutoCall['7'].class_type, 'KSampler');
    assert.equal(mattingAutoCall['7'].inputs.sampler_name, 'euler');
    assert.equal(mattingAutoCall['7'].inputs.scheduler, 'simple');
    assert.equal(mattingAutoCall['7'].inputs.steps, 25, '默认 25 步（非 6 步蒸馏）');
    assert.equal(mattingAutoCall['7'].inputs.cfg, 1);
    assert.equal(mattingAutoCall['7'].inputs.denoise, 1);
    assert.equal(mattingAutoCall['7'].inputs.seed, 42, '默认 seed 42');
    assert.equal(mattingAutoCall['8'].class_type, 'VAEDecode');
    assert.deepEqual(mattingAutoCall['8'].inputs.samples, ['7', 0]);
    assert.equal(mattingAutoCall['9'].class_type, 'SaveImageAdvanced');
    assert.equal(mattingAutoCall['9'].inputs.filename_prefix, 'moguya_qwen_matting');
    assert.equal(mattingAutoCall['9'].inputs.format, 'png');
    assert.equal(mattingAutoCall['9'].inputs['format.bit_depth'], '8-bit');
    assert.equal(mattingAutoCall['9'].inputs['format.channels'], 'RGBA (4 channels)');
    assert.equal(mattingAutoCall['9'].inputs['format.input_color_space'], 'sRGB');
    assert.equal(JSON.stringify(mattingAutoCall).includes('mask_name'), false);
    assert.equal(
      Object.values(mattingAutoCall).some((n) => /LoraLoader|ManualSigmas/.test(String(n.class_type))),
      false,
      '抠图不使用 6 步 LoRA / 蒸馏采样器',
    );
    assert.equal(mattingAutoUpload.field, 'image');
    assert.equal(String(mattingAutoUpload.filename).includes('mask'), false);
    assert.equal(
      comfyMock.state.uploads.slice(mattingAutoUploadsBefore).some((file) => file.field === 'mask'),
      false,
      '自动抠图不应上传 mask 文件',
    );
    assert.equal(
      await countRedPixels(mattingAutoUpload.buffer),
      0,
      '自动抠图上传原图不应有红轮廓',
    );
    // 结果未应用前：画布应直接显示抠图结果（原图层隐藏，RGBA 透明区域显示棋盘格），而不是透出原图
    const autoPreviewBox = await page
      .locator('[data-testid="plugin-result-preview"]')
      .boundingBox();
    assert.ok(
      autoPreviewBox && autoPreviewBox.width > 100 && autoPreviewBox.height > 100,
      '抠图结果预览应有可见尺寸',
    );
    const autoOpaquePixel = await screenshotPixel(
      autoPreviewBox.x + autoPreviewBox.width * 0.2,
      autoPreviewBox.y + autoPreviewBox.height * 0.5,
    );
    nearColor(autoOpaquePixel, { r: 224, g: 68, b: 102 }, 10);
    const autoTransparentPixel = await screenshotPixel(
      autoPreviewBox.x + autoPreviewBox.width * 0.9,
      autoPreviewBox.y + autoPreviewBox.height * 0.5,
    );
    assert.ok(
      Math.max(autoTransparentPixel.r, autoTransparentPixel.g, autoTransparentPixel.b) -
        Math.min(autoTransparentPixel.r, autoTransparentPixel.g, autoTransparentPixel.b) <=
        12 &&
        autoTransparentPixel.r <= 70,
      `未应用前透明区域应显示棋盘格而非原图蓝色：${JSON.stringify(autoTransparentPixel)}`,
    );
    assert.equal(
      await page.locator('[data-testid="plugin-sidebar-apply"]').count(),
      1,
      '结果就绪后常用提示词下方应出现「应用结果」',
    );
    assert.equal(
      await page.locator('[data-testid="plugin-sidebar-discard"]').count(),
      1,
      '结果就绪后常用提示词下方应出现「取消结果」',
    );
    await shot('36i-matting-auto-result.png');

    // 取消结果：预览消失，原图恢复（结果粉色/棋盘格都不再显示）
    await page.locator('[data-testid="plugin-sidebar-discard"]').click();
    await page.locator('[data-testid="plugin-result-preview"]').waitFor({ state: 'hidden', timeout: 10000 });
    await waitUntil(
      async () => !(await page.locator('[data-testid="plugin-sidebar-run"]').isDisabled()),
      { timeout: 5000, label: '取消抠图结果后恢复可处理状态' },
    );
    const restoredLeft = await screenshotPixel(
      autoPreviewBox.x + autoPreviewBox.width * 0.2,
      autoPreviewBox.y + autoPreviewBox.height * 0.5,
    );
    const restoredRight = await screenshotPixel(
      autoPreviewBox.x + autoPreviewBox.width * 0.9,
      autoPreviewBox.y + autoPreviewBox.height * 0.5,
    );
    nearColor(restoredLeft, { r: 51, g: 85, b: 119 }, 8);
    nearColor(restoredRight, { r: 51, g: 85, b: 119 }, 8);
    assert.equal(
      await page.locator('[data-testid="plugin-sidebar-apply"]').count(),
      0,
      '取消结果后应用按钮应隐藏',
    );
    await shot('36i2-matting-auto-cancelled.png');

    // 再次运行（使用常用提示词下方的侧栏「开始处理」）→ 应用自动抠图结果：
    // 保存文档中的图片应为 RGBA、仍含透明像素，且 preserveSize 回贴 800×600
    await page.locator('[data-testid="plugin-sidebar-run"]').click();
    await page.locator('[data-testid="plugin-result-preview"]').waitFor({ timeout: 60000 });
    await page.locator('[data-testid="plugin-sidebar-apply"]').click();
    await page.locator('[data-testid="plugin-sidebar"]').waitFor({ state: 'hidden', timeout: 10000 });
    await page.getByText('已应用处理结果').waitFor({ timeout: 8000 });
    const mattingAutoSaved = await waitForSavedRgbaImage('自动抠图 RGBA 结果写入保存文档');
    assert.equal(mattingAutoSaved.meta.format, 'png');
    assert.equal(mattingAutoSaved.meta.hasAlpha, true, '自动抠图保存结果应保留 alpha');
    assert.equal(mattingAutoSaved.meta.channels, 4);
    assert.deepEqual(
      { w: mattingAutoSaved.meta.width, h: mattingAutoSaved.meta.height },
      { w: SAMPLE_W, h: SAMPLE_H },
      'preserveSize：420×320 的 RGBA 输出应缩回原图 800×600',
    );
    const mattingAutoAlphaAt = (x, y) => {
      const rgba = mattingAutoSaved.rgba;
      return rgba.data[(y * rgba.info.width + x) * 4 + 3];
    };
    assert.equal(mattingAutoAlphaAt(20, 300), 255, '自动抠图结果左侧不透明区域 alpha 应为 255');
    assert.equal(mattingAutoAlphaAt(790, 300), 0, '自动抠图结果右侧透明区域 alpha 应为 0');
    await shot('36j-matting-auto-applied.png');
    await waitToastsGone(page);

    // ---- 涂抹主体（paint-guided）：新项目 → 涂抹 → 宿主红轮廓 + outlined in red 约束 → 仍输出透明 RGBA ----
    await page.locator('[aria-label="返回项目列表"]').click();
    await page.locator('[data-testid="project-open-image-button"]').waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    await openImageProject();
    await enterImagePlugin(MATTING_PLUGIN_ID);
    await page.locator('[data-testid="plugin-adjust-toolbar"]').waitFor({ timeout: 15000 });
    const mattingOverlay = page.locator('[data-testid="plugin-mask-overlay"]');
    await mattingOverlay.waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    const mattingOverlayBox = await mattingOverlay.boundingBox();
    assert.ok(
      mattingOverlayBox && mattingOverlayBox.width > 100 && mattingOverlayBox.height > 100,
      '抠图遮罩 overlay 应可见且有尺寸',
    );
    await page.mouse.move(
      mattingOverlayBox.x + mattingOverlayBox.width * 0.3,
      mattingOverlayBox.y + mattingOverlayBox.height * 0.45,
    );
    await page.mouse.down();
    await page.mouse.move(
      mattingOverlayBox.x + mattingOverlayBox.width * 0.7,
      mattingOverlayBox.y + mattingOverlayBox.height * 0.5,
      { steps: 12 },
    );
    await page.mouse.move(
      mattingOverlayBox.x + mattingOverlayBox.width * 0.7,
      mattingOverlayBox.y + mattingOverlayBox.height * 0.56,
      { steps: 4 },
    );
    await page.mouse.up();
    await page.waitForTimeout(350);
    const mattingMaskTag = page.locator('[data-testid="plugin-adjust-mask-tag"]');
    await mattingMaskTag.waitFor({ timeout: 5000 });
    assert.equal((await mattingMaskTag.innerText()).trim(), '已涂抹遮罩');
    const mattingToolbarMasked = await page.locator('[data-testid="plugin-adjust-toolbar"]').innerText();
    assert.ok(
      mattingToolbarMasked.indexOf('遮罩可选') < mattingToolbarMasked.indexOf('已涂抹遮罩'),
      '「已涂抹遮罩」应显示在「遮罩可选」之后',
    );
    await shot('36k-matting-masked.png');

    const mattingPaintCallsBefore = comfyMock.state.promptCalls.length;
    const mattingPaintUploadsBefore = comfyMock.state.uploads.length;
    await page.locator('[data-testid="plugin-adjust-run"]').click();
    await page.locator('[data-testid="plugin-result-preview"]').waitFor({ timeout: 60000 });
    assert.equal(comfyMock.state.promptCalls.length, mattingPaintCallsBefore + 1);
    assert.equal(
      comfyMock.state.uploads.length,
      mattingPaintUploadsBefore + 1,
      '涂抹主体运行仍只上传 1 张（红轮廓已画进图片），不单独上传 mask',
    );
    const mattingPaintCall = comfyMock.state.promptCalls[mattingPaintCallsBefore].workflow;
    const mattingPaintUpload = comfyMock.state.uploads[mattingPaintUploadsBefore];
    assert.equal(Object.keys(mattingPaintCall).length, 9);
    assert.equal(mattingPaintUpload.field, 'image');
    assert.equal(String(mattingPaintUpload.filename).includes('mask'), false);
    assert.equal(
      comfyMock.state.uploads.slice(mattingPaintUploadsBefore).some((file) => file.field === 'mask'),
      false,
      '宿主已把遮罩消费为图片上的红轮廓，不应上传 mask 文件',
    );
    const mattingPaintPrompt = mattingPaintCall['6'].inputs.prompt;
    assert.ok(mattingPaintPrompt.startsWith(MATTING_DEFAULT_PROMPT), '遮罩运行应保留官方提示词');
    assert.ok(mattingPaintPrompt.endsWith(MATTING_PROMPT_SUFFIX), '遮罩运行应以透明背景约束结尾');
    assert.equal(
      mattingPaintPrompt.split(MATTING_PROMPT_SUFFIX).length - 1,
      1,
      'promptSuffix 只应出现一次',
    );
    assert.ok(mattingPaintPrompt.includes(MATTING_PRESERVE_PROMPT), '应追加只保留红框内主体的约束');
    assert.ok(
      mattingPaintPrompt.indexOf(MATTING_PRESERVE_PROMPT) <
        mattingPaintPrompt.indexOf(MATTING_PROMPT_SUFFIX),
      'preservePrompt 应在 promptSuffix 之前',
    );
    assert.match(mattingPaintPrompt, /outlined in red/i);
    assert.equal(
      mattingPaintPrompt,
      `${MATTING_DEFAULT_PROMPT} ${MATTING_PRESERVE_PROMPT} ${MATTING_PROMPT_SUFFIX}`,
      '涂抹主体提示词应为「默认指令 + preservePrompt + promptSuffix」',
    );
    assert.equal(mattingPaintCall['5'].inputs.image, mattingPaintUpload.filename);
    assert.equal(JSON.stringify(mattingPaintCall).includes('mask_name'), false);
    assert.equal(JSON.stringify(mattingPaintCall).includes('LoadImageMask'), false);
    assert.equal(mattingPaintCall['9'].inputs['format.channels'], 'RGBA (4 channels)');
    const mattingPaintRedCount = await countRedPixels(mattingPaintUpload.buffer);
    assert.ok(
      mattingPaintRedCount > 50,
      `涂抹主体后上传的图片应包含宿主绘制的纯红轮廓（实际纯红像素 ${mattingPaintRedCount}）`,
    );
    // 遮罩内部（左上角远离笔画处）保持原图颜色 #335577
    const mattingPaintRgba = await sharp(mattingPaintUpload.buffer)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const mtPaintPixelAt = (x, y) => {
      const p = (y * mattingPaintRgba.info.width + x) * 4;
      return [
        mattingPaintRgba.data[p],
        mattingPaintRgba.data[p + 1],
        mattingPaintRgba.data[p + 2],
        mattingPaintRgba.data[p + 3],
      ];
    };
    assert.deepEqual(mtPaintPixelAt(4, 4), [51, 85, 119, 255], '轮廓外/遮罩外区域应保持原图颜色');
    assert.ok(
      mattingPaintRgba.info.channels >= 3,
      '带红轮廓的上传图片应至少为 RGB/RGBA PNG',
    );
    const paintPreviewBox = await page
      .locator('[data-testid="plugin-result-preview"]')
      .boundingBox();
    assert.ok(paintPreviewBox && paintPreviewBox.width > 100, '涂抹主体结果预览应有可见尺寸');
    const paintOpaquePixel = await screenshotPixel(
      paintPreviewBox.x + paintPreviewBox.width * 0.2,
      paintPreviewBox.y + paintPreviewBox.height * 0.5,
    );
    nearColor(paintOpaquePixel, { r: 224, g: 68, b: 102 }, 10);
    const paintTransparentPixel = await screenshotPixel(
      paintPreviewBox.x + paintPreviewBox.width * 0.9,
      paintPreviewBox.y + paintPreviewBox.height * 0.5,
    );
    assert.ok(
      Math.max(paintTransparentPixel.r, paintTransparentPixel.g, paintTransparentPixel.b) -
        Math.min(paintTransparentPixel.r, paintTransparentPixel.g, paintTransparentPixel.b) <=
        12 &&
        paintTransparentPixel.r <= 70,
      `涂抹主体未应用前透明区域应显示棋盘格而非原图蓝色：${JSON.stringify(paintTransparentPixel)}`,
    );
    await shot('36l-matting-paint-result.png');

    // 应用涂抹主体结果：保存后仍为带透明像素的 RGBA PNG，尺寸回贴 800×600
    await page.locator('[data-testid="plugin-adjust-apply"]').click();
    await page.locator('[data-testid="plugin-sidebar"]').waitFor({ state: 'hidden', timeout: 10000 });
    await page.getByText('已应用处理结果').waitFor({ timeout: 8000 });
    const mattingPaintSaved = await waitForSavedRgbaImage('涂抹主体 RGBA 结果写入保存文档');
    assert.equal(mattingPaintSaved.meta.hasAlpha, true, '涂抹主体保存结果应保留 alpha');
    assert.equal(mattingPaintSaved.meta.channels, 4);
    assert.deepEqual(
      { w: mattingPaintSaved.meta.width, h: mattingPaintSaved.meta.height },
      { w: SAMPLE_W, h: SAMPLE_H },
      'preserveSize：涂抹主体结果仍应回贴原图 800×600',
    );
    const mattingPaintAlphaAt = (x, y) => {
      const rgba = mattingPaintSaved.rgba;
      return rgba.data[(y * rgba.info.width + x) * 4 + 3];
    };
    assert.equal(mattingPaintAlphaAt(20, 300), 255, '涂抹主体结果左侧不透明区域 alpha 应为 255');
    assert.equal(mattingPaintAlphaAt(790, 300), 0, '涂抹主体结果右侧透明区域 alpha 应为 0');
    await shot('36m-matting-paint-applied.png');
    await waitToastsGone(page);
    // 恢复 mock ComfyUI 的默认输出（后续封面检查不再依赖）
    comfyMock.setOutputImage(await makeImageBuffer({ width: 420, height: 320, color: COMFY_COLOR }));

    // ===================== 16. 项目列表封面随最新画布更新（缩略图 640；T2I 后 1024×720 → 640×450） =====================
    // 按 T2I 项目 id 定位封面（其后抠图 Qwen-Image 段落会再创建更新的项目，不能假设 list[0] 仍是 T2I 项目）
    assert.ok(genSaved.projectId, '应记录提示词画图所在项目 id');
    await waitUntil(
      async () => {
        const list = await apiJson(web.url, '/api/image-projects');
        const project = list.find((p) => p.id === genSaved.projectId);
        if (!project || !project.cover_url || project.cover_url === coverBeforeGenUrl) return false;
        return true;
      },
      { timeout: 12000, label: '提示词画图后封面 URL 更新' },
    );
    await page.waitForTimeout(1000);
    await page.locator('[aria-label="返回项目列表"]').click();
    await page.locator('[data-testid="project-open-image-button"]').waitFor({ timeout: 15000 });
    await page.waitForTimeout(800);
    const finalList = await apiJson(web.url, '/api/image-projects');
    assert.ok(finalList.length >= 4, '应有多个项目记录');
    const finalProject = finalList.find((p) => p.id === genSaved.projectId);
    assert.ok(finalProject, '应能在项目列表中找到提示词画图项目');
    assert.ok(finalProject.cover_url, '最终项目应有封面');
    const coverAfterGen = await coverCenterPixel(finalProject.cover_url);
    assert.deepEqual({ w: coverAfterGen.width, h: coverAfterGen.height }, { w: 640, h: 450 }, '封面最长边 640，随画布变为 640×450');
    nearColor(
      { r: coverAfterGen.pixel[0], g: coverAfterGen.pixel[1], b: coverAfterGen.pixel[2] },
      { r: 204, g: 119, b: 51 },
      8,
    );
    assert.notEqual(finalProject.cover_url, coverBeforeGenUrl, '封面版本应更新，列表不显示旧截图');
    const listCover = page.locator('[data-testid="project-card-cover"]').first();
    await listCover.waitFor({ timeout: 8000 });
    const listCoverBg = await listCover.evaluate((el) => getComputedStyle(el).backgroundImage);
    assert.match(listCoverBg, /\/cover\?v=/, '项目列表卡片应显示最新封面背景图（非占位图标）');
    assert.notEqual(listCoverBg, 'none');
    assert.equal(await listCover.locator('.anticon-picture').count(), 0, '有封面时不再显示占位图标');
    await shot('37-list-cover-updated.png');

    // ===================== 18. 首页卡片重设计：静止只有封面；悬停才出现标题/尺寸日期/更多操作；重命名/删除仍可用 =====================
    assert.deepEqual(
      (await page.locator('header button').allInnerTexts()).map((t) => t.replace(/\s/g, '')),
      ['新建', '打开图片', '插件管理', '配置'],
      '返回首页后顶栏顺序仍为：新建 / 打开图片 / 插件管理 / 配置',
    );
    assert.equal(
      await page.locator('header').getByText('刷新', { exact: true }).count(),
      0,
      '返回首页后仍不显示刷新按钮',
    );
    const projectCards = page.locator('[data-testid="project-card"]');
    await projectCards.first().waitFor({ timeout: 10000 });
    assert.equal(await projectCards.count(), finalList.length, '每个项目对应一张封面卡片');
    assert.equal(await page.locator('.ant-card').count(), 0, '卡片已不再使用 AntD Card 旧结构');
    assert.equal(await page.locator('.ant-card-actions').count(), 0, '卡片底部「打开/重命名/更多」操作栏应已移除');
    // 鼠标移开卡片，等过渡结束后确认静止态不显示任何文字/操作（第一眼只有封面）
    await page.mouse.move(1400, 985);
    await page.waitForTimeout(400);
    const firstCard = projectCards.first();
    const firstProjectId = await firstCard.getAttribute('data-project-id');
    const firstProjectName = await firstCard.getAttribute('data-project-name');
    assert.ok(firstProjectId && firstProjectName, '卡片应带项目 id 与名称数据');
    assert.equal(
      await firstCard.locator('[data-testid="project-card-info"]').evaluate((el) => getComputedStyle(el).opacity),
      '0',
      '静止状态不应显示项目名称/尺寸/日期',
    );
    assert.equal(
      await firstCard.locator('[data-testid="project-card-actions"]').evaluate((el) => getComputedStyle(el).opacity),
      '0',
      '静止状态不应显示更多操作按钮',
    );
    assert.equal(
      await firstCard.locator('[data-testid="project-card-actions"]').evaluate((el) => getComputedStyle(el).pointerEvents),
      'none',
      '静止时隐藏的更多操作区不应拦截封面点击',
    );
    assert.equal(
      await firstCard.locator('[data-testid="project-card-open"]').getAttribute('aria-label'),
      `打开项目：${firstProjectName}（${finalList.find((p) => p.id === firstProjectId)?.doc_width} × ${finalList.find((p) => p.id === firstProjectId)?.doc_height}）`,
      '封面按钮应有可读的无障碍名称（含项目名与尺寸）',
    );
    await shot('38-project-cards-rest.png');

    // 悬停：渐显标题、尺寸日期与右上角更多操作
    await firstCard.hover();
    await page.waitForTimeout(400);
    assert.equal(
      await firstCard.locator('[data-testid="project-card-info"]').evaluate((el) => getComputedStyle(el).opacity),
      '1',
      '悬停应显示项目信息',
    );
    assert.equal(
      await firstCard.locator('[data-testid="project-card-actions"]').evaluate((el) => getComputedStyle(el).opacity),
      '1',
      '悬停应显示更多操作按钮',
    );
    assert.equal(
      await firstCard.locator('[data-testid="project-card-actions"]').evaluate((el) => getComputedStyle(el).pointerEvents),
      'auto',
      '悬停时更多操作按钮应可点击',
    );
    assert.equal(
      (await firstCard.locator('[data-testid="project-card-title"]').innerText()).trim(),
      firstProjectName,
      '悬停显示的标题应与项目名一致',
    );
    assert.match(
      await firstCard.locator('[data-testid="project-card-meta"]').innerText(),
      /^\d+\s*×\s*\d+\s*·\s*\d{4}-\d{2}-\d{2}$/,
      '悬停显示的尺寸日期格式应简洁（尺寸 · 日期）',
    );
    await shot('38b-project-cards-hover.png');

    // 更多操作菜单：重命名（验证改名后卡片标题/API 同步）
    await firstCard.locator('[data-testid="project-card-menu"]').click();
    await page.locator('[data-testid="project-card-rename"]').waitFor({ timeout: 5000 });
    await page.waitForTimeout(350);
    await shot('38c-project-cards-menu.png');
    await page.locator('[data-testid="project-card-rename"]').click();
    const renameModal = page.locator('.ant-modal:visible');
    await renameModal.waitFor({ timeout: 8000 });
    await renameModal.locator('input').first().fill('端到端重命名项目');
    await renameModal.getByRole('button', { name: /保\s*存/ }).click();
    await renameModal.waitFor({ state: 'hidden', timeout: 10000 });
    await waitToastsGone(page);
    await waitUntil(
      async () => (await firstCard.getAttribute('data-project-name')) === '端到端重命名项目',
      { timeout: 10000, label: '重命名后卡片数据更新' },
    );
    const renamedProjects = await apiJson(web.url, '/api/image-projects');
    assert.equal(
      renamedProjects.find((p) => p.id === firstProjectId)?.name,
      '端到端重命名项目',
      '重命名应持久化到项目 API',
    );
    await firstCard.hover();
    await page.waitForTimeout(350);
    assert.equal(
      (await firstCard.locator('[data-testid="project-card-title"]').innerText()).trim(),
      '端到端重命名项目',
      '重命名后卡片悬停标题应更新',
    );
    await shot('38d-project-card-renamed.png');

    // 更多操作菜单：删除（确认后从列表/API 移除）
    const countBeforeDelete = (await apiJson(web.url, '/api/image-projects')).length;
    await firstCard.locator('[data-testid="project-card-menu"]').click();
    await page.locator('[data-testid="project-card-delete"]').waitFor({ timeout: 5000 });
    await page.locator('[data-testid="project-card-delete"]').click();
    const deleteConfirm = page.locator('.ant-modal-confirm:visible');
    await deleteConfirm.waitFor({ timeout: 8000 });
    await page.waitForTimeout(350);
    await shot('38e-project-card-delete-confirm.png');
    await deleteConfirm.locator('.ant-btn-dangerous').click();
    await waitUntil(
      async () => (await apiJson(web.url, '/api/image-projects')).length === countBeforeDelete - 1,
      { timeout: 10000, label: '删除项目后 API 列表减少' },
    );
    await waitUntil(async () => (await projectCards.count()) === countBeforeDelete - 1, {
      timeout: 10000,
      label: '删除项目后卡片数量减少',
    });
    assert.equal(await page.locator(`[data-project-id="${firstProjectId}"]`).count(), 0, '已删除项目的卡片应消失');
    await waitToastsGone(page);
    await page.mouse.move(1400, 985);
    await page.waitForTimeout(300);
    await shot('39-project-cards-after-delete.png');

    assert.deepEqual(pageErrors, [], `页面出现未捕获异常：${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `控制台出现 error：${consoleErrors.join('; ')}`);

    console.log('E2E PASS');
    console.log('  ✓ 八个具体定向插件（物体移除 Qwen-Image / 局部重绘 SD 1.5 / 局部重绘 FLUX.1 / 提示词修图 Qwen-Image / 扩图 Qwen-Image / 文生图 Qwen-Image / 真实照片修复 RealRestorer / 抠图 Qwen-Image）；首页插件下拉完全隐藏、顶栏「新建 / 打开图片 / 插件管理 / 配置」（无刷新；新建与打开图片同为主按钮）');
    console.log('  ✓ 安装流程：未填安装目录引导 → 本地配置 → 缺 6 项 → 确认下载 → 校验/复制 → 安装完整/已就绪');
    console.log('  ✓ 安装目录即时检查：非 ComfyUI 目录显示无效原因 → 带 models/+main.py 的目录显示绿色勾；Web 模式无浏览目录按钮');
    console.log('  ✓ 无遮罩：17 节点 6 步工作流，默认提示词无后缀、无红色轮廓、不传 mask');
    console.log('  ✓ 涂抹遮罩：宿主红轮廓（gap 2 / width 3）+ 后缀；只上传 1 张轮廓图；应用保存后像素/尺寸正确');
    console.log('  ✓ 模型缺失时：右侧栏不显示长错误，改显示「安装检查」入口；开始处理禁用；画布内弹窗直接完成安装后恢复');
    console.log('  ✓ Web 导出：浏览器下载并明确提示文件名/下载栏位置；右侧栏/调整条 tag 次序、图标退出、Checkpoint 隐藏');
    console.log('  ✓ 局部重绘 SD 1.5：安装 1 Checkpoint+工作流 → 必须遮罩 → 9 节点固定 Checkpoint 工作流 → 应用');
    console.log('  ✓ 缩小画布：按钮紧邻「适合画布」之前；20%–90%/5% 滑块 + 宽高/比例输入 + 等比切换联动；图片/文字同步缩放；保存与撤销重做');
    console.log('  ✓ 插件列表：未安装显示「安装」→ 详情并滚到安装检查；安装后才出现启用开关；列表说明隐藏；右侧栏「插件」、临时隐藏抠图/转矢量');
    console.log('  ✓ 自动保存：编辑后自动写回；顶部状态为灰字精简（自动保存 / 保存中… / 已保存 HH:mm / 保存失败，点击重试），整体位于居中 fit 按钮后面；立即返回前 flush；重新进入项目恢复图层；周期自动保存');
    console.log('  ✓ 局部重绘 FLUX.1：安装 5 模型/LoRA+工作流 → 必须遮罩 → 14 节点官方 fill 工作流 + ObjectRemoval LoRA → 应用');
    console.log('  ✓ 提示词修图：仅补 16 节点工作流；无遮罩/无笔刷/无高级参数；底部不再显示仅一个按钮的调整条，开始处理/应用结果在右侧栏；无缩回原尺寸开关/说明文字；提示词原样送入 + apply');
    console.log('  ✓ 侧边栏插件入口：悬停不显示 popover/Tooltip；插件详细配置也不再显示保持原图尺寸开关（前端固定 preserveSize:true）');
    console.log('  ✓ 扩图：Outpaint 6 步 LoRA 安装 → 画布橙色扩图框（可拖拽/缩放、可到画布外、无旋转；隐藏普通选择/resize 框）+ 右侧栏配置（扩图到画布/向外扩 20%/场景）；合成 (128,128,128) 灰底画布（960×720）+ Scene；17 节点；新图层/扩展画布/原图层平移');
    console.log('  ✓ 顶栏交互模式：鼠标（图层选择）/手形（平移）单选 segment（图标垂直居中）；手形拖拽平移；中键按住临时平移、释放恢复；平移时扩图框随视野移动、目标尺寸不变');
    console.log('  ✓ 缩放与居中：鼠标滚轮、触控板双指 pinch（ctrl+wheel）均缩放画布；segment 后独立居中 fit 按钮（FullscreenExitOutlined），已居中 fit 时隐藏；原始图片/文件菜单按钮隐藏、代码留底；删除「暂无漫剧项目」保存到素材按钮及相关代码');
    console.log('  ✓ 提示词画图：未选图片/选图片都在「插件」列表显示入口卡片（不直接展开）→ 点击卡片在右侧栏进入细节（安装门槛/1K/2K/3K + 7 比例/等于画布）→ 14 节点 T2I（EmptyLatentImage 1024×576、1×1 占位图）→ 新图层 → 退出细节回列表');
    console.log('  ✓ 真实照片修复 RealRestorer：卡片 4 tags（去模糊/去反光/老照片修复/降噪）→ 右侧栏「常用提示词」+ 4 个常用提示词按钮点击回填 textarea → 无画布底部调整条（开始/应用/取消在常用提示词下方）→ 安装弹窗缺 30 项（20 模型 + 9 自定义节点文件 + 1 工作流，节点 URL 全走本地 mock，无外部请求）');
    console.log('  ✓ 抠图 Qwen-Image：卡片 4 tags（抠图/透明背景/主体提取/Qwen-Image 2.1）→ 3 个共享模型复用、安装弹窗只缺 1 个 RGBA 工作流（8 GB 勾选显存确认）→ 安装完成 items=4、工作流落盘 → 笔刷/清除遮罩（遮罩可选）+「常用提示词」4 个按钮 + 下方开始处理 → 自动抠图：官方提示词原样、上传原图无红轮廓、9 节点（TextEncodeQwenImage21 resolution=0 → KSampler 25 步 → SaveImageAdvanced RGBA）→ 未应用前直接预览 RGBA 结果（原图层隐藏、透明区棋盘格、截图像素验证）→ 取消恢复原图 → 再次运行并应用，保存结果仍带 alpha/透明像素且 800×600 → 涂抹主体：宿主纯红轮廓 + outlined in red 两段约束、不上传 mask、仍输出透明 RGBA');
    console.log('  ✓ 本地显卡：首页/项目列表不显示显卡状态条（用户要求移除）→ 设置「本地显卡」面板（名称/总显存/空闲显存/驱动/来源/刷新 + 8 插件量化与显存适配表）→ 插件列表显存适配徽标 + 详情量化/最低/推荐/适配信息 → 安装面板顶部提示');
    console.log('  ✓ 安装前显存确认：8 GB 机器上 Qwen 系列（含抠图）/FLUX/RealRestorer 确认框显示显存不足警告与必选勾选框，未勾选「确认下载并安装」禁用，勾选后放行；SD 1.5（推荐 6 GB）匹配、无需勾选；RealRestorer 仅验证不下载并截图 36c-realrestorer-hardware-warning.png；抠图按 12/16 GB 校验后实际安装工作流');
    console.log('  ✓ 项目列表封面：图片创建时即有封面；Qwen/扩图/画图自动保存后封面自动更新（640 长边缩略图、最新画布内容、URL 版本更新、卡片显示最新图）');
    console.log('  ✓ 项目卡片重设计：静止只显示封面（标题/尺寸日期/操作透明度 0，无旧底部操作栏）→ 悬停渐显标题、尺寸日期与右上角更多操作 → 经 More 菜单重命名（卡片/API 同步）→ 经 More 菜单删除（确认后卡片与 API 列表减少）→ 触屏样式保留');
    console.log(`  ✓ 截图：${path.relative(REPO_ROOT, SCREENSHOT_DIR)}/`);
  } catch (e) {
    await shot('99-failure.png').catch(() => {});
    console.error('E2E FAIL:', e instanceof Error ? e.message : e);
    if (e instanceof Error && e.stack) {
      console.error('E2E STACK:', e.stack.split('\n').slice(0, 6).join('\n'));
    }
    if (pageErrors.length) console.error('pageErrors:', pageErrors);
    if (consoleErrors.length) console.error('consoleErrors:', consoleErrors);
    console.error('URL:', page.url());
    try {
      console.error('BODY:', (await page.locator('body').innerText()).slice(0, 3500));
    } catch {
      /* ignore */
    }
    process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
    web.server.closeAllConnections?.();
    await new Promise((resolve) => web.server.close(() => resolve()));
    await comfyMock.close().catch(() => {});
    await new Promise((resolve) => modelServer.server.close(() => resolve()));
    if (previousHfEndpoint === undefined) delete process.env.MOGUYA_HF_ENDPOINT;
    else process.env.MOGUYA_HF_ENDPOINT = previousHfEndpoint;
    await cleanupTempDir(dataDir).catch(() => {});
    await cleanupTempDir(tempRoot).catch(() => {});
  }
}

main().catch((e) => {
  console.error('E2E 启动失败:', e);
  process.exitCode = 1;
});
