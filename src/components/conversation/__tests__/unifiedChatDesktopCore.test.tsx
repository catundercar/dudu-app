// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, PmRecord, QuickSessionRecord, TaskRecord } from '../../../bridge/types';
import {
  formatLocalTimestamp,
  parseSessionTurns,
  resolveConversationCapabilities,
} from '../../../domain';
import App from '../../../App';
import { AppProvider } from '../../../state/AppContext';
import {
  clearTranscriptConversationCache,
  transcriptConversations,
} from '../../../state/conversationStore';
import { MarkdownContent } from '../../shared/MarkdownContent';
import { SideChatTabView } from '../../split/SideChatTabView';
import { ThreadDetailTab } from '../../split/ThreadDetailTab';
import { ThinkingCard } from '../ThinkingCard';
import { ToolCallsCard } from '../ToolCallsCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function setNativeTextareaValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeQuick(overrides: Partial<QuickSessionRecord> = {}): QuickSessionRecord {
  const id = overrides.id ?? 'q-1';
  return {
    id,
    sourceId: overrides.sourceId ?? id,
    title: 'Synthetic quick session',
    title_source: 'user',
    status: 'idle',
    profile: 'claude-sonnet',
    kind: 'claude',
    model: 'sonnet',
    effort: 'medium',
    machine: '',
    terminal: '',
    pane: '',
    cwd: '/tmp/synthetic-quick/work',
    project_slug: null,
    project_name: null,
    turn_count: 1,
    scratch_files_count: 0,
    created_at: '2026-12-08T01:00:00Z',
    updated_at: '2026-12-08T01:05:00Z',
    last_active_ms: Date.now(),
    ...overrides,
  };
}

function makePm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-demo',
    slug: 'demo',
    project: 'demo',
    repo: '/tmp/synthetic-repo',
    machine: '',
    status: 'idle',
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 't-42',
    sourceId: 't-42',
    number: 42,
    pm: 'pm-demo',
    title: 'Synthetic task #42',
    status: 'in_progress',
    terminal: 'w1',
    pane: 'w1',
    updated: '2026-12-08T01:00:00Z',
    ...overrides,
  };
}

