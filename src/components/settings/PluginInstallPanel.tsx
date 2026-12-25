/**
 * 本地 ComfyUI 插件的「插件安装检查」面板。
 *
 * 能力：
 *   - 基于已保存的 settings.localComfyui.installDir 检查模型/工作流是否齐全（checkImagePluginInstall）
 *   - 列出全部必需文件（模型 + 自定义节点文件 + 工作流）与安装目录，缺少时提供「下载并安装缺失文件」
 *   - 用户确认后调用 startImagePluginInstall，每 ~600ms 轮询 getImagePluginInstallStatus 展示进度
 *   - 完成/失败自动停止轮询；完成后重新检查安装状态并通知插件列表刷新（installStatus / 就绪状态）
 *
 * 只负责安装检查与下载安装，不会启动或重启 ComfyUI；安装目标始终来自已保存的本地 ComfyUI 配置。
 */
import React, { useEffect, useRef, useState } from 'react';
import { App, Button, Checkbox, Modal, Progress, Tag } from 'antd';
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  DownloadOutlined,
  FolderOpenOutlined,
  InfoCircleOutlined,
  LoadingOutlined,
  ReloadOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import type {
  ImagePluginInfo,
  ImagePluginInstallItem,
  ImagePluginInstallJob,
  ImagePluginInstallStatus,
} from '@/types/plugins';
import type { ImagePluginHardwareFit, LocalHardwareSnapshot } from '@/types/hardware';
import {
  checkImagePluginInstall,
  getLocalHardware,
  getImagePluginInstallStatus,
  startImagePluginInstall,
} from '@/utils/pluginApi';
import {
  describeHardwareAckLabel,
  describeHardwareFitBadge,
  evaluateHardwareFitClient,
} from '@/utils/hardwareFit';
import {
  formatInstallBytes,
  getPluginInstallPendingInfo,
  testIdAttrs,
} from './settingsUtils';
import { settingsStyles as S } from './settingsStyles';
import { SettingsCallout } from './SettingsCallout';

const POLL_INTERVAL_MS = 600;
/** 连续拿不到任务时停止轮询，避免无限请求（例如服务端已重启）。 */
const POLL_NULL_LIMIT = 25;

const TAG_STYLE: React.CSSProperties = { marginInlineEnd: 0 };

const PANEL_STYLE: React.CSSProperties = {
  marginTop: 14,
  padding: '12px 14px',
  borderRadius: 10,
  border: '1px solid rgba(140, 200, 255, 0.22)',
  background: 'rgba(140, 200, 255, 0.035)',
};

const MISSING_BOX_STYLE: React.CSSProperties = {
  marginTop: 10,
  padding: '8px 10px',
  borderRadius: 8,
  border: '1px solid rgba(250, 173, 20, 0.28)',
  background: 'rgba(250, 173, 20, 0.06)',
};

const CONFIRM_BOX_STYLE: React.CSSProperties = {
  marginTop: 10,
  padding: '8px 10px',
  borderRadius: 8,
  border: '1px solid rgba(255, 255, 255, 0.09)',
  background: 'rgba(255, 255, 255, 0.025)',
};

interface ConfirmSnapshot {
  pluginId: string;
  items: ImagePluginInstallItem[];
  bytes: number;
  installDir: string;
  totalCount: number;
}

/** 是否声明了本地安装计划（plugin.installStatus 缺失时的兜底判断，与后端 isInstallableManifest 对齐）。 */
function hasLocalInstallPlan(plugin: ImagePluginInfo): boolean {
  if (plugin.type !== 'local-comfyui') return false;
  const models = plugin.install?.models ?? [];
  const hasModel = models.some((model) => Boolean(model?.path && model?.url));
  const hasNode = (plugin.install?.customNodes ?? []).some(
    (pack) =>
      Boolean(pack?.target) &&
      (Array.isArray(pack?.files) ? pack.files : []).some((file) => Boolean(file?.path && file?.url)),
  );
  const workflow = plugin.install?.workflow;
  return hasModel || hasNode || Boolean(workflow?.source && workflow?.target);
}

/** 后端检查失败时 items 为空；按 manifest 生成只读清单，便于首次填写安装目录前看到全部文件。 */
function buildManifestInstallItems(plugin: ImagePluginInfo): ImagePluginInstallItem[] {
  const items: ImagePluginInstallItem[] = [];
  (plugin.install?.models ?? []).forEach((model, index) => {
    if (!model || !model.path) return;
    const size = Number(model.sizeBytes);
    items.push({
      id: model.id || `model-${index + 1}`,
      kind: 'model',
      name: model.name || `模型文件 ${index + 1}`,
      required: model.required !== false,
      target: model.path,
      targetPath: '',
      sizeBytes: Number.isFinite(size) && size > 0 ? size : 0,
      installed: false,
      status: 'missing',
      url: model.url,
      sha256: model.sha256,
      note: model.note,
    });
  });
  (plugin.install?.customNodes ?? []).forEach((pack, packIndex) => {
    if (!pack || !pack.target) return;
    const packTarget = pack.target.replace(/[\\/]+$/g, '');
    const files = Array.isArray(pack.files) ? pack.files : [];
    files.forEach((file, fileIndex) => {
      if (!file || !file.path || !file.url) return;
      const filePath = file.path.replace(/^[\\/]+/g, '');
      const size = Number(file.sizeBytes);
      items.push({
        id: file.id || `node-${packIndex + 1}-${fileIndex + 1}`,
        kind: 'node',
        name: file.name || filePath || `自定义节点文件 ${fileIndex + 1}`,
        required: true,
        target: `${packTarget}/${filePath}`,
        targetPath: '',
        sizeBytes: Number.isFinite(size) && size > 0 ? size : 0,
        installed: false,
        status: 'missing',
        url: file.url,
        sha256: file.sha256,
        note: file.note,
      });
    });
  });
  const workflow = plugin.install?.workflow;
  if (workflow && workflow.source && workflow.target) {
    items.push({
      id: workflow.id || 'workflow',
      kind: 'workflow',
      name: workflow.name || 'ComfyUI 工作流',
      required: true,
      target: workflow.target,
      targetPath: '',
      sizeBytes: 0,
      installed: false,
      status: 'missing',
      note: workflow.note,
    });
  }
  return items;
}

