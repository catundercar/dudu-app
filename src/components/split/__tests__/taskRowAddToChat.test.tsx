// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, TaskRecord } from '../../../bridge/types';
import { clearDraft, createSidePanelState, draftKey, readDrafts, saveSidePanelTabs } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import { ProjectConversationView } from '../../conversation/ProjectConversationView';
import { SplitWorkbench } from '../SplitWorkbench';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeTasks(): TaskRecord[] {
  return [
    {
      id: 'electron-phase-1',
      number: 860,
      pm: 'pm-dudu',
      title: 'Electron 桌面壳 Phase 1',
      status: 'in_progress',
      pane: 'hc:t860',
      branch: 'feat/electron-daemon',
      folder_alias: 'dudu-app',
      worker: { kind: 'agy', model: 'gemini-4-neon-high' },
      updated: '2026-12-09 10:55:00',
    },
    {
      id: 'paused-task-861',
      number: 861,
      pm: 'pm-dudu',
      title: 'Paused follow-up task',
      status: 'paused',
      folder_alias: 'dudu-app',
      updated: '2026-12-09 10:40:00',
    },
    {
      id: 'done-task-850',
      number: 850,
      pm: 'pm-dudu',
      title: 'Completed release check',
      status: 'merged',
      commit: 'abc1234',
      folder_alias: 'dudu-app',
      updated: '2026-12-09 09:00:00',
    },
  ];
}

function makeTerminals(): HcTerminal[] {
  return [
    {
      address: 't860',
      state: 'live',
      labels: { task: 'electron-phase-1' },
      argv: ['agy'],
      cwd: '/repo/dudu-app',
      created_ms: 1000,
      status: { state: 'working', app: 'agy' },
    },
    {
      address: 'tpm',
      state: 'live',
      labels: { pm: 'pm-dudu' },
      argv: ['claude'],
      cwd: '/repo/dudu',
      created_ms: 900,
      status: { state: 'idle', app: 'claude' },
    },
  ];
}

