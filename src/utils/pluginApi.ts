/**
 * 图像插件的渲染进程访问层。
 * Electron 下走 preload IPC；本地 Web 模式下 `window.yiman` 由 web bridge 注入、走 HTTP API。
 */
import type {
  ImagePluginInfo,
  ImagePluginInstallJob,
  ImagePluginInstallStartOptions,
  ImagePluginInstallStartResult,
  ImagePluginInstallStatus,
  ImagePluginRunRequest,
  ImagePluginRunResult,
  ImageProviderTestResult,
  ImageProviderTestTarget,
} from '@/types/plugins';
import type { LocalHardwareSnapshot } from '@/types/hardware';

function pluginsApi() {
  return typeof window !== 'undefined' ? window.yiman?.plugins : undefined;
}

/** 读取 plugins/ 目录中已发现的图像插件 */
export async function listImagePlugins(): Promise<ImagePluginInfo[]> {
  const api = pluginsApi();
  if (!api?.list) return [];
  try {
    const list = await api.list();
    return Array.isArray(list) ? list : [];
  } catch (e) {
    console.error('[pluginApi] list failed', e);
    return [];
  }
}

/** 执行一次图像插件 */
export async function runImagePlugin(request: ImagePluginRunRequest): Promise<ImagePluginRunResult> {
  const api = pluginsApi();
  if (!api?.run) {
    return {
      ok: false,
      error: '当前环境未提供插件运行时（请通过 `pnpm dev:web` / `pnpm start:web` 或 Electron 启动）',
    };
  }
  try {
    return await api.run(request);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 测试模型 API / ComfyUI 连接 */
export async function testImageProvider(
  target: ImageProviderTestTarget,
): Promise<ImageProviderTestResult> {
  const api = pluginsApi();
  if (!api?.testProvider) {
    return { ok: false, message: '当前环境未提供连接测试能力' };
  }
  try {
    return await api.testProvider(target);
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

function installUnavailable(error: string): ImagePluginInstallStatus {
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
    error,
  };
}

/** 检查本地 ComfyUI 插件所需模型与工作流是否完整（基于已保存的本地安装目录） */
export async function checkImagePluginInstall(pluginId: string): Promise<ImagePluginInstallStatus> {
  const api = pluginsApi();
  if (!api?.installCheck) {
    return installUnavailable('当前环境未提供插件安装检查能力');
  }
  try {
    return await api.installCheck(pluginId);
  } catch (e) {
    return installUnavailable(e instanceof Error ? e.message : String(e));
  }
}

/** 读取本机显卡 / 显存快照（不可用或失败时返回 null，UI 静默降级）。 */
export async function getLocalHardware(): Promise<LocalHardwareSnapshot | null> {
  const hardware = typeof window !== 'undefined' ? window.yiman?.hardware : undefined;
  if (!hardware?.get) return null;
  try {
    const snapshot = await hardware.get();
    return snapshot && typeof snapshot === 'object' ? snapshot : null;
  } catch (e) {
    console.warn('[pluginApi] 读取本地显卡信息失败', e);
    return null;
  }
}

/** 强制重新探测本机显卡 / 显存；失败时返回 null。 */
export async function refreshLocalHardware(): Promise<LocalHardwareSnapshot | null> {
  const hardware = typeof window !== 'undefined' ? window.yiman?.hardware : undefined;
  if (!hardware?.refresh) return getLocalHardware();
  try {
    const snapshot = await hardware.refresh();
    return snapshot && typeof snapshot === 'object' ? snapshot : null;
  } catch (e) {
    console.warn('[pluginApi] 刷新本地显卡信息失败', e);
    return null;
  }
}

/**
 * 用户确认后开始下载安装。
 * 显存不足（fit.requiredAck）时只有用户明确勾选确认才传 acknowledgeHardwareWarning: true；
 * 其余情况不传 true，由服务端闸门决定是否拦截。
 */
export async function startImagePluginInstall(
  pluginId: string,
  options?: ImagePluginInstallStartOptions,
): Promise<ImagePluginInstallStartResult> {
  const api = pluginsApi();
  if (!api?.installStart) {
    return { ok: false, error: '当前环境未提供插件安装能力' };
  }
  try {
    return await api.installStart(pluginId, {
      acknowledgeHardwareWarning: options?.acknowledgeHardwareWarning === true,
    });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 读取当前安装任务（无则 null） */
export async function getImagePluginInstallStatus(
  pluginId: string,
): Promise<ImagePluginInstallJob | null> {
  const api = pluginsApi();
  if (!api?.installStatus) return null;
  try {
    const res = await api.installStatus(pluginId);
    return res?.job ?? null;
  } catch {
    return null;
  }
}