function getJobPercent(job: ImagePluginInstallJob): number {
  if (job.state === 'done') return 100;
  if (!job.totalBytes || job.totalBytes <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((job.doneBytes / job.totalBytes) * 100)));
}

function describeJob(job: ImagePluginInstallJob): string {
  if (job.state === 'done') return '安装完成，所需文件已写入本地 ComfyUI。';
  if (job.state === 'error') {
    return job.error ? `安装失败：${job.error}` : '安装失败，请重试。';
  }
  if (job.current) {
    const action =
      job.current.kind === 'workflow'
        ? '正在复制工作流'
        : job.current.kind === 'node'
          ? '正在下载自定义节点'
          : '正在下载模型';
    return `${action}：${job.current.name}（${formatInstallBytes(job.current.doneBytes)} / ${formatInstallBytes(job.current.sizeBytes)}）`;
  }
  if (job.phase === 'copying') return '正在复制工作流…';
  return '正在准备安装…';
}

/** 安装项类型标签：模型 / 自定义节点 / 工作流。 */
function installItemKindLabel(kind: ImagePluginInstallItem['kind']): string {
  if (kind === 'workflow') return '工作流';
  if (kind === 'node') return '自定义节点';
  return '模型';
}

const InstallItemRow: React.FC<{
  item: ImagePluginInstallItem;
  /** 未填写/无效安装目录或检查失败时，无法判断已安装状态，统一显示「待安装」。 */
  pendingOnly?: boolean;
}> = ({ item, pendingOnly = false }) => {
  const installed = item.installed === true;
  const sizeText = item.sizeBytes > 0 ? formatInstallBytes(item.sizeBytes) : '大小未知';
  const statusLabel = installed
    ? '已安装'
    : pendingOnly
      ? '待安装'
      : item.required === false
        ? '未安装'
        : '缺少';
  return (
    <div
      style={{ ...S.listItem, padding: '8px 10px', marginTop: 6 }}
      data-testid={`plugin-install-item-${item.id}`}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 6,
        }}
      >
        <span
          style={{
            color: installed ? '#95de64' : pendingOnly ? '#faad14' : '#ff7875',
            display: 'inline-flex',
            fontSize: 12,
          }}
        >
          {installed ? <CheckCircleOutlined /> : <WarningOutlined />}
        </span>
        <span
          style={{
            color: 'rgba(255, 255, 255, 0.86)',
            fontSize: 12.5,
            fontWeight: 500,
            lineHeight: '20px',
          }}
        >
          {item.name}
        </span>
        <Tag variant="filled" style={TAG_STYLE}>
          {installItemKindLabel(item.kind)}
        </Tag>
        {item.required === false ? (
          <Tag variant="filled" style={TAG_STYLE}>
            可选
          </Tag>
        ) : null}
        <Tag
          color={installed ? 'success' : pendingOnly ? 'gold' : 'warning'}
          variant="filled"
          style={TAG_STYLE}
          data-testid={`plugin-install-item-status-${item.id}`}
        >
          {statusLabel}
        </Tag>
        <span
          style={{
            marginLeft: 'auto',
            color: 'rgba(255, 255, 255, 0.5)',
            fontSize: 11.5,
            lineHeight: '20px',
          }}
        >
          {sizeText}
        </span>
      </div>
      <div style={{ ...S.listItemMeta, overflowWrap: 'anywhere' }}>
        目标路径：<code style={S.codeText}>{item.target || item.targetPath || '—'}</code>
      </div>
      {!installed && item.missingReason ? (
        <div style={S.listItemNote}>{item.missingReason}</div>
      ) : null}
    </div>
  );
};

export interface PluginInstallPanelProps {
  plugin: ImagePluginInfo;
  onGoToTab: (tab: 'general' | 'local-comfyui') => void;
  /** 安装完成或检查到已安装后，通知上层重新拉取插件列表（installStatus / 就绪状态）。 */
  onPluginsChanged?: () => void;
  /**
   * 开始安装按钮由父级（如画布上的插件安装弹窗 footer）渲染时传 true：
   * 面板内不再渲染该按钮，并通过 onStartActionChange 上报按钮文案/加载态/点击动作。
   */
  hideStartButton?: boolean;
  onStartActionChange?: (action: PluginInstallFooterAction | null) => void;
}

/** 由父级 footer 渲染的「下载并安装缺失文件」动作（有可安装缺失项时非 null）。 */
export interface PluginInstallFooterAction {
  label: string;
  starting: boolean;
  onClick: () => void;
}

