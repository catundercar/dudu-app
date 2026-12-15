import { normalizeHcTerminalTarget } from '../../bridge/remote';
import type {
  HcReadResult,
  HcTerminal,
  HelperEntry,
  HelperSessionQuery,
  HelperSessionResponse,
  LedgerEvent,
  QuestionAnswerItem,
  TaskRecord,
} from '../../bridge/types';
import {
  isShellHelperKind,
  normalizeHelperKind,
  sanitizeHelperTerminalText,
  stripRemoteOwnerPrefix,
} from './helperOutput';
import { hasOwnWorkerPane, hasRecordedTaskSession } from './splitUtils';
import {
  eventTimeUtcMs,
  type FoldedTaskRecord,
  formatLocalTimestamp,
  formatTaskNumber,
  type Lang,
  normalizeLang,
  parseQuickQuestionStep,
  mergeEarlierAndTailSessionItems,
  parseSessionTurns,
  type QuestionCardPart,
  type SessionAssistantPart,
  type SessionTurn,
  splitMessageAttachments,
  stripEmbeddedEnvAnchors,
  stripInlineProtocolTail,
  t,
  taskEngine,
  taskNumber,
  type ThreadAgentEntry,
  type TimelineBlock,
  threadAgents,
  threadQuestion,
} from '../../domain';

export type ThreadPendingStatus = 'sending' | 'queued' | 'sent' | 'failed';

export const THREAD_PENDING_RECONCILE_IDLE_TIMEOUT_MS = 45_000;
export const THREAD_PENDING_RECONCILE_WORKING_TIMEOUT_MS = 180_000;

export interface ThreadPendingMessage {
  id: string;
  clientMsgId: string;
  rawText: string;
  wireText: string;
  files: string[];
  attachmentsUploaded: boolean;
  status: ThreadPendingStatus;
  error?: string;
  sentAt: number;
  priorSameTextCount: number;
  /** Highest numeric byte `offset` present in the transcript before this message was sent. */
  baselineMaxOffset?: number | null;
  /** Highest parsed UTC timestamp (ms) of any user turn before this message was sent. */
  baselineMaxUserAtMs?: number;
  questionKey?: string;
  questionSource?: 'ledger' | 'worker';
  questionAnswers?: QuestionAnswerItem[];
}

export function formatQuestionAnswersSummary(answers: QuestionAnswerItem[]): string {
  return answers
    .map((ans, idx) => {
      const parts = [
        ...(ans.optionLabels ?? []).map((s) => s.trim()).filter(Boolean),
        ...(ans.customText?.trim() ? [ans.customText.trim()] : []),
      ];
      if (!parts.length && ans.optionIndices?.length) {
        parts.push(...ans.optionIndices.map((i) => String(i + 1)));
      }
      const body = parts.join(', ');
      if (!body) return '';
      if (answers.length > 1) {
        const q = ans.questionText?.trim();
        return q ? `${idx + 1}. ${q}: ${body}` : `${idx + 1}. ${body}`;
      }
      return body;
    })
    .filter(Boolean)
    .join('\n');
}

export interface ThreadSessionCursor {
  baselineMaxOffset: number | null;
  baselineMaxUserAtMs: number;
  priorSameTextCount: number;
}

export type ThreadDisplayTurn =
  | (Extract<SessionTurn, { role: 'user' }> & {
      pending?: ThreadPendingMessage;
    })
  | Extract<SessionTurn, { role: 'assistant' }>;

export interface ThreadSessionReconcileResult {
  turns: ThreadDisplayTurn[];
  remainingPending: ThreadPendingMessage[];
}

const THREAD_PM_ENVELOPE_PREFIX_RE =
  /^\[from\s+pm\.py(?:\s+[a-z0-9_.-]+)?(?:\s+#env_[0-9a-z_-]+)?\](?:[ \t]*\n+|[ \t]+|$)/i;
const THREAD_MSG_ID_COMMENT_RE = /<!--\s*msg_id:[^>]*-->/gi;
const THREAD_SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;
const THREAD_HC_TAG_RE = /<\/?hc\b[^>]*>/gi;
const THREAD_PASTED_TAG_RE = /<\/?pasted_content\b[^>]*>/gi;
const THREAD_QUESTION_ANSWERED_PREFIX_RE =
  /^(?:\[Question answered:[^\]]+\]|【已答复问题：[^】]+】)\n+/;

/**
 * Strips system delivery envelopes (`[from pm.py ...]`, `<hc ...>`, `<system-reminder>`,
 * `<pasted_content>`, `<!-- msg_id:... -->`) from worker transcript user turns while
 * preserving user text, quotes, mentions, and attachment paths.
 */
export function stripThreadSessionEnvelope(raw?: string | null): string {
  let text = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(THREAD_SYSTEM_REMINDER_RE, '')
    .replace(THREAD_MSG_ID_COMMENT_RE, '')
    .replace(THREAD_PASTED_TAG_RE, '')
    .replace(THREAD_HC_TAG_RE, '')
    .trim();

  if (!text) return '';

  for (let pass = 0; pass < 6; pass++) {
    const before = text;
    text = text.replace(THREAD_PM_ENVELOPE_PREFIX_RE, '').trimStart();
    text = text.replace(THREAD_QUESTION_ANSWERED_PREFIX_RE, '').trimStart();
    if (text === before) break;
  }

  text = stripInlineProtocolTail(text);
  text = stripEmbeddedEnvAnchors(text);

  return text.trim();
}

export function normalizeSessionMatchText(raw?: string | null): string {
  return stripThreadSessionEnvelope(raw)
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
}

function buildUserPreview(text: string): { preview: string; long: boolean } {
  const lines = text.split('\n');
  const long = text.length > 380 || lines.length > 7;
  const preview = long ? `${lines.slice(0, 6).join('\n').slice(0, 320).trimEnd()}…` : text;
  return { preview, long };
}

export { mergeEarlierAndTailSessionItems };

function extractNumericOffset(raw: unknown): number | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const rawOff = rec.offset;
  if (typeof rawOff === 'number' && Number.isFinite(rawOff)) return rawOff;
  if (typeof rawOff === 'string' && /^\d+$/.test(rawOff.trim())) return Number(rawOff.trim());
  return null;
}

