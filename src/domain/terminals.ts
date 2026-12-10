import type { HcTerminal, PmRecord, TaskRecord } from '../bridge/types';
import {
  THEME_NAMES as RAW_THEME_NAMES,
  THEME_PALETTES as RAW_THEME_PALETTES,
} from '../styles/themePalettes.js';
import {
  isDarkTheme as sharedIsDarkTheme,
  mixHex,
  relativeLuminance,
  solidText as sharedSolidText,
  tonalSurfaces as sharedTonalSurfaces,
  withAlpha,
} from '../shared/tokens/surfaces.js';
import {
  getStatusMeta as sharedGetStatusMeta,
  resolveStatusColor as sharedResolveStatusColor,
  STATUS_KEYS as SHARED_STATUS_KEYS,
  STATUS_META as SHARED_STATUS_META,
} from '../shared/tokens/status.js';
import {
  FONT_SIZE,
  LINE_HEIGHT,
  MOTION,
  RADIUS,
  SPACE,
  TOOLTIP_SCALE,
} from '../shared/tokens/scales.js';
import {
  normalizeHcList,
  normalizeHcTerminal,
  parsePaneAddress,
  splitMachineAddress,
  termStatusWord,
} from '../shared/normalize/hc.js';
import { folderName, isSubpath, normalizeDirPath } from '../shared/domain/paths.js';
import {
  AGENT_PROGRAM_NAMES,
  agentProgramName,
  contextLabel as sharedContextLabel,
  contextShort as sharedContextShort,
  contextTokens as sharedContextTokens,
  DEFAULT_COMPACT_TOKENS,
  DEFAULT_ROTATE_TOKENS,
  focusPlan as sharedFocusPlan,
  isQuickRef,
  liveTerminalsFor as sharedLiveTerminalsFor,
  pmContextLevel as sharedPmContextLevel,
  pmContextTip as sharedPmContextTip,
  resolveCompactTokens as sharedResolveCompactTokens,
  resolveRotateTokens as sharedResolveRotateTokens,
  terminalFor as sharedTerminalFor,
} from '../shared/domain/terminals.js';
import { formatTaskNumber, taskNumber } from '../shared/domain/threads.js';
import type {
  ContextLevel,
  FocusPlan,
  StatusKey,
  StatusMeta,
  ThemeInput,
  TonalSurfaces,
} from '../shared/types/index.d.ts';
import { type Lang, normalizeLang, t } from './i18n';

export type { ContextLevel, FocusPlan, StatusKey, StatusMeta, ThemeInput, TonalSurfaces };

export {
  AGENT_PROGRAM_NAMES,
  agentProgramName,
  DEFAULT_COMPACT_TOKENS,
  DEFAULT_ROTATE_TOKENS,
  FONT_SIZE,
  folderName,
  formatTaskNumber,
  isQuickRef,
  isSubpath,
  LINE_HEIGHT,
  mixHex,
  MOTION,
  normalizeDirPath,
  normalizeHcList,
  normalizeHcTerminal,
  parsePaneAddress,
  RADIUS,
  relativeLuminance,
  SPACE,
  splitMachineAddress,
  taskNumber,
  termStatusWord,
  TOOLTIP_SCALE,
  withAlpha,
};

export const STATUS_KEYS: readonly StatusKey[] = SHARED_STATUS_KEYS as readonly StatusKey[];
export const STATUS_META: Readonly<Record<StatusKey, StatusMeta>> = SHARED_STATUS_META as Readonly<
  Record<StatusKey, StatusMeta>
>;

export function getStatusMeta(status?: string | null): StatusMeta {
  return sharedGetStatusMeta(status) as StatusMeta;
}

export function resolveStatusColor(status?: string | null, theme?: ThemeInput | null): string {
  return sharedResolveStatusColor(status, theme as Record<string, string> | null | undefined);
}

export function tonalSurfaces(theme?: ThemeInput | null): TonalSurfaces {
  return sharedTonalSurfaces(theme ?? {}) as TonalSurfaces;
}

export type ThemeName = 'graphite' | 'ink' | 'moss' | 'paper';

export const THEME_NAMES: readonly ThemeName[] = RAW_THEME_NAMES as readonly ThemeName[];

export interface ThemeTokens {
  name: ThemeName;
  canvas: string;
  chrome: string;
  background: string;
  surface: string;
  raised: string;
  border: string;
  foreground: string;
  muted: string;
  dim: string;
  accent: string;
  accentFg: string;
  solid: string;
  solidFg: string;
  working: string;
  blocked: string;
  done: string;
  ansi1: string;
  ansi2: string;
  ansi3: string;
  ansi4: string;
  ansi5: string;
  ansi6: string;
}

export const THEME_PALETTES: Record<ThemeName, ThemeTokens> = RAW_THEME_PALETTES as Record<
  ThemeName,
  ThemeTokens
>;

export function isDarkTheme(theme: ThemeName | Pick<ThemeTokens, 'foreground' | 'background'>): boolean {
  return sharedIsDarkTheme(theme);
}

export function solidText(
  fill: string,
  theme: Pick<ThemeTokens, 'foreground' | 'background' | 'surface' | 'accentFg'>,
): string {
  return sharedSolidText(fill, theme);
}

export function pmColor(name?: string | null): 'ansi1' | 'ansi2' | 'ansi3' | 'ansi4' | 'ansi5' | 'ansi6' {
  const palette = ['ansi4', 'ansi5', 'ansi6', 'ansi3', 'ansi2', 'ansi1'] as const;
  let hash = 0;
  for (const ch of String(name ?? '')) {
    hash = (Math.imul(hash, 31) + (ch.codePointAt(0) ?? 0)) >>> 0;
  }
  return palette[hash % palette.length];
}

export type TerminalLookupRecord =
  | PmRecord
  | TaskRecord
  | {
      type?: 'pm' | 'task';
      name?: string;
      project?: string;
      repo?: string;
      id?: string;
      task?: string;
      pane?: string;
      terminal?: string;
      machine?: string;
      sourceName?: string;
      sourceId?: string;
    };

function inferRecordKind(record: TerminalLookupRecord): 'pm' | 'task' {
  if ('type' in record && (record.type === 'pm' || record.type === 'task')) {
    return record.type;
  }
  if ('repo' in record && typeof record.repo === 'string') {
    return 'pm';
  }
  return 'task';
}

export function liveTerminalsFor(
  row: { machine?: string } | null | undefined,
  terminals: HcTerminal[],
): HcTerminal[] {
  return sharedLiveTerminalsFor(row, terminals as unknown as Array<Record<string, unknown>>) as unknown as HcTerminal[];
}

