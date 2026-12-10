/**
 * Unified Conversation Store Kernel (PM + Quick + SideChat + Thread + Helper).
 *
 * - Re-exports `ProjectChat` / `ProjectChatCache` (PM ledger store with IndexedDB cache
 *   and #809 failed-send dedup intact).
 * - Adds `TranscriptConversationStore` & `TranscriptConversationCache` (LRU-32) for
 *   transcript-backed sessions (`quick` / `side-chat` / `thread` / `helper`) with:
 *     - single-flight + trailing refresh coalescing (no dropped status transitions)
 *     - `--before` history pagination preserving loaded earlier turns across live polls
 *     - strict scope/generation isolation (in-flight responses never cross-contaminate)
 *     - #809 failed-send reconciliation (`lastFailedPrompt` auto-clears once confirmed)
 *     - per-session UI state retention across tab switches (`expandedTools`, `answeredQuestions`)
 */

import { useEffect, useRef, useSyncExternalStore } from 'react';
import { tauriBridge } from '../bridge/tauri';
import type { QuickSessionTurnsResponse } from '../bridge/types';
import type { ConversationMode } from '../domain/conversationCapabilities';
import type { Lang } from '../domain/i18n';
import {
  type OptimisticQuickPrompt,
  isQuickPromptInTurns,
  pruneReconciledOptimisticPrompts,
} from '../domain/quick';
import { mergeEarlierAndTailSessionItems } from '../domain/threads';

export interface TranscriptDisplayOptions {
  lang?: Lang | string;
  clockOffsetMs?: number;
}

export {
  ProjectChat,
  ProjectChatCache,
  type ReplyCursor,
  type ReplyWait,
  type TurnPosition,
} from './projectChat';

export interface TranscriptSessionSnapshot {
  scopeKey: string;
  turnsRes: QuickSessionTurnsResponse | null;
  loadingInitial: boolean;
  loadingEarlier: boolean;
  earlierLoadedCount: number;
  hasEarlier: boolean;
  fromOffset: number | null;
  error: string | null;
  optimisticPrompts: OptimisticQuickPrompt[];
  lastFailedPrompt: OptimisticQuickPrompt | null;
  failedError: string | null;
  expandedTools: Record<string, boolean>;
  answeredQuestions: Record<string, string>;
  lastFetchedAt: number;
  generation: number;
}

export interface TranscriptStoreParams {
  hostId: string;
  mode: Extract<ConversationMode, 'quick' | 'side-chat'>;
  sourceId: string;
  machine: string | null;
  pageLimit?: number;
}

function makeTranscriptScopeKey(params: TranscriptStoreParams): string {
  return JSON.stringify([
    params.hostId || 'local',
    params.mode,
    params.machine || '',
    params.sourceId,
  ]);
}

function extractMinNumericOffset(items: unknown[]): number | null {
  let min: number | null = null;
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const off = (raw as Record<string, unknown>).offset;
    const num =
      typeof off === 'number' && Number.isFinite(off)
        ? off
        : typeof off === 'string' && /^\d+$/.test(off.trim())
          ? Number(off.trim())
          : null;
    if (num !== null && (min === null || num < min)) {
      min = num;
    }
  }
  return min;
}

export class TranscriptConversationStore {
  readonly scopeKey: string;
  readonly hostId: string;
  readonly mode: Extract<ConversationMode, 'quick' | 'side-chat'>;
  readonly sourceId: string;
  readonly machine: string | null;
  readonly pageLimit: number;

  private listeners = new Set<() => void>();
  private snap: TranscriptSessionSnapshot;
  private inflight: Promise<QuickSessionTurnsResponse | null> | null = null;
  private pendingRefresh = false;
  private loadingEarlierInflight = false;
  private reqSeq = 0;
  private hostEpoch = tauriBridge.getActiveHostEpoch?.();
  private onFailedReconciledListeners = new Set<(prompt: OptimisticQuickPrompt) => void>();
  private displayOpts: TranscriptDisplayOptions = {};

  constructor(params: TranscriptStoreParams) {
    this.scopeKey = makeTranscriptScopeKey(params);
    this.hostId = params.hostId || 'local';
    this.mode = params.mode;
    this.sourceId = params.sourceId;
    this.machine = params.machine || null;
    this.pageLimit = params.pageLimit ?? (params.mode === 'side-chat' ? 80 : 120);
    this.snap = {
      scopeKey: this.scopeKey,
      turnsRes: null,
      loadingInitial: false,
      loadingEarlier: false,
      earlierLoadedCount: 0,
      hasEarlier: false,
      fromOffset: null,
      error: null,
      optimisticPrompts: [],
      lastFailedPrompt: null,
      failedError: null,
      expandedTools: {},
      answeredQuestions: {},
      lastFetchedAt: 0,
      generation: 0,
    };
  }

