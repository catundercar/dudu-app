import type { HcTerminal, PmRecord, QuickSessionRecord, TaskRecord } from '../bridge/types';
import { projectDisplayName } from './board';
import { type Lang, normalizeLang } from './i18n';
import { parsePaneAddress, splitMachineAddress, taskNumber } from './terminals';
import { CLOSED_STATUSES, type ProjectHelperItem } from './threads';

/**
 * Bare Herdr terminal references in chat text, e.g. `hc:t3b6` or `hc:studio/t3b6`.
 *
 * Group 1: the character before the reference (kept as-is), group 2: optional machine,
 * group 3: the pane id. Not preceded by a word char, `:`, `/`, `.`, `@` or `-` so URLs,
 * paths and e-mail-like strings are left alone; not followed by a word char, `/` or `-`.
 */
const TERMINAL_REF_RE =
  /(^|[^A-Za-z0-9_:/.@-])hc:(?:([A-Za-z0-9][A-Za-z0-9._-]*)\/)?([A-Za-z0-9][A-Za-z0-9_-]*)(?![A-Za-z0-9_/-])/g;

export interface TerminalRefMatch {
  /** Offset of `hc:` in the text. */
  start: number;
  /** Offset right after the reference. */
  end: number;
  /** The reference exactly as written (`hc:t3b6`). */
  raw: string;
  machine: string;
  pane: string;
}

/** Finds every bare `hc:<pane>` / `hc:<machine>/<pane>` reference in a plain text run. */
export function findTerminalRefs(text: string): TerminalRefMatch[] {
  const src = String(text ?? '');
  if (!src.includes('hc:')) return [];
  const out: TerminalRefMatch[] = [];
  TERMINAL_REF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TERMINAL_REF_RE.exec(src)) !== null) {
    const start = m.index + m[1].length;
    const raw = src.slice(start, m.index + m[0].length);
    out.push({ start, end: start + raw.length, raw, machine: m[2] || '', pane: m[3] });
  }
  return out;
}

/** Returns the reference when `text` (e.g. an inline code span) is exactly one terminal id. */
export function parseStandaloneTerminalRef(text: string): TerminalRefMatch | null {
  const trimmed = String(text ?? '').trim();
  const refs = findTerminalRefs(trimmed);
  return refs.length === 1 && refs[0].start === 0 && refs[0].end === trimmed.length ? refs[0] : null;
}

interface TerminalRefBase {
  /** Machine-qualified terminal address (`<machine>/<pane>` or `<pane>`). */
  address: string;
  /** Short readable chip text. */
  label: string;
  /** Full text for the tooltip. */
  title: string;
}

export type TerminalRefTarget =
  | (TerminalRefBase & { kind: 'task'; taskId: string; taskTitle: string; numTag: string })
  | (TerminalRefBase & { kind: 'pm'; pmKey: string })
  | (TerminalRefBase & { kind: 'helper'; helper: ProjectHelperItem })
  | (TerminalRefBase & { kind: 'quick'; quickId: string })
  | (TerminalRefBase & { kind: 'terminal' });

export interface TerminalRefContext {
  /** Machine the conversation runs on (`''` for this machine); bare `hc:<pane>` refs resolve there. */
  machine?: string | null;
  /** Tasks of the current project, checked first. */
  tasks?: TaskRecord[];
  /** All known tasks, checked after the project's own. */
  allTasks?: TaskRecord[];
  pms?: PmRecord[];
  helpers?: ProjectHelperItem[];
  quickSessions?: QuickSessionRecord[];
  terminals?: HcTerminal[];
  lang?: Lang | string;
}

function qualify(paneOrAddress: string | null | undefined, machine: string): string {
  const clean = parsePaneAddress(paneOrAddress);
  if (!clean) return '';
  if (clean.includes('/')) return clean;
  return machine ? `${machine}/${clean}` : clean;
}

function isClosed(tk: TaskRecord): boolean {
  return (CLOSED_STATUSES as readonly string[]).includes(String(tk.status ?? '')) || Boolean(tk.closed);
}

/**
 * Builds a resolver that maps a terminal reference to the readable thing behind it:
 * the PM coordinator, a task thread, a helper, a quick session or a named live terminal.
 * Returns `null` when nothing known matches, so the caller keeps the raw text.
 */
