// GENERATED from shared/domain/terminals.js@7b080a2442be — DO NOT EDIT DIRECTLY
// Pure terminal matching, focus planning, agent labels, and PM/worker context token helpers.

import { normalizeDirPath } from './paths.js';
import { parsePaneAddress } from '../normalize/hc.js';

/** Display names for built-in coding agent programs. */
export const AGENT_PROGRAM_NAMES = Object.freeze({
  claude: 'Claude Code',
  agy: 'agy',
  codex: 'Codex',
  pi: 'pi',
});

/**
 * Human-readable program label for a coding agent kind.
 *
 * @param {string | null | undefined} kind
 * @returns {string}
 */
export function agentProgramName(kind) {
  return AGENT_PROGRAM_NAMES[kind] || kind || '';
}

/**
 * True when a `shared('pm-project')` ref targets No Workspace / Quick Agents mode.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isQuickRef(value) {
  return Boolean(value && typeof value === 'object' && /** @type {any} */ (value).mode === 'quick');
}

/**
 * Live terminals on the row's machine (`''` means local, so no `machine/` prefix).
 *
 * @param {{ machine?: string } | null | undefined} row
 * @param {Array<Record<string, any>>} terms
 * @returns {Array<Record<string, any>>}
 */
export function liveTerminalsFor(row, terms) {
  const machine = row?.machine || '';
  return (Array.isArray(terms) ? terms : []).filter(t => t && t.state === 'live' &&
    (machine ? t.address?.startsWith(`${machine}/`) : !t.address?.includes('/')));
}

/**
 * Match a PM or task record to its live `hc` terminal, preferring explicit `pm`/`task`
 * labels over recorded pane addresses and isolating remote machine namespaces.
 *
 * @param {Record<string, any>} row
 * @param {Array<Record<string, any>>} terms
 * @returns {Record<string, any> | undefined}
 */
export function terminalFor(row, terms) {
  if (!row || typeof row !== 'object') return undefined;
  const machine = row.machine || '';
  const candidates = liveTerminalsFor(row, terms);
  const key = row.type === 'pm' ? 'pm' : 'task';
  const value = row.type === 'pm'
    ? row.project || (row.sourceName ?? row.name)?.replace(/^pm-/, '')
    : row.sourceId ?? row.task;
  // Prefer a labeled child over a recorded parent pane (tasks may share their PM's pane).
  const labeled = candidates.find(t => value && t.labels?.[key] === value);
  const pane = row.pane?.startsWith('hc:') ? parsePaneAddress(row.pane) : '';
  const address = machine ? `${machine}/${pane}` : pane;
  return labeled || (pane ? candidates.find(t => t.address === address &&
    // A task recorded on its PM's pane must not borrow that PM's live status.
    (row.type === 'pm' || (!t.labels?.pm && (!t.labels?.task || t.labels.task === value)))) : undefined);
}

/**
 * Resolve the navigation target terminal for a PM or task row.
 * Falls back to a live terminal in the PM's repo folder (preferring agent terminals) when
 * no exact PM terminal is live; `exact: false` signals navigation-only fallback.
 *
 * @param {Record<string, any>} row
 * @param {Array<Record<string, any>>} terms
 * @returns {{ terminal: Record<string, any> | undefined, exact: boolean }}
 */
