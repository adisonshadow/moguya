/**
 * 本地 Web 模式桥：当没有 Electron preload（window.yiman）时，注入一个兼容对象。
 *
 * - 设置 / 图片项目 / 图像插件 走同源 `/api/*`（由 server/httpApi.mjs 提供）；
 * - 文件选择使用浏览器 `<input type=file>`，结果用内存 token 传给编辑器；
 * - 导出使用浏览器下载（`web-download://` token），不写任意本地路径；
 * - 字体使用一组常见系统字体（Web 环境无法枚举本机字体）。
 *
 * 这样渲染进程无需区分 Electron / Web，只需照常调用 window.yiman.*。
 */
import type {
  ImagePluginInfo,
  ImagePluginInstallJobResponse,
  ImagePluginInstallStartResult,
  ImagePluginInstallStatus,
  ImagePluginRunRequest,
  ImagePluginRunResult,
  ImageProviderTestResult,
  ImageProviderTestTarget,
} from '@/types/plugins';
import type { AISettings, ComfyuiInstallDirCheck } from '@/types/settings';
import type { ImageProjectItem } from '@/types/project';
import type { LocalHardwareSnapshot } from '@/types/hardware';

const FILE_TOKEN_PREFIX = 'web-file://';
const DOWNLOAD_TOKEN_PREFIX = 'web-download://';

const fileCache = new Map<string, File>();
const downloadCache = new Map<string, { filename: string; mime: string }>();

const WEB_FONTS = [
  'Microsoft YaHei',
  'PingFang SC',
  'Noto Sans SC',
  'Source Han Sans SC',
  'SimSun',
  'SimHei',
  'KaiTi',
  'Arial',
  'Helvetica',
  'Georgia',
  'Times New Roman',
  'Courier New',
];

