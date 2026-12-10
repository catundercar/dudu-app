// GENERATED from shared/types/index.d.ts@2e10c5f8ef01 — DO NOT EDIT DIRECTLY
// TypeScript ambient & module declarations for `dudu/shared/` (Layer 1).
// Pure declaration file — no TypeScript build toolchain in `dudu`; consumed by `dudu-app` TS type-checker.

export interface ThemeInput {
  foreground?: string;
  background?: string;
  surface?: string;
  raised?: string;
  accent?: string;
  accent_foreground?: string;
  accentFg?: string;
  border?: string;
  muted?: string;
  dim?: string;
  working?: string;
  blocked?: string;
  done?: string;
  ansi1?: string;
  ansi2?: string;
  ansi3?: string;
  ansi4?: string;
  ansi5?: string;
  ansi6?: string;
}

export interface TonalSurfaces {
  dark: boolean;
  well: string;
  tabBar: string;
  pod: string;
  podWell: string;
  card: string;
  chip: string;
  chipHover: string;
  chipOpen: string;
  chipOpenBorder: string;
  segActive: string;
  softChip: string;
  softChipHover: string;
  pillMuted: string;
  hairline: string;
  borderSubtle: string;
  hover: string;
  selected: string;
  tonalGroupBg: string;
  tonalCardBg: string;
}

export type StatusKey =
  | 'working'
  | 'blocked'
  | 'review'
  | 'done'
  | 'paused'
  | 'proposed'
  | 'archived'
  | 'offline';

export interface StatusMeta {
  readonly key: StatusKey;
  readonly colorRole: 'working' | 'blocked' | 'accent' | 'done' | 'muted' | 'dim';
  readonly fallbackRole: string;
  readonly bgAlpha: { readonly dark: number; readonly light: number };
  readonly borderAlpha: { readonly dark: number; readonly light: number };
  readonly dot: 'solid' | 'ring' | 'hollow' | 'check' | 'pause' | 'dash';
  readonly pulse: boolean;
  readonly icon: string;
  readonly labelKey: string;
  readonly labels: { readonly en: string; readonly zh: string };
}

export type ContextLevel = 'none' | 'normal' | 'near' | 'over';
export type StepAnchor = 'work' | 'review' | 'merge' | 'custom';
export type StepState = 'todo' | 'doing' | 'done';

export interface FocusPlan {
  focus: string;
  peek: string;
}

export interface CleanTaskLogResult {
  text: string;
  commit: string;
}

export interface ProjectCounts {
  working: number;
  waiting: number;
  review: number;
  proposed: number;
  merged_today: number;
}

// ---- tokens/surfaces.js ----
export declare function withAlpha(color: string, opacity: number): string;
export declare function relativeLuminance(color: string): number;
export declare function isDarkTheme(theme: string | ThemeInput): boolean;
export declare function mixHex(baseColor: string, targetColor: string, ratio: number): string;
export declare function solidText(fill: string, theme: ThemeInput): string;
export declare function tonalSurfaces(theme?: ThemeInput | null): TonalSurfaces;

// ---- tokens/status.js ----
export declare const STATUS_KEYS: readonly StatusKey[];
export declare const STATUS_META: Readonly<Record<StatusKey, StatusMeta>>;
export declare function getStatusMeta(status?: string | null): StatusMeta;
export declare function resolveStatusColor(status?: string | null, theme?: ThemeInput | null): string;

