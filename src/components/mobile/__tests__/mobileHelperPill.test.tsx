// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, PmRecord, PmStatePayload, TaskRecord } from '../../../bridge/types';
import { collectProjectHelpers } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import {
  clearMobileProjectEventsCache,
  clearMobileWorkbenchCache,
  MobileConversationView,
  mobileHostAdapter,
  resetMobileHostAdapterStore,
} from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const HOST = { id: 'host-a', name: 'host-a', url: 'https://host-a.example', online: true };

function makeTerm(
  address: string,
  statusState: 'working' | 'blocked' | 'idle' | 'done' = 'working',
  labels: Record<string, string> = {},
): HcTerminal {
  return {
    address,
    state: 'live',
    status: { state: statusState, app: 'claude' },
    labels,
    argv: [],
    cwd: '/workspace/project-a',
    created_ms: 0,
  };
}

function makeBaseState(overrides: Partial<PmStatePayload> = {}): PmStatePayload {
  const pm: PmRecord = {
    name: 'pm-project-a',
    slug: 'project-a',
    project: 'project-a',
    repo: '/workspace/project-a',
    pane: 'hc:t1',
    terminal: 't1',
    status: 'idle',
    kind: 'claude',
    model: 'claude-opus-4-6',
    helpers: [],
  };
  const tasks: TaskRecord[] = [
    {
      id: 'task-1',
      number: 11,
      pm: 'pm-project-a',
      title: 'Polish mobile header spacing',
      status: 'in_progress',
      branch: 'feat/mobile-header',
      base: 'main',
    },
    {
      id: 'task-2',
      number: 12,
      pm: 'pm-project-a',
      title: 'Refine diff viewer performance',
      status: 'review',
      branch: 'feat/diff-perf',
      base: 'main',
    },
  ];
  return {
    home: '/tmp/dudu-helper-pill-test',
    lang: 'zh',
    pms: [pm],
    tasks,
    events: [],
    ...overrides,
  };
}

