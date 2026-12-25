/**
 * RealRestorer 自定义节点安装支持测试（全部本地 mock HTTP，绝不访问外网）：
 *   - isInstallableManifest：仅 customNodes 也可安装；缺 path/url 的文件不算可安装
 *   - resolvePluginDownloadUrls：raw.githubusercontent.com 原地址优先、jsDelivr 兜底；
 *     MOGUYA_HF_ENDPOINT 仍只改写 huggingface.co，不影响 raw GitHub
 *   - evaluateInstallStatus：节点文件计入 items/missing/missingBytes/totalBytes，存在 + 精确大小校验
 *   - 路径越界：pack.target 与 file.path 的 `..` / 绝对路径在检查与启动前拒绝，不写越界文件
 *   - 端到端安装：2 模型 + 4 节点文件 + 1 工作流，从本地 mock 下载 → size/SHA 校验 →
 *     落盘 custom_nodes/ComfyUI-RealRestorer/... → 进度 job done → installed=true
 *   - 失败路径：节点 SHA 不符 / 节点 HTTP 404（raw 与 jsDelivr 均失败）→ job error，无临时文件与半成品
 *   - raw GitHub 失败时回退 jsDelivr 成功（节点-only 安装计划）
 *   - 真实 plugins/realrestorer/plugin.json 的形状与计数（20 模型 + 9 节点文件 + 1 工作流 = 30 项，不联网）
 *   - pluginHost：publicManifest 透传并清洗 customNodes；runPlugin 安装门槛报告缺失自定义节点数
 */
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  evaluateInstallStatus,
  getPluginInstallJob,
  isInstallableManifest,
  resetPluginInstallJobs,
  resolvePluginDownloadUrls,
  startPluginInstall,
} from '../server/pluginInstaller.mjs';
import {
  checkPluginInstall,
  getPluginInstallJob as getHostInstallJob,
  listPlugins,
  resetPluginInstallJobs as resetHostInstallJobs,
  runPlugin,
  startPluginInstall as startHostInstall,
} from '../server/pluginHost.mjs';
import {
  PLUGINS_ROOT,
  clearMoguyaEnv,
  cleanupTempDir,
  makeTempDir,
  quietLog,
  sha256Hex,
  startMockModelFiles,
} from './helpers/mockServers.mjs';

const PLUGIN_ID = 'realrestorer';
const NODE_PACK_TARGET = 'custom_nodes/ComfyUI-RealRestorer';
const NODE_REPO = 'yfyang007/ComfyUI-RealRestorer';
const NODE_COMMIT = 'da52adedd780244ff2f104899fb110ea929c06c9';
const NODE_RAW_BASE = `https://raw.githubusercontent.com/${NODE_REPO}/${NODE_COMMIT}`;
const NODE_CDN_BASE = `https://cdn.jsdelivr.net/gh/${NODE_REPO}@${NODE_COMMIT}`;
const MODEL_COMMIT = '9aa63276eedf5038cf8dc91fd644cd8388bcce7b';
const MODEL_URL_BASE = `https://huggingface.co/RealRestorer/RealRestorer/resolve/${MODEL_COMMIT}`;
const WORKFLOW_SOURCE = 'workflows/realrestorer.api.json';
const WORKFLOW_TARGET = 'user/default/workflows/moguya/realrestorer.api.json';

let restoreEnv = () => {};

beforeEach(() => {
  resetPluginInstallJobs();
  resetHostInstallJobs();
  restoreEnv = clearMoguyaEnv();
});

afterEach(() => {
  restoreEnv();
  resetPluginInstallJobs();
  resetHostInstallJobs();
});

function bytes(text, repeat = 1) {
  return Buffer.from(String(text).repeat(repeat), 'utf8');
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function targetPathFor(installDir, relativePath) {
  return path.join(installDir, ...relativePath.split('/'));
}

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function listFilesRecursive(dir, prefix = '') {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e?.code === 'ENOENT') return [];
    throw e;
  }
  const out = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await listFilesRecursive(path.join(dir, entry.name), rel)));
    else out.push(rel);
  }
  return out;
}

