// GENERATED from shared/domain/threads.js@d5d1a9816fe8 — DO NOT EDIT DIRECTLY
// Pure thread/task domain helpers: review folding (matching Layer 0 `readmodel.py`),
// offline/closed/review-working state, waiting counts, task numbers, log cleaning, and deps.

import { terminalFor } from './terminals.js';
import { termStatusWord } from '../normalize/hc.js';

export const CLOSED_STATUSES = Object.freeze(['merged', 'released', 'done', 'abandoned']);

const isOverStatus = status => CLOSED_STATUSES.includes(status);

/**
 * Fold review child tasks (`review_of`) onto the parent task they review so one piece of
 * work renders and counts as a single row, matching Layer 0 `pmlib.project.readmodel`
 * (`review_map` + `folded_status`):
 * - When multiple review threads target the same task, an open review takes precedence over
 *   a closed review, and an earlier (newer) entry takes precedence over a later (older) one.
 * - While the review is open:
 *   - If the review is `blocked` (and parent isn't itself `blocked`/`paused`), parent reads as
 *     `blocked` with `answered: Boolean(review.answered)`.
 *   - Else if the review is active (not closed/paused) and parent isn't `blocked`/`paused`,
 *     parent reads as `review`.
 * - An open review of a closed parent stays its own row so nothing goes missing.
 *
 * @param {Array<Record<string, any>>} [tasks]
 * @returns {Array<Record<string, any>>}
 */
export function foldReviews(tasks) {
  const list = (Array.isArray(tasks) ? tasks : []).filter(Boolean);
  if (!list.length) return [];

  const byId = new Map(list.map(t => [t.id, t]));
  const reviews = new Map();
  // Walk oldest -> newest (list is newest-first), matching Python `readmodel.review_map`:
  // an open review beats a closed review, and a newer review beats an older one of the same kind.
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const t = list[i];
    const target = typeof t.review_of === 'string' ? t.review_of : '';
    if (!target || target === t.id || !byId.has(target)) continue;
    const tClosed = isOverStatus(t.status);
    const targetClosed = isOverStatus(byId.get(target).status);
    if (!(tClosed || !targetClosed)) continue;
    const existing = reviews.get(target);
    if (existing && !isOverStatus(existing.status) && tClosed) continue;
    reviews.set(target, t);
  }

  if (!reviews.size) return list;

  const fold = (t, r) => {
    const quiet = isOverStatus(r.status) || r.status === 'paused' || t.status === 'blocked' || t.status === 'paused';
    if (quiet) return { ...t, review: r };
    if (r.status === 'blocked') {
      return { ...t, review: r, status: 'blocked', answered: Boolean(r.answered) };
    }
    return { ...t, review: r, status: 'review' };
  };

  return list
    .filter(t => !(t.review_of && reviews.get(t.review_of) === t))
    .map(t => (reviews.has(t.id) ? fold(t, reviews.get(t.id)) : t));
}

/**
 * A task in progress whose terminal is gone (`offline: true`) is disconnected rather than working.
 *
 * @param {Record<string, any> | null | undefined} task
 * @returns {boolean}
 */
export function disconnected(task) {
  return Boolean(task?.offline) && (task.status || 'in_progress') === 'in_progress';
}

/**
 * True when an offline task's terminal was closed intentionally (`closed` metadata matching `pane`).
 *
 * @param {Record<string, any> | null | undefined} task
 * @returns {boolean}
 */
export function isClosedTask(task) {
  if (!task?.offline || !task?.closed) return false;
  if (task.closed === true) return true;
  if (typeof task.closed === 'object' && !Array.isArray(task.closed)) {
    return !task.closed.pane || !task.pane || task.closed.pane === task.pane;
  }
  return false;
}

/**
 * True when a task in `review` has a live reviewer actively working right now.
 * Uses `termStatusWord` so both string (`"working"`) and object (`{ state: "working" }`)
 * `hc` status shapes are handled uniformly.
 *
 * @param {Record<string, any> | null | undefined} task
 * @param {Array<Record<string, any>>} [terms=[]]
 * @param {Array<Record<string, any>>} [live=[]]
 * @returns {boolean}
 */
