import { useConversationScroll } from '../shared/useConversationScroll';
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  AlertCircle,
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  File as FileIcon,
  Loader2,
  Quote,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { PmRecord, QuestionAnswerItem, TaskRecord } from '../../bridge/types';
import {
  age,
  answerText,
  buildOutgoingMessage,
  type ChangeViewState,
  clearDraft,
  clock,
  contextLabel,
  createChangeState,
  disconnected,
  draftKey,
  engineChip,
  eventTimeUtcMs,
  fileName,
  foldReviews,
  type FoldedTaskRecord,
  formatAgentModelEffort,
  formatHcErrorMessage,
  formatQuoteScopeLabel,
  formatTaskLogEntry,
  formatTaskNumber,
  isClosedTask,
  isImagePath,
  type LibraryFileEntry,
  isApiErrorMessageText,
  machineClockOffsetMs,
  makeClientMsgId,
  type MemoryFileEntry,
  normalizeQuote,
  openChangeView,
  parentThread,
  parseTaskDeps,
  parseTaskSteps,
  pmContextTip,
  type QuestionCardPart,
  type QuestionSubmissionItem,
  resolveQuestionStepIndex,
  type QuoteItem,
  type SideTab,
  splitMessageAttachments,
  splitQuotedMessage,
  threadAgentStateLabel,
  threadDetailBadge,
  t,
  terminalFor,
  terminalLiveStatus,
  todayDateString,
  updateSideTab,
} from '../../domain';
import { copyTextToClipboard } from '../../domain/clipboard';
import { useMessageContextMenu } from '../conversation/useMessageContextMenu';
import { useApp } from '../../state/AppContext';
import {
  Composer,
  type ComposerSubmitPayload,
  type ComposerSubmitResult,
} from '../conversation/Composer';
import { FloatingQuoteToolbar } from '../conversation/FloatingQuoteToolbar';
import {
  InlineQuoteRemarkPopover,
  type InlineRemarkAnchorRect,
  inlineRemarkAnchorKey,
  type InlineRemarkRequest,
  shouldCloseInlineRemarkOnScroll,
} from '../conversation/InlineQuoteRemarkPopover';
import { useLocalImageSrc } from '../conversation/localImageCache';
import {
  buildMultiQuoteOutgoingMessage,
  clearQuoteReplies,
  type IncomingQuotePush,
  parseAnnotatedQuoteMessage,
  type PendingQuoteEntry,
} from '../conversation/quoteStack';
import { DepsCard, QuestionCard, StepsCard, ThreadMetaRow } from '../shared';
import { ApiErrorMessageCard } from '../conversation/ApiErrorMessageCard';
import { ChatMarkdown as SharedMarkdownContent } from '../conversation/ChatMarkdown';
import { ThinkingCard } from '../conversation/ThinkingCard';
import { ToolCallsCard } from '../conversation/ToolCallsCard';
import { ChangeDiffView } from './ChangeDiffView';
import { MarkdownContent as DocMarkdownContent } from './MarkdownContent';
import { resolvePmSlug, resolveSourceTaskId, supportsThreadConversation } from './splitUtils';
import {
  buildHelperFallbackItems,
  buildLedgerQuestionCard,
  buildWorkerQuestionCard,
  captureSessionCursor,
  formatQuestionAnswersSummary,
  hasActivePendingForPolling,
  isTerminalSessionSource,
  loadThreadAgentSession,
  mergeEarlierAndTailSessionItems,
  proposedSessionEmptyText,
  reconcileThreadSessionTurns,
  resolveThreadAgentSelection,
  type SelectedThreadAgentMemory,
  type ThreadDisplayTurn,
  type ThreadPendingMessage,
  type ThreadSessionEmptyReason,
  type ThreadSessionSource,
} from './threadSessionUtils';

export interface ThreadDetailTabProps {
  diffBackRef?: React.RefObject<(() => boolean) | null>;
  tab: SideTab;
  panelWidth?: number;
}

type SubView = 'log' | 'session' | 'changes';

interface ThreadLogEntryItem {
  n: number;
  at?: string;
  by?: string;
  text?: string;
  note?: string;
  [key: string]: unknown;
}

interface ThreadSessionWindow {
  threadKey: string;
  rawItems: unknown[];
  from: number;
  earlier: boolean;
  earlierLoadedCount: number;
  source: ThreadSessionSource;
  error: string;
  emptyReason?: ThreadSessionEmptyReason;
  loaded: boolean;
}

function emptySessionWindow(
  threadKey: string,
  source: ThreadSessionSource = 'transcript',
): ThreadSessionWindow {
  return {
    threadKey,
    rawItems: [],
    from: 0,
    earlier: false,
    earlierLoadedCount: 0,
    source,
    error: '',
    loaded: false,
  };
}

const MAX_CACHED_THREAD_SESSIONS = 32;
const LIVE_SESSION_POLL_MS = 3000;