function extractTurnOffset(turnKey: string): number | null {
  // `parseSessionTurns` formats keys with offset as `u:<offset>.<subIdx>` / `a:<offset>.<subIdx>`
  const m = /^[ua]:(\d+)\.\d+$/.exec(turnKey);
  return m ? Number(m[1]) : null;
}

/**
 * Captures baseline cursor metrics (`baselineMaxOffset`, `baselineMaxUserAtMs`, `priorSameTextCount`)
 * from the currently loaded transcript right before sending a new user message.
 */
export function captureSessionCursor(
  rawItems: unknown[],
  matchText: string,
  opts: { lang?: Lang | string; clockOffsetMs?: number } = {},
): ThreadSessionCursor {
  const clockOffsetMs = opts.clockOffsetMs ?? 0;
  let baselineMaxOffset: number | null = null;
  for (const raw of Array.isArray(rawItems) ? rawItems : []) {
    const off = extractNumericOffset(raw);
    if (off !== null && (baselineMaxOffset === null || off > baselineMaxOffset)) {
      baselineMaxOffset = off;
    }
  }

  const target = normalizeSessionMatchText(matchText);
  const parsed = parseSessionTurns(rawItems, opts);
  let baselineMaxUserAtMs = 0;
  let priorSameTextCount = 0;

  for (const turn of parsed) {
    if (turn.role !== 'user') continue;
    const ms = Number(turn.atMs) || eventTimeUtcMs({ at: turn.at }, clockOffsetMs) || 0;
    if (ms > baselineMaxUserAtMs) baselineMaxUserAtMs = ms;
    if (target && normalizeSessionMatchText(turn.text) === target) {
      priorSameTextCount += 1;
    }
  }

  return { baselineMaxOffset, baselineMaxUserAtMs, priorSameTextCount };
}

/**
 * Counts how many parsed real user turns already have the same normalized text.
 */
export function countMatchingUserTurns(
  rawItems: unknown[],
  matchText: string,
  opts: { lang?: Lang | string; clockOffsetMs?: number } = {},
): number {
  return captureSessionCursor(rawItems, matchText, opts).priorSameTextCount;
}

/**
 * Returns true if any optimistic message is still actively awaiting transcript confirmation
 * within the reconciliation timeout window (prevents infinite 3s polling).
 */
export function hasActivePendingForPolling(
  pendingMessages: ThreadPendingMessage[],
  nowMs: number = Date.now(),
  isWorkerWorking: boolean = false,
): boolean {
  const timeoutMs = isWorkerWorking
    ? THREAD_PENDING_RECONCILE_WORKING_TIMEOUT_MS
    : THREAD_PENDING_RECONCILE_IDLE_TIMEOUT_MS;
  return pendingMessages.some((p) => {
    if (p.status === 'failed') return false;
    if (p.status === 'sending') return true;
    const ageMs = nowMs - (Number(p.sentAt) || 0);
    return ageMs < timeoutMs;
  });
}

/**
 * Parses worker session transcript items, strips system envelopes, and reconciles
 * optimistic `ThreadPendingMessage` bubbles against confirmed transcript user turns.
 *
 * Sliding-window safe: reconciles by `msgId`, byte `offset > baselineMaxOffset`,
 * or timestamp `atMs >= sentAt - 15s` (never gets stuck when older duplicate text
 * slides out of the 80-item tail window), plus a timeout fallback for sent messages.
 */
