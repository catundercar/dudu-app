import type { LedgerEvent, PmRecord } from '../bridge/types';
import { isSeatReloadNoticeEvent } from './conversation';
import { eventTimeUtcMs } from './i18n';

export const PM_UNREAD_STORAGE_KEY = 'dudu.pmReplyReadCursors.v1';
const MAX_STORED_ENTRIES = 256;
const JOURNAL_REPLY_KEY_RE = /^j:[^:]+:(\d+):reply$/;

export interface PmReplyCursor {
  eventAtMs: number;
  eventKey: string;
  eventSeq: number;
  journalSeq: number;
  journalAtMs: number;
  turnSeq: number;
  turnEndedMs: number;
  turnId: string;
}

export interface StoredPmReplyCursor extends PmReplyCursor {
  updatedAt: number;
}

export const EMPTY_PM_REPLY_CURSOR: Readonly<PmReplyCursor> = Object.freeze({
  eventAtMs: 0,
  eventKey: '',
  eventSeq: 0,
  journalSeq: 0,
  journalAtMs: 0,
  turnSeq: 0,
  turnEndedMs: 0,
  turnId: '',
});

function toNonNegInt(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function toTrimmedStr(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

export function normalizePmReplyCursor(raw: unknown): PmReplyCursor {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...EMPTY_PM_REPLY_CURSOR };
  }
  const obj = raw as Record<string, unknown>;
  return {
    eventAtMs: toNonNegInt(obj.eventAtMs),
    eventKey: toTrimmedStr(obj.eventKey),
    eventSeq: toNonNegInt(obj.eventSeq),
    journalSeq: toNonNegInt(obj.journalSeq),
    journalAtMs: toNonNegInt(obj.journalAtMs),
    turnSeq: toNonNegInt(obj.turnSeq),
    turnEndedMs: toNonNegInt(obj.turnEndedMs),
    turnId: toTrimmedStr(obj.turnId),
  };
}

export function isEmptyPmReplyCursor(cursor: PmReplyCursor | null | undefined): boolean {
  if (!cursor) return true;
  return (
    cursor.eventAtMs <= 0 &&
    !cursor.eventKey &&
    cursor.eventSeq <= 0 &&
    cursor.journalSeq <= 0 &&
    cursor.turnSeq <= 0 &&
    cursor.turnEndedMs <= 0 &&
    !cursor.turnId
  );
}

export function pmReplyCursorsEqual(
  a: PmReplyCursor | null | undefined,
  b: PmReplyCursor | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.eventAtMs === b.eventAtMs &&
    a.eventKey === b.eventKey &&
    a.eventSeq === b.eventSeq &&
    a.journalSeq === b.journalSeq &&
    a.journalAtMs === b.journalAtMs &&
    a.turnSeq === b.turnSeq &&
    a.turnEndedMs === b.turnEndedMs &&
    a.turnId === b.turnId
  );
}

export function makePmUnreadScopeKey(
  hostId: string | null | undefined,
  projectKey: string | null | undefined,
): string {
  const cleanProj = String(projectKey ?? '').trim();
  if (!cleanProj) return '';
  const cleanHost = String(hostId ?? '').trim() || 'local';
  return `${cleanHost}::${cleanProj}`;
}

export function isPmReplyEvent(ev: LedgerEvent | null | undefined): boolean {
  if (!ev || typeof ev !== 'object') return false;
  if (isSeatReloadNoticeEvent(ev)) return false;
  const evType = String(ev.type ?? ev.kind ?? '').trim().toLowerCase();
  if (evType === 'pm' || evType === 'pm_reply' || evType === 'reply') {
    return true;
  }
  if (!evType) {
    return String(ev.by ?? '').trim().toLowerCase() === 'pm';
  }
  return false;
}

function extractJournalReplySeq(ev: LedgerEvent): number {
  const rawKey = toTrimmedStr((ev as Record<string, unknown>).key);
  if (!rawKey) return 0;
  const m = JOURNAL_REPLY_KEY_RE.exec(rawKey);
  return m ? toNonNegInt(m[1]) : 0;
}

function buildReplyEventKey(ev: LedgerEvent): string {
  const rec = ev as Record<string, unknown>;
  const explicitKey =
    toTrimmedStr(rec.key) ||
    toTrimmedStr(rec.msg_id) ||
    toTrimmedStr(rec.client_msg_id);
  if (explicitKey) return explicitKey;

  const seq = toNonNegInt(rec.seq);
  if (seq > 0) return `seq:${seq}`;
  if (typeof rec.offset === 'number' && Number.isFinite(rec.offset) && rec.offset >= 0) {
    return `offset:${Math.floor(rec.offset)}`;
  }

  const evType = String(ev.type ?? ev.kind ?? 'pm').trim().toLowerCase();
  const atStr = String(ev.at ?? ev.ts ?? rec.at_ms ?? '').trim();
  const textHead = String(ev.text ?? '').trim().slice(0, 80);
  if (!atStr && !textHead) return '';
  return `${evType}:${atStr}:${textHead}`;
}

