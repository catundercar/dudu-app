import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CornerDownLeft, X } from 'lucide-react';
import type { Lang, QuoteItem } from '../../domain';
import { useMobileKeyboard } from '../mobile/useMobileKeyboard';

export const INLINE_REMARK_SCROLL_CLOSE_PX = 96;
export const INLINE_REMARK_MIN_WIDTH = 288;
export const INLINE_REMARK_MAX_WIDTH = 380;

export interface InlineRemarkAnchorRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
  align?: 'start' | 'end';
}

export interface InlineRemarkRequest {
  quote: QuoteItem;
  anchorKey: string;
  anchorRect?: InlineRemarkAnchorRect | null;
  initialReply?: string;
}

export interface InlineRemarkStrings {
  placeholder: string;
  confirm: string;
  confirmDesktopTip: string;
  close: string;
  closeTip: string;
  withReply: string;
  editReplyPlaceholder: string;
  saveReply: string;
}

export function inlineRemarkStrings(lang: Lang): InlineRemarkStrings {
  if (lang === 'zh') {
    return {
      placeholder: '输入这条引用的备注…',
      confirm: '加入待发引用',
      confirmDesktopTip: '收进底部待发队列（Enter）',
      close: '关闭',
      closeTip: '关闭（Esc）',
      withReply: '已备注',
      editReplyPlaceholder: '编辑这条引用的备注…',
      saveReply: '保存备注',
    };
  }
  return {
    placeholder: 'Reply…',
    confirm: 'Add to reply stack',
    confirmDesktopTip: 'Queue in reply stack (Enter)',
    close: 'Close',
    closeTip: 'Close (Esc)',
    withReply: 'With reply',
    editReplyPlaceholder: 'Edit reply for this quote…',
    saveReply: 'Save reply',
  };
}

export function inlineRemarkAnchorKey(quote: QuoteItem | null | undefined): string {
  if (!quote) return '';
  const eventKey = String(quote.sourceEventKey || '').trim();
  if (!eventKey) return String(quote.id || '').trim();
  if (
    quote.scope === 'paragraph' &&
    typeof quote.range?.paragraph === 'number' &&
    Number.isInteger(quote.range.paragraph) &&
    quote.range.paragraph >= 0
  ) {
    return `${eventKey}#p${quote.range.paragraph}`;
  }
  return eventKey;
}

export function isImeComposingKeyEvent(
  event: {
    isComposing?: boolean;
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
    keyCode?: number;
    which?: number;
    key?: string;
  } | null | undefined,
  composing = false,
): boolean {
  if (composing) return true;
  if (!event) return false;
  return Boolean(
    event.isComposing ||
      event.nativeEvent?.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.keyCode === 229 ||
      event.which === 229 ||
      event.key === 'Process',
  );
}

export type InlineRemarkKeyAction = 'queue' | 'close' | 'newline' | 'ignore';

export function resolveInlineRemarkKeyAction(
  event: {
    key?: string;
    shiftKey?: boolean;
    metaKey?: boolean;
    ctrlKey?: boolean;
    isComposing?: boolean;
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
    keyCode?: number;
    which?: number;
  },
  opts: {
    variant: 'desktop' | 'mobile';
    enabled?: boolean;
    composing: boolean;
  },
): InlineRemarkKeyAction {
  if (isImeComposingKeyEvent(event, opts.composing)) return 'ignore';
  const key = String(event.key || '');
  if (key === 'Escape') return 'close';
  if (key !== 'Enter') return 'ignore';

  const isEnabled = opts.enabled !== false;
  if (opts.variant === 'mobile') {
    if (event.metaKey || event.ctrlKey) {
      return isEnabled ? 'queue' : 'ignore';
    }
    return 'newline';
  }

  if (event.shiftKey) return 'newline';
  return isEnabled ? 'queue' : 'ignore';
}

