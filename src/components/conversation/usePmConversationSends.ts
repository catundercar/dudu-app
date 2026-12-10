import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ProjectChat, ReplyCursor, ReplyWait, TurnPosition } from '../../state/projectChat';
import type { HcTerminal, LedgerEvent, PmRecord } from '../../bridge/types';
import {
  eventTimeUtcMs, hasConsumptionReceipt, legacyEchoKeys, pmDeliveryStage, reconcilePendingSends, terminalRawStatus,
  type PmMailItem as MailItem, type PmDeliveryStage,
  type Lang, type LiveStatus, type PendingMessage, type ReconcileResult,
} from '../../domain';

export const REPLY_IDLE_GRACE_MS = 10 * 60_000;

interface PmPoll {
  working: boolean;
  turn: TurnPosition;
  clockOffsetMs: number;
  replies: ReplyCursor;
  hasInbox: boolean;
  pickedUp: ReadonlySet<string>;
  matches: ReturnType<typeof matchLedgerReplies>;
  keepProvisional: boolean;
  legacyKeys: ReadonlyMap<LedgerEvent, string>;
}

function hasMessageId(event?: LedgerEvent) {
  return Boolean(event?.msg_id || event?.client_msg_id || (Array.isArray(event?.msg_ids) && event.msg_ids.length));
}

function isNewTurn(closed: TurnPosition, current: TurnPosition, sawIdle?: boolean) {
  if (closed.session && current.session && closed.session !== current.session) return true;
  if (closed.address && current.address && closed.address !== current.address) return true;
  if (closed.pmSeq || current.pmSeq) return closed.pmSeq > 0 && current.pmSeq > closed.pmSeq;
  if (closed.terminalTurn && current.terminalTurn) return current.terminalTurn > closed.terminalTurn;
  return Boolean(sawIdle);
}

function isReply(event: LedgerEvent) {
  return (event.type ?? event.kind) === 'pm' && !event.notice && event.after !== 'deliver' && Boolean(event.text?.trim());
}

function indexReplies(events: LedgerEvent[]) {
  const tagged = new Set<string>();
  const untaggedSeqs = new Set<number>();
  for (const event of events) {
    if (!isReply(event)) continue;
    if (event.reply_to || hasMessageId(event)) {
      const ids = event.reply_to ? [event.reply_to] : [event.msg_id, event.client_msg_id,
        ...(Array.isArray(event.msg_ids) ? event.msg_ids : [])];
      for (const id of ids) if (typeof id === 'string') tagged.add(id);
    } else if (event.seq != null && Number.isSafeInteger(Number(event.seq))) {
      untaggedSeqs.add(Number(event.seq));
    }
  }
  return { tagged, untaggedSeqs };
}

function matchLedgerReplies(
  waits: ReplyWait[], echoes: Map<string, LedgerEvent>, { tagged, untaggedSeqs }: ReturnType<typeof indexReplies>,
  previousSeqs?: ReadonlySet<number>,
) {
  const seenSeqs = new Set(previousSeqs);
  const available = new Set([...seenSeqs, ...untaggedSeqs]);

  // Rematch provisional answers after reserving every explicitly addressed send.
  // Sends coalesced into one user row share one position in the reply queue.
  const groups = new Map<number, string[]>();
  for (const wait of waits) {
    if (wait.orderedReplySeq !== undefined) available.add(wait.orderedReplySeq);
    if (tagged.has(wait.id) ||
        (wait.outcome === 'answered' && wait.orderedReplySeq === undefined && !wait.inferredFromLegacyEcho)) continue;
    const echo = echoes.get(wait.id) ?? wait.echo;
    const seq = Number(echo?.seq);
    if (echo?.seq == null || !Number.isSafeInteger(seq)) continue;
    const group = groups.get(seq);
    if (group) group.push(wait.id);
    else groups.set(seq, [wait.id]);
  }
  const ordered = new Map<string, number>();
  const queue = [...groups.entries()].sort(([a], [b]) => a - b);
  let head = 0;
  for (const seq of [...available].sort((a, b) => a - b)) {
    if (head === queue.length) break;
    const [echoSeq, ids] = queue[head];
    if (seq <= echoSeq) continue;
    for (const id of ids) ordered.set(id, seq);
    seenSeqs.add(seq);
    head++;
  }
  return { tagged, ordered, seenSeqs };
}