export function focusPlan(
  address: string,
  terminals: HcTerminal[],
  paned: string[],
  home: string = '',
): FocusPlan {
  return sharedFocusPlan(address, terminals as unknown as Array<Record<string, unknown>>, paned, home);
}

/**
 * Matches a PM or Task record to its live `hc` terminal, preferring explicit `pm` / `task`
 * labels over recorded `pane` / `terminal` addresses and isolating remote machine namespaces.
 */
export function terminalFor(
  record: TerminalLookupRecord | null | undefined,
  terminals: HcTerminal[],
  machine?: string,
): HcTerminal | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const resolvedMachine = (machine !== undefined ? machine : String(record.machine ?? '')).trim();
  const kind = inferRecordKind(record);
  const rec = record as Record<string, unknown>;
  let rawPane = parsePaneAddress(String((rec.terminal || rec.pane) ?? ''));
  if (resolvedMachine && rawPane.startsWith(`${resolvedMachine}/`)) {
    rawPane = rawPane.slice(resolvedMachine.length + 1);
  }
  const normalizedRow = {
    ...rec,
    type: kind,
    machine: resolvedMachine,
    ...(kind === 'task' ? { sourceId: rec.sourceId ?? rec.task ?? rec.id } : {}),
    pane: rawPane ? `hc:${rawPane}` : '',
  };
  return sharedTerminalFor(
    normalizedRow,
    terminals as unknown as Array<Record<string, unknown>>,
  ) as HcTerminal | undefined;
}

const KNOWN_AGENT_KINDS = new Set(['claude', 'codex', 'gemini', 'agy', 'pi']);
const SHELL_PROGRAM_NAMES = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'nu',
  'pwsh',
  'powershell',
  'cmd',
]);
const AGENT_RUNTIME_WRAPPERS = new Set(['node', 'bun', 'deno', 'python', 'python3', 'env']);
const UNHEALTHY_TURN_STATES = new Set(['starting', 'blocked', 'error', 'failed', 'stalled']);

function isKnownAgentToken(raw?: string | null): boolean {
  const norm = normalizeSessionKind(raw);
  if (!norm) return false;
  if (KNOWN_AGENT_KINDS.has(norm)) return true;
  return /^(claude|codex|gemini|agy|pi)\b/.test(norm);
}

function isPlainShellToken(raw?: string | null): boolean {
  const trimmed = String(raw ?? '').trim().replace(/^-+/, '');
  if (!trimmed) return false;
  return SHELL_PROGRAM_NAMES.has(normalizeSessionKind(trimmed));
}

function isAgentForeground(term?: HcTerminal | null): boolean {
  const fg = term?.foreground;
  if (!fg) return false;
  if (isKnownAgentToken(fg.name)) return true;
  const argv = Array.isArray(fg.argv) ? fg.argv : [];
  if (argv.length === 0) return false;
  if (isKnownAgentToken(argv[0])) return true;
  const launcher = normalizeSessionKind(argv[0]);
  if (AGENT_RUNTIME_WRAPPERS.has(launcher)) {
    for (let i = 1; i < argv.length; i += 1) {
      const arg = String(argv[i] ?? '').trim();
      if (!arg || arg.startsWith('-')) continue;
      return isKnownAgentToken(arg);
    }
  }
  return false;
}

function isBareShellForeground(term?: HcTerminal | null): boolean {
  const fg = term?.foreground;
  if (!fg || isAgentForeground(term)) return false;
  const argv0 = Array.isArray(fg.argv) ? fg.argv[0] : undefined;
  return isPlainShellToken(fg.name) || isPlainShellToken(argv0);
}

function isAgentTerminal(term: HcTerminal): boolean {
  if (term.status?.app) return true;
  const prog = (term as unknown as { program?: { agent?: boolean } }).program;
  if (prog?.agent) return true;
  return isAgentForeground(term);
}

/**
 * Resolves either an exact terminal match or (for PMs) a fallback terminal whose `cwd`
 * equals the project's `repo` on the same machine.
 */
export function terminalTargetFor(
  record: TerminalLookupRecord | null | undefined,
  terminals: HcTerminal[],
  machine?: string,
): { terminal: HcTerminal | undefined; exact: boolean } {
  const exact = terminalFor(record, terminals, machine);
  if (exact) return { terminal: exact, exact: true };
  if (!record || typeof record !== 'object') return { terminal: undefined, exact: false };

  const kind = inferRecordKind(record);
  const repo = normalizeDirPath((record as { repo?: string }).repo);
  if (kind !== 'pm' || !repo) return { terminal: undefined, exact: false };

  const resolvedMachine = (machine !== undefined ? machine : String(record.machine ?? '')).trim();
  const candidates = liveTerminalsFor({ machine: resolvedMachine }, terminals).filter(
    (term) => Boolean(term.address) && normalizeDirPath(term.cwd) === repo,
  );
  candidates.sort(
    (a, b) =>
      Number(isAgentTerminal(b)) - Number(isAgentTerminal(a)) ||
      (a.address < b.address ? -1 : a.address > b.address ? 1 : 0),
  );
  return { terminal: candidates[0], exact: false };
}

export type LiveStatus = 'blocked' | 'done' | 'working' | 'idle' | 'offline' | 'unknown';

export const STATUS_RANK: Record<LiveStatus, number> = {
  blocked: 5,
  done: 4,
  working: 3,
  idle: 2,
  unknown: 1,
  offline: 0,
};

export function terminalRawStatus(terminal?: HcTerminal | null): { state: string; msg: string } {
  if (!terminal) return { state: '', msg: '' };
  const state = termStatusWord(terminal.status);
  const rawStatus = terminal.status as unknown;
  if (typeof rawStatus === 'string') {
    const repMsg = String((terminal as unknown as { report?: { msg?: string } }).report?.msg ?? '');
    return { state, msg: repMsg };
  }
  if (rawStatus && typeof rawStatus === 'object') {
    const st = rawStatus as { msg?: string };
    return { state, msg: String(st.msg ?? '') };
  }
  return { state, msg: '' };
}

/**
 * Safely normalizes an agent/session `kind` string that may contain a full launch command,
 * CLI flags, or an executable path (e.g. `'agy --flag --model foo'`, `'/usr/local/bin/agy --flag'`,
 * `'"/opt/My Tools/claude" --flag'`, `'C:\\Tools\\codex.exe --flag'`).
 *
 * Takes the first command token, extracts the executable basename, lowercases it, strips trailing
 * `.exe`/`.cmd`/`.bat`, and maps known aliases (`antigravity` -> `agy`, `claude-code`/`claude_code`
 * -> `claude`, `openai-codex` -> `codex`, `pi` -> `pi`). Non-empty unknown inputs remain non-empty
 * so downstream callers fail closed.
 */
