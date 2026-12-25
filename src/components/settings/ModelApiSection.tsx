/**
 * 「通用配置」页签：大模型 API 配置列表。
 * 每条配置可编辑名称/地址/密钥/模型/协议/能力 tag/本地服务，并可测试与删除。
 */
import React from 'react';
import { Button, Checkbox, Input, Select, Space, Switch, Tag, Tooltip } from 'antd';
import { DeleteOutlined, ExperimentOutlined, PlusOutlined } from '@ant-design/icons';
import type { AIModelConfig, ImageApiProtocol } from '@/types/settings';
import { CAPABILITY_TAGS } from '@/types/settings';
import { getLlmFieldErrors, PROTOCOL_OPTIONS, testIdAttrs } from './settingsUtils';
import { settingsStyles as S } from './settingsStyles';

export interface ModelApiSectionProps {
  models: AIModelConfig[];
  /** 正在测试的配置 id（按钮 loading） */
  testingIds: string[];
  /** 保存校验失败后为 true，用于在字段下方显示错误提示 */
  showValidation: boolean;
  onAdd: () => void;
  onRemove: (index: number) => void;
  onUpdate: (index: number, patch: Partial<AIModelConfig>) => void;
  onTest: (model: AIModelConfig) => void;
}

export const ModelApiSection: React.FC<ModelApiSectionProps> = ({
  models,
  testingIds,
  showValidation,
  onAdd,
  onRemove,
  onUpdate,
  onTest,
}) => {
  return (
    <section style={S.section} aria-labelledby="llm-models-section-title" data-testid="llm-section">
      <div style={S.sectionHeader}>
        <div style={S.sectionHeaderText}>
          <div id="llm-models-section-title" style={S.sectionTitle}>
            大模型 API
            <span style={S.countPill} data-testid="llm-count">
              {models.length}
            </span>
          </div>
          <div style={S.sectionSubtitle}>
            OpenAI 兼容接口；按「能力 tag」匹配大模型类型插件的后端。可添加多个，分别用于不同协议或模型。
          </div>
        </div>
        <Button icon={<PlusOutlined />} onClick={onAdd} data-testid="add-llm-model">
          添加大模型 API
        </Button>
      </div>

      {models.length === 0 ? (
        <div style={S.emptyBox} data-testid="llm-empty">
          <div style={S.emptyTitle}>还没有大模型 API 配置</div>
          <div style={S.emptyDesc}>
            点击右上角「添加大模型 API」，填写兼容 OpenAI 的地址与模型，并勾选「去水印」「图像编辑」等能力，
            大模型类型插件即可把它用作后端。
          </div>
        </div>
      ) : (
        models.map((model, index) => {
          const errors = getLlmFieldErrors(model);
          const keyMissing = model.isLocal !== true && !model.apiKey?.trim();
          const showError = showValidation;
          const testing = testingIds.includes(model.id);

          return (
            <div key={model.id || index} style={S.card} data-testid={`llm-card-${index}`}>
              <div style={S.cardHeader}>
                <div style={S.cardHeaderLeft}>
                  <span style={S.indexChip}>{index + 1}</span>
                  <span style={S.cardTitle}>大模型 API</span>
                  {model.isLocal ? (
                    <Tag color="green" variant="filled" style={{ marginInlineEnd: 0 }}>
                      本地服务
                    </Tag>
                  ) : null}
                  <Tag color="blue" variant="filled" style={{ marginInlineEnd: 0 }}>
                    {model.protocol === 'openai-chat' ? 'Chat Completions' : 'Images Edits'}
                  </Tag>
                </div>
                <Space size={6} wrap>
                    <Tooltip title="按当前表单内容检查配置完整性，不发起计费请求；保存后插件执行才会使用新配置。">
                    <Button
                      size="small"
                      icon={<ExperimentOutlined />}
                      loading={testing}
                      onClick={() => onTest(model)}
                      data-testid={`llm-test-${index}`}
                    >
                      测试配置
                    </Button>
                  </Tooltip>
                  <Button
                    size="small"
                    type="text"
                    danger
                    icon={<DeleteOutlined />}
                    onClick={() => onRemove(index)}
                    title="从当前草稿中移除，点击「保存」后生效"
                    data-testid={`llm-delete-${index}`}
                  >
                    删除
                  </Button>
                </Space>
              </div>

              <div style={S.grid2}>
                <div style={S.field}>
                  <span style={S.label}>名称</span>
                  <Input
                    value={model.name ?? ''}
                    onChange={(e) => onUpdate(index, { name: e.target.value })}
                    placeholder="例如：Gemini 2.5 Flash Image"
                    allowClear
                    data-testid={`llm-name-${index}`}
                  />
                </div>

                <div style={S.field}>
                  <span style={S.label}>
                    模型名称
                    <span style={S.labelHint}>model</span>
                  </span>
                  <Input
                    value={model.model ?? ''}
                    onChange={(e) => onUpdate(index, { model: e.target.value })}
                    placeholder="例如：gpt-image-1 / gemini-2.5-flash-image"
                    status={showError && errors.model ? 'error' : undefined}
                    aria-invalid={showError && Boolean(errors.model)}
                    data-testid={`llm-model-${index}`}
                  />
                  {showError && errors.model ? (
                    <span style={S.errorText} data-testid={`llm-model-error-${index}`}>
                      {errors.model}
                    </span>
                  ) : (
                    <span style={S.hint}>请求体中的 model 字段，填写网关实际支持的模型 ID。</span>
                  )}
                </div>

                <div style={S.fieldFull}>
                  <span style={S.label}>API 地址</span>
                  <Input
                    value={model.apiUrl ?? ''}
                    onChange={(e) => onUpdate(index, { apiUrl: e.target.value })}
                    placeholder="https://api.openai.com/v1（也可填完整 endpoint）"
                    status={showError && errors.apiUrl ? 'error' : undefined}
                    aria-invalid={showError && Boolean(errors.apiUrl)}
                    data-testid={`llm-api-url-${index}`}
                  />
                  {showError && errors.apiUrl ? (
                    <span style={S.errorText} data-testid={`llm-api-url-error-${index}`}>
                      {errors.apiUrl}
                    </span>
                  ) : (
                    <span style={S.hint}>
                      可填 base（自动拼接 /images/edits 或 /chat/completions），也可直接填完整 endpoint。
                    </span>
                  )}
                </div>

                <div style={S.field}>
                  <span style={S.label}>
                    API Key
                    <span style={S.labelHint}>仅保存在本机</span>
                  </span>
                  <Input.Password
                    value={model.apiKey ?? ''}
                    onChange={(e) => onUpdate(index, { apiKey: e.target.value })}
                    placeholder={model.isLocal ? '本地服务可留空' : 'sk-...（非本地服务必填）'}
                    autoComplete="new-password"
                    status={showError && errors.apiKey ? 'error' : keyMissing ? 'warning' : undefined}
                    aria-invalid={showError && Boolean(errors.apiKey)}
                    data-testid={`llm-api-key-${index}`}
                  />
                  {showError && errors.apiKey ? (
                    <span style={S.errorText} data-testid={`llm-api-key-error-${index}`}>
                      {errors.apiKey}
                    </span>
                  ) : keyMissing ? (
                    <span style={S.warnText}>非本地服务必填；本地部署可开启「本地服务」后留空。</span>
                  ) : (
                    <span style={S.hint}>仅保存在本机数据目录，不会写入日志。</span>
                  )}
                </div>

                <div style={S.field}>
                  <span style={S.label}>协议</span>
                  <Select
                    {...testIdAttrs(`llm-protocol-${index}`)}
                    value={model.protocol === 'openai-chat' ? 'openai-chat' : 'openai-images'}
                    onChange={(value) => onUpdate(index, { protocol: value as ImageApiProtocol })}
                    options={PROTOCOL_OPTIONS}
                    style={{ width: '100%' }}
                  />
                  <span style={S.hint}>
                    Images Edits 以 multipart 上传图片；Chat Completions 适合多模态返回图片的模型。
                  </span>
                </div>

                <div style={S.field}>
                  <span style={S.label}>本地服务</span>
                  <div style={S.inlineRow}>
                    <Switch
                      {...testIdAttrs(`llm-local-${index}`)}
                      checked={model.isLocal === true}
                      onChange={(checked) => onUpdate(index, { isLocal: checked })}
                    />
                    <span style={S.hint}>
                      {model.isLocal
                        ? '本地部署：允许不填 API Key，请求不带 Authorization。'
                        : '关闭时按远程服务校验 API Key，并携带 Authorization。'}
                    </span>
                  </div>
                </div>

                <div style={S.fieldFull}>
                  <span style={S.label}>
                    能力 tag
                    <span style={S.labelHint}>插件按能力 tag 匹配可用的大模型 API</span>
                  </span>
                  <Checkbox.Group
                    data-testid={`llm-capabilities-${index}`}
                    options={CAPABILITY_TAGS.map((tag) => ({
                      label: tag.label,
                      value: tag.key,
                      style: { marginInlineStart: 0 },
                    }))}
                    value={model.capabilityKeys ?? []}
                    onChange={(values) =>
                      onUpdate(index, { capabilityKeys: (values as string[]).map(String) })
                    }
                    style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 16px' }}
                  />
                  <span style={S.hint}>
                    例如图像编辑类插件可按「去水印」「图像编辑」等能力 tag 匹配；未勾选任何能力时，该配置不会被插件使用。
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

export default ModelApiSection;
