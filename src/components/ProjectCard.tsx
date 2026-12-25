/**
 * 蘑菇鸭 - 历史项目封面卡片。
 *
 * 设计目标：第一眼尽量只有「作品封面」本身。
 * - 静止状态：只显示封面（无标题/尺寸/日期/操作栏）；
 * - 悬停或键盘聚焦：底部渐显项目名、尺寸与日期，右上角出现「更多操作」菜单（重命名 / 删除）；
 * - 点击封面任意位置直接打开项目；
 * - 触屏设备（无 hover）自动常显标题与操作入口，保证可用性。
 *
 * 封面：本地 Web 直接使用 cover_url；Electron 仍经 fs 读取项目目录中的 cover.png。
 */
import React, { useEffect, useState } from 'react';
import { Button, Dropdown } from 'antd';
import {
  DeleteOutlined,
  EditOutlined,
  MoreOutlined,
  PictureOutlined,
} from '@ant-design/icons';
import type { ImageProjectItem } from '@/types/project';

interface Props {
  project: ImageProjectItem;
  onOpen: () => void;
  onDelete: () => void;
  onRename: () => void;
}

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  } catch {
    return '';
  }
}

const ProjectCard: React.FC<Props> = ({ project, onOpen, onDelete, onRename }) => {
  const [coverUrl, setCoverUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const loadCover = async () => {
      // 本地 Web 模式直接给封面 URL；Electron 仍经 fs 读取项目目录中的 cover.png。
      if (project.cover_url) {
        setCoverUrl(project.cover_url);
        return;
      }
      if (!project.cover_path || !window.yiman?.fs?.pathJoin || !window.yiman?.fs?.readFileAsDataUrl) {
        return;
      }
      try {
        const full = await window.yiman.fs.pathJoin(project.project_dir, project.cover_path);
        const exists = await window.yiman.fs.pathExists(full);
        if (!exists) return;
        const url = await window.yiman.fs.readFileAsDataUrl(full);
        if (!cancelled && url) setCoverUrl(url);
      } catch {
        /* 无封面用占位 */
      }
    };
    loadCover();
    return () => {
      cancelled = true;
    };
  }, [project.project_dir, project.cover_path, project.cover_url]);

  const openLabel = `打开项目：${project.name}（${project.doc_width} × ${project.doc_height}）`;

  return (
    <article
      className="moguya-project-card"
      data-testid="project-card"
      data-project-id={project.id}
      data-project-name={project.name}
    >
      {/* 原生按钮覆盖整个封面：点击任意处打开；键盘焦点可见，信息/菜单作为上层浮层不拦截点击 */}
      <button
        type="button"
        className="moguya-project-card-open"
        onClick={onOpen}
        aria-label={openLabel}
        data-testid="project-card-open"
      >
        {coverUrl ? (
          <span
            className="moguya-project-card-cover"
            data-testid="project-card-cover"
            aria-hidden="true"
            style={{ backgroundImage: `url("${coverUrl}")` }}
          />
        ) : (
          <span
            className="moguya-project-card-placeholder"
            data-testid="project-card-placeholder"
            aria-hidden="true"
          >
            <PictureOutlined />
          </span>
        )}
        <span className="moguya-project-card-scrim" aria-hidden="true" />
      </button>

      {/* 悬停/聚焦才显现的项目信息；aria-hidden 避免与封面按钮的 aria-label 重复朗读 */}
      <div className="moguya-project-card-info" data-testid="project-card-info" aria-hidden="true">
        <span className="moguya-project-card-title" data-testid="project-card-title">
          {project.name}
        </span>
        <span className="moguya-project-card-meta" data-testid="project-card-meta">
          {project.doc_width} × {project.doc_height} · {formatTime(project.updated_at)}
        </span>
      </div>

      {/* 右上角「更多操作」：重命名 / 删除；静止时隐藏，悬停或聚焦时出现 */}
      <div className="moguya-project-card-actions" data-testid="project-card-actions">
        <Dropdown
          trigger={['click']}
          placement="bottomRight"
          menu={{
            items: [
              {
                key: 'rename',
                label: <span data-testid="project-card-rename">重命名</span>,
                icon: <EditOutlined />,
              },
              {
                key: 'delete',
                label: <span data-testid="project-card-delete">删除</span>,
                icon: <DeleteOutlined />,
                danger: true,
              },
            ],
            onClick: ({ key }) => (key === 'delete' ? onDelete() : onRename()),
          }}
        >
          <Button
            type="text"
            size="small"
            shape="circle"
            className="moguya-project-card-menu"
            icon={<MoreOutlined />}
            aria-label={`项目操作：${project.name}`}
            title="更多操作"
            data-testid="project-card-menu"
          />
        </Dropdown>
      </div>
    </article>
  );
};

export { ProjectCard };
