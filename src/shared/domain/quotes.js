// GENERATED from shared/domain/quotes.js@e2ca2c72e833 — DO NOT EDIT DIRECTLY
export const QUOTE_LIMIT = 8;
export const QUOTE_SCOPES = ['message', 'paragraph', 'selection'];

// Paragraph and selection anchors share the same optional offsets.
export function normalizeQuoteRange(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const start = Number(raw.start);
  const end = Number(raw.end);
  const hasOffsets = Number.isInteger(start) && start >= 0 && Number.isInteger(end) && end >= start;
  const paragraph = Number.isInteger(raw.paragraph) && raw.paragraph >= 0 ? raw.paragraph : undefined;
  const kind = typeof raw.kind === 'string' && raw.kind.trim() ? raw.kind.trim() : undefined;
  if (!hasOffsets && paragraph === undefined) return null;
  return {
    ...(hasOffsets ? { start, end } : {}),
    ...(paragraph !== undefined ? { paragraph } : {}),
    ...(kind ? { kind } : {}),
  };
}

export function quoteScope(q) {
  if (!q || typeof q !== 'object') return 'message';
  if (q.scope === 'selection' || q.exact) return 'selection';
  if (q.scope === 'paragraph') return 'paragraph';
  return 'message';
}

export function normalizeQuote(q) {
  if (!q || typeof q !== 'object') return null;
  const text = String(q.text ?? q.fullText ?? '').replace(/\r\n?/g, '\n').trim();
  if (!text) return null;
  const targetKey = String(q.targetKey ?? q.sourceEventKey ?? '').trim();
  const kind = String(q.kind || 'pm');
  const author = String(q.author || '');
  const at = String(q.at || '');
  const time = String(q.time || '');
  const id = String(q.id || `${targetKey || 'msg'}#${text.slice(0, 24)}`);
  const explicitScope = QUOTE_SCOPES.includes(q.scope) ? q.scope : '';
  const isSelection = explicitScope === 'selection' || Boolean(q.exact);
  const scope = isSelection ? 'selection' : explicitScope;
  const range = normalizeQuoteRange(q.range);
  const reply = String(q.reply ?? '').replace(/\r\n?/g, '\n').trim();
  return {
    id,
    targetKey,
    kind,
    author,
    at,
    time,
    text,
    ...(scope ? { scope } : {}),
    ...(isSelection ? { exact: true } : {}),
    ...(range ? { range } : {}),
    ...(reply ? { reply } : {}),
  };
}

function normalizedQuoteKey(norm) {
  const rangeTag = norm.range && Number.isInteger(norm.range.start) ? `${norm.range.start}:${norm.range.end}` : '';
  return `${norm.targetKey}\0${quoteScope(norm)}\0${rangeTag}\0${norm.text}`;
}

export function quoteDedupeKey(q) {
  const norm = normalizeQuote(q);
  return norm ? normalizedQuoteKey(norm) : '';
}

export function normalizeQuotes(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const q = normalizeQuote(item);
    if (!q) continue;
    const dedupeKey = normalizedQuoteKey(q);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(q);
    if (out.length >= QUOTE_LIMIT) break;
  }
  return out;
}

const QUOTE_HEADER_RE = /^>\s*\[↩\s*([^\]\n]*)\]\(quote:([^)\s\n]*)\)\s*$/;
const QUOTE_ANSWER_PREFIX_RE = /^(【[^】\n]+】)\r?\n([\s\S]*)$/;
const QUOTE_LABEL_SCOPE_RE = /\s·\s(?:¶\d*|excerpt)$/;
const QUOTE_REPLY_DIVIDER_RE = /^\s*---\s*$/;

function encodeQuoteTarget(key, scope = 'message', range = null, { hasReply = false, replyLines = null } = {}) {
  const base = encodeURIComponent(String(key ?? '')).replace(/\(/g, '%28').replace(/\)/g, '%29');
  if (scope === 'message' && !range && !hasReply && replyLines === null) return base;
  const parts = [];
  if (scope && scope !== 'message') parts.push(`scope=${scope}`);
  if (range && Number.isInteger(range.paragraph) && range.paragraph >= 0) parts.push(`p=${range.paragraph}`);
  if (range && Number.isInteger(range.start) && Number.isInteger(range.end) && range.end >= range.start) {
    parts.push(`r=${range.start}-${range.end}`);
  }
  if (hasReply) parts.push('reply=1');
  if (replyLines !== null) parts.push(`lines=${replyLines}`);
  return parts.length ? `${base}#${parts.join('&')}` : base;
}

