import type { LedgerEvent, PmRecord, TaskRecord } from '../bridge/types';
import { waitingCount as sharedWaitingCount } from '../shared/domain/threads.js';
import {
  isAbsoluteAttachmentPath,
  type QuoteItem,
  splitMessageAttachments,
  splitQuotedMessage,
} from './composer';
import { parseRefLink, type RefLinkContext } from './documents';
import {
  dayLabel,
  eventTime,
  eventTimeUtcMs,
  formatLocalTimestamp,
  type Lang,
  normalizeLang,
  previousDay,
  squash,
  t,
  todayDateString,
} from './i18n';
import { formatTaskNumber, taskNumber } from './terminals';
import {
  cleanTaskLog,
  CLOSED_STATUSES,
  disconnected,
  foldReviews,
  isClosedTask,
  type ThreadTone,
  threadFor,
  tone,
} from './threads';

export const INITIAL_EVENT_LIMIT = 60;
export const EVENT_LIMIT = 200;
export const SEND_CONFIRM_IDLE_MS = 12_000;
export const SEND_CONFIRM_REMOTE_IDLE_MS = 20_000;
export const SEND_INFLIGHT_STUCK_MS = 35_000;
export const PM_SWAP_WAIT_MS = 25_000;
export const RESEND_VERIFY_WAIT_MS = 15_000;

const WORK_STATUSES = ['in_progress', 'review', 'paused', 'proposed'] as const;
const ASK_PREFIX = 'ask:';

export const askKey = (taskId: string): string => `${ASK_PREFIX}${taskId}`;

export function answerText(title: string, option: string): string {
  return `【${title}】${option}`;
}

function resolveRecommendedIndex(
  recommended: unknown,
  recommendedIndex: unknown,
  optionCount: number,
): number {
  if (optionCount <= 0) return -1;
  if (
    typeof recommendedIndex === 'number' &&
    Number.isInteger(recommendedIndex) &&
    recommendedIndex >= 0 &&
    recommendedIndex < optionCount
  ) {
    return recommendedIndex;
  }
  return Boolean(recommended) ? 0 : -1;
}

export function asksAgain(e?: Partial<LedgerEvent> | null): boolean {
  if (!e) return false;
  return (
    /\bstatus=blocked\b/.test(String(e.text ?? '')) ||
    (Array.isArray(e.options) && e.options.some((o) => Boolean(squash(o))))
  );
}

export function questionOnly(events: LedgerEvent[] = []): Set<string> {
  const first = new Map<string, string>();
  const worked = new Set<string>();
  for (const raw of events) {
    if (!raw) continue;
    const type = raw.type ?? raw.kind;
    if (type !== 'thread' || !raw.task) continue;
    const st = String(raw.status ?? '');
    if (!first.has(raw.task)) first.set(raw.task, st);
    if (WORK_STATUSES.includes(st as (typeof WORK_STATUSES)[number])) worked.add(raw.task);
  }
  return new Set(
    [...first]
      .filter(([task, st]) => st === 'blocked' && !worked.has(task))
      .map(([task]) => task),
  );
}

/**
 * Parses `conversation.jsonl` text or normalizes an array of `LedgerEvent` records.
 */
export function parseConversation(
  jsonlOrEvents: string | LedgerEvent[] | null | undefined,
  limit: number = EVENT_LIMIT,
): LedgerEvent[] {
  const normalizeEvent = (raw: Record<string, unknown>): LedgerEvent | null => {
    const type = typeof raw.type === 'string' ? raw.type : typeof raw.kind === 'string' ? raw.kind : '';
    if (!type) return null;
    const at = typeof raw.at === 'string' ? raw.at : typeof raw.ts === 'string' ? raw.ts : '';
    const msgId =
      typeof raw.msg_id === 'string'
        ? raw.msg_id
        : typeof raw.client_msg_id === 'string'
          ? raw.client_msg_id
          : undefined;
    const rawKind = typeof raw.kind === 'string' && raw.kind !== type ? raw.kind : undefined;
    return {
      ...raw,
      type,
      kind: type,
      ...(rawKind && !raw.event_kind ? { event_kind: rawKind } : {}),
      ...(at ? { at } : {}),
      ...(msgId ? { msg_id: msgId, client_msg_id: msgId } : {}),
    } as LedgerEvent;
  };

  if (Array.isArray(jsonlOrEvents)) {
    const out: LedgerEvent[] = [];
    for (const item of jsonlOrEvents) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const norm = normalizeEvent(item as Record<string, unknown>);
        if (norm) out.push(norm);
      }
    }
    return limit > 0 ? out.slice(-limit) : out;
  }

  const events: LedgerEvent[] = [];
  for (const line of String(jsonlOrEvents ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const norm = normalizeEvent(parsed as Record<string, unknown>);
        if (norm) events.push(norm);
      }
    } catch {
      /* skip torn or malformed jsonl line */
    }
  }
  return limit > 0 ? events.slice(-limit) : events;
}

// ---- Opening Paragraph Folding (`lead`) & Inline Link Parsing ---------------

const STRUCTURE_LINE_RE = /^\s*([-*+]|\d{1,9}[.)]|#{1,6}|>)\s|^\s*\||^ *(`{3,}|~{3,})/;

