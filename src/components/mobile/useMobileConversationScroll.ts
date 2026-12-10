import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type React from 'react';
import { hasActiveTextSelection, prefersReducedMotion } from './mobileGestures';
import type { MobileKeyboardMetrics } from './useMobileKeyboard';

export interface UseMobileConversationScrollOptions {
  /** Scope identifier (e.g., PM name, quick session id, or thread+agent key). Changing it resets scroll state. */
  scopeKey: string;
  /** Tail signature representing the last item / streaming state; changes trigger auto-follow when pinned. */
  tailSig: string;
  /** True when the latest tail change was triggered by the user sending a message. */
  justSent?: boolean;
  /** Count of `--before` history pages loaded so far; used to preserve scroll anchor after prepend. */
  earlierCount?: number;
  /** Current number of rendered items/turns; pairs with `earlierCount` to run layout anchor restore. */
  itemCount?: number;
  /** Optional mobile keyboard metrics to keep stream pinned when the soft keyboard animates. */
  keyboard?: MobileKeyboardMetrics | null;
  /** When true (e.g. in-conversation search is active), auto-pinning to bottom is paused. */
  suppressAutoPin?: boolean;
  /** When true on scope entry, skip initial snap-to-bottom so a deep-link focus target can scroll instead. */
  hasInitialFocusTarget?: boolean;
  /** Distance from bottom (px) still considered pinned to bottom. Default 84px. */
  bottomThresholdPx?: number;
  /** Optional scroll delta callback (e.g. dismiss popovers while user scrolls). */
  onScrollDelta?: (deltaY: number) => void;
}

export interface MobileConversationScrollHandle {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  streamContentRef: React.RefObject<HTMLDivElement | null>;
  nearBottomRef: React.MutableRefObject<boolean>;
  showJumpToBottom: boolean;
  capturePrependAnchor: (countOverride?: number) => void;
  clearPrependAnchor: () => void;
  pinIfNearBottom: () => void;
  scrollToBottom: (opts?: { smooth?: boolean }) => void;
  scrollToItemKey: (
    targetKey: string,
    opts?: {
      onBeforeScroll?: () => void;
      onAfterScroll?: () => void;
    },
  ) => void;
  handleScroll: () => void;
  handleStreamTouchStart: (e: React.TouchEvent<HTMLDivElement>) => void;
  handleStreamTouchMove: (e: React.TouchEvent<HTMLDivElement>) => void;
  handleStreamTouchEnd: () => void;
}

/**
 * Shared mobile conversation scroll controller extracted from `MobileConversationView`.
 *
 * Handles:
 * - Independent viewport + message-content ResizeObservers + `visualViewport.resize`
 * - Pre-ResizeObserver shrink guard (`viewportHeightRef > el.clientHeight`) so keyboard open
 *   never falsely detaches `nearBottom`
 * - `--before` history prepend scroll-anchor preservation
 * - Smooth/instant tail auto-follow & scope switch reset
 * - Pull-down-to-dismiss-keyboard touch gesture (respecting active text selection)
 * - Jump-to-bottom and jump-to-item-key navigation
 */