export function normalizeSessionKind(raw?: string | null): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';

  let firstToken = '';
  const firstChar = trimmed[0];
  if (firstChar === '"' || firstChar === "'") {
    const end = trimmed.indexOf(firstChar, 1);
    if (end !== -1) {
      firstToken = trimmed.slice(1, end).trim();
    } else {
      firstToken = trimmed.slice(1).trim().split(/\s+/)[0] || '';
    }
    if (!firstToken) return trimmed.toLowerCase();
  } else {
    firstToken = trimmed.split(/\s+/)[0] || '';
    if (!firstToken) return '';
  }

  const sepIdx = Math.max(firstToken.lastIndexOf('/'), firstToken.lastIndexOf('\\'));
  const rawBase = sepIdx !== -1 ? firstToken.slice(sepIdx + 1) : firstToken;
  const base = rawBase.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
  if (!base) return firstToken.toLowerCase();

  if (base === 'agy' || base === 'antigravity') return 'agy';
  if (base === 'claude' || base === 'claude-code' || base === 'claude_code') return 'claude';
  if (base === 'codex' || base === 'openai-codex') return 'codex';
  if (base === 'pi') return 'pi';
  return base;
}

/** Older hosts report the PM agent in `agent` and the active model only in the foreground command. */
export function pmSessionModel(pm: PmRecord, term?: HcTerminal) {
  const rawKind = String(pm.kind || pm.agent || term?.status?.app || term?.labels?.agent || term?.foreground?.name || 'claude');
  const kind = normalizeSessionKind(rawKind) || 'claude';
  const argv = term?.foreground?.argv ?? [];
  const program = normalizeSessionKind(argv[0] ?? '');
  let model = pm.model || '';
  if (!model && program === kind) {
    const end = argv.indexOf('--');
    const flags = end === -1 ? argv : argv.slice(0, end);
    const index = flags.findIndex(flag => flag === '-m' || flag === '--model');
    if (index !== -1) model = flags[index + 1] || '';
  }
  return { kind, model };
}

export function terminalLiveStatus(terminal?: HcTerminal | null): LiveStatus {
  if (!terminal || terminal.state !== 'live') return 'offline';
  const { state, msg } = terminalRawStatus(terminal);
  if (state === 'working' && /\bshells?\s+still\s+running\b/i.test(msg)) {
    return 'idle';
  }
  if (state === 'error' || state === 'blocked') return 'blocked';
  if (state === 'working') return 'working';
  if (state === 'done') return 'done';
  if (state === 'idle') return 'idle';
  return 'unknown';
}

const OFFLINE_PM_STATUSES = new Set([
  'offline',
  'stopped',
  'exited',
  'dead',
  'finished',
  'disconnected',
]);

export function isOfflinePmStatus(status?: string | null): boolean {
  return OFFLINE_PM_STATUSES.has(String(status ?? '').trim().toLowerCase());
}

function pmTurnPhase(pm?: PmRecord | null): string {
  const turn = pm?.turn as { phase?: unknown } | undefined;
  const turn2 = (pm?.turn2 as { turn?: { phase?: unknown } } | undefined)?.turn;
  return String(turn?.phase ?? turn2?.phase ?? '').trim().toLowerCase();
}

function isPmSupervised(pm?: PmRecord | null): boolean {
  if (!pm) return false;
  const turn2 = pm.turn2 as { supervised?: unknown } | undefined;
  if (typeof turn2?.supervised === 'boolean') return turn2.supervised;
  return pm.supervised === true;
}

/**
 * True when a live PM terminal without explicit hc status (e.g. a shell-hosted `zsh -> claude` PM)
 * has an active agent/supervisor (not an exited terminal or bare shell) and reports `turn.phase === 'idle'`.
 */
function pmTurnIdleReady(pmTerminal?: HcTerminal | null, pm?: PmRecord | null): boolean {
  if (!pmTerminal || pmTerminal.state !== 'live' || !pm) return false;
  if (pmTurnPhase(pm) !== 'idle') return false;
  const turn = pm.turn as { phase?: unknown; health?: unknown } | undefined;
  const turn2 = (pm.turn2 as { turn?: { phase?: unknown; health?: unknown } } | undefined)?.turn;
  const states = [turn?.phase, turn?.health, turn2?.phase, turn2?.health].map((s) =>
    String(s ?? '').trim().toLowerCase(),
  );
  if (states.some((s) => s && UNHEALTHY_TURN_STATES.has(s))) return false;
  if (isBareShellForeground(pmTerminal)) return false;
  return isAgentTerminal(pmTerminal) || isPmSupervised(pm);
}

export function pmRecoveryState(pm: PmRecord, term?: HcTerminal) {
  const turn2 = (pm.turn2 as { turn?: { phase?: string; health?: string } } | undefined)?.turn;
  const turn = pm.turn as { phase?: string; health?: string } | undefined;
  const liveState = term?.state === 'live' ? terminalRawStatus(term).state : '';
  const rawPmStatus = String(pm.status ?? '').trim().toLowerCase();
  if (liveState === 'blocked' || liveState === 'error') return 'blocked';
  if (['idle', 'working', 'done'].includes(liveState)) return null;
  const states = [turn?.phase, turn?.health, turn2?.phase, turn2?.health, rawPmStatus, liveState];
  if (states.includes('starting')) return 'starting';
  if (term?.state === 'finished' || (isOfflinePmStatus(rawPmStatus) && term?.state !== 'live')) return 'offline';
  if (states.some(s => s && ['blocked', 'error', 'failed', 'stalled'].includes(s))) return 'blocked';
  if (term?.state === 'live' && !liveState) {
    if (pmTurnWorking(term, pm)) return null;
    if (!isOfflinePmStatus(rawPmStatus) && pmTurnIdleReady(term, pm)) return null;
    if (!rawPmStatus || isOfflinePmStatus(rawPmStatus)) return 'starting';
  }
  return null;
}

