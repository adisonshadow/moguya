/**
 * 蘑菇鸭 - Electron 主进程入口（精简自芝绘 electron/main/index.ts）
 * 只保留图片编辑器所需：
 *   - 单窗口 + preload
 *   - plugins/ 图像插件（去水印等）：ComfyUI API / 大模型 API（与本地 Web 模式共用运行时）
 *   - IPC：dialog / fs / system(字体) / settings / plugins / matte / image-projects(历史)
 */
import { app, BrowserWindow, ipcMain, dialog } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { initAppDb } from './db';
import { loadAISettings, saveAISettings, type AISettings } from './settings';
import { readImageFileForEditor } from './imageEditorImport';
import { getLastDialogDir, rememberDialogDir, resolveSaveDefaultPath } from './dialogState';
import { getSystemFonts, getSystemFontFaces } from './fontService';
import {
  checkPluginInstall,
  getPluginInstallJob,
  listPlugins,
  runPlugin,
  startPluginInstall,
  testProvider,
} from '../../server/pluginHost.mjs';
import { matteImageFromDataUrlWithLlm } from '../../server/imageMatting.mjs';
import { checkComfyuiInstallDir } from '../../server/comfyuiInstallDir.mjs';
import { formatHardwareStartupLine, getHardwareSnapshot } from '../../server/hardware.mjs';
import type {
  ImagePluginRunRequest,
  ImageProviderTestTarget,
} from '../../src/types/plugins';
import {
  listImageProjects,
  createImageProject,
  saveImageProjectDoc,
  loadImageProjectDoc,
  deleteImageProject,
  renameImageProject,
  saveImageProjectCover,
} from './imageProjectStore';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 可选：把桌面端 userData 指向自定义目录（测试/便携使用；本地 Web 模式也用同名环境变量）
const dataDirOverride = process.env.MOGUYA_DATA_DIR?.trim();
if (dataDirOverride) {
  try {
    const resolved = path.resolve(dataDirOverride);
    fs.mkdirSync(resolved, { recursive: true });
    app.setPath('userData', resolved);
  } catch (e) {
    console.warn('[Electron] MOGUYA_DATA_DIR 无效，继续使用默认 userData：', e);
  }
}

let mainWindow: BrowserWindow | null = null;
const isDev = !!process.env.VITE_DEV_SERVER_URL;

function createWindow(): void {
  // preload 构建为 CommonJS，避免 ESM 下 require 未定义
  const preloadPath = path.join(__dirname, '../preload/index.cjs');
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    backgroundColor: '#141414',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
      sandbox: false,
    },
    show: false,
  });

  const reveal = () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
    }
  };
  mainWindow.once('ready-to-show', () => {
    reveal();
    if (isDev) mainWindow?.webContents.openDevTools();
  });
  // 页面加载失败时 ready-to-show 可能不触发，避免一直无窗口
  setTimeout(reveal, 4000);

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (isDev && devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    if (isDev && !devUrl) {
      console.error('[Electron] VITE_DEV_SERVER_URL 未设置，无法加载开发页面');
    }
    const htmlPath = path.join(__dirname, '../../dist/index.html');
    mainWindow.loadFile(htmlPath).catch((e) => {
      console.error('[Electron] loadFile 失败:', htmlPath, e);
      reveal();
    });
  }

  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[Electron] 页面加载失败:', { code, desc, url });
    reveal();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ---------- 图像插件（plugins/ 目录） ----------
function getPluginsRoot(): string {
  const fromEnv = process.env.MOGUYA_PLUGINS_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  if (app.isPackaged) return path.join(process.resourcesPath, 'plugins');
  // 开发态：dist-electron/main/index.js → 项目根目录/plugins
  return path.resolve(__dirname, '../../plugins');
}