// ---- tokens/scales.js ----
export declare const RADIUS: Readonly<Record<'xs' | 'sm' | 'md' | 'lg' | 'xl' | 'card' | 'modal' | 'pill', number>>;
export declare const SPACE: Readonly<Record<'xxs' | 'xs' | 'sm' | 'md' | 'lg' | 'xl' | 'xxl' | 'xxxl', number>>;
export declare const FONT_SIZE: Readonly<Record<'xxs' | 'xs' | 'sm' | 'md' | 'base' | 'lg' | 'xl' | 'title', number>>;
export declare const LINE_HEIGHT: Readonly<Record<'tight' | 'compact' | 'normal' | 'relaxed' | 'loose', number>>;
export declare const MOTION: Readonly<Record<'fastMs' | 'normalMs' | 'slowMs' | 'spinMs' | 'packetSpeedPx' | 'packetStepPx', number>>;
export declare const TOOLTIP_SCALE: Readonly<Record<'maxWidth' | 'minWidth' | 'maxLines' | 'fontSize' | 'lineHeight' | 'padX' | 'padY' | 'margin' | 'gap', number>>;

// ---- normalize/hc.js ----
export declare function parsePaneAddress(paneOrTerminal?: string | null): string;
export declare function splitMachineAddress(address?: string | null): { machine: string; pane: string };
export declare function termStatusWord(status: unknown): string;
export declare function normalizeHcTerminal(raw: unknown): Record<string, unknown> | null;
export declare function normalizeHcList(rawList: unknown): Array<Record<string, unknown>>;

// ---- normalize/state.js ----
export declare const CONTRACT_VERSION: number;
export declare function stateClockOffsetMs(state?: { now?: unknown; server_now_ms?: unknown } | null): number;
export declare function normalizeWorktreesPath(value: unknown): string;
export interface ProjectOperation {
  operation_id: string;
  operation: string;
  target: { machine: string; project: string };
  state: string;
  result_version: number;
  updated_at: number;
  summary: string;
  receipt_published?: boolean;
  cancel_requested?: boolean;
}
export declare function normalizeOperations(raw: unknown): ProjectOperation[];
export declare function normalizePmRecord(raw: unknown): Record<string, unknown> | null;
export declare function normalizeStatePayload(raw: unknown): Record<string, unknown>;
export declare function parseRemoteStatesEnvelope(
  text: string,
  options?: {
    nowMs?: number | null;
    maxAgeMs?: number | null;
    allowBareMap?: boolean;
    strictStateArrays?: boolean;
    requirePmsArray?: boolean;
  },
): Record<string, Record<string, unknown>> | null;

// ---- domain/paths.js ----
export declare function normalizeDirPath(path?: string | null): string;
export declare function folderName(path?: string | null): string;
export declare function isSubpath(path?: string | null, root?: string | null): boolean;

// ---- domain/terminals.js ----
export declare const AGENT_PROGRAM_NAMES: Readonly<Record<string, string>>;
export declare function agentProgramName(kind?: string | null): string;
export declare function isQuickRef(value: unknown): boolean;
export declare function liveTerminalsFor(row: Record<string, unknown> | null | undefined, terms: Array<Record<string, unknown>>): Array<Record<string, unknown>>;
export declare function terminalFor(row: Record<string, unknown>, terms: Array<Record<string, unknown>>): Record<string, unknown> | undefined;
export declare function terminalTargetFor(row: Record<string, unknown>, terms: Array<Record<string, unknown>>): { terminal: Record<string, unknown> | undefined; exact: boolean };
export declare function focusPlan(address: string, terms: Array<Record<string, unknown>>, paned: string[], home?: string): FocusPlan;
export declare const DEFAULT_COMPACT_TOKENS: number;
export declare const DEFAULT_ROTATE_TOKENS: number;
export declare function resolveCompactTokens(value: unknown): number;
export declare const resolveRotateTokens: typeof resolveCompactTokens;
export declare function contextTokens(value: unknown): number;
export declare function contextShort(tokens: unknown): string;
export declare function contextLabel(tokensOrLang: number | string | null | undefined, langOrTokens?: string | number | null): string;
export declare function pmContextLevel(tokens: unknown, compactTokens?: number): ContextLevel;
export declare function pmContextTip(tokensOrLang: number | string | null | undefined, langOrTokens?: string | number | null, compactTokens?: number): string;

