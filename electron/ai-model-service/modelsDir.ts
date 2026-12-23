/**
 * ONNX 模型目录解析（供各抠图适配器共用）
 *
 * 打包后 __dirname 位于 app.asar 内，而 onnxruntime-node 是原生模块，
 * 通过 C++ 文件接口读取模型，无法识别 Electron 的 asar 虚拟路径。
 * 因此打包后需要把路径映射到 app.asar.unpacked（配合 package.json 的 asarUnpack）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function toUnpacked(p: string): string {
  const asarSeg = `${path.sep}app.asar${path.sep}`;
  return p.includes(asarSeg) ? p.replace(asarSeg, `${path.sep}app.asar.unpacked${path.sep}`) : p;
}

/** dist-electron/ai-server 或 dist-electron/main 下的两级回退路径 */
export const MODELS_DIR = toUnpacked(path.join(here, '../../electron/models'));
export const MODELS_DIR_ALT = toUnpacked(path.join(here, '../models'));
