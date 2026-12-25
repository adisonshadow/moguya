/**
 * 「通用配置」页签：远程 / 其他 ComfyUI 连接列表。
 * 本机 ComfyUI 单列在「本地 ComfyUI」页签（由 LocalComfyuiPanel 编辑）。
 * 每条连接可编辑名称/地址/API Key/默认 Checkpoint/启用状态，并可测试连接与删除。
 */
import React from 'react';
import { Button, Input, Space, Switch, Tag, Tooltip } from 'antd';
import {
  CloudServerOutlined,
  DeleteOutlined,
  DesktopOutlined,
  ExperimentOutlined,
  PlusOutlined,
} from '@ant-design/icons';
import type { ComfyUIConfig } from '@/types/settings';
import { getComfyFieldErrors, testIdAttrs } from './settingsUtils';
import { settingsStyles as S } from './settingsStyles';

export interface ComfyUiSectionProps {
  configs: ComfyUIConfig[];
  /** 正在测试的连接 id（按钮 loading） */
  testingIds: string[];
  /** 保存校验失败后为 true，用于在字段下方显示错误提示 */
  showValidation: boolean;
  onAdd: () => void;
  onRemove: (index: number) => void;
  onUpdate: (index: number, patch: Partial<ComfyUIConfig>) => void;
  onTest: (config: ComfyUIConfig) => void;
  /** 跳转到「本地 ComfyUI」页签（引导本机 ComfyUI 用户去单独配置） */
  onGoToLocal?: () => void;
}

