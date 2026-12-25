/**
 * adjust 模式下的「插件安装检查」弹窗。
 *
 * 当本地 ComfyUI 插件尚未安装完整（缺少模型/工作流、未填安装目录等）时，
 * 右侧栏只显示「安装检查」入口，点击后直接在这里完成检查 → 确认下载 → 安装进度，
 * 不必离开画布调整模式。
 *
 * 真正的检查/下载/轮询逻辑复用设置中心的 PluginInstallPanel；安装完成后通过
 * onPluginsChanged 通知页面刷新插件列表与当前会话的安装状态。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { Button, Modal } from 'antd';
import { DownloadOutlined } from '@ant-design/icons';
import type { ImagePluginInfo } from '@/types/plugins';
import {
  PluginInstallPanel,
  type PluginInstallFooterAction,
} from '@/components/settings/PluginInstallPanel';

export interface PluginInstallDialogProps {
  open: boolean;
  plugin: ImagePluginInfo | null;
  onClose: () => void;
  onGoToTab: (tab: 'general' | 'local-comfyui') => void;
  /** 安装完成/状态变化：刷新插件列表与当前 adjust 会话的安装状态 */
  onPluginsChanged?: () => void;
}

export const PluginInstallDialog: React.FC<PluginInstallDialogProps> = ({
  open,
  plugin,
  onClose,
  onGoToTab,
  onPluginsChanged,
}) => {
  // 有可安装的缺失项时，由 PluginInstallPanel 上报「下载并安装缺失文件」动作，
  // 渲染在弹窗 footer 中、紧挨「关闭」按钮左侧（不再占据 body 内容区）。
  const [footerAction, setFooterAction] = useState<PluginInstallFooterAction | null>(null);
  const handleStartActionChange = useCallback((action: PluginInstallFooterAction | null) => {
    setFooterAction(action);
  }, []);
  useEffect(() => {
    if (!open) setFooterAction(null);
  }, [open]);

  return (
    <Modal
      open={open && !!plugin}
      onCancel={onClose}
      centered
      width={840}
      destroyOnHidden
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <DownloadOutlined style={{ color: '#8cc8ff' }} />
          插件安装检查{plugin ? ` · ${plugin.name}` : ''}
        </span>
      }
      footer={
        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 8,
          }}
        >
          {footerAction ? (
            <Button
              type="primary"
              icon={<DownloadOutlined />}
              loading={footerAction.starting}
              onClick={footerAction.onClick}
              data-testid="plugin-install-start-button"
            >
              {footerAction.label}
            </Button>
          ) : null}
          <Button onClick={onClose} data-testid="plugin-install-dialog-close">
            关闭
          </Button>
        </div>
      }
      styles={{
        body: {
          maxHeight: 'min(72vh, 680px)',
          overflowY: 'auto',
          paddingTop: 8,
          paddingRight: 6,
        },
      }}
    >
      <div data-testid="plugin-install-dialog">
        {plugin ? (
          <PluginInstallPanel
            plugin={plugin}
            hideStartButton
            onStartActionChange={handleStartActionChange}
            onGoToTab={(tab) => {
              onClose();
              onGoToTab(tab);
            }}
            onPluginsChanged={onPluginsChanged}
          />
        ) : null}
      </div>
    </Modal>
  );
};

export default PluginInstallDialog;
