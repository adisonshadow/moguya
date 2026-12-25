/**
 * 「蘑菇鸭设置」对话框。
 *
 * 三个主分区：
 *   - 通用配置（general）：应用信息 + 大模型 API + ComfyUI 连接（远程 / 其他）
 *   - 本地 ComfyUI（local-comfyui）：单实例本地 ComfyUI 配置（settings.localComfyui）
 *   - 插件配置（plugins）：插件列表（按类型筛选 / 启用 / 兼容性 / 就绪状态）+ 详情（安装信息 / 配置 / Adjust 面板）
 *
 * 草稿只在 open 变为 true 时从配置读取一次；保存后 refreshConfig() 导致 context config
 * 刷新时不会覆盖正在编辑的草稿（除非重新打开）。草稿更改不会自动保存。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { App, Button, Modal, Space, Spin, Tabs, Tag, Typography } from 'antd';
import type { TabsProps } from 'antd';
import {
  AppstoreOutlined,
  DesktopOutlined,
  InfoCircleOutlined,
  SettingOutlined,
} from '@ant-design/icons';
import type {
  AIModelConfig,
  AISettings,
  ComfyUIConfig,
  LocalComfyuiConfig,
  PluginUserConfig,
} from '@/types/settings';
import type { ImagePluginInfo, ImageProviderTestResult } from '@/types/plugins';
import { useConfigContext } from '@/contexts/ConfigContext';
import { getAISettings, saveAISettings } from '@/utils/settingsStorage';
import { listImagePlugins, testImageProvider } from '@/utils/pluginApi';
import ModelApiSection from './ModelApiSection';
import ComfyUiSection from './ComfyUiSection';
import LocalComfyuiPanel from './LocalComfyuiPanel';
import PluginManagerPanel from './PluginManagerPanel';
import {
  collectSettingsIssues,
  createDefaultLocalComfyui,
  createEmptyComfyConfig,
  createEmptyModel,
  issueFieldTestId,
  issueTargetTab,
  normalizeDraft,
  normalizeForSave,
  normalizeSettingsTab,
  scrollSettingsBodyToTop,
} from './settingsUtils';
import type { SettingsTab } from './settingsUtils';
import { settingsStyles as S } from './settingsStyles';

const { Text } = Typography;

export interface ApiSettingsModalProps {
  open: boolean;
  onClose: () => void;
  /** 'general' | 'local-comfyui' | 'plugins'；兼容旧值 'api'（映射到 general） */
  initialTab?: 'general' | 'local-comfyui' | 'plugins' | 'api';
  onSaved?: () => void;
}

/** 顶部应用信息卡：版本、运行模式与数据存储说明 */
const AppInfoCard: React.FC = () => {
  const isWeb =
    typeof document !== 'undefined' &&
    document.documentElement.dataset.moguyaRuntime === 'web';
  const runtimeLabel = isWeb ? 'Web 本地模式' : '桌面应用（Electron）';
  const version =
    typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : '0.0.0';

  return (
    <div style={S.appInfoCard} data-testid="settings-app-info">
      <span style={S.appInfoIcon}>
        <SettingOutlined />
      </span>
      <div style={S.appInfoBody}>
        <div style={S.appInfoTitleRow}>
          <span style={S.appInfoTitle}>蘑菇鸭</span>
          <Tag
            color="blue"
            variant="filled"
            style={{ marginInlineEnd: 0 }}
            data-testid="settings-app-version"
          >
            v{version}
          </Tag>
          <Tag
            color={isWeb ? 'cyan' : 'geekblue'}
            variant="filled"
            style={{ marginInlineEnd: 0 }}
            data-testid="settings-app-runtime"
          >
            {runtimeLabel}
          </Tag>
        </div>
        <div style={S.appInfoDesc}>
          <strong style={{ ...S.appInfoDescStrong, fontWeight: 600 }}>配置和密钥仅存本机</strong>
          （本机数据目录），不会上传云端或写入日志；图像操作只通过你配置的大模型 API 或 ComfyUI 执行。
        </div>
        <div style={{ ...S.appInfoDesc, marginTop: 2 }}>
          设置分为三块：<strong style={{ ...S.appInfoDescStrong, fontWeight: 600 }}>通用配置</strong>
          （大模型 API 与远程 / 其他 ComfyUI 连接）、
          <strong style={{ ...S.appInfoDescStrong, fontWeight: 600 }}>本地 ComfyUI</strong>
          （本机单实例连接）、
          <strong style={{ ...S.appInfoDescStrong, fontWeight: 600 }}>插件配置</strong>
          （插件列表、安装信息与详细参数）。修改后点击底部「保存」才会生效。
        </div>
      </div>
    </div>
  );
};

