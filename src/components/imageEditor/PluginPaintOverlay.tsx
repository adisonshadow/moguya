/**
 * 图像插件 adjust 模式：在图片图层对应位置叠加可涂抹的遮罩。
 *
 * - 画布上以半透明蓝色显示笔触（沿用旧 Lama 擦除的视觉）；
 * - 内部维护一张与源图同尺寸的白色笔触 alpha mask 画布（不插入 DOM）；
 * - `exportMaskPngDataUrl()` 把透明笔触合成到纯黑背景，返回 **不透明「黑底白笔触」PNG**
 *   （白色 = 需要修复的区域，供插件运行时 / ComfyUI / 大模型使用）；
 * - 有结果预览（`resultPreviewUrl`）或运行中（`paintingLocked`）时禁止继续涂抹；
 * - 结果覆盖预览按 `objectFit: fill` 覆盖同一图像区域，取消结果后恢复遮罩显示。
 *
 * 几何沿用旧 `LamaErasePaintOverlay`（`getFullImageDisplayFrameInDoc` + cx/cy/zoom）；
 * 仅支持 rotation 为 0 的图片图层（root 会在进入 adjust 模式前要求旋转复位为 0）。
 */
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import type { EditorImageObject } from './editorTypes';
import { getFullImageDisplayFrameInDoc } from './imageCropHelpers';
import { docPointToSourcePixel } from './pluginPaintDocGeometry';

function clientToDoc(
  clientX: number,
  clientY: number,
  wrapRect: DOMRect,
  cx: number,
  cy: number,
  zoom: number
): { x: number; y: number } {
  const rx = clientX - wrapRect.left;
  const ry = clientY - wrapRect.top;
  return { x: (rx - cx) / zoom, y: (ry - cy) / zoom };
}

export interface PluginPaintOverlayHandle {
  /** 无笔触返回 null；有笔触返回不透明「黑底白笔触」PNG data URL（白色 = 需要修复） */
  exportMaskPngDataUrl: () => string | null;
  hasMask: () => boolean;
  clearMask: () => void;
}

export interface PluginPaintOverlayProps {
  imageLayer: EditorImageObject;
  cx: number;
  cy: number;
  zoom: number;
  /** 与 imageLayer.src 位图一致的源图像素宽高（mask 画布尺寸） */
  imagePixelW: number;
  imagePixelH: number;
  /** 源图像素半径（与旧擦除实现一致） */
  brushRadiusPx: number;
  /** 是否允许涂抹遮罩；false 时只显示结果预览（如提示词修图） */
  maskEnabled?: boolean;
  /** 运行中 / 有结果时禁止继续涂抹 */
  paintingLocked?: boolean;
  /** 结果覆盖预览（objectFit: fill，覆盖同一图像区域） */
  resultPreviewUrl?: string | null;
  /** 一笔涂抹结束 / 清空遮罩后回调（用于刷新「开始去水印」是否可点） */
  onMaskDirty?: () => void;
}

/** 预览层固定透明度（叠涂只写在 mask 上，再整体染色，避免 source-over 累加成实色） */
const MASK_PREVIEW = 'rgba(64, 169, 255, 0.6)';
/** 只有 alpha 大于该值的像素才算笔触（与旧 hasMask 判定一致） */
const MASK_ALPHA_THRESHOLD = 8;