function newToken(prefix: string): string {
  const id =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}${id}`;
}

function describeApiError(data: unknown, status: number): string {
  if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>;
    if (typeof rec.error === 'string' && rec.error.trim()) return rec.error;
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message;
  }
  return `HTTP ${status}`;
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });
  const text = await res.text().catch(() => '');
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    throw new Error(describeApiError(data, res.status));
  }
  return data as T;
}

function basenameOf(p: string): string {
  const clean = String(p || '').split(/[?#]/)[0] || '';
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || 'download';
}

function mimeFromName(name: string): string {
  const ext = name.toLowerCase().split('.').pop() || '';
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'svg':
      return 'image/svg+xml';
    case 'pdf':
      return 'application/pdf';
    case 'eps':
      return 'application/postscript';
    case 'odg':
      return 'application/vnd.oasis.opendocument.graphics';
    case 'json':
      return 'application/json';
    case 'txt':
      return 'text/plain';
    case 'png':
    default:
      return 'image/png';
  }
}

function stripDataUrl(base64: string): string {
  const s = String(base64 || '');
  const i = s.indexOf('base64,');
  return i >= 0 ? s.slice(i + 7) : s;
}

function downloadBase64(fullPath: string, base64: string): void {
  const cached = downloadCache.get(fullPath);
  const filename = cached?.filename || basenameOf(fullPath) || 'moguya-export.png';
  const mime = cached?.mime || mimeFromName(filename);
  const raw = stripDataUrl(base64).replace(/\s+/g, '');
  const binary = atob(raw);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result ?? ''));
    r.onerror = () => reject(r.error ?? new Error('读取文件失败'));
    r.readAsDataURL(file);
  });
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result ?? ''));
    r.onerror = () => reject(r.error ?? new Error('读取文件失败'));
    r.readAsText(file);
  });
}

/** 弹出系统文件选择器，不依赖 Electron。 */
function pickBrowserFile(options?: {
  filters?: { name: string; extensions: string[] }[];
}): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.style.opacity = '0';
    const exts = (options?.filters ?? []).flatMap((f) => f.extensions ?? []);
    if (exts.length) {
      input.accept = exts.map((e) => `.${String(e).replace(/^\./, '')}`).join(',');
    }
    let settled = false;
    const finish = (file: File | null) => {
      if (settled) return;
      settled = true;
      input.remove();
      window.removeEventListener('focus', onFocus);
      resolve(file);
    };
    const onFocus = () => {
      // 某些浏览器不触发 cancel 事件：回到窗口后延迟检查是否仍未选择文件。
      setTimeout(() => {
        if (!settled && (!input.files || input.files.length === 0)) finish(null);
      }, 500);
    };
    input.addEventListener('change', () => {
      finish(input.files?.[0] ?? null);
    });
    input.addEventListener('cancel', () => finish(null));
    document.body.appendChild(input);
    window.addEventListener('focus', onFocus, { once: true });
    input.click();
  });
}

function resolveCachedFile(tokenOrPath: string): File | null {
  if (fileCache.has(tokenOrPath)) return fileCache.get(tokenOrPath) || null;
  return null;
}

function buildFontFaces() {
  return WEB_FONTS.map((familyName) => ({
    familyName,
    postScriptName: familyName.replace(/\s+/g, '-'),
    weight: '400',
    style: 'normal',
    styleLabel: 'Regular',
    englishFamilyGuess: familyName,
  }));
}

export function installWebBridge(): void {
  if (typeof window === 'undefined') return;
  if (window.yiman) return;

  const projectApi = {
    async matteImageFromDataUrl(
      dataUrl: string,
      options?: { mattingModel?: string; downsampleRatio?: number },
    ): Promise<{ ok: boolean; dataUrl?: string; error?: string }> {
      try {
        const res = await apiJson<{ ok: boolean; dataUrl?: string; error?: string }>('/api/matte', {
          method: 'POST',
          body: JSON.stringify({
            image: dataUrl,
            modelId: options?.mattingModel,
            downsampleRatio: options?.downsampleRatio,
          }),
        });
        return res;
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
    /** Web 模式没有旧「漫剧素材库」；保持方法与 Electron preload 兼容的安全空实现。 */
    async getAssetDataUrl(_projectDir: string, _path: string): Promise<string | null> {
      return null;
    },
    async getAssets(_projectDir: string): Promise<Array<{ id: string; path: string }>> {
      return [];
    },
    async saveAssetFromBase64(
      _projectDir: string,
      _base64Data: string,
      _ext?: string,
      _type?: string,
    ): Promise<{ ok: boolean; path?: string; error?: string }> {
      return { ok: false, error: '本地 Web 模式不支持旧「漫剧素材库」；请使用导出或保存项目。' };
    },
  };

  const bridge = {
    dialog: {
      async openDirectory(): Promise<string | null> {
        return null;
      },
      async openFile(options?: { filters?: { name: string; extensions: string[] }[] }): Promise<string | null> {
        const file = await pickBrowserFile(options);
        if (!file) return null;
        const token = newToken(FILE_TOKEN_PREFIX);
        fileCache.set(token, file);
        return token;
      },
      async saveFile(options?: {
        defaultPath?: string;
        filters?: { name: string; extensions: string[] }[];
      }): Promise<string | null> {
        const rawDefault = options?.defaultPath || '';
        const name = rawDefault.startsWith(DOWNLOAD_TOKEN_PREFIX)
          ? decodeURIComponent(rawDefault.slice(DOWNLOAD_TOKEN_PREFIX.length)) || 'moguya-export.png'
          : basenameOf(rawDefault || 'moguya-export.png') || 'moguya-export.png';
        const token = newToken(DOWNLOAD_TOKEN_PREFIX);
        downloadCache.set(token, { filename: name, mime: mimeFromName(name) });
        return token;
      },
    },

    fs: {
      async pathExists(p: string): Promise<boolean> {
        return fileCache.has(p) || downloadCache.has(p);
      },
      async pathDirname(p: string): Promise<string> {
        const clean = String(p || '');
        if (!clean) return '';
        if (clean.includes('://')) return '';
        const i = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
        return i > 0 ? clean.slice(0, i) : '';
      },
      async pathJoin(...parts: string[]): Promise<string> {
        const list = parts.filter((p) => String(p ?? '').length > 0);
        if (!list.length) return '';
        const first = String(list[0]);
        if (first.includes('://')) {
          return [first.replace(/\/+$/, ''), ...list.slice(1).map((p) => String(p).replace(/^\/+/, ''))]
            .filter(Boolean)
            .join('/');
        }
        return list
          .map((p, i) => (i === 0 ? String(p).replace(/[\\/]+$/, '') : String(p).replace(/^[\\/]+|[\\/]+$/g, '')))
          .filter(Boolean)
          .join('/');
      },
      async getUnusedSaveDefaultPath(_dir: string, fileName: string): Promise<string | null> {
        const name = basenameOf(fileName || 'moguya-export.png') || 'moguya-export.png';
        return `${DOWNLOAD_TOKEN_PREFIX}${encodeURIComponent(name)}`;
      },
      async getSafeFilePath(fullCandidatePath: string): Promise<string> {
        return fullCandidatePath;
      },
      async writeBase64File(fullPath: string, base64: string): Promise<{ ok: boolean; error?: string }> {
        try {
          downloadBase64(fullPath, base64);
          return { ok: true };
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      },
      async removePathRecursive(_fullPath: string): Promise<{ ok: boolean; error?: string }> {
        return { ok: true };
      },
      async readFileAsDataUrl(fullPath: string): Promise<string | null> {
        try {
          if (/^https?:|^\/api\//i.test(fullPath)) {
            const res = await fetch(fullPath.startsWith('/') ? fullPath : fullPath);
            if (!res.ok) return null;
            const blob = await res.blob();
            return await new Promise<string>((resolve, reject) => {
              const r = new FileReader();
              r.onload = () => resolve(String(r.result ?? ''));
              r.onerror = () => reject(r.error);
              r.readAsDataURL(blob);
            });
          }
          const file = resolveCachedFile(fullPath);
          return file ? await readFileAsDataUrl(file) : null;
        } catch {
          return null;
        }
      },
      async readUtf8File(fullPath: string): Promise<string | null> {
        try {
          const file = resolveCachedFile(fullPath);
          return file ? await readFileAsText(file) : null;
        } catch {
          return null;
        }
      },
      async readImageFileForEditor(fullPath: string) {
        try {
          const file = resolveCachedFile(fullPath);
          if (!file) return { ok: false as const, error: '请重新选择文件' };
          const lower = file.name.toLowerCase();
          if (file.type === 'image/svg+xml' || lower.endsWith('.svg')) {
            return { ok: true as const, kind: 'svg' as const, svgText: await readFileAsText(file) };
          }
          return { ok: true as const, kind: 'raster' as const, dataUrl: await readFileAsDataUrl(file) };
        } catch (e) {
          return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
        }
      },
      getPathForFile(_file: File): string {
        // 浏览器无法取得绝对路径；调用方会回退到 FileReader / readBrowserFileAsUtf8。
        return '';
      },
    },

    settings: {
      async get(): Promise<AISettings> {
        return await apiJson<AISettings>('/api/settings');
      },
      async save(data: AISettings): Promise<{ ok: boolean; error?: string }> {
        try {
          return await apiJson<{ ok: boolean; error?: string }>('/api/settings', {
            method: 'PUT',
            body: JSON.stringify(data),
          });
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      },
    },

    localComfyui: {
      async checkInstallDir(installDir: string): Promise<ComfyuiInstallDirCheck> {
        return await apiJson<ComfyuiInstallDirCheck>('/api/local-comfyui/check-install-dir', {
          method: 'POST',
          body: JSON.stringify({ installDir }),
        });
      },
    },

    hardware: {
      async get(): Promise<LocalHardwareSnapshot> {
        return await apiJson<LocalHardwareSnapshot>('/api/hardware');
      },
      async refresh(): Promise<LocalHardwareSnapshot> {
        return await apiJson<LocalHardwareSnapshot>('/api/hardware/refresh', { method: 'POST' });
      },
    },

    system: {
      async getFonts(): Promise<string[]> {
        return [...WEB_FONTS];
      },
      async getFontFaces() {
        return buildFontFaces();
      },
    },

    plugins: {
      async list(): Promise<ImagePluginInfo[]> {
        return await apiJson<ImagePluginInfo[]>('/api/plugins');
      },
      async run(request: ImagePluginRunRequest): Promise<ImagePluginRunResult> {
        try {
          return await apiJson<ImagePluginRunResult>('/api/plugins/run', {
            method: 'POST',
            body: JSON.stringify(request),
          });
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      },
      async testProvider(target: ImageProviderTestTarget): Promise<ImageProviderTestResult> {
        try {
          return await apiJson<ImageProviderTestResult>('/api/providers/test', {
            method: 'POST',
            body: JSON.stringify(target),
          });
        } catch (e) {
          return { ok: false, message: e instanceof Error ? e.message : String(e) };
        }
      },
      async installCheck(pluginId: string): Promise<ImagePluginInstallStatus> {
        return await apiJson<ImagePluginInstallStatus>(
          `/api/plugins/${encodeURIComponent(pluginId)}/install-check`,
        );
      },
      async installStart(
        pluginId: string,
        options?: { acknowledgeHardwareWarning?: boolean },
      ): Promise<ImagePluginInstallStartResult> {
        try {
          return await apiJson<ImagePluginInstallStartResult>(
            `/api/plugins/${encodeURIComponent(pluginId)}/install`,
            {
              method: 'POST',
              body: JSON.stringify({
                acknowledgeHardwareWarning: options?.acknowledgeHardwareWarning === true,
              }),
            },
          );
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      },
      async installStatus(pluginId: string): Promise<ImagePluginInstallJobResponse> {
        try {
          return await apiJson<ImagePluginInstallJobResponse>(
            `/api/plugins/${encodeURIComponent(pluginId)}/install-status`,
          );
        } catch (e) {
          return { ok: false, job: null, error: e instanceof Error ? e.message : String(e) };
        }
      },
    },

    project: projectApi,

    // 旧「漫剧项目」素材库：本地 Web 模式没有该数据源，返回空列表使入口禁用。
    projects: {
      async list(): Promise<Array<{ id: string; name: string; project_dir: string }>> {
        return [];
      },
    },

    imageProjects: {
      async list(): Promise<ImageProjectItem[]> {
        return await apiJson<ImageProjectItem[]>('/api/image-projects');
      },
      async create(payload: {
        name: string;
        docWidth: number;
        docHeight: number;
        docBackgroundColor: string;
      }): Promise<{ ok: boolean; id?: string; error?: string }> {
        return await apiJson('/api/image-projects', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      },
      async saveDoc(payload: {
        id: string;
        name: string;
        docWidth: number;
        docHeight: number;
        docBackgroundColor: string;
        objects: unknown[];
      }): Promise<{ ok: boolean; error?: string }> {
        const { id, ...rest } = payload;
        return await apiJson(`/api/image-projects/${encodeURIComponent(id)}/doc`, {
          method: 'POST',
          body: JSON.stringify(rest),
        });
      },
      async loadDoc(id: string) {
        return await apiJson(`/api/image-projects/${encodeURIComponent(id)}/doc`);
      },
      async delete(id: string): Promise<{ ok: boolean; error?: string }> {
        return await apiJson(`/api/image-projects/${encodeURIComponent(id)}`, {
          method: 'DELETE',
        });
      },
      async rename(id: string, name: string): Promise<{ ok: boolean; error?: string }> {
        return await apiJson(`/api/image-projects/${encodeURIComponent(id)}/rename`, {
          method: 'POST',
          body: JSON.stringify({ name }),
        });
      },
      async saveCover(id: string, base64Png: string): Promise<{ ok: boolean; error?: string }> {
        return await apiJson(`/api/image-projects/${encodeURIComponent(id)}/cover`, {
          method: 'POST',
          body: JSON.stringify({ base64Png }),
        });
      },
    },
  };

  window.yiman = bridge as unknown as Window['yiman'];
  document.documentElement.dataset.moguyaRuntime = 'web';
  console.info('[moguya] 本地 Web 模式已启用（window.yiman bridge）');
}
