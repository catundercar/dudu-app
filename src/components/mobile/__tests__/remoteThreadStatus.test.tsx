import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, TaskRecord } from '../../../bridge/types';
import { buildTaskTree, reviewWorking } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import { ThreadDetailTab } from '../../split/ThreadDetailTab';
import { ThreadsIndexView } from '../../split/ThreadsIndexView';
import { MobileWorkbenchSheet } from '../MobileWorkbenchSheet';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const task: TaskRecord = {
  id: 'task-1', title: 'task-1', pm: 'project-a', number: 1, status: 'in_progress',
  pane: 'hc:t1', engine: { kind: 'codex', escalated: 1 },
};

function terminal(address: string, state: string): HcTerminal {
  return { address, state: 'live', status: { state }, labels: {}, argv: [], cwd: '', created_ms: 0 };
}

afterEach(() => vi.restoreAllMocks());

it('updates the same remote thread on both lists as terminal snapshots arrive', async () => {
  const local = terminal('t1', 'working');
  const remote = (state: string) => terminal('remote-a/t1', state);
  const empty = { pms: [], tasks: [], events: [], home: '' };
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(empty);
  vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
    'remote-a': { ...empty, pms: [{ name: 'project-a', repo: '/project-a' }], tasks: [task] },
  });
  vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ tasks: [], total: 0 });
  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [local, remote('done')], machines: [] });
  const subscribe = vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<AppProvider><ThreadsIndexView /><MobileWorkbenchSheet open onClose={() => {}} /></AppProvider>);
    });
    const mobile = container.querySelector('[data-testid="sheet-thread-row-remote-a/task-1"]')!;
    const desktop = container.querySelector('[data-testid="thread-row-remote-a/task-1"]')!;
    const dot = mobile.firstElementChild as HTMLElement;
    const update = (terminals: HcTerminal[]) => act(() =>
      subscribe.mock.calls[0][0]({ method: 'snapshot', params: { terminals } }),
    );

    expect(mobile.querySelector('[data-agent-kind="codex"]')?.textContent).toContain('Codex');
    expect(mobile.querySelector('.lucide-arrow-up-right')).toBeNull();
    expect(dot.style.backgroundColor).toBe('var(--m-dot-work)');
    expect(dot.classList.contains('m-dot-working')).toBe(false);
    expect(desktop.querySelector('.spinner')).toBeNull();
    expect(desktop.querySelector('circle[fill="var(--working)"]')).toBeTruthy();

    update([local, remote('working')]);
    expect(dot.classList.contains('m-dot-working')).toBe(true);
    expect(desktop.querySelector('.spinner')).toBeTruthy();

    update([local, remote('idle')]);
    expect(dot.classList.contains('m-dot-working')).toBe(false);
    expect(dot.style.border).toContain('var(--m-dot-work)');
    expect(desktop.querySelector('circle[fill="var(--working)"]')).toBeNull();

    update([local, remote('blocked')]);
    expect(dot.style.backgroundColor).toBe('var(--m-dot-wait)');
    expect(desktop.querySelector('circle[fill="var(--blocked)"]')).toBeTruthy();

    update([local]);
    expect(dot.style.border).toContain('var(--m-ink-3)');
    expect(desktop.querySelector('.spinner')).toBeNull();
    expect(desktop.querySelector('circle[stroke="var(--dim)"]')).toBeTruthy();
  } finally {
    act(() => root.unmount());
  }
});

it('scopes qualified worker panes and bare helper panes and labels to the owning machine', () => {
  const row = {
    ...task, machine: 'remote-a', pane: 'hc:remote-a/t1',
    helpers: [{ name: 'helper-a', terminal: 't2', status: 'running' }],
  };
  const localHelper = { ...terminal('t2', 'working'), labels: { 'helper.task': 'task-1', helper: 'helper-a' } };
  const terms = [terminal('t1', 'blocked'), localHelper, terminal('remote-a/t1', 'done')];
  const node = (state: string) => buildTaskTree([row], [...terms, terminal('remote-a/t2', state)]).roots[0];
  expect(node('idle').liveStatus).toBe('done');
  expect(node('working').liveStatus).toBe('working');
  expect(node('idle').agents.active.map(a => a.address)).toEqual(['remote-a/t1', 'remote-a/t2']);
  const review = { ...row, status: 'review', review: { ...task, id: 'task-2', pane: 'hc:remote-a/t2' } };
  expect(reviewWorking(review, [...terms, terminal('remote-a/t2', 'idle')])).toBe(false);
  expect(reviewWorking(review, [...terms, terminal('remote-a/t2', 'working')])).toBe(true);
});

const remoteTask = { ...task, machine: 'remote-a', id: 'remote-a/task-1', sourceId: 'task-1' };
const primary = terminal('remote-a/t1', 'done');
const helper = { name: 'helper-a', terminal: 't2', status: 'running', live_state: 'working' };

