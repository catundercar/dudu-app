import type { HcMachine, PmRecord, PmStatePayload } from '../bridge/types';

// Last successful project list per host, so a cold start can paint it before
// the first fetch returns. Only the project rows and a machine summary are kept:
// tasks and events are always fetched fresh.

const KEY_PREFIX = 'dudu.projectsSnapshot.v1:';
const INDEX_KEY = 'dudu.projectsSnapshot.v1.index';
const MAX_HOSTS = 8;
const MAX_BYTES = 1_000_000;

export interface ProjectsSnapshot {
  local: PmStatePayload;
  remote: Record<string, PmStatePayload>;
  machines: HcMachine[];
  savedAt: number;
}

/** Cache scope for a host: its id plus the gateway URL, so a re-pointed profile starts clean. */
export function projectsSnapshotScope(hostId: string, baseUrl?: string | null): string {
  const id = String(hostId ?? '').trim();
  if (!id) return '';
  const url = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  return url ? `${id}|${url}` : id;
}

function storage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined' || localStorage === null) return null;
    if (typeof localStorage.getItem !== 'function' || typeof localStorage.setItem !== 'function') {
      return null;
    }
    return localStorage;
  } catch {
    return null;
  }
}

function slimPm(pm: PmRecord): PmRecord {
  const { archived_tasks: _archivedTasks, ...rest } = pm;
  return rest;
}

function slimState(state: PmStatePayload): PmStatePayload {
  return {
    home: typeof state.home === 'string' ? state.home : '',
    ...(state.lang ? { lang: state.lang } : {}),
    ...(state.counts ? { counts: state.counts } : {}),
    pms: Array.isArray(state.pms) ? state.pms.map(slimPm) : [],
    tasks: [],
    events: [],
  };
}

function slimMachine(m: HcMachine): HcMachine {
  return {
    name: m.name,
    target: m.target,
    id: m.id,
    host: m.host,
    version: m.version,
    state: m.state,
  };
}

function isStateLike(value: unknown): value is PmStatePayload {
  return Boolean(value) && typeof value === 'object' && Array.isArray((value as PmStatePayload).pms);
}

function readIndex(store: Storage): string[] {
  try {
    const parsed: unknown = JSON.parse(store.getItem(INDEX_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

export function readProjectsSnapshot(scope: string): ProjectsSnapshot | null {
  const store = storage();
  if (!scope || !store) return null;
  try {
    const raw = store.getItem(KEY_PREFIX + scope);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ProjectsSnapshot> & { scope?: string };
    if (parsed.scope !== scope || !isStateLike(parsed.local)) return null;
    const remote: Record<string, PmStatePayload> = {};
    if (parsed.remote && typeof parsed.remote === 'object') {
      for (const [name, st] of Object.entries(parsed.remote)) {
        if (name && isStateLike(st)) remote[name] = slimState(st);
      }
    }
    const machines = Array.isArray(parsed.machines)
      ? parsed.machines.filter((m): m is HcMachine => Boolean(m) && typeof m.name === 'string')
      : [];
    return {
      local: slimState(parsed.local),
      remote,
      machines,
      savedAt: Number(parsed.savedAt) || 0,
    };
  } catch {
    return null;
  }
}

/**
 * Persists the snapshot and returns the serialized body (or null when skipped),
 * so callers can avoid rewriting an unchanged list.
 */
export function writeProjectsSnapshot(
  scope: string,
  snap: { local: PmStatePayload; remote: Record<string, PmStatePayload>; machines: HcMachine[] },
  previousBody?: string | null,
): string | null {
  const store = storage();
  if (!scope || !store || !isStateLike(snap.local)) return null;
  const remote: Record<string, PmStatePayload> = {};
  for (const [name, st] of Object.entries(snap.remote || {})) {
    if (name && isStateLike(st)) remote[name] = slimState(st);
  }
  const body = JSON.stringify({
    local: slimState(snap.local),
    remote,
    machines: (snap.machines || []).filter((m) => m?.name).map(slimMachine),
  });
  if (body === previousBody) return body;
  if (body.length > MAX_BYTES) return null;
  try {
    const record = `{"scope":${JSON.stringify(scope)},"savedAt":${Date.now()},${body.slice(1)}`;
    store.setItem(KEY_PREFIX + scope, record);
    const index = [scope, ...readIndex(store).filter((s) => s !== scope)];
    for (const stale of index.slice(MAX_HOSTS)) store.removeItem(KEY_PREFIX + stale);
    store.setItem(INDEX_KEY, JSON.stringify(index.slice(0, MAX_HOSTS)));
    return body;
  } catch {
    return null;
  }
}
