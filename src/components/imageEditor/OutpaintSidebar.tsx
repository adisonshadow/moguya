/**
 * 扩图 Qwen-Image · 右侧栏配置。
 * 扩图范围由画布上的橙色扩图框直接拖拽/缩放；这里放目标尺寸、扩图到画布、向外扩 20%、
 * 场景描述与开始扩图。原图保持在画布原位不缩放，框内未覆盖的区域（灰底）交给模型延展。
 */
import React, { useState } from 'react';
import { Button, Input, InputNumber, Tag, Tooltip } from 'antd';
import { CloseOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { IMAGE_PLUGIN_TYPE_LABELS, type ImagePluginInfo } from '@/types/plugins';
import { OUTPAINT_MAX_SIZE, OUTPAINT_MIN_SIZE, type OutpaintRect } from './outpaintCanvas';

const labelStyle: React.CSSProperties = {
  fontSize: 12,
  color: 'rgba(255,255,255,0.6)',
  marginBottom: 6,
};

export interface OutpaintSidebarProps {
  plugin: ImagePluginInfo;
  rect: OutpaintRect;
  busy: boolean;
  error?: string;
  onRectChange: (rect: OutpaintRect) => void;
  onToCanvas: () => void;
  onExpand20: () => void;
  onRun: (scene: string) => void;
  onExit: () => void;
}

export const OutpaintSidebar: React.FC<OutpaintSidebarProps> = ({
  plugin,
  rect,
  busy,
  error,
  onRectChange,
  onToCanvas,
  onExpand20,
  onRun,
  onExit,
}) => {
  const [scene, setScene] = useState('');
  const typeLabel = IMAGE_PLUGIN_TYPE_LABELS[plugin.type] ?? plugin.type;
  const pluginTags = [
    ...new Set([
      ...(plugin.tags ?? []),
      ...(plugin.capabilityLabel ? [plugin.capabilityLabel] : []),
    ]),
  ];

  const setSize = (patch: { w?: number; h?: number }) => {
    onRectChange({ ...rect, ...patch });
  };

  return (
    <aside
      className="yiman-image-editor-inspector"
      data-testid="outpaint-sidebar"
      style={{
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        color: 'rgba(255,255,255,0.85)',
      }}
    >
      <div
        style={{
          flexShrink: 0,
          padding: '12px 14px',
          borderBottom: '1px solid rgba(255,255,255,0.08)',
          background: 'rgba(26,26,26,0.98)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <div
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: 15,
              fontWeight: 600,
              color: '#fff',
              lineHeight: 1.45,
              wordBreak: 'break-word',
            }}
          >
            {plugin.name}
          </div>
          <Button
            size="small"
            type="text"
            icon={<CloseOutlined />}
            onClick={onExit}
            disabled={busy}
            data-testid="outpaint-sidebar-exit"
            aria-label="退出扩图"
            title="退出扩图"
            style={{ color: 'rgba(255,255,255,0.68)', flexShrink: 0 }}
          />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
          <Tag color="blue" style={{ marginInlineEnd: 0 }}>
            {typeLabel}
          </Tag>
          <Tag style={{ marginInlineEnd: 0 }}>插件</Tag>
          {pluginTags.map((tag) => (
            <Tag key={tag} style={{ marginInlineEnd: 0 }}>
              {tag}
            </Tag>
          ))}
        </div>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 14 }}>
        <div data-testid="outpaint-range-section" style={{ marginBottom: 14 }}>
          <div style={labelStyle}>目标尺寸</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <InputNumber
              min={OUTPAINT_MIN_SIZE}
              max={OUTPAINT_MAX_SIZE}
              step={32}
              precision={0}
              value={rect.w}
              onChange={(v) => {
                if (v != null) setSize({ w: Number(v) });
              }}
              suffix="px"
              style={{ flex: 1, minWidth: 0 }}
              disabled={busy}
              data-testid="outpaint-target-width"
              aria-label="扩图目标宽度"
            />
            <span style={{ color: 'rgba(255,255,255,0.4)' }}>×</span>
            <InputNumber
              min={OUTPAINT_MIN_SIZE}
              max={OUTPAINT_MAX_SIZE}
              step={32}
              precision={0}
              value={rect.h}
              onChange={(v) => {
                if (v != null) setSize({ h: Number(v) });
              }}
              suffix="px"
              style={{ flex: 1, minWidth: 0 }}
              disabled={busy}
              data-testid="outpaint-target-height"
              aria-label="扩图目标高度"
            />
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            <Button onClick={onToCanvas} disabled={busy} data-testid="outpaint-to-canvas">
              扩图到画布
            </Button>
            <Tooltip title="以当前扩图框为中心，长宽各 ×1.2（原图保持原位）">
              <Button onClick={onExpand20} disabled={busy} data-testid="outpaint-expand-20">
                向外扩 20%
              </Button>
            </Tooltip>
          </div>
        </div>

        <div style={{ marginBottom: 12 }}>
          <div style={labelStyle}>场景描述（可选）</div>
          <Input.TextArea
            value={scene}
            onChange={(e) => setScene(e.target.value)}
            rows={3}
            placeholder="描述要延续的场景，例如：sunset beach, warm light"
            disabled={busy}
            data-testid="outpaint-scene"
            style={{ resize: 'vertical' }}
          />
        </div>

        {error ? (
          <div
            data-testid="outpaint-error"
            role="alert"
            style={{
              color: '#ff9c9c',
              fontSize: 12,
              lineHeight: 1.7,
              wordBreak: 'break-word',
              marginBottom: 10,
            }}
          >
            {error}
          </div>
        ) : null}

        <Button
          type="primary"
          block
          icon={<ThunderboltOutlined />}
          loading={busy}
          disabled={busy}
          onClick={() => onRun(scene.trim())}
          data-testid="outpaint-run-button"
        >
          {busy ? '正在扩图…' : '开始扩图'}
        </Button>
      </div>
    </aside>
  );
};

export default OutpaintSidebar;
