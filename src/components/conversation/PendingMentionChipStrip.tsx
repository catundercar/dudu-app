import React from 'react';
import { FileText, Hash, Sparkles, X } from 'lucide-react';
import { type Lang, type PendingMention, t } from '../../domain';

export interface PendingMentionChipStripProps {
  mentions: PendingMention[];
  variant: 'desktop' | 'mobile';
  lang: Lang;
  disabled?: boolean;
  testId?: string;
  onRemove: (key: string) => void;
}

function chipAccessibleName(item: PendingMention): string {
  if (item.kind === 'thread') {
    return item.number ? `#${item.number} ${item.label}` : `#${item.label}`;
  }
  return `@${item.label}`;
}

function chipTooltip(item: PendingMention): string {
  const base = chipAccessibleName(item);
  if (item.subtitle && item.subtitle !== item.label) {
    return `${base} · ${item.subtitle}`;
  }
  if (item.kind === 'file' && item.target && item.target !== item.label) {
    return `${base} (${item.target})`;
  }
  return base;
}

export const PendingMentionChipStrip: React.FC<PendingMentionChipStripProps> = ({
  mentions,
  variant,
  lang,
  disabled = false,
  testId,
  onRemove,
}) => {
  if (!mentions.length) return null;

  const isMobile = variant === 'mobile';
  const stripTestId =
    testId ?? (isMobile ? 'mobile-composer-mentions-strip' : 'composer-mentions-strip');

  return (
    <div
      data-testid={stripTestId}
      className={isMobile ? 'scrollbar-hidden' : undefined}
      style={{
        display: 'flex',
        flexWrap: isMobile ? 'nowrap' : 'wrap',
        alignItems: 'center',
        gap: 6,
        ...(isMobile
          ? {
              overflowX: 'auto',
              overscrollBehaviorX: 'contain',
              WebkitOverflowScrolling: 'touch',
              width: '100%',
            }
          : {}),
      }}
    >
      {mentions.map((item) => {
        const isThread = item.kind === 'thread';
        const isMemory = item.kind === 'memory';
        const accessibleName = chipAccessibleName(item);
        const removeLabel = t(lang, 'mentionRemove', accessibleName);

        const chipBg = isMobile
          ? isThread
            ? 'color-mix(in srgb, var(--accent) 12%, var(--m-surface-2))'
            : isMemory
              ? 'color-mix(in srgb, var(--ansi5) 12%, var(--m-surface-2))'
              : 'var(--m-surface-2)'
          : isThread
            ? 'color-mix(in srgb, var(--accent) 11%, var(--raised))'
            : isMemory
              ? 'color-mix(in srgb, var(--ansi5) 11%, var(--raised))'
              : 'var(--raised)';

        const chipBorder = isMobile
          ? isThread
            ? '1px solid color-mix(in srgb, var(--accent) 28%, var(--m-line-strong))'
            : isMemory
              ? '1px solid color-mix(in srgb, var(--ansi5) 28%, var(--m-line-strong))'
              : '1px solid var(--m-line-strong)'
          : isThread
            ? '1px solid color-mix(in srgb, var(--accent) 28%, var(--border))'
            : isMemory
              ? '1px solid color-mix(in srgb, var(--ansi5) 28%, var(--border))'
              : '1px solid var(--border)';

        const inkPrimary = isMobile ? 'var(--m-ink)' : 'var(--foreground)';
        const inkMuted = isMobile ? 'var(--m-ink-2)' : 'var(--muted)';
        const iconColor = isThread
          ? 'var(--accent)'
          : isMemory
            ? 'var(--ansi5)'
            : inkMuted;

        return (
          <div
            key={item.key}
            data-testid="pending-mention-chip"
            data-mention-key={item.key}
            data-mention-kind={item.kind}
            title={chipTooltip(item)}
            className="animate-fade-in"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: isMobile ? 5 : 4.5,
              height: isMobile ? 30 : 25,
              padding: isMobile ? '0 5px 0 9px' : '0 4px 0 8px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: chipBg,
              border: chipBorder,
              maxWidth: isMobile ? 248 : 264,
              flexShrink: 0,
              minWidth: 0,
            }}
          >
            {isThread ? (
              item.number ? (
                <span
                  className="font-mono tabular-nums"
                  style={{
                    fontSize: isMobile ? 12 : 11.5,
                    fontWeight: 600,
                    color: 'var(--accent)',
                    flexShrink: 0,
                    lineHeight: 1,
                  }}
                >
                  #{item.number}
                </span>
              ) : (
                <Hash
                  size={isMobile ? 12.5 : 11.5}
                  aria-hidden="true"
                  style={{ color: iconColor, flexShrink: 0 }}
                />
              )
            ) : isMemory ? (
              <Sparkles
                size={isMobile ? 12.5 : 11.5}
                aria-hidden="true"
                style={{ color: iconColor, flexShrink: 0 }}
              />
            ) : (
              <FileText
                size={isMobile ? 12.5 : 11.5}
                aria-hidden="true"
                style={{ color: iconColor, flexShrink: 0 }}
              />
            )}

            <span
              style={{
                fontSize: isMobile ? 12.5 : 12,
                fontWeight: 500,
                color: inkPrimary,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                minWidth: 0,
                lineHeight: 1.2,
              }}
            >
              {isThread ? item.label : `@${item.label}`}
            </span>

            {!disabled ? (
              <button
                type="button"
                data-testid="pending-mention-remove"
                className={isMobile ? 'mobile-composer-action' : undefined}
                aria-label={removeLabel}
                title={removeLabel}
                onPointerDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onRemove(item.key);
                }}
                style={{
                  width: isMobile ? 22 : 17,
                  height: isMobile ? 22 : 17,
                  borderRadius: 'var(--radius-pill)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: inkMuted,
                  flexShrink: 0,
                  cursor: 'pointer',
                  touchAction: 'manipulation',
                }}
                onMouseEnter={
                  isMobile
                    ? undefined
                    : (e) => {
                        e.currentTarget.style.color = 'var(--foreground)';
                        e.currentTarget.style.backgroundColor = 'var(--hover)';
                      }
                }
                onMouseLeave={
                  isMobile
                    ? undefined
                    : (e) => {
                        e.currentTarget.style.color = 'var(--muted)';
                        e.currentTarget.style.backgroundColor = 'transparent';
                      }
                }
              >
                <X size={isMobile ? 12.5 : 11} />
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
};

export default PendingMentionChipStrip;