export function reconcileThreadSessionTurns(
  rawItems: unknown[],
  pendingMessages: ThreadPendingMessage[] = [],
  opts: {
    lang?: Lang | string;
    clockOffsetMs?: number;
    nowMs?: number;
    isWorkerWorking?: boolean;
  } = {},
): ThreadSessionReconcileResult {
  const lang = normalizeLang(opts.lang);
  const clockOffsetMs = opts.clockOffsetMs ?? 0;
  const nowMs = opts.nowMs ?? Date.now();
  const isWorkerWorking = Boolean(opts.isWorkerWorking);

  const rawParsed = parseSessionTurns(rawItems, { lang, clockOffsetMs });
  const turns: ThreadDisplayTurn[] = [];

  for (const turn of rawParsed) {
    if (turn.role !== 'user') {
      turns.push(turn);
      continue;
    }
    const cleanText = stripThreadSessionEnvelope(turn.text);
    if (!cleanText) continue;
    if (cleanText === turn.text) {
      turns.push(turn);
      continue;
    }
    const { preview, long } = buildUserPreview(cleanText);
    turns.push({
      ...turn,
      text: cleanText,
      preview,
      long,
    });
  }

  const seenMsgIds = new Set<string>();
  for (const raw of Array.isArray(rawItems) ? rawItems : []) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const rawMsgId = String(item.msg_id ?? item.msgId ?? '').trim();
    if (rawMsgId) {
      seenMsgIds.add(rawMsgId);
    }
  }

  interface MatchableUserEntry {
    normalizedText: string;
    strippedAttachmentsText: string;
    atMs: number;
    offset: number | null;
    msgId: string;
    turnIndex: number;
  }

  const matchableUsers: MatchableUserEntry[] = [];
  let maxAssistantAtMs = 0;
  let maxAssistantOffset: number | null = null;

  turns.forEach((turn, turnIndex) => {
    if (turn.role === 'assistant') {
      const ms = Number(turn.atMs) || eventTimeUtcMs({ at: turn.at }, clockOffsetMs) || 0;
      if (ms > maxAssistantAtMs) maxAssistantAtMs = ms;
      const off = extractTurnOffset(turn.key);
      if (off !== null && (maxAssistantOffset === null || off > maxAssistantOffset)) {
        maxAssistantOffset = off;
      }
      return;
    }
    const msgId = String(turn.msgId || '').trim();
    if (msgId) seenMsgIds.add(msgId);
    const normalizedText = normalizeSessionMatchText(turn.text);
    const strippedAttachmentsText = normalizeSessionMatchText(
      splitMessageAttachments(turn.text).text,
    );
    const atMs = Number(turn.atMs) || eventTimeUtcMs({ at: turn.at }, clockOffsetMs) || 0;
    const offset = extractTurnOffset(turn.key);
    matchableUsers.push({
      normalizedText,
      strippedAttachmentsText,
      atMs,
      offset,
      msgId,
      turnIndex,
    });
  });

  const consumedUserIdx = new Set<number>();
  const timeoutMs = isWorkerWorking
    ? THREAD_PENDING_RECONCILE_WORKING_TIMEOUT_MS
    : THREAD_PENDING_RECONCILE_IDLE_TIMEOUT_MS;

  const matchesPending = (p: ThreadPendingMessage): boolean => {
    const pMsgId = String(p.clientMsgId || '').trim();
    if (pMsgId && seenMsgIds.has(pMsgId)) {
      const idx = matchableUsers.findIndex(
        (entry, i) => !consumedUserIdx.has(i) && entry.msgId === pMsgId,
      );
      if (idx >= 0) consumedUserIdx.add(idx);
      return true;
    }

    const targets = new Set<string>();
    const wireNorm = normalizeSessionMatchText(p.wireText);
    const rawNorm = normalizeSessionMatchText(p.rawText);
    if (wireNorm) targets.add(wireNorm);
    if (rawNorm) targets.add(rawNorm);

    const bodyOnlyNorm =
      p.files.length > 0
        ? normalizeSessionMatchText(splitMessageAttachments(p.wireText || p.rawText).text)
        : '';

    const sameTextIndices: number[] = [];
    if (targets.size > 0 || bodyOnlyNorm) {
      for (let i = 0; i < matchableUsers.length; i++) {
        if (consumedUserIdx.has(i)) continue;
        const entry = matchableUsers[i];
        if (entry.msgId && pMsgId && entry.msgId !== pMsgId) continue;
        if (
          targets.has(entry.normalizedText) ||
          (bodyOnlyNorm &&
            p.files.length > 0 &&
            entry.strippedAttachmentsText === bodyOnlyNorm &&
            entry.normalizedText.includes('/'))
        ) {
          sameTextIndices.push(i);
        }
      }
    }

    const tsMs = Number(p.sentAt) || 0;
    const baseOff =
      typeof p.baselineMaxOffset === 'number' && Number.isFinite(p.baselineMaxOffset)
        ? p.baselineMaxOffset
        : null;
    const baseUserAtMs = Number(p.baselineMaxUserAtMs) || 0;

    // Pass 1 (Sliding-window safe): Match any user turn with byte offset strictly newer than pre-send baseline
    if (baseOff !== null) {
      for (const i of sameTextIndices) {
        const entry = matchableUsers[i];
        if (entry.offset !== null && entry.offset > baseOff) {
          consumedUserIdx.add(i);
          return true;
        }
      }
    }

    // Pass 2 (Sliding-window safe): Match any user turn whose timestamp is >= sentAt - 15s
    // (and strictly newer than any pre-send user turn when those timestamps differ)
    if (tsMs > 0) {
      for (const i of sameTextIndices) {
        const entry = matchableUsers[i];
        if (entry.atMs > 0 && entry.atMs >= tsMs - 15_000) {
          // Guard against matching an existing turn that happened within the 15s skew window BEFORE send
          if (baseOff !== null && entry.offset !== null && entry.offset <= baseOff) {
            continue;
          }
          if (baseUserAtMs > 0 && entry.atMs <= baseUserAtMs && entry.atMs < tsMs) {
            continue;
          }
          if (p.status === 'failed' && entry.atMs > tsMs + 10 * 60_000) {
            continue;
          }
          consumedUserIdx.add(i);
          return true;
        }
      }
    }

    // Pass 3 (Clock-skew & untimed fallback): if more matching user turns exist now than
    // before send (`sameTextIndices.length > priorSameTextCount`), the extra occurrence is guaranteed new.
    const startOffset = Math.max(0, Number(p.priorSameTextCount) || 0);
    if (sameTextIndices.length > startOffset) {
      consumedUserIdx.add(sameTextIndices[startOffset]);
      return true;
    }

    // Pass 4 (Timeout / post-send assistant reply fallback for already-delivered `sent` messages):
    // Prevents stuck duplicate bubbles or infinite polling if transcript dropped/reformatted user echoes.
    // Never auto-drops `failed` messages without an actual matching user turn above.
    if (p.status === 'sent' && tsMs > 0) {
      const assistantRepliedAfterSend =
        (baseOff !== null && maxAssistantOffset !== null && maxAssistantOffset > baseOff) ||
        (maxAssistantAtMs > 0 && maxAssistantAtMs > tsMs + 1000);
      if (assistantRepliedAfterSend && sameTextIndices.length > 0) {
        const latestIdx = sameTextIndices[sameTextIndices.length - 1];
        consumedUserIdx.add(latestIdx);
        return true;
      }
      if (nowMs - tsMs >= timeoutMs) {
        return true;
      }
    }

    return false;
  };

  // Match active sends before failed sends so a newer send/retry claims its own echo first,
  // while keeping remaining pending bubbles in their original chronological order.
  const matchedPending = new Set<ThreadPendingMessage>();
  const matchOrder = [
    ...pendingMessages.filter((p) => p.status !== 'failed'),
    ...pendingMessages.filter((p) => p.status === 'failed'),
  ];
  for (const p of matchOrder) {
    if (matchesPending(p)) {
      matchedPending.add(p);
    }
  }

  const remainingPending: ThreadPendingMessage[] = [];
  for (const p of pendingMessages) {
    if (matchedPending.has(p)) {
      continue;
    }
    remainingPending.push(p);

    const displayWire = stripThreadSessionEnvelope(p.wireText || p.rawText);
    const { preview, long } = buildUserPreview(displayWire);
    turns.push({
      key: `pending:${p.id}`,
      role: 'user',
      at: p.sentAt > 0 ? formatLocalTimestamp(p.sentAt) : '',
      ...(p.sentAt > 0 ? { atMs: p.sentAt } : {}),
      ...(p.clientMsgId ? { msgId: p.clientMsgId } : {}),
      from: t(lang, 'you'),
      text: displayWire,
      preview,
      long,
      pending: p,
    });
  }

  return { turns, remainingPending };
}

