import type {
  AdvisorConfig,
  HcMachine,
  HcTerminal,
  HelperEntry,
  LedgerEvent,
  PmRecord,
  PmStatePayload,
  ProfileSummary,
  ProviderCatalog,
  ProviderCatalogAgent,
  ProviderCatalogModelEntry,
  ProviderCatalogProfile,
  QuickSessionRecord,
  SetupStatusPayload,
  TaskRecord,
} from '../bridge/types';
import { normalizeAdvisorConfig, normalizeProfileSummaries } from './advisor';
import {
  archivedDay,
  lastEventAt as sharedLastEventAt,
  mergeStates as sharedMergeStates,
  projectCounts as sharedProjectCounts,
  projectName,
} from '../shared/domain/merge.js';
import {
  CONTRACT_VERSION,
  normalizePmRecord,
  normalizeStatePayload,
  normalizeWorktreesPath,
  parseRemoteStatesEnvelope,
  stateClockOffsetMs,
} from '../shared/normalize/state.js';
import { MOTION } from '../shared/tokens/scales.js';
import {
  computeClockOffsetMs,
  eventTimeUtcMs,
  type Lang,
  normalizeLang,
  previousDay,
  t,
  todayDateString,
} from './i18n';
import {
  contextTokens,
  DEFAULT_COMPACT_TOKENS,
  isOfflinePmStatus,
  type LiveStatus,
  pmColor,
  pmContextLevel,
  pmLiveStatus,
  pmRecoveryState,
  resolveCompactTokens,
  taskNumber,
  terminalFor,
  terminalLiveStatus,
  terminalRawStatus,
  terminalTargetFor,
} from './terminals';
import {
  cleanTaskLog,
  disconnected,
  type FoldedTaskRecord,
  foldReviews,
  isClosedTask,
  isPostGateTask,
  reviewWorking,
} from './threads';

export {
  archivedDay,
  CONTRACT_VERSION,
  normalizePmRecord,
  normalizeStatePayload,
  normalizeWorktreesPath,
  parseRemoteStatesEnvelope,
  projectName,
  stateClockOffsetMs,
};

export function lastEventAt(
  events: LedgerEvent[] | Array<Record<string, unknown>>,
  pm: string,
  clockOffsetMs: number = 0,
): number {
  return sharedLastEventAt(events as Array<Record<string, unknown>>, pm, clockOffsetMs);
}

export type SetupState = 'missing' | 'outdated' | 'ready';

/**
 * Evaluates coding-agent skill & hook setup status (`setup.py --status`).
 */
export function setupState(
  status?: { summary?: Partial<NonNullable<SetupStatusPayload['summary']>> } | SetupStatusPayload | null,
): SetupState {
  const summary = status?.summary;
  const list = (k: keyof NonNullable<SetupStatusPayload['summary']>): string[] =>
    Array.isArray(summary?.[k]) ? summary[k]! : [];
  if (!list('installed').length) return 'missing';
  if (list('outdated').length) return 'outdated';
  return list('ready').length ? 'ready' : 'missing';
}

export function shouldRecheckSetup(
  state: SetupState,
  busy: boolean = false,
  checking: boolean = false,
): boolean {
  return !busy && !checking && (state === 'missing' || state === 'outdated');
}

// ---- Multi-Machine State Merging & Project Scoping --------------------------

export interface MergedPmCounts {
  projects: number;
  working: number;
  running: number;
  waiting: number;
  blocked: number;
  review: number;
  proposed: number;
  merged_today: number;
  unclaimed_blocked: number;
}

export interface MergedPmState {
  home?: string;
  lang: Lang;
  project?: string;
  advisor?: AdvisorConfig;
  profiles?: ProfileSummary[];
  providerCatalog?: ProviderCatalog;
  advisorByMachine?: Record<string, AdvisorConfig>;
  profilesByMachine?: Record<string, ProfileSummary[]>;
  providerCatalogByMachine?: Record<string, ProviderCatalog>;
  pms: PmRecord[];
  tasks: FoldedTaskRecord[];
  quick_sessions: QuickSessionRecord[];
  retired_parts?: FoldedTaskRecord[];
  events: LedgerEvent[];
  counts?: MergedPmCounts;
  clockOffsetByMachine?: Record<string, number>;
}

export interface MachineProviderCatalogStateLike {
  providerCatalog?: ProviderCatalog | null;
  provider_catalog?: ProviderCatalog | null;
  providerCatalogByMachine?: Readonly<Record<string, ProviderCatalog | undefined>> | null;
}

export function normalizeProviderCatalog(raw: unknown): ProviderCatalog | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: ProviderCatalog = {};

  if (src.labels && typeof src.labels === 'object' && !Array.isArray(src.labels)) {
    const labels: Record<string, string> = {};
    for (const [k, v] of Object.entries(src.labels as Record<string, unknown>)) {
      const key = String(k ?? '').trim();
      const val = typeof v === 'string' ? v.trim() : '';
      if (key && val) labels[key] = val;
    }
    if (Object.keys(labels).length > 0) {
      out.labels = labels;
    }
  }

  if (Array.isArray(src.agents)) {
    const agents: ProviderCatalogAgent[] = [];
    for (const item of src.agents) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const kind = typeof obj.kind === 'string' ? obj.kind.trim() : '';
      if (!kind) continue;
      const entry: ProviderCatalogAgent = { kind };
      const label = typeof obj.label === 'string' ? obj.label.trim() : '';
      if (label) entry.label = label;
      if (typeof obj.primary === 'boolean') entry.primary = obj.primary;
      if (Array.isArray(obj.models)) {
        const models: ProviderCatalogModelEntry[] = [];
        for (const m of obj.models) {
          if (typeof m === 'string') {
            const val = m.trim();
            if (val) models.push(val);
          } else if (m && typeof m === 'object' && !Array.isArray(m)) {
            const mObj = m as Record<string, unknown>;
            const val = typeof mObj.value === 'string' ? mObj.value.trim() : '';
            const mLabel = typeof mObj.label === 'string' ? mObj.label.trim() : '';
            const mLabelZh = typeof mObj.labelZh === 'string' ? mObj.labelZh.trim() : '';
            if (val || mLabel || mLabelZh) {
              models.push({
                value: val,
                ...(mLabel ? { label: mLabel } : {}),
                ...(mLabelZh ? { labelZh: mLabelZh } : {}),
              });
            }
          }
        }
        if (models.length > 0) entry.models = models;
      }
      agents.push(entry);
    }
    if (agents.length > 0) {
      out.agents = agents;
    }
  }

  if (Array.isArray(src.profiles)) {
    const profiles: ProviderCatalogProfile[] = [];
    for (const item of src.profiles) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const kind = typeof obj.kind === 'string' ? obj.kind.trim() : '';
      if (!kind) continue;
      const name = typeof obj.name === 'string' ? obj.name.trim() : '';
      const label = typeof obj.label === 'string' ? obj.label.trim() : '';
      const model = typeof obj.model === 'string' ? obj.model.trim() : '';
      const effort = typeof obj.effort === 'string' ? obj.effort.trim() : '';
      profiles.push({
        name,
        kind,
        ...(label ? { label } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      });
    }
    if (profiles.length > 0) {
      out.profiles = profiles;
    }
  }

  return out;
}

export function resolveMachineProviderCatalog(
  state: MachineProviderCatalogStateLike | null | undefined,
  machine?: string | null,
): ProviderCatalog | undefined {
  const key = String(machine ?? '').trim();
  const byMachine = state?.providerCatalogByMachine;
  if (byMachine && Object.prototype.hasOwnProperty.call(byMachine, key)) {
    return normalizeProviderCatalog(byMachine[key]);
  }
  if (!key) {
    return normalizeProviderCatalog(state?.providerCatalog ?? state?.provider_catalog);
  }
  return undefined;
}

export function machineClockOffsetMs(
  state?: Pick<MergedPmState, 'clockOffsetByMachine'> | null,
  machine?: string | null,
): number {
  const key = String(machine ?? '').trim();
  const offset = state?.clockOffsetByMachine?.[key];
  return typeof offset === 'number' && Number.isFinite(offset) ? offset : 0;
}

export function projectDisplayName(pm?: Partial<PmRecord> | null): string {
  if (!pm) return '';
  if (pm.display_name || pm.space_name || pm.project || pm.sourceName) {
    return projectName(pm);
  }
  const machine = String(pm.machine ?? '').trim();
  const rawName = String(pm.name ?? '').trim();
  const unprefixed =
    machine && rawName.startsWith(`${machine}/`)
      ? rawName.slice(machine.length + 1)
      : rawName.includes('/')
        ? rawName.split('/').pop() || rawName
        : rawName;
  return projectName({ ...pm, name: unprefixed });
}

export function projectCounts(
  pm: PmRecord,
  tasks: FoldedTaskRecord[],
  today: string = '',
): { working: number; waiting: number; review: number; proposed: number; merged_today: number } {
  return sharedProjectCounts(pm, tasks, today);
}

/**
 * Merges local `pm.py state` with remote machine snapshots (`{ machineName: state }`),
 * delegating core PM/task/event folding & namespacing to `src/shared/domain/merge.js`
 * while layering `dudu-app` metadata (`home`, `quick_sessions`, `retired_parts`, `clockOffsetByMachine`).
 */
const EVENT_HAD_KEY = Symbol('eventHadKey');
const EVENT_ORIG_KEY = Symbol('eventOrigKey');
const EVENT_ORIG_PM = Symbol('eventOrigPm');

