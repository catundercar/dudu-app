import { normalizeHcTerminalTarget } from '../../bridge/remote';
import type { HcTerminal, PmRecord, TaskRecord } from '../../bridge/types';

/**
 * Returns true when `task` records its own worker terminal/pane address (as opposed to no pane
 * or being parked on the project PM's own pane, which `pm.py new --status proposed` writes).
 */
export function hasOwnWorkerPane(
  task: Partial<TaskRecord> | null | undefined,
  opts: {
    pmPane?: string | null;
    terminals?: HcTerminal[];
    machine?: string | null;
  } = {},
): boolean {
  if (!task) return false;
  const rawPane = String(task.terminal || task.pane || '').trim();
  if (!rawPane) return false;

  const machine = opts.machine ?? task.machine ?? null;
  const normPane = normalizeHcTerminalTarget(rawPane, machine);
  const rawPmPane = String(opts.pmPane ?? '').trim();
  if (rawPmPane) {
    if (rawPane === rawPmPane) return false;
    const normPmPane = normalizeHcTerminalTarget(rawPmPane, machine);
    if (normPmPane && normPane === normPmPane) return false;
  }

  if (Array.isArray(opts.terminals) && normPane) {
    const isPmTerminal = opts.terminals.some((term) => {
      if (!term?.labels?.pm || !term.address) return false;
      return normalizeHcTerminalTarget(term.address, machine) === normPane;
    });
    if (isPmTerminal) return false;
  }

  return true;
}

/**
 * Returns true when `task` carries a recorded historical session reference or non-zero
 * session context tokens.
 */
export function hasRecordedTaskSession(task: Partial<TaskRecord> | null | undefined): boolean {
  if (!task) return false;
  const rawSession = (task as Record<string, unknown>).session;
  if (typeof rawSession === 'string' && rawSession.trim()) return true;
  if (rawSession && typeof rawSession === 'object') {
    const obj = rawSession as Record<string, unknown>;
    if (
      (typeof obj.id === 'string' && obj.id.trim()) ||
      (typeof obj.path === 'string' && obj.path.trim())
    ) {
      return true;
    }
  }
  if (typeof task.session_id === 'string' && task.session_id.trim()) return true;
  if (typeof task.conversation === 'string' && task.conversation.trim()) return true;
  if (
    typeof task.context_tokens === 'number' &&
    Number.isFinite(task.context_tokens) &&
    task.context_tokens > 0
  ) {
    return true;
  }
  return false;
}

/**
 * Returns whether a thread supports the Conversation (`session`) sub-tab by default.
 * Threads with an attached terminal, session reference, worker engine, or any started/finished
 * status default to Conversation; unstarted `proposed` threads without a worker pane/session
 * fall back to Log.
 */
export function supportsThreadConversation(
  task: Partial<TaskRecord> | null | undefined,
  workerTerm?: HcTerminal | null,
  opts?:
    | string
    | null
    | {
        pmPane?: string | null;
        terminals?: HcTerminal[];
        machine?: string | null;
      },
): boolean {
  if (workerTerm) return true;
  if (!task) return false;

  if (hasRecordedTaskSession(task)) return true;

  const paneOpts = typeof opts === 'string' || opts == null ? { pmPane: opts } : opts;
  if (hasOwnWorkerPane(task, paneOpts)) {
    return true;
  }

  const status = String(task.folded_status || task.status || '').trim().toLowerCase();
  if (status === 'proposed') {
    return false;
  }

  const workerKind = String(task.worker?.kind || task.kind || '').trim().toLowerCase();
  if (workerKind) return true;

  return Boolean(status);
}

/**
 * Resolves the un-namespaced project slug/identifier suitable for `pm.py project <cmd> <slug>`
 * on either local or remote machines.
 */
export function resolvePmSlug(pm: PmRecord | null | undefined): string {
  if (!pm) return '';
  if (pm.slug && pm.slug.trim()) return pm.slug.trim();
  if (pm.project && pm.project.trim()) return pm.project.trim();
  const rawName = String(pm.sourceName || pm.name || '').trim();
  const unprefixed = rawName.includes('/') ? rawName.split('/').pop() || rawName : rawName;
  const stripped = unprefixed.replace(/^pm-/, '').trim();
  return stripped || unprefixed || String(pm.repo || '').trim();
}

/**
 * Resolves the raw task ID suitable for `pm.py` commands on the target machine
 * (stripping `<machine>/` namespace prefix added by `mergeMachineStates`).
 */
export function resolveSourceTaskId(
  task: Partial<TaskRecord> | null | undefined,
  fallbackId: string = '',
): string {
  if (task?.sourceId && task.sourceId.trim()) {
    return task.sourceId.trim();
  }
  const raw = String(task?.id || fallbackId || '').trim();
  const machine = String(task?.machine || '').trim();
  if (machine && raw.startsWith(`${machine}/`)) {
    return raw.slice(machine.length + 1);
  }
  return raw;
}

/**
 * Custom event dispatched when the user clicks "Save & close" on the dirty-tab confirmation bar.
 */
export const SAVE_AND_CLOSE_TAB_EVENT = 'dudu:save-and-close-tab';
