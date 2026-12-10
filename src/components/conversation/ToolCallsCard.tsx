import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import { formatQuickToolInput, type Lang, type SessionToolCall } from '../../domain';

export interface ToolCallsCardProps {
  calls: SessionToolCall[];
  label: string;
  errors: number;
  expanded: boolean;
  onToggle: () => void;
  running?: boolean;
  variant?: 'desktop' | 'mobile' | 'compact';
  lang: Lang;
  testIdPrefix?: string;
  /** Optional explicit data-testid override for the outer group container. */
  groupTestId?: string;
  /** Optional explicit data-testid override for the expand/collapse toggle button. */
  toggleTestId?: string;
}

export const ToolCallsCard: React.FC<ToolCallsCardProps> = ({
  calls,
  label,
  errors,
  expanded,
  onToggle,
  running = false,
  variant = 'desktop',
  lang,
  testIdPrefix = 'quick-tools',
  groupTestId,
  toggleTestId,
}) => {
  const zh = lang === 'zh';
  const mobile = variant === 'mobile';
  const compact = variant === 'compact';
  const [expandedCallIds, setExpandedCallIds] = useState<Record<string, boolean>>({});

  // Fix P2 bug: a completed last call (already has output or error) must NOT keep spinning as running.
  const lastCall = calls[calls.length - 1];
  const hasInFlightCall = Boolean(
    running && lastCall && !String(lastCall.output ?? '').trim() && !lastCall.error,
  );

  const surfaceBg = mobile ? 'var(--m-surface)' : 'var(--surface)';
  const wellBg = mobile ? 'var(--m-surface-2)' : 'var(--canvas)';
  const borderCol = mobile ? 'var(--m-line)' : 'var(--border)';
  const subtleBorder = mobile ? 'var(--m-line)' : 'var(--border-subtle)';
  const fgCol = mobile ? 'var(--m-ink)' : 'var(--foreground)';
  const mutedCol = mobile ? 'var(--m-ink-2)' : 'var(--muted)';
  const dimCol = mobile ? 'var(--m-ink-3)' : 'var(--dim)';
  const errCol = mobile ? 'var(--m-dot-warn)' : 'var(--ansi1)';
  const workCol = mobile ? 'var(--m-dot-work)' : 'var(--working)';
  const doneCol = mobile ? 'var(--m-dot-work)' : 'var(--done)';

  return (
    <div
      data-testid={groupTestId ?? `${testIdPrefix}-group`}
      style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}
    >
      <button
        type="button"
        data-testid={toggleTestId ?? `${testIdPrefix}-toggle`}
        aria-expanded={expanded}
        onClick={onToggle}
        style={{
          width: 'fit-content',
          maxWidth: '100%',
          padding: compact ? '3px 8px' : mobile ? '5px 10px' : '4px 10px',
          borderRadius: mobile ? 'var(--radius-lg)' : 'var(--radius-md)',
          backgroundColor: surfaceBg,
          border: `1px solid ${errors > 0 ? errCol : borderCol}`,
          fontSize: compact ? 11.5 : 12,
          color: errors > 0 ? errCol : mutedCol,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          minWidth: 0,
        }}
      >
        {hasInFlightCall ? (
          <Loader2
            size={12}
            className="spinner"
            style={{ color: workCol, flexShrink: 0 }}
            aria-hidden="true"
          />
        ) : (
          <span className="font-mono" style={{ opacity: 0.75, flexShrink: 0 }} aria-hidden="true">
            &gt;_
          </span>
        )}
        <span
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            minWidth: 0,
          }}
        >
          {label}
        </span>
        {errors > 0 && (
          <span
            className="font-mono tabular-nums"
            style={{
              fontSize: 10.5,
              fontWeight: 600,
              color: errCol,
              flexShrink: 0,
            }}
          >
            {zh ? `${errors} 失败` : `${errors} err`}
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
          data-testid={`${testIdPrefix}-list`}
          style={{
            padding: compact ? 8 : 10,
            borderRadius: mobile ? 'var(--radius-xl)' : 'var(--radius-lg)',
            backgroundColor: surfaceBg,
            border: `1px solid ${borderCol}`,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            minWidth: 0,
            overflow: 'hidden',
          }}
        >
          {calls.map((call, idx) => {
            const isLastRunning = hasInFlightCall && idx === calls.length - 1;
            const formatted = formatQuickToolInput(call.input, mobile ? 120 : compact ? 130 : 180);
            const hasOutput = Boolean(call.output && call.output.trim());
            const canExpandCall = formatted.truncated || hasOutput;
            const callOpen = Boolean(expandedCallIds[call.id]);
            const dotCol = call.error ? errCol : isLastRunning ? workCol : doneCol;

            return (
              <div
                key={call.id}
                data-testid={`${testIdPrefix}-item-${idx}`}
                data-running={isLastRunning ? 'true' : 'false'}
                style={{
                  padding: compact ? '5px 7px' : '6px 9px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: wellBg,
                  border: `1px solid ${subtleBorder}`,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                  minWidth: 0,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    justifyContent: 'space-between',
                    gap: 8,
                    minWidth: 0,
                  }}
                >
                  <div
                    className="font-mono selectable-text"
                    style={{
                      display: 'flex',
                      alignItems: 'baseline',
                      flexWrap: 'wrap',
                      gap: '3px 6px',
                      fontSize: compact ? 11 : 11.5,
                      lineHeight: 1.45,
                      color: mutedCol,
                      minWidth: 0,
                      flex: 1,
                      wordBreak: 'break-word',
                      overflowWrap: 'anywhere',
                    }}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 'var(--radius-pill)',
                        backgroundColor: dotCol,
                        flexShrink: 0,
                        alignSelf: 'center',
                      }}
                    />
                    <strong style={{ color: call.error ? errCol : fgCol, flexShrink: 0 }}>
                      {call.name}
                    </strong>
                    {formatted.preview && !callOpen && (
                      <span style={{ color: mutedCol }}>{formatted.preview}</span>
                    )}
                  </div>

                  {canExpandCall && (
                    <button
                      type="button"
                      data-testid={`${testIdPrefix}-item-expand-${idx}`}
                      onClick={() =>
                        setExpandedCallIds((prev) => ({ ...prev, [call.id]: !prev[call.id] }))
                      }
                      style={{
                        fontSize: 11,
                        color: dimCol,
                        flexShrink: 0,
                        padding: '1px 4px',
                        borderRadius: 'var(--radius-sm)',
                      }}
                    >
                      {callOpen
                        ? zh
                          ? '收起'
                          : 'Less'
                        : hasOutput
                          ? zh
                            ? '详情'
                            : 'Details'
                          : zh
                            ? '展开'
                            : 'More'}
                    </button>
                  )}
                </div>

                {callOpen && formatted.full && (
                  <pre
                    className="font-mono selectable-text"
                    style={{
                      margin: 0,
                      padding: '5px 7px',
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: surfaceBg,
                      border: `1px solid ${subtleBorder}`,
                      fontSize: 11,
                      lineHeight: 1.45,
                      color: mutedCol,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                      overflowWrap: 'anywhere',
                      maxHeight: 140,
                      overflowY: 'auto',
                    }}
                  >
                    {formatted.full}
                  </pre>
                )}

                {callOpen && hasOutput && (
                  <pre
                    className="font-mono selectable-text"
                    style={{
                      margin: 0,
                      padding: '5px 7px',
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: surfaceBg,
                      border: `1px dashed ${subtleBorder}`,
                      fontSize: 11,
                      lineHeight: 1.45,
                      color: call.error ? errCol : dimCol,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                      overflowWrap: 'anywhere',
                      maxHeight: 160,
                      overflowY: 'auto',
                    }}
                  >
                    {call.output}
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
