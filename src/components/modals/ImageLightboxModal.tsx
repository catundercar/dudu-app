import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import tauriBridge from '../../bridge/tauri';
import {
  computeLightboxLayout,
  createImageLightboxState,
  LIGHTBOX_MAX_ZOOM,
  LIGHTBOX_MIN_ZOOM,
  type LightboxZoomState,
  stepLightboxZoom,
  t,
  toggleLightboxFitActual,
} from '../../domain';
import { useApp } from '../../state/AppContext';

function isDirectWebUrl(src: string): boolean {
  return /^(data:|blob:|https?:|asset:|tauri:)/i.test(src);
}

function fileBasename(pathOrUrl: string): string {
  const clean = String(pathOrUrl ?? '').split(/[?#]/)[0].replace(/\/+$/, '');
  return clean.split(/[\\/]/).pop() || '';
}

function ZoomOutIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="M15.5 15.5L20.5 20.5M7.75 10.5h5.5" />
    </svg>
  );
}

function ZoomInIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="M15.5 15.5L20.5 20.5M10.5 7.75v5.5M7.75 10.5h5.5" />
    </svg>
  );
}

function FitIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 9V6a2 2 0 0 1 2-2h3M15 4h3a2 2 0 0 1 2 2v3M20 15v3a2 2 0 0 1-2 2h-3M9 20H6a2 2 0 0 1-2-2v-3" />
    </svg>
  );
}

function ExternalOpenIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M14 4h6v6M10 14L20 4M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" />
    </svg>
  );
}

function FolderRevealIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4h3.9a2 2 0 0 1 1.6.8l1.2 1.6a1 1 0 0 0 .8.4h5.5A2.5 2.5 0 0 1 21 9.3v8.2a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11Z" />
    </svg>
  );
}

function CloseIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 6L6 18M6 6l12 12" />
    </svg>
  );
}

const DOUBLE_TAP_DELAY_MS = 240;
const DOUBLE_TAP_MAX_DIST = 36;
const TAP_MOVE_THRESHOLD = 8;
const PULL_DISMISS_START_Y = 8;
const PULL_DISMISS_THRESHOLD_Y = 110;
const PULL_DISMISS_FLICK_MIN_Y = 55;
const PULL_DISMISS_FLICK_VELOCITY = 0.55;
const PULL_MAX_DRAG_Y = 320;
const PULL_DISMISS_ANIM_MS = 160;
const PULL_SNAP_BACK_ANIM_MS = 240;
const TOUCH_GHOST_CLICK_GUARD_MS = 450;
const DOUBLE_TAP_ZOOM_MULTIPLIER = 2;

type TouchGestureMode = 'idle' | 'tap-candidate' | 'pull-dismiss' | 'pan' | 'pinch';

interface PullDismissState {
  x: number;
  y: number;
  dragging: boolean;
  snappingBack: boolean;
  dismissing: boolean;
}

const INITIAL_PULL_STATE: PullDismissState = {
  x: 0,
  y: 0,
  dragging: false,
  snappingBack: false,
  dismissing: false,
};