export function pmTurnWorking(pmTerminal?: HcTerminal | null, pm?: PmRecord | null): boolean {
  const { state, msg } = terminalRawStatus(pmTerminal);
  const turn = (pm?.turn ?? (pm?.turn2 as { turn?: unknown } | undefined)?.turn) as
    | { phase?: string; bg_shells?: number | { count?: number } }
    | undefined;
  const bgShellCount =
    typeof turn?.bg_shells === 'number'
      ? turn.bg_shells
      : Number(turn?.bg_shells?.count ?? (pm?.turn2 as { bg_shells?: { count?: number } } | undefined)?.bg_shells?.count ?? 0);

  if (state === 'working') {
    if (/\bshells?\s+still\s+running\b/i.test(msg)) return false;
    if (turn?.phase === 'idle' && bgShellCount > 0) return false;
    return true;
  }
  if (pmTerminal?.address && !state && turn?.phase) {
    return turn.phase === 'working' || turn.phase === 'stalled' || turn.phase === 'generating' || turn.phase === 'tool';
  }
  return false;
}

/**
 * Computes the effective live status of a PM coordinator from its matched live terminal,
 * turn metadata (ignoring background-shell-only `working` states), and project tasks.
 */
export function pmLiveStatus(
  pm: PmRecord | null | undefined,
  terminals: HcTerminal[] = [],
  tasks: TaskRecord[] = [],
): LiveStatus {
  if (!pm) return 'offline';
  const exactTerm = terminalFor({ ...pm, type: 'pm' }, terminals, pm.machine);
  if (exactTerm) {
    const live = terminalLiveStatus(exactTerm);
    if (live === 'working' && !pmTurnWorking(exactTerm, pm)) {
      return 'idle';
    }
    if (live === 'unknown') {
      if (pmTurnWorking(exactTerm, pm)) {
        return 'working';
      }
      const rawPm = String(pm.status ?? '').trim().toLowerCase();
      if (rawPm === 'error' || rawPm === 'blocked') return 'blocked';
      if (rawPm === 'working') return 'working';
      if (rawPm === 'done') return 'done';
      if (rawPm === 'idle') return 'idle';
      if (!isOfflinePmStatus(rawPm) && pmTurnIdleReady(exactTerm, pm)) {
        return 'idle';
      }
    }
    return live;
  }

  const pmName = pm.name;
  const hasWaitingTask =
    (Number(pm.waiting) || 0) > 0 ||
    (Array.isArray(tasks) && tasks.some((tk) => tk.pm === pmName && tk.status === 'blocked' && !tk.answered));

  const rawPane = parsePaneAddress(String(pm.terminal || pm.pane || ''));
  const pmMachine = String(pm.machine ?? '').trim();
  const qualifiedPane =
    rawPane && pmMachine && !rawPane.startsWith(`${pmMachine}/`)
      ? `${pmMachine}/${rawPane}`
      : rawPane;
  if (qualifiedPane && Array.isArray(terminals)) {
    const deadExact = terminals.find((t) => t && t.address === qualifiedPane && t.state !== 'live');
    if (deadExact) {
      return hasWaitingTask ? 'blocked' : 'offline';
    }
  }

  const raw = String(pm.status ?? '').trim().toLowerCase();
  if (raw === 'error' || raw === 'blocked') return 'blocked';
  if (raw === 'working') return 'working';
  if (raw === 'done') return 'done';
  if (isOfflinePmStatus(raw)) return hasWaitingTask ? 'blocked' : 'offline';
  if (raw === 'idle') return 'idle';
  return terminals.length > 0 ? 'offline' : 'idle';
}

export type PmDialogKind =
  | 'permission'
  | 'trust'
  | 'question'
  | 'hook_review'
  | 'update'
  | 'auth'
  | 'quota'
  | 'api_error'
  | 'draft'
  | 'unknown';

export function isNonDialogPmErrorKind(kind?: PmDialogKind | null): boolean {
  return kind === 'api_error' || kind === 'quota';
}

export interface PmDialogQuickAction {
  id: string;
  labelKey: string;
  label?: string;
  action: 'send_keys' | 'interrupt' | 'open_terminal';
  keys?: string;
  primary?: boolean;
}

export interface PmDialogClassification {
  kind: PmDialogKind;
  labelKey: string;
  excerpt: string;
  quickActions: PmDialogQuickAction[];
}

const SCREEN_ENV_ANCHOR_TOKEN_RE = /#env_[0-9a-f]{8,}_[0-9a-f]{6,}(?![0-9a-z_])/gi;
const SCREEN_ENV_ANCHOR_LINE_RE =
  /^\s*(?:[│┃║]\s*)?(?:[❯›>]\s*)?#env_[0-9a-f]{8,}_[0-9a-f]{6,}(?![0-9a-z_])\s*(?:[│┃║]\s*)?$/i;

