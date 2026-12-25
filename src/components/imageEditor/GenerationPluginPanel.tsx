/**
 * 提示词画图细节内容（文生图插件，如 文生图 Qwen-Image）。
 * 由 GenerationDetailSidebar 在点击「插件」列表入口后于右侧栏展示；提供 1K / 2K / 3K、
 * 比例或等于画布；无需遮罩。
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Button, Input, Segmented, Select, Tag, Tooltip } from 'antd';
import { ThunderboltOutlined } from '@ant-design/icons';
import type { ImagePluginInfo } from '@/types/plugins';
import { getPluginInstallPendingInfo } from '@/components/settings/settingsUtils';

export interface GenerationRunParams {
  prompt: string;
  /** 工作流实际生成的像素尺寸（32 的倍数） */
  workflowWidth: number;
  workflowHeight: number;
  /** 插入画布时使用的目标尺寸（等于画布时为当前画布尺寸） */
  outputWidth: number;
  outputHeight: number;
}

interface GenerationPluginPanelProps {
  plugins: ImagePluginInfo[];
  docWidth: number;
  docHeight: number;
  disabled?: boolean;
  /** 嵌入提示词画图细节侧栏时隐藏自身的标题/说明（由外层侧栏展示插件名、标签与说明） */
  hideIntro?: boolean;
  onRun: (plugin: ImagePluginInfo, params: GenerationRunParams) => Promise<boolean>;
  onOpenInstall: (pluginId: string) => void;
}

type SizeTier = '1K' | '2K' | '3K';

const TIER_LONG_SIDE: Record<SizeTier, number> = { '1K': 1024, '2K': 2048, '3K': 3072 };

const ASPECT_OPTIONS = [
  { value: '1:1', label: '1:1 方形' },
  { value: '16:9', label: '16:9 横屏' },
  { value: '9:16', label: '9:16 竖屏' },
  { value: '4:3', label: '4:3 横屏' },
  { value: '3:4', label: '3:4 竖屏' },
  { value: '3:2', label: '3:2 横屏' },
  { value: '2:3', label: '2:3 竖屏' },
  { value: 'canvas', label: '等于画布' },
];

function roundTo32(n: number): number {
  return Math.max(32, Math.round(n / 32) * 32);
}

function dimsForTierAspect(tier: SizeTier, aspect: string): { width: number; height: number } {
  const long = TIER_LONG_SIDE[tier];
  const [rw, rh] = aspect.split(':').map(Number);
  if (!rw || !rh) return { width: long, height: long };
  if (rw >= rh) return { width: long, height: roundTo32((long * rh) / rw) };
  return { width: roundTo32((long * rw) / rh), height: long };
}

const hintStyle: React.CSSProperties = {
  fontSize: 12,
  lineHeight: 1.65,
  color: 'rgba(255,255,255,0.48)',
  marginTop: 6,
};

const labelStyle: React.CSSProperties = {
  fontSize: 12,
  color: 'rgba(255,255,255,0.6)',
  marginBottom: 6,
};

