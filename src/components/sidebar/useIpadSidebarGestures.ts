import { useEffect, useRef } from 'react';
import {
  type AdaptiveLayoutMode,
  canHorizontalScrollInDirection,
  computeSwipeSettleDurationMs,
  createRafCoalescer,
  hasActiveModalOrMenuOverlay,
  hasActiveWindowTextSelection,
  IPAD_GESTURE_LOCK_SLOP_PX,
  IPAD_SPRING_EASE,
  type IpadSidebarGestureKind,
  isBlockedGestureStartTarget,
  isPointInLeftEdgeHotZone,
  isPointInRightEdgeHotZone,
  prefersReducedMotion,
  readElementSafeAreaInsets,
  resolveGestureDirectionLock,
  rubberBandOvershoot,
  shouldCommitSidebarSwipe,
  SwipeVelocityTracker,
} from '../../domain';

export interface IpadSidebarGestureStateSnapshot {
  mode: AdaptiveLayoutMode;
  sidebarCollapsed: boolean;
  sidebarDrawerOpen: boolean;
  sidebarWidth: number;
  drawerSidebarWidth: number;
  rightWorkbenchOpen: boolean;
  canOpenRightWorkbench: boolean;
  targetRightPanelWidth: number;
  autoCollapseSidebarOnRightOpen: boolean;
  openLeftDrawer: () => void;
  closeLeftDrawer: () => void;
  openLeftInline: () => void;
  closeLeftInline: () => void;
  openRightWorkbench: () => void;
  closeRightWorkbench: () => void;
}

export interface UseIpadSidebarGesturesOptions {
  enabled: boolean;
  shellRef: React.RefObject<HTMLDivElement | null>;
  drawerLayerRef: React.RefObject<HTMLDivElement | null>;
  drawerScrimRef: React.RefObject<HTMLDivElement | null>;
  drawerPanelRef: React.RefObject<HTMLDivElement | null>;
  rightRevealLayerRef: React.RefObject<HTMLDivElement | null>;
  rightRevealScrimRef: React.RefObject<HTMLDivElement | null>;
  rightRevealPanelRef: React.RefObject<HTMLDivElement | null>;
  state: IpadSidebarGestureStateSnapshot;
}

/**
 * After a gesture commits a layout change, the snapshot in `stateRef` is stale until React
 * re-renders. A touch that starts in that window must not pick a gesture from it (e.g. a
 * second right-edge swipe would draw the reveal proxy over the workbench that just opened).
 * Bounded in time so a commit that turns out to be a no-op (no re-render) never blocks touches.
 */
const STALE_SNAPSHOT_GUARD_MS = 500;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function findTrackedTouch(list: TouchList, id: number): Touch | null {
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (item && item.identifier === id) return item;
  }
  return list[0] ?? null;
}

function queryInlineSidebar(shell: HTMLElement): HTMLElement | null {
  return shell.querySelector<HTMLElement>('[data-testid="sidebar-inline-aside"]');
}

function queryRightWorkbench(shell: HTMLElement): HTMLElement | null {
  return shell.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]');
}

/**
 * Temporarily suppresses CSS width/layout transitions for 2 frames while swapping a
 * GPU-translated gesture surface into its settled inline layout state (zero double-slide).
 */
function suppressTransitionBriefly(el: HTMLElement | null): void {
  if (!el) return;
  el.classList.add('split-panel-dragging');
  const release = () => {
    el.classList.remove('split-panel-dragging');
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      requestAnimationFrame(release);
    });
  } else {
    window.setTimeout(release, 32);
  }
}