function qualifyTerminalAddress(machine: string | null | undefined, rawAddr: string | undefined): string {
  const clean = String(rawAddr ?? '').trim().replace(/^hc:/, '').trim();
  if (!clean) return '';
  const m = String(machine ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (m) {
    let bare = clean;
    const prefix = `${m}/`;
    while (bare.startsWith(prefix) && bare.length > prefix.length) {
      bare = bare.slice(prefix.length);
    }
    return bare.includes('/') ? bare : `${m}/${bare}`;
  }
  return clean;
}

function ThreadAttachmentChip({
  filePath,
  pm,
  machine,
}: {
  filePath: string;
  pm: PmRecord | null;
  machine: string | null;
}) {
  const { setLightboxImage, mergedState, bootstrap } = useApp();
  const isImg = isImagePath(filePath);
  const ledgerHome = mergedState.home || bootstrap?.ledgerHome || '~/.dudu';
  const { src } = useLocalImageSrc(isImg ? filePath : null, {
    repo: pm?.repo,
    ledgerHome,
    slug: pm?.slug,
    machine: machine ?? pm?.machine ?? null,
  });

  if (isImg && src) {
    return (
      <button
        type="button"
        onClick={() =>
          setLightboxImage({
            src,
            path: filePath,
            machine: machine ?? pm?.machine ?? null,
            alt: fileName(filePath),
          })
        }
        title={fileName(filePath)}
        style={{
          padding: 0,
          borderRadius: 'var(--radius-lg)',
          overflow: 'hidden',
          border: '1px solid var(--border)',
          backgroundColor: 'var(--surface)',
          cursor: 'zoom-in',
          display: 'block',
        }}
      >
        <img
          src={src}
          alt={fileName(filePath)}
          style={{
            maxWidth: 200,
            maxHeight: 132,
            display: 'block',
            objectFit: 'cover',
          }}
        />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => void tauriBridge.revealInFinder(filePath)}
      title={filePath}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '4px 9px',
        borderRadius: 'var(--radius-lg)',
        backgroundColor: 'var(--surface)',
        border: '1px solid var(--border)',
        fontSize: 12,
        color: 'var(--foreground)',
      }}
    >
      <FileIcon size={12.5} style={{ color: 'var(--muted)' }} />
      <span
        className="font-mono"
        style={{
          maxWidth: 180,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {fileName(filePath)}
      </span>
    </button>
  );
}

export function ThreadDetailTab({ tab, diffBackRef }: ThreadDetailTabProps) {
  const {
    activePm,
    mergedState,
    remoteStates,
    projectChats,
    terminals,
    lang,
    loading: appLoading,
    ledgerTick,
    remoteTick,
    dispatchSidePanel,
    openThreadInPanel,
    refreshAll,
    refreshRemote,
    refreshTerminals,
  } = useApp();

  const targetId = String(tab.payload?.taskId || tab.id || '');

  const [fetchedTaskState, setFetchedTaskState] = useState<{
    threadKey: string;
    task: FoldedTaskRecord | null;
  }>({ threadKey: '', task: null });

  const liveTask = useMemo(
    () =>
      mergedState.tasks.find(tk => tk.pm === activePm?.name && (tk.id === targetId || tk.sourceId === targetId)) ?? null,
    [mergedState.tasks, activePm?.name, targetId],
  );

  const slug = useMemo(() => resolvePmSlug(activePm), [activePm]);
  const preliminaryMachine = liveTask?.machine || activePm?.machine || null;
  const preliminarySourceTaskId = useMemo(
    () => resolveSourceTaskId(liveTask ?? { id: targetId, machine: activePm?.machine }, targetId),
    [liveTask, targetId, activePm?.machine],
  );

  // Strict thread isolation key (`machine::pm::sourceTaskId`)
  const activeThreadKey = useMemo(
    () =>
      `${preliminaryMachine || 'local'}::${activePm?.name || ''}::${preliminarySourceTaskId || targetId}`,
    [preliminaryMachine, activePm?.name, preliminarySourceTaskId, targetId],
  );
  const activeThreadKeyRef = useRef<string>(activeThreadKey);
  activeThreadKeyRef.current = activeThreadKey;

  const task: FoldedTaskRecord | null =
    liveTask ?? (fetchedTaskState.threadKey === activeThreadKey ? fetchedTaskState.task : null);

  const machine = task?.machine || activePm?.machine || null;
  const sourceTaskId = useMemo(
    () => resolveSourceTaskId(task ?? { id: targetId, machine: activePm?.machine }, targetId),
    [task, targetId, activePm?.machine],
  );

  const projectTasks = useMemo(() => {
    if (!activePm) return mergedState.tasks;
    return mergedState.tasks.filter((tk) => tk.pm === activePm.name);
  }, [mergedState.tasks, activePm]);

  // Sequence guards for race isolation across thread / project switches
  const taskLookupSeqRef = useRef<number>(0);
  const logRequestSeqRef = useRef<number>(0);
  const sessionRequestSeqRef = useRef<number>(0);
  const loadEarlierSeqRef = useRef<number>(0);
  const msgSeqRef = useRef<number>(1);
  const remoteUploadCacheRef = useRef<Map<string, string>>(new Map());
  const sessionCacheRef = useRef<Map<string, ThreadSessionWindow>>(new Map());

  const cacheSessionWindow = useCallback((next: ThreadSessionWindow) => {
    if (!next.threadKey) return;
    const cache = sessionCacheRef.current;
    if (cache.has(next.threadKey)) {
      cache.delete(next.threadKey);
    } else if (cache.size >= MAX_CACHED_THREAD_SESSIONS) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(next.threadKey, next);
  }, []);

  const workerTerm = useMemo(
    () =>
      terminalFor(
        { ...(task ?? { id: targetId, sourceId: sourceTaskId }), type: 'task' },
        terminals,
        machine ?? undefined,
      ),
    [task, targetId, sourceTaskId, terminals, machine],
  );

  const isWorkerWorking = useMemo(
    () => Boolean(workerTerm && terminalLiveStatus(workerTerm) === 'working'),
    [workerTerm],
  );

  const defaultPrimarySubView: 'session' | 'log' = useMemo(() => {
    if (!task && !workerTerm) return 'session';
    return supportsThreadConversation(task, workerTerm, {
      pmPane: activePm?.terminal || activePm?.pane,
      terminals,
      machine,
    })
      ? 'session'
      : 'log';
  }, [task, workerTerm, activePm?.terminal, activePm?.pane, terminals, machine]);

  const explicitPayloadSubView = tab.payload?.subView as SubView | undefined;
  const initialSubView: SubView =
    tab.kind === 'diff' ||
    Boolean(tab.payload?.openDiff) ||
    Boolean((tab.payload?.changeState as ChangeViewState | undefined)?.open)
      ? 'changes'
      : explicitPayloadSubView || defaultPrimarySubView;

  const [subView, setSubViewState] = useState<SubView>(initialSubView);
  const userPickedSubViewRef = useRef<boolean>(Boolean(explicitPayloadSubView));

  useEffect(() => {
    if (userPickedSubViewRef.current || subView === 'changes' || !task) return;
    if (subView !== defaultPrimarySubView) {
      setSubViewState(defaultPrimarySubView);
    }
  }, [task, defaultPrimarySubView, subView]);

  const payloadChangeState = tab.payload?.changeState as ChangeViewState | undefined;
  useEffect(() => {
    if (payloadChangeState && !payloadChangeState.open && subView === 'changes') {
      setSubViewState(defaultPrimarySubView);
    }
  }, [payloadChangeState, subView, defaultPrimarySubView]);

  const setSubView = useCallback(
    (next: SubView) => {
      userPickedSubViewRef.current = true;
      setSubViewState(next);
      dispatchSidePanel((prev) => {
        const prevChange = tab.payload?.changeState as ChangeViewState | undefined;
        const nextChange =
          next === 'changes'
            ? openChangeView(prevChange, sourceTaskId)
            : prevChange
              ? { ...prevChange, open: false }
              : createChangeState(sourceTaskId);
        return updateSideTab(prev, tab.key, {
          payload: {
            ...(tab.payload || {}),
            subView: next,
            openDiff: next === 'changes',
            changeState: nextChange,
          },
        });
      });
    },
    [dispatchSidePanel, sourceTaskId, tab.key, tab.payload],
  );

  const handleChangeStateUpdate = useCallback(
    (nextChangeState: ChangeViewState) => {
      dispatchSidePanel((prev) =>
        updateSideTab(prev, tab.key, {
          payload: {
            ...(tab.payload || {}),
            changeState: nextChangeState,
          },
        }),
      );
      if (!nextChangeState.open && subView === 'changes') {
        setSubViewState(defaultPrimarySubView);
      }
    },
    [dispatchSidePanel, subView, defaultPrimarySubView, tab.key, tab.payload],
  );

  // ---- Project Library & Memory Index (for `@` autocomplete parity in Composer) ----
  const [libraryDocs, setLibraryDocs] = useState<LibraryFileEntry[]>([]);
  const [memories, setMemories] = useState<MemoryFileEntry[]>([]);

  useEffect(() => {
    if (!activePm || !slug) {
      setLibraryDocs([]);
      setMemories([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const [libRes, memRes] = await Promise.all([
          tauriBridge.pmProjectQuery<{ files?: LibraryFileEntry[] } | LibraryFileEntry[]>(
            'library',
            [slug],
            activePm.machine ?? null,
          ),
          tauriBridge.pmProjectQuery<{ files?: MemoryFileEntry[] } | MemoryFileEntry[]>(
            'memory',
            [slug],
            activePm.machine ?? null,
          ),
        ]);
        if (cancelled) return;
        const libList = Array.isArray(libRes)
          ? libRes
          : Array.isArray(libRes?.files)
            ? libRes.files
            : [];
        const memList = Array.isArray(memRes)
          ? memRes
          : Array.isArray(memRes?.files)
            ? memRes.files
            : [];
        setLibraryDocs(libList);
        setMemories(memList);
      } catch {
        /* optional index */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activePm, slug]);

  // ---- Log Sub-View Data (strictly isolated by activeThreadKey) ----
  const [logState, setLogState] = useState<{
    threadKey: string;
    entries: ThreadLogEntryItem[];
    earlier: number;
  }>({ threadKey: activeThreadKey, entries: [], earlier: 0 });
  const [logLoading, setLogLoading] = useState(false);

  const logEntries = logState.threadKey === activeThreadKey ? logState.entries : [];
  const logEarlier = logState.threadKey === activeThreadKey ? logState.earlier : 0;

  const fetchLogPage = useCallback(
    async (beforeN?: number) => {
      if (!sourceTaskId) return;
      const expectedKey = activeThreadKey;
      const reqSeq = ++logRequestSeqRef.current;
      setLogLoading(true);
      try {
        const args = [sourceTaskId];
        if (beforeN !== undefined && beforeN > 0) {
          args.push('--before', String(beforeN));
        }
        args.push('--limit', '50');
        const res = await tauriBridge.pmProjectQuery<{
          entries?: ThreadLogEntryItem[];
          earlier?: number;
          total?: number;
        }>('log', args, machine);

        if (reqSeq !== logRequestSeqRef.current || activeThreadKeyRef.current !== expectedKey) {
          return;
        }

        if (res && Array.isArray(res.entries)) {
          setLogState((prev) => {
            if (activeThreadKeyRef.current !== expectedKey) return prev;
            const prevEntries = prev.threadKey === expectedKey ? prev.entries : [];
            const byN = new Map<number, ThreadLogEntryItem>();
            for (const item of prevEntries) {
              if (typeof item.n === 'number') byN.set(item.n, item);
            }
            res.entries!.forEach((item, idx) => {
              const n = typeof item.n === 'number' ? item.n : idx;
              byN.set(n, { ...item, n });
            });
            const merged = [...byN.values()].sort((a, b) => a.n - b.n);
            const nextEarlier =
              beforeN !== undefined || prevEntries.length === 0
                ? Math.max(0, Number(res.earlier) || 0)
                : prev.earlier;
            return { threadKey: expectedKey, entries: merged, earlier: nextEarlier };
          });
        }
      } catch {
        /* fallback to task.log */
      } finally {
        if (reqSeq === logRequestSeqRef.current && activeThreadKeyRef.current === expectedKey) {
          setLogLoading(false);
        }
      }
    },
    [sourceTaskId, machine, activeThreadKey],
  );

  const activeRemoteTick = machine ? remoteTick : 0;

  // ---- Selected Agent (Worker / Reviewer / Helper) ----
  const payloadAgentKey = String(tab.payload?.agentKey ?? '');
  const [selectedAgentKey, setSelectedAgentKey] = useState<string>(payloadAgentKey);
  const [selectedAgentMemory, setSelectedAgentMemory] =
    useState<SelectedThreadAgentMemory | null>(null);

  const foldedTask = useMemo(
    () =>
      task
        ? foldReviews(mergedState.tasks).find((tk) => tk.id === task.id) ?? task
        : null,
    [mergedState.tasks, task],
  );

  const agentSelection = useMemo(
    () =>
      resolveThreadAgentSelection({
        task: foldedTask,
        sourceTaskId,
        workerTerm,
        terminals,
        pmPane: activePm?.terminal || activePm?.pane,
        pmHelpers: activePm?.helpers,
        lang,
        machine,
        selectedAgentKey,
        selectedAgentMemory,
      }),
    [
      foldedTask,
      sourceTaskId,
      workerTerm,
      terminals,
      activePm?.terminal,
      activePm?.pane,
      activePm?.helpers,
      lang,
      machine,
      selectedAgentKey,
      selectedAgentMemory,
    ],
  );
  const selectedAgent = agentSelection.selectedAgent;
  const activeSessionKey = `${activeThreadKey}::${agentSelection.cacheKey}`;
  const activeSessionKeyRef = useRef<string>(activeSessionKey);
  activeSessionKeyRef.current = activeSessionKey;

  const activeTargetTerminalAddress = useMemo(() => {
    if (agentSelection.mode === 'worker') {
      return workerTerm?.address ? qualifyTerminalAddress(machine, workerTerm.address) : '';
    }
    return agentSelection.isLive ? agentSelection.terminalAddress : '';
  }, [agentSelection.mode, agentSelection.isLive, agentSelection.terminalAddress, workerTerm?.address, machine]);

  const activeAgentTerm = useMemo(() => {
    if (agentSelection.mode === 'worker') return workerTerm ?? null;
    if (!agentSelection.isLive || !agentSelection.terminalAddress) return null;
    const rawAddr = agentSelection.terminalAddress.trim();
    const colonIdx = rawAddr.lastIndexOf(':');
    const bareAddr = colonIdx >= 0 ? rawAddr.slice(colonIdx + 1) : rawAddr;
    return (
      terminals.find(
        (tm) =>
          tm.address === rawAddr ||
          tm.address === bareAddr ||
          qualifyTerminalAddress(machine, tm.address) === rawAddr,
      ) ?? null
    );
  }, [agentSelection.mode, agentSelection.isLive, agentSelection.terminalAddress, workerTerm, terminals, machine]);

  const isActiveAgentWorking = useMemo(
    () => Boolean(activeAgentTerm && terminalLiveStatus(activeAgentTerm) === 'working'),
    [activeAgentTerm],
  );

  // Sync agentKey when user clicks a specific helper/reviewer chip from ThreadsIndexView
  const prevPayloadAgentKeyRef = useRef<string>(payloadAgentKey);
  useEffect(() => {
    if (payloadAgentKey !== prevPayloadAgentKeyRef.current) {
      prevPayloadAgentKeyRef.current = payloadAgentKey;
      setSelectedAgentKey(payloadAgentKey);
      setSelectedAgentMemory(null);
      if (payloadAgentKey) {
        userPickedSubViewRef.current = true;
        setSubViewState('session');
      }
    }
  }, [payloadAgentKey]);

  // ---- Session Sub-View Data (strictly isolated by activeSessionKey) ----
  const [sessionWindowState, setSessionWindowState] = useState<ThreadSessionWindow>(() =>
    emptySessionWindow(activeSessionKey),
  );
  const [sessionLoading, setSessionLoading] = useState(false);
  const [loadingEarlierSession, setLoadingEarlierSession] = useState(false);
  const [expandedToolGroups, setExpandedToolGroups] = useState<Record<string, boolean>>({});
  const [expandedUserBriefs, setExpandedUserBriefs] = useState<Record<string, boolean>>({});
  const [pendingByThread, setPendingByThread] = useState<Record<string, ThreadPendingMessage[]>>({});

  // Quote, Copy, Question & Highlight UI state
  const [composerQuotesPush, setComposerQuotesPush] = useState<IncomingQuotePush | null>(null);
  const [inlineRemark, setInlineRemark] = useState<InlineRemarkRequest | null>(null);
  const inlineRemarkScrollAccumRef = useRef<number>(0);
  const [answeringQuestion, setAnsweringQuestion] = useState<
    (QuestionCardPart & { __source?: 'ledger' | 'worker' }) | null
  >(null);
  const [answeredLedgerChoice, setAnsweredLedgerChoice] = useState<{
    threadKey: string;
    chosen: number;
  } | null>(null);
  const [answeredWorkerChoices, setAnsweredWorkerChoices] = useState<
    Record<string, { chosen: number; text: string }>
  >({});
  const [submittingWorkerQuestionKey, setSubmittingWorkerQuestionKey] = useState<string | null>(
    null,
  );
  const [workerQuestionErrors, setWorkerQuestionErrors] = useState<Record<string, string>>({});
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  // Immediately isolate session window on thread / agent switch (zero cross-thread flash)
  const activeSessionWindow: ThreadSessionWindow =
    sessionWindowState.threadKey === activeSessionKey
      ? sessionWindowState
      : sessionCacheRef.current.get(activeSessionKey) ??
        emptySessionWindow(
          activeSessionKey,
          agentSelection.mode === 'helper' ? 'terminal' : 'transcript',
        );

  // Reset per-thread transient state & invalidate in-flight sequence counters BEFORE fetch effects run
  const prevThreadResetKeyRef = useRef<string>(activeThreadKey);
  useEffect(() => {
    taskLookupSeqRef.current += 1;
    logRequestSeqRef.current += 1;
    sessionRequestSeqRef.current += 1;
    loadEarlierSeqRef.current += 1;

    if (prevThreadResetKeyRef.current !== activeThreadKey) {
      prevThreadResetKeyRef.current = activeThreadKey;
      prevPayloadAgentKeyRef.current = payloadAgentKey;
      setSelectedAgentKey(payloadAgentKey);
      setSelectedAgentMemory(null);
      userPickedSubViewRef.current = Boolean(explicitPayloadSubView || payloadAgentKey);
      setSubViewState(payloadAgentKey ? 'session' : initialSubView);
    }

    const cached = sessionCacheRef.current.get(activeSessionKeyRef.current);
    setSessionWindowState(cached ?? emptySessionWindow(activeSessionKeyRef.current));
    setSessionLoading(false);
    setLoadingEarlierSession(false);
    setLogState({ threadKey: activeThreadKey, entries: [], earlier: 0 });
    setExpandedToolGroups({});
    setExpandedUserBriefs({});
    setInlineRemark(null);
    inlineRemarkScrollAccumRef.current = 0;
    setComposerQuotesPush(null);
    setAnsweringQuestion(null);
    setAnsweredWorkerChoices({});
    setSubmittingWorkerQuestionKey(null);
    setWorkerQuestionErrors({});
    setHighlightedKey(null);
    setCopiedKey(null);

    return () => {
      taskLookupSeqRef.current += 1;
      logRequestSeqRef.current += 1;
      sessionRequestSeqRef.current += 1;
      loadEarlierSeqRef.current += 1;
    };
  }, [activeThreadKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Invalidate in-flight session fetches when switching between Worker / Reviewer / Helper
  useEffect(() => {
    sessionRequestSeqRef.current += 1;
    loadEarlierSeqRef.current += 1;
    const cached = sessionCacheRef.current.get(activeSessionKey);
    setSessionWindowState(
      cached ??
        emptySessionWindow(
          activeSessionKey,
          agentSelection.mode === 'helper' ? 'terminal' : 'transcript',
        ),
    );
    setSessionLoading(false);
    setLoadingEarlierSession(false);
  }, [activeSessionKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fallback lookup if task is an archived/older finished task not in live `pmState`
  useEffect(() => {
    if (liveTask || !slug || !sourceTaskId) return;
    const expectedKey = activeThreadKey;
    const reqSeq = ++taskLookupSeqRef.current;
    void tauriBridge
      .pmProjectQuery<{ tasks?: TaskRecord[] }>(
        'tasks',
        [slug, '--status', 'all', '--q', sourceTaskId, '--limit', '10'],
        machine,
      )
      .then((res) => {
        if (
          reqSeq !== taskLookupSeqRef.current ||
          activeThreadKeyRef.current !== expectedKey ||
          !Array.isArray(res?.tasks)
        ) {
          return;
        }
        const hit = res.tasks.find((x) => x.id === sourceTaskId || x.sourceId === sourceTaskId);
        if (hit) {
          setFetchedTaskState({
            threadKey: expectedKey,
            task: {
              ...hit,
              machine: machine || '',
              sourceId: hit.id,
              id: machine ? `${machine}/${hit.id}` : hit.id,
            },
          });
        }
      })
      .catch(() => {
        /* ignore */
      });
  }, [liveTask, slug, sourceTaskId, machine, activeThreadKey]);

  useEffect(() => {
    if (subView === 'log' && sourceTaskId) {
      void fetchLogPage();
    }
  }, [subView, sourceTaskId, activeThreadKey, ledgerTick, activeRemoteTick, fetchLogPage]);

  useEffect(() => {
    if (subView !== 'session') {
      setInlineRemark(null);
      inlineRemarkScrollAccumRef.current = 0;
    }
  }, [subView]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const agentSelectionRef = useRef(agentSelection);
  agentSelectionRef.current = agentSelection;

  const fetchSession = useCallback(
    async (opts?: { beforeByte?: number; silent?: boolean }) => {
      const sel = agentSelectionRef.current;
      if (sel.mode !== 'helper' && !sel.sessionTaskId) return;
      const expectedKey = activeSessionKey;
      const beforeByte = opts?.beforeByte;
      const isLoadEarlier = beforeByte !== undefined && beforeByte > 0;
      if (!isLoadEarlier && sel.mode === 'worker' && sel.skipSessionQuery) {
        sessionRequestSeqRef.current += 1;
        sessionCacheRef.current.delete(expectedKey);
        setSessionLoading(false);
        setLoadingEarlierSession(false);
        setSessionWindowState((prev) => {
          if (activeSessionKeyRef.current !== expectedKey) return prev;
          return {
            threadKey: expectedKey,
            rawItems: [],
            from: 0,
            earlier: false,
            earlierLoadedCount: 0,
            source: 'transcript',
            error: '',
            emptyReason: 'not-dispatched',
            loaded: true,
          };
        });
        return;
      }
      const reqSeq = isLoadEarlier
        ? ++loadEarlierSeqRef.current
        : ++sessionRequestSeqRef.current;

      if (isLoadEarlier) {
        setLoadingEarlierSession(true);
      } else if (!opts?.silent) {
        setSessionLoading(true);
      }

      try {
        const loaded = await loadThreadAgentSession(tauriBridge, sel, {
          machine,
          projectSlug: slug,
          repo: activePm?.repo,
          beforeByte: isLoadEarlier ? beforeByte : undefined,
          limit: 80,
        });

        if (
          (isLoadEarlier
            ? reqSeq !== loadEarlierSeqRef.current
            : reqSeq !== sessionRequestSeqRef.current) ||
          activeSessionKeyRef.current !== expectedKey
        ) {
          return;
        }

        const incoming = loaded.items;
        const nextFrom = loaded.from;
        const nextEarlier = loaded.earlier;

        setSessionWindowState((prev) => {
          if (activeSessionKeyRef.current !== expectedKey) return prev;
          const base =
            prev.threadKey === expectedKey
              ? prev
              : sessionCacheRef.current.get(expectedKey) ??
                emptySessionWindow(expectedKey, loaded.source);

          let nextWindow: ThreadSessionWindow;
          if (isLoadEarlier) {
            nextWindow = {
              threadKey: expectedKey,
              rawItems: mergeEarlierAndTailSessionItems(incoming, base.rawItems),
              from: nextFrom,
              earlier: nextEarlier && nextFrom > 0,
              earlierLoadedCount: base.earlierLoadedCount + incoming.length,
              source: loaded.source,
              error: '',
              loaded: true,
            };
          } else if (
            loaded.source === 'transcript' &&
            base.source === 'transcript' &&
            base.earlierLoadedCount > 0 &&
            base.rawItems.length > 0
          ) {
            // Preserve user-expanded earlier history across live tail polls (merge without wiping)
            const merged = mergeEarlierAndTailSessionItems(base.rawItems, incoming);
            const wasReset = merged === incoming;
            nextWindow = {
              threadKey: expectedKey,
              rawItems: merged,
              from: wasReset ? nextFrom : base.from,
              earlier: wasReset ? nextEarlier : base.earlier,
              earlierLoadedCount: wasReset ? 0 : base.earlierLoadedCount,
              source: loaded.source,
              error: '',
              loaded: true,
            };
          } else {
            nextWindow = {
              threadKey: expectedKey,
              rawItems: incoming,
              from: nextFrom,
              earlier: nextEarlier,
              earlierLoadedCount:
                loaded.source === 'transcript' ? base.earlierLoadedCount : 0,
              source: loaded.source,
              error: '',
              ...(loaded.emptyReason ? { emptyReason: loaded.emptyReason } : {}),
              loaded: true,
            };
          }
          if (loaded.emptyReason === 'not-dispatched') {
            sessionCacheRef.current.delete(expectedKey);
          } else {
            cacheSessionWindow(nextWindow);
          }
          return nextWindow;
        });
      } catch (err) {
        if (
          (isLoadEarlier
            ? reqSeq !== loadEarlierSeqRef.current
            : reqSeq !== sessionRequestSeqRef.current) ||
          activeSessionKeyRef.current !== expectedKey
        ) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        setSessionWindowState((prev) => {
          if (activeSessionKeyRef.current !== expectedKey) return prev;
          const base =
            prev.threadKey === expectedKey ? prev : emptySessionWindow(expectedKey);
          return { ...base, threadKey: expectedKey, error: msg, emptyReason: undefined, loaded: true };
        });
      } finally {
        if (activeSessionKeyRef.current === expectedKey) {
          if (isLoadEarlier && reqSeq === loadEarlierSeqRef.current) {
            setLoadingEarlierSession(false);
          } else if (!isLoadEarlier && reqSeq === sessionRequestSeqRef.current) {
            setSessionLoading(false);
          }
        }
      }
    },
    [
      agentSelection.mode,
      agentSelection.sessionTaskId,
      agentSelection.terminalAddress,
      agentSelection.isProposedWithoutPane,
      agentSelection.isProposedTask,
      agentSelection.skipSessionQuery,
      machine,
      slug,
      activePm?.repo,
      activeSessionKey,
      cacheSessionWindow,
    ],
  );

  const hasTask = Boolean(task);
  const hasWorkerTerm = Boolean(workerTerm);

  useEffect(() => {
    if (appLoading && !hasTask && !hasWorkerTerm) return;
    if (subView === 'session' && (agentSelection.mode === 'helper' || agentSelection.sessionTaskId)) {
      void fetchSession({ silent: activeSessionWindow.loaded });
    }
  }, [appLoading, hasTask, hasWorkerTerm, subView, activeSessionKey, ledgerTick, activeRemoteTick, fetchSession]); // eslint-disable-line react-hooks/exhaustive-deps

  const [reconcileNowMs, setReconcileNowMs] = useState<number>(() => Date.now());

  const currentPending = useMemo(
    () => pendingByThread[activeSessionKey] ?? [],
    [pendingByThread, activeSessionKey],
  );

  const hasUnreconciledPending = useMemo(
    () => hasActivePendingForPolling(currentPending, reconcileNowMs, isActiveAgentWorking),
    [currentPending, reconcileNowMs, isActiveAgentWorking],
  );

  const shouldPollSession = Boolean(
    isActiveAgentWorking ||
      hasUnreconciledPending ||
      (agentSelection.isLive &&
        (agentSelection.mode === 'helper' ||
          agentSelection.mode === 'review' ||
          activeSessionWindow.source === 'terminal-fallback')),
  );

  // Auto-poll session transcript while active agent is working or waiting for confirmation
  useEffect(() => {
    if (subView !== 'session') return;
    if (agentSelection.mode !== 'helper' && !agentSelection.sessionTaskId) return;
    if (!shouldPollSession) return;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      setReconcileNowMs(Date.now());
      void fetchSession({ silent: true });
    }, LIVE_SESSION_POLL_MS);
    return () => window.clearInterval(timer);
  }, [subView, agentSelection.mode, agentSelection.sessionTaskId, shouldPollSession, fetchSession]);

  const clockOffsetMs = useMemo(
    () => machineClockOffsetMs(mergedState, task?.machine ?? activePm?.machine),
    [mergedState, task?.machine, activePm?.machine],
  );

  const reconciledSession = useMemo(
    () =>
      reconcileThreadSessionTurns(activeSessionWindow.rawItems, currentPending, {
        lang,
        clockOffsetMs,
        nowMs: reconcileNowMs,
        isWorkerWorking: isActiveAgentWorking,
      }),
    [activeSessionWindow.rawItems, currentPending, lang, clockOffsetMs, reconcileNowMs, isActiveAgentWorking],
  );

  const turns = reconciledSession.turns;

  // Prune pending messages once confirmed in real transcript
  useEffect(() => {
    if (reconciledSession.remainingPending.length === currentPending.length) return;
    const expectedKey = activeSessionKey;
    setPendingByThread((prev) => {
      const list = prev[expectedKey] ?? [];
      if (list.length === reconciledSession.remainingPending.length) return prev;
      return {
        ...prev,
        [expectedKey]: reconciledSession.remainingPending,
      };
    });
  }, [reconciledSession.remainingPending, currentPending.length, activeSessionKey]);

  const workedDurationLabel = useMemo(() => {
    if (!turns.length) return '';
    let firstMs = 0;
    let lastMs = 0;
    for (const tr of turns) {
      const ms = tr.atMs ?? eventTimeUtcMs({ at: tr.at });
      if (ms > 0) {
        if (!firstMs || ms < firstMs) firstMs = ms;
        if (ms > lastMs) lastMs = ms;
      }
    }
    if (firstMs > 0 && lastMs > firstMs) {
      const dur = age(lastMs - firstMs, lang);
      return lang === 'zh' ? `已工作 ${dur}` : `Worked ${dur}`;
    }
    return '';
  }, [turns, lang]);

  // Lookup raw markdown text per message/part key for FloatingQuoteToolbar (`locateQuoteRange`)
  const rawTextByEventKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const turn of turns) {
      if (turn.role === 'user') {
        const { text } = splitMessageAttachments(turn.text);
        map.set(turn.key, text || turn.text);
      } else {
        for (const part of turn.parts) {
          if (part.kind === 'text') {
            map.set(part.key, part.text);
          }
        }
      }
    }
    return map;
  }, [turns]);

  const projectChatLedgerHome = machine ? remoteStates[machine]?.home : mergedState.home;
  const projectChat = useMemo(
    () => projectChats.get(slug, machine, projectChatLedgerHome),
    [projectChats, slug, machine, projectChatLedgerHome],
  );
  const projectChatSnapshot = useSyncExternalStore(projectChat.subscribe, projectChat.getSnapshot);
  const fetchedBlockedQuestionSigRef = useRef<string>('');

  // Ledger-level blocked QuestionCard (shown when task is blocked & unanswered and no open worker question card is active)
  const hasOpenWorkerQuestion = useMemo(
    () =>
      turns.some(
        (turn) =>
          turn.role === 'assistant' &&
          turn.parts.some(
            (part) =>
              part.kind === 'question' &&
              !part.output &&
              !answeredWorkerChoices[part.key],
          ),
      ),
    [turns, answeredWorkerChoices],
  );

  // `pm state` omits `options` / `option_notes` / `recommended` on task records;
  // when a blocked task lacks options on `task`, hydrate once from the project's
  // conversation events store so options & notes render identically to Project Conversation.
  useEffect(() => {
    if (
      !slug ||
      !task ||
      hasOpenWorkerQuestion ||
      task.status !== 'blocked' ||
      task.answered ||
      task.cleanup ||
      (Array.isArray(task.options) && task.options.length > 0)
    ) {
      return;
    }
    const sig = `${activeThreadKey}::${task.updated ?? ''}::${task.latest ?? ''}`;
    if (fetchedBlockedQuestionSigRef.current === sig) return;
    const cached = buildLedgerQuestionCard(task, {
      events: projectChatSnapshot.events ?? undefined,
    });
    if (cached && cached.options.length > 0) {
      fetchedBlockedQuestionSigRef.current = sig;
      return;
    }
    if (projectChatSnapshot.events === null || fetchedBlockedQuestionSigRef.current !== sig) {
      fetchedBlockedQuestionSigRef.current = sig;
      void projectChat.refresh();
    }
  }, [slug, task, hasOpenWorkerQuestion, activeThreadKey, projectChat, projectChatSnapshot.events]);

  const ledgerQuestionCard = useMemo(() => {
    if (hasOpenWorkerQuestion) return null;
    const localAnswered =
      answeredLedgerChoice && answeredLedgerChoice.threadKey === activeThreadKey
        ? answeredLedgerChoice
        : null;
    return buildLedgerQuestionCard(task, {
      answered: Boolean(localAnswered),
      chosen: localAnswered?.chosen ?? -1,
      events: projectChatSnapshot.events ?? undefined,
    });
  }, [task, hasOpenWorkerQuestion, answeredLedgerChoice, activeThreadKey, projectChatSnapshot.events]);

  // ---- Smart Scroll & Jump-to-Bottom State ----
  const { scrollRef: sessionScrollRef, scrollToBottom, handleContentChange, recordScroll, isScrolledAway, unseenNewCount } = useConversationScroll();
  const sessionContentRef = useRef<HTMLDivElement | null>(null);
  const prevThreadScrollKeyRef = useRef<string>('');
  const prevTailSigRef = useRef<string>('');
  const prependAnchorRef = useRef<{
    count: number;
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);


  const jumpToItemKey = useCallback((targetKey: string) => {
    const el = sessionScrollRef.current;
    if (!el || !targetKey) return;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(targetKey)
        : targetKey.replace(/"/g, '\\"');
    const node =
      el.querySelector<HTMLElement>(`[data-item-key="${escaped}"]`) ||
      el.querySelector<HTMLElement>(`[data-event-key="${escaped}"]`);
    if (node) {
      if (typeof node.scrollIntoView === 'function') {
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      setHighlightedKey(targetKey);
      window.setTimeout(() => {
        setHighlightedKey((cur) => (cur === targetKey ? null : cur));
      }, 1500);
    }
  }, []);

  // Preserve exact scroll offset when prepending earlier turns
  useLayoutEffect(() => {
    const el = sessionScrollRef.current;
    const anchor = prependAnchorRef.current;
    if (!el || !anchor) return;
    if (activeSessionWindow.earlierLoadedCount > anchor.count) {
      const delta = el.scrollHeight - anchor.scrollHeight;
      if (delta > 0) {
        el.scrollTop = anchor.scrollTop + delta;
      }
      prependAnchorRef.current = null;
    }
  }, [activeSessionWindow.earlierLoadedCount, turns.length]);

  const handleLoadEarlierSession = useCallback(() => {
    const el = sessionScrollRef.current;
    if (el) {
      prependAnchorRef.current = {
        count: activeSessionWindow.earlierLoadedCount,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
    }
    void fetchSession({ beforeByte: activeSessionWindow.from });
  }, [activeSessionWindow.earlierLoadedCount, activeSessionWindow.from, fetchSession]);

  const tailSignature = useMemo(() => {
    const last = turns[turns.length - 1];
    if (!last) return 'empty';
    if (last.role === 'user') {
      return `${last.key}:${last.text.length}:${last.pending?.status ?? 'confirmed'}`;
    }
    const lastPart = last.parts[last.parts.length - 1];
    const partSig =
      lastPart?.kind === 'text'
        ? `t:${lastPart.text.length}`
        : lastPart?.kind === 'tools'
          ? `g:${lastPart.calls.length}`
          : lastPart?.kind === 'question'
            ? `q:${lastPart.output.length}`
            : 'none';
    return `${last.key}:${last.parts.length}:${partSig}`;
  }, [turns]);

  useLayoutEffect(() => {
    if (subView !== 'session') return;
    const el = sessionScrollRef.current;
    if (!el) return;

    const scrollScopeKey = `${activeSessionKey}::session`;
    if (prevThreadScrollKeyRef.current !== scrollScopeKey) {
      prevThreadScrollKeyRef.current = scrollScopeKey;
      prevTailSigRef.current = tailSignature;
      scrollToBottom();
      return;
    }

    if (prevTailSigRef.current !== tailSignature) {
      const hadPrev = prevTailSigRef.current !== '' && prevTailSigRef.current !== 'empty';
      prevTailSigRef.current = tailSignature;
      const lastTurn = turns[turns.length - 1];
      const userJustSent = Boolean(lastTurn?.role === 'user' && lastTurn.key.startsWith('pending:'));

      handleContentChange(hadPrev ? 1 : 0, userJustSent);
    } else if (!prependAnchorRef.current) {
      handleContentChange();
    }
  }, [subView, activeSessionKey, tailSignature, turns, isActiveAgentWorking, scrollToBottom, handleContentChange]);

  // Keep pinned to bottom when inline images finish loading while near bottom
  useEffect(() => {
    if (subView !== 'session') return;
    const content = sessionContentRef.current;
    const scroller = sessionScrollRef.current;
    if (!content || !scroller || typeof ResizeObserver === 'undefined') return;

    let prevHeight = content.offsetHeight;
    const ro = new ResizeObserver(() => {
      const nextHeight = content.offsetHeight;
      if (nextHeight !== prevHeight && !prependAnchorRef.current) handleContentChange();
      prevHeight = nextHeight;
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [subView, activeSessionKey, handleContentChange]);

  const handleSessionScroll = useCallback(() => {
    const el = sessionScrollRef.current;
    if (!el) return;
    const deltaY = recordScroll();
    if (deltaY !== 0) {
      setInlineRemark((prev) => {
        if (!prev) return prev;
        const res = shouldCloseInlineRemarkOnScroll(inlineRemarkScrollAccumRef.current, deltaY);
        inlineRemarkScrollAccumRef.current = res.accum;
        if (res.close) {
          inlineRemarkScrollAccumRef.current = 0;
          return null;
        }
        return prev;
      });
    }
  }, [recordScroll]);

  // ---- Reattach & Interrupt Actions ----
  const [reattaching, setReattaching] = useState(false);
  const [interruptingWorker, setInterruptingWorker] = useState(false);
  const [actionError, setActionError] = useState('');

  const handleReattach = useCallback(async () => {
    if (!sourceTaskId || reattaching) return;
    setReattaching(true);
    setActionError('');
    try {
      const res = await tauriBridge.pmExec(
        ['reattach', sourceTaskId],
        machine,
        activePm?.repo ?? null,
      );
      if (res.code !== 0) {
        setActionError((res.stderr || res.stdout || `Exit ${res.code}`).trim());
      }
      await refreshAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setReattaching(false);
    }
  }, [sourceTaskId, reattaching, machine, activePm?.repo, refreshAll]);

  const handleInterruptActiveAgent = useCallback(async () => {
    const interruptAddr = activeAgentTerm?.address || activeTargetTerminalAddress;
    if (!interruptAddr || interruptingWorker) return;
    setInterruptingWorker(true);
    setActionError('');
    try {
      const res = await tauriBridge.hcInterrupt(interruptAddr);
      if (res.code !== 0) {
        setActionError((res.stderr || res.stdout || `Exit ${res.code}`).trim());
      }
      await refreshTerminals();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setInterruptingWorker(false);
    }
  }, [activeAgentTerm?.address, activeTargetTerminalAddress, interruptingWorker, refreshTerminals]);

  // ---- Quote & Copy Helpers ----
  const handleAddQuoteFromStream = useCallback(
    (quote: QuoteItem, anchorRect?: InlineRemarkAnchorRect | null) => {
      const anchorKey = inlineRemarkAnchorKey(quote);
      inlineRemarkScrollAccumRef.current = 0;
      setInlineRemark((prev) => {
        if (prev && prev.anchorKey === anchorKey && quote.scope !== 'selection') {
          return null;
        }
        return {
          quote,
          anchorKey,
          anchorRect: anchorRect ?? null,
        };
      });
    },
    [],
  );

  const messageMenu = useMessageContextMenu(lang, handleAddQuoteFromStream);

  const handleQueueInlineQuote = useCallback((quote: QuoteItem, replyText: string) => {
    setComposerQuotesPush({
      entries: [{ quote, reply: replyText }],
      nonce: Date.now() + Math.random(),
    });
  }, []);

  const handleCopyText = useCallback(async (key: string, textToCopy: string) => {
    const clean = String(textToCopy ?? '').trim();
    if (!clean) return;
    const ok = await copyTextToClipboard(clean);
    if (!ok) return;
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((cur) => (cur === key ? null : cur));
      copyTimerRef.current = null;
    }, 1500);
  }, []);

  // ---- Direct Worker Delivery (Optimistic + Remote hcPut + Retry + Question Answering) ----
  const threadDraftStorageKey = useMemo(
    () => draftKey('thread', activePm ? `${activePm.name}/${targetId}` : targetId),
    [activePm, targetId],
  );

  const deliverToWorker = useCallback(
    async (opts: {
      existingId?: string;
      clientMsgId: string;
      rawText: string;
      quotes?: QuoteItem[];
      pendingQuotes?: PendingQuoteEntry[];
      localAttachments?: Array<{ path: string } | string>;
      alreadyFormattedWire?: string;
      attachmentsUploaded?: boolean;
      clearDraftOnSuccess?: boolean;
      answeringTitle?: string;
      questionKey?: string;
      questionSource?: 'ledger' | 'worker';
      questionAnswers?: QuestionAnswerItem[];
    }): Promise<ComposerSubmitResult> => {
      const expectedThreadKey = activeThreadKey;
      const isLedgerQuestion = opts.questionSource === 'ledger' && Boolean(opts.questionKey);
      const isWorkerQuestion =
        opts.questionSource === 'worker' && Boolean(opts.questionAnswers?.length);
      const rawTargetTerm = activeTargetTerminalAddress;

      if (!rawTargetTerm && !isLedgerQuestion) {
        return false;
      }

      const pendingEntries: PendingQuoteEntry[] = opts.pendingQuotes?.length
        ? opts.pendingQuotes
        : (opts.quotes ?? []).map((q) => ({ quote: q, reply: '' }));
      const hasPerQuoteReply = pendingEntries.some((entry) => entry.reply.trim().length > 0);
      const initialFiles = (opts.localAttachments ?? []).map((a) =>
        typeof a === 'string' ? a : a.path,
      );

      const initialWire =
        opts.alreadyFormattedWire ??
        (hasPerQuoteReply
          ? buildMultiQuoteOutgoingMessage(opts.rawText, pendingEntries, initialFiles, {
              lang,
              to: opts.answeringTitle,
            })
          : buildOutgoingMessage(opts.rawText, opts.quotes ?? [], initialFiles, {
              lang,
              to: opts.answeringTitle,
            }));

      if (!initialWire.trim() && initialFiles.length === 0) {
        return false;
      }

      const now = Date.now();
      setReconcileNowMs(now);
      const alreadyUploaded = Boolean(
        opts.attachmentsUploaded ||
          !machine ||
          initialFiles.length === 0 ||
          tauriBridge.isRemoteModeActive(),
      );

      const cursor = captureSessionCursor(activeSessionWindow.rawItems, initialWire, {
        lang,
        clockOffsetMs,
      });

      const expectedSessionKey = activeSessionKey;
      const optimisticEntry: ThreadPendingMessage = {
        id: opts.existingId ?? opts.clientMsgId,
        clientMsgId: opts.clientMsgId,
        rawText: initialWire,
        wireText: initialWire,
        files: initialFiles,
        attachmentsUploaded: alreadyUploaded,
        status: isActiveAgentWorking ? 'queued' : 'sending',
        sentAt: now,
        priorSameTextCount: cursor.priorSameTextCount,
        baselineMaxOffset: cursor.baselineMaxOffset,
        baselineMaxUserAtMs: cursor.baselineMaxUserAtMs,
        questionKey: opts.questionKey,
        questionSource: opts.questionSource,
        questionAnswers: opts.questionAnswers,
      };

      // Append optimistic user bubble immediately in stream for Worker, Reviewer, and Helper
      const trackOptimistic = !isLedgerQuestion && !isWorkerQuestion && Boolean(rawTargetTerm);
      if (trackOptimistic) {
        setPendingByThread((prev) => {
          const list = prev[expectedSessionKey] ?? [];
          const existsIdx = list.findIndex(
            (item) => item.id === optimisticEntry.id || item.clientMsgId === opts.clientMsgId,
          );
          const nextList =
            existsIdx >= 0
              ? list.map((item, idx) => (idx === existsIdx ? optimisticEntry : item))
              : [...list, optimisticEntry];
          return { ...prev, [expectedSessionKey]: nextList };
        });
      }

      const updatePendingEntry = (patch: Partial<ThreadPendingMessage>) => {
        if (!trackOptimistic) return;
        setPendingByThread((prev) => {
          const list = prev[expectedSessionKey] ?? [];
          return {
            ...prev,
            [expectedSessionKey]: list.map((p) =>
              p.clientMsgId === opts.clientMsgId ? { ...p, ...patch } : p,
            ),
          };
        });
      };

      const finishSuccess = () => {
        if (opts.clearDraftOnSuccess) {
          clearDraft(threadDraftStorageKey);
          clearQuoteReplies(threadDraftStorageKey);
        }
        if (activeThreadKeyRef.current === expectedThreadKey) {
          void fetchSession({ silent: true });
        }
        void refreshAll();
        if (machine) {
          void refreshRemote();
        }
      };

      try {
        // 1. Upload attachments via `hcPut` for remote machines (with cache)
        let finalPaths = initialFiles;
        const uploadedMapping: Array<[string, string]> = [];
        if (machine && initialFiles.length > 0 && !alreadyUploaded) {
          if (!rawTargetTerm) {
            const errMsg =
              lang === 'zh' ? '线程终端当前离线，无法上传附件' : 'Worker terminal offline';
            updatePendingEntry({ status: 'failed', error: errMsg });
            return 'failed-in-stream';
          }
          const remoteTarget = qualifyTerminalAddress(machine, rawTargetTerm);
          const uploadedPaths: string[] = [];
          for (const localPath of initialFiles) {
            const cacheKey = `${remoteTarget}::${localPath}`;
            const cachedRemote = remoteUploadCacheRef.current.get(cacheKey);
            if (cachedRemote) {
              uploadedPaths.push(cachedRemote);
              uploadedMapping.push([localPath, cachedRemote]);
              continue;
            }
            const putRes = await tauriBridge.hcPut(remoteTarget, localPath);
            const remotePath = String(putRes?.path || localPath);
            remoteUploadCacheRef.current.set(cacheKey, remotePath);
            uploadedPaths.push(remotePath);
            uploadedMapping.push([localPath, remotePath]);
          }
          finalPaths = uploadedPaths;
          updatePendingEntry({ files: uploadedPaths, attachmentsUploaded: true });
        }

        let finalWire: string;
        if (opts.alreadyFormattedWire !== undefined) {
          finalWire = opts.alreadyFormattedWire;
          for (const [localPath, remotePath] of uploadedMapping) {
            if (localPath && remotePath && localPath !== remotePath) {
              finalWire = finalWire.split(localPath).join(remotePath);
            }
          }
        } else {
          finalWire = hasPerQuoteReply
            ? buildMultiQuoteOutgoingMessage(opts.rawText, pendingEntries, finalPaths, {
                lang,
                to: opts.answeringTitle,
              })
            : buildOutgoingMessage(opts.rawText, opts.quotes ?? [], finalPaths, {
                lang,
                to: opts.answeringTitle,
              });
        }

        if (finalWire !== initialWire) {
          updatePendingEntry({ wireText: finalWire });
        }

        // 2a. Ledger blocked question reply -> `pm project send --question ...` (with hcSend fallback)
        if (isLedgerQuestion && slug && opts.questionKey) {
          const sendRes = await tauriBridge.pmExec(
            [
              'project',
              'send',
              slug,
              '--msg-id',
              opts.clientMsgId,
              '--question',
              opts.questionKey,
              `--text=${finalWire}`,
            ],
            machine,
            activePm?.repo || null,
          );
          if (sendRes.code === 0) {
            finishSuccess();
            return true;
          }
          if (!rawTargetTerm) {
            const errMsg = formatHcErrorMessage(sendRes, `Exit ${sendRes.code}`);
            setActionError(errMsg);
            return false;
          }
        }

        // 2b. Interactive worker question card reply -> dedicated safe `hcAnswerQuestion`
        //     (reads live screen, verifies blocked(question), drives TUI menu via `hc keys` / Write-in;
        //      never blindly forces ordinary text into unknown/permission dialogs).
        if (isWorkerQuestion && opts.questionAnswers?.length) {
          const qKey = opts.questionKey || '';
          if (qKey) {
            setSubmittingWorkerQuestionKey(qKey);
            setWorkerQuestionErrors((prev) => {
              if (!prev[qKey]) return prev;
              const next = { ...prev };
              delete next[qKey];
              return next;
            });
          }
          try {
            const ansRes = await tauriBridge.hcAnswerQuestion({
              terminal: rawTargetTerm,
              machine: machine || null,
              answers: opts.questionAnswers,
              fallbackText: finalWire,
            });
            if (!ansRes.ok) {
              throw new Error(ansRes.error || (lang === 'zh' ? '问题卡作答失败' : 'Failed to answer question'));
            }
            if (qKey && !ansRes.menuStillOpen) {
              const isSingleOptionPick =
                opts.questionAnswers.length === 1 &&
                (opts.questionAnswers[0]?.optionIndices?.length ?? 0) === 1 &&
                !opts.questionAnswers[0]?.customText?.trim();
              const chosenIdx = isSingleOptionPick ? opts.questionAnswers[0]!.optionIndices![0] : -1;
              setAnsweredWorkerChoices((prev) => ({
                ...prev,
                [qKey]: {
                  chosen: chosenIdx,
                  text: finalWire,
                },
              }));
            }
            finishSuccess();
            void refreshTerminals();
            window.setTimeout(() => {
              if (activeThreadKeyRef.current === expectedThreadKey) {
                void fetchSession({ silent: true });
              }
            }, 600);
            return true;
          } catch (qErr) {
            const errMsg = formatHcErrorMessage(
              qErr,
              lang === 'zh' ? '问题卡作答失败' : 'Failed to answer question',
            );
            if (qKey) {
              setAnsweredWorkerChoices((prev) => {
                if (!prev[qKey]) return prev;
                const next = { ...prev };
                delete next[qKey];
                return next;
              });
              setWorkerQuestionErrors((prev) => ({ ...prev, [qKey]: errMsg }));
            }
            setActionError(errMsg);
            return false;
          } finally {
            setSubmittingWorkerQuestionKey((cur) => (cur === qKey ? null : cur));
          }
        }

        // 2c. Ordinary direct worker freeform message via plain `tauriBridge.hcSend` (never `--force`)
        const hcRes = await tauriBridge.hcSend(rawTargetTerm, finalWire);
        if (hcRes.code !== 0) {
          const errMsg = formatHcErrorMessage(hcRes, `hc send failed (${hcRes.code})`);
          if (!trackOptimistic) {
            setActionError(errMsg);
            return false;
          }
          updatePendingEntry({ status: 'failed', error: errMsg });
          return 'failed-in-stream';
        }

        updatePendingEntry({
          status: isActiveAgentWorking ? 'queued' : 'sent',
          error: undefined,
        });
        finishSuccess();
        void refreshTerminals();
        return true;
      } catch (err) {
        const errMsg = formatHcErrorMessage(
          err,
          lang === 'zh' ? '发送失败' : 'Send failed',
        );
        if (!trackOptimistic) {
          setActionError(errMsg);
          return false;
        }
        updatePendingEntry({ status: 'failed', error: errMsg });
        return 'failed-in-stream';
      }
    },
    [
      activeThreadKey,
      activeTargetTerminalAddress,
      agentSelection.mode,
      lang,
      machine,
      activeSessionWindow.rawItems,
      clockOffsetMs,
      activeSessionKey,
      isActiveAgentWorking,
      threadDraftStorageKey,
      fetchSession,
      refreshAll,
      refreshRemote,
      refreshTerminals,
      slug,
      activePm?.repo,
    ],
  );

  const handleComposerSubmit = useCallback(
    async (payload: ComposerSubmitPayload): Promise<ComposerSubmitResult> => {
      const msgId = makeClientMsgId(Date.now(), msgSeqRef.current++);
      const answering = answeringQuestion;
      const isWorkerCustom = answering?.__source === 'worker';
      const customText = payload.text.trim();
      return deliverToWorker({
        clientMsgId: msgId,
        rawText: payload.text,
        quotes: payload.quotes,
        pendingQuotes: payload.pendingQuotes,
        localAttachments: payload.attachments,
        attachmentsUploaded: false,
        clearDraftOnSuccess: true,
        answeringTitle: answering?.title,
        questionKey: answering?.key,
        questionSource: answering?.__source,
        ...(isWorkerCustom && customText
          ? {
              questionAnswers: [
                {
                  questionIndex: resolveQuestionStepIndex(answering, 0),
                  questionText: answering.text || answering.title,
                  optionIndices: [],
                  optionLabels: [],
                  customText,
                  multiSelect: false,
                },
              ],
            }
          : {}),
      });
    },
    [deliverToWorker, answeringQuestion],
  );

  const handleRetryPending = useCallback(
    (pending: ThreadPendingMessage) => {
      if (pending.status === 'sending') return;
      const alreadyLanded =
        reconcileThreadSessionTurns(activeSessionWindow.rawItems, [pending], {
          lang,
          clockOffsetMs,
          isWorkerWorking: isActiveAgentWorking,
        }).remainingPending.length === 0;
      if (alreadyLanded) {
        const expectedKey = activeSessionKey;
        setPendingByThread((prev) => ({
          ...prev,
          [expectedKey]: (prev[expectedKey] ?? []).filter((p) => p.id !== pending.id),
        }));
        return;
      }
      void deliverToWorker({
        existingId: pending.id,
        clientMsgId: pending.clientMsgId,
        rawText: pending.rawText,
        localAttachments: pending.files,
        alreadyFormattedWire: pending.wireText || pending.rawText,
        attachmentsUploaded: pending.attachmentsUploaded,
        clearDraftOnSuccess: true,
        questionKey: pending.questionKey,
        questionSource: pending.questionSource,
        questionAnswers: pending.questionAnswers,
      });
    },
    [activeSessionWindow.rawItems, activeSessionKey, clockOffsetMs, deliverToWorker, isActiveAgentWorking, lang],
  );

  const handleDismissFailedPending = useCallback(
    (pendingId: string) => {
      const expectedKey = activeSessionKey;
      setPendingByThread((prev) => ({
        ...prev,
        [expectedKey]: (prev[expectedKey] ?? []).filter((p) => p.id !== pendingId),
      }));
    },
    [activeSessionKey],
  );

  const handleAnswerLedgerQuestion = useCallback(
    (question: QuestionCardPart, option: string, optionIndex: number) => {
      const msgId = makeClientMsgId(Date.now(), msgSeqRef.current++);
      const wire = answerText(question.title, option);
      setAnsweredLedgerChoice({ threadKey: activeThreadKey, chosen: optionIndex });
      void deliverToWorker({
        clientMsgId: msgId,
        rawText: wire,
        alreadyFormattedWire: wire,
        attachmentsUploaded: true,
        clearDraftOnSuccess: false,
        questionKey: question.key,
        questionSource: 'ledger',
      });
    },
    [activeThreadKey, deliverToWorker],
  );

  const handleAnswerWorkerQuestion = useCallback(
    (question: QuestionCardPart, option: string, optionIndex: number) => {
      const msgId = makeClientMsgId(Date.now(), msgSeqRef.current++);
      void deliverToWorker({
        clientMsgId: msgId,
        rawText: option,
        alreadyFormattedWire: option,
        attachmentsUploaded: true,
        clearDraftOnSuccess: false,
        questionKey: question.key,
        questionSource: 'worker',
        questionAnswers: [
          {
            questionIndex: resolveQuestionStepIndex(question, 0),
            questionText: question.text || question.title,
            optionIndices: [optionIndex],
            optionLabels: [option],
            multiSelect: Boolean(question.multiSelect),
          },
        ],
      });
    },
    [deliverToWorker],
  );

  const handleSubmitWorkerQuestionAnswers = useCallback(
    (question: QuestionCardPart, answers: QuestionSubmissionItem[]) => {
      if (!answers.length) return;
      const msgId = makeClientMsgId(Date.now(), msgSeqRef.current++);
      const wireAnswers: QuestionAnswerItem[] = answers.map((a) => ({
        questionIndex: a.questionIndex,
        questionText: a.questionText,
        optionIndices: a.optionIndices,
        optionLabels: a.optionLabels,
        ...(a.customText ? { customText: a.customText } : {}),
        multiSelect: Boolean(a.multiSelect),
      }));
      const summary = formatQuestionAnswersSummary(wireAnswers) || question.title;
      void deliverToWorker({
        clientMsgId: msgId,
        rawText: summary,
        alreadyFormattedWire: summary,
        attachmentsUploaded: true,
        clearDraftOnSuccess: false,
        questionKey: question.key,
        questionSource: 'worker',
        questionAnswers: wireAnswers,
      });
    },
    [deliverToWorker],
  );

  // Derived Task Metadata
  const numTag = formatTaskNumber(task);
  const closed = isClosedTask(task);
  const isOff = disconnected(task) || Boolean(task?.offline);
  const canReattach = isOff || closed;
  const badge = useMemo(
    () => threadDetailBadge(task, projectTasks, terminals, activePm, lang),
    [task, projectTasks, terminals, activePm, lang],
  );
  const chip = engineChip(task, lang);
  const ctxLabel = contextLabel(task?.context_tokens, lang);
  const ctxTip = pmContextTip(task?.context_tokens, lang, activePm?.compact_tokens);
  const parentInfo = useMemo(
    () => parentThread(mergedState.tasks, task),
    [mergedState.tasks, task],
  );
  const steps = useMemo(() => (task ? parseTaskSteps(task, lang) : null), [task, lang]);
  const deps = useMemo(
    () => parseTaskDeps(task, mergedState.tasks, terminals),
    [task, mergedState.tasks, terminals],
  );
  const today = useMemo(() => todayDateString(), []);

  const displayLogs = useMemo(() => {
    const sourceList =
      logEntries.length > 0
        ? logEntries
        : Array.isArray(task?.log)
          ? task!.log!
          : [];
    return sourceList.map((entry) =>
      formatTaskLogEntry(entry, lang, { whole: true, today, clockOffsetMs }),
    );
  }, [logEntries, task, lang, today, clockOffsetMs]);

  const composerPm: PmRecord = useMemo(
    () =>
      activePm ?? {
        name: slug || 'project',
        slug: slug || 'project',
        repo: String(task?.worktree ?? ''),
        machine: machine ?? undefined,
      },
    [activePm, slug, task?.worktree, machine],
  );

  const workerDisplayAuthor = useMemo(
    () => task?.title || (lang === 'zh' ? '线程' : 'Worker'),
    [task?.title, lang],
  );

  const renderQuoteCard = useCallback(
    (q: QuoteItem) => (
      <button
        key={q.id}
        type="button"
        data-testid="thread-bubble-quote-card"
        onClick={() => q.sourceEventKey && jumpToItemKey(q.sourceEventKey)}
        title={q.sourceEventKey ? t(lang, 'quoteJump') : q.fullText}
        style={{
          width: '100%',
          textAlign: 'left',
          padding: '6px 9px',
          borderRadius: 'var(--radius-lg)',
          backgroundColor: 'var(--surface)',
          border: '1px solid var(--border-subtle)',
          display: 'flex',
          alignItems: 'stretch',
          gap: 7,
          cursor: q.sourceEventKey ? 'pointer' : 'default',
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 2.5,
            borderRadius: 'var(--radius-pill)',
            backgroundColor: 'var(--accent)',
            flexShrink: 0,
          }}
        />
        <span
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
        >
          <span
            style={{
              fontSize: 11,
              color: 'var(--muted)',
              display: 'flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <span>↩</span>
            <span>
              {[q.author || workerDisplayAuthor, q.time, q.scopeLabel].filter(Boolean).join(' · ')}
            </span>
          </span>
          <span
            style={{
              fontSize: 12,
              color: 'var(--foreground)',
              opacity: 0.9,
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
            }}
          >
            {q.preview || q.fullText}
          </span>
        </span>
      </button>
    ),
    [jumpToItemKey, lang, workerDisplayAuthor],
  );

  const renderUserTurn = (turn: Extract<ThreadDisplayTurn, { role: 'user' }>) => {
    const isHighlighted = highlightedKey === turn.key;
    const pending = turn.pending;
    const isFailed = pending?.status === 'failed';
    const isQueued = pending?.status === 'queued';
    const isSending = pending?.status === 'sending';
    const isOwnBubble = turn.from !== 'PM';
    const timeStr = turn.atMs || turn.at ? clock(turn.atMs ?? turn.at, today) : '';

    const { text: withoutFiles, files: extractedFiles } = splitMessageAttachments(turn.text);
    const files =
      extractedFiles.length > 0 ? extractedFiles : pending?.files?.length ? pending.files : [];
    const annotated = parseAnnotatedQuoteMessage(turn.text);
    const { text: splitBody, quotes: leadingQuotes } = annotated.isAnnotated
      ? { text: '', quotes: [] }
      : splitQuotedMessage(withoutFiles);

    const canFoldLong =
      turn.long && !pending && !annotated.isAnnotated && leadingQuotes.length === 0 && files.length === 0;
    const unfolded = !canFoldLong || Boolean(expandedUserBriefs[turn.key]);
    const copyPayload = withoutFiles || turn.text;

    const handleQuoteUserTurn = (e: React.MouseEvent<HTMLButtonElement>) => {
      const built = normalizeQuote(
        {
          id: `${turn.key}#full`,
          sourceEventKey: turn.key,
          author: turn.from,
          time: timeStr,
          fullText: copyPayload,
          scope: 'message',
          scopeLabel: formatQuoteScopeLabel('message', undefined, lang),
        },
        lang,
      );
      if (built) {
        const rect = e.currentTarget.getBoundingClientRect();
        handleAddQuoteFromStream(built, {
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
          width: rect.width,
          height: rect.height,
        });
      }
    };

    const bubbleOpacity = isSending ? 0.68 : isQueued ? 0.82 : 1;

    return (
      <div
        key={turn.key}
        data-item-key={turn.key}
        data-testid={pending ? `thread-pending-bubble-${pending.id}` : `thread-user-turn-${turn.key}`}
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: isOwnBubble ? 'flex-end' : 'stretch',
          gap: 5,
          width: '100%',
        }}
      >
        <div
          onContextMenu={e => messageMenu(e, turn.key, turn.text)}
          data-event-key={turn.key}
          data-quote-author={turn.from}
          data-quote-time={timeStr}
          style={{
            maxWidth: isOwnBubble ? '86%' : '100%',
            borderRadius: isOwnBubble ? '18px 18px 6px 18px' : 'var(--radius-xl)',
            backgroundColor: isOwnBubble ? 'var(--raised)' : 'var(--surface)',
            border: isFailed
              ? '1px solid color-mix(in srgb, var(--ansi1) 50%, var(--border))'
              : isHighlighted
                ? '1px solid var(--accent)'
                : '1px solid var(--border-subtle)',
            boxShadow: isHighlighted ? '0 0 0 3px var(--selected)' : 'var(--shadow-card)',
            padding: '10px 13px',
            opacity: bubbleOpacity,
            transition: 'opacity 180ms ease, border-color 220ms ease, box-shadow 220ms ease',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          {!isOwnBubble && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: 11,
                color: 'var(--muted)',
              }}
            >
              <span style={{ fontWeight: 600, color: 'var(--accent)' }}>{turn.from}</span>
              {timeStr ? (
                <span className="tabular-nums" style={{ color: 'var(--dim)' }}>
                  {timeStr}
                </span>
              ) : null}
            </div>
          )}

          {annotated.isAnnotated ? (
            <div
              data-testid={`thread-annotated-quotes-${turn.key}`}
              style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
            >
              {annotated.answerPrefix ? (
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted)' }}>
                  {annotated.answerPrefix}
                </div>
              ) : null}
              {annotated.segments.map((seg) => (
                <div
                  key={seg.quote.id}
                  data-testid="thread-annotated-quote-segment"
                  style={{ display: 'flex', flexDirection: 'column', gap: 5 }}
                >
                  {renderQuoteCard(seg.quote)}
                  {seg.reply ? (
                    <SharedMarkdownContent
                      markdown={seg.reply}
                      pm={activePm}
                      tasks={projectTasks}
                      lang={lang}
                      breaks
                      allowHtml={false}
                      onJumpToEvent={jumpToItemKey}
                    />
                  ) : null}
                </div>
              ))}
              {annotated.overallText ? (
                <div
                  style={{
                    paddingTop: 8,
                    borderTop: '1px solid var(--border-subtle)',
                  }}
                >
                  <SharedMarkdownContent
                    markdown={annotated.overallText}
                    pm={activePm}
                    tasks={projectTasks}
                    lang={lang}
                    breaks
                    allowHtml={false}
                    onJumpToEvent={jumpToItemKey}
                  />
                </div>
              ) : null}
            </div>
          ) : (
            <>
              {leadingQuotes.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  {leadingQuotes.map((q) => renderQuoteCard(q))}
                </div>
              ) : null}

              {splitBody || !files.length ? (
                <SharedMarkdownContent
                  markdown={unfolded ? splitBody || withoutFiles : turn.preview}
                  pm={activePm}
                  tasks={projectTasks}
                  lang={lang}
                  breaks
                  allowHtml={false}
                  onJumpToEvent={jumpToItemKey}
                />
              ) : null}
            </>
          )}

          {files.length > 0 ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {files.map((fp) => (
                <ThreadAttachmentChip key={fp} filePath={fp} pm={activePm} machine={machine} />
              ))}
            </div>
          ) : null}

          {canFoldLong && (
            <button
              type="button"
              onClick={() =>
                setExpandedUserBriefs((prev) => ({
                  ...prev,
                  [turn.key]: !prev[turn.key],
                }))
              }
              style={{
                alignSelf: 'flex-start',
                fontSize: 11.5,
                color: 'var(--accent)',
              }}
            >
              {unfolded ? t(lang, 'fold') : t(lang, 'unfold')}
            </button>
          )}
        </div>

        {/* Status / Timestamp / Retry / Copy & Quote Actions */}
        {isFailed && pending ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 11.5,
              color: 'var(--ansi1)',
              maxWidth: '86%',
              minWidth: 0,
            }}
          >
            <AlertCircle size={12.5} style={{ flexShrink: 0 }} aria-hidden="true" />
            {(() => {
              const failedText = formatHcErrorMessage(
                pending.error,
                lang === 'zh' ? '发送失败' : 'Send failed',
              );
              return (
                <span
                  title={failedText}
                  style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                >
                  {failedText}
                </span>
              );
            })()}
            <button
              type="button"
              data-testid={`thread-retry-send-${pending.id}`}
              onClick={() => handleRetryPending(pending)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '2px 8px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'color-mix(in srgb, var(--ansi1) 15%, transparent)',
                border: '1px solid color-mix(in srgb, var(--ansi1) 36%, transparent)',
                color: 'var(--ansi1)',
                fontWeight: 600,
                fontSize: 11,
                whiteSpace: 'nowrap',
                flexShrink: 0,
              }}
            >
              <RotateCcw size={11} style={{ flexShrink: 0 }} aria-hidden="true" />
              <span>{t(lang, 'retrySend')}</span>
            </button>
            <button
              type="button"
              data-testid={`thread-dismiss-send-${pending.id}`}
              onClick={() => handleDismissFailedPending(pending.id)}
              aria-label={t(lang, 'close')}
              title={t(lang, 'close')}
              style={{ color: 'var(--muted)', display: 'inline-flex', alignItems: 'center', flexShrink: 0 }}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        ) : isQueued ? (
          <div
            data-testid="thread-queued-status"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4.5,
              fontSize: 11,
              color: 'var(--muted)',
            }}
          >
            <Clock size={11} style={{ color: 'var(--blocked)' }} />
            <span>{lang === 'zh' ? '排队等待当前回合结束' : 'Queued for next turn'}</span>
          </div>
        ) : isSending ? (
          <div
            data-testid="thread-sending-status"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 11,
              color: 'var(--dim)',
            }}
          >
            <span>{t(lang, 'sending')}</span>
          </div>
        ) : (
          <div
            className="no-drag"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 11,
              color: 'var(--dim)',
            }}
          >
            {isOwnBubble && timeStr ? <span className="tabular-nums">{timeStr}</span> : null}
            {copyPayload ? (
              <button
                type="button"
                data-testid={`thread-copy-msg-${turn.key}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void handleCopyText(turn.key, copyPayload)}
                title={t(lang, 'copy')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 3,
                  padding: '1px 5px',
                  borderRadius: 'var(--radius-sm)',
                  fontSize: 11,
                  color: copiedKey === turn.key ? 'var(--done)' : 'var(--dim)',
                }}
              >
                {copiedKey === turn.key ? <Check size={10.5} /> : <Copy size={10.5} />}
                <span>{copiedKey === turn.key ? t(lang, 'copied') : t(lang, 'copy')}</span>
              </button>
            ) : null}
            {copyPayload ? (
              <button
                type="button"
                data-testid={`thread-quote-msg-${turn.key}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleQuoteUserTurn}
                title={t(lang, 'quoteWholeMessage')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 3,
                  padding: '1px 5px',
                  borderRadius: 'var(--radius-sm)',
                  fontSize: 11,
                  color: inlineRemark?.anchorKey === turn.key ? 'var(--accent)' : 'var(--dim)',
                  backgroundColor:
                    inlineRemark?.anchorKey === turn.key ? 'var(--selected)' : 'transparent',
                }}
              >
                <Quote size={10.5} />
                <span>{t(lang, 'quoteMessage')}</span>
              </button>
            ) : null}
          </div>
        )}
      </div>
    );
  };

  const isTerminalPlain = isTerminalSessionSource(activeSessionWindow.source);

  const renderAssistantTurn = (turn: Extract<ThreadDisplayTurn, { role: 'assistant' }>) => {
    const timeStr = turn.atMs || turn.at ? clock(turn.atMs ?? turn.at, today) : '';

    return (
      <div
        key={turn.key}
        data-item-key={turn.key}
        style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
      >
        {turn.parts.map((part) => {
          if (part.kind === 'text') {
            const isHighlighted = highlightedKey === part.key;
            const handleQuoteAssistantPart = (e: React.MouseEvent<HTMLButtonElement>) => {
              const built = normalizeQuote(
                {
                  id: `${part.key}#full`,
                  sourceEventKey: part.key,
                  author: workerDisplayAuthor,
                  time: timeStr,
                  fullText: part.text,
                  scope: 'message',
                  scopeLabel: formatQuoteScopeLabel('message', undefined, lang),
                },
                lang,
              );
              if (built) {
                const rect = e.currentTarget.getBoundingClientRect();
                handleAddQuoteFromStream(built, {
                  top: rect.top,
                  bottom: rect.bottom,
                  left: rect.left,
                  right: rect.right,
                  width: rect.width,
                  height: rect.height,
                });
              }
            };

            return (
              <div
                key={part.key}
                onContextMenu={e => messageMenu(e, part.key, part.text)}
                data-event-key={part.key}
                data-item-key={part.key}
                data-quote-author={workerDisplayAuthor}
                data-quote-time={timeStr}
                style={{
                  borderRadius: 'var(--radius-xl)',
                  padding: isHighlighted ? '6px 8px' : '2px 2px',
                  backgroundColor: isHighlighted ? 'var(--selected)' : 'transparent',
                  boxShadow: isHighlighted ? '0 0 0 2px var(--accent)' : 'none',
                  transition: 'background-color 220ms ease, box-shadow 220ms ease',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                {isTerminalPlain ? (
                  <pre
                    data-testid="desktop-thread-terminal-pre"
                    className="font-mono selectable-text"
                    style={{
                      margin: 0,
                      padding: '10px 12px',
                      borderRadius: 'var(--radius-lg)',
                      backgroundColor: 'var(--tonal-well)',
                      border: '1px solid var(--border-subtle)',
                      color: 'var(--foreground)',
                      fontSize: 12,
                      lineHeight: 1.5,
                      whiteSpace: 'pre-wrap',
                      overflowWrap: 'anywhere',
                      wordBreak: 'break-word',
                    }}
                  >
                    {part.text}
                  </pre>
                ) : isApiErrorMessageText(part.text) ? (
                  <ApiErrorMessageCard text={part.text} variant="desktop" />
                ) : (
                  <SharedMarkdownContent
                    markdown={part.text}
                    pm={activePm}
                    tasks={projectTasks}
                    lang={lang}
                    breaks
                    allowHtml={false}
                    quoteContext={{
                      eventKey: part.key,
                      rawMarkdown: part.text,
                      author: workerDisplayAuthor,
                      time: timeStr,
                      activeRemarkAnchorKey: inlineRemark?.anchorKey ?? null,
                      onAddQuote: handleAddQuoteFromStream,
                    }}
                    onJumpToEvent={jumpToItemKey}
                  />
                )}

                {/* Subtle Message Footer: Timestamp + Copy + Quote */}
                <div
                  className="no-drag"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    marginTop: 1,
                  }}
                >
                  {timeStr ? (
                    <span className="tabular-nums" style={{ fontSize: 11, color: 'var(--dim)' }}>
                      {timeStr}
                    </span>
                  ) : null}

                  <button
                    type="button"
                    data-testid={`thread-copy-msg-${part.key}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void handleCopyText(part.key, part.text)}
                    title={t(lang, 'copy')}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 3.5,
                      padding: '1px 6px',
                      borderRadius: 'var(--radius-sm)',
                      fontSize: 11,
                      color: copiedKey === part.key ? 'var(--done)' : 'var(--dim)',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.color = 'var(--foreground)';
                      e.currentTarget.style.backgroundColor = 'var(--hover)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.color =
                        copiedKey === part.key ? 'var(--done)' : 'var(--dim)';
                      e.currentTarget.style.backgroundColor = 'transparent';
                    }}
                  >
                    {copiedKey === part.key ? <Check size={10.5} /> : <Copy size={10.5} />}
                    <span>{copiedKey === part.key ? t(lang, 'copied') : t(lang, 'copy')}</span>
                  </button>

                  <button
                    type="button"
                    data-testid={`thread-quote-msg-${part.key}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={handleQuoteAssistantPart}
                    title={t(lang, 'quoteWholeMessage')}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 3.5,
                      padding: '1px 6px',
                      borderRadius: 'var(--radius-sm)',
                      fontSize: 11,
                      color:
                        inlineRemark?.anchorKey === part.key ? 'var(--accent)' : 'var(--dim)',
                      backgroundColor:
                        inlineRemark?.anchorKey === part.key ? 'var(--selected)' : 'transparent',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.color = 'var(--foreground)';
                      e.currentTarget.style.backgroundColor = 'var(--hover)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.color =
                        inlineRemark?.anchorKey === part.key ? 'var(--accent)' : 'var(--dim)';
                      e.currentTarget.style.backgroundColor =
                        inlineRemark?.anchorKey === part.key ? 'var(--selected)' : 'transparent';
                    }}
                  >
                    <Quote size={10.5} />
                    <span>{t(lang, 'quoteMessage')}</span>
                  </button>
                </div>
              </div>
            );
          }

          if (part.kind === 'thinking') {
            return (
              <ThinkingCard
                key={part.key}
                text={part.text}
                lang={lang}
                variant="compact"
                running={isActiveAgentWorking}
                testIdPrefix={`thread-thinking-${part.key}`}
              />
            );
          }

          if (part.kind === 'tools') {
            const open = Boolean(expandedToolGroups[part.key]);
            return (
              <ToolCallsCard
                key={part.key}
                calls={part.calls}
                label={part.label}
                errors={part.errors}
                expanded={open}
                onToggle={() =>
                  setExpandedToolGroups((prev) => ({
                    ...prev,
                    [part.key]: !prev[part.key],
                  }))
                }
                running={isActiveAgentWorking}
                variant="compact"
                lang={lang}
                testIdPrefix={`thread-tool-${part.key}`}
                groupTestId={`thread-tool-group-${part.key}`}
              />
            );
          }

          // Question part -> render with shared QuestionCard for full option + freeform answer parity
          if (part.kind !== 'question') return null;
          const localWorkerAns = answeredWorkerChoices[part.key];
          const workerQuestionCard = buildWorkerQuestionCard(part, task, {
            at: turn.at,
            atMs: turn.atMs,
            answeredText: localWorkerAns?.text,
            chosen: localWorkerAns?.chosen,
          });
          if (workerQuestionCard) {
            return (
              <QuestionCard
                key={part.key}
                question={workerQuestionCard}
                onContextMenu={e => messageMenu(e, workerQuestionCard.key, workerQuestionCard.text || workerQuestionCard.title,
                  () => openThreadInPanel(workerQuestionCard.task, { title: workerQuestionCard.title }))}
                pm={activePm}
                tasks={projectTasks}
                lang={lang}
                variant="desktop"
                highlighted={highlightedKey === part.key}
                today={today}
                submitting={submittingWorkerQuestionKey === part.key}
                error={workerQuestionErrors[part.key] || ''}
                onSelectOption={handleAnswerWorkerQuestion}
                onSubmitAnswers={handleSubmitWorkerQuestionAnswers}
                onStartCustomAnswer={(q) => setAnsweringQuestion({ ...q, __source: 'worker' })}
                onOpenThread={(tid, title) => openThreadInPanel(tid, { title })}
                onJumpToEvent={jumpToItemKey}
              />
            );
          }
          return null;
        })}
      </div>
    );
  };

  return (
    <div
      data-testid="thread-detail-tab"
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative' }}
    >
      {/* Header Metadata Bar */}
      <div
        style={{
          padding: '10px 14px 8px',
          borderBottom: '1px solid var(--border-subtle)',
          display: 'flex',
          flexDirection: 'column',
          gap: 7,
        }}
      >
        {/* Title + Action Icons (Terminal button intentionally removed; keep Reattach & Changes) */}
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0, flex: 1 }}>
            {numTag && (
              <span
                className="font-mono tabular-nums"
                style={{ fontSize: 13, fontWeight: 600, color: 'var(--muted)', flexShrink: 0 }}
              >
                {numTag}
              </span>
            )}
            <span
              className="selectable-text"
              style={{
                fontSize: 14,
                fontWeight: 600,
                color: 'var(--foreground)',
                lineHeight: 1.35,
                wordBreak: 'break-word',
              }}
            >
              {task?.title || tab.title || sourceTaskId}
            </span>
          </div>

          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            {canReattach && (
              <button
                type="button"
                disabled={reattaching}
                onClick={() => void handleReattach()}
                title={t(lang, 'reattach')}
                style={{
                  height: 26,
                  padding: '0 8px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--border)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  fontSize: 11.5,
                  fontWeight: 500,
                  color: 'var(--foreground)',
                }}
              >
                {reattaching ? (
                  <Loader2 size={12} className="spinner" />
                ) : (
                  <RotateCcw size={12} />
                )}
                <span>{lang === 'zh' ? '重连' : 'Reattach'}</span>
              </button>
            )}
          </div>
        </div>

        {/* Metadata Chips Row */}
        <ThreadMetaRow
          {...badge}
          branch={task?.branch}
          task={task}
          engineChip={chip}
          contextLabel={ctxLabel}
          contextTip={ctxTip}
          parent={parentInfo}
          onOpenParent={openThreadInPanel}
          lang={lang}
          variant="desktop"
        />

        {actionError && (
          <div style={{ fontSize: 11.5, color: 'var(--ansi1)' }}>{actionError}</div>
        )}

        {/* Agent Switcher Capsules (Worker / Reviewer / Helper) */}
        {agentSelection.visibleAgents.some((a) => a.role !== 'worker') && (
          <div className="d-thread-agents" data-testid="desktop-thread-agents">
            <button
              type="button"
              aria-pressed={!selectedAgent}
              onClick={() => {
                setSelectedAgentKey('');
                setSelectedAgentMemory(null);
                setSubView('session');
              }}
            >
              {lang === 'zh' ? '工作线程' : 'Worker'}
            </button>
            {agentSelection.visibleAgents
              .filter((a) => a.role !== 'worker')
              .map((a) => {
                const helperFallbackAvailable =
                  a.role === 'helper' &&
                  buildHelperFallbackItems(
                    [...(foldedTask?.helpers ?? []), ...(activePm?.helpers ?? [])].find(
                      (h) =>
                        h.name === a.name ||
                        (a.address &&
                          qualifyTerminalAddress(machine, h.terminal || h.pane) ===
                            qualifyTerminalAddress(machine, a.address)),
                    ),
                  ).length > 0;
                const isSelected = selectedAgent?.key === a.key;
                return (
                  <button
                    type="button"
                    key={a.key}
                    disabled={a.role === 'helper' && !a.address && !isSelected && !helperFallbackAvailable}
                    aria-pressed={isSelected}
                    onClick={() => {
                      setSelectedAgentKey(a.key);
                      setSelectedAgentMemory({
                        key: a.key,
                        role: a.role === 'helper' ? 'helper' : 'review',
                        name: a.name,
                        displayName: a.displayName,
                        roleLabel: a.roleLabel,
                        address: qualifyTerminalAddress(machine, a.address),
                        targetId: a.targetId,
                      });
                      setSubView('session');
                    }}
                  >
                    {a.displayName} · {a.roleLabel} · {threadAgentStateLabel(a, lang)}
                  </button>
                );
              })}
          </div>
        )}

        {/* Sub-Navigation Pills: 对话 / Conversation | 记录 / Log | 改动 / Changes */}
        <div
          style={{
            marginTop: 2,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div
            role="tablist"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 2,
              padding: 2,
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--surface)',
            }}
          >
            {(
              [
                { id: 'session' as const, label: t(lang, 'threadSessionTab') },
                { id: 'log' as const, label: t(lang, 'threadLogTab') },
                { id: 'changes' as const, label: lang === 'zh' ? '改动' : 'Changes' },
              ] as const
            ).map((pill) => {
              const active = subView === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`thread-subtab-${pill.id}`}
                  onClick={() => setSubView(pill.id)}
                  style={{
                    height: 25,
                    padding: '0 10px',
                    borderRadius: 'var(--radius-sm)',
                    fontSize: 12,
                    fontWeight: active ? 600 : 500,
                    color: active ? 'var(--foreground)' : 'var(--muted)',
                    backgroundColor: active ? 'var(--raised)' : 'transparent',
                  }}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>

          {subView === 'session' && workedDurationLabel && (
            <span
              className="tabular-nums"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 11.5,
                color: 'var(--muted)',
              }}
            >
              <Clock size={11.5} />
              <span>{workedDurationLabel}</span>
            </span>
          )}
        </div>
      </div>

      {/* Sub-View Body */}
      {subView === 'changes' ? (
        <ChangeDiffView
          backRef={diffBackRef}
          slug={slug}
          sourceTaskId={sourceTaskId}
          machine={machine}
          branchFallback={task?.branch}
          baseFallback={task?.base}
          changeState={payloadChangeState}
          onChangeStateUpdate={handleChangeStateUpdate}
        />
      ) : subView === 'session' ? (
        <div
          style={{
            position: 'relative',
            flex: 1,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          {/* Native Selection Floating Quote Toolbar */}
          <FloatingQuoteToolbar
            containerRef={sessionScrollRef}
            rawTextByEventKey={rawTextByEventKey}
            lang={lang}
            disabled={Boolean(inlineRemark)}
            onAddQuote={handleAddQuoteFromStream}
          />

          <div
            data-message-stream=""
            ref={sessionScrollRef}
            data-testid="thread-session-scroll"
            onScroll={handleSessionScroll}
            style={{
              flex: 1,
              minHeight: 0,
              overflowY: 'auto',
              overflowX: 'hidden',
              padding: '12px 14px 20px',
            }}
          >
            <div
              ref={sessionContentRef}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 14,
              }}
            >
              {((agentSelection.mode === 'helper' && activeSessionWindow.source !== 'transcript') ||
                activeSessionWindow.source === 'terminal-fallback') && (
                <div
                  data-testid="desktop-thread-session-source"
                  style={{
                    fontSize: 11.5,
                    fontWeight: 500,
                    color: 'var(--dim)',
                    padding: '0 2px',
                  }}
                >
                  {agentSelection.mode === 'helper'
                    ? activeSessionWindow.source === 'helper-record'
                      ? lang === 'zh'
                        ? 'Helper 结果摘要'
                        : 'Helper summary'
                      : lang === 'zh'
                        ? '终端输出'
                        : 'Terminal output'
                    : lang === 'zh'
                      ? '实时终端输出（会话转写尚未就绪）'
                      : 'Live terminal output (transcript not ready yet)'}
                </div>
              )}

              {activeSessionWindow.earlier && activeSessionWindow.from > 0 && (
                <button
                  type="button"
                  data-testid="thread-load-earlier-btn"
                  disabled={loadingEarlierSession}
                  onClick={handleLoadEarlierSession}
                  style={{
                    alignSelf: 'center',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '5px 12px',
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border)',
                    fontSize: 11.5,
                    color: 'var(--muted)',
                  }}
                >
                  {loadingEarlierSession ? <Loader2 size={12} className="spin-icon" /> : null}
                  <span>{lang === 'zh' ? '加载更早会话' : 'Load earlier turns'}</span>
                </button>
              )}

              {sessionLoading && turns.length === 0 ? (
                <div
                  style={{
                    padding: '28px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 8,
                    color: 'var(--muted)',
                    fontSize: 12.5,
                  }}
                >
                  <Loader2 size={15} className="spinner" />
                  <span>
                    {agentSelection.mode === 'helper'
                      ? lang === 'zh'
                        ? '正在读取 Helper 输出…'
                        : 'Reading helper output…'
                      : agentSelection.mode === 'review'
                        ? lang === 'zh'
                          ? '正在读取审查会话…'
                          : 'Reading reviewer session…'
                        : lang === 'zh'
                          ? '正在读取会话记录…'
                          : 'Reading session transcript…'}
                  </span>
                </div>
              ) : activeSessionWindow.error && turns.length === 0 ? (
                <div
                  data-testid="thread-session-error"
                  style={{
                    padding: '16px 14px',
                    borderRadius: 'var(--radius-lg)',
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border)',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: 8,
                    textAlign: 'center',
                  }}
                >
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 12.5,
                      fontWeight: 500,
                      color: 'var(--ansi3)',
                    }}
                  >
                    <AlertCircle size={14} style={{ flexShrink: 0 }} />
                    <span>
                      {agentSelection.mode === 'helper'
                        ? lang === 'zh'
                          ? 'Helper 输出读取失败'
                          : 'Failed to load helper output'
                        : agentSelection.mode === 'review'
                          ? lang === 'zh'
                            ? '审查会话读取失败'
                            : 'Failed to load reviewer session'
                          : lang === 'zh'
                            ? '会话转写读取失败'
                            : 'Failed to load worker session'}
                    </span>
                  </div>
                  <div
                    className="font-mono"
                    style={{
                      fontSize: 11.5,
                      color: 'var(--muted)',
                      wordBreak: 'break-word',
                    }}
                  >
                    {activeSessionWindow.error}
                  </div>
                  <button
                    type="button"
                    data-testid="thread-session-retry"
                    onClick={() => void fetchSession({ silent: false })}
                    style={{
                      height: 28,
                      padding: '0 12px',
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor: 'var(--raised)',
                      border: '1px solid var(--border)',
                      color: 'var(--foreground)',
                      fontSize: 12,
                      fontWeight: 500,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                    }}
                  >
                    <RefreshCw size={12} className={sessionLoading ? 'spinner' : undefined} />
                    <span>{lang === 'zh' ? '重试读取' : 'Retry'}</span>
                  </button>
                </div>
              ) : turns.length === 0 && !ledgerQuestionCard && !isActiveAgentWorking ? (
                <div
                  data-testid={
                    agentSelection.mode === 'worker' &&
                    (agentSelection.isProposedWithoutPane ||
                      activeSessionWindow.emptyReason === 'not-dispatched')
                      ? 'thread-session-proposed-empty'
                      : 'thread-session-empty'
                  }
                  style={{
                    padding: '28px 14px',
                    textAlign: 'center',
                    color: 'var(--dim)',
                    fontSize: 12.5,
                  }}
                >
                  {agentSelection.mode === 'helper'
                    ? lang === 'zh'
                      ? '暂无可读的 Helper 输出'
                      : 'No helper output yet.'
                    : agentSelection.mode === 'review'
                      ? lang === 'zh'
                        ? '暂无可读的审查会话记录'
                        : 'No reviewer session transcript yet.'
                      : agentSelection.isProposedWithoutPane ||
                          activeSessionWindow.emptyReason === 'not-dispatched'
                        ? proposedSessionEmptyText(lang)
                        : lang === 'zh'
                          ? '暂无可读的 worker 会话记录'
                          : 'No worker session transcript yet.'}
                </div>
              ) : (
                turns.map((turn) =>
                  turn.role === 'user' ? renderUserTurn(turn) : renderAssistantTurn(turn),
                )
              )}

              {/* Ledger-level Blocked QuestionCard (when thread is blocked waiting for user decision) */}
              {ledgerQuestionCard ? (
                <QuestionCard
                  question={ledgerQuestionCard}
                  onContextMenu={e => messageMenu(e, ledgerQuestionCard.key, ledgerQuestionCard.text || ledgerQuestionCard.title,
                    () => openThreadInPanel(ledgerQuestionCard.task, { title: ledgerQuestionCard.title }))}
                  pm={activePm}
                  tasks={projectTasks}
                  lang={lang}
                  variant="desktop"
                  highlighted={highlightedKey === ledgerQuestionCard.key}
                  today={today}
                  onSelectOption={handleAnswerLedgerQuestion}
                  onStartCustomAnswer={(q) => setAnsweringQuestion({ ...q, __source: 'ledger' })}
                  onOpenThread={(tid, title) => openThreadInPanel(tid, { title })}
                  onJumpToEvent={jumpToItemKey}
                />
              ) : null}

              {/* Live Active Agent Thinking / Working Breathing Indicator */}
              {isActiveAgentWorking ? (
                <div
                  data-testid="thread-working-footer"
                  className="animate-fade-in"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    alignSelf: 'flex-start',
                    gap: 8,
                    padding: '6px 11px',
                    borderRadius: 'var(--radius-card)',
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--muted)',
                    fontSize: 12,
                  }}
                >
                  <span className="breathing-dots" style={{ color: 'var(--working)' }}>
                    <span />
                    <span />
                    <span />
                  </span>
                  <span>
                    {activeAgentTerm?.status?.msg ||
                      (agentSelection.mode === 'review'
                        ? lang === 'zh'
                          ? 'Reviewer 正在审查…'
                          : 'Reviewer is running…'
                        : agentSelection.mode === 'helper'
                          ? lang === 'zh'
                            ? `${selectedAgent?.displayName || 'Helper'} 正在运行…`
                            : `${selectedAgent?.displayName || 'Helper'} is running…`
                          : lang === 'zh'
                            ? '线程正在思考与执行…'
                            : 'Worker is running…')}
                  </span>
                </div>
              ) : null}
            </div>
          </div>

          {/* Floating "↓ 回到底部 / Jump to bottom" Pill when scrolled away */}
          {isScrolledAway || unseenNewCount > 0 ? (
            <div
              style={{
                position: 'absolute',
                left: '50%',
                bottom: 12,
                transform: 'translateX(-50%)',
                zIndex: 30,
                pointerEvents: 'auto',
              }}
            >
              <button
                type="button"
                data-testid="thread-jump-to-bottom-btn"
                onClick={scrollToBottom}
                className="animate-fade-in transition-craft"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  height: 30,
                  padding: '0 13px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: unseenNewCount > 0 ? 'var(--accent)' : 'var(--raised)',
                  color: unseenNewCount > 0 ? 'var(--accent-fg)' : 'var(--foreground)',
                  border: unseenNewCount > 0 ? 'none' : '1px solid var(--border)',
                  boxShadow: 'var(--shadow-float)',
                  fontSize: 12,
                  fontWeight: 600,
                }}
              >
                <ArrowDown size={13} />
                <span>
                  {unseenNewCount > 0
                    ? lang === 'zh'
                      ? `新消息 (${unseenNewCount})`
                      : `New messages (${unseenNewCount})`
                    : lang === 'zh'
                      ? '回到底部'
                      : 'Jump to bottom'}
                </span>
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        /* ---- Log Sub-View (Steps + Deps + Helpers + Chronological Timeline) ---- */
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            padding: '12px 14px 20px',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
          }}
        >
          <StepsCard steps={steps} lang={lang} variant="desktop" />

          <DepsCard deps={deps} lang={lang} variant="desktop" onJumpToTask={openThreadInPanel} />

          {/* Helper Runs */}
          {Array.isArray(task?.helpers) && task!.helpers!.length > 0 && (
            <section
              style={{
                padding: '9px 12px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--muted)' }}>
                Helpers ({task!.helpers!.length})
              </div>
              {task!.helpers!.map((h, hi) => {
                const hm = formatAgentModelEffort(h);
                return (
                  <div
                    key={`${h.name}:${hi}`}
                    style={{
                      padding: '6px 8px',
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--background)',
                      border: '1px solid var(--border-subtle)',
                      fontSize: 12,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span style={{ fontWeight: 600, color: 'var(--foreground)' }}>{h.name}</span>
                      {hm.label && (
                        <span style={{ fontSize: 10.5, color: 'var(--dim)' }}>{hm.label}</span>
                      )}
                      <span
                        style={{
                          marginLeft: 'auto',
                          fontSize: 11,
                          color: h.status === 'running' ? 'var(--working)' : 'var(--muted)',
                        }}
                      >
                        {h.status}
                      </span>
                    </div>
                    {(h.result || h.summary) && (
                      <div
                        className="selectable-text"
                        style={{ marginTop: 4, fontSize: 11.5, color: 'var(--muted)' }}
                      >
                        {h.result || h.summary}
                      </div>
                    )}
                  </div>
                );
              })}
            </section>
          )}

          {/* Chronological Ledger Log Timeline */}
          <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--muted)' }}>
                {lang === 'zh' ? '执行时间线' : 'Activity Timeline'}
              </span>
              <button
                type="button"
                onClick={() => void fetchLogPage()}
                style={{ color: 'var(--dim)', display: 'inline-flex' }}
                title={lang === 'zh' ? '刷新日志' : 'Refresh log'}
              >
                <RefreshCw size={12} className={logLoading ? 'spinner' : ''} />
              </button>
            </div>

            {logEarlier > 0 && (
              <button
                type="button"
                disabled={logLoading}
                onClick={() => void fetchLogPage(logEntries[0]?.n ?? logEarlier)}
                style={{
                  alignSelf: 'flex-start',
                  padding: '4px 10px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--border-subtle)',
                  fontSize: 11.5,
                  color: 'var(--accent)',
                }}
              >
                {lang === 'zh' ? `加载更早记录 (${logEarlier})` : `Load earlier (${logEarlier})`}
              </button>
            )}

            {displayLogs.length === 0 ? (
              <div style={{ color: 'var(--dim)', fontSize: 12 }}>
                {lang === 'zh' ? '暂无时间线记录' : 'No log entries recorded yet.'}
              </div>
            ) : (
              <div
                data-testid="thread-log-pod"
                style={{
                  borderRadius: 'var(--radius-xl)',
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--border-subtle)',
                  padding: 6,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                {displayLogs.map((entry, idx) => {
                  const isLatest = idx === displayLogs.length - 1;
                  return (
                    <div
                      key={idx}
                      style={{
                        borderRadius: 'var(--radius-lg)',
                        padding: '8px 10px',
                        backgroundColor: isLatest ? 'var(--raised)' : 'transparent',
                        border: isLatest ? '1px solid var(--border-subtle)' : 'none',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 11,
                          color: 'var(--dim)',
                          marginBottom: 3,
                        }}
                      >
                        {entry.timeLabel && <span className="tabular-nums">{entry.timeLabel}</span>}
                        {entry.by && (
                          <span style={{ color: isLatest ? 'var(--foreground)' : 'var(--muted)', fontWeight: 500 }}>
                            {entry.by}
                          </span>
                        )}
                        {entry.commit && (
                          <span
                            className="font-mono"
                            style={{
                              padding: '0 5px',
                              borderRadius: 'var(--radius-xs)',
                              backgroundColor: isLatest ? 'var(--surface)' : 'var(--raised)',
                              color: 'var(--accent)',
                            }}
                          >
                            {entry.commit.slice(0, 7)}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 12.5, color: 'var(--foreground)' }}>
                        <DocMarkdownContent
                          markdown={entry.text || entry.rawText}
                          pm={activePm}
                          tasks={projectTasks}
                          lang={lang}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* Full-Parity Shared Composer (Quotes + Attachments + @/# Mentions + Drafts + IME + Interrupt) */}
      <div
        style={{
          borderTop: '1px solid var(--border-subtle)',
          backgroundColor: 'var(--background)',
          paddingTop: 6,
        }}
      >
        <Composer
          key={threadDraftStorageKey}
          pm={composerPm}
          tasks={projectTasks}
          libraryDocs={libraryDocs}
          memories={memories}
          draftStorageKey={threadDraftStorageKey}
          excludeThreadId={task?.id || targetId}
          enableSlashCommands={false}
          targetTerminal={activeTargetTerminalAddress || null}
          incomingQuotes={composerQuotesPush}
          answeringQuestion={answeringQuestion}
          onClearAnsweringQuestion={() => setAnsweringQuestion(null)}
          onJumpToEvent={jumpToItemKey}
          onSubmit={handleComposerSubmit}
          disabled={!activeTargetTerminalAddress && answeringQuestion?.__source !== 'ledger'}
          placeholder={
            activeTargetTerminalAddress
              ? agentSelection.mode === 'helper'
                ? lang === 'zh'
                  ? `发送给 ${selectedAgent?.displayName || 'Helper'}…`
                  : `Message ${selectedAgent?.displayName || 'Helper'}…`
                : t(lang, 'sayThread')
              : agentSelection.mode === 'helper'
                ? lang === 'zh'
                  ? '该 Helper 终端当前离线'
                  : 'Helper terminal is currently offline'
                : lang === 'zh'
                  ? '该线程当前没有在线终端'
                  : 'Worker terminal is currently offline'
          }
          isWorking={isActiveAgentWorking}
          onInterrupt={activeTargetTerminalAddress ? handleInterruptActiveAgent : undefined}
          interrupting={interruptingWorker}
          workingHint={
            lang === 'zh' ? '线程运行中 · 发送将排队' : 'Running · sends will queue'
          }
          sendTitle={t(lang, 'sendThread')}
          padX={12}
          maxWidth="100%"
          testIdPrefix="thread"
          lang={lang}
        />
      </div>

      {/* Inline Floating Quote Remark Popover */}
      <InlineQuoteRemarkPopover
        request={inlineRemark}
        variant="desktop"
        lang={lang}
        onClose={() => {
          inlineRemarkScrollAccumRef.current = 0;
          setInlineRemark(null);
        }}
        onQueueQuote={handleQueueInlineQuote}
      />
    </div>
  );
}
