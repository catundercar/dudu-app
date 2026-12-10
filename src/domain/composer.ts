import { extractMentionLinks } from '../shared/domain/mentions.js';
import {
  decodeQuotedMessage,
  formatQuotedMessage as formatWireQuotes,
  normalizeQuote as normalizeWireQuote,
  normalizeQuoteRange as sharedQuoteRange,
  quoteDedupeKey,
  quoteScope,
  QUOTE_LIMIT,
  QUOTE_SCOPES as wireScopes,
} from '../shared/domain/quotes.js';
import type { StagedAttachment, TaskRecord } from '../bridge/types';
import {
  fileName,
  formatBytes,
  isImagePath,
  type LibraryFileEntry,
  libraryDocTitle,
  type MemoryFileEntry,
} from './documents';
import { type Lang, normalizeLang, squash, t } from './i18n';
import { formatTaskNumber, taskNumber } from './terminals';
import { CLOSED_STATUSES, foldReviews } from './threads';

export { fileName, formatBytes, isImagePath };

export const DRAFTS_STORAGE_KEY = 'dudu.drafts';
export const DRAFT_LIMIT = 40;
export { QUOTE_LIMIT };
export const QUOTE_SCOPES = wireScopes as readonly QuoteScope[];
export const PENDING_MENTION_KINDS = ['thread', 'doc', 'memory', 'file', 'session'] as const;

export type PendingMentionKind = (typeof PENDING_MENTION_KINDS)[number];

export interface PendingMention {
  key: string;
  kind: PendingMentionKind;
  trigger: '@' | '#';
  target: string;
  label: string;
  subtitle?: string;
  number?: number | null;
  wireText: string;
}

export interface IncomingMentionPush {
  mentions: PendingMention[];
  nonce: number;
  focusComposer?: boolean;
}

export type QuoteScope = ReturnType<typeof quoteScope>;

export interface QuoteRange {
  start?: number;
  end?: number;
  paragraph?: number;
  kind?: string;
}

export interface QuoteItem {
  id: string;
  sourceEventKey: string;
  targetKey?: string;
  author?: string;
  time?: string;
  preview: string;
  fullText: string;
  text?: string;
  scope: QuoteScope;
  reply?: string;
  scopeLabel: string;
  range?: QuoteRange;
}

export type AttachmentItem = StagedAttachment;

export interface DraftEntry {
  text: string;
  mentions: PendingMention[];
  quotes: QuoteItem[];
  attachments: AttachmentItem[];
  updatedAt: number;
}

export function projectDraftPrefix(hostId: string): string {
  return `[${JSON.stringify(hostId)},"pm",`;
}

export function draftKey(
  scope: 'pm' | 'thread' | 'quick' | 'side-chat',
  id?: string | null,
  hostId?: string,
): string {
  const cleanId = String(id ?? '').trim();
  if (!cleanId) return '';
  if (scope === 'thread' && hostId === undefined) return `thread:${cleanId}`;
  return JSON.stringify([hostId ?? 'local', scope, cleanId]);
}

export function normalizeQuoteRange(raw?: Partial<QuoteRange> | null): QuoteRange | undefined {
  return sharedQuoteRange(raw) ?? undefined;
}

function stripQuoteCodeFences(text: string): string {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/^\s*(?:`{3,}|~{3,})[^\n]*\n?/, '')
    .replace(/\n?\s*(?:`{3,}|~{3,})\s*$/, '');
}

export function quotePreviewLine(text: string, maxLen: number = 96): string {
  const stripped = stripQuoteCodeFences(text);
  const line = squash(stripped || text);
  if (!line || line.length <= maxLen) return line;
  return `${line.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function formatQuoteScopeLabel(
  scope: QuoteScope,
  range?: QuoteRange,
  lang: Lang | string = 'en',
): string {
  if (scope === 'selection') return t(lang, 'quoteScopeSelection');
  if (scope === 'paragraph') return t(lang, 'quoteScopeParagraph', range?.paragraph);
  return t(lang, 'quoteScopeMessage');
}

export function normalizeQuote(raw?: Partial<QuoteItem> | null, lang: Lang | string = 'en'): QuoteItem | null {
  if (!raw) return null;
  const wire = normalizeWireQuote(raw);
  if (!wire) return null;
  const { text: fullText, targetKey: sourceEventKey, range, id } = wire;
  const explicitScope = quoteScope(wire);
  const preview = String(raw.preview ?? '').trim() || quotePreviewLine(fullText);
  const scopeLabel = String(raw.scopeLabel ?? '').trim() || formatQuoteScopeLabel(explicitScope, range, lang);

  return {
    id,
    sourceEventKey,
    targetKey: sourceEventKey,
    ...(raw.author ? { author: String(raw.author) } : {}),
    ...(raw.time ? { time: String(raw.time) } : {}),
    preview,
    fullText,
    text: fullText,
    ...(wire.reply ? { reply: wire.reply } : {}),
    scope: explicitScope,
    scopeLabel,
    ...(range ? { range } : {}),
  };
}

function normalizeQuoteList(list: unknown, lang: Lang | string = 'en'): QuoteItem[] {
  const out: QuoteItem[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(list) ? list : []) {
    const q = normalizeQuote(item as Partial<QuoteItem>, lang);
    if (!q) continue;
    const dedupeKey = quoteDedupeKey(q);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(q);
    if (out.length >= QUOTE_LIMIT) break;
  }
  return out;
}

export function withQuote(
  quotes: QuoteItem[] = [],
  ...added: Array<Partial<QuoteItem> | Array<Partial<QuoteItem>>>
): QuoteItem[] {
  const flatAdded = added.flatMap((x) => (Array.isArray(x) ? x : [x]));
  return normalizeQuoteList([...(Array.isArray(quotes) ? quotes : []), ...flatAdded]);
}

export function withoutQuote(quotes: QuoteItem[] = [], id: string): QuoteItem[] {
  return (Array.isArray(quotes) ? quotes : []).filter((q) => q?.id !== id);
}

/**
 * Formats a user message with quoted blocks serialized as canonical `> [↩ label](quote:...)` headers.
 * Supports both `formatQuotedMessage(text, quotes, opts)` and `formatQuotedMessage(quotes, text, opts)`.
 */
export function formatQuotedMessage(
  textOrQuotes: string | Array<Partial<QuoteItem>>,
  quotesOrText: Array<Partial<QuoteItem>> | string = [],
  opts: { to?: string } = {},
): string {
  const quotesFirst = Array.isArray(textOrQuotes);
  const rawQuotes = quotesFirst ? textOrQuotes : (Array.isArray(quotesOrText) ? quotesOrText : []);
  const rawText = quotesFirst ? (typeof quotesOrText === 'string' ? quotesOrText : '') : String(textOrQuotes ?? '');

  return formatWireQuotes(rawQuotes, rawText, opts);
}

export function decodeAppQuotes(raw?: string | null) {
  const decoded = decodeQuotedMessage(raw);
  const quotes: QuoteItem[] = decoded.quotes.map(q => {
    // Older App headers localized the scope suffix before scopes were encoded in the URI.
    let { author, time } = q;
    let scope: QuoteScope = quoteScope(q);
    if (/^(片段|第\s*\d+\s*段)$/.test(time)) {
      if (scope === 'message') scope = time === '片段' ? 'selection' : 'paragraph';
      const parts = author.split(' · ');
      time = parts.length > 1 ? parts.pop()! : '';
      author = parts.join(' · ');
    }
    return {
      ...q, author, time, scope,
      sourceEventKey: q.targetKey,
      fullText: q.text,
      preview: quotePreviewLine(q.text),
      scopeLabel: formatQuoteScopeLabel(scope, q.range),
    };
  });
  return { ...decoded, quotes };
}

export function splitQuotedMessage(raw?: string | null): { text: string; quotes: QuoteItem[] } {
  const { quotes, answerPrefix, overallText } = decodeAppQuotes(raw);
  if (quotes.length) return { text: answerPrefix + overallText, quotes };

  // Historical App messages also used plain Markdown blockquotes without a target.
  const text = String(raw ?? '').trim();
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const prefix = /^【[^】]+】$/.test(lines[0]) ? lines.shift() : '';
  const end = lines.findIndex(line => !line.startsWith('>'));
  if (end > 0 && !lines[0].includes('(quote:')) {
    const body = lines.slice(end).join('\n').trim();
    const fullText = lines.slice(0, end).map(line => line.replace(/^>[ \t]?/, '')).join('\n').trim();
    const quote = normalizeQuote({ id: `plain#0#${fullText.slice(0, 24)}`, fullText, scope: 'selection' });
    if (quote && body) return { text: (prefix ?? '') + body, quotes: [quote] };
  }
  return { text, quotes: [] };
}