export function reviewWorking(task, terms = [], live = []) {
  if (!task || typeof task !== 'object' || task.cleanup) return false;
  if (task.status !== 'review') return false;
  const r = task.review;
  if (!r || typeof r !== 'object' || !r.id) return false;
  if (r.status !== 'in_progress' || r.offline) return false;
  const rRow = {
    type: 'task',
    task: r.id,
    sourceId: r.sourceId ?? r.id,
    pane: r.pane,
    machine: r.machine ?? task.machine ?? '',
  };
  const rTerm = terminalFor(rRow, terms || []);
  if (rTerm) {
    const liveEntry = (live || []).find(a => a.address === rTerm.address);
    const status = termStatusWord(liveEntry?.status) || termStatusWord(rTerm.status);
    return status === 'working';
  }
  return r.worker === 'working';
}

/**
 * Count how many of a project's threads currently wait for the user:
 * prefers authoritative `pm.counts.waiting`, falling back to unanswered blocked tasks.
 *
 * @param {Record<string, any> | null | undefined} pm
 * @param {Array<Record<string, any>>} tasks
 * @returns {number}
 */
export function waitingCount(pm, tasks) {
  if (Number.isFinite(pm?.counts?.waiting)) return pm.counts.waiting;
  return (Array.isArray(tasks) ? tasks : []).filter(t => t?.pm === pm?.name && t.status === 'blocked' && !t.answered).length;
}

/**
 * Summarize lost PM/agent processes after a crash or restart.
 * Pass `{ compact: true }` for space-constrained project cards.
 *
 * @param {string} lang
 * @param {{ pm?: unknown, threads?: unknown[], restart?: boolean } | null | undefined} lost
 * @param {{ compact?: boolean }} [options]
 * @returns {string}
 */
export function lostSummary(lang, lost, { compact = false } = {}) {
  if (!lost || typeof lost !== 'object') return '';
  const hasPm = Boolean(lost.pm && typeof lost.pm === 'object');
  const n = Array.isArray(lost.threads) ? lost.threads.length : 0;
  if (!hasPm && !n) return '';
  const restart = Boolean(lost.restart);
  if (lang === 'zh') {
    const stoppedSuffix = compact ? '停了' : '停了，没在运行';
    if (hasPm && n) return restart ? `重启后 PM 和 ${n} 个 agent 没回来` : `PM 和 ${n} 个 agent ${stoppedSuffix}`;
    if (hasPm) return restart ? '重启后 PM 没回来' : `PM ${stoppedSuffix}`;
    return restart ? `重启后 ${n} 个 agent 没回来` : `${n} 个 agent ${stoppedSuffix}`;
  }
  const agentsWord = n === 1 ? '1 agent' : `${n} agents`;
  const restartSuffix = compact ? 'did not come back' : 'did not come back after restart';
  const stoppedSuffix = compact ? 'stopped' : 'stopped running';
  if (hasPm && n) return restart ? `PM and ${agentsWord} ${restartSuffix}` : `PM and ${agentsWord} ${stoppedSuffix}`;
  if (hasPm) return restart ? `PM ${restartSuffix}` : `PM ${stoppedSuffix}`;
  return restart ? `${agentsWord} ${restartSuffix}` : `${agentsWord} ${stoppedSuffix}`;
}

/**
 * Extract positive integer task number (`#42`) from a task object or raw number, or `null`.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
export function taskNumber(value) {
  const raw = value && typeof value === 'object' ? (/** @type {any} */ (value).number ?? /** @type {any} */ (value).num) : value;
  return Number.isInteger(raw) && raw > 0 ? raw : null;
}

/**
 * Format a task number as `"#42"`, or `""` when absent.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function formatTaskNumber(value) {
  const num = taskNumber(value);
  return num ? `#${num}` : '';
}

/**
 * Strip only a leading ledger `status=...[, commit=...]` prefix from a task log line,
 * preserving prose and returning the extracted commit hash separately.
 *
 * @param {string | null | undefined} latest
 * @returns {{ text: string, commit: string }}
 */