function decodeQuoteTarget(raw) {
  const str = String(raw ?? '');
  const hash = str.indexOf('#');
  const encodedKey = hash >= 0 ? str.slice(0, hash) : str;
  const fragment = hash >= 0 ? str.slice(hash + 1) : '';
  let targetKey = encodedKey;
  try { targetKey = decodeURIComponent(encodedKey); } catch (_) { /* keep encoded */ }
  let scope = '';
  let paragraph;
  let start;
  let end;
  let hasReply = false;
  let replyLines = null;
  if (fragment) {
    for (const part of fragment.split('&')) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const k = part.slice(0, eq);
      const v = part.slice(eq + 1);
      if (k === 'scope' && QUOTE_SCOPES.includes(v)) scope = v;
      else if (k === 'p' && /^\d+$/.test(v)) paragraph = Number(v);
      else if (k === 'r') {
        const m = /^(\d+)-(\d+)$/.exec(v);
        if (m) { start = Number(m[1]); end = Number(m[2]); }
      } else if (k === 'lines' && /^\d+$/.test(v) && Number.isSafeInteger(Number(v))) {
        replyLines = Number(v);
      } else if (k === 'reply' && (v === '1' || v === 'true')) {
        hasReply = true;
      }
    }
  }
  const range = normalizeQuoteRange({
    ...(start !== undefined ? { start, end } : {}),
    ...(paragraph !== undefined ? { paragraph } : {}),
  });
  return { targetKey, scope, range, hasReply, replyLines };
}

