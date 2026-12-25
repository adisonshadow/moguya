/**
 * 插件「量化版本 / 显存需求」声明与本地显卡适配判定。
 *
 * manifest.hardware 契约（每个插件声明自己固定使用的量化/精度版本）：
 *   {
 *     "quantization": "int8" | "bf16" | "fp16" | "fp8" | "mixed" | "unknown",
 *     "label": "INT8（扩散模型 + 文本编码器）",     // 可选，展示用
 *     "minVramGb": 12,                              // 可运行的最低总显存（允许 offload）
 *     "recommendedVramGb": 16,                      // 推荐总显存
 *     "notes": "..."                                 // 可选
 *   }
 *
 * 判定结果：
 *   recommended  → 显存 ≥ recommendedVramGb，匹配
 *   tight        → minVramGb ≤ 显存 < recommendedVramGb，可运行但可能需要 offload / 降分辨率
 *   insufficient → 显存 < minVramGb，当前量化版本不匹配；下载安装前必须提示并确认
 *   unknown      → 未声明需求 / 未检测到可用显存；不触发强制拦截，但 UI 仍提示无法确认
 *
 * 本模块是纯函数（不读盘、不探测），方便 installer / HTTP / MCP / 前端共用一个口径。
 */
import { GIB, formatVramGb } from './hardware.mjs';

export const HARDWARE_FIT_STATUSES = Object.freeze([
  'recommended',
  'tight',
  'insufficient',
  'unknown',
]);

export const REQUIRED_HARDWARE_ACK_STATUSES = Object.freeze(['insufficient']);

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function asPositiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 归一化 manifest.hardware；非法/缺失返回 null。 */
export function normalizeHardwareSpec(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const quantization = asText(raw.quantization) || 'unknown';
  const label = asText(raw.label) || quantization;
  const minVramGb = asPositiveNumber(raw.minVramGb ?? raw.minVramBytes / GIB);
  const recommendedVramGb = asPositiveNumber(
    raw.recommendedVramGb ?? raw.recommendedVramBytes / GIB,
  );
  const notes = asText(raw.notes);
  const hasAny = Boolean(asText(raw.quantization) || label !== 'unknown' || minVramGb || recommendedVramGb);
  if (!hasAny) return null;
  return {
    quantization,
    label,
    minVramGb,
    recommendedVramGb,
    ...(notes ? { notes } : {}),
  };
}

function gpuBrief(snapshot) {
  const gpu = snapshot?.primary && typeof snapshot.primary === 'object' ? snapshot.primary : null;
  if (!gpu) return null;
  const totalBytes = Number(gpu.vramTotalBytes);
  const vramGb = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes / GIB : null;
  return {
    name: asText(gpu.name) || '未知显卡',
    vendor: asText(gpu.vendor) || 'unknown',
    vramGb: vramGb === null ? null : Math.round(vramGb * 10) / 10,
    vramTotalBytes: vramGb === null ? null : Math.round(totalBytes),
  };
}

/**
 * 评估某个插件（public manifest 或 normalize 后的 spec）与显卡快照的匹配。
 * @param {object|null} pluginOrSpec  public plugin（含 .hardware）或 hardware spec
 * @param {object|null} snapshot      hardware snapshot（getHardwareSnapshot 的返回值）
 */
export function evaluateHardwareFit(pluginOrSpec, snapshot) {
  const rawSpec =
    pluginOrSpec && typeof pluginOrSpec === 'object' && 'hardware' in pluginOrSpec
      ? pluginOrSpec.hardware
      : pluginOrSpec;
  const spec = normalizeHardwareSpec(rawSpec);
  const gpu = gpuBrief(snapshot);
  const gpuVramGb = gpu?.vramGb ?? null;
  const base = {
    quantization: spec?.quantization ?? null,
    quantizationLabel: spec?.label ?? null,
    minVramGb: spec?.minVramGb ?? null,
    recommendedVramGb: spec?.recommendedVramGb ?? null,
    ...(spec?.notes ? { notes: spec.notes } : {}),
    gpu,
  };

  if (!spec) {
    return {
      ...base,
      status: 'unknown',
      matched: false,
      requiredAck: false,
      message: '该插件未声明量化版本与显存需求，无法确认是否与当前显卡匹配。',
    };
  }
  const quant = spec.label || spec.quantization;
  if (!gpu) {
    return {
      ...base,
      status: 'unknown',
      matched: false,
      requiredAck: false,
      message: `未检测到可用的本地显卡显存，无法确认 ${quant} 版本是否适配${
        spec.minVramGb ? `（建议 ≥ ${spec.minVramGb} GB 显存）` : ''
      }；仍可下载安装，但运行前请确认显卡与驱动。`,
    };
  }
  if (gpuVramGb === null) {
    return {
      ...base,
      status: 'unknown',
      matched: false,
      requiredAck: false,
      message: `已识别显卡 ${gpu.name}，但无法读取显存大小（NVIDIA 驱动未就绪），无法确认 ${quant} 版本是否适配${
        spec.minVramGb ? `（建议 ≥ ${spec.minVramGb} GB 显存）` : ''
      }。`,
    };
  }
  const vramText = formatVramGb(gpu.vramTotalBytes);
  const min = spec.minVramGb;
  const rec = spec.recommendedVramGb;
  if (min !== null && gpuVramGb + 0.05 < min) {
    return {
      ...base,
      status: 'insufficient',
      matched: false,
      requiredAck: true,
      message: `本机显卡 ${gpu.name}（${vramText} 显存）低于 ${quant} 版本的最低要求 ${min} GB 显存${
        rec ? `（推荐 ${rec} GB）` : ''
      }；当前没有合适的量化版本可匹配，直接安装后很可能无法运行。`,
    };
  }
  if (rec !== null && gpuVramGb + 0.05 < rec) {
    return {
      ...base,
      status: 'tight',
      matched: true,
      requiredAck: false,
      message: `本机显卡 ${gpu.name}（${vramText} 显存）满足 ${quant} 版本的最低要求 ${min ?? '?'} GB，但低于推荐 ${rec} GB；可运行，但可能需要 offload、降分辨率或会更慢。`,
    };
  }
  return {
    ...base,
    status: 'recommended',
    matched: true,
    requiredAck: false,
    message: `本机显卡 ${gpu.name}（${vramText} 显存）与 ${quant} 版本匹配${
      rec ? `（推荐 ≥ ${rec} GB）` : ''
    }。`,
  };
}

export function hardwareFitRequiresAck(fit) {
  return Boolean(fit && REQUIRED_HARDWARE_ACK_STATUSES.includes(fit.status));
}

/** 给人类 / MCP 文本用的一行摘要。 */
export function describeHardwareFit(fit) {
  if (!fit) return '未评估';
  const badge =
    fit.status === 'recommended'
      ? '匹配'
      : fit.status === 'tight'
        ? '勉强可用'
        : fit.status === 'insufficient'
          ? '显存不足（不匹配）'
          : '未知';
  return `${badge}：${fit.message}`;
}

/** 兼容别名：一些调用方以 plugin 为单位。 */
export function evaluatePluginHardwareFit(plugin, snapshot) {
  return evaluateHardwareFit(plugin, snapshot);
}
