import { MobileCache } from './MobileCache';
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ArrowUp,
  AtSign,
  Compass,
  FileText,
  Hash,
  Loader2,
  Slash,
  SlidersHorizontal,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { MAX_ATTACHMENT_UPLOAD_BYTES } from '../../bridge/remote';
import tauriBridge, { isAndroidPlatform } from '../../bridge/tauri';
import type { PmRecord, TaskRecord } from '../../bridge/types';
import {
  type AnnotationComposerInsertDetail,
  applySlashCompletion,
  type AttachmentItem,
  buildAdvisePromptMessage,
  buildMentionCandidates,
  clearDraft,
  composeMessageWithMentions,
  type ConversationMode,
  detectMentionTrigger,
  detectSlashTrigger,
  draftKey,
  extractMentionLinksFromText,
  filterSlashCommands,
  formatHcErrorMessage,
  isImagePath,
  type Lang,
  type LibraryFileEntry,
  type MemoryFileEntry,
  type MentionCandidate,
  mentionFromCandidate,
  parseSlashSubmission,
  type PendingMention,
  projectDisplayName,
  type QuestionCardPart,
  type QuoteItem,
  loadComposerDraft,
  saveDraft,
  type SlashCommandDef,
  stripMentionTrigger,
  t,
  terminalFor,
  withMention,
  withoutMention,
  WORKBENCH_ANNOTATION_INSERT_EVENT,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { isImeComposingKeyEvent } from '../conversation/InlineQuoteRemarkPopover';
import { PendingMentionChipStrip } from '../conversation/PendingMentionChipStrip';
import { PendingQuoteChipStack } from '../conversation/PendingQuoteChipStack';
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
} from '../conversation/quoteStack';
import { StagedAttachmentChip } from '../shared/AttachmentChips';
import { MobileAttachButton } from './MobileAttachButton';
import { useMobileKeyboard } from './useMobileKeyboard';
import {
  mobileHostAdapter,
  qualifyMobileTerminalAddress,
  resolveMobilePmSlug,
} from './mobileHostAdapter';

const mobileRepoFilesCache = new MobileCache<string, string[]>(50);

export function clearMobileRepoFilesCache(): void {
  mobileRepoFilesCache.clear();
}

export interface MobileComposerSubmitPayload {
  text: string;
  mentions?: PendingMention[];
  quotes: QuoteItem[];
  pendingQuotes?: PendingQuoteEntry[];
  attachments: AttachmentItem[];
  answeringQuestion?: QuestionCardPart | null;
  slashCommand?: { kind: 'advise'; question: string };
}

export interface MobileComposerClearDraftSignal {
  nonce: number;
  /** When set, only clear text if the current trimmed draft still matches (guards newly typed text). */
  matchText?: string;
}

export interface MobileComposerProps {
  mode?: Extract<ConversationMode, 'pm' | 'quick' | 'thread'>;
  pm?: PmRecord | null;
  projectSlug?: string;
  pmTermAddress?: string | null;
  machine?: string | null;
  draftStorageKey?: string;
  tasks?: TaskRecord[];
  libraryDocs?: LibraryFileEntry[];
  memories?: MemoryFileEntry[];
  incomingQuotes?: IncomingQuotePush | null;
  answeringQuestion?: QuestionCardPart | null;
  isWorking?: boolean;
  interrupting?: boolean;
  disabled?: boolean;
  compact?: boolean;
  placeholder?: string;
  leadingFloatingSlot?: React.ReactNode;
  trailingFloatingSlot?: React.ReactNode;
  topNotice?: React.ReactNode;
  clearDraftSignal?: MobileComposerClearDraftSignal | null;
  onMentionOpen?: () => void;
  onHeightChange?: () => void;
  onInterrupt?: () => Promise<void> | void;
  interruptError?: string;
  dismissInterruptError?: () => void;
  onClearAnsweringQuestion?: () => void;
  onJumpToEvent?: (eventKey: string) => void;
  onOpenAdvisorConfig?: () => void;
  enableMentions?: boolean;
  enableSlashCommands?: boolean;
  enableAttachments?: boolean;
  uploadFiles?: (files: File[]) => Promise<{ staged: AttachmentItem[]; error?: string }>;
  composerTestId?: string;
  inputTestId?: string;
  sendTestId?: string;
  stopTestId?: string;
  attachButtonTestId?: string;
  fileInputTestId?: string;
  attachmentsTestId?: string;
  attachmentItemTestIdPrefix?: string;
  onSubmit: (payload: MobileComposerSubmitPayload, onPending: () => void) => Promise<boolean>;
  lang?: Lang;
}

