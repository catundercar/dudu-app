// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, PmRecord, QuickSessionRecord, TaskRecord } from '../../../bridge/types';
import {
  isThreadSectionExpanded,
  readThreadSectionPrefs,
  setThreadSectionPref,
  THREAD_SECTIONS_COLLAPSE_KEY,
  toggleThreadSectionPref,
  writeThreadSectionPrefs,
} from '../../../domain';
import { AppProvider, useApp } from '../../../state/AppContext';
import { BoardView } from '../../board/BoardView';
import { MobileWorkbenchSheet } from '../../mobile/MobileWorkbenchSheet';
import { ThreadsIndexView } from '../ThreadsIndexView';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function makeSyntheticState(): {
  pms: PmRecord[];
  tasks: TaskRecord[];
  terminals: HcTerminal[];
  quickSessions: QuickSessionRecord[];
} {
  const nowIso = '2026-12-07 04:00:00';
  const pms: PmRecord[] = [
    {
      name: 'pm-alpha',
      project: 'alpha',
      slug: 'alpha',
      repo: '/tmp/synthetic-alpha',
      status: 'working',
      archived_count: 12,
      archived_tasks: [
        {
          id: 'alpha-arch-1',
          title: 'Alpha archived task',
          status: 'done',
          archived_at: '2026-01-01',
        },
      ],
      helpers: [
        {
          name: 'helper-alpha-1',
          terminal: 'hc:h1',
          pane: 'hc:h1',
          status: 'working',
          kind: 'codex',
          started: nowIso,
        },
      ],
    },
    {
      name: 'pm-beta',
      project: 'beta',
      slug: 'beta',
      repo: '/tmp/synthetic-beta',
      status: 'idle',
      helpers: [
        {
          name: 'helper-beta-1',
          terminal: 'hc:h2',
          pane: 'hc:h2',
          status: 'idle',
          kind: 'claude',
          started: nowIso,
        },
      ],
    },
  ];

  const tasks: TaskRecord[] = [
    {
      id: 'alpha-wait-1',
      number: 101,
      pm: 'pm-alpha',
      title: 'Alpha blocked task',
      status: 'blocked',
      pane: 'hc:t1',
      updated: nowIso,
    },
    {
      id: 'alpha-work-1',
      number: 102,
      pm: 'pm-alpha',
      title: 'Alpha working task',
      status: 'in_progress',
      pane: 'hc:t2',
      updated: nowIso,
    },
    {
      id: 'alpha-pause-1',
      number: 103,
      pm: 'pm-alpha',
      title: 'Alpha paused task',
      status: 'paused',
      updated: nowIso,
    },
    {
      id: 'alpha-prop-1',
      number: 104,
      pm: 'pm-alpha',
      title: 'Alpha proposed task',
      status: 'proposed',
      updated: nowIso,
    },
    {
      id: 'alpha-fin-1',
      number: 100,
      pm: 'pm-alpha',
      title: 'Alpha finished task',
      status: 'merged',
      commit: 'abc1234',
      updated: nowIso,
    },
    {
      id: 'alpha-arch-1',
      number: 9,
      pm: 'pm-alpha',
      title: 'Alpha archived task',
      status: 'done',
      archived_at: '2026-01-01',
      updated: '2026-01-01 00:00:00',
    },
    {
      id: 'beta-pause-1',
      number: 201,
      pm: 'pm-beta',
      title: 'Beta paused task',
      status: 'paused',
      updated: nowIso,
    },
    {
      id: 'beta-work-1',
      number: 202,
      pm: 'pm-beta',
      title: 'Beta working task',
      status: 'in_progress',
      updated: nowIso,
    },
  ];

  const terminals: HcTerminal[] = [
    {
      address: 't1',
      state: 'live',
      labels: { task: 'alpha-wait-1' },
      argv: ['claude'],
      cwd: '/tmp/synthetic-alpha',
      created_ms: 1000,
      status: { state: 'blocked', app: 'claude' },
    },
    {
      address: 't2',
      state: 'live',
      labels: { task: 'alpha-work-1' },
      argv: ['codex'],
      cwd: '/tmp/synthetic-alpha',
      created_ms: 1001,
      status: { state: 'working', app: 'codex' },
    },
    {
      address: 'h1',
      state: 'live',
      labels: { 'helper.of': 'pm-alpha', helper: 'helper-alpha-1' },
      argv: ['codex'],
      cwd: '/tmp/synthetic-alpha',
      created_ms: 1002,
      status: { state: 'working', app: 'codex' },
    },
    {
      address: 'h2',
      state: 'live',
      labels: { 'helper.of': 'pm-beta', helper: 'helper-beta-1' },
      argv: ['claude'],
      cwd: '/tmp/synthetic-beta',
      created_ms: 1003,
      status: { state: 'idle', app: 'claude' },
    },
    {
      address: 's1',
      state: 'live',
      title: 'Alpha live session',
      labels: {},
      argv: ['claude'],
      cwd: '/tmp/synthetic-alpha',
      created_ms: 1004,
      status: { state: 'idle', app: 'claude' },
    },
  ];

  const quickSessions: QuickSessionRecord[] = [
    {
      id: 'q-alpha-1',
      title: 'Alpha temp chat',
      title_source: 'manual',
      project: 'alpha',
      project_slug: 'alpha',
      kind: 'claude',
      profile: 'default',
      model: 'claude',
      effort: 'medium',
      terminal: 'q1',
      pane: 'hc:q1',
      status: 'idle',
      turn_count: 1,
      scratch_files_count: 0,
      created_at: nowIso,
      updated_at: nowIso,
      last_active_at: nowIso,
      last_active_ms: 1_765_080_000_000,
      pinned: false,
      archived: false,
      cwd: '/tmp/synthetic-alpha',
    },
  ];

  return { pms, tasks, terminals, quickSessions };
}

