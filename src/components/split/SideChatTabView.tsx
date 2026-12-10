import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Maximize2, Plus } from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { QuestionAnswerItem, QuickSessionRecord } from '../../bridge/types';
import {
  buildQuickDisplayTurns,
  buildQuickQuestionCard,
  buildQuickSendArgs,
  buildQuickStartArgs,
  buildQuickTurnQuestionCard,
  draftKey,
  engineLabel,
  extractQuickQuestion,
  fileName,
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
  QUICK_ENGINE_PRESETS,
  type QuestionCardPart,
  type QuestionSubmissionItem,
  quickAttachmentPlaceholderText,
  quickProjectSlugForPm,
  quickQuestionFingerprint,
  quickSessionProjectSlug,
  readQuickPrefs,
  resolveConversationCapabilities,
  resolveProjectSlug,
  resolveQuestionStepIndex,
  resolveQuickLiveState,
  resolveQuickPendingDelivery,
  type SideTab,
  splitArchivedQuickSessions,
  t,
  updateSideTab,
} from '../../domain';
import { useApp } from '../../state/AppContext';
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
import { NoWorkspaceIcon } from '../quick/NoWorkspaceIcon';
import {
  QuickComposerErrorBar,
  QuickStatusBadge,
  QuickStreamTailStatus,
} from '../quick/QuickFeedback';
import { QuestionCard } from '../shared/QuestionCard';

export interface SideChatTabViewProps {
  tab: SideTab;
}

