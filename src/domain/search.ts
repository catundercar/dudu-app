import type { HcMachine, LedgerEvent, PmRecord, TaskRecord } from '../bridge/types';
import { projectDisplayName, type SidebarPmRow } from './board';
import { fileName } from './composer';
import { questionOnly, timeline, type TimelineBlock } from './conversation';
import {
  contextDay,
  contextKindLabel,
  type LibraryFileEntry,
  libraryDocTitle,
  type MemoryFileEntry,
  parseFrontmatter,
} from './documents';
import { age, clock, eventTime, type Lang, normalizeLang, shortPath, squash, t, todayDateString } from './i18n';
import { projectFolders } from './projectWorkspace';
import { formatTaskNumber, taskNumber } from './terminals';
import { CLOSED_STATUSES, disconnected, foldReviews, isClosedTask, logText, statusLabel, tone } from './threads';

export const SEARCH_SCOPES = ['all', 'threads', 'messages', 'decisions', 'library'] as const;
export type SearchScope = (typeof SEARCH_SCOPES)[number];

export const SEARCH_GROUP_CAP = 6;
export const SEARCH_SCOPED_CAP = 50;
export const SEARCH_RECENT_THREADS = 5;
export const SEARCH_RECENT_DECISIONS = 4;

const MENTION_LINK_CLEAN_RE = /\[@([^\]]+)\]\((?:thread|session|library|file):[^)]+\)/g;
const IMAGE_MARK_RE = /\[Image #\d+\][ \t]*/g;

export function searchTerms(query?: string | null): string[] {
  return String(query ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

export function cleanMessageForSearch(text?: string | null): string {
  return squash(
    String(text ?? '')
      .replace(MENTION_LINK_CLEAN_RE, '@$1')
      .replace(IMAGE_MARK_RE, ''),
  );
}

export function excerptAround(text: string, terms: string[], around: number = 38): string {
  const flat = squash(text);
  if (!flat) return '';
  const low = flat.toLowerCase();
  const hits = (terms || [])
    .map((term) => low.indexOf(term))
    .filter((idx) => idx >= 0)
    .sort((a, b) => a - b);
  const at = hits[0] ?? 0;
  const start = Math.max(0, at - around);
  const end = Math.min(flat.length, at + around * 2);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end).trim()}${end < flat.length ? '…' : ''}`;
}

export function windowAroundMatch(
  text: string,
  terms: string[] | string,
  maxChars: number = 96,
  around: number = 32,
): string {
  const flat = squash(text);
  if (!flat) return '';
  if (flat.length <= maxChars) return flat;
  const list = Array.isArray(terms) ? terms : searchTerms(terms);
  const low = flat.toLowerCase();
  const hits = list
    .map((term) => low.indexOf(term))
    .filter((idx) => idx >= 0)
    .sort((a, b) => a - b);
  const at = hits[0] ?? -1;
  if (at < 0 || at < Math.floor(maxChars * 0.6)) {
    return `${flat.slice(0, maxChars).trimEnd()}…`;
  }
  return excerptAround(flat, list, around);
}

export function highlightSegments(
  text: string,
  terms: string[] | string,
): Array<{ text: string; match: boolean }> {
  const str = String(text ?? '');
  if (!str) return [];
  const list = [
    ...new Set(
      (Array.isArray(terms) ? terms : searchTerms(terms))
        .map((term) => String(term || '').toLowerCase())
        .filter(Boolean),
    ),
  ];
  if (!list.length) return [{ text: str, match: false }];

  const low = str.toLowerCase();
  if (low.length !== str.length) return [{ text: str, match: false }];

  const intervals: Array<[number, number]> = [];
  for (const term of list) {
    let from = 0;
    while (from < low.length) {
      const idx = low.indexOf(term, from);
      if (idx < 0) break;
      intervals.push([idx, idx + term.length]);
      from = idx + Math.max(1, term.length);
    }
  }
  if (!intervals.length) return [{ text: str, match: false }];

  intervals.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const iv of intervals) {
    const prev = merged[merged.length - 1];
    if (prev && iv[0] <= prev[1]) {
      if (iv[1] > prev[1]) prev[1] = iv[1];
    } else {
      merged.push([iv[0], iv[1]]);
    }
  }

  const out: Array<{ text: string; match: boolean }> = [];
  let pos = 0;
  for (const [start, end] of merged) {
    if (start > pos) out.push({ text: str.slice(pos, start), match: false });
    out.push({ text: str.slice(start, end), match: true });
    pos = end;
  }
  if (pos < str.length) out.push({ text: str.slice(pos), match: false });
  return out;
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

export function scoreSearchMatch(
  queryLow: string,
  terms: string[],
  primaryLow: string,
  secondaryLow: string = '',
  bodyLow: string = '',
): number {
  if (!terms.length) return 1;
  const combined = [primaryLow, secondaryLow, bodyLow].filter(Boolean).join(' ');
  if (terms.every((term) => combined.includes(term))) {
    if (primaryLow === queryLow) return 1000;
    if (primaryLow.startsWith(queryLow)) return 850;
    const pSeg = segmentMatch(primaryLow, queryLow);
    if (pSeg === 0 || pSeg === 1) return 700;
    if (terms.every((term) => primaryLow.includes(term))) return 550;
    if (secondaryLow && secondaryLow.includes(queryLow)) return 420;
    const headCombined = secondaryLow ? `${primaryLow} ${secondaryLow}` : primaryLow;
    if (terms.every((term) => headCombined.includes(term))) return 340;
    if (bodyLow && bodyLow.includes(queryLow)) return 260;
    return 180;
  }
  if (terms.length === 1 && queryLow.length >= 2) {
    const first = queryLow[0];
    if (primaryLow.includes(first) && isSubsequence(queryLow, primaryLow)) return 120;
    if (secondaryLow && secondaryLow.includes(first) && isSubsequence(queryLow, secondaryLow)) return 80;
  }
  return 0;
}

export type ProjectSearchHit =
  | {
      kind: 'thread';
      key: string;
      task: string;
      num: number | null;
      numTag: string;
      title: string;
      status: string;
      statusText: string;
      group: string;
      branch: string;
      snippet: string;
      matchInLog: boolean;
      ageText: string;
      score: number;
    }
  | {
      kind: 'message';
      key: string;
      itemKey: string;
      msgKind: 'user' | 'pm' | 'question';
      speaker: string;
      timeLabel: string;
      snippet: string;
      at: string;
      score: number;
    }
  | {
      kind: 'memory' | 'decisionEvent';
      key: string;
      root?: string;
      path?: string;
      itemKey?: string;
      title: string;
      desc: string;
      typeLabel: string;
      modified: string;
      dimmed: boolean;
    }
  | {
      kind: 'library';
      key: string;
      root: string;
      path: string;
      title: string;
      desc: string;
      kindLabel: string;
      modified: string;
    }
  | {
      kind: 'more';
      key: string;
      scope: SearchScope;
      total: number;
      shown: number;
    };

export interface ProjectSearchGroup {
  id: Exclude<SearchScope, 'all'>;
  title: string;
  total: number;
  items: ProjectSearchHit[];
  startIndex: number;
}

export interface ProjectSearchResult {
  query: string;
  terms: string[];
  activeScope: SearchScope;
  scopes: Array<{ id: SearchScope; label: string; count: number }>;
  counts: Record<SearchScope, number>;
  groups: ProjectSearchGroup[];
  flat: ProjectSearchHit[];
}

export interface SearchProjectSources {
  threads?: TaskRecord[];
  tasks?: TaskRecord[];
  events?: LedgerEvent[];
  timelineBlocks?: TimelineBlock[];
  libraryDocs?: LibraryFileEntry[];
  memories?: MemoryFileEntry[] | { files?: MemoryFileEntry[] } | null;
  docBodies?: Map<string, string> | Record<string, string>;
  pm?: PmRecord | null;
  lang?: Lang | string;
  today?: string;
  now?: number;
}

export function searchProject(
  query: string,
  scope: SearchScope | string = 'all',
  sources: SearchProjectSources = {},
): ProjectSearchResult {
  const qRaw = String(query ?? '').trim();
  const qLow = qRaw.toLowerCase();
  const terms = searchTerms(qRaw);
  const lang = normalizeLang(sources.lang);
  const today = sources.today || todayDateString();
  const currentYear = today.slice(0, 4);
  const now = sources.now ?? Date.now();
  const pmName = sources.pm?.name || '';

  const getCachedBody = (key: string): string => {
    if (!sources.docBodies) return '';
    if (sources.docBodies instanceof Map) return sources.docBodies.get(key) || '';
    return sources.docBodies[key] || '';
  };

  // 1. Threads Search
  const rawTasks = sources.threads ?? sources.tasks ?? [];
  const folded = foldReviews(rawTasks.filter((tk) => tk?.id && (!pmName || tk.pm === pmName)));
  const evList = sources.events ?? [];
  const qOnly = questionOnly(evList);
  const numHashMatch = /^#(\d+)$/.exec(qLow);

  const threadHits: Extract<ProjectSearchHit, { kind: 'thread' }>[] = [];
  for (const tk of folded) {
    if (!tk?.id || tk.status === 'abandoned' || qOnly.has(tk.id)) continue;
    const num = taskNumber(tk);
    const numTag = formatTaskNumber(num);
    const title = tk.title || tk.id;
    const isOff = disconnected(tk);
    const isClosed = isClosedTask(tk);
    const stText = statusLabel(lang, tk.status, Boolean(tk.cleanup), isOff, Boolean(tk.answered), isClosed);
    const group = CLOSED_STATUSES.includes(tk.status as (typeof CLOSED_STATUSES)[number])
      ? 'finished'
      : isOff
        ? 'offline'
        : tk.status === 'blocked' && !tk.answered
          ? 'waiting'
          : tk.status === 'paused'
            ? 'paused'
            : tk.status === 'proposed'
              ? 'proposed'
              : 'working';

    const logs: string[] = [];
    if (typeof tk.latest === 'string' && tk.latest) logs.push(logText(lang, tk.latest, true));
    for (const le of [...(tk.log ?? [])].reverse()) {
      const clean = logText(lang, typeof le === 'string' ? le : String(le?.text ?? le?.note ?? ''), true);
      if (clean && !logs.includes(clean)) logs.push(clean);
    }

    const updAt = eventTime(tk.updated);
    const ageText = updAt > 0 ? age(Math.max(0, now - updAt), lang) : '';

    if (!terms.length) {
      const rankScore =
        group === 'waiting' ? 500 : group === 'working' ? 400 : group === 'offline' ? 300 : group === 'paused' ? 200 : group === 'proposed' ? 150 : 50;
      threadHits.push({
        kind: 'thread',
        key: `thread:${tk.id}`,
        task: tk.id,
        num,
        numTag,
        title,
        status: tk.status || '',
        statusText: stText,
        group,
        branch: String(tk.branch ?? ''),
        snippet: logs[0] || '',
        matchInLog: false,
        ageText,
        score: rankScore,
      });
      continue;
    }

    const primaryLow = `${numTag ? `${numTag} ` : ''}${title}`.toLowerCase();
    const secondaryLow = [tk.id, num != null ? String(num) : '', tk.branch ?? '', stText].filter(Boolean).join(' ').toLowerCase();
    const logHayLow = logs.join(' ').toLowerCase();

    let numBoost = 0;
    if (num != null && (qLow === `#${num}` || qLow === String(num))) numBoost = 1200;
    else if (numHashMatch && numTag && numTag.startsWith(qLow)) numBoost = 950;

    let score = Math.max(numBoost, scoreSearchMatch(qLow, terms, primaryLow, secondaryLow, logHayLow));
    if (numHashMatch && numBoost === 0 && !`${primaryLow} ${secondaryLow} ${logHayLow}`.includes(qLow)) {
      score = 0;
    }
    if (score <= 0) continue;

    const headLow = `${primaryLow} ${secondaryLow}`;
    const inHead = terms.every((term) => headLow.includes(term));
    let snippet = logs[0] || '';
    let matchInLog = false;
    if (!inHead && logs.length > 0) {
      const hitLog =
        logs.find((line) => terms.every((term) => line.toLowerCase().includes(term))) ||
        logs.find((line) => terms.some((term) => line.toLowerCase().includes(term)));
      if (hitLog) {
        snippet = hitLog;
        matchInLog = true;
      }
    }

    threadHits.push({
      kind: 'thread',
      key: `thread:${tk.id}`,
      task: tk.id,
      num,
      numTag,
      title,
      status: tk.status || '',
      statusText: stText,
      group,
      branch: String(tk.branch ?? ''),
      snippet,
      matchInLog,
      ageText,
      score,
    });
  }

  threadHits.sort(
    (a, b) =>
      b.score - a.score ||
      Number(a.group === 'finished') - Number(b.group === 'finished') ||
      a.title.localeCompare(b.title),
  );
  const threads = !terms.length ? threadHits.slice(0, SEARCH_RECENT_THREADS) : threadHits;

  // 2. Messages Search
  const blocks = sources.timelineBlocks ?? timeline(evList, folded, sources.pm ?? null, { lang, today });
  const messageHits: Extract<ProjectSearchHit, { kind: 'message' }>[] = [];
  const decisionEvents: Array<{ key: string; text: string; quote: string; at: string; atMs?: number }> = [];

  for (const b of blocks) {
    if (b.kind === 'user') {
      if (!terms.length) continue;
      const filesStr = b.files.map(fileName).join(' ');
      const displayText = cleanMessageForSearch(b.text) || filesStr;
      const hayLow = `${displayText} ${b.rawText} ${filesStr}`.toLowerCase();
      if (!terms.every((term) => hayLow.includes(term))) continue;
      messageHits.push({
        kind: 'message',
        key: `msg:${b.key}`,
        itemKey: b.key,
        msgKind: 'user',
        speaker: t(lang, 'searchMsgYou'),
        timeLabel: clock(b.atMs ?? b.at, today),
        snippet: windowAroundMatch(displayText || b.rawText, terms, 108, 36),
        at: b.at,
        score: displayText.toLowerCase().includes(qLow) ? 300 : 200,
      });
    } else if (b.kind === 'turn') {
      if (b.reply && terms.length) {
        const displayText = cleanMessageForSearch(b.reply.text);
        const hayLow = `${displayText} ${b.reply.text}`.toLowerCase();
        if (terms.every((term) => hayLow.includes(term))) {
          messageHits.push({
            kind: 'message',
            key: `msg:${b.reply.key}`,
            itemKey: b.reply.key,
            msgKind: 'pm',
            speaker: t(lang, 'searchMsgPm'),
            timeLabel: clock(b.reply.atMs ?? b.reply.at, today),
            snippet: windowAroundMatch(displayText, terms, 108, 36),
            at: b.reply.at,
            score: displayText.toLowerCase().includes(qLow) ? 300 : 200,
          });
        }
      }
      for (const act of b.activities) {
        if (act.kind === 'decision') {
          decisionEvents.push({ key: act.key, text: act.text, quote: act.quote, at: act.at, atMs: act.atMs });
        } else if (act.kind === 'question' && terms.length) {
          const optsText = [...act.options, ...act.optionNotes].filter(Boolean).join(' · ');
          const displayText = [cleanMessageForSearch(act.text), optsText].filter(Boolean).join(' · ');
          const hayLow = `${act.title} ${displayText}`.toLowerCase();
          if (terms.every((term) => hayLow.includes(term))) {
            messageHits.push({
              kind: 'message',
              key: `msg:${act.key}`,
              itemKey: act.key,
              msgKind: 'question',
              speaker: act.title ? `${t(lang, 'searchMsgQuestion')} · ${act.title}` : t(lang, 'searchMsgQuestion'),
              timeLabel: clock(act.atMs ?? act.at, today),
              snippet: windowAroundMatch(displayText, terms, 108, 36),
              at: act.at,
              score: displayText.toLowerCase().includes(qLow) ? 300 : 200,
            });
          }
        }
      }
    }
  }
  messageHits.sort((a, b) => b.score - a.score || b.at.localeCompare(a.at));

  // 3. Decisions & Memories Search
  const memList: MemoryFileEntry[] = Array.isArray(sources.memories)
    ? sources.memories
    : Array.isArray(sources.memories?.files)
      ? sources.memories.files
      : [];

  const decisions: Extract<ProjectSearchHit, { kind: 'memory' | 'decisionEvent' }>[] = [];
  if (!terms.length) {
    const recentMem = memList
      .filter((m) => m && (m.layer ?? 'project') === 'project' && (m.type === 'project' || m.type === 'feedback' || !m.type))
      .sort((a, b) => String(b.modified ?? '').localeCompare(String(a.modified ?? '')))
      .slice(0, SEARCH_RECENT_DECISIONS);
    if (recentMem.length > 0) {
      for (const m of recentMem) {
        const root = m.root || 'memory';
        decisions.push({
          kind: 'memory',
          key: `mem:${root}/${m.path}`,
          root,
          path: m.path,
          title: m.name || fileName(m.path).replace(/\.md$/i, ''),
          desc: String(m.description ?? ''),
          typeLabel: t(lang, `memType_${String(m.type || 'project')}`),
          modified: contextDay(m.modified, currentYear),
          dimmed: false,
        });
      }
    } else {
      for (const dec of [...decisionEvents].reverse().slice(0, SEARCH_RECENT_DECISIONS)) {
        decisions.push({
          kind: 'decisionEvent',
          key: `dec:${dec.key}`,
          itemKey: dec.key,
          title: dec.text,
          desc: dec.quote ? t(lang, 'memQuote', dec.quote) : '',
          typeLabel: t(lang, 'searchDecisionEvent'),
          modified: clock(dec.atMs ?? dec.at, today),
          dimmed: false,
        });
      }
    }
  } else {
    const coveredNorms = new Set<string>();
    for (const m of memList) {
      if (!m?.path) continue;
      const root = m.root || (m.layer === 'personal' ? 'personal' : 'memory');
      const fullKey = `${root}/${m.path}`;
      const body = parseFrontmatter(getCachedBody(fullKey)).body;
      const name = m.name || fileName(m.path).replace(/\.md$/i, '');
      const hayLow = `${name} ${m.description ?? ''} ${m.topic ?? ''} ${body}`.toLowerCase();
      if (!terms.every((term) => hayLow.includes(term))) continue;
      const dNorm = squash(m.description ?? '').toLowerCase();
      if (dNorm) coveredNorms.add(dNorm);
      decisions.push({
        kind: 'memory',
        key: `mem:${fullKey}`,
        root,
        path: m.path,
        title: name,
        desc: m.description ? String(m.description) : excerptAround(body, terms),
        typeLabel: t(lang, `memType_${String(m.type || 'project')}`),
        modified: contextDay(m.modified, currentYear),
        dimmed: m.type === 'pitfall' || Boolean(m.expired),
      });
    }
    for (const dec of [...decisionEvents].reverse()) {
      const hayLow = `${dec.text} ${dec.quote}`.toLowerCase();
      if (!terms.every((term) => hayLow.includes(term))) continue;
      const norm = squash(dec.text).toLowerCase();
      if (norm && [...coveredNorms].some((c) => c.includes(norm) || norm.includes(c))) continue;
      decisions.push({
        kind: 'decisionEvent',
        key: `dec:${dec.key}`,
        itemKey: dec.key,
        title: dec.text,
        desc: dec.quote ? t(lang, 'memQuote', dec.quote) : '',
        typeLabel: t(lang, 'searchDecisionEvent'),
        modified: clock(dec.atMs ?? dec.at, today),
        dimmed: false,
      });
    }
  }

  // 4. Library Docs Search
  const library: Extract<ProjectSearchHit, { kind: 'library' }>[] = [];
  if (terms.length > 0) {
    const scoredLib: Array<{ rank: number; modified: string; hit: Extract<ProjectSearchHit, { kind: 'library' }> }> = [];
    for (const doc of sources.libraryDocs ?? []) {
      if (!doc || doc.kind === 'folder' || (doc.archive && doc.hidden)) continue;
      const key = `${doc.root}/${doc.path}`;
      const title = libraryDocTitle(doc);
      const body = parseFrontmatter(getCachedBody(key)).body;
      const metaDesc = String(doc.summary ?? doc.description ?? (doc.title && doc.title !== title ? doc.title : ''));
      const titleHay = `${title} ${doc.path}`.toLowerCase();
      const fullHay = `${titleHay} ${metaDesc.toLowerCase()} ${body.toLowerCase()}`;
      if (!terms.every((term) => fullHay.includes(term))) continue;

      const inTitle = terms.every((term) => titleHay.includes(term));
      const inMeta = terms.every((term) => `${titleHay} ${metaDesc.toLowerCase()}`.includes(term));
      const rank = (inTitle ? 0 : inMeta ? 1 : 2) + (doc.superseded_by ? 1 : 0);
      scoredLib.push({
        rank,
        modified: String(doc.modified ?? ''),
        hit: {
          kind: 'library',
          key: `lib:${key}`,
          root: doc.root,
          path: doc.path,
          title,
          desc: !inMeta && body ? excerptAround(body, terms) : metaDesc,
          kindLabel: contextKindLabel(lang, doc),
          modified: contextDay(doc.modified, currentYear),
        },
      });
    }
    scoredLib.sort((a, b) => a.rank - b.rank || b.modified.localeCompare(a.modified));
    for (const s of scoredLib) library.push(s.hit);
  }

  const activeScope: SearchScope = SEARCH_SCOPES.includes(scope as SearchScope) ? (scope as SearchScope) : 'all';
  const counts: Record<SearchScope, number> = {
    threads: threads.length,
    messages: messageHits.length,
    decisions: decisions.length,
    library: library.length,
    all: threads.length + messageHits.length + decisions.length + library.length,
  };

  const scopes = SEARCH_SCOPES.map((id) => ({
    id,
    label: t(
      lang,
      id === 'all'
        ? 'searchScopeAll'
        : id === 'threads'
          ? 'searchScopeThreads'
          : id === 'messages'
            ? 'searchScopeMessages'
            : id === 'decisions'
              ? 'searchScopeDecisions'
              : 'searchScopeLibrary',
    ),
    count: counts[id],
  }));

  const pool: Array<{ id: Exclude<SearchScope, 'all'>; title: string; rows: ProjectSearchHit[] }> = [
    {
      id: 'threads',
      title: t(lang, !terms.length ? 'searchRecentThreads' : 'searchGroupThreads'),
      rows: threads,
    },
    {
      id: 'messages',
      title: t(lang, 'searchGroupMessages'),
      rows: messageHits,
    },
    {
      id: 'decisions',
      title: t(lang, !terms.length ? 'searchRecentDecisions' : 'searchGroupDecisions'),
      rows: decisions,
    },
    {
      id: 'library',
      title: t(lang, 'searchGroupLibrary'),
      rows: library,
    },
  ];

  const groups: ProjectSearchGroup[] = [];
  const flat: ProjectSearchHit[] = [];
  const cap = activeScope === 'all' ? SEARCH_GROUP_CAP : SEARCH_SCOPED_CAP;

  for (const g of pool) {
    if (activeScope !== 'all' && g.id !== activeScope) continue;
    if (!g.rows.length) continue;
    const shown = g.rows.slice(0, cap);
    const itemsWithMore = [...shown];
    if (activeScope === 'all' && terms.length > 0 && g.rows.length > SEARCH_GROUP_CAP) {
      itemsWithMore.push({
        kind: 'more',
        key: `more:${g.id}`,
        scope: g.id,
        total: g.rows.length,
        shown: shown.length,
      });
    }
    const startIndex = flat.length;
    for (const r of itemsWithMore) flat.push(r);
    groups.push({
      id: g.id,
      title: g.title,
      total: g.rows.length,
      items: itemsWithMore,
      startIndex,
    });
  }

  return {
    query: qRaw,
    terms,
    activeScope,
    scopes,
    counts,
    groups,
    flat,
  };
}

