export const EDGE_SWIPE_ZONE_PX = 28;
export const EDGE_POP_DISTANCE_RATIO = 0.36;
export const EDGE_POP_VELOCITY_PX_MS = 0.45;
export const EDGE_POP_MIN_FLICK_PX = 28;

export const SWIPE_QUOTE_THRESHOLD_PX = 44;
export const SWIPE_QUOTE_MAX_OFFSET_PX = 60;
export const SWIPE_QUOTE_LINEAR_KNEE_PX = 28;

export const LONG_PRESS_DELAY_MS = 460;
export const LONG_PRESS_SLOP_PX = 8;

export const GESTURE_LOCK_SLOP_PX = 8;
export const IOS_SPRING_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';
export const IOS_BOUNCE_EASE = 'cubic-bezier(0.22, 1.12, 0.36, 1)';

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function triggerHaptic(durationMs = 10): void {
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(durationMs);
    } catch {
      /* ignore unsupported haptic platforms */
    }
  }
}

/**
 * Smooth iOS-style rubber-band damping: tracks 1:1 up to `linearKnee`, then asymptotically
 * approaches `maxVisual` without ever jumping or clipping.
 */
export function rubberBand(
  distance: number,
  maxVisual: number = SWIPE_QUOTE_MAX_OFFSET_PX,
  linearKnee: number = SWIPE_QUOTE_LINEAR_KNEE_PX,
): number {
  if (distance <= 0 || maxVisual <= 0) return 0;
  const knee = Math.max(0, Math.min(linearKnee, maxVisual));
  if (distance <= knee) return distance;
  const tail = maxVisual - knee;
  if (tail <= 0) return maxVisual;
  return knee + tail * (1 - Math.exp(-(distance - knee) / (tail * 1.4)));
}

export interface VelocitySample {
  x: number;
  y: number;
  t: number;
}

/**
 * Sliding-window touch velocity tracker (px/ms) for native iOS flick detection.
 */
export class VelocityTracker {
  private samples: VelocitySample[] = [];
  private readonly windowMs: number;

  constructor(windowMs = 100) {
    this.windowMs = windowMs;
  }

  reset(x?: number, y?: number, t: number = Date.now()): void {
    this.samples = x !== undefined && y !== undefined ? [{ x, y, t }] : [];
  }

  add(x: number, y: number, t: number = Date.now()): void {
    this.samples.push({ x, y, t });
    const cutoff = t - this.windowMs;
    while (this.samples.length > 2 && this.samples[0].t < cutoff) {
      this.samples.shift();
    }
    if (this.samples.length > 8) {
      this.samples.splice(0, this.samples.length - 8);
    }
  }

  velocity(): { vx: number; vy: number } {
    if (this.samples.length < 2) return { vx: 0, vy: 0 };
    const last = this.samples[this.samples.length - 1];
    // Pick the earliest sample within the velocity window that has a non-zero time delta
    let first = this.samples[0];
    for (let i = 0; i < this.samples.length - 1; i++) {
      if (last.t - this.samples[i].t >= 4) {
        first = this.samples[i];
        break;
      }
    }
    const dt = last.t - first.t;
    if (dt < 4) return { vx: 0, vy: 0 };
    return {
      vx: (last.x - first.x) / dt,
      vy: (last.y - first.y) / dt,
    };
  }
}

export function shouldCommitEdgePop(dx: number, viewportWidth: number, vx: number): boolean {
  if (dx <= 0) return false;
  const width = Math.max(240, viewportWidth || 390);
  if (dx >= width * EDGE_POP_DISTANCE_RATIO) return true;
  return vx >= EDGE_POP_VELOCITY_PX_MS && dx >= EDGE_POP_MIN_FLICK_PX;
}

export type SheetReleaseOutcome = 'dismiss' | 'half' | 'full' | 'snap';

export function resolveSheetRelease(opts: {
  dy: number;
  vy: number;
  sheetHeight: number;
  detent: 'half' | 'full';
  multiDetent: boolean;
}): SheetReleaseOutcome {
  const { dy, vy, sheetHeight, detent, multiDetent } = opts;

  if (dy < 0) {
    if (multiDetent && detent === 'half' && (dy <= -40 || (vy <= -0.45 && dy <= -16))) {
      return 'full';
    }
    return 'snap';
  }

  if (dy <= 0) return 'snap';
  const h = Math.max(240, sheetHeight || 480);

  if (multiDetent && detent === 'full') {
    if (dy >= Math.max(150, h * 0.34) || (vy >= 0.72 && dy >= 32)) {
      return 'dismiss';
    }
    if (dy >= 64 || (vy >= 0.4 && dy >= 24)) {
      return 'half';
    }
    return 'snap';
  }

  if (dy >= Math.max(84, h * 0.24) || (vy >= 0.48 && dy >= 24)) {
    return 'dismiss';
  }
  return 'snap';
}

