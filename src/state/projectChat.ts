import { readChatTail, writeChatTail } from './projectChatStorage';
import tauriBridge, { getActiveHostId } from '../bridge/tauri';
import type { LedgerEvent } from '../bridge/types';
import {
  computeClockOffsetMs, EVENT_LIMIT, INITIAL_EVENT_LIMIT,
  type LibraryFileEntry, type MemoryFileEntry, type PendingMessage, type PmDeliveryStage,
} from '../domain';

// Byte cursors carry no file identity. Periodically verify the actual tail even
// if the file size and the global state fingerprint have not changed.
const TAIL_CHECK_MS = 120_000;
const MAX_DELTA_PAGES = 2;

interface EventsPage {
  events?: LedgerEvent[];
  from?: number;
  offset?: number;
  earlier?: boolean;
  reset?: boolean;
  more?: boolean;
  server_now_ms?: number;
  server_tz?: string;
  turn?: Record<string, unknown> | null;
  turn2?: Record<string, unknown> | null;
}

export interface TurnPosition {
  session?: string;
  address?: string;
  pmSeq: number;
  terminalTurn: number;
}

export interface ReplyCursor {
  seq: number;
  at: number;
}

export interface ReplyWait {
  id: string;
  preview: string;
  sentAt: number;
  serverQueued?: boolean;
  deliveryStage?: PmDeliveryStage;
  consumedMs?: number;
  pickedUp?: boolean;
  beforeConsumption?: ReplyCursor;
  dismissed?: boolean;
  inferredFromLegacyEcho?: boolean;
  orderedReplySeq?: number;
  echo?: LedgerEvent;
  legacyEchoKey?: string;
  outcome?: 'answered' | 'pmReplyFailed';
  closedTurn?: TurnPosition;
  sendFailed?: boolean;
  sawIdle?: boolean;
}

interface ProjectSends {
  pending: PendingMessage[];
  waits: ReplyWait[];
  seenReplySeqs?: ReadonlySet<number>;
  grace?: { signature: string; deadline: number };
}

interface ChatSnapshot {
  sends: ProjectSends;
  events: LedgerEvent[] | null;
  from: number;
  offset: number | null;
  hasEarlier: boolean;
  earlierCount: number;
  clockOffsetMs: number;
  turn?: EventsPage['turn'];
  turn2?: EventsPage['turn2'];
  readError: string | null;
  loadingInitial: boolean;
  latestEventsReady: boolean;
  loadingEarlier: boolean;
  libraryDocs: LibraryFileEntry[];
  memories: MemoryFileEntry[];
}

function fileList<T>(result: { files?: T[] } | T[] | null): T[] {
  if (Array.isArray(result)) return result;
  return Array.isArray(result?.files) ? result.files : [];
}

function appendDelta(held: ChatSnapshot, incoming: LedgerEvent[], after: number) {
  const added = incoming.filter(e => typeof e.offset !== 'number' || e.offset > after);
  const previous = held.events ?? [];
  const events = added.length ? [...previous, ...added] : previous;
  // Keep automatic tail growth bounded; explicitly paged history stays on screen.
  const excess = events.length - EVENT_LIMIT;
  const boundary = events[excess - 1]?.offset;
  if (excess > 0 && !held.earlierCount && !held.loadingEarlier && typeof boundary === 'number') {
    return { events: events.slice(excess), from: boundary, hasEarlier: true };
  }
  return { events, from: held.from, hasEarlier: held.hasEarlier };
}

// Verify the entire overlap, since a rewritten file may reuse both offsets and
// sequence numbers. A mismatch starts a new window and invalidates older reads.
function tailOverlap(held: ChatSnapshot, page: EventsPage, incoming: LedgerEvent[]) {
  const previous = held.events;
  if (!previous?.length || !incoming.length) return -1;
  if (held.offset !== null && typeof page.offset === 'number' && page.offset < held.offset) return -1;
  const first = incoming[0];
  const start = previous.findIndex((e, index) => {
    if (typeof first.offset === 'number') return e.offset === first.offset;
    if (first.seq != null) return e.seq === first.seq;
    if (first.msg_id) return e.msg_id === first.msg_id;
    return index === 0 && held.from === page.from;
  });
  if (start < 0 || previous.length - start > incoming.length) return -1;
  for (let i = start; i < previous.length; i++) {
    if (JSON.stringify(previous[i]) !== JSON.stringify(incoming[i - start])) return -1;
  }
  return start;
}

function replaceTail(held: ChatSnapshot, page: EventsPage, events: LedgerEvent[], overlap: number) {
  if (overlap >= 0 && held.events &&
      (overlap + events.length <= EVENT_LIMIT || held.earlierCount || held.loadingEarlier)) {
    const added = events.slice(held.events.length - overlap);
    return {
      events: added.length ? [...held.events, ...added] : held.events,
      from: held.from, hasEarlier: held.hasEarlier, earlierCount: held.earlierCount,
    };
  }
  const from = page.from ?? 0;
  return { events, from, hasEarlier: Boolean(page.earlier && from > 0), earlierCount: 0 };
}

