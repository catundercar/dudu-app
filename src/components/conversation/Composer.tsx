import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertCircle,
  ArrowUp,
  AtSign,
  Compass,
  CornerDownRight,
  FileText,
  Hash,
  Loader2,
  Paperclip,
  Slash,
  SlidersHorizontal,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { MAX_ATTACHMENT_UPLOAD_BYTES } from '../../bridge/remote';
import tauriBridge from '../../bridge/tauri';
import type { PmRecord, TaskRecord } from '../../bridge/types';
import {
  type AnnotationComposerInsertDetail,
  applySlashCompletion,
  type AttachmentItem,
  buildAdvisePromptMessage,
  buildMentionCandidates,
  clearDraft,
  composeMessageWithMentions,
  detectMentionTrigger,
  detectSlashTrigger,
  draftKey,
  extractMentionLinksFromText,
  fileName,
  filterSlashCommands,
  foldersSignature,
  formatHcErrorMessage,
  type IncomingMentionPush,
  isImagePath,
  type Lang,
  type LibraryFileEntry,
  type MemoryFileEntry,
  type MentionCandidate,
  mentionFromCandidate,
  parseSlashSubmission,
  type PendingMention,
  projectDisplayName,
  projectFolders,
  type QuestionCardPart,
  type QuoteItem,
  loadComposerDraft,
  resolveProjectSlug,
  saveDraft,
  type SlashCommandDef,
  stripMentionTrigger,
  t,
  withMention,
  withoutMention,
  WORKBENCH_ANNOTATION_INSERT_EVENT,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { MobileAttachButton } from '../mobile/MobileAttachButton';
import { mobileHostAdapter, qualifyMobileTerminalAddress } from '../mobile/mobileHostAdapter';
import { StagedAttachmentChip } from '../shared/AttachmentChips';
import { isImeComposingKeyEvent } from './InlineQuoteRemarkPopover';
import { PendingMentionChipStrip } from './PendingMentionChipStrip';
import { PendingQuoteChipStack } from './PendingQuoteChipStack';
import {
  composerDraftSnapshot,
  clearSubmittedDraft,
  hydratePendingQuotes,
  type IncomingQuotePush,
  type PendingQuoteEntry,
  removePendingQuote,
  saveQuoteReplies,
  updatePendingQuoteReply,
  upsertPendingQuotes,
} from './quoteStack';

// Cache `repoFiles` per `${machine}::${repo}` so `@` autocomplete is instantaneous
const repoFilesMemoryCache = new Map<string, string[]>();

export function clearRepoFilesCache(): void {
  repoFilesMemoryCache.clear();
}

export interface ComposerSubmitPayload {
  submittedDraft?: string;
  text: string;
  mentions?: PendingMention[];
  quotes: QuoteItem[];
  pendingQuotes?: PendingQuoteEntry[];
  attachments: AttachmentItem[];
  answeringQuestion?: QuestionCardPart | null;
  slashCommand?: { kind: 'advise'; question: string };
}

export type ComposerSubmitResult = boolean | 'failed-in-stream';

export type ComposerClearDraftSignal =
  | number
  | {
      nonce: number;
      /**
       * When provided (e.g. #809 failed-send auto-reconcile), clear textarea text only if
       * it still matches `matchText` (so newly typed text is never clobbered), while always
       * clearing stale quotes/attachments/errors.
       */
      matchText?: string;
    };

export interface ComposerProps {
  pm?: PmRecord | null;
  tasks?: TaskRecord[];
  onMentionOpen?: () => void;
  libraryDocs?: LibraryFileEntry[];
  memories?: MemoryFileEntry[];
  incomingQuotes?: IncomingQuotePush | null;
  incomingMentions?: IncomingMentionPush | null;
  onIncomingMentionsApplied?: () => void;
  answeringQuestion?: QuestionCardPart | null;
  onClearAnsweringQuestion?: () => void;
  onJumpToEvent?: (eventKey: string) => void;
  onOpenAdvisorConfig?: () => void;
  /** Enable leading `/` slash commands (`/advisor`, `/advise`). Defaults to `Boolean(pm)`. */
  enableSlashCommands?: boolean;
  /** Enable `@` and `#` mention triggers & toolbar buttons. Defaults to `Boolean(pm)`. */
  enableMentions?: boolean;
  /** Visual density variant (`'default'` for main/quick/thread, `'compact'` for SideChat). */
  variant?: 'default' | 'compact';
  /** Machine override when `pm` is null (e.g. Quick / SideChat remote session). */
  machine?: string | null;
  /** Default directory override for native file picker when `pm` is null. */
  defaultPath?: string;
  /** When true, uses Quick attachment staging semantics (projectSlug='quick' & remote adapter). */
  quickAttachmentMode?: boolean;
  onSubmit: (payload: ComposerSubmitPayload) => Promise<ComposerSubmitResult>;
  /** Custom draft storage key (defaults to `draftKey('pm', pm.name)`). */
  draftStorageKey?: string;
  /** Custom textarea placeholder override. */
  placeholder?: string;
  /** Disables editing, attachments, and sending (e.g. when a worker terminal is offline). */
  disabled?: boolean;
  /** Optional thread ID to exclude from `#` / `@` thread suggestions (e.g. current thread). */
  excludeThreadId?: string;
  /** Optional target hc terminal address (used when uploading browser files in Remote Gateway mode). */
  targetTerminal?: string | null;
  /** True while the target agent is actively executing a turn. */
  isWorking?: boolean;
  /** Optional stop/interrupt handler displayed when `isWorking` is true. */
  onInterrupt?: () => Promise<void> | void;
  interruptError?: string;
  dismissInterruptError?: () => void;
  interrupting?: boolean;
  /** Optional notice/error bar rendered at the top of the composer card. */
  topNotice?: React.ReactNode;
  /** Optional subtle hint shown near the toolbar while working (e.g. queue notice). */
  workingHint?: string;
  /** Optional tooltip override for the send button. */
  sendTitle?: string;
  padX?: number;
  maxWidth?: number | string;
  /** Optional prefix for `data-testid` attributes to avoid collisions when mounted beside main Composer. */
  testIdPrefix?: string;
  /** Optional explicit data-testid overrides for unified views migrating from custom composers. */
  composerTestId?: string;
  inputTestId?: string;
  sendTestId?: string;
  stopTestId?: string;
  attachTestId?: string;
  attachmentsTestId?: string;
  attachmentTestIdPrefix?: string;
  fileInputTestId?: string;
  /** Increment to focus the textarea imperatively. */
  focusTick?: number;
  /** Increment (or pass `{ nonce, matchText }`) to clear draft/text/quotes/attachments (e.g. after #809 failed-send dedup confirms delivery). */
  clearDraftSignal?: ComposerClearDraftSignal;
  lang?: Lang;
}

function formatAttachmentTooLarge(name: string, lang: Lang): string {
  const maxMb = Math.round(MAX_ATTACHMENT_UPLOAD_BYTES / (1024 * 1024));
  return lang === 'zh'
    ? `附件「${name}」超过 ${maxMb} MiB 限制`
    : `Attachment "${name}" exceeds the ${maxMb} MiB limit`;
}

function isBrowserImageFile(file: File): boolean {
  return /^image\//i.test(file.type || '') || isImagePath(file.name || '');
}

export const Composer: React.FC<ComposerProps> = ({
  pm = null,
  tasks = [],
  onMentionOpen,
  libraryDocs = [],
  memories = [],
  incomingQuotes = null,
  incomingMentions = null,
  onIncomingMentionsApplied,
  answeringQuestion = null,
  onClearAnsweringQuestion,
  onJumpToEvent,
  onOpenAdvisorConfig,
  enableSlashCommands: enableSlashCommandsProp,
  enableMentions: enableMentionsProp,
  variant = 'default',
  machine: machineProp,
  defaultPath,
  quickAttachmentMode = false,
  onSubmit,
  draftStorageKey,
  placeholder,
  disabled = false,
  excludeThreadId,
  targetTerminal = null,
  isWorking = false,
  onInterrupt,
  interruptError,
  dismissInterruptError,
  interrupting = false,
  topNotice,
  workingHint,
  sendTitle,
  padX: padXProp,
  maxWidth = 680,
  testIdPrefix = '',
  composerTestId,
  inputTestId,
  sendTestId,
  stopTestId,
  attachTestId,
  attachmentsTestId,
  attachmentTestIdPrefix,
  fileInputTestId,
  focusTick,
  clearDraftSignal,
  lang: langProp,
}) => {
  const app = useApp();
  const lang = langProp ?? app.lang;
  const compact = variant === 'compact';
  const padX = padXProp ?? (compact ? 10 : 24);
  const enableSlashCommands = enableSlashCommandsProp ?? Boolean(pm);
  const enableMentions = enableMentionsProp ?? Boolean(pm);
  const effectiveMachine = (machineProp !== undefined ? machineProp : pm?.machine) || null;
  const effectiveDefaultPath = defaultPath ?? pm?.repo;
  const useBrowserFilePicker =
    app.adaptiveLayout.isTouchAdaptive ||
    tauriBridge.isIosOrMobilePlatform() ||
    tauriBridge.isRemoteModeActive();
  const stopLabel = t(lang, interrupting ? 'pmStopping' : 'pmStopTurn');
  const tid = useCallback(
    (base: string) => (testIdPrefix ? `${testIdPrefix}-${base}` : base),
    [testIdPrefix],
  );

  const projectDraftKey = useMemo(
    () =>
      draftStorageKey !== undefined
        ? draftStorageKey
        : pm
          ? draftKey('pm', pm.name, app.hostId)
          : '',
    [draftStorageKey, pm, app.hostId],
  );
  const attachmentsDir = useMemo(() => {
    const ledgerHome = app.mergedState.home || app.bootstrap?.ledgerHome;
    return ledgerHome && ledgerHome !== '~/.dudu' ? `${ledgerHome}/tmp/attachments` : undefined;
  }, [app.mergedState.home, app.bootstrap?.ledgerHome]);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef<boolean>(false);
  const compositionEndAt = useRef(-Infinity);
  const sendInFlight = useRef(false);
  const pendingSelectionRef = useRef<number | null>(null);
  const [loadedDraftKey, setLoadedDraftKey] = useState('');
  const preserveDraftOnFailRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const activeDraftKeyRef = useRef<string>(projectDraftKey);
  activeDraftKeyRef.current = projectDraftKey;
  const lastAppliedPushNonceRef = useRef<number>(-1);
  const lastAppliedMentionNonceRef = useRef<number>(-1);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [text, setText] = useState<string>('');
  const textRef = useRef<string>(text);
  textRef.current = text;
  const [pendingMentions, setPendingMentions] = useState<PendingMention[]>([]);
  const [pendingQuotes, setPendingQuotes] = useState<PendingQuoteEntry[]>([]);
  const [attachments, setAttachments] = useState<AttachmentItem[]>([]);
  const [cursorIndex, setCursorIndex] = useState<number>(0);
  const [dismissedMentionAt, setDismissedMentionAt] = useState<number | null>(null);
  const [selectedMentionIdx, setSelectedMentionIdx] = useState<number>(0);
  const [dismissedSlashAt, setDismissedSlashAt] = useState<number | null>(null);
  const [selectedSlashIdx, setSelectedSlashIdx] = useState<number>(0);
  const [focused, setFocused] = useState<boolean>(false);
  const [dragOver, setDragOver] = useState<boolean>(false);
  const [stagingBusy, setStagingBusy] = useState<boolean>(false);
  const [stageError, setStageError] = useState<string>('');
  const [sending, setSending] = useState<boolean>(false);
  const [repoFileList, setRepoFileList] = useState<string[]>([]);

  // Load saved draft on project / thread switch (and auto-lift any legacy inline mention links into chips)
  useEffect(() => {
    if (!projectDraftKey) return;
    const saved = loadComposerDraft(projectDraftKey);
    const extracted = extractMentionLinksFromText(saved?.text ?? '');
    const hydratedMentions = withMention(saved?.mentions ?? [], extracted.mentions);
    setText(extracted.text);
    setPendingMentions(hydratedMentions);
    setPendingQuotes(hydratePendingQuotes(saved?.quotes ?? [], projectDraftKey));
    setAttachments(saved?.attachments ?? []);
    setDismissedMentionAt(null);
    setSelectedMentionIdx(0);
    setDismissedSlashAt(null);
    setSelectedSlashIdx(0);
    setStageError('');
    composingRef.current = false;
    compositionEndAt.current = -Infinity;
    preserveDraftOnFailRef.current = false;
    setLoadedDraftKey(projectDraftKey);
  }, [projectDraftKey]);

  // Continuously persist draft changes (cleared ONLY after send succeeds!)
  useEffect(() => {
    if (!projectDraftKey || loadedDraftKey !== projectDraftKey) return;
    if (sending) return;
    if (
      preserveDraftOnFailRef.current &&
      !text.trim() &&
      pendingMentions.length === 0 &&
      pendingQuotes.length === 0 &&
      attachments.length === 0
    ) {
      return;
    }
    preserveDraftOnFailRef.current = false;
    saveDraft(projectDraftKey, {
      text,
      mentions: pendingMentions,
      quotes: pendingQuotes.map((entry) => entry.quote),
      attachments,
    });
    saveQuoteReplies(projectDraftKey, pendingQuotes);
  }, [projectDraftKey, loadedDraftKey, text, pendingMentions, pendingQuotes, attachments, sending]);

  // Merge quotes queued from floating remark popover into the bottom chip stack
  useEffect(() => {
    if (!incomingQuotes?.entries.length) return;
    if (incomingQuotes.nonce === lastAppliedPushNonceRef.current) return;
    lastAppliedPushNonceRef.current = incomingQuotes.nonce;
    if (incomingQuotes.focusComposer) textareaRef.current?.focus({ preventScroll: true });
    setPendingQuotes((prev) => upsertPendingQuotes(prev, incomingQuotes.entries, lang));
  }, [incomingQuotes, lang]);

  // Merge mentions queued externally (e.g. task-row "Add to chat" action)
  useEffect(() => {
    if (!incomingMentions?.mentions.length) return;
    if (incomingMentions.nonce === lastAppliedMentionNonceRef.current) return;
    lastAppliedMentionNonceRef.current = incomingMentions.nonce;
    setPendingMentions((prev) => withMention(prev, incomingMentions.mentions));
    if (incomingMentions.focusComposer) textareaRef.current?.focus({ preventScroll: true });
    onIncomingMentionsApplied?.();
  }, [incomingMentions, onIncomingMentionsApplied]);

  // Focus textarea when user clicks "Answer in your own words…"
  useEffect(() => {
    if (answeringQuestion) {
      textareaRef.current?.focus();
    }
  }, [answeringQuestion]);

  // Focus textarea imperatively when requested by caller
  useEffect(() => {
    if (focusTick && focusTick > 0) {
      textareaRef.current?.focus({ preventScroll: true });
    }
  }, [focusTick]);

  // Clear draft/state imperatively when caller requests (e.g. #809 failed-send dedup)
  const lastClearSignalRef = useRef<number>(
    typeof clearDraftSignal === 'number' ? clearDraftSignal : (clearDraftSignal?.nonce ?? 0),
  );
  useEffect(() => {
    const nonce =
      typeof clearDraftSignal === 'number' ? clearDraftSignal : (clearDraftSignal?.nonce ?? 0);
    if (!nonce || nonce === lastClearSignalRef.current) return;
    lastClearSignalRef.current = nonce;
    const matchText =
      typeof clearDraftSignal === 'object' && clearDraftSignal !== null
        ? clearDraftSignal.matchText
        : undefined;
    const shouldClearText =
      matchText === undefined || textRef.current.trim() === matchText.trim();
    if (shouldClearText) {
      setText('');
    }
    setPendingMentions([]);
    setPendingQuotes([]);
    setAttachments([]);
    setStageError('');
    if (projectDraftKey && shouldClearText) {
      clearDraft(projectDraftKey);
    }
  }, [clearDraftSignal, projectDraftKey]);

  // Receive workbench visual annotation insertions ("To composer")
  useEffect(() => {
    const onInsertAnnotation = (ev: Event) => {
      const detail = (ev as CustomEvent<AnnotationComposerInsertDetail>).detail;
      if (!detail || !pm) return;
      const slug = resolveProjectSlug(pm);
      if (detail.pmName !== pm.name && (!slug || detail.projectSlug !== slug)) return;
      setText((prev) => {
        const trimmed = prev.trim();
        return trimmed ? `${prev}\n\n${detail.text}` : detail.text;
      });
      if (detail.attachment?.path) {
        setAttachments((prev) =>
          prev.some((a) => a.path === detail.attachment.path) ? prev : [...prev, detail.attachment],
        );
      }
      textareaRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener(WORKBENCH_ANNOTATION_INSERT_EVENT, onInsertAnnotation);
    return () => window.removeEventListener(WORKBENCH_ANNOTATION_INSERT_EVENT, onInsertAnnotation);
  }, [pm]);

  // Auto-grow textarea height cleanly up to 200px (140px in compact mode)
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const minH = compact ? 32 : 40;
    const maxH = compact ? 140 : 200;
    const nextHeight = Math.max(minH, Math.min(el.scrollHeight, maxH));
    el.style.height = `${nextHeight}px`;

    if (pendingSelectionRef.current !== null) {
      const pos = pendingSelectionRef.current;
      pendingSelectionRef.current = null;
      try {
        el.setSelectionRange(pos, pos);
      } catch {
        /* ignore */
      }
      setCursorIndex(pos);
    }
  }, [text]);

  // Detect leading `/` slash command trigger (mutually exclusive with `@`/`#` mention trigger)
  const slashTrigger = useMemo(
    () =>
      enableSlashCommands
        ? detectSlashTrigger(text, cursorIndex, { dismissedAt: dismissedSlashAt })
        : null,
    [enableSlashCommands, text, cursorIndex, dismissedSlashAt],
  );

  const slashCandidates = useMemo<SlashCommandDef[]>(
    () => (slashTrigger ? filterSlashCommands(slashTrigger.query) : []),
    [slashTrigger],
  );

  useEffect(() => {
    setSelectedSlashIdx(0);
  }, [slashTrigger?.query]);

  // Detect `@` or `#` mention trigger
  const mentionTrigger = useMemo(
    () =>
      !enableMentions || slashTrigger
        ? null
        : detectMentionTrigger(text, cursorIndex, { dismissedAt: dismissedMentionAt }),
    [enableMentions, slashTrigger, text, cursorIndex, dismissedMentionAt],
  );

  useEffect(() => {
    if (mentionTrigger?.trigger === '@') onMentionOpen?.();
  }, [mentionTrigger?.trigger, onMentionOpen]);

  const foldersList = useMemo(() => (pm ? projectFolders(pm) : []), [pm]);
  const foldersSig = useMemo(() => (pm ? foldersSignature(pm) : ''), [pm]);
  const pmSlug = useMemo(() => (pm ? resolveProjectSlug(pm) : ''), [pm]);

  // Lazy-fetch & cache workspace file index across all 0..N linked folders when `@` trigger opens
  useEffect(() => {
    if (!pm || !enableMentions || foldersList.length === 0) {
      setRepoFileList([]);
      return;
    }

    const cacheKey = `${pm.machine || 'local'}::${pmSlug || pm.name}::${foldersSig}`;
    const cached = repoFilesMemoryCache.get(cacheKey);
    if (cached) {
      setRepoFileList(cached);
      return;
    }

    // Clear stale file entries immediately when switching projects or after folder mutations
    setRepoFileList([]);
    if (mentionTrigger?.trigger !== '@') return;

    let cancelled = false;
    void (async () => {
      let files: string[] | null = null;
      if (pmSlug) {
        try {
          const res = await tauriBridge.pmProjectQuery<{ files?: string[] }>(
            'files',
            [pmSlug, '--limit', '2000'],
            pm.machine || null,
          );
          if (res && Array.isArray(res.files) && (res.files.length > 0 || foldersList.length >= 2)) {
            files = res.files;
          }
        } catch {
          /* fallback to single-repo git ls-files below */
        }
      }
      if ((!files || files.length === 0) && pm.repo) {
        try {
          const fallback = await tauriBridge.repoFiles(pm.repo, pm.machine || null, 2000);
          if (Array.isArray(fallback) && fallback.length > 0) {
            files = fallback;
          } else if (files === null && Array.isArray(fallback)) {
            files = fallback;
          }
        } catch {
          /* ignore */
        }
      }
      if (cancelled || !Array.isArray(files)) return;
      repoFilesMemoryCache.set(cacheKey, files);
      setRepoFileList(files);
    })();

    return () => {
      cancelled = true;
    };
  }, [enableMentions, mentionTrigger?.trigger, foldersList.length, foldersSig, pmSlug, pm]);

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (!mentionTrigger) return [];
    return buildMentionCandidates(mentionTrigger, {
      tasks,
      repoFiles: repoFileList,
      libraryDocs,
      memories,
      excludeThreadId,
      lang,
      limit: 24,
    });
  }, [mentionTrigger, tasks, repoFileList, libraryDocs, memories, excludeThreadId, lang]);

  useEffect(() => {
    setSelectedMentionIdx(0);
  }, [mentionTrigger?.trigger, mentionTrigger?.query]);

  const applyCandidate = useCallback(
    (cand: MentionCandidate) => {
      if (!mentionTrigger) return;
      const chip = mentionFromCandidate(cand);
      const stripped = stripMentionTrigger(text, mentionTrigger);
      setPendingMentions((prev) => withMention(prev, chip));
      pendingSelectionRef.current = stripped.cursorIndex;
      setText(stripped.text);
      setDismissedMentionAt(null);
      textareaRef.current?.focus();
    },
    [mentionTrigger, text],
  );

  const applySlashCommand = useCallback(
    (cmd: SlashCommandDef) => {
      if (!slashTrigger) return;
      if (cmd.mode === 'action' && cmd.name === 'advisor') {
        setText('');
        setCursorIndex(0);
        setDismissedSlashAt(null);
        setStageError('');
        if (
          pendingMentions.length === 0 &&
          pendingQuotes.length === 0 &&
          attachments.length === 0 &&
          projectDraftKey
        ) {
          clearDraft(projectDraftKey);
        }
        onOpenAdvisorConfig?.();
        return;
      }
      const completed = applySlashCompletion(text, slashTrigger, cmd);
      pendingSelectionRef.current = completed.cursorIndex;
      setText(completed.text);
      setDismissedSlashAt(null);
      setStageError('');
      textareaRef.current?.focus();
    },
    [
      slashTrigger,
      text,
      pendingMentions.length,
      pendingQuotes.length,
      attachments.length,
      projectDraftKey,
      onOpenAdvisorConfig,
    ],
  );

  const mergeStagedAttachments = useCallback((stagedList: AttachmentItem[]) => {
    if (!stagedList.length) return;
    setAttachments((prev) => {
      const seen = new Set(prev.map((a) => a.path));
      const merged = [...prev];
      for (const item of stagedList) {
        if (!seen.has(item.path)) {
          seen.add(item.path);
          merged.push(item);
        }
      }
      return merged;
    });
  }, []);

  const stagePaths = useCallback(
    async (paths: string[]) => {
      const cleanPaths = paths.map((p) => String(p ?? '').trim()).filter(Boolean);
      if (!cleanPaths.length || disabled) return;
      const expectedDraftKey = projectDraftKey;
      setStagingBusy(true);
      setStageError('');
      try {
        const stagedList: AttachmentItem[] = [];
        let firstError = '';
        for (const p of cleanPaths) {
          if (!mountedRef.current || activeDraftKeyRef.current !== expectedDraftKey) return;
          try {
            const staged = await tauriBridge.stageAttachment(p, attachmentsDir);
            if (!mountedRef.current || activeDraftKeyRef.current !== expectedDraftKey) return;
            if (staged?.bytes && Number(staged.bytes) > MAX_ATTACHMENT_UPLOAD_BYTES) {
              if (!firstError) {
                firstError = formatAttachmentTooLarge(staged.name || fileName(p), lang);
              }
              continue;
            }
            if (staged?.path) {
              stagedList.push(staged);
            }
          } catch (err) {
            const msg = formatHcErrorMessage(
              err,
              lang === 'zh' ? '附件添加失败' : 'Failed to attach file',
            );
            if (!firstError) {
              firstError = msg;
            }
          }
        }
        if (!mountedRef.current || activeDraftKeyRef.current !== expectedDraftKey) return;
        mergeStagedAttachments(stagedList);
        if (firstError) {
          setStageError(firstError);
        }
      } finally {
        if (mountedRef.current && activeDraftKeyRef.current === expectedDraftKey) {
          setStagingBusy(false);
        }
      }
    },
    [attachmentsDir, disabled, lang, mergeStagedAttachments, projectDraftKey],
  );

  const stageBrowserFiles = useCallback(
    async (files: File[]) => {
      if (!files.length || disabled) return;
      const expectedDraftKey = projectDraftKey;
      setStagingBusy(true);
      setStageError('');
      try {
        const stagedList: AttachmentItem[] = [];
        let firstError = '';
        for (const file of files) {
          if (!mountedRef.current || activeDraftKeyRef.current !== expectedDraftKey) return;
          const displayName = file.name || 'attachment';
          const isImg = isBrowserImageFile(file);
          // Non-image files are pre-checked immediately; image files go through client-side
          // downscale/compression inside `uploadBrowserFile` before enforcing the 25 MiB cap.
          if (!isImg && Number(file.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
            if (!firstError) {
              firstError = formatAttachmentTooLarge(displayName, lang);
            }
            continue;
          }
          try {
            const qualifiedTerm =
              quickAttachmentMode && targetTerminal
                ? qualifyMobileTerminalAddress(effectiveMachine || undefined, targetTerminal)
                : targetTerminal;
            const uploadOpts = {
              projectSlug: quickAttachmentMode ? 'quick' : pmSlug || undefined,
              destDir: attachmentsDir,
              machine: effectiveMachine,
              terminal:
                !tauriBridge.isTauri() || tauriBridge.isRemoteModeActive()
                  ? qualifiedTerm || null
                  : null,
            };
            const staged =
              quickAttachmentMode && tauriBridge.isRemoteModeActive()
                ? await mobileHostAdapter.uploadBrowserFile(file, uploadOpts)
                : await tauriBridge.uploadBrowserFile(file, uploadOpts);
            if (!mountedRef.current || activeDraftKeyRef.current !== expectedDraftKey) return;
            if (staged?.bytes && Number(staged.bytes) > MAX_ATTACHMENT_UPLOAD_BYTES) {
              if (!firstError) {
                firstError = formatAttachmentTooLarge(staged.name || displayName, lang);
              }
              continue;
            }
            if (staged?.path) {
              stagedList.push(staged);
            }
          } catch (err) {
            const msg = formatHcErrorMessage(
              err,
              lang === 'zh' ? '附件上传失败' : 'Failed to upload file',
            );
            if (!firstError) {
              firstError = msg;
            }
          }
        }
        if (!mountedRef.current || activeDraftKeyRef.current !== expectedDraftKey) return;
        mergeStagedAttachments(stagedList);
        if (firstError) {
          setStageError(firstError);
        }
      } finally {
        if (mountedRef.current && activeDraftKeyRef.current === expectedDraftKey) {
          setStagingBusy(false);
        }
      }
    },
    [
      attachmentsDir,
      disabled,
      effectiveMachine,
      lang,
      mergeStagedAttachments,
      pmSlug,
      projectDraftKey,
      quickAttachmentMode,
      targetTerminal,
    ],
  );

  const handlePickFiles = useCallback(async () => {
    if (disabled) return;
    if (
      (tauriBridge.isIosOrMobilePlatform() || tauriBridge.isRemoteModeActive()) &&
      fileInputRef.current
    ) {
      fileInputRef.current.click();
      return;
    }
    const expectedDraftKey = projectDraftKey;
    try {
      const picked = await tauriBridge.pickFiles({
        multiple: true,
        defaultPath: effectiveDefaultPath || undefined,
      });
      if (!mountedRef.current || activeDraftKeyRef.current !== expectedDraftKey) return;
      if (picked?.length) {
        await stagePaths(picked);
        if (mountedRef.current && activeDraftKeyRef.current === expectedDraftKey) {
          textareaRef.current?.focus();
        }
      }
    } catch (err) {
      if (mountedRef.current && activeDraftKeyRef.current === expectedDraftKey) {
        const msg = formatHcErrorMessage(err);
        if (msg) setStageError(msg);
      }
    }
  }, [disabled, effectiveDefaultPath, projectDraftKey, stagePaths]);

  const handlePaste = useCallback(
    async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (disabled) return;
      const items = Array.from(e.clipboardData?.items ?? []);
      const hasImageItem = items.some((it) => it.type.startsWith('image/'));
      const plainText = e.clipboardData?.getData('text/plain') ?? '';

      // Let plain text pastes pass through natively with zero latency, unless they contain
      // canonical internal mention links (`[...](thread:...)` / `[...](file:...)` / `[...](library:...)`)
      // which we cleanly lift into compact pending chips.
      if (!hasImageItem && plainText.length > 0) {
        const extracted = extractMentionLinksFromText(plainText);
        if (extracted.mentions.length > 0) {
          e.preventDefault();
          setPendingMentions((prev) => withMention(prev, extracted.mentions));
          const el = e.currentTarget;
          const start = el.selectionStart ?? text.length;
          const end = el.selectionEnd ?? start;
          const nextVal = `${text.slice(0, start)}${extracted.text}${text.slice(end)}`;
          const nextPos = start + extracted.text.length;
          pendingSelectionRef.current = nextPos;
          setText(nextVal);
          setCursorIndex(nextPos);
          setDismissedMentionAt(null);
        }
        return;
      }

      // Check dropped/copied File objects carrying local filesystem paths or browser File blobs
      const fileList = Array.from(e.clipboardData?.files ?? []);
      const localFilePaths: string[] = [];
      const browserFiles: File[] = [];
      let tooLargeErr = '';

      for (const f of fileList) {
        const nativePath = (f as File & { path?: string }).path;
        if (nativePath && nativePath.startsWith('/')) {
          if (Number(f.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
            if (!tooLargeErr) {
              tooLargeErr = formatAttachmentTooLarge(f.name || 'attachment', lang);
            }
            continue;
          }
          localFilePaths.push(nativePath);
        } else if (isBrowserImageFile(f) || !plainText) {
          if (!isBrowserImageFile(f) && Number(f.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
            if (!tooLargeErr) {
              tooLargeErr = formatAttachmentTooLarge(f.name || 'attachment', lang);
            }
            continue;
          }
          browserFiles.push(f);
        }
      }

      if (tooLargeErr && !localFilePaths.length && !browserFiles.length) {
        e.preventDefault();
        setStageError(tooLargeErr);
        return;
      }

      if (localFilePaths.length > 0 || browserFiles.length > 0) {
        e.preventDefault();
        if (localFilePaths.length > 0) {
          await stagePaths(localFilePaths);
        }
        if (browserFiles.length > 0) {
          await stageBrowserFiles(browserFiles);
        }
        if (tooLargeErr) setStageError(tooLargeErr);
        return;
      }

      if (hasImageItem || (!plainText && tauriBridge.isTauri())) {
        if (hasImageItem) e.preventDefault();
        const expectedDraftKey = projectDraftKey;
        setStagingBusy(true);
        try {
          const savedPath = await tauriBridge.saveClipboardImage(attachmentsDir);
          if (!mountedRef.current || activeDraftKeyRef.current !== expectedDraftKey) return;
          if (savedPath) {
            await stagePaths([savedPath]);
          }
        } catch {
          /* clipboard had no image */
        } finally {
          if (mountedRef.current && activeDraftKeyRef.current === expectedDraftKey) {
            setStagingBusy(false);
          }
        }
      }
    },
    [attachmentsDir, disabled, lang, projectDraftKey, stageBrowserFiles, stagePaths, text],
  );

  const handleDrop = useCallback(
    async (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setDragOver(false);
      if (disabled) return;

      const files = Array.from(e.dataTransfer?.files ?? []);
      const paths: string[] = [];
      const browserFiles: File[] = [];
      let tooLargeErr = '';

      for (const f of files) {
        const p = (f as File & { path?: string }).path;
        if (p && p.startsWith('/')) {
          if (Number(f.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
            if (!tooLargeErr) {
              tooLargeErr = formatAttachmentTooLarge(f.name || 'attachment', lang);
            }
            continue;
          }
          paths.push(p);
        } else {
          if (!isBrowserImageFile(f) && Number(f.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
            if (!tooLargeErr) {
              tooLargeErr = formatAttachmentTooLarge(f.name || 'attachment', lang);
            }
            continue;
          }
          browserFiles.push(f);
        }
      }

      const uriList = e.dataTransfer?.getData('text/uri-list') ?? '';
      for (const line of uriList.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('file://')) {
          try {
            const decoded = decodeURIComponent(trimmed.replace(/^file:\/\/(?:localhost)?/i, ''));
            if (decoded.startsWith('/') && !paths.includes(decoded)) {
              paths.push(decoded);
            }
          } catch {
            /* ignore */
          }
        }
      }

      if (tooLargeErr && paths.length === 0 && browserFiles.length === 0) {
        setStageError(tooLargeErr);
        return;
      }

      if (paths.length > 0) {
        await stagePaths(paths);
      }
      if (browserFiles.length > 0) {
        await stageBrowserFiles(browserFiles);
      }
      if (tooLargeErr) {
        setStageError(tooLargeErr);
      }
      if (paths.length > 0 || browserFiles.length > 0) {
        textareaRef.current?.focus();
      }
    },
    [disabled, lang, stageBrowserFiles, stagePaths],
  );

  const canSend = Boolean(
    !disabled &&
      !sending &&
      (text.trim().length > 0 ||
        pendingMentions.length > 0 ||
        pendingQuotes.length > 0 ||
        attachments.length > 0),
  );

  const triggerSend = useCallback(async () => {
    if (!canSend || composingRef.current || sendInFlight.current) return;

    const submitDraftKey = projectDraftKey;
    const submittedDraft = composerDraftSnapshot(submitDraftKey);
    const snapshotText = textareaRef.current?.value ?? text;
    const snapshotMentions = pendingMentions;
    const snapshotPendingQuotes = pendingQuotes;
    const snapshotQuotes = pendingQuotes.map((entry) => entry.quote);
    const snapshotAttachments = attachments;
    const snapshotAnswering = answeringQuestion;

    let outgoingText = composeMessageWithMentions(snapshotText, snapshotMentions);
    let slashCommandMeta: ComposerSubmitPayload['slashCommand'];

    if (enableSlashCommands) {
      const parsedSlash = parseSlashSubmission(snapshotText);
      if (parsedSlash?.kind === 'advisor') {
        setText('');
        setCursorIndex(0);
        setDismissedSlashAt(null);
        setStageError('');
        if (
          snapshotMentions.length === 0 &&
          snapshotPendingQuotes.length === 0 &&
          snapshotAttachments.length === 0 &&
          submitDraftKey
        ) {
          clearDraft(submitDraftKey);
        }
        onOpenAdvisorConfig?.();
        return;
      }
      if (parsedSlash?.kind === 'advise') {
        const adviseQuestion = composeMessageWithMentions(parsedSlash.question, snapshotMentions);
        if (!adviseQuestion.trim()) {
          setStageError(t(lang, 'slashAdviseMissingQuestion'));
          pendingSelectionRef.current = '/advise '.length;
          setText('/advise ');
          setDismissedSlashAt(null);
          textareaRef.current?.focus();
          return;
        }
        outgoingText = buildAdvisePromptMessage(adviseQuestion, lang, pm?.advisor);
        slashCommandMeta = { kind: 'advise', question: adviseQuestion };
      }
    }

    sendInFlight.current = true;
    setSending(true);
    setStageError('');
    // Optimistically clear visual inputs so the user sees immediate responsiveness;
    // localStorage draft stays intact until `onSubmit` succeeds!
    setText('');
    setPendingMentions([]);
    setPendingQuotes([]);
    setAttachments([]);

    const rollbackUi = () => {
      if (!mountedRef.current || activeDraftKeyRef.current !== submitDraftKey) return;
      preserveDraftOnFailRef.current = false;
      setText((cur) => (cur ? cur : snapshotText));
      setPendingMentions((cur) => (cur.length ? cur : snapshotMentions));
      setPendingQuotes((cur) => (cur.length ? cur : snapshotPendingQuotes));
      setAttachments((cur) => (cur.length ? cur : snapshotAttachments));
    };

    try {
      onClearAnsweringQuestion?.();
      const result = await onSubmit({
        submittedDraft,
        text: outgoingText,
        ...(snapshotMentions.length > 0 ? { mentions: snapshotMentions } : {}),
        quotes: snapshotQuotes,
        pendingQuotes: snapshotPendingQuotes,
        attachments: snapshotAttachments,
        answeringQuestion: snapshotAnswering,
        ...(slashCommandMeta ? { slashCommand: slashCommandMeta } : {}),
      });

      if (result === true) {
        preserveDraftOnFailRef.current = false;
        clearSubmittedDraft(submitDraftKey, submittedDraft);
      } else if (result === 'failed-in-stream') {
        preserveDraftOnFailRef.current = true;
      } else {
        // Failed before entering the conversation stream: roll back UI state immediately.
        rollbackUi();
      }
    } catch {
      // Threw without entering the conversation stream: roll back UI state immediately.
      rollbackUi();
    } finally {
      sendInFlight.current = false;
      if (mountedRef.current && activeDraftKeyRef.current === submitDraftKey) {
        setSending(false);
      }
    }
  }, [
    canSend,
    text,
    pendingMentions,
    pendingQuotes,
    attachments,
    answeringQuestion,
    enableSlashCommands,
    lang,
    pm?.advisor,
    onOpenAdvisorConfig,
    onClearAnsweringQuestion,
    onSubmit,
    projectDraftKey,
  ]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (isImeComposingKeyEvent(e, composingRef.current)) return;

      // WebView2 can dispatch the candidate-confirming Enter after compositionend,
      // with neither isComposing nor 229. Key release ends the guard immediately;
      // the short expiry also covers commits made by clicking an IME candidate.
      const justCommitted = e.timeStamp - compositionEndAt.current < 50;
      if (e.key === 'Enter' && !e.shiftKey && (justCommitted || e.repeat)) {
        e.preventDefault();
        return;
      }

      compositionEndAt.current = -Infinity;

      // 0. `/` Slash command keyboard navigation
      if (slashTrigger && slashCandidates.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setSelectedSlashIdx((idx) => (idx + 1) % slashCandidates.length);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setSelectedSlashIdx(
            (idx) => (idx - 1 + slashCandidates.length) % slashCandidates.length,
          );
          return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          const chosen = slashCandidates[selectedSlashIdx] ?? slashCandidates[0];
          if (chosen) applySlashCommand(chosen);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setDismissedSlashAt(slashTrigger.start);
          return;
        }
      } else if (slashTrigger && e.key === 'Escape') {
        e.preventDefault();
        setDismissedSlashAt(slashTrigger.start);
        return;
      }

      // 1. `@` / `#` Autocomplete keyboard navigation
      if (mentionTrigger && mentionCandidates.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setSelectedMentionIdx((idx) => (idx + 1) % mentionCandidates.length);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setSelectedMentionIdx(
            (idx) => (idx - 1 + mentionCandidates.length) % mentionCandidates.length,
          );
          return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          const chosen = mentionCandidates[selectedMentionIdx] ?? mentionCandidates[0];
          if (chosen) applyCandidate(chosen);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setDismissedMentionAt(mentionTrigger.start);
          return;
        }
      } else if (mentionTrigger && e.key === 'Escape') {
        e.preventDefault();
        setDismissedMentionAt(mentionTrigger.start);
        return;
      }

      // 2. Cancel custom question answering on Escape
      if (e.key === 'Escape' && answeringQuestion && onClearAnsweringQuestion) {
        e.preventDefault();
        onClearAnsweringQuestion();
        return;
      }

      // 3. Submit on Enter (Shift+Enter inserts newline)
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        void triggerSend();
      }
    },
    [
      slashTrigger,
      slashCandidates,
      selectedSlashIdx,
      applySlashCommand,
      mentionTrigger,
      mentionCandidates,
      selectedMentionIdx,
      applyCandidate,
      answeringQuestion,
      onClearAnsweringQuestion,
      triggerSend,
    ],
  );

  const insertSlashTrigger = useCallback(() => {
    if (disabled || !enableSlashCommands) return;
    const el = textareaRef.current;
    setDismissedSlashAt(null);
    if (!text.trim()) {
      pendingSelectionRef.current = 1;
      setText('/');
    } else if (/^\s*\//.test(text)) {
      const idx = text.indexOf('/');
      pendingSelectionRef.current = idx + 1;
      setCursorIndex(idx + 1);
    } else {
      pendingSelectionRef.current = 1;
      setText(`/${text}`);
    }
    el?.focus();
  }, [disabled, enableSlashCommands, text]);

  const insertSymbolTrigger = useCallback(
    (sym: '@' | '#') => {
      if (disabled) return;
      const el = textareaRef.current;
      const pos = el ? el.selectionStart ?? text.length : text.length;
      const before = text.slice(0, pos);
      const after = text.slice(pos);
      const needsLeadSpace = before.length > 0 && !/\s$/.test(before);
      const inserted = `${needsLeadSpace ? ' ' : ''}${sym}`;
      const next = `${before}${inserted}${after}`;
      const nextPos = before.length + inserted.length;
      pendingSelectionRef.current = nextPos;
      setDismissedMentionAt(null);
      setText(next);
      el?.focus();
    },
    [disabled, text],
  );

  const placeholderText = answeringQuestion
    ? t(lang, 'answeringTo', answeringQuestion.title)
    : placeholder ??
      (pm
        ? t(lang, 'say', projectDisplayName(pm) || pm.name)
        : lang === 'zh'
          ? '输入消息…'
          : 'Write a message…');

  return (
    <div
      style={{
        width: '100%',
        display: 'flex',
        justifyContent: 'center',
        padding: compact ? `6px ${padX}px 8px` : `4px ${padX}px 14px`,
        flexShrink: 0,
      }}
    >
      <div
        style={{
          position: 'relative',
          width: '100%',
          maxWidth,
        }}
      >
        {!useBrowserFilePicker && fileInputTestId && (
          <input
            ref={fileInputRef}
            type="file"
            multiple
            data-testid={fileInputTestId}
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
              if (files.length > 0) {
                void stageBrowserFiles(files);
              }
            }}
          />
        )}
        {/* `/` Slash Command Autocomplete Popup (matches `@` / `#` popup visual & keyboard parity) */}
        {slashTrigger && !disabled ? (
          <div
            role="listbox"
            data-testid={tid('slash-popup')}
            className="animate-fade-in"
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 'calc(100% + 8px)',
              maxHeight: 272,
              overflowY: 'auto',
              borderRadius: 'var(--radius-card)',
              backgroundColor: 'var(--background)',
              border: '1px solid var(--border)',
              boxShadow: 'var(--shadow-float)',
              padding: 5,
              zIndex: 60,
            }}
          >
            {slashCandidates.length === 0 ? (
              <div
                style={{
                  padding: '10px 12px',
                  fontSize: 12,
                  color: 'var(--muted)',
                }}
              >
                {t(lang, 'slashEmpty')}
              </div>
            ) : (
              slashCandidates.map((cmd, idx) => {
                const isSelected = idx === selectedSlashIdx;
                return (
                  <button
                    key={cmd.name}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-testid={tid(`slash-option-${cmd.name}`)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applySlashCommand(cmd);
                    }}
                    onMouseEnter={() => setSelectedSlashIdx(idx)}
                    style={{
                      width: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '7px 9px',
                      borderRadius: 'var(--radius-lg)',
                      backgroundColor: isSelected ? 'var(--selected)' : 'transparent',
                      textAlign: 'left',
                    }}
                  >
                    <span
                      style={{
                        color: cmd.name === 'advisor' ? 'var(--accent)' : 'var(--ansi5)',
                        display: 'inline-flex',
                        flexShrink: 0,
                      }}
                    >
                      {cmd.name === 'advisor' ? (
                        <SlidersHorizontal size={13.5} />
                      ) : (
                        <Compass size={13.5} />
                      )}
                    </span>

                    <span
                      className="font-mono"
                      style={{
                        fontSize: 12.5,
                        fontWeight: 600,
                        color: 'var(--foreground)',
                        whiteSpace: 'nowrap',
                        flexShrink: 0,
                      }}
                    >
                      {cmd.command}
                    </span>

                    {cmd.argPlaceholderKey ? (
                      <span
                        className="font-mono"
                        style={{
                          fontSize: 11.5,
                          color: 'var(--muted)',
                          whiteSpace: 'nowrap',
                          flexShrink: 0,
                        }}
                      >
                        {t(lang, cmd.argPlaceholderKey)}
                      </span>
                    ) : null}

                    <span
                      style={{
                        fontSize: 11.5,
                        color: 'var(--dim)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        flex: 1,
                        minWidth: 0,
                      }}
                    >
                      {t(lang, cmd.descriptionKey)}
                    </span>

                    <span
                      style={{
                        fontSize: 10.5,
                        color: 'var(--muted)',
                        backgroundColor: 'var(--surface)',
                        padding: '1px 6px',
                        borderRadius: 'var(--radius-sm)',
                        flexShrink: 0,
                      }}
                    >
                      {t(lang, cmd.badgeKey)}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        ) : null}

        {/* `@` Mention & `#` Thread Autocomplete Popup */}
        {mentionTrigger && !disabled ? (
          <div
            role="listbox"
            data-testid={tid('mention-popup')}
            className="animate-fade-in"
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 'calc(100% + 8px)',
              maxHeight: 272,
              overflowY: 'auto',
              borderRadius: 'var(--radius-card)',
              backgroundColor: 'var(--background)',
              border: '1px solid var(--border)',
              boxShadow: 'var(--shadow-float)',
              padding: 5,
              zIndex: 60,
            }}
          >
            {mentionCandidates.length === 0 ? (
              <div
                style={{
                  padding: '10px 12px',
                  fontSize: 12,
                  color: 'var(--muted)',
                }}
              >
                {t(lang, 'mentionEmpty')}
              </div>
            ) : (
              mentionCandidates.map((cand, idx) => {
                const isSelected = idx === selectedMentionIdx;
                return (
                  <button
                    key={cand.key}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applyCandidate(cand);
                    }}
                    onMouseEnter={() => setSelectedMentionIdx(idx)}
                    style={{
                      width: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '6px 9px',
                      borderRadius: 'var(--radius-lg)',
                      backgroundColor: isSelected ? 'var(--selected)' : 'transparent',
                      textAlign: 'left',
                    }}
                  >
                    <span
                      style={{
                        color:
                          cand.kind === 'thread'
                            ? 'var(--accent)'
                            : cand.kind === 'memory'
                              ? 'var(--ansi5)'
                              : 'var(--muted)',
                        display: 'inline-flex',
                        flexShrink: 0,
                      }}
                    >
                      {cand.kind === 'thread' ? (
                        <Hash size={13.5} />
                      ) : cand.kind === 'memory' ? (
                        <Sparkles size={13.5} />
                      ) : (
                        <FileText size={13.5} />
                      )}
                    </span>

                    {cand.number ? (
                      <span
                        className="font-mono tabular-nums"
                        style={{
                          fontSize: 11.5,
                          fontWeight: 600,
                          color: 'var(--accent)',
                          flexShrink: 0,
                        }}
                      >
                        #{cand.number}
                      </span>
                    ) : null}

                    <span
                      style={{
                        fontSize: 12.5,
                        fontWeight: 500,
                        color: 'var(--foreground)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {cand.label}
                    </span>

                    {cand.subtitle ? (
                      <span
                        className="font-mono"
                        style={{
                          fontSize: 11,
                          color: 'var(--dim)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          flex: 1,
                          minWidth: 0,
                        }}
                      >
                        {cand.subtitle}
                      </span>
                    ) : (
                      <span style={{ flex: 1 }} />
                    )}

                    <span
                      style={{
                        fontSize: 10.5,
                        color: 'var(--muted)',
                        backgroundColor: 'var(--surface)',
                        padding: '1px 6px',
                        borderRadius: 'var(--radius-sm)',
                        flexShrink: 0,
                      }}
                    >
                      {cand.typeLabel}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        ) : null}

        {/* Main Composer Box */}
        <div
          data-testid={composerTestId}
          onDragEnter={(e) => {
            if (disabled) return;
            e.preventDefault();
            setDragOver(true);
          }}
          onDragOver={(e) => {
            if (disabled) return;
            e.preventDefault();
            if (!dragOver) setDragOver(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragOver(false);
            }
          }}
          onDrop={handleDrop}
          className="transition-craft"
          style={{
            borderRadius: compact ? 'var(--radius-xl)' : 'var(--radius-2xl)',
            backgroundColor: 'var(--surface)',
            border: dragOver
              ? '1px dashed var(--accent)'
              : focused
                ? '1px solid color-mix(in srgb, var(--accent) 55%, var(--border))'
                : '1px solid var(--border)',
            boxShadow: focused
              ? '0 0 0 3px color-mix(in srgb, var(--accent) 12%, transparent), var(--shadow-card)'
              : 'var(--shadow-card)',
            overflow: 'hidden',
            display: 'flex',
            flexDirection: 'column',
            opacity: disabled ? 0.72 : 1,
          }}
        >
          {/* Docked Claude-Style Pending Quote Chip Stack (`↩ "excerpt"   With reply   ×`) */}
          <PendingQuoteChipStack
            entries={pendingQuotes}
            variant="desktop"
            lang={lang}
            onUpdateReply={(quoteId, reply) =>
              setPendingQuotes((prev) => updatePendingQuoteReply(prev, quoteId, reply))
            }
            onRemove={(quoteId) =>
              setPendingQuotes((prev) => removePendingQuote(prev, quoteId))
            }
            onJumpToEvent={onJumpToEvent}
          />

          <div
            style={{
              padding: compact ? '7px 9px 6px' : '10px 12px 8px',
              display: 'flex',
              flexDirection: 'column',
              gap: compact ? 6 : 8,
            }}
          >
            {topNotice}
            {/* Staging / Attachment Size Validation Error Banner */}
            {interruptError || stageError ? (
              <div
                data-testid={tid(interruptError ? 'interrupt-error' : 'composer-stage-error')}
                role="alert"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '5px 9px',
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'color-mix(in srgb, var(--ansi1) 12%, var(--surface))',
                  border: '1px solid color-mix(in srgb, var(--ansi1) 36%, transparent)',
                  fontSize: 12,
                  color: 'var(--ansi1)',
                }}
              >
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    minWidth: 0,
                  }}
                >
                  <AlertCircle size={13} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {interruptError || stageError}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={interruptError ? dismissInterruptError : () => setStageError('')}
                  aria-label={t(lang, 'close')}
                  style={{ color: 'var(--ansi1)', display: 'inline-flex', flexShrink: 0 }}
                >
                  <X size={12.5} />
                </button>
              </div>
            ) : null}

            {/* Answering Question Context Pill */}
            {answeringQuestion ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '5px 9px',
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'var(--selected)',
                  border: '1px solid color-mix(in srgb, var(--accent) 32%, transparent)',
                  fontSize: 12,
                  color: 'var(--foreground)',
                }}
              >
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    minWidth: 0,
                    overflow: 'hidden',
                  }}
                >
                  <CornerDownRight size={12.5} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {t(lang, 'answeringTo', answeringQuestion.title)}
                  </span>
                </span>
                {onClearAnsweringQuestion ? (
                  <button
                    type="button"
                    onClick={onClearAnsweringQuestion}
                    title={t(lang, 'stopAnswering')}
                    style={{ color: 'var(--muted)', display: 'inline-flex' }}
                  >
                    <X size={13} />
                  </button>
                ) : null}
              </div>
            ) : null}

            {/* Attachments Strip */}
            {attachments.length > 0 ? (
              <div
                data-testid={attachmentsTestId ?? tid('composer-attachments-strip')}
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 6,
                }}
              >
                {attachments.map((att) => (
                  <StagedAttachmentChip
                    key={att.path}
                    item={att}
                    variant="desktop"
                    repo={pm?.repo}
                    slug={pm?.slug}
                    machine={null}
                    lang={lang}
                    testIdPrefix={attachmentTestIdPrefix ?? 'quick-staged'}
                    onRemove={(rmPath) =>
                      setAttachments((prev) => prev.filter((a) => a.path !== rmPath))
                    }
                  />
                ))}
              </div>
            ) : null}

            {/* Compact `#` Thread / `@` File Mention Chips Strip */}
            <PendingMentionChipStrip
              mentions={pendingMentions}
              variant="desktop"
              lang={lang}
              disabled={disabled}
              testId={tid('composer-mentions-strip')}
              onRemove={(rmKey) =>
                setPendingMentions((prev) => withoutMention(prev, rmKey))
              }
            />

            {/* Auto-growing Textarea */}
            <textarea
              ref={textareaRef}
              data-testid={inputTestId ?? tid('composer-input')}
              value={text}
              disabled={disabled}
              placeholder={placeholderText}
              rows={1}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                composingRef.current = false;
                compositionEndAt.current = e.timeStamp;
              }}
              onChange={(e) => {
                const nextVal = e.target.value;
                const nextCur = e.target.selectionStart ?? nextVal.length;
                setText(nextVal);
                setCursorIndex(nextCur);
                if (dismissedMentionAt !== null && nextCur <= dismissedMentionAt) {
                  setDismissedMentionAt(null);
                }
                if (dismissedSlashAt !== null && nextCur <= dismissedSlashAt) {
                  setDismissedSlashAt(null);
                }
              }}
              onSelect={(e) => {
                const cur = (e.target as HTMLTextAreaElement).selectionStart ?? 0;
                setCursorIndex(cur);
              }}
              onKeyDown={handleKeyDown}
              onKeyUp={() => { compositionEndAt.current = -Infinity; }}
              onPaste={handlePaste}
              style={{
                width: '100%',
                minHeight: compact ? 32 : 40,
                maxHeight: compact ? 140 : 200,
                resize: 'none',
                border: 'none',
                outline: 'none',
                background: 'transparent',
                color: 'var(--foreground)',
                fontSize: compact ? 12.5 : 13.5,
                lineHeight: 1.52,
                padding: '2px 2px',
                overflowY: 'auto',
              }}
            />

            {/* Bottom Action Bar: Attach (`📎`), `@` Mention, `#` Thread, optional Stop (`■`) & Send (`↑`) */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 3, minWidth: 0 }}>
                {useBrowserFilePicker ? (
                  <MobileAttachButton
                    onSelectFiles={stageBrowserFiles}
                    ariaLabel={t(lang, 'attach')}
                    title={t(lang, 'attach')}
                    disabled={disabled}
                    busy={stagingBusy}
                    size={compact ? 26 : 28}
                    inputToBlurRef={textareaRef}
                    buttonTestId={attachTestId ?? tid('composer-attach-btn')}
                    inputTestId={fileInputTestId ?? tid('composer-file-input')}
                    className="transition-craft"
                    icon={<Paperclip size={14.5} />}
                    busyIcon={<Loader2 size={14} className="spin-icon" />}
                    style={{
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'transparent',
                      color: 'var(--muted)',
                      opacity: disabled || stagingBusy ? 0.55 : 1,
                    }}
                    onMouseEnter={(e) => {
                      if (!disabled && !stagingBusy) {
                        e.currentTarget.style.backgroundColor = 'var(--hover)';
                        e.currentTarget.style.color = 'var(--foreground)';
                      }
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.backgroundColor = 'transparent';
                      e.currentTarget.style.color = 'var(--muted)';
                    }}
                  />
                ) : (
                  <ComposerToolButton
                    onClick={() => void handlePickFiles()}
                    title={t(lang, 'attach')}
                    disabled={disabled || stagingBusy}
                    compact={compact}
                    testId={attachTestId ?? tid('composer-attach-btn')}
                  >
                    {stagingBusy ? (
                      <Loader2 size={14} className="spin-icon" />
                    ) : (
                      <Paperclip size={14.5} />
                    )}
                  </ComposerToolButton>
                )}

                {enableMentions ? (
                  <>
                    <ComposerToolButton
                      onClick={() => insertSymbolTrigger('@')}
                      disabled={disabled}
                      compact={compact}
                      title={
                        lang === 'zh'
                          ? '引用仓库文件、文档或记忆 (@)'
                          : 'Mention file, doc, or memory (@)'
                      }
                    >
                      <AtSign size={14.5} />
                    </ComposerToolButton>

                    <ComposerToolButton
                      onClick={() => insertSymbolTrigger('#')}
                      disabled={disabled}
                      compact={compact}
                      title={lang === 'zh' ? '引用线程 (#)' : 'Reference thread (#)'}
                    >
                      <Hash size={14.5} />
                    </ComposerToolButton>
                  </>
                ) : null}

                {enableSlashCommands ? (
                  <ComposerToolButton
                    onClick={insertSlashTrigger}
                    disabled={disabled}
                    compact={compact}
                    testId={tid('composer-slash-btn')}
                    title={t(lang, 'slashCommandsTriggerTip')}
                  >
                    <Slash size={13.5} />
                  </ComposerToolButton>
                ) : null}

                {isWorking && workingHint ? (
                  <span
                    style={{
                      marginLeft: 6,
                      fontSize: 11,
                      color: 'var(--dim)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {workingHint}
                  </span>
                ) : null}
              </div>

              {(() => {
                const showStop = Boolean(isWorking && onInterrupt);
                const showSend = !showStop || canSend || sending;
                const actionSize = compact ? 26 : 30;
                return (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    {showStop ? (
                      <button
                        type="button"
                        data-testid={stopTestId ?? tid('interrupt-btn')}
                        disabled={interrupting}
                        onClick={() => void onInterrupt?.()}
                        title={stopLabel}
                        aria-label={stopLabel}
                        className="transition-craft"
                        style={{
                          width: actionSize,
                          minWidth: actionSize,
                          height: actionSize,
                          borderRadius: 'var(--radius-pill)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          backgroundColor: 'color-mix(in srgb, var(--ansi1) 14%, var(--raised))',
                          border: '1px solid color-mix(in srgb, var(--ansi1) 36%, transparent)',
                          color: 'var(--ansi1)',
                          opacity: interrupting ? 0.65 : 1,
                        }}
                      >
                        {interrupting ? (
                          <>
                            <Loader2 size={13.5} className="spin-icon" aria-hidden="true" />
                            <span className="sr-only">{stopLabel}</span>
                          </>
                        ) : (
                          <Square size={compact ? 10.5 : 11.5} fill="currentColor" />
                        )}
                      </button>
                    ) : null}

                    {showSend ? (
                      <button
                        type="button"
                        data-testid={sendTestId ?? tid('composer-send-btn')}
                        disabled={!canSend}
                        onClick={() => void triggerSend()}
                        title={sendTitle ? `${sendTitle} (↵)` : `${t(lang, 'send')} (↵)`}
                        aria-label={sendTitle || t(lang, 'send')}
                        className="transition-craft"
                        style={{
                          width: actionSize,
                          height: actionSize,
                          borderRadius: 'var(--radius-pill)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          backgroundColor: canSend ? 'var(--solid)' : 'var(--raised)',
                          color: canSend ? 'var(--solid-fg)' : 'var(--dim)',
                          opacity: canSend ? 1 : 0.65,
                        }}
                      >
                        {sending ? (
                          <Loader2 size={14} className="spin-icon" />
                        ) : (
                          <ArrowUp size={compact ? 14 : 15.5} strokeWidth={2.4} />
                        )}
                      </button>
                    ) : null}
                  </div>
                );
              })()}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

function ComposerToolButton({
  children,
  onClick,
  title,
  disabled = false,
  compact = false,
  testId,
}: {
  children: React.ReactNode;
  onClick: () => void;
  title?: string;
  disabled?: boolean;
  compact?: boolean;
  testId?: string;
}) {
  const size = compact ? 26 : 28;
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      className="transition-craft"
      style={{
        width: size,
        height: size,
        borderRadius: 'var(--radius-md)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'transparent',
        color: 'var(--muted)',
        opacity: disabled ? 0.55 : 1,
      }}
      onMouseEnter={(e) => {
        if (!disabled) {
          e.currentTarget.style.backgroundColor = 'var(--hover)';
          e.currentTarget.style.color = 'var(--foreground)';
        }
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.backgroundColor = 'transparent';
        e.currentTarget.style.color = 'var(--muted)';
      }}
    >
      {children}
    </button>
  );
}

export default Composer;