const GenerationPluginPanel: React.FC<GenerationPluginPanelProps> = ({
  plugins,
  docWidth,
  docHeight,
  disabled = false,
  hideIntro = false,
  onRun,
  onOpenInstall,
}) => {
  const plugin = plugins[0];
  const [prompt, setPrompt] = useState('');
  const [tier, setTier] = useState<SizeTier>('1K');
  const [aspect, setAspect] = useState('1:1');
  const [running, setRunning] = useState(false);

  useEffect(() => {
    if (!plugin) return;
    setPrompt(String(plugin.defaults?.prompt ?? ''));
    setTier('1K');
    setAspect('1:1');
  }, [plugin?.id]);

  const installInfo = useMemo(
    () => (plugin ? getPluginInstallPendingInfo(plugin) : null),
    [plugin],
  );
  const installPending = installInfo?.pending === true;
  const incompatible = plugin?.compatibility?.supported === false;
  const pluginDisabled = plugin?.enabled === false;

  const dims = useMemo(() => {
    if (aspect === 'canvas') {
      const workflowWidth = roundTo32(docWidth);
      const workflowHeight = roundTo32(docHeight);
      return {
        workflowWidth,
        workflowHeight,
        outputWidth: Math.max(1, Math.round(docWidth)),
        outputHeight: Math.max(1, Math.round(docHeight)),
      };
    }
    const d = dimsForTierAspect(tier, aspect);
    return { workflowWidth: d.width, workflowHeight: d.height, outputWidth: d.width, outputHeight: d.height };
  }, [aspect, tier, docWidth, docHeight]);

  if (!plugin) return null;

  const blocked = installPending || incompatible || pluginDisabled || disabled;
  const canRun = !blocked && !running && prompt.trim().length > 0;

  const handleRun = async () => {
    if (!canRun) return;
    setRunning(true);
    try {
      await onRun(plugin, {
        prompt: prompt.trim(),
        ...dims,
      });
    } finally {
      setRunning(false);
    }
  };

  return (
    <div
      data-testid="generation-plugin-panel"
      style={{
        marginTop: hideIntro ? 0 : 16,
        paddingTop: hideIntro ? 0 : 12,
        borderTop: hideIntro ? 'none' : '1px solid rgba(255,255,255,0.08)',
      }}
    >
      {!hideIntro ? (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 4 }}>
            <span style={{ fontSize: 12, color: 'rgba(255,255,255,0.6)' }}>提示词画图</span>
            <Tag style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '18px' }}>Qwen-Image 2.1</Tag>
            <Tag color="blue" style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '18px' }}>
              文生图
            </Tag>
          </div>
          <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.45)', marginBottom: 10 }}>
            无需选择图片：输入提示词生成新图，结果插入为新图层。
          </div>
        </>
      ) : null}

      {installPending ? (
        <div
          data-testid="generation-install-gate"
          style={{
            padding: '8px 10px',
            borderRadius: 8,
            background: 'rgba(250,173,20,0.08)',
            border: '1px solid rgba(250,173,20,0.25)',
            fontSize: 12,
            lineHeight: 1.7,
            color: 'rgba(255,255,255,0.72)',
            marginBottom: 10,
          }}
        >
          <div>插件尚未安装完整 · 缺少 {installInfo?.missingCount ?? '若干'} 项</div>
          <Button
            size="small"
            onClick={() => onOpenInstall(plugin.id)}
            data-testid="generation-install-button"
            style={{ marginTop: 6 }}
          >
            安装检查
          </Button>
        </div>
      ) : null}
      {incompatible ? (
        <div style={{ ...hintStyle, color: '#ff9c9c' }}>
          插件与当前应用版本不兼容：{plugin.compatibility?.reason || '版本范围不匹配'}
        </div>
      ) : null}
      {pluginDisabled ? (
        <div style={{ ...hintStyle, color: 'rgba(250,173,20,0.9)' }}>
          插件已被禁用，请到「配置 → 插件配置」启用并保存。
        </div>
      ) : null}

      <div>
        <div style={labelStyle}>提示词</div>
        <Input.TextArea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={4}
          placeholder="描述你想画的内容，例如：A serene mountain lake at sunrise, soft mist, photorealistic."
          disabled={running || installPending}
          data-testid="generation-prompt"
          style={{ resize: 'vertical' }}
        />
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 10 }}>
        <div>
          <div style={labelStyle}>分辨率</div>
          <Segmented<SizeTier>
            block
            value={tier}
            onChange={(v) => setTier(v)}
            options={[
              { label: '1K', value: '1K' },
              { label: '2K', value: '2K' },
              { label: '3K', value: '3K' },
            ]}
            disabled={aspect === 'canvas' || running || installPending}
            data-testid="generation-size-tier"
          />
        </div>
        <div>
          <div style={labelStyle}>比例</div>
          <Select
            style={{ width: '100%' }}
            value={aspect}
            onChange={setAspect}
            options={ASPECT_OPTIONS}
            disabled={running || installPending}
            data-testid="generation-aspect-select"
            aria-label="生成比例"
          />
        </div>
      </div>

      <div
        data-testid="generation-size-preview"
        style={{ fontSize: 12, color: 'rgba(255,255,255,0.5)', marginTop: 8 }}
      >
        生成尺寸：{typeof dims.outputWidth === 'number' ? dims.outputWidth : docWidth} ×{' '}
        {typeof dims.outputHeight === 'number' ? dims.outputHeight : docHeight} px
        {aspect === 'canvas' ? '（等于画布）' : `（${tier} · ${aspect}）`}
        {aspect === 'canvas' && (dims.workflowWidth !== dims.outputWidth || dims.workflowHeight !== dims.outputHeight)
          ? `；工作流按 ${dims.workflowWidth} × ${dims.workflowHeight} 生成后回贴画布`
          : ''}
      </div>

      <Tooltip
        title={
          installPending
            ? '请先点击「安装检查」完成插件安装'
            : incompatible
              ? '版本不兼容'
              : pluginDisabled
                ? '插件已禁用'
                : !prompt.trim()
                  ? '请输入提示词'
                  : undefined
        }
      >
        <Button
          type="primary"
          block
          icon={<ThunderboltOutlined />}
          loading={running}
          disabled={!canRun}
          onClick={() => void handleRun()}
          data-testid="generation-run-button"
          style={{ marginTop: 10 }}
        >
          {running ? '正在生成…' : '生成图片'}
        </Button>
      </Tooltip>
      <div style={hintStyle}>
        1K / 2K / 3K 为长边像素；3K 超出模型原生 2K 训练尺寸，耗时与显存占用更高。生成完成后自动加入画布并选中新图层。
      </div>
    </div>
  );
};

export default GenerationPluginPanel;
