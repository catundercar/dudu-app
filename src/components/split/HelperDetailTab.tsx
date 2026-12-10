import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  RefreshCw,
  Wrench,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { HcTerminal, HelperEntry } from '../../bridge/types';
import {
  ageFrom,
  clock,
  collectProjectHelpers,
  isApiErrorMessageText,
  machineClockOffsetMs,
  type ProjectHelperItem,
  type SideTab,
  t,
  todayDateString,
  updateSideTab,
} from '../../domain';
import { copyTextToClipboard } from '../../domain/clipboard';
import { useApp } from '../../state/AppContext';
import { ApiErrorMessageCard } from '../conversation/ApiErrorMessageCard';
import { ChatMarkdown as SharedMarkdownContent } from '../conversation/ChatMarkdown';
import { ThinkingCard } from '../conversation/ThinkingCard';
import { ToolCallsCard } from '../conversation/ToolCallsCard';
import { useConversationScroll } from '../shared/useConversationScroll';
import {
  formatHelperStateLabel,
  type HelperOutputData,
  loadHelperDetailOutput,
  qualifyHelperTerminalAddress,
} from './helperOutput';
import { resolvePmSlug } from './splitUtils';
import {
  mergeEarlierAndTailSessionItems,
  reconcileThreadSessionTurns,
  type ThreadDisplayTurn,
} from './threadSessionUtils';

export interface HelperDetailTabProps {
  tab: SideTab;
}

const POLL_INTERVAL_MS = 3000;
const desktopHelperOutputCache = new Map<string, HelperOutputData>();

export function clearDesktopHelperOutputCache(): void {
  desktopHelperOutputCache.clear();
}

function helperStatusColor(item: ProjectHelperItem | null): string {
  if (!item) return 'var(--dim)';
  if (item.active) {
    if (item.status === 'blocked') return 'var(--blocked)';
    if (item.status === 'working') return 'var(--working)';
    return 'var(--muted)';
  }
  return item.status === 'done' ? 'var(--done)' : 'var(--dim)';
}

function stripHcPrefix(raw: string | undefined): string {
  return String(raw ?? '').trim().replace(/^hc:/, '').trim();
}

function hasCachedOutputContent(data: HelperOutputData | null | undefined): boolean {
  if (!data) return false;
  if (data.source === 'transcript') {
    return (Array.isArray(data.items) && data.items.length > 0) || Boolean(data.conclusionText);
  }
  return Boolean(data.text);
}

function buildPayloadFallbackHelper(tab: SideTab, lang: 'zh' | 'en'): ProjectHelperItem | null {
  const payload = tab.payload;
  if (!payload || typeof payload !== 'object') return null;
  const key = String(payload.helperKey ?? tab.id ?? '').trim();
  const rawPayloadName = String(payload.name ?? '').trim();
  const fallbackTitle = String(tab.title ?? '').trim();
  const name = rawPayloadName || (fallbackTitle && fallbackTitle !== key ? fallbackTitle : '');
  const record =
    payload.record && typeof payload.record === 'object'
      ? (payload.record as HelperEntry)
      : null;
  if (!name && !record) return null;
  return {
    key: key || tab.id,
    name: name || String(record?.name ?? '') || 'helper',
    displayName: name || String(record?.name ?? '') || 'helper',
    roleLabel: t(lang, 'agentRole_helper'),
    actionLabel: String(payload.actionLabel ?? ''),
    status: 'ended',
    active: false,
    terminalAddress: '',
    shortAddress: '',
    taskId: String(payload.taskId ?? ''),
    taskTitle: String(payload.taskTitle ?? ''),
    taskNumTag: String(payload.taskNumTag ?? ''),
    threadAgentKey: String(payload.threadAgentKey ?? ''),
    kind: String(payload.kind ?? record?.kind ?? ''),
    modelBadge: String(payload.modelBadge ?? ''),
    started: String(payload.started ?? record?.started ?? ''),
    ended: String(payload.ended ?? record?.ended ?? ''),
    sortMs: 0,
    record,
  };
}