function stripEnvTokensInTerminalLine(line: string): string {
  if (!/#env_/i.test(line)) return line;
  SCREEN_ENV_ANCHOR_TOKEN_RE.lastIndex = 0;
  let out = '';
  let pos = 0;
  let match: RegExpExecArray | null;
  while ((match = SCREEN_ENV_ANCHOR_TOKEN_RE.exec(line)) !== null) {
    let before = line.slice(pos, match.index);
    const afterChar = line[match.index + match[0].length] ?? '';
    if (/[ \t]$/.test(before) && (afterChar === ' ' || afterChar === '\t' || afterChar === '')) {
      before = before.slice(0, -1);
    }
    out += before;
    pos = match.index + match[0].length;
  }
  out += line.slice(pos);
  return out.replace(/[ \t]+$/, '');
}

/**
 * Strips internal `#env_<8+hex>_<6+hex>` anchor lines and inline tokens from terminal
 * screen previews so delivery envelope IDs never leak into banner previews or excerpts.
 */
export function stripTerminalEnvAnchors(text: string): string {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!normalized || !/#env_/i.test(normalized)) return normalized;
  const kept: string[] = [];
  for (const line of normalized.split('\n')) {
    if (SCREEN_ENV_ANCHOR_LINE_RE.test(line)) {
      continue;
    }
    if (/#env_/i.test(line)) {
      const cleaned = stripEnvTokensInTerminalLine(line);
      if (!cleaned.replace(/[│┃║❯›>\s]/g, '')) {
        continue;
      }
      kept.push(cleaned);
    } else {
      kept.push(line);
    }
  }
  return kept.join('\n');
}

const BOX_BORDER_RE = /^(?:[\s─━═│┃║╭╮╰╯┌┐└┘├┤┬┴┼]+|[\s_-]{4,})$/;
const PM_QUOTA_RE =
  /(rate.?limit|quota.?exceeded|insufficient_quota|usage.?limit|hit your limit|too many requests|\b429\b|credits? exhausted|out of credits|billing limit|overloaded_error|capacity exceeded|配额|限流)/i;
const PM_AUTH_RE =
  /(not logged in|please log ?in|authentication failed|invalid api key|unauthorized|\b401\b|token expired|sign in to continue|login required|未登录|鉴权失败)/i;
const PM_HOOK_RE =
  /(hook[s]?\s+needs?\s+review|review\s+hook|new mcp server|use this mcp server|approve mcp)/i;
const PM_QUESTION_RE =
  /(AskUserQuestion|request_user_input|ask_question|chat about this|submit answers|\bchoose 1-\d+|\bquestion\s+\d+\s*\/\s*\d+\s*:|\benter\s+(?:to\s+)?select\b[\s\S]{0,160}(?:↑\/↓|navigate|tab|esc|type something|write-in|arrow)|(?:↑\/↓|navigate)[\s\S]{0,140}(?:enter\s+(?:to\s+)?(?:select|confirm|submit)|esc\s+skip))/i;
const PM_PERM_RE =
  /(\bdo you want to (?:proceed|run|allow|execute|create|edit|delete|remove|apply)\b|\b(?:allow|approve)\s+(?:this\s+)?(?:command|tool|bash|edit|write|once)\b|\b(?:run|execute)\s+(?:this\s+)?(?:command|bash|shell)\b|\bpermission\s+required\b|\brequires?\s+(?:your\s+)?(?:approval|permission)\b)/i;
const PM_TRUST_RE =
  /(trust this folder|do you trust the files|trust the contents of this directory|quick safety check)/i;
const PM_UPDATE_RE =
  /(update available|new version available|upgrade now|skip until next version|update now)/i;
const PM_API_ERROR_LINE_RE =
  /^(?:(?:[⚠✖✗✕❌⎿]\s*|::\s*)*(?:api|http|request|model|upstream|stream)\s+error(?:\s*\([^)]*\))?\s*[:\-]?|(?:[⚠✖✗✕❌⎿]\s*|::\s*|(?:error|fatal)\s*[:\-]\s*)*(?:the response stopped arriving|stream\s+(?:error|interrupted|closed|idle\s+timeout|disconnected)|upstream\s+(?:error|timeout|unavailable)|service\s+unavailable|internal\s+server\s+error|bad\s+gateway|gateway\s+timeout|(?:(?:api|server|model)\s+(?:is\s+)?(?:currently\s+)?)?overloaded(?:_error)?\b|request\s+timed\s+out|network\s+error|connection\s+(?:error|reset|refused|lost)|(?:http|status(?:\s+code)?|error)\s*:?\s*5(?:00|02|03|04|29)\b))/i;
const PM_API_ERROR_MSG_RE =
  /(?:\b(?:api_error|non[_-]?dialog[_ ]?error)\b|(?:^|[\s:⚠✖✗✕❌⎿])(?:api|http|request|model|upstream|stream)\s+error\b|the response stopped arriving|stream\s+(?:error|interrupted|closed|idle\s+timeout|disconnected)|upstream\s+(?:error|timeout|unavailable)|service\s+unavailable|internal\s+server\s+error|bad\s+gateway|gateway\s+timeout|\boverloaded(?:_error)?\b|request\s+timed\s+out|network\s+error|connection\s+(?:error|reset|refused|lost)|\b(?:http|status(?:\s+code)?|error)\s*:?\s*5(?:00|02|03|04|29)\b)/i;
const PM_IDLE_COMPOSER_LINE_RE =
  /^(?:[❯›>](?:\s+(?:try\s+"[^"]*"|ask\s+anything\b.*|type\s+a\s+message\b.*))?|(?:\?\s+for\s+shortcuts|shift\+tab\b.*|esc\s+to\s+interrupt\b.*|ctrl\+[a-z]\b.*|bypass\s+permissions\b.*|auto-accept\b.*))$/i;
const PM_DIALOG_CUE_RE =
  /(?:\(y\/n\)|\[y\/n\]|yes\/no|\benter\s+(?:to\s+)?(?:select|confirm|submit)\b|\besc\s+(?:to\s+)?(?:cancel|skip)\b|\bchoose\s+1-\d+)/i;
const PM_ASSISTANT_BULLET_RE = /^[●•]\s+/;
const PM_USER_PROMPT_WITH_TEXT_RE = /^[❯›>]\s+\S/;
const PM_NUMBERED_CHOICE_RE = /^[❯>*•\s]*[1-9][.)]\s+\S/;

function extractApiErrorExcerpt(tailLines: string[]): string | null {
  let end = tailLines.length;
  while (end > 0 && PM_IDLE_COMPOSER_LINE_RE.test(tailLines[end - 1])) {
    end -= 1;
  }
  if (end <= 0) return null;

  for (let idx = end - 1; idx >= 0; idx -= 1) {
    const line = tailLines[idx];
    if (PM_API_ERROR_LINE_RE.test(line)) {
      const parts = [line];
      for (let j = idx + 1; j < Math.min(end, idx + 4); j += 1) {
        const next = tailLines[j];
        if (
          PM_ASSISTANT_BULLET_RE.test(next) ||
          PM_USER_PROMPT_WITH_TEXT_RE.test(next) ||
          PM_IDLE_COMPOSER_LINE_RE.test(next) ||
          PM_API_ERROR_LINE_RE.test(next) ||
          PM_DIALOG_CUE_RE.test(next) ||
          PM_NUMBERED_CHOICE_RE.test(next)
        ) {
          break;
        }
        parts.push(next);
      }
      return parts.join(' ').trim().slice(0, 180);
    }
    if (
      PM_DIALOG_CUE_RE.test(line) ||
      PM_ASSISTANT_BULLET_RE.test(line) ||
      PM_USER_PROMPT_WITH_TEXT_RE.test(line) ||
      PM_NUMBERED_CHOICE_RE.test(line)
    ) {
      return null;
    }
  }
  return null;
}

function extractNumberedOptions(lines: string[]): PmDialogQuickAction[] {
  const opts: PmDialogQuickAction[] = [];
  for (const line of lines) {
    const clean = line.replace(/^[❯>*•\s]+/, '').trim();
    const m = /^([1-9])[.)]\s+(.{1,60})$/.exec(clean);
    if (!m) continue;
    const num = m[1];
    const label = m[2].trim();
    opts.push({
      id: `opt-${num}`,
      labelKey: num === '1' ? 'dialogApprove' : 'dialogDismiss',
      label: `${num}. ${label}`,
      action: 'send_keys',
      keys: `${num}\r`,
      primary: num === '1',
    });
    if (opts.length >= 3) break;
  }
  return opts;
}

