/**
 * 本地 Web 模式的数据层（无 Electron）：
 *   - AI / 插件配置：<dataDir>/settings.json
 *   - 图片项目：<dataDir>/projects/<id>/{meta.json,document.json,cover.png,assets/}
 *
 * 与 Electron 的 imageProjectStore 保持同样的文档结构（大图抽离为 asset:<uuid>），
 * 以便后续迁移/备份。仅绑定 127.0.0.1，由 server/index.mjs 或 Vite 中间件调用。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

const ASSET_INLINE_THRESHOLD = 64 * 1024;
const PROJECT_ID_RE = /^img_[A-Za-z0-9_]+$/;
const DEFAULT_BG = '#ffffff';

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function nowIso() {
  return new Date().toISOString();
}

function dataUrlParts(dataUrl) {
  const m = /^data:([\w/.+-]+);base64,([\s\S]+)$/i.exec(String(dataUrl || '').trim());
  if (!m) return null;
  return { mime: m[1].toLowerCase(), base64: m[2].replace(/\s+/g, '') };
}

function estimateDataUrlBytes(dataUrl) {
  const parts = dataUrlParts(dataUrl);
  if (!parts) return 0;
  const b64 = parts.base64;
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

function extForMime(mime) {
  if (mime.includes('png')) return '.png';
  if (mime.includes('jpeg') || mime.includes('jpg')) return '.jpg';
  if (mime.includes('webp')) return '.webp';
  if (mime.includes('gif')) return '.gif';
  if (mime.includes('bmp')) return '.bmp';
  if (mime.includes('tiff')) return '.tif';
  return '.png';
}

function mimeForExt(ext) {
  switch (String(ext || '').toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.bmp':
      return 'image/bmp';
    case '.tif':
    case '.tiff':
      return 'image/tiff';
    default:
      return 'image/png';
  }
}

function defaultSettingsFromEnv() {
  const models = [];
  const comfyuiConfigs = [];
  const llmUrl = asText(process.env.MOGUYA_LLM_API_URL);
  const llmModel = asText(process.env.MOGUYA_LLM_MODEL);
  if (llmUrl || llmModel) {
    models.push({
      id: 'env-llm',
      name: asText(process.env.MOGUYA_LLM_NAME) || '环境变量大模型 API',
      apiUrl: llmUrl,
      apiKey: asText(process.env.MOGUYA_LLM_API_KEY),
      model: llmModel,
      capabilityKeys: ['remove_watermark', 'image_edit', 'matting'],
      protocol: process.env.MOGUYA_LLM_PROTOCOL === 'openai-chat' ? 'openai-chat' : 'openai-images',
      isLocal: process.env.MOGUYA_LLM_IS_LOCAL === '1',
    });
  }
  const comfyUrl = asText(process.env.MOGUYA_COMFYUI_URL);
  if (comfyUrl) {
    comfyuiConfigs.push({
      id: 'env-comfyui',
      name: asText(process.env.MOGUYA_COMFYUI_NAME) || '环境变量 ComfyUI',
      baseUrl: comfyUrl,
      apiKey: asText(process.env.MOGUYA_COMFYUI_API_KEY),
      enabled: true,
      ...(asText(process.env.MOGUYA_COMFYUI_CHECKPOINT)
        ? { defaultCheckpoint: asText(process.env.MOGUYA_COMFYUI_CHECKPOINT) }
        : {}),
    });
  }
  const localUrl =
    asText(process.env.MOGUYA_LOCAL_COMFYUI_URL) ||
    asText(process.env.MOGUYA_COMFYUI_URL_LOCAL);
  const localEnabled =
    process.env.MOGUYA_LOCAL_COMFYUI_ENABLED === '1' || !!localUrl;
  return {
    models,
    comfyuiConfigs,
    localComfyui: {
      enabled: localEnabled,
      baseUrl: localUrl || 'http://127.0.0.1:8188',
      apiKey: asText(process.env.MOGUYA_LOCAL_COMFYUI_API_KEY),
      defaultCheckpoint: asText(process.env.MOGUYA_LOCAL_COMFYUI_CHECKPOINT),
      installDir: asText(process.env.MOGUYA_LOCAL_COMFYUI_INSTALL_DIR),
    },
    pluginSettings: {},
  };
}

function defaultLocalComfyui() {
  return {
    enabled: false,
    baseUrl: 'http://127.0.0.1:8188',
    apiKey: '',
    defaultCheckpoint: '',
    installDir: '',
  };
}

function normalizeLocalComfyui(raw) {
  const base = defaultLocalComfyui();
  if (!raw || typeof raw !== 'object') return base;
  return {
    enabled: raw.enabled === true,
    baseUrl: asText(raw.baseUrl) || base.baseUrl,
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    defaultCheckpoint: asText(raw.defaultCheckpoint),
    installDir: asText(raw.installDir),
  };
}

function normalizePluginSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const row = { ...value };
    if ('enabled' in row) row.enabled = row.enabled !== false;
    if (typeof row.showCanvasAdjustBar === 'boolean') {
      row.showCanvasAdjustBar = row.showCanvasAdjustBar !== false;
    }
    if (typeof row.showSidebarConfig === 'boolean') {
      row.showSidebarConfig = row.showSidebarConfig !== false;
    }
    if (typeof row.preserveSize === 'boolean') row.preserveSize = row.preserveSize === true;
    for (const key of ['prompt', 'negativePrompt', 'checkpoint', 'workflow', 'llmModelId', 'comfyuiConfigId']) {
      if (key in row) {
        if (typeof row[key] === 'string') row[key] = row[key].trim();
        else delete row[key];
      }
    }
    for (const key of ['steps', 'cfg', 'denoise', 'brushSize', 'seed']) {
      if (key in row) {
        if (
          row[key] === null ||
          row[key] === undefined ||
          (typeof row[key] === 'string' && row[key].trim() === '')
        ) {
          delete row[key];
          continue;
        }
        const n = Number(row[key]);
        if (Number.isFinite(n)) row[key] = n;
        else delete row[key];
      }
    }
    if (id) out[id] = row;
  }
  return out;
}

function normalizeModel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = asText(raw.id) || `model_${randomBytes(5).toString('hex')}`;
  return {
    ...raw,
    id,
    name: asText(raw.name),
    apiUrl: asText(raw.apiUrl),
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    model: asText(raw.model),
    modelDisplayName: asText(raw.modelDisplayName) || undefined,
    primaryVersion: asText(raw.primaryVersion) || undefined,
    capabilityKeys: Array.isArray(raw.capabilityKeys)
      ? [...new Set(raw.capabilityKeys.filter((x) => typeof x === 'string' && x.trim()))]
      : [],
    protocol: raw.protocol === 'openai-chat' ? 'openai-chat' : 'openai-images',
    isLocal: raw.isLocal === true,
  };
}

function normalizeComfyConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const baseUrl = asText(raw.baseUrl) || asText(raw.apiUrl);
  if (!baseUrl && !asText(raw.name)) return null;
  return {
    id: asText(raw.id) || `comfy_${randomBytes(5).toString('hex')}`,
    name: asText(raw.name),
    baseUrl,
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    enabled: raw.enabled !== false,
    ...(asText(raw.defaultCheckpoint) ? { defaultCheckpoint: asText(raw.defaultCheckpoint) } : {}),
  };
}

function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    ...src,
    models: Array.isArray(src.models) ? src.models.map(normalizeModel).filter(Boolean) : [],
    comfyuiConfigs: Array.isArray(src.comfyuiConfigs)
      ? src.comfyuiConfigs.map(normalizeComfyConfig).filter(Boolean)
      : [],
    localComfyui: normalizeLocalComfyui(src.localComfyui),
    pluginSettings: normalizePluginSettings(src.pluginSettings),
  };
}

function publicProjectRow(meta, coverExists) {
  const id = meta.id;
  const updated = meta.updated_at || meta.created_at || nowIso();
  return {
    id,
    name: meta.name || '未命名项目',
    project_dir: meta.project_dir || '',
    cover_path: coverExists ? 'cover.png' : null,
    ...(coverExists
      ? { cover_url: `/api/image-projects/${encodeURIComponent(id)}/cover?v=${encodeURIComponent(updated)}` }
      : {}),
    doc_width: Number(meta.doc_width) || 1024,
    doc_height: Number(meta.doc_height) || 768,
    created_at: meta.created_at || updated,
    updated_at: updated,
  };
}

async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export function createWebRuntime({ dataDir } = {}) {
  if (!dataDir) throw new Error('createWebRuntime 需要 dataDir');
  const root = path.resolve(dataDir);
  const projectsRoot = path.join(root, 'projects');
  const settingsPath = path.join(root, 'settings.json');
  let writeChain = Promise.resolve();
  /** 项目 assets 内容哈希索引：重复保存同一大图（如自动保存）时复用已有 asset，避免不断拷贝。 */
  const assetIndexByProject = new Map();

  function serializeWrite(task) {
    const next = writeChain.then(task, task);
    writeChain = next.catch(() => {});
    return next;
  }

  async function ensureDirs() {
    await fs.mkdir(projectsRoot, { recursive: true });
  }

  async function readSettingsFile() {
    try {
      const raw = await fs.readFile(settingsPath, 'utf-8');
      return normalizeSettings(JSON.parse(raw.replace(/^\uFEFF/, '')));
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
      throw new Error(`读取设置失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function getSettings() {
    const fromFile = await readSettingsFile();
    if (fromFile) return fromFile;
    return normalizeSettings(defaultSettingsFromEnv());
  }

  async function saveSettings(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, error: '设置格式无效' };
    }
    const normalized = normalizeSettings(input);
    await ensureDirs();
    return serializeWrite(async () => {
      try {
        const tmp = `${settingsPath}.${process.pid}.${Date.now()}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(normalized, null, 2), { encoding: 'utf-8', mode: 0o600 });
        await fs.rename(tmp, settingsPath);
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    });
  }

  function projectDir(id) {
    if (!PROJECT_ID_RE.test(id)) throw new Error('项目 id 非法');
    return path.join(projectsRoot, id);
  }

  async function readMeta(id) {
    const dir = projectDir(id);
    try {
      const meta = JSON.parse(await fs.readFile(path.join(dir, 'meta.json'), 'utf-8'));
      if (!meta || meta.id !== id) return null;
      return meta;
    } catch {
      return null;
    }
  }

  async function writeMeta(id, meta) {
    const dir = projectDir(id);
    const tmp = path.join(dir, `meta.${process.pid}.${Date.now()}.tmp`);
    await fs.writeFile(tmp, JSON.stringify(meta, null, 2), 'utf-8');
    await fs.rename(tmp, path.join(dir, 'meta.json'));
  }

  async function listProjects() {
    await ensureDirs();
    const entries = await fs.readdir(projectsRoot, { withFileTypes: true });
    const rows = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !PROJECT_ID_RE.test(entry.name)) continue;
      const meta = await readMeta(entry.name);
      if (!meta) continue;
      const coverExists = await pathExists(path.join(projectsRoot, entry.name, 'cover.png'));
      rows.push(publicProjectRow(meta, coverExists));
    }
    rows.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    return rows;
  }

  async function createProject(payload) {
    try {
      const name = asText(payload?.name) || '未命名项目';
      const docWidth = Math.max(1, Math.min(20000, Math.round(Number(payload?.docWidth) || 1024)));
      const docHeight = Math.max(1, Math.min(20000, Math.round(Number(payload?.docHeight) || 768)));
      const docBackgroundColor = asText(payload?.docBackgroundColor) || DEFAULT_BG;
      await ensureDirs();
      const id = `img_${Date.now()}_${randomBytes(3).toString('hex')}`;
      const dir = projectDir(id);
      await fs.mkdir(path.join(dir, 'assets'), { recursive: true });
      const now = nowIso();
      const doc = {
        docWidth,
        docHeight,
        docBackgroundColor,
        objects: [],
      };
      await fs.writeFile(path.join(dir, 'document.json'), JSON.stringify(doc, null, 2), 'utf-8');
      const meta = {
        id,
        name,
        project_dir: dir,
        cover_path: null,
        doc_width: docWidth,
        doc_height: docHeight,
        created_at: now,
        updated_at: now,
      };
      await writeMeta(id, meta);
      return { ok: true, id };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async function saveProjectDocInner(payload) {
    try {
      if (!payload || typeof payload !== 'object') return { ok: false, error: '请求无效' };
      const id = String(payload.id || '');
      const meta = await readMeta(id);
      if (!meta) return { ok: false, error: '项目不存在' };
      if (!Array.isArray(payload.objects)) return { ok: false, error: 'objects 必须为数组' };
      const dir = projectDir(id);
      const assetsDir = path.join(dir, 'assets');
      await fs.mkdir(assetsDir, { recursive: true });
      const objects = payload.objects.map((o) => (o && typeof o === 'object' ? { ...o } : o));
      let assetIndex = assetIndexByProject.get(id);
      if (!assetIndex) {
        assetIndex = new Map();
        try {
          for (const file of await fs.readdir(assetsDir)) {
            if (file.startsWith('.')) continue;
            try {
              const existing = await fs.readFile(path.join(assetsDir, file));
              const hash = createHash('sha256').update(existing).digest('hex');
              if (!assetIndex.has(hash)) assetIndex.set(hash, file);
            } catch {
              /* 单个旧资源读取失败不影响保存 */
            }
          }
        } catch {
          /* assets 目录尚未创建 */
        }
        assetIndexByProject.set(id, assetIndex);
      }
      for (const obj of objects) {
        if (!obj || typeof obj !== 'object' || obj.type !== 'image') continue;
        const src = typeof obj.src === 'string' ? obj.src : '';
        if (src.startsWith('asset:')) continue;
        if (!src.startsWith('data:')) continue;
        if (estimateDataUrlBytes(src) <= ASSET_INLINE_THRESHOLD) continue;
        const parts = dataUrlParts(src);
        if (!parts) continue;
        const bytes = Buffer.from(parts.base64, 'base64');
        const hash = createHash('sha256').update(bytes).digest('hex');
        let fileName = assetIndex.get(hash);
        if (fileName) {
          try {
            await fs.access(path.join(assetsDir, fileName));
          } catch {
            fileName = undefined;
          }
        }
        if (!fileName) {
          const uuid = randomUUID();
          fileName = `${uuid}${extForMime(parts.mime)}`;
          await fs.writeFile(path.join(assetsDir, fileName), bytes);
          assetIndex.set(hash, fileName);
        }
        obj.src = `asset:${fileName}`;
      }
      const doc = {
        docWidth: Math.max(1, Math.round(Number(payload.docWidth) || meta.doc_width || 1024)),
        docHeight: Math.max(1, Math.round(Number(payload.docHeight) || meta.doc_height || 768)),
        docBackgroundColor: asText(payload.docBackgroundColor) || DEFAULT_BG,
        objects,
      };
      await fs.writeFile(path.join(dir, 'document.json'), JSON.stringify(doc, null, 2), 'utf-8');
      const updated = {
        ...meta,
        name: asText(payload.name) || meta.name,
        doc_width: doc.docWidth,
        doc_height: doc.docHeight,
        updated_at: nowIso(),
      };
      await writeMeta(id, updated);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** 串行化项目文档写入，避免自动保存/手动保存并发时互相覆盖或重复抽离资源。 */
  function saveProjectDoc(payload) {
    return serializeWrite(() => saveProjectDocInner(payload));
  }

  async function loadProjectDoc(id) {
    try {
      const meta = await readMeta(String(id || ''));
      if (!meta) return { ok: false, error: '项目不存在' };
      const dir = projectDir(meta.id);
      let doc;
      try {
        doc = JSON.parse(await fs.readFile(path.join(dir, 'document.json'), 'utf-8'));
      } catch {
        return { ok: false, error: '文档不存在或已损坏' };
      }
      const assetsDir = path.join(dir, 'assets');
      const objects = Array.isArray(doc.objects) ? doc.objects : [];
      for (const obj of objects) {
        if (!obj || obj.type !== 'image') continue;
        const src = typeof obj.src === 'string' ? obj.src : '';
        const m = /^asset:(.+)$/i.exec(src);
        if (!m) continue;
        const uuid = m[1];
        let assetPath = path.join(assetsDir, uuid);
        try {
          await fs.access(assetPath);
        } catch {
          let candidates = [];
          try {
            candidates = (await fs.readdir(assetsDir)).filter((f) => f.startsWith(uuid));
          } catch {
            candidates = [];
          }
          assetPath = candidates.length ? path.join(assetsDir, candidates[0]) : '';
        }
        if (assetPath) {
          try {
            const buf = await fs.readFile(assetPath);
            const mime = mimeForExt(path.extname(assetPath));
            obj.src = `data:${mime};base64,${buf.toString('base64')}`;
          } catch {
            /* 资源缺失时保留 asset 引用，避免整个文档打不开 */
          }
        }
      }
      return {
        ok: true,
        name: meta.name || '未命名项目',
        docWidth: Number(doc.docWidth) || meta.doc_width || 1024,
        docHeight: Number(doc.docHeight) || meta.doc_height || 768,
        docBackgroundColor: doc.docBackgroundColor || DEFAULT_BG,
        objects,
      };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async function deleteProject(id) {
    try {
      const pid = String(id || '');
      const dir = projectDir(pid);
      if (!(await readMeta(pid))) return { ok: false, error: '项目不存在' };
      await fs.rm(dir, { recursive: true, force: true });
      assetIndexByProject.delete(pid);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async function renameProject(id, name) {
    try {
      const pid = String(id || '');
      const meta = await readMeta(pid);
      if (!meta) return { ok: false, error: '项目不存在' };
      const nextName = asText(name);
      if (!nextName) return { ok: false, error: '名称不能为空' };
      const updated = { ...meta, name: nextName, updated_at: nowIso() };
      await writeMeta(pid, updated);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async function saveProjectCover(id, base64Png) {
    try {
      const pid = String(id || '');
      const meta = await readMeta(pid);
      if (!meta) return { ok: false, error: '项目不存在' };
      const dir = projectDir(pid);
      const raw = String(base64Png || '');
      const m = /^data:image\/[\w.+-]+;base64,([\s\S]+)$/i.exec(raw.trim());
      const b64 = (m ? m[1] : raw).replace(/\s+/g, '');
      if (!b64) return { ok: false, error: '封面为空' };
      await fs.writeFile(path.join(dir, 'cover.png'), Buffer.from(b64, 'base64'));
      await writeMeta(pid, { ...meta, cover_path: 'cover.png', updated_at: nowIso() });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async function readProjectCover(id) {
    try {
      const pid = String(id || '');
      if (!PROJECT_ID_RE.test(pid)) return null;
      const file = path.join(projectDir(pid), 'cover.png');
      return await fs.readFile(file);
    } catch {
      return null;
    }
  }

  return {
    dataDir: root,
    projectsRoot,
    settingsPath,
    getSettings,
    saveSettings,
    listProjects,
    createProject,
    saveProjectDoc,
    loadProjectDoc,
    deleteProject,
    renameProject,
    saveProjectCover,
    readProjectCover,
  };
}