export function cleanTaskLog(latest) {
  const text = typeof latest === 'string' ? latest.trim() : '';
  const prefix = /^status\s*=\s*[\w-]+(?:\s*[,;，；]\s*commit\s*=\s*([^\s,;，；]+))?\s*(?:[,;，；]\s*|$)/.exec(text);
  return { text: prefix ? text.slice(prefix[0].length).trim() : text, commit: prefix?.[1] || '' };
}

/**
 * Resolve a task's prerequisite dependencies (`deps` / `depends_on`) against `allTasks`,
 * computing met/waiting/abandoned/missing states and dispatch readiness.
 *
 * @param {Record<string, any> | null | undefined} task
 * @param {Array<Record<string, any>>} [allTasks=[]]
 * @param {{ terms?: Array<Record<string, any>>, live?: Array<Record<string, any>> }} [options]
 */
export function taskDependencies(task, allTasks = [], { terms = [], live = [] } = {}) {
  const rawList = Array.isArray(task?.deps) && task.deps.length
    ? task.deps
    : (Array.isArray(task?.depends_on) ? task.depends_on.map(id => ({ id })) : []);
  if (!rawList.length) return null;
  const list = Array.isArray(allTasks) ? allTasks : [];
  const taskMachine = task?.machine || '';
  const findTarget = depId => {
    const namespaced = taskMachine ? `${taskMachine}/${depId}` : depId;
    return list.find(t => t && (t.id === depId || t.id === namespaced || t.task === depId || t.task === namespaced ||
      ((t.machine || '') === taskMachine && t.sourceId === depId))) || null;
  };
  const items = [];
  for (const raw of rawList) {
    const depId = typeof raw === 'string' ? raw.trim() : String(raw?.id || '').trim();
    if (!depId) continue;
    const entry = typeof raw === 'object' && raw ? raw : { id: depId };
    const target = findTarget(depId);
    const status = String(target?.status || entry.status || 'missing');
    let state;
    if (target) {
      if (['merged', 'done', 'released'].includes(status) || Boolean(target.landed)) state = 'met';
      else if (['abandoned', 'cancelled'].includes(status)) state = 'abandoned';
      else state = 'waiting';
    } else if (['met', 'waiting', 'abandoned', 'missing'].includes(entry.state)) {
      state = entry.state;
    } else if (['merged', 'done', 'released'].includes(status) || Boolean(entry.landed)) {
      state = 'met';
    } else if (['abandoned', 'cancelled'].includes(status)) {
      state = 'abandoned';
    } else if (entry.status && status !== 'missing') {
      state = 'waiting';
    } else {
      state = 'missing';
    }
    const isMet = state === 'met';
    const isBroken = state === 'abandoned' || state === 'missing';
    const isReview = !isMet && !isBroken && status === 'review';
    const isReviewWorking = isReview && target ? reviewWorking(target, terms, live) : false;
    const isBlocked = !isMet && !isBroken && status === 'blocked' && !target?.answered;
    const isWorking = !isMet && !isBroken && !target?.offline &&
      (status === 'in_progress' || (status === 'blocked' && Boolean(target?.answered)));
    const depNum = taskNumber(target) || taskNumber(entry);
    items.push({
      id: depId,
      ...(depNum ? { number: depNum } : {}),
      targetId: target?.id || (taskMachine ? `${taskMachine}/${depId}` : depId),
      sourceId: target?.sourceId || depId,
      pm: target?.pm || task?.pm || '',
      sourcePm: target?.sourcePm || task?.sourcePm || '',
      machine: target?.machine ?? taskMachine,
      title: String(target?.title || entry.title || depId),
      state,
      status,
      isMet,
      isBroken,
      isReview,
      isReviewWorking,
      isBlocked,
      isWorking,
      clickable: state !== 'missing',
    });
  }
  if (!items.length) return null;
  const metCount = items.filter(i => i.isMet).length;
  const total = items.length;
  const allMet = metCount === total;
  const ready = Boolean(task?.status === 'proposed' && allMet);
  return {
    hasDeps: true,
    showAsWaiting: task?.status === 'proposed',
    items,
    metCount,
    total,
    progress: `${metCount}/${total}`,
    allMet,
    ready,
    broken: items.some(i => i.isBroken),
  };
}
