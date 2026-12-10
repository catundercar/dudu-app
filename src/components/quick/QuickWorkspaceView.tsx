import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Archive,
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  FileText,
  FolderOpen,
  FolderPlus,
  Link2,
  Loader2,
  MoreHorizontal,
  PanelLeft,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Terminal,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type {
  QuestionAnswerItem,
  QuickHandoffResponse,
  QuickSessionRecord,
  StagedAttachment,
} from '../../bridge/types';
import {
  ageFrom,
  buildQuickDisplayTurns,
  buildQuickHandoffArgs,
  buildQuickLinkArgs,
  buildQuickQuestionCard,
  buildQuickSendArgs,
  buildQuickStartArgs,
  buildQuickTurnQuestionCard,
  buildQuickUnlinkArgs,
  closeSidePanel,
  contextShort,
  draftKey,
  engineLabel,
  extractQuickQuestion,
  fileName,
  filterQuickSessionsByScope,
  formatHcErrorMessage,
  formatMachineTag,
  formatQuickExecError,
  formatQuickQuestionAnswersSummary,
  isInlineQuickQuestionSuperseded,
  isQuickPromptInTurns,
  isQuickSessionArchived,
  machineClockOffsetMs,
  makeClientMsgId,
  type OptimisticQuickPrompt,
  projectDisplayName,
  QUICK_ENGINE_PRESETS,
  type QuestionCardPart,
  type QuestionSubmissionItem,
  type QuickScopeFilter,
  quickAttachmentPlaceholderText,
  quickLinkedProjectsSummary,
  quickProjectSlugForPm,
  quickQuestionFingerprint,
  quickSessionMachine,
  quickSessionProjectName,
  quickSessionProjectSlug,
  quickSessionSourceId,
  type QuoteItem,
  readQuickPrefs,
  resolveConversationCapabilities,
  resolveQuestionStepIndex,
  resolveQuickLiveState,
  resolveQuickPendingDelivery,
  saveQuickPrefs,
  splitArchivedQuickSessions,
  t,
} from '../../domain';
import { copyMenuText } from '../../domain/clipboard';
import { useApp } from '../../state/AppContext';
import { MobileAttachButton } from '../mobile/MobileAttachButton';
import {
  transcriptConversations,
  useTranscriptConversation,
} from '../../state/conversationStore';
import {
  Composer,
  type ComposerSubmitPayload,
  type ComposerSubmitResult,
} from '../conversation/Composer';
import { TranscriptConversationStream } from '../conversation/ConversationStream';
import {
  InlineQuoteRemarkPopover,
  type InlineRemarkAnchorRect,
  type InlineRemarkRequest,
  inlineRemarkAnchorKey,
  isImeComposingKeyEvent,
  shouldCloseInlineRemarkOnScroll,
} from '../conversation/InlineQuoteRemarkPopover';
import {
  buildMultiQuoteOutgoingMessage,
  type IncomingQuotePush,
} from '../conversation/quoteStack';
import { StagedAttachmentChip } from '../shared/AttachmentChips';
import { QuestionCard } from '../shared/QuestionCard';
import { useContextMenu } from '../ui';
import { NoWorkspaceIcon } from './NoWorkspaceIcon';
import { PromoteQuickModal } from './PromoteQuickModal';
import {
  QuickComposerErrorBar,
  QuickStatusBadge,
  QuickStreamTailStatus,
} from './QuickFeedback';
import {
  handleQuickContainerDrop,
  handleQuickTextareaPaste,
  mergeUniqueAttachments,
  resolveQuickAttachmentsDir,
  stageQuickBrowserFiles,
  stageQuickPaths,
} from './useQuickAttachments';

export interface QuickWorkspaceViewProps {
  rightSlot?: (viewWidth: number) => React.ReactNode;
}