export function SideChatTabView({ tab }: SideChatTabViewProps) {
  const {
    hostId,
    lang,
    activePm,
    mergedState,
    terminals,
    machines,
    quickLedgerTick,
    remoteTick,
    dispatchSidePanel,
    openQuickWorkspace,
    openLocalFileInPanel,
    refreshAll,
    refreshRemote,
    refreshTerminals,
  } = useApp();
  const zh = lang === 'zh';

  const [selectedQuickId, setSelectedQuickId] = useState<string | null>(() => {
    const raw = typeof tab.payload?.quickId === 'string' ? tab.payload.quickId.trim() : '';
    return raw || null;
  });
  const [presetId, setPresetId] = useState<string>(() => readQuickPrefs(hostId).presetId);
  const [optimisticSessions, setOptimisticSessions] = useState<Record<string, QuickSessionRecord>>(
    {},
  );
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [clearDraftSignal, setClearDraftSignal] = useState<{
    nonce: number;
    matchText?: string;
  }>({ nonce: 0 });
  const [pendingGraceTick, setPendingGraceTick] = useState<number>(0);
  const [submittingQuestionKey, setSubmittingQuestionKey] = useState<string | null>(null);
  const [questionErrors, setQuestionErrors] = useState<Record<string, string>>({});
  const [answeredQuestions, setAnsweredQuestions] = useState<
    Record<string, { chosen: number; text: string }>
  >({});

  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  const selectedQuickIdRef = useRef<string | null>(selectedQuickId);
  selectedQuickIdRef.current = selectedQuickId;
  const prevEffectiveStatusRef = useRef<string>('');
  const lastFailedPayloadRef = useRef<{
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

  // Prune optimistic sessions once mergedState catches up or host switches
  useEffect(() => {
    setOptimisticSessions({});
  }, [hostId]);

  useEffect(() => {
    const realIds = new Set((mergedState.quick_sessions ?? []).map((q) => q.id));
    setOptimisticSessions((prev) => {
      const entries = Object.entries(prev).filter(([id]) => !realIds.has(id));
      return entries.length === Object.keys(prev).length ? prev : Object.fromEntries(entries);
    });
  }, [mergedState.quick_sessions]);

  const allSessions = useMemo(() => {
    const byId = new Map<string, QuickSessionRecord>();
    for (const q of mergedState.quick_sessions ?? []) byId.set(q.id, q);
    for (const [id, q] of Object.entries(optimisticSessions)) {
      if (!byId.has(id)) byId.set(id, q);
    }
    return Array.from(byId.values());
  }, [mergedState.quick_sessions, optimisticSessions]);

  const { active: activeQuickRows } = useMemo(
    () => splitArchivedQuickSessions(allSessions),
    [allSessions],
  );

  const currentProjectSlug = quickProjectSlugForPm(activePm);
  const sortedActiveSessions = useMemo(() => {
    if (!currentProjectSlug) return activeQuickRows;
    return [...activeQuickRows].sort((a, b) => {
      const aLinked = quickSessionProjectSlug(a) === currentProjectSlug ? 0 : 1;
      const bLinked = quickSessionProjectSlug(b) === currentProjectSlug ? 0 : 1;
      return aLinked - bLinked;
    });
  }, [activeQuickRows, currentProjectSlug]);

  const activeSession = useMemo(
    () => (selectedQuickId ? allSessions.find((q) => q.id === selectedQuickId) ?? null : null),
    [allSessions, selectedQuickId],
  );
  const sourceId = activeSession ? activeSession.sourceId || activeSession.id : '';
  const sessionMachine = activeSession?.machine || '';

  const linkedPm = useMemo(() => {
    const pSlug = quickSessionProjectSlug(activeSession);
    if (!pSlug) return null;
    return (
      mergedState.pms.find(
        (p) =>
          (p.machine || '') === sessionMachine &&
          (resolveProjectSlug(p) === pSlug ||
            p.slug === pSlug ||
            p.project === pSlug ||
            p.name === pSlug),
      ) ?? null
    );
  }, [activeSession, mergedState.pms, sessionMachine]);

  const linkedTasks = useMemo(
    () => (linkedPm ? mergedState.tasks.filter((tk) => tk.pm === linkedPm.name) : []),
    [linkedPm, mergedState.tasks],
  );

  const caps = useMemo(
    () =>
      resolveConversationCapabilities('side-chat', {
        hasLinkedProject: Boolean(linkedPm),
        archived: isQuickSessionArchived(activeSession),
      }),
    [linkedPm, activeSession],
  );

  const activeLiveState = useMemo(
    () => resolveQuickLiveState(activeSession, terminals),
    [activeSession, terminals],
  );

  const clockOffsetMs = useMemo(
    () => machineClockOffsetMs(mergedState, sessionMachine || undefined),
    [mergedState, sessionMachine],
  );

  const refreshMachine = useCallback(
    async (machine: string) => {
      if (machine) await refreshRemote();
      else await refreshAll();
    },
    [refreshAll, refreshRemote],
  );

  const handleFailedPromptReconciled = useCallback((reconciledPrompt: OptimisticQuickPrompt) => {
    const failed = lastFailedPayloadRef.current;
    lastFailedPayloadRef.current = null;
    setErrorMsg('');
    setClearDraftSignal((prev) => ({
      nonce: prev.nonce + 1,
      matchText: failed?.rawText ?? reconciledPrompt.text,
    }));
  }, []);

  // Unified conversation store (LRU-32 + --before pagination + #809 failed-send dedup)
  const { store, snapshot } = useTranscriptConversation({
    hostId,
    mode: 'side-chat',
    sourceId: sourceId || null,
    machine: sessionMachine || null,
    pageLimit: 80,
    enabled: Boolean(sourceId),
    lang,
    clockOffsetMs,
    quickLedgerTick,
    remoteTick,
    shouldPoll: false, // Controlled below via pendingDeliveryState.shouldPoll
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

  // Grace timer expiry tick so post-send pending delivery clears cleanly
  useEffect(() => {
    if (!pendingDeliveryState.graceExpiresInMs || pendingDeliveryState.graceExpiresInMs <= 0) return;
    const timer = window.setTimeout(
      () => setPendingGraceTick((n) => n + 1),
      pendingDeliveryState.graceExpiresInMs + 25,
    );
    return () => window.clearTimeout(timer);
  }, [pendingDeliveryState.graceExpiresInMs]);

  // Working -> non-working settle: trigger immediate + 1200ms delayed refresh
  useEffect(() => {
    const prev = prevEffectiveStatusRef.current;
    const cur = activeLiveState.status;
    prevEffectiveStatusRef.current = cur;
    if (!store || !sourceId) return;
    if (prev === 'working' && cur !== 'working') {
      void store.refresh({ silent: true });
      const timer = window.setTimeout(() => {
        if (mountedRef.current && selectedQuickIdRef.current === selectedQuickId) {
          void store.refresh({ silent: true });
        }
      }, 1200);
      return () => window.clearTimeout(timer);
    }
  }, [activeLiveState.status, store, sourceId, selectedQuickId]);

  const hasReconcilableFailedPrompt =
    Boolean(snapshot.lastFailedPrompt) &&
    !pendingDeliveryState.terminalExited &&
    !activeLiveState.isArchived;

  // Visibility-aware 2.5s fallback poll while working, pending delivery, or reconciling a failed send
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

  const selectSession = useCallback(
    (quickId: string | null) => {
      setSelectedQuickId(quickId);
      setErrorMsg('');
      setQuestionErrors({});
      setSubmittingQuestionKey(null);
      lastFailedPayloadRef.current = null;
      dispatchSidePanel((prev) =>
        updateSideTab(prev, tab.key, {
          payload: { ...(tab.payload ?? {}), quickId: quickId ?? '' },
        }),
      );
    },
    [dispatchSidePanel, tab.key, tab.payload],
  );

  const handleComposerSubmit = useCallback(
    async (payload: ComposerSubmitPayload): Promise<ComposerSubmitResult> => {
      const attachPaths = payload.attachments.map((a) => a.path);
      const clean =
        payload.text.trim() ||
        (attachPaths.length > 0 ? quickAttachmentPlaceholderText(lang) : '');
      if (!clean) return false;

      const optimisticAttachments = attachPaths.map((p) => ({ name: fileName(p), path: p }));
      setErrorMsg('');

      const msgId = makeClientMsgId(Date.now(), seqRef.current++);
      if (!activeSession || !sourceId) {
        const targetMachine = activePm?.machine || '';
        const targetProjectSlug = quickProjectSlugForPm(activePm) || undefined;
        try {
          const argv = buildQuickStartArgs({
            text: clean,
            presetId,
            project: targetProjectSlug,
            msgId,
            attachments: attachPaths,
            asyncSend: true,
          });
          const res = await tauriBridge.pmExec(argv, targetMachine || null);
          if (res.code !== 0) {
            setErrorMsg(formatQuickExecError(lang, 'start', res));
            return false;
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
          void refreshTerminals();
          void refreshMachine(targetMachine);
          if (qualifiedId) {
            const nextStore = transcriptConversations.get({
              hostId,
              mode: 'side-chat',
              sourceId: rawId || qualifiedId,
              machine: targetMachine || null,
              pageLimit: 80,
            });
            nextStore.addOptimisticPrompt({
              msgId,
              text: clean,
              tsMs: Date.now(),
              priorSameTextCount: 0,
              ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
            });
            selectSession(qualifiedId);
          }
          return true;
        } catch (err) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
          return false;
        }
      }

      // Follow-up reply to existing QuickSession (with #809 failed-send dedup)
      const targetStore = store;
      const expectedQuickId = selectedQuickId;
      const priorSameTextCount = turnsRef.current.filter(
        (tr) => tr.role === 'user' && tr.text.trim() === clean,
      ).length;
      const optimisticPrompt: OptimisticQuickPrompt = {
        msgId,
        text: clean,
        tsMs: Date.now(),
        priorSameTextCount,
        ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
      };
      targetStore?.addOptimisticPrompt(optimisticPrompt);
      try {
        const argv = buildQuickSendArgs({
          sourceId,
          text: clean,
          msgId,
          attachments: attachPaths,
          machine: sessionMachine,
          asyncSend: !sessionMachine,
        });
        const res = await tauriBridge.pmExec(argv, sessionMachine || null);
        if (res.code !== 0) {
          const errText = formatQuickExecError(lang, 'send', res);
          const alreadyDelivered =
            targetStore?.markPromptFailed(optimisticPrompt, errText, { lang, clockOffsetMs }) ??
            false;
          if (alreadyDelivered) {
            if (mountedRef.current && selectedQuickIdRef.current === expectedQuickId) {
              lastFailedPayloadRef.current = null;
              setErrorMsg('');
            }
            return true;
          }
          if (mountedRef.current && selectedQuickIdRef.current === expectedQuickId) {
            lastFailedPayloadRef.current = {
              rawText: payload.text,
              prompt: optimisticPrompt,
              attachments: attachPaths,
            };
            setErrorMsg(errText);
          }
          return false;
        }
        targetStore?.clearFailedPrompt();
        if (mountedRef.current && selectedQuickIdRef.current === expectedQuickId) {
          lastFailedPayloadRef.current = null;
        }
        void refreshTerminals();
        void refreshMachine(sessionMachine);
        void targetStore?.refresh({ silent: true });
        return true;
      } catch (err) {
        const errText = err instanceof Error ? err.message : String(err);
        const alreadyDelivered =
          targetStore?.markPromptFailed(optimisticPrompt, errText, { lang, clockOffsetMs }) ??
          false;
        if (alreadyDelivered) {
          if (mountedRef.current && selectedQuickIdRef.current === expectedQuickId) {
            lastFailedPayloadRef.current = null;
            setErrorMsg('');
          }
          return true;
        }
        if (mountedRef.current && selectedQuickIdRef.current === expectedQuickId) {
          lastFailedPayloadRef.current = {
            rawText: payload.text,
            prompt: optimisticPrompt,
            attachments: attachPaths,
          };
          setErrorMsg(errText);
        }
        return false;
      }
    },
    [
      activePm,
      activeSession,
      clockOffsetMs,
      hostId,
      lang,
      presetId,
      refreshMachine,
      refreshTerminals,
      selectSession,
      selectedQuickId,
      sessionMachine,
      sourceId,
      store,
    ],
  );

  const handleRetryError = useCallback(async () => {
    const failed = lastFailedPayloadRef.current;
    if (!failed || !sourceId || !store) {
      setErrorMsg('');
      return;
    }
    // #809 dedup: if the failed prompt already landed in transcript or prompts_pending, just clear!
    if (isQuickPromptInTurns(store.getSnapshot().turnsRes, failed.prompt, { lang, clockOffsetMs })) {
      lastFailedPayloadRef.current = null;
      store.clearFailedPrompt();
      setErrorMsg('');
      setClearDraftSignal((prev) => ({ nonce: prev.nonce + 1, matchText: failed.rawText }));
      return;
    }
    const ok = await handleComposerSubmit({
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
  }, [clockOffsetMs, handleComposerSubmit, lang, sourceId, store]);

  const handleStop = useCallback(async () => {
    if (!sourceId) return;
    try {
      const res = await tauriBridge.pmExec(['quick', 'stop', sourceId, '--json'], sessionMachine || null);
      if (res.code !== 0) {
        setErrorMsg(formatQuickExecError(lang, 'stop', res));
        return;
      }
      void refreshMachine(sessionMachine);
      void store?.refresh({ silent: true });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [lang, refreshMachine, sessionMachine, sourceId, store]);

  const submitSideChatQuestionAnswers = useCallback(
    async (
      card: QuestionCardPart,
      answers: QuestionSubmissionItem[],
      toolName: string,
    ): Promise<boolean> => {
      if (!sourceId || !answers.length || submittingQuestionKey) return false;
      const summary = formatQuickQuestionAnswersSummary(answers);
      if (!summary) return false;

      const qKey = card.key;
      const expectedQuickId = selectedQuickId;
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
            machine: sessionMachine || null,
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
          if (!ansRes.menuStillOpen) {
            setAnsweredQuestions((prev) => ({
              ...prev,
              [qKey]: { chosen: singleChosenIdx, text: summary },
            }));
          }
          void refreshTerminals();
          void refreshMachine(sessionMachine);
          void store?.refresh({ silent: true });
          window.setTimeout(() => {
            if (mountedRef.current && selectedQuickIdRef.current === expectedQuickId) {
              void store?.refresh({ silent: true });
            }
          }, 600);
          return true;
        } catch (err) {
          const errMsg = formatHcErrorMessage(
            err,
            zh ? '问题卡作答失败' : 'Failed to answer question',
          );
          setQuestionErrors((prev) => ({ ...prev, [qKey]: errMsg }));
          return false;
        } finally {
          setSubmittingQuestionKey((cur) => (cur === qKey ? null : cur));
        }
      }

      try {
        const msgId = makeClientMsgId(Date.now(), seqRef.current++);
        const argv = buildQuickSendArgs({
          sourceId,
          text: summary,
          msgId,
          question: toolName || 'AskUserQuestion',
          machine: sessionMachine,
          asyncSend: !sessionMachine,
        });
        const res = await tauriBridge.pmExec(argv, sessionMachine || null);
        if (res.code !== 0) {
          throw new Error(formatQuickExecError(lang, 'send', res));
        }
        setAnsweredQuestions((prev) => ({
          ...prev,
          [qKey]: { chosen: singleChosenIdx, text: summary },
        }));
        void refreshTerminals();
        void refreshMachine(sessionMachine);
        void store?.refresh({ silent: true });
        return true;
      } catch (err) {
        const errMsg = formatQuickExecError(lang, 'send', err);
        setQuestionErrors((prev) => ({ ...prev, [qKey]: errMsg }));
        return false;
      } finally {
        setSubmittingQuestionKey((cur) => (cur === qKey ? null : cur));
      }
    },
    [
      activeLiveState.liveTerminal,
      lang,
      refreshMachine,
      refreshTerminals,
      selectedQuickId,
      sessionMachine,
      sourceId,
      store,
      submittingQuestionKey,
      zh,
    ],
  );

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
    const qKey = activeQuestion.key || `side-tail-q:${activeSession?.id ?? ''}:${fp || activeQuestion.tool}`;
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
    const last = turns[turns.length - 1];
    if (!last || last.role !== 'assistant') return 0;
    const hasText = last.parts.some((p) => p.kind === 'text' && p.text.trim());
    if (hasText) return 0;
    return last.parts.reduce((sum, p) => sum + (p.kind === 'tools' ? p.calls.length : 0), 0);
  }, [turns]);

  const activeDraftKey = draftKey('side-chat', selectedQuickId ?? '__new__', hostId);
  const effectiveStatus = activeLiveState.status;
  const isWorking = activeLiveState.isWorking;
  const sessionHostLabel = activeSession
    ? formatMachineTag(activeSession.machine, machines).label || (zh ? '本机' : 'Local')
    : '';
  const sessionEngineText = activeSession
    ? engineLabel(activeSession) || activeSession.profile || activeSession.kind || 'Agent'
    : 'Agent';

  return (
    <div
      data-testid="side-chat-tab-view"
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: 'var(--background)',
      }}
    >
      {/* Top Session Switcher Bar */}
      <div
        style={{
          height: 36,
          padding: '0 10px',
          borderBottom: '1px solid var(--border-subtle)',
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flexShrink: 0,
        }}
      >
        <select
          data-testid="side-chat-session-select"
          value={selectedQuickId ?? '__new__'}
          onChange={(e) => {
            const val = e.target.value;
            selectSession(val === '__new__' ? null : val);
          }}
          style={{
            flex: 1,
            minWidth: 0,
            height: 24,
            padding: '0 6px',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--surface)',
            border: '1px solid var(--border)',
            color: 'var(--foreground)',
            fontSize: 12,
          }}
        >
          <option value="__new__">{zh ? '+ 新建临时对话' : '+ New quick chat'}</option>
          {sortedActiveSessions.map((q) => (
            <option key={q.id} value={q.id}>
              {q.title || q.id}
            </option>
          ))}
        </select>

        {!activeSession ? (
          <select
            data-testid="side-chat-preset-select"
            value={presetId}
            onChange={(e) => setPresetId(e.target.value)}
            style={{
              height: 24,
              padding: '0 6px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border)',
              color: 'var(--muted)',
              fontSize: 11.5,
            }}
          >
            {QUICK_ENGINE_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {zh ? p.labelZh : p.labelEn}
              </option>
            ))}
          </select>
        ) : null}

        <button
          type="button"
          data-testid="side-chat-new-btn"
          onClick={() => selectSession(null)}
          title={t(lang, 'quickNewSession')}
          style={{
            width: 24,
            height: 24,
            borderRadius: 'var(--radius-md)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--muted)',
            flexShrink: 0,
          }}
        >
          <Plus size={13.5} />
        </button>

        {activeSession ? (
          <button
            type="button"
            data-testid="side-chat-expand-btn"
            onClick={() => openQuickWorkspace({ quickId: activeSession.id })}
            title={zh ? '在主窗口打开' : 'Open in Quick Workspace'}
            style={{
              width: 24,
              height: 24,
              borderRadius: 'var(--radius-md)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--muted)',
              flexShrink: 0,
            }}
          >
            <Maximize2 size={12.5} />
          </button>
        ) : null}
      </div>

      {/* Session Meta Strip */}
      {activeSession ? (
        <div
          style={{
            padding: '4px 10px',
            borderBottom: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6,
            fontSize: 11,
            color: 'var(--dim)',
            flexShrink: 0,
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {sessionHostLabel} · {sessionEngineText}
          </span>
          <QuickStatusBadge
            status={effectiveStatus}
            lang={lang}
            testId="side-chat-status-badge"
          />
        </div>
      ) : null}

      {/* Unified Conversation Stream */}
      <TranscriptConversationStream
        scrollScopeKey={`side-chat:${hostId}:${selectedQuickId ?? '__new__'}`}
        turns={turns}
        pm={linkedPm}
        tasks={linkedTasks}
        enableBareThreads={caps.bareThreadLinks}
        baseRoot="local"
        baseDir={activeSession?.cwd ?? null}
        machine={sessionMachine || null}
        lang={lang}
        density="compact"
        isWorking={isWorking}
        hasEarlier={snapshot.hasEarlier}
        loadingEarlier={snapshot.loadingEarlier}
        earlierLoadedCount={snapshot.earlierLoadedCount}
        onLoadEarlier={() => void store?.loadEarlier()}
        loadingInitial={snapshot.loadingInitial}
        error={snapshot.error}
        expandedTools={snapshot.expandedTools}
        onToggleTool={(k) => store?.toggleExpandedTool(k)}
        onOpenLocalFile={openLocalFileInPanel}
        streamTestId="side-chat-stream"
        toolsTestIdPrefix="side-chat-tools"
        thinkingTestIdPrefix="side-chat-thinking"
        userAttachmentsTestIdPrefix="side-chat-user-attachments"
        scrollBottomTestId="side-chat-scroll-bottom"
        loadEarlierTestId="side-chat-load-earlier-btn"
        emptyState={
          <div
            data-testid="side-chat-empty-state"
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              padding: '32px 16px',
              textAlign: 'center',
              color: 'var(--muted)',
              fontSize: 12,
            }}
          >
            <NoWorkspaceIcon size={24} color="var(--dim)" />
            <div>
              {activeSession
                ? zh
                  ? '暂无对话消息'
                  : 'No messages yet'
                : zh
                  ? '在下方输入问题，立即开始一段轻量的侧边临时对话'
                  : 'Ask a quick question below to start a lightweight side chat'}
            </div>
          </div>
        }
        renderInlineQuestion={(turn, part) => {
          const archived = isQuickSessionArchived(activeSession);
          const tIdx = turns.indexOf(turn);
          const pIdx = turn.parts.indexOf(part);
          const superseded = isInlineQuickQuestionSuperseded(turns, tIdx, pIdx);
          const ans = answeredQuestions[part.key];
          const card = buildQuickTurnQuestionCard(part, {
            sessionId: activeSession?.id,
            at: turn.at || '',
            answered: Boolean(part.output?.trim()) || Boolean(ans) || superseded || archived,
            chosen: ans?.chosen ?? -1,
            answeredText: ans?.text || part.output || undefined,
            lang,
          });
          if (!card) return null;
          return (
            <div data-testid="side-chat-question-card">
              <QuestionCard
                question={card}
                variant="desktop"
                submitting={submittingQuestionKey === card.key}
                error={questionErrors[card.key] || ''}
                onSelectOption={(q, opt, idx) =>
                  void submitSideChatQuestionAnswers(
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
                  void submitSideChatQuestionAnswers(q, items, part.name);
                }}
              />
            </div>
          );
        }}
        tailNotice={
          activeSession ? (
            <QuickStreamTailStatus
              status={effectiveStatus}
              pendingDelivery={pendingDeliveryState.pendingDelivery}
              hasActiveQuestion={inlineQuestionMeta.hasOpenInline || Boolean(tailQuestionCard)}
              lastTurnToolsOnlyCount={lastTurnToolsOnlyCount}
              terminalLabel={activeLiveState.liveTerminal?.address}
              lang={lang}
              variant="compact"
              onRefresh={() => void store?.refresh({ silent: false })}
            />
          ) : null
        }
        tailQuestion={
          tailQuestionCard ? (
            <div data-testid="side-chat-question-card">
              <QuestionCard
                question={tailQuestionCard}
                variant="desktop"
                submitting={submittingQuestionKey === tailQuestionCard.key}
                error={questionErrors[tailQuestionCard.key] || ''}
                onSelectOption={(q, opt, idx) =>
                  void submitSideChatQuestionAnswers(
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
                  void submitSideChatQuestionAnswers(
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

      {/* Unified Compact Composer (O(1) per-session draftStorageKey, zero dispatchSidePanel keystroke thrash) */}
      <Composer
        pm={linkedPm}
        tasks={linkedTasks}
        variant="compact"
        enableMentions={caps.mentions}
        enableSlashCommands={false}
        quickAttachmentMode
        machine={sessionMachine || activePm?.machine || null}
        defaultPath={activeSession?.cwd || activePm?.repo}
        targetTerminal={activeLiveState.liveTerminal?.address ?? null}
        draftStorageKey={activeDraftKey}
        placeholder={
          activeSession
            ? zh
              ? '继续对话…'
              : 'Reply to side chat…'
            : zh
              ? '问点什么，立即启动临时对话…'
              : 'Ask anything to start a side chat…'
        }
        disabled={!caps.composer}
        isWorking={isWorking}
        onInterrupt={sourceId ? handleStop : undefined}
        onSubmit={handleComposerSubmit}
        clearDraftSignal={clearDraftSignal}
        maxWidth="100%"
        padX={8}
        composerTestId="side-chat-composer"
        inputTestId="side-chat-input"
        sendTestId="side-chat-send-btn"
        stopTestId="side-chat-stop-btn"
        attachTestId="side-chat-attach-btn"
        attachmentsTestId="side-chat-attachments"
        attachmentTestIdPrefix="quick-staged"
        fileInputTestId="side-chat-file-input"
        topNotice={
          errorMsg ? (
            <QuickComposerErrorBar
              message={errorMsg}
              lang={lang}
              testId="side-chat-error"
              onRetry={lastFailedPayloadRef.current ? () => void handleRetryError() : undefined}
              onDismiss={() => {
                lastFailedPayloadRef.current = null;
                store?.clearFailedPrompt();
                setErrorMsg('');
              }}
            />
          ) : null
        }
        lang={lang}
      />
    </div>
  );
}