/**
 * Converts a ledger-level blocked task (`task.status === 'blocked' && !task.answered`)
 * into a canonical `QuestionCardPart` for rendering with shared `QuestionCard`.
 */
export function buildLedgerQuestionCard(
  task: TaskRecord | null | undefined,
  opts: {
    answered?: boolean;
    chosen?: number;
    blocks?: TimelineBlock[];
    events?: LedgerEvent[];
  } = {},
): QuestionCardPart | null {
  const q = threadQuestion(task, opts.blocks ?? [], opts.events ?? []);
  if (!q || !task) return null;
  const num = taskNumber(task) ?? undefined;
  return {
    kind: 'question',
    key: q.key,
    at: String(task.updated ?? ''),
    task: task.id,
    ...(num ? { number: num } : {}),
    numTag: formatTaskNumber(task),
    title: q.title,
    text: q.text,
    options: q.options,
    optionNotes: q.optionNotes,
    notes: q.optionNotes,
    recommended: q.recommended,
    recommendedIndex: q.recommendedIndex,
    open: !opts.answered,
    chosen: opts.chosen ?? -1,
    answered: Boolean(opts.answered),
    links: [],
  };
}

/**
 * Converts a worker session `AskUserQuestion` assistant part into a canonical
 * `QuestionCardPart` for rendering with shared `QuestionCard`.
 */
export function buildWorkerQuestionCard(
  part: Extract<SessionAssistantPart, { kind: 'question' }>,
  task: TaskRecord | null | undefined,
  opts: { at?: string; atMs?: number; answeredText?: string; chosen?: number } = {},
): QuestionCardPart | null {
  const first = part.questions[0];
  if (!first) return null;

  const subQuestions = part.questions.map((q, qIdx) => {
    const qOpts = q.options.map((o) => o.label).filter(Boolean);
    const qNotes = q.options.map((o) => o.description || '');
    const qRecIdx = qOpts.findIndex((label) => /\(recommended\)|（推荐）|推荐/i.test(label));
    const parsedStep = parseQuickQuestionStep(q.header);
    const questionIndex = part.questions.length > 1 ? qIdx : parsedStep?.questionIndex;
    return {
      header: q.header || '',
      question: q.question || q.header || '',
      options: qOpts,
      optionNotes: qNotes,
      recommended: qRecIdx >= 0,
      recommendedIndex: qRecIdx,
      multiSelect: Boolean(q.multiSelect),
      ...(questionIndex !== undefined ? { questionIndex } : {}),
    };
  });

  const firstSub = subQuestions[0];
  const bodyText = firstSub.question;
  const options = firstSub.options;
  const optionNotes = firstSub.optionNotes;
  const recIdx = firstSub.recommendedIndex;
  const settledOutput = String(part.output || opts.answeredText || '').trim();
  const isSettled = Boolean(settledOutput) || (opts.chosen !== undefined && opts.chosen >= 0);

  let resolvedChosen = opts.chosen ?? -1;
  if (opts.chosen === undefined && settledOutput && options.length > 0 && subQuestions.length === 1) {
    const low = settledOutput.toLowerCase();
    resolvedChosen = options.findIndex((opt) => low.includes(opt.toLowerCase()));
  }

  const num = task ? taskNumber(task) ?? undefined : undefined;
  return {
    kind: 'question',
    key: part.key,
    at: opts.at ?? '',
    ...(opts.atMs ? { atMs: opts.atMs } : {}),
    task: task?.id || part.id,
    ...(num ? { number: num } : {}),
    numTag: task ? formatTaskNumber(task) : '',
    title: first.header || task?.title || part.name || 'Question',
    text: bodyText,
    options,
    optionNotes,
    notes: optionNotes,
    recommended: recIdx >= 0,
    recommendedIndex: recIdx,
    multiSelect: Boolean(firstSub.multiSelect),
    ...(subQuestions.length === 1 && firstSub.questionIndex !== undefined
      ? { questionIndex: firstSub.questionIndex }
      : {}),
    questions: subQuestions,
    open: !isSettled,
    chosen: resolvedChosen,
    answered: isSettled,
    links: [],
  };
}

