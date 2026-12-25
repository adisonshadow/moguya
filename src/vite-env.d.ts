/// <reference types="vite/client" />

import type { AISettings, ComfyuiInstallDirCheck } from './types/settings';
import type { ImageProjectItem } from './types/project';
import type { LocalHardwareSnapshot } from './types/hardware';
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
} from './types/plugins';

declare global {
  /** 构建时由 Vite define 注入的应用版本（package.json version） */
  const __APP_VERSION__: string;

  interface Window {
    /**
     * 桌面端由 preload 注入；本地 Web 模式由 src/platform/webBridge.ts 注入等价实现。
     * 渲染进程始终通过这个命名空间访问系统/API 能力。
     */
    yiman?: {
      dialog: {
        openDirectory: () => Promise<string | null>;
        openFile: (options?: {
          filters?: { name: string; extensions: string[] }[];
        }) => Promise<string | null>;
        saveFile: (options?: {
          defaultPath?: string;
          filters?: { name: string; extensions: string[] }[];
        }) => Promise<string | null>;
      };
      fs: {
        pathExists: (p: string) => Promise<boolean>;
        pathDirname: (p: string) => Promise<string>;
        pathJoin: (...parts: string[]) => Promise<string>;
        getUnusedSaveDefaultPath: (dir: string, fileName: string) => Promise<string | null>;
        getSafeFilePath: (fullCandidatePath: string) => Promise<string>;
        writeBase64File: (fullPath: string, base64: string) => Promise<{ ok: boolean; error?: string }>;
        removePathRecursive: (fullPath: string) => Promise<{ ok: boolean; error?: string }>;
        readFileAsDataUrl: (fullPath: string) => Promise<string | null>;
        readUtf8File: (fullPath: string) => Promise<string | null>;
        readImageFileForEditor: (
          fullPath: string,
        ) => Promise<
          | { ok: true; kind: 'raster'; dataUrl: string }
          | { ok: true; kind: 'svg'; svgText: string }
          | { ok: false; error: string }
        >;
        /** 拖入本地文件时取绝对路径（Electron）；Web 模式下返回空字符串，调用方回退 FileReader */
        getPathForFile: (file: File) => string;
      };
      settings: {
        get: () => Promise<AISettings>;
        save: (data: AISettings) => Promise<{ ok: boolean; error?: string }>;
      };
      /** 本地 ComfyUI 安装目录即时检查（设置页输入时校验） */
      localComfyui: {
        checkInstallDir: (installDir: string) => Promise<ComfyuiInstallDirCheck>;
      };
      /** 本地显卡 / 显存探测（Electron 走 IPC，Web 走 /api/hardware） */
      hardware?: {
        get: () => Promise<LocalHardwareSnapshot>;
        refresh: () => Promise<LocalHardwareSnapshot>;
      };
      system: {
        getFonts: () => Promise<string[]>;
        getFontFaces: () => Promise<
          Array<{
            familyName: string;
            postScriptName: string;
            weight: string;
            style: string;
            styleLabel?: string;
            englishFamilyGuess?: string;
          }>
        >;
      };
      /** 图像插件（plugins/ 目录）：Electron 走 IPC，Web 走 /api/plugins */
      plugins: {
        list: () => Promise<ImagePluginInfo[]>;
        run: (request: ImagePluginRunRequest) => Promise<ImagePluginRunResult>;
        testProvider: (target: ImageProviderTestTarget) => Promise<ImageProviderTestResult>;
        /** 本地 ComfyUI 插件安装：检查缺失 → 确认后开始下载 → 轮询进度 */
        installCheck: (pluginId: string) => Promise<ImagePluginInstallStatus>;
        installStart: (
          pluginId: string,
          options?: ImagePluginInstallStartOptions,
        ) => Promise<ImagePluginInstallStartResult>;
        installStatus: (pluginId: string) => Promise<ImagePluginInstallJobResponse>;
      };
      project: {
        matteImageFromDataUrl: (
          dataUrl: string,
          options?: { mattingModel?: string; downsampleRatio?: number },
        ) => Promise<{ ok: boolean; dataUrl?: string; error?: string }>;
        /** 旧「漫剧素材库」接口：Web 模式为空实现，Electron 侧按需逐步迁移 */
        getAssetDataUrl?: (projectDir: string, path: string) => Promise<string | null>;
        getAssets?: (projectDir: string) => Promise<Array<{ id: string; path: string }>>;
        saveAssetFromBase64?: (
          projectDir: string,
          base64Data: string,
          ext?: string,
          type?: string,
        ) => Promise<{ ok: boolean; path?: string; error?: string }>;
      };
      /** 历史图片项目（SQLite / 本地 JSON 存储） */
      imageProjects: {
        list: () => Promise<ImageProjectItem[]>;
        create: (payload: {
          name: string;
          docWidth: number;
          docHeight: number;
          docBackgroundColor: string;
        }) => Promise<{ ok: boolean; id?: string; error?: string }>;
        saveDoc: (payload: {
          id: string;
          name: string;
          docWidth: number;
          docHeight: number;
          docBackgroundColor: string;
          objects: unknown[];
        }) => Promise<{ ok: boolean; error?: string }>;
        loadDoc: (id: string) => Promise<
          | {
              ok: true;
              name: string;
              docWidth: number;
              docHeight: number;
              docBackgroundColor: string;
              objects: unknown[];
            }
          | { ok: false; error: string }
        >;
        delete: (id: string) => Promise<{ ok: boolean; error?: string }>;
        rename: (id: string, name: string) => Promise<{ ok: boolean; error?: string }>;
        saveCover: (id: string, base64Png: string) => Promise<{ ok: boolean; error?: string }>;
      };
      /** 旧「漫剧项目」素材库接口：当前仅保留兼容，Web/Electron 均可能不提供 */
      projects?: {
        list: () => Promise<Array<{ id: string; name: string; project_dir: string }>>;
      };
    };
  }
}

export {};
