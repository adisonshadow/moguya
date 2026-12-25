/**
 * 本地 ComfyUI 插件的安装检查与下载安装。
 *
 * 安装计划来自 manifest.install：
 *   - models[]：{ id, name, path, url, sizeBytes, sha256, required }
 *   - customNodes[]：{ id, name, repo, commit, target, files: [{ id, name, path, url, sizeBytes, sha256 }] }
 *     社区 ComfyUI 自定义节点包：逐个文件从固定 commit 的 raw.githubusercontent.com 下载到
 *     `<target>/<file.path>`（target 形如 custom_nodes/ComfyUI-RealRestorer）。
 *   - workflow：{ source, target, name }（随插件提供的 API 工作流复制到 ComfyUI 用户工作流目录）
 *
 * 所有文件的目标路径必须位于 settings.localComfyui.installDir 内；安装器只写该目录。
 * 支持 MOGUYA_HF_ENDPOINT 将 https://huggingface.co 重写到自定义镜像（离线/测试用）；
 * 未设置时若直连失败会自动尝试 https://hf-mirror.com。
 * raw.githubusercontent.com 地址不受 HF 镜像影响：先直连原地址，失败后回退到 jsDelivr
 * （https://cdn.jsdelivr.net/gh/<user>/<repo>@<commit>/<path>）。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** pluginId -> 当前安装任务 */
const jobs = new Map();

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function asNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function serializeJob(job) {
  if (!job) return null;
  try {
    return JSON.parse(JSON.stringify(job));
  } catch {
    return null;
  }
}

export function resetPluginInstallJobs() {
  jobs.clear();
}

/** 该插件是否有可执行的本地安装计划（模型、自定义节点或工作流） */
export function isInstallableManifest(manifest) {
  if (!manifest || manifest.type !== 'local-comfyui' || !manifest.install) return false;
  const models = Array.isArray(manifest.install.models) ? manifest.install.models : [];
  const hasModel = models.some((m) => m && asText(m.path) && asText(m.url));
  const customNodes = Array.isArray(manifest.install.customNodes) ? manifest.install.customNodes : [];
  const hasNode = customNodes.some(
    (pack) =>
      pack &&
      asText(pack.id) &&
      asText(pack.name) &&
      asText(pack.target) &&
      Array.isArray(pack.files) &&
      pack.files.some((file) => file && asText(file.path) && asText(file.url)),
  );
  const wf = manifest.install.workflow;
  return hasModel || hasNode || !!(wf && asText(wf.source) && asText(wf.target));
}