export function mergeMachineStates(
  local?: PmStatePayload | null,
  remote: Record<string, PmStatePayload | null | undefined> = {},
): MergedPmState {
  const prepSource = (state?: PmStatePayload | null): Record<string, unknown> | null => {
    if (!state || !Array.isArray(state.pms) || !Array.isArray(state.tasks)) return null;
    const events = Array.isArray(state.events)
      ? state.events.map((ev) => ({
          ...ev,
          [EVENT_HAD_KEY]: Object.prototype.hasOwnProperty.call(ev, 'key'),
          [EVENT_ORIG_KEY]: (ev as Record<string, unknown>).key,
          [EVENT_ORIG_PM]: ev.pm,
        }))
      : [];
    return {
      ...state,
      events,
    };
  };

  const localPrepped = prepSource(local);
  const remotePrepped: Record<string, Record<string, unknown>> = {};
  for (const [m, st] of Object.entries(remote || {})) {
    if (!m) continue;
    const prepped = prepSource(st);
    if (prepped) remotePrepped[m] = prepped;
  }

  const base = sharedMergeStates(localPrepped, remotePrepped) as {
    lang?: string;
    pms: PmRecord[];
    tasks: FoldedTaskRecord[];
    events: LedgerEvent[];
    counts?: {
      projects: number;
      working: number;
      waiting: number;
      review: number;
      proposed: number;
      merged_today: number;
      unclaimed_blocked: number;
    };
  };

  const merged: MergedPmState = {
    home: local?.home,
    lang: normalizeLang(base.lang ?? local?.lang),
    advisor: local?.advisor ? normalizeAdvisorConfig(local.advisor) : undefined,
    profiles: Array.isArray(local?.profiles) ? normalizeProfileSummaries(local.profiles) : undefined,
    providerCatalog: normalizeProviderCatalog(local?.provider_catalog),
    advisorByMachine: {},
    profilesByMachine: {},
    providerCatalogByMachine: {},
    pms: [],
    tasks: [],
    quick_sessions: [],
    retired_parts: [],
    events: [],
    clockOffsetByMachine: {},
  };

  const stateByMachine = new Map<string, PmStatePayload>();
  if (localPrepped && local) stateByMachine.set('', local);
  for (const [m, st] of Object.entries(remote || {})) {
    if (m && st && remotePrepped[m]) stateByMachine.set(m, st);
  }

  const anyValidSource = stateByMachine.size > 0;
  const compactByMachine = new Map<string, number>();

  for (const [machine, state] of stateByMachine.entries()) {
    merged.clockOffsetByMachine![machine] = computeClockOffsetMs(state);
    if (state.advisor) {
      merged.advisorByMachine![machine] = normalizeAdvisorConfig(state.advisor);
    }
    if (Array.isArray(state.profiles)) {
      merged.profilesByMachine![machine] = normalizeProfileSummaries(state.profiles);
    }
    const providerCatalog = normalizeProviderCatalog(state.provider_catalog);
    if (providerCatalog) {
      merged.providerCatalogByMachine![machine] = providerCatalog;
    }
    const stateCompact = (state.compact_tokens ?? state.rotate_tokens) as number | undefined;
    if (stateCompact != null) compactByMachine.set(machine, stateCompact);
  }

  merged.pms = base.pms.map((pm) => {
    const machine = String(pm.machine ?? '');
    const stateCompact = compactByMachine.get(machine);
    const name = !pm.sourceName ? '' : pm.name;
    const nextPm = name !== pm.name ? { ...pm, name } : pm;
    if (machine && Array.isArray(nextPm.archived_tasks)) {
      nextPm.archived_tasks = nextPm.archived_tasks.map(t => ({ ...t, id: `${machine}/${t.id}` }));
    }
    if (nextPm.compact_tokens == null && stateCompact != null) {
      return { ...nextPm, compact_tokens: stateCompact };
    }
    return nextPm;
  });

  merged.tasks = base.tasks.map((tk) => {
    const machine = String(tk.machine ?? '');
    const id = !tk.sourceId ? '' : tk.id;
    const pm = !tk.sourcePm ? '' : tk.pm;
    const parent =
      machine && tk.parent && !String(tk.parent).startsWith(`${machine}/`)
        ? `${machine}/${tk.parent}`
        : tk.parent;
    if (id !== tk.id || pm !== tk.pm || parent !== tk.parent) {
      return { ...tk, id, pm, ...(parent !== undefined ? { parent } : {}) };
    }
    return tk;
  });

  merged.events = base.events.map((rawEv) => {
    const tagged = rawEv as LedgerEvent & {
      [EVENT_HAD_KEY]?: boolean;
      [EVENT_ORIG_KEY]?: unknown;
      [EVENT_ORIG_PM]?: unknown;
    };
    const { [EVENT_HAD_KEY]: hadKey, [EVENT_ORIG_KEY]: origKey, [EVENT_ORIG_PM]: origPm, ...rest } = tagged;
    const machine = String(rest.machine ?? '');
    const pm = origPm ? rest.pm : '';
    const offsetMs = merged.clockOffsetByMachine![machine] ?? 0;
    const evMs = eventTimeUtcMs(rest, offsetMs);
    const nextEv: LedgerEvent = {
      ...rest,
      pm,
      ...(evMs > 0 ? { at_ms: evMs } : {}),
    };
    if (!hadKey) {
      delete (nextEv as Record<string, unknown>).key;
    } else if (!origKey) {
      (nextEv as Record<string, unknown>).key = origKey;
    }
    return nextEv;
  });

  const seenQuickIds = new Set<string>();
  const totals: MergedPmCounts = {
    projects: 0,
    working: 0,
    running: 0,
    waiting: 0,
    blocked: 0,
    review: 0,
    proposed: 0,
    merged_today: 0,
    unclaimed_blocked: 0,
  };

  for (const [machine, state] of stateByMachine.entries()) {
    const ns = (val?: string | null) => (machine && val ? `${machine}/${val}` : String(val ?? ''));
    const activePms = state.pms.filter((p) => !p?.archived);
    const allPmNames = new Set(state.pms.map((p) => p?.name).filter(Boolean));
    const c = state.counts as Record<string, unknown> | undefined;

    if (
      c &&
      Number.isFinite(Number(c.waiting)) &&
      (Number.isFinite(Number(c.working)) || Number.isFinite(Number(c.running)))
    ) {
      const workCount = Number(c.working ?? c.running) || 0;
      const waitCount = Number(c.waiting) || 0;
      totals.projects += Number.isFinite(Number(c.projects)) ? Number(c.projects) : activePms.length;
      totals.working += workCount;
      totals.running += workCount;
      totals.waiting += waitCount;
      totals.blocked += waitCount;
      totals.review += Number(c.review) || 0;
      totals.proposed += Number(c.proposed) || 0;
      totals.merged_today += Number(c.merged_today) || 0;
      totals.unclaimed_blocked += Number(c.unclaimed_blocked) || 0;
    } else {
      const folded = foldReviews(state.tasks);
      totals.projects += activePms.length;
      for (const pm of activePms) {
        const pc = projectCounts(pm, folded);
        totals.working += pc.working;
        totals.running += pc.working;
        totals.waiting += pc.waiting;
        totals.blocked += pc.waiting;
        totals.review += pc.review;
        totals.proposed += pc.proposed;
        totals.merged_today += pc.merged_today;
      }
      totals.unclaimed_blocked += folded.filter(
        (tk) => (!tk.pm || !allPmNames.has(tk.pm)) && tk.status === 'blocked' && !tk.answered,
      ).length;
    }

    for (const rtk of Array.isArray(state.retired_parts) ? state.retired_parts : []) {
      if (!rtk || !rtk.id) continue;
      merged.retired_parts!.push({
        ...rtk,
        machine,
        sourceId: rtk.id,
        sourcePm: rtk.pm,
        id: ns(rtk.id),
        pm: rtk.pm ? ns(rtk.pm) : '',
        ...(rtk.parent ? { parent: ns(rtk.parent) } : {}),
      });
    }

    for (const q of Array.isArray(state.quick_sessions) ? state.quick_sessions : []) {
      if (!q || !q.id) continue;
      const qMachine = machine || String(q.machine ?? '').trim();
      const sourceId = String(q.sourceId ?? q.id);
      const qId = qMachine && !String(q.id).startsWith(`${qMachine}/`) ? `${qMachine}/${sourceId}` : String(q.id);
      if (seenQuickIds.has(qId)) continue;
      seenQuickIds.add(qId);
      const rawTerm = String(q.terminal ?? '').trim();
      const qualifiedTerm = qMachine && rawTerm && !rawTerm.includes('/') ? `${qMachine}/${rawTerm}` : rawTerm;
      const rawProjSlug = typeof q.project_slug === 'string' ? q.project_slug.trim() : '';
      const rawProjName = typeof q.project_name === 'string' ? q.project_name.trim() : '';
      const lastActiveMs = Number(q.last_active_ms) || Number(q.last_activity_ms) || 0;
      merged.quick_sessions.push({
        ...q,
        id: qId,
        sourceId,
        machine: qMachine,
        terminal: qualifiedTerm,
        pane: qualifiedTerm ? `hc:${qualifiedTerm}` : String(q.pane ?? ''),
        project_slug: rawProjSlug || null,
        project_name: rawProjName || null,
        last_active_ms: lastActiveMs,
      });
    }
  }

  if (anyValidSource) {
    merged.counts = totals;
  }

  merged.quick_sessions.sort(
    (a, b) =>
      Number(Boolean(a.archived_at || a.status === 'archived')) -
        Number(Boolean(b.archived_at || b.status === 'archived')) ||
      (Number(b.last_active_ms) || 0) - (Number(a.last_active_ms) || 0) ||
      String(a.id).localeCompare(String(b.id)),
  );
  merged.events.sort((a, b) => eventTimeUtcMs(a) - eventTimeUtcMs(b));
  return merged;
}

export const mergeStates = mergeMachineStates;

export function scopeBoardState(state: MergedPmState, project: string = ''): MergedPmState {
  const keep = project ? (pm: PmRecord) => pm.name === project : (pm: PmRecord) => !pm.archived;
  const pms = state.pms.filter(keep);
  const shown = new Set(pms.map((p) => p.name));
  const hidden = new Set(state.pms.filter((p) => !keep(p)).map((p) => p.name));
  const mine = (pmName?: string) => (project ? Boolean(pmName && shown.has(pmName)) : !hidden.has(pmName || ''));
  const tasks = state.tasks.filter((tk) => mine(tk.pm));
  const events = state.events.filter((ev) => mine(ev.pm));

  return {
    ...state,
    project,
    pms,
    tasks,
    events,
  };
}

export const scopeState = scopeBoardState;

// ---- Sidebar PM Rows, Attention Aggregation, Stable Grouping & Host Tags ---

export interface ProjectAttentionSummary {
  /** Total deduplicated signals genuinely waiting on the human user in this project. */
  total: number;
  /** True when the PM coordinator itself is blocked / needs auth / interactive prompt. */
  pmBlocked: boolean;
  /** Unanswered blocked ledger tasks waiting on user decision. */
  blockedTasks: number;
  /** Live active worker / reviewer / helper agents in `blocked` state (deduplicated against blockedTasks & PM). */
  blockedAgents: number;
  /** First actionable thread ID (unanswered blocked task -> blocked live agent task). */
  firstThreadId: string | null;
}

export type ProjectListGroupKey = 'attention' | 'online' | 'inactive';
export type ProjectListGroupMode = 'status' | 'machine';

export const PROJECT_GROUP_MODE_STORAGE_KEY = 'dudu.projects.groupBy';
export const PROJECT_MACHINE_COLLAPSED_STORAGE_KEY = 'dudu.projects.collapsedMachines';
export const LOCAL_PROJECT_MACHINE_KEY = '__local__';

export interface ProjectListGroups {
  attention: SidebarPmRow[];
  online: SidebarPmRow[];
  inactive: SidebarPmRow[];
}

export interface ProjectMachineGroup {
  /** Stable group key: `'__local__'` for local projects, or raw `row.machine` for remote machines. */
  key: string;
  /** Raw machine string (`''` for local, otherwise `row.machine`). */
  machine: string;
  /** True for the local machine group. */
  isLocal: boolean;
  /** Compact display label (`Local` / `本机` for local, formatted alias for remote). */
  label: string;
  /** Full label for tooltips (e.g. `host-a (10.20.30.40)`). */
  fullLabel: string;
  /** Connection state from `HcMachine` when known, or `'local'` for local projects. */
  connectionState: string;
  /** Number of projects in this machine group currently waiting on human attention. */
  attentionCount: number;
  /** Number of online projects in this machine group. */
  onlineCount: number;
  /** Number of inactive/offline projects in this machine group. */
  inactiveCount: number;
  /** Status-prioritized, flicker-free project rows belonging to this machine. */
  rows: SidebarPmRow[];
}

export interface MachineTagInfo {
  label: string;
  full: string;
}

export interface SidebarPmRow {
  key: string;
  name: string;
  label: string;
  project: string;
  repo: string;
  machine: string;
  terminal: HcTerminal | null;
  exact: boolean;
  unregistered?: boolean;
  status: LiveStatus;
  waiting: number;
  working: number;
  review?: number;
  activeAgents?: number;
  attention?: ProjectAttentionSummary;
  archived: string | boolean | null;
  contextTokens: number;
  compactTokens: number;
  contextLevel: 'none' | 'normal' | 'near' | 'over';
  lastEventAtMs: number;
  pm: PmRecord | null;
}

const CLOSED_TASK_STATUSES = new Set(['merged', 'released', 'done', 'abandoned', 'cancelled']);
const ENDED_HELPER_STATUSES = new Set(['done', 'stopped', 'timeout', 'cancelled', 'abandoned']);
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isEndedHelper(helper: HelperEntry | null | undefined): boolean {
  if (!helper) return true;
  if (helper.ended) return true;
  return ENDED_HELPER_STATUSES.has(String(helper.status ?? '').trim().toLowerCase());
}

function normalizeTerminalAddrForMachine(machine: string, rawPane?: string | null): string {
  const s = String(rawPane ?? '').trim();
  if (!s) return '';
  const bare = s.startsWith('hc:') ? s.slice(3).trim() : s;
  if (!bare) return '';
  if (machine && !bare.includes('/')) {
    return `${machine}/${bare}`;
  }
  return bare;
}

function terminalMachineOf(address?: string | null): string {
  const addr = String(address ?? '');
  const slash = addr.lastIndexOf('/');
  return slash < 0 ? '' : addr.slice(0, slash);
}

