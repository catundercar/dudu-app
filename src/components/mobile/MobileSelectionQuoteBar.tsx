import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Quote, X } from 'lucide-react';
import { type Lang, t } from '../../domain';
import {
  clearNativeTextSelection,
  resolveSelectionMessageHolder,
} from './mobileGestures';

export const SELECTION_UPDATE_THROTTLE_MS = 50;
export const SELECTION_COLLAPSE_GRACE_MS = 160;
const BAR_INTERACTION_SAFETY_MS = 450;

export interface MobileSelectionQuote {
  text: string;
  eventKey: string;
  rawMarkdown: string;
  author: string;
  time: string;
}

export interface UseMobileTextSelectionOptions {
  containerRef: React.RefObject<HTMLElement | null>;
  rawMarkdownByKey: Map<string, string>;
  disabled?: boolean;
  onSelectionActive?: () => void;
}

export interface UseMobileTextSelectionResult {
  selectionQuote: MobileSelectionQuote | null;
  latestSelectionRef: React.RefObject<MobileSelectionQuote | null>;
  getLatestSelection: () => MobileSelectionQuote | null;
  beginBarInteraction: () => void;
  consumeSelection: () => MobileSelectionQuote | null;
  dismissSelection: () => void;
}

function sameSelectionQuote(
  a: MobileSelectionQuote | null,
  b: MobileSelectionQuote | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.text === b.text &&
    a.eventKey === b.eventKey &&
    a.author === b.author &&
    a.time === b.time
  );
}

/**
 * Manages iOS WKWebView / Safari text selection inside a mobile conversation stream:
 * - Resolves the owning `[data-event-key]` message (tolerating WebKit's offset-0 next-block quirk)
 * - Synchronously caches the latest non-empty selection in `latestSelectionRef` so tapping
 *   action buttons NEVER drops the quote even if iOS collapses `window.getSelection()` on `touchstart`
 * - Uses leading + trailing throttle during selection-handle drags so the docked bar appears
 *   instantly and updates its excerpt preview smoothly with zero flicker/remount
 * - Preserves the bar briefly across transient 1-frame empty collapses while a finger is down
 *   dragging handles, and clears immediately when the user dismisses the selection
 */