export function useIpadSidebarGestures(opts: UseIpadSidebarGesturesOptions): {
  shouldIgnoreScrimClick: () => boolean;
} {
  const {
    enabled,
    shellRef,
    drawerLayerRef,
    drawerScrimRef,
    drawerPanelRef,
    rightRevealLayerRef,
    rightRevealScrimRef,
    rightRevealPanelRef,
    state,
  } = opts;

  const stateRef = useRef<IpadSidebarGestureStateSnapshot>(state);
  stateRef.current = state;
  // Bumped on every render, i.e. whenever `stateRef` is refreshed.
  const renderSeqRef = useRef(0);
  renderSeqRef.current += 1;

  const suppressScrimClickUntilRef = useRef<number>(0);

  useEffect(() => {
    if (!enabled) return;
    const shell = shellRef.current;
    if (!shell) return;

    const tracker = new SwipeVelocityTracker(100);

    let phase: 'idle' | 'pending' | 'dragging' | 'ignored' = 'idle';
    let candidate: IpadSidebarGestureKind | null = null;
    let activeTouchId: number | null = null;
    let startX = 0;
    let startY = 0;
    let anchorX = 0;
    let lastDragDx = 0;
    let panelWidth = 240;
    let startTarget: EventTarget | null = null;
    let activeInlineSidebarEl: HTMLElement | null = null;
    let activeWorkbenchEl: HTMLElement | null = null;
    let settleTimer: number | null = null;
    let settlePendingCommit: (() => void) | null = null;
    let settleKind: IpadSidebarGestureKind | null = null;
    let settleCommitted = false;
    let deferredDrawerTapFlush = false;
    let deferredDrawerTapCleanup: (() => void) | null = null;
    let deferredDrawerResetHandle: number | null = null;

    // Gesture surfaces temporarily override the React-owned inline `width`; keep the original
    // so a reset restores it instead of wiping it (React only re-applies props that change).
    let savedDrawerPanelWidth: string | null = null;
    let savedRightRevealPanelWidth: string | null = null;
    // Touch events keep firing at the original target even after it is detached from the DOM,
    // where they no longer bubble to `shell`; listen on the target itself for the gesture end.
    let detachedEndTarget: EventTarget | null = null;

    // Render sequence and time of the last committed layout change (see STALE_SNAPSHOT_GUARD_MS).
    let committedAtRenderSeq: number | null = null;
    let committedAtMs = 0;

    const markCommitted = () => {
      committedAtRenderSeq = renderSeqRef.current;
      committedAtMs = Date.now();
    };

    const isSnapshotStale = (): boolean =>
      committedAtRenderSeq !== null &&
      committedAtRenderSeq === renderSeqRef.current &&
      Date.now() - committedAtMs < STALE_SNAPSHOT_GUARD_MS;

    let savedBodyUserSelect: string | null = null;
    let savedBodyWebkitUserSelect: string | null = null;

    const clearDeferredDrawerTapCleanup = () => {
      deferredDrawerTapCleanup?.();
      deferredDrawerTapCleanup = null;
    };

    const cancelDeferredDrawerReset = () => {
      if (deferredDrawerResetHandle !== null) {
        if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(deferredDrawerResetHandle);
        } else {
          window.clearTimeout(deferredDrawerResetHandle);
        }
        deferredDrawerResetHandle = null;
      }
    };

    const clearSettleTimer = (flushPending = false) => {
      clearDeferredDrawerTapCleanup();
      cancelDeferredDrawerReset();
      deferredDrawerTapFlush = false;
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
      const pending = settlePendingCommit;
      settlePendingCommit = null;
      settleKind = null;
      settleCommitted = false;
      if (flushPending && pending) {
        pending();
      }
    };

    const scheduleDeferredDrawerTapFlush = () => {
      if (!settlePendingCommit) return;
      clearDeferredDrawerTapCleanup();
      let done = false;
      const runFlush = () => {
        if (done) return;
        done = true;
        clearDeferredDrawerTapCleanup();
        clearSettleTimer(true);
      };
      const onBubbleClick = () => {
        // Bubble listener on window runs after React's root click delegation completes.
        runFlush();
      };
      const fallbackTimer = window.setTimeout(runFlush, 120);
      window.addEventListener('click', onBubbleClick, { once: true });
      deferredDrawerTapCleanup = () => {
        window.clearTimeout(fallbackTimer);
        window.removeEventListener('click', onBubbleClick);
      };
    };

    const lockSelection = (gestureKind: IpadSidebarGestureKind) => {
      shell.dataset.sidebarGestureActive = gestureKind;
      if (typeof document !== 'undefined' && document.body && savedBodyUserSelect === null) {
        const bodyStyle = document.body.style as CSSStyleDeclaration & {
          webkitUserSelect?: string;
        };
        savedBodyUserSelect = bodyStyle.userSelect;
        savedBodyWebkitUserSelect = bodyStyle.webkitUserSelect ?? '';
        bodyStyle.userSelect = 'none';
        bodyStyle.webkitUserSelect = 'none';
      }
    };

    const unlockSelection = () => {
      delete shell.dataset.sidebarGestureActive;
      if (typeof document !== 'undefined' && document.body && savedBodyUserSelect !== null) {
        const bodyStyle = document.body.style as CSSStyleDeclaration & {
          webkitUserSelect?: string;
        };
        bodyStyle.userSelect = savedBodyUserSelect;
        bodyStyle.webkitUserSelect = savedBodyWebkitUserSelect ?? '';
        savedBodyUserSelect = null;
        savedBodyWebkitUserSelect = null;
      }
    };

    /**
     * Hands a gesture proxy surface (scrim + panel) back to its CSS resting state *instantly*.
     * Clearing the inline transform/opacity while the CSS transition is active would animate the
     * proxy out over the real sidebar/workbench that just took its place (a visible flash), so
     * the transition is disabled, the new state is flushed with a forced reflow, and only then
     * is the CSS transition handed back.
     */
    const snapToRest = (scrim: HTMLElement | null, panel: HTMLElement | null) => {
      if (scrim) scrim.style.transition = 'none';
      if (panel) panel.style.transition = 'none';
      if (scrim) {
        scrim.style.opacity = '';
        scrim.style.willChange = '';
      }
      if (panel) {
        panel.style.transform = '';
        panel.style.willChange = '';
        panel.style.boxShadow = '';
      }
      // Force style/layout flush so the resting values apply without a transition.
      void (panel ?? scrim)?.offsetWidth;
      if (scrim) scrim.style.transition = '';
      if (panel) panel.style.transition = '';
    };

    /**
     * @param restingOpen When the gesture is about to commit a drawer state change, the
     *   `data-open` the drawer will rest in. Set before snapping so CSS already shows the final
     *   state instead of the previous one until React re-renders.
     */
    const resetDrawerInlineStyles = (restingOpen?: boolean) => {
      const layer = drawerLayerRef.current;
      const scrim = drawerScrimRef.current;
      const panel = drawerPanelRef.current;
      if (layer) {
        if (restingOpen !== undefined) layer.dataset.open = restingOpen ? 'true' : 'false';
        layer.style.pointerEvents = '';
        delete layer.dataset.gestureDragging;
      }
      snapToRest(scrim, panel);
      if (panel && savedDrawerPanelWidth !== null) {
        panel.style.width = savedDrawerPanelWidth;
      }
      savedDrawerPanelWidth = null;
    };

    const resetRightRevealInlineStyles = () => {
      const layer = rightRevealLayerRef.current;
      const scrim = rightRevealScrimRef.current;
      const panel = rightRevealPanelRef.current;
      if (layer) {
        layer.style.pointerEvents = '';
        layer.dataset.open = 'false';
        delete layer.dataset.gestureDragging;
      }
      snapToRest(scrim, panel);
      if (panel && savedRightRevealPanelWidth !== null) {
        panel.style.width = savedRightRevealPanelWidth;
      }
      savedRightRevealPanelWidth = null;
    };

    const resetInlineSidebarStyles = (el: HTMLElement | null) => {
      if (!el) return;
      el.style.transition = '';
      el.style.transform = '';
      el.style.opacity = '';
      el.style.willChange = '';
    };

    const resetWorkbenchStyles = (el: HTMLElement | null) => {
      if (!el) return;
      el.style.transition = '';
      el.style.transform = '';
      el.style.opacity = '';
      el.style.willChange = '';
    };

    const resetAllInlineStyles = () => {
      resetDrawerInlineStyles();
      resetRightRevealInlineStyles();
      resetInlineSidebarStyles(activeInlineSidebarEl ?? queryInlineSidebar(shell));
      resetWorkbenchStyles(activeWorkbenchEl ?? queryRightWorkbench(shell));
    };

    const applyDragFrame = (dragDx: number) => {
      lastDragDx = dragDx;
      const kind = candidate;
      if (!kind) return;
      const st = stateRef.current;
      const width = Math.max(160, panelWidth);

      if (kind === 'left-drawer-open' || kind === 'left-inline-open') {
        const layer = drawerLayerRef.current;
        const scrim = drawerScrimRef.current;
        const panel = drawerPanelRef.current;
        if (!panel) return;
        const travel = Math.max(0, dragDx);
        const progress = clamp01(travel / width);
        const overshoot =
          dragDx > width ? rubberBandOvershoot(dragDx - width, 14, 5) : 0;
        const tx = -width + Math.min(width, travel) + overshoot;

        if (layer) {
          layer.style.pointerEvents = 'auto';
          layer.dataset.gestureDragging = 'true';
        }
        if (savedDrawerPanelWidth === null) savedDrawerPanelWidth = panel.style.width;
        panel.style.width = `${width}px`;
        panel.style.transition = 'none';
        panel.style.willChange = 'transform';
        panel.style.boxShadow = 'var(--shadow-float)';
        panel.style.transform = `translate3d(${round1(tx)}px, 0, 0)`;

        if (scrim) {
          const maxScrim = kind === 'left-drawer-open' ? 1 : 0.6;
          scrim.style.transition = 'none';
          scrim.style.willChange = 'opacity';
          scrim.style.opacity = String(round3(progress * maxScrim));
        }
        return;
      }

      if (kind === 'left-drawer-close') {
        const layer = drawerLayerRef.current;
        const scrim = drawerScrimRef.current;
        const panel = drawerPanelRef.current;
        if (!panel) return;
        const travel = Math.max(0, -dragDx);
        const progress = clamp01(travel / width);
        const tx =
          dragDx < 0
            ? Math.max(-width, dragDx)
            : rubberBandOvershoot(dragDx, 12, 4);

        if (layer) {
          layer.dataset.gestureDragging = 'true';
        }
        panel.style.transition = 'none';
        panel.style.willChange = 'transform';
        panel.style.transform = `translate3d(${round1(tx)}px, 0, 0)`;

        if (scrim) {
          scrim.style.transition = 'none';
          scrim.style.willChange = 'opacity';
          scrim.style.opacity = String(round3(1 - progress));
        }
        return;
      }

      if (kind === 'left-inline-close') {
        const sidebarEl = activeInlineSidebarEl ?? queryInlineSidebar(shell);
        if (!sidebarEl) return;
        const travel = Math.max(0, -dragDx);
        const progress = clamp01(travel / width);
        const tx =
          dragDx < 0
            ? Math.max(-width, dragDx)
            : rubberBandOvershoot(dragDx, 10, 4);

        sidebarEl.style.transition = 'none';
        sidebarEl.style.willChange = 'transform, opacity';
        sidebarEl.style.transform = `translate3d(${round1(tx)}px, 0, 0)`;
        sidebarEl.style.opacity = String(round3(1 - progress * 0.28));
        return;
      }

      if (kind === 'right-open') {
        const layer = rightRevealLayerRef.current;
        const scrim = rightRevealScrimRef.current;
        const panel = rightRevealPanelRef.current;
        if (!panel) return;
        const travel = Math.max(0, -dragDx);
        const progress = clamp01(travel / width);
        const overshoot =
          -dragDx > width ? rubberBandOvershoot(-dragDx - width, 14, 5) : 0;
        const tx = width - Math.min(width, travel) - overshoot;

        if (layer) {
          layer.style.pointerEvents = 'auto';
          layer.dataset.open = 'true';
          layer.dataset.gestureDragging = 'true';
        }
        if (savedRightRevealPanelWidth === null) savedRightRevealPanelWidth = panel.style.width;
        panel.style.width = `${width}px`;
        panel.style.transition = 'none';
        panel.style.willChange = 'transform';
        panel.style.boxShadow = 'var(--shadow-float)';
        panel.style.transform = `translate3d(${round1(tx)}px, 0, 0)`;

        if (scrim) {
          scrim.style.transition = 'none';
          scrim.style.willChange = 'opacity';
          scrim.style.opacity = String(round3(progress * 0.72));
        }

        // Subtle GPU parallax hint on iPad mini landscape where opening right workbench auto-collapses left sidebar
        if (st.autoCollapseSidebarOnRightOpen && !st.sidebarCollapsed) {
          const sidebarEl = activeInlineSidebarEl ?? queryInlineSidebar(shell);
          if (sidebarEl) {
            sidebarEl.style.transition = 'none';
            sidebarEl.style.willChange = 'transform, opacity';
            sidebarEl.style.transform = `translate3d(${round1(-progress * 24)}px, 0, 0)`;
            sidebarEl.style.opacity = String(round3(1 - progress * 0.35));
          }
        }
        return;
      }

      if (kind === 'right-close') {
        const workbenchEl = activeWorkbenchEl ?? queryRightWorkbench(shell);
        if (!workbenchEl) return;
        const travel = Math.max(0, dragDx);
        const progress = clamp01(travel / width);
        const tx =
          dragDx > 0
            ? Math.min(width, dragDx)
            : -rubberBandOvershoot(-dragDx, 12, 4);

        workbenchEl.style.transition = 'none';
        workbenchEl.style.willChange = 'transform, opacity';
        workbenchEl.style.transform = `translate3d(${round1(tx)}px, 0, 0)`;
        workbenchEl.style.opacity = String(round3(1 - progress * 0.24));
      }
    };

    const frameCoalescer = createRafCoalescer<number>(applyDragFrame);

    const resolveCandidateOnStart = (
      touch: Touch,
      target: EventTarget | null,
    ): IpadSidebarGestureKind | null => {
      const st = stateRef.current;
      const targetEl =
        target instanceof HTMLElement
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;

      if (st.sidebarDrawerOpen) {
        const drawerLayer = drawerLayerRef.current;
        if (drawerLayer && targetEl && drawerLayer.contains(targetEl)) {
          return 'left-drawer-close';
        }
        return null;
      }

      const rect = shell.getBoundingClientRect();
      const viewportWidth = rect.width > 0 ? rect.width : window.innerWidth || 1024;
      const viewportHeight = rect.height > 0 ? rect.height : window.innerHeight || 768;
      const relX = touch.clientX - rect.left;
      const relY = touch.clientY - rect.top;
      const insets = readElementSafeAreaInsets(shell);

      // 1. Left edge pull-in when left sidebar is collapsed. Always restores the inline sidebar:
      // in `tablet-compact` `openLeftInline` closes the right workbench (mutually exclusive
      // side columns) instead of stacking a dimmed slide-over drawer on top of it.
      if (
        st.sidebarCollapsed &&
        isPointInLeftEdgeHotZone(relX, relY, viewportHeight, insets)
      ) {
        return 'left-inline-open';
      }

      // 2. Swipe left inside open inline left sidebar to collapse
      if (!st.sidebarCollapsed && targetEl) {
        const inlineSidebar = queryInlineSidebar(shell);
        if (inlineSidebar && inlineSidebar.contains(targetEl)) {
          return 'left-inline-close';
        }
      }

      // 3. Right edge pull-in when right workbench is closed
      if (
        !st.rightWorkbenchOpen &&
        st.canOpenRightWorkbench &&
        isPointInRightEdgeHotZone(relX, relY, viewportWidth, viewportHeight, insets)
      ) {
        return 'right-open';
      }

      // 4. Swipe right inside open right workbench to close
      if (st.rightWorkbenchOpen && targetEl) {
        const workbenchEl = queryRightWorkbench(shell);
        if (workbenchEl && workbenchEl.contains(targetEl)) {
          return 'right-close';
        }
      }

      return null;
    };

    const eventTimeMs = (e: TouchEvent): number =>
      typeof e.timeStamp === 'number' && Number.isFinite(e.timeStamp) && e.timeStamp > 0
        ? e.timeStamp
        : Date.now();

    const matchesExpectedDirection = (
      kind: IpadSidebarGestureKind,
      dx: number,
    ): boolean => {
      if (
        kind === 'left-drawer-open' ||
        kind === 'left-inline-open' ||
        kind === 'right-close'
      ) {
        return dx > 0;
      }
      return dx < 0;
    };

    const onDetachedTargetEnd = (e: Event) => {
      // Only needed when the target left the shell (otherwise the shell listener handles it).
      if (e.target instanceof Node && shell.contains(e.target)) return;
      if (phase === 'idle') return;
      finishGesture(e.type === 'touchcancel');
    };

    function unwatchDetachedEnd(): void {
      if (!detachedEndTarget) return;
      detachedEndTarget.removeEventListener('touchend', onDetachedTargetEnd);
      detachedEndTarget.removeEventListener('touchcancel', onDetachedTargetEnd);
      detachedEndTarget = null;
    }

    const watchDetachedEnd = (target: EventTarget | null) => {
      unwatchDetachedEnd();
      if (!target || target === shell) return;
      detachedEndTarget = target;
      target.addEventListener('touchend', onDetachedTargetEnd, { passive: true });
      target.addEventListener('touchcancel', onDetachedTargetEnd, { passive: true });
    };

    const finishGesture = (cancelled: boolean) => {
      frameCoalescer.flush();
      const wasDragging = phase === 'dragging';
      const kind = candidate;
      const dragDx = lastDragDx;
      const width = Math.max(160, panelWidth);
      const sidebarEl = activeInlineSidebarEl ?? queryInlineSidebar(shell);
      const workbenchEl = activeWorkbenchEl ?? queryRightWorkbench(shell);

      phase = 'idle';
      candidate = null;
      activeTouchId = null;
      startTarget = null;
      unwatchDetachedEnd();
      activeInlineSidebarEl = null;
      activeWorkbenchEl = null;
      lastDragDx = 0;
      unlockSelection();

      if (!wasDragging || !kind) {
        if (deferredDrawerTapFlush) {
          deferredDrawerTapFlush = false;
          if (cancelled) {
            clearSettleTimer(true);
          } else {
            scheduleDeferredDrawerTapFlush();
          }
        }
        return;
      }

      const st = stateRef.current;
      const { vx } = tracker.velocity();
      const positiveTowardCommit =
        kind === 'left-drawer-open' ||
        kind === 'left-inline-open' ||
        kind === 'right-close';
      const directionalVelocity = positiveTowardCommit ? vx : -vx;
      const travelPx = positiveTowardCommit ? Math.max(0, dragDx) : Math.max(0, -dragDx);
      const progress = clamp01(travelPx / width);
      const commit =
        !cancelled &&
        shouldCommitSidebarSwipe({
          progress,
          travelPx,
          panelWidth: width,
          directionalVelocityPxMs: directionalVelocity,
        });

      const reduced = prefersReducedMotion();
      const durationMs = reduced
        ? 0
        : computeSwipeSettleDurationMs({
            progress,
            commit,
            velocityPxMs: directionalVelocity,
          });

      if (kind === 'left-drawer-close' || kind === 'left-drawer-open') {
        suppressScrimClickUntilRef.current = Date.now() + 340;
      }

      const finalizeCommit = () => {
        if (commit) markCommitted();
        if (kind === 'left-drawer-open') {
          resetDrawerInlineStyles(commit);
          if (commit) st.openLeftDrawer();
          return;
        }
        if (kind === 'left-drawer-close') {
          resetDrawerInlineStyles(!commit);
          if (commit) st.closeLeftDrawer();
          return;
        }
        if (kind === 'left-inline-open') {
          if (commit) {
            suppressTransitionBriefly(sidebarEl);
            st.openLeftInline();
          }
          resetDrawerInlineStyles();
          return;
        }
        if (kind === 'left-inline-close') {
          if (commit) {
            suppressTransitionBriefly(sidebarEl);
            resetInlineSidebarStyles(sidebarEl);
            st.closeLeftInline();
          } else {
            resetInlineSidebarStyles(sidebarEl);
          }
          return;
        }
        if (kind === 'right-open') {
          if (commit) {
            suppressTransitionBriefly(sidebarEl);
            resetInlineSidebarStyles(sidebarEl);
            st.openRightWorkbench();
            suppressTransitionBriefly(queryRightWorkbench(shell));
          } else {
            resetInlineSidebarStyles(sidebarEl);
          }
          resetRightRevealInlineStyles();
          return;
        }
        if (kind === 'right-close') {
          if (commit) {
            suppressTransitionBriefly(workbenchEl);
            resetWorkbenchStyles(workbenchEl);
            st.closeRightWorkbench();
          } else {
            resetWorkbenchStyles(workbenchEl);
          }
        }
      };

      if (durationMs === 0) {
        finalizeCommit();
        return;
      }

      const transTransform = `transform ${durationMs}ms ${IPAD_SPRING_EASE}`;
      const transOpacity = `opacity ${durationMs}ms ${IPAD_SPRING_EASE}`;
      const transBoth = `${transTransform}, ${transOpacity}`;

      if (kind === 'left-drawer-open' || kind === 'left-inline-open') {
        const panel = drawerPanelRef.current;
        const scrim = drawerScrimRef.current;
        if (panel) {
          panel.style.transition = transTransform;
          panel.style.transform = commit
            ? 'translate3d(0, 0, 0)'
            : 'translate3d(-104%, 0, 0)';
        }
        if (scrim) {
          scrim.style.transition = transOpacity;
          scrim.style.opacity =
            commit && kind === 'left-drawer-open' ? '1' : '0';
        }
      } else if (kind === 'left-drawer-close') {
        const panel = drawerPanelRef.current;
        const scrim = drawerScrimRef.current;
        if (panel) {
          panel.style.transition = transTransform;
          panel.style.transform = commit
            ? 'translate3d(-104%, 0, 0)'
            : 'translate3d(0, 0, 0)';
        }
        if (scrim) {
          scrim.style.transition = transOpacity;
          scrim.style.opacity = commit ? '0' : '1';
        }
      } else if (kind === 'left-inline-close') {
        if (sidebarEl) {
          sidebarEl.style.transition = transBoth;
          sidebarEl.style.transform = commit
            ? `translate3d(${-width}px, 0, 0)`
            : 'translate3d(0, 0, 0)';
          sidebarEl.style.opacity = commit ? '0' : '1';
        }
      } else if (kind === 'right-open') {
        const panel = rightRevealPanelRef.current;
        const scrim = rightRevealScrimRef.current;
        if (panel) {
          panel.style.transition = transTransform;
          panel.style.transform = commit
            ? 'translate3d(0, 0, 0)'
            : 'translate3d(104%, 0, 0)';
        }
        if (scrim) {
          scrim.style.transition = transOpacity;
          scrim.style.opacity = '0';
        }
        if (st.autoCollapseSidebarOnRightOpen && !st.sidebarCollapsed && sidebarEl) {
          sidebarEl.style.transition = transBoth;
          sidebarEl.style.transform = commit
            ? `translate3d(${-Math.max(160, st.sidebarWidth)}px, 0, 0)`
            : 'translate3d(0, 0, 0)';
          sidebarEl.style.opacity = commit ? '0' : '1';
        }
      } else if (kind === 'right-close') {
        if (workbenchEl) {
          workbenchEl.style.transition = transBoth;
          workbenchEl.style.transform = commit
            ? `translate3d(${width}px, 0, 0)`
            : 'translate3d(0, 0, 0)';
          workbenchEl.style.opacity = commit ? '0' : '1';
        }
      }

      settleKind = kind;
      settleCommitted = commit;
      settlePendingCommit = finalizeCommit;
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        const fn = settlePendingCommit;
        settlePendingCommit = null;
        settleKind = null;
        settleCommitted = false;
        fn?.();
      }, durationMs + 16);
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        if (phase === 'dragging') finishGesture(true);
        else phase = 'ignored';
        return;
      }

      // A fresh single-finger touchstart while still `pending`/`dragging` means the previous
      // touch never delivered touchend/touchcancel (system edge gesture, app switch, detached
      // target). Roll it back first so its half-dragged overlay cannot stay stuck on screen.
      if (phase === 'pending' || phase === 'dragging') {
        finishGesture(true);
      }

      // If a previous settle animation is still running, finish it cleanly before starting a new gesture —
      // EXCEPT when the user is tapping inside the settling left drawer panel: snapping the drawer off-screen
      // on touchstart would move the tapped sidebar item before touchend/click fires and drop the first tap.
      if (settleTimer !== null || settlePendingCommit !== null) {
        const targetNode = e.target instanceof Node ? e.target : null;
        const drawerPanel = drawerPanelRef.current;
        const tappedSettlingDrawer =
          Boolean(targetNode && drawerPanel && drawerPanel.contains(targetNode)) &&
          settleCommitted &&
          (settleKind === 'left-inline-open' || settleKind === 'left-drawer-open');

        if (tappedSettlingDrawer && settleKind === 'left-inline-open') {
          if (settleTimer !== null) {
            window.clearTimeout(settleTimer);
            settleTimer = null;
          }
          clearDeferredDrawerTapCleanup();
          deferredDrawerTapFlush = true;
        } else if (tappedSettlingDrawer && settleKind === 'left-drawer-open') {
          if (settleTimer !== null) {
            window.clearTimeout(settleTimer);
            settleTimer = null;
          }
          clearDeferredDrawerTapCleanup();
          settlePendingCommit = null;
          settleKind = null;
          settleCommitted = false;
          markCommitted();
          stateRef.current.openLeftDrawer();
          cancelDeferredDrawerReset();
          const flushDrawerReset = () => {
            deferredDrawerResetHandle = null;
            if (phase !== 'dragging') {
              resetDrawerInlineStyles(true);
            }
          };
          if (typeof requestAnimationFrame === 'function') {
            deferredDrawerResetHandle = requestAnimationFrame(flushDrawerReset);
          } else {
            deferredDrawerResetHandle = window.setTimeout(flushDrawerReset, 16);
          }
        } else {
          clearSettleTimer(true);
        }
      }

      if (
        isSnapshotStale() ||
        hasActiveModalOrMenuOverlay() ||
        hasActiveWindowTextSelection() ||
        isBlockedGestureStartTarget(e.target)
      ) {
        phase = 'ignored';
        return;
      }

      const touch = e.touches[0];
      if (!touch) return;

      const resolved = resolveCandidateOnStart(touch, e.target);
      if (!resolved) {
        phase = 'ignored';
        return;
      }

      const st = stateRef.current;
      candidate = resolved;
      activeTouchId = touch.identifier;
      startX = touch.clientX;
      startY = touch.clientY;
      anchorX = touch.clientX;
      lastDragDx = 0;
      startTarget = e.target;
      activeInlineSidebarEl = queryInlineSidebar(shell);
      activeWorkbenchEl = queryRightWorkbench(shell);

      if (resolved === 'left-drawer-open' || resolved === 'left-drawer-close') {
        panelWidth = st.drawerSidebarWidth;
      } else if (resolved === 'left-inline-open') {
        panelWidth = st.sidebarWidth;
      } else if (resolved === 'left-inline-close') {
        const measured = activeInlineSidebarEl?.getBoundingClientRect().width ?? 0;
        panelWidth = measured > 0 ? measured : st.sidebarWidth;
      } else if (resolved === 'right-open') {
        panelWidth = st.targetRightPanelWidth;
      } else {
        const measured = activeWorkbenchEl?.getBoundingClientRect().width ?? 0;
        panelWidth = measured > 0 ? measured : st.targetRightPanelWidth;
      }

      tracker.reset(startX, startY, eventTimeMs(e));
      phase = 'pending';
      watchDetachedEnd(e.target);
    };

    const onTouchMove = (e: TouchEvent) => {
      if (phase === 'idle' || phase === 'ignored') return;
      if (e.touches.length !== 1) {
        if (phase === 'dragging') finishGesture(true);
        else phase = 'ignored';
        return;
      }

      const touch =
        activeTouchId !== null
          ? findTrackedTouch(e.touches, activeTouchId)
          : e.touches[0] ?? null;
      if (!touch) return;

      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;

      if (phase === 'pending') {
        if (hasActiveWindowTextSelection()) {
          phase = 'ignored';
          return;
        }
        const lock = resolveGestureDirectionLock(dx, dy);
        if (lock === 'pending') return;
        if (lock === 'vertical' || !candidate || !matchesExpectedDirection(candidate, dx)) {
          phase = 'ignored';
          return;
        }
        // Smart directional yield to horizontally scrollable code blocks, wide tables, Mermaid diagrams, etc.
        if (canHorizontalScrollInDirection(startTarget, shell, dx)) {
          phase = 'ignored';
          return;
        }

        if (deferredDrawerTapFlush) {
          clearSettleTimer(true);
          // The flushed commit just changed the layout this candidate was resolved against.
          if (isSnapshotStale()) {
            phase = 'ignored';
            return;
          }
        }
        cancelDeferredDrawerReset();

        phase = 'dragging';
        // Subtract only the lock slop so slow drags start smoothly at ~0px with zero jump
        // while fast single-frame flicks preserve their real travel distance and velocity.
        anchorX = startX + Math.sign(dx) * IPAD_GESTURE_LOCK_SLOP_PX;
        lastDragDx = touch.clientX - anchorX;
        lockSelection(candidate);
      }

      if (phase === 'dragging') {
        if (e.cancelable) {
          e.preventDefault();
        }
        const dragDx = touch.clientX - anchorX;
        tracker.add(touch.clientX, touch.clientY, eventTimeMs(e));
        frameCoalescer.schedule(dragDx);
      }
    };

    const onTouchEnd = () => {
      finishGesture(false);
    };

    const onTouchCancel = () => {
      finishGesture(true);
    };

    // Fallback reset when the app loses focus or goes to background mid-gesture: iPadOS may
    // never deliver touchend/touchcancel then. Roll back any in-flight drag and settle any
    // pending animation immediately so nothing stays stuck in `dragging`/animating.
    const abortForLifecycle = () => {
      if (phase === 'pending' || phase === 'dragging') {
        finishGesture(true);
      } else {
        phase = 'idle';
        unwatchDetachedEnd();
      }
      if (settleTimer !== null || settlePendingCommit !== null) {
        clearSettleTimer(true);
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') abortForLifecycle();
    };

    shell.addEventListener('touchstart', onTouchStart, { passive: true });
    shell.addEventListener('touchmove', onTouchMove, { passive: false });
    shell.addEventListener('touchend', onTouchEnd, { passive: true });
    shell.addEventListener('touchcancel', onTouchCancel, { passive: true });
    window.addEventListener('blur', abortForLifecycle);
    window.addEventListener('pagehide', abortForLifecycle);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      frameCoalescer.cancel();
      clearSettleTimer(false);
      unwatchDetachedEnd();
      unlockSelection();
      resetAllInlineStyles();
      shell.removeEventListener('touchstart', onTouchStart);
      shell.removeEventListener('touchmove', onTouchMove);
      shell.removeEventListener('touchend', onTouchEnd);
      shell.removeEventListener('touchcancel', onTouchCancel);
      window.removeEventListener('blur', abortForLifecycle);
      window.removeEventListener('pagehide', abortForLifecycle);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [
    enabled,
    shellRef,
    drawerLayerRef,
    drawerScrimRef,
    drawerPanelRef,
    rightRevealLayerRef,
    rightRevealScrimRef,
    rightRevealPanelRef,
  ]);

  return {
    shouldIgnoreScrimClick: () => Date.now() < suppressScrimClickUntilRef.current,
  };
}
