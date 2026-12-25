/**
 * 显卡适配的前端工具：
 *   - 列表 / 详情 / 安装确认里复用的状态文案（适配 8GB / 显存不足 · 需 ≥24GB / 未知）
 *   - 当服务端未附带 hardwareFit 时的本地兜底计算（与 server/pluginHardware.mjs 同口径，仅用于展示与勾选确认；
 *     真正的安装闸门始终在服务端，前端计算不会绕过它）。
 */
import type {
  ImagePluginHardwareFit,
  ImagePluginHardwareFitStatus,
  ImagePluginHardwareSpec,
  LocalHardwareSnapshot,
} from '@/types/hardware';

export const HARDWARE_FIT_STATUS_LABELS: Record<ImagePluginHardwareFitStatus, string> = {
  recommended: '显存匹配',
  tight: '勉强可用',
  insufficient: '显存不足',
  unknown: '显存未知',
};

const GIB = 1024 ** 3;

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asPositiveNumber(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 数字显示：8.0 → 8，12.5 → 12.5。用于 `适配 8GB` / `当前 8 GB` 等文案。 */
export function formatVramNumber(vramGb: number | null | undefined): string {
  if (vramGb === null || vramGb === undefined) return '';
  const n = Number(vramGb);
  if (!Number.isFinite(n) || n <= 0) return '';
  return n >= 10 ? `${Math.round(n * 10) / 10}` : `${Math.round(n * 10) / 10}`;
}

/** 服务端未下发 hardwareFit 时，用 plugin.hardware + 最后一次硬件快照在本地兜底计算。 */
export function evaluateHardwareFitClient(
  spec: ImagePluginHardwareSpec | null | undefined,
  snapshot: LocalHardwareSnapshot | null | undefined,
): ImagePluginHardwareFit | null {
  if (!spec || !snapshot || typeof snapshot !== 'object') return null;
  const minVramGb = asPositiveNumber(spec.minVramGb);
  const recommendedVramGb = asPositiveNumber(spec.recommendedVramGb);
  const quantization = asText(spec.quantization) || 'unknown';
  const quantLabel = asText(spec.label) || quantization;
  const primary = snapshot.primary && typeof snapshot.primary === 'object' ? snapshot.primary : null;
  let gpuVramGb: number | null = null;
  if (primary) {
    const rawVram = Number(snapshot.vramGb ?? (Number(primary.vramTotalBytes) / GIB));
    if (Number.isFinite(rawVram) && rawVram > 0) gpuVramGb = Math.round(rawVram * 10) / 10;
  }
  const gpu = primary
    ? {
        name: asText(primary.name) || '未知显卡',
        vendor: asText(primary.vendor) || 'unknown',
        vramGb: gpuVramGb,
        vramTotalBytes: gpuVramGb === null ? null : Math.round(gpuVramGb * GIB),
      }
    : null;
  const base = {
    quantization,
    quantizationLabel: quantLabel,
    minVramGb,
    recommendedVramGb,
    ...(asText(spec.notes) ? { notes: asText(spec.notes) } : {}),
    gpu,
  };
  if (!gpu) {
    return {
      ...base,
      status: 'unknown',
      matched: false,
      requiredAck: false,
      message: `未检测到可用的本地显卡显存，无法确认 ${quantLabel} 版本是否适配${
        minVramGb ? `（建议 ≥ ${minVramGb} GB 显存）` : ''
      }；仍可下载安装，但运行前请确认显卡与驱动。`,
    };
  }
  if (gpuVramGb === null) {
    return {
      ...base,
      status: 'unknown',
      matched: false,
      requiredAck: false,
      message: `已识别显卡 ${gpu.name}，但无法读取显存大小，无法确认 ${quantLabel} 版本是否适配${
        minVramGb ? `（建议 ≥ ${minVramGb} GB 显存）` : ''
      }。`,
    };
  }
  const vramText = `${formatVramNumber(gpuVramGb)} GB`;
  const min = minVramGb;
  const rec = recommendedVramGb;
  if (min !== null && gpuVramGb + 0.05 < min) {
    return {
      ...base,
      status: 'insufficient',
      matched: false,
      requiredAck: true,
      message: `本机显卡 ${gpu.name}（${vramText} 显存）低于 ${quantLabel} 版本的最低要求 ${min} GB 显存${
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
      message: `本机显卡 ${gpu.name}（${vramText} 显存）满足 ${quantLabel} 版本的最低要求 ${
        min ?? '?'
      } GB，但低于推荐 ${rec} GB；可运行，但可能需要 offload、降分辨率或会更慢。`,
    };
  }
  return {
    ...base,
    status: 'recommended',
    matched: true,
    requiredAck: false,
    message: `本机显卡 ${gpu.name}（${vramText} 显存）与 ${quantLabel} 版本匹配${
      rec ? `（推荐 ≥ ${rec} GB）` : ''
    }。`,
  };
}

export interface HardwareFitBadge {
  label: string;
  color: 'success' | 'warning' | 'error' | 'default';
  status: ImagePluginHardwareFitStatus;
}

/** 插件列表 / 详情共用的显存适配徽标文案。 */
export function describeHardwareFitBadge(
  fit: ImagePluginHardwareFit | null | undefined,
): HardwareFitBadge | null {
  if (!fit || !fit.status) return null;
  const vram = typeof fit.gpu?.vramGb === 'number' ? formatVramNumber(fit.gpu.vramGb) : '';
  switch (fit.status) {
    case 'recommended':
      return {
        label: vram ? `适配 ${vram}GB` : '显存适配',
        color: 'success',
        status: fit.status,
      };
    case 'tight':
      return {
        label: vram ? `勉强适配 · ${vram}GB` : '勉强适配',
        color: 'warning',
        status: fit.status,
      };
    case 'insufficient':
      return {
        label: `显存不足 · 需 ≥${fit.minVramGb ?? '?'}GB`,
        color: 'error',
        status: fit.status,
      };
    default:
      return { label: '未知', color: 'default', status: fit.status };
  }
}

/** 显存不足确认框的勾选文案：当前 8 GB，需要 ≥24 GB。 */
export function describeHardwareAckLabel(fit: ImagePluginHardwareFit | null | undefined): string {
  if (!fit) return '我已了解本机显存不足，仍要下载安装';
  const vram = typeof fit.gpu?.vramGb === 'number' ? formatVramNumber(fit.gpu.vramGb) : '?';
  const min = fit.minVramGb ?? '?';
  return `我已了解本机显存不足（当前 ${vram} GB，需要 ≥${min} GB），仍要下载安装`;
}
