// GENERATED from shared/normalize/hc.js@62fa7b60d1e7 — DO NOT EDIT DIRECTLY
// External Herdr `hc ls --json` / `hc get --json` output normalization and safe helpers.
// Tolerates field omissions, string vs `{ state }` status forms, and POSIX/Windows paths.

/**
 * Strip an optional leading `hc:` prefix from a pane/terminal identifier.
 *
 * @param {string | null | undefined} paneOrTerminal
 * @returns {string}
 */
export function parsePaneAddress(paneOrTerminal) {
  const raw = String(paneOrTerminal ?? '').trim();
  if (!raw) return '';
  return raw.startsWith('hc:') ? raw.slice(3) : raw;
}

/**
 * Split a possibly remote terminal address (`"<machine>/<pane>"` or `"<pane>"`)
 * into `{ machine, pane }`.
 *
 * @param {string | null | undefined} address
 * @returns {{ machine: string, pane: string }}
 */
export function splitMachineAddress(address) {
  const clean = parsePaneAddress(address);
  if (!clean) return { machine: '', pane: '' };
  const slash = clean.indexOf('/');
  if (slash < 0) return { machine: '', pane: clean };
  return { machine: clean.slice(0, slash), pane: clean.slice(slash + 1) };
}

/**
 * Extract a plain status word from Herdr's `status` field, which may be a string
 * (`"working"`) or an object (`{ state: "working" }` / `{ status: "working" }`).
 *
 * @param {unknown} status
 * @returns {string}
 */
export function termStatusWord(status) {
  if (typeof status === 'string') return status.trim();
  if (status && typeof status === 'object') {
    const raw = /** @type {{ state?: unknown, status?: unknown }} */ (status);
    if (typeof raw.state === 'string') return raw.state.trim();
    if (typeof raw.status === 'string') return raw.status.trim();
  }
  return '';
}

/**
 * Normalize a single `hc` terminal record into a safe shape while preserving
 * all original properties. Returns `null` for non-object or address-less records.
 *
 * @param {unknown} raw
 * @returns {Record<string, any> | null}
 */
export function normalizeHcTerminal(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = /** @type {Record<string, any>} */ (raw);
  const address = parsePaneAddress(obj.address ?? obj.id ?? '');
  if (!address) return null;
  const labels = obj.labels && typeof obj.labels === 'object' && !Array.isArray(obj.labels)
    ? { ...obj.labels }
    : {};
  const statusWord = termStatusWord(obj.status);
  const state = typeof obj.state === 'string' && obj.state
    ? obj.state
    : (obj.alive === false ? 'exited' : 'live');
  return {
    ...obj,
    address,
    state,
    statusWord,
    labels,
    cwd: typeof obj.cwd === 'string' ? obj.cwd : '',
    parent: typeof obj.parent === 'string' ? parsePaneAddress(obj.parent) : '',
    program: obj.program && typeof obj.program === 'object' && !Array.isArray(obj.program) ? obj.program : null,
  };
}

/**
 * Normalize a list (or `{ terminals: [...] }` wrapper) returned by `hc ls --json`.
 *
 * @param {unknown} rawList
 * @returns {Array<Record<string, any>>}
 */
export function normalizeHcList(rawList) {
  const items = Array.isArray(rawList)
    ? rawList
    : (rawList && typeof rawList === 'object' && Array.isArray(/** @type {any} */ (rawList).terminals)
        ? /** @type {any} */ (rawList).terminals
        : []);
  const out = [];
  for (const item of items) {
    const norm = normalizeHcTerminal(item);
    if (norm) out.push(norm);
  }
  return out;
}
