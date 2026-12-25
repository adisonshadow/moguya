/**
 * 图像插件 adjust 模式：画布底部浮动调整条。
 *
 * 只负责展示与回调（不直接调 API）：
 *  - 笔刷半径（源图像素，root 保持状态）
 *  - 清除遮罩 / 开始（重新）处理 / 应用结果 / 取消结果 / 退出调整
 *  - 忙碌时显示已等待秒数，错误以小字显示在条内
 * 后端与提示词等配置在右侧栏（PluginAdjustSidebar）。
 */
import React from 'react';
import { Button, Slider, Tag, Tooltip } from 'antd';
import {
  CheckOutlined,
  ClearOutlined,
  CloseOutlined,
  DownloadOutlined,
  LoadingOutlined,
  ThunderboltOutlined,
  UndoOutlined,
} from '@ant-design/icons';

export interface PluginAdjustToolbarProps {
  pluginName: string;
  /** 大模型 / ComfyUI / 本地 ComfyUI */
  typeLabel: string;
  brushRadiusPx: number;
  onBrushRadiusChange: (v: number) => void;
  hasMask: boolean;
  requiresMask: boolean;
  /** 插件是否使用遮罩；false 时隐藏笔刷/清除并显示「无需遮罩」 */
  maskSupported?: boolean;
  /** 可选遮罩插件的说明（来自 manifest.adjustPanel.canvas.description）；缺省时回退到通用文案 */
  optionalMaskHint?: string;
  busy: boolean;
  resultReady: boolean;
  /** 插件模型/工作流尚未安装完整：禁用开始按钮；仅由右侧栏「安装检查」入口处理 */
  installBlocked?: boolean;
  error?: string | null;
  elapsedSeconds?: number;
  onClearMask: () => void;
  onRun: () => void;
  onApply: () => void;
  onDiscardResult: () => void;
  onExit: () => void;
  /** 安装不完整时：直接打开安装检查（替代长错误文字） */
  onOpenInstallCheck?: () => void;
}

const toolbarShellStyle: React.CSSProperties = {
  position: 'absolute',
  left: '50%',
  bottom: 20,
  transform: 'translateX(-50%)',
  zIndex: 21,
  pointerEvents: 'auto',
  padding: '12px 16px',
  borderRadius: 12,
  background: 'rgba(40,40,40,0.94)',
  border: '1px solid rgba(255,255,255,0.12)',
  boxShadow: '0 8px 28px rgba(0,0,0,0.45)',
  width: 520,
  maxWidth: 'calc(100% - 24px)',
  boxSizing: 'border-box',
  color: 'rgba(255,255,255,0.85)',
};

const hintTextStyle: React.CSSProperties = {
  fontSize: 12,
  color: 'rgba(255,255,255,0.48)',
  lineHeight: 1.6,
};

