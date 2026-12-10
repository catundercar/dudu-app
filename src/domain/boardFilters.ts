import type { HcTerminal, PmRecord, TaskRecord } from '../bridge/types';
import {
  cleanTaskLog,
  disconnected,
  isClosedTask,
  reviewWorking,
  type FoldedTaskRecord,
} from './threads';
import {
  BOARD_DROPPED,
  BOARD_ENDED,
  machineClockOffsetMs,
  projectDisplayName,
  type MergedPmState,
} from './board';
import { eventTimeUtcMs, t, type Lang } from './i18n';
import {
  modelName,
  pmColor,
  taskNumber,
  terminalFor,
  terminalRawStatus,
} from './terminals';

export type BoardViewMode = 'flow' | 'kanban';
export type BoardTimeRange = 'all' | 'today' | '7d' | '30d';
export type BoardStatusFilter =
  | 'proposed'
  | 'in_progress'
  | 'review'
  | 'blocked'
  | 'paused'
  | 'done'
  | 'dropped';
export type KanbanColumnId =
  | 'proposed'
  | 'in_progress'
  | 'review'
  | 'blocked'
  | 'paused'
  | 'done';

export const BOARD_VIEW_MODE_STORAGE_KEY = 'dudu.boardViewMode';
export const BOARD_FILTERS_STORAGE_KEY = 'dudu.boardFilters.v1';
export const BOARD_COLLAPSED_COLS_STORAGE_KEY = 'dudu.boardCollapsedCols';
export const LOCAL_MACHINE_FILTER_KEY = '__local__';

export const KANBAN_COLUMN_ORDER: readonly KanbanColumnId[] = [
  'proposed',
  'in_progress',
  'review',
  'blocked',
  'paused',
  'done',
] as const;

export const BOARD_STATUS_ORDER: readonly BoardStatusFilter[] = [
  'blocked',
  'in_progress',
  'review',
  'proposed',
  'paused',
  'done',
  'dropped',
] as const;

export const ACTIVE_STATUS_PRESET: readonly BoardStatusFilter[] = [
  'blocked',
  'in_progress',
  'review',
  'proposed',
  'paused',
] as const;

export const ATTENTION_STATUS_PRESET: readonly BoardStatusFilter[] = [
  'blocked',
  'review',
] as const;

const ENDED_SET = new Set<string>(BOARD_ENDED);
const DROPPED_SET = new Set<string>(BOARD_DROPPED);
const REOPEN_CONFIRM_STATUSES = new Set<string>(['merged', 'released']);

export interface BoardFilterState {
  search: string;
  projects: string[];
  machines: string[];
  statuses: BoardStatusFilter[];
  agents: string[];
  timeRange: BoardTimeRange;
}

export const EMPTY_BOARD_FILTERS: BoardFilterState = {
  search: '',
  projects: [],
  machines: [],
  statuses: [],
  agents: [],
  timeRange: 'all',
};

export interface BoardPersistedPrefs {
  machines: string[];
  statuses: BoardStatusFilter[];
  agents: string[];
  timeRange: BoardTimeRange;
  showDroppedInDone: boolean;
  idleReplay: boolean;
  collapsedColumns: KanbanColumnId[];
}

export const DEFAULT_BOARD_PREFS: BoardPersistedPrefs = {
  machines: [],
  statuses: [],
  agents: [],
  timeRange: 'all',
  showDroppedInDone: false,
  idleReplay: false,
  collapsedColumns: [],
};

export interface ResolvedTaskAgent {
  kind: 'claude' | 'codex' | 'pi' | 'agy' | 'other';
  label: string;
  model: string;
  modelShort: string;
  displayChip: string;
  filterKeys: string[];
}

export interface BoardFilterProjectOption {
  key: string;
  label: string;
  colorToken: ReturnType<typeof pmColor>;
  machine: string;
  count: number;
}

export interface BoardFilterMachineOption {
  key: string;
  isLocal: boolean;
  label: string;
  projectCount: number;
  taskCount: number;
}