function mockBridgeWithSyntheticState() {
  const { pms, tasks, terminals, quickSessions } = makeSyntheticState();
  const payload = {
    home: '/tmp/synthetic-home',
    lang: 'zh' as const,
    pms,
    tasks,
    events: [],
    quick_sessions: quickSessions,
  };
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(payload);
  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals, machines: [] });
  vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
    agents: {},
    summary: { detected: ['claude'], installed: ['claude'], outdated: [], ready: ['claude'] },
  });
  vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
    tasks: [],
    total: 1,
    more: false,
  });
  return { pms, tasks, terminals, quickSessions };
}

function AppHarnessControls() {
  const { selectProject, focusHelpersInPanel } = useApp();
  return (
    <div>
      <button type="button" data-testid="switch-alpha" onClick={() => selectProject('pm-alpha')}>
        alpha
      </button>
      <button type="button" data-testid="switch-beta" onClick={() => selectProject('pm-beta')}>
        beta
      </button>
      <button type="button" data-testid="focus-helpers" onClick={() => focusHelpersInPanel()}>
        helpers
      </button>
    </div>
  );
}

describe('Thread section collapse persistence & UI across Desktop Threads, Board, and Mobile', () => {
  let container: HTMLDivElement | null = null;
  let memStorage: Storage;

  beforeEach(() => {
    vi.useFakeTimers();
    memStorage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', {
      value: memStorage,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, 'localStorage', {
      value: memStorage,
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (container) {
      container.remove();
      container = null;
    }
  });

  it('reads, writes, toggles, and sanitizes section collapse preferences in localStorage', () => {
    const store = createMemoryStorage();
    expect(readThreadSectionPrefs(store)).toEqual({});
    expect(isThreadSectionExpanded({}, 'working', true)).toBe(true);
    expect(isThreadSectionExpanded({}, 'archived', false)).toBe(false);

    const afterToggle = toggleThreadSectionPref({}, 'paused', true, store);
    expect(afterToggle).toEqual({ paused: false });
    expect(readThreadSectionPrefs(store)).toEqual({ paused: false });
    expect(isThreadSectionExpanded(afterToggle, 'paused', true)).toBe(false);

    const afterSet = setThreadSectionPref(afterToggle, 'archived', true, store);
    expect(afterSet).toEqual({ paused: false, archived: true });
    expect(JSON.parse(store.getItem(THREAD_SECTIONS_COLLAPSE_KEY) || '{}')).toEqual({
      paused: false,
      archived: true,
    });

    // Malformed JSON and non-boolean / prototype-pollution keys are ignored safely
    store.setItem(THREAD_SECTIONS_COLLAPSE_KEY, '{not-valid-json');
    expect(readThreadSectionPrefs(store)).toEqual({});

    store.setItem(
      THREAD_SECTIONS_COLLAPSE_KEY,
      '{"working":false,"bad":"yes","__proto__":true,"constructor":false}',
    );
    expect(readThreadSectionPrefs(store)).toEqual({ working: false });

    writeThreadSectionPrefs({ helpers: false }, store);
    expect(readThreadSectionPrefs(store)).toEqual({ helpers: false });
  });

  it('toggles all Desktop ThreadsIndexView sections, updates aria-expanded, persists across project switch & reload, and auto-expands helpers on focus', async () => {
    mockBridgeWithSyntheticState();
    localStorage.setItem('dudu.activeProject', 'pm-alpha');

    container = document.createElement('div');
    document.body.appendChild(container);
    let root = createRoot(container);

    const renderView = async () => {
      await act(async () => {
        root.render(
          <AppProvider>
            <AppHarnessControls />
            <ThreadsIndexView panelWidth={360} />
          </AppProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await renderView();

    // Default expanded sections show items; archived starts collapsed
    const waitingToggle = container.querySelector<HTMLButtonElement>('[data-testid="threads-group-toggle-waiting"]');
    const workingToggle = container.querySelector<HTMLButtonElement>('[data-testid="threads-group-toggle-working"]');
    const pausedToggle = container.querySelector<HTMLButtonElement>('[data-testid="threads-group-toggle-paused"]');
    const proposedToggle = container.querySelector<HTMLButtonElement>('[data-testid="threads-group-toggle-proposed"]');
    const helpersToggle = container.querySelector<HTMLButtonElement>('[data-testid="threads-group-toggle-helpers"]');
    const tempToggle = container.querySelector<HTMLButtonElement>('[data-testid="threads-group-toggle-temp_sessions"]');
    const sessionsToggle = container.querySelector<HTMLButtonElement>('[data-testid="threads-group-toggle-sessions"]');
    const finishedToggle = container.querySelector<HTMLButtonElement>('[data-testid="threads-group-toggle-finished"]');
    const archivedToggle = container.querySelector<HTMLButtonElement>('[data-testid="threads-group-toggle-archived"]');

    expect(waitingToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(workingToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(pausedToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(proposedToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(helpersToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(tempToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(sessionsToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(finishedToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(archivedToggle?.getAttribute('aria-expanded')).toBe('false');

    expect(container.textContent).toContain('Alpha paused task');
    expect(container.textContent).toContain('helper-alpha-1');
    expect(container.textContent).toContain('Alpha temp chat');
    expect(container.textContent).toContain('Alpha live session');
    expect(container.textContent).toContain('Alpha finished task');
    expect(container.textContent).not.toContain('Alpha archived task');

    // Collapse paused, helpers, sessions, finished; expand archived
    await act(async () => {
      pausedToggle?.click();
      helpersToggle?.click();
      sessionsToggle?.click();
      finishedToggle?.click();
      archivedToggle?.click();
    });

    expect(pausedToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(helpersToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(sessionsToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(finishedToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(archivedToggle?.getAttribute('aria-expanded')).toBe('true');

    expect(container.textContent).not.toContain('Alpha paused task');
    expect(container.textContent).not.toContain('helper-alpha-1');
    expect(container.textContent).not.toContain('Alpha live session');
    expect(container.textContent).not.toContain('Alpha finished task');
    expect(container.textContent).toContain('Alpha archived task');

    // Clicking trailing + New button does NOT collapse temp_sessions
    const newTempBtn = container.querySelector<HTMLButtonElement>('[data-testid="project-new-temp-session-btn"]');
    expect(newTempBtn).toBeTruthy();
    await act(async () => {
      newTempBtn?.click();
    });
    expect(tempToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Alpha temp chat');

    // Re-expand sessions by clicking header again
    await act(async () => {
      sessionsToggle?.click();
    });
    expect(sessionsToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Alpha live session');

    // Switching projects preserves collapsed preferences by group key
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="switch-beta"]')?.click();
      await Promise.resolve();
    });
    const betaPausedToggle = container.querySelector<HTMLButtonElement>('[data-testid="threads-group-toggle-paused"]');
    const betaHelpersToggle = container.querySelector<HTMLButtonElement>('[data-testid="threads-group-toggle-helpers"]');
    expect(betaPausedToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(betaHelpersToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('Beta paused task');
    expect(container.textContent).not.toContain('helper-beta-1');
    expect(container.textContent).toContain('Beta working task');

    // Focusing helpers via header pill auto-expands helpers section
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="focus-helpers"]')?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="threads-group-toggle-helpers"]')?.getAttribute('aria-expanded'),
    ).toBe('true');
    expect(container.textContent).toContain('helper-beta-1');

    // Remounting (refresh) restores persisted localStorage preferences
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    localStorage.setItem('dudu.activeProject', 'pm-alpha');
    await renderView();

    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="threads-group-toggle-paused"]')?.getAttribute('aria-expanded'),
    ).toBe('false');
    expect(container.textContent).not.toContain('Alpha paused task');
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="threads-group-toggle-archived"]')?.getAttribute('aria-expanded'),
    ).toBe('true');
    expect(container.textContent).toContain('Alpha archived task');

    await act(async () => {
      root.unmount();
    });
  });

  it('toggles Desktop BoardView ended fold and Kanban columns with aria-expanded and localStorage persistence', async () => {
    mockBridgeWithSyntheticState();
    container = document.createElement('div');
    document.body.appendChild(container);
    let root = createRoot(container);

    const renderBoard = async () => {
      await act(async () => {
        root.render(
          <AppProvider>
            <BoardView />
          </AppProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await renderBoard();

    // Flow view ended fold starts collapsed and persists expansion via useThreadSectionPrefs
    const endedToggle = container.querySelector<HTMLElement>(
      '[data-testid="board-ended-toggle-pm-alpha"]',
    );
    expect(endedToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="board-task-row-alpha-pause-1"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="board-task-row-alpha-fin-1"]')).toBeNull();

    await act(async () => {
      endedToggle?.click();
    });

    expect(endedToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-testid="board-task-row-alpha-fin-1"]')).toBeTruthy();

    // Switch to Status Board (Kanban) and collapse the Paused column
    const kanbanTab = container.querySelector<HTMLButtonElement>(
      '[data-testid="board-view-tab-kanban"]',
    );
    await act(async () => {
      kanbanTab?.click();
    });
    const pausedColToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="kanban-col-toggle-paused"]',
    );
    expect(
      container.querySelector('[data-testid="kanban-col-paused"]')?.getAttribute('data-collapsed'),
    ).toBe('false');
    await act(async () => {
      pausedColToggle?.click();
    });
    expect(
      container.querySelector('[data-testid="kanban-col-paused"]')?.getAttribute('data-collapsed'),
    ).toBe('true');

    // Remount persists both Kanban column collapse and Flow ended fold preferences
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await renderBoard();

    expect(
      container.querySelector('[data-testid="kanban-col-paused"]')?.getAttribute('data-collapsed'),
    ).toBe('true');

    const flowTab = container.querySelector<HTMLButtonElement>(
      '[data-testid="board-view-tab-flow"]',
    );
    await act(async () => {
      flowTab?.click();
    });
    expect(
      container
        .querySelector<HTMLElement>('[data-testid="board-ended-toggle-pm-alpha"]')
        ?.getAttribute('aria-expanded'),
    ).toBe('true');
    expect(container.querySelector('[data-testid="board-task-row-alpha-fin-1"]')).toBeTruthy();

    await act(async () => {
      root.unmount();
    });
  });

  it('toggles all MobileWorkbenchSheet thread sections with aria-expanded, localStorage persistence, and prioritizeHelpers auto-expand', async () => {
    mockBridgeWithSyntheticState();
    localStorage.setItem('dudu.activeProject', 'pm-alpha');

    container = document.createElement('div');
    document.body.appendChild(container);
    let root = createRoot(container);

    const renderMobileSheet = async (focusHelpers = false) => {
      await act(async () => {
        root.render(
          <AppProvider>
            <MobileWorkbenchSheet
              open
              initialTab="threads"
              initialTarget={focusHelpers ? { kind: 'helpers', nonce: 1 } : null}
              onClose={() => {}}
              onNewProjectQuickSession={() => {}}
            />
          </AppProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await renderMobileSheet(false);

    const pausedToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-threads-group-toggle-paused"]',
    );
    const helpersToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-threads-group-toggle-helpers"]',
    );
    const sessionsToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-threads-group-toggle-sessions"]',
    );
    const finishedToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-threads-finished-toggle"]',
    );
    const archivedToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-threads-archived-toggle"]',
    );

    expect(pausedToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(helpersToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(sessionsToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(finishedToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(archivedToggle?.getAttribute('aria-expanded')).toBe('false');

    expect(container.textContent).toContain('Alpha paused task');
    expect(container.textContent).toContain('helper-alpha-1');
    expect(container.textContent).toContain('Alpha live session');
    expect(container.textContent).not.toContain('Alpha finished task');
    expect(container.textContent).not.toContain('Alpha archived task');

    // Collapse paused & helpers; expand finished & archived
    await act(async () => {
      pausedToggle?.click();
      helpersToggle?.click();
      finishedToggle?.click();
      archivedToggle?.click();
    });

    expect(pausedToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(helpersToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(finishedToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(archivedToggle?.getAttribute('aria-expanded')).toBe('true');

    expect(container.textContent).not.toContain('Alpha paused task');
    expect(container.textContent).not.toContain('helper-alpha-1');
    expect(container.textContent).toContain('Alpha finished task');
    expect(container.textContent).toContain('Alpha archived task');

    // Re-expand paused
    await act(async () => {
      pausedToggle?.click();
    });
    expect(pausedToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Alpha paused task');

    // Remount persists finished=true, helpers=false, archived=true
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await renderMobileSheet(false);

    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-threads-group-toggle-helpers"]')?.getAttribute('aria-expanded'),
    ).toBe('false');
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-threads-finished-toggle"]')?.getAttribute('aria-expanded'),
    ).toBe('true');
    expect(container.textContent).toContain('Alpha finished task');

    // Opening with prioritizeHelpers=true auto-expands helpers
    await renderMobileSheet(true);
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-threads-group-toggle-helpers"]')?.getAttribute('aria-expanded'),
    ).toBe('true');
    expect(container.textContent).toContain('helper-alpha-1');

    await act(async () => {
      root.unmount();
    });
  });
});