export const PluginAdjustToolbar: React.FC<PluginAdjustToolbarProps> = ({
  pluginName,
  brushRadiusPx,
  onBrushRadiusChange,
  hasMask,
  requiresMask,
  maskSupported = true,
  optionalMaskHint,
  busy,
  resultReady,
  installBlocked = false,
  error,
  elapsedSeconds,
  onClearMask,
  onRun,
  onApply,
  onDiscardResult,
  onExit,
  onOpenInstallCheck,
}) => {
  const maskMissing = maskSupported && requiresMask && !hasMask;
  const elapsed = Number.isFinite(elapsedSeconds)
    ? Math.max(0, Math.floor(Number(elapsedSeconds)))
    : 0;

  const runDisabled = busy || resultReady || maskMissing || installBlocked;
  const runLabel = resultReady || error ? '重新处理' : '开始处理';
  const runTip = maskMissing
    ? '请先在画布上涂抹遮罩区域'
    : installBlocked
      ? '请先在右侧栏点击「安装检查」完成插件安装'
    : resultReady
      ? '已有结果，请先「应用结果」或「取消结果」'
      : busy
        ? '正在处理…'
        : undefined;

  let status: React.ReactNode;
  if (installBlocked) {
    status = (
      <span data-testid="plugin-adjust-install-status" style={{ color: 'rgba(255,255,255,0.62)' }}>
        插件尚未安装完整
      </span>
    );
  } else if (busy) {
    status = (
      <span data-testid="plugin-adjust-elapsed" style={{ color: 'rgba(255,255,255,0.72)' }}>
        <LoadingOutlined spin style={{ marginRight: 6 }} />
        正在处理… 已等待 {elapsed} 秒
      </span>
    );
  } else if (error) {
    status = (
      <span
        data-testid="plugin-adjust-error"
        role="alert"
        title={error}
        style={{ color: '#ff9c9c', wordBreak: 'break-word' }}
      >
        {error}
      </span>
    );
  } else if (resultReady) {
    status = <span>结果已就绪，画布上显示结果预览；可「应用结果」或「取消结果」后重新涂抹。</span>;
  } else if (maskMissing) {
    status = <span>请先在画布上涂抹遮罩区域（半透明蓝色），再开始处理。</span>;
  } else if (!maskSupported) {
    status = <span>此插件不使用遮罩：在右侧栏填写修图指令后点击「开始处理」。</span>;
  } else if (!requiresMask) {
    status = (
      <span>
        {optionalMaskHint ||
          '遮罩可选：可直接运行；涂抹水印/物体后会用红色轮廓限定移除范围。'}
      </span>
    );
  } else {
    status = <span>在画布上涂抹需要处理的区域（半透明蓝色），然后开始处理。</span>;
  }

  return (
    <div
      className="yiman-image-editor-adjust-toolbar"
      data-testid="plugin-adjust-toolbar"
      style={toolbarShellStyle}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span
          style={{
            fontSize: 14,
            fontWeight: 600,
            color: 'rgba(255,255,255,0.94)',
            lineHeight: 1.4,
            maxWidth: '100%',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={pluginName}
        >
          {pluginName}
        </span>
        <Tag style={{ marginInlineEnd: 0, lineHeight: '18px' }}>
          {maskSupported ? (requiresMask ? '需涂抹遮罩' : '遮罩可选') : '无需遮罩'}
        </Tag>
        {maskSupported && hasMask ? (
          <Tag
            color="cyan"
            style={{ marginInlineEnd: 0, lineHeight: '18px' }}
            data-testid="plugin-adjust-mask-tag"
          >
            已涂抹遮罩
          </Tag>
        ) : null}
        <span style={{ flex: '1 1 auto' }} />
        <Tooltip title="退出调整">
          <Button
            size="small"
            type="text"
            icon={<CloseOutlined />}
            onClick={onExit}
            data-testid="plugin-adjust-exit"
            aria-label="退出调整"
            style={{ color: 'rgba(255,255,255,0.68)', flexShrink: 0 }}
          />
        </Tooltip>
      </div>

      {maskSupported ? (
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 6 }}>
        <span style={{ fontSize: 12, color: 'rgba(255,255,255,0.55)', whiteSpace: 'nowrap' }}>
          笔刷大小{' '}
          <span style={{ color: 'rgba(255,255,255,0.9)', fontVariantNumeric: 'tabular-nums' }}>
            {brushRadiusPx}px
          </span>
        </span>
        <div style={{ flex: '1 1 170px', minWidth: 130, padding: '0 4px' }}>
          <Slider
            min={4}
            max={120}
            step={1}
            value={brushRadiusPx}
            onChange={onBrushRadiusChange}
            disabled={busy || resultReady}
            tooltip={{ formatter: (v) => `${v ?? 0}px` }}
            data-testid="plugin-adjust-brush"
          />
        </div>
        <Button
          size="small"
          icon={<ClearOutlined />}
          disabled={!hasMask || busy || resultReady}
          onClick={onClearMask}
          data-testid="plugin-adjust-clear"
        >
          清除遮罩
        </Button>
      </div>
      ) : null}

      <div
        style={{
          ...hintTextStyle,
          marginTop: 4,
          minHeight: 19,
          wordBreak: 'break-word',
          maxHeight: 76,
          overflowY: 'auto',
        }}
      >
        {status}
      </div>

      <div
        style={{
          display: 'flex',
          justifyContent: 'flex-end',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
          marginTop: 8,
        }}
      >
        {installBlocked && onOpenInstallCheck ? (
          <Button
            type="primary"
            icon={<DownloadOutlined />}
            onClick={onOpenInstallCheck}
            data-testid="plugin-adjust-install-check"
          >
            安装检查
          </Button>
        ) : null}
        <Tooltip title={runTip}>
          {/* 包一层 span：禁用态按钮也能触发 Tooltip */}
          <span style={{ display: 'inline-flex' }}>
            <Button
              type={installBlocked ? 'default' : resultReady ? 'default' : 'primary'}
              icon={<ThunderboltOutlined />}
              loading={busy}
              disabled={runDisabled}
              onClick={onRun}
              data-testid="plugin-adjust-run"
            >
              {runLabel}
            </Button>
          </span>
        </Tooltip>
        {resultReady ? (
          <Button
            icon={<UndoOutlined />}
            onClick={onDiscardResult}
            data-testid="plugin-adjust-discard"
          >
            取消结果
          </Button>
        ) : null}
        {resultReady ? (
          <Button
            type="primary"
            icon={<CheckOutlined />}
            disabled={busy}
            onClick={onApply}
            data-testid="plugin-adjust-apply"
          >
            应用结果
          </Button>
        ) : null}
      </div>
    </div>
  );
};

export default PluginAdjustToolbar;