export function HelperDetailTab({ tab }: HelperDetailTabProps) {
  const {
    hostId,
    activePm,
    mergedState,
    terminals,
    lang,
    ledgerTick,
    dispatchSidePanel,
    openThreadInPanel,
  } = useApp();

  const targetKey = String(tab.payload?.helperKey ?? tab.id ?? '').trim();
  const payloadName = String(tab.payload?.name ?? '').trim();
  const payloadTaskId = String(tab.payload?.taskId ?? '').trim();
  const payloadStarted = String(
    tab.payload?.started ??
      (tab.payload?.record && typeof tab.payload.record === 'object'
        ? (tab.payload.record as HelperEntry).started
        : '') ??
      '',
  ).trim();
  const machine = activePm?.machine || undefined;
  const pmSlug = useMemo(() => resolvePmSlug(activePm), [activePm]);
  const pmRepo = activePm?.repo || undefined;
  const clockOffsetMs = machineClockOffsetMs(mergedState, machine);

  const projectTasks = useMemo(
    () => (activePm ? mergedState.tasks.filter((tk) => tk.pm === activePm.name) : []),
    [mergedState.tasks, activePm],
  );

  const projectHelpers = useMemo(
    () =>
      collectProjectHelpers(activePm, projectTasks, terminals, {
        lang,
        clockOffsetMs,
      }),
    [activePm, projectTasks, terminals, lang, clockOffsetMs],
  );

  const [pinnedSnapshot, setPinnedSnapshot] = useState<ProjectHelperItem | null>(() =>
    buildPayloadFallbackHelper(tab, lang),
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [promptOpen, setPromptOpen] = useState(false);
  const [expandedUserBriefs, setExpandedUserBriefs] = useState<Record<string, boolean>>({});
  const [expandedToolGroups, setExpandedToolGroups] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const earlierLoadedCountRef = useRef<number>(0);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  // Match strictly by helper identity (name + taskId + started when known), NEVER by pane alone,
  // so another helper in the same project reusing the same pane (e.g. t41) cannot hijack this tab.
  const expectedName = pinnedSnapshot?.name || payloadName;
  const expectedTaskId = pinnedSnapshot ? pinnedSnapshot.taskId : payloadTaskId;
  const expectedStarted = pinnedSnapshot?.started || payloadStarted;

  const liveMatchedHelper: ProjectHelperItem | null = useMemo(() => {
    if (!targetKey || !activePm) return null;
    const matchesIdentity = (h: ProjectHelperItem): boolean => {
      if (expectedName && h.name !== expectedName) return false;
      if ((expectedName || expectedTaskId) && h.taskId !== expectedTaskId) return false;
      if (expectedStarted && h.started && h.started !== expectedStarted) return false;
      return true;
    };

    const direct = projectHelpers.all.find((h) => h.key === targetKey && matchesIdentity(h));
    if (direct) return direct;

    if (expectedName) {
      const byIdentity = projectHelpers.all.find((h) => matchesIdentity(h));
      if (byIdentity) return byIdentity;
    }

    return null;
  }, [
    targetKey,
    activePm,
    projectHelpers.all,
    expectedName,
    expectedTaskId,
    expectedStarted,
  ]);

  useEffect(() => {
    if (!liveMatchedHelper) return;
    setPinnedSnapshot((prev) =>
      prev &&
      prev.key === liveMatchedHelper.key &&
      prev.status === liveMatchedHelper.status &&
      prev.active === liveMatchedHelper.active &&
      prev.terminalAddress === liveMatchedHelper.terminalAddress &&
      prev.record?.summary === liveMatchedHelper.record?.summary &&
      prev.record?.result === liveMatchedHelper.record?.result &&
      prev.ended === liveMatchedHelper.ended
        ? prev
        : { ...liveMatchedHelper, key: targetKey || liveMatchedHelper.key },
    );
  }, [liveMatchedHelper, targetKey]);

  // Strict ownership & liveness check:
  // 1. Helper record must still exist in `activePm` and be active.
  // 2. A live terminal must actually exist in `terminals` at the exact full machine-qualified
  //    address (never qualifying a local bare pane id with a remote machine prefix).
  // 3. That live terminal must not belong to any PM, task, or a different helper.
  const liveOccupant: HcTerminal | null = useMemo(() => {
    if (!liveMatchedHelper || !liveMatchedHelper.active || !liveMatchedHelper.terminalAddress) {
      return null;
    }
    const addr = qualifyHelperTerminalAddress(machine, liveMatchedHelper.terminalAddress);
    if (!addr) return null;
    const occupant = terminals.find(
      (tm) => tm && tm.state === 'live' && stripHcPrefix(tm.address) === addr,
    );
    if (!occupant) return null;
    const lb = occupant.labels;
    if (lb?.pm || lb?.task) return null;
    if (lb?.helper && liveMatchedHelper.name && lb.helper !== liveMatchedHelper.name) {
      return null;
    }
    return occupant;
  }, [liveMatchedHelper, machine, terminals]);

  const verifiedLiveAddr = useMemo(
    () => (liveOccupant ? stripHcPrefix(liveOccupant.address) : ''),
    [liveOccupant],
  );

  // When the helper record disappears from the current project or its pane is invalidated,
  // treat it as inactive/ended with no live pane binding.
  const item: ProjectHelperItem | null = useMemo(() => {
    if (liveMatchedHelper) {
      if (liveMatchedHelper.active && !verifiedLiveAddr) {
        return {
          ...liveMatchedHelper,
          active: false,
          status: 'ended',
          terminalAddress: '',
          shortAddress: '',
        };
      }
      return liveMatchedHelper;
    }
    if (!pinnedSnapshot) return null;
    return {
      ...pinnedSnapshot,
      active: false,
      status: pinnedSnapshot.status === 'done' ? 'done' : 'ended',
      terminalAddress: '',
      shortAddress: '',
    };
  }, [liveMatchedHelper, verifiedLiveAddr, pinnedSnapshot]);

  // Keep side tab title synced with helper name
  useEffect(() => {
    if (item?.name && tab.title !== item.name) {
      dispatchSidePanel((prev) => updateSideTab(prev, tab.key, { title: item.name }));
    }
  }, [item?.name, tab.key, tab.title, dispatchSidePanel]);

  const cacheKey = `${hostId || 'local'}::${activePm?.name || ''}::${machine || 'local'}::${targetKey}::${verifiedLiveAddr}`;
  const [output, setOutput] = useState<HelperOutputData | null>(
    () => desktopHelperOutputCache.get(cacheKey) ?? null,
  );
  const [loading, setLoading] = useState<boolean>(() => !desktopHelperOutputCache.has(cacheKey));
  const [error, setError] = useState<string>('');

  const itemRef = useRef<ProjectHelperItem | null>(item);
  itemRef.current = item;
  const verifiedLiveAddrRef = useRef<string>(verifiedLiveAddr);
  verifiedLiveAddrRef.current = verifiedLiveAddr;

  // Context generation advances ONLY when tab/project/helper/verified-pane switches or on unmount,
  // never on poll ticks — so slow `hcRead` / `pmHelperSession` (> 3s) responses are never discarded mid-flight.
  const contextGenRef = useRef<number>(0);
  const activeCacheKeyRef = useRef<string>(cacheKey);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const mountedRef = useRef<boolean>(true);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const runSingleFlightFetch = useCallback(
    (opts?: { silent?: boolean; before?: number }): Promise<void> => {
      const isLoadEarlier = Boolean(opts?.before && opts.before > 0);
      if (!isLoadEarlier && inFlightRef.current && activeCacheKeyRef.current === cacheKey) {
        return inFlightRef.current;
      }

      const gen = contextGenRef.current;
      const targetCacheKey = cacheKey;
      const targetAddr = verifiedLiveAddr;

      if (isLoadEarlier) {
        setLoadingEarlier(true);
      } else if (!opts?.silent && !desktopHelperOutputCache.has(targetCacheKey)) {
        setLoading(true);
        setError('');
      }

      let task: Promise<void> | null = null;
      task = (async () => {
        try {
          const res = await loadHelperDetailOutput({
            item: itemRef.current,
            terminalAddress: targetAddr,
            machine,
            projectSlug: pmSlug,
            repo: pmRepo,
            before: isLoadEarlier ? opts?.before : undefined,
            limit: 80,
            pmHelperSession:
              typeof tauriBridge.pmHelperSession === 'function'
                ? (q) => tauriBridge.pmHelperSession(q)
                : undefined,
            hcRead: (addr, lines) => tauriBridge.hcRead(addr, lines),
            readLocalFileBase64:
              typeof tauriBridge.readLocalFileBase64 === 'function'
                ? (p, m, maxBytes) => tauriBridge.readLocalFileBase64(p, m, maxBytes)
                : undefined,
          });
          if (!mountedRef.current || gen !== contextGenRef.current) return;
          if (res.data) {
            setOutput((prev) => {
              let nextData = res.data!;
              if (
                isLoadEarlier &&
                nextData.source === 'transcript' &&
                prev?.source === 'transcript' &&
                Array.isArray(prev.items) &&
                Array.isArray(nextData.items)
              ) {
                earlierLoadedCountRef.current += nextData.items.length;
                setEarlierPageCount((c) => c + 1);
                nextData = {
                  ...prev,
                  ...nextData,
                  items: mergeEarlierAndTailSessionItems(nextData.items, prev.items),
                  conclusionText: nextData.conclusionText || prev.conclusionText,
                  conclusionSource: nextData.conclusionSource || prev.conclusionSource,
                };
              } else if (
                !isLoadEarlier &&
                nextData.source === 'transcript' &&
                prev?.source === 'transcript' &&
                earlierLoadedCountRef.current > 0 &&
                Array.isArray(prev.items) &&
                Array.isArray(nextData.items)
              ) {
                const merged = mergeEarlierAndTailSessionItems(prev.items, nextData.items);
                const wasReset = merged === nextData.items;
                if (wasReset) earlierLoadedCountRef.current = 0;
                nextData = {
                  ...nextData,
                  items: merged,
                  from: wasReset ? nextData.from : prev.from,
                  earlier: wasReset ? nextData.earlier : prev.earlier,
                };
              }
              if (hasCachedOutputContent(nextData) || !desktopHelperOutputCache.has(targetCacheKey)) {
                desktopHelperOutputCache.set(targetCacheKey, nextData);
              }
              return nextData;
            });
            setError('');
          } else {
            setError(res.error || t(lang, 'helperLoadFailed'));
          }
        } finally {
          if (!isLoadEarlier && inFlightRef.current === task) {
            inFlightRef.current = null;
          }
          if (mountedRef.current && gen === contextGenRef.current) {
            if (isLoadEarlier) {
              setLoadingEarlier(false);
            } else {
              setLoading(false);
            }
          }
        }
      })();

      if (!isLoadEarlier) {
        inFlightRef.current = task;
      }
      return task;
    },
    [cacheKey, verifiedLiveAddr, machine, pmSlug, pmRepo, lang],
  );

  const scheduleNextPoll = useCallback(
    (gen: number) => {
      if (!mountedRef.current || gen !== contextGenRef.current || !verifiedLiveAddrRef.current) {
        return;
      }
      clearPollTimer();
      pollTimerRef.current = window.setTimeout(() => {
        pollTimerRef.current = null;
        if (!mountedRef.current || gen !== contextGenRef.current || !verifiedLiveAddrRef.current) {
          return;
        }
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          scheduleNextPoll(gen);
          return;
        }
        void runSingleFlightFetch({ silent: true }).finally(() => {
          scheduleNextPoll(gen);
        });
      }, POLL_INTERVAL_MS);
    },
    [clearPollTimer, runSingleFlightFetch],
  );

  // Initial load + single-flight sequential polling when context changes
  useEffect(() => {
    mountedRef.current = true;
    clearPollTimer();
    const switched = activeCacheKeyRef.current !== cacheKey;
    if (switched) {
      contextGenRef.current += 1;
      activeCacheKeyRef.current = cacheKey;
      inFlightRef.current = null;
      earlierLoadedCountRef.current = 0;
      const cached = desktopHelperOutputCache.get(cacheKey);
      setOutput(cached ?? null);
      setError('');
      setLoading(!cached);
    }
    const gen = contextGenRef.current;
    void runSingleFlightFetch({ silent: false }).finally(() => {
      scheduleNextPoll(gen);
    });
    return () => {
      clearPollTimer();
    };
  }, [cacheKey, clearPollTimer, runSingleFlightFetch, scheduleNextPoll]);

  // Reload conclusion/transcript when ledger updates for an inactive/ended helper
  useEffect(() => {
    if (verifiedLiveAddr) return;
    if (!ledgerTick && !item?.record?.result && !item?.record?.summary) return;
    void runSingleFlightFetch({ silent: true });
  }, [ledgerTick, item?.record?.result, item?.record?.summary, verifiedLiveAddr, runSingleFlightFetch]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      contextGenRef.current += 1;
      inFlightRef.current = null;
      clearPollTimer();
    };
  }, [clearPollTimer]);

  const handleManualRefresh = useCallback(() => {
    clearPollTimer();
    const gen = contextGenRef.current;
    void runSingleFlightFetch({ silent: false }).finally(() => {
      scheduleNextPoll(gen);
    });
  }, [clearPollTimer, runSingleFlightFetch, scheduleNextPoll]);

  const handleCopyText = useCallback(async (key: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1600);
  }, []);

  const outputSource = output?.source ?? (verifiedLiveAddr ? 'terminal' : 'helper-record');
  const outputText = output?.text ?? '';
  const conclusionText =
    outputSource === 'transcript' ? output?.conclusionText ?? '' : outputSource !== 'terminal' ? outputText : '';
  const promptText = output?.prompt || String(item?.record?.prompt ?? '').trim();

  const { turns } = useMemo(() => {
    if (outputSource !== 'transcript' || !Array.isArray(output?.items) || output.items.length === 0) {
      return { turns: [] as ThreadDisplayTurn[] };
    }
    return reconcileThreadSessionTurns(output.items, [], {
      lang,
      clockOffsetMs,
    });
  }, [outputSource, output?.items, lang, clockOffsetMs]);

  const hasStructuredTranscript = outputSource === 'transcript' && turns.length > 0;
  const hasAnyContent = hasStructuredTranscript || Boolean(outputText) || Boolean(conclusionText);
  const isLiveWorking = Boolean(verifiedLiveAddr && item?.active && item.status === 'working');
  const today = todayDateString();

  // Auto-scroll with stick-to-bottom + floating jump-to-bottom pill (identical to ThreadDetailTab)
  const {
    scrollRef,
    scrollToBottom,
    followIfPinned,
    handleContentChange,
    recordScroll,
    isScrolledAway,
    unseenNewCount,
  } = useConversationScroll();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const prevTurnCountRef = useRef<number>(0);
  const [earlierPageCount, setEarlierPageCount] = useState<number>(0);
  const prependAnchorRef = useRef<{
    count: number;
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);

  useEffect(() => {
    prevTurnCountRef.current = 0;
    prependAnchorRef.current = null;
    setEarlierPageCount(0);
    scrollToBottom();
  }, [cacheKey, scrollToBottom]);

  // Restore scroll anchor after prepending earlier history (--before) so view never jumps to bottom
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    const el = scrollRef.current;
    if (!anchor || !el || earlierPageCount <= anchor.count) return;
    const delta = el.scrollHeight - anchor.scrollHeight;
    el.scrollTop = anchor.scrollTop + Math.max(0, delta);
    prependAnchorRef.current = null;
    prevTurnCountRef.current = turns.length;
  }, [earlierPageCount, turns.length, scrollRef]);

  useEffect(() => {
    if (prependAnchorRef.current) {
      prevTurnCountRef.current = turns.length;
      return;
    }
    const prev = prevTurnCountRef.current;
    const added = turns.length > prev ? turns.length - prev : 0;
    prevTurnCountRef.current = turns.length;
    if (turns.length > 0 || conclusionText) {
      handleContentChange(added, false);
    }
  }, [turns.length, conclusionText, handleContentChange]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (!prependAnchorRef.current) {
        followIfPinned();
      }
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [followIfPinned]);

  const handleLoadEarlier = useCallback(() => {
    const from = output?.from ?? 0;
    if (!from || loadingEarlier) return;
    const el = scrollRef.current;
    if (el) {
      prependAnchorRef.current = {
        count: earlierPageCount,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
    }
    void runSingleFlightFetch({ silent: true, before: from });
  }, [output?.from, loadingEarlier, earlierPageCount, scrollRef, runSingleFlightFetch]);

  const stateColor = helperStatusColor(item);
  const stateLabel = item ? formatHelperStateLabel(item, lang) : t(lang, 'ended');
  const relAge = item
    ? ageFrom(
        item.active ? item.started : item.ended || item.started,
        nowMs,
        lang,
        clockOffsetMs,
      )
    : '';
  const timeTooltip = [
    item?.started ? `${t(lang, 'helperStartedAt')}: ${item.started}` : '',
    item?.ended ? `${t(lang, 'helperEndedAt')}: ${item.ended}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const renderUserTurn = (turn: Extract<ThreadDisplayTurn, { role: 'user' }>) => {
    const timeStr = turn.atMs || turn.at ? clock(turn.atMs ?? turn.at, today) : '';
    const unfolded = Boolean(expandedUserBriefs[turn.key]);
    const displayText = unfolded || !turn.long ? turn.text : turn.preview;

    return (
      <div
        key={turn.key}
        data-testid={`helper-user-turn-${turn.key}`}
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'flex-start',
          gap: 4,
          minWidth: 0,
        }}
      >
        <div
          className="selectable-text"
          style={{
            width: '100%',
            maxWidth: '100%',
            boxSizing: 'border-box',
            padding: '9px 12px',
            borderRadius: 'var(--radius-xl)',
            backgroundColor: 'var(--surface)',
            border: '1px solid var(--border-subtle)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            minWidth: 0,
            overflowWrap: 'anywhere',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              fontSize: 11,
              color: 'var(--muted)',
              minWidth: 0,
            }}
          >
            <span style={{ fontWeight: 600, color: 'var(--accent)' }}>
              {turn.from || t(lang, 'helperPromptLabel')}
            </span>
            {timeStr ? (
              <span className="tabular-nums" style={{ color: 'var(--dim)', flexShrink: 0 }}>
                {timeStr}
              </span>
            ) : null}
          </div>

          <SharedMarkdownContent
            markdown={displayText}
            pm={activePm}
            tasks={projectTasks}
            lang={lang}
            breaks
            allowHtml={false}
          />

          <div
            className="no-drag"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              marginTop: 1,
            }}
          >
            {turn.long && (
              <button
                type="button"
                data-testid={`helper-toggle-brief-${turn.key}`}
                onClick={() =>
                  setExpandedUserBriefs((prev) => ({
                    ...prev,
                    [turn.key]: !prev[turn.key],
                  }))
                }
                style={{
                  fontSize: 11.5,
                  color: 'var(--accent)',
                  fontWeight: 500,
                }}
              >
                {unfolded ? t(lang, 'fold') : t(lang, 'unfold')}
              </button>
            )}

            <button
              type="button"
              data-testid={`helper-copy-msg-${turn.key}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void handleCopyText(turn.key, turn.text)}
              title={t(lang, 'copy')}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3.5,
                padding: '1px 6px',
                borderRadius: 'var(--radius-sm)',
                fontSize: 11,
                color: copiedKey === turn.key ? 'var(--done)' : 'var(--dim)',
              }}
            >
              {copiedKey === turn.key ? <Check size={10.5} /> : <Copy size={10.5} />}
              <span>{copiedKey === turn.key ? t(lang, 'copied') : t(lang, 'copy')}</span>
            </button>
          </div>
        </div>
      </div>
    );
  };

  const renderAssistantTurn = (turn: Extract<ThreadDisplayTurn, { role: 'assistant' }>) => {
    const timeStr = turn.atMs || turn.at ? clock(turn.atMs ?? turn.at, today) : '';

    return (
      <div
        key={turn.key}
        data-testid={`helper-assistant-turn-${turn.key}`}
        style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}
      >
        {turn.parts.map((part) => {
          if (part.kind === 'text') {
            return (
              <div
                key={part.key}
                className="selectable-text"
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  padding: '2px 2px',
                  minWidth: 0,
                  overflowWrap: 'anywhere',
                }}
              >
                {isApiErrorMessageText(part.text) ? (
                  <ApiErrorMessageCard text={part.text} variant="compact" />
                ) : (
                  <SharedMarkdownContent
                    markdown={part.text}
                    pm={activePm}
                    tasks={projectTasks}
                    lang={lang}
                    breaks
                    allowHtml={false}
                  />
                )}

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
                    data-testid={`helper-copy-msg-${part.key}`}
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
                testIdPrefix={`helper-thinking-${part.key}`}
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
                running={isLiveWorking}
                variant="compact"
                lang={lang}
                testIdPrefix={`helper-tool-${part.key}`}
                groupTestId={`helper-tool-group-${part.key}`}
                toggleTestId={`helper-tool-toggle-${part.key}`}
              />
            );
          }

          // Read-only question summary card when a helper invoked an ask tool (supports multi-question payloads)
          if (part.kind !== 'question' || !Array.isArray(part.questions) || part.questions.length === 0) return null;
          const isMultiQuestion = part.questions.length > 1;
          return (
            <div
              key={part.key}
              data-testid={`helper-question-card-${part.key}`}
              className="selectable-text"
              style={{
                padding: '10px 12px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                fontSize: 12,
                minWidth: 0,
              }}
            >
              {part.questions.map((q, qIdx) => (
                <div
                  key={`${part.key}:q:${qIdx}`}
                  data-testid={`helper-question-item-${part.key}-${qIdx}`}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 5,
                    paddingTop: qIdx > 0 ? 8 : 0,
                    borderTop: qIdx > 0 ? '1px solid var(--border-subtle)' : 'none',
                    minWidth: 0,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 6,
                      minWidth: 0,
                    }}
                  >
                    {isMultiQuestion && (
                      <span
                        className="font-mono tabular-nums"
                        style={{
                          padding: '1px 5px',
                          borderRadius: 'var(--radius-sm)',
                          backgroundColor: 'var(--tonal-well)',
                          color: 'var(--muted)',
                          fontSize: 10.5,
                          fontWeight: 600,
                          flexShrink: 0,
                        }}
                      >
                        {qIdx + 1}/{part.questions.length}
                      </span>
                    )}
                    <span
                      style={{
                        fontWeight: 600,
                        color: 'var(--foreground)',
                        overflowWrap: 'anywhere',
                      }}
                    >
                      {q.header || q.question}
                    </span>
                    {q.multiSelect && (
                      <span
                        style={{
                          padding: '1px 6px',
                          borderRadius: 'var(--radius-sm)',
                          backgroundColor: 'var(--tonal-well)',
                          color: 'var(--dim)',
                          fontSize: 10.5,
                          flexShrink: 0,
                        }}
                      >
                        {lang === 'zh' ? '多选' : 'Multi-select'}
                      </span>
                    )}
                  </div>
                  {q.header && q.question && q.question !== q.header && (
                    <div style={{ color: 'var(--muted)', overflowWrap: 'anywhere' }}>
                      {q.question}
                    </div>
                  )}
                  {Array.isArray(q.options) && q.options.length > 0 && (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                        marginTop: 2,
                      }}
                    >
                      {q.options.map((opt, optIdx) => (
                        <div
                          key={`${part.key}:q:${qIdx}:opt:${optIdx}`}
                          style={{
                            padding: '5px 8px',
                            borderRadius: 'var(--radius-md)',
                            backgroundColor: 'var(--background)',
                            border: '1px solid var(--border-subtle)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 2,
                            minWidth: 0,
                          }}
                        >
                          <div
                            style={{
                              fontSize: 11.5,
                              fontWeight: 500,
                              color: 'var(--foreground)',
                              overflowWrap: 'anywhere',
                            }}
                          >
                            {`${optIdx + 1}. ${opt.label}`}
                          </div>
                          {opt.description && (
                            <div
                              style={{
                                fontSize: 11,
                                color: 'var(--dim)',
                                overflowWrap: 'anywhere',
                              }}
                            >
                              {opt.description}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              {part.output && (
                <div
                  data-testid={`helper-question-output-${part.key}`}
                  style={{
                    paddingTop: 6,
                    borderTop: '1px solid var(--border-subtle)',
                    fontSize: 11.5,
                    color: 'var(--dim)',
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                  }}
                >
                  {part.output}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div
      data-testid="desktop-helper-detail"
      style={{
        flex: 1,
        minHeight: 0,
        minWidth: 0,
        width: '100%',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        position: 'relative',
        backgroundColor: 'var(--background)',
      }}
    >
      {/* Clean Helper Header Summary (narrow-width safe: flex-shrink/ellipsis + non-clipping Refresh) */}
      <div
        data-testid="desktop-helper-header"
        style={{
          padding: '12px 14px 10px',
          borderBottom: '1px solid var(--border-subtle)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          flexShrink: 0,
          minWidth: 0,
          width: '100%',
          boxSizing: 'border-box',
        }}
      >
        <div
          data-testid="desktop-helper-header-row"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            minWidth: 0,
            width: '100%',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 7,
              minWidth: 0,
              flex: '1 1 0%',
              overflow: 'hidden',
            }}
          >
            <Wrench size={14} style={{ color: 'var(--muted)', flexShrink: 0 }} aria-hidden="true" />
            <h2
              data-testid="desktop-helper-title"
              className="selectable-text"
              title={item?.name || payloadName || targetKey}
              style={{
                margin: 0,
                minWidth: 0,
                flex: 1,
                fontSize: 14.5,
                fontWeight: 600,
                color: 'var(--foreground)',
                letterSpacing: '-0.01em',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {item?.name || payloadName || targetKey}
            </h2>
          </div>

          <button
            type="button"
            data-testid="desktop-helper-refresh-btn"
            onClick={handleManualRefresh}
            title={t(lang, 'helperRefresh')}
            aria-label={t(lang, 'helperRefresh')}
            className="transition-craft"
            style={{
              height: 24,
              padding: '0 8px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--tonal-chip)',
              color: 'var(--muted)',
              fontSize: 11.5,
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              flexShrink: 0,
              whiteSpace: 'nowrap',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'var(--tonal-chip-hover)';
              e.currentTarget.style.color = 'var(--foreground)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'var(--tonal-chip)';
              e.currentTarget.style.color = 'var(--muted)';
            }}
          >
            <RefreshCw size={11.5} className={loading ? 'spinner' : undefined} />
            <span>{t(lang, 'helperRefresh')}</span>
          </button>
        </div>

        {/* Status · Action · Model · Terminal · Age */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '4px 8px',
            minWidth: 0,
            maxWidth: '100%',
            fontSize: 11.5,
            color: 'var(--muted)',
          }}
        >
          <span
            data-testid="desktop-helper-status"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              fontWeight: 600,
              color: item?.status === 'blocked' ? 'var(--blocked)' : 'var(--foreground)',
              flexShrink: 0,
            }}
          >
            <span
              aria-hidden="true"
              style={{
                width: 6.5,
                height: 6.5,
                borderRadius: 'var(--radius-pill)',
                backgroundColor:
                  item?.active && item.status === 'idle' ? 'transparent' : stateColor,
                border:
                  item?.active && item.status === 'idle' ? `1.3px solid ${stateColor}` : 'none',
                flexShrink: 0,
              }}
            />
            <span>{stateLabel}</span>
          </span>

          {item?.actionLabel && item.actionLabel !== stateLabel && (
            <span
              style={{
                color: 'var(--muted)',
                minWidth: 0,
                maxWidth: '100%',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {item.actionLabel}
            </span>
          )}

          {item?.modelBadge && (
            <span
              className="font-mono"
              style={{
                padding: '1px 6px',
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--tonal-well)',
                color: 'var(--muted)',
                fontSize: 11,
                maxWidth: '100%',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {item.modelBadge}
            </span>
          )}

          {item?.shortAddress && (
            <span
              className="font-mono"
              style={{
                padding: '1px 6px',
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--tonal-well)',
                color: 'var(--dim)',
                fontSize: 11,
                flexShrink: 0,
              }}
            >
              {item.shortAddress}
            </span>
          )}

          {relAge && (
            <span
              className="font-mono tabular-nums"
              title={timeTooltip || undefined}
              style={{ color: 'var(--dim)', flexShrink: 0 }}
            >
              {relAge}
            </span>
          )}

          {!item?.taskId && (
            <span style={{ color: 'var(--dim)', flexShrink: 0 }}>{t(lang, 'helperStandalone')}</span>
          )}
        </div>

        {/* Optional Parent Thread Link */}
        {item?.taskId && (
          <button
            type="button"
            data-testid="desktop-helper-open-thread-btn"
            onClick={() =>
              openThreadInPanel(item.taskId, {
                title: item.taskTitle || item.taskId,
                pinned: true,
                ...(item.threadAgentKey ? { agentKey: item.threadAgentKey } : {}),
              })
            }
            className="transition-craft"
            style={{
              alignSelf: 'flex-start',
              maxWidth: '100%',
              minWidth: 0,
              height: 24,
              padding: '0 8px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--tonal-chip)',
              color: 'var(--foreground)',
              fontSize: 11.5,
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'var(--tonal-chip-hover)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'var(--tonal-chip)';
            }}
          >
            <span style={{ color: 'var(--muted)', flexShrink: 0 }}>
              {t(lang, 'helperParentThread')}
            </span>
            <span
              style={{
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {[item.taskNumTag, item.taskTitle].filter(Boolean).join(' ') || item.taskId}
            </span>
            <ChevronRight size={12} style={{ color: 'var(--dim)', flexShrink: 0 }} />
          </button>
        )}
      </div>

      {/* Scrollable Conversation / Output Body */}
      <div
        ref={scrollRef}
        data-testid="desktop-helper-scroll"
        onScroll={recordScroll}
        style={{
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          width: '100%',
          boxSizing: 'border-box',
          overflowY: 'auto',
          overflowX: 'hidden',
          padding: '12px 14px 24px',
        }}
      >
        <div
          ref={contentRef}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
            minWidth: 0,
            width: '100%',
          }}
        >
          {/* Collapsible Original Prompt (shown only when not already in structured transcript turns) */}
          {promptText && !hasStructuredTranscript && (
            <div
              data-testid="desktop-helper-prompt-card"
              style={{
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-subtle)',
                overflow: 'hidden',
                minWidth: 0,
              }}
            >
              <button
                type="button"
                onClick={() => setPromptOpen((prev) => !prev)}
                style={{
                  width: '100%',
                  padding: '7px 10px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 11.5,
                  fontWeight: 500,
                  color: 'var(--muted)',
                  textAlign: 'left',
                  minWidth: 0,
                }}
              >
                {promptOpen ? (
                  <ChevronDown size={12} style={{ flexShrink: 0 }} />
                ) : (
                  <ChevronRight size={12} style={{ flexShrink: 0 }} />
                )}
                <span style={{ flexShrink: 0 }}>{t(lang, 'helperPromptLabel')}</span>
                {!promptOpen && (
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      color: 'var(--dim)',
                      fontWeight: 400,
                    }}
                  >
                    {promptText.replace(/\s+/g, ' ')}
                  </span>
                )}
              </button>
              {promptOpen && (
                <div
                  className="selectable-text"
                  style={{
                    padding: '0 10px 10px',
                    fontSize: 12,
                    lineHeight: 1.5,
                    color: 'var(--foreground)',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    overflowWrap: 'anywhere',
                  }}
                >
                  {promptText}
                </div>
              )}
            </div>
          )}

          {/* Source Label (only for terminal fallback or standalone conclusion-only view) */}
          {!hasStructuredTranscript && (
            <div
              data-testid="desktop-helper-output-source"
              style={{
                fontSize: 11.5,
                fontWeight: 500,
                color: 'var(--dim)',
                padding: '0 2px',
              }}
            >
              {outputSource === 'terminal'
                ? output?.waitingForTranscript
                  ? t(lang, 'helperWaitingTranscript')
                  : t(lang, 'helperLiveOutput')
                : t(lang, 'helperResultSummary')}
            </div>
          )}

          {/* Load Earlier Turns button for long structured helper conversations */}
          {hasStructuredTranscript && output?.earlier && (output.from ?? 0) > 0 && (
            <button
              type="button"
              data-testid="helper-load-earlier-btn"
              disabled={loadingEarlier}
              onClick={handleLoadEarlier}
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
              {loadingEarlier ? <Loader2 size={12} className="spinner" /> : null}
              <span>{lang === 'zh' ? '加载更早会话' : 'Load earlier turns'}</span>
            </button>
          )}

          {/* Main Content: Loading | Error | Empty | Structured Stream | Terminal Fallback | Conclusion Only */}
          {loading && !hasAnyContent ? (
            <div
              data-testid="desktop-helper-loading"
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
              <span>{t(lang, 'helperLoading')}</span>
            </div>
          ) : error && !hasAnyContent ? (
            <div
              data-testid="desktop-helper-error"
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
                <span>{t(lang, 'helperLoadFailed')}</span>
              </div>
              <div
                className="font-mono"
                style={{
                  fontSize: 11.5,
                  color: 'var(--muted)',
                  wordBreak: 'break-word',
                }}
              >
                {error}
              </div>
              <button
                type="button"
                data-testid="desktop-helper-retry-btn"
                onClick={handleManualRefresh}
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
                <RefreshCw size={12} className={loading ? 'spinner' : undefined} />
                <span>{lang === 'zh' ? '重试读取' : 'Retry'}</span>
              </button>
            </div>
          ) : !hasAnyContent && !isLiveWorking ? (
            <div
              data-testid="desktop-helper-empty"
              style={{
                padding: '28px 14px',
                textAlign: 'center',
                color: 'var(--dim)',
                fontSize: 12.5,
              }}
            >
              {t(lang, 'helperNoOutput')}
            </div>
          ) : hasStructuredTranscript ? (
            <div
              data-testid="desktop-helper-conversation-stream"
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 14,
                minWidth: 0,
              }}
            >
              {turns.map((turn) =>
                turn.role === 'user' ? renderUserTurn(turn) : renderAssistantTurn(turn),
              )}
            </div>
          ) : outputSource === 'terminal' && outputText ? (
            <pre
              data-testid="desktop-helper-terminal-pre"
              className="selectable-text font-mono"
              style={{
                margin: 0,
                padding: '10px 12px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-subtle)',
                fontSize: 12,
                lineHeight: 1.5,
                color: 'var(--foreground)',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                overflowWrap: 'anywhere',
                maxWidth: '100%',
                minWidth: 0,
                boxSizing: 'border-box',
                overflowX: 'auto',
              }}
            >
              {outputText}
            </pre>
          ) : null}

          {/* Conclusion Report Card (rendered below structured transcript or standalone when ended) */}
          {conclusionText && (
            <div
              data-testid="desktop-helper-summary-body"
              className="selectable-text"
              style={{
                padding: '10px 12px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-subtle)',
                fontSize: 13,
                lineHeight: 1.55,
                color: 'var(--foreground)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                minWidth: 0,
                overflowWrap: 'anywhere',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  paddingBottom: 6,
                  borderBottom: '1px solid var(--border-subtle)',
                  minWidth: 0,
                }}
              >
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 11.5,
                    fontWeight: 600,
                    color: 'var(--foreground)',
                    minWidth: 0,
                  }}
                >
                  <CheckCircle2 size={13} style={{ color: 'var(--done)', flexShrink: 0 }} />
                  <span>{t(lang, 'helperResultSummary')}</span>
                </span>
                <button
                  type="button"
                  data-testid="helper-copy-conclusion-btn"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void handleCopyText('conclusion', conclusionText)}
                  title={t(lang, 'copy')}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 3.5,
                    padding: '1px 6px',
                    borderRadius: 'var(--radius-sm)',
                    fontSize: 11,
                    color: copiedKey === 'conclusion' ? 'var(--done)' : 'var(--dim)',
                    flexShrink: 0,
                  }}
                >
                  {copiedKey === 'conclusion' ? <Check size={10.5} /> : <Copy size={10.5} />}
                  <span>{copiedKey === 'conclusion' ? t(lang, 'copied') : t(lang, 'copy')}</span>
                </button>
              </div>
              <SharedMarkdownContent
                markdown={conclusionText}
                pm={activePm}
                tasks={projectTasks}
                lang={lang}
                breaks
                allowHtml={false}
              />
            </div>
          )}

          {/* Live Helper Working Breathing Indicator */}
          {isLiveWorking && (
            <div
              data-testid="helper-working-footer"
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
                maxWidth: '100%',
              }}
            >
              <span className="breathing-dots" style={{ color: 'var(--working)', flexShrink: 0 }}>
                <span />
                <span />
                <span />
              </span>
              <span
                style={{
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {liveOccupant?.status?.msg || t(lang, 'helperRunningHint')}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Floating Jump-to-Bottom Pill when scrolled away */}
      {(isScrolledAway || unseenNewCount > 0) && (
        <div
          style={{
            position: 'absolute',
            left: '50%',
            bottom: verifiedLiveAddr ? 12 : 44,
            transform: 'translateX(-50%)',
            zIndex: 30,
            pointerEvents: 'auto',
          }}
        >
          <button
            type="button"
            data-testid="helper-jump-to-bottom-btn"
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
              whiteSpace: 'nowrap',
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
      )}

      {/* Quiet Read-Only Status Footer */}
      {!verifiedLiveAddr && (
        <div
          data-testid="desktop-helper-readonly-footer"
          style={{
            padding: '8px 14px',
            borderTop: '1px solid var(--border-subtle)',
            fontSize: 11.5,
            color: 'var(--dim)',
            flexShrink: 0,
          }}
        >
          {item?.active ? t(lang, 'helperOfflineHint') : t(lang, 'helperEndedHint')}
        </div>
      )}
    </div>
  );
}

export default HelperDetailTab;
