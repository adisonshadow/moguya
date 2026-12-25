/**
 * 插件配置 → 详情视图。
 *
 * 在同一 Modal 内由 PluginManagerPanel 切换：版本兼容性、安装信息（模型文件/安装方式/就绪摘要）、
 * 按插件类型的后端与参数配置、Adjust 面板（画布调整条 + 右侧栏）说明及显示开关。
 * 所有输入只更新 draft.pluginSettings[id]；点击底部全局「保存」才持久化。
 */
import React from 'react';
import { Button, Input, InputNumber, Select, Space, Switch, Tag } from 'antd';
import {
  ArrowLeftOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  DesktopOutlined,
  FolderOpenOutlined,
  LayoutOutlined,
  PictureOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  SlidersOutlined,
  ToolOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import type { AISettings, PluginUserConfig } from '@/types/settings';
import type {
  ImagePluginAdjustPanelPart,
  ImagePluginInfo,
} from '@/types/plugins';
import {
  adjustControlLabel,
  capabilityLabel,
  comfyDisplayName,
  formatInstallBytes,
  getLocalComfyuiModelDir,
  getPluginInstallMethods,
  getPluginInstallPendingInfo,
  getPluginInstallSummary,
  getPluginReadiness,
  getPluginTypeColor,
  getPluginTypeDescription,
  getPluginTypeLabel,
  getPluginUserConfig,
  getSelectableComfyConfigs,
  getSelectableLlmModels,
  getSelectedComfyConfig,
  getSelectedLlmModel,
  installWhereColor,
  installWhereLabel,
  isLocalComfyuiDraftUsable,
  isPluginEnabled,
  llmDisplayName,
  normalizeLocalComfyui,
  protocolLabel,
  testIdAttrs,
} from './settingsUtils';
import type { PluginReadinessState } from './settingsUtils';
import { settingsStyles as S } from './settingsStyles';
import { SettingsCallout } from './SettingsCallout';
import PluginInstallPanel from './PluginInstallPanel';
import { describeHardwareFitBadge } from '@/utils/hardwareFit';

const TAG_STYLE: React.CSSProperties = { marginInlineEnd: 0 };

const STATUS_COLORS: Record<PluginReadinessState, string> = {
  incompatible: 'error',
  disabled: 'default',
  'not-ready': 'warning',
  ready: 'success',
};

const STATUS_ICONS: Record<PluginReadinessState, React.ReactNode> = {
  incompatible: <CloseCircleOutlined />,
  disabled: <CloseCircleOutlined />,
  'not-ready': <WarningOutlined />,
  ready: <CheckCircleOutlined />,
};

export interface PluginDetailViewProps {
  plugin: ImagePluginInfo;
  draft: AISettings;
  onBack: () => void;
  onUpdateConfig: (patch: Partial<PluginUserConfig>) => void;
  onGoToTab: (tab: 'general' | 'local-comfyui') => void;
  /** 安装状态变化（安装完成/检查到已安装）后，通知上层重新拉取插件列表。 */
  onPluginsChanged?: () => void;
}

const SectionHead: React.FC<{
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
}> = ({ icon, title, subtitle }) => (
  <div style={S.detailSectionHeader}>
    <span style={S.detailSectionIcon}>{icon}</span>
    <div style={{ minWidth: 0 }}>
      <div style={S.detailSectionTitle}>{title}</div>
      {subtitle ? <div style={S.detailSectionSub}>{subtitle}</div> : null}
    </div>
  </div>
);

const AdjustPartCard: React.FC<{
  part: ImagePluginAdjustPanelPart | undefined;
  fallbackTitle: string;
  icon: React.ReactNode;
  testId: string;
}> = ({ part, fallbackTitle, icon, testId }) => {
  const controls = Array.isArray(part?.controls) ? part.controls : [];
  return (
    <div style={S.adjustCard} data-testid={testId}>
      <div style={S.adjustCardHeader}>
        <span style={{ color: '#8cc8ff', fontSize: 13, display: 'inline-flex' }}>{icon}</span>
        <span style={S.adjustCardTitle}>{part?.title || fallbackTitle}</span>
      </div>
      <div style={S.adjustCardDesc}>
        {part?.description
          ? part.description
          : part
            ? '（插件未提供该区域的说明）'
            : `插件未声明${fallbackTitle}。`}
      </div>
      {controls.length > 0 ? (
        <div style={S.controlTagWrap}>
          {controls.map((key, index) => (
            <Tag
              key={`${key}-${index}`}
              color="blue"
              variant="outlined"
              style={TAG_STYLE}
            >
              {adjustControlLabel(key)}
            </Tag>
          ))}
        </div>
      ) : null}
    </div>
  );
};

export const PluginDetailView: React.FC<PluginDetailViewProps> = ({
  plugin,
  draft,
  onBack,
  onUpdateConfig,
  onGoToTab,
  onPluginsChanged,
}) => {
  const pc = getPluginUserConfig(plugin.id, draft);
  const readiness = getPluginReadiness(plugin, draft);
  const installSummary = getPluginInstallSummary(plugin, draft);
  const installPendingInfo = getPluginInstallPendingInfo(plugin);
  const compatibility = plugin.compatibility ?? {
    range: '*',
    supported: false,
    currentAppVersion: '',
  };
  const compatible = compatibility.supported === true;
  const enabled = isPluginEnabled(plugin, draft);
  const switchChecked = compatible && enabled;

  const currentVersion =
    compatibility.currentAppVersion ||
    (typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '') ||
    '未知';

  const isComfyType = plugin.type === 'comfyui' || plugin.type === 'local-comfyui';
  /** Qwen 等固定 6 步工作流的插件：不接受负向提示词/Checkpoint/Steps/CFG/Denoise/自定义工作流覆盖。 */
  const hideAdvancedParams = plugin.ui?.hideAdvancedParams === true;
  const local = normalizeLocalComfyui(draft.localComfyui);
  const localUsable = isLocalComfyuiDraftUsable(local);
  const localModelDir = getLocalComfyuiModelDir(local);

  const llmOptions = getSelectableLlmModels(plugin, draft);
  const comfyOptions = getSelectableComfyConfigs(draft);
  const selectedLlm = getSelectedLlmModel(plugin, draft);
  const selectedComfy = getSelectedComfyConfig(plugin, draft);

  const llmValue =
    pc.llmModelId && llmOptions.some((model) => model.id === pc.llmModelId)
      ? pc.llmModelId
      : undefined;
  const comfyValue =
    pc.comfyuiConfigId && comfyOptions.some((config) => config.id === pc.comfyuiConfigId)
      ? pc.comfyuiConfigId
      : undefined;
  const staleLlmSelection = Boolean(pc.llmModelId) && !llmValue;
  const staleComfySelection = Boolean(pc.comfyuiConfigId) && !comfyValue;

  const declaredCapabilities =
    plugin.compatibleModelCapabilities?.length > 0
      ? plugin.compatibleModelCapabilities
      : plugin.capability
        ? [plugin.capability]
        : [];
  const capabilityText =
    declaredCapabilities.length > 0
      ? declaredCapabilities.map((key) => `「${capabilityLabel(key)}」`).join('、')
      : '（插件未声明兼容能力）';

  const defaultCheckpointPlaceholder =
    plugin.type === 'comfyui'
      ? selectedComfy?.defaultCheckpoint?.trim() || '留空自动选择'
      : plugin.type === 'local-comfyui'
        ? local.defaultCheckpoint?.trim() || '留空自动选择'
        : '';

  const stepsValue =
    typeof pc.steps === 'number' && Number.isFinite(pc.steps)
      ? pc.steps
      : plugin.defaults?.steps ?? 24;
  const cfgValue =
    typeof pc.cfg === 'number' && Number.isFinite(pc.cfg)
      ? pc.cfg
      : plugin.defaults?.cfg ?? 7;
  const denoiseValue =
    typeof pc.denoise === 'number' && Number.isFinite(pc.denoise)
      ? pc.denoise
      : plugin.defaults?.denoise ?? 1;
  const brushSizeValue =
    typeof pc.brushSize === 'number' && Number.isFinite(pc.brushSize)
      ? pc.brushSize
      : plugin.defaults?.brushSize ?? 40;

  const workflowText = (pc.workflow ?? '').trim();
  let workflowError = '';
  if (workflowText) {
    try {
      JSON.parse(workflowText);
    } catch {
      workflowError = '工作流不是合法的 JSON；保存后执行会失败。请修正，或留空使用插件内置默认工作流。';
    }
  }

  const installMethods = getPluginInstallMethods(plugin);
  const modelFiles = plugin.install?.models ?? [];
  const customNodePacks = plugin.install?.customNodes ?? [];
  const customNodeFileCount = customNodePacks.reduce(
    (sum, pack) => sum + (Array.isArray(pack.files) ? pack.files.length : 0),
    0,
  );
  const hasCustomNodes = customNodeFileCount > 0;
  const installNoun = hasCustomNodes ? '模型/工作流/自定义节点' : '模型/工作流';
  const installNotes = plugin.install?.notes ?? [];
  const promptPlaceholder = plugin.defaults?.prompt || '留空使用插件内置默认提示词';
  const negativePromptPlaceholder =
    plugin.defaults?.negativePrompt || '留空使用插件内置默认负向提示词';
  const workflowPlaceholder =
    plugin.workflowTemplate ||
    '（该插件未提供默认工作流；可在此粘贴自定义 ComfyUI API 工作流 JSON）';

  const compatibilityReason =
    compatibility.reason || '当前宿主版本不在插件声明的支持范围内';

  return (
    <div data-testid={`plugin-detail-${plugin.id}`}>
      <div style={S.detailBackRow}>
        <Button
          size="small"
          icon={<ArrowLeftOutlined />}
          onClick={onBack}
          data-testid="plugin-back-to-list"
        >
          返回插件列表
        </Button>
      </div>

      {/* ---------- 头部：名称 / 版本 / 类型 / 启用 / 状态 ---------- */}
      <div style={S.detailHeader} data-testid="plugin-detail-header">
        <div style={S.detailHeaderMain}>
          <div style={S.detailTitleRow}>
            <span style={S.detailTitle}>{plugin.name}</span>
            <Tag variant="filled" style={TAG_STYLE} data-testid="plugin-detail-version">
              v{plugin.version}
            </Tag>
            <Tag
              color={getPluginTypeColor(plugin.type)}
              variant="filled"
              style={TAG_STYLE}
              data-testid="plugin-detail-type"
            >
              {getPluginTypeLabel(plugin.type)}
            </Tag>
            <Tag
              color="blue"
              variant="filled"
              style={TAG_STYLE}
              data-testid="plugin-detail-capability"
            >
              {plugin.capabilityLabel || capabilityLabel(plugin.capability)}
            </Tag>
          </div>
          <div style={S.detailMetaRow}>
            <Tag
              color={compatible ? 'success' : 'error'}
              variant="filled"
              icon={compatible ? <CheckCircleOutlined /> : <CloseCircleOutlined />}
              style={TAG_STYLE}
              data-testid="plugin-detail-compatibility-tag"
            >
              {compatible ? `兼容 · ${compatibility.range}` : '版本不兼容'}
            </Tag>
            <Tag
              color={STATUS_COLORS[readiness.state]}
              variant="filled"
              icon={STATUS_ICONS[readiness.state]}
              style={TAG_STYLE}
              data-testid="plugin-detail-status"
            >
              {readiness.label}
            </Tag>
            {!compatible ? (
              <span style={S.errorText}>与当前宿主版本不兼容，无法启用或运行</span>
            ) : !enabled ? (
              <span style={S.hint}>插件已禁用；启用开关在右上角</span>
            ) : null}
          </div>
          <div style={{ ...S.pluginDescription, marginTop: 8 }}>
            {plugin.description || '（该插件未提供描述）'}
          </div>
          <div style={{ ...S.hint, marginTop: 6 }}>
            类型：{getPluginTypeLabel(plugin.type)} — {getPluginTypeDescription(plugin.type)}
          </div>
        </div>
        <div style={S.detailHeaderSide}>
          {installPendingInfo.pending ? (
            <span style={S.hint} data-testid="plugin-detail-install-first-hint">
              安装完成后可启用
            </span>
          ) : (
            <div style={S.pluginEnable}>
              <span style={S.pluginEnableLabel}>启用</span>
              {/* 外层挂 plugin-enable-${id} 便于与列表卡片使用同一选择器点击；Switch 本身为 plugin-detail-enable */}
              <span
                data-testid={`plugin-enable-${plugin.id}`}
                style={{ display: 'inline-flex', alignItems: 'center' }}
              >
                <Switch
                  {...testIdAttrs('plugin-detail-enable')}
                  checked={switchChecked}
                  disabled={!compatible}
                  onChange={(checked) => onUpdateConfig({ enabled: checked })}
                  title={
                    compatible
                      ? '启用 / 禁用该插件；仅修改草稿，点击底部「保存」后生效'
                      : '与当前宿主版本不兼容，无法启用'
                  }
                />
              </span>
            </div>
          )}
        </div>
      </div>

      {!compatible ? (
        <SettingsCallout
          tone="error"
          testId="plugin-detail-incompat-reason"
          style={{ marginTop: 12 }}
          title="版本不兼容，无法启用或运行"
          icon={<WarningOutlined />}
        >
          {compatibilityReason}。当前宿主版本 {currentVersion}，插件支持范围{' '}
          <code style={S.codeText}>{compatibility.range}</code>。请更新插件或更换兼容的宿主版本后再试。
        </SettingsCallout>
      ) : null}

      {/* ---------- 版本兼容性 ---------- */}
      <div style={S.detailSection} data-testid="plugin-detail-compatibility">
        <SectionHead
          icon={<SafetyCertificateOutlined />}
          title="版本兼容性"
          subtitle="由宿主按插件 manifest.engines 计算；不兼容时插件无法启用或运行。"
        />
        <div style={S.detailCard}>
          <div style={S.kvGrid}>
            <span style={S.kvKey}>当前宿主版本</span>
            <span style={S.kvValue} data-testid="plugin-detail-current-version">
              v{currentVersion}
            </span>
            <span style={S.kvKey}>插件支持范围</span>
            <span style={S.kvValue} data-testid="plugin-detail-range">
              <code style={S.codeText}>{compatibility.range || '*'}</code>
            </span>
            <span style={S.kvKey}>兼容状态</span>
            <span style={S.kvValue}>
              <Tag
                color={compatible ? 'success' : 'error'}
                variant="filled"
                style={TAG_STYLE}
              >
                {compatible ? '兼容' : '不兼容'}
              </Tag>
              {compatible
                ? ' 当前宿主版本在支持范围内，可启用并运行。'
                : ` 无法启用或运行：${compatibilityReason}`}
            </span>
            {compatibility.pluginApiVersion !== undefined ? (
              <>
                <span style={S.kvKey}>插件 API</span>
                <span style={S.kvValue}>
                  v{compatibility.pluginApiVersion}
                  {compatibility.pluginApiSupported === false
                    ? '（当前宿主不支持）'
                    : '（支持）'}
                </span>
              </>
            ) : null}
          </div>
        </div>
      </div>

      {/* ---------- 量化版本 / 显存适配 ---------- */}
      <div style={S.detailSection} data-testid="plugin-detail-hardware">
        <SectionHead
          icon={<DesktopOutlined />}
          title="量化版本与显存适配"
          subtitle="插件固定使用下方声明的量化/精度版本；显存数字为驱动上报的估算与运行指导值，显存不足时安装前需要确认。"
        />
        <div style={S.detailCard}>
          {plugin.hardware || plugin.hardwareFit ? (
            <div style={S.kvGrid}>
              <span style={S.kvKey}>量化 / 精度</span>
              <span style={S.kvValue} data-testid="plugin-detail-hardware-label">
                {plugin.hardware?.label || plugin.hardware?.quantization || '未声明'}
              </span>
              <span style={S.kvKey}>最低显存</span>
              <span style={S.kvValue} data-testid="plugin-detail-hardware-min">
                {plugin.hardware?.minVramGb ? `≥ ${plugin.hardware.minVramGb} GB` : '未声明'}
              </span>
              <span style={S.kvKey}>推荐显存</span>
              <span style={S.kvValue} data-testid="plugin-detail-hardware-recommended">
                {plugin.hardware?.recommendedVramGb
                  ? `≥ ${plugin.hardware.recommendedVramGb} GB`
                  : '未声明'}
              </span>
              <span style={S.kvKey}>本机适配</span>
              <span style={S.kvValue} data-testid="plugin-detail-hardware-fit">
                {(() => {
                  const badge = describeHardwareFitBadge(plugin.hardwareFit);
                  return badge ? (
                    <Tag
                      color={badge.color}
                      variant="filled"
                      style={TAG_STYLE}
                      data-hardware-status={badge.status}
                    >
                      {badge.label}
                    </Tag>
                  ) : (
                    <Tag variant="filled" style={TAG_STYLE}>
                      未知
                    </Tag>
                  );
                })()}
                {plugin.hardwareFit?.message ? (
                  <span style={{ display: 'block', marginTop: 4, ...S.hint }}>
                    {plugin.hardwareFit.message}
                  </span>
                ) : null}
              </span>
              {plugin.hardware?.notes ? (
                <>
                  <span style={S.kvKey}>说明</span>
                  <span style={S.kvValue} data-testid="plugin-detail-hardware-notes">
                    {plugin.hardware.notes}
                  </span>
                </>
              ) : null}
            </div>
          ) : (
            <div style={S.mutedText} data-testid="plugin-detail-hardware-empty">
              该插件未声明量化版本与显存需求，无法确认是否与当前显卡匹配。
            </div>
          )}
        </div>
      </div>

      {/* ---------- 安装信息 ---------- */}
      <div style={S.detailSection} data-testid="plugin-detail-install">
        <SectionHead
          icon={<ToolOutlined />}
          title="安装信息"
          subtitle={`${
            hasCustomNodes ? '模型文件、自定义节点、安装方式' : '模型文件、安装方式'
          }与当前安装/就绪情况。可在下方「插件安装检查」中检查${installNoun}是否齐全，确认后下载安装缺失文件；不会自动启动 ComfyUI。`}
        />
        <div style={S.detailCard}>
          <div style={S.installSummaryBox} data-testid="plugin-install-summary">
            <div style={S.installSummaryLine}>{installSummary.summaryLine}</div>
            <div style={S.kvGrid}>
              <span style={S.kvKey}>插件代码</span>
              <span style={S.kvValue}>
                已安装（<code style={S.codeText}>plugins/{plugin.id}/</code>）
              </span>
              <span style={S.kvKey}>后端</span>
              <span style={S.kvValue} data-testid="plugin-install-backend">
                {installSummary.backendText}
              </span>
              <span style={S.kvKey}>模型文件</span>
              <span style={S.kvValue} data-testid="plugin-install-models">
                {installSummary.modelText}
              </span>
              <span style={S.kvKey}>就绪状态</span>
              <span style={S.kvValue}>
                <Tag
                  color={STATUS_COLORS[installSummary.state]}
                  variant="filled"
                  icon={STATUS_ICONS[installSummary.state]}
                  style={TAG_STYLE}
                >
                  {installSummary.stateLabel}
                </Tag>
              </span>
            </div>
            {installSummary.state === 'not-ready' ? (
              <div style={{ ...S.warnText, marginTop: 8 }}>
                {installPendingInfo.pending
                  ? `该插件所需${installNoun}尚未安装完整；请在上方「插件安装检查」中确认并下载安装，或按安装方式手动准备。`
                  : '该插件还缺少可用后端，请到「配置」区选择或前往对应页签完成配置。'}
              </div>
            ) : null}
            {installSummary.state === 'disabled' ? (
              <div style={{ ...S.mutedText, marginTop: 8 }}>
                该插件已被禁用；启用后可运行。当前安装信息与配置会保留。
              </div>
            ) : null}
          </div>

          {/* 本地 ComfyUI 插件：检查安装 → 缺失清单 → 确认后下载安装 → 进度 → 成功刷新 */}
          <PluginInstallPanel
            key={plugin.id}
            plugin={plugin}
            onGoToTab={onGoToTab}
            onPluginsChanged={onPluginsChanged}
          />

          <div style={S.subSection}>
            <div style={S.detailSubTitle}>
              <FolderOpenOutlined style={{ marginRight: 6 }} />
              模型文件
            </div>
            {modelFiles.length === 0 ? (
              <div style={S.mutedText} data-testid="plugin-install-no-models">
                无需本地模型文件
              </div>
            ) : (
              modelFiles.map((model, index) => (
                <div
                  key={`${model.id ?? 'model'}-${index}`}
                  style={S.listItem}
                  data-testid={`plugin-install-model-${index}`}
                >
                  <div style={S.listItemTitle}>
                    <span>{model.name}</span>
                    <Tag
                      color={model.required === false ? 'default' : 'warning'}
                      variant="filled"
                      style={TAG_STYLE}
                    >
                      {model.required === false ? '可选' : '必需'}
                    </Tag>
                  </div>
                  {model.location ? (
                    <div style={S.listItemMeta}>
                      放置位置：<code style={S.codeText}>{model.location}</code>
                    </div>
                  ) : null}
                  {model.note ? <div style={S.listItemNote}>{model.note}</div> : null}
                </div>
              ))
            )}
          </div>

          {customNodePacks.length > 0 ? (
            <div style={S.subSection} data-testid="plugin-install-custom-nodes">
              <div style={S.detailSubTitle}>
                <FolderOpenOutlined style={{ marginRight: 6 }} />
                自定义节点（{customNodePacks.length} 个节点包 · {customNodeFileCount} 个文件）
              </div>
              {customNodePacks.map((pack, packIndex) => {
                const files = Array.isArray(pack.files) ? pack.files : [];
                return (
                  <div
                    key={`${pack.id || 'node-pack'}-${packIndex}`}
                    style={S.listItem}
                    data-testid={`plugin-install-custom-node-${packIndex}`}
                  >
                    <div style={S.listItemTitle}>
                      <span>{pack.name || pack.id}</span>
                      <Tag color="warning" variant="filled" style={TAG_STYLE}>
                        自定义节点
                      </Tag>
                    </div>
                    <div style={S.listItemMeta}>
                      目标目录：<code style={S.codeText}>{pack.target}</code>
                    </div>
                    {pack.repo ? (
                      <div style={S.listItemMeta}>
                        来源仓库：
                        <code style={S.codeText}>
                          {pack.repo}
                          {pack.commit ? ` @ ${pack.commit}` : ''}
                        </code>
                      </div>
                    ) : pack.commit ? (
                      <div style={S.listItemMeta}>
                        固定提交：<code style={S.codeText}>{pack.commit}</code>
                      </div>
                    ) : null}
                    {pack.note ? <div style={S.listItemNote}>{pack.note}</div> : null}
                    <ul style={S.bulletsList}>
                      {files.map((file, fileIndex) => (
                        <li
                          key={`${file.id || file.path || 'file'}-${fileIndex}`}
                          data-testid={`plugin-install-custom-node-file-${packIndex}-${fileIndex}`}
                        >
                          <code style={S.codeText}>{file.path || file.name}</code>
                          {Number(file.sizeBytes) > 0
                            ? ` · ${formatInstallBytes(Number(file.sizeBytes))}`
                            : ''}
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })}
            </div>
          ) : null}

          <div style={S.subSection}>
            <div style={S.detailSubTitle}>
              <ToolOutlined style={{ marginRight: 6 }} />
              安装方式
            </div>
            {installMethods.length === 0 ? (
              <div style={S.mutedText} data-testid="plugin-install-no-methods">
                该插件未声明安装方式。
              </div>
            ) : (
              installMethods.map((method, index) => (
                <div
                  key={`${method.id || 'method'}-${index}`}
                  style={S.listItem}
                  data-testid={`plugin-install-method-${index}`}
                >
                  <div style={S.listItemTitle}>
                    <span>{method.label}</span>
                    {method.where ? (
                      <Tag
                        color={installWhereColor(method.where)}
                        variant="filled"
                        style={TAG_STYLE}
                      >
                        {installWhereLabel(method.where)}
                      </Tag>
                    ) : null}
                  </div>
                  {method.description ? (
                    <div style={S.listItemMeta}>{method.description}</div>
                  ) : null}
                  {Array.isArray(method.steps) && method.steps.length > 0 ? (
                    <ol style={S.stepsList}>
                      {method.steps.map((step, stepIndex) => (
                        <li key={stepIndex}>{step}</li>
                      ))}
                    </ol>
                  ) : null}
                </div>
              ))
            )}
          </div>

          {installNotes.length > 0 ? (
            <div style={S.subSection}>
              <div style={S.detailSubTitle}>说明</div>
              <ul style={S.bulletsList}>
                {installNotes.map((note, index) => (
                  <li key={index}>{note}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <div style={{ ...S.mutedText, marginTop: 12 }}>
            {hasCustomNodes
              ? '安装器只会在你确认后下载缺失的模型与自定义节点文件并复制工作流，不会启动或重启 ComfyUI；未提供自动安装计划或自动下载失败时，请按上方「安装方式」手动准备文件后点击「检查安装」。'
              : '安装器只会在你确认后下载缺失的模型并复制工作流，不会启动或重启 ComfyUI；未提供自动安装计划或自动下载失败时，请按上方「安装方式」手动准备文件后点击「检查安装」。'}
          </div>
        </div>
      </div>

      {/* ---------- 配置 ---------- */}
      <div style={S.detailSection} data-testid="plugin-detail-config">
        <SectionHead
          icon={<SettingOutlined />}
          title="配置"
          subtitle={
            hideAdvancedParams
              ? '按插件类型选择后端，并设置默认提示词与默认行为；该插件的 ComfyUI 高级参数由内置固定工作流决定，无需在此配置。修改在点击底部「保存」后生效。'
              : '按插件类型选择后端，并设置默认提示词、默认行为与 ComfyUI 参数；留空项使用插件默认值。修改在点击底部「保存」后生效。'
          }
        />

        <div style={S.formBlock}>
          {/* 后端选择：按插件固定类型 */}
          {plugin.type === 'llm' ? (
            <div data-testid="plugin-config-backend">
              <div style={S.detailSubTitle}>大模型 API（后端）</div>
              {llmOptions.length === 0 ? (
                <SettingsCallout
                  tone="warning"
                  testId="plugin-config-no-llm"
                  title="没有可用的大模型 API"
                  icon={<WarningOutlined />}
                  actions={
                    <Button
                      size="small"
                      type="primary"
                      onClick={() => onGoToTab('general')}
                      data-testid="plugin-go-general"
                    >
                      去通用配置管理大模型 API
                    </Button>
                  }
                >
                  请到「通用配置 → 大模型 API」添加 OpenAI 兼容配置，勾选本插件兼容的能力：
                  {capabilityText}，并填写 API 地址、模型名称与 API Key（本地服务可留空）；保存后回到本页选择。
                </SettingsCallout>
              ) : (
                <>
                  <Select
                    {...testIdAttrs('plugin-config-llm-model')}
                    value={llmValue}
                    onChange={(value) =>
                      onUpdateConfig({
                        llmModelId: typeof value === 'string' ? value : undefined,
                      })
                    }
                    options={llmOptions.map((model) => ({
                      value: model.id,
                      label: `${llmDisplayName(model)} · ${protocolLabel(model.protocol)}`,
                    }))}
                    placeholder="未指定时自动使用第一个匹配的大模型 API"
                    allowClear
                    style={{ width: '100%' }}
                  />
                  <span style={{ ...S.hint, display: 'block', marginTop: 5 }}>
                    仅列出能力匹配（{capabilityText}）且必填项完整的大模型 API；未选择时由插件自动选择第一个匹配项。
                    {selectedLlm ? ` 当前选择：${llmDisplayName(selectedLlm)}。` : ''}
                  </span>
                  {staleLlmSelection ? (
                    <span
                      style={{ ...S.warnText, display: 'block', marginTop: 4 }}
                      data-testid="plugin-config-llm-stale"
                    >
                      已选择的大模型 API 当前不可用（能力不匹配、配置不完整或已删除），请重新选择或留空。
                    </span>
                  ) : null}
                </>
              )}
            </div>
          ) : null}

          {plugin.type === 'comfyui' ? (
            <div data-testid="plugin-config-backend">
              <div style={S.detailSubTitle}>ComfyUI 连接（远程 / 其他，后端）</div>
              {comfyOptions.length === 0 ? (
                <SettingsCallout
                  tone="warning"
                  testId="plugin-config-no-comfyui"
                  title="没有可用的远程 / 其他 ComfyUI 连接"
                  icon={<WarningOutlined />}
                  actions={
                    <Button
                      size="small"
                      type="primary"
                      onClick={() => onGoToTab('general')}
                      data-testid="plugin-go-general"
                    >
                      去通用配置管理 ComfyUI 连接
                    </Button>
                  }
                >
                  请到「通用配置 → ComfyUI 连接（远程 / 其他）」添加连接，填写服务地址并启用；如果 ComfyUI
                  运行在本机，请改用「本地 ComfyUI」类型插件，并在「本地 ComfyUI」页签配置本机实例。
                </SettingsCallout>
              ) : (
                <>
                  <Select
                    {...testIdAttrs('plugin-config-comfyui-connection')}
                    value={comfyValue}
                    onChange={(value) =>
                      onUpdateConfig({
                        comfyuiConfigId: typeof value === 'string' ? value : undefined,
                      })
                    }
                    options={comfyOptions.map((config) => ({
                      value: config.id,
                      label: comfyDisplayName(config),
                    }))}
                    placeholder="未指定时自动使用第一个可用连接"
                    allowClear
                    style={{ width: '100%' }}
                  />
                  <span style={{ ...S.hint, display: 'block', marginTop: 5 }}>
                    仅列出已启用且填写了地址的远程 / 其他 ComfyUI 连接；未选择时由插件自动选择第一个可用连接。
                    {selectedComfy
                      ? ` 当前选择：${comfyDisplayName(selectedComfy)}（${selectedComfy.baseUrl}）。`
                      : ''}
                  </span>
                  {staleComfySelection ? (
                    <span
                      style={{ ...S.warnText, display: 'block', marginTop: 4 }}
                      data-testid="plugin-config-comfyui-stale"
                    >
                      已选择的 ComfyUI 连接当前不可用（已停用、未填写地址或已删除），请重新选择或留空。
                    </span>
                  ) : null}
                </>
              )}
            </div>
          ) : null}

          {plugin.type === 'local-comfyui' ? (
            <div data-testid="plugin-config-backend">
              <div style={S.detailSubTitle}>本地 ComfyUI（单实例后端）</div>
              <div style={S.installSummaryBox} data-testid="plugin-config-local-summary">
                <div style={S.kvGrid}>
                  <span style={S.kvKey}>启用状态</span>
                  <span style={S.kvValue}>
                    <Tag
                      color={local.enabled ? 'green' : 'default'}
                      variant="filled"
                      style={TAG_STYLE}
                    >
                      {local.enabled ? '已启用' : '未启用'}
                    </Tag>
                  </span>
                  <span style={S.kvKey}>地址</span>
                  <span style={S.kvValue}>
                    {local.baseUrl?.trim() ? (
                      <code style={S.codeText}>{local.baseUrl.trim()}</code>
                    ) : (
                      '未填写'
                    )}
                  </span>
                  <span style={S.kvKey}>默认 Checkpoint</span>
                  <span style={S.kvValue}>
                    {local.defaultCheckpoint?.trim() || '留空自动选择'}
                  </span>
                  <span style={S.kvKey}>模型目录提示</span>
                  <span style={S.kvValue}>
                    <code style={S.codeText}>{localModelDir}</code>
                  </span>
                </div>
              </div>
              {!localUsable ? (
                <SettingsCallout
                  tone="warning"
                  testId="plugin-config-local-unavailable"
                  style={{ marginTop: 10 }}
                  title="本地 ComfyUI 尚未就绪"
                  icon={<WarningOutlined />}
                  actions={
                    <Button
                      size="small"
                      type="primary"
                      onClick={() => onGoToTab('local-comfyui')}
                      data-testid="plugin-go-local-comfyui"
                    >
                      去本地 ComfyUI 配置
                    </Button>
                  }
                >
                  {local.enabled !== true
                    ? '本地 ComfyUI 当前未启用。'
                    : '本地 ComfyUI 已启用但尚未填写地址。'}
                  请到「本地 ComfyUI」页签填写地址并启用（必要时测试连接）；保存后本插件即可使用。
                </SettingsCallout>
              ) : (
                <div style={{ ...S.hint, marginTop: 8 }}>
                  本地 ComfyUI 已启用并填写地址，可供本插件使用；可在「本地 ComfyUI」页签测试连接并设置默认
                  Checkpoint，本插件无需单独选择后端。
                </div>
              )}
            </div>
          ) : null}

          {/* 通用：提示词 / 画笔 */}
          <div style={{ marginTop: 16 }}>
            <div style={S.detailSubTitle}>提示词与默认行为</div>
            <div style={S.field}>
              <span style={S.label}>
                默认提示词
                <span style={S.labelHint}>留空使用插件内置默认提示词</span>
              </span>
              <Input.TextArea
                value={pc.prompt ?? ''}
                onChange={(e) => onUpdateConfig({ prompt: e.target.value })}
                placeholder={promptPlaceholder}
                autoSize={{ minRows: 3, maxRows: 9 }}
                data-testid="plugin-config-prompt"
              />
              <span style={S.hint}>
                占位文字即插件 manifest 中的默认提示词；填写后将作为右侧栏/执行时的默认提示词。
              </span>
            </div>

            <div style={{ marginTop: 12 }}>
              <div style={S.field}>
                <span style={S.label}>
                  画笔默认大小
                  <span style={S.labelHint}>8–120 px</span>
                </span>
                <InputNumber
                  {...testIdAttrs('plugin-config-brush-size')}
                  value={brushSizeValue}
                  min={8}
                  max={120}
                  step={1}
                  precision={0}
                  suffix="px"
                  onChange={(value) =>
                    onUpdateConfig({
                      brushSize: typeof value === 'number' ? value : undefined,
                    })
                  }
                  style={S.numberField}
                />
                <span style={S.hint}>
                  画布调整条 / 遮罩笔刷的默认大小；默认 {plugin.defaults?.brushSize ?? 40}。范围 8–120。
                </span>
              </div>
            </div>
          </div>

          {/* ComfyUI 类型追加参数；hideAdvancedParams=true 时由插件固定工作流参数，全部隐藏 */}
          {isComfyType && hideAdvancedParams ? (
            <div style={{ marginTop: 16 }} data-testid="plugin-config-advanced-hidden">
              <div style={S.detailSubTitle}>ComfyUI 参数与工作流</div>
              <div style={{ ...S.hint, lineHeight: 1.75 }}>
                该插件使用内置固定工作流
                {typeof plugin.defaults?.steps === 'number'
                  ? `（${plugin.defaults.steps} 步）`
                  : ''}
                ，负向提示词、Checkpoint、Steps、CFG、Denoise 与自定义工作流均由插件固定，不在此处提供；只需填写上方提示词与画笔默认大小即可。处理结果固定缩回原图尺寸。
              </div>
            </div>
          ) : null}

          {isComfyType && !hideAdvancedParams ? (
            <div style={{ marginTop: 16 }} data-testid="plugin-config-comfy-extra">
              <div style={S.detailSubTitle}>ComfyUI 参数与工作流</div>

              <div style={S.field}>
                <span style={S.label}>
                  负向提示词
                  <span style={S.labelHint}>留空使用默认</span>
                </span>
                <Input.TextArea
                  value={pc.negativePrompt ?? ''}
                  onChange={(e) => onUpdateConfig({ negativePrompt: e.target.value })}
                  placeholder={negativePromptPlaceholder}
                  autoSize={{ minRows: 2, maxRows: 6 }}
                  data-testid="plugin-config-negative-prompt"
                />
                <span style={S.hint}>
                  占位文字为插件默认负向提示词；填写后覆盖默认值（仅 ComfyUI 类型插件使用）。
                </span>
              </div>

              <div style={{ ...S.grid2, marginTop: 12 }}>
                {plugin.ui?.hideCheckpoint !== true ? (
                  <div style={S.fieldFull}>
                    <span style={S.label}>
                      Checkpoint 覆盖
                      <span style={S.labelHint}>留空使用连接默认或自动选择</span>
                    </span>
                    <Input
                      value={pc.checkpoint ?? ''}
                      onChange={(e) => onUpdateConfig({ checkpoint: e.target.value })}
                      placeholder={defaultCheckpointPlaceholder}
                      data-testid="plugin-config-checkpoint"
                    />
                    <span style={S.hint}>
                      {plugin.type === 'local-comfyui'
                        ? '留空时使用「本地 ComfyUI」配置的默认 Checkpoint；仍未填写则自动选择第一个。'
                        : '留空时使用所选 ComfyUI 连接的默认 Checkpoint；未填写则自动选择第一个。'}
                    </span>
                  </div>
                ) : null}

                <div style={S.field}>
                  <span style={S.label}>
                    Steps
                    <span style={S.labelHint}>采样步数</span>
                  </span>
                  <InputNumber
                    {...testIdAttrs('plugin-config-steps')}
                    value={stepsValue}
                    min={1}
                    max={150}
                    step={1}
                    precision={0}
                    onChange={(value) =>
                      onUpdateConfig({
                        steps: typeof value === 'number' ? value : undefined,
                      })
                    }
                    style={{ width: '100%' }}
                  />
                  <span style={S.hint}>
                    默认 {plugin.defaults?.steps ?? 24}；留空/清除使用默认值。
                  </span>
                </div>

                <div style={S.field}>
                  <span style={S.label}>
                    CFG
                    <span style={S.labelHint}>提示词引导系数</span>
                  </span>
                  <InputNumber
                    {...testIdAttrs('plugin-config-cfg')}
                    value={cfgValue}
                    min={1}
                    max={30}
                    step={0.5}
                    onChange={(value) =>
                      onUpdateConfig({
                        cfg: typeof value === 'number' ? value : undefined,
                      })
                    }
                    style={{ width: '100%' }}
                  />
                  <span style={S.hint}>
                    默认 {plugin.defaults?.cfg ?? 7}；留空/清除使用默认值。
                  </span>
                </div>

                <div style={S.field}>
                  <span style={S.label}>
                    Denoise
                    <span style={S.labelHint}>重绘幅度</span>
                  </span>
                  <InputNumber
                    {...testIdAttrs('plugin-config-denoise')}
                    value={denoiseValue}
                    min={0}
                    max={1}
                    step={0.05}
                    onChange={(value) =>
                      onUpdateConfig({
                        denoise: typeof value === 'number' ? value : undefined,
                      })
                    }
                    style={{ width: '100%' }}
                  />
                  <span style={S.hint}>
                    默认 {plugin.defaults?.denoise ?? 1}；留空/清除使用默认值。
                  </span>
                </div>
              </div>

              {plugin.supportsWorkflowOverride !== false ? (
                <div style={{ ...S.field, marginTop: 12 }}>
                  <span style={S.label}>
                    工作流 JSON
                    <span style={S.labelHint}>留空使用插件内置默认工作流</span>
                  </span>
                  <Input.TextArea
                    value={pc.workflow ?? ''}
                    onChange={(e) => onUpdateConfig({ workflow: e.target.value })}
                    placeholder={workflowPlaceholder}
                    autoSize={{ minRows: 6, maxRows: 18 }}
                    spellCheck={false}
                    style={{
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                      fontSize: 11.5,
                      lineHeight: 1.6,
                    }}
                    data-testid="plugin-config-workflow"
                  />
                  {workflowError ? (
                    <span
                      style={S.errorText}
                      data-testid="plugin-config-workflow-warning"
                    >
                      {workflowError}
                    </span>
                  ) : (
                    <span style={S.hint}>
                      占位文字为插件内置默认工作流（ComfyUI API 格式 JSON）；填写后覆盖默认工作流。留空即用默认。
                    </span>
                  )}
                </div>
              ) : (
                <div style={{ ...S.hint, marginTop: 10 }}>
                  该插件不支持覆盖工作流，始终使用内置默认工作流。
                </div>
              )}
            </div>
          ) : null}

          <div
            style={{
              marginTop: 14,
              paddingTop: 10,
              borderTop: '1px solid rgba(255, 255, 255, 0.07)',
              ...S.hint,
            }}
          >
            以上配置只写入当前设置草稿并随插件配置保存；点击底部「保存」后生效。
          </div>
        </div>
      </div>

      {/* ---------- Adjust 面板 ---------- */}
      <div style={S.detailSection} data-testid="plugin-detail-adjust">
        <SectionHead
          icon={<SlidersOutlined />}
          title="Adjust 面板"
          subtitle="进入去水印调整模式后的界面：画布底部调整条 + 右侧栏配置（由插件 manifest.adjustPanel 声明）。"
        />
        <div style={S.detailCard}>
          <div style={S.adjustGrid}>
            <AdjustPartCard
              part={plugin.adjustPanel?.canvas}
              fallbackTitle="画布调整条"
              icon={<PictureOutlined />}
              testId="plugin-adjust-canvas"
            />
            <AdjustPartCard
              part={plugin.adjustPanel?.sidebar}
              fallbackTitle="右侧栏配置"
              icon={<LayoutOutlined />}
              testId="plugin-adjust-sidebar"
            />
          </div>

          <div style={S.adjustToggles}>
            <div style={S.switchRow}>
              <Switch
                {...testIdAttrs('plugin-config-show-canvas-bar')}
                checked={pc.showCanvasAdjustBar !== false}
                onChange={(checked) =>
                  onUpdateConfig({ showCanvasAdjustBar: checked })
                }
              />
              <div style={S.switchRowText}>
                <div style={S.switchRowTitle}>显示画布调整条</div>
                <div style={S.switchRowHint}>
                  控制进入调整模式后画布底部是否显示快捷调整条（笔刷大小、清除遮罩、开始去水印、应用结果、退出调整等）。默认开启。
                </div>
              </div>
            </div>
            <div style={S.switchRow}>
              <Switch
                {...testIdAttrs('plugin-config-show-sidebar')}
                checked={pc.showSidebarConfig !== false}
                onChange={(checked) => onUpdateConfig({ showSidebarConfig: checked })}
              />
              <div style={S.switchRowText}>
                <div style={S.switchRowTitle}>显示右侧栏配置</div>
                <div style={S.switchRowHint}>
                  控制进入调整模式后右侧栏是否显示本插件的后端、提示词与参数配置。默认开启。
                </div>
              </div>
            </div>
          </div>

          <div style={{ ...S.hint, marginTop: 10 }}>
            Adjust 面板说明来自插件 manifest；这两个开关只控制调整模式中的界面显示，不改变插件是否启用。
          </div>
        </div>
      </div>

      <div style={{ ...S.detailBackRow, marginTop: 16, marginBottom: 0 }}>
        <Space size={8} wrap>
          <Button icon={<ArrowLeftOutlined />} onClick={onBack} data-testid="plugin-back-to-list-bottom">
            返回插件列表
          </Button>
          <span style={S.hint}>返回列表不会丢失当前草稿。</span>
        </Space>
      </div>
    </div>
  );
};

export default PluginDetailView;
