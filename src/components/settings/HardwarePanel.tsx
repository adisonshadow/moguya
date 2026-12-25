/**
 * 「本地显卡」面板（设置 → 本地 ComfyUI 内复用）：
 *   - 显示启动/刷新时探测到的本地显卡、总/空闲显存、驱动与检测来源，可手动重新检测
 *   - 列出每个本地插件的量化/精度版本、最低/推荐显存与当前适配状态（配合安装前确认）
 *
 * 所有显存数字来自驱动上报的估算值，仅作指导；实际可用显存会受桌面、ComfyUI 与其他程序占用影响。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Tag, Tooltip } from 'antd';
import {
  DesktopOutlined,
  InfoCircleOutlined,
  ReloadOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import type { ImagePluginInfo } from '@/types/plugins';
import type { LocalHardwareSnapshot } from '@/types/hardware';
import { getLocalHardware, listImagePlugins, refreshLocalHardware } from '@/utils/pluginApi';
import {
  describeHardwareFitBadge,
  evaluateHardwareFitClient,
  HARDWARE_FIT_STATUS_LABELS,
} from '@/utils/hardwareFit';
import { settingsStyles as S } from './settingsStyles';
import { SettingsCallout } from './SettingsCallout';

export interface HardwarePanelProps {
  /** 可选：外部已获取的硬件快照；不传时组件自行读取（设置页直接使用自取模式） */
  hardware?: LocalHardwareSnapshot | null;
  /** 可选：外部已获取的插件列表（含 hardwareFit）；不传时组件自行读取 */
  plugins?: ImagePluginInfo[] | null;
  onHardwareChange?: (snapshot: LocalHardwareSnapshot | null) => void;
}

const SOURCE_LABELS: Record<string, string> = {
  'nvidia-smi': 'nvidia-smi（NVIDIA 驱动）',
  'windows-cim': 'Windows 设备信息（CIM）',
  system_profiler: 'macOS system_profiler',
  mock: '模拟数据（MOGUYA_HARDWARE_MOCK）',
  disabled: '已禁用检测（MOGUYA_HARDWARE_DISABLE）',
  none: '未检测到',
  unknown: '未知',
};

function sourceLabel(source: string | undefined): string {
  const key = String(source || '').trim();
  if (!key) return '未知';
  return SOURCE_LABELS[key] || key;
}

/** 字节 → 人类可读 GB（保留 1 位小数，与驱动上报口径一致）。 */
export function formatBytesGb(bytes: number | null | undefined): string {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '未知';
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

const kvRowStyle: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
  gap: '10px 18px',
};

const kvItemStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
  minWidth: 0,
};

const kvLabelStyle: React.CSSProperties = {
  color: 'rgba(255, 255, 255, 0.5)',
  fontSize: 11.5,
};

const kvValueStyle: React.CSSProperties = {
  color: 'rgba(255, 255, 255, 0.9)',
  fontSize: 13,
  fontWeight: 500,
  overflowWrap: 'anywhere',
};

const pluginRowStyle: React.CSSProperties = {
  padding: '8px 10px',
  marginTop: 6,
  borderRadius: 8,
  border: '1px solid rgba(255, 255, 255, 0.07)',
  background: 'rgba(255, 255, 255, 0.02)',
};

