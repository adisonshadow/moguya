/**
 * 「插件配置」页签：插件列表（类型筛选 / 启用 / 兼容性 / 就绪状态）与详情视图切换。
 *
 * 列表仅修改草稿（draft.pluginSettings[id]），点击底部全局「保存」才持久化；
 * 详情由 ApiSettingsModal 持有 selectedPluginId（切换页签去补配置后返回仍保留所选插件）。
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Button, Empty, Spin, Switch, Tag, Tooltip } from 'antd';
import {
  AppstoreOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  DownloadOutlined,
  FolderOpenOutlined,
  InfoCircleOutlined,
  ReloadOutlined,
  SettingOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import type { AISettings, PluginUserConfig } from '@/types/settings';
import type { ImagePluginInfo, ImagePluginType } from '@/types/plugins';
import { describeHardwareFitBadge } from '@/utils/hardwareFit';
import PluginDetailView from './PluginDetailView';
import {
  capabilityLabel,
  formatInstallBytes,
  getPluginBackendSummary,
  getPluginInstallPendingInfo,
  getPluginModelSummary,
  getPluginReadiness,
  getPluginTypeColor,
  getPluginTypeLabel,
  isPluginEnabled,
  scrollSettingsBodyToTop,
  testIdAttrs,
} from './settingsUtils';
import type { PluginReadinessState } from './settingsUtils';
import { settingsStyles as S } from './settingsStyles';

const TAG_STYLE: React.CSSProperties = { marginInlineEnd: 0 };

type PluginFilter = 'all' | ImagePluginType;

const FILTERS: Array<{ key: PluginFilter; label: string; testId: string }> = [
  { key: 'all', label: '全部', testId: 'plugin-filter-all' },
  { key: 'llm', label: '大模型', testId: 'plugin-filter-llm' },
  { key: 'comfyui', label: 'ComfyUI', testId: 'plugin-filter-comfyui' },
  { key: 'local-comfyui', label: '本地 ComfyUI', testId: 'plugin-filter-local-comfyui' },
];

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

function notReadyHint(plugin: ImagePluginInfo): string {
  // 有本地安装计划但安装项不完整时，优先提示「待安装」，不要误导为只需启用后端。
  const install = getPluginInstallPendingInfo(plugin);
  if (install.pending) {
    const size = install.missingBytes > 0
      ? `（约 ${formatInstallBytes(install.missingBytes)}）`
      : '';
    const missingText = install.missingCount > 0
      ? `缺少 ${install.missingCount} 项${size}，`
      : '';
    if (install.noInstallDir) {
      return `待安装：${missingText}尚未填写本地 ComfyUI 安装目录。请先到「本地 ComfyUI」填写 ComfyUI 安装目录并保存，再打开「详细配置 → 插件安装检查」下载安装。`;
    }
    if (install.installDirInvalid) {
      return `待安装：${missingText}本地 ComfyUI 安装目录无效（需为绝对路径）。请到「本地 ComfyUI」修改并保存，再打开「详细配置 → 插件安装检查」下载安装。`;
    }
    if (install.missingCount > 0) {
      return `待安装：缺少 ${install.missingCount} 项${size}。请打开「详细配置 → 插件安装检查」，确认后下载安装缺失的${installContentLabel(plugin)}。`;
    }
    return '待安装：安装检查未通过。请打开「详细配置 → 插件安装检查」查看原因并重试，或按安装方式手动准备文件。';
  }
  if (plugin.type === 'llm') {
    return '待安装或配置：请到「通用配置 → 大模型 API」添加匹配能力且必填项完整的大模型 API，再在「详细配置」中选择。';
  }
  if (plugin.type === 'comfyui') {
    return '待安装或配置：请到「通用配置 → ComfyUI 连接（远程 / 其他）」添加已启用且填写地址的连接，再在「详细配置」中选择。';
  }
  if (plugin.type === 'local-comfyui') {
    return '待配置：本地 ComfyUI 后端尚不可用。请到「本地 ComfyUI」页签启用本地 ComfyUI 并填写地址，保存后即可使用。';
  }
  return '待安装或配置：请检查插件声明的后端类型。';
}

/** 安装内容的中文统称：含自定义节点包时为「模型/工作流/自定义节点」，否则保持原有「模型/工作流」。 */
function installContentLabel(plugin: ImagePluginInfo): string {
  const hasCustomNodes = (plugin.install?.customNodes ?? []).some(
    (pack) =>
      Boolean(pack?.target) && (pack?.files ?? []).some((file) => Boolean(file?.path && file?.url)),
  );
  return hasCustomNodes ? '模型/工作流/自定义节点' : '模型/工作流';
}