export const ComfyUiSection: React.FC<ComfyUiSectionProps> = ({
  configs,
  testingIds,
  showValidation,
  onAdd,
  onRemove,
  onUpdate,
  onTest,
  onGoToLocal,
}) => {
  return (
    <section style={S.section} aria-labelledby="comfyui-section-title" data-testid="comfyui-section">
      <div style={S.sectionHeader}>
        <div style={S.sectionHeaderText}>
          <div id="comfyui-section-title" style={S.sectionTitle}>
            <CloudServerOutlined style={{ fontSize: 15, color: '#8cc8ff' }} />
            ComfyUI 连接（远程 / 其他）
            <span style={S.countPill} data-testid="comfyui-count">
              {configs.length}
            </span>
          </div>
          <div style={S.sectionSubtitle}>
            远程或其他机器上的 ComfyUI HTTP API；启用并填写地址后，供「ComfyUI」类型插件选用，工作流由插件提供。
            如果 ComfyUI 运行在本机，请到「本地 ComfyUI」页签单独配置。
          </div>
          {onGoToLocal ? (
            <div style={{ marginTop: 5 }}>
              <Button
                type="link"
                size="small"
                icon={<DesktopOutlined />}
                onClick={onGoToLocal}
                data-testid="comfyui-go-local"
                style={{ paddingInline: 0, height: 22 }}
              >
                本机 ComfyUI？去「本地 ComfyUI」页签配置
              </Button>
            </div>
          ) : null}
        </div>
        <Button icon={<PlusOutlined />} onClick={onAdd} data-testid="add-comfyui">
          添加 ComfyUI 连接
        </Button>
      </div>

      {configs.length === 0 ? (
        <div style={S.emptyBox} data-testid="comfyui-empty">
          <div style={S.emptyTitle}>还没有 ComfyUI 连接</div>
          <div style={S.emptyDesc}>
            这里用于远程 / 其他机器上的 ComfyUI（如局域网主机、Comfy Cloud）。添加并启用后，ComfyUI
            类型插件即可选用它；如果 ComfyUI 就在本机，请使用「本地 ComfyUI」页签。
          </div>
        </div>
      ) : (
        configs.map((config, index) => {
          const errors = getComfyFieldErrors(config);
          const showError = showValidation;
          const testing = testingIds.includes(config.id);
          const enabled = config.enabled !== false;

          return (
            <div key={config.id || index} style={S.card} data-testid={`comfyui-card-${index}`}>
              <div style={S.cardHeader}>
                <div style={S.cardHeaderLeft}>
                  <span style={S.indexChip}>{index + 1}</span>
                  <span style={S.cardTitle}>远程 / 其他 ComfyUI</span>
                  {enabled ? (
                    <Tag color="green" variant="filled" style={{ marginInlineEnd: 0 }}>
                      已启用
                    </Tag>
                  ) : (
                    <Tag color="default" variant="filled" style={{ marginInlineEnd: 0 }}>
                      已停用
                    </Tag>
                  )}
                </div>
                <Space size={6} wrap>
                    <Tooltip title="实际访问当前表单地址的 /system_stats 检查连通性；保存后插件执行才会使用新配置。">
                    <Button
                      size="small"
                      icon={<ExperimentOutlined />}
                      loading={testing}
                      onClick={() => onTest(config)}
                      data-testid={`comfy-test-${index}`}
                    >
                      测试连接
                    </Button>
                  </Tooltip>
                  <Button
                    size="small"
                    type="text"
                    danger
                    icon={<DeleteOutlined />}
                    onClick={() => onRemove(index)}
                    title="从当前草稿中移除，点击「保存」后生效"
                    data-testid={`comfy-delete-${index}`}
                  >
                    删除
                  </Button>
                </Space>
              </div>

              <div style={S.grid2}>
                <div style={S.field}>
                  <span style={S.label}>名称</span>
                  <Input
                    value={config.name ?? ''}
                    onChange={(e) => onUpdate(index, { name: e.target.value })}
                    placeholder="例如：远程 ComfyUI / Comfy Cloud"
                    allowClear
                    data-testid={`comfy-name-${index}`}
                  />
                </div>

                <div style={S.field}>
                  <span style={S.label}>启用</span>
                  <div style={S.inlineRow}>
                    <Switch
                      {...testIdAttrs(`comfy-enabled-${index}`)}
                      checked={enabled}
                      onChange={(checked) => onUpdate(index, { enabled: checked })}
                    />
                    <span style={S.hint}>
                      {enabled
                        ? '已启用：ComfyUI 类型插件可把该连接作为后端。'
                        : '已停用：ComfyUI 类型插件不会使用该连接，但配置仍会保留。'}
                    </span>
                  </div>
                </div>

                <div style={S.fieldFull}>
                  <span style={S.label}>地址</span>
                  <Input
                    value={config.baseUrl ?? ''}
                    onChange={(e) => onUpdate(index, { baseUrl: e.target.value })}
                    placeholder="http://127.0.0.1:8188"
                    status={showError && errors.baseUrl ? 'error' : undefined}
                    aria-invalid={showError && Boolean(errors.baseUrl)}
                    data-testid={`comfy-base-url-${index}`}
                  />
                  {showError && errors.baseUrl ? (
                    <span style={S.errorText} data-testid={`comfy-base-url-error-${index}`}>
                      {errors.baseUrl}
                    </span>
                  ) : (
                    <span style={S.hint}>
                      填写远程 / 其他 ComfyUI 的地址（可带 /api 前缀）。本机 ComfyUI
                      请到「本地 ComfyUI」页签配置，不要在这里重复添加。
                    </span>
                  )}
                </div>

                <div style={S.field}>
                  <span style={S.label}>
                    API Key
                    <span style={S.labelHint}>可选</span>
                  </span>
                  <Input.Password
                    value={config.apiKey ?? ''}
                    onChange={(e) => onUpdate(index, { apiKey: e.target.value })}
                    placeholder="远程 / Comfy Cloud 才需要；没有可留空"
                    autoComplete="new-password"
                    data-testid={`comfy-api-key-${index}`}
                  />
                  <span style={S.hint}>仅保存在本机数据目录，不会写入日志。</span>
                </div>

                <div style={S.field}>
                  <span style={S.label}>
                    默认 Checkpoint
                    <span style={S.labelHint}>可选</span>
                  </span>
                  <Input
                    value={config.defaultCheckpoint ?? ''}
                    onChange={(e) => onUpdate(index, { defaultCheckpoint: e.target.value })}
                    placeholder="留空自动选择第一个 Checkpoint"
                    data-testid={`comfy-default-checkpoint-${index}`}
                  />
                  <span style={S.hint}>
                    留空时自动使用 ComfyUI 返回的第一个 Checkpoint；也可填写文件名手动指定。
                  </span>
                </div>
              </div>
            </div>
          );
        })
      )}
    </section>
  );
};

export default ComfyUiSection;
