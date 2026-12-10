import { describe, expect, it } from 'vitest';
import type { HcTerminal } from '../../bridge/types';
import {
  applyBoardFilters,
  buildKanbanStatusCommand,
  classifyTaskStatusBucket,
  EMPTY_BOARD_FILTERS,
  extractFilterFacets,
  groupTasksByKanbanColumn,
  LOCAL_MACHINE_FILTER_KEY,
  migrateBoardViewMode,
  readBoardPersistedPrefs,
  requiresReopenConfirm,
  resolveTaskAgent,
  writeBoardPersistedPrefs,
  type MergedPmState,
} from '..';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function makeSyntheticState(): MergedPmState {
  return {
    home: '/tmp/synthetic-home',
    lang: 'zh',
    quick_sessions: [],
    clockOffsetByMachine: {
      'worker-box': 3_600_000, // remote clock 1 hour ahead of local
    },
    pms: [
      {
        name: 'pm-alpha',
        project: 'alpha',
        slug: 'alpha',
        display_name: 'Alpha Core',
        repo: '/tmp/repos/alpha',
        status: 'working',
        kind: 'claude',
        model: 'claude-opus-4-6',
      },
      {
        name: 'worker-box/pm-beta',
        sourceName: 'pm-beta',
        project: 'beta',
        slug: 'beta',
        display_name: 'Beta Edge',
        machine: 'worker-box',
        repo: '/tmp/repos/beta',
        status: 'idle',
        kind: 'codex',
        model: 'gpt-5-codex',
      },
      {
        name: 'pm-empty',
        project: 'empty',
        slug: 'empty',
        display_name: 'Empty Lab',
        repo: '/tmp/repos/empty',
        status: 'idle',
      },
    ],
    tasks: [
      {
        id: 't-101',
        number: 101,
        pm: 'pm-alpha',
        title: 'Implement topology flow wires',
        status: 'in_progress',
        branch: 'feat/flow-wires',
        worker: { kind: 'claude', model: 'claude-opus-4-6' },
        updated: '2026-12-07 09:30:00',
        latest: 'Rendering cubic bezier paths',
      },
      {
        id: 't-102',
        number: 102,
        pm: 'pm-alpha',
        title: 'Need API token schema decision',
        status: 'blocked',
        answered: false,
        options: ['Option A', 'Option B'],
        branch: 'feat/token-schema',
        worker: { kind: 'agy', model: 'gemini-neon' },
        updated: '2026-12-07 08:15:00',
      },
      {
        id: 't-103',
        number: 103,
        pm: 'pm-alpha',
        title: 'Answered blocker resuming work',
        status: 'blocked',
        answered: true,
        worker: { kind: 'claude', model: 'claude-sonnet-4-5' },
        updated: '2026-12-06 16:00:00',
      },
      {
        id: 't-104',
        number: 104,
        pm: 'pm-alpha',
        title: 'Shipped v1 release pipeline',
        status: 'merged',
        commit: 'abc1234',
        worker: { kind: 'claude', model: 'claude-opus-4-6' },
        updated: '2026-11-20 12:00:00',
      },
      {
        id: 't-105',
        number: 105,
        pm: 'pm-alpha',
        title: 'Cancelled experiment',
        status: 'abandoned',
        updated: '2026-10-01 10:00:00',
      },
      {
        id: 'worker-box/t-201',
        sourceId: 't-201',
        number: 201,
        pm: 'worker-box/pm-beta',
        machine: 'worker-box',
        title: 'Review remote scheduler patch',
        status: 'review',
        branch: 'fix/remote-sched',
        worker: { kind: 'codex', model: 'gpt-5.1' },
        updated: '2026-12-07 10:45:00', // 09:45 local after -1h offset
      },
      {
        id: 'worker-box/t-202',
        sourceId: 't-202',
        number: 202,
        pm: 'worker-box/pm-beta',
        machine: 'worker-box',
        title: 'Backlog memory profiler',
        status: 'proposed',
        updated: '2026-12-02 10:00:00',
      },
      {
        id: 'worker-box/t-203',
        sourceId: 't-203',
        number: 203,
        pm: 'worker-box/pm-beta',
        machine: 'worker-box',
        title: 'Paused edge migration',
        status: 'paused',
        worker: { kind: 'pi', model: 'sonnet' },
        updated: '2026-11-28 09:00:00',
      },
    ],
    events: [
      {
        at: '2026-12-07 09:30:00',
        pm: 'pm-alpha',
        task: 't-101',
        by: 'worker',
        text: 'Wired flow paths',
      },
      {
        at: '2026-12-07 10:45:00',
        pm: 'worker-box/pm-beta',
        task: 'worker-box/t-201',
        machine: 'worker-box',
        by: 'pm',
        text: 'Dispatched review',
      },
    ],
  };
}