function buildQuickActionsForKind(kind: PmDialogKind, tailLines: string[]): PmDialogQuickAction[] {
  const numbered = extractNumberedOptions(tailLines);
  const openTerm: PmDialogQuickAction = {
    id: 'open-terminal',
    labelKey: 'dialogOpenTerminal',
    action: 'open_terminal',
  };

  if (kind === 'permission' || kind === 'trust' || kind === 'hook_review') {
    if (numbered.length > 0) {
      return [...numbered, openTerm];
    }
    return [
      { id: 'approve', labelKey: 'dialogApprove', action: 'send_keys', keys: '\r', primary: true },
      { id: 'dismiss', labelKey: 'dialogDismiss', action: 'send_keys', keys: '\u001b' },
      openTerm,
    ];
  }

  if (kind === 'update') {
    return [
      { id: 'skip-update', labelKey: 'dialogSkipUpdate', action: 'send_keys', keys: '\u001b', primary: true },
      openTerm,
    ];
  }

  if (kind === 'question') {
    return numbered.length > 0 ? [...numbered, openTerm] : [openTerm];
  }

  if (kind === 'auth' || kind === 'quota' || kind === 'api_error' || kind === 'draft') {
    return [{ ...openTerm, primary: true }];
  }

  return [
    { ...openTerm, primary: true },
    { id: 'interrupt', labelKey: 'dialogInterrupt', action: 'interrupt' },
  ];
}

/**
 * Inspects a PM's live terminal status and bottom screen lines (`hc read`) to detect
 * interactive CLI prompts (permission, folder trust, auth, quota, update, question, draft)
 * vs non-dialog API errors, and extract quick recovery actions.
 */
export function classifyPmDialog(
  pmTerminal: HcTerminal | string | null | undefined,
  screenText: string = '',
  sendError: string = '',
): PmDialogClassification | null {
  // Support both `(pmTerminal, screenText, sendError)` and legacy `(screenText, sendError, liveStatus)`
  let term: HcTerminal | null = null;
  let screen = screenText;
  let err = sendError;
  let explicitLiveStatus = '';

  if (typeof pmTerminal === 'string') {
    screen = pmTerminal;
    err = screenText;
    explicitLiveStatus = sendError;
  } else if (pmTerminal && typeof pmTerminal === 'object') {
    term = pmTerminal;
  }

  const rawTerm = terminalRawStatus(term);
  const liveState = explicitLiveStatus || rawTerm.state;
  const termKind = String(term?.status?.kind ?? '').trim().toLowerCase();
  const combinedErr = stripTerminalEnvAnchors(`${err}\n${rawTerm.msg}`).trim();

  const sanitizedScreen = stripTerminalEnvAnchors(String(screen || ''));
  const lines = sanitizedScreen
    .split('\n')
    .map((l) => l.replace(/│|┃|║/g, ' ').trim())
    .filter((l) => l && !BOX_BORDER_RE.test(l));
  const tailLines = lines.slice(-18);
  const tail = tailLines.join('\n');
  const excerpt = tailLines.slice(-4).join(' · ').slice(0, 180);
  const fallbackErrExcerpt = stripTerminalEnvAnchors(rawTerm.msg || err).trim().slice(0, 180);

  const finish = (
    kind: PmDialogKind,
    labelKey: string,
    customExcerpt?: string,
  ): PmDialogClassification => ({
    kind,
    labelKey,
    excerpt: customExcerpt ?? (isNonDialogPmErrorKind(kind) ? excerpt || fallbackErrExcerpt : excerpt),
    quickActions: buildQuickActionsForKind(kind, tailLines),
  });

  if (termKind === 'permission' || /\bis blocked\s*\(\s*permission\s*\)/i.test(combinedErr)) {
    return finish('permission', 'pmBlockedPermission');
  }
  if (termKind === 'question' || /\bis blocked\s*\(\s*question\s*\)/i.test(combinedErr)) {
    return finish('question', 'pmBlockedQuestion');
  }
  if (termKind === 'auth' || /\bis blocked\s*\(\s*auth\s*\)/i.test(combinedErr)) {
    return finish('auth', 'pmBlockedAuth');
  }
  if (termKind === 'quota' || /\bis blocked\s*\(\s*quota\s*\)/i.test(combinedErr)) {
    return finish('quota', 'pmBlockedQuota');
  }
  if (
    termKind === 'api_error' ||
    termKind === 'non_dialog_error' ||
    /\b(?:api_error|non[_-]?dialog[_ ]?error)\b/i.test(combinedErr)
  ) {
    const apiErrExcerpt = extractApiErrorExcerpt(tailLines);
    return finish('api_error', 'pmBlockedApiError', apiErrExcerpt ?? (excerpt || fallbackErrExcerpt));
  }
  if (/\bunsent draft\b|\bhas a draft\b|\bwaiting for\b.*\bdraft\b/i.test(combinedErr)) {
    return finish('draft', 'pmBlockedDraft');
  }

  // Check active interactive confirmation dialogs before non-dialog error heuristics
  // so a real prompt below an older error line always remains actionable.
  if (tail) {
    if (PM_HOOK_RE.test(tail)) return finish('hook_review', 'pmBlockedHook');
    if (PM_QUESTION_RE.test(tail)) return finish('question', 'pmBlockedQuestion');
    if (PM_PERM_RE.test(tail)) return finish('permission', 'pmBlockedPermission');
    if (PM_TRUST_RE.test(tail)) return finish('trust', 'pmBlockedTrust');
    if (PM_UPDATE_RE.test(tail)) return finish('update', 'pmBlockedUpdate');
    if (PM_QUOTA_RE.test(tail)) return finish('quota', 'pmBlockedQuota');
    if (PM_AUTH_RE.test(tail)) return finish('auth', 'pmBlockedAuth');
    const apiErrExcerpt = extractApiErrorExcerpt(tailLines);
    if (apiErrExcerpt) {
      return finish('api_error', 'pmBlockedApiError', apiErrExcerpt);
    }
  }

  if (PM_QUOTA_RE.test(combinedErr)) {
    return finish('quota', 'pmBlockedQuota');
  }
  if (PM_AUTH_RE.test(combinedErr)) {
    return finish('auth', 'pmBlockedAuth');
  }
  if (PM_API_ERROR_MSG_RE.test(combinedErr)) {
    return finish('api_error', 'pmBlockedApiError', excerpt || fallbackErrExcerpt);
  }

  // Never misclassify an hc `error` state (with no detected interactive prompt) as an interactive dialog.
  if (liveState === 'error' || termKind === 'error') {
    return finish('api_error', 'pmBlockedApiError', excerpt || fallbackErrExcerpt);
  }

  if (liveState === 'blocked' || /\bis blocked\b/i.test(combinedErr)) {
    return finish('unknown', 'pmBlockedUnknown');
  }

  return null;
}