describe('PR 1 Unified Conversation Kernel, SplitWorkbench & Desktop P0 Fixes', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let storageMap: Map<string, string>;
  let origLocalStorage: PropertyDescriptor | undefined;

  beforeEach(() => {
    storageMap = new Map<string, string>();
    origLocalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage');
    const fakeStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, String(v));
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
      clear: () => {
        storageMap.clear();
      },
      key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
      get length() {
        return storageMap.size;
      },
    };
    Object.defineProperty(window, 'localStorage', {
      value: fakeStorage,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'localStorage', {
      value: fakeStorage,
      configurable: true,
      writable: true,
    });
    clearTranscriptConversationCache();
    container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      ledgerHome: '/tmp/synthetic-ledger',
      pmlibAvailable: true,
      pythonPath: '/usr/bin/python3',
      gitAvailable: true,
      hcAvailable: true,
    } as never);
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      ready: true,
      agents: [],
    } as never);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayOpenSettings').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onWorkbenchEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue(undefined);
    vi.spyOn(tauriBridge, 'workbenchNativeHideAll').mockResolvedValue(undefined);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container?.remove();
    vi.restoreAllMocks();
    if (origLocalStorage) {
      Object.defineProperty(window, 'localStorage', origLocalStorage);
      Object.defineProperty(globalThis, 'localStorage', origLocalStorage);
    }
    clearTranscriptConversationCache();
  });

  it('enforces explicit ConversationCapabilities boundaries across all 5 modes', () => {
    const pmCaps = resolveConversationCapabilities('pm');
    expect(pmCaps.pmLedgerCards).toBe(true);
    expect(pmCaps.slashCommands).toBe(true);
    expect(pmCaps.workbench.threadsIndex).toBe(true);
    expect(pmCaps.workbench.sideChat).toBe(true);

    const unlinkedQuick = resolveConversationCapabilities('quick', { hasLinkedProject: false });
    expect(unlinkedQuick.pmLedgerCards).toBe(false);
    expect(unlinkedQuick.bareThreadLinks).toBe(false);
    expect(unlinkedQuick.mentions).toBe(false);
    expect(unlinkedQuick.thinkingAndTools).toBe(true);
    expect(unlinkedQuick.workbench.enabled).toBe(true);
    expect(unlinkedQuick.workbench.files).toBe(true);
    expect(unlinkedQuick.workbench.terminalPty).toBe(true);
    expect(unlinkedQuick.workbench.browserMirror).toBe(true);
    expect(unlinkedQuick.workbench.sideChat).toBe(false);
    expect(unlinkedQuick.workbench.threadsIndex).toBe(false);

    const linkedQuick = resolveConversationCapabilities('quick', { hasLinkedProject: true });
    expect(linkedQuick.bareThreadLinks).toBe(true);
    expect(linkedQuick.mentions).toBe(true);

    const archivedQuick = resolveConversationCapabilities('quick', { archived: true });
    expect(archivedQuick.composer).toBe(false);
    expect(archivedQuick.quoteAndRemark).toBe(false);

    const helperCaps = resolveConversationCapabilities('helper');
    expect(helperCaps.composer).toBe(false);
    expect(helperCaps.stopTurn).toBe(false);
    expect(helperCaps.thinkingAndTools).toBe(true);
  });

  it('P0-4: keeps turn and part keys invariant when a 120+ item sliding window shifts', () => {
    const allItems = Array.from({ length: 135 }, (_, i) => ({
      type: i % 3 === 0 ? 'user' : i % 3 === 1 ? 'tool' : 'text',
      offset: (i + 1) * 100,
      id: `call-${i}`,
      name: 'Read',
      input: `file-${i}.ts`,
      output: 'ok',
      text: `message-${i}`,
      at: '2026-12-08 01:00:00',
    }));

    const window1 = parseSessionTurns(allItems.slice(0, 120));
    const window2 = parseSessionTurns(allItems.slice(5, 125));

    // Overlapping user and assistant turns must have identical React keys
    const keys1 = new Map(window1.map((tr) => [tr.key, tr]));
    const sharedTurns = window2.filter((tr) => keys1.has(tr.key));
    expect(sharedTurns.length).toBeGreaterThanOrEqual(70);

    // Every overlapping tool group key must also remain identical
    for (const tr2 of sharedTurns) {
      if (tr2.role !== 'assistant') continue;
      const tr1 = keys1.get(tr2.key)!;
      if (tr1.role !== 'assistant') continue;
      expect(tr2.parts.map((p) => p.key)).toEqual(tr1.parts.map((p) => p.key));
    }
  });

  it('P0-2: parses thinking items, coalesces consecutive blocks, and renders collapsible ThinkingCard', async () => {
    const turns = parseSessionTurns([
      { type: 'user', offset: 10, text: 'Explain the bug', at: '2026-12-08 01:00:00' },
      { type: 'thinking', offset: 20, text: 'Step 1: inspect offsets.', at: '2026-12-08 01:00:01' },
      { type: 'thinking', offset: 25, text: 'Step 2: verify keys.', at: '2026-12-08 01:00:02' },
      { type: 'text', offset: 30, text: 'Fixed by per-offset sub-counters.', at: '2026-12-08 01:00:03' },
    ]);

    expect(turns).toHaveLength(2);
    const assistant = turns[1];
    expect(assistant.role).toBe('assistant');
    if (assistant.role === 'assistant') {
      expect(assistant.parts[0]).toMatchObject({
        kind: 'thinking',
        key: 'th:20.0',
        text: 'Step 1: inspect offsets.\n\nStep 2: verify keys.',
      });
      expect(assistant.parts[1]).toMatchObject({ kind: 'text' });

      root = createRoot(container);
      await act(async () => {
        root!.render(
          <ThinkingCard
            text={assistant.parts[0].kind === 'thinking' ? assistant.parts[0].text : ''}
            lang="en"
            testIdPrefix="test-thinking"
          />,
        );
      });
      expect(container.querySelector('[data-testid="test-thinking-body"]')).toBeNull();
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="test-thinking-toggle"]')!.click();
      });
      const body = container.querySelector('[data-testid="test-thinking-body"]');
      expect(body?.textContent).toContain('Step 1: inspect offsets.');
      expect(body?.textContent).toContain('Step 2: verify keys.');
    }
  });

  it('ToolCallsCard stops spinning once the last tool call already has output', async () => {
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <ToolCallsCard
          calls={[
            { id: 'c1', name: 'Read', input: 'a.ts', output: 'done', error: false },
            { id: 'c2', name: 'Bash', input: 'npm test', output: 'all green', error: false },
          ]}
          label="2 tools"
          errors={0}
          expanded
          onToggle={() => {}}
          running
          lang="en"
          testIdPrefix="tcard"
        />,
      );
    });
    expect(container.querySelector('.spinner')).toBeNull();
    expect(
      container.querySelector<HTMLElement>('[data-testid="tcard-item-1"]')?.dataset.running,
    ).toBe('false');

    // When the last call has NO output yet and running=true, it MUST spin
    await act(async () => {
      root!.render(
        <ToolCallsCard
          calls={[
            { id: 'c1', name: 'Read', input: 'a.ts', output: 'done', error: false },
            { id: 'c2', name: 'Bash', input: 'npm test', output: '', error: false },
          ]}
          label="2 tools"
          errors={0}
          expanded
          onToggle={() => {}}
          running
          lang="en"
          testIdPrefix="tcard"
        />,
      );
    });
    expect(container.querySelector('.spinner')).not.toBeNull();
    expect(
      container.querySelector<HTMLElement>('[data-testid="tcard-item-1"]')?.dataset.running,
    ).toBe('true');
  });

  it('does not turn bare #N text into cross-project links when pm={null}', async () => {
    const pm = makePm();
    const task = makeTask();
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/synthetic-ledger',
      lang: 'en',
      pms: [pm],
      tasks: [task],
      quick_sessions: [],
      events: [],
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <div data-testid="unlinked-md">
            <MarkdownContent pm={null} markdown="Issue #42 should remain plain text." />
          </div>
          <div data-testid="linked-md">
            <MarkdownContent pm={pm} markdown="Issue #42 links to project task." />
          </div>
        </AppProvider>,
      );
    });
    await flush();

    const unlinked = container.querySelector('[data-testid="unlinked-md"]')!;
    const linked = container.querySelector('[data-testid="linked-md"]')!;
    expect(unlinked.querySelectorAll('.md-bare-thread').length).toBe(0);
    expect(unlinked.textContent).toContain('#42');
    expect(linked.querySelectorAll('.md-bare-thread').length).toBe(1);
  });

  it('P0-3: ThreadDetailTab interrupts the selected Reviewer rather than main Worker', async () => {
    const pm = makePm();
    const workerTask = makeTask({ id: 't-42', sourceId: 't-42', terminal: 'w1', pane: 'w1' });
    const reviewTask = makeTask({
      id: 't-42-review',
      sourceId: 't-42-review',
      number: 43,
      title: 'Review #42',
      kind: 'review',
      review_of: 't-42',
      status: 'in_progress',
      terminal: 'r1',
      pane: 'r1',
    });
    const terminals: HcTerminal[] = [
      {
        address: 'w1',
        name: 'worker-42',
        argv: ['claude'],
        cwd: '/tmp/synthetic-repo',
        created_ms: 1700000000000,
        state: 'live',
        status: { state: 'working', msg: 'Worker building...' },
        labels: { task: 't-42', pm: 'demo' },
      },
      {
        address: 'r1',
        name: 'review-42',
        argv: ['claude'],
        cwd: '/tmp/synthetic-repo',
        created_ms: 1700000001000,
        state: 'live',
        status: { state: 'working', msg: 'Reviewer inspecting...' },
        labels: { task: 't-42-review', pm: 'demo' },
      },
    ];

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/synthetic-ledger',
      lang: 'en',
      pms: [pm],
      tasks: [workerTask, reviewTask],
      quick_sessions: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals,
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ items: [] });
    const interruptSpy = vi.spyOn(tauriBridge, 'hcInterrupt').mockResolvedValue({
      code: 0,
      stdout: '',
      stderr: '',
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab
            tab={{
              key: 'thread:t-42',
              kind: 'thread',
              id: 't-42',
              title: '#42',
              pinned: true,
              lastActiveAt: Date.now(),
              payload: { taskId: 't-42' },
            }}
          />
        </AppProvider>,
      );
    });
    await flush(8);

    // Switch to Reviewer agent capsule
    const agentBar = container.querySelector('[data-testid="desktop-thread-agents"]')!;
    expect(agentBar).toBeTruthy();
    const reviewerBtn = Array.from(agentBar.querySelectorAll('button')).find((b) =>
      /review/i.test(b.textContent || ''),
    );
    expect(reviewerBtn).toBeTruthy();
    await act(async () => {
      reviewerBtn!.click();
    });
    await flush(6);

    // Working footer must reflect Reviewer, and Stop must interrupt r1 (NOT w1!)
    expect(container.querySelector('[data-testid="thread-working-footer"]')?.textContent).toContain(
      'Reviewer inspecting...',
    );
    const stopBtn = container.querySelector<HTMLButtonElement>('[data-testid="thread-interrupt-btn"]');
    expect(stopBtn).toBeTruthy();
    await act(async () => {
      stopBtn!.click();
    });
    await flush(4);

    expect(interruptSpy).toHaveBeenCalledTimes(1);
    expect(interruptSpy).toHaveBeenCalledWith('r1');
  });

  it('P0-5/P0-6 + shortcuts: preserves Quick tab drafts, prevents ghost delete resurrection, supports --before pagination and Cmd+\\/Cmd+K', async () => {
    // Pin activity order: the Quick list sorts by last_active_ms, and two bare Date.now() calls
    // tie on fast machines but not on slower CI runners, which would flip the auto-selected tab.
    const activeAt = Date.now();
    const qA = makeQuick({ id: 'q-a', sourceId: 'q-a', title: 'Quick A', last_active_ms: activeAt });
    const qB = makeQuick({ id: 'q-b', sourceId: 'q-b', title: 'Quick B', last_active_ms: activeAt - 60_000 });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/synthetic-ledger',
      lang: 'en',
      pms: [],
      tasks: [],
      quick_sessions: [qA, qB],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'session' && args.includes('--before')) {
        return {
          quick_id: args[0],
          from: 0,
          earlier: false,
          items: [{ type: 'text', offset: 10, text: 'EARLIER_PAGE_MESSAGE', at: '2026-12-08 00:50:00' }],
        };
      }
      if (sub === 'session') {
        return {
          quick_id: args[0],
          from: 100,
          earlier: true,
          items: [
            { type: 'thinking', offset: 100, text: 'Reasoning trace here', at: '2026-12-08 01:00:00' },
            { type: 'text', offset: 120, text: `TAIL_FOR_${args[0]}`, at: '2026-12-08 01:01:00' },
          ],
          prompts_pending: [],
        };
      }
      return {};
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(<App />);
    });
    await flush(8);

    // Enter Quick workspace -> selects q-a
    await act(async () => {
      container.querySelector<HTMLElement>('[data-testid="sidebar-quick-agents-row"]')!.click();
    });
    await flush(6);

    // Verify ThinkingCard rendered in Quick stream
    expect(container.querySelector('[data-testid^="desktop-quick-thinking-"]')).toBeTruthy();

    // Verify --before history pagination loads earlier turns
    const loadEarlierBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="desktop-quick-load-earlier-btn"]',
    );
    expect(loadEarlierBtn).toBeTruthy();
    await act(async () => {
      loadEarlierBtn!.click();
    });
    await flush(6);
    expect(container.textContent).toContain('EARLIER_PAGE_MESSAGE');
    expect(container.textContent).toContain('TAIL_FOR_q-a');

    // Type draft in q-a -> switch to q-b -> input is empty -> switch back to q-a -> draft preserved!
    const inputA = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="desktop-quick-reply-input"]',
    )!;
    await act(async () => {
      setNativeTextareaValue(inputA, 'Saved draft for A');
    });
    await flush(2);

    await act(async () => {
      container.querySelector<HTMLElement>('[data-testid="desktop-quick-tab-q-b"]')!.click();
    });
    await flush(6);
    expect(
      container.querySelector<HTMLTextAreaElement>('[data-testid="desktop-quick-reply-input"]')?.value,
    ).toBe('');

    await act(async () => {
      container.querySelector<HTMLElement>('[data-testid="desktop-quick-tab-q-a"]')!.click();
    });
    await flush(6);
    expect(
      container.querySelector<HTMLTextAreaElement>('[data-testid="desktop-quick-reply-input"]')?.value,
    ).toBe('Saved draft for A');

    // Global workbench shortcuts work in Quick mode: Cmd+\ opens SplitWorkbench, Cmd+K opens search bar
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '\\', metaKey: true, bubbles: true }));
    });
    await flush(4);
    expect(
      container.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]')?.dataset.panelOpen,
    ).toBe('true');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }));
    });
    await flush(4);
    expect(container.querySelector('[data-testid="desktop-quick-search-bar"]')).not.toBeNull();
  });

  it('SideChatTabView avoids rewriting dudu.sideTabs on every keystroke while preserving per-session drafts', async () => {
    const pm = makePm();
    const q1 = makeQuick({ id: 'q-1', sourceId: 'q-1', title: 'Side 1' });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/synthetic-ledger',
      lang: 'en',
      pms: [pm],
      tasks: [],
      quick_sessions: [q1],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({ items: [], prompts_pending: [] });

    const setItemSpy = vi.spyOn(window.localStorage, 'setItem');

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <SideChatTabView
            tab={{
              key: 'side-chat:1',
              kind: 'side-chat',
              id: '1',
              title: 'Side Chat',
              pinned: true,
              lastActiveAt: Date.now(),
              payload: { quickId: 'q-1' },
            }}
          />
        </AppProvider>,
      );
    });
    await flush(6);
    setItemSpy.mockClear();

    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="side-chat-input"]')!;
    for (const ch of ['h', 'he', 'hel', 'hell', 'hello']) {
      await act(async () => {
        setNativeTextareaValue(input, ch);
      });
    }

    // Must NEVER rewrite dudu.sideTabs on keystrokes!
    const sideTabsWrites = setItemSpy.mock.calls.filter(([k]) => k === 'dudu.sideTabs');
    expect(sideTabsWrites.length).toBe(0);
    expect(input.value).toBe('hello');
  });

  it('#809 regression (QuickWorkspaceView): poll reconciles delivered failed prompt with remote clockOffsetMs and auto-clears error bar, retry button, and draft without clicking Retry', async () => {
    const skewedOffsetMs = 600_000; // Remote naive wall clock is 10 minutes behind local UTC
    const nowMs = Date.now();
    const remoteNaiveWallClock = formatLocalTimestamp(nowMs - skewedOffsetMs);
    const qRemote = makeQuick({
      id: 'q-skew',
      sourceId: 'q-skew',
      machine: '',
      title: 'Skewed Quick',
      status: 'idle',
      terminal: 'q-term',
    });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/synthetic-ledger',
      lang: 'zh',
      pms: [],
      tasks: [],
      quick_sessions: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      'remote-a': {
        home: '/tmp/remote-ledger',
        lang: 'zh',
        now: remoteNaiveWallClock,
        server_now_ms: nowMs,
        pms: [],
        tasks: [],
        quick_sessions: [qRemote],
        events: [],
      },
    });

    let delivered = false;
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'session' && args[0] === 'q-skew') {
        if (!delivered) {
          return { quick_id: 'q-skew', items: [], prompts_pending: [] };
        }
        // Delivered on remote host using naive server wall clock (no client_msg_id);
        // matches ONLY when remote clockOffsetMs (+600_000ms) is forwarded to the store!
        return {
          quick_id: 'q-skew',
          items: [
            {
              type: 'user',
              offset: 42,
              text: '弱网已送达的消息',
              at: formatLocalTimestamp(Date.now() - skewedOffsetMs),
            },
          ],
          prompts_pending: [],
        };
      }
      return {};
    });

    vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: 'connection reset by peer',
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(<App />);
    });
    await flush(8);

    // Enter Quick workspace -> selects remote-a/q-skew
    await act(async () => {
      container.querySelector<HTMLElement>('[data-testid="sidebar-quick-agents-row"]')!.click();
    });
    await flush(6);

    const input = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="desktop-quick-reply-input"]',
    )!;
    await act(async () => {
      setNativeTextareaValue(input, '弱网已送达的消息');
    });
    await flush(2);

    // Send fails due to flaky network -> error bar & Retry button appear, draft rolled back
    const sendBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="desktop-quick-reply-send"]',
    )!;
    await act(async () => {
      sendBtn.click();
    });
    await flush(6);

    expect(container.querySelector('[data-testid="desktop-quick-reply-error"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="desktop-quick-reply-error-retry"]'),
    ).not.toBeNull();
    expect(
      container.querySelector<HTMLTextAreaElement>('[data-testid="desktop-quick-reply-input"]')
        ?.value,
    ).toBe('弱网已送达的消息');

    // Subsequent poll returns the delivered prompt (matching only when clockOffsetMs is forwarded!)
    delivered = true;
    const store = transcriptConversations.peek({
      hostId: 'local',
      mode: 'quick',
      sourceId: 'q-skew',
      machine: 'remote-a',
    });
    expect(store).toBeTruthy();
    await act(async () => {
      await store!.refresh({ silent: true });
    });
    await flush(6);

    // Error bar, Retry button, and rolled-back draft MUST clear automatically WITHOUT clicking Retry
    expect(container.querySelector('[data-testid="desktop-quick-reply-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="desktop-quick-reply-error-retry"]')).toBeNull();
    expect(
      container.querySelector<HTMLTextAreaElement>('[data-testid="desktop-quick-reply-input"]')
        ?.value,
    ).toBe('');
  });

  it('#809 regression (SideChatTabView): poll reconciles delivered failed prompt and auto-clears error bar, retry button, and draft without clicking Retry', async () => {
    const pm = makePm();
    const q1 = makeQuick({ id: 'q-side-809', sourceId: 'q-side-809', title: 'Side 809' });
    let ledgerCb: ((ev: { kind?: string }) => void) | null = null;
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
      ledgerCb = cb as (ev: { kind?: string }) => void;
      return () => {
        ledgerCb = null;
      };
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/synthetic-ledger',
      lang: 'zh',
      pms: [pm],
      tasks: [],
      quick_sessions: [q1],
      events: [],
    });

    let delivered = false;
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'session' && args[0] === 'q-side-809') {
        if (!delivered) {
          return { quick_id: 'q-side-809', items: [], prompts_pending: [] };
        }
        return {
          quick_id: 'q-side-809',
          items: [],
          prompts_pending: [
            {
              text: '侧边对话弱网重连验证',
              ts: Math.floor(Date.now() / 1000),
            },
          ],
        };
      }
      return {};
    });
    vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: 'timeout waiting for reply',
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <SideChatTabView
            tab={{
              key: 'side-chat:809',
              kind: 'side-chat',
              id: '809',
              title: 'Side Chat',
              pinned: true,
              lastActiveAt: Date.now(),
              payload: { quickId: 'q-side-809' },
            }}
          />
        </AppProvider>,
      );
    });
    await flush(8);

    const input = container.querySelector<HTMLTextAreaElement>('[data-testid="side-chat-input"]')!;
    await act(async () => {
      setNativeTextareaValue(input, '侧边对话弱网重连验证');
    });
    await flush(2);

    const sendBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="side-chat-send-btn"]',
    )!;
    await act(async () => {
      sendBtn.click();
    });
    await flush(6);

    expect(container.querySelector('[data-testid="side-chat-error"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="side-chat-error-retry"]')).not.toBeNull();
    expect(
      container.querySelector<HTMLTextAreaElement>('[data-testid="side-chat-input"]')?.value,
    ).toBe('侧边对话弱网重连验证');

    // Trigger real quick ledger event -> SideChatTabView silently refreshes store -> auto-reconciles!
    delivered = true;
    await act(async () => {
      ledgerCb?.({ kind: 'quick' });
    });
    await flush(8);

    expect(container.querySelector('[data-testid="side-chat-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="side-chat-error-retry"]')).toBeNull();
    expect(
      container.querySelector<HTMLTextAreaElement>('[data-testid="side-chat-input"]')?.value,
    ).toBe('');
  });
});
