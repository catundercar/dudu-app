import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import tauriBridge from '../bridge/tauri';
import { readProjectTags, saveProjectTags, type ProjectTags } from '../domain/projectTags';
import {
  projectsSnapshotScope,
  readProjectsSnapshot,
  writeProjectsSnapshot,
  type ProjectsSnapshot,
} from './projectsSnapshotCache';
import type {
  BootstrapInfo,
  CommandResult,
  HcMachine,
  HcTerminal,
  PmRecord,
  PmStatePayload,
  QuickSessionRecord,
  SetupStatusPayload,
  TrayNavigateEvent,
  TrayWaitingItem,
  WorkbenchEventPayload,
  WorkbenchLeaseState,
} from '../bridge/types';
import {
  type AdaptiveLayoutState,
  type AdaptiveSidebarCoordinationState,
  APP_ZOOM_DEFAULT,
  activateSideTab,
  applyWorkbenchEventToSidePanel,
  backToIndex,
  BOARD_VIEW_MODE_STORAGE_KEY,
  type BoardViewMode,
  clampAppZoom,
  closeSidePanel,
  createSidePanelState,
  deriveWorkbenchTabTitle,
  dismissAdaptiveSidebarDrawer,
  EMPTY_PM_REPLY_CURSOR,
  extractLatestPmReplyCursorForProject,
  extractWorkbenchShells,
  fileName,
  foldReviews,
  hasUnreadPmReply,
  latestPmReplyText,
  type Lang,
  machineClockOffsetMs,
  makePmUnreadScopeKey,
  makeSidePanelStorageKey,
  makeWorkbenchScopeKey,
  matchAppZoomShortcut,
  matchWorkbenchShortcut,
  type MergedPmState,
  mergeMachineStates,
  mergePmReplyCursors,
  migrateBoardViewMode,
  normalizeHcList,
  normalizeLang,
  openLauncherTab,
  openSideTab,
  openWorkbenchToolTab,
  type PanelMode,
  type PanelSizes,
  type PendingMention,
  type PmReplyCursor,
  pmReplyCursorsEqual,
  projectDisplayName,
  type ProjectListGroupMode,
  readCollapsedMachineGroups,
  readPanelSizes,
  readProjectListGroupMode,
  readQuickOpenTabs,
  readShowLibraryMemoryTabs,
  readSidePanelTabs,
  readStoredAppZoom,
  readStoredPmReplyCursors,
  readStoredSidebarWidth,
  reconcileAdaptiveSidebar,
  shouldCloseRightWorkbenchOnLeftOpen,
  resetPanelModeSize,
  resolveAdaptiveLayout,
  resolveProjectSlug,
  resolveQuickLiveState,
  resolveSidebarWidth,
  savePanelSizes,
  saveQuickOpenTabs,
  saveShowLibraryMemoryTabs,
  saveSidePanelTabs,
  saveStoredAppZoom,
  saveStoredSidebarWidth,
  setIndexTab,
  type SidePanelState,
  type SideTab,
  stepAppZoom,
  type StoredPmReplyCursor,
  type ThemeName,
  THEME_NAMES,
  toggleAdaptiveSidebar,
  updatePanelSizes,
  type WorkbenchHostScope,
  type WorkbenchShellSession,
  type WorkbenchToolKind,
  withMention,
  writeCollapsedMachineGroups,
  writeProjectListGroupMode,
  writeStoredPmReplyCursors,
} from '../domain';
import {
  LEGACY_ENV_DISMISSED_KEY,
  readOnboardingRecord,
  shouldAutoOpenOnboarding,
  type OnboardingVariant,
} from '../domain/onboarding';
import { clearHostComposerItems } from '../components/conversation/quoteStack';
import { clearTranscriptConversationCache } from './conversationStore';
import { ProjectChatCache } from './projectChat';

export interface LightboxTarget {
  src: string;
  path?: string;
  machine?: string | null;
  alt?: string;
}

export interface WorkbenchToastNotice {
  id: string;
  projectKey: string;
  projectLabel: string;
  sessionId: string;
  tabKey: string | null;
  op: string;
  url: string;
  title: string;
  ts: number;
}

interface SelectProjectOptions {
  threadId?: string | null;
  agentKey?: string;
  helperKey?: string | null;
  helperTitle?: string;
  helperPayload?: Record<string, unknown>;
  openDiff?: boolean;
  view?: 'board' | 'folders' | 'advisor';
}

export interface AppContextValue {
  hostId: string;
  projectChats: ProjectChatCache;
  bootstrap: BootstrapInfo | null;
  localState: PmStatePayload;
  remoteStates: Record<string, PmStatePayload>;
  mergedState: MergedPmState;
  terminals: HcTerminal[];
  terminalsLoaded: boolean;
  machines: HcMachine[];
  setupStatus: SetupStatusPayload | null;
  loading: boolean;
  remoteLoaded: boolean;
  /** First fetch for the active host finished: an empty project list is now real. */
  projectsLoaded: boolean;
  error: string | null;
  ledgerTick: number;
  projectLedgerTick: number;
  quickLedgerTick: number;
  remoteTick: number;

  lang: Lang;
  setLang: (lang: Lang) => void;
  theme: ThemeName;
  setTheme: (theme: ThemeName) => void;
  appZoom: number;
  appZoomSupported: boolean;
  setAppZoom: (zoom: number) => void;
  zoomAppIn: () => void;
  zoomAppOut: () => void;
  resetAppZoom: () => void;

  adaptiveLayout: AdaptiveLayoutState;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: React.Dispatch<React.SetStateAction<boolean>>;
  toggleSidebar: () => void;
  sidebarDrawerOpen: boolean;
  setSidebarDrawerOpen: (open: boolean) => void;
  dismissSidebarDrawer: () => void;
  sidebarWidth: number;
  setSidebarWidth: (widthPx: number) => void;
  resetSidebarWidth: () => void;
  rightWorkbenchOpen: boolean;
  activeWorkbenchScope: WorkbenchHostScope | null;

  activePage: 'project' | 'board' | 'quick';
  boardViewMode: BoardViewMode;
  setBoardViewMode: (mode: BoardViewMode) => void;
  projectGroupMode: ProjectListGroupMode;
  setProjectGroupMode: (mode: ProjectListGroupMode) => void;
  projectTagScope: string;
  projectTags: ProjectTags;
  updateProjectTags: (key: string, tags: string[]) => void;
  collapsedMachineGroups: string[];
  toggleMachineGroupCollapsed: (machineKey: string) => void;
  boardScopePm: string;
  headerRequest: { project: string; view: 'folders' | 'advisor' } | null;
  clearHeaderRequest: () => void;
  activeProjectKey: string | null;
  activePm: PmRecord | null;
  activeQuickId: string | null;
  openQuickTabIds: string[];
  quickComposerFocusTick: number;
  quickNewProjectPrefill: { projectSlug: string; machine: string; nonce: number } | null;
  unreadPmProjects: Readonly<Record<string, boolean>>;
  unreadQuickSessions: Readonly<Record<string, boolean>>;
  markQuickRead: (quickId: string) => void;
  workbenchBadgesByProject: Readonly<Record<string, number>>;
  workbenchLeaseBySession: Readonly<Record<string, WorkbenchLeaseState>>;
  workbenchToast: WorkbenchToastNotice | null;
  dismissWorkbenchToast: () => void;
  viewWorkbenchToast: () => void;
  activeViewingProjectKey: string | null;
  markProjectRead: (projectKey: string, extraCursor?: PmReplyCursor | null) => void;
  setConversationSurfaceSuppressed: (owner: string, suppressed: boolean) => void;

  selectProject: (pmKey: string, opts?: SelectProjectOptions) => void;
  openQuickWorkspace: (opts?: {
    quickId?: string | null;
    focusNew?: boolean;
    projectSlug?: string | null;
    machine?: string | null;
  }) => void;
  selectQuickSession: (quickId: string | null) => void;
  closeQuickTab: (quickId: string) => void;
  toggleGlobalBoard: () => void;
  switchProjectSubView: (view: 'conversation' | 'board') => void;

  newProjectOpen: boolean;
  setNewProjectOpen: (open: boolean) => void;
  archiveTargetPm: PmRecord | null;
  setArchiveTargetPm: (pm: PmRecord | null) => void;
  renameTargetPm: PmRecord | null;
  setRenameTargetPm: (pm: PmRecord | null) => void;
  searchOpen: boolean;
  setSearchOpen: (open: boolean) => void;
  lightboxImage: LightboxTarget | null;
  setLightboxImage: (target: LightboxTarget | null) => void;
  gatewaySettingsOpen: boolean;
  setGatewaySettingsOpen: (open: boolean) => void;
  settingsInitialTab: 'pairing' | 'push' | 'preferences';
  openSettingsModal: (tab?: 'pairing' | 'push' | 'preferences') => void;
  showLibraryMemoryTabs: boolean;
  setShowLibraryMemoryTabs: (show: boolean) => void;
  machinesModalOpen: boolean;
  setMachinesModalOpen: (open: boolean) => void;
  envSetupModalOpen: boolean;
  setEnvSetupModalOpen: (open: boolean) => void;
  /** First-run setup (onboarding v2) is showing, and in which shell. */
  onboardingOpen: boolean;
  onboardingVariant: OnboardingVariant;
  openOnboarding: (variant?: OnboardingVariant) => void;
  closeOnboarding: () => void;
  tokenUsageOpen: boolean;
  tokenUsageScope: string;
  setTokenUsageOpen: (open: boolean) => void;
  openTokenUsage: (scope?: string) => void;

  sidePanel: SidePanelState;
  panelSizes: PanelSizes;
  dispatchSidePanel: (updater: (prev: SidePanelState) => SidePanelState) => void;
  openLauncherInPanel: (paneId?: string) => void;
  openWorkbenchTool: (
    kind: WorkbenchToolKind | 'library-index' | 'memory-index',
    opts?: { title?: string; payload?: Record<string, unknown>; paneId?: string },
  ) => void;
  openThreadInPanel: (
    taskId: string,
    opts?: { title?: string; openDiff?: boolean; pinned?: boolean; agentKey?: string },
  ) => void;
  openHelperInPanel: (
    helperKey: string,
    opts?: { title?: string; pinned?: boolean; payload?: Record<string, unknown> },
  ) => void;
  focusHelpersInPanel: () => void;
  helpersFocusRequest: { project: string; nonce: number } | null;
  clearHelpersFocusRequest: () => void;
  composerMentionRequest: {
    project: string;
    mentions: PendingMention[];
    focusComposer?: boolean;
    nonce: number;
  } | null;
  addMentionToProjectComposer: (
    mention: PendingMention,
    opts?: { project?: string; focusComposer?: boolean },
  ) => void;
  clearComposerMentionRequest: () => void;
  openDocInPanel: (doc: {
    kind: 'doc' | 'memory' | 'repo-file';
    id: string;
    title: string;
    payload?: Record<string, unknown>;
    pinned?: boolean;
  }) => void;
  openLocalFileInPanel: (diskPath: string, title?: string) => void;
  updatePanelWidth: (mode: PanelMode, draggedPx: number, viewWidth: number) => void;
  resetPanelWidth: (mode: PanelMode) => void;

  refreshAll: () => Promise<void>;
  refreshRemote: (opts?: { reset?: boolean }) => Promise<void>;
  refreshTerminals: () => Promise<void>;
  /** Refresh remote projects and terminals after a remote machine changed. */
  refreshMachines: () => Promise<void>;
  /** Re-reads agent setup; resolves to the new status (null when it failed or the host changed). */
  refreshSetup: () => Promise<SetupStatusPayload | null>;
  runSetup: (opts?: { agents?: string[]; uninstall?: boolean }) => Promise<CommandResult>;
  patchPmRecord: (
    target: Pick<PmRecord, 'name' | 'sourceName' | 'slug' | 'machine'>,
    patch: Partial<PmRecord>,
  ) => void;
}

const EMPTY_STATE: PmStatePayload = {
  home: '~/.dudu',
  lang: 'zh',
  pms: [],
  tasks: [],
  quick_sessions: [],
  events: [],
};

const THEME_STORAGE_KEY = 'dudu.theme';
const LANG_STORAGE_KEY = 'dudu.lang';
const LAST_PROJECT_KEY = 'dudu.activeProject';
const SIDEBAR_COLLAPSED_KEY = 'dudu.sidebarCollapsed';
const BOARD_VIEW_MODE_KEY = BOARD_VIEW_MODE_STORAGE_KEY;

const AppContext = createContext<AppContextValue | null>(null);

function readStoredString(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

function readLayoutViewportSize(prev?: { width: number; height: number }): {
  width: number;
  height: number;
} {
  if (typeof window === 'undefined') {
    return { width: 1440, height: 900 };
  }
  const innerW = Number(window.innerWidth || 0);
  const clientW = Number(document.documentElement?.clientWidth || 0);
  const width = innerW > 0 ? innerW : clientW > 0 ? clientW : 1440;

  const innerH = Number(window.innerHeight || 0);
  const clientH = Number(document.documentElement?.clientHeight || 0);
  const rawH = Math.max(innerH, clientH);
  const height = rawH > 0 ? rawH : 900;

  if (prev && Math.abs(width - prev.width) <= 40 && height < prev.height) {
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const tag = active?.tagName;
    const editableFocused =
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      Boolean((active as HTMLElement | null)?.isContentEditable);
    if (editableFocused) {
      return { width, height: prev.height };
    }
  }
  return { width, height };
}

function readHasPairedRemoteHost(): boolean {
  try {
    if (typeof window !== 'undefined' && window.location) {
      const search = window.location.search || '';
      if (search && new URLSearchParams(search).has('pair')) {
        return false;
      }
    }
    if (typeof tauriBridge.listRemoteHosts === 'function') {
      const hosts = tauriBridge.listRemoteHosts();
      if (Array.isArray(hosts)) {
        return hosts.length > 0;
      }
    }
  } catch {
    /* ignore */
  }
  return true;
}

function readBridgeActiveHostId(): string {
  try {
    if (typeof tauriBridge.getActiveHostId === 'function') {
      return String(tauriBridge.getActiveHostId() ?? '').trim();
    }
  } catch {
    /* ignore */
  }
  return '';
}

function projectsSnapshotScopeFor(hostId: string): string {
  const id = String(hostId ?? '').trim();
  if (!id) return '';
  if (id === 'local') return projectsSnapshotScope(id);
  try {
    if (typeof tauriBridge.listRemoteHosts === 'function') {
      const host = tauriBridge.listRemoteHosts().find((h) => h.id === id);
      return host ? projectsSnapshotScope(id, host.baseUrl) : '';
    }
  } catch {
    /* ignore */
  }
  return '';
}

function readHostProjectsSnapshot(hostId: string): ProjectsSnapshot | null {
  return readProjectsSnapshot(projectsSnapshotScopeFor(hostId));
}

// Events arriving before the next read starts share that round's result.
// Later events can schedule another read without extending an earlier caller's wait.
class RefreshQueue {
  private active: Promise<void> | null = null;
  private next: Promise<void> | null = null;

  get busy() {
    return this.active !== null || this.next !== null;
  }

  request(read: () => Promise<void>): Promise<void> {
    if (this.next) return this.next;
    const start = async () => {
      this.next = null;
      this.active = round;
      try {
        await read();
      } finally {
        this.active = null;
      }
    };
    const round: Promise<void> = (this.active ?? Promise.resolve()).then(start, start);
    this.next = round;
    return round;
  }
}

export const LEDGER_STATE_COALESCE_MS = 1_800;
export const HC_TERMINALS_COALESCE_MS = 1_500;

/**
 * Compute a stable content fingerprint for `remoteStates`, ignoring volatile poll-clock
 * fields (`now`, `server_now_ms`, and top-level envelope `at`) so idle 15s remote polls
 * do not bump `remoteTick` and trigger unnecessary remote queries.
 */
export function computeRemoteStatesFingerprint(
  remoteStates: Record<string, PmStatePayload>,
): string {
  const normalized: Record<string, Record<string, unknown>> = {};
  for (const machine of Object.keys(remoteStates).sort()) {
    const raw = remoteStates[machine] as unknown as Record<string, unknown> | null | undefined;
    if (!raw || typeof raw !== 'object') continue;
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k === 'now' || k === 'server_now_ms' || k === 'at') continue;
      copy[k] = v;
    }
    normalized[machine] = copy;
  }
  try {
    return JSON.stringify(normalized, (key, val) =>
      key === 'now' || key === 'server_now_ms' ? undefined : val,
    );
  } catch {
    return String(Date.now());
  }
}