export function shouldCloseInlineRemarkOnScroll(
  accumPx: number,
  deltaY: number,
  threshold = INLINE_REMARK_SCROLL_CLOSE_PX,
): { accum: number; close: boolean } {
  const dy = Number(deltaY);
  if (!Number.isFinite(dy) || dy === 0) {
    return { accum: Number(accumPx) || 0, close: false };
  }
  const next = (Number(accumPx) || 0) + dy;
  const limit =
    Number.isFinite(threshold) && threshold > 0 ? threshold : INLINE_REMARK_SCROLL_CLOSE_PX;
  return { accum: next, close: Math.abs(next) >= limit };
}

export function computeDesktopPopoverPosition(
  anchorRect: InlineRemarkAnchorRect | null | undefined,
  viewport: { width: number; height: number },
  cardWidth = 356,
  estimatedHeight = 96,
): { left: number; top: number; width: number; placement: 'above' | 'below' } {
  const vw = Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 1200;
  const vh = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 800;
  const width = Math.max(
    INLINE_REMARK_MIN_WIDTH,
    Math.min(INLINE_REMARK_MAX_WIDTH, Math.min(cardWidth, vw - 24)),
  );
  const pad = 12;

  const hasValidAnchor =
    Boolean(anchorRect) &&
    (anchorRect!.width > 0 || anchorRect!.height > 0 || anchorRect!.top > 0 || anchorRect!.left > 0);

  if (!hasValidAnchor || !anchorRect) {
    return {
      left: Math.max(pad, Math.round((vw - width) / 2)),
      top: Math.max(pad, Math.round(vh * 0.28)),
      width,
      placement: 'above',
    };
  }

  // Selections align left-to-start right above the highlighted span (like Claude Desktop);
  // right-margin paragraph/message buttons align right edge to the trigger.
  const alignStart = anchorRect.align === 'start';
  const desiredLeft = alignStart ? anchorRect.left - 8 : anchorRect.right - width;
  const left = Math.max(pad, Math.min(vw - width - pad, Math.round(desiredLeft)));

  const spaceAbove = anchorRect.top - pad;
  const spaceBelow = vh - anchorRect.bottom - pad;
  const placeBelow = spaceAbove < estimatedHeight + 12 && spaceBelow > spaceAbove;

  const rawTop = placeBelow ? anchorRect.bottom + 8 : anchorRect.top - estimatedHeight - 8;
  const top = Math.max(pad, Math.min(vh - estimatedHeight - pad, Math.round(rawTop)));

  return {
    left,
    top,
    width,
    placement: placeBelow ? 'below' : 'above',
  };
}

export interface InlineQuoteRemarkPopoverProps {
  request: InlineRemarkRequest | null;
  variant: 'desktop' | 'mobile';
  lang: Lang;
  onClose: () => void;
  onQueueQuote: (quote: QuoteItem, replyText: string, focusComposer?: boolean) => void;
}

