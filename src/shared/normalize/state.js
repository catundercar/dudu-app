// GENERATED from shared/normalize/state.js@e9560ba9fa7f — DO NOT EDIT DIRECTLY
// Defensive runtime normalization for Layer 0 `pm.py state` and `remote-states.json`.
// Note: contract tests assert strictly against raw Layer 0 golden fixtures; runtime callers
// use these helpers so missing/legacy fields never crash UI views.

export const CONTRACT_VERSION = 1;

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Compute clock skew (in ms) between a state payload's local-time `now` string
 * and its authoritative UTC epoch `server_now_ms`.
 *
 * @param {{ now?: unknown, server_now_ms?: unknown } | null | undefined} state
 * @returns {number}
 */
export function stateClockOffsetMs(state) {
  const srvMs = Number(state?.server_now_ms);
  const nowStr = typeof state?.now === 'string' ? state.now.trim() : '';
  if (nowStr && Number.isFinite(srvMs) && srvMs > 0) {
    const parsed = new Date(nowStr.replace(' ', 'T')).getTime();
    if (Number.isFinite(parsed)) return parsed - Math.floor(srvMs / 1000) * 1000;
  }
  return 0;
}

/**
 * Normalize `pm.worktrees` defensively to a string (contract guarantees a path string;
 * guards against legacy/corrupt non-string inputs).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeWorktreesPath(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const first = value.find(v => typeof v === 'string' && v.trim());
    return first || '';
  }
  return '';
}

export function normalizeOperations(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter(op => isPlainObject(op) && typeof op.operation_id === 'string' && op.operation_id &&
    typeof op.operation === 'string' && typeof op.state === 'string' && isPlainObject(op.target) &&
    typeof op.target.machine === 'string' && typeof op.target.project === 'string' &&
    Number.isInteger(op.result_version) && op.result_version >= (op.state === 'received' ? 0 : 1) && Number.isFinite(op.updated_at))
    .map(op => ({ ...op, summary: typeof op.summary === 'string' ? op.summary : '' }));
}

/**
 * Defensively normalize a single PM record from `pm.py state`.
 *
 * @param {unknown} raw
 * @returns {Record<string, any> | null}
 */
export function normalizePmRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const pm = /** @type {Record<string, any>} */ (raw);
  const folders = Array.isArray(pm.folders)
    ? pm.folders.filter(f => isPlainObject(f) && typeof f.path === 'string' && f.path.trim())
    : [];
  return {
    ...pm,
    operations: normalizeOperations(pm.operations),
    name: typeof pm.name === 'string' ? pm.name : '',
    project: typeof pm.project === 'string' ? pm.project : '',
    repo: typeof pm.repo === 'string' ? pm.repo : '',
    worktrees: normalizeWorktreesPath(pm.worktrees),
    folders,
    helpers: Array.isArray(pm.helpers) ? pm.helpers.filter(isPlainObject) : [],
    archived: pm.archived ?? null,
  };
}

/**
 * Defensively normalize a `pm.py state` payload (`dash_state`), guaranteeing
 * array fields (`pms`, `tasks`, `events`, `quick_sessions`) and a numeric `contract_version`.
 *
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
export function normalizeStatePayload(raw) {
  const src = isPlainObject(raw) ? /** @type {Record<string, any>} */ (raw) : {};
  const version = Number.isInteger(src.contract_version) && src.contract_version >= 1
    ? src.contract_version
    : CONTRACT_VERSION;
  const pms = Array.isArray(src.pms) ? src.pms.map(normalizePmRecord).filter(Boolean) : [];
  const tasks = Array.isArray(src.tasks) ? src.tasks.filter(isPlainObject) : [];
  const events = Array.isArray(src.events) ? src.events.filter(isPlainObject) : [];
  const quick_sessions = Array.isArray(src.quick_sessions) ? src.quick_sessions.filter(isPlainObject) : [];
  return {
    ...src,
    contract_version: version,
    lang: src.lang === 'zh' ? 'zh' : 'en',
    now: typeof src.now === 'string' ? src.now : '',
    server_now_ms: Number.isFinite(Number(src.server_now_ms)) ? Number(src.server_now_ms) : 0,
    pms,
    tasks,
    events,
    quick_sessions,
  };
}

/**
 * Parse `<ledger_home>/cache/remote-states.json` according to the Layer 0 contract:
 * `{ contract_version: 1, at, states: { <machine>: <state> } }`.
 *
 * Returns `null` on unreadable/invalid payloads so callers retain their last good snapshot.
 *
 * @param {string} text
 * @param {{
 *   nowMs?: number | null,
 *   maxAgeMs?: number | null,
 *   allowBareMap?: boolean,
 *   strictStateArrays?: boolean,
 *   requirePmsArray?: boolean,
 * }} [options]
 * @returns {Record<string, any> | null}
 */
export function parseRemoteStatesEnvelope(text, {
  nowMs = null,
  maxAgeMs = null,
  allowBareMap = true,
  strictStateArrays = false,
  requirePmsArray = true,
} = {}) {
  if (typeof text !== 'string') return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const hasEnvelope = Object.prototype.hasOwnProperty.call(parsed, 'states');
  if (!hasEnvelope && !allowBareMap) return null;

  if (hasEnvelope) {
    if ('contract_version' in parsed && (!Number.isInteger(parsed.contract_version) || parsed.contract_version < 1)) {
      return null;
    }
    if (nowMs !== null && maxAgeMs !== null) {
      if (!Number.isFinite(parsed.at) || parsed.at < 0 || parsed.at > nowMs || nowMs - parsed.at > maxAgeMs) {
        return null;
      }
    }
  }

  const states = hasEnvelope ? parsed.states : parsed;
  if (!isPlainObject(states)) return null;

  if (strictStateArrays) {
    const validAll = Object.values(states).every(state => isPlainObject(state) &&
      ['pms', 'tasks', 'events'].every(key => Array.isArray(state[key]) && state[key].every(isPlainObject)));
    return validAll ? states : null;
  }

  const entries = Object.entries(states).filter(([machine, state]) => {
    if (!machine || !isPlainObject(state)) return false;
    return requirePmsArray ? Array.isArray(state.pms) : true;
  });
  if (!hasEnvelope && Object.keys(parsed).length > 0 && entries.length === 0) return null;
  return Object.fromEntries(entries);
}