export function lead(text?: string | null, limit: number = 400): { text: string; more: boolean } {
  const body = String(text ?? '').trim();
  if (!body) return { text: '', more: false };

  const blocks = body.split(/\n[ \t]*\n/);
  const lines = blocks[0].split('\n');
  const taken = [lines[0]];
  if (!STRUCTURE_LINE_RE.test(lines[0])) {
    for (const next of lines.slice(1)) {
      if (STRUCTURE_LINE_RE.test(next)) break;
      taken.push(next);
    }
  }

  const line = squash(
    taken
      .join(' ')
      .replace(/^\s*(#{1,6}|>|[-*+]|\d{1,9}[.)])\s+/, '')
      .replace(/^ *(`{3,}|~{3,}).*$/, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\*\*|__|`/g, '')
      .replace(/\|/g, ' '),
  );

  let cut = line;
  if (line.length > limit) {
    const head = line.slice(0, limit);
    const stop = Math.max(
      ...['。', '！', '？', '；', '. ', '! ', '? ', '; '].map((mark) => head.lastIndexOf(mark)),
    );
    cut = stop >= limit / 2 ? head.slice(0, stop + 1).trim() : `${head.trimEnd()}…`;
  }

  return {
    text: cut,
    more: cut !== line || taken.length < lines.length || blocks.length > 1,
  };
}

export function threadLink(url?: string | null): string {
  const found = /^thread:(?:\/\/)?([^?\s]+)$/i.exec(String(url ?? '').trim());
  if (!found) return '';
  let id = found[1].replace(/\/+$/, '');
  try {
    id = decodeURIComponent(id);
  } catch {
    return '';
  }
  if (/^(?:[a-z0-9][a-z0-9._-]*#)?#?[1-9][0-9]*(?:-review)?$/i.test(id)) return id;
  return /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(id) && !id.includes('..') ? id : '';
}

export function resolveThreadRef(
  tasks: TaskRecord[] = [],
  ref?: string | null,
  taskNumbers: Record<string, number> | null = null,
  opts: { retiredParts?: TaskRecord[]; events?: LedgerEvent[] } = {},
): string {
  const raw = String(ref ?? '').trim();
  if (!raw) return '';
  const folded = foldReviews(tasks);
  const direct = threadFor(folded, raw);
  if (folded.some((tk) => tk?.id === direct)) return direct;

  const m = /^(?:([a-z0-9][a-z0-9._-]*)#)?#?([1-9][0-9]*)(-review)?$/i.exec(raw);
  if (!m) return direct;
  const proj = (m[1] || '').toLowerCase();
  const num = Number(m[2]);
  const isRev = Boolean(m[3]);
  const matchesProj = (tk: TaskRecord) => !proj || String(tk.project ?? '').toLowerCase() === proj;

  const hit = folded.find((tk) => taskNumber(tk) === num && matchesProj(tk));
  if (hit) return hit.id;
  if (proj) return direct;

  const retiredHit = (opts.retiredParts ?? []).find((tk) => tk?.id && taskNumber(tk) === num);
  if (retiredHit) return isRev ? threadFor(folded, retiredHit.id) : retiredHit.id;

  if (taskNumbers && typeof taskNumbers === 'object') {
    for (const ev of opts.events ?? []) {
      if (ev?.task && taskNumber(taskNumbers[ev.task]) === num) {
        return isRev ? threadFor(folded, ev.task) : ev.task;
      }
    }
    const globalHits = Object.entries(taskNumbers)
      .filter(([, n]) => taskNumber(n) === num)
      .map(([tid]) => tid);
    if (globalHits.length === 1) return isRev ? threadFor(folded, globalHits[0]) : globalHits[0];
  }

  return direct;
}

export function decorateThreadLinks(
  markdown: string,
  tasks: TaskRecord[] = [],
  taskNumbers: Record<string, number> | null = null,
  opts: { retiredParts?: TaskRecord[]; events?: LedgerEvent[] } = {},
): string {
  const src = String(markdown ?? '');
  if (!src.includes('](thread:')) return src;

  const numById = new Map<string, number>();
  if (taskNumbers) {
    for (const [id, n] of Object.entries(taskNumbers)) {
      const num = taskNumber(n);
      if (num) numById.set(id, num);
    }
  }
  for (const tk of opts.retiredParts ?? []) {
    const num = taskNumber(tk);
    if (tk?.id && num) numById.set(tk.id, num);
  }
  for (const tk of tasks) {
    const num = taskNumber(tk);
    if (tk?.id && num) numById.set(tk.id, num);
  }

  const rewriteOutsideCode = (chunk: string) =>
    chunk.replace(/\[([^\]\r\n]+)\]\((thread:[^)\s]+)\)/gi, (full, label: string, url: string) => {
      const cleanLabel = String(label || '').trim();
      if (!cleanLabel) return full;
      const target = threadLink(url);
      if (!target) return full;
      const resolved = resolveThreadRef(tasks, target, taskNumbers, opts);
      const num =
        numById.get(resolved) ||
        numById.get(target) ||
        (() => {
          const m = /^(?:[a-z0-9][a-z0-9._-]*#)?#?([1-9][0-9]*)(?:-review)?$/i.exec(target);
          return m ? Number(m[1]) : 0;
        })();
      if (!num) return full;
      const bare = cleanLabel.replace(/^@/, '').trim();
      if (new RegExp(`^#?${num}(?![0-9])`).test(bare)) return full;
      return `[#${num} ${label}](${url})`;
    });

  let out = '';
  let inFence = false;
  let fence = '';
  for (const line of src.split('\n')) {
    const fMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fMatch) {
      if (!inFence) {
        inFence = true;
        fence = fMatch[1][0];
      } else if (fMatch[1][0] === fence) {
        inFence = false;
        fence = '';
      }
      out += (out ? '\n' : '') + line;
      continue;
    }
    if (inFence) {
      out += (out ? '\n' : '') + line;
      continue;
    }
    const parts = line.split(/(`[^`]*`)/g);
    const rewritten = parts.map((p, idx) => (idx % 2 === 1 ? p : rewriteOutsideCode(p))).join('');
    out += (out ? '\n' : '') + rewritten;
  }
  return out;
}

export interface ParsedInlineLink {
  kind: 'thread' | 'doc' | 'memory' | 'file' | 'url';
  raw: string;
  label: string;
  target: string;
  root?: string;
  path?: string;
  threadId?: string;
}

export function parseInlineLinks(
  markdown: string,
  tasks: TaskRecord[] = [],
  ctx: RefLinkContext | null = null,
): ParsedInlineLink[] {
  const src = String(markdown ?? '');
  if (!src) return [];
  const links: ParsedInlineLink[] = [];

  const mdLinkRe = /\[([^\]\r\n]+)\]\(([^)\s\r\n]+)\)/g;
  const bareThreadRe = /(?:^|[\s(（])#([1-9][0-9]*)(?=$|[\s).,;:!?，。；：！？）])/g;

  let inFence = false;
  let fence = '';
  for (const line of src.split('\n')) {
    const fMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fMatch) {
      if (!inFence) {
        inFence = true;
        fence = fMatch[1][0];
      } else if (fMatch[1][0] === fence) {
        inFence = false;
        fence = '';
      }
      continue;
    }
    if (inFence) continue;

    const codeParts = line.split(/(`[^`]*`)/g);
    for (let i = 0; i < codeParts.length; i += 2) {
      const chunk = codeParts[i];
      if (!chunk) continue;

      const covered: Array<[number, number]> = [];
      mdLinkRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = mdLinkRe.exec(chunk)) !== null) {
        covered.push([m.index, m.index + m[0].length]);
        const label = m[1];
        const url = m[2];
        const th = threadLink(url);
        if (th) {
          const resolved = resolveThreadRef(tasks, th);
          links.push({
            kind: 'thread',
            raw: m[0],
            label,
            target: resolved || th,
            threadId: resolved || th,
          });
          continue;
        }
        const parsed = parseRefLink(url, ctx);
        if (parsed?.kind === 'library') {
          const isMem = parsed.root === 'memory' || parsed.root === 'personal';
          links.push({
            kind: isMem ? 'memory' : 'doc',
            raw: m[0],
            label,
            target: parsed.target,
            root: parsed.root,
            path: parsed.path,
          });
          continue;
        }
        if (parsed?.kind === 'file') {
          links.push({
            kind: 'file',
            raw: m[0],
            label,
            target: parsed.path,
            root: 'repo',
            path: parsed.path,
          });
          continue;
        }
        if (/^https?:\/\//i.test(url)) {
          links.push({ kind: 'url', raw: m[0], label, target: url });
        }
      }

      bareThreadRe.lastIndex = 0;
      while ((m = bareThreadRe.exec(chunk)) !== null) {
        const hashIdx = m.index + m[0].lastIndexOf('#');
        const endIdx = m.index + m[0].length;
        if (covered.some(([a, b]) => hashIdx >= a && endIdx <= b)) continue;
        const numRef = `#${m[1]}`;
        const resolved = resolveThreadRef(tasks, numRef);
        if (resolved) {
          links.push({
            kind: 'thread',
            raw: numRef,
            label: numRef,
            target: resolved,
            threadId: resolved,
          });
        }
      }
    }
  }

  return links;
}

// ---- Pending Send & Receipt Reconciliation ----------------------------------

export type PendingStatus = 'sending' | 'queued' | 'delivered' | 'received' | 'failed';

export type PmDeliveryStage = 'queued' | 'pmDelivered' | 'pmWaitingPickup' | 'pmEndpointGone' | 'pmRead';

export interface PmMailItem {
  id?: string;
  msg_id?: string;
  client_msg_id?: string;
  kind?: string;
  state?: string;
  consumed_ms?: number;
  typed_ms?: number;
  reason?: string;
  hold_reason?: string;
  last_error?: string;
}

export function hasConsumptionReceipt(item?: PmMailItem): boolean {
  return item?.state === 'consumed' || (item?.state === 'answered' && Number(item.consumed_ms) > 0);
}

export function pmDeliveryStage(item: PmMailItem): PmDeliveryStage | undefined {
  if (hasConsumptionReceipt(item)) return 'pmRead';
  if (item.state === 'answered') return 'pmDelivered';
  const reason = item.hold_reason || item.reason || item.last_error;
  if (reason === 'endpoint_gone' || item.state === 'endpoint_gone') return 'pmEndpointGone';
  if (reason === 'pm_working' || reason === 'blocked_prompt') return 'pmWaitingPickup';
  if (item.state === 'accepted' || item.state === 'queued') return 'queued';
  if (item.state === 'typed' || item.state === 'delivered') return 'pmDelivered';
}

/**
 * Restrained UI visibility rule for `#600` delivery stage tags:
 * - Always show while pending or in an active/unfinished/error state (`queued`, `pmWaitingPickup`, `pmEndpointGone`).
 * - Never stamp settled tags (`pmDelivered` / `pmRead`) onto historical earlier user bubbles.
 * - For the latest user bubble, hide `pmDelivered` once a subsequent PM reply has landed, while preserving
 *   explicit `pmRead` consumption receipts.
 */
export function visibleUserDeliveryStage(
  block: UserMessageBlock,
  isLatestUser: boolean,
  hasFollowingPmReply: boolean,
): PmDeliveryStage | undefined {
  const stage = block.deliveryStage ?? (block.queued ? 'queued' : undefined);
  if (!stage) return undefined;
  if (block.pending || block.key.startsWith('pending:')) return stage;
  if (stage === 'pmEndpointGone' || stage === 'queued' || stage === 'pmWaitingPickup') return stage;
  if (!isLatestUser) return undefined;
  if (stage === 'pmDelivered' && hasFollowingPmReply) return undefined;
  return stage;
}

export function pmEndpointGone(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : error;
  if (typeof raw !== 'string' || !raw) return false;
  if (raw.trim() === 'endpoint_gone') return true;
  try {
    const result = JSON.parse(raw);
    return [result?.reason, result?.status, result?.error, result?.error?.kind].includes('endpoint_gone');
  } catch {
    return false;
  }
}

export function pmSendAck(id: string, target: string | undefined, stdout?: string): Partial<PendingMessage> {
  let ack: PmMailItem & { seq?: number; offset?: number; status?: string } = {};
  try {
    const parsed = stdout && JSON.parse(stdout);
    const ackId = parsed?.msg_id || parsed?.client_msg_id;
    if (parsed && typeof parsed === 'object' && (!ackId || ackId === id)) ack = parsed;
  } catch { /* Legacy commands may return plain text on success. */ }
  const state = ack.state || ack.status;
  const stage = pmDeliveryStage({ ...ack, state }) ?? 'pmDelivered';
  const serverQueued = ack.status === 'accepted' || ack.status === 'queued' || ack.state === 'accepted';
  const queued = serverQueued && stage !== 'pmRead' && stage !== 'pmDelivered';
  return {
    status: stage === 'pmRead' ? 'received' : queued ? 'queued' : 'delivered',
    deliveryStage: stage, pickedUp: state === 'answered', serverQueued, queued, inFlight: false, inFlightAt: undefined,
    deliveredAt: Date.now(), sentTo: target, failed: '', error: '', timedOut: false,
    seq: typeof ack.seq === 'number' && Number.isSafeInteger(ack.seq) && ack.seq > 0 ? ack.seq : undefined,
    offset: typeof ack.offset === 'number' && Number.isSafeInteger(ack.offset) && ack.offset >= 0 ? ack.offset : undefined,
  };
}

export interface PendingMessage {
  seq?: number;
  offset?: number;
  deliveryStage?: PmDeliveryStage;
  pickedUp?: boolean;
  submittedDraft?: string;
  id: string | number;
  clientMsgId: string;
  /** Legacy user rows already present at send time or claimed by another pending send. */
  excludedEchoes?: ReadonlySet<string>;
  msgId?: string;
  text: string;
  quotes?: QuoteItem[];
  files?: string[];
  attachmentsUploaded?: boolean;
  status: PendingStatus;
  sentAt: number;
  deliveredAt?: number;
  inFlight?: boolean;
  inFlightAt?: number;
  queued?: boolean;
  requeuedFromSend?: boolean;
  serverQueued?: boolean;
  queuedReason?: string;
  received?: boolean;
  receiptAt?: number;
  failed?: string;
  error?: string;
  failedAt?: number;
  timedOut?: boolean;
  unsure?: boolean;
  verifying?: boolean;
  verifySince?: number;
  idleSince?: number;
  swapWaitSince?: number;
  swapDetectedAt?: number;
  swapHandledAt?: number;
  sentTo?: string;
  sentSession?: string;
  questionKey?: string;
  question?: string;
  targetThreadId?: string;
}

export interface LogReceipt {
  msg_id?: string;
  msg_ids?: string[];
  client_msg_id?: string;
  text?: string;
  digest?: string;
  at?: string;
  at_ms?: number;
  truncated?: boolean;
  len?: number;
  from_inbox?: boolean;
}

export function makeClientMsgId(now: number = Date.now(), seq: number = 1): string {
  const ts = Math.max(0, Math.floor(Number(now) || Date.now())).toString(36);
  const s = Math.max(1, Math.floor(Number(seq) || 1)).toString(36);
  const rand = Math.random().toString(36).slice(2, 8) || '000000';
  return `u-${ts}-${s}-${rand}`;
}

const IMAGE_MARK_RE = /\[Image #\d+\][ \t]*/g;
const FILES_ONLY_LABELS = ['Attachments:', '附件：'];
const ENV_ANCHOR_HEX_PATTERN = '#env_[0-9a-f]{8,}_[0-9a-f]{6,}(?![0-9a-z_])';
const EMBEDDED_ENV_ANCHOR_RE = new RegExp(ENV_ANCHOR_HEX_PATTERN, 'gi');
const INSIDE_PM_ENVELOPE_OPEN_RE = /\[from\s+pm\.py[^\]]*$/i;
const INTERNAL_PM_PROTOCOL_TAIL_RE = new RegExp(
  `[ \\t]*(?:` +
    `\\[from\\s+pm\\.py\\s+(?:supervisor|deliver|timer|approval|seat|rotate|restore|start|end-session|escalate|reattach|ledger)\\s+${ENV_ANCHOR_HEX_PATTERN}\\]` +
    `|\\[from\\s+pm\\.py\\s+deliver\\][^\\n]*${ENV_ANCHOR_HEX_PATTERN}` +
  `)[\\s\\S]*$`,
  'i',
);
const INLINE_SUPERVISOR_OR_DELIVER_TAIL_RE = new RegExp(
  `[ \\t]*(?:` +
    `\\[from\\s+pm\\.py\\s+(?:supervisor|deliver)\\s+${ENV_ANCHOR_HEX_PATTERN}\\]` +
    `|\\[from\\s+pm\\.py\\s+deliver\\][^\\n]*${ENV_ANCHOR_HEX_PATTERN}` +
  `)[\\s\\S]*$`,
  'i',
);

/**
 * Strips leading, inline, or trailing `#env_<hex>_<hex>` anchor tokens from a user message,
 * joining two glued user messages with a single newline while preserving next-line indentation
 * and leaving `#env_...` intact when it sits inside an open `[from pm.py ... #env_...]` wrapper.
 */
export function stripEmbeddedEnvAnchors(text: string): string {
  if (!/#env_/i.test(text)) return text;

  const ranges: Array<[number, number]> = [];
  EMBEDDED_ENV_ANCHOR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EMBEDDED_ENV_ANCHOR_RE.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    // Leave `#env_...` untouched when it belongs to an intact `[from pm.py ... #env_...]` wrapper
    // (internal protocol tails such as supervisor/deliver are already removed before this step).
    if (text[end] === ']' && INSIDE_PM_ENVELOPE_OPEN_RE.test(text.slice(Math.max(0, start - 64), start))) {
      continue;
    }
    ranges.push([start, end]);
  }
  if (!ranges.length) return text;

  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    parts.push(text.slice(cursor, start));
    cursor = end;
  }
  parts.push(text.slice(cursor));

  const cleaned: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    let part = parts[i];
    if (i > 0) {
      if (/^[ \t]*\n/.test(part)) {
        part = part.replace(/^(?:[ \t]*\n)+/, '');
      } else {
        part = part.replace(/^[ \t]+/, '');
      }
    }
    if (i < parts.length - 1) {
      part = part.replace(/(?:\n[ \t]*)+$/, '').replace(/[ \t]+$/, '');
    }
    if (part.trim()) {
      cleaned.push(part);
    }
  }
  return cleaned.join('\n');
}

/**
 * Strips a non-leading (inline or trailing) leaked `[from pm.py supervisor #env_...]` or
 * `[from pm.py deliver ... #env_...]` tail while leaving leading protocol-prefixed commands
 * untouched so callers that strip only leading prefixes (e.g. worker/quick transcripts) keep body text.
 */
export function stripInlineProtocolTail(text: string): string {
  const match = INLINE_SUPERVISOR_OR_DELIVER_TAIL_RE.exec(text);
  if (!match || match.index === 0) return text;
  if (!stripEmbeddedEnvAnchors(text.slice(0, match.index)).trim()) return text;
  return text.slice(0, match.index).trimEnd();
}

const HC_OPEN_TAG_RE = /^<hc(?:\s[^>]*)?>/i;
const HC_CLOSE_TAG_RE = /<\/hc>/i;
const PASTED_OPEN_AT_START_RE = /^(?:\[Pasted text #\d+[^\]]*\][ \t]*(?:\n[ \t]*)?)?<pasted_content(?:\s[^>]*)?>/i;
const PASTED_TAG_SCAN_RE = /<(\/?)pasted_content(?:\s[^>]*)?>/gi;
const LEADING_IMAGE_MARKS_RE = /^(?:[ \t]*\[Image #\d+\][ \t]*(?:\n[ \t]*)?)+/;
const TRAILING_IMAGE_MARKS_RE = /(?:\n?[ \t]*\[Image #\d+\][ \t]*)+$/;
const PASTED_ECHO_DEDUP_WINDOW_MS = 10 * 60_000;
const ATTACHMENT_ECHO_DEDUP_WINDOW_MS = 2 * 60_000;
const ECHO_DEDUP_CLOCK_SKEW_MS = 5_000;

/**
 * Unwraps a string consisting solely of one or more balanced `<pasted_content ...>...</pasted_content>`
 * CLI bracketed-paste wrappers (optionally preceded by `[Pasted text #N ...]`), leaving inner prose,
 * fenced code blocks, inline code, unclosed tags, or mixed text untouched.
 */
function unwrapBalancedPastedBlocks(input: string): { text: string; stripped: boolean } {
  let current = input.trim();
  let stripped = false;

  for (let pass = 0; pass < 8; pass++) {
    if (!current || !PASTED_OPEN_AT_START_RE.test(current)) break;

    let pos = 0;
    const segments: string[] = [];
    let ok = true;

    while (pos < current.length) {
      while (pos < current.length && /\s/.test(current[pos])) pos++;
      if (pos >= current.length) break;

      const openMatch = PASTED_OPEN_AT_START_RE.exec(current.slice(pos));
      if (!openMatch) {
        ok = false;
        break;
      }

      const contentStart = pos + openMatch[0].length;
      PASTED_TAG_SCAN_RE.lastIndex = contentStart;
      let depth = 1;
      let closeStart = -1;
      let closeEnd = -1;
      let tagMatch: RegExpExecArray | null;
      while ((tagMatch = PASTED_TAG_SCAN_RE.exec(current)) !== null) {
        if (tagMatch[1] === '/') {
          depth -= 1;
          if (depth === 0) {
            closeStart = tagMatch.index;
            closeEnd = tagMatch.index + tagMatch[0].length;
            break;
          }
        } else {
          depth += 1;
        }
      }

      if (depth !== 0 || closeStart < 0) {
        ok = false;
        break;
      }

      segments.push(current.slice(contentStart, closeStart).trim());
      pos = closeEnd;
    }

    if (!ok || !segments.length) break;
    stripped = true;
    const next = segments.filter(Boolean).join('\n');
    if (next === current) break;
    current = next;
  }

  return { text: current, stripped };
}

/**
 * Strips outermost `<pasted_content ...>...</pasted_content>` wrappers while also handling
 * leading/trailing `[Image #N]` markers or trailing absolute attachment path lines that a CLI
 * may place outside the paste wrapper.
 */
function stripPastedContentWrapper(raw: string): { text: string; stripped: boolean } {
  const trimmed = raw.trim();
  if (!trimmed || !/<pasted_content(?:\s|>)/i.test(trimmed)) {
    return { text: trimmed, stripped: false };
  }

  const direct = unwrapBalancedPastedBlocks(trimmed);
  if (direct.stripped) return direct;

  let core = trimmed;
  let leadImages = '';
  const leadMatch = LEADING_IMAGE_MARKS_RE.exec(core);
  if (leadMatch) {
    leadImages = leadMatch[0];
    core = core.slice(leadMatch[0].length).trimStart();
  }

  let fileSuffix = '';
  const lines = core.split('\n');
  let cut = lines.length;
  while (cut > 0 && isAbsoluteAttachmentPath(lines[cut - 1])) cut--;
  if (cut < lines.length && cut > 0) {
    const trailingPaths = lines.slice(cut).join('\n');
    let bodyEnd = cut;
    let hadBlankLine = false;
    while (bodyEnd > 0 && !lines[bodyEnd - 1].trim()) {
      bodyEnd--;
      hadBlankLine = true;
    }
    if (bodyEnd > 0) {
      core = lines.slice(0, bodyEnd).join('\n').trimEnd();
      fileSuffix = `${hadBlankLine ? '\n\n' : '\n'}${trailingPaths}`;
    }
  }

  let trailImages = '';
  const trailMatch = TRAILING_IMAGE_MARKS_RE.exec(core);
  if (trailMatch) {
    trailImages = trailMatch[0];
    core = core.slice(0, trailMatch.index).trimEnd();
  }

  const inner = unwrapBalancedPastedBlocks(core);
  if (!inner.stripped) return { text: trimmed, stripped: false };

  let rebuilt = inner.text;
  if (leadImages) {
    rebuilt = rebuilt ? `${leadImages}${rebuilt}` : leadImages.trim();
  }
  if (trailImages) {
    rebuilt = rebuilt ? `${rebuilt}${trailImages}` : trailImages.trim();
  }
  if (fileSuffix) {
    rebuilt = rebuilt ? `${rebuilt}${fileSuffix}` : fileSuffix.trim();
  }
  return { text: rebuilt.trim(), stripped: true };
}

/**
 * Returns true when the entire trimmed message consists solely of one or more complete
 * internal terminal notification wrappers (`<hc>...</hc>` or `<hc ...>...</hc>`),
 * such as `<hc>t17m exited (exit 0). Read: hc read t17m</hc>`.
 *
 * Ordinary user messages that merely mention `<hc>` or include `<hc>...</hc>` inside prose
 * return `false` so normal conversations are never misfiltered.
 */
export function isInternalHcNotification(raw?: string | null): boolean {
  let rest = String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  if (!rest || !HC_OPEN_TAG_RE.test(rest)) return false;
  let count = 0;
  while (rest.length > 0) {
    const openMatch = HC_OPEN_TAG_RE.exec(rest);
    if (!openMatch) return false;
    const afterOpen = rest.slice(openMatch[0].length);
    const closeMatch = HC_CLOSE_TAG_RE.exec(afterOpen);
    if (!closeMatch) return false;
    count += 1;
    rest = afterOpen.slice(closeMatch.index + closeMatch[0].length).trim();
  }
  return count > 0;
}

function inspectUserMessageEnvelope(raw?: string | null): { text: string; hadPastedWrapper: boolean } {
  let text = String(raw ?? '').replace(/\r\n?/g, '\n');
  if (!text.trim()) return { text: '', hadPastedWrapper: false };

  text = text.replace(INTERNAL_PM_PROTOCOL_TAIL_RE, '');
  text = stripEmbeddedEnvAnchors(text);

  const unwrapped = stripPastedContentWrapper(text);
  text = unwrapped.text;
  if (unwrapped.stripped && text) {
    text = text.replace(INTERNAL_PM_PROTOCOL_TAIL_RE, '');
    text = stripEmbeddedEnvAnchors(text);
  }

  const trimmed = text.trim();
  if (isInternalHcNotification(trimmed)) {
    return { text: '', hadPastedWrapper: unwrapped.stripped };
  }
  return { text: trimmed, hadPastedWrapper: unwrapped.stripped };
}

/**
 * Defensively strips leaked internal protocol headers and CLI paste wrappers from a user message
 * before display or matching:
 * 1. Leading, inline, or trailing `#env_<hex>_<hex>` anchor markers (preserving a single newline separator
 *    when two queued user messages were glued together with an inline `#env_...` anchor).
 * 2. Inline or trailing internal `pm.py` protocol injection blocks carrying a real `#env_<hex>_<hex>` anchor
 *    (such as `[from pm.py supervisor #env_...]` or `[from pm.py deliver] ... #env_...`), including when
 *    concatenated directly onto user text without a newline.
 * 3. Outermost CLI bracketed-paste wrappers (`<pasted_content ...>...</pasted_content>`), including when
 *    accompanied by `[Pasted text #N ...]`, `[Image #N]`, or trailing attachment path lines.
 * 4. Standalone internal terminal notifications wrapped entirely in `<hc>...</hc>` or `<hc ...>...</hc>`.
 *
 * Normal user bracket text (e.g. `[TODO]`, `[方括号]`), prose or code blocks mentioning literal
 * `[from pm.py supervisor]`, `<hc>`, or `<pasted_content>`, and non-anchor `#env_...` tokens are left untouched.
 * Returns `''` when the entire message was an internal protocol injection or `<hc>` notification.
 */
export function stripUserMessageEnvelope(raw?: string | null): string {
  return inspectUserMessageEnvelope(raw).text;
}

function isDuplicateLoggedUserEcho(
  prev: UserMessageBlock,
  cur: {
    rawText?: string | null;
    sanitized: string;
    hadPastedWrapper: boolean;
    explicitIds: string[];
    files: string[];
    atMs?: number;
  },
): boolean {
  const prevId = prev.msgId ? String(prev.msgId) : '';
  const sameCausalId = Boolean(prevId && cur.explicitIds.length > 0 && cur.explicitIds.includes(prevId));
  if (prevId && cur.explicitIds.length > 0 && !sameCausalId) return false;

  const isUntagged = cur.explicitIds.length === 0;
  const isAttachmentStrippedEcho =
    isUntagged &&
    Boolean(prevId) &&
    prev.files.length > 0 &&
    (cur.files.length === 0 || /\[Image #\d+\]/.test(cur.sanitized));

  if (!sameCausalId && !(isUntagged && cur.hadPastedWrapper) && !isAttachmentStrippedEcho) {
    return false;
  }

  if (!sameCausalId && prev.atMs && cur.atMs) {
    const delta = cur.atMs - prev.atMs;
    const maxWindowMs = cur.hadPastedWrapper ? PASTED_ECHO_DEDUP_WINDOW_MS : ATTACHMENT_ECHO_DEDUP_WINDOW_MS;
    if (delta < -ECHO_DEDUP_CLOCK_SKEW_MS || delta > maxWindowMs) return false;
  }

  return sameMessage(cur.rawText, prev.rawText);
}

function withoutImageMarks(message: string): string {
  return String(message ?? '').replace(IMAGE_MARK_RE, '');
}

function wordsOfMessage(message: string): string {
  const { text, files } = splitMessageAttachments(withoutImageMarks(message));
  if (files.length) return squash(text);
  // Some old echoes append paths directly to the caption, without a blank line.
  const lines = text.split('\n');
  while (lines.length > 1 && isAbsoluteAttachmentPath(lines[lines.length - 1])) {
    lines.pop();
  }
  const words = squash(lines.join('\n'));
  return FILES_ONLY_LABELS.includes(words) ? '' : words;
}

export function sameMessage(logged?: string | null, sent?: string | null): boolean {
  const rawLogged = String(logged ?? '').replace(/\r\n?/g, '\n');
  const a = stripUserMessageEnvelope(rawLogged);
  if (!a && rawLogged.trim()) return false;
  const b = String(sent ?? '').replace(/\r\n?/g, '\n');
  if (a === b) return true;
  const sentFiles = splitMessageAttachments(b).files;
  if (!sentFiles.length) return squash(a) === squash(b);
  const loggedFiles = splitMessageAttachments(withoutImageMarks(a)).files;
  if (loggedFiles.length && (
    loggedFiles.length !== sentFiles.length || loggedFiles.some((path, i) => path !== sentFiles[i])
  )) return false;
  return wordsOfMessage(a) === wordsOfMessage(b);
}

function codePointLength(str: string): number {
  let n = 0;
  for (const _ of str) n++;
  return n;
}

export function sameReceiptMessage(receipt?: Partial<LogReceipt> | null, sent?: string | null): boolean {
  if (!receipt || typeof receipt !== 'object') return false;
  const rText = stripUserMessageEnvelope(receipt.text);
  const sText = stripUserMessageEnvelope(sent);
  if (!rText || !sText) return false;
  if (!receipt.truncated) return sameMessage(rText, sText);
  const normSent = squash(sText);
  const normRec = squash(rText);
  if (normSent.startsWith(normRec) && (!receipt.len || codePointLength(normSent) === Number(receipt.len))) {
    return true;
  }
  return splitMessageAttachments(sText).files.length > 0 && wordsOfMessage(sText).startsWith(wordsOfMessage(rText));
}

function pendingCausalId(p: Partial<PendingMessage>): string {
  return String(p.clientMsgId ?? p.msgId ?? '').trim();
}

function bubbleMatchesCausalId(
  p: Partial<PendingMessage>,
  obj?: { msg_id?: unknown; client_msg_id?: unknown; msg_ids?: unknown } | null,
): boolean {
  const id = pendingCausalId(p);
  if (!id || !obj || typeof obj !== 'object') return false;
  if (obj.msg_id && String(obj.msg_id) === id) return true;
  if (obj.client_msg_id && String(obj.client_msg_id) === id) return true;
  if (Array.isArray(obj.msg_ids) && obj.msg_ids.some((x) => String(x) === id)) return true;
  return false;
}

function hasDifferentCausalId(
  p: Partial<PendingMessage>,
  obj?: { msg_id?: unknown; client_msg_id?: unknown; msg_ids?: unknown } | null,
): boolean {
  const id = pendingCausalId(p);
  if (!id || !obj || typeof obj !== 'object') return false;
  const single = obj.msg_id ?? obj.client_msg_id;
  if (single) return String(single) !== id;
  if (Array.isArray(obj.msg_ids) && obj.msg_ids.length > 0) {
    return !obj.msg_ids.some((x) => String(x) === id);
  }
  return false;
}

/**
 * Matches an ordered subsequence of >= 2 pending bubbles against a single `\n`-coalesced message
 * (e.g., when an agent combines multiple inputs sent during a busy turn).
 */
export function matchCoalescedBubbles<T extends { text: string }>(
  loggedText: string,
  candidates: T[],
  opts: { truncated?: boolean } = {},
): T[] | null {
  const raw = String(loggedText ?? '');
  if (!raw.trim() || !Array.isArray(candidates) || candidates.length < 2) return null;

  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const n = lines.length;
  if (n < 2 || n > 240) return null;

  const memo = new Map<string, T[] | null>();
  const solve = (lineIdx: number, candStart: number, pickedCount: number): T[] | null => {
    while (lineIdx < n && !lines[lineIdx].trim()) lineIdx++;
    if (lineIdx >= n) return pickedCount >= 2 ? [] : null;
    const stateKey = `${lineIdx}:${candStart}:${pickedCount > 0 ? 1 : 0}`;
    if (memo.has(stateKey)) return memo.get(stateKey)!;

    for (let endLine = lineIdx + 1; endLine <= n; endLine++) {
      const seg = lines.slice(lineIdx, endLine).join('\n').trim();
      if (!seg) continue;
      let rem = endLine;
      while (rem < n && !lines[rem].trim()) rem++;
      const isLastSeg = rem >= n;
      for (let ci = candStart; ci < candidates.length; ci++) {
        const cand = candidates[ci];
        const ok =
          isLastSeg && opts.truncated
            ? sameReceiptMessage({ text: seg, truncated: true }, cand.text)
            : sameMessage(seg, cand.text);
        if (!ok) continue;
        const rest = solve(rem, ci + 1, pickedCount + 1);
        if (rest !== null) {
          const ans = [cand, ...rest];
          memo.set(stateKey, ans);
          return ans;
        }
      }
    }
    memo.set(stateKey, null);
    return null;
  };

  return solve(0, 0, 0);
}

const FAILED_LEGACY_ECHO_MAX_WINDOW_MS = 10 * 60_000;

function isPendingFailed(p: PendingMessage): boolean {
  return p.status === 'failed' || Boolean(p.failed || p.error);
}

function pendingMinAtMs(p: PendingMessage): number {
  const isReceived = p.status === 'received' || Boolean(p.received);
  const isQueued = p.status === 'queued' || Boolean(p.queued);
  const strictWindow = Boolean(
    isPendingFailed(p) || p.timedOut || p.verifying || isReceived || (isQueued && p.requeuedFromSend),
  );
  if (isReceived) {
    return Math.floor((Number(p.receiptAt) || Number(p.sentAt) || 0) / 1000) * 1000;
  }
  if (strictWindow) {
    return Math.floor((Number(p.sentAt) || 0) / 1000) * 1000 - 2000;
  }
  return (Number(p.sentAt) || 0) - 60_000;
}

function pendingWithinEchoWindow(p: PendingMessage, evMs: number): boolean {
  const minAt = pendingMinAtMs(p);
  if (evMs <= 0 || minAt <= 0) return true;
  if (evMs < minAt) return false;
  if (isPendingFailed(p)) {
    const anchor = Math.max(Number(p.failedAt) || 0, Number(p.sentAt) || 0);
    if (anchor > 0 && evMs > anchor + FAILED_LEGACY_ECHO_MAX_WINDOW_MS) return false;
  }
  return true;
}

function isHardUnsentQueued(p: PendingMessage): boolean {
  const queued = p.status === 'queued' || Boolean(p.queued);
  return queued && !p.requeuedFromSend && !p.serverQueued && !pendingCausalId(p);
}

// Old logs can lack both message IDs and sequence numbers. In that case count
// identical rows at the same time so a second actual echo can still settle a send.
export function legacyEchoKeys(events: LedgerEvent[]): Map<number, string> {
  const keys = new Map<number, string>();
  const occurrences = new Map<string, number>();
  events.forEach((event, index) => {
    if ((event?.type ?? event?.kind) !== 'user') return;
    if (event.msg_id || event.client_msg_id || (Array.isArray(event.msg_ids) && event.msg_ids.length)) return;
    if (event.seq != null) {
      keys.set(index, `seq:${event.seq}`);
      return;
    }
    if (event.offset != null) {
      keys.set(index, `offset:${event.offset}`);
      return;
    }
    const signature = JSON.stringify([
      event.at ?? event.ts ?? event.at_ms ?? event.ts_ms,
      String(event.text ?? '').replace(/\r\n?/g, '\n'),
    ]);
    const count = (occurrences.get(signature) ?? 0) + 1;
    occurrences.set(signature, count);
    keys.set(index, `${count}:${signature}`);
  });
  return keys;
}

export function snapshotLegacyEchoes(events: LedgerEvent[], previous?: ReadonlySet<string>): ReadonlySet<string> {
  const excluded = new Set(previous);
  for (const key of legacyEchoKeys(events).values()) excluded.add(key);
  return excluded;
}

function matchPending(
  pending: PendingMessage[],
  events: LedgerEvent[],
  opts: { clockOffsetMs?: number; provisional?: boolean },
): { pending: PendingMessage[]; settled: PendingMessage[]; echoes: Map<string, LedgerEvent> } {
  const src = Array.isArray(pending) ? pending : [];
  const evList = Array.isArray(events) ? events : [];
  const echoes = new Map<string, LedgerEvent>();
  if (!src.length || !evList.length) return { pending: src, settled: [], echoes };

  const clockOffsetMs = opts.clockOffsetMs ?? 0;
  const settledSet = new Set<PendingMessage>();
  const usedEvents = new Set<number>();

  // Pass 1: Causal client_msg_id / msg_id / msg_ids match (zero clock assumptions)
  for (let n = 0; n < evList.length; n++) {
    const e = evList[n];
    const type = e?.type ?? e?.kind;
    if (type !== 'user') continue;
    if (!e.msg_id && !e.client_msg_id && !Array.isArray(e.msg_ids)) continue;

    let matchedAny = false;
    for (const p of src) {
      if (!p || settledSet.has(p)) continue;
      if (bubbleMatchesCausalId(p, e)) {
        echoes.set(p.clientMsgId, e);
        settledSet.add(p);
        matchedAny = true;
        if (!Array.isArray(e.msg_ids)) break;
      }
    }
    if (matchedAny) usedEvents.add(n);
  }

  const echoKeys = legacyEchoKeys(evList);
  const canClaimEcho = (p: PendingMessage, index: number) => {
    // Rendering may coalesce an early untagged row; keep an actively in-flight send in the
    // store until the command returns so a positioned ACK can still correct that guess.
    if (!opts.provisional && p.inFlight && p.inFlightAt !== undefined) return false;
    if (p.seq !== undefined || p.offset !== undefined) return false;
    const key = echoKeys.get(index);
    return !key || !p.excludedEchoes?.has(key);
  };

  for (const p of src) {
    if (settledSet.has(p) || (p.seq === undefined && p.offset === undefined) || isHardUnsentQueued(p)) continue;
    for (const [index] of echoKeys) {
      if (usedEvents.has(index)) continue;
      const event = evList[index];
      const matches = p.offset !== undefined && event.offset != null
        ? p.offset === event.offset : p.seq !== undefined && p.seq === event.seq;
      if (!matches) continue;
      echoes.set(p.clientMsgId, event);
      usedEvents.add(index);
      settledSet.add(p);
      break;
    }
  }

  // Pass 2: 1-to-1 text + UTC timestamp match (skipping events carrying a different causal ID).
  // Active sends claim echoes before failed sends so a later retry/send keeps its own match.
  const pass2Order = [
    ...src.filter((p) => p && !isPendingFailed(p)),
    ...src.filter((p) => p && isPendingFailed(p)),
  ];
  for (const p of pass2Order) {
    if (!p || settledSet.has(p) || isHardUnsentQueued(p)) continue;
    const hitIdx = evList.findIndex((e, idx) => {
      if (usedEvents.has(idx) || !canClaimEcho(p, idx)) return false;
      const type = e?.type ?? e?.kind;
      if (type !== 'user' || hasDifferentCausalId(p, e)) return false;
      if (!sameMessage(e.text, p.text)) return false;
      const evMs = eventTimeUtcMs(e, clockOffsetMs);
      return pendingWithinEchoWindow(p, evMs);
    });
    if (hitIdx >= 0) {
      echoes.set(p.clientMsgId, evList[hitIdx]);
      usedEvents.add(hitIdx);
      settledSet.add(p);
    }
  }

  // Pass 3: N-to-1 coalesced multi-message match
  const remaining = src.filter((p) => p && !settledSet.has(p));
  if (remaining.length >= 2) {
    for (let n = 0; n < evList.length; n++) {
      if (usedEvents.has(n)) continue;
      const e = evList[n];
      const type = e?.type ?? e?.kind;
      const eText = type === 'user' ? stripUserMessageEnvelope(e.text) : '';
      if (type !== 'user' || !eText.includes('\n')) continue;
      const evMs = eventTimeUtcMs(e, clockOffsetMs);
      const eligible = src.filter(
        (p) =>
          p &&
          !settledSet.has(p) &&
          canClaimEcho(p, n) &&
          !isHardUnsentQueued(p) &&
          !hasDifferentCausalId(p, e) &&
          pendingWithinEchoWindow(p, evMs),
      );
      if (eligible.length < 2) continue;
      const group = matchCoalescedBubbles(eText, eligible);
      if (group && group.length >= 2) {
        usedEvents.add(n);
        for (const hit of group) {
          echoes.set(hit.clientMsgId, e);
          settledSet.add(hit);
        }
      }
    }
  }

  if (!settledSet.size) return { pending: src, settled: [], echoes };
  const claimed: string[] = [];
  for (const index of usedEvents) {
    const key = echoKeys.get(index);
    if (key) claimed.push(key);
  }
  const next = src.filter(p => !settledSet.has(p)).map(p =>
    claimed.length ? { ...p, excludedEchoes: new Set([...(p.excludedEchoes ?? []), ...claimed]) } : p,
  );
  return { pending: next, settled: src.filter(p => settledSet.has(p)), echoes };
}

export function settlePending(
  pending: PendingMessage[] = [],
  events: LedgerEvent[] = [],
  opts: { clockOffsetMs?: number } = {},
): PendingMessage[] {
  return matchPending(pending, events, opts).pending;
}

export function receiptsFromTurn2Inbox(turn2: unknown): LogReceipt[] {
  if (!turn2 || typeof turn2 !== 'object') return [];
  const inbox = Array.isArray((turn2 as { inbox?: unknown[] }).inbox)
    ? (turn2 as { inbox: Array<Record<string, unknown>> }).inbox
    : [];
  const out: LogReceipt[] = [];
  for (const item of inbox) {
    if (!item || typeof item !== 'object') continue;
    if (item.kind && item.kind !== 'user') continue;
    if (!hasConsumptionReceipt(item)) continue;
    const msgId = String(item.id ?? item.msg_id ?? item.client_msg_id ?? '').trim();
    if (!msgId) continue;
    const rawMs = Number(item.consumed_ms ?? 0);
    out.push({
      msg_id: msgId,
      at_ms: Number.isFinite(rawMs) && rawMs > 0 ? rawMs : 0,
      from_inbox: true,
    });
  }
  return out;
}

function normalizeReceiptsInput(
  logReceipts?: LogReceipt[] | { receipts?: LogReceipt[]; turn2?: unknown; inbox?: unknown[] } | null,
  extraTurn2?: unknown,
): LogReceipt[] {
  let base: LogReceipt[] = [];
  let turn2Obj: unknown = extraTurn2;

  if (Array.isArray(logReceipts)) {
    base = logReceipts;
  } else if (logReceipts && typeof logReceipts === 'object') {
    if (Array.isArray(logReceipts.receipts)) base = logReceipts.receipts;
    if (logReceipts.turn2) turn2Obj = logReceipts.turn2;
    else if (Array.isArray(logReceipts.inbox)) turn2Obj = logReceipts;
  }

  const fromInbox = receiptsFromTurn2Inbox(turn2Obj);
  const out: LogReceipt[] = [];
  const seen = new Set<string>();
  for (const r of [...fromInbox, ...base]) {
    if (!r || typeof r !== 'object') continue;
    const id = r.msg_id || r.client_msg_id;
    const key = id ? `id:${id}` : `${r.at_ms ?? r.at ?? ''}\0${r.digest ?? r.text ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

export interface ReconcileOptions {
  pickedUp?: ReadonlySet<string>;
  pmAddress?: string;
  pmSession?: string;
  pmWorking?: boolean;
  pmStarting?: boolean;
  flushingQueue?: boolean;
  logReady?: boolean;
  remote?: boolean;
  lang?: Lang | string;
  logFreshFrom?: number;
  turn2?: unknown;
  clockOffsetMs?: number;
  confirmIdleMs?: number;
  swapWaitMs?: number;
}

export interface ReconcileResult {
  echoes: Map<string, LedgerEvent>;
  pending: PendingMessage[];
  settled: PendingMessage[];
  confirmed: PendingMessage[];
  requeued: PendingMessage[];
  failed: PendingMessage[];
  needsFollowup: boolean;
}

/**
 * Reconciles optimistic `PendingMessage` items against `conversation.jsonl` events,
 * `logReceipts` / `turn2` inbox receipts, PM terminal swaps, and idle confirmation timeouts.
 */
export function reconcilePendingSends(
  pending: PendingMessage[] = [],
  events: LedgerEvent[] = [],
  logReceipts: LogReceipt[] | { receipts?: LogReceipt[]; turn2?: unknown; inbox?: unknown[] } | null = [],
  nowMs: number = Date.now(),
  options: ReconcileOptions = {},
): ReconcileResult {
  const clockOffsetMs = options.clockOffsetMs ?? 0;
  const lang = normalizeLang(options.lang);
  const confirmIdleMs =
    options.confirmIdleMs ?? (options.remote ? SEND_CONFIRM_REMOTE_IDLE_MS : SEND_CONFIRM_IDLE_MS);
  const swapWaitMs = options.swapWaitMs ?? PM_SWAP_WAIT_MS;
  const logReady = options.logReady !== false;

  const { pending: base, settled, echoes } = matchPending(pending, events, { clockOffsetMs });
  if (!base.length) {
    return {
      echoes,
      pending: base,
      settled,
      confirmed: [],
      requeued: [],
      failed: [],
      needsFollowup: false,
    };
  }

  const receiptList = normalizeReceiptsInput(logReceipts, options.turn2);
  const usedReceiptIdx = new Set<number>();

  // Mark receipts already accounted for by logged user events
  for (const e of events) {
    if ((e?.type ?? e?.kind) !== 'user') continue;
    const eMs = eventTimeUtcMs(e, clockOffsetMs);
    for (let ri = 0; ri < receiptList.length; ri++) {
      if (usedReceiptIdx.has(ri)) continue;
      const r = receiptList[ri];
      const eId = e.msg_id ?? e.client_msg_id;
      const rId = r.msg_id ?? r.client_msg_id;
      if (eId && (rId === eId || (Array.isArray(r.msg_ids) && r.msg_ids.includes(String(eId))))) {
        usedReceiptIdx.add(ri);
        break;
      }
      if (eMs > 0 && sameReceiptMessage(r, e.text)) {
        const rMs = Number(r.at_ms) || eventTimeUtcMs(r, clockOffsetMs);
        if (rMs > 0 && eMs >= Math.floor(rMs / 1000) * 1000 - 2000 && eMs <= rMs + 60_000) {
          usedReceiptIdx.add(ri);
          break;
        }
      }
    }
  }

  const findUnusedReceipt = (bubble: PendingMessage): { index: number; atMs: number } | null => {
    const sentAt = Number(bubble.sentAt) || 0;
    for (let i = 0; i < receiptList.length; i++) {
      if (usedReceiptIdx.has(i)) continue;
      const r = receiptList[i];
      const causalHit = bubbleMatchesCausalId(bubble, r);
      if (!causalHit && hasDifferentCausalId(bubble, r)) continue;
      if (!causalHit && !sameReceiptMessage(r, bubble.text)) continue;
      const hasMs = Number.isFinite(Number(r.at_ms)) && Number(r.at_ms) > 0;
      const rMs = hasMs ? Number(r.at_ms) : eventTimeUtcMs(r, clockOffsetMs);
      if (!causalHit && sentAt > 0 && rMs > 0) {
        const minAt = hasMs ? sentAt : Math.floor(sentAt / 1000) * 1000;
        if (rMs < minAt) continue;
      }
      if (!Array.isArray(r.msg_ids) || r.msg_ids.length <= 1) usedReceiptIdx.add(i);
      return { index: i, atMs: rMs };
    }
    return null;
  };

  for (const p of base) {
    if (p.status === 'received' || p.received) {
      findUnusedReceipt(p);
    }
  }

  const turn2Obj =
    options.turn2 ??
    (!Array.isArray(logReceipts) && logReceipts && typeof logReceipts === 'object'
      ? logReceipts.turn2 ?? (Array.isArray(logReceipts.inbox) ? logReceipts : undefined)
      : undefined);
  const inboxItems: PmMailItem[] =
    turn2Obj && typeof turn2Obj === 'object' && Array.isArray((turn2Obj as { inbox?: unknown[] }).inbox)
      ? ((turn2Obj as { inbox: PmMailItem[] }).inbox)
      : [];

  // Coalesced receipt matching for 2+ pending bubbles
  const coalescedHits = new Map<PendingMessage, { atMs: number }>();
  if (base.length >= 2 && receiptList.length > 0) {
    for (let i = 0; i < receiptList.length; i++) {
      if (usedReceiptIdx.has(i)) continue;
      const r = receiptList[i];
      if (!String(r.text ?? '').includes('\n')) continue;
      const rMs = Number(r.at_ms) || eventTimeUtcMs(r, clockOffsetMs);
      const elig = base.filter(
        (b) =>
          b.status !== 'received' &&
          !b.received &&
          !isHardUnsentQueued(b) &&
          !hasDifferentCausalId(b, r),
      );
      if (elig.length < 2) continue;
      const group = matchCoalescedBubbles(String(r.text ?? ''), elig, { truncated: Boolean(r.truncated) });
      if (group && group.length >= 2) {
        usedReceiptIdx.add(i);
        for (const b of group) coalescedHits.set(b, { atMs: rMs });
      }
    }
  }

  const confirmed: PendingMessage[] = [];
  const requeued: PendingMessage[] = [];
  const failed: PendingMessage[] = [];
  let changed = base !== pending;
  let needsFollowup = false;

  const next = base.map((p) => {
    if (!p || p.status === 'received' || p.received) return p;

    const isFailed = isPendingFailed(p);
    const isQueued = p.status === 'queued' || Boolean(p.queued);
    const canConfirm =
      !isQueued || Boolean(p.requeuedFromSend) || Boolean(p.serverQueued) || Boolean(pendingCausalId(p));

    if (canConfirm && receiptList.length > 0) {
      const hit = coalescedHits.get(p) || findUnusedReceipt(p);
      if (hit) {
        changed = true;
        const updated: PendingMessage = {
          ...p,
          status: 'received',
          received: true,
          receiptAt: hit.atMs > 0 ? hit.atMs : nowMs,
          queued: false,
          inFlight: false,
          inFlightAt: undefined,
          failed: '',
          error: '',
          timedOut: false,
          verifying: false,
          deliveredAt: 0,
          idleSince: 0,
        };
        confirmed.push(updated);
        return updated;
      }
    }

    // If a client network error marked the bubble failed, but the server's turn2 inbox
    // already holds a live non-failed entry for this exact message ID, recover it immediately.
    if (isFailed && inboxItems.length > 0) {
      const liveMail = inboxItems.find(
        (item) =>
          item &&
          (!item.kind || item.kind === 'user') &&
          bubbleMatchesCausalId(p, {
            msg_id: item.id ?? item.msg_id,
            client_msg_id: item.client_msg_id,
          }) &&
          ['accepted', 'queued', 'typed', 'delivered', 'answered'].includes(String(item.state ?? '')) &&
          item.reason !== 'endpoint_gone' &&
          item.hold_reason !== 'endpoint_gone',
      );
      if (liveMail) {
        const stage = pmDeliveryStage(liveMail) ?? 'pmDelivered';
        const serverQueued = liveMail.state === 'accepted' || liveMail.state === 'queued';
        const queued = serverQueued && stage !== 'pmRead' && stage !== 'pmDelivered';
        changed = true;
        const recovered: PendingMessage = {
          ...p,
          status: queued ? 'queued' : 'delivered',
          deliveryStage: stage,
          pickedUp: liveMail.state === 'answered' ? true : p.pickedUp,
          serverQueued,
          queued,
          inFlight: false,
          inFlightAt: undefined,
          deliveredAt: Number(p.deliveredAt) || nowMs,
          failed: '',
          error: '',
          failedAt: 0,
          timedOut: false,
        };
        return recovered;
      }
    }

    if (isFailed) return p;
    if (p.status === 'delivered' && (p.serverQueued || p.seq !== undefined || p.offset !== undefined ||
        options.pickedUp?.has(p.clientMsgId))) return p;

    if (p.verifying) {
      const since = Number(p.verifySince) || 0;
      if ((logReady && (options.logFreshFrom ?? 0) >= since && since > 0) || nowMs - since >= RESEND_VERIFY_WAIT_MS) {
        changed = true;
        const updated: PendingMessage = {
          ...p,
          status: 'queued',
          queued: true,
          verifying: false,
          verifySince: 0,
          inFlight: false,
          requeuedFromSend: true,
          deliveredAt: 0,
          idleSince: 0,
        };
        requeued.push(updated);
        return updated;
      }
      needsFollowup = true;
      return p;
    }

    if (isQueued) {
      if ((p.swapWaitSince ?? 0) > 0) {
        if (options.pmAddress) {
          changed = true;
          return { ...p, swapWaitSince: 0 };
        }
        if (!options.pmStarting && nowMs - (p.swapWaitSince ?? 0) >= swapWaitMs) {
          changed = true;
          const errMsg = t(lang, 'pmOfflineFailed');
          const updated: PendingMessage = {
            ...p,
            status: 'failed',
            queued: false,
            inFlight: false,
            inFlightAt: undefined,
            swapWaitSince: 0,
            failed: errMsg,
            error: errMsg,
            failedAt: nowMs,
          };
          failed.push(updated);
          return updated;
        }
        needsFollowup = true;
      }
      return p;
    }

    if (p.inFlight) {
      const started = Number(p.inFlightAt) || Number(p.sentAt) || 0;
      if (started > 0 && !options.pmWorking && !options.flushingQueue && nowMs - started >= SEND_INFLIGHT_STUCK_MS) {
        changed = true;
        const errMsg = t(lang, 'unsureSend');
        const updated: PendingMessage = {
          ...p,
          status: 'failed',
          queued: false,
          inFlight: false,
          inFlightAt: undefined,
          failed: errMsg,
          error: errMsg,
          failedAt: nowMs,
          timedOut: true,
        };
        failed.push(updated);
        return updated;
      }
      needsFollowup = true;
      return p;
    }

    const deliveredAt = Number(p.deliveredAt) || (p.status === 'sending' ? Number(p.sentAt) || 0 : 0);
    if (!(deliveredAt > 0)) return p;

    const terminalSwapped = Boolean(p.sentTo && options.pmAddress && options.pmAddress !== p.sentTo);
    if (terminalSwapped && logReady) {
      changed = true;
      const updated: PendingMessage = {
        ...p,
        status: 'queued',
        queued: true,
        inFlight: false,
        requeuedFromSend: true,
        deliveredAt: 0,
        sentTo: '',
        idleSince: 0,
        swapHandledAt: nowMs,
      };
      requeued.push(updated);
      return updated;
    }

    const turnEndedAfter = events.some(
      (e) =>
        (e?.type ?? e?.kind) === 'pm' &&
        !e.notice &&
        !isSeatReloadNoticeEvent(e) &&
        eventTimeUtcMs(e, clockOffsetMs) >= deliveredAt + 3000,
    );
    const busyTurn = Boolean(options.pmWorking) && !turnEndedAfter;
    const idleSince = busyTurn ? 0 : (Number(p.idleSince) > 0 ? Number(p.idleSince) : nowMs);
    const idleExpired = !busyTurn && idleSince > 0 && nowMs - idleSince >= confirmIdleMs;

    if (idleExpired && logReady) {
      changed = true;
      const errMsg = t(lang, p.unsure ? 'unsureSend' : 'unconfirmedSend');
      const updated: PendingMessage = {
        ...p,
        status: 'failed',
        queued: false,
        inFlight: false,
        inFlightAt: undefined,
        deliveredAt: 0,
        idleSince: 0,
        failed: errMsg,
        error: errMsg,
        failedAt: nowMs,
        timedOut: true,
      };
      failed.push(updated);
      return updated;
    }

    needsFollowup = true;
    if (idleSince !== (p.idleSince ?? 0)) {
      changed = true;
      return { ...p, idleSince };
    }
    return p;
  });

  return {
    echoes,
    pending: changed ? next : base,
    settled,
    confirmed,
    requeued,
    failed,
    needsFollowup,
  };
}

// ---- Structured Conversation Timeline, Turns, Questions & Bell --------------

export interface AboutThreadRef {
  key: string;
  task: string;
  number?: number;
  numTag: string;
  title: string;
  by: string;
}

export interface ThreadSpawnRow {
  task: string;
  number?: number;
  numTag: string;
  title: string;
  status: string;
  tone: ThreadTone;
  waiting: boolean;
  answered?: boolean;
  offline?: boolean;
  closed: boolean;
  cleanup: boolean;
  latest: string;
}

export interface QuestionSubItem {
  header: string;
  question: string;
  options: string[];
  optionNotes: string[];
  recommended: boolean;
  recommendedIndex: number;
  multiSelect?: boolean;
  /** Optional 0-based wizard step index (e.g. 1 for `Question 2/3`). */
  questionIndex?: number;
}

export interface QuestionSubmissionItem {
  questionIndex: number;
  questionText: string;
  optionIndices: number[];
  optionLabels: string[];
  customText?: string;
  multiSelect?: boolean;
}

export interface QuestionCardPart {
  kind: 'question';
  key: string;
  at: string;
  atMs?: number;
  task: string;
  number?: number;
  numTag: string;
  title: string;
  text: string;
  options: string[];
  optionNotes: string[];
  notes: string[];
  recommended: boolean;
  recommendedIndex: number;
  multiSelect?: boolean;
  /** Optional 0-based wizard step index for single-step cards (e.g. 1 for `Question 2/3`). */
  questionIndex?: number;
  questions?: QuestionSubItem[];
  open: boolean;
  chosen: number;
  answered?: boolean;
  answeredSummary?: string;
  handledByPm?: boolean;
  links: ParsedInlineLink[];
}

export interface DecisionPart {
  kind: 'decision';
  key: string;
  at: string;
  atMs?: number;
  text: string;
  quote: string;
}

export interface ThreadsGroupPart {
  kind: 'threads';
  key: string;
  at: string;
  atMs?: number;
  rows: ThreadSpawnRow[];
}

export interface PmReplyPart {
  kind: 'pm';
  key: string;
  at: string;
  atMs?: number;
  by: string;
  text: string;
  decoratedText: string;
  lead: string;
  long: boolean;
  folded: boolean;
  canFold: boolean;
  links: ParsedInlineLink[];
}

export type TurnActivityPart = ThreadsGroupPart | QuestionCardPart | DecisionPart;
export type TimelinePart =
  | ({ kind: 'about' } & AboutThreadRef)
  | PmReplyPart
  | TurnActivityPart
  | { kind: 'typing'; key: 'typing' };

export interface ConversationTurn {
  kind: 'turn';
  key: string;
  bare: boolean;
  aboutThreads: AboutThreadRef[];
  reply: PmReplyPart | null;
  activities: TurnActivityPart[];
  parts: TimelinePart[];
}

export interface DayDividerBlock {
  kind: 'day';
  key: string;
  date: string;
  label: string;
  today: boolean;
}

export interface UserMessageBlock {
  kind: 'user';
  key: string;
  at: string;
  atMs?: number;
  rawText: string;
  text: string;
  quotes: QuoteItem[];
  files: string[];
  msgId?: string;
  deliveryStage?: PmDeliveryStage;
  pending: boolean;
  queued?: boolean;
  queuedReason?: string;
  received?: boolean;
  failed: string;
  unconfirmed?: boolean;
  answers?: string;
}

export interface IncidentTimelineBlock {
  kind: 'incident';
  key: string;
  incidentKey: string;
  at: string;
  atMs?: number;
  status: string;
  stage: number;
  step: string;
  label: string;
  detail: string;
  tone: 'muted' | 'resolved' | 'alert' | 'recovering' | 'resumed';
  folded: boolean;
  count: number;
  resumed?: boolean;
}

export interface ReminderCardItem {
  item: string;
  kind:
    | 'quick_session'
    | 'proposal'
    | 'pending_confirmation'
    | 'discussion'
    | 'approval'
    | 'task'
    | 'notice'
    | string;
  title: string;
  text?: string;
  quickId?: string;
  taskId?: string;
  discussionId?: string;
  number?: number;
  idleHours?: number;
  sinceMs?: number;
  approvalId?: string;
  requester?: string;
  tool?: string;
  risk?: string;
  reason?: string;
  fingerprint?: string;
  expiresMs?: number;
}

const APPROVAL_ID_RE = /^ap-[a-f0-9]{10}$/;

/**
 * Extracts the exact command / arguments block from a pmlib approval `request_card` text
 * as a display-only fallback before live `pmApprovalGet` resolves.
 */
export function extractApprovalArgsFromCardText(text?: string | null): string {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!raw.trim()) return '';
  const startMatch = raw.match(
    /(?:^|\n)(?:Arguments \(exactly what runs if you approve\):|参数（批准后按此原样执行）：)\n/,
  );
  if (!startMatch || startMatch.index === undefined) return '';
  const afterStart = raw.slice(startMatch.index + startMatch[0].length);
  const endMatch = afterStart.match(/\n(?:Fingerprint [a-f0-9]|指纹 [a-f0-9]|Answer in your own terminal:|请在你自己的终端里答复：)/);
  const block = endMatch && endMatch.index !== undefined ? afterStart.slice(0, endMatch.index) : afterStart;
  return block.trim();
}

export function isValidApprovalId(raw?: string | null): boolean {
  return APPROVAL_ID_RE.test(String(raw ?? '').trim());
}

export interface ReminderCardAction {
  id: string;
  args: string[];
}

export interface ReminderTimelineBlock {
  kind: 'reminder';
  key: string;
  cardId: string;
  topic: string;
  priority: string;
  at: string;
  atMs?: number;
  title: string;
  text: string;
  items: ReminderCardItem[];
  failedCards: Array<{ title: string; topic: string }>;
  actions: ReminderCardAction[];
}

export type SystemNoticeKind = 'seat_reloaded';

export interface SystemNoticeTimelineBlock {
  kind: 'system_notice';
  key: string;
  noticeKind: SystemNoticeKind;
  at: string;
  atMs?: number;
  label: string;
  reason?: string;
  rawText?: string;
}

export interface TypingTimelineBlock {
  kind: 'typing';
  key: 'typing';
}

export type TimelineBlock =
  | DayDividerBlock
  | UserMessageBlock
  | ConversationTurn
  | IncidentTimelineBlock
  | SystemNoticeTimelineBlock
  | ReminderTimelineBlock
  | TypingTimelineBlock;

export interface TimelineOptions {
  pending?: PendingMessage[];
  deliveryById?: ReadonlyMap<string, PmDeliveryStage>;
  legacyIdsByKey?: ReadonlyMap<string, string[]>;
  typing?: boolean;
  today?: string;
  lang?: Lang | string;
  pmPane?: string;
  taskNumbers?: Record<string, number> | null;
  clockOffsetMs?: number;
  expandedKeys?: Set<string> | string[];
  newlyArrivedKeys?: Set<string> | string[];
  refContext?: RefLinkContext | null;
  pmTurnInfo?: Record<string, unknown> | null;
  pmTurn2?: Record<string, unknown> | null;
}

const SNAKE_ENUM_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;

const INCIDENT_STEP_LABELS: Record<string, { en: string; zh: string }> = {
  classify_screen: { en: 'checking terminal screen', zh: '检查终端屏幕' },
  interrupt_tool: { en: 'interrupting hung command', zh: '中断卡住的命令' },
  interrupt_turn: { en: 'interrupting stuck turn', zh: '打断卡住的轮次' },
  continue_turn: { en: 'resuming interrupted turn', zh: '续写上一轮' },
  nudge_enter: { en: 'sending Enter to start turn', zh: '补按回车触发执行' },
  nudge: { en: 'nudging coordinator', zh: '补发唤醒信号' },
  retype_submitted: { en: 're-sending unstarted message', zh: '重新发送未接住的消息' },
  restart_seat: { en: 'restarting coordinator session', zh: '重启协调者会话' },
  switch_profile: { en: 'switching to fallback model profile', zh: '切换备用模型档位' },
  unblock_safe_dialog: { en: 'handling terminal dialog', zh: '处理终端交互提示' },
  escalate_w2: { en: 'escalating recovery', zh: '升级恢复策略' },
  waiting_draft: { en: 'waiting for terminal draft to clear', zh: '等待终端草稿清除' },
  notify_user: { en: 'needs your attention', zh: '需要人工介入' },
};

const INCIDENT_REASON_LABELS: Record<string, { en: string; zh: string }> = {
  pty_frozen: { en: 'terminal screen stopped updating', zh: '终端屏幕长时间无变化' },
  no_step_timeout: { en: 'model stream silent for 4m', zh: '模型响应长时间无推进' },
  upstream_timeout: { en: 'upstream retry timed out', zh: '模型服务重试超时' },
  errored: { en: 'turn ended with error', zh: '上一轮因错误中止' },
  silent: { en: 'turn ended without reply', zh: '上一轮未回复即结束' },
  tool_hard_budget: { en: 'foreground command exceeded hard budget', zh: '前台命令超过时限' },
  tool_waiting_input: { en: 'foreground command waiting for input', zh: '前台命令正在等待输入' },
  submitted_timeout: { en: 'submitted prompt did not start turn', zh: '消息发出后未开始执行' },
  exited: { en: 'coordinator process exited', zh: '协调者进程已退出' },
  offline: { en: 'coordinator session went offline', zh: '协调者会话离线' },
  interrupted: { en: 'previous turn was interrupted', zh: '上一轮被中断' },
  stalled: { en: 'turn stalled', zh: '响应停滞' },
};

const INCIDENT_CLASS_LABELS: Record<string, { en: string; zh: string }> = {
  W1: { en: 'model response stalled', zh: '模型响应长时间无推进' },
  W2: { en: 'turn ended without reply', zh: '上一轮未正常完成' },
  W3: { en: 'terminal waiting on prompt', zh: '终端有待处理的交互提示' },
  W4: { en: 'foreground command stalled', zh: '前台命令长时间未返回' },
  W5: { en: 'terminal screen stopped updating', zh: '终端屏幕长时间无变化' },
  W6: { en: 'submitted prompt did not start turn', zh: '消息发出后未开始执行' },
  W7: { en: 'coordinator session went offline', zh: '协调者会话离线' },
};

const INCIDENT_TEXT_REASON_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /terminal screen stopped updating|终端屏幕(?:持续|长时间)?无变化|\bpty_frozen\b/i, reason: 'pty_frozen' },
  { pattern: /model stream silent|模型响应(?:连续|长时间).*无推进|\bno_step_timeout\b/i, reason: 'no_step_timeout' },
  { pattern: /upstream retry timed out|模型服务重试超时|\bupstream_timeout\b/i, reason: 'upstream_timeout' },
  { pattern: /turn ended with error|(?:这|上)一轮因错误中止/i, reason: 'errored' },
  { pattern: /turn ended without reply|(?:这|上)一轮未回复即结束/i, reason: 'silent' },
  { pattern: /foreground command exceeded hard budget|前台命令超过(?:硬预算|时限)|\btool_hard_budget\b/i, reason: 'tool_hard_budget' },
  { pattern: /foreground command waiting for input|前台命令(?:可能|正在)?(?:在)?等(?:待)?输入|\btool_waiting_input\b/i, reason: 'tool_waiting_input' },
  { pattern: /submitted prompt did not start turn|消息发出后未开始执行|\bsubmitted_timeout\b/i, reason: 'submitted_timeout' },
  { pattern: /coordinator process exited|协调者进程已退出/i, reason: 'exited' },
  { pattern: /coordinator session went offline|协调者会话离线/i, reason: 'offline' },
];

export function localizeIncidentStep(
  lang: Lang | string,
  step?: string,
  suggestedProfile?: string,
): string {
  const normLang = normalizeLang(lang);
  const raw = String(step || '').trim();
  if (!raw) return '';
  const key = raw.toLowerCase();
  const suggested = String(suggestedProfile || '').trim();
  if (key === 'notify_user' && suggested) {
    return normLang === 'zh'
      ? `需要人工介入（建议切档：${suggested}）`
      : `needs your attention (suggest profile: ${suggested})`;
  }
  const hit = INCIDENT_STEP_LABELS[key];
  if (hit) return hit[normLang];
  if (SNAKE_ENUM_RE.test(key)) {
    return normLang === 'zh' ? '' : key.replace(/_/g, ' ');
  }
  return squash(raw);
}

export function localizeIncidentReason(
  lang: Lang | string,
  item: {
    status?: string;
    reason?: string;
    incidentClass?: string;
    error?: string;
    text?: string;
    suggestedProfile?: string;
  },
): string {
  const normLang = normalizeLang(lang);
  const reasonRaw = String(item.reason || '').trim();
  const reasonKey = reasonRaw.toLowerCase();
  const clsKey = String(item.incidentClass || '').trim().toUpperCase();
  const errorText = squash(item.error || '').slice(0, 80);
  const rawText = squash(item.text || '');
  const suggested = String(item.suggestedProfile || '').trim();
  const status = String(item.status || '').trim().toLowerCase();

  let localizedReason = INCIDENT_REASON_LABELS[reasonKey]?.[normLang] || '';

  if (!localizedReason && rawText) {
    for (const entry of INCIDENT_TEXT_REASON_PATTERNS) {
      if (entry.pattern.test(rawText)) {
        localizedReason = INCIDENT_REASON_LABELS[entry.reason]?.[normLang] || '';
        break;
      }
    }
  }

  if (!localizedReason && clsKey && INCIDENT_CLASS_LABELS[clsKey]) {
    localizedReason = INCIDENT_CLASS_LABELS[clsKey][normLang];
  }

  let detail = '';
  if (errorText) {
    if (localizedReason && !errorText.toLowerCase().includes(localizedReason.toLowerCase())) {
      detail = normLang === 'zh' ? `${localizedReason}（${errorText}）` : `${localizedReason} (${errorText})`;
    } else {
      detail = errorText;
    }
  } else if (localizedReason) {
    detail = localizedReason;
  } else if (reasonRaw && !SNAKE_ENUM_RE.test(reasonKey)) {
    detail = squash(reasonRaw);
  } else if (rawText) {
    detail = rawText;
  }

  if (status === 'notified' && suggested && !detail.includes(suggested)) {
    const hint = normLang === 'zh' ? `建议切档：${suggested}` : `suggest profile: ${suggested}`;
    detail = detail
      ? normLang === 'zh'
        ? `${detail}（${hint}）`
        : `${detail} (${hint})`
      : hint;
  }

  return squash(detail).slice(0, 120);
}

export function incidentRowView(
  lang: Lang | string,
  item: {
    status?: string;
    folded?: boolean;
    step?: string;
    text?: string;
    incidentClass?: string;
    reason?: string;
    error?: string;
    suggestedProfile?: string;
    resumed?: boolean;
  },
): {
  label: string;
  detail: string;
  tone: 'muted' | 'resolved' | 'alert' | 'recovering' | 'resumed';
  folded: boolean;
  resumed?: boolean;
} {
  const status = String(item.status || 'open').trim().toLowerCase();
  const folded = status === 'resolved' && Boolean(item.folded);
  const detail = localizeIncidentReason(lang, item);
  if (folded) {
    return { label: t(lang, 'incidentFolded', detail), detail, tone: 'muted', folded: true };
  }
  if (status === 'resolved') {
    return { label: t(lang, 'incidentRecovered', detail), detail, tone: 'resolved', folded: false };
  }
  if (status === 'notified') {
    return { label: t(lang, 'incidentNotified', detail), detail, tone: 'alert', folded: false };
  }
  if (status === 'resumed' || item.resumed) {
    return {
      label: t(lang, 'incidentResumed', detail),
      detail,
      tone: 'resumed',
      folded: false,
      resumed: true,
    };
  }
  const stepLabel = localizeIncidentStep(lang, item.step, item.suggestedProfile);
  const recoveringSummary =
    stepLabel && detail && !stepLabel.includes(detail)
      ? `${stepLabel} · ${detail}`
      : stepLabel || detail;
  return {
    label: t(lang, 'incidentRecovering', recoveringSummary),
    detail,
    tone: 'recovering',
    folded: false,
  };
}

export type IncidentLiveProgressKind = 'none' | 'working' | 'replied';

function asPlainRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function finitePosMs(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Checks whether live PM turn metadata (`turn2` / v1 `turn`) proves that a recovery turn
 * has already started making genuine progress (tool calls, thinking/steps, or completed reply)
 * at or after `incidentAtMs`.
 */
export function detectLiveProgressAfterIncident(
  turnInfo?: Record<string, unknown> | null,
  turn2?: unknown,
  incidentAtMs?: number,
): IncidentLiveProgressKind {
  const incMs = finitePosMs(incidentAtMs);
  const toleranceMs = 1000;

  const t2 = asPlainRecord(turn2);
  if (t2) {
    const t2Turn = asPlainRecord(t2.turn);
    const t2Inc = asPlainRecord(t2.incident);
    const t2Last = asPlainRecord(t2.last_turn);

    if (t2Last) {
      const outcome = String(t2Last.outcome ?? '').trim().toLowerCase();
      const endedMs = finitePosMs(t2Last.ended_ms);
      if (outcome === 'replied' && (incMs === 0 || (endedMs > 0 && endedMs >= incMs - toleranceMs))) {
        return 'replied';
      }
    }

    if (t2Turn) {
      const phase = String(t2Turn.phase ?? '').trim().toLowerCase();
      const health = String(t2Turn.health ?? '').trim().toLowerCase();
      const stalledOrInactive =
        health === 'stalled' ||
        phase === 'stalled' ||
        phase === 'offline' ||
        phase === 'blocked' ||
        phase === 'idle' ||
        phase === 'submitted' ||
        phase === 'waiting_upstream';
      if (!stalledOrInactive && (phase === 'tool' || phase === 'generating' || phase === 'working')) {
        const activity = asPlainRecord(t2Turn.activity);
        const actKind = String(activity?.kind ?? '').trim().toLowerCase();
        if (actKind !== 'recovering') {
          const stepEv = asPlainRecord(asPlainRecord(t2Turn.evidence)?.step);
          const stepCount = Math.max(Number(stepEv?.count ?? 0) || 0, Number(activity?.steps ?? 0) || 0);
          const hasTool =
            phase === 'tool' ||
            actKind === 'tool' ||
            Boolean(String(activity?.tool ?? '').trim() || String(activity?.summary ?? '').trim());
          const hasThinking = actKind === 'thinking' || actKind === 'generate' || phase === 'generating';
          const awaitingTurnOutcome = String(t2Inc?.awaiting_verify ?? '').trim().toLowerCase() === 'turn_outcome';
          const stepLastMs = finitePosMs(stepEv?.last_ms);
          const actSinceMs = finitePosMs(activity?.since_ms) || finitePosMs(activity?.started_ms);
          const lastProgressMs = finitePosMs(t2Turn.last_progress_ms);
          const startedMs = finitePosMs(t2Turn.started_ms);
          const latestMs = Math.max(stepLastMs, actSinceMs, lastProgressMs, startedMs);

          const isOldTurnOnly =
            incMs > 0 &&
            latestMs > 0 &&
            (latestMs < incMs - toleranceMs ||
              (startedMs > 0 &&
                startedMs < incMs - toleranceMs &&
                stepLastMs < incMs - toleranceMs &&
                actSinceMs < incMs - toleranceMs));

          if (!isOldTurnOnly) {
            if (stepCount > 0 || hasTool) return 'working';
            if (
              hasThinking &&
              (awaitingTurnOutcome ||
                (t2Turn.hook_confirmed !== false &&
                  (incMs === 0 || startedMs >= incMs - toleranceMs || lastProgressMs >= incMs - toleranceMs)))
            ) {
              return 'working';
            }
          }
        }
      }
      // Authoritative v2 turn is stalled/submitted/idle without a newer reply -> do not fall through to stale v1
      if (stalledOrInactive) return 'none';
    }
  }

  const v1 = asPlainRecord(turnInfo);
  if (!v1) return 'none';
  const phase = String(v1.phase ?? '').trim().toLowerCase();
  const health = String(v1.health ?? '').trim().toLowerCase();
  if (
    Boolean(v1.stalled) ||
    phase === 'stalled' ||
    health === 'stalled' ||
    phase === 'idle' ||
    phase === 'offline' ||
    phase === 'blocked' ||
    phase === 'submitted' ||
    phase === 'waiting_upstream'
  ) {
    return 'none';
  }
  const activity = asPlainRecord(v1.activity);
  const actKind = String(activity?.kind ?? '').trim().toLowerCase();
  if (actKind === 'recovering') return 'none';

  const stepCount = Number(activity?.steps ?? 0) || 0;
  const hasTool =
    actKind === 'tool' ||
    Boolean(
      String(activity?.tool ?? '').trim() ||
        String(activity?.summary ?? '').trim() ||
        String(v1.tool_summary ?? '').trim() ||
        String(v1.tool ?? '').trim(),
    );
  const hasThinking = actKind === 'thinking' || actKind === 'generate';
  const startedMs = finitePosMs(v1.started_ms) || finitePosMs(v1.startedAt);
  const actSinceMs = finitePosMs(activity?.since_ms) || finitePosMs(activity?.started_ms);
  const lastActMs = finitePosMs(v1.last_progress_ms) || finitePosMs(v1.last_activity_ms);
  const latestMs = Math.max(actSinceMs, lastActMs, startedMs);

  if (incMs > 0 && latestMs > 0 && latestMs < incMs - toleranceMs) return 'none';
  if (
    incMs > 0 &&
    startedMs > 0 &&
    startedMs < incMs - toleranceMs &&
    actSinceMs < incMs - toleranceMs &&
    !hasTool &&
    stepCount <= 0
  ) {
    return 'none';
  }

  if (stepCount > 0 || hasTool) return 'working';
  if (hasThinking && (incMs === 0 || latestMs === 0 || latestMs >= incMs - toleranceMs)) return 'working';
  return 'none';
}

const STREAM_PROGRESS_TYPES = new Set([
  'tool',
  'tool_call',
  'tool_use',
  'thinking',
  'assistant',
  'step',
  'progress',
]);

const SEAT_RELOAD_TEXT_EN_RE =
  /^PM\s+seat\s+reloaded\s+smoothly(?:\s*\(([^)]+)\))?\s+and\s+resumed\s+the\s+active\s+session\.?$/i;
const SEAT_RELOAD_TEXT_ZH_RE =
  /^PM\s*(?:座位|席位)已平滑(?:重载|升级)(?:[（(]([^）)]+)[）)])?[，,]?\s*(?:并)?(?:无损续接原会话|恢复(?:原|当前)?会话)[。.]?$/;
const SEAT_UPGRADE_LEGACY_EN_RE =
  /^PM\s+seat\s+upgraded\s+from\s+legacy\s+\S+\s+to\s+\S+[^;\n]*;\s*resumed\s+session\s+\S+\.?$/i;
const SEAT_UPGRADE_LEGACY_ZH_RE =
  /^PM\s*(?:座位|席位)已从旧进程\s*\S+\s*升级至\s*\S+[^，,\n]*[，,]\s*无损续接原会话\s*\S+[。.]?$/;

const SEAT_RELOAD_EVENT_KINDS = new Set([
  'seat_reload',
  'seat_reloaded',
  'seat_upgrade',
  'seat_upgraded',
  'seat_hot_upgrade',
  'pm_seat_reload',
  'pm_seat_reloaded',
  'pm_seat_upgrade',
  'pm_seat_upgraded',
  'code_upgrade',
  'smooth_reload',
]);

const SEAT_RELOAD_REASONS = new Set([
  'code_upgrade',
  'seat_reload',
  'seat_upgrade',
  'hot_upgrade',
  'smooth_reload',
]);

const SEAT_RELOAD_EXPLICIT_SOURCES = new Set([
  'seat-reload',
  'seat_reload',
  'seat-upgrade',
  'seat_upgrade',
  'pm-seat-reload',
  'pm_seat_reload',
  'pm-seat-upgrade',
  'pm_seat_upgrade',
]);

const SEAT_RELOAD_SOURCES = new Set([
  ...SEAT_RELOAD_EXPLICIT_SOURCES,
  'pm-seat',
  'pm_seat',
  'seat',
  'pm-upgrade',
  'pm_upgrade',
  'pm-system',
  'pm_system',
  'system',
  'supervisor',
]);

const SYSTEM_NOTICE_EVENT_TYPES = new Set(['event', 'system', 'notice', 'system_notice']);

function parseSeatReloadNoticeText(text?: string | null): { matched: boolean; reason?: string } {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!normalized || normalized.includes('\n')) return { matched: false };

  const enMatch = SEAT_RELOAD_TEXT_EN_RE.exec(normalized);
  if (enMatch) {
    return { matched: true, reason: enMatch[1]?.trim() || undefined };
  }
  const zhMatch = SEAT_RELOAD_TEXT_ZH_RE.exec(normalized);
  if (zhMatch) {
    return { matched: true, reason: zhMatch[1]?.trim() || undefined };
  }
  if (SEAT_UPGRADE_LEGACY_EN_RE.test(normalized) || SEAT_UPGRADE_LEGACY_ZH_RE.test(normalized)) {
    return { matched: true, reason: 'code_upgrade' };
  }
  return { matched: false };
}

export function isSeatReloadNoticeText(text?: string | null): boolean {
  return parseSeatReloadNoticeText(text).matched;
}

export function parseSeatReloadNoticeEvent(
  e?: Partial<LedgerEvent> | null,
): { matched: boolean; reason?: string } {
  if (!e || typeof e !== 'object') return { matched: false };
  const rec = e as Record<string, unknown>;
  const type = String(rec.type ?? rec.kind ?? '').trim().toLowerCase();
  const source = String(rec.source ?? '').trim().toLowerCase();

  if (source === 'pm-incident' || Boolean(rec.incident_id)) return { matched: false };
  if (source.startsWith('external:')) return { matched: false };

  const subCandidates = [
    rec.event,
    rec.event_kind,
    rec.subtype,
    rec.notice_kind,
    rec.notice_type,
    rec.category,
    rec.code,
    rec.action,
    ...(typeof rec.type === 'string' && typeof rec.kind === 'string' && rec.kind !== rec.type ? [rec.kind] : []),
  ];
  const hasSeatReloadSubKey = subCandidates.some((val) => {
    if (typeof val !== 'string') return false;
    return SEAT_RELOAD_EVENT_KINDS.has(val.trim().toLowerCase());
  });

  const rawReason = String(rec.reason ?? rec.reload_reason ?? '').trim();
  const reasonKey = rawReason.toLowerCase();
  const textHit = parseSeatReloadNoticeText(typeof rec.text === 'string' ? rec.text : '');

  if (SYSTEM_NOTICE_EVENT_TYPES.has(type)) {
    if (hasSeatReloadSubKey || SEAT_RELOAD_EXPLICIT_SOURCES.has(source)) {
      return { matched: true, reason: rawReason || textHit.reason || undefined };
    }
    if (textHit.matched) {
      return { matched: true, reason: rawReason || textHit.reason || undefined };
    }
    if (SEAT_RELOAD_REASONS.has(reasonKey) && (SEAT_RELOAD_SOURCES.has(source) || Boolean(rec.notice) || type !== 'event')) {
      return { matched: true, reason: rawReason || undefined };
    }
    return { matched: false };
  }

  if (type === 'pm') {
    if (textHit.matched) {
      return { matched: true, reason: rawReason || textHit.reason || undefined };
    }
    if (Boolean(rec.notice) && hasSeatReloadSubKey) {
      return { matched: true, reason: rawReason || undefined };
    }
  }

  return { matched: false };
}

export function isSeatReloadNoticeEvent(e?: Partial<LedgerEvent> | null): boolean {
  return parseSeatReloadNoticeEvent(e).matched;
}

export function localizeSeatReloadNotice(lang: Lang | string): string {
  return t(normalizeLang(lang), 'seatReloadedNotice');
}

function classifyStreamProgressEvent(e: LedgerEvent): IncidentLiveProgressKind {
  if (isSeatReloadNoticeEvent(e)) return 'none';
  const type = String(e.type ?? e.kind ?? '').trim().toLowerCase();
  if (type === 'pm' && Boolean(squash(e.text))) return 'replied';
  if (type === 'thread' && Boolean(e.task)) return 'working';
  if (type === 'decision' && Boolean(squash(e.text))) return 'working';
  if (type === 'question') return 'working';
  if (STREAM_PROGRESS_TYPES.has(type)) return 'working';
  if (type === 'event' && e.source !== 'pm-incident' && !e.incident_id) {
    const sub = String(e.event ?? e.activity ?? e.kind ?? '').trim().toLowerCase();
    if (STREAM_PROGRESS_TYPES.has(sub)) return 'working';
  }
  return 'none';
}

export function applyIncidentProgressDowngrade(
  block: IncidentTimelineBlock,
  progress: IncidentLiveProgressKind,
  lang: Lang | string,
): IncidentTimelineBlock {
  if (progress === 'none') return block;
  const status = String(block.status || '').trim().toLowerCase();
  if (status !== 'recovering' && !(progress === 'replied' && status === 'open')) return block;
  if (progress === 'replied') {
    const view = incidentRowView(lang, {
      status: 'resolved',
      folded: true,
      text: block.detail,
    });
    return {
      ...block,
      label: view.label,
      detail: block.detail || view.detail,
      tone: view.tone,
      folded: view.folded,
      resumed: false,
    };
  }
  const view = incidentRowView(lang, {
    status: 'resumed',
    text: block.detail,
  });
  return {
    ...block,
    label: view.label,
    detail: block.detail || view.detail,
    tone: view.tone,
    folded: false,
    resumed: true,
  };
}

export function newestReply(blocksOrItems: Array<{ kind: string; key?: string; reply?: { key: string } | null }>): string {
  for (let i = blocksOrItems.length - 1; i >= 0; i--) {
    const b = blocksOrItems[i];
    if (b.kind === 'pm' && b.key) return b.key;
    if (b.kind === 'turn' && b.reply?.key) return b.reply.key;
  }
  return '';
}

function isTimelineOptionsObject(val: unknown): val is TimelineOptions {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  if ('repo' in val) return false; // PmRecord has `repo`
  return (
    'pending' in val ||
    'typing' in val ||
    'today' in val ||
    'expandedKeys' in val ||
    'newlyArrivedKeys' in val ||
    'clockOffsetMs' in val ||
    'lang' in val
  );
}

/**
 * Builds the structured conversation `TimelineBlock[]` (grouping coordinator `pm` replies with
 * upward `aboutThreads` hooks, `↳ #num title` thread spawn rows, interactive `QuestionCardPart`s,
 * `DecisionPart`s, `IncidentTimelineBlock`s, smart reply folding, and inline link metadata).
 */
export function timeline(
  eventsInput: LedgerEvent[] | string = [],
  tasksInput: TaskRecord[] = [],
  pmOrOptions?: PmRecord | string | TimelineOptions | null,
  maybeOptions?: TimelineOptions,
): TimelineBlock[] {
  const events = Array.isArray(eventsInput) ? parseConversation(eventsInput, 0) : parseConversation(eventsInput);
  const foldedTasks = foldReviews(tasksInput);

  let pmRecord: PmRecord | null = null;
  let pmName = '';
  let opts: TimelineOptions = maybeOptions ?? {};

  if (typeof pmOrOptions === 'string') {
    pmName = pmOrOptions;
  } else if (isTimelineOptionsObject(pmOrOptions) && !maybeOptions) {
    opts = pmOrOptions;
  } else if (pmOrOptions && typeof pmOrOptions === 'object') {
    pmRecord = pmOrOptions as PmRecord;
    pmName = pmRecord.name || '';
  }

  const lang = normalizeLang(opts.lang);
  const today = opts.today || todayDateString();
  const yesterday = previousDay(today);
  const pmPane = opts.pmPane || pmRecord?.pane || '';
  const clockOffsetMs = opts.clockOffsetMs ?? 0;
  const expandedSet = new Set(opts.expandedKeys ?? []);
  const newlyArrivedSet = new Set(opts.newlyArrivedKeys ?? []);
  const refCtx: RefLinkContext | null =
    opts.refContext ??
    (pmRecord ? { repo: pmRecord.repo, slug: pmRecord.slug, conversation: pmRecord.conversation } : null);

  const byId = new Map(foldedTasks.map((tk) => [tk.id, tk]));
  const numOf = (id: string, ev?: LedgerEvent) =>
    taskNumber(byId.get(id)) ?? taskNumber(ev) ?? taskNumber(opts.taskNumbers?.[id]);

  const minuteOf = (at?: string) => String(at ?? '').slice(0, 16);
  const newestThreadEv = new Map<string, LedgerEvent>();
  const blockedEvTextsBeforeLatest = new Map<string, Set<string>>();
  const sawBlockedBeforeLatest = new Set<string>();
  const pendingBlockedTexts = new Map<string, Set<string>>();
  for (const e of events) {
    if ((e.type ?? e.kind) !== 'thread' || !e.task) continue;
    const tid = threadFor(foldedTasks, e.task);
    const st = String(e.status ?? '').trim();
    if (st === 'blocked') {
      const texts = pendingBlockedTexts.get(tid) ?? new Set<string>();
      const cleaned = cleanTaskLog(e.text).text;
      if (cleaned) texts.add(cleaned);
      if (typeof e.text === 'string' && e.text.trim()) texts.add(e.text.trim());
      pendingBlockedTexts.set(tid, texts);
    } else if (st && pendingBlockedTexts.has(tid)) {
      sawBlockedBeforeLatest.add(tid);
      blockedEvTextsBeforeLatest.set(tid, new Set(pendingBlockedTexts.get(tid)!));
    }
    newestThreadEv.set(e.task, e);
    if (tid !== e.task) newestThreadEv.set(tid, e);
  }

  const resolveTaskStatus = (
    resolvedId: string,
    tk: TaskRecord | undefined,
    last: LedgerEvent,
  ): string => {
    const tkStatus = String(tk?.status ?? '');
    const lastStatus = String(last.status ?? '').trim();
    if (!tkStatus) return lastStatus;
    if (tkStatus !== 'blocked' || !lastStatus || lastStatus === 'blocked') return tkStatus;

    // `conversation.jsonl` can reflect a transition out of `blocked` (e.g. `paused`, `in_progress`,
    // `review`, `done`) before the global `pm.py state` snapshot refreshes.
    const lastMin = minuteOf(last.at ?? last.ts);
    const tkUpdatedMin = minuteOf(tk?.updated);
    const tkAskedMin = minuteOf(
      (tk as Record<string, unknown> | undefined)?.asked_at as string | undefined,
    );

    if (tkAskedMin && lastMin && lastMin < tkAskedMin) {
      return tkStatus;
    }
    if (tkUpdatedMin && lastMin && lastMin > tkUpdatedMin) {
      return lastStatus;
    }
    if (sawBlockedBeforeLatest.has(resolvedId)) {
      if (tkUpdatedMin && lastMin && lastMin < tkUpdatedMin) {
        return tkStatus;
      }
      const rawLatest = typeof tk?.latest === 'string' ? tk.latest.trim() : '';
      const cleanLatest = cleanTaskLog(rawLatest).text;
      const latestIsBlocked = /\bstatus\s*=\s*blocked\b/.test(rawLatest);
      if (latestIsBlocked && cleanLatest) {
        const seenTexts = blockedEvTextsBeforeLatest.get(resolvedId);
        if (seenTexts && seenTexts.size > 0 && !seenTexts.has(cleanLatest) && !seenTexts.has(rawLatest)) {
          return tkStatus;
        }
      }
      return lastStatus;
    }
    return tkStatus;
  };

  const nowTask = (rawId: string): ThreadSpawnRow => {
    const resolvedId = threadFor(foldedTasks, rawId);
    const tk = byId.get(resolvedId) ?? byId.get(rawId);
    const last = newestThreadEv.get(resolvedId) ?? newestThreadEv.get(rawId) ?? ({} as LedgerEvent);
    const num = numOf(resolvedId, last);
    const status = resolveTaskStatus(resolvedId, tk, last);
    const cleanup = Boolean(tk?.cleanup);
    const offline = disconnected({ ...tk, status });
    const answered = !cleanup && status === 'blocked' && Boolean(tk?.answered);
    return {
      task: resolvedId,
      ...(num ? { number: num } : {}),
      numTag: formatTaskNumber(num),
      title: String(tk?.title ?? last.title ?? resolvedId),
      status,
      tone: tone(status, cleanup, offline, answered),
      waiting: !cleanup && status === 'blocked' && !answered,
      ...(answered ? { answered: true } : {}),
      ...(offline ? { offline: true } : {}),
      closed: CLOSED_STATUSES.includes(status as (typeof CLOSED_STATUSES)[number]) || isClosedTask(tk),
      cleanup,
      latest: cleanTaskLog(typeof tk?.latest === 'string' ? tk.latest : last.text).text,
    };
  };

  type FlatItem =
    | DayDividerBlock
    | UserMessageBlock
    | IncidentTimelineBlock
    | SystemNoticeTimelineBlock
    | ReminderTimelineBlock
    | ({ kind: 'about' } & AboutThreadRef)
    | PmReplyPart
    | ThreadsGroupPart
    | QuestionCardPart
    | DecisionPart
    | TypingTimelineBlock;

  const flat: FlatItem[] = [];
  const shownTasks = new Set<string>();
  const askedFirstTasks = new Set<string>();
  const statusBefore = new Map<string, string>();
  const keyCounts = new Map<string, number>();
  const questions: QuestionCardPart[] = [];
  const questionMeta = new Map<string, { by: string; eventIndex: number }>();
  interface IncidentMeta {
    block: IncidentTimelineBlock;
    ids: Set<string>;
    eventIndex: number;
    incidentClass: string;
    reason: string;
    error: string;
    suggestedProfile: string;
  }
  const incidentsByKey = new Map<string, IncidentMeta>();

  const askedAtOf = (id: string) => String((byId.get(id) as Record<string, unknown> | undefined)?.asked_at ?? '');
  const isAskingEvent = (e: LedgerEvent, was?: string): boolean =>
    e.status === 'blocked' &&
    (was === undefined
      ? asksAgain(e) || !(askedAtOf(e.task!) && minuteOf(e.at) > askedAtOf(e.task!))
      : was !== 'blocked' || asksAgain(e));

  const seenStatus = new Map<string, string>();
  const shownAsking = new Set<string>();
  for (const e of events) {
    if ((e.type ?? e.kind) !== 'thread' || !e.task) continue;
    if (isAskingEvent(e, seenStatus.get(e.task))) shownAsking.add(e.task);
    seenStatus.set(e.task, String(e.status ?? ''));
  }

  const cardlessQuestions = foldedTasks
    .filter(
      (tk) =>
        tk?.id &&
        tk.status === 'blocked' &&
        !tk.cleanup &&
        !shownAsking.has(tk.id) &&
        (!pmName || !tk.pm || tk.pm === pmName),
    )
    .map((tk) => ({
      key: askKey(tk.id),
      title: nowTask(tk.id).title,
      at: askedAtOf(tk.id),
    }));

  const findAddressedQuestion = (said: string, at: string = '') => {
    for (let qi = questions.length - 1; qi >= 0; qi--) {
      const q = questions[qi];
      if (q.title && said.startsWith(squash(answerText(q.title, '')))) return q;
    }
    const minAt = at ? minuteOf(at) : '';
    for (let ci = cardlessQuestions.length - 1; ci >= 0; ci--) {
      const q = cardlessQuestions[ci];
      if ((!minAt || !q.at || minAt >= q.at) && q.title && said.startsWith(squash(answerText(q.title, '')))) {
        return q;
      }
    }
    return undefined;
  };

  let curDay = '';
  const ensureDay = (date: string) => {
    if (date && date !== curDay) {
      curDay = date;
      flat.push({
        kind: 'day',
        key: `day:${date}`,
        date,
        label: dayLabel(lang, date, today, yesterday),
        today: date === today,
      });
    }
  };

  const makeKey = (e: LedgerEvent, kind: string): string => {
    const base = `${kind}:${e.at || e.ts || ''}:${e.task || ''}`;
    const n = keyCounts.get(base) || 0;
    keyCounts.set(base, n + 1);
    return n ? `${base}:${n}` : base;
  };

  const eventAtMsOf = (e: LedgerEvent): number | undefined => {
    const utcMs = eventTimeUtcMs(e, clockOffsetMs);
    return utcMs > 0 ? utcMs : undefined;
  };

  const eventDayOf = (e: LedgerEvent): string => {
    const utcMs = eventTimeUtcMs(e, clockOffsetMs);
    if (utcMs > 0) {
      const ls = formatLocalTimestamp(utcMs);
      if (ls) return ls.slice(0, 10);
    }
    return String(e.at ?? e.ts ?? '').slice(0, 10);
  };

  // A ledger refresh can render before the effect that prunes acknowledged sends.
  const { pending: pendingList, echoes } = matchPending(opts.pending ?? [], events, { clockOffsetMs, provisional: true });
  const currentEchoIds = new Map<LedgerEvent, string[]>();
  for (const [id, event] of echoes) {
    const ids = currentEchoIds.get(event) ?? [];
    ids.push(id);
    currentEchoIds.set(event, ids);
  }
  const legacyKeys = opts.legacyIdsByKey?.size ? legacyEchoKeys(events) : undefined;
  const placedPending = new Set<PendingMessage>();

  const pushPendingBubble = (p: PendingMessage) => {
    placedPending.add(p);
    const isFailed = p.status === 'failed' || Boolean(p.failed || p.error);
    const isQueued = p.status === 'queued' || Boolean(p.queued);
    const isReceived = p.status === 'received' || Boolean(p.received);
    const qKey = p.questionKey || p.question;
    const answers = (!isFailed && (qKey || findAddressedQuestion(squash(p.text))?.key)) || undefined;
    const { text: noFilesText, files } = splitMessageAttachments(p.text);
    const parsedQuotes = splitQuotedMessage(noFilesText);
    const mergedQuotes = p.quotes?.length ? p.quotes : parsedQuotes.quotes;
    const cleanText = parsedQuotes.quotes.length ? parsedQuotes.text : noFilesText;

    flat.push({
      kind: 'user',
      key: `pending:${p.id}`,
      at: p.sentAt > 0 ? formatLocalTimestamp(p.sentAt) : '',
      atMs: p.sentAt || undefined,
      rawText: p.text,
      text: cleanText,
      quotes: mergedQuotes,
      files: p.files?.length ? p.files : files,
      msgId: pendingCausalId(p) || undefined,
      pending: p.status === 'sending' && p.inFlight !== false && !isFailed && !isQueued && !isReceived,
      deliveryStage: opts.deliveryById?.get(p.clientMsgId) ?? p.deliveryStage,
      ...(isQueued ? { queued: true } : {}),
      ...(p.queuedReason ? { queuedReason: p.queuedReason } : {}),
      ...(isReceived ? { received: true } : {}),
      failed: isFailed ? String(p.failed || p.error || 'Failed') : '',
      ...(isFailed && p.timedOut ? { unconfirmed: true } : {}),
      ...(answers ? { answers } : {}),
    });

    if (qKey && !isFailed) {
      const askingCard = questions.find((q) => q.key === qKey);
      if (askingCard && askingCard.chosen < 0) {
        askingCard.chosen = askingCard.options.findIndex(
          (o) => squash(answerText(askingCard.title, o)) === squash(p.text),
        );
      }
    }
  };

  const anchoredPending = pendingList
    .filter(
      (p) =>
        p &&
        !(p.status === 'queued' || p.queued) &&
        Boolean(p.received || p.status === 'received' || p.timedOut),
    )
    .map((p) => {
      const anchor = Number(p.receiptAt) || Number(p.deliveredAt) || Number(p.sentAt) || 0;
      const cutoffMs = anchor > 0 ? anchor + 5000 : 0;
      const cutoffAt = cutoffMs > 0 ? formatLocalTimestamp(cutoffMs) : '';
      return { p, cutoffMs, cutoffAt, date: cutoffAt.slice(0, 10) };
    })
    .filter((x) => x.cutoffMs > 0)
    .sort((a, b) => a.cutoffMs - b.cutoffMs);

  let anchoredIdx = 0;
  const flushPendingBefore = (ev: LedgerEvent) => {
    if (anchoredIdx >= anchoredPending.length) return;
    const evMs = eventTimeUtcMs(ev, clockOffsetMs) || eventTime(ev.at ?? ev.ts);
    if (!(evMs > 0)) return;
    while (anchoredIdx < anchoredPending.length && evMs > anchoredPending[anchoredIdx].cutoffMs) {
      const cur = anchoredPending[anchoredIdx++];
      ensureDay(cur.date);
      pushPendingBubble(cur.p);
    }
  };

  for (let ei = 0; ei < events.length; ei++) {
    const e = events[ei];
    const type = e.type ?? e.kind;

    const seatReload = parseSeatReloadNoticeEvent(e);
    if (seatReload.matched) {
      flushPendingBefore(e);
      ensureDay(eventDayOf(e));
      const rawText = typeof e.text === 'string' ? e.text.trim() : '';
      flat.push({
        kind: 'system_notice',
        key: makeKey(e, 'system_notice'),
        noticeKind: 'seat_reloaded',
        at: String(e.at ?? e.ts ?? ''),
        atMs: eventAtMsOf(e),
        label: localizeSeatReloadNotice(lang),
        ...(seatReload.reason ? { reason: seatReload.reason } : {}),
        ...(rawText ? { rawText } : {}),
      });
      continue;
    }

    if (type === 'user' || type === 'pm') {
      if (type === 'user') {
        const { text: sanitized, hadPastedWrapper } = inspectUserMessageEnvelope(e.text);
        if (!squash(sanitized)) continue;

        const id = e.msg_id || e.client_msg_id;
        const explicitIds = Array.isArray(e.msg_ids) && e.msg_ids.length
          ? e.msg_ids.map(String)
          : id ? [String(id)] : [];
        const rawSaid = withoutImageMarks(sanitized).trim() || sanitized;
        const { text: withoutFiles, files } = splitMessageAttachments(rawSaid);
        const curAtMs = eventAtMsOf(e);

        let prevIdx = flat.length - 1;
        while (prevIdx >= 0 && flat[prevIdx].kind === 'day') prevIdx--;
        const prevBlock = prevIdx >= 0 ? flat[prevIdx] : undefined;
        if (
          prevBlock?.kind === 'user' &&
          !prevBlock.pending &&
          !prevBlock.key.startsWith('pending:') &&
          isDuplicateLoggedUserEcho(prevBlock, {
            rawText: e.text,
            sanitized,
            hadPastedWrapper,
            explicitIds,
            files,
            atMs: curAtMs,
          })
        ) {
          if (!prevBlock.files.length && files.length) {
            prevBlock.files = files;
          }
          continue;
        }

        flushPendingBefore(e);
        ensureDay(eventDayOf(e));

        const ids = explicitIds.length
          ? explicitIds
          : currentEchoIds.get(e) ?? opts.legacyIdsByKey?.get(legacyKeys?.get(ei) ?? '') ?? [];
        const stages = ids.map(id => opts.deliveryById?.get(id));
        // A coalesced row is read only once every message in it was consumed.
        const deliveryStage = stages.includes('pmEndpointGone') ? 'pmEndpointGone'
          : stages.find(stage => stage && stage !== 'pmRead') ??
            (stages.length && stages.every(stage => stage === 'pmRead') ? 'pmRead' : undefined);
        const words = squash(rawSaid);
        let hitCard: QuestionCardPart | null = null;
        let hitOptIdx = -1;
        for (let qi = questions.length - 1; qi >= 0; qi--) {
          const q = questions[qi];
          if (q.chosen >= 0) continue;
          const idx = q.options.findIndex((o) => squash(answerText(q.title, o)) === words);
          if (idx >= 0) {
            hitCard = q;
            hitOptIdx = idx;
            break;
          }
        }
        let answers: string | undefined;
        if (hitCard) {
          hitCard.chosen = hitOptIdx;
          answers = hitCard.key;
        } else {
          const named = findAddressedQuestion(words, e.at ?? e.ts);
          if (named) answers = named.key;
        }

        const { text: cleanBody, quotes } = splitQuotedMessage(withoutFiles);
        flat.push({
          kind: 'user',
          key: makeKey(e, 'user'),
          at: String(e.at ?? e.ts ?? ''),
          atMs: curAtMs,
          rawText: sanitized,
          text: cleanBody,
          quotes,
          files,
          msgId: ids.length === 1 ? ids[0] : undefined,
          pending: false,
          deliveryStage,
          failed: '',
          ...(answers ? { answers } : {}),
        });
      } else {
        if (!squash(e.text)) continue;
        flushPendingBefore(e);
        ensureDay(eventDayOf(e));

        const rawReply = String(e.text ?? '').trim();
        const opening = lead(rawReply);
        const decorated = decorateThreadLinks(rawReply, foldedTasks, opts.taskNumbers ?? null, { events });
        flat.push({
          kind: 'pm',
          key: makeKey(e, 'pm'),
          at: String(e.at ?? e.ts ?? ''),
          atMs: eventAtMsOf(e),
          by: String(e.by ?? ''),
          text: rawReply,
          decoratedText: decorated,
          lead: opening.text,
          long: opening.more,
          folded: false, // Computed below once newestReply is known
          canFold: false,
          links: parseInlineLinks(decorated, foldedTasks, refCtx),
        });
      }
      continue;
    }

    if (type === 'decision') {
      const decText = squash(e.text);
      if (!decText) continue;
      flushPendingBefore(e);
      ensureDay(eventDayOf(e));
      flat.push({
        kind: 'decision',
        key: makeKey(e, 'decision'),
        at: String(e.at ?? e.ts ?? ''),
        atMs: eventAtMsOf(e),
        text: decText,
        quote: squash(e.quote),
      });
      continue;
    }

    if (type === 'reminder') {
      flushPendingBefore(e);
      ensureDay(eventDayOf(e));
      const topicStr = String(e.topic ?? 'stale').trim() || 'stale';
      const rawItems = Array.isArray(e.items) ? e.items : [];
      const parsedItems: ReminderCardItem[] = [];
      for (const rawItem of rawItems) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const rec = rawItem as Record<string, unknown>;
        const itemKey = String(rec.item ?? '').trim();
        const approvalId =
          String(rec.approval ?? '').trim() ||
          (itemKey.startsWith('approval:') ? itemKey.slice('approval:'.length).trim() : '');
        const requester = String(rec.requester ?? '').trim();
        const quickId =
          String(rec.quick_id ?? '').trim() ||
          (itemKey.startsWith('quick:') ? itemKey.slice('quick:'.length).trim() : '');
        const taskId =
          String(rec.task ?? '').trim() ||
          (itemKey.startsWith('task:') ? itemKey.slice('task:'.length).trim() : '') ||
          (requester.startsWith('task:') ? requester.slice('task:'.length).trim() : '');
        const discussionId =
          String(rec.discussion ?? '').trim() ||
          (itemKey.startsWith('discussion:') ? itemKey.slice('discussion:'.length).trim() : '');
        const inferredKind = itemKey.startsWith('quick:')
          ? 'quick_session'
          : approvalId || itemKey.startsWith('approval:') || topicStr === 'approval' || topicStr === 'approval.notice'
            ? 'approval'
            : itemKey.startsWith('discussion:') || discussionId
              ? 'discussion'
              : itemKey.startsWith('task:') || taskId
                ? 'task'
                : 'notice';
        const kindStr = String(rec.kind ?? '').trim() || inferredKind;
        const num = Number(rec.number);
        const idleH = Number(rec.idle_h);
        const sinceMs = Number(rec.since_ms);
        const expiresMs = Number(rec.expires_ms);
        const tool = String(rec.tool ?? '').trim();
        const risk = String(rec.risk ?? '').trim().toLowerCase();
        const reason = String(rec.reason ?? '').trim();
        const fingerprint = String(rec.fingerprint ?? '').trim().toLowerCase();
        const itemText = String(rec.text ?? '').trim();
        const title = String(rec.title ?? quickId ?? taskId ?? discussionId ?? approvalId ?? itemKey).trim();
        if (!title && !itemKey && !itemText) continue;
        parsedItems.push({
          item:
            itemKey ||
            (approvalId
              ? `approval:${approvalId}`
              : quickId
                ? `quick:${quickId}`
                : taskId
                  ? `task:${taskId}`
                  : discussionId
                    ? `discussion:${discussionId}`
                    : ''),
          kind: kindStr,
          title: title || itemKey,
          ...(itemText ? { text: itemText } : {}),
          ...(quickId ? { quickId } : {}),
          ...(taskId ? { taskId } : {}),
          ...(discussionId ? { discussionId } : {}),
          ...(Number.isInteger(num) && num > 0 ? { number: num } : {}),
          ...(Number.isFinite(idleH) && idleH >= 0 ? { idleHours: Math.floor(idleH) } : {}),
          ...(Number.isFinite(sinceMs) && sinceMs > 0 ? { sinceMs } : {}),
          ...(approvalId ? { approvalId } : {}),
          ...(requester ? { requester } : {}),
          ...(tool ? { tool } : {}),
          ...(risk ? { risk } : {}),
          ...(reason ? { reason } : {}),
          ...(fingerprint ? { fingerprint } : {}),
          ...(Number.isFinite(expiresMs) && expiresMs > 0 ? { expiresMs } : {}),
        });
      }
      const rawFailed = Array.isArray(e.failed) ? e.failed : [];
      const parsedFailed = rawFailed
        .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
        .map((f) => ({
          title: String(f.title ?? (f.body as Record<string, unknown> | undefined)?.title ?? f.topic ?? '').trim(),
          topic: String(f.topic ?? '').trim(),
        }))
        .filter((f) => Boolean(f.title || f.topic));
      const rawActions = Array.isArray(e.actions) ? e.actions : [];
      const parsedActions: ReminderCardAction[] = [];
      for (const rawAct of rawActions) {
        if (!rawAct || typeof rawAct !== 'object') continue;
        const id = typeof rawAct.id === 'string' ? rawAct.id : '';
        if (!id) continue;
        parsedActions.push({
          id,
          args: Array.isArray(rawAct.args) ? rawAct.args.map(String) : [],
        });
      }
      const cardId = String(e.card ?? '').trim();
      const evKey = String(e.event_key ?? '').trim();
      const reminderKey = evKey ? `reminder:${evKey}` : cardId ? `reminder:${cardId}` : makeKey(e, 'reminder');
      flat.push({
        kind: 'reminder',
        key: reminderKey,
        cardId,
        topic: topicStr,
        priority: String(e.priority ?? 'digest').trim() || 'digest',
        at: String(e.at ?? e.ts ?? ''),
        atMs: eventAtMsOf(e),
        title: String(e.title ?? '').trim(),
        text: String(e.text ?? '').trim(),
        items: parsedItems,
        failedCards: parsedFailed,
        actions: parsedActions,
      });
      continue;
    }

    if (type === 'event' && (e.source === 'pm-incident' || e.incident_id)) {
      const incKey = String(e.key || e.incident_id || '').trim() || makeKey(e, 'incident');
      const incId = String(e.incident_id || '').trim();
      const existingMeta = incidentsByKey.get(incKey);
      const nextStatus = String(e.status || 'open');
      const nextIncidentClass = String(e.incident_class || e.class || '').trim() || existingMeta?.incidentClass || '';
      const nextReason = String(e.reason || '').trim() || existingMeta?.reason || '';
      const nextError = String(e.error || '').trim() || existingMeta?.error || '';
      const nextSuggestedProfile =
        String(e.suggested_profile || '').trim() || existingMeta?.suggestedProfile || '';
      const view = incidentRowView(lang, {
        status: nextStatus,
        folded: Boolean(e.folded),
        step: String(e.step || ''),
        text: String(e.text || ''),
        incidentClass: nextIncidentClass,
        reason: nextReason,
        error: nextError,
        suggestedProfile: nextSuggestedProfile,
      });
      if (existingMeta) {
        const existing = existingMeta.block;
        // Same incident key state transitions (open -> stage1 -> stage2 -> recovering -> resolved)
        // overwrite the latest state without inflating count; only distinct incident_ids increment count.
        if (incId) {
          if (existingMeta.ids.size === 0) {
            existingMeta.ids.add(incId);
          } else if (!existingMeta.ids.has(incId)) {
            existingMeta.ids.add(incId);
            existing.count += 1;
          }
        }
        existing.at = String(e.at ?? e.ts ?? existing.at);
        existing.atMs = eventAtMsOf(e) ?? existing.atMs;
        existing.status = nextStatus;
        existing.stage = Number(e.stage) || 0;
        existing.step = String(e.step || '');
        existing.label = view.label;
        existing.detail = view.detail;
        existing.tone = view.tone;
        existing.folded = view.folded;
        existing.resumed = view.resumed;
        existingMeta.eventIndex = ei;
        existingMeta.incidentClass = nextIncidentClass;
        existingMeta.reason = nextReason;
        existingMeta.error = nextError;
        existingMeta.suggestedProfile = nextSuggestedProfile;
      } else {
        flushPendingBefore(e);
        ensureDay(eventDayOf(e));
        const incBlock: IncidentTimelineBlock = {
          kind: 'incident',
          key: `incident:${incKey}`,
          incidentKey: incKey,
          at: String(e.at ?? e.ts ?? ''),
          atMs: eventAtMsOf(e),
          status: nextStatus,
          stage: Number(e.stage) || 0,
          step: String(e.step || ''),
          label: view.label,
          detail: view.detail,
          tone: view.tone,
          folded: view.folded,
          count: 1,
          ...(view.resumed ? { resumed: true } : {}),
        };
        flat.push(incBlock);
        incidentsByKey.set(incKey, {
          block: incBlock,
          ids: new Set(incId ? [incId] : []),
          eventIndex: ei,
          incidentClass: nextIncidentClass,
          reason: nextReason,
          error: nextError,
          suggestedProfile: nextSuggestedProfile,
        });
      }
      continue;
    }

    if (type === 'question' || (type === 'thread' && e.task)) {
      flushPendingBefore(e);
      const taskId = String(e.task ?? '');
      if (type === 'thread' && taskId) {
        const known = statusBefore.has(taskId);
        if (!known && isAskingEvent(e, undefined)) askedFirstTasks.add(taskId);
        const was = statusBefore.get(taskId);
        statusBefore.set(taskId, String(e.status ?? ''));

        const cur = nowTask(taskId);
        const abandoned = cur.status === 'abandoned';

        if (
          !abandoned &&
          !shownTasks.has(cur.task) &&
          (!askedFirstTasks.has(taskId) || WORK_STATUSES.includes(String(e.status ?? '') as (typeof WORK_STATUSES)[number]))
        ) {
          shownTasks.add(cur.task);
          ensureDay(eventDayOf(e));
          // Merge adjacent thread rows across `about` entries on the same day
          let prevIdx = flat.length - 1;
          while (prevIdx >= 0 && flat[prevIdx].kind === 'about') prevIdx--;
          const prevItem = flat[prevIdx];
          if (prevItem?.kind === 'threads' && eventDayOf(e) === curDay) {
            prevItem.rows.push(cur);
          } else {
            flat.push({
              kind: 'threads',
              key: makeKey(e, 'threads'),
              at: String(e.at ?? e.ts ?? ''),
              atMs: eventAtMsOf(e),
              rows: [cur],
            });
          }
        } else if (known && !abandoned) {
          ensureDay(eventDayOf(e));
          flat.push({
            kind: 'about',
            key: makeKey(e, 'about'),
            task: cur.task,
            ...(cur.number ? { number: cur.number } : {}),
            numTag: cur.numTag,
            title: cur.title,
            by: String(e.by ?? ''),
          });
        }

        if (isAskingEvent(e, was)) {
          ensureDay(eventDayOf(e));
          const offered = (Array.isArray(e.options) ? e.options : [])
            .map((opt, idx) => [squash(opt), squash(Array.isArray(e.option_notes) ? e.option_notes[idx] : '')] as const)
            .filter(([opt]) => Boolean(opt));
          const recIdx = resolveRecommendedIndex(e.recommended, e.recommended_index, offered.length);
          const qText = cleanTaskLog(e.text).text;
          const qCard: QuestionCardPart = {
            kind: 'question',
            key: makeKey(e, 'question'),
            at: String(e.at ?? e.ts ?? ''),
            atMs: eventAtMsOf(e),
            task: cur.task,
            ...(cur.number ? { number: cur.number } : {}),
            numTag: cur.numTag,
            title: cur.title,
            text: qText,
            options: offered.map(([o]) => o),
            optionNotes: offered.map(([, why]) => why),
            notes: offered.map(([, why]) => why),
            recommended: recIdx >= 0,
            recommendedIndex: recIdx,
            open: false,
            chosen: -1,
            links: parseInlineLinks(qText, foldedTasks, refCtx),
          };
          flat.push(qCard);
          questions.push(qCard);
          questionMeta.set(qCard.key, { by: String(e.by ?? ''), eventIndex: ei });
        }
      } else if (type === 'question') {
        ensureDay(eventDayOf(e));
        const cur = taskId ? nowTask(taskId) : null;
        const offered = (Array.isArray(e.options) ? e.options : [])
          .map((opt, idx) => [squash(opt), squash(Array.isArray(e.option_notes) ? e.option_notes[idx] : '')] as const)
          .filter(([opt]) => Boolean(opt));
        const recIdx = resolveRecommendedIndex(e.recommended, e.recommended_index, offered.length);
        const qText = cleanTaskLog(e.text).text;
        const qCard: QuestionCardPart = {
          kind: 'question',
          key: makeKey(e, 'question'),
          at: String(e.at ?? e.ts ?? ''),
          atMs: eventAtMsOf(e),
          task: cur?.task || taskId || makeKey(e, 'qtask'),
          ...(cur?.number ? { number: cur.number } : {}),
          numTag: cur?.numTag || '',
          title: String(e.title ?? cur?.title ?? taskId),
          text: qText,
          options: offered.map(([o]) => o),
          optionNotes: offered.map(([, why]) => why),
          notes: offered.map(([, why]) => why),
          recommended: recIdx >= 0,
          recommendedIndex: recIdx,
          open: false,
          chosen: -1,
          links: parseInlineLinks(qText, foldedTasks, refCtx),
        };
        flat.push(qCard);
        questions.push(qCard);
      }
    }
  }

  // Only a task's newest question (while the task is still blocked and not cleanup) is open for answering
  const seenOpenQuestionForTask = new Set<string>();
  for (let i = flat.length - 1; i >= 0; i--) {
    const it = flat[i];
    if (it.kind !== 'question' || seenOpenQuestionForTask.has(it.task)) continue;
    seenOpenQuestionForTask.add(it.task);
    if (byId.has(it.task) || newestThreadEv.has(it.task)) {
      const cur = nowTask(it.task);
      it.open = cur.status === 'blocked' && !cur.cleanup;
    } else {
      it.open = true;
    }
  }

  for (const p of pendingList) {
    if (p && !placedPending.has(p)) pushPendingBubble(p);
  }

  // Reconcile any user answer bubble whose timestamp/order preceded question resolution
  for (const it of flat) {
    if (it.kind !== 'user' || it.failed || it.answers) continue;
    const words = squash(it.rawText);
    const matched = findAddressedQuestion(words);
    if (matched) {
      it.answers = matched.key;
      const qCard = questions.find((q) => q.key === matched.key);
      if (qCard && qCard.chosen < 0) {
        qCard.chosen = qCard.options.findIndex((o) => squash(answerText(qCard.title, o)) === words);
      }
    }
  }

  // Compute optimistically answered tasks & PM-handled questions
  const answeredSet = computeAnsweredFromFlat(flat);
  const userAnsweredKeys = new Set(
    flat.filter((i): i is UserMessageBlock => i.kind === 'user' && !i.failed && Boolean(i.answers)).map((i) => i.answers!),
  );

  for (const it of flat) {
    if (it.kind === 'question') {
      if (it.open && answeredSet.has(it.task)) {
        it.answered = true;
      } else if (!it.open && it.chosen < 0 && !it.answered && !userAnsweredKeys.has(it.key)) {
        const meta = questionMeta.get(it.key);
        if (meta) {
          const workerAsked = Boolean(meta.by) && meta.by !== 'user' && (!pmPane || meta.by !== pmPane);
          let sawUserAfter = false;
          let handled = false;
          for (let j = meta.eventIndex + 1; j < events.length; j++) {
            const le = events[j];
            const leType = le.type ?? le.kind;
            if (leType === 'user' && squash(stripUserMessageEnvelope(le.text))) sawUserAfter = true;
            if (leType !== 'thread' || le.task !== it.task) continue;
            const resolves = le.status !== 'blocked' || asksAgain(le);
            if (le.handled_by === 'pm') {
              handled = true;
              break;
            }
            if (workerAsked && resolves && (!le.by || le.by !== meta.by)) {
              handled = true;
              break;
            }
            if (pmPane && le.by === pmPane && resolves && !sawUserAfter) {
              handled = true;
              break;
            }
          }
          if (handled) it.handledByPm = true;
        }
      }
    } else if (it.kind === 'threads') {
      for (const row of it.rows) {
        if (answeredSet.has(row.task) && row.status === 'blocked' && !row.cleanup) {
          row.answered = true;
          row.waiting = false;
          row.tone = 'quiet';
        }
      }
    }
  }

  // Downgrade active `recovering` incidents once subsequent stream events or live turn progress
  // prove the recovery turn is already working (avoiding a long spinning recovery banner).
  if (incidentsByKey.size > 0) {
    const effectiveTurnInfo =
      opts.pmTurnInfo ?? ((pmRecord?.turn as Record<string, unknown> | undefined) ?? null);
    const effectiveTurn2 = opts.pmTurn2 ?? pmRecord?.turn2 ?? null;
    let latestRecoveringMeta: IncidentMeta | null = null;
    for (const meta of incidentsByKey.values()) {
      const st = String(meta.block.status || '').trim().toLowerCase();
      if (st === 'recovering' && (!latestRecoveringMeta || meta.eventIndex >= latestRecoveringMeta.eventIndex)) {
        latestRecoveringMeta = meta;
      }
    }

    for (const meta of incidentsByKey.values()) {
      const st = String(meta.block.status || '').trim().toLowerCase();
      if (st !== 'recovering' && st !== 'open') continue;
      const incMs = meta.block.atMs ?? 0;
      let progress: IncidentLiveProgressKind = 'none';
      for (let j = meta.eventIndex + 1; j < events.length; j++) {
        const laterEv = events[j];
        const evKind = classifyStreamProgressEvent(laterEv);
        if (evKind === 'none') continue;
        const evMs = eventAtMsOf(laterEv) ?? 0;
        if (incMs > 0 && evMs > 0 && evMs < incMs - 1000) continue;
        if (evKind === 'replied') {
          progress = 'replied';
          break;
        }
        progress = 'working';
      }
      if (progress !== 'replied' && meta === latestRecoveringMeta) {
        const liveProgress = detectLiveProgressAfterIncident(effectiveTurnInfo, effectiveTurn2, incMs);
        if (liveProgress === 'replied' || (liveProgress === 'working' && progress === 'none')) {
          progress = liveProgress;
        }
      }
      if (progress !== 'none') {
        const downgraded = applyIncidentProgressDowngrade(meta.block, progress, lang);
        meta.block.label = downgraded.label;
        meta.block.detail = downgraded.detail;
        meta.block.tone = downgraded.tone;
        meta.block.folded = downgraded.folded;
        meta.block.resumed = downgraded.resumed;
      }
    }
  }

  // Smart reply folding: newest reply & newly arrived replies stay open; older long replies fold unless expanded
  let newestPmKey = '';
  for (let i = flat.length - 1; i >= 0; i--) {
    if (flat[i].kind === 'pm') {
      newestPmKey = flat[i].key;
      break;
    }
  }

  for (const it of flat) {
    if (it.kind !== 'pm') continue;
    const isNewestOrFresh = it.key === newestPmKey || newlyArrivedSet.has(it.key);
    const isOpen = !it.long || isNewestOrFresh || expandedSet.has(it.key);
    it.folded = it.long && !isOpen;
    it.canFold = it.long && isOpen && !isNewestOrFresh;
  }

  if (opts.typing) {
    flat.push({ kind: 'typing', key: 'typing' });
  }

  // Group flat items into blocks (`DayDividerBlock`, `UserMessageBlock`, `IncidentTimelineBlock`, `ConversationTurn`)
  interface RawTurnBuilder {
    kind: 'turn';
    key: string;
    parts: TimelinePart[];
    said: boolean;
    bare?: boolean;
  }

  const rawBlocks: Array<
    DayDividerBlock | UserMessageBlock | IncidentTimelineBlock | SystemNoticeTimelineBlock | ReminderTimelineBlock | TypingTimelineBlock | RawTurnBuilder
  > = [];

  for (const item of flat) {
    if (
      item.kind === 'day' ||
      item.kind === 'user' ||
      item.kind === 'incident' ||
      item.kind === 'system_notice' ||
      item.kind === 'reminder' ||
      item.kind === 'typing'
    ) {
      rawBlocks.push(item);
      continue;
    }
    const last = rawBlocks[rawBlocks.length - 1];
    if (last?.kind === 'turn' && !last.said) {
      last.parts.push(item);
      last.said = item.kind === 'pm';
    } else {
      rawBlocks.push({
        kind: 'turn',
        key: `turn:${item.key}`,
        parts: [item],
        said: item.kind === 'pm',
      });
    }
  }

  const mergedBlocks: typeof rawBlocks = [];
  const lastNonTyping = [...rawBlocks].reverse().find((b) => b.kind !== 'typing');

  for (const block of rawBlocks) {
    const before = mergedBlocks[mergedBlocks.length - 1];
    if (block.kind === 'turn' && !block.said) {
      if (block !== lastNonTyping && before?.kind === 'turn' && before.said) {
        for (const part of block.parts) {
          if (part.kind !== 'about') before.parts.push(part);
        }
        continue;
      }
      block.bare = true;
    }
    mergedBlocks.push(block);
  }

  const finalBlocks: TimelineBlock[] = [];
  for (const block of mergedBlocks) {
    if (block.kind !== 'turn') {
      finalBlocks.push(block);
      continue;
    }
    const reply = (block.parts.find((p) => p.kind === 'pm') as PmReplyPart | undefined) ?? null;
    const coordinator = reply ? reply.by || pmPane : '';
    const shownHere = new Set<string>(
      block.parts.flatMap((p) =>
        p.kind === 'threads' ? p.rows.map((r) => r.task) : p.kind === 'question' ? [p.task] : [],
      ),
    );
    const namedAbout = new Set<string>();
    const aboutParts = block.parts.filter(
      (p): p is { kind: 'about' } & AboutThreadRef =>
        p.kind === 'about' &&
        Boolean(coordinator) &&
        p.by === coordinator &&
        !shownHere.has(p.task) &&
        !namedAbout.has(p.task) &&
        Boolean(namedAbout.add(p.task)),
    );
    const activities = block.parts.filter(
      (p): p is TurnActivityPart => p.kind === 'threads' || p.kind === 'question' || p.kind === 'decision',
    );
    const orderedParts: TimelinePart[] = [
      ...aboutParts,
      ...(reply ? [reply] : []),
      ...activities,
    ];
    if (!orderedParts.length) continue;

    finalBlocks.push({
      kind: 'turn',
      key: block.key,
      bare: Boolean(block.bare),
      aboutThreads: aboutParts.map(({ kind: _, ...ref }) => ref),
      reply,
      activities,
      parts: orderedParts,
    });
  }

  return finalBlocks;
}

export function buildConversationTurns(blocks: TimelineBlock[]): ConversationTurn[] {
  return (Array.isArray(blocks) ? blocks : []).filter(
    (b): b is ConversationTurn => b?.kind === 'turn',
  );
}

type FlatAnswerInput =
  | { kind: 'user'; failed?: string; answers?: string }
  | QuestionCardPart
  | ThreadsGroupPart
  | DecisionPart
  | { kind: string; failed?: string; answers?: string };

function computeAnsweredFromFlat(items: FlatAnswerInput[]): Set<string> {
  const answers = new Set<string>();
  for (const item of items) {
    if (item.kind === 'user') {
      const u = item as { failed?: string; answers?: string };
      if (!u.failed && u.answers) answers.add(u.answers);
    }
  }
  const out = new Set<string>(
    [...answers]
      .filter((k) => k.startsWith(ASK_PREFIX))
      .map((k) => k.slice(ASK_PREFIX.length)),
  );
  for (const item of items) {
    if (item.kind === 'question') {
      const q = item as QuestionCardPart;
      if (q.open && (q.answered || q.chosen >= 0 || answers.has(q.key))) {
        out.add(q.task);
      }
    } else if (item.kind === 'threads') {
      const tg = item as ThreadsGroupPart;
      for (const r of tg.rows) {
        if (r.answered) out.add(r.task);
      }
    }
  }
  return out;
}

const TIMELINE_BLOCK_ONLY_KINDS = new Set([
  'day',
  'turn',
  'typing',
  'incident',
  'system_notice',
]);

function isTimelineBlockList(list: unknown[]): list is TimelineBlock[] {
  return list.some((x) => {
    if (!x || typeof x !== 'object') return false;
    const rec = x as Record<string, unknown>;
    if ('parts' in rec || 'rawText' in rec) return true;
    if ('type' in rec) return false;
    const kind = String(rec.kind ?? '');
    if (TIMELINE_BLOCK_ONLY_KINDS.has(kind)) return true;
    return kind === 'reminder' && 'failedCards' in rec;
  });
}

function matchPendingAnsweredFromBlocks(
  blocks: TimelineBlock[],
  pending: PendingMessage[],
  tasks: TaskRecord[],
): Set<string> {
  const out = new Set<string>();
  if (!pending.length) return out;
  const openQuestions: QuestionCardPart[] = [];
  for (const b of blocks) {
    if (b.kind !== 'turn') continue;
    for (const act of b.activities) {
      if (act.kind === 'question' && act.open) openQuestions.push(act);
    }
  }
  const folded = foldReviews(tasks);
  for (const p of pending) {
    if (!p || p.status === 'failed' || p.failed || p.error) continue;
    const qKey = p.questionKey || p.question || '';
    if (qKey) {
      if (qKey.startsWith(ASK_PREFIX)) {
        out.add(qKey.slice(ASK_PREFIX.length));
        continue;
      }
      const byKey = openQuestions.find((q) => q.key === qKey);
      if (byKey) {
        out.add(byKey.task);
        continue;
      }
    }
    const words = squash(p.text);
    if (!words) continue;
    let matched = false;
    for (let i = openQuestions.length - 1; i >= 0; i--) {
      const q = openQuestions[i];
      if (q.title && words.startsWith(squash(answerText(q.title, '')))) {
        out.add(q.task);
        matched = true;
        break;
      }
    }
    if (!matched) {
      for (let i = folded.length - 1; i >= 0; i--) {
        const tk = folded[i];
        if (
          tk?.id &&
          tk.status === 'blocked' &&
          !tk.cleanup &&
          tk.title &&
          words.startsWith(squash(answerText(tk.title, '')))
        ) {
          out.add(tk.id);
          break;
        }
      }
    }
  }
  return out;
}

/**
 * Extracts task IDs whose conversation timeline already reflects a transition out of `blocked`
 * (e.g. `paused`, `in_progress`, `review`, `done`, `merged`, `abandoned`) so bell counts and
 * stops clear immediately even before `pm.py state` refreshes.
 */
export function resolvedTasksFromBlocks(blocks: TimelineBlock[] = []): Set<string> {
  const resolved = new Set<string>();
  const questionTasks = new Set<string>();
  const openQuestionTasks = new Set<string>();

  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (b.kind !== 'turn') continue;
    for (const act of b.activities) {
      if (act.kind === 'threads') {
        for (const r of act.rows) {
          if (r.task && r.status && r.status !== 'blocked') {
            resolved.add(r.task);
          }
        }
      } else if (act.kind === 'question' && act.task) {
        questionTasks.add(act.task);
        if (act.open) openQuestionTasks.add(act.task);
      }
    }
  }

  for (const taskId of questionTasks) {
    if (!openQuestionTasks.has(taskId)) {
      resolved.add(taskId);
    }
  }
  return resolved;
}

/**
 * Computes the set of blocked task IDs that the user has optimistically or durably answered
 * (either via clicking a quick option or sending a message prefixed with `【<task title>】`).
 * Accepts either `TimelineBlock[]` OR raw `(events, pending, tasks)`.
 */
export function answeredTasks(
  eventsOrBlocks: LedgerEvent[] | TimelineBlock[] = [],
  pending: PendingMessage[] = [],
  tasks: TaskRecord[] = [],
): Set<string> {
  const list = Array.isArray(eventsOrBlocks) ? eventsOrBlocks : [];
  const pendingList = Array.isArray(pending) ? pending : [];
  const alreadyBlocks = isTimelineBlockList(list);
  const blocks: TimelineBlock[] = alreadyBlocks
    ? list
    : timeline(list as LedgerEvent[], tasks, null, { pending: pendingList });

  const flatForCheck: FlatAnswerInput[] = [];
  for (const b of blocks) {
    if (b.kind === 'user') flatForCheck.push(b);
    else if (b.kind === 'turn') {
      for (const a of b.activities) flatForCheck.push(a);
    }
  }
  const out = computeAnsweredFromFlat(flatForCheck);
  if (alreadyBlocks && pendingList.length) {
    for (const id of matchPendingAnsweredFromBlocks(blocks, pendingList, tasks)) {
      out.add(id);
    }
  }
  return out;
}

export function markAnswered<T extends TaskRecord>(tasks: T[] = [], answered: Set<string>): T[] {
  if (!answered?.size) return tasks;
  return tasks.map((tk) =>
    tk?.status === 'blocked' && !tk.answered && answered.has(tk.id) ? { ...tk, answered: true } : tk,
  );
}

function markSettled<T extends TaskRecord>(
  tasks: T[] = [],
  answered: Set<string>,
  resolved: Set<string>,
): T[] {
  if (!answered.size && !resolved.size) return tasks;
  return tasks.map((tk) => {
    if (!tk) return tk;
    const isResolved =
      resolved.has(tk.id) ||
      (typeof tk.review_of === 'string' && Boolean(tk.review_of) && resolved.has(tk.review_of));
    if (isResolved && tk.status === 'blocked') {
      return { ...tk, status: 'paused', answered: true };
    }
    if (tk.status === 'blocked' && !tk.answered && answered.has(tk.id)) {
      return { ...tk, answered: true };
    }
    return tk;
  });
}

export function waitingCount(pm: PmRecord | string | null | undefined, tasks: TaskRecord[] = []): number {
  const folded = foldReviews(tasks);
  if (pm && typeof pm === 'object') {
    if (pm.name || Number.isFinite((pm.counts as { waiting?: number } | undefined)?.waiting)) {
      return sharedWaitingCount(pm, folded);
    }
  } else if (typeof pm === 'string' && pm) {
    return sharedWaitingCount({ name: pm }, folded);
  }
  return folded.filter((tk) => tk.status === 'blocked' && !tk.answered).length;
}

export interface BellStop {
  key: string;
  kind: 'question' | 'thread';
  task: string;
  blockKey?: string;
  thread?: string;
}

export interface BellCursorState {
  key: string;
  seen: string[];
}

export function bellStops(
  eventsOrBlocks: LedgerEvent[] | TimelineBlock[] = [],
  tasks: TaskRecord[] = [],
  pm: PmRecord | string | null = null,
  pending: PendingMessage[] = [],
): BellStop[] {
  const list = Array.isArray(eventsOrBlocks) ? eventsOrBlocks : [];
  const pendingList = Array.isArray(pending) ? pending : [];
  const blocks: TimelineBlock[] = isTimelineBlockList(list)
    ? list
    : timeline(list as LedgerEvent[], tasks, pm, { pending: pendingList });

  const answered = answeredTasks(blocks, pendingList, tasks);
  const resolved = resolvedTasksFromBlocks(blocks);
  const raw = Array.isArray(tasks) ? tasks : [];
  const folded = foldReviews(markSettled(raw, answered, resolved));
  const byId = new Map(folded.map((tk) => [tk.id, tk]));

  const openQuestions: Array<{ q: QuestionCardPart; blockKey: string }> = [];
  const askedTasks = new Set<string>();
  const seenCardTasks = new Set<string>();
  for (let bi = blocks.length - 1; bi >= 0; bi--) {
    const b = blocks[bi];
    if (b.kind !== 'turn') continue;
    for (let ai = b.activities.length - 1; ai >= 0; ai--) {
      const act = b.activities[ai];
      if (act.kind === 'question' && act.open) {
        askedTasks.add(act.task);
        const tk = byId.get(act.task);
        const stillWaiting = !tk || (tk.status === 'blocked' && !tk.answered && !tk.cleanup);
        if (
          stillWaiting &&
          !act.answered &&
          act.chosen < 0 &&
          !answered.has(act.task) &&
          !resolved.has(act.task) &&
          !seenCardTasks.has(act.task)
        ) {
          seenCardTasks.add(act.task);
          openQuestions.push({ q: act, blockKey: b.key });
        }
      }
    }
  }

  // Newest open unanswered question cards first (already collected newest -> oldest)
  const cardStops: BellStop[] = openQuestions.map(({ q, blockKey }) => ({
    key: q.key,
    kind: 'question',
    task: q.task,
    blockKey,
  }));

  const pmName = typeof pm === 'string' ? pm : pm?.name;
  const threadStops: BellStop[] = folded
    .filter(
      (tk) =>
        tk?.status === 'blocked' &&
        !tk.answered &&
        !tk.cleanup &&
        (!pmName || tk.pm === pmName) &&
        !askedTasks.has(tk.id) &&
        !answered.has(tk.id) &&
        !resolved.has(tk.id),
    )
    .map((tk) => ({
      key: `thread:${tk.id}`,
      kind: 'thread',
      task: tk.id,
      thread: tk.id,
    }));

  return [...cardStops, ...threadStops];
}

export function bellCount(
  pm: PmRecord | string | null | undefined,
  tasks: TaskRecord[] = [],
  answeredOrEvents?: Set<string> | LedgerEvent[] | TimelineBlock[],
  pending: PendingMessage[] = [],
): number {
  const raw = Array.isArray(tasks) ? tasks : [];
  const folded = foldReviews(raw);
  const pmName = typeof pm === 'string' ? pm : pm?.name;
  const projectFolded = folded.filter((tk) => !pmName || tk.pm === pmName);
  const isWaitingTask = (tk: TaskRecord) =>
    (!pmName || tk.pm === pmName) && tk.status === 'blocked' && !tk.answered && !tk.cleanup;

  let answered = new Set<string>();
  let resolved = new Set<string>();
  if (answeredOrEvents instanceof Set) {
    answered = answeredOrEvents;
  } else if (Array.isArray(answeredOrEvents) && answeredOrEvents.length > 0) {
    const blocks: TimelineBlock[] = isTimelineBlockList(answeredOrEvents)
      ? answeredOrEvents
      : timeline(answeredOrEvents as LedgerEvent[], raw, pm ?? null, { pending });
    answered = answeredTasks(blocks, pending, raw);
    resolved = resolvedTasksFromBlocks(blocks);
  }

  if (projectFolded.length > 0) {
    const settledTasks = answered.size || resolved.size ? markSettled(raw, answered, resolved) : raw;
    return foldReviews(settledTasks).filter(isWaitingTask).length;
  }

  const base = waitingCount(pm, folded);
  if (!answered.size && !resolved.size) return base;
  const before = folded.filter(isWaitingTask).length;
  const after = foldReviews(markSettled(raw, answered, resolved)).filter(isWaitingTask).length;
  return Math.max(0, base - Math.max(0, before - after));
}

export function bellNext(
  stops: BellStop[],
  last?: BellCursorState | null,
): { stop: BellStop | null; cursor: BellCursorState | null } {
  if (!Array.isArray(stops) || !stops.length) {
    return { stop: null, cursor: null };
  }
  const seenKeys = stops.map((s) => s.key);
  const known = Boolean(last && stops.every((s) => last.seen.includes(s.key)));
  const at = known && last ? last.seen.indexOf(last.key) : -1;
  const picked = (at >= 0 ? stops.find((s) => last!.seen.indexOf(s.key) > at) : undefined) || stops[0];
  return {
    stop: picked,
    cursor: { key: picked.key, seen: seenKeys },
  };
}

export function threadQuestion(
  task?: TaskRecord | null,
  blocks: TimelineBlock[] = [],
  events: LedgerEvent[] = [],
): {
  key: string;
  title: string;
  text: string;
  options: string[];
  optionNotes: string[];
  recommended: boolean;
  recommendedIndex: number;
} | null {
  if (!task?.id || task.status !== 'blocked' || task.answered || task.cleanup) return null;

  const taskIds = new Set<string>([task.id]);
  if (task.sourceId) taskIds.add(task.sourceId);

  for (let bi = blocks.length - 1; bi >= 0; bi--) {
    const b = blocks[bi];
    if (b.kind !== 'turn') continue;
    for (let ai = b.activities.length - 1; ai >= 0; ai--) {
      const act = b.activities[ai];
      if (act.kind === 'question' && taskIds.has(act.task) && act.open) {
        if (act.answered || act.chosen >= 0) return null;
        return {
          key: act.key,
          title: act.title,
          text: act.text,
          options: act.options,
          optionNotes: act.optionNotes,
          recommended: act.recommended,
          recommendedIndex: act.recommendedIndex,
        };
      }
    }
  }

  // Fallback to raw project conversation events when `blocks` is empty and `pm state`
  // did not include `options`/`option_notes`/`recommended` on the task record.
  const taskHasOptions =
    Array.isArray(task.options) && task.options.some((o) => Boolean(squash(o)));
  if (!taskHasOptions && Array.isArray(events) && events.length > 0) {
    for (let ei = events.length - 1; ei >= 0; ei--) {
      const ev = events[ei];
      if (!ev) continue;
      const type = ev.type ?? ev.kind;
      if (type !== 'thread' && type !== 'question') continue;
      const evTask = String(ev.task ?? '').trim();
      if (!evTask || !taskIds.has(evTask)) continue;
      if (type === 'thread' && ev.status && ev.status !== 'blocked') {
        // Stop at the latest non-blocked transition so stale options from earlier rounds never leak.
        break;
      }
      if (type === 'question' || ev.status === 'blocked') {
        const offeredFromEv = (Array.isArray(ev.options) ? ev.options : [])
          .map((o, idx) => [squash(o), squash(Array.isArray(ev.option_notes) ? ev.option_notes[idx] : '')] as const)
          .filter(([o]) => Boolean(o));
        const evText = cleanTaskLog(ev.text).text;
        if (offeredFromEv.length > 0 || asksAgain(ev) || type === 'question') {
          const recIdx = resolveRecommendedIndex(ev.recommended, ev.recommended_index, offeredFromEv.length);
          const fallbackLatest = cleanTaskLog(typeof task.latest === 'string' ? task.latest : '').text;
          return {
            key: askKey(task.id),
            title: String(task.title || ev.title || task.id),
            text: evText || fallbackLatest,
            options: offeredFromEv.map(([o]) => o),
            optionNotes: offeredFromEv.map(([, why]) => why),
            recommended: recIdx >= 0,
            recommendedIndex: recIdx,
          };
        }
        // Stop at the newest blocked event even when it carries neither options nor
        // `status=blocked` text, so stale options from an earlier blocked event never leak.
        break;
      }
    }
  }

  const log = Array.isArray(task.log) ? task.log : [];
  const askingEntry = [...log]
    .reverse()
    .find((e) => /\bstatus\s*=\s*blocked\b/.test(typeof e === 'string' ? e : String(e?.text ?? '')));
  const rawAsking =
    typeof askingEntry === 'string' ? askingEntry : askingEntry?.text ?? (typeof task.latest === 'string' ? task.latest : '');
  const text = cleanTaskLog(String(rawAsking ?? '')).text;
  const offered = (Array.isArray(task.options) ? task.options : [])
    .map((o, idx) => [squash(o), squash(Array.isArray(task.option_notes) ? task.option_notes[idx] : '')] as const)
    .filter(([o]) => Boolean(o));
  const recIdx = resolveRecommendedIndex(task.recommended, task.recommended_index, offered.length);

  return {
    key: askKey(task.id),
    title: task.title || task.id,
    text,
    options: offered.map(([o]) => o),
    optionNotes: offered.map(([, why]) => why),
    recommended: recIdx >= 0,
    recommendedIndex: recIdx,
  };
}

const QUESTION_PROMPT_LEAD_RE =
  /^(?:please\s+(?:confirm|choose|select|pick|decide|specify|let\s+me\s+know|tell|provide|reply)\b|which\b|what\b|should\b|would\b|could\b|do\s+you\b|can\s+you\b|confirm\b|choose\b|pick\b|select\b|请(?:确认|选择|拍板|告知|说明|决定|指定|补充|回复|选)|需要你(?:确认|选择|拍板|决定|提供|回复)?|是否|你(?:希望|想|倾向|更倾向|要)|请问|下一步)/i;

const QUESTION_PROMPT_TAIL_RE = /[?？:：]\s*$/;
const MARKDOWN_NON_PROSE_LINE_RE = /^\s*(?:[-*+]|\d+[.)]|#{1,6}\s|>|\||```|~~~)/;

function isQuestionPromptCandidate(text: string, maxLen: number): boolean {
  const s = text.trim();
  if (s.length < 4 || s.length > maxLen) return false;
  if (MARKDOWN_NON_PROSE_LINE_RE.test(s)) return false;
  return QUESTION_PROMPT_TAIL_RE.test(s) || QUESTION_PROMPT_LEAD_RE.test(s);
}

/**
 * Splits a question card's body text into optional background `context` and a
 * prominent core `prompt` sentence/paragraph, without dropping or mutating text.
 */
export function splitQuestionPrompt(rawText?: string | null): {
  context: string;
  prompt: string;
} {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) return { context: '', prompt: '' };

  // 1. Multi-paragraph split (respecting fenced code blocks)
  const lines = trimmed.split('\n');
  const blocks: string[] = [];
  let buf: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      buf.push(line);
      continue;
    }
    if (!inFence && line.trim() === '') {
      if (buf.length > 0) {
        blocks.push(buf.join('\n').trim());
        buf = [];
      }
      continue;
    }
    buf.push(line);
  }
  if (buf.length > 0) blocks.push(buf.join('\n').trim());

  if (blocks.length >= 2) {
    const lastBlock = blocks[blocks.length - 1];
    if (!lastBlock.includes('\n') && isQuestionPromptCandidate(lastBlock, 240)) {
      const ctx = blocks.slice(0, -1).join('\n\n').trim();
      if (ctx.length >= 12) {
        return { context: ctx, prompt: lastBlock };
      }
    }
    return { context: '', prompt: trimmed };
  }

  // 2. Single-block multi-line split (only when plain prose, not fenced/list/table)
  if (trimmed.includes('```') || trimmed.includes('~~~')) {
    return { context: '', prompt: trimmed };
  }
  const nonEmptyLines = lines.map((l) => l.trim()).filter(Boolean);
  if (nonEmptyLines.length >= 2) {
    const lastLine = nonEmptyLines[nonEmptyLines.length - 1];
    const prevLines = nonEmptyLines.slice(0, -1).join('\n').trim();
    if (prevLines.length >= 16 && isQuestionPromptCandidate(lastLine, 220)) {
      return { context: prevLines, prompt: lastLine };
    }
    return { context: '', prompt: trimmed };
  }

  // 3. Single-paragraph sentence split (e.g. "<context>。请确认……：" or "<context>. Which option?")
  if (MARKDOWN_NON_PROSE_LINE_RE.test(trimmed)) {
    return { context: '', prompt: trimmed };
  }

  let inBacktick = false;
  let parenDepth = 0;
  let lastSplitIdx = -1;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '`') {
      inBacktick = !inBacktick;
      continue;
    }
    if (inBacktick) continue;
    if (ch === '(' || ch === '（' || ch === '[') {
      parenDepth += 1;
      continue;
    }
    if ((ch === ')' || ch === '）' || ch === ']') && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (parenDepth > 0) continue;

    if (ch === '。' || ch === '！') {
      let next = i + 1;
      while (next < trimmed.length && /\s/.test(trimmed[next])) next += 1;
      if (next < trimmed.length) {
        lastSplitIdx = next;
      }
    } else if (ch === '.' || ch === '!') {
      const nextCh = trimmed[i + 1] ?? '';
      if (nextCh === ' ' || nextCh === '\t') {
        let next = i + 1;
        while (next < trimmed.length && /\s/.test(trimmed[next])) next += 1;
        const startCh = trimmed[next] ?? '';
        const prevWord = trimmed.slice(Math.max(0, i - 4), i).toLowerCase();
        const isAbbrev = /(?:^|\s)(?:e\.g|i\.e|vs|mr|ms|dr|etc)$/.test(prevWord);
        if (!isAbbrev && /[A-Z\u4e00-\u9fff]/.test(startCh)) {
          lastSplitIdx = next;
        }
      }
    }
  }

  if (lastSplitIdx > 0) {
    const ctx = trimmed.slice(0, lastSplitIdx).trim();
    const ask = trimmed.slice(lastSplitIdx).trim();
    if (ctx.length >= 16 && isQuestionPromptCandidate(ask, 180)) {
      return { context: ctx, prompt: ask };
    }
  }

  return { context: '', prompt: trimmed };
}

export { isApiErrorMessageText } from './threads';
