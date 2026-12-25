/**
 * 检查一个路径是否像本地 ComfyUI 安装目录（用于设置页安装目录输入时的即时校验）。
 *
 * 判定标准：目录存在，且包含 `models/`，并至少包含一个 ComfyUI 程序标志：
 * `main.py` / `nodes.py` / `comfy/`。不要求 `models/` 下已有模型（插件安装前可能为空）。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export async function checkComfyuiInstallDir(input) {
  const raw = String(input ?? '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
  const empty = {
    ok: true,
    installDir: '',
    exists: false,
    isDirectory: false,
    isComfyUi: false,
    markers: {},
    reason: '',
  };
  if (!raw) return { ...empty, reason: '未填写安装目录' };
  if (!path.isAbsolute(raw)) {
    return {
      ...empty,
      installDir: raw,
      reason: '需填写绝对路径（例如 C:\\ComfyUI 或 /opt/ComfyUI）',
    };
  }
  const dir = path.resolve(raw);
  try {
    const st = await fs.stat(dir);
    if (!st.isDirectory()) {
      return {
        ...empty,
        installDir: dir,
        exists: true,
        reason: '该路径不是文件夹，请填写 ComfyUI 安装目录',
      };
    }
    const entries = new Set(await fs.readdir(dir));
    const markers = {
      mainPy: entries.has('main.py'),
      nodesPy: entries.has('nodes.py'),
      comfyDir: entries.has('comfy'),
      modelsDir: entries.has('models'),
      customNodesDir: entries.has('custom_nodes'),
      userDir: entries.has('user'),
    };
    const isComfyUi =
      markers.modelsDir && (markers.mainPy || markers.nodesPy || markers.comfyDir);
    return {
      ok: true,
      installDir: dir,
      exists: true,
      isDirectory: true,
      isComfyUi,
      markers,
      reason: isComfyUi
        ? ''
        : '未在该目录中发现 ComfyUI 标志（需要 models/ 以及 main.py / nodes.py / comfy/ 之一）',
    };
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return { ...empty, installDir: dir, reason: '目录不存在（安装时不会自动创建 ComfyUI 本体）' };
    }
    return {
      ...empty,
      installDir: dir,
      reason: `无法读取该目录：${e instanceof Error ? e.message : String(e)}`,
    };
  }
}