/** 通用配置页签顶部的测试/生效说明 */
const GeneralSafetyNotice: React.FC = () => (
  <div style={S.notice} data-testid="api-settings-notice">
    <InfoCircleOutlined style={S.noticeIcon} />
    <div>
      <div>
        大模型 API 与远程 / 其他 ComfyUI 连接统一在「通用配置」管理；本机 ComfyUI 请使用「本地
        ComfyUI」页签。插件本身在「插件配置」中启用并选择后端。
      </div>
      <div>
        大模型「测试配置」只检查配置完整性、不产生费用；ComfyUI「测试连接」会实际访问所填地址。
        测试使用表单当前草稿（未保存也可测试）；插件实际执行使用已保存配置，修改后请先保存。
      </div>
    </div>
  </div>
);

export const ApiSettingsModal: React.FC<ApiSettingsModalProps> = ({
  open,
  onClose,
  initialTab = 'general',
  onSaved,
}) => {
  const { message } = App.useApp();
  const { config, refreshConfig } = useConfigContext();

  const [draft, setDraft] = useState<AISettings | null>(null);
  const [activeTab, setActiveTab] = useState<SettingsTab>(() =>
    normalizeSettingsTab(initialTab),
  );
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showValidation, setShowValidation] = useState(false);

  const [plugins, setPlugins] = useState<ImagePluginInfo[]>([]);
  const [pluginsLoading, setPluginsLoading] = useState(false);
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null);

  const [testingLlmIds, setTestingLlmIds] = useState<string[]>([]);
  const [testingComfyIds, setTestingComfyIds] = useState<string[]>([]);
  const [localTesting, setLocalTesting] = useState(false);
  const [localTestResult, setLocalTestResult] = useState<ImageProviderTestResult | null>(
    null,
  );

  /** 保存后 refreshConfig 会更新 config；草稿只在 open 时读取，因此用 ref 取打开瞬间的最新值 */
  const configRef = useRef(config);
  configRef.current = config;
  const initialTabRef = useRef(initialTab);
  initialTabRef.current = initialTab;

  /** 防止同一 provider 的测试请求重复并发 */
  const inFlightTestsRef = useRef<Set<string>>(new Set());
  const pluginRequestRef = useRef(0);
  const localTestSeqRef = useRef(0);
  const localTestInFlightRef = useRef(false);

  // ---------- 读取配置 / 插件 ----------

  useEffect(() => {
    if (!open) {
      setDraft(null);
      setLoadingConfig(false);
      setShowValidation(false);
      setTestingLlmIds([]);
      setTestingComfyIds([]);
      setLocalTesting(false);
      setLocalTestResult(null);
      setSelectedPluginId(null);
      inFlightTestsRef.current.clear();
      localTestSeqRef.current += 1;
      localTestInFlightRef.current = false;
      return;
    }

    let cancelled = false;
    setActiveTab(normalizeSettingsTab(initialTabRef.current));
    setShowValidation(false);
    setTestingLlmIds([]);
    setTestingComfyIds([]);
    setLocalTesting(false);
    setLocalTestResult(null);
    setSelectedPluginId(null);
    inFlightTestsRef.current.clear();
    localTestSeqRef.current += 1;
    localTestInFlightRef.current = false;
    setDraft(null);
    setLoadingConfig(true);

    // 优先使用 ConfigContext 中的 config；为 null 时再直接读一次存储。
    const contextConfig = configRef.current;
    if (contextConfig) {
      setDraft(normalizeDraft(contextConfig));
      setLoadingConfig(false);
      return () => {
        cancelled = true;
      };
    }

    void (async () => {
      let loaded: AISettings | null = null;
      try {
        loaded = await getAISettings();
      } catch (e) {
        console.error('[ApiSettingsModal] 读取配置失败', e);
      }
      if (cancelled) return;
      setDraft(normalizeDraft(loaded));
      setLoadingConfig(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [open]);

  const loadPlugins = useCallback(async () => {
    const requestId = ++pluginRequestRef.current;
    setPluginsLoading(true);
    try {
      const list = await listImagePlugins();
      if (requestId !== pluginRequestRef.current) return;
      setPlugins(Array.isArray(list) ? list : []);
    } catch (e) {
      console.error('[ApiSettingsModal] 读取插件列表失败', e);
      if (requestId === pluginRequestRef.current) setPlugins([]);
    } finally {
      if (requestId === pluginRequestRef.current) setPluginsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadPlugins();
    return () => {
      // 关闭后让仍在途的请求结果失效
      pluginRequestRef.current += 1;
    };
  }, [open, loadPlugins]);

  // ---------- 测试（使用当前草稿，未保存也可测试） ----------

  const showTestResult = useCallback(
    (result: ImageProviderTestResult) => {
      const text = (result.message || '').trim() || (result.ok ? '测试通过' : '测试失败');
      message.open({
        key: 'api-settings-test-result',
        type: result.ok ? 'success' : 'error',
        content: (
          <span
            style={{
              display: 'inline-block',
              maxWidth: 560,
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              lineHeight: 1.6,
            }}
          >
            {text}
          </span>
        ),
        duration: result.ok ? 4 : 6,
      });
    },
    [message],
  );

  const runProviderTest = useCallback(
    async (
      kind: 'llm' | 'comfyui',
      id: string,
      draftConfig?: AIModelConfig | ComfyUIConfig,
    ) => {
      if (!id) return;
      const flightKey = `${kind}:${id}`;
      if (inFlightTestsRef.current.has(flightKey)) return;
      inFlightTestsRef.current.add(flightKey);

      if (kind === 'llm') {
        setTestingLlmIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
      } else {
        setTestingComfyIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
      }

      try {
        // 草稿测试：尚未保存的新增/修改配置也能立即验证；插件实际执行仍读取已保存配置。
        const result =
          kind === 'llm'
            ? await testImageProvider({
                kind,
                id,
                ...(draftConfig ? { config: draftConfig as AIModelConfig } : {}),
              })
            : await testImageProvider({
                kind,
                id,
                ...(draftConfig ? { config: draftConfig as ComfyUIConfig } : {}),
              });
        showTestResult(result);
      } catch (e) {
        showTestResult({ ok: false, message: e instanceof Error ? e.message : String(e) });
      } finally {
        inFlightTestsRef.current.delete(flightKey);
        if (kind === 'llm') {
          setTestingLlmIds((prev) => prev.filter((item) => item !== id));
        } else {
          setTestingComfyIds((prev) => prev.filter((item) => item !== id));
        }
      }
    },
    [showTestResult],
  );

  const handleTestModel = useCallback(
    (model: AIModelConfig) => {
      void runProviderTest('llm', model.id, model);
    },
    [runProviderTest],
  );

  const handleTestComfy = useCallback(
    (comfy: ComfyUIConfig) => {
      void runProviderTest('comfyui', comfy.id, comfy);
    },
    [runProviderTest],
  );

  /** 本地 ComfyUI 测试：内联展示结果（草稿测试） */
  const handleTestLocal = useCallback(async () => {
    const local = draft?.localComfyui;
    if (!local || localTestInFlightRef.current) return;
    localTestInFlightRef.current = true;
    const seq = ++localTestSeqRef.current;
    setLocalTesting(true);
    setLocalTestResult(null);
    try {
      const result = await testImageProvider({
        kind: 'comfyui',
        id: 'local',
        config: local,
      });
      if (seq === localTestSeqRef.current) setLocalTestResult(result);
    } catch (e) {
      if (seq === localTestSeqRef.current) {
        setLocalTestResult({
          ok: false,
          message: e instanceof Error ? e.message : String(e),
        });
      }
    } finally {
      if (seq === localTestSeqRef.current) {
        localTestInFlightRef.current = false;
        setLocalTesting(false);
      }
    }
  }, [draft]);

  // ---------- 编辑草稿：大模型 / ComfyUI / 本地 ComfyUI / 插件 ----------

  const handleAddModel = () => {
    const nextIndex = draft?.models.length ?? 0;
    setDraft((prev) => {
      const base = prev ?? normalizeDraft(null);
      return {
        ...base,
        models: [...base.models, createEmptyModel(base.models.map((model) => model.id))],
      };
    });
    window.setTimeout(() => {
      document
        .querySelector(`[data-testid="llm-card-${nextIndex}"]`)
        ?.scrollIntoView({ block: 'nearest' });
    }, 60);
  };

  const handleRemoveModel = (index: number) => {
    setDraft((prev) =>
      prev
        ? { ...prev, models: prev.models.filter((_, itemIndex) => itemIndex !== index) }
        : prev,
    );
  };

  const handleUpdateModel = (index: number, patch: Partial<AIModelConfig>) => {
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            models: prev.models.map((model, itemIndex) =>
              itemIndex === index ? { ...model, ...patch } : model,
            ),
          }
        : prev,
    );
  };

  const handleAddComfy = () => {
    const nextIndex = draft?.comfyuiConfigs?.length ?? 0;
    setDraft((prev) => {
      const base = prev ?? normalizeDraft(null);
      const existing = base.comfyuiConfigs ?? [];
      return {
        ...base,
        comfyuiConfigs: [
          ...existing,
          createEmptyComfyConfig(existing.map((config) => config.id)),
        ],
      };
    });
    window.setTimeout(() => {
      document
        .querySelector(`[data-testid="comfyui-card-${nextIndex}"]`)
        ?.scrollIntoView({ block: 'nearest' });
    }, 60);
  };

  const handleRemoveComfy = (index: number) => {
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            comfyuiConfigs: (prev.comfyuiConfigs ?? []).filter(
              (_, itemIndex) => itemIndex !== index,
            ),
          }
        : prev,
    );
  };

  const handleUpdateComfy = (index: number, patch: Partial<ComfyUIConfig>) => {
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            comfyuiConfigs: (prev.comfyuiConfigs ?? []).map((config, itemIndex) =>
              itemIndex === index ? { ...config, ...patch } : config,
            ),
          }
        : prev,
    );
  };

  const handleUpdateLocal = useCallback((patch: Partial<LocalComfyuiConfig>) => {
    // 字段变化后旧测试结果失效，并让仍在途的旧测试请求作废。
    localTestSeqRef.current += 1;
    localTestInFlightRef.current = false;
    setLocalTesting(false);
    setLocalTestResult(null);
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            localComfyui: {
              ...(prev.localComfyui ?? createDefaultLocalComfyui()),
              ...patch,
            },
          }
        : prev,
    );
  }, []);

  const handleUpdatePluginConfig = useCallback(
    (pluginId: string, patch: Partial<PluginUserConfig>) => {
      setDraft((prev) => {
        if (!prev) return prev;
        const pluginSettings = prev.pluginSettings ?? {};
        const current = pluginSettings[pluginId] ?? {};
        return {
          ...prev,
          pluginSettings: {
            ...pluginSettings,
            [pluginId]: { ...current, ...patch },
          },
        };
      });
    },
    [],
  );

  const handleSelectPlugin = useCallback((pluginId: string | null) => {
    setSelectedPluginId(pluginId);
  }, []);

  // ---------- 页签 ----------

  const handleTabChange = useCallback((key: string) => {
    setActiveTab(normalizeSettingsTab(key));
    scrollSettingsBodyToTop();
  }, []);

  // ---------- 保存 / 取消 ----------

  const handleCancel = () => {
    if (saving) return;
    onClose();
  };

  const handleSave = async () => {
    if (saving || loadingConfig || !draft) return;

    const issues = collectSettingsIssues(draft);
    if (issues.length > 0) {
      setShowValidation(true);
      const first = issues[0]!;
      const targetTab = issueTargetTab(first);
      if (activeTab !== targetTab) setActiveTab(targetTab);
      message.warning(
        issues.length > 1
          ? `${first.message}（另有 ${issues.length - 1} 项待修正）`
          : first.message,
      );
      // 切到对应页签后，滚动并聚焦到第一处错误，避免用户找不到未通过的字段。
      window.setTimeout(() => {
        const el = document.querySelector<HTMLElement>(
          `[data-testid="${issueFieldTestId(first)}"]`,
        );
        if (!el) return;
        el.scrollIntoView({ block: 'center' });
        el.focus({ preventScroll: true });
      }, 200);
      return;
    }

    setSaving(true);
    try {
      const payload = normalizeForSave(draft);
      const result = await saveAISettings(payload);
      if (!result?.ok) {
        message.error(result?.error || '保存失败，请稍后重试');
        return;
      }

      // refreshConfig 只更新 ConfigContext；草稿只在打开时读取，因此不会被覆盖。
      await refreshConfig();
      onSaved?.();
      message.success('设置已保存');
      setShowValidation(false);
      onClose();
    } catch (e) {
      console.error('[ApiSettingsModal] 保存失败', e);
      message.error(e instanceof Error ? `保存失败：${e.message}` : '保存失败，请稍后重试');
    } finally {
      setSaving(false);
    }
  };

  // ---------- 渲染 ----------

  const footer = (
    <div style={S.footer}>
      <span style={S.footerNote}>修改保存后生效 · 配置与密钥仅保存在本机数据目录</span>
      <Space size={8}>
        <Button onClick={handleCancel} disabled={saving} data-testid="settings-cancel">
          取消
        </Button>
        <Button
          type="primary"
          loading={saving}
          disabled={loadingConfig || !draft}
          onClick={() => {
            void handleSave();
          }}
          data-testid="settings-save"
        >
          保存
        </Button>
      </Space>
    </div>
  );

  const localComfyui = draft?.localComfyui ?? createDefaultLocalComfyui();

  const tabLabel = (
    icon: React.ReactNode,
    label: string,
    testId: string,
  ): React.ReactNode => (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      {icon}
      <span data-testid={testId}>{label}</span>
    </span>
  );

  const tabItems: NonNullable<TabsProps['items']> = draft
    ? [
        {
          key: 'general',
          label: tabLabel(<SettingOutlined />, '通用配置', 'settings-tab-general'),
          children: (
            <div data-testid="settings-general-tab">
              <AppInfoCard />
              <GeneralSafetyNotice />
              <ModelApiSection
                models={draft.models}
                testingIds={testingLlmIds}
                showValidation={showValidation}
                onAdd={handleAddModel}
                onRemove={handleRemoveModel}
                onUpdate={handleUpdateModel}
                onTest={handleTestModel}
              />
              <ComfyUiSection
                configs={draft.comfyuiConfigs ?? []}
                testingIds={testingComfyIds}
                showValidation={showValidation}
                onAdd={handleAddComfy}
                onRemove={handleRemoveComfy}
                onUpdate={handleUpdateComfy}
                onTest={handleTestComfy}
                onGoToLocal={() => handleTabChange('local-comfyui')}
              />
            </div>
          ),
        },
        {
          key: 'local-comfyui',
          label: tabLabel(<DesktopOutlined />, '本地 ComfyUI', 'settings-tab-local-comfyui'),
          children: (
            <div data-testid="settings-local-comfyui-tab">
              <LocalComfyuiPanel
                value={localComfyui}
                onChange={handleUpdateLocal}
                onTest={() => {
                  void handleTestLocal();
                }}
                testing={localTesting}
                testResult={localTestResult}
                showValidation={showValidation}
              />
            </div>
          ),
        },
        {
          key: 'plugins',
          label: tabLabel(<AppstoreOutlined />, '插件配置', 'settings-tab-plugins'),
          children: (
            <div data-testid="settings-plugins-tab">
              <PluginManagerPanel
                plugins={plugins}
                loading={pluginsLoading}
                draft={draft}
                onRefresh={() => {
                  void loadPlugins();
                }}
                onUpdatePluginConfig={handleUpdatePluginConfig}
                onGoToTab={handleTabChange}
                onPluginsChanged={() => {
                  void loadPlugins();
                }}
                selectedPluginId={selectedPluginId}
                onSelectPlugin={handleSelectPlugin}
              />
            </div>
          ),
        },
      ]
    : [];

  return (
    <Modal
      open={open}
      onCancel={handleCancel}
      title={
        <Space size={8}>
          <SettingOutlined style={{ color: '#8cc8ff' }} />
          <span>配置</span>
          <Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
            蘑菇鸭设置
          </Text>
        </Space>
      }
      width={1020}
      centered
      destroyOnHidden
      footer={footer}
      className="api-settings-modal"
      rootClassName="api-settings-modal-root"
      mask={{ closable: !saving }}
      keyboard={!saving}
      closable={!saving}
      styles={{
        body: {
          paddingTop: 8,
          paddingBottom: 4,
          maxHeight: 'min(78vh, 760px)',
          overflowY: 'auto',
          paddingRight: 14,
        },
      }}
    >
      <div data-testid="api-settings-modal">
        {loadingConfig || !draft ? (
          <div style={S.centerBox} data-testid="api-settings-loading">
            <Spin />
            <span>正在读取本机配置…</span>
          </div>
        ) : (
          <Tabs activeKey={activeTab} onChange={handleTabChange} items={tabItems} />
        )}
      </div>
    </Modal>
  );
};

export default ApiSettingsModal;