it('prefers the labelled helper over a reused address and rejects conflicts without a replacement', () => {
  const row = { ...remoteTask, helpers: [helper] };
  const moved = { ...terminal('remote-a/t3', 'idle'), labels: { helper: 'helper-a', 'helper.of': 'task-1' } };
  const conflicts: HcTerminal['labels'][] = [
    { task: 'task-2' },
    { helper: 'helper-a', 'helper.of': 'task-2' },
    { helper: 'helper-b', 'helper.of': 'task-1' },
  ];
  for (const labels of conflicts) {
    const reused = { ...terminal('remote-a/t2', 'working'), labels };
    const node = (extra: HcTerminal[]) => buildTaskTree([row], [primary, reused, ...extra]).roots[0];
    const active = node([moved]).agents.active.find(a => a.name === 'helper-a');
    expect(active).toMatchObject({ address: 'remote-a/t3', status: 'idle' });
    expect(node([]).agents.active.some(a => a.name === 'helper-a')).toBe(false);
    const hasOtherWorkingHelper = labels.helper === 'helper-b';
    expect(node([moved]).liveStatus).toBe(hasOtherWorkingHelper ? 'working' : 'done');
    expect(node([]).liveStatus).toBe(hasOtherWorkingHelper ? 'working' : 'done');
  }
});

it('includes helpers assigned by the project and helpers discovered from terminal labels', () => {
  const pm = { name: 'project-a', repo: '', helpers: [{ ...helper, for_task: 'task-1' }] };
  const active = terminal('remote-a/t2', 'working');
  const node = buildTaskTree([remoteTask], [primary, active], pm).roots[0];
  expect(node.agents.active.find(a => a.role === 'helper')?.status).toBe('working');
  expect(node.liveStatus).toBe('working');
  expect(buildTaskTree([remoteTask], [primary, terminal('remote-a/t2', 'blocked')], pm).roots[0].liveStatus).toBe('blocked');
  expect(buildTaskTree([remoteTask], [primary, { ...active, labels: { 'helper.task': 'task-1', helper: 'helper-b' } }]).roots[0].liveStatus).toBe('working');
});

it('uses the same live reviewer activity for its row and the thread indicator', () => {
  const review = { ...task, id: 'task-2', status: 'in_progress', pane: 'hc:t2', offline: true };
  const row = { ...remoteTask, status: 'review', review };
  for (const [msg, offline, working] of [['', true, true], ['2 shells still running', false, false]] as const) {
    const reviewer = { ...terminal('remote-a/t2', 'working'), status: { state: 'working', msg } };
    const record = { ...row, review: { ...review, offline } };
    const node = buildTaskTree([record], [primary, reviewer]).roots[0];
    expect(node.agents.active.find(a => a.role === 'review')?.status).toBe(working ? 'working' : 'idle');
    expect(node.reviewWorking).toBe(working);
    expect(reviewWorking(record, [primary, reviewer])).toBe(working);
  }
});

it('updates both detail badges when the same open task finishes a turn, waits, works or blocks', async () => {
  const empty = { pms: [], tasks: [], events: [], home: '', lang: 'zh' };
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(empty);
  vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
    'remote-a': { ...empty, pms: [{ name: 'project-a', repo: '/project-a' }], tasks: [task] },
  });
  vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ tasks: [], total: 0 });
  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [primary], machines: [] });
  const subscribe = vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
  const id = remoteTask.id;
  const tab = { key: id, kind: 'thread' as const, id, title: 'task-1', pinned: true, lastActiveAt: 0 };
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <AppProvider>
        <ThreadDetailTab tab={tab} />
        <MobileWorkbenchSheet open onClose={() => {}} initialTarget={{ kind: 'thread', taskId: id, nonce: 1 }} />
      </AppProvider>,
    ));
    for (const [state, label] of [['done', '本轮完成'], ['idle', '空闲'], ['working', '在干活'], ['blocked', '等你']]) {
      act(() => subscribe.mock.calls[0][0]({ method: 'snapshot', params: { terminals: [terminal('remote-a/t1', state)] } }));
      const badges = container.querySelectorAll('[data-testid="thread-meta-row"] > [data-status]');
      expect(Array.from(badges, badge => badge.textContent)).toEqual([label, label]);
      expect(Array.from(badges, badge => badge.getAttribute('data-pulse'))).toEqual(Array(2).fill(String(state === 'working')));
    }

    const assigned = {
      ...terminal('remote-a/t3', 'working'),
      labels: { 'helper.task': 'task-1', 'helper.of': 'project-a', helper: 'helper-a' },
    };
    act(() => subscribe.mock.calls[0][0]({ method: 'snapshot', params: { terminals: [primary, assigned] } }));
    const badges = container.querySelectorAll('[data-testid="thread-meta-row"] > [data-status]');
    expect(Array.from(badges, badge => badge.textContent)).toEqual(['在干活', '在干活']);
  } finally {
    act(() => root.unmount());
  }
});