// Byte offsets belong to one machine's conversation.jsonl. A late reply updates only
// its own project, including when that project is currently off screen.
export class ProjectChat {
  private snapshot: ChatSnapshot = {
    sends: { pending: [], waits: [] },
    events: null, from: 0, offset: null, hasEarlier: false, earlierCount: 0,
    clockOffsetMs: 0, readError: null, loadingInitial: true, latestEventsReady: false, loadingEarlier: false,
    libraryDocs: [], memories: [],
  };
  private listeners = new Set<() => void>();
  private refreshing?: Promise<void>;
  private dirty = false;
  private lastTick?: number;
  private generation = 0;
  private readonly hostId = String(tauriBridge.getActiveHostId?.() ?? '');
  private readonly hostEpoch = tauriBridge.getActiveHostEpoch?.();
  private supportsAfter = true;
  private freshTailRequired = false;
  private nextTailCheck = 0;
  private loadingSources?: Promise<void>;
  private sourcesExpireAt = 0;

  private readonly storageKey?: string;
  private triedStorage = false;

  constructor(private slug: string, private machine: string | null, ledgerHome?: string) {
    if (slug && typeof indexedDB !== 'undefined') {
      const host = tauriBridge.getActiveHostId();
      const profile = tauriBridge.getActiveRemoteHost();
      if (host) this.storageKey = JSON.stringify([host, profile?.baseUrl, profile?.pairedAt, machine, ledgerHome, slug]);
    }
  }

  private async restoreTail(key: string) {
    const tail = await readChatTail(key);
    if (!tail || this.snapshot.events !== null || this.hostEpoch !== tauriBridge.getActiveHostEpoch?.()) return;
    this.nextTailCheck = tail.verifiedUntil;
    this.freshTailRequired = Date.now() >= tail.verifiedUntil;
    this.update({
      events: tail.events, from: tail.from, offset: tail.offset, clockOffsetMs: tail.clockOffsetMs,
      hasEarlier: !this.freshTailRequired && tail.hasEarlier,
    });
  }

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  updateSends = (change: (held: ProjectSends) => ProjectSends) => {
    const held = this.snapshot.sends;
    const sends = change(held);
    if (held !== sends) this.update({ sends });
  };