export interface PluginManagerPanelProps {
  plugins: ImagePluginInfo[];
  loading: boolean;
  /** 当前编辑中的设置草稿（用于实时计算就绪状态与可选后端） */
  draft: AISettings;
  onRefresh: () => void;
  onUpdatePluginConfig: (pluginId: string, patch: Partial<PluginUserConfig>) => void;
  onGoToTab: (tab: 'general' | 'local-comfyui') => void;
  /** 安装状态变化（安装完成/检查到已安装）后，通知上层重新拉取插件列表。 */
  onPluginsChanged?: () => void;
  /** 当前打开详情的插件 id；null 表示列表视图（由 ApiSettingsModal 持有，切换页签后可返回详情） */
  selectedPluginId: string | null;
  onSelectPlugin: (pluginId: string | null) => void;
}

interface PluginListCardProps {
  plugin: ImagePluginInfo;
  draft: AISettings;
  onToggle: (pluginId: string, enabled: boolean) => void;
  onOpen: (pluginId: string) => void;
  /** 未安装插件：点击「安装」直接打开详情并滚动到插件安装检查 */
  onInstall: (pluginId: string) => void;
}

const PluginListCard: React.FC<PluginListCardProps> = ({
  plugin,
  draft,
  onToggle,
  onOpen,
  onInstall,
}) => {
  const compatibility = plugin.compatibility;
  const compatible = compatibility?.supported === true;
  const range = compatibility?.range || '*';
  const reason = compatibility?.reason || '当前宿主版本不在插件声明的支持范围内';
  const enabled = isPluginEnabled(plugin, draft);
  const readiness = getPluginReadiness(plugin, draft);
  const installInfo = getPluginInstallPendingInfo(plugin);
  const installPending = installInfo.pending;
  const backendSummary = getPluginBackendSummary(plugin, draft);
  const modelSummary = getPluginModelSummary(plugin);
  const hardwareBadge = describeHardwareFitBadge(plugin.hardwareFit);

  return (
    <div
      style={{ ...S.pluginCard, ...(compatible ? null : S.pluginCardIncompatible) }}
      data-testid={`plugin-card-${plugin.id}`}
    >
      <div style={S.pluginTop}>
        <div style={S.pluginMain}>
          <div style={S.pluginNameRow}>
            <span style={S.pluginName} data-testid={`plugin-name-${plugin.id}`}>
              {plugin.name}
            </span>
            <Tag
              variant="filled"
              style={TAG_STYLE}
              data-testid={`plugin-version-${plugin.id}`}
            >
              v{plugin.version}
            </Tag>
          </div>
          <div style={S.pluginTagRow}>
            <Tag
              color={getPluginTypeColor(plugin.type)}
              variant="filled"
              style={TAG_STYLE}
              data-testid={`plugin-type-${plugin.id}`}
            >
              {getPluginTypeLabel(plugin.type)}
            </Tag>
            <Tag
              color="blue"
              variant="filled"
              style={TAG_STYLE}
              data-testid={`plugin-capability-${plugin.id}`}
            >
              {plugin.capabilityLabel || capabilityLabel(plugin.capability)}
            </Tag>
            <Tag
              color={compatible ? 'success' : 'error'}
              variant="filled"
              icon={compatible ? <CheckCircleOutlined /> : <CloseCircleOutlined />}
              style={TAG_STYLE}
              data-testid={`plugin-compatibility-${plugin.id}`}
            >
              {compatible ? `兼容 · ${range}` : '版本不兼容'}
            </Tag>
            <Tag
              color={STATUS_COLORS[readiness.state]}
              variant="filled"
              icon={STATUS_ICONS[readiness.state]}
              style={TAG_STYLE}
              data-testid={`plugin-status-${plugin.id}`}
            >
              {readiness.label}
            </Tag>
            {hardwareBadge ? (
              <Tooltip title={plugin.hardwareFit?.message || '显存适配情况'}>
                <Tag
                  color={hardwareBadge.color}
                  variant="filled"
                  style={TAG_STYLE}
                  data-testid={`plugin-hardware-fit-${plugin.id}`}
                  data-hardware-status={hardwareBadge.status}
                >
                  {hardwareBadge.label}
                </Tag>
              </Tooltip>
            ) : null}
          </div>
        </div>

        <div style={S.pluginEnable}>
          {installPending ? (
            <Button
              type="primary"
              icon={<DownloadOutlined />}
               onClick={() => onInstall(plugin.id)}
               data-testid={`plugin-install-${plugin.id}`}
              title={`打开插件安装检查，检测并下载缺失的${installContentLabel(plugin)}`}
            >
              安装
            </Button>
          ) : (
            <>
              <span style={S.pluginEnableLabel}>启用</span>
              <Switch
                {...testIdAttrs(`plugin-enable-${plugin.id}`)}
                checked={compatible && enabled}
                disabled={!compatible}
                onChange={(checked) => onToggle(plugin.id, checked)}
                title={
                  compatible
                    ? '启用 / 禁用该插件；仅修改草稿，点击底部「保存」后生效'
                    : '与当前宿主版本不兼容，无法启用'
                }
              />
            </>
          )}
        </div>
      </div>

      <div style={S.pluginDescription}>
        {plugin.description || '（该插件未提供描述）'}
      </div>

      {!compatible ? (
        <div
          style={S.pluginIncompatText}
          data-testid={`plugin-incompat-reason-${plugin.id}`}
        >
          <WarningOutlined style={{ marginRight: 5 }} />
          版本不兼容：{reason}（当前宿主 v
          {compatibility?.currentAppVersion || '未知'}）。无法启用或运行，请更新插件或宿主。
        </div>
      ) : readiness.state === 'not-ready' ? (
        <div
          style={{ ...S.warnText, marginTop: 8 }}
          data-testid={`plugin-not-ready-hint-${plugin.id}`}
        >
          <InfoCircleOutlined style={{ marginRight: 5 }} />
          {notReadyHint(plugin)}
        </div>
      ) : readiness.state === 'disabled' ? (
        <div style={{ ...S.mutedText, marginTop: 8 }}>
          {getPluginInstallPendingInfo(plugin).pending
            ? `插件已禁用：配置与安装信息仍保留；启用并保存后还需完成${installContentLabel(plugin)}安装才能使用。`
            : '插件已禁用：配置与安装信息仍保留，启用并保存后即可使用。'}
        </div>
      ) : null}

      <div style={S.pluginSummaryRow} data-testid={`plugin-summary-${plugin.id}`}>
        <span style={S.pluginSummaryItem}>
          <span style={S.pluginSummaryLabel}>后端</span>
          <span style={S.pluginSummaryValue}>{backendSummary}</span>
        </span>
        <span style={S.pluginSummaryItem}>
          <span style={S.pluginSummaryLabel}>模型文件</span>
          <span style={S.pluginSummaryValue}>{modelSummary}</span>
        </span>
      </div>

      <div style={S.pluginCardFooter}>
        <span style={S.pluginFooterMeta}>
          <span>
            <FolderOpenOutlined style={{ marginRight: 4 }} />
            plugins/{plugin.id}/
          </span>
          {Array.isArray(plugin.maskRequiredFor) && plugin.maskRequiredFor.length > 0 ? (
            <span>运行前需先涂抹遮罩</span>
          ) : null}
          {plugin.supportsWorkflowOverride ? <span>支持自定义工作流</span> : null}
        </span>
        <Button
          type="primary"
          icon={<SettingOutlined />}
          onClick={() => onOpen(plugin.id)}
          data-testid={`plugin-config-${plugin.id}`}
        >
          详细配置
        </Button>
      </div>
    </div>
  );
};

