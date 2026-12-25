/**
 * 扩图模式的画布坐标 / 合成辅助。
 *
 * 橙色扩图框（OutpaintRect）是「目标输出区域」的文档坐标，可在画布内外自由拖拽、缩放。
 * 合成时以框左上角为原点：铺 (128,128,128) 灰色，把选中的原图按其在文档中的位置画进去，
 * 框内未被原图覆盖的区域就是待扩图区域（与官方 OutpaintCanvas 节点等价）。
 */
import type { EditorImageObject } from './editorTypes';

export interface OutpaintRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const OUTPAINT_MIN_SIZE = 64;
export const OUTPAINT_MAX_SIZE = 8192;
const OUTPAINT_MAX_OFFSET = 8192;

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function clampOutpaintRect(rect: OutpaintRect): OutpaintRect {
  const w = clamp(Math.round(Number.isFinite(rect.w) ? rect.w : OUTPAINT_MIN_SIZE), OUTPAINT_MIN_SIZE, OUTPAINT_MAX_SIZE);
  const h = clamp(Math.round(Number.isFinite(rect.h) ? rect.h : OUTPAINT_MIN_SIZE), OUTPAINT_MIN_SIZE, OUTPAINT_MAX_SIZE);
  return {
    x: clamp(Math.round(Number.isFinite(rect.x) ? rect.x : 0), -OUTPAINT_MAX_OFFSET, OUTPAINT_MAX_OFFSET),
    y: clamp(Math.round(Number.isFinite(rect.y) ? rect.y : 0), -OUTPAINT_MAX_OFFSET, OUTPAINT_MAX_OFFSET),
    w,
    h,
  };
}

/** 以当前扩图框中心为基准向外扩 20%（长宽 ×1.2），原图内容不缩放、位置不变。 */
export function expandOutpaintRect20(rect: OutpaintRect): OutpaintRect {
  const w = clamp(Math.round(rect.w * 1.2), OUTPAINT_MIN_SIZE, OUTPAINT_MAX_SIZE);
  const h = clamp(Math.round(rect.h * 1.2), OUTPAINT_MIN_SIZE, OUTPAINT_MAX_SIZE);
  return clampOutpaintRect({
    x: Math.round(rect.x - (w - rect.w) / 2),
    y: Math.round(rect.y - (h - rect.h) / 2),
    w,
    h,
  });
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('读取图片失败'));
    img.src = src;
  });
}

export interface ComposedOutpaint {
  image: string;
  /** 实际用于输出的整数框（目标宽高与位置） */
  frame: OutpaintRect;
}

export async function composeOutpaintImage(
  layer: EditorImageObject,
  rawRect: OutpaintRect,
): Promise<ComposedOutpaint> {
  const frame = clampOutpaintRect(rawRect);
  const img = await loadHtmlImage(layer.src);
  const canvas = document.createElement('canvas');
  canvas.width = frame.w;
  canvas.height = frame.h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建扩图画布');
  // 官方 OutpaintCanvas 使用精确的灰 (128,128,128)，并保持清晰边缘（不要羽化）
  ctx.fillStyle = 'rgb(128,128,128)';
  ctx.fillRect(0, 0, frame.w, frame.h);
  const crop = layer.sourceCrop ?? {
    x: 0,
    y: 0,
    width: img.naturalWidth,
    height: img.naturalHeight,
  };
  try {
    ctx.drawImage(
      img,
      crop.x,
      crop.y,
      Math.max(1, crop.width),
      Math.max(1, crop.height),
      layer.x - frame.x,
      layer.y - frame.y,
      layer.width,
      layer.height,
    );
  } catch {
    throw new Error('原图尺寸异常，无法合成扩图画布');
  }
  return { image: canvas.toDataURL('image/png'), frame };
}

/** 扩图结果应用后：当前画布与框并集的边界；返回需要平移的偏移与最终尺寸。 */
export function outpaintResultBounds(frame: OutpaintRect, docWidth: number, docHeight: number) {
  const x0 = Math.min(0, frame.x);
  const y0 = Math.min(0, frame.y);
  const x1 = Math.max(docWidth, frame.x + frame.w);
  const y1 = Math.max(docHeight, frame.y + frame.h);
  return {
    shiftX: -x0,
    shiftY: -y0,
    docWidth: Math.round(x1 - x0),
    docHeight: Math.round(y1 - y0),
    resultX: frame.x - x0,
    resultY: frame.y - y0,
  };
}