export const PluginInstallPanel: React.FC<PluginInstallPanelProps> = ({
  plugin,
  onGoToTab,
  onPluginsChanged,
  hideStartButton = false,
  onStartActionChange,
}) => {
  const { message } = App.useApp();

  const [statusState, setStatusState] = useState<{
    pluginId: string;
    status: ImagePluginInstallStatus | null;
  }>(() => ({ pluginId: plugin.id, status: plugin.installStatus ?? null }));
  const [checking, setChecking] = useState(true);
  const [starting, setStarting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmSnapshot, setConfirmSnapshot] = useState<ConfirmSnapshot | null>(null);
  const [job, setJob] = useState<ImagePluginInstallJob | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [justInstalled, setJustInstalled] = useState(false);
  /** 显存不足确认框的勾选状态：只有用户实际勾选才会向服务端传 acknowledgeHardwareWarning: true */
  const [hardwareAck, setHardwareAck] = useState(false);
  /** 服务端闸门返回的 fit（hardware_mismatch）或本地兜底读取的硬件快照 */
  const [gateHardwareFit, setGateHardwareFit] = useState<ImagePluginHardwareFit | null>(null);
  const [fallbackHardware, setFallbackHardware] = useState<LocalHardwareSnapshot | null>(null);
  const [confirmHardwareError, setConfirmHardwareError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const pluginIdRef = useRef(plugin.id);
  pluginIdRef.current = plugin.id;
  const installStatusPropRef = useRef(plugin.installStatus);
  installStatusPropRef.current = plugin.installStatus;
  const onPluginsChangedRef = useRef(onPluginsChanged);
  onPluginsChangedRef.current = onPluginsChanged;
  const messageRef = useRef(message);
  messageRef.current = message;

  const pollTimerRef = useRef<number | null>(null);
  const pollRunRef = useRef(0);
  const pollBusyRef = useRef(false);
  const pollNullCountRef = useRef(0);
  const checkSeqRef = useRef(0);
  const startingRef = useRef(false);

  /** 当前生效的安装状态；切换插件后的首帧回落到新插件自己的 installStatus，避免显示旧状态。 */
  const status: ImagePluginInstallStatus | null =
    statusState.pluginId === plugin.id
      ? statusState.status
      : plugin.installStatus ?? null;
  const statusRef = useRef<ImagePluginInstallStatus | null>(status);
  statusRef.current = status;

  const pendingInfo = getPluginInstallPendingInfo({
    ...plugin,
    installStatus: status ?? undefined,
  });

  function clearPollTimer() {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }

  async function runCheck(
    pluginId: string,
    showLoading = true,
    notifyOnInstalled = true,
  ): Promise<ImagePluginInstallStatus | null> {
    const wasInstalled = statusRef.current?.installed === true;
    const seq = ++checkSeqRef.current;
    if (showLoading && mountedRef.current) setChecking(true);
    try {
      const next = await checkImagePluginInstall(pluginId);
      if (
        !mountedRef.current ||
        pluginIdRef.current !== pluginId ||
        seq !== checkSeqRef.current
      ) {
        return null;
      }
      setStatusState({ pluginId, status: next });
      if (next.installed) setRunError(null);
      if (next.installed && !wasInstalled && notifyOnInstalled) {
        onPluginsChangedRef.current?.();
      }
      return next;
    } finally {
      if (
        mountedRef.current &&
        pluginIdRef.current === pluginId &&
        seq === checkSeqRef.current
      ) {
        setChecking(false);
      }
    }
  }

  async function pollJob(pluginId: string, runId: number) {
    if (pollBusyRef.current) return;
    if (
      !mountedRef.current ||
      pluginIdRef.current !== pluginId ||
      pollRunRef.current !== runId
    ) {
      return;
    }
    pollBusyRef.current = true;
    try {
      const next = await getImagePluginInstallStatus(pluginId);
      if (
        !mountedRef.current ||
        pluginIdRef.current !== pluginId ||
        pollRunRef.current !== runId
      ) {
        return;
      }
      if (!next) {
        pollNullCountRef.current += 1;
        if (pollNullCountRef.current >= POLL_NULL_LIMIT) {
          clearPollTimer();
          pollRunRef.current += 1;
          const err = '无法读取安装进度，请稍后点击「检查安装」确认状态，或重试安装。';
          setRunError(err);
          messageRef.current?.error(err);
        }
        return;
      }
      pollNullCountRef.current = 0;
      setJob(next);
      if (next.state === 'running') return;

      // 完成或失败：立刻停止轮询，并让仍在途的轮询回调失效。
      clearPollTimer();
      pollRunRef.current += 1;

      if (next.state === 'done') {
        setRunError(null);
        const checked = await runCheck(pluginId, false, false);
        if (!mountedRef.current || pluginIdRef.current !== pluginId) return;
        if (checked && !checked.installed) {
          setJustInstalled(false);
          const err = '安装任务已完成，但安装检查未通过；请查看文件清单后重试。';
          setRunError(err);
          messageRef.current?.error(err);
          onPluginsChangedRef.current?.();
          return;
        }
        setJustInstalled(true);
        messageRef.current?.success('插件所需模型、自定义节点与工作流已安装完成');
        onPluginsChangedRef.current?.();
      } else {
        const err = next.error || '安装失败，请重试';
        setRunError(err);
        setJustInstalled(false);
        messageRef.current?.error(`安装失败：${err}`);
        await runCheck(pluginId, false, false);
        if (!mountedRef.current || pluginIdRef.current !== pluginId) return;
        onPluginsChangedRef.current?.();
      }
    } finally {
      if (pollRunRef.current === runId) pollBusyRef.current = false;
      else if (pollTimerRef.current === null) pollBusyRef.current = false;
    }
  }

  function beginPolling(pluginId: string, initialJob: ImagePluginInstallJob) {
    clearPollTimer();
    const runId = ++pollRunRef.current;
    pollBusyRef.current = false;
    pollNullCountRef.current = 0;
    setJob(initialJob);
    if (initialJob.state === 'running') {
      pollTimerRef.current = window.setInterval(() => {
        void pollJob(pluginId, runId);
      }, POLL_INTERVAL_MS);
      // 立即读一次，尽快展示当前文件与字节进度。
      void pollJob(pluginId, runId);
    } else {
      void pollJob(pluginId, runId);
    }
  }

  // 组件卸载：清理轮询 interval 与在途请求的续写（ref flag 防止卸载后 setState）。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pollRunRef.current += 1;
      clearPollTimer();
      pollBusyRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 切换插件：先用新插件自己的 installStatus 重置，再重新检查；不沿用旧插件状态。
  useEffect(() => {
    const pluginId = plugin.id;
    const propStatus = installStatusPropRef.current;
    const shouldCheck = propStatus
      ? propStatus.applicable === true
      : hasLocalInstallPlan(plugin);

    clearPollTimer();
    pollRunRef.current += 1;
    pollBusyRef.current = false;
    pollNullCountRef.current = 0;
    checkSeqRef.current += 1;
    startingRef.current = false;

    setStatusState({ pluginId, status: propStatus ?? null });
    setStarting(false);
    setConfirmOpen(false);
    setConfirmSnapshot(null);
    setJob(null);
    setRunError(null);
    setJustInstalled(false);
    setHardwareAck(false);
    setGateHardwareFit(null);
    setConfirmHardwareError(null);

    if (!shouldCheck) {
      setChecking(false);
      return undefined;
    }

    setChecking(true);
    void (async () => {
      const next = await runCheck(pluginId, true, true);
      if (
        !mountedRef.current ||
        pluginIdRef.current !== pluginId ||
        next === null
      ) {
        return;
      }
      if (!next.installed) setJustInstalled(false);

      // 之前启动的安装任务若仍在运行（例如关闭设置后重新打开），自动接管进度轮询。
      const current = await getImagePluginInstallStatus(pluginId);
      if (
        !mountedRef.current ||
        pluginIdRef.current !== pluginId ||
        pollTimerRef.current !== null ||
        pollBusyRef.current
      ) {
        return;
      }
      if (current && current.state === 'running') {
        beginPolling(pluginId, current);
      }
    })();

    return () => {
      clearPollTimer();
      pollRunRef.current += 1;
      pollBusyRef.current = false;
      checkSeqRef.current += 1;
    };
    // 只在 plugin.id 变化时重置并重新检查；installStatus 的后续刷新由下方同步 effect 处理。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plugin.id]);

  // 上层重新拉取插件列表（如安装完成后 onPluginsChanged → loadPlugins）时，采用更新的 installStatus。
  useEffect(() => {
    const propStatus = plugin.installStatus;
    if (!propStatus || propStatus.applicable !== true) return;
    if (startingRef.current || pollTimerRef.current !== null || pollBusyRef.current) {
      return;
    }
    setStatusState((prev) => {
      if (prev.pluginId !== plugin.id) return prev;
      if (prev.status === propStatus) return prev;
      const prevAt = prev.status?.checkedAt ?? 0;
      const nextAt = propStatus.checkedAt ?? 0;
      if (prev.status && prevAt > nextAt) return prev;
      return { pluginId: plugin.id, status: propStatus };
    });
  }, [plugin.installStatus, plugin.id]);

  // 服务端未附带 hardwareFit（例如旧版接口/桥接）时，读取最近一次硬件快照用于本地兜底提示；
  // 读取失败（桥接缺失）则静默不显示警告，不阻塞安装流程。
  useEffect(() => {
    if (plugin.hardwareFit) return undefined;
    let cancelled = false;
    void getLocalHardware().then((snapshot) => {
      if (!cancelled && snapshot) setFallbackHardware(snapshot);
    });
    return () => {
      cancelled = true;
    };
  }, [plugin.id, plugin.hardwareFit]);

  // ---------- 显存适配（服务端 hardwareFit 优先；缺失时用插件声明 + 兜底硬件快照本地计算，仅用于提示） ----------
  const effectiveFit: ImagePluginHardwareFit | null =
    gateHardwareFit ??
    plugin.hardwareFit ??
    evaluateHardwareFitClient(plugin.hardware, fallbackHardware);
  const hardwareNeedsAck = effectiveFit?.requiredAck === true;
  const showHardwareWarning = Boolean(effectiveFit && effectiveFit.status !== 'recommended');
  const hardwareTone = effectiveFit?.status === 'insufficient' ? 'error' : 'warning';
  const hardwareTitle =
    effectiveFit?.status === 'insufficient'
      ? '显存不足：当前量化版本与本机显卡不匹配'
      : effectiveFit?.status === 'tight'
        ? '显存偏紧：可运行，但可能需要 offload 或降分辨率'
        : '显存未知：无法确认当前量化版本是否适配';
  const hardwareBadge = describeHardwareFitBadge(effectiveFit);

  // ---------- 用户操作 ----------

  function handleCheck() {
    if (checking || startingRef.current || job?.state === 'running') return;
    const pluginId = plugin.id;
    void (async () => {
      const next = await runCheck(pluginId, true, true);
      if (!mountedRef.current || pluginIdRef.current !== pluginId || !next) return;
      if (!next.installed) setJustInstalled(false);
    })();
  }

  function openConfirm() {
    if (!status || status.ok !== true || status.canInstall !== true) return;
    if (status.installed || status.missing.length === 0) return;
    if (startingRef.current || job?.state === 'running') return;
    const summed = status.missing.reduce((sum, item) => {
      const size = Number(item.sizeBytes);
      return sum + (Number.isFinite(size) && size > 0 ? size : 0);
    }, 0);
    setConfirmSnapshot({
      pluginId: plugin.id,
      items: status.missing,
      bytes: pendingInfo.missingBytes > 0 ? pendingInfo.missingBytes : summed,
      installDir: status.installDir,
      totalCount: pendingInfo.missingCount || status.missing.length,
    });
    // 每次打开确认框都要求重新勾选显存不足确认（不继承上次勾选）。
    setHardwareAck(false);
    setConfirmHardwareError(null);
    setConfirmOpen(true);
  }

  function closeConfirm() {
    if (startingRef.current) return;
    setConfirmOpen(false);
  }

  async function handleConfirmInstall() {
    if (startingRef.current) return;
    // 前端防线：显存不足必须实际勾选确认；true 只会在用户勾选后传给服务端。
    if (hardwareNeedsAck && !hardwareAck) {
      setConfirmHardwareError('本机显存不足，请先勾选「我已了解本机显存不足…」后再下载安装。');
      return;
    }
    const acknowledgeHardwareWarning =
      hardwareNeedsAck && hardwareAck === true ? true : undefined;
    const pluginId = plugin.id;
    startingRef.current = true;
    setStarting(true);
    setRunError(null);
    setJustInstalled(false);
    try {
      const result = await startImagePluginInstall(pluginId, { acknowledgeHardwareWarning });
      if (!mountedRef.current || pluginIdRef.current !== pluginId) return;

      if (!result.ok) {
        const err = result.error || '启动安装失败，请重试';
        setRunError(err);
        // 服务端显存闸门拦截：保持确认框与勾选状态，展示可读错误与返回的 fit，让用户确认后重试。
        if (result.code === 'hardware_mismatch') {
          if (result.hardware) setGateHardwareFit(result.hardware);
          setConfirmHardwareError(err);
          messageRef.current?.error(err);
          return;
        }
        setConfirmHardwareError(null);
        setConfirmOpen(false);
        messageRef.current?.error(`安装失败：${err}`);
        void runCheck(pluginId, false, false);
        return;
      }

      if (result.alreadyInstalled) {
        setConfirmOpen(false);
        setJob(null);
        const checked = await runCheck(pluginId, false, false);
        if (!mountedRef.current || pluginIdRef.current !== pluginId) return;
        if (checked && !checked.installed) {
          setJustInstalled(false);
          const err = '文件已下载，但安装检查未通过；请查看文件清单后重试。';
          setRunError(err);
          messageRef.current?.error(err);
          onPluginsChangedRef.current?.();
          return;
        }
        setJustInstalled(true);
        messageRef.current?.success('插件所需模型、自定义节点与工作流已安装完整');
        onPluginsChangedRef.current?.();
        return;
      }

      if (!result.job) {
        const err = result.error || '未获取到安装任务，请重试';
        setRunError(err);
        setConfirmOpen(false);
        messageRef.current?.error(`安装失败：${err}`);
        return;
      }

      setConfirmOpen(false);
      beginPolling(pluginId, result.job);
    } catch (e) {
      if (!mountedRef.current || pluginIdRef.current !== pluginId) return;
      const err = e instanceof Error ? e.message : String(e);
      setRunError(err);
      setConfirmOpen(false);
      messageRef.current?.error(`安装失败：${err}`);
    } finally {
      startingRef.current = false;
      if (mountedRef.current && pluginIdRef.current === pluginId) {
        setStarting(false);
      }
    }
  }

  // ---------- 派生展示数据 ----------

  const isRunning = job?.state === 'running';
  const displayItems: ImagePluginInstallItem[] =
    status && status.items.length > 0
      ? status.items
      : status && pendingInfo.pending
        ? buildManifestInstallItems(plugin)
        : [];
  const pendingOnlyItems = Boolean(
    status && (pendingInfo.noInstallDir || pendingInfo.installDirInvalid || status.error),
  );
  const missingItems =
    status && status.ok === true && !status.installed ? status.missing : [];
  const missingActionBytes =
    pendingInfo.missingBytes > 0
      ? pendingInfo.missingBytes
      : missingItems.reduce((sum, item) => {
          const size = Number(item.sizeBytes);
          return sum + (Number.isFinite(size) && size > 0 ? size : 0);
        }, 0);
  const canStart = Boolean(
    status &&
      status.ok === true &&
      status.installed !== true &&
      status.canInstall === true &&
      missingItems.length > 0 &&
      !isRunning,
  );
  const showGoLocal = Boolean(status?.error) &&
    (pendingInfo.noInstallDir || pendingInfo.installDirInvalid);
  const showSuccess = justInstalled || status?.installed === true;

  // 弹窗 footer 的「下载并安装缺失文件」：把派生状态与动作上报父级；面板内不再重复渲染。
  // 用 ref 保存最新的 openConfirm，避免把 onClick 闭包放进依赖导致反复上报。
  const openConfirmRef = useRef(openConfirm);
  openConfirmRef.current = openConfirm;
  useEffect(() => {
    if (!hideStartButton || !onStartActionChange) return;
    onStartActionChange(
      canStart
        ? {
            label: `下载并安装缺失文件（${missingItems.length} 项，约 ${formatInstallBytes(
              missingActionBytes,
            )}）`,
            starting,
            onClick: () => openConfirmRef.current(),
          }
        : null,
    );
  }, [
    hideStartButton,
    onStartActionChange,
    canStart,
    missingItems.length,
    missingActionBytes,
    starting,
    plugin.id,
  ]);

  const errorLines: string[] = [];
  if (status?.error) errorLines.push(status.error);
  if (runError) errorLines.push(`安装失败：${runError}`);

  let tagText = '待检查';
  let tagColor = 'default';
  let tagIcon: React.ReactNode = <InfoCircleOutlined />;
  if (checking && !status) {
    tagText = '检查中…';
    tagColor = 'processing';
    tagIcon = <LoadingOutlined spin />;
  } else if (!status) {
    tagText = '待检查';
  } else if (status.installed) {
    tagText = '安装完整';
    tagColor = 'success';
    tagIcon = <CheckCircleOutlined />;
  } else if (pendingInfo.noInstallDir) {
    tagText = '未填写安装目录';
    tagColor = 'error';
    tagIcon = <CloseCircleOutlined />;
  } else if (pendingInfo.installDirInvalid) {
    tagText = '安装目录无效';
    tagColor = 'error';
    tagIcon = <CloseCircleOutlined />;
  } else if (status.error) {
    tagText = '安装检查失败';
    tagColor = 'error';
    tagIcon = <CloseCircleOutlined />;
  } else if (pendingInfo.missingCount > 0) {
    tagText = `缺少 ${pendingInfo.missingCount} 项`;
    tagColor = 'warning';
    tagIcon = <WarningOutlined />;
  } else if (status.ok !== true) {
    tagText = '安装检查失败';
    tagColor = 'error';
    tagIcon = <CloseCircleOutlined />;
  } else {
    tagText = '安装不完整';
    tagColor = 'warning';
    tagIcon = <WarningOutlined />;
  }

  // 非本地安装计划插件（例如大模型 / 远程 ComfyUI）不显示本面板。
  if (!(status ? status.applicable === true : hasLocalInstallPlan(plugin))) {
    return null;
  }

  const confirm = confirmSnapshot;
  const jobPercent = job ? getJobPercent(job) : 0;

  return (
    <div style={PANEL_STYLE} data-testid="plugin-install-panel">
      {/* 安装前显存提示：不匹配/偏紧/未知时在面板顶部就能看到（显存不足的具体确认在确认框内勾选） */}
      {showHardwareWarning && effectiveFit ? (
        <SettingsCallout
          tone={hardwareTone === 'error' ? 'error' : 'warning'}
          testId="plugin-install-hardware-notice"
          icon={<WarningOutlined />}
          style={{ marginBottom: 10 }}
          title={
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 6,
              }}
            >
              {hardwareTitle}
              {hardwareBadge ? (
                <Tag
                  color={hardwareBadge.color}
                  variant="filled"
                  style={TAG_STYLE}
                  data-testid="plugin-install-hardware-badge"
                >
                  {hardwareBadge.label}
                </Tag>
              ) : null}
            </span>
          }
        >
          <div data-testid="plugin-install-hardware-notice-message">{effectiveFit.message}</div>
          <div style={{ ...S.hint, marginTop: 3 }}>
            量化版本：{effectiveFit.quantizationLabel || effectiveFit.quantization || '未知'}
            {effectiveFit.gpu?.name ? ` · 本机显卡：${effectiveFit.gpu.name}` : ''}
            {typeof effectiveFit.minVramGb === 'number'
              ? ` · 最低 ≥${effectiveFit.minVramGb} GB`
              : ''}
            {typeof effectiveFit.recommendedVramGb === 'number'
              ? ` · 推荐 ≥${effectiveFit.recommendedVramGb} GB`
              : ''}
            （显存数字为估算/指导值）
          </div>
          {hardwareNeedsAck ? (
            <div style={{ ...S.hint, marginTop: 3 }}>
              下载安装前需要勾选确认「我已了解本机显存不足」；也可以先取消并选择其他插件。
            </div>
          ) : null}
        </SettingsCallout>
      ) : null}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 8,
          marginBottom: 8,
        }}
      >
        <span
          style={{
            ...S.detailSubTitle,
            marginBottom: 0,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <DownloadOutlined style={{ color: '#8cc8ff' }} />
          插件安装检查
        </span>
        <Tag
          color={tagColor}
          variant="filled"
          icon={tagIcon}
          style={TAG_STYLE}
          data-testid="plugin-install-status-tag"
        >
          {tagText}
        </Tag>
        <span style={{ flex: 1 }} />
        <Button
          size="small"
          icon={<ReloadOutlined />}
          loading={checking}
          disabled={isRunning || starting}
          onClick={handleCheck}
          data-testid="plugin-install-check-button"
        >
          检查安装
        </Button>
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          flexWrap: 'wrap',
          gap: 6,
          fontSize: 12,
          color: 'rgba(255, 255, 255, 0.6)',
          lineHeight: 1.7,
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <FolderOpenOutlined />
          安装目录：
        </span>
        {status?.installDir ? (
          <code style={S.codeText} data-testid="plugin-install-dir">
            {status.installDir}
          </code>
        ) : (
          <span style={S.warnText} data-testid="plugin-install-dir">
            未填写（请到「本地 ComfyUI」配置安装目录）
          </span>
        )}
      </div>
      <div style={{ ...S.hint, display: 'block', marginTop: 3 }}>
        安装检查与安装均使用已保存的本地 ComfyUI 安装目录；安装只写入该目录下的 models/、custom_nodes/
        与 user/default/workflows/moguya/，不会启动或重启 ComfyUI。修改安装目录后请先保存设置并重新打开本页再检查。
      </div>

      {errorLines.length > 0 ? (
        <SettingsCallout
          tone="error"
          testId="plugin-install-error"
          style={{ marginTop: 10 }}
          title={
            pendingInfo.noInstallDir
              ? '尚未填写本地 ComfyUI 安装目录'
              : pendingInfo.installDirInvalid
                ? '本地 ComfyUI 安装目录不可用'
                : '插件安装未完成'
          }
          actions={
            showGoLocal ? (
              <Button
                size="small"
                type="primary"
                onClick={() => onGoToTab('local-comfyui')}
                data-testid="plugin-install-go-local"
              >
                去本地 ComfyUI 配置
              </Button>
            ) : undefined
          }
        >
          {errorLines.map((line, index) => (
            <div key={index}>{line}</div>
          ))}
        </SettingsCallout>
      ) : null}

      {missingItems.length > 0 ? (
        <div style={MISSING_BOX_STYLE} data-testid="plugin-install-missing">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 5,
              color: '#ffd666',
              fontSize: 12,
              fontWeight: 600,
              lineHeight: 1.6,
            }}
          >
            <WarningOutlined />
            缺少 {missingItems.length} 项
            {missingActionBytes > 0
              ? `（约 ${formatInstallBytes(missingActionBytes)}）`
              : ''}
            ：请确认后下载安装，或按上方「安装方式」手动准备。
          </div>
          <ul
            style={{
              margin: '4px 0 0',
              paddingLeft: 18,
              color: 'rgba(255, 255, 255, 0.62)',
              fontSize: 11.5,
              lineHeight: 1.75,
            }}
          >
            {missingItems.map((item) => (
              <li key={item.id}>
                {item.name} ·{' '}
                {item.sizeBytes > 0 ? formatInstallBytes(item.sizeBytes) : '大小未知'}
                {item.kind === 'workflow'
                  ? ' · 工作流'
                  : item.kind === 'node'
                    ? ' · 自定义节点'
                    : ''}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {displayItems.length > 0 ? (
        <div data-testid="plugin-install-items" style={{ marginTop: 8 }}>
          <div style={{ ...S.detailSubTitle, fontSize: 12.5, marginBottom: 2 }}>
            文件清单（{displayItems.length} 项：
            {[
              displayItems.filter((item) => item.kind === 'model').length > 0
                ? `${displayItems.filter((item) => item.kind === 'model').length} 个模型`
                : '',
              displayItems.filter((item) => item.kind === 'node').length > 0
                ? `${displayItems.filter((item) => item.kind === 'node').length} 个自定义节点文件`
                : '',
              displayItems.some((item) => item.kind === 'workflow') ? '工作流' : '',
            ]
              .filter(Boolean)
              .join(' + ')}
            ）
          </div>
          {displayItems.map((item) => (
            <InstallItemRow
              key={item.id}
              item={item}
              pendingOnly={pendingOnlyItems}
            />
          ))}
        </div>
      ) : null}

      {canStart && !hideStartButton ? (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 10,
            marginTop: 12,
          }}
        >
          <Button
            type="primary"
            icon={<DownloadOutlined />}
            loading={starting}
            onClick={openConfirm}
            data-testid="plugin-install-start-button"
          >
            下载并安装缺失文件（{missingItems.length} 项，约{' '}
            {formatInstallBytes(missingActionBytes)}）
          </Button>
          {runError ? (
            <span style={S.hint}>
              上次安装未完成，可重试；已下载完成的文件会自动跳过。
            </span>
          ) : (
            <span style={S.hint}>点击后会先弹出确认框，列出文件、大小与安装位置。</span>
          )}
        </div>
      ) : null}

      {status &&
      status.ok === true &&
      !status.installed &&
      status.missing.length > 0 &&
      status.canInstall !== true ? (
        <SettingsCallout
          tone="warning"
          testId="plugin-install-manual-hint"
          style={{ marginTop: 10 }}
          title="无法自动下载安装"
          icon={<WarningOutlined />}
        >
          缺少可用的下载地址或工作流模板。请按上方「安装方式」手动准备文件，然后点击「检查安装」确认。
        </SettingsCallout>
      ) : null}

      {job ? (
        <div style={{ marginTop: 12 }} data-testid="plugin-install-progress-wrap">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 6,
              marginBottom: 5,
            }}
          >
            <span style={{ ...S.detailSubTitle, marginBottom: 0, fontSize: 12.5 }}>
              {job.state === 'done'
                ? '安装完成'
                : job.state === 'error'
                  ? '安装失败'
                  : '正在安装…'}
            </span>
            {job.state === 'running' ? (
              <LoadingOutlined spin style={{ color: '#8cc8ff', fontSize: 12 }} />
            ) : null}
          </div>
          <Progress
            {...testIdAttrs('plugin-install-progress')}
            percent={jobPercent}
            status={
              job.state === 'error'
                ? 'exception'
                : job.state === 'done'
                  ? 'success'
                  : 'active'
            }
            format={(percent) => `${percent ?? 0}%`}
            strokeColor={
              job.state === 'error'
                ? '#ff7875'
                : job.state === 'done'
                  ? '#95de64'
                  : '#69b1ff'
            }
            railColor="rgba(255, 255, 255, 0.09)"
            aria-label="插件安装进度"
          />
          <div
            style={{ ...S.hint, display: 'block', marginTop: 4 }}
            data-testid="plugin-install-job-current"
          >
            {describeJob(job)}
          </div>
          <div
            style={{ ...S.hint, display: 'block', marginTop: 2 }}
            data-testid="plugin-install-job-bytes"
          >
            字节进度：{formatInstallBytes(job.doneBytes)} /{' '}
            {formatInstallBytes(job.totalBytes)}（{jobPercent}%）
            {job.state === 'running' ? '，请保持应用开启并等待下载完成…' : ''}
          </div>
        </div>
      ) : null}

      {showSuccess ? (
        <SettingsCallout
          tone="success"
          testId="plugin-install-success"
          style={{ marginTop: 10 }}
          title={justInstalled ? '安装完成' : '安装完整'}
          icon={<CheckCircleOutlined />}
        >
          {justInstalled
            ? '模型、自定义节点与工作流已安装到本地 ComfyUI，安装状态与插件就绪状态已刷新。若 ComfyUI 已在运行，请重启或在 ComfyUI 中刷新模型/节点缓存后再执行。'
            : '插件所需模型、自定义节点与工作流均已就绪，无需重复安装；下方文件清单可核对每个文件。'}
        </SettingsCallout>
      ) : null}

      <Modal
        open={confirmOpen}
        onCancel={closeConfirm}
        footer={null}
        centered
        width={640}
        destroyOnHidden
        maskClosable={!starting}
        closable={!starting}
        keyboard={!starting}
        title={
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <DownloadOutlined style={{ color: '#8cc8ff' }} />
            确认下载并安装
          </span>
        }
      >
        {confirm ? (
          <div data-testid="plugin-install-confirm">
            <div
              style={{
                color: 'rgba(255, 255, 255, 0.8)',
                fontSize: 12.5,
                lineHeight: 1.7,
              }}
            >
              即将为「{plugin.name}」下载并安装{' '}
              <strong style={{ color: '#ffd666' }}>
                {confirm.totalCount} 个缺失文件
              </strong>
              ，总大小约{' '}
              <strong style={{ color: '#ffd666' }}>
                {formatInstallBytes(confirm.bytes)}
              </strong>
              。请核对以下文件、目标路径与安装目录。
            </div>

            {/* 显存适配警告：显存不足时必须勾选确认才能点击「确认下载并安装」；tight/unknown 仅提示 */}
            {showHardwareWarning && effectiveFit ? (
              <div
                data-testid="plugin-install-hardware-warning"
                data-hardware-status={effectiveFit.status}
                style={{
                  marginTop: 10,
                  padding: '10px 12px',
                  borderRadius: 8,
                  border:
                    effectiveFit.status === 'insufficient'
                      ? '1px solid rgba(255, 120, 117, 0.45)'
                      : '1px solid rgba(250, 173, 20, 0.38)',
                  background:
                    effectiveFit.status === 'insufficient'
                      ? 'rgba(255, 120, 117, 0.09)'
                      : 'rgba(250, 173, 20, 0.07)',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 6,
                    fontSize: 12.5,
                    fontWeight: 600,
                    color: effectiveFit.status === 'insufficient' ? '#ff9c9a' : '#ffd666',
                  }}
                >
                  <WarningOutlined />
                  {hardwareTitle}
                  {hardwareBadge ? (
                    <Tag
                      color={hardwareBadge.color}
                      variant="filled"
                      style={TAG_STYLE}
                      data-testid="plugin-install-hardware-badge"
                    >
                      {hardwareBadge.label}
                    </Tag>
                  ) : null}
                </div>
                <div
                  style={{
                    marginTop: 4,
                    fontSize: 12.5,
                    lineHeight: 1.65,
                    color: 'rgba(255, 255, 255, 0.82)',
                  }}
                  data-testid="plugin-install-hardware-message"
                >
                  {effectiveFit.message}
                </div>
                <div style={{ ...S.hint, marginTop: 3 }}>
                  量化版本：{effectiveFit.quantizationLabel || effectiveFit.quantization || '未知'}
                  {typeof effectiveFit.minVramGb === 'number'
                    ? ` · 最低 ≥${effectiveFit.minVramGb} GB`
                    : ''}
                  {typeof effectiveFit.recommendedVramGb === 'number'
                    ? ` · 推荐 ≥${effectiveFit.recommendedVramGb} GB`
                    : ''}
                  （显存数字为估算/指导值）
                </div>
                {hardwareNeedsAck ? (
                  <>
                    <Checkbox
                      checked={hardwareAck}
                      disabled={starting}
                      onChange={(e) => {
                        setHardwareAck(e.target.checked === true);
                        if (e.target.checked) setConfirmHardwareError(null);
                      }}
                      data-testid="plugin-install-hardware-ack"
                      style={{
                        marginTop: 10,
                        color: 'rgba(255, 255, 255, 0.92)',
                        fontSize: 12.5,
                        lineHeight: 1.6,
                        alignItems: 'flex-start',
                      }}
                    >
                      {describeHardwareAckLabel(effectiveFit)}
                    </Checkbox>
                    <div style={{ ...S.hint, marginTop: 4 }}>
                      本机显存低于该量化版本的最低要求，直接安装后很可能无法运行；勾选后仍会继续下载并安装。
                    </div>
                  </>
                ) : (
                  <div style={{ ...S.hint, marginTop: 6 }}>
                    该状态不会强制拦截安装，但请确认显存与驱动满足实际运行需要。
                  </div>
                )}
              </div>
            ) : null}
            {confirmHardwareError ? (
              <div
                data-testid="plugin-install-hardware-error"
                role="alert"
                style={{
                  ...S.errorText,
                  display: 'block',
                  marginTop: 8,
                  lineHeight: 1.65,
                }}
              >
                {confirmHardwareError}
              </div>
            ) : null}

            <div style={CONFIRM_BOX_STYLE}>
              <div style={{ ...S.kvGrid, marginTop: 0 }}>
                <span style={S.kvKey}>安装目录</span>
                <span style={S.kvValue} data-testid="plugin-install-confirm-dir">
                  <code style={S.codeText}>{confirm.installDir || '—'}</code>
                </span>
                <span style={S.kvKey}>总大小</span>
                <span style={S.kvValue} data-testid="plugin-install-confirm-size">
                  {formatInstallBytes(confirm.bytes)}（{confirm.totalCount} 项）
                </span>
              </div>
            </div>

            <div style={{ marginTop: 8 }}>
              {confirm.items.map((item) => (
                <div
                  key={item.id}
                  style={{ ...S.listItem, padding: '8px 10px', marginTop: 6 }}
                  data-testid={`plugin-install-confirm-item-${item.id}`}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 6,
                    }}
                  >
                    <span
                      style={{
                        color: 'rgba(255, 255, 255, 0.86)',
                        fontSize: 12.5,
                        fontWeight: 500,
                        lineHeight: '20px',
                      }}
                    >
                      {item.name}
                    </span>
                    <Tag variant="filled" style={TAG_STYLE}>
                      {installItemKindLabel(item.kind)}
                    </Tag>
                    <span
                      style={{
                        marginLeft: 'auto',
                        color: 'rgba(255, 255, 255, 0.56)',
                        fontSize: 11.5,
                        lineHeight: '20px',
                      }}
                    >
                      {item.sizeBytes > 0 ? formatInstallBytes(item.sizeBytes) : '大小未知'}
                    </span>
                  </div>
                  <div style={{ ...S.listItemMeta, overflowWrap: 'anywhere' }}>
                    目标相对路径：<code style={S.codeText}>{item.target || '—'}</code>
                  </div>
                </div>
              ))}
            </div>

            <div
              style={{
                ...S.hint,
                display: 'block',
                marginTop: 12,
                lineHeight: 1.75,
              }}
            >
              下载将访问 Hugging Face 获取模型文件（支持通过环境变量{' '}
              <code style={S.codeText}>MOGUYA_HF_ENDPOINT</code>{' '}
              指定镜像；未设置时会自动尝试 hf-mirror.com 兜底）；自定义节点文件从固定 commit 的 GitHub 源下载（失败时回退
              jsDelivr CDN）；工作流从插件自带模板复制。安装器会校验文件大小与 SHA-256。
            </div>
            <div
              style={{
                ...S.warnText,
                display: 'block',
                marginTop: 8,
                lineHeight: 1.75,
              }}
            >
              <WarningOutlined style={{ marginRight: 4 }} />
              请预留至少约 {formatInstallBytes(confirm.bytes)}{' '}
              的磁盘空间，并保持应用开启直到下载、校验与复制完成。安装只写入该安装目录下的 models/、custom_nodes/
              与 user/default/workflows/moguya/，不会启动或重启 ComfyUI，也不会改动已有模型。
            </div>

            <div
              style={{
                display: 'flex',
                justifyContent: 'flex-end',
                flexWrap: 'wrap',
                gap: 8,
                marginTop: 16,
              }}
            >
              <Button
                onClick={closeConfirm}
                disabled={starting}
                data-testid="plugin-install-confirm-cancel"
              >
                取消
              </Button>
              <Button
                type="primary"
                icon={<DownloadOutlined />}
                loading={starting}
                disabled={
                  starting || confirm.items.length === 0 || (hardwareNeedsAck && !hardwareAck)
                }
                onClick={() => {
                  void handleConfirmInstall();
                }}
                data-testid="plugin-install-confirm-start"
              >
                确认下载并安装
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
};

export default PluginInstallPanel;