  getSnapshot = (): TranscriptSessionSnapshot => this.snap;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  onFailedPromptReconciled(cb: (prompt: OptimisticQuickPrompt) => void): () => void {
    this.onFailedReconciledListeners.add(cb);
    return () => {
      this.onFailedReconciledListeners.delete(cb);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private setSnap(patch: Partial<TranscriptSessionSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    this.emit();
  }

  private isHostCurrent(): boolean {
    return tauriBridge.getActiveHostEpoch?.() === this.hostEpoch;
  }

  addOptimisticPrompt(prompt: OptimisticQuickPrompt): void {
    const next = [...this.snap.optimisticPrompts.filter((p) => p.msgId !== prompt.msgId), prompt];
    this.setSnap({ optimisticPrompts: next });
  }

  removeOptimisticPrompt(msgId: string): void {
    const next = this.snap.optimisticPrompts.filter((p) => p.msgId !== msgId);
    if (next.length !== this.snap.optimisticPrompts.length) {
      this.setSnap({ optimisticPrompts: next });
    }
  }

  setDisplayOptions(opts: TranscriptDisplayOptions): void {
    this.displayOpts = {
      ...(opts.lang !== undefined ? { lang: opts.lang } : {}),
      ...(opts.clockOffsetMs !== undefined ? { clockOffsetMs: opts.clockOffsetMs } : {}),
    };
  }

  private resolveDisplayOptions(opts?: TranscriptDisplayOptions): TranscriptDisplayOptions {
    if (!opts) return this.displayOpts;
    return {
      lang: opts.lang ?? this.displayOpts.lang,
      clockOffsetMs: opts.clockOffsetMs ?? this.displayOpts.clockOffsetMs,
    };
  }

  private notifyFailedReconciled(prompt: OptimisticQuickPrompt): void {
    for (const cb of this.onFailedReconciledListeners) {
      try {
        cb(prompt);
      } catch {
        // ignore listener errors
      }
    }
  }

  /**
   * Mark a previously optimistic prompt as failed.
   * Returns `true` if the prompt has ALREADY landed in the latest `turnsRes` (e.g. a
   * concurrent poll succeeded before a flaky send timed out), in which case failed state
   * is cleared immediately and reconciled listeners are notified.
   */
  markPromptFailed(
    prompt: OptimisticQuickPrompt,
    errorMessage: string,
    opts?: TranscriptDisplayOptions,
  ): boolean {
    const nextOpt = this.snap.optimisticPrompts.filter((p) => p.msgId !== prompt.msgId);
    const displayOpts = this.resolveDisplayOptions(opts);
    if (this.snap.turnsRes && isQuickPromptInTurns(this.snap.turnsRes, prompt, displayOpts)) {
      this.setSnap({
        optimisticPrompts: nextOpt,
        lastFailedPrompt: null,
        failedError: null,
      });
      this.notifyFailedReconciled(prompt);
      return true;
    }
    this.setSnap({
      optimisticPrompts: nextOpt,
      lastFailedPrompt: prompt,
      failedError: errorMessage,
    });
    return false;
  }

  /**
   * Re-evaluate `lastFailedPrompt` against the cached `turnsRes` using current display
   * options (e.g. after `clockOffsetMs` or `lang` updates). Returns `true` if reconciled.
   */
  reconcileFailedPrompt(opts?: TranscriptDisplayOptions): boolean {
    if (opts) this.setDisplayOptions(opts);
    const failed = this.snap.lastFailedPrompt;
    if (!failed || !this.snap.turnsRes) return false;
    if (!isQuickPromptInTurns(this.snap.turnsRes, failed, this.displayOpts)) {
      return false;
    }
    this.setSnap({ lastFailedPrompt: null, failedError: null });
    this.notifyFailedReconciled(failed);
    return true;
  }

  clearFailedPrompt(): void {
    if (this.snap.lastFailedPrompt !== null || this.snap.failedError !== null) {
      this.setSnap({ lastFailedPrompt: null, failedError: null });
    }
  }

  setFailedError(errorMessage: string | null): void {
    if (this.snap.failedError !== errorMessage) {
      this.setSnap({ failedError: errorMessage });
    }
  }

  setExpandedTool(key: string, expanded: boolean): void {
    if (Boolean(this.snap.expandedTools[key]) === expanded) return;
    this.setSnap({
      expandedTools: { ...this.snap.expandedTools, [key]: expanded },
    });
  }

  toggleExpandedTool(key: string): void {
    this.setExpandedTool(key, !this.snap.expandedTools[key]);
  }

  setAnsweredQuestion(key: string, summary: string): void {
    if (this.snap.answeredQuestions[key] === summary) return;
    this.setSnap({
      answeredQuestions: { ...this.snap.answeredQuestions, [key]: summary },
    });
  }

  hasPendingWork(): boolean {
    return (
      this.snap.optimisticPrompts.length > 0 ||
      this.snap.lastFailedPrompt !== null ||
      Boolean(this.snap.turnsRes?.prompts_pending?.length)
    );
  }

  async refresh(
    opts: {
      silent?: boolean;
      force?: boolean;
      lang?: Lang | string;
      clockOffsetMs?: number;
    } = {},
  ): Promise<QuickSessionTurnsResponse | null> {
    const silent = Boolean(opts.silent);
    if (!this.sourceId) return null;

    if (this.inflight) {
      if (silent && !opts.force) {
        this.pendingRefresh = true;
        return this.inflight;
      }
      if (!opts.force) {
        this.pendingRefresh = true;
        return this.inflight;
      }
    }

    const seq = ++this.reqSeq;
    const expectedEpoch = this.hostEpoch;
    if (!silent && !this.snap.turnsRes) {
      this.setSnap({ loadingInitial: true, error: null });
    }

    let run: Promise<QuickSessionTurnsResponse | null> | null = null;
    run = (async (): Promise<QuickSessionTurnsResponse | null> => {
      try {
        const res = await tauriBridge.pmQuickQuery<QuickSessionTurnsResponse>(
          'session',
          [this.sourceId, '--limit', String(this.pageLimit)],
          this.machine,
        );
        if (seq !== this.reqSeq || tauriBridge.getActiveHostEpoch?.() !== expectedEpoch) {
          return null;
        }
        const incomingItems = Array.isArray(res?.items) ? res.items : [];
        const prevItems = Array.isArray(this.snap.turnsRes?.items) ? this.snap.turnsRes.items : [];
        const mergedItems =
          this.snap.earlierLoadedCount > 0 && prevItems.length > 0
            ? mergeEarlierAndTailSessionItems(prevItems, incomingItems)
            : incomingItems;

        const mergedRes: QuickSessionTurnsResponse = {
          ...(res ?? {}),
          items: mergedItems,
        };

        const rawFrom =
          typeof res?.from === 'number' && Number.isFinite(res.from)
            ? res.from
            : extractMinNumericOffset(mergedItems);
        const preservedFrom =
          this.snap.earlierLoadedCount > 0 && this.snap.fromOffset !== null
            ? Math.min(this.snap.fromOffset, rawFrom ?? this.snap.fromOffset)
            : rawFrom;
        const hasEarlier =
          this.snap.earlierLoadedCount > 0
            ? this.snap.hasEarlier
            : Boolean(res?.earlier ?? res?.more) && preservedFrom !== null && preservedFrom > 0;

        const displayOpts = this.resolveDisplayOptions(opts);
        const prunedOpt = pruneReconciledOptimisticPrompts(
          mergedRes,
          this.snap.optimisticPrompts,
          displayOpts,
        );

        // #809 failed-send dedup: if a previously failed prompt has landed in transcript
        // or server prompts_pending, clear the failed state and notify listeners.
        let nextFailedPrompt = this.snap.lastFailedPrompt;
        let nextFailedError = this.snap.failedError;
        let reconciledPrompt: OptimisticQuickPrompt | null = null;
        if (nextFailedPrompt && isQuickPromptInTurns(mergedRes, nextFailedPrompt, displayOpts)) {
          reconciledPrompt = nextFailedPrompt;
          nextFailedPrompt = null;
          nextFailedError = null;
        }

        this.setSnap({
          turnsRes: mergedRes,
          loadingInitial: false,
          error: null,
          hasEarlier,
          fromOffset: preservedFrom,
          optimisticPrompts: prunedOpt,
          lastFailedPrompt: nextFailedPrompt,
          failedError: nextFailedError,
          lastFetchedAt: Date.now(),
        });

        if (reconciledPrompt) {
          this.notifyFailedReconciled(reconciledPrompt);
        }

        return mergedRes;
      } catch (err) {
        if (seq !== this.reqSeq || tauriBridge.getActiveHostEpoch?.() !== expectedEpoch) {
          return null;
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.setSnap({
          loadingInitial: false,
          ...(!silent || !this.snap.turnsRes ? { error: msg } : {}),
        });
        return null;
      } finally {
        if (this.inflight === run) {
          this.inflight = null;
        }
        if (this.pendingRefresh && this.isHostCurrent()) {
          this.pendingRefresh = false;
          void this.refresh({ silent: true });
        }
      }
    })();

    this.inflight = run;
    return run;
  }

  async loadEarlier(): Promise<boolean> {
    if (
      this.loadingEarlierInflight ||
      !this.sourceId ||
      !this.snap.hasEarlier ||
      this.snap.fromOffset === null ||
      this.snap.fromOffset <= 0
    ) {
      return false;
    }

    this.loadingEarlierInflight = true;
    const expectedEpoch = this.hostEpoch;
    const expectedGen = this.snap.generation;
    const beforeOffset = this.snap.fromOffset;
    this.setSnap({ loadingEarlier: true });

    try {
      const res = await tauriBridge.pmQuickQuery<QuickSessionTurnsResponse>(
        'session',
        [this.sourceId, '--before', String(beforeOffset), '--limit', String(this.pageLimit)],
        this.machine,
      );
      if (tauriBridge.getActiveHostEpoch?.() !== expectedEpoch || this.snap.generation !== expectedGen) {
        return false;
      }
      const olderItems = Array.isArray(res?.items) ? res.items : [];
      const currentItems = Array.isArray(this.snap.turnsRes?.items) ? this.snap.turnsRes.items : [];
      const mergedItems = mergeEarlierAndTailSessionItems(olderItems, currentItems);

      const nextFrom =
        typeof res?.from === 'number' && Number.isFinite(res.from)
          ? res.from
          : extractMinNumericOffset(olderItems);
      const effectiveFrom =
        nextFrom !== null && nextFrom < beforeOffset ? nextFrom : beforeOffset;
      const hasEarlier =
        Boolean(res?.earlier ?? res?.more) &&
        olderItems.length > 0 &&
        effectiveFrom > 0 &&
        effectiveFrom < beforeOffset;

      const mergedRes: QuickSessionTurnsResponse = {
        ...(this.snap.turnsRes ?? res ?? {}),
        items: mergedItems,
      };

      this.setSnap({
        turnsRes: mergedRes,
        loadingEarlier: false,
        earlierLoadedCount: this.snap.earlierLoadedCount + 1,
        hasEarlier,
        fromOffset: effectiveFrom,
      });
      return olderItems.length > 0;
    } catch {
      if (tauriBridge.getActiveHostEpoch?.() === expectedEpoch) {
        this.setSnap({ loadingEarlier: false });
      }
      return false;
    } finally {
      this.loadingEarlierInflight = false;
    }
  }
}

const MAX_TRANSCRIPT_CACHE = 32;

export class TranscriptConversationCache {
  private entries = new Map<string, TranscriptConversationStore>();
  private currentKey: string | null = null;

  get(params: TranscriptStoreParams): TranscriptConversationStore {
    const key = makeTranscriptScopeKey(params);
    let store = this.entries.get(key);
    if (!store) {
      store = new TranscriptConversationStore(params);
      this.entries.set(key, store);
      this.evictIfNeeded();
    } else {
      // Refresh LRU recency
      this.entries.delete(key);
      this.entries.set(key, store);
    }
    this.currentKey = key;
    return store;
  }

  peek(params: TranscriptStoreParams): TranscriptConversationStore | undefined {
    return this.entries.get(makeTranscriptScopeKey(params));
  }

  deleteBySession(sourceId: string): void {
    for (const [key, store] of this.entries.entries()) {
      if (store.sourceId === sourceId) {
        this.entries.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
    this.currentKey = null;
  }

  private evictIfNeeded(): void {
    if (this.entries.size <= MAX_TRANSCRIPT_CACHE) return;
    for (const [key, store] of this.entries.entries()) {
      if (this.entries.size <= MAX_TRANSCRIPT_CACHE) break;
      if (key === this.currentKey) continue;
      if (store.hasPendingWork()) continue;
      this.entries.delete(key);
    }
  }
}

export const transcriptConversations = new TranscriptConversationCache();

export function clearTranscriptConversationCache(): void {
  transcriptConversations.clear();
}

const EMPTY_SNAPSHOT: TranscriptSessionSnapshot = {
  scopeKey: '',
  turnsRes: null,
  loadingInitial: false,
  loadingEarlier: false,
  earlierLoadedCount: 0,
  hasEarlier: false,
  fromOffset: null,
  error: null,
  optimisticPrompts: [],
  lastFailedPrompt: null,
  failedError: null,
  expandedTools: {},
  answeredQuestions: {},
  lastFetchedAt: 0,
  generation: 0,
};

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_GET_SNAPSHOT = () => EMPTY_SNAPSHOT;

export interface UseTranscriptConversationOptions {
  hostId: string;
  mode: Extract<ConversationMode, 'quick' | 'side-chat'>;
  sourceId: string | null | undefined;
  machine: string | null | undefined;
  pageLimit?: number;
  enabled?: boolean;
  /** Display options forwarded to #809 optimistic/failed prompt reconciliation. */
  lang?: Lang | string;
  clockOffsetMs?: number;
  /** Fine-grained event ticks that trigger silent revalidation. */
  quickLedgerTick?: number;
  remoteTick?: number;
  sessionChangedTick?: number;
  /** Whether active fallback polling (2500ms visibility-aware) should run. */
  shouldPoll?: boolean;
  pollIntervalMs?: number;
  onFailedPromptReconciled?: (prompt: OptimisticQuickPrompt) => void;
}

export function useTranscriptConversation(opts: UseTranscriptConversationOptions): {
  store: TranscriptConversationStore | null;
  snapshot: TranscriptSessionSnapshot;
} {
  const activeSourceId = opts.enabled === false ? '' : String(opts.sourceId ?? '').trim();
  const machine = opts.machine || null;
  const store = activeSourceId
    ? transcriptConversations.get({
        hostId: opts.hostId || 'local',
        mode: opts.mode,
        sourceId: activeSourceId,
        machine,
        pageLimit: opts.pageLimit,
      })
    : null;

  // Keep store display options in sync before effects run so every refresh uses the
  // exact lang and remote clockOffsetMs for #809 dedup & optimistic pruning.
  if (store) {
    store.setDisplayOptions({
      lang: opts.lang,
      clockOffsetMs: opts.clockOffsetMs,
    });
  }

  const snapshot = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    store ? store.getSnapshot : EMPTY_GET_SNAPSHOT,
    store ? store.getSnapshot : EMPTY_GET_SNAPSHOT,
  );

  // Subscribe to #809 failed-send reconciliation notifications via a stable ref so
  // callback updates never create a subscription gap.
  const reconciledCbRef = useRef(opts.onFailedPromptReconciled);
  reconciledCbRef.current = opts.onFailedPromptReconciled;
  useEffect(() => {
    if (!store) return;
    return store.onFailedPromptReconciled((prompt) => {
      reconciledCbRef.current?.(prompt);
    });
  }, [store]);

  // Re-evaluate any pending failed prompt whenever lang or clockOffsetMs changes
  useEffect(() => {
    if (!store) return;
    store.reconcileFailedPrompt({
      lang: opts.lang,
      clockOffsetMs: opts.clockOffsetMs,
    });
  }, [store, opts.lang, opts.clockOffsetMs]);

  // Initial fetch on store/scope change
  useEffect(() => {
    if (!store) return;
    void store.refresh({ silent: Boolean(store.getSnapshot().turnsRes) });
  }, [store]);

  // Scoped event-driven silent refresh (local quick ledger / remote tick / WS session changed)
  const eventTick = machine
    ? (opts.remoteTick ?? 0) + (opts.sessionChangedTick ?? 0)
    : (opts.quickLedgerTick ?? 0) + (opts.sessionChangedTick ?? 0);
  useEffect(() => {
    if (!store || eventTick === 0) return;
    void store.refresh({ silent: true });
  }, [store, eventTick]);

  // Visibility-aware fallback polling (for older Gateways without SessionChanged)
  const shouldPoll = Boolean(opts.shouldPoll);
  const pollIntervalMs = opts.pollIntervalMs ?? 2500;
  useEffect(() => {
    if (!store || !shouldPoll) return;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void store.refresh({ silent: true });
    }, pollIntervalMs);
    const onVis = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void store.refresh({ silent: true });
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVis);
    }
    return () => {
      window.clearInterval(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVis);
      }
    };
  }, [store, shouldPoll, pollIntervalMs]);

  return { store, snapshot };
}
