import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import tauriBridge from '../../bridge/tauri';
import type { PmRecord } from '../../bridge/types';
import {
  type AnnotationSentEventDetail,
  answerText,
  type BellCursorState,
  bellCount,
  bellNext,
  bellStops,
  buildOutgoingMessage,
  draftKey,
  formatHcErrorMessage,
  makeClientMsgId,
  type PendingMessage,
  pickAutoOpenTarget,
  pmLiveStatus,
  pmEndpointGone,
  pmSendAck,
  pmTurnWorking,
  projectDisplayName,
  type QuestionCardPart,
  type QuoteItem,
  snapshotLegacyEchoes,
  type RefLinkContext,
  resolvePanelMode,
  resolveSplitLayout,
  seedAutoOpenState,
  settlePending,
  type SplitLayout,
  t,
  terminalFor,
  terminalTargetFor,
  timeline,
  type UserMessageBlock,
  WORKBENCH_ANNOTATION_SENT_EVENT,
} from '../../domain';
import { useProjectConversation } from '../../state/useProjectConversation';
import { PmReplyNotices } from './PmReplyNotices';
import { usePmStop } from './usePmStop';
import { usePmConversationSends } from './usePmConversationSends';
import { useApp } from '../../state/AppContext';
import { Composer, type ComposerSubmitPayload, type ComposerSubmitResult } from './Composer';
import { ConversationStream } from './ConversationStream';
import {
  InlineQuoteRemarkPopover,
  type InlineRemarkAnchorRect,
  inlineRemarkAnchorKey,
  type InlineRemarkRequest,
  shouldCloseInlineRemarkOnScroll,
} from './InlineQuoteRemarkPopover';
import {
  buildMultiQuoteOutgoingMessage,
  clearSubmittedDraft,
  type IncomingQuotePush,
  type PendingQuoteEntry,
} from './quoteStack';
import { ConversationLoading } from './ConversationLoading';
import { PmBlockedBanner } from './PmBlockedBanner';
import { ProjectHeader } from './ProjectHeader';
import { ProjectSearchOverlay } from './ProjectSearchOverlay';

export interface ProjectConversationViewProps {
  rightSlot?: React.ReactNode | ((viewWidth: number, layout: SplitLayout) => React.ReactNode);
  onViewWidthChange?: (width: number) => void;
  className?: string;
}

export function resolvePmSlug(pm: PmRecord): string {
  const explicit = String(pm.slug || pm.project || '').trim();
  if (explicit) return explicit;
  const srcName = String(pm.sourceName || '').trim().replace(/^pm-/, '');
  if (srcName) return srcName;
  const disp = projectDisplayName(pm);
  if (disp) return disp;
  return pm.repo || pm.name;
}

