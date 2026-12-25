/**
 * 画布缩小：把画布与全部图层按同一比例缩小（保持相对排版）。
 *
 * 注意：这里修改的是文档坐标与图层自身属性（而不是 Konva 节点的临时 scale），
 * 这样保存/导出/撤销都能得到一致的缩小结果。非等比模式下宽高分别缩放，
 * 字号与线宽等标量取较小轴比例，避免文字被压扁或溢出。
 */
import type { EditorObject } from './editorTypes';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function scaled(v: number, factor: number): number {
  return Math.max(0, round2(v * factor));
}

function scaledFont(v: number, factor: number): number {
  return Math.max(0.1, round2(v * factor));
}

export function scaleEditorObjectForCanvasShrink<T extends EditorObject>(
  obj: T,
  sx: number,
  sy: number,
): T {
  if (
    !Number.isFinite(sx) ||
    !Number.isFinite(sy) ||
    sx <= 0 ||
    sy <= 0
  ) {
    return obj;
  }
  const uniform = Math.min(sx, sy);
  const base = {
    ...obj,
    x: round2(obj.x * sx),
    y: round2(obj.y * sy),
    width: Math.max(0.1, round2(obj.width * sx)),
    height: Math.max(0.1, round2(obj.height * sy)),
  };

  switch (obj.type) {
    case 'image':
      return {
        ...base,
        blurRadius: scaled(obj.blurRadius, uniform),
      } as T;

    case 'text':
      return {
        ...base,
        fontSize: scaledFont(obj.fontSize, uniform),
        blurRadius: scaled(obj.blurRadius, uniform),
        outlineWidthPt: scaled(obj.outlineWidthPt, uniform),
        textShadowBlurPt: scaled(obj.textShadowBlurPt, uniform),
        ...(typeof obj.textShadowSpreadPt === 'number'
          ? { textShadowSpreadPt: scaled(obj.textShadowSpreadPt, uniform) }
          : {}),
        ...(typeof obj.textShadowOffsetPt === 'number'
          ? { textShadowOffsetPt: scaled(obj.textShadowOffsetPt, uniform) }
          : {}),
        ...(typeof obj.textShadowOffsetX === 'number'
          ? { textShadowOffsetX: scaled(obj.textShadowOffsetX, sx) }
          : {}),
        ...(typeof obj.textShadowOffsetY === 'number'
          ? { textShadowOffsetY: scaled(obj.textShadowOffsetY, sy) }
          : {}),
      } as T;

    case 'shape':
      return {
        ...base,
        cornerRadius: scaled(obj.cornerRadius, uniform),
        shadowBlur: scaled(obj.shadowBlur, uniform),
        shadowSpread: scaled(obj.shadowSpread, uniform),
        shadowOffsetX: scaled(obj.shadowOffsetX, sx),
        shadowOffsetY: scaled(obj.shadowOffsetY, sy),
        frostedBlur: scaled(obj.frostedBlur, uniform),
        shapeTextFontSize: scaledFont(obj.shapeTextFontSize, uniform),
        shapeTextBlur: scaled(obj.shapeTextBlur, uniform),
        shapeTextOutlineWidthPt: scaled(obj.shapeTextOutlineWidthPt, uniform),
        shapeTextShadowBlurPt: scaled(obj.shapeTextShadowBlurPt, uniform),
        ...(typeof obj.shapeTextShadowSpreadPt === 'number'
          ? { shapeTextShadowSpreadPt: scaled(obj.shapeTextShadowSpreadPt, uniform) }
          : {}),
        ...(typeof obj.shapeTextShadowOffsetPt === 'number'
          ? { shapeTextShadowOffsetPt: scaled(obj.shapeTextShadowOffsetPt, uniform) }
          : {}),
        ...(typeof obj.shapeTextShadowOffsetX === 'number'
          ? { shapeTextShadowOffsetX: scaled(obj.shapeTextShadowOffsetX, sx) }
          : {}),
        ...(typeof obj.shapeTextShadowOffsetY === 'number'
          ? { shapeTextShadowOffsetY: scaled(obj.shapeTextShadowOffsetY, sy) }
          : {}),
      } as T;

    case 'path':
      return {
        ...base,
        strokeWidth: scaled(obj.strokeWidth, uniform),
        blurRadius: scaled(obj.blurRadius, uniform),
        ...(obj.pathSubpathStyles
          ? {
              pathSubpathStyles: obj.pathSubpathStyles.map((style) => ({
                ...style,
                ...(typeof style.strokeWidth === 'number'
                  ? { strokeWidth: scaled(style.strokeWidth, uniform) }
                  : {}),
              })),
            }
          : {}),
      } as T;

    default:
      return base as T;
  }
}

export function scaleEditorObjectsForCanvasShrink(
  objects: EditorObject[],
  sx: number,
  sy: number,
): EditorObject[] {
  return objects.map((o) => scaleEditorObjectForCanvasShrink(o, sx, sy));
}