export function stepSearchSelection(
  flat: ProjectSearchHit[],
  currentIndex: number = 0,
  currentKey: string = '',
  delta: number = 0,
): { index: number; key: string } {
  const list = Array.isArray(flat) ? flat : [];
  if (!list.length) return { index: 0, key: '' };
  let base = currentKey ? list.findIndex((r) => r.key === currentKey) : -1;
  if (base < 0) base = Math.max(0, Math.min(Number(currentIndex) || 0, list.length - 1));
  const next = (((base + delta) % list.length) + list.length) % list.length;
  return { index: next, key: list[next]?.key || '' };
}

export function stepSearchScope(
  currentScope: SearchScope | string,
  scopes: ReadonlyArray<SearchScope | { id: SearchScope }> = SEARCH_SCOPES,
  delta: number = 1,
): SearchScope {
  const ids = scopes.map((s) => (typeof s === 'string' ? s : s.id)).filter(Boolean);
  if (!ids.length) return 'all';
  const cur = ids.indexOf(currentScope as SearchScope);
  const base = cur >= 0 ? cur : 0;
  return ids[(((base + delta) % ids.length) + ids.length) % ids.length];
}

export function stepSearchEscape(state: {
  query?: string;
  scope?: SearchScope | string;
} = {}): { action: 'clear' | 'resetScope' | 'close' } {
  if (String(state.query ?? '').trim()) return { action: 'clear' };
  if (state.scope && state.scope !== 'all') return { action: 'resetScope' };
  return { action: 'close' };
}