describe('boardFilters domain engine', () => {
  it('migrates legacy boardViewMode values cleanly to flow | kanban', () => {
    expect(migrateBoardViewMode(undefined)).toBe('flow');
    expect(migrateBoardViewMode(null)).toBe('flow');
    expect(migrateBoardViewMode('')).toBe('flow');
    expect(migrateBoardViewMode('graph')).toBe('flow');
    expect(migrateBoardViewMode('flow')).toBe('flow');
    expect(migrateBoardViewMode('list')).toBe('kanban');
    expect(migrateBoardViewMode('kanban')).toBe('kanban');
  });

  it('persists structural filter preferences without storing ephemeral search or projects', () => {
    const storage = createMemoryStorage();
    writeBoardPersistedPrefs(storage, {
      machines: [LOCAL_MACHINE_FILTER_KEY],
      statuses: ['blocked', 'review'],
      agents: ['engine:claude'],
      timeRange: '7d',
      showDroppedInDone: true,
      idleReplay: true,
      collapsedColumns: ['paused', 'done'],
    });

    const loaded = readBoardPersistedPrefs(storage);
    expect(loaded).toEqual({
      machines: [LOCAL_MACHINE_FILTER_KEY],
      statuses: ['blocked', 'review'],
      agents: ['engine:claude'],
      timeRange: '7d',
      showDroppedInDone: true,
      idleReplay: true,
      collapsedColumns: ['paused', 'done'],
    });
  });

  it('normalizes task agent engine & short model from worker, terminal, and PM fallback', () => {
    const term: HcTerminal = {
      address: 't-term-1',
      state: 'live',
      cwd: '/tmp/repos/alpha',
      argv: ['codex'],
      created_ms: 1,
      labels: { task: 't-fallback' },
      status: { app: 'codex', state: 'working' },
    };

    expect(
      resolveTaskAgent({ id: 'a', worker: { kind: 'claude', model: 'claude-opus-4-6' } }),
    ).toMatchObject({
      kind: 'claude',
      label: 'Claude Code',
      modelShort: 'opus',
      displayChip: 'claude · opus',
    });

    expect(resolveTaskAgent({ id: 't-fallback' }, null, [term])).toMatchObject({
      kind: 'codex',
      label: 'Codex',
    });

    expect(
      resolveTaskAgent({ id: 'b' }, { kind: 'agy', model: 'gemini-4-neon' }, []),
    ).toMatchObject({
      kind: 'agy',
      label: 'AGY',
      modelShort: 'neon',
    });
  });

  it('combines all 6 filter dimensions, respects remote clock offset, and hides empty PMs on task filters', () => {
    const state = makeSyntheticState();
    const nowMs = new Date(2026, 11, 7, 10, 0, 0).getTime();

    // Unfiltered keeps all 8 tasks and all 3 PMs (including pm-empty)
    const baseline = applyBoardFilters(state, [], EMPTY_BOARD_FILTERS, nowMs);
    expect(baseline.matchedCount).toBe(8);
    expect(baseline.totalCount).toBe(8);
    expect(baseline.state.pms).toHaveLength(3);
    expect(baseline.forceOpenEnded).toBe(false);

    // Keyword search matches #number, branch, and title; hides unrelated/empty PMs
    const byBranch = applyBoardFilters(
      state,
      [],
      { ...EMPTY_BOARD_FILTERS, search: 'flow-wires' },
      nowMs,
    );
    expect(byBranch.state.tasks.map((t) => t.id)).toEqual(['t-101']);
    expect(byBranch.state.pms.map((p) => p.name)).toEqual(['pm-alpha']);

    const byNumber = applyBoardFilters(
      state,
      [],
      { ...EMPTY_BOARD_FILTERS, search: '#201' },
      nowMs,
    );
    expect(byNumber.state.tasks.map((t) => t.id)).toEqual(['worker-box/t-201']);

    // Multi-dimensional combo: remote host + review status + codex engine + today time window
    const combo = applyBoardFilters(
      state,
      [],
      {
        search: 'scheduler',
        projects: ['worker-box/pm-beta'],
        machines: ['worker-box'],
        statuses: ['review'],
        agents: ['engine:codex'],
        timeRange: 'today',
      },
      nowMs,
    );
    expect(combo.matchedCount).toBe(1);
    expect(combo.state.tasks[0].id).toBe('worker-box/t-201');
    expect(combo.state.events.map((e) => e.task)).toEqual(['worker-box/t-201']);

    // Explicit `done` / `dropped` status filter auto-opens ended fold in Flow view
    const doneFilter = applyBoardFilters(
      state,
      [],
      { ...EMPTY_BOARD_FILTERS, statuses: ['done', 'dropped'] },
      nowMs,
    );
    expect(doneFilter.forceOpenEnded).toBe(true);
    expect(doneFilter.forceShowDropped).toBe(true);
    expect(doneFilter.state.tasks.map((t) => t.id).sort()).toEqual(['t-104', 't-105']);

    // 7d window excludes older merged/abandoned/paused tasks
    const weekFilter = applyBoardFilters(
      state,
      [],
      { ...EMPTY_BOARD_FILTERS, timeRange: '7d' },
      nowMs,
    );
    expect(weekFilter.state.tasks.map((t) => t.id)).not.toContain('t-104');
    expect(weekFilter.state.tasks.map((t) => t.id)).not.toContain('t-105');
    expect(weekFilter.state.tasks.map((t) => t.id)).toContain('worker-box/t-202');
  });

  it('extracts stable facets for projects, machines, statuses, and agents', () => {
    const state = makeSyntheticState();
    const facets = extractFilterFacets(state, [], 'zh');

    expect(facets.projects.map((p) => p.key)).toEqual(['pm-alpha', 'worker-box/pm-beta', 'pm-empty']);
    expect(facets.machines.map((m) => m.key)).toEqual([LOCAL_MACHINE_FILTER_KEY, 'worker-box']);
    expect(facets.machines[0].isLocal).toBe(true);
    expect(facets.agents.some((a) => a.key === 'engine:claude')).toBe(true);
    expect(facets.agents.some((a) => a.key === 'engine:codex')).toBe(true);
    expect(facets.agents.some((a) => a.key === 'model:opus')).toBe(true);
  });

  it('groups tasks into the 6 Linear Kanban columns with answered blockers promoted to in_progress', () => {
    const state = makeSyntheticState();
    expect(classifyTaskStatusBucket(state.tasks[2])).toBe('in_progress'); // blocked + answered

    const cols = groupTasksByKanbanColumn(state, [], { showDroppedInDone: false });
    const byId = Object.fromEntries(cols.map((c) => [c.id, c]));

    expect(byId.proposed.tasks.map((t) => t.id)).toEqual(['worker-box/t-202']);
    expect(byId.in_progress.tasks.map((t) => t.id).sort()).toEqual(['t-101', 't-103']);
    expect(byId.review.tasks.map((t) => t.id)).toEqual(['worker-box/t-201']);
    expect(byId.blocked.tasks.map((t) => t.id)).toEqual(['t-102']);
    expect(byId.paused.tasks.map((t) => t.id)).toEqual(['worker-box/t-203']);
    expect(byId.done.tasks.map((t) => t.id)).toEqual(['t-104']);
    expect(byId.done.droppedCount).toBe(1);

    const colsWithDropped = groupTasksByKanbanColumn(state, [], { showDroppedInDone: true });
    const doneCol = colsWithDropped.find((c) => c.id === 'done')!;
    expect(doneCol.tasks.map((t) => t.id).sort()).toEqual(['t-104', 't-105']);
  });

  it('enforces strict Kanban drag safety guardrails (done never emits merged, blocked requires note, merged requires reopen confirm)', () => {
    const activeTask = {
      id: 'worker-box/t-201',
      sourceId: 't-201',
      machine: 'worker-box',
      status: 'review',
    };
    const mergedTask = {
      id: 't-104',
      status: 'merged',
    };

    // Moving to Done MUST ONLY emit `--status done --keep`, NEVER `merged` or auto-retire
    const toDone = buildKanbanStatusCommand(activeTask, 'done');
    expect(toDone).toEqual({
      ok: true,
      targetStatus: 'done',
      args: ['update', 't-201', '--status', 'done', '--keep'],
    });
    expect(toDone.ok && toDone.args).toContain('--keep');
    expect(JSON.stringify(toDone)).not.toContain('merged');

    // Moving to Blocked requires a non-empty reason
    expect(buildKanbanStatusCommand(activeTask, 'blocked')).toEqual({
      ok: false,
      reason: 'note_required',
    });
    expect(buildKanbanStatusCommand(activeTask, 'blocked', { note: 'Waiting on QA signoff' })).toEqual({
      ok: true,
      targetStatus: 'blocked',
      args: ['update', 't-201', '--status', 'blocked', '--note', 'Waiting on QA signoff'],
    });

    // Reopening merged/released tasks triggers confirmation guardrail
    expect(requiresReopenConfirm(mergedTask, 'in_progress')).toBe(true);
    expect(requiresReopenConfirm(mergedTask, 'done')).toBe(false);
    expect(requiresReopenConfirm({ status: 'done' }, 'in_progress')).toBe(false);
  });
});
