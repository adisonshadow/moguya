/**
 * 图像插件 adjust 模式：右侧栏配置（宽 300px，由父容器决定）。
 *
 * - 按插件类型展示后端：大模型 API / 远程 ComfyUI 连接 / 本地 ComfyUI 摘要；
 * - 提示词、保持原图尺寸，以及 ComfyUI 的高级参数（负向提示词 / Checkpoint /
 *   Steps / CFG / Denoise / 自定义工作流）；
 * - 只编辑「本次调整」的临时配置（通过 props.onChange 回传 root），不直接运行插件，
 *   不修改持久化设置；默认值可在「插件配置 → 详细配置」保存。
 * - 通过 useConfigContext() 读取最新配置；输入全部受控于 props.config，配置更新不会丢失输入。
 */
import React from 'react';
import { Alert, Button, Collapse, Input, InputNumber, Select, Tag, Tooltip } from 'antd';
import {
  CheckOutlined,
  CheckCircleOutlined,
  CloseOutlined,
  DownloadOutlined,
  LoadingOutlined,
  SettingOutlined,
  ThunderboltOutlined,
  UndoOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { useConfigContext } from '@/contexts/ConfigContext';
import {
  IMAGE_PLUGIN_TYPE_LABELS,
  type ImagePluginInfo,
  type ImagePluginInstallStatus,
} from '@/types/plugins';
import type { AIModelConfig } from '@/types/settings';

export interface PluginSidebarConfig {
  providerId: string;
  prompt: string;
  negativePrompt: string;
  checkpoint: string;
  steps: number;
  cfg: number;
  denoise: number;
  workflow: string;
  preserveSize: boolean;
}

export interface PluginAdjustSidebarProps {
  plugin: ImagePluginInfo;
  config: PluginSidebarConfig;
  onChange: (patch: Partial<PluginSidebarConfig>) => void;
  hasMask: boolean;
  busy: boolean;
  resultReady: boolean;
  error?: string | null;
  /** 插件安装不完整：不显示长错误，只显示「安装检查」入口并禁用运行 */
  installBlocked?: boolean;
  installStatus?: ImagePluginInstallStatus | null;
  onOpenInstallCheck?: () => void;
  onOpenSettings: (tab: 'general' | 'local-comfyui' | 'plugins') => void;
  onExit: () => void;
  /** 画布调整条被隐藏时，在侧栏提供运行/应用操作，保证仍可完成处理；有常用提示词的插件按钮统一放在提示词下方 */
  showRunActions?: boolean;
  onRun?: () => void;
  onApply?: () => void;
  onDiscardResult?: () => void;
}

const sectionStyle: React.CSSProperties = { marginBottom: 16 };

const labelStyle: React.CSSProperties = {
  display: 'block',
  fontSize: 12,
  color: 'rgba(255,255,255,0.55)',
  marginBottom: 6,
};

const hintStyle: React.CSSProperties = {
  fontSize: 11,
  color: 'rgba(255,255,255,0.38)',
  lineHeight: 1.65,
};

function llmProtocolLabel(model: AIModelConfig): string {
  return model.protocol === 'openai-chat' ? 'Chat 多模态' : 'Images Edits';
}

function llmModelName(model: AIModelConfig): string {
  return model.name?.trim() || model.model?.trim() || model.id;
}

function comfyName(item: { id: string; name?: string; baseUrl?: string }): string {
  return item.name?.trim() || item.baseUrl?.trim() || item.id;
}

/** 没有可用后端时的引导：Alert + 「打开…配置」按钮（testid 固定在按钮上） */
const SetupFallback: React.FC<{
  message: string;
  description: string;
  buttonLabel: string;
  onClick: () => void;
}> = ({ message, description, buttonLabel, onClick }) => (
  <div>
    <Alert
      type="warning"
      showIcon
      message={message}
      description={description}
      style={{ marginBottom: 8 }}
    />
    <Button
      size="small"
      icon={<SettingOutlined />}
      onClick={onClick}
      data-testid="plugin-sidebar-open-settings"
    >
      {buttonLabel}
    </Button>
  </div>
);

export const PluginAdjustSidebar: React.FC<PluginAdjustSidebarProps> = ({
  plugin,
  config,
  onChange,
  hasMask,
  busy,
  resultReady,
  error,
  installBlocked = false,
  installStatus = null,
  onOpenInstallCheck,
  onOpenSettings,
  onExit,
  showRunActions = false,
  onRun,
  onApply,
  onDiscardResult,
}) => {
  const { config: appConfig } = useConfigContext();

  const type = plugin.type;
  const typeLabel = IMAGE_PLUGIN_TYPE_LABELS[type] ?? type;
  const isLlm = type === 'llm';
  const isComfy = type === 'comfyui';
  const isLocal = type === 'local-comfyui';
  const hideAdvancedParams = plugin.ui?.hideAdvancedParams === true;
  const pluginTags = [
    ...new Set([
      ...(plugin.tags ?? []),
      ...(plugin.capabilityLabel ? [plugin.capabilityLabel] : []),
    ]),
  ];

  // ---------- 可用后端（与 root 的候选逻辑保持一致） ----------
  const acceptedCaps = plugin.compatibleModelCapabilities?.length
    ? plugin.compatibleModelCapabilities
    : [plugin.capability];

  const llmModels: AIModelConfig[] = isLlm
    ? (appConfig?.models ?? []).filter((model) => {
        if (!model || !model.apiUrl?.trim() || !model.model?.trim()) return false;
        const caps = Array.isArray(model.capabilityKeys) ? model.capabilityKeys : [];
        return caps.some((key) => acceptedCaps.includes(key));
      })
    : [];

  const comfyConfigs = isComfy
    ? (appConfig?.comfyuiConfigs ?? []).filter(
        (item) => item && item.enabled !== false && !!item.baseUrl?.trim()
      )
    : [];

  const llmProviderInvalid =
    isLlm && !!config.providerId && !llmModels.some((m) => m.id === config.providerId);
  const comfyProviderInvalid =
    isComfy && !!config.providerId && !comfyConfigs.some((c) => c.id === config.providerId);

  const selectedComfy = isComfy
    ? comfyConfigs.find((item) => item.id === config.providerId) ?? null
    : null;

  const localComfy = appConfig?.localComfyui;
  const localReady = !!localComfy && localComfy.enabled !== false && !!localComfy.baseUrl?.trim();

  const defaultCheckpoint = isLocal
    ? localComfy?.defaultCheckpoint?.trim() || ''
    : selectedComfy?.defaultCheckpoint?.trim() || '';
  const checkpointPlaceholder = defaultCheckpoint || '留空自动选择';

  const needsMaskByDefault =
    type !== 'llm' && Array.isArray(plugin.maskRequiredFor)
      ? plugin.maskRequiredFor.includes('comfyui')
      : false;
  const effectiveWorkflow = config.workflow.trim() || plugin.workflowTemplate || '';
  const needsMaskForRun =
    type !== 'llm' &&
    (effectiveWorkflow.includes('{{mask_name}}') || (!effectiveWorkflow && needsMaskByDefault));
  const hasPromptPresets = !!(plugin.ui?.promptPresets && plugin.ui.promptPresets.length > 0);
  /** 有常用提示词的插件（RealRestorer / 抠图）把开始/应用操作放在提示词下方；其余无底部调整条的插件仍放顶部 */
  const showSidebarRunActions = !!onRun && (showRunActions || hasPromptPresets);
  const sidebarResultHint = showSidebarRunActions
    ? showRunActions
      ? '结果已生成'
      : '结果已生成，可在右侧栏或画布底部调整条点击应用结果'
    : '结果已生成，可在画布底部调整条点击应用结果';

  const renderRunActions = (belowPresets = false) => {
    if (!showSidebarRunActions || !onRun) return null;
    return (
      <div
        data-testid="plugin-sidebar-actions"
        style={{
          marginTop: belowPresets ? 10 : 0,
          marginBottom: belowPresets ? 0 : 14,
          padding: '10px 12px',
          borderRadius: 8,
          border: '1px solid rgba(23,119,255,0.22)',
          background: 'rgba(23,119,255,0.08)',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <Button
            type="primary"
            size="small"
            icon={<ThunderboltOutlined />}
            loading={busy}
            disabled={busy || resultReady || (needsMaskForRun && !hasMask) || installBlocked}
            onClick={onRun}
            data-testid="plugin-sidebar-run"
          >
            {resultReady || error ? '重新处理' : '开始处理'}
          </Button>
          {resultReady && onApply ? (
            <Button
              type="primary"
              size="small"
              icon={<CheckOutlined />}
              disabled={busy}
              onClick={onApply}
              data-testid="plugin-sidebar-apply"
            >
              应用结果
            </Button>
          ) : null}
          {resultReady && onDiscardResult ? (
            <Button
              size="small"
              icon={<UndoOutlined />}
              onClick={onDiscardResult}
              data-testid="plugin-sidebar-discard"
            >
              取消结果
            </Button>
          ) : null}
        </div>
        {needsMaskForRun && !hasMask ? (
          <div style={{ ...hintStyle, marginTop: 6 }}>
            请先在画布上涂抹遮罩区域，再点击「开始处理」。
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <aside
      className="yiman-image-editor-inspector"
      data-testid="plugin-sidebar"
      style={{
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        color: 'rgba(255,255,255,0.85)',
      }}
    >
      {/* 顶部：插件名称 / 类型 / 插件 tag / 退出 */}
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
            data-testid="plugin-sidebar-exit"
            aria-label="退出调整"
            title="退出调整"
            style={{ color: 'rgba(255,255,255,0.68)', flexShrink: 0 }}
          />
        </div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexWrap: 'wrap',
            marginTop: 6,
          }}
        >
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
        {plugin.description ? (
          <div
            style={
              {
                ...hintStyle,
                marginTop: 8,
                display: '-webkit-box',
                WebkitLineClamp: 2,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
              } as React.CSSProperties
            }
            title={plugin.description}
          >
            {plugin.description}
          </div>
        ) : null}
      </div>

      {/* 可滚动内容 */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          overscrollBehavior: 'contain',
          padding: '12px 14px 18px',
        }}
      >
        {/* 状态与错误 */}
        {busy || resultReady ? (
          <div
            data-testid="plugin-sidebar-status"
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 6,
              marginBottom: 12,
              padding: '8px 10px',
              borderRadius: 8,
              background: busy ? 'rgba(23,119,255,0.12)' : 'rgba(82,196,26,0.10)',
              border: `1px solid ${busy ? 'rgba(23,119,255,0.28)' : 'rgba(82,196,26,0.28)'}`,
              color: 'rgba(255,255,255,0.78)',
              fontSize: 12,
              lineHeight: 1.6,
            }}
          >
            {busy ? (
              <>
                <LoadingOutlined spin style={{ color: '#69b1ff', marginTop: 3 }} />
                <span>正在处理…可查看画布</span>
              </>
            ) : (
              <>
                <CheckCircleOutlined style={{ color: '#52c41a', marginTop: 3 }} />
                <span>{sidebarResultHint}</span>
              </>
            )}
          </div>
        ) : null}
        {error ? (
          <Alert
            data-testid="plugin-sidebar-error"
            type="error"
            showIcon
            message="处理失败"
            description={error}
            style={{ marginBottom: 12 }}
          />
        ) : null}

        {installBlocked ? (
          <div
            data-testid="plugin-sidebar-install-gate"
            style={{
              marginBottom: 14,
              padding: '10px 12px',
              borderRadius: 8,
              border: '1px solid rgba(250,173,20,0.30)',
              background: 'rgba(250,173,20,0.07)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <WarningOutlined style={{ color: '#faad14', fontSize: 13 }} />
              <span style={{ fontSize: 12.5, fontWeight: 600, color: 'rgba(255,255,255,0.88)' }}>
                插件尚未安装完整
              </span>
              {installStatus && installStatus.missing.length > 0 ? (
                <Tag color="warning" style={{ marginInlineEnd: 0 }}>
                  缺少 {installStatus.missing.length} 项
                </Tag>
              ) : null}
            </div>
            <Button
              type="primary"
              size="small"
              icon={<DownloadOutlined />}
              onClick={onOpenInstallCheck}
              data-testid="plugin-sidebar-install-check"
              style={{ marginTop: 8 }}
            >
              安装检查
            </Button>
          </div>
        ) : null}

        {showRunActions && !hasPromptPresets ? renderRunActions(false) : null}

        {/* 后端：大模型 / 远程 ComfyUI / 本地 ComfyUI */}
        {isLlm ? (
          <div style={sectionStyle}>
            <div style={labelStyle}>大模型 API</div>
            {!appConfig ? (
              <div style={hintStyle}>正在加载模型配置…</div>
            ) : llmModels.length === 0 ? (
              <SetupFallback
                message="暂无可用的大模型 API"
                description="请先到「通用配置 → 大模型 API」添加 OpenAI 兼容服务，填写 API 地址与模型名称，并勾选「去水印」或「图像编辑」能力。"
                buttonLabel="打开通用配置"
                onClick={() => onOpenSettings('general')}
              />
            ) : (
              <>
                <Select
                  style={{ width: '100%' }}
                  placeholder="请选择大模型 API"
                  value={config.providerId || undefined}
                  options={llmModels.map((model) => ({
                    value: model.id,
                    label: `${llmModelName(model)} · ${llmProtocolLabel(model)}`,
                  }))}
                  onChange={(value) => {
                    if (typeof value === 'string') onChange({ providerId: value });
                  }}
                  disabled={busy}
                  data-testid="plugin-sidebar-provider"
                />
                {llmProviderInvalid ? (
                  <Alert
                    type="warning"
                    showIcon
                    style={{ marginTop: 8 }}
                    message="当前选择的大模型 API 不可用"
                    description="该配置可能已被删除、缺少 API 地址或模型名称，或未勾选插件所需的能力；请重新选择，或到通用配置补充后再试。"
                  />
                ) : null}
                <Button
                  type="link"
                  size="small"
                  icon={<SettingOutlined />}
                  onClick={() => onOpenSettings('general')}
                  data-testid="plugin-sidebar-open-settings"
                  style={{ paddingInline: 0, height: 'auto', marginTop: 4, fontSize: 12 }}
                >
                  管理大模型 API 配置
                </Button>
              </>
            )}
          </div>
        ) : null}

        {isComfy ? (
          <div style={sectionStyle}>
            <div style={labelStyle}>ComfyUI 连接</div>
            {!appConfig ? (
              <div style={hintStyle}>正在加载 ComfyUI 配置…</div>
            ) : comfyConfigs.length === 0 ? (
              <SetupFallback
                message="暂无可用 ComfyUI 连接"
                description="请先到「通用配置 → ComfyUI 连接」添加并启用至少一个可访问的 ComfyUI HTTP API 地址（如 http://127.0.0.1:8188）。"
                buttonLabel="打开通用配置"
                onClick={() => onOpenSettings('general')}
              />
            ) : (
              <>
                <Select
                  style={{ width: '100%' }}
                  placeholder="请选择 ComfyUI 连接"
                  value={config.providerId || undefined}
                  options={comfyConfigs.map((item) => ({
                    value: item.id,
                    label: comfyName(item),
                  }))}
                  onChange={(value) => {
                    if (typeof value === 'string') onChange({ providerId: value });
                  }}
                  disabled={busy}
                  data-testid="plugin-sidebar-provider"
                />
                {comfyProviderInvalid ? (
                  <Alert
                    type="warning"
                    showIcon
                    style={{ marginTop: 8 }}
                    message="当前选择的 ComfyUI 连接不可用"
                    description="该连接可能已被删除、被停用或未填写地址；请重新选择，或到通用配置补充后再试。"
                  />
                ) : null}
                <Button
                  type="link"
                  size="small"
                  icon={<SettingOutlined />}
                  onClick={() => onOpenSettings('general')}
                  data-testid="plugin-sidebar-open-settings"
                  style={{ paddingInline: 0, height: 'auto', marginTop: 4, fontSize: 12 }}
                >
                  管理 ComfyUI 连接
                </Button>
              </>
            )}
          </div>
        ) : null}

        {isLocal ? (
          <div style={sectionStyle}>
            <div
              data-testid="plugin-sidebar-local-row"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 4,
                padding: '4px 4px 4px 10px',
                borderRadius: 8,
                background: 'rgba(255,255,255,0.04)',
                border: '1px solid rgba(255,255,255,0.08)',
              }}
            >
              <Tooltip
                placement="left"
                mouseEnterDelay={0.12}
                title={
                  <div
                    data-testid="plugin-sidebar-local-summary-tooltip"
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      minWidth: 230,
                      maxWidth: 300,
                      fontSize: 12,
                      lineHeight: 1.6,
                      color: 'rgba(255,255,255,0.86)',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 16,
                      }}
                    >
                      <span style={{ color: 'rgba(255,255,255,0.55)' }}>启用状态</span>
                      <Tag
                        color={localComfy?.enabled ? 'green' : 'default'}
                        style={{ marginInlineEnd: 0 }}
                      >
                        {localComfy?.enabled ? '已启用' : '未启用'}
                      </Tag>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        justifyContent: 'space-between',
                        gap: 16,
                      }}
                    >
                      <span style={{ color: 'rgba(255,255,255,0.55)', flexShrink: 0 }}>服务地址</span>
                      <span
                        style={{
                          color: localComfy?.baseUrl?.trim()
                            ? 'rgba(255,255,255,0.88)'
                            : 'rgba(255,255,255,0.42)',
                          wordBreak: 'break-all',
                          textAlign: 'right',
                        }}
                      >
                        {localComfy?.baseUrl?.trim() || '未配置'}
                      </span>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        justifyContent: 'space-between',
                        gap: 16,
                      }}
                    >
                      <span style={{ color: 'rgba(255,255,255,0.55)', flexShrink: 0 }}>
                        默认 Checkpoint
                      </span>
                      <span
                        style={{
                          color: 'rgba(255,255,255,0.88)',
                          wordBreak: 'break-all',
                          textAlign: 'right',
                        }}
                      >
                        {localComfy?.defaultCheckpoint?.trim() || '自动选择'}
                      </span>
                    </div>
                  </div>
                }
              >
                <div
                  data-testid="plugin-sidebar-local-summary"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    flex: 1,
                    minWidth: 0,
                    padding: '4px 0',
                    cursor: 'help',
                  }}
                >
                  <span
                    data-testid="plugin-sidebar-local-status-dot"
                    role="img"
                    aria-label={
                      localReady
                        ? '本地 ComfyUI 已启用'
                        : localComfy?.enabled
                          ? '本地 ComfyUI 已启用但未填写地址'
                          : '本地 ComfyUI 未启用'
                    }
                    style={{
                      width: 8,
                      height: 8,
                      flexShrink: 0,
                      borderRadius: '50%',
                      background: localReady
                        ? '#52c41a'
                        : localComfy?.enabled
                          ? '#faad14'
                          : 'rgba(255,255,255,0.3)',
                      boxShadow: localReady
                        ? '0 0 0 3px rgba(82,196,26,0.14)'
                        : localComfy?.enabled
                          ? '0 0 0 3px rgba(250,173,20,0.14)'
                          : '0 0 0 3px rgba(255,255,255,0.05)',
                    }}
                  />
                  <span
                    style={{
                      fontSize: 12,
                      color: 'rgba(255,255,255,0.62)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    本地 ComfyUI
                  </span>
                </div>
              </Tooltip>
              <Tooltip title="配置本地 ComfyUI" placement="left">
                <Button
                  type="text"
                  size="small"
                  shape="circle"
                  icon={<SettingOutlined />}
                  aria-label="配置本地 ComfyUI"
                  onClick={() => onOpenSettings('local-comfyui')}
                  data-testid="plugin-sidebar-open-settings"
                  style={{ color: 'rgba(255,255,255,0.62)', flexShrink: 0 }}
                />
              </Tooltip>
            </div>
            {!localReady ? (
              <div
                data-testid="plugin-sidebar-local-warning"
                style={{
                  marginTop: 6,
                  fontSize: 11,
                  lineHeight: 1.6,
                  color: 'rgba(250,173,20,0.88)',
                }}
              >
                {!localComfy
                  ? '尚未配置本地 ComfyUI'
                  : !localComfy.enabled
                    ? '本地 ComfyUI 未启用'
                    : '本地 ComfyUI 未填写地址'}
                ，点击右侧设置按钮完成配置。
              </div>
            ) : null}
          </div>
        ) : null}

        {/* 提示词 */}
        <div style={sectionStyle}>
          <div style={labelStyle}>提示词</div>
          <Input.TextArea
            value={config.prompt}
            onChange={(e) => onChange({ prompt: e.target.value })}
            rows={4}
            placeholder={
              plugin.ui?.promptPlaceholder ||
              (plugin.capability === 'image_edit'
                ? '描述要如何修改图片，例如：把背景换成傍晚的海边，保留人物不变'
                : '具体描述要移除的对象，例如 Remove the watermark at the bottom right.')
            }
            disabled={busy}
            data-testid="plugin-sidebar-prompt"
            style={{ resize: 'vertical' }}
          />
          {plugin.ui?.promptPresets && plugin.ui.promptPresets.length > 0 ? (
            <div style={{ marginTop: 8 }}>
              <div style={{ ...labelStyle, marginBottom: 4 }}>常用提示词</div>
              <div
                data-testid="plugin-sidebar-presets"
                style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}
              >
                {plugin.ui.promptPresets.map((preset) => {
                  const active = config.prompt.trim() === preset.prompt.trim();
                  return (
                    <Button
                      key={preset.label}
                      size="small"
                      type={active ? 'primary' : 'default'}
                      disabled={busy}
                      onClick={() => onChange({ prompt: preset.prompt })}
                      data-testid={`plugin-sidebar-preset-${preset.label}`}
                      aria-pressed={active}
                    >
                      {preset.label}
                    </Button>
                  );
                })}
              </div>
              {hasPromptPresets ? renderRunActions(true) : null}
            </div>
          ) : null}
        </div>

        {/* ComfyUI 高级参数 */}
        {!isLlm && !hideAdvancedParams ? (
          <div style={{ marginTop: 8 }}>
            <Collapse
              ghost
              size="small"
              defaultActiveKey={['params', 'workflow']}
              items={[
                {
                  key: 'params',
                  label: (
                    <span
                      style={{ fontSize: 12, fontWeight: 600, color: 'rgba(255,255,255,0.75)' }}
                    >
                      高级参数 · Checkpoint 与采样
                    </span>
                  ),
                  children: (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <div>
                        <div style={labelStyle}>负向提示词</div>
                        <Input.TextArea
                          value={config.negativePrompt}
                          onChange={(e) => onChange({ negativePrompt: e.target.value })}
                          rows={2}
                          placeholder="不希望出现的元素，例如 watermark, logo, text"
                          disabled={busy}
                          data-testid="plugin-sidebar-negative-prompt"
                        />
                      </div>
                      {plugin.ui?.hideCheckpoint !== true ? (
                        <div>
                          <div style={labelStyle}>Checkpoint</div>
                          <Input
                            value={config.checkpoint}
                            onChange={(e) => onChange({ checkpoint: e.target.value })}
                            placeholder={checkpointPlaceholder}
                            disabled={busy}
                            data-testid="plugin-sidebar-checkpoint"
                          />
                          <div style={{ ...hintStyle, marginTop: 4 }}>
                            留空使用连接默认 Checkpoint 或自动选择第一个 Checkpoint。
                          </div>
                        </div>
                      ) : null}
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                          gap: 8,
                        }}
                      >
                        <div>
                          <div style={labelStyle}>Steps</div>
                          <InputNumber
                            min={1}
                            max={150}
                            step={1}
                            value={config.steps}
                            onChange={(value) => {
                              if (typeof value === 'number' && Number.isFinite(value)) {
                                onChange({ steps: value });
                              }
                            }}
                            disabled={busy}
                            style={{ width: '100%' }}
                            data-testid="plugin-sidebar-steps"
                          />
                        </div>
                        <div>
                          <div style={labelStyle}>CFG</div>
                          <InputNumber
                            min={0}
                            max={30}
                            step={0.5}
                            value={config.cfg}
                            onChange={(value) => {
                              if (typeof value === 'number' && Number.isFinite(value)) {
                                onChange({ cfg: value });
                              }
                            }}
                            disabled={busy}
                            style={{ width: '100%' }}
                            data-testid="plugin-sidebar-cfg"
                          />
                        </div>
                        <div>
                          <div style={labelStyle}>Denoise</div>
                          <InputNumber
                            min={0.01}
                            max={1}
                            step={0.05}
                            value={config.denoise}
                            onChange={(value) => {
                              if (typeof value === 'number' && Number.isFinite(value)) {
                                onChange({ denoise: value });
                              }
                            }}
                            disabled={busy}
                            style={{ width: '100%' }}
                            data-testid="plugin-sidebar-denoise"
                          />
                        </div>
                      </div>
                      <div style={hintStyle}>
                        以上为 ComfyUI 高级参数，仅对本次调整生效；不确定时保持默认值即可。
                      </div>
                    </div>
                  ),
                },
                ...(plugin.supportsWorkflowOverride !== false
                  ? [
                      {
                        key: 'workflow',
                        label: (
                          <span
                            style={{
                              fontSize: 12,
                              fontWeight: 600,
                              color: 'rgba(255,255,255,0.75)',
                            }}
                          >
                            自定义工作流（高级）
                          </span>
                        ),
                        children: (
                          <div>
                            <div style={labelStyle}>ComfyUI API 工作流 JSON</div>
                            <Input.TextArea
                              value={config.workflow}
                              onChange={(e) => onChange({ workflow: e.target.value })}
                              rows={8}
                              placeholder="留空使用插件默认工作流"
                              disabled={busy}
                              spellCheck={false}
                              data-testid="plugin-sidebar-workflow"
                              style={{
                                fontFamily:
                                  'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                                fontSize: 12,
                                resize: 'vertical',
                              }}
                            />
                            <div style={{ ...hintStyle, marginTop: 4 }}>
                              留空使用插件内置工作流；填写后将覆盖默认工作流，需为合法的
                              ComfyUI API 格式 JSON。
                            </div>
                          </div>
                        ),
                      },
                    ]
                  : []),
              ]}
            />
          </div>
        ) : null}

      </div>
    </aside>
  );
};

export default PluginAdjustSidebar;