describe('iOS MobileConversationView Helper pill & Workbench Helpers flow', () => {
  let root: Root;
  let view: HTMLDivElement;

  const render = (node: React.ReactNode) =>
    act(async () => {
      root.render(<AppProvider>{node}</AppProvider>);
    });
  const byId = (name: string) => view.querySelector<HTMLElement>(`[data-testid="${name}"]`);
  const click = (el: HTMLElement | null) =>
    act(async () => {
      el?.click();
    });

  beforeEach(() => {
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();
    resetMobileHostAdapterStore();
    view = document.createElement('div');
    document.body.append(view);
    root = createRoot(view);
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(makeBaseState());
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], from: 0, offset: 0 });
    vi.spyOn(tauriBridge, 'hcRead').mockResolvedValue({ text: '', how: 'screen', complete: true });
    vi.spyOn(mobileHostAdapter, 'listRemoteHosts').mockResolvedValue([HOST]);
    vi.spyOn(mobileHostAdapter, 'getActiveHostId').mockResolvedValue(HOST.id);
    vi.spyOn(mobileHostAdapter, 'getConnectionStatus').mockResolvedValue('connected');
  });

  afterEach(() => {
    act(() => root.unmount());
    view.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('hides the Helper pill when there are no active or recent helpers (including stale ended helpers)', async () => {
    const staleEndedIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    const state = makeBaseState();
    state.pms[0].helpers = [
      {
        name: 'old-audit',
        terminal: 't9',
        status: 'done',
        ended: staleEndedIso,
        summary: 'Completed two days ago',
      },
    ];
    vi.mocked(tauriBridge.pmState).mockResolvedValue(state);

    await render(<MobileConversationView onBackToProjects={() => {}} />);

    expect(byId('mobile-workbench-btn')).toBeTruthy();
    expect(byId('mobile-workbench-btn')!.textContent).toContain('2 线程');
    expect(byId('mobile-helper-pill-btn')).toBeNull();
    expect(byId('mobile-floating-pills-left')).toBeNull();
  });

  it('renders a pulsing working Helper pill for 1 active standalone PM helper and jumps straight to its detail on tap', async () => {
    const state = makeBaseState();
    state.pms[0].helpers = [
      {
        name: 'check-local-ready',
        terminal: 't20',
        pane: 'hc:t20',
        owner: 'pm-project-a',
        status: 'running',
        live_state: 'working',
        kind: 'claude',
        model: 'claude-sonnet-4-6',
        started: new Date(Date.now() - 90_000).toISOString(),
      },
    ];
    vi.mocked(tauriBridge.pmState).mockResolvedValue(state);
    vi.mocked(tauriBridge.hcTerminals).mockResolvedValue({
      terminals: [
        makeTerm('t20', 'working', {
          helper: 'check-local-ready',
          'helper.of': 'pm-project-a',
        }),
      ],
      machines: [],
    });
    const hcReadSpy = vi.mocked(tauriBridge.hcRead).mockResolvedValue({
      text: 'Checking local token & model cache...\nAll paths verified.',
      how: 'screen',
      complete: true,
    });

    await render(<MobileConversationView onBackToProjects={() => {}} />);

    const helperPill = byId('mobile-helper-pill-btn');
    expect(helperPill).toBeTruthy();
    expect(helperPill!.textContent).toContain('1 助手');
    expect(helperPill!.dataset.status).toBe('working');
    expect(helperPill!.dataset.activeCount).toBe('1');

    const dot = byId('mobile-helper-pill-dot');
    expect(dot).toBeTruthy();
    expect(dot!.dataset.status).toBe('working');
    expect(dot!.dataset.pulse).toBe('true');
    expect(dot!.classList.contains('m-dot-working')).toBe(true);

    // Direct jump to that active helper's detail view
    await click(helperPill);
    expect(byId('mobile-workbench-sheet')).toBeTruthy();
    expect(byId('mobile-helper-detail')).toBeTruthy();
    expect(byId('mobile-helper-full-title')!.textContent).toContain('check-local-ready');
    expect(hcReadSpy).toHaveBeenCalledWith('t20', 120);
    expect(byId('mobile-helper-terminal-pre')!.textContent).toContain('All paths verified.');

    // Back returns to workbench index with Helpers section prioritized at the top
    await click(byId('workbench-back-btn'));
    const helpersSection = byId('mobile-workbench-helpers-section');
    expect(helpersSection).toBeTruthy();
    expect(helpersSection!.dataset.prioritized).toBe('true');
  });

  it('prioritizes blocked status dot for multiple active helpers and opens workbench positioned at Helpers list', async () => {
    const state = makeBaseState();
    state.pms[0].helpers = [
      {
        name: 'check-env',
        terminal: 't21',
        owner: 'pm-project-a',
        status: 'running',
        live_state: 'working',
        started: new Date(Date.now() - 120_000).toISOString(),
      },
      {
        name: 'verify-release',
        terminal: 't22',
        owner: 'pm-project-a',
        status: 'running',
        live_state: 'blocked',
        started: new Date(Date.now() - 60_000).toISOString(),
      },
    ];
    vi.mocked(tauriBridge.pmState).mockResolvedValue(state);
    vi.mocked(tauriBridge.hcTerminals).mockResolvedValue({
      terminals: [
        makeTerm('t21', 'working', { helper: 'check-env', 'helper.of': 'pm-project-a' }),
        makeTerm('t22', 'blocked', { helper: 'verify-release', 'helper.of': 'pm-project-a' }),
      ],
      machines: [],
    });
    vi.mocked(tauriBridge.hcRead).mockImplementation(async (addr: string) => ({
      text: `Live terminal stream for ${addr}`,
      how: 'screen',
      complete: true,
    }));

    await render(<MobileConversationView onBackToProjects={() => {}} />);

    const helperPill = byId('mobile-helper-pill-btn')!;
    expect(helperPill.textContent).toContain('2 助手');
    expect(helperPill.dataset.status).toBe('blocked');
    const dot = byId('mobile-helper-pill-dot')!;
    expect(dot.dataset.status).toBe('blocked');
    expect(dot.dataset.pulse).toBe('false');

    // Tapping opens workbench at index with Helpers list positioned first
    await click(helperPill);
    expect(byId('mobile-helper-detail')).toBeNull();
    const helpersSection = byId('mobile-workbench-helpers-section')!;
    expect(helpersSection).toBeTruthy();
    expect(helpersSection.dataset.prioritized).toBe('true');

    // Blocked helper appears first in the list; tapping it opens detail
    const helperButtons = Array.from(
      helpersSection.querySelectorAll<HTMLButtonElement>('[data-testid^="sheet-helper-row-"]'),
    );
    expect(helperButtons.length).toBe(2);
    expect(helperButtons[0].textContent).toContain('verify-release');
    expect(helperButtons[1].textContent).toContain('check-env');

    await click(helperButtons[0]);
    expect(byId('mobile-helper-detail')).toBeTruthy();
    expect(byId('mobile-helper-terminal-pre')!.textContent).toContain('Live terminal stream for t22');

    // Closing and opening via Threads pill resets Helpers priority so threads appear first
    await click(byId('workbench-close-btn'));
    await click(byId('mobile-workbench-btn'));
    expect(byId('mobile-workbench-helpers-section')!.dataset.prioritized).toBe('false');
  });

  it('shows a calm pill without glowing dot for recent ended helpers and falls back to helper summary in detail', async () => {
    const state = makeBaseState();
    state.pms[0].helpers = [
      {
        name: 'probe-deps',
        terminal: '',
        owner: 'pm-project-a',
        status: 'done',
        ended: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
        prompt: 'Inspect dependency lockfile drift',
        summary: 'No dependency drift detected across workspace packages.',
      },
    ];
    vi.mocked(tauriBridge.pmState).mockResolvedValue(state);

    await render(<MobileConversationView onBackToProjects={() => {}} />);

    const helperPill = byId('mobile-helper-pill-btn')!;
    expect(helperPill).toBeTruthy();
    expect(helperPill.textContent).toContain('1 助手');
    expect(helperPill.dataset.status).toBe('done');
    expect(helperPill.dataset.activeCount).toBe('0');
    expect(byId('mobile-helper-pill-dot')).toBeNull();

    await click(helperPill);
    const helpersSection = byId('mobile-workbench-helpers-section')!;
    expect(helpersSection).toBeTruthy();
    const rowBtn = helpersSection.querySelector<HTMLButtonElement>(
      '[data-testid^="sheet-helper-row-"]',
    )!;
    await click(rowBtn);
    expect(byId('mobile-helper-detail')).toBeTruthy();
    expect(byId('mobile-helper-summary-body')!.textContent).toContain(
      'No dependency drift detected across workspace packages.',
    );
  });

  it('coexists cleanly on one row with Threads pill and .m-jump-bottom in English and links back to parent thread', async () => {
    const state = makeBaseState({ lang: 'en' });
    state.tasks[0].status = 'blocked';
    state.tasks[0].options = ['Ship now', 'Hold'];
    state.pms[0].helpers = [
      {
        name: 'triage-header',
        terminal: 't30',
        owner: 'pm-project-a',
        for_task: 'task-1',
        status: 'running',
        live_state: 'working',
        started: new Date(Date.now() - 30_000).toISOString(),
      },
    ];
    vi.mocked(tauriBridge.pmState).mockResolvedValue(state);
    vi.mocked(tauriBridge.hcTerminals).mockResolvedValue({
      terminals: [
        makeTerm('t30', 'working', {
          helper: 'triage-header',
          'helper.task': 'task-1',
        }),
      ],
      machines: [],
    });
    vi.mocked(tauriBridge.hcRead).mockResolvedValue({
      text: 'Inspecting task-1 header margins...',
      how: 'screen',
      complete: true,
    });

    await render(<MobileConversationView onBackToProjects={() => {}} />);

    // Scroll stream up so `.m-jump-bottom` appears alongside Threads + Helper pills
    const stream = byId('mobile-conversation-scroll')!;
    Object.defineProperties(stream, {
      clientHeight: { value: 240, configurable: true },
      scrollHeight: { value: 1200, configurable: true },
    });
    stream.scrollTop = 100;
    await act(async () => {
      stream.dispatchEvent(new Event('scroll'));
    });

    const floatingRow = byId('mobile-composer-floating-row')!;
    const threadsBtn = byId('mobile-workbench-btn')!;
    const helperBtn = byId('mobile-helper-pill-btn')!;
    const jumpBtn = byId('mobile-jump-bottom-btn')!;

    expect(floatingRow.style.flexWrap).toBe('nowrap');
    expect(floatingRow.contains(threadsBtn)).toBe(true);
    expect(floatingRow.contains(helperBtn)).toBe(true);
    expect(floatingRow.contains(jumpBtn)).toBe(true);
    expect(jumpBtn.classList.contains('m-jump-bottom')).toBe(true);
    expect(helperBtn.classList.contains('m-helper-pill')).toBe(true);
    expect(threadsBtn.textContent).toContain('2 Threads');
    expect(helperBtn.textContent).toContain('1 Helper');
    expect(jumpBtn.textContent).toContain('Jump to latest');

    // Helper pill sits immediately to the right of the Threads pill inside the left pill group
    const leftGroup = byId('mobile-floating-pills-left')!;
    expect(leftGroup.children[0]).toBe(threadsBtn);
    expect(leftGroup.children[1]).toBe(helperBtn);

    // Direct jump opens task-attached helper detail with parent-thread navigation
    await click(helperBtn);
    expect(byId('mobile-helper-detail')).toBeTruthy();
    const openThreadBtn = byId('mobile-helper-open-thread-btn');
    expect(openThreadBtn).toBeTruthy();
    expect(openThreadBtn!.textContent).toContain('#11');

    await click(openThreadBtn);
    expect(byId('mobile-thread-detail')).toBeTruthy();
    expect(byId('mobile-thread-full-title')!.textContent).toContain('Polish mobile header spacing');
  });

  it('collectProjectHelpers resolves remote machine helpers, unrecorded live helper terminals, and excludes closed-task ended helpers', () => {
    const now = Date.now();
    const remotePm: PmRecord = {
      name: 'remote-a/pm-alpha',
      slug: 'alpha',
      machine: 'remote-a',
      repo: '/srv/repos/alpha',
      pane: 'hc:t1',
      status: 'idle',
      helpers: [
        {
          name: 'sync-remote',
          terminal: 't5',
          status: 'running',
          live_state: 'working',
          started: new Date(now - 60_000).toISOString(),
        },
        {
          name: 'closed-task-helper',
          terminal: 't6',
          for_task: 'task-done',
          status: 'done',
          ended: new Date(now - 120_000).toISOString(),
        },
      ],
    };
    const tasks: TaskRecord[] = [
      {
        id: 'remote-a/task-done',
        sourceId: 'task-done',
        pm: 'remote-a/pm-alpha',
        machine: 'remote-a',
        title: 'Closed task',
        status: 'merged',
      },
    ];
    const terminals: HcTerminal[] = [
      makeTerm('remote-a/t5', 'working', { helper: 'sync-remote', 'helper.of': 'pm-alpha' }),
      makeTerm('remote-a/t8', 'blocked', { helper: 'live-probe', 'helper.of': 'pm-alpha' }),
      makeTerm('t9', 'working', { helper: 'other-machine-helper', 'helper.of': 'pm-alpha' }),
    ];

    const summary = collectProjectHelpers(remotePm, tasks, terminals, { lang: 'en', nowMs: now });
    expect(summary.activeCount).toBe(2);
    expect(summary.blockedCount).toBe(1);
    expect(summary.workingCount).toBe(1);
    expect(summary.recentEnded.length).toBe(0);
    expect(summary.pillStatus).toBe('blocked');
    expect(summary.active.map((h) => h.name)).toEqual(['live-probe', 'sync-remote']);
    expect(summary.active[0].terminalAddress).toBe('remote-a/t8');
    expect(summary.active[0].shortAddress).toBe('hc:t8');
    expect(summary.active[1].terminalAddress).toBe('remote-a/t5');
  });
});
