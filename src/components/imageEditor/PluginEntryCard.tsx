/**
 * 右侧栏「插件」列表的统一入口卡片。
 * 普通图片插件（含扩图）、提示词修图以及提示词画图（文生图）都使用同一视觉与点击反馈；
 * 具体点击行为由父组件通过 onClick 决定（进入 adjust / 扩图面板 / 提示词画图细节）。
 * 按需求不使用鼠标悬停 popover/Tooltip。
 */
import React from 'react';
import { Button, Tag } from 'antd';
import { IMAGE_PLUGIN_TYPE_LABELS, type ImagePluginInfo } from '@/types/plugins';

export interface PluginEntryCardProps {
  plugin: ImagePluginInfo;
  disabled?: boolean;
  onClick?: () => void;
}

export const PluginEntryCard: React.FC<PluginEntryCardProps> = ({
  plugin,
  disabled = false,
  onClick,
}) => {
  const tags = [
    ...new Set([
      ...(plugin.tags ?? []),
      ...(plugin.capabilityLabel ? [plugin.capabilityLabel] : []),
    ]),
  ];
  const typeLabel = IMAGE_PLUGIN_TYPE_LABELS[plugin.type] ?? plugin.type;
  return (
    <span style={{ display: 'block', width: '100%' }}>
        <Button
          variant="filled"
          color="default"
          block
          disabled={disabled}
          onClick={onClick}
          data-testid={`image-plugin-${plugin.id}`}
          style={{
            height: 'auto',
            padding: '8px 10px',
            textAlign: 'left',
            whiteSpace: 'normal',
            // 比侧栏底色更深，让 filled default tag（约 #272727）的胶囊背景清晰可见
            background: '#121212',
            borderColor: 'rgba(255,255,255,0.16)',
            color: 'rgba(255,255,255,0.92)',
            boxShadow: 'none',
          }}
        >
          <span
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'flex-start',
              gap: 5,
              width: '100%',
              minWidth: 0,
            }}
          >
            <span
              style={{
                fontWeight: 500,
                lineHeight: 1.45,
                wordBreak: 'break-word',
              }}
            >
              {plugin.name}
            </span>
            <span style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {tags.map((tag) => (
                <Tag
                  key={tag}
                  style={{
                    marginInlineEnd: 0,
                    fontSize: 11,
                    lineHeight: '18px',
                  }}
                >
                  {tag}
                </Tag>
              ))}
              <Tag
                style={{
                  marginInlineEnd: 0,
                  fontSize: 11,
                  lineHeight: '18px',
                }}
              >
                {typeLabel}
              </Tag>
            </span>
          </span>
        </Button>
    </span>
  );
};

export default PluginEntryCard;