export interface BoardFilterStatusOption {
  key: BoardStatusFilter;
  count: number;
}

export interface BoardFilterAgentOption {
  key: string;
  group: 'engine' | 'model';
  label: string;
  count: number;
}

export interface BoardFilterFacets {
  projects: BoardFilterProjectOption[];
  machines: BoardFilterMachineOption[];
  statuses: BoardFilterStatusOption[];
  agents: BoardFilterAgentOption[];
}

export interface FilteredBoardResult {
  state: MergedPmState;
  matchedCount: number;
  totalCount: number;
  hasTaskFilters: boolean;
  hasAnyFilter: boolean;
  forceOpenEnded: boolean;
  forceShowDropped: boolean;
}

export interface KanbanTaskCard {
  id: string;
  sourceId: string;
  pmKey: string;
  pmTitle: string;
  pmColorToken: ReturnType<typeof pmColor>;
  machine: string;
  number: number | null;
  title: string;
  status: string;
  column: KanbanColumnId;
  statusTone: 'working' | 'blocked' | 'review' | 'done' | 'paused' | 'proposed' | 'offline';
  liveWorking: boolean;
  waiting: boolean;
  answered: boolean;
  offline: boolean;
  closed: boolean;
  ended: boolean;
  dropped: boolean;
  branch: string;
  commit: string;
  latest: string;
  updated: string;
  updatedMs: number;
  agent: ResolvedTaskAgent;
  parent: string | null;
  dependsOn: string[];
  optionsCount: number;
  hasReview: boolean;
  contextTokens: number | null;
  raw: FoldedTaskRecord;
  pm: PmRecord | null;
}

export interface KanbanColumnGroup {
  id: KanbanColumnId;
  tasks: KanbanTaskCard[];
  droppedCount: number;
}

/**
 * Migrates legacy `dudu.boardViewMode` values (`graph`/`list`) to v2 `'flow' | 'kanban'`.
 * Empty or unknown values default to `'flow'` (the signature dataflow topology view).
 */
export function migrateBoardViewMode(raw?: string | null): BoardViewMode {
  const normalized = String(raw ?? '').trim().toLowerCase();
  if (normalized === 'kanban' || normalized === 'list') {
    return 'kanban';
  }
  return 'flow';
}

function isValidStatusFilter(v: unknown): v is BoardStatusFilter {
  return typeof v === 'string' && (BOARD_STATUS_ORDER as readonly string[]).includes(v);
}

function isValidKanbanColumn(v: unknown): v is KanbanColumnId {
  return typeof v === 'string' && (KANBAN_COLUMN_ORDER as readonly string[]).includes(v);
}

function isValidTimeRange(v: unknown): v is BoardTimeRange {
  return v === 'all' || v === 'today' || v === '7d' || v === '30d';
}

