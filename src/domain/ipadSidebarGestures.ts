/**
 * Pure physics, hit-zone geometry, direction lock, horizontal-scroll yielding,
 * and 120Hz rAF frame coalescing for iPad interactive 1:1 sidebar & workbench gestures.
 *
 * Scoped strictly to iPad / touch-adaptive `WorkspaceShell` (`tablet-compact` & `tablet-wide`);
 * never alters iPhone (`MobileShell`) or Desktop mouse ergonomics.
 */

export const IPAD_GESTURE_LOCK_SLOP_PX = 9;
export const IPAD_HORIZONTAL_LOCK_RATIO = 1.4;
export const IPAD_EDGE_HOT_ZONE_PX = 40;
export const IPAD_EDGE_BOTTOM_GUARD_PX = 20;

export const IPAD_SWIPE_COMMIT_RATIO = 0.38;
export const IPAD_SWIPE_FLICK_VELOCITY_PX_MS = 0.35;
export const IPAD_SWIPE_FLICK_MIN_RATIO = 0.14;
export const IPAD_SWIPE_FLICK_MIN_PX = 28;
export const IPAD_SWIPE_REVERSE_CANCEL_VELOCITY_PX_MS = 0.25;

export const IPAD_SPRING_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
export const IPAD_SETTLE_MIN_MS = 150;
export const IPAD_SETTLE_MAX_MS = 260;

export const IPAD_SPLIT_GRIP_TOUCH_HIT_PX = 28;

export type IpadGestureDirectionLock = 'pending' | 'horizontal' | 'vertical';

export type IpadSidebarGestureKind =
  | 'left-drawer-open'
  | 'left-drawer-close'
  | 'left-inline-open'
  | 'left-inline-close'
  | 'right-open'
  | 'right-close';

export interface IpadSafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface IpadSwipeCommitInput {
  /** Normalized drag progress in `[0, 1]` toward the commit target. */
  progress: number;
  /** Absolute travel distance in pixels along the commit direction. */
  travelPx: number;
  /** Full panel width in pixels. */
  panelWidth: number;
  /** Signed velocity (px/ms) positive along the commit direction, negative if flicking back. */
  directionalVelocityPxMs: number;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return max;
  return Math.max(min, Math.min(value, max));
}

function asElement(target: EventTarget | null): HTMLElement | null {
  if (!target) return null;
  if (target instanceof HTMLElement) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

/**
 * Strict angle direction lock during the first 8–10px of touch travel.
 * Only locks to `'horizontal'` when `|dx| > |dy| * 1.4`, ensuring vertical scrolling
 * in conversations, docs, and sidebars is never hijacked mid-scroll.
 */
export function resolveGestureDirectionLock(
  dx: number,
  dy: number,
  slopPx: number = IPAD_GESTURE_LOCK_SLOP_PX,
  horizontalRatio: number = IPAD_HORIZONTAL_LOCK_RATIO,
): IpadGestureDirectionLock {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX < slopPx && absY < slopPx) return 'pending';
  if (absX > absY * horizontalRatio) return 'horizontal';
  return 'vertical';
}

export function isPointInLeftEdgeHotZone(
  relX: number,
  relY: number,
  viewportHeight: number,
  insets: IpadSafeAreaInsets,
  zonePx: number = IPAD_EDGE_HOT_ZONE_PX,
): boolean {
  if (!Number.isFinite(relX) || !Number.isFinite(relY)) return false;
  if (relX < 0 || relY < 0) return false;
  const bottomLimit = Math.max(0, viewportHeight - Math.max(IPAD_EDGE_BOTTOM_GUARD_PX, insets.bottom));
  if (viewportHeight > 0 && relY > bottomLimit) return false;
  return relX <= Math.max(0, insets.left) + zonePx;
}

export function isPointInRightEdgeHotZone(
  relX: number,
  relY: number,
  viewportWidth: number,
  viewportHeight: number,
  insets: IpadSafeAreaInsets,
  zonePx: number = IPAD_EDGE_HOT_ZONE_PX,
): boolean {
  if (!Number.isFinite(relX) || !Number.isFinite(relY) || viewportWidth <= 0) return false;
  if (relX > viewportWidth || relY < 0) return false;
  const bottomLimit = Math.max(0, viewportHeight - Math.max(IPAD_EDGE_BOTTOM_GUARD_PX, insets.bottom));
  if (viewportHeight > 0 && relY > bottomLimit) return false;
  return relX >= viewportWidth - Math.max(0, insets.right) - zonePx;
}