export function createTerminalRefResolver(
  ctx: TerminalRefContext,
): (ref: Pick<TerminalRefMatch, 'machine' | 'pane'>) => TerminalRefTarget | null {
  const baseMachine = String(ctx.machine ?? '').trim();
  const lang = normalizeLang(ctx.lang);
  const projectTasks = ctx.tasks ?? [];
  const otherTasks = (ctx.allTasks ?? []).filter((tk) => !projectTasks.includes(tk));
  const terminals = Array.isArray(ctx.terminals) ? ctx.terminals : [];
  const cache = new Map<string, TerminalRefTarget | null>();

  const taskAddress = (tk: TaskRecord) =>
    qualify(tk.terminal || tk.pane, String(tk.machine ?? baseMachine));

  const pickTask = (candidates: TaskRecord[], liveTaskLabel: string): TaskRecord | null => {
    if (!candidates.length) return null;
    if (liveTaskLabel) {
      const labelled = candidates.find((tk) => tk.id === liveTaskLabel || tk.sourceId === liveTaskLabel);
      if (labelled) return labelled;
    }
    // Panes get reused: prefer an open task, then the newest by number.
    return [...candidates].sort((a, b) => {
      const openDiff = Number(isClosed(a)) - Number(isClosed(b));
      if (openDiff) return openDiff;
      return (taskNumber(b) ?? 0) - (taskNumber(a) ?? 0);
    })[0];
  };

  const resolve = (address: string): TerminalRefTarget | null => {
    const { pane } = splitMachineAddress(address);
    const shortRef = `hc:${pane}`;
    const liveTerm = terminals.find((term) => term?.address === address);
    const liveTaskLabel = String(liveTerm?.labels?.task ?? '').trim();

    // 1. PM coordinator first: PM-run tasks (proposals, reviews the PM does itself) record
    //    the PM's own pane, and must not turn the PM terminal into one of those tasks.
    const pm = (ctx.pms ?? []).find(
      (p) => p && qualify(p.terminal || p.pane, String(p.machine ?? baseMachine)) === address,
    );
    if (pm) {
      const label = `${projectDisplayName(pm) || pm.name} · PM`;
      return { kind: 'pm', address, pmKey: pm.name, label, title: `${label} · ${shortRef}` };
    }

    // 2. Task thread (project tasks first, then any known task)
    for (const pool of [projectTasks, otherTasks]) {
      const hit = pickTask(
        pool.filter((tk) => tk?.id && taskAddress(tk) === address),
        liveTaskLabel,
      );
      if (hit) {
        const num = taskNumber(hit);
        const numTag = num ? `#${num}` : '';
        const taskTitle = String(hit.title ?? '').trim();
        const label = [numTag, taskTitle].filter(Boolean).join(' ') || hit.id;
        return {
          kind: 'task',
          address,
          taskId: hit.id,
          taskTitle: taskTitle || hit.id,
          numTag,
          label,
          title: `${label} · ${shortRef}`,
        };
      }
    }

    // 3. Helper of the current project
    const helper = (ctx.helpers ?? []).find(
      (h) => h && h.terminalAddress && qualify(h.terminalAddress, baseMachine) === address,
    );
    if (helper) {
      const name = helper.displayName || helper.name || 'helper';
      const label = helper.taskNumTag ? `${name} · ${helper.taskNumTag}` : name;
      return { kind: 'helper', address, helper, label, title: `${label} · ${shortRef}` };
    }

    // 4. Quick session
    const quick = (ctx.quickSessions ?? []).find((session) => {
      if (!session || session.archived_at || session.status === 'archived') return false;
      return qualify(session.terminal || session.pane, String(session.machine ?? baseMachine)) === address;
    });
    if (quick) {
      const label = String(quick.title ?? '').trim() || (lang === 'zh' ? '临时会话' : 'Quick session');
      return { kind: 'quick', address, quickId: quick.id, label, title: `${label} · ${shortRef}` };
    }

    // 5. Any other live terminal with a readable name
    const termName = String(liveTerm?.name || liveTerm?.labels?.name || liveTerm?.title || '').trim();
    if (liveTerm && termName && termName !== pane && termName !== shortRef) {
      const kindWord = lang === 'zh' ? '终端' : 'Terminal';
      return { kind: 'terminal', address, label: termName, title: `${kindWord} ${termName} · ${shortRef}` };
    }

    return null;
  };

  return (ref) => {
    const address = ref.machine ? `${ref.machine}/${ref.pane}` : qualify(ref.pane, baseMachine);
    if (!address) return null;
    if (!cache.has(address)) cache.set(address, resolve(address));
    return cache.get(address) ?? null;
  };
}
