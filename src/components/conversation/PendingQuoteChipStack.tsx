import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, CornerUpLeft, X } from 'lucide-react';
import { type Lang, t } from '../../domain';
import {
  inlineRemarkStrings,
  resolveInlineRemarkKeyAction,
} from './InlineQuoteRemarkPopover';
import type { PendingQuoteEntry } from './quoteStack';

export interface PendingQuoteChipStackProps {
  entries: PendingQuoteEntry[];
  variant: 'desktop' | 'mobile';
  lang: Lang;
  maxHeight?: number;
  onUpdateReply: (quoteId: string, reply: string) => void;
  onRemove: (quoteId: string) => void;
  onJumpToEvent?: (eventKey: string) => void;
}

export const PendingQuoteChipStack: React.FC<PendingQuoteChipStackProps> = ({
  entries,
  variant,
  lang,
  maxHeight,
  onUpdateReply,
  onRemove,
}) => {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<string>('');
  const originalReplyRef = useRef<string>('');
  const editInputRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef<boolean>(false);
  const skipBlurCommitRef = useRef<boolean>(false);

  const strings = useMemo(() => inlineRemarkStrings(lang), [lang]);
  const isMobile = variant === 'mobile';

  // Clear active editor if the edited quote was removed or sent
  useEffect(() => {
    if (!editingId) return;
    if (!entries.some((item) => item.quote.id === editingId)) {
      setEditingId(null);
      setEditDraft('');
    }
  }, [entries, editingId]);

  // Auto-focus inline reply editor when a chip enters edit mode
  useEffect(() => {
    if (!editingId) return;
    composingRef.current = false;
    skipBlurCommitRef.current = false;
    const focusEl = () => {
      const el = editInputRef.current;
      if (!el) return;
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
      const end = el.value.length;
      try {
        el.setSelectionRange(end, end);
      } catch {
        /* ignore */
      }
    };
    focusEl();
    const raf =
      typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(focusEl)
        : 0;
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [editingId]);

  // Auto-grow inline edit textarea
  useLayoutEffect(() => {
    const el = editInputRef.current;
    if (!el || !editingId) return;
    el.style.height = 'auto';
    const minH = isMobile ? 28 : 22;
    el.style.height = `${Math.max(minH, Math.min(el.scrollHeight, 84))}px`;
  }, [editDraft, editingId, isMobile]);

  const startEditing = useCallback((entry: PendingQuoteEntry) => {
    originalReplyRef.current = entry.reply;
    setEditDraft(entry.reply);
    setEditingId(entry.quote.id);
  }, []);

  const commitEdit = useCallback(
    (quoteId: string, value: string) => {
      onUpdateReply(quoteId, value.trim());
      setEditingId(null);
      setEditDraft('');
    },
    [onUpdateReply],
  );

  const cancelEdit = useCallback(
    (quoteId: string) => {
      skipBlurCommitRef.current = true;
      onUpdateReply(quoteId, originalReplyRef.current);
      setEditingId(null);
      setEditDraft('');
    },
    [onUpdateReply],
  );

  if (!entries.length) return null;

  const containerTestId = isMobile ? 'mobile-quote-tray' : 'composer-quotes-tray';
  const itemTestId = isMobile ? 'mobile-quote-preview-item' : 'composer-quote-chip';
  const removeTestId = isMobile ? 'mobile-quote-remove-btn' : 'quote-chip-remove-btn';

  const rowDivider = isMobile ? 'var(--m-line)' : 'var(--border-subtle)';
  const trayBg = isMobile
    ? 'var(--m-quote-bg)'
    : 'color-mix(in srgb, var(--raised) 76%, var(--surface))';
  const inkPrimary = isMobile ? 'var(--m-ink)' : 'var(--foreground)';
  const inkSecondary = isMobile ? 'var(--m-ink-2)' : 'var(--muted)';
  const inkTertiary = isMobile ? 'var(--m-ink-3)' : 'var(--dim)';
  const badgeBg = isMobile ? 'var(--m-surface-2)' : 'var(--surface)';

  return (
    <div
      data-testid={containerTestId}
      className={isMobile ? 'scrollbar-hidden' : undefined}
      style={{
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: trayBg,
        borderBottom: isMobile ? undefined : `1px solid ${rowDivider}`,
        borderRadius: isMobile ? 'var(--radius-modal)' : 0,
        border: isMobile ? `1px solid var(--m-quote-border)` : undefined,
        maxHeight: maxHeight ?? (isMobile ? 156 : 168),
        overflowY: 'auto',
        WebkitOverflowScrolling: isMobile ? 'touch' : undefined,
      }}
    >
      {entries.map((entry, idx) => {
        const q = entry.quote;
        const isEditing = editingId === q.id;
        const hasReply = entry.reply.trim().length > 0;
        const snippet = q.preview || q.fullText;

        return (
          <div
            key={q.id}
            data-testid={itemTestId}
            data-quote-id={q.id}
            data-has-reply={hasReply ? 'true' : 'false'}
            data-editing={isEditing ? 'true' : 'false'}
            className="animate-fade-in"
            style={{
              display: 'flex',
              flexDirection: 'column',
              borderTop: idx > 0 ? `1px solid ${rowDivider}` : undefined,
              flexShrink: 0,
            }}
          >
            {/* Primary Single-Line Claude Chip Row: `↩ "<snippet>"   With reply   ×` */}
            <div
              className={isMobile ? 'quote-chip-row quote-chip-row--mobile' : 'quote-chip-row'}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: isMobile ? 7 : 8,
                padding: isMobile ? '7px 8px 7px 11px' : '7px 10px 7px 13px',
                minHeight: isMobile ? 38 : 34,
              }}
            >
              <button
                type="button"
                data-testid="quote-chip-edit-trigger"
                onClick={() => {
                  if (isEditing) {
                    commitEdit(q.id, editDraft);
                  } else {
                    startEditing(entry);
                  }
                }}
                title={
                  hasReply
                    ? `${entry.reply} (${strings.editReplyPlaceholder})`
                    : strings.editReplyPlaceholder
                }
                style={{
                  flex: 1,
                  minWidth: 0,
                  display: 'flex',
                  alignItems: 'center',
                  gap: isMobile ? 7 : 8,
                  textAlign: 'left',
                  cursor: 'pointer',
                  touchAction: 'manipulation',
                }}
              >
                <CornerUpLeft
                  size={isMobile ? 13 : 12.5}
                  style={{ color: inkTertiary, flexShrink: 0 }}
                />

                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: isMobile ? 13 : 12.5,
                    lineHeight: 1.35,
                    color: inkSecondary,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  &ldquo;{snippet}&rdquo;
                </span>

                {hasReply ? (
                  <span
                    data-testid="quote-chip-with-reply"
                    style={{
                      fontSize: isMobile ? 11.5 : 11,
                      fontWeight: 500,
                      color: inkTertiary,
                      padding: isMobile ? '1px 7px' : '1px 6px',
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor: badgeBg,
                      flexShrink: 0,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {strings.withReply}
                  </span>
                ) : null}
              </button>

              <button
                type="button"
                data-testid={removeTestId}
                className={isMobile ? 'mobile-composer-action quote-chip-remove' : 'quote-chip-remove'}
                aria-label={t(lang, 'quoteRemove')}
                title={t(lang, 'quoteRemove')}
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
                  if (isEditing) {
                    skipBlurCommitRef.current = true;
                    setEditingId(null);
                    setEditDraft('');
                  }
                  onRemove(q.id);
                }}
                style={{
                  width: isMobile ? 24 : 20,
                  height: isMobile ? 24 : 20,
                  borderRadius: 'var(--radius-pill)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: inkTertiary,
                  flexShrink: 0,
                  cursor: 'pointer',
                  touchAction: 'manipulation',
                }}
              >
                <X size={isMobile ? 13.5 : 12.5} />
              </button>
            </div>

            {/* In-Place Reply Editor (revealed when user clicks the chip) */}
            {isEditing ? (
              <div
                data-testid="quote-chip-inline-editor"
                style={{
                  display: 'flex',
                  alignItems: 'flex-end',
                  gap: 6,
                  padding: isMobile ? '0 10px 8px 30px' : '0 10px 8px 33px',
                }}
              >
                <textarea
                  ref={editInputRef}
                  data-testid="quote-chip-edit-input"
                  rows={1}
                  value={editDraft}
                  placeholder={strings.editReplyPlaceholder}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setEditDraft(nextVal);
                    onUpdateReply(q.id, nextVal);
                  }}
                  onCompositionStart={() => {
                    composingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false;
                  }}
                  onBlur={() => {
                    if (skipBlurCommitRef.current) {
                      skipBlurCommitRef.current = false;
                      return;
                    }
                    commitEdit(q.id, editDraft);
                  }}
                  onKeyDown={(e) => {
                    const action = resolveInlineRemarkKeyAction(e, {
                      variant,
                      enabled: true,
                      composing: composingRef.current,
                    });
                    if (action === 'close') {
                      e.preventDefault();
                      e.stopPropagation();
                      cancelEdit(q.id);
                      return;
                    }
                    if (action === 'queue') {
                      e.preventDefault();
                      e.stopPropagation();
                      commitEdit(q.id, editDraft);
                    }
                  }}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    minHeight: isMobile ? 28 : 22,
                    maxHeight: 84,
                    resize: 'none',
                    borderRadius: 'var(--radius-lg)',
                    border: `1px solid ${rowDivider}`,
                    backgroundColor: isMobile ? 'var(--m-surface)' : 'var(--surface)',
                    color: inkPrimary,
                    fontSize: isMobile ? 16 : 12.5,
                    lineHeight: 1.4,
                    padding: isMobile ? '5px 8px' : '4px 8px',
                    outline: 'none',
                    fontFamily: 'inherit',
                  }}
                />

                <button
                  type="button"
                  data-testid="quote-chip-edit-save"
                  aria-label={strings.saveReply}
                  title={strings.saveReply}
                  onPointerDown={(e) => e.preventDefault()}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => commitEdit(q.id, editDraft)}
                  style={{
                    width: isMobile ? 28 : 24,
                    height: isMobile ? 28 : 24,
                    borderRadius: 'var(--radius-pill)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: isMobile ? 'var(--m-cta-bg)' : 'var(--solid)',
                    color: isMobile ? 'var(--m-cta-ink)' : 'var(--solid-fg)',
                    flexShrink: 0,
                    cursor: 'pointer',
                    touchAction: 'manipulation',
                  }}
                >
                  <Check size={isMobile ? 14 : 12.5} strokeWidth={2.4} />
                </button>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
};

export default PendingQuoteChipStack;