export function pmBlockedBannerText(
  lang: Lang | string,
  dialog: PmDialogClassification | null | undefined,
  queuedCount: number = 0,
): string {
  if (dialog?.labelKey) {
    const base = t(lang, dialog.labelKey);
    return queuedCount > 0 ? `${base} · ${t(lang, 'queuedSummary', queuedCount)}` : base;
  }
  return queuedCount > 0 ? t(lang, 'pmQueuedOnly', queuedCount) : '';
}

// ---- Context Token Levels & Formatting --------------------------------------

export function resolveCompactTokens(value?: number | null): number {
  return sharedResolveCompactTokens(value);
}

export function resolveRotateTokens(value?: number | null): number {
  return sharedResolveRotateTokens(value);
}

export function contextTokens(value?: number | null): number {
  return sharedContextTokens(value);
}

export function contextShort(tokens?: number | null): string {
  return sharedContextShort(tokens);
}

export function contextLabel(
  tokensOrLang: number | Lang | string | null | undefined,
  langOrTokens: Lang | string | number | null | undefined = 'en',
): string {
  const swapped = typeof tokensOrLang === 'string';
  const tokens = swapped ? (langOrTokens as number | null | undefined) : (tokensOrLang as number | null | undefined);
  const lang = normalizeLang(swapped ? tokensOrLang : (langOrTokens as string | undefined));
  return sharedContextLabel(tokens, lang);
}

export function pmContextLevel(
  tokens?: number | null,
  compactTokens: number | null = DEFAULT_COMPACT_TOKENS,
): ContextLevel {
  return sharedPmContextLevel(tokens, compactTokens ?? DEFAULT_COMPACT_TOKENS) as ContextLevel;
}

export function pmContextTip(
  tokensOrLang: number | Lang | string | null | undefined,
  langOrTokens: Lang | string | number | null | undefined = 'en',
  compactTokens: number | null = DEFAULT_COMPACT_TOKENS,
): string {
  const swapped = typeof tokensOrLang === 'string';
  const tokens = swapped ? (langOrTokens as number | null | undefined) : (tokensOrLang as number | null | undefined);
  const lang = normalizeLang(swapped ? tokensOrLang : (langOrTokens as string | undefined));
  return sharedPmContextTip(tokens, lang, compactTokens ?? DEFAULT_COMPACT_TOKENS);
}

// ---- Engine / Worker Model & Effort Labels ----------------------------------

const cap = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');

export function modelName(id?: string | null): string {
  const raw = String(id ?? '').trim().replace(/\[.*\]$/, '');
  if (!raw) return '';
  const m = raw
    .toLowerCase()
    .match(/(?:^|[./])(?:claude-)?(opus|sonnet|haiku|fable)((?:-\d{1,2})*)(?:-\d{8})?(?:-v\d+(?::\d+)?)?$/);
  if (!m) return cap(raw);
  return cap(m[1]) + (m[2] ? ` ${m[2].slice(1).split('-').join('.')}` : '');
}

export interface EngineSpec {
  profile?: string;
  kind?: string;
  model?: string;
  effort?: string;
  advisor?: string;
  escalated?: number;
}

export function taskEngine(task?: TaskRecord | Record<string, unknown> | null): EngineSpec | null {
  if (!task || typeof task !== 'object') return null;
  const rec = task as Record<string, unknown>;
  const candidates = [rec.engine, rec.worker];
  const found = candidates.find((x) => x && typeof x === 'object' && !Array.isArray(x)) as EngineSpec | undefined;
  if (!found) return null;
  return (['profile', 'kind', 'model', 'effort', 'advisor'] as const).some((k) => Boolean(found[k])) ? found : null;
}

export function engineLabel(task?: TaskRecord | Record<string, unknown> | null): string | null {
  const e = taskEngine(task);
  if (!e) return null;
  const kind = normalizeSessionKind(e.kind) || 'claude';
  const name = kind === 'claude' ? modelName(e.model) || 'Claude' : cap(kind);
  const effortPart = e.effort ? `·${e.effort}` : '';
  const advisorPart = e.advisor ? `+${modelName(e.advisor).split(' ')[0]}` : '';
  return `${name}${effortPart}${advisorPart}`;
}

const EFFORT_SHORT: Record<string, string> = {
  xhigh: 'xhigh',
  'extra-high': 'xhigh',
  extra_high: 'xhigh',
  max: 'max',
  high: 'high',
  medium: 'med',
  med: 'med',
  low: 'low',
  minimal: 'min',
  min: 'min',
};

const EFFORT_SUFFIX_RE = /[-_](xhigh|extra-high|extra_high|max|high|medium|med|low|minimal|min)$/i;
const GENERIC_PROFILES = new Set(['light', 'standard', 'hard', 'deep']);

