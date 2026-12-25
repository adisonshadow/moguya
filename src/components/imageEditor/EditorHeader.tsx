/**
 * 图片编辑器顶栏：插入、导出、缩放、AI
 */
import React, { useState } from 'react';
import { Button, Space, Dropdown, Tooltip, Select, Popover, Segmented } from 'antd';
import type { DefaultOptionType } from 'antd/es/select';
import type { MenuProps } from 'antd';
import {
  FileImageOutlined,
  FullscreenExitOutlined,
  FolderOpenOutlined,
  PlusOutlined,
  SettingOutlined,
} from '@ant-design/icons';
import { ShapePresetGrid, SHAPE_PRESET_GRID_OUTER_PX } from './ShapePresetGrid';
import type { ShapePresetId } from './editorShapePresets';

/** 与图片编辑器页一致的缩放档位（百分比数值字符串，以及 fit） */
export const IMAGE_EDITOR_ZOOM_PRESET_PCTS = [25, 50, 75, 100, 125, 150, 200, 300, 400] as const;

export type EditorInteractionMode = 'select' | 'pan';

const MousePointerIcon: React.FC = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M5 3l14 8-6.2 1.9L10 19z" />
  </svg>
);

const HandPanIcon: React.FC = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M18 11V6a2 2 0 0 0-4 0v1" />
    <path d="M14 10V4a2 2 0 0 0-4 0v2" />
    <path d="M10 10.5V6a2 2 0 0 0-4 0v8" />
    <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
  </svg>
);

const ZOOM_SELECT_OPTIONS: DefaultOptionType[] = [
  {
    label: '视图',
    options: [
      { value: 'fit', label: '适合画布' },
      // {
      //   value: '__autocenter__',
      //   label: '✓ 自动居中（画布始终居中）',
      //   disabled: true,
      // },
    ],
  },
  {
    label: '缩放比例',
    options: IMAGE_EDITOR_ZOOM_PRESET_PCTS.map((p) => ({ value: String(p), label: `${p}%` })),
  },
];

/**
 * 「原始图片 / 文件」菜单暂不显示。
 * 准备放弃该部分功能（新建空白画布、打开本地图片、从素材库选择、保存项目、另存为新项目），
 * 相关菜单与处理函数先留底备查；需要恢复时把开关改回 true 即可。
 */
const SHOW_ORIGINAL_IMAGE_MENU_BUTTON = false;

export interface EditorHeaderProps {
  onBack: () => void;
  /** 当前缩放比例展示用，如 54 表示 54% */
  zoomPercentRounded: number;
  /** Select 的 value：实际缩放对应的百分比字符串（见 useImageEditorZoomHeaderDisplay） */
  zoomSelectValue: string;
  /** 缩放下拉旁 Tooltip 全文 */
  zoomTooltipTitle: string;
  onZoomSelect: (value: string) => void;
  onInsertImage: () => void;
  onInsertShapePreset: (presetId: ShapePresetId) => void;
  onInsertText: () => void;
  onExport: () => void;
  onOpenNewCanvas: () => void;
  onOpenLocalImage: () => void;
  onOpenFromLibrary: () => void;
  libraryDisabled?: boolean;
  /** 蘑菇鸭新增：保存到历史项目 */
  onSave?: () => void;
  /** 蘑菇鸭新增：另存为新项目 */
  onSaveAs?: () => void;
  /** 蘑菇鸭新增：当前是否已有打开的项目（决定「保存」可用） */
  hasOpenProject?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  undoDisabled?: boolean;
  redoDisabled?: boolean;
  /** 打开「插件与 API 设置」 */
  onOpenSettings?: () => void;
  /** 自动保存状态：文字 + 状态色；失败时可点击重试 */
  autoSaveStatus?: {
    text: string;
    tone: 'idle' | 'saving' | 'saved' | 'error';
    onClick?: () => void;
  } | null;
  /** 顶栏中部：当前画布交互模式（鼠标选择图层 / 手形平移画布） */
  interactionMode?: EditorInteractionMode;
  onInteractionModeChange?: (mode: EditorInteractionMode) => void;
  /** 画布是否已经居中且适合画布；为 true 时隐藏「居中并适合画布」按钮 */
  canvasCenteredFit?: boolean;
  onCenterFitCanvas?: () => void;
}