/**
 * Decides whether releasing an interactive sidebar/workbench swipe commits the state change
 * or springs back:
 * - Explicit reverse flick (`directionalVelocityPxMs <= -0.25 px/ms`) always cancels.
 * - Distance threshold (`progress >= 0.38`) commits even on a slow drag.
 * - Brisk flick (`directionalVelocityPxMs >= 0.35 px/ms`) commits even at ~20% travel
 *   (guarded by `>= 14%` or `>= 28px` so micro-jitters never misfire).
 */
export function shouldCommitSidebarSwipe(input: IpadSwipeCommitInput): boolean {
  const { progress, travelPx, directionalVelocityPxMs } = input;
  if (!Number.isFinite(progress) || !Number.isFinite(travelPx)) return false;
  if (travelPx <= 0 || progress <= 0) return false;

  if (directionalVelocityPxMs <= -IPAD_SWIPE_REVERSE_CANCEL_VELOCITY_PX_MS) {
    return false;
  }

  if (progress >= IPAD_SWIPE_COMMIT_RATIO) {
    return true;
  }

  if (
    directionalVelocityPxMs >= IPAD_SWIPE_FLICK_VELOCITY_PX_MS &&
    (progress >= IPAD_SWIPE_FLICK_MIN_RATIO || travelPx >= IPAD_SWIPE_FLICK_MIN_PX)
  ) {
    return true;
  }

  return false;
}

/**
 * Computes a dynamic 150–260ms spring settle duration proportional to remaining distance
 * and lightly accelerated by release velocity so finishes feel neither abrupt nor sluggish.
 */
export function computeSwipeSettleDurationMs(opts: {
  progress: number;
  commit: boolean;
  velocityPxMs?: number;
}): number {
  const clampedProgress = clamp(Number.isFinite(opts.progress) ? opts.progress : 0, 0, 1);
  const remaining = opts.commit ? 1 - clampedProgress : clampedProgress;
  const base =
    IPAD_SETTLE_MIN_MS + remaining * (IPAD_SETTLE_MAX_MS - IPAD_SETTLE_MIN_MS);
  const speed = Math.abs(opts.velocityPxMs ?? 0);
  const velocityFactor = clamp(
    1 - Math.max(0, speed - IPAD_SWIPE_FLICK_VELOCITY_PX_MS) * 0.22,
    0.72,
    1,
  );
  return Math.round(clamp(base * velocityFactor, IPAD_SETTLE_MIN_MS, IPAD_SETTLE_MAX_MS));
}

/**
 * Asymptotic iPadOS rubber-band damping when dragging past an open/rest boundary.
 */
export function rubberBandOvershoot(
  distance: number,
  maxVisual: number = 18,
  linearKnee: number = 6,
): number {
  if (distance <= 0 || maxVisual <= 0) return 0;
  const knee = Math.max(0, Math.min(linearKnee, maxVisual));
  if (distance <= knee) return distance;
  const tail = maxVisual - knee;
  if (tail <= 0) return maxVisual;
  return knee + tail * (1 - Math.exp(-(distance - knee) / (tail * 1.4)));
}

export interface SwipeVelocitySample {
  x: number;
  y: number;
  t: number;
}

/**
 * Sliding-window touch velocity tracker (px/ms) resilient to 120Hz/240Hz sample bursts.
 */