export interface ConversationMessageHit {
  key: string;
  itemKey: string;
  kind: 'user' | 'pm' | 'question' | 'decision';
  folded: boolean;
  at: string;
}

export interface ConversationMessageSearchResult {
  query: string;
  terms: string[];
  hits: ConversationMessageHit[];
}

/**
 * Chronological (top-to-bottom) conversation message matcher sharing the exact
 * tokenization and cleaning rules of desktop `searchProject`.
 */
export function searchConversationMessages(
  query: string,
  timelineBlocks: TimelineBlock[],
): ConversationMessageSearchResult {
  const qRaw = String(query ?? '').trim();
  const terms = searchTerms(qRaw);
  if (!terms.length || !timelineBlocks.length) {
    return { query: qRaw, terms, hits: [] };
  }

  const hits: ConversationMessageHit[] = [];
  for (const b of timelineBlocks) {
    if (b.kind === 'user') {
      const filesStr = b.files.map(fileName).join(' ');
      const displayText = cleanMessageForSearch(b.text) || filesStr;
      const hayLow = `${displayText} ${b.rawText} ${filesStr}`.toLowerCase();
      if (terms.every((term) => hayLow.includes(term))) {
        hits.push({
          key: `msg:${b.key}`,
          itemKey: b.key,
          kind: 'user',
          folded: false,
          at: b.at,
        });
      }
      continue;
    }

    if (b.kind === 'turn') {
      if (b.reply) {
        const displayText = cleanMessageForSearch(b.reply.text);
        const hayLow = `${displayText} ${b.reply.text}`.toLowerCase();
        if (terms.every((term) => hayLow.includes(term))) {
          hits.push({
            key: `msg:${b.reply.key}`,
            itemKey: b.reply.key,
            kind: 'pm',
            folded: Boolean(b.reply.folded),
            at: b.reply.at,
          });
        }
      }
      for (const act of b.activities) {
        if (act.kind === 'question') {
          const subText = Array.isArray(act.questions)
            ? act.questions
                .map((sub) =>
                  [sub.header, sub.question, ...(sub.options ?? []), ...(sub.optionNotes ?? [])]
                    .filter(Boolean)
                    .join(' '),
                )
                .join(' ')
            : '';
          const optsText = [...act.options, ...act.optionNotes].filter(Boolean).join(' · ');
          const displayText = [cleanMessageForSearch(act.text), optsText, subText]
            .filter(Boolean)
            .join(' · ');
          const hayLow = `${act.title} ${displayText}`.toLowerCase();
          if (terms.every((term) => hayLow.includes(term))) {
            hits.push({
              key: `msg:${act.key}`,
              itemKey: act.key,
              kind: 'question',
              folded: false,
              at: act.at,
            });
          }
        } else if (act.kind === 'decision') {
          const hayLow = `${act.text} ${act.quote}`.toLowerCase();
          if (terms.every((term) => hayLow.includes(term))) {
            hits.push({
              key: `dec:${act.key}`,
              itemKey: act.key,
              kind: 'decision',
              folded: false,
              at: act.at,
            });
          }
        }
      }
    }
  }

  return { query: qRaw, terms, hits };
}