export function useMobileTextSelection(
  opts: UseMobileTextSelectionOptions,
): UseMobileTextSelectionResult {
  const { containerRef, rawMarkdownByKey, disabled = false, onSelectionActive } = opts;

  const [selectionQuote, setSelectionQuote] = useState<MobileSelectionQuote | null>(null);

  const selectionQuoteRef = useRef<MobileSelectionQuote | null>(null);
  selectionQuoteRef.current = selectionQuote;

  const latestSelectionRef = useRef<MobileSelectionQuote | null>(null);
  const rawMarkdownByKeyRef = useRef(rawMarkdownByKey);
  rawMarkdownByKeyRef.current = rawMarkdownByKey;

  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  const onSelectionActiveRef = useRef(onSelectionActive);
  onSelectionActiveRef.current = onSelectionActive;

  const interactingWithBarRef = useRef(false);
  const touchDownOnPageRef = useRef(false);
  const lastEmitAtRef = useRef(0);
  const throttleTimerRef = useRef<number | null>(null);
  const collapseGraceTimerRef = useRef<number | null>(null);
  const interactionResetTimerRef = useRef<number | null>(null);

  const clearTimers = useCallback(() => {
    if (throttleTimerRef.current !== null) {
      window.clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
    if (collapseGraceTimerRef.current !== null) {
      window.clearTimeout(collapseGraceTimerRef.current);
      collapseGraceTimerRef.current = null;
    }
  }, []);

  const clearInteractionTimer = useCallback(() => {
    if (interactionResetTimerRef.current !== null) {
      window.clearTimeout(interactionResetTimerRef.current);
      interactionResetTimerRef.current = null;
    }
  }, []);

  const readLiveSelection = useCallback((): MobileSelectionQuote | null => {
    if (disabledRef.current || typeof window === 'undefined') return null;
    const container = containerRef.current;
    if (!container) return null;

    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed) return null;

    const selectedText = sel.toString().replace(/\r\n?/g, '\n').trim();
    if (!selectedText) return null;

    const holder = resolveSelectionMessageHolder(sel, container);
    if (!holder) return null;

    const eventKey = holder.dataset.eventKey || '';
    if (!eventKey) return null;

    const author = holder.dataset.quoteAuthor || 'PM';
    const time = holder.dataset.quoteTime || '';
    const rawMarkdown = rawMarkdownByKeyRef.current.get(eventKey) || selectedText;

    return {
      text: selectedText,
      eventKey,
      rawMarkdown,
      author,
      time,
    };
  }, [containerRef]);

  const commitSelectionState = useCallback((next: MobileSelectionQuote | null) => {
    lastEmitAtRef.current = Date.now();
    setSelectionQuote((prev) => (sameSelectionQuote(prev, next) ? prev : next));
  }, []);

  const syncFromLiveSelection = useCallback(
    (optsSync?: { forceImmediate?: boolean }) => {
      if (disabledRef.current) {
        clearTimers();
        latestSelectionRef.current = null;
        commitSelectionState(null);
        return;
      }

      const next = readLiveSelection();
      if (next) {
        if (collapseGraceTimerRef.current !== null) {
          window.clearTimeout(collapseGraceTimerRef.current);
          collapseGraceTimerRef.current = null;
        }
        latestSelectionRef.current = next;
        onSelectionActiveRef.current?.();

        const isFirstAppear = selectionQuoteRef.current === null;
        const now = Date.now();
        const elapsed = now - lastEmitAtRef.current;

        if (
          optsSync?.forceImmediate ||
          isFirstAppear ||
          elapsed >= SELECTION_UPDATE_THROTTLE_MS
        ) {
          if (throttleTimerRef.current !== null) {
            window.clearTimeout(throttleTimerRef.current);
            throttleTimerRef.current = null;
          }
          commitSelectionState(next);
        } else if (throttleTimerRef.current === null) {
          throttleTimerRef.current = window.setTimeout(() => {
            throttleTimerRef.current = null;
            const latest = readLiveSelection() ?? latestSelectionRef.current;
            if (latest && !disabledRef.current) {
              latestSelectionRef.current = latest;
              commitSelectionState(latest);
            }
          }, Math.max(16, SELECTION_UPDATE_THROTTLE_MS - elapsed));
        }
        return;
      }

      // Live selection is empty/collapsed or moved outside conversation messages
      if (interactingWithBarRef.current) {
        // Keep bar & cached selection alive while user is tapping a bar button on iOS
        return;
      }

      if (!optsSync?.forceImmediate && touchDownOnPageRef.current && selectionQuoteRef.current) {
        // Finger is still down (e.g. crossing iOS selection handles); wait briefly before hiding
        if (collapseGraceTimerRef.current === null) {
          collapseGraceTimerRef.current = window.setTimeout(() => {
            collapseGraceTimerRef.current = null;
            if (interactingWithBarRef.current) return;
            const recheck = readLiveSelection();
            if (recheck) {
              latestSelectionRef.current = recheck;
              commitSelectionState(recheck);
            } else {
              latestSelectionRef.current = null;
              commitSelectionState(null);
            }
          }, SELECTION_COLLAPSE_GRACE_MS);
        }
        return;
      }

      clearTimers();
      latestSelectionRef.current = null;
      commitSelectionState(null);
    },
    [clearTimers, commitSelectionState, readLiveSelection],
  );

  // Immediately clear when disabled (e.g. inline remark popover opened)
  useEffect(() => {
    if (!disabled) return;
    interactingWithBarRef.current = false;
    clearInteractionTimer();
    clearTimers();
    latestSelectionRef.current = null;
    setSelectionQuote((prev) => (prev ? null : prev));
  }, [disabled, clearInteractionTimer, clearTimers]);

  // Listen to document `selectionchange` and passive touch lifecycle for handle-drag stabilization
  useEffect(() => {
    if (typeof document === 'undefined') return;

    const onSelectionChange = () => {
      syncFromLiveSelection();
    };

    const onDocTouchStart = (e: TouchEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : (e.target as Node | null)?.parentElement ?? null;
      if (target?.closest('[data-mobile-selection-bar="true"]')) {
        return;
      }
      touchDownOnPageRef.current = true;
    };

    const onDocTouchFinish = () => {
      if (!touchDownOnPageRef.current) return;
      touchDownOnPageRef.current = false;
      if (!interactingWithBarRef.current) {
        syncFromLiveSelection({ forceImmediate: true });
      }
    };

    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('touchstart', onDocTouchStart, { passive: true });
    document.addEventListener('touchend', onDocTouchFinish, { passive: true });
    document.addEventListener('touchcancel', onDocTouchFinish, { passive: true });

    return () => {
      clearTimers();
      clearInteractionTimer();
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('touchstart', onDocTouchStart);
      document.removeEventListener('touchend', onDocTouchFinish);
      document.removeEventListener('touchcancel', onDocTouchFinish);
    };
  }, [syncFromLiveSelection, clearTimers, clearInteractionTimer]);

  const beginBarInteraction = useCallback(() => {
    interactingWithBarRef.current = true;
    if (collapseGraceTimerRef.current !== null) {
      window.clearTimeout(collapseGraceTimerRef.current);
      collapseGraceTimerRef.current = null;
    }
    // Capture live selection right before iOS collapses it on touchstart
    const live = readLiveSelection();
    if (live) {
      latestSelectionRef.current = live;
    }
    clearInteractionTimer();
    interactionResetTimerRef.current = window.setTimeout(() => {
      interactionResetTimerRef.current = null;
      interactingWithBarRef.current = false;
      syncFromLiveSelection({ forceImmediate: true });
    }, BAR_INTERACTION_SAFETY_MS);
  }, [readLiveSelection, clearInteractionTimer, syncFromLiveSelection]);

  const getLatestSelection = useCallback((): MobileSelectionQuote | null => {
    const live = readLiveSelection();
    if (live) {
      latestSelectionRef.current = live;
      return live;
    }
    return latestSelectionRef.current ?? selectionQuoteRef.current;
  }, [readLiveSelection]);

  const consumeSelection = useCallback((): MobileSelectionQuote | null => {
    const snapshot = getLatestSelection();
    interactingWithBarRef.current = false;
    touchDownOnPageRef.current = false;
    clearInteractionTimer();
    clearTimers();
    latestSelectionRef.current = null;
    setSelectionQuote(null);
    clearNativeTextSelection();
    return snapshot;
  }, [getLatestSelection, clearInteractionTimer, clearTimers]);

  const dismissSelection = useCallback(() => {
    interactingWithBarRef.current = false;
    touchDownOnPageRef.current = false;
    clearInteractionTimer();
    clearTimers();
    latestSelectionRef.current = null;
    setSelectionQuote(null);
    clearNativeTextSelection();
  }, [clearInteractionTimer, clearTimers]);

  return {
    selectionQuote,
    latestSelectionRef,
    getLatestSelection,
    beginBarInteraction,
    consumeSelection,
    dismissSelection,
  };
}

