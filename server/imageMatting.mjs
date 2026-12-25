/**
 * 旧「抠图」功能的 LLM 实现（Electron IPC 与本地 Web API 共用）。
 * 只调用大模型 API；不再使用本地 ONNX / 火山引擎等非允许来源。
 */
import {
  bufferToDataUrl,
  finalizePluginResult,
  imageToPng,
  inspectImage,
} from './imageOps.mjs';
import { editImageWithLlm } from './providers/llm.mjs';

const MATTING_PROMPT =
  'Remove the background completely and keep only the foreground subject. ' +
  'Return a PNG with a transparent background, preserving the subject edges and original details.';

/**
 * @param {{settings: any, image: string, modelId?: string}} args
 * @returns {Promise<{ok: boolean, dataUrl?: string, error?: string}>}
 */
export async function matteImageFromDataUrlWithLlm({ settings, image, modelId }) {
  try {
    if (!image || typeof image !== 'string') return { ok: false, error: '缺少输入图片' };
    const models = Array.isArray(settings?.models) ? settings.models : [];
    const id = typeof modelId === 'string' ? modelId.trim() : '';
    if (!id) {
      return { ok: false, error: '请先选择具备「抠图」能力的大模型 API（可在「插件与 API 设置」中配置）' };
    }
    const model = models.find((m) => m?.id === id);
    if (!model) return { ok: false, error: '未找到所选的大模型 API 配置' };
    const caps = Array.isArray(model.capabilityKeys) ? model.capabilityKeys : [];
    if (!caps.includes('matting')) {
      return { ok: false, error: '所选模型未启用「抠图」能力，请在「插件与 API 设置」中勾选' };
    }
    const inputPng = await imageToPng(image, '输入图片');
    const info = await inspectImage(inputPng, '输入图片');
    const edited = await editImageWithLlm({
      model,
      image: bufferToDataUrl(inputPng, 'image/png'),
      prompt: MATTING_PROMPT,
      timeoutMs: 300_000,
      background: 'transparent',
    });
    const finalized = await finalizePluginResult({
      image: edited.image,
      originalBuffer: inputPng,
      originalSize: info,
      preserveSize: true,
    });
    return { ok: true, dataUrl: finalized.image };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
