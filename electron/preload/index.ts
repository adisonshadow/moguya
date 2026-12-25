/**
 * 蘑菇鸭 - Electron preload 桥。
 * 渲染进程统一通过 window.yiman.* 访问；本地 Web 模式由 src/platform/webBridge.ts 提供等价实现。
 */
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  ImagePluginInfo,
  ImagePluginInstallJobResponse,
  ImagePluginInstallStartResult,
  ImagePluginInstallStartOptions,
  ImagePluginInstallStatus,
  ImagePluginRunRequest,
  ImagePluginRunResult,
  ImageProviderTestResult,
  ImageProviderTestTarget,
} from '../../src/types/plugins';
import type { LocalHardwareSnapshot } from '../../src/types/hardware';
import type { ComfyuiInstallDirCheck } from '../../src/types/settings';

const api = {
  dialog: {
    openDirectory: () => ipcRenderer.invoke('app:dialog:openDirectory'),
    openFile: (options?: { filters?: { name: string; extensions: string[] }[] }) =>
      ipcRenderer.invoke('app:dialog:openFile', options),
    saveFile: (options?: { defaultPath?: string; filters?: { name: string; extensions: string[] }[] }) =>
      ipcRenderer.invoke('app:dialog:saveFile', options),
  },
  localComfyui: {
    checkInstallDir: (installDir: string) =>
      ipcRenderer.invoke(
        'app:local-comfyui:checkInstallDir',
        installDir,
      ) as Promise<ComfyuiInstallDirCheck>,
  },
  hardware: {
    get: () => ipcRenderer.invoke('app:hardware:get') as Promise<LocalHardwareSnapshot>,
    refresh: () =>
      ipcRenderer.invoke('app:hardware:refresh') as Promise<LocalHardwareSnapshot>,
  },
  fs: {
    pathExists: (p: string) => ipcRenderer.invoke('app:fs:pathExists', p),
    pathDirname: (p: string) => ipcRenderer.invoke('app:fs:pathDirname', p) as Promise<string>,
    pathJoin: (...parts: string[]) => ipcRenderer.invoke('app:fs:pathJoin', parts) as Promise<string>,
    getUnusedSaveDefaultPath: (dir: string, fileName: string) =>
      ipcRenderer.invoke('app:fs:getUnusedSaveDefaultPath', dir, fileName) as Promise<string | null>,
    getSafeFilePath: (fullCandidatePath: string) =>
      ipcRenderer.invoke('app:fs:getSafeFilePath', fullCandidatePath) as Promise<string>,
    writeBase64File: (fullPath: string, base64: string) =>
      ipcRenderer.invoke('app:fs:writeBase64File', fullPath, base64) as Promise<{ ok: boolean; error?: string }>,
    removePathRecursive: (fullPath: string) =>
      ipcRenderer.invoke('app:fs:removePathRecursive', fullPath) as Promise<{ ok: boolean; error?: string }>,
    readFileAsDataUrl: (fullPath: string) =>
      ipcRenderer.invoke('app:fs:readFileAsDataUrl', fullPath) as Promise<string | null>,
    readUtf8File: (fullPath: string) =>
      ipcRenderer.invoke('app:fs:readUtf8File', fullPath) as Promise<string | null>,
    readImageFileForEditor: (fullPath: string) =>
      ipcRenderer.invoke('app:fs:readImageFileForEditor', fullPath) as Promise<
        | { ok: true; kind: 'raster'; dataUrl: string }
        | { ok: true; kind: 'svg'; svgText: string }
        | { ok: false; error: string }
      >,
    /** 拖入本地文件时取绝对路径（Electron） */
    getPathForFile: (file: File) => webUtils.getPathForFile(file),
  },
  settings: {
    get: () => ipcRenderer.invoke('app:settings:get'),
    save: (data: unknown) => ipcRenderer.invoke('app:settings:save', data),
  },
  system: {
    getFonts: () => ipcRenderer.invoke('app:system:getFonts') as Promise<string[]>,
    getFontFaces: () =>
      ipcRenderer.invoke('app:system:getFontFaces') as Promise<
        Array<{
          familyName: string;
          postScriptName: string;
          weight: string;
          style: string;
          styleLabel?: string;
          englishFamilyGuess?: string;
        }>
      >,
  },
  /** plugins/ 图像插件：与本地 Web 模式共用 server/pluginHost.mjs */
  plugins: {
    list: () => ipcRenderer.invoke('app:plugins:list') as Promise<ImagePluginInfo[]>,
    run: (request: ImagePluginRunRequest) =>
      ipcRenderer.invoke('app:plugins:run', request) as Promise<ImagePluginRunResult>,
    testProvider: (target: ImageProviderTestTarget) =>
      ipcRenderer.invoke('app:plugins:testProvider', target) as Promise<ImageProviderTestResult>,
    installCheck: (pluginId: string) =>
      ipcRenderer.invoke('app:plugins:installCheck', pluginId) as Promise<ImagePluginInstallStatus>,
    installStart: (pluginId: string, options?: ImagePluginInstallStartOptions) =>
      ipcRenderer.invoke(
        'app:plugins:installStart',
        pluginId,
        options,
      ) as Promise<ImagePluginInstallStartResult>,
    installStatus: (pluginId: string) =>
      ipcRenderer.invoke('app:plugins:installStatus', pluginId) as Promise<ImagePluginInstallJobResponse>,
  },
  project: {
    matteImageFromDataUrl: (
      dataUrl: string,
      options?: { mattingModel?: string; downsampleRatio?: number },
    ) =>
      ipcRenderer.invoke('app:project:matteImageFromDataUrl', dataUrl, options) as Promise<{
        ok: boolean;
        dataUrl?: string;
        error?: string;
      }>,
  },
  /** 历史图片项目 */
  imageProjects: {
    list: () => ipcRenderer.invoke('app:image-projects:list'),
    create: (payload: { name: string; docWidth: number; docHeight: number; docBackgroundColor: string }) =>
      ipcRenderer.invoke('app:image-projects:create', payload),
    saveDoc: (payload: {
      id: string;
      name: string;
      docWidth: number;
      docHeight: number;
      docBackgroundColor: string;
      objects: unknown[];
    }) => ipcRenderer.invoke('app:image-projects:saveDoc', payload),
    loadDoc: (id: string) => ipcRenderer.invoke('app:image-projects:loadDoc', id),
    delete: (id: string) => ipcRenderer.invoke('app:image-projects:delete', id),
    rename: (id: string, name: string) => ipcRenderer.invoke('app:image-projects:rename', id, name),
    saveCover: (id: string, base64Png: string) =>
      ipcRenderer.invoke('app:image-projects:saveCover', id, base64Png),
  },
};

contextBridge.exposeInMainWorld('yiman', api);

export type YimanApi = typeof api;