export interface MarkdownParagraphBlock {
  index: number;
  kind: 'paragraph' | 'heading' | 'code' | 'blockquote' | 'list-item' | 'table' | 'hr';
  markdown: string;
  text: string;
  start: number;
  end: number;
  quotable: boolean;
}

export function splitMarkdownParagraphs(markdown: string): MarkdownParagraphBlock[] {
  const raw = String(markdown ?? '').replace(/\r\n?/g, '\n');
  if (!raw.trim()) return [];

  const rawLines = raw.split('\n');
  const lines: Array<{ line: string; start: number; end: number }> = [];
  let offset = 0;
  for (const line of rawLines) {
    lines.push({ line, start: offset, end: offset + line.length });
    offset += line.length + 1;
  }

  const blocks: MarkdownParagraphBlock[] = [];
  let quotableIdx = 0;

  const emit = (kind: MarkdownParagraphBlock['kind'], from: number, to: number, quotable: boolean = true) => {
    while (from <= to && !lines[from].line.trim()) from++;
    while (to >= from && !lines[to].line.trim()) to--;
    if (from > to) return;
    const start = lines[from].start;
    const end = lines[to].end;
    const md = raw.slice(start, end);
    const plain = md
      .replace(/^\s*#{1,6}\s+/gm, '')
      .replace(/^\s*(?:>\s?)+/gm, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\*\*|__|~~|`/g, '')
      .trim();
    const isQuotable = quotable && Boolean(plain);
    blocks.push({
      index: isQuotable ? quotableIdx++ : -1,
      kind,
      markdown: md,
      text: kind === 'code' ? md.trim() : plain,
      start,
      end,
      quotable: isQuotable,
    });
  };

  let i = 0;
  while (i < lines.length) {
    const cur = lines[i].line;
    if (!cur.trim()) {
      i++;
      continue;
    }
    const fence = /^( {0,3})(`{3,}|~{3,})/.exec(cur);
    if (fence) {
      const from = i++;
      const closeRe = new RegExp(`^ {0,3}${fence[2][0]}{${fence[2].length},}[ \\t]*$`);
      while (i < lines.length && !closeRe.test(lines[i].line)) i++;
      if (i < lines.length) i++;
      emit('code', from, i - 1, true);
      continue;
    }
    if (/^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(cur)) {
      emit('hr', i, i, false);
      i++;
      continue;
    }
    if (/^ {0,3}#{1,6}(?:[ \t]+|$)/.test(cur)) {
      emit('heading', i, i, true);
      i++;
      continue;
    }
    if (/^ {0,3}>/.test(cur)) {
      const from = i++;
      while (i < lines.length && lines[i].line.trim() && /^ {0,3}>/.test(lines[i].line)) i++;
      emit('blockquote', from, i - 1, true);
      continue;
    }
    if (/^( {0,3})([-*+]|\d{1,9}[.)])(?:[ \t]+|$)/.test(cur)) {
      const from = i++;
      while (i < lines.length && lines[i].line.trim() && /^ {2,}/.test(lines[i].line)) i++;
      emit('list-item', from, i - 1, true);
      continue;
    }
    const from = i++;
    while (
      i < lines.length &&
      lines[i].line.trim() &&
      !/^( {0,3})(`{3,}|~{3,}|#{1,6}\s|>|([-*+]|\d{1,9}[.)])\s)/.test(lines[i].line)
    ) {
      i++;
    }
    emit('paragraph', from, i - 1, true);
  }

  return blocks;
}

export function locateQuoteRange(rawText: string, excerpt: string): QuoteRange | undefined {
  const raw = String(rawText ?? '').replace(/\r\n?/g, '\n');
  const needle = String(excerpt ?? '').replace(/\r\n?/g, '\n').trim();
  if (!raw || !needle) return undefined;
  const paras = splitMarkdownParagraphs(raw);
  const idx = raw.indexOf(needle);
  if (idx >= 0) {
    const start = idx;
    const end = idx + needle.length;
    const hit = paras.find((p) => p.quotable && start >= p.start && end <= p.end);
    return normalizeQuoteRange({ start, end, paragraph: hit?.index, kind: hit?.kind });
  }
  const flatNeedle = squash(needle);
  const paraHit = paras.find((p) => p.quotable && squash(p.text) === flatNeedle);
  if (paraHit) {
    return normalizeQuoteRange({
      start: paraHit.start,
      end: paraHit.end,
      paragraph: paraHit.index,
      kind: paraHit.kind,
    });
  }
  return undefined;
}

// ---- Persistent Drafts in localStorage --------------------------------------

const fallbackDraftStore = new Map<string, string>();
const fallbackStorage: Storage = {
  get length() {
    return fallbackDraftStore.size;
  },
  clear() {
    fallbackDraftStore.clear();
  },
  getItem(key: string) {
    return fallbackDraftStore.has(key) ? fallbackDraftStore.get(key)! : null;
  },
  key(index: number) {
    return [...fallbackDraftStore.keys()][index] ?? null;
  },
  removeItem(key: string) {
    fallbackDraftStore.delete(key);
  },
  setItem(key: string, value: string) {
    fallbackDraftStore.set(key, String(value));
  },
};

function getDefaultStorage(): Storage {
  try {
    const ls =
      typeof globalThis !== 'undefined' ? (globalThis as { localStorage?: Storage }).localStorage : undefined;
    if (ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function') {
      return ls;
    }
  } catch {
    /* fall through to in-memory storage */
  }
  return fallbackStorage;
}

function normalizeAttachment(raw: unknown): AttachmentItem | null {
  if (typeof raw === 'string') {
    const p = raw.trim();
    if (!p.startsWith('/')) return null;
    return { path: p, name: fileName(p), bytes: 0, isImage: isImagePath(p) };
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Partial<AttachmentItem>;
    const p = String(obj.path ?? '').trim();
    if (!p) return null;
    return {
      path: p,
      name: String(obj.name || fileName(p)),
      bytes: Math.max(0, Number(obj.bytes) || 0),
      isImage: obj.isImage !== undefined ? Boolean(obj.isImage) : isImagePath(p),
    };
  }
  return null;
}

function normalizeAttachments(list: unknown): AttachmentItem[] {
  const out: AttachmentItem[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(list) ? list : []) {
    const norm = normalizeAttachment(item);
    if (!norm || seen.has(norm.path)) continue;
    seen.add(norm.path);
    out.push(norm);
  }
  return out;
}

function decodeRefTargetSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function normalizePendingMention(raw?: Partial<PendingMention> | null): PendingMention | null {
  if (!raw || typeof raw !== 'object') return null;
  const kind = PENDING_MENTION_KINDS.includes(raw.kind as PendingMentionKind)
    ? (raw.kind as PendingMentionKind)
    : null;
  const target = String(raw.target ?? '').trim();
  const wireText = String(raw.wireText ?? '').trim();
  if (!kind || !target || !wireText) return null;

  const trigger: '@' | '#' = raw.trigger === '#' ? '#' : '@';
  const rawNum = Number(raw.number);
  const number = Number.isInteger(rawNum) && rawNum > 0 ? rawNum : undefined;
  const label = String(raw.label ?? '').trim() || (number ? `#${number}` : fileName(target) || target);
  const subtitle = typeof raw.subtitle === 'string' && raw.subtitle.trim() ? raw.subtitle.trim() : undefined;
  const keyPrefix = kind === 'doc' ? 'library' : kind;
  const key = String(raw.key ?? '').trim() || `${keyPrefix}:${target}`;

  return {
    key,
    kind,
    trigger,
    target,
    label,
    ...(subtitle ? { subtitle } : {}),
    ...(number !== undefined ? { number } : {}),
    wireText,
  };
}

function normalizePendingMentionList(list: unknown): PendingMention[] {
  const out: PendingMention[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(list) ? list : []) {
    const norm = normalizePendingMention(item as Partial<PendingMention>);
    if (!norm || seen.has(norm.key)) continue;
    seen.add(norm.key);
    out.push(norm);
  }
  return out;
}

export function withMention(
  mentions: PendingMention[] = [],
  ...added: Array<Partial<PendingMention> | Array<Partial<PendingMention>>>
): PendingMention[] {
  const flatAdded = added.flatMap((x) => (Array.isArray(x) ? x : [x]));
  return normalizePendingMentionList([...(Array.isArray(mentions) ? mentions : []), ...flatAdded]);
}

export function withoutMention(mentions: PendingMention[] = [], key: string): PendingMention[] {
  return (Array.isArray(mentions) ? mentions : []).filter((m) => m?.key !== key);
}

// Retain individual edits and deletions for this session if storage is temporarily unwritable.
const unsavedDrafts = new WeakMap<object, Map<string, DraftEntry | null>>();

export function readDrafts(
  storageOrJson?: Pick<Storage, 'getItem'> | string | null,
): Record<string, DraftEntry> {
  if (typeof storageOrJson !== 'string') {
    const store = storageOrJson === undefined ? getDefaultStorage() : storageOrJson;
    if (!store) return {};
    let raw = '';
    try {
      raw = store.getItem(DRAFTS_STORAGE_KEY) || store.getItem('drafts') || '';
    } catch { /* Storage can be unavailable within a web view. */ }
    const drafts = readDrafts(raw);
    for (const [key, entry] of unsavedDrafts.get(store) ?? []) {
      if (entry) drafts[key] = entry;
      else delete drafts[key];
    }
    return drafts;
  }
  const rawJson = storageOrJson;
  if (!rawJson.trim()) return {};

  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, DraftEntry> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!k || !v || typeof v !== 'object') continue;
      const d = v as Record<string, unknown>;
      const text = typeof d.text === 'string' && d.text.trim() ? d.text : '';
      const mentions = normalizePendingMentionList(d.mentions);
      const quotes = normalizeQuoteList(d.quotes);
      const attachments = normalizeAttachments(d.attachments ?? d.files);
      if (!text && !mentions.length && !quotes.length && !attachments.length) continue;
      out[k] = {
        text,
        mentions,
        quotes,
        attachments,
        updatedAt: Number(d.updatedAt ?? d.at) || 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function loadComposerDraft(key: string): DraftEntry | undefined {
  const drafts = readDrafts();
  const localPrefix = projectDraftPrefix('local');
  if (!key.startsWith(localPrefix)) return drafts[key];
  const legacyKey = 'pm:' + JSON.parse(key)[2];
  const legacy = drafts[legacyKey];
  if (!legacy?.text || legacy.quotes.length || legacy.mentions.length || legacy.attachments.length) {
    return drafts[key];
  }
  const restored = drafts[key] ?? legacy;
  if (!drafts[key]) saveDraft(key, restored);
  clearDraft(legacyKey);
  return restored;
}

export function saveDraft(
  key: string,
  entry: Partial<Omit<DraftEntry, 'attachments' | 'quotes' | 'mentions'>> & {
    mentions?: Array<Partial<PendingMention>>;
    quotes?: Array<Partial<QuoteItem>>;
    attachments?: Array<AttachmentItem | string>;
    files?: Array<AttachmentItem | string>;
  },
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): Record<string, DraftEntry> {
  const store = storage === undefined ? getDefaultStorage() : storage;
  const current = readDrafts(store);
  if (!key) return current;

  const prev = current[key];
  const rawText = entry.text !== undefined ? String(entry.text) : (prev?.text ?? '');
  const text = rawText.trim() ? rawText : '';
  const mentions =
    entry.mentions !== undefined ? normalizePendingMentionList(entry.mentions) : (prev?.mentions ?? []);
  const quotes = entry.quotes !== undefined ? normalizeQuoteList(entry.quotes) : (prev?.quotes ?? []);
  const attachments =
    entry.attachments !== undefined
      ? normalizeAttachments(entry.attachments)
      : entry.files !== undefined
        ? normalizeAttachments(entry.files)
        : (prev?.attachments ?? []);

  const next = { ...current };
  if (text || mentions.length || quotes.length || attachments.length) {
    const unchanged = prev && text === prev.text &&
      JSON.stringify([mentions, quotes, attachments]) === JSON.stringify([prev.mentions, prev.quotes, prev.attachments]);
    const updatedAt = entry.updatedAt ?? (unchanged ? prev.updatedAt : Math.max(Date.now(), (prev?.updatedAt ?? 0) + 1));
    next[key] = { text, mentions, quotes, attachments, updatedAt };
  } else {
    delete next[key];
  }
  const nextEntries = Object.entries(next);
  const trimmed = Object.fromEntries(
    nextEntries.length > DRAFT_LIMIT
      ? nextEntries.sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, DRAFT_LIMIT)
      : nextEntries,
  );

  if (store) {
    try {
      store.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(trimmed));
      unsavedDrafts.delete(store);
    } catch {
      const changes = unsavedDrafts.get(store) ?? new Map<string, DraftEntry | null>();
      changes.set(key, trimmed[key] ?? null);
      unsavedDrafts.set(store, changes);
    }
  }
  return trimmed;
}

export function clearDraft(
  key: string,
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): Record<string, DraftEntry> {
  return saveDraft(key, { text: '', mentions: [], quotes: [], attachments: [] }, storage);
}

// ---- `@` Mention & `#` Thread Autocomplete ----------------------------------

export interface MentionTrigger {
  trigger: '@' | '#';
  start: number;
  end: number;
  query: string;
}

const EXISTING_LINK_RE = /\[[@#]?[^\]\n]+\]\([^)\s\n]+\)/g;

/**
 * Detects an active `@` mention or `#` thread autocomplete trigger before `cursorIndex`.
 * - `@` matches repo files, Library docs, Memories, and threads.
 * - `#` matches project threads by `#number` or title.
 */
export function detectMentionTrigger(
  text: string,
  cursorIndex?: number,
  opts: { dismissedAt?: number | null } = {},
): MentionTrigger | null {
  const str = String(text ?? '');
  const cur =
    typeof cursorIndex === 'number' && Number.isFinite(cursorIndex)
      ? Math.max(0, Math.min(Math.floor(cursorIndex), str.length))
      : str.length;

  let floor = 0;
  EXISTING_LINK_RE.lastIndex = 0;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = EXISTING_LINK_RE.exec(str)) !== null) {
    const s = linkMatch.index;
    const e = s + linkMatch[0].length;
    if (s < cur && cur < e) return null;
    if (e <= cur && e > floor) floor = e;
  }

  const nl = Math.max(str.lastIndexOf('\n', cur - 1), str.lastIndexOf('\r', cur - 1));
  if (nl + 1 > floor) floor = nl + 1;

  for (let i = cur - 1; i >= floor; i--) {
    const ch = str[i];
    if (ch !== '@' && ch !== '#') continue;

    // Must not be preceded by word/URL/email characters
    if (i > floor && /[A-Za-z0-9._+:/-]/.test(str[i - 1])) {
      return null;
    }
    // Avoid triggering on Markdown ATX headings like `## Heading` at line start
    if (ch === '#' && i === floor && str[i + 1] === '#') {
      return null;
    }

    const query = str.slice(i + 1, cur);
    if (query.length > 64 || /^\s/.test(query) || /\s{2,}/.test(query)) {
      return null;
    }
    // For `#`, keep query single-token or short title prefix without brackets/parens
    if (/[\[\]()]/.test(query)) {
      return null;
    }
    if (opts.dismissedAt !== undefined && opts.dismissedAt !== null && opts.dismissedAt === i) {
      return null;
    }
    return {
      trigger: ch,
      start: i,
      end: cur,
      query,
    };
  }

  return null;
}

function isSubsequence(needle: string, hay: string): boolean {
  if (!needle) return true;
  if (needle.length > hay.length) return false;
  let j = 0;
  for (let i = 0; i < hay.length && j < needle.length; i++) {
    if (hay[i] === needle[j]) j++;
  }
  return j === needle.length;
}

function segmentMatch(hay: string, needle: string): number {
  const idx = hay.indexOf(needle);
  if (idx < 0) return -1;
  if (idx === 0) return 0;
  return /[^a-z0-9]/.test(hay[idx - 1]) ? 1 : 2;
}

export function scoreMentionMatch(
  queryLow: string,
  terms: string[],
  primaryLow: string,
  secondaryLow: string = '',
): number {
  if (!terms.length) return 1;
  const combined = secondaryLow ? `${primaryLow} ${secondaryLow}` : primaryLow;
  if (terms.every((term) => combined.includes(term))) {
    if (primaryLow === queryLow) return 1000;
    const pSeg = segmentMatch(primaryLow, queryLow);
    if (pSeg === 0) return 800;
    if (pSeg === 1) return 650;
    if (terms.every((term) => primaryLow.includes(term))) return 500;
    const sSeg = secondaryLow ? segmentMatch(secondaryLow, queryLow) : -1;
    if (sSeg === 0 || sSeg === 1) return 350;
    return 250;
  }
  if (terms.length === 1 && queryLow.length >= 2) {
    const first = queryLow[0];
    if (primaryLow.includes(first) && isSubsequence(queryLow, primaryLow)) return 120;
    if (secondaryLow && secondaryLow.includes(first) && isSubsequence(queryLow, secondaryLow)) return 80;
  }
  return 0;
}

export function encodeRefTarget(target: string): string {
  return String(target ?? '').replace(/[% ()<>\r\n\\]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return `%${code.toString(16).toUpperCase().padStart(2, '0')}`;
  });
}

export function sanitizeMentionLabel(label: string): string {
  return String(label ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .trim();
}

export function formatMentionLink(spec: {
  kind: 'thread' | 'library' | 'file' | 'session';
  target: string;
  label: string;
  prefix?: '@' | '#' | '';
}): string {
  const cleanLabel = sanitizeMentionLabel(spec.label || spec.target) || spec.target;
  const pfx = spec.prefix ?? '@';
  return `[${pfx}${cleanLabel}](${spec.kind}:${encodeRefTarget(spec.target)})`;
}

export interface MentionCandidate {
  key: string;
  kind: 'thread' | 'doc' | 'memory' | 'file';
  trigger: '@' | '#';
  id: string;
  target: string;
  label: string;
  subtitle: string;
  typeLabel: string;
  number?: number | null;
  status?: string;
  insertText: string;
  score: number;
}

export interface MentionCandidateSources {
  tasks?: TaskRecord[];
  repoFiles?: string[];
  libraryDocs?: LibraryFileEntry[];
  memories?: MemoryFileEntry[];
  excludeThreadId?: string;
  lang?: Lang | string;
  limit?: number;
}

export function buildMentionCandidates(
  triggerInput: MentionTrigger | '@' | '#',
  sources: MentionCandidateSources = {},
  queryOverride?: string,
): MentionCandidate[] {
  const trigChar: '@' | '#' =
    typeof triggerInput === 'string' ? triggerInput : triggerInput.trigger;
  const qRaw = String(
    queryOverride !== undefined
      ? queryOverride
      : typeof triggerInput === 'object' && triggerInput
        ? triggerInput.query
        : '',
  ).trim();
  const qLow = qRaw.toLowerCase();
  const terms = qLow.split(/\s+/).filter(Boolean);
  const lang = normalizeLang(sources.lang);
  const limit = Math.max(1, sources.limit ?? 30);

  const foldedTasks = foldReviews(sources.tasks ?? []).filter(
    (tk) => tk && tk.status !== 'abandoned' && tk.id !== sources.excludeThreadId,
  );

  const qNumMatch = /^#?([1-9][0-9]*)$/.exec(qLow);
  const qNumStr = qNumMatch ? qNumMatch[1] : '';
  const qNum = qNumStr ? Number(qNumStr) : 0;

  const scored: Array<{ score: number; tie: number; order: number; candidate: MentionCandidate }> = [];
  let order = 0;

  // 1. Thread candidates (always included for `#`, and also included for `@`)
  for (const tk of foldedTasks) {
    const num = taskNumber(tk);
    const numTag = formatTaskNumber(num);
    const title = tk.title || tk.id;
    const isClosed = CLOSED_STATUSES.includes(tk.status as (typeof CLOSED_STATUSES)[number]);
    const displayLabel = numTag ? `${numTag} ${title}` : title;
    const primaryLow = displayLabel.toLowerCase();
    const secondaryLow = `${num ? `${num} #${num} ` : ''}${tk.id} ${tk.branch ?? ''}`.toLowerCase();

    let score = !terms.length ? (isClosed ? 40 : 120) : scoreMentionMatch(qLow, terms, primaryLow, secondaryLow);
    if (qNum && num) {
      if (num === qNum) score = Math.max(score, 1200);
      else if (String(num).startsWith(qNumStr)) score = Math.max(score, 600);
    }
    if (score <= 0) continue;

    const insertText =
      trigChar === '#'
        ? `[${sanitizeMentionLabel(displayLabel)}](thread:${encodeRefTarget(tk.id)})`
        : formatMentionLink({ kind: 'thread', target: tk.id, label: displayLabel, prefix: '@' });

    scored.push({
      score,
      tie: isClosed ? 3 : 0,
      order: order++,
      candidate: {
        key: `thread:${tk.id}`,
        kind: 'thread',
        trigger: trigChar,
        id: tk.id,
        target: tk.id,
        label: title,
        subtitle: [numTag, tk.branch, tk.status].filter(Boolean).join(' · '),
        typeLabel: t(lang, 'mentionTypeThread'),
        number: num,
        status: tk.status,
        insertText,
        score,
      },
    });
  }

  if (trigChar === '@') {
    const libraryRepoPaths = new Set<string>();

    // 2. Library documents
    for (const doc of sources.libraryDocs ?? []) {
      if (!doc || doc.kind === 'folder' || (doc.archive && doc.hidden)) continue;
      if (doc.root === 'repo_docs' || doc.root === 'instructions') {
        libraryRepoPaths.add(doc.path);
      }
      const title = libraryDocTitle(doc);
      const target = `${doc.root}/${doc.path}`;
      const primaryLow = title.toLowerCase();
      const secondaryLow = `${target} ${doc.title ?? ''} ${doc.summary ?? doc.description ?? ''}`.toLowerCase();
      const score = !terms.length ? 90 : scoreMentionMatch(qLow, terms, primaryLow, secondaryLow);
      if (score <= 0) continue;

      scored.push({
        score,
        tie: 1,
        order: order++,
        candidate: {
          key: `library:${target}`,
          kind: 'doc',
          trigger: '@',
          id: target,
          target,
          label: title,
          subtitle: doc.path !== title ? doc.path : doc.root,
          typeLabel:
            doc.root === 'research'
              ? t(lang, 'mentionTypeResearch')
              : doc.root === 'repo_docs'
                ? t(lang, 'mentionTypeRepoDoc')
                : doc.root === 'instructions'
                  ? t(lang, 'mentionTypeInstructions')
                  : t(lang, 'mentionTypeDoc'),
          insertText: formatMentionLink({ kind: 'library', target, label: title }),
          score,
        },
      });
    }

    // 3. Memories
    for (const mem of sources.memories ?? []) {
      if (!mem || !mem.path) continue;
      const root = mem.root || (mem.layer === 'personal' ? 'personal' : 'memory');
      const name = mem.name || fileName(mem.path).replace(/\.md$/i, '');
      const target = `${root}/${mem.path}`;
      const primaryLow = name.toLowerCase();
      const secondaryLow = `${target} ${mem.description ?? ''} ${mem.topic ?? ''}`.toLowerCase();
      const score = !terms.length ? 85 : scoreMentionMatch(qLow, terms, primaryLow, secondaryLow);
      if (score <= 0) continue;

      scored.push({
        score,
        tie: 1.5,
        order: order++,
        candidate: {
          key: `memory:${target}`,
          kind: 'memory',
          trigger: '@',
          id: target,
          target,
          label: name,
          subtitle: String(mem.description ?? target),
          typeLabel: t(lang, 'mentionTypeMemory'),
          insertText: formatMentionLink({ kind: 'library', target, label: name }),
          score,
        },
      });
    }

    // 4. Repository files
    for (const rawPath of sources.repoFiles ?? []) {
      const path = String(rawPath ?? '').replace(/^\.\//, '').replace(/^\/+/, '');
      if (!path || path.startsWith('.git/') || path.includes('/.git/') || libraryRepoPaths.has(path)) continue;
      const slash = path.lastIndexOf('/');
      const name = slash >= 0 ? path.slice(slash + 1) : path;
      const dir = slash >= 0 ? path.slice(0, slash) : '';
      const score = !terms.length ? 70 : scoreMentionMatch(qLow, terms, name.toLowerCase(), path.toLowerCase());
      if (score <= 0) continue;

      scored.push({
        score,
        tie: 2,
        order: order++,
        candidate: {
          key: `file:${path}`,
          kind: 'file',
          trigger: '@',
          id: path,
          target: path,
          label: name,
          subtitle: dir,
          typeLabel: t(lang, 'mentionTypeFile'),
          insertText: formatMentionLink({ kind: 'file', target: path, label: name }),
          score,
        },
      });
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.tie - b.tie ||
      a.candidate.target.length - b.candidate.target.length ||
      a.order - b.order,
  );

  return scored.slice(0, limit).map((s) => s.candidate);
}

export function applyMentionReplacement(
  text: string,
  trigger: Pick<MentionTrigger, 'start' | 'end'>,
  candidate: Pick<MentionCandidate, 'insertText'> | string,
): { text: string; cursorIndex: number } {
  const str = String(text ?? '');
  const start = Math.max(0, Math.min(trigger.start, str.length));
  const end = Math.max(start, Math.min(trigger.end, str.length));
  const insert = typeof candidate === 'string' ? candidate : candidate.insertText;
  const before = str.slice(0, start);
  const after = str.slice(end);
  const needsTrailingSpace = !after || !/^\s/.test(after);
  const inserted = needsTrailingSpace ? `${insert} ` : insert;
  const nextText = `${before}${inserted}${after}`;
  return {
    text: nextText,
    cursorIndex: before.length + inserted.length,
  };
}

/**
 * Converts an autocomplete `MentionCandidate` into a compact `PendingMention` chip item.
 */
export function mentionFromCandidate(cand: MentionCandidate): PendingMention {
  return {
    key: cand.key,
    kind: cand.kind,
    trigger: cand.trigger,
    target: cand.target,
    label: cand.label,
    ...(cand.subtitle ? { subtitle: cand.subtitle } : {}),
    ...(cand.number ? { number: cand.number } : {}),
    wireText: cand.insertText,
  };
}

/**
 * Builds a canonical `#thread` `PendingMention` chip item directly from a task record
 * (matching `#` mention autocomplete wire format `[#num title](thread:id)`).
 */
export function mentionFromTask(
  task: Pick<TaskRecord, 'id' | 'number' | 'title' | 'branch' | 'status'>,
): PendingMention {
  const num = taskNumber(task);
  const numTag = formatTaskNumber(num);
  const title = task.title || task.id;
  const displayLabel = numTag ? `${numTag} ${title}` : title;
  const subtitle = [numTag, task.branch, task.status].filter(Boolean).join(' · ');
  return {
    key: `thread:${task.id}`,
    kind: 'thread',
    trigger: '#',
    target: task.id,
    label: title,
    ...(subtitle ? { subtitle } : {}),
    ...(num ? { number: num } : {}),
    wireText: `[${sanitizeMentionLabel(displayLabel)}](thread:${encodeRefTarget(task.id)})`,
  };
}

/**
 * Removes an active `@query` or `#query` span from composer text after the mention is moved
 * into the compact chip strip, tidying adjacent horizontal whitespace cleanly.
 */
export function stripMentionTrigger(
  text: string,
  trigger: Pick<MentionTrigger, 'start' | 'end'>,
): { text: string; cursorIndex: number } {
  const str = String(text ?? '');
  const start = Math.max(0, Math.min(trigger.start, str.length));
  const end = Math.max(start, Math.min(trigger.end, str.length));
  let before = str.slice(0, start);
  let after = str.slice(end);

  if (!before || /[\r\n]$/.test(before)) {
    after = after.replace(/^[ \t]+/, '');
  } else if (!after || /^[\r\n]/.test(after)) {
    before = before.replace(/[ \t]+$/, '');
  } else if (/[ \t]$/.test(before) && /^[ \t]/.test(after)) {
    after = after.replace(/^[ \t]+/, '');
  }

  return {
    text: `${before}${after}`,
    cursorIndex: before.length,
  };
}

/**
 * Parses a single canonical internal mention link (`[...](thread:...)`, `[...](file:...)`,
 * `[...](library:...)`) into a `PendingMention` chip item.
 */
export function parseMentionLink(
  rawLabel: string,
  scheme: string,
  rawTarget: string,
  wireText?: string,
): PendingMention | null {
  const cleanRawTarget = String(rawTarget ?? '').trim();
  if (!cleanRawTarget) return null;
  if (scheme === 'file' && cleanRawTarget.startsWith('//')) return null;

  const target = decodeRefTargetSafe(cleanRawTarget).trim();
  if (!target) return null;
  const wire = wireText || `[${rawLabel}](${scheme}:${cleanRawTarget})`;

  if (scheme === 'thread') {
    const trigger: '@' | '#' = rawLabel.trimStart().startsWith('@') ? '@' : '#';
    const strippedAt = rawLabel.trim().replace(/^@/, '').trim();
    const numMatch = /^#([1-9][0-9]*)(?:\s+(.*))?$/.exec(strippedAt);
    const number = numMatch ? Number(numMatch[1]) : undefined;
    const label = numMatch ? (numMatch[2]?.trim() || `#${numMatch[1]}`) : strippedAt || target;
    return normalizePendingMention({
      key: `thread:${target}`,
      kind: 'thread',
      trigger,
      target,
      label,
      ...(number !== undefined ? { number } : {}),
      wireText: wire,
    });
  }

  if (scheme === 'file') {
    const cleanLabel = rawLabel.trim().replace(/^@/, '').trim() || fileName(target) || target;
    const slash = target.lastIndexOf('/');
    const dir = slash >= 0 ? target.slice(0, slash) : undefined;
    return normalizePendingMention({
      key: `file:${target}`,
      kind: 'file',
      trigger: '@',
      target,
      label: cleanLabel,
      ...(dir ? { subtitle: dir } : {}),
      wireText: wire,
    });
  }

  if (scheme === 'session') {
    return normalizePendingMention({
      kind: 'session', trigger: '@', target, label: rawLabel.trim().replace(/^@/, ''), wireText: wire,
    });
  }
  if (scheme !== 'library') return null;

  // `library:` (covers Library docs and Memories under `memory/...` / `personal/...`)
  const isMemory = target.startsWith('memory/') || target.startsWith('personal/');
  const kind: PendingMentionKind = isMemory ? 'memory' : 'doc';
  const cleanLabel = rawLabel.trim().replace(/^@/, '').trim() || fileName(target) || target;
  return normalizePendingMention({
    key: `${isMemory ? 'memory' : 'library'}:${target}`,
    kind,
    trigger: '@',
    target,
    label: cleanLabel,
    subtitle: target,
    wireText: wire,
  });
}

function collectCodeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const n = text.length;
  let i = 0;

  while (i < n) {
    // Fenced code block starting at line start (` ``` ` or `~~~`)
    if (i === 0 || text[i - 1] === '\n') {
      let j = i;
      while (j < n && j - i < 3 && text[j] === ' ') j++;
      const ch = text[j];
      if ((ch === '`' || ch === '~') && text[j + 1] === ch && text[j + 2] === ch) {
        let len = 3;
        while (j + len < n && text[j + len] === ch) len++;
        const nl = text.indexOf('\n', j + len);
        if (nl < 0) {
          ranges.push([i, n]);
          break;
        }
        let lineStart = nl + 1;
        let closeEnd = n;
        const closeRe = new RegExp(`^ {0,3}${ch}{${len},}[ \\t]*$`);
        while (lineStart < n) {
          const nextNl = text.indexOf('\n', lineStart);
          const lineEnd = nextNl < 0 ? n : nextNl;
          const line = text.slice(lineStart, lineEnd).replace(/\r$/, '');
          if (closeRe.test(line)) {
            closeEnd = nextNl < 0 ? n : nextNl + 1;
            break;
          }
          lineStart = nextNl < 0 ? n : nextNl + 1;
        }
        ranges.push([i, closeEnd]);
        i = closeEnd;
        continue;
      }
    }

    // Inline code span (`` `...` ``)
    if (text[i] === '`') {
      let ticks = 1;
      while (i + ticks < n && text[i + ticks] === '`') ticks++;
      const delim = '`'.repeat(ticks);
      const closeIdx = text.indexOf(delim, i + ticks);
      if (closeIdx >= 0) {
        const end = closeIdx + ticks;
        ranges.push([i, end]);
        i = end;
        continue;
      }
      i += ticks;
      continue;
    }

    i++;
  }

  return ranges;
}

/**
 * Extracts canonical internal mention links (`[...](thread:...)`, `[...](file:...)`,
 * `[...](library:...)`) from legacy drafts or pasted text into `PendingMention` chips.
 *
 * Only extracts links at the leading prefix of the text or on standalone link-only lines,
 * leaving mid-sentence links (e.g. `对比 [a](file:x) 和 [b](file:y) 的差异`), fenced code
 * blocks, inline code spans, and `file://` URLs untouched so prose word order is never broken.
 */
export function extractMentionLinksFromText(rawText: string): {
  text: string;
  mentions: PendingMention[];
} {
  const str = String(rawText ?? '');
  if (!str || !str.includes('](')) {
    return { text: str, mentions: [] };
  }

  const links = new Map(extractMentionLinks(str).map(link => [link.start, link]));
  const codeRanges = collectCodeRanges(str);
  const isInsideCode = (pos: number) => codeRanges.some(([s, e]) => pos >= s && pos < e);

  // Split into line records preserving exact offsets and line breaks
  const lines: Array<{ start: number; text: string; nl: string }> = [];
  let cursor = 0;
  while (cursor < str.length) {
    const lf = str.indexOf('\n', cursor);
    if (lf < 0) {
      lines.push({ start: cursor, text: str.slice(cursor), nl: '' });
      break;
    }
    const isCrlf = lf > cursor && str[lf - 1] === '\r';
    const textEnd = isCrlf ? lf - 1 : lf;
    lines.push({
      start: cursor,
      text: str.slice(cursor, textEnd),
      nl: isCrlf ? '\r\n' : '\n',
    });
    cursor = lf + 1;
  }

  const extracted: PendingMention[] = [];
  const keptLines: Array<{ text: string; nl: string }> = [];
  let inLeadingBlock = true;
  let extractedLeadingLines = false;

  for (const line of lines) {
    if (isInsideCode(line.start)) {
      inLeadingBlock = false;
      keptLines.push({ text: line.text, nl: line.nl });
      continue;
    }

    if (!line.text.trim()) {
      // Drop separator blank lines immediately following extracted standalone leading link lines
      if (inLeadingBlock && extractedLeadingLines) {
        continue;
      }
      keptLines.push({ text: line.text, nl: line.nl });
      continue;
    }

    // Scan consecutive mention links starting from the beginning of this line
    let pos = 0;
    while (pos < line.text.length && (line.text[pos] === ' ' || line.text[pos] === '\t')) {
      pos++;
    }
    const lineMentions: PendingMention[] = [];
    let scanPos = pos;

    while (scanPos < line.text.length) {
      if (isInsideCode(line.start + scanPos)) break;
      const link = links.get(line.start + scanPos);
      if (!link) break;
      const parsed = parseMentionLink(link.label, link.scheme, link.rawTarget, link.raw);
      if (!parsed) break;
      lineMentions.push(parsed);
      scanPos += link.raw.length;

      // Consume horizontal whitespace between consecutive links
      const wsStart = scanPos;
      while (scanPos < line.text.length && (line.text[scanPos] === ' ' || line.text[scanPos] === '\t')) {
        scanPos++;
      }
      if (scanPos === wsStart) {
        break;
      }
    }

    const remainder = line.text.slice(scanPos);
    const isStandaloneLine = lineMentions.length > 0 && remainder.trim() === '';
    const isLeadingPrefixWithProse =
      inLeadingBlock &&
      lineMentions.length > 0 &&
      remainder.trim().length > 0 &&
      (scanPos > pos && (line.text[scanPos - 1] === ' ' || line.text[scanPos - 1] === '\t'));

    if (isStandaloneLine) {
      extracted.push(...lineMentions);
      if (inLeadingBlock) {
        extractedLeadingLines = true;
      }
      continue;
    }

    if (isLeadingPrefixWithProse) {
      extracted.push(...lineMentions);
      inLeadingBlock = false;
      keptLines.push({ text: remainder, nl: line.nl });
      continue;
    }

    inLeadingBlock = false;
    keptLines.push({ text: line.text, nl: line.nl });
  }

  if (!extracted.length) {
    return { text: str, mentions: [] };
  }

  // Reconstruct remaining text, trimming trailing line break left behind by a stripped final standalone line
  let cleaned = keptLines.map((l) => `${l.text}${l.nl}`).join('');
  if (keptLines.length > 0 && lines.length > 0 && !lines[lines.length - 1].nl) {
    cleaned = cleaned.replace(/(?:\r?\n)+$/, '');
  }
  if (!cleaned.trim()) {
    cleaned = '';
  }

  return {
    text: cleaned,
    mentions: normalizePendingMentionList(extracted),
  };
}

/**
 * Combines pending mention chips with composer text into the canonical wire format
 * expected by `pm.py project send` and `MarkdownContent` (`[#472 ...](thread:...) 已经装了`).
 */
export function composeMessageWithMentions(
  text: string,
  mentions: PendingMention[] = [],
): string {
  const body = String(text ?? '');
  const list = normalizePendingMentionList(mentions);
  if (!list.length) return body;

  const missingWires = list
    .map((m) => m.wireText)
    .filter((wire) => !body.includes(wire));

  if (!missingWires.length) return body;

  const prefix = missingWires.join(' ');
  const trimmedBody = body.trim();
  if (!trimmedBody) return prefix;

  // Keep markdown block syntax (headings, lists, quotes, code fences) cleanly separated
  if (/^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|```|~~~)/.test(trimmedBody)) {
    return `${prefix}\n\n${body}`;
  }
  return `${prefix} ${body.replace(/^[ \t]+/, '')}`;
}

// ---- Outgoing Message Assembly & Splitting (Quotes + Text + Attachments) ----

const ABS_FILE_PATH_RE = /^\/[^/\s]+\/[^\n]*[^/\n]$/;
// A colon after the drive prefix, as in "C:\project\log: see line 3", is prose.
const WINDOWS_PATH_PREFIX_RE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+[\\/])/;
const INVALID_WINDOWS_FILE_CHAR_RE = /[<>:"|?*\x00-\x1f]/;
const FILES_ONLY_HEADERS = ['Attachments:', '附件：'];

export function isAbsoluteAttachmentPath(path: unknown): path is string {
  if (typeof path !== 'string') return false;
  if (ABS_FILE_PATH_RE.test(path)) return true;
  if (!WINDOWS_PATH_PREFIX_RE.test(path) || /[\\/]$/.test(path)) return false;
  const withoutDrive = path.replace(/^[A-Za-z]:/, '');
  return !INVALID_WINDOWS_FILE_CHAR_RE.test(withoutDrive);
}

/**
 * Builds the canonical wire string sent to `pm.py project send`:
 * - Formats optional `quotes` (`> [↩ ...](quote:...)`) + user `text`
 * - Appends absolute attachment paths after a blank line (or `Attachments:\n...` when sending files alone)
 */
export function buildOutgoingMessage(
  text: string,
  quotes: QuoteItem[] = [],
  attachments: Array<AttachmentItem | string> = [],
  opts: { lang?: Lang | string; to?: string } = {},
): string {
  const bodyWithQuotes = formatQuotedMessage(text, quotes, { to: opts.to });
  const paths: string[] = [];
  for (const att of Array.isArray(attachments) ? attachments : []) {
    const p = typeof att === 'string' ? att : att?.path;
    if (isAbsoluteAttachmentPath(p) && !paths.includes(p)) {
      paths.push(p);
    }
  }
  if (!paths.length) return bodyWithQuotes;
  if (bodyWithQuotes) {
    return `${bodyWithQuotes}\n\n${paths.join('\n')}`;
  }
  const label = normalizeLang(opts.lang) === 'zh' ? '附件：' : 'Attachments:';
  return `${label}\n${paths.join('\n')}`;
}

export function splitMessageAttachments(rawMessage?: string | null): { text: string; files: string[] } {
  const whole = String(rawMessage ?? '').replace(/\r\n?/g, '\n').replace(/^\s*\n|\n\s*$/g, '');
  if (!whole) return { text: '', files: [] };
  const lines = whole.split('\n');
  let at = lines.length;
  while (at > 0 && isAbsoluteAttachmentPath(lines[at - 1])) at--;
  const extractFiles = () => {
    const out: string[] = [];
    for (const p of lines.slice(at)) {
      if (isAbsoluteAttachmentPath(p) && !out.includes(p)) out.push(p);
    }
    return out;
  };
  if (at === lines.length) return { text: whole.trim(), files: [] };
  // Standalone, unlabelled Windows text can also be a syntactically valid filename.
  // Keep ambiguous descriptions as text. Staged files have a header or a blank-line trailer.
  if (at === 0 && lines.some(line => WINDOWS_PATH_PREFIX_RE.test(line) &&
    /[\s：]/.test(line) && !/\.[^\s\\/.：]+$/.test(line))) {
    return { text: whole.trim(), files: [] };
  }
  if (at === 0 || (at === 1 && FILES_ONLY_HEADERS.includes(lines[0].trim()))) {
    return { text: '', files: extractFiles() };
  }
  if (lines[at - 1].trim()) {
    return { text: whole.trim(), files: [] };
  }
  // A counted quote remark can itself end in a block of absolute paths. Only
  // paths outside the quote/remark are eligible for the attachment trailer.
  if (whole.includes('(quote:')) {
    const decoded = decodeQuotedMessage(whole);
    if (decoded.quotes.length && !decoded.overallText.endsWith(lines.slice(at).join('\n'))) {
      return { text: whole.trim(), files: [] };
    }
  }
  return {
    text: lines.slice(0, at).join('\n').trim(),
    files: extractFiles(),
  };
}

export function splitOutgoingMessage(rawMessage?: string | null): {
  text: string;
  quotes: QuoteItem[];
  files: string[];
} {
  const { text: withoutFiles, files } = splitMessageAttachments(rawMessage);
  const { text, quotes } = splitQuotedMessage(withoutFiles);
  return { text, quotes, files };
}