function asElement(target: EventTarget | null): HTMLElement | null {
  if (!target) return null;
  if (target instanceof HTMLElement) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

export function isInteractiveTouchTarget(target: EventTarget | null): boolean {
  const el = asElement(target);
  if (!el) return false;
  return Boolean(
    el.closest('button, a, input, textarea, select, label, [role="button"], [data-no-gesture="true"]'),
  );
}

export function isTextInputTarget(target: EventTarget | null): boolean {
  const el = asElement(target);
  if (!el) return false;
  return Boolean(el.closest('input, textarea, select, [contenteditable="true"]'));
}

/**
 * Returns true when the document currently holds a non-collapsed, non-whitespace
 * native text selection. Used by all mobile touch gesture handlers (message swipe,
 * left-edge back, sheet pull-to-dismiss, long-press) so dragging iOS blue selection
 * handles is NEVER hijacked.
 */
export function hasActiveTextSelection(): boolean {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') {
    return false;
  }
  try {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return false;
    return sel.toString().trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Gracefully clears the native iOS / browser text selection after a quote or copy
 * action completes, hiding the system edit callout without throwing in test envs.
 */
export function clearNativeTextSelection(): void {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') {
    return;
  }
  try {
    window.getSelection()?.removeAllRanges?.();
  } catch {
    /* ignore */
  }
}

/**
 * Returns true when a touch lands inside selectable message prose (`.selectable-text`,
 * paragraphs, lists, code blocks, blockquotes, tables, headings) as opposed to
 * non-selectable UI chrome or buttons. Selectable prose belongs strictly to native
 * iOS long-press word selection and must never be hijacked by custom JS long-press timers.
 */
export function isSelectableProseTarget(target: EventTarget | null): boolean {
  const el = asElement(target);
  if (!el) return false;
  if (el.closest('.no-drag, .m-no-select, [data-no-select="true"]')) return false;
  const btn = el.closest('button, [role="button"]');
  if (btn && !btn.classList.contains('md-bare-thread')) return false;
  return Boolean(el.closest('.selectable-text'));
}

/**
 * Resolves the owning `[data-event-key]` message container for a live DOM Selection
 * within `container`, handling iOS WebKit's end-of-block quirk where triple-tap or
 * dragging a handle to the end of a paragraph places `focusNode` at offset 0 of the
 * following sibling element.
 */
export function resolveSelectionMessageHolder(
  sel: Selection,
  container: HTMLElement,
): HTMLElement | null {
  const anchorEl = asElement(sel.anchorNode);
  const focusEl = asElement(sel.focusNode);
  if (!anchorEl && !focusEl) return null;

  // Never trigger quote bar for selections inside editable inputs/textareas
  if (
    (anchorEl && isTextInputTarget(anchorEl)) ||
    (focusEl && isTextInputTarget(focusEl))
  ) {
    return null;
  }

  const anchorInContainer = Boolean(anchorEl && container.contains(anchorEl));
  const focusInContainer = Boolean(focusEl && container.contains(focusEl));
  if (!anchorInContainer && !focusInContainer) return null;

  const anchorHolder = anchorInContainer
    ? anchorEl?.closest<HTMLElement>('[data-event-key]') ?? null
    : null;
  const focusHolder = focusInContainer
    ? focusEl?.closest<HTMLElement>('[data-event-key]') ?? null
    : null;

  if (anchorHolder && (!focusHolder || focusHolder === anchorHolder)) {
    return anchorHolder;
  }
  if (!anchorHolder && focusHolder) {
    return focusHolder;
  }
  if (anchorHolder && focusHolder && anchorHolder !== focusHolder) {
    // WebKit triple-tap / end-of-paragraph drag often lands focus at offset 0 of the next block
    if (sel.focusOffset === 0) return anchorHolder;
    if (sel.anchorOffset === 0) return focusHolder;
    return null;
  }
  return null;
}

function isHorizontallyScrollableElement(el: HTMLElement): boolean {
  if (el.scrollWidth > el.clientWidth + 1) {
    const inlineOverflowX = el.style?.overflowX;
    if (inlineOverflowX === 'auto' || inlineOverflowX === 'scroll') return true;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const ox = window.getComputedStyle(el).overflowX;
      if (ox === 'auto' || ox === 'scroll' || ox === 'overlay') return true;
    }
    if (el.tagName === 'PRE' || el.tagName === 'TABLE') return true;
  }
  return false;
}