function matchesLegacyOrder(wait: ReplyWait, events: LedgerEvent[], offset: number, seenSeqs: ReadonlySet<number>) {
  const echo = wait.echo;
  const echoAt = eventTimeUtcMs(echo, offset) || wait.sentAt;
  // An events window can advance past the user row before the reply arrives.
  let afterEcho = Number(events[0]?.seq) > Number(echo?.seq);
  let echoIndex = echo ? events.indexOf(echo) : -1;
  if (echo && echoIndex < 0) {
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index];
      if ((event.type ?? event.kind) !== 'user') continue;
      const matches = echo.seq != null ? event.seq === echo.seq
        : echo.msg_id ? event.msg_id === echo.msg_id
        : event.text === echo.text && eventTimeUtcMs(event, offset) === eventTimeUtcMs(echo, offset);
      if (matches) {
        echoIndex = index;
        break;
      }
    }
  }
  for (const [index, event] of events.entries()) {
    const kind = event.type ?? event.kind;
    if (index === echoIndex) afterEcho = true;
    if (kind === 'agent' && !event.wake) afterEcho = false;
    if (!afterEcho || !isReply(event) || event.reply_to || hasMessageId(event)) continue;
    if (echo?.seq != null && event.seq != null) continue;
    const seq = Number(event.seq);
    if (seenSeqs.has(seq)) continue;
    const at = eventTimeUtcMs(event, offset);
    if (at > 0 && at < echoAt) continue;
    const consumed = wait.consumedMs ?? 0;
    if (consumed && at && at < consumed) continue;
    // A delayed receipt without a consumption time cannot claim a reply already seen in the queue.
    const before = wait.beforeConsumption;
    if (before && !(consumed && at > consumed)) {
      const seenWhileQueued = seq > 0 ? seq <= before.seq : !at || at <= before.at;
      if (seenWhileQueued) continue;
    }
    return true;
  }
  return false;
}

