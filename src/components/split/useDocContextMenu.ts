import { Copy, Eye, FolderOpen, Trash2 } from 'lucide-react';
import type { MouseEvent } from 'react';
import tauriBridge from '../../bridge/tauri';
import { copyMenuText } from '../../domain/clipboard';
import { useApp } from '../../state/AppContext';
import { useContextMenu } from '../ui';
import { documentDiskPath } from './docPaths';

export interface DocumentIndexProps {
  onRequestDelete?: (tabKey: string) => void;
}

export function useDocContextMenu() {
  const openMenu = useContextMenu();
  const { activePm, bootstrap, mergedState, lang } = useApp();
  return (
    e: MouseEvent<HTMLElement>,
    row: { root: string; path: string },
    preview: () => void,
    requestDelete?: () => void,
    source?: string,
  ) => {
    const zh = lang === 'zh';
    const local = activePm && !activePm.machine && !tauriBridge.isRemoteModeActive();
    const diskPath =
      local &&
      documentDiskPath(activePm, mergedState.home || bootstrap?.ledgerHome || '', row.root, row.path, source);
    const windows = bootstrap?.platform === 'windows';
    const revealLabel = windows
      ? zh
        ? '在资源管理器中显示'
        : 'Show in File Explorer'
      : zh
        ? '在 Finder 中显示'
        : 'Show in Finder';
    openMenu(e, [
      [{ label: zh ? '打开预览' : 'Open preview', icon: Eye, run: preview }],
      [
        {
          label: zh ? '复制相对路径' : 'Copy relative path',
          icon: Copy,
          run: () => copyMenuText(row.path, lang),
        },
        !!diskPath && { label: revealLabel, icon: FolderOpen, run: () => tauriBridge.revealInFinder(diskPath) },
      ],
      [
        requestDelete && {
          label: zh ? '删除文档' : 'Delete document',
          icon: Trash2,
          danger: true,
          run: requestDelete,
        },
      ],
    ]);
  };
}