// ---------- 抠图：仅大模型 API（不再启动任何本地图像模型服务） ----------
async function handleMatteImageFromDataUrl(
  _: unknown,
  dataUrl: string,
  options?: { mattingModel?: string; downsampleRatio?: number },
): Promise<{ ok: boolean; dataUrl?: string; error?: string }> {
  try {
    return await matteImageFromDataUrlWithLlm({
      settings: loadAISettings(),
      image: dataUrl,
      modelId: options?.mattingModel,
    });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// ---------- IPC 注册 ----------
function registerIpc(): void {
  ipcMain.handle('app:local-comfyui:checkInstallDir', async (_, installDir: string) =>
    checkComfyuiInstallDir(installDir),
  );
  // ---- 本地显卡 / 显存（启动探测 + 设置页刷新 + 安装前校验）----
  ipcMain.handle('app:hardware:get', async () => getHardwareSnapshot());
  ipcMain.handle('app:hardware:refresh', async () => getHardwareSnapshot({ refresh: true }));
  // ---- dialog ----
  ipcMain.handle('app:dialog:openDirectory', async () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const r = await dialog.showOpenDialog(win!, {
      defaultPath: getLastDialogDir('openDirectory'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    rememberDialogDir('openDirectory', r.filePaths[0]);
    return r.filePaths[0];
  });

  ipcMain.handle(
    'app:dialog:openFile',
    async (_, options?: { filters?: { name: string; extensions: string[] }[] }) => {
      const win = BrowserWindow.getFocusedWindow() || mainWindow;
      const filters = options?.filters ?? [
        {
          name: '图片与文档',
          extensions: [
            'png',
            'jpg',
            'jpeg',
            'gif',
            'webp',
            'bmp',
            'tif',
            'tiff',
            'svg',
            'svgz',
            'pdf',
            'eps',
            'ps',
            'odg',
          ],
        },
      ];
      const r = await dialog.showOpenDialog(win!, {
        defaultPath: getLastDialogDir('openFile'),
        properties: ['openFile'],
        filters,
      });
      if (r.canceled || !r.filePaths[0]) return null;
      rememberDialogDir('openFile', path.dirname(r.filePaths[0]));
      return r.filePaths[0];
    },
  );

  ipcMain.handle(
    'app:dialog:saveFile',
    async (_, options?: { defaultPath?: string; filters?: { name: string; extensions: string[] }[] }) => {
      const win = BrowserWindow.getFocusedWindow() || mainWindow;
      const lastDir = getLastDialogDir('saveFile');
      const r = await dialog.showSaveDialog(win!, {
        defaultPath: resolveSaveDefaultPath(options?.defaultPath, lastDir),
        filters: options?.filters ?? [{ name: '图片', extensions: ['png', 'jpg', 'webp', 'svg', 'pdf'] }],
      });
      if (r.canceled || !r.filePath) return null;
      rememberDialogDir('saveFile', path.dirname(r.filePath));
      return r.filePath;
    },
  );

  // ---- fs ----
  ipcMain.handle('app:fs:pathExists', (_, p: string) => fs.existsSync(p));

  ipcMain.handle('app:fs:pathDirname', (_, p: string) => {
    try {
      if (!p?.trim()) return '';
      return path.dirname(path.normalize(p));
    } catch {
      return '';
    }
  });

  ipcMain.handle('app:fs:pathJoin', (_, parts: string[]) => {
    try {
      const a = (parts ?? []).map((x) => String(x ?? '').trim()).filter(Boolean);
      if (!a.length) return '';
      return path.normalize(path.join(...a));
    } catch {
      return '';
    }
  });

  ipcMain.handle('app:fs:getUnusedSaveDefaultPath', async (_, dir: string, fileName: string) => {
    const rawDir = dir?.trim();
    const rawName = fileName?.trim();
    if (!rawDir || !rawName) return null;
    try {
      const resolvedDir = path.normalize(rawDir);
      const name = path.basename(path.normalize(rawName));
      if (!name) return path.join(resolvedDir, rawName);
      const ext = path.extname(name);
      const base = path.basename(name, ext);
      let n = 0;
      for (;;) {
        const piece = n === 0 ? name : `${base} (${n})${ext}`;
        const candidatePath = path.normalize(path.join(resolvedDir, piece));
        try {
          await fs.promises.access(candidatePath, fs.constants.F_OK);
          n += 1;
        } catch {
          return candidatePath;
        }
      }
    } catch {
      return null;
    }
  });

  ipcMain.handle('app:fs:getSafeFilePath', async (_, fullCandidatePath: string) => {
    const raw = fullCandidatePath?.trim();
    if (!raw) return '';
    try {
      const normalized = path.normalize(raw);
      const dir = path.dirname(normalized);
      const name = path.basename(normalized);
      if (!name) return normalized;
      const ext = path.extname(name);
      const base = path.basename(name, ext);
      let n = 0;
      for (;;) {
        const piece = n === 0 ? name : `${base} (${n})${ext}`;
        const candidatePath = path.normalize(path.join(dir, piece));
        try {
          await fs.promises.access(candidatePath, fs.constants.F_OK);
          n += 1;
        } catch {
          return candidatePath;
        }
      }
    } catch {
      return path.normalize(raw);
    }
  });

  ipcMain.handle('app:fs:writeBase64File', (_, fullPath: string, base64: string) => {
    try {
      if (!fullPath?.trim()) return { ok: false as const, error: '路径无效' };
      const normalized = path.normalize(fullPath.trim());
      const dir = path.dirname(normalized);
      fs.mkdirSync(dir, { recursive: true });
      const buf = Buffer.from(base64, 'base64');
      fs.writeFileSync(normalized, buf);
      return { ok: true as const };
    } catch (e: unknown) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle('app:fs:removePathRecursive', (_, fullPath: string) => {
    try {
      if (!fullPath?.trim()) return { ok: false as const, error: '路径无效' };
      const normalized = path.normalize(fullPath.trim());
      if (fs.existsSync(normalized)) {
        fs.rmSync(normalized, { recursive: true, force: true });
      }
      return { ok: true as const };
    } catch (e: unknown) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle('app:fs:readFileAsDataUrl', (_, fullPath: string) => {
    try {
      if (!fullPath?.trim() || !fs.existsSync(fullPath)) return null;
      const normalized = path.normalize(fullPath);
      const buf = fs.readFileSync(normalized);
      const ext = path.extname(normalized).toLowerCase();
      const mime =
        ext === '.png'
          ? 'image/png'
          : ext === '.gif'
            ? 'image/gif'
            : ext === '.webp'
              ? 'image/webp'
              : ext === '.svg' || ext === '.svgz'
                ? 'image/svg+xml'
                : ext === '.bmp'
                  ? 'image/bmp'
                  : ext === '.tif' || ext === '.tiff'
                    ? 'image/tiff'
                    : 'image/jpeg';
      return `data:${mime};base64,${buf.toString('base64')}`;
    } catch {
      return null;
    }
  });

  ipcMain.handle('app:fs:readUtf8File', (_, fullPath: string) => {
    try {
      if (!fullPath?.trim() || !fs.existsSync(fullPath)) return null;
      const normalized = path.normalize(fullPath);
      const raw = fs.readFileSync(normalized, 'utf8');
      const t = raw.replace(/^\uFEFF/, '').trim();
      return t || null;
    } catch {
      return null;
    }
  });

  ipcMain.handle('app:fs:readImageFileForEditor', async (_, fullPath: string) =>
    readImageFileForEditor(fullPath),
  );

  // ---- system（字体）----
  ipcMain.handle('app:system:getFonts', () => getSystemFonts());
  ipcMain.handle('app:system:getFontFaces', () => getSystemFontFaces());

  // ---- settings ----
  ipcMain.handle('app:settings:get', () => loadAISettings());
  ipcMain.handle('app:settings:save', async (_, data: AISettings) => saveAISettings(data));

  // ---- 图像插件（plugins/）：ComfyUI API / 大模型 API ----
  ipcMain.handle('app:plugins:list', async () => {
    // 硬件快照仅用于附加 hardwareFit；探测失败时不影响插件列表。
    let hardware: Awaited<ReturnType<typeof getHardwareSnapshot>> | undefined;
    try {
      hardware = await getHardwareSnapshot();
    } catch {
      hardware = undefined;
    }
    return listPlugins({
      pluginsRoot: getPluginsRoot(),
      getSettings: loadAISettings,
      ...(hardware ? { hardware } : {}),
    });
  });
  ipcMain.handle('app:plugins:run', async (_, request: ImagePluginRunRequest) =>
    runPlugin({
      pluginsRoot: getPluginsRoot(),
      getSettings: loadAISettings,
      request,
    }),
  );
  ipcMain.handle(
    'app:plugins:testProvider',
    async (_, target: ImageProviderTestTarget) =>
      testProvider({ getSettings: loadAISettings, target }),
  );
  ipcMain.handle('app:plugins:installCheck', async (_, pluginId: string) =>
    checkPluginInstall({
      pluginsRoot: getPluginsRoot(),
      pluginId,
      getSettings: loadAISettings,
    }),
  );
  ipcMain.handle(
    'app:plugins:installStart',
    async (_, pluginId: string, options?: { acknowledgeHardwareWarning?: boolean }) => {
      let hardware: Awaited<ReturnType<typeof getHardwareSnapshot>> | undefined;
      try {
        hardware = await getHardwareSnapshot();
      } catch {
        hardware = undefined;
      }
      return startPluginInstall({
        pluginsRoot: getPluginsRoot(),
        pluginId,
        getSettings: loadAISettings,
        ...(hardware ? { hardware } : {}),
        acknowledgeHardwareWarning: options?.acknowledgeHardwareWarning === true,
      });
    },
  );
  ipcMain.handle('app:plugins:installStatus', async (_, pluginId: string) => ({
    ok: true,
    job: getPluginInstallJob(pluginId),
  }));

  // ---- 抠图 ----
  ipcMain.handle('app:project:matteImageFromDataUrl', handleMatteImageFromDataUrl);
  ipcMain.handle('app:editor:matteImageFromDataUrl', handleMatteImageFromDataUrl);

  // ---- 历史项目（图片编辑文档持久化）----
  ipcMain.handle('app:image-projects:list', () => listImageProjects());
  ipcMain.handle(
    'app:image-projects:create',
    (_, payload: { name: string; docWidth: number; docHeight: number; docBackgroundColor: string }) =>
      createImageProject(payload),
  );
  ipcMain.handle(
    'app:image-projects:saveDoc',
    async (
      _,
      payload: {
        id: string;
        name: string;
        docWidth: number;
        docHeight: number;
        docBackgroundColor: string;
        objects: unknown[];
      },
    ) => saveImageProjectDoc(payload),
  );
  ipcMain.handle('app:image-projects:loadDoc', async (_, id: string) => loadImageProjectDoc(id));
  ipcMain.handle('app:image-projects:delete', async (_, id: string) => deleteImageProject(id));
  ipcMain.handle('app:image-projects:rename', async (_, id: string, name: string) =>
    renameImageProject(id, name),
  );
  ipcMain.handle('app:image-projects:saveCover', async (_, id: string, base64Png: string) =>
    saveImageProjectCover(id, base64Png),
  );
}

// ---------- 启动 ----------
app.whenReady().then(async () => {
  initAppDb();
  // 启动时探测本地显卡并打印摘要；失败不影响应用启动（设置页/安装前会再检测）。
  try {
    const snapshot = await getHardwareSnapshot();
    console.log(formatHardwareStartupLine(snapshot));
  } catch (e) {
    console.warn(
      `本地显卡：检测失败（${e instanceof Error ? e.message : String(e)}）；安装插件前会再尝试检测。`,
    );
  }
  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
