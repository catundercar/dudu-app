import React from 'react';
import { GitBranch } from 'lucide-react';
import type { TaskRecord } from '../../bridge/types';
import type { EngineChipView, EngineSpec, Lang } from '../../domain';
import { StatusPill } from '../ui';
import { AgentBadge } from './AgentBadge';
import styles from './ThreadMetaRow.module.css';

export interface ThreadMetaRowProps extends React.HTMLAttributes<HTMLDivElement> {
  taskNumber?: string | number | null;
  status?: string | null;
  statusLabel?: string;
  branch?: string | null;
  updatedLabel?: string | null;
  task?: TaskRecord | Record<string, unknown> | null;
  engine?: EngineSpec | null;
  engineChip?: EngineChipView | null;
  contextLabel?: string | null;
  contextTip?: string;
  parent?: { task: string; number?: number; title: string } | null;
  onOpenParent?: (taskId: string) => void;
  disconnectedNote?: string | null;
  lang?: Lang;
  variant?: 'desktop' | 'mobile';
  extra?: React.ReactNode;
}

export const ThreadMetaRow: React.FC<ThreadMetaRowProps> = ({
  taskNumber,
  status,
  statusLabel,
  branch,
  updatedLabel,
  task,
  engine,
  engineChip: chipProp,
  contextLabel,
  contextTip,
  parent,
  onOpenParent,
  disconnectedNote,
  lang = 'en',
  variant = 'desktop',
  extra,
  className = '',
  ...rest
}) => {
  const isMobile = variant === 'mobile';
  const formattedNum =
    typeof taskNumber === 'number'
      ? `#${taskNumber}`
      : taskNumber
        ? String(taskNumber)
        : '';
  const chipClass = isMobile ? styles.mobileChip : styles.chip;

  return (
    <div
      className={[styles.row, className].filter(Boolean).join(' ')}
      data-testid="thread-meta-row"
      {...rest}
    >
      {formattedNum ? (
        <span
          className={[styles.numTag, isMobile ? styles.mobileNumTag : '', 'font-mono tabular-nums']
            .filter(Boolean)
            .join(' ')}
        >
          {formattedNum}
        </span>
      ) : null}

      {status !== undefined ? (
        <StatusPill
          status={status}
          label={statusLabel}
          lang={lang}
          size="sm"
          variant={isMobile ? 'mobile' : 'pill'}
          showDot={!isMobile}
        />
      ) : null}

      {branch ? (
        <span className={`${chipClass} font-mono selectable-text`}>
          <GitBranch size={11} aria-hidden="true" />
          <span>{branch}</span>
        </span>
      ) : null}

      <AgentBadge
        task={task}
        engine={engine}
        chip={chipProp}
        lang={lang}
        size="sm"
        variant={variant}
      />

      {contextLabel ? (
        <span title={contextTip} className={`${chipClass} tabular-nums`}>
          {contextLabel}
        </span>
      ) : null}

      {parent && onOpenParent ? (
        <button
          type="button"
          className={styles.parentBtn}
          onClick={() => onOpenParent(parent.task)}
        >
          ↑ {parent.number ? `#${parent.number}` : parent.title}
        </button>
      ) : null}

      {disconnectedNote ? (
        <span className={styles.disconnectedNote}>{disconnectedNote}</span>
      ) : null}

      {updatedLabel ? (
        <span className={`${styles.updated} tabular-nums`}>{updatedLabel}</span>
      ) : null}

      {extra}
    </div>
  );
};
