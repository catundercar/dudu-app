import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, KeyRound, Loader2, RefreshCw, WifiOff } from 'lucide-react';
import { connectRemoteWebSocket } from '../../bridge/remote';
import type { PmAdvisorState, PmRecord, QuickSessionRecord } from '../../bridge/types';
import {
  askKey,
  projectDisplayName,
  resolveMachineAdvisorConfig,
  resolveMachineProfiles,
  terminalFor,
  THEME_NAMES,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { clearTranscriptConversationCache } from '../../state/conversationStore';
import { clearLocalImageCache } from '../conversation/localImageCache';
import { ImageLightboxModal } from '../modals/ImageLightboxModal';
import {
  clearMobileProjectEventsCache,
  MobileConversationView,
  type MobileConversationFocusRequest,
} from './MobileConversationView';
import { clearMobileRepoFilesCache } from './MobileComposer';
import { clearMobileQuickShellsCache } from './MobileTerminalView';
import { clearMobileWorkbenchCache } from './MobileWorkbenchSheet';
import {
  applyAndroidInsetsToRoot,
  getDuduAndroidBridge,
  resolveMobileBackAction,
  syncInitialAndroidInsets,
  type AndroidInsetsPayload,
} from './mobileBack';
import {
  EDGE_SWIPE_ZONE_PX,
  GESTURE_LOCK_SLOP_PX,
  hasActiveTextSelection,
  hasScrollableHorizontalAncestor,
  IOS_SPRING_EASE,
  prefersReducedMotion,
  shouldCommitEdgePop,
  VelocityTracker,
} from './mobileGestures';
import { MobileHomeView } from './MobileHomeView';
import {
  clearMobilePreviewUrls,
  consumeWebPairParamsFromLocation,
  mobileHostAdapter,
  type MobileConnectionStatus,
  type RemoteHostRecord,
  resolveMobilePmSlug,
} from './mobileHostAdapter';
import { MobilePairView, type MobilePairPrefill } from './MobilePairView';
import {
  MobileNewProjectSheet,
  type MobileNewProjectCreatedPayload,
} from './MobileNewProjectSheet';
import { MobileProjectInfoSheet } from './MobileProjectInfoSheet';
import { MobileQuickConversationView } from './MobileQuickConversationView';
import { MobileQuickListView } from './MobileQuickListView';
import {
  fetchMobileTokensPayload,
  MobileTokensSheet,
  type TokenAnalyticsPayload,
} from './MobileTokensSheet';

export type MobileScreen = 'pair' | 'home' | 'conversation' | 'quick-list' | 'quick-conversation';

interface DeepLinkWindowGlobals {
  __DUDU_INITIAL_DEEP_LINK__?: unknown;
  __DUDU_PENDING_DEEP_LINK_SEQ__?: unknown;
  __DUDU_DEEP_LINK_ACK_SEQ__?: unknown;
  __DUDU_DEEP_LINK_LISTENER_READY__?: boolean;
}

function matchPmForDeepLink(
  pms: PmRecord[],
  rawProject: string,
  rawMachine?: string | null,
): PmRecord | null {
  const proj = String(rawProject ?? '').trim();
  if (!proj || !pms.length) return null;
  const cleanProj = proj.replace(/^pm-/, '').trim();
  const machine = String(rawMachine ?? '').trim();

  const matchesRecord = (p: PmRecord): boolean => {
    const slug = resolveMobilePmSlug(p);
    const disp = projectDisplayName(p);
    return (
      p.name === proj ||
      (machine ? p.name === `${machine}/${proj}` || p.name === `${machine}/pm-${cleanProj}` : false) ||
      p.sourceName === proj ||
      p.sourceName === `pm-${cleanProj}` ||
      slug === cleanProj ||
      disp === proj ||
      disp === cleanProj ||
      p.project === cleanProj ||
      p.slug === proj
    );
  };

  if (machine) {
    return pms.find((p) => String(p.machine ?? '').trim() === machine && matchesRecord(p)) ?? null;
  }

  return (
    pms.find((p) => !p.machine && matchesRecord(p)) ??
    pms.find((p) => matchesRecord(p)) ??
    null
  );
}

export const MOBILE_TOKENS_TTL_MS = 300_000;

export interface MobileShellProps {
  initialScreen?: MobileScreen;
  initialQuickId?: string | null;
}

export function MobileShell({ initialScreen, initialQuickId }: MobileShellProps = {}) {
  const {
    activePm,
    terminals,
    loading,
    terminalsLoaded,
    projectChats,
    mergedState,
    lang,
    setLang,
    theme,
    setTheme,
    lightboxImage,
    setLightboxImage,
    newProjectOpen,
    setNewProjectOpen,
    selectProject,
    selectQuickSession,
    setConversationSurfaceSuppressed,
    refreshAll,
    refreshRemote,
    patchPmRecord,
  } = useApp();

  const zh = lang === 'zh';
  const shellRef = useRef<HTMLDivElement | null>(null);
  const routerRef = useRef<HTMLDivElement | null>(null);
  const topScreenRef = useRef<HTMLDivElement | null>(null);
  const underScreenRef = useRef<HTMLDivElement | null>(null);
  const underDimRef = useRef<HTMLDivElement | null>(null);
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null);

  const [hosts, setHosts] = useState<RemoteHostRecord[]>([]);
  const [activeHostId, setActiveHostId] = useState<string | null>(null);
  const [hostsLoaded, setHostsLoaded] = useState<boolean>(false);
  const [connectionStatus, setConnectionStatus] = useState<MobileConnectionStatus>('unpaired');
  const lastStatusEvent = useRef<{ status: MobileConnectionStatus } | null>(null);
  const [showReconnecting, setShowReconnecting] = useState(false);
  useEffect(() => {
    if (!hostsLoaded || connectionStatus !== 'reconnecting') {
      setShowReconnecting(false);
      return;
    }
    const timer = window.setTimeout(() => setShowReconnecting(true), 1500);
    return () => window.clearTimeout(timer);
  }, [hostsLoaded, connectionStatus]);
  const [retryingConnection, setRetryingConnection] = useState<boolean>(false);

  const [screen, setScreen] = useState<MobileScreen>(() => initialScreen ?? 'home');
  const [pairPrefill, setPairPrefill] = useState<MobilePairPrefill | null>(null);
  const [focusRequest, setFocusRequest] = useState<MobileConversationFocusRequest | null>(null);
  const [activeQuickId, setActiveQuickId] = useState<string | null>(() => initialQuickId ?? null);
  const [optimisticQuickSession, setOptimisticQuickSession] = useState<QuickSessionRecord | null>(null);
  const [quickReturnScreen, setQuickReturnScreen] = useState<'home' | 'quick-list' | 'conversation'>('home');
  const [quickListReturnScreen, setQuickListReturnScreen] = useState<'home' | 'conversation'>('home');
  const [quickListPrefill, setQuickListPrefill] = useState<{
    projectSlug: string;
    machine: string;
    focusNew: boolean;
    nonce: number;
  } | null>(null);
  const [quickSheetOpen, setQuickSheetOpen] = useState<boolean>(false);

  // Centralized Sheet Depth & Token Analytics State
  const [tokensSheetScope, setTokensSheetScope] = useState<string | null>(null);
  const [readyConversation, setReadyConversation] = useState<string | null>(null);
  const [infoSheetOpen, setInfoSheetOpen] = useState<boolean>(false);
  const [infoSheetFocusSection, setInfoSheetFocusSection] = useState<'default' | 'advisor'>('default');
  const [infoSheetFocusNonce, setInfoSheetFocusNonce] = useState<number>(0);
  const [workbenchOpen, setWorkbenchOpen] = useState<boolean>(false);
  const [actionMenuOpen, setActionMenuOpen] = useState<boolean>(false);
  const [homeQuickDispatchOpen, setHomeQuickDispatchOpen] = useState<boolean>(false);
  const [tokenData, setTokenData] = useState<TokenAnalyticsPayload | null>(null);
  const tokenDataRef = useRef<TokenAnalyticsPayload | null>(null);
  tokenDataRef.current = tokenData;

  // Interactive Left-Edge Swipe Back state (`conversation` / `pair` -> `home`)
  const [edgeSwipePhase, setEdgeSwipePhase] = useState<
    'idle' | 'dragging' | 'completing' | 'cancelling'
  >('idle');
  const edgeSwipeDxRef = useRef<number>(0);
  const edgeSwipeWidthRef = useRef<number>(390);
  const edgeSettleTimerRef = useRef<number | null>(null);

  const latestPmsRef = useRef(mergedState.pms);
  latestPmsRef.current = mergedState.pms;
  const pendingDeepLinkNavRef = useRef<{
    project: string;
    machine?: string | null;
    threadId?: string | null;
    questionKey?: string | null;
  } | null>(null);

  const childBackHandlerRef = useRef<(() => boolean) | null>(null);
  const registerChildBackHandler = useCallback((handler: (() => boolean) | null) => {
    childBackHandlerRef.current = handler;
  }, []);

  useEffect(() => {
    setPortalContainer(shellRef.current);
  }, []);

  // Sync Android edge-to-edge safe-area insets & system bar icon contrast
  useEffect(() => {
    syncInitialAndroidInsets();
    if (typeof window === 'undefined') return;
    const onAndroidInsets = (ev: Event) => {
      const detail = (ev as CustomEvent<AndroidInsetsPayload>).detail;
      applyAndroidInsetsToRoot(detail);
    };
    window.addEventListener('dudu:android-insets', onAndroidInsets);
    return () => window.removeEventListener('dudu:android-insets', onAndroidInsets);
  }, []);

  useEffect(() => {
    try {
      getDuduAndroidBridge()?.setThemeMode?.(theme === 'paper');
    } catch {
      /* ignore native bridge errors */
    }
  }, [theme]);

  const activeHost = useMemo<RemoteHostRecord | null>(() => {
    if (!hosts.length) return null;
    if (activeHostId) {
      const hit = hosts.find((h) => h.id === activeHostId);
      if (hit) return hit;
    }
    return hosts[0] ?? null;
  }, [hosts, activeHostId]);

  const hostEpochRef = useRef<number>(0);
  const tokenSyncLastRef = useRef<Map<string, number>>(new Map());
  const tokenSyncInflightRef = useRef<Map<string, Promise<TokenAnalyticsPayload | null>>>(new Map());

  const clearHostScopedMobileState = useCallback(() => {
    hostEpochRef.current += 1;
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();
    clearMobilePreviewUrls();
    clearLocalImageCache();
    clearMobileRepoFilesCache();
    clearMobileQuickShellsCache();
    clearTranscriptConversationCache();
    tokenSyncLastRef.current.clear();
    tokenSyncInflightRef.current.clear();
    setTokenData(null);
    setTokensSheetScope(null);
    setInfoSheetOpen(false);
    setWorkbenchOpen(false);
    setActionMenuOpen(false);
    setHomeQuickDispatchOpen(false);
    setQuickSheetOpen(false);
    setFocusRequest(null);
    setActiveQuickId(null);
    setOptimisticQuickSession(null);
    setQuickReturnScreen('home');
    setQuickListReturnScreen('home');
    return hostEpochRef.current;
  }, []);

  const syncTokenAnalytics = useCallback(
    async (
      scope?: string | null,
      force = false,
      machine?: string | null,
    ): Promise<TokenAnalyticsPayload | null> => {
      const cleanScope = scope?.trim() || '';
      const cleanMachine = machine?.trim() || '';
      const key = cleanMachine
        ? `${cleanMachine}::${cleanScope || '__all__'}`
        : cleanScope || '__all__';
      const now = Date.now();
      const last = tokenSyncLastRef.current.get(key) ?? 0;
      if (!force && last > 0 && now - last < MOBILE_TOKENS_TTL_MS) {
        return tokenDataRef.current;
      }
      const existingInflight = tokenSyncInflightRef.current.get(key);
      if (existingInflight && !force) {
        return existingInflight;
      }

      const reqEpoch = hostEpochRef.current;
      const promise = (async () => {
        try {
          const res = await fetchMobileTokensPayload(
            cleanScope || null,
            force,
            cleanMachine || null,
          );
          if (reqEpoch !== hostEpochRef.current) {
            return null;
          }
          if (res) {
            tokenSyncLastRef.current.set(key, Date.now());
            setTokenData((prev) => ({
              ...(prev || {}),
              ...res,
              projects: {
                ...(prev?.projects || {}),
                ...(res.projects || {}),
              },
            }));
          }
          return res;
        } finally {
          if (reqEpoch === hostEpochRef.current) {
            tokenSyncInflightRef.current.delete(key);
          }
        }
      })();
      tokenSyncInflightRef.current.set(key, promise);
      return promise;
    },
    [],
  );

  const reloadHostsAndStatus = useCallback(async () => {
    const previousEvent = lastStatusEvent.current;
    const [loadedHosts, curActiveId, snapshotStatus] = await Promise.all([
      mobileHostAdapter.listRemoteHosts(),
      mobileHostAdapter.getActiveHostId(),
      mobileHostAdapter.getConnectionStatus(),
    ]);
    const latestEvent = lastStatusEvent.current;
    const curStatus = latestEvent && latestEvent !== previousEvent ? latestEvent.status : snapshotStatus;
    setHosts(loadedHosts);
    setActiveHostId(curActiveId ?? loadedHosts[0]?.id ?? null);
    setConnectionStatus(curStatus);
    setHostsLoaded(true);
    return { loadedHosts, curActiveId, curStatus };
  }, []);

  // Initial load + subscribe to connection status changes
  useEffect(() => {
    let mounted = true;
    void reloadHostsAndStatus().then(({ loadedHosts }) => {
      if (!mounted) return;
      if (loadedHosts.length === 0) {
        setScreen('pair');
      }
    });

    const unlisten = mobileHostAdapter.onConnectionStatusChange((nextStatus) => {
      if (!mounted) return;
      lastStatusEvent.current = { status: nextStatus };
      setConnectionStatus(nextStatus);
    });

    return () => {
      mounted = false;
      unlisten();
    };
  }, [reloadHostsAndStatus]);

  // Lazy-load Token Analytics only when a token-displaying surface is visible
  // (Home pulse pill, Tokens sheet, or Project Info sheet), gated by MOBILE_TOKENS_TTL_MS + ETag 304.
  useEffect(() => {
    if (!hostsLoaded || hosts.length === 0 || connectionStatus === 'unauthorized') return;
    if (tokensSheetScope !== null || infoSheetOpen || screen === 'home') {
      void syncTokenAnalytics(null, false);
    }
  }, [
    hostsLoaded,
    hosts.length,
    connectionStatus,
    screen,
    tokensSheetScope,
    infoSheetOpen,
    syncTokenAnalytics,
  ]);

  // Apply deep link (`dudu://pair?...`, `dudu://open?project=...`, `dudu://tokens`, `dudu://home`, or `?pair=...`)
  const handleDeepLinkRaw = useCallback(
    (rawUrlOrQuery: string): boolean => {
      if (!rawUrlOrQuery) return false;
      const trimmed = rawUrlOrQuery.trim();

      const qIdx = trimmed.indexOf('?');
      const qParams = new URLSearchParams(
        qIdx >= 0 ? trimmed.slice(qIdx + 1).split('#')[0] : trimmed.replace(/^[?#]+/, ''),
      );
      const themeParam = (qParams.get('theme') ?? '').trim().toLowerCase();
      if (themeParam === 'light') {
        setTheme('paper');
      } else if (themeParam === 'dark') {
        setTheme('graphite');
      } else if ((THEME_NAMES as readonly string[]).includes(themeParam)) {
        setTheme(themeParam as typeof theme);
      }
      const sheetParam = (qParams.get('sheet') ?? '').trim().toLowerCase();

      if (/^dudu:\/\/(?:home|inbox)(?:[/?#]|$)/i.test(trimmed)) {
        const rawScope = (qParams.get('scope') || '').trim();
        setTokensSheetScope(
          sheetParam === 'tokens'
            ? !rawScope || rawScope === 'all'
              ? '__all__'
              : rawScope
            : null,
        );
        setInfoSheetOpen(sheetParam === 'info');
        setWorkbenchOpen(false);
        setHomeQuickDispatchOpen(false);
        setNewProjectOpen(false);
        setScreen('home');
        return true;
      }

      if (/^dudu:\/\/tokens(?:[/?#]|$)/i.test(trimmed)) {
        const rawScope = (qParams.get('scope') || qParams.get('project') || '').trim();
        const rawMachine = (qParams.get('machine') || '').trim();
        const scope =
          !rawScope || rawScope === 'all'
            ? '__all__'
            : rawMachine && !rawScope.includes('/')
              ? `${rawMachine}/${rawScope}`
              : rawScope;
        setInfoSheetOpen(false);
        setWorkbenchOpen(false);
        setHomeQuickDispatchOpen(false);
        setNewProjectOpen(false);
        setScreen('home');
        setTokensSheetScope(scope);
        const fetchScope = scope === '__all__' ? null : rawScope.replace(/^pm-/, '');
        void syncTokenAnalytics(fetchScope, false, rawMachine || null);
        return true;
      }

      const parsed = mobileHostAdapter.parseDuduDeepLink(rawUrlOrQuery);
      if (!parsed) return false;

      if (parsed.kind === 'pair') {
        const isNativeScheme = trimmed.toLowerCase().startsWith('dudu://');
        setPairPrefill({
          url: parsed.url,
          altUrl: parsed.altUrl,
          code: parsed.code,
          name: parsed.name,
          autoSubmit: Boolean(isNativeScheme && parsed.url && parsed.code?.length === 8),
          nonce: Date.now(),
        });
        setTokensSheetScope(null);
        setInfoSheetOpen(false);
        setNewProjectOpen(false);
        setScreen('pair');
        return true;
      }

      if (parsed.kind === 'navigate') {
        const cleanProj = parsed.project.replace(/^pm-/, '').trim();
        const fallbackKey = parsed.machine
          ? `${parsed.machine}/pm-${cleanProj || parsed.project}`
          : parsed.project;
        const matched = matchPmForDeepLink(
          latestPmsRef.current,
          parsed.project,
          parsed.machine,
        );
        const targetPmKey = matched?.name ?? fallbackKey;
        const qualifiedThreadId =
          parsed.threadId && parsed.machine && !parsed.threadId.startsWith(`${parsed.machine}/`)
            ? `${parsed.machine}/${parsed.threadId}`
            : parsed.threadId ?? null;

        if (!matched) {
          pendingDeepLinkNavRef.current = {
            project: parsed.project,
            machine: parsed.machine,
            threadId: qualifiedThreadId,
            questionKey: parsed.questionKey ?? null,
          };
        } else {
          pendingDeepLinkNavRef.current = null;
        }

        selectProject(targetPmKey, { threadId: qualifiedThreadId });
        if (qualifiedThreadId || parsed.questionKey || sheetParam === 'threads') {
          setFocusRequest({
            taskId: qualifiedThreadId,
            questionKey: parsed.questionKey ?? null,
            openThreadSheet: Boolean(
              sheetParam === 'threads' || (qualifiedThreadId && !parsed.questionKey),
            ),
            nonce: Date.now(),
          });
        }
        setTokensSheetScope(
          sheetParam === 'tokens'
            ? targetPmKey || cleanProj || parsed.project || '__all__'
            : null,
        );
        setInfoSheetOpen(sheetParam === 'info');
        setNewProjectOpen(false);
        setScreen('conversation');
        return true;
      }

      return false;
    },
    [selectProject, setNewProjectOpen, setTheme, syncTokenAnalytics],
  );

  // Reconcile cold-launch deep-link navigation once remote/local PM list finishes loading
  useEffect(() => {
    const pending = pendingDeepLinkNavRef.current;
    if (!pending || !mergedState.pms.length) return;
    const matched = matchPmForDeepLink(mergedState.pms, pending.project, pending.machine);
    if (matched) {
      pendingDeepLinkNavRef.current = null;
      selectProject(matched.name, { threadId: pending.threadId ?? null });
      if (pending.threadId || pending.questionKey) {
        setFocusRequest({
          taskId: pending.threadId ?? null,
          questionKey: pending.questionKey ?? null,
          openThreadSheet: Boolean(pending.threadId && !pending.questionKey),
          nonce: Date.now() + 1,
        });
      }
    }
  }, [mergedState.pms, selectProject]);

  // Listen for native iOS `window.__DUDU_INITIAL_DEEP_LINK__`, `'dudu:deep-link'`, and Web `?pair=`
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const win = window as unknown as DeepLinkWindowGlobals;
    win.__DUDU_DEEP_LINK_LISTENER_READY__ = true;

    const checkWindowLocation = (): boolean => {
      const webPair = consumeWebPairParamsFromLocation();
      if (webPair) {
        setPairPrefill({
          url: webPair.url,
          code: webPair.code,
          name: webPair.name,
          nonce: Date.now(),
        });
        setScreen('pair');
        return true;
      }

      const search = window.location.search || '';
      const hash = window.location.hash || '';
      if (search && handleDeepLinkRaw(search)) return true;
      if (hash && handleDeepLinkRaw(hash)) return true;
      return false;
    };

    const androidInitialLink = (() => {
      try {
        return getDuduAndroidBridge()?.consumeInitialDeepLink?.()?.trim() || '';
      } catch {
        return '';
      }
    })();

    if (typeof win.__DUDU_INITIAL_DEEP_LINK__ === 'string' && win.__DUDU_INITIAL_DEEP_LINK__.trim()) {
      const initialLink = win.__DUDU_INITIAL_DEEP_LINK__.trim();
      if (win.__DUDU_PENDING_DEEP_LINK_SEQ__ !== undefined) {
        win.__DUDU_DEEP_LINK_ACK_SEQ__ = win.__DUDU_PENDING_DEEP_LINK_SEQ__;
      }
      win.__DUDU_INITIAL_DEEP_LINK__ = undefined;
      handleDeepLinkRaw(initialLink);
    } else if (androidInitialLink) {
      handleDeepLinkRaw(androidInitialLink);
    } else {
      checkWindowLocation();
    }

    const onCustomDeepLink = (ev: Event) => {
      const detail = (ev as CustomEvent<unknown>).detail;
      const raw =
        typeof detail === 'string'
          ? detail
          : detail && typeof detail === 'object'
            ? String(
                (detail as { url?: unknown; href?: unknown; link?: unknown }).url ??
                  (detail as { href?: unknown }).href ??
                  (detail as { link?: unknown }).link ??
                  '',
              )
            : '';
      if (raw) {
        handleDeepLinkRaw(raw);
      }
    };

    const onLocationChange = () => {
      checkWindowLocation();
    };

    window.addEventListener('dudu:deep-link', onCustomDeepLink);
    window.addEventListener('hashchange', onLocationChange);
    window.addEventListener('popstate', onLocationChange);

    return () => {
      win.__DUDU_DEEP_LINK_LISTENER_READY__ = false;
      window.removeEventListener('dudu:deep-link', onCustomDeepLink);
      window.removeEventListener('hashchange', onLocationChange);
      window.removeEventListener('popstate', onLocationChange);
    };
  }, [handleDeepLinkRaw]);

  const handlePaired = useCallback(
    async (pairedHost: RemoteHostRecord) => {
      const epoch = clearHostScopedMobileState();
      await mobileHostAdapter.setActiveHostId(pairedHost.id);
      if (epoch !== hostEpochRef.current) return;
      await reloadHostsAndStatus();
      if (epoch !== hostEpochRef.current) return;
      setPairPrefill(null);
      setScreen('home');
      // Run post-pairing sync in the background so pairing finishes and returns
      // to Home as soon as the host is persisted (never blocking on slow/stalled gateways).
      void Promise.allSettled([
        refreshAll(),
        refreshRemote({ reset: true }),
        syncTokenAnalytics(null, false),
      ]).then(() => {
        if (epoch !== hostEpochRef.current) return;
        return reloadHostsAndStatus().catch(() => undefined);
      });
    },
    [clearHostScopedMobileState, reloadHostsAndStatus, refreshAll, refreshRemote, syncTokenAnalytics],
  );

  const handleSelectHost = useCallback(
    async (host: RemoteHostRecord) => {
      const epoch = clearHostScopedMobileState();
      setActiveHostId(host.id);
      await mobileHostAdapter.setActiveHostId(host.id);
      if (epoch !== hostEpochRef.current) return;
      await Promise.all([
        refreshAll(),
        refreshRemote({ reset: true }),
        syncTokenAnalytics(null, true),
      ]);
      if (epoch !== hostEpochRef.current) return;
      await reloadHostsAndStatus();
      if (epoch !== hostEpochRef.current) return;
      setScreen('home');
    },
    [clearHostScopedMobileState, reloadHostsAndStatus, refreshAll, refreshRemote, syncTokenAnalytics],
  );

  const handleUpdateHost = useCallback(
    async (hostId: string, patch: { name: string; url: string }) => {
      const prevHost = hosts.find((h) => h.id === hostId) ?? null;
      const isActive = hostId === activeHostId || (!activeHostId && hosts[0]?.id === hostId);
      const updated = await mobileHostAdapter.updateRemoteHost(hostId, patch);
      const urlChanged = Boolean(prevHost && prevHost.url !== updated.url);
      let epoch = hostEpochRef.current;
      if (isActive && urlChanged) {
        epoch = clearHostScopedMobileState();
        setScreen((prev) => (prev === 'pair' ? 'pair' : 'home'));
      }
      await reloadHostsAndStatus();
      if (isActive) {
        if (epoch !== hostEpochRef.current) return;
        // Run active-host resync in the background so the host-edit Save button
        // finishes as soon as the host record is persisted (never blocking on slow/offline gateways).
        void Promise.allSettled([
          refreshAll(),
          refreshRemote({ reset: urlChanged }),
          syncTokenAnalytics(null, urlChanged),
        ]).then(() => {
          if (epoch !== hostEpochRef.current) return;
          return reloadHostsAndStatus().catch(() => undefined);
        });
      }
    },
    [
      hosts,
      activeHostId,
      clearHostScopedMobileState,
      reloadHostsAndStatus,
      refreshAll,
      refreshRemote,
      syncTokenAnalytics,
    ],
  );

  const handleRemoveHost = useCallback(
    async (hostId: string) => {
      const wasActive = hostId === activeHostId || (!activeHostId && hosts[0]?.id === hostId);
      let epoch = hostEpochRef.current;
      if (wasActive) {
        epoch = clearHostScopedMobileState();
      }
      const revokeResult = await mobileHostAdapter.removeRemoteHost(hostId);
      if (epoch !== hostEpochRef.current) return revokeResult;
      const { loadedHosts } = await reloadHostsAndStatus();
      if (epoch !== hostEpochRef.current) return revokeResult;
      if (loadedHosts.length === 0) {
        setScreen('pair');
        return revokeResult;
      }
      if (wasActive) {
        setScreen((prev) => (prev === 'pair' ? 'pair' : 'home'));
        await Promise.all([
          refreshAll(),
          refreshRemote({ reset: true }),
          syncTokenAnalytics(null, true),
        ]);
        if (epoch !== hostEpochRef.current) return revokeResult;
        await reloadHostsAndStatus();
      }
      return revokeResult;
    },
    [
      activeHostId,
      hosts,
      clearHostScopedMobileState,
      reloadHostsAndStatus,
      refreshAll,
      refreshRemote,
      syncTokenAnalytics,
    ],
  );

  const handleRetryConnection = useCallback(async () => {
    if (retryingConnection) return;
    setRetryingConnection(true);
    try {
      connectRemoteWebSocket(true);
      await Promise.all([
        refreshAll(),
        refreshRemote(),
        reloadHostsAndStatus(),
        ...(tokensSheetScope !== null || infoSheetOpen || screen === 'home'
          ? [syncTokenAnalytics(null, false)]
          : []),
      ]);
    } finally {
      setRetryingConnection(false);
    }
  }, [
    retryingConnection,
    refreshAll,
    refreshRemote,
    reloadHostsAndStatus,
    tokensSheetScope,
    infoSheetOpen,
    screen,
    syncTokenAnalytics,
  ]);

  const handleOpenRepair = useCallback(() => {
    setPairPrefill(
      activeHost
        ? { url: activeHost.url, name: activeHost.name, code: '', nonce: Date.now() }
        : { nonce: Date.now() },
    );
    setScreen('pair');
  }, [activeHost]);

  const openHostSwitcher = () => {
    if (connectionStatus === 'unauthorized') handleOpenRepair();
    else {
      setPairPrefill(null);
      setScreen('pair');
    }
  };

  const handleSelectProjectFromHome = useCallback(
    (pmKey: string) => {
      selectProject(pmKey);
      setFocusRequest(null);
      setHomeQuickDispatchOpen(false);
      setScreen('conversation');
    },
    [selectProject],
  );

  const handleJumpToTriageQuestion = useCallback(
    (pmKey: string, taskId: string, opts?: { openThreadSheet?: boolean }) => {
      const openThreadSheet = Boolean(opts?.openThreadSheet);
      selectProject(pmKey, openThreadSheet ? { threadId: taskId } : undefined);
      setFocusRequest({
        taskId,
        questionKey: openThreadSheet ? null : askKey(taskId),
        openThreadSheet,
        nonce: Date.now(),
      });
      setHomeQuickDispatchOpen(false);
      setScreen('conversation');
    },
    [selectProject],
  );

  const handleOpenQuickList = useCallback(
    (opts?: { projectSlug?: string | null; machine?: string | null; focusNew?: boolean; from?: 'home' | 'conversation' }) => {
      setHomeQuickDispatchOpen(false);
      setActionMenuOpen(false);
      setQuickSheetOpen(false);
      setWorkbenchOpen(false);
      setQuickListReturnScreen(opts?.from ?? 'home');
      if (opts?.projectSlug !== undefined || opts?.focusNew) {
        setQuickListPrefill({
          projectSlug: String(opts?.projectSlug ?? '').trim(),
          machine: String(opts?.machine ?? '').trim(),
          focusNew: Boolean(opts?.focusNew),
          nonce: Date.now(),
        });
      } else {
        setQuickListPrefill(null);
      }
      setScreen('quick-list');
    },
    [],
  );

  const handleOpenQuickSession = useCallback(
    (
      quickId: string,
      initialSession?: QuickSessionRecord | null,
      from?: 'home' | 'quick-list' | 'conversation',
    ) => {
      setHomeQuickDispatchOpen(false);
      setActionMenuOpen(false);
      setQuickSheetOpen(false);
      setWorkbenchOpen(false);
      setActiveQuickId(quickId);
      selectQuickSession(quickId);
      setOptimisticQuickSession(initialSession ?? null);
      setQuickReturnScreen(from ?? (screen === 'quick-list' ? 'quick-list' : 'home'));
      setScreen('quick-conversation');
    },
    [screen, selectQuickSession],
  );

  const handlePromotedQuickSession = useCallback(
    (slug: string, machine: string) => {
      const targetKey = machine ? `${machine}/pm-${slug}` : `pm-${slug}`;
      const matched =
        matchPmForDeepLink(mergedState.pms, slug, machine || null) ??
        mergedState.pms.find((p) => p.name === targetKey || p.slug === slug) ??
        null;
      const resolvedKey = matched?.name ?? targetKey;
      if (!matched) {
        pendingDeepLinkNavRef.current = {
          project: slug,
          machine: machine || null,
        };
      }
      selectProject(resolvedKey);
      setQuickSheetOpen(false);
      setActionMenuOpen(false);
      setScreen('conversation');
    },
    [mergedState.pms, selectProject],
  );

  const handleOpenThreadFromTokens = useCallback(
    (pmKey: string, taskId: string) => {
      if (pmKey === '__no_workspace__' || taskId.startsWith('q-')) {
        setTokensSheetScope(null);
        handleOpenQuickSession(taskId, null, 'home');
        return;
      }
      const matched =
        matchPmForDeepLink(mergedState.pms, pmKey, null) ??
        mergedState.pms.find((p) => p.name === pmKey) ??
        null;
      const resolvedPmKey = matched?.name ?? pmKey;
      setTokensSheetScope(null);
      selectProject(resolvedPmKey, { threadId: taskId });
      setFocusRequest({
        taskId,
        questionKey: null,
        openThreadSheet: true,
        nonce: Date.now(),
      });
      setScreen('conversation');
    },
    [mergedState.pms, selectProject, handleOpenQuickSession],
  );

  const handleProjectCreated = useCallback(
    (created: MobileNewProjectCreatedPayload) => {
      setNewProjectOpen(false);
      setActionMenuOpen(false);
      setWorkbenchOpen(false);
      setHomeQuickDispatchOpen(false);
      setFocusRequest(null);
      const matched =
        matchPmForDeepLink(
          latestPmsRef.current,
          created.slug || created.pmKey,
          created.machine || null,
        ) ??
        latestPmsRef.current.find((p) => p.name === created.pmKey) ??
        null;
      const resolvedKey = matched?.name ?? created.pmKey;
      if (!matched && (created.slug || created.pmKey)) {
        pendingDeepLinkNavRef.current = {
          project: created.slug || created.pmKey,
          machine: created.machine || null,
        };
      } else {
        pendingDeepLinkNavRef.current = null;
      }
      if (resolvedKey) {
        selectProject(resolvedKey);
        setScreen('conversation');
      }
    },
    [selectProject, setNewProjectOpen],
  );

  const handleToggleLang = useCallback(() => {
    setLang(lang === 'zh' ? 'en' : 'zh');
  }, [lang, setLang]);

  const handleToggleDarkLight = useCallback(() => {
    setTheme(theme === 'paper' ? 'graphite' : 'paper');
  }, [theme, setTheme]);

  // Keep iOS WKWebView / UIWindow background color & interface style synced with active theme
  // so no black canvas leaks behind the soft keyboard or during rubber-band overscroll.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const isLight = theme === 'paper';
    let bgColor = '';
    if (shellRef.current && typeof window.getComputedStyle === 'function') {
      const cs = window.getComputedStyle(shellRef.current);
      bgColor = cs.getPropertyValue('--m-bg').trim() || cs.backgroundColor || '';
    }
    if (bgColor) {
      document.documentElement.style.backgroundColor = bgColor;
      if (document.body) {
        document.body.style.backgroundColor = bgColor;
      }
    }
    const wk = (
      window as unknown as {
        webkit?: {
          messageHandlers?: {
            duduNativeUi?: { postMessage: (msg: unknown) => void };
          };
        };
      }
    ).webkit;
    try {
      wk?.messageHandlers?.duduNativeUi?.postMessage({
        action: 'setTheme',
        dark: !isLight,
        background: bgColor,
      });
    } catch {
      /* non-iOS WKWebView environment */
    }
  }, [theme]);

  const handleRefreshAllFromSheet = useCallback(async () => {
    await Promise.all([refreshAll(), refreshRemote(), syncTokenAnalytics(null, true)]);
  }, [refreshAll, refreshRemote, syncTokenAnalytics]);

  const handleRefreshAdvisorFromSheet = useCallback(async () => {
    await Promise.all([refreshAll(), activePm?.machine ? refreshRemote() : Promise.resolve()]);
  }, [refreshAll, refreshRemote, activePm?.machine]);

  const handleOpenProjectInfoDefault = useCallback(() => {
    setInfoSheetFocusSection('default');
    setInfoSheetOpen(true);
  }, []);

  const handleOpenAdvisorConfigFromComposer = useCallback(() => {
    setInfoSheetFocusSection('advisor');
    setInfoSheetFocusNonce((n) => n + 1);
    setInfoSheetOpen(true);
  }, []);

  const handlePatchedPmAdvisor = useCallback(
    (nextAdvisor: PmAdvisorState) => {
      if (!activePm) return;
      patchPmRecord(activePm, { advisor: nextAdvisor });
    },
    [activePm, patchPmRecord],
  );

  const settingsPm = screen === 'conversation' ? activePm : null;
  const infoSheetGlobalAdvisor = useMemo(
    () => resolveMachineAdvisorConfig(mergedState, settingsPm?.machine),
    [mergedState, settingsPm?.machine],
  );
  const infoSheetProfiles = useMemo(
    () => resolveMachineProfiles(mergedState, settingsPm?.machine),
    [mergedState, settingsPm?.machine],
  );

  const showConnectionBanner =
    hostsLoaded &&
    hosts.length > 0 &&
    ((connectionStatus === 'reconnecting' && showReconnecting) ||
      connectionStatus === 'offline' ||
      connectionStatus === 'unauthorized');

  const effectiveScreen: MobileScreen =
    screen === 'pair'
      ? 'pair'
      : !hostsLoaded
        ? 'home'
        : hosts.length === 0
          ? 'pair'
          : screen === 'quick-conversation' && !activeQuickId
            ? 'home'
            : screen;

  useEffect(() => {
    setConversationSurfaceSuppressed('mobile-shell', effectiveScreen !== 'conversation');
    return () => setConversationSurfaceSuppressed('mobile-shell', false);
  }, [effectiveScreen, setConversationSurfaceSuppressed]);

  const hasSheetOpen =
    effectiveScreen !== 'pair' &&
    Boolean(
      tokensSheetScope !== null ||
        infoSheetOpen ||
        newProjectOpen ||
        (effectiveScreen === 'conversation' && workbenchOpen) ||
        (effectiveScreen === 'quick-conversation' && quickSheetOpen) ||
        (effectiveScreen === 'home' && homeQuickDispatchOpen),
    );

  const canEdgeSwipeBack = Boolean(
    (effectiveScreen === 'conversation' ||
      effectiveScreen === 'quick-list' ||
      effectiveScreen === 'quick-conversation' ||
      (effectiveScreen === 'pair' && hosts.length > 0)) &&
      !hasSheetOpen &&
      !actionMenuOpen &&
      !lightboxImage,
  );
  const canEdgeSwipeBackRef = useRef(canEdgeSwipeBack);
  canEdgeSwipeBackRef.current = canEdgeSwipeBack;
  const edgeSwipePhaseRef = useRef(edgeSwipePhase);
  edgeSwipePhaseRef.current = edgeSwipePhase;
  const popBackTarget: 'home' | 'quick-list' | 'conversation' =
    effectiveScreen === 'quick-conversation'
      ? quickReturnScreen
      : effectiveScreen === 'quick-list'
        ? quickListReturnScreen
        : 'home';
  const popBackTargetRef = useRef(popBackTarget);
  popBackTargetRef.current = popBackTarget;

  // Android system back button & gesture back handler (invoked by `MainActivity.kt` via `window.__DUDU_HANDLE_BACK__`)
  const backStateRef = useRef({
    hasLightbox: false,
    newProjectOpen: false,
    tokensSheetOpen: false,
    infoSheetOpen: false,
    screen: effectiveScreen,
    hostsCount: hosts.length,
    quickReturnScreen,
    quickListReturnScreen,
  });
  backStateRef.current = {
    hasLightbox: Boolean(lightboxImage),
    newProjectOpen: Boolean(newProjectOpen && effectiveScreen !== 'pair'),
    tokensSheetOpen: tokensSheetScope !== null,
    infoSheetOpen,
    screen: effectiveScreen,
    hostsCount: hosts.length,
    quickReturnScreen,
    quickListReturnScreen,
  };

  const handleAndroidBack = useCallback((): boolean => {
    const state = backStateRef.current;
    const shellAction = resolveMobileBackAction({
      ...state,
      hasChildOverlay: false,
    });

    if (shellAction.kind === 'close-lightbox') {
      setLightboxImage(null);
      return true;
    }
    if (shellAction.kind === 'close-new-project') {
      setNewProjectOpen(false);
      return true;
    }
    if (shellAction.kind === 'close-tokens-sheet') {
      setTokensSheetScope(null);
      return true;
    }
    if (shellAction.kind === 'close-info-sheet') {
      setInfoSheetOpen(false);
      return true;
    }

    if (childBackHandlerRef.current?.()) {
      return true;
    }

    if (shellAction.kind === 'navigate') {
      setWorkbenchOpen(false);
      setQuickSheetOpen(false);
      setActionMenuOpen(false);
      setScreen(shellAction.target);
      return true;
    }

    return false;
  }, [setLightboxImage, setNewProjectOpen]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const win = window as unknown as {
      __DUDU_HANDLE_BACK__?: () => boolean;
    };
    win.__DUDU_HANDLE_BACK__ = handleAndroidBack;
    const onBackEvent = () => {
      handleAndroidBack();
    };
    window.addEventListener('dudu:android-back', onBackEvent);
    return () => {
      if (win.__DUDU_HANDLE_BACK__ === handleAndroidBack) {
        delete win.__DUDU_HANDLE_BACK__;
      }
      window.removeEventListener('dudu:android-back', onBackEvent);
    };
  }, [handleAndroidBack]);

  const applyEdgeSwipeFrame = useCallback((dx: number, width: number) => {
    const safeW = Math.max(240, width || 390);
    const clampedDx = Math.max(0, Math.min(safeW, dx));
    const progress = clampedDx / safeW;
    edgeSwipeDxRef.current = clampedDx;
    edgeSwipeWidthRef.current = safeW;

    const topEl = topScreenRef.current;
    if (topEl) {
      topEl.style.transition = 'none';
      topEl.style.transform = `translate3d(${clampedDx.toFixed(1)}px, 0, 0)`;
    }
    const underEl = underScreenRef.current;
    if (underEl) {
      underEl.style.transition = 'none';
      underEl.style.transform = `translate3d(${(-24 * (1 - progress)).toFixed(2)}%, 0, 0)`;
    }
    const dimEl = underDimRef.current;
    if (dimEl) {
      dimEl.style.transition = 'none';
      dimEl.style.opacity = String(((1 - progress) * 0.2).toFixed(3));
    }
  }, []);

  const clearEdgeInlineStyles = useCallback(() => {
    const topEl = topScreenRef.current;
    if (topEl) {
      topEl.style.transition = '';
      topEl.style.transform = '';
    }
    const underEl = underScreenRef.current;
    if (underEl) {
      underEl.style.transition = '';
      underEl.style.transform = '';
    }
    const dimEl = underDimRef.current;
    if (dimEl) {
      dimEl.style.transition = '';
      dimEl.style.opacity = '';
    }
  }, []);

  // Sync first drag frame as soon as the underlying Home preview layer mounts
  useLayoutEffect(() => {
    if (edgeSwipePhase === 'dragging') {
      applyEdgeSwipeFrame(edgeSwipeDxRef.current, edgeSwipeWidthRef.current);
    }
  }, [edgeSwipePhase, applyEdgeSwipeFrame]);

  // Reset edge-swipe state whenever screen changes
  useEffect(() => {
    if (edgeSettleTimerRef.current !== null) {
      window.clearTimeout(edgeSettleTimerRef.current);
      edgeSettleTimerRef.current = null;
    }
    clearEdgeInlineStyles();
    setEdgeSwipePhase('idle');
  }, [effectiveScreen, clearEdgeInlineStyles]);

  // Native Interactive Left-Edge Swipe Back listener (`touchmove` non-passive only when edge drag locks)
  useEffect(() => {
    const routerEl = routerRef.current;
    if (!routerEl) return;

    const tracker = new VelocityTracker(100);
    let startX = 0;
    let startY = 0;
    let width = 390;
    let localPhase: 'idle' | 'pending' | 'dragging' | 'ignored' = 'idle';

    const clearTimer = () => {
      if (edgeSettleTimerRef.current !== null) {
        window.clearTimeout(edgeSettleTimerRef.current);
        edgeSettleTimerRef.current = null;
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      if (
        !canEdgeSwipeBackRef.current ||
        edgeSwipePhaseRef.current === 'completing' ||
        e.touches.length !== 1 ||
        hasActiveTextSelection()
      ) {
        localPhase = 'ignored';
        return;
      }
      const touch = e.touches[0];
      if (!touch) return;
      const rect = routerEl.getBoundingClientRect();
      const relX = touch.clientX - rect.left;
      if (relX > EDGE_SWIPE_ZONE_PX) {
        localPhase = 'ignored';
        return;
      }
      if (hasScrollableHorizontalAncestor(e.target, routerEl, 'edge-back')) {
        localPhase = 'ignored';
        return;
      }

      clearTimer();
      startX = touch.clientX;
      startY = touch.clientY;
      width = rect.width || window.innerWidth || 390;
      edgeSwipeWidthRef.current = width;
      edgeSwipeDxRef.current = 0;
      tracker.reset(startX, startY, e.timeStamp || Date.now());
      localPhase = 'pending';
    };

    const onTouchMove = (e: TouchEvent) => {
      if (localPhase === 'idle' || localPhase === 'ignored' || e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (!touch) return;

      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);

      if (localPhase === 'pending') {
        if (hasActiveTextSelection()) {
          localPhase = 'ignored';
          return;
        }
        if (absX < GESTURE_LOCK_SLOP_PX && absY < GESTURE_LOCK_SLOP_PX) return;
        if (dx > 0 && dx > absY * 1.25) {
          localPhase = 'dragging';
          if (typeof document !== 'undefined') {
            const active = document.activeElement as HTMLElement | null;
            if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
              active.blur();
            }
          }
          edgeSwipeDxRef.current = Math.max(0, dx);
          setEdgeSwipePhase('dragging');
        } else {
          localPhase = 'ignored';
          return;
        }
      }

      if (localPhase === 'dragging') {
        if (e.cancelable) {
          e.preventDefault();
        }
        tracker.add(touch.clientX, touch.clientY, e.timeStamp || Date.now());
        applyEdgeSwipeFrame(dx, width);
      }
    };

    const finishEdge = (cancelled: boolean) => {
      const wasDragging = localPhase === 'dragging';
      localPhase = 'idle';
      if (!wasDragging) return;

      const { vx } = tracker.velocity();
      const dx = edgeSwipeDxRef.current;
      const commit = !cancelled && shouldCommitEdgePop(dx, width, vx);
      const reduced = prefersReducedMotion();

      clearTimer();

      if (commit) {
        const dest = popBackTargetRef.current;
        if (reduced) {
          clearEdgeInlineStyles();
          setEdgeSwipePhase('idle');
          setWorkbenchOpen(false);
          setQuickSheetOpen(false);
          setActionMenuOpen(false);
          setScreen(dest);
          return;
        }

        setEdgeSwipePhase('completing');
        const topEl = topScreenRef.current;
        const underEl = underScreenRef.current;
        const dimEl = underDimRef.current;
        if (topEl) {
          topEl.style.transition = `transform 220ms ${IOS_SPRING_EASE}`;
          topEl.style.transform = 'translate3d(100%, 0, 0)';
        }
        if (underEl) {
          underEl.style.transition = `transform 220ms ${IOS_SPRING_EASE}`;
          underEl.style.transform = 'translate3d(0, 0, 0)';
        }
        if (dimEl) {
          dimEl.style.transition = `opacity 220ms ${IOS_SPRING_EASE}`;
          dimEl.style.opacity = '0';
        }
        edgeSettleTimerRef.current = window.setTimeout(() => {
          edgeSettleTimerRef.current = null;
          // Keep top screen offscreen until React unmounts it (`useEffect` clears inline styles on screen change)
          setEdgeSwipePhase('idle');
          setWorkbenchOpen(false);
          setQuickSheetOpen(false);
          setActionMenuOpen(false);
          setScreen(dest);
        }, 230);
        return;
      }

      if (reduced) {
        clearEdgeInlineStyles();
        setEdgeSwipePhase('idle');
        return;
      }

      setEdgeSwipePhase('cancelling');
      const topEl = topScreenRef.current;
      const underEl = underScreenRef.current;
      const dimEl = underDimRef.current;
      if (topEl) {
        topEl.style.transition = `transform 210ms ${IOS_SPRING_EASE}`;
        topEl.style.transform = 'translate3d(0, 0, 0)';
      }
      if (underEl) {
        underEl.style.transition = `transform 210ms ${IOS_SPRING_EASE}`;
        underEl.style.transform = 'translate3d(-24%, 0, 0)';
      }
      if (dimEl) {
        dimEl.style.transition = `opacity 210ms ${IOS_SPRING_EASE}`;
        dimEl.style.opacity = '0.2';
      }
      edgeSettleTimerRef.current = window.setTimeout(() => {
        edgeSettleTimerRef.current = null;
        clearEdgeInlineStyles();
        setEdgeSwipePhase('idle');
      }, 220);
    };

    const onTouchEnd = () => finishEdge(false);
    const onTouchCancel = () => finishEdge(true);

    routerEl.addEventListener('touchstart', onTouchStart, { passive: true });
    routerEl.addEventListener('touchmove', onTouchMove, { passive: false });
    routerEl.addEventListener('touchend', onTouchEnd, { passive: true });
    routerEl.addEventListener('touchcancel', onTouchCancel, { passive: true });

    return () => {
      clearTimer();
      routerEl.removeEventListener('touchstart', onTouchStart);
      routerEl.removeEventListener('touchmove', onTouchMove);
      routerEl.removeEventListener('touchend', onTouchEnd);
      routerEl.removeEventListener('touchcancel', onTouchCancel);
    };
  }, [applyEdgeSwipeFrame, clearEdgeInlineStyles]);

  const showHomeUnderlay =
    effectiveScreen !== 'home' &&
    popBackTarget === 'home' &&
    edgeSwipePhase !== 'idle' &&
    hosts.length > 0;
  const showQuickListUnderlay =
    effectiveScreen === 'quick-conversation' &&
    popBackTarget === 'quick-list' &&
    edgeSwipePhase !== 'idle' &&
    hosts.length > 0;
  const showConversationUnderlay =
    (effectiveScreen === 'quick-conversation' || effectiveScreen === 'quick-list') &&
    popBackTarget === 'conversation' &&
    edgeSwipePhase !== 'idle' &&
    hosts.length > 0;

  return (
    <div
      ref={shellRef}
      data-testid="mobile-shell"
      data-theme={theme}
      data-screen={effectiveScreen}
      data-has-sheet={hasSheetOpen ? 'true' : 'false'}
      style={
        {
          width: '100%',
          height: '100dvh',
          minHeight: '100dvh',
          paddingLeft: 'max(env(safe-area-inset-left), var(--android-safe-left, 0px))',
          paddingRight: 'max(env(safe-area-inset-right), var(--android-safe-right, 0px))',
          '--mobile-safe-top': 'max(env(safe-area-inset-top), var(--android-safe-top, 0px))',
          '--mobile-safe-bottom': 'max(env(safe-area-inset-bottom), var(--android-safe-bottom, 0px))',
          '--mobile-header-safe-top': showConnectionBanner
            ? '0px'
            : 'max(env(safe-area-inset-top), var(--android-safe-top, 0px))',
          backgroundColor: 'var(--m-bg)',
          color: 'var(--m-ink)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          position: 'relative',
        } as React.CSSProperties
      }
    >
      {/* Vaul Background Canvas — scales down smoothly whenever any bottom sheet is open */}
      <div className="mobile-app-canvas">
        {/* Top Subtle Connection Status Banner (`reconnecting` | `offline` | `unauthorized`) */}
        {showConnectionBanner && (
          <div
            data-testid="mobile-connection-banner"
            style={{
              minHeight: 'calc(38px + var(--mobile-safe-top, env(safe-area-inset-top)))',
              padding: 'calc(6px + var(--mobile-safe-top, env(safe-area-inset-top))) 14px 6px',
              backgroundColor: 'var(--m-surface)',
              borderBottom: '1px solid var(--m-line-strong)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexShrink: 0,
              zIndex: 30,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
              {connectionStatus === 'reconnecting' ? (
                <Loader2
                  size={14}
                  className="spinner"
                  style={{ color: 'var(--m-dot-wait)', flexShrink: 0 }}
                />
              ) : connectionStatus === 'unauthorized' ? (
                <KeyRound size={14} style={{ color: 'var(--m-dot-warn)', flexShrink: 0 }} />
              ) : (
                <WifiOff size={14} style={{ color: 'var(--m-dot-wait)', flexShrink: 0 }} />
              )}

              <span
                style={{
                  fontSize: 12.5,
                  fontWeight: 500,
                  color: 'var(--m-ink)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {connectionStatus === 'reconnecting'
                  ? zh
                    ? '正在重新连接主机网关…'
                    : 'Reconnecting to host gateway…'
                  : connectionStatus === 'unauthorized'
                    ? zh
                      ? '主机授权已失效，请重新配对'
                      : 'Host token expired — please re-pair'
                    : zh
                      ? '当前离线，显示最近缓存快照'
                      : 'Offline — showing last cached snapshot'}
              </span>
            </div>

            {connectionStatus === 'unauthorized' ? (
              <button
                type="button"
                data-testid="connection-banner-repair-btn"
                onClick={handleOpenRepair}
                style={{
                  height: 26,
                  padding: '0 10px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-cta-bg)',
                  color: 'var(--m-cta-ink)',
                  fontSize: 11.5,
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  flexShrink: 0,
                }}
              >
                <AlertTriangle size={11.5} />
                <span>{zh ? '重新配对' : 'Re-pair'}</span>
              </button>
            ) : (
              <button
                type="button"
                data-testid="connection-banner-retry-btn"
                disabled={retryingConnection}
                onClick={() => void handleRetryConnection()}
                style={{
                  height: 26,
                  padding: '0 10px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  border: '1px solid var(--m-line)',
                  color: 'var(--m-ink)',
                  fontSize: 11.5,
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  flexShrink: 0,
                }}
              >
                <RefreshCw size={11.5} className={retryingConnection ? 'spinner' : ''} />
                <span>{zh ? '重试' : 'Retry'}</span>
              </button>
            )}
          </div>
        )}

        {/* Single-Stack Screen Router with Interactive Left-Edge Swipe Back */}
        <div
          ref={routerRef}
          data-testid="mobile-screen-router"
          data-edge-swipe-phase={edgeSwipePhase}
          style={{
            position: 'relative',
            flex: 1,
            minHeight: 0,
            width: '100%',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          {/* Underlying Home Screen (active on `home` OR parallax preview layer during interactive edge-swipe back) */}
          {(effectiveScreen === 'home' || showHomeUnderlay) && (
            <div
              key="mobile-home-screen"
              ref={showHomeUnderlay ? underScreenRef : undefined}
              data-testid={showHomeUnderlay ? 'mobile-edge-underlay-home' : undefined}
              className={
                showHomeUnderlay
                  ? 'm-edge-screen-layer m-edge-screen-layer--under'
                  : 'm-edge-screen-layer'
              }
              aria-hidden={showHomeUnderlay || undefined}
              style={{ zIndex: 1 }}
            >
              <MobileHomeView key={JSON.stringify([activeHost?.id, projectChats.hostId])}
                hosts={hosts}
                activeHost={activeHost}
                connectionStatus={connectionStatus}
                tokenData={tokenData}
                portalContainer={portalContainer}
                previewOnly={showHomeUnderlay}
                onSheetOpenChange={setHomeQuickDispatchOpen}
                onOpenHostSwitcher={openHostSwitcher}
                onOpenNewProject={() => setNewProjectOpen(true)}
                onOpenProjectInfo={handleOpenProjectInfoDefault}
                onOpenTokens={(scope) => setTokensSheetScope(scope || '__all__')}
                onSelectProject={handleSelectProjectFromHome}
                onJumpToTriageQuestion={handleJumpToTriageQuestion}
                onOpenQuickList={handleOpenQuickList}
                onOpenQuickSession={(qId, rec) => handleOpenQuickSession(qId, rec, 'home')}
                onRegisterBackHandler={showHomeUnderlay ? undefined : registerChildBackHandler}
              />
              {showHomeUnderlay && (
                <div ref={underDimRef} aria-hidden="true" className="m-edge-screen-dim" />
              )}
            </div>
          )}

          {/* Parallax Quick-List Underlay when edge-swiping back from `quick-conversation` */}
          {showQuickListUnderlay && (
            <div
              key="mobile-quick-list-underlay"
              ref={underScreenRef}
              className="m-edge-screen-layer m-edge-screen-layer--under"
              aria-hidden="true"
              style={{ zIndex: 1 }}
            >
              <MobileQuickListView
                activeHost={activeHost}
                previewOnly
                onBack={() => setScreen('home')}
                onSelectQuick={(qId, rec) => handleOpenQuickSession(qId, rec, 'quick-list')}
              />
              <div ref={underDimRef} aria-hidden="true" className="m-edge-screen-dim" />
            </div>
          )}

          {/* Parallax Conversation Underlay when edge-swiping back from Quick List or Quick Conversation to Project Conversation */}
          {showConversationUnderlay && (
            <div
              key="mobile-conversation-underlay"
              ref={underScreenRef}
              data-testid="mobile-edge-underlay-conversation"
              className="m-edge-screen-layer m-edge-screen-layer--under"
              aria-hidden="true"
              style={{ zIndex: 1 }}
            >
              <MobileConversationView
                onBackToProjects={() => setScreen('home')}
                portalContainer={portalContainer}
              />
              <div ref={underDimRef} aria-hidden="true" className="m-edge-screen-dim" />
            </div>
          )}

          {/* Top Pushed Screen (`pair` | `conversation` | `quick-list` | `quick-conversation`) */}
          {effectiveScreen !== 'home' && (
            <div
              key={effectiveScreen}
              ref={topScreenRef}
              data-testid="mobile-top-screen-layer"
              data-edge-swiping={edgeSwipePhase !== 'idle' ? 'true' : 'false'}
              className="m-edge-screen-layer m-edge-screen-layer--top"
            >
              {effectiveScreen === 'pair' ? (
                <MobilePairView
                  hosts={hosts}
                  activeHostId={activeHostId}
                  connectionStatus={connectionStatus}
                  prefill={pairPrefill}
                  lang={lang}
                  theme={theme}
                  onToggleLang={handleToggleLang}
                  onCycleTheme={handleToggleDarkLight}
                  onPaired={handlePaired}
                  onSelectHost={handleSelectHost}
                  onUpdateHost={handleUpdateHost}
                  onRemoveHost={handleRemoveHost}
                  onBack={hosts.length > 0 ? () => setScreen('home') : undefined}
                  onRegisterBackHandler={registerChildBackHandler}
                />
              ) : effectiveScreen === 'quick-list' ? (
                <MobileQuickListView
                  key={quickListPrefill ? `ql-${quickListPrefill.nonce}` : 'ql-default'}
                  activeHost={activeHost}
                  initialProjectSlug={quickListPrefill?.projectSlug ?? null}
                  initialMachine={quickListPrefill?.machine ?? null}
                  focusNew={Boolean(quickListPrefill?.focusNew)}
                  onBack={() => {
                    setActionMenuOpen(false);
                    setScreen(quickListReturnScreen);
                  }}
                  onSelectQuick={(qId, rec) => handleOpenQuickSession(qId, rec, 'quick-list')}
                  onSelectProject={handleSelectProjectFromHome}
                  onActionMenuOpenChange={setActionMenuOpen}
                  onRegisterBackHandler={registerChildBackHandler}
                />
              ) : effectiveScreen === 'quick-conversation' && activeQuickId ? (
                <MobileQuickConversationView
                  key={activeQuickId}
                  quickId={activeQuickId}
                  initialSession={optimisticQuickSession}
                  portalContainer={portalContainer}
                  onBack={() => {
                    setQuickSheetOpen(false);
                    setActionMenuOpen(false);
                    setScreen(quickReturnScreen);
                  }}
                  onPromoted={handlePromotedQuickSession}
                  onDeleted={() => {
                    setQuickSheetOpen(false);
                    setActionMenuOpen(false);
                    setActiveQuickId(null);
                    setScreen(quickReturnScreen);
                  }}
                  onSheetOpenChange={setQuickSheetOpen}
                  onActionMenuOpenChange={setActionMenuOpen}
                  onRegisterBackHandler={registerChildBackHandler}
                />
              ) : (
                <MobileConversationView
                  onStatusReadyChange={setReadyConversation}
                  onBackToProjects={() => {
                    setWorkbenchOpen(false);
                    setActionMenuOpen(false);
                    setScreen('home');
                  }}
                  focusRequest={focusRequest}
                  portalContainer={portalContainer}
                  onWorkbenchOpenChange={setWorkbenchOpen}
                  onActionMenuOpenChange={setActionMenuOpen}
                  onOpenProjectInfo={handleOpenProjectInfoDefault}
                  onOpenAdvisorConfig={handleOpenAdvisorConfigFromComposer}
                  onOpenTokens={(scope) => setTokensSheetScope(scope || '__all__')}
                  onOpenQuickSession={(qId, rec) =>
                    handleOpenQuickSession(qId, rec, 'conversation')
                  }
                  onNewProjectQuickSession={(projectSlug, pmMachine) =>
                    handleOpenQuickList({
                      projectSlug,
                      machine: pmMachine || '',
                      focusNew: true,
                      from: 'conversation',
                    })
                  }
                  onRegisterBackHandler={registerChildBackHandler}
                />
              )}
            </div>
          )}
        </div>
      </div>

      {/* Shared Board Token Analytics Sheet */}
      <MobileTokensSheet
        open={tokensSheetScope !== null}
        initialScope={tokensSheetScope || '__all__'}
        activePm={activePm}
        pms={mergedState.pms}
        lang={lang}
        tokenData={tokenData}
        onRefreshTokens={syncTokenAnalytics}
        onClose={() => setTokensSheetScope(null)}
        onOpenThread={handleOpenThreadFromTokens}
      />

      {/* Shared Project & Host Info / Settings Sheet */}
      <MobileProjectInfoSheet
        open={infoSheetOpen}
        pmStatusReady={!loading && terminalsLoaded && (effectiveScreen !== 'conversation' || readyConversation === activePm?.name)}
        pm={settingsPm}
        pmTerm={settingsPm ? terminalFor({ ...settingsPm, type: 'pm' }, terminals, settingsPm.machine) : undefined}
        pms={mergedState.pms}
        activeHost={activeHost}
        connectionStatus={connectionStatus}
        lang={lang}
        theme={theme}
        tokenData={tokenData}
        globalAdvisor={infoSheetGlobalAdvisor}
        profiles={infoSheetProfiles}
        focusSection={infoSheetFocusSection}
        focusNonce={infoSheetFocusNonce}
        onClose={() => {
          setInfoSheetOpen(false);
          setInfoSheetFocusSection('default');
        }}
        onToggleTheme={handleToggleDarkLight}
        onToggleLang={handleToggleLang}
        onOpenTokens={(scope) => setTokensSheetScope(scope || '__all__')}
        onOpenHostSwitcher={openHostSwitcher}
        onRefresh={handleRefreshAllFromSheet}
        onRefreshAdvisorState={handleRefreshAdvisorFromSheet}
        onPatchedPmAdvisor={settingsPm ? handlePatchedPmAdvisor : undefined}
        onOpenThreads={
          effectiveScreen === 'conversation'
            ? () => {
                setFocusRequest({
                  taskId: activePm ? mergedState.tasks.find((tk) => tk.pm === activePm.name)?.id ?? null : null,
                  questionKey: null,
                  openThreadSheet: true,
                  nonce: Date.now(),
                });
              }
            : undefined
        }
      />

      {/* Shared Mobile New Project Sheet */}
      <MobileNewProjectSheet key={projectChats.hostId}
        open={newProjectOpen && effectiveScreen !== 'pair'}
        activeHost={activeHost}
        connectionStatus={connectionStatus}
        portalContainer={portalContainer}
        onClose={() => setNewProjectOpen(false)}
        onCreated={handleProjectCreated}
      />

      {/* Shared Lightbox Modal for Tapped Inline Images */}
      <ImageLightboxModal />
    </div>
  );
}

export default MobileShell;
