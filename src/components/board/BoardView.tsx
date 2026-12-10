import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Archive,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns3,
  GitFork,
  Loader2,
  PanelLeft,
  PanelRightClose,
  Plus,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { TokenQueryResult } from '../../bridge/types';
import {
  allPmRows,
  applyBoardFilters,
  clock,
  computeBoardSummary,
  EMPTY_BOARD_FILTERS,
  eventTimeUtcMs,
  extractFilterFacets,
  logText,
  machineClockOffsetMs,
  pmColor,
  projectDisplayName,
  readBoardPersistedPrefs,
  readTokensExpanded,
  scopeBoardState,
  setupState,
  shortPath,
  splitArchived,
  squash,
  t,
  todayDateString,
  writeBoardPersistedPrefs,
  writeTokensExpanded,
  type BoardFilterState,
  type KanbanColumnId,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { useTaskContextMenu } from '../split/useTaskContextMenu';
import { resolvePmSlug } from '../split/splitUtils';
import { DuduLogo, useThreadSectionPrefs } from '../ui';
import { BoardFilterBar } from './BoardFilterBar';
import { BoardFlowView } from './BoardFlowView';
import { BoardKanbanView } from './BoardKanbanView';
import { BoardTokenPulsePill, BoardTokenShelf } from './BoardTokenShelf';
import styles from './BoardView.module.css';

const DETECTED_AGENT_LABELS: Array<{ key: string; fallbackLabel: string }> = [
  { key: 'claude', fallbackLabel: 'Claude Code' },
  { key: 'codex', fallbackLabel: 'Codex' },
  { key: 'pi', fallbackLabel: 'pi' },
];

export const BOARD_TOKENS_TTL_MS = 300_000;
const BOARD_TOKENS_EXPAND_TTL_MS = 60_000;
const BOARD_TOKENS_TICK_DEBOUNCE_MS = 1_500;
const MAX_BOARD_TOKEN_CACHE_ENTRIES = 32;

function getSafeStorage(): Storage | null {
  return typeof localStorage !== 'undefined' ? localStorage : null;
}

export function BoardView() {
  const {
    hostId,
    bootstrap,
    mergedState,
    terminals,
    setupStatus,
    ledgerTick,
    remoteTick,
    lang,
    sidebarCollapsed,
    sidebarDrawerOpen,
    toggleSidebar,
    boardViewMode,
    setBoardViewMode,
    boardScopePm,
    selectProject,
    switchProjectSubView,
    setNewProjectOpen,
    setArchiveTargetPm,
    runSetup,
    refreshAll,
    refreshRemote,
    projectsLoaded,
  } = useApp();

  const zh = lang === 'zh';

  // Scoped state for board summary & views
  const scopedState = useMemo(
    () => scopeBoardState(mergedState, boardScopePm),
    [mergedState, boardScopePm],
  );

  const scopedPmRecord = useMemo(
    () => (boardScopePm ? mergedState.pms.find((p) => p.name === boardScopePm) ?? null : null),
    [boardScopePm, mergedState.pms],
  );

  // Keyboard shortcuts: `1` -> Flow view, `2` -> Status Kanban view (when not typing in an input)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === '1') {
        e.preventDefault();
        setBoardViewMode('flow');
      } else if (e.key === '2') {
        e.preventDefault();
        setBoardViewMode('kanban');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setBoardViewMode]);

  // Token Analytics shelf state (strictly isolated by `targetKey = "${hostId}::${machine ?? ''}::${scope}"`)
  const [tokensExpanded, setTokensExpanded] = useState<boolean>(() =>
    readTokensExpanded(getSafeStorage()),
  );

  const tokenQueryTarget = useMemo(() => {
    if (!boardScopePm) {
      return { scope: '__all__', machine: null as string | null };
    }
    const machine =
      scopedPmRecord?.machine ||
      (boardScopePm.includes('/') ? boardScopePm.slice(0, boardScopePm.indexOf('/')) : null) ||
      null;
    const slug = scopedPmRecord
      ? resolvePmSlug(scopedPmRecord) || scopedPmRecord.sourceName || boardScopePm
      : boardScopePm;
    return { scope: slug, machine };
  }, [boardScopePm, scopedPmRecord]);

  const tokenTargetKey = `${hostId}::${tokenQueryTarget.machine ?? ''}::${tokenQueryTarget.scope}`;
  const tokenTargetKeyRef = useRef<string>(tokenTargetKey);
  tokenTargetKeyRef.current = tokenTargetKey;

  const [tokenState, setTokenState] = useState<{
    targetKey: string;
    data: TokenQueryResult | null;
    error: string | null;
  }>({ targetKey: tokenTargetKey, data: null, error: null });
  const tokenStateRef = useRef(tokenState);
  tokenStateRef.current = tokenState;
  const [tokenLoading, setTokenLoading] = useState<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const tokenReqSeqRef = useRef<number>(0);
  const tokenLatestSeqByKeyRef = useRef<Map<string, number>>(new Map());
  const tokenCacheRef = useRef<Map<string, { data: TokenQueryResult; fetchedAt: number }>>(
    new Map(),
  );
  const tokenInflightRef = useRef<Map<string, Promise<void>>>(new Map());
  const tokenTickDebounceRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (tokenTickDebounceRef.current !== null) {
        window.clearTimeout(tokenTickDebounceRef.current);
        tokenTickDebounceRef.current = null;
      }
    };
  }, []);

  const cachedTokenResult = tokenCacheRef.current.get(tokenTargetKey)?.data ?? null;
  const tokenResult =
    tokenState.targetKey === tokenTargetKey ? tokenState.data : cachedTokenResult;
  const tokenData = tokenResult?.payload ?? null;
  const tokenError = tokenState.targetKey === tokenTargetKey ? tokenState.error : null;

  const [activityCollapsed, setActivityCollapsed] = useState<boolean>(() =>
    readTokensExpanded(getSafeStorage()),
  );

  const handleToggleTokens = useCallback(() => {
    setTokensExpanded((prev) => {
      const next = !prev;
      writeTokensExpanded(getSafeStorage(), next);
      if (next) {
        setActivityCollapsed(true);
      }
      return next;
    });
  }, []);

  const fetchTokenData = useCallback(
    (force = false, ttlMs = BOARD_TOKENS_TTL_MS) => {
      const fn = tauriBridge.pmTokensWithStatus;
      if (typeof fn !== 'function') return;
      const targetKey = `${hostId}::${tokenQueryTarget.machine ?? ''}::${tokenQueryTarget.scope}`;
      const cached = tokenCacheRef.current.get(targetKey);
      if (!force && cached && Date.now() - cached.fetchedAt < ttlMs) {
        if (
          tokenStateRef.current.targetKey !== targetKey ||
          tokenStateRef.current.data !== cached.data ||
          tokenStateRef.current.error !== null
        ) {
          setTokenState({ targetKey, data: cached.data, error: null });
        }
        setTokenLoading(false);
        return;
      }
      if (!force && tokenInflightRef.current.has(targetKey)) {
        if (tokenStateRef.current.targetKey !== targetKey) {
          setTokenState({ targetKey, data: cached?.data ?? null, error: null });
        }
        setTokenLoading(true);
        return;
      }
      const reqSeq = ++tokenReqSeqRef.current;
      tokenLatestSeqByKeyRef.current.set(targetKey, reqSeq);
      setTokenLoading(true);
      setTokenState((prev) =>
        prev.targetKey === targetKey
          ? { ...prev, error: null }
          : { targetKey, data: cached?.data ?? null, error: null },
      );
      const reqPromise = Promise.resolve(
        tokenQueryTarget.machine
          ? fn(tokenQueryTarget.scope, force, tokenQueryTarget.machine)
          : fn(tokenQueryTarget.scope, force),
      )
        .then((result) => {
          if (tokenLatestSeqByKeyRef.current.get(targetKey) !== reqSeq) return;
          if (tokenCacheRef.current.has(targetKey)) {
            tokenCacheRef.current.delete(targetKey);
          } else if (tokenCacheRef.current.size >= MAX_BOARD_TOKEN_CACHE_ENTRIES) {
            const oldest = tokenCacheRef.current.keys().next().value;
            if (oldest !== undefined) tokenCacheRef.current.delete(oldest);
          }
          tokenCacheRef.current.set(targetKey, { data: result, fetchedAt: Date.now() });
          if (!mountedRef.current || tokenTargetKeyRef.current !== targetKey) return;
          setTokenState({ targetKey, data: result, error: null });
        })
        .catch((err) => {
          if (
            !mountedRef.current ||
            tokenLatestSeqByKeyRef.current.get(targetKey) !== reqSeq ||
            tokenTargetKeyRef.current !== targetKey
          ) {
            return;
          }
          const msg = err instanceof Error ? err.message : String(err || 'Failed to load tokens');
          setTokenState((prev) => ({
            targetKey,
            data: prev.targetKey === targetKey ? prev.data : cached?.data ?? null,
            error: msg,
          }));
        })
        .finally(() => {
          if (tokenInflightRef.current.get(targetKey) === reqPromise) {
            tokenInflightRef.current.delete(targetKey);
          }
          if (
            mountedRef.current &&
            tokenLatestSeqByKeyRef.current.get(targetKey) === reqSeq &&
            tokenTargetKeyRef.current === targetKey
          ) {
            setTokenLoading(false);
          }
        });
      tokenInflightRef.current.set(targetKey, reqPromise);
    },
    [hostId, tokenQueryTarget.scope, tokenQueryTarget.machine],
  );

  const activeTokenRemoteTick =
    tokenQueryTarget.machine || tokenQueryTarget.scope === '__all__' ? remoteTick : 0;

  useEffect(() => {
    fetchTokenData(false, BOARD_TOKENS_TTL_MS);
    return () => {
      if (tokenTickDebounceRef.current !== null) {
        window.clearTimeout(tokenTickDebounceRef.current);
        tokenTickDebounceRef.current = null;
      }
    };
  }, [fetchTokenData]);

  useEffect(() => {
    if (!tokensExpanded) return;
    fetchTokenData(false, BOARD_TOKENS_EXPAND_TTL_MS);
  }, [tokensExpanded, fetchTokenData]);

  useEffect(() => {
    if (!tokensExpanded) return;
    if (ledgerTick === 0 && activeTokenRemoteTick === 0) return;
    const cached = tokenCacheRef.current.get(tokenTargetKeyRef.current);
    if (
      tokenInflightRef.current.has(tokenTargetKeyRef.current) ||
      (cached && Date.now() - cached.fetchedAt < BOARD_TOKENS_TTL_MS)
    ) {
      return;
    }
    if (tokenTickDebounceRef.current !== null) return;
    tokenTickDebounceRef.current = window.setTimeout(() => {
      tokenTickDebounceRef.current = null;
      if (!mountedRef.current) return;
      fetchTokenData(false, BOARD_TOKENS_TTL_MS);
    }, BOARD_TOKENS_TICK_DEBOUNCE_MS);
  }, [tokensExpanded, ledgerTick, activeTokenRemoteTick, fetchTokenData]);

  // Setup / Update state
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupMessage, setSetupMessage] = useState<string>('');
  const [setupError, setSetupError] = useState<string>('');

  const currentSetupState = useMemo(
    () => (setupStatus ? setupState(setupStatus) : 'ready'),
    [setupStatus],
  );

  const handleRunSetup = useCallback(async () => {
    if (setupBusy) return;
    setSetupBusy(true);
    setSetupError('');
    setSetupMessage('');
    try {
      const res = await runSetup();
      if (res.code === 0) {
        setSetupMessage(t(lang, 'setupDone'));
      } else {
        setSetupError((res.stderr || res.stdout || t(lang, 'setupIncomplete')).trim());
      }
    } catch (err) {
      setSetupError(err instanceof Error ? err.message : t(lang, 'setupIncomplete'));
    } finally {
      setSetupBusy(false);
    }
  }, [setupBusy, runSetup, lang]);

  // Outer row width determines whether Recent Activity renders as a right <aside> column
  const mainRowRef = useRef<HTMLDivElement | null>(null);
  const [mainRowWidth, setMainRowWidth] = useState<number>(980);

  useEffect(() => {
    const el = mainRowRef.current;
    if (!el) return;
    const updateRowWidth = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0) {
        const w = Math.floor(rect.width);
        setMainRowWidth((prev) => (prev === w ? prev : w));
      }
    };
    updateRowWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateRowWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [currentSetupState, boardViewMode]);

  // Shared 6-dimension filter state & persisted structural prefs
  const initialPrefs = useMemo(() => readBoardPersistedPrefs(getSafeStorage()), []);
  const [filters, setFilters] = useState<BoardFilterState>(() => ({
    ...EMPTY_BOARD_FILTERS,
    machines: initialPrefs.machines,
    statuses: initialPrefs.statuses,
    agents: initialPrefs.agents,
    timeRange: initialPrefs.timeRange,
  }));
  const [showDroppedInDone, setShowDroppedInDone] = useState<boolean>(
    () => initialPrefs.showDroppedInDone,
  );
  const [idleReplay, setIdleReplay] = useState<boolean>(() => initialPrefs.idleReplay);
  const [collapsedColumns, setCollapsedColumns] = useState<KanbanColumnId[]>(
    () => initialPrefs.collapsedColumns,
  );

  // Persist structural preferences (deliberately excluding ephemeral `search` & `projects`)
  useEffect(() => {
    writeBoardPersistedPrefs(getSafeStorage(), {
      machines: filters.machines,
      statuses: filters.statuses,
      agents: filters.agents,
      timeRange: filters.timeRange,
      showDroppedInDone,
      idleReplay,
      collapsedColumns,
    });
  }, [
    filters.machines,
    filters.statuses,
    filters.agents,
    filters.timeRange,
    showDroppedInDone,
    idleReplay,
    collapsedColumns,
  ]);

  // Flow view interactive folds & archived projects (persisted via shared thread section prefs)
  const { isExpanded: isSectionExpanded, toggle: toggleSection } = useThreadSectionPrefs();
  const [showDroppedPms, setShowDroppedPms] = useState<string[]>([]);
  const [restoringPmKey, setRestoringPmKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const openEndedPms = useMemo(() => {
    const keys = new Set<string>();
    for (const pm of scopedState.pms) keys.add(pm.name || '');
    for (const tk of scopedState.tasks) keys.add(tk.pm || '');
    return [...keys].filter((pmKey) => isSectionExpanded(`board:${pmKey}:ended`, false));
  }, [scopedState.pms, scopedState.tasks, isSectionExpanded]);
  const archivedOpen = isSectionExpanded('board:archived_projects', false);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const today = useMemo(() => todayDateString(), []);

  // Project list rows (for onboarding detection & archived restore)
  const { activeRows, archivedRows } = useMemo(() => {
    const baseState = boardScopePm ? scopedState : mergedState;
    const rows = allPmRows(baseState, terminals);
    const { active, archived } = splitArchived(rows);
    return { activeRows: active, archivedRows: archived };
  }, [boardScopePm, scopedState, mergedState, terminals]);

  // Facets computed from unfiltered scoped state
  const facets = useMemo(
    () => extractFilterFacets(scopedState, terminals, lang),
    [scopedState, terminals, lang],
  );

  // Effective filters (ignore project & machine dimensions in single-project scoped mode)
  const effectiveFilters = useMemo<BoardFilterState>(
    () =>
      boardScopePm
        ? { ...filters, projects: [], machines: [] }
        : filters,
    [boardScopePm, filters],
  );

  const filtered = useMemo(
    () => applyBoardFilters(scopedState, terminals, effectiveFilters, nowMs),
    [scopedState, terminals, effectiveFilters, nowMs],
  );

  const handleClearFilters = useCallback(() => {
    setFilters({ ...EMPTY_BOARD_FILTERS });
  }, []);

  const handleToggleColumnCollapsed = useCallback((col: KanbanColumnId) => {
    setCollapsedColumns((prev) =>
      prev.includes(col) ? prev.filter((c) => c !== col) : [...prev, col],
    );
  }, []);

  // Summary counts mirror active filters so header capsules stay truthful
  const summary = useMemo(
    () => computeBoardSummary(filtered.state, terminals),
    [filtered.state, terminals],
  );

  // Recent Activity Feed items (filtered consistently with main canvas)
  const recentEvents = useMemo(() => {
    const pmTitleByKey = new Map(
      mergedState.pms.map((p) => [p.name, projectDisplayName(p) || p.name]),
    );
    const taskById = new Map(mergedState.tasks.map((tk) => [tk.id, tk]));

    return [...filtered.state.events]
      .filter((ev) => Boolean(ev && (ev.text || ev.status || ev.review)))
      .sort((a, b) => eventTimeUtcMs(b) - eventTimeUtcMs(a))
      .slice(0, 32)
      .map((ev, idx) => {
        const pmLabel = ev.pm ? pmTitleByKey.get(ev.pm) || ev.pm : '';
        const taskRec = ev.task ? taskById.get(ev.task) : undefined;
        const cleanNote = squash(logText(lang, String(ev.text ?? ''), false));
        const timeStr = clock(
          ev,
          today,
          machineClockOffsetMs(mergedState, typeof ev.machine === 'string' ? ev.machine : ''),
        );
        return {
          key: `${ev.pm || ''}:${ev.at || idx}:${idx}`,
          pm: ev.pm || '',
          pmLabel,
          pmColorToken: pmColor(ev.pm || ''),
          taskId: ev.task || '',
          taskTitle: taskRec?.title || ev.task || '',
          text: cleanNote || String(ev.review || ev.status || ''),
          timeStr,
        };
      });
  }, [filtered.state.events, mergedState, lang, today]);

  const handleRestoreArchivedProject = useCallback(
    async (row: (typeof archivedRows)[number]) => {
      if (restoringPmKey) return;
      const targetSlug = resolvePmSlug(row.pm) || row.project || row.name;
      if (!targetSlug) return;
      setRestoringPmKey(row.key);
      try {
        await tauriBridge.pmExec(['restore', targetSlug], row.machine || null, row.repo || null);
        await refreshAll();
      } finally {
        setRestoringPmKey(null);
      }
    },
    [restoringPmKey, refreshAll],
  );

  const handleRefreshAfterStatusChange = useCallback(
    async (machine?: string | null) => {
      if (machine) {
        await refreshRemote();
      } else {
        await refreshAll();
      }
    },
    [refreshRemote, refreshAll],
  );

  const toggleEndedPm = useCallback(
    (pmKey: string) => {
      toggleSection(`board:${pmKey}:ended`, false);
    },
    [toggleSection],
  );

  const toggleShowDropped = useCallback((e: React.MouseEvent, pmKey: string) => {
    e.stopPropagation();
    setShowDroppedPms((prev) =>
      prev.includes(pmKey) ? prev.filter((k) => k !== pmKey) : [...prev, pmKey],
    );
  }, []);

  const showOnboardingSetupCard =
    currentSetupState === 'missing' || (Boolean(setupMessage) && activeRows.length === 0);

  const agentPills = useMemo(() => {
    const agentsMap = setupStatus?.agents ?? {};
    return DETECTED_AGENT_LABELS.map(({ key, fallbackLabel }) => {
      const facts = agentsMap[key];
      return {
        key,
        label: facts?.label || fallbackLabel,
        detected: Boolean(facts?.detected),
        ready: Boolean(facts?.skill_present && facts?.script_matches),
      };
    });
  }, [setupStatus]);

  const showRightActivityColumn = mainRowWidth >= 1140 && !activityCollapsed;
  const showBottomActivityFooter = !showRightActivityColumn && recentEvents.length > 0;
  const showMachineBadgesOnCards = !boardScopePm && facets.machines.length >= 2;
  const openTaskMenu = useTaskContextMenu();

  return (
    <div className={styles.root} data-testid="board-view">
      {/* Top 52px Frameless Drag Bar */}
      <header
        data-tauri-drag-region
        className={`${styles.header} titlebar-drag`}
        style={{ paddingLeft: sidebarCollapsed ? 14 : 18 }}
      >
        {/* Left: Sidebar Toggle + Board Title / Scoped Back + Flow/Kanban Segmented Control */}
        <div className={styles.headerLeft}>
          {sidebarCollapsed && (
            <button
              type="button"
              data-testid="board-expand-sidebar-btn"
              aria-label={zh ? '展开侧边栏' : 'Expand sidebar'}
              aria-expanded={sidebarDrawerOpen}
              onClick={toggleSidebar}
              title={zh ? '展开侧边栏 (⌘B)' : 'Expand sidebar (⌘B)'}
              className={`${styles.sidebarBtn} no-drag dudu-header-icon-btn`}
            >
              <PanelLeft size={15} />
            </button>
          )}

          {boardScopePm ? (
            <div className={`${styles.scopedHeader} no-drag`}>
              <button
                type="button"
                data-testid="board-back-btn"
                onClick={() => switchProjectSubView('conversation')}
                title={zh ? '返回对话' : 'Back to Conversation'}
                aria-label={zh ? '返回对话' : 'Back to Conversation'}
                className={styles.backBtn}
                style={{ whiteSpace: 'nowrap' }}
              >
                <ArrowLeft size={13} />
                <span>{zh ? '返回' : 'Back'}</span>
              </button>
              <span className={styles.scopedSep}>·</span>
              <span data-testid="board-scoped-title" className={styles.scopedTitle}>
                {projectDisplayName(scopedPmRecord) || boardScopePm}{' '}
                {zh ? '看板' : 'Board'}
              </span>
            </div>
          ) : (
            <h1 className={styles.boardTitle}>{zh ? '项目看板' : 'Projects'}</h1>
          )}

          {/* Dual-View Segmented Control (Flow <-> Status Board) */}
          <div
            role="tablist"
            aria-label={zh ? '看板视图切换' : 'Board view mode'}
            data-testid="board-view-switcher"
            className={`${styles.viewSwitcher} no-drag`}
          >
            <button
              type="button"
              role="tab"
              aria-selected={boardViewMode === 'flow'}
              data-testid="board-view-tab-flow"
              onClick={() => setBoardViewMode('flow')}
              title={zh ? '数据流视图 (1)' : 'Flow view (1)'}
              className={`${styles.viewSwitchBtn} ${
                boardViewMode === 'flow' ? styles.viewSwitchBtnActive : ''
              }`}
            >
              <GitFork size={12.5} />
              <span>{t(lang, 'boardViewFlow')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={boardViewMode === 'kanban'}
              data-testid="board-view-tab-kanban"
              onClick={() => setBoardViewMode('kanban')}
              title={zh ? '状态看板视图 (2)' : 'Status Board view (2)'}
              className={`${styles.viewSwitchBtn} ${
                boardViewMode === 'kanban' ? styles.viewSwitchBtnActive : ''
              }`}
            >
              <Columns3 size={12.5} />
              <span>{t(lang, 'boardViewKanban')}</span>
            </button>
          </div>
        </div>

        {/* Right: Quiet Stats + Token Pulse Capsule + New Project */}
        <div className={`${styles.headerRight} no-drag`}>
          <div className={`${styles.statsBar} tabular-nums`} data-testid="board-stats-bar">
            {filtered.hasAnyFilter && (
              <span
                className={styles.statsFilteredDot}
                title={t(lang, 'boardFilterMatched', filtered.matchedCount, filtered.totalCount)}
              />
            )}
            <span className={styles.statItem}>
              <span
                className={styles.statDot}
                style={{ backgroundColor: summary.running > 0 ? 'var(--working)' : 'var(--dim)' }}
              />
              <span className={styles.statLabel}>{zh ? '运行' : 'Running'}</span>
              <span className={styles.statNum}>{summary.running}</span>
            </span>

            <span className={styles.statItem}>
              <span
                className={styles.statDot}
                style={{
                  backgroundColor: summary.review > 0 ? 'var(--status-review-fg)' : 'var(--dim)',
                }}
              />
              <span className={styles.statLabel}>{zh ? '待审' : 'Review'}</span>
              <span className={styles.statNum}>{summary.review}</span>
            </span>

            <span className={styles.statItem}>
              <span
                className={styles.statDot}
                style={{ backgroundColor: summary.waiting > 0 ? 'var(--blocked)' : 'var(--dim)' }}
              />
              <span className={summary.waiting > 0 ? styles.statLabelBlocked : styles.statLabel}>
                {zh ? '等你' : 'Blocked'}
              </span>
              <span className={summary.waiting > 0 ? styles.statNumBlocked : styles.statNum}>
                {summary.waiting}
              </span>
            </span>
          </div>

          <BoardTokenPulsePill
            lang={lang}
            tokenData={tokenData}
            scope={boardScopePm || '__all__'}
            pms={mergedState.pms}
            expanded={tokensExpanded}
            onToggle={handleToggleTokens}
          />

          <button
            type="button"
            data-testid="board-new-project-btn"
            onClick={() => setNewProjectOpen(true)}
            className={styles.newProjectBtn}
          >
            <Plus size={13.5} />
            <span>{t(lang, 'newProject')}</span>
          </button>
        </div>
      </header>

      {/* Outdated Skill & Hooks Sleek Top Banner */}
      {currentSetupState === 'outdated' && (
        <div className={styles.outdatedBanner}>
          <div className={styles.outdatedInfo}>
            <Sparkles size={14} className={styles.accentIcon} />
            <span className={styles.outdatedText}>
              {setupMessage || t(lang, 'setupOutdated')}
            </span>
            {setupStatus?.summary?.outdated?.length ? (
              <span className={`${styles.outdatedMeta} font-mono`}>
                ({setupStatus.summary.outdated.join(', ')})
              </span>
            ) : null}
          </div>

          <button
            type="button"
            disabled={setupBusy}
            onClick={() => void handleRunSetup()}
            className={styles.outdatedAction}
          >
            {setupBusy && <Loader2 size={12} className="spinner" />}
            <span>{zh ? '更新技能与 Hooks' : 'Update Skill & Hooks'}</span>
          </button>
        </div>
      )}

      {/* Missing Skill & Hooks Centered Onboarding Card */}
      {showOnboardingSetupCard && activeRows.length === 0 ? (
        <div className={styles.onboardingWrap}>
          <div className={styles.onboardingCard}>
            <div className={styles.onboardingBrand}>
              <DuduLogo size={36} />
              <div>
                <div className={styles.onboardingTitle}>{t(lang, 'setupTitle')}</div>
                <div className={styles.onboardingSub}>dudu · PM Skill & Hooks</div>
              </div>
            </div>

            <p className={styles.onboardingDesc}>{t(lang, 'setupDescription')}</p>

            <div className={styles.onboardingPills}>
              {agentPills.map((ag) => (
                <span
                  key={ag.key}
                  className={styles.agentPill}
                  style={{ color: ag.detected ? 'var(--foreground)' : 'var(--dim)' }}
                >
                  <span
                    className={styles.statDot}
                    style={{
                      backgroundColor: ag.ready
                        ? 'var(--done)'
                        : ag.detected
                          ? 'var(--accent)'
                          : 'var(--dim)',
                    }}
                  />
                  <span>{ag.label}</span>
                  {ag.detected && (
                    <span className={styles.agentPillSub}>
                      {ag.ready ? (zh ? '已就绪' : 'ready') : zh ? '已检测' : 'detected'}
                    </span>
                  )}
                </span>
              ))}
            </div>

            {setupMessage && (
              <div className={styles.setupSuccessBox}>
                <CheckCircle2 size={15} className={styles.doneIcon} />
                <span>{setupMessage}</span>
              </div>
            )}

            {setupError && <div className={styles.setupErrorText}>{setupError}</div>}

            <div className={styles.onboardingActions}>
              <button
                type="button"
                disabled={setupBusy}
                onClick={() => void handleRunSetup()}
                className={styles.setupPrimaryBtn}
              >
                {setupBusy && <Loader2 size={14} className="spinner" />}
                <span>{setupBusy ? t(lang, 'settingUp') : t(lang, 'setupTitle')}</span>
              </button>

              {setupMessage && (
                <button
                  type="button"
                  onClick={() => setNewProjectOpen(true)}
                  className={styles.setupSecondaryBtn}
                >
                  {t(lang, 'newProject')}
                </button>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className={styles.boardShell}>
          {/* Shared 6-Dimension Filter Bar */}
          <BoardFilterBar
            lang={lang}
            isScoped={Boolean(boardScopePm)}
            filters={effectiveFilters}
            facets={facets}
            matchedCount={filtered.matchedCount}
            totalCount={filtered.totalCount}
            hasAnyFilter={filtered.hasAnyFilter}
            onChangeFilters={setFilters}
            onClearFilters={handleClearFilters}
          />

          {/* Primary Canvas Row: Flow / Kanban + Collapsible Recent Activity */}
          <div ref={mainRowRef} data-testid="board-topology-row" className={styles.mainRow}>
            <div className={styles.primaryColumn}>
              {currentSetupState === 'missing' && (
                <div className={styles.missingBanner}>
                  <span className={styles.missingText}>{t(lang, 'setupDescription')}</span>
                  <button
                    type="button"
                    disabled={setupBusy}
                    onClick={() => void handleRunSetup()}
                    className={styles.missingAction}
                  >
                    {setupBusy ? t(lang, 'settingUp') : t(lang, 'setupTitle')}
                  </button>
                </div>
              )}

              {/* Active View Surface */}
              <div className={styles.canvasArea}>
                {boardViewMode === 'flow' ? (
                  <BoardFlowView
                    lang={lang}
                    filteredState={filtered.state}
                    allTasks={mergedState.tasks}
                    terminals={terminals}
                    boardScopePm={boardScopePm}
                    homeDir={bootstrap?.homeDir}
                    hasAnyFilter={filtered.hasAnyFilter}
                    projectsLoaded={projectsLoaded}
                    forceOpenEnded={filtered.forceOpenEnded}
                    forceShowDropped={filtered.forceShowDropped}
                    openEndedPms={openEndedPms}
                    showDroppedPms={showDroppedPms}
                    idleReplay={idleReplay}
                    onToggleIdleReplay={() => setIdleReplay((prev) => !prev)}
                    onToggleEndedPm={toggleEndedPm}
                    onToggleShowDropped={toggleShowDropped}
                    onSelectProject={(pmKey, opts) => selectProject(pmKey, opts)}
                    onBackToConversation={() => switchProjectSubView('conversation')}
                    onOpenNewProject={() => setNewProjectOpen(true)}
                    onArchivePm={(pm) => setArchiveTargetPm(pm)}
                    onClearFilters={handleClearFilters}
                    onTaskContextMenu={(e, task, pm, openDiff) =>
                      openTaskMenu(e, task, pm, openDiff)
                    }
                  />
                ) : (
                  <BoardKanbanView
                    lang={lang}
                    filteredState={filtered.state}
                    allTasks={mergedState.tasks}
                    terminals={terminals}
                    boardScopePm={boardScopePm}
                    showMachineBadges={showMachineBadgesOnCards}
                    hasAnyFilter={filtered.hasAnyFilter}
                    projectsLoaded={projectsLoaded}
                    nowMs={nowMs}
                    collapsedColumns={collapsedColumns}
                    showDroppedInDone={showDroppedInDone}
                    forceShowDropped={filtered.forceShowDropped}
                    onToggleColumnCollapsed={handleToggleColumnCollapsed}
                    onToggleShowDroppedInDone={() => setShowDroppedInDone((prev) => !prev)}
                    onSelectProject={(pmKey, opts) => selectProject(pmKey, opts)}
                    onOpenNewProject={() => setNewProjectOpen(true)}
                    onClearFilters={handleClearFilters}
                    onRefreshState={handleRefreshAfterStatusChange}
                    onTaskContextMenu={(e, task, pm, openDiff) =>
                      openTaskMenu(e, task, pm, openDiff)
                    }
                  />
                )}
              </div>

              {/* Collapsible Archived Projects Bar (Global Board only) */}
              {!boardScopePm && archivedRows.length > 0 && (
                <section className={styles.archivedSection}>
                  <button
                    type="button"
                    data-testid="board-archived-projects-toggle"
                    aria-expanded={archivedOpen}
                    onClick={() => toggleSection('board:archived_projects', false)}
                    className={styles.archivedToggle}
                  >
                    {archivedOpen ? <ChevronDown size={13.5} /> : <ChevronRight size={13.5} />}
                    <Archive size={12.5} />
                    <span>{t(lang, 'archivedN', archivedRows.length)}</span>
                  </button>

                  {archivedOpen && (
                    <div className={styles.archivedList}>
                      {archivedRows.map((row) => (
                        <div key={row.key} className={styles.archivedRow}>
                          <div className={styles.archivedInfo}>
                            <div className={styles.archivedName}>{row.label}</div>
                            {row.repo && (
                              <div className={`${styles.archivedMeta} font-mono`}>
                                {shortPath(row.repo, bootstrap?.homeDir)}
                              </div>
                            )}
                          </div>

                          <button
                            type="button"
                            disabled={restoringPmKey !== null}
                            onClick={() => void handleRestoreArchivedProject(row)}
                            className={styles.restoreBtn}
                          >
                            {restoringPmKey === row.key ? (
                              <Loader2 size={12} className="spinner" />
                            ) : (
                              <RotateCcw size={12} />
                            )}
                            <span>{t(lang, 'restore')}</span>
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {/* Compact Recent Activity Footer on Narrow/Medium Screens or When Auto-Collapsed */}
              {showBottomActivityFooter && (
                <div data-testid="board-recent-activity-footer" className={styles.activityFooter}>
                  <button
                    type="button"
                    data-testid="board-recent-activity-toggle"
                    aria-expanded={!activityCollapsed}
                    onClick={() => setActivityCollapsed((prev) => !prev)}
                    className={styles.activityFooterToggle}
                  >
                    <Activity size={12.5} />
                    <span>{t(lang, 'recent')}</span>
                    <span className={styles.activityFooterChevron}>
                      {activityCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                    </span>
                  </button>

                  {!activityCollapsed && (
                    <div
                      data-testid="board-recent-activity-list"
                      className={styles.activityFooterList}
                      style={{ maxHeight: tokensExpanded ? 84 : 118 }}
                    >
                      {recentEvents.slice(0, 8).map((ev) => (
                        <div
                          key={ev.key}
                          onClick={() =>
                            ev.pm && selectProject(ev.pm, { threadId: ev.taskId || null })
                          }
                          className={`${styles.activityFooterRow} ${
                            ev.pm ? styles.activityFooterRowClickable : ''
                          }`}
                        >
                          <span
                            className={styles.activityFooterPm}
                            style={{ color: `var(--${ev.pmColorToken})` }}
                          >
                            {ev.pmLabel}
                          </span>
                          <span className={styles.activityFooterText}>{ev.text}</span>
                          <span className={`${styles.activityFooterTime} tabular-nums`}>
                            {ev.timeStr}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Right-Side Recent Activity Column on Wide Screens (collapsible) */}
            {showRightActivityColumn && (
              <aside className={styles.activityAside} data-testid="board-recent-activity-aside">
                <div className={styles.activityAsideHeader}>
                  <span className={styles.activityAsideTitle}>
                    <Activity size={13} />
                    <span>{t(lang, 'recent')}</span>
                  </span>
                  <button
                    type="button"
                    data-testid="board-activity-aside-collapse"
                    onClick={() => setActivityCollapsed(true)}
                    title={zh ? '收起近期动态' : 'Collapse recent activity'}
                    aria-label={zh ? '收起近期动态' : 'Collapse recent activity'}
                    className={styles.activityCollapseBtn}
                  >
                    <PanelRightClose size={13} />
                  </button>
                </div>

                <div className={styles.activityAsideList}>
                  {recentEvents.length === 0 ? (
                    <div className={styles.activityEmpty}>{t(lang, 'noEvents')}</div>
                  ) : (
                    recentEvents.map((ev) => (
                      <div
                        key={ev.key}
                        onClick={() =>
                          ev.pm && selectProject(ev.pm, { threadId: ev.taskId || null })
                        }
                        className={`${styles.activityAsideItem} ${
                          ev.pm ? styles.activityAsideItemClickable : ''
                        }`}
                      >
                        <div className={styles.activityItemTop}>
                          <span
                            className={styles.activityItemPm}
                            style={{ color: `var(--${ev.pmColorToken})` }}
                          >
                            {ev.pmLabel || t(lang, 'projects')}
                          </span>
                          <span className={`${styles.activityItemTime} tabular-nums`}>
                            {ev.timeStr}
                          </span>
                        </div>
                        {ev.taskTitle && (
                          <div className={styles.activityItemTask}>{ev.taskTitle}</div>
                        )}
                        <div className={styles.activityItemText}>{ev.text}</div>
                      </div>
                    ))
                  )}
                </div>
              </aside>
            )}
          </div>

          {/* Always-Accessible Token Analytics Shelf (docked cleanly at bottom) */}
          <BoardTokenShelf
            lang={lang}
            tokenData={tokenData}
            degradedMachines={tokenResult?.degraded_machines}
            loading={tokenLoading}
            error={tokenError}
            onRetry={() => fetchTokenData(true)}
            scope={boardScopePm || '__all__'}
            pms={mergedState.pms}
            expanded={tokensExpanded}
            onToggleExpanded={handleToggleTokens}
            onSelectThread={(pmKey, threadId) => selectProject(pmKey, { threadId })}
          />
        </div>
      )}
    </div>
  );
}