function uniqueStrings(arr: unknown): string[] {
  if (!Array.isArray(arr)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function readBoardPersistedPrefs(storage?: Storage | null): BoardPersistedPrefs {
  if (!storage) return { ...DEFAULT_BOARD_PREFS };
  try {
    const raw = storage.getItem(BOARD_FILTERS_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    let collapsed = uniqueStrings(parsed.collapsedColumns).filter(isValidKanbanColumn);
    if (collapsed.length === 0) {
      const legacyColsRaw = storage.getItem(BOARD_COLLAPSED_COLS_STORAGE_KEY);
      if (legacyColsRaw) {
        const legacyCols = JSON.parse(legacyColsRaw);
        collapsed = uniqueStrings(legacyCols).filter(isValidKanbanColumn);
      }
    }
    return {
      machines: uniqueStrings(parsed.machines),
      statuses: uniqueStrings(parsed.statuses).filter(isValidStatusFilter),
      agents: uniqueStrings(parsed.agents),
      timeRange: isValidTimeRange(parsed.timeRange) ? parsed.timeRange : 'all',
      showDroppedInDone: Boolean(parsed.showDroppedInDone),
      idleReplay: Boolean(parsed.idleReplay),
      collapsedColumns: collapsed,
    };
  } catch {
    return { ...DEFAULT_BOARD_PREFS };
  }
}

export function writeBoardPersistedPrefs(
  storage: Storage | null | undefined,
  prefs: BoardPersistedPrefs,
): void {
  if (!storage) return;
  try {
    storage.setItem(BOARD_FILTERS_STORAGE_KEY, JSON.stringify(prefs));
    storage.setItem(BOARD_COLLAPSED_COLS_STORAGE_KEY, JSON.stringify(prefs.collapsedColumns));
  } catch {
    /* ignore storage quota/privacy failures */
  }
}

export function normalizeAgentKind(raw?: string | null): ResolvedTaskAgent['kind'] {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return 'other';
  if (s.includes('claude')) return 'claude';
  if (s.includes('codex') || s.includes('openai') || s.startsWith('gpt')) return 'codex';
  if (s === 'pi' || s.startsWith('pi-') || s.startsWith('pi:')) return 'pi';
  if (s.includes('agy') || s.includes('antigravity') || s.includes('gemini')) return 'agy';
  return 'other';
}

export function agentKindLabel(kind: ResolvedTaskAgent['kind']): string {
  switch (kind) {
    case 'claude':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'pi':
      return 'pi';
    case 'agy':
      return 'AGY';
    default:
      return 'Other';
  }
}

export function shortenModelLabel(rawModel?: string | null): string {
  const raw = String(rawModel ?? '').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (lower.includes('opus')) return 'opus';
  if (lower.includes('sonnet')) return 'sonnet';
  if (lower.includes('haiku')) return 'haiku';
  if (/gpt-?5(?:\.\d+)?/i.test(raw)) {
    return raw.match(/gpt-?5(?:\.\d+)?/i)![0].toLowerCase().replace(/^gpt5/, 'gpt-5');
  }
  if (/o[134](?:-mini|-pro)?/i.test(raw)) {
    return raw.match(/o[134](?:-mini|-pro)?/i)![0].toLowerCase();
  }
  if (lower.includes('neon')) return 'neon';
  if (lower.includes('gemini')) {
    const pretty = modelName(raw);
    return pretty.split(' ').slice(0, 2).join(' ').toLowerCase();
  }
  const pretty = modelName(raw);
  const compact = pretty.split(/\s+/)[0] || raw;
  return compact.length > 16 ? compact.slice(0, 16) : compact;
}

/**
 * Resolves a task's normalized agent/engine & model across `task.worker.kind`,
 * live `terminal.status.app`, and `pm.kind` / `pm.model`.
 */
export function resolveTaskAgent(
  task: Partial<TaskRecord> | null | undefined,
  pm?: Partial<PmRecord> | null,
  terminals: HcTerminal[] = [],
): ResolvedTaskAgent {
  const term = task
    ? terminalFor({ ...(task as Record<string, unknown>), type: 'task' }, terminals, task.machine)
    : null;
  const termApp = typeof term?.status?.app === 'string' ? term.status.app : '';
  const rawKind =
    task?.worker?.kind ||
    (typeof (task as Record<string, unknown> | null | undefined)?.kind === 'string'
      ? String((task as Record<string, unknown>).kind)
      : '') ||
    termApp ||
    pm?.kind ||
    (typeof pm?.agent === 'string' ? pm.agent : '');
  const rawModel =
    task?.worker?.model ||
    (typeof (task as Record<string, unknown> | null | undefined)?.model === 'string'
      ? String((task as Record<string, unknown>).model)
      : '') ||
    pm?.model ||
    '';

  let kind = normalizeAgentKind(rawKind);
  if (kind === 'other' && rawModel) {
    const mLow = rawModel.toLowerCase();
    if (mLow.includes('claude') || mLow.includes('opus') || mLow.includes('sonnet') || mLow.includes('haiku')) {
      kind = 'claude';
    } else if (mLow.includes('gpt') || mLow.includes('codex') || /^o[134]/.test(mLow)) {
      kind = 'codex';
    } else if (mLow.includes('gemini') || mLow.includes('neon')) {
      kind = 'agy';
    }
  }

  const label = agentKindLabel(kind);
  const model = String(rawModel).trim();
  const modelShort = shortenModelLabel(model);
  const shortKind = kind === 'claude' ? 'claude' : kind === 'codex' ? 'codex' : kind === 'agy' ? 'agy' : kind === 'pi' ? 'pi' : '';
  const displayChip = shortKind
    ? modelShort
      ? `${shortKind} · ${modelShort}`
      : shortKind
    : modelShort;

  const filterKeys: string[] = [];
  if (kind !== 'other' || rawKind || rawModel) {
    filterKeys.push(`engine:${kind}`);
  }
  if (modelShort) {
    filterKeys.push(`model:${modelShort.toLowerCase()}`);
  }

  return {
    kind,
    label,
    model,
    modelShort,
    displayChip,
    filterKeys,
  };
}

/**
 * Classifies a task into its Board v2 filter/column status bucket.
 * `blocked && answered` is promoted to `in_progress` (awaiting worker resumption).
 */
export function classifyTaskStatusBucket(task: Partial<FoldedTaskRecord>): BoardStatusFilter {
  const st = String(task.status || 'in_progress').trim().toLowerCase();
  if (DROPPED_SET.has(st)) return 'dropped';
  if (ENDED_SET.has(st)) return 'done';
  if (st === 'blocked') {
    return task.answered ? 'in_progress' : 'blocked';
  }
  if (st === 'review') return 'review';
  if (st === 'proposed') return 'proposed';
  if (st === 'paused') return 'paused';
  return 'in_progress';
}

export function taskTimestampMs(
  task: Partial<TaskRecord>,
  state: MergedPmState,
): number {
  const offset = machineClockOffsetMs(state, typeof task.machine === 'string' ? task.machine : '');
  const rawUpdated = task.updated || task.closed_at || task.created || '';
  if (!rawUpdated) return 0;
  return eventTimeUtcMs({ at: rawUpdated }, offset);
}

export function isWithinTimeRange(
  timestampMs: number,
  range: BoardTimeRange,
  nowMs: number = Date.now(),
): boolean {
  if (range === 'all') return true;
  if (!(timestampMs > 0)) return false;
  if (range === 'today') {
    const startOfToday = new Date(nowMs);
    startOfToday.setHours(0, 0, 0, 0);
    return timestampMs >= startOfToday.getTime();
  }
  const days = range === '7d' ? 7 : 30;
  return timestampMs >= nowMs - days * 24 * 60 * 60 * 1000;
}

export function hasActiveBoardFilters(filters: BoardFilterState): boolean {
  return (
    filters.search.trim().length > 0 ||
    filters.projects.length > 0 ||
    filters.machines.length > 0 ||
    filters.statuses.length > 0 ||
    filters.agents.length > 0 ||
    filters.timeRange !== 'all'
  );
}

function machineKeyOf(machine?: string | null): string {
  const m = String(machine ?? '').trim();
  return m || LOCAL_MACHINE_FILTER_KEY;
}

/**
 * Shared 6-dimension filter pipeline consumed by both Flow View and Kanban View.
 */
export function applyBoardFilters(
  scopedState: MergedPmState,
  terminals: HcTerminal[],
  filters: BoardFilterState,
  nowMs: number = Date.now(),
): FilteredBoardResult {
  const pmByKey = new Map<string, PmRecord>();
  for (const pm of scopedState.pms) {
    pmByKey.set(pm.name || '', pm);
  }

  const query = filters.search.trim().toLowerCase();
  const queryNum = query.startsWith('#') ? query.slice(1) : query;
  const projectSet = filters.projects.length > 0 ? new Set(filters.projects) : null;
  const machineSet = filters.machines.length > 0 ? new Set(filters.machines) : null;
  const statusSet = filters.statuses.length > 0 ? new Set(filters.statuses) : null;
  const agentSet = filters.agents.length > 0 ? new Set(filters.agents) : null;

  const hasTaskFilters =
    query.length > 0 ||
    statusSet !== null ||
    agentSet !== null ||
    filters.timeRange !== 'all';
  const hasAnyFilter = hasActiveBoardFilters(filters);

  const matchedTasks: FoldedTaskRecord[] = [];
  const matchedTaskIds = new Set<string>();
  const matchedPmsFromTasks = new Set<string>();

  for (const tk of scopedState.tasks) {
    const pmKey = tk.pm || '';
    const pm = pmByKey.get(pmKey);
    const mKey = machineKeyOf(tk.machine || pm?.machine);

    if (projectSet && !projectSet.has(pmKey)) continue;
    if (machineSet && !machineSet.has(mKey)) continue;

    if (statusSet) {
      const bucket = classifyTaskStatusBucket(tk);
      if (!statusSet.has(bucket)) continue;
    }

    if (agentSet) {
      const resolved = resolveTaskAgent(tk, pm, terminals);
      const matchesAgent = resolved.filterKeys.some((k) => agentSet.has(k));
      if (!matchesAgent) continue;
    }

    if (filters.timeRange !== 'all') {
      const ts = taskTimestampMs(tk, scopedState);
      if (!isWithinTimeRange(ts, filters.timeRange, nowMs)) continue;
    }

    if (query) {
      const num = taskNumber(tk);
      const numStr = num != null ? String(num) : '';
      const pmLabel = pm ? projectDisplayName(pm) : pmKey;
      const haystack = [
        numStr ? `#${numStr}` : '',
        numStr,
        tk.id,
        tk.sourceId || '',
        tk.title || '',
        tk.branch || '',
        typeof tk.latest === 'string' ? tk.latest : '',
        pmLabel,
        pmKey,
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(query) && !(queryNum && numStr === queryNum)) {
        continue;
      }
    }

    matchedTasks.push(tk);
    matchedTaskIds.add(tk.id);
    matchedPmsFromTasks.add(pmKey);
  }

  // Filter PMs: respect project & machine filters; if task-level filters are active, hide PMs with 0 matching tasks.
  const filteredPms = scopedState.pms.filter((pm) => {
    const pmKey = pm.name || '';
    const mKey = machineKeyOf(pm.machine);
    if (projectSet && !projectSet.has(pmKey)) return false;
    if (machineSet && !machineSet.has(mKey)) return false;
    if (hasTaskFilters && !matchedPmsFromTasks.has(pmKey)) return false;
    return true;
  });

  const allowedPmKeys = new Set<string>(filteredPms.map((p) => p.name || ''));
  for (const pmKey of matchedPmsFromTasks) {
    allowedPmKeys.add(pmKey);
  }

  const filteredEvents = !hasAnyFilter
    ? scopedState.events
    : scopedState.events.filter((ev) => {
        if (!ev) return false;
        if (ev.task && hasTaskFilters) {
          return matchedTaskIds.has(ev.task);
        }
        if (ev.pm) {
          return allowedPmKeys.has(ev.pm);
        }
        return !hasTaskFilters;
      });

  const forceOpenEnded = Boolean(
    statusSet && (statusSet.has('done') || statusSet.has('dropped')),
  );
  const forceShowDropped = Boolean(statusSet && statusSet.has('dropped'));

  return {
    state: {
      ...scopedState,
      pms: filteredPms,
      tasks: matchedTasks,
      events: filteredEvents,
    },
    matchedCount: matchedTasks.length,
    totalCount: scopedState.tasks.length,
    hasTaskFilters,
    hasAnyFilter,
    forceOpenEnded,
    forceShowDropped,
  };
}

/**
 * Extracts facet options with counts from the unfiltered scoped state so Popover menus stay stable.
 */
export function extractFilterFacets(
  scopedState: MergedPmState,
  terminals: HcTerminal[],
  lang: Lang,
): BoardFilterFacets {
  const pmByKey = new Map<string, PmRecord>();
  const projectTaskCount = new Map<string, number>();
  const machineProjectCount = new Map<string, number>();
  const machineTaskCount = new Map<string, number>();
  const statusCount = new Map<BoardStatusFilter, number>();
  const engineCount = new Map<ResolvedTaskAgent['kind'], number>();
  const modelCount = new Map<string, number>();

  for (const pm of scopedState.pms) {
    const pmKey = pm.name || '';
    pmByKey.set(pmKey, pm);
    projectTaskCount.set(pmKey, 0);
    const mKey = machineKeyOf(pm.machine);
    machineProjectCount.set(mKey, (machineProjectCount.get(mKey) ?? 0) + 1);
  }

  for (const tk of scopedState.tasks) {
    const pmKey = tk.pm || '';
    const pm = pmByKey.get(pmKey);
    projectTaskCount.set(pmKey, (projectTaskCount.get(pmKey) ?? 0) + 1);
    const mKey = machineKeyOf(tk.machine || pm?.machine);
    machineTaskCount.set(mKey, (machineTaskCount.get(mKey) ?? 0) + 1);
    if (!machineProjectCount.has(mKey)) {
      machineProjectCount.set(mKey, 0);
    }

    const bucket = classifyTaskStatusBucket(tk);
    statusCount.set(bucket, (statusCount.get(bucket) ?? 0) + 1);

    const agent = resolveTaskAgent(tk, pm, terminals);
    if (agent.filterKeys.length > 0) {
      engineCount.set(agent.kind, (engineCount.get(agent.kind) ?? 0) + 1);
    }
    if (agent.modelShort) {
      const mNorm = agent.modelShort.toLowerCase();
      modelCount.set(mNorm, (modelCount.get(mNorm) ?? 0) + 1);
    }
  }

  const projects: BoardFilterProjectOption[] = scopedState.pms.map((pm) => {
    const key = pm.name || '';
    return {
      key,
      label: projectDisplayName(pm) || key,
      colorToken: pmColor(key),
      machine: String(pm.machine ?? ''),
      count: projectTaskCount.get(key) ?? 0,
    };
  });

  const machineKeys = [...new Set([...machineProjectCount.keys(), ...machineTaskCount.keys()])].sort(
    (a, b) => {
      if (a === LOCAL_MACHINE_FILTER_KEY) return -1;
      if (b === LOCAL_MACHINE_FILTER_KEY) return 1;
      return a.localeCompare(b);
    },
  );
  const machines: BoardFilterMachineOption[] = machineKeys.map((key) => ({
    key,
    isLocal: key === LOCAL_MACHINE_FILTER_KEY,
    label: key === LOCAL_MACHINE_FILTER_KEY ? t(lang, 'localMachine') : key,
    projectCount: machineProjectCount.get(key) ?? 0,
    taskCount: machineTaskCount.get(key) ?? 0,
  }));

  const statuses: BoardFilterStatusOption[] = BOARD_STATUS_ORDER.map((key) => ({
    key,
    count: statusCount.get(key) ?? 0,
  }));

  const engineOrder: ResolvedTaskAgent['kind'][] = ['claude', 'codex', 'pi', 'agy', 'other'];
  const agents: BoardFilterAgentOption[] = [];
  for (const kind of engineOrder) {
    const count = engineCount.get(kind) ?? 0;
    if (count > 0) {
      agents.push({
        key: `engine:${kind}`,
        group: 'engine',
        label: agentKindLabel(kind),
        count,
      });
    }
  }
  const sortedModels = [...modelCount.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [mNorm, count] of sortedModels.slice(0, 8)) {
    agents.push({
      key: `model:${mNorm}`,
      group: 'model',
      label: mNorm,
      count,
    });
  }

  return { projects, machines, statuses, agents };
}

function resolveKanbanTone(
  tk: FoldedTaskRecord,
  opts: { liveWorking: boolean; offline: boolean; answered: boolean; ended: boolean; dropped: boolean },
): KanbanTaskCard['statusTone'] {
  const st = tk.status || 'in_progress';
  if (tk.cleanup) return 'done';
  if (opts.dropped) return 'offline';
  if (opts.ended) return 'done';
  if (opts.offline) return 'offline';
  if (st === 'blocked') return opts.answered ? 'working' : 'blocked';
  if (st === 'review') return 'review';
  if (st === 'proposed') return 'proposed';
  if (st === 'paused') return 'paused';
  return 'working';
}

function resolveSourceId(tk: Partial<TaskRecord>): string {
  if (tk.sourceId && tk.sourceId.trim()) return tk.sourceId.trim();
  const raw = String(tk.id || '').trim();
  const machine = String(tk.machine || '').trim();
  if (machine && raw.startsWith(`${machine}/`)) {
    return raw.slice(machine.length + 1);
  }
  return raw;
}

/**
 * Buckets tasks into the 6 Linear-style Kanban columns with optimistic overrides applied.
 */
export function groupTasksByKanbanColumn(
  state: MergedPmState,
  terminals: HcTerminal[],
  opts: {
    showDroppedInDone?: boolean;
    optimisticStatusByTaskId?: Record<string, string>;
  } = {},
): KanbanColumnGroup[] {
  const pmByKey = new Map<string, PmRecord>();
  for (const pm of state.pms) {
    pmByKey.set(pm.name || '', pm);
  }

  const buckets: Record<KanbanColumnId, KanbanTaskCard[]> = {
    proposed: [],
    in_progress: [],
    review: [],
    blocked: [],
    paused: [],
    done: [],
  };
  let droppedInDoneCount = 0;

  for (const origTk of state.tasks) {
    const overrideStatus = opts.optimisticStatusByTaskId?.[origTk.id];
    const tk: FoldedTaskRecord = overrideStatus
      ? {
          ...origTk,
          status: overrideStatus,
          answered: overrideStatus === 'blocked' ? false : origTk.answered,
        }
      : origTk;

    const bucket = classifyTaskStatusBucket(tk);
    const isDropped = bucket === 'dropped';
    if (isDropped) {
      droppedInDoneCount += 1;
      if (!opts.showDroppedInDone) continue;
    }

    const column: KanbanColumnId = isDropped ? 'done' : bucket;
    const pmKey = tk.pm || '';
    const pm = pmByKey.get(pmKey) ?? null;
    const ended = bucket === 'done';
    const tTerm = terminalFor({ ...tk, type: 'task' }, terminals, tk.machine);
    const isOff = !ended && !isDropped && disconnected(tk);
    const isClosed = isClosedTask(tk);
    const isAns = tk.status === 'blocked' && Boolean(tk.answered);
    const revWork = !ended && !isDropped && reviewWorking(tk, terminals);
    const ownWork =
      !ended &&
      !isDropped &&
      !isOff &&
      tk.status === 'in_progress' &&
      (tTerm ? terminalRawStatus(tTerm).state === 'working' : false);
    const liveWork = ownWork || revWork;
    const cleaned = cleanTaskLog(typeof tk.latest === 'string' ? tk.latest : '');
    const agent = resolveTaskAgent(tk, pm, terminals);
    const updatedMs = taskTimestampMs(tk, state);

    buckets[column].push({
      id: tk.id,
      sourceId: resolveSourceId(tk),
      pmKey,
      pmTitle: pm ? projectDisplayName(pm) || pmKey : pmKey,
      pmColorToken: pmColor(pmKey),
      machine: String(tk.machine || pm?.machine || ''),
      number: taskNumber(tk),
      title: tk.title || tk.sourceId || tk.id,
      status: tk.status || 'in_progress',
      column,
      statusTone: resolveKanbanTone(tk, {
        liveWorking: liveWork,
        offline: isOff,
        answered: isAns,
        ended,
        dropped: isDropped,
      }),
      liveWorking: liveWork,
      waiting: tk.status === 'blocked' && !isAns,
      answered: isAns,
      offline: isOff,
      closed: isClosed,
      ended,
      dropped: isDropped,
      branch: String(tk.branch ?? ''),
      commit: cleaned.commit || String(tk.commit ?? '').slice(0, 7),
      latest: cleaned.text,
      updated: String(tk.updated ?? ''),
      updatedMs,
      agent,
      parent: typeof tk.parent === 'string' && tk.parent.trim() ? tk.parent.trim() : null,
      dependsOn: Array.isArray(tk.depends_on)
        ? tk.depends_on.map((d) => String(d).trim()).filter(Boolean)
        : [],
      optionsCount: Array.isArray(tk.options) ? tk.options.length : 0,
      hasReview: Boolean(tk.review),
      contextTokens: typeof tk.context_tokens === 'number' ? tk.context_tokens : null,
      raw: tk,
      pm,
    });
  }

  // Sort within each column: live working / urgent first, then newest updated first
  const sortCards = (a: KanbanTaskCard, b: KanbanTaskCard): number => {
    if (a.liveWorking !== b.liveWorking) return a.liveWorking ? -1 : 1;
    if (a.optionsCount > 0 !== b.optionsCount > 0) return a.optionsCount > 0 ? -1 : 1;
    if (a.updatedMs !== b.updatedMs) return b.updatedMs - a.updatedMs;
    return String(b.updated).localeCompare(String(a.updated));
  };

  return KANBAN_COLUMN_ORDER.map((id) => ({
    id,
    tasks: buckets[id].sort(sortCards),
    droppedCount: id === 'done' ? droppedInDoneCount : 0,
  }));
}

/**
 * Checks whether dragging a card out of its column requires a reopen confirmation dialog.
 * Terminal merged/released tasks trigger this safeguard to prevent accidental reopening.
 */
export function requiresReopenConfirm(
  task: Pick<TaskRecord, 'status'>,
  targetColumn: KanbanColumnId,
): boolean {
  const current = String(task.status || '').trim().toLowerCase();
  return REOPEN_CONFIRM_STATUSES.has(current) && targetColumn !== 'done';
}

export type KanbanStatusCommandResult =
  | { ok: true; args: string[]; targetStatus: KanbanColumnId }
  | { ok: false; reason: 'note_required' | 'unchanged' };

/**
 * Builds the `pm.py` update command for a Kanban drag/menu status transition with strict safety guardrails:
 * - Dropping into `done` ALWAYS sets `--status done --keep` and NEVER emits `merged` (preventing
 *   `pmlib/reactions.py` from closing the worker terminal or retiring the worktree/branch).
 * - Dropping into `blocked` requires a non-empty reason passed via `--note`.
 */
export function buildKanbanStatusCommand(
  task: Pick<TaskRecord, 'id' | 'sourceId' | 'machine' | 'status' | 'answered'>,
  targetColumn: KanbanColumnId,
  opts: { note?: string } = {},
): KanbanStatusCommandResult {
  const currentBucket = classifyTaskStatusBucket(task);
  const currentColumn: KanbanColumnId = currentBucket === 'dropped' ? 'done' : currentBucket;
  if (currentColumn === targetColumn && !DROPPED_SET.has(String(task.status || '').toLowerCase())) {
    return { ok: false, reason: 'unchanged' };
  }

  const sourceId = resolveSourceId(task);
  if (targetColumn === 'blocked') {
    const note = String(opts.note ?? '').trim();
    if (!note) {
      return { ok: false, reason: 'note_required' };
    }
    return {
      ok: true,
      targetStatus: 'blocked',
      args: ['update', sourceId, '--status', 'blocked', '--note', note],
    };
  }

  // Explicitly map 'done' -> '--status done --keep' (NEVER 'merged', never retire worktree/worker)
  const safeTargetStatus: KanbanColumnId =
    targetColumn === 'done'
      ? 'done'
      : targetColumn === 'proposed' ||
          targetColumn === 'in_progress' ||
          targetColumn === 'review' ||
          targetColumn === 'paused'
        ? targetColumn
        : 'done';

  const args =
    safeTargetStatus === 'done'
      ? ['update', sourceId, '--status', 'done', '--keep']
      : ['update', sourceId, '--status', safeTargetStatus];

  return {
    ok: true,
    targetStatus: safeTargetStatus,
    args,
  };
}