export function mergePmReplyCursors(
  a: PmReplyCursor | null | undefined,
  b: PmReplyCursor | null | undefined,
): PmReplyCursor {
  const left = a ? normalizePmReplyCursor(a) : { ...EMPTY_PM_REPLY_CURSOR };
  const right = b ? normalizePmReplyCursor(b) : { ...EMPTY_PM_REPLY_CURSOR };

  let eventAtMs = left.eventAtMs;
  let eventKey = left.eventKey;
  if (right.eventAtMs > left.eventAtMs) {
    eventAtMs = right.eventAtMs;
    eventKey = right.eventKey;
  } else if (right.eventAtMs === left.eventAtMs && right.eventKey) {
    eventKey = right.eventKey;
  }

  let journalSeq = left.journalSeq;
  let journalAtMs = left.journalAtMs;
  if (right.journalSeq > left.journalSeq) {
    journalSeq = right.journalSeq;
    journalAtMs = right.journalAtMs;
  } else if (right.journalSeq === left.journalSeq) {
    journalAtMs = Math.max(left.journalAtMs, right.journalAtMs);
  }

  let turnSeq = left.turnSeq;
  let turnEndedMs = left.turnEndedMs;
  let turnId = left.turnId;
  if (right.turnSeq > left.turnSeq) {
    turnSeq = right.turnSeq;
    turnEndedMs = right.turnEndedMs;
    turnId = right.turnId;
  } else if (right.turnSeq === left.turnSeq) {
    if (right.turnEndedMs > left.turnEndedMs) {
      turnEndedMs = right.turnEndedMs;
      turnId = right.turnId || left.turnId;
    } else if (right.turnEndedMs === left.turnEndedMs && right.turnId) {
      turnId = right.turnId;
    }
  }

  return {
    eventAtMs,
    eventKey,
    eventSeq: Math.max(left.eventSeq, right.eventSeq),
    journalSeq,
    journalAtMs,
    turnSeq,
    turnEndedMs,
    turnId,
  };
}

export function extractPmReplyCursorFromTurn2(turn2: unknown): PmReplyCursor {
  if (!turn2 || typeof turn2 !== 'object' || Array.isArray(turn2)) {
    return { ...EMPTY_PM_REPLY_CURSOR };
  }
  const lt = (turn2 as { last_turn?: unknown }).last_turn;
  if (!lt || typeof lt !== 'object' || Array.isArray(lt)) {
    return { ...EMPTY_PM_REPLY_CURSOR };
  }
  const rec = lt as Record<string, unknown>;
  const outcome = String(rec.outcome ?? '').trim().toLowerCase();
  if (outcome !== 'replied' || Boolean(rec.aborted)) {
    return { ...EMPTY_PM_REPLY_CURSOR };
  }
  const turnSeq = toNonNegInt(rec.seq);
  const turnEndedMs = toNonNegInt(rec.ended_ms);
  const turnId = toTrimmedStr(rec.id);
  if (turnSeq <= 0 && turnEndedMs <= 0 && !turnId) {
    return { ...EMPTY_PM_REPLY_CURSOR };
  }
  return {
    ...EMPTY_PM_REPLY_CURSOR,
    turnSeq,
    turnEndedMs,
    turnId,
  };
}

export function extractPmReplyCursorFromEvents(
  events: readonly LedgerEvent[] | null | undefined,
  pmKey: string,
  clockOffsetMs: number = 0,
  opts?: { assumeSameProject?: boolean },
): PmReplyCursor {
  if (!Array.isArray(events) || events.length === 0) {
    return { ...EMPTY_PM_REPLY_CURSOR };
  }
  let cursor: PmReplyCursor = { ...EMPTY_PM_REPLY_CURSOR };
  const assumeSameProject = Boolean(opts?.assumeSameProject);

  for (const ev of events) {
    if (!ev || !isPmReplyEvent(ev)) continue;
    if (!assumeSameProject) {
      const evPm = String(ev.pm ?? '').trim();
      if (!evPm || evPm !== pmKey) continue;
    }
    const atMs = Math.max(0, Math.floor(eventTimeUtcMs(ev, clockOffsetMs)));
    const journalSeq = extractJournalReplySeq(ev);
    const eventSeq = toNonNegInt((ev as Record<string, unknown>).seq);
    const eventKey = buildReplyEventKey(ev);
    if (atMs <= 0 && journalSeq <= 0 && eventSeq <= 0 && !eventKey) continue;

    cursor = mergePmReplyCursors(cursor, {
      ...EMPTY_PM_REPLY_CURSOR,
      eventAtMs: atMs,
      eventKey,
      eventSeq,
      journalSeq,
      journalAtMs: journalSeq > 0 ? atMs : 0,
    });
  }

  return cursor;
}

