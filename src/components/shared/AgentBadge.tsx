import React from 'react';
import { ArrowUpRight, Terminal } from 'lucide-react';
import type { TaskRecord } from '../../bridge/types';
import {
  agentProgramName,
  engineChip,
  engineLabel,
  type EngineChipView,
  type EngineSpec,
  type Lang,
  normalizeSessionKind,
  taskEngine,
} from '../../domain';
import styles from './AgentBadge.module.css';

export type AgentKind = 'claude' | 'codex' | 'pi' | 'agy' | 'generic';

export interface AgentBadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  task?: TaskRecord | Record<string, unknown> | null;
  engine?: EngineSpec | null;
  chip?: EngineChipView | null;
  kind?: string | null;
  label?: string | null;
  advisor?: string | null;
  escalated?: boolean;
  tooltip?: string;
  lang?: Lang;
  compact?: boolean;
  showIcon?: boolean;
  size?: 'xs' | 'sm';
  variant?: 'desktop' | 'mobile';
}

export function normalizeAgentKind(raw?: string | null): AgentKind {
  const cmd = normalizeSessionKind(raw);
  if (!cmd) return 'generic';
  if (cmd === 'claude' || cmd === 'cc') return 'claude';
  if (cmd === 'codex') return 'codex';
  if (cmd === 'pi' || cmd.startsWith('pi-')) return 'pi';
  if (cmd === 'agy') return 'agy';
  if (cmd.includes('claude') || cmd.includes('opus') || cmd.includes('sonnet') || cmd.includes('haiku')) {
    return 'claude';
  }
  if (cmd.includes('codex') || cmd.includes('openai') || cmd.includes('gpt')) {
    return 'codex';
  }
  if (cmd.includes('agy') || cmd.includes('antigravity') || cmd.includes('gemini') || cmd.includes('neon') || cmd.includes('carbon')) {
    return 'agy';
  }
  return 'generic';
}

function AgentKindIcon({ kind, size }: { kind: AgentKind; size: number }) {
  switch (kind) {
    case 'claude':
      return (
        <svg width={size} height={size} viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path
            d="M7 1.5V12.5M1.5 7H12.5M3.1 3.1L10.9 10.9M10.9 3.1L3.1 10.9"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'codex':
      return (
        <svg width={size} height={size} viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path
            d="M4.8 4L1.8 7L4.8 10M9.2 4L12.2 7L9.2 10"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'pi':
      return (
        <svg width={size} height={size} viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path
            d="M2.5 3.6H11.5M5 3.6V10.8M9 3.6V9.2C9 10.1 9.5 10.6 10.4 10.6"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'agy':
      return (
        <svg width={size} height={size} viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path
            d="M7 1.8L11.6 7L7 12.2L2.4 7L7 1.8Z"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinejoin="round"
          />
          <circle cx="7" cy="7" r="1.5" fill="currentColor" />
        </svg>
      );
    default:
      return <Terminal size={size} aria-hidden="true" />;
  }
}

export const AgentBadge: React.FC<AgentBadgeProps> = ({
  task,
  engine,
  chip: chipProp,
  kind: kindProp,
  label: labelProp,
  advisor: advisorProp,
  escalated: escalatedProp,
  tooltip,
  lang = 'en',
  compact = false,
  showIcon = true,
  size = 'sm',
  variant = 'desktop',
  className = '',
  title,
  ...rest
}) => {
  const resolvedEngine = engine ?? taskEngine(task);
  const chip =
    chipProp ??
    (task
      ? engineChip(task as TaskRecord, lang)
      : engine
        ? engineChip({ engine } as unknown as TaskRecord, lang)
        : null);
  const fallbackEngineLabel = task
    ? engineLabel(task)
    : engine
      ? engineLabel({ engine })
      : null;

  const rawKind = kindProp ?? resolvedEngine?.kind ?? resolvedEngine?.model ?? resolvedEngine?.profile ?? '';
  const agentKind = normalizeAgentKind(rawKind);

  const primaryText =
    labelProp ??
    (compact ? chip?.name || chip?.label : chip?.label) ??
    fallbackEngineLabel ??
    (kindProp ? agentProgramName(normalizeSessionKind(kindProp) || kindProp) : '');

  if (!primaryText) return null;

  const advisor = advisorProp ?? chip?.advisor ?? '';
  const isEscalated = escalatedProp ?? Boolean(chip?.up);
  const resolvedTitle = title ?? tooltip ?? chip?.tip ?? primaryText;
  const iconSize = size === 'xs' ? 10 : 11;

  const classes = [
    styles.badge,
    styles[`size-${size}`],
    styles[`kind-${agentKind}`],
    variant === 'mobile' ? styles.mobile : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span
      className={classes}
      title={resolvedTitle}
      data-agent-kind={agentKind}
      {...rest}
    >
      {showIcon ? (
        <span className={styles.icon}>
          <AgentKindIcon kind={agentKind} size={iconSize} />
        </span>
      ) : null}
      <span>{primaryText}</span>
      {advisor ? <span className={styles.advisor}>+{advisor}</span> : null}
      {isEscalated ? (
        <ArrowUpRight size={iconSize} className={styles.escalated} aria-hidden="true" />
      ) : null}
    </span>
  );
};
