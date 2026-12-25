/**
 * 「本地 ComfyUI」页签：单实例本地 ComfyUI 配置（settings.localComfyui）。
 *
 * 只负责连接配置与草稿测试；不负责安装 / 启动 ComfyUI，也不下载模型。
 * 「测试连接」使用当前表单草稿实际访问 /system_stats（未保存也可测试）。
 */
import React, { useEffect, useState } from 'react';
import { Button, Input, Space, Switch, Tag, Tooltip } from 'antd';
import {
  CheckCircleFilled,
  DesktopOutlined,
  ExclamationCircleOutlined,
  ExperimentOutlined,
  FolderOpenOutlined,
  InfoCircleOutlined,
  LoadingOutlined,
} from '@ant-design/icons';
import type { ComfyuiInstallDirCheck, LocalComfyuiConfig } from '@/types/settings';
import type { ImageProviderTestResult } from '@/types/plugins';
import { getLocalComfyuiModelDir, testIdAttrs } from './settingsUtils';
import { settingsStyles as S } from './settingsStyles';
import { SettingsCallout } from './SettingsCallout';
import { HardwarePanel } from './HardwarePanel';

export interface LocalComfyuiPanelProps {
  value: LocalComfyuiConfig;
  onChange: (patch: Partial<LocalComfyuiConfig>) => void;
  /** 使用当前草稿测试本地 ComfyUI 连通性 */
  onTest: () => void;
  testing: boolean;
  /** 最近一次测试结果（草稿测试；切换字段后清空） */
  testResult: ImageProviderTestResult | null;
  /** 保存校验失败后为 true，用于在地址为空时显示错误 */
  showValidation: boolean;
}