function isInside(parent, target) {
  const rel = path.relative(parent, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveWithin(parent, relativePath, label) {
  const rel = asText(relativePath);
  if (!rel) throw new Error(`${label}缺少相对路径`);
  if (path.isAbsolute(rel)) throw new Error(`${label}不能使用绝对路径：${rel}`);
  const root = path.resolve(parent);
  const target = path.resolve(root, rel);
  if (!isInside(root, target)) throw new Error(`${label}越出安装目录：${rel}`);
  return target;
}

/**
 * 校验 install 计划里的相对路径（模型 / 工作流目标 / 自定义节点 target 与文件 path 共用口径）：
 * 拒绝空值、绝对路径（含 Windows 盘符 / UNC）与任何 `..` 段；不访问磁盘。
 */
function assertInstallRelativePath(relativePath, label) {
  const rel = asText(relativePath);
  if (!rel) throw new Error(`${label}缺少相对路径`);
  if (
    path.isAbsolute(rel) ||
    path.posix.isAbsolute(rel) ||
    path.win32.isAbsolute(rel) ||
    /^[a-zA-Z]:/.test(rel)
  ) {
    throw new Error(`${label}不能使用绝对路径：${rel}`);
  }
  if (rel.split(/[\\/]+/).includes('..')) {
    throw new Error(`${label}不能包含 ..：${rel}`);
  }
  return rel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function toPublicItem(item) {
  return {
    id: item.id,
    kind: item.kind,
    name: item.name,
    required: item.required !== false,
    target: item.targetRel,
    targetPath: item.targetPath,
    sizeBytes: item.sizeBytes,
    installed: item.installed === true,
    status: item.installed ? 'installed' : 'missing',
    ...(item.kind === 'model' || item.kind === 'node' ? { url: item.url } : {}),
    ...(item.sha256 ? { sha256: item.sha256 } : {}),
    ...(item.note ? { note: item.note } : {}),
    ...(item.missingReason ? { missingReason: item.missingReason } : {}),
  };
}

function buildDownloadUrls(url) {
  const raw = asText(url);
  if (!raw) return [];
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return [raw];
  }
  const override = asText(process.env.MOGUYA_HF_ENDPOINT);
  const urls = [];
  if (override && parsed.hostname === 'huggingface.co') {
    urls.push(`${override.replace(/\/+$/, '')}${parsed.pathname}${parsed.search}`);
  } else {
    urls.push(raw);
    if (parsed.hostname === 'huggingface.co' && !override) {
      urls.push(`https://hf-mirror.com${parsed.pathname}${parsed.search}`);
    }
  }
  // raw.githubusercontent.com 固定 commit 的节点源码：原地址优先，失败后回退 jsDelivr（大陆更易访问）。
  // MOGUYA_HF_ENDPOINT 只影响 huggingface.co，不改写也不影响这里的顺序。
  if (parsed.hostname === 'raw.githubusercontent.com') {
    const segments = parsed.pathname.split('/').filter(Boolean);
    // /<user>/<repo>/<ref>/<path...>
    if (segments.length >= 4) {
      const [user, repo, ref, ...rest] = segments;
      urls.push(`https://cdn.jsdelivr.net/gh/${user}/${repo}@${ref}/${rest.join('/')}${parsed.search}`);
    }
  }
  return [...new Set(urls)];
}

/**
 * 读取 manifest.install 生成安装项（含绝对目标路径、源文件、下载 URL）。
 * 不访问网络、不写磁盘。
 */
async function buildInstallItems(manifest, pluginDir) {
  const install = manifest.install || {};
  const pluginRoot = path.resolve(pluginDir);
  const items = [];

  for (const [index, model] of (Array.isArray(install.models) ? install.models : []).entries()) {
    if (!model || !asText(model.path)) continue;
    if (!asText(model.url)) continue;
    const relPath = asText(model.path);
    if (path.isAbsolute(relPath) || relPath.split(/[\\/]/).includes('..')) {
      throw new Error(`模型 ${asText(model.name) || index + 1} 的安装路径非法：${relPath}`);
    }
    items.push({
      id: asText(model.id) || `model-${index + 1}`,
      kind: 'model',
      name: asText(model.name) || `模型文件 ${index + 1}`,
      required: model.required !== false,
      targetRel: relPath,
      url: asText(model.url),
      urls: buildDownloadUrls(model.url),
      sizeBytes: asNumber(model.sizeBytes),
      sha256: asText(model.sha256).toLowerCase(),
      note: asText(model.note),
    });
  }

  // 自定义节点包：每个文件都是独立下载项，落到 `<pack.target>/<file.path>`（相对 installDir）。
  // pack.target 与 file.path 都要通过相对路径校验（拒绝绝对路径与 .. 越界）。
  const customNodes = Array.isArray(install.customNodes) ? install.customNodes : [];
  for (const [packIndex, pack] of customNodes.entries()) {
    if (!pack || typeof pack !== 'object') continue;
    const packId = asText(pack.id);
    const packName = asText(pack.name);
    const targetInput = asText(pack.target);
    // 与 publicInstall 的合法包口径一致：缺 id / name / target 的包直接忽略（不进入安装计划）。
    // 越界 / 绝对路径仍在下面抛出错误，让安装检查失败而不是静默跳过。
    if (!packId || !packName || !targetInput) continue;
    const packLabel = packName || packId || `自定义节点包 ${packIndex + 1}`;
    const files = Array.isArray(pack.files) ? pack.files : [];
    const downloadable = [];
    for (const [fileIndex, file] of files.entries()) {
      if (!file || typeof file !== 'object') continue;
      const fileRel = asText(file.path);
      const url = asText(file.url);
      if (!fileRel || !url) continue;
      downloadable.push({ file, fileIndex, fileRel, url });
    }
    if (downloadable.length === 0) continue;
    const targetBase = assertInstallRelativePath(targetInput, `自定义节点包「${packLabel}」的安装路径`);
    for (const { file, fileIndex, fileRel, url } of downloadable) {
      const normalizedFile = assertInstallRelativePath(
        fileRel,
        `自定义节点文件「${asText(file.name) || fileRel}」的安装路径`,
      );
      items.push({
        id: asText(file.id) || `node-${packIndex + 1}-${fileIndex + 1}`,
        kind: 'node',
        name: asText(file.name) || normalizedFile || `自定义节点文件 ${fileIndex + 1}`,
        required: true,
        targetRel: `${targetBase}/${normalizedFile}`,
        url,
        urls: buildDownloadUrls(url),
        sizeBytes: asNumber(file.sizeBytes),
        sha256: asText(file.sha256).toLowerCase(),
        note: asText(file.note),
        packId,
        packName: packLabel,
      });
    }
  }

  const wf = install.workflow;
  if (wf && typeof wf === 'object' && asText(wf.source) && asText(wf.target)) {
    const sourcePath = resolveWithin(pluginRoot, wf.source, '工作流源文件路径');
    let sourceExists = false;
    let sourceSize = 0;
    try {
      const st = await fsp.stat(sourcePath);
      sourceExists = st.isFile() && st.size > 0;
      sourceSize = st.isFile() ? st.size : 0;
    } catch {
      sourceExists = false;
    }
    items.push({
      id: asText(wf.id) || 'workflow',
      kind: 'workflow',
      name: asText(wf.name) || 'ComfyUI 工作流',
      required: wf.required !== false,
      targetRel: asText(wf.target),
      sourcePath,
      sourceExists,
      sizeBytes: sourceSize,
      note: asText(wf.note),
      ...(sourceExists ? {} : { missingReason: '插件缺少随附的工作流模板文件' }),
    });
  }

  return items;
}

function failedStatus(extra) {
  return {
    ok: false,
    applicable: true,
    installed: false,
    canInstall: false,
    installDir: '',
    items: [],
    missing: [],
    missingBytes: 0,
    totalBytes: 0,
    ...extra,
  };
}

/**
 * 检查插件安装状态。
 * @returns 状态对象（始终自带 items/missing 数组，便于 UI 渲染）。
 */
export async function evaluateInstallStatus({ manifest, pluginDir, settings }) {
  if (!isInstallableManifest(manifest)) {
    return {
      ok: true,
      applicable: false,
      installed: true,
      canInstall: false,
      installDir: '',
      items: [],
      missing: [],
      missingBytes: 0,
      totalBytes: 0,
    };
  }

  let internalItems;
  try {
    internalItems = await buildInstallItems(manifest, pluginDir);
  } catch (e) {
    return failedStatus({
      error: e instanceof Error ? e.message : String(e),
    });
  }

  const requiredItems = internalItems.filter((item) => item.required !== false);
  const totalBytes = requiredItems.reduce((sum, item) => sum + asNumber(item.sizeBytes), 0);

  const installDir = asText(settings?.localComfyui?.installDir);
  const sourceBroken = internalItems.find((item) => item.kind === 'workflow' && item.sourceExists === false);
  if (sourceBroken) {
    return failedStatus({
      error: '插件随附的工作流模板缺失，请重新安装插件包',
      installDir,
      items: [],
      totalBytes,
    });
  }
  if (!installDir) {
    return failedStatus({
      error: '尚未填写本地 ComfyUI 安装目录。请先到「配置 → 本地 ComfyUI」填写 ComfyUI 安装目录并保存，然后回到这里检查安装。',
      installDir: '',
      totalBytes,
    });
  }
  if (!path.isAbsolute(installDir)) {
    return failedStatus({
      error: '本地 ComfyUI 安装目录必须是绝对路径（例如 C:\\\\ComfyUI）。请到「配置 → 本地 ComfyUI」修改并保存。',
      installDir,
      totalBytes,
    });
  }

  const root = path.resolve(installDir);
  for (const item of internalItems) {
    let targetPath = '';
    let missingReason = '';
    try {
      targetPath = resolveWithin(root, item.targetRel, `安装目标 ${item.name}`);
      const st = await fsp.stat(targetPath);
      if (!st.isFile()) {
        missingReason = '目标路径不是文件';
      } else if (item.sizeBytes > 0 && st.size !== item.sizeBytes) {
        missingReason = `文件大小不符（期望 ${item.sizeBytes} 字节，实际 ${st.size} 字节）`;
      }
      item.installed = !missingReason;
    } catch (e) {
      if (e && e.code !== 'ENOENT') {
        missingReason = e instanceof Error ? e.message : String(e);
      } else {
        missingReason = '文件不存在';
      }
      item.installed = false;
    }
    item.targetPath = targetPath;
    if (missingReason && !item.installed) item.missingReason = missingReason;
  }

  const missingInternal = requiredItems.filter((item) => !item.installed);
  const missingBytes = missingInternal.reduce((sum, item) => sum + asNumber(item.sizeBytes), 0);
  const canInstall = missingInternal.every((item) => {
    if (item.kind === 'workflow') return item.sourceExists !== false;
    return Array.isArray(item.urls) && item.urls.length > 0;
  });

  return {
    ok: true,
    applicable: true,
    installed: missingInternal.length === 0,
    canInstall,
    installDir: root,
    items: internalItems.map(toPublicItem),
    missing: missingInternal.map(toPublicItem),
    missingBytes,
    totalBytes,
    checkedAt: Date.now(),
  };
}

function updateFile(job, id) {
  const file = job.files.find((f) => f.id === id);
  if (!file) throw new Error(`安装任务缺少文件项：${id}`);
  return file;
}

/**
 * 确认后调用：检查并异步启动安装任务。返回 { ok, job }；无缺失时 alreadyInstalled。
 */
export async function startPluginInstall({ manifest, pluginDir, settings, log = console }) {
  if (!isInstallableManifest(manifest)) {
    return { ok: false, error: '该插件没有可执行的本地安装计划' };
  }
  const pluginId = asText(manifest.id);
  const previous = jobs.get(pluginId);
  if (previous && previous.state === 'running') {
    return { ok: true, job: serializeJob(previous), alreadyRunning: true };
  }

  const status = await evaluateInstallStatus({ manifest, pluginDir, settings });
  if (!status.ok) return { ok: false, error: status.error || '安装检查失败' };
  if (status.installed) {
    return { ok: true, job: null, alreadyInstalled: true };
  }
  if (!status.canInstall) {
    return { ok: false, error: '缺少安装所需的下载地址或工作流模板，无法自动安装' };
  }

  let internalItems;
  try {
    internalItems = await buildInstallItems(manifest, pluginDir);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  const byId = new Map(internalItems.map((item) => [item.id, item]));
  const missingPublic = status.items.filter((item) => !item.installed && item.required !== false);
  const now = Date.now();
  const job = {
    pluginId,
    state: 'running',
    phase: 'downloading',
    installDir: status.installDir,
    totalBytes: status.missingBytes,
    doneBytes: 0,
    current: null,
    files: missingPublic.map((item) => ({
      id: item.id,
      kind: item.kind,
      name: item.name,
      sizeBytes: item.sizeBytes,
      doneBytes: 0,
      status: 'pending',
    })),
    error: null,
    startedAt: now,
    finishedAt: null,
  };
  jobs.set(pluginId, job);
  void runInstallJob({ job, internalItems, byId, log });
  return { ok: true, job: serializeJob(job) };
}

async function runInstallJob({ job, internalItems, byId, log }) {
  let completed = 0;
  let currentFileId = null;
  try {
    await fsp.mkdir(job.installDir, { recursive: true });
    for (const file of job.files) {
      const item = byId.get(file.id) || internalItems.find((x) => x.id === file.id);
      if (!item) throw new Error(`安装项不存在：${file.id}`);
      currentFileId = file.id;
      file.status = item.kind === 'workflow' ? 'copying' : 'downloading';
      job.phase = item.kind === 'workflow' ? 'copying' : 'downloading';
      job.current = {
        id: item.id,
        kind: item.kind,
        name: item.name,
        sizeBytes: file.sizeBytes,
        doneBytes: 0,
      };
      const base = completed;
      const onBytes = (n) => {
        const value = Math.max(0, Math.min(asNumber(file.sizeBytes) || n, n));
        file.doneBytes = value;
        job.current.doneBytes = value;
        job.doneBytes = base + value;
      };

      let written;
      const targetPath = resolveWithin(job.installDir, item.targetRel, `安装目标 ${item.name}`);
      if (item.kind === 'workflow') {
        written = await copyWorkflowItem(item, targetPath, onBytes);
      } else {
        written = await downloadModelItem(item, targetPath, onBytes);
      }
      const finalSize = written || asNumber(item.sizeBytes);
      file.doneBytes = finalSize;
      if (file.sizeBytes && finalSize && file.doneBytes > file.sizeBytes) file.doneBytes = file.sizeBytes;
      file.status = 'done';
      completed = base + finalSize;
      job.doneBytes = completed;
    }
    job.state = 'done';
    job.phase = 'done';
    job.current = null;
    job.doneBytes = Math.max(job.doneBytes, job.totalBytes);
    log?.info?.(`[plugins] 安装完成：${job.pluginId}（${job.files.length} 项）`);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    job.state = 'error';
    job.phase = 'error';
    job.error = message;
    job.current = null;
    if (currentFileId) {
      const f = job.files.find((x) => x.id === currentFileId);
      if (f && f.status !== 'done') {
        f.status = 'error';
        f.error = message;
      }
    }
    log?.warn?.(`[plugins] 安装失败：${job.pluginId}：${message}`);
  } finally {
    job.finishedAt = Date.now();
  }
}

async function copyWorkflowItem(item, targetPath, onBytes) {
  if (!item.sourcePath) throw new Error(`缺少工作流模板：${item.name}`);
  let buf;
  try {
    buf = await fsp.readFile(item.sourcePath);
  } catch (e) {
    throw new Error(`读取工作流模板失败：${e instanceof Error ? e.message : String(e)}`);
  }
  const tmp = `${targetPath}.moguya-part-${process.pid}-${Date.now()}`;
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  try {
    await fsp.writeFile(tmp, buf);
    await fsp.rm(targetPath, { force: true }).catch(() => {});
    await fsp.rename(tmp, targetPath);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw new Error(`安装工作流失败：${e instanceof Error ? e.message : String(e)}`);
  }
  onBytes(buf.length);
  return buf.length;
}

async function downloadModelItem(item, targetPath, onBytes) {
  const urls = Array.isArray(item.urls) && item.urls.length ? item.urls : buildDownloadUrls(item.url);
  if (!urls.length) throw new Error(`文件「${item.name}」没有下载地址`);
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  let lastError = null;

  for (let i = 0; i < urls.length; i += 1) {
    const url = urls[i];
    const tmp = `${targetPath}.moguya-part-${process.pid}-${Date.now()}-${i}`;
    let response;
    try {
      response = await fetch(url, {
        redirect: 'follow',
        headers: {
          'User-Agent': 'moguya-plugin-installer/1.0',
          Accept: 'application/octet-stream,*/*',
        },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
      }
      if (!response.body) throw new Error('响应没有文件内容');
      let written = 0;
      const hash = item.sha256 ? crypto.createHash('sha256') : null;
      onBytes(0);
      const tap = new Transform({
        transform(chunk, _enc, cb) {
          written += chunk.length;
          if (hash) hash.update(chunk);
          onBytes(written);
          cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), tap, fs.createWriteStream(tmp));
      if (item.sizeBytes > 0 && written !== item.sizeBytes) {
        throw new Error(`文件大小不符：期望 ${item.sizeBytes} 字节，实际 ${written} 字节`);
      }
      if (hash) {
        const digest = hash.digest('hex');
        if (digest !== item.sha256) {
          throw new Error(`SHA-256 校验失败：期望 ${item.sha256}，实际 ${digest}`);
        }
      }
      await fsp.rm(targetPath, { force: true }).catch(() => {});
      await fsp.rename(tmp, targetPath);
      return written;
    } catch (e) {
      lastError = e;
      await fsp.rm(tmp, { force: true }).catch(() => {});
      if (i < urls.length - 1) {
        // 尝试下一个源（例如 hf-mirror 兜底）；下一轮进度从 0 重新计数。
        onBytes(0);
        continue;
      }
    }
  }

  throw new Error(
    `下载「${item.name}」失败：${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/** 当前/最近一次安装任务（同步读取内存状态；无则 null） */
export function getPluginInstallJob(pluginId) {
  const id = asText(pluginId);
  if (!id) return null;
  return serializeJob(jobs.get(id));
}

export { buildDownloadUrls as resolvePluginDownloadUrls };