export const PluginPaintOverlay = forwardRef<PluginPaintOverlayHandle, PluginPaintOverlayProps>(
  function PluginPaintOverlay(
    {
      imageLayer,
      cx,
      cy,
      zoom,
      imagePixelW,
      imagePixelH,
      brushRadiusPx,
      maskEnabled = true,
      paintingLocked,
      resultPreviewUrl,
      onMaskDirty,
    },
    ref
  ) {
    const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const drawingRef = useRef(false);
    const lastPixelRef = useRef<{ px: number; py: number } | null>(null);
    /** 橡皮擦圆形光标：叠加层内局部坐标（与 adjust 面板 brushRadiusPx 同步） */
    const [brushCursorLocal, setBrushCursorLocal] = useState<{ x: number; y: number } | null>(null);

    /** 有结果覆盖预览或运行中时，禁止继续涂抹（仅在这块区域内拦截 pointer） */
    const locked = !maskEnabled || !!paintingLocked || !!resultPreviewUrl;

    const F = getFullImageDisplayFrameInDoc({
      x: imageLayer.x,
      y: imageLayer.y,
      width: imageLayer.width,
      height: imageLayer.height,
      naturalW: imageLayer.naturalW,
      naturalH: imageLayer.naturalH,
      sourceCrop: imageLayer.sourceCrop,
    });

    const left = cx + F.x * zoom;
    const top = cy + F.y * zoom;
    const sw = Math.max(1, F.w * zoom);
    const sh = Math.max(1, F.h * zoom);

    /** 源图像素半径 → 当前缩放下列宽上的 CSS 直径（与 mask 笔触视觉一致） */
    const brushDiameterCss = (() => {
      const rw =
        imagePixelW > 0 ? (sw / imagePixelW) * Math.max(1, brushRadiusPx) * 2 : Math.max(6, brushRadiusPx * 2);
      const rh = imagePixelH > 0 ? (sh / imagePixelH) * Math.max(1, brushRadiusPx) * 2 : rw;
      const d = (rw + rh) / 2;
      return Math.max(4, Math.min(d, 2000));
    })();

    /** 由 mask 生成单一透明度的蓝色预览（重叠笔触不会变实） */
    const refreshDisplayFromMask = useCallback(() => {
      const maskEl = maskCanvasRef.current;
      const displayEl = displayCanvasRef.current;
      if (!maskEl || !displayEl) return;
      const w = maskEl.width;
      const h = maskEl.height;
      if (w < 1 || h < 1) return;
      const dctx = displayEl.getContext('2d');
      if (!dctx) return;
      dctx.clearRect(0, 0, w, h);
      dctx.globalAlpha = 1;
      dctx.globalCompositeOperation = 'source-over';
      dctx.drawImage(maskEl, 0, 0);
      dctx.globalCompositeOperation = 'source-in';
      dctx.fillStyle = MASK_PREVIEW;
      dctx.fillRect(0, 0, w, h);
      dctx.globalCompositeOperation = 'source-over';
    }, []);

    const syncCanvasSize = useCallback(() => {
      const m = maskCanvasRef.current;
      const d = displayCanvasRef.current;
      const w = Math.max(1, Math.round(imagePixelW));
      const h = Math.max(1, Math.round(imagePixelH));
      if (m && (m.width !== w || m.height !== h)) {
        // 画布尺寸变化会清空旧内容；新的源图尺寸下旧遮罩已无效
        m.width = w;
        m.height = h;
      }
      if (d && (d.width !== w || d.height !== h)) {
        d.width = w;
        d.height = h;
      }
      refreshDisplayFromMask();
    }, [imagePixelW, imagePixelH, refreshDisplayFromMask]);

    useEffect(() => {
      syncCanvasSize();
    }, [syncCanvasSize]);

    /**
     * 图片身份变化（换图 / 源图尺寸变化）时清空旧遮罩，避免把上一张图的笔触
     * 误用于新图；仅缩放/平移（imageLayer 对象引用变化但 id/src 不变）不会清空。
     */
    const maskOwnerKey = `${imageLayer.id}\u0000${imageLayer.src}\u0000${imagePixelW}x${imagePixelH}`;
    const maskOwnerRef = useRef<string | null>(null);
    useEffect(() => {
      const prev = maskOwnerRef.current;
      if (prev === maskOwnerKey) return;
      maskOwnerRef.current = maskOwnerKey;
      if (prev === null) return; // 首次挂载：画布本来就是空的
      lastPixelRef.current = null;
      drawingRef.current = false;
      const m = maskCanvasRef.current;
      const d = displayCanvasRef.current;
      if (m) m.getContext('2d')?.clearRect(0, 0, m.width, m.height);
      if (d) d.getContext('2d')?.clearRect(0, 0, d.width, d.height);
      onMaskDirty?.();
    }, [maskOwnerKey, onMaskDirty]);

    /** 结果预览 / 运行中：隐藏圆形笔刷光标 */
    useEffect(() => {
      if (locked) setBrushCursorLocal(null);
    }, [locked]);

    const drawStroke = useCallback(
      (x0: number, y0: number, x1: number, y1: number, r: number) => {
        const m = maskCanvasRef.current?.getContext('2d');
        if (!m) return;
        m.save();
        m.globalCompositeOperation = 'source-over';
        m.strokeStyle = 'rgba(255,255,255,1)';
        m.lineWidth = r * 2;
        m.lineCap = 'round';
        m.lineJoin = 'round';
        m.beginPath();
        m.moveTo(x0, y0);
        m.lineTo(x1, y1);
        m.stroke();
        m.restore();
        refreshDisplayFromMask();
      },
      [refreshDisplayFromMask]
    );

    const paintAtDoc = useCallback(
      (docX: number, docY: number) => {
        if (locked) return;
        const pt = docPointToSourcePixel(imageLayer, docX, docY);
        if (!pt) return;
        syncCanvasSize();
        const { px, py } = pt;
        const prev = lastPixelRef.current;
        const r = Math.max(1, brushRadiusPx);
        if (prev) {
          drawStroke(prev.px, prev.py, px, py, r);
        } else {
          drawStroke(px, py, px, py, r);
        }
        lastPixelRef.current = { px, py };
      },
      [imageLayer, brushRadiusPx, drawStroke, syncCanvasSize, locked]
    );

    /** 扫描 mask alpha：是否存在 > 8 的笔触 */
    const hasMaskInternal = useCallback(() => {
      const c = maskCanvasRef.current;
      if (!c || c.width < 1 || c.height < 1) return false;
      const ctx = c.getContext('2d');
      if (!ctx) return false;
      try {
        const data = ctx.getImageData(0, 0, c.width, c.height).data;
        for (let i = 3; i < data.length; i += 4) {
          if (data[i]! > MASK_ALPHA_THRESHOLD) return true;
        }
      } catch {
        return false;
      }
      return false;
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        exportMaskPngDataUrl: () => {
          const c = maskCanvasRef.current;
          if (!c || c.width < 1 || c.height < 1) return null;
          if (!hasMaskInternal()) return null;
          try {
            // 关键：透明笔触合成到纯黑背景 → 不透明黑底白遮罩 PNG
            const out = document.createElement('canvas');
            out.width = c.width;
            out.height = c.height;
            const ctx = out.getContext('2d');
            if (!ctx) return null;
            ctx.globalCompositeOperation = 'source-over';
            ctx.fillStyle = '#000000';
            ctx.fillRect(0, 0, out.width, out.height);
            ctx.drawImage(c, 0, 0);
            return out.toDataURL('image/png');
          } catch {
            return null;
          }
        },
        hasMask: hasMaskInternal,
        clearMask: () => {
          lastPixelRef.current = null;
          drawingRef.current = false;
          const m = maskCanvasRef.current;
          const d = displayCanvasRef.current;
          if (m) m.getContext('2d')?.clearRect(0, 0, m.width, m.height);
          if (d) d.getContext('2d')?.clearRect(0, 0, d.width, d.height);
          onMaskDirty?.();
        },
      }),
      [hasMaskInternal, onMaskDirty]
    );

    /** 鼠标相对交互层左上角的局部坐标（用于画圆形笔刷光标） */
    const localFromEvent = (e: React.PointerEvent<HTMLDivElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };

    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if (locked) return;
      // 仅响应主键（左键 / 触摸 / 笔）
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const wrap = (e.currentTarget as HTMLElement).closest(
        '[data-yiman-canvas-wrap]'
      ) as HTMLElement | null;
      if (!wrap) return;
      const rect = wrap.getBoundingClientRect();
      drawingRef.current = true;
      lastPixelRef.current = null;
      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        // 某些环境（合成事件）不支持 pointer capture；不影响普通拖拽绘制
      }
      setBrushCursorLocal(localFromEvent(e));
      const d = clientToDoc(e.clientX, e.clientY, rect, cx, cy, zoom);
      paintAtDoc(d.x, d.y);
    };

    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      if (!locked) setBrushCursorLocal(localFromEvent(e));
      if (!drawingRef.current) return;
      const wrap = (e.currentTarget as HTMLElement).closest(
        '[data-yiman-canvas-wrap]'
      ) as HTMLElement | null;
      if (!wrap) return;
      const rect = wrap.getBoundingClientRect();
      const d = clientToDoc(e.clientX, e.clientY, rect, cx, cy, zoom);
      paintAtDoc(d.x, d.y);
    };

    /** 结束一笔（pointerup / pointercancel / 丢失 capture 均走这里，只通知一次） */
    const finishStroke = () => {
      if (drawingRef.current) onMaskDirty?.();
      drawingRef.current = false;
      lastPixelRef.current = null;
    };

    const onPointerLeave = () => {
      if (drawingRef.current) return;
      setBrushCursorLocal(null);
    };

    return (
      <div
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          zIndex: 19,
          pointerEvents: 'none',
        }}
      >
        <div
          data-testid="plugin-mask-overlay"
          role="presentation"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={finishStroke}
          onPointerCancel={finishStroke}
          onLostPointerCapture={finishStroke}
          onPointerLeave={onPointerLeave}
          style={{
            position: 'absolute',
            left,
            top,
            width: sw,
            height: sh,
            pointerEvents: locked ? 'none' : 'auto',
            cursor: locked ? 'default' : 'none',
            touchAction: 'none',
          }}
        >
          {brushCursorLocal && !locked ? (
            <div
              aria-hidden
              style={{
                position: 'absolute',
                left: brushCursorLocal.x,
                top: brushCursorLocal.y,
                width: brushDiameterCss,
                height: brushDiameterCss,
                marginLeft: -brushDiameterCss / 2,
                marginTop: -brushDiameterCss / 2,
                borderRadius: '50%',
                boxSizing: 'border-box',
                border: '1.5px solid rgba(255,255,255,0.92)',
                boxShadow: '0 0 0 1px rgba(0,0,0,0.45)',
                pointerEvents: 'none',
                zIndex: 3,
              }}
            />
          ) : null}
          {/* 浏览用 display；mask 不插入 DOM，仅 ref */}
          <canvas
            ref={displayCanvasRef}
            width={Math.max(1, Math.round(imagePixelW))}
            height={Math.max(1, Math.round(imagePixelH))}
            style={{
              width: '100%',
              height: '100%',
              display: 'block',
              pointerEvents: 'none',
              visibility: resultPreviewUrl ? 'hidden' : 'visible',
            }}
            aria-hidden
          />
          <canvas
            ref={maskCanvasRef}
            width={Math.max(1, Math.round(imagePixelW))}
            height={Math.max(1, Math.round(imagePixelH))}
            style={{ display: 'none' }}
            aria-hidden
          />
          {resultPreviewUrl ? (
            <img
              src={resultPreviewUrl}
              alt="去水印结果预览"
              data-testid="plugin-result-preview"
              draggable={false}
              style={{
                position: 'absolute',
                left: 0,
                top: 0,
                width: '100%',
                height: '100%',
                objectFit: 'fill',
                pointerEvents: 'none',
                userSelect: 'none',
                zIndex: 2,
              }}
            />
          ) : null}
        </div>
      </div>
    );
  }
);

export default PluginPaintOverlay;
