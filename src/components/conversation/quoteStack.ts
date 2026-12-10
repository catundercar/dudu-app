import { quoteDedupeKey } from '../../shared/domain/quotes.js';
import {
  type AttachmentItem,
  buildOutgoingMessage,
  clearDraft,
  decodeAppQuotes,
  type Lang,
  normalizeQuote,
  projectDraftPrefix,
  readDrafts,
  saveDraft,
  QUOTE_LIMIT,
  type QuoteItem,
  splitMessageAttachments,
} from '../../domain';

export const QUOTE_REPLIES_STORAGE_KEY = 'dudu.quoteReplies';

export interface PendingQuoteEntry {
  quote: QuoteItem;
  reply: string;
}

export interface IncomingQuotePush {
  entries: PendingQuoteEntry[];
  nonce: number;
  focusComposer?: boolean;
}

export interface AnnotatedQuoteSegment {
  quote: QuoteItem;
  reply: string;
}

export interface ParsedAnnotatedQuoteMessage {
  isAnnotated: boolean;
  answerPrefix: string;
  segments: AnnotatedQuoteSegment[];
  overallText: string;
}

export { quoteDedupeKey };

export function cleanReplyText(reply?: string | null): string {
  return String(reply ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

export function upsertPendingQuotes(
  existing: PendingQuoteEntry[],
  incoming: PendingQuoteEntry[],
  lang: Lang | string = 'en',
): PendingQuoteEntry[] {
  const next = Array.isArray(existing) ? existing.map((item) => ({ ...item })) : [];

  for (const rawItem of Array.isArray(incoming) ? incoming : []) {
    const normalized = normalizeQuote(rawItem?.quote, lang);
    if (!normalized) continue;
    const reply = cleanReplyText(rawItem?.reply);
    const key = quoteDedupeKey(normalized);

    const existingIdx = next.findIndex(
      (item) => item.quote.id === normalized.id || quoteDedupeKey(item.quote) === key,
    );
    if (existingIdx >= 0) {
      next[existingIdx] = {
        quote: next[existingIdx].quote,
        reply: reply || next[existingIdx].reply,
      };
    } else if (next.length < QUOTE_LIMIT) {
      next.push({ quote: normalized, reply });
    }
  }

  return next;
}

export function updatePendingQuoteReply(
  list: PendingQuoteEntry[],
  quoteId: string,
  reply: string,
): PendingQuoteEntry[] {
  const cleaned = cleanReplyText(reply);
  return (Array.isArray(list) ? list : []).map((item) =>
    item.quote.id === quoteId ? { ...item, reply: cleaned } : item,
  );
}

export function removePendingQuote(
  list: PendingQuoteEntry[],
  quoteId: string,
): PendingQuoteEntry[] {
  return (Array.isArray(list) ? list : []).filter((item) => item.quote.id !== quoteId);
}

// ---- Companion Draft Reply Persistence (avoids touching domain/composer.ts) ----

const fallbackReplyStore = new Map<string, string>();

function getReplyStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  try {
    const ls =
      typeof globalThis !== 'undefined'
        ? (globalThis as { localStorage?: Storage }).localStorage
        : undefined;
    if (ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function') {
      return ls;
    }
  } catch {
    /* ignore storage errors */
  }
  return {
    getItem: (k: string) => (fallbackReplyStore.has(k) ? fallbackReplyStore.get(k)! : null),
    setItem: (k: string, v: string) => {
      fallbackReplyStore.set(k, String(v));
    },
  };
}

function readAllQuoteReplies(
  storage?: Pick<Storage, 'getItem'> | null,
): Record<string, Record<string, string>> {
  const store = storage === undefined ? getReplyStorage() : storage;
  if (!store) return {};
  try {
    const raw = store.getItem(QUOTE_REPLIES_STORAGE_KEY);
    if (!raw || !raw.trim()) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, Record<string, string>>;
  } catch {
    return {};
  }
}

export function readQuoteReplies(
  draftKey: string,
  storage?: Pick<Storage, 'getItem'> | null,
): Record<string, string> {
  if (!draftKey) return {};
  const all = readAllQuoteReplies(storage);
  const entry = all[draftKey];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return {};
  return entry;
}

export function saveQuoteReplies(
  draftKey: string,
  entries: PendingQuoteEntry[],
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): void {
  if (!draftKey) return;
  const store = storage === undefined ? getReplyStorage() : storage;
  if (!store) return;

  const all = readAllQuoteReplies(store);
  const replyMap: Record<string, string> = {};
  for (const item of entries) {
    const cleaned = cleanReplyText(item.reply);
    if (cleaned && item.quote?.id) {
      replyMap[item.quote.id] = cleaned;
    }
  }

  const next = { ...all };
  if (Object.keys(replyMap).length > 0) {
    next[draftKey] = replyMap;
  } else {
    delete next[draftKey];
  }

  try {
    store.setItem(QUOTE_REPLIES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore quota errors */
  }
}

export function clearQuoteReplies(
  draftKey: string,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): void {
  saveQuoteReplies(draftKey, [], storage);
}

export function composerDraftSnapshot(key: string): string | undefined {
  try {
    return JSON.stringify([readDrafts()[key], readQuoteReplies(key)]);
  } catch {
    return undefined;
  }
}

export function clearSubmittedDraft(key: string, snapshot?: string): void {
  if (!key || snapshot === undefined || composerDraftSnapshot(key) !== snapshot) return;
  try {
    clearDraft(key);
    clearQuoteReplies(key);
  } catch {
    // A completed send stays delivered if storage becomes unavailable.
  }
}

export function clearHostComposerItems(hostId: string): void {
  const prefix = projectDraftPrefix(hostId);
  for (const [key, draft] of Object.entries(readDrafts())) {
    if (key.startsWith(prefix) && (draft.quotes.length || draft.mentions.length || draft.attachments.length)) {
      saveDraft(key, { quotes: [], mentions: [], attachments: [] });
    }
  }
  for (const key of Object.keys(readAllQuoteReplies())) {
    if (key.startsWith(prefix)) clearQuoteReplies(key);
  }
}

export function hydratePendingQuotes(
  quotes: QuoteItem[],
  draftKey: string,
  storage?: Pick<Storage, 'getItem'> | null,
): PendingQuoteEntry[] {
  const replies = readQuoteReplies(draftKey, storage);
  return (Array.isArray(quotes) ? quotes : []).map((q) => ({
    quote: q,
    reply: cleanReplyText(replies[q.id] ?? ''),
  }));
}

// ---- Multi-Quote Annotated Wire Serializer & Parser ----

/**
 * Builds the canonical outgoing message for zero, one, or multiple pending quotes
 * (each optionally carrying its own per-quote reply) plus optional overall composer prose
 * and attachments.
 */
export function buildMultiQuoteOutgoingMessage(
  overallText: string,
  pendingQuotes: PendingQuoteEntry[] = [],
  attachments: Array<AttachmentItem | string> = [],
  opts: { lang?: Lang | string; to?: string } = {},
): string {
  const quotes = pendingQuotes.flatMap(entry => {
    const quote = normalizeQuote(entry?.quote, opts.lang);
    return quote ? [{ ...quote, reply: cleanReplyText(entry.reply) }] : [];
  });
  return buildOutgoingMessage(overallText, quotes, attachments, opts);
}

export function parseAnnotatedQuoteMessage(rawUserText?: string | null): ParsedAnnotatedQuoteMessage {
  const { text } = splitMessageAttachments(rawUserText);
  const { quotes, answerPrefix, overallText } = decodeAppQuotes(text);
  if (!quotes.some(q => q.reply)) {
    return { isAnnotated: false, answerPrefix: '', segments: [], overallText: '' };
  }
  return {
    isAnnotated: true,
    answerPrefix,
    segments: quotes.map(quote => ({ quote, reply: quote.reply ?? '' })),
    overallText,
  };
}
