import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  ArrowUp,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDot,
  GitBranch,
  Laptop,
  Loader2,
  Monitor,
  Plus,
  Search,
  Server,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type {
  LedgerEvent,
  QuickSessionRecord,
} from '../../bridge/types';
import {
  ageFrom,
  allPmRows,
  answeredTasks,
  answerText,
  askKey,
  buildQuickSendArgs,
  cleanTaskLog,
  contextShort,
  extractQuickQuestion,
  type FoldedTaskRecord,
  foldReviews,
  formatAttentionTooltip,
  formatMachineTag,
  formatTaskNumber,
  groupProjectRows,
  groupProjectRowsByMachine,
  hasRemoteProjectMachines,
  highlightSegments,
  logText,
  machineClockOffsetMs,
  makeClientMsgId,
  parseConversation,
  projectDisplayName,
  projectRowGroup,
  QUICK_TARGET_KEY,
  quickSessionMachine,
  quickSessionSourceId,
  rowAttentionTotal,
  quickSessionProjectName,
  searchMobileHome,
  type SidebarPmRow,
  splitArchived,
  splitArchivedQuickSessions,
  t,
  terminalFor,
  threadQuestion,
  timeline,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { isImeComposingKeyEvent } from '../conversation/InlineQuoteRemarkPopover';
import { NoWorkspaceIcon } from '../quick/NoWorkspaceIcon';
import { MobileQuickCreateComposer } from './MobileQuickCreateComposer';
import { useMobileKeyboard } from './useMobileKeyboard';
import {
  EDGE_SWIPE_ZONE_PX,
  GESTURE_LOCK_SLOP_PX,
  hasActiveTextSelection,
  shouldCommitEdgePop,
  VelocityTracker,
} from './mobileGestures';
import {
  getMobileProjectDotClassName,
  getMobileProjectDotState,
  getMobileProjectDotStyle,
  type MobileConnectionStatus,
  qualifyMobileTerminalAddress,
  type RemoteHostRecord,
  resolveMobilePmSlug,
} from './mobileHostAdapter';
import { DuduSmileGlyph } from './MobileProjectInfoSheet';
import {
  filterTokenSlice,
  formatTokens,
  formatUsd,
  selectTokenScope,
  type TokenAnalyticsPayload,
} from './MobileTokensSheet';

export interface TriageItem {
  kind?: 'task' | 'quick';
  quickSession?: QuickSessionRecord;
  questionTool?: string;
  task: FoldedTaskRecord;
  pmKey: string;
  projectLabel: string;
  numTag: string;
  questionPreview: string;
  optionCount: number;
  options: string[];
  recommended: boolean;
  recommendedIndex: number;
}

export type InboxFilterKey = 'all' | 'wait' | 'work' | 'ssh';

export interface MobileHomeViewProps {
  hosts: RemoteHostRecord[];
  activeHost: RemoteHostRecord | null;
  connectionStatus: MobileConnectionStatus;
  tokenData?: TokenAnalyticsPayload | null;
  portalContainer?: HTMLElement | null;
  previewOnly?: boolean;
  onSheetOpenChange?: (open: boolean) => void;
  onOpenHostSwitcher: () => void;
  onOpenNewProject?: () => void;
  onOpenProjectInfo?: () => void;
  onOpenTokens?: (scope: string) => void;
  onSelectProject: (pmKey: string) => void;
  onJumpToTriageQuestion: (
    pmKey: string,
    taskId: string,
    opts?: { openThreadSheet?: boolean },
  ) => void;
  onOpenQuickList?: () => void;
  onOpenQuickSession?: (quickId: string, initialSession?: QuickSessionRecord | null) => void;
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
}

export const MobileHomeView: React.FC<MobileHomeViewProps> = ({
  activeHost,
  connectionStatus,
  tokenData = null,
  portalContainer = null,
  previewOnly = false,
  onSheetOpenChange,
  onOpenHostSwitcher,
  onOpenNewProject,
  onOpenProjectInfo,
  onOpenTokens,
  onSelectProject,
  onJumpToTriageQuestion,
  onOpenQuickList,
  onOpenQuickSession,
  onRegisterBackHandler,
}) => {
  const {
    activePm,
    projectChats,
    loading,
    remoteLoaded,
    projectsLoaded,
    mergedState,
    terminals,
    machines,
    lang,
    projectGroupMode,
    setProjectGroupMode,
    collapsedMachineGroups,
    toggleMachineGroupCollapsed,
    unreadPmProjects,
    markProjectRead,
    setConversationSurfaceSuppressed,
    refreshAll,
    refreshRemote,
    refreshTerminals,
  } = useApp();

  const zh = lang === 'zh';
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [filter, setFilter] = useState<InboxFilterKey>('all');
  const [inactiveOpenPref, setInactiveOpenPref] = useState<boolean | null>(() => {
    try {
      const val = localStorage.getItem('dudu.mobile.inactiveOpen');
      if (val === 'true') return true;
      if (val === 'false') return false;
    } catch {
      /* ignore */
    }
    return null;
  });
  const [showArchived, setShowArchived] = useState(false);
  const [settledChoiceByTask, setSettledChoiceByTask] = useState<Record<string, string>>({});

  // Global Inbox Search State (Projects + Cross-Project Threads)
  const [homeSearchOpen, setHomeSearchOpen] = useState(false);
  const [homeSearchQuery, setHomeSearchQuery] = useState('');
  const homeRootRef = useRef<HTMLDivElement | null>(null);
  const homeSearchInputRef = useRef<HTMLInputElement | null>(null);
  const homeTouchStartRef = useRef<{ x: number; y: number } | null>(null);
  const homeSearchActive = homeSearchOpen || homeSearchQuery.trim().length > 0;
  const hasHomeSearchQuery = homeSearchQuery.trim().length > 0;

  const closeHomeSearch = useCallback(() => {
    setHomeSearchOpen(false);
    setHomeSearchQuery('');
    if (typeof document !== 'undefined' && document.activeElement === homeSearchInputRef.current) {
      homeSearchInputRef.current?.blur();
    }
  }, []);

  // Reset home search state whenever active gateway host changes
  useEffect(() => {
    closeHomeSearch();
  }, [activeHost?.id, projectChats.hostId, closeHomeSearch]);

  // Quick-Dispatch Sheet State
  const [quickDispatchOpen, setQuickDispatchOpen] = useState(false);
  const [quickTargetPmKey, setQuickTargetPmKey] = useState<string>('');
  const [quickText, setQuickText] = useState<string>('');
  const [quickSending, setQuickSending] = useState<boolean>(false);
  const [settleError, setSettleError] = useState('');
  const hostMounted = useRef(false);
  useLayoutEffect(() => {
    hostMounted.current = true;
    return () => { hostMounted.current = false; };
  }, []);
  const [quickError, setQuickError] = useState<string>('');
  const quickKeyboard = useMobileKeyboard(quickDispatchOpen);
  const homeSearchKeyboard = useMobileKeyboard(homeSearchActive && !quickDispatchOpen && !previewOnly);
  const quickTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const quickCreatePickerCloseRef = useRef<(() => boolean) | null>(null);
  const quickComposingRef = useRef<boolean>(false);
  const seqRef = useRef(1);

  useEffect(() => {
    if (previewOnly) return;
    setConversationSurfaceSuppressed('mobile-home', true);
    return () => setConversationSurfaceSuppressed('mobile-home', false);
  }, [previewOnly, setConversationSurfaceSuppressed]);

  useEffect(() => {
    if (previewOnly) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [previewOnly]);

  useEffect(() => {
    onSheetOpenChange?.(quickDispatchOpen);
    if (quickDispatchOpen) {
      window.requestAnimationFrame(() => {
        quickTextareaRef.current?.focus();
      });
    }
  }, [quickDispatchOpen, onSheetOpenChange]);

  useEffect(() => {
    if (previewOnly || !onRegisterBackHandler) return;
    onRegisterBackHandler(() => {
      if (quickCreatePickerCloseRef.current?.()) {
        return true;
      }
      if (quickDispatchOpen) {
        setQuickDispatchOpen(false);
        return true;
      }
      if (homeSearchActive) {
        closeHomeSearch();
        return true;
      }
      return false;
    });
    return () => onRegisterBackHandler(null);
  }, [previewOnly, onRegisterBackHandler, quickDispatchOpen, homeSearchActive, closeHomeSearch]);

  // Left-edge swipe back prioritizes dismissing active Home Search state with zero residual state
  useEffect(() => {
    if (previewOnly || !homeSearchActive || quickDispatchOpen) return;
    const rootEl = homeRootRef.current;
    if (!rootEl) return;

    const tracker = new VelocityTracker(100);
    let startX = 0;
    let startY = 0;
    let width = 390;
    let tracking = false;
    let lastDx = 0;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1 || hasActiveTextSelection()) {
        tracking = false;
        return;
      }
      const touch = e.touches[0];
      if (!touch) return;
      const rect = rootEl.getBoundingClientRect();
      const relX = touch.clientX - rect.left;
      if (relX > EDGE_SWIPE_ZONE_PX) {
        tracking = false;
        return;
      }
      startX = touch.clientX;
      startY = touch.clientY;
      width = rect.width || window.innerWidth || 390;
      lastDx = 0;
      tracker.reset(startX, startY, e.timeStamp || Date.now());
      tracking = true;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!tracking || e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (!touch) return;
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > GESTURE_LOCK_SLOP_PX) {
        tracking = false;
        return;
      }
      lastDx = Math.max(0, dx);
      tracker.add(touch.clientX, touch.clientY, e.timeStamp || Date.now());
    };

    const onTouchEnd = () => {
      if (!tracking) return;
      tracking = false;
      const { vx } = tracker.velocity();
      if (shouldCommitEdgePop(lastDx, width, vx)) {
        closeHomeSearch();
      }
    };

    const onTouchCancel = () => {
      tracking = false;
    };

    rootEl.addEventListener('touchstart', onTouchStart, { passive: true });
    rootEl.addEventListener('touchmove', onTouchMove, { passive: true });
    rootEl.addEventListener('touchend', onTouchEnd, { passive: true });
    rootEl.addEventListener('touchcancel', onTouchCancel, { passive: true });
    return () => {
      rootEl.removeEventListener('touchstart', onTouchStart);
      rootEl.removeEventListener('touchmove', onTouchMove);
      rootEl.removeEventListener('touchend', onTouchEnd);
      rootEl.removeEventListener('touchcancel', onTouchCancel);
    };
  }, [previewOnly, homeSearchActive, quickDispatchOpen, closeHomeSearch]);

  const pmRows = useMemo(
    () => allPmRows(mergedState, terminals),
    [mergedState, terminals],
  );
  const { active: activeRows, archived: archivedRows } = useMemo(
    () => splitArchived(pmRows),
    [pmRows],
  );

  const { active: activeQuickRows } = useMemo(
    () => splitArchivedQuickSessions(mergedState.quick_sessions ?? []),
    [mergedState.quick_sessions],
  );

  useEffect(() => {
    if (!activeRows.length) {
      if (quickTargetPmKey !== QUICK_TARGET_KEY) {
        setQuickTargetPmKey(QUICK_TARGET_KEY);
      }
      return;
    }
    if (
      quickTargetPmKey !== QUICK_TARGET_KEY &&
      (!quickTargetPmKey || !activeRows.some((r) => r.key === quickTargetPmKey))
    ) {
      const preferred =
        (activePm && activeRows.find((r) => r.key === activePm.name)?.key) ||
        activeRows[0].key;
      setQuickTargetPmKey(preferred);
    }
  }, [activeRows, activePm, quickTargetPmKey]);

  // Fetch recent conversation events for active projects that have blocked tasks so `options` & `question` are rich
  const [blockedConvByPm, setBlockedConvByPm] = useState<Record<string, LedgerEvent[]>>({});
  const blockedPmSignature = useMemo(() => {
    const keys = new Set<string>();
    for (const tk of mergedState.tasks) {
      if (tk && tk.status === 'blocked' && !tk.answered && !tk.cleanup && tk.pm) {
        keys.add(tk.pm);
      }
    }
    return [...keys].sort().join('|');
  }, [mergedState.tasks]);

  useEffect(() => {
    if (previewOnly || !blockedPmSignature) return;
    let cancelled = false;
    const pmKeys = blockedPmSignature.split('|').filter(Boolean);
    void Promise.all(
      pmKeys.map(async (pmKey) => {
        const pmRec = mergedState.pms.find((p) => p.name === pmKey);
        if (!pmRec) return null;
        const slug = resolveMobilePmSlug(pmRec);
        if (!slug) return null;
        try {
          const res = await tauriBridge.pmProjectQuery<{ events?: LedgerEvent[] }>(
            'events',
            [slug, '--limit', '60'],
            pmRec.machine ?? null,
          );
          const parsed = parseConversation(res?.events ?? [], 60).map((ev) => ({
            ...ev,
            pm: pmKey,
            task:
              ev.task && pmRec.machine && !ev.task.startsWith(`${pmRec.machine}/`)
                ? `${pmRec.machine}/${ev.task}`
                : ev.task,
          }));
          return [pmKey, parsed] as const;
        } catch {
          return null;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const next: Record<string, LedgerEvent[]> = {};
      for (const entry of entries) {
        if (entry) next[entry[0]] = entry[1];
      }
      if (Object.keys(next).length > 0) {
        setBlockedConvByPm((prev) => ({ ...prev, ...next }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [previewOnly, blockedPmSignature, mergedState.pms]);

  // Pinned "等你拍板" Decision Items across all active projects + blocked QuickSessions
  const triageItems = useMemo<TriageItem[]>(() => {
    const out: TriageItem[] = [];

    for (const q of activeQuickRows) {
      if (q.status !== 'blocked') continue;
      const qInfo = extractQuickQuestion(q);
      const qMachine = quickSessionMachine(q);
      const opts = qInfo ? qInfo.options.map((o) => o.label) : [];
      const recIdx = qInfo ? Math.max(0, qInfo.options.findIndex((o) => o.recommended)) : 0;
      const syntheticTask: FoldedTaskRecord = {
        id: q.id,
        sourceId: quickSessionSourceId(q),
        pm: QUICK_TARGET_KEY,
        title: q.title,
        status: 'blocked',
        machine: qMachine,
      };
      const qProjName = quickSessionProjectName(q, mergedState.pms);
      const qLabelParts = [t(lang, 'noWorkspace'), qProjName, qMachine].filter(Boolean);
      out.push({
        kind: 'quick',
        quickSession: q,
        questionTool: qInfo?.tool || 'AskUserQuestion',
        task: syntheticTask,
        pmKey: QUICK_TARGET_KEY,
        projectLabel: qLabelParts.join(' · '),
        numTag: '',
        questionPreview: qInfo?.question || q.title,
        optionCount: opts.length,
        options: opts,
        recommended: Boolean(qInfo && qInfo.options.some((o) => o.recommended)),
        recommendedIndex: recIdx,
      });
    }

    const activePmsByKey = new Map(
      mergedState.pms.filter((p) => !p.archived).map((p) => [p.name, p]),
    );
    if (activePmsByKey.size === 0) return out;

    const folded = foldReviews(mergedState.tasks);
    const answeredByPm = new Map<string, Set<string>>();
    const blocksByPm = new Map<string, ReturnType<typeof timeline>>();

    for (const [pmKey, pmRec] of activePmsByKey.entries()) {
      const convEvents = blockedConvByPm[pmKey];
      const pmEvents =
        convEvents && convEvents.length > 0
          ? convEvents
          : mergedState.events.filter((e) => e.pm === pmKey);
      const pmTasks = folded.filter((tk) => tk.pm === pmKey);
      const blocks = timeline(pmEvents, pmTasks, pmRec, { lang });
      blocksByPm.set(pmKey, blocks);
      answeredByPm.set(pmKey, answeredTasks(blocks));
    }

    for (const tk of folded) {
      if (!tk || tk.status !== 'blocked' || tk.answered || tk.cleanup) continue;
      const pmRec = activePmsByKey.get(tk.pm);
      if (!pmRec) continue;
      const answeredSet = answeredByPm.get(tk.pm);
      if (answeredSet?.has(tk.id)) continue;

      const blocks = blocksByPm.get(tk.pm) ?? [];
      const qInfo = threadQuestion(tk, blocks);
      let preview = qInfo?.text || '';
      if (!preview) {
        const lastLog = Array.isArray(tk.log) && tk.log.length > 0 ? tk.log[tk.log.length - 1] : null;
        const rawLog = typeof lastLog === 'string' ? lastLog : String(lastLog?.text ?? tk.latest ?? '');
        preview = cleanTaskLog(rawLog).text || logText(lang, rawLog, true);
      }
      const opts = qInfo?.options ?? (Array.isArray(tk.options) ? tk.options : []);
      const recRaw = qInfo?.recommended ?? Boolean(tk.recommended);
      const recIdx =
        typeof qInfo?.recommendedIndex === 'number'
          ? qInfo.recommendedIndex
          : typeof tk.recommended_index === 'number'
            ? Number(tk.recommended_index)
            : 0;

      out.push({
        kind: 'task',
        task: tk,
        pmKey: tk.pm,
        projectLabel: projectDisplayName(pmRec) || tk.pm,
        numTag: formatTaskNumber(tk),
        questionPreview: preview || tk.title,
        optionCount: opts.length,
        options: opts,
        recommended: Boolean(recRaw),
        recommendedIndex: recIdx,
      });
    }

    return out;
  }, [activeQuickRows, mergedState.pms, mergedState.tasks, mergedState.events, blockedConvByPm, lang]);

  const sendMessageToPm = useCallback(
    async (pmKey: string, wireText: string, questionKey?: string): Promise<boolean> => {
      projectChats.assertCurrentHost();
      const pmRec = mergedState.pms.find((p) => p.name === pmKey);
      if (!pmRec) return false;
      const slug = resolveMobilePmSlug(pmRec);
      const msgId = makeClientMsgId(Date.now(), seqRef.current++);
      const pmTerm = terminalFor({ ...pmRec, type: 'pm' }, terminals, pmRec.machine);
      const targetAddr = qualifyMobileTerminalAddress(
        pmRec.machine,
        pmTerm?.address || pmRec.terminal || pmRec.pane,
      );

      if (slug) {
        const remoteQKey =
          pmRec.machine && questionKey
            ? questionKey.replace(
                new RegExp(
                  `^(ask:)?${pmRec.machine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`,
                ),
                '$1',
              )
            : questionKey;
        const res = await tauriBridge.pmExec(
          [
            'project',
            'send',
            slug,
            '--msg-id',
            msgId,
            ...(remoteQKey ? ['--question', remoteQKey] : []),
            `--text=${wireText}`,
          ],
          pmRec.machine ?? null,
          pmRec.repo || null,
        );
        if (res.code === 0) {
          projectChats.assertCurrentHost();
          void (pmRec.machine ? refreshRemote() : refreshAll());
          return true;
        }
      }

      projectChats.assertCurrentHost();
      if (targetAddr && hostMounted.current) {
        const hcRes = await tauriBridge.hcSend(targetAddr, wireText);
        if (hcRes.code === 0) {
          projectChats.assertCurrentHost();
          void refreshTerminals();
          void (pmRec.machine ? refreshRemote() : refreshAll());
          return true;
        }
      }
      return false;
    },
    [mergedState.pms, projectChats, terminals, refreshAll, refreshRemote, refreshTerminals],
  );

  const sendFailure = zh ? '发送失败，请重试' : 'Send failed. Please retry.';
  const handleQuickSettle = useCallback(
    async (item: TriageItem, chosenOption: string) => {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate(10);
        } catch {
          /* ignore */
        }
      }
      setSettledChoiceByTask((prev) => ({ ...prev, [item.task.id]: chosenOption }));
      setSettleError('');
      try {
        if (item.kind === 'quick' && item.quickSession) {
          const q = item.quickSession;
          const qMachine = quickSessionMachine(q);
          const argv = buildQuickSendArgs({
            sourceId: quickSessionSourceId(q),
            text: chosenOption,
            msgId: makeClientMsgId(Date.now(), seqRef.current++),
            question: item.questionTool || 'AskUserQuestion',
            machine: qMachine,
            asyncSend: !qMachine,
          });
          const res = await tauriBridge.pmExec(argv, qMachine || null);
          if (res.code !== 0) throw new Error(res.stderr || res.stdout || sendFailure);
          if (hostMounted.current) void (qMachine ? refreshRemote() : refreshAll());
        } else if (!await sendMessageToPm(item.pmKey, answerText(item.task.title, chosenOption), askKey(item.task.id))) {
          throw new Error(sendFailure);
        }
      } catch (error) {
        setSettledChoiceByTask(prev => {
          const next = { ...prev };
          delete next[item.task.id];
          return next;
        });
        setSettleError(error instanceof Error ? error.message : sendFailure);
      }
    },
    [sendMessageToPm, refreshAll, refreshRemote, sendFailure],
  );

  const handleQuickSessionCreated = useCallback(
    (quickId: string, session: QuickSessionRecord | null) => {
      if (!hostMounted.current) return;
      setQuickText('');
      setQuickDispatchOpen(false);
      if (quickId) {
        onOpenQuickSession?.(quickId, session);
      } else {
        onOpenQuickList?.();
      }
    },
    [onOpenQuickSession, onOpenQuickList],
  );

  const handleQuickDispatchSubmit = useCallback(async () => {
    const targetKey = quickTargetPmKey || (activeRows.length > 0 ? activeRows[0].key : QUICK_TARGET_KEY);
    if (targetKey === QUICK_TARGET_KEY) return;
    const trimmed = quickText.trim();
    if (!trimmed || !targetKey || quickSending) return;
    setQuickSending(true);
    setQuickError('');
    try {
      if (!await sendMessageToPm(targetKey, trimmed)) throw new Error(sendFailure);
      if (!hostMounted.current) return;
      setQuickText('');
      setQuickDispatchOpen(false);
      onSelectProject(targetKey);
    } catch (error) {
      setQuickError(error instanceof Error ? error.message : sendFailure);
    } finally {
      setQuickSending(false);
    }
  }, [
    quickText,
    quickTargetPmKey,
    sendFailure,
    activeRows,
    quickSending,
    sendMessageToPm,
    onSelectProject,
  ]);

  // Global Today Token Pulse KPI
  const todayPulseKpi = useMemo(() => {
    const scoped = selectTokenScope(tokenData, '__all__', mergedState.pms);
    const todaySlice = scoped?.ranges?.today ?? null;
    return filterTokenSlice(todaySlice, { agent: 'all', metric: 'tokens', dim: 'task' }).kpi;
  }, [tokenData, mergedState.pms]);

  // Counts for Whisper Filter Pills
  const unsettledTriageCount = useMemo(
    () => triageItems.filter((it) => !settledChoiceByTask[it.task.id]).length,
    [triageItems, settledChoiceByTask],
  );

  const settledTaskCountsByPm = useMemo(() => {
    const counts = new Map<string, number>();
    for (const it of triageItems) {
      if (settledChoiceByTask[it.task.id]) {
        counts.set(it.pmKey, (counts.get(it.pmKey) || 0) + 1);
      }
    }
    return counts;
  }, [triageItems, settledChoiceByTask]);

  const visibleQuickRows = useMemo(
    () =>
      filter === 'ssh'
        ? activeQuickRows.filter((q) => Boolean(quickSessionMachine(q)))
        : activeQuickRows,
    [activeQuickRows, filter],
  );

  const quickBlockedCount = useMemo(
    () => visibleQuickRows.filter((q) => q.status === 'blocked' && !settledChoiceByTask[q.id]).length,
    [visibleQuickRows, settledChoiceByTask],
  );

  const quickWorkingCount = useMemo(
    () => visibleQuickRows.filter((q) => q.status === 'working').length,
    [visibleQuickRows],
  );

  const quickRemoteCount = useMemo(
    () => activeQuickRows.filter((q) => Boolean(quickSessionMachine(q))).length,
    [activeQuickRows],
  );

  const waitRowsCount = useMemo(
    () =>
      activeRows.filter(
        (r) => rowAttentionTotal(r, settledTaskCountsByPm.get(r.key) || 0) > 0,
      ).length +
      activeQuickRows.filter((q) => q.status === 'blocked' && !settledChoiceByTask[q.id]).length,
    [activeRows, activeQuickRows, settledTaskCountsByPm, settledChoiceByTask],
  );

  const workRowsCount = useMemo(
    () =>
      activeRows.filter(
        (r) =>
          r.status === 'working' ||
          r.working > 0 ||
          (r.activeAgents ?? 0) > 0 ||
          (r.review ?? 0) > 0 ||
          r.contextLevel === 'over' ||
          r.contextLevel === 'near',
      ).length + activeQuickRows.filter((q) => q.status === 'working').length,
    [activeRows, activeQuickRows],
  );

  const sshRowsCount = useMemo(
    () => activeRows.filter((r) => Boolean(r.machine)).length + quickRemoteCount,
    [activeRows, quickRemoteCount],
  );

  const filteredActiveRows = useMemo(() => {
    if (filter === 'wait') {
      return activeRows.filter(
        (r) => rowAttentionTotal(r, settledTaskCountsByPm.get(r.key) || 0) > 0,
      );
    }
    if (filter === 'work') {
      return activeRows.filter(
        (r) =>
          r.status === 'working' ||
          r.working > 0 ||
          (r.activeAgents ?? 0) > 0 ||
          (r.review ?? 0) > 0 ||
          r.contextLevel === 'over' ||
          r.contextLevel === 'near',
      );
    }
    if (filter === 'ssh') {
      return activeRows.filter((r) => Boolean(r.machine));
    }
    return activeRows;
  }, [activeRows, filter, settledTaskCountsByPm]);

  const filteredProjectGroups = useMemo(
    () => groupProjectRows(filteredActiveRows, { settledCounts: settledTaskCountsByPm }),
    [filteredActiveRows, settledTaskCountsByPm],
  );
  const showGroupModeToggle = useMemo(
    () => hasRemoteProjectMachines(activeRows, machines),
    [activeRows, machines],
  );
  const effectiveProjectGroupMode = showGroupModeToggle ? projectGroupMode : 'status';
  const filteredProjectMachineGroups = useMemo(
    () =>
      effectiveProjectGroupMode === 'machine'
        ? groupProjectRowsByMachine(filteredActiveRows, {
            machines,
            lang,
            settledCounts: settledTaskCountsByPm,
          })
        : [],
    [effectiveProjectGroupMode, filteredActiveRows, machines, lang, settledTaskCountsByPm],
  );
  const collapsedMachineSet = useMemo(
    () => new Set(collapsedMachineGroups),
    [collapsedMachineGroups],
  );

  const homeSearchResult = useMemo(
    () =>
      hasHomeSearchQuery
        ? searchMobileHome(homeSearchQuery, {
            rows: pmRows,
            pms: mergedState.pms,
            tasks: mergedState.tasks,
            events: mergedState.events,
            machines,
            activeHostName: activeHost?.name,
            lang,
            now: nowMs,
          })
        : { query: '', terms: [], projects: [], threads: [] },
    [
      hasHomeSearchQuery,
      homeSearchQuery,
      pmRows,
      mergedState.pms,
      mergedState.tasks,
      mergedState.events,
      machines,
      activeHost?.name,
      lang,
      nowMs,
    ],
  );

  const renderHomeHighlighted = useCallback(
    (text: string): React.ReactNode => {
      if (!text || !homeSearchResult.terms.length) return text;
      const segs = highlightSegments(text, homeSearchResult.terms);
      if (segs.length === 1 && !segs[0].match) return text;
      return segs.map((seg, idx) =>
        seg.match ? (
          <mark key={idx} data-search-mark="match" className="m-search-mark">
            {seg.text}
          </mark>
        ) : (
          <React.Fragment key={idx}>{seg.text}</React.Fragment>
        ),
      );
    },
    [homeSearchResult.terms],
  );

  const allRowMachines = useMemo(
    () => Array.from(new Set(activeRows.map((r) => r.machine).filter(Boolean))),
    [activeRows],
  );

  const onlyInactiveFiltered =
    filteredProjectGroups.attention.length === 0 && filteredProjectGroups.online.length === 0;
  const inactiveExpanded =
    inactiveOpenPref !== null ? inactiveOpenPref : onlyInactiveFiltered;

  const handleToggleInactive = useCallback(() => {
    setInactiveOpenPref((prev) => {
      const current = prev !== null ? prev : onlyInactiveFiltered;
      const next = !current;
      try {
        localStorage.setItem('dudu.mobile.inactiveOpen', String(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }, [onlyInactiveFiltered]);

  const handleMobileAttentionTap = useCallback(
    (row: SidebarPmRow) => {
      const attn = row.attention;
      const targetThread = attn?.firstThreadId ?? null;
      if (!attn?.pmBlocked && targetThread) {
        const openThreadSheet = (attn?.blockedTasks ?? 0) === 0;
        onJumpToTriageQuestion(row.key, targetThread, { openThreadSheet });
        return;
      }
      onSelectProject(row.key);
    },
    [onJumpToTriageQuestion, onSelectProject],
  );

  const connectedSshMachines = useMemo(() => {
    const fromMachines = machines
      .filter((m) => m.state === 'connected' && m.name)
      .map((m) => `ssh:${m.name}`);
    if (fromMachines.length > 0) return Array.from(new Set(fromMachines));
    const fromRows = activeRows
      .filter((r) => Boolean(r.machine))
      .map((r) => `ssh:${r.machine}`);
    return Array.from(new Set(fromRows));
  }, [machines, activeRows]);

  const statusText =
    connectionStatus === 'connected'
      ? connectedSshMachines.length > 0
        ? `${connectedSshMachines.slice(0, 2).join(', ')} ${zh ? '已连接' : 'connected'}`
        : zh
          ? '在线'
          : 'Online'
      : {
          polling: zh ? '慢速同步中' : 'Syncing (fallback)',
          reconnecting: zh ? '重连中' : 'Reconnecting',
          unauthorized: zh ? '需重配' : 'Re-auth',
          offline: zh ? '离线' : 'Offline',
          unpaired: zh ? '离线' : 'Offline',
        }[connectionStatus];

  const hostDotColor =
    connectionStatus === 'connected'
      ? 'var(--m-dot-work)'
      : connectionStatus === 'polling' || connectionStatus === 'reconnecting'
        ? 'var(--m-dot-wait)'
        : connectionStatus === 'unauthorized'
          ? 'var(--m-dot-warn)'
          : 'var(--m-ink-3)';

  const isQuickTargetSelected =
    quickTargetPmKey === QUICK_TARGET_KEY || activeRows.length === 0;
  const quickTargetRow = isQuickTargetSelected
    ? null
    : activeRows.find((r) => r.key === quickTargetPmKey) || activeRows[0] || null;
  const quickTargetLabel = isQuickTargetSelected
    ? t(lang, 'noWorkspace')
    : quickTargetRow
      ? quickTargetRow.pm
        ? projectDisplayName(quickTargetRow.pm) || quickTargetRow.label
        : quickTargetRow.label
      : t(lang, 'noWorkspace');
  const loadingProjects = !activeRows.length && (loading || !remoteLoaded || !projectsLoaded);

  const quickDispatchModal = quickDispatchOpen ? (
    <div
      data-testid="inbox-quick-dispatch-sheet"
      style={{
        position: 'fixed',
        left: 0,
        right: 0,
        top: quickKeyboard.viewportTop,
        bottom: quickKeyboard.bottomOffset,
        zIndex: 210,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'flex-end',
      }}
    >
      <div
        className="m-scrim--entering"
        onClick={() => {
          quickCreatePickerCloseRef.current?.();
          setQuickDispatchOpen(false);
        }}
        style={{
          position: 'absolute',
          inset: 0,
          backgroundColor: 'var(--m-scrim)',
        }}
      />

      <div
        className="m-sheet--entering"
        style={{
          position: 'relative',
          zIndex: 1,
          margin: quickKeyboard.isOpen
            ? '0 10px 10px'
            : '0 10px calc(10px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))',
          borderRadius: 'var(--radius-sheet-lg)',
          backgroundColor: 'var(--m-surface)',
          border: '1px solid var(--m-line-strong)',
          padding: '12px 14px 14px',
          boxShadow: 'var(--shadow-modal)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          color: 'var(--m-ink)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div
            className="scrollbar-hidden"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              overflowX: 'auto',
              overscrollBehaviorX: 'contain',
              WebkitOverflowScrolling: 'touch',
              flex: 1,
              minWidth: 0,
            }}
          >
            <button
              type="button"
              data-testid={`quick-dispatch-proj-${QUICK_TARGET_KEY}`}
              className="m-press-pill"
              onClick={() => {
                setQuickTargetPmKey(QUICK_TARGET_KEY);
                quickCreatePickerCloseRef.current?.();
                setQuickError('');
              }}
              style={{
                height: 28,
                padding: '0 11px',
                borderRadius: 'var(--radius-pill)',
                fontSize: 12.5,
                fontWeight: isQuickTargetSelected ? 600 : 500,
                backgroundColor: isQuickTargetSelected ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                color: isQuickTargetSelected ? 'var(--m-cta-ink)' : 'var(--m-ink-2)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                whiteSpace: 'nowrap',
                flexShrink: 0,
              }}
            >
              <NoWorkspaceIcon size={13} />
              <span>{t(lang, 'noWorkspace')}</span>
            </button>

            {activeRows.length > 0 && (
              <span
                aria-hidden="true"
                style={{
                  width: 1,
                  height: 16,
                  backgroundColor: 'var(--m-line-strong)',
                  flexShrink: 0,
                }}
              />
            )}

            {activeRows.map((r) => {
              const label = r.pm ? projectDisplayName(r.pm) || r.label : r.label;
              const selected = !isQuickTargetSelected && r.key === (quickTargetRow?.key || '');
              return (
                <button
                  key={r.key}
                  type="button"
                  data-testid={`quick-dispatch-proj-${r.key}`}
                  className="m-press-pill"
                  onClick={() => {
                    setQuickTargetPmKey(r.key);
                    quickCreatePickerCloseRef.current?.();
                    setQuickError('');
                  }}
                  style={{
                    height: 28,
                    padding: '0 11px',
                    borderRadius: 'var(--radius-pill)',
                    fontSize: 12.5,
                    fontWeight: selected ? 600 : 500,
                    backgroundColor: selected ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                    color: selected ? 'var(--m-cta-ink)' : 'var(--m-ink-2)',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            aria-label={zh ? '关闭' : 'Close'}
            onClick={() => {
              quickCreatePickerCloseRef.current?.();
              setQuickDispatchOpen(false);
            }}
            style={{
              width: 28,
              height: 28,
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-surface-2)',
              color: 'var(--m-ink-2)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <X size={14} />
          </button>
        </div>

        {isQuickTargetSelected ? (
          <MobileQuickCreateComposer
            variant="embedded"
            active={quickDispatchOpen}
            activeHost={activeHost}
            focusOnMount
            draft={quickText}
            onDraftChange={setQuickText}
            closePickerRef={quickCreatePickerCloseRef}
            onCreated={handleQuickSessionCreated}
            lang={lang}
          />
        ) : (
          <>
            <textarea
              ref={quickTextareaRef}
              data-testid="inbox-quick-dispatch-textarea"
              rows={3}
              value={quickText}
              onCompositionStart={() => {
                quickComposingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                quickComposingRef.current = false;
                const nextVal = e.currentTarget.value;
                setQuickText((prev) => (prev === nextVal ? prev : nextVal));
              }}
              onChange={(e) => setQuickText(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposingKeyEvent(e, quickComposingRef.current)) return;
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleQuickDispatchSubmit();
                }
              }}
              placeholder={
                zh
                  ? `交代任务、追问或派发给 ${quickTargetLabel}…`
                  : `Dispatch a task or follow up with ${quickTargetLabel}…`
              }
              style={{
                width: '100%',
                minHeight: 74,
                resize: 'none',
                background: 'transparent',
                border: 'none',
                outline: 'none',
                fontSize: 16,
                lineHeight: 1.45,
                color: 'var(--m-ink)',
              }}
            />

            {quickError && (
              <div style={{ fontSize: 12, color: 'var(--m-dot-warn)', wordBreak: 'break-word' }}>
                {quickError}
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontSize: 12, color: 'var(--m-ink-3)' }}>
                {activeHost?.name || 'Local'}
              </span>

              <button
                type="button"
                data-testid="inbox-quick-dispatch-send"
                disabled={!quickText.trim() || quickSending}
                onPointerDown={(e) => e.preventDefault()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void handleQuickDispatchSubmit()}
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: quickText.trim() ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                  color: quickText.trim() ? 'var(--m-cta-ink)' : 'var(--m-ink-3)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                {quickSending ? (
                  <Loader2 size={15} className="spinner" />
                ) : (
                  <ArrowUp size={16} strokeWidth={2.4} />
                )}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  ) : null;

  return (
    <div
      ref={homeRootRef}
      data-testid="mobile-home-view"
      data-home-search-active={homeSearchActive ? 'true' : 'false'}
      style={{
        marginTop: homeSearchKeyboard.viewportTop,
        marginBottom: homeSearchKeyboard.bottomOffset,
        flex: 1,
        minHeight: 0,
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: 'var(--m-bg)',
        color: 'var(--m-ink)',
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      {/* Top Safe-Area Bar (Zero bottom border box) */}
      <header
        data-testid="mobile-home-header"
        style={{
          paddingTop: 'calc(6px + var(--mobile-header-safe-top, env(safe-area-inset-top)))',
          paddingLeft: 18,
          paddingRight: 18,
          paddingBottom: 4,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexShrink: 0,
        }}
      >
        {/* Left: 36px circular dudu smile orb */}
        <button
          type="button"
          data-testid="mobile-brand-orb"
          className="m-press-pill"
          onClick={() => (onOpenProjectInfo ? onOpenProjectInfo() : onOpenHostSwitcher())}
          aria-label={zh ? '项目与外观设置' : 'Project & appearance settings'}
          style={{
            width: 36,
            height: 36,
            borderRadius: 'var(--radius-pill)',
            backgroundColor: 'var(--m-surface-2)',
            border: '1px solid var(--m-line)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--m-ink)',
            flexShrink: 0,
          }}
        >
          <DuduSmileGlyph size={17} />
        </button>

        {/* Right: Today Token Pulse Pill + 36px Circular Host Manager Button */}
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <button
            type="button"
            data-testid="mobile-token-pulse-pill"
            className="m-press-pill"
            onClick={() => onOpenTokens?.('__all__')}
            title={zh ? '查看全局 Token 用量' : 'View global Token usage'}
            style={{
              height: 34,
              padding: '0 12px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-surface-2)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 7,
              fontSize: 12.5,
              color: 'var(--m-ink)',
            }}
          >
            <BarChart3 size={14} style={{ color: 'var(--m-ink-2)', flexShrink: 0 }} />
            {todayPulseKpi.total_tokens > 0 || todayPulseKpi.estimated_cost_usd > 0 ? (
              <>
                <span className="font-mono tabular-nums" style={{ fontWeight: 600 }}>
                  {formatUsd(todayPulseKpi.estimated_cost_usd)}
                </span>
                <span style={{ color: 'var(--m-ink-3)' }}>·</span>
                <span className="font-mono tabular-nums" style={{ color: 'var(--m-ink-2)' }}>
                  {formatTokens(todayPulseKpi.weighted_tokens)} {zh ? '有效' : 'eff'}
                </span>
              </>
            ) : (
              <span style={{ fontWeight: 500, color: 'var(--m-ink-2)' }}>
                {zh ? '费用与用量' : 'Usage'}
              </span>
            )}
          </button>

          <button
            type="button"
            className="mobile-circle-btn"
            onClick={onOpenHostSwitcher}
            aria-label={zh ? '管理主机' : 'Manage hosts'}
          >
            <Monitor size={15} />
          </button>

          {onOpenNewProject && (
            <button
              type="button"
              data-testid="mobile-new-project-btn"
              className="mobile-circle-btn"
              onClick={onOpenNewProject}
              title={t(lang, 'newProject')}
              aria-label={t(lang, 'newProject')}
            >
              <Plus size={16} />
            </button>
          )}
        </div>
      </header>

      {/* Inline Dismissible Alert Below Safe-Area Header */}
      {settleError && (
        <div style={{ padding: '6px 18px 2px', flexShrink: 0 }}>
          <div
            role="alert"
            data-testid="mobile-home-settle-error"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              padding: '10px 12px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--m-surface)',
              border: '1px solid var(--m-dot-warn)',
              color: 'var(--m-dot-warn)',
              fontSize: 12.5,
              lineHeight: 1.4,
            }}
          >
            <AlertCircle size={14} style={{ flexShrink: 0 }} aria-hidden="true" />
            <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{settleError}</span>
            <button
              type="button"
              data-testid="mobile-home-settle-error-dismiss"
              onClick={() => setSettleError('')}
              aria-label={zh ? '关闭错误提示' : 'Dismiss error'}
              style={{
                width: 24,
                height: 24,
                borderRadius: 'var(--radius-pill)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--m-dot-warn)',
                flexShrink: 0,
              }}
            >
              <X size={13.5} />
            </button>
          </div>
        </div>
      )}

      {/* Scrollable Calm Inbox Stream */}
      <div
        className="scrollbar-hidden"
        onTouchStart={(e) => {
          const touch = e.touches[0];
          if (!touch) return;
          homeTouchStartRef.current = { x: touch.clientX, y: touch.clientY };
        }}
        onTouchMove={(e) => {
          const touch = e.touches[0];
          const startPt = homeTouchStartRef.current;
          if (!touch || !startPt) return;
          const dy = touch.clientY - startPt.y;
          const dx = Math.abs(touch.clientX - startPt.x);
          if (Math.abs(dy) > 22 && Math.abs(dy) > dx * 1.2 && typeof document !== 'undefined') {
            if (document.activeElement === homeSearchInputRef.current) {
              homeSearchInputRef.current?.blur();
              homeTouchStartRef.current = null;
            }
          }
        }}
        onTouchEnd={() => {
          homeTouchStartRef.current = null;
        }}
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          overscrollBehaviorY: 'contain',
          WebkitOverflowScrolling: 'touch',
          padding: homeSearchActive
            ? '10px 18px calc(28px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))'
            : '10px 18px calc(92px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))',
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
        }}
      >
        {/* Editorial Hero Block */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <h1
            style={{
              margin: 0,
              fontSize: 27,
              fontWeight: 700,
              letterSpacing: '-0.028em',
              lineHeight: 1.15,
              color: 'var(--m-ink)',
            }}
          >
            {zh ? '收件箱' : 'Inbox'}
          </h1>

          <button
            type="button"
            data-testid="active-host-pill"
            onClick={onOpenHostSwitcher}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 7,
              fontSize: 13,
              color: 'var(--m-ink-2)',
              width: 'fit-content',
              padding: '2px 0',
              textAlign: 'left',
            }}
          >
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: hostDotColor,
                flexShrink: 0,
              }}
            />
            <span>
              {activeHost
                ? `${activeHost.name} · ${statusText}`
                : zh
                  ? '+ 添加/切换主机'
                  : '+ Add Host'}
            </span>
            <ChevronDown size={12} style={{ opacity: 0.6, flexShrink: 0 }} />
          </button>
        </div>

        {/* Restrained Global Search Bar (Projects + Cross-Project Threads, strict 16px input) */}
        <div
          data-testid="mobile-home-search-bar"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <div
            style={{
              flex: 1,
              minWidth: 0,
              height: 38,
              padding: '0 11px',
              borderRadius: 'var(--radius-xl)',
              backgroundColor: 'var(--m-surface)',
              border: homeSearchActive
                ? '1px solid var(--m-line-strong)'
                : '1px solid var(--m-line)',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              transition: 'border-color 150ms ease',
            }}
          >
            <Search size={15} aria-hidden="true" style={{ color: 'var(--m-ink-3)', flexShrink: 0 }} />
            <input
              ref={homeSearchInputRef}
              data-testid="mobile-home-search-input"
              className="m-search-input"
              type="search"
              inputMode="search"
              enterKeyHint="search"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              value={homeSearchQuery}
              onFocus={() => setHomeSearchOpen(true)}
              onChange={(e) => {
                setHomeSearchOpen(true);
                setHomeSearchQuery(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Escape') {
                  e.preventDefault();
                  closeHomeSearch();
                }
              }}
              placeholder={t(lang, 'mobileHomeSearchPlaceholder')}
              aria-label={t(lang, 'mobileHomeSearchLabel')}
              style={{
                flex: 1,
                minWidth: 0,
                border: 'none',
                outline: 'none',
                background: 'transparent',
                fontSize: 16,
                lineHeight: 1.3,
                color: 'var(--m-ink)',
              }}
            />
            {homeSearchQuery && (
              <button
                type="button"
                data-testid="mobile-home-search-clear"
                aria-label={t(lang, 'mobileHomeSearchClear')}
                onClick={() => {
                  setHomeSearchQuery('');
                  homeSearchInputRef.current?.focus();
                }}
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  color: 'var(--m-ink-2)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <X size={12.5} />
              </button>
            )}
          </div>

          {homeSearchActive && (
            <button
              type="button"
              data-testid="mobile-home-search-cancel"
              onClick={closeHomeSearch}
              style={{
                height: 36,
                padding: '0 4px',
                fontSize: 14.5,
                fontWeight: 500,
                color: 'var(--m-ink-2)',
                flexShrink: 0,
              }}
            >
              {t(lang, 'mobileHomeSearchCancel')}
            </button>
          )}
        </div>

        {/* Partitioned Global Search Results (Projects + Cross-Project Threads) */}
        {hasHomeSearchQuery ? (
          <div
            data-testid="mobile-home-search-results"
            style={{ display: 'flex', flexDirection: 'column', gap: 18 }}
          >
            {homeSearchResult.projects.length === 0 && homeSearchResult.threads.length === 0 ? (
              <div
                data-testid="mobile-home-search-empty"
                style={{
                  padding: '34px 20px',
                  borderRadius: 'var(--radius-bubble)',
                  backgroundColor: 'var(--m-surface)',
                  border: '1px solid var(--m-line)',
                  textAlign: 'center',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 8,
                  color: 'var(--m-ink-2)',
                }}
              >
                <Search size={20} style={{ color: 'var(--m-ink-3)' }} />
                <div style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--m-ink)' }}>
                  {t(lang, 'mobileHomeSearchEmpty')}
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--m-ink-3)', maxWidth: 260 }}>
                  {t(lang, 'mobileHomeSearchEmptyHint')}
                </div>
              </div>
            ) : (
              <>
                {homeSearchResult.projects.length > 0 && (
                  <section
                    data-testid="mobile-home-search-projects"
                    style={{ display: 'flex', flexDirection: 'column' }}
                  >
                    <div
                      style={{
                        fontSize: 12.5,
                        fontWeight: 600,
                        color: 'var(--m-ink-3)',
                        paddingBottom: 6,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}
                    >
                      <span>{t(lang, 'mobileHomeSearchProjects')}</span>
                      <span className="font-mono tabular-nums">
                        {homeSearchResult.projects.length}
                      </span>
                    </div>

                    {homeSearchResult.projects.map((hit) => {
                      const row = hit.row;
                      const settledCount = settledTaskCountsByPm.get(row.key) || 0;
                      const effectiveAttention = rowAttentionTotal(row, settledCount);
                      const hostTag = formatMachineTag(row.machine, machines, allRowMachines);
                      const dotOpts = {
                        waitingOverride: effectiveAttention,
                        hasUnreadReply: Boolean(unreadPmProjects[row.key]),
                      };
                      const dotState = getMobileProjectDotState(row, dotOpts);

                      return (
                        <button
                          key={hit.key}
                          type="button"
                          data-testid={`mobile-home-search-project-${row.key}`}
                          className="m-press-row"
                          onClick={() => {
                            markProjectRead(row.key);
                            closeHomeSearch();
                            onSelectProject(row.key);
                          }}
                          style={{
                            width: '100%',
                            minHeight: 52,
                            padding: '9px 0',
                            display: 'flex',
                            alignItems: 'center',
                            gap: 11,
                            textAlign: 'left',
                            borderBottom: '1px solid var(--m-line)',
                            opacity: hit.archived ? 0.7 : 1,
                          }}
                        >
                          <span
                            className={getMobileProjectDotClassName(dotState) || undefined}
                            style={getMobileProjectDotStyle(row, dotOpts)}
                          />

                          <div
                            style={{
                              flex: 1,
                              minWidth: 0,
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 2,
                            }}
                          >
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 7,
                                minWidth: 0,
                              }}
                            >
                              <span
                                style={{
                                  fontSize: 15,
                                  fontWeight: 550,
                                  color: 'var(--m-ink)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {renderHomeHighlighted(hit.displayName)}
                              </span>
                              {hostTag.label ? (
                                <span
                                  className="font-mono"
                                  style={{
                                    fontSize: 11,
                                    lineHeight: 1.35,
                                    color: 'var(--m-ink-2)',
                                    backgroundColor: 'var(--m-surface-2)',
                                    border: '1px solid var(--m-line)',
                                    padding: '1px 6px',
                                    borderRadius: 'var(--radius-sm)',
                                    maxWidth: 84,
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                    flexShrink: 0,
                                  }}
                                >
                                  {renderHomeHighlighted(hostTag.label)}
                                </span>
                              ) : null}
                              {hit.archived ? (
                                <span
                                  style={{
                                    fontSize: 10.5,
                                    color: 'var(--m-ink-3)',
                                    backgroundColor: 'var(--m-surface-2)',
                                    padding: '1px 6px',
                                    borderRadius: 'var(--radius-pill)',
                                    flexShrink: 0,
                                  }}
                                >
                                  {t(lang, 'archived')}
                                </span>
                              ) : null}
                            </div>

                            {hit.folderLabel ? (
                              <span
                                className="font-mono"
                                style={{
                                  fontSize: 11.5,
                                  color: 'var(--m-ink-3)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {renderHomeHighlighted(hit.folderLabel)}
                              </span>
                            ) : null}
                          </div>

                          <ChevronRight
                            size={14}
                            style={{ color: 'var(--m-ink-3)', opacity: 0.55, flexShrink: 0 }}
                          />
                        </button>
                      );
                    })}
                  </section>
                )}

                {homeSearchResult.threads.length > 0 && (
                  <section
                    data-testid="mobile-home-search-threads"
                    style={{ display: 'flex', flexDirection: 'column' }}
                  >
                    <div
                      style={{
                        fontSize: 12.5,
                        fontWeight: 600,
                        color: 'var(--m-ink-3)',
                        paddingBottom: 6,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}
                    >
                      <span>{t(lang, 'mobileHomeSearchThreads')}</span>
                      <span className="font-mono tabular-nums">
                        {homeSearchResult.threads.length}
                      </span>
                    </div>

                    {homeSearchResult.threads.map((hit) => {
                      const dotColor =
                        hit.group === 'waiting'
                          ? 'var(--m-dot-wait)'
                          : hit.group === 'review'
                            ? 'var(--status-review-fg)'
                            : hit.group === 'working' || hit.group === 'finished'
                              ? 'var(--m-dot-work)'
                              : 'var(--m-ink-3)';

                      return (
                        <button
                          key={hit.key}
                          type="button"
                          data-testid={`mobile-home-search-thread-${hit.taskId}`}
                          className="m-press-row"
                          onClick={() => {
                            closeHomeSearch();
                            onJumpToTriageQuestion(hit.pmKey, hit.taskId, {
                              openThreadSheet: true,
                            });
                          }}
                          style={{
                            width: '100%',
                            minHeight: 56,
                            padding: '10px 0',
                            display: 'flex',
                            alignItems: 'center',
                            gap: 11,
                            textAlign: 'left',
                            borderBottom: '1px solid var(--m-line)',
                          }}
                        >
                          <span
                            style={{
                              width: 7,
                              height: 7,
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor: dotColor,
                              flexShrink: 0,
                              alignSelf: 'flex-start',
                              marginTop: 7,
                            }}
                          />

                          <div
                            style={{
                              flex: 1,
                              minWidth: 0,
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 3,
                            }}
                          >
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 6,
                                minWidth: 0,
                              }}
                            >
                              {hit.numTag ? (
                                <span
                                  className="font-mono tabular-nums"
                                  style={{
                                    fontSize: 12.5,
                                    fontWeight: 600,
                                    color: 'var(--m-ink-2)',
                                    flexShrink: 0,
                                  }}
                                >
                                  {renderHomeHighlighted(hit.numTag)}
                                </span>
                              ) : null}
                              <span
                                style={{
                                  fontSize: 14.5,
                                  fontWeight: 550,
                                  color: 'var(--m-ink)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {renderHomeHighlighted(hit.title)}
                              </span>
                            </div>

                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 6,
                                fontSize: 12,
                                color: 'var(--m-ink-3)',
                                minWidth: 0,
                                overflow: 'hidden',
                              }}
                            >
                              <span
                                style={{
                                  fontSize: 11,
                                  fontWeight: 500,
                                  color: 'var(--m-ink-2)',
                                  backgroundColor: 'var(--m-surface-2)',
                                  padding: '1px 6px',
                                  borderRadius: 'var(--radius-pill)',
                                  maxWidth: 110,
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                  flexShrink: 0,
                                }}
                              >
                                {renderHomeHighlighted(hit.projectLabel)}
                              </span>
                              {hit.branch ? (
                                <span
                                  className="font-mono"
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 3,
                                    fontSize: 11.5,
                                    minWidth: 0,
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  <GitBranch size={11} style={{ flexShrink: 0 }} />
                                  <span
                                    style={{
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                  >
                                    {renderHomeHighlighted(hit.branch)}
                                  </span>
                                </span>
                              ) : null}
                              {hit.statusText ? (
                                <span style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
                                  · {hit.statusText}
                                </span>
                              ) : null}
                            </div>
                          </div>

                          <div
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                              flexShrink: 0,
                            }}
                          >
                            {hit.ageText ? (
                              <span
                                className="font-mono tabular-nums"
                                style={{ fontSize: 11.5, color: 'var(--m-ink-3)' }}
                              >
                                {hit.ageText}
                              </span>
                            ) : null}
                            <ChevronRight
                              size={14}
                              style={{ color: 'var(--m-ink-3)', opacity: 0.55 }}
                            />
                          </div>
                        </button>
                      );
                    })}
                  </section>
                )}
              </>
            )}
          </div>
        ) : (
          <>
        {/* Whisper Filter Pills */}
        {(activeRows.length > 0 || activeQuickRows.length > 0) && (
          <div
            data-testid="mobile-inbox-filters"
            className="scrollbar-hidden"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              overflowX: 'auto',
              overscrollBehaviorX: 'contain',
              WebkitOverflowScrolling: 'touch',
              flexShrink: 0,
            }}
          >
            {(
              [
                { id: 'all' as const, label: zh ? '全部' : 'All', cnt: activeRows.length },
                {
                  id: 'wait' as const,
                  label: zh ? '待拍板' : 'Waiting',
                  cnt: Math.max(unsettledTriageCount, waitRowsCount),
                },
                { id: 'work' as const, label: zh ? '执行中' : 'Running', cnt: workRowsCount },
                ...(sshRowsCount > 0 || filter === 'ssh'
                  ? [{ id: 'ssh' as const, label: zh ? '远端' : 'Remote', cnt: sshRowsCount }]
                  : []),
              ] as const
            ).map((pill) => {
              const active = filter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  data-testid={`inbox-filter-${pill.id}`}
                  className="m-press-pill"
                  onClick={() => setFilter(pill.id)}
                  style={{
                    height: 31,
                    padding: '0 13px',
                    borderRadius: 'var(--radius-pill)',
                    fontSize: 13,
                    fontWeight: active ? 600 : 500,
                    color: active ? 'var(--m-cta-ink)' : 'var(--m-ink-2)',
                    backgroundColor: active ? 'var(--m-cta-bg)' : 'transparent',
                    border: active ? '1px solid transparent' : '1px solid var(--m-line)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  <span>{pill.label}</span>
                  <span
                    className="font-mono tabular-nums"
                    style={{ opacity: 0.68, fontSize: 12 }}
                  >
                    {pill.cnt}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Calm Monochrome Decision Deck (Zero orange background wash!) */}
        {(filter === 'all' || filter === 'wait') && triageItems.length > 0 && (
          <section
            data-testid="waiting-triage-deck"
            style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
          >
            {triageItems.map((item) => {
              const settledChoice = settledChoiceByTask[item.task.id];
              if (settledChoice) {
                return (
                  <div
                    key={item.task.id}
                    data-testid={`triage-settled-${item.task.id}`}
                    style={{
                      padding: '11px 14px',
                      borderRadius: 'var(--radius-modal)',
                      backgroundColor: 'var(--m-surface)',
                      border: '1px solid var(--m-line)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      fontSize: 13.5,
                      color: 'var(--m-ink-2)',
                    }}
                  >
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 7,
                        minWidth: 0,
                      }}
                    >
                      <Check size={14} style={{ color: 'var(--m-dot-work)', flexShrink: 0 }} />
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {zh ? `已拍板：${settledChoice}` : `Decided: ${settledChoice}`}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        if (item.kind === 'quick' && item.quickSession) {
                          onOpenQuickSession?.(item.quickSession.id, item.quickSession);
                        } else {
                          onJumpToTriageQuestion(item.pmKey, item.task.id);
                        }
                      }}
                      style={{ fontSize: 12, color: 'var(--m-ink-3)', flexShrink: 0 }}
                    >
                      {zh ? '查看' : 'View'}
                    </button>
                  </div>
                );
              }

              const cardTestId =
                item.kind === 'quick' && item.quickSession
                  ? `triage-card-quick-${item.quickSession.id}`
                  : `triage-card-${item.task.id}`;
              const openItem = () => {
                if (item.kind === 'quick' && item.quickSession) {
                  onOpenQuickSession?.(item.quickSession.id, item.quickSession);
                } else {
                  onJumpToTriageQuestion(item.pmKey, item.task.id);
                }
              };

              return (
                <div
                  key={item.task.id}
                  role="button"
                  tabIndex={0}
                  data-testid={cardTestId}
                  className="m-press-card"
                  onClick={openItem}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      openItem();
                    }
                  }}
                  style={{
                    width: '100%',
                    textAlign: 'left',
                    borderRadius: 'var(--radius-bubble)',
                    backgroundColor: 'var(--m-surface)',
                    border: '1px solid var(--m-line-strong)',
                    padding: '14px 15px 12px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    boxShadow: 'var(--shadow-card)',
                    cursor: 'pointer',
                  }}
                >
                  {/* Top Meta Row */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      fontSize: 12,
                      color: 'var(--m-ink-2)',
                    }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span
                        style={{
                          width: 7,
                          height: 7,
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: 'var(--m-dot-wait)',
                          flexShrink: 0,
                        }}
                      />
                      <b style={{ color: 'var(--m-ink)', fontWeight: 600 }}>{item.projectLabel}</b>
                      {item.numTag && (
                        <span className="font-mono tabular-nums">{item.numTag}</span>
                      )}
                    </span>

                    <span
                      style={{
                        color: 'var(--m-ink-2)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 2,
                        fontSize: 12,
                      }}
                    >
                      <span>{zh ? '去拍板' : 'Decide'}</span>
                      <ChevronRight size={13} />
                    </span>
                  </div>

                  {/* Decision Title */}
                  <div
                    style={{
                      fontSize: 15.5,
                      fontWeight: 600,
                      color: 'var(--m-ink)',
                      letterSpacing: '-0.01em',
                      lineHeight: 1.35,
                    }}
                  >
                    {item.task.title}
                  </div>

                  {/* Question Preview (only when distinct from task title) */}
                  {item.questionPreview &&
                    item.questionPreview.trim() !== item.task.title.trim() && (
                      <div
                        style={{
                          fontSize: 13.5,
                          color: 'var(--m-ink-2)',
                          lineHeight: 1.45,
                          display: '-webkit-box',
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: 'vertical',
                          overflow: 'hidden',
                        }}
                      >
                        {item.questionPreview}
                      </div>
                    )}

                  {/* Inline 1-Tap Quick-Settle Options */}
                  {item.options.length > 0 && (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        borderTop: '1px solid var(--m-line)',
                        marginTop: 2,
                        paddingTop: 2,
                      }}
                    >
                      {item.options.slice(0, 3).map((opt, idx) => {
                        const isRec = item.recommended && item.recommendedIndex === idx;
                        return (
                          <button
                            key={`${item.task.id}-opt-${idx}`}
                            type="button"
                            data-testid={`inbox-quick-opt-${item.task.id}-${idx}`}
                            className="m-press-row"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleQuickSettle(item, opt);
                            }}
                            style={{
                              minHeight: 40,
                              padding: '7px 2px',
                              borderTop: idx > 0 ? '1px solid var(--m-line)' : 'none',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 10,
                              textAlign: 'left',
                              fontSize: 14,
                              color: isRec ? 'var(--m-ink)' : 'var(--m-ink-2)',
                            }}
                          >
                            <span style={{ fontWeight: isRec ? 500 : 400 }}>{opt}</span>
                            {isRec ? (
                              <span
                                style={{
                                  fontSize: 11.5,
                                  color: 'var(--m-ink-2)',
                                  backgroundColor: 'var(--m-surface-2)',
                                  padding: '2px 8px',
                                  borderRadius: 'var(--radius-pill)',
                                  fontWeight: 500,
                                  flexShrink: 0,
                                }}
                              >
                                {zh ? '推荐' : 'Recommended'}
                              </span>
                            ) : (
                              <ChevronRight
                                size={14}
                                style={{ color: 'var(--m-ink-3)', flexShrink: 0 }}
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </section>
        )}

        {/* Compact No Workspace Aggregate Entry Card (above Projects) */}
        {(filter === 'all' ||
          (filter === 'wait' && quickBlockedCount > 0) ||
          (filter === 'work' && quickWorkingCount > 0) ||
          (filter === 'ssh' && quickRemoteCount > 0)) && (() => {
          const latestQuickMs = visibleQuickRows.reduce(
            (mx, q) => Math.max(mx, Number(q.last_active_ms) || 0),
            0,
          );
          const hasLocal = visibleQuickRows.some((q) => !quickSessionMachine(q));
          const remoteNames = Array.from(
            new Set(visibleQuickRows.map((q) => quickSessionMachine(q)).filter(Boolean)),
          );
          const hostParts = [
            ...(hasLocal ? ['Local'] : []),
            ...remoteNames,
          ];
          const statusParts: string[] = [];
          if (quickBlockedCount > 0) {
            statusParts.push(zh ? `${quickBlockedCount} 待拍板` : `${quickBlockedCount} waiting`);
          }
          if (quickWorkingCount > 0) {
            statusParts.push(zh ? `${quickWorkingCount} 运行中` : `${quickWorkingCount} running`);
          }
          const subtext =
            statusParts.length > 0
              ? `${statusParts.join(' · ')}${hostParts.length > 0 ? ` (${hostParts.join(' + ')})` : ''}`
              : visibleQuickRows.length > 0
                ? `${visibleQuickRows.length} ${zh ? '条对话' : 'sessions'}${hostParts.length > 0 ? ` (${hostParts.join(' + ')})` : ''}`
                : t(lang, 'quickInboxSubtitle', 0);
          const rightAge = latestQuickMs > 0 ? ageFrom(latestQuickMs, nowMs, lang) : '';
          const statusDotColor =
            quickBlockedCount > 0
              ? 'var(--m-dot-wait)'
              : quickWorkingCount > 0
                ? 'var(--m-dot-work)'
                : '';

          return (
            <button
              type="button"
              data-testid="mobile-quick-entry-card"
              className="m-press-card"
              onClick={() => onOpenQuickList?.()}
              style={{
                width: '100%',
                minHeight: 54,
                padding: '10px 14px',
                borderRadius: 'var(--radius-2xl)',
                backgroundColor: 'var(--m-surface)',
                border: '1px solid var(--m-line)',
                display: 'flex',
                alignItems: 'center',
                gap: 11,
                textAlign: 'left',
              }}
            >
              <span
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  color: 'var(--m-ink)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <NoWorkspaceIcon size={15} />
              </span>

              <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--m-ink)' }}>
                    {t(lang, 'noWorkspace')}
                  </span>
                  {visibleQuickRows.length > 0 && (
                    <span
                      className="font-mono tabular-nums"
                      style={{
                        fontSize: 11.5,
                        fontWeight: 600,
                        padding: '1px 7px',
                        borderRadius: 'var(--radius-pill)',
                        backgroundColor: 'var(--m-surface-2)',
                        color: 'var(--m-ink-2)',
                      }}
                    >
                      {visibleQuickRows.length}
                    </span>
                  )}
                </div>
                <span
                  style={{
                    fontSize: 12.5,
                    color: 'var(--m-ink-2)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {subtext}
                </span>
              </div>

              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 12.5,
                  color: quickBlockedCount > 0 ? 'var(--m-dot-wait)' : 'var(--m-ink-3)',
                  flexShrink: 0,
                }}
              >
                {statusDotColor && (
                  <span
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor: statusDotColor,
                      flexShrink: 0,
                    }}
                  />
                )}
                {rightAge && <span className="font-mono tabular-nums">{rightAge}</span>}
                <ChevronRight size={14} style={{ color: 'var(--m-ink-3)', opacity: 0.6 }} />
              </span>
            </button>
          );
        })()}

        {/* Single-Line 52px Breathable Project List */}
        <section style={{ display: 'flex', flexDirection: 'column' }}>
          <div
            style={{
              fontSize: 12.5,
              fontWeight: 500,
              color: 'var(--m-ink-3)',
              paddingBottom: 6,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span>{zh ? '项目' : 'Projects'}</span>
              {!loadingProjects && (
                <span className="font-mono tabular-nums">{filteredActiveRows.length}</span>
              )}
            </span>
            {!loadingProjects && showGroupModeToggle && (
              <div
                role="radiogroup"
                aria-label={t(lang, 'projectGroupModeLabel')}
                data-testid="mobile-project-group-mode-toggle"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  padding: 2,
                  gap: 2,
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  border: '1px solid var(--m-line)',
                  flexShrink: 0,
                }}
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={effectiveProjectGroupMode === 'status'}
                  data-testid="mobile-group-mode-status"
                  title={t(lang, 'projectGroupByStatusTip')}
                  aria-label={t(lang, 'projectGroupByStatusTip')}
                  onClick={() => setProjectGroupMode('status')}
                  style={{
                    height: 22,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-pill)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    fontSize: 11.5,
                    fontWeight: effectiveProjectGroupMode === 'status' ? 600 : 500,
                    backgroundColor:
                      effectiveProjectGroupMode === 'status' ? 'var(--m-surface)' : 'transparent',
                    color:
                      effectiveProjectGroupMode === 'status' ? 'var(--m-ink)' : 'var(--m-ink-3)',
                  }}
                >
                  <CircleDot size={11} />
                  <span>{t(lang, 'projectGroupByStatus')}</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={effectiveProjectGroupMode === 'machine'}
                  data-testid="mobile-group-mode-machine"
                  title={t(lang, 'projectGroupByMachineTip')}
                  aria-label={t(lang, 'projectGroupByMachineTip')}
                  onClick={() => setProjectGroupMode('machine')}
                  style={{
                    height: 22,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-pill)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    fontSize: 11.5,
                    fontWeight: effectiveProjectGroupMode === 'machine' ? 600 : 500,
                    backgroundColor:
                      effectiveProjectGroupMode === 'machine' ? 'var(--m-surface)' : 'transparent',
                    color:
                      effectiveProjectGroupMode === 'machine' ? 'var(--m-ink)' : 'var(--m-ink-3)',
                  }}
                >
                  <Server size={11} />
                  <span>{t(lang, 'projectGroupByMachine')}</span>
                </button>
              </div>
            )}
          </div>

          {loadingProjects ? (
            <div
              role="status"
              data-testid="mobile-projects-loading"
              className="m-project-skeleton-list"
            >
              {[112, 148, 96].map((titleWidth, idx) => (
                <div key={idx} className="m-project-skeleton-row" aria-hidden="true">
                  <div className="m-project-skeleton-left">
                    <span className="m-skeleton-dot" />
                    <span className="m-skeleton-bar" style={{ width: titleWidth }} />
                  </div>
                  <span className="m-skeleton-bar" style={{ width: 42, height: 9 }} />
                </div>
              ))}
              <span className="sr-only">{zh ? '正在加载项目…' : 'Loading projects…'}</span>
            </div>
          ) : activeRows.length === 0 ? (
            <div
              style={{
                padding: '38px 20px',
                borderRadius: 'var(--radius-bubble)',
                backgroundColor: 'var(--m-surface)',
                border: '1px solid var(--m-line)',
                textAlign: 'center',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 10,
                color: 'var(--m-ink-2)',
              }}
            >
              <Server size={22} style={{ color: 'var(--m-ink-3)' }} />
              <div style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--m-ink)' }}>
                {zh ? '当前主机暂无活跃项目' : 'No active projects on this host'}
              </div>
              <div style={{ fontSize: 13, color: 'var(--m-ink-3)', maxWidth: 280 }}>
                {zh
                  ? '可直接新建项目（支持 0 个或多个工作区目录），或在主机启动 Agent 注册 PM。'
                  : 'Create a project right here with 0 or more folders, or start a PM session on your host.'}
              </div>
              {onOpenNewProject && (
                <button
                  type="button"
                  data-testid="mobile-empty-new-project-btn"
                  className="m-press-cta"
                  onClick={onOpenNewProject}
                  style={{
                    marginTop: 4,
                    height: 38,
                    padding: '0 16px',
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--m-cta-bg)',
                    color: 'var(--m-cta-ink)',
                    fontSize: 13.5,
                    fontWeight: 600,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <Plus size={15} />
                  <span>{t(lang, 'newProject')}</span>
                </button>
              )}
            </div>
          ) : filteredActiveRows.length === 0 ? (
            <div
              style={{
                padding: '24px 12px',
                textAlign: 'center',
                fontSize: 13,
                color: 'var(--m-ink-3)',
              }}
            >
              {zh ? '该筛选下暂无匹配项目' : 'No projects match this filter'}
            </div>
          ) : (
            (() => {
              const renderMobileRow = (
                row: SidebarPmRow,
                mutedRow = false,
                opts?: { hideMachineTag?: boolean },
              ) => {
                const settledCount = settledTaskCountsByPm.get(row.key) || 0;
                const effectiveAttention = rowAttentionTotal(row, settledCount);
                const attentionTip = formatAttentionTooltip(row.attention, lang);
                const hostTag = formatMachineTag(row.machine, machines, allRowMachines);
                const ctxStr = contextShort(row.contextTokens);
                const relAge =
                  row.lastEventAtMs > 0
                    ? ageFrom(row.lastEventAtMs, nowMs, lang)
                    : ageFrom(
                        row.pm?.updated,
                        nowMs,
                        lang,
                        machineClockOffsetMs(mergedState, row.machine),
                      );
                const displayName = row.pm
                  ? projectDisplayName(row.pm) || row.label
                  : row.label;

                const isWarnCtx =
                  row.contextLevel === 'over' || row.contextLevel === 'near';

                let rightText = '';
                let rightColor = 'var(--m-ink-3)';
                let rightWeight = 400;

                if (effectiveAttention === 0) {
                  if (row.status === 'offline') {
                    rightText = zh ? '离线' : 'Offline';
                  } else if (isWarnCtx && ctxStr) {
                    rightText = relAge ? `${ctxStr} · ${relAge}` : ctxStr;
                    rightColor =
                      row.contextLevel === 'over' ? 'var(--m-dot-warn)' : 'var(--m-dot-wait)';
                    rightWeight = 500;
                  } else {
                    rightText =
                      relAge || (row.status === 'working' ? (zh ? '刚刚' : 'now') : '');
                  }
                }

                const rowHasUnread = Boolean(unreadPmProjects[row.key]);
                const dotOpts = {
                  waitingOverride: effectiveAttention,
                  hasUnreadReply: rowHasUnread,
                };
                const dotState = getMobileProjectDotState(row, dotOpts);
                const unreadLabel = t(lang, 'pmUnreadReply');

                return (
                  <div
                    key={row.key}
                    role="button"
                    tabIndex={0}
                    data-testid={`mobile-project-card-${row.key}`}
                    data-unread={dotState === 'unread' ? 'true' : 'false'}
                    className="m-press-row"
                    onClick={() => {
                      markProjectRead(row.key);
                      onSelectProject(row.key);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        markProjectRead(row.key);
                        onSelectProject(row.key);
                      }
                    }}
                    style={{
                      height: 52,
                      width: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 11,
                      textAlign: 'left',
                      borderBottom: '1px solid var(--m-line)',
                      cursor: 'pointer',
                      ...(mutedRow ? { opacity: 0.74 } : {}),
                    }}
                  >
                    <span
                      data-testid={`mobile-project-dot-${row.key}`}
                      data-status={dotState}
                      data-pulse={dotState === 'working' ? 'true' : 'false'}
                      role={dotState === 'unread' ? 'img' : undefined}
                      title={dotState === 'unread' ? unreadLabel : undefined}
                      aria-label={dotState === 'unread' ? unreadLabel : undefined}
                      className={getMobileProjectDotClassName(dotState) || undefined}
                      style={getMobileProjectDotStyle(row, dotOpts)}
                    />

                    <span
                      style={{
                        fontSize: 15.5,
                        fontWeight: effectiveAttention > 0 ? 550 : 500,
                        color: mutedRow ? 'var(--m-ink-2)' : 'var(--m-ink)',
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 7,
                      }}
                    >
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {displayName}
                      </span>

                      {!opts?.hideMachineTag && hostTag.label ? (
                        <span
                          className="font-mono"
                          data-testid={`mobile-machine-badge-${row.key}`}
                          title={hostTag.full}
                          style={{
                            fontSize: 11,
                            lineHeight: 1.35,
                            color: 'var(--m-ink-2)',
                            backgroundColor: 'var(--m-surface-2)',
                            border: '1px solid var(--m-line)',
                            padding: '1px 6px',
                            borderRadius: 'var(--radius-sm)',
                            maxWidth: 84,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            flexShrink: 0,
                          }}
                        >
                          {hostTag.label}
                        </span>
                      ) : null}
                    </span>

                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 7,
                        fontSize: 13,
                        color: rightColor,
                        fontWeight: rightWeight,
                        flexShrink: 0,
                      }}
                    >
                      {effectiveAttention > 0 ? (
                        <button
                          type="button"
                          className="tabular-nums m-press-pill"
                          data-testid={`mobile-project-attention-${row.key}`}
                          title={attentionTip || t(lang, 'projectAttentionPill', effectiveAttention)}
                          aria-label={
                            attentionTip || t(lang, 'projectAttentionPill', effectiveAttention)
                          }
                          onClick={(e) => {
                            e.stopPropagation();
                            handleMobileAttentionTap(row);
                          }}
                          style={{
                            height: 22,
                            padding: '0 8px',
                            borderRadius: 'var(--radius-pill)',
                            backgroundColor: 'color-mix(in srgb, var(--m-dot-wait) 15%, transparent)',
                            color: 'var(--m-dot-wait)',
                            fontSize: 12,
                            fontWeight: 600,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {t(lang, 'projectAttentionPill', effectiveAttention)}
                        </button>
                      ) : rightText ? (
                        <span className="font-mono tabular-nums">{rightText}</span>
                      ) : null}
                      <ChevronRight
                        size={14}
                        style={{ color: 'var(--m-ink-3)', opacity: 0.55, flexShrink: 0 }}
                      />
                    </span>
                  </div>
                );
              };

              if (effectiveProjectGroupMode === 'machine') {
                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    {filteredProjectMachineGroups.map((group) => {
                      const groupSlug = group.isLocal ? 'local' : group.key;
                      const isCollapsed = collapsedMachineSet.has(group.key);
                      return (
                        <div
                          key={group.key}
                          data-testid={`mobile-project-machine-group-${groupSlug}`}
                          data-machine-group={group.key}
                          style={{ display: 'flex', flexDirection: 'column' }}
                        >
                          <button
                            type="button"
                            data-testid={`mobile-machine-group-toggle-${groupSlug}`}
                            aria-expanded={!isCollapsed}
                            title={group.fullLabel}
                            onClick={() => toggleMachineGroupCollapsed(group.key)}
                            style={{
                              width: '100%',
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              padding: '3px 0 5px',
                              fontSize: 12,
                              fontWeight: 600,
                              color: 'var(--m-ink-3)',
                              textAlign: 'left',
                            }}
                          >
                            {isCollapsed ? (
                              <ChevronRight size={13} style={{ flexShrink: 0 }} />
                            ) : (
                              <ChevronDown size={13} style={{ flexShrink: 0 }} />
                            )}
                            {group.isLocal ? (
                              <Laptop size={12} style={{ flexShrink: 0, opacity: 0.85 }} />
                            ) : (
                              <Server size={12} style={{ flexShrink: 0, opacity: 0.85 }} />
                            )}
                            <span
                              className={group.isLocal ? undefined : 'font-mono'}
                              style={{
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                minWidth: 0,
                              }}
                            >
                              {group.label}
                            </span>
                            <span className="font-mono tabular-nums" style={{ opacity: 0.78, flexShrink: 0 }}>
                              {group.rows.length}
                            </span>
                            {isCollapsed && group.attentionCount > 0 && (
                              <span
                                className="font-mono tabular-nums"
                                data-testid={`mobile-machine-group-attention-${groupSlug}`}
                                style={{
                                  marginLeft: 'auto',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 4,
                                  color: 'var(--m-dot-wait)',
                                  fontSize: 11.5,
                                  fontWeight: 600,
                                  flexShrink: 0,
                                }}
                              >
                                <span
                                  style={{
                                    width: 6,
                                    height: 6,
                                    borderRadius: 'var(--radius-pill)',
                                    backgroundColor: 'var(--m-dot-wait)',
                                    flexShrink: 0,
                                  }}
                                />
                                {group.attentionCount}
                              </span>
                            )}
                          </button>
                          {!isCollapsed &&
                            group.rows.map((row) =>
                              renderMobileRow(
                                row,
                                projectRowGroup(row, settledTaskCountsByPm.get(row.key) || 0) ===
                                  'inactive',
                                { hideMachineTag: true },
                              ),
                            )}
                        </div>
                      );
                    })}
                  </div>
                );
              }

              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {filteredProjectGroups.attention.length > 0 && (
                    <div
                      data-testid="mobile-project-group-attention"
                      style={{ display: 'flex', flexDirection: 'column' }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          padding: '2px 0 4px',
                          fontSize: 11.5,
                          fontWeight: 600,
                          color: 'var(--m-dot-wait)',
                        }}
                      >
                        <span
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: 'var(--radius-pill)',
                            backgroundColor: 'var(--m-dot-wait)',
                            flexShrink: 0,
                          }}
                        />
                        <span>{t(lang, 'projectGroupAttention')}</span>
                        <span className="font-mono tabular-nums" style={{ opacity: 0.78 }}>
                          {filteredProjectGroups.attention.length}
                        </span>
                      </div>
                      {filteredProjectGroups.attention.map((row) => renderMobileRow(row, false))}
                    </div>
                  )}

                  {filteredProjectGroups.online.length > 0 && (
                    <div
                      data-testid="mobile-project-group-online"
                      style={{ display: 'flex', flexDirection: 'column' }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          padding: '2px 0 4px',
                          fontSize: 11.5,
                          fontWeight: 600,
                          color: 'var(--m-ink-3)',
                        }}
                      >
                        <span
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: 'var(--radius-pill)',
                            backgroundColor: 'var(--m-dot-work)',
                            flexShrink: 0,
                          }}
                        />
                        <span>{t(lang, 'projectGroupOnline')}</span>
                        <span className="font-mono tabular-nums" style={{ opacity: 0.78 }}>
                          {filteredProjectGroups.online.length}
                        </span>
                      </div>
                      {filteredProjectGroups.online.map((row) => renderMobileRow(row, false))}
                    </div>
                  )}

                  {filteredProjectGroups.inactive.length > 0 && (
                    <div
                      data-testid="mobile-project-group-inactive"
                      style={{ display: 'flex', flexDirection: 'column', gap: 2 }}
                    >
                      <button
                        type="button"
                        data-testid="mobile-inactive-toggle"
                        aria-expanded={inactiveExpanded}
                        onClick={handleToggleInactive}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                          fontSize: 12,
                          fontWeight: 500,
                          color: 'var(--m-ink-3)',
                          padding: '4px 0',
                          width: 'fit-content',
                        }}
                      >
                        {inactiveExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        <span>
                          {t(lang, 'projectGroupInactiveN', filteredProjectGroups.inactive.length)}
                        </span>
                      </button>
                      {inactiveExpanded &&
                        filteredProjectGroups.inactive.map((row) => renderMobileRow(row, true))}
                    </div>
                  )}
                </div>
              );
            })()
          )}
        </section>

        {/* Optional Archived Projects Fold */}
        {archivedRows.length > 0 && (
          <section style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <button
              type="button"
              onClick={() => setShowArchived((prev) => !prev)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 12,
                fontWeight: 500,
                color: 'var(--m-ink-3)',
                padding: '4px 0',
                width: 'fit-content',
              }}
            >
              {showArchived ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>{t(lang, 'archivedN', archivedRows.length)}</span>
            </button>

            {showArchived &&
              archivedRows.map((row) => (
                <button
                  key={row.key}
                  type="button"
                  className="m-press-row"
                  onClick={() => onSelectProject(row.key)}
                  style={{
                    height: 46,
                    width: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    borderBottom: '1px solid var(--m-line)',
                    opacity: 0.65,
                    textAlign: 'left',
                  }}
                >
                  <span style={{ fontSize: 14.5, color: 'var(--m-ink-2)' }}>
                    {row.pm ? projectDisplayName(row.pm) || row.label : row.label}
                  </span>
                  <ChevronRight size={14} style={{ color: 'var(--m-ink-3)' }} />
                </button>
              ))}
          </section>
        )}
          </>
        )}
      </div>

      {/* Bottom Floating Quick-Dispatch Capsule (tucked away during active home search) */}
      {!homeSearchActive && (
      <div
        style={{
          position: 'absolute',
          left: 14,
          right: 14,
          bottom: 'calc(14px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))',
          zIndex: 25,
          pointerEvents: 'none',
        }}
      >
        <button
          type="button"
          data-testid="inbox-quick-composer-pill"
          className="m-press-cta"
          onClick={() => setQuickDispatchOpen(true)}
          style={{
            pointerEvents: 'auto',
            width: '100%',
            height: 48,
            padding: '0 7px',
            borderRadius: 'var(--radius-pill)',
            backgroundColor: 'var(--m-glass)',
            backdropFilter: 'blur(24px) saturate(160%)',
            WebkitBackdropFilter: 'blur(24px) saturate(160%)',
            border: '1px solid var(--m-glass-border)',
            boxShadow: 'var(--shadow-float)',
            display: 'flex',
            alignItems: 'center',
            gap: 9,
          }}
        >
          <span
            style={{
              width: 34,
              height: 34,
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-surface-2)',
              color: 'var(--m-ink-2)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <Plus size={17} />
          </span>

          <span
            style={{
              flex: 1,
              textAlign: 'left',
              fontSize: 14.5,
              color: 'var(--m-ink-3)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {isQuickTargetSelected
              ? t(lang, 'quickComposerPlaceholder')
              : zh
                ? `交代任务、追问或派发给 ${quickTargetLabel}…`
                : `Dispatch or follow up with ${quickTargetLabel}…`}
          </span>

          <span
            style={{
              width: 34,
              height: 34,
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-cta-bg)',
              color: 'var(--m-cta-ink)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <ArrowUp size={15} strokeWidth={2.4} />
          </span>
        </button>
      </div>
      )}

      {quickDispatchModal
        ? portalContainer
          ? createPortal(quickDispatchModal, portalContainer)
          : quickDispatchModal
        : null}
    </div>
  );
};

export default MobileHomeView;
