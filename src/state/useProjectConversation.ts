import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { LedgerEvent, PmRecord, TaskRecord } from '../bridge/types';
import {
  eventTimeUtcMs,
  extractPmReplyCursorFromEvents,
  extractPmReplyCursorFromTurn2,
  foldReviews,
  isEmptyPmReplyCursor,
  machineClockOffsetMs,
  mergePmReplyCursors,
  parseConversation,
} from '../domain';
import { useApp } from './AppContext';

function normalizeMachineEvents(
  rawEvents: LedgerEvent[],
  pm: PmRecord,
  projectTasks: TaskRecord[],
  clockOffsetMs: number,
): LedgerEvent[] {
  const machine = String(pm.machine ?? '').trim();
  const parsed = parseConversation(rawEvents, 0);
  if (!parsed.length) return [];

  const reviewToParent = new Map<string, string>();
  for (const tk of foldReviews(projectTasks)) {
    if (tk.review?.id) {
      reviewToParent.set(tk.review.id, tk.id);
      if (tk.review.sourceId && tk.sourceId) {
        reviewToParent.set(tk.review.sourceId, tk.sourceId);
      }
    }
  }

  const ns = (val?: string | null) => {
    const s = String(val ?? '').trim();
    if (!s) return '';
    if (!machine || s.startsWith(`${machine}/`)) return s;
    return `${machine}/${s}`;
  };

  return parsed.map((ev) => {
    const rawTask = String(ev.task ?? '').trim();
    const isRev = Boolean(rawTask && reviewToParent.has(rawTask));
    const parentTask = rawTask ? reviewToParent.get(rawTask) || rawTask : '';
    const evMs = eventTimeUtcMs(ev, clockOffsetMs);
    return {
      ...ev,
      ...(isRev
        ? {
            status: '',
            review: ev.status && ev.status !== 'in_progress' ? 'reviewed' : 'review',
            text: String(ev.text ?? '').replace(/^status=\w+;?\s*/, ''),
          }
        : {}),
      ...(machine ? { machine } : {}),
      pm: ev.pm ? ns(ev.pm) : pm.name,
      task: parentTask ? ns(parentTask) : '',
      ...(evMs > 0 ? { at_ms: evMs } : {}),
    };
  });
}

export function useProjectConversation(projectSlug: string) {
  const {
    activePm: pm,
    projectChats,
    mergedState,
    remoteStates,
    projectLedgerTick,
    remoteTick,
    activeViewingProjectKey,
    markProjectRead,
  } = useApp();
  const machine = pm?.machine || null;
  const ledgerHome = machine ? remoteStates[machine]?.home : mergedState.home;
  const chat = useMemo(() => projectChats.get(projectSlug, machine, ledgerHome),
    [projectChats, projectSlug, machine, ledgerHome]);
  const windowState = useSyncExternalStore(chat.subscribe, chat.getSnapshot);
  const liveTurnMeta = useMemo(() => ({ turn: windowState.turn, turn2: windowState.turn2 }),
    [windowState.turn, windowState.turn2]);
  const clockOffsetMs = windowState.clockOffsetMs || machineClockOffsetMs(mergedState, machine);
  const projectTasks = useMemo(() => {
    if (!pm) return [];
    return mergedState.tasks.filter((tk) => tk.pm === pm.name);
  }, [mergedState.tasks, pm]);

  const fallbackEvents = useMemo(() => {
    if (!pm) return [];
    return mergedState.events.filter((ev) => {
      if (ev.pm) return ev.pm === pm.name;
      return !pm.machine && mergedState.pms.length === 1;
    });
  }, [mergedState.events, mergedState.pms.length, pm]);

  // The remote state poll already signals remote changes. Local filesystem
  // notifications must not launch hc exec for an unrelated machine.
  const tick = machine ? remoteTick : projectLedgerTick;
  const localRefreshTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    window.clearTimeout(localRefreshTimer.current);
    localRefreshTimer.current = undefined;
  }, [chat]);
  useEffect(() => {
    if (!projectSlug) return;
    const timer = window.setInterval(chat.revalidateIfNeeded, 15_000);
    return () => window.clearInterval(timer);
  }, [chat, projectSlug]);
  const lastRead = useRef<{ chat: typeof chat; tick: number } | null>(null);
  useEffect(() => {
    if (!projectSlug) {
      lastRead.current = null;
      return;
    }
    const changed = lastRead.current?.chat === chat && lastRead.current.tick !== tick;
    lastRead.current = { chat, tick };
    if (!machine && changed) {
      // Batch local watcher notifications without postponing reads during a long burst.
      localRefreshTimer.current ??= window.setTimeout(() => {
        localRefreshTimer.current = undefined;
        void chat.refresh(lastRead.current?.tick);
      }, 250);
    } else {
      void chat.refresh(tick, !changed);
    }
  }, [chat, tick, projectSlug, machine]);

  const combinedEvents = useMemo(() => {
    if (!pm || !windowState.events?.length) return fallbackEvents;
    return normalizeMachineEvents(windowState.events, pm, projectTasks, clockOffsetMs);
  }, [windowState.events, pm, projectTasks, clockOffsetMs, fallbackEvents]);

  useEffect(() => {
    if (!pm?.name || activeViewingProjectKey !== pm.name) return;
    const fromConv = extractPmReplyCursorFromEvents(combinedEvents, pm.name, clockOffsetMs, {
      assumeSameProject: true,
    });
    const fromTurn2 = extractPmReplyCursorFromTurn2(liveTurnMeta.turn2);
    const merged = mergePmReplyCursors(fromConv, fromTurn2);
    if (!isEmptyPmReplyCursor(merged)) {
      markProjectRead(pm.name, merged);
    }
  }, [pm?.name, activeViewingProjectKey, combinedEvents, clockOffsetMs, liveTurnMeta.turn2, markProjectRead]);

  return { chat, windowState, liveTurnMeta, clockOffsetMs, projectTasks, combinedEvents,
    latestEventsReady: lastRead.current?.chat === chat && windowState.latestEventsReady };
}