export type ThreadAgentMode = 'worker' | 'review' | 'helper';
export type ThreadSessionSource =
  | 'transcript'
  | 'terminal'
  | 'terminal-fallback'
  | 'helper-record';
export type ThreadSessionEmptyReason = 'not-dispatched';

/**
 * Localized friendly empty-state copy for `proposed` (undispatched) tasks in the Conversation tab.
 */
export function proposedSessionEmptyText(lang: Lang | string): string {
  return normalizeLang(lang) === 'zh'
    ? '任务尚未派发，派发执行后将在此显示对话'
    : 'Not dispatched yet. The worker conversation will appear here once dispatched.';
}

/**
 * Returns true when the loaded thread session payload is raw terminal text read via `hcRead`
 * (either live worker/reviewer fallback before transcript is ready, or a helper terminal read).
 * Raw terminal text MUST render as plain monospace `<pre>` — never through a Markdown parser.
 */
export function isTerminalSessionSource(source: ThreadSessionSource): boolean {
  return source === 'terminal' || source === 'terminal-fallback';
}

export interface SelectedThreadAgentMemory {
  key: string;
  role: 'review' | 'helper';
  name: string;
  displayName: string;
  roleLabel: string;
  address: string;
  targetId: string;
}

export interface ThreadAgentSelection {
  visibleAgents: ThreadAgentEntry[];
  selectedAgent: ThreadAgentEntry | undefined;
  helperRecord: HelperEntry | null;
  mode: ThreadAgentMode;
  /** Un-namespaced task ID for `pm.py project session` (empty for helpers). */
  sessionTaskId: string;
  /** Qualified `hc` terminal address for screen fallback/reads. */
  terminalAddress: string;
  /** Whether the selected agent is actively running (for auto-polling). */
  isLive: boolean;
  /** Stable isolation key segment (`worker`, `review:...`, `helper:...`). */
  cacheKey: string;
  /**
   * True when inspecting the worker of a `proposed` task that has no bound worker terminal
   * or dedicated worker pane (no pane, or parked on the PM's own pane).
   */
  isProposedWithoutPane?: boolean;
  /**
   * True when inspecting the worker of a `proposed` task that has no live worker terminal.
   */
  isProposedTask?: boolean;
  /**
   * True when a `proposed` task has neither a worker terminal/pane nor any historical
   * session / prior dispatch evidence, so `pm.py project session` must be skipped.
   */
  skipSessionQuery?: boolean;
}

export interface LoadedThreadAgentSession {
  source: ThreadSessionSource;
  items: unknown[];
  from: number;
  earlier: boolean;
  fallbackReason?: string;
  emptyReason?: ThreadSessionEmptyReason;
}

const SESSION_TRANSCRIPT_MISSING_RE =
  /no session found for task\b|no unambiguous\b[\s\S]*\bsession found\b|transcript not found\b|session transcript not found\b|session kind\s+(?:'[^']+'|"[^"]+"|[^\s'"]+)\s+is not supported/i;

/**
 * Returns true when `pm.py project session` reports that the agent's transcript file is not
 * created or matched yet (e.g. Agy/Codex/Claude startup or interactive prompt before first turn),
 * as opposed to a daemon/network/transport failure.
 */
export function isSessionTranscriptMissingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return SESSION_TRANSCRIPT_MISSING_RE.test(msg);
}

/**
 * Synthesizes display items from a helper's ledger record (`prompt`, `result`, `summary`) when
 * its terminal buffer is unavailable or empty.
 */
export function buildHelperFallbackItems(helper: HelperEntry | null | undefined): unknown[] {
  if (!helper) return [];
  const items: unknown[] = [];
  const prompt = String(helper.prompt ?? '').trim();
  const output = String(helper.result || helper.summary || '').trim();
  if (prompt && output) {
    items.push({ type: 'user', text: prompt, ...(helper.started ? { at: helper.started } : {}) });
  }
  if (output) {
    items.push({ type: 'text', text: output, ...(helper.ended ? { at: helper.ended } : {}) });
  }
  return items;
}

