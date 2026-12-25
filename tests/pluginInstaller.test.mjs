/**
 * 插件安装器测试（全部本地 mock，不访问外网）：
 *   - isInstallableManifest / resolvePluginDownloadUrls（MOGUYA_HF_ENDPOINT 重写、hf-mirror 兜底 URL）
 *   - evaluateInstallStatus：未填/相对 installDir、Qwen 缺失 6 项（SD 专项缺失 2 项）、大小不符、完整、工作流模板缺失
 *   - 真实插件副本 + 小模型文件（copy 真实插件后改 manifest 的 sizeBytes/sha256，绝不写 Qwen 16.6 GiB / SD 3.97 GiB / FLUX 27.3 GiB 真实模型）
 *   - 新增 3 插件安装端到端：提示词修图 5 项/4 下载、扩图 6 项/5 下载（含 Outpaint LoRA）、提示词画图 5 项/4 下载
 *   - start → 轮询 getPluginInstallJob → done：模型/工作流落盘、进度、重复启动、已安装短路
 *   - 失败路径：大小/SHA 校验失败、HTTP 404、路径越界；job error、错误信息与临时文件清理
 *   - 未设置 MOGUYA_HF_ENDPOINT 时 HF 失败回退 hf-mirror（用 fetch 重定向到本地 mock，不连外网）
 *   - pluginHost 的 check/start 包装：未知插件、不可安装插件、非法 id
 */
import test, { beforeEach } from 'node:test';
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
  startPluginInstall as startHostInstall,
} from '../server/pluginHost.mjs';
import {
  REAL_PLUGIN_ID,
  SD15_PLUGIN_ID,
  FLUX_PLUGIN_ID,
  PROMPT_EDIT_PLUGIN_ID,
  OUTPAINT_PLUGIN_ID,
  TEXT_TO_IMAGE_PLUGIN_ID,
  PLUGINS_ROOT,
  clearMoguyaEnv,
  cleanupTempDir,
  createQwenPluginFixture,
  createSd15PluginFixture,
  createFluxPluginFixture,
  createPromptEditPluginFixture,
  createOutpaintPluginFixture,
  createTextToImagePluginFixture,
  makeTempDir,
  quietLog,
  seedInstallDir,
  startMockModelFiles,
  writeLlmFixturePlugin,
} from './helpers/mockServers.mjs';

const EXPECTED_MODEL_TARGETS = [
  'models/diffusion_models/qwen_image_2.1_int8_convrot.safetensors',
  'models/text_encoders/qwen3vl_8b_int8_convrot.safetensors',
  'models/vae/qwen_image_2.1_vae_bf16.safetensors',
  'models/loras/p_q_image_2.1_6_steps_v0.2_comfyui_bf16.safetensors',
  'models/loras/p_q_image_2.1_remove_object_6_steps_v0.1_comfyui_bf16.safetensors',
];
const EXPECTED_WORKFLOW_TARGET = 'user/default/workflows/moguya/qwen-image-2.1-remove-object.api.json';
const EXPECTED_WORKFLOW_SOURCE = 'workflows/qwen-image-2.1-remove-object.api.json';

beforeEach(() => {
  resetPluginInstallJobs();
});

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function modelTargetPath(installDir, relPath) {
  return path.join(installDir, ...relPath.split('/'));
}