function advanceWait(
  wait: ReplyWait, result: ReconcileResult, events: LedgerEvent[], mail: MailItem | undefined,
  snapshot: PmPoll,
): ReplyWait | undefined {
  const { working, turn, clockOffsetMs, matches, keepProvisional } = snapshot;
  const echo = result.echoes.get(wait.id);
  let next = echo ? { ...wait, echo, legacyEchoKey: snapshot.legacyKeys.get(echo) } : wait;
  const unread = mail?.state === 'accepted' || mail?.state === 'typed';
  const read = hasConsumptionReceipt(mail);
  if (!next.pickedUp && snapshot.pickedUp.has(wait.id)) {
    next = { ...next, pickedUp: true };
  }
  const consumedMs = Math.max(mail?.consumed_ms || 0, next.consumedMs || 0);
  if (read && consumedMs !== next.consumedMs) {
    next = { ...next, consumedMs };
  }
  // A queue acknowledgment or mailbox echo proves enqueue only. Older direct sends log input on delivery.
  const mailboxEcho = next.serverQueued || next.beforeConsumption !== undefined || next.echo?.source === 'ui' ||
    (hasMessageId(next.echo) && snapshot.hasInbox);
  const waitingForConsumption = unread || (mailboxEcho && next.consumedMs === undefined);
  const stage = mail && pmDeliveryStage(mail);
  if (stage && stage !== next.deliveryStage && next.deliveryStage !== 'pmRead') {
    next = { ...next, deliveryStage: stage };
  }
  const before = next.beforeConsumption;
  if (waitingForConsumption && (!before || snapshot.replies.seq > before.seq || snapshot.replies.at > before.at)) {
    next = { ...next, beforeConsumption: {
      seq: Math.max(before?.seq ?? 0, snapshot.replies.seq),
      at: Math.max(before?.at ?? 0, snapshot.replies.at),
    } };
  }

  let outcome = next.outcome;
  const mailFailed = ['failed', 'expired', 'superseded'].includes(mail?.state ?? '');
  const confirmedByServer = Boolean(
    next.echo ||
    (mail && !mailFailed && mail.state !== 'endpoint_gone' && mail.reason !== 'endpoint_gone') ||
    result.confirmed.some(c => c.clientMsgId === next.id),
  );
  if (next.sendFailed && confirmedByServer && !mailFailed) {
    next = { ...next, sendFailed: false };
    if (outcome === 'pmReplyFailed') {
      outcome = undefined;
      next = { ...next, outcome: undefined, closedTurn: undefined };
    }
  }
  const deliveryKnown = next.serverQueued !== undefined || next.consumedMs !== undefined;
  const allowLegacyOrder = deliveryKnown && !waitingForConsumption && !mailFailed && !next.sendFailed && outcome !== 'pmReplyFailed';
  const tagged = matches.tagged.has(wait.id);
  const orderedSeq = matches.ordered.get(wait.id);
  if (next.orderedReplySeq !== orderedSeq) {
    // A newly observed echo can move a provisional answer to an earlier user row.
    if (orderedSeq === undefined && !tagged) outcome = undefined;
    next = { ...next, orderedReplySeq: orderedSeq };
  }
  if (tagged || orderedSeq !== undefined) {
    outcome = 'answered';
    if (next.inferredFromLegacyEcho) next = { ...next, inferredFromLegacyEcho: false };
  } else if ((outcome !== 'answered' || next.inferredFromLegacyEcho) && allowLegacyOrder &&
      matchesLegacyOrder(next, events, clockOffsetMs, matches.seenSeqs)) {
    outcome = 'answered';
    const inferred = next.consumedMs === undefined;
    if (inferred !== Boolean(next.inferredFromLegacyEcho)) next = { ...next, inferredFromLegacyEcho: inferred };
  } else if (next.inferredFromLegacyEcho && waitingForConsumption) {
    // A delayed mailbox row supersedes a legacy ordering inference.
    return { ...next, outcome: undefined, closedTurn: undefined, inferredFromLegacyEcho: false };
  } else if (!outcome) {
    // A missing receipt remains unconfirmed on the message bubble.
    const failed = result.pending.some(p => p.clientMsgId === next.id && p.status === 'failed' && !p.timedOut);
    if (next.sendFailed || failed || mailFailed) outcome = 'pmReplyFailed';
  }
  if (!outcome) return next.outcome ? { ...next, outcome, closedTurn: undefined } : next;
  if (outcome !== wait.outcome) return { ...next, outcome, closedTurn: turn, sawIdle: !working };
  if ((outcome === 'answered' || next.dismissed) && next.closedTurn && working && isNewTurn(next.closedTurn, turn, next.sawIdle)) {
    if (!keepProvisional || next.orderedReplySeq === undefined) return undefined;
  }
  if (next.closedTurn && !next.closedTurn.pmSeq && turn.pmSeq) return { ...next, closedTurn: turn };
  if (!working && !next.sawIdle) return { ...next, sawIdle: true };
  return next;
}

function mailFor(inbox: MailItem[] | undefined, id: string) {
  return Array.isArray(inbox) ? inbox.find(item =>
    item && (!item.kind || item.kind === 'user') && (item.id ?? item.msg_id ?? item.client_msg_id) === id,
  ) : undefined;
}

