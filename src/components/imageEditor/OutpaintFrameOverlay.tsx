/**
 * 扩图画布上的橙色扩图框：与「组件选择 / resize」类似的 8 向手柄 + 框内拖动，
 * 无旋转；可在画布外自由拖拽/缩放（不受文档边界限制）。框内为空则显示为灰色待扩图区域，
 * 框本身只负责定义目标范围，原图保持在画布原位置不动。
 */
import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { docRectToScreenPx } from './ImageCropOverlay';
import {
  clampOutpaintRect,
  type OutpaintRect,
} from './outpaintCanvas';

type HandleKind = 'move' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

const ORANGE = '#ff8a2b';
const ORANGE_SOFT = 'rgba(255, 138, 43, 0.10)';

interface OutpaintFrameOverlayProps {
  rect: OutpaintRect;
  cx: number;
  cy: number;
  zoom: number;
  /** 手形平移模式 / 鼠标中键临时平移中：扩图框不接收指针，让画布拖拽平移优先 */
  panActive?: boolean;
  onChange: (rect: OutpaintRect) => void;
  onCancel: () => void;
}

export const OutpaintFrameOverlay: React.FC<OutpaintFrameOverlayProps> = ({
  rect,
  cx,
  cy,
  zoom,
  panActive = false,
  onChange,
  onCancel,
}) => {
  const dragRef = useRef<{
    kind: HandleKind;
    startClient: { x: number; y: number };
    startRect: OutpaintRect;
  } | null>(null);
  const rectRef = useRef(rect);
  rectRef.current = rect;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const screen = useMemo(() => docRectToScreenPx(rect, cx, cy, zoom), [rect, cx, cy, zoom]);

  const onPointerDown = useCallback(
    (kind: HandleKind) => (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      dragRef.current = {
        kind,
        startClient: { x: e.clientX, y: e.clientY },
        startRect: { ...rectRef.current },
      };
    },
    [],
  );

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const dxDoc = (e.clientX - d.startClient.x) / Math.max(zoom, 0.01);
      const dyDoc = (e.clientY - d.startClient.y) / Math.max(zoom, 0.01);
      const r0 = d.startRect;
      let x = r0.x;
      let y = r0.y;
      let w = r0.w;
      let h = r0.h;
      const k = d.kind;
      if (k === 'move') {
        x = r0.x + dxDoc;
        y = r0.y + dyDoc;
      } else {
        if (k.includes('e')) w = r0.w + dxDoc;
        if (k.includes('w')) {
          w = r0.w - dxDoc;
          x = r0.x + dxDoc;
        }
        if (k.includes('s')) h = r0.h + dyDoc;
        if (k.includes('n')) {
          h = r0.h - dyDoc;
          y = r0.y + dyDoc;
        }
      }
      const next = clampOutpaintRect({ x, y, w, h });
      const changed =
        Math.abs(next.x - x) > 1e-4 ||
        Math.abs(next.y - y) > 1e-4 ||
        Math.abs(next.w - w) > 1e-4 ||
        Math.abs(next.h - h) > 1e-4;
      if (changed) {
        // 触到最小/最大尺寸后重新以当前指针位置为基准，避免继续拖动时“粘住”
        d.startClient = { x: e.clientX, y: e.clientY };
        d.startRect = { ...next };
      }
      onChangeRef.current(next);
    };
    const onUp = () => {
      dragRef.current = null;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [zoom]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  const { left: L, top: T, width: W, height: H } = screen;
  const handleSize = 11;
  const handleOffset = -handleSize / 2;
  const handleBase: React.CSSProperties = {
    position: 'absolute',
    width: handleSize,
    height: handleSize,
    background: '#fff',
    border: `2px solid ${ORANGE}`,
    borderRadius: 2,
    boxSizing: 'border-box',
    pointerEvents: 'auto',
    zIndex: 4,
    boxShadow: '0 1px 3px rgba(0,0,0,0.35)',
  };

  return (
    <div
      data-testid="outpaint-frame-overlay"
      data-pan-active={panActive ? 'true' : 'false'}
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        zIndex: 20,
        pointerEvents: 'none',
      }}
    >
      <div
        data-testid="outpaint-frame"
        title="扩图范围：拖拽移动，拖手柄缩放（可拖到画布外）"
        onPointerDown={onPointerDown('move')}
        style={{
          position: 'absolute',
          left: L,
          top: T,
          width: W,
          height: H,
          border: `2px solid ${ORANGE}`,
          boxShadow: '0 0 0 1px rgba(0,0,0,0.25)',
          borderRadius: 2,
          boxSizing: 'border-box',
          pointerEvents: 'auto',
          ...(panActive ? { pointerEvents: 'none' as const } : null),
          cursor: 'move',
          zIndex: 2,
          background: ORANGE_SOFT,
        }}
      >
        <div
          data-testid="outpaint-frame-label"
          style={{
            position: 'absolute',
            left: -2,
            top: -24,
            padding: '1px 6px',
            fontSize: 11,
            lineHeight: '18px',
            whiteSpace: 'nowrap',
            color: '#1b0d00',
            background: ORANGE,
            borderRadius: 3,
            pointerEvents: 'none',
            fontWeight: 600,
          }}
        >
          扩图范围 {rect.w} × {rect.h}
        </div>
      </div>

      {(['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const).map((hk) => {
        let style: React.CSSProperties = {
          ...handleBase,
          cursor: `${hk}-resize`,
          ...(panActive ? { pointerEvents: 'none' as const } : null),
        };
        if (hk.includes('n')) style = { ...style, top: T + handleOffset };
        if (hk.includes('s')) style = { ...style, top: T + H + handleOffset };
        if (!hk.includes('n') && !hk.includes('s')) style = { ...style, top: T + H / 2 + handleOffset };
        if (hk.includes('w')) style = { ...style, left: L + handleOffset };
        if (hk.includes('e')) style = { ...style, left: L + W + handleOffset };
        if (!hk.includes('w') && !hk.includes('e')) style = { ...style, left: L + W / 2 + handleOffset };
        return (
          <div
            key={hk}
            data-testid={`outpaint-handle-${hk}`}
            style={style}
            onPointerDown={onPointerDown(hk)}
          />
        );
      })}
    </div>
  );
};

export default OutpaintFrameOverlay;
