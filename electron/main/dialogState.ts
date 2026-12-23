/**
 * 系统对话框（保存/打开）的“上次使用目录”持久化。
 *
 * 背景：导出图片时 dialog.showSaveDialog 只收到一个裸文件名（没有目录），
 * macOS 的 NSSavePanel 会退回默认位置（下载目录），导致每次都从“下载”开始。
 * 这里按对话框类型记住用户最后一次确认的目录，下次打开时作为 defaultPath。
 *
 * 存储：userData/yiman/dialog-dirs.json（不进版本库）
 */
import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';

export type DialogKind = 'saveFile' | 'openFile' | 'openDirectory';

type DialogDirs = Partial<Record<DialogKind, string>>;

let cache: DialogDirs | null = null;

function stateFilePath(): string {
  const dir = path.join(app.getPath('userData'), 'yiman');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'dialog-dirs.json');
}

function load(): DialogDirs {
  if (cache) return cache;
  const next: DialogDirs = {};
  try {
    const p = stateFilePath();
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf-8')) as unknown;
      if (parsed && typeof parsed === 'object') {
        for (const kind of ['saveFile', 'openFile', 'openDirectory'] as DialogKind[]) {
          const v = (parsed as Record<string, unknown>)[kind];
          if (typeof v === 'string' && v.trim()) next[kind] = v.trim();
        }
      }
    }
  } catch {
    /* 读不到就当没有，不影响对话框 */
  }
  cache = next;
  return next;
}

function dirExists(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 取某类对话框上次使用的目录；目录已被删除/不可用时返回 undefined */
export function getLastDialogDir(kind: DialogKind): string | undefined {
  const dir = load()[kind];
  if (!dir || !dirExists(dir)) return undefined;
  return dir;
}

/** 记住目录（目录不存在则不记，避免把用户引到已删除的路径） */
export function rememberDialogDir(kind: DialogKind, dir: string | null | undefined): void {
  const raw = typeof dir === 'string' ? dir.trim() : '';
  if (!raw || !dirExists(raw)) return;
  const normalized = path.normalize(raw);
  const current = load();
  if (current[kind] === normalized) return;
  current[kind] = normalized;
  try {
    fs.writeFileSync(stateFilePath(), JSON.stringify(current, null, 2), 'utf-8');
  } catch {
    /* 写失败只影响下次默认目录，不阻塞导出 */
  }
}

/**
 * 为保存对话框算出最终的 defaultPath。
 * - 调用方给了绝对路径 → 目录存在就用它（显式目录优先，例如项目目录）
 * - 绝对路径但目录已不存在 → 回落到上次目录
 * - 只给了文件名（裸名）→ 拼到上次目录下，没有上次目录就原样交给 Electron
 */
export function resolveSaveDefaultPath(
  requested: string | null | undefined,
  lastDir: string | undefined
): string | undefined {
  const raw = typeof requested === 'string' ? requested.trim() : '';
  if (!raw) return lastDir;
  if (!path.isAbsolute(raw)) {
    return lastDir ? path.join(lastDir, path.basename(raw)) : raw;
  }
  const dir = path.dirname(raw);
  if (dirExists(dir)) return raw;
  if (!lastDir) return raw;
  return path.join(lastDir, path.basename(raw));
}
