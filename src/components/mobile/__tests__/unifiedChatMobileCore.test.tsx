// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { PmRecord, PmStatePayload, QuickSessionRecord } from '../../../bridge/types';
import { AppProvider } from '../../../state/AppContext';
import { clearTranscriptConversationCache } from '../../../state/conversationStore';
import { PromoteQuickModal } from '../../quick/PromoteQuickModal';
import {
  clearMobileProjectEventsCache,
  clearMobileQuickShellsCache,
  clearMobileWorkbenchCache,
  MobileQuickConversationView,
  MobileQuickCreateComposer,
  MobileQuickListView,
  MobileWorkbenchSheet,
  mobileHostAdapter,
  resetMobileHostAdapterStore,
  resolveMobileBackAction,
} from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const STABLE_EMPTY_REMOTE: Record<string, PmStatePayload> = {};

function setNativeInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function makeQuickSession(overrides: Partial<QuickSessionRecord> = {}): QuickSessionRecord {
  return {
    id: 'q-demo-1',
    title: 'Inspect container disk usage',
    title_source: 'auto',
    status: 'idle',
    profile: 'carbon',
    kind: 'agy',
    model: 'carbon',
    effort: 'high',
    terminal: 't9q1',
    pane: 'hc:t9q1',
    cwd: '/tmp/dudu-sandbox/quick/q-demo-1/work',
    turn_count: 2,
    scratch_files_count: 0,
    context_tokens: 12_000,
    created_at: '2026-12-01 00:00:00',
    updated_at: '2026-12-01 00:05:00',
    last_active_ms: Date.now() - 30_000,
    archived_at: null,
    promoted_to: null,
    ...overrides,
  };
}

