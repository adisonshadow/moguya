/**
 * 提示词画图（文生图）的右侧栏细节面板。
 * 从「插件」列表点击提示词画图卡片进入；与其它插件的 adjust 侧栏一样占满右侧栏，
 * 内含安装检查入口、提示词、1K/2K/3K、比例/等于画布与生成按钮。
 */
import React from 'react';
import { Button, Tag, Typography } from 'antd';
import { CloseOutlined } from '@ant-design/icons';
import { IMAGE_PLUGIN_TYPE_LABELS, type ImagePluginInfo } from '@/types/plugins';
import GenerationPluginPanel, { type GenerationRunParams } from './GenerationPluginPanel';

const { Text } = Typography;

export interface GenerationDetailSidebarProps {
  plugin: ImagePluginInfo;
  docWidth: number;
  docHeight: number;
  disabled?: boolean;
  onClose: () => void;
  onRun: (plugin: ImagePluginInfo, params: GenerationRunParams) => Promise<boolean>;
  onOpenInstall: (pluginId: string) => void;
}

export const GenerationDetailSidebar: React.FC<GenerationDetailSidebarProps> = ({
  plugin,
  docWidth,
  docHeight,
  disabled = false,
  onClose,
  onRun,
  onOpenInstall,
}) => {
  const typeLabel = IMAGE_PLUGIN_TYPE_LABELS[plugin.type] ?? plugin.type;
  const pluginTags = [
    ...new Set([
      ...(plugin.tags ?? []),
      ...(plugin.capabilityLabel ? [plugin.capabilityLabel] : []),
    ]),
  ];
  return (
    <aside
      className="yiman-image-editor-inspector"
      data-testid="generation-sidebar"
      style={{
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        color: 'rgba(255,255,255,0.85)',
      }}
    >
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
            onClick={onClose}
            data-testid="generation-sidebar-exit"
            aria-label="退出提示词画图"
            title="退出提示词画图"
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
            title={plugin.description}
            style={{
              marginTop: 8,
              fontSize: 12,
              lineHeight: 1.65,
              color: 'rgba(255,255,255,0.48)',
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
            }}
          >
            {plugin.description}
          </div>
        ) : null}
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 14 }}>
        <Text type="secondary" style={{ display: 'block', fontSize: 12, lineHeight: 1.7 }}>
          无需选择图片：输入提示词生成新图，结果插入为新图层。
        </Text>
        <GenerationPluginPanel
          plugins={[plugin]}
          docWidth={docWidth}
          docHeight={docHeight}
          disabled={disabled}
          hideIntro
          onRun={onRun}
          onOpenInstall={onOpenInstall}
        />
      </div>
    </aside>
  );
};

export default GenerationDetailSidebar;