export interface MobileSelectionQuoteBarProps {
  selection: MobileSelectionQuote | null;
  lang: Lang;
  copied?: boolean;
  onBeginInteraction: () => void;
  onQuote: () => void;
  onCopy?: () => void;
  onDismiss: () => void;
}

/**
 * iOS-dedicated fixed-dock selection bar anchored cleanly above the bottom Composer.
 * 100% avoids colliding with the iOS native black edit callout (`Copy | Look Up | Share`)
 * that floats directly above selected text, previews the live selected range as the user
 * drags blue selection handles, and guards pointer/touch events so tapping Quote never drops
 * the cached selection.
 */
export const MobileSelectionQuoteBar: React.FC<MobileSelectionQuoteBarProps> = ({
  selection,
  lang,
  copied = false,
  onBeginInteraction,
  onQuote,
  onCopy,
  onDismiss,
}) => {
  if (!selection) return null;

  const zh = lang === 'zh';
  const singleLinePreview = selection.text.replace(/\s+/g, ' ').trim();

  const guardSelectionMouse = (e: React.PointerEvent | React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    onBeginInteraction();
  };

  const guardSelectionTouch = () => {
    onBeginInteraction();
  };

  return (
    <div
      data-testid="mobile-quote-bar"
      data-mobile-selection-bar="true"
      data-no-gesture="true"
      data-no-select="true"
      className="m-selection-bar m-no-select"
      onTouchStart={guardSelectionTouch}
      style={{
        width: '100%',
        padding: '2px 14px 4px',
        display: 'flex',
        justifyContent: 'center',
        flexShrink: 0,
        zIndex: 35,
        userSelect: 'none',
        WebkitUserSelect: 'none',
        WebkitTouchCallout: 'none',
      }}
    >
      <div
        style={{
          width: '100%',
          borderRadius: 'var(--radius-bubble)',
          backgroundColor: 'var(--m-glass)',
          backdropFilter: 'blur(24px) saturate(160%)',
          WebkitBackdropFilter: 'blur(24px) saturate(160%)',
          border: '1px solid var(--m-glass-border)',
          boxShadow: 'var(--shadow-float)',
          padding: '6px 7px 6px 11px',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          minWidth: 0,
        }}
      >
        {/* Left: Live Selected Snippet Preview */}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <span
            aria-hidden="true"
            style={{
              width: 2.5,
              height: 18,
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-quote-bar)',
              flexShrink: 0,
            }}
          />
          <span
            data-testid="mobile-quote-bar-preview"
            title={singleLinePreview}
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: 13,
              lineHeight: 1.35,
              color: 'var(--m-ink)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            &ldquo;{singleLinePreview}&rdquo;
          </span>
        </div>

        {/* Right: Primary Quote CTA + Quiet Copy + Dismiss */}
        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            data-testid="mobile-quote-bar-confirm"
            className="m-press-pill"
            onTouchStart={guardSelectionTouch}
            onPointerDown={guardSelectionMouse}
            onMouseDown={guardSelectionMouse}
            onClick={(e) => {
              e.stopPropagation();
              onQuote();
            }}
            style={{
              height: 30,
              padding: '0 11px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-cta-bg)',
              color: 'var(--m-cta-ink)',
              fontSize: 12.5,
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              flexShrink: 0,
              touchAction: 'manipulation',
            }}
          >
            <Quote size={12} />
            <span>{t(lang, 'quoteSelection')}</span>
          </button>

          {onCopy ? (
            <button
              type="button"
              data-testid="mobile-quote-bar-copy"
              className="m-press-pill"
              aria-label={copied ? (zh ? '已复制' : 'Copied') : zh ? '复制所选' : 'Copy selection'}
              title={copied ? (zh ? '已复制' : 'Copied') : zh ? '复制' : 'Copy'}
              onTouchStart={guardSelectionTouch}
              onPointerDown={guardSelectionMouse}
              onMouseDown={guardSelectionMouse}
              onClick={(e) => {
                e.stopPropagation();
                onCopy();
              }}
              style={{
                width: 30,
                height: 30,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-surface-2)',
                color: copied ? 'var(--m-dot-work)' : 'var(--m-ink-2)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
                touchAction: 'manipulation',
              }}
            >
              {copied ? <Check size={13.5} /> : <Copy size={13} />}
            </button>
          ) : null}

          <button
            type="button"
            data-testid="mobile-quote-bar-close"
            className="m-press-pill"
            aria-label={t(lang, 'close')}
            onTouchStart={guardSelectionTouch}
            onPointerDown={guardSelectionMouse}
            onMouseDown={guardSelectionMouse}
            onClick={(e) => {
              e.stopPropagation();
              onDismiss();
            }}
            style={{
              width: 28,
              height: 28,
              borderRadius: 'var(--radius-pill)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--m-ink-2)',
              flexShrink: 0,
              touchAction: 'manipulation',
            }}
          >
            <X size={14} />
          </button>
        </div>
      </div>
    </div>
  );
};

export default MobileSelectionQuoteBar;