function qualifyTerminalAddress(machine: string | undefined, rawAddr: string | undefined): string {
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

export function ProjectConversationView(props: ProjectConversationViewProps) {
  const { hostId, activePm } = useApp();
  const scope = draftKey('pm', activePm?.name, hostId);
  return <ProjectConversation key={scope} {...props} />;
}

function ProjectConversation({
  rightSlot,
  onViewWidthChange,
  className = '',
}: ProjectConversationViewProps) {
  const app = useApp();
  const {
    activePm: pm,
    mergedState,
    terminals,
    lang,
    searchOpen,
    setSearchOpen,
    sidePanel,
    panelSizes,
    adaptiveLayout,
    sidebarCollapsed,
    sidebarWidth,
    openThreadInPanel,
    openDocInPanel,
    setNewProjectOpen,
  } = app;

  const bodyRowRef = useRef<HTMLDivElement | null>(null);
  const [viewWidth, setViewWidth] = useState<number>(() => {
    if (typeof window === 'undefined') return 1200;
    const leftOffset = sidebarCollapsed ? adaptiveLayout.collapsedSidebarWidth : sidebarWidth;
    return Math.max(480, window.innerWidth - leftOffset);
  });

  // Measure body container width cleanly via ResizeObserver
  useEffect(() => {
    const el = bodyRowRef.current;
    if (!el) return;

    const updateWidth = (w: number) => {
      const rounded = Math.round(w);
      if (rounded > 0) {
        setViewWidth((prev) => (prev === rounded ? prev : rounded));
      }
    };

    if (el.clientWidth > 0) {
      updateWidth(el.clientWidth);
    }

    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = entry.contentRect?.width || el.clientWidth;
        if (w > 0) updateWidth(w);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [pm?.name]);

  useEffect(() => {
    if (viewWidth > 0) {
      onViewWidthChange?.(viewWidth);
    }
  }, [viewWidth, onViewWidthChange]);

  const panelMode = useMemo(() => resolvePanelMode(sidePanel), [sidePanel]);
  const splitLayout = useMemo(
    () =>
      resolveSplitLayout(viewWidth, sidePanel.panelOpen, panelMode, panelSizes, {
        minMainWidthPx: adaptiveLayout.minMainWidthPx,
      }),
    [viewWidth, sidePanel.panelOpen, panelMode, panelSizes, adaptiveLayout.minMainWidthPx],
  );

  const activeProjectKey = pm?.name ?? '';
  const activeProjectKeyRef = useRef(activeProjectKey);
  activeProjectKeyRef.current = activeProjectKey;
  const projectSlug = pm ? resolvePmSlug(pm) : '';
  const { chat, windowState, liveTurnMeta, clockOffsetMs, projectTasks, combinedEvents, latestEventsReady } =
    useProjectConversation(projectSlug);
  const { hasEarlier, readError, loadingInitial, loadingEarlier, libraryDocs, memories } = windowState;
  const handleLoadEarlier = chat.loadEarlier;
  const fetchEventsWindow = chat.refresh;

  // UI interaction state
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [newlyArrivedKeys, setNewlyArrivedKeys] = useState<Set<string>>(() => new Set());
  const [answeringQuestion, setAnsweringQuestion] = useState<QuestionCardPart | null>(null);
  const [composerQuotesPush, setComposerQuotesPush] = useState<IncomingQuotePush | null>(null);
  const [inlineRemark, setInlineRemark] = useState<InlineRemarkRequest | null>(null);
  const inlineRemarkScrollAccumRef = useRef<number>(0);
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const [scrollRequest, setScrollRequest] = useState<{ key: string; nonce: number } | null>(null);
  const [bellCursor, setBellCursor] = useState<BellCursorState | null>(null);
  const [openAdvisorNonce, setOpenAdvisorNonce] = useState<number>(0);
  const { headerRequest, clearHeaderRequest, composerMentionRequest, clearComposerMentionRequest } = app;
  const incomingComposerMentions = useMemo(() => {
    if (!composerMentionRequest || !pm) return null;
    if (composerMentionRequest.project && composerMentionRequest.project !== pm.name) {
      return null;
    }
    return {
      mentions: composerMentionRequest.mentions,
      focusComposer: composerMentionRequest.focusComposer,
      nonce: composerMentionRequest.nonce,
    };
  }, [composerMentionRequest, pm]);
  const [openFoldersNonce, setOpenFoldersNonce] = useState(0);
  useEffect(() => {
    if (!headerRequest || headerRequest.project !== pm?.name) return;
    if (headerRequest.view === 'advisor') setOpenAdvisorNonce(n => n + 1);
    else setOpenFoldersNonce(n => n + 1);
    clearHeaderRequest();
  }, [headerRequest, pm?.name, clearHeaderRequest]);


  const msgSeqRef = useRef<number>(1);
  // Cache remote `hcPut` uploaded paths (`${machine}/${termAddr}::${localPath} -> remotePath`)
  const remoteUploadCacheRef = useRef<Map<string, string>>(new Map());
  // Auto-open doc tracking per project
  const autoOpenStateRef = useRef<{
    projectKey: string;
    seen: Set<string>;
    minSeq: number;
    minAt: string;
  } | null>(null);
  const baselinePmKeysRef = useRef<{ projectKey: string; keys: Set<string> } | null>(null);

  const effectivePm: PmRecord | null = useMemo(() => {
    if (!pm) return null;
    if (!liveTurnMeta.turn && !liveTurnMeta.turn2) return pm;
    return {
      ...pm,
      ...(liveTurnMeta.turn ? { turn: liveTurnMeta.turn } : {}),
      ...(liveTurnMeta.turn2 ? { turn2: liveTurnMeta.turn2 } : {}),
    };
  }, [pm, liveTurnMeta]);

  const pmTerm = useMemo(
    () => (effectivePm ? terminalFor({ ...effectivePm, type: 'pm' }, terminals, effectivePm.machine) : undefined),
    [effectivePm, terminals],
  );

  const pmTarget = useMemo(
    () => (effectivePm ? terminalTargetFor({ ...effectivePm, type: 'pm' }, terminals, effectivePm.machine) : { terminal: undefined, exact: false }),
    [effectivePm, terminals],
  );

  const liveStatus = useMemo(
    () => pmLiveStatus(effectivePm, terminals, projectTasks),
    [effectivePm, terminals, projectTasks],
  );

  const pmStop = usePmStop(app.hostId, projectSlug, effectivePm, pmTerm, lang, app.refreshTerminals);

  const isTurnWorking = useMemo(
    () => pmTurnWorking(pmTerm, effectivePm),
    [pmTerm, effectivePm],
  );

  useEffect(() => {
    setExpandedKeys(new Set());
    setNewlyArrivedKeys(new Set());
    setAnsweringQuestion(null);
    setComposerQuotesPush(null);
    setBellCursor(null);
    setHighlightedKey(null);
    autoOpenStateRef.current = null;
    baselinePmKeysRef.current = null;
  }, [chat]);

  useEffect(() => {
    if (searchOpen && projectSlug) chat.ensureSources();
  }, [searchOpen, projectSlug, chat]);

  useEffect(() => {
    const onAnnotationSent = (ev: Event) => {
      const detail = (ev as CustomEvent<AnnotationSentEventDetail>).detail;
      if (!detail) return;
      if (detail.projectSlug === projectSlug || (pm && detail.pmName === pm.name)) {
        void fetchEventsWindow();
      }
    };
    window.addEventListener(WORKBENCH_ANNOTATION_SENT_EVENT, onAnnotationSent);
    return () => window.removeEventListener(WORKBENCH_ANNOTATION_SENT_EVENT, onAnnotationSent);
  }, [projectSlug, pm, fetchEventsWindow]);

  const handleSettledPending = useCallback(
    (settled: PendingMessage[]) => {
      if (!pm) return;
      const dKey = draftKey('pm', pm.name, app.hostId);
      for (const item of settled) {
        if (item.submittedDraft) {
          clearSubmittedDraft(dKey, item.submittedDraft);
        }
      }
    },
    [pm, app.hostId],
  );

  const {
    pending: currentPending, deliveryById, legacyIdsByKey, queuedCount,
    beginSend, patchSend, dismissSend, isThinking, waitingForReply, notice, failures, dismissFailure,
  } = usePmConversationSends(
    chat, effectivePm, pmTerm, combinedEvents, liveStatus, isTurnWorking || liveStatus === 'working', lang, clockOffsetMs,
    handleSettledPending,
  );

  const ledgerHome = mergedState.home || app.bootstrap?.ledgerHome || '~/.dudu';

  const refContext = useMemo<RefLinkContext | null>(
    () =>
      pm
        ? {
            repo: pm.repo,
            folders: pm.folders,
            ledgerHome: pm.machine ? undefined : ledgerHome,
            slug: projectSlug,
            conversation: pm.conversation,
            worktrees: pm.worktrees,
            machine: pm.machine,
          }
        : null,
    [pm, ledgerHome, projectSlug],
  );

  // Auto-open newly referenced design docs (`extractAutoOpenDocRefs` / `pickAutoOpenTarget`)
  const hasDirtyDocTab = useMemo(
    () => sidePanel.tabs.some((tab) => Boolean(tab.dirty)),
    [sidePanel.tabs],
  );

  useEffect(() => {
    if (!pm || !combinedEvents.length) return;
    const curState = autoOpenStateRef.current;

    // First snapshot on project load establishes baseline without popping historical docs
    if (!curState || curState.projectKey !== pm.name) {
      const seeded = seedAutoOpenState(combinedEvents);
      autoOpenStateRef.current = {
        projectKey: pm.name,
        seen: seeded.seen,
        minSeq: seeded.minSeq,
        minAt: seeded.minAt,
      };
      return;
    }

    const picked = pickAutoOpenTarget(combinedEvents, refContext, {
      seenKeys: curState.seen,
      minSeq: curState.minSeq,
      minAt: curState.minAt,
      tasks: projectTasks,
      editingDirty: hasDirtyDocTab,
    });

    if (picked.newKeys.length > 0) {
      for (const k of picked.newKeys) {
        curState.seen.add(k);
      }
    }

    if (picked.target) {
      const target = picked.target;
      const docKind =
        target.tab === 'memory'
          ? 'memory'
          : target.root === 'repo'
            ? 'repo-file'
            : 'doc';
      openDocInPanel({
        kind: docKind,
        id: target.key,
        title: target.name,
        payload: { root: target.root, path: target.path, kind: target.kind },
        pinned: false,
      });
    }
  }, [pm, combinedEvents, refContext, projectTasks, hasDirtyDocTab, openDocInPanel]);

  // Build structured conversation `TimelineBlock[]`
  const timelineBlocks = useMemo(() => {
    if (!effectivePm) return [];
    const blocks = timeline(combinedEvents, projectTasks, effectivePm, {
      pending: currentPending, deliveryById, legacyIdsByKey,
      lang,
      pmPane: pmTerm?.address ? `hc:${pmTerm.address}` : effectivePm.pane,
      clockOffsetMs,
      expandedKeys,
      newlyArrivedKeys,
      refContext,
    });
    return blocks;
  }, [
    effectivePm,
    combinedEvents,
    projectTasks,
    currentPending, deliveryById, legacyIdsByKey,
    lang,
    pmTerm?.address,
    clockOffsetMs,
    expandedKeys,
    newlyArrivedKeys,
    refContext,
  ]);

  // Track newly arrived PM reply keys so fresh replies stay unfolded even when another arrives right after
  useEffect(() => {
    if (!pm || !timelineBlocks.length) return;
    const replyKeys: string[] = [];
    for (const blk of timelineBlocks) {
      if (blk.kind === 'turn' && blk.reply?.key) {
        replyKeys.push(blk.reply.key);
      }
    }
    const base = baselinePmKeysRef.current;
    if (!base || base.projectKey !== pm.name) {
      baselinePmKeysRef.current = { projectKey: pm.name, keys: new Set(replyKeys) };
      return;
    }
    const fresh: string[] = [];
    for (const rk of replyKeys) {
      if (!base.keys.has(rk)) {
        base.keys.add(rk);
        fresh.push(rk);
      }
    }
    if (fresh.length > 0) {
      setNewlyArrivedKeys((prev) => {
        const next = new Set(prev);
        for (const k of fresh) next.add(k);
        return next;
      });
    }
  }, [pm, timelineBlocks]);

  // Bell count & cycling (`bellStops`, `bellCount`, `bellNext`)
  const bellBadgeCount = useMemo(
    () => bellCount(effectivePm, projectTasks, timelineBlocks, currentPending),
    [effectivePm, projectTasks, timelineBlocks, currentPending],
  );

  const flashAndScrollToKey = useCallback((key: string) => {
    if (!key) return;
    // If jumping to a folded PM reply, automatically unfold it first!
    setExpandedKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    setHighlightedKey(key);
    setScrollRequest({ key, nonce: Date.now() });
    window.setTimeout(() => {
      setHighlightedKey((cur) => (cur === key ? null : cur));
    }, 1500);
  }, []);

  const handleBellClick = useCallback(() => {
    if (!effectivePm) return;
    const stops = bellStops(timelineBlocks, projectTasks, effectivePm, currentPending);
    if (!stops.length) return;
    const stepped = bellNext(stops, bellCursor);
    setBellCursor(stepped.cursor);
    if (!stepped.stop) return;

    flashAndScrollToKey(stepped.stop.key);
    if (stepped.stop.kind === 'thread') {
      openThreadInPanel(stepped.stop.task);
    }
  }, [
    effectivePm,
    timelineBlocks,
    projectTasks,
    currentPending,
    bellCursor,
    flashAndScrollToKey,
    openThreadInPanel,
  ]);

  // Reliable Outgoing Message Delivery (Remote `hcPut` + `pmExec project send` + `hcSend` fallback)
  const deliverOutgoing = useCallback(
    async (opts: {
      existingId?: string | number;
      excludedEchoes?: ReadonlySet<string>;
      clientMsgId: string;
      rawText: string;
      quotes?: QuoteItem[];
      pendingQuotes?: PendingQuoteEntry[];
      localAttachments?: Array<{ path: string } | string>;
      alreadyFormattedWire?: string;
      attachmentsUploaded?: boolean;
      submittedDraft?: string;
      answeringTitle?: string;
      questionKey?: string;
    }): Promise<ComposerSubmitResult> => {
      if (!pm) return false;
      const pmKey = pm.name;
      const now = Date.now();

      const rawTargetTerm = qualifyTerminalAddress(
        pm.machine,
        pmTerm?.address || pmTarget.terminal?.address || pm.terminal || pm.pane,
      );

      const pendingEntries: PendingQuoteEntry[] = opts.pendingQuotes?.length
        ? opts.pendingQuotes
        : (opts.quotes ?? []).map((q) => ({ quote: q, reply: '' }));
      const hasPerQuoteReply = pendingEntries.some((entry) => entry.reply.trim().length > 0);

      const initialFiles = (opts.localAttachments ?? []).map((a) =>
        typeof a === 'string' ? a : a.path,
      );

      // Build initial optimistic wire string using local paths while uploading (if remote)
      const initialWire =
        opts.alreadyFormattedWire ??
        (hasPerQuoteReply
          ? buildMultiQuoteOutgoingMessage(
              opts.rawText,
              pendingEntries,
              initialFiles,
              { lang, to: opts.answeringTitle },
            )
          : buildOutgoingMessage(
              opts.rawText,
              opts.quotes ?? [],
              initialFiles,
              { lang, to: opts.answeringTitle },
            ));

      const alreadyUploaded = Boolean(
        opts.attachmentsUploaded ||
          !pm.machine ||
          initialFiles.length === 0 ||
          tauriBridge.isRemoteModeActive(),
      );

      const optimisticEntry: PendingMessage = {
        id: opts.existingId ?? opts.clientMsgId,
        clientMsgId: opts.clientMsgId,
        msgId: opts.clientMsgId,
        submittedDraft: opts.submittedDraft,
        excludedEchoes: snapshotLegacyEchoes(combinedEvents, opts.excludedEchoes),
        text: initialWire,
        quotes: hasPerQuoteReply ? undefined : opts.quotes,
        files: initialFiles,
        attachmentsUploaded: alreadyUploaded,
        status: 'sending',
        inFlight: true,
        inFlightAt: now,
        sentAt: now,
        questionKey: opts.questionKey,
      };

      beginSend(optimisticEntry);
      const updatePendingEntry = (patch: Partial<PendingMessage>) => patchSend(opts.clientMsgId, patch);

      const markDeliveredSuccess = () => {
        if (opts.existingId !== undefined && opts.submittedDraft) {
          const dKey = draftKey('pm', pmKey, app.hostId);
          clearSubmittedDraft(dKey, opts.submittedDraft);
        }
        if (activeProjectKeyRef.current === pmKey) {
          void fetchEventsWindow();
        }
        if (pm.machine) {
          void app.refreshRemote();
        }
      };

      try {
        // 1. Upload local attachments via `hcPut` when sending to a remote machine,
        // controlled by independent `attachmentsUploaded` flag (never skipped by `alreadyFormattedWire` on retry).
        let finalPaths = initialFiles;
        const uploadedMapping: Array<[string, string]> = [];
        if (pm.machine && initialFiles.length > 0 && !alreadyUploaded) {
          if (!rawTargetTerm) {
            const errMsg = t(lang, 'pmOfflineFailed');
            updatePendingEntry({
              status: 'failed',
              queued: false,
              inFlight: false,
              inFlightAt: undefined,
              failed: errMsg,
              error: errMsg,
              failedAt: Date.now(),
            });
            return 'failed-in-stream';
          }

          const remoteTarget = qualifyTerminalAddress(pm.machine, rawTargetTerm);
          const uploadedPaths: string[] = [];
          for (const localPath of initialFiles) {
            const cacheKey = `${remoteTarget}::${localPath}`;
            const cachedRemote = remoteUploadCacheRef.current.get(cacheKey);
            if (cachedRemote) {
              uploadedPaths.push(cachedRemote);
              uploadedMapping.push([localPath, cachedRemote]);
              continue;
            }
            chat.assertCurrentHost();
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
          updatePendingEntry({ text: finalWire });
        }

        // 2. Primary reliable send via `pmExec(['project', 'send', ...])`
        if (projectSlug) {
          chat.assertCurrentHost();
          let sendRes = await tauriBridge.pmExec(
            [
              'project',
              'send',
              projectSlug,
              '--msg-id',
              opts.clientMsgId,
              ...(opts.questionKey ? ['--question', opts.questionKey] : []),
              `--text=${finalWire}`,
            ],
            pm.machine ?? null,
            pm.repo || null,
          );

          // Compatibility fallback if an older/newer CLI uses `--client-msg-id`
          if (sendRes.code !== 0 && /unrecognized arguments.*--msg-id/i.test(sendRes.stderr)) {
            chat.assertCurrentHost();
            sendRes = await tauriBridge.pmExec(
              [
                'project',
                'send',
                projectSlug,
                '--client-msg-id',
                opts.clientMsgId,
                '--',
                finalWire,
              ],
              pm.machine ?? null,
              pm.repo || null,
            );
          }

          if (sendRes.code === 0) {
            updatePendingEntry(pmSendAck(opts.clientMsgId, rawTargetTerm, sendRes.stdout));

            markDeliveredSuccess();
            return true;
          }

          // If `project send` explicitly refused because PM is offline and there is no live terminal, surface cleanly
          if (pmEndpointGone(sendRes.stderr) || pmEndpointGone(sendRes.stdout)) {
            throw new Error(t(lang, 'pmEndpointGone'));
          }
          if (/offline/i.test(sendRes.stderr || sendRes.stdout) && !rawTargetTerm) {
            const errMsg = t(lang, 'pmOfflineFailed');
            updatePendingEntry({
              status: 'failed',
              queued: false,
              inFlight: false,
              inFlightAt: undefined,
              failed: errMsg,
              error: errMsg,
              failedAt: Date.now(),
            });
            return 'failed-in-stream';
          }
        }

        // 3. Seamless fallback to `tauriBridge.hcSend(targetAddr, fullText)`
        if (rawTargetTerm) {
          chat.assertCurrentHost();
          const hcRes = await tauriBridge.hcSend(rawTargetTerm, finalWire);
          if (hcRes.code === 0) {
            updatePendingEntry(pmSendAck(opts.clientMsgId, rawTargetTerm));
            markDeliveredSuccess();
            void app.refreshTerminals();
            return true;
          }
          const errMsg = pmEndpointGone(hcRes.stderr) || pmEndpointGone(hcRes.stdout)
            ? t(lang, 'pmEndpointGone') : formatHcErrorMessage(hcRes, t(lang, 'unsureSend'));
          updatePendingEntry({
            status: 'failed',
            queued: false,
            inFlight: false,
            inFlightAt: undefined,
            failed: errMsg,
            error: errMsg,
            failedAt: Date.now(),
          });
          return 'failed-in-stream';
        }

        const offlineErr = t(lang, 'pmOfflineFailed');
        updatePendingEntry({
          status: 'failed',
          queued: false,
          inFlight: false,
          inFlightAt: undefined,
          failed: offlineErr,
          error: offlineErr,
          failedAt: Date.now(),
        });
        return 'failed-in-stream';
      } catch (err) {
        const errMsg = pmEndpointGone(err) ? t(lang, 'pmEndpointGone') : formatHcErrorMessage(err, t(lang, 'unsureSend'));
        updatePendingEntry({
          status: 'failed',
          queued: false,
          inFlight: false,
          inFlightAt: undefined,
          failed: errMsg,
          error: errMsg,
          failedAt: Date.now(),
        });
        return 'failed-in-stream';
      }
    },
    [
      pm,
      beginSend,
      chat,
      patchSend,
      combinedEvents,
      pmTerm?.address,
      pmTarget.terminal?.address,
      lang,
      projectSlug,
      fetchEventsWindow,
      app,
    ],
  );

  const handleComposerSubmit = useCallback(
    async (payload: ComposerSubmitPayload): Promise<ComposerSubmitResult> => {
      const msgId = makeClientMsgId(Date.now(), msgSeqRef.current++);
      return deliverOutgoing({
        clientMsgId: msgId,
        rawText: payload.text,
        quotes: payload.quotes,
        pendingQuotes: payload.pendingQuotes,
        localAttachments: payload.attachments,
        attachmentsUploaded: false,
        submittedDraft: payload.submittedDraft,
        answeringTitle: payload.answeringQuestion?.title,
        questionKey: payload.answeringQuestion?.key,
      });
    },
    [deliverOutgoing],
  );

  const handleAnswerQuestion = useCallback(
    (question: QuestionCardPart, option: string, _optionIndex: number) => {
      const msgId = makeClientMsgId(Date.now(), msgSeqRef.current++);
      const wire = answerText(question.title, option);
      void deliverOutgoing({
        clientMsgId: msgId,
        rawText: wire,
        alreadyFormattedWire: wire,
        attachmentsUploaded: true,
        questionKey: question.key,
      });
    },
    [deliverOutgoing],
  );

  const handleRetryPending = useCallback(
    (userBlock: UserMessageBlock) => {
      if (!pm) return;
      const found = currentPending.find((p) => `pending:${p.id}` === userBlock.key);
      if (found?.inFlight) return;
      if (found && settlePending([found], combinedEvents, { clockOffsetMs }).length === 0) {
        if (found.submittedDraft) {
          clearSubmittedDraft(draftKey('pm', pm.name, app.hostId), found.submittedDraft);
        }
        dismissSend(userBlock.key);
        return;
      }
      const msgId = found?.clientMsgId || userBlock.msgId || makeClientMsgId(Date.now(), msgSeqRef.current++);
      void deliverOutgoing({
        existingId: found?.id ?? msgId,
        excludedEchoes: found?.excludedEchoes,
        clientMsgId: msgId,
        rawText: userBlock.text,
        quotes: userBlock.quotes,
        localAttachments: found?.files ?? userBlock.files,
        alreadyFormattedWire: found?.text || userBlock.rawText,
        attachmentsUploaded: found?.attachmentsUploaded ?? false,
        submittedDraft: found?.submittedDraft,
        questionKey: found?.questionKey || userBlock.answers,
      });
    },
    [pm, currentPending, combinedEvents, clockOffsetMs, app.hostId, dismissSend, deliverOutgoing],
  );

  const handleDismissFailedPending = useCallback(
    (userBlock: UserMessageBlock) => {
      dismissSend(userBlock.key);
    },
    [dismissSend],
  );

  const handleToggleReplyFold = useCallback((replyKey: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(replyKey)) next.delete(replyKey);
      else next.add(replyKey);
      return next;
    });
    // Allow manually folding a newly arrived reply if the user clicks Fold
    setNewlyArrivedKeys((prev) => {
      if (!prev.has(replyKey)) return prev;
      const next = new Set(prev);
      next.delete(replyKey);
      return next;
    });
  }, []);

  useEffect(() => {
    setInlineRemark(null);
    inlineRemarkScrollAccumRef.current = 0;
  }, [pm?.name]);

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

  const handleQueueInlineQuote = useCallback((quote: QuoteItem, replyText: string, focusComposer?: boolean) => {
    setComposerQuotesPush({
      entries: [{ quote, reply: replyText }],
      focusComposer,
      nonce: Date.now() + Math.random(),
    });
  }, []);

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

  if (!pm && !app.projectsLoaded) {
    return (
      <div
        className={className}
        style={{ flex: 1, minWidth: 0, height: '100%', backgroundColor: 'var(--canvas)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
      >
        <ConversationLoading lang={lang} />
      </div>
    );
  }

  if (!pm || !effectivePm) {
    return (
      <div
        className={className}
        style={{
          flex: 1,
          minWidth: 0,
          height: '100%',
          backgroundColor: 'var(--canvas)',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 12,
          color: 'var(--muted)',
        }}
      >
        <div style={{ fontSize: 14 }}>{t(lang, 'noProjects')}</div>
        <button
          type="button"
          onClick={() => setNewProjectOpen(true)}
          style={{
            height: 32,
            padding: '0 14px',
            borderRadius: 'var(--radius-lg)',
            backgroundColor: 'var(--accent)',
            color: 'var(--accent-fg)',
            fontSize: 13,
            fontWeight: 600,
          }}
        >
          + {t(lang, 'newProject')}
        </button>
      </div>
    );
  }

  const pmStatusReady = !app.loading && app.terminalsLoaded && latestEventsReady;

  const renderedRightSlot =
    typeof rightSlot === 'function' ? rightSlot(viewWidth, splitLayout) : rightSlot;

  return (
    <div
      className={className}
      style={{
        flex: 1,
        minWidth: 0,
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: 'var(--canvas)',
        overflow: 'hidden',
      }}
    >
      {/* Single-Horizon Skyline Split Row: Left (Header + Conv) + Right Workbench from y=0 */}
      <div
        ref={bodyRowRef}
        data-view-width={viewWidth}
        style={
          {
            flex: 1,
            minHeight: 0,
            width: '100%',
            display: 'flex',
            flexDirection: 'row',
            position: 'relative',
            overflow: 'hidden',
            '--dudu-project-body-width': `${viewWidth}px`,
          } as React.CSSProperties
        }
      >
        {/* Left Conversation Workbench Column */}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            backgroundColor: 'var(--canvas)',
            overflow: 'hidden',
          }}
        >
          {/* 48px Frameless Skyline Drag Header Bar */}
          <ProjectHeader
            pm={effectivePm}
            pmTerm={pmTerm}
            liveStatus={liveStatus}
            pmStatusReady={pmStatusReady}
            isTurnWorking={isTurnWorking}
            bellBadgeCount={bellBadgeCount}
            onBellClick={handleBellClick}
            projectSlug={projectSlug}
            projectTasks={projectTasks}
            openAdvisorNonce={openAdvisorNonce}
            openFoldersNonce={openFoldersNonce}
          />

          <PmBlockedBanner
            key={`recovery-${effectivePm.name}`}
            pm={effectivePm}
            pmTerm={pmTerm}
            modelSwitchReady={pmStatusReady}
            queuedCount={queuedCount}
            padX={splitLayout.conversationPadX}
            lang={lang}
          />

          <ConversationStream
            key={`stream-${effectivePm.name}`}
            pm={effectivePm}
            blocks={timelineBlocks}
            tasks={projectTasks}
            terminals={terminals}
            isPmWorking={isThinking}
            statusNotice={<PmReplyNotices lang={lang} notice={notice} failures={failures} onDismiss={dismissFailure} />}
            waitingForReply={waitingForReply}
            pmTurnInfo={
              (liveTurnMeta.turn ?? (effectivePm.turn as Record<string, unknown> | undefined)) ??
              null
            }
            hasEarlier={hasEarlier}
            loadingEarlier={loadingEarlier}
            earlierLoadedCount={windowState.earlierCount}
            loadingInitial={loadingInitial}
            readError={readError}
            padX={splitLayout.conversationPadX}
            highlightedKey={highlightedKey}
            scrollRequest={scrollRequest}
            onLoadEarlier={handleLoadEarlier}
            onToggleReplyFold={handleToggleReplyFold}
            onAddQuote={handleAddQuoteFromStream}
            activeRemarkAnchorKey={inlineRemark?.anchorKey ?? null}
            inlineRemarkOpen={Boolean(inlineRemark)}
            onStreamScrollDelta={handleStreamScrollDelta}
            onAnswerQuestion={handleAnswerQuestion}
            onStartCustomAnswer={(q) => setAnsweringQuestion(q)}
            onRetryPending={handleRetryPending}
            onDismissFailedPending={handleDismissFailedPending}
            lang={lang}
          />

          <Composer
            {...pmStop}
            draftStorageKey={draftKey('pm', effectivePm.name, app.hostId)}
            pm={effectivePm}
            tasks={projectTasks}
            onMentionOpen={chat.ensureSources}
            libraryDocs={libraryDocs}
            memories={memories}
            targetTerminal={
              qualifyTerminalAddress(
                effectivePm.machine,
                pmTerm?.address ||
                  pmTarget.terminal?.address ||
                  effectivePm.terminal ||
                  effectivePm.pane,
              ) || null
            }
            incomingQuotes={composerQuotesPush}
            incomingMentions={incomingComposerMentions}
            onIncomingMentionsApplied={clearComposerMentionRequest}
            answeringQuestion={answeringQuestion}
            onClearAnsweringQuestion={() => setAnsweringQuestion(null)}
            onJumpToEvent={flashAndScrollToKey}
            onOpenAdvisorConfig={() => setOpenAdvisorNonce((n) => n + 1)}
            onSubmit={handleComposerSubmit}
            padX={splitLayout.conversationPadX}
            lang={lang}
          />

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

        {/* Right Split Workbench Slot */}
        {renderedRightSlot}
      </div>

      {/* Cmd+K Project Search Overlay */}
      <ProjectSearchOverlay
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        pm={effectivePm}
        tasks={projectTasks}
        events={combinedEvents}
        timelineBlocks={timelineBlocks}
        libraryDocs={libraryDocs}
        memories={memories}
        onJumpToConversationItem={flashAndScrollToKey}
        lang={lang}
      />
    </div>
  );
}

export default ProjectConversationView;
