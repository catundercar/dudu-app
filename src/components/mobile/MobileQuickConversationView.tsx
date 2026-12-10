import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArrowDown,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  Copy,
  ExternalLink,
  FileText,
  Folder,
  FolderGit2,
  FolderPlus,
  Link2,
  Loader2,
  MoreHorizontal,
  RotateCcw,
  Send,
  Square,
  Terminal,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type {
  QuestionAnswerItem,
  QuickFileReadResponse,
  QuickFilesListResponse,
  QuickHandoffResponse,
  QuickScratchFile,
  QuickSessionRecord,
} from '../../bridge/types';
import {
  buildQuickDisplayTurns,
  buildQuickHandoffArgs,
  buildQuickLinkArgs,
  buildQuickQuestionCard,
  buildQuickSendArgs,
  buildQuickTurnQuestionCard,
  buildQuickUnlinkArgs,
  contextShort,
  decodeBase64Utf8,
  DOC_MAX_BYTES,
  draftKey,
  extractQuickQuestion,
  formatHcErrorMessage,
  formatQuickExecError,
  formatQuickFileSize,
  formatQuickQuestionAnswersSummary,
  formatQuoteScopeLabel,
  isImagePath,
  isInlineQuickQuestionSuperseded,
  isQuickSessionArchived,
  locateQuoteRange,
  machineClockOffsetMs,
  makeClientMsgId,
  normalizeQuote,
  type OptimisticQuickPrompt,
  projectDisplayName,
  type QuestionCardPart,
  type QuestionSubmissionItem,
  type QuoteItem,
  quickAttachmentPlaceholderText,
  quickEngineDisplay,
  quickProjectSlugForPm,
  quickQuestionFingerprint,
  quickSessionMachine,
  quickSessionProjectName,
  quickSessionProjectSlug,
  quickSessionSourceId,
  resolveConversationCapabilities,
  resolveQuickLiveState,
  resolveQuickPendingDelivery,
  resolveQuestionStepIndex,
  resolveSafeLocalDiskPath,
  t,
} from '../../domain';
import { copyTextToClipboard } from '../../domain/clipboard';
import { useApp } from '../../state/AppContext';
import { useTranscriptConversation } from '../../state/conversationStore';
import {
  inlineRemarkAnchorKey,
  type InlineRemarkRequest,
  InlineQuoteRemarkPopover,
  isImeComposingKeyEvent,
} from '../conversation/InlineQuoteRemarkPopover';
import {
  buildMultiQuoteOutgoingMessage,
  type IncomingQuotePush,
  type PendingQuoteEntry,
} from '../conversation/quoteStack';
import { NoWorkspaceIcon } from '../quick/NoWorkspaceIcon';
import { PromoteQuickModal } from '../quick/PromoteQuickModal';
import {
  QuickComposerErrorBar,
  QuickStatusBadge,
  QuickStreamTailStatus,
} from '../quick/QuickFeedback';
import {
  resolveQuickAttachmentsDir,
  stageQuickBrowserFiles,
} from '../quick/useQuickAttachments';
import { QuestionCard } from '../shared';
import {
  MobileComposer,
  type MobileComposerClearDraftSignal,
  type MobileComposerSubmitPayload,
} from './MobileComposer';
import { resolveMobilePmSlug } from './mobileHostAdapter';
import {
  MobileSelectionQuoteBar,
  useMobileTextSelection,
} from './MobileSelectionQuoteBar';
import { MobileSheetFrame } from './MobileSheetFrame';
import { MobileTerminalView } from './MobileTerminalView';
import { MobileTranscriptStream } from './MobileTranscriptStream';
import type { MobileConversationScrollHandle } from './useMobileConversationScroll';
import { useMobileKeyboard } from './useMobileKeyboard';

export interface MobileQuickConversationViewProps {
  quickId: string;
  initialSession?: QuickSessionRecord | null;
  portalContainer?: HTMLElement | null;
  onBack: () => void;
  onPromoted: (slug: string, machine: string) => void;
  onDeleted: () => void;
  onSheetOpenChange?: (open: boolean) => void;
  onActionMenuOpenChange?: (open: boolean) => void;
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
}