export const HardwarePanel: React.FC<HardwarePanelProps> = ({
  hardware: hardwareProp,
  plugins: pluginsProp,
  onHardwareChange,
}) => {
  const [snapshot, setSnapshot] = useState<LocalHardwareSnapshot | null>(hardwareProp ?? null);
  const [plugins, setPlugins] = useState<ImagePluginInfo[]>(pluginsProp ?? []);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const onHardwareChangeRef = useRef(onHardwareChange);
  onHardwareChangeRef.current = onHardwareChange;

  const applySnapshot = useCallback((next: LocalHardwareSnapshot | null) => {
    setSnapshot(next);
    onHardwareChangeRef.current?.(next);
  }, []);

  const loadPlugins = useCallback(async () => {
    try {
      const list = await listImagePlugins();
      if (mountedRef.current) setPlugins(Array.isArray(list) ? list : []);
    } catch {
      if (mountedRef.current) setPlugins([]);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (hardwareProp !== undefined) {
      setSnapshot(hardwareProp);
      setLoading(false);
    } else {
      setLoading(true);
      void (async () => {
        const next = await getLocalHardware();
        if (!mountedRef.current) return;
        applySnapshot(next);
        setLoading(false);
      })();
    }
    if (pluginsProp !== undefined) {
      setPlugins(pluginsProp ?? []);
    } else {
      void loadPlugins();
    }
    return () => {
      mountedRef.current = false;
    };
    // 仅在挂载时自取；外部 props 变化由下方同步。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (hardwareProp !== undefined) setSnapshot(hardwareProp);
  }, [hardwareProp]);

  useEffect(() => {
    if (pluginsProp !== undefined) setPlugins(pluginsProp ?? []);
  }, [pluginsProp]);

  const handleRefresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    setNotice(null);
    try {
      const next = await refreshLocalHardware();
      if (!mountedRef.current) return;
      if (next) {
        applySnapshot(next);
      } else {
        setNotice('未能读取本地显卡信息；请确认通过 Electron 或本地 Web 服务启动，并检查驱动是否正常。');
      }
      await loadPlugins();
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }, [refreshing, applySnapshot, loadPlugins]);

  const primary = snapshot?.primary ?? null;
  const available = snapshot?.available === true;
  const warnings = Array.isArray(snapshot?.warnings) ? snapshot!.warnings : [];

  return (
    <section
      style={S.section}
      aria-labelledby="hardware-panel-title"
      data-testid="hardware-panel"
    >
      <div style={S.sectionHeader}>
        <div style={S.sectionHeaderText}>
          <div id="hardware-panel-title" style={S.sectionTitle}>
            <DesktopOutlined style={S.panelHeaderIcon} />
            本地显卡
            <Tag
              color={available ? 'success' : 'default'}
              variant="filled"
              style={{ marginInlineEnd: 0 }}
              data-testid="hardware-availability"
            >
              {available ? '已检测' : '未检测到'}
            </Tag>
          </div>
          <div style={S.sectionSubtitle}>
            启动时与安装插件前会只读探测本机显卡（优先 nvidia-smi），用于把插件的固定量化版本与显存需求进行匹配；
            不会安装驱动，也不会启动任何服务。
          </div>
        </div>
        <SpaceWrap>
          <Tooltip title="重新读取 nvidia-smi / 系统显卡信息，并刷新下方插件适配状态">
            <Button
              icon={<ReloadOutlined />}
              loading={refreshing}
              onClick={() => void handleRefresh()}
              data-testid="hardware-refresh-button"
            >
              重新检测
            </Button>
          </Tooltip>
        </SpaceWrap>
      </div>

      {notice ? (
        <SettingsCallout tone="warning" testId="hardware-refresh-notice" style={{ marginBottom: 12 }}>
          {notice}
        </SettingsCallout>
      ) : null}

      <div style={S.card}>
        {loading && !snapshot ? (
          <div style={{ ...S.hint, display: 'block' }}>正在读取本地显卡信息…</div>
        ) : snapshot ? (
          available && primary ? (
            <>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 8,
                  marginBottom: 12,
                }}
              >
                <span
                  style={{ fontSize: 15, fontWeight: 600, color: 'rgba(255,255,255,0.92)' }}
                  data-testid="hardware-gpu-name"
                >
                  {primary.name}
                </span>
                <Tag variant="filled" style={{ marginInlineEnd: 0 }} data-testid="hardware-gpu-vendor">
                  {primary.vendor || 'unknown'}
                </Tag>
                <span style={{ ...S.hint }} data-testid="hardware-summary">
                  {snapshot.summary}
                </span>
              </div>
              <div style={kvRowStyle}>
                <div style={kvItemStyle}>
                  <span style={kvLabelStyle}>总显存（驱动上报 / 估算）</span>
                  <span style={kvValueStyle} data-testid="hardware-vram-total">
                    {formatBytesGb(snapshot.vramTotalBytes ?? primary.vramTotalBytes)}
                  </span>
                </div>
                <div style={kvItemStyle}>
                  <span style={kvLabelStyle}>空闲显存（探测时）</span>
                  <span style={kvValueStyle} data-testid="hardware-vram-free">
                    {formatBytesGb(snapshot.vramFreeBytes ?? primary.vramFreeBytes)}
                  </span>
                </div>
                <div style={kvItemStyle}>
                  <span style={kvLabelStyle}>驱动版本</span>
                  <span style={kvValueStyle} data-testid="hardware-driver">
                    {primary.driver || '未知'}
                  </span>
                </div>
                <div style={kvItemStyle}>
                  <span style={kvLabelStyle}>检测来源</span>
                  <span style={kvValueStyle} data-testid="hardware-source">
                    {sourceLabel(snapshot?.source || primary.source)}
                  </span>
                </div>
              </div>
              {snapshot.gpus.length > 1 ? (
                <div style={{ ...S.hint, marginTop: 8 }} data-testid="hardware-gpu-count">
                  检测到 {snapshot.gpus.length} 块显卡；显存匹配按其中总显存最大的一块（{primary.name}）计算。
                </div>
              ) : null}
            </>
          ) : (
            <>
              <div
                style={{ fontSize: 14, fontWeight: 600, color: 'rgba(255,255,255,0.88)' }}
                data-testid="hardware-gpu-name"
              >
                {snapshot.source === 'disabled'
                  ? '本地显卡检测已禁用'
                  : '未检测到可用的本地显卡'}
              </div>
              <div style={{ ...S.hint, display: 'block', marginTop: 6 }} data-testid="hardware-summary">
                {snapshot.summary}
                {snapshot.source === 'disabled'
                  ? '（MOGUYA_HARDWARE_DISABLE=1；安装前不会强制拦截，但仍会提示显存无法确认）'
                  : '（本地 ComfyUI 插件需要 NVIDIA 显卡；未检测到显存时安装前会提示「显存未知」，不会强制拦截）'}
              </div>
            </>
          )
        ) : (
          <div style={{ ...S.hint, display: 'block' }} data-testid="hardware-unavailable">
            当前环境未能读取本地显卡信息（浏览器直连或服务不可用时可能如此）。不影响插件管理与安装，但无法提前提示显存适配。
          </div>
        )}

        {snapshot && available ? (
          <div style={{ ...S.hint, display: 'block', marginTop: 12 }} data-testid="hardware-estimate-note">
            <InfoCircleOutlined style={{ marginRight: 4 }} />
            总显存/空闲显存为驱动上报值，属于估算；插件的最低与推荐显存是依据实际下载的量化版本给出的运行指导值，
            实际占用还会受 Windows 桌面、ComfyUI 缓存、分辨率与 offload 策略影响。
          </div>
        ) : null}

        {warnings.length > 0 ? (
          <SettingsCallout
            tone="warning"
            testId="hardware-warning"
            icon={<WarningOutlined />}
            style={{ marginTop: 12 }}
            title="显卡检测提示"
          >
            {warnings.map((warning, index) => (
              <div key={index}>{warning}</div>
            ))}
          </SettingsCallout>
        ) : null}
      </div>

      <div style={{ marginTop: 16 }} data-testid="hardware-plugin-list">
        <div style={S.cardHeader}>
          <div style={S.cardHeaderLeft}>
            <span style={{ ...S.cardTitle, fontSize: 13.5 }}>插件量化版本与显存需求</span>
            <Tag variant="filled" style={{ marginInlineEnd: 0 }}>
              {plugins.length} 个插件
            </Tag>
          </div>
        </div>
        <div style={{ ...S.hint, display: 'block', marginTop: 4 }}>
          每个插件使用固定的量化/精度版本，无法在下载前切换为更低显存版本；状态按上面的显卡显存总量估算。
          「显存不足」的插件仍可下载安装，但安装前需要确认；「显存未知」不会强制拦截。
        </div>
        {plugins.length === 0 ? (
          <div style={{ ...S.hint, display: 'block', marginTop: 8 }} data-testid="hardware-plugin-empty">
            尚未读取到插件列表；请确认插件目录存在并刷新插件。
          </div>
        ) : (
          <div style={{ marginTop: 8 }}>
            {plugins.map((plugin) => {
              const fit = plugin.hardwareFit ?? evaluateHardwareFitClient(plugin.hardware, snapshot);
              const badge = describeHardwareFitBadge(fit);
              const spec = plugin.hardware;
              return (
                <div
                  key={plugin.id}
                  style={pluginRowStyle}
                  data-testid={`hardware-plugin-${plugin.id}`}
                  data-hardware-status={fit?.status ?? 'unknown'}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 6,
                    }}
                  >
                    <span style={{ fontSize: 12.5, fontWeight: 600, color: 'rgba(255,255,255,0.88)' }}>
                      {plugin.name}
                    </span>
                    {badge ? (
                      <Tag
                        color={badge.color}
                        variant="filled"
                        style={{ marginInlineEnd: 0 }}
                        data-testid={`hardware-fit-${plugin.id}`}
                      >
                        {badge.label}
                      </Tag>
                    ) : null}
                    <span
                      style={{
                        marginLeft: 'auto',
                        color: 'rgba(255,255,255,0.56)',
                        fontSize: 11.5,
                      }}
                    >
                      最低 ≥{spec?.minVramGb ?? '?'} GB · 推荐 ≥{spec?.recommendedVramGb ?? '?'} GB
                    </span>
                  </div>
                  <div style={{ ...S.hint, marginTop: 3 }} data-testid={`hardware-quant-${plugin.id}`}>
                    {spec?.label || `${spec?.quantization || 'unknown'}（未声明展示标签）`}
                  </div>
                  {fit?.message ? (
                    <div
                      style={{
                        marginTop: 3,
                        fontSize: 12,
                        lineHeight: 1.65,
                        color:
                          fit.status === 'insufficient'
                            ? 'rgba(255, 120, 117, 0.95)'
                            : fit.status === 'tight'
                              ? 'rgba(250, 173, 20, 0.95)'
                              : 'rgba(255, 255, 255, 0.6)',
                      }}
                      data-testid={`hardware-message-${plugin.id}`}
                    >
                      {fit.message}
                    </div>
                  ) : null}
                  {spec?.notes ? (
                    <div style={{ ...S.hint, marginTop: 3 }}>
                      {spec.notes}
                      {fit ? `（当前判定：${HARDWARE_FIT_STATUS_LABELS[fit.status]}）` : ''}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
};

/** 避免额外引入 antd Space 的轻量容器。 */
const SpaceWrap: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>{children}</div>
);

export default HardwarePanel;