export interface MobileHomeProjectHit {
  key: string;
  row: SidebarPmRow;
  displayName: string;
  machine: string;
  folderLabel: string;
  archived: boolean;
  score: number;
}

export interface MobileHomeThreadHit {
  key: string;
  taskId: string;
  pmKey: string;
  projectLabel: string;
  machine: string;
  num: number | null;
  numTag: string;
  title: string;
  branch: string;
  status: string;
  statusText: string;
  group: 'waiting' | 'working' | 'review' | 'offline' | 'paused' | 'proposed' | 'finished';
  ageText: string;
  score: number;
}

export interface MobileHomeSearchResult {
  query: string;
  terms: string[];
  projects: MobileHomeProjectHit[];
  threads: MobileHomeThreadHit[];
}

export interface SearchMobileHomeSources {
  rows: SidebarPmRow[];
  pms: PmRecord[];
  tasks: TaskRecord[];
  events?: LedgerEvent[];
  machines?: HcMachine[];
  activeHostName?: string;
  lang?: Lang | string;
  now?: number;
  maxProjects?: number;
  maxThreads?: number;
}

export function searchMobileHome(
  query: string,
  sources: SearchMobileHomeSources,
): MobileHomeSearchResult {
  const qRaw = String(query ?? '').trim();
  const qLow = qRaw.toLowerCase();
  const terms = searchTerms(qRaw);
  if (!terms.length) {
    return { query: qRaw, terms, projects: [], threads: [] };
  }

  const lang = normalizeLang(sources.lang);
  const now = sources.now ?? Date.now();
  const maxProjects = sources.maxProjects ?? 20;
  const maxThreads = sources.maxThreads ?? 30;
  const activeHostName = String(sources.activeHostName ?? '').trim();

  const machineByName = new Map<string, HcMachine>();
  for (const m of sources.machines ?? []) {
    if (m?.name) machineByName.set(m.name, m);
  }

  // 1. Projects (name / display title / slug / workspace folders & repo path / host & machine)
  const projectHits: MobileHomeProjectHit[] = [];
  for (const row of sources.rows) {
    if (!row?.key) continue;
    const pm = row.pm ?? null;
    const displayName = pm ? projectDisplayName(pm) || row.label : row.label;
    const folders = pm ? projectFolders(pm) : [];
    const rawPaths = folders.length > 0 ? folders.map((f) => f.path) : row.repo ? [row.repo] : [];
    const folderAliases = folders.map((f) => f.alias).filter(Boolean);
    const machine = String(row.machine ?? pm?.machine ?? '').trim();
    const machineRec = machine ? machineByName.get(machine) : undefined;
    const hostTokens = machine
      ? [machine, `ssh:${machine}`, machineRec?.host ?? '', machineRec?.target ?? ''].filter(Boolean)
      : [activeHostName, 'local', '本机'].filter(Boolean);

    const primaryLow = displayName.toLowerCase();
    const secondaryLow = [
      row.project,
      row.name,
      row.key,
      pm?.slug ?? '',
      ...folderAliases,
      ...hostTokens,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    const bodyLow = rawPaths.join(' ').toLowerCase();

    const score = scoreSearchMatch(qLow, terms, primaryLow, secondaryLow, bodyLow);
    if (score <= 0) continue;

    const matchedPath =
      rawPaths.find((p) => terms.every((term) => p.toLowerCase().includes(term))) ||
      rawPaths.find((p) => terms.some((term) => p.toLowerCase().includes(term))) ||
      rawPaths[0] ||
      '';
    const folderLabel = matchedPath ? shortPath(matchedPath) : '';

    projectHits.push({
      key: `proj:${row.key}`,
      row,
      displayName,
      machine,
      folderLabel,
      archived: Boolean(row.archived || pm?.archived),
      score,
    });
  }

  projectHits.sort(
    (a, b) =>
      b.score - a.score ||
      Number(a.archived) - Number(b.archived) ||
      a.displayName.localeCompare(b.displayName),
  );

  // 2. Cross-project Threads / Tasks (#number / title / branch / project / status)
  const pmByKey = new Map<string, PmRecord>();
  for (const pm of sources.pms) {
    if (pm?.name) pmByKey.set(pm.name, pm);
  }
  const rowLabelByKey = new Map<string, string>();
  for (const row of sources.rows) {
    if (row?.key) {
      rowLabelByKey.set(row.key, row.pm ? projectDisplayName(row.pm) || row.label : row.label);
    }
  }

  const folded = foldReviews((sources.tasks ?? []).filter((tk) => Boolean(tk?.id)));
  const qOnly = questionOnly(sources.events ?? []);
  const numHashMatch = /^#(\d+)$/.exec(qLow);

  const threadHits: MobileHomeThreadHit[] = [];
  for (const tk of folded) {
    if (!tk?.id || tk.status === 'abandoned' || qOnly.has(tk.id)) continue;
    const pmKey = String(tk.pm ?? '').trim();
    if (!pmKey) continue;
    const pmRec = pmByKey.get(pmKey);
    const projectLabel =
      rowLabelByKey.get(pmKey) ||
      (pmRec ? projectDisplayName(pmRec) || pmRec.name : pmKey.replace(/^pm-/, ''));
    const machine = String(tk.machine ?? pmRec?.machine ?? '').trim();
    const num = taskNumber(tk);
    const numTag = formatTaskNumber(num);
    const title = tk.title || tk.id;
    const branch = String(tk.branch ?? '');
    const isOff = disconnected(tk);
    const isClosed = isClosedTask(tk);
    const stText = statusLabel(
      lang,
      tk.status,
      Boolean(tk.cleanup),
      isOff,
      Boolean(tk.answered),
      isClosed,
    );
    const group: MobileHomeThreadHit['group'] = CLOSED_STATUSES.includes(
      tk.status as (typeof CLOSED_STATUSES)[number],
    )
      ? 'finished'
      : isOff
        ? 'offline'
        : tk.status === 'blocked' && !tk.answered
          ? 'waiting'
          : tk.status === 'review'
            ? 'review'
            : tk.status === 'paused'
              ? 'paused'
              : tk.status === 'proposed'
                ? 'proposed'
                : 'working';

    const primaryLow = `${numTag ? `${numTag} ` : ''}${title}`.toLowerCase();
    const secondaryLow = [
      tk.id,
      tk.sourceId ?? '',
      num != null ? String(num) : '',
      branch,
      projectLabel,
      machine,
      stText,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    const logs: string[] = [];
    if (typeof tk.latest === 'string' && tk.latest) logs.push(logText(lang, tk.latest, true));
    const logHayLow = logs.join(' ').toLowerCase();

    let numBoost = 0;
    if (num != null && (qLow === `#${num}` || qLow === String(num))) numBoost = 1200;
    else if (numHashMatch && numTag && numTag.startsWith(qLow)) numBoost = 950;

    let score = Math.max(numBoost, scoreSearchMatch(qLow, terms, primaryLow, secondaryLow, logHayLow));
    if (numHashMatch && numBoost === 0 && !`${primaryLow} ${secondaryLow} ${logHayLow}`.includes(qLow)) {
      score = 0;
    }
    if (score <= 0) continue;

    const updAt = eventTime(tk.updated);
    const ageText = updAt > 0 ? age(Math.max(0, now - updAt), lang) : '';

    threadHits.push({
      key: `thread:${pmKey}:${tk.id}`,
      taskId: tk.id,
      pmKey,
      projectLabel,
      machine,
      num,
      numTag,
      title,
      branch,
      status: tk.status || '',
      statusText: stText,
      group,
      ageText,
      score,
    });
  }

  threadHits.sort(
    (a, b) =>
      b.score - a.score ||
      Number(a.group === 'finished') - Number(b.group === 'finished') ||
      a.title.localeCompare(b.title),
  );

  return {
    query: qRaw,
    terms,
    projects: projectHits.slice(0, maxProjects),
    threads: threadHits.slice(0, maxThreads),
  };
}
