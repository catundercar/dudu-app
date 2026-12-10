import React, { useCallback, useEffect, useState } from 'react';
import { Quote } from 'lucide-react';
import {
  formatQuoteScopeLabel,
  type Lang,
  locateQuoteRange,
  normalizeQuote,
  type QuoteItem,
  t,
} from '../../domain';
import type { InlineRemarkAnchorRect } from './InlineQuoteRemarkPopover';

export interface FloatingQuoteToolbarProps {
  containerRef: React.RefObject<HTMLElement | null>;
  rawTextByEventKey?: Map<string, string>;
  lang: Lang;
  disabled?: boolean;
  onAddQuote: (quote: QuoteItem, anchorRect?: InlineRemarkAnchorRect | null) => void;
}

interface ActiveSelectionState {
  eventKey: string;
  author: string;
  time: string;
  selectedText: string;
  x: number;
  y: number;
  placeBelow: boolean;
  selectionRect: InlineRemarkAnchorRect;
}

function findMessageAncestor(node: Node | null, stopAt: HTMLElement | null): HTMLElement | null {
  let cur: Node | null = node;
  while (cur && cur !== stopAt) {
    if (cur instanceof HTMLElement && cur.dataset.eventKey) {
      return cur;
    }
    cur = cur.parentNode;
  }
  return null;
}

export const FloatingQuoteToolbar: React.FC<FloatingQuoteToolbarProps> = ({
  containerRef,
  rawTextByEventKey,
  lang,
  disabled = false,
  onAddQuote,
}) => {
  const [selectionState, setSelectionState] = useState<ActiveSelectionState | null>(null);

  const readSelection = useCallback((): ActiveSelectionState | null => {
    const container = containerRef.current;
    if (disabled || !container || typeof window === 'undefined') {
      return null;
    }

    const sel = window.getSelection();
    if (
      !sel ||
      sel.isCollapsed ||
      sel.rangeCount === 0 ||
      !container.contains(sel.anchorNode) ||
      !container.contains(sel.focusNode)
    ) {
      return null;
    }

    const text = sel.toString().replace(/\r\n?/g, '\n').trim();
    if (!text) {
      return null;
    }

    const anchorMsg = findMessageAncestor(sel.anchorNode, container);
    const focusMsg = findMessageAncestor(sel.focusNode, container);
    if (!anchorMsg || anchorMsg !== focusMsg) {
      return null;
    }

    const eventKey = anchorMsg.dataset.eventKey || '';
    if (!eventKey) {
      return null;
    }

    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      return null;
    }

    const containerRect = container.getBoundingClientRect();
    if (rect.bottom < containerRect.top || rect.top > containerRect.bottom) {
      return null;
    }

    const vw = window.innerWidth || 1200;
    const centerX = Math.max(72, Math.min(vw - 72, rect.left + rect.width / 2));
    const placeBelow = rect.top < 64;
    const targetY = placeBelow ? rect.bottom + 8 : rect.top - 8;

    return {
      eventKey,
      author: anchorMsg.dataset.quoteAuthor || 'PM',
      time: anchorMsg.dataset.quoteTime || '',
      selectedText: text,
      x: centerX,
      y: targetY,
      placeBelow,
      selectionRect: {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
        align: 'start',
      },
    };
  }, [containerRef, disabled]);

  useEffect(() => {
    if (disabled) {
      setSelectionState(null);
      return;
    }
    let rafId = 0;
    const scheduleEval = () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        setSelectionState(readSelection());
      });
    };

    const container = containerRef.current;
    document.addEventListener('selectionchange', scheduleEval);
    document.addEventListener('mouseup', scheduleEval);
    document.addEventListener('keyup', scheduleEval);
    container?.addEventListener('scroll', scheduleEval, { passive: true });
    window.addEventListener('resize', scheduleEval);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      document.removeEventListener('selectionchange', scheduleEval);
      document.removeEventListener('mouseup', scheduleEval);
      document.removeEventListener('keyup', scheduleEval);
      container?.removeEventListener('scroll', scheduleEval);
      window.removeEventListener('resize', scheduleEval);
    };
  }, [containerRef, disabled, readSelection]);

  const handleQuoteSelection = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      // A document selection can move before the scheduled toolbar refresh.
      const current = readSelection();
      setSelectionState(null);
      if (!current) return;

      const rawMarkdown = rawTextByEventKey?.get(current.eventKey) ?? '';
      const range = rawMarkdown
        ? locateQuoteRange(rawMarkdown, current.selectedText)
        : undefined;

      const quote = normalizeQuote(
        {
          id: `${current.eventKey}#sel#${Date.now().toString(36)}`,
          sourceEventKey: current.eventKey,
          author: current.author,
          time: current.time,
          fullText: current.selectedText,
          scope: 'selection',
          scopeLabel: formatQuoteScopeLabel('selection', range, lang),
          range,
        },
        lang,
      );

      if (quote) {
        onAddQuote(quote, current.selectionRect);
      }

      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        /* ignore */
      }
    },
    [readSelection, rawTextByEventKey, lang, onAddQuote],
  );

  if (disabled || !selectionState) return null;

  return (
    <div
      role="toolbar"
      aria-label={t(lang, 'quoteSelection')}
      style={{
        position: 'fixed',
        left: selectionState.x,
        top: selectionState.y,
        transform: selectionState.placeBelow ? 'translate(-50%, 0)' : 'translate(-50%, -100%)',
        zIndex: 90,
        pointerEvents: 'auto',
      }}
    >
      <div
        className="animate-fade-in"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          padding: 3,
          borderRadius: 'var(--radius-xl)',
          backgroundColor: 'var(--raised)',
          border: '1px solid var(--border)',
          boxShadow: 'var(--shadow-float)',
        }}
      >
        <button
          type="button"
          data-testid="floating-quote-btn"
          onMouseDown={(e) => {
            // Keep current text selection alive until click completes
            e.preventDefault();
            e.stopPropagation();
          }}
          onClick={handleQuoteSelection}
          className="transition-craft"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5.5,
            height: 27,
            padding: '0 10px',
            borderRadius: 'var(--radius-lg)',
            backgroundColor: 'transparent',
            color: 'var(--foreground)',
            fontSize: 12.5,
            fontWeight: 500,
            whiteSpace: 'nowrap',
            cursor: 'pointer',
            userSelect: 'none',
            WebkitUserSelect: 'none',
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.backgroundColor = 'var(--hover)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.backgroundColor = 'transparent';
          }}
        >
          <Quote size={12.5} style={{ color: 'var(--muted)' }} />
          <span>{lang === 'zh' ? '引用' : 'Quote'}</span>
        </button>
      </div>
    </div>
  );
};

export default FloatingQuoteToolbar;
