// GENERATED from shared/domain/merge.js@0fd98d569f36 — DO NOT EDIT DIRECTLY
// Pure multi-machine state merge, project counts, project names, and relative time formatting.

import { foldReviews, disconnected } from './threads.js';

const AGE_UNITS = [
  [86400000, 'd', '天'],
  [3600000, 'h', '小时'],
  [60000, 'm', '分钟'],
];

/**
 * Human-friendly project display name (prefers `display_name` > `space_name` > `project` > stripped `name`).
 *
 * @param {Record<string, any> | null | undefined} pm
 * @returns {string}
 */
export function projectName(pm) {
  return String(pm?.display_name || pm?.space_name || pm?.project || '').trim()
    || String(pm?.sourceName ?? pm?.name ?? '').replace(/^pm-/, '');
}

/**
 * Relative age in the largest whole unit (`"<1m"`, `"5m"`, `"3h"`, `"2d"` / `"刚刚"`, `"5 分钟"`).
 *
 * @param {number} ms
 * @param {string} [lang='en']
 * @returns {string}
 */
export function age(ms, lang) {
  const unit = AGE_UNITS.find(([size]) => ms >= size);
  const zh = lang === 'zh';
  if (!unit) return zh ? '刚刚' : '<1m';
  return zh ? `${Math.floor(ms / unit[0])} ${unit[2]}` : `${Math.floor(ms / unit[0])}${unit[1]}`;
}

/**
 * Format an ISO-like date string `"2026-10-31..."` as `"10-31"`, passing other strings through.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function archivedDay(value) {
  const m = /^\d{4}-(\d{2}-\d{2})/.exec(String(value || ''));
  return m ? m[1] : String(value || '');
}

/**
 * Newest ledger event timestamp (UTC ms) for a PM, preferring `at_ms` and compensating
 * string `at` timestamps by `clockOffsetMs`. Returns `0` if none.
 *
 * @param {Array<Record<string, any>>} events
 * @param {string} pm
 * @param {number} [clockOffsetMs=0]
 * @returns {number}
 */
export function lastEventAt(events, pm, clockOffsetMs = 0) {
  let at = 0;
  for (const e of Array.isArray(events) ? events : []) {
    if (e?.pm !== pm) continue;
    const explicitMs = Number(e.at_ms);
    if (Number.isFinite(explicitMs) && explicitMs > 0) {
      if (explicitMs > at) at = explicitMs;
      continue;
    }
    if (typeof e.at !== 'string') continue;
    const ms = new Date(e.at.replace(' ', 'T')).getTime();
    if (Number.isFinite(ms)) {
      const utcMs = ms - (Number(clockOffsetMs) || 0);
      if (utcMs > at) at = utcMs;
    }
  }
  return at;
}

/**
 * Per-project counts: prefers authoritative `pm.counts` from `pm.py state`, falling back
 * to folded tasks for older peers.
 *
 * @param {Record<string, any> | null | undefined} pm
 * @param {Array<Record<string, any>>} tasks
 * @param {string} [today='']
 * @returns {{ working: number, waiting: number, review: number, proposed: number, merged_today: number }}
 */
export function projectCounts(pm, tasks, today = '') {
  const c = pm?.counts;
  if (c && typeof c === 'object') {
    return {
      working: Number(c.working) || 0,
      waiting: Number(c.waiting) || 0,
      review: Number(c.review) || 0,
      proposed: Number(c.proposed) || 0,
      merged_today: Number(c.merged_today) || 0,
    };
  }
  const mine = (Array.isArray(tasks) ? tasks : []).filter(t => (t?.pm || '') === (pm?.name || ''));
  const n = status => mine.filter(t => t.status === status).length;
  return {
    working: mine.filter(t => t.status === 'in_progress' && !disconnected(t)).length,
    waiting: mine.filter(t => t.status === 'blocked' && !t.answered).length,
    review: n('review'),
    proposed: n('proposed'),
    merged_today: mine.filter(t => t.status === 'merged' && today && String(t.updated || '').startsWith(today)).length,
  };
}

/**
 * Merge local `pm.py state` with remote machine snapshots (`{ [machine]: state }`),
 * namespacing remote PM/task/event IDs (`<machine>/<id>`) while preserving `sourceName`/`sourceId`
 * for live `hc` terminal matching and folding review threads onto their parent tasks.
 *
 * @param {Record<string, any> | null | undefined} local
 * @param {Record<string, Record<string, any> | null | undefined>} [remote={}]
 */
export function mergeStates(local, remote = {}) {
  const merged = { lang: local?.lang, pms: [], tasks: [], events: [] };
  const totals = { projects: 0, working: 0, waiting: 0, review: 0, proposed: 0, merged_today: 0, unclaimed_blocked: 0 };
  let hasCounts = false;
  for (const [machine, state] of [['', local], ...Object.entries(remote || {}).filter(([name]) => name)]) {
    if (!state || !['pms', 'tasks', 'events'].every(k => Array.isArray(state[k]))) continue;
    const key = value => (machine ? `${machine}/${value || ''}` : value || '');
    const tasks = foldReviews(state.tasks);
    const into = new Map(tasks.filter(t => t.review).map(t => [t.review.id, t.id]));
    const asReview = e => (!into.has(e.task)
      ? e
      : {
          ...e,
          status: '',
          review: e.status && e.status !== 'in_progress' ? 'reviewed' : 'review',
          text: String(e.text || '').replace(/^status=\w+;?\s*/, ''),
        });
    const c = state.counts;
    if (c && Number.isFinite(c.working) && Number.isFinite(c.waiting) && Number.isFinite(c.unclaimed_blocked)) {
      hasCounts = true;
      totals.projects += Number.isFinite(c.projects) ? c.projects : state.pms.filter(p => !p?.archived).length;
      totals.working += c.working;
      totals.waiting += c.waiting;
      totals.review += Number.isFinite(c.review) ? c.review : 0;
      totals.proposed += Number.isFinite(c.proposed) ? c.proposed : 0;
      totals.merged_today += Number.isFinite(c.merged_today) ? c.merged_today : 0;
      totals.unclaimed_blocked += c.unclaimed_blocked;
    } else {
      const activePms = state.pms.filter(p => !p?.archived);
      const allPmNames = new Set(state.pms.map(p => p?.name).filter(Boolean));
      totals.projects += activePms.length;
      for (const pm of activePms) {
        const pc = projectCounts(pm, tasks);
        totals.working += pc.working;
        totals.waiting += pc.waiting;
        totals.review += pc.review;
        totals.proposed += pc.proposed;
        totals.merged_today += pc.merged_today;
      }
      totals.unclaimed_blocked += tasks.filter(t => (!t?.pm || !allPmNames.has(t.pm)) && t.status === 'blocked' && !t.answered).length;
    }
    merged.pms.push(...state.pms.map(p => ({ ...p, machine, sourceName: p.name, name: key(p.name) })));
    merged.tasks.push(...tasks.map(t => ({
      ...t,
      machine,
      sourceId: t.id,
      sourcePm: t.pm,
      id: key(t.id),
      pm: key(t.pm),
    })));
    merged.events.push(...state.events.map(asReview).map(e => ({
      ...e,
      machine,
      key: key(e.key),
      pm: key(e.pm),
      task: e.task ? key(into.get(e.task) || e.task) : '',
    })));
  }
  if (hasCounts) merged.counts = totals;
  merged.events.sort((a, b) => (Date.parse((a.at || '').replace(' ', 'T')) || 0) -
    (Date.parse((b.at || '').replace(' ', 'T')) || 0));
  return merged;
}