export const LocalComfyuiPanel: React.FC<LocalComfyuiPanelProps> = ({
  value,
  onChange,
  onTest,
  testing,
  testResult,
  showValidation,
}) => {
  const enabled = value.enabled === true;
  const baseUrlMissing = enabled && !value.baseUrl?.trim();
  const showBaseUrlError = showValidation && baseUrlMissing;
  const modelDir = getLocalComfyuiModelDir(value);
  const [dirCheck, setDirCheck] = useState<{
    phase: 'idle' | 'checking' | 'valid' | 'invalid' | 'error';
    reason?: string;
    result?: ComfyuiInstallDirCheck;
  }>({ phase: 'idle' });

  // 输入安装目录后自动检查是否像 ComfyUI 根目录（防抖 350ms）；为空时不显示任何状态。
  useEffect(() => {
    const raw = (value.installDir ?? '').trim();
    if (!raw) {
      setDirCheck({ phase: 'idle' });
      return;
    }
    let cancelled = false;
    setDirCheck({ phase: 'checking' });
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await window.yiman?.localComfyui?.checkInstallDir?.(raw);
          if (cancelled) return;
          if (!res) {
            setDirCheck({ phase: 'error', reason: '当前环境不支持安装目录检查' });
            return;
          }
          if (res.isComfyUi) setDirCheck({ phase: 'valid', result: res });
          else setDirCheck({ phase: 'invalid', reason: res.reason || '未识别为 ComfyUI 目录', result: res });
        } catch (e) {
          if (cancelled) return;
          setDirCheck({
            phase: 'error',
            reason: e instanceof Error ? e.message : '目录检查失败',
          });
        }
      })();
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [value.installDir]);

  const canBrowseDirectory =
    typeof document !== 'undefined' &&
    document.documentElement.dataset.moguyaRuntime !== 'web' &&
    typeof window.yiman?.dialog?.openDirectory === 'function';

  const browseInstallDir = async () => {
    try {
      const picked = await window.yiman?.dialog?.openDirectory?.();
      if (picked && picked.trim()) onChange({ installDir: picked.trim() });
    } catch {
      /* 用户取消或对话框失败 */
    }
  };

  return (
    <section
      style={S.section}
      aria-labelledby="local-comfyui-title"
      data-testid="local-comfyui-panel"
    >
      <div style={S.sectionHeader}>
        <div style={S.sectionHeaderText}>
          <div id="local-comfyui-title" style={S.sectionTitle}>
            <DesktopOutlined style={S.panelHeaderIcon} />
            本地 ComfyUI
            <Tag
              color={enabled ? 'green' : 'default'}
              variant="filled"
              style={{ marginInlineEnd: 0 }}
              data-testid="local-comfyui-status"
            >
              {enabled ? '已启用' : '未启用'}
            </Tag>
            {testResult ? (
              <Tag
                color={testResult.ok ? 'success' : 'error'}
                variant="filled"
                style={{ marginInlineEnd: 0 }}
                data-testid="local-comfyui-connection-status"
              >
                {testResult.ok ? '连接正常' : '连接失败'}
              </Tag>
            ) : null}
          </div>
          <div style={S.sectionSubtitle}>
            本机运行的单实例 ComfyUI（默认 http://127.0.0.1:8188），供「本地 ComfyUI」类型插件使用
            （例如「物体移除 Qwen-Image」）。蘑菇鸭不负责安装或启动 ComfyUI 本身，请先自行安装并启动；插件所需模型/工作流可在插件详细配置中确认后下载安装到下方填写的安装目录。
          </div>
        </div>
        <Space size={8} wrap>
          <Tooltip title="实际访问当前表单地址的 /system_stats 检查连通性；使用当前草稿，无需先保存。">
            <Button
              icon={<ExperimentOutlined />}
              loading={testing}
              onClick={onTest}
              data-testid="local-comfyui-test"
            >
              测试连接
            </Button>
          </Tooltip>
        </Space>
      </div>

      {/* 连通性测试结果（成功/失败）紧跟标题与状态，便于和「是否启用」一起判断 */}
      {testResult ? (
        <SettingsCallout
          tone={testResult.ok ? 'success' : 'error'}
          testId="local-comfyui-test-result"
          style={{ marginBottom: 14 }}
          title={testResult.ok ? '本地 ComfyUI 连接测试通过' : '本地 ComfyUI 连接测试失败'}
          actions={
            testResult.ok && !enabled ? (
              <Button
                size="small"
                type="primary"
                onClick={() => onChange({ enabled: true })}
                data-testid="local-comfyui-enable-from-test"
              >
                启用本地 ComfyUI
              </Button>
            ) : undefined
          }
        >
          {testResult.ok
            ? `${testResult.message || '已连接本地 ComfyUI'}${
                enabled ? '' : '（尚未启用：启用并保存后，本地 ComfyUI 类型插件才可使用）'
              }`
            : testResult.message ||
              '测试失败，请检查地址与 ComfyUI 是否已启动'}
        </SettingsCallout>
      ) : null}

      <SettingsCallout
        tone="info"
        icon={<InfoCircleOutlined />}
        style={{ marginBottom: 14 }}
      >
        本地 ComfyUI 与「通用配置」中的远程 / 其他 ComfyUI 连接互不影响：这里只保存一份本机连接配置。
        「测试连接」会实际访问你填写的地址（使用当前表单草稿，不必先保存）；插件实际执行时使用已保存的配置。
      </SettingsCallout>

      <div style={S.card}>
        <div style={S.fieldFull}>
          <div style={S.switchRow}>
            <Switch
              {...testIdAttrs('local-comfyui-enabled')}
              checked={enabled}
              onChange={(checked) => onChange({ enabled: checked })}
            />
            <div style={S.switchRowText}>
              <div style={S.switchRowTitle}>启用本地 ComfyUI</div>
              <div style={S.switchRowHint}>
                {enabled
                  ? '已启用：本地 ComfyUI 类型插件可使用该配置执行；请确认地址可访问并已放置模型文件。'
                  : '未启用：本地 ComfyUI 类型插件会显示「待安装或配置」。配置会保留，可随时重新启用。'}
              </div>
            </div>
          </div>
        </div>

        <div style={{ ...S.grid2, marginTop: 14 }}>
          <div style={S.fieldFull}>
            <span style={S.label}>
              地址
              <span style={S.labelHint}>ComfyUI HTTP API 地址</span>
            </span>
            <Input
              value={value.baseUrl ?? ''}
              onChange={(e) => onChange({ baseUrl: e.target.value })}
              placeholder="http://127.0.0.1:8188"
              status={showBaseUrlError ? 'error' : undefined}
              aria-invalid={showBaseUrlError}
              data-testid="local-comfyui-base-url"
            />
            {showBaseUrlError ? (
              <span style={S.errorText} data-testid="local-comfyui-base-url-error">
                已启用本地 ComfyUI，请填写服务地址
              </span>
            ) : (
              <span style={S.hint}>
                本机 ComfyUI 通常为 http://127.0.0.1:8188；若修改过端口，请填写实际地址（可带 /api 前缀）。
              </span>
            )}
          </div>

          <div style={S.field}>
            <span style={S.label}>
              API Key
              <span style={S.labelHint}>可选</span>
            </span>
            <Input.Password
              value={value.apiKey ?? ''}
              onChange={(e) => onChange({ apiKey: e.target.value })}
              placeholder="本地 ComfyUI 一般留空"
              autoComplete="new-password"
              data-testid="local-comfyui-api-key"
            />
            <span style={S.hint}>
              仅保存在本机；如通过反向代理等方式为本地 ComfyUI 增加了鉴权，可在此填写。
            </span>
          </div>

          <div style={S.field}>
            <span style={S.label}>
              默认 Checkpoint
              <span style={S.labelHint}>可选</span>
            </span>
            <Input
              value={value.defaultCheckpoint ?? ''}
              onChange={(e) => onChange({ defaultCheckpoint: e.target.value })}
              placeholder="留空自动选择第一个 Checkpoint"
              data-testid="local-comfyui-default-checkpoint"
            />
            <span style={S.hint}>
              填写 ComfyUI/models/checkpoints 下的模型文件名；留空时自动使用 ComfyUI 返回的第一个 Checkpoint。
            </span>
          </div>

          <div style={S.fieldFull}>
            <span style={S.label}>
              ComfyUI 安装目录
              <span style={S.labelHint}>用于模型路径提示与插件安装检查/下载</span>
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Input
                value={value.installDir ?? ''}
                onChange={(e) => onChange({ installDir: e.target.value })}
                placeholder="例如：D:\ComfyUI"
                data-testid="local-comfyui-install-dir"
                style={{ flex: 1, minWidth: 0 }}
              />
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              {dirCheck.phase === 'checking' ? (
                <LoadingOutlined
                  spin
                  style={{ color: 'rgba(255,255,255,0.5)', fontSize: 16 }}
                  data-testid="local-comfyui-install-dir-checking"
                />
              ) : null}
              {dirCheck.phase === 'valid' ? (
                <Tooltip title="已确认是 ComfyUI 安装目录">
                  <CheckCircleFilled
                    style={{ color: '#52c41a', fontSize: 17 }}
                    data-testid="local-comfyui-install-dir-valid"
                    aria-label="ComfyUI 目录校验通过"
                  />
                </Tooltip>
              ) : null}
              {dirCheck.phase === 'invalid' || dirCheck.phase === 'error' ? (
                <Tooltip title={dirCheck.reason || '未识别为 ComfyUI 目录'}>
                  <ExclamationCircleOutlined
                    style={{ color: '#faad14', fontSize: 17 }}
                    data-testid="local-comfyui-install-dir-invalid"
                    aria-label="安装目录可能不是 ComfyUI 目录"
                  />
                </Tooltip>
              ) : null}
                {canBrowseDirectory ? (
                <Tooltip title="浏览选择 ComfyUI 安装目录">
                  <Button
                    icon={<FolderOpenOutlined />}
                    onClick={() => void browseInstallDir()}
                    data-testid="local-comfyui-install-dir-browse"
                    aria-label="浏览选择 ComfyUI 安装目录"
                  />
                </Tooltip>
                ) : null}
              </div>
            </div>
            <span style={S.hint}>
              用于在下方和插件配置中提示模型放置目录，以及插件「安装检查 / 下载安装」解析目标路径（需填绝对路径）。输入后会即时检查是否为 ComfyUI 目录（存在 models/ 且含 main.py / nodes.py / comfy/ 之一）并显示绿色勾；只读取目录做校验，不会修改或启动 ComfyUI。Web 模式受浏览器限制无法选择目录，请手动粘贴绝对路径；Electron 可点右侧文件夹按钮浏览。
            </span>
            {dirCheck.phase === 'invalid' || dirCheck.phase === 'error' ? (
              <span
                data-testid="local-comfyui-install-dir-hint"
                style={{ ...S.hint, color: 'rgba(250,173,20,0.9)' }}
              >
                {dirCheck.reason}
              </span>
            ) : null}
          </div>
        </div>

        <div style={S.modelPathBox}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              color: 'rgba(255, 255, 255, 0.74)',
              fontSize: 12,
            }}
          >
            <FolderOpenOutlined />
            安装提示：模型文件放置位置
          </div>
          <div style={{ marginTop: 4 }} data-testid="local-comfyui-model-path">
            把局部重绘 Checkpoint 放到：{' '}
            <code style={S.modelPathCode}>{modelDir}</code>
          </div>
          <div style={{ marginTop: 4 }}>
            即 <code style={S.modelPathCode}>&lt;安装目录&gt;/models/checkpoints</code>；未填写安装目录时显示
            「ComfyUI 目录」。本页不会自动下载模型或启动 ComfyUI；插件所需模型/工作流请在插件详细配置的「插件安装检查」中确认后下载，或自行准备并启动本地 ComfyUI。
          </div>
        </div>
      </div>

      {/* 本地显卡与插件量化/显存匹配（只读探测；安装前会按此提示与确认） */}
      <div style={{ marginTop: 20 }}>
        <HardwarePanel />
      </div>

    </section>
  );
};

export default LocalComfyuiPanel;