export class SwipeVelocityTracker {
  private samples: SwipeVelocitySample[] = [];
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
    if (this.samples.length > 10) {
      this.samples.splice(0, this.samples.length - 10);
    }
  }

  velocity(): { vx: number; vy: number } {
    if (this.samples.length < 2) return { vx: 0, vy: 0 };
    const last = this.samples[this.samples.length - 1];
    let first = this.samples[0];
    for (let i = 0; i < this.samples.length - 1; i += 1) {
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

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function hasActiveWindowTextSelection(): boolean {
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

export function hasActiveModalOrMenuOverlay(): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  try {
    return Boolean(document.body.querySelector('[role="dialog"], [aria-modal="true"], [role="menu"]'));
  } catch {
    return false;
  }
}

export function isBlockedGestureStartTarget(target: EventTarget | null): boolean {
  const el = asElement(target);
  if (!el) return false;
  return Boolean(
    el.closest(
      '.panel-grip, [data-no-gesture="true"], [data-testid="workbench-annotator"], input, textarea, select, [contenteditable="true"], [role="slider"], [role="dialog"], [aria-modal="true"], [role="menu"]',
    ),
  );
}

function isHorizontallyScrollableContainer(el: HTMLElement): boolean {
  if (el.scrollWidth <= el.clientWidth + 1) return false;

  const inlineOx = el.style?.overflowX;
  if (inlineOx === 'auto' || inlineOx === 'scroll' || inlineOx === 'overlay') return true;
  if (inlineOx === 'hidden' || inlineOx === 'clip') return false;

  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const ox = window.getComputedStyle(el).overflowX;
    if (ox === 'auto' || ox === 'scroll' || ox === 'overlay') return true;
    if (ox === 'hidden' || ox === 'clip') return false;
  }

  if (
    el.tagName === 'PRE' ||
    el.tagName === 'TABLE' ||
    el.dataset?.horizontalScroll === 'true' ||
    el.dataset?.testid === 'mermaid-block' ||
    el.parentElement?.dataset?.testid === 'mermaid-block' ||
    /\b(?:mermaidCanvas|tableWrap|td-code|td-switch)\b/i.test(String(el.className || ''))
  ) {
    return true;
  }

  return false;
}

/**
 * Smart directional yield for horizontally scrollable containers (code blocks `<pre>`,
 * wide `<table>` wrappers, Mermaid diagrams, horizontal tab strips, diff views).
 *
 * Returns `true` when an ancestor still has remaining scroll room in the swipe direction:
 * - Finger swiping left (`dx < 0`, scrolling content right): `scrollLeft + clientWidth < scrollWidth - 1`
 * - Finger swiping right (`dx > 0`, scrolling content left): `scrollLeft > 1`
 */
export function canHorizontalScrollInDirection(
  target: EventTarget | null,
  boundary: HTMLElement | null,
  dx: number,
): boolean {
  if (!Number.isFinite(dx) || dx === 0) return false;
  let cur = asElement(target);
  while (cur && cur !== boundary && cur !== document.documentElement) {
    if (isHorizontallyScrollableContainer(cur)) {
      const canScrollRight = cur.scrollLeft + cur.clientWidth < cur.scrollWidth - 1;
      const canScrollLeft = cur.scrollLeft > 1;
      if (dx < 0 && canScrollRight) return true;
      if (dx > 0 && canScrollLeft) return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

export function readElementSafeAreaInsets(el: HTMLElement | null): IpadSafeAreaInsets {
  if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  const style = window.getComputedStyle(el);
  const parsePx = (raw: string | undefined): number => {
    const n = Number.parseFloat(raw || '0');
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  return {
    top: parsePx(style.paddingTop),
    right: parsePx(style.paddingRight),
    bottom: parsePx(style.paddingBottom),
    left: parsePx(style.paddingLeft),
  };
}

export interface RafCoalescer<T> {
  schedule: (value: T) => void;
  flush: () => void;
  cancel: () => void;
}

/**
 * Coalesces high-frequency 120Hz/240Hz touch/pointer updates to at most one DOM/state update
 * per animation frame, with synchronous `flush()` on release so the final coordinate is never dropped.
 */
export function createRafCoalescer<T>(apply: (value: T) => void): RafCoalescer<T> {
  let rafId: number | null = null;
  let hasPending = false;
  let latestValue: T | undefined;

  const flush = () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (!hasPending) return;
    hasPending = false;
    const val = latestValue as T;
    latestValue = undefined;
    apply(val);
  };

  const schedule = (value: T) => {
    latestValue = value;
    hasPending = true;
    if (typeof requestAnimationFrame !== 'function') {
      flush();
      return;
    }
    if (rafId === null) {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!hasPending) return;
        hasPending = false;
        const val = latestValue as T;
        latestValue = undefined;
        apply(val);
      });
    }
  };

  const cancel = () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    hasPending = false;
    latestValue = undefined;
  };

  return { schedule, flush, cancel };
}