function unnamespaceTaskId(rawId: string, machine?: string | null): string {
  const clean = String(rawId ?? '').trim();
  if (!clean) return '';
  const m = String(machine ?? '').trim();
  if (m && clean.startsWith(`${m}/`)) {
    return clean.slice(m.length + 1);
  }
  if (clean.includes('/')) {
    return clean.split('/').pop() || clean;
  }
  return clean;
}

function matchHelperRecord(
  entry: Pick<ThreadAgentEntry, 'name' | 'address' | 'targetId'> | null | undefined,
  memory: SelectedThreadAgentMemory | null | undefined,
  task: FoldedTaskRecord | null | undefined,
  pmHelpers: HelperEntry[] | undefined,
  machine?: string | null,
): HelperEntry | null {
  const pool: HelperEntry[] = [
    ...(Array.isArray(task?.helpers) ? task!.helpers! : []),
    ...(Array.isArray(pmHelpers) ? pmHelpers : []),
  ];
  if (!pool.length) return null;

  const targetAddr = normalizeHcTerminalTarget(
    entry?.address || memory?.address || '',
    machine,
  );
  const targetNames = new Set(
    [entry?.name, entry?.targetId, memory?.name, memory?.targetId]
      .map((v) => String(v ?? '').trim())
      .filter(Boolean),
  );

  // Prefer exact terminal address match first (survives helper key transitions on timeout/done)
  if (targetAddr) {
    const byAddr = pool.find((h) => {
      const hAddr = normalizeHcTerminalTarget(h.terminal || h.pane || '', machine);
      return Boolean(hAddr && hAddr === targetAddr);
    });
    if (byAddr) return byAddr;
  }

  // Next match by helper name
  for (const name of targetNames) {
    const byName = pool.find((h) => String(h.name ?? '').trim() === name);
    if (byName) return byName;
  }

  return null;
}

function helperKeyTerminalHint(key: string, machine?: string | null): string {
  // Active helper keys have shape `helper:<taskId>:<addr>`
  if (!key.startsWith('helper:')) return '';
  const lastColon = key.lastIndexOf(':');
  if (lastColon <= 'helper:'.length) return '';
  const tail = key.slice(lastColon + 1).trim();
  if (!tail || tail.includes('#')) return '';
  return normalizeHcTerminalTarget(tail, machine);
}

/**
 * Resolves the active/selected agent (Worker, Reviewer, or Helper) for a thread detail view.
 *
 * Key invariants:
 * - Preserves a selected Helper/Reviewer even if it transitions from `active` to `ended`
 *   (where `threadAgents()` changes its key from `helper:<task>:<addr>` to `helper:<task>:<name>#<idx>`
 *   and clears `address`), preventing silent snap-back to the main Worker's `no session found`.
 * - Never returns the main task ID as `sessionTaskId` when `mode === 'helper'`.
 * - Recovers the helper's terminal address from `HelperEntry.terminal` / `pane` or remembered
 *   selection metadata so `hcRead` can still inspect finished helper terminals.
 */