export const QuickWorkspaceView: React.FC<QuickWorkspaceViewProps> = ({ rightSlot }) => {
  const {
    hostId,
    lang,
    adaptiveLayout,
    bootstrap,
    mergedState,
    terminals,
    machines,
    quickLedgerTick,
    remoteTick,
    sidebarCollapsed,
    toggleSidebar,
    activeQuickId,
    openQuickTabIds,
    quickComposerFocusTick,
    quickNewProjectPrefill,
    selectQuickSession,
    closeQuickTab,
    selectProject,
    searchOpen,
    setSearchOpen,
    sidePanel,
    dispatchSidePanel,
    openWorkbenchTool,
    openLocalFileInPanel,
    refreshAll,
    refreshRemote,
    refreshTerminals,
  } = useApp();

  const zh = lang === 'zh';
  const useBrowserFilePicker =
    adaptiveLayout.isTouchAdaptive ||
    tauriBridge.isIosOrMobilePlatform() ||
    tauriBridge.isRemoteModeActive();
  const openMenu = useContextMenu();

  // ---- Workspace Width Measurement (Single-Horizon Layout) ----
  const workspaceRootRef = useRef<HTMLDivElement | null>(null);
  const [workspaceViewWidth, setWorkspaceViewWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );
  useEffect(() => {
    const el = workspaceRootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const w = el.clientWidth;
      if (w > 0) setWorkspaceViewWidth(w);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const isCompactHeader = workspaceViewWidth > 0 && workspaceViewWidth < 640;

  // ---- Session List & Optimistic Sessions (P0-6 fixed) ----
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const [hiddenTabIds, setHiddenTabIds] = useState<string[]>([]);
  const [optimisticSessions, setOptimisticSessions] = useState<Record<string, QuickSessionRecord>>(
    {},
  );

  // P0-6: Clear optimistic sessions on host switch and prune whenever mergedState catches up
  useEffect(() => {
    setOptimisticSessions({});
  }, [hostId]);

  useEffect(() => {
    const realIds = new Set((mergedState.quick_sessions ?? []).map((q) => q.id));
    setOptimisticSessions((prev) => {
      const remaining = Object.entries(prev).filter(([id]) => !realIds.has(id));
      return remaining.length === Object.keys(prev).length ? prev : Object.fromEntries(remaining);
    });
  }, [mergedState.quick_sessions]);

  const allMergedQuick = useMemo(() => {
    const byId = new Map<string, QuickSessionRecord>();
    for (const q of mergedState.quick_sessions ?? []) byId.set(q.id, q);
    for (const [id, q] of Object.entries(optimisticSessions)) {
      if (!byId.has(id)) byId.set(id, q);
    }
    return Array.from(byId.values());
  }, [mergedState.quick_sessions, optimisticSessions]);

  const { active: activeQuickRows, archived: archivedQuickRows } = useMemo(
    () => splitArchivedQuickSessions(allMergedQuick),
    [allMergedQuick],
  );

  const tabSessions = useMemo(() => {
    const byId = new Map(allMergedQuick.map((q) => [q.id, q]));
    const out: QuickSessionRecord[] = [];
    const seen = new Set<string>();
    for (const id of openQuickTabIds) {
      const found = byId.get(id);
      if (found && !seen.has(found.id)) {
        out.push(found);
        seen.add(found.id);
      }
    }
    for (const q of activeQuickRows) {
      if (out.length >= 12) break;
      if (!seen.has(q.id) && !hiddenTabIds.includes(q.id)) {
        out.push(q);
        seen.add(q.id);
      }
    }
    return out.slice(0, 12);
  }, [allMergedQuick, openQuickTabIds, activeQuickRows, hiddenTabIds]);

  const activeSession = useMemo(
    () => (activeQuickId ? allMergedQuick.find((q) => q.id === activeQuickId) ?? null : null),
    [allMergedQuick, activeQuickId],
  );

  const sourceId = activeSession ? quickSessionSourceId(activeSession) : '';
  const machine = activeSession ? quickSessionMachine(activeSession) : '';

  const activeProjects = useMemo(
    () => mergedState.pms.filter((p) => !p.archived),
    [mergedState.pms],
  );
  const activeLinkedSlug = quickSessionProjectSlug(activeSession);
  const activeLinkedName = quickSessionProjectName(activeSession, mergedState.pms);
  const activeLinkedPm = useMemo(() => {
    if (!activeLinkedSlug) return null;
    return (
      activeProjects.find(
        (p) =>
          String(p.machine ?? '').trim() === machine &&
          quickProjectSlugForPm(p) === activeLinkedSlug,
      ) ??
      activeProjects.find((p) => quickProjectSlugForPm(p) === activeLinkedSlug) ??
      null
    );
  }, [activeLinkedSlug, activeProjects, machine]);

  const linkedTasks = useMemo(
    () => (activeLinkedPm ? mergedState.tasks.filter((tk) => tk.pm === activeLinkedPm.name) : []),
    [activeLinkedPm, mergedState.tasks],
  );

  const linkableProjectsForActive = useMemo(
    () => activeProjects.filter((p) => String(p.machine ?? '').trim() === machine),
    [activeProjects, machine],
  );

  const caps = useMemo(
    () =>
      resolveConversationCapabilities('quick', {
        hasLinkedProject: Boolean(activeLinkedPm),
        archived: isQuickSessionArchived(activeSession),
      }),
    [activeLinkedPm, activeSession],
  );

  const activeLiveState = useMemo(
    () => resolveQuickLiveState(activeSession, terminals),
    [activeSession, terminals],
  );

  const clockOffsetMs = useMemo(
    () => machineClockOffsetMs(mergedState, machine || undefined),
    [mergedState, machine],
  );

  // ---- Refs for Race Safety (P0-5) ----
  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const activeQuickIdRef = useRef<string | null>(activeQuickId);
  activeQuickIdRef.current = activeQuickId;
  const prevEffectiveStatusRef = useRef<string>('');
  const lastFailedReplyRef = useRef<{
    quickId: string;
    rawText: string;
    prompt: OptimisticQuickPrompt;
    attachments: string[];
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // ---- Overview / New Session Composer State ----
  const [newDraft, setNewDraft] = useState('');
  const [newMachine, setNewMachine] = useState<string>(() => readQuickPrefs(hostId).machine);
  const [newPresetId, setNewPresetId] = useState<string>(() => readQuickPrefs(hostId).presetId);
  const [newProjectSlug, setNewProjectSlug] = useState<string>('');
  const [newAttachments, setNewAttachments] = useState<StagedAttachment[]>([]);
  const [newStagingBusy, setNewStagingBusy] = useState(false);
  const [newDragOver, setNewDragOver] = useState(false);
  const [newFocused, setNewFocused] = useState(false);
  const [newSending, setNewSending] = useState(false);
  const [newError, setNewError] = useState('');
  const [scopeFilter, setScopeFilter] = useState<QuickScopeFilter>('all');
  const [listFilter, setListFilter] = useState<'all' | 'local' | 'remote' | `ssh:${string}`>('all');
  const [listQuery, setListQuery] = useState('');
  const [archivedOpen, setArchivedOpen] = useState(false);

  const newInputRef = useRef<HTMLTextAreaElement | null>(null);
  const newFileInputRef = useRef<HTMLInputElement | null>(null);
  const newComposingRef = useRef(false);
  const newCompEndAtRef = useRef(-Infinity);
  const newSendInFlightRef = useRef(false);

  // Sync host-scoped prefs when host changes
  useEffect(() => {
    const prefs = readQuickPrefs(hostId);
    setNewMachine(prefs.machine);
    setNewPresetId(prefs.presetId);
  }, [hostId]);

  useEffect(() => {
    if (quickNewProjectPrefill) {
      setNewProjectSlug(quickNewProjectPrefill.projectSlug || '');
      if (quickNewProjectPrefill.machine !== undefined) {
        setNewMachine(quickNewProjectPrefill.machine || '');
      }
    }
  }, [quickNewProjectPrefill]);

  useEffect(() => {
    if (!activeSession && quickComposerFocusTick > 0) {
      newInputRef.current?.focus();
    }
  }, [activeSession, quickComposerFocusTick]);

  // ---- Active Session UI State ----
  const [replyError, setReplyError] = useState('');
  const [pendingGraceTick, setPendingGraceTick] = useState(0);
  const [composerQuotesPush, setComposerQuotesPush] = useState<IncomingQuotePush | null>(null);
  const [composerFocusTick, setComposerFocusTick] = useState(0);
  const [clearDraftSignal, setClearDraftSignal] = useState<{
    nonce: number;
    matchText?: string;
  }>({ nonce: 0 });
  const [inlineRemark, setInlineRemark] = useState<InlineRemarkRequest | null>(null);
  const inlineRemarkScrollAccumRef = useRef(0);
  const [submittingQuestionKey, setSubmittingQuestionKey] = useState<string | null>(null);
  const [questionErrors, setQuestionErrors] = useState<Record<string, string>>({});
  const [answeredQuestions, setAnsweredQuestions] = useState<
    Record<string, { chosen: number; text: string }>
  >({});

  // Session-scoped Cmd+K search state
  const [quickSearchQuery, setQuickSearchQuery] = useState('');
  const [quickSearchIdx, setQuickSearchIdx] = useState(0);
  const [scrollRequest, setScrollRequest] = useState<{ key: string; nonce: number } | null>(null);
  const quickSearchInputRef = useRef<HTMLInputElement | null>(null);

  // Header & Modal State
  const [editingTitleId, setEditingTitleId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const [projectPopoverOpen, setProjectPopoverOpen] = useState(false);
  const [linkBusy, setLinkBusy] = useState(false);
  const [handoffModal, setHandoffModal] = useState<{
    target: 'pm' | 'library';
    note: string;
    docPath: string;
    submitting: boolean;
    error: string;
  } | null>(null);
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [promoteFocusFolder, setPromoteFocusFolder] = useState(false);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [actionNotice, setActionNotice] = useState<{ text: string; projectKey?: string } | null>(
    null,
  );

  const projectPopoverRef = useRef<HTMLDivElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  // Close popovers/modals cleanly on Escape and outside click
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (projectPopoverOpen) {
        setProjectPopoverOpen(false);
      } else if (moreOpen) {
        setMoreOpen(false);
      } else if (handoffModal && !handoffModal.submitting) {
        setHandoffModal(null);
      } else if (deleteTargetId) {
        setDeleteTargetId(null);
      } else if (searchOpen) {
        setSearchOpen(false);
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (projectPopoverOpen && projectPopoverRef.current && !projectPopoverRef.current.contains(target)) {
        setProjectPopoverOpen(false);
      }
      if (moreOpen && moreMenuRef.current && !moreMenuRef.current.contains(target)) {
        setMoreOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onPointerDown);
    };
  }, [projectPopoverOpen, moreOpen, handoffModal, deleteTargetId, searchOpen, setSearchOpen]);

  // Clear transient overlays on activeQuickId switch (never wiping saved drafts!)
  useEffect(() => {
    setReplyError('');
    setInlineRemark(null);
    inlineRemarkScrollAccumRef.current = 0;
    setSubmittingQuestionKey(null);
    setQuestionErrors({});
    setProjectPopoverOpen(false);
    setMoreOpen(false);
    if (lastFailedReplyRef.current && lastFailedReplyRef.current.quickId !== activeQuickId) {
      lastFailedReplyRef.current = null;
    }
  }, [activeQuickId]);

  useEffect(() => {
    if (searchOpen && activeSession) {
      window.setTimeout(() => quickSearchInputRef.current?.focus(), 0);
    }
  }, [searchOpen, activeSession]);

  const refreshQuickMachine = useCallback(
    async (targetMachine: string) => {
      if (targetMachine) await refreshRemote();
      else await refreshAll();
    },
    [refreshAll, refreshRemote],
  );

  // ---- Unified Conversation Store (LRU-32 + --before + #809 dedup) ----
  const handleFailedPromptReconciled = useCallback((reconciledPrompt: OptimisticQuickPrompt) => {
    const failed = lastFailedReplyRef.current;
    lastFailedReplyRef.current = null;
    setReplyError('');
    setClearDraftSignal((prev) => ({
      nonce: prev.nonce + 1,
      matchText: failed?.rawText ?? reconciledPrompt.text,
    }));
  }, []);

  const { store, snapshot } = useTranscriptConversation({
    hostId,
    mode: 'quick',
    sourceId: sourceId || null,
    machine: machine || null,
    pageLimit: 120,
    enabled: Boolean(sourceId),
    lang,
    clockOffsetMs,
    quickLedgerTick,
    remoteTick,
    shouldPoll: false,
    onFailedPromptReconciled: handleFailedPromptReconciled,
  });

  const turnsRes = snapshot.turnsRes;
  const optimisticPrompts = snapshot.optimisticPrompts;

  const turns = useMemo(
    () => buildQuickDisplayTurns(turnsRes, optimisticPrompts, { lang, clockOffsetMs }),
    [turnsRes, optimisticPrompts, lang, clockOffsetMs],
  );
  const turnsRef = useRef(turns);
  turnsRef.current = turns;

  const pendingDeliveryState = useMemo(
    () =>
      resolveQuickPendingDelivery({
        turnsResponse: turnsRes,
        optimisticPrompts,
        liveState: activeLiveState,
        lang,
        clockOffsetMs,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [turnsRes, optimisticPrompts, activeLiveState, lang, clockOffsetMs, pendingGraceTick],
  );

  useEffect(() => {
    if (!pendingDeliveryState.graceExpiresInMs || pendingDeliveryState.graceExpiresInMs <= 0) return;
    const timer = window.setTimeout(
      () => setPendingGraceTick((n) => n + 1),
      pendingDeliveryState.graceExpiresInMs + 25,
    );
    return () => window.clearTimeout(timer);
  }, [pendingDeliveryState.graceExpiresInMs]);

  useEffect(() => {
    const prev = prevEffectiveStatusRef.current;
    const cur = activeLiveState.status;
    prevEffectiveStatusRef.current = cur;
    if (!store || !sourceId) return;
    if (prev === 'working' && cur !== 'working') {
      void store.refresh({ silent: true });
      const expected = activeQuickId;
      const timer = window.setTimeout(() => {
        if (mountedRef.current && activeQuickIdRef.current === expected) {
          void store.refresh({ silent: true });
        }
      }, 1200);
      return () => window.clearTimeout(timer);
    }
  }, [activeLiveState.status, store, sourceId, activeQuickId]);

  const hasReconcilableFailedPrompt =
    Boolean(snapshot.lastFailedPrompt) &&
    !pendingDeliveryState.terminalExited &&
    !activeLiveState.isArchived;

  useEffect(() => {
    if (!store || !sourceId || (!pendingDeliveryState.shouldPoll && !hasReconcilableFailedPrompt)) {
      return;
    }
    const failedTsMs = snapshot.lastFailedPrompt?.tsMs ?? 0;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (
        !pendingDeliveryState.shouldPoll &&
        failedTsMs > 0 &&
        Date.now() - failedTsMs > 60_000
      ) {
        return;
      }
      void store.refresh({ silent: true });
    }, 2500);
    return () => window.clearInterval(timer);
  }, [
    store,
    sourceId,
    pendingDeliveryState.shouldPoll,
    hasReconcilableFailedPrompt,
    snapshot.lastFailedPrompt?.tsMs,
  ]);

  // ---- Session-Scoped Search Matches (Cmd+K) ----
  const searchTerms = useMemo(() => {
    const q = quickSearchQuery.trim();
    return searchOpen && q ? [q] : [];
  }, [searchOpen, quickSearchQuery]);

  const searchMatches = useMemo(() => {
    const q = quickSearchQuery.trim().toLowerCase();
    if (!searchOpen || !q) return [] as string[];
    const keys: string[] = [];
    for (const tr of turns) {
      if (tr.role === 'user') {
        if (tr.text.toLowerCase().includes(q)) keys.push(tr.key);
      } else {
        const matched = tr.parts.some(
          (p) =>
            (p.kind === 'text' && p.text.toLowerCase().includes(q)) ||
            (p.kind === 'thinking' && p.text.toLowerCase().includes(q)),
        );
        if (matched) keys.push(tr.key);
      }
    }
    return keys;
  }, [searchOpen, quickSearchQuery, turns]);

  useEffect(() => {
    setQuickSearchIdx(0);
  }, [quickSearchQuery, activeQuickId]);

  const jumpSearchMatch = useCallback(
    (delta: number) => {
      if (!searchMatches.length) return;
      const next = (quickSearchIdx + delta + searchMatches.length) % searchMatches.length;
      setQuickSearchIdx(next);
      setScrollRequest((prev) => ({ key: searchMatches[next], nonce: (prev?.nonce ?? 0) + 1 }));
    },
    [quickSearchIdx, searchMatches],
  );

  // ---- Attachments Dir for New-Session Overview Composer ----
  const attachmentsDir = useMemo(
    () => resolveQuickAttachmentsDir(mergedState.home || bootstrap?.ledgerHome),
    [mergedState.home, bootstrap?.ledgerHome],
  );

  const handleStageNewFiles = useCallback(
    async (files: File[]) => {
      if (!files.length) return;
      setNewStagingBusy(true);
      setNewError('');
      try {
        const res = await stageQuickBrowserFiles(files, {
          destDir: attachmentsDir,
          machine: newMachine || null,
          lang,
        });
        if (mountedRef.current) {
          if (res.staged.length > 0) {
            setNewAttachments((prev) => mergeUniqueAttachments(prev, res.staged));
          }
          if (res.error) setNewError(res.error);
        }
      } finally {
        if (mountedRef.current) setNewStagingBusy(false);
      }
    },
    [attachmentsDir, lang, newMachine],
  );

  const handlePickNewFiles = useCallback(async () => {
    if ((!tauriBridge.isTauri() || tauriBridge.isRemoteModeActive()) && newFileInputRef.current) {
      newFileInputRef.current.click();
      return;
    }
    try {
      const picked = await tauriBridge.pickFiles({ multiple: true });
      if (!mountedRef.current || !picked?.length) return;
      setNewStagingBusy(true);
      const res = await stageQuickPaths(picked, { destDir: attachmentsDir, lang });
      if (mountedRef.current) {
        if (res.staged.length > 0) {
          setNewAttachments((prev) => mergeUniqueAttachments(prev, res.staged));
        }
        if (res.error) setNewError(res.error);
      }
    } catch (err) {
      if (mountedRef.current) setNewError(formatHcErrorMessage(err));
    } finally {
      if (mountedRef.current) setNewStagingBusy(false);
    }
  }, [attachmentsDir, lang]);

  // ---- Create Quick Session ----
  const handleCreateQuick = useCallback(async () => {
    if (newSendInFlightRef.current || newSending) return;
    const attachPaths = newAttachments.map((a) => a.path);
    const clean =
      newDraft.trim() || (attachPaths.length > 0 ? quickAttachmentPlaceholderText(lang) : '');
    if (!clean) return;

    newSendInFlightRef.current = true;
    setNewSending(true);
    setNewError('');
    const targetMachine = newMachine || '';
    const msgId = makeClientMsgId(Date.now(), seqRef.current++);
    const optimisticAttachments = attachPaths.map((p) => ({ name: fileName(p), path: p }));

    try {
      const argv = buildQuickStartArgs({
        text: clean,
        presetId: newPresetId,
        project: newProjectSlug || undefined,
        msgId,
        attachments: attachPaths,
        asyncSend: true,
      });
      const res = await tauriBridge.pmExec(argv, targetMachine || null);
      if (res.code !== 0) {
        if (mountedRef.current) setNewError(formatQuickExecError(lang, 'start', res));
        return;
      }

      let rawId = '';
      let created: QuickSessionRecord | null = null;
      try {
        const parsed = JSON.parse(res.stdout.trim()) as {
          id?: string;
          session?: QuickSessionRecord;
        };
        rawId = String(parsed?.id || parsed?.session?.id || '').trim();
        if (parsed?.session) created = parsed.session;
      } catch {
        /* ignore */
      }

      const qualifiedId =
        targetMachine && rawId && !rawId.startsWith(`${targetMachine}/`)
          ? `${targetMachine}/${rawId}`
          : rawId;

      if (mountedRef.current) {
        setNewDraft('');
        setNewAttachments([]);
        if (qualifiedId && created) {
          setOptimisticSessions((prev) => ({
            ...prev,
            [qualifiedId]: {
              ...created!,
              id: qualifiedId,
              sourceId: rawId || created!.id,
              machine: targetMachine || created!.machine || '',
            },
          }));
        }
      }

      void refreshTerminals();
      void refreshQuickMachine(targetMachine);

      if (qualifiedId && mountedRef.current) {
        const nextStore = transcriptConversations.get({
          hostId,
          mode: 'quick',
          sourceId: rawId || qualifiedId,
          machine: targetMachine || null,
          pageLimit: 120,
        });
        nextStore.addOptimisticPrompt({
          msgId,
          text: clean,
          tsMs: Date.now(),
          priorSameTextCount: 0,
          ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
        });
        selectQuickSession(qualifiedId);
      }
    } catch (err) {
      if (mountedRef.current) setNewError(formatQuickExecError(lang, 'start', err));
    } finally {
      newSendInFlightRef.current = false;
      if (mountedRef.current) setNewSending(false);
    }
  }, [
    hostId,
    lang,
    newAttachments,
    newDraft,
    newMachine,
    newPresetId,
    newProjectSlug,
    newSending,
    refreshQuickMachine,
    refreshTerminals,
    selectQuickSession,
  ]);

  // ---- Send Follow-Up Reply (Unified Composer + #809 dedup + P0-5 race safety) ----
  const handleReplySubmit = useCallback(
    async (payload: ComposerSubmitPayload): Promise<ComposerSubmitResult> => {
      if (!activeSession || !sourceId || !store) return false;
      const expectedQuickId = activeSession.id;
      const targetStore = store;
      const attachPaths = payload.attachments.map((a) => a.path);

      const composed = payload.pendingQuotes?.length
        ? buildMultiQuoteOutgoingMessage(payload.text, payload.pendingQuotes, [], { lang })
        : payload.text;
      const clean =
        composed.trim() || (attachPaths.length > 0 ? quickAttachmentPlaceholderText(lang) : '');
      if (!clean) return false;

      const msgId = makeClientMsgId(Date.now(), seqRef.current++);
      const priorSameTextCount = turnsRef.current.filter(
        (tr) => tr.role === 'user' && tr.text.trim() === clean,
      ).length;
      const optimisticAttachments = attachPaths.map((p) => ({ name: fileName(p), path: p }));
      const optimisticPrompt: OptimisticQuickPrompt = {
        msgId,
        text: clean,
        tsMs: Date.now(),
        priorSameTextCount,
        ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
      };

      setReplyError('');
      targetStore.addOptimisticPrompt(optimisticPrompt);

      try {
        const argv = buildQuickSendArgs({
          sourceId,
          text: clean,
          msgId,
          attachments: attachPaths,
          machine,
          asyncSend: !machine,
        });
        const res = await tauriBridge.pmExec(argv, machine || null);
        if (res.code !== 0) {
          const errText = formatQuickExecError(lang, 'send', res);
          const alreadyDelivered = targetStore.markPromptFailed(optimisticPrompt, errText, {
            lang,
            clockOffsetMs,
          });
          if (alreadyDelivered) {
            if (mountedRef.current && activeQuickIdRef.current === expectedQuickId) {
              lastFailedReplyRef.current = null;
              setReplyError('');
            }
            return true;
          }
          if (mountedRef.current && activeQuickIdRef.current === expectedQuickId) {
            lastFailedReplyRef.current = {
              quickId: expectedQuickId,
              rawText: payload.text,
              prompt: optimisticPrompt,
              attachments: attachPaths,
            };
            setReplyError(errText);
          }
          return false;
        }
        targetStore.clearFailedPrompt();
        if (mountedRef.current && activeQuickIdRef.current === expectedQuickId) {
          lastFailedReplyRef.current = null;
        }
        void refreshTerminals();
        void refreshQuickMachine(machine);
        void targetStore.refresh({ silent: true });
        return true;
      } catch (err) {
        const errText = formatQuickExecError(lang, 'send', err);
        const alreadyDelivered = targetStore.markPromptFailed(optimisticPrompt, errText, {
          lang,
          clockOffsetMs,
        });
        if (alreadyDelivered) {
          if (mountedRef.current && activeQuickIdRef.current === expectedQuickId) {
            lastFailedReplyRef.current = null;
            setReplyError('');
          }
          return true;
        }
        if (mountedRef.current && activeQuickIdRef.current === expectedQuickId) {
          lastFailedReplyRef.current = {
            quickId: expectedQuickId,
            rawText: payload.text,
            prompt: optimisticPrompt,
            attachments: attachPaths,
          };
          setReplyError(errText);
        }
        return false;
      }
    },
    [
      activeSession,
      clockOffsetMs,
      lang,
      machine,
      refreshQuickMachine,
      refreshTerminals,
      sourceId,
      store,
    ],
  );

  const handleRetryReplyError = useCallback(async () => {
    const failed = lastFailedReplyRef.current;
    if (!failed || !activeSession || failed.quickId !== activeSession.id || !store) {
      setReplyError('');
      return;
    }
    // #809 dedup: if the failed prompt already landed, clear error + draft without resending
    if (isQuickPromptInTurns(store.getSnapshot().turnsRes, failed.prompt, { lang, clockOffsetMs })) {
      lastFailedReplyRef.current = null;
      store.clearFailedPrompt();
      setReplyError('');
      setClearDraftSignal((prev) => ({ nonce: prev.nonce + 1, matchText: failed.rawText }));
      return;
    }
    const ok = await handleReplySubmit({
      text: failed.prompt.text,
      quotes: [],
      attachments: failed.attachments.map((p) => ({
        path: p,
        name: fileName(p),
        bytes: 0,
        isImage: false,
      })),
    });
    if (ok === true) {
      setClearDraftSignal((prev) => ({ nonce: prev.nonce + 1 }));
    }
  }, [activeSession, clockOffsetMs, handleReplySubmit, lang, store]);

  // ---- Question Card Answer Submission (P0-5 guarded) ----
  const submitQuickQuestionAnswers = useCallback(
    async (
      card: QuestionCardPart,
      answers: QuestionSubmissionItem[],
      toolName: string,
    ): Promise<boolean> => {
      if (!sourceId || !answers.length || submittingQuestionKey || !store) return false;
      const summary = formatQuickQuestionAnswersSummary(answers);
      if (!summary) return false;

      const qKey = card.key;
      const expectedQuickId = activeQuickId;
      const targetStore = store;
      const isSingleOptionPick =
        answers.length === 1 &&
        answers[0].optionIndices.length === 1 &&
        !answers[0].customText?.trim() &&
        !answers[0].multiSelect;
      const singleChosenIdx = isSingleOptionPick ? answers[0].optionIndices[0] : -1;

      setSubmittingQuestionKey(qKey);
      setQuestionErrors((prev) => {
        if (!prev[qKey]) return prev;
        const next = { ...prev };
        delete next[qKey];
        return next;
      });

      const liveQuickTerm = activeLiveState.liveTerminal;
      if (liveQuickTerm) {
        const wireAnswers: QuestionAnswerItem[] = answers.map((a) => ({
          questionIndex: a.questionIndex,
          questionText: a.questionText,
          optionIndices: a.optionIndices,
          optionLabels: a.optionLabels,
          ...(a.customText ? { customText: a.customText } : {}),
          multiSelect: Boolean(a.multiSelect),
        }));
        try {
          const ansRes = await tauriBridge.hcAnswerQuestion({
            terminal: liveQuickTerm.address,
            machine: machine || null,
            answers: wireAnswers,
            fallbackText: summary,
          });
          if (!ansRes.ok || (ansRes.menuStillOpen && ansRes.answeredSteps === 0)) {
            if (ansRes.menuStillOpen && ansRes.answeredSteps === 0) {
              void targetStore.refresh({ silent: true });
            }
            throw new Error(
              ansRes.error || (zh ? '问题卡作答失败，请重试' : 'Failed to answer question'),
            );
          }
          if (mountedRef.current && activeQuickIdRef.current === expectedQuickId) {
            if (!ansRes.menuStillOpen) {
              setAnsweredQuestions((prev) => ({
                ...prev,
                [qKey]: { chosen: singleChosenIdx, text: summary },
              }));
            }
          }
          void refreshTerminals();
          void refreshQuickMachine(machine);
          void targetStore.refresh({ silent: true });
          window.setTimeout(() => {
            if (mountedRef.current && activeQuickIdRef.current === expectedQuickId) {
              void targetStore.refresh({ silent: true });
            }
          }, 600);
          return true;
        } catch (err) {
          if (mountedRef.current && activeQuickIdRef.current === expectedQuickId) {
            setQuestionErrors((prev) => ({
              ...prev,
              [qKey]: formatHcErrorMessage(
                err,
                zh ? '问题卡作答失败' : 'Failed to answer question',
              ),
            }));
          }
          return false;
        } finally {
          if (mountedRef.current) {
            setSubmittingQuestionKey((cur) => (cur === qKey ? null : cur));
          }
        }
      }

      try {
        const msgId = makeClientMsgId(Date.now(), seqRef.current++);
        const argv = buildQuickSendArgs({
          sourceId,
          text: summary,
          msgId,
          question: toolName || 'AskUserQuestion',
          machine,
          asyncSend: !machine,
        });
        const res = await tauriBridge.pmExec(argv, machine || null);
        if (res.code !== 0) {
          throw new Error(formatQuickExecError(lang, 'send', res));
        }
        if (mountedRef.current && activeQuickIdRef.current === expectedQuickId) {
          setAnsweredQuestions((prev) => ({
            ...prev,
            [qKey]: { chosen: singleChosenIdx, text: summary },
          }));
        }
        void refreshTerminals();
        void refreshQuickMachine(machine);
        void targetStore.refresh({ silent: true });
        return true;
      } catch (err) {
        if (mountedRef.current && activeQuickIdRef.current === expectedQuickId) {
          setQuestionErrors((prev) => ({
            ...prev,
            [qKey]: formatQuickExecError(lang, 'send', err),
          }));
        }
        return false;
      } finally {
        if (mountedRef.current) {
          setSubmittingQuestionKey((cur) => (cur === qKey ? null : cur));
        }
      }
    },
    [
      activeLiveState.liveTerminal,
      activeQuickId,
      lang,
      machine,
      refreshQuickMachine,
      refreshTerminals,
      sourceId,
      store,
      submittingQuestionKey,
      zh,
    ],
  );

  // ---- Session Lifecycle Actions (P0-6 delete ghost fix) ----
  const handleSessionAction = useCallback(
    async (verb: 'stop' | 'archive' | 'restore' | 'delete', target = activeSession) => {
      if (!target) return;
      const targetMachine = quickSessionMachine(target);
      const targetSourceId = quickSessionSourceId(target);
      setMoreOpen(false);
      setActionError('');
      try {
        const res = await tauriBridge.pmExec(
          ['quick', verb, targetSourceId, '--json'],
          targetMachine || null,
        );
        if (res.code === 0) {
          if (verb === 'delete') {
            // P0-6: Immediately purge from optimisticSessions & transcript cache so deleted session never resurrects
            setOptimisticSessions((prev) => {
              if (!prev[target.id]) return prev;
              const next = { ...prev };
              delete next[target.id];
              return next;
            });
            transcriptConversations.deleteBySession(targetSourceId);
            closeQuickTab(target.id);
          }
          await refreshQuickMachine(targetMachine);
          if (verb !== 'delete' && target.id === activeQuickIdRef.current) {
            void store?.refresh({ silent: true });
          }
        } else if (mountedRef.current) {
          setActionError(formatQuickExecError(lang, verb, res));
        }
      } catch (err) {
        if (mountedRef.current) setActionError(formatQuickExecError(lang, verb, err));
      }
    },
    [activeSession, closeQuickTab, lang, refreshQuickMachine, store],
  );

  const handleRenameSubmit = useCallback(async () => {
    if (!editingTitleId || !activeSession || editingTitleId !== activeSession.id) {
      setEditingTitleId(null);
      return;
    }
    const clean = titleDraft.trim();
    const expectedId = activeSession.id;
    setEditingTitleId(null);
    if (!clean || clean === activeSession.title) return;
    try {
      const res = await tauriBridge.pmExec(
        ['quick', 'rename', sourceId, clean, '--json'],
        machine || null,
      );
      if (res.code !== 0) {
        if (mountedRef.current && activeQuickIdRef.current === expectedId) {
          setActionError(formatQuickExecError(lang, 'rename', res));
        }
        return;
      }
      await refreshQuickMachine(machine);
    } catch (err) {
      if (mountedRef.current && activeQuickIdRef.current === expectedId) {
        setActionError(formatQuickExecError(lang, 'rename', err));
      }
    }
  }, [activeSession, editingTitleId, lang, machine, refreshQuickMachine, sourceId, titleDraft]);

  // ---- Project Link / Unlink / Handoff ----
  const handleLinkProject = useCallback(
    async (projectSlug: string, target = activeSession) => {
      if (!target || linkBusy) return;
      const targetSourceId = quickSessionSourceId(target);
      const targetMachine = quickSessionMachine(target);
      setLinkBusy(true);
      setProjectPopoverOpen(false);
      setActionError('');
      try {
        const res = await tauriBridge.pmExec(
          buildQuickLinkArgs(targetSourceId, projectSlug),
          targetMachine || null,
        );
        if (res.code !== 0) {
          if (mountedRef.current) setActionError(formatQuickExecError(lang, 'link', res));
          return;
        }
        await refreshQuickMachine(targetMachine);
      } catch (err) {
        if (mountedRef.current) setActionError(formatQuickExecError(lang, 'link', err));
      } finally {
        if (mountedRef.current) setLinkBusy(false);
      }
    },
    [activeSession, linkBusy, lang, refreshQuickMachine],
  );

  const handleUnlinkProject = useCallback(
    async (target = activeSession) => {
      if (!target || linkBusy) return;
      const targetSourceId = quickSessionSourceId(target);
      const targetMachine = quickSessionMachine(target);
      setLinkBusy(true);
      setProjectPopoverOpen(false);
      setMoreOpen(false);
      setActionError('');
      try {
        const res = await tauriBridge.pmExec(
          buildQuickUnlinkArgs(targetSourceId),
          targetMachine || null,
        );
        if (res.code !== 0) {
          if (mountedRef.current) setActionError(formatQuickExecError(lang, 'unlink', res));
          return;
        }
        await refreshQuickMachine(targetMachine);
      } catch (err) {
        if (mountedRef.current) setActionError(formatQuickExecError(lang, 'unlink', err));
      } finally {
        if (mountedRef.current) setLinkBusy(false);
      }
    },
    [activeSession, linkBusy, lang, refreshQuickMachine],
  );

  const openHandoffModal = useCallback(
    (target: 'pm' | 'library') => {
      setMoreOpen(false);
      setProjectPopoverOpen(false);
      setHandoffModal({
        target,
        note: '',
        docPath: `quick/${sourceId || 'session'}.md`,
        submitting: false,
        error: '',
      });
    },
    [sourceId],
  );

  const handleSubmitHandoff = useCallback(async () => {
    if (
      !handoffModal ||
      !activeSession ||
      !sourceId ||
      !activeLinkedSlug ||
      handoffModal.submitting
    ) {
      return;
    }
    setHandoffModal((prev) => (prev ? { ...prev, submitting: true, error: '' } : prev));
    try {
      const msgId =
        handoffModal.target === 'pm' ? makeClientMsgId(Date.now(), seqRef.current++) : undefined;
      const argv = buildQuickHandoffArgs({
        sourceId,
        to: handoffModal.target,
        project: activeLinkedSlug,
        text: handoffModal.note,
        docPath: handoffModal.target === 'library' ? handoffModal.docPath : undefined,
        msgId,
      });
      const res = await tauriBridge.pmExec(argv, machine || null);
      if (res.code !== 0) {
        const errText = formatQuickExecError(
          lang,
          handoffModal.target === 'pm' ? 'send-to-pm' : 'handoff',
          res,
        );
        if (mountedRef.current) {
          setHandoffModal((prev) => (prev ? { ...prev, submitting: false, error: errText } : prev));
        }
        return;
      }
      let parsed: QuickHandoffResponse | null = null;
      try {
        parsed = JSON.parse(res.stdout.trim()) as QuickHandoffResponse;
      } catch {
        /* ignore */
      }
      const targetPmName = parsed?.project_name || activeLinkedName || activeLinkedSlug;
      const targetPmKey =
        activeLinkedPm?.name ||
        (machine ? `${machine}/pm-${activeLinkedSlug}` : `pm-${activeLinkedSlug}`);
      if (mountedRef.current) {
        if (handoffModal.target === 'pm') {
          setActionNotice({
            text: t(lang, 'quickSentToPm', targetPmName),
            projectKey: targetPmKey,
          });
        } else {
          const savedPath = parsed?.doc?.path || handoffModal.docPath || `quick/${sourceId}.md`;
          setActionNotice({
            text: t(lang, 'quickSavedToLibrary', savedPath),
            projectKey: targetPmKey,
          });
        }
        setHandoffModal(null);
      }
      void refreshQuickMachine(machine);
    } catch (err) {
      if (mountedRef.current) {
        const errText = formatQuickExecError(
          lang,
          handoffModal.target === 'pm' ? 'send-to-pm' : 'handoff',
          err,
        );
        setHandoffModal((prev) => (prev ? { ...prev, submitting: false, error: errText } : prev));
      }
    }
  }, [
    activeLinkedName,
    activeLinkedPm?.name,
    activeLinkedSlug,
    activeSession,
    handoffModal,
    lang,
    machine,
    refreshQuickMachine,
    sourceId,
  ]);

  // ---- Quote & Inline Remark Handling ----
  const handleAddQuote = useCallback(
    (quote: QuoteItem, anchorRect?: InlineRemarkAnchorRect | null) => {
      if (!caps.quoteAndRemark) return;
      if (anchorRect) {
        inlineRemarkScrollAccumRef.current = 0;
        setInlineRemark({ quote, anchorRect, anchorKey: inlineRemarkAnchorKey(quote) });
      } else {
        setComposerQuotesPush((prev) => ({
          entries: [{ quote, reply: '' }],
          nonce: (prev?.nonce ?? 0) + 1,
          focusComposer: true,
        }));
      }
    },
    [caps.quoteAndRemark],
  );

  const handleStreamScrollDelta = useCallback((deltaY: number) => {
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
  }, []);

  // ---- Unified SplitWorkbench Tool Toggles ----
  const activeWorkbenchTab = sidePanel.activeTabKey
    ? sidePanel.tabs.find((tb) => tb.key === sidePanel.activeTabKey) ?? null
    : null;
  const isFilesPaneActive = Boolean(
    sidePanel.panelOpen && !sidePanel.showingIndex && activeWorkbenchTab?.kind === 'files',
  );
  const isTerminalPaneActive = Boolean(
    sidePanel.panelOpen && !sidePanel.showingIndex && activeWorkbenchTab?.kind === 'terminal',
  );

  const toggleQuickWorkbenchTool = useCallback(
    (kind: 'files' | 'terminal') => {
      const alreadyShowing = kind === 'files' ? isFilesPaneActive : isTerminalPaneActive;
      if (alreadyShowing) {
        dispatchSidePanel(closeSidePanel);
      } else {
        openWorkbenchTool(kind);
      }
    },
    [dispatchSidePanel, isFilesPaneActive, isTerminalPaneActive, openWorkbenchTool],
  );

  // ---- Active Question Extraction ----
  const activeQuestion = useMemo(() => {
    if (!activeSession || isQuickSessionArchived(activeSession)) return null;
    return extractQuickQuestion(activeSession, turnsRes, turns);
  }, [activeSession, turnsRes, turns]);

  const inlineQuestionMeta = useMemo(() => {
    const fingerprints = new Set<string>();
    let hasOpenInline = false;
    const archived = isQuickSessionArchived(activeSession);
    turns.forEach((turn, tIdx) => {
      if (turn.role !== 'assistant') return;
      turn.parts.forEach((part, pIdx) => {
        if (part.kind !== 'question' || !part.questions.length) return;
        const fp = quickQuestionFingerprint(part.questions);
        if (fp) fingerprints.add(fp);
        const superseded = isInlineQuickQuestionSuperseded(turns, tIdx, pIdx);
        if (!archived && !superseded && !part.output?.trim() && !answeredQuestions[part.key]) {
          hasOpenInline = true;
        }
      });
    });
    return { fingerprints, hasOpenInline };
  }, [activeSession, turns, answeredQuestions]);

  const tailQuestionCard = useMemo(() => {
    if (!activeQuestion) return null;
    const qList = activeQuestion.questions?.length ? activeQuestion.questions : [activeQuestion];
    const fp = quickQuestionFingerprint(qList);
    if (fp && inlineQuestionMeta.fingerprints.has(fp)) return null;
    const qKey = activeQuestion.key || `quick-tail-q:${activeSession?.id ?? ''}:${fp || activeQuestion.tool}`;
    const ans = answeredQuestions[qKey];
    return buildQuickQuestionCard(activeQuestion, {
      sessionId: activeSession?.id,
      at: String(activeSession?.updated_at || ''),
      answered: Boolean(ans),
      chosen: ans?.chosen ?? -1,
      answeredText: ans?.text,
      lang,
    });
  }, [activeQuestion, inlineQuestionMeta.fingerprints, activeSession, answeredQuestions, lang]);

  const lastTurnToolsOnlyCount = useMemo(() => {
    if (turns.length === 0) return 0;
    const last = turns[turns.length - 1];
    if (last.role !== 'assistant') return 0;
    const hasTextOrQuestion = last.parts.some(
      (p) => (p.kind === 'text' && p.text.trim().length > 0) || p.kind === 'question',
    );
    if (hasTextOrQuestion) return 0;
    return last.parts.reduce((sum, p) => sum + (p.kind === 'tools' ? p.calls.length : 0), 0);
  }, [turns]);

  // ---- Overview Filters & Context Menu ----
  const linkedProjectBuckets = useMemo(
    () => quickLinkedProjectsSummary(activeQuickRows, mergedState.pms),
    [activeQuickRows, mergedState.pms],
  );
  const unlinkedCount = useMemo(
    () => activeQuickRows.filter((q) => !quickSessionProjectSlug(q)).length,
    [activeQuickRows],
  );
  const linkedCount = useMemo(
    () => activeQuickRows.filter((q) => Boolean(quickSessionProjectSlug(q))).length,
    [activeQuickRows],
  );
  const filteredOverviewRows = useMemo(
    () =>
      filterQuickSessionsByScope(activeQuickRows, scopeFilter, {
        query: listQuery,
        machineFilter: listFilter,
        pms: mergedState.pms,
      }),
    [activeQuickRows, scopeFilter, listQuery, listFilter, mergedState.pms],
  );

  function sessionMenu(event: React.MouseEvent<HTMLElement>, session: QuickSessionRecord) {
    const archived = isQuickSessionArchived(session);
    openMenu(event, [
      [
        {
          label: zh ? '重命名' : 'Rename',
          icon: Pencil,
          run: () => {
            selectQuickSession(session.id);
            setTitleDraft(session.title);
            setEditingTitleId(session.id);
          },
        },
        {
          label: t(lang, 'quickPromoteTitle'),
          icon: FolderPlus,
          disabled: !!session.promoted_to,
          run: () => {
            selectQuickSession(session.id);
            setPromoteFocusFolder(false);
            setPromoteOpen(true);
          },
        },
        {
          label: zh ? '复制沙箱路径' : 'Copy sandbox path',
          icon: Copy,
          disabled: !session.cwd,
          run: () => copyMenuText(session.cwd || '', lang),
        },
      ],
      [
        {
          label: t(lang, archived ? 'quickRestore' : 'quickArchive'),
          icon: archived ? RotateCcw : Archive,
          run: () => void handleSessionAction(archived ? 'restore' : 'archive', session),
        },
        {
          label: t(lang, 'quickDelete'),
          icon: Trash2,
          danger: true,
          run: () => {
            selectQuickSession(session.id);
            setDeleteTargetId(session.id);
          },
        },
      ],
    ]);
  }

  const scratchFilesCount = Math.max(
    Number(activeSession?.scratch_files_count) || 0,
    Number(turnsRes?.scratch_files_count) || 0,
  );
  const isArchived = isQuickSessionArchived(activeSession);
  const showSidebarExpandBtn = sidebarCollapsed;
  const formatHostLabel = (m?: string) =>
    formatMachineTag(m, machines).label || (zh ? '本机' : 'Local');
  const formatSessionEngine = (s?: QuickSessionRecord | null) =>
    (s && (engineLabel(s) || s.profile || s.kind)) || 'Agent';

  return (
    <div
      ref={workspaceRootRef}
      data-testid="desktop-quick-workspace"
      style={{
        flex: 1,
        minWidth: 0,
        height: '100%',
        display: 'flex',
        backgroundColor: 'var(--canvas)',
        color: 'var(--foreground)',
        overflow: 'hidden',
      }}
    >
      {/* Left Conversation Column (Single-Horizon Layout; SplitWorkbench mounts in rightSlot from y=0) */}
      <div
        style={{
          flex: 1,
          minWidth: 0,
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        {/* Top 48px Header */}
        <header
          data-testid="desktop-quick-header"
          style={{
            height: 48,
            padding: isCompactHeader ? '0 10px' : '0 14px',
            borderBottom: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexShrink: 0,
            backgroundColor: 'var(--background)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
            {showSidebarExpandBtn ? (
              <button
                type="button"
                data-testid="desktop-quick-expand-sidebar-btn"
                onClick={toggleSidebar}
                title={t(lang, 'expandSidebar')}
                aria-label={t(lang, 'expandSidebar')}
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 'var(--radius-md)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: 'var(--muted)',
                  flexShrink: 0,
                }}
              >
                <PanelLeft size={15} />
              </button>
            ) : null}

            {activeSession ? (
              <>
                {editingTitleId === activeSession.id ? (
                  <input
                    autoFocus
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onBlur={() => void handleRenameSubmit()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleRenameSubmit();
                      if (e.key === 'Escape') setEditingTitleId(null);
                    }}
                    style={{
                      height: 26,
                      padding: '0 8px',
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--accent)',
                      color: 'var(--foreground)',
                      fontSize: 13.5,
                      fontWeight: 600,
                      minWidth: 120,
                      maxWidth: 260,
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setTitleDraft(activeSession.title);
                      setEditingTitleId(activeSession.id);
                    }}
                    title={zh ? '点击重命名' : 'Click to rename'}
                    style={{
                      fontSize: 13.5,
                      fontWeight: 600,
                      color: 'var(--foreground)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      minWidth: 0,
                      textAlign: 'left',
                    }}
                  >
                    {activeSession.title || activeSession.id}
                  </button>
                )}

                <QuickStatusBadge
                  status={activeLiveState.status}
                  lang={lang}
                  testId="desktop-quick-status-badge"
                />

                {!isCompactHeader ? (
                  <span
                    className="font-mono"
                    style={{
                      fontSize: 11,
                      color: 'var(--dim)',
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                    }}
                  >
                    {formatHostLabel(activeSession.machine)} ·{' '}
                    {formatSessionEngine(activeSession)}
                    {activeSession.context_tokens
                      ? ` · ${contextShort(activeSession.context_tokens)}`
                      : ''}
                  </span>
                ) : null}

                {/* Project Link Chip + Popover */}
                <div ref={projectPopoverRef} style={{ position: 'relative', flexShrink: 0 }}>
                  <button
                    type="button"
                    data-testid="desktop-quick-project-chip"
                    onClick={() => setProjectPopoverOpen((v) => !v)}
                    style={{
                      height: 24,
                      padding: '0 8px',
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor: activeLinkedSlug ? 'var(--selected)' : 'var(--surface)',
                      border: activeLinkedSlug
                        ? '1px solid color-mix(in srgb, var(--accent) 34%, transparent)'
                        : '1px solid var(--border)',
                      color: activeLinkedSlug ? 'var(--accent)' : 'var(--muted)',
                      fontSize: 11.5,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      maxWidth: 160,
                    }}
                  >
                    <Link2 size={11} style={{ flexShrink: 0 }} />
                    <span
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {activeLinkedName || (zh ? '关联项目' : 'Link project')}
                    </span>
                  </button>

                  {projectPopoverOpen ? (
                    <div
                      data-testid="desktop-quick-project-popover"
                      style={{
                        position: 'absolute',
                        top: 30,
                        left: 0,
                        width: 220,
                        maxHeight: 280,
                        overflowY: 'auto',
                        padding: 6,
                        borderRadius: 'var(--radius-xl)',
                        backgroundColor: 'var(--surface)',
                        border: '1px solid var(--border)',
                        boxShadow: 'var(--shadow-float)',
                        zIndex: 80,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 2,
                      }}
                    >
                      {activeLinkedPm ? (
                        <button
                          type="button"
                          data-testid="desktop-quick-open-linked-project"
                          onClick={() => {
                            setProjectPopoverOpen(false);
                            selectProject(activeLinkedPm.name);
                          }}
                          style={{
                            padding: '6px 8px',
                            borderRadius: 'var(--radius-md)',
                            textAlign: 'left',
                            fontSize: 12,
                            color: 'var(--accent)',
                            fontWeight: 500,
                          }}
                        >
                          {zh ? `打开项目：${activeLinkedName}` : `Open project: ${activeLinkedName}`}
                        </button>
                      ) : null}

                      {linkableProjectsForActive.map((p) => {
                        const pSlug = quickProjectSlugForPm(p);
                        const isCur = pSlug === activeLinkedSlug;
                        return (
                          <button
                            key={p.name}
                            type="button"
                            data-testid={`desktop-quick-link-option-${pSlug}`}
                            disabled={linkBusy || isCur}
                            onClick={() => void handleLinkProject(pSlug)}
                            style={{
                              padding: '6px 8px',
                              borderRadius: 'var(--radius-md)',
                              textAlign: 'left',
                              fontSize: 12,
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              backgroundColor: isCur ? 'var(--selected)' : 'transparent',
                              color: isCur ? 'var(--accent)' : 'var(--foreground)',
                            }}
                          >
                            <span
                              style={{
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {projectDisplayName(p) || pSlug}
                            </span>
                            {isCur ? <Check size={12} /> : null}
                          </button>
                        );
                      })}

                      {activeLinkedSlug ? (
                        <button
                          type="button"
                          data-testid="desktop-quick-unlink-btn"
                          disabled={linkBusy}
                          onClick={() => void handleUnlinkProject()}
                          style={{
                            marginTop: 4,
                            padding: '6px 8px',
                            borderRadius: 'var(--radius-md)',
                            borderTop: '1px solid var(--border-subtle)',
                            textAlign: 'left',
                            fontSize: 12,
                            color: 'var(--ansi1)',
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                          }}
                        >
                          <Unlink size={12} />
                          <span>{t(lang, 'quickUnlinkProject')}</span>
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </>
            ) : (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                <NoWorkspaceIcon size={15} color="var(--accent)" />
                <span style={{ fontSize: 13.5, fontWeight: 600 }}>{t(lang, 'quickAgents')}</span>
              </div>
            )}
          </div>

          {/* Right Header Actions */}
          {activeSession ? (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
              {!isCompactHeader && activeLinkedSlug ? (
                <>
                  <button
                    type="button"
                    data-testid="desktop-quick-send-to-pm-btn"
                    onClick={() => openHandoffModal('pm')}
                    style={{
                      height: 26,
                      padding: '0 8px',
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      color: 'var(--foreground)',
                      fontSize: 11.5,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <Send size={11.5} />
                    <span>{t(lang, 'quickSendToPm')}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="desktop-quick-save-library-btn"
                    onClick={() => openHandoffModal('library')}
                    style={{
                      height: 26,
                      padding: '0 8px',
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      color: 'var(--foreground)',
                      fontSize: 11.5,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <BookOpen size={11.5} />
                    <span>{t(lang, 'quickSaveToLibrary')}</span>
                  </button>
                </>
              ) : null}

              {!isCompactHeader && !activeLinkedSlug && !activeSession.promoted_to ? (
                <button
                  type="button"
                  data-testid="desktop-quick-promote-btn"
                  onClick={() => {
                    setPromoteFocusFolder(false);
                    setPromoteOpen(true);
                  }}
                  style={{
                    height: 26,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border)',
                    color: 'var(--foreground)',
                    fontSize: 11.5,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    whiteSpace: 'nowrap',
                  }}
                >
                  <FolderPlus size={12} />
                  <span>{t(lang, 'quickPromoteTitle')}</span>
                </button>
              ) : null}

              <button
                type="button"
                data-testid="desktop-quick-files-toggle"
                onClick={() => toggleQuickWorkbenchTool('files')}
                title={zh ? '文件工作台 (⌘⇧F)' : 'Files workbench (⌘⇧F)'}
                style={{
                  height: 26,
                  padding: '0 8px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: isFilesPaneActive ? 'var(--selected)' : 'var(--surface)',
                  border: isFilesPaneActive
                    ? '1px solid color-mix(in srgb, var(--accent) 40%, transparent)'
                    : '1px solid var(--border)',
                  color: isFilesPaneActive ? 'var(--accent)' : 'var(--muted)',
                  fontSize: 11.5,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                }}
              >
                <FolderOpen size={12.5} />
                {scratchFilesCount > 0 ? (
                  <span className="tabular-nums">{scratchFilesCount}</span>
                ) : null}
              </button>

              <button
                type="button"
                data-testid="desktop-quick-refresh-btn"
                onClick={() => {
                  void refreshTerminals();
                  void store?.refresh({ silent: false, force: true });
                }}
                title={zh ? '刷新会话' : 'Refresh session'}
                style={{
                  width: 26,
                  height: 26,
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--border)',
                  color: 'var(--muted)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <RefreshCw size={12} />
              </button>

              <button
                type="button"
                data-testid="desktop-quick-terminal-toggle"
                onClick={() => toggleQuickWorkbenchTool('terminal')}
                title={zh ? '终端工作台 (⌘J)' : 'Terminal workbench (⌘J)'}
                style={{
                  width: 26,
                  height: 26,
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: isTerminalPaneActive ? 'var(--selected)' : 'var(--surface)',
                  border: isTerminalPaneActive
                    ? '1px solid color-mix(in srgb, var(--accent) 40%, transparent)'
                    : '1px solid var(--border)',
                  color: isTerminalPaneActive ? 'var(--accent)' : 'var(--muted)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Terminal size={12.5} />
              </button>

              {/* Overflow More Menu */}
              <div ref={moreMenuRef} style={{ position: 'relative' }}>
                <button
                  type="button"
                  data-testid="desktop-quick-more-btn"
                  onClick={() => setMoreOpen((v) => !v)}
                  title={zh ? '更多操作' : 'More actions'}
                  style={{
                    width: 26,
                    height: 26,
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: moreOpen ? 'var(--hover)' : 'var(--surface)',
                    border: '1px solid var(--border)',
                    color: 'var(--muted)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <MoreHorizontal size={13} />
                </button>

                {moreOpen ? (
                  <div
                    style={{
                      position: 'absolute',
                      top: 30,
                      right: 0,
                      width: 196,
                      padding: 4,
                      borderRadius: 'var(--radius-xl)',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      boxShadow: 'var(--shadow-float)',
                      zIndex: 80,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 2,
                    }}
                  >
                    {activeLinkedSlug ? (
                      <>
                        <button
                          type="button"
                          data-testid="desktop-quick-more-send-to-pm"
                          onClick={() => openHandoffModal('pm')}
                          style={{
                            padding: '6px 8px',
                            borderRadius: 'var(--radius-md)',
                            textAlign: 'left',
                            fontSize: 12,
                            color: 'var(--foreground)',
                            display: 'flex',
                            alignItems: 'center',
                            gap: 7,
                          }}
                        >
                          <Send size={12} />
                          <span>{t(lang, 'quickSendToPm')}</span>
                        </button>
                        <button
                          type="button"
                          data-testid="desktop-quick-more-save-library"
                          onClick={() => openHandoffModal('library')}
                          style={{
                            padding: '6px 8px',
                            borderRadius: 'var(--radius-md)',
                            textAlign: 'left',
                            fontSize: 12,
                            color: 'var(--foreground)',
                            display: 'flex',
                            alignItems: 'center',
                            gap: 7,
                          }}
                        >
                          <BookOpen size={12} />
                          <span>{t(lang, 'quickSaveToLibrary')}</span>
                        </button>
                        <button
                          type="button"
                          data-testid="desktop-quick-more-unlink"
                          onClick={() => void handleUnlinkProject()}
                          style={{
                            padding: '6px 8px',
                            borderRadius: 'var(--radius-md)',
                            textAlign: 'left',
                            fontSize: 12,
                            color: 'var(--foreground)',
                            display: 'flex',
                            alignItems: 'center',
                            gap: 7,
                          }}
                        >
                          <Unlink size={12} />
                          <span>{t(lang, 'quickUnlinkProject')}</span>
                        </button>
                      </>
                    ) : !activeSession.promoted_to ? (
                      <button
                        type="button"
                        onClick={() => {
                          setMoreOpen(false);
                          setPromoteFocusFolder(false);
                          setPromoteOpen(true);
                        }}
                        style={{
                          padding: '6px 8px',
                          borderRadius: 'var(--radius-md)',
                          textAlign: 'left',
                          fontSize: 12,
                          color: 'var(--foreground)',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 7,
                        }}
                      >
                        <FolderPlus size={12} />
                        <span>{t(lang, 'quickPromoteTitle')}</span>
                      </button>
                    ) : null}

                    <button
                      type="button"
                      onClick={() =>
                        void handleSessionAction(isArchived ? 'restore' : 'archive')
                      }
                      style={{
                        padding: '6px 8px',
                        borderRadius: 'var(--radius-md)',
                        textAlign: 'left',
                        fontSize: 12,
                        color: 'var(--foreground)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 7,
                      }}
                    >
                      {isArchived ? <RotateCcw size={12} /> : <Archive size={12} />}
                      <span>{t(lang, isArchived ? 'quickRestore' : 'quickArchive')}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false);
                        setDeleteTargetId(activeSession.id);
                      }}
                      style={{
                        padding: '6px 8px',
                        borderRadius: 'var(--radius-md)',
                        textAlign: 'left',
                        fontSize: 12,
                        color: 'var(--ansi1)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 7,
                      }}
                    >
                      <Trash2 size={12} />
                      <span>{t(lang, 'quickDelete')}</span>
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </header>

        {/* Multi-Session Tab Strip */}
        <div
          data-testid="desktop-quick-tabs"
          className="scrollbar-hidden"
          style={{
            height: 36,
            padding: '0 10px',
            borderBottom: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--background)',
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            overflowX: 'auto',
            flexShrink: 0,
          }}
        >
          {tabSessions.map((q) => {
            const isSel = activeQuickId === q.id;
            const live = resolveQuickLiveState(q, terminals);
            const dotCol =
              live.status === 'blocked'
                ? 'var(--blocked)'
                : live.status === 'working'
                  ? 'var(--working)'
                  : 'var(--dim)';
            return (
              <div
                key={q.id}
                data-testid={`desktop-quick-tab-${q.id}`}
                role="tab"
                aria-selected={isSel}
                onClick={() => selectQuickSession(q.id)}
                onContextMenu={(e) => sessionMenu(e, q)}
                style={{
                  height: 26,
                  maxWidth: 180,
                  padding: '0 6px 0 9px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: isSel ? 'var(--surface)' : 'transparent',
                  border: isSel ? '1px solid var(--border)' : '1px solid transparent',
                  color: isSel ? 'var(--foreground)' : 'var(--muted)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  cursor: 'pointer',
                  flexShrink: 0,
                  fontSize: 12,
                }}
              >
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: dotCol,
                    flexShrink: 0,
                  }}
                />
                <span
                  style={{
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    fontWeight: isSel ? 600 : 450,
                  }}
                >
                  {q.title || q.id}
                </span>
                <button
                  type="button"
                  data-testid={`desktop-quick-tab-close-${q.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setHiddenTabIds((prev) => (prev.includes(q.id) ? prev : [...prev, q.id]));
                    closeQuickTab(q.id);
                  }}
                  aria-label={zh ? '关闭标签' : 'Close tab'}
                  style={{
                    width: 16,
                    height: 16,
                    borderRadius: 'var(--radius-xs)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: 'var(--dim)',
                    flexShrink: 0,
                  }}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}

          <button
            type="button"
            data-testid="desktop-quick-new-tab-btn"
            onClick={() => selectQuickSession(null)}
            title={`${t(lang, 'quickNewSession')} (⌘⇧N)`}
            style={{
              height: 26,
              padding: '0 8px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: !activeSession ? 'var(--selected)' : 'transparent',
              color: !activeSession ? 'var(--accent)' : 'var(--muted)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 11.5,
              flexShrink: 0,
            }}
          >
            <Plus size={12.5} />
            <span>{zh ? '新建' : 'New'}</span>
          </button>
        </div>

        {/* Action Error / Notice Banners */}
        {actionError ? (
          <div
            data-testid="desktop-quick-action-error"
            style={{
              padding: '6px 14px',
              backgroundColor: 'color-mix(in srgb, var(--ansi1) 12%, var(--surface))',
              borderBottom: '1px solid color-mix(in srgb, var(--ansi1) 35%, transparent)',
              color: 'var(--ansi1)',
              fontSize: 12,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span>{actionError}</span>
            <button
              type="button"
              data-testid="desktop-quick-action-error-dismiss"
              onClick={() => setActionError('')}
              style={{ color: 'var(--ansi1)' }}
            >
              <X size={13} />
            </button>
          </div>
        ) : null}

        {actionNotice ? (
          <div
            data-testid="desktop-quick-action-notice"
            style={{
              padding: '6px 14px',
              backgroundColor: 'color-mix(in srgb, var(--done) 12%, var(--surface))',
              borderBottom: '1px solid color-mix(in srgb, var(--done) 35%, transparent)',
              color: 'var(--foreground)',
              fontSize: 12,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span>{actionNotice.text}</span>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              {actionNotice.projectKey ? (
                <button
                  type="button"
                  data-testid="desktop-quick-notice-open-project"
                  onClick={() => {
                    const key = actionNotice.projectKey!;
                    setActionNotice(null);
                    selectProject(key);
                  }}
                  style={{ color: 'var(--accent)', fontWeight: 600, fontSize: 12 }}
                >
                  {zh ? '查看项目' : 'Open project'}
                </button>
              ) : null}
              <button type="button" onClick={() => setActionNotice(null)}>
                <X size={13} />
              </button>
            </div>
          </div>
        ) : null}

        {/* Session-Scoped Search Bar (Cmd+K) */}
        {activeSession && searchOpen ? (
          <div
            data-testid="desktop-quick-search-bar"
            style={{
              padding: '6px 14px',
              borderBottom: '1px solid var(--border-subtle)',
              backgroundColor: 'var(--surface)',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexShrink: 0,
            }}
          >
            <Search size={13} style={{ color: 'var(--dim)', flexShrink: 0 }} />
            <input
              ref={quickSearchInputRef}
              value={quickSearchQuery}
              onChange={(e) => setQuickSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  jumpSearchMatch(e.shiftKey ? -1 : 1);
                } else if (e.key === 'Escape') {
                  setSearchOpen(false);
                }
              }}
              placeholder={zh ? '在当前临时会话中搜索…' : 'Search this quick session…'}
              style={{
                flex: 1,
                border: 'none',
                outline: 'none',
                background: 'transparent',
                color: 'var(--foreground)',
                fontSize: 12.5,
              }}
            />
            {quickSearchQuery.trim() ? (
              <span className="tabular-nums" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                {searchMatches.length > 0
                  ? `${quickSearchIdx + 1}/${searchMatches.length}`
                  : '0/0'}
              </span>
            ) : null}
            <button
              type="button"
              disabled={!searchMatches.length}
              onClick={() => jumpSearchMatch(-1)}
              style={{ color: 'var(--muted)' }}
            >
              <ChevronUp size={13} />
            </button>
            <button
              type="button"
              disabled={!searchMatches.length}
              onClick={() => jumpSearchMatch(1)}
              style={{ color: 'var(--muted)' }}
            >
              <ChevronDown size={13} />
            </button>
            <button type="button" onClick={() => setSearchOpen(false)} style={{ color: 'var(--muted)' }}>
              <X size={13} />
            </button>
          </div>
        ) : null}

        {/* Body: Overview/Create OR Active Session */}
        {!activeSession ? (
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '24px 20px 36px' }}>
            <div
              style={{
                maxWidth: 740,
                margin: '0 auto',
                display: 'flex',
                flexDirection: 'column',
                gap: 20,
              }}
            >
              {/* New Quick Session Composer Card */}
              <div
                data-testid="desktop-quick-new-composer"
                onDragEnter={(e) => {
                  e.preventDefault();
                  setNewDragOver(true);
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!newDragOver) setNewDragOver(true);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setNewDragOver(false);
                  }
                }}
                onDrop={(e) => {
                  setNewDragOver(false);
                  setNewStagingBusy(true);
                  void handleQuickContainerDrop(e, {
                    destDir: attachmentsDir,
                    machine: newMachine || null,
                    lang,
                  })
                    .then((res) => {
                      if (!mountedRef.current) return;
                      if (res.staged.length > 0) {
                        setNewAttachments((prev) => mergeUniqueAttachments(prev, res.staged));
                      }
                      if (res.error) setNewError(res.error);
                    })
                    .finally(() => {
                      if (mountedRef.current) setNewStagingBusy(false);
                    });
                }}
                style={{
                  borderRadius: 'var(--radius-2xl)',
                  backgroundColor: 'var(--surface)',
                  border: newDragOver
                    ? '1px dashed var(--accent)'
                    : newFocused
                      ? '1px solid color-mix(in srgb, var(--accent) 55%, var(--border))'
                      : '1px solid var(--border)',
                  boxShadow: 'var(--shadow-card)',
                  padding: '12px 14px 10px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                {!useBrowserFilePicker && (
                  <input
                    ref={newFileInputRef}
                    type="file"
                    multiple
                    tabIndex={-1}
                    aria-hidden="true"
                    style={{
                      position: 'absolute',
                      width: 1,
                      height: 1,
                      opacity: 0,
                      pointerEvents: 'none',
                      overflow: 'hidden',
                    }}
                    onChange={(e) => {
                      const files = Array.from(e.target.files ?? []);
                      e.target.value = '';
                      if (files.length > 0) void handleStageNewFiles(files);
                    }}
                  />
                )}

                {newError ? (
                  <QuickComposerErrorBar
                    message={newError}
                    lang={lang}
                    testId="desktop-quick-new-error"
                    onRetry={() => void handleCreateQuick()}
                    onDismiss={() => setNewError('')}
                  />
                ) : null}

                {newAttachments.length > 0 ? (
                  <div
                    data-testid="desktop-quick-new-attachments"
                    style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}
                  >
                    {newAttachments.map((att) => (
                      <StagedAttachmentChip
                        key={att.path}
                        item={att}
                        variant="desktop"
                        lang={lang}
                        machine={null}
                        onRemove={(p) =>
                          setNewAttachments((prev) => prev.filter((a) => a.path !== p))
                        }
                      />
                    ))}
                  </div>
                ) : null}

                <textarea
                  ref={newInputRef}
                  data-testid="desktop-quick-new-input"
                  value={newDraft}
                  rows={3}
                  onFocus={() => setNewFocused(true)}
                  onBlur={() => setNewFocused(false)}
                  onCompositionStart={() => {
                    newComposingRef.current = true;
                  }}
                  onCompositionEnd={(e) => {
                    newComposingRef.current = false;
                    newCompEndAtRef.current = e.timeStamp;
                  }}
                  onChange={(e) => setNewDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposingKeyEvent(e, newComposingRef.current)) return;
                    const justCommitted = e.timeStamp - newCompEndAtRef.current < 50;
                    if (e.key === 'Enter' && !e.shiftKey) {
                      if (justCommitted || e.repeat) {
                        e.preventDefault();
                        return;
                      }
                      e.preventDefault();
                      void handleCreateQuick();
                    }
                    newCompEndAtRef.current = -Infinity;
                  }}
                  onKeyUp={() => {
                    newCompEndAtRef.current = -Infinity;
                  }}
                  onPaste={(e) => {
                    void handleQuickTextareaPaste(e, {
                      destDir: attachmentsDir,
                      machine: newMachine || null,
                      lang,
                    }).then((res) => {
                      if (!mountedRef.current || !res.handled) return;
                      if (res.staged.length > 0) {
                        setNewAttachments((prev) => mergeUniqueAttachments(prev, res.staged));
                      }
                      if (res.error) setNewError(res.error);
                    });
                  }}
                  placeholder={t(lang, 'quickNewPlaceholder')}
                  style={{
                    width: '100%',
                    resize: 'none',
                    border: 'none',
                    outline: 'none',
                    background: 'transparent',
                    color: 'var(--foreground)',
                    fontSize: 13.5,
                    lineHeight: 1.55,
                  }}
                />

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    {useBrowserFilePicker ? (
                      <MobileAttachButton
                        onSelectFiles={handleStageNewFiles}
                        ariaLabel={t(lang, 'attach')}
                        title={t(lang, 'attach')}
                        busy={newStagingBusy}
                        size={28}
                        inputToBlurRef={newInputRef}
                        buttonTestId="desktop-quick-new-attach-btn"
                        inputTestId="desktop-quick-new-file-input"
                        className="transition-craft"
                        icon={<Paperclip size={14.5} />}
                        busyIcon={<Loader2 size={14} className="spin-icon" />}
                        style={{
                          borderRadius: 'var(--radius-md)',
                          backgroundColor: 'transparent',
                          color: 'var(--muted)',
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        data-testid="desktop-quick-new-attach-btn"
                        disabled={newStagingBusy}
                        onClick={() => void handlePickNewFiles()}
                        title={t(lang, 'attach')}
                        style={{
                          width: 28,
                          height: 28,
                          borderRadius: 'var(--radius-md)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: 'var(--muted)',
                        }}
                      >
                        {newStagingBusy ? (
                          <Loader2 size={14} className="spin-icon" />
                        ) : (
                          <Paperclip size={14.5} />
                        )}
                      </button>
                    )}

                    <select
                      data-testid="desktop-quick-new-machine"
                      value={newMachine}
                      onChange={(e) => {
                        const next = e.target.value;
                        setNewMachine(next);
                        saveQuickPrefs({ machine: next }, hostId);
                      }}
                      style={{
                        height: 26,
                        padding: '0 8px',
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--raised)',
                        border: '1px solid var(--border)',
                        color: 'var(--foreground)',
                        fontSize: 11.5,
                      }}
                    >
                      <option value="">{zh ? '本机' : 'Local'}</option>
                      {machines.map((m) => (
                        <option key={m.name} value={m.name}>
                          {m.name}
                        </option>
                      ))}
                    </select>

                    <select
                      data-testid="desktop-quick-new-preset"
                      value={newPresetId}
                      onChange={(e) => {
                        const next = e.target.value;
                        setNewPresetId(next);
                        saveQuickPrefs({ presetId: next }, hostId);
                      }}
                      style={{
                        height: 26,
                        padding: '0 8px',
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--raised)',
                        border: '1px solid var(--border)',
                        color: 'var(--foreground)',
                        fontSize: 11.5,
                      }}
                    >
                      {QUICK_ENGINE_PRESETS.map((p) => (
                        <option key={p.id} value={p.id}>
                          {zh ? p.labelZh : p.labelEn}
                        </option>
                      ))}
                    </select>

                    <select
                      data-testid="desktop-quick-new-project"
                      value={newProjectSlug}
                      onChange={(e) => setNewProjectSlug(e.target.value)}
                      style={{
                        height: 26,
                        padding: '0 8px',
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--raised)',
                        border: '1px solid var(--border)',
                        color: 'var(--foreground)',
                        fontSize: 11.5,
                        maxWidth: 180,
                      }}
                    >
                      <option value="">{zh ? '无关联项目（独立沙箱）' : 'No project (sandbox)'}</option>
                      {activeProjects
                        .filter((p) => String(p.machine ?? '').trim() === newMachine)
                        .map((p) => {
                          const slug = quickProjectSlugForPm(p);
                          return (
                            <option key={p.name} value={slug}>
                              {projectDisplayName(p) || slug}
                            </option>
                          );
                        })}
                    </select>
                  </div>

                  <button
                    type="button"
                    data-testid="desktop-quick-new-send"
                    disabled={newSending || (!newDraft.trim() && newAttachments.length === 0)}
                    onClick={() => void handleCreateQuick()}
                    style={{
                      width: 30,
                      height: 30,
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor:
                        newDraft.trim() || newAttachments.length > 0
                          ? 'var(--solid)'
                          : 'var(--raised)',
                      color:
                        newDraft.trim() || newAttachments.length > 0
                          ? 'var(--solid-fg)'
                          : 'var(--dim)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    {newSending ? (
                      <Loader2 size={14} className="spin-icon" />
                    ) : (
                      <ArrowUp size={15} strokeWidth={2.4} />
                    )}
                  </button>
                </div>
              </div>

              {/* Filter Bar + Active Sessions List */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    {(
                      [
                        { id: 'all' as const, label: zh ? `全部 (${activeQuickRows.length})` : `All (${activeQuickRows.length})` },
                        { id: 'unlinked' as const, label: zh ? `独立 (${unlinkedCount})` : `Unlinked (${unlinkedCount})` },
                        { id: 'by_project' as const, label: zh ? `关联项目 (${linkedCount})` : `Linked (${linkedCount})` },
                      ] as const
                    ).map((f) => {
                      const active = scopeFilter === f.id;
                      return (
                        <button
                          key={f.id}
                          type="button"
                          data-testid={`desktop-quick-filter-${f.id}`}
                          onClick={() => setScopeFilter(f.id)}
                          style={{
                            height: 26,
                            padding: '0 10px',
                            borderRadius: 'var(--radius-pill)',
                            backgroundColor: active ? 'var(--selected)' : 'var(--surface)',
                            border: active
                              ? '1px solid color-mix(in srgb, var(--accent) 36%, transparent)'
                              : '1px solid var(--border)',
                            color: active ? 'var(--accent)' : 'var(--muted)',
                            fontSize: 12,
                            fontWeight: active ? 600 : 450,
                          }}
                        >
                          {f.label}
                        </button>
                      );
                    })}
                  </div>

                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {linkedProjectBuckets.length > 0 ? (
                      <select
                        data-testid="desktop-quick-project-filter-select"
                        value={
                          scopeFilter.startsWith('project:')
                            ? scopeFilter.slice('project:'.length)
                            : ''
                        }
                        onChange={(e) => {
                          const v = e.target.value;
                          setScopeFilter(v ? (`project:${v}` as QuickScopeFilter) : 'all');
                        }}
                        style={{
                          height: 26,
                          padding: '0 7px',
                          borderRadius: 'var(--radius-md)',
                          backgroundColor: 'var(--surface)',
                          border: '1px solid var(--border)',
                          color: 'var(--muted)',
                          fontSize: 11.5,
                        }}
                      >
                        <option value="">{zh ? '按项目筛选' : 'Filter by project'}</option>
                        {linkedProjectBuckets.map((b) => (
                          <option key={b.slug} value={b.slug}>
                            {b.name} ({b.count})
                          </option>
                        ))}
                      </select>
                    ) : null}

                    {machines.length > 0 ? (
                      <select
                        data-testid="desktop-quick-machine-filter-select"
                        value={listFilter}
                        onChange={(e) =>
                          setListFilter(e.target.value as 'all' | 'local' | 'remote' | `ssh:${string}`)
                        }
                        style={{
                          height: 26,
                          padding: '0 7px',
                          borderRadius: 'var(--radius-md)',
                          backgroundColor: 'var(--surface)',
                          border: '1px solid var(--border)',
                          color: 'var(--muted)',
                          fontSize: 11.5,
                        }}
                      >
                        <option value="all">{zh ? '全部机器' : 'All machines'}</option>
                        <option value="local">{zh ? '本机' : 'Local'}</option>
                        {machines.map((m) => (
                          <option key={m.name} value={`ssh:${m.name}`}>
                            {m.name}
                          </option>
                        ))}
                      </select>
                    ) : null}

                    <input
                      value={listQuery}
                      onChange={(e) => setListQuery(e.target.value)}
                      placeholder={zh ? '筛选会话…' : 'Filter sessions…'}
                      style={{
                        height: 26,
                        width: 140,
                        padding: '0 8px',
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--foreground)',
                        fontSize: 12,
                      }}
                    />
                  </div>
                </div>

                {/* Active List */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {filteredOverviewRows.map((q) => {
                    const live = resolveQuickLiveState(q, terminals);
                    const pSlug = quickSessionProjectSlug(q);
                    const pName = quickSessionProjectName(q, mergedState.pms);
                    const dotCol =
                      live.status === 'blocked'
                        ? 'var(--blocked)'
                        : live.status === 'working'
                          ? 'var(--working)'
                          : 'var(--dim)';
                    return (
                      <button
                        key={q.id}
                        type="button"
                        data-testid={`desktop-quick-list-row-${q.id}`}
                        onClick={() => selectQuickSession(q.id)}
                        onContextMenu={(e) => sessionMenu(e, q)}
                        style={{
                          width: '100%',
                          padding: '10px 12px',
                          borderRadius: 'var(--radius-xl)',
                          backgroundColor: 'var(--surface)',
                          border: '1px solid var(--border)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          textAlign: 'left',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                          <span
                            style={{
                              width: 7,
                              height: 7,
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor: dotCol,
                              flexShrink: 0,
                            }}
                          />
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div
                              style={{
                                fontSize: 13,
                                fontWeight: 550,
                                color: 'var(--foreground)',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {q.title || q.id}
                            </div>
                            <div
                              style={{
                                fontSize: 11.5,
                                color: 'var(--dim)',
                                display: 'flex',
                                alignItems: 'center',
                                gap: 6,
                                marginTop: 2,
                              }}
                            >
                              <span>{formatHostLabel(q.machine)}</span>
                              <span>·</span>
                              <span>{formatSessionEngine(q)}</span>
                              {pSlug ? (
                                <span
                                  data-testid={`desktop-quick-row-project-${q.id}`}
                                  style={{ color: 'var(--accent)' }}
                                >
                                  · {pName || pSlug}
                                </span>
                              ) : (
                                <span data-testid={`desktop-quick-row-unlinked-${q.id}`}>
                                  · {zh ? '独立' : 'Unlinked'}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <span className="tabular-nums" style={{ fontSize: 11.5, color: 'var(--dim)', flexShrink: 0 }}>
                          {ageFrom(q.updated_at || q.created_at || '', nowMs, lang)}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {/* Archived Fold */}
                {archivedQuickRows.length > 0 ? (
                  <div style={{ marginTop: 6 }}>
                    <button
                      type="button"
                      onClick={() => setArchivedOpen((v) => !v)}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        fontSize: 12,
                        color: 'var(--dim)',
                        padding: '4px 0',
                      }}
                    >
                      {archivedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      <span>
                        {zh
                          ? `已归档 (${archivedQuickRows.length})`
                          : `Archived (${archivedQuickRows.length})`}
                      </span>
                    </button>
                    {archivedOpen ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 6 }}>
                        {archivedQuickRows.map((q) => (
                          <button
                            key={q.id}
                            type="button"
                            onClick={() => selectQuickSession(q.id)}
                            onContextMenu={(e) => sessionMenu(e, q)}
                            style={{
                              width: '100%',
                              padding: '8px 12px',
                              borderRadius: 'var(--radius-lg)',
                              backgroundColor: 'var(--surface)',
                              border: '1px solid var(--border-subtle)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              opacity: 0.72,
                              textAlign: 'left',
                            }}
                          >
                            <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                              {q.title || q.id}
                            </span>
                            <span style={{ fontSize: 11, color: 'var(--dim)' }}>
                              {zh ? '已归档' : 'Archived'}
                            </span>
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        ) : (
          /* Active Quick Session: Unified ConversationStream + Unified Composer */
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <TranscriptConversationStream
              scrollScopeKey={`quick:${hostId}:${activeSession.id}`}
              turns={turns}
              pm={activeLinkedPm}
              tasks={linkedTasks}
              enableBareThreads={caps.bareThreadLinks}
              baseRoot="local"
              baseDir={activeSession.cwd || null}
              machine={machine || null}
              lang={lang}
              density="desktop"
              isWorking={activeLiveState.isWorking}
              hasEarlier={snapshot.hasEarlier}
              loadingEarlier={snapshot.loadingEarlier}
              earlierLoadedCount={snapshot.earlierLoadedCount}
              onLoadEarlier={() => void store?.loadEarlier()}
              loadingInitial={snapshot.loadingInitial}
              error={snapshot.error}
              expandedTools={snapshot.expandedTools}
              onToggleTool={(k) => store?.toggleExpandedTool(k)}
              onAddQuote={handleAddQuote}
              activeRemarkAnchorKey={inlineRemark?.anchorKey ?? null}
              inlineRemarkOpen={Boolean(inlineRemark)}
              quoteEnabled={caps.quoteAndRemark}
              onStreamScrollDelta={handleStreamScrollDelta}
              onOpenLocalFile={openLocalFileInPanel}
              highlightTerms={searchTerms}
              highlightedKey={searchMatches[quickSearchIdx] ?? null}
              scrollRequest={scrollRequest}
              streamTestId="desktop-quick-stream"
              toolsTestIdPrefix="desktop-quick-tools"
              thinkingTestIdPrefix="desktop-quick-thinking"
              userAttachmentsTestIdPrefix="desktop-quick-user-attachments"
              bubbleQuoteCardTestId="desktop-quick-bubble-quote-card"
              turnActionsTestIdPrefix="desktop-quick-turn-actions"
              scrollBottomTestId="desktop-quick-scroll-bottom"
              turnsErrorTestId="desktop-quick-turns-error"
              loadEarlierTestId="desktop-quick-load-earlier-btn"
              agentLabel={formatSessionEngine(activeSession)}
              renderInlineQuestion={(turn, part) => {
                const tIdx = turns.indexOf(turn);
                const pIdx = turn.parts.indexOf(part);
                const superseded = isInlineQuickQuestionSuperseded(turns, tIdx, pIdx);
                const ans = answeredQuestions[part.key];
                const card = buildQuickTurnQuestionCard(part, {
                  sessionId: activeSession.id,
                  at: turn.at || '',
                  answered: Boolean(part.output?.trim()) || Boolean(ans) || superseded || isArchived,
                  chosen: ans?.chosen ?? -1,
                  answeredText: ans?.text || part.output || undefined,
                  lang,
                });
                if (!card) return null;
                return (
                  <div data-testid="desktop-quick-question-card">
                    <QuestionCard
                      question={card}
                      variant="desktop"
                      submitting={submittingQuestionKey === card.key}
                      error={questionErrors[card.key] || ''}
                      onSelectOption={(q, opt, idx) =>
                        void submitQuickQuestionAnswers(
                          q,
                          [
                            {
                              questionIndex: resolveQuestionStepIndex(q),
                              questionText: q.text || q.title,
                              optionIndices: [idx],
                              optionLabels: [opt],
                              multiSelect: false,
                            },
                          ],
                          part.name,
                        )
                      }
                      onSubmitAnswers={(q, items) => {
                        void submitQuickQuestionAnswers(q, items, part.name);
                      }}
                    />
                  </div>
                );
              }}
              tailNotice={
                <QuickStreamTailStatus
                  status={activeLiveState.status}
                  pendingDelivery={pendingDeliveryState.pendingDelivery}
                  hasActiveQuestion={inlineQuestionMeta.hasOpenInline || Boolean(tailQuestionCard)}
                  lastTurnToolsOnlyCount={lastTurnToolsOnlyCount}
                  terminalLabel={activeLiveState.liveTerminal?.address}
                  lang={lang}
                  variant="desktop"
                  onRefresh={() => void store?.refresh({ silent: false })}
                  onOpenTerminal={() => openWorkbenchTool('terminal')}
                />
              }
              tailQuestion={
                tailQuestionCard ? (
                  <div data-testid="desktop-quick-question-card">
                    <QuestionCard
                      question={tailQuestionCard}
                      variant="desktop"
                      submitting={submittingQuestionKey === tailQuestionCard.key}
                      error={questionErrors[tailQuestionCard.key] || ''}
                      onSelectOption={(q, opt, idx) =>
                        void submitQuickQuestionAnswers(
                          q,
                          [
                            {
                              questionIndex: resolveQuestionStepIndex(q),
                              questionText: q.text || q.title,
                              optionIndices: [idx],
                              optionLabels: [opt],
                              multiSelect: false,
                            },
                          ],
                          activeQuestion?.tool || 'AskUserQuestion',
                        )
                      }
                      onSubmitAnswers={(q, items) => {
                        void submitQuickQuestionAnswers(
                          q,
                          items,
                          activeQuestion?.tool || 'AskUserQuestion',
                        );
                      }}
                    />
                  </div>
                ) : null
              }
            />

            {/* Bottom Reply Composer or Archived Restore Bar */}
            {isArchived ? (
              <div
                style={{
                  padding: '12px 24px 16px',
                  display: 'flex',
                  justifyContent: 'center',
                  borderTop: '1px solid var(--border-subtle)',
                }}
              >
                <button
                  type="button"
                  onClick={() => void handleSessionAction('restore')}
                  style={{
                    height: 32,
                    padding: '0 14px',
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border)',
                    color: 'var(--foreground)',
                    fontSize: 12.5,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <RotateCcw size={13} />
                  <span>{t(lang, 'quickRestore')}</span>
                </button>
              </div>
            ) : (
              <Composer
                pm={activeLinkedPm}
                tasks={linkedTasks}
                enableMentions={caps.mentions}
                enableSlashCommands={false}
                quickAttachmentMode
                machine={machine || null}
                defaultPath={activeSession.cwd || undefined}
                targetTerminal={activeLiveState.liveTerminal?.address ?? null}
                draftStorageKey={draftKey('quick', activeSession.id, hostId)}
                incomingQuotes={composerQuotesPush}
                onJumpToEvent={(eventKey) =>
                  setScrollRequest((prev) => ({ key: eventKey, nonce: (prev?.nonce ?? 0) + 1 }))
                }
                placeholder={zh ? '继续追问…' : 'Follow up…'}
                isWorking={activeLiveState.isWorking}
                onInterrupt={() => void handleSessionAction('stop')}
                onSubmit={handleReplySubmit}
                focusTick={composerFocusTick}
                clearDraftSignal={clearDraftSignal}
                maxWidth={760}
                padX={isCompactHeader ? 12 : 24}
                composerTestId="desktop-quick-reply-composer"
                inputTestId="desktop-quick-reply-input"
                sendTestId="desktop-quick-reply-send"
                stopTestId="desktop-quick-reply-stop"
                attachTestId="desktop-quick-reply-attach-btn"
                attachmentsTestId="desktop-quick-reply-attachments"
                attachmentTestIdPrefix="quick-staged"
                fileInputTestId="desktop-quick-file-input"
                topNotice={
                  replyError ? (
                    <QuickComposerErrorBar
                      message={replyError}
                      lang={lang}
                      testId="desktop-quick-reply-error"
                      onRetry={() => void handleRetryReplyError()}
                      onOpenTerminal={() => openWorkbenchTool('terminal')}
                      onDismiss={() => {
                        lastFailedReplyRef.current = null;
                        store?.clearFailedPrompt();
                        setReplyError('');
                      }}
                    />
                  ) : null
                }
                lang={lang}
              />
            )}

            <InlineQuoteRemarkPopover
              request={inlineRemark}
              variant="desktop"
              lang={lang}
              onClose={() => {
                inlineRemarkScrollAccumRef.current = 0;
                setInlineRemark(null);
              }}
              onQueueQuote={(quote, reply) => {
                inlineRemarkScrollAccumRef.current = 0;
                setInlineRemark(null);
                setComposerQuotesPush((prev) => ({
                  entries: [{ quote, reply }],
                  nonce: (prev?.nonce ?? 0) + 1,
                  focusComposer: true,
                }));
                setComposerFocusTick((n) => n + 1);
              }}
            />
          </div>
        )}
      </div>

      {/* Unified Right SplitWorkbench Slot (mounted from y=0, full height!) */}
      {rightSlot?.(workspaceViewWidth)}

      {/* Handoff Modal (Send to PM / Save to Library) */}
      {handoffModal && activeSession ? (
        <div
          data-testid="desktop-quick-handoff-modal"
          onClick={() => !handoffModal.submitting && setHandoffModal(null)}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 130,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: 'var(--scrim-soft)',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: 440,
              maxWidth: '92vw',
              padding: 18,
              borderRadius: 'var(--radius-card)',
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border)',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 14, fontWeight: 600 }}>
              {handoffModal.target === 'pm' ? <Send size={14} /> : <FileText size={14} />}
              <span>
                {handoffModal.target === 'pm'
                  ? t(lang, 'quickSendToPm')
                  : t(lang, 'quickSaveToLibrary')}
              </span>
            </div>

            {handoffModal.target === 'library' ? (
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                <span style={{ color: 'var(--muted)' }}>{zh ? '文档路径' : 'Document path'}</span>
                <input
                  data-testid="desktop-quick-handoff-path-input"
                  value={handoffModal.docPath}
                  onChange={(e) =>
                    setHandoffModal((prev) => (prev ? { ...prev, docPath: e.target.value } : prev))
                  }
                  style={{
                    height: 32,
                    padding: '0 10px',
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--background)',
                    border: '1px solid var(--border)',
                    color: 'var(--foreground)',
                    fontSize: 12.5,
                  }}
                />
              </label>
            ) : null}

            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <span style={{ color: 'var(--muted)' }}>{zh ? '补充说明（可选）' : 'Note (optional)'}</span>
              <textarea
                data-testid="desktop-quick-handoff-note-input"
                rows={3}
                value={handoffModal.note}
                onChange={(e) =>
                  setHandoffModal((prev) => (prev ? { ...prev, note: e.target.value } : prev))
                }
                style={{
                  padding: '8px 10px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--background)',
                  border: '1px solid var(--border)',
                  color: 'var(--foreground)',
                  fontSize: 12.5,
                  resize: 'vertical',
                }}
              />
            </label>

            {handoffModal.error ? (
              <div style={{ fontSize: 12, color: 'var(--ansi1)' }}>{handoffModal.error}</div>
            ) : null}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                disabled={handoffModal.submitting}
                onClick={() => setHandoffModal(null)}
                style={{
                  height: 30,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--raised)',
                  fontSize: 12.5,
                }}
              >
                {zh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                data-testid="desktop-quick-handoff-confirm-btn"
                disabled={handoffModal.submitting}
                onClick={() => void handleSubmitHandoff()}
                style={{
                  height: 30,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--solid)',
                  color: 'var(--solid-fg)',
                  fontSize: 12.5,
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                {handoffModal.submitting ? <Loader2 size={12.5} className="spinner" /> : null}
                <span>
                  {handoffModal.target === 'pm'
                    ? t(lang, 'quickHandoffConfirm')
                    : t(lang, 'quickHandoffSaveConfirm')}
                </span>
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Delete Confirm Modal */}
      {activeSession && deleteTargetId === activeSession.id ? (
        <div
          onClick={() => setDeleteTargetId(null)}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 130,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: 'var(--scrim-soft)',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: 360,
              padding: 18,
              borderRadius: 'var(--radius-card)',
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border)',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
          >
            <div style={{ fontSize: 14, fontWeight: 600 }}>{activeSession.title}</div>
            <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
              {t(lang, 'deleteQuickConfirm')}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                onClick={() => setDeleteTargetId(null)}
                style={{
                  height: 30,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--raised)',
                  fontSize: 12.5,
                }}
              >
                {zh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setDeleteTargetId(null);
                  void handleSessionAction('delete');
                }}
                style={{
                  height: 30,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--ansi1)',
                  color: 'var(--on-emphasis)',
                  fontSize: 12.5,
                  fontWeight: 600,
                }}
              >
                {t(lang, 'quickDelete')}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <PromoteQuickModal
        open={promoteOpen}
        session={activeSession}
        variant="desktop"
        lang={lang}
        focusFolder={promoteFocusFolder}
        onClose={() => setPromoteOpen(false)}
        onPromoted={async (slug, m) => {
          await (m ? refreshRemote() : refreshAll());
          const targetKey = m ? `${m}/pm-${slug}` : `pm-${slug}`;
          selectProject(targetKey);
        }}
      />
    </div>
  );
};

export default QuickWorkspaceView;