function getTouchDistance(t0: Touch, t1: Touch): number {
  return Math.max(1, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
}

export function ImageLightboxModal() {
  const { lightboxImage, setLightboxImage, lang } = useApp();

  const [zoomState, setZoomState] = useState<LightboxZoomState>(() =>
    createImageLightboxState({ mode: 'fit' }),
  );
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1024,
    h: typeof window !== 'undefined' ? Math.max(240, window.innerHeight - 60) : 700,
  }));
  const [resolvedSrc, setResolvedSrc] = useState<string>('');
  const [loadFailed, setLoadFailed] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string>('');
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [pullState, setPullState] = useState<PullDismissState>(INITIAL_PULL_STATE);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const singleTapTimerRef = useRef<number | null>(null);
  const dismissTimerRef = useRef<number | null>(null);
  const snapBackTimerRef = useRef<number | null>(null);
  const lastTouchInteractionAtRef = useRef<number>(0);
  const lastTapRef = useRef<{ at: number; x: number; y: number }>({ at: 0, x: 0, y: 0 });
  const dragStateRef = useRef<{
    pressed: boolean;
    active: boolean;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    moved: boolean;
  }>({
    pressed: false,
    active: false,
    startX: 0,
    startY: 0,
    scrollLeft: 0,
    scrollTop: 0,
    moved: false,
  });

  const clearPendingTimers = useCallback(() => {
    if (singleTapTimerRef.current !== null) {
      window.clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = null;
    }
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    if (snapBackTimerRef.current !== null) {
      window.clearTimeout(snapBackTimerRef.current);
      snapBackTimerRef.current = null;
    }
  }, []);

  // Resolve image source (with automatic base64 fallback for local/remote filesystem paths)
  useEffect(() => {
    clearPendingTimers();
    setPullState(INITIAL_PULL_STATE);
    lastTapRef.current = { at: 0, x: 0, y: 0 };

    if (!lightboxImage) {
      setResolvedSrc('');
      setLoadFailed(false);
      setLoadError('');
      setNaturalSize({ w: 0, h: 0 });
      setZoomState(createImageLightboxState({ mode: 'fit' }));
      return;
    }

    let cancelled = false;
    setZoomState(createImageLightboxState({ mode: 'fit' }));
    setNaturalSize({ w: 0, h: 0 });
    setLoadFailed(false);
    setLoadError('');

    const rawSrc = String(lightboxImage.src ?? '').trim();
    const localCandidate = lightboxImage.path || (rawSrc.startsWith('/') ? rawSrc : '');

    if (rawSrc && isDirectWebUrl(rawSrc)) {
      setResolvedSrc(rawSrc);
    } else if (localCandidate) {
      setResolvedSrc('');
      void tauriBridge
        .readLocalFileBase64(localCandidate, lightboxImage.machine ?? null)
        .then((res) => {
          if (cancelled) return;
          if (res.dataBase64) {
            setResolvedSrc(`data:${res.mime || 'image/png'};base64,${res.dataBase64}`);
          } else if (rawSrc) {
            setResolvedSrc(rawSrc);
          } else {
            setLoadFailed(true);
            setLoadError('');
          }
        })
        .catch((err) => {
          if (!cancelled) {
            if (rawSrc) setResolvedSrc(rawSrc);
            else {
              setLoadFailed(true);
              setLoadError(err instanceof Error ? err.message : String(err ?? ''));
            }
          }
        });
    } else {
      setResolvedSrc(rawSrc);
    }

    return () => {
      cancelled = true;
      clearPendingTimers();
    };
  }, [lightboxImage, clearPendingTimers]);

  // Measure viewport via ResizeObserver
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !lightboxImage) return;

    const update = () => {
      setViewportSize({
        w: Math.max(240, el.clientWidth),
        h: Math.max(180, el.clientHeight),
      });
    };
    update();

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [lightboxImage]);

  const layout = useMemo(
    () =>
      computeLightboxLayout({
        naturalW: naturalSize.w,
        naturalH: naturalSize.h,
        viewportW: viewportSize.w,
        viewportH: viewportSize.h,
        mode: zoomState.mode,
        scale: zoomState.scale,
      }),
    [naturalSize.w, naturalSize.h, viewportSize.w, viewportSize.h, zoomState.mode, zoomState.scale],
  );

  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const pinchAnchor = useRef<{ imageX: number; imageY: number; x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const anchor = pinchAnchor.current;
    const vp = viewportRef.current;
    if (!anchor || !vp) return;
    vp.scrollLeft = layout.padLeft + anchor.imageX * layout.effectiveScale - anchor.x;
    vp.scrollTop = layout.padTop + anchor.imageY * layout.effectiveScale - anchor.y;
    pinchAnchor.current = null;
  });

  const handleClose = useCallback(() => {
    clearPendingTimers();
    setPullState(INITIAL_PULL_STATE);
    setLightboxImage(null);
  }, [clearPendingTimers, setLightboxImage]);

  const handleZoomStep = useCallback(
    (dir: 1 | -1) => {
      setZoomState((prev) => stepLightboxZoom(prev, dir, layout.fitScale));
    },
    [layout.fitScale],
  );

  const handleToggleFitActual = useCallback(() => {
    setZoomState((prev) => toggleLightboxFitActual(prev, layout.fitScale));
  }, [layout.fitScale]);

  const handleDoubleTapZoom = useCallback((clientX?: number, clientY?: number) => {
    const curLayout = layoutRef.current;
    const isCurrentlyFit =
      curLayout.isFit || curLayout.effectiveScale <= curLayout.fitScale * 1.05;

    if (!isCurrentlyFit) {
      setZoomState(createImageLightboxState({ mode: 'fit', scale: curLayout.fitScale }));
      return;
    }

    const nextScale = Math.min(
      LIGHTBOX_MAX_ZOOM,
      Math.max(LIGHTBOX_MIN_ZOOM, curLayout.fitScale * DOUBLE_TAP_ZOOM_MULTIPLIER),
    );
    const vp = viewportRef.current;
    const prevScale = curLayout.effectiveScale || curLayout.fitScale || 1;
    const ratio = nextScale / prevScale;

    if (vp && typeof clientX === 'number' && typeof clientY === 'number') {
      const rect = vp.getBoundingClientRect();
      const cursorX = clientX - rect.left;
      const cursorY = clientY - rect.top;
      const imgX = vp.scrollLeft + cursorX - curLayout.padLeft;
      const imgY = vp.scrollTop + cursorY - curLayout.padTop;

      setZoomState(createImageLightboxState({ mode: 'scale', scale: nextScale }));

      window.requestAnimationFrame(() => {
        if (!viewportRef.current) return;
        const nextLayout = layoutRef.current;
        viewportRef.current.scrollLeft = Math.max(0, nextLayout.padLeft + imgX * ratio - cursorX);
        viewportRef.current.scrollTop = Math.max(0, nextLayout.padTop + imgY * ratio - cursorY);
      });
      return;
    }

    setZoomState(createImageLightboxState({ mode: 'scale', scale: nextScale }));
  }, []);

  const handleDoubleTapZoomRef = useRef(handleDoubleTapZoom);
  handleDoubleTapZoomRef.current = handleDoubleTapZoom;

  const handleCloseRef = useRef(handleClose);
  handleCloseRef.current = handleClose;

  const scheduleSingleTapClose = useCallback(() => {
    if (singleTapTimerRef.current !== null) {
      window.clearTimeout(singleTapTimerRef.current);
    }
    singleTapTimerRef.current = window.setTimeout(() => {
      singleTapTimerRef.current = null;
      handleCloseRef.current();
    }, DOUBLE_TAP_DELAY_MS);
  }, []);

  const cancelSingleTapClose = useCallback(() => {
    if (singleTapTimerRef.current !== null) {
      window.clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = null;
    }
  }, []);

  const handleSetFit = useCallback(() => {
    setZoomState(createImageLightboxState({ mode: 'fit', scale: layout.fitScale }));
  }, [layout.fitScale]);

  const handleSetActual = useCallback(() => {
    setZoomState(createImageLightboxState({ mode: 'scale', scale: 1 }));
  }, []);

  // Touch gestures: single-tap close, double-tap 2x zoom, pull-down dismiss (when fit), and 2-finger pinch zoom
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || !lightboxImage) return;

    const gesture: {
      mode: TouchGestureMode;
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      startTime: number;
      moved: boolean;
      hadPinch: boolean;
      targetIsImage: boolean;
      pinchStartDist: number;
      pinchStartScale: number;
    } = {
      mode: 'idle',
      startX: 0,
      startY: 0,
      lastX: 0,
      lastY: 0,
      startTime: 0,
      moved: false,
      hadPinch: false,
      targetIsImage: false,
      pinchStartDist: 1,
      pinchStartScale: 1,
    };

    let imageX = 0;
    let imageY = 0;
    const beginPinch = (t0: Touch, t1: Touch) => {
      cancelSingleTapClose();
      if (gesture.mode === 'pull-dismiss') {
        setPullState(INITIAL_PULL_STATE);
      }
      gesture.mode = 'pinch';
      gesture.hadPinch = true;
      gesture.moved = true;
      gesture.pinchStartDist = getTouchDistance(t0, t1);
      gesture.pinchStartScale = layoutRef.current.effectiveScale || 1;
      const rect = vp.getBoundingClientRect();
      imageX = (vp.scrollLeft + (t0.clientX + t1.clientX) / 2 - rect.left - layoutRef.current.padLeft) / gesture.pinchStartScale;
      imageY = (vp.scrollTop + (t0.clientY + t1.clientY) / 2 - rect.top - layoutRef.current.padTop) / gesture.pinchStartScale;
    };

    const onTouchStart = (e: TouchEvent) => {
      lastTouchInteractionAtRef.current = Date.now();

      if (e.touches.length >= 2) {
        beginPinch(e.touches[0], e.touches[1]);
        return;
      }

      if (e.touches.length === 1) {
        if (gesture.mode === 'pinch' || gesture.hadPinch) {
          return;
        }
        const t0 = e.touches[0];
        gesture.mode = 'tap-candidate';
        gesture.startX = t0.clientX;
        gesture.startY = t0.clientY;
        gesture.lastX = t0.clientX;
        gesture.lastY = t0.clientY;
        gesture.startTime = Date.now();
        gesture.moved = false;
        gesture.hadPinch = false;
        gesture.targetIsImage = (e.target as HTMLElement | null)?.tagName === 'IMG';
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      lastTouchInteractionAtRef.current = Date.now();

      if (e.touches.length >= 2) {
        e.preventDefault();
        if (gesture.mode !== 'pinch') {
          beginPinch(e.touches[0], e.touches[1]);
          return;
        }
        const dist = getTouchDistance(e.touches[0], e.touches[1]);
        const nextScale = Math.min(
          LIGHTBOX_MAX_ZOOM,
          Math.max(LIGHTBOX_MIN_ZOOM, gesture.pinchStartScale * (dist / gesture.pinchStartDist)),
        );
        const [a, b] = e.touches;
        const rect = vp.getBoundingClientRect();
        pinchAnchor.current = { imageX, imageY, x: (a.clientX + b.clientX) / 2 - rect.left,
          y: (a.clientY + b.clientY) / 2 - rect.top };
        setZoomState({ mode: 'scale', scale: nextScale });
        return;
      }

      if (e.touches.length !== 1 || gesture.mode === 'pinch' || gesture.hadPinch) {
        return;
      }

      const t0 = e.touches[0];
      const dx = t0.clientX - gesture.startX;
      const dy = t0.clientY - gesture.startY;
      gesture.lastX = t0.clientX;
      gesture.lastY = t0.clientY;

      if (Math.abs(dx) > TAP_MOVE_THRESHOLD || Math.abs(dy) > TAP_MOVE_THRESHOLD) {
        gesture.moved = true;
        cancelSingleTapClose();
      }

      if (gesture.mode === 'tap-candidate' && gesture.moved) {
        const curLayout = layoutRef.current;
        const isZoomed =
          curLayout.scrollable ||
          (!curLayout.isFit && curLayout.effectiveScale > curLayout.fitScale * 1.03);
        if (!isZoomed && dy > PULL_DISMISS_START_Y && dy > Math.abs(dx) * 1.1) {
          gesture.mode = 'pull-dismiss';
        } else {
          gesture.mode = 'pan';
        }
      }

      if (gesture.mode === 'pull-dismiss') {
        e.preventDefault();
        setPullState({
          x: dx * 0.45,
          y: Math.max(0, dy),
          dragging: true,
          snappingBack: false,
          dismissing: false,
        });
      }
    };

    const finishTouch = (e: TouchEvent) => {
      lastTouchInteractionAtRef.current = Date.now();

      if (e.touches.length > 0) {
        if (gesture.mode === 'pinch') {
          gesture.hadPinch = true;
        }
        return;
      }

      const endedMode = gesture.mode;
      const wasPinch = endedMode === 'pinch' || gesture.hadPinch;
      const wasMoved = gesture.moved;
      const startX = gesture.startX;
      const startY = gesture.startY;
      const dy = Math.max(0, gesture.lastY - startY);
      const dt = Math.max(1, Date.now() - gesture.startTime);
      const targetIsImage = gesture.targetIsImage;

      gesture.mode = 'idle';
      gesture.moved = false;
      gesture.hadPinch = false;

      if (wasPinch) {
        const curLayout = layoutRef.current;
        if (curLayout.effectiveScale <= curLayout.fitScale * 1.03) {
          setZoomState(createImageLightboxState({ mode: 'fit', scale: curLayout.fitScale }));
        }
        return;
      }

      if (endedMode === 'pull-dismiss') {
        const velocityY = dy / dt;
        const shouldDismiss =
          e.type !== 'touchcancel' &&
          (dy >= PULL_DISMISS_THRESHOLD_Y ||
            (dy >= PULL_DISMISS_FLICK_MIN_Y && velocityY >= PULL_DISMISS_FLICK_VELOCITY));

        if (shouldDismiss) {
          setPullState((prev) => ({
            ...prev,
            dragging: false,
            snappingBack: false,
            dismissing: true,
          }));
          if (dismissTimerRef.current !== null) {
            window.clearTimeout(dismissTimerRef.current);
          }
          dismissTimerRef.current = window.setTimeout(() => {
            dismissTimerRef.current = null;
            handleCloseRef.current();
          }, PULL_DISMISS_ANIM_MS);
        } else {
          setPullState({
            x: 0,
            y: 0,
            dragging: false,
            snappingBack: true,
            dismissing: false,
          });
          if (snapBackTimerRef.current !== null) {
            window.clearTimeout(snapBackTimerRef.current);
          }
          snapBackTimerRef.current = window.setTimeout(() => {
            snapBackTimerRef.current = null;
            setPullState(INITIAL_PULL_STATE);
          }, PULL_SNAP_BACK_ANIM_MS);
        }
        return;
      }

      if (endedMode === 'tap-candidate' && !wasMoved && e.type === 'touchend') {
        const now = Date.now();
        const prevTap = lastTapRef.current;
        const isDoubleTap =
          now - prevTap.at <= DOUBLE_TAP_DELAY_MS &&
          Math.hypot(startX - prevTap.x, startY - prevTap.y) <= DOUBLE_TAP_MAX_DIST;

        if (isDoubleTap && targetIsImage) {
          cancelSingleTapClose();
          lastTapRef.current = { at: 0, x: 0, y: 0 };
          handleDoubleTapZoomRef.current(startX, startY);
        } else if (targetIsImage) {
          lastTapRef.current = { at: now, x: startX, y: startY };
          scheduleSingleTapClose();
        } else {
          cancelSingleTapClose();
          lastTapRef.current = { at: 0, x: 0, y: 0 };
          handleCloseRef.current();
        }
      }
    };

    vp.addEventListener('touchstart', onTouchStart, { passive: true });
    vp.addEventListener('touchmove', onTouchMove, { passive: false });
    vp.addEventListener('touchend', finishTouch, { passive: true });
    vp.addEventListener('touchcancel', finishTouch, { passive: true });
    return () => {
      vp.removeEventListener('touchstart', onTouchStart);
      vp.removeEventListener('touchmove', onTouchMove);
      vp.removeEventListener('touchend', finishTouch);
      vp.removeEventListener('touchcancel', finishTouch);
    };
  }, [lightboxImage, cancelSingleTapClose, scheduleSingleTapClose]);

  // Non-passive wheel zoom anchored around pointer
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || !lightboxImage) return;

    const onWheel = (e: WheelEvent) => {
      // Allow smooth 2D trackpad pan when already scrollable and user is scrolling without Ctrl/Cmd
      if (!e.ctrlKey && !e.metaKey && layout.scrollable && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        return;
      }

      e.preventDefault();
      const factor = Math.exp(-e.deltaY * (e.ctrlKey || e.metaKey ? 0.008 : 0.0025));
      const prevScale = layout.effectiveScale || 1;
      const nextScale = Math.min(
        LIGHTBOX_MAX_ZOOM,
        Math.max(LIGHTBOX_MIN_ZOOM, prevScale * factor),
      );
      if (Math.abs(nextScale - prevScale) < 0.001) return;

      const rect = vp.getBoundingClientRect();
      const cursorX = e.clientX - rect.left;
      const cursorY = e.clientY - rect.top;
      const contentX = vp.scrollLeft + cursorX;
      const contentY = vp.scrollTop + cursorY;
      const ratio = nextScale / prevScale;

      setZoomState({ mode: 'scale', scale: nextScale });

      window.requestAnimationFrame(() => {
        if (!viewportRef.current) return;
        viewportRef.current.scrollLeft = Math.max(0, contentX * ratio - cursorX);
        viewportRef.current.scrollTop = Math.max(0, contentY * ratio - cursorY);
      });
    };

    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, [lightboxImage, layout.effectiveScale, layout.scrollable]);

  // Global keyboard shortcuts while Lightbox is open
  useEffect(() => {
    if (!lightboxImage) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
        return;
      }
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        handleZoomStep(1);
        return;
      }
      if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        handleZoomStep(-1);
        return;
      }
      if (e.key === '0') {
        e.preventDefault();
        handleSetFit();
        return;
      }
      if (e.key === '1') {
        e.preventDefault();
        handleSetActual();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [lightboxImage, handleClose, handleZoomStep, handleSetFit, handleSetActual]);

  // 2D Drag-to-pan handlers
  const handleMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if (Date.now() - lastTouchInteractionAtRef.current < TOUCH_GHOST_CLICK_GUARD_MS) return;
      const vp = viewportRef.current;
      if (!vp) return;
      dragStateRef.current = {
        pressed: true,
        active: layout.scrollable,
        startX: e.clientX,
        startY: e.clientY,
        scrollLeft: vp.scrollLeft,
        scrollTop: vp.scrollTop,
        moved: false,
      };
      if (layout.scrollable) {
        setIsDragging(true);
      }
    },
    [layout.scrollable],
  );

  const handleMouseMove = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const st = dragStateRef.current;
    if (!st.pressed || !viewportRef.current) return;
    const dx = e.clientX - st.startX;
    const dy = e.clientY - st.startY;
    if (Math.abs(dx) > TAP_MOVE_THRESHOLD || Math.abs(dy) > TAP_MOVE_THRESHOLD) {
      st.moved = true;
    }
    if (!st.active) return;
    viewportRef.current.scrollLeft = st.scrollLeft - dx;
    viewportRef.current.scrollTop = st.scrollTop - dy;
  }, []);

  const stopDragging = useCallback(() => {
    dragStateRef.current.pressed = false;
    dragStateRef.current.active = false;
    setIsDragging(false);
  }, []);

  const handleCanvasClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (Date.now() - lastTouchInteractionAtRef.current < TOUCH_GHOST_CLICK_GUARD_MS) {
        return;
      }
      if (dragStateRef.current.moved) {
        dragStateRef.current.moved = false;
        return;
      }
      if (e.detail >= 2) {
        cancelSingleTapClose();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.tagName === 'IMG') {
        scheduleSingleTapClose();
        return;
      }
      // Close immediately when clicking the backdrop/canvas outside the <img>
      if (e.target === e.currentTarget || target?.dataset.lightboxBackdrop === 'true') {
        cancelSingleTapClose();
        handleClose();
      }
    },
    [cancelSingleTapClose, handleClose, scheduleSingleTapClose],
  );

  const handleImageDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLImageElement>) => {
      e.stopPropagation();
      if (Date.now() - lastTouchInteractionAtRef.current < TOUCH_GHOST_CLICK_GUARD_MS) {
        return;
      }
      cancelSingleTapClose();
      handleDoubleTapZoom(e.clientX, e.clientY);
    },
    [cancelSingleTapClose, handleDoubleTapZoom],
  );

  const handleImageError = useCallback(() => {
    if (!lightboxImage) return;
    const localPath = lightboxImage.path;
    if (localPath && !resolvedSrc.startsWith('data:')) {
      void tauriBridge
        .readLocalFileBase64(localPath, lightboxImage.machine ?? null)
        .then((res) => {
          if (res.dataBase64) {
            setResolvedSrc(`data:${res.mime || 'image/png'};base64,${res.dataBase64}`);
          } else {
            setLoadFailed(true);
          }
        })
        .catch(() => setLoadFailed(true));
      return;
    }
    setLoadFailed(true);
  }, [lightboxImage, resolvedSrc]);

  if (!lightboxImage) return null;

  const zh = lang === 'zh';
  const systemPath =
    lightboxImage.path ||
    (lightboxImage.src?.startsWith('/') ? lightboxImage.src : '');
  const canOpenInPreview = Boolean(systemPath && !lightboxImage.machine
    && !tauriBridge.isRemoteModeActive() && !tauriBridge.isIosOrMobilePlatform());
  const titleText =
    lightboxImage.alt ||
    fileBasename(systemPath || lightboxImage.src) ||
    t(lang, 'kindImage');

  const pullY = Math.max(0, pullState.y);
  const pullProgress = Math.min(1, pullY / PULL_MAX_DRAG_Y);
  const pullActive = pullState.dragging || pullState.snappingBack || pullState.dismissing;
  const backdropAlpha = pullState.dismissing
    ? 0
    : Math.max(0.15, 0.86 * (1 - pullProgress * 0.82));
  const topBarOpacity = pullState.dismissing ? 0 : Math.max(0, 1 - pullProgress * 1.8);
  const pullScale = pullState.dismissing ? 0.72 : Math.max(0.55, 1 - pullProgress * 0.35);
  const pullTranslateY = pullState.dismissing ? pullY + 120 : pullY;
  const imageOpacity = pullState.dismissing ? 0 : Math.max(0.35, 1 - pullProgress * 0.55);
  const pullTransition = pullState.dragging
    ? 'none'
    : pullState.dismissing
      ? `transform ${PULL_DISMISS_ANIM_MS}ms cubic-bezier(0.2, 0, 0, 1), opacity ${PULL_DISMISS_ANIM_MS}ms ease`
      : pullState.snappingBack
        ? `transform ${PULL_SNAP_BACK_ANIM_MS}ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${PULL_SNAP_BACK_ANIM_MS}ms ease`
        : undefined;
  const backdropTransition = pullState.dragging
    ? 'none'
    : pullState.dismissing
      ? `background-color ${PULL_DISMISS_ANIM_MS}ms ease`
      : pullState.snappingBack
        ? `background-color ${PULL_SNAP_BACK_ANIM_MS}ms ease`
        : undefined;

  const isCompactViewport = viewportSize.w < 540;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={titleText}
      className="m-lightbox-enter"
      data-pull-state={
        pullState.dismissing
          ? 'dismissing'
          : pullState.dragging
            ? 'dragging'
            : pullState.snappingBack
              ? 'snapping-back'
              : 'idle'
      }
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1100,
        backgroundColor: `color-mix(in srgb, var(--lightbox-backdrop) ${Math.round(backdropAlpha * 100)}%, transparent)`,
        backdropFilter: 'blur(10px)',
        WebkitBackdropFilter: 'blur(10px)',
        display: 'flex',
        flexDirection: 'column',
        paddingBottom: 'var(--mobile-safe-bottom, env(safe-area-inset-bottom))',
        color: 'var(--lightbox-fg)',
        transition: backdropTransition,
      }}
    >
      {/* Top Floating Control Bar */}
      <div
        style={{
          minHeight: 'calc(54px + var(--mobile-safe-top, env(safe-area-inset-top)))',
          flexShrink: 0,
          padding: isCompactViewport
            ? 'var(--mobile-safe-top, env(safe-area-inset-top)) 12px 0'
            : 'var(--mobile-safe-top, env(safe-area-inset-top)) 16px 0',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: isCompactViewport ? 8 : 12,
          borderBottom: '1px solid var(--lightbox-border-subtle)',
          backgroundColor: 'var(--lightbox-bar-bg)',
          zIndex: 2,
          opacity: topBarOpacity,
          transition: pullState.dragging ? 'none' : 'opacity 200ms ease',
        }}
      >
        {/* Left: Filename + Dimensions */}
        <div
          style={{
            display: 'flex',
            alignItems: 'baseline',
            gap: isCompactViewport ? 6 : 10,
            minWidth: 0,
            flex: 1,
          }}
        >
          <span
            style={{
              fontSize: 13.5,
              fontWeight: 600,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {titleText}
          </span>
          {!isCompactViewport && naturalSize.w > 0 && naturalSize.h > 0 && (
            <span
              className="font-mono tabular-nums"
              style={{ fontSize: 11.5, color: 'var(--lightbox-fg-dim)', flexShrink: 0 }}
            >
              {naturalSize.w} × {naturalSize.h}
            </span>
          )}
        </div>

        {/* Center: Zoom Controls (`-`, `%`, `+`, `Fit` / `1:1`) */}
        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: isCompactViewport ? 2 : 3,
            padding: isCompactViewport ? 2 : 3,
            borderRadius: 'var(--radius-xl)',
            backgroundColor: 'var(--lightbox-surface)',
            border: '1px solid var(--lightbox-border)',
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            onClick={() => handleZoomStep(-1)}
            disabled={!layout.canZoomOut}
            title={t(lang, 'imageZoomOut')}
            aria-label={t(lang, 'imageZoomOut')}
            style={{
              width: 28,
              height: 26,
              borderRadius: 'var(--radius-md)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: layout.canZoomOut ? 'var(--lightbox-fg)' : 'var(--lightbox-fg-disabled)',
            }}
          >
            <ZoomOutIcon size={15} />
          </button>

          <button
            type="button"
            onClick={handleToggleFitActual}
            title={layout.isFit ? t(lang, 'imageZoomActual') : t(lang, 'imageZoomFit')}
            className="font-mono tabular-nums"
            style={{
              minWidth: isCompactViewport ? 44 : 52,
              height: 26,
              padding: '0 5px',
              borderRadius: 'var(--radius-md)',
              fontSize: 12,
              fontWeight: 500,
              color: 'var(--lightbox-fg)',
              textAlign: 'center',
            }}
          >
            {layout.percent}%
          </button>

          <button
            type="button"
            onClick={() => handleZoomStep(1)}
            disabled={!layout.canZoomIn}
            title={t(lang, 'imageZoomIn')}
            aria-label={t(lang, 'imageZoomIn')}
            style={{
              width: 28,
              height: 26,
              borderRadius: 'var(--radius-md)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: layout.canZoomIn ? 'var(--lightbox-fg)' : 'var(--lightbox-fg-disabled)',
            }}
          >
            <ZoomInIcon size={15} />
          </button>

          {!isCompactViewport && (
            <>
              <div
                style={{
                  width: 1,
                  height: 16,
                  backgroundColor: 'var(--lightbox-divider)',
                  margin: '0 2px',
                }}
              />

              <button
                type="button"
                onClick={handleSetFit}
                title={t(lang, 'imageZoomFit')}
                style={{
                  height: 26,
                  padding: '0 8px',
                  borderRadius: 'var(--radius-md)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  fontSize: 12,
                  fontWeight: layout.isFit ? 600 : 400,
                  backgroundColor: layout.isFit ? 'var(--lightbox-surface-active)' : 'transparent',
                  color: layout.isFit ? 'var(--lightbox-fg-active)' : 'var(--lightbox-fg-muted)',
                }}
              >
                <FitIcon size={13} />
                <span>Fit</span>
              </button>

              <button
                type="button"
                onClick={handleSetActual}
                title={t(lang, 'imageZoomActual')}
                className="font-mono"
                style={{
                  height: 26,
                  padding: '0 8px',
                  borderRadius: 'var(--radius-md)',
                  fontSize: 12,
                  fontWeight: layout.isActual ? 600 : 400,
                  backgroundColor: layout.isActual ? 'var(--lightbox-surface-active)' : 'transparent',
                  color: layout.isActual ? 'var(--lightbox-fg-active)' : 'var(--lightbox-fg-muted)',
                }}
              >
                1:1
              </button>
            </>
          )}
        </div>

        {/* Right: Open in System Preview + Reveal in Finder + Close */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 8,
            flex: isCompactViewport ? '0 0 auto' : 1,
          }}
        >
          {canOpenInPreview && (
            <>
              <button
                type="button"
                onClick={() => void tauriBridge.openInSystem(systemPath)}
                style={{
                  height: 30,
                  padding: '0 11px',
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'var(--lightbox-surface-hover)',
                  border: '1px solid var(--lightbox-border)',
                  color: 'var(--lightbox-fg)',
                  fontSize: 12.5,
                  fontWeight: 500,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  whiteSpace: 'nowrap',
                }}
              >
                <ExternalOpenIcon size={13.5} />
                <span>{zh ? '在系统预览中打开' : 'Open in Preview'}</span>
              </button>

              <button
                type="button"
                onClick={() => void tauriBridge.revealInFinder(systemPath)}
                title={zh ? '在访达中显示' : 'Reveal in Finder'}
                aria-label={zh ? '在访达中显示' : 'Reveal in Finder'}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'var(--lightbox-surface)',
                  color: 'var(--lightbox-fg-strong)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <FolderRevealIcon size={14} />
              </button>
            </>
          )}

          <button
            type="button"
            onClick={handleClose}
            title={zh ? '关闭 (Esc)' : 'Close (Esc)'}
            aria-label={zh ? '关闭' : 'Close'}
            style={{
              width: 32,
              height: 32,
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'var(--lightbox-surface)',
              color: 'var(--lightbox-fg)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <CloseIcon size={16} />
          </button>
        </div>
      </div>

      {/* 2D Pan / Scrollable Canvas */}
      <div
        ref={viewportRef}
        data-lightbox-backdrop="true"
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={stopDragging}
        onMouseLeave={stopDragging}
        onClick={handleCanvasClick}
        style={{
          flex: 1,
          minHeight: 0,
          overflow: layout.scrollable ? 'auto' : 'hidden',
          cursor: layout.scrollable ? (isDragging ? 'grabbing' : 'grab') : 'zoom-out',
          position: 'relative',
          touchAction: layout.scrollable ? 'pan-x pan-y' : 'none',
          WebkitOverflowScrolling: 'touch',
        }}
      >
        <div
          data-lightbox-backdrop="true"
          style={{
            width: layout.canvasWidth,
            height: layout.canvasHeight,
            paddingLeft: layout.padLeft,
            paddingTop: layout.padTop,
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'flex-start',
          }}
        >
          {loadFailed ? (
            <div
              style={{
                margin: 'auto',
                padding: '16px 22px',
                borderRadius: 'var(--radius-card)',
                backgroundColor: 'var(--lightbox-surface)',
                border: '1px solid var(--lightbox-border)',
                color: 'var(--lightbox-fg-strong)',
                fontSize: 13,
                textAlign: 'center',
              }}
            >
              {zh ? '无法加载图片预览' : 'Could not load image preview'}
              {loadError && (
                <div style={{ marginTop: 6, fontSize: 12, opacity: 0.82 }}>
                  {loadError}
                </div>
              )}
              {systemPath && (
                <div className="font-mono" style={{ marginTop: 6, fontSize: 11.5, opacity: 0.65 }}>
                  {systemPath}
                </div>
              )}
            </div>
          ) : resolvedSrc ? (
            <img
              src={resolvedSrc}
              alt={titleText}
              className={pullActive ? undefined : 'm-lightbox-img-enter'}
              draggable={false}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
                }
              }}
              onError={handleImageError}
              onDoubleClick={handleImageDoubleClick}
              style={{
                width: naturalSize.w > 0 ? layout.width : undefined,
                height: naturalSize.h > 0 ? layout.height : undefined,
                maxWidth: naturalSize.w > 0 ? 'none' : viewportSize.w - 48,
                maxHeight: naturalSize.h > 0 ? 'none' : viewportSize.h - 48,
                borderRadius: 'var(--radius-md)',
                boxShadow: 'var(--lightbox-shadow)',
                userSelect: 'none',
                WebkitUserSelect: 'none',
                cursor: layout.scrollable ? (isDragging ? 'grabbing' : 'grab') : 'zoom-out',
                display: 'block',
                transform: pullActive
                  ? `translate3d(${pullState.x}px, ${pullTranslateY}px, 0) scale(${pullScale})`
                  : undefined,
                opacity: pullActive ? imageOpacity : 1,
                transition: pullTransition,
                willChange: pullActive ? 'transform, opacity' : undefined,
              }}
            />
          ) : (
            <div
              style={{
                margin: 'auto',
                fontSize: 13,
                color: 'var(--lightbox-fg-dim)',
              }}
            >
              {zh ? '正在加载图片…' : 'Loading image…'}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default ImageLightboxModal;