export function resolveThreadAgentSelection(opts: {
  task: FoldedTaskRecord | null | undefined;
  sourceTaskId: string;
  workerTerm?: HcTerminal | null;
  terminals: HcTerminal[];
  pmPane?: string;
  pmHelpers?: HelperEntry[];
  lang: Lang | string;
  machine?: string | null;
  selectedAgentKey: string;
  selectedAgentMemory?: SelectedThreadAgentMemory | null;
}): ThreadAgentSelection {
  const lang = normalizeLang(opts.lang);
  const group = threadAgents(opts.task, {
    terminals: opts.terminals,
    pmPane: opts.pmPane,
    lang,
    pmHelpers: opts.pmHelpers,
  });

  const visibleAgents: ThreadAgentEntry[] = [...group.active];
  const selKey = String(opts.selectedAgentKey ?? '').trim();
  const mem = opts.selectedAgentMemory ?? null;

  let selectedAgent: ThreadAgentEntry | undefined = selKey
    ? group.active.find((a) => a.key === selKey && a.role !== 'worker')
    : undefined;

  // If the previously selected helper/reviewer just transitioned to ended (or changed key),
  // match it in `group.ended` or preserve a synthetic pinned entry instead of snapping to Worker.
  if (!selectedAgent && selKey) {
    const keyAddrHint = helperKeyTerminalHint(selKey, opts.machine);
    const memAddr = normalizeHcTerminalTarget(mem?.address || keyAddrHint, opts.machine);

    selectedAgent = group.ended.find((a) => {
      if (a.role === 'worker') return false;
      if (a.key === selKey) return true;
      if (mem && a.role === mem.role) {
        if (mem.name && a.name === mem.name) return true;
        if (mem.targetId && a.targetId === mem.targetId) return true;
      }
      if (a.role === 'helper' && memAddr) {
        const rec = matchHelperRecord(a, null, opts.task, opts.pmHelpers, opts.machine);
        const recAddr = normalizeHcTerminalTarget(rec?.terminal || rec?.pane || '', opts.machine);
        if (recAddr && recAddr === memAddr) return true;
      }
      return false;
    });

    if (selectedAgent && !visibleAgents.some((a) => a.key === selectedAgent!.key)) {
      visibleAgents.push(selectedAgent);
    } else if (!selectedAgent && mem && mem.key === selKey) {
      const synthetic: ThreadAgentEntry = {
        key: mem.key,
        role: mem.role,
        roleLabel: mem.roleLabel,
        displayName: mem.displayName,
        action: mem.role === 'review' ? 'review' : 'triage',
        actionLabel: '',
        taskId: opts.task?.id || opts.sourceTaskId,
        targetId: mem.targetId,
        name: mem.name,
        nameSuffix: '',
        threadTitle: opts.task?.title || opts.sourceTaskId,
        address: mem.address,
        cwd: '',
        status: 'ended',
        ended: true,
        kind: '',
        programKey: '',
        model: '',
        modelShort: '',
        effort: '',
        modelBadge: '',
        contextTokens: 0,
        contextLabel: '',
      };
      selectedAgent = synthetic;
      visibleAgents.push(synthetic);
    }
  }

  const mode: ThreadAgentMode = selectedAgent ? (selectedAgent.role as ThreadAgentMode) : 'worker';

  if (mode === 'helper' && selectedAgent) {
    const helperRecord = matchHelperRecord(
      selectedAgent,
      mem,
      opts.task,
      opts.pmHelpers,
      opts.machine,
    );
    const terminalAddress = normalizeHcTerminalTarget(
      selectedAgent.address || helperRecord?.terminal || helperRecord?.pane || mem?.address || '',
      opts.machine,
    );
    return {
      visibleAgents,
      selectedAgent,
      helperRecord,
      mode: 'helper',
      sessionTaskId: '',
      terminalAddress,
      isLive: !selectedAgent.ended && Boolean(terminalAddress),
      cacheKey: `helper:${selectedAgent.key}:${terminalAddress}`,
    };
  }

  if (mode === 'review' && selectedAgent) {
    const reviewTaskId = unnamespaceTaskId(selectedAgent.targetId, opts.machine);
    const reviewAddr = selectedAgent.ended
      ? ''
      : normalizeHcTerminalTarget(selectedAgent.address || '', opts.machine);
    return {
      visibleAgents,
      selectedAgent,
      helperRecord: null,
      mode: 'review',
      sessionTaskId: reviewTaskId,
      terminalAddress: reviewAddr,
      isLive: !selectedAgent.ended,
      cacheKey: `review:${reviewTaskId || selectedAgent.key}`,
    };
  }

  const liveWorkerAddr =
    opts.workerTerm && opts.workerTerm.state === 'live' && opts.workerTerm.address
      ? normalizeHcTerminalTarget(opts.workerTerm.address, opts.machine)
      : '';

  const taskStatus = String(opts.task?.folded_status || opts.task?.status || '')
    .trim()
    .toLowerCase();
  const isProposedTask = taskStatus === 'proposed';
  const ownPane = hasOwnWorkerPane(opts.task, {
    pmPane: opts.pmPane,
    terminals: opts.terminals,
    machine: opts.machine,
  });
  const isProposedWithoutPane =
    isProposedTask && !opts.workerTerm && !liveWorkerAddr && !ownPane;
  const hasPriorWorkerEvidence =
    hasRecordedTaskSession(opts.task) ||
    Boolean(opts.task?.closed) ||
    Boolean(taskEngine(opts.task));
  const skipSessionQuery = isProposedWithoutPane && !hasPriorWorkerEvidence;

  return {
    visibleAgents,
    selectedAgent: undefined,
    helperRecord: null,
    mode: 'worker',
    sessionTaskId: opts.sourceTaskId,
    terminalAddress: liveWorkerAddr,
    isLive: Boolean(liveWorkerAddr),
    cacheKey: 'worker',
    isProposedWithoutPane,
    isProposedTask,
    skipSessionQuery,
  };
}

export interface ThreadSessionBridge {
  pmProjectQuery: <T = unknown>(
    subcommand: string,
    args?: string[],
    machine?: string | null,
  ) => Promise<T>;
  pmHelperSession?: (query: HelperSessionQuery) => Promise<HelperSessionResponse>;
  hcRead: (terminal: string, lines?: number) => Promise<HcReadResult>;
}

/**
 * Loads the conversation transcript or terminal output for a resolved thread agent selection.
 *
 * - Helpers first query `pmHelperSession` for structured agent transcripts (agy/claude/codex/pi)
 *   when supported, and fall back to `hcRead(terminalAddress, 120)` / ledger `result`/`summary`
 *   — they NEVER invoke `pmProjectQuery('session', [mainTaskId])`.
 * - Workers and Reviewers read via `pmProjectQuery('session', [sessionTaskId, ...])`. When the
 *   backend reports the transcript does not exist or is not unambiguously matched yet (common for
 *   newly-started or prompt-blocked Agy/Codex/Claude workers) AND a live terminal exists, it
 *   falls back cleanly to `hcRead(terminalAddress, 120)` so the user can see live output.
 */
