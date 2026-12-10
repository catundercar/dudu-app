import { useLayoutEffect, useRef, useState } from 'react';

export const MOBILE_KEYBOARD_THRESHOLD_PX = 40;

export interface MobileKeyboardMetrics {
  /** A panned or resized viewport can have an open keyboard with no bottom gap. */
  isOpen: boolean;
  /**
   * Total vertical occlusion caused by the soft keyboard in CSS pixels.
   */
  keyboardHeight: number;
  /**
   * Remaining gap below the panned visual viewport in layout coordinates.
   */
  bottomOffset: number;
  /** Inset for full-height fixed surfaces sized from the layout viewport. */
  fixedBottomInset: number;
  /** Visible top in layout coordinates when WebKit pans to the focused input. */
  viewportTop: number;
}

const CLOSED_METRICS: MobileKeyboardMetrics = {
  isOpen: false,
  keyboardHeight: 0,
  bottomOffset: 0,
  fixedBottomInset: 0,
  viewportTop: 0,
};

function isEditableElementFocused(): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement;
  if (!active) return false;
  const tag = active.tagName;
  if (tag === 'TEXTAREA' || tag === 'INPUT') return true;
  return Boolean((active as HTMLElement).isContentEditable);
}

/**
 * Computes current mobile soft-keyboard metrics from `window.visualViewport`.
 * Safe to call outside React (e.g. inside click handlers such as `MobileAttachButton`).
 */
export function readMobileKeyboardMetrics(baselineHeight?: number): MobileKeyboardMetrics {
  if (typeof window === 'undefined' || !window.visualViewport) {
    return CLOSED_METRICS;
  }
  const vv = window.visualViewport;
  const innerH = Number(window.innerHeight || 0);
  const vvH = Number(vv.height || 0);
  if (innerH <= 0 || vvH <= 0) {
    return CLOSED_METRICS;
  }

  const rawScrollY = Number.isFinite(window.scrollY) ? Number(window.scrollY) : 0;
  const rawOffsetTop = Number.isFinite(vv.offsetTop) ? Number(vv.offsetTop) : 0;
  const rawPageTop = Number.isFinite(vv.pageTop) ? Number(vv.pageTop) : 0;
  const clientH = Number(document.documentElement.clientHeight || 0);
  // In real iOS WKWebView, `documentElement.clientHeight` remains the full layout viewport height
  // while `window.innerHeight` can shrink by the native pan (`scrollY === vv.offsetTop === vv.pageTop`).
  // When `clientHeight` is unavailable (e.g. jsdom), reconstruct layout height from `innerH + max(0, scrollY)`.
  const layoutHeight = clientH > 0 ? clientH : innerH + Math.max(0, rawScrollY);
  const fixedBottomInset = Math.max(0, Math.round(layoutHeight - vvH));
  const directInset = Math.max(0, Math.round(innerH - vvH));
  // Fallback for WebView modes where `window.innerHeight` itself shrinks alongside `vv.height`
  // when an input/textarea is focused (e.g. Android `adjustResize`).
  const resizedInset =
    baselineHeight && baselineHeight > innerH && isEditableElementFocused()
      ? Math.max(0, Math.round(baselineHeight - vvH))
      : 0;

  const keyboardHeight = Math.max(fixedBottomInset, directInset, resizedInset);
  const isOpen = keyboardHeight > MOBILE_KEYBOARD_THRESHOLD_PX;
  // On iOS WKWebView, native keyboard panning shifts BOTH the document root and `position: fixed`
  // surfaces upward by `max(vv.offsetTop, vv.pageTop, window.scrollY)` relative to the visible screen.
  // Clamping to `[0, fixedBottomInset]` ensures `viewportTop + bottomOffset === fixedBottomInset`,
  // keeping headers pinned at screen y=0 and bottom composers flush above the keyboard with zero double-offset.
  const rawViewportTop = Math.max(rawOffsetTop, rawPageTop, rawScrollY);
  const viewportTop = isOpen
    ? Math.min(fixedBottomInset, Math.max(0, Math.round(rawViewportTop)))
    : 0;
  const bottomOffset = isOpen ? Math.max(0, fixedBottomInset - viewportTop) : 0;

  return {
    isOpen,
    keyboardHeight: isOpen ? keyboardHeight : 0,
    bottomOffset,
    fixedBottomInset: isOpen ? fixedBottomInset : 0,
    viewportTop,
  };
}

/**
 * Tracks mobile/iOS soft-keyboard state via `window.visualViewport` (`resize` & `scroll`)
 * plus `window` resize / scroll / orientation / focus transitions.
 */
export function useMobileKeyboard(enabled = true): MobileKeyboardMetrics {
  const [metrics, setMetrics] = useState<MobileKeyboardMetrics>(CLOSED_METRICS);
  const baselineRef = useRef<{ width: number; height: number }>({
    width: typeof window !== 'undefined' ? window.innerWidth || 0 : 0,
    height: typeof window !== 'undefined' ? window.innerHeight || 0 : 0,
  });
  const wasOpenRef = useRef<boolean>(false);

  useLayoutEffect(() => {
    if (!enabled || typeof window === 'undefined' || !window.visualViewport) {
      wasOpenRef.current = false;
      setMetrics((prev) =>
        !prev.isOpen
          ? prev
          : CLOSED_METRICS,
      );
      return;
    }

    const vv = window.visualViewport;

    const sync = () => {
      const w = window.innerWidth || 0;
      const h = document.documentElement.clientHeight || window.innerHeight || 0;
      if (Math.abs(w - baselineRef.current.width) > 40) {
        // Orientation change / split-view resize: reset height baseline
        baselineRef.current = { width: w, height: h };
      } else if (h > baselineRef.current.height) {
        baselineRef.current.height = h;
      }

      const next = readMobileKeyboardMetrics(baselineRef.current.height);
      // Clear any residual WKWebView outer scroll offset once the soft keyboard dismisses.
      if (wasOpenRef.current && !next.isOpen && window.scrollY !== 0 && typeof window.scrollTo === 'function') {
        try {
          window.scrollTo(0, 0);
        } catch {
          /* ignore */
        }
      }
      wasOpenRef.current = next.isOpen;

      setMetrics((prev) =>
        prev.isOpen === next.isOpen &&
        prev.keyboardHeight === next.keyboardHeight &&
        prev.bottomOffset === next.bottomOffset &&
        prev.fixedBottomInset === next.fixedBottomInset &&
        prev.viewportTop === next.viewportTop
          ? prev
          : next,
      );
    };

    let frame = 0;
    const onViewportChange = () => {
      sync();
      // WebKit can finish updating the visible rect after the event callback.
      if (!frame) {
        frame = window.requestAnimationFrame(() => {
          frame = 0;
          sync();
        });
      }
    };
    sync();
    vv.addEventListener('resize', onViewportChange);
    vv.addEventListener('scroll', onViewportChange);
    window.addEventListener('scroll', onViewportChange);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('orientationchange', onViewportChange);
    document.addEventListener('focusin', onViewportChange);
    document.addEventListener('focusout', onViewportChange);
    return () => {
      vv.removeEventListener('resize', onViewportChange);
      vv.removeEventListener('scroll', onViewportChange);
      window.cancelAnimationFrame(frame);
      window.removeEventListener('scroll', onViewportChange);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('orientationchange', onViewportChange);
      document.removeEventListener('focusin', onViewportChange);
      document.removeEventListener('focusout', onViewportChange);
    };
  }, [enabled]);

  return metrics;
}