async function waitForInstallJob(pluginId, { timeoutMs = 20_000, observe } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = getPluginInstallJob(pluginId);
    if (job && observe) observe(job);
    if (job && (job.state === 'done' || job.state === 'error')) return job;
    if (Date.now() > deadline) {
      throw new Error(`等待安装任务超时（${pluginId}，最后状态 ${job?.state || 'null'}）`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/**
 * 创建 RealRestorer 临时 fixture：2 个模型 + 1 个自定义节点包（根目录与子目录共 4 个 .py 文件）+ 1 个工作流。
 * 节点文件使用真实的 raw.githubusercontent.com 固定 commit URL，测试里由 routeFetch 重定向到本地 mock。
 */
async function createRealrestorerFixture() {
  const tmp = await makeTempDir('moguya-realrestorer-install-');
  const pluginsRoot = path.join(tmp, 'plugins');
  const pluginDir = path.join(pluginsRoot, PLUGIN_ID);
  const installDir = path.join(tmp, 'ComfyUI');
  try {
    await fs.mkdir(path.join(pluginDir, 'workflows'), { recursive: true });

    const workflowContent = Buffer.from(
      JSON.stringify(
        {
          1: {
            class_type: 'RealRestorerSampler',
            inputs: { task_preset: 'Custom', instruction: '{{prompt}}', seed: '{{seed}}' },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    await fs.writeFile(targetPathFor(pluginDir, WORKFLOW_SOURCE), workflowContent);

    const modelDefs = [
      {
        id: 'realrestorer-model-a',
        name: 'RealRestorer 模型 A',
        kind: 'diffusion_model',
        location: 'models/RealRestorer/a.safetensors',
        path: 'models/RealRestorer/a.safetensors',
        content: bytes('realrestorer-model-a:', 15),
      },
      {
        id: 'realrestorer-model-config',
        name: 'RealRestorer VAE 配置',
        kind: 'config',
        location: 'models/RealRestorer/vae/config.json',
        path: 'models/RealRestorer/vae/config.json',
        content: bytes('{"vae":"config"}\n', 6),
      },
    ];
    const modelFiles = modelDefs.map((def) => ({
      ...def,
      url: `${MODEL_URL_BASE}/${def.path.replace(/^models\/RealRestorer\//, '')}`,
      sizeBytes: def.content.length,
      sha256: sha256Hex(def.content),
    }));

    const nodeDefs = [
      {
        id: 'realrestorer-node-init',
        name: '__init__.py',
        path: '__init__.py',
        content: bytes('from .nodes import NODE_CLASS_MAPPINGS\n', 4),
      },
      {
        id: 'realrestorer-node-nodes',
        name: 'nodes.py',
        path: 'nodes.py',
        content: bytes('NODE_CLASS_MAPPINGS = {"RealRestorerSampler": "mock"}\n', 60),
      },
      {
        id: 'realrestorer-node-model-init',
        name: 'realrestorer_model/__init__.py',
        path: 'realrestorer_model/__init__.py',
        content: bytes('from .weight_loader import load_weights\n', 3),
      },
      {
        id: 'realrestorer-node-weight-loader',
        name: 'realrestorer_model/weight_loader.py',
        path: 'realrestorer_model/weight_loader.py',
        content: bytes('def load_weights(path):\n    return path\n', 40),
      },
    ];
    const nodeFiles = nodeDefs.map((def) => ({
      id: def.id,
      name: def.name,
      path: def.path,
      url: `${NODE_RAW_BASE}/${def.path}`,
      sizeBytes: def.content.length,
      sha256: sha256Hex(def.content),
      content: def.content,
    }));

    const manifest = {
      id: PLUGIN_ID,
      name: 'RealRestorer 测试插件',
      version: '1.0.0',
      capability: 'photo_restoration',
      capabilityLabel: '去模糊',
      type: 'local-comfyui',
      providers: ['comfyui'],
      maskRequiredFor: [],
      entry: 'index.mjs',
      engines: { app: '>=0.1.0 <0.2.0', pluginApi: 1 },
      defaults: { prompt: 'Restore the photo.', preserveSize: true },
      workflow: WORKFLOW_SOURCE,
      install: {
        kind: 'local-comfyui',
        models: modelFiles.map(({ content: _content, ...model }) => model),
        customNodes: [
          {
            id: 'comfyui-realrestorer',
            name: 'ComfyUI-RealRestorer 自定义节点',
            repo: `https://github.com/${NODE_REPO}`,
            commit: NODE_COMMIT,
            target: NODE_PACK_TARGET,
            note: 'RealRestorerModelLoader / RealRestorerSampler（测试 fixture）',
            files: nodeFiles.map(({ content: _content, ...file }) => file),
          },
        ],
        workflow: {
          id: 'realrestorer-api',
          name: 'RealRestorer API 工作流',
          source: WORKFLOW_SOURCE,
          target: WORKFLOW_TARGET,
          note: '测试工作流',
        },
        methods: [
          {
            id: 'auto-install',
            label: '在 ComfyUI 内安装（自动下载缺失项）',
            where: 'local-comfyui',
          },
        ],
        notes: ['测试用说明'],
      },
    };
    await fs.writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
    await fs.writeFile(
      path.join(pluginDir, 'index.mjs'),
      'export async function execute() {\n  return { image: "" };\n}\n',
      'utf8',
    );

    return {
      tmp,
      pluginsRoot,
      pluginDir,
      installDir,
      manifest,
      modelFiles,
      nodeFiles,
      workflowContent,
      async cleanup() {
        await cleanupTempDir(tmp);
      },
    };
  } catch (e) {
    await cleanupTempDir(tmp);
    throw e;
  }
}

/** mock 文件表：HF 模型按 URL pathname；raw GitHub 节点文件也按 URL pathname（由 routeFetch 重定向）。 */
function mockFilesFor(fixture, { nodeFiles = fixture.nodeFiles } = {}) {
  const files = {};
  for (const model of fixture.modelFiles) files[new URL(model.url).pathname] = model.content;
  for (const node of nodeFiles) files[new URL(node.url).pathname] = node.content;
  return files;
}

/**
 * 拦截全局 fetch，把 raw.githubusercontent.com / cdn.jsdelivr.net / HF 重定向到本地 mock；
 * 任何其他外部主机直接抛错，保证测试绝不访问外网。
 *   - rawPrefix / jsdelivrPrefix：把对应请求映射到 mock 上的不同路径前缀（用于分别模拟失败/成功）
 */
function routeFetch(mock, { rawPrefix = '', jsdelivrPrefix = '', routeLog = [] } = {}) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const urlString =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(urlString);
    // 已经被 MOGUYA_HF_ENDPOINT 重写到本地 mock（127.0.0.1）的请求直接放行。
    if (url.origin === new URL(mock.baseUrl).origin) return originalFetch(input, init);
    if (url.hostname === 'raw.githubusercontent.com') {
      routeLog.push(`raw:${url.pathname}`);
      return originalFetch(
        new URL(`${rawPrefix}${url.pathname}${url.search}`, mock.baseUrl),
        init,
      );
    }
    if (url.hostname === 'cdn.jsdelivr.net') {
      routeLog.push(`jsdelivr:${url.pathname}`);
      const match = /^\/gh\/([^/]+)\/([^/@]+)@([^/]+)\/(.*)$/.exec(url.pathname);
      const mapped = match
        ? `/${match[1]}/${match[2]}/${match[3]}/${match[4]}`
        : url.pathname;
      return originalFetch(
        new URL(`${jsdelivrPrefix}${mapped}${url.search}`, mock.baseUrl),
        init,
      );
    }
    if (url.hostname === 'huggingface.co' || url.hostname === 'hf-mirror.com') {
      routeLog.push(`${url.hostname}:${url.pathname}`);
      return originalFetch(new URL(`${url.pathname}${url.search}`, mock.baseUrl), init);
    }
    throw new Error(`测试不允许访问外部网络：${urlString}`);
  };
  return {
    routeLog,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

function settingsFor(installDir) {
  return { localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir } };
}

const installItemKinds = (items) => items.map((item) => item.kind);

// ---------------------------------------------------------------------------
// 纯函数：isInstallableManifest / 下载地址解析
// ---------------------------------------------------------------------------

test('isInstallableManifest：仅 customNodes 也可安装；无 path/url 不算；raw GitHub 原地址优先 + jsDelivr 兜底，HF 镜像只作用于 huggingface.co', () => {
  const nodeOnly = {
    type: 'local-comfyui',
    install: {
      customNodes: [
        {
          id: 'pack',
          name: 'RealRestorer 测试节点包',
          target: NODE_PACK_TARGET,
          files: [{ path: '__init__.py', url: `${NODE_RAW_BASE}/__init__.py` }],
        },
      ],
    },
  };
  assert.equal(isInstallableManifest(nodeOnly), true);
  // 缺 url / 缺 path / 缺 target 都不算可安装的自定义节点
  assert.equal(
    isInstallableManifest({
      type: 'local-comfyui',
      install: {
        customNodes: [
          {
            id: 'pack',
            name: '包',
            target: NODE_PACK_TARGET,
            files: [{ path: '__init__.py' }],
          },
        ],
      },
    }),
    false,
  );
  assert.equal(
    isInstallableManifest({
      type: 'local-comfyui',
      install: {
        customNodes: [
          { id: 'pack', name: '包', target: NODE_PACK_TARGET, files: [{ url: 'https://x/y' }] },
        ],
      },
    }),
    false,
  );
  assert.equal(
    isInstallableManifest({
      type: 'local-comfyui',
      install: {
        customNodes: [
          {
            id: 'pack',
            name: '包',
            files: [{ path: '__init__.py', url: `${NODE_RAW_BASE}/__init__.py` }],
          },
        ],
      },
    }),
    false,
  );
  // 缺 id / name 的包按 publicInstall 口径视为非法，不进入安装计划
  assert.equal(
    isInstallableManifest({
      type: 'local-comfyui',
      install: {
        customNodes: [
          {
            name: '无 id 包',
            target: NODE_PACK_TARGET,
            files: [{ path: '__init__.py', url: `${NODE_RAW_BASE}/__init__.py` }],
          },
        ],
      },
    }),
    false,
  );
  assert.equal(
    isInstallableManifest({
      type: 'local-comfyui',
      install: {
        customNodes: [
          {
            id: 'pack',
            target: NODE_PACK_TARGET,
            files: [{ path: '__init__.py', url: `${NODE_RAW_BASE}/__init__.py` }],
          },
        ],
      },
    }),
    false,
  );
  // 原有模型 / 工作流判定不变
  assert.equal(
    isInstallableManifest({
      type: 'local-comfyui',
      install: { models: [{ path: 'models/a.safetensors', url: 'https://huggingface.co/a/b' }] },
    }),
    true,
  );
  assert.equal(
    isInstallableManifest({
      type: 'local-comfyui',
      install: {
        workflow: { source: 'workflows/a.json', target: 'user/default/workflows/a.json' },
      },
    }),
    true,
  );
  assert.equal(isInstallableManifest({ type: 'llm', install: nodeOnly.install }), false);
  assert.equal(isInstallableManifest({ type: 'local-comfyui', install: {} }), false);

  const rawUrl = `${NODE_RAW_BASE}/__init__.py`;
  const cdnUrl = `${NODE_CDN_BASE}/__init__.py`;
  const hfUrl = `${MODEL_URL_BASE}/a.safetensors`;

  // 未设置 MOGUYA_HF_ENDPOINT：raw GitHub 原地址在前，jsDelivr 在后；HF 仍是原地址 + hf-mirror
  assert.deepEqual(resolvePluginDownloadUrls(rawUrl), [rawUrl, cdnUrl]);
  assert.deepEqual(resolvePluginDownloadUrls(`${rawUrl}?download=1`), [
    `${rawUrl}?download=1`,
    `${cdnUrl}?download=1`,
  ]);
  assert.deepEqual(resolvePluginDownloadUrls(hfUrl), [
    hfUrl,
    `https://hf-mirror.com${new URL(hfUrl).pathname}`,
  ]);
  // 非 raw GitHub 地址不生成 jsDelivr 兜底
  assert.deepEqual(resolvePluginDownloadUrls('https://example.com/a.bin'), [
    'https://example.com/a.bin',
  ]);
  // raw 路径段不足（缺 ref / 文件）时不生成无效 jsDelivr 地址
  assert.deepEqual(resolvePluginDownloadUrls('https://raw.githubusercontent.com/a/b'), [
    'https://raw.githubusercontent.com/a/b',
  ]);

  // 设置 MOGUYA_HF_ENDPOINT：HF 改写为镜像；raw GitHub 仍原地址优先 + jsDelivr，绝不被改写到 HF 镜像
  process.env.MOGUYA_HF_ENDPOINT = 'http://127.0.0.1:4321/mirror/';
  assert.deepEqual(resolvePluginDownloadUrls(hfUrl), [
    `http://127.0.0.1:4321/mirror${new URL(hfUrl).pathname}`,
  ]);
  assert.deepEqual(resolvePluginDownloadUrls(rawUrl), [rawUrl, cdnUrl]);
  assert.equal(
    resolvePluginDownloadUrls(rawUrl).some((u) => u.startsWith('http://127.0.0.1:4321/mirror/')),
    false,
    'raw GitHub 不应被 MOGUYA_HF_ENDPOINT 改写',
  );
});

// ---------------------------------------------------------------------------
// evaluateInstallStatus：自定义节点文件计入 items / missing / missingBytes / totalBytes
// ---------------------------------------------------------------------------

test('evaluateInstallStatus：节点文件计入 items/missing/missingBytes/totalBytes，存在性与精确大小校验，target 为 custom_nodes/<包>/<文件>', async () => {
  const fixture = await createRealrestorerFixture();
  try {
    const { manifest, pluginDir, installDir } = fixture;
    const workflowSourceSize = fixture.workflowContent.length;
    const modelBytes = fixture.modelFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
    const nodeBytes = fixture.nodeFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
    const expectedTotal = modelBytes + nodeBytes + workflowSourceSize;
    const settings = settingsFor(installDir);

    // 1) 未填写安装目录：totalBytes 已包含节点文件
    let status = await evaluateInstallStatus({ manifest, pluginDir, settings: {} });
    assert.equal(status.ok, false);
    assert.match(status.error, /尚未填写本地 ComfyUI 安装目录/);
    assert.equal(status.totalBytes, expectedTotal);
    assert.equal(status.missingBytes, 0);

    // 2) 空目录：2 模型 + 4 节点文件 + 1 工作流全部缺失
    status = await evaluateInstallStatus({ manifest, pluginDir, settings });
    assert.equal(status.ok, true);
    assert.equal(status.applicable, true);
    assert.equal(status.installed, false);
    assert.equal(status.canInstall, true);
    assert.equal(status.items.length, 7);
    assert.equal(status.missing.length, 7);
    assert.equal(status.totalBytes, expectedTotal);
    assert.equal(status.missingBytes, expectedTotal);
    assert.deepEqual(installItemKinds(status.items), [
      'model',
      'model',
      'node',
      'node',
      'node',
      'node',
      'workflow',
    ]);
    assert.deepEqual(
      status.items.map((item) => item.id),
      [
        ...manifest.install.models.map((m) => m.id),
        ...fixture.nodeFiles.map((f) => f.id),
        manifest.install.workflow.id,
      ],
    );

    // 节点安装项：目标路径、URL、大小、hash 与缺失原因
    const nodeItems = status.items.filter((item) => item.kind === 'node');
    assert.equal(nodeItems.length, 4);
    for (const [index, node] of fixture.nodeFiles.entries()) {
      const item = nodeItems[index];
      assert.equal(item.id, node.id);
      assert.equal(item.name, node.name);
      assert.equal(item.required, true);
      assert.equal(item.installed, false);
      assert.equal(item.status, 'missing');
      assert.equal(item.target, `${NODE_PACK_TARGET}/${node.path}`);
      assert.equal(item.targetPath, targetPathFor(installDir, `${NODE_PACK_TARGET}/${node.path}`));
      assert.equal(item.url, node.url);
      assert.equal(item.sizeBytes, node.sizeBytes);
      assert.equal(item.sha256, node.sha256);
      assert.equal(item.missingReason, '文件不存在');
    }
    // 节点 url 出现在 missing 中（与模型一致），工作流仍不暴露 url
    assert.ok(status.missing.filter((item) => item.kind === 'node').every((item) => item.url));
    assert.equal(status.missing.find((item) => item.kind === 'workflow').url, undefined);

    // 3) 只缺 1 个节点文件：missing/missingBytes 精确到该节点文件
    const missingNode = fixture.nodeFiles[3];
    const writeModel = async (model) => {
      const target = targetPathFor(installDir, model.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, model.content);
    };
    for (const model of fixture.modelFiles) await writeModel(model);
    for (const node of fixture.nodeFiles.slice(0, 3)) {
      const target = targetPathFor(installDir, `${NODE_PACK_TARGET}/${node.path}`);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, node.content);
    }
    const workflowTarget = targetPathFor(installDir, WORKFLOW_TARGET);
    await fs.mkdir(path.dirname(workflowTarget), { recursive: true });
    await fs.writeFile(workflowTarget, fixture.workflowContent);

    status = await evaluateInstallStatus({ manifest, pluginDir, settings });
    assert.equal(status.ok, true);
    assert.equal(status.installed, false);
    assert.equal(status.missing.length, 1);
    assert.equal(status.missing[0].id, missingNode.id);
    assert.equal(status.missing[0].kind, 'node');
    assert.equal(status.missing[0].target, `${NODE_PACK_TARGET}/${missingNode.path}`);
    assert.equal(status.missingBytes, missingNode.sizeBytes);
    assert.equal(status.totalBytes, expectedTotal);
    assert.equal(status.canInstall, true);

    // 4) 节点文件存在但大小不符 → 缺失并给出可读原因（证明校验了精确大小）
    const missingTarget = targetPathFor(installDir, `${NODE_PACK_TARGET}/${missingNode.path}`);
    await fs.writeFile(missingTarget, missingNode.content.subarray(0, 7));
    status = await evaluateInstallStatus({ manifest, pluginDir, settings });
    assert.equal(status.installed, false);
    assert.equal(status.missing.length, 1);
    assert.equal(status.missing[0].kind, 'node');
    assert.match(status.missing[0].missingReason, /文件大小不符/);
    assert.ok(status.missing[0].missingReason.includes(String(missingNode.sizeBytes)));
    assert.equal(status.missingBytes, missingNode.sizeBytes);

    // 5) 写回正确大小 → 全部已安装；totalBytes 不变
    await fs.writeFile(missingTarget, missingNode.content);
    status = await evaluateInstallStatus({ manifest, pluginDir, settings });
    assert.equal(status.ok, true);
    assert.equal(status.installed, true);
    assert.deepEqual(status.missing, []);
    assert.equal(status.missingBytes, 0);
    assert.equal(status.totalBytes, expectedTotal);
    assert.equal(status.items.length, 7);
    assert.ok(status.items.every((item) => item.installed === true && item.status === 'installed'));

    // 6) 删除一个节点文件 → 重新变为缺失（节点文件是已安装判定的必需部分）
    await fs.rm(missingTarget);
    status = await evaluateInstallStatus({ manifest, pluginDir, settings });
    assert.equal(status.installed, false);
    assert.equal(status.missing.length, 1);
    assert.equal(status.missing[0].kind, 'node');
    assert.equal(status.missing[0].id, missingNode.id);
  } finally {
    await fixture.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 路径越界：节点包 target 与文件 path 都拒绝 .. / 绝对路径
// ---------------------------------------------------------------------------

test('路径越界：自定义节点 pack.target / file.path 的 .. 与绝对路径在检查与启动前拒绝，不写越界文件也不创建任务', async () => {
  const fixture = await createRealrestorerFixture();
  try {
    const { manifest, pluginDir, installDir, tmp } = fixture;
    const settings = settingsFor(installDir);
    const outsideNode = path.join(tmp, 'escaped-node.py');
    const absolutePackDir = path.join(tmp, 'abs-node-pack');

    const blockedCases = [
      [
        'pack.target 含 ..',
        (m) => {
          m.install.customNodes[0].target = '../escaped-node-pack';
        },
        /安装路径非法|不能包含 \.\./,
      ],
      [
        'pack.target 含中间的 ..',
        (m) => {
          m.install.customNodes[0].target = 'custom_nodes/../../escaped-node-pack';
        },
        /不能包含 \.\./,
      ],
      [
        'pack.target 绝对路径',
        (m) => {
          m.install.customNodes[0].target = absolutePackDir;
        },
        /不能使用绝对路径/,
      ],
      [
        'pack.target Windows 盘符绝对路径',
        (m) => {
          m.install.customNodes[0].target = 'C:\\ComfyUI\\custom_nodes\\Evil';
        },
        /不能使用绝对路径/,
      ],
      [
        'file.path 含 ..',
        (m) => {
          m.install.customNodes[0].files[0].path = '../../escaped-node.py';
        },
        /不能包含 \.\./,
      ],
      [
        'file.path 为绝对路径',
        (m) => {
          m.install.customNodes[0].files[0].path = outsideNode;
        },
        /不能使用绝对路径/,
      ],
      [
        'file.path 为 POSIX 绝对路径',
        (m) => {
          m.install.customNodes[0].files[0].path = '/tmp/escaped-node.py';
        },
        /不能使用绝对路径/,
      ],
    ];

    for (const [label, mutate, pattern] of blockedCases) {
      const bad = structuredClone(manifest);
      mutate(bad);
      const status = await evaluateInstallStatus({ manifest: bad, pluginDir, settings });
      assert.equal(status.ok, false, `${label} 应检查失败`);
      assert.equal(status.installed, false, `${label} 不应视为已安装`);
      assert.equal(status.canInstall, false, `${label} 不应可安装`);
      assert.match(status.error, pattern, `${label}: ${status.error}`);

      // 直接启动安装也必须拒绝：不产生任务、不写任何文件
      resetPluginInstallJobs();
      const started = await startPluginInstall({
        manifest: bad,
        pluginDir,
        settings,
        log: quietLog,
      });
      assert.equal(started.ok, false, `${label} 不应启动安装`);
      assert.match(started.error, pattern, `${label}: ${started.error}`);
      assert.equal(getPluginInstallJob(PLUGIN_ID), null, `${label} 不应创建任务`);
    }

    // 任何越界目标都应保持不存在
    assert.equal(await fileExists(outsideNode), false, '不应写出安装目录外的节点文件');
    assert.equal(await fileExists(absolutePackDir), false, '不应写出绝对路径的节点目录');
    assert.equal(await fileExists(path.join(tmp, 'escaped-node-pack')), false);
    assert.equal(await fileExists(path.join(tmp, 'escaped-node.py')), false);
    // 整个临时根目录里除 fixture 自身外没有意外写出的文件（installDir 尚未创建）
    assert.equal(await fileExists(installDir), false, '被拒绝的安装不应改动 installDir');
  } finally {
    await fixture.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 端到端安装（本地 mock HTTP）
// ---------------------------------------------------------------------------

test('安装端到端：2 模型 + 4 节点文件 + 1 工作流 → 本地 mock 下载 raw GitHub（不重写为 HF）→ size/SHA 校验 → 落盘 custom_nodes/ComfyUI-RealRestorer → job done → installed', async () => {
  const fixture = await createRealrestorerFixture();
  let mock;
  let router;
  try {
    const { manifest, pluginDir, pluginsRoot, installDir } = fixture;
    const files = mockFilesFor(fixture);
    // 给每个文件一点下载延迟，便于观察 running 进度。
    mock = await startMockModelFiles({ files, delayMs: 40 });
    process.env.MOGUYA_HF_ENDPOINT = mock.baseUrl;
    router = routeFetch(mock);
    const getSettings = () => settingsFor(installDir);

    const before = await checkPluginInstall({
      pluginsRoot,
      pluginId: PLUGIN_ID,
      getSettings,
    });
    assert.equal(before.ok, true);
    assert.equal(before.installed, false);
    assert.equal(before.missing.length, 7, '2 模型 + 4 自定义节点文件 + 1 工作流 = 7 项缺失');
    assert.equal(before.items.length, 7);
    assert.deepEqual(installItemKinds(before.missing), [
      'model',
      'model',
      'node',
      'node',
      'node',
      'node',
      'workflow',
    ]);
    const expectedTotal =
      fixture.modelFiles.reduce((sum, f) => sum + f.sizeBytes, 0) +
      fixture.nodeFiles.reduce((sum, f) => sum + f.sizeBytes, 0) +
      fixture.workflowContent.length;
    assert.equal(before.totalBytes, expectedTotal);
    assert.equal(before.missingBytes, expectedTotal);
    assert.equal(before.canInstall, true);

    const started = await startHostInstall({
      pluginsRoot,
      pluginId: PLUGIN_ID,
      getSettings,
      log: quietLog,
    });
    assert.equal(started.ok, true, started.ok ? '' : started.error);
    assert.ok(started.job, '应返回安装任务');
    assert.equal(started.job.pluginId, PLUGIN_ID);
    assert.equal(started.job.state, 'running');
    assert.equal(started.job.phase, 'downloading');
    assert.equal(started.job.installDir, path.resolve(installDir));
    assert.equal(started.job.totalBytes, expectedTotal);
    assert.equal(started.job.doneBytes, 0);
    assert.equal(started.job.error, null);
    assert.deepEqual(
      started.job.files.map((f) => f.id),
      [...fixture.modelFiles.map((m) => m.id), ...fixture.nodeFiles.map((n) => n.id), manifest.install.workflow.id],
    );
    assert.deepEqual(
      started.job.files.map((f) => f.kind),
      ['model', 'model', 'node', 'node', 'node', 'node', 'workflow'],
    );
    assert.ok(started.job.files.every((f) => f.status === 'pending' && f.doneBytes === 0));
    // host 包装读取的是同一个任务
    assert.equal(getHostInstallJob(PLUGIN_ID)?.state, 'running');

    // 任务运行中再次 start：alreadyRunning，不重复创建任务
    const duplicate = await startHostInstall({
      pluginsRoot,
      pluginId: PLUGIN_ID,
      getSettings,
      log: quietLog,
    });
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.alreadyRunning, true);
    assert.equal(duplicate.job.state, 'running');

    // 轮询任务：应观察到 running 且已有部分字节进度；节点文件也会进入 current
    let sawRunningProgress = false;
    let sawNodeCurrent = false;
    const done = await waitForInstallJob(PLUGIN_ID, {
      timeoutMs: 20_000,
      observe(job) {
        if (job.state === 'running' && job.doneBytes > 0 && job.doneBytes < job.totalBytes) {
          sawRunningProgress = true;
        }
        if (job.state === 'running' && job.current?.kind === 'node') sawNodeCurrent = true;
      },
    });
    assert.equal(done.state, 'done', done.error || '');
    assert.equal(done.phase, 'done');
    assert.equal(done.error, null);
    assert.equal(done.doneBytes, done.totalBytes);
    assert.equal(done.doneBytes, expectedTotal);
    assert.equal(done.current, null);
    assert.equal(done.files.length, 7);
    for (const file of done.files) {
      assert.equal(file.status, 'done', `${file.id} 应完成`);
      assert.equal(file.doneBytes, file.sizeBytes, `${file.id} 进度应等于大小`);
      assert.equal(file.error, undefined);
    }
    assert.equal(
      done.files.reduce((sum, f) => sum + f.sizeBytes, 0),
      done.totalBytes,
    );
    assert.ok(sawRunningProgress, '轮询应观察到 running 且 doneBytes 在 0 与 totalBytes 之间');
    assert.ok(sawNodeCurrent, '轮询应观察到当前正在下载自定义节点文件');

    // 文件落盘：模型 → models/RealRestorer/...；节点 → custom_nodes/ComfyUI-RealRestorer/...；工作流复制到 target
    for (const model of fixture.modelFiles) {
      const target = targetPathFor(installDir, model.path);
      assert.ok(await fileExists(target), `模型应落盘：${model.path}`);
      assert.ok((await fs.readFile(target)).equals(model.content), `模型内容应与 mock 一致：${model.path}`);
    }
    for (const node of fixture.nodeFiles) {
      const rel = `${NODE_PACK_TARGET}/${node.path}`;
      const target = targetPathFor(installDir, rel);
      assert.ok(await fileExists(target), `节点文件应落盘：${rel}`);
      const written = await fs.readFile(target);
      assert.equal(written.length, node.sizeBytes);
      assert.ok(written.equals(node.content), `节点文件内容应与 mock 一致：${rel}`);
    }
    const workflowTarget = targetPathFor(installDir, WORKFLOW_TARGET);
    assert.ok(await fileExists(workflowTarget), '工作流应复制到 installDir');
    assert.ok((await fs.readFile(workflowTarget)).equals(fixture.workflowContent));
    // 节点文件不应被错误地写到 models/ 或 installDir 根
    assert.equal(await fileExists(path.join(installDir, '__init__.py')), false);
    assert.equal(await fileExists(path.join(installDir, 'models', '__init__.py')), false);

    const allFiles = await listFilesRecursive(installDir);
    assert.equal(allFiles.length, 7, `应只落盘 7 个文件，实际：${allFiles.join(', ')}`);
    assert.equal(
      allFiles.some((f) => f.includes('.moguya-part-')),
      false,
      '成功安装后不应残留 .moguya-part- 临时文件',
    );
    assert.ok(
      allFiles.includes('custom_nodes/ComfyUI-RealRestorer/__init__.py'),
      '节点文件应位于 custom_nodes/ComfyUI-RealRestorer/',
    );
    assert.ok(
      allFiles.includes('custom_nodes/ComfyUI-RealRestorer/realrestorer_model/weight_loader.py'),
      '嵌套节点文件应保留子目录结构',
    );

    // 下载请求：2 个模型走 MOGUYA_HF_ENDPOINT → 本地 mock；4 个节点文件走 raw.githubusercontent.com → 本地 mock；
    // 工作流不下载；raw 成功时不请求 jsDelivr，也不请求 hf-mirror。
    assert.equal(mock.state.fileRequests.length, 6, '应只下载 2 个模型 + 4 个节点文件');
    for (const model of fixture.modelFiles) {
      assert.equal(mock.hitCount(new URL(model.url).pathname), 1, `模型应请求一次：${model.path}`);
    }
    for (const node of fixture.nodeFiles) {
      assert.equal(mock.hitCount(new URL(node.url).pathname), 1, `节点文件应请求一次：${node.path}`);
    }
    assert.equal(router.routeLog.filter((line) => line.startsWith('raw:')).length, 4);
    assert.equal(router.routeLog.some((line) => line.startsWith('jsdelivr:')), false);
    assert.equal(router.routeLog.some((line) => line.startsWith('hf-mirror.com:')), false);
    assert.equal(
      router.routeLog.some((line) => line.startsWith('huggingface.co:')),
      false,
      'HF 已被 MOGUYA_HF_ENDPOINT 重写，不应再直连 huggingface.co',
    );

    // 完成后 check 已安装，listPlugins 合并 installStatus 且 publicManifest 保留 customNodes
    const after = await checkPluginInstall({
      pluginsRoot,
      pluginId: PLUGIN_ID,
      getSettings,
    });
    assert.equal(after.ok, true);
    assert.equal(after.installed, true);
    assert.deepEqual(after.missing, []);
    assert.equal(after.missingBytes, 0);
    assert.equal(after.items.length, 7);
    assert.equal(after.totalBytes, expectedTotal);
    assert.equal(after.items.filter((item) => item.kind === 'node').length, 4);

    const list = await listPlugins({ pluginsRoot, getSettings, log: quietLog });
    assert.equal(list.length, 1);
    assert.equal(list[0].id, PLUGIN_ID);
    assert.equal(list[0].installStatus.installed, true);
    assert.equal(list[0].installStatus.items.length, 7);
    assert.equal(list[0].installStatus.missing.length, 0);
    assert.equal(list[0].install.customNodes.length, 1);
    assert.equal(list[0].install.customNodes[0].target, NODE_PACK_TARGET);
    assert.equal(list[0].install.customNodes[0].files.length, 4);
    assert.equal(list[0].install.customNodes[0].files[0].id, 'realrestorer-node-init');
    assert.ok(list[0].install.customNodes[0].files.every((f) => f.path && f.url && f.name));

    // 安装完成后再 start：alreadyInstalled，不下载
    const again = await startHostInstall({
      pluginsRoot,
      pluginId: PLUGIN_ID,
      getSettings,
      log: quietLog,
    });
    assert.equal(again.ok, true);
    assert.equal(again.alreadyInstalled, true);
    assert.equal(again.job, null);
    assert.equal(mock.state.fileRequests.length, 6, '已安装后不应再发起下载');
    assert.equal(await fileExists(pluginDir), true);
  } finally {
    router?.restore();
    await mock?.close();
    await fixture.cleanup();
  }
});

test('raw GitHub 失败（404）时回退 jsDelivr 并安装成功：仅自定义节点包（无模型/工作流）也可安装，原地址优先且不被改成 HF 镜像', async () => {
  const fixture = await createRealrestorerFixture();
  let mock;
  let router;
  try {
    const { pluginDir, installDir } = fixture;
    const node = fixture.nodeFiles[1];
    const rawPath = new URL(node.url).pathname; // /yfyang007/ComfyUI-RealRestorer/<commit>/nodes.py
    // 仅自定义节点计划（models 为空、无 workflow），证明 customNodes-only 可安装。
    const manifest = structuredClone(fixture.manifest);
    manifest.install.models = [];
    delete manifest.install.workflow;
    manifest.install.customNodes[0].files = manifest.install.customNodes[0].files.filter(
      (f) => f.id === node.id,
    );
    assert.equal(isInstallableManifest(manifest), true);

    // 只有 jsDelivr 映射后的路径在 mock 上存在；raw 原地址返回 404。
    mock = await startMockModelFiles({
      files: { [`/jsdelivr${rawPath}`]: node.content },
      delayMs: 5,
    });
    // 故意把 MOGUYA_HF_ENDPOINT 指向不可达地址：raw GitHub 不能被重写到它。
    process.env.MOGUYA_HF_ENDPOINT = 'http://127.0.0.1:9';
    router = routeFetch(mock, { jsdelivrPrefix: '/jsdelivr' });
    const settings = settingsFor(installDir);

    const before = await evaluateInstallStatus({ manifest, pluginDir, settings });
    assert.equal(before.ok, true);
    assert.equal(before.installed, false);
    assert.equal(before.items.length, 1);
    assert.equal(before.items[0].kind, 'node');
    assert.equal(before.totalBytes, node.sizeBytes);
    assert.equal(before.missingBytes, node.sizeBytes);

    const started = await startPluginInstall({ manifest, pluginDir, settings, log: quietLog });
    assert.equal(started.ok, true, started.ok ? '' : started.error);
    assert.equal(started.job.files.length, 1);
    assert.equal(started.job.files[0].kind, 'node');

    const done = await waitForInstallJob(PLUGIN_ID);
    assert.equal(done.state, 'done', done.error || '');
    assert.equal(done.doneBytes, done.totalBytes);
    assert.equal(done.files[0].status, 'done');
    assert.equal(done.files[0].doneBytes, node.sizeBytes);

    // 严格顺序：raw 原地址 → 404 → jsDelivr CDN；没有 HF / hf-mirror 请求。
    assert.deepEqual(router.routeLog, [
      `raw:${rawPath}`,
      `jsdelivr:/gh/${NODE_REPO}@${NODE_COMMIT}/${node.path}`,
    ]);
    assert.equal(mock.hitCount(rawPath), 1, '应尝试一次 raw 原地址');
    assert.equal(mock.hitCount(`/jsdelivr${rawPath}`), 1, '应回退一次 jsDelivr');
    assert.equal(mock.hitCount('/yfyang007/ComfyUI-RealRestorer'), 0);

    // 文件落在 custom_nodes/ComfyUI-RealRestorer/ 下，内容与 mock 一致，无临时文件残留
    const target = targetPathFor(installDir, `${NODE_PACK_TARGET}/${node.path}`);
    assert.ok(await fileExists(target));
    assert.ok((await fs.readFile(target)).equals(node.content));
    const allFiles = await listFilesRecursive(installDir);
    assert.deepEqual(allFiles, [`custom_nodes/ComfyUI-RealRestorer/${node.path}`]);

    const after = await evaluateInstallStatus({ manifest, pluginDir, settings });
    assert.equal(after.ok, true);
    assert.equal(after.installed, true);
    assert.deepEqual(after.missing, []);
    assert.equal(after.missingBytes, 0);
  } finally {
    router?.restore();
    await mock?.close();
    await fixture.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 失败路径：节点文件 SHA 不符 / HTTP 404 → 清理临时文件与半成品
// ---------------------------------------------------------------------------

test('安装失败：节点文件 SHA-256 不符 → job error、无半成品节点文件/临时文件、不继续后续节点或工作流；修复后可重试成功', async () => {
  const fixture = await createRealrestorerFixture();
  let mock;
  let router;
  try {
    const { pluginDir, installDir } = fixture;
    const badSha = structuredClone(fixture.manifest);
    // 第 1 个节点文件（__init__.py）hash 改错：模型（2 个）先成功，节点文件开始失败。
    badSha.install.customNodes[0].files[0].sha256 = '0'.repeat(64);
    const failedNode = fixture.nodeFiles[0];
    const failedTarget = targetPathFor(installDir, `${NODE_PACK_TARGET}/${failedNode.path}`);
    mock = await startMockModelFiles({ files: mockFilesFor(fixture), delayMs: 5 });
    process.env.MOGUYA_HF_ENDPOINT = mock.baseUrl;
    router = routeFetch(mock);
    const settings = settingsFor(installDir);

    const started = await startPluginInstall({
      manifest: badSha,
      pluginDir,
      settings,
      log: quietLog,
    });
    assert.equal(started.ok, true, started.ok ? '' : started.error);
    const job = await waitForInstallJob(PLUGIN_ID);
    assert.equal(job.state, 'error');
    assert.equal(job.phase, 'error');
    assert.equal(job.current, null);
    assert.equal(typeof job.error, 'string');
    assert.match(job.error, /下载「.*」失败/);
    assert.match(job.error, /SHA-256 校验失败/);
    assert.match(job.error, new RegExp(escapeRegExp(failedNode.name)));

    // 模型已完成；失败的节点文件 error；后续 3 个节点文件与工作流保持 pending（不继续）
    assert.deepEqual(
      job.files.map((f) => f.status),
      ['done', 'done', 'error', 'pending', 'pending', 'pending', 'pending'],
    );
    assert.match(job.files[2].error, /SHA-256 校验失败/);
    assert.equal(job.files[2].kind, 'node');
    assert.ok(job.doneBytes > 0 && job.doneBytes < job.totalBytes);

    // 失败节点不写目标文件；只留下已成功的 2 个模型；无 .moguya-part- 临时文件；工作流尚未复制
    assert.equal(await fileExists(failedTarget), false, 'SHA 校验失败的节点文件不应写入目标文件');
    assert.equal(await fileExists(targetPathFor(installDir, WORKFLOW_TARGET)), false);
    const filesOnDisk = (await listFilesRecursive(installDir)).sort();
    assert.deepEqual(filesOnDisk, fixture.modelFiles.map((m) => m.path).sort());
    assert.deepEqual(
      filesOnDisk.filter((f) => f.includes('.moguya-part-')),
      [],
      'SHA 失败后应清理 .moguya-part- 临时文件',
    );
    // 后续节点文件未请求；失败的节点文件按下载机制尝试 raw 原地址与 jsDelivr 兜底各一次（两次都 SHA 不符）
    assert.equal(router.routeLog.filter((line) => line.startsWith('raw:')).length, 1);
    assert.deepEqual(router.routeLog, [
      `raw:${new URL(failedNode.url).pathname}`,
      `jsdelivr:/gh/${NODE_REPO}@${NODE_COMMIT}/${failedNode.path}`,
    ]);
    assert.equal(mock.hitCount(new URL(failedNode.url).pathname), 2);
    for (const node of fixture.nodeFiles.slice(1)) {
      assert.equal(mock.hitCount(new URL(node.url).pathname), 0, '失败后不应继续后续节点文件');
    }

    // 失败后安装检查仍为缺失：失败的节点文件 + 后续节点文件 + 工作流
    const afterFail = await evaluateInstallStatus({
      manifest: fixture.manifest,
      pluginDir,
      settings,
    });
    assert.equal(afterFail.installed, false);
    assert.equal(afterFail.missing.length, 5);
    assert.deepEqual(installItemKinds(afterFail.missing), [
      'node',
      'node',
      'node',
      'node',
      'workflow',
    ]);

    // 用正确 manifest 重试：已成功的模型被跳过，最终全部安装完成
    resetPluginInstallJobs();
    const retry = await startPluginInstall({
      manifest: fixture.manifest,
      pluginDir,
      settings,
      log: quietLog,
    });
    assert.equal(retry.ok, true, retry.ok ? '' : retry.error);
    assert.equal(retry.job.files.length, 5, '重试只应处理缺失项（4 节点文件 + 工作流）');
    const retryDone = await waitForInstallJob(PLUGIN_ID);
    assert.equal(retryDone.state, 'done', retryDone.error || '');
    assert.equal(retryDone.doneBytes, retryDone.totalBytes);
    assert.ok(await fileExists(failedTarget));
    assert.ok((await fs.readFile(failedTarget)).equals(failedNode.content));
    const afterRetry = await evaluateInstallStatus({
      manifest: fixture.manifest,
      pluginDir,
      settings,
    });
    assert.equal(afterRetry.installed, true);
    assert.deepEqual(afterRetry.missing, []);
  } finally {
    router?.restore();
    await mock?.close();
    await fixture.cleanup();
  }
});

test('安装失败：节点文件 HTTP 404（raw 与 jsDelivr 均 404）→ job error 报告节点文件名、无目标/临时文件、不继续后续节点或工作流', async () => {
  const fixture = await createRealrestorerFixture();
  let mock;
  let router;
  try {
    const { pluginDir, installDir } = fixture;
    const bad = structuredClone(fixture.manifest);
    const missingNode = {
      ...bad.install.customNodes[0].files[0],
      id: 'realrestorer-node-missing',
      name: 'missing_node.py',
      path: 'missing_node.py',
      url: `${NODE_RAW_BASE}/missing_node.py`,
    };
    bad.install.customNodes[0].files[0] = missingNode;
    const missingRawPath = new URL(missingNode.url).pathname;
    mock = await startMockModelFiles({ files: mockFilesFor(fixture), delayMs: 5 });
    process.env.MOGUYA_HF_ENDPOINT = mock.baseUrl;
    router = routeFetch(mock);
    const settings = settingsFor(installDir);

    const started = await startPluginInstall({
      manifest: bad,
      pluginDir,
      settings,
      log: quietLog,
    });
    assert.equal(started.ok, true, started.ok ? '' : started.error);
    const job = await waitForInstallJob(PLUGIN_ID);
    assert.equal(job.state, 'error');
    assert.equal(job.phase, 'error');
    assert.equal(job.current, null);
    assert.match(job.error, /下载「missing_node\.py」失败/);
    assert.match(job.error, /HTTP 404/);
    assert.equal(job.files[0].status, 'done');
    assert.equal(job.files[1].status, 'done');
    assert.equal(job.files[2].status, 'error');
    assert.equal(job.files[2].kind, 'node');
    assert.match(job.files[2].error, /HTTP 404/);
    assert.ok(job.files.slice(3).every((f) => f.status === 'pending'));

    // raw 原地址与 jsDelivr 兜底各尝试一次；后续节点文件与工作流不请求；不访问 HF 镜像
    assert.deepEqual(router.routeLog, [
      `raw:${missingRawPath}`,
      `jsdelivr:/gh/${NODE_REPO}@${NODE_COMMIT}/missing_node.py`,
    ]);
    assert.equal(mock.hitCount(missingRawPath), 2, 'raw 404 后应再尝试一次 jsDelivr（两者都打到 mock 同一路径）');
    for (const node of fixture.nodeFiles.slice(1)) {
      assert.equal(mock.hitCount(new URL(node.url).pathname), 0, '失败后不应继续后续节点文件');
    }

    // 失败节点不写目标文件；只留下已成功的 2 个模型；无临时文件残留
    const failedTarget = targetPathFor(installDir, `${NODE_PACK_TARGET}/missing_node.py`);
    assert.equal(await fileExists(failedTarget), false);
    assert.equal(await fileExists(targetPathFor(installDir, WORKFLOW_TARGET)), false);
    const filesOnDisk = (await listFilesRecursive(installDir)).sort();
    assert.deepEqual(filesOnDisk, fixture.modelFiles.map((m) => m.path).sort());
    assert.deepEqual(
      filesOnDisk.filter((f) => f.includes('.moguya-part-')),
      [],
      'HTTP 404 失败后应清理 .moguya-part- 临时文件',
    );

    const afterFail = await evaluateInstallStatus({ manifest: bad, pluginDir, settings });
    assert.equal(afterFail.installed, false);
    assert.equal(afterFail.missing.length, 5);
    assert.equal(afterFail.missing[0].id, 'realrestorer-node-missing');
    assert.equal(afterFail.missing[0].kind, 'node');
    assert.equal(afterFail.missingBytes > 0, true);
  } finally {
    router?.restore();
    await mock?.close();
    await fixture.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 真实 manifest 形状/计数（只读本地文件，不联网）
// ---------------------------------------------------------------------------

test('真实 plugins/realrestorer/plugin.json：1 个节点包（9 文件，target custom_nodes/ComfyUI-RealRestorer）+ 20 模型 + 1 工作流 = 30 必需项（不访问网络）', async (t) => {
  const pluginDir = path.join(PLUGINS_ROOT, PLUGIN_ID);
  let manifest;
  try {
    const raw = await fs.readFile(path.join(pluginDir, 'plugin.json'), 'utf8');
    manifest = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    t.skip('plugins/realrestorer/plugin.json 尚未提供');
    return;
  }
  assert.equal(manifest.id, PLUGIN_ID);
  assert.equal(manifest.type, 'local-comfyui');
  assert.equal(isInstallableManifest(manifest), true);

  const packs = manifest.install.customNodes;
  assert.equal(Array.isArray(packs), true);
  assert.equal(packs.length, 1);
  const pack = packs[0];
  assert.equal(pack.id, 'comfyui-realrestorer');
  assert.equal(pack.target, NODE_PACK_TARGET);
  assert.equal(pack.files.length, 9, 'RealRestorer 自定义节点包应有 9 个 .py 文件');
  assert.equal(manifest.install.models.length, 20, 'RealRestorer 应有 20 个模型/Processor 文件');
  assert.ok(pack.repo && pack.commit && pack.note);
  for (const file of pack.files) {
    assert.ok(file.id && file.name && file.path, `节点文件字段不完整：${JSON.stringify(file)}`);
    assert.ok(file.url.startsWith(`${NODE_RAW_BASE}/`), `节点 URL 应指向固定 commit：${file.url}`);
    assert.match(file.url, /^https:\/\/raw\.githubusercontent\.com\/yfyang007\/ComfyUI-RealRestorer\/da52adedd780244ff2f104899fb110ea929c06c9\//);
    assert.match(file.sha256, /^[0-9a-f]{64}$/);
    assert.ok(Number(file.sizeBytes) > 0);
  }
  assert.equal(
    pack.files.some((f) => f.path.startsWith('realrestorer_model/')),
    true,
    '应包含 realrestorer_model/*.py 子目录文件',
  );

  const tmp = await makeTempDir('moguya-realrestorer-real-manifest-');
  try {
    const installDir = path.join(tmp, 'ComfyUI');
    const status = await evaluateInstallStatus({
      manifest,
      pluginDir,
      settings: settingsFor(installDir),
    });
    assert.equal(status.ok, true, status.error || '');
    assert.equal(status.installed, false);
    assert.equal(status.canInstall, true);
    assert.equal(status.items.length, 30, '20 模型 + 9 节点文件 + 1 工作流 = 30 项');
    assert.equal(status.missing.length, 30);
    assert.equal(status.missingBytes, status.totalBytes);
    assert.equal(status.items.filter((i) => i.kind === 'model').length, 20);
    assert.equal(status.items.filter((i) => i.kind === 'node').length, 9);
    assert.equal(status.items.filter((i) => i.kind === 'workflow').length, 1);
    assert.equal(status.missing.filter((i) => i.kind === 'node').length, 9, '节点文件必须计入缺失项');

    const nodeItems = status.items.filter((i) => i.kind === 'node');
    assert.deepEqual(
      nodeItems.map((i) => i.id),
      pack.files.map((f) => f.id),
    );
    for (const [index, item] of nodeItems.entries()) {
      const file = pack.files[index];
      assert.equal(item.target, `${NODE_PACK_TARGET}/${file.path}`);
      assert.equal(item.targetPath, targetPathFor(installDir, `${NODE_PACK_TARGET}/${file.path}`));
      assert.equal(item.url, file.url);
      assert.equal(item.sizeBytes, file.sizeBytes);
      assert.equal(item.sha256, file.sha256);
      assert.equal(item.installed, false);
      assert.equal(item.status, 'missing');
      assert.equal(item.missingReason, '文件不存在');
    }
    // 总字节数 = HF 模型 + 节点文件 + 工作流模板（均来自真实 manifest / 随附文件）
    const expected =
      manifest.install.models.reduce((sum, m) => sum + Number(m.sizeBytes), 0) +
      pack.files.reduce((sum, f) => sum + Number(f.sizeBytes), 0) +
      (await fs.stat(targetPathFor(pluginDir, manifest.install.workflow.source))).size;
    assert.equal(status.totalBytes, expected);
  } finally {
    await cleanupTempDir(tmp);
  }
});

test('真实 manifest 端到端（shrink 副本 + 本地 mock HTTP）：30 项全部安装，9 个真实节点路径落到 custom_nodes/ComfyUI-RealRestorer/（含 realrestorer_model/ 子目录）→ installed', async (t) => {
  const sourceDir = path.join(PLUGINS_ROOT, PLUGIN_ID);
  let sourceRaw;
  try {
    sourceRaw = await fs.readFile(path.join(sourceDir, 'plugin.json'), 'utf8');
  } catch {
    t.skip('plugins/realrestorer/plugin.json 尚未提供');
    return;
  }
  const tmp = await makeTempDir('moguya-realrestorer-real-e2e-');
  let mock;
  let router;
  try {
    const pluginsRoot = path.join(tmp, 'plugins');
    const pluginDir = path.join(pluginsRoot, PLUGIN_ID);
    // 复制真实插件（含 workflows/realrestorer.api.json 与 index.mjs），只把清单里的模型/节点文件
    // 改写为很小的假字节 + 对应 size/sha（真实模型 38.9 GiB、真实节点源码约 91 KiB，测试不写大文件）。
    await fs.cp(sourceDir, pluginDir, { recursive: true });
    const manifest = JSON.parse(sourceRaw.replace(/^\uFEFF/, ''));
    const mockMap = {};
    for (const [index, model] of manifest.install.models.entries()) {
      const content = Buffer.from(
        `MOGUYA-REALRESTORER-MODEL:${model.path}\n${'m'.repeat(40 + index * 7)}`,
        'utf8',
      );
      model.sizeBytes = content.length;
      model.sha256 = sha256Hex(content);
      mockMap[new URL(model.url).pathname] = content;
    }
    const expectedNodeFiles = [];
    for (const pack of manifest.install.customNodes) {
      for (const file of pack.files) {
        const content = Buffer.from(
          `# MOGUYA-REALRESTORER-NODE:${file.path}\n${'n'.repeat(30 + expectedNodeFiles.length * 11)}`,
          'utf8',
        );
        file.sizeBytes = content.length;
        file.sha256 = sha256Hex(content);
        mockMap[new URL(file.url).pathname] = content;
        expectedNodeFiles.push({ ...file, content });
      }
    }
    assert.equal(expectedNodeFiles.length, 9);
    await fs.writeFile(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify(manifest, null, 2),
      'utf8',
    );

    const installDir = path.join(tmp, 'ComfyUI');
    mock = await startMockModelFiles({ files: mockMap });
    process.env.MOGUYA_HF_ENDPOINT = mock.baseUrl;
    // raw.githubusercontent.com 由 routeFetch 重定向到本地 mock；任何其他外网主机直接抛错。
    router = routeFetch(mock);
    const getSettings = () => settingsFor(installDir);

    const before = await checkPluginInstall({
      pluginsRoot,
      pluginId: PLUGIN_ID,
      getSettings,
    });
    assert.equal(before.ok, true, before.error || '');
    assert.equal(before.installed, false);
    assert.equal(before.items.length, 30);
    assert.equal(before.missing.length, 30);
    assert.equal(before.canInstall, true);
    assert.equal(before.missingBytes, before.totalBytes);

    const started = await startHostInstall({
      pluginsRoot,
      pluginId: PLUGIN_ID,
      getSettings,
      log: quietLog,
    });
    assert.equal(started.ok, true, started.ok ? '' : started.error);
    assert.equal(started.job.files.length, 30);
    assert.deepEqual(installItemKinds(started.job.files), [
      ...Array(20).fill('model'),
      ...Array(9).fill('node'),
      'workflow',
    ]);

    const done = await waitForInstallJob(PLUGIN_ID);
    assert.equal(done.state, 'done', done.error || '');
    assert.equal(done.doneBytes, done.totalBytes);
    assert.equal(done.files.length, 30);
    assert.ok(done.files.every((f) => f.status === 'done' && f.doneBytes === f.sizeBytes));

    // 9 个真实节点文件按真实相对路径落盘（含 realrestorer_model/ 子目录），内容与 mock 一致
    for (const file of expectedNodeFiles) {
      const target = targetPathFor(installDir, `${NODE_PACK_TARGET}/${file.path}`);
      assert.ok(await fileExists(target), `节点文件应落盘：${file.path}`);
      assert.ok((await fs.readFile(target)).equals(file.content), `内容应与 mock 一致：${file.path}`);
    }
    const allFiles = await listFilesRecursive(installDir);
    assert.equal(allFiles.length, 30, '20 模型 + 9 节点文件 + 1 工作流 = 30 个文件');
    assert.equal(allFiles.some((f) => f.includes('.moguya-part-')), false);
    assert.ok(allFiles.includes('custom_nodes/ComfyUI-RealRestorer/__init__.py'));
    assert.ok(allFiles.includes('custom_nodes/ComfyUI-RealRestorer/realrestorer_model/weight_loader.py'));
    assert.ok(allFiles.includes(WORKFLOW_TARGET));

    // 9 个节点文件都走 raw 原地址且一次成功（无需 jsDelivr 兜底）；模型经 MOGUYA_HF_ENDPOINT 到 mock；无外网直连
    assert.equal(router.routeLog.filter((line) => line.startsWith('raw:')).length, 9);
    assert.equal(router.routeLog.some((line) => line.startsWith('jsdelivr:')), false);
    assert.equal(
      router.routeLog.some(
        (line) => line.startsWith('huggingface.co:') || line.startsWith('hf-mirror.com:'),
      ),
      false,
    );
    assert.equal(mock.state.fileRequests.length, 29, '应只下载 20 个模型 + 9 个节点文件，不下载工作流');

    const after = await checkPluginInstall({ pluginsRoot, pluginId: PLUGIN_ID, getSettings });
    assert.equal(after.ok, true);
    assert.equal(after.installed, true);
    assert.equal(after.items.length, 30);
    assert.deepEqual(after.missing, []);
    assert.equal(after.missingBytes, 0);
  } finally {
    router?.restore();
    await mock?.close();
    await cleanupTempDir(tmp);
  }
});

// ---------------------------------------------------------------------------
// pluginHost：publicManifest 清洗透传 customNodes + runPlugin 安装门槛
// ---------------------------------------------------------------------------

test('pluginHost：publicManifest 透传并清洗 customNodes（丢弃缺 id/name/target 的包与缺 path/url 的文件），保留 repo/commit/note/sizeBytes/sha256/id', async () => {
  const fixture = await createRealrestorerFixture();
  try {
    const { pluginsRoot, pluginDir, manifest } = fixture;
    const dirty = structuredClone(manifest);
    dirty.install.customNodes = [
      // 合法包 + 混入 1 个缺 url 的非法文件、1 个缺 path 的非法文件
      {
        ...dirty.install.customNodes[0],
        files: [
          ...dirty.install.customNodes[0].files,
          { id: 'bad-no-url', name: 'bad.py', path: 'bad.py' },
          { id: 'bad-no-path', name: 'bad2.py', url: `${NODE_RAW_BASE}/bad2.py` },
          null,
          'not-an-object',
        ],
      },
      // 缺 target → 丢弃
      { id: 'pack-no-target', name: '无目标包', files: [{ path: 'a.py', url: 'https://x/a.py' }] },
      // 缺 id / 缺 name → 丢弃
      { name: '无 id 包', target: 'custom_nodes/A', files: [{ path: 'a.py', url: 'https://x/a.py' }] },
      { id: 'pack-no-name', target: 'custom_nodes/B', files: [{ path: 'a.py', url: 'https://x/a.py' }] },
      // 所有文件都缺 url → 整包丢弃
      { id: 'pack-no-files', name: '空包', target: 'custom_nodes/C', files: [{ path: 'a.py' }] },
      null,
    ];
    await fs.writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify(dirty, null, 2), 'utf8');

    const settings = settingsFor(fixture.installDir);
    const list = await listPlugins({ pluginsRoot, getSettings: () => settings, log: quietLog });
    assert.equal(list.length, 1);
    const install = list[0].install;
    assert.equal(install.customNodes.length, 1, '只应保留 1 个合法的自定义节点包');
    const pack = install.customNodes[0];
    assert.equal(pack.id, 'comfyui-realrestorer');
    assert.equal(pack.name, 'ComfyUI-RealRestorer 自定义节点');
    assert.equal(pack.target, NODE_PACK_TARGET);
    assert.equal(pack.repo, `https://github.com/${NODE_REPO}`);
    assert.equal(pack.commit, NODE_COMMIT);
    assert.equal(typeof pack.note, 'string');
    assert.equal(pack.files.length, 4, '缺 url / 缺 path 的文件应被丢弃');
    assert.deepEqual(
      pack.files.map((f) => f.id),
      fixture.nodeFiles.map((f) => f.id),
    );
    for (const [index, file] of pack.files.entries()) {
      const expected = fixture.nodeFiles[index];
      assert.equal(file.name, expected.name);
      assert.equal(file.path, expected.path);
      assert.equal(file.url, expected.url);
      assert.equal(file.sha256, expected.sha256);
      assert.equal(file.sizeBytes, expected.sizeBytes);
      assert.equal(file.note, undefined);
    }
    // 原有 install 内容不受影响
    assert.equal(install.models.length, 2);
    assert.equal(install.workflow.target, WORKFLOW_TARGET);
    assert.equal(install.methods.length, 1);
    assert.equal(install.notes.length, 1);
    // 安装状态也把节点文件计入（7 项缺失）
    assert.equal(
      list[0].installStatus.missing.length,
      7,
      JSON.stringify(list[0].installStatus).slice(0, 600),
    );
    assert.equal(list[0].installStatus.items.filter((i) => i.kind === 'node').length, 4);

    // 没有任何文件被 listPlugins 写出（installDir 尚未创建）
    assert.equal(await fileExists(fixture.installDir), false);
  } finally {
    await fixture.cleanup();
  }
});

test('pluginHost runPlugin 安装门槛：仅缺自定义节点文件时也拦截运行，错误可读并包含节点缺失数', async () => {
  const fixture = await createRealrestorerFixture();
  try {
    const { pluginsRoot, pluginDir, installDir } = fixture;
    const settings = settingsFor(installDir);
    // 写入模型与工作流（模拟只有节点文件缺失）
    for (const model of fixture.modelFiles) {
      const target = targetPathFor(installDir, model.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, model.content);
    }
    const workflowTarget = targetPathFor(installDir, WORKFLOW_TARGET);
    await fs.mkdir(path.dirname(workflowTarget), { recursive: true });
    await fs.writeFile(workflowTarget, fixture.workflowContent);

    const check = await checkPluginInstall({
      pluginsRoot,
      pluginId: PLUGIN_ID,
      getSettings: () => settings,
    });
    assert.equal(check.ok, true);
    assert.equal(check.installed, false);
    assert.equal(check.missing.length, 4);
    assert.ok(check.missing.every((item) => item.kind === 'node'));

    const res = await runPlugin({
      pluginsRoot,
      getSettings: () => settings,
      request: {
        pluginId: PLUGIN_ID,
        image: 'data:image/png;base64,iVBORw0KGgo=',
        provider: { kind: 'comfyui', id: 'local', type: 'local-comfyui' },
        prompt: 'Restore the photo.',
      },
      log: quietLog,
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /插件安装不完整/);
    assert.match(res.error, /缺少 4 项模型\/工作流\/自定义节点/);
    assert.match(res.error, /自定义节点 4 项/);
    assert.match(res.error, /安装检查/);
    // 门槛发生在任何执行/网络之前：节点文件仍不存在
    for (const node of fixture.nodeFiles) {
      assert.equal(
        await fileExists(targetPathFor(installDir, `${NODE_PACK_TARGET}/${node.path}`)),
        false,
      );
    }

    // 再删除工作流（此时节点文件 + 工作流共缺 5 项）用于核对缺失计数
    await fs.rm(workflowTarget);
    const noWorkflow = await checkPluginInstall({
      pluginsRoot,
      pluginId: PLUGIN_ID,
      getSettings: () => settings,
    });
    assert.equal(noWorkflow.missing.length, 5);
  } finally {
    await fixture.cleanup();
  }
});