export const PluginManagerPanel: React.FC<PluginManagerPanelProps> = ({
  plugins,
  loading,
  draft,
  onRefresh,
  onUpdatePluginConfig,
  onGoToTab,
  onPluginsChanged,
  selectedPluginId,
  onSelectPlugin,
}) => {
  const [filter, setFilter] = useState<PluginFilter>('all');
  /** 从列表卡片「安装」进入详情后，等详情挂载完成再滚动到插件安装检查 */
  const [focusInstallPluginId, setFocusInstallPluginId] = useState<string | null>(null);

  const counts = useMemo(() => {
    const result = { all: plugins.length, llm: 0, comfyui: 0, 'local-comfyui': 0 };
    for (const plugin of plugins) {
      if (plugin.type === 'llm') result.llm += 1;
      else if (plugin.type === 'comfyui') result.comfyui += 1;
      else if (plugin.type === 'local-comfyui') result['local-comfyui'] += 1;
    }
    return result;
  }, [plugins]);

  // 只显示当前确实有插件的类型，避免在只有一个插件时呈现出“三种类型切换”的错觉。
  const visibleFilters = useMemo(
    () => FILTERS.filter((item) => item.key === 'all' || counts[item.key] > 0),
    [counts],
  );

  const selectedPlugin = selectedPluginId
    ? plugins.find((plugin) => plugin.id === selectedPluginId)
    : undefined;

  useEffect(() => {
    if (!selectedPlugin || focusInstallPluginId !== selectedPlugin.id) return;
    const timer = window.setTimeout(() => {
      const panel = document.querySelector('[data-testid="plugin-install-panel"]');
      if (panel && typeof panel.scrollIntoView === 'function') {
        panel.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }
    }, 160);
    return () => window.clearTimeout(timer);
  }, [selectedPlugin, focusInstallPluginId]);

  const handleOpen = (pluginId: string) => {
    setFocusInstallPluginId(null);
    onSelectPlugin(pluginId);
    scrollSettingsBodyToTop();
  };

  const handleOpenInstall = (pluginId: string) => {
    setFocusInstallPluginId(pluginId);
    onSelectPlugin(pluginId);
  };

  const handleBack = () => {
    setFocusInstallPluginId(null);
    onSelectPlugin(null);
    scrollSettingsBodyToTop();
  };

  if (selectedPlugin) {
    return (
      <section
        style={{ paddingBottom: 4 }}
        data-testid="plugins-panel"
        aria-label="插件详细配置"
      >
        <PluginDetailView
          plugin={selectedPlugin}
          draft={draft}
          onBack={handleBack}
          onUpdateConfig={(patch) =>
            onUpdatePluginConfig(selectedPlugin.id, patch)
          }
          onGoToTab={onGoToTab}
          onPluginsChanged={onPluginsChanged}
        />
      </section>
    );
  }

  const filteredPlugins =
    filter === 'all' ? plugins : plugins.filter((plugin) => plugin.type === filter);

  return (
    <section
      style={{ paddingBottom: 4 }}
      data-testid="plugins-panel"
      aria-labelledby="plugins-panel-title"
    >
      <div data-testid="plugin-list-view">
        <div style={S.sectionHeader}>
          <div style={S.sectionHeaderText}>
            <div id="plugins-panel-title" style={S.sectionTitle}>
              <AppstoreOutlined style={S.panelHeaderIcon} />
              插件配置
              <span style={S.countPill} data-testid="plugins-count">
                {plugins.length}
              </span>
            </div>
          </div>
          <Button
            icon={<ReloadOutlined />}
            onClick={onRefresh}
            loading={loading}
            data-testid="plugins-refresh"
          >
            刷新插件
          </Button>
        </div>

        {/* 类型筛选：全部 / 大模型 / ComfyUI / 本地 ComfyUI（带数量） */}
        <div
          style={S.filterRow}
          role="group"
          aria-label="按插件类型筛选"
          data-testid="plugin-filters"
        >
          {visibleFilters.map((item) => {
            const active = filter === item.key;
            return (
              <button
                key={item.key}
                type="button"
                aria-pressed={active}
                data-testid={item.testId}
                onClick={() => setFilter(item.key)}
                style={{
                  ...S.filterButton,
                  ...(active ? S.filterButtonActive : null),
                }}
              >
                {item.label}
                <span style={S.filterCount}>{counts[item.key]}</span>
              </button>
            );
          })}
        </div>

        {loading && plugins.length === 0 ? (
          <div style={S.loadingBox} data-testid="plugins-loading">
            <Spin size="small" />
            <span>正在读取 plugins/ 目录…</span>
          </div>
        ) : plugins.length === 0 ? (
          <div style={S.emptyBox} data-testid="plugins-empty">
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="还没有发现图像插件"
            />
            <div style={S.emptyDesc}>
              请将插件放入项目根目录的 plugins/（每个插件一个文件夹，包含 plugin.json
              与入口文件），然后点击右上角「刷新插件」。
            </div>
          </div>
        ) : filteredPlugins.length === 0 ? (
          <div style={S.emptyBox} data-testid="plugin-filter-empty">
            <div style={S.emptyTitle}>该类型下暂无插件</div>
            <div style={S.emptyDesc}>
              当前筛选「{FILTERS.find((item) => item.key === filter)?.label || filter}」下没有插件；
              可切换到其他类型，或查看全部插件。
            </div>
            <div style={S.listEmptyActions}>
              <Button
                size="small"
                onClick={() => setFilter('all')}
                data-testid="plugin-filter-empty-reset"
              >
                查看全部插件
              </Button>
            </div>
          </div>
        ) : (
          <div data-testid="plugin-cards">
            {filteredPlugins.map((plugin) => (
              <PluginListCard
                key={plugin.id}
                plugin={plugin}
                draft={draft}
                onToggle={(pluginId, enabled) =>
                  onUpdatePluginConfig(pluginId, { enabled })
                }
                onOpen={handleOpen}
                onInstall={handleOpenInstall}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
};

export default PluginManagerPanel;