/**
 * Checks whether a touch target sits inside a horizontally scrollable element that should own
 * horizontal drags instead of our gesture handler.
 * - `'edge-back'`: only blocks when the container is scrolled right (`scrollLeft > 1`), so swiping
 *   from the extreme left edge still pops cleanly when code blocks are at rest (`scrollLeft === 0`).
 * - `'message-swipe'`: blocks on ANY `<pre>`, `<table>`, `[data-horizontal-scroll]`, or horizontally
 *   overflowing container so code blocks and horizontal strips are never hijacked.
 */
export function hasScrollableHorizontalAncestor(
  target: EventTarget | null,
  boundary: HTMLElement | null,
  mode: 'edge-back' | 'message-swipe',
): boolean {
  let cur = asElement(target);
  while (cur && cur !== boundary) {
    if (mode === 'message-swipe') {
      if (
        cur.tagName === 'PRE' ||
        cur.tagName === 'TABLE' ||
        cur.dataset?.horizontalScroll === 'true' ||
        isHorizontallyScrollableElement(cur)
      ) {
        return true;
      }
    } else if (cur.scrollWidth > cur.clientWidth + 1 && cur.scrollLeft > 1) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

export function findVerticalScrollContainer(
  target: EventTarget | null,
  boundary: HTMLElement | null,
): HTMLElement | null {
  let cur = asElement(target);
  while (cur && cur !== boundary) {
    const inlineOy = cur.style?.overflowY;
    if (inlineOy === 'auto' || inlineOy === 'scroll') {
      return cur;
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const oy = window.getComputedStyle(cur).overflowY;
      if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
        return cur;
      }
    }
    cur = cur.parentElement;
  }
  return null;
}

/**
 * Attaches native touch listeners (`touchstart`/`touchend`/`touchcancel` passive, `touchmove`
 * non-passive so `preventDefault()` can lock out browser overscroll only after vertical drag locks)
 * for smooth GPU-composited bottom-sheet pull-to-dismiss and multi-detent dragging.
 */
export interface SheetDragBindOptions {
  surfaceEl: HTMLElement;
  backdropEl: HTMLElement | null;
  multiDetent?: boolean;
  getDetent?: () => 'half' | 'full';
  isBlocked?: () => boolean;
  onDragStart?: () => void;
  onExpandFull?: () => void;
  onCollapseHalf?: () => void;
  onDismiss: (fromY: number) => void;
}

export function attachMobileSheetDrag(opts: SheetDragBindOptions): () => void {
  const { surfaceEl, backdropEl, multiDetent = false, getDetent, isBlocked, onDragStart } = opts;
  const header = surfaceEl.querySelector<HTMLElement>('[data-sheet-drag-zone="header"]');
  if (!header) return () => {};
  const tracker = new VelocityTracker(100);

  let startX = 0;
  let startY = 0;
  let phase: 'idle' | 'pending' | 'dragging' | 'ignored' = 'idle';
  let currentY = 0;
  let rawDy = 0;
  let sheetHeight = 480;
  let snapTimer: number | null = null;

  const clearSnapTimer = () => {
    if (snapTimer !== null) {
      window.clearTimeout(snapTimer);
      snapTimer = null;
    }
  };

  const applyDragVisual = (y: number) => {
    currentY = y;
    surfaceEl.style.transition = 'none';
    surfaceEl.style.transform = `translate3d(0, ${Math.round(y * 10) / 10}px, 0)`;
    if (backdropEl) {
      backdropEl.style.transition = 'none';
      const progress = Math.max(0, Math.min(1, y / Math.max(240, sheetHeight)));
      backdropEl.style.opacity = String(Math.max(0.08, 1 - progress * 0.85));
    }
  };

  const resetVisualSmooth = (animate = true) => {
    clearSnapTimer();
    const useAnim = animate && !prefersReducedMotion();
    if (useAnim) {
      surfaceEl.style.transition = `transform 240ms ${IOS_SPRING_EASE}`;
      surfaceEl.style.transform = 'translate3d(0, 0, 0)';
      if (backdropEl) {
        backdropEl.style.transition = `opacity 220ms ${IOS_SPRING_EASE}`;
        backdropEl.style.opacity = '1';
      }
      snapTimer = window.setTimeout(() => {
        snapTimer = null;
        surfaceEl.style.transition = '';
        surfaceEl.style.transform = '';
        surfaceEl.style.willChange = '';
        if (backdropEl) {
          backdropEl.style.transition = '';
          backdropEl.style.opacity = '';
        }
      }, 260);
    } else {
      surfaceEl.style.transition = '';
      surfaceEl.style.transform = '';
      surfaceEl.style.willChange = '';
      if (backdropEl) {
        backdropEl.style.transition = '';
        backdropEl.style.opacity = '';
      }
    }
  };

  const onTouchStart = (e: TouchEvent) => {
    if (e.touches.length !== 1 || isBlocked?.()) {
      phase = 'ignored';
      return;
    }
    const touch = e.touches[0];
    if (!touch) return;
    clearSnapTimer();

    startX = touch.clientX;
    startY = touch.clientY;
    currentY = 0;
    rawDy = 0;
    sheetHeight = surfaceEl.getBoundingClientRect().height || 480;
    tracker.reset(startX, startY, e.timeStamp || Date.now());
    phase = 'pending';
  };

  const onTouchMove = (e: TouchEvent) => {
    if (phase === 'idle' || phase === 'ignored' || e.touches.length !== 1) return;
    const touch = e.touches[0];
    if (!touch) return;

    const dx = touch.clientX - startX;
    const dy = touch.clientY - startY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);

    if (phase === 'pending') {
      if (absX < GESTURE_LOCK_SLOP_PX && absY < GESTURE_LOCK_SLOP_PX) return;

      // Horizontal gesture (e.g., edge-swipe back or horizontal chips) wins cleanly
      if (absX > absY * 1.1) {
        phase = 'ignored';
        return;
      }

      phase = 'dragging';
      surfaceEl.dataset.sheetDragging = 'true';
      surfaceEl.style.willChange = 'transform';
      onDragStart?.();
      // Anchor startY to the lock moment so there is zero visual jump
      startY = touch.clientY;
      tracker.reset(touch.clientX, touch.clientY, e.timeStamp || Date.now());
    }

    if (phase === 'dragging') {
      if (e.cancelable) {
        e.preventDefault();
      }
      const dragDy = touch.clientY - startY;
      rawDy = dragDy;
      tracker.add(touch.clientX, touch.clientY, e.timeStamp || Date.now());

      const detent = getDetent?.() ?? 'half';
      let visualY = dragDy;
      if (dragDy < 0) {
        // Pulling upward: light feedback in half-detent, firm rubber-band in full/single detent
        visualY =
          multiDetent && detent === 'half'
            ? -rubberBand(-dragDy, 72, 24)
            : -rubberBand(-dragDy, 22, 6);
      }
      applyDragVisual(visualY);
    }
  };

  const finishDrag = (cancelled: boolean) => {
    const wasDragging = phase === 'dragging';
    phase = 'idle';
    delete surfaceEl.dataset.sheetDragging;
    if (!wasDragging) return;

    if (cancelled) {
      resetVisualSmooth(true);
      return;
    }

    const { vy } = tracker.velocity();
    const detent = getDetent?.() ?? 'half';
    const outcome = resolveSheetRelease({
      dy: rawDy,
      vy,
      sheetHeight,
      detent,
      multiDetent,
    });

    if (outcome === 'dismiss') {
      clearSnapTimer();
      const fromY = Math.max(0, Math.round(currentY));
      surfaceEl.style.transition = '';
      surfaceEl.style.transform = '';
      surfaceEl.style.willChange = '';
      if (backdropEl) {
        backdropEl.style.transition = '';
        backdropEl.style.opacity = '';
      }
      opts.onDismiss(fromY);
      return;
    }

    if (outcome === 'full') {
      resetVisualSmooth(true);
      opts.onExpandFull?.();
      return;
    }

    if (outcome === 'half') {
      resetVisualSmooth(true);
      opts.onCollapseHalf?.();
      return;
    }

    resetVisualSmooth(true);
  };

  const onTouchEnd = () => finishDrag(false);
  const onTouchCancel = () => finishDrag(true);

  header.addEventListener('touchstart', onTouchStart, { passive: true });
  header.addEventListener('touchmove', onTouchMove, { passive: false });
  header.addEventListener('touchend', onTouchEnd, { passive: true });
  header.addEventListener('touchcancel', onTouchCancel, { passive: true });

  return () => {
    clearSnapTimer();
    delete surfaceEl.dataset.sheetDragging;
    header.removeEventListener('touchstart', onTouchStart);
    header.removeEventListener('touchmove', onTouchMove);
    header.removeEventListener('touchend', onTouchEnd);
    header.removeEventListener('touchcancel', onTouchCancel);
  };
}
