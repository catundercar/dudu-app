import { MobileCache } from './MobileCache';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BookMarked,
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileText,
  Folder,
  FolderOpen,
  GitCompare,
  Image as ImageIcon,
  Loader2,
  Monitor,
  Plus,
  RefreshCw,
  Search,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { HcTerminal, QuestionAnswerItem, QuickSessionRecord, TaskRecord } from '../../bridge/types';
import {
  ageFrom,
  buildTaskTree,
  collectProjectHelpers,
  disconnected,
  DOC_MAX_BYTES,
  draftKey,
  engineChip,
  engineLabel,
  fileName,
  filterLiveProjectSessions,
  type FoldedTaskRecord,
  formatBytes,
  formatHcErrorMessage,
  formatTaskLogEntry,
  formatTaskNumber,
  groupLibraryDocs,
  groupMemories,
  type IndexTab,
  isClosedTask,
  isImagePath,
  isSensitiveRepoFallbackPath,
  type LibraryDocRow,
  machineClockOffsetMs,
  makeClientMsgId,
  type MemoryRow,
  mergeEarlierAndTailSessionItems,
  normalizeDocLocation,
  parseFrontmatter,
  parseTaskDeps,
  parseTaskSteps,
  type ProjectHelperItem,
  type ProjectThreadRow,
  type QuestionCardPart,
  type QuestionSubmissionItem,
  quickEngineDisplay,
  quickProjectSlugForPm,
  quickSessionMachine,
  quickSessionsForProject,
  resolveConversationCapabilities,
  resolveQuestionStepIndex,
  resolveRepoDiskPath,
  resolveSafeLocalDiskPath,
  threadDetailBadge,
  t,
  type TaskTreeNode,
  terminalFor,
  terminalLiveStatus,
  threadDotStatus,
  threadAgentStateLabel,
  foldReviews,
  threadListDeps,
  todayDateString,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { ChatMarkdown } from '../conversation/ChatMarkdown';
import { AgentBadge, DepsCard, MarkdownContent, QuestionCard, StepsCard, ThreadMetaRow } from '../shared';
import { CollapsibleGroupHeader, useThreadSectionPrefs } from '../ui';
import { NoWorkspaceIcon } from '../quick/NoWorkspaceIcon';
import { resolveDocTabImageDiskPath, resolveEffectiveLedgerHome } from '../split/DocTabView';
import { type HelperOutputData, loadHelperDetailOutput } from '../split/helperOutput';
import { supportsThreadConversation } from '../split/splitUtils';
import { WorkbenchMirrorView } from '../split/WorkbenchMirrorView';
import {
  buildHelperFallbackItems,
  buildWorkerQuestionCard,
  formatQuestionAnswersSummary,
  isTerminalSessionSource,
  loadThreadAgentSession,
  proposedSessionEmptyText,
  reconcileThreadSessionTurns,
  resolveThreadAgentSelection,
  type SelectedThreadAgentMemory,
  type ThreadPendingMessage,
  type ThreadSessionEmptyReason,
  type ThreadSessionSource,
} from '../split/threadSessionUtils';
import { MobileComposer, type MobileComposerSubmitPayload } from './MobileComposer';
import { MobileDiffView } from './MobileDiffView';
import {
  MobileTranscriptStream,
  type MobileTranscriptTurn,
  type MobileTranscriptUserTurn,
} from './MobileTranscriptStream';
import {
  attachMobileSheetDrag,
  EDGE_SWIPE_ZONE_PX,
  GESTURE_LOCK_SLOP_PX,
  hasActiveTextSelection,
  hasScrollableHorizontalAncestor,
  IOS_SPRING_EASE,
  prefersReducedMotion,
  shouldCommitEdgePop,
  VelocityTracker,
} from './mobileGestures';
import {
  getMobileDotStyle,
  qualifyMobileTerminalAddress,
  resolveMobilePmSlug,
  resolveMobileSourceTaskId,
} from './mobileHostAdapter';
import { useMobileKeyboard } from './useMobileKeyboard';

export const MOBILE_THREADS_FINISHED_LIMIT = 30;

export type WorkbenchDetent = 'half' | 'full';

export type WorkbenchInitialTarget =
  | { kind: 'thread'; taskId: string; nonce: number }
  | { kind: 'diff'; taskId: string; nonce: number }
  | { kind: 'doc'; root: string; path: string; title?: string; nonce: number }
  | { kind: 'helpers'; nonce: number }
  | { kind: 'helper'; helperKey: string; nonce: number };

export interface MobileWorkbenchSheetProps {
  open: boolean;
  onClose: () => void;
  initialTab?: IndexTab;
  initialTarget?: WorkbenchInitialTarget | null;
  onOpenTerminal?: () => void;
  onOpenQuickSession?: (quickId: string, initialSession?: QuickSessionRecord | null) => void;
  onNewProjectQuickSession?: (projectSlug: string, machine?: string | null) => void;
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
}

type DrillView =
  | { kind: 'index' }
  | { kind: 'thread'; taskId: string }
  | { kind: 'helper'; helperKey: string }
  | { kind: 'diff'; taskId: string }
  | { kind: 'doc'; root: string; path: string; title: string }
  | { kind: 'mirror' };

type DetailDrill =
  | { kind: 'thread'; taskId: string }
  | { kind: 'helper'; helperKey: string }
  | { kind: 'doc'; root: string; path: string; title: string }
  | { kind: 'mirror' };

const SHEET_ENTER_MS = 260;
const SHEET_EXIT_MS = 240;
const NAV_PUSH_IN_MS = 260;
const NAV_POP_EXIT_MS = 250;

interface ThreadLogEntryItem {
  n: number;
  at?: string;
  by?: string;
  text?: string;
  note?: string;
  [key: string]: unknown;
}

interface MobileSessionCacheEntry {
  items: unknown[];
  source: ThreadSessionSource;
  from: number;
  earlier: boolean;
  earlierLoadedCount: number;
}

interface MobileHelperOutputCacheEntry extends HelperOutputData {
  earlierLoadedCount?: number;
}

const mobileThreadLogCache = new MobileCache<string, ThreadLogEntryItem[]>(50);
const mobileThreadSessionCache = new MobileCache<string, MobileSessionCacheEntry>(50);
const mobileHelperOutputCache = new MobileCache<string, MobileHelperOutputCacheEntry>(30);
const mobileDocContentCache = new MobileCache<string, string>(50);
const mobileDocImageCache = new MobileCache<string, { dataUrl: string; diskPath: string; bytes: number }>(20);
const mobileLibraryCache = new MobileCache<string, unknown>(50);
const mobileMemoryCache = new MobileCache<string, unknown>(50);

export function clearMobileWorkbenchCache(): void {
  mobileThreadLogCache.clear();
  mobileThreadSessionCache.clear();
  mobileHelperOutputCache.clear();
  mobileDocContentCache.clear();
  mobileDocImageCache.clear();
  mobileLibraryCache.clear();
  mobileMemoryCache.clear();
}

function threadLogSignature(entries: ThreadLogEntryItem[]): string {
  if (!entries.length) return '0';
  const first = entries[0];
  const last = entries[entries.length - 1];
  return `${entries.length}|${first?.n ?? ''}:${first?.at ?? ''}|${last?.n ?? ''}:${last?.at ?? ''}:${String(last?.text ?? last?.note ?? '').length}`;
}

function sessionItemSummary(item: unknown): string {
  if (!item || typeof item !== 'object') return String(item ?? '');
  const rec = item as Record<string, unknown>;
  const content = rec.content ?? rec.text ?? rec.message ?? '';
  const contentLen =
    typeof content === 'string'
      ? content.length
      : Array.isArray(content)
        ? content.length
        : content && typeof content === 'object'
          ? Object.keys(content as Record<string, unknown>).length
          : 0;
  return `${String(rec.id ?? rec.uuid ?? '')}:${String(rec.type ?? rec.role ?? '')}:${String(rec.timestamp ?? rec.at ?? '')}:${contentLen}`;
}

function threadSessionSignature(items: unknown[]): string {
  if (!items.length) return '0';
  const first = sessionItemSummary(items[0]);
  const last = sessionItemSummary(items[items.length - 1]);
  return `${items.length}|${first}|${last}`;
}

function decodeBase64Utf8(b64: string): string | null {
  try {
    const clean = String(b64 ?? '').replace(/\s+/g, '');
    if (!clean) return '';
    let bytes: Uint8Array;
    if (typeof atob === 'function') {
      const bin = atob(clean);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        bytes[i] = bin.charCodeAt(i);
      }
    } else if (typeof Buffer !== 'undefined') {
      bytes = new Uint8Array(Buffer.from(clean, 'base64'));
    } else {
      return null;
    }
    const sampleLen = Math.min(bytes.length, 4096);
    for (let i = 0; i < sampleLen; i += 1) {
      if (bytes[i] === 0) return null;
    }
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
    return String.fromCharCode(...bytes);
  } catch {
    return null;
  }
}