function workflowTargetPath(manifest, installDir) {
  return path.join(installDir, ...manifest.install.workflow.target.split('/'));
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

async function waitForInstallJob(pluginId, { timeoutMs = 15_000, observe } = {}) {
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

// ---------------------------------------------------------------------------
// 纯函数 / 安装检查
// ---------------------------------------------------------------------------

test('isInstallableManifest 与 resolvePluginDownloadUrls：真实插件可安装；HF 地址重写与 hf-mirror 兜底', async () => {
  const restoreEnv = clearMoguyaEnv(['MOGUYA_HF_ENDPOINT']);
  try {
    const manifest = JSON.parse(
      await fs.readFile(path.join(PLUGINS_ROOT, REAL_PLUGIN_ID, 'plugin.json'), 'utf8'),
    );
    assert.equal(isInstallableManifest(manifest), true);
    assert.equal(isInstallableManifest(null), false);
    assert.equal(isInstallableManifest({}), false);
    assert.equal(isInstallableManifest({ type: 'llm', install: manifest.install }), false);
    assert.equal(isInstallableManifest({ type: 'local-comfyui' }), false);
    assert.equal(isInstallableManifest({ type: 'local-comfyui', install: {} }), false);
    // 只有模型 path 没有 url → 不算可安装模型
    assert.equal(
      isInstallableManifest({
        type: 'local-comfyui',
        install: { models: [{ path: 'models/a.safetensors' }] },
      }),
      false,
    );
    // 只有工作流计划也可安装
    assert.equal(
      isInstallableManifest({
        type: 'local-comfyui',
        install: { workflow: { source: 'workflows/a.json', target: 'user/default/workflows/a.json' } },
      }),
      true,
    );

    const hfUrl =
      'https://huggingface.co/Comfy-Org/Qwen-Image-2.1/resolve/main/vae/qwen_image_2.1_vae_bf16.safetensors';
    const mirrorUrl =
      'https://hf-mirror.com/Comfy-Org/Qwen-Image-2.1/resolve/main/vae/qwen_image_2.1_vae_bf16.safetensors';

    // 未设置 MOGUYA_HF_ENDPOINT：直连 HF 后回退 hf-mirror
    assert.deepEqual(resolvePluginDownloadUrls(hfUrl), [hfUrl, mirrorUrl]);
    // 非 HF 地址不生成镜像
    assert.deepEqual(resolvePluginDownloadUrls('https://example.com/a.bin'), [
      'https://example.com/a.bin',
    ]);
    // query 保留
    assert.deepEqual(resolvePluginDownloadUrls(`${hfUrl}?download=true`), [
      `${hfUrl}?download=true`,
      `${mirrorUrl}?download=true`,
    ]);
    assert.deepEqual(resolvePluginDownloadUrls(''), []);
    assert.deepEqual(resolvePluginDownloadUrls('   '), []);

    // 设置 MOGUYA_HF_ENDPOINT：HF 地址重写到镜像（尾斜杠归一化、保留路径与 query），不再追加 hf-mirror
    process.env.MOGUYA_HF_ENDPOINT = 'http://127.0.0.1:4321/mirror/';
    assert.deepEqual(resolvePluginDownloadUrls(hfUrl), [
      'http://127.0.0.1:4321/mirror/Comfy-Org/Qwen-Image-2.1/resolve/main/vae/qwen_image_2.1_vae_bf16.safetensors',
    ]);
    assert.deepEqual(resolvePluginDownloadUrls(`${hfUrl}?download=true`), [
      'http://127.0.0.1:4321/mirror/Comfy-Org/Qwen-Image-2.1/resolve/main/vae/qwen_image_2.1_vae_bf16.safetensors?download=true',
    ]);
    // 非 HF 地址不受重写影响
    assert.deepEqual(resolvePluginDownloadUrls('https://example.com/a.bin'), [
      'https://example.com/a.bin',
    ]);
  } finally {
    restoreEnv();
  }
});

test('evaluateInstallStatus：未填/相对 installDir 报错；缺失 6 项、大小不符、完整安装与工作流模板缺失', async () => {
  const fixture = await createQwenPluginFixture({ seed: false });
  try {
    const { manifest, pluginDir, installDir } = fixture;
    assert.deepEqual(
      manifest.install.models.map((m) => m.path),
      EXPECTED_MODEL_TARGETS,
    );
    assert.equal(manifest.install.workflow.target, EXPECTED_WORKFLOW_TARGET);
    const workflowSourceSize = (
      await fs.stat(path.join(pluginDir, ...EXPECTED_WORKFLOW_SOURCE.split('/')))
    ).size;
    const expectedTotal =
      manifest.install.models.reduce((sum, m) => sum + m.sizeBytes, 0) + workflowSourceSize;

    // 1) 未填写安装目录
    let status = await evaluateInstallStatus({ manifest, pluginDir, settings: {} });
    assert.equal(status.ok, false);
    assert.equal(status.applicable, true);
    assert.equal(status.installed, false);
    assert.equal(status.canInstall, false);
    assert.equal(status.installDir, '');
    assert.deepEqual(status.items, []);
    assert.deepEqual(status.missing, []);
    assert.equal(status.totalBytes, expectedTotal);
    assert.equal(status.missingBytes, 0);
    assert.match(status.error, /尚未填写本地 ComfyUI 安装目录/);
    assert.match(status.error, /配置 → 本地 ComfyUI/);

    status = await evaluateInstallStatus({
      manifest,
      pluginDir,
      settings: { localComfyui: { installDir: '   ' } },
    });
    assert.equal(status.ok, false);
    assert.match(status.error, /尚未填写本地 ComfyUI 安装目录/);

    // 2) 相对路径
    status = await evaluateInstallStatus({
      manifest,
      pluginDir,
      settings: { localComfyui: { installDir: 'ComfyUI' } },
    });
    assert.equal(status.ok, false);
    assert.equal(status.installed, false);
    assert.equal(status.installDir, 'ComfyUI');
    assert.equal(status.totalBytes, expectedTotal);
    assert.match(status.error, /必须是绝对路径/);

    // 3) 空目录 → 5 个模型 + 1 个工作流全部缺失
    const missing = await evaluateInstallStatus({
      manifest,
      pluginDir,
      settings: { localComfyui: { installDir } },
    });
    assert.equal(missing.ok, true);
    assert.equal(missing.applicable, true);
    assert.equal(missing.installed, false);
    assert.equal(missing.canInstall, true);
    assert.equal(missing.installDir, path.resolve(installDir));
    assert.equal(missing.items.length, 6);
    assert.equal(missing.missing.length, 6);
    assert.equal(missing.totalBytes, expectedTotal);
    assert.equal(missing.missingBytes, expectedTotal);
    assert.equal(typeof missing.checkedAt, 'number');

    const modelItems = missing.items.filter((item) => item.kind === 'model');
    assert.deepEqual(
      modelItems.map((item) => item.target),
      EXPECTED_MODEL_TARGETS,
    );
    for (const item of modelItems) {
      assert.equal(item.required, true);
      assert.equal(item.installed, false);
      assert.equal(item.status, 'missing');
      assert.equal(item.targetPath, path.resolve(installDir, ...item.target.split('/')));
      assert.equal(item.missingReason, '文件不存在');
      assert.match(item.url, /^https:\/\/huggingface\.co\//);
      assert.match(item.sha256, /^[0-9a-f]{64}$/);
      assert.ok(item.sizeBytes > 0);
      assert.ok(item.name.length > 0);
    }
    const workflowItem = missing.items.find((item) => item.kind === 'workflow');
    assert.ok(workflowItem);
    assert.equal(workflowItem.target, EXPECTED_WORKFLOW_TARGET);
    assert.equal(workflowItem.targetPath, path.resolve(installDir, ...EXPECTED_WORKFLOW_TARGET.split('/')));
    assert.equal(workflowItem.installed, false);
    assert.equal(workflowItem.status, 'missing');
    assert.equal(workflowItem.sizeBytes, workflowSourceSize);
    assert.equal(workflowItem.url, undefined);
    assert.equal(workflowItem.missingReason, '文件不存在');
    assert.deepEqual(
      missing.missing.map((item) => item.id),
      [...manifest.install.models.map((m) => m.id), manifest.install.workflow.id],
    );

    // 4) 写入真实小文件与工作流 → 已安装
    await seedInstallDir({
      installDir,
      pluginDir,
      manifest,
      modelFiles: fixture.modelFiles,
    });
    const installed = await evaluateInstallStatus({
      manifest,
      pluginDir,
      settings: { localComfyui: { installDir } },
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.installed, true);
    assert.equal(installed.canInstall, true);
    assert.deepEqual(installed.missing, []);
    assert.equal(installed.missingBytes, 0);
    assert.equal(installed.totalBytes, expectedTotal);
    assert.equal(installed.items.length, 6);
    for (const item of installed.items) {
      assert.equal(item.installed, true);
      assert.equal(item.status, 'installed');
      assert.equal(item.missingReason, undefined);
    }

    // 5) 大小不符 → 视为缺失并给出原因
    const firstTarget = modelTargetPath(installDir, manifest.install.models[0].path);
    await fs.writeFile(firstTarget, fixture.modelFiles[0].content.subarray(0, 10));
    const mismatch = await evaluateInstallStatus({
      manifest,
      pluginDir,
      settings: { localComfyui: { installDir } },
    });
    assert.equal(mismatch.ok, true);
    assert.equal(mismatch.installed, false);
    assert.equal(mismatch.missing.length, 1);
    assert.equal(mismatch.missing[0].id, manifest.install.models[0].id);
    assert.equal(mismatch.missing[0].installed, false);
    assert.equal(mismatch.missing[0].status, 'missing');
    assert.match(mismatch.missing[0].missingReason, /文件大小不符/);
    assert.ok(mismatch.missing[0].missingReason.includes(String(fixture.modelFiles[0].sizeBytes)));
    assert.equal(mismatch.missingBytes, fixture.modelFiles[0].sizeBytes);
    await fs.writeFile(firstTarget, fixture.modelFiles[0].content);

    // 6) 工作流目标缺失 → 视为缺失；目标目录存在但文件被删也一样
    await fs.rm(workflowTargetPath(manifest, installDir));
    const missingWorkflow = await evaluateInstallStatus({
      manifest,
      pluginDir,
      settings: { localComfyui: { installDir } },
    });
    assert.equal(missingWorkflow.installed, false);
    assert.equal(missingWorkflow.missing.length, 1);
    assert.equal(missingWorkflow.missing[0].kind, 'workflow');
    assert.equal(missingWorkflow.missing[0].status, 'missing');
    assert.equal(missingWorkflow.missingBytes, workflowSourceSize);

    // 7) 随附工作流模板缺失 → 整体检查失败（与 installDir 是否为空无关）
    await fs.rm(path.join(pluginDir, ...EXPECTED_WORKFLOW_SOURCE.split('/')));
    const broken = await evaluateInstallStatus({
      manifest,
      pluginDir,
      settings: { localComfyui: { installDir } },
    });
    assert.equal(broken.ok, false);
    assert.equal(broken.installed, false);
    assert.equal(broken.canInstall, false);
    assert.match(broken.error, /插件随附的工作流模板缺失/);
    assert.deepEqual(broken.items, []);
  } finally {
    await fixture.cleanup();
  }
});

test('evaluateInstallStatus：非安装计划 applicable=false；模型/工作流源越界在检查与启动前拒绝；工作流目标越界在任务中拒绝且不写出目录', async () => {
  const fixture = await createQwenPluginFixture({ seed: false });
  try {
    const { manifest, pluginDir, installDir } = fixture;
    const settings = { localComfyui: { installDir } };

    const nonInstallable = await evaluateInstallStatus({
      manifest: { ...manifest, type: 'llm' },
      pluginDir,
      settings,
    });
    assert.deepEqual(nonInstallable, {
      ok: true,
      applicable: false,
      installed: true,
      canInstall: false,
      installDir: '',
      items: [],
      missing: [],
      missingBytes: 0,
      totalBytes: 0,
    });

    const outsideMarker = path.join(fixture.tmp, 'escaped-model.safetensors');
    const outsideWorkflow = path.join(fixture.tmp, 'escaped-workflow.json');
    const blockedCases = [
      [
        '模型路径含 ..',
        (m) => {
          m.install.models[0].path = '../escaped-model.safetensors';
        },
        /安装路径非法/,
      ],
      [
        '模型绝对路径',
        (m) => {
          m.install.models[0].path = outsideMarker;
        },
        /安装路径非法/,
      ],
      [
        '工作流源文件越出插件目录',
        (m) => {
          m.install.workflow.source = '../escaped-workflow.json';
        },
        /工作流源文件路径越出安装目录/,
      ],
    ];

    for (const [label, mutate, pattern] of blockedCases) {
      const bad = structuredClone(manifest);
      mutate(bad);
      const status = await evaluateInstallStatus({ manifest: bad, pluginDir, settings });
      assert.equal(status.ok, false, `${label} 应检查失败`);
      assert.equal(status.installed, false);
      assert.equal(status.canInstall, false);
      assert.match(status.error, pattern, `${label}: ${status.error}`);

      // 直接启动安装也必须拒绝，且不产生任务、不写越界文件
      resetPluginInstallJobs();
      const started = await startPluginInstall({
        manifest: bad,
        pluginDir,
        settings,
        log: quietLog,
      });
      assert.equal(started.ok, false, `${label} 不应启动安装`);
      assert.match(started.error, pattern, `${label}: ${started.error}`);
      assert.equal(getPluginInstallJob(REAL_PLUGIN_ID), null, `${label} 不应创建任务`);
    }

    // 工作流目标越界：evaluateInstallStatus 把它视为「缺失 + missingReason」（不整体失败），
    // 真正执行安装任务时 resolveWithin 拒绝写入 → job error，且不产生任何越界文件。
    const workflowOnly = structuredClone(manifest);
    workflowOnly.install.models = [];
    const targetCases = [
      ['工作流目标含 ..', '../escaped-workflow.json', /越出安装目录/],
      ['工作流目标为绝对路径', outsideWorkflow, /不能使用绝对路径/],
    ];
    for (const [label, target, pattern] of targetCases) {
      const bad = structuredClone(workflowOnly);
      bad.install.workflow.target = target;
      const status = await evaluateInstallStatus({ manifest: bad, pluginDir, settings });
      assert.equal(status.ok, true, `${label} 在 evaluate 阶段按缺失项报告`);
      assert.equal(status.installed, false);
      assert.equal(status.missing.length, 1);
      assert.equal(status.missing[0].kind, 'workflow');
      assert.equal(status.missing[0].targetPath, '');
      assert.match(status.missing[0].missingReason, pattern, `${label}: ${status.missing[0].missingReason}`);

      resetPluginInstallJobs();
      const started = await startPluginInstall({
        manifest: bad,
        pluginDir,
        settings,
        log: quietLog,
      });
      assert.equal(started.ok, true, `${label} 应创建任务（任务内拒绝）`);
      const job = await waitForInstallJob(REAL_PLUGIN_ID);
      assert.equal(job.state, 'error', `${label} 任务应失败`);
      assert.match(job.error, pattern, `${label}: ${job.error}`);
      assert.equal(job.files[0].status, 'error');
      assert.equal(job.doneBytes, 0);
      resetPluginInstallJobs();
    }
    assert.equal(await fileExists(outsideMarker), false, '不应写出安装目录外的模型文件');
    assert.equal(await fileExists(outsideWorkflow), false, '不应写出安装目录外的工作流文件');
    assert.equal(
      await fileExists(path.join(fixture.tmp, 'escaped-workflow.json')),
      false,
      '不应写出安装目录外的工作流文件（相对 ..）',
    );
  } finally {
    await fixture.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 安装端到端（MOGUYA_HF_ENDPOINT → 本地 mock）
// ---------------------------------------------------------------------------

test('安装端到端：MOGUYA_HF_ENDPOINT 重写、missing 6 → start → 进度/轮询 done → 文件与工作流落盘 → check 已安装 → 重复启动短路', async () => {
  const restoreEnv = clearMoguyaEnv();
  const fixture = await createQwenPluginFixture({ seed: false });
  let mock;
  try {
    const { manifest, pluginDir, pluginsRoot, installDir } = fixture;
    const files = modelFilesToHfMap(manifest, fixture.modelFiles);
    // 给每个文件一点下载延迟，便于观察 running 进度与 alreadyRunning。
    mock = await startMockModelFiles({ files, delayMs: 50 });
    process.env.MOGUYA_HF_ENDPOINT = mock.baseUrl;

    const settings = {
      localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir },
    };
    const getSettings = () => settings;
    const workflowSource = path.join(pluginDir, ...EXPECTED_WORKFLOW_SOURCE.split('/'));
    const workflowSourceContent = await fs.readFile(workflowSource);

    const beforeCheck = await checkPluginInstall({
      pluginsRoot,
      pluginId: REAL_PLUGIN_ID,
      getSettings,
    });
    assert.equal(beforeCheck.ok, true);
    assert.equal(beforeCheck.installed, false);
    assert.equal(beforeCheck.missing.length, 6);
    assert.equal(beforeCheck.missingBytes, beforeCheck.totalBytes);
    assert.ok(beforeCheck.missingBytes > 0);
    assert.equal(beforeCheck.canInstall, true);

    const started = await startHostInstall({
      pluginsRoot,
      pluginId: REAL_PLUGIN_ID,
      getSettings,
      log: quietLog,
    });
    assert.equal(started.ok, true, started.ok ? '' : started.error);
    assert.ok(started.job, '应返回安装任务');
    assert.equal(started.job.pluginId, REAL_PLUGIN_ID);
    assert.equal(started.job.state, 'running');
    assert.equal(started.job.phase, 'downloading');
    assert.equal(started.job.installDir, path.resolve(installDir));
    assert.equal(started.job.totalBytes, beforeCheck.missingBytes);
    assert.equal(started.job.doneBytes, 0);
    assert.equal(started.job.error, null);
    assert.deepEqual(
      started.job.files.map((f) => f.id),
      [...manifest.install.models.map((m) => m.id), manifest.install.workflow.id],
    );
    assert.deepEqual(
      started.job.files.map((f) => f.kind),
      ['model', 'model', 'model', 'model', 'model', 'workflow'],
    );
    assert.ok(started.job.files.every((f) => f.status === 'pending' && f.doneBytes === 0));

    // 任务运行中再次 start：返回 alreadyRunning，不重复创建任务
    const duplicate = await startHostInstall({
      pluginsRoot,
      pluginId: REAL_PLUGIN_ID,
      getSettings,
      log: quietLog,
    });
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.alreadyRunning, true);
    assert.equal(duplicate.job.pluginId, REAL_PLUGIN_ID);
    assert.equal(duplicate.job.state, 'running');

    // 轮询任务：应观察到 running 且已有部分字节进度
    let sawRunningProgress = false;
    const done = await waitForInstallJob(REAL_PLUGIN_ID, {
      timeoutMs: 15_000,
      observe(job) {
        if (job.state === 'running' && job.doneBytes > 0 && job.doneBytes < job.totalBytes) {
          sawRunningProgress = true;
        }
      },
    });
    assert.equal(done.state, 'done', done.error || '');
    assert.equal(done.phase, 'done');
    assert.equal(done.error, null);
    assert.equal(done.doneBytes, done.totalBytes);
    assert.equal(done.current, null);
    assert.equal(typeof done.startedAt, 'number');
    assert.equal(typeof done.finishedAt, 'number');
    assert.ok(done.finishedAt >= done.startedAt);
    assert.equal(done.files.length, 6);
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

    // 文件落盘：模型内容/大小与 mock 一致；工作流复制到 target
    for (const [index, { path: relPath, content }] of fixture.modelFiles.entries()) {
      const target = modelTargetPath(installDir, relPath);
      assert.ok(await fileExists(target), `模型应落盘：${relPath}`);
      const written = await fs.readFile(target);
      assert.equal(written.length, manifest.install.models[index].sizeBytes);
      assert.ok(written.equals(content), `模型内容应与 mock 一致：${relPath}`);
    }
    const workflowTarget = workflowTargetPath(manifest, installDir);
    assert.ok(await fileExists(workflowTarget), '工作流应复制到 installDir');
    const copiedWorkflow = await fs.readFile(workflowTarget);
    assert.ok(copiedWorkflow.equals(workflowSourceContent), '工作流内容应与插件模板一致');
    const allFiles = await listFilesRecursive(installDir);
    assert.equal(allFiles.length, 6);
    assert.equal(
      allFiles.some((f) => f.includes('.moguya-part-')),
      false,
      '成功安装后不应残留 .moguya-part- 临时文件',
    );

    // 所有下载都打到 mock，且每个模型只请求一次（MOGUYA_HF_ENDPOINT 生效，无 hf-mirror 请求）
    assert.equal(mock.state.fileRequests.length, 5);
    assert.deepEqual(
      mock.state.fileRequests.map((r) => r.path).sort(),
      Object.keys(files).sort(),
    );
    assert.equal(
      mock.state.requests.some((r) => r.path.startsWith('/Comfy-Org') || r.path.startsWith('/PrunaAI')),
      true,
    );

    // 完成后 check 已安装，listPlugins 合并 installStatus
    const afterCheck = await checkPluginInstall({
      pluginsRoot,
      pluginId: REAL_PLUGIN_ID,
      getSettings,
    });
    assert.equal(afterCheck.ok, true);
    assert.equal(afterCheck.installed, true);
    assert.deepEqual(afterCheck.missing, []);
    assert.equal(afterCheck.missingBytes, 0);
    assert.equal(afterCheck.items.length, 6);
    assert.equal(afterCheck.totalBytes, beforeCheck.totalBytes);

    const list = await listPlugins({ pluginsRoot, getSettings, log: quietLog });
    assert.equal(list.length, 1);
    assert.equal(list[0].id, REAL_PLUGIN_ID);
    assert.equal(list[0].installStatus.installed, true);
    assert.equal(list[0].installStatus.missing.length, 0);
    assert.equal(list[0].installStatus.items.length, 6);

    // 安装完成后再 start：alreadyInstalled，不下载
    const again = await startHostInstall({
      pluginsRoot,
      pluginId: REAL_PLUGIN_ID,
      getSettings,
      log: quietLog,
    });
    assert.equal(again.ok, true);
    assert.equal(again.alreadyInstalled, true);
    assert.equal(again.job, null);
    assert.equal(mock.state.fileRequests.length, 5, '已安装后不应再发起下载');

    // 未知插件 / 空 id 的 job 查询返回 null
    assert.equal(getPluginInstallJob('no-such-plugin'), null);
    assert.equal(getPluginInstallJob(''), null);
    assert.equal(getHostInstallJob('no-such-plugin'), null);
  } finally {
    await mock?.close();
    restoreEnv();
    await fixture.cleanup();
  }
});

test('SD 1.5 安装端到端：仅 1 个 checkpoint + 1 个工作流（缺失 2 → 只下载 1 次 → done → installStatus 已安装）', async () => {
  const restoreEnv = clearMoguyaEnv();
  const fixture = await createSd15PluginFixture({ seed: false });
  let mock;
  try {
    const { manifest, pluginDir, pluginsRoot, installDir } = fixture;
    assert.equal(manifest.install.models.length, 1);
    assert.equal(manifest.install.models[0].path, 'models/checkpoints/sd-v1-5-inpainting.ckpt');
    assert.equal(
      manifest.install.workflow.target,
      'user/default/workflows/moguya/sd15-inpainting.api.json',
    );

    const files = modelFilesToHfMap(manifest, fixture.modelFiles);
    assert.deepEqual(Object.keys(files), [
      '/runwayml/stable-diffusion-inpainting/resolve/main/sd-v1-5-inpainting.ckpt',
    ]);
    mock = await startMockModelFiles({ files, delayMs: 30 });
    process.env.MOGUYA_HF_ENDPOINT = mock.baseUrl;

    const settings = {
      localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir },
    };
    const getSettings = () => settings;

    // 缺失 2 项：1 个模型 + 1 个工作流
    const before = await checkPluginInstall({
      pluginsRoot,
      pluginId: SD15_PLUGIN_ID,
      getSettings,
    });
    assert.equal(before.ok, true);
    assert.equal(before.installed, false);
    assert.equal(before.missing.length, 2);
    assert.equal(before.items.length, 2);
    assert.deepEqual(
      before.missing.map((item) => item.kind),
      ['model', 'workflow'],
    );
    assert.equal(before.missingBytes, before.totalBytes);
    const workflowSourceSize = (
      await fs.stat(path.join(pluginDir, ...manifest.install.workflow.source.split('/')))
    ).size;
    assert.equal(before.totalBytes, fixture.modelFiles[0].sizeBytes + workflowSourceSize);

    const started = await startHostInstall({
      pluginsRoot,
      pluginId: SD15_PLUGIN_ID,
      getSettings,
      log: quietLog,
    });
    assert.equal(started.ok, true, started.ok ? '' : started.error);
    assert.equal(started.job.pluginId, SD15_PLUGIN_ID);
    assert.equal(started.job.files.length, 2);
    assert.deepEqual(
      started.job.files.map((f) => f.kind),
      ['model', 'workflow'],
    );

    const done = await waitForInstallJob(SD15_PLUGIN_ID);
    assert.equal(done.state, 'done', done.error || '');
    assert.equal(done.files.length, 2);
    assert.equal(done.doneBytes, done.totalBytes);
    assert.ok(done.files.every((f) => f.status === 'done' && f.doneBytes === f.sizeBytes));
    assert.equal(mock.state.fileRequests.length, 1, 'SD 只有 1 个模型，应只下载 1 次');
    assert.equal(
      mock.state.fileRequests[0].path,
      new URL(manifest.install.models[0].url).pathname,
    );

    // 1 个模型 + 1 个工作流落盘，无临时文件残留
    const modelTarget = modelTargetPath(installDir, manifest.install.models[0].path);
    assert.ok(await fileExists(modelTarget), 'checkpoint 应落盘到 models/checkpoints/');
    assert.ok(
      (await fs.readFile(modelTarget)).equals(fixture.modelFiles[0].content),
      '模型内容应与 mock 一致',
    );
    const workflowTarget = workflowTargetPath(manifest, installDir);
    assert.ok(await fileExists(workflowTarget), '工作流应复制到 installDir');
    const allFiles = await listFilesRecursive(installDir);
    assert.equal(allFiles.length, 2);
    assert.equal(allFiles.some((f) => f.includes('.moguya-part-')), false);

    // 完成后 installStatus 为 true：items 2、missing 0
    const after = await checkPluginInstall({
      pluginsRoot,
      pluginId: SD15_PLUGIN_ID,
      getSettings,
    });
    assert.equal(after.ok, true);
    assert.equal(after.installed, true);
    assert.equal(after.items.length, 2);
    assert.deepEqual(after.missing, []);
    const list = await listPlugins({ pluginsRoot, getSettings, log: quietLog });
    assert.equal(list.length, 1);
    assert.equal(list[0].id, SD15_PLUGIN_ID);
    assert.equal(list[0].installStatus.installed, true);
    assert.equal(list[0].installStatus.items.length, 2);
    assert.equal(list[0].installStatus.missing.length, 0);
  } finally {
    await mock?.close();
    restoreEnv();
    await fixture.cleanup();
  }
});

test('FLUX.1 Fill Dev 安装端到端：5 个模型/LoRA + 1 个工作流（缺失 6 → 只下载 5 次 → done → 6 项已安装）', async () => {
  const restoreEnv = clearMoguyaEnv();
  const fixture = await createFluxPluginFixture({ seed: false });
  let mock;
  try {
    const { manifest, pluginDir, pluginsRoot, installDir } = fixture;
    assert.equal(manifest.install.models.length, 5);
    assert.deepEqual(
      manifest.install.models.map((model) => model.path),
      [
        'models/diffusion_models/flux1-fill-dev.safetensors',
        'models/text_encoders/clip_l.safetensors',
        'models/text_encoders/t5xxl_fp8_e4m3fn.safetensors',
        'models/vae/ae.safetensors',
        'models/loras/removal_timestep_alpha-2-1740.safetensors',
      ],
    );
    assert.deepEqual(
      manifest.install.models.map((model) => model.kind),
      ['diffusion_model', 'text_encoder', 'text_encoder', 'vae', 'lora'],
    );
    assert.equal(
      manifest.install.workflow.target,
      'user/default/workflows/moguya/flux1-fill-dev.api.json',
    );

    const files = modelFilesToHfMap(manifest, fixture.modelFiles);
    assert.equal(Object.keys(files).length, 5, '5 个模型/LoRA 对应 5 个 HF 下载地址');
    mock = await startMockModelFiles({ files, delayMs: 30 });
    process.env.MOGUYA_HF_ENDPOINT = mock.baseUrl;

    const settings = {
      localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir },
    };
    const getSettings = () => settings;

    // 缺失 6 项：5 个模型/LoRA + 1 个工作流
    const before = await checkPluginInstall({
      pluginsRoot,
      pluginId: FLUX_PLUGIN_ID,
      getSettings,
    });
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
      [
        'flux1-fill-dev',
        'flux1-clip-l',
        'flux1-t5xxl-fp8',
        'flux1-ae',
        'flux1-object-removal-lora',
        'flux1-fill-dev-api-workflow',
      ],
    );
    assert.equal(before.missingBytes, before.totalBytes);
    assert.equal(before.canInstall, true);
    const workflowSourceSize = (
      await fs.stat(path.join(pluginDir, ...manifest.install.workflow.source.split('/')))
    ).size;
    assert.equal(
      before.totalBytes,
      fixture.modelFiles.reduce((sum, file) => sum + file.sizeBytes, 0) + workflowSourceSize,
      'FLUX 总大小 = 5 个小模型文件 + 工作流模板',
    );

    const started = await startHostInstall({
      pluginsRoot,
      pluginId: FLUX_PLUGIN_ID,
      getSettings,
      log: quietLog,
    });
    assert.equal(started.ok, true, started.ok ? '' : started.error);
    assert.equal(started.job.pluginId, FLUX_PLUGIN_ID);
    assert.equal(started.job.files.length, 6);
    assert.deepEqual(
      started.job.files.map((f) => f.kind),
      ['model', 'model', 'model', 'model', 'model', 'workflow'],
    );

    const done = await waitForInstallJob(FLUX_PLUGIN_ID);
    assert.equal(done.state, 'done', done.error || '');
    assert.equal(done.files.length, 6);
    assert.equal(done.doneBytes, done.totalBytes);
    assert.ok(done.files.every((f) => f.status === 'done' && f.doneBytes === f.sizeBytes));
    assert.equal(mock.state.fileRequests.length, 5, 'FLUX 只有 5 个模型/LoRA，应只下载 5 次');
    assert.deepEqual(
      mock.state.fileRequests.map((r) => r.path).sort(),
      manifest.install.models.map((model) => new URL(model.url).pathname).sort(),
      '应逐个下载 5 个模型的 HF 地址（经 MOGUYA_HF_ENDPOINT 重写）',
    );
    assert.ok(
      mock.state.fileRequests.every((r) => files[r.path]),
      '所有下载都应命中本地 mock 文件',
    );

    // 5 个模型/LoRA + 1 个工作流落盘，内容一致，无临时文件残留
    const allFiles = await listFilesRecursive(installDir);
    assert.equal(allFiles.length, 6);
    assert.equal(allFiles.some((f) => f.includes('.moguya-part-')), false);
    for (const [index, model] of manifest.install.models.entries()) {
      const target = modelTargetPath(installDir, model.path);
      assert.ok(await fileExists(target), `${model.path} 应落盘`);
      assert.ok(
        (await fs.readFile(target)).equals(fixture.modelFiles[index].content),
        `${model.path} 内容应与 mock 一致`,
      );
    }
    const workflowTarget = workflowTargetPath(manifest, installDir);
    assert.ok(await fileExists(workflowTarget), 'FLUX 工作流应复制到 installDir');
    assert.equal(
      await fs.readFile(workflowTarget, 'utf8'),
      await fs.readFile(path.join(pluginDir, ...manifest.install.workflow.source.split('/')), 'utf8'),
      '安装后的工作流应与插件随附模板一致',
    );

    // 完成后 installStatus 为 true：items 6、missing 0
    const after = await checkPluginInstall({
      pluginsRoot,
      pluginId: FLUX_PLUGIN_ID,
      getSettings,
    });
    assert.equal(after.ok, true);
    assert.equal(after.installed, true);
    assert.equal(after.items.length, 6);
    assert.deepEqual(after.missing, []);
    assert.equal(after.missingBytes, 0);
    const list = await listPlugins({ pluginsRoot, getSettings, log: quietLog });
    assert.equal(list.length, 1);
    assert.equal(list[0].id, FLUX_PLUGIN_ID);
    assert.equal(list[0].installStatus.installed, true);
    assert.equal(list[0].installStatus.items.length, 6);
    assert.equal(list[0].installStatus.missing.length, 0);
  } finally {
    await mock?.close();
    restoreEnv();
    await fixture.cleanup();
  }
});

test('新增 3 插件安装端到端：提示词修图 5 项/4 下载、扩图 6 项/5 下载（含 Outpaint LoRA）、提示词画图 5 项/4 下载 → done/已安装', async () => {
  const restoreEnv = clearMoguyaEnv();
  try {
    const cases = [
      {
        id: PROMPT_EDIT_PLUGIN_ID,
        create: createPromptEditPluginFixture,
        models: 4,
        missing: 5,
        workflowId: 'qwen-image-2.1-prompt-edit-api',
        workflowSource: 'workflows/qwen-image-2.1-prompt-edit.api.json',
        workflowTarget: 'user/default/workflows/moguya/qwen-image-2.1-prompt-edit.api.json',
      },
      {
        id: OUTPAINT_PLUGIN_ID,
        create: createOutpaintPluginFixture,
        models: 5,
        missing: 6,
        workflowId: 'qwen-image-2.1-outpaint-api',
        workflowSource: 'workflows/qwen-image-2.1-outpaint.api.json',
        workflowTarget: 'user/default/workflows/moguya/qwen-image-2.1-outpaint.api.json',
      },
      {
        id: TEXT_TO_IMAGE_PLUGIN_ID,
        create: createTextToImagePluginFixture,
        models: 4,
        missing: 5,
        workflowId: 'qwen-image-2.1-text-to-image-api',
        workflowSource: 'workflows/qwen-image-2.1-text-to-image.api.json',
        workflowTarget: 'user/default/workflows/moguya/qwen-image-2.1-text-to-image.api.json',
      },
    ];

    for (const item of cases) {
      let fixture;
      let mock;
      try {
        fixture = await item.create({ seed: false });
        const { manifest, pluginDir, pluginsRoot, installDir } = fixture;
        assert.equal(manifest.install.models.length, item.models, `${item.id} 模型数`);
        assert.equal(manifest.install.workflow.id, item.workflowId);
        assert.equal(manifest.install.workflow.source, item.workflowSource);
        assert.equal(manifest.install.workflow.target, item.workflowTarget);

        const files = modelFilesToHfMap(manifest, fixture.modelFiles);
        assert.equal(Object.keys(files).length, item.models, `${item.id} 的模型 URL 应各不相同`);
        mock = await startMockModelFiles({ files, delayMs: 10 });
        process.env.MOGUYA_HF_ENDPOINT = mock.baseUrl;

        const settings = {
          localComfyui: { enabled: true, baseUrl: 'http://127.0.0.1:9', installDir },
        };
        const getSettings = () => settings;

        // 空目录：全部缺失（模型 + 工作流）
        const before = await checkPluginInstall({
          pluginsRoot,
          pluginId: item.id,
          getSettings,
        });
        assert.equal(before.ok, true, `${item.id}: check ok`);
        assert.equal(before.installed, false);
        assert.equal(before.missing.length, item.missing, `${item.id} 缺失项数`);
        assert.equal(before.items.length, item.missing);
        assert.equal(before.missingBytes, before.totalBytes);
        assert.equal(before.canInstall, true);
        assert.deepEqual(
          before.missing.map((x) => x.kind),
          [...Array(item.models).fill('model'), 'workflow'],
          `${item.id} 缺失项顺序`,
        );
        assert.equal(before.missing.at(-1).id, item.workflowId);
        assert.equal(before.missing.at(-1).target, item.workflowTarget);
        if (item.id === OUTPAINT_PLUGIN_ID) {
          const lora = before.missing.find((x) => x.id === 'pruna-outpaint-6step-lora');
          assert.ok(lora, '扩图安装计划应含 Outpaint 6 步 LoRA');
          assert.equal(lora.target, 'models/loras/p_q_image_2.1_outpaint_6_steps_v0.2_comfyui_bf16.safetensors');
          assert.equal(lora.sizeBytes, fixture.manifest.install.models[4].sizeBytes);
        }

        const started = await startHostInstall({
          pluginsRoot,
          pluginId: item.id,
          getSettings,
          log: quietLog,
        });
        assert.equal(started.ok, true, started.ok ? '' : started.error);
        assert.equal(started.job.pluginId, item.id);
        assert.equal(started.job.files.length, item.missing);
        assert.deepEqual(
          started.job.files.map((f) => f.kind),
          [...Array(item.models).fill('model'), 'workflow'],
        );

        const done = await waitForInstallJob(item.id);
        assert.equal(done.state, 'done', done.error || '');
        assert.equal(done.files.length, item.missing);
        assert.equal(done.doneBytes, done.totalBytes);
        assert.ok(done.files.every((f) => f.status === 'done' && f.doneBytes === f.sizeBytes));
        assert.equal(mock.state.fileRequests.length, item.models, `${item.id} 应只下载模型，不下载工作流`);
        assert.deepEqual(
          mock.state.fileRequests.map((r) => r.path).sort(),
          manifest.install.models.map((m) => new URL(m.url).pathname).sort(),
        );

        // 所有模型与工作流落盘；shared 模型校验 size/sha 通过（fixture 内容一致）
        const allFiles = await listFilesRecursive(installDir);
        assert.equal(allFiles.length, item.missing);
        assert.equal(allFiles.some((f) => f.includes('.moguya-part-')), false);
        for (const model of manifest.install.models) {
          const target = modelTargetPath(installDir, model.path);
          const expected = fixture.modelFiles.find((f) => f.path === model.path);
          assert.ok(expected, `${item.id}: fixture 缺少模型 ${model.path}`);
          assert.ok(await fileExists(target), `${item.id}: ${model.path} 应落盘`);
          assert.ok(
            (await fs.readFile(target)).equals(expected.content),
            `${item.id}: ${model.path} 内容应与 mock 一致`,
          );
        }
        const workflowTarget = workflowTargetPath(manifest, installDir);
        assert.ok(await fileExists(workflowTarget), `${item.id}: 工作流应复制`);
        assert.equal(
          await fs.readFile(workflowTarget, 'utf8'),
          await fs.readFile(path.join(pluginDir, ...item.workflowSource.split('/')), 'utf8'),
        );

        // 安装完成：check / listPlugins 均为已安装，items 数正确
        const after = await checkPluginInstall({
          pluginsRoot,
          pluginId: item.id,
          getSettings,
        });
        assert.equal(after.ok, true);
        assert.equal(after.installed, true);
        assert.equal(after.items.length, item.missing);
        assert.deepEqual(after.missing, []);
        assert.equal(after.missingBytes, 0);
        const list = await listPlugins({ pluginsRoot, getSettings, log: quietLog });
        assert.equal(list.length, 1);
        assert.equal(list[0].id, item.id);
        assert.equal(list[0].installStatus.installed, true);
        assert.equal(list[0].installStatus.items.length, item.missing);
      } finally {
        await mock?.close();
        await fixture?.cleanup();
      }
    }
  } finally {
    restoreEnv();
  }
});

test('安装失败：大小不符与 SHA-256 校验失败时 job 进入 error、错误可读、无目标文件与临时文件残留', async () => {
  const restoreEnv = clearMoguyaEnv();
  const fixture = await createQwenPluginFixture({ seed: false });
  let mock;
  try {
    const { manifest, pluginDir, installDir } = fixture;
    const files = modelFilesToHfMap(manifest, fixture.modelFiles);
    mock = await startMockModelFiles({ files });
    process.env.MOGUYA_HF_ENDPOINT = mock.baseUrl;
    const settings = { localComfyui: { installDir } };
    const firstModel = manifest.install.models[0];
    const firstTarget = modelTargetPath(installDir, firstModel.path);

    // 1) 期望大小 > mock 实际内容 → 文件大小不符
    resetPluginInstallJobs();
    const badSize = structuredClone(manifest);
    badSize.install.models[0].sizeBytes = fixture.modelFiles[0].sizeBytes + 17;
    const sizeStart = await startPluginInstall({
      manifest: badSize,
      pluginDir,
      settings,
      log: quietLog,
    });
    assert.equal(sizeStart.ok, true, sizeStart.ok ? '' : sizeStart.error);
    const sizeJob = await waitForInstallJob(REAL_PLUGIN_ID);
    assert.equal(sizeJob.state, 'error');
    assert.equal(sizeJob.phase, 'error');
    assert.equal(sizeJob.current, null);
    assert.equal(typeof sizeJob.error, 'string');
    assert.match(sizeJob.error, /下载「.*」失败/);
    assert.match(sizeJob.error, /文件大小不符/);
    assert.match(sizeJob.error, new RegExp(String(badSize.install.models[0].sizeBytes)));
    // 失败时已流式写入的字节仍计入进度（不会回滚到 0），但不会超过预期大小
    assert.equal(sizeJob.doneBytes, fixture.modelFiles[0].sizeBytes);
    assert.ok(sizeJob.doneBytes < sizeJob.totalBytes);
    assert.equal(sizeJob.files[0].status, 'error');
    assert.match(sizeJob.files[0].error, /文件大小不符/);
    assert.equal(sizeJob.files[1].status, 'pending', '第一个文件失败后不应继续后续文件');
    assert.equal(await fileExists(firstTarget), false, '校验失败不应写入目标文件');
    const sizeLeftovers = (await listFilesRecursive(installDir)).filter((f) =>
      f.includes('.moguya-part-'),
    );
    assert.deepEqual(sizeLeftovers, [], '失败后应清理 .moguya-part- 临时文件');
    // 失败后安装检查仍是缺失
    const afterFail = await evaluateInstallStatus({ manifest, pluginDir, settings });
    assert.equal(afterFail.installed, false);
    assert.equal(afterFail.missing.length, 6);

    // 2) 大小正确但 SHA-256 不符
    resetPluginInstallJobs();
    const badSha = structuredClone(manifest);
    badSha.install.models[0].sha256 = '0'.repeat(64);
    const shaStart = await startPluginInstall({
      manifest: badSha,
      pluginDir,
      settings,
      log: quietLog,
    });
    assert.equal(shaStart.ok, true, shaStart.ok ? '' : shaStart.error);
    const shaJob = await waitForInstallJob(REAL_PLUGIN_ID);
    assert.equal(shaJob.state, 'error');
    assert.match(shaJob.error, /SHA-256 校验失败/);
    assert.match(shaJob.error, /下载「.*」失败/);
    assert.match(shaJob.files[0].error, /SHA-256 校验失败/);
    assert.equal(await fileExists(firstTarget), false, 'SHA 失败不应写入目标文件');
    assert.deepEqual(
      (await listFilesRecursive(installDir)).filter((f) => f.includes('.moguya-part-')),
      [],
      'SHA 失败后应清理临时文件',
    );
    // 失败后可以重新启动（错误任务不阻塞新任务）
    const retry = await startPluginInstall({ manifest, pluginDir, settings, log: quietLog });
    assert.equal(retry.ok, true);
    assert.equal(retry.job.state, 'running');
    const retryDone = await waitForInstallJob(REAL_PLUGIN_ID);
    assert.equal(retryDone.state, 'done', retryDone.error || '');
    assert.equal(await fileExists(firstTarget), true);
  } finally {
    await mock?.close();
    restoreEnv();
    await fixture.cleanup();
  }
});

test('安装失败：模型下载 HTTP 404 时 job error 并报告模型名，不写目标文件也不请求后续模型', async () => {
  const restoreEnv = clearMoguyaEnv();
  const fixture = await createQwenPluginFixture({ seed: false });
  let mock;
  try {
    const { manifest, pluginDir, installDir } = fixture;
    const files = modelFilesToHfMap(manifest, fixture.modelFiles);
    // 把第一个模型改成 mock 上不存在的路径；MOGUYA_HF_ENDPOINT 生效后只尝试这一个地址。
    const bad = structuredClone(manifest);
    bad.install.models[0].url = 'https://huggingface.co/moguya-missing/first-model.safetensors';
    const missingPath = new URL(bad.install.models[0].url).pathname;
    mock = await startMockModelFiles({ files });
    process.env.MOGUYA_HF_ENDPOINT = mock.baseUrl;

    const settings = { localComfyui: { installDir } };
    const started = await startPluginInstall({ manifest: bad, pluginDir, settings, log: quietLog });
    assert.equal(started.ok, true, started.ok ? '' : started.error);
    const job = await waitForInstallJob(REAL_PLUGIN_ID);
    assert.equal(job.state, 'error');
    assert.match(job.error, /下载「.*」失败/);
    assert.match(job.error, /HTTP 404/);
    assert.match(job.error, new RegExp(bad.install.models[0].name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(job.files[0].status, 'error');
    assert.match(job.files[0].error, /HTTP 404/);
    assert.equal(job.doneBytes, 0);
    assert.equal(job.current, null);
    assert.deepEqual(
      mock.state.fileRequests.map((r) => r.path),
      [missingPath],
      '第一个模型 404 后应中止，不应请求后续模型或 hf-mirror',
    );
    assert.equal(
      await fileExists(modelTargetPath(installDir, bad.install.models[0].path)),
      false,
    );
    assert.deepEqual(
      (await listFilesRecursive(installDir)).filter((f) => f.includes('.moguya-part-')),
      [],
    );
  } finally {
    await mock?.close();
    restoreEnv();
    await fixture.cleanup();
  }
});

test('未设置 MOGUYA_HF_ENDPOINT 时 HF 404 自动回退 hf-mirror 并安装成功（fetch 仅重定向到本地 mock）', async () => {
  const restoreEnv = clearMoguyaEnv();
  const fixture = await createQwenPluginFixture({ seed: false });
  const originalFetch = globalThis.fetch;
  let hfMock;
  let mirrorMock;
  const routeLog = [];
  try {
    const { manifest, pluginDir, installDir } = fixture;
    const files = modelFilesToHfMap(manifest, fixture.modelFiles);
    hfMock = await startMockModelFiles({ files: {} });
    mirrorMock = await startMockModelFiles({ files });

    globalThis.fetch = async (input, init) => {
      const urlString =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(urlString);
      if (url.hostname === 'huggingface.co') {
        routeLog.push(`hf:${url.pathname}`);
        return originalFetch(new URL(`${url.pathname}${url.search}`, hfMock.baseUrl), init);
      }
      if (url.hostname === 'hf-mirror.com') {
        routeLog.push(`mirror:${url.pathname}`);
        return originalFetch(new URL(`${url.pathname}${url.search}`, mirrorMock.baseUrl), init);
      }
      throw new Error(`测试不允许访问外部网络：${urlString}`);
    };

    const settings = { localComfyui: { installDir } };
    const started = await startPluginInstall({ manifest, pluginDir, settings, log: quietLog });
    assert.equal(started.ok, true, started.ok ? '' : started.error);
    const job = await waitForInstallJob(REAL_PLUGIN_ID);
    assert.equal(job.state, 'done', job.error || '');
    assert.equal(job.doneBytes, job.totalBytes);

    const modelPaths = Object.keys(files);
    assert.equal(hfMock.state.fileRequests.length, modelPaths.length, '每个模型都应先尝试 HF');
    assert.equal(mirrorMock.state.fileRequests.length, modelPaths.length, 'HF 失败后每个模型都应回退镜像');
    assert.deepEqual(
      [...hfMock.state.fileRequests.map((r) => r.path)].sort(),
      [...modelPaths].sort(),
    );
    assert.deepEqual(
      [...mirrorMock.state.fileRequests.map((r) => r.path)].sort(),
      [...modelPaths].sort(),
    );
    // 每个模型严格按 HF → mirror 顺序尝试
    for (const modelPath of modelPaths) {
      const hfIndex = routeLog.indexOf(`hf:${modelPath}`);
      const mirrorIndex = routeLog.indexOf(`mirror:${modelPath}`);
      assert.ok(hfIndex >= 0, `应尝试 HF：${modelPath}`);
      assert.ok(mirrorIndex > hfIndex, `HF 失败后应尝试镜像：${modelPath}`);
    }

    // 内容来自镜像且安装检查通过
    for (const file of fixture.modelFiles) {
      const written = await fs.readFile(modelTargetPath(installDir, file.path));
      assert.ok(written.equals(file.content), `镜像内容应落盘：${file.path}`);
    }
    const check = await evaluateInstallStatus({ manifest, pluginDir, settings });
    assert.equal(check.installed, true);
    assert.deepEqual(check.missing, []);
  } finally {
    globalThis.fetch = originalFetch;
    await hfMock?.close();
    await mirrorMock?.close();
    restoreEnv();
    await fixture.cleanup();
  }
});

// ---------------------------------------------------------------------------
// pluginHost 安装包装的边界
// ---------------------------------------------------------------------------

test('pluginHost 安装包装：未知插件/非法 id 可读错误，非安装插件 applicable=false 且拒绝启动，reset 可清空任务', async () => {
  const tmp = await makeTempDir('moguya-installer-host-');
  const pluginsRoot = path.join(tmp, 'plugins');
  try {
    await writeLlmFixturePlugin({ pluginsRoot });

    // 非安装插件：check 返回 applicable=false/installed=true；start 拒绝
    const nonInstall = await checkPluginInstall({
      pluginsRoot,
      pluginId: 'fixture-llm',
      getSettings: () => ({ localComfyui: { installDir: path.join(tmp, 'ComfyUI') } }),
    });
    assert.equal(nonInstall.ok, true);
    assert.equal(nonInstall.applicable, false);
    assert.equal(nonInstall.installed, true);
    assert.equal(nonInstall.canInstall, false);
    assert.deepEqual(nonInstall.items, []);
    const nonInstallStart = await startHostInstall({
      pluginsRoot,
      pluginId: 'fixture-llm',
      getSettings: () => ({}),
      log: quietLog,
    });
    assert.deepEqual(nonInstallStart, {
      ok: false,
      error: '该插件没有可执行的本地安装计划',
    });
    assert.equal(getHostInstallJob('fixture-llm'), null);

    // 未知插件
    const unknownCheck = await checkPluginInstall({
      pluginsRoot,
      pluginId: 'no-such-plugin',
      getSettings: () => ({}),
    });
    assert.equal(unknownCheck.ok, false);
    assert.equal(unknownCheck.installed, false);
    assert.match(unknownCheck.error, /读取 plugin.json 失败/);
    const unknownStart = await startHostInstall({
      pluginsRoot,
      pluginId: 'no-such-plugin',
      getSettings: () => ({}),
      log: quietLog,
    });
    assert.equal(unknownStart.ok, false);
    assert.match(unknownStart.error, /读取 plugin.json 失败/);

    // 非法 plugin id（路径遍历 / 大写）
    for (const badId of ['../escape', 'UPPER_CASE', 'a/b']) {
      const checked = await checkPluginInstall({ pluginsRoot, pluginId: badId, getSettings: () => ({}) });
      assert.equal(checked.ok, false);
      assert.match(checked.error, /插件 id 非法/);
      const started = await startHostInstall({
        pluginsRoot,
        pluginId: badId,
        getSettings: () => ({}),
        log: quietLog,
      });
      assert.equal(started.ok, false);
      assert.match(started.error, /插件 id 非法/);
    }

    // 运行中的任务可被 reset 清空（测试隔离用）
    const fixture = await createQwenPluginFixture({ seed: false });
    try {
      const manifest = fixture.manifest;
      const files = modelFilesToHfMap(manifest, fixture.modelFiles);
      const slowMock = await startMockModelFiles({ files, delayMs: 40 });
      const prev = process.env.MOGUYA_HF_ENDPOINT;
      process.env.MOGUYA_HF_ENDPOINT = slowMock.baseUrl;
      try {
        const started = await startPluginInstall({
          manifest,
          pluginDir: fixture.pluginDir,
          settings: { localComfyui: { installDir: fixture.installDir } },
          log: quietLog,
        });
        assert.equal(started.ok, true);
        assert.equal(getPluginInstallJob(fixture.id).state, 'running');
        resetPluginInstallJobs();
        assert.equal(getPluginInstallJob(fixture.id), null);
        resetHostInstallJobs();
        assert.equal(getHostInstallJob(fixture.id), null);
        // 让后台任务结束/失败后再关闭 mock，避免关闭连接后的噪声
        await new Promise((resolve) => setTimeout(resolve, 450));
      } finally {
        if (prev === undefined) delete process.env.MOGUYA_HF_ENDPOINT;
        else process.env.MOGUYA_HF_ENDPOINT = prev;
        await slowMock.close();
      }
    } finally {
      await fixture.cleanup();
    }
  } finally {
    await cleanupTempDir(tmp);
  }
});
