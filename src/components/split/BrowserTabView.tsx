import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  Globe,
  Minus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCw,
  SquareMousePointer,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type {
  WorkbenchBoundsRect,
  WorkbenchConsoleEntry,
  WorkbenchFramePayload,
  WorkbenchNativeCapabilities,
} from '../../bridge/types';
import {
  BROWSER_ZOOM_MAX,
  BROWSER_ZOOM_MIN,
  type BrowserShortcutAction,
  type BrowserViewportPreset,
  type BrowserZoomMode,
  type SideTab,
  clampBrowserZoom,
  computeEffectiveViewportLayout,
  extractZoomOriginKey,
  formatZoomPercent,
  matchBrowserShortcutKeyEvent,
  readBrowserZoomForUrl,
  saveBrowserZoomForUrl,
  splitDisplayUrl,
  stepBrowserZoom,
  t,
  terminalFor,
  updateSideTab,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { useHasOverlayBlocker, useOverlayBlocker } from '../ui/OverlayRegistry';
import { WorkbenchAnnotator } from './WorkbenchAnnotator';
import { WorkbenchMirrorView } from './WorkbenchMirrorView';
import styles from './BrowserTabView.module.css';

export interface BrowserTabViewProps {
  tab: SideTab;
  panelVisible?: boolean;
}

const LOCAL_DEV_PRESETS = [
  { label: 'localhost:5173', url: 'http://localhost:5173' },
  { label: 'localhost:3000', url: 'http://localhost:3000' },
  { label: 'localhost:8080', url: 'http://localhost:8080' },
  { label: 'localhost:4000', url: 'http://localhost:4000' },
];

export function isSafeIframeSrc(raw: string): boolean {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;
  if (/^(?:javascript|vbscript|file|cmd):/i.test(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^dudu-wb:\/\/localhost\/session\/[^/?#]+/i.test(trimmed)) return true;
  if (/^about:blank$/i.test(trimmed) || /^data:text\/html/i.test(trimmed)) return true;
  return false;
}

export function resolveIframeSrc(currentUrl: string, previewUrl?: string | null): string {
  const cleanUrl = String(currentUrl ?? '').trim();
  const cleanPreview = String(previewUrl ?? '').trim();
  if (/^file:/i.test(cleanUrl)) {
    return isSafeIframeSrc(cleanPreview) ? cleanPreview : '';
  }
  return isSafeIframeSrc(cleanUrl) ? cleanUrl : '';
}

export function normalizeBrowserUrl(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (/[\r\n\0]/.test(trimmed)) return '';
  if (/^(?:javascript|vbscript|file|cmd):/i.test(trimmed)) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^dudu-wb:\/\/localhost\/session\/[^/?#]+/i.test(trimmed)) return trimmed;
  if (/^about:blank$/i.test(trimmed) || /^data:text\/html/i.test(trimmed)) return trimmed;
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed) &&
    !/^:\d+/.test(trimmed) &&
    !/^localhost:\d+/i.test(trimmed)
  ) {
    // Reject arbitrary unknown URI schemes while allowing `host:port` patterns
    if (!/^[a-z0-9.-]+:\d+(?:\/|$)/i.test(trimmed)) {
      return '';
    }
  }
  if (/^:\d+/.test(trimmed)) return `http://localhost${trimmed}`;
  if (
    /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i.test(trimmed) ||
    /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/|$)/.test(trimmed)
  ) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

function readInitialHistory(tab: SideTab): { history: string[]; historyIdx: number } {
  const rawList = Array.isArray(tab.payload?.history)
    ? tab.payload!.history.filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
    : [];
  const rawIdx = typeof tab.payload?.historyIdx === 'number' ? tab.payload.historyIdx : -1;
  if (rawList.length > 0) {
    const clamped = Math.max(
      0,
      Math.min(rawList.length - 1, rawIdx >= 0 ? rawIdx : rawList.length - 1),
    );
    return { history: rawList, historyIdx: clamped };
  }
  const initialUrl = typeof tab.payload?.url === 'string' ? tab.payload.url : '';
  return initialUrl ? { history: [initialUrl], historyIdx: 0 } : { history: [], historyIdx: -1 };
}

function boundsEqual(a: WorkbenchBoundsRect | null, b: WorkbenchBoundsRect | null): boolean {
  if (!a || !b) return a === b;
  return (
    Math.round(a.x) === Math.round(b.x) &&
    Math.round(a.y) === Math.round(b.y) &&
    Math.round(a.width) === Math.round(b.width) &&
    Math.round(a.height) === Math.round(b.height)
  );
}

export function BrowserTabView({ tab, panelVisible = true }: BrowserTabViewProps) {
  const {
    lang,
    appZoom,
    activePm,
    activeWorkbenchScope,
    terminals,
    dispatchSidePanel,
    workbenchLeaseBySession,
  } = useApp();
  const zh = lang === 'zh';

  const initialState = readInitialHistory(tab);
  const [history, setHistory] = useState<string[]>(initialState.history);
  const [historyIdx, setHistoryIdx] = useState<number>(initialState.historyIdx);
  const currentUrl = historyIdx >= 0 ? history[historyIdx] ?? '' : '';

  const initialExternalEpoch =
    typeof tab.payload?.epoch === 'number' ? tab.payload.epoch : 0;
  const initialExternalReloadNonce =
    typeof tab.payload?.reloadNonce === 'number' ? tab.payload.reloadNonce : 0;

  const initialStoredZoom = readBrowserZoomForUrl(currentUrl);
  const [zoomMode, setZoomMode] = useState<BrowserZoomMode>(initialStoredZoom.mode);
  const [manualZoom, setManualZoom] = useState<number>(initialStoredZoom.zoom);
  const [viewportPreset, setViewportPreset] = useState<BrowserViewportPreset>(
    initialStoredZoom.viewport,
  );
  const [containerWidth, setContainerWidth] = useState<number>(0);

  const [addressInput, setAddressInput] = useState<string>(currentUrl);
  const [urlFocused, setUrlFocused] = useState<boolean>(false);
  const [reloadNonce, setReloadNonce] = useState<number>(initialExternalReloadNonce);
  const [loading, setLoading] = useState<boolean>(Boolean(currentUrl));
  const [urlError, setUrlError] = useState<string>('');
  const [nativeCaps, setNativeCaps] = useState<WorkbenchNativeCapabilities | null>(null);
  const [assignedSessionId, setAssignedSessionId] = useState<string | undefined>(() =>
    typeof tab.payload?.sessionId === 'string' && tab.payload.sessionId.trim()
      ? tab.payload.sessionId.trim()
      : undefined,
  );
  const [frozenPreview, setFrozenPreview] = useState<string | null>(null);
  const [annotating, setAnnotating] = useState<boolean>(false);
  const [annotateFrame, setAnnotateFrame] = useState<WorkbenchFramePayload | null>(null);
  const [capturingAnnotate, setCapturingAnnotate] = useState<boolean>(false);
  const [annotateError, setAnnotateError] = useState<string>('');
  const [zoomPopoverOpen, setZoomPopoverOpen] = useState<boolean>(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState<boolean>(false);
  const [copiedUrl, setCopiedUrl] = useState<boolean>(false);
  const [consoleOpen, setConsoleOpen] = useState<boolean>(false);
  const [consoleLoading, setConsoleLoading] = useState<boolean>(false);
  const [consoleEntries, setConsoleEntries] = useState<WorkbenchConsoleEntry[]>([]);
  const [docHidden, setDocHidden] = useState<boolean>(
    () => typeof document !== 'undefined' && document.hidden,
  );
  const [viewportRect, setViewportRect] = useState<WorkbenchBoundsRect | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const viewportHostRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const zoomPopoverRef = useRef<HTMLDivElement | null>(null);
  const zoomTriggerRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null);
  const browserFocusedRef = useRef<boolean>(false);
  const lastAppliedZoomRef = useRef<number | null>(null);
  const lastOriginKeyRef = useRef<string>(extractZoomOriginKey(currentUrl));

  const lastSyncRef = useRef<{
    sid: string;
    url: string;
    previewUrl: string;
    bounds: WorkbenchBoundsRect | null;
    visible: boolean;
    zoom: number;
  } | null>(null);
  const humanNavFlagRef = useRef<boolean>(false);
  const wasNativeVisibleRef = useRef<boolean>(false);
  const latestSyncSeqRef = useRef<number>(0);
  const overlayActiveRef = useRef<boolean>(false);
  const shouldShowNativeRef = useRef<boolean>(false);
  const unmountedRef = useRef<boolean>(false);

  const hasLocalPopover = zoomPopoverOpen || moreMenuOpen || consoleOpen;
  useOverlayBlocker(hasLocalPopover, 'browser-topbar-popover');
  const hasOverlayBlocker = useHasOverlayBlocker();

  const lastExternalSyncRef = useRef<{ url: string; epoch: number; reloadNonce: number }>({
    url: currentUrl,
    epoch: initialExternalEpoch,
    reloadNonce: initialExternalReloadNonce,
  });

  const externalUrl = typeof tab.payload?.url === 'string' ? tab.payload.url : '';
  const externalPreviewUrl =
    typeof tab.payload?.previewUrl === 'string' ? tab.payload.previewUrl : '';
  const externalEpoch = typeof tab.payload?.epoch === 'number' ? tab.payload.epoch : 0;
  const externalReloadNonce =
    typeof tab.payload?.reloadNonce === 'number' ? tab.payload.reloadNonce : 0;
  const payloadSessionId =
    typeof tab.payload?.sessionId === 'string' && tab.payload.sessionId.trim()
      ? tab.payload.sessionId.trim()
      : undefined;
  const sessionId = payloadSessionId ?? assignedSessionId;
  const effectivePm =
    activeWorkbenchScope?.kind === 'quick' ? activeWorkbenchScope.linkedPm : activePm;
  const projectSlug =
    effectivePm?.slug ??
    effectivePm?.project ??
    effectivePm?.name ??
    (activeWorkbenchScope?.kind === 'quick' ? `quick:${activeWorkbenchScope.quickId}` : null);
  const pmTerm = useMemo(
    () =>
      effectivePm
        ? terminalFor({ ...effectivePm, type: 'pm' }, terminals, effectivePm.machine) ?? null
        : null,
    [effectivePm, terminals],
  );

  const isMirrorMode =
    tauriBridge.isRemoteModeActive() || tauriBridge.isIosOrMobilePlatform();

  const iframeSrc = resolveIframeSrc(currentUrl, externalPreviewUrl);
  const nativeSupported =
    Boolean(nativeCaps?.supported) &&
    tauriBridge.isTauri() &&
    !tauriBridge.isRemoteModeActive() &&
    !tauriBridge.isIosOrMobilePlatform();
  const useNativeViewport =
    !isMirrorMode && nativeSupported && Boolean(currentUrl) && Boolean(iframeSrc);

  const leaseState = sessionId ? workbenchLeaseBySession[sessionId] ?? null : null;
  const activeLease =
    leaseState && (leaseState.holder === 'agent' || leaseState.holder === 'human')
      ? leaseState
      : null;

  const viewportLayout = useMemo(
    () =>
      computeEffectiveViewportLayout({
        mode: zoomMode,
        manualZoom,
        viewport: viewportPreset,
        containerWidth,
      }),
    [zoomMode, manualZoom, viewportPreset, containerWidth],
  );
  const effectiveZoom = viewportLayout.effectiveZoom;
  const zoomLabel = formatZoomPercent(effectiveZoom);
  const isZoomModified =
    zoomMode === 'fit' ||
    Math.abs(effectiveZoom - 1.0) >= 0.005 ||
    viewportPreset !== 'auto';
  const displayUrl = useMemo(() => splitDisplayUrl(currentUrl), [currentUrl]);

  // Reload per-origin zoom & viewport preference whenever origin changes.
  useEffect(() => {
    const nextOrigin = extractZoomOriginKey(currentUrl);
    if (nextOrigin === lastOriginKeyRef.current) return;
    lastOriginKeyRef.current = nextOrigin;
    const stored = readBrowserZoomForUrl(currentUrl);
    setZoomMode(stored.mode);
    setManualZoom(stored.zoom);
    setViewportPreset(stored.viewport);
  }, [currentUrl]);

  // Track outer viewport host width for Fit scaling and responsive 1280/390 viewport calculations.
  useEffect(() => {
    const host = viewportHostRef.current;
    if (!host) return;
    const measureHost = () => {
      const node = viewportHostRef.current;
      if (!node) return;
      const w = Math.round(node.getBoundingClientRect().width);
      if (w > 0) {
        setContainerWidth((prev) => (prev === w ? prev : w));
      }
    };
    measureHost();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measureHost);
      ro.observe(host);
    }
    window.addEventListener('resize', measureHost);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measureHost);
    };
  }, [currentUrl, annotating, panelVisible]);

  // Probe desktop native child WKWebView capabilities once (gracefully returns false on Web/iOS/remote).
  useEffect(() => {
    let cancelled = false;
    if (
      !tauriBridge.isTauri() ||
      tauriBridge.isRemoteModeActive() ||
      tauriBridge.isIosOrMobilePlatform()
    ) {
      setNativeCaps(null);
      return;
    }
    void tauriBridge.workbenchNativeCapabilities().then((caps) => {
      if (!cancelled) setNativeCaps(caps);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Track document visibility so minimized/backgrounded windows hide native child views cleanly.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVis = () => setDocHidden(document.hidden);
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  // Sync external WPP Layer 1 navigate / reload intents into local address bar & history.
  useEffect(() => {
    const prev = lastExternalSyncRef.current;
    const epochAdvanced = externalEpoch > prev.epoch;
    const reloadAdvanced = externalReloadNonce > prev.reloadNonce;
    if (!epochAdvanced && !reloadAdvanced) {
      return;
    }

    lastExternalSyncRef.current = {
      url: externalUrl,
      epoch: externalEpoch,
      reloadNonce: externalReloadNonce,
    };

    if (externalUrl && (epochAdvanced || externalUrl !== prev.url)) {
      const normalized = normalizeBrowserUrl(externalUrl) || externalUrl;
      humanNavFlagRef.current = false;
      setHistory((prevHist) => {
        const sliced = historyIdx >= 0 ? prevHist.slice(0, historyIdx + 1) : [];
        if (sliced[sliced.length - 1] === normalized) {
          return sliced;
        }
        const nextHist = [...sliced, normalized];
        setHistoryIdx(nextHist.length - 1);
        return nextHist;
      });
      setAddressInput(normalized);
      setUrlError('');
      setFrozenPreview(null);
      setLoading(true);
    }

    if (reloadAdvanced) {
      setReloadNonce((n) => Math.max(n + 1, externalReloadNonce));
      setLoading(true);
    }
  }, [externalUrl, externalEpoch, externalReloadNonce, historyIdx]);

  // Measure native viewport placeholder rect with ResizeObserver + window resize + rAF throttling.
  const nativePlaceholderMounted = useNativeViewport && !annotating;
  useEffect(() => {
    if (!nativePlaceholderMounted) {
      if (!useNativeViewport) setViewportRect(null);
      return;
    }
    const el = viewportRef.current;
    if (!el) return;

    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const node = viewportRef.current;
      if (!node) return;
      const r = node.getBoundingClientRect();
      // Native child WKWebView bounds are in unzoomed window logical points, while
      // getBoundingClientRect() returns CSS pixels scaled by main WebView pageZoom.
      const scale = Number.isFinite(appZoom) && appZoom > 0 ? appZoom : 1;
      const next: WorkbenchBoundsRect = {
        x: Math.round(r.left * scale),
        y: Math.round(r.top * scale),
        width: Math.round(r.width * scale),
        height: Math.round(r.height * scale),
      };
      setViewportRect((prev) => (boundsEqual(prev, next) ? prev : next));
    };

    const schedule = () => {
      if (rafId) return;
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        rafId = window.requestAnimationFrame(measure);
      } else {
        measure();
      }
    };

    measure();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(schedule);
      ro.observe(el);
    }
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);

    return () => {
      if (rafId && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
      ro?.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
    };
  }, [nativePlaceholderMounted, useNativeViewport, panelVisible, viewportPreset, viewportLayout.frameWidthPx, appZoom]);

  const latestSessionIdRef = useRef<string | undefined>(sessionId);
  latestSessionIdRef.current = sessionId;
  const latestNativeRef = useRef<boolean>(nativeSupported);
  latestNativeRef.current = nativeSupported;

  const hasValidViewportBounds =
    viewportRect !== null && viewportRect.width >= 2 && viewportRect.height >= 2;
  const shouldShowNative =
    useNativeViewport &&
    panelVisible &&
    !hasOverlayBlocker &&
    !docHidden &&
    !annotating &&
    hasValidViewportBounds;
  overlayActiveRef.current = hasOverlayBlocker || annotating;
  shouldShowNativeRef.current = shouldShowNative;

  const latestZoomRef = useRef<number>(effectiveZoom);
  latestZoomRef.current = effectiveZoom;

  // Synchronize native child WKWebView bounds, URL, and airspace-safe visibility.
  useEffect(() => {
    if (!useNativeViewport) {
      lastSyncRef.current = null;
      if (wasNativeVisibleRef.current) {
        wasNativeVisibleRef.current = false;
        const seq = tauriBridge.nextWorkbenchNativeSyncSeq();
        latestSyncSeqRef.current = seq;
        if (sessionId) {
          void tauriBridge.workbenchNativeHide(sessionId, seq);
        } else {
          void tauriBridge.workbenchNativeHideAll(seq);
        }
      }
      return;
    }

    if (!shouldShowNative) {
      wasNativeVisibleRef.current = false;
      lastSyncRef.current = null;
      // Preserve any cached `frozenPreview` frame as an underlay so popovers never flash black,
      // while hiding the native child WKWebView immediately (never awaiting async screenshots).
      const seq = tauriBridge.nextWorkbenchNativeSyncSeq();
      latestSyncSeqRef.current = seq;
      if (sessionId) {
        void tauriBridge.workbenchNativeHide(sessionId, seq);
      } else if (hasOverlayBlocker || annotating || !panelVisible || docHidden) {
        void tauriBridge.workbenchNativeHideAll(seq);
      }
      return;
    }

    if (!viewportRect) return;
    const effectiveUrl = currentUrl;
    const prev = lastSyncRef.current;
    const unchanged =
      prev !== null &&
      prev.sid === (sessionId ?? '') &&
      prev.url === effectiveUrl &&
      prev.previewUrl === externalPreviewUrl &&
      prev.visible === true &&
      boundsEqual(prev.bounds, viewportRect);

    if (unchanged && wasNativeVisibleRef.current) {
      return;
    }

    wasNativeVisibleRef.current = true;
    const zoomForSync = latestZoomRef.current;
    lastSyncRef.current = {
      sid: sessionId ?? '',
      url: effectiveUrl,
      previewUrl: externalPreviewUrl,
      bounds: viewportRect,
      visible: true,
      zoom: zoomForSync,
    };
    setFrozenPreview(null);

    const seq = tauriBridge.nextWorkbenchNativeSyncSeq();
    latestSyncSeqRef.current = seq;
    let cancelled = false;
    void tauriBridge
      .workbenchNativeSync({
        sessionId: sessionId ?? null,
        url: effectiveUrl,
        previewUrl: externalPreviewUrl || null,
        projectSlug,
        title: tab.title,
        bounds: viewportRect,
        visible: true,
        humanInitiated: humanNavFlagRef.current,
        syncSeq: seq,
        zoom: zoomForSync,
      })
      .then((res) => {
        if (!res) {
          if (seq === latestSyncSeqRef.current) {
            wasNativeVisibleRef.current = false;
            lastSyncRef.current = null;
          }
          return;
        }
        const resolvedSid = res.sessionId;
        if (!unmountedRef.current && resolvedSid && resolvedSid !== latestSessionIdRef.current) {
          latestSessionIdRef.current = resolvedSid;
          setAssignedSessionId(resolvedSid);
          dispatchSidePanel((prevPanel) => {
            const curTab = prevPanel.tabs.find((tb) => tb.key === tab.key);
            if (!curTab) return prevPanel;
            return updateSideTab(prevPanel, tab.key, {
              payload: {
                ...(curTab.payload || tab.payload || {}),
                sessionId: resolvedSid,
              },
            });
          });
        }
        if (unmountedRef.current || overlayActiveRef.current || !shouldShowNativeRef.current) {
          wasNativeVisibleRef.current = false;
          lastSyncRef.current = null;
          if (resolvedSid) {
            const hideSeq = tauriBridge.nextWorkbenchNativeSyncSeq();
            latestSyncSeqRef.current = hideSeq;
            void tauriBridge.workbenchNativeHide(resolvedSid, hideSeq);
          }
          return;
        }
        if (cancelled || seq !== latestSyncSeqRef.current) return;
        lastSyncRef.current = {
          sid: resolvedSid,
          url: effectiveUrl,
          previewUrl: externalPreviewUrl,
          bounds: viewportRect,
          visible: true,
          zoom: latestZoomRef.current,
        };
      });

    return () => {
      cancelled = true;
    };
  }, [
    useNativeViewport,
    shouldShowNative,
    panelVisible,
    hasOverlayBlocker,
    annotating,
    docHidden,
    viewportRect,
    sessionId,
    currentUrl,
    externalPreviewUrl,
    projectSlug,
    tab.key,
    tab.title,
    tab.payload,
    dispatchSidePanel,
  ]);

  // Apply incremental native WKWebView zoom immediately when zoom changes while view is mounted.
  useEffect(() => {
    if (!useNativeViewport || !sessionId) return;
    if (lastAppliedZoomRef.current !== null && Math.abs(lastAppliedZoomRef.current - effectiveZoom) < 0.001) {
      return;
    }
    lastAppliedZoomRef.current = effectiveZoom;
    void tauriBridge.workbenchNativeSetZoom(sessionId, effectiveZoom);
  }, [useNativeViewport, sessionId, effectiveZoom]);

  // Hide native child WKWebView cleanly when this tab unmounts (tab switch / project switch).
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (latestNativeRef.current) {
        const hadPendingOrVisible = wasNativeVisibleRef.current || latestSyncSeqRef.current > 0;
        wasNativeVisibleRef.current = false;
        const seq = tauriBridge.nextWorkbenchNativeSyncSeq();
        latestSyncSeqRef.current = seq;
        if (latestSessionIdRef.current) {
          void tauriBridge.workbenchNativeHide(latestSessionIdRef.current, seq);
        } else if (hadPendingOrVisible) {
          void tauriBridge.workbenchNativeHideAll(seq);
        }
      }
    };
  }, []);

  const persistHistory = useCallback(
    (nextHistory: string[], nextIdx: number) => {
      const nextUrl = nextIdx >= 0 ? nextHistory[nextIdx] ?? '' : '';
      dispatchSidePanel((prev) => {
        const curTab = prev.tabs.find((tb) => tb.key === tab.key);
        return updateSideTab(prev, tab.key, {
          payload: {
            ...(curTab?.payload || tab.payload || {}),
            url: nextUrl,
            history: nextHistory,
            historyIdx: nextIdx,
          },
        });
      });
    },
    [dispatchSidePanel, tab.key, tab.payload],
  );

  // Stop topbar progress hairline even if an embedded site hangs indefinitely
  useEffect(() => {
    if (!loading || !currentUrl) return;
    const timer = window.setTimeout(() => {
      setLoading(false);
    }, 6000);
    return () => window.clearTimeout(timer);
  }, [loading, currentUrl, reloadNonce]);

  // Listen to real native WKWebView page navigation/load events for accurate 1px progress line.
  useEffect(() => {
    if (!sessionId || typeof window === 'undefined') return;
    const onPageEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionId?: string; type?: string; url?: string }>).detail;
      if (!detail || detail.sessionId !== sessionId) return;
      if (detail.type === 'navigate') {
        setLoading(true);
      } else if (detail.type === 'load') {
        setLoading(false);
      }
      if (detail.url && detail.url !== 'about:blank' && !detail.url.startsWith('dudu-wb://')) {
        setAddressInput((prev) => (urlFocused ? prev : detail.url || prev));
      }
    };
    window.addEventListener('dudu:workbench-page-event', onPageEvent);
    return () => window.removeEventListener('dudu:workbench-page-event', onPageEvent);
  }, [sessionId, urlFocused]);

  const applyZoomPreference = useCallback(
    (nextMode: BrowserZoomMode, nextManualZoom: number, nextViewport?: BrowserViewportPreset) => {
      const clamped = clampBrowserZoom(nextManualZoom);
      setZoomMode(nextMode);
      setManualZoom(clamped);
      if (nextViewport !== undefined) {
        setViewportPreset(nextViewport);
      }
      if (currentUrl) {
        saveBrowserZoomForUrl(currentUrl, {
          mode: nextMode,
          zoom: clamped,
          ...(nextViewport !== undefined ? { viewport: nextViewport } : {}),
        });
      }
    },
    [currentUrl],
  );

  const handleZoomIn = useCallback(() => {
    const next = stepBrowserZoom(effectiveZoom, 'in');
    applyZoomPreference('manual', next);
  }, [effectiveZoom, applyZoomPreference]);

  const handleZoomOut = useCallback(() => {
    const next = stepBrowserZoom(effectiveZoom, 'out');
    applyZoomPreference('manual', next);
  }, [effectiveZoom, applyZoomPreference]);

  const handleZoomReset = useCallback(() => {
    applyZoomPreference('manual', 1.0);
  }, [applyZoomPreference]);

  const handleToggleFit = useCallback(() => {
    if (zoomMode === 'fit') {
      applyZoomPreference('manual', 1.0);
    } else {
      applyZoomPreference('fit', effectiveZoom);
    }
  }, [zoomMode, effectiveZoom, applyZoomPreference]);

  const handleSelectViewport = useCallback(
    (preset: BrowserViewportPreset) => {
      if (preset === '1280') {
        applyZoomPreference('fit', manualZoom, '1280');
      } else if (preset === '390') {
        applyZoomPreference('manual', 1.0, '390');
      } else {
        applyZoomPreference(zoomMode === 'fit' && viewportPreset === '1280' ? 'manual' : zoomMode, manualZoom, 'auto');
      }
    },
    [applyZoomPreference, manualZoom, zoomMode, viewportPreset],
  );

  const navigateTo = useCallback(
    (rawUrl: string) => {
      const normalized = normalizeBrowserUrl(rawUrl);
      if (!normalized) {
        if (rawUrl.trim()) {
          setUrlError(
            zh
              ? '仅支持 http:// 或 https:// 网址。'
              : 'Only http:// and https:// URLs are supported.',
          );
        }
        return;
      }
      humanNavFlagRef.current = true;
      setUrlError('');
      setAddressInput(normalized);
      setFrozenPreview(null);
      setLoading(true);
      setZoomPopoverOpen(false);
      setMoreMenuOpen(false);

      const sliced = historyIdx >= 0 ? history.slice(0, historyIdx + 1) : [];
      if (sliced[sliced.length - 1] === normalized) {
        setReloadNonce((n) => n + 1);
        persistHistory(sliced, sliced.length - 1);
        if (nativeSupported && sessionId) {
          void tauriBridge.workbenchNativeReload(sessionId, false);
        }
        return;
      }
      const nextHistory = [...sliced, normalized];
      const nextIdx = nextHistory.length - 1;
      setHistory(nextHistory);
      setHistoryIdx(nextIdx);
      persistHistory(nextHistory, nextIdx);
      if (nativeSupported && sessionId) {
        void tauriBridge.workbenchNativeNavigate(sessionId, normalized, projectSlug);
      }
    },
    [history, historyIdx, persistHistory, zh, nativeSupported, sessionId, projectSlug],
  );

  const canGoBack = historyIdx > 0;
  const canGoForward = historyIdx >= 0 && historyIdx < history.length - 1;

  const handleBack = useCallback(() => {
    if (!canGoBack) return;
    humanNavFlagRef.current = true;
    const nextIdx = historyIdx - 1;
    const url = history[nextIdx];
    setHistoryIdx(nextIdx);
    setAddressInput(url);
    setUrlError('');
    setFrozenPreview(null);
    setLoading(true);
    persistHistory(history, nextIdx);
    if (nativeSupported && sessionId) {
      void tauriBridge.workbenchNativeNavigate(sessionId, url, projectSlug);
    }
  }, [canGoBack, historyIdx, history, persistHistory, nativeSupported, sessionId, projectSlug]);

  const handleForward = useCallback(() => {
    if (!canGoForward) return;
    humanNavFlagRef.current = true;
    const nextIdx = historyIdx + 1;
    const url = history[nextIdx];
    setHistoryIdx(nextIdx);
    setAddressInput(url);
    setUrlError('');
    setFrozenPreview(null);
    setLoading(true);
    persistHistory(history, nextIdx);
    if (nativeSupported && sessionId) {
      void tauriBridge.workbenchNativeNavigate(sessionId, url, projectSlug);
    }
  }, [canGoForward, historyIdx, history, persistHistory, nativeSupported, sessionId, projectSlug]);

  const handleReload = useCallback(
    (hard = false) => {
      if (!currentUrl) return;
      setReloadNonce((n) => n + 1);
      setLoading(true);
      setMoreMenuOpen(false);
      if (nativeSupported && sessionId) {
        void tauriBridge.workbenchNativeReload(sessionId, hard);
      }
    },
    [currentUrl, nativeSupported, sessionId],
  );

  const handleOpenExternal = useCallback(() => {
    const target = currentUrl || normalizeBrowserUrl(addressInput);
    if (!target) return;
    void tauriBridge.openInSystem(target);
  }, [currentUrl, addressInput]);

  const handleTakeover = useCallback(() => {
    if (!sessionId) return;
    void tauriBridge.workbenchLeaseTakeover(sessionId);
  }, [sessionId]);

  const handleReleaseLease = useCallback(() => {
    if (!sessionId) return;
    void tauriBridge.workbenchLeaseRelease(sessionId);
  }, [sessionId]);

  const handleCopyUrl = useCallback(() => {
    const target = currentUrl || addressInput.trim();
    if (!target) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(target).catch(() => {});
    }
    setCopiedUrl(true);
    window.setTimeout(() => {
      if (!unmountedRef.current) setCopiedUrl(false);
    }, 1400);
    setMoreMenuOpen(false);
  }, [currentUrl, addressInput]);

  const captureUnderlayIfNative = useCallback(() => {
    if (!useNativeViewport || !sessionId) return;
    void tauriBridge.workbenchNativeCapturePreview(sessionId).then((img) => {
      if (!unmountedRef.current && img) {
        setFrozenPreview(img);
      }
    });
  }, [useNativeViewport, sessionId]);

  const handleToggleZoomPopover = useCallback(() => {
    setMoreMenuOpen(false);
    setZoomPopoverOpen((prev) => {
      const next = !prev;
      if (next) captureUnderlayIfNative();
      return next;
    });
  }, [captureUnderlayIfNative]);

  const handleToggleMoreMenu = useCallback(() => {
    setZoomPopoverOpen(false);
    setMoreMenuOpen((prev) => {
      const next = !prev;
      if (next) captureUnderlayIfNative();
      return next;
    });
  }, [captureUnderlayIfNative]);

  const handleOpenConsole = useCallback(async () => {
    setMoreMenuOpen(false);
    captureUnderlayIfNative();
    setConsoleOpen(true);
    if (!useNativeViewport || !sessionId) {
      setConsoleEntries([]);
      return;
    }
    setConsoleLoading(true);
    try {
      const entries = await tauriBridge.workbenchNativeConsole(sessionId, 120);
      if (!unmountedRef.current) setConsoleEntries(entries);
    } finally {
      if (!unmountedRef.current) setConsoleLoading(false);
    }
  }, [captureUnderlayIfNative, useNativeViewport, sessionId]);

  const handleClearCache = useCallback(() => {
    setMoreMenuOpen(false);
    if (!currentUrl) return;
    setReloadNonce((n) => n + 1);
    setLoading(true);
    if (nativeSupported && sessionId) {
      void tauriBridge.workbenchNativeClearCache(sessionId);
    }
  }, [currentUrl, nativeSupported, sessionId]);

  const focusAddressBar = useCallback(() => {
    setZoomPopoverOpen(false);
    setMoreMenuOpen(false);
    setUrlFocused(true);
    window.setTimeout(() => {
      const input = urlInputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
    }, 0);
  }, []);

  const handleToggleAnnotate = useCallback(async () => {
    setZoomPopoverOpen(false);
    setMoreMenuOpen(false);
    setConsoleOpen(false);
    if (annotating) {
      setAnnotating(false);
      setAnnotateFrame(null);
      setAnnotateError('');
      return;
    }
    if (!sessionId || capturingAnnotate) return;
    setCapturingAnnotate(true);
    setAnnotateError('');
    try {
      const captured = await tauriBridge.workbenchCaptureFrame(sessionId, {
        refresh: true,
        includeSnapshot: true,
      });
      if (unmountedRef.current) return;
      setAnnotateFrame(captured);
      setAnnotating(true);
    } catch (err) {
      if (unmountedRef.current) return;
      setAnnotateError(
        err instanceof Error
          ? err.message
          : zh
            ? '无法截取当前页面，请稍后重试'
            : 'Unable to capture current page for annotation',
      );
    } finally {
      if (!unmountedRef.current) setCapturingAnnotate(false);
    }
  }, [annotating, sessionId, capturingAnnotate, zh]);

  const dispatchShortcutAction = useCallback(
    (action: BrowserShortcutAction) => {
      switch (action) {
        case 'zoom_in':
          handleZoomIn();
          break;
        case 'zoom_out':
          handleZoomOut();
          break;
        case 'zoom_reset':
          handleZoomReset();
          break;
        case 'zoom_fit':
          handleToggleFit();
          break;
        case 'focus_address':
          focusAddressBar();
          break;
        case 'toggle_annotate':
          if (useNativeViewport && sessionId) {
            void handleToggleAnnotate();
          }
          break;
        case 'reload':
          handleReload(false);
          break;
        case 'hard_reload':
          handleReload(true);
          break;
      }
    },
    [
      handleZoomIn,
      handleZoomOut,
      handleZoomReset,
      handleToggleFit,
      focusAddressBar,
      useNativeViewport,
      sessionId,
      handleToggleAnnotate,
      handleReload,
    ],
  );

  // Listen for shortcuts relayed from the isolated WKContentWorld inside native child WKWebView.
  useEffect(() => {
    if (!sessionId || !panelVisible || typeof window === 'undefined') return;
    const onNativeShortcut = (e: Event) => {
      const detail = (
        e as CustomEvent<{ sessionId?: string; action?: BrowserShortcutAction }>
      ).detail;
      if (!detail || detail.sessionId !== sessionId || !detail.action) return;
      dispatchShortcutAction(detail.action);
    };
    window.addEventListener('dudu:workbench-shortcut', onNativeShortcut);
    return () => window.removeEventListener('dudu:workbench-shortcut', onNativeShortcut);
  }, [sessionId, panelVisible, dispatchShortcutAction]);

  // Panel-scoped keyboard shortcut interception (prevents ⌘-/⌘+/⌘0 from zooming main app window).
  useEffect(() => {
    if (!panelVisible || typeof window === 'undefined') return;
    const onPointerDownOutside = (e: MouseEvent) => {
      const target = typeof Node !== 'undefined' && e.target instanceof Node ? e.target : null;
      if (rootRef.current && target && !rootRef.current.contains(target)) {
        browserFocusedRef.current = false;
      }
      if (
        zoomPopoverOpen &&
        target &&
        !zoomPopoverRef.current?.contains(target) &&
        !zoomTriggerRef.current?.contains(target)
      ) {
        setZoomPopoverOpen(false);
      }
      if (
        moreMenuOpen &&
        target &&
        !moreMenuRef.current?.contains(target) &&
        !moreTriggerRef.current?.contains(target)
      ) {
        setMoreMenuOpen(false);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (zoomPopoverOpen) {
          setZoomPopoverOpen(false);
          return;
        }
        if (moreMenuOpen) {
          setMoreMenuOpen(false);
          return;
        }
        if (consoleOpen) {
          setConsoleOpen(false);
          return;
        }
      }

      const targetNode = typeof Node !== 'undefined' && e.target instanceof Node ? e.target : null;
      const targetEl = targetNode instanceof HTMLElement ? targetNode : null;
      const inRoot = Boolean(rootRef.current && targetNode && rootRef.current.contains(targetNode));
      const activeInRoot = Boolean(
        rootRef.current &&
          typeof document !== 'undefined' &&
          document.activeElement &&
          rootRef.current.contains(document.activeElement),
      );
      const isExternalEditable =
        !inRoot &&
        Boolean(
          targetEl &&
            (targetEl.tagName === 'INPUT' ||
              targetEl.tagName === 'TEXTAREA' ||
              targetEl.isContentEditable),
        );
      if (isExternalEditable) return;
      if (!inRoot && !activeInRoot && !browserFocusedRef.current) return;

      const action = matchBrowserShortcutKeyEvent(e);
      if (!action) return;

      // Never intercept regular copy/reload inside annotation comment box
      if (annotating && action !== 'toggle_annotate') return;

      e.preventDefault();
      e.stopPropagation();
      dispatchShortcutAction(action);
    };

    window.addEventListener('mousedown', onPointerDownOutside, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDownOutside, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [
    panelVisible,
    zoomPopoverOpen,
    moreMenuOpen,
    consoleOpen,
    annotating,
    dispatchShortcutAction,
  ]);

  const canAnnotate = useNativeViewport && Boolean(sessionId);
  const iframeScaleStyle: React.CSSProperties = useMemo(() => {
    const z = effectiveZoom;
    if (viewportLayout.iframeLogicalWidthPx && Math.abs(z - 1) >= 0.005) {
      return {
        width: `${viewportLayout.iframeLogicalWidthPx}px`,
        height: `${(100 / z).toFixed(4)}%`,
        transform: `scale(${z})`,
      };
    }
    if (Math.abs(z - 1) >= 0.005) {
      return {
        width: `${(100 / z).toFixed(4)}%`,
        height: `${(100 / z).toFixed(4)}%`,
        transform: `scale(${z})`,
      };
    }
    return {
      width: '100%',
      height: '100%',
    };
  }, [effectiveZoom, viewportLayout.iframeLogicalWidthPx]);

  if (isMirrorMode) {
    return (
      <div
        data-testid="browser-tab-view"
        data-session-id={sessionId}
        data-render-mode="mirror"
        className={styles.root}
      >
        <WorkbenchMirrorView
          pm={activePm}
          pmTerm={pmTerm}
          projectSlug={projectSlug}
          initialSessionId={sessionId ?? null}
          lang={lang}
        />
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      onFocusCapture={() => {
        browserFocusedRef.current = true;
      }}
      onPointerDownCapture={() => {
        browserFocusedRef.current = true;
      }}
      data-testid="browser-tab-view"
      data-session-id={sessionId}
      data-reload-nonce={reloadNonce}
      data-render-mode={useNativeViewport ? 'native' : 'iframe'}
      data-zoom={String(effectiveZoom)}
      data-zoom-mode={zoomMode}
      data-viewport-preset={viewportPreset}
      className={styles.root}
    >
      {/* 38px Single-Row Refined Developer Topbar */}
      <div data-testid="browser-topbar" className={styles.topbar}>
        {/* Left: Fixed 3 Monochrome Navigation Icons */}
        <div className={styles.navGroup}>
          <button
            type="button"
            data-testid="browser-back-btn"
            disabled={!canGoBack}
            onClick={handleBack}
            title={zh ? '后退' : 'Back'}
            aria-label={zh ? '后退' : 'Back'}
            className={styles.iconBtn}
          >
            <ChevronLeft size={14.5} strokeWidth={1.5} />
          </button>

          <button
            type="button"
            data-testid="browser-forward-btn"
            disabled={!canGoForward}
            onClick={handleForward}
            title={zh ? '前进' : 'Forward'}
            aria-label={zh ? '前进' : 'Forward'}
            className={styles.iconBtn}
          >
            <ChevronRight size={14.5} strokeWidth={1.5} />
          </button>

          <button
            type="button"
            data-testid="browser-reload-btn"
            disabled={!currentUrl}
            onClick={() => handleReload(false)}
            title={zh ? '刷新 (⌘R)' : 'Reload (⌘R)'}
            aria-label={zh ? '刷新' : 'Reload'}
            className={styles.iconBtn}
          >
            <RotateCw
              size={14}
              strokeWidth={1.5}
              className={loading ? 'spinner' : undefined}
            />
          </button>
        </div>

        {/* Center: 26px Recessed Address Well + Inline Lease + Embedded Zoom Trigger */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(addressInput);
            setUrlFocused(false);
            urlInputRef.current?.blur();
          }}
          className={`${styles.addressWell} ${urlFocused ? styles.addressWellFocused : ''}`}
        >
          <div className={styles.urlFieldWrap}>
            {!urlFocused && currentUrl && (
              <div data-testid="browser-url-display" className={styles.urlDisplay}>
                <span data-testid="browser-url-host" className={styles.urlHost}>
                  {displayUrl.host}
                </span>
                {displayUrl.path && (
                  <span data-testid="browser-url-path" className={styles.urlPath}>
                    {displayUrl.path}
                  </span>
                )}
              </div>
            )}
            <input
              ref={urlInputRef}
              type="text"
              data-testid="browser-url-input"
              value={addressInput}
              onFocus={(e) => {
                setUrlFocused(true);
                e.currentTarget.select();
              }}
              onBlur={() => {
                setUrlFocused(false);
                if (!addressInput.trim() && currentUrl) {
                  setAddressInput(currentUrl);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setAddressInput(currentUrl);
                  setUrlFocused(false);
                  e.currentTarget.blur();
                }
              }}
              onChange={(e) => {
                setAddressInput(e.target.value);
                if (urlError) setUrlError('');
              }}
              placeholder={t(lang, 'workbenchBrowserPlaceholder')}
              className={`${styles.urlInput} ${!urlFocused && currentUrl ? styles.urlInputMasked : ''}`}
            />
          </div>

          {/* Inline Agent Co-driving (zero height jump, completely hidden at rest) */}
          {activeLease && !urlFocused && (
            <div
              data-testid="browser-agent-drive-bar"
              data-lease-holder={activeLease.holder}
              className={styles.inlineLease}
              title={
                activeLease.holder === 'agent'
                  ? activeLease.caption
                    ? `${zh ? 'Agent 浏览中' : 'Agent browsing'} · ${activeLease.caption}`
                    : zh
                      ? 'Agent 浏览中'
                      : 'Agent browsing'
                  : zh
                    ? '已由你接管'
                    : 'Human took over'
              }
            >
              <span className={styles.inlineLeaseText}>
                {activeLease.holder === 'agent'
                  ? zh
                    ? 'Agent 浏览中'
                    : 'Agent browsing'
                  : zh
                    ? '已接管'
                    : 'Paused'}
              </span>
              {activeLease.caption && (
                <span className={styles.srOnly}>{activeLease.caption}</span>
              )}
              {activeLease.holder === 'agent' ? (
                <button
                  type="button"
                  data-testid="browser-lease-takeover-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleTakeover();
                  }}
                  className={styles.inlineLeaseBtn}
                >
                  {zh ? '接管' : 'Take over'}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="browser-lease-release-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleReleaseLease();
                  }}
                  className={styles.inlineLeaseBtn}
                >
                  {zh ? '继续' : 'Resume'}
                </button>
              )}
            </div>
          )}

          {/* Embedded Muted Monochrome Zoom Trigger */}
          {!urlFocused && !activeLease && (
            <button
              ref={zoomTriggerRef}
              type="button"
              data-testid="browser-zoom-trigger"
              aria-haspopup="dialog"
              aria-expanded={zoomPopoverOpen}
              onClick={handleToggleZoomPopover}
              title={
                zh
                  ? `页面缩放 ${zoomLabel}（⌘- / ⌘+ / ⌘0）`
                  : `Page zoom ${zoomLabel} (⌘- / ⌘+ / ⌘0)`
              }
              className={`${styles.zoomTrigger} ${
                zoomPopoverOpen
                  ? styles.zoomTriggerOpen
                  : isZoomModified
                    ? styles.zoomTriggerModified
                    : ''
              }`}
            >
              {zoomLabel}
            </button>
          )}
        </form>

        {/* Right: Strictly 3 Monochrome Pure Icons */}
        <div className={styles.actionGroup}>
          <button
            type="button"
            data-testid="browser-annotate-btn"
            disabled={!canAnnotate || capturingAnnotate}
            onClick={() => void handleToggleAnnotate()}
            title={zh ? '选元素 / 批注 (⌘⇧C)' : 'Select element / Annotate (⌘⇧C)'}
            aria-label={zh ? '选元素与批注' : 'Select element & annotate'}
            aria-pressed={annotating}
            className={`${styles.iconBtn} ${annotating ? styles.iconBtnActive : ''}`}
          >
            <SquareMousePointer size={14.5} strokeWidth={1.5} />
          </button>

          <button
            type="button"
            data-testid="browser-open-external-btn"
            disabled={!currentUrl && !addressInput.trim()}
            onClick={handleOpenExternal}
            title={t(lang, 'workbenchBrowserOpenExternal')}
            aria-label={t(lang, 'workbenchBrowserOpenExternal')}
            className={styles.iconBtn}
          >
            <ExternalLink size={14} strokeWidth={1.5} />
          </button>

          <button
            ref={moreTriggerRef}
            type="button"
            data-testid="browser-more-btn"
            aria-haspopup="menu"
            aria-expanded={moreMenuOpen}
            onClick={handleToggleMoreMenu}
            title={zh ? '更多操作' : 'More actions'}
            aria-label={zh ? '更多操作' : 'More actions'}
            className={`${styles.iconBtn} ${moreMenuOpen ? styles.iconBtnActive : ''}`}
          >
            <MoreHorizontal size={14.5} strokeWidth={1.5} />
          </button>
        </div>

        {/* 1px Bottom-Edge Loading Hairline */}
        {loading && currentUrl && (
          <div
            data-testid="browser-loading-progress"
            aria-hidden="true"
            className={styles.progressTrack}
          >
            <div className={styles.progressBar} />
          </div>
        )}
      </div>

      {/* Lightweight Zoom & Viewport Popover */}
      {zoomPopoverOpen && (
        <div
          ref={zoomPopoverRef}
          role="dialog"
          aria-label={zh ? '页面缩放与视口' : 'Page zoom and viewport'}
          data-testid="browser-zoom-popover"
          className={styles.zoomPopover}
        >
          <div className={styles.zoomRow}>
            <div className={styles.zoomStepper}>
              <button
                type="button"
                data-testid="browser-zoom-out-btn"
                disabled={effectiveZoom <= BROWSER_ZOOM_MIN + 0.005}
                onClick={handleZoomOut}
                aria-label={zh ? '缩小' : 'Zoom out'}
                className={styles.zoomStepBtn}
              >
                <Minus size={12.5} strokeWidth={1.6} />
              </button>
              <span data-testid="browser-zoom-value" className={styles.zoomValueLabel}>
                {zoomLabel}
              </span>
              <button
                type="button"
                data-testid="browser-zoom-in-btn"
                disabled={effectiveZoom >= BROWSER_ZOOM_MAX - 0.005}
                onClick={handleZoomIn}
                aria-label={zh ? '放大' : 'Zoom in'}
                className={styles.zoomStepBtn}
              >
                <Plus size={12.5} strokeWidth={1.6} />
              </button>
            </div>

            <button
              type="button"
              data-testid="browser-zoom-fit-btn"
              aria-pressed={zoomMode === 'fit'}
              onClick={handleToggleFit}
              className={`${styles.zoomChipBtn} ${
                zoomMode === 'fit' ? styles.zoomChipBtnActive : ''
              }`}
            >
              Fit
            </button>

            <button
              type="button"
              data-testid="browser-zoom-reset-btn"
              aria-pressed={zoomMode === 'manual' && Math.abs(effectiveZoom - 1) < 0.005}
              onClick={handleZoomReset}
              className={`${styles.zoomChipBtn} ${
                zoomMode === 'manual' && Math.abs(effectiveZoom - 1) < 0.005
                  ? styles.zoomChipBtnActive
                  : ''
              }`}
            >
              100%
            </button>
          </div>

          <div className={styles.zoomHintsRow}>
            <span>{zh ? '缩小 ⌘-' : 'Out ⌘-'}</span>
            <span>{zh ? '放大 ⌘+' : 'In ⌘+'}</span>
            <span>{zh ? '重置 ⌘0' : 'Reset ⌘0'}</span>
          </div>

          <div className={styles.popoverDivider} />

          <div className={styles.viewportRow}>
            <span className={styles.viewportLabel}>{zh ? '视口' : 'Viewport'}</span>
            <div role="group" aria-label={zh ? '视口宽度' : 'Viewport preset'} className={styles.viewportSeg}>
              {(
                [
                  { id: 'auto', label: zh ? '自适应' : 'Auto' },
                  { id: '1280', label: '1280' },
                  { id: '390', label: '390' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`browser-viewport-${opt.id}`}
                  aria-pressed={viewportPreset === opt.id}
                  onClick={() => handleSelectViewport(opt.id)}
                  className={`${styles.viewportOpt} ${
                    viewportPreset === opt.id ? styles.viewportOptActive : ''
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Overflow Menu (⋯) */}
      {moreMenuOpen && (
        <div
          ref={moreMenuRef}
          role="menu"
          data-testid="browser-more-menu"
          className={styles.moreMenu}
        >
          <button
            type="button"
            role="menuitem"
            data-testid="browser-more-copy-url"
            disabled={!currentUrl}
            onClick={handleCopyUrl}
            className={styles.moreMenuItem}
          >
            <span className={styles.moreMenuItemLead}>
              {copiedUrl ? <Check size={13.5} strokeWidth={1.6} /> : <Copy size={13.5} strokeWidth={1.5} />}
              <span>{copiedUrl ? (zh ? '已复制链接' : 'Copied URL') : zh ? '复制当前链接' : 'Copy link'}</span>
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            data-testid="browser-more-hard-reload"
            disabled={!currentUrl}
            onClick={() => handleReload(true)}
            className={styles.moreMenuItem}
          >
            <span className={styles.moreMenuItemLead}>
              <RefreshCw size={13.5} strokeWidth={1.5} />
              <span>{zh ? '硬刷新' : 'Hard reload'}</span>
            </span>
            <span className={styles.moreMenuShortcut}>⌘⇧R</span>
          </button>

          <div className={styles.moreMenuDivider} />

          <button
            type="button"
            role="menuitem"
            data-testid="browser-more-console"
            disabled={!currentUrl}
            onClick={() => void handleOpenConsole()}
            className={styles.moreMenuItem}
          >
            <span className={styles.moreMenuItemLead}>
              <Terminal size={13.5} strokeWidth={1.5} />
              <span>{zh ? '控制台日志 / Console' : 'Console / DevTools'}</span>
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            data-testid="browser-more-clear-cache"
            disabled={!currentUrl}
            onClick={handleClearCache}
            className={styles.moreMenuItem}
          >
            <span className={styles.moreMenuItemLead}>
              <Trash2 size={13.5} strokeWidth={1.5} />
              <span>{zh ? '清除缓存并刷新' : 'Clear cache & reload'}</span>
            </span>
          </button>

          {activeLease && (
            <>
              <div className={styles.moreMenuDivider} />
              <button
                type="button"
                role="menuitem"
                data-testid="browser-more-zoom"
                onClick={handleToggleZoomPopover}
                className={styles.moreMenuItem}
              >
                <span className={styles.moreMenuItemLead}>
                  <span>{zh ? `缩放与视口 (${zoomLabel})` : `Zoom & Viewport (${zoomLabel})`}</span>
                </span>
              </button>
            </>
          )}
        </div>
      )}

      {(urlError || annotateError) && (
        <div
          role="alert"
          data-testid={annotateError ? 'browser-annotate-error' : undefined}
          className={styles.errorStrip}
        >
          <span>{annotateError || urlError}</span>
          <button
            type="button"
            onClick={() => {
              setAnnotateError('');
              setUrlError('');
            }}
            aria-label={zh ? '关闭提示' : 'Dismiss'}
            className={styles.iconBtn}
          >
            <X size={12.5} strokeWidth={1.6} />
          </button>
        </div>
      )}

      {/* Viewport (100% Space Below 38px Topbar — Zero Persistent Footer) */}
      {annotating && annotateFrame ? (
        <WorkbenchAnnotator
          frame={annotateFrame}
          pm={activePm}
          pmTerm={pmTerm}
          source="desktop"
          lang={lang}
          onExit={() => {
            setAnnotating(false);
            setAnnotateFrame(null);
            setAnnotateError('');
          }}
        />
      ) : !currentUrl ? (
        <div data-testid="browser-empty-state" className={styles.emptyState}>
          <Globe size={22} strokeWidth={1.4} style={{ color: 'var(--dim)', opacity: 0.75 }} />
          <div className={styles.emptyTitle}>{t(lang, 'workbenchBrowserEmptyTitle')}</div>
          <div className={styles.emptyHint}>{t(lang, 'workbenchBrowserEmptyHint')}</div>
          <div className={styles.presetRow}>
            {LOCAL_DEV_PRESETS.map((preset) => (
              <button
                key={preset.url}
                type="button"
                data-testid={`browser-preset-${preset.label}`}
                onClick={() => navigateTo(preset.url)}
                className={styles.presetChip}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <div className={styles.emptyShortcuts}>
            <span>⌘L {zh ? '地址' : 'URL'}</span>
            <span>⌘− / ⌘+ {zh ? '缩放' : 'Zoom'}</span>
            <span>⌘⇧C {zh ? '选元素' : 'Select'}</span>
          </div>
        </div>
      ) : !iframeSrc ? (
        <div data-testid="browser-unsafe-url-state" className={styles.emptyState}>
          <AlertCircle size={20} strokeWidth={1.5} style={{ color: 'var(--ansi1)' }} />
          <div className={styles.emptyTitle}>
            {zh
              ? '无法直接以 file:// 渲染本地文件，需要通过工作台预览端点加载。'
              : 'Direct file:// rendering is blocked; open via a validated workbench preview session.'}
          </div>
        </div>
      ) : (
        <div
          ref={viewportHostRef}
          data-testid="browser-viewport-host"
          className={`${styles.viewportHost} ${
            viewportLayout.centered ? styles.viewportHostCentered : ''
          }`}
        >
          {useNativeViewport ? (
            <div
              ref={viewportRef}
              data-testid="browser-native-viewport"
              data-native-hidden={
                hasOverlayBlocker || !panelVisible || docHidden ? 'true' : 'false'
              }
              className={`${styles.viewportFrame} ${
                viewportLayout.centered ? styles.viewportFrameCentered : ''
              }`}
              style={
                viewportLayout.frameWidthPx
                  ? { width: `${viewportLayout.frameWidthPx}px`, maxWidth: '100%' }
                  : undefined
              }
            >
              {frozenPreview ? (
                <img
                  src={frozenPreview}
                  alt=""
                  data-testid="browser-native-frozen-preview"
                  className={styles.frozenPreview}
                />
              ) : null}
            </div>
          ) : (
            <div
              data-testid="browser-iframe-frame"
              className={`${styles.viewportFrame} ${
                viewportLayout.centered ? styles.viewportFrameCentered : ''
              }`}
              style={
                viewportLayout.frameWidthPx
                  ? { width: `${viewportLayout.frameWidthPx}px`, maxWidth: '100%' }
                  : undefined
              }
            >
              <div className={styles.iframeScaledWrap}>
                <iframe
                  key={`${iframeSrc}#${reloadNonce}`}
                  data-testid="browser-preview-iframe"
                  src={iframeSrc}
                  title={currentUrl}
                  sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-modals allow-downloads"
                  referrerPolicy="no-referrer"
                  onLoad={() => {
                    setLoading(false);
                  }}
                  onError={() => {
                    setLoading(false);
                  }}
                  className={styles.iframeEl}
                  style={iframeScaleStyle}
                />
              </div>
            </div>
          )}

          {/* On-Demand Console Drawer (only shown when explicitly opened via ⋯) */}
          {consoleOpen && (
            <div
              role="dialog"
              aria-label={zh ? '控制台日志' : 'Console logs'}
              data-testid="browser-console-drawer"
              className={styles.consoleDrawer}
            >
              <div className={styles.consoleHeader}>
                <span>
                  {zh ? '控制台日志' : 'Console'}
                  {consoleEntries.length > 0 ? ` (${consoleEntries.length})` : ''}
                </span>
                <div className={styles.actionGroup}>
                  <button
                    type="button"
                    onClick={() => void handleOpenConsole()}
                    title={zh ? '刷新日志' : 'Refresh console'}
                    aria-label={zh ? '刷新日志' : 'Refresh console'}
                    className={styles.iconBtn}
                  >
                    <RotateCw
                      size={12.5}
                      strokeWidth={1.5}
                      className={consoleLoading ? 'spinner' : undefined}
                    />
                  </button>
                  <button
                    type="button"
                    data-testid="browser-console-close-btn"
                    onClick={() => setConsoleOpen(false)}
                    aria-label={zh ? '关闭控制台' : 'Close console'}
                    className={styles.iconBtn}
                  >
                    <X size={13} strokeWidth={1.6} />
                  </button>
                </div>
              </div>
              <div className={styles.consoleList}>
                {consoleEntries.length === 0 ? (
                  <div className={styles.consoleEmpty}>
                    {useNativeViewport
                      ? zh
                        ? '当前页面暂无控制台输出'
                        : 'No console output recorded yet'
                      : zh
                        ? '内嵌 iframe 模式下无法跨域读取控制台日志，请在桌面原生视图或外部浏览器查看'
                        : 'Console capture requires desktop native WKWebView'}
                  </div>
                ) : (
                  consoleEntries.map((entry) => (
                    <div
                      key={entry.seq}
                      className={`${styles.consoleRow} ${
                        entry.level === 'error'
                          ? styles.consoleLevelError
                          : entry.level === 'warn'
                            ? styles.consoleLevelWarn
                            : ''
                      }`}
                    >
                      <span>[{entry.level}]</span>
                      <span>{entry.text}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default BrowserTabView;