function resolvePmByKey(pms: PmRecord[], key: string | null | undefined): PmRecord | null {
  if (!key || !pms.length) return null;
  const exact = pms.find((p) => p.name === key);
  if (exact) return exact;
  const slashIdx = key.indexOf('/');
  const reqMachine = slashIdx > 0 ? key.slice(0, slashIdx) : '';
  const reqRaw = slashIdx > 0 ? key.slice(slashIdx + 1) : key;
  const reqClean = reqRaw.replace(/^pm-/, '').trim().toLowerCase();
  if (!reqClean) return null;
  const matchesClean = (p: PmRecord): boolean => {
    const candidates = [p.slug, p.project, p.sourceName, p.name];
    return candidates.some((c) => {
      const norm = String(c ?? '')
        .replace(/^[^/]+\//, '')
        .replace(/^pm-/, '')
        .trim()
        .toLowerCase();
      return Boolean(norm) && norm === reqClean;
    });
  };
  return (
    pms.find((p) =>
      reqMachine
        ? String(p.machine ?? '') === reqMachine && matchesClean(p)
        : !p.machine && matchesClean(p),
    ) ??
    pms.find((p) => matchesClean(p)) ??
    null
  );
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [activeHostId, setActiveHostId] = useState<string>(() => readBridgeActiveHostId());
  // Cold start paints the last list this host returned; the first fetch replaces it.
  const [initialSnapshot] = useState(() => readHostProjectsSnapshot(activeHostId));
  const [bootstrap, setBootstrap] = useState<BootstrapInfo | null>(null);
  const [projectChats, setProjectChats] = useState(() => new ProjectChatCache());
  const [localState, setLocalState] = useState<PmStatePayload>(
    () => initialSnapshot?.local ?? EMPTY_STATE,
  );
  const [remoteLoaded, setRemoteLoaded] = useState(false);
  const [localFetched, setLocalFetched] = useState(false);
  const [remoteStates, setRemoteStates] = useState<Record<string, PmStatePayload>>(
    () => initialSnapshot?.remote ?? {},
  );
  const [terminalsLoaded, setTerminalsLoaded] = useState(false);
  const [terminals, setTerminals] = useState<HcTerminal[]>([]);
  const [machines, setMachines] = useState<HcMachine[]>(() => initialSnapshot?.machines ?? []);
  const projectsLoaded = localFetched && remoteLoaded;
  const [setupStatus, setSetupStatus] = useState<SetupStatusPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [ledgerTick, setLedgerTick] = useState<number>(0);
  const [projectLedgerTick, setProjectLedgerTick] = useState<number>(0);
  const [quickLedgerTick, setQuickLedgerTick] = useState<number>(0);
  const [remoteTick, setRemoteTick] = useState<number>(0);

  const [theme, setThemeState] = useState<ThemeName>(() => {
    const saved = readStoredString(THEME_STORAGE_KEY, 'graphite') as ThemeName;
    return THEME_NAMES.includes(saved) ? saved : 'graphite';
  });

  const [langOverride, setLangOverride] = useState<Lang | null>(() => {
    const saved = readStoredString(LANG_STORAGE_KEY, '');
    return saved === 'zh' || saved === 'en' ? saved : null;
  });

  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>(() =>
    readLayoutViewportSize(),
  );
  const [hasPairedRemoteHost, setHasPairedRemoteHost] = useState<boolean>(() =>
    readHasPairedRemoteHost(),
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncViewport = () => {
      setViewportSize((prev) => {
        const next = readLayoutViewportSize(prev);
        return next.width === prev.width && next.height === prev.height ? prev : next;
      });
    };
    syncViewport();
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', syncViewport);
    return () => {
      window.removeEventListener('resize', syncViewport);
      window.removeEventListener('orientationchange', syncViewport);
    };
  }, []);

  const isMobilePlatform = tauriBridge.isIosOrMobilePlatform();
  const adaptiveLayout = useMemo<AdaptiveLayoutState>(
    () =>
      resolveAdaptiveLayout({
        viewportWidth: viewportSize.width,
        viewportHeight: viewportSize.height,
        isMobilePlatform,
        hasPairedHost: hasPairedRemoteHost,
      }),
    [viewportSize.width, viewportSize.height, isMobilePlatform, hasPairedRemoteHost],
  );

  const [savedSidebarWidth, setSavedSidebarWidth] = useState<number | null>(() =>
    readStoredSidebarWidth(),
  );
  const sidebarWidth = useMemo(
    () => resolveSidebarWidth(adaptiveLayout.mode, savedSidebarWidth),
    [adaptiveLayout.mode, savedSidebarWidth],
  );
  const setSidebarWidth = useCallback((widthPx: number) => {
    const saved = saveStoredSidebarWidth(widthPx);
    setSavedSidebarWidth(saved);
  }, []);
  const resetSidebarWidth = useCallback(() => {
    saveStoredSidebarWidth(null);
    setSavedSidebarWidth(null);
  }, []);

  const [sidebarCoord, setSidebarCoord] = useState<AdaptiveSidebarCoordinationState>(() => ({
    sidebarCollapsed: readStoredString(SIDEBAR_COLLAPSED_KEY, 'false') === 'true',
    sidebarDrawerOpen: false,
    sidebarAutoCollapsedByRight: false,
  }));
  const sidebarCollapsed = sidebarCoord.sidebarCollapsed;
  const sidebarDrawerOpen = sidebarCoord.sidebarDrawerOpen;
  const setSidebarCollapsed = useCallback<React.Dispatch<React.SetStateAction<boolean>>>(
    (action) => {
      setSidebarCoord((prev) => {
        const nextCollapsed =
          typeof action === 'function' ? action(prev.sidebarCollapsed) : Boolean(action);
        if (
          nextCollapsed === prev.sidebarCollapsed &&
          !prev.sidebarDrawerOpen &&
          !prev.sidebarAutoCollapsedByRight
        ) {
          return prev;
        }
        return {
          sidebarCollapsed: nextCollapsed,
          sidebarDrawerOpen: false,
          sidebarAutoCollapsedByRight: false,
        };
      });
    },
    [],
  );
  const setSidebarDrawerOpen = useCallback((open: boolean) => {
    setSidebarCoord((prev) => {
      if (prev.sidebarDrawerOpen === open) return prev;
      return { ...prev, sidebarDrawerOpen: open };
    });
  }, []);
  const dismissSidebarDrawer = useCallback(() => {
    setSidebarCoord((prev) => dismissAdaptiveSidebarDrawer(prev));
  }, []);

  const [quickReadCursors, setQuickReadCursors] = useState<Record<string, string>>(() => {
    try {
      const raw = localStorage.getItem('dudu.quickReadCursors');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed as Record<string, string>;
      }
    } catch {
      /* ignore */
    }
    return {};
  });

  const [boardViewMode, setBoardViewModeState] = useState<BoardViewMode>(() =>
    migrateBoardViewMode(readStoredString(BOARD_VIEW_MODE_KEY, 'flow')),
  );
  const [projectGroupMode, setProjectGroupModeState] = useState<ProjectListGroupMode>(() =>
    readProjectListGroupMode(),
  );
  const [projectTagScope, setProjectTagScope] = useState(() => projectsSnapshotScopeFor(activeHostId));
  const [projectTags, setProjectTags] = useState(() => readProjectTags(projectTagScope));
  const updateProjectTags = useCallback((key: string, tags: string[]) => {
    if (!projectTagScope || projectTagScope !== projectsSnapshotScopeFor(readBridgeActiveHostId())) {
      throw new Error('Project host changed');
    }
    setProjectTags(saveProjectTags(projectTagScope, key, tags));
  }, [projectTagScope]);
  const [collapsedMachineGroups, setCollapsedMachineGroups] = useState<string[]>(() =>
    readCollapsedMachineGroups(),
  );

  const [activePage, setActivePage] = useState<'project' | 'board' | 'quick'>('project');
  const [boardScopePm, setBoardScopePm] = useState<string>('');
  const [headerRequest, setHeaderRequest] = useState<AppContextValue['headerRequest']>(null);
  const clearHeaderRequest = useCallback(() => setHeaderRequest(null), []);
  const [coveredProject, setCoveredProject] = useState<{
    pmKey: string;
    wasScopedBoard: boolean;
  } | null>(null);

  const [activeProjectKey, setActiveProjectKey] = useState<string | null>(() => {
    const saved = readStoredString(LAST_PROJECT_KEY, '');
    return saved || null;
  });

  const [openQuickTabIds, setOpenQuickTabIds] = useState<string[]>(() => readQuickOpenTabs());
  const [activeQuickId, setActiveQuickId] = useState<string | null>(null);
  const [quickComposerFocusTick, setQuickComposerFocusTick] = useState<number>(0);
  const [quickNewProjectPrefill, setQuickNewProjectPrefill] = useState<{
    projectSlug: string;
    machine: string;
    nonce: number;
  } | null>(null);

  const [newProjectOpen, setNewProjectOpen] = useState<boolean>(false);
  const [archiveTargetPm, setArchiveTargetPm] = useState<PmRecord | null>(null);
  const [renameTargetPm, setRenameTargetPm] = useState<PmRecord | null>(null);
  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [lightboxImage, setLightboxImage] = useState<LightboxTarget | null>(null);
  const [gatewaySettingsOpen, setGatewaySettingsOpen] = useState<boolean>(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<'pairing' | 'push' | 'preferences'>('pairing');
  const [showLibraryMemoryTabs, setShowLibraryMemoryTabsState] = useState<boolean>(() =>
    readShowLibraryMemoryTabs(),
  );
  const appZoomSupported = tauriBridge.isDesktopAppZoomSupported();
  const initialAppZoom = appZoomSupported ? readStoredAppZoom() : APP_ZOOM_DEFAULT;
  const [appZoom, setAppZoomState] = useState<number>(initialAppZoom);
  const appZoomRef = useRef<number>(initialAppZoom);
  const appliedAppZoomRef = useRef<number>(APP_ZOOM_DEFAULT);
  const appZoomReqIdRef = useRef<number>(0);
  const lastConfirmedZoomReqIdRef = useRef<number>(0);
  const appZoomMountedRef = useRef<boolean>(true);
  const [machinesModalOpen, setMachinesModalOpen] = useState<boolean>(false);
  const [envSetupModalOpen, setEnvSetupModalOpen] = useState<boolean>(false);
  const [tokenUsageOpen, setTokenUsageOpen] = useState<boolean>(false);
  const [tokenUsageScope, setTokenUsageScope] = useState<string>('__all__');
  const openTokenUsage = useCallback((scope?: string) => {
    setTokenUsageScope(scope || '__all__');
    setTokenUsageOpen(true);
  }, []);
  const [onboardingOpen, setOnboardingOpen] = useState<boolean>(false);
  const [onboardingVariant, setOnboardingVariant] = useState<OnboardingVariant>('first-run');
  const openOnboarding = useCallback((variant: OnboardingVariant = 'revisit') => {
    setOnboardingVariant(variant);
    setOnboardingOpen(true);
  }, []);
  const closeOnboarding = useCallback(() => setOnboardingOpen(false), []);
  const firstRunCheckedRef = useRef<boolean>(false);

  const [panelSizes, setPanelSizes] = useState<PanelSizes>(() => readPanelSizes());
  const [sidePanelsByProject, setSidePanelsByProject] = useState<Record<string, SidePanelState>>(
    () => ({}),
  );
  const [workbenchBadgesByProject, setWorkbenchBadgesByProject] = useState<Record<string, number>>(
    () => ({}),
  );
  const [workbenchLeaseBySession, setWorkbenchLeaseBySession] = useState<
    Record<string, WorkbenchLeaseState>
  >(() => ({}));
  const [workbenchToast, setWorkbenchToast] = useState<WorkbenchToastNotice | null>(null);
  const workbenchToastTimerRef = useRef<number | null>(null);
  const seenWorkbenchEventIdsRef = useRef<Set<string>>(new Set());
  const deferredWorkbenchEventsRef = useRef<WorkbenchEventPayload[]>([]);
  const [helpersFocusRequest, setHelpersFocusRequest] = useState<{
    project: string;
    nonce: number;
  } | null>(null);
  const clearHelpersFocusRequest = useCallback(() => setHelpersFocusRequest(null), []);
  const composerMentionSeqRef = useRef<number>(0);
  const [composerMentionRequest, setComposerMentionRequest] = useState<{
    project: string;
    mentions: PendingMention[];
    focusComposer?: boolean;
    nonce: number;
  } | null>(null);
  const clearComposerMentionRequest = useCallback(() => setComposerMentionRequest(null), []);

  const mergedState = useMemo(
    () => mergeMachineStates(localState, remoteStates),
    [localState, remoteStates],
  );

  // First launch: a new user (no projects yet, setup never finished or skipped) gets the setup
  // flow; someone with projects is never interrupted. The old environment pop-up still opens by
  // itself only when setup does not and a bundled dependency is missing.
  // Decide once the first read of this machine's projects is over (`loading`), without waiting
  // for the remote poll: that runs `hc exec` on every paired machine (seconds, up to its timeout
  // for one that is offline). Remote projects seen before are already counted, from the cached
  // project list. Only a read that worked (`localFetched`) can show there are no projects: when
  // it failed, an existing user with no cached list would look new, so setup is not opened.
  const projectCount = mergedState.pms.length;
  useEffect(() => {
    if (firstRunCheckedRef.current || !bootstrap || loading) return;
    if (!tauriBridge.isTauri() || bootstrap.platform === 'browser') return;
    if (tauriBridge.isIosOrMobilePlatform() || tauriBridge.isRemoteModeActive()) return;
    firstRunCheckedRef.current = true;

    if (
      shouldAutoOpenOnboarding({
        desktopHost: true,
        projectsLoaded: localFetched,
        projectCount,
        record: readOnboardingRecord(),
      })
    ) {
      setOnboardingVariant('first-run');
      setOnboardingOpen(true);
      return;
    }

    let dismissed = false;
    try {
      dismissed = localStorage.getItem(LEGACY_ENV_DISMISSED_KEY) === '1';
    } catch {
      dismissed = false;
    }
    if (dismissed) return;
    const missing =
      !bootstrap.pmlibAvailable ||
      !bootstrap.pythonPath ||
      bootstrap.gitAvailable === false ||
      !bootstrap.hcAvailable ||
      Boolean(bootstrap.hcIncompatible);
    if (missing) {
      setEnvSetupModalOpen(true);
    }
  }, [bootstrap, loading, localFetched, projectCount]);

  const lang: Lang = useMemo(
    () => langOverride ?? normalizeLang(localState.lang ?? 'zh'),
    [langOverride, localState.lang],
  );

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = theme;
    }
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      /* ignore */
    }
  }, [theme]);

  useEffect(() => {
    if (sidebarCoord.sidebarAutoCollapsedByRight) return;
    try {
      localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(sidebarCollapsed));
    } catch {
      /* ignore */
    }
  }, [sidebarCollapsed, sidebarCoord.sidebarAutoCollapsedByRight]);

  const setTheme = useCallback((next: ThemeName) => {
    setThemeState(next);
  }, []);

  const setLang = useCallback((next: Lang) => {
    setLangOverride(next);
    try {
      localStorage.setItem(LANG_STORAGE_KEY, next);
    } catch {
      /* ignore */
    }
  }, []);

  const setBoardViewMode = useCallback((mode: BoardViewMode) => {
    const normalized = migrateBoardViewMode(mode);
    setBoardViewModeState(normalized);
    try {
      localStorage.setItem(BOARD_VIEW_MODE_KEY, normalized);
    } catch {
      /* ignore */
    }
  }, []);

  const setProjectGroupMode = useCallback((mode: ProjectListGroupMode) => {
    setProjectGroupModeState(mode);
    writeProjectListGroupMode(undefined, mode);
  }, []);

  const toggleMachineGroupCollapsed = useCallback((machineKey: string) => {
    const key = String(machineKey ?? '').trim();
    if (!key) return;
    setCollapsedMachineGroups((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      writeCollapsedMachineGroups(undefined, next);
      return next;
    });
  }, []);

  const toggleSidebarRef = useRef<{ mode: AdaptiveLayoutState['mode']; rightOpen: boolean }>({
    mode: adaptiveLayout.mode,
    rightOpen: false,
  });

  // Assigned once `dispatchSidePanel` exists below; closes the right workbench so opening the
  // left sidebar in `tablet-compact` never stacks both side columns.
  const closeRightWorkbenchForLeftRef = useRef<() => void>(() => {});

  const toggleSidebar = useCallback(() => {
    const ctx = toggleSidebarRef.current;
    if (shouldCloseRightWorkbenchOnLeftOpen({ mode: ctx.mode, rightWorkbenchOpen: ctx.rightOpen })) {
      closeRightWorkbenchForLeftRef.current();
    }
    setSidebarCoord((prev) =>
      toggleAdaptiveSidebar(prev, {
        mode: ctx.mode,
        rightWorkbenchOpen: ctx.rightOpen,
      }),
    );
  }, []);

  // Auto-select first active PM if none selected or active PM vanished
  const activePm = useMemo(() => {
    if (!mergedState.pms.length) return null;
    // A partial startup snapshot must not replace the saved project with a
    // similarly named PM on the first machine that responded.
    const exact = mergedState.pms.find(p => p.name === activeProjectKey);
    if (exact) return exact;
    if (loading || (activeProjectKey?.includes('/') && !remoteLoaded)) return null;
    const matched = resolvePmByKey(mergedState.pms, activeProjectKey);
    if (matched) return matched;
    const firstOpen = mergedState.pms.find((p) => !p.archived) ?? mergedState.pms[0] ?? null;
    return firstOpen;
  }, [mergedState.pms, activeProjectKey, loading, remoteLoaded]);

  useEffect(() => {
    if (activePm && activePm.name !== activeProjectKey) {
      setActiveProjectKey(activePm.name);
      try {
        localStorage.setItem(LAST_PROJECT_KEY, activePm.name);
      } catch {
        /* ignore */
      }
    } else if (!mergedState.pms.length && !loading && remoteLoaded && activePage === 'project') {
      setActivePage('board');
    }
  }, [activePm, activeProjectKey, mergedState.pms.length, loading, remoteLoaded, activePage]);

  const currentProjectKey = activePm?.name ?? '__default__';

  // ---- Per-project PM reply unread tracking (hostId + projectKey isolated) --
  const [pmReadCursors, setPmReadCursors] = useState<Record<string, StoredPmReplyCursor>>(
    () => readStoredPmReplyCursors(),
  );
  const [docVisible, setDocVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  );
  const [conversationSuppressors, setConversationSuppressors] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const observedLatestReplyRef = useRef<Record<string, PmReplyCursor>>({});

  // A desktop window covered by another app stays "visible"; only real focus
  // means the user can see a new reply. Mobile keeps the visibility signal.
  const [docFocused, setDocFocused] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.hasFocus(),
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const syncVisibility = () => {
      setDocVisible(document.visibilityState !== 'hidden');
      setDocFocused(document.hasFocus());
    };
    const syncFocus = () => setDocFocused(document.hasFocus());
    const onBlur = () => setDocFocused(false);
    document.addEventListener('visibilitychange', syncVisibility);
    window.addEventListener('focus', syncFocus);
    window.addEventListener('blur', onBlur);
    syncFocus();
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      window.removeEventListener('focus', syncFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  const setConversationSurfaceSuppressed = useCallback((owner: string, suppressed: boolean) => {
    setConversationSuppressors((prev) => {
      const has = prev.has(owner);
      if (suppressed === has) return prev;
      const next = new Set(prev);
      if (suppressed) next.add(owner);
      else next.delete(owner);
      return next;
    });
  }, []);

  const latestReplyCursorByProject = useMemo(() => {
    const out: Record<string, PmReplyCursor> = {};
    for (const pm of mergedState.pms) {
      if (!pm?.name) continue;
      const scopeKey = makePmUnreadScopeKey(activeHostId, pm.name);
      const offsetMs = machineClockOffsetMs(mergedState, pm.machine);
      const fromState = extractLatestPmReplyCursorForProject(pm, mergedState.events, offsetMs);
      const prevObserved = scopeKey ? observedLatestReplyRef.current[scopeKey] : undefined;
      const merged = prevObserved ? mergePmReplyCursors(prevObserved, fromState) : fromState;
      if (scopeKey) {
        observedLatestReplyRef.current[scopeKey] = merged;
      }
      out[pm.name] = merged;
    }
    return out;
  }, [mergedState, activeHostId]);

  const latestReplyCursorByProjectRef = useRef<Record<string, PmReplyCursor>>(
    latestReplyCursorByProject,
  );
  latestReplyCursorByProjectRef.current = latestReplyCursorByProject;

  const isForegroundVisible =
    docVisible &&
    (typeof document === 'undefined' || document.visibilityState !== 'hidden') &&
    (isMobilePlatform || docFocused);
  const activeViewingProjectKey =
    isForegroundVisible &&
    conversationSuppressors.size === 0 &&
    activePage === 'project' &&
    !boardScopePm &&
    activePm?.name
      ? activePm.name
      : null;

  const markProjectRead = useCallback(
    (projectKey: string, extraCursor?: PmReplyCursor | null) => {
      const cleanKey = String(projectKey ?? '').trim();
      if (!cleanKey) return;
      const scopeKey = makePmUnreadScopeKey(activeHostId, cleanKey);
      if (!scopeKey) return;
      const observed = latestReplyCursorByProjectRef.current[cleanKey];
      const target = mergePmReplyCursors(observed, extraCursor);
      if (extraCursor) {
        observedLatestReplyRef.current[scopeKey] = target;
      }
      setPmReadCursors((prev) => {
        const existing = prev[scopeKey];
        const merged = existing ? mergePmReplyCursors(existing, target) : target;
        if (existing && pmReplyCursorsEqual(existing, merged)) return prev;
        const next: Record<string, StoredPmReplyCursor> = {
          ...prev,
          [scopeKey]: { ...merged, updatedAt: Date.now() },
        };
        writeStoredPmReplyCursors(next);
        return next;
      });
    },
    [activeHostId],
  );

  // Establish cold-start baselines without marking historical replies unread,
  // and auto-mark incoming replies as read when actively viewing that project in foreground.
  useEffect(() => {
    if (!mergedState.pms.length) return;
    setPmReadCursors((prev) => {
      let changed = false;
      let next: Record<string, StoredPmReplyCursor> | null = null;
      const now = Date.now();

      for (const pm of mergedState.pms) {
        if (!pm?.name) continue;
        const scopeKey = makePmUnreadScopeKey(activeHostId, pm.name);
        if (!scopeKey) continue;
        const latest = latestReplyCursorByProject[pm.name] ?? EMPTY_PM_REPLY_CURSOR;
        const existing = prev[scopeKey];

        if (!existing) {
          if (!next) next = { ...prev };
          next[scopeKey] = { ...latest, updatedAt: now };
          changed = true;
          continue;
        }

        if (activeViewingProjectKey === pm.name && hasUnreadPmReply(latest, existing)) {
          const merged = mergePmReplyCursors(existing, latest);
          if (!pmReplyCursorsEqual(existing, merged)) {
            if (!next) next = { ...prev };
            next[scopeKey] = { ...merged, updatedAt: now };
            changed = true;
          }
        }
      }

      if (!changed || !next) return prev;
      writeStoredPmReplyCursors(next);
      return next;
    });
  }, [mergedState.pms, activeHostId, latestReplyCursorByProject, activeViewingProjectKey]);

  const unreadPmProjects = useMemo<Readonly<Record<string, boolean>>>(() => {
    const out: Record<string, boolean> = {};
    for (const pm of mergedState.pms) {
      if (!pm?.name) continue;
      if (activeViewingProjectKey === pm.name) continue;
      const scopeKey = makePmUnreadScopeKey(activeHostId, pm.name);
      const storedRead = scopeKey ? pmReadCursors[scopeKey] : undefined;
      if (!storedRead) continue;
      const latest = latestReplyCursorByProject[pm.name];
      if (hasUnreadPmReply(latest, storedRead)) {
        out[pm.name] = true;
      }
    }
    return out;
  }, [
    mergedState.pms,
    activeViewingProjectKey,
    activeHostId,
    pmReadCursors,
    latestReplyCursorByProject,
  ]);

  // Desktop notification for a new PM reply while the window has no focus.
  // The baseline is taken only once the first full fetch (local + remote) has
  // landed, so cold-start snapshots and replies from before launch never fire;
  // a project first seen later is baselined silently too. Each reply cursor
  // fires at most once, and only while it is still unread.
  const notifiedReplyCursorsRef = useRef<Record<string, PmReplyCursor> | null>(null);
  useEffect(() => {
    if (!projectsLoaded) {
      notifiedReplyCursorsRef.current = null;
      return;
    }
    const firstPass = notifiedReplyCursorsRef.current === null;
    const notified: Record<string, PmReplyCursor> = notifiedReplyCursorsRef.current ?? {};
    notifiedReplyCursorsRef.current = notified;
    const isUnfocused = typeof document !== 'undefined' && !document.hasFocus();

    for (const pm of mergedState.pms) {
      if (!pm?.name) continue;
      const scopeKey = makePmUnreadScopeKey(activeHostId, pm.name);
      if (!scopeKey) continue;
      const latest = latestReplyCursorByProject[pm.name] ?? EMPTY_PM_REPLY_CURSOR;
      const prev = notified[scopeKey];
      notified[scopeKey] = prev ? mergePmReplyCursors(prev, latest) : latest;
      if (firstPass || !prev || pm.archived) continue;
      if (!hasUnreadPmReply(latest, prev)) continue;
      if (!isUnfocused) continue;
      if (!hasUnreadPmReply(latest, pmReadCursors[scopeKey])) continue;

      const proj = projectDisplayName(pm) || pm.name;
      const offsetMs = machineClockOffsetMs(mergedState, pm.machine);
      const text = latestPmReplyText(mergedState.events, pm.name, offsetMs);
      const body = text
        ? text.slice(0, 140)
        : lang === 'zh'
          ? 'PM 有新回复'
          : 'New reply from PM';
      void tauriBridge.sendNotification(`${proj} · PM`, body, { project: pm.name });
    }
  }, [projectsLoaded, mergedState, activeHostId, latestReplyCursorByProject, pmReadCursors, lang]);

  const activeQuickSession = useMemo(() => {
    if (!activeQuickId) return null;
    return (mergedState.quick_sessions ?? []).find((q) => q.id === activeQuickId) ?? null;
  }, [mergedState.quick_sessions, activeQuickId]);

  const markQuickRead = useCallback(
    (quickId: string) => {
      if (!quickId) return;
      const scope = makePmUnreadScopeKey(activeHostId, quickId);
      if (!scope) return;
      const session = (mergedState.quick_sessions ?? []).find((q) => q.id === quickId);
      const stamp = String(session?.updated_at || session?.created_at || new Date().toISOString());
      setQuickReadCursors((prev) => {
        if (prev[scope] === stamp) return prev;
        const next = { ...prev, [scope]: stamp };
        try {
          localStorage.setItem('dudu.quickReadCursors', JSON.stringify(next));
        } catch {
          /* ignore */
        }
        return next;
      });
    },
    [activeHostId, mergedState.quick_sessions],
  );

  // Seed quick read cursors on first observation and mark active quick session as read
  useEffect(() => {
    const sessions = mergedState.quick_sessions ?? [];
    if (!sessions.length) return;
    setQuickReadCursors((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const q of sessions) {
        if (!q?.id) continue;
        const scope = makePmUnreadScopeKey(activeHostId, q.id);
        if (!scope) continue;
        const stamp = String(q.updated_at || q.created_at || '');
        const isViewing = activePage === 'quick' && activeQuickId === q.id;
        if (isViewing) {
          if (stamp && next[scope] !== stamp) {
            next[scope] = stamp;
            changed = true;
          }
        } else if (next[scope] === undefined && stamp) {
          next[scope] = stamp;
          changed = true;
        }
      }
      if (!changed) return prev;
      try {
        localStorage.setItem('dudu.quickReadCursors', JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }, [mergedState.quick_sessions, activeHostId, activePage, activeQuickId]);

  const unreadQuickSessions = useMemo<Readonly<Record<string, boolean>>>(() => {
    const out: Record<string, boolean> = {};
    for (const q of mergedState.quick_sessions ?? []) {
      if (!q?.id || q.status === 'archived') continue;
      if (activePage === 'quick' && activeQuickId === q.id) continue;
      const scope = makePmUnreadScopeKey(activeHostId, q.id);
      const stored = scope ? quickReadCursors[scope] : undefined;
      if (!stored) continue;
      const latest = String(q.updated_at || q.created_at || '');
      if (!latest || latest <= stored) continue;
      const live = resolveQuickLiveState(q, terminals);
      if (live.status === 'idle') {
        out[q.id] = true;
      }
    }
    return out;
  }, [
    mergedState.quick_sessions,
    activePage,
    activeQuickId,
    activeHostId,
    quickReadCursors,
    terminals,
  ]);

  const activeWorkbenchScope = useMemo<WorkbenchHostScope | null>(() => {
    if (activePage === 'project' && activePm) {
      return {
        kind: 'project',
        key: activePm.name,
        slug: resolveProjectSlug(activePm),
        pm: activePm,
      };
    }
    if (activePage === 'quick' && activeQuickId) {
      const session: QuickSessionRecord = activeQuickSession ?? {
        id: activeQuickId,
        sourceId: activeQuickId,
        title: activeQuickId,
        title_source: 'default',
        status: 'idle',
        profile: '',
        kind: '',
        model: '',
        effort: '',
        terminal: '',
        pane: '',
        cwd: '',
        turn_count: 0,
        scratch_files_count: 0,
        created_at: '',
        updated_at: '',
        last_active_ms: 0,
      };
      const projSlug = String(session.project_slug ?? '').trim();
      const linkedPm = projSlug
        ? mergedState.pms.find(
            (p) =>
              (p.machine || '') === (session.machine || '') &&
              (resolveProjectSlug(p) === projSlug ||
                p.slug === projSlug ||
                p.project === projSlug ||
                p.name === projSlug),
          ) ?? null
        : null;
      return {
        kind: 'quick',
        key: activeQuickId,
        quickId: activeQuickId,
        session,
        linkedPm,
      };
    }
    return null;
  }, [activePage, activePm, activeQuickId, activeQuickSession, mergedState.pms]);

  const sidePanelScopeKey = useMemo(
    () =>
      activeWorkbenchScope
        ? makeWorkbenchScopeKey(activeHostId, activeWorkbenchScope)
        : makeSidePanelStorageKey(activeHostId, currentProjectKey),
    [activeHostId, activeWorkbenchScope, currentProjectKey],
  );

  const defaultSidePanelOpen =
    activeWorkbenchScope?.kind === 'quick'
      ? false
      : adaptiveLayout.allowThreeColumns
        ? typeof window === 'undefined' || window.innerWidth >= 1200
        : false;

  const sidePanel: SidePanelState = useMemo(() => {
    const existing = sidePanelsByProject[sidePanelScopeKey];
    if (existing) return existing;
    const stored = readSidePanelTabs(sidePanelScopeKey);
    return createSidePanelState({ panelOpen: defaultSidePanelOpen, ...(stored ?? {}) });
  }, [sidePanelsByProject, sidePanelScopeKey, defaultSidePanelOpen]);

  const rightWorkbenchOpen = useMemo(
    () => Boolean(activeWorkbenchScope) && sidePanel.panelOpen,
    [activeWorkbenchScope, sidePanel.panelOpen],
  );

  toggleSidebarRef.current = {
    mode: adaptiveLayout.mode,
    rightOpen: rightWorkbenchOpen,
  };

  useEffect(() => {
    setSidebarCoord((prev) =>
      reconcileAdaptiveSidebar(prev, {
        mode: adaptiveLayout.mode,
        rightWorkbenchOpen,
      }),
    );
  }, [adaptiveLayout.mode, rightWorkbenchOpen]);

  const dispatchSidePanel = useCallback(
    (updater: (prev: SidePanelState) => SidePanelState) => {
      setSidePanelsByProject((prevMap) => {
        const base =
          prevMap[sidePanelScopeKey] ??
          createSidePanelState({
            panelOpen: defaultSidePanelOpen,
            ...(readSidePanelTabs(sidePanelScopeKey) ?? {}),
          });
        const next = updater(base);
        saveSidePanelTabs(sidePanelScopeKey, next);
        return { ...prevMap, [sidePanelScopeKey]: next };
      });
    },
    [sidePanelScopeKey, defaultSidePanelOpen],
  );
  closeRightWorkbenchForLeftRef.current = () => dispatchSidePanel(closeSidePanel);

  // Cleanly reap dedicated workbench shells when their Terminal tab is closed
  // (including tabs restored from storage immediately after reload),
  // while keeping them alive across tab switches, project/host switches, or panel collapse/reopen.
  // If any backend close fails or returns non-zero, restore the Terminal tab with the failed
  // shell(s), error message, and retry button so no orphan shell is silently abandoned.
  const trackedByScopeRef = useRef<
    Map<
      string,
      Map<
        string,
        {
          tab: SideTab;
          shells: WorkbenchShellSession[];
          fallbackProject: string;
        }
      >
    >
  >(new Map());
  const currentProjectSlug = useMemo(() => {
    const raw = String(activePm?.slug || activePm?.project || activePm?.name || '').trim();
    const leaf = raw.includes('/') ? raw.split('/').pop() || raw : raw;
    return leaf.replace(/^pm-/, '').trim();
  }, [activePm]);

  useEffect(() => {
    const activePanels = new Map<string, SidePanelState>();
    for (const [scopeKey, panel] of Object.entries(sidePanelsByProject)) {
      activePanels.set(scopeKey, panel);
    }
    if (!activePanels.has(sidePanelScopeKey)) {
      activePanels.set(sidePanelScopeKey, sidePanel);
    }

    const resolveScopeFallbackProject = (scopeKey: string): string => {
      if (scopeKey === sidePanelScopeKey && currentProjectSlug) {
        return currentProjectSlug;
      }
      const rawProj = scopeKey.includes('::') ? scopeKey.split('::').pop() || '' : scopeKey;
      const leaf = rawProj.includes('/') ? rawProj.split('/').pop() || rawProj : rawProj;
      const cleaned = leaf.replace(/^pm-/, '').trim();
      return cleaned === '__default__' ? '' : cleaned;
    };

    const reaped = new Set<string>();
    for (const [scopeKey, panel] of activePanels.entries()) {
      const nextTabs = new Map<
        string,
        { tab: SideTab; shells: WorkbenchShellSession[]; fallbackProject: string }
      >();
      const fallbackProject = resolveScopeFallbackProject(scopeKey);
      for (const tab of panel.tabs) {
        if (tab.kind === 'terminal') {
          nextTabs.set(tab.key, {
            tab,
            shells: extractWorkbenchShells(tab.payload),
            fallbackProject,
          });
        }
      }
      const prevTabs = trackedByScopeRef.current.get(scopeKey);
      if (prevTabs) {
        for (const [tabKey, prevEntry] of prevTabs.entries()) {
          if (!nextTabs.has(tabKey) && prevEntry.shells.length > 0) {
            const shellsToClose: WorkbenchShellSession[] = [];
            for (const sh of prevEntry.shells) {
              const dedupeKey = `${scopeKey}:${sh.machine}:${sh.address}`;
              if (reaped.has(dedupeKey)) continue;
              reaped.add(dedupeKey);
              shellsToClose.push(sh);
            }
            if (shellsToClose.length === 0) continue;

            const capturedTab = prevEntry.tab;
            const capturedScopeKey = scopeKey;
            const capturedFallbackProject = prevEntry.fallbackProject;
            const capturedZh = lang === 'zh';

            void (async () => {
              const outcomes = await Promise.all(
                shellsToClose.map(async (sh) => {
                  const projectArg = sh.project || capturedFallbackProject || null;
                  try {
                    const res = await tauriBridge.hcCloseWorkbenchShell(
                      sh.address,
                      sh.machine || null,
                      projectArg,
                    );
                    if (res && typeof res.code === 'number' && res.code !== 0) {
                      const detail = (res.stderr || res.stdout || '').trim();
                      return {
                        ok: false as const,
                        shell: sh,
                        message:
                          detail ||
                          (capturedZh
                            ? `关闭终端 ${sh.label} 失败（退出码 ${res.code}），已保留标签与重试入口。`
                            : `Failed to close ${sh.label} (exit ${res.code}); tab kept so you can retry.`),
                      };
                    }
                    return { ok: true as const, shell: sh, message: '' };
                  } catch (err) {
                    return {
                      ok: false as const,
                      shell: sh,
                      message:
                        err instanceof Error
                          ? err.message
                          : String(err) ||
                            (capturedZh
                              ? `关闭终端 ${sh.label} 失败，已保留标签与重试入口。`
                              : `Failed to close ${sh.label}; tab kept so you can retry.`),
                    };
                  }
                }),
              );

              const failed = outcomes.filter((o) => !o.ok);
              if (failed.length === 0) return;

              const failedShells = failed.map((f) => f.shell);
              const firstFailure = failed[0];

              setSidePanelsByProject((prevMap) => {
                const defaultOpen = typeof window === 'undefined' || window.innerWidth >= 1200;
                const base =
                  prevMap[capturedScopeKey] ??
                  createSidePanelState({
                    panelOpen: defaultOpen,
                    ...(readSidePanelTabs(capturedScopeKey) ?? {}),
                  });
                const existingIdx = base.tabs.findIndex((tb) => tb.key === capturedTab.key);
                const restoredTab: SideTab = {
                  ...(existingIdx >= 0 ? base.tabs[existingIdx] : capturedTab),
                  lastActiveAt: Date.now(),
                  payload: {
                    ...((existingIdx >= 0 ? base.tabs[existingIdx].payload : capturedTab.payload) ||
                      {}),
                    shells: failedShells,
                    activeShellAddress: firstFailure.shell.address,
                    closedAll: false,
                    closeFailure: {
                      address: firstFailure.shell.address,
                      message: firstFailure.message,
                    },
                  },
                };
                const nextTabList =
                  existingIdx >= 0
                    ? base.tabs.map((tb, idx) => (idx === existingIdx ? restoredTab : tb))
                    : [...base.tabs, restoredTab];
                const restoredPanel: SidePanelState = {
                  ...base,
                  panelOpen: true,
                  showingIndex: false,
                  activeTabKey: restoredTab.key,
                  lastActiveTabKey: restoredTab.key,
                  tabs: nextTabList,
                };
                saveSidePanelTabs(capturedScopeKey, restoredPanel);
                return { ...prevMap, [capturedScopeKey]: restoredPanel };
              });
            })();
          }
        }
      }
      trackedByScopeRef.current.set(scopeKey, nextTabs);
    }
  }, [sidePanelsByProject, sidePanelScopeKey, sidePanel, currentProjectSlug, lang]);

  const applyAppZoom = useCallback(
    (nextZoom: number) => {
      if (!appZoomSupported) return;
      const clamped = clampAppZoom(nextZoom);
      const reqId = ++appZoomReqIdRef.current;
      appZoomRef.current = clamped;
      setAppZoomState(clamped);

      let pending: Promise<number>;
      try {
        pending = Promise.resolve(tauriBridge.appSetZoom(clamped));
      } catch (err) {
        pending = Promise.reject(err);
      }

      void pending
        .then((applied) => {
          const resolved = clampAppZoom(typeof applied === 'number' ? applied : clamped);
          if (reqId > lastConfirmedZoomReqIdRef.current) {
            lastConfirmedZoomReqIdRef.current = reqId;
            appliedAppZoomRef.current = resolved;
            saveStoredAppZoom(resolved);
          }
          if (appZoomMountedRef.current && reqId === appZoomReqIdRef.current) {
            appZoomRef.current = resolved;
            setAppZoomState(resolved);
          }
        })
        .catch((err) => {
          console.warn('[dudu] Failed to apply native desktop zoom:', err);
          if (appZoomMountedRef.current && reqId === appZoomReqIdRef.current) {
            const rollback = appliedAppZoomRef.current;
            appZoomRef.current = rollback;
            setAppZoomState(rollback);
          }
        });
    },
    [appZoomSupported],
  );

  const setAppZoom = useCallback(
    (nextZoom: number) => {
      applyAppZoom(nextZoom);
    },
    [applyAppZoom],
  );

  const zoomAppIn = useCallback(() => {
    if (!appZoomSupported) return;
    applyAppZoom(stepAppZoom(appZoomRef.current, 'in'));
  }, [appZoomSupported, applyAppZoom]);

  const zoomAppOut = useCallback(() => {
    if (!appZoomSupported) return;
    applyAppZoom(stepAppZoom(appZoomRef.current, 'out'));
  }, [appZoomSupported, applyAppZoom]);

  const resetAppZoom = useCallback(() => {
    applyAppZoom(APP_ZOOM_DEFAULT);
  }, [applyAppZoom]);

  // Apply persisted zoom level to the native desktop WebView on launch
  useEffect(() => {
    appZoomMountedRef.current = true;
    if (appZoomSupported) {
      applyAppZoom(appZoomRef.current);
    }
    return () => {
      appZoomMountedRef.current = false;
    };
  }, [appZoomSupported, applyAppZoom]);

  // Listen for macOS View menu zoom clicks
  useEffect(() => {
    if (!appZoomSupported || typeof tauriBridge.onAppZoomAction !== 'function') return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void tauriBridge
      .onAppZoomAction((action) => {
        if (!active) return;
        if (action === 'in') {
          zoomAppIn();
        } else if (action === 'out') {
          zoomAppOut();
        } else if (action === 'reset') {
          resetAppZoom();
        }
      })
      .then((fn) => {
        if (!active) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [appZoomSupported, zoomAppIn, zoomAppOut, resetAppZoom]);

  const openSettingsModal = useCallback((tab: 'pairing' | 'push' | 'preferences' = 'pairing') => {
    setSettingsInitialTab(tab);
    setGatewaySettingsOpen(true);
  }, []);

  const setShowLibraryMemoryTabs = useCallback((show: boolean) => {
    saveShowLibraryMemoryTabs(show);
    setShowLibraryMemoryTabsState(show);
    if (!show) {
      setSidePanelsByProject((prevMap) => {
        let changed = false;
        const nextMap: Record<string, SidePanelState> = { ...prevMap };
        for (const [key, panel] of Object.entries(prevMap)) {
          if (panel.indexTab === 'library' || panel.indexTab === 'memory') {
            nextMap[key] = { ...panel, indexTab: 'threads' };
            saveSidePanelTabs(key, nextMap[key]);
            changed = true;
          }
        }
        return changed ? nextMap : prevMap;
      });
    }
  }, []);

  const openLauncherInPanel = useCallback(
    (paneId?: string) => {
      const cleanPaneId = typeof paneId === 'string' && paneId.trim() ? paneId.trim() : undefined;
      dispatchSidePanel((prev) =>
        openLauncherTab(prev, lang === 'zh' ? '新标签页' : 'New tab', {
          paneId: cleanPaneId,
        }),
      );
    },
    [dispatchSidePanel, lang],
  );

  const openWorkbenchTool = useCallback(
    (
      kind: WorkbenchToolKind | 'library-index' | 'memory-index',
      opts?: { title?: string; payload?: Record<string, unknown>; paneId?: string },
    ) => {
      if (
        activeWorkbenchScope?.kind === 'quick' &&
        (kind === 'side-chat' || kind === 'library-index' || kind === 'memory-index')
      ) {
        return;
      }
      dispatchSidePanel((prev) =>
        openWorkbenchToolTab(prev, kind, {
          title: opts?.title,
          payload: opts?.payload,
          paneId: opts?.paneId,
        }),
      );
    },
    [dispatchSidePanel, activeWorkbenchScope?.kind],
  );

  const openThreadInPanel = useCallback(
    (
      taskId: string,
      opts?: { title?: string; openDiff?: boolean; pinned?: boolean; agentKey?: string },
    ) => {
      const task = mergedState.tasks.find(
        t => t.pm === currentProjectKey && (t.id === taskId || t.sourceId === taskId),
      );
      const resolvedId = task?.id ?? taskId;
      const title = opts?.title || task?.title || resolvedId;
      dispatchSidePanel((prev) => {
        const kind = opts?.openDiff ? 'diff' : 'thread';
        return openSideTab(
          { ...prev, panelOpen: true, showingIndex: false },
          {
            kind,
            id: resolvedId,
            title,
            pinned: opts?.pinned ?? true,
            payload: {
              taskId: resolvedId,
              openDiff: Boolean(opts?.openDiff),
              ...(opts?.agentKey !== undefined ? { agentKey: opts.agentKey } : {}),
            },
          },
        );
      });
    },
    [dispatchSidePanel, mergedState.tasks, currentProjectKey],
  );

  const openHelperInPanel = useCallback(
    (
      helperKey: string,
      opts?: { title?: string; pinned?: boolean; payload?: Record<string, unknown> },
    ) => {
      const cleanKey = String(helperKey ?? '').trim();
      if (!cleanKey) return;
      const title = opts?.title?.trim() || cleanKey;
      dispatchSidePanel((prev) =>
        openSideTab(
          { ...prev, panelOpen: true, showingIndex: false },
          {
            kind: 'helper',
            id: cleanKey,
            title,
            pinned: opts?.pinned ?? true,
            payload: {
              helperKey: cleanKey,
              ...(opts?.payload ?? {}),
            },
          },
        ),
      );
    },
    [dispatchSidePanel],
  );

  const focusHelpersInPanel = useCallback(() => {
    dispatchSidePanel((prev) => backToIndex(setIndexTab(prev, 'threads')));
    setHelpersFocusRequest((prev) => ({
      project: currentProjectKey,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
  }, [dispatchSidePanel, currentProjectKey]);

  const addMentionToProjectComposer = useCallback(
    (mention: PendingMention, opts?: { project?: string; focusComposer?: boolean }) => {
      const project = opts?.project ?? currentProjectKey;
      const nonce = ++composerMentionSeqRef.current;
      setComposerMentionRequest((prev) => {
        const sameProject = prev && prev.project === project;
        return {
          project,
          mentions: withMention(sameProject ? prev.mentions : [], mention),
          focusComposer: opts?.focusComposer ?? true,
          nonce,
        };
      });
    },
    [currentProjectKey],
  );

  const openDocInPanel = useCallback(
    (doc: {
      kind: 'doc' | 'memory' | 'repo-file';
      id: string;
      title: string;
      payload?: Record<string, unknown>;
      pinned?: boolean;
    }) => {
      dispatchSidePanel((prev) =>
        openSideTab(
          { ...prev, panelOpen: true, showingIndex: false },
          {
            kind: doc.kind,
            id: doc.id,
            title: doc.title,
            pinned: doc.pinned ?? true,
            payload: doc.payload,
          },
        ),
      );
    },
    [dispatchSidePanel],
  );

  const openLocalFileInPanel = useCallback(
    (diskPath: string, title?: string) => {
      const cleanPath = String(diskPath ?? '').trim();
      if (!cleanPath) return;
      const displayTitle = title?.trim() || fileName(cleanPath) || cleanPath;
      dispatchSidePanel((prev) =>
        openSideTab(
          { ...prev, panelOpen: true, showingIndex: false },
          {
            kind: 'doc',
            id: `local:${cleanPath}`,
            title: displayTitle,
            pinned: true,
            payload: {
              root: 'local',
              path: cleanPath,
              readOnly: activeWorkbenchScope?.kind === 'quick',
            },
          },
        ),
      );
    },
    [dispatchSidePanel, activeWorkbenchScope?.kind],
  );

  const updatePanelWidth = useCallback(
    (mode: PanelMode, draggedPx: number, viewWidth: number) => {
      setPanelSizes((prev) => {
        const next = updatePanelSizes(
          prev,
          mode,
          draggedPx,
          viewWidth,
          adaptiveLayout.minMainWidthPx,
        );
        savePanelSizes(next);
        return next;
      });
    },
    [adaptiveLayout.minMainWidthPx],
  );

  const resetPanelWidth = useCallback((mode: PanelMode) => {
    setPanelSizes((prev) => {
      const next = resetPanelModeSize(prev, mode);
      savePanelSizes(next);
      return next;
    });
  }, []);

  const selectProject = useCallback(
    (pmKey: string, opts?: SelectProjectOptions) => {
      const resolved = resolvePmByKey(mergedState.pms, pmKey);
      const canonicalKey = resolved?.name ?? pmKey;
      setActiveProjectKey(canonicalKey);
      setWorkbenchBadgesByProject((prev) => {
        if (!prev[canonicalKey]) return prev;
        const next = { ...prev };
        delete next[canonicalKey];
        return next;
      });
      setWorkbenchToast((prev) => (prev && prev.projectKey === canonicalKey ? null : prev));
      if (opts?.view !== 'board') {
        markProjectRead(canonicalKey);
      }
      try {
        localStorage.setItem(LAST_PROJECT_KEY, canonicalKey);
      } catch {
        /* ignore */
      }
      setActivePage(opts?.view === 'board' ? 'board' : 'project');
      setBoardScopePm(opts?.view === 'board' ? canonicalKey : '');
      setHeaderRequest(opts?.view === 'folders' || opts?.view === 'advisor'
        ? { project: canonicalKey, view: opts.view } : null);
      setCoveredProject(null);
      setSearchOpen(false);
      setLightboxImage(null);
      dismissSidebarDrawer();
      if (opts?.threadId) {
        const targetThreadId = opts.threadId;
        const targetScopeKey = makeSidePanelStorageKey(activeHostId, canonicalKey);
        setSidePanelsByProject((prevMap) => {
          const base =
            prevMap[targetScopeKey] ??
            createSidePanelState({
              panelOpen: true,
              ...(readSidePanelTabs(targetScopeKey) ?? {}),
            });
          const task = mergedState.tasks.find(
            (t) => t.pm === canonicalKey && (t.id === targetThreadId || t.sourceId === targetThreadId),
          );
          const next = openSideTab(
            { ...base, panelOpen: true, showingIndex: false },
            {
              kind: opts.openDiff ? 'diff' : 'thread',
              id: task?.id ?? targetThreadId,
              title: task?.title ?? targetThreadId,
              pinned: true,
              payload: {
                taskId: task?.id ?? targetThreadId,
                openDiff: Boolean(opts.openDiff),
                ...(opts.agentKey !== undefined ? { agentKey: opts.agentKey } : {}),
              },
            },
          );
          saveSidePanelTabs(targetScopeKey, next);
          return { ...prevMap, [targetScopeKey]: next };
        });
      } else if (opts?.helperKey) {
        const targetHelperKey = opts.helperKey;
        const targetScopeKey = makeSidePanelStorageKey(activeHostId, canonicalKey);
        setSidePanelsByProject((prevMap) => {
          const base =
            prevMap[targetScopeKey] ??
            createSidePanelState({
              panelOpen: true,
              ...(readSidePanelTabs(targetScopeKey) ?? {}),
            });
          const next = openSideTab(
            { ...base, panelOpen: true, showingIndex: false },
            {
              kind: 'helper',
              id: targetHelperKey,
              title: opts.helperTitle || targetHelperKey,
              pinned: true,
              payload: {
                helperKey: targetHelperKey,
                ...(opts.helperPayload ?? {}),
              },
            },
          );
          saveSidePanelTabs(targetScopeKey, next);
          return { ...prevMap, [targetScopeKey]: next };
        });
      }
    },
    [mergedState.pms, mergedState.tasks, activeHostId, markProjectRead],
  );

  const selectQuickSession = useCallback((quickId: string | null) => {
    setActiveQuickId(quickId);
    if (quickId) {
      setOpenQuickTabIds((prev) => {
        if (prev.includes(quickId)) return prev;
        const next = [...prev, quickId];
        saveQuickOpenTabs(next);
        return next;
      });
    }
    setActivePage('quick');
    setBoardScopePm('');
    dismissSidebarDrawer();
  }, [dismissSidebarDrawer]);

  const openQuickWorkspace = useCallback(
    (opts?: {
      quickId?: string | null;
      focusNew?: boolean;
      projectSlug?: string | null;
      machine?: string | null;
    }) => {
      if (opts?.focusNew || opts?.quickId === null) {
        if (opts?.projectSlug !== undefined) {
          setQuickNewProjectPrefill({
            projectSlug: String(opts.projectSlug ?? '').trim(),
            machine: String(opts.machine ?? '').trim(),
            nonce: Date.now(),
          });
        }
        setActiveQuickId(null);
        setQuickComposerFocusTick((n) => n + 1);
        setActivePage('quick');
        setBoardScopePm('');
        dismissSidebarDrawer();
        return;
      }
      if (opts?.quickId) {
        selectQuickSession(opts.quickId);
        return;
      }
      setActivePage('quick');
      setBoardScopePm('');
      dismissSidebarDrawer();
      if (!activeQuickId) {
        const firstLive = mergedState.quick_sessions.find(
          (q) => q.status !== 'archived' && !q.archived_at,
        );
        const firstTab = openQuickTabIds.find((id) =>
          mergedState.quick_sessions.some((q) => q.id === id),
        );
        const nextId = firstTab ?? firstLive?.id ?? null;
        if (nextId) {
          selectQuickSession(nextId);
        } else {
          setQuickComposerFocusTick((n) => n + 1);
        }
      }
    },
    [activeQuickId, mergedState.quick_sessions, openQuickTabIds, selectQuickSession],
  );

  const closeQuickTab = useCallback(
    (quickId: string) => {
      setOpenQuickTabIds((prev) => {
        const idx = prev.indexOf(quickId);
        const next = prev.filter((id) => id !== quickId);
        saveQuickOpenTabs(next);
        if (activeQuickId === quickId) {
          const fallback = next[Math.min(idx, next.length - 1)] ?? null;
          setActiveQuickId(fallback);
        }
        return next;
      });
    },
    [activeQuickId],
  );

  const toggleGlobalBoard = useCallback(() => {
    if (activePage === 'board' && !boardScopePm) {
      if (coveredProject?.pmKey) {
        setActiveProjectKey(coveredProject.pmKey);
        if (coveredProject.wasScopedBoard) {
          setActivePage('board');
          setBoardScopePm(coveredProject.pmKey);
        } else {
          setActivePage('project');
          setBoardScopePm('');
        }
        setCoveredProject(null);
      } else if (activePm) {
        setActivePage('project');
      }
      dismissSidebarDrawer();
      return;
    }
    if (activePm) {
      setCoveredProject({
        pmKey: activePm.name,
        wasScopedBoard: activePage === 'board' && Boolean(boardScopePm),
      });
    }
    setBoardScopePm('');
    setActivePage('board');
    dismissSidebarDrawer();
  }, [activePage, boardScopePm, coveredProject, activePm, dismissSidebarDrawer]);

  const switchProjectSubView = useCallback(
    (view: 'conversation' | 'board') => {
      if (!activePm) return;
      if (view === 'board') {
        setBoardScopePm(activePm.name);
        setActivePage('board');
      } else {
        setBoardScopePm('');
        setActivePage('project');
      }
    },
    [activePm],
  );

  // Data fetching with coalescing guards & multi-host epoch isolation (prevents stale out-of-order HTTP responses on cellular/5G or host switch)
  const readActiveHostId = useCallback((): string => {
    try {
      if (typeof tauriBridge.getActiveHostId === 'function') {
        return String(tauriBridge.getActiveHostId() ?? '').trim();
      }
    } catch {
      /* ignore */
    }
    return '';
  }, []);

  const readBridgeHostEpoch = useCallback((): number => {
    try {
      if (typeof tauriBridge.getActiveHostEpoch === 'function') {
        const val = Number(tauriBridge.getActiveHostEpoch());
        if (Number.isFinite(val)) return val;
      }
    } catch {
      /* ignore */
    }
    return 0;
  }, []);

  const hostEpochRef = useRef<number>(readBridgeHostEpoch());
  const activeHostIdRef = useRef<string>(readActiveHostId());

  const refreshingLocal = useRef(false);
  const queuedLocal = useRef(false);
  const refreshingLocalPromise = useRef<Promise<void> | null>(null);
  const mountedRef = useRef(true);
  const ledgerStateTimerRef = useRef<number | null>(null);
  const ledgerStatePendingRef = useRef(false);
  const lastLedgerStateCompletedAtRef = useRef<number>(0);
  const hcTerminalsTimerRef = useRef<number | null>(null);
  const hcTerminalsPendingRef = useRef(false);
  const lastHcTerminalsCompletedAtRef = useRef<number>(0);
  const terminalQueue = useRef(new RefreshQueue());
  const remoteQueue = useRef(new RefreshQueue());
  const queuedRemoteReset = useRef(false);
  const machinesRef = useRef<HcMachine[]>(machines);
  machinesRef.current = machines;
  const remoteStatesRef = useRef<Record<string, PmStatePayload>>(remoteStates);
  remoteStatesRef.current = remoteStates;
  const lastRemoteFingerprintRef = useRef<string>('');
  // Local state from a real fetch of the current host (never the cached copy).
  const fetchedLocalRef = useRef<PmStatePayload | null>(null);
  const lastSnapshotBodyRef = useRef<string | null>(null);
  const persistProjectsSnapshot = useCallback(
    (hostId: string, machinesOverride?: HcMachine[]) => {
      const local = fetchedLocalRef.current;
      if (!local) return;
      lastSnapshotBodyRef.current = writeProjectsSnapshot(
        projectsSnapshotScopeFor(hostId),
        {
          local,
          remote: remoteStatesRef.current,
          machines: machinesOverride ?? machinesRef.current,
        },
        lastSnapshotBodyRef.current,
      );
    },
    [],
  );

  const clearCoalescedRefreshTimers = useCallback(() => {
    if (ledgerStateTimerRef.current !== null) {
      window.clearTimeout(ledgerStateTimerRef.current);
      ledgerStateTimerRef.current = null;
    }
    ledgerStatePendingRef.current = false;
    if (hcTerminalsTimerRef.current !== null) {
      window.clearTimeout(hcTerminalsTimerRef.current);
      hcTerminalsTimerRef.current = null;
    }
    hcTerminalsPendingRef.current = false;
  }, []);

  const syncHostEpochIfChanged = useCallback((): { hostId: string; epoch: number; changed: boolean } => {
    const nextHostId = readActiveHostId();
    const bridgeEpoch = readBridgeHostEpoch();
    if (nextHostId !== activeHostIdRef.current || bridgeEpoch > hostEpochRef.current) {
      const nextEpoch = Math.max(hostEpochRef.current + 1, bridgeEpoch);
      hostEpochRef.current = nextEpoch;
      try {
        if (nextHostId !== activeHostIdRef.current) clearHostComposerItems(activeHostIdRef.current);
      } catch {
        // Storage can be unavailable during a host transition.
      }
      activeHostIdRef.current = nextHostId;
      setActiveHostId(nextHostId);
      const nextTagScope = projectsSnapshotScopeFor(nextHostId);
      setProjectTagScope(nextTagScope);
      setProjectTags(readProjectTags(nextTagScope));
      remoteStatesRef.current = {};
      observedLatestReplyRef.current = {};
      lastRemoteFingerprintRef.current = '';
      fetchedLocalRef.current = null;
      lastSnapshotBodyRef.current = null;
      const snapshot = readHostProjectsSnapshot(nextHostId);
      remoteStatesRef.current = snapshot?.remote ?? {};
      machinesRef.current = snapshot?.machines ?? [];
      setProjectChats(new ProjectChatCache());
      clearTranscriptConversationCache();
      setLoading(true);
      setRemoteLoaded(false);
      setLocalFetched(false);
      setLocalState(snapshot?.local ?? EMPTY_STATE);
      deferredWorkbenchEventsRef.current = [];
      setRemoteStates(snapshot?.remote ?? {});
      setTerminals([]);
      setTerminalsLoaded(false);
      setMachines(snapshot?.machines ?? []);
      setBootstrap(null);
      setError(null);
      refreshingLocal.current = false;
      refreshingLocalPromise.current = null;
      queuedLocal.current = false;
      clearCoalescedRefreshTimers();
      lastLedgerStateCompletedAtRef.current = 0;
      lastHcTerminalsCompletedAtRef.current = 0;
      terminalQueue.current = new RefreshQueue();
      remoteQueue.current = new RefreshQueue();
      queuedRemoteReset.current = false;
      return { hostId: nextHostId, epoch: nextEpoch, changed: true };
    }
    return { hostId: activeHostIdRef.current, epoch: hostEpochRef.current, changed: false };
  }, [readActiveHostId, readBridgeHostEpoch, clearCoalescedRefreshTimers]);

  const schedulePendingLedgerStateTimerRef = useRef<((delayMs: number) => void) | null>(null);
  const schedulePendingHcTerminalsTimerRef = useRef<((delayMs: number) => void) | null>(null);

  const runRefreshLocalState = useCallback(
    async (opts?: { fromLedgerEvent?: boolean }) => {
      const { hostId: reqHostId, epoch: reqEpoch } = syncHostEpochIfChanged();
      const isStaleHost = () =>
        hostEpochRef.current !== reqEpoch || readActiveHostId() !== reqHostId;

      if (!opts?.fromLedgerEvent) {
        if (ledgerStateTimerRef.current !== null) {
          window.clearTimeout(ledgerStateTimerRef.current);
          ledgerStateTimerRef.current = null;
        }
        ledgerStatePendingRef.current = false;
        lastLedgerStateCompletedAtRef.current = 0;
      }

      if (refreshingLocal.current) {
        queuedLocal.current = true;
        if (refreshingLocalPromise.current) {
          await refreshingLocalPromise.current;
        }
        return;
      }
      refreshingLocal.current = true;
      const runLoop = (async () => {
        try {
          do {
            queuedLocal.current = false;
            try {
              const state = await tauriBridge.pmState();
              if (isStaleHost()) return;
              if (state && Array.isArray(state.pms) && Array.isArray(state.tasks)) {
                setLocalState(state);
                setLocalFetched(true);
                setError(null);
                fetchedLocalRef.current = state;
                persistProjectsSnapshot(reqHostId);
              }
            } catch (err) {
              if (isStaleHost()) return;
              setError(err instanceof Error ? err.message : String(err));
            } finally {
              if (!isStaleHost()) {
                setLoading(false);
              }
            }
          } while (queuedLocal.current && !isStaleHost());
        } finally {
          if (!isStaleHost()) {
            refreshingLocal.current = false;
            refreshingLocalPromise.current = null;
            if (opts?.fromLedgerEvent) {
              lastLedgerStateCompletedAtRef.current = Date.now();
            }
            if (mountedRef.current && ledgerStatePendingRef.current) {
              schedulePendingLedgerStateTimerRef.current?.(LEDGER_STATE_COALESCE_MS);
            }
          }
        }
      })();
      refreshingLocalPromise.current = runLoop;
      await runLoop;
    },
    [syncHostEpochIfChanged, readActiveHostId, persistProjectsSnapshot],
  );

  const refreshLocalState = useCallback(
    () => runRefreshLocalState({ fromLedgerEvent: false }),
    [runRefreshLocalState],
  );

  const scheduleLedgerStateRefresh = useCallback(() => {
    if (!mountedRef.current) return;
    if (refreshingLocal.current) {
      ledgerStatePendingRef.current = true;
      return;
    }
    const lastAt = lastLedgerStateCompletedAtRef.current;
    const elapsed = lastAt > 0 ? Date.now() - lastAt : LEDGER_STATE_COALESCE_MS;
    if (lastAt === 0 || elapsed >= LEDGER_STATE_COALESCE_MS) {
      if (ledgerStateTimerRef.current !== null) {
        window.clearTimeout(ledgerStateTimerRef.current);
        ledgerStateTimerRef.current = null;
      }
      ledgerStatePendingRef.current = false;
      void runRefreshLocalState({ fromLedgerEvent: true });
      return;
    }
    ledgerStatePendingRef.current = true;
    const delayMs = Math.max(0, LEDGER_STATE_COALESCE_MS - elapsed);
    schedulePendingLedgerStateTimerRef.current?.(delayMs);
  }, [runRefreshLocalState]);

  schedulePendingLedgerStateTimerRef.current = (delayMs: number) => {
    if (ledgerStateTimerRef.current !== null || !mountedRef.current) return;
    ledgerStateTimerRef.current = window.setTimeout(() => {
      ledgerStateTimerRef.current = null;
      if (!mountedRef.current || !ledgerStatePendingRef.current) return;
      if (refreshingLocal.current) return;
      ledgerStatePendingRef.current = false;
      void runRefreshLocalState({ fromLedgerEvent: true });
    }, delayMs);
  };

  const refreshBootstrap = useCallback(async () => {
    const { hostId: reqHostId, epoch: reqEpoch } = syncHostEpochIfChanged();
    try {
      const info = await tauriBridge.appBootstrap();
      if (hostEpochRef.current !== reqEpoch || readActiveHostId() !== reqHostId) return;
      setBootstrap(info);
    } catch {
      /* ignore */
    }
  }, [syncHostEpochIfChanged, readActiveHostId]);

  const runRefreshTerminals = useCallback(
    async (opts?: { fromHcEvent?: boolean }) => {
      const { hostId: reqHostId, epoch: reqEpoch } = syncHostEpochIfChanged();
      const isStaleHost = () =>
        hostEpochRef.current !== reqEpoch || readActiveHostId() !== reqHostId;

      if (!opts?.fromHcEvent) {
        if (hcTerminalsTimerRef.current !== null) {
          window.clearTimeout(hcTerminalsTimerRef.current);
          hcTerminalsTimerRef.current = null;
        }
        hcTerminalsPendingRef.current = false;
        lastHcTerminalsCompletedAtRef.current = 0;
      }

      return terminalQueue.current.request(async () => {
        if (isStaleHost()) return;
        try {
          const res = await tauriBridge.hcTerminals(false);
          if (isStaleHost()) return;
          if (Array.isArray(res.terminals)) {
            setTerminals(normalizeHcList(res.terminals) as unknown as HcTerminal[]);
            setTerminalsLoaded(true);
          }
          if (Array.isArray(res.machines)) {
            setMachines(res.machines);
            persistProjectsSnapshot(reqHostId, res.machines);
          }
        } catch {
          /* hc may not be running yet */
        } finally {
          if (!isStaleHost()) {
            if (opts?.fromHcEvent) {
              lastHcTerminalsCompletedAtRef.current = Date.now();
            }
            if (mountedRef.current && hcTerminalsPendingRef.current) {
              schedulePendingHcTerminalsTimerRef.current?.(HC_TERMINALS_COALESCE_MS);
            }
          }
        }
      });
    },
    [syncHostEpochIfChanged, readActiveHostId, persistProjectsSnapshot],
  );

  const refreshTerminals = useCallback(
    () => runRefreshTerminals({ fromHcEvent: false }),
    [runRefreshTerminals],
  );

  const scheduleHcTerminalsRefresh = useCallback(() => {
    if (!mountedRef.current) return;
    if (terminalQueue.current.busy) {
      hcTerminalsPendingRef.current = true;
      return;
    }
    const lastAt = lastHcTerminalsCompletedAtRef.current;
    const elapsed = lastAt > 0 ? Date.now() - lastAt : HC_TERMINALS_COALESCE_MS;
    if (lastAt === 0 || elapsed >= HC_TERMINALS_COALESCE_MS) {
      if (hcTerminalsTimerRef.current !== null) {
        window.clearTimeout(hcTerminalsTimerRef.current);
        hcTerminalsTimerRef.current = null;
      }
      hcTerminalsPendingRef.current = false;
      void runRefreshTerminals({ fromHcEvent: true });
      return;
    }
    hcTerminalsPendingRef.current = true;
    const delayMs = Math.max(0, HC_TERMINALS_COALESCE_MS - elapsed);
    schedulePendingHcTerminalsTimerRef.current?.(delayMs);
  }, [runRefreshTerminals]);

  schedulePendingHcTerminalsTimerRef.current = (delayMs: number) => {
    if (hcTerminalsTimerRef.current !== null || !mountedRef.current) return;
    hcTerminalsTimerRef.current = window.setTimeout(() => {
      hcTerminalsTimerRef.current = null;
      if (!mountedRef.current || !hcTerminalsPendingRef.current) return;
      if (terminalQueue.current.busy) return;
      hcTerminalsPendingRef.current = false;
      void runRefreshTerminals({ fromHcEvent: true });
    }, delayMs);
  };

  const refreshRemote = useCallback(
    async (opts?: { reset?: boolean }) => {
      const { hostId: reqHostId, epoch: reqEpoch } = syncHostEpochIfChanged();
      const isStaleHost = () =>
        hostEpochRef.current !== reqEpoch || readActiveHostId() !== reqHostId;

      if (opts?.reset) queuedRemoteReset.current = true;
      return remoteQueue.current.request(async () => {
        if (isStaleHost()) return;
        const shouldReset = queuedRemoteReset.current;
        queuedRemoteReset.current = false;
        try {
          const remote = await tauriBridge.pmRemoteStates();
          if (isStaleHost()) return;
          if (remote && typeof remote === 'object') {
            const next: Record<string, PmStatePayload> = { ...remote };
            if (!shouldReset) {
              // Preserve last known snapshot for machines that hc still reports as connected
              // when a transient remote poll times out, preventing display_name fallback to slug.
              const connectedNames = new Set(
                machinesRef.current
                  .filter((m) => m?.name && m.state === 'connected')
                  .map((m) => m.name),
              );
              for (const [machineName, prevState] of Object.entries(remoteStatesRef.current)) {
                if (!(machineName in next) && connectedNames.has(machineName)) {
                  next[machineName] = prevState;
                }
              }
            }
            remoteStatesRef.current = next;
            setRemoteStates(next);
            persistProjectsSnapshot(reqHostId);
            const nextFingerprint = computeRemoteStatesFingerprint(next);
            if (shouldReset || nextFingerprint !== lastRemoteFingerprintRef.current) {
              lastRemoteFingerprintRef.current = nextFingerprint;
              setRemoteTick((n) => n + 1);
            }
          }
        } catch {
          /* retain last remote snapshot */
        } finally {
          if (!isStaleHost()) setRemoteLoaded(true);
        }
      });
    },
    [syncHostEpochIfChanged, readActiveHostId, persistProjectsSnapshot],
  );

  // After a remote machine is added, renamed, removed, updated or tested: show its new state,
  // projects and terminals at once. The remote list is reset so a renamed or removed machine's
  // last snapshot is not kept under its old name.
  const refreshMachines = useCallback(async () => {
    await Promise.all([refreshRemote({ reset: true }), refreshTerminals()]);
  }, [refreshRemote, refreshTerminals]);

  const refreshSetup = useCallback(async (): Promise<SetupStatusPayload | null> => {
    const { hostId: reqHostId, epoch: reqEpoch } = syncHostEpochIfChanged();
    try {
      const status = await tauriBridge.pmSetupStatus();
      if (hostEpochRef.current !== reqEpoch || readActiveHostId() !== reqHostId) return null;
      setSetupStatus(status);
      return status;
    } catch {
      return null;
    }
  }, [syncHostEpochIfChanged, readActiveHostId]);

  const refreshAll = useCallback(async () => {
    const { hostId: reqHostId, epoch: reqEpoch } = syncHostEpochIfChanged();
    await Promise.all([refreshBootstrap(), refreshLocalState(), refreshTerminals(), refreshSetup()]);
    if (hostEpochRef.current === reqEpoch && readActiveHostId() === reqHostId) {
      setLedgerTick((n) => n + 1);
      setProjectLedgerTick((n) => n + 1);
      setQuickLedgerTick((n) => n + 1);
    }
  }, [
    syncHostEpochIfChanged,
    readActiveHostId,
    refreshBootstrap,
    refreshLocalState,
    refreshTerminals,
    refreshSetup,
  ]);

  const runSetup = useCallback(
    async (opts?: { agents?: string[]; uninstall?: boolean }) => {
      const res = await tauriBridge.pmSetupRun(opts);
      await refreshSetup();
      await refreshLocalState();
      return res;
    },
    [refreshSetup, refreshLocalState],
  );

  const patchPmRecord = useCallback(
    (
      target: Pick<PmRecord, 'name' | 'sourceName' | 'slug' | 'machine'>,
      patch: Partial<PmRecord>,
    ) => {
      const machine = String(target.machine ?? '').trim();
      const rawName = String(
        target.sourceName ||
          (machine && target.name.startsWith(`${machine}/`)
            ? target.name.slice(machine.length + 1)
            : target.name),
      ).trim();
      const targetSlug = String(target.slug ?? '').trim();
      const matchesPm = (item: PmRecord): boolean => {
        if (item.name === rawName || item.name === target.name) return true;
        if (targetSlug && (item.slug === targetSlug || item.project === targetSlug)) return true;
        return false;
      };

      if (machine) {
        setRemoteStates((prev) => {
          const machineState = prev[machine];
          if (!machineState || !Array.isArray(machineState.pms)) return prev;
          let changed = false;
          const nextPms = machineState.pms.map((item) => {
            if (!matchesPm(item)) return item;
            changed = true;
            return { ...item, ...patch };
          });
          if (!changed) return prev;
          return {
            ...prev,
            [machine]: { ...machineState, pms: nextPms },
          };
        });
      } else {
        setLocalState((prev) => {
          if (!Array.isArray(prev.pms)) return prev;
          let changed = false;
          const nextPms = prev.pms.map((item) => {
            if (!matchesPm(item)) return item;
            changed = true;
            return { ...item, ...patch };
          });
          if (!changed) return prev;
          return { ...prev, pms: nextPms };
        });
      }
    },
    [],
  );

  const dismissWorkbenchToast = useCallback(() => {
    if (workbenchToastTimerRef.current !== null) {
      window.clearTimeout(workbenchToastTimerRef.current);
      workbenchToastTimerRef.current = null;
    }
    setWorkbenchToast(null);
  }, []);

  const viewWorkbenchToast = useCallback(() => {
    setWorkbenchToast((current) => {
      if (!current) return null;
      if (workbenchToastTimerRef.current !== null) {
        window.clearTimeout(workbenchToastTimerRef.current);
        workbenchToastTimerRef.current = null;
      }
      selectProject(current.projectKey);
      const targetScopeKey = makeSidePanelStorageKey(activeHostId, current.projectKey);
      setSidePanelsByProject((prevMap) => {
        const base =
          prevMap[targetScopeKey] ??
          createSidePanelState({
            panelOpen: true,
            ...(readSidePanelTabs(targetScopeKey) ?? {}),
          });
        const next =
          current.tabKey && base.tabs.some((tb) => tb.key === current.tabKey)
            ? activateSideTab({ ...base, panelOpen: true, showingIndex: false }, current.tabKey)
            : { ...base, panelOpen: true, showingIndex: false };
        saveSidePanelTabs(targetScopeKey, next);
        return { ...prevMap, [targetScopeKey]: next };
      });
      return null;
    });
  }, [selectProject, activeHostId]);

  const latestPmsRef = useRef(mergedState.pms);
  latestPmsRef.current = mergedState.pms;
  const selectProjectRef = useRef(selectProject);
  selectProjectRef.current = selectProject;
  const openSettingsModalRef = useRef(openSettingsModal);
  openSettingsModalRef.current = openSettingsModal;
  const activePageRef = useRef(activePage);
  activePageRef.current = activePage;
  const boardScopePmRef = useRef(boardScopePm);
  boardScopePmRef.current = boardScopePm;
  const currentProjectKeyRef = useRef(currentProjectKey);
  currentProjectKeyRef.current = currentProjectKey;
  const sidePanelsByProjectRef = useRef(sidePanelsByProject);
  sidePanelsByProjectRef.current = sidePanelsByProject;

  const applyIncomingWorkbenchEvent = useCallback((ev: WorkbenchEventPayload) => {
    if (!ev || typeof ev !== 'object') return;
    const sessionId = String(ev.sessionId ?? ev.session?.id ?? '').trim();
    if (ev.event === 'lease' && sessionId) {
      const rawLease =
        ev.lease && typeof ev.lease === 'object' ? (ev.lease as Record<string, unknown>) : null;
      const holderRaw = String(ev.holder ?? rawLease?.holder ?? 'none').toLowerCase();
      const holder =
        holderRaw === 'agent' || holderRaw === 'human' ? holderRaw : 'none';
      const updatedAtMs =
        typeof ev.tsMs === 'number'
          ? ev.tsMs
          : typeof rawLease?.updatedAtMs === 'number'
            ? rawLease.updatedAtMs
            : Date.now();
      const leaseState: WorkbenchLeaseState = {
        holder,
        actorTask:
          typeof rawLease?.actorTask === 'string' ? rawLease.actorTask : null,
        updatedAtMs,
        caption: typeof ev.caption === 'string' ? ev.caption : null,
        op: typeof ev.op === 'string' ? ev.op : null,
        reason: typeof ev.reason === 'string' ? ev.reason : null,
      };
      setWorkbenchLeaseBySession((prev) => ({
        ...prev,
        [sessionId]: leaseState,
      }));
      return;
    }

    if (ev.event === 'shortcut' && sessionId) {
      const action = typeof ev.action === 'string' ? ev.action.trim() : '';
      if (action && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('dudu:workbench-shortcut', {
            detail: { sessionId, action },
          }),
        );
      }
      return;
    }

    if (ev.event === 'page' && sessionId) {
      const data =
        ev.data && typeof ev.data === 'object' ? (ev.data as Record<string, unknown>) : null;
      const type = typeof data?.type === 'string' ? data.type : '';
      const url = typeof data?.url === 'string' ? data.url : '';
      if ((type === 'navigate' || type === 'load') && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('dudu:workbench-page-event', {
            detail: {
              sessionId,
              type,
              url,
              epoch: typeof data?.epoch === 'number' ? data.epoch : undefined,
            },
          }),
        );
      }
      return;
    }

    const op = String(ev.op ?? '').trim().toLowerCase();
    if (!op || !sessionId) return;
    if (op === 'close') {
      setWorkbenchLeaseBySession((prev) => {
        if (!(sessionId in prev)) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
    }

    const eventId = typeof ev.eventId === 'string' ? ev.eventId.trim() : '';
    const hostScope = activeHostIdRef.current || 'local';
    const rawInstanceId =
      typeof ev.instanceId === 'string'
        ? ev.instanceId.trim()
        : typeof ev.instance_id === 'string'
          ? String(ev.instance_id).trim()
          : '';
    const dedupeKey = eventId ? `${hostScope}\0${rawInstanceId}\0${eventId}` : '';
    if (dedupeKey) {
      if (seenWorkbenchEventIdsRef.current.has(dedupeKey)) return;
      seenWorkbenchEventIdsRef.current.add(dedupeKey);
      if (seenWorkbenchEventIdsRef.current.size > 256) {
        const first = seenWorkbenchEventIdsRef.current.values().next().value;
        if (first !== undefined) seenWorkbenchEventIdsRef.current.delete(first);
      }
    }

    const rawSlug = String(ev.projectSlug ?? ev.session?.projectSlug ?? '').trim();
    if (rawSlug && latestPmsRef.current.length === 0) {
      if (dedupeKey) {
        seenWorkbenchEventIdsRef.current.delete(dedupeKey);
      }
      deferredWorkbenchEventsRef.current.push(ev);
      return;
    }

    const matchedPm = rawSlug ? resolvePmByKey(latestPmsRef.current, rawSlug) : null;
    let canonicalProjectKey = matchedPm?.name ?? rawSlug;
    if (!canonicalProjectKey) {
      // Look up any existing project scope that owns this sessionId before falling back to active project.
      for (const [scopeKey, panel] of Object.entries(sidePanelsByProjectRef.current)) {
        if (panel.tabs.some((tb) => tb.kind === 'browser' && tb.payload?.sessionId === sessionId)) {
          const hostPrefix =
            activeHostIdRef.current && activeHostIdRef.current !== 'local'
              ? `host:${activeHostIdRef.current}::`
              : '';
          canonicalProjectKey =
            hostPrefix && scopeKey.startsWith(hostPrefix)
              ? scopeKey.slice(hostPrefix.length)
              : scopeKey;
          break;
        }
      }
    }
    if (!canonicalProjectKey) {
      canonicalProjectKey = currentProjectKeyRef.current;
    }

    const isForeground =
      activePageRef.current === 'project' &&
      !boardScopePmRef.current &&
      Boolean(canonicalProjectKey) &&
      canonicalProjectKey === currentProjectKeyRef.current;
    const shouldFocus =
      Boolean(ev.focus) &&
      !isForeground &&
      op !== 'close' &&
      canonicalProjectKey !== '__default__';
    const isBackground = !isForeground && !shouldFocus;

    const targetScopeKey = makeSidePanelStorageKey(activeHostIdRef.current, canonicalProjectKey);
    let resolvedTabKey: string | null = null;

    setSidePanelsByProject((prevMap) => {
      const base =
        prevMap[targetScopeKey] ??
        createSidePanelState({
          panelOpen: isForeground || shouldFocus,
          ...(readSidePanelTabs(targetScopeKey) ?? {}),
        });
      const res = applyWorkbenchEventToSidePanel(base, ev, {
        expandPanel: isForeground || shouldFocus,
      });
      resolvedTabKey = res.tabKey;
      if (!res.changed) return prevMap;
      saveSidePanelTabs(targetScopeKey, res.state);
      return { ...prevMap, [targetScopeKey]: res.state };
    });

    if (shouldFocus) {
      selectProjectRef.current(canonicalProjectKey);
      return;
    }

    if (isBackground && op !== 'close') {
      setWorkbenchBadgesByProject((prev) => ({
        ...prev,
        [canonicalProjectKey]: (prev[canonicalProjectKey] ?? 0) + 1,
      }));
      const url = String(ev.url ?? ev.session?.url ?? '').trim();
      const title = deriveWorkbenchTabTitle(
        ev.title ?? ev.session?.title,
        url,
        ev.localPath ?? ev.session?.localPath,
      );
      const labelPm = matchedPm ?? resolvePmByKey(latestPmsRef.current, canonicalProjectKey);
      const projectLabel = labelPm ? projectDisplayName(labelPm) : canonicalProjectKey;
      const notice: WorkbenchToastNotice = {
        id: eventId || `wbt-${Date.now()}-${sessionId}`,
        projectKey: canonicalProjectKey,
        projectLabel,
        sessionId,
        tabKey: resolvedTabKey,
        op,
        url,
        title,
        ts: Date.now(),
      };
      setWorkbenchToast(notice);
      if (workbenchToastTimerRef.current !== null) {
        window.clearTimeout(workbenchToastTimerRef.current);
      }
      workbenchToastTimerRef.current = window.setTimeout(() => {
        workbenchToastTimerRef.current = null;
        setWorkbenchToast((cur) => (cur?.id === notice.id ? null : cur));
      }, 6500);
    }
  }, []);

  const applyIncomingWorkbenchEventRef = useRef(applyIncomingWorkbenchEvent);
  applyIncomingWorkbenchEventRef.current = applyIncomingWorkbenchEvent;

  useEffect(() => {
    if (!mergedState.pms.length || deferredWorkbenchEventsRef.current.length === 0) {
      return;
    }
    const queued = deferredWorkbenchEventsRef.current.splice(0);
    for (const item of queued) {
      applyIncomingWorkbenchEventRef.current(item);
    }
  }, [mergedState.pms.length]);

  // Initial bootstrap + event listeners + fallback polling
  useEffect(() => {
    let mounted = true;
    mountedRef.current = true;
    void (async () => {
      await refreshBootstrap();
      if (!mounted) return;
      await Promise.all([refreshLocalState(), refreshRemote(), refreshTerminals(), refreshSetup()]);
    })();

    const unlisteners: Array<() => void> = [];

    void tauriBridge
      .onHcEvent((payload) => {
        if (!mounted) return;
        if (payload?.params && Array.isArray(payload.params.terminals)) {
          setTerminals(normalizeHcList(payload.params.terminals) as unknown as HcTerminal[]);
          setTerminalsLoaded(true);
          const maybeMachines = (payload.params as { machines?: unknown }).machines;
          if (Array.isArray(maybeMachines)) {
            setMachines(maybeMachines as HcMachine[]);
          }
        } else if (payload?.method === 'missed') {
          void refreshTerminals();
        } else {
          scheduleHcTerminalsRefresh();
        }
      })
      .then((fn) => unlisteners.push(fn));

    void tauriBridge
      .onLedgerChanged((ev) => {
        if (!mounted) return;
        const kind = ev?.kind ?? 'other';
        const isWakeOrMissed =
          kind === 'other' && (!Array.isArray(ev?.paths) || ev.paths.length === 0);
        if (isWakeOrMissed) {
          // Gateway replay missed events or wake recovery: refresh immediately.
          void refreshLocalState();
          setRemoteTick((n) => n + 1);
          void refreshRemote();
        } else {
          scheduleLedgerStateRefresh();
        }
        setLedgerTick((n) => n + 1);
        if (kind === 'quick') {
          setQuickLedgerTick((n) => n + 1);
        } else if (kind === 'projects' || kind === 'pms' || kind === 'tasks') {
          setProjectLedgerTick((n) => n + 1);
        } else {
          setProjectLedgerTick((n) => n + 1);
          setQuickLedgerTick((n) => n + 1);
        }
      })
      .then((fn) => unlisteners.push(fn));

    const handleTrayNavigate = (nav: TrayNavigateEvent) => {
      if (!mounted || !nav.project) return;
      const pmKey = nav.machine ? `${nav.machine}/${nav.project}` : nav.project;
      const matched =
        latestPmsRef.current.find(
          (p) =>
            p.name === pmKey ||
            projectDisplayName(p) === nav.project ||
            p.slug === nav.project,
        )?.name ?? pmKey;
      selectProjectRef.current(matched, { threadId: nav.threadId });
    };

    void tauriBridge
      .onTrayNavigate(handleTrayNavigate)
      .then((fn) => {
        if (!mounted) {
          fn();
          return;
        }
        unlisteners.push(fn);
        if (typeof tauriBridge.takePendingTrayNavigate !== 'function') {
          return;
        }
        return tauriBridge
          .takePendingTrayNavigate()
          .then((pending) => {
            if (mounted && pending) {
              handleTrayNavigate(pending);
            }
          })
          .catch(() => {});
      })
      .catch(() => {});

    if (typeof tauriBridge.onTrayOpenSettings === 'function') {
      const handleTrayOpenSettings = (payload?: { tab?: string | null }) => {
        if (!mounted) return;
        const tab = payload?.tab;
        const resolvedTab: 'pairing' | 'push' | 'preferences' =
          tab === 'push' || tab === 'preferences' ? tab : 'pairing';
        openSettingsModalRef.current(resolvedTab);
      };

      void tauriBridge
        .onTrayOpenSettings(handleTrayOpenSettings)
        .then((fn) => {
          if (!mounted) {
            fn();
            return;
          }
          unlisteners.push(fn);
          if (typeof tauriBridge.takePendingTrayOpenSettings !== 'function') {
            return;
          }
          return tauriBridge
            .takePendingTrayOpenSettings()
            .then((pending) => {
              if (mounted && pending) {
                handleTrayOpenSettings(pending);
              }
            })
            .catch(() => {});
        })
        .catch(() => {});
    }

    if (typeof tauriBridge.onWorkbenchEvent === 'function') {
      void tauriBridge
        .onWorkbenchEvent((payload) => {
          if (!mounted) return;
          applyIncomingWorkbenchEventRef.current(payload);
        })
        .then((fn) => {
          if (!mounted) {
            fn();
            return;
          }
          unlisteners.push(fn);
          if (typeof tauriBridge.takePendingWorkbenchEvents !== 'function') {
            return;
          }
          return tauriBridge
            .takePendingWorkbenchEvents()
            .then((pendingEvents) => {
              if (!mounted || !Array.isArray(pendingEvents)) return;
              for (const ev of pendingEvents) {
                applyIncomingWorkbenchEventRef.current(ev);
              }
            })
            .catch(() => {});
        })
        .catch(() => {});
    }

    if (typeof tauriBridge.onActiveHostChange === 'function') {
      const unsubHost = tauriBridge.onActiveHostChange(() => {
        if (!mounted) return;
        setHasPairedRemoteHost(readHasPairedRemoteHost());
        syncHostEpochIfChanged();
      });
      unlisteners.push(unsubHost);
    }

    if (typeof tauriBridge.onConnectionStatusChange === 'function') {
      const unsubConn = tauriBridge.onConnectionStatusChange((status) => {
        if (!mounted) return;
        setHasPairedRemoteHost(readHasPairedRemoteHost());
        if (status === 'connected' || status === 'local') {
          void refreshBootstrap();
          void refreshLocalState();
          void refreshTerminals();
          void refreshRemote();
        }
      });
      unlisteners.push(unsubConn);
    }

    // A timer is not a change notification. Slow hc peers can take longer
    // than a complete poll interval; their current sample already covers it.
    const localInterval = window.setInterval(() => {
      if (!refreshingLocal.current) void refreshLocalState();
      if (!terminalQueue.current.busy) void refreshTerminals();
    }, 10_000);

    const remoteInterval = window.setInterval(() => {
      if (!remoteQueue.current.busy) void refreshRemote();
    }, 15_000);

    return () => {
      mounted = false;
      mountedRef.current = false;
      clearCoalescedRefreshTimers();
      window.clearInterval(localInterval);
      window.clearInterval(remoteInterval);
      if (workbenchToastTimerRef.current !== null) {
        window.clearTimeout(workbenchToastTimerRef.current);
        workbenchToastTimerRef.current = null;
      }
      for (const unlisten of unlisteners) unlisten();
    };
  }, [
    syncHostEpochIfChanged,
    clearCoalescedRefreshTimers,
    refreshBootstrap,
    refreshLocalState,
    scheduleLedgerStateRefresh,
    refreshTerminals,
    scheduleHcTerminalsRefresh,
    refreshSetup,
    refreshRemote,
  ]);

  // Keep macOS MenuBar tray + Dock badge + background notifications in sync
  const notifiedBlockedIds = useRef<Set<string> | null>(null);
  useEffect(() => {
    const activePmSet = new Set(
      mergedState.pms.filter((p) => !p.archived).map((p) => p.name),
    );
    const pmLabelByKey = new Map(
      mergedState.pms.map((p) => [p.name, projectDisplayName(p) || p.name]),
    );
    const folded = foldReviews(mergedState.tasks);
    const waitingTasks = folded.filter(
      (tk) => activePmSet.has(tk.pm) && tk.status === 'blocked' && !tk.answered && !tk.cleanup,
    );

    const trayItems: TrayWaitingItem[] = waitingTasks.slice(0, 20).map((tk) => ({
      project: pmLabelByKey.get(tk.pm) || tk.pm,
      machine: tk.machine ?? null,
      threadId: tk.id,
      title: tk.title,
    }));

    void tauriBridge.updateTraySummary(waitingTasks.length, trayItems);

    const currentIds = new Set(waitingTasks.map((tk) => tk.id));
    if (notifiedBlockedIds.current === null) {
      // First look establishes baseline without firing notifications
      notifiedBlockedIds.current = currentIds;
      return;
    }

    const isUnfocused = typeof document !== 'undefined' && !document.hasFocus();
    for (const tk of waitingTasks) {
      if (!notifiedBlockedIds.current.has(tk.id) && isUnfocused) {
        const proj = pmLabelByKey.get(tk.pm) || tk.pm;
        void tauriBridge.sendNotification(
          `${proj} · ${lang === 'zh' ? '等你确认' : 'Waiting for you'}`,
          tk.title,
          { project: tk.pm, threadId: tk.id },
        );
      }
    }
    notifiedBlockedIds.current = currentIds;
  }, [mergedState.pms, mergedState.tasks, lang]);

  // Global keyboard shortcuts (Cmd+=/+/-/0 app zoom, Cmd+B sidebar, Cmd+K search, Cmd+\ right panel, Cmd+Shift+[ / ] tabs, Cmd+Shift+N quick agent)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (appZoomSupported) {
        const zoomAction = matchAppZoomShortcut(e);
        if (zoomAction) {
          e.preventDefault();
          if (zoomAction === 'in') {
            zoomAppIn();
          } else if (zoomAction === 'out') {
            zoomAppOut();
          } else {
            resetAppZoom();
          }
          return;
        }
      }
      const meta = e.metaKey || e.ctrlKey;
      if (meta && e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        openQuickWorkspace({ quickId: null, focusNew: true });
        return;
      }
      if (meta && !e.shiftKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        toggleSidebar();
        return;
      }
      if (meta && !e.shiftKey && e.key.toLowerCase() === 'k') {
        if ((activePage === 'project' && activePm) || (activePage === 'quick' && Boolean(activeQuickId))) {
          e.preventDefault();
          setSearchOpen((prev) => !prev);
        }
        return;
      }
      if (meta && e.key === '\\') {
        if (activeWorkbenchScope) {
          e.preventDefault();
          dispatchSidePanel((prev) => {
            if (!prev.panelOpen && activeWorkbenchScope.kind === 'quick' && prev.tabs.length === 0) {
              return openWorkbenchToolTab(prev, 'files');
            }
            return { ...prev, panelOpen: !prev.panelOpen };
          });
        }
        return;
      }
      if (meta && e.shiftKey && (e.key === '[' || e.key === ']')) {
        if (activeWorkbenchScope && sidePanel.panelOpen && sidePanel.tabs.length > 1) {
          e.preventDefault();
          const dir = e.key === ']' ? 1 : -1;
          dispatchSidePanel((prev) => {
            if (!prev.tabs.length) return prev;
            const idx = prev.tabs.findIndex((t) => t.key === prev.activeTabKey);
            const nextIdx = (idx + dir + prev.tabs.length) % prev.tabs.length;
            return activateSideTab(prev, prev.tabs[nextIdx].key);
          });
        }
        return;
      }
      const matchedTool = matchWorkbenchShortcut(e);
      if (matchedTool && activeWorkbenchScope) {
        if (activeWorkbenchScope.kind === 'quick' && matchedTool === 'side-chat') {
          return;
        }
        e.preventDefault();
        openWorkbenchTool(matchedTool);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    appZoomSupported,
    zoomAppIn,
    zoomAppOut,
    resetAppZoom,
    toggleSidebar,
    openQuickWorkspace,
    openWorkbenchTool,
    activePage,
    activePm,
    activeQuickId,
    activeWorkbenchScope,
    dispatchSidePanel,
    sidePanel.panelOpen,
    sidePanel.tabs,
  ]);

  const value = useMemo<AppContextValue>(
    () => ({
      bootstrap,
      hostId: activeHostId,
      projectChats,
      localState,
      remoteStates,
      mergedState,
      terminals,
      terminalsLoaded,
      machines,
      setupStatus,
      loading,
      remoteLoaded,
      projectsLoaded,
      error,
      ledgerTick,
      projectLedgerTick,
      quickLedgerTick,
      remoteTick,
      lang,
      setLang,
      theme,
      setTheme,
      appZoom,
      appZoomSupported,
      setAppZoom,
      zoomAppIn,
      zoomAppOut,
      resetAppZoom,
      adaptiveLayout,
      sidebarCollapsed,
      setSidebarCollapsed,
      toggleSidebar,
      sidebarDrawerOpen,
      setSidebarDrawerOpen,
      dismissSidebarDrawer,
      sidebarWidth,
      setSidebarWidth,
      resetSidebarWidth,
      rightWorkbenchOpen,
      activeWorkbenchScope,
      activePage,
      boardViewMode,
      setBoardViewMode,
      projectGroupMode,
      setProjectGroupMode,
      projectTagScope,
      projectTags,
      updateProjectTags,
      collapsedMachineGroups,
      toggleMachineGroupCollapsed,
      boardScopePm,
      activeProjectKey,
      activePm,
      activeQuickId,
      openQuickTabIds,
      quickComposerFocusTick,
      quickNewProjectPrefill,
      unreadPmProjects,
      unreadQuickSessions,
      markQuickRead,
      workbenchBadgesByProject,
      workbenchLeaseBySession,
      workbenchToast,
      dismissWorkbenchToast,
      viewWorkbenchToast,
      activeViewingProjectKey,
      markProjectRead,
      setConversationSurfaceSuppressed,
      headerRequest,
      clearHeaderRequest,
      selectProject,
      openQuickWorkspace,
      selectQuickSession,
      closeQuickTab,
      toggleGlobalBoard,
      switchProjectSubView,
      newProjectOpen,
      setNewProjectOpen,
      archiveTargetPm,
      setArchiveTargetPm,
      renameTargetPm,
      setRenameTargetPm,
      searchOpen,
      setSearchOpen,
      lightboxImage,
      setLightboxImage,
      gatewaySettingsOpen,
      setGatewaySettingsOpen,
      settingsInitialTab,
      openSettingsModal,
      showLibraryMemoryTabs,
      setShowLibraryMemoryTabs,
      machinesModalOpen,
      setMachinesModalOpen,
      envSetupModalOpen,
      setEnvSetupModalOpen,
      onboardingOpen,
      onboardingVariant,
      openOnboarding,
      closeOnboarding,
      tokenUsageOpen,
      tokenUsageScope,
      setTokenUsageOpen,
      openTokenUsage,
      sidePanel,
      panelSizes,
      dispatchSidePanel,
      openLauncherInPanel,
      openWorkbenchTool,
      openThreadInPanel,
      openHelperInPanel,
      focusHelpersInPanel,
      helpersFocusRequest,
      clearHelpersFocusRequest,
      composerMentionRequest,
      addMentionToProjectComposer,
      clearComposerMentionRequest,
      openDocInPanel,
      openLocalFileInPanel,
      updatePanelWidth,
      resetPanelWidth,
      refreshAll,
      refreshRemote,
      refreshTerminals,
      refreshMachines,
      refreshSetup,
      runSetup,
      patchPmRecord,
    }),
    [
      bootstrap,
      activeHostId,
      projectChats,
      localState,
      remoteStates,
      mergedState,
      terminals,
      terminalsLoaded,
      machines,
      setupStatus,
      loading,
      remoteLoaded,
      projectsLoaded,
      error,
      ledgerTick,
      projectLedgerTick,
      quickLedgerTick,
      remoteTick,
      lang,
      setLang,
      theme,
      setTheme,
      appZoom,
      appZoomSupported,
      setAppZoom,
      zoomAppIn,
      zoomAppOut,
      resetAppZoom,
      adaptiveLayout,
      sidebarCollapsed,
      setSidebarCollapsed,
      toggleSidebar,
      sidebarDrawerOpen,
      setSidebarDrawerOpen,
      dismissSidebarDrawer,
      sidebarWidth,
      setSidebarWidth,
      resetSidebarWidth,
      rightWorkbenchOpen,
      activeWorkbenchScope,
      activePage,
      boardViewMode,
      setBoardViewMode,
      projectGroupMode,
      setProjectGroupMode,
      projectTagScope,
      projectTags,
      updateProjectTags,
      collapsedMachineGroups,
      toggleMachineGroupCollapsed,
      boardScopePm,
      activeProjectKey,
      activePm,
      activeQuickId,
      openQuickTabIds,
      quickComposerFocusTick,
      quickNewProjectPrefill,
      unreadPmProjects,
      unreadQuickSessions,
      markQuickRead,
      workbenchBadgesByProject,
      workbenchLeaseBySession,
      workbenchToast,
      dismissWorkbenchToast,
      viewWorkbenchToast,
      activeViewingProjectKey,
      markProjectRead,
      setConversationSurfaceSuppressed,
      headerRequest,
      clearHeaderRequest,
      selectProject,
      openQuickWorkspace,
      selectQuickSession,
      closeQuickTab,
      toggleGlobalBoard,
      switchProjectSubView,
      newProjectOpen,
      archiveTargetPm,
      renameTargetPm,
      searchOpen,
      lightboxImage,
      gatewaySettingsOpen,
      settingsInitialTab,
      openSettingsModal,
      showLibraryMemoryTabs,
      setShowLibraryMemoryTabs,
      machinesModalOpen,
      envSetupModalOpen,
      onboardingOpen,
      onboardingVariant,
      openOnboarding,
      closeOnboarding,
      tokenUsageOpen,
      tokenUsageScope,
      openTokenUsage,
      sidePanel,
      panelSizes,
      dispatchSidePanel,
      openLauncherInPanel,
      openWorkbenchTool,
      openThreadInPanel,
      openHelperInPanel,
      focusHelpersInPanel,
      helpersFocusRequest,
      clearHelpersFocusRequest,
      composerMentionRequest,
      addMentionToProjectComposer,
      clearComposerMentionRequest,
      openDocInPanel,
      openLocalFileInPanel,
      updatePanelWidth,
      resetPanelWidth,
      refreshAll,
      refreshRemote,
      refreshTerminals,
      refreshMachines,
      refreshSetup,
      runSetup,
      patchPmRecord,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error('useApp must be used inside <AppProvider>');
  }
  return ctx;
}
