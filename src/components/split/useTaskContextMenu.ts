import { Archive, ArrowUpRight, Copy, GitCompare, GitBranch, Trash2 } from 'lucide-react';
import type { MouseEvent } from 'react';
import tauriBridge from '../../bridge/tauri';
import type { PmRecord, TaskRecord } from '../../bridge/types';
import { taskNumber } from '../../domain';
import { copyMenuText } from '../../domain/clipboard';
import { useApp } from '../../state/AppContext';
import { useContextMenu } from '../ui';
import { resolveSourceTaskId } from './splitUtils';

export function useTaskContextMenu() {
  const openMenu = useContextMenu();
  const { lang, refreshRemote, refreshAll } = useApp();
  const zh = lang === 'zh';
  return (
    event: MouseEvent<HTMLElement>,
    task: TaskRecord,
    pm: PmRecord | null | undefined,
    open: (diff: boolean) => void,
    onChanged?: () => void,
  ) => {
    const number = taskNumber(task);
    const branch = task.branch;
    const terminal = ['merged', 'released', 'done', 'abandoned', 'cancelled'].includes(task.status);
    const execute = async (command: string[]) => {
      const machine = task.machine || pm?.machine || null;
      const res = await tauriBridge.pmExec([...command, '--', resolveSourceTaskId(task)], machine, pm?.repo);
      if (res.code !== 0) throw new Error(res.stderr || res.stdout || `exit ${res.code}`);
      await (machine ? refreshRemote() : refreshAll());
      onChanged?.();
    };
    openMenu(event, [
      [
        { label: zh ? '打开详情' : 'Open details', icon: ArrowUpRight, run: () => open(false) },
        { label: zh ? '查看改动' : 'View diff', icon: GitCompare, run: () => open(true) },
      ],
      [
        {
          label: zh ? '复制编号' : 'Copy number',
          icon: Copy,
          disabled: number == null,
          run: () => copyMenuText(`#${number}`, lang),
        },
        !!branch && {
          label: zh ? '复制分支名' : 'Copy branch name',
          icon: GitBranch,
          run: () => copyMenuText(branch, lang),
        },
      ],
      [
        // Archive-capable PMs include archived_count even before the first archive.
        terminal && !task.archived_at &&
          typeof pm?.archived_count === 'number' && {
            label: zh ? '归档任务' : 'Archive task',
            icon: Archive,
            run: () => execute(['task', 'archive']),
          },
        terminal &&
          !task.retired &&
          !!(task.worktree || branch || task.terminal || task.pane) && {
            label: zh ? '清理任务工作区' : 'Retire task workspace',
            icon: Trash2,
            danger: true,
            run: () => execute(['retire']),
          },
      ],
    ]);
  };
}