function stripPmPrefixClean(val?: string | null): string {
  return String(val ?? '')
    .trim()
    .replace(/^pm-/, '')
    .trim();
}

function isOpenAttentionTask(tk: FoldedTaskRecord | null | undefined): boolean {
  if (!tk || tk.cleanup) return false;
  const status = String(tk.status || '').toLowerCase();
  return status !== 'paused' && !CLOSED_TASK_STATUSES.has(status);
}

function resolveParentAddr(term: HcTerminal, liveByAddr: Map<string, HcTerminal>): string {
  const rawParent = String(term.parent ?? '').trim();
  if (!rawParent) return '';
  const bare = rawParent.startsWith('hc:') ? rawParent.slice(3).trim() : rawParent;
  if (!bare) return '';
  if (bare.includes('/')) return bare;
  const termMachine = terminalMachineOf(term.address);
  if (termMachine) {
    const sameMachine = `${termMachine}/${bare}`;
    if (liveByAddr.has(sameMachine)) return sameMachine;
    if (liveByAddr.has(bare)) return bare;
    return sameMachine;
  }
  return bare;
}

function buildPmAliases(pm: PmRecord, label: string): Set<string> {
  const aliases = new Set<string>();
  const add = (val?: string | null) => {
    const clean = String(val ?? '').trim().toLowerCase();
    if (!clean) return;
    aliases.add(clean);
    const stripped = stripPmPrefixClean(clean).toLowerCase();
    if (stripped) aliases.add(stripped);
  };
  const machine = String(pm.machine ?? '');
  const bareName =
    machine && pm.name.startsWith(`${machine}/`) ? pm.name.slice(machine.length + 1) : pm.name;
  add(label);
  add(pm.project);
  add(pm.slug);
  add(pm.sourceName);
  add(bareName);
  add(pm.display_name);
  add(pm.space_name);
  return aliases;
}

/**
 * Deterministic canonical comparator for project rows:
 * sorts strictly by stable display name -> exact label -> machine -> canonical key,
 * completely immune to transient `working`/`done`/`idle` flips, token updates, or heartbeats.
 */
export function compareProjectRowsStable(
  a: Pick<SidebarPmRow, 'label' | 'machine' | 'key'>,
  b: Pick<SidebarPmRow, 'label' | 'machine' | 'key'>,
): number {
  const labelCmp = a.label.localeCompare(b.label, undefined, {
    sensitivity: 'base',
    numeric: true,
  });
  if (labelCmp !== 0) return labelCmp;
  const exactLabelCmp = a.label.localeCompare(b.label);
  if (exactLabelCmp !== 0) return exactLabelCmp;
  const machineCmp = a.machine.localeCompare(b.machine, undefined, {
    sensitivity: 'base',
    numeric: true,
  });
  if (machineCmp !== 0) return machineCmp;
  return a.key.localeCompare(b.key);
}

/**
 * Effective attention count for a project row, honoring optimistic local settlements
 * (e.g. mobile quick-settle cards) without double-counting.
 */
export function rowAttentionTotal(
  row: SidebarPmRow,
  settledCount: number = 0,
): number {
  const raw = row.attention
    ? row.attention.total
    : row.waiting + (row.status === 'blocked' && row.waiting === 0 ? 1 : 0);
  return Math.max(0, raw - Math.max(0, settledCount));
}

/**
 * Maps a non-archived project row to its coarse, flicker-free semantic group:
 * - `attention`: genuine human-attention signals (PM blocked, unanswered blocked tasks, live blocked active agents)
 * - `online`: PM coordinator is online (`working` / `done` / `idle`) — never jumps on `working` <-> `idle`
 * - `inactive`: PM coordinator is offline / stopped / unknown with nothing waiting on the user
 */
export function projectRowGroup(
  row: SidebarPmRow,
  settledCount: number = 0,
): ProjectListGroupKey {
  if (rowAttentionTotal(row, settledCount) > 0) return 'attention';
  if (row.status === 'working' || row.status === 'done' || row.status === 'idle') {
    return 'online';
  }
  return 'inactive';
}

/**
 * Partitions non-archived project rows into semantic groups with deterministic canonical ordering
 * inside every group. Empty groups are returned as empty arrays so views omit them cleanly.
 */
export function groupProjectRows(
  rows: SidebarPmRow[],
  opts?: { settledCounts?: Map<string, number> | Record<string, number> },
): ProjectListGroups {
  const attention: SidebarPmRow[] = [];
  const online: SidebarPmRow[] = [];
  const inactive: SidebarPmRow[] = [];

  const getSettled = (key: string): number => {
    const sc = opts?.settledCounts;
    if (!sc) return 0;
    if (sc instanceof Map) return sc.get(key) || 0;
    return sc[key] || 0;
  };

  for (const row of rows) {
    if (row.archived) continue;
    const grp = projectRowGroup(row, getSettled(row.key));
    if (grp === 'attention') attention.push(row);
    else if (grp === 'online') online.push(row);
    else inactive.push(row);
  }

  attention.sort(compareProjectRowsStable);
  online.sort(compareProjectRowsStable);
  inactive.sort(compareProjectRowsStable);

  return { attention, online, inactive };
}

const PROJECT_GROUP_PRIORITY: Record<ProjectListGroupKey, number> = {
  attention: 0,
  online: 1,
  inactive: 2,
};

function getSafeBrowserStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/**
 * Reads the persisted project list grouping mode (`'status' | 'machine'`).
 * Defaults safely to `'status'` when unset, invalid, or storage is unavailable.
 */
export function readProjectListGroupMode(storage?: Storage | null): ProjectListGroupMode {
  const s = getSafeBrowserStorage(storage);
  if (!s) return 'status';
  try {
    const raw = s.getItem(PROJECT_GROUP_MODE_STORAGE_KEY);
    return raw === 'machine' ? 'machine' : 'status';
  } catch {
    return 'status';
  }
}

/**
 * Persists the project list grouping mode to `localStorage`.
 */
export function writeProjectListGroupMode(
  storage: Storage | null | undefined,
  mode: ProjectListGroupMode,
): void {
  const s = getSafeBrowserStorage(storage);
  if (!s) return;
  try {
    s.setItem(PROJECT_GROUP_MODE_STORAGE_KEY, mode === 'machine' ? 'machine' : 'status');
  } catch {
    /* ignore storage quota/privacy failures */
  }
}

/**
 * Reads the persisted list of collapsed machine group keys.
 * Groups absent from this list default to expanded.
 */