export async function loadThreadAgentSession(
  bridge: ThreadSessionBridge,
  selection: ThreadAgentSelection,
  opts: {
    machine?: string | null;
    projectSlug?: string | null;
    repo?: string | null;
    beforeByte?: number;
    limit?: number;
  } = {},
): Promise<LoadedThreadAgentSession> {
  const limit = opts.limit ?? 80;
  const beforeByte = opts.beforeByte;
  const isLoadEarlier = beforeByte !== undefined && beforeByte > 0;

  if (selection.mode === 'helper') {
    const rec = selection.helperRecord;
    const rawKind = String(rec?.session?.kind || rec?.kind || selection.selectedAgent?.kind || '').trim();
    const helperName = String(rec?.name || selection.selectedAgent?.name || '').trim();
    if (
      typeof bridge.pmHelperSession === 'function' &&
      !isShellHelperKind(rawKind) &&
      (helperName || rec?.result || rec?.session?.id || rec?.session?.path)
    ) {
      try {
        const sess = await bridge.pmHelperSession({
          name: helperName,
          owner:
            stripRemoteOwnerPrefix(rec?.owner || selection.selectedAgent?.taskId, opts.machine) ||
            null,
          project:
            stripRemoteOwnerPrefix(rec?.project || opts.projectSlug, opts.machine)
              .replace(/^pm-/, '')
              .trim() || null,
          kind: normalizeHelperKind(rawKind) || null,
          cwd: String(rec?.cwd || selection.selectedAgent?.cwd || opts.repo || '').trim() || null,
          result: String(rec?.result || '').trim() || null,
          started: String(rec?.started || '').trim() || null,
          startedTs:
            typeof rec?.started_ts === 'number' && Number.isFinite(rec.started_ts) && rec.started_ts > 0
              ? rec.started_ts
              : null,
          session:
            rec?.session && (rec.session.id || rec.session.path)
              ? {
                  kind: normalizeHelperKind(rec.session.kind) || null,
                  id: rec.session.id ?? null,
                  path: rec.session.path ?? null,
                }
              : null,
          before: isLoadEarlier ? beforeByte : null,
          limit,
          machine: opts.machine ?? null,
        });
        const items = Array.isArray(sess?.items) ? sess.items : [];
        if (sess?.found && items.length > 0) {
          return {
            source: 'transcript',
            items,
            from: Math.max(0, Number(sess.from) || 0),
            earlier: Boolean(sess.earlier),
          };
        }
      } catch {
        // Fall through to terminal/record fallback below
      }
    }

    const fallbackItems = buildHelperFallbackItems(rec);
    if (!selection.terminalAddress) {
      return {
        source: 'helper-record',
        items: fallbackItems,
        from: 0,
        earlier: false,
      };
    }
    try {
      const screen = await bridge.hcRead(selection.terminalAddress, 120);
      const text = sanitizeHelperTerminalText(String(screen?.text ?? ''));
      if (text.trim().length > 0) {
        return {
          source: 'terminal',
          items: [{ type: 'text', text }],
          from: 0,
          earlier: false,
        };
      }
      if (fallbackItems.length > 0) {
        return {
          source: 'helper-record',
          items: fallbackItems,
          from: 0,
          earlier: false,
        };
      }
      return {
        source: 'terminal',
        items: [],
        from: 0,
        earlier: false,
      };
    } catch (err) {
      if (fallbackItems.length > 0) {
        return {
          source: 'helper-record',
          items: fallbackItems,
          from: 0,
          earlier: false,
          fallbackReason: err instanceof Error ? err.message : String(err),
        };
      }
      throw err;
    }
  }

  if (selection.mode === 'worker' && selection.skipSessionQuery) {
    return {
      source: 'transcript',
      items: [],
      from: 0,
      earlier: false,
      emptyReason: 'not-dispatched',
    };
  }

  if (!selection.sessionTaskId) {
    return { source: 'transcript', items: [], from: 0, earlier: false };
  }

  const args = [selection.sessionTaskId];
  if (isLoadEarlier) {
    args.push('--before', String(beforeByte));
  }
  args.push('--limit', String(limit));

  try {
    const res = await bridge.pmProjectQuery<
      { items?: unknown[]; from?: number; earlier?: boolean } | unknown[]
    >('session', args, opts.machine ?? null);
    const items = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
    const from = Array.isArray(res) ? 0 : Math.max(0, Number(res?.from) || 0);
    const earlier = Array.isArray(res) ? false : Boolean(res?.earlier);
    const emptyReason: ThreadSessionEmptyReason | undefined =
      items.length === 0 &&
      selection.mode === 'worker' &&
      selection.isProposedWithoutPane
        ? 'not-dispatched'
        : undefined;
    return {
      source: 'transcript',
      items,
      from,
      earlier,
      ...(emptyReason ? { emptyReason } : {}),
    };
  } catch (err) {
    if (
      !isLoadEarlier &&
      selection.mode === 'worker' &&
      !selection.terminalAddress &&
      (selection.isProposedWithoutPane || selection.isProposedTask) &&
      isSessionTranscriptMissingError(err)
    ) {
      return {
        source: 'transcript',
        items: [],
        from: 0,
        earlier: false,
        emptyReason: 'not-dispatched',
      };
    }
    if (!isLoadEarlier && selection.terminalAddress && isSessionTranscriptMissingError(err)) {
      try {
        const screen = await bridge.hcRead(selection.terminalAddress, 120);
        const text = String(screen?.text ?? '');
        if (text.trim().length > 0) {
          return {
            source: 'terminal-fallback',
            items: [{ type: 'text', text }],
            from: 0,
            earlier: false,
            fallbackReason: err instanceof Error ? err.message : String(err),
          };
        }
      } catch {
        // Fall through and surface the original session error with Retry
      }
    }
    throw err;
  }
}