export function terminalTargetFor(row, terms) {
  const exact = terminalFor(row, terms);
  if (exact) return { terminal: exact, exact: true };
  const repo = normalizeDirPath(row?.repo);
  const candidates = row?.type === 'pm' && repo
    ? liveTerminalsFor(row, terms).filter(t => t.address && normalizeDirPath(t.cwd) === repo)
    : [];
  candidates.sort((a, b) => Number(Boolean(b.program?.agent)) - Number(Boolean(a.program?.agent)) ||
    (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  return { terminal: candidates[0], exact: false };
}

/**
 * Determine how clicking a terminal focuses/peeks it in Herdr:
 * - If `address` has a pane (`paned`): focus it directly (`peek: ''`).
 * - Else walk up `parent` to the nearest paned ancestor (skipping other PM tabs),
 *   else fall back to the project's current PM pane (`home`), else `{ focus: '', peek: '' }`.
 *
 * @param {string} address
 * @param {Array<Record<string, any>>} terms
 * @param {Array<string>} paned
 * @param {string} [home='']
 * @returns {{ focus: string, peek: string }}
 */
export function focusPlan(address, terms, paned, home = '') {
  const none = { focus: '', peek: '' };
  if (!address) return none;
  const has = new Set((Array.isArray(paned) ? paned : []).filter(Boolean));
  if (has.has(address)) return { focus: address, peek: '' };
  const byAddress = new Map((Array.isArray(terms) ? terms : []).map(t => [t.address, t]));
  // Another PM terminal up the chain (`home` is the project's current PM) is passed over:
  // shown on its tab, the thread would invite talking to the wrong PM.
  const otherPm = t => Boolean(home && t?.labels?.pm && t.address !== home);
  const seen = new Set([address]);
  for (let up = byAddress.get(address)?.parent; up && !seen.has(up); up = byAddress.get(up)?.parent) {
    if (has.has(up) && !otherPm(byAddress.get(up))) return { focus: up, peek: address };
    seen.add(up);
  }
  return home && has.has(home) ? { focus: home, peek: address } : none;
}

// ---- Context Token Levels & Formatting --------------------------------------

/** Default PM auto-compaction threshold when an older peer omits `compact_tokens`. */
export const DEFAULT_COMPACT_TOKENS = 200_000;
export const DEFAULT_ROTATE_TOKENS = DEFAULT_COMPACT_TOKENS;

/**
 * @param {unknown} value
 * @returns {number}
 */
export function resolveCompactTokens(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 0 ? Math.floor(value) : 0;
  return DEFAULT_COMPACT_TOKENS;
}

export const resolveRotateTokens = resolveCompactTokens;

/**
 * Positive integer context token count, or `0` when absent/invalid.
 *
 * @param {unknown} value
 * @returns {number}
 */
export function contextTokens(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * Compact token label (`"123k"`, `"800"`), or `""` when absent/0.
 *
 * @param {unknown} tokens
 * @returns {string}
 */
export function contextShort(tokens) {
  const n = contextTokens(tokens);
  if (!n) return '';
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

/**
 * Context usage label (`"Context 123k"` / `"上下文 123k"`).
 * Canonical signature is `(tokens, lang = 'en')`; also accepts `(lang, tokens)`
 * for legacy mod callers where the first argument is a language string.
 *
 * @param {number | string | null | undefined} tokensOrLang
 * @param {string | number | null | undefined} [langOrTokens='en']
 * @returns {string}
 */
export function contextLabel(tokensOrLang, langOrTokens = 'en') {
  const swapped = typeof tokensOrLang === 'string';
  const tokens = swapped ? langOrTokens : tokensOrLang;
  const lang = swapped ? tokensOrLang : langOrTokens;
  const short = contextShort(tokens);
  if (!short) return '';
  return lang === 'zh' ? `上下文 ${short}` : `Context ${short}`;
}

/**
 * PM context usage level relative to `compactTokens` (`over` > limit, `near` > 80%).
 *
 * @param {unknown} tokens
 * @param {number} [compactTokens=DEFAULT_COMPACT_TOKENS]
 * @returns {'none' | 'normal' | 'near' | 'over'}
 */
export function pmContextLevel(tokens, compactTokens = DEFAULT_COMPACT_TOKENS) {
  const n = contextTokens(tokens);
  const limit = resolveCompactTokens(compactTokens);
  if (!n) return 'none';
  if (!limit) return 'normal';
  if (n > limit) return 'over';
  return n > Math.floor(limit * 0.8) ? 'near' : 'normal';
}

/**
 * Tooltip string for a PM's context usage relative to its compaction threshold.
 * Canonical signature is `(tokens, lang = 'en', compactTokens = DEFAULT_COMPACT_TOKENS)`;
 * also accepts `(lang, tokens, compactTokens)` when the first argument is a language string.
 *
 * @param {number | string | null | undefined} tokensOrLang
 * @param {string | number | null | undefined} [langOrTokens='en']
 * @param {number} [compactTokens=DEFAULT_COMPACT_TOKENS]
 * @returns {string}
 */
export function pmContextTip(tokensOrLang, langOrTokens = 'en', compactTokens = DEFAULT_COMPACT_TOKENS) {
  const swapped = typeof tokensOrLang === 'string';
  const tokens = swapped ? langOrTokens : tokensOrLang;
  const lang = swapped ? tokensOrLang : langOrTokens;
  const short = contextShort(tokens);
  if (!short) return '';
  const limit = resolveCompactTokens(compactTokens);
  const cap = contextShort(limit);
  const zh = lang === 'zh';
  if (!limit || !cap) return zh ? `上下文 ${short}` : `Context ${short}`;
  const level = pmContextLevel(tokens, limit);
  if (level === 'over') return zh ? `上下文 ${short} · 已超 ${cap} 压缩阈值` : `Context ${short} · over ${cap} compact threshold`;
  if (level === 'near') return zh ? `上下文 ${short} · 接近 ${cap} 压缩阈值` : `Context ${short} · approaching ${cap} compaction`;
  return zh ? `上下文 ${short}（压缩阈值 ${cap}）` : `Context ${short} (compact above ${cap})`;
}
