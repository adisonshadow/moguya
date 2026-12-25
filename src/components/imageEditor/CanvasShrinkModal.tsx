/**
 * 画布缩小设置弹窗：
 * - 比例 20%–90%，滑块步进 5%；
 * - 或直接输入目标宽度/高度；
 * - 默认锁定等比，滑块与宽高输入双向联动；
 * - 应用后由父组件按新尺寸缩放全部图层，可撤销。
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Button, Checkbox, InputNumber, Modal, Slider } from 'antd';

export interface CanvasShrinkModalProps {
  open: boolean;
  docWidth: number;
  docHeight: number;
  onCancel: () => void;
  onApply: (width: number, height: number) => void;
}

const MIN_PERCENT = 20;
const MAX_PERCENT = 90;
const PERCENT_STEP = 5;

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function clampRawPercent(n: number): number {
  return clamp(Math.round(n), MIN_PERCENT, MAX_PERCENT);
}

function quantizePercent(n: number): number {
  return clamp(Math.round(n / PERCENT_STEP) * PERCENT_STEP, MIN_PERCENT, MAX_PERCENT);
}

export const CanvasShrinkModal: React.FC<CanvasShrinkModalProps> = ({
  open,
  docWidth,
  docHeight,
  onCancel,
  onApply,
}) => {
  const sourceW = Math.max(1, Math.round(docWidth));
  const sourceH = Math.max(1, Math.round(docHeight));
  const ratioW = sourceW / sourceH;

  const bounds = useMemo(() => {
    const minW = Math.max(1, Math.round(sourceW * (MIN_PERCENT / 100)));
    const maxW = Math.max(minW, Math.round(sourceW * (MAX_PERCENT / 100)));
    const minH = Math.max(1, Math.round(sourceH * (MIN_PERCENT / 100)));
    const maxH = Math.max(minH, Math.round(sourceH * (MAX_PERCENT / 100)));
    return { minW, maxW, minH, maxH };
  }, [sourceW, sourceH]);

  const [percent, setPercent] = useState(50);
  const [width, setWidth] = useState(() => Math.max(1, Math.round(docWidth / 2)));
  const [height, setHeight] = useState(() => Math.max(1, Math.round(docHeight / 2)));
  const [aspectLocked, setAspectLocked] = useState(true);

  // 每次打开都从当前画布重新开始（默认 50%，默认等比）。
  useEffect(() => {
    if (!open) return;
    const { minW, maxW, minH, maxH } = bounds;
    const w = clamp(Math.round(sourceW * 0.5), minW, maxW);
    const h = clamp(Math.round(sourceH * 0.5), minH, maxH);
    setAspectLocked(true);
    setWidth(w);
    setHeight(h);
    setPercent(clampRawPercent(Math.round((w / sourceW) * 100)));
    // bounds/sourceW/sourceH 均由 docWidth/docHeight 派生
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, docWidth, docHeight]);

  /** 滑块 / 比例输入：按比例同时设置宽高（即使解锁等比也会恢复为等比）。 */
  const applyPercent = (raw: number | null | undefined) => {
    if (raw == null || !Number.isFinite(Number(raw))) return;
    const p = quantizePercent(Number(raw));
    const { minW, maxW, minH, maxH } = bounds;
    const w = clamp(Math.round((sourceW * p) / 100), minW, maxW);
    const h = clamp(Math.round((sourceH * p) / 100), minH, maxH);
    setPercent(p);
    setWidth(w);
    setHeight(h);
  };

  /** 宽度输入：等比时联动高度；解锁时只改宽度（比例显示按宽度换算）。 */
  const applyWidth = (raw: number | null | undefined) => {
    if (raw == null || !Number.isFinite(Number(raw))) return;
    const { minW, maxW, minH, maxH } = bounds;
    const w = clamp(Math.round(Number(raw)), minW, maxW);
    setWidth(w);
    const nextPercent = clampRawPercent(Math.round((w / sourceW) * 100));
    if (aspectLocked) {
      const h = clamp(Math.round(w / ratioW), minH, maxH);
      setHeight(h);
    }
    setPercent(nextPercent);
  };

  /** 高度输入：等比时联动宽度；解锁时只改高度（比例仍按宽度换算）。 */
  const applyHeight = (raw: number | null | undefined) => {
    if (raw == null || !Number.isFinite(Number(raw))) return;
    const { minW, maxW, minH, maxH } = bounds;
    const h = clamp(Math.round(Number(raw)), minH, maxH);
    setHeight(h);
    if (aspectLocked) {
      const w = clamp(Math.round(h * ratioW), minW, maxW);
      setWidth(w);
      setPercent(clampRawPercent(Math.round((w / sourceW) * 100)));
    }
  };

  const handleAspectChange = (checked: boolean) => {
    setAspectLocked(checked);
    if (!checked) return;
    const { minW, maxW, minH, maxH } = bounds;
    const w = clamp(width, minW, maxW);
    const h = clamp(Math.round(w / ratioW), minH, maxH);
    setWidth(w);
    setHeight(h);
    setPercent(clampRawPercent(Math.round((w / sourceW) * 100)));
  };

  const unchanged = width === sourceW && height === sourceH;
  const sliderMarks = useMemo(
    () => ({ 20: '20%', 50: '50%', 90: '90%' }),
    [],
  );

  return (
    <Modal
      title="缩小画布"
      open={open}
      onCancel={onCancel}
      centered
      width={480}
      destroyOnHidden
      maskClosable={false}
      footer={
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button onClick={onCancel}>取消</Button>
          <Button
            type="primary"
            disabled={unchanged}
            onClick={() => onApply(width, height)}
            data-testid="canvas-shrink-apply"
          >
            应用缩小
          </Button>
        </div>
      }
    >
      <div
        data-testid="canvas-shrink-modal"
        style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div
              data-testid="canvas-shrink-percent-slider"
              style={{ flex: 1, minWidth: 0, padding: '0 6px' }}
            >
              <Slider
                min={MIN_PERCENT}
                max={MAX_PERCENT}
                step={PERCENT_STEP}
                value={percent}
                onChange={applyPercent}
                marks={sliderMarks}
                tooltip={{ formatter: (v) => `${v ?? ''}%` }}
                ariaLabelForHandle="缩小比例"
              />
            </div>
            <InputNumber
              min={MIN_PERCENT}
              max={MAX_PERCENT}
              step={PERCENT_STEP}
              precision={0}
              value={percent}
              onChange={applyPercent}
              suffix="%"
              style={{ width: 92 }}
              aria-label="缩小比例百分比"
              data-testid="canvas-shrink-percent-input"
            />
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <div>
            <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.6)', marginBottom: 6 }}>
              宽度（px）
            </div>
            <InputNumber
              min={bounds.minW}
              max={bounds.maxW}
              step={1}
              precision={0}
              value={width}
              onChange={applyWidth}
              suffix="px"
              style={{ width: '100%' }}
              aria-label="缩小后宽度"
              data-testid="canvas-shrink-width-input"
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.6)', marginBottom: 6 }}>
              高度（px）
            </div>
            <InputNumber
              min={bounds.minH}
              max={bounds.maxH}
              step={1}
              precision={0}
              value={height}
              onChange={applyHeight}
              suffix="px"
              style={{ width: '100%' }}
              aria-label="缩小后高度"
              data-testid="canvas-shrink-height-input"
            />
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <Checkbox
            checked={aspectLocked}
            onChange={(e) => handleAspectChange(e.target.checked)}
            data-testid="canvas-shrink-aspect-checkbox"
          >
            锁定宽高比（等比）
          </Checkbox>
        </div>
      </div>
    </Modal>
  );
};