export function extractLatestPmReplyCursorForProject(
  pm: (Pick<PmRecord, 'name'> & { turn2?: unknown }) | null | undefined,
  events: readonly LedgerEvent[] | null | undefined,
  clockOffsetMs: number = 0,
): PmReplyCursor {
  if (!pm || !pm.name) return { ...EMPTY_PM_REPLY_CURSOR };
  const fromEvents = extractPmReplyCursorFromEvents(events, pm.name, clockOffsetMs);
  const fromTurn2 = extractPmReplyCursorFromTurn2(pm.turn2);
  return mergePmReplyCursors(fromEvents, fromTurn2);
}

/**
 * Text of the newest PM reply event for `pmKey`, used as a notification preview.
 * Returns '' when the reply is only known from `turn2.last_turn` (no event text yet).
 */
export function latestPmReplyText(
  events: readonly LedgerEvent[] | null | undefined,
  pmKey: string,
  clockOffsetMs: number = 0,
): string {
  if (!Array.isArray(events) || !pmKey) return '';
  let bestAt = -1;
  let bestText = '';
  for (const ev of events) {
    if (!ev || !isPmReplyEvent(ev)) continue;
    if (String(ev.pm ?? '').trim() !== pmKey) continue;
    const text = String(ev.text ?? '').trim();
    if (!text) continue;
    const atMs = Math.max(0, Math.floor(eventTimeUtcMs(ev, clockOffsetMs)));
    // Ties keep the later entry: the ledger lists events in append order.
    if (atMs >= bestAt) {
      bestAt = atMs;
      bestText = text;
    }
  }
  return bestText;
}

/**
 * Returns true strictly when `latest` indicates a PM reply newer than `read`.
 * Returns false if `latest` is empty or if `read` is undefined (unbaselined cold start).
 */
export function hasUnreadPmReply(
  latest: PmReplyCursor | null | undefined,
  read: PmReplyCursor | null | undefined,
): boolean {
  if (!latest || isEmptyPmReplyCursor(latest)) return false;
  if (!read) return false;

  // 1. Structured turn2.last_turn (outcome === 'replied')
  if (latest.turnSeq > read.turnSeq) return true;
  if (latest.turnSeq === read.turnSeq && latest.turnEndedMs > read.turnEndedMs) return true;
  if (
    latest.turnSeq === read.turnSeq &&
    latest.turnEndedMs === read.turnEndedMs &&
    latest.turnId &&
    latest.turnId !== read.turnId
  ) {
    return true;
  }

  // 2. Explicit conversation.jsonl PM reply sequence number
  if (latest.eventSeq > read.eventSeq) return true;

  // 3. Turn-journal wire reply sequence (`j:<slug>:<seq>:reply`)
  if (latest.journalSeq > read.journalSeq) {
    const coveredByReadTurn =
      latest.turnSeq > 0 &&
      read.turnSeq > 0 &&
      latest.turnSeq <= read.turnSeq &&
      latest.journalAtMs > 0 &&
      Math.max(read.turnEndedMs, read.eventAtMs) >= latest.journalAtMs;
    if (!coveredByReadTurn) return true;
  }

  // 4. Event timestamp / unique key channel
  const readWaterMs = Math.max(read.eventAtMs, read.turnEndedMs);
  if (latest.eventAtMs > readWaterMs) return true;
  if (
    latest.eventAtMs > 0 &&
    latest.eventAtMs === read.eventAtMs &&
    latest.eventKey &&
    latest.eventKey !== read.eventKey
  ) {
    const coveredByReadTurn =
      latest.turnSeq > 0 &&
      read.turnSeq > 0 &&
      latest.turnSeq <= read.turnSeq &&
      read.turnEndedMs >= latest.eventAtMs;
    if (!coveredByReadTurn) return true;
  }
  if (
    latest.eventAtMs === 0 &&
    read.eventAtMs === 0 &&
    latest.eventKey &&
    latest.eventKey !== read.eventKey
  ) {
    return true;
  }

  return false;
}

export function readStoredPmReplyCursors(): Record<string, StoredPmReplyCursor> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(PM_UNREAD_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, StoredPmReplyCursor> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!k || !v || typeof v !== 'object' || Array.isArray(v)) continue;
      const norm = normalizePmReplyCursor(v);
      const updatedAt = toNonNegInt((v as Record<string, unknown>).updatedAt);
      out[k] = { ...norm, updatedAt };
    }
    return out;
  } catch {
    return {};
  }
}

export function writeStoredPmReplyCursors(
  cursors: Record<string, StoredPmReplyCursor>,
): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const entries = Object.entries(cursors);
    let payload: Record<string, StoredPmReplyCursor> = cursors;
    if (entries.length > MAX_STORED_ENTRIES) {
      entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
      payload = Object.fromEntries(entries.slice(0, MAX_STORED_ENTRIES));
    }
    localStorage.setItem(PM_UNREAD_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    /* ignore storage quota / privacy mode failures */
  }
}