export const InlineQuoteRemarkPopover: React.FC<InlineQuoteRemarkPopoverProps> = ({
  request,
  variant,
  lang,
  onClose,
  onQueueQuote,
}) => {
  const [draft, setDraft] = useState<string>('');
  const mobileKeyboard = useMobileKeyboard(Boolean(request) && variant === 'mobile');
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth || 1200 : 1200,
    height: typeof window !== 'undefined' ? window.innerHeight || 800 : 800,
  }));

  const cardRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef<boolean>(false);

  const strings = useMemo(() => inlineRemarkStrings(lang), [lang]);
  const quote = request?.quote ?? null;
  const quoteId = quote?.id ?? '';
  const initialReply = request?.initialReply ?? '';

  // Reset draft and auto-focus compact textarea whenever a new quote target opens
  useEffect(() => {
    if (!quoteId) return;
    setDraft(initialReply);
    composingRef.current = false;

    const focusInput = () => {
      const el = textareaRef.current;
      if (!el) return;
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
      if (initialReply) {
        const end = initialReply.length;
        try {
          el.setSelectionRange(end, end);
        } catch {
          /* ignore */
        }
      }
    };
    focusInput();
    const raf =
      typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(focusInput)
        : 0;
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [quoteId, initialReply]);

  // Auto-grow textarea between 1 and 4 lines
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const minH = variant === 'mobile' ? 30 : 24;
    const nextH = Math.max(minH, Math.min(el.scrollHeight, 96));
    el.style.height = `${nextH}px`;
  }, [draft, variant, quoteId]);

  // Track viewport size on desktop for clamped positioning
  useEffect(() => {
    if (!request || variant !== 'desktop' || typeof window === 'undefined') return;
    const sync = () => {
      setViewportSize({
        width: window.innerWidth || 1200,
        height: window.innerHeight || 800,
      });
    };
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, [request, variant]);

  // Global Esc & desktop outside-click dismiss
  useEffect(() => {
    if (!request) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (isImeComposingKeyEvent(e, composingRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };

    const onMouseDown = (e: MouseEvent) => {
      if (variant !== 'desktop') return;
      const card = cardRef.current;
      if (!card) return;
      if (e.target instanceof Node && card.contains(e.target)) return;
      onClose();
    };

    window.addEventListener('keydown', onKeyDown, true);
    if (variant === 'desktop') {
      document.addEventListener('mousedown', onMouseDown, true);
    }
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (variant === 'desktop') {
        document.removeEventListener('mousedown', onMouseDown, true);
      }
    };
  }, [request, variant, onClose]);

  const handleConfirmQueue = useCallback((focusComposer: boolean) => {
    if (!quote) return;
    onQueueQuote(quote, draft.trim(), focusComposer);
    setDraft('');
    onClose();
  }, [quote, draft, onQueueQuote, onClose]);

  const handleTextareaKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      const action = resolveInlineRemarkKeyAction(e, {
        variant,
        enabled: Boolean(quote),
        composing: composingRef.current,
      });
      if (action === 'close') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (action === 'queue') {
        e.preventDefault();
        e.stopPropagation();
        handleConfirmQueue(variant === 'desktop');
      }
    },
    [variant, quote, onClose, handleConfirmQueue],
  );

  if (!request || !quote) return null;

  const isMobile = variant === 'mobile';
  const hasReply = draft.trim().length > 0;
  const previewText = quote.preview || quote.fullText;

  const desktopPos = isMobile
    ? null
    : computeDesktopPopoverPosition(request.anchorRect, viewportSize);

  const cardSurface = isMobile ? 'var(--m-sheet)' : 'var(--raised)';
  const cardBorder = isMobile ? 'var(--m-line-strong)' : 'var(--border)';
  const cardShadow = isMobile
    ? 'var(--shadow-modal)'
    : 'var(--shadow-float)';
  const quoteBarColor = isMobile ? 'var(--m-quote-bar)' : 'var(--border)';
  const inkPrimary = isMobile ? 'var(--m-ink)' : 'var(--foreground)';
  const inkSecondary = isMobile ? 'var(--m-ink-2)' : 'var(--muted)';
  const inkTertiary = isMobile ? 'var(--m-ink-3)' : 'var(--dim)';
  const confirmBg = hasReply
    ? isMobile
      ? 'var(--m-cta-bg)'
      : 'var(--solid)'
    : isMobile
      ? 'var(--m-surface-2)'
      : 'var(--hover)';
  const confirmInk = hasReply
    ? isMobile
      ? 'var(--m-cta-ink)'
      : 'var(--solid-fg)'
    : inkSecondary;

  const cardContent = (
    <div
      ref={cardRef}
      role="dialog"
      aria-modal={isMobile ? 'true' : undefined}
      aria-label={strings.placeholder}
      data-testid="inline-remark-popover"
      data-variant={variant}
      data-anchor-key={request.anchorKey}
      className="inline-remark-card no-drag"
      onClick={(e) => e.stopPropagation()}
      style={{
        width: isMobile ? '100%' : desktopPos?.width,
        maxWidth: isMobile ? 420 : INLINE_REMARK_MAX_WIDTH,
        borderRadius: isMobile ? 'var(--radius-bubble)' : 'var(--radius-modal)',
        backgroundColor: cardSurface,
        border: `1px solid ${cardBorder}`,
        boxShadow: cardShadow,
        color: inkPrimary,
        padding: isMobile ? '12px 13px 11px' : '10px 12px 9px',
        display: 'flex',
        flexDirection: 'column',
        gap: isMobile ? 10 : 8,
        pointerEvents: 'auto',
      }}
    >
      {/* Row 1: Claude-style minimal `| <quoted excerpt>` + quiet dismiss `×` */}
      <div
        data-testid="inline-remark-preview"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          minWidth: 0,
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 2,
            height: 14,
            borderRadius: 'var(--radius-pill)',
            backgroundColor: quoteBarColor,
            flexShrink: 0,
          }}
        />
        <span
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: isMobile ? 13 : 12,
            lineHeight: 1.35,
            color: inkSecondary,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={quote.fullText}
        >
          {previewText}
        </span>

        {quote.scope === 'paragraph' && quote.scopeLabel ? (
          <span
            style={{
              fontSize: 10.5,
              color: inkTertiary,
              flexShrink: 0,
              whiteSpace: 'nowrap',
            }}
          >
            {quote.scopeLabel}
          </span>
        ) : null}

        <button
          type="button"
          data-testid="inline-remark-close"
          aria-label={strings.close}
          title={isMobile ? strings.close : strings.closeTip}
          onPointerDown={(e) => e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onClose}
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
          <X size={isMobile ? 13.5 : 12} />
        </button>
      </div>

      {/* Row 2: Borderless inline reply input + Enter/Confirm queue trigger */}
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-end',
          gap: 8,
          minWidth: 0,
        }}
      >
        <textarea
          ref={textareaRef}
          data-testid="inline-remark-input"
          rows={1}
          value={draft}
          placeholder={strings.placeholder}
          onChange={(e) => setDraft(e.target.value)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={handleTextareaKeyDown}
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: isMobile ? 30 : 24,
            maxHeight: 96,
            resize: 'none',
            border: 'none',
            outline: 'none',
            backgroundColor: 'transparent',
            color: inkPrimary,
            fontSize: isMobile ? 16 : 13.5,
            lineHeight: 1.4,
            padding: '2px 0',
            fontFamily: 'inherit',
          }}
        />

        <button
          type="button"
          data-testid="inline-remark-confirm"
          aria-label={strings.confirm}
          title={isMobile ? strings.confirm : strings.confirmDesktopTip}
          onPointerDown={(e) => e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => handleConfirmQueue(false)}
          style={{
            width: isMobile ? 30 : 26,
            height: isMobile ? 30 : 26,
            borderRadius: 'var(--radius-pill)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: confirmBg,
            color: confirmInk,
            cursor: 'pointer',
            transition: 'background-color 140ms ease, color 140ms ease',
            flexShrink: 0,
            touchAction: 'manipulation',
          }}
        >
          <CornerDownLeft size={isMobile ? 14.5 : 13} strokeWidth={2.2} />
        </button>
      </div>
    </div>
  );

  if (isMobile) {
    return (
      <div
        data-testid="inline-remark-overlay"
        data-keyboard-offset={mobileKeyboard.bottomOffset}
        data-keyboard-open={mobileKeyboard.isOpen ? 'true' : 'false'}
        style={{
          position: 'fixed',
          left: 0,
          right: 0,
          top: mobileKeyboard.viewportTop,
          bottom: mobileKeyboard.bottomOffset,
          zIndex: 185,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'flex-end',
          alignItems: 'center',
          paddingTop: 'calc(14px + var(--mobile-safe-top, env(safe-area-inset-top)))',
          paddingLeft: 'max(14px, env(safe-area-inset-left))',
          paddingRight: 'max(14px, env(safe-area-inset-right))',
          paddingBottom: mobileKeyboard.isOpen
            ? '12px'
            : 'calc(18px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))',
        }}
      >
        <div
          data-testid="inline-remark-backdrop"
          onClick={onClose}
          style={{
            position: 'absolute',
            inset: 0,
            backgroundColor: 'var(--m-scrim)',
          }}
        />
        <div
          style={{
            position: 'relative',
            zIndex: 1,
            width: '100%',
            display: 'flex',
            justifyContent: 'center',
          }}
        >
          {cardContent}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="inline-remark-overlay"
      style={{
        position: 'fixed',
        left: desktopPos!.left,
        top: desktopPos!.top,
        zIndex: 120,
        pointerEvents: 'none',
      }}
    >
      {cardContent}
    </div>
  );
};

export default InlineQuoteRemarkPopover;