export const MobileWorkbenchSheet: React.FC<MobileWorkbenchSheetProps> = ({
  open,
  onClose,
  initialTab = 'threads',
  initialTarget = null,
  onOpenTerminal,
  onOpenQuickSession,
  onNewProjectQuickSession,
  onRegisterBackHandler,
}) => {
  const {
    activePm,
    projectChats,
    bootstrap,
    mergedState,
    terminals,
    lang,
    ledgerTick,
    refreshTerminals,
    setLightboxImage,
  } = useApp();
  const zh = lang === 'zh';
  const slug = useMemo(() => resolveMobilePmSlug(activePm), [activePm]);
  const machine = activePm?.machine || null;
  const activePmName = activePm?.name || '';
  const activePmMachine = activePm?.machine || '';
  const activePmSourceName = activePm?.sourceName || '';
  const currentYear = useMemo(() => String(new Date().getFullYear()), []);
  const today = useMemo(() => todayDateString(), []);

  const [detent, setDetent] = useState<WorkbenchDetent>('half');
  const [activeTab, setActiveTab] = useState<IndexTab>(initialTab);
  const [drill, setDrill] = useState<DrillView>({ kind: 'index' });

  // Sheet open/close & 3-level iOS navigation stack motion state
  const [rendered, setRendered] = useState<boolean>(open);
  const [sheetAnim, setSheetAnim] = useState<'entering' | 'idle' | 'closing'>(
    open ? 'entering' : 'idle',
  );
  const [exitFromY, setExitFromY] = useState<number>(0);
  const prevOpenRef = useRef<boolean>(open);
  const sheetTimerRef = useRef<number | null>(null);

  const [drillMotion, setDrillMotion] = useState<'none' | 'push' | 'pop'>('none');
  const [navSeq, setNavSeq] = useState<number>(0);
  const [exitingDetail, setExitingDetail] = useState<DetailDrill | null>(null);
  const [exitingDiffTaskId, setExitingDiffTaskId] = useState<string | null>(null);
  const detailExitTimerRef = useRef<number | null>(null);
  const diffExitTimerRef = useRef<number | null>(null);
  const pushMotionTimerRef = useRef<number | null>(null);

  // Search filters & Threads finished pagination
  const [threadsQuery, setThreadsQuery] = useState('');
  const {
    isExpanded: isSectionExpanded,
    toggle: toggleSection,
    setExpanded: setSectionExpanded,
  } = useThreadSectionPrefs();
  const finishedOpen = isSectionExpanded('finished', false);
  const [expandedDoneParents, setExpandedDoneParents] = useState<Record<string, boolean>>({});
  const [extraFinished, setExtraFinished] = useState<TaskRecord[]>([]);
  const [finishedMore, setFinishedMore] = useState(false);
  const [finishedTotal, setFinishedTotal] = useState<number | null>(null);
  const [loadingFinished, setLoadingFinished] = useState(false);
  const [probedFinishedProject, setProbedFinishedProject] = useState<string>('');
  const [searchRemoteRows, setSearchRemoteRows] = useState<TaskRecord[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [docsQuery, setDocsQuery] = useState('');
  const [closedFolders, setClosedFolders] = useState<Set<string>>(() => new Set());
  const [memQuery, setMemQuery] = useState('');

  // Library & Memory payloads
  const [rawLibrary, setRawLibrary] = useState<unknown>(null);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [rawMemory, setRawMemory] = useState<unknown>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const lastLibraryKeyRef = useRef<string>('');
  const lastMemoryKeyRef = useRef<string>('');

  // Thread Detail sub-tab (`'session' | 'log'`, Conversation on left, Log on right)
  const [threadSubTab, setThreadSubTab] = useState<'log' | 'session'>('session');
  const [subTabDir, setSubTabDir] = useState<'none' | 'right' | 'left'>('none');
  const userPickedSubTabRef = useRef<boolean>(false);
  const [logEntries, setLogEntries] = useState<ThreadLogEntryItem[]>([]);
  const [sessionRaw, setSessionRaw] = useState<unknown[]>([]);
  const [sessionFromByte, setSessionFromByte] = useState<number>(0);
  const [sessionHasEarlier, setSessionHasEarlier] = useState<boolean>(false);
  const [sessionLoadingEarlier, setSessionLoadingEarlier] = useState<boolean>(false);
  const [sessionEarlierCount, setSessionEarlierCount] = useState<number>(0);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionError, setSessionError] = useState('');
  const [sessionEmptyReason, setSessionEmptyReason] = useState<
    ThreadSessionEmptyReason | undefined
  >(undefined);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [helperExpandedTools, setHelperExpandedTools] = useState<Record<string, boolean>>({});
  const [helperLoadingEarlier, setHelperLoadingEarlier] = useState<boolean>(false);
  const [collapsedSubsteps, setCollapsedSubsteps] = useState<Record<string, boolean>>({});
  const [justCompletedSteps, setJustCompletedSteps] = useState<Record<string, boolean>>({});
  const prevStepStatesRef = useRef<{ taskKey: string; states: Record<string, string> }>({
    taskKey: '',
    states: {},
  });
  const lastLogTaskKeyRef = useRef<string>('');
  const logFetchSeqRef = useRef<number>(0);
  const lastSessionTaskKeyRef = useRef<string>('');
  const sessionFetchSeqRef = useRef<number>(0);
  const sessionInflightKeyRef = useRef<string | null>(null);
  const threadPendingSeqRef = useRef<number>(1);
  const [threadPendingByKey, setThreadPendingByKey] = useState<
    Record<string, ThreadPendingMessage[]>
  >({});
  const [interruptingAgent, setInterruptingAgent] = useState<boolean>(false);
  const [interruptAgentError, setInterruptAgentError] = useState<string>('');

  // Document / Image Reader state
  const [docContent, setDocContent] = useState<string>('');
  const [docImageUrl, setDocImageUrl] = useState<string>('');
  const [docImageDiskPath, setDocImageDiskPath] = useState<string>('');
  const [docImageBytes, setDocImageBytes] = useState<number>(0);
  const [docLoading, setDocLoading] = useState<boolean>(false);
  const [docError, setDocError] = useState<string>('');
  const lastDocKeyRef = useRef<string>('');
  const docFetchSeqRef = useRef<number>(0);

  // Helpers section focus & standalone/task Helper detail state
  const [prioritizeHelpers, setPrioritizeHelpers] = useState<boolean>(false);
  const helpersSectionRef = useRef<HTMLElement | null>(null);
  const [helperOutput, setHelperOutput] = useState<MobileHelperOutputCacheEntry | null>(null);
  const [helperLoading, setHelperLoading] = useState<boolean>(false);
  const [helperError, setHelperError] = useState<string>('');
  const [pinnedHelperSnapshot, setPinnedHelperSnapshot] = useState<ProjectHelperItem | null>(null);
  const lastHelperCacheKeyRef = useRef<string>('');
  const helperFetchSeqRef = useRef<number>(0);

  // Native GPU Sheet Pull-to-Dismiss & Interactive 3-Level Edge-Swipe Back Refs
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const navViewportRef = useRef<HTMLDivElement | null>(null);
  const indexLayerRef = useRef<HTMLDivElement | null>(null);
  const detailLayerRef = useRef<HTMLDivElement | null>(null);
  const diffBackRef = useRef<(() => boolean) | null>(null);
  const diffLayerRef = useRef<HTMLDivElement | null>(null);
  const edgePopActiveRef = useRef<boolean>(false);
  const lastSheetDragAtRef = useRef<number>(0);
  const detentRef = useRef<WorkbenchDetent>(detent);
  detentRef.current = detent;
  const drillRef = useRef<DrillView>(drill);
  drillRef.current = drill;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Soft-keyboard offset for direct Worker/Reviewer/Helper message input inside the sheet
  const sheetKeyboard = useMobileKeyboard(open);
  const [workerSentFlash, setWorkerSentFlash] = useState<boolean>(false);
  const [workerSendError, setWorkerSendError] = useState<string>('');
  const [answeredWorkerChoices, setAnsweredWorkerChoices] = useState<
    Record<string, { chosen: number; text: string }>
  >({});
  const [submittingWorkerQuestionKey, setSubmittingWorkerQuestionKey] = useState<string | null>(
    null,
  );
  const [workerQuestionErrors, setWorkerQuestionErrors] = useState<Record<string, string>>({});
  const [fetchedTask, setFetchedTask] = useState<FoldedTaskRecord | null>(null);

  const clearNavExitTimers = useCallback(() => {
    if (detailExitTimerRef.current !== null) {
      window.clearTimeout(detailExitTimerRef.current);
      detailExitTimerRef.current = null;
    }
    if (diffExitTimerRef.current !== null) {
      window.clearTimeout(diffExitTimerRef.current);
      diffExitTimerRef.current = null;
    }
    if (pushMotionTimerRef.current !== null) {
      window.clearTimeout(pushMotionTimerRef.current);
      pushMotionTimerRef.current = null;
    }
  }, []);

  // Cleanup all animation timers on unmount
  useEffect(() => {
    return () => {
      if (sheetTimerRef.current !== null) {
        window.clearTimeout(sheetTimerRef.current);
      }
      clearNavExitTimers();
    };
  }, [clearNavExitTimers]);

  // Manage smooth GPU sheet enter/exit lifecycle
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open === wasOpen) return;

    if (sheetTimerRef.current !== null) {
      window.clearTimeout(sheetTimerRef.current);
      sheetTimerRef.current = null;
    }

    if (open) {
      setRendered(true);
      setExitFromY(0);
      if (prefersReducedMotion()) {
        setSheetAnim('idle');
      } else {
        setSheetAnim('entering');
        sheetTimerRef.current = window.setTimeout(() => {
          sheetTimerRef.current = null;
          setSheetAnim((cur) => (cur === 'entering' ? 'idle' : cur));
        }, SHEET_ENTER_MS + 20);
      }
    } else {
      if (prefersReducedMotion()) {
        clearNavExitTimers();
        setExitingDetail(null);
        setExitingDiffTaskId(null);
        setSheetAnim('idle');
        setRendered(false);
        setExitFromY(0);
      } else {
        setSheetAnim('closing');
        sheetTimerRef.current = window.setTimeout(() => {
          sheetTimerRef.current = null;
          clearNavExitTimers();
          setExitingDetail(null);
          setExitingDiffTaskId(null);
          setSheetAnim('idle');
          setRendered(false);
          setExitFromY(0);
        }, SHEET_EXIT_MS);
      }
    }
  }, [open, clearNavExitTimers]);

  const resolveDefaultThreadSubTab = useCallback(
    (tid: string): 'session' | 'log' => {
      if (!tid) return 'session';
      const foundTask =
        mergedState.tasks.find(
          (tk) =>
            (!machine || !tk.machine || tk.machine === machine) &&
            (tk.id === tid ||
              tk.sourceId === tid ||
              (machine ? tk.id === `${machine}/${tid}` : false) ||
              tk.id.endsWith(`/${tid}`)),
        ) ??
        mergedState.tasks.find(
          (tk) => tk.id === tid || tk.sourceId === tid || tk.id.endsWith(`/${tid}`),
        ) ??
        null;
      const effectiveMachine = foundTask?.machine || machine || null;
      const sourceId = resolveMobileSourceTaskId(foundTask, tid, effectiveMachine);
      const lookupRecord = foundTask
        ? { ...foundTask, type: 'task' as const }
        : {
            type: 'task' as const,
            id: tid,
            sourceId,
            machine: effectiveMachine ?? undefined,
          };
      const term = terminalFor(lookupRecord, terminals, effectiveMachine ?? undefined);
      if (!foundTask && !term) return 'session';
      return supportsThreadConversation(foundTask, term, {
        pmPane: activePm?.terminal || activePm?.pane,
        terminals,
        machine: effectiveMachine,
      })
        ? 'session'
        : 'log';
    },
    [mergedState.tasks, terminals, machine, activePm?.terminal, activePm?.pane],
  );
  const resolveDefaultThreadSubTabRef = useRef(resolveDefaultThreadSubTab);
  resolveDefaultThreadSubTabRef.current = resolveDefaultThreadSubTab;

  // Sync initialTab & initialTarget synchronously before first paint when sheet opens or target changes
  useLayoutEffect(() => {
    if (!open) {
      return;
    }
    clearNavExitTimers();
    setExitingDetail(null);
    setExitingDiffTaskId(null);
    setDrillMotion('none');
    setSubTabDir('none');

    if (initialTarget) {
      if (initialTarget.kind === 'thread') {
        userPickedSubTabRef.current = false;
        setPrioritizeHelpers(false);
        setActiveTab('threads');
        setThreadSubTab(resolveDefaultThreadSubTabRef.current(initialTarget.taskId));
        setDrill({ kind: 'thread', taskId: initialTarget.taskId });
        setDetent('full');
      } else if (initialTarget.kind === 'diff') {
        setPrioritizeHelpers(false);
        setActiveTab('threads');
        setDrill({ kind: 'diff', taskId: initialTarget.taskId });
        setDetent('full');
      } else if (initialTarget.kind === 'doc') {
        setPrioritizeHelpers(false);
        const normalized = normalizeDocLocation(initialTarget.root, initialTarget.path);
        const isMem = normalized.root === 'memory' || normalized.root === 'personal';
        setActiveTab(isMem ? 'memory' : 'library');
        setDrill({
          kind: 'doc',
          root: normalized.root,
          path: normalized.path,
          title: initialTarget.title || normalized.path.split('/').pop() || normalized.path,
        });
        setDetent('full');
      } else if (initialTarget.kind === 'helpers') {
        setPrioritizeHelpers(true);
        setActiveTab('threads');
        setDrill({ kind: 'index' });
        setDetent('half');
      } else if (initialTarget.kind === 'helper') {
        setPrioritizeHelpers(true);
        setActiveTab('threads');
        setDrill({ kind: 'helper', helperKey: initialTarget.helperKey });
        setDetent('full');
      }
    } else {
      setPrioritizeHelpers(false);
      setActiveTab(initialTab);
      setDrill({ kind: 'index' });
      setDetent('half');
    }
  }, [open, initialTab, initialTarget, clearNavExitTimers]);

  const libraryCacheKey = activePmName && slug ? `${machine || 'local'}::${slug}` : '';

  // Fetch Library index when viewing Library tab
  useEffect(() => {
    if (!open || activeTab !== 'library' || drill.kind !== 'index' || !libraryCacheKey) return;
    let cancelled = false;
    const switched = lastLibraryKeyRef.current !== libraryCacheKey;
    if (switched) {
      lastLibraryKeyRef.current = libraryCacheKey;
      const cached = mobileLibraryCache.get(libraryCacheKey);
      setRawLibrary(cached ?? null);
      setLibraryLoading(cached === undefined);
    } else if (!mobileLibraryCache.has(libraryCacheKey)) {
      setLibraryLoading(true);
    }
    void tauriBridge
      .pmProjectQuery('library', [slug], machine)
      .then((res) => {
        if (!cancelled) {
          mobileLibraryCache.set(libraryCacheKey, res);
          setRawLibrary(res);
        }
      })
      .catch(() => {
        /* ignore */
      })
      .finally(() => {
        if (!cancelled) setLibraryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, activeTab, drill.kind, activePmName, slug, machine, libraryCacheKey, ledgerTick]);

  // Fetch Memory index when viewing Memory tab
  useEffect(() => {
    if (!open || activeTab !== 'memory' || drill.kind !== 'index' || !libraryCacheKey) return;
    let cancelled = false;
    const switched = lastMemoryKeyRef.current !== libraryCacheKey;
    if (switched) {
      lastMemoryKeyRef.current = libraryCacheKey;
      const cached = mobileMemoryCache.get(libraryCacheKey);
      setRawMemory(cached ?? null);
      setMemoryLoading(cached === undefined);
    } else if (!mobileMemoryCache.has(libraryCacheKey)) {
      setMemoryLoading(true);
    }
    void tauriBridge
      .pmProjectQuery('memory', [slug], machine)
      .then((res) => {
        if (!cancelled) {
          mobileMemoryCache.set(libraryCacheKey, res);
          setRawMemory(res);
        }
      })
      .catch(() => {
        /* ignore */
      })
      .finally(() => {
        if (!cancelled) setMemoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, activeTab, drill.kind, activePmName, slug, machine, libraryCacheKey, ledgerTick]);

  const inspectedTaskId =
    drill.kind === 'thread' || drill.kind === 'diff'
      ? drill.taskId
      : exitingDetail?.kind === 'thread'
        ? exitingDetail.taskId
        : '';

  const liveInspectedTask: FoldedTaskRecord | null = useMemo(() => {
    if (!inspectedTaskId) return null;
    const tid = inspectedTaskId;
    return (
      mergedState.tasks.find(
        (tk) =>
          (!machine || !tk.machine || tk.machine === machine) &&
          (tk.id === tid ||
            tk.sourceId === tid ||
            (machine ? tk.id === `${machine}/${tid}` : false) ||
            tk.id.endsWith(`/${tid}`)),
      ) ??
      mergedState.tasks.find(
        (tk) => tk.id === tid || tk.sourceId === tid || tk.id.endsWith(`/${tid}`),
      ) ??
      null
    );
  }, [inspectedTaskId, mergedState.tasks, machine]);

  const inspectedTask: FoldedTaskRecord | null = liveInspectedTask ?? fetchedTask;

  const inspectedSourceTaskId = useMemo(() => {
    if (!inspectedTaskId) return '';
    return resolveMobileSourceTaskId(
      inspectedTask,
      inspectedTaskId,
      inspectedTask?.machine || machine,
    );
  }, [inspectedTaskId, inspectedTask, machine]);

  const effectiveTaskMachine = inspectedTask?.machine || machine || null;

  const activeThreadTaskId = drill.kind === 'thread' || drill.kind === 'diff' ? drill.taskId : '';
  const prevThreadTaskIdRef = useRef<string>('');
  useEffect(() => {
    if (!open) {
      prevThreadTaskIdRef.current = '';
      setAgentKey('');
      setAgentMemory(null);
      return;
    }
    if (activeThreadTaskId && activeThreadTaskId !== prevThreadTaskIdRef.current) {
      prevThreadTaskIdRef.current = activeThreadTaskId;
      setAgentKey('');
      setAgentMemory(null);
      setSessionSource('transcript');
      setWorkerSendError('');
      setWorkerSentFlash(false);
      setInterruptAgentError('');
      setAnsweredWorkerChoices({});
      setSubmittingWorkerQuestionKey(null);
      setWorkerQuestionErrors({});
      setFetchedTask(null);
    }
  }, [open, activeThreadTaskId]);

  useEffect(() => {
    if (
      !open ||
      (drill.kind !== 'thread' && drill.kind !== 'diff') ||
      liveInspectedTask ||
      !slug ||
      !inspectedSourceTaskId
    ) {
      return;
    }
    let cancelled = false;
    void tauriBridge
      .pmProjectQuery<{ tasks?: TaskRecord[] }>(
        'tasks',
        [slug, '--status', 'all', '--q', inspectedSourceTaskId, '--limit', '10'],
        effectiveTaskMachine,
      )
      .then((res) => {
        if (cancelled || !Array.isArray(res?.tasks)) return;
        const hit = res.tasks.find(
          (x) => x.id === inspectedSourceTaskId || x.sourceId === inspectedSourceTaskId,
        );
        if (hit) {
          setFetchedTask({
            ...hit,
            machine: effectiveTaskMachine || '',
            sourceId: hit.id,
            id: effectiveTaskMachine ? `${effectiveTaskMachine}/${hit.id}` : hit.id,
          });
        }
      })
      .catch(() => {
        /* ignore */
      });
    return () => {
      cancelled = true;
    };
  }, [open, drill.kind, liveInspectedTask, slug, inspectedSourceTaskId, effectiveTaskMachine]);

  const workerTerm = useMemo(() => {
    if (!inspectedTaskId) return undefined;
    const lookupRecord = inspectedTask
      ? { ...inspectedTask, type: 'task' as const }
      : {
          type: 'task' as const,
          id: inspectedTaskId,
          sourceId: inspectedSourceTaskId,
          machine: effectiveTaskMachine ?? undefined,
        };
    return terminalFor(lookupRecord, terminals, effectiveTaskMachine ?? undefined);
  }, [inspectedTaskId, inspectedTask, inspectedSourceTaskId, terminals, effectiveTaskMachine]);

  // If the inspected task resolves asynchronously (e.g. archived task lookup) and the user hasn't
  // manually switched sub-tabs, align the active sub-tab with conversation support (proposed -> log).
  useEffect(() => {
    if (!open || drill.kind !== 'thread' || userPickedSubTabRef.current || !inspectedTask) {
      return;
    }
    const desired: 'session' | 'log' = supportsThreadConversation(inspectedTask, workerTerm, {
      pmPane: activePm?.terminal || activePm?.pane,
      terminals,
      machine: effectiveTaskMachine,
    })
      ? 'session'
      : 'log';
    if (threadSubTab !== desired) {
      setSubTabDir('none');
      setThreadSubTab(desired);
    }
  }, [
    open,
    drill.kind,
    inspectedTask,
    workerTerm,
    threadSubTab,
    activePm?.terminal,
    activePm?.pane,
    terminals,
    effectiveTaskMachine,
  ]);

  const workerTermAddress = useMemo(
    () =>
      workerTerm?.address
        ? qualifyMobileTerminalAddress(effectiveTaskMachine, workerTerm.address)
        : '',
    [workerTerm?.address, effectiveTaskMachine],
  );

  const logTaskKey =
    drill.kind === 'thread' && inspectedSourceTaskId
      ? `${effectiveTaskMachine || 'local'}::${inspectedSourceTaskId}`
      : '';

  // Fetch Thread Log & Session when inspecting a Thread (retains existing entries on refresh — zero flicker)
  const reloadThreadLog = useCallback(async () => {
    if (!inspectedSourceTaskId || !logTaskKey) return;
    const targetKey = logTaskKey;
    const seq = ++logFetchSeqRef.current;
    try {
      const res = await tauriBridge.pmProjectQuery<{ entries?: ThreadLogEntryItem[] }>(
        'log',
        [inspectedSourceTaskId, '--limit', '50'],
        effectiveTaskMachine,
      );
      if (seq !== logFetchSeqRef.current) return;
      if (Array.isArray(res?.entries)) {
        const nextEntries = res.entries;
        mobileThreadLogCache.set(targetKey, nextEntries);
        setLogEntries((prev) =>
          threadLogSignature(prev) === threadLogSignature(nextEntries) ? prev : nextEntries,
        );
      }
    } catch {
      /* fallback to task.log */
    }
  }, [inspectedSourceTaskId, effectiveTaskMachine, logTaskKey]);

  useEffect(() => {
    if (!open || drill.kind !== 'thread' || !logTaskKey) return;
    if (lastLogTaskKeyRef.current !== logTaskKey) {
      lastLogTaskKeyRef.current = logTaskKey;
      setLogEntries(mobileThreadLogCache.get(logTaskKey) ?? []);
    }
    void reloadThreadLog();
  }, [open, drill.kind, logTaskKey, reloadThreadLog, ledgerTick]);

  // Track step/substep state transitions to `'done'` so newly completed items play a single-shot micro-pop
  const inspectedSteps = useMemo(
    () => (inspectedTask ? parseTaskSteps(inspectedTask, lang) : null),
    [inspectedTask, lang],
  );
  useEffect(() => {
    if (!open || drill.kind !== 'thread' || !logTaskKey || !inspectedSteps) return;
    const nextStates: Record<string, string> = {};
    for (const st of inspectedSteps.steps) {
      nextStates[`s:${st.index}`] = st.state;
      for (const sub of st.substeps ?? []) {
        nextStates[`sub:${st.index}:${sub.index}`] = sub.state;
      }
    }
    const prev = prevStepStatesRef.current;
    if (prev.taskKey !== logTaskKey) {
      prevStepStatesRef.current = { taskKey: logTaskKey, states: nextStates };
      setJustCompletedSteps({});
      setCollapsedSubsteps({});
      return;
    }
    const newlyDone: string[] = [];
    for (const [k, state] of Object.entries(nextStates)) {
      if (state === 'done' && prev.states[k] && prev.states[k] !== 'done') {
        newlyDone.push(k);
      }
    }
    prevStepStatesRef.current = { taskKey: logTaskKey, states: nextStates };
    if (newlyDone.length > 0) {
      setJustCompletedSteps((cur) => {
        const updated = { ...cur };
        for (const k of newlyDone) updated[k] = true;
        return updated;
      });
    }
  }, [open, drill.kind, logTaskKey, inspectedSteps]);

  const foldedTask = useMemo(() => inspectedTask
    ? foldReviews(mergedState.tasks).find(task => task.id === inspectedTask.id) ?? inspectedTask
    : null, [mergedState.tasks, inspectedTask]);
  const [agentKey, setAgentKey] = useState('');
  const [agentMemory, setAgentMemory] = useState<SelectedThreadAgentMemory | null>(null);
  const [sessionSource, setSessionSource] = useState<ThreadSessionSource>('transcript');

  const agentSelection = useMemo(
    () =>
      resolveThreadAgentSelection({
        task: foldedTask,
        sourceTaskId: inspectedSourceTaskId,
        workerTerm,
        terminals,
        pmPane: activePm?.terminal || activePm?.pane,
        pmHelpers: activePm?.helpers,
        lang,
        machine: effectiveTaskMachine,
        selectedAgentKey: agentKey,
        selectedAgentMemory: agentMemory,
      }),
    [
      foldedTask,
      inspectedSourceTaskId,
      workerTerm,
      terminals,
      activePm?.terminal,
      activePm?.pane,
      activePm?.helpers,
      lang,
      effectiveTaskMachine,
      agentKey,
      agentMemory,
    ],
  );
  const inspectedAgents = agentSelection.visibleAgents;
  const agent = agentSelection.selectedAgent;
  const sessionKey = agent
    ? JSON.stringify([logTaskKey, agentSelection.cacheKey])
    : logTaskKey;
  const agentSelectionRef = useRef(agentSelection);
  agentSelectionRef.current = agentSelection;

  // Target terminal for the CURRENTLY selected agent (Worker OR Reviewer OR Helper) — never hardcoded to main Worker!
  const activeTargetTerminalAddress = useMemo(() => {
    const rawAddr = agent ? agentSelection.terminalAddress : workerTerm?.address || agentSelection.terminalAddress;
    if (!rawAddr) return '';
    return qualifyMobileTerminalAddress(effectiveTaskMachine, rawAddr) || '';
  }, [agent, agentSelection.terminalAddress, workerTerm?.address, effectiveTaskMachine]);

  const activeTargetTerm = useMemo<HcTerminal | undefined>(() => {
    if (!agent) return workerTerm;
    if (!activeTargetTerminalAddress) return undefined;
    const cleanTarget = activeTargetTerminalAddress.replace(/^hc:/, '').trim();
    return terminals.find((tm) => {
      const qual = qualifyMobileTerminalAddress(effectiveTaskMachine, tm.address);
      return qual === activeTargetTerminalAddress || tm.address === cleanTarget;
    });
  }, [agent, workerTerm, activeTargetTerminalAddress, terminals, effectiveTaskMachine]);

  const activeAgentIsLive = Boolean(
    activeTargetTerminalAddress &&
      (activeTargetTerm ? activeTargetTerm.state === 'live' : agentSelection.isLive),
  );
  const activeAgentIsWorking = Boolean(
    activeAgentIsLive &&
      (activeTargetTerm
        ? terminalLiveStatus(activeTargetTerm) === 'working'
        : agent?.status === 'working' || (!agent && inspectedTask?.status === 'in_progress')),
  );

  const reloadThreadSession = useCallback(
    async (opts?: { silent?: boolean; skipIfInflight?: boolean }) => {
      const sel = agentSelectionRef.current;
      if (!logTaskKey) return;
      if (sel.mode !== 'helper' && !sel.sessionTaskId) return;
      const targetKey = sessionKey;
      if (sel.mode === 'worker' && sel.skipSessionQuery) {
        sessionFetchSeqRef.current += 1;
        lastSessionTaskKeyRef.current = targetKey;
        sessionInflightKeyRef.current = null;
        mobileThreadSessionCache.delete(targetKey);
        setSessionRaw([]);
        setSessionFromByte(0);
        setSessionHasEarlier(false);
        setSessionEarlierCount(0);
        setSessionSource('transcript');
        setSessionEmptyReason('not-dispatched');
        setSessionError('');
        setSessionLoading(false);
        return;
      }
      if (opts?.skipIfInflight && sessionInflightKeyRef.current === targetKey) {
        return;
      }
      const seq = ++sessionFetchSeqRef.current;
      sessionInflightKeyRef.current = targetKey;
      const switchedTask = lastSessionTaskKeyRef.current !== targetKey;
      if (switchedTask) {
        lastSessionTaskKeyRef.current = targetKey;
        const cached = mobileThreadSessionCache.get(targetKey);
        setSessionRaw(cached?.items ?? []);
        setSessionFromByte(cached?.from ?? 0);
        setSessionHasEarlier(cached?.earlier ?? false);
        setSessionEarlierCount(cached?.earlierLoadedCount ?? 0);
        setSessionSource(
          cached?.source ?? (sel.mode === 'helper' ? 'terminal' : 'transcript'),
        );
        setSessionEmptyReason(undefined);
        setSessionError('');
        setSessionLoading(!cached);
      } else if (!opts?.silent && !mobileThreadSessionCache.has(targetKey)) {
        setSessionLoading(true);
        setSessionError('');
      }

      try {
        const loaded = await loadThreadAgentSession(tauriBridge, sel, {
          machine: effectiveTaskMachine,
          projectSlug: slug || null,
          repo: activePm?.repo || null,
          limit: 80,
        });
        if (seq !== sessionFetchSeqRef.current) return;
        const existingCached = mobileThreadSessionCache.get(targetKey);
        const keepEarlier =
          !isTerminalSessionSource(loaded.source) &&
          (existingCached?.earlierLoadedCount ?? 0) > 0 &&
          (existingCached?.items.length ?? 0) > 0;
        const list = keepEarlier
          ? mergeEarlierAndTailSessionItems(existingCached!.items, loaded.items)
          : loaded.items;
        const nextFrom = keepEarlier
          ? Math.min(existingCached!.from, loaded.from || existingCached!.from)
          : loaded.from;
        const nextEarlier = keepEarlier ? existingCached!.earlier : loaded.earlier;
        const nextEarlierCount = keepEarlier ? existingCached!.earlierLoadedCount : 0;

        if (loaded.emptyReason === 'not-dispatched') {
          mobileThreadSessionCache.delete(targetKey);
        } else if (list.length > 0 || !mobileThreadSessionCache.has(targetKey)) {
          mobileThreadSessionCache.set(targetKey, {
            items: list,
            source: loaded.source,
            from: nextFrom,
            earlier: nextEarlier,
            earlierLoadedCount: nextEarlierCount,
          });
        }
        setSessionError('');
        setSessionEmptyReason(loaded.emptyReason);
        setSessionSource(loaded.source);
        setSessionFromByte(nextFrom);
        setSessionHasEarlier(nextEarlier);
        setSessionEarlierCount(nextEarlierCount);
        const isTerminalStream = isTerminalSessionSource(loaded.source);
        setSessionRaw((prev) =>
          !isTerminalStream && threadSessionSignature(prev) === threadSessionSignature(list)
            ? prev
            : list,
        );
      } catch (err) {
        if (seq !== sessionFetchSeqRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        const fallbackErr =
          sel.mode === 'helper'
            ? zh
              ? 'Helper 输出读取失败'
              : 'Failed to load helper output'
            : zh
              ? '会话转写读取失败'
              : 'Failed to load worker session';
        setSessionEmptyReason(undefined);
        setSessionError(msg || fallbackErr);
        if (!mobileThreadSessionCache.has(targetKey)) {
          setSessionRaw([]);
        }
      } finally {
        if (seq === sessionFetchSeqRef.current) {
          if (sessionInflightKeyRef.current === targetKey) {
            sessionInflightKeyRef.current = null;
          }
          setSessionLoading(false);
        }
      }
    },
    [
      sessionKey,
      agentSelection.mode,
      agentSelection.sessionTaskId,
      agentSelection.terminalAddress,
      agentSelection.isProposedWithoutPane,
      agentSelection.isProposedTask,
      agentSelection.skipSessionQuery,
      effectiveTaskMachine,
      slug,
      activePm?.repo,
      logTaskKey,
      zh,
    ],
  );

  const handleLoadEarlierThreadSession = useCallback(async () => {
    const sel = agentSelectionRef.current;
    if (!logTaskKey || !sessionHasEarlier || sessionLoadingEarlier || sessionFromByte <= 0) {
      return;
    }
    const targetKey = sessionKey;
    const seq = sessionFetchSeqRef.current;
    setSessionLoadingEarlier(true);
    try {
      const loaded = await loadThreadAgentSession(tauriBridge, sel, {
        machine: effectiveTaskMachine,
        projectSlug: slug || null,
        repo: activePm?.repo || null,
        beforeByte: sessionFromByte,
        limit: 80,
      });
      if (seq !== sessionFetchSeqRef.current || lastSessionTaskKeyRef.current !== targetKey) {
        return;
      }
      const prevItems = mobileThreadSessionCache.get(targetKey)?.items ?? sessionRaw;
      const merged = mergeEarlierAndTailSessionItems(loaded.items, prevItems);
      const nextFrom = loaded.from > 0 && loaded.from < sessionFromByte ? loaded.from : sessionFromByte;
      const nextEarlier = Boolean(loaded.earlier) && loaded.items.length > 0 && nextFrom < sessionFromByte;
      const nextCount = sessionEarlierCount + 1;
      mobileThreadSessionCache.set(targetKey, {
        items: merged,
        source: loaded.source,
        from: nextFrom,
        earlier: nextEarlier,
        earlierLoadedCount: nextCount,
      });
      setSessionRaw(merged);
      setSessionFromByte(nextFrom);
      setSessionHasEarlier(nextEarlier);
      setSessionEarlierCount(nextCount);
    } catch {
      /* keep existing window */
    } finally {
      setSessionLoadingEarlier(false);
    }
  }, [
    logTaskKey,
    sessionHasEarlier,
    sessionLoadingEarlier,
    sessionFromByte,
    sessionKey,
    effectiveTaskMachine,
    slug,
    activePm?.repo,
    sessionRaw,
    sessionEarlierCount,
  ]);

  // Refresh Thread Session on open, task switch, subtab switch, AND `ledgerTick`
  useEffect(() => {
    if (!open || drill.kind !== 'thread' || threadSubTab !== 'session' || !logTaskKey) {
      return;
    }
    const isSameTask = lastSessionTaskKeyRef.current === sessionKey;
    void reloadThreadSession({ silent: isSameTask });
    return () => { sessionFetchSeqRef.current++; sessionInflightKeyRef.current = null; };
  }, [open, drill.kind, threadSubTab, logTaskKey, sessionKey, reloadThreadSession, ledgerTick]);

  // Auto-poll Conversation tab ONLY for live/active threads or active selected helper/reviewer (visibility-aware)
  const isThreadLiveForSession = Boolean(
    agentSelection.isLive ||
      workerTerm?.state === 'live' ||
      (inspectedTask &&
        !isClosedTask(inspectedTask) &&
        !inspectedTask.offline &&
        !disconnected(inspectedTask) &&
        (inspectedTask.status === 'in_progress' ||
          inspectedTask.status === 'review' ||
          inspectedTask.status === 'blocked')),
  );
  useEffect(() => {
    if (
      !open ||
      drill.kind !== 'thread' ||
      threadSubTab !== 'session' ||
      !logTaskKey ||
      !isThreadLiveForSession
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void reloadThreadSession({ silent: true, skipIfInflight: true });
    }, 4000);
    return () => window.clearInterval(timer);
  }, [open, drill.kind, threadSubTab, logTaskKey, isThreadLiveForSession, reloadThreadSession]);

  const sendToActiveThreadTarget = useCallback(
    async (
      rawText: string,
      attachPaths: string[],
      existingPendingId?: string,
    ): Promise<boolean> => {
      const targetAddr = activeTargetTerminalAddress;
      const cleanText = rawText.trim();
      const wireText =
        attachPaths.length > 0
          ? `${cleanText}${cleanText ? '\n\n' : ''}[Attachments]\n${attachPaths.map((p) => `- ${p}`).join('\n')}`
          : cleanText;
      if (!wireText || !targetAddr || !sessionKey) return false;

      const targetSessionKey = sessionKey;
      const now = Date.now();
      const pendingId = existingPendingId || makeClientMsgId(now, threadPendingSeqRef.current++);
      const pendingEntry: ThreadPendingMessage = {
        id: pendingId,
        clientMsgId: pendingId,
        rawText: cleanText || (attachPaths.length > 0 ? '[Attachments]' : ''),
        wireText,
        files: attachPaths,
        attachmentsUploaded: true,
        status: 'sending',
        sentAt: now,
        priorSameTextCount: 0,
      };

      setWorkerSendError('');
      setThreadPendingByKey((prev) => {
        const cur = prev[targetSessionKey] ?? [];
        return {
          ...prev,
          [targetSessionKey]: [...cur.filter((m) => m.id !== pendingId), pendingEntry],
        };
      });

      try {
        const res = await tauriBridge.hcSend(targetAddr, wireText);
        if (res.code !== 0) {
          throw new Error((res.stderr || res.stdout || `hc send failed (${res.code})`).trim());
        }
        setThreadPendingByKey((prev) => {
          const cur = prev[targetSessionKey] ?? [];
          return {
            ...prev,
            [targetSessionKey]: cur.map((m) =>
              m.id === pendingId ? { ...m, status: 'sent' as const, error: undefined } : m,
            ),
          };
        });
        setWorkerSentFlash(true);
        window.setTimeout(() => setWorkerSentFlash(false), 1600);
        void refreshTerminals();
        void reloadThreadLog();
        if (threadSubTab === 'session') {
          void reloadThreadSession({ silent: true });
        }
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setWorkerSendError(msg);
        setThreadPendingByKey((prev) => {
          const cur = prev[targetSessionKey] ?? [];
          return {
            ...prev,
            [targetSessionKey]: cur.map((m) =>
              m.id === pendingId ? { ...m, status: 'failed' as const, error: msg } : m,
            ),
          };
        });
        return false;
      }
    },
    [
      activeTargetTerminalAddress,
      sessionKey,
      refreshTerminals,
      reloadThreadLog,
      threadSubTab,
      reloadThreadSession,
    ],
  );

  const handleThreadComposerSubmit = useCallback(
    async (payload: MobileComposerSubmitPayload, onPending: () => void): Promise<boolean> => {
      onPending();
      const attachPaths = payload.attachments.map((a) => a.path);
      return sendToActiveThreadTarget(payload.text, attachPaths);
    },
    [sendToActiveThreadTarget],
  );

  const handleRetryThreadPending = useCallback(
    (turn: MobileTranscriptUserTurn) => {
      const pId = turn.pendingId;
      if (!pId || !sessionKey) return;
      const found = (threadPendingByKey[sessionKey] ?? []).find((m) => m.id === pId);
      if (!found) return;
      void sendToActiveThreadTarget(found.rawText, found.files, found.id);
    },
    [sessionKey, threadPendingByKey, sendToActiveThreadTarget],
  );

  const handleDismissThreadPending = useCallback(
    (turn: MobileTranscriptUserTurn) => {
      const pId = turn.pendingId;
      if (!pId || !sessionKey) return;
      setThreadPendingByKey((prev) => {
        const cur = prev[sessionKey] ?? [];
        return {
          ...prev,
          [sessionKey]: cur.filter((m) => m.id !== pId),
        };
      });
    },
    [sessionKey],
  );

  // Stop ONLY the currently selected Agent (Worker / Reviewer / Helper) — fixes P0-3!
  const handleInterruptActiveAgent = useCallback(async () => {
    const targetAddr = activeTargetTerminalAddress;
    if (!targetAddr || interruptingAgent) return;
    setInterruptingAgent(true);
    setInterruptAgentError('');
    try {
      const res = await tauriBridge.hcInterrupt(targetAddr);
      if (res.code !== 0) {
        const msg = (res.stderr || res.stdout || `exit ${res.code}`).trim();
        setInterruptAgentError(msg);
      } else {
        void refreshTerminals();
        void reloadThreadSession({ silent: true });
      }
    } catch (err) {
      setInterruptAgentError(err instanceof Error ? err.message : String(err));
    } finally {
      setInterruptingAgent(false);
    }
  }, [activeTargetTerminalAddress, interruptingAgent, refreshTerminals, reloadThreadSession]);

  const submitMobileWorkerQuestion = useCallback(
    async (question: QuestionCardPart, answers: QuestionAnswerItem[], fallbackText: string) => {
      const targetAddr = activeTargetTerminalAddress || workerTermAddress;
      if (!targetAddr || !answers.length) return;
      const qKey = question.key;
      setSubmittingWorkerQuestionKey(qKey);
      setWorkerQuestionErrors((prev) => {
        if (!prev[qKey]) return prev;
        const next = { ...prev };
        delete next[qKey];
        return next;
      });
      try {
        const res = await tauriBridge.hcAnswerQuestion({
          terminal: targetAddr,
          machine: effectiveTaskMachine || null,
          answers,
          fallbackText,
        });
        if (!res.ok) {
          throw new Error(res.error || (zh ? '问题卡作答失败' : 'Failed to answer question'));
        }
        if (!res.menuStillOpen) {
          const isSingleOptionPick =
            answers.length === 1 &&
            (answers[0]?.optionIndices?.length ?? 0) === 1 &&
            !answers[0]?.customText?.trim();
          const chosenIdx = isSingleOptionPick ? answers[0]!.optionIndices![0] : -1;
          setAnsweredWorkerChoices((prev) => ({
            ...prev,
            [qKey]: {
              chosen: chosenIdx,
              text: fallbackText,
            },
          }));
        }
        void refreshTerminals();
        void reloadThreadLog();
        if (threadSubTab === 'session') {
          void reloadThreadSession({ silent: true });
          window.setTimeout(() => {
            void reloadThreadSession({ silent: true });
          }, 600);
        }
      } catch (err) {
        const errMsg = formatHcErrorMessage(
          err,
          zh ? '问题卡作答失败' : 'Failed to answer question',
        );
        setAnsweredWorkerChoices((prev) => {
          if (!prev[qKey]) return prev;
          const next = { ...prev };
          delete next[qKey];
          return next;
        });
        setWorkerQuestionErrors((prev) => ({ ...prev, [qKey]: errMsg }));
      } finally {
        setSubmittingWorkerQuestionKey((cur) => (cur === qKey ? null : cur));
      }
    },
    [
      activeTargetTerminalAddress,
      workerTermAddress,
      effectiveTaskMachine,
      zh,
      refreshTerminals,
      reloadThreadLog,
      threadSubTab,
      reloadThreadSession,
    ],
  );

  const handleAnswerMobileWorkerQuestion = useCallback(
    (question: QuestionCardPart, option: string, optionIndex: number) => {
      void submitMobileWorkerQuestion(
        question,
        [
          {
            questionIndex: resolveQuestionStepIndex(question, 0),
            questionText: question.text || question.title,
            optionIndices: [optionIndex],
            optionLabels: [option],
            multiSelect: Boolean(question.multiSelect),
          },
        ],
        option,
      );
    },
    [submitMobileWorkerQuestion],
  );

  const handleSubmitMobileWorkerQuestionAnswers = useCallback(
    (question: QuestionCardPart, answers: QuestionSubmissionItem[]) => {
      if (!answers.length) return;
      const wireAnswers: QuestionAnswerItem[] = answers.map((a) => ({
        questionIndex: a.questionIndex,
        questionText: a.questionText,
        optionIndices: a.optionIndices,
        optionLabels: a.optionLabels,
        ...(a.customText ? { customText: a.customText } : {}),
        multiSelect: Boolean(a.multiSelect),
      }));
      const summary = formatQuestionAnswersSummary(wireAnswers) || question.title;
      void submitMobileWorkerQuestion(question, wireAnswers, summary);
    },
    [submitMobileWorkerQuestion],
  );

  const normalizedDrillDoc =
    drill.kind === 'doc' ? normalizeDocLocation(drill.root, drill.path) : null;
  const docRoot = normalizedDrillDoc?.root ?? '';
  const docPath = normalizedDrillDoc?.path ?? '';
  const isDocImage = Boolean(docPath && isImagePath(docPath));
  const docKey =
    drill.kind === 'doc' && activePmName && slug && docPath
      ? JSON.stringify([projectChats.hostId, machine, slug, docRoot, docPath])
      : '';
  const activePmRepo = activePm?.repo ?? '';
  const activePmFolders = activePm?.folders;
  const activePmConversation = activePm?.conversation;
  const activePmWorktrees = activePm?.worktrees;
  const ledgerHomeForDoc = machine ? '' : (mergedState.home || bootstrap?.ledgerHome || '');
  const effectiveLedgerHome = useMemo(
    () =>
      resolveEffectiveLedgerHome({
        machine,
        mergedHome: mergedState.home,
        bootstrapHome: bootstrap?.ledgerHome,
        conversationPath: activePmConversation,
      }),
    [machine, mergedState.home, bootstrap?.ledgerHome, activePmConversation],
  );

  // Fetch Document / Memory / Image content when in `doc` drill view
  useEffect(() => {
    if (!open || drill.kind !== 'doc' || !docKey) return;
    let cancelled = false;
    const seq = ++docFetchSeqRef.current;
    const switchedDoc = lastDocKeyRef.current !== docKey;
    const repoCtx = {
      repo: activePmRepo,
      folders: activePmFolders,
      ledgerHome: ledgerHomeForDoc || undefined,
      slug,
      conversation: activePmConversation,
      worktrees: activePmWorktrees,
      machine: machine ?? undefined,
    };

    if (isDocImage) {
      if (switchedDoc) {
        lastDocKeyRef.current = docKey;
        setDocError('');
        setDocContent('');
        const cachedImg = mobileDocImageCache.get(docKey);
        if (cachedImg) {
          setDocImageUrl(cachedImg.dataUrl);
          setDocImageDiskPath(cachedImg.diskPath);
          setDocImageBytes(cachedImg.bytes);
          setDocLoading(false);
        } else {
          setDocImageUrl('');
          setDocImageDiskPath('');
          setDocImageBytes(0);
          setDocLoading(true);
        }
      } else if (!mobileDocImageCache.has(docKey)) {
        setDocLoading(true);
      }

      void (async () => {
        try {
          const diskPath = resolveDocTabImageDiskPath({
            effectiveRoot: docRoot,
            docPath,
            slug,
            ledgerHome: effectiveLedgerHome,
            activePmRepo,
            repoCtx,
          });
          if (!diskPath) {
            if (!cancelled && seq === docFetchSeqRef.current) {
              setDocError(
                zh
                  ? '无法解析安全的图片路径（路径无效或项目未关联工作区目录）'
                  : 'Could not resolve a safe image path (invalid path or no workspace folder linked).',
              );
            }
            return;
          }
          const res = await tauriBridge.readLocalFileBase64(diskPath, machine);
          if (cancelled || seq !== docFetchSeqRef.current) return;
          if (res?.dataBase64) {
            const dataUrl = `data:${res.mime || 'image/png'};base64,${res.dataBase64}`;
            const bytes = Number(res.bytes) || 0;
            mobileDocImageCache.set(docKey, { dataUrl, diskPath, bytes });
            setDocImageUrl(dataUrl);
            setDocImageDiskPath(diskPath);
            setDocImageBytes(bytes);
            setDocError('');
          } else if (!mobileDocImageCache.has(docKey)) {
            setDocError(zh ? '无法读取图片内容' : 'Could not read image data.');
          }
        } catch (err) {
          if (!cancelled && seq === docFetchSeqRef.current && !mobileDocImageCache.has(docKey)) {
            setDocError(err instanceof Error ? err.message : String(err));
          }
        } finally {
          if (!cancelled && seq === docFetchSeqRef.current) setDocLoading(false);
        }
      })();
      return () => {
        cancelled = true;
      };
    }

    if (switchedDoc) {
      lastDocKeyRef.current = docKey;
      setDocError('');
      setDocImageUrl('');
      setDocImageDiskPath('');
      setDocImageBytes(0);
      const cached = mobileDocContentCache.get(docKey);
      if (cached !== undefined) {
        setDocContent(cached);
        setDocLoading(false);
      } else {
        setDocContent('');
        setDocLoading(true);
      }
    } else if (!mobileDocContentCache.has(docKey)) {
      setDocLoading(true);
    }

    const readTextFromDiskFallback = async (): Promise<boolean> => {
      if (typeof tauriBridge.readLocalFileBase64 !== 'function') return false;
      const diskPath =
        docRoot === 'memory' || docRoot === 'personal'
          ? resolveDocTabImageDiskPath({
              effectiveRoot: docRoot,
              docPath,
              slug,
              ledgerHome: effectiveLedgerHome,
              activePmRepo,
              repoCtx,
            })
          : docRoot === 'repo' && !isSensitiveRepoFallbackPath(docPath)
            ? resolveRepoDiskPath(docPath, repoCtx)
            : null;
      if (!diskPath) return false;
      try {
        const rawFile = await tauriBridge.readLocalFileBase64(diskPath, machine, DOC_MAX_BYTES);
        if (cancelled || seq !== docFetchSeqRef.current) return true;
        if (rawFile?.dataBase64) {
          const decoded = decodeBase64Utf8(rawFile.dataBase64);
          if (decoded !== null) {
            mobileDocContentCache.set(docKey, decoded);
            setDocContent((prev) => (prev === decoded ? prev : decoded));
            setDocError('');
            return true;
          }
        }
      } catch {
        /* fall through */
      }
      return false;
    };

    void (async () => {
      try {
        if (docRoot === 'local') {
          const diskPath = resolveSafeLocalDiskPath(docPath);
          if (!diskPath) {
            if (!cancelled && seq === docFetchSeqRef.current) {
              setDocError(
                zh
                  ? '安全策略禁止读取该路径（无效路径或敏感文件）'
                  : 'Access denied: cannot read this path (invalid or sensitive file).',
              );
            }
            return;
          }
          if (typeof tauriBridge.readLocalFileBase64 !== 'function') {
            if (!cancelled && seq === docFetchSeqRef.current) {
              setDocError(zh ? '当前环境不支持直接读取文件' : 'Local file reading is unavailable.');
            }
            return;
          }
          const rawFile = await tauriBridge.readLocalFileBase64(diskPath, machine, DOC_MAX_BYTES);
          if (cancelled || seq !== docFetchSeqRef.current) return;
          if (!rawFile?.dataBase64) {
            if (!mobileDocContentCache.has(docKey)) {
              setDocError(zh ? '无法读取文件内容' : 'Could not read file content.');
            }
            return;
          }
          const decoded = decodeBase64Utf8(rawFile.dataBase64);
          if (decoded === null) {
            if (!mobileDocContentCache.has(docKey)) {
              setDocError(
                zh
                  ? '该文件为二进制文件，无法在面板内直接预览文本内容'
                  : 'Binary file cannot be previewed as text.',
              );
            }
            return;
          }
          mobileDocContentCache.set(docKey, decoded);
          setDocContent((prev) => (prev === decoded ? prev : decoded));
          setDocError('');
          return;
        }

        // `pm.py project file` intentionally excludes `MEMORY.md` index files, so read
        // `<ledgerHome>/projects/<slug>/memory/MEMORY.md` (or `<ledgerHome>/memory/MEMORY.md`)
        // via the contained `readLocalFileBase64` bridge first.
        if ((docRoot === 'memory' || docRoot === 'personal') && docPath === 'MEMORY.md') {
          const loadedFromDisk = await readTextFromDiskFallback();
          if (loadedFromDisk) return;
        }

        const res = await tauriBridge.pmProjectQuery<{ text?: string } | string>(
          'file',
          ['--root', docRoot, '--', slug, docPath],
          machine,
        );
        if (cancelled || seq !== docFetchSeqRef.current) return;
        const txt = typeof res === 'string' ? res : String(res?.text ?? '');
        mobileDocContentCache.set(docKey, txt);
        setDocContent((prev) => (prev === txt ? prev : txt));
        setDocError('');
      } catch (err) {
        if (cancelled || seq !== docFetchSeqRef.current) return;
        // Controlled fallback for memory index / repo docs via strictly contained `readLocalFileBase64`.
        if (await readTextFromDiskFallback()) return;
        if (!cancelled && seq === docFetchSeqRef.current && !mobileDocContentCache.has(docKey)) {
          setDocError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled && seq === docFetchSeqRef.current) setDocLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    open,
    drill.kind,
    docKey,
    docRoot,
    docPath,
    isDocImage,
    slug,
    machine,
    activePmRepo,
    activePmFolders,
    activePmConversation,
    activePmWorktrees,
    ledgerHomeForDoc,
    effectiveLedgerHome,
    zh,
  ]);

  // Attach GPU-composited multi-detent sheet pull-to-dismiss (grabber and header)
  useEffect(() => {
    if (!open && !rendered) return;
    const surfaceEl = surfaceRef.current;
    if (!surfaceEl) return;

    return attachMobileSheetDrag({
      surfaceEl,
      backdropEl: backdropRef.current,
      multiDetent: true,
      getDetent: () => detentRef.current,
      isBlocked: () => edgePopActiveRef.current,
      onDragStart: () => {
        lastSheetDragAtRef.current = Date.now();
        setSheetAnim((cur) => (cur === 'entering' ? 'idle' : cur));
      },
      onExpandFull: () => {
        lastSheetDragAtRef.current = Date.now();
        setDetent('full');
      },
      onCollapseHalf: () => {
        lastSheetDragAtRef.current = Date.now();
        setDetent('half');
      },
      onDismiss: (fromY) => {
        lastSheetDragAtRef.current = Date.now();
        setExitFromY(fromY);
        onCloseRef.current();
      },
    });
  }, [open, rendered]);

  // Interactive Left-Edge Swipe Back inside 3-Level Sheet Stack (Diff -> Thread Detail, Thread/Doc -> Index)
  useEffect(() => {
    if (!open && !rendered) return;
    const viewportEl = navViewportRef.current;
    if (!viewportEl) return;

    const tracker = new VelocityTracker(100);
    let startX = 0;
    let startY = 0;
    let width = 390;
    let lastDx = 0;
    let phase: 'idle' | 'pending' | 'dragging' | 'ignored' = 'idle';
    let activeTopEl: HTMLElement | null = null;
    let activeUnderEl: HTMLElement | null = null;
    let targetDrillKind: 'diff' | 'detail' | null = null;
    let settleTimer: number | null = null;

    const clearSettleTimer = () => {
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
    };

    const clearLayerStyles = (topEl: HTMLElement | null, underEl: HTMLElement | null) => {
      if (topEl) {
        topEl.style.animation = '';
        topEl.style.transition = '';
        topEl.style.transform = '';
      }
      if (underEl) {
        underEl.style.transition = '';
        underEl.style.transform = '';
        underEl.style.opacity = '';
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      const curDrill = drillRef.current;
      if (curDrill.kind === 'index' || e.touches.length !== 1 || hasActiveTextSelection()) {
        phase = 'ignored';
        return;
      }
      if (surfaceRef.current?.dataset.sheetDragging === 'true') {
        phase = 'ignored';
        return;
      }
      const touch = e.touches[0];
      if (!touch) return;

      const rect = viewportEl.getBoundingClientRect();
      const relX = touch.clientX - rect.left;
      if (relX > EDGE_SWIPE_ZONE_PX) {
        phase = 'ignored';
        return;
      }
      if (hasScrollableHorizontalAncestor(e.target, viewportEl, 'edge-back')) {
        phase = 'ignored';
        return;
      }

      const topEl = curDrill.kind === 'diff' ? diffLayerRef.current : detailLayerRef.current;
      const underEl = curDrill.kind === 'diff' ? detailLayerRef.current : indexLayerRef.current;
      if (!topEl || !underEl) {
        phase = 'ignored';
        return;
      }

      clearSettleTimer();
      startX = touch.clientX;
      startY = touch.clientY;
      width = rect.width || window.innerWidth || 390;
      lastDx = 0;
      activeTopEl = topEl;
      activeUnderEl = underEl;
      targetDrillKind = curDrill.kind === 'diff' ? 'diff' : 'detail';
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
        if (hasActiveTextSelection()) {
          phase = 'ignored';
          return;
        }
        if (absX < GESTURE_LOCK_SLOP_PX && absY < GESTURE_LOCK_SLOP_PX) return;
        if (dx > 0 && dx > absY * 1.25) {
          phase = 'dragging';
          edgePopActiveRef.current = true;
          viewportEl.dataset.edgePopping = 'true';
          // Strip any lingering CSS push/pop animation immediately so animation-fill-mode: both
          // can never override the interactive inline transform on the top card.
          if (pushMotionTimerRef.current !== null) {
            window.clearTimeout(pushMotionTimerRef.current);
            pushMotionTimerRef.current = null;
          }
          if (activeTopEl) {
            activeTopEl.classList.remove(
              'm-nav-layer--push-in',
              'm-nav-layer--pop-out',
              'm-nav-layer--animated',
            );
            activeTopEl.style.animation = 'none';
          }
          if (activeUnderEl) {
            activeUnderEl.classList.remove('m-nav-layer--animated');
          }
          setDrillMotion('none');
        } else {
          phase = 'ignored';
          return;
        }
      }

      if (phase === 'dragging' && activeTopEl && activeUnderEl) {
        if (e.cancelable) {
          e.preventDefault();
        }
        const clampedDx = Math.max(0, Math.min(width, dx));
        lastDx = clampedDx;
        const progress = clampedDx / Math.max(240, width);
        tracker.add(touch.clientX, touch.clientY, e.timeStamp || Date.now());

        if (targetDrillKind === 'diff' && diffBackRef.current) return;
        activeTopEl.style.transition = 'none';
        activeTopEl.style.transform = `translate3d(${clampedDx.toFixed(1)}px, 0, 0)`;

        activeUnderEl.style.transition = 'none';
        activeUnderEl.style.transform = `translate3d(${(-24 * (1 - progress)).toFixed(2)}%, 0, 0)`;
        activeUnderEl.style.opacity = String((0.52 + 0.48 * progress).toFixed(3));
      }
    };

    const finishPop = (cancelled: boolean) => {
      const wasDragging = phase === 'dragging';
      const topEl = activeTopEl;
      const underEl = activeUnderEl;
      const popKind = targetDrillKind;
      phase = 'idle';
      activeTopEl = null;
      activeUnderEl = null;
      targetDrillKind = null;

      if (!wasDragging || !topEl || !underEl || !popKind) {
        edgePopActiveRef.current = false;
        delete viewportEl.dataset.edgePopping;
        return;
      }

      const { vx } = tracker.velocity();
      const commit = !cancelled && shouldCommitEdgePop(lastDx, width, vx);
      if (popKind === 'diff' && diffBackRef.current) {
        if (commit) diffBackRef.current();
        clearLayerStyles(topEl, underEl);
        edgePopActiveRef.current = false;
        delete viewportEl.dataset.edgePopping;
        return;
      }
      const reduced = prefersReducedMotion();

      const commitStateNow = () => {
        // Keep `topEl` offscreen until React unmounts it and clear `underEl` in `useLayoutEffect`
        // right when `drill.kind` commits — eliminates the 1-frame snap-back flash.
        edgePopActiveRef.current = false;
        delete viewportEl.dataset.edgePopping;
        clearNavExitTimers();
        setExitingDetail(null);
        setExitingDiffTaskId(null);
        setDrillMotion('none');
        setNavSeq((s) => s + 1);
        const cur = drillRef.current;
        if (popKind === 'diff' && cur.kind === 'diff') {
          setDrill({ kind: 'thread', taskId: cur.taskId });
        } else if (
          popKind === 'detail' &&
          (cur.kind === 'thread' ||
            cur.kind === 'helper' ||
            cur.kind === 'doc' ||
            cur.kind === 'mirror')
        ) {
          setDrill({ kind: 'index' });
        } else {
          clearLayerStyles(topEl, underEl);
        }
      };

      if (commit) {
        if (reduced) {
          commitStateNow();
          return;
        }
        topEl.style.transition = `transform 220ms ${IOS_SPRING_EASE}`;
        topEl.style.transform = 'translate3d(100%, 0, 0)';
        underEl.style.transition = `transform 220ms ${IOS_SPRING_EASE}, opacity 220ms ${IOS_SPRING_EASE}`;
        underEl.style.transform = 'translate3d(0, 0, 0)';
        underEl.style.opacity = '1';
        clearSettleTimer();
        settleTimer = window.setTimeout(() => {
          settleTimer = null;
          commitStateNow();
        }, 230);
        return;
      }

      if (reduced) {
        clearLayerStyles(topEl, underEl);
        edgePopActiveRef.current = false;
        delete viewportEl.dataset.edgePopping;
        return;
      }

      topEl.style.transition = `transform 210ms ${IOS_SPRING_EASE}`;
      topEl.style.transform = 'translate3d(0, 0, 0)';
      underEl.style.transition = `transform 210ms ${IOS_SPRING_EASE}, opacity 210ms ${IOS_SPRING_EASE}`;
      underEl.style.transform = 'translate3d(-24%, 0, 0)';
      underEl.style.opacity = '0.52';
      clearSettleTimer();
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        clearLayerStyles(topEl, underEl);
        edgePopActiveRef.current = false;
        delete viewportEl.dataset.edgePopping;
      }, 220);
    };

    const onTouchEnd = () => finishPop(false);
    const onTouchCancel = () => finishPop(true);

    viewportEl.addEventListener('touchstart', onTouchStart, { passive: true });
    viewportEl.addEventListener('touchmove', onTouchMove, { passive: false });
    viewportEl.addEventListener('touchend', onTouchEnd, { passive: true });
    viewportEl.addEventListener('touchcancel', onTouchCancel, { passive: true });

    return () => {
      clearSettleTimer();
      edgePopActiveRef.current = false;
      delete viewportEl.dataset.edgePopping;
      viewportEl.removeEventListener('touchstart', onTouchStart);
      viewportEl.removeEventListener('touchmove', onTouchMove);
      viewportEl.removeEventListener('touchend', onTouchEnd);
      viewportEl.removeEventListener('touchcancel', onTouchCancel);
    };
  }, [open, rendered, clearNavExitTimers]);

  // Clear residual inline transforms synchronously after React commits a new drill layer
  // so edge-swipe commits transition with zero 1-frame snap-back flash.
  useLayoutEffect(() => {
    if (edgePopActiveRef.current) return;
    for (const el of [indexLayerRef.current, detailLayerRef.current, diffLayerRef.current]) {
      if (!el) continue;
      el.style.animation = '';
      el.style.transition = '';
      el.style.transform = '';
      el.style.opacity = '';
    }
  }, [drill.kind, open]);

  const pushDrill = useCallback(
    (next: DrillView, expandFull = false) => {
      if (
        next.kind === 'thread' ||
        next.kind === 'helper' ||
        next.kind === 'doc' ||
        next.kind === 'mirror'
      ) {
        if (detailExitTimerRef.current !== null) {
          window.clearTimeout(detailExitTimerRef.current);
          detailExitTimerRef.current = null;
        }
        setExitingDetail(null);
      } else if (next.kind === 'diff') {
        if (diffExitTimerRef.current !== null) {
          window.clearTimeout(diffExitTimerRef.current);
          diffExitTimerRef.current = null;
        }
        setExitingDiffTaskId(null);
      }
      if (pushMotionTimerRef.current !== null) {
        window.clearTimeout(pushMotionTimerRef.current);
        pushMotionTimerRef.current = null;
      }
      if (prefersReducedMotion()) {
        setDrillMotion('none');
      } else {
        setDrillMotion('push');
        pushMotionTimerRef.current = window.setTimeout(() => {
          pushMotionTimerRef.current = null;
          setDrillMotion((cur) => (cur === 'push' ? 'none' : cur));
        }, NAV_PUSH_IN_MS + 30);
      }
      setNavSeq((s) => s + 1);
      setDrill(next);
      if (expandFull) {
        setDetent('full');
      }
    },
    [],
  );

  const handleBackDrill = useCallback(() => {
    if (pushMotionTimerRef.current !== null) {
      window.clearTimeout(pushMotionTimerRef.current);
      pushMotionTimerRef.current = null;
    }
    if (drill.kind === 'diff') {
      if (diffBackRef.current?.()) return;
      const poppedTaskId = drill.taskId;
      if (!prefersReducedMotion()) {
        if (diffExitTimerRef.current !== null) {
          window.clearTimeout(diffExitTimerRef.current);
        }
        setExitingDiffTaskId(poppedTaskId);
        diffExitTimerRef.current = window.setTimeout(() => {
          diffExitTimerRef.current = null;
          setExitingDiffTaskId(null);
          setDrillMotion((cur) => (cur === 'pop' ? 'none' : cur));
        }, NAV_POP_EXIT_MS);
      }
      setDrillMotion('pop');
      setNavSeq((s) => s + 1);
      setDrill({ kind: 'thread', taskId: poppedTaskId });
      return;
    }
    if (
      drill.kind === 'thread' ||
      drill.kind === 'helper' ||
      drill.kind === 'doc' ||
      drill.kind === 'mirror'
    ) {
      const poppedDetail: DetailDrill = drill;
      if (!prefersReducedMotion()) {
        if (detailExitTimerRef.current !== null) {
          window.clearTimeout(detailExitTimerRef.current);
        }
        setExitingDetail(poppedDetail);
        detailExitTimerRef.current = window.setTimeout(() => {
          detailExitTimerRef.current = null;
          setExitingDetail(null);
          setDrillMotion((cur) => (cur === 'pop' ? 'none' : cur));
        }, NAV_POP_EXIT_MS);
      }
      setDrillMotion('pop');
      setNavSeq((s) => s + 1);
      setDrill({ kind: 'index' });
    }
  }, [drill]);

  // Register Android / system back handler for 3-level internal stack: diff -> detail -> close sheet
  useEffect(() => {
    if (!onRegisterBackHandler) return;
    if (!open) {
      onRegisterBackHandler(null);
      return;
    }
    onRegisterBackHandler(() => {
      const cur = drillRef.current;
      if (
        cur.kind === 'diff' ||
        cur.kind === 'thread' ||
        cur.kind === 'helper' ||
        cur.kind === 'doc' ||
        cur.kind === 'mirror'
      ) {
        handleBackDrill();
        return true;
      }
      onCloseRef.current();
      return true;
    });
    return () => onRegisterBackHandler(null);
  }, [open, onRegisterBackHandler, handleBackDrill]);

  const handleNavPushAnimationEnd = useCallback((e: React.AnimationEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || e.animationName !== 'm-nav-push-in') return;
    if (pushMotionTimerRef.current !== null) {
      window.clearTimeout(pushMotionTimerRef.current);
      pushMotionTimerRef.current = null;
    }
    setDrillMotion((cur) => (cur === 'push' ? 'none' : cur));
  }, []);

  // Reset finished pagination & search state when switching project
  useEffect(() => {
    setExtraFinished([]);
    setFinishedMore(false);
    setFinishedTotal(null);
    setProbedFinishedProject('');
    setSearchRemoteRows([]);
    setExpandedDoneParents({});
  }, [activePmName]);

  const normalizeQueriedTask = useCallback(
    (tk: TaskRecord): TaskRecord => ({
      ...tk,
      machine: activePmMachine,
      sourceId: tk.sourceId || tk.id,
      sourcePm: tk.pm || activePmSourceName || activePmName,
      id: activePmMachine && !tk.id.startsWith(`${activePmMachine}/`) ? `${activePmMachine}/${tk.id}` : tk.id,
      pm: activePmName,
      ...(tk.parent && activePmMachine && !tk.parent.startsWith(`${activePmMachine}/`)
        ? { parent: `${activePmMachine}/${tk.parent}` }
        : {}),
    }),
    [activePmMachine, activePmName, activePmSourceName],
  );

  const loadFinishedPage = useCallback(
    async (offset: number) => {
      if (!activePmName || !slug) return;
      setLoadingFinished(true);
      try {
        const res = await tauriBridge.pmProjectQuery<{
          tasks?: TaskRecord[];
          total?: number;
          more?: boolean;
        }>(
          'tasks',
          [
            slug,
            '--status',
            'finished',
            '--offset',
            String(offset),
            '--limit',
            String(MOBILE_THREADS_FINISHED_LIMIT),
          ],
          activePmMachine || null,
        );
        if (res && Array.isArray(res.tasks)) {
          const normalized = res.tasks.map(normalizeQueriedTask);
          setExtraFinished((prev) => {
            const byId = new Map(prev.map((x) => [x.id, x]));
            for (const item of normalized) byId.set(item.id, item);
            return [...byId.values()];
          });
          setFinishedMore(Boolean(res.more));
          if (typeof res.total === 'number') setFinishedTotal(res.total);
        }
      } catch {
        /* ignore if offline or unsupported */
      } finally {
        setLoadingFinished(false);
      }
    },
    [activePmName, activePmMachine, slug, normalizeQueriedTask],
  );

  // Probe page 0 when Threads tab is opened (mirrors Herdr `project tasks --status finished`)
  useEffect(() => {
    if (
      open &&
      activeTab === 'threads' &&
      drill.kind === 'index' &&
      activePmName &&
      slug &&
      probedFinishedProject !== activePmName
    ) {
      setProbedFinishedProject(activePmName);
      void loadFinishedPage(0);
    }
  }, [open, activeTab, drill.kind, activePmName, slug, probedFinishedProject, loadFinishedPage]);

  // Query historical tasks (`--status all --q`) when searching Threads
  useEffect(() => {
    const q = threadsQuery.trim();
    if (!open || activeTab !== 'threads' || drill.kind !== 'index' || !activePmName || !slug || !q) {
      setSearchRemoteRows([]);
      setSearchLoading(false);
      return;
    }
    let cancelled = false;
    setSearchLoading(true);
    const timer = window.setTimeout(() => {
      void tauriBridge
        .pmProjectQuery<{ tasks?: TaskRecord[] }>(
          'tasks',
          [slug, '--status', 'all', '--q', q, '--limit', '30'],
          activePmMachine || null,
        )
        .then((res) => {
          if (cancelled) return;
          const rows = Array.isArray(res?.tasks) ? res.tasks.map(normalizeQueriedTask) : [];
          setSearchRemoteRows(rows);
        })
        .catch(() => {
          if (!cancelled) setSearchRemoteRows([]);
        })
        .finally(() => {
          if (!cancelled) setSearchLoading(false);
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, activeTab, drill.kind, activePmName, activePmMachine, slug, threadsQuery, normalizeQueriedTask]);

  const combinedTasks = useMemo(() => {
    if (!extraFinished.length && !searchRemoteRows.length) return mergedState.tasks;
    const seen = new Set(mergedState.tasks.map((tk) => tk.id));
    const merged = [...mergedState.tasks];
    for (const extra of [...extraFinished, ...searchRemoteRows]) {
      if (!seen.has(extra.id)) {
        seen.add(extra.id);
        merged.push(extra);
      }
    }
    return merged;
  }, [mergedState.tasks, extraFinished, searchRemoteRows]);

  const retiredPartsList = useMemo(
    () => [...(mergedState.retired_parts ?? []), ...extraFinished],
    [mergedState.retired_parts, extraFinished],
  );

  const taskTree = useMemo(
    () =>
      buildTaskTree(combinedTasks, terminals, activePm, {
        lang,
        retiredParts: retiredPartsList,
      }),
    [combinedTasks, terminals, activePm, lang, retiredPartsList],
  );

  const detailBadge = useMemo(
    () => threadDetailBadge(inspectedTask, combinedTasks, terminals, activePm, lang, taskTree),
    [inspectedTask, combinedTasks, terminals, activePm, lang, taskTree],
  );

  // Live worktree sessions belonging to this project (matching Herdr & Desktop ThreadsIndexView)
  const liveSessions = useMemo<HcTerminal[]>(
    () => filterLiveProjectSessions(activePm, terminals, combinedTasks),
    [activePm, terminals, combinedTasks],
  );

  // Active & recent Helpers belonging to this project (standalone PM helpers + open-task helpers)
  const projectClockOffsetMs = machineClockOffsetMs(mergedState, activePm?.machine);
  const projectHelpers = useMemo(
    () =>
      collectProjectHelpers(activePm, combinedTasks, terminals, {
        lang,
        clockOffsetMs: projectClockOffsetMs,
      }),
    [activePm, combinedTasks, terminals, lang, projectClockOffsetMs],
  );

  const filteredHelpers = useMemo(() => {
    const qLow = threadsQuery.trim().toLowerCase();
    if (!qLow) return projectHelpers.all;
    return projectHelpers.all.filter((h) => {
      const hay =
        `${h.name} ${h.displayName} ${h.shortAddress} ${h.taskTitle} ${h.taskNumTag} ${h.modelBadge} ${h.actionLabel}`.toLowerCase();
      return qLow.split(/\s+/).every((tok) => hay.includes(tok));
    });
  }, [projectHelpers.all, threadsQuery]);

  // Scroll Helpers section cleanly into view when opened from the Helper pill
  useEffect(() => {
    if (!open || activeTab !== 'threads' || drill.kind !== 'index' || !prioritizeHelpers) return;
    setSectionExpanded('helpers', true);
    helpersSectionRef.current?.scrollIntoView?.({ block: 'start', behavior: 'auto' });
  }, [open, activeTab, drill.kind, prioritizeHelpers, setSectionExpanded]);

  const inspectedHelperKey =
    drill.kind === 'helper'
      ? drill.helperKey
      : exitingDetail?.kind === 'helper'
        ? exitingDetail.helperKey
        : '';

  const liveInspectedHelper: ProjectHelperItem | null = useMemo(() => {
    if (!inspectedHelperKey) return null;
    const direct = projectHelpers.all.find((h) => h.key === inspectedHelperKey);
    if (direct) return direct;
    if (pinnedHelperSnapshot && pinnedHelperSnapshot.key === inspectedHelperKey) {
      if (pinnedHelperSnapshot.terminalAddress) {
        const byAddr = projectHelpers.all.find(
          (h) => h.terminalAddress && h.terminalAddress === pinnedHelperSnapshot.terminalAddress,
        );
        if (byAddr) return byAddr;
      }
      const byName = projectHelpers.all.find(
        (h) =>
          h.name === pinnedHelperSnapshot.name && h.taskId === pinnedHelperSnapshot.taskId,
      );
      if (byName) return byName;
    }
    return null;
  }, [inspectedHelperKey, projectHelpers.all, pinnedHelperSnapshot]);

  const inspectedHelper: ProjectHelperItem | null =
    liveInspectedHelper ??
    (pinnedHelperSnapshot && pinnedHelperSnapshot.key === inspectedHelperKey
      ? pinnedHelperSnapshot
      : null);

  const activeHelperDrillKey = drill.kind === 'helper' ? drill.helperKey : '';
  useEffect(() => {
    if (!open || !activeHelperDrillKey) {
      setPinnedHelperSnapshot(null);
      return;
    }
    if (liveInspectedHelper) {
      setPinnedHelperSnapshot((prev) =>
        prev &&
        prev.key === liveInspectedHelper.key &&
        prev.status === liveInspectedHelper.status &&
        prev.active === liveInspectedHelper.active &&
        prev.terminalAddress === liveInspectedHelper.terminalAddress &&
        prev.record?.summary === liveInspectedHelper.record?.summary &&
        prev.record?.result === liveInspectedHelper.record?.result
          ? prev
          : { ...liveInspectedHelper, key: activeHelperDrillKey },
      );
    }
  }, [open, activeHelperDrillKey, liveInspectedHelper]);

  const inspectedHelperAddr = useMemo(
    () =>
      inspectedHelper?.terminalAddress
        ? qualifyMobileTerminalAddress(machine, inspectedHelper.terminalAddress)
        : '',
    [inspectedHelper?.terminalAddress, machine],
  );
  const inspectedHelperRef = useRef<ProjectHelperItem | null>(inspectedHelper);
  inspectedHelperRef.current = inspectedHelper;

  const helperCacheKey =
    drill.kind === 'helper' && inspectedHelperKey
      ? `${machine || 'local'}::${inspectedHelperKey}::${inspectedHelperAddr}`
      : '';

  const reloadHelperOutput = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!helperCacheKey) return;
      const item = inspectedHelperRef.current;
      const targetAddr = inspectedHelperAddr;
      const seq = ++helperFetchSeqRef.current;
      const switched = lastHelperCacheKeyRef.current !== helperCacheKey;
      if (switched) {
        lastHelperCacheKeyRef.current = helperCacheKey;
        const cached = mobileHelperOutputCache.get(helperCacheKey);
        setHelperOutput(cached ?? null);
        setHelperError('');
        setHelperLoading(!cached);
      } else if (!opts?.silent && !mobileHelperOutputCache.has(helperCacheKey)) {
        setHelperLoading(true);
        setHelperError('');
      }

      try {
        const res = await loadHelperDetailOutput({
          item,
          terminalAddress: targetAddr,
          machine,
          projectSlug: slug || null,
          repo: activePm?.repo || null,
          limit: 80,
          pmHelperSession: tauriBridge.pmHelperSession,
          hcRead: tauriBridge.hcRead,
          readLocalFileBase64: tauriBridge.readLocalFileBase64,
        });
        if (seq !== helperFetchSeqRef.current) return;
        if (res.data) {
          const prevCached = mobileHelperOutputCache.get(helperCacheKey);
          const keepEarlier =
            res.data.source === 'transcript' &&
            (prevCached?.earlierLoadedCount ?? 0) > 0 &&
            Array.isArray(prevCached?.items) &&
            prevCached.items.length > 0;
          const nextItems = keepEarlier
            ? mergeEarlierAndTailSessionItems(prevCached!.items!, res.data.items ?? [])
            : res.data.items;
          const nextEntry: MobileHelperOutputCacheEntry = {
            ...res.data,
            ...(nextItems ? { items: nextItems } : {}),
            ...(keepEarlier
              ? {
                  from: Math.min(prevCached!.from ?? 0, res.data.from ?? prevCached!.from ?? 0),
                  earlier: Boolean(prevCached!.earlier),
                  earlierLoadedCount: prevCached!.earlierLoadedCount,
                }
              : { earlierLoadedCount: 0 }),
          };
          if (
            nextEntry.text ||
            (Array.isArray(nextEntry.items) && nextEntry.items.length > 0) ||
            !mobileHelperOutputCache.has(helperCacheKey)
          ) {
            mobileHelperOutputCache.set(helperCacheKey, nextEntry);
          }
          setHelperOutput(nextEntry);
          setHelperError('');
        } else {
          setHelperError(res.error || t(lang, 'helperLoadFailed'));
        }
      } catch (err) {
        if (seq !== helperFetchSeqRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        setHelperError(msg || t(lang, 'helperLoadFailed'));
      } finally {
        if (seq === helperFetchSeqRef.current) {
          setHelperLoading(false);
        }
      }
    },
    [helperCacheKey, inspectedHelperAddr, machine, slug, activePm?.repo, lang],
  );

  const handleLoadEarlierHelperOutput = useCallback(async () => {
    if (
      !helperCacheKey ||
      helperLoadingEarlier ||
      !helperOutput ||
      helperOutput.source !== 'transcript' ||
      !helperOutput.earlier ||
      !helperOutput.from ||
      helperOutput.from <= 0
    ) {
      return;
    }
    const item = inspectedHelperRef.current;
    const seq = helperFetchSeqRef.current;
    const beforeByte = helperOutput.from;
    setHelperLoadingEarlier(true);
    try {
      const res = await loadHelperDetailOutput({
        item,
        terminalAddress: inspectedHelperAddr,
        machine,
        projectSlug: slug || null,
        repo: activePm?.repo || null,
        before: beforeByte,
        limit: 80,
        pmHelperSession: tauriBridge.pmHelperSession,
        hcRead: tauriBridge.hcRead,
        readLocalFileBase64: tauriBridge.readLocalFileBase64,
      });
      if (seq !== helperFetchSeqRef.current || lastHelperCacheKeyRef.current !== helperCacheKey) {
        return;
      }
      if (res.data?.source === 'transcript' && Array.isArray(res.data.items)) {
        const mergedItems = mergeEarlierAndTailSessionItems(
          res.data.items,
          helperOutput.items ?? [],
        );
        const nextFrom =
          typeof res.data.from === 'number' && res.data.from < beforeByte
            ? res.data.from
            : beforeByte;
        const nextEarlier =
          Boolean(res.data.earlier) && res.data.items.length > 0 && nextFrom < beforeByte;
        const nextEntry: MobileHelperOutputCacheEntry = {
          ...helperOutput,
          items: mergedItems,
          from: nextFrom,
          earlier: nextEarlier,
          earlierLoadedCount: (helperOutput.earlierLoadedCount ?? 0) + 1,
        };
        mobileHelperOutputCache.set(helperCacheKey, nextEntry);
        setHelperOutput(nextEntry);
      }
    } catch {
      /* keep current items */
    } finally {
      setHelperLoadingEarlier(false);
    }
  }, [
    helperCacheKey,
    helperLoadingEarlier,
    helperOutput,
    inspectedHelperAddr,
    machine,
    slug,
    activePm?.repo,
  ]);

  useEffect(() => {
    if (!open || drill.kind !== 'helper' || !helperCacheKey) return;
    void reloadHelperOutput({ silent: false });
  }, [open, drill.kind, helperCacheKey, reloadHelperOutput, ledgerTick]);

  // Auto-poll live Helper terminal output every 3s while inspecting an active Helper
  useEffect(() => {
    if (!open || drill.kind !== 'helper' || !inspectedHelper?.active || !inspectedHelperAddr) {
      return;
    }
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void reloadHelperOutput({ silent: true });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [open, drill.kind, inspectedHelper?.active, inspectedHelperAddr, reloadHelperOutput]);

  const threadSections = useMemo(() => {
    const qLow = threadsQuery.trim().toLowerCase();
    const matches = (row: ProjectThreadRow) => {
      if (!qLow) return true;
      const hay = `${row.numTag} ${row.id} ${row.title} ${row.branch} ${row.latest}`.toLowerCase();
      return qLow.split(/\s+/).every((tok) => hay.includes(tok));
    };

    const filterNode = (node: TaskTreeNode): TaskTreeNode | null => {
      const kids = node.children.map(filterNode).filter((n): n is TaskTreeNode => Boolean(n));
      if (matches(node) || kids.length > 0) return { ...node, children: kids };
      return null;
    };

    const buckets: Record<'waiting' | 'review' | 'working' | 'paused' | 'proposed', TaskTreeNode[]> =
      {
        waiting: [],
        review: [],
        working: [],
        paused: [],
        proposed: [],
      };

    for (const root of taskTree.roots) {
      const kept = filterNode(root);
      if (kept && kept.group !== 'finished' && kept.group !== 'archived') {
        buckets[kept.group].push(kept);
      }
    }

    return {
      sections: [
        { key: 'waiting' as const, label: t(lang, 'group_waiting'), nodes: buckets.waiting },
        { key: 'review' as const, label: t(lang, 'group_review'), nodes: buckets.review },
        { key: 'working' as const, label: t(lang, 'group_working'), nodes: buckets.working },
        { key: 'paused' as const, label: t(lang, 'group_paused'), nodes: buckets.paused },
        { key: 'proposed' as const, label: t(lang, 'group_proposed'), nodes: buckets.proposed },
      ],
      finished: taskTree.finished.filter(matches),
      archived: taskTree.archived.filter(matches),
    };
  }, [taskTree, threadsQuery, lang]);

  const totalFinishedDisplay =
    finishedTotal !== null
      ? Math.max(finishedTotal, taskTree.finished.length)
      : taskTree.finished.length;

  const activeProjectSlug = useMemo(
    () => quickProjectSlugForPm(activePm) || slug,
    [activePm, slug],
  );

  const projectTempSessions = useMemo(() => {
    const linked = quickSessionsForProject(mergedState.quick_sessions, activePm);
    const q = threadsQuery.trim().toLowerCase();
    if (!q) return linked;
    return linked.filter((s) => `${s.title} ${s.id} ${s.kind} ${s.model}`.toLowerCase().includes(q));
  }, [mergedState.quick_sessions, activePm, threadsQuery]);

  const librarySections = useMemo(() => {
    const base = groupLibraryDocs(rawLibrary, { closedFolders, lang, currentYear });
    const qLow = docsQuery.trim().toLowerCase();
    if (!qLow) return base;
    return base
      .map((sec) => {
        const rows = sec.rows.filter(
          (r) =>
            !r.folder &&
            qLow
              .split(/\s+/)
              .every((tok) => `${r.title} ${r.path} ${r.desc}`.toLowerCase().includes(tok)),
        );
        return { ...sec, rows, count: rows.length };
      })
      .filter((sec) => sec.rows.length > 0);
  }, [rawLibrary, closedFolders, lang, currentYear, docsQuery]);

  const groupedMemories = useMemo(
    () =>
      groupMemories(rawMemory, {
        projectOpen: true,
        personalOpen: true,
        candidatesOpen: false,
        lang,
        currentYear,
      }),
    [rawMemory, lang, currentYear],
  );

  const isMounted = open || rendered;
  if (!isMounted) return null;

  const effectiveSheetAnim: 'entering' | 'idle' | 'closing' =
    !open && rendered
      ? 'closing'
      : open && !prevOpenRef.current && !prefersReducedMotion()
        ? 'entering'
        : sheetAnim;

  const sheetHeight =
    (sheetKeyboard.isOpen || detent === 'full')
      ? 'calc(100dvh - max(20px, var(--mobile-safe-top, env(safe-area-inset-top))) - 12px)'
      : '58dvh';

  // Clean hairline thread row aligned with Herdr (`#num title`, engine/dep/step meta, latest note / branch)
  const renderThreadRowItem = (row: ProjectThreadRow | TaskTreeNode, depth = 0) => {
    const ended = row.group === 'finished' || row.group === 'archived';
    const isTree = 'children' in row;
    const relAge = ageFrom(
      row.updated,
      Date.now(),
      lang,
      machineClockOffsetMs(mergedState, activePm?.machine),
    );
    const chip = engineChip(row.raw, lang);
    const steps =
      row.steps ??
      (!ended && (row.raw.plan || row.raw.steps?.length)
        ? parseTaskSteps(row.raw, lang)
        : null);
    const listDeps = threadListDeps(row);
    const subtitle = row.latest || row.branch;
    const status = threadDotStatus(row);
    const dotStyle = status === 'review'
      ? { ...getMobileDotStyle('done'), backgroundColor: 'var(--status-review-fg)' }
      : status === 'paused' || status === 'proposed'
        ? getMobileDotStyle('unknown')
        : getMobileDotStyle(status === 'finished' ? 'done' : status);

    return (
      <React.Fragment key={row.id}>
        <button
          type="button"
          className="m-press-row"
          data-testid={`sheet-thread-row-${row.id}`}
          onClick={() => {
            setAgentKey('');
            setAgentMemory(null);
            userPickedSubTabRef.current = false;
            setSubTabDir('none');
            setThreadSubTab(resolveDefaultThreadSubTab(row.id));
            pushDrill({ kind: 'thread', taskId: row.id }, true);
          }}
          style={{
            width: '100%',
            minHeight: 54,
            padding: '9px 0',
            paddingLeft: depth * 14,
            borderBottom: '1px solid var(--m-line)',
            display: 'flex',
            alignItems: 'center',
            gap: 11,
            textAlign: 'left',
          }}
        >
          <span
            aria-hidden="true"
            className={row.working || row.reviewWorking ? 'm-dot-working' : undefined}
            style={dotStyle}
          />

          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
            <div
              style={{
                fontSize: 15,
                fontWeight: row.waiting || row.working ? 600 : 500,
                color: ended ? 'var(--m-ink-2)' : 'var(--m-ink)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {row.numTag && (
                <span
                  className="font-mono tabular-nums"
                  style={{
                    color: row.waiting ? 'var(--m-dot-wait)' : 'var(--m-ink-2)',
                    marginRight: 5,
                  }}
                >
                  {row.numTag}
                </span>
              )}
              {row.title}
            </div>

            {(chip || listDeps || (steps?.activeStep && !ended)) && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 5,
                  fontSize: 11,
                  color: 'var(--m-ink-3)',
                }}
              >
                {chip && (
                  <AgentBadge
                    task={row.raw}
                    chip={chip}
                    escalated={false}
                    lang={lang}
                    compact
                    size="xs"
                    variant="mobile"
                  />
                )}
                <DepsCard
                  deps={listDeps}
                  lang={lang}
                  mode="inline"
                  variant="mobile"
                  maxInlineItems={2}
                />
                {steps?.activeStep && !ended && (
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      maxWidth: 165,
                    }}
                  >
                    {steps.activeStep.shortText}
                  </span>
                )}
              </div>
            )}

            {isTree && row.agents.active.filter(a => a.role !== 'worker').map(a =>
              <small key={a.key}>{a.displayName} · {a.roleLabel} · {threadAgentStateLabel(a, lang)}</small>)}
            {subtitle && (
              <div
                className={row.latest ? undefined : 'font-mono'}
                style={{
                  fontSize: 12,
                  lineHeight: 1.38,
                  color: row.waiting ? 'var(--m-ink)' : 'var(--m-ink-3)',
                  ...(row.waiting
                    ? {
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                      }
                    : {
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }),
                }}
              >
                {subtitle}
              </div>
            )}
          </div>

          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 12.5,
              color: row.waiting ? 'var(--m-dot-wait)' : 'var(--m-ink-3)',
              flexShrink: 0,
            }}
          >
            {steps && steps.total > 0 && !ended && (
              <span className="font-mono tabular-nums">{steps.progress}</span>
            )}
            {relAge && <span className="font-mono tabular-nums">{relAge}</span>}
            <ChevronRight size={14} style={{ opacity: 0.5 }} />
          </span>
        </button>
        {isTree && row.children.map((child) => renderThreadRowItem(child, depth + 1))}
        {isTree && row.finishedChildren.length > 0 && (
          <div style={{ paddingLeft: (depth + 1) * 14 }}>
            <button
              type="button"
              onClick={() =>
                setExpandedDoneParents((prev) => ({
                  ...prev,
                  [row.id]: !prev[row.id],
                }))
              }
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '6px 0',
                fontSize: 11.5,
                color: 'var(--m-ink-3)',
              }}
            >
              {expandedDoneParents[row.id] ? (
                <ChevronDown size={12} />
              ) : (
                <ChevronRight size={12} />
              )}
              <span>{t(lang, 'doneSubtasks', row.finishedChildren.length)}</span>
            </button>
            {expandedDoneParents[row.id] &&
              row.finishedChildren.map((fin) => renderThreadRowItem(fin, depth + 1))}
          </div>
        )}
      </React.Fragment>
    );
  };

  const renderThreadDetail = (rawId: string, isExiting = false) => {
    const task = inspectedTask;
    const numTag = formatTaskNumber(task);
    const chip = engineChip(task, lang);
    const steps = task ? parseTaskSteps(task, lang) : null;
    const deps = task ? parseTaskDeps(task, mergedState.tasks, terminals) : null;

    const clockOffsetMs = machineClockOffsetMs(mergedState, task?.machine ?? activePm?.machine);
    const formattedLogs = (
      logEntries.length > 0 ? logEntries : Array.isArray(task?.log) ? task!.log! : []
    ).map((entry) => formatTaskLogEntry(entry, lang, { whole: true, today, clockOffsetMs }));

    const currentThreadPending = sessionKey ? (threadPendingByKey[sessionKey] ?? []) : [];
    const reconciled = reconcileThreadSessionTurns(sessionRaw, currentThreadPending, {
      lang,
      clockOffsetMs,
      isWorkerWorking: activeAgentIsWorking,
    });
    const isTerminalPlain = isTerminalSessionSource(sessionSource);
    const terminalPlainText = isTerminalPlain
      ? reconciled.turns
          .map((tr) =>
            tr.role === 'assistant'
              ? tr.parts
                  .filter((p): p is Extract<(typeof tr.parts)[number], { kind: 'text' }> => p.kind === 'text')
                  .map((p) => p.text)
                  .join('\n')
              : tr.text,
          )
          .filter(Boolean)
          .join('\n')
      : null;
    const streamTurns: MobileTranscriptTurn[] = isTerminalPlain
      ? []
      : reconciled.turns.map((tr): MobileTranscriptTurn => {
          if (tr.role !== 'user') return tr;
          const { pending: pendingMsg, ...base } = tr;
          return {
            ...base,
            pending: Boolean(pendingMsg && pendingMsg.status !== 'failed'),
            pendingStatus: pendingMsg?.status,
            pendingId: pendingMsg?.id,
            failed: pendingMsg?.status === 'failed',
            error: pendingMsg?.error,
          };
        });
    const threadCaps = resolveConversationCapabilities(
      agent?.role === 'helper' ? 'helper' : 'thread',
      { readOnly: !activeAgentIsLive },
    );
    const targetDisplayLabel = agent
      ? agent.displayName || agent.roleLabel
      : zh
        ? '工作线程'
        : 'Worker';
    const targetShortAddr = String(activeTargetTerminalAddress || '')
      .replace(/^[^/]+\//, '')
      .replace(/^hc:/, '')
      .trim();

    const threadTopContent = (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {/* Clean Header Block: Full Unwrapped Thread Title (Distinct Hierarchy from Top Navbar) */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            paddingBottom: 12,
            borderBottom: '1px solid var(--m-line)',
          }}
        >
          <h2
            data-testid={isExiting ? undefined : 'mobile-thread-full-title'}
            className="selectable-text"
            style={{
              margin: 0,
              fontSize: 17,
              fontWeight: 700,
              color: 'var(--m-ink)',
              lineHeight: 1.38,
              letterSpacing: '-0.015em',
              wordBreak: 'break-word',
            }}
          >
            {numTag && (
              <span
                className="font-mono tabular-nums"
                style={{
                  fontSize: 14,
                  fontWeight: 600,
                  color: 'var(--m-ink-2)',
                  marginRight: 6,
                }}
              >
                {numTag}
              </span>
            )}
            <span>{task?.title || rawId}</span>
          </h2>

          <ThreadMetaRow
            {...detailBadge}
            branch={task?.branch}
            task={task}
            engineChip={chip}
            lang={lang}
            variant="mobile"
          />

          {/* Monochrome High-Contrast `[查看改动 Diff]` Button */}
          <button
            type="button"
            className="m-press-cta"
            data-testid={isExiting ? undefined : 'mobile-open-diff-btn'}
            onClick={() => pushDrill({ kind: 'diff', taskId: task?.id || rawId })}
            style={{
              width: '100%',
              minHeight: 42,
              borderRadius: 'var(--radius-card)',
              backgroundColor: 'var(--m-cta-bg)',
              color: 'var(--m-cta-ink)',
              fontSize: 13.5,
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 7,
            }}
          >
            <GitCompare size={15} />
            <span>{zh ? '查看改动 Diff' : 'View Diff Changes'}</span>
          </button>
        </div>

        {/* Step Checklist Progress */}
        <StepsCard
          steps={steps}
          lang={lang}
          variant="mobile"
          collapsibleSubsteps
          collapsedSubsteps={collapsedSubsteps}
          collapseKeyPrefix={`${logTaskKey}::`}
          onToggleSubstep={(stepIndex) => {
            const stepCollapseKey = `${logTaskKey}::${stepIndex}`;
            setCollapsedSubsteps((prev) => ({
              ...prev,
              [stepCollapseKey]: !prev[stepCollapseKey],
            }));
          }}
          justCompletedSteps={justCompletedSteps}
          testIdPrefix="mobile"
          disableTestIds={isExiting}
        />

        {/* Dependency Prerequisites */}
        <DepsCard
          deps={deps}
          lang={lang}
          variant="mobile"
          onJumpToTask={(targetTaskId) => pushDrill({ kind: 'thread', taskId: targetTaskId })}
        />

        {inspectedAgents.some((a) => a.role !== 'worker') && (
          <div className="m-thread-agents">
            <button
              type="button"
              aria-pressed={!agent}
              onClick={() => {
                setAgentKey('');
                setAgentMemory(null);
                userPickedSubTabRef.current = true;
                setThreadSubTab('session');
              }}
            >
              {zh ? '工作线程' : 'Worker'}
            </button>
            {inspectedAgents
              .filter((a) => a.role !== 'worker')
              .map((a) => {
                const helperFallbackAvailable =
                  a.role === 'helper' &&
                  buildHelperFallbackItems(
                    [...(foldedTask?.helpers ?? []), ...(activePm?.helpers ?? [])].find(
                      (h) =>
                        h.name === a.name ||
                        (a.address &&
                          qualifyMobileTerminalAddress(effectiveTaskMachine, h.terminal || h.pane) ===
                            qualifyMobileTerminalAddress(effectiveTaskMachine, a.address)),
                    ),
                  ).length > 0;
                const isSelected = agent?.key === a.key;
                return (
                  <button
                    type="button"
                    key={a.key}
                    disabled={
                      a.role === 'helper' && !a.address && !isSelected && !helperFallbackAvailable
                    }
                    aria-pressed={isSelected}
                    onClick={() => {
                      setAgentKey(a.key);
                      setAgentMemory({
                        key: a.key,
                        role: a.role === 'helper' ? 'helper' : 'review',
                        name: a.name,
                        displayName: a.displayName,
                        roleLabel: a.roleLabel,
                        address: qualifyMobileTerminalAddress(effectiveTaskMachine, a.address),
                        targetId: a.targetId,
                      });
                      userPickedSubTabRef.current = true;
                      setThreadSubTab('session');
                    }}
                  >
                    {a.displayName} · {a.roleLabel} · {threadAgentStateLabel(a, lang)}
                  </button>
                );
              })}
          </div>
        )}

        {threadSubTab === 'session' &&
          (agent?.role === 'helper' || sessionSource === 'terminal-fallback') && (
            <div
              data-testid={isExiting ? undefined : 'mobile-thread-session-source'}
              style={{
                fontSize: 11.5,
                fontWeight: 500,
                color: 'var(--m-ink-3)',
                padding: '0 2px',
              }}
            >
              {agent?.role === 'helper'
                ? sessionSource === 'transcript'
                  ? zh
                    ? 'Helper 对话记录'
                    : 'Helper conversation'
                  : sessionSource === 'helper-record'
                    ? zh
                      ? 'Helper 结果摘要'
                      : 'Helper summary'
                    : zh
                      ? '终端输出'
                      : 'Terminal output'
                : zh
                  ? '实时终端输出（会话转写尚未就绪）'
                  : 'Live terminal output (transcript not ready yet)'}
            </div>
          )}

        {/* Recessed Sub-Segment: Conversation (left) | Log (right) */}
        <div
          role="tablist"
          className="m-segment-track"
          style={{
            gridTemplateColumns: '1fr 1fr',
            gap: 0,
          }}
        >
          <span
            aria-hidden="true"
            className="m-segment-thumb"
            style={{
              width: 'calc(50% - 2px)',
              transform: `translate3d(${threadSubTab === 'log' ? '100%' : '0%'}, 0, 0)`,
            }}
          />
          <button
            type="button"
            role="tab"
            aria-selected={threadSubTab === 'session'}
            data-testid={isExiting ? undefined : 'mobile-thread-subtab-session'}
            className="m-segment-btn"
            onClick={() => {
              if (threadSubTab !== 'session') {
                userPickedSubTabRef.current = true;
                setSubTabDir('left');
                setThreadSubTab('session');
              }
            }}
            style={{
              fontWeight: threadSubTab === 'session' ? 600 : 500,
              color: threadSubTab === 'session' ? 'var(--m-ink)' : 'var(--m-ink-2)',
            }}
          >
            {t(lang, 'threadSessionTab')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={threadSubTab === 'log'}
            data-testid={isExiting ? undefined : 'mobile-thread-subtab-log'}
            className="m-segment-btn"
            onClick={() => {
              if (threadSubTab !== 'log') {
                userPickedSubTabRef.current = true;
                setSubTabDir('right');
                setThreadSubTab('log');
              }
            }}
            style={{
              fontWeight: threadSubTab === 'log' ? 600 : 500,
              color: threadSubTab === 'log' ? 'var(--m-ink)' : 'var(--m-ink-2)',
            }}
          >
            {t(lang, 'threadLogTab')}
          </button>
        </div>
      </div>
    );

    const logSubTabContent = (
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {formattedLogs.length === 0 ? (
          <div
            style={{
              padding: '16px 0',
              textAlign: 'center',
              color: 'var(--m-ink-3)',
              fontSize: 13,
            }}
          >
            {t(lang, 'noEvents')}
          </div>
        ) : (
          formattedLogs.map((entry, idx) => (
            <div
              key={idx}
              style={{
                padding: '10px 0',
                borderBottom:
                  idx < formattedLogs.length - 1 ? '1px solid var(--m-line)' : 'none',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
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
                <span className="font-mono" style={{ fontSize: 11, color: 'var(--m-ink-3)' }}>
                  {entry.by || 'worker'}
                </span>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {entry.commit && (
                    <span
                      className="font-mono"
                      style={{ fontSize: 11, color: 'var(--m-ink-2)' }}
                    >
                      {entry.commit.slice(0, 7)}
                    </span>
                  )}
                  {entry.timeLabel && (
                    <span
                      className="tabular-nums"
                      style={{ fontSize: 11, color: 'var(--m-ink-3)' }}
                    >
                      {entry.timeLabel}
                    </span>
                  )}
                </div>
              </div>
              <div
                className="selectable-text"
                style={{
                  fontSize: 13.5,
                  lineHeight: 1.5,
                  color: 'var(--m-ink)',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                }}
              >
                {entry.text}
              </div>
            </div>
          ))
        )}
      </div>
    );

    const subTabAnimClass =
      subTabDir === 'right'
        ? 'm-subtab-enter-right'
        : subTabDir === 'left'
          ? 'm-subtab-enter-left'
          : undefined;

    return (
      <div
        data-testid={isExiting ? 'mobile-thread-detail-exiting' : 'mobile-thread-detail'}
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <MobileTranscriptStream
          scrollScopeKey={`${projectChats.hostId}:thread:${sessionKey}`}
          turns={streamTurns}
          pm={activePm}
          tasks={combinedTasks}
          enableBareThreads={threadCaps.bareThreadLinks}
          baseRoot="repo"
          machine={effectiveTaskMachine}
          lang={lang}
          isWorking={activeAgentIsWorking}
          hasEarlier={threadSubTab === 'session' && !isTerminalPlain && sessionHasEarlier}
          loadingEarlier={sessionLoadingEarlier}
          earlierLoadedCount={sessionEarlierCount}
          onLoadEarlier={() => void handleLoadEarlierThreadSession()}
          loadingInitial={
            threadSubTab === 'session' &&
            sessionLoading &&
            streamTurns.length === 0 &&
            !terminalPlainText
          }
          terminalRawText={terminalPlainText}
          terminalPreTestId={isExiting ? undefined : 'mobile-thread-terminal-pre'}
          padding="12px 18px 20px"
          streamTestId={isExiting ? undefined : 'mobile-thread-session-scroll'}
          toolsTestIdPrefix="mobile-thread-tools"
          thinkingTestIdPrefix="mobile-thread-thinking"
          loadEarlierTestId={isExiting ? undefined : 'mobile-thread-load-earlier'}
          assistantAuthorLabel={targetDisplayLabel}
          keyboard={sheetKeyboard}
          suppressAutoPin={threadSubTab === 'log'}
          topSlot={threadTopContent}
          bodyOverride={threadSubTab === 'log' ? logSubTabContent : null}
          bodyWrapperKey={threadSubTab}
          bodyWrapperTestId={isExiting ? undefined : 'mobile-thread-subtab-pane'}
          bodyWrapperDataSubtab={threadSubTab}
          bodyWrapperClassName={subTabAnimClass}
          expandedTools={expandedTools}
              onToggleTool={(partKey) =>
                setExpandedTools((prev) => ({
                  ...prev,
                  [partKey]: !prev[partKey],
                }))
              }
              onRetryFailedTurn={handleRetryThreadPending}
              onDismissFailedTurn={handleDismissThreadPending}
              error={
                sessionError ? (
                  streamTurns.length === 0 && !terminalPlainText ? (
                    <div
                      data-testid={isExiting ? undefined : 'mobile-thread-session-error'}
                      style={{
                        padding: '16px 14px',
                        borderRadius: 'var(--radius-modal)',
                        backgroundColor: 'var(--m-surface)',
                        border: '1px solid var(--m-line-strong)',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        gap: 10,
                        textAlign: 'center',
                      }}
                    >
                      <div
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 13,
                          fontWeight: 500,
                          color: 'var(--m-dot-warn)',
                        }}
                      >
                        <AlertCircle size={14} style={{ flexShrink: 0 }} />
                        <span>
                          {agentSelection.mode === 'helper'
                            ? zh
                              ? 'Helper 输出读取失败'
                              : 'Failed to load helper output'
                            : agentSelection.mode === 'review'
                              ? zh
                                ? '审查会话读取失败'
                                : 'Failed to load reviewer session'
                              : zh
                                ? '会话转写读取失败'
                                : 'Failed to load worker session'}
                        </span>
                      </div>
                      <div
                        className="font-mono"
                        style={{
                          fontSize: 11.5,
                          color: 'var(--m-ink-3)',
                          lineHeight: 1.45,
                          wordBreak: 'break-word',
                          maxWidth: '100%',
                        }}
                      >
                        {sessionError}
                      </div>
                      <button
                        type="button"
                        data-testid={isExiting ? undefined : 'mobile-thread-session-retry'}
                        className="m-press-pill"
                        onClick={() => void reloadThreadSession({ silent: false })}
                        style={{
                          height: 32,
                          padding: '0 14px',
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: 'var(--m-surface-2)',
                          border: '1px solid var(--m-line-strong)',
                          color: 'var(--m-ink)',
                          fontSize: 12.5,
                          fontWeight: 600,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                        }}
                      >
                        <RefreshCw size={12.5} className={sessionLoading ? 'spinner' : undefined} />
                        <span>{zh ? '重试读取' : 'Retry'}</span>
                      </button>
                    </div>
                  ) : (
                    <div
                      data-testid={isExiting ? undefined : 'mobile-thread-session-error'}
                      style={{
                        padding: '8px 11px',
                        borderRadius: 'var(--radius-xl)',
                        backgroundColor: 'var(--m-surface-2)',
                        border: '1px solid var(--m-line)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        fontSize: 12,
                        color: 'var(--m-ink-2)',
                      }}
                    >
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        <AlertCircle size={13} style={{ color: 'var(--m-dot-warn)', flexShrink: 0 }} />
                        <span>{sessionError}</span>
                      </span>
                      <button
                        type="button"
                        data-testid={isExiting ? undefined : 'mobile-thread-session-retry'}
                        className="m-press-pill"
                        onClick={() => void reloadThreadSession({ silent: false })}
                        style={{
                          height: 24,
                          padding: '0 9px',
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: 'var(--m-surface)',
                          color: 'var(--m-ink)',
                          fontSize: 11.5,
                          fontWeight: 600,
                          flexShrink: 0,
                        }}
                      >
                        {zh ? '重试' : 'Retry'}
                      </button>
                    </div>
                  )
                ) : null
              }
              emptyState={
                !sessionError ? (
                  <div
                    data-testid={
                      isExiting
                        ? undefined
                        : agentSelection.mode === 'worker' &&
                            (agentSelection.isProposedWithoutPane ||
                              sessionEmptyReason === 'not-dispatched')
                          ? 'mobile-thread-session-proposed-empty'
                          : 'mobile-thread-session-empty'
                    }
                    style={{
                      padding: '18px 0',
                      textAlign: 'center',
                      color: 'var(--m-ink-3)',
                      fontSize: 13,
                    }}
                  >
                    {agentSelection.mode === 'helper'
                      ? zh
                        ? '暂无 Helper 对话输出'
                        : 'No helper output yet.'
                      : agentSelection.mode === 'review'
                        ? zh
                          ? '暂无审查会话记录'
                          : 'No reviewer session transcript yet.'
                        : agentSelection.isProposedWithoutPane ||
                            sessionEmptyReason === 'not-dispatched'
                          ? proposedSessionEmptyText(lang)
                          : zh
                            ? '暂无会话转写记录'
                            : 'No worker session transcript yet.'}
                  </div>
                ) : null
              }
              renderInlineQuestion={(turn, part) => {
                const localAns = answeredWorkerChoices[part.key];
                const workerQuestionCard = buildWorkerQuestionCard(part, inspectedTask, {
                  at: turn.at,
                  atMs: turn.atMs,
                  answeredText: localAns?.text,
                  chosen: localAns?.chosen,
                });
                if (!workerQuestionCard) return null;
                return (
                  <QuestionCard
                    key={part.key}
                    question={workerQuestionCard}
                    pm={activePm}
                    lang={lang}
                    variant="mobile"
                    submitting={submittingWorkerQuestionKey === part.key}
                    error={workerQuestionErrors[part.key] || ''}
                    onSelectOption={handleAnswerMobileWorkerQuestion}
                    onSubmitAnswers={handleSubmitMobileWorkerQuestionAnswers}
                  />
                );
              }}
            />

        {/* Unified MobileComposer for live Worker / Reviewer (target-aware Send & Stop, no hc:... leak) */}
        {activeAgentIsLive && agent?.role !== 'helper' && (
          <div style={{ borderTop: '1px solid var(--m-line)', flexShrink: 0 }}>
            <MobileComposer
              mode="thread"
              compact
              pm={activePm}
              projectSlug={slug || undefined}
              pmTermAddress={activeTargetTerminalAddress}
              machine={effectiveTaskMachine}
              draftStorageKey={draftKey('thread', `${activePmName}:${sessionKey}`, projectChats.hostId)}
              tasks={combinedTasks}
              isWorking={activeAgentIsWorking}
              interrupting={interruptingAgent}
              onInterrupt={handleInterruptActiveAgent}
              interruptError={interruptAgentError || workerSendError}
              dismissInterruptError={() => {
                setInterruptAgentError('');
                setWorkerSendError('');
              }}
              enableMentions={threadCaps.mentions}
              enableSlashCommands={false}
              enableAttachments={threadCaps.attachments}
              placeholder={
                zh
                  ? `发送消息给 ${targetDisplayLabel}${targetShortAddr ? ` (${targetShortAddr})` : ''}…`
                  : `Message ${targetDisplayLabel}${targetShortAddr ? ` (${targetShortAddr})` : ''}…`
              }
              topNotice={
                workerSentFlash ? (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'flex-end',
                      paddingBottom: 2,
                    }}
                  >
                    <span
                      data-testid="mobile-worker-sent-badge"
                      style={{
                        fontSize: 11,
                        fontWeight: 600,
                        color: 'var(--m-dot-work)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 3,
                      }}
                    >
                      <Check size={12} />
                      <span>{zh ? '已发送' : 'Sent'}</span>
                    </span>
                  </div>
                ) : null
              }
              onSubmit={handleThreadComposerSubmit}
              composerTestId="mobile-worker-composer"
              inputTestId="mobile-worker-input"
              sendTestId="mobile-worker-send-btn"
              stopTestId="mobile-worker-stop-btn"
              lang={lang}
            />
          </div>
        )}

        {/* Read-only Helper Stop Bar (when inspecting a live working Helper inside a Thread) */}
        {activeAgentIsWorking && agent?.role === 'helper' && (
          <div
            data-testid="mobile-helper-stop-bar"
            style={{
              flexShrink: 0,
              padding: '8px 14px 10px',
              borderTop: '1px solid var(--m-line)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <span style={{ fontSize: 12.5, color: 'var(--m-ink-2)' }}>
              {zh ? `${targetDisplayLabel} 运行中` : `${targetDisplayLabel} is running`}
            </span>
            <button
              type="button"
              data-testid="mobile-worker-stop-btn"
              disabled={interruptingAgent}
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void handleInterruptActiveAgent()}
              style={{
                height: 30,
                padding: '0 12px',
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'color-mix(in srgb, var(--m-dot-warn) 12%, var(--m-surface-2))',
                border: '1px solid color-mix(in srgb, var(--m-dot-warn) 28%, transparent)',
                color: 'var(--m-dot-warn)',
                fontSize: 12,
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
              }}
            >
              {interruptingAgent ? <Loader2 size={12} className="spinner" /> : null}
              <span>{zh ? '停止当前助手' : 'Stop helper'}</span>
            </button>
          </div>
        )}
      </div>
    );
  };

  const renderDocReader = (doc: Extract<DrillView, { kind: 'doc' }>, isExiting = false) => {
    const normalized = normalizeDocLocation(doc.root, doc.path);
    const isMem = normalized.root === 'memory' || normalized.root === 'personal';
    const isImg = isImagePath(normalized.path);
    const parsedFm = parseFrontmatter(docContent);
    const bodyMd = isMem && parsedFm.hasFrontmatter ? parsedFm.body : docContent;
    const lastSlash = normalized.path.lastIndexOf('/');
    const baseDir = lastSlash > 0 ? normalized.path.slice(0, lastSlash) : '';
    const imgSizeStr = docImageBytes > 0 ? formatBytes(docImageBytes) : '';

    return (
      <div
        data-testid={isExiting ? 'mobile-doc-reader-exiting' : 'mobile-doc-reader'}
        className="scrollbar-hidden"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          overscrollBehaviorY: 'contain',
          WebkitOverflowScrolling: 'touch',
          padding: '12px 18px 32px',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        <div
          className="font-mono"
          style={{
            fontSize: 11.5,
            color: 'var(--m-ink-3)',
            wordBreak: 'break-all',
          }}
        >
          {normalized.root === 'local' ? normalized.path : `${normalized.root}/${normalized.path}`}
        </div>

        {!isImg && isMem && parsedFm.hasFrontmatter && parsedFm.fields.description && (
          <div
            style={{
              padding: '9px 12px',
              borderRadius: 'var(--radius-card)',
              backgroundColor: 'var(--m-surface-2)',
              fontSize: 13,
              color: 'var(--m-ink-2)',
            }}
          >
            {parsedFm.fields.description}
          </div>
        )}

        {docLoading ? (
          <div
            style={{
              padding: '28px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              color: 'var(--m-ink-2)',
            }}
          >
            <Loader2 size={16} className="spinner" />
            <span>
              {isImg
                ? zh
                  ? '正在加载图片…'
                  : 'Loading image…'
                : zh
                  ? '正在读取文档…'
                  : 'Loading document…'}
            </span>
          </div>
        ) : docError ? (
          <div style={{ color: 'var(--m-dot-warn)', fontSize: 13.5 }}>{docError}</div>
        ) : isImg ? (
          docImageUrl && lastDocKeyRef.current === docKey ? (
            <div
              data-testid="mobile-doc-image-preview"
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 10,
              }}
            >
              <button
                type="button"
                data-testid="mobile-doc-image-zoom-btn"
                aria-label={t(lang, 'imageOpenPreview')}
                onClick={() =>
                  setLightboxImage({
                    src: docImageUrl,
                    path: docImageDiskPath || normalized.path,
                    machine,
                    alt: fileName(normalized.path),
                  })
                }
                style={{
                  width: '100%',
                  display: 'flex',
                  justifyContent: 'center',
                  cursor: 'zoom-in',
                  touchAction: 'manipulation',
                }}
              >
                <img
                  src={docImageUrl}
                  alt={fileName(normalized.path)}
                  style={{
                    maxWidth: '100%',
                    maxHeight: '68dvh',
                    objectFit: 'contain',
                    borderRadius: 'var(--radius-card)',
                    border: '1px solid var(--m-line-strong)',
                    backgroundColor: 'var(--m-surface)',
                    display: 'block',
                  }}
                />
              </button>
              <div
                style={{
                  fontSize: 12,
                  color: 'var(--m-ink-3)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <span>{zh ? '点击图片放大查看' : 'Tap image to zoom'}</span>
                {imgSizeStr ? <span className="tabular-nums">· {imgSizeStr}</span> : null}
              </div>
            </div>
          ) : null
        ) : normalized.root === 'local' && !/\.(?:md|markdown)$/i.test(normalized.path) ? (
          <pre
            className="font-mono selectable-text"
            style={{
              margin: 0,
              padding: '12px 14px',
              borderRadius: 'var(--radius-card)',
              backgroundColor: 'var(--m-surface)',
              border: '1px solid var(--m-line-strong)',
              overflowX: 'auto',
              fontSize: 12,
              lineHeight: 1.55,
              color: 'var(--m-ink)',
            }}
          >
            <code>{bodyMd}</code>
          </pre>
        ) : (
          <div className="mobile-markdown-prose selectable-text">
            <MarkdownContent
              markdown={bodyMd}
              pm={activePm}
              lang={lang}
              baseRoot={normalized.root}
              baseDir={baseDir}
            />
          </div>
        )}
      </div>
    );
  };

  const renderLibraryIndex = () => (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ padding: '6px 18px 8px' }}>
        <div
          style={{
            height: 36,
            padding: '0 11px',
            borderRadius: 'var(--radius-pill)',
            backgroundColor: 'var(--m-surface-2)',
            display: 'flex',
            alignItems: 'center',
            gap: 7,
          }}
        >
          <Search size={14} style={{ color: 'var(--m-ink-3)' }} />
          <input
            type="text"
            value={docsQuery}
            onChange={(e) => setDocsQuery(e.target.value)}
            placeholder={zh ? '搜索设计文档与报告…' : 'Search Library & repo docs…'}
            style={{
              flex: 1,
              minWidth: 0,
              background: 'transparent',
              border: 'none',
              outline: 'none',
              fontSize: 16,
              color: 'var(--m-ink)',
            }}
          />
          {docsQuery && (
            <button
              type="button"
              onClick={() => setDocsQuery('')}
              style={{ color: 'var(--m-ink-3)' }}
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      <div
        className="scrollbar-hidden"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          overscrollBehaviorY: 'contain',
          WebkitOverflowScrolling: 'touch',
          padding: '2px 18px 24px',
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}
      >
        {libraryLoading && !rawLibrary ? (
          <div style={{ padding: '24px', textAlign: 'center', color: 'var(--m-ink-2)' }}>
            <Loader2 size={16} className="spinner" />
          </div>
        ) : librarySections.every((s) => s.rows.length === 0) ? (
          <div
            style={{
              padding: '28px',
              textAlign: 'center',
              color: 'var(--m-ink-3)',
              fontSize: 13.5,
            }}
          >
            {t(lang, 'mentionEmpty')}
          </div>
        ) : (
          librarySections.map((sec) => (
            <section key={sec.id} style={{ display: 'flex', flexDirection: 'column' }}>
              <div
                style={{
                  fontSize: 11.5,
                  fontWeight: 600,
                  color: 'var(--m-ink-3)',
                  paddingBottom: 4,
                  display: 'flex',
                  justifyContent: 'space-between',
                }}
              >
                <span>{sec.title}</span>
                <span className="tabular-nums">{sec.count}</span>
              </div>
              {sec.rows.map((row: LibraryDocRow) => (
                <button
                  key={row.key}
                  type="button"
                  className="m-press-row"
                  onClick={() => {
                    if (row.folder) {
                      setClosedFolders((prev) => {
                        const next = new Set(prev);
                        if (next.has(row.key)) next.delete(row.key);
                        else next.add(row.key);
                        return next;
                      });
                      return;
                    }
                    const loc = normalizeDocLocation(row.root, row.path);
                    pushDrill(
                      {
                        kind: 'doc',
                        root: loc.root,
                        path: loc.path,
                        title: row.title || row.name,
                      },
                      true,
                    );
                  }}
                  style={{
                    minHeight: 46,
                    paddingLeft: docsQuery ? 0 : row.depth * 14,
                    paddingTop: 8,
                    paddingBottom: 8,
                    borderBottom: '1px solid var(--m-line)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 9,
                    textAlign: 'left',
                    width: '100%',
                  }}
                >
                  {row.folder ? (
                    row.open ? (
                      <FolderOpen size={15} style={{ color: 'var(--m-ink)', flexShrink: 0 }} />
                    ) : (
                      <Folder size={15} style={{ color: 'var(--m-ink-2)', flexShrink: 0 }} />
                    )
                  ) : isImagePath(row.path) ? (
                    <ImageIcon size={15} style={{ color: 'var(--m-ink-2)', flexShrink: 0 }} />
                  ) : (
                    <FileText size={15} style={{ color: 'var(--m-ink-2)', flexShrink: 0 }} />
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        fontSize: 14,
                        fontWeight: 500,
                        color: 'var(--m-ink)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {row.title}
                    </div>
                    {row.desc && (
                      <div
                        style={{
                          fontSize: 12,
                          color: 'var(--m-ink-3)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {row.desc}
                      </div>
                    )}
                  </div>
                  <ChevronRight size={14} style={{ color: 'var(--m-ink-3)', flexShrink: 0 }} />
                </button>
              ))}
            </section>
          ))
        )}
      </div>
    </div>
  );

  const renderMemoryIndex = () => {
    const qLow = memQuery.trim().toLowerCase();
    const filterMem = (r: MemoryRow) =>
      !qLow ||
      qLow
        .split(/\s+/)
        .every((tok) => `${r.title} ${r.desc} ${r.topicLabel}`.toLowerCase().includes(tok));

    const allTopics = [
      ...groupedMemories.project.primaryTopics,
      ...groupedMemories.project.foldedTopics,
    ];

    return (
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: '6px 18px 8px' }}>
          <div
            style={{
              height: 36,
              padding: '0 11px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-surface-2)',
              display: 'flex',
              alignItems: 'center',
              gap: 7,
            }}
          >
            <Search size={14} style={{ color: 'var(--m-ink-3)' }} />
            <input
              type="text"
              value={memQuery}
              onChange={(e) => setMemQuery(e.target.value)}
              placeholder={zh ? '搜索项目与个人记忆…' : 'Search memories…'}
              style={{
                flex: 1,
                minWidth: 0,
                background: 'transparent',
                border: 'none',
                outline: 'none',
                fontSize: 16,
                color: 'var(--m-ink)',
              }}
            />
            {memQuery && (
              <button
                type="button"
                onClick={() => setMemQuery('')}
                style={{ color: 'var(--m-ink-3)' }}
              >
                <X size={14} />
              </button>
            )}
          </div>
        </div>

        <div
          className="scrollbar-hidden"
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            overscrollBehaviorY: 'contain',
            WebkitOverflowScrolling: 'touch',
            padding: '2px 18px 24px',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          {!qLow && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <button
                type="button"
                className="m-press-card"
                onClick={() => {
                  pushDrill(
                    { kind: 'doc', root: 'memory', path: 'MEMORY.md', title: 'MEMORY.md' },
                    true,
                  );
                }}
                style={{
                  minHeight: 46,
                  padding: '9px 12px',
                  borderRadius: 'var(--radius-modal)',
                  backgroundColor: 'var(--m-surface)',
                  border: '1px solid var(--m-line)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  textAlign: 'left',
                }}
              >
                <Brain size={15} style={{ color: 'var(--m-ink-2)', flexShrink: 0 }} />
                <span className="font-mono" style={{ fontSize: 13, fontWeight: 600 }}>
                  MEMORY.md
                </span>
              </button>

              <button
                type="button"
                className="m-press-card"
                onClick={() => {
                  pushDrill(
                    {
                      kind: 'doc',
                      root: 'docs',
                      path: 'decisions.md',
                      title: 'decisions.md',
                    },
                    true,
                  );
                }}
                style={{
                  minHeight: 46,
                  padding: '9px 12px',
                  borderRadius: 'var(--radius-modal)',
                  backgroundColor: 'var(--m-surface)',
                  border: '1px solid var(--m-line)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  textAlign: 'left',
                }}
              >
                <BookMarked size={15} style={{ color: 'var(--m-ink-2)', flexShrink: 0 }} />
                <span className="font-mono" style={{ fontSize: 13, fontWeight: 600 }}>
                  decisions.md
                </span>
              </button>
            </div>
          )}

          {memoryLoading && !rawMemory ? (
            <div style={{ padding: '24px', textAlign: 'center', color: 'var(--m-ink-2)' }}>
              <Loader2 size={16} className="spinner" />
            </div>
          ) : (
            <>
              {allTopics.map((topic) => {
                const rows = topic.rows.filter(filterMem);
                if (!rows.length) return null;
                return (
                  <section key={topic.key} style={{ display: 'flex', flexDirection: 'column' }}>
                    <div
                      style={{
                        fontSize: 11.5,
                        fontWeight: 600,
                        color: 'var(--m-ink-3)',
                        paddingBottom: 4,
                      }}
                    >
                      {topic.title}
                    </div>
                    {rows.map((r) => (
                      <button
                        key={r.key}
                        type="button"
                        className="m-press-row"
                        onClick={() => {
                          const loc = normalizeDocLocation(r.root, r.path);
                          pushDrill(
                            { kind: 'doc', root: loc.root, path: loc.path, title: r.title },
                            true,
                          );
                        }}
                        style={{
                          minHeight: 48,
                          padding: '9px 0',
                          borderBottom: '1px solid var(--m-line)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 3,
                          textAlign: 'left',
                          width: '100%',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%' }}>
                          <span
                            style={{
                              padding: '1px 6px',
                              borderRadius: 'var(--radius-sm)',
                              fontSize: 10.5,
                              fontWeight: 500,
                              backgroundColor: 'var(--m-surface-2)',
                              color: 'var(--m-ink-2)',
                            }}
                          >
                            {r.typeLabel}
                          </span>
                          <span style={{ fontSize: 14, fontWeight: 500, flex: 1, color: 'var(--m-ink)' }}>
                            {r.title}
                          </span>
                          <ChevronRight size={14} style={{ color: 'var(--m-ink-3)' }} />
                        </div>
                        {r.desc && (
                          <div style={{ fontSize: 12.5, color: 'var(--m-ink-2)' }}>{r.desc}</div>
                        )}
                      </button>
                    ))}
                  </section>
                );
              })}

              {(() => {
                const personalRows = groupedMemories.personal.rows.filter(filterMem);
                if (!personalRows.length) return null;
                return (
                  <section key="personal" style={{ display: 'flex', flexDirection: 'column' }}>
                    <div
                      style={{
                        fontSize: 11.5,
                        fontWeight: 600,
                        color: 'var(--m-ink-3)',
                        paddingBottom: 4,
                      }}
                    >
                      {groupedMemories.personal.title}
                    </div>
                    {personalRows.map((r) => (
                      <button
                        key={r.key}
                        type="button"
                        className="m-press-row"
                        onClick={() => {
                          const loc = normalizeDocLocation(r.root, r.path);
                          pushDrill(
                            { kind: 'doc', root: loc.root, path: loc.path, title: r.title },
                            true,
                          );
                        }}
                        style={{
                          minHeight: 48,
                          padding: '9px 0',
                          borderBottom: '1px solid var(--m-line)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 3,
                          textAlign: 'left',
                          width: '100%',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%' }}>
                          <span
                            style={{
                              padding: '1px 6px',
                              borderRadius: 'var(--radius-sm)',
                              fontSize: 10.5,
                              fontWeight: 500,
                              backgroundColor: 'var(--m-surface-2)',
                              color: 'var(--m-ink-2)',
                            }}
                          >
                            {r.typeLabel}
                          </span>
                          <span style={{ fontSize: 14, fontWeight: 500, flex: 1, color: 'var(--m-ink)' }}>
                            {r.title}
                          </span>
                          <ChevronRight size={14} style={{ color: 'var(--m-ink-3)' }} />
                        </div>
                        {r.desc && (
                          <div style={{ fontSize: 12.5, color: 'var(--m-ink-2)' }}>{r.desc}</div>
                        )}
                      </button>
                    ))}
                  </section>
                );
              })()}
            </>
          )}
        </div>
      </div>
    );
  };

  const helperStateText = (item: ProjectHelperItem): string => {
    if (item.status === 'blocked') return zh ? '等你' : 'Needs you';
    if (item.status === 'working') return zh ? '在做' : 'Working';
    if (item.status === 'idle') return zh ? '空闲' : 'Idle';
    if (item.status === 'done') return zh ? '已完成' : 'Done';
    if (item.active) return zh ? '运行中' : 'Running';
    return zh ? '已结束' : 'Ended';
  };

  const renderHelperRowItem = (item: ProjectHelperItem) => {
    const dotState = item.active
      ? item.status === 'blocked'
        ? 'blocked'
        : item.status === 'working'
          ? 'working'
          : item.status === 'idle'
            ? 'idle'
            : 'unknown'
      : 'unknown';
    const dotStyle = getMobileDotStyle(dotState);
    const relAge = ageFrom(
      item.active ? item.started : item.ended || item.started,
      Date.now(),
      lang,
      projectClockOffsetMs,
    );
    const scopeLabel = item.taskId
      ? [item.taskNumTag, item.taskTitle].filter(Boolean).join(' ')
      : t(lang, 'helperStandalone');
    const metaParts = [
      item.actionLabel || helperStateText(item),
      item.modelBadge,
      item.shortAddress,
      scopeLabel,
    ].filter(Boolean);

    return (
      <button
        key={item.key}
        type="button"
        className="m-press-row"
        data-testid={`sheet-helper-row-${item.key}`}
        onClick={() => pushDrill({ kind: 'helper', helperKey: item.key }, true)}
        style={{
          width: '100%',
          minHeight: 54,
          padding: '9px 0',
          borderBottom: '1px solid var(--m-line)',
          display: 'flex',
          alignItems: 'center',
          gap: 11,
          textAlign: 'left',
        }}
      >
        <span
          aria-hidden="true"
          className={item.active && item.status === 'working' ? 'm-dot-working' : undefined}
          style={dotStyle}
        />

        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
          <div
            style={{
              fontSize: 15,
              fontWeight: item.active ? 600 : 500,
              color: item.active ? 'var(--m-ink)' : 'var(--m-ink-2)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {item.name}
          </div>
          {metaParts.length > 0 && (
            <div
              style={{
                fontSize: 12,
                lineHeight: 1.38,
                color: item.status === 'blocked' ? 'var(--m-dot-wait)' : 'var(--m-ink-3)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {metaParts.join(' · ')}
            </div>
          )}
        </div>

        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 12.5,
            color: item.status === 'blocked' ? 'var(--m-dot-wait)' : 'var(--m-ink-3)',
            flexShrink: 0,
          }}
        >
          {relAge && <span className="font-mono tabular-nums">{relAge}</span>}
          <ChevronRight size={14} style={{ opacity: 0.5 }} />
        </span>
      </button>
    );
  };

  const renderHelpersSection = () => {
    if (filteredHelpers.length === 0) return null;
    const hasBlocked = filteredHelpers.some((h) => h.active && h.status === 'blocked');
    const helpersExpanded = isSectionExpanded('helpers', true);
    return (
      <section
        ref={helpersSectionRef}
        data-testid="mobile-workbench-helpers-section"
        data-prioritized={prioritizeHelpers ? 'true' : 'false'}
        style={{ display: 'flex', flexDirection: 'column' }}
      >
        <CollapsibleGroupHeader
          variant="mobile"
          tone={hasBlocked ? 'blocked' : 'default'}
          testId="mobile-threads-group-toggle-helpers"
          icon={<Wrench size={12} />}
          title={t(lang, 'groupHelpers')}
          count={filteredHelpers.length}
          expanded={helpersExpanded}
          onToggle={() => toggleSection('helpers', true)}
        />
        {helpersExpanded && (
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {filteredHelpers.map(renderHelperRowItem)}
          </div>
        )}
      </section>
    );
  };

  const renderHelperDetail = (rawKey: string, isExiting = false) => {
    const item = inspectedHelper;
    const dotState = item?.active
      ? item.status === 'blocked'
        ? 'blocked'
        : item.status === 'working'
          ? 'working'
          : item.status === 'idle'
            ? 'idle'
            : 'unknown'
      : 'unknown';
    const relAge = item
      ? ageFrom(
          item.active ? item.started : item.ended || item.started,
          Date.now(),
          lang,
          projectClockOffsetMs,
        )
      : '';
    const outputText = helperOutput?.text ?? '';
    const outputSource = helperOutput?.source ?? (item?.active ? 'terminal' : 'helper-record');
    const promptText = helperOutput?.prompt || String(item?.record?.prompt ?? '').trim();
    const helperTranscriptItems =
      outputSource === 'transcript' && Array.isArray(helperOutput?.items) ? helperOutput.items : [];
    const helperTranscriptTurns: MobileTranscriptTurn[] =
      helperTranscriptItems.length > 0
        ? reconcileThreadSessionTurns(helperTranscriptItems, [], {
            lang,
            clockOffsetMs: projectClockOffsetMs,
          }).turns.map((tr): MobileTranscriptTurn => {
            if (tr.role !== 'user') return tr;
            const { pending: _unused, ...base } = tr;
            return base;
          })
        : [];
    const helperConclusionText =
      outputSource === 'transcript' ? (helperOutput?.conclusionText ?? '').trim() : '';

    const helperHeaderBlock = (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            paddingBottom: 12,
            borderBottom: '1px solid var(--m-line)',
          }}
        >
          <h2
            data-testid={isExiting ? undefined : 'mobile-helper-full-title'}
            className="selectable-text"
            style={{
              margin: 0,
              fontSize: 17,
              fontWeight: 700,
              color: 'var(--m-ink)',
              lineHeight: 1.38,
              letterSpacing: '-0.015em',
              wordBreak: 'break-word',
            }}
          >
            {item?.name || rawKey}
          </h2>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 8,
              fontSize: 12,
              color: 'var(--m-ink-2)',
            }}
          >
            {item && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span
                  aria-hidden="true"
                  className={item.active && item.status === 'working' ? 'm-dot-working' : undefined}
                  style={getMobileDotStyle(dotState)}
                />
                <span
                  style={{
                    fontWeight: 600,
                    color: item.status === 'blocked' ? 'var(--m-dot-wait)' : 'var(--m-ink)',
                  }}
                >
                  {helperStateText(item)}
                </span>
              </span>
            )}
            {item?.modelBadge && <span>{item.modelBadge}</span>}
            {item?.shortAddress && (
              <span
                className="font-mono"
                style={{
                  padding: '1px 6px',
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--m-surface-2)',
                  fontSize: 11,
                  color: 'var(--m-ink-2)',
                }}
              >
                {item.shortAddress}
              </span>
            )}
            {relAge && (
              <span className="font-mono tabular-nums" style={{ color: 'var(--m-ink-3)' }}>
                {relAge}
              </span>
            )}
            {!isExiting && (
              <button
                type="button"
                data-testid="mobile-helper-refresh-btn"
                className="m-press-pill"
                onClick={() => void reloadHelperOutput({ silent: false })}
                aria-label={t(lang, 'helperRefresh')}
                style={{
                  marginLeft: 'auto',
                  height: 26,
                  padding: '0 10px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  color: 'var(--m-ink-2)',
                  fontSize: 11.5,
                  fontWeight: 500,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                }}
              >
                <RefreshCw size={11.5} className={helperLoading ? 'spinner' : undefined} />
                <span>{t(lang, 'helperRefresh')}</span>
              </button>
            )}
          </div>

          {item?.taskId && !isExiting && (
            <button
              type="button"
              data-testid="mobile-helper-open-thread-btn"
              className="m-press-pill"
              onClick={() => {
                setAgentKey('');
                setAgentMemory(null);
                userPickedSubTabRef.current = false;
                setSubTabDir('none');
                setThreadSubTab(resolveDefaultThreadSubTab(item.taskId));
                pushDrill({ kind: 'thread', taskId: item.taskId }, true);
              }}
              style={{
                alignSelf: 'flex-start',
                maxWidth: '100%',
                height: 30,
                padding: '0 11px',
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-surface-2)',
                border: '1px solid var(--m-line)',
                color: 'var(--m-ink)',
                fontSize: 12,
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <span style={{ color: 'var(--m-ink-2)', flexShrink: 0 }}>
                {t(lang, 'helperParentThread')}
              </span>
              <span
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {[item.taskNumTag, item.taskTitle].filter(Boolean).join(' ')}
              </span>
              <ChevronRight size={13} style={{ color: 'var(--m-ink-3)', flexShrink: 0 }} />
            </button>
          )}
        </div>

        <div
          data-testid={isExiting ? undefined : 'mobile-helper-output-source'}
          style={{
            fontSize: 11.5,
            fontWeight: 500,
            color: 'var(--m-ink-3)',
            padding: '0 2px',
          }}
        >
          {outputSource === 'transcript'
            ? zh
              ? '结构化对话记录'
              : 'Structured conversation'
            : outputSource === 'terminal'
              ? t(lang, 'helperLiveOutput')
              : t(lang, 'helperResultSummary')}
        </div>

        {promptText && outputSource !== 'terminal' && outputSource !== 'transcript' && (
          <div
            className="selectable-text"
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--radius-modal)',
              backgroundColor: 'var(--m-surface-2)',
              border: '1px solid var(--m-line)',
              fontSize: 12.5,
              lineHeight: 1.5,
              color: 'var(--m-ink-2)',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {promptText}
          </div>
        )}
      </div>
    );

    if (outputSource === 'transcript' && helperTranscriptTurns.length > 0) {
      return (
        <div
          data-testid={isExiting ? 'mobile-helper-detail-exiting' : 'mobile-helper-detail'}
          style={{
            flex: 1,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          <MobileTranscriptStream
            scrollScopeKey={`${projectChats.hostId}:helper:${helperCacheKey}`}
            turns={helperTranscriptTurns}
            pm={activePm}
            tasks={combinedTasks}
            enableBareThreads={false}
            baseRoot="repo"
            machine={machine}
            lang={lang}
            isWorking={Boolean(item?.active && item.status === 'working')}
            hasEarlier={Boolean(helperOutput?.earlier && (helperOutput?.from ?? 0) > 0)}
            loadingEarlier={helperLoadingEarlier}
            earlierLoadedCount={helperOutput?.earlierLoadedCount ?? 0}
            onLoadEarlier={() => void handleLoadEarlierHelperOutput()}
            padding="12px 18px 26px"
            streamTestId={isExiting ? undefined : 'mobile-helper-transcript-scroll'}
            toolsTestIdPrefix="mobile-helper-tools"
            thinkingTestIdPrefix="mobile-helper-thinking"
            loadEarlierTestId={isExiting ? undefined : 'mobile-helper-load-earlier'}
            assistantAuthorLabel={item?.name || 'Helper'}
            topSlot={helperHeaderBlock}
            expandedTools={helperExpandedTools}
            onToggleTool={(partKey) =>
              setHelperExpandedTools((prev) => ({
                ...prev,
                [partKey]: !prev[partKey],
              }))
            }
            tailNotice={
              helperConclusionText ? (
                <div
                  data-testid={isExiting ? undefined : 'mobile-helper-summary-body'}
                  className="mobile-markdown-prose selectable-text"
                  style={{
                    marginTop: 6,
                    padding: '12px 13px',
                    borderRadius: 'var(--radius-modal)',
                    backgroundColor: 'var(--m-surface)',
                    border: '1px solid var(--m-line-strong)',
                  }}
                >
                  <ChatMarkdown
                    markdown={helperConclusionText}
                    pm={activePm}
                    tasks={combinedTasks}
                    lang={lang}
                    machine={machine}
                  />
                </div>
              ) : null
            }
          />
        </div>
      );
    }

    return (
      <div
        data-testid={isExiting ? 'mobile-helper-detail-exiting' : 'mobile-helper-detail'}
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div
          className="scrollbar-hidden"
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            overscrollBehaviorY: 'contain',
            WebkitOverflowScrolling: 'touch',
            padding: '12px 18px 26px',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
          }}
        >
          {helperHeaderBlock}

          {helperLoading && !outputText ? (
            <div
              style={{
                padding: '24px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                color: 'var(--m-ink-2)',
                fontSize: 13,
              }}
            >
              <Loader2 size={15} className="spinner" />
              <span>{t(lang, 'helperLoading')}</span>
            </div>
          ) : helperError && !outputText ? (
            <div
              data-testid={isExiting ? undefined : 'mobile-helper-error'}
              style={{
                padding: '16px 14px',
                borderRadius: 'var(--radius-modal)',
                backgroundColor: 'var(--m-surface)',
                border: '1px solid var(--m-line-strong)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 10,
                textAlign: 'center',
              }}
            >
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 13,
                  fontWeight: 500,
                  color: 'var(--m-dot-warn)',
                }}
              >
                <AlertCircle size={14} style={{ flexShrink: 0 }} />
                <span>{t(lang, 'helperLoadFailed')}</span>
              </div>
              <div
                className="font-mono"
                style={{
                  fontSize: 11.5,
                  color: 'var(--m-ink-3)',
                  lineHeight: 1.45,
                  wordBreak: 'break-word',
                  maxWidth: '100%',
                }}
              >
                {helperError}
              </div>
              <button
                type="button"
                data-testid={isExiting ? undefined : 'mobile-helper-retry-btn'}
                className="m-press-pill"
                onClick={() => void reloadHelperOutput({ silent: false })}
                style={{
                  height: 32,
                  padding: '0 14px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  border: '1px solid var(--m-line-strong)',
                  color: 'var(--m-ink)',
                  fontSize: 12.5,
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <RefreshCw size={12.5} className={helperLoading ? 'spinner' : undefined} />
                <span>{zh ? '重试读取' : 'Retry'}</span>
              </button>
            </div>
          ) : !outputText ? (
            <div
              style={{
                padding: '18px 0',
                textAlign: 'center',
                color: 'var(--m-ink-3)',
                fontSize: 13,
              }}
            >
              {t(lang, 'helperNoOutput')}
            </div>
          ) : outputSource === 'terminal' ? (
            <pre
              data-testid={isExiting ? undefined : 'mobile-helper-terminal-pre'}
              className="selectable-text font-mono"
              style={{
                margin: 0,
                padding: '12px 13px',
                borderRadius: 'var(--radius-modal)',
                backgroundColor: 'var(--m-surface)',
                border: '1px solid var(--m-line)',
                fontSize: 12,
                lineHeight: 1.5,
                color: 'var(--m-ink)',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                overflowX: 'auto',
              }}
            >
              {outputText}
            </pre>
          ) : (
            <div
              data-testid={isExiting ? undefined : 'mobile-helper-summary-body'}
              className="mobile-markdown-prose selectable-text"
              style={{
                padding: '12px 13px',
                borderRadius: 'var(--radius-modal)',
                backgroundColor: 'var(--m-surface)',
                border: '1px solid var(--m-line)',
              }}
            >
              <ChatMarkdown
                markdown={outputText}
                pm={activePm}
                tasks={combinedTasks}
                lang={lang}
                machine={machine}
              />
            </div>
          )}
        </div>
      </div>
    );
  };

  const drillTitle =
    drill.kind === 'diff'
      ? zh
        ? '改动详情'
        : 'Changes Diff'
      : drill.kind === 'thread'
        ? inspectedTask?.title || drill.taskId
        : drill.kind === 'helper'
          ? inspectedHelper?.name || drill.helperKey
          : drill.kind === 'doc'
            ? drill.title
            : drill.kind === 'mirror'
              ? zh
                ? '桌面镜像'
                : 'Desktop Mirror'
              : '';

  const activeTabIndex = activeTab === 'threads' ? 0 : activeTab === 'library' ? 1 : 2;
  const indexState: 'active' | 'behind' = drill.kind === 'index' ? 'active' : 'behind';

  const detailDrill: DetailDrill | null =
    drill.kind === 'thread' ||
    drill.kind === 'helper' ||
    drill.kind === 'doc' ||
    drill.kind === 'mirror'
      ? drill
      : drill.kind === 'diff'
        ? { kind: 'thread', taskId: drill.taskId }
        : exitingDetail;

  const detailState: 'active' | 'behind' | 'exiting' | null =
    drill.kind === 'thread' ||
    drill.kind === 'helper' ||
    drill.kind === 'doc' ||
    drill.kind === 'mirror'
      ? 'active'
      : drill.kind === 'diff'
        ? 'behind'
        : exitingDetail
          ? 'exiting'
          : null;

  const diffTaskId: string | null = drill.kind === 'diff' ? drill.taskId : exitingDiffTaskId;
  const diffState: 'active' | 'exiting' | null =
    drill.kind === 'diff' ? 'active' : exitingDiffTaskId ? 'exiting' : null;

  const indexLayerClass = [
    'm-nav-layer',
    drillMotion !== 'none' ? 'm-nav-layer--animated' : '',
    indexState === 'active' ? 'm-nav-layer--active' : 'm-nav-layer--behind',
  ]
    .filter(Boolean)
    .join(' ');

  const detailLayerClass = [
    'm-nav-layer',
    'm-nav-layer--elevated',
    drillMotion !== 'none' ? 'm-nav-layer--animated' : '',
    detailState === 'exiting'
      ? 'm-nav-layer--pop-out'
      : detailState === 'behind'
        ? 'm-nav-layer--behind'
        : 'm-nav-layer--active',
    detailState === 'active' && drillMotion === 'push' ? 'm-nav-layer--push-in' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const diffLayerClass = [
    'm-nav-layer',
    'm-nav-layer--elevated',
    diffState === 'exiting' ? 'm-nav-layer--pop-out' : 'm-nav-layer--active',
    diffState === 'active' && drillMotion === 'push' ? 'm-nav-layer--push-in' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const headerMotionClass =
    drillMotion === 'push'
      ? 'm-header-enter-push'
      : drillMotion === 'pop'
        ? 'm-header-enter-pop'
        : undefined;

  const scrimClass =
    effectiveSheetAnim === 'entering'
      ? 'm-scrim--entering'
      : effectiveSheetAnim === 'closing'
        ? 'm-scrim--closing'
        : undefined;

  const surfaceClass =
    effectiveSheetAnim === 'entering'
      ? 'm-sheet--entering'
      : effectiveSheetAnim === 'closing'
        ? 'm-sheet--closing'
        : undefined;

  return (
    <div
      data-testid="mobile-workbench-sheet"
      data-sheet-state={effectiveSheetAnim}
      style={{
        position: 'fixed',
        top: sheetKeyboard.viewportTop,
        left: 0,
        right: 0,
        bottom: sheetKeyboard.bottomOffset,
        zIndex: 200,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'flex-end',
        pointerEvents: effectiveSheetAnim === 'closing' ? 'none' : 'auto',
      }}
    >
      {/* Calm Scrim Backdrop */}
      <div
        ref={backdropRef}
        data-testid="workbench-backdrop"
        className={scrimClass}
        onClick={onClose}
        style={{
          position: 'absolute',
          inset: 0,
          backgroundColor: 'var(--m-scrim)',
        }}
      />

      {/* Multi-Detent Sheet Surface (`58dvh` <-> `92dvh`) */}
      <div
        ref={surfaceRef}
        data-testid="workbench-sheet-surface"
        data-detent={sheetKeyboard.isOpen ? 'full' : detent}
        data-sheet-state={effectiveSheetAnim}
        className={surfaceClass}
        onAnimationEnd={(e) => {
          if (e.target === e.currentTarget && effectiveSheetAnim === 'entering') {
            setSheetAnim('idle');
          }
        }}
        style={
          {
            position: 'relative',
            zIndex: 1,
            width: '100%',
            height: sheetHeight,
            maxHeight: 'calc(100% - max(16px, var(--mobile-safe-top, env(safe-area-inset-top))) - 8px)',
            backgroundColor: 'var(--m-sheet)',
            borderRadius: '30px 30px 0 0',
            borderTop: '1px solid var(--m-line-strong)',
            boxShadow: 'var(--shadow-sheet)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            color: 'var(--m-ink)',
            paddingBottom: sheetKeyboard.isOpen
              ? '8px'
              : 'var(--mobile-safe-bottom, env(safe-area-inset-bottom))',
            '--m-sheet-exit-from': `${exitFromY}px`,
            transition:
              effectiveSheetAnim !== 'idle'
                ? 'none'
                : 'height 260ms cubic-bezier(0.32, 0.72, 0, 1)',
          } as React.CSSProperties
        }
      >
        {/* Drag Pill Handle + Header Zone (always draggable) */}
        <div
          data-sheet-drag-zone="header"
          style={{
            display: 'flex',
            flexDirection: 'column',
            flexShrink: 0,
            touchAction: 'none',
          }}
        >
        <div
          data-testid="workbench-drag-handle"
          onClick={() => {
            if (Date.now() - lastSheetDragAtRef.current < 260) return;
            setDetent((prev) => (prev === 'half' ? 'full' : 'half'));
          }}
          style={{
            padding: '10px 0 5px',
            display: 'flex',
            justifyContent: 'center',
            cursor: 'grab',
            flexShrink: 0,
          }}
        >
          <span
            style={{
              width: 36,
              height: 4,
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-ink-3)',
              opacity: 0.4,
            }}
          />
        </div>

        {/* Top Bar: Segmented Control `[Threads | Library | Memory]` OR `‹` Drill-Down Bar */}
        <div
          data-testid="workbench-top-bar"
          style={{
            height: 48,
            padding: '4px 18px 8px',
            borderBottom: drill.kind !== 'index' ? '1px solid var(--m-line)' : 'none',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexShrink: 0,
            overflow: 'hidden',
          }}
        >
          {drill.kind === 'index' ? (
            <div
              key={`hdr-index-${navSeq}`}
              role="tablist"
              className={`m-segment-track${headerMotionClass ? ` ${headerMotionClass}` : ''}`}
              style={{
                flex: 1,
                minWidth: 0,
                gridTemplateColumns: onOpenTerminal ? 'repeat(4, 1fr)' : '1fr 1fr 1fr',
                gap: 0,
              }}
            >
              <span
                aria-hidden="true"
                className="m-segment-thumb"
                style={{
                  width: onOpenTerminal ? 'calc((100% - 4px) / 4)' : 'calc((100% - 4px) / 3)',
                  transform: `translate3d(${activeTabIndex * 100}%, 0, 0)`,
                }}
              />
              {(
                [
                  { id: 'threads' as const, label: zh ? '工作线程' : 'Threads' },
                  { id: 'library' as const, label: 'Library' },
                  { id: 'memory' as const, label: 'Memory' },
                ] as const
              ).map((seg) => {
                const active = activeTab === seg.id;
                return (
                  <button
                    key={seg.id}
                    type="button"
                    role="tab"
                    data-testid={`workbench-tab-${seg.id}`}
                    aria-selected={active}
                    className="m-segment-btn"
                    onClick={() => setActiveTab(seg.id)}
                    style={{
                      fontWeight: active ? 600 : 500,
                      color: active ? 'var(--m-ink)' : 'var(--m-ink-2)',
                    }}
                  >
                    {seg.label}
                  </button>
                );
              })}
              {onOpenTerminal && (
                <button
                  type="button"
                  role="tab"
                  data-testid="workbench-tab-terminal"
                  aria-selected={false}
                  className="m-segment-btn"
                  onClick={onOpenTerminal}
                  style={{
                    fontWeight: 500,
                    color: 'var(--m-ink-2)',
                    gap: 4,
                  }}
                >
                  <Terminal size={12.5} aria-hidden="true" />
                  <span>{zh ? '终端' : 'Terminal'}</span>
                </button>
              )}
            </div>
          ) : (
            <div
              key={`hdr-${drill.kind}-${navSeq}`}
              className={headerMotionClass}
              style={{
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
              }}
            >
              <button
                type="button"
                data-testid="workbench-back-btn"
                className="mobile-circle-btn"
                aria-label={zh ? '返回' : 'Back'}
                onClick={handleBackDrill}
              >
                <ChevronLeft size={18} />
              </button>

              <span
                data-testid="workbench-drill-title"
                style={{
                  display: 'block',
                  flex: 1,
                  minWidth: 0,
                  maxWidth: '100%',
                  fontSize: 14.5,
                  fontWeight: 600,
                  lineHeight: '22px',
                  color: 'var(--m-ink)',
                  textAlign: 'center',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {drillTitle}
              </span>
            </div>
          )}

          {drill.kind === 'index' && (
            <button
              type="button"
              data-testid="workbench-mirror-btn"
              className="mobile-circle-btn"
              aria-label={zh ? '桌面镜像' : 'Desktop Mirror'}
              title={zh ? '桌面镜像' : 'Desktop Mirror'}
              onClick={() => pushDrill({ kind: 'mirror' }, true)}
            >
              <Monitor size={15.5} />
            </button>
          )}

          <button
            type="button"
            data-testid="workbench-close-btn"
            className="mobile-circle-btn"
            aria-label={t(lang, 'close')}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
        </div>

        {/* Sheet Body: 3-Level iOS Push/Pop Navigation Stack */}
        <div
          ref={navViewportRef}
          data-testid="workbench-nav-viewport"
          data-drill-motion={drillMotion}
          className="m-nav-viewport"
        >
          {/* Level 0: Index Layer (Threads / Library / Memory) */}
          <div
            ref={indexLayerRef}
            data-testid="workbench-layer-index"
            data-layer-state={indexState}
            aria-hidden={indexState !== 'active'}
            className={indexLayerClass}
            style={{ zIndex: 1 }}
          >
            {activeTab === 'library' ? (
              renderLibraryIndex()
            ) : activeTab === 'memory' ? (
              renderMemoryIndex()
            ) : (
              /* Threads Index (Clean Hairline List) */
              <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            <div style={{ padding: '4px 18px 8px' }}>
              <div
                style={{
                  height: 36,
                  padding: '0 11px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 7,
                }}
              >
                <Search size={14} style={{ color: 'var(--m-ink-3)' }} />
                <input
                  type="text"
                  value={threadsQuery}
                  onChange={(e) => setThreadsQuery(e.target.value)}
                  placeholder={zh ? '筛选线程、#编号、分支…' : 'Filter threads, #num…'}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    background: 'transparent',
                    border: 'none',
                    outline: 'none',
                    fontSize: 16,
                    color: 'var(--m-ink)',
                  }}
                />
                {threadsQuery && (
                  <button
                    type="button"
                    onClick={() => setThreadsQuery('')}
                    style={{ color: 'var(--m-ink-3)' }}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
            </div>

            <div
              className="scrollbar-hidden"
              style={{
                flex: 1,
                minHeight: 0,
                overflowY: 'auto',
                overscrollBehaviorY: 'contain',
                WebkitOverflowScrolling: 'touch',
                padding: '2px 18px 24px',
                display: 'flex',
                flexDirection: 'column',
                gap: 14,
              }}
            >
              {threadSections.sections.every((s) => s.nodes.length === 0) &&
              !threadSections.archived.length && threadSections.finished.length === 0 &&
              totalFinishedDisplay === 0 &&
              filteredHelpers.length === 0 &&
              liveSessions.length === 0 ? (
                <div
                  style={{
                    padding: '32px 16px',
                    textAlign: 'center',
                    color: 'var(--m-ink-3)',
                    fontSize: 13.5,
                  }}
                >
                  {searchLoading ? t(lang, 'searching') : t(lang, 'noThreads')}
                </div>
              ) : null}

              {prioritizeHelpers && renderHelpersSection()}

              {threadSections.sections.map((sec) => {
                if (!sec.nodes.length) return null;
                const expanded = isSectionExpanded(sec.key, true);
                return (
                  <section
                    key={sec.key}
                    data-testid={`mobile-threads-group-${sec.key}`}
                    style={{ display: 'flex', flexDirection: 'column' }}
                  >
                    <CollapsibleGroupHeader
                      variant="mobile"
                      tone={sec.key === 'waiting' ? 'blocked' : 'default'}
                      testId={`mobile-threads-group-toggle-${sec.key}`}
                      title={sec.label}
                      count={sec.nodes.length}
                      expanded={expanded}
                      onToggle={() => toggleSection(sec.key, true)}
                    />
                    {expanded && (
                      <div style={{ display: 'flex', flexDirection: 'column' }}>
                        {sec.nodes.map((node) => renderThreadRowItem(node, 0))}
                      </div>
                    )}
                  </section>
                );
              })}

              {!prioritizeHelpers && renderHelpersSection()}

              {/* Project-linked Temp Sessions (separate from tasks) */}
              {activePm && !activePm.archived && (() => {
                const tempSessionsExpanded = isSectionExpanded('temp_sessions', true);
                return (
                  <section
                    data-testid="mobile-project-temp-sessions-section"
                    style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
                  >
                    <CollapsibleGroupHeader
                      variant="mobile"
                      testId="mobile-threads-group-toggle-temp_sessions"
                      icon={<NoWorkspaceIcon size={12} color="currentColor" />}
                      title={t(lang, 'quickProjectSectionTitle')}
                      count={projectTempSessions.length}
                      expanded={tempSessionsExpanded}
                      onToggle={() => toggleSection('temp_sessions', true)}
                      trailingAction={
                        onNewProjectQuickSession ? (
                          <button
                            type="button"
                            data-testid="mobile-project-new-temp-session-btn"
                            className="m-press-pill"
                            onClick={() =>
                              onNewProjectQuickSession(activeProjectSlug, activePm.machine || '')
                            }
                            style={{
                              height: 24,
                              padding: '0 9px',
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor: 'var(--m-surface-2)',
                              border: '1px solid var(--m-line)',
                              color: 'var(--m-ink)',
                              fontSize: 11.5,
                              fontWeight: 600,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 3,
                            }}
                          >
                            <Plus size={11.5} />
                            <span>{t(lang, 'quickNewForProject')}</span>
                          </button>
                        ) : undefined
                      }
                    />

                    {tempSessionsExpanded &&
                      (projectTempSessions.length === 0 ? (
                        <div
                          style={{
                            padding: '8px 2px',
                            fontSize: 12.5,
                            color: 'var(--m-ink-3)',
                            borderBottom: '1px solid var(--m-line)',
                          }}
                        >
                          {t(lang, 'quickNoProjectSessions')}
                        </div>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column' }}>
                          {projectTempSessions.map((q) => {
                            const qm = quickSessionMachine(q);
                            const rel = ageFrom(
                              Number(q.last_active_ms || q.last_activity_ms) || q.updated_at,
                              Date.now(),
                              lang,
                              machineClockOffsetMs(mergedState, qm),
                            );
                            const dotStyle: React.CSSProperties =
                              q.status === 'blocked'
                                ? {
                                    width: 7,
                                    height: 7,
                                    borderRadius: 'var(--radius-pill)',
                                    backgroundColor: 'var(--m-dot-wait)',
                                    flexShrink: 0,
                                  }
                                : q.status === 'working'
                                  ? {
                                      width: 7,
                                      height: 7,
                                      borderRadius: 'var(--radius-pill)',
                                      backgroundColor: 'var(--m-dot-work)',
                                      flexShrink: 0,
                                    }
                                  : {
                                      width: 7,
                                      height: 7,
                                      borderRadius: 'var(--radius-pill)',
                                      border: '1.5px solid var(--m-ink-3)',
                                      flexShrink: 0,
                                    };
                            return (
                              <button
                                key={q.id}
                                type="button"
                                data-testid={`mobile-project-temp-row-${q.id}`}
                                className="m-press-row"
                                onClick={() => onOpenQuickSession?.(q.id, q)}
                                style={{
                                  width: '100%',
                                  minHeight: 46,
                                  padding: '8px 0',
                                  borderBottom: '1px solid var(--m-line)',
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 10,
                                  textAlign: 'left',
                                }}
                              >
                                <span style={dotStyle} />
                                <div style={{ flex: 1, minWidth: 0 }}>
                                  <div
                                    style={{
                                      fontSize: 14,
                                      fontWeight: 500,
                                      color: 'var(--m-ink)',
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                  >
                                    {q.title}
                                  </div>
                                  <div
                                    className="font-mono tabular-nums"
                                    style={{
                                      fontSize: 11.5,
                                      color: 'var(--m-ink-3)',
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                  >
                                    {quickEngineDisplay(q)}
                                    {rel ? ` · ${rel}` : ''}
                                  </div>
                                </div>
                                <ChevronRight size={14} style={{ color: 'var(--m-ink-3)', flexShrink: 0 }} />
                              </button>
                            );
                          })}
                        </div>
                      ))}
                  </section>
                );
              })()}
              {liveSessions.length > 0 && !threadsQuery.trim() && (() => {
                const sessionsExpanded = isSectionExpanded('sessions', true);
                return (
                  <section
                    data-testid="mobile-threads-group-sessions"
                    style={{ display: 'flex', flexDirection: 'column' }}
                  >
                    <CollapsibleGroupHeader
                      variant="mobile"
                      testId="mobile-threads-group-toggle-sessions"
                      title={zh ? '活跃会话' : t(lang, 'groupSessions')}
                      count={liveSessions.length}
                      expanded={sessionsExpanded}
                      onToggle={() => toggleSection('sessions', true)}
                    />
                    {sessionsExpanded && (
                      <div style={{ display: 'flex', flexDirection: 'column' }}>
                        {liveSessions.map((term) => {
                          const st = terminalLiveStatus(term);
                          const label =
                            term.title ||
                            term.name ||
                            term.foreground?.name ||
                            term.cwd.split('/').pop() ||
                            term.address;
                          return (
                            <div
                              key={term.address}
                              style={{
                                minHeight: 46,
                                padding: '8px 0',
                                borderBottom: '1px solid var(--m-line)',
                                display: 'flex',
                                alignItems: 'center',
                                gap: 10,
                              }}
                            >
                              <Terminal size={14} style={{ color: 'var(--m-ink-2)', flexShrink: 0 }} />
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div
                                  style={{
                                    fontSize: 14,
                                    fontWeight: 500,
                                    color: 'var(--m-ink)',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  {label}
                                </div>
                                {term.cwd && (
                                  <div
                                    className="font-mono"
                                    style={{
                                      fontSize: 11,
                                      color: 'var(--m-ink-3)',
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                  >
                                    {term.cwd}
                                  </div>
                                )}
                              </div>
                              <span
                                style={{
                                  width: 7,
                                  height: 7,
                                  borderRadius: 'var(--radius-pill)',
                                  backgroundColor:
                                    st === 'working'
                                      ? 'var(--m-dot-work)'
                                      : st === 'blocked'
                                        ? 'var(--m-dot-wait)'
                                        : 'var(--m-ink-3)',
                                  flexShrink: 0,
                                }}
                              />
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                );
              })()}

              {(totalFinishedDisplay > 0 || threadSections.finished.length > 0) && (
                <section
                  data-testid="mobile-threads-group-finished"
                  style={{ display: 'flex', flexDirection: 'column' }}
                >
                  <CollapsibleGroupHeader
                    variant="mobile"
                    testId="mobile-threads-finished-toggle"
                    countTestId="mobile-threads-finished-count"
                    title={t(lang, 'groupFinished')}
                    count={
                      threadsQuery.trim()
                        ? threadSections.finished.length
                        : totalFinishedDisplay
                    }
                    expanded={finishedOpen}
                    onToggle={() => {
                      const next = toggleSection('finished', false);
                      if (next && extraFinished.length === 0 && !loadingFinished) {
                        void loadFinishedPage(0);
                      }
                    }}
                  />
                  {finishedOpen && (
                    <>
                      {loadingFinished && threadSections.finished.length === 0 && (
                        <div style={{ padding: '12px 0', textAlign: 'center', color: 'var(--m-ink-3)' }}>
                          <Loader2 size={15} className="spinner" />
                        </div>
                      )}
                      {threadSections.finished.map((fin: TaskRecord | ProjectThreadRow) =>
                        renderThreadRowItem(fin as ProjectThreadRow, 0),
                      )}
                      {finishedMore && !threadsQuery.trim() && (
                        <button
                          type="button"
                          data-testid="mobile-threads-load-more-finished"
                          disabled={loadingFinished}
                          onClick={() => void loadFinishedPage(extraFinished.length)}
                          style={{
                            width: '100%',
                            height: 36,
                            marginTop: 6,
                            borderRadius: 'var(--radius-xl)',
                            backgroundColor: 'var(--m-surface-2)',
                            fontSize: 12.5,
                            fontWeight: 500,
                            color: 'var(--m-ink-2)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: 6,
                          }}
                        >
                          {loadingFinished && <Loader2 size={13} className="spinner" />}
                          <span>{t(lang, 'loadMore')}</span>
                        </button>
                      )}
                    </>
                  )}
                </section>
              )}
              {threadSections.archived.length > 0 && (() => {
                const archivedExpanded = isSectionExpanded('archived', false);
                return (
                  <section
                    data-testid="mobile-threads-archived"
                    style={{ display: 'flex', flexDirection: 'column' }}
                  >
                    <CollapsibleGroupHeader
                      variant="mobile"
                      testId="mobile-threads-archived-toggle"
                      title={t(lang, 'archivedTitle')}
                      count={taskTree.archivedCount}
                      expanded={archivedExpanded}
                      onToggle={() => toggleSection('archived', false)}
                    />
                    {archivedExpanded && (
                      <div style={{ display: 'flex', flexDirection: 'column' }}>
                        {threadSections.archived.map((row) => renderThreadRowItem(row))}
                        {taskTree.archivedCount > taskTree.archived.length && (
                          <small style={{ padding: '6px 0', fontSize: 11.5, color: 'var(--m-ink-3)' }}>
                            {t(lang, 'archivePreviewLimit', taskTree.archived.length)}
                          </small>
                        )}
                      </div>
                    )}
                  </section>
                );
              })()}
            </div>
          </div>
            )}
          </div>

          {/* Level 1: Thread Detail / Helper Detail / Doc Reader Layer */}
          {detailDrill && detailState && (
            <div
              ref={detailLayerRef}
              key={
                detailDrill.kind === 'thread'
                  ? `detail-thread-${detailDrill.taskId}`
                  : detailDrill.kind === 'helper'
                    ? `detail-helper-${detailDrill.helperKey}`
                    : detailDrill.kind === 'mirror'
                      ? 'detail-mirror'
                      : `detail-doc-${detailDrill.root}-${detailDrill.path}`
              }
              data-testid="workbench-layer-detail"
              data-layer-state={detailState}
              aria-hidden={detailState !== 'active'}
              className={detailLayerClass}
              onAnimationEnd={handleNavPushAnimationEnd}
              style={{ zIndex: 2 }}
            >
              {detailDrill.kind === 'thread' ? (
                renderThreadDetail(detailDrill.taskId, detailState === 'exiting')
              ) : detailDrill.kind === 'helper' ? (
                renderHelperDetail(detailDrill.helperKey, detailState === 'exiting')
              ) : detailDrill.kind === 'mirror' ? (
                <WorkbenchMirrorView
                  pm={activePm ?? null}
                  pmTerm={
                    activePm
                      ? terminalFor({ ...activePm, type: 'pm' }, terminals, activePm.machine) ?? null
                      : null
                  }
                  projectSlug={slug}
                  compact
                  lang={lang}
                  onInserted={onClose}
                />
              ) : (
                renderDocReader(detailDrill, detailState === 'exiting')
              )}
            </div>
          )}

          {/* Level 2: Diff Layer */}
          {diffTaskId && diffState && (
            <div
              ref={diffLayerRef}
              key={`diff-${diffTaskId}`}
              data-testid="workbench-layer-diff"
              data-layer-state={diffState}
              aria-hidden={diffState !== 'active'}
              className={diffLayerClass}
              onAnimationEnd={handleNavPushAnimationEnd}
              style={{ zIndex: 3 }}
            >
              <MobileDiffView
                backRef={diffBackRef}
                slug={slug}
                sourceTaskId={
                  inspectedSourceTaskId || resolveMobileSourceTaskId(null, diffTaskId, machine)
                }
                machine={effectiveTaskMachine}
                branchFallback={inspectedTask?.branch}
                baseFallback={inspectedTask?.base}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default MobileWorkbenchSheet;
