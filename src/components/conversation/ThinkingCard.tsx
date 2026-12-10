import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Sparkles } from 'lucide-react';
import type { Lang } from '../../domain';

export interface ThinkingCardProps {
  text: string;
  lang: Lang;
  variant?: 'desktop' | 'compact' | 'mobile';
  running?: boolean;
  defaultExpanded?: boolean;
  expanded?: boolean;
  onToggle?: () => void;
  testIdPrefix?: string;
}

export const ThinkingCard: React.FC<ThinkingCardProps> = ({
  text,
  lang,
  variant = 'desktop',
  running = false,
  defaultExpanded = false,
  expanded: controlledExpanded,
  onToggle,
  testIdPrefix = 'thinking-card',
}) => {
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(defaultExpanded);
  const expanded = controlledExpanded ?? uncontrolledExpanded;
  const handleToggle = () => {
    if (onToggle) onToggle();
    else setUncontrolledExpanded((v) => !v);
  };

  const zh = lang === 'zh';
  const mobile = variant === 'mobile';
  const compact = variant === 'compact';
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;

  const firstLine = trimmed.split('\n').find((line) => line.trim())?.trim() ?? '';
  const preview =
    firstLine.length > 72 ? `${firstLine.slice(0, 72).trimEnd()}…` : firstLine;

  const surfaceBg = mobile ? 'var(--m-surface)' : 'var(--surface)';
  const wellBg = mobile ? 'var(--m-surface-2)' : 'var(--canvas)';
  const borderCol = mobile ? 'var(--m-line)' : 'var(--border)';
  const mutedCol = mobile ? 'var(--m-ink-2)' : 'var(--muted)';
  const dimCol = mobile ? 'var(--m-ink-3)' : 'var(--dim)';
  const accentCol = mobile ? 'var(--m-dot-work)' : 'var(--working)';

  const label = running
    ? zh
      ? '思考中'
      : 'Thinking'
    : zh
      ? '思考过程'
      : 'Thinking';

  return (
    <div
      data-testid={`${testIdPrefix}-group`}
      style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}
    >
      <button
        type="button"
        data-testid={`${testIdPrefix}-toggle`}
        aria-expanded={expanded}
        onClick={handleToggle}
        style={{
          width: 'fit-content',
          maxWidth: '100%',
          padding: compact ? '3px 8px' : mobile ? '5px 10px' : '4px 10px',
          borderRadius: mobile ? 'var(--radius-lg)' : 'var(--radius-md)',
          backgroundColor: surfaceBg,
          border: `1px solid ${borderCol}`,
          fontSize: compact ? 11.5 : 12,
          color: mutedCol,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          minWidth: 0,
        }}
      >
        <Sparkles
          size={12}
          style={{ color: running ? accentCol : dimCol, flexShrink: 0 }}
          aria-hidden="true"
        />
        <span style={{ fontWeight: 500, flexShrink: 0 }}>{label}</span>
        {!expanded && preview && (
          <span
            style={{
              color: dimCol,
              fontSize: compact ? 11 : 11.5,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              minWidth: 0,
            }}
          >
            {preview}
          </span>
        )}
        {expanded ? (
          <ChevronDown size={12} style={{ color: dimCol, flexShrink: 0 }} aria-hidden="true" />
        ) : (
          <ChevronRight size={12} style={{ color: dimCol, flexShrink: 0 }} aria-hidden="true" />
        )}
      </button>

      {expanded && (
        <div
          data-testid={`${testIdPrefix}-body`}
          className="selectable-text"
          style={{
            padding: compact ? '7px 9px' : '9px 12px',
            borderRadius: mobile ? 'var(--radius-xl)' : 'var(--radius-lg)',
            backgroundColor: wellBg,
            border: `1px solid ${borderCol}`,
            fontSize: compact ? 11.5 : 12,
            lineHeight: 1.55,
            color: mutedCol,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            overflowWrap: 'anywhere',
            maxHeight: 280,
            overflowY: 'auto',
          }}
        >
          {trimmed}
        </div>
      )}
    </div>
  );
};