export const MobileComposer: React.FC<MobileComposerProps> = ({
  mode = 'pm',
  pm = null,
  projectSlug,
  pmTermAddress,
  machine: machineProp,
  draftStorageKey,
  tasks = [],
  libraryDocs = [],
  memories = [],
  incomingQuotes = null,
  answeringQuestion = null,
  isWorking = false,
  interrupting = false,
  disabled = false,
  compact = false,
  placeholder,
  leadingFloatingSlot = null,
  trailingFloatingSlot = null,
  topNotice = null,
  clearDraftSignal = null,
  onMentionOpen,
  onHeightChange,
  onInterrupt,
  interruptError,
  dismissInterruptError,
  onClearAnsweringQuestion,
  onJumpToEvent,
  onOpenAdvisorConfig,
  enableMentions: enableMentionsProp,
  enableSlashCommands: enableSlashCommandsProp,
  enableAttachments = true,
  uploadFiles,
  composerTestId = 'mobile-composer',
  inputTestId = 'mobile-composer-textarea',
  sendTestId = 'mobile-send-btn',
  stopTestId = 'mobile-interrupt-btn',
  attachButtonTestId = 'mobile-attach-btn',
  fileInputTestId = 'mobile-file-input',
  attachmentsTestId,
  attachmentItemTestIdPrefix = 'composer',
  onSubmit,
  lang: langProp,
}) => {
  const app = useApp();
  const lang = langProp ?? app.lang;
  const stopLabel = t(lang, interrupting ? 'pmStopping' : 'pmStopTurn');
  const zh = lang === 'zh';

  const enableMentions = enableMentionsProp ?? (mode === 'pm' || Boolean(pm));
  const enableSlashCommands = enableSlashCommandsProp ?? mode === 'pm';
  const effectiveMachine = machineProp !== undefined ? machineProp : (pm?.machine ?? null);

  const projectDraftKey =
    draftStorageKey ||
    (pm?.name ? draftKey(mode === 'pm' ? 'pm' : mode, pm.name, app.projectChats.hostId) : '');
  const resolvedSlug = useMemo(
    () => projectSlug || (pm ? resolveMobilePmSlug(pm) : ''),
    [projectSlug, pm],
  );
  const resolvedPmTerminal = useMemo(() => {
    if (pmTermAddress) {
      return qualifyMobileTerminalAddress(effectiveMachine ?? undefined, pmTermAddress) || null;
    }
    if (!pm) return null;
    const candidate =
      terminalFor({ ...pm, type: 'pm' }, app.terminals, pm.machine)?.address ??
      pm.terminal ??
      pm.pane;
    return qualifyMobileTerminalAddress(pm.machine, candidate) || null;
  }, [pmTermAddress, effectiveMachine, pm, app.terminals]);
  const attachmentsDir = useMemo(() => {
    const ledgerHome = app.mergedState.home || app.bootstrap?.ledgerHome;
    return ledgerHome && ledgerHome !== '~/.dudu' ? `${ledgerHome}/tmp/attachments` : undefined;
  }, [app.mergedState.home, app.bootstrap?.ledgerHome]);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef<boolean>(false);
  const sendInFlightRef = useRef<boolean>(false);
  const pendingSelectionRef = useRef<number | null>(null);
  const [loadedDraftKey, setLoadedDraftKey] = useState('');
  const mountedRef = useRef<boolean>(true);
  const activeDraftKeyRef = useRef<string>(projectDraftKey);
  activeDraftKeyRef.current = projectDraftKey;
  const lastClearNonceRef = useRef<number>(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [text, setText] = useState<string>('');
  const [pendingMentions, setPendingMentions] = useState<PendingMention[]>([]);
  const [pendingQuotes, setPendingQuotes] = useState<PendingQuoteEntry[]>([]);
  const [attachments, setAttachments] = useState<AttachmentItem[]>([]);
  const [cursorIndex, setCursorIndex] = useState<number>(0);
  const [dismissedMentionAt, setDismissedMentionAt] = useState<number | null>(null);
  const [dismissedSlashAt, setDismissedSlashAt] = useState<number | null>(null);
  const [selectedSlashIdx, setSelectedSlashIdx] = useState<number>(0);
  const [uploadingBusy, setUploadingBusy] = useState<boolean>(false);
  const [uploadError, setUploadError] = useState<string>('');
  const [sending, setSending] = useState<boolean>(false);
  const [dragOver, setDragOver] = useState<boolean>(false);
  const [repoFileList, setRepoFileList] = useState<string[]>([]);
  const keyboard = useMobileKeyboard();
  const [isFocused, setIsFocused] = useState<boolean>(false);

  // Load saved draft on scope switch (auto-lifting legacy inline mention links into chips)
  useEffect(() => {
    if (!projectDraftKey) {
      setText('');
      setPendingMentions([]);
      setPendingQuotes([]);
      setAttachments([]);
      setDismissedMentionAt(null);
      setDismissedSlashAt(null);
      setSelectedSlashIdx(0);
      setUploadError('');
      setUploadingBusy(false);
      setSending(false);
      sendInFlightRef.current = false;
      composingRef.current = false;
      setLoadedDraftKey('');
      return;
    }
    const saved = loadComposerDraft(projectDraftKey);
    const extracted = enableMentions
      ? extractMentionLinksFromText(saved?.text ?? '')
      : { text: saved?.text ?? '', mentions: [] };
    const hydratedMentions = enableMentions
      ? withMention(saved?.mentions ?? [], extracted.mentions)
      : [];
    setText(extracted.text);
    setPendingMentions(hydratedMentions);
    setPendingQuotes(hydratePendingQuotes(saved?.quotes ?? [], projectDraftKey));
    setAttachments(saved?.attachments ?? []);
    setDismissedMentionAt(null);
    setDismissedSlashAt(null);
    setSelectedSlashIdx(0);
    setUploadError('');
    setUploadingBusy(false);
    setSending(false);
    sendInFlightRef.current = false;
    composingRef.current = false;
    setLoadedDraftKey(projectDraftKey);
  }, [projectDraftKey, enableMentions]);

  // Continuously persist draft
  useEffect(() => {
    if (!projectDraftKey || loadedDraftKey !== projectDraftKey) return;
    saveDraft(projectDraftKey, {
      text,
      mentions: pendingMentions,
      quotes: pendingQuotes.map((entry) => entry.quote),
      attachments,
    });
    saveQuoteReplies(projectDraftKey, pendingQuotes);
  }, [projectDraftKey, loadedDraftKey, text, pendingMentions, pendingQuotes, attachments]);

  // External safe draft clear signal (e.g. #809 failed-prompt reconciliation or retry success)
  useEffect(() => {
    if (!clearDraftSignal || clearDraftSignal.nonce <= lastClearNonceRef.current) return;
    lastClearNonceRef.current = clearDraftSignal.nonce;
    const matchText = clearDraftSignal.matchText;
    setText((cur) => {
      if (matchText === undefined || cur.trim() === matchText.trim()) {
        if (projectDraftKey) clearDraft(projectDraftKey);
        return '';
      }
      return cur;
    });
    if (matchText === undefined) {
      setPendingQuotes([]);
      setAttachments([]);
      setPendingMentions([]);
    }
  }, [clearDraftSignal, projectDraftKey]);

  // Merge quotes queued from floating remark popover into the bottom chip stack
  // WITHOUT stealing focus or popping the iOS keyboard while user keeps reading!
  useEffect(() => {
    if (!incomingQuotes?.entries.length) return;
    setPendingQuotes((prev) => upsertPendingQuotes(prev, incomingQuotes.entries, lang));
  }, [incomingQuotes, lang]);

  useEffect(() => {
    if (answeringQuestion) {
      textareaRef.current?.focus();
    }
  }, [answeringQuestion]);

  // Receive workbench visual annotation insertions ("To composer")
  useEffect(() => {
    if (!pm) return;
    const onInsertAnnotation = (ev: Event) => {
      const detail = (ev as CustomEvent<AnnotationComposerInsertDetail>).detail;
      if (!detail) return;
      const slug = pm.slug || pm.project || pm.name;
      if (detail.pmName !== pm.name && detail.projectSlug !== slug) return;
      setText((prev) => {
        const trimmed = prev.trim();
        return trimmed ? `${prev}\n\n${detail.text}` : detail.text;
      });
      if (detail.attachment?.path) {
        setAttachments((prev) =>
          prev.some((a) => a.path === detail.attachment.path) ? prev : [...prev, detail.attachment],
        );
      }
    };
    window.addEventListener(WORKBENCH_ANNOTATION_INSERT_EVENT, onInsertAnnotation);
    return () => window.removeEventListener(WORKBENCH_ANNOTATION_INSERT_EVENT, onInsertAnnotation);
  }, [pm]);

  const onHeightChangeRef = useRef(onHeightChange);
  onHeightChangeRef.current = onHeightChange;

  // Auto-grow textarea up to 150px
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextH = Math.max(34, Math.min(el.scrollHeight, 150));
    el.style.height = `${nextH}px`;
    onHeightChangeRef.current?.();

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

  // Lazy-fetch repoFiles (and parent Library/Memory sources) on `@` trigger
  useEffect(() => {
    if (!enableMentions) return;
    if (mentionTrigger?.trigger === '@') {
      onMentionOpen?.();
    }
    const pmRepo = pm?.repo || '';
    const pmMach = pm?.machine || '';
    const cacheKey = `${pmMach || 'local'}::${pmRepo}`;
    const cached = mobileRepoFilesCache.get(cacheKey);
    if (cached) {
      setRepoFileList(cached);
      return;
    }
    if (mentionTrigger?.trigger !== '@' || !pmRepo) return;

    let cancelled = false;
    void tauriBridge
      .repoFiles(pmRepo, pm?.machine ?? null, 1500)
      .then((files) => {
        if (cancelled || !Array.isArray(files)) return;
        mobileRepoFilesCache.set(cacheKey, files);
        setRepoFileList(files);
      })
      .catch(() => {
        /* ignore */
      });

    return () => {
      cancelled = true;
    };
  }, [enableMentions, mentionTrigger?.trigger, pm?.repo, pm?.machine, onMentionOpen]);

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (!mentionTrigger) return [];
    return buildMentionCandidates(mentionTrigger, {
      tasks,
      repoFiles: repoFileList,
      libraryDocs,
      memories,
      lang,
      limit: 20,
    });
  }, [mentionTrigger, tasks, repoFileList, libraryDocs, memories, lang]);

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
        setUploadError('');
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
      setUploadError('');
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

  const handleSelectFiles = useCallback(
    async (files: File[]) => {
      if (!files.length || !enableAttachments || disabled) return;

      const submitDraftKey = projectDraftKey;
      setUploadingBusy(true);
      setUploadError('');
      try {
        let uploadedList: AttachmentItem[] = [];
        const failedMessages: string[] = [];

        if (uploadFiles) {
          const res = await uploadFiles(files);
          uploadedList = res.staged;
          if (res.error) failedMessages.push(res.error);
        } else {
          const maxMb = Math.round(MAX_ATTACHMENT_UPLOAD_BYTES / (1024 * 1024));
          for (const file of files) {
            const isImg =
              Boolean(file.type && file.type.startsWith('image/')) || isImagePath(file.name);
            if (!isImg && Number(file.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
              failedMessages.push(
                zh
                  ? `「${file.name || '文件'}」超过 ${maxMb} MiB 大小限制`
                  : `"${file.name || 'File'}" exceeds the ${maxMb} MiB limit`,
              );
              continue;
            }
            try {
              const staged = await mobileHostAdapter.uploadBrowserFile(file, {
                projectSlug: resolvedSlug || undefined,
                destDir: attachmentsDir,
                machine: effectiveMachine ?? null,
                terminal:
                  !tauriBridge.isTauri() || tauriBridge.isRemoteModeActive()
                    ? resolvedPmTerminal
                    : null,
              });
              if (staged?.path) {
                uploadedList.push(staged);
              }
            } catch (err) {
              const detail = formatHcErrorMessage(err);
              failedMessages.push(
                detail ||
                  (zh
                    ? `「${file.name || '文件'}」上传失败`
                    : `Failed to upload "${file.name || 'file'}"`),
              );
            }
          }
        }

        if (!mountedRef.current || activeDraftKeyRef.current !== submitDraftKey) return;

        if (uploadedList.length > 0) {
          setAttachments((prev) => {
            const seen = new Set(prev.map((a) => a.path));
            const merged = [...prev];
            for (const item of uploadedList) {
              if (!seen.has(item.path)) {
                seen.add(item.path);
                merged.push(item);
              }
            }
            return merged;
          });
        }

        if (failedMessages.length > 0) {
          setUploadError(failedMessages.join(zh ? '；' : '; '));
        }
      } finally {
        if (mountedRef.current && activeDraftKeyRef.current === submitDraftKey) {
          setUploadingBusy(false);
        }
      }
    },
    [
      enableAttachments,
      disabled,
      projectDraftKey,
      uploadFiles,
      resolvedSlug,
      attachmentsDir,
      effectiveMachine,
      resolvedPmTerminal,
      zh,
    ],
  );

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      // Support clipboard image / file paste (e.g. iPad Cmd+V) when attachments are enabled
      if (enableAttachments && !disabled && !uploadingBusy) {
        const dt = e.clipboardData;
        const pastedFiles: File[] = [];
        if (dt?.items && dt.items.length > 0) {
          for (let i = 0; i < dt.items.length; i += 1) {
            const it = dt.items[i];
            if (it?.kind === 'file') {
              const f = it.getAsFile();
              if (f) pastedFiles.push(f);
            }
          }
        } else if (dt?.files && dt.files.length > 0) {
          for (let i = 0; i < dt.files.length; i += 1) {
            const f = dt.files[i];
            if (f) pastedFiles.push(f);
          }
        }
        if (pastedFiles.length > 0) {
          e.preventDefault();
          void handleSelectFiles(pastedFiles);
          return;
        }
      }

      if (!enableMentions) return;
      const plainText = e.clipboardData?.getData('text/plain') ?? '';
      if (!plainText) return;
      const extracted = extractMentionLinksFromText(plainText);
      if (!extracted.mentions.length) return;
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
    },
    [enableAttachments, disabled, uploadingBusy, handleSelectFiles, enableMentions, text],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragOver(false);
      if (!enableAttachments || disabled || sending) return;
      const dtFiles = e.dataTransfer?.files;
      if (!dtFiles || dtFiles.length === 0) return;
      void handleSelectFiles(Array.from(dtFiles));
    },
    [enableAttachments, disabled, sending, handleSelectFiles],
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
    if (!canSend || sendInFlightRef.current) return;
    sendInFlightRef.current = true;

    const submitDraftKey = projectDraftKey;
    const submittedDraft = submitDraftKey ? composerDraftSnapshot(submitDraftKey) : null;
    const snapshotText = text;
    const snapshotMentions = pendingMentions;
    const snapshotPendingQuotes = pendingQuotes;
    const snapshotQuotes = pendingQuotes.map((entry) => entry.quote);
    const snapshotAttachments = attachments;
    const snapshotAnswering = answeringQuestion;

    let outgoingText = enableMentions
      ? composeMessageWithMentions(snapshotText, snapshotMentions)
      : snapshotText;
    let slashCommandMeta: MobileComposerSubmitPayload['slashCommand'];

    if (enableSlashCommands && pm) {
      const parsedSlash = parseSlashSubmission(snapshotText);
      if (parsedSlash?.kind === 'advisor') {
        sendInFlightRef.current = false;
        setText('');
        setCursorIndex(0);
        setDismissedSlashAt(null);
        setUploadError('');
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
          sendInFlightRef.current = false;
          setUploadError(t(lang, 'slashAdviseMissingQuestion'));
          pendingSelectionRef.current = '/advise '.length;
          setText('/advise ');
          setDismissedSlashAt(null);
          textareaRef.current?.focus();
          return;
        }
        outgoingText = buildAdvisePromptMessage(adviseQuestion, lang, pm.advisor);
        slashCommandMeta = { kind: 'advise', question: adviseQuestion };
      }
    }

    setSending(true);
    setUploadError('');
    let retainedInConversation = false;
    const clearSubmittedFields = () => {
      if (!mountedRef.current || activeDraftKeyRef.current !== submitDraftKey) return;
      setText((cur) => (cur === snapshotText ? '' : cur));
      setPendingMentions((cur) => (cur === snapshotMentions ? [] : cur));
      setPendingQuotes((cur) => (cur === snapshotPendingQuotes ? [] : cur));
      setAttachments((cur) => (cur === snapshotAttachments ? [] : cur));
      onClearAnsweringQuestion?.();
    };
    const onPending = () => {
      retainedInConversation = true;
      if (submitDraftKey && submittedDraft) {
        clearSubmittedDraft(submitDraftKey, submittedDraft);
      }
      clearSubmittedFields();
    };

    try {
      const ok = await onSubmit(
        {
          text: outgoingText,
          ...(snapshotMentions.length > 0 ? { mentions: snapshotMentions } : {}),
          quotes: snapshotQuotes,
          pendingQuotes: snapshotPendingQuotes,
          attachments: snapshotAttachments,
          answeringQuestion: snapshotAnswering,
          ...(slashCommandMeta ? { slashCommand: slashCommandMeta } : {}),
        },
        onPending,
      );
      if (ok && !retainedInConversation) {
        if (submitDraftKey && submittedDraft) {
          clearSubmittedDraft(submitDraftKey, submittedDraft);
        }
        clearSubmittedFields();
      }
    } catch {
      // Before acceptance the editable draft still owns the submission.
    } finally {
      sendInFlightRef.current = false;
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
    enableMentions,
    enableSlashCommands,
    lang,
    pm,
    onOpenAdvisorConfig,
    onClearAnsweringQuestion,
    onSubmit,
    projectDraftKey,
  ]);

  // Enter Key Reversal:
  // - Plain `Enter` on touch soft keyboard inserts `\n` (NEVER submits!)
  // - Only `Cmd+Enter` / `Ctrl+Enter` (hardware keyboard) submits!
  // - When `/` slash menu is open, hardware keyboard `↑`/`↓`/`Enter`/`Tab`/`Esc` navigates and selects cleanly.
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (isImeComposingKeyEvent(e, composingRef.current)) return;

      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        if (e.repeat) return;
        e.preventDefault();
        void triggerSend();
        return;
      }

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

      if (mentionTrigger && e.key === 'Tab' && mentionCandidates.length > 0) {
        e.preventDefault();
        applyCandidate(mentionCandidates[0]);
        return;
      }

      if (e.key === 'Escape') {
        if (mentionTrigger) {
          e.preventDefault();
          setDismissedMentionAt(mentionTrigger.start);
          return;
        }
        if (answeringQuestion && onClearAnsweringQuestion) {
          e.preventDefault();
          onClearAnsweringQuestion();
          return;
        }
      }

      if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        const el = e.currentTarget;
        const start = el.selectionStart ?? text.length;
        const end = el.selectionEnd ?? start;
        const nextText = `${text.slice(0, start)}\n${text.slice(end)}`;
        pendingSelectionRef.current = start + 1;
        setText(nextText);
      }
    },
    [
      triggerSend,
      slashTrigger,
      slashCandidates,
      selectedSlashIdx,
      applySlashCommand,
      mentionTrigger,
      mentionCandidates,
      applyCandidate,
      answeringQuestion,
      onClearAnsweringQuestion,
      text,
    ],
  );

  const insertSlashTrigger = useCallback(() => {
    if (!enableSlashCommands) return;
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
  }, [enableSlashCommands, text]);

  const insertSymbolTrigger = useCallback(
    (sym: '@' | '#') => {
      const el = textareaRef.current;
      const pos = el ? el.selectionStart ?? text.length : text.length;
      const before = text.slice(0, pos);
      const after = text.slice(pos);
      const needsLeadSpace = before.length > 0 && !/\s$/.test(before);
      const inserted = `${needsLeadSpace ? ' ' : ''}${sym}`;
      const next = `${before}${inserted}${after}`;
      pendingSelectionRef.current = before.length + inserted.length;
      setDismissedMentionAt(null);
      setText(next);
      el?.focus();
    },
    [text],
  );

  const isKeyboardOpen = keyboard.isOpen;
  const isExpanded = Boolean(
    isFocused ||
      isKeyboardOpen ||
      text.length > 0 ||
      pendingMentions.length > 0 ||
      pendingQuotes.length > 0 ||
      attachments.length > 0 ||
      answeringQuestion ||
      mentionTrigger ||
      slashTrigger,
  );

  const pmTitle = pm ? projectDisplayName(pm) || pm.name : '';
  const placeholderText =
    placeholder ??
    (answeringQuestion
      ? t(lang, 'answeringTo', answeringQuestion.title)
      : pmTitle
        ? zh
          ? `继续追问 ${pmTitle}…`
          : t(lang, 'say', pmTitle)
        : zh
          ? '继续对话…'
          : 'Continue conversation…');

  return (
    <div
      data-testid={composerTestId}
      data-keyboard-open={isKeyboardOpen ? 'true' : 'false'}
      onDragEnter={
        enableAttachments
          ? (e) => {
              e.preventDefault();
              setDragOver(true);
            }
          : undefined
      }
      onDragOver={
        enableAttachments
          ? (e) => {
              e.preventDefault();
              if (!dragOver) setDragOver(true);
            }
          : undefined
      }
      onDragLeave={
        enableAttachments
          ? (e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDragOver(false);
              }
            }
          : undefined
      }
      onDrop={enableAttachments ? handleDrop : undefined}
      style={{
        width: '100%',
        flexShrink: 0,
        backgroundColor: 'transparent',
        padding: compact
          ? '6px 10px 8px'
          : mode === 'quick'
            ? '6px 14px 0'
            : isKeyboardOpen
              ? '6px 14px 8px'
              : '6px 14px calc(12px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))',
        marginBottom:
          !compact && mode === 'quick'
            ? isKeyboardOpen
              ? '8px'
              : 'calc(12px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))'
            : 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-start',
        gap: 8,
        zIndex: 25,
      }}
    >
      {/* Floating Accessory Row (left: Threads + Helper chips, right: Jump-to-latest chip) */}
      {(leadingFloatingSlot || trailingFloatingSlot) && (
        <div
          data-testid="mobile-composer-floating-row"
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'nowrap',
            gap: 8,
            pointerEvents: 'none',
          }}
        >
          <div
            style={{
              flex: '0 1 auto',
              minWidth: 0,
              maxWidth: '100%',
              display: 'flex',
              alignItems: 'center',
              pointerEvents: 'auto',
            }}
          >
            {leadingFloatingSlot}
          </div>
          {trailingFloatingSlot && (
            <div style={{ marginLeft: 'auto', flexShrink: 0, pointerEvents: 'auto' }}>
              {trailingFloatingSlot}
            </div>
          )}
        </div>
      )}

      {/* Touch-Friendly `/` Slash Command Menu (Parity with Desktop Composer) */}
      {slashTrigger && (
        <div
          role="listbox"
          data-testid="mobile-slash-popup"
          style={{
            width: '100%',
            borderRadius: 'var(--radius-2xl)',
            backgroundColor: 'var(--m-glass)',
            backdropFilter: 'blur(24px) saturate(160%)',
            WebkitBackdropFilter: 'blur(24px) saturate(160%)',
            border: '1px solid var(--m-glass-border)',
            boxShadow: 'var(--shadow-float)',
            padding: 6,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
        >
          {slashCandidates.length === 0 ? (
            <div style={{ padding: '10px 12px', fontSize: 13, color: 'var(--m-ink-3)' }}>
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
                  data-testid={`mobile-slash-option-${cmd.name}`}
                  onPointerDown={(e) => e.preventDefault()}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => applySlashCommand(cmd)}
                  style={{
                    width: '100%',
                    minHeight: 44,
                    padding: '8px 11px',
                    borderRadius: 'var(--radius-card)',
                    backgroundColor: isSelected ? 'var(--m-surface-2)' : 'transparent',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    textAlign: 'left',
                    touchAction: 'manipulation',
                  }}
                >
                  <span
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 'var(--radius-lg)',
                      backgroundColor: 'var(--m-surface)',
                      color: cmd.name === 'advisor' ? 'var(--accent)' : 'var(--ansi5)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    {cmd.name === 'advisor' ? (
                      <SlidersHorizontal size={14} />
                    ) : (
                      <Compass size={14} />
                    )}
                  </span>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                      <span
                        className="font-mono"
                        style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--m-ink)' }}
                      >
                        {cmd.command}
                      </span>
                      {cmd.argPlaceholderKey ? (
                        <span
                          className="font-mono"
                          style={{ fontSize: 12, color: 'var(--m-ink-3)' }}
                        >
                          {t(lang, cmd.argPlaceholderKey)}
                        </span>
                      ) : null}
                    </div>
                    <span
                      style={{
                        fontSize: 12,
                        color: 'var(--m-ink-2)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {t(lang, cmd.descriptionKey)}
                    </span>
                  </div>

                  <span
                    style={{
                      fontSize: 11,
                      color: 'var(--m-ink-2)',
                      backgroundColor: 'var(--m-surface)',
                      padding: '2px 7px',
                      borderRadius: 'var(--radius-pill)',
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
      )}

      {/* Horizontal Touch `@` & `#` Candidate Strip */}
      {mentionTrigger && (
        <div
          data-testid="mobile-mention-strip"
          className="scrollbar-hidden"
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            overflowX: 'auto',
            overscrollBehaviorX: 'contain',
            WebkitOverflowScrolling: 'touch',
            padding: '2px 0',
          }}
        >
          {mentionCandidates.length === 0 ? (
            <span style={{ fontSize: 12, color: 'var(--m-ink-3)', padding: '4px 6px' }}>
              {t(lang, 'mentionEmpty')}
            </span>
          ) : (
            mentionCandidates.map((cand) => (
              <button
                key={cand.key}
                type="button"
                data-testid={`mention-chip-${cand.key}`}
                onPointerDown={(e) => e.preventDefault()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyCandidate(cand)}
                style={{
                  height: 32,
                  padding: '0 11px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-glass)',
                  backdropFilter: 'blur(20px)',
                  WebkitBackdropFilter: 'blur(20px)',
                  border: '1px solid var(--m-glass-border)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  flexShrink: 0,
                  fontSize: 12.5,
                  color: 'var(--m-ink)',
                  touchAction: 'manipulation',
                }}
              >
                {cand.kind === 'thread' ? (
                  <Hash size={12.5} style={{ color: 'var(--m-ink-2)' }} />
                ) : cand.kind === 'memory' ? (
                  <Sparkles size={12.5} style={{ color: 'var(--m-ink-2)' }} />
                ) : (
                  <FileText size={12.5} style={{ color: 'var(--m-ink-2)' }} />
                )}
                {cand.number ? (
                  <span className="font-mono" style={{ fontWeight: 600, color: 'var(--m-ink)' }}>
                    #{cand.number}
                  </span>
                ) : null}
                <span
                  style={{
                    maxWidth: 160,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {cand.label}
                </span>
              </button>
            ))
          )}
        </div>
      )}

      {/* Visible Attachment Upload Error Banner */}
      {(interruptError || uploadError) && (
        <div
          role="alert"
          data-testid={interruptError ? 'mobile-interrupt-error' : 'mobile-composer-upload-error'}
          style={{
            width: '100%',
            padding: '7px 11px',
            borderRadius: 'var(--radius-card)',
            backgroundColor: 'var(--m-surface-2)',
            border: '1px solid var(--m-dot-warn)',
            color: 'var(--m-dot-warn)',
            fontSize: 12.5,
            lineHeight: 1.4,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{interruptError || uploadError}</span>
          <button
            type="button"
            aria-label={zh ? '关闭错误提示' : 'Dismiss error'}
            onClick={interruptError ? dismissInterruptError : () => setUploadError('')}
            style={{
              color: 'var(--m-dot-warn)',
              display: 'inline-flex',
              alignItems: 'center',
              padding: 2,
              flexShrink: 0,
            }}
          >
            <X size={13.5} />
          </button>
        </div>
      )}

      {topNotice ? <div style={{ width: '100%' }}>{topNotice}</div> : null}

      {/* Dual-Mode Floating Glass Capsule / Expandable Focused Card */}
      <div
        style={{
          width: '100%',
          borderRadius: isExpanded ? 'var(--radius-sheet-lg)' : 'var(--radius-pill)',
          backgroundColor: isExpanded ? 'var(--m-surface)' : 'var(--m-glass)',
          backdropFilter: 'blur(24px) saturate(160%)',
          WebkitBackdropFilter: 'blur(24px) saturate(160%)',
          border: dragOver
            ? '1px dashed var(--accent)'
            : isExpanded
              ? '1px solid var(--m-line-strong)'
              : '1px solid var(--m-glass-border)',
          boxShadow: isExpanded
            ? 'var(--m-composer-shadow-expanded, var(--shadow-float))'
            : 'var(--m-composer-shadow, var(--shadow-float))',
          padding: isExpanded ? '10px 11px' : '6px 7px',
          display: 'flex',
          flexDirection: 'column',
          gap: isExpanded ? 9 : 0,
          transition: 'border-radius 180ms ease, background-color 180ms ease, padding 180ms ease, box-shadow 180ms ease',
        }}
      >
        {/* Answering Banner */}
        {answeringQuestion && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '5px 10px',
              borderRadius: 'var(--radius-card)',
              backgroundColor: 'var(--m-surface-2)',
              fontSize: 12.5,
            }}
          >
            <span
              style={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                color: 'var(--m-ink)',
                fontWeight: 500,
              }}
            >
              {t(lang, 'answeringTo', answeringQuestion.title)}
            </span>
            {onClearAnsweringQuestion && (
              <button
                type="button"
                onClick={onClearAnsweringQuestion}
                style={{ color: 'var(--m-ink-2)', display: 'inline-flex', padding: 2 }}
              >
                <X size={14} />
              </button>
            )}
          </div>
        )}

        {/* Claude-Style Pending Quote Chip Stack (`↩ "excerpt"   With reply   ×`) */}
        <PendingQuoteChipStack
          entries={pendingQuotes}
          variant="mobile"
          lang={lang}
          maxHeight={isKeyboardOpen ? 104 : 156}
          onUpdateReply={(quoteId, reply) =>
            setPendingQuotes((prev) => updatePendingQuoteReply(prev, quoteId, reply))
          }
          onRemove={(quoteId) =>
            setPendingQuotes((prev) => removePendingQuote(prev, quoteId))
          }
          onJumpToEvent={onJumpToEvent}
        />

        {/* Attachment Thumbnails Row */}
        {attachments.length > 0 && (
          <div
            data-testid={attachmentsTestId}
            className="scrollbar-hidden"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              overflowX: 'auto',
              overscrollBehaviorX: 'contain',
              WebkitOverflowScrolling: 'touch',
            }}
          >
            {attachments.map((att) => (
              <StagedAttachmentChip
                key={att.path}
                item={att}
                variant="mobile"
                lang={lang}
                machine={effectiveMachine ?? null}
                repo={pm?.repo}
                slug={resolvedSlug || undefined}
                testIdPrefix={attachmentItemTestIdPrefix}
                onRemove={(p) => setAttachments((prev) => prev.filter((x) => x.path !== p))}
              />
            ))}
          </div>
        )}

        {/* Compact `#` Thread / `@` File Mention Chips Strip */}
        {enableMentions && (
          <PendingMentionChipStrip
            mentions={pendingMentions}
            variant="mobile"
            lang={lang}
            onRemove={(rmKey) => setPendingMentions((prev) => withoutMention(prev, rmKey))}
          />
        )}

        {/* Stable Input Row — `<textarea>` never changes tree path on focus/expand! */}
        <div
          style={{
            display: 'flex',
            alignItems: isExpanded ? 'flex-end' : 'center',
            gap: 8,
          }}
        >
          {/* Left `+` Attachment Trigger: overlaid `<input type="file">` inside `<label>` with keyboard-settle timing for WKWebView */}
          {enableAttachments && (
            <MobileAttachButton
              buttonTestId={attachButtonTestId}
              inputTestId={fileInputTestId}
              ariaLabel={zh ? '上传照片或文件' : 'Attach photo or file'}
              accept={isAndroidPlatform() ? '*/*' : 'image/*,.md,.txt,.json,.pdf,.py,.ts,.tsx,.rs,.go'}
              busy={uploadingBusy}
              disabled={disabled}
              isKeyboardOpen={isKeyboardOpen}
              inputToBlurRef={textareaRef}
              onSelectFiles={handleSelectFiles}
            />
          )}

          {/* Auto-growing Touch Textarea (ALWAYS mounted for 0ms iOS keyboard focus) */}
          <textarea
            ref={textareaRef}
            data-testid={inputTestId}
            rows={1}
            value={text}
            disabled={disabled}
            placeholder={placeholderText}
            onFocus={() => setIsFocused(true)}
            onBlur={() => setIsFocused(false)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              composingRef.current = false;
              const nextVal = e.currentTarget.value;
              const nextCur = e.currentTarget.selectionStart ?? nextVal.length;
              setText((prev) => (prev === nextVal ? prev : nextVal));
              setCursorIndex(nextCur);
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
              setCursorIndex(e.currentTarget.selectionStart ?? text.length);
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 34,
              maxHeight: 150,
              padding: '6px 2px',
              background: 'transparent',
              border: 'none',
              outline: 'none',
              resize: 'none',
              fontSize: 16, // >= 16px prevents iOS Safari forced auto-zoom!
              lineHeight: 1.375,
              color: 'var(--m-ink)',
            }}
          />

          {/* Right Action Cluster: Stop `■` replaces Send `↑` when input is empty; side-by-side only when queueing a new send */}
          {(() => {
            const showStop = Boolean(isWorking && onInterrupt);
            const showSend = !showStop || canSend || sending;
            return (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                {showStop && (
                  <button
                    type="button"
                    data-testid={stopTestId}
                    className="mobile-composer-action"
                    disabled={interrupting}
                    onPointerDown={(e) => e.preventDefault()}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void onInterrupt?.()}
                    aria-label={stopLabel}
                    title={stopLabel}
                    style={{
                      width: 34,
                      minWidth: 34,
                      height: 34,
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor: 'color-mix(in srgb, var(--m-dot-warn) 12%, var(--m-surface-2))',
                      border: '1px solid color-mix(in srgb, var(--m-dot-warn) 28%, transparent)',
                      color: 'var(--m-dot-warn)',
                      opacity: interrupting ? 0.72 : 1,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                      touchAction: 'manipulation',
                      transition: 'opacity 140ms ease, transform 110ms ease',
                    }}
                  >
                    {interrupting ? (
                      <>
                        <Loader2 size={14.5} className="spinner" aria-hidden="true" />
                        <span className="sr-only">{stopLabel}</span>
                      </>
                    ) : (
                      <Square size={12} fill="currentColor" />
                    )}
                  </button>
                )}

                {showSend && (
                  <button
                    type="button"
                    data-testid={sendTestId}
                    className="mobile-composer-action"
                    disabled={!canSend}
                    onPointerDown={(e) => e.preventDefault()}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void triggerSend()}
                    aria-label={t(lang, 'send')}
                    style={{
                      width: 34,
                      height: 34,
                      minWidth: 34,
                      minHeight: 34,
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor: canSend ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                      color: canSend ? 'var(--m-cta-ink)' : 'var(--m-ink-3)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                      touchAction: 'manipulation',
                      transition: 'background-color 150ms ease, color 150ms ease, transform 110ms ease',
                    }}
                  >
                    {sending ? (
                      <Loader2 size={15} className="spinner" />
                    ) : (
                      <ArrowUp size={16} strokeWidth={2.4} />
                    )}
                  </button>
                )}
              </div>
            );
          })()}
        </div>

        {/* Focused Accessory Row: `@ 文件` & `# 线程` chips revealed smoothly on focus/input */}
        {isExpanded && (enableMentions || enableSlashCommands) && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 7,
              paddingLeft: 1,
            }}
          >
            {enableMentions && (
              <>
                <button
                  type="button"
                  data-testid="mobile-trigger-at"
                  className="mobile-composer-action"
                  onPointerDown={(e) => e.preventDefault()}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insertSymbolTrigger('@')}
                  style={{
                    height: 28,
                    padding: '0 10px',
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--m-surface-2)',
                    fontSize: 12,
                    color: mentionTrigger?.trigger === '@' ? 'var(--m-ink)' : 'var(--m-ink-2)',
                    fontWeight: mentionTrigger?.trigger === '@' ? 600 : 500,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    touchAction: 'manipulation',
                  }}
                >
                  <AtSign size={12} />
                  <span>{zh ? '文件' : 'Files'}</span>
                </button>

                <button
                  type="button"
                  data-testid="mobile-trigger-hash"
                  className="mobile-composer-action"
                  onPointerDown={(e) => e.preventDefault()}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insertSymbolTrigger('#')}
                  style={{
                    height: 28,
                    padding: '0 10px',
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--m-surface-2)',
                    fontSize: 12,
                    color: mentionTrigger?.trigger === '#' ? 'var(--m-ink)' : 'var(--m-ink-2)',
                    fontWeight: mentionTrigger?.trigger === '#' ? 600 : 500,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    touchAction: 'manipulation',
                  }}
                >
                  <Hash size={12} />
                  <span>{zh ? '线程' : 'Threads'}</span>
                </button>
              </>
            )}

            {enableSlashCommands && (
              <button
                type="button"
                data-testid="mobile-trigger-slash"
                className="mobile-composer-action"
                onPointerDown={(e) => e.preventDefault()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={insertSlashTrigger}
                style={{
                  height: 28,
                  padding: '0 10px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  fontSize: 12,
                  color: slashTrigger ? 'var(--m-ink)' : 'var(--m-ink-2)',
                  fontWeight: slashTrigger ? 600 : 500,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  touchAction: 'manipulation',
                }}
              >
                <Slash size={11.5} />
                <span>{t(lang, 'slashCommandsTitle')}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default MobileComposer;