export function readCollapsedMachineGroups(storage?: Storage | null): string[] {
  const s = getSafeBrowserStorage(storage);
  if (!s) return [];
  try {
    const raw = s.getItem(PROJECT_MACHINE_COLLAPSED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Persists collapsed machine group keys to `localStorage`.
 */
export function writeCollapsedMachineGroups(
  storage: Storage | null | undefined,
  keys: Iterable<string>,
): void {
  const s = getSafeBrowserStorage(storage);
  if (!s) return;
  try {
    const unique = Array.from(new Set(Array.from(keys).map((k) => k.trim()).filter(Boolean)));
    s.setItem(PROJECT_MACHINE_COLLAPSED_STORAGE_KEY, JSON.stringify(unique));
  } catch {
    /* ignore storage quota/privacy failures */
  }
}

/**
 * Returns true when the workspace has any remote machine context (at least one
 * non-archived remote project or configured `hc` remote machine), allowing the
 * "group by machine" control to surface while staying hidden on single-machine setups.
 */
export function hasRemoteProjectMachines(
  rows: SidebarPmRow[],
  machines: HcMachine[] = [],
): boolean {
  if (Array.isArray(machines) && machines.length > 0) return true;
  return rows.some((r) => !r.archived && Boolean(String(r.machine ?? '').trim()));
}

/**
 * Groups non-archived project rows by machine (`Local` first, then remote machines
 * sorted naturally by display label). Inside every machine group, rows preserve
 * flicker-free status priority (`attention` -> `online` -> `inactive`) and
 * deterministic canonical name ordering. Empty machine groups are omitted.
 */
export function groupProjectRowsByMachine(
  rows: SidebarPmRow[],
  opts?: {
    machines?: HcMachine[];
    lang?: Lang | string;
    settledCounts?: Map<string, number> | Record<string, number>;
  },
): ProjectMachineGroup[] {
  const machineList = Array.isArray(opts?.machines) ? opts.machines : [];
  const lang = normalizeLang(opts?.lang ?? 'en');
  const getSettled = (key: string): number => {
    const sc = opts?.settledCounts;
    if (!sc) return 0;
    if (sc instanceof Map) return sc.get(key) || 0;
    return sc[key] || 0;
  };

  const activeRows = rows.filter((r) => !r.archived);
  const allRemoteMachines = Array.from(
    new Set(activeRows.map((r) => String(r.machine ?? '').trim()).filter(Boolean)),
  );

  const buckets = new Map<string, SidebarPmRow[]>();
  for (const row of activeRows) {
    const rawMachine = String(row.machine ?? '').trim();
    const key = rawMachine || LOCAL_PROJECT_MACHINE_KEY;
    const list = buckets.get(key);
    if (list) list.push(row);
    else buckets.set(key, [row]);
  }

  const groups: ProjectMachineGroup[] = [];
  for (const [key, groupRows] of buckets.entries()) {
    const isLocal = key === LOCAL_PROJECT_MACHINE_KEY;
    const rawMachine = isLocal ? '' : key;

    groupRows.sort((a, b) => {
      const rankA = PROJECT_GROUP_PRIORITY[projectRowGroup(a, getSettled(a.key))];
      const rankB = PROJECT_GROUP_PRIORITY[projectRowGroup(b, getSettled(b.key))];
      if (rankA !== rankB) return rankA - rankB;
      return compareProjectRowsStable(a, b);
    });

    let attentionCount = 0;
    let onlineCount = 0;
    let inactiveCount = 0;
    for (const row of groupRows) {
      const grp = projectRowGroup(row, getSettled(row.key));
      if (grp === 'attention') attentionCount += 1;
      else if (grp === 'online') onlineCount += 1;
      else inactiveCount += 1;
    }

    let label: string;
    let fullLabel: string;
    let connectionState = 'local';
    if (isLocal) {
      label = t(lang, 'localMachine');
      fullLabel = label;
    } else {
      const tag = formatMachineTag(rawMachine, machineList, allRemoteMachines);
      label = tag.label || rawMachine;
      fullLabel = tag.full || rawMachine;
      const rec = machineList.find(
        (m) => m && (m.name === rawMachine || m.id === rawMachine || m.host === rawMachine),
      );
      connectionState = rec?.state || 'unknown';
    }

    groups.push({
      key,
      machine: rawMachine,
      isLocal,
      label,
      fullLabel,
      connectionState,
      attentionCount,
      onlineCount,
      inactiveCount,
      rows: groupRows,
    });
  }

  groups.sort((a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
    const labelCmp = a.label.localeCompare(b.label, undefined, {
      sensitivity: 'base',
      numeric: true,
    });
    if (labelCmp !== 0) return labelCmp;
    return a.key.localeCompare(b.key);
  });

  return groups;
}

function stripHostSuffix(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:[^@\s]+@)/, '')
    .replace(/:\d+$/, '')
    .replace(/\.(?:local|lan|internal|ts\.net)$/i, '')
    .trim();
}

function isIpLiteral(raw: string): boolean {
  const s = raw.trim();
  return IPV4_RE.test(s) || (s.includes(':') && /^[0-9a-fA-F:]+$/.test(s));
}

/**
 * Formats a compact, readable host tag for sidebar and mobile project rows:
 * - Prefers short human aliases over raw IP addresses (`host-a.local` -> `host-a`)
 * - Falls back to `.lastOctet` (or `c.d` when colliding) for IP-only hosts so project names
 *   never get squeezed down to 3 characters; full machine/IP is preserved in `full` for tooltips.
 */
export function formatMachineTag(
  machine: string | null | undefined,
  machines: HcMachine[] = [],
  peerMachines: string[] = [],
): MachineTagInfo {
  const raw = String(machine ?? '').trim();
  if (!raw) return { label: '', full: '' };

  const machineList = Array.isArray(machines) ? machines : [];
  const rec = machineList.find(
    (m) => m && (m.name === raw || m.id === raw || m.host === raw),
  );

  if (!isIpLiteral(raw)) {
    const clean = stripHostSuffix(raw);
    const short = clean.includes('.') ? clean.split('.')[0] : clean;
    const hostSuffix = rec?.host && rec.host !== raw ? ` (${rec.host})` : '';
    return {
      label: short || raw,
      full: `${raw}${hostSuffix}`,
    };
  }

  const hostCandidate = rec?.host ? stripHostSuffix(rec.host) : '';
  if (
    hostCandidate &&
    !isIpLiteral(hostCandidate) &&
    hostCandidate.toLowerCase() !== 'localhost'
  ) {
    const short = hostCandidate.includes('.') ? hostCandidate.split('.')[0] : hostCandidate;
    return {
      label: short,
      full: `${short} (${raw})`,
    };
  }

  const targetCandidate = rec?.target ? stripHostSuffix(rec.target) : '';
  if (
    targetCandidate &&
    !isIpLiteral(targetCandidate) &&
    targetCandidate.toLowerCase() !== 'localhost'
  ) {
    const short = targetCandidate.includes('.') ? targetCandidate.split('.')[0] : targetCandidate;
    return {
      label: short,
      full: `${short} (${raw})`,
    };
  }

  const m = IPV4_RE.exec(raw);
  if (m) {
    const lastOctet = m[4];
    const peerIps = new Set<string>();
    for (const p of peerMachines) {
      if (IPV4_RE.test(p) && p !== raw) peerIps.add(p);
    }
    for (const hm of machineList) {
      if (hm?.name && IPV4_RE.test(hm.name) && hm.name !== raw) peerIps.add(hm.name);
    }
    const collidesLast = [...peerIps].some((ip) => ip.endsWith(`.${lastOctet}`));
    return {
      label: collidesLast ? `${m[3]}.${m[4]}` : `.${lastOctet}`,
      full: raw,
    };
  }

  return { label: raw, full: raw };
}

/**
 * Formats a concise localized breakdown of a project's attention signals for tooltips and aria-labels.
 */
export function formatAttentionTooltip(
  attention: ProjectAttentionSummary | null | undefined,
  lang: Lang | string,
): string {
  if (!attention || attention.total <= 0) return '';
  const parts: string[] = [];
  if (attention.pmBlocked) {
    parts.push(t(lang, 'projectAttentionPmBlocked'));
  }
  if (attention.blockedTasks > 0) {
    parts.push(t(lang, 'projectAttentionBlockedTasks', attention.blockedTasks));
  }
  if (attention.blockedAgents > 0) {
    parts.push(t(lang, 'projectAttentionBlockedAgents', attention.blockedAgents));
  }
  return parts.join(' · ');
}

export function allPmRows(
  mergedInput: MergedPmState | PmStatePayload | null | undefined,
  terminals: HcTerminal[] = [],
): SidebarPmRow[] {
  if (!mergedInput) return [];
  const merged: MergedPmState =
    'tasks' in mergedInput && Array.isArray(mergedInput.pms)
      ? {
          lang: normalizeLang(mergedInput.lang),
          pms: mergedInput.pms,
          tasks: foldReviews(mergedInput.tasks),
          quick_sessions: Array.isArray(mergedInput.quick_sessions) ? mergedInput.quick_sessions : [],
          retired_parts: Array.isArray(mergedInput.retired_parts) ? mergedInput.retired_parts : [],
          events: Array.isArray(mergedInput.events) ? mergedInput.events : [],
        }
      : { lang: 'en', pms: [], tasks: [], quick_sessions: [], retired_parts: [], events: [] };

  const lastEventByPm = new Map<string, number>();
  for (const ev of merged.events) {
    if (!ev.pm) continue;
    const ms = eventTimeUtcMs(ev);
    if (ms > (lastEventByPm.get(ev.pm) || 0)) {
      lastEventByPm.set(ev.pm, ms);
    }
  }

  const allTerms = Array.isArray(terminals) ? terminals : [];
  const allTermsByAddr = new Map<string, HcTerminal>();
  const knownTermMachines = new Set<string>();
  const liveTerms: HcTerminal[] = [];
  for (const term of allTerms) {
    if (!term || !term.address) continue;
    allTermsByAddr.set(term.address, term);
    knownTermMachines.add(terminalMachineOf(term.address));
    if (term.state === 'live') {
      liveTerms.push(term);
    }
  }
  const liveByAddr = new Map<string, HcTerminal>(liveTerms.map((term) => [term.address, term]));

  const quickSessionAddrs = new Set<string>();
  for (const q of merged.quick_sessions) {
    if (!q) continue;
    const qMachine = String(q.machine ?? '').trim();
    const qAddr = normalizeTerminalAddrForMachine(qMachine, q.terminal || q.pane);
    if (qAddr) quickSessionAddrs.add(qAddr);
  }

  // Pre-index all registered + unregistered PM exact terminals and all task owners across PMs
  // so no PM terminal or other-project task terminal is ever misattributed.
  const exactPmTermByKey = new Map<string, HcTerminal | undefined>();
  const allPmTermAddresses = new Set<string>();
  const registeredNamedProjects = new Set<string>();
  const addRegisteredNamed = (m: string, val?: string | null) => {
    const clean = String(val ?? '').trim();
    if (!clean) return;
    registeredNamedProjects.add(`${m}\n${clean}`);
    const stripped = stripPmPrefixClean(clean);
    if (stripped) registeredNamedProjects.add(`${m}\n${stripped}`);
  };
  for (const pm of merged.pms) {
    const machine = String(pm.machine ?? '');
    const exactTerm = terminalFor({ ...pm, type: 'pm' }, terminals, machine);
    exactPmTermByKey.set(pm.name, exactTerm);
    if (exactTerm?.address) {
      allPmTermAddresses.add(exactTerm.address);
    }
    const lbl = projectDisplayName(pm) || pm.name;
    addRegisteredNamed(machine, pm.project || lbl);
    addRegisteredNamed(machine, lbl);
    addRegisteredNamed(machine, pm.slug);
    addRegisteredNamed(machine, stripPmPrefixClean(pm.sourceName));
    const bareName =
      machine && pm.name.startsWith(`${machine}/`) ? pm.name.slice(machine.length + 1) : pm.name;
    addRegisteredNamed(machine, stripPmPrefixClean(bareName));
  }

  // Pre-collect unregistered PM terminals so `allPmTermAddresses` is complete before child scans.
  const unregisteredPmTerms: Array<{ term: HcTerminal; machine: string; project: string }> = [];
  const seenUnregNamed = new Set<string>(registeredNamedProjects);
  const seenUnregAddrs = new Set<string>(allPmTermAddresses);
  for (const term of liveTerms) {
    const project = term.labels?.pm ? String(term.labels.pm).trim() : '';
    if (!project || seenUnregAddrs.has(term.address)) continue;
    const machine = terminalMachineOf(term.address);
    const sig = `${machine}\n${project}`;
    const strippedSig = `${machine}\n${stripPmPrefixClean(project)}`;
    if (seenUnregNamed.has(sig) || seenUnregNamed.has(strippedSig)) continue;
    seenUnregNamed.add(sig);
    seenUnregNamed.add(strippedSig);
    seenUnregAddrs.add(term.address);
    allPmTermAddresses.add(term.address);
    unregisteredPmTerms.push({ term, machine, project });
  }

  const allTaskOwnerByMachineLabel = new Map<string, { pmKey: string; open: boolean }>();
  const allTaskAddrOwner = new Map<string, { pmKey: string; open: boolean }>();
  const registerTaskOwnership = (
    pmKey: string,
    m: string,
    open: boolean,
    labels: Array<string | null | undefined>,
    panes: Array<string | null | undefined>,
  ) => {
    for (const val of labels) {
      const clean = String(val ?? '').trim();
      if (!clean) continue;
      const key = `${m}\n${clean}`;
      const prev = allTaskOwnerByMachineLabel.get(key);
      if (!prev || (!prev.open && open)) {
        allTaskOwnerByMachineLabel.set(key, { pmKey, open });
      }
    }
    for (const rawPane of panes) {
      const addr = normalizeTerminalAddrForMachine(m, rawPane);
      if (!addr || allPmTermAddresses.has(addr)) continue;
      const prev = allTaskAddrOwner.get(addr);
      if (!prev || (!prev.open && open)) {
        allTaskAddrOwner.set(addr, { pmKey, open });
      }
    }
  };
  for (const tk of merged.tasks) {
    if (!tk?.pm) continue;
    const m = String(tk.machine ?? '');
    const open = isOpenAttentionTask(tk);
    registerTaskOwnership(tk.pm, m, open, [tk.sourceId, tk.id], [tk.terminal || tk.pane]);
    if (tk.review) {
      const revOpen = open && isOpenAttentionTask(tk.review);
      registerTaskOwnership(
        tk.pm,
        m,
        revOpen,
        [tk.review.id, tk.review.sourceId],
        [tk.review.terminal || tk.review.pane],
      );
    }
  }
  for (const rtk of merged.retired_parts ?? []) {
    if (!rtk?.pm) continue;
    const m = String(rtk.machine ?? '');
    registerTaskOwnership(rtk.pm, m, false, [rtk.sourceId, rtk.id], [rtk.terminal || rtk.pane]);
  }
  for (const pm of merged.pms) {
    const m = String(pm.machine ?? '');
    for (const atk of Array.isArray(pm.archived_tasks) ? pm.archived_tasks : []) {
      if (!atk?.id) continue;
      const rawId = String(atk.id);
      const bareId = m && rawId.startsWith(`${m}/`) ? rawId.slice(m.length + 1) : rawId;
      const rec = atk as unknown as { sourceId?: string; terminal?: string; pane?: string };
      registerTaskOwnership(pm.name, m, false, [rec.sourceId, bareId, rawId], [rec.terminal || rec.pane]);
    }
  }

  const rows: SidebarPmRow[] = merged.pms.map((pm) => {
    const machine = String(pm.machine ?? '');
    const { terminal, exact } = terminalTargetFor({ ...pm, type: 'pm' }, terminals, machine);
    const exactPmTerm = exactPmTermByKey.get(pm.name);
    const status = pmLiveStatus(pm, terminals, merged.tasks);
    const pc = projectCounts(pm, merged.tasks);
    const ctx = contextTokens(pm.context_tokens);
    const compact = resolveCompactTokens(pm.compact_tokens ?? pm.rotate_tokens);
    const label = projectDisplayName(pm) || pm.name;

    // 1. PM-own blocked signal (without double-counting offline/stopped PM with waiting tasks)
    const rawPmStatus = String(pm.status ?? '').trim().toLowerCase();
    const pmOwnLiveStatus = exactPmTerm ? terminalLiveStatus(exactPmTerm) : null;
    const recordedPmAddr = normalizeTerminalAddrForMachine(machine, pm.terminal || pm.pane);
    const deadExactPmTerm = !exactPmTerm && recordedPmAddr ? allTermsByAddr.get(recordedPmAddr) : undefined;
    const pmExplicitlyOffline =
      !exactPmTerm &&
      (isOfflinePmStatus(rawPmStatus) || Boolean(deadExactPmTerm && deadExactPmTerm.state !== 'live'));
    const pmBlocked = exactPmTerm
      ? pmOwnLiveStatus === 'blocked' ||
        (pmOwnLiveStatus === 'unknown' && (rawPmStatus === 'blocked' || rawPmStatus === 'error')) ||
        pmRecoveryState(pm, exactPmTerm) === 'blocked'
      : !pmExplicitlyOffline &&
        (rawPmStatus === 'blocked' ||
          rawPmStatus === 'error' ||
          pmRecoveryState(pm, undefined) === 'blocked');

    // 2. Project tasks (only genuine unanswered blocked tasks wait on the user;
    //    `status=review` is worker -> PM internal handoff and never counts as "waiting on you")
    const pmTasks = merged.tasks.filter((tk) => tk.pm === pm.name && !tk.cleanup);
    const openTasks = pmTasks.filter(isOpenAttentionTask);

    const countedTaskIds = new Set<string>();
    const countedAddrs = new Set<string>();
    const ownedAddrs = new Set<string>();
    if (exactPmTerm?.address) {
      countedAddrs.add(exactPmTerm.address);
      ownedAddrs.add(exactPmTerm.address);
    }

    const markTaskCounted = (tk: FoldedTaskRecord) => {
      countedTaskIds.add(tk.id);
      if (tk.sourceId) countedTaskIds.add(tk.sourceId);
      if (tk.review?.id) countedTaskIds.add(tk.review.id);
      const tAddr = normalizeTerminalAddrForMachine(machine, tk.terminal || tk.pane);
      const rAddr = normalizeTerminalAddrForMachine(machine, tk.review?.terminal || tk.review?.pane);
      const liveTaskTerm = terminalFor({ ...tk, type: 'task' }, terminals, machine);
      if (tAddr) countedAddrs.add(tAddr);
      if (rAddr) countedAddrs.add(rAddr);
      if (liveTaskTerm?.address) countedAddrs.add(liveTaskTerm.address);
    };

    const unansweredBlocked = openTasks.filter((tk) => tk.status === 'blocked' && !tk.answered);
    for (const tk of unansweredBlocked) {
      markTaskCounted(tk);
    }
    const pmTasksLoaded = merged.tasks.some((tk) => tk.pm === pm.name);
    const ledgerWaiting =
      typeof pm.waiting === 'number'
        ? pm.waiting
        : pmTasksLoaded
          ? unansweredBlocked.length
          : pc.waiting;
    const blockedTasks = Math.max(unansweredBlocked.length, ledgerWaiting);

    // Exclude zombie terminals from closed tasks' helpers as well.
    for (const tk of pmTasks) {
      if (isOpenAttentionTask(tk)) continue;
      for (const h of Array.isArray(tk.helpers) ? tk.helpers : []) {
        const hAddr = normalizeTerminalAddrForMachine(machine, h?.terminal || h?.pane);
        if (hAddr) countedAddrs.add(hAddr);
      }
    }

    // 3. Index open tasks' terminals and helpers (including cross-machine `--on <remote>` addresses)
    const openTaskByLabel = new Map<string, FoldedTaskRecord>();
    const openTaskByAddr = new Map<string, FoldedTaskRecord>();
    for (const tk of openTasks) {
      if (tk.sourceId) openTaskByLabel.set(tk.sourceId, tk);
      if (tk.id) openTaskByLabel.set(tk.id, tk);

      const tAddr = normalizeTerminalAddrForMachine(machine, tk.terminal || tk.pane);
      const liveTaskTerm = terminalFor({ ...tk, type: 'task' }, terminals, machine);
      const reviewIsOpen = Boolean(tk.review && isOpenAttentionTask(tk.review));
      const rAddr = normalizeTerminalAddrForMachine(machine, tk.review?.terminal || tk.review?.pane);
      if (reviewIsOpen && tk.review) {
        if (tk.review.id) openTaskByLabel.set(tk.review.id, tk);
        if (tk.review.sourceId) openTaskByLabel.set(tk.review.sourceId, tk);
      } else if (rAddr) {
        // Finished review child terminal must never trigger blocked attention via step 3c.
        countedAddrs.add(rAddr);
      }
      for (const a of [tAddr, reviewIsOpen ? rAddr : '', liveTaskTerm?.address]) {
        if (a && !allPmTermAddresses.has(a)) {
          openTaskByAddr.set(a, tk);
          ownedAddrs.add(a);
        }
      }
    }

    const belongsViaParent = (term: HcTerminal, stopAtUnownedTask = false): boolean => {
      let cur = resolveParentAddr(term, liveByAddr);
      const seen = new Set<string>([term.address]);
      for (let hops = 0; hops < 8 && cur && !seen.has(cur); hops += 1) {
        if (ownedAddrs.has(cur)) return true;
        if (allPmTermAddresses.has(cur) && cur !== exactPmTerm?.address) return false;
        const curOwner = allTaskAddrOwner.get(cur);
        if (curOwner && !curOwner.open) return false;
        seen.add(cur);
        const parentTerm = liveByAddr.get(cur);
        if (stopAtUnownedTask && parentTerm?.labels?.task && String(parentTerm.labels.task).trim()) {
          return false;
        }
        if (!parentTerm?.parent) break;
        cur = resolveParentAddr(parentTerm, liveByAddr);
      }
      return false;
    };

    let blockedAgents = 0;
    let activeAgents = 0;
    let firstBlockedAgentThreadId: string | null = null;
    const countedActiveAddrs = new Set<string>();

    // 3a. Match live worker / reviewer terminals to open tasks (same-machine AND cross-machine `--on`)
    for (const term of liveTerms) {
      if (allPmTermAddresses.has(term.address)) continue;
      const termMachine = terminalMachineOf(term.address);
      const taskLabel = term.labels?.task ? String(term.labels.task).trim() : '';
      let matchedTask = openTaskByAddr.get(term.address);
      if (!matchedTask && taskLabel) {
        if (termMachine === machine) {
          matchedTask = openTaskByLabel.get(taskLabel);
        } else if (
          openTaskByLabel.has(taskLabel) &&
          !allTaskOwnerByMachineLabel.has(`${termMachine}\n${taskLabel}`) &&
          belongsViaParent(term)
        ) {
          matchedTask = openTaskByLabel.get(taskLabel);
        }
      }
      if (!matchedTask) continue;

      ownedAddrs.add(term.address);
      const tStatus = terminalLiveStatus(term);
      if (tStatus === 'working' && !countedActiveAddrs.has(term.address)) {
        countedActiveAddrs.add(term.address);
        activeAgents += 1;
      } else if (
        tStatus === 'blocked' &&
        !countedTaskIds.has(matchedTask.id) &&
        !countedAddrs.has(term.address)
      ) {
        countedTaskIds.add(matchedTask.id);
        countedAddrs.add(term.address);
        blockedAgents += 1;
        if (!firstBlockedAgentThreadId) {
          firstBlockedAgentThreadId = matchedTask.id;
        }
      }
    }

    // 3b. Match live (non-ended) helpers attached to PM or open tasks
    const helperEntries: Array<{ helper: HelperEntry; ownerTaskId: string | null }> = [];
    for (const h of Array.isArray(pm.helpers) ? pm.helpers : []) {
      if (h) helperEntries.push({ helper: h, ownerTaskId: h.for_task || null });
    }
    for (const tk of openTasks) {
      for (const h of Array.isArray(tk.helpers) ? tk.helpers : []) {
        if (h) helperEntries.push({ helper: h, ownerTaskId: h.for_task || tk.id });
      }
    }
    for (const { helper, ownerTaskId } of helperEntries) {
      const hAddr = normalizeTerminalAddrForMachine(machine, helper.terminal || helper.pane);
      const ownerTaskInfo = ownerTaskId
        ? allTaskOwnerByMachineLabel.get(`${machine}\n${ownerTaskId}`)
        : undefined;
      if (isEndedHelper(helper) || (ownerTaskInfo && !ownerTaskInfo.open)) {
        if (hAddr) countedAddrs.add(hAddr);
        continue;
      }
      const hTerm = hAddr ? liveByAddr.get(hAddr) : undefined;
      if (hAddr) ownedAddrs.add(hAddr);
      let hStatus: LiveStatus | null = null;
      if (hTerm) {
        hStatus = terminalLiveStatus(hTerm);
      } else if (!helper.offline) {
        const deadHTerm = hAddr ? allTermsByAddr.get(hAddr) : undefined;
        const hMachine = hAddr ? terminalMachineOf(hAddr) : machine;
        const missingFromLiveSnapshot = Boolean(
          hAddr && (deadHTerm || knownTermMachines.has(hMachine)),
        );
        if (!missingFromLiveSnapshot) {
          const rawH = String(helper.live_state || helper.status || '').toLowerCase();
          if (rawH === 'blocked' || rawH === 'error') hStatus = 'blocked';
          else if (rawH === 'working') hStatus = 'working';
        }
      }
      const dedupeKey = hAddr || `helper:${helper.name}:${ownerTaskId || ''}`;
      if (hStatus === 'working' && !countedActiveAddrs.has(dedupeKey)) {
        countedActiveAddrs.add(dedupeKey);
        activeAgents += 1;
      } else if (hStatus === 'blocked' && !countedAddrs.has(dedupeKey)) {
        countedAddrs.add(dedupeKey);
        blockedAgents += 1;
        if (!firstBlockedAgentThreadId && ownerTaskId) {
          const resolvedTask = openTasks.find(
            (tk) => tk.id === ownerTaskId || tk.sourceId === ownerTaskId,
          );
          if (resolvedTask) firstBlockedAgentThreadId = resolvedTask.id;
        }
      }
    }

    // 3c. Catch ad-hoc live subagents/helpers parented under this PM (including cross-machine) or carrying `labels.pm`
    const aliases = buildPmAliases(pm, label);
    for (const term of liveTerms) {
      if (
        allPmTermAddresses.has(term.address) ||
        countedAddrs.has(term.address) ||
        quickSessionAddrs.has(term.address)
      ) {
        continue;
      }
      const addrOwner = allTaskAddrOwner.get(term.address);
      if (addrOwner && (addrOwner.pmKey !== pm.name || !addrOwner.open)) continue;
      const termMachine = terminalMachineOf(term.address);
      const taskLabel = term.labels?.task ? String(term.labels.task).trim() : '';
      // Task terminals (`labels.task`) are accounted for exclusively in step 3a against open tasks;
      // skipping them here prevents >24h done/merged/abandoned terminals rolled out of `state.tasks`
      // (or paused tasks) from being resurrected via parent fallback.
      if (taskLabel) continue;
      const helperTaskLabel = term.labels?.['helper.task']
        ? String(term.labels['helper.task']).trim()
        : '';
      if (helperTaskLabel) {
        const owner = allTaskOwnerByMachineLabel.get(`${termMachine}\n${helperTaskLabel}`);
        if (owner && (owner.pmKey !== pm.name || !owner.open)) continue;
      }
      const termPmLabel = String(term.labels?.pm ?? '').trim().toLowerCase();
      const termPmStripped = stripPmPrefixClean(termPmLabel).toLowerCase();
      const matchedByPmLabel = Boolean(
        termMachine === machine &&
          termPmLabel &&
          (aliases.has(termPmLabel) || aliases.has(termPmStripped)),
      );
      if (!belongsViaParent(term, true) && !matchedByPmLabel) continue;

      const tStatus = terminalLiveStatus(term);
      if (tStatus === 'working' && !countedActiveAddrs.has(term.address)) {
        countedActiveAddrs.add(term.address);
        activeAgents += 1;
      } else if (tStatus === 'blocked') {
        countedAddrs.add(term.address);
        blockedAgents += 1;
      }
    }

    const firstThreadId = unansweredBlocked[0]?.id ?? firstBlockedAgentThreadId ?? null;

    const attention: ProjectAttentionSummary = {
      total: (pmBlocked ? 1 : 0) + blockedTasks + blockedAgents,
      pmBlocked,
      blockedTasks,
      blockedAgents,
      firstThreadId,
    };

    return {
      key: pm.name,
      name: pm.name,
      label,
      project: pm.project || label,
      repo: pm.repo || '',
      machine,
      terminal: terminal ?? null,
      exact,
      status,
      waiting: ledgerWaiting,
      working: typeof pm.working === 'number' ? pm.working : pc.working,
      review: pc.review,
      activeAgents,
      attention,
      archived: pm.archived ?? null,
      contextTokens: ctx,
      compactTokens: compact,
      contextLevel: pmContextLevel(ctx, compact),
      lastEventAtMs: lastEventByPm.get(pm.name) || 0,
      pm,
    };
  });

  // Also include unregistered live terminals carrying `labels.pm`, aggregating any live
  // child terminals parented under that PM (or carrying matching same-machine `labels.pm`)
  // so blocked workers surface immediately even before remote ledger snapshots arrive.
  for (const { term, machine, project } of unregisteredPmTerms) {
    const status = terminalLiveStatus(term);
    const pmBlocked = status === 'blocked';
    const unregAliases = new Set<string>([
      project.toLowerCase(),
      stripPmPrefixClean(project).toLowerCase(),
    ]);

    const childOfUnreg = (candidate: HcTerminal): boolean => {
      let cur = resolveParentAddr(candidate, liveByAddr);
      const seen = new Set<string>([candidate.address]);
      for (let hops = 0; hops < 8 && cur && !seen.has(cur); hops += 1) {
        if (cur === term.address) return true;
        if (allPmTermAddresses.has(cur)) return false;
        seen.add(cur);
        const parentTerm = liveByAddr.get(cur);
        if (!parentTerm?.parent) break;
        cur = resolveParentAddr(parentTerm, liveByAddr);
      }
      return false;
    };

    let blockedAgents = 0;
    let activeAgents = 0;
    for (const candidate of liveTerms) {
      if (
        allPmTermAddresses.has(candidate.address) ||
        allTaskAddrOwner.has(candidate.address) ||
        quickSessionAddrs.has(candidate.address)
      ) {
        continue;
      }
      const candMachine = terminalMachineOf(candidate.address);
      const candTaskLabel = candidate.labels?.task ? String(candidate.labels.task).trim() : '';
      if (candTaskLabel && allTaskOwnerByMachineLabel.has(`${candMachine}\n${candTaskLabel}`)) {
        continue;
      }
      const candPmLabel = String(candidate.labels?.pm ?? '').trim().toLowerCase();
      const candPmStripped = stripPmPrefixClean(candPmLabel).toLowerCase();
      const matchedLabel = Boolean(
        candMachine === machine &&
          candPmLabel &&
          (unregAliases.has(candPmLabel) || unregAliases.has(candPmStripped)),
      );
      if (!childOfUnreg(candidate) && !matchedLabel) continue;

      const cStatus = terminalLiveStatus(candidate);
      if (cStatus === 'working') activeAgents += 1;
      else if (cStatus === 'blocked') blockedAgents += 1;
    }

    rows.push({
      key: `terminal:${term.address}`,
      name: project,
      label: project,
      project,
      repo: term.cwd || '',
      machine,
      terminal: term,
      exact: true,
      unregistered: true,
      status,
      waiting: 0,
      working: 0,
      review: 0,
      activeAgents,
      attention: {
        total: (pmBlocked ? 1 : 0) + blockedAgents,
        pmBlocked,
        blockedTasks: 0,
        blockedAgents,
        firstThreadId: null,
      },
      archived: null,
      contextTokens: 0,
      compactTokens: DEFAULT_COMPACT_TOKENS,
      contextLevel: 'none',
      lastEventAtMs: term.status_ms || term.created_ms || 0,
      pm: null,
    });
  }

  // Deterministic stable sort — never re-orders on transient working/done/idle flips or heartbeats.
  rows.sort(compareProjectRowsStable);

  return rows;
}

export function splitArchived(rows: SidebarPmRow[]): { active: SidebarPmRow[]; archived: SidebarPmRow[] } {
  return {
    active: rows.filter((r) => !r.archived),
    archived: rows
      .filter((r) => Boolean(r.archived))
      .sort(
        (a, b) =>
          String(b.archived).localeCompare(String(a.archived)) ||
          compareProjectRowsStable(a, b),
      ),
  };
}

export interface BoardSummary {
  projects: number;
  running: number;
  working: number;
  review: number;
  waiting: number;
  blocked: number;
  unclaimed: number;
  conclusion: string;
}

export function computeBoardSummary(
  mergedInput: MergedPmState | PmStatePayload | null | undefined,
  terminals: HcTerminal[] = [],
): BoardSummary {
  if (!mergedInput) {
    return {
      projects: 0,
      running: 0,
      working: 0,
      review: 0,
      waiting: 0,
      blocked: 0,
      unclaimed: 0,
      conclusion: t('en', 'conclusion', []),
    };
  }

  const lang = normalizeLang(mergedInput.lang);
  const pms = Array.isArray(mergedInput.pms) ? mergedInput.pms : [];
  const activePms = pms.filter((p) => !p?.archived);
  const allPmNames = new Set(pms.map((p) => p?.name).filter(Boolean));
  const tasks = foldReviews(Array.isArray(mergedInput.tasks) ? mergedInput.tasks : []);

  let working = 0;
  let running = 0;
  let review = 0;
  let waiting = 0;
  const waitingByPm: Array<{ name: string; count: number }> = [];

  for (const pm of activePms) {
    const pc = projectCounts(pm, tasks);
    working += pc.working;
    review += pc.review;
    waiting += pc.waiting;
    if (pc.waiting > 0) {
      waitingByPm.push({
        name: projectDisplayName(pm) || t(lang, 'unassigned'),
        count: pc.waiting,
      });
    }

    const pmTasks = tasks.filter((tk) => tk.pm === pm.name && tk.status === 'in_progress' && !disconnected(tk));
    for (const tk of pmTasks) {
      const term = terminalFor({ ...tk, type: 'task' }, terminals, tk.machine);
      if (term ? terminalRawStatus(term).state === 'working' : true) {
        running += 1;
      }
    }
  }

  const unclaimed = tasks.filter(
    (tk) => (!tk.pm || !allPmNames.has(tk.pm)) && tk.status === 'blocked' && !tk.answered,
  ).length;

  const conclusion = t(
    lang,
    'conclusion',
    waitingByPm.map(({ name, count }) => t(lang, 'waitingForProject', name, count)),
  );

  return {
    projects: activePms.length,
    running,
    working,
    review,
    waiting,
    blocked: waiting,
    unclaimed,
    conclusion,
  };
}

// ---- Topology Graph Geometry & Cubic Bezier SVG Paths -----------------------

export const BOARD_BUNDLES = ['blocked', 'in_progress', 'proposed', 'paused'] as const;
export const BOARD_ENDED = ['done', 'merged', 'released'] as const;
export const BOARD_DROPPED = ['abandoned', 'cancelled'] as const;

export function boardGroups(tasks: FoldedTaskRecord[] = []): {
  bundles: Array<{ status: string; tasks: FoldedTaskRecord[] }>;
  ended: FoldedTaskRecord[];
  dropped: FoldedTaskRecord[];
} {
  const newestFirst = (a: TaskRecord, b: TaskRecord) => String(b.updated ?? '').localeCompare(String(a.updated ?? ''));
  const bundleRank = (st: string) => {
    const idx = BOARD_BUNDLES.indexOf(st as (typeof BOARD_BUNDLES)[number]);
    return idx >= 0 ? idx : BOARD_BUNDLES.length;
  };
  const workingSubRank = (tk: FoldedTaskRecord) => {
    if (isPostGateTask(tk)) return 0;
    if (tk.status === 'review') return 1;
    if (tk.status === 'blocked' && tk.answered) return 2;
    return 3;
  };

  const bundles: Array<{ status: string; tasks: FoldedTaskRecord[] }> = [];
  const ended: FoldedTaskRecord[] = [];
  const dropped: FoldedTaskRecord[] = [];

  for (const tk of tasks) {
    if (BOARD_ENDED.includes(tk.status as (typeof BOARD_ENDED)[number])) {
      ended.push(tk);
    } else if (BOARD_DROPPED.includes(tk.status as (typeof BOARD_DROPPED)[number])) {
      dropped.push(tk);
    } else {
      const rawSt = tk.status || '';
      const bucketSt = rawSt === 'review' || (rawSt === 'blocked' && tk.answered) ? 'in_progress' : rawSt;
      let bundle = bundles.find((b) => b.status === bucketSt);
      if (!bundle) {
        bundle = { status: bucketSt, tasks: [] };
        bundles.push(bundle);
      }
      bundle.tasks.push(tk);
    }
  }

  const workingBundle = bundles.find((b) => b.status === 'in_progress');
  if (workingBundle) {
    workingBundle.tasks.sort((a, b) => workingSubRank(a) - workingSubRank(b) || newestFirst(a, b));
  }
  bundles.sort((a, b) => bundleRank(a.status) - bundleRank(b.status));

  return {
    bundles,
    ended: ended.sort(newestFirst),
    dropped: dropped.sort(newestFirst),
  };
}

export interface TopologyHubNode {
  id: 'you';
  type: 'hub';
  title: string;
  waiting: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TopologyMachineChip {
  machine: string;
  number: number;
  title: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TopologyPmNode {
  id: string;
  type: 'pm';
  name: string;
  title: string;
  repo: string;
  machine: string;
  machineNumber: number | null;
  liveStatus: LiveStatus;
  exact: boolean;
  clickable: boolean;
  terminalAddress: string;
  agent: string;
  waiting: number;
  colorToken: ReturnType<typeof pmColor>;
  latest: string;
  x: number;
  y: number;
  w: number;
  h: number;
  pm: PmRecord;
}

export interface TopologyTaskNode {
  id: string;
  type: 'task';
  taskId: string;
  pm: string;
  machine: string;
  number: number | null;
  title: string;
  status: string;
  statusText: string;
  liveWorking: boolean;
  offline: boolean;
  closed: boolean;
  answered: boolean;
  branch: string;
  commit: string;
  latest: string;
  updated: string;
  clickable: boolean;
  terminalAddress: string;
  agentKind?: string;
  agentModel?: string;
  parent?: string | null;
  dependsOn?: string[];
  hasReview?: boolean;
  contextTokens?: number | null;
  entry?: boolean;
  time?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  raw: FoldedTaskRecord;
}

export interface TopologyLabelRow {
  id: string;
  type: 'label' | 'day';
  pm: string;
  status?: string;
  title: string;
  count?: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TopologyJunctionNode {
  id: string;
  type: 'junction';
  pm: string;
  status: string;
  members: string[];
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TopologyEndedNode {
  id: string;
  type: 'ended';
  pm: string;
  count: number;
  dropped: number;
  open: boolean;
  showDropped: boolean;
  recent: string[];
  x: number;
  y: number;
  w: number;
  h: number;
}

export type TopologyRow =
  | TopologyHubNode
  | TopologyPmNode
  | TopologyTaskNode
  | TopologyLabelRow
  | TopologyJunctionNode
  | TopologyEndedNode;

export type WirePoint = [number, number];

export interface TopologyWire {
  id: string;
  pm: string;
  from: string;
  to: string;
  points: [WirePoint, WirePoint, WirePoint, WirePoint];
  d: string;
  straight: boolean;
  active: boolean;
  ended?: boolean;
  trunk?: string;
  members?: string[];
}

export interface TopologyGuide {
  id: string;
  pm: string;
  x: number;
  y: number;
  h: number;
}

export interface TopologyGraphLayout {
  width: number;
  height: number;
  scale: number;
  wide: boolean;
  pmX: number;
  taskX: number;
  hub: TopologyHubNode | null;
  machines: TopologyMachineChip[];
  pmNodes: TopologyPmNode[];
  taskNodes: TopologyTaskNode[];
  rows: TopologyRow[];
  wires: TopologyWire[];
  guides: TopologyGuide[];
  routes: Record<string, string[]>;
}

function roundCoord(n: number): number {
  return Math.round(n * 100) / 100;
}

export function formatCubicBezierPath(points: [WirePoint, WirePoint, WirePoint, WirePoint]): string {
  const [[x1, y1], [cx1, cy1], [cx2, cy2], [x2, y2]] = points;
  return `M ${roundCoord(x1)} ${roundCoord(y1)} C ${roundCoord(cx1)} ${roundCoord(cy1)}, ${roundCoord(cx2)} ${roundCoord(cy2)}, ${roundCoord(x2)} ${roundCoord(y2)}`;
}

/**
 * Computes the complete topology graph geometry (`Hub -> PM -> Bundle Junction -> Task`),
 * scaling vertically in `[0.6, 1.0]` when needed and generating exact cubic Bezier SVG `d="M ... C ..."` paths.
 */
export function layoutTopologyGraph(
  scopedInput: MergedPmState | PmStatePayload,
  terminals: HcTerminal[] = [],
  width: number = 980,
  height: number = 640,
  view: {
    open?: string[];
    dropped?: string[];
    today?: string;
    fitHeight?: boolean;
    lang?: Lang;
  } = {},
): TopologyGraphLayout {
  const state: MergedPmState =
    'lang' in scopedInput && Array.isArray(scopedInput.pms)
      ? {
          home: scopedInput.home,
          project: typeof scopedInput.project === 'string' ? scopedInput.project : undefined,
          lang: normalizeLang(view.lang ?? scopedInput.lang),
          pms: scopedInput.pms,
          tasks: foldReviews(scopedInput.tasks),
          quick_sessions: Array.isArray(scopedInput.quick_sessions) ? scopedInput.quick_sessions : [],
          events: Array.isArray(scopedInput.events) ? scopedInput.events : [],
        }
      : { lang: normalizeLang(view.lang ?? 'en'), pms: [], tasks: [], quick_sessions: [], events: [] };

  const safeW = Math.max(560, Number(width) || 980);
  const safeH = Math.max(320, Number(height) || 640);
  const wide = safeW >= 1300;
  const lang = state.lang;
  const today = view.today || todayDateString();
  const yesterday = previousDay(today);

  const computeAtScale = (scale: number, openList: string[], showDroppedList: string[]): TopologyGraphLayout => {
    const rows: TopologyRow[] = [];
    const pmNodes: TopologyPmNode[] = [];
    const taskNodes: TopologyTaskNode[] = [];
    const guides: TopologyGuide[] = [];
    const wires: TopologyWire[] = [];
    const routes: Record<string, string[]> = {};

    const hasHub = !state.project;
    const totalWaiting = state.tasks.filter((tk) => tk.status === 'blocked' && !tk.answered).length;
    const hubNode: TopologyHubNode | null = hasHub
      ? {
          id: 'you',
          type: 'hub',
          title: 'dudu',
          waiting: totalWaiting,
          x: 0,
          y: 0,
          w: wide ? 176 : 148,
          h: 148,
        }
      : null;

    if (hubNode) rows.push(hubNode);

    const groups: PmRecord[] = [...state.pms];
    for (const tk of state.tasks) {
      if (!groups.some((p) => (p.name || '') === (tk.pm || ''))) {
        groups.push({
          name: tk.pm || '',
          sourceName: tk.sourcePm,
          machine: tk.machine,
          project: '',
          repo: '',
          status: 'offline',
        });
      }
    }

    const fit = Math.min(1, (safeW - 560) / 420);
    const pw = wide ? 260 : 168 + Math.round(46 * fit);
    const hubW = hubNode ? hubNode.w : 0;
    const px = hasHub ? hubW + (wide ? 150 : 20 + Math.round(64 * fit)) : 0;
    const reach = hasHub ? (wide ? 120 : 32 + Math.round(52 * fit)) : wide ? 200 : 56 + Math.round(104 * fit);
    const tx = px + pw + reach;
    const fork = tx - Math.min(44, Math.round(reach * 0.4));

    const rowHeight = wide ? 36 : 32;
    const rowGap = 4;
    const labelHeight = 18;
    const bundleGap = 10;
    const laneGap = wide ? 14 : 10;
    const endedHeight = rowHeight + 6;
    const entryHeight = 26;
    const dayHeight = 20;

    const machines: TopologyMachineChip[] = [...new Set(groups.map((p) => p.machine || ''))].map(
      (machine, i) => ({
        machine,
        number: i + 1,
        title: machine || t(lang, 'localMachine'),
        label: '',
        x: 0,
        y: 0,
        w: 0,
        h: 0,
      }),
    );

    let chipX = lang === 'zh' ? 54 : 82;
    let chipY = 0;
    for (const m of machines) {
      m.label = `${machines.length > 1 ? `${m.number} · ` : ''}${m.title}`;
      m.w = Math.min(
        pw,
        16 + [...m.label].reduce((acc, ch) => acc + ((ch.codePointAt(0) ?? 0) > 255 ? 11 : 6.6), 0),
      );
      if (chipX + m.w > pw) {
        chipX = 0;
        chipY += 22;
      }
      m.x = px + chipX;
      m.y = chipY * scale;
      m.h = 18 * scale;
      chipX += m.w + 8;
    }

    const bodyTop = Math.max(28, chipY + 26);
    let y = bodyTop;

    interface PendingLink {
      id: string;
      owner: TopologyPmNode;
      from: { id: string; x: number; y: number; w: number; h: number };
      to: { id: string; x: number; y: number; w: number; h: number };
      active: boolean;
      ended?: boolean;
      trunk?: string;
      members?: string[];
    }
    const links: PendingLink[] = [];

    for (const p of groups) {
      const pmKey = p.name || '';
      const pmTasks = state.tasks.filter((tk) => (tk.pm || '') === pmKey);
      const parts = boardGroups(pmTasks);
      const latestEv = [...state.events].reverse().find((e) => e.pm === pmKey);
      const { terminal: pmTerm, exact: pmExact } = terminalTargetFor({ ...p, type: 'pm' }, terminals, p.machine);
      const liveSt = pmLiveStatus(p, terminals, pmTasks);
      const pmWaiting = pmTasks.filter((tk) => tk.status === 'blocked' && !tk.answered).length;

      const pmNode: TopologyPmNode = {
        id: `pm:${pmKey}`,
        type: 'pm',
        name: pmKey,
        title: projectDisplayName(p) || t(lang, 'noPm'),
        repo: p.repo || '',
        machine: p.machine || '',
        machineNumber:
          machines.length > 1 ? (machines.find((m) => m.machine === (p.machine || ''))?.number ?? null) : null,
        liveStatus: liveSt,
        exact: pmExact,
        clickable: Boolean(pmTerm),
        terminalAddress: pmTerm?.address ?? '',
        agent: String(p.kind ?? p.agent ?? ''),
        waiting: pmWaiting,
        colorToken: pmColor(pmKey),
        latest: String(latestEv?.text ?? ''),
        x: px,
        y,
        w: pw,
        h: 48,
        pm: p,
      };
      rows.push(pmNode);
      pmNodes.push(pmNode);

      const top = y;
      let bottom = y;
      const anchors: number[] = [];

      const buildTaskNode = (tk: FoldedTaskRecord, yPos: number, hVal: number, xPos: number, entry?: boolean, time?: string): TopologyTaskNode => {
        const tTerm = terminalFor({ ...tk, type: 'task' }, terminals, tk.machine);
        const isOff = disconnected(tk);
        const isClosed = isClosedTask(tk);
        const isAns = tk.status === 'blocked' && Boolean(tk.answered);
        const revWork = reviewWorking(tk, terminals);
        const ownWork =
          !isOff &&
          tk.status === 'in_progress' &&
          (tTerm ? terminalRawStatus(tTerm).state === 'working' : false);
        const liveWork = ownWork || revWork;
        const cleaned = cleanTaskLog(typeof tk.latest === 'string' ? tk.latest : '');

        let stText: string;
        if (tk.cleanup) stText = t(lang, 'cleanup');
        else if (isOff) stText = t(lang, isClosed ? 'closedReattach' : 'disconnected');
        else if (tk.status === 'blocked') stText = t(lang, isAns ? 'answered' : 'blockedWaiting');
        else if (liveWork && tk.status === 'in_progress') stText = t(lang, 'workingNow');
        else stText = t(lang, tk.status || 'in_progress');

        const agentKind = String(
          tk.worker?.kind ||
            (typeof (tk as Record<string, unknown>).kind === 'string'
              ? (tk as Record<string, unknown>).kind
              : '') ||
            (typeof tTerm?.status?.app === 'string' ? tTerm.status.app : '') ||
            p.kind ||
            '',
        ).trim();
        const agentModel = String(
          tk.worker?.model ||
            (typeof (tk as Record<string, unknown>).model === 'string'
              ? (tk as Record<string, unknown>).model
              : '') ||
            p.model ||
            '',
        ).trim();
        const parentVal =
          typeof tk.parent === 'string' && tk.parent.trim() ? tk.parent.trim() : null;
        const dependsOnVal = Array.isArray(tk.depends_on)
          ? tk.depends_on.map((d) => String(d).trim()).filter(Boolean)
          : [];

        return {
          id: `task:${tk.id}`,
          type: 'task',
          taskId: tk.id,
          pm: pmKey,
          machine: tk.machine || '',
          number: taskNumber(tk),
          title: tk.title || tk.sourceId || tk.id,
          status: tk.status || 'in_progress',
          statusText: stText,
          liveWorking: liveWork,
          offline: isOff,
          closed: isClosed,
          answered: isAns,
          branch: String(tk.branch ?? ''),
          commit: cleaned.commit || String(tk.commit ?? '').slice(0, 7),
          latest: cleaned.text,
          updated: String(tk.updated ?? ''),
          clickable: Boolean(tTerm),
          terminalAddress: tTerm?.address ?? '',
          ...(agentKind ? { agentKind } : {}),
          ...(agentModel ? { agentModel } : {}),
          ...(parentVal ? { parent: parentVal } : {}),
          ...(dependsOnVal.length > 0 ? { dependsOn: dependsOnVal } : {}),
          ...(tk.review ? { hasReview: true } : {}),
          ...(typeof tk.context_tokens === 'number' ? { contextTokens: tk.context_tokens } : {}),
          ...(entry ? { entry: true } : {}),
          ...(time ? { time } : {}),
          x: xPos,
          y: yPos,
          w: safeW - xPos,
          h: hVal,
          raw: tk,
        };
      };

      for (const bundle of parts.bundles) {
        const bundleTitle = ['blocked', 'review', 'in_progress', 'proposed'].includes(bundle.status)
          ? t(lang, `thread_${bundle.status}`)
          : t(lang, bundle.status);

        rows.push({
          id: `label:${pmKey}:${bundle.status}`,
          type: 'label',
          pm: pmKey,
          status: bundle.status,
          title: bundleTitle,
          count: bundle.tasks.length,
          x: tx + 2,
          y,
          w: safeW - tx - 2,
          h: labelHeight,
        });
        y += labelHeight + 4;

        const members = bundle.tasks.map((tk) => {
          const tNode = buildTaskNode(tk, y, rowHeight, tx);
          rows.push(tNode);
          taskNodes.push(tNode);
          y += rowHeight + rowGap;
          return tNode;
        });

        bottom = y - rowGap;
        y = bottom + bundleGap + 4;
        anchors.push(members[0].y + rowHeight / 2, members[members.length - 1].y + rowHeight / 2);

        const isTaskEligibleWireActive = (m: TopologyTaskNode) =>
          (m.status === 'in_progress' || m.status === 'review') && m.liveWorking;

        if (members.length === 1) {
          const m = members[0];
          links.push({
            id: m.id,
            owner: pmNode,
            from: pmNode,
            to: m,
            active: isTaskEligibleWireActive(m),
          });
          routes[m.id] = [m.id];
        } else {
          const middle = (members[0].y + members[members.length - 1].y + rowHeight) / 2;
          const trunkId = `trunk:${pmKey}:${bundle.status}`;
          const junction: TopologyJunctionNode = {
            id: `junction:${pmKey}:${bundle.status}`,
            type: 'junction',
            pm: pmKey,
            status: bundle.status,
            members: members.map((m) => m.id),
            x: fork - 3,
            y: middle - 3,
            w: 6,
            h: 6,
          };
          rows.push(junction);
          links.push({
            id: trunkId,
            owner: pmNode,
            from: pmNode,
            to: junction,
            active: members.some(isTaskEligibleWireActive),
            members: junction.members,
          });
          for (const m of members) {
            links.push({
              id: m.id,
              owner: pmNode,
              from: junction,
              to: m,
              active: isTaskEligibleWireActive(m),
              trunk: trunkId,
            });
            routes[m.id] = [trunkId, m.id];
          }
        }
      }

      if (parts.ended.length || parts.dropped.length) {
        const expanded = openList.includes(pmKey);
        const showingDropped = showDroppedList.includes(pmKey);
        const endedNode: TopologyEndedNode = {
          id: `ended:${pmKey}`,
          type: 'ended',
          pm: pmKey,
          count: parts.ended.length,
          dropped: parts.dropped.length,
          open: expanded,
          showDropped: showingDropped,
          recent: parts.ended.slice(0, 3).map((tk) => tk.title || tk.sourceId || tk.id),
          x: tx,
          y,
          w: safeW - tx,
          h: endedHeight,
        };
        rows.push(endedNode);
        links.push({
          id: endedNode.id,
          owner: pmNode,
          from: pmNode,
          to: endedNode,
          active: false,
          ended: true,
        });
        for (const tk of [...parts.ended, ...parts.dropped]) {
          routes[`task:${tk.id}`] = [endedNode.id];
        }
        anchors.push(y + endedHeight / 2);
        y += endedHeight;
        bottom = y;

        if (expanded) {
          const shownEnded = showingDropped
            ? [...parts.ended, ...parts.dropped].sort((a, b) =>
                String(b.updated ?? '').localeCompare(String(a.updated ?? '')),
              )
            : parts.ended;
          if (shownEnded.length > 0) {
            y += 8;
            let curDayKey = '__init__';
            for (const tk of shownEnded) {
              const dKey = /^\d{4}-\d{2}-\d{2}/.exec(String(tk.updated ?? ''))?.[0] || '';
              if (dKey !== curDayKey) {
                curDayKey = dKey;
                const dTitle = !dKey
                  ? t(lang, 'earlier')
                  : dKey === today
                    ? t(lang, 'today')
                    : dKey === yesterday
                      ? `${t(lang, 'yesterday')} · ${dKey.slice(5)}`
                      : dKey.slice(5);
                rows.push({
                  id: `day:${pmKey}:${dKey}`,
                  type: 'day',
                  pm: pmKey,
                  title: dTitle,
                  x: tx + 34,
                  y,
                  w: safeW - tx - 34,
                  h: dayHeight,
                });
                y += dayHeight + 2;
              }
              const upd = String(tk.updated ?? '');
              const entryTime =
                /^\d{4}-\d{2}-\d{2}/.test(upd)
                  ? dKey && upd.startsWith(dKey)
                    ? upd.slice(11, 16)
                    : upd.slice(5, 16)
                  : '';
              const entryNode = buildTaskNode(tk, y, entryHeight, tx + 26, true, entryTime);
              rows.push(entryNode);
              taskNodes.push(entryNode);
              y += entryHeight + 1;
            }
            bottom = y - 1;
            guides.push({
              id: `guide:${pmKey}`,
              pm: pmKey,
              x: tx + 18,
              y: endedNode.y + endedHeight,
              h: bottom - entryHeight / 2 - endedNode.y - endedHeight,
            });
          }
        }
      }

      const middle = anchors.length ? (anchors[0] + anchors[anchors.length - 1]) / 2 : top + 24;
      pmNode.y = Math.max(top, middle - 24);
      y = Math.max(bottom, pmNode.y + pmNode.h) + laneGap;
    }

    const bodyBottom = Math.max(bodyTop + (hubNode?.h ?? 0), y - (groups.length ? laneGap : 0));
    const totalUnscaledH = bodyBottom + 32;
    if (hubNode) {
      hubNode.y = bodyTop + (bodyBottom - bodyTop - hubNode.h) / 2;
    }

    for (const row of rows) {
      row.y = roundCoord(row.y * scale);
      row.h = roundCoord(row.h * scale);
    }
    for (const g of guides) {
      g.y = roundCoord(g.y * scale);
      g.h = roundCoord(g.h * scale);
    }
    if (hubNode) {
      hubNode.w = roundCoord(hubNode.w * scale);
    }

    const pushWire = (
      id: string,
      from: { id: string; x: number; y: number; w: number; h: number },
      to: { id: string; x: number; y: number; w: number; h: number },
      pm: string,
      active: boolean,
      extra: { ended?: boolean; trunk?: string; members?: string[] } = {},
    ) => {
      const a: WirePoint = [roundCoord(from.x + from.w), roundCoord(from.y + from.h / 2)];
      const b: WirePoint = [roundCoord(to.x), roundCoord(to.y + to.h / 2)];
      const mx = roundCoord((a[0] + b[0]) / 2);
      const points: [WirePoint, WirePoint, WirePoint, WirePoint] = [a, [mx, a[1]], [mx, b[1]], b];
      wires.push({
        id,
        pm,
        from: from.id,
        to: to.id,
        points,
        d: formatCubicBezierPath(points),
        straight: Math.abs(a[1] - b[1]) < 0.01,
        active,
        ...extra,
      });
    };

    for (const pmNode of pmNodes) {
      if (hubNode) {
        pushWire(pmNode.id, hubNode, pmNode, pmNode.name, pmNode.liveStatus === 'working');
      }
      for (const lnk of links) {
        if (lnk.owner === pmNode) {
          pushWire(lnk.id, lnk.from, lnk.to, pmNode.name, lnk.active, {
            ...(lnk.ended ? { ended: true } : {}),
            ...(lnk.trunk ? { trunk: lnk.trunk } : {}),
            ...(lnk.members ? { members: lnk.members } : {}),
          });
        }
      }
    }

    return {
      width: safeW,
      height: roundCoord(totalUnscaledH * scale),
      scale,
      wide,
      pmX: px,
      taskX: tx,
      hub: hubNode,
      machines,
      pmNodes,
      taskNodes,
      rows,
      wires,
      guides,
      routes,
    };
  };

  const openList = view.open ?? [];
  const droppedList = view.dropped ?? [];
  const foldedPass = computeAtScale(1, [], []);
  const shouldFit = view.fitHeight !== false;
  const computedScale = shouldFit
    ? Math.max(0.6, Math.min(1, safeH / Math.max(1, foldedPass.height)))
    : 1;

  if (computedScale === 1 && openList.length === 0) {
    return foldedPass;
  }
  return computeAtScale(computedScale, openList, droppedList);
}

// ---- Bezier Curve Sampling & Packet Hop Interpolation -----------------------

export const PACKET_SPEED = MOTION.packetSpeedPx;
export const PACKET_STEP = MOTION.packetStepPx;

export function pointAtBezier(
  points: [WirePoint, WirePoint, WirePoint, WirePoint],
  u: number,
): { x: number; y: number } {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = points;
  const v = 1 - u;
  return {
    x: v ** 3 * x0 + 3 * v ** 2 * u * x1 + 3 * v * u ** 2 * x2 + u ** 3 * x3,
    y: v ** 3 * y0 + 3 * v ** 2 * u * y1 + 3 * v * u ** 2 * y2 + u ** 3 * y3,
  };
}

export interface SampledWirePoint {
  x: number;
  y: number;
  distance: number;
}

export function sampleWire(points: [WirePoint, WirePoint, WirePoint, WirePoint]): SampledWirePoint[] {
  const start = pointAtBezier(points, 0);
  const out: SampledWirePoint[] = [{ ...start, distance: 0 }];
  let prev = start;
  let total = 0;
  let remaining = 2;
  const steps = Math.max(48, Math.ceil(Math.hypot(points[3][0] - points[0][0], points[3][1] - points[0][1])));

  for (let i = 1; i <= steps; i++) {
    const next = pointAtBezier(points, i / steps);
    let dist = Math.hypot(next.x - prev.x, next.y - prev.y);
    total += dist;
    while (dist >= remaining) {
      const ratio = remaining / dist;
      prev = { x: prev.x + (next.x - prev.x) * ratio, y: prev.y + (next.y - prev.y) * ratio };
      out.push({ ...prev, distance: out.length * 2 });
      dist = Math.hypot(next.x - prev.x, next.y - prev.y);
      remaining = 2;
    }
    remaining -= dist;
    prev = next;
  }

  const end = { ...pointAtBezier(points, 1), distance: total };
  if (total - out[out.length - 1].distance < 1e-6) out[out.length - 1] = end;
  else out.push(end);
  return out;
}

export function arcHops(
  samples: SampledWirePoint[],
  reverse: boolean = false,
): Array<{ from: { x: number; y: number }; to: { x: number; y: number }; distance: number; duration: number }> {
  const total = samples[samples.length - 1]?.distance || 0;
  if (total <= 0) return [];

  const atDist = (d: number) => {
    if (d <= 0) return { x: samples[0].x, y: samples[0].y };
    if (d >= total) return { x: samples[samples.length - 1].x, y: samples[samples.length - 1].y };
    let lo = 0;
    let hi = samples.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].distance < d) lo = mid;
      else hi = mid;
    }
    const a = samples[lo];
    const b = samples[hi];
    const u = (d - a.distance) / (b.distance - a.distance);
    return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
  };

  const hops = [];
  for (let start = 0; start < total; start += PACKET_STEP) {
    const end = Math.min(total, start + PACKET_STEP);
    const distance = end - start;
    hops.push({
      from: atDist(reverse ? total - start : start),
      to: atDist(reverse ? total - end : end),
      distance,
      duration: (distance / PACKET_SPEED) * 1000,
    });
  }
  return hops;
}

export function hoverCardPosition(
  row: { id?: string; x: number; y: number; w: number; h: number },
  stageHeight: number,
  viewport: { top: number; bottom: number; left?: number; right?: number },
  cardHeight: number,
  scale: number = 1,
  options: {
    minWidth?: number;
    maxSideWidth?: number;
    maxWidth?: number;
    minHeight?: number;
    columnX?: number;
    stageWidth?: number;
    rows?: Array<{ id?: string; x: number; y: number; w: number; h: number }>;
  } = {},
): { x: number; y: number; w: number; h: number; side: 'left' | 'right' | 'above' | 'below' } | null {
  const top = Math.max(0, viewport.top);
  const stageBottom = Math.min(stageHeight, viewport.bottom);
  if (!(cardHeight > 0) || row.y + row.h <= top || row.y >= stageBottom) return null;

  const gap = 6 * scale;
  const minW = options.minWidth ?? 200 * scale;
  const maxSideW = options.maxSideWidth ?? 400 * scale;
  const maxW = options.maxWidth ?? 520 * scale;
  const minH = Math.max(0, options.minHeight ?? 0);

  const sideBottom =
    stageBottom - top >= cardHeight
      ? stageBottom
      : Math.min(viewport.bottom, Math.max(stageBottom, top + cardHeight));
  const sideSpan = sideBottom - top;
  const leftEdge = Math.max(0, viewport.left ?? 0);
  const anchorX = options.columnX ?? row.x;
  const leftW = anchorX - gap - leftEdge;

  if (leftW >= minW && sideSpan > 0 && sideSpan >= minH) {
    const w = Math.min(maxSideW, leftW);
    const h = Math.min(cardHeight, sideSpan);
    const y = Math.max(top, Math.min(row.y, sideBottom - h));
    return { x: anchorX - gap - w, y, w, h, side: 'left' };
  }

  const stageW = options.stageWidth ?? Math.max(row.x + row.w, viewport.right ?? 0);
  const rightEdge = viewport.right !== undefined ? Math.min(stageW, viewport.right) : stageW;
  const rightW = rightEdge - (row.x + row.w) - gap;

  if (rightW >= minW && sideSpan > 0 && sideSpan >= minH) {
    const w = Math.min(maxSideW, rightW);
    const h = Math.min(cardHeight, sideSpan);
    const y = Math.max(top, Math.min(row.y, sideBottom - h));
    return { x: row.x + row.w + gap, y, w, h, side: 'right' };
  }

  const w = Math.min(maxW, row.w);
  if (w <= 0) return null;
  const vpBelow = Math.max(0, stageBottom - row.y - row.h - gap);
  const vpAbove = Math.max(0, row.y - gap - top);
  const up = vpBelow < cardHeight && (vpAbove >= cardHeight || vpAbove > vpBelow);
  const h = Math.min(cardHeight, up ? vpAbove : vpBelow);
  if (!(h > 0 && h >= minH)) return null;
  return {
    x: row.x,
    y: up ? row.y - gap - h : row.y + row.h + gap,
    w,
    h,
    side: up ? 'above' : 'below',
  };
}