function makeSamplePm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-demo',
    slug: 'demo-app',
    project: 'demo-app',
    display_name: 'Demo App',
    repo: '/tmp/workspace/demo-app',
    pane: 'hc:t1pm',
    terminal: 't1pm',
    status: 'idle',
    kind: 'claude',
    model: 'claude-sonnet',
    context_tokens: 18_000,
    compact_tokens: 200_000,
    waiting: 0,
    ...overrides,
  };
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('Unified Chat Mobile Core (PR 2 regressions)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  const originalUa = navigator.userAgent;

  const storageMap = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return storageMap.size;
    },
    clear: () => storageMap.clear(),
    getItem: (key: string) => (storageMap.has(key) ? storageMap.get(key)! : null),
    key: (index: number) => Array.from(storageMap.keys())[index] ?? null,
    removeItem: (key: string) => {
      storageMap.delete(key);
    },
    setItem: (key: string, value: string) => {
      storageMap.set(key, String(value));
    },
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    storageMap.clear();
    Object.defineProperty(window, 'localStorage', {
      value: mockStorage,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'localStorage', {
      value: mockStorage,
      configurable: true,
    });
    resetMobileHostAdapterStore();
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();
    clearMobileQuickShellsCache();
    clearTranscriptConversationCache();
    vi.restoreAllMocks();

    vi.spyOn(tauriBridge, 'listRemoteHosts').mockReturnValue([
      {
        id: 'host-primary',
        name: 'Primary Host',
        baseUrl: 'http://127.0.0.1:7341',
        token: 'tok-primary',
        pairedAt: '2026-12-01T00:00:00Z',
      },
    ]);
    vi.spyOn(tauriBridge, 'getActiveHostId').mockReturnValue('host-primary');
    vi.spyOn(tauriBridge, 'getConnectionStatus').mockReturnValue('connected');
    vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockReturnValue(() => {});
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(STABLE_EMPTY_REMOTE);
    vi.spyOn(tauriBridge, 'pmTokens').mockResolvedValue({
      ok: true,
      scope: '__all__',
      projects: {},
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [
        {
          name: 'worker-box',
          target: 'ssh:worker-box',
          id: 'm-worker',
          host: 'worker.local',
          version: '0.1.0',
          state: 'connected',
        },
      ],
    });
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'darwin',
      homeDir: '/tmp/home',
      ledgerHome: '/tmp/dudu-home',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.1.0',
      pythonPath: 'python3',
      pmlibAvailable: true,
      pmlibVersion: '0.1.0',
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    Object.defineProperty(navigator, 'userAgent', {
      value: originalUa,
      configurable: true,
    });
    delete (window as unknown as { __DUDU_ANDROID__?: unknown }).__DUDU_ANDROID__;
    delete (window as unknown as { __DUDU_PLATFORM__?: unknown }).__DUDU_PLATFORM__;
  });

  it('renders ThinkingCard, expandable ToolCallsCard, --before pagination, persistent draft, Android */* accept, keyboard-safe Send, and interactive Quick PTY', async () => {
    (window as unknown as { __DUDU_ANDROID__?: boolean }).__DUDU_ANDROID__ = true;
    const quick = makeQuickSession({ id: 'q-unified-1', status: 'idle' });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-home',
      pms: [],
      tasks: [],
      events: [],
      quick_sessions: [quick],
    });

    const sessionSpy = vi
      .spyOn(tauriBridge, 'pmQuickQuery')
      .mockImplementation(async (sub, args = []) => {
        if (sub === 'session' && args.includes('--before')) {
          return {
            quick_id: 'q-unified-1',
            from: 0,
            more: false,
            items: [
              { type: 'user', text: 'Earlier question before pagination', offset: 10 },
              { type: 'text', text: 'Earlier answer before pagination', offset: 20 },
            ],
          };
        }
        return {
          quick_id: 'q-unified-1',
          from: 100,
          more: true,
          items: [
            { type: 'user', text: 'Analyze disk usage', offset: 100 },
            {
              type: 'thinking',
              text: 'Checking mount points and overlay directories.',
              offset: 110,
            },
            {
              type: 'tool',
              id: 'tool-1',
              name: 'Bash',
              detail: 'df -h /var/lib/docker',
              output: 'FULL_TOOL_OUTPUT_LINE_1\nFULL_TOOL_OUTPUT_LINE_2',
              offset: 120,
            },
            {
              type: 'text',
              text: 'Overlay usage is 12 GB.',
              offset: 130,
            },
          ],
        };
      });

    const spawnSpy = vi.spyOn(tauriBridge, 'hcSpawnWorkbenchShell').mockResolvedValue({
      address: 'hc:t9shell',
      cwd: quick.cwd,
      title: 'Quick Shell',
      argv: ['zsh'],
      state: 'live',
      created_ms: Date.now(),
      labels: { dudu_quick: 'q-unified-1' },
    });
    vi.spyOn(tauriBridge, 'hcVerifyWorkbenchShell').mockResolvedValue({
      address: 'hc:t9shell',
      cwd: quick.cwd,
      title: 'Quick Shell',
      argv: ['zsh'],
      state: 'live',
      created_ms: Date.now(),
      labels: { dudu_quick: 'q-unified-1' },
    });
    vi.spyOn(tauriBridge, 'openWorkbenchPty').mockResolvedValue({
      write: vi.fn(),
      resize: vi.fn(),
      close: vi.fn(),
    });

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileQuickConversationView
            quickId="q-unified-1"
            initialSession={quick}
            onBack={() => {}}
            onPromoted={() => {}}
            onDeleted={() => {}}
          />
        </AppProvider>,
      );
    });
    await act(async () => {
      await flushMicrotasks(6);
    });

    // 1. ThinkingCard & ToolCallsCard rendered; clicking tool pill + item expand reveals full output
    expect(container.querySelector('[data-testid="mobile-quick-thinking-toggle"]')).toBeTruthy();
    const toolToggle = container.querySelector(
      '[data-testid="mobile-quick-tools-toggle"]',
    ) as HTMLButtonElement | null;
    expect(toolToggle).toBeTruthy();
    await act(async () => {
      toolToggle?.click();
      await flushMicrotasks(2);
    });
    const toolItemExpand = container.querySelector(
      '[data-testid="mobile-quick-tools-item-expand-0"]',
    ) as HTMLButtonElement | null;
    await act(async () => {
      toolItemExpand?.click();
      await flushMicrotasks(2);
    });
    expect(container.textContent).toContain('FULL_TOOL_OUTPUT_LINE_2');

    // 2. --before pagination loads earlier messages
    const loadEarlierBtn = container.querySelector(
      '[data-testid="mobile-quick-load-earlier"]',
    ) as HTMLButtonElement | null;
    expect(loadEarlierBtn).toBeTruthy();
    await act(async () => {
      loadEarlierBtn?.click();
      await flushMicrotasks(6);
    });
    expect(sessionSpy).toHaveBeenCalledWith(
      'session',
      expect.arrayContaining(['q-unified-1', '--before', '100']),
      null,
    );
    expect(container.textContent).toContain('Earlier question before pagination');

    // 3. Android file input accepts */*, 16px textarea, pointerDown preventDefault on Send, persistent draft
    const fileInput = container.querySelector(
      '[data-testid="quick-conv-file-input"]',
    ) as HTMLInputElement | null;
    expect(fileInput?.getAttribute('accept')).toBe('*/*');

    const textarea = container.querySelector(
      '[data-testid="quick-conv-input"]',
    ) as HTMLTextAreaElement;
    expect(textarea.style.fontSize).toBe('16px');
    await act(async () => {
      setNativeInputValue(textarea, 'Persist this quick draft');
    });

    const sendBtn = container.querySelector(
      '[data-testid="quick-conv-send-btn"]',
    ) as HTMLButtonElement;
    const pdEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    sendBtn.dispatchEvent(pdEvent);
    expect(pdEvent.defaultPrevented).toBe(true);

    // Unmount and remount -> persistent draft restored from localStorage
    await act(async () => {
      root?.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileQuickConversationView
            quickId="q-unified-1"
            initialSession={quick}
            onBack={() => {}}
            onPromoted={() => {}}
            onDeleted={() => {}}
          />
        </AppProvider>,
      );
    });
    await act(async () => {
      await flushMicrotasks(6);
    });
    const restoredInput = container.querySelector(
      '[data-testid="quick-conv-input"]',
    ) as HTMLTextAreaElement;
    expect(restoredInput.value).toBe('Persist this quick draft');

    // 4. Interactive Quick PTY opens via More -> Terminal -> hcSpawnWorkbenchShell with quickId
    const moreBtn = container.querySelector(
      '[data-testid="quick-conv-more-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      moreBtn.click();
      await flushMicrotasks(2);
    });
    const termBtn = document.querySelector(
      '[data-testid="quick-action-terminal"]',
    ) as HTMLButtonElement;
    expect(termBtn).toBeTruthy();
    await act(async () => {
      termBtn.click();
      await flushMicrotasks(6);
    });
    expect(document.querySelector('[data-testid="quick-terminal-sheet"]')).toBeTruthy();
    expect(spawnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ quickId: 'q-unified-1' }),
    );
  });

  it('refreshes remote state after SSH quick rename and SSH quick archive', async () => {
    const remoteQuick = makeQuickSession({
      id: 'worker-box/q-ssh-1',
      sourceId: 'q-ssh-1',
      machine: 'worker-box',
      title: 'Remote quick task',
      status: 'idle',
    });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-home',
      pms: [],
      tasks: [],
      events: [],
      quick_sessions: [],
    });
    const remoteSpy = vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      'worker-box': {
        home: '/tmp/worker-dudu',
        pms: [],
        tasks: [],
        events: [],
        quick_sessions: [remoteQuick],
      },
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      quick_id: 'q-ssh-1',
      items: [],
    });
    const execSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: '{"ok":true}',
      stderr: '',
    });

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileQuickListView
            activeHost={{
              id: 'host-primary',
              name: 'Primary Host',
              url: 'http://127.0.0.1:7341',
              online: true,
            }}
            onBack={() => {}}
            onSelectQuick={() => {}}
          />
        </AppProvider>,
      );
    });
    await act(async () => {
      await flushMicrotasks(6);
    });

    const remoteCallsBefore = remoteSpy.mock.calls.length;
    const moreBtn = container.querySelector(
      '[data-testid="quick-list-more-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      moreBtn.click();
    });
    const archiveIdleBtn = container.querySelector(
      '[data-testid="quick-list-archive-all-idle"]',
    ) as HTMLButtonElement;
    await act(async () => {
      archiveIdleBtn.click();
      await flushMicrotasks(6);
    });

    expect(execSpy).toHaveBeenCalledWith(['quick', 'archive', 'q-ssh-1', '--json'], 'worker-box');
    expect(remoteSpy.mock.calls.length).toBeGreaterThan(remoteCallsBefore);
  });

  it('auto-clears staged attachments and mismatched project link when switching machine in MobileQuickCreateComposer', async () => {
    const localPm = makeSamplePm({ name: 'pm-local', slug: 'local-proj', display_name: 'Local Proj' });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-home',
      pms: [localPm],
      tasks: [],
      events: [],
      quick_sessions: [],
    });
    vi.spyOn(mobileHostAdapter, 'uploadBrowserFile').mockResolvedValue({
      path: '/tmp/dudu-home/tmp/attachments/note.txt',
      name: 'note.txt',
      bytes: 12,
      isImage: false,
    });

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileQuickCreateComposer
            variant="floating-bar"
            showProjectPicker
            activeHost={{
              id: 'host-primary',
              name: 'Primary Host',
              url: 'http://127.0.0.1:7341',
              online: true,
            }}
            initialProjectSlug="local-proj"
            onCreated={() => {}}
          />
        </AppProvider>,
      );
    });
    await act(async () => {
      await flushMicrotasks(6);
    });

    const input = container.querySelector(
      '[data-testid="quick-list-composer-input"]',
    ) as HTMLTextAreaElement;
    expect(input.style.fontSize).toBe('16px');
    expect(
      container.querySelector('[data-testid="quick-list-project-pill"]')?.textContent,
    ).toContain('Local Proj');

    const fileInput = container.querySelector(
      '[data-testid="quick-list-file-input"]',
    ) as HTMLInputElement;
    const sampleFile = new File(['hello world!'], 'note.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { value: [sampleFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await flushMicrotasks(6);
    });
    expect(container.querySelector('[data-testid="quick-list-attachments"]')).toBeTruthy();

    // Switch machine to ssh:worker-box -> attachments & local project link cleared
    const machinePill = container.querySelector(
      '[data-testid="quick-list-machine-pill"]',
    ) as HTMLButtonElement;
    await act(async () => {
      machinePill.click();
    });
    const remoteOpt = container.querySelector(
      '[data-testid="quick-list-machine-opt-worker-box"]',
    ) as HTMLButtonElement;
    await act(async () => {
      remoteOpt.click();
      await flushMicrotasks(4);
    });

    expect(container.querySelector('[data-testid="quick-list-attachments"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="quick-list-project-pill"]')?.textContent,
    ).not.toContain('Local Proj');
  });

  it('expands long user turns, shows full tool output, interrupts only selected Reviewer, and renders ANSI-clean Helper sessions in MobileWorkbenchSheet', async () => {
    const helperEntry = {
      name: 'helper-audit',
      kind: 'claude',
      status: 'done',
      pane: 'hc:t4h1',
      terminal: 't4h1',
      updated: '2026-12-01 00:06:00',
    };
    const pm = makeSamplePm({ helpers: [helperEntry] });
    const task = {
      id: 't-rev-1',
      pm: 'pm-demo',
      title: 'Refactor streaming transport',
      status: 'review' as const,
      pane: 'hc:t2w1',
      terminal: 't2w1',
      kind: 'claude',
      model: 'claude-sonnet',
      updated: '2026-12-01 00:05:00',
    };
    const reviewTask = {
      id: 't-rev-review',
      pm: 'pm-demo',
      title: 'Review streaming transport',
      review_of: 't-rev-1',
      status: 'working' as const,
      pane: 'hc:t3r1',
      terminal: 't3r1',
      kind: 'claude',
      model: 'claude-opus',
      updated: '2026-12-01 00:05:30',
    };

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-home',
      pms: [pm],
      tasks: [task, reviewTask],
      events: [],
      quick_sessions: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 'hc:t2w1',
          title: 'worker',
          labels: {},
          argv: ['claude'],
          cwd: '/tmp/workspace/demo-app',
          state: 'live',
          created_ms: Date.now(),
          status: { state: 'working', app: 'claude' },
        },
        {
          address: 'hc:t3r1',
          title: 'reviewer',
          labels: {},
          argv: ['claude'],
          cwd: '/tmp/workspace/demo-app',
          state: 'live',
          created_ms: Date.now(),
          status: { state: 'working', app: 'claude' },
        },
        {
          address: 'hc:t4h1',
          title: 'helper',
          labels: {},
          argv: ['claude'],
          cwd: '/tmp/workspace/demo-app',
          state: 'live',
          created_ms: Date.now(),
          status: { state: 'idle', app: 'claude' },
        },
      ],
      machines: [],
    });

    const longUserText = Array.from({ length: 10 }, (_, i) => `Line ${i + 1}: ${'x'.repeat(80)}`).join('\n');
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'session' && args.includes('--review')) {
        return {
          items: [{ type: 'text', text: 'Reviewing transport diff...', offset: 10 }],
        };
      }
      if (sub === 'session') {
        return {
          items: [
            { type: 'user', text: longUserText, offset: 10 },
            {
              type: 'tool',
              id: 'tool-read-1',
              name: 'Read',
              detail: 'src/transport.ts',
              output: 'COMPLETE_TOOL_RESULT_PAYLOAD_VISIBLE',
              offset: 20,
            },
            { type: 'text', text: 'Transport updated.', offset: 30 },
          ],
        };
      }
      return { events: [], from: 0, offset: 0 };
    });
    vi.spyOn(tauriBridge, 'pmHelperSession').mockResolvedValue({
      found: true,
      kind: 'claude',
      id: 'sess-helper-1',
      from: 0,
      earlier: false,
      items: [
        { type: 'user', text: 'Check error counts', offset: 1 },
        { type: 'text', text: 'Zero errors found', offset: 2 },
      ],
    });
    const interruptSpy = vi.spyOn(tauriBridge, 'hcInterrupt').mockResolvedValue({
      code: 0,
      stdout: '',
      stderr: '',
    });

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileWorkbenchSheet
            open
            initialTarget={{ kind: 'thread', taskId: 't-rev-1', nonce: 1 }}
            onClose={() => {}}
          />
        </AppProvider>,
      );
    });
    await act(async () => {
      await flushMicrotasks(8);
    });

    // 1. Long user message has expand toggle and shows full text on click
    const expandBtn = container.querySelector(
      '[data-testid^="mobile-turn-expand-"]',
    ) as HTMLButtonElement | null;
    expect(expandBtn).toBeTruthy();
    await act(async () => {
      expandBtn?.click();
      await flushMicrotasks(2);
    });
    expect(container.textContent).toContain('Line 10:');

    // 2. Full tool output visible when toggling ToolCallsCard
    const toolToggle = container.querySelector(
      '[data-testid="mobile-thread-tools-toggle"]',
    ) as HTMLButtonElement | null;
    expect(toolToggle).toBeTruthy();
    await act(async () => {
      toolToggle?.click();
      await flushMicrotasks(2);
    });
    const threadToolItemExpand = container.querySelector(
      '[data-testid="mobile-thread-tools-item-expand-0"]',
    ) as HTMLButtonElement | null;
    await act(async () => {
      threadToolItemExpand?.click();
      await flushMicrotasks(2);
    });
    expect(container.textContent).toContain('COMPLETE_TOOL_RESULT_PAYLOAD_VISIBLE');

    // 3. Switch to Reviewer tab and click Stop -> interrupts ONLY Reviewer (t3r1), NOT Worker (t2w1)
    const agentButtons = Array.from(
      container.querySelectorAll('[data-testid="mobile-thread-detail"] button[aria-pressed]'),
    ) as HTMLButtonElement[];
    const reviewerTab = agentButtons.find((b) =>
      /审查|Reviewer/i.test(b.textContent || ''),
    );
    expect(reviewerTab).toBeTruthy();
    await act(async () => {
      reviewerTab?.click();
      await flushMicrotasks(6);
    });
    const stopBtn = container.querySelector(
      '[data-testid="mobile-worker-stop-btn"]',
    ) as HTMLButtonElement | null;
    expect(stopBtn).toBeTruthy();
    await act(async () => {
      stopBtn?.click();
      await flushMicrotasks(4);
    });
    expect(interruptSpy).toHaveBeenCalledTimes(1);
    expect(interruptSpy.mock.calls[0]?.[0]).toMatch(/t3r1$/);

    // 4. Helper detail uses pmHelperSession and has zero ANSI escape sequences
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileWorkbenchSheet
            open
            initialTarget={{ kind: 'helpers', nonce: 2 }}
            onClose={() => {}}
          />
        </AppProvider>,
      );
    });
    await act(async () => {
      await flushMicrotasks(6);
    });
    const helperRow = container.querySelector(
      '[data-testid^="sheet-helper-row-"]',
    ) as HTMLButtonElement | null;
    expect(helperRow).toBeTruthy();
    await act(async () => {
      helperRow?.click();
      await flushMicrotasks(8);
    });
    expect(container.textContent).toContain('Zero errors found');
    expect(container.textContent).not.toContain('\u001b[');
  });

  it('strips ANSI escapes from Helper terminal fallback when no structured transcript exists', async () => {
    const helperEntry = {
      name: 'helper-shellish',
      kind: 'claude',
      status: 'working',
      pane: 'hc:t5h1',
      terminal: 't5h1',
      updated: '2026-12-01 00:07:00',
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-home',
      pms: [makeSamplePm({ helpers: [helperEntry] })],
      tasks: [],
      events: [],
      quick_sessions: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 'hc:t5h1',
          title: 'helper',
          labels: {},
          argv: ['claude'],
          cwd: '/tmp/workspace/demo-app',
          state: 'live',
          created_ms: Date.now(),
          status: { state: 'working', app: 'claude' },
        },
      ],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], from: 0, offset: 0 });
    const sessionSpy = vi.spyOn(tauriBridge, 'pmHelperSession').mockResolvedValue({
      found: false,
      kind: 'claude',
      id: '',
      from: 0,
      earlier: false,
      items: [],
    });
    const readSpy = vi.spyOn(tauriBridge, 'hcRead').mockResolvedValue({
      text: '\u001b[1m\u001b[32mCOLORED_HELPER_OUTPUT\u001b[0m done\u001b]0;title\u0007',
    } as Awaited<ReturnType<typeof tauriBridge.hcRead>>);

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileWorkbenchSheet
            open
            initialTarget={{ kind: 'helpers', nonce: 3 }}
            onClose={() => {}}
          />
        </AppProvider>,
      );
    });
    await act(async () => {
      await flushMicrotasks(8);
    });
    const helperRow = container.querySelector(
      '[data-testid^="sheet-helper-row-"]',
    ) as HTMLButtonElement | null;
    expect(helperRow).toBeTruthy();
    await act(async () => {
      helperRow?.click();
      await flushMicrotasks(10);
    });
    expect(sessionSpy).toHaveBeenCalled();
    expect(readSpy).toHaveBeenCalled();
    const pre = container.querySelector('[data-testid="mobile-helper-terminal-pre"]');
    expect(pre?.textContent).toContain('COLORED_HELPER_OUTPUT done');
    expect(container.textContent).not.toContain('\u001b');
  });

  it('routes Android back from quick-list to conversation when quickListReturnScreen is conversation', () => {
    const action = resolveMobileBackAction({
      hasLightbox: false,
      newProjectOpen: false,
      infoSheetOpen: false,
      tokensSheetOpen: false,
      hasChildOverlay: false,
      screen: 'quick-list',
      quickReturnScreen: 'quick-list',
      quickListReturnScreen: 'conversation',
      hostsCount: 1,
    });
    expect(action).toEqual({ kind: 'navigate', target: 'conversation' });
  });

  it('applies 16px mobile inputs, Escape close, and mountedRef guard on PromoteQuickModal', async () => {
    const quick = makeQuickSession({ id: 'q-promote-1', title: 'Draft Prototype' });
    const onClose = vi.fn();
    let resolveExec: ((val: { code: number; stdout: string; stderr: string }) => void) | null = null;
    vi.spyOn(tauriBridge, 'pmExec').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveExec = resolve;
        }),
    );

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <PromoteQuickModal
          open
          session={quick}
          lang="zh"
          variant="mobile"
          onClose={onClose}
          onPromoted={() => {}}
        />,
      );
    });

    const nameInput = document.querySelector(
      '[data-testid="promote-project-name-input"]',
    ) as HTMLInputElement;
    const repoInput = document.querySelector(
      '[data-testid="promote-folder-input"]',
    ) as HTMLInputElement;
    expect(nameInput.style.fontSize).toBe('16px');
    expect(repoInput.style.fontSize).toBe('16px');

    // Escape closes modal
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Submit then unmount before pmExec resolves -> no React warning / post-unmount crash
    const submitBtn = document.querySelector(
      '[data-testid="promote-submit-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      submitBtn.click();
    });
    await act(async () => {
      root?.unmount();
    });
    root = null;
    await act(async () => {
      resolveExec?.({ code: 0, stdout: '{}', stderr: '' });
      await flushMicrotasks(4);
    });
  });
});
