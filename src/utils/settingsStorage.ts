/**
 * AI 设置存储：Electron 经 preload IPC，本地 Web 模式经 web bridge 调用 /api/settings。
 * 渲染进程统一通过 window.yiman.settings 访问。
 */
import type { AISettings } from '@/types/settings';

/** 当前运行环境是否提供设置存储（Electron 或 Web bridge） */
export function hasElectronSettings(): boolean {
  return !!(
    typeof window !== 'undefined' &&
    window.yiman?.settings?.get &&
    window.yiman?.settings?.save
  );
}

/** 获取 AI 设置 */
export async function getAISettings(): Promise<AISettings | null> {
  if (!hasElectronSettings()) return null;
  try {
    const data = await window.yiman!.settings!.get();
    return (data as AISettings) ?? null;
  } catch (e) {
    console.error('[settingsStorage] 读取设置失败', e);
    return null;
  }
}

/** 保存 AI 设置 */
export async function saveAISettings(
  data: AISettings,
): Promise<{ ok: boolean; error?: string }> {
  if (!hasElectronSettings()) return { ok: false, error: '设置存储不可用（请通过 Electron 或本地 Web 服务启动）' };
  try {
    return await window.yiman!.settings!.save(data);
  } catch (e) {
    console.error('[settingsStorage] 保存设置失败', e);
    return { ok: false, error: String(e) };
  }
}
