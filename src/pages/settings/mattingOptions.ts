/**
 * 抠图方式下拉：
 *   - 即时抠图：本地确定性颜色/边缘算法（基础编辑，不调用模型）
 *   - 大模型 API：勾选了 matting 能力 tag 的配置，经 OpenAI 兼容图像编辑接口执行
 * 已移除本地 ONNX 模型与火山引擎路径；AI 抠图只使用大模型 API。
 */
import type { AIModelConfig } from '@/types/settings';
import { resolveRequestModelId } from '@/utils/aiModelRequestId';

export function buildMergedMattingOptions(models?: AIModelConfig[]): { value: string; label: string }[] {
  const options: { value: string; label: string }[] = [
    { value: 'instant', label: '即时透明（本地基础编辑，不调用模型）' },
  ];
  const matModels = (models ?? []).filter((m) => (m.capabilityKeys ?? []).includes('matting'));
  for (const m of matModels) {
    const labelBase = m.name?.trim() || resolveRequestModelId(m) || m.id;
    options.push({
      value: m.id,
      label: `${labelBase}${m.isLocal ? '（本地）' : ''}（模型抠图）`,
    });
  }
  return options;
}
