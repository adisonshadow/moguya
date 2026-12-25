/**
 * 本地显卡 / 显存与插件量化适配的前端共享类型。
 * 与 server/hardware.mjs、server/pluginHardware.mjs 的返回结构保持一致（仅类型，不参与运行）。
 */

/** 单块本地显卡（由 nvidia-smi / system_profiler / Windows CIM / mock 探测归一）。 */
export interface LocalHardwareGpu {
  index: number;
  name: string;
  vendor: string;
  vramTotalBytes: number | null;
  vramFreeBytes: number | null;
  driver: string;
  source: string;
}

/** GET /api/hardware、GET /api/hardware/refresh 与 IPC app:hardware:get 的返回。 */
export interface LocalHardwareSnapshot {
  ok: boolean;
  available: boolean;
  source: string;
  gpus: LocalHardwareGpu[];
  primary: LocalHardwareGpu | null;
  vramTotalBytes: number | null;
  vramFreeBytes: number | null;
  vramGb: number | null;
  systemMemoryBytes?: number;
  /** 例如「NVIDIA GeForce RTX 5060 Laptop GPU · 8.0 GB 显存」 */
  summary: string;
  warnings: string[];
  error?: string;
  checkedAt?: number;
  cached?: boolean;
}

/** manifest.hardware：插件固定使用的量化/精度版本与显存需求（单位 GB，估算值）。 */
export interface ImagePluginHardwareSpec {
  quantization: string;
  label: string;
  minVramGb: number | null;
  recommendedVramGb: number | null;
  notes?: string;
}

export type ImagePluginHardwareFitStatus = 'recommended' | 'tight' | 'insufficient' | 'unknown';

export interface ImagePluginHardwareFitGpu {
  name: string;
  vendor: string;
  vramGb: number | null;
  vramTotalBytes: number | null;
}

/** 宿主 evaluateHardwareFit 的结果：推荐 / 勉强 / 显存不足（需确认）/ 未知。 */
export interface ImagePluginHardwareFit {
  status: ImagePluginHardwareFitStatus;
  matched: boolean;
  requiredAck: boolean;
  message: string;
  quantization: string | null;
  quantizationLabel: string | null;
  minVramGb: number | null;
  recommendedVramGb: number | null;
  notes?: string;
  gpu: ImagePluginHardwareFitGpu | null;
}