function sanitizeQuoteLabel(label) {
  return String(label ?? '').replace(/[\[\]\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function formatQuotedMessage(quotes, text = '', { to = '' } = {}) {
  const list = normalizeQuotes(quotes);
  const body = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!list.length) return to ? `【${to}】${body}` : body;
  const annotated = list.some(q => q.reply);
  const reservedBody = body.split('\n').some(line => QUOTE_REPLY_DIVIDER_RE.test(line) || QUOTE_HEADER_RE.test(line));
  const serialized = list.map((q, index) => {
    const scope = quoteScope(q);
    const hasReply = Boolean(q.reply);
    const baseLabel = q.author && q.time ? `${q.author} · ${q.time}` : (q.author || q.time || 'Message');
    const scopeTag = scope === 'paragraph'
      ? (Number.isInteger(q.range?.paragraph) ? `¶${q.range.paragraph + 1}` : '¶')
      : scope === 'selection' ? 'excerpt' : '';
    const label = sanitizeQuoteLabel(scopeTag ? `${baseLabel} · ${scopeTag}` : baseLabel);
    // Count lines so a remark or overall message can itself contain a divider or quote header.
    const last = index === list.length - 1;
    let replyLines = null;
    if (hasReply) replyLines = q.reply.split('\n').length;
    else if (last && (annotated || reservedBody)) replyLines = 0;
    // Older Herdr readers consume the overall divider only on a reply-marked quote.
    const replySection = hasReply || (last && annotated && Boolean(body));
    const target = encodeQuoteTarget(q.targetKey || q.id, scope, q.range, { hasReply: replySection, replyLines });
    const header = `> [↩ ${label}](quote:${target})`;
    const bodyLines = q.text.split('\n').map(line => (line ? `> ${line}` : '>'));
    const quoteBlock = [header, ...bodyLines].join('\n');
    return hasReply ? `${quoteBlock}\n\n${q.reply}` : quoteBlock;
  }).join('\n\n');
  const combined = body
    ? (annotated ? `${serialized}\n\n---\n\n${body}` : `${serialized}\n\n${body}`)
    : serialized;
  return to ? `【${to}】\n${combined}` : combined;
}

export function decodeQuotedMessage(raw) {
  let str = String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  if (!str.includes('(quote:')) return { quotes: [], answerPrefix: '', overallText: str };
  let answerPrefix = '';
  const ansMatch = QUOTE_ANSWER_PREFIX_RE.exec(str);
  if (ansMatch) {
    const firstRestLine = ansMatch[2].split('\n')[0] || '';
    if (QUOTE_HEADER_RE.test(firstRestLine)) {
      answerPrefix = ansMatch[1];
      str = ansMatch[2];
    }
  }
  const lines = str.split('\n');
  const quotes = [];
  let i = 0;
  let legacyEarlierReply = false;
  let markedEarlierReply = false;
  while (i < lines.length) {
    while (i < lines.length && !lines[i].trim()) i++;
    if (i >= lines.length) break;
    const hdr = QUOTE_HEADER_RE.exec(lines[i]);
    if (!hdr) break;
    const headerIndex = i++;
    const rawLabel = hdr[1].trim();
    const { targetKey, scope: uriScope, range, hasReply, replyLines } = decodeQuoteTarget(hdr[2]);
    let scope = uriScope;
    let label = rawLabel;
    const labelSuffix = QUOTE_LABEL_SCOPE_RE.exec(label);
    if (labelSuffix) {
      if (!scope) scope = labelSuffix[0].includes('¶') ? 'paragraph' : 'selection';
      label = label.slice(0, labelSuffix.index).trim();
    }
    const sep = label.lastIndexOf(' · ');
    const author = sep >= 0 ? label.slice(0, sep).trim() : label;
    const time = sep >= 0 ? label.slice(sep + 3).trim() : '';
    const qLines = [];
    while (i < lines.length && lines[i].startsWith('>')) {
      qLines.push(lines[i].replace(/^>[ \t]?/, ''));
      i++;
    }
    const qText = qLines.join('\n').trim();
    if (!qText) {
      i = headerIndex;
      break;
    }
    let qReply = '';
    let endOfQuotes = false;
    if (replyLines !== null) {
      if (replyLines > 0) {
        if (lines[i] === '') i++;
        qReply = lines.slice(i, i + replyLines).join('\n').trim();
        i += replyLines;
      }
      // The writer inserts a blank line and a divider before the overall text.
      while (i < lines.length && !lines[i].trim()) i++;
      if ((hasReply || markedEarlierReply) && QUOTE_REPLY_DIVIDER_RE.test(lines[i] || '')) {
        i++;
        endOfQuotes = true;
      } else if (!hasReply) {
        // A zero count is emitted only on the last (unannotated) quote.
        endOfQuotes = true;
      }
    } else {
      // Old App messages paired prose between headers with the preceding quote.
      // Old Herdr marked each reply explicitly and left a plain final body unmarked.
      const start = i;
      while (i < lines.length && !QUOTE_HEADER_RE.test(lines[i])) i++;
      if (i < lines.length) {
        qReply = lines.slice(start, i).join('\n').trim();
        if (qReply && !hasReply) legacyEarlierReply = true;
      } else {
        const tail = lines.slice(start);
        // The unmarked App writer always emits exactly two newlines on each side.
        // A bare Markdown horizontal rule inside ordinary historical prose stays in the body.
        let divider = -1;
        if (hasReply) {
          divider = tail.findIndex(line => QUOTE_REPLY_DIVIDER_RE.test(line));
        } else if (!markedEarlierReply) {
          for (let j = 1; j + 1 < tail.length; j++) {
            if (tail[j] === '---' && tail[j - 1] === '' && tail[j + 1] === '') divider = j;
          }
        }
        const before = divider >= 0 ? tail.slice(0, divider).join('\n').trim() : '';
        if (divider >= 0 && (hasReply || legacyEarlierReply || before) &&
            (hasReply || tail.slice(divider + 1).join('\n').trim())) {
          qReply = before;
          i = start + divider + 1;
        } else if (hasReply || legacyEarlierReply) {
          qReply = tail.join('\n').trim();
        } else {
          i = start;
        }
        endOfQuotes = true;
      }
    }
    if (hasReply) markedEarlierReply = true;
    const resolvedScope = scope || 'message';
    quotes.push({
      id: `${targetKey || 'msg'}#${quotes.length}#${qText.slice(0, 24)}`,
      targetKey,
      kind: '',
      author,
      at: '',
      time,
      text: qText,
      scope: resolvedScope,
      ...(resolvedScope === 'selection' ? { exact: true } : {}),
      ...(range ? { range } : {}),
      ...(qReply ? { reply: qReply } : {}),
    });
    if (endOfQuotes) break;
  }
  if (!quotes.length) return { quotes: [], answerPrefix: '', overallText: String(raw ?? '').trim() };
  return { quotes, answerPrefix, overallText: lines.slice(i).join('\n').trim() };
}

// The Herdr conversation model displays the answer prefix inline with the overall text.
export function splitQuotedMessage(raw) {
  const { quotes, answerPrefix, overallText } = decodeQuotedMessage(raw);
  return { quotes, text: answerPrefix + overallText };
}