// ---- domain/threads.js ----
export declare const CLOSED_STATUSES: readonly string[];
export declare function foldReviews<T extends Record<string, unknown>>(tasks?: Array<T | null | undefined>): Array<T & { review?: T }>;
export declare function disconnected(task?: Record<string, unknown> | null): boolean;
export declare function isClosedTask(task?: Record<string, unknown> | null): boolean;
export declare function reviewWorking(task?: Record<string, unknown> | null, terms?: Array<Record<string, unknown>>, live?: Array<Record<string, unknown>>): boolean;
export declare function waitingCount(pm: Record<string, unknown> | null | undefined, tasks: Array<Record<string, unknown>>): number;
export declare function lostSummary(lang: string, lost: { pm?: unknown; threads?: unknown[]; restart?: boolean } | null | undefined, options?: { compact?: boolean }): string;
export declare function taskNumber(value: unknown): number | null;
export declare function formatTaskNumber(value: unknown): string;
export declare function cleanTaskLog(latest?: string | null): CleanTaskLogResult;
export declare function taskDependencies(task: Record<string, unknown> | null | undefined, allTasks?: Array<Record<string, unknown>>, options?: { terms?: Array<Record<string, unknown>>; live?: Array<Record<string, unknown>> }): Record<string, unknown> | null;

// ---- domain/steps.js ----
export declare const STEP_LABEL_UNITS: number;
export declare const PLAN_STRINGS: { en: Record<string, unknown>; zh: Record<string, unknown> };
export declare function planWord(lang: string, key: string, ...args: unknown[]): string;
export declare function inferStepAnchor(text?: string | null): StepAnchor;
export declare function parsePlanItems(raw: unknown): Array<Record<string, unknown>>;
export declare function taskSteps(task: Record<string, unknown> | null | undefined, options?: { lang?: string }): Record<string, unknown>;
export declare function isPostGateTask(task?: Record<string, unknown> | null): boolean;

// ---- domain/merge.js ----
export declare function projectName(pm?: Record<string, unknown> | null): string;
export declare function age(ms: number, lang?: string): string;
export declare function archivedDay(value: unknown): string;
export declare function lastEventAt(events: Array<Record<string, unknown>>, pm: string, clockOffsetMs?: number): number;
export declare function projectCounts(pm: Record<string, unknown> | null | undefined, tasks: Array<Record<string, unknown>>, today?: string): ProjectCounts;
export declare function mergeStates(local: Record<string, unknown> | null | undefined, remote?: Record<string, Record<string, unknown> | null | undefined>): Record<string, unknown>;

// ---- domain/ui.js ----
export declare const TOOLTIP_MAX_WIDTH: number;
export declare const TOOLTIP_MIN_WIDTH: number;
export declare const TOOLTIP_MAX_LINES: number;
export declare const TOOLTIP_FONT_SIZE: number;
export declare const TOOLTIP_LINE_HEIGHT: number;
export declare const TOOLTIP_PAD_X: number;
export declare const TOOLTIP_PAD_Y: number;
export declare const TOOLTIP_MARGIN: number;
export declare const TOOLTIP_GAP: number;
export declare function charEmWidth(ch: string): number;
export declare function measureEm(str: string): number;
export declare function tooltipMaxWidth(opts?: Record<string, number>): number;
export declare function wrapTooltipText(text: unknown, maxWidthPx?: number, opts?: Record<string, number>): { lines: string[]; text: string; truncated: boolean; longestEm: number };
export declare function clampTooltipRect(triggerRect: Record<string, number>, cardSize: Record<string, number>, boundsRect: Record<string, number>, opts?: Record<string, unknown>): Record<string, unknown>;
export declare function tooltipLayout(text: unknown, opts?: Record<string, unknown>): Record<string, unknown> | null;
export declare function windowControlButtons(win: Record<string, unknown> | null | undefined, opts?: { overlay?: boolean }): Array<Record<string, unknown>>;
export declare function formatShortcut(stroke?: string | null, platform?: string): string;