export const MobileQuickConversationView: React.FC<MobileQuickConversationViewProps> = ({
  quickId,
  initialSession = null,
  portalContainer = null,
  onBack,
  onPromoted,
  onDeleted,
  onSheetOpenChange,
  onActionMenuOpenChange,
  onRegisterBackHandler,
}) => {
  const {
    bootstrap,
    hostId,
    mergedState,
    machines,
    terminals,
    terminalsLoaded,
    lang,
    quickLedgerTick,
    remoteTick,
    refreshAll,
    refreshRemote,
    refreshTerminals,
    setLightboxImage,
  } = useApp();
  const zh = lang === 'zh';
  const attachmentsDir = useMemo(
    () => resolveQuickAttachmentsDir(mergedState.home || bootstrap?.ledgerHome),
    [mergedState.home, bootstrap?.ledgerHome],
  );

  const liveSession = useMemo<QuickSessionRecord | null>(() => {
    const rows = mergedState.quick_sessions ?? [];
    const hit = rows.find((q) => q.id === quickId || quickSessionSourceId(q) === quickId);
    if (hit) return hit;
    if (initialSession && (initialSession.id === quickId || quickSessionSourceId(initialSession) === quickId)) {
      return initialSession;
    }
    return null;
  }, [mergedState.quick_sessions, quickId, initialSession]);

  const [fetchedSession, setFetchedSession] = useState<QuickSessionRecord | null>(null);
  const session = liveSession ?? fetchedSession;
  const sourceId = session
    ? quickSessionSourceId(session)
    : quickId.includes('/')
      ? quickId.slice(quickId.indexOf('/') + 1)
      : quickId;
  const machine = session
    ? quickSessionMachine(session)
    : quickId.includes('/')
      ? quickId.slice(0, quickId.indexOf('/'))
      : '';

  const linkedSlug = quickSessionProjectSlug(session);
  const linkedName = quickSessionProjectName(session, mergedState.pms);
  const linkedPm = useMemo(() => {
    if (!linkedSlug) return null;
    return (
      (mergedState.pms ?? []).find(
        (p) =>
          String(p.machine ?? '').trim() === machine && quickProjectSlugForPm(p) === linkedSlug,
      ) ?? null
    );
  }, [mergedState.pms, linkedSlug, machine]);
  const linkedTasks = useMemo(() => {
    if (!linkedPm) return [];
    return (mergedState.tasks ?? []).filter((tk) => tk.pm === linkedPm.name);
  }, [mergedState.tasks, linkedPm]);

  const isArchived = isQuickSessionArchived(session);
  const capabilities = useMemo(
    () =>
      resolveConversationCapabilities('quick', {
        hasLinkedProject: Boolean(linkedSlug),
        archived: isArchived,
      }),
    [linkedSlug, isArchived],
  );

  const liveState = useMemo(
    () => resolveQuickLiveState(session, terminals),
    [session, terminals],
  );

  const clockOffsetMs = useMemo(
    () => machineClockOffsetMs(mergedState, machine || undefined),
    [mergedState, machine],
  );

  const remoteDisconnected = useMemo(() => {
    if (!machine) return false;
    const m = machines.find((entry) => entry.name === machine);
    return Boolean(m && m.state !== 'connected');
  }, [machine, machines]);

  const refreshSessionState = useCallback(() => {
    return machine ? refreshRemote() : refreshAll();
  }, [machine, refreshRemote, refreshAll]);

  const mountedRef = useRef<boolean>(true);
  const activeQuickIdRef = useRef<string>(quickId);
  activeQuickIdRef.current = quickId;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Fetch session metadata fallback if not yet present in mergedState
  useEffect(() => {
    if (liveSession || !sourceId) return;
    const expectedId = quickId;
    let cancelled = false;
    void tauriBridge
      .pmQuickQuery<{ session?: QuickSessionRecord }>('show', [sourceId], machine || null)
      .then((res) => {
        if (cancelled || !mountedRef.current || activeQuickIdRef.current !== expectedId) return;
        if (res?.session) setFetchedSession(res.session);
      })
      .catch(() => {
        /* ignore */
      });
    return () => {
      cancelled = true;
    };
  }, [liveSession, sourceId, machine, quickId]);

  const [clearDraftSignal, setClearDraftSignal] =
    useState<MobileComposerClearDraftSignal | null>(null);
  const [composerQuotesPush, setComposerQuotesPush] = useState<IncomingQuotePush | null>(null);
  const quotePushSeqRef = useRef<number>(1);
  const clearNonceRef = useRef<number>(1);
  const seqRef = useRef<number>(1);

  const lastFailedPayloadRef = useRef<{
    text: string;
    prompt: OptimisticQuickPrompt;
    attachments: string[];
    quotes?: PendingQuoteEntry[];
  } | null>(null);

  const handleFailedPromptReconciled = useCallback((prompt: OptimisticQuickPrompt) => {
    if (!mountedRef.current) return;
    lastFailedPayloadRef.current = null;
    clearNonceRef.current += 1;
    setClearDraftSignal({
      nonce: clearNonceRef.current,
      matchText: prompt.text,
    });
  }, []);

  // Track grace expiry for idle pending delivery spinner
  const [pendingGraceTick, setPendingGraceTick] = useState<number>(0);
  const [sendingMessage, setSendingMessage] = useState<boolean>(false);

  // Use PR 1 shared TranscriptConversationStore (LRU, single-flight + trailing coalescing,
  // --before pagination, #809 failed-send dedup, scoped tick revalidation, visibility-aware poll).
  const [shouldPollTurns, setShouldPollTurns] = useState<boolean>(false);
  const { store, snapshot } = useTranscriptConversation({
    hostId: hostId || 'local',
    mode: 'quick',
    sourceId: sourceId || null,
    machine: machine || null,
    pageLimit: 120,
    enabled: Boolean(sourceId),
    lang,
    clockOffsetMs,
    quickLedgerTick,
    remoteTick,
    shouldPoll: shouldPollTurns,
    pollIntervalMs: 2500,
    onFailedPromptReconciled: handleFailedPromptReconciled,
  });

  const {
    turnsRes,
    loadingInitial,
    loadingEarlier,
    earlierLoadedCount,
    hasEarlier,
    error: turnsError,
    optimisticPrompts,
    lastFailedPrompt,
    failedError,
    expandedTools,
    answeredQuestions,
  } = snapshot;

  const displayTurns = useMemo(
    () =>
      buildQuickDisplayTurns(turnsRes, optimisticPrompts, {
        lang,
        clockOffsetMs,
      }),
    [turnsRes, optimisticPrompts, lang, clockOffsetMs],
  );

  const pendingDeliveryState = useMemo(
    () =>
      resolveQuickPendingDelivery({
        liveState,
        turnsResponse: turnsRes,
        optimisticPrompts,
        sending: sendingMessage,
        terminalsLoaded,
        remoteDisconnected,
        clockOffsetMs,
        lang,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      liveState,
      turnsRes,
      optimisticPrompts,
      sendingMessage,
      terminalsLoaded,
      remoteDisconnected,
      clockOffsetMs,
      lang,
      pendingGraceTick,
    ],
  );

  useEffect(() => {
    const delay = pendingDeliveryState.graceExpiresInMs;
    if (delay === null) return;
    const timer = window.setTimeout(
      () => setPendingGraceTick((n) => n + 1),
      Math.max(10, delay),
    );
    return () => window.clearTimeout(timer);
  }, [pendingDeliveryState.graceExpiresInMs]);

  const nextShouldPoll = Boolean(sourceId) && pendingDeliveryState.shouldPoll;
  useEffect(() => {
    setShouldPollTurns(nextShouldPoll);
  }, [nextShouldPoll]);

  // Immediate settle refresh when live status flips working -> idle/blocked/done
  const prevLiveStatusRef = useRef<string>(liveState.status);
  useEffect(() => {
    const prev = prevLiveStatusRef.current;
    prevLiveStatusRef.current = liveState.status;
    if (prev === 'working' && liveState.status !== 'working' && store) {
      void store.refresh({ silent: true });
      const settleId = window.setTimeout(() => {
        if (mountedRef.current && activeQuickIdRef.current === quickId) {
          void store.refresh({ silent: true });
        }
      }, 1200);
      return () => window.clearTimeout(settleId);
    }
  }, [liveState.status, store, quickId]);

  const [submittingQuestionKey, setSubmittingQuestionKey] = useState<string | null>(null);
  const [questionErrors, setQuestionErrors] = useState<Record<string, string>>({});
  const [stopping, setStopping] = useState<boolean>(false);

  // Header inline rename state
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [renaming, setRenaming] = useState(false);

  // Sheets & modals state
  const [filesSheetOpen, setFilesSheetOpen] = useState(false);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesList, setFilesList] = useState<QuickScratchFile[]>([]);
  const [filesError, setFilesError] = useState('');
  const [previewFile, setPreviewFile] = useState<QuickFileReadResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [copiedFile, setCopiedFile] = useState(false);

  const [terminalSheetOpen, setTerminalSheetOpen] = useState(false);
  const [actionSheetOpen, setActionSheetOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [actionNotice, setActionNotice] = useState<{ text: string; slug?: string } | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [promoteFocusFolder, setPromoteFocusFolder] = useState(false);
  const [projectSheetOpen, setProjectSheetOpen] = useState(false);
  const [linkBusy, setLinkBusy] = useState(false);
  const [handoffSheet, setHandoffSheet] = useState<{
    target: 'pm' | 'library';
    note: string;
    docPath: string;
    submitting: boolean;
    error: string;
  } | null>(null);

  // Selection quote + inline remark popover state
  const [inlineRemark, setInlineRemark] = useState<InlineRemarkRequest | null>(null);
  const [copiedSelection, setCopiedSelection] = useState(false);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);

  const keyboard = useMobileKeyboard();
  const scrollHandleRef = useRef<MobileConversationScrollHandle | null>(null);
  const scrollElRef = useRef<HTMLDivElement | null>(null);
  // Keep scrollElRef synced for useMobileTextSelection
  const syncScrollElRef = useCallback(() => {
    scrollElRef.current = scrollHandleRef.current?.scrollRef.current ?? null;
  }, []);
  useEffect(() => {
    syncScrollElRef();
  });

  // Notify shell about open sheets / menus
  useEffect(() => {
    const anySheet = Boolean(
      filesSheetOpen ||
        terminalSheetOpen ||
        promoteOpen ||
        projectSheetOpen ||
        handoffSheet ||
        deleteConfirmOpen,
    );
    onSheetOpenChange?.(anySheet);
  }, [
    filesSheetOpen,
    terminalSheetOpen,
    promoteOpen,
    projectSheetOpen,
    handoffSheet,
    deleteConfirmOpen,
    onSheetOpenChange,
  ]);

  useEffect(() => {
    onActionMenuOpenChange?.(Boolean(actionSheetOpen || inlineRemark));
  }, [actionSheetOpen, inlineRemark, onActionMenuOpenChange]);

  const rawTextByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const turn of displayTurns) {
      if (turn.role === 'user') {
        map.set(turn.key, turn.text);
      } else {
        const textCombined = turn.parts
          .filter((p): p is Extract<(typeof turn.parts)[number], { kind: 'text' }> => p.kind === 'text')
          .map((p) => p.text)
          .join('\n\n');
        if (textCombined) map.set(turn.key, textCombined);
      }
    }
    return map;
  }, [displayTurns]);

  const {
    selectionQuote,
    getLatestSelection,
    beginBarInteraction,
    consumeSelection,
    dismissSelection,
  } = useMobileTextSelection({
    containerRef: scrollElRef,
    rawMarkdownByKey: rawTextByKey,
    disabled:
      !capabilities.quoteAndRemark ||
      Boolean(
        filesSheetOpen ||
          terminalSheetOpen ||
          actionSheetOpen ||
          promoteOpen ||
          projectSheetOpen ||
          handoffSheet ||
          deleteConfirmOpen ||
          inlineRemark,
      ),
  });

  // Register LIFO Android/iOS back handler
  useEffect(() => {
    if (!onRegisterBackHandler) return;
    onRegisterBackHandler(() => {
      if (deleteConfirmOpen) {
        setDeleteConfirmOpen(false);
        return true;
      }
      if (handoffSheet && !handoffSheet.submitting) {
        setHandoffSheet(null);
        return true;
      }
      if (projectSheetOpen) {
        setProjectSheetOpen(false);
        return true;
      }
      if (inlineRemark) {
        setInlineRemark(null);
        return true;
      }
      if (actionSheetOpen) {
        setActionSheetOpen(false);
        return true;
      }
      if (promoteOpen) {
        setPromoteOpen(false);
        return true;
      }
      if (terminalSheetOpen) {
        setTerminalSheetOpen(false);
        return true;
      }
      if (previewFile) {
        setPreviewFile(null);
        return true;
      }
      if (filesSheetOpen) {
        setFilesSheetOpen(false);
        return true;
      }
      if (selectionQuote) {
        dismissSelection();
        return true;
      }
      if (editingTitle) {
        setEditingTitle(false);
        return true;
      }
      return false;
    });
    return () => onRegisterBackHandler(null);
  }, [
    onRegisterBackHandler,
    deleteConfirmOpen,
    handoffSheet,
    projectSheetOpen,
    inlineRemark,
    actionSheetOpen,
    promoteOpen,
    terminalSheetOpen,
    previewFile,
    filesSheetOpen,
    selectionQuote,
    dismissSelection,
    editingTitle,
  ]);

  const handleConfirmSelectionQuote = useCallback(() => {
    if (!capabilities.quoteAndRemark) return;
    const snap = consumeSelection();
    if (!snap) return;
    const range = locateQuoteRange(snap.rawMarkdown, snap.text);
    const quote = normalizeQuote(
      {
        id: `${snap.eventKey}#selection#${Date.now().toString(36)}`,
        sourceEventKey: snap.eventKey,
        targetKey: snap.eventKey,
        author: snap.author,
        time: snap.time,
        fullText: snap.text,
        scope: 'selection',
        scopeLabel: formatQuoteScopeLabel('selection', range, lang),
        range,
      },
      lang,
    );
    if (!quote) return;
    setInlineRemark({
      quote,
      anchorKey: inlineRemarkAnchorKey(quote),
      anchorRect: null,
    });
  }, [capabilities.quoteAndRemark, consumeSelection, lang]);

  const handleCopySelectionQuote = useCallback(() => {
    const snap = getLatestSelection();
    if (!snap) return;
    void copyTextToClipboard(snap.text).then((ok) => {
      if (!ok || !mountedRef.current) {
        dismissSelection();
        return;
      }
      setCopiedSelection(true);
      window.setTimeout(() => {
        if (mountedRef.current) setCopiedSelection(false);
        dismissSelection();
      }, 650);
    });
  }, [getLatestSelection, dismissSelection]);

  const handleQueueInlineQuote = useCallback(
    (quote: QuoteItem, replyText: string) => {
      setInlineRemark(null);
      quotePushSeqRef.current += 1;
      const entry: PendingQuoteEntry = { quote, reply: replyText };
      setComposerQuotesPush({
        nonce: quotePushSeqRef.current,
        entries: [entry],
      });
    },
    [],
  );

  // Send message to quick session (used by both MobileComposer and Retry)
  const sendQuickMessage = useCallback(
    async (
      wireText: string,
      attachmentPaths: string[],
      displayTextForDraftMatch?: string,
    ): Promise<boolean> => {
      if (!sourceId || !store) return false;
      const expectedId = quickId;
      const trimmed =
        wireText.trim() ||
        (attachmentPaths.length > 0 ? quickAttachmentPlaceholderText(lang) : '');
      if (!trimmed) return false;

      const msgId = makeClientMsgId(Date.now(), seqRef.current++);
      const prompt: OptimisticQuickPrompt = {
        msgId,
        text: trimmed,
        tsMs: Date.now(),
        ...(attachmentPaths.length > 0
          ? { attachments: attachmentPaths.map((p) => ({ path: p })) }
          : {}),
      };

      setSendingMessage(true);
      store.clearFailedPrompt();
      store.addOptimisticPrompt(prompt);

      try {
        const argv = buildQuickSendArgs({
          sourceId,
          text: trimmed,
          msgId,
          attachments: attachmentPaths,
          machine,
          asyncSend: !machine,
        });
        const res = await tauriBridge.pmExec(argv, machine || null);
        if (!mountedRef.current || activeQuickIdRef.current !== expectedId) return true;
        if (res.code !== 0) {
          const errMsg = formatQuickExecError(lang, 'send', res);
          const alreadyLanded = store.markPromptFailed(prompt, errMsg, {
            lang,
            clockOffsetMs,
          });
          if (alreadyLanded) {
            lastFailedPayloadRef.current = null;
            return true;
          }
          lastFailedPayloadRef.current = {
            text: displayTextForDraftMatch ?? trimmed,
            prompt,
            attachments: attachmentPaths,
          };
          return false;
        }
        lastFailedPayloadRef.current = null;
        void store.refresh({ silent: true, force: true });
        void refreshSessionState();
        return true;
      } catch (err) {
        if (!mountedRef.current || activeQuickIdRef.current !== expectedId) return true;
        const errMsg = formatQuickExecError(lang, 'send', err);
        const alreadyLanded = store.markPromptFailed(prompt, errMsg, {
          lang,
          clockOffsetMs,
        });
        if (alreadyLanded) {
          lastFailedPayloadRef.current = null;
          return true;
        }
        lastFailedPayloadRef.current = {
          text: displayTextForDraftMatch ?? trimmed,
          prompt,
          attachments: attachmentPaths,
        };
        return false;
      } finally {
        if (mountedRef.current) setSendingMessage(false);
      }
    },
    [sourceId, store, quickId, lang, machine, clockOffsetMs, refreshSessionState],
  );

  const handleComposerSubmit = useCallback(
    async (payload: MobileComposerSubmitPayload): Promise<boolean> => {
      const attachPaths = payload.attachments.map((a) => a.path);
      const pendingQuotes = payload.pendingQuotes ?? [];
      const wireText =
        pendingQuotes.length > 0
          ? buildMultiQuoteOutgoingMessage(payload.text, pendingQuotes, [], { lang })
          : payload.text;
      // Do NOT call `onPending()` eagerly before `pmExec` returns so that on failure
      // the user's draft text stays intact for one-tap retry (preserving mobileQuick.test.tsx).
      return sendQuickMessage(wireText, attachPaths, payload.text);
    },
    [lang, sendQuickMessage],
  );

  const handleRetryFailedSend = useCallback(async () => {
    if (!store) return;
    if (store.reconcileFailedPrompt({ lang, clockOffsetMs })) {
      return;
    }
    const failed = lastFailedPayloadRef.current;
    const failedPrompt = failed?.prompt ?? lastFailedPrompt;
    if (!failedPrompt) return;
    const retryAttachments =
      failed?.attachments ??
      (failedPrompt.attachments ?? [])
        .map((a) => String(a?.path ?? '').trim())
        .filter(Boolean);
    const ok = await sendQuickMessage(
      failedPrompt.text,
      retryAttachments,
      failed?.text ?? failedPrompt.text,
    );
    if (ok && mountedRef.current) {
      clearNonceRef.current += 1;
      setClearDraftSignal({
        nonce: clearNonceRef.current,
        matchText: failed?.text ?? failedPrompt.text,
      });
    }
  }, [store, lang, clockOffsetMs, lastFailedPrompt, sendQuickMessage]);

  const handleStopQuick = useCallback(async () => {
    if (!sourceId || stopping) return;
    const expectedId = quickId;
    setStopping(true);
    setActionError('');
    try {
      const res = await tauriBridge.pmExec(['quick', 'stop', sourceId, '--json'], machine || null);
      if (!mountedRef.current || activeQuickIdRef.current !== expectedId) return;
      if (res.code !== 0) {
        setActionError(formatQuickExecError(lang, 'stop', res));
      } else {
        void refreshTerminals();
        void refreshSessionState();
        void store?.refresh({ silent: true, force: true });
      }
    } catch (err) {
      if (mountedRef.current && activeQuickIdRef.current === expectedId) {
        setActionError(formatQuickExecError(lang, 'stop', err));
      }
    } finally {
      if (mountedRef.current) setStopping(false);
    }
  }, [sourceId, stopping, quickId, machine, lang, refreshTerminals, refreshSessionState, store]);

  // Question answering (live terminal -> hcAnswerQuestion, hibernated -> pm quick send)
  const submitQuickQuestionAnswers = useCallback(
    async (
      card: QuestionCardPart,
      answers: QuestionSubmissionItem[],
      toolName: string,
    ): Promise<boolean> => {
      if (!sourceId || !answers.length || submittingQuestionKey) return false;
      const summary = formatQuickQuestionAnswersSummary(answers);
      if (!summary) return false;

      const qKey = card.key;
      const expectedId = quickId;
      setSubmittingQuestionKey(qKey);
      setQuestionErrors((prev) => {
        if (!prev[qKey]) return prev;
        const next = { ...prev };
        delete next[qKey];
        return next;
      });

      const liveQuickTerm = liveState.liveTerminal;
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
              void store?.refresh({ silent: true });
            }
            throw new Error(
              ansRes.error || (zh ? '问题卡作答失败，请重试' : 'Failed to answer question'),
            );
          }
          if (!ansRes.menuStillOpen && mountedRef.current && activeQuickIdRef.current === expectedId) {
            store?.setAnsweredQuestion(qKey, summary);
          }
          void refreshTerminals();
          void refreshSessionState();
          void store?.refresh({ silent: true, force: true });
          window.setTimeout(() => {
            if (mountedRef.current && activeQuickIdRef.current === expectedId) {
              void store?.refresh({ silent: true });
            }
          }, 600);
          return true;
        } catch (err) {
          if (mountedRef.current && activeQuickIdRef.current === expectedId) {
            const errMsg = formatHcErrorMessage(
              err,
              zh ? '问题卡作答失败' : 'Failed to answer question',
            );
            setQuestionErrors((prev) => ({ ...prev, [qKey]: errMsg }));
          }
          return false;
        } finally {
          if (mountedRef.current) {
            setSubmittingQuestionKey((cur) => (cur === qKey ? null : cur));
          }
        }
      }

      // Hibernated quick session (no live terminal): resume & deliver via `pm quick send --question`.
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
        if (!mountedRef.current || activeQuickIdRef.current !== expectedId) return true;
        if (res.code !== 0) {
          throw new Error(formatQuickExecError(lang, 'send', res));
        }
        store?.setAnsweredQuestion(qKey, summary);
        void refreshTerminals();
        void refreshSessionState();
        void store?.refresh({ silent: true, force: true });
        return true;
      } catch (err) {
        if (mountedRef.current && activeQuickIdRef.current === expectedId) {
          const errMsg = formatHcErrorMessage(
            err,
            zh ? '问题卡作答失败' : 'Failed to answer question',
          );
          setQuestionErrors((prev) => ({ ...prev, [qKey]: errMsg }));
        }
        return false;
      } finally {
        if (mountedRef.current) {
          setSubmittingQuestionKey((cur) => (cur === qKey ? null : cur));
        }
      }
    },
    [
      sourceId,
      submittingQuestionKey,
      quickId,
      liveState.liveTerminal,
      machine,
      store,
      zh,
      lang,
      refreshTerminals,
      refreshSessionState,
    ],
  );

  // Quick-specific header & sheet actions (all call refreshSessionState -> refreshRemote when SSH)
  const handleRenameSubmit = useCallback(async () => {
    const nextTitle = titleDraft.trim();
    if (!nextTitle || !sourceId || renaming) {
      setEditingTitle(false);
      return;
    }
    const expectedId = quickId;
    setRenaming(true);
    setActionError('');
    try {
      const res = await tauriBridge.pmExec(
        ['quick', 'rename', sourceId, nextTitle, '--json'],
        machine || null,
      );
      if (!mountedRef.current || activeQuickIdRef.current !== expectedId) return;
      if (res.code === 0) {
        setEditingTitle(false);
        void refreshSessionState();
      } else {
        setActionError(formatQuickExecError(lang, 'rename', res));
      }
    } catch (err) {
      if (mountedRef.current && activeQuickIdRef.current === expectedId) {
        setActionError(formatQuickExecError(lang, 'rename', err));
      }
    } finally {
      if (mountedRef.current) setRenaming(false);
    }
  }, [titleDraft, sourceId, renaming, quickId, machine, refreshSessionState, lang]);

  const loadScratchFiles = useCallback(async () => {
    if (!sourceId) return;
    const expectedId = quickId;
    setFilesLoading(true);
    setFilesError('');
    try {
      const res = await tauriBridge.pmQuickQuery<QuickFilesListResponse>(
        'files',
        [sourceId],
        machine || null,
      );
      if (!mountedRef.current || activeQuickIdRef.current !== expectedId) return;
      setFilesList(Array.isArray(res?.files) ? res.files : []);
    } catch (err) {
      if (mountedRef.current && activeQuickIdRef.current === expectedId) {
        setFilesError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) setFilesLoading(false);
    }
  }, [sourceId, quickId, machine]);

  const handleOpenFilesSheet = useCallback(() => {
    setActionSheetOpen(false);
    setPreviewFile(null);
    setFilesSheetOpen(true);
    void loadScratchFiles();
  }, [loadScratchFiles]);

  const handleOpenScratchFile = useCallback(
    async (file: QuickScratchFile) => {
      const expectedId = quickId;
      if (isImagePath(file.path) && session?.cwd) {
        const fullPath = `${session.cwd.replace(/\/+$/, '')}/${file.path.replace(/^\/+/, '')}`;
        try {
          const b64 = await tauriBridge.readLocalFileBase64(fullPath, machine || null);
          if (!mountedRef.current || activeQuickIdRef.current !== expectedId) return;
          if (b64.dataBase64) {
            setLightboxImage({
              src: `data:${b64.mime};base64,${b64.dataBase64}`,
              path: fullPath,
              machine: machine || null,
              alt: file.path,
            });
            return;
          }
        } catch {
          /* fall back to file read */
        }
      }
      setPreviewLoading(true);
      setCopiedFile(false);
      try {
        const res = await tauriBridge.pmQuickQuery<QuickFileReadResponse>(
          'files',
          [sourceId, '--read', file.path],
          machine || null,
        );
        if (!mountedRef.current || activeQuickIdRef.current !== expectedId) return;
        setPreviewFile(res);
      } catch (err) {
        if (mountedRef.current && activeQuickIdRef.current === expectedId) {
          setFilesError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) setPreviewLoading(false);
      }
    },
    [quickId, session?.cwd, machine, sourceId, setLightboxImage],
  );

  const handleOpenExternalLocalFile = useCallback(
    async (diskPath: string) => {
      const expectedId = quickId;
      const safePath = resolveSafeLocalDiskPath(diskPath);
      setActionSheetOpen(false);
      setFilesSheetOpen(true);
      setCopiedFile(false);
      setFilesError('');
      if (!safePath) {
        setPreviewFile(null);
        setFilesError(
          zh
            ? '安全策略禁止读取该路径（无效路径或敏感文件）'
            : 'Access denied: cannot read this path (invalid or sensitive file).',
        );
        return;
      }
      setPreviewLoading(true);
      try {
        const res = await tauriBridge.readLocalFileBase64(safePath, machine || null, DOC_MAX_BYTES);
        if (!mountedRef.current || activeQuickIdRef.current !== expectedId) return;
        if (res?.dataBase64) {
          const decoded = decodeBase64Utf8(res.dataBase64);
          if (decoded !== null) {
            setPreviewFile({
              id: sourceId || 'local',
              path: safePath,
              size: res.bytes,
              binary: false,
              text: decoded,
            });
            return;
          }
          setPreviewFile({
            id: sourceId || 'local',
            path: safePath,
            size: res.bytes,
            binary: true,
          });
          return;
        }
        setPreviewFile(null);
        setFilesError(zh ? '无法读取文件内容' : 'Could not read file content.');
      } catch (err) {
        if (mountedRef.current && activeQuickIdRef.current === expectedId) {
          setPreviewFile(null);
          setFilesError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) setPreviewLoading(false);
      }
    },
    [quickId, machine, sourceId, zh],
  );

  const handleSessionAction = useCallback(
    async (verb: 'stop' | 'archive' | 'restore' | 'delete') => {
      if (!sourceId || actionBusy) return;
      const expectedId = quickId;
      setActionBusy(true);
      setActionSheetOpen(false);
      setActionError('');
      try {
        const res = await tauriBridge.pmExec(
          ['quick', verb, sourceId, '--json'],
          machine || null,
        );
        if (!mountedRef.current || activeQuickIdRef.current !== expectedId) return;
        if (res.code === 0) {
          await refreshSessionState();
          if (verb === 'delete') {
            onDeleted();
          } else {
            void store?.refresh({ silent: true, force: true });
          }
        } else {
          setActionError(formatQuickExecError(lang, verb, res));
        }
      } catch (err) {
        if (mountedRef.current && activeQuickIdRef.current === expectedId) {
          setActionError(formatQuickExecError(lang, verb, err));
        }
      } finally {
        if (mountedRef.current) setActionBusy(false);
      }
    },
    [sourceId, actionBusy, quickId, machine, refreshSessionState, onDeleted, store, lang],
  );

  const linkableProjects = useMemo(
    () =>
      (mergedState.pms ?? []).filter(
        (p) => !p.archived && String(p.machine ?? '').trim() === machine,
      ),
    [mergedState.pms, machine],
  );

  const handleLinkProject = useCallback(
    async (projectSlug: string) => {
      if (!sourceId || linkBusy) return;
      const expectedId = quickId;
      setLinkBusy(true);
      setProjectSheetOpen(false);
      setActionError('');
      try {
        const res = await tauriBridge.pmExec(
          buildQuickLinkArgs(sourceId, projectSlug),
          machine || null,
        );
        if (!mountedRef.current || activeQuickIdRef.current !== expectedId) return;
        if (res.code === 0) {
          await refreshSessionState();
        } else {
          setActionError(formatQuickExecError(lang, 'link', res));
        }
      } catch (err) {
        if (mountedRef.current && activeQuickIdRef.current === expectedId) {
          setActionError(formatQuickExecError(lang, 'link', err));
        }
      } finally {
        if (mountedRef.current) setLinkBusy(false);
      }
    },
    [sourceId, linkBusy, quickId, machine, refreshSessionState, lang],
  );

  const handleUnlinkProject = useCallback(async () => {
    if (!sourceId || linkBusy) return;
    const expectedId = quickId;
    setLinkBusy(true);
    setProjectSheetOpen(false);
    setActionSheetOpen(false);
    setActionError('');
    try {
      const res = await tauriBridge.pmExec(buildQuickUnlinkArgs(sourceId), machine || null);
      if (!mountedRef.current || activeQuickIdRef.current !== expectedId) return;
      if (res.code === 0) {
        await refreshSessionState();
      } else {
        setActionError(formatQuickExecError(lang, 'unlink', res));
      }
    } catch (err) {
      if (mountedRef.current && activeQuickIdRef.current === expectedId) {
        setActionError(formatQuickExecError(lang, 'unlink', err));
      }
    } finally {
      if (mountedRef.current) setLinkBusy(false);
    }
  }, [sourceId, linkBusy, quickId, machine, refreshSessionState, lang]);

  const openHandoffSheet = useCallback(
    (target: 'pm' | 'library') => {
      setActionSheetOpen(false);
      setProjectSheetOpen(false);
      setHandoffSheet({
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
    if (!handoffSheet || !sourceId || !linkedSlug || handoffSheet.submitting) return;
    const expectedId = quickId;
    setHandoffSheet((prev) => (prev ? { ...prev, submitting: true, error: '' } : prev));
    try {
      const msgId =
        handoffSheet.target === 'pm' ? makeClientMsgId(Date.now(), seqRef.current++) : undefined;
      const argv = buildQuickHandoffArgs({
        sourceId,
        to: handoffSheet.target,
        project: linkedSlug,
        text: handoffSheet.note,
        docPath: handoffSheet.target === 'library' ? handoffSheet.docPath : undefined,
        msgId,
      });
      const res = await tauriBridge.pmExec(argv, machine || null);
      if (!mountedRef.current || activeQuickIdRef.current !== expectedId) return;
      if (res.code !== 0) {
        const errText = formatQuickExecError(
          lang,
          handoffSheet.target === 'pm' ? 'send-to-pm' : 'handoff',
          res,
        );
        setHandoffSheet((prev) => (prev ? { ...prev, submitting: false, error: errText } : prev));
        return;
      }
      let parsed: QuickHandoffResponse | null = null;
      try {
        parsed = JSON.parse(res.stdout.trim()) as QuickHandoffResponse;
      } catch {
        /* ignore */
      }
      const targetName = parsed?.project_name || linkedName || linkedSlug;
      if (handoffSheet.target === 'pm') {
        setActionNotice({
          text: t(lang, 'quickSentToPm', targetName),
          slug: linkedSlug,
        });
      } else {
        const savedPath = parsed?.doc?.path || handoffSheet.docPath || `quick/${sourceId}.md`;
        setActionNotice({
          text: t(lang, 'quickSavedToLibrary', savedPath),
          slug: linkedSlug,
        });
      }
      setHandoffSheet(null);
      void refreshSessionState();
    } catch (err) {
      if (mountedRef.current && activeQuickIdRef.current === expectedId) {
        const errText = formatQuickExecError(
          lang,
          handoffSheet.target === 'pm' ? 'send-to-pm' : 'handoff',
          err,
        );
        setHandoffSheet((prev) => (prev ? { ...prev, submitting: false, error: errText } : prev));
      }
    }
  }, [handoffSheet, sourceId, linkedSlug, quickId, linkedName, machine, lang, refreshSessionState]);

  const handleUploadQuickFiles = useCallback(
    async (files: File[]) => {
      return stageQuickBrowserFiles(files, {
        destDir: attachmentsDir,
        machine: machine || null,
        terminal: null,
        lang,
        useMobileAdapter: true,
      });
    },
    [attachmentsDir, machine, lang],
  );

  // Active question & inline question deduplication
  const activeQuestion = useMemo(() => {
    if (session?.status === 'archived' || isArchived) return null;
    return extractQuickQuestion(session, turnsRes, displayTurns);
  }, [session, isArchived, turnsRes, displayTurns]);

  const inlineQuestionMeta = useMemo(() => {
    const fingerprints = new Set<string>();
    let hasOpenInline = false;
    displayTurns.forEach((turn, tIdx) => {
      if (turn.role !== 'assistant') return;
      turn.parts.forEach((part, pIdx) => {
        if (part.kind !== 'question' || !part.questions.length) return;
        const fp = quickQuestionFingerprint(part.questions);
        if (fp) fingerprints.add(fp);
        const superseded = isInlineQuickQuestionSuperseded(displayTurns, tIdx, pIdx);
        if (!isArchived && !superseded && !part.output?.trim() && !answeredQuestions[part.key]) {
          hasOpenInline = true;
        }
      });
    });
    return { fingerprints, hasOpenInline };
  }, [displayTurns, answeredQuestions, isArchived]);

  const activeQuestionFingerprint = useMemo(() => {
    if (!activeQuestion) return '';
    return quickQuestionFingerprint(activeQuestion.questions ?? [activeQuestion]);
  }, [activeQuestion]);

  const tailQuestionCard = useMemo(() => {
    if (!activeQuestion) return null;
    if (activeQuestionFingerprint && inlineQuestionMeta.fingerprints.has(activeQuestionFingerprint)) {
      return null;
    }
    const answeredText = answeredQuestions[activeQuestion.key];
    return buildQuickQuestionCard(activeQuestion, {
      sessionId: session?.id || quickId,
      lang,
      at: session?.updated_at || '',
      answered: Boolean(answeredText),
      answeredText,
    });
  }, [
    activeQuestion,
    session?.id,
    session?.updated_at,
    quickId,
    activeQuestionFingerprint,
    inlineQuestionMeta.fingerprints,
    answeredQuestions,
    lang,
  ]);

  const hasOpenQuestion = Boolean(
    inlineQuestionMeta.hasOpenInline || (tailQuestionCard && tailQuestionCard.open),
  );

  const lastTurnToolsOnlyCount = useMemo(() => {
    const last = displayTurns[displayTurns.length - 1];
    if (!last || last.role !== 'assistant') return 0;
    const hasText = last.parts.some((p) => p.kind === 'text' && p.text.trim());
    if (hasText) return 0;
    let total = 0;
    for (const p of last.parts) {
      if (p.kind === 'tools') total += p.calls.length;
    }
    return total;
  }, [displayTurns]);

  const scratchFilesCount = Math.max(
    Number(session?.scratch_files_count) || 0,
    Number(turnsRes?.scratch_files_count) || 0,
  );

  const ctx = contextShort(session?.context_tokens);
  const sublineParts = [
    linkedSlug ? '' : t(lang, 'noWorkspace'),
    machine ? `ssh:${machine}` : '',
    session ? quickEngineDisplay(session) : '',
    ctx,
  ].filter(Boolean);

  const quickDraftStorageKey = draftKey('quick', quickId, hostId || 'local');

  const jumpToBottomChip = showJumpToBottom ? (
    <button
      type="button"
      data-testid="mobile-quick-jump-bottom-btn"
      className="m-press-pill m-jump-bottom"
      onClick={() => scrollHandleRef.current?.scrollToBottom({ smooth: true })}
    >
      <ArrowDown size={13.5} style={{ color: 'var(--m-ink-2)', flexShrink: 0 }} aria-hidden="true" />
      <span>{zh ? '回到底部' : 'Jump to latest'}</span>
    </button>
  ) : null;

  const terminalOverlayEl = terminalSheetOpen ? (
    <MobileTerminalView
      open={terminalSheetOpen}
      onClose={() => setTerminalSheetOpen(false)}
      testId="quick-terminal-sheet"
      scope={{
        kind: 'quick',
        quickId: sourceId,
        cwd: session?.cwd ?? null,
        machine: machine || null,
        title: session?.title || sourceId,
      }}
    />
  ) : null;

  return (
    <div
      data-testid="mobile-quick-conversation-view"
      style={{
        marginTop: keyboard.viewportTop,
        marginBottom: keyboard.bottomOffset,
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
      {/* Header: left-aligned Back + Title/Link, right-aligned compact actions */}
      <header
        data-testid="quick-conv-header"
        style={{
          paddingTop: 'calc(6px + var(--mobile-header-safe-top, env(safe-area-inset-top)))',
          paddingLeft: 14,
          paddingRight: 14,
          paddingBottom: 8,
          borderBottom: '1px solid var(--m-line)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexShrink: 0,
        }}
      >
        <div
          data-testid="quick-conv-header-leading"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flex: '1 1 auto',
            minWidth: 0,
          }}
        >
          <button
            type="button"
            data-testid="quick-conv-back-btn"
            className="mobile-circle-btn"
            onClick={onBack}
            aria-label={zh ? '返回' : 'Back'}
          >
            <ChevronLeft size={19} />
          </button>

          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
            {editingTitle ? (
              <input
                data-testid="quick-conv-title-input"
                type="text"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => void handleRenameSubmit()}
                onKeyDown={(e) => {
                  if (isImeComposingKeyEvent(e)) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleRenameSubmit();
                  } else if (e.key === 'Escape') {
                    setEditingTitle(false);
                  }
                }}
                autoFocus
                style={{
                  height: 26,
                  padding: '0 8px',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--m-line-strong)',
                  backgroundColor: 'var(--m-surface-2)',
                  color: 'var(--m-ink)',
                  fontSize: 16,
                  fontWeight: 600,
                  outline: 'none',
                }}
              />
            ) : (
              <button
                type="button"
                data-testid="quick-conv-title-btn"
                onClick={() => {
                  setTitleDraft(session?.title || sourceId);
                  setEditingTitle(true);
                }}
                style={{
                  textAlign: 'left',
                  fontSize: 15.5,
                  fontWeight: 650,
                  color: 'var(--m-ink)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {session?.title || sourceId}
              </button>
            )}

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 11.5,
                color: 'var(--m-ink-3)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              <QuickStatusBadge
                status={liveState.status}
                lang={lang}
                variant="mobile"
                testId="quick-conv-status-badge"
              />
              {capabilities.quickProjectLink && (
                <button
                  type="button"
                  data-testid="quick-conv-project-btn"
                  disabled={linkBusy}
                  onClick={() => setProjectSheetOpen(true)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 3,
                    padding: '1px 6px',
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: linkedSlug ? 'var(--m-surface-2)' : 'transparent',
                    border: '1px solid var(--m-line)',
                    color: linkedSlug ? 'var(--m-ink)' : 'var(--m-ink-3)',
                    fontSize: 11,
                    fontWeight: linkedSlug ? 550 : 450,
                    maxWidth: 132,
                    flexShrink: 0,
                  }}
                >
                  {linkedSlug ? (
                    <Folder size={10} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                  ) : (
                    <Link2 size={10} style={{ flexShrink: 0 }} />
                  )}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {linkedSlug ? linkedName : t(lang, 'quickLinkProject')}
                  </span>
                  <ChevronDown size={9.5} style={{ flexShrink: 0 }} />
                </button>
              )}
              {sublineParts.length > 0 && (
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {sublineParts.join(' · ')}
                </span>
              )}
            </div>
          </div>
        </div>

        <div
          data-testid="quick-conv-header-actions"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}
        >
          {linkedSlug && (
            <button
              type="button"
              data-testid="quick-conv-header-send-to-pm-btn"
              className="m-press-pill"
              onClick={() => openHandoffSheet('pm')}
              aria-label={t(lang, 'quickSendToPm')}
              title={t(lang, 'quickSendToPm')}
              style={{
                height: 36,
                padding: '0 10px',
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-surface-2)',
                border: '1px solid var(--m-line-strong)',
                color: 'var(--m-ink)',
                fontSize: 12,
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                flexShrink: 0,
              }}
            >
              <Send size={12.5} style={{ color: 'var(--accent)' }} />
              <span>{zh ? '发给 PM' : 'To PM'}</span>
            </button>
          )}

          <button
            type="button"
            data-testid="quick-conv-files-btn"
            className="m-press-pill"
            onClick={handleOpenFilesSheet}
            aria-label={t(lang, 'scratchFiles', scratchFilesCount)}
            style={{
              height: 36,
              padding: '0 10px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-surface-2)',
              border: '1px solid var(--m-line)',
              color: 'var(--m-ink)',
              fontSize: 12.5,
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              flexShrink: 0,
            }}
          >
            <FileText size={14} style={{ color: 'var(--m-ink-2)' }} />
            {scratchFilesCount > 0 && (
              <span className="font-mono tabular-nums">{scratchFilesCount}</span>
            )}
          </button>

          <button
            type="button"
            data-testid="quick-conv-more-btn"
            className="mobile-circle-btn"
            onClick={() => setActionSheetOpen(true)}
            aria-label={zh ? '更多菜单' : 'More actions'}
          >
            <MoreHorizontal size={16} />
          </button>
        </div>
      </header>

      {/* Promoted Notice Banner if already promoted */}
      {session?.promoted_to &&
        (() => {
          const promotedRaw = session.promoted_to;
          const promotedClean = promotedRaw.replace(/^pm-/, '').trim();
          const promotedPm =
            mergedState.pms.find((p) => {
              if (machine && String(p.machine ?? '').trim() !== machine) return false;
              if (!machine && p.machine) return false;
              return (
                p.slug === promotedClean ||
                resolveMobilePmSlug(p) === promotedClean ||
                p.name === promotedRaw ||
                p.sourceName === promotedRaw ||
                p.sourceName === `pm-${promotedClean}`
              );
            }) ??
            mergedState.pms.find(
              (p) =>
                p.slug === promotedClean ||
                resolveMobilePmSlug(p) === promotedClean ||
                p.name === promotedRaw,
            ) ??
            null;
          const promotedLabel = (promotedPm ? projectDisplayName(promotedPm) : '') || promotedRaw;
          return (
            <div
              data-testid="quick-conv-promoted-banner"
              style={{
                padding: '8px 16px',
                backgroundColor: 'var(--m-surface)',
                borderBottom: '1px solid var(--m-line)',
                fontSize: 12.5,
                color: 'var(--m-ink-2)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <span>{t(lang, 'quickPromotedTo', promotedLabel)}</span>
              <button
                type="button"
                onClick={() => onPromoted(promotedRaw, machine)}
                style={{ color: 'var(--accent)', fontWeight: 600 }}
              >
                {zh ? '打开项目' : 'Open project'}
              </button>
            </div>
          );
        })()}

      {actionNotice && (
        <div
          role="status"
          data-testid="quick-conv-action-notice"
          style={{
            margin: '8px 16px 0',
            padding: '8px 12px',
            borderRadius: 'var(--radius-card)',
            backgroundColor: 'var(--m-surface)',
            border: '1px solid var(--m-line-strong)',
            color: 'var(--m-ink)',
            fontSize: 12.5,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
            <Check size={13} style={{ color: 'var(--done)', flexShrink: 0 }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {actionNotice.text}
            </span>
          </span>
          {actionNotice.slug && (
            <button
              type="button"
              data-testid="quick-conv-notice-open-project"
              onClick={() => {
                const targetSlug = actionNotice.slug!;
                setActionNotice(null);
                onPromoted(targetSlug, machine);
              }}
              style={{ color: 'var(--accent)', fontWeight: 600, fontSize: 12, flexShrink: 0 }}
            >
              {t(lang, 'quickOpenLinkedProject')}
            </button>
          )}
          <button
            type="button"
            onClick={() => setActionNotice(null)}
            aria-label={zh ? '关闭提示' : 'Dismiss'}
            style={{ color: 'var(--m-ink-3)', flexShrink: 0, padding: 2 }}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          data-testid="quick-conv-action-error"
          style={{
            margin: '8px 16px 0',
            padding: '8px 12px',
            borderRadius: 'var(--radius-card)',
            backgroundColor: 'var(--m-surface)',
            border: '1px solid var(--m-dot-warn)',
            color: 'var(--m-dot-warn)',
            fontSize: 12.5,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{actionError}</span>
          <button
            type="button"
            data-testid="quick-conv-action-error-dismiss"
            onClick={() => setActionError('')}
            aria-label={zh ? '关闭错误提示' : 'Dismiss error'}
            style={{ color: 'var(--m-dot-warn)', flexShrink: 0, padding: 2 }}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Unified Mobile Transcript Stream (shared Store + ThinkingCard + ToolCallsCard + ChatMarkdown + --before pagination) */}
      <MobileTranscriptStream
        scrollScopeKey={`${hostId || 'local'}:quick:${quickId}`}
        turns={displayTurns}
        pm={linkedPm}
        tasks={linkedTasks}
        enableBareThreads={capabilities.bareThreadLinks}
        baseRoot="local"
        baseDir={session?.cwd || null}
        machine={machine || null}
        lang={lang}
        isWorking={liveState.status === 'working'}
        hasEarlier={capabilities.pagination && hasEarlier}
        loadingEarlier={loadingEarlier}
        earlierLoadedCount={earlierLoadedCount}
        onLoadEarlier={() => void store?.loadEarlier()}
        loadingInitial={loadingInitial}
        error={
          turnsError ? (
            <QuickComposerErrorBar
              message={turnsError}
              lang={lang}
              variant="mobile"
              testId="quick-conv-turns-error"
              onRetry={() => void store?.refresh({ silent: false, force: true })}
              onDismiss={() => void store?.refresh({ silent: true })}
            />
          ) : null
        }
        emptyState={
          <div
            style={{
              padding: '32px 12px',
              textAlign: 'center',
              fontSize: 13.5,
              color: 'var(--m-ink-3)',
              lineHeight: 1.5,
            }}
          >
            {liveState.status === 'working'
              ? zh
                ? '会话已启动，正在等待首条回复…'
                : 'Session started, waiting for the first reply…'
              : zh
                ? '暂无对话记录，直接发送消息开始对话。'
                : 'No messages yet. Send a message to start.'}
          </div>
        }
        expandedTools={expandedTools}
        onToggleTool={(key) => store?.toggleExpandedTool(key)}
        onOpenLocalFile={(diskPath) => void handleOpenExternalLocalFile(diskPath)}
        keyboard={keyboard}
        onScrollDelta={() => {
          if (inlineRemark) setInlineRemark(null);
        }}
        scrollHandleRef={scrollHandleRef}
        onShowJumpToBottomChange={setShowJumpToBottom}
        padding="14px 16px"
        streamTestId="quick-conv-scroll"
        toolsTestIdPrefix="mobile-quick-tools"
        thinkingTestIdPrefix="mobile-quick-thinking"
        userAttachmentsTestIdPrefix="mobile-quick-user-attachments"
        userAttachmentItemTestIdPrefix="quick-user"
        loadEarlierTestId="mobile-quick-load-earlier"
        assistantAuthorLabel={session ? quickEngineDisplay(session) || 'Assistant' : 'Assistant'}
        renderInlineQuestion={(turn, part, _isLastAssistant, turnIdx, partIdx) => {
          const partFp = quickQuestionFingerprint(part.questions);
          const multiSelectOverride = Boolean(
            activeQuestion?.multiSelect &&
              activeQuestionFingerprint &&
              partFp === activeQuestionFingerprint,
          );
          const answeredText = answeredQuestions[part.key];
          const superseded =
            isArchived || isInlineQuickQuestionSuperseded(displayTurns, turnIdx, partIdx);
          const card = buildQuickTurnQuestionCard(part, {
            sessionId: session?.id || quickId,
            lang,
            at: turn.at,
            atMs: turn.atMs,
            answered: Boolean(answeredText) || superseded,
            answeredText,
            multiSelectOverride,
          });
          if (!card) return null;
          return (
            <div style={{ marginTop: 4 }}>
              <QuestionCard
                key={part.key}
                question={card}
                lang={lang}
                variant="mobile"
                testId="quick-question-card"
                submitting={submittingQuestionKey === card.key}
                error={questionErrors[card.key] || ''}
                onSelectOption={(qCard, option, idx) =>
                  void submitQuickQuestionAnswers(
                    qCard,
                    [
                      {
                        questionIndex: resolveQuestionStepIndex(qCard, 0),
                        questionText: qCard.text || qCard.title,
                        optionIndices: [idx],
                        optionLabels: [option],
                        multiSelect: Boolean(qCard.multiSelect),
                      },
                    ],
                    part.name || 'AskUserQuestion',
                  )
                }
                onSubmitAnswers={(qCard, answers) =>
                  void submitQuickQuestionAnswers(qCard, answers, part.name || 'AskUserQuestion')
                }
              />
            </div>
          );
        }}
        tailNotice={
          <QuickStreamTailStatus
            status={liveState.status}
            pendingDelivery={pendingDeliveryState.pendingDelivery}
            hasActiveQuestion={hasOpenQuestion}
            lastTurnToolsOnlyCount={lastTurnToolsOnlyCount}
            terminalLabel={liveState.terminal}
            lang={lang}
            variant="mobile"
            onRefresh={() => {
              void refreshTerminals();
              void refreshSessionState();
              void store?.refresh({ silent: false, force: true });
            }}
            onOpenTerminal={() => setTerminalSheetOpen(true)}
          />
        }
        tailQuestion={
          tailQuestionCard && activeQuestion ? (
            <div style={{ marginTop: 4 }}>
              <QuestionCard
                key={tailQuestionCard.key}
                question={tailQuestionCard}
                lang={lang}
                variant="mobile"
                testId="quick-question-card"
                submitting={submittingQuestionKey === tailQuestionCard.key}
                error={questionErrors[tailQuestionCard.key] || ''}
                onSelectOption={(qCard, option, idx) =>
                  void submitQuickQuestionAnswers(
                    qCard,
                    [
                      {
                        questionIndex: resolveQuestionStepIndex(qCard, 0),
                        questionText: qCard.text || qCard.title,
                        optionIndices: [idx],
                        optionLabels: [option],
                        multiSelect: Boolean(qCard.multiSelect),
                      },
                    ],
                    activeQuestion.tool,
                  )
                }
                onSubmitAnswers={(qCard, answers) =>
                  void submitQuickQuestionAnswers(qCard, answers, activeQuestion.tool)
                }
              />
            </div>
          ) : null
        }
      />

      {/* Unified Composer (or Archived Restore Footer) — kept as immediate sibling of quick-conv-scroll */}
      {isArchived ? (
        <div
          data-testid="quick-conv-composer"
          style={{
            padding: '12px 16px calc(12px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))',
            borderTop: '1px solid var(--m-line)',
            backgroundColor: 'var(--m-surface)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexShrink: 0,
          }}
        >
          <span style={{ fontSize: 13, color: 'var(--m-ink-2)' }}>
            {zh ? '此临时会话已归档' : 'This temp session is archived'}
          </span>
          <button
            type="button"
            data-testid="quick-conv-restore-btn"
            disabled={actionBusy}
            onClick={() => void handleSessionAction('restore')}
            style={{
              height: 34,
              padding: '0 14px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-cta-bg)',
              color: 'var(--m-cta-ink)',
              fontSize: 13,
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <RotateCcw size={13.5} />
            <span>{zh ? '恢复会话' : 'Restore'}</span>
          </button>
        </div>
      ) : (
        <MobileComposer
          mode="quick"
          pm={linkedPm}
          projectSlug={linkedSlug || undefined}
          machine={machine || null}
          draftStorageKey={quickDraftStorageKey}
          tasks={linkedTasks}
          incomingQuotes={composerQuotesPush}
          isWorking={liveState.status === 'working'}
          interrupting={stopping}
          disabled={remoteDisconnected}
          enableMentions={capabilities.mentions}
          enableSlashCommands={capabilities.slashCommands}
          enableAttachments={capabilities.attachments}
          uploadFiles={handleUploadQuickFiles}
          clearDraftSignal={clearDraftSignal}
          placeholder={t(lang, 'quickComposerPlaceholder')}
          trailingFloatingSlot={selectionQuote ? null : jumpToBottomChip}
          topNotice={
            failedError ? (
              <QuickComposerErrorBar
                message={failedError}
                lang={lang}
                variant="mobile"
                testId="quick-conv-send-error"
                onRetry={
                  lastFailedPrompt || lastFailedPayloadRef.current
                    ? () => void handleRetryFailedSend()
                    : undefined
                }
                onDismiss={() => store?.clearFailedPrompt()}
              />
            ) : null
          }
          onInterrupt={capabilities.stopTurn ? handleStopQuick : undefined}
          onHeightChange={() => scrollHandleRef.current?.pinIfNearBottom()}
          onJumpToEvent={(evKey) => scrollHandleRef.current?.scrollToItemKey(evKey)}
          onSubmit={handleComposerSubmit}
          composerTestId="quick-conv-composer"
          inputTestId="quick-conv-input"
          sendTestId="quick-conv-send-btn"
          stopTestId="quick-conv-stop-btn"
          attachButtonTestId="quick-conv-attach-btn"
          fileInputTestId="quick-conv-file-input"
          attachmentsTestId="quick-conv-attachments"
          attachmentItemTestIdPrefix="quick-staged"
          lang={lang}
        />
      )}

      {/* Docked iOS Selection Quote Bar */}
      <MobileSelectionQuoteBar
        selection={selectionQuote}
        lang={lang}
        copied={copiedSelection}
        onBeginInteraction={beginBarInteraction}
        onQuote={handleConfirmSelectionQuote}
        onCopy={handleCopySelectionQuote}
        onDismiss={dismissSelection}
      />

      {/* Inline Quote Remark Popover */}
      <InlineQuoteRemarkPopover
        request={inlineRemark}
        variant="mobile"
        lang={lang}
        onClose={() => setInlineRemark(null)}
        onQueueQuote={handleQueueInlineQuote}
      />

      {/* Scratch Files Sheet */}
      <MobileSheetFrame
        open={filesSheetOpen}
        onClose={() => setFilesSheetOpen(false)}
        variant="docked"
        height="72dvh"
        zIndex={220}
        portalContainer={portalContainer}
        testId="quick-files-sheet"
        header={{
          leadingAction: previewFile ? (
            <button
              type="button"
              onClick={() => setPreviewFile(null)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 13.5,
                fontWeight: 600,
                color: 'var(--m-ink)',
                minWidth: 0,
              }}
            >
              <ChevronLeft size={16} />
              <span
                className="font-mono"
                style={{
                  maxWidth: 200,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {previewFile.path}
              </span>
            </button>
          ) : undefined,
          icon: previewFile ? undefined : <FileText size={15} style={{ color: 'var(--m-ink-2)' }} />,
          title: previewFile ? '' : t(lang, 'scratchFiles', filesList.length),
          trailingAction:
            previewFile && previewFile.text !== undefined ? (
              <button
                type="button"
                onClick={() => {
                  void copyTextToClipboard(previewFile.text || '').then((ok) => {
                    if (ok && mountedRef.current) setCopiedFile(true);
                  });
                }}
                style={{
                  height: 28,
                  padding: '0 9px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  fontSize: 12,
                  color: copiedFile ? 'var(--m-dot-work)' : 'var(--m-ink-2)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                }}
              >
                {copiedFile ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedFile ? (zh ? '已复制' : 'Copied') : zh ? '复制' : 'Copy'}</span>
              </button>
            ) : undefined,
        }}
      >
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 14 }}>
          {filesLoading || previewLoading ? (
            <div style={{ padding: 28, display: 'flex', justifyContent: 'center' }}>
              <Loader2 size={18} className="spinner" style={{ color: 'var(--m-ink-3)' }} />
            </div>
          ) : filesError ? (
            <div style={{ fontSize: 13, color: 'var(--m-dot-warn)' }}>{filesError}</div>
          ) : previewFile ? (
            previewFile.binary ? (
              <div style={{ fontSize: 13, color: 'var(--m-ink-2)' }}>
                {zh ? '二进制文件无法文本预览' : 'Binary file preview unavailable'} (
                {formatQuickFileSize(previewFile.size)})
              </div>
            ) : (
              <pre
                data-testid="quick-file-preview-content"
                className="selectable-text font-mono"
                style={{
                  margin: 0,
                  padding: 12,
                  borderRadius: 'var(--radius-card)',
                  backgroundColor: 'var(--m-surface-2)',
                  fontSize: 12,
                  lineHeight: 1.5,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  color: 'var(--m-ink)',
                }}
              >
                {previewFile.text || ''}
              </pre>
            )
          ) : filesList.length === 0 ? (
            <div
              style={{
                padding: '32px 12px',
                textAlign: 'center',
                fontSize: 13,
                color: 'var(--m-ink-3)',
              }}
            >
              {t(lang, 'quickNoFiles')}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {filesList.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  data-testid={`quick-file-item-${f.path}`}
                  className="m-press-row"
                  onClick={() => void handleOpenScratchFile(f)}
                  style={{
                    width: '100%',
                    minHeight: 44,
                    padding: '8px 10px',
                    borderRadius: 'var(--radius-xl)',
                    backgroundColor: 'var(--m-surface-2)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    textAlign: 'left',
                  }}
                >
                  <span
                    className="font-mono"
                    style={{
                      fontSize: 13,
                      color: 'var(--m-ink)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {f.path}
                  </span>
                  <span
                    className="font-mono tabular-nums"
                    style={{ fontSize: 11.5, color: 'var(--m-ink-3)', flexShrink: 0 }}
                  >
                    {formatQuickFileSize(f.size)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </MobileSheetFrame>

      {/* Interactive Sandbox PTY Terminal (reusing generalized MobileTerminalView) */}
      {portalContainer && terminalOverlayEl
        ? createPortal(terminalOverlayEl, portalContainer)
        : terminalOverlayEl}

      {/* Overflow Action Sheet (portaled outside transform ancestors) */}
      <MobileSheetFrame
        open={actionSheetOpen}
        onClose={() => setActionSheetOpen(false)}
        variant="floating"
        zIndex={225}
        padding={8}
        portalContainer={portalContainer}
        testId="quick-action-sheet"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {linkedSlug ? (
            <>
              <button
                type="button"
                data-testid="quick-conv-send-to-pm-btn"
                className="m-press-row"
                onClick={() => openHandoffSheet('pm')}
                style={{
                  minHeight: 46,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-modal)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  fontSize: 14.5,
                  fontWeight: 550,
                  color: 'var(--m-ink)',
                }}
              >
                <Send size={15} style={{ color: 'var(--accent)' }} />
                <span>{t(lang, 'quickSendToPm')}</span>
              </button>

              <button
                type="button"
                data-testid="quick-conv-save-library-btn"
                className="m-press-row"
                onClick={() => openHandoffSheet('library')}
                style={{
                  minHeight: 46,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-modal)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  fontSize: 14.5,
                  color: 'var(--m-ink)',
                }}
              >
                <BookOpen size={15} style={{ color: 'var(--m-ink-2)' }} />
                <span>{t(lang, 'quickSaveToLibrary')}</span>
              </button>

              <button
                type="button"
                data-testid="quick-conv-link-project-btn"
                className="m-press-row"
                onClick={() => {
                  setActionSheetOpen(false);
                  setProjectSheetOpen(true);
                }}
                style={{
                  minHeight: 46,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-modal)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  fontSize: 14.5,
                  color: 'var(--m-ink)',
                }}
              >
                <Folder size={15} style={{ color: 'var(--m-ink-2)' }} />
                <span>{t(lang, 'quickSwitchProject')}</span>
              </button>

              <button
                type="button"
                data-testid="quick-conv-unlink-btn"
                className="m-press-row"
                onClick={() => void handleUnlinkProject()}
                style={{
                  minHeight: 46,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-modal)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  fontSize: 14.5,
                  color: 'var(--m-ink-2)',
                }}
              >
                <Unlink size={15} />
                <span>{t(lang, 'quickUnlinkProject')}</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                data-testid="quick-conv-link-project-btn"
                className="m-press-row"
                onClick={() => {
                  setActionSheetOpen(false);
                  setProjectSheetOpen(true);
                }}
                style={{
                  minHeight: 46,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-modal)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  fontSize: 14.5,
                  fontWeight: 550,
                  color: 'var(--m-ink)',
                }}
              >
                <Link2 size={15} style={{ color: 'var(--accent)' }} />
                <span>{t(lang, 'quickLinkProject')}</span>
              </button>

              <button
                type="button"
                data-testid="quick-action-promote"
                className="m-press-row"
                onClick={() => {
                  setActionSheetOpen(false);
                  setPromoteFocusFolder(false);
                  setPromoteOpen(true);
                }}
                style={{
                  minHeight: 46,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-modal)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  fontSize: 14.5,
                  color: 'var(--m-ink)',
                }}
              >
                <FolderGit2 size={15} style={{ color: 'var(--m-ink-2)' }} />
                <span>{t(lang, 'quickPromoteToProject')}</span>
              </button>

              <button
                type="button"
                data-testid="quick-action-bind-folder"
                className="m-press-row"
                onClick={() => {
                  setActionSheetOpen(false);
                  setPromoteFocusFolder(true);
                  setPromoteOpen(true);
                }}
                style={{
                  minHeight: 46,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-modal)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  fontSize: 14.5,
                  color: 'var(--m-ink)',
                }}
              >
                <FolderPlus size={15} style={{ color: 'var(--m-ink-2)' }} />
                <span>{t(lang, 'quickBindFolder')}</span>
              </button>
            </>
          )}

          <div style={{ height: 1, backgroundColor: 'var(--m-line)', margin: '2px 8px' }} />

          <button
            type="button"
            data-testid="quick-action-files"
            className="m-press-row"
            onClick={handleOpenFilesSheet}
            style={{
              minHeight: 46,
              padding: '0 12px',
              borderRadius: 'var(--radius-modal)',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              fontSize: 14.5,
              color: 'var(--m-ink)',
            }}
          >
            <FileText size={15} style={{ color: 'var(--m-ink-2)' }} />
            <span>{t(lang, 'scratchFiles', scratchFilesCount)}</span>
          </button>

          <button
            type="button"
            data-testid="quick-action-terminal"
            className="m-press-row"
            onClick={() => {
              setActionSheetOpen(false);
              setTerminalSheetOpen(true);
            }}
            style={{
              minHeight: 46,
              padding: '0 12px',
              borderRadius: 'var(--radius-modal)',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              fontSize: 14.5,
              color: 'var(--m-ink)',
            }}
          >
            <Terminal size={15} style={{ color: 'var(--m-ink-2)' }} />
            <span>{zh ? '打开交互终端' : 'Open terminal'}</span>
          </button>

          {liveState.status === 'working' && (
            <button
              type="button"
              data-testid="quick-action-stop"
              className="m-press-row"
              onClick={() => {
                setActionSheetOpen(false);
                void handleStopQuick();
              }}
              style={{
                minHeight: 46,
                padding: '0 12px',
                borderRadius: 'var(--radius-modal)',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                fontSize: 14.5,
                color: 'var(--m-dot-warn)',
              }}
            >
              <Square size={14} />
              <span>{zh ? '停止当前轮次' : 'Stop turn'}</span>
            </button>
          )}

          {isArchived ? (
            <button
              type="button"
              data-testid="quick-action-restore"
              className="m-press-row"
              onClick={() => void handleSessionAction('restore')}
              style={{
                minHeight: 46,
                padding: '0 12px',
                borderRadius: 'var(--radius-modal)',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                fontSize: 14.5,
                color: 'var(--m-ink)',
              }}
            >
              <RotateCcw size={15} style={{ color: 'var(--m-ink-2)' }} />
              <span>{zh ? '恢复会话' : 'Restore session'}</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="quick-action-archive"
              className="m-press-row"
              onClick={() => void handleSessionAction('archive')}
              style={{
                minHeight: 46,
                padding: '0 12px',
                borderRadius: 'var(--radius-modal)',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                fontSize: 14.5,
                color: 'var(--m-ink)',
              }}
            >
              <Archive size={15} style={{ color: 'var(--m-ink-2)' }} />
              <span>{zh ? '归档会话' : 'Archive session'}</span>
            </button>
          )}

          <button
            type="button"
            data-testid="quick-action-delete"
            className="m-press-row"
            onClick={() => {
              setActionSheetOpen(false);
              setDeleteConfirmOpen(true);
            }}
            style={{
              minHeight: 46,
              padding: '0 12px',
              borderRadius: 'var(--radius-modal)',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              fontSize: 14.5,
              color: 'var(--m-dot-warn)',
            }}
          >
            <Trash2 size={15} />
            <span>{zh ? '删除会话及沙箱' : 'Delete session & sandbox'}</span>
          </button>
        </div>
      </MobileSheetFrame>

      {/* Delete Confirm Dialog (portaled) */}
      <MobileSheetFrame
        open={deleteConfirmOpen}
        onClose={() => setDeleteConfirmOpen(false)}
        variant="dialog"
        zIndex={235}
        portalContainer={portalContainer}
        testId="quick-conv-delete-confirm"
      >
        <div style={{ fontSize: 16, fontWeight: 650, color: 'var(--m-ink)' }}>
          {zh ? '确认删除临时会话？' : 'Delete temp session?'}
        </div>
        <div style={{ fontSize: 13, lineHeight: 1.45, color: 'var(--m-ink-2)' }}>
          {zh
            ? `将永久删除「${session?.title || sourceId}」及其沙箱目录中的临时文件，此操作不可撤销。`
            : `Permanently delete "${session?.title || sourceId}" and its sandbox files. This cannot be undone.`}
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
          <button
            type="button"
            onClick={() => setDeleteConfirmOpen(false)}
            style={{
              flex: 1,
              height: 40,
              borderRadius: 'var(--radius-card)',
              backgroundColor: 'var(--m-surface-2)',
              color: 'var(--m-ink)',
              fontSize: 14,
              fontWeight: 550,
            }}
          >
            {zh ? '取消' : 'Cancel'}
          </button>
          <button
            type="button"
            data-testid="quick-conv-delete-confirm-btn"
            disabled={actionBusy}
            onClick={() => {
              setDeleteConfirmOpen(false);
              void handleSessionAction('delete');
            }}
            style={{
              flex: 1,
              height: 40,
              borderRadius: 'var(--radius-card)',
              backgroundColor: 'var(--m-dot-warn)',
              color: 'var(--m-cta-ink)',
              fontSize: 14,
              fontWeight: 600,
            }}
          >
            {zh ? '删除' : 'Delete'}
          </button>
        </div>
      </MobileSheetFrame>

      {/* Project Link Picker Sheet */}
      <MobileSheetFrame
        open={projectSheetOpen}
        onClose={() => setProjectSheetOpen(false)}
        variant="floating"
        maxHeight="65dvh"
        zIndex={230}
        padding="12px 10px 10px"
        portalContainer={portalContainer}
        testId="quick-project-link-sheet"
        header={{
          icon: <NoWorkspaceIcon size={15} color="var(--m-ink-2)" />,
          title: linkedSlug ? t(lang, 'quickSwitchProject') : t(lang, 'quickLinkProject'),
        }}
      >
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            paddingTop: 8,
          }}
        >
          {linkedSlug && (
            <button
              type="button"
              data-testid="quick-project-sheet-open-pm"
              className="m-press-row"
              onClick={() => {
                setProjectSheetOpen(false);
                onPromoted(linkedSlug, machine);
              }}
              style={{
                minHeight: 42,
                padding: '0 12px',
                borderRadius: 'var(--radius-card)',
                backgroundColor: 'var(--m-surface-2)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                fontSize: 13.5,
                fontWeight: 600,
                color: 'var(--accent)',
              }}
            >
              <span>{t(lang, 'quickOpenLinkedProject')}</span>
              <ExternalLink size={14} />
            </button>
          )}

          {linkableProjects.length === 0 ? (
            <div style={{ padding: '14px 10px', fontSize: 13, color: 'var(--m-ink-3)' }}>
              {zh ? '当前主机暂无可关联项目' : 'No projects available on this host'}
            </div>
          ) : (
            linkableProjects.map((p) => {
              const pSlug = quickProjectSlugForPm(p);
              const isCurrent = linkedSlug === pSlug;
              return (
                <button
                  key={p.name}
                  type="button"
                  data-testid={`quick-project-option-${pSlug}`}
                  className="m-press-row"
                  disabled={linkBusy}
                  onClick={() => void handleLinkProject(pSlug)}
                  style={{
                    minHeight: 42,
                    padding: '0 12px',
                    borderRadius: 'var(--radius-card)',
                    backgroundColor: isCurrent ? 'var(--m-surface-2)' : 'transparent',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    fontSize: 14,
                    color: 'var(--m-ink)',
                  }}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {projectDisplayName(p)}
                  </span>
                  {isCurrent && <Check size={14} style={{ color: 'var(--m-dot-work)', flexShrink: 0 }} />}
                </button>
              );
            })
          )}

          {linkedSlug && (
            <button
              type="button"
              data-testid="quick-project-sheet-unlink"
              className="m-press-row"
              disabled={linkBusy}
              onClick={() => void handleUnlinkProject()}
              style={{
                minHeight: 42,
                padding: '0 12px',
                borderRadius: 'var(--radius-card)',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 13.5,
                color: 'var(--m-dot-warn)',
                marginTop: 4,
              }}
            >
              <Unlink size={14} />
              <span>{t(lang, 'quickUnlinkProject')}</span>
            </button>
          )}
        </div>
      </MobileSheetFrame>

      {/* Handoff Sheet (Send to PM / Save to Library — now keyboardAware!) */}
      <MobileSheetFrame
        open={Boolean(handoffSheet)}
        onClose={() => {
          if (!handoffSheet?.submitting) setHandoffSheet(null);
        }}
        variant="floating"
        zIndex={232}
        padding="14px 14px 12px"
        keyboardAware
        dismissible={!handoffSheet?.submitting}
        portalContainer={portalContainer}
        testId="quick-handoff-sheet"
      >
        {handoffSheet && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 15, fontWeight: 650 }}>
                {handoffSheet.target === 'pm' ? (
                  <Send size={15} style={{ color: 'var(--accent)' }} />
                ) : (
                  <BookOpen size={15} style={{ color: 'var(--accent)' }} />
                )}
                <span>
                  {handoffSheet.target === 'pm'
                    ? t(lang, 'quickSendToPm')
                    : t(lang, 'quickSaveToLibrary')}
                </span>
              </div>
              <button
                type="button"
                disabled={handoffSheet.submitting}
                onClick={() => setHandoffSheet(null)}
                aria-label={zh ? '关闭' : 'Close'}
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  color: 'var(--m-ink-2)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <X size={14} />
              </button>
            </div>

            <div style={{ fontSize: 12.5, color: 'var(--m-ink-2)', lineHeight: 1.45 }}>
              {handoffSheet.target === 'pm'
                ? zh
                  ? `将本临时会话的精炼摘要同步到项目「${linkedName || linkedSlug}」PM 主对话。`
                  : `Send a concise summary of this temp session to "${linkedName || linkedSlug}" PM chat.`
                : zh
                  ? `将本临时会话结论保存为项目「${linkedName || linkedSlug}」资料库文档。`
                  : `Save the findings of this temp session into "${linkedName || linkedSlug}" Library.`}
            </div>

            {handoffSheet.target === 'library' && (
              <input
                data-testid="quick-handoff-path-input"
                type="text"
                value={handoffSheet.docPath}
                onChange={(e) =>
                  setHandoffSheet((prev) => (prev ? { ...prev, docPath: e.target.value } : prev))
                }
                placeholder={`quick/${sourceId || 'session'}.md`}
                style={{
                  height: 38,
                  padding: '0 10px',
                  borderRadius: 'var(--radius-lg)',
                  border: '1px solid var(--m-line-strong)',
                  backgroundColor: 'var(--m-surface-2)',
                  color: 'var(--m-ink)',
                  fontSize: 16,
                  outline: 'none',
                }}
              />
            )}

            <textarea
              data-testid="quick-handoff-note-input"
              rows={3}
              value={handoffSheet.note}
              onChange={(e) =>
                setHandoffSheet((prev) => (prev ? { ...prev, note: e.target.value } : prev))
              }
              placeholder={
                zh ? '补充说明或重点结论（可选）…' : 'Additional context or key takeaways (optional)…'
              }
              style={{
                width: '100%',
                minHeight: 70,
                padding: '8px 10px',
                borderRadius: 'var(--radius-lg)',
                border: '1px solid var(--m-line-strong)',
                backgroundColor: 'var(--m-surface-2)',
                color: 'var(--m-ink)',
                fontSize: 16,
                lineHeight: 1.4,
                resize: 'none',
                outline: 'none',
              }}
            />

            {handoffSheet.error && (
              <div style={{ fontSize: 12.5, color: 'var(--m-dot-warn)', wordBreak: 'break-word' }}>
                {handoffSheet.error}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                disabled={handoffSheet.submitting}
                onClick={() => setHandoffSheet(null)}
                style={{
                  height: 36,
                  padding: '0 14px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  color: 'var(--m-ink-2)',
                  fontSize: 13.5,
                  fontWeight: 500,
                }}
              >
                {zh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                data-testid="quick-handoff-confirm-btn"
                disabled={handoffSheet.submitting}
                onClick={() => void handleSubmitHandoff()}
                style={{
                  height: 36,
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
                {handoffSheet.submitting && <Loader2 size={13.5} className="spinner" />}
                <span>
                  {handoffSheet.target === 'pm'
                    ? zh
                      ? '发送给 PM'
                      : 'Send to PM'
                    : zh
                      ? '保存到资料库'
                      : 'Save'}
                </span>
              </button>
            </div>
          </div>
        )}
      </MobileSheetFrame>

      {/* Promote to Project Modal */}
      <PromoteQuickModal
        open={promoteOpen}
        session={session}
        variant="mobile"
        lang={lang}
        focusFolder={promoteFocusFolder}
        portalContainer={portalContainer}
        onClose={() => setPromoteOpen(false)}
        onPromoted={async (slug, targetMachine) => {
          await refreshSessionState();
          onPromoted(slug, targetMachine);
        }}
      />
    </div>
  );
};

export default MobileQuickConversationView;
