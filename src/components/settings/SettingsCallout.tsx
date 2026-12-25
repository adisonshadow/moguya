/**
 * 设置对话框内部使用的提示条（暗色，不依赖 Alert 的默认配色）。
 */
import React from 'react';
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  InfoCircleOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { settingsStyles as S } from './settingsStyles';

export type SettingsCalloutTone = 'info' | 'success' | 'warning' | 'error';

const TONE_META: Record<
  SettingsCalloutTone,
  { border: string; background: string; color: string; Icon: React.ComponentType<{ style?: React.CSSProperties }> }
> = {
  info: {
    border: 'rgba(105, 177, 255, 0.28)',
    background: 'rgba(105, 177, 255, 0.08)',
    color: '#69b1ff',
    Icon: InfoCircleOutlined,
  },
  success: {
    border: 'rgba(149, 222, 100, 0.32)',
    background: 'rgba(149, 222, 100, 0.08)',
    color: '#95de64',
    Icon: CheckCircleOutlined,
  },
  warning: {
    border: 'rgba(250, 173, 20, 0.34)',
    background: 'rgba(250, 173, 20, 0.08)',
    color: '#faad14',
    Icon: WarningOutlined,
  },
  error: {
    border: 'rgba(255, 120, 117, 0.34)',
    background: 'rgba(255, 120, 117, 0.08)',
    color: '#ff7875',
    Icon: CloseCircleOutlined,
  },
};

export interface SettingsCalloutProps {
  tone: SettingsCalloutTone;
  title?: React.ReactNode;
  children?: React.ReactNode;
  actions?: React.ReactNode;
  testId?: string;
  style?: React.CSSProperties;
  icon?: React.ReactNode;
}

export const SettingsCallout: React.FC<SettingsCalloutProps> = ({
  tone,
  title,
  children,
  actions,
  testId,
  style,
  icon,
}) => {
  const meta = TONE_META[tone];
  const Icon = meta.Icon;
  return (
    <div
      style={{
        ...S.callout,
        borderColor: meta.border,
        background: meta.background,
        ...style,
      }}
      data-testid={testId}
      role={tone === 'error' || tone === 'warning' ? 'alert' : 'status'}
    >
      <span style={{ color: meta.color, fontSize: 14, lineHeight: '22px', flexShrink: 0 }}>
        {icon ?? <Icon />}
      </span>
      <div style={{ flex: 1, minWidth: 0 }}>
        {title ? <div style={S.calloutTitle}>{title}</div> : null}
        {children ? <div style={{ ...S.calloutBody, marginTop: title ? 3 : 0 }}>{children}</div> : null}
        {actions ? <div style={S.calloutActions}>{actions}</div> : null}
      </div>
    </div>
  );
};

export default SettingsCallout;
