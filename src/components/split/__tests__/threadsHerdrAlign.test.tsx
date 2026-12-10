// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, TaskRecord } from '../../../bridge/types';
import { AppProvider } from '../../../state/AppContext';
import { Sidebar } from '../../sidebar/Sidebar';
import { SplitWorkbench } from '../SplitWorkbench';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('ThreadsIndexView Herdr craft alignment & no left accent bars', () => {
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    try {
      if (typeof localStorage !== 'undefined' && typeof localStorage?.clear === 'function') {
        localStorage.clear();
      }
    } catch {
      /* ignore Node localStorage stub */
    }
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

  it('guards Threads, Library, and Memory index views against AI-slop borderLeft accent bars', () => {
    const splitDir = path.resolve(__dirname, '..');
    for (const file of ['ThreadsIndexView.tsx', 'LibraryIndexView.tsx', 'MemoryIndexView.tsx']) {
      const src = fs.readFileSync(path.join(splitDir, file), 'utf8');
      expect(src, `${file} must not use borderLeft / border-left accent bars`).not.toMatch(
        /\bborderLeft\b|\bborder-left\b/,
      );
    }
  });

  it('renders Herdr-aligned groups (review inside Working), inline single-worker chip, multi-agent sub-rows, multi-folder pills, sessions, finished Show more, and keyboard nav without borderLeft', async () => {
    const openTermSpy = vi.spyOn(tauriBridge, 'openExternalTerminal').mockResolvedValue();

    const terminals: HcTerminal[] = [
      {
        address: 't447',
        state: 'live',
        labels: { task: 'task-447' },
        argv: ['agy'],
        cwd: '/repo/dudu-app',
        created_ms: 1000,
        status: { state: 'idle', app: 'agy' },
      },
      {
        address: 't450w',
        state: 'live',
        labels: { task: 'task-450' },
        argv: ['claude'],
        cwd: '/repo/dudu',
        created_ms: 1001,
        status: { state: 'working', app: 'claude' },
      },
      {
        address: 't450r',
        state: 'live',
        labels: { task: 'task-450-rev' },
        argv: ['agy'],
        cwd: '/repo/dudu',
        created_ms: 1002,
        status: { state: 'working', app: 'agy' },
      },
      {
        address: 't1mn',
        state: 'live',
        title: 'Dudu 私信窗口异常',
        labels: {},
        argv: ['claude'],
        cwd: '/repo/dudu',
        created_ms: 1003,
        status: { state: 'idle', app: 'claude' },
      },
    ];

    const finishedTasks: TaskRecord[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `fin-${idx + 1}`,
      number: 460 - idx,
      pm: 'pm-dudu',
      title: `Finished task #${460 - idx}`,
      status: 'merged',
      commit: idx === 0 ? '3dc418d9999' : '',
      folder_alias: idx % 2 === 0 ? 'dudu-app' : 'dudu',
      updated: `2026-11-30 02:${String(50 - idx).padStart(2, '0')}:00`,
    }));

    const tasks: TaskRecord[] = [
      {
        id: 'task-447',
        number: 447,
        pm: 'pm-dudu',
        title: '重编重启 dudu-daemon 并装机 iOS (#444+#445)',
        status: 'review',
        pane: 'hc:t447',
        folder_alias: 'dudu-app',
        worker: { kind: 'agy', model: 'neon', effort: 'medium' },
        updated: '2026-11-30 03:10:00',
      },
      {
        id: 'task-450',
        number: 450,
        pm: 'pm-dudu',
        title: 'Multi-agent implementation & review',
        status: 'in_progress',
        pane: 'hc:t450w',
        folder_alias: 'dudu',
        worker: { kind: 'claude', model: 'claude-opus-4-6', effort: 'high' },
        updated: '2026-11-30 03:09:00',
      },
      {
        id: 'task-450-rev',
        pm: 'pm-dudu',
        review_of: 'task-450',
        title: 'Review 450',
        status: 'in_progress',
        pane: 'hc:t450r',
        worker: { kind: 'agy', model: 'neon', effort: 'medium' },
        updated: '2026-11-30 03:09:30',
      },
      {
        id: 'task-288',
        number: 288,
        pm: 'pm-dudu',
        title: '升级 Herdr app（连带 herdr-core）',
        status: 'proposed',
        updated: '2026-11-29 10:00:00',
      },
      {
        id: 'task-192',
        number: 192,
        pm: 'pm-dudu',
        title: '引用：选中文字弹浮条',
        status: 'proposed',
        depends_on: ['task-288'],
        updated: '2026-11-29 09:00:00',
      },
      { id: 'parent-530', number: 530, pm: 'pm-dudu', title: 'Parent', status: 'in_progress' },
      { id: 'child-531', number: 531, parent: 'parent-530', pm: 'pm-dudu', title: 'Child',
        status: 'in_progress', worker: { kind: 'codex' } },
      { id: 'alpha-0', pm: 'pm-dudu', title: 'Bootstrap schema folder', status: 'done', archived_at: '2026-11-27' },
      ...finishedTasks,
    ];

    let pmStateCalls = 0;
    vi.spyOn(tauriBridge, 'pmState').mockImplementation(() => {
      pmStateCalls += 1;
      const payload = {
        home: '/tmp/dudu-test',
        lang: 'en' as const,
        pms: [
          {
            name: 'pm-dudu',
            project: 'dudu',
            slug: 'dudu',
            repo: '/repo/dudu',
            archived_count: 730,
            archived_tasks: Array.from({ length: 50 }, (_, i) => ({
              id: `alpha-${i}`, title: i ? `Archived task ${i}` : 'Bootstrap schema folder',
              status: 'done', archived_at: '2026-11-27',
            })),
            folders: [
              { path: '/repo/dudu', alias: 'dudu', git: true },
              { path: '/repo/dudu-app', alias: 'dudu-app', git: true },
            ],
            status: 'working',
          },
        ],
        tasks,
        events: [],
      };
      if (pmStateCalls === 1) return Promise.resolve(payload);
      return new Promise((resolve) => setTimeout(() => resolve(payload), 10_000));
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals, machines: [] });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      tasks: [],
      total: 8,
      more: false,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <Sidebar />
          <SplitWorkbench viewWidth={1280} />
        </AppProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Review task lives inside Working group (no separate review group) with inline `In review` badge
    expect(container.querySelector('[data-testid="threads-group-review"]')).toBeNull();
    const workingGroup = container.querySelector('[data-testid="threads-group-working"]');
    expect(workingGroup).not.toBeNull();
    expect(workingGroup?.textContent).toContain('Working');
    expect(workingGroup?.textContent).toContain('#447');
    expect(workingGroup?.textContent).toContain('dudu-app');
    expect(workingGroup?.textContent).toContain('In review');
    expect(workingGroup?.textContent).toContain('Neon·med');

    // 3. Multi-agent (>= 2 active agents) expands into sub-row chips (no inline worker chip)
    expect(container.querySelector('[data-testid="agent-inline-worker:task-450"]')).toBeNull();
    expect(container.querySelector('[data-testid="agent-chip-worker:task-450"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="agent-chip-review:task-450-rev"]'),
    ).not.toBeNull();

    // 4. Not started group shows `queued` and `waits #288`
    const proposedGroup = container.querySelector('[data-testid="threads-group-proposed"]');
    expect(proposedGroup?.textContent).toContain('Not started');
    expect(proposedGroup?.textContent).toContain('queued');
    expect(proposedGroup?.textContent).toContain('waits #288');

    // 5. Sessions group shows live session & short address
    const sessionsGroup = container.querySelector('[data-testid="threads-group-sessions"]');
    expect(sessionsGroup?.textContent).toContain('Sessions');
    expect(sessionsGroup?.textContent).toContain('Dudu 私信窗口异常');
    expect(sessionsGroup?.textContent).toContain('t1mn');

    // 6. Finished group shows initial 6 rows + 7-char commit hash + Show more button
    const finishedGroup = container.querySelector('[data-testid="threads-group-finished"]');
    const archived = container.querySelector('[data-testid="threads-group-archived"]');
    const archivedToggle = archived?.querySelector(
      '[data-testid="threads-group-toggle-archived"]',
    ) as HTMLButtonElement | null;
    expect(archivedToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(archivedToggle?.textContent).toContain('Archived');
    expect(archivedToggle?.textContent).toContain('730');
    expect(archived?.textContent).not.toContain('Bootstrap schema folder');
    await act(async () => {
      archivedToggle?.click();
    });
    expect(archivedToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(archived?.textContent).toContain('Showing the latest 50 only');
    expect(archived?.textContent).toContain('Bootstrap schema folder');
    expect(finishedGroup?.textContent).not.toContain('Bootstrap schema folder');
    expect(finishedGroup?.textContent).toContain('Finished');
    expect(finishedGroup?.textContent).toContain('3dc418d');
    expect(finishedGroup?.querySelectorAll('[data-testid^="thread-row-fin-"]').length).toBe(6);

    const showMoreBtn = container.querySelector(
      '[data-testid="threads-show-more"]',
    ) as HTMLButtonElement | null;
    expect(showMoreBtn).not.toBeNull();
    await act(async () => {
      showMoreBtn?.click();
    });
    expect(finishedGroup?.querySelectorAll('[data-testid^="thread-row-fin-"]').length).toBe(8);

    // 7. Zero rendered rows have any border-left style
    const allRows = container.querySelectorAll<HTMLElement>('[data-thread-nav-row="true"]');
    expect(allRows.length).toBeGreaterThan(0);
    for (const rowEl of allRows) {
      expect(rowEl.style.borderLeft).toBe('');
    }

    // 8. ArrowDown keyboard navigation moves focus between thread rows
    const firstRow = allRows[0];
    const secondRow = allRows[1];
    firstRow.focus();
    expect(document.activeElement).toBe(firstRow);
    await act(async () => {
      firstRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(secondRow);

    const session = sessionsGroup!.querySelector<HTMLElement>('[data-testid^="session-row-"]')!;
    expect(session.getAttribute('role')).toBeNull();
    await act(async () => session.click());
    expect(openTermSpy).not.toHaveBeenCalled();

    const standalone = container.querySelector<HTMLElement>('.dudu-agent-row[title*="hc: t1mn"]')!;
    expect(standalone.getAttribute('role')).toBeNull();
    await act(async () => standalone.click());
    expect(openTermSpy).not.toHaveBeenCalled();

    const done = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent === '1 done')!;
    await act(async () => done.click());
    for (const [chip, number] of [
      ['agent-chip-worker:child-531', '#531'],
      ['agent-inline-worker:task-447', '#447'],
      ['agent-chip-worker:task-450', '#450'],
      ['agent-chip-review:task-450-rev', '#450'],
    ]) {
      const button = container.querySelector<HTMLButtonElement>(`[data-testid="${chip}"]`)!;
      await act(async () => button.click());
      expect(container.querySelector('[data-testid="thread-detail-tab"]')).toBeTruthy();
      expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain(number);
      expect(openTermSpy).not.toHaveBeenCalled();
      const index = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'))
        .find(tab => tab.textContent?.includes('Threads'))!;
      await act(async () => index.click());
    }

    await act(async () => {
      root.unmount();
    });
  });
});
