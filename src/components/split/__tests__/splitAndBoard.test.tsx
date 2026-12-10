// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import { AppProvider, useApp } from '../../../state/AppContext';
import { BoardView } from '../../board';
import { SplitWorkbench } from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function PanelController() {
  const { openThreadInPanel, openDocInPanel, setBoardViewMode } = useApp();
  return (
    <div>
      <button
        type="button"
        data-testid="open-thread-btn"
        onClick={() => openThreadInPanel('t-1', { title: '#12 Implement split card' })}
      >
        Open Thread
      </button>
      <button
        type="button"
        data-testid="open-proposed-thread-btn"
        onClick={() => openThreadInPanel('t-proposed', { title: '#13 Planned backlog item' })}
      >
        Open Proposed Thread
      </button>
      <button
        type="button"
        data-testid="open-doc-btn"
        onClick={() =>
          openDocInPanel({
            kind: 'doc',
            id: 'docs/plan.md',
            title: 'plan.md',
            payload: { root: 'docs', path: 'plan.md', writable: true },
          })
        }
      >
        Open Doc
      </button>
      <button
        type="button"
        data-testid="switch-list-btn"
        onClick={() => setBoardViewMode('kanban')}
      >
        Kanban Mode
      </button>
    </div>
  );
}

describe('SplitWorkbench & BoardView components', () => {
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(window, 'innerWidth', {
      value: 1440,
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

  it('renders SplitWorkbench index, switches to ThreadDetailTab & DocTabView in split mode, and renders BoardView graph & list', async () => {
    let pmStateCalls = 0;
    vi.spyOn(tauriBridge, 'pmState').mockImplementation(() => {
      pmStateCalls += 1;
      const payload = {
        home: '/tmp/dudu-test',
        lang: 'en' as const,
        pms: [
          {
            name: 'pm-orbit',
            project: 'orbit',
            slug: 'orbit',
            repo: '/tmp/orbit',
            status: 'working',
          },
        ],
        tasks: [
          {
            id: 't-1',
            number: 12,
            pm: 'pm-orbit',
            title: 'Implement split card',
            status: 'in_progress',
            branch: 'feat/split-card',
            worker: { kind: 'agy', model: 'neon' },
            steps: [
              { text: 'Build header', done: true },
              { text: 'Build resize grip', status: 'doing' },
            ],
            updated: '2026-11-28 05:00:00',
          },
          {
            id: 't-proposed',
            number: 13,
            pm: 'pm-orbit',
            title: 'Planned backlog item',
            status: 'proposed',
            log: [{ at: '2026-11-28 05:02:00', by: 'pm', text: 'Proposed waiting for dispatch' }],
            updated: '2026-11-28 05:02:00',
          },
        ],
        events: [
          {
            at: '2026-11-28 05:01:00',
            type: 'pm',
            pm: 'pm-orbit',
            text: 'Split workbench started.',
          },
        ],
      };
      // First call resolves immediately; subsequent re-effect calls settle on timer so AppProvider doesn't spin microtasks
      if (pmStateCalls === 1) return Promise.resolve(payload);
      return new Promise((resolve) => setTimeout(() => resolve(payload), 10_000));
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {
        claude: {
          label: 'Claude Code',
          home: '~/.claude',
          detected: true,
          skill_present: true,
          script_matches: true,
        },
      },
      summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'change') {
        const view = args[args.indexOf('--view') + 1];
        const envelope = { schema: 'task-diff/v1', view, project: args[0], task: args[1],
          state: 'ok', snapshot: 'snapshot-a', next_cursor: null };
        if (view === 'summary') return { ...envelope, warnings: [], touched: [], repos: [{
          repo_id: 'repo-a', alias: 'repo-a', state: 'ok', ownership: 'exclusive', branch: 'branch-a',
          files: 1, plus: 1, minus: 0, stats_complete: true, counts: { committed: 0, working: 0, untracked: 1 },
        }] };
        if (view === 'files') return { ...envelope, repo_id: 'repo-a', files: [{
          path_key: 'path-a', path: 'a.txt', scope: 'untracked', status: '??',
          parts: [{ file_id: 'file-a', stage: 'untracked', preview: 'text' }],
        }] };
        return { ...envelope, repo_id: 'repo-a', file_id: 'file-a', stage: 'untracked', lines: [{ kind: 'add', text: 'line-a' }] };
      }
      if (sub === 'file') {
        return {
          root: 'docs',
          path: 'plan.md',
          text: '# Plan\n\nHello split view.',
          size: 28,
          version: 'v1',
        };
      }
      if (sub === 'log') {
        return {
          entries: [{ n: 0, at: '2026-11-28 05:00:00', by: 'worker', text: 'status=in_progress' }],
          earlier: 0,
          total: 1,
        };
      }
      if (sub === 'session') {
        return {
          items: [
            {
              type: 'text',
              at: '2026-11-28 05:00:30',
              text: 'Finished implementing split card header.',
            },
          ],
          from: 0,
          earlier: false,
        };
      }
      return {};
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <PanelController />
          <SplitWorkbench viewWidth={1280} />
          <BoardView />
        </AppProvider>,
      );
    });

    // Threads index shows #12 task and BoardView shows orbit PM node
    expect(container.textContent).toContain('Implement split card');
    expect(container.textContent).toContain('orbit');
    expect(container.querySelector('.panel-grip')).not.toBeNull();

    // Open thread detail tab -> expands to split mode, puts Conversation left of Log, and defaults to Conversation
    const openThreadBtn = container.querySelector('[data-testid="open-thread-btn"]') as HTMLButtonElement;
    await act(async () => {
      openThreadBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('feat/split-card');
    expect(container.textContent).toContain('Changes');
    const desktopSubTabs = Array.from(
      container.querySelectorAll('[data-testid^="thread-subtab-"]'),
    ) as HTMLButtonElement[];
    expect(desktopSubTabs.map((b) => b.dataset.testid)).toEqual([
      'thread-subtab-session',
      'thread-subtab-log',
      'thread-subtab-changes',
    ]);
    expect(desktopSubTabs.map((b) => b.textContent)).toEqual(['Conversation', 'Log', 'Changes']);
    expect(desktopSubTabs[0].getAttribute('aria-selected')).toBe('true');
    expect(desktopSubTabs[1].getAttribute('aria-selected')).toBe('false');
    expect(container.textContent).toContain('Finished implementing split card header.');

    await act(async () => desktopSubTabs[2].click());
    await act(async () => container!.querySelector<HTMLButtonElement>('.td-card-button')!.click());
    await act(async () => container!.querySelector<HTMLButtonElement>('[data-file-id="file-a"]')!.click());
    expect(container.querySelector('.td-patch')?.textContent).toContain('line-a');
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('.td-patch')).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('[data-file-id="file-a"]'));
    expect(desktopSubTabs[2].getAttribute('aria-selected')).toBe('true');

    // Open unstarted proposed thread -> automatically falls back to Log tab
    const openProposedBtn = container.querySelector(
      '[data-testid="open-proposed-thread-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      openProposedBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const proposedSessionTab = container.querySelector(
      '[data-testid="thread-subtab-session"]',
    ) as HTMLButtonElement;
    const proposedLogTab = container.querySelector(
      '[data-testid="thread-subtab-log"]',
    ) as HTMLButtonElement;
    expect(proposedSessionTab.getAttribute('aria-selected')).toBe('false');
    expect(proposedLogTab.getAttribute('aria-selected')).toBe('true');
    expect(container.textContent).toContain('status=in_progress');

    // Open doc tab -> keeps both tabs in multi-tab strip and renders markdown content
    const openDocBtn = container.querySelector('[data-testid="open-doc-btn"]') as HTMLButtonElement;
    await act(async () => {
      openDocBtn.click();
    });
    expect(container.textContent).toContain('docs/plan.md');
    expect(container.textContent).toContain('Hello split view.');

    // Switch BoardView to Linear Status Board (Kanban) mode
    const switchListBtn = container.querySelector('[data-testid="switch-list-btn"]') as HTMLButtonElement;
    await act(async () => {
      switchListBtn.click();
    });
    expect(container.querySelector('[data-testid="board-kanban-view"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="kanban-col-in_progress"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="kanban-col-proposed"]')).toBeTruthy();

    await act(async () => {
      root.unmount();
    });
  });
});