export const EditorHeader: React.FC<EditorHeaderProps> = ({
  onBack,
  zoomPercentRounded,
  zoomSelectValue,
  zoomTooltipTitle,
  onZoomSelect,
  onInsertImage,
  onInsertShapePreset,
  onInsertText,
  onExport,
  onOpenNewCanvas,
  onOpenLocalImage,
  onOpenFromLibrary,
  libraryDisabled,
  onSave,
  onSaveAs,
  hasOpenProject,
  onUndo,
  onRedo,
  undoDisabled,
  redoDisabled,
  onOpenSettings,
  autoSaveStatus,
  interactionMode = 'select',
  onInteractionModeChange,
  canvasCenteredFit = false,
  onCenterFitCanvas,
}) => {
  const [shapePopoverOpen, setShapePopoverOpen] = useState(false);

  const fileMenu: MenuProps['items'] = [
    { key: 'new', icon: <PlusOutlined />, label: '新建空白画布', onClick: onOpenNewCanvas },
    { key: 'local', icon: <FolderOpenOutlined />, label: '打开本地图片…', onClick: onOpenLocalImage },
    {
      key: 'lib',
      icon: <FileImageOutlined />,
      label: '从素材库选择…',
      disabled: libraryDisabled,
      onClick: onOpenFromLibrary,
    },
    { type: 'divider' },
    {
      key: 'save',
      label: '保存项目',
      disabled: !hasOpenProject || !onSave,
      onClick: () => onSave?.(),
    },
    {
      key: 'saveAs',
      label: '另存为新项目…',
      disabled: !onSaveAs,
      onClick: () => onSaveAs?.(),
    },
  ];

  return (
    <header className="yiman-image-editor-toolbar">
      <Space size="middle" wrap style={{ alignItems: 'center' }}>
        <Tooltip title="退出编辑">
          <Button type="text" shape="default" icon={<i className="iconfont">&#xe930;</i>} onClick={onBack} aria-label="返回项目列表" />
        </Tooltip>
        {/* 原始图片 / 文件菜单：准备放弃该部分功能，按钮隐藏，代码留底（见 SHOW_ORIGINAL_IMAGE_MENU_BUTTON） */}
        {SHOW_ORIGINAL_IMAGE_MENU_BUTTON ? (
          <Tooltip title="原始图片">
            <Dropdown menu={{ items: fileMenu }} trigger={['click']}>
              <Button type="text" icon={<i className="iconfont">&#xe97f;</i>} />
            </Dropdown>
          </Tooltip>
        ) : null}
        <Tooltip title="插入图片">
          <Button type="text" icon={<i className="iconfont">&#xe65b;</i>} onClick={onInsertImage} aria-label="插入图片" />
        </Tooltip>
        <Tooltip title="插入形状">
          <Popover
            trigger="click"
            placement="bottomLeft"
            open={shapePopoverOpen}
            onOpenChange={setShapePopoverOpen}
            styles={{
              content: {
                padding: 0,
                minWidth: SHAPE_PRESET_GRID_OUTER_PX,
                background: '#2f2f2f',
                border: '1px solid rgba(255,255,255,0.12)',
              },
            }}
            content={
              <ShapePresetGrid
                onPick={(id) => {
                  onInsertShapePreset(id);
                  setShapePopoverOpen(false);
                }}
              />
            }
          >
            <Button type="text" icon={<i className="iconfont">&#xea22;</i>} aria-label="插入形状" />
          </Popover>
        </Tooltip>
        <Tooltip title="插入文本框">
          <Button type="text" icon={<i className="iconfont">&#xe6b0;</i>} onClick={onInsertText} aria-label="插入文本框" />
        </Tooltip>
      </Space>
      {onInteractionModeChange || autoSaveStatus?.text ? (
        <div className="yiman-image-editor-mode-switch">
          {onInteractionModeChange ? (
            <Segmented
              size="small"
              value={interactionMode}
              onChange={(value) => onInteractionModeChange(value as EditorInteractionMode)}
              data-testid="editor-interaction-mode"
              aria-label="画布交互模式"
              options={[
              {
                value: 'select',
                label: (
                  <Tooltip title="图层选择">
                    <span
                      data-testid="editor-mode-select"
                      aria-label="图层选择"
                      style={{ display: 'inline-flex', alignItems: 'center', padding: '0 2px' }}
                    >
                      <MousePointerIcon />
                    </span>
                  </Tooltip>
                ),
              },
              {
                value: 'pan',
                label: (
                  <Tooltip title="拖拽平移画布（按住鼠标中键临时平移）">
                    <span
                      data-testid="editor-mode-pan"
                      aria-label="平移画布"
                      style={{ display: 'inline-flex', alignItems: 'center', padding: '0 2px' }}
                    >
                      <HandPanIcon />
                    </span>
                  </Tooltip>
                ),
              },
              ]}
            />
          ) : null}
          {onInteractionModeChange && onCenterFitCanvas && !canvasCenteredFit ? (
            <Tooltip title="居中并适合画布">
              <Button
                type="text"
                size="small"
                icon={<FullscreenExitOutlined />}
                aria-label="居中并适合画布"
                data-testid="editor-center-fit-button"
                onClick={onCenterFitCanvas}
                style={{ color: 'rgba(255,255,255,0.72)' }}
              />
            </Tooltip>
          ) : null}
          {/* 自动保存状态：灰字更精简；放在居中 fit 按钮后面（不显示绿色） */}
          {autoSaveStatus?.text ? (
            <Tooltip
              title={
                autoSaveStatus.tone === 'error' ? '点击重试保存' : '修改会自动保存到当前项目'
              }
            >
              <span
                data-testid="editor-autosave-status"
                role={autoSaveStatus.tone === 'error' ? 'button' : undefined}
                tabIndex={autoSaveStatus.tone === 'error' ? 0 : undefined}
                onClick={autoSaveStatus.onClick}
                onKeyDown={(e) => {
                  if (
                    autoSaveStatus.tone === 'error' &&
                    (e.key === 'Enter' || e.key === ' ')
                  ) {
                    e.preventDefault();
                    autoSaveStatus.onClick?.();
                  }
                }}
                style={{
                  fontSize: 12,
                  lineHeight: '20px',
                  whiteSpace: 'nowrap',
                  userSelect: 'none',
                  cursor: autoSaveStatus.tone === 'error' ? 'pointer' : 'default',
                  color:
                    autoSaveStatus.tone === 'error'
                      ? '#ff7875'
                      : 'rgba(255,255,255,0.48)',
                }}
              >
                {autoSaveStatus.text}
              </span>
            </Tooltip>
          ) : null}
        </div>
      ) : null}
      <Space size="large" wrap style={{ alignItems: 'center' }}>
        <Tooltip title="撤销 (⌘Z / Ctrl+Z)">
          <Button
            type="text"
            shape="circle"
            icon={<i className="iconfont">&#xe9b3;</i>}
            onClick={() => onUndo?.()}
            disabled={undoDisabled ?? !onUndo}
            aria-label="撤销"
          />
        </Tooltip>
        <Tooltip title="重做 (⌘⇧Z / Ctrl+Shift+Z)">
          <Button
            type="text"
            shape="circle"
            icon={<i className="iconfont">&#xe993;</i>}
            onClick={() => onRedo?.()}
            disabled={redoDisabled ?? !onRedo}
            aria-label="重做"
          />
        </Tooltip>
        <Tooltip title="导出图片">
          <Button type="text" icon={<i className="iconfont">&#xe6e6;</i>} onClick={onExport} aria-label="导出图片" />
        </Tooltip>
        <Tooltip title={zoomTooltipTitle}>
          <Select
            style={{ width: 80 }}
            variant="borderless"
            value={zoomSelectValue}
            onChange={(v) => onZoomSelect(v)}
            options={ZOOM_SELECT_OPTIONS}
            aria-label={`画布缩放 ${zoomPercentRounded}%`}
            popupMatchSelectWidth={false}
            labelRender={({ value }) => (value != null ? `${value}%` : '')}
          />
        </Tooltip>
        {onOpenSettings ? (
          <Tooltip title="插件与 API 设置">
            <Button
              type="text"
              icon={<SettingOutlined />}
              onClick={onOpenSettings}
              aria-label="插件与 API 设置"
              data-testid="editor-open-settings"
            />
          </Tooltip>
        ) : null}
      </Space>
    </header>
  );
};