  private update(patch: Partial<ChatSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  assertCurrentHost() {
    if (this.hostId !== String(tauriBridge.getActiveHostId?.() ?? '') ||
        this.hostEpoch !== tauriBridge.getActiveHostEpoch?.()) throw new Error('Gateway host changed');
  }

  private queryEvents(cursor: string[], limit: number) {
    this.assertCurrentHost();
    return tauriBridge.pmProjectQuery<EventsPage>(
      'events', [this.slug, ...cursor, '--limit', String(limit)], this.machine,
    );
  }

  // The tick belongs to this project's poll source (local ledger or remote state).
  // Re-entering a project joins an existing read unless a notification was missed.
  // An explicit refresh after a send has no tick and always invalidates that read.
  refresh = (tick?: number, reopening = false): Promise<void> => {
    const changed = tick === undefined || (this.lastTick !== undefined && tick !== this.lastTick);
    if (tick !== undefined) this.lastTick = tick;
    if (this.refreshing) {
      this.dirty ||= changed;
      return this.refreshing;
    }
    this.refreshing = this.readLatest(reopening).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  };

  revalidateIfNeeded = () => {
    if (this.refreshing) return;
    if (this.snapshot.readError || !this.snapshot.events || Date.now() >= this.nextTailCheck) {
      return this.refresh();
    }
  };

  private async readLatest(reopening: boolean) {
    // Keep cached messages on screen while the current read verifies the session.
    if (this.snapshot.events === null && this.snapshot.readError) {
      this.update({ loadingInitial: true, readError: null });
    } else if (this.snapshot.latestEventsReady) {
      this.update({ latestEventsReady: false });
    }
    if (this.storageKey && !this.triedStorage) {
      this.triedStorage = true;
      // A busy or blocked database must never hold up the network read.
      let deadline: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.restoreTail(this.storageKey),
        new Promise<void>(resolve => { deadline = setTimeout(resolve, 32); }),
      ]);
      clearTimeout(deadline);
    }
    let deltaPages = 0;
    do {
      this.dirty = false;
      const generation = this.generation;
      const useCursor = this.supportsAfter && !this.freshTailRequired && Date.now() < this.nextTailCheck;
      const after = useCursor ? this.snapshot.offset : null;
      try {
        const page = await this.queryEvents(after === null ? [] : ['--after', String(after)], INITIAL_EVENT_LIMIT);
        if (generation !== this.generation) continue;
        if (!Array.isArray(page?.events)) {
          this.nextTailCheck = 0;
          throw new Error('Invalid conversation response');
        }

        const held = this.snapshot;
        const offset = typeof page.offset === 'number' ? page.offset : null;
        const delta = after !== null && !page.reset && offset !== null &&
          offset >= after && (page.from ?? after) >= after;
        if (delta) deltaPages++;
        // A long backlog stays available through --before. Do not replay it
        // into memory, even when the cached window includes user-loaded history.
        if (delta && page.more && (reopening || deltaPages >= MAX_DELTA_PAGES)) {
          this.freshTailRequired = true;
          this.dirty ||= this.listeners.size > 0;
          continue;
        }
        const recordAccess = reopening;
        reopening = false;
        let rows;
        if (delta) {
          rows = appendDelta(held, page.events, after);
        } else {
          const overlap = page.reset || this.freshTailRequired ? -1 : tailOverlap(held, page, page.events);
          if (overlap < 0) this.generation++;
          rows = replaceTail(held, page, page.events, overlap);
          this.nextTailCheck = Date.now() + TAIL_CHECK_MS;
          this.freshTailRequired = false;
          deltaPages = 0;
        }
        if (delta && page.more && offset > after && this.listeners.size) this.dirty = true;
        this.update({
          latestEventsReady: !this.dirty,
          ...rows, offset, turn: page.turn, turn2: page.turn2,
          clockOffsetMs: computeClockOffsetMs(page), readError: null, loadingInitial: false,
        });
        if (this.storageKey && (recordAccess || rows.events !== held.events || !delta)) {
          void writeChatTail(this.storageKey, {
            events: rows.events, from: rows.from, hasEarlier: rows.hasEarlier,
            offset, clockOffsetMs: this.snapshot.clockOffsetMs,
          }, this.nextTailCheck);
        }
      } catch (err) {
        if (generation !== this.generation) continue;
        const message = String(err instanceof Error ? err.message : err);
        if (after !== null && /(?:unrecognized arguments|unknown (?:option|argument))[^\n]*--after/i.test(message)) {
          this.supportsAfter = false;
          this.dirty = true;
        } else {
          this.update({ readError: message, loadingInitial: false });
        }
      }
    } while (this.dirty);
  }

  loadEarlier = async (): Promise<boolean> => {
    const { from, hasEarlier, loadingEarlier } = this.snapshot;
    if (!hasEarlier || loadingEarlier) return false;
    const generation = this.generation;
    this.update({ loadingEarlier: true });
    let loaded = false;
    try {
      const page = await this.queryEvents(['--before', String(from)], EVENT_LIMIT);
      if (this.generation !== generation || this.snapshot.from !== from) return false;
      if (Array.isArray(page?.events)) {
        const nextFrom = page.from ?? 0;
        const nextHasEarlier = Boolean(page.earlier && page.from && page.from < from);
        this.update({
          events: [...page.events, ...(this.snapshot.events ?? [])],
          earlierCount: this.snapshot.earlierCount + page.events.length,
          from: nextFrom,
          hasEarlier: nextHasEarlier,
        });
        loaded = page.events.length > 0 || nextFrom < from;
      }
      return loaded;
    } catch (err) {
      if (generation === this.generation && /was replaced|shorter than|no line ends at byte/i.test(String(err))) {
        this.generation++;
        this.freshTailRequired = true;
        await this.refresh();
      }
      return false;
    } finally {
      this.update({ loadingEarlier: false });
    }
  };

  ensureSources = () => {
    if (this.hostEpoch !== tauriBridge.getActiveHostEpoch?.() || Date.now() < this.sourcesExpireAt) return;
    if (this.loadingSources) return this.loadingSources;
    this.loadingSources = Promise.all([
      tauriBridge.pmProjectQuery<{ files?: LibraryFileEntry[] } | LibraryFileEntry[]>('library', [this.slug], this.machine),
      tauriBridge.pmProjectQuery<{ files?: MemoryFileEntry[] } | MemoryFileEntry[]>('memory', [this.slug], this.machine),
    ]).then(([library, memory]) => {
      this.sourcesExpireAt = Date.now() + 60_000;
      this.update({ libraryDocs: fileList(library), memories: fileList(memory) });
    }).catch(() => { /* Optional search and mention sources; retry on next open. */ })
      .finally(() => { this.loadingSources = undefined; });
    return this.loadingSources;
  };
}

function currentGatewayId(): string {
  const id = tauriBridge.getActiveHostId?.();
  return typeof id === 'string' ? id : getActiveHostId();
}

// One cache per AppProvider / gateway host session; survives Board and Quick navigation.
export class ProjectChatCache {
  readonly hostId = currentGatewayId();
  private readonly hostEpoch = tauriBridge.getActiveHostEpoch?.();

  assertCurrentHost() {
    if (this.hostId !== currentGatewayId() ||
        this.hostEpoch !== tauriBridge.getActiveHostEpoch?.()) {
      throw new Error('Gateway host changed');
    }
  }

  private entries = new Map<string, ProjectChat>();

  get(slug: string, machine: string | null, ledgerHome?: string) {
    const key = JSON.stringify([machine, ledgerHome, slug]);
    const chat = this.entries.get(key) ?? new ProjectChat(slug, machine, ledgerHome);
    this.entries.delete(key);
    this.entries.set(key, chat);
    if (this.entries.size > 24) {
      for (const [otherKey, other] of this.entries) {
        if (other === chat || other.getSnapshot().sends.pending.some(send => send.status !== 'received')) continue;
        this.entries.delete(otherKey);
        if (this.entries.size <= 24) break;
      }
    }
    return chat;
  }
}