export function usePmConversationSends(
  chat: ProjectChat, pm: PmRecord | null | undefined, term: HcTerminal | undefined, events: LedgerEvent[],
  liveStatus: LiveStatus, working: boolean, lang: Lang, clockOffsetMs: number,
  onSettled?: (settled: PendingMessage[]) => void,
) {
  const { pending, waits, grace } = chat.getSnapshot().sends;
  const { updateSends } = chat;
  const turn2 = pm?.turn2 as {
    inbox?: MailItem[];
    turn?: { seq?: number; phase?: string; health?: string; last_progress_ms?: number };
  } | undefined;
  const turn = pm?.turn as {
    turn_seq?: number; phase?: string; health?: string; last_activity_ms?: number;
  } | undefined;
  const seq = turn2?.turn?.seq || turn?.turn_seq || 0;
  const position = useMemo<TurnPosition>(() => ({
    session: pm?.session, address: term?.address, pmSeq: seq, terminalTurn: term?.turn || 0,
  }), [pm?.session, term?.address, seq, term?.turn]);
  const phaseV2 = turn2?.turn?.phase;
  const phase = phaseV2 || turn?.phase || '';
  const rawState = terminalRawStatus(term).state;
  const activePhase = ['working', 'generating', 'tool', 'waiting_upstream'].includes(phase);
  // The legacy projection can report working and synthesize activity timestamps
  // for a submitted v2 turn. Only direct terminal work takes precedence over v2.
  const replyWorking = rawState === 'working' ? working
    : activePhase || (!phaseV2 && (working || pm?.status === 'working'));
  const workingIndicator = working && replyWorking;
  const progress = phaseV2 ? turn2?.turn?.last_progress_ms : turn?.last_activity_ms;
  const states = [liveStatus, rawState || pm?.status,
    turn2?.turn?.phase, turn?.phase, turn2?.turn?.health, turn?.health];
  const queuedAtPrompt = waits.some(w => !w.outcome && mailFor(turn2?.inbox, w.id)?.reason === 'blocked_prompt');
  let interruption: 'offline' | 'pmReplyFailed' | 'blocked' | undefined;
  if (term?.state === 'finished' || states.includes('offline')) interruption = 'offline';
  else if (states.includes('failed') || states.includes('error')) interruption = 'pmReplyFailed';
  else if (states.includes('blocked') || states.includes('stalled') || queuedAtPrompt) interruption = 'blocked';

  const beginSend = useCallback((entry: PendingMessage) => {
    updateSends(state => {
      const { pending: list, waits: previous } = state;
      const keepProvisional = previous.some(w => w.outcome !== 'answered');
      const retry = list.some(p => p.id === entry.id || p.clientMsgId === entry.clientMsgId);
      return { ...state,
        pending: retry
          ? list.map(p => (p.id === entry.id || p.clientMsgId === entry.clientMsgId) ? entry : p)
          : [...list, entry],
        waits: [...previous.filter(w => w.id !== entry.clientMsgId && (!w.outcome ||
          (w.outcome === 'pmReplyFailed' && !w.dismissed) || (keepProvisional && w.orderedReplySeq !== undefined))),
          { id: entry.clientMsgId, preview: entry.text.trim().slice(0, 100), sentAt: entry.sentAt }],
      };
    });
  }, [updateSends]);

  const patchSend = useCallback((id: string, patch: Partial<PendingMessage>) => {
    updateSends(state => {
      const sendFailed = patch.status === 'failed';
      const delivered = Boolean(patch.deliveredAt);
      const hasPending = state.pending.some(p => p.clientMsgId === id);
      const waits = sendFailed || delivered ? state.waits.map(w => {
        if (w.id !== id) return w;
        const alreadyDelivered = Boolean(w.echo) || w.outcome === 'answered' || w.deliveryStage === 'pmRead';
        const markSendFailed = sendFailed && hasPending && !alreadyDelivered;
        return {
          ...w,
          sendFailed: markSendFailed ? true : w.sendFailed,
          pickedUp: w.pickedUp || patch.pickedUp,
          deliveryStage: patch.deliveryStage === 'pmRead' ? 'pmRead' : w.deliveryStage ?? patch.deliveryStage,
          serverQueued: delivered ? Boolean(patch.serverQueued) : w.serverQueued,
        };
      }) : state.waits;
      return { ...state, waits,
        pending: state.pending.map(p => {
          if (p.clientMsgId !== id) return p;
          if (p.status === 'received' && delivered) {
            return { ...p, ...patch, status: 'received', queued: false, deliveryStage: 'pmRead' };
          }
          return { ...p, ...patch };
        }),
      };
    });
  }, [updateSends]);

  const dismissSend = useCallback((bubbleKey: string) => {
    updateSends(state => {
      const removed = state.pending.find(p => `pending:${p.id}` === bubbleKey);
      return { ...state,
        pending: state.pending.filter(p => p !== removed),
        waits: state.waits.filter(w => w.id !== removed?.clientMsgId),
      };
    });
  }, [updateSends]);

  const dismissFailure = useCallback((id: string) => {
    updateSends(state => {
      const waits = state.waits.map(w => w.id === id && w.outcome === 'pmReplyFailed' ? { ...w, dismissed: true } : w);
      return { ...state, waits };
    });
  }, [updateSends]);

  const replies = useMemo(() => {
    const cursor: ReplyCursor = { seq: 0, at: 0 };
    for (const event of events) {
      if ((event.type ?? event.kind) !== 'pm' || event.reply_to || hasMessageId(event)) continue;
      cursor.seq = Math.max(cursor.seq, Number(event.seq) || 0);
      cursor.at = Math.max(cursor.at, eventTimeUtcMs(event, clockOffsetMs));
    }
    return cursor;
  }, [events, clockOffsetMs]);

  const indexedReplies = useMemo(() => indexReplies(events), [events]);
  // A reply or completed mailbox entry proves pickup, even on a different
  // client. Only a consumption receipt can prove read.
  const pickedUp = useMemo(() => {
    const ids = new Set(indexedReplies.tagged);
    for (const wait of waits) if (wait.pickedUp) ids.add(wait.id);
    for (const mail of Array.isArray(turn2?.inbox) ? turn2.inbox : []) {
      const id = mail?.id ?? mail?.msg_id ?? mail?.client_msg_id;
      if (id && (!mail.kind || mail.kind === 'user') && mail.state === 'answered') ids.add(id);
    }
    return ids;
  }, [indexedReplies, waits, turn2?.inbox]);

  const legacyKeys = useMemo(() => new Map(
    Array.from(legacyEchoKeys(events), ([index, key]) => [events[index], key]),
  ), [events]);

  useEffect(() => {
    if (!pm || (!waits.length && !pending.length)) return;
    const reconcile = () => {
      const now = Date.now();
      let settledBatch: PendingMessage[] = [];
      updateSends(state => {
        if (state.waits !== waits) return state;
        const result = reconcilePendingSends(state.pending, events, { turn2 }, now, {
          pmAddress: term?.address, pmSession: pm.session, pmWorking: replyWorking,
          remote: Boolean(pm.machine), lang, clockOffsetMs, pickedUp,
        });
        settledBatch = result.settled;
        const matches = matchLedgerReplies(waits, result.echoes, indexedReplies, state.seenReplySeqs);
        const snapshot = {
          working: workingIndicator, turn: position, clockOffsetMs, replies, hasInbox: Array.isArray(turn2?.inbox),
          matches, legacyKeys, pickedUp, keepProvisional: waits.some(w => w.outcome !== 'answered'),
        };
        const next: ReplyWait[] = [];
        for (const wait of waits) {
          const updated = advanceWait(wait, result, events, mailFor(turn2?.inbox, wait.id), snapshot);
          if (updated) next.push(updated);
        }
        if (result.pending === state.pending && next.length === waits.length &&
            next.every((w, i) => w === waits[i])) return state;
        return { ...state, pending: result.pending, waits: next,
          seenReplySeqs: next.some(w => w.outcome !== 'answered') ? matches.seenSeqs : undefined,
        };
      });
      if (settledBatch.length > 0) onSettled?.(settledBatch);
    };
    reconcile();
    if (!pending.length) return;
    const timer = window.setInterval(reconcile, 2500);
    return () => window.clearInterval(timer);
  }, [updateSends, pm, term?.address, events, turn2, replyWorking, workingIndicator, position, replies, lang,
    clockOffsetMs, pending, waits, legacyKeys, indexedReplies, pickedUp, onSettled]);

  // Only the oldest unresolved send can spend its idle grace period. Snapshot
  // refreshes with unchanged values must leave that timer running.
  const head = waits.find(w => !w.outcome);
  const headMail = head && mailFor(turn2?.inbox, head.id);
  const echoed = Boolean(head?.echo);
  const eligibleId = head && !replyWorking && !interruption &&
    (head.serverQueued !== undefined || echoed || headMail) ? head.id : undefined;
  const signature = eligibleId ? JSON.stringify([eligibleId, head?.sentAt, position, phase, progress, echoed,
    head?.serverQueued, headMail?.state, headMail?.typed_ms, headMail?.consumed_ms]) : undefined;
  useEffect(() => {
    updateSends(state => state.grace?.signature === signature ? state : {
      ...state, grace: signature ? { signature, deadline: Date.now() + REPLY_IDLE_GRACE_MS } : undefined,
    });
  }, [updateSends, signature]);

  const deadline = grace?.signature === signature ? grace?.deadline : undefined;
  const delayed = deadline !== undefined && Date.now() >= deadline;
  const [, setClock] = useState(0);
  useEffect(() => {
    if (deadline === undefined || delayed) return;
    const timer = window.setTimeout(() => setClock(Date.now()), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline, delayed]);

  const failures = waits.filter(w => w.outcome === 'pmReplyFailed' && !w.dismissed);
  const notice = head || failures.length ? interruption ?? (delayed ? 'pmReplyDelayed' : undefined) : undefined;
  const endedCurrentTurn = waits.some(w => w.closedTurn && !isNewTurn(w.closedTurn, position, w.sawIdle));
  const isThinking = !interruption && !delayed && (Boolean(head) || (workingIndicator && !endedCurrentTurn));
  const waitingForReply = isThinking && !replyWorking;
  const delivery = useMemo(() => {
    const deliveryById = new Map<string, PmDeliveryStage>();
    const legacyIdsByKey = new Map<string, string[]>();
    for (const wait of waits) {
      if (wait.deliveryStage) deliveryById.set(wait.id, wait.deliveryStage);
      if (wait.legacyEchoKey) {
        const ids = legacyIdsByKey.get(wait.legacyEchoKey) ?? [];
        ids.push(wait.id);
        legacyIdsByKey.set(wait.legacyEchoKey, ids);
      }
    }
    for (const mail of Array.isArray(turn2?.inbox) ? turn2.inbox : []) {
      const id = mail?.id ?? mail?.msg_id ?? mail?.client_msg_id;
      if (!id || (mail.kind && mail.kind !== 'user')) continue;
      const stage = pmDeliveryStage(mail);
      if (stage && deliveryById.get(id) !== 'pmRead') deliveryById.set(id, stage);
    }
    let queuedCount = 0;
    for (const [id, stage] of deliveryById) {
      if (pickedUp.has(id)) {
        if (stage !== 'pmRead') deliveryById.set(id, 'pmDelivered');
        continue;
      }
      if (stage === 'queued' || stage === 'pmWaitingPickup') queuedCount++;
      if ((replyWorking || liveStatus === 'blocked') && (stage === 'queued' || stage === 'pmDelivered')) {
        deliveryById.set(id, 'pmWaitingPickup');
      }
    }
    return { deliveryById, legacyIdsByKey, queuedCount };
  }, [waits, turn2?.inbox, replyWorking, liveStatus, pickedUp]);
  return { ...delivery, pending, beginSend, patchSend, dismissSend, isThinking, waitingForReply, notice, failures, dismissFailure };
}