export function useMobileConversationScroll(
  opts: UseMobileConversationScrollOptions,
): MobileConversationScrollHandle {
  const {
    scopeKey,
    tailSig,
    justSent = false,
    earlierCount = 0,
    itemCount = 0,
    keyboard = null,
    suppressAutoPin = false,
    hasInitialFocusTarget = false,
    bottomThresholdPx = 84,
    onScrollDelta,
  } = opts;

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const streamContentRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef<boolean>(true);
  const [showJumpToBottom, setShowJumpToBottom] = useState<boolean>(false);

  const lastScrollTopRef = useRef<number>(0);
  const viewportHeightRef = useRef<number>(0);
  const lastContentHeightRef = useRef<number>(0);
  const prevScopeRef = useRef<string>('');
  const prevTailSigRef = useRef<string>('');
  const prependAnchorRef = useRef<{
    count: number;
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);
  const touchStartPointRef = useRef<{ x: number; y: number } | null>(null);

  const suppressAutoPinRef = useRef<boolean>(suppressAutoPin);
  suppressAutoPinRef.current = suppressAutoPin;
  const onScrollDeltaRef = useRef(onScrollDelta);
  onScrollDeltaRef.current = onScrollDelta;
  const earlierCountRef = useRef<number>(earlierCount);
  earlierCountRef.current = earlierCount;

  const capturePrependAnchor = useCallback((countOverride?: number) => {
    const el = scrollRef.current;
    if (!el) return;
    prependAnchorRef.current = {
      count: countOverride ?? earlierCountRef.current,
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
    };
  }, []);

  const clearPrependAnchor = useCallback(() => {
    prependAnchorRef.current = null;
  }, []);

  const pinIfNearBottom = useCallback(() => {
    const el = scrollRef.current;
    if (
      !el ||
      !nearBottomRef.current ||
      prependAnchorRef.current ||
      suppressAutoPinRef.current
    ) {
      return;
    }
    el.scrollTop = el.scrollHeight;
    viewportHeightRef.current = el.clientHeight;
    lastContentHeightRef.current = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
  }, []);

  // Preserve scroll anchor when prepending earlier history (--before)
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const anchor = prependAnchorRef.current;
    if (!el || !anchor) return;
    if (earlierCount > anchor.count) {
      const delta = el.scrollHeight - anchor.scrollHeight;
      if (delta > 0) {
        el.scrollTop = anchor.scrollTop + delta;
        lastScrollTopRef.current = el.scrollTop;
      }
      prependAnchorRef.current = null;
    }
  }, [earlierCount, itemCount]);

  // Reset on scope switch; auto-follow bottom on initial load & trailing updates
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !scopeKey) return;
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      prevTailSigRef.current = tailSig;
      prependAnchorRef.current = null;
      lastContentHeightRef.current = el.scrollHeight;
      nearBottomRef.current = !hasInitialFocusTarget;
      setShowJumpToBottom(false);
      if (!hasInitialFocusTarget) {
        el.scrollTop = el.scrollHeight;
      }
      lastScrollTopRef.current = el.scrollTop;
      return;
    }
    if (prevTailSigRef.current !== tailSig) {
      lastContentHeightRef.current = el.scrollHeight;
      const wasEmpty = prevTailSigRef.current === 'empty';
      prevTailSigRef.current = tailSig;
      if (prependAnchorRef.current) return;
      if (wasEmpty && !hasInitialFocusTarget && !suppressAutoPinRef.current) {
        el.scrollTop = el.scrollHeight;
        lastScrollTopRef.current = el.scrollTop;
      } else if ((nearBottomRef.current && !suppressAutoPinRef.current) || justSent) {
        nearBottomRef.current = true;
        setShowJumpToBottom(false);
        if (typeof el.scrollTo === 'function' && !prefersReducedMotion()) {
          el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
        } else {
          el.scrollTop = el.scrollHeight;
        }
        lastScrollTopRef.current = el.scrollTop;
      }
    }
  }, [scopeKey, tailSig, justSent, hasInitialFocusTarget]);

  // Observe BOTH viewport container and inner message content container + visualViewport
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !scopeKey) return;
    viewportHeightRef.current = el.clientHeight;
    const syncBottomOnResize = () => {
      const contentHeight = el.scrollHeight;
      const resized =
        viewportHeightRef.current !== el.clientHeight ||
        lastContentHeightRef.current !== contentHeight;
      viewportHeightRef.current = el.clientHeight;
      lastContentHeightRef.current = contentHeight;
      if (
        resized &&
        nearBottomRef.current &&
        !prependAnchorRef.current &&
        !suppressAutoPinRef.current
      ) {
        el.scrollTop = contentHeight;
        lastScrollTopRef.current = el.scrollTop;
      }
    };

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncBottomOnResize);
      ro.observe(el);
      if (streamContentRef.current) {
        ro.observe(streamContentRef.current);
      }
    }

    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    const onVvResize = () => {
      if (nearBottomRef.current && !prependAnchorRef.current && !suppressAutoPinRef.current) {
        window.requestAnimationFrame(() => {
          const cur = scrollRef.current;
          if (cur && nearBottomRef.current && !prependAnchorRef.current && !suppressAutoPinRef.current) {
            cur.scrollTop = cur.scrollHeight;
            viewportHeightRef.current = cur.clientHeight;
            lastContentHeightRef.current = cur.scrollHeight;
            lastScrollTopRef.current = cur.scrollTop;
          }
        });
      }
    };
    vv?.addEventListener('resize', onVvResize);
    return () => {
      ro?.disconnect();
      vv?.removeEventListener('resize', onVvResize);
    };
  }, [scopeKey]);

  // Keep pinned to bottom when soft keyboard metrics update
  const kbOpen = keyboard?.isOpen ?? false;
  const kbInset = keyboard?.fixedBottomInset ?? 0;
  const kbTop = keyboard?.viewportTop ?? 0;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    viewportHeightRef.current = el.clientHeight;
    if (
      !nearBottomRef.current ||
      prependAnchorRef.current ||
      suppressAutoPinRef.current
    ) {
      return;
    }
    el.scrollTop = el.scrollHeight;
    lastContentHeightRef.current = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
  }, [kbOpen, kbInset, kbTop]);

  const scrollToBottom = useCallback((scrollOpts?: { smooth?: boolean }) => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = true;
    setShowJumpToBottom(false);
    if (scrollOpts?.smooth && typeof el.scrollTo === 'function' && !prefersReducedMotion()) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
    lastScrollTopRef.current = el.scrollTop;
  }, []);

  const scrollToItemKey = useCallback(
    (
      targetKey: string,
      scrollOpts?: {
        onBeforeScroll?: () => void;
        onAfterScroll?: () => void;
      },
    ) => {
      const el = scrollRef.current;
      if (!el || !targetKey) return;
      nearBottomRef.current = false;
      scrollOpts?.onBeforeScroll?.();
      window.requestAnimationFrame(() => {
        const scroller = scrollRef.current;
        if (!scroller) return;
        const escaped =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(targetKey)
            : targetKey.replace(/"/g, '\\"');
        const node =
          scroller.querySelector<HTMLElement>(`[data-item-key="${escaped}"]`) ||
          scroller.querySelector<HTMLElement>(`[data-event-key="${escaped}"]`) ||
          scroller.querySelector<HTMLElement>(
            `[data-question-task="${escaped.replace(/^ask:/, '')}"]`,
          ) ||
          scroller.querySelector<HTMLElement>(
            `[data-thread-id="${escaped.replace(/^thread:/, '')}"]`,
          );
        if (node && typeof node.scrollIntoView === 'function') {
          nearBottomRef.current = false;
          node.scrollIntoView({
            behavior: prefersReducedMotion() ? 'auto' : 'smooth',
            block: 'center',
          });
        }
        const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        setShowJumpToBottom(dist > bottomThresholdPx);
        scrollOpts?.onAfterScroll?.();
      });
    },
    [bottomThresholdPx],
  );

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // A resize can dispatch scroll before ResizeObserver. Preserve the previous pin
    // until the observer places the new bottom, including browser scroll anchoring.
    if (nearBottomRef.current && viewportHeightRef.current > el.clientHeight) return;
    const deltaY = el.scrollTop - lastScrollTopRef.current;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist <= bottomThresholdPx || el.scrollTop !== lastScrollTopRef.current) {
      nearBottomRef.current = dist <= bottomThresholdPx;
      setShowJumpToBottom(dist > bottomThresholdPx);
    }
    lastScrollTopRef.current = el.scrollTop;
    if (deltaY !== 0) {
      onScrollDeltaRef.current?.(deltaY);
    }
  }, [bottomThresholdPx]);

  const handleStreamTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    const touch = e.touches[0];
    if (!touch) return;
    touchStartPointRef.current = { x: touch.clientX, y: touch.clientY };
  }, []);

  const handleStreamTouchMove = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (hasActiveTextSelection()) {
      touchStartPointRef.current = null;
      return;
    }
    const touch = e.touches[0];
    const startPt = touchStartPointRef.current;
    if (!touch || !startPt) return;
    const dy = touch.clientY - startPt.y;
    const dx = Math.abs(touch.clientX - startPt.x);
    if (dy > 28 && dy > dx * 1.2 && typeof document !== 'undefined') {
      const active = document.activeElement as HTMLElement | null;
      if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
        active.blur();
        touchStartPointRef.current = null;
      }
    }
  }, []);

  const handleStreamTouchEnd = useCallback(() => {
    touchStartPointRef.current = null;
  }, []);

  return {
    scrollRef,
    streamContentRef,
    nearBottomRef,
    showJumpToBottom,
    capturePrependAnchor,
    clearPrependAnchor,
    pinIfNearBottom,
    scrollToBottom,
    scrollToItemKey,
    handleScroll,
    handleStreamTouchStart,
    handleStreamTouchMove,
    handleStreamTouchEnd,
  };
}