describe('ThreadsIndexView task row hover Add-to-chat action', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    try {
      localStorage.clear();
    } catch {
      /* ignore Node localStorage stub */
    }
    clearDraft(draftKey('pm', 'pm-dudu'));
    saveSidePanelTabs('pm-dudu', createSidePanelState());
    Object.defineProperty(window, 'innerWidth', {
      value: 1440,
      writable: true,
      configurable: true,
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    vi.restoreAllMocks();
  });

  async function mountWorkbench(lang: 'zh' | 'en') {
    const tasks = makeTasks();
    const terminals = makeTerminals();
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang,
      pms: [
        {
          name: 'pm-dudu',
          project: 'dudu',
          slug: 'dudu',
          repo: '/repo/dudu',
          terminal: 'hc:tpm',
          folders: [
            { path: '/repo/dudu', alias: 'dudu', git: true },
            { path: '/repo/dudu-app', alias: 'dudu-app', git: true },
          ],
          status: 'idle',
        },
      ],
      tasks,
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals, machines: [] });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (subcommand) => {
      if (subcommand === 'tasks') {
        return { tasks: [], total: 1, more: false };
      }
      return { events: [], from: 0, offset: 0, earlier: false };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <AppProvider>
          <ProjectConversationView
            rightSlot={(viewWidth) => <SplitWorkbench viewWidth={viewWidth} />}
          />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('defines jitter-free fixed-width hover & focus-within CSS rules using theme tokens only', () => {
    const cssPath = path.resolve(__dirname, '../ThreadsIndexView.module.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    expect(css).toContain('.taskRow:hover .addToChatBtn');
    expect(css).toContain('.taskRow:focus-within .addToChatBtn');
    expect(css).toContain('width: 20px');
    expect(css).toContain('var(--accent)');
    expect(css).toContain('var(--muted)');
    expect(css).not.toMatch(/\bborder-left\b/);
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba\s*\(/i);
  });

  it('inserts task mention chip into Composer, focuses input, stops row open propagation, deduplicates & preserves text (zh)', async () => {
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: '',
      stderr: '',
    });

    await mountWorkbench('zh');

    const row860 = container!.querySelector<HTMLElement>('[data-testid="thread-row-electron-phase-1"]')!;
    const btn860 = container!.querySelector<HTMLButtonElement>('[data-testid="thread-add-to-chat-electron-phase-1"]')!;
    const btn861 = container!.querySelector<HTMLButtonElement>('[data-testid="thread-add-to-chat-paused-task-861"]')!;
    const btn850 = container!.querySelector<HTMLButtonElement>('[data-testid="thread-add-to-chat-done-task-850"]')!;
    const composerInput = container!.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')!;

    expect(row860).toBeTruthy();
    expect(btn860).toBeTruthy();
    expect(btn861).toBeTruthy();
    expect(btn850).toBeTruthy();

    // Localized Chinese tooltip & aria-label
    expect(btn860.title).toBe('添加到对话');
    expect(btn860.getAttribute('aria-label')).toBe('添加到对话');

    // Type existing prose into composer before clicking Add to chat
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      setter?.call(composerInput, '帮我看下进展');
      composerInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      composerInput.blur();
    });
    expect(document.activeElement).not.toBe(composerInput);

    // Click Add to chat on #860 -> stops propagation (does NOT open ThreadDetailTab), adds chip, focuses composer
    await act(async () => {
      btn860.click();
    });

    expect(container!.querySelector('[data-testid="thread-detail-tab"]')).toBeNull();
    expect(document.activeElement).toBe(composerInput);
    expect(composerInput.value).toBe('帮我看下进展');

    let chips = container!.querySelectorAll<HTMLElement>('[data-testid="pending-mention-chip"]');
    expect(chips).toHaveLength(1);
    expect(chips[0].dataset.mentionKey).toBe('thread:electron-phase-1');
    expect(chips[0].textContent).toContain('#860');
    expect(chips[0].textContent).toContain('Electron 桌面壳 Phase 1');

    // Persisted in per-project draft
    const saved = readDrafts()[draftKey('pm', 'pm-dudu')];
    expect(saved?.text).toBe('帮我看下进展');
    expect(saved?.mentions).toHaveLength(1);
    expect(saved?.mentions[0].wireText).toBe('[#860 Electron 桌面壳 Phase 1](thread:electron-phase-1)');

    // Clicking the same task again deduplicates and still keeps composer focused
    await act(async () => {
      composerInput.blur();
    });
    await act(async () => {
      btn860.click();
    });
    chips = container!.querySelectorAll<HTMLElement>('[data-testid="pending-mention-chip"]');
    expect(chips).toHaveLength(1);
    expect(document.activeElement).toBe(composerInput);

    // Clicking paused (#861) and finished (#850) tasks appends additional chips
    await act(async () => {
      btn861.click();
    });
    await act(async () => {
      btn850.click();
    });
    chips = container!.querySelectorAll<HTMLElement>('[data-testid="pending-mention-chip"]');
    expect(chips).toHaveLength(3);
    expect(Array.from(chips).map((el) => el.dataset.mentionKey)).toEqual([
      'thread:electron-phase-1',
      'thread:paused-task-861',
      'thread:done-task-850',
    ]);

    // Keyboard Enter on the Add-to-chat button must not bubble to row open handler
    await act(async () => {
      btn860.focus();
      btn860.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(container!.querySelector('[data-testid="thread-detail-tab"]')).toBeNull();

    // Submitting sends canonical mention links followed by user prose
    const sendBtn = container!.querySelector<HTMLButtonElement>('[data-testid="composer-send-btn"]')!;
    await act(async () => {
      sendBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    const sendCall = pmExecSpy.mock.calls.find(
      (call) => Array.isArray(call[0]) && call[0][0] === 'project' && call[0][1] === 'send',
    );
    expect(sendCall).toBeTruthy();
    const textArg = (sendCall![0] as string[]).find((arg) => arg.startsWith('--text='));
    expect(textArg).toContain('[#860 Electron 桌面壳 Phase 1](thread:electron-phase-1)');
    expect(textArg).toContain('[#861 Paused follow-up task](thread:paused-task-861)');
    expect(textArg).toContain('[#850 Completed release check](thread:done-task-850)');
    expect(textArg).toContain('帮我看下进展');

    // Clicking the row body itself still opens ThreadDetailTab
    await act(async () => {
      row860.click();
    });
    expect(container!.querySelector('[data-testid="thread-detail-tab"]')).toBeTruthy();
  });

  it('uses English localized tooltip & aria-label when lang=en', async () => {
    await mountWorkbench('en');
    const btn860 = container!.querySelector<HTMLButtonElement>('[data-testid="thread-add-to-chat-electron-phase-1"]')!;
    expect(btn860).toBeTruthy();
    expect(btn860.title).toBe('Add to chat');
    expect(btn860.getAttribute('aria-label')).toBe('Add to chat');
  });
});