export function formatAgentModelEffort(
  source?: TaskRecord | EngineSpec | Record<string, unknown> | null,
  fallbackKind: string = '',
): { model: string; effort: string; label: string } {
  if (!source || typeof source !== 'object') return { model: '', effort: '', label: '' };
  const rec = source as Record<string, unknown>;
  const isDirect =
    !('engine' in rec) &&
    !('worker' in rec) &&
    (['profile', 'kind', 'model', 'effort', 'advisor'] as const).some((k) => Boolean(rec[k]));
  const e = (isDirect ? source : taskEngine(rec)) as EngineSpec | null;
  const kind = normalizeSessionKind(e?.kind || fallbackKind || '');
  const profile = String(e?.profile || '').trim();
  const rawModel = String(e?.model || '').trim().replace(/\[.*\]$/, '');

  const normEffort = (raw?: string) => {
    const s = String(raw || '').trim().toLowerCase();
    if (!s || s === 'default') return '';
    return EFFORT_SHORT[s] || s;
  };
  const stripSuffix = (raw: string) => {
    const m = EFFORT_SUFFIX_RE.exec(raw);
    if (!m) return { base: raw, effort: '' };
    return { base: raw.slice(0, m.index), effort: normEffort(m[1]) };
  };

  let effort = normEffort(e?.effort);
  let baseModel = rawModel;
  const fromModel = stripSuffix(rawModel);
  if (fromModel.effort) {
    baseModel = fromModel.base;
    if (!effort) effort = fromModel.effort;
  }
  const fromProfile = stripSuffix(profile);
  if (!effort && fromProfile.effort) effort = fromProfile.effort;

  const shortModel = (raw: string): string => {
    const cleaned = raw.trim().replace(/^[^/]+\//, '').replace(/^(?:us|eu|global)\.[a-z0-9_-]+\./i, '');
    if (!cleaned) return '';
    const low = cleaned.toLowerCase();
    const claude = low.match(/^(?:claude-)?(opus|sonnet|haiku|fable)(?:-\d{1,2})*(?:-\d{8})?(?:-v\d+(?::\d+)?)?$/);
    if (claude) return cap(claude[1]);
    const gemini = low.match(/^gemini(?:-[\d.]+)?-(pro|flash(?:-lite)?|ultra)$/);
    if (gemini) return `Gemini ${cap(gemini[1])}`;
    const gpt = low.match(/^gpt-([a-z0-9.-]+)$/);
    if (gpt) return `GPT-${gpt[1]}`;
    return cap(cleaned);
  };

  let model = shortModel(baseModel);
  if (!model && fromProfile.base && !GENERIC_PROFILES.has(fromProfile.base.toLowerCase())) {
    model = shortModel(fromProfile.base);
  }
  if (!model && kind) model = cap(kind);
  if (!model && profile) model = cap(profile);
  if (!model) return { model: '', effort: '', label: '' };
  return { model, effort, label: effort ? `${model}·${effort}` : model };
}

export interface EngineChipView {
  label: string;
  name: string;
  advisor: string;
  escalated: boolean;
  up: boolean;
  tip: string;
}

export function engineChip(
  taskOrLang: TaskRecord | Lang | string | null | undefined,
  langOrTask?: Lang | string | TaskRecord | null,
): EngineChipView | null {
  const swapped = typeof taskOrLang === 'string';
  const task = (swapped ? langOrTask : taskOrLang) as TaskRecord | null | undefined;
  const lang = normalizeLang(swapped ? taskOrLang : (langOrTask as string | undefined));
  const e = taskEngine(task);
  if (!e || !task) return null;

  const plain: EngineSpec = { ...e, advisor: '' };
  const fullLabel = engineLabel({ engine: { ...plain, effort: e.effort || t(lang, 'effortDefault') } }) || '';
  const shortName = engineLabel({ engine: { ...plain, effort: '' } }) || '';
  const escalations = Array.isArray((task as Record<string, unknown>).escalations)
    ? ((task as Record<string, unknown>).escalations as Array<{ from?: string; to?: string; why?: string }>)
    : [];
  const escalatedCount = escalations.length || Math.max(0, Number(e.escalated ?? (task as Record<string, unknown>).escalated) || 0);
  const up = escalatedCount > 0;

  const tipLines: string[] = [];
  if (e.profile) tipLines.push(t(lang, 'engineProfile', e.profile));
  for (const x of escalations) {
    if (x && (x.from || x.to)) {
      tipLines.push(t(lang, 'engineEscalated', x.from || '?', x.to || '?', x.why || ''));
    }
  }
  if (!escalations.length && up) {
    tipLines.push(t(lang, 'engineEscalatedTimes', escalatedCount));
  }
  const rounds = Number((task as Record<string, unknown>).rounds);
  if (Number.isInteger(rounds) && rounds > 0) {
    tipLines.push(t(lang, 'engineRounds', rounds));
  }

  return {
    label: fullLabel,
    name: shortName,
    advisor: e.advisor ? modelName(e.advisor).split(' ')[0] : '',
    escalated: up,
    up,
    tip: tipLines.join('\n') || fullLabel,
  };
}

function tryParseHcErrorJson(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed || !trimmed.includes('{')) return null;

  const candidates: string[] = [];
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed);
  }
  // Check individual lines (e.g. warning line followed by hc JSON error line)
  for (const line of trimmed.split(/\r?\n/)) {
    const tLine = line.trim();
    if (tLine.startsWith('{') && tLine.endsWith('}') && !candidates.includes(tLine)) {
      candidates.push(tLine);
    }
  }
  // Check embedded JSON suffix (e.g. `Error: {"error":{...}}`)
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const slice = trimmed.slice(firstBrace, lastBrace + 1);
    if (!candidates.includes(slice)) {
      candidates.push(slice);
    }
  }

  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      const nestedErr = rec.error;
      if (nestedErr && typeof nestedErr === 'object' && !Array.isArray(nestedErr)) {
        const errObj = nestedErr as Record<string, unknown>;
        const msg = typeof errObj.message === 'string' ? errObj.message.trim() : '';
        const hint = typeof errObj.hint === 'string' ? errObj.hint.trim() : '';
        if (msg) {
          return hint && !msg.includes(hint) ? `${msg} (${hint})` : msg;
        }
        if (hint) {
          return hint;
        }
        const kind = typeof errObj.kind === 'string' ? errObj.kind.trim() : '';
        if (kind) {
          return kind;
        }
      }
      const flatMsg = typeof rec.message === 'string' ? rec.message.trim() : '';
      const flatHint = typeof rec.hint === 'string' ? rec.hint.trim() : '';
      if (flatMsg) {
        return flatHint && !flatMsg.includes(flatHint) ? `${flatMsg} (${flatHint})` : flatMsg;
      }
      if (typeof nestedErr === 'string' && nestedErr.trim()) {
        return nestedErr.trim();
      }
    } catch {
      /* not valid JSON */
    }
  }
  return null;
}

/**
 * Extracts a human-readable message from `hc` CLI structured JSON errors
 * (`{"error":{"kind":"...","message":"...","hint":"..."}}`), Tauri command rejections,
 * `CommandResult` objects, or plain error strings.
 */
export function formatHcErrorMessage(raw: unknown, fallback = ''): string {
  let text = '';
  if (raw instanceof Error) {
    text = raw.message || '';
  } else if (typeof raw === 'string') {
    text = raw;
  } else if (raw && typeof raw === 'object') {
    const rec = raw as {
      stderr?: unknown;
      stdout?: unknown;
      message?: unknown;
      error?: unknown;
      hint?: unknown;
      code?: unknown;
    };
    if (rec.error && typeof rec.error === 'object') {
      const parsed = tryParseHcErrorJson(JSON.stringify(rec));
      if (parsed) return parsed;
    }
    const stderr = typeof rec.stderr === 'string' ? rec.stderr.trim() : '';
    const stdout = typeof rec.stdout === 'string' ? rec.stdout.trim() : '';
    const msg = typeof rec.message === 'string' ? rec.message.trim() : '';
    const errStr = typeof rec.error === 'string' ? rec.error.trim() : '';
    text = stderr || stdout || msg || errStr;
    if (!text && rec.code !== undefined && rec.code !== null) {
      text = `exit ${String(rec.code)}`;
    }
  } else if (raw != null) {
    text = String(raw);
  }

  const trimmed = text.trim();
  if (!trimmed) return fallback;
  return tryParseHcErrorJson(trimmed) ?? trimmed;
}
