// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_ATTACHMENT_UPLOAD_BYTES } from '../../../bridge/remote';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, PmRecord, PmStatePayload, TaskRecord } from '../../../bridge/types';
import { clearDraft, draftKey, readDrafts, saveDraft } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import { ProjectConversationView } from '../../conversation/ProjectConversationView';
import { clearRepoFilesCache } from '../../conversation/Composer';
import { clearQuoteReplies, readQuoteReplies } from '../../conversation/quoteStack';
import { ThreadDetailTab } from '../ThreadDetailTab';
import { supportsThreadConversation } from '../splitUtils';
import {
  buildHelperFallbackItems,
  captureSessionCursor,
  countMatchingUserTurns,
  hasActivePendingForPolling,
  isSessionTranscriptMissingError,
  isTerminalSessionSource,
  loadThreadAgentSession,
  mergeEarlierAndTailSessionItems,
  proposedSessionEmptyText,
  reconcileThreadSessionTurns,
  resolveThreadAgentSelection,
  stripThreadSessionEnvelope,
  THREAD_PENDING_RECONCILE_IDLE_TIMEOUT_MS,
  type ThreadPendingMessage,
} from '../threadSessionUtils';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function setNativeTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  proto?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makePm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-orbit',
    project: 'orbit',
    slug: 'orbit',
    repo: '/tmp/orbit',
    folders: [
      { path: '/tmp/orbit', alias: 'orbit', git: true },
      { path: '/tmp/orbit-ui', alias: 'orbit-ui', git: true },
    ],
    status: 'idle',
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 't-1',
    sourceId: 't-1',
    number: 447,
    pm: 'pm-orbit',
    title: 'Thread parity upgrade',
    status: 'in_progress',
    branch: 'feat/thread-parity',
    pane: 'hc:w1',
    terminal: 'w1',
    worker: { kind: 'agy', model: 'neon' },
    updated: '2026-11-30 03:50:00',
    ...overrides,
  };
}

function makeWorkerTerminal(overrides: Partial<HcTerminal> = {}): HcTerminal {
  return {
    address: 'w1',
    name: 'worker-t1',
    labels: { task: 't-1' },
    argv: ['agy'],
    cwd: '/tmp/orbit',
    state: 'live',
    status: { state: 'idle', app: 'agy' },
    created_ms: 1700000000000,
    ...overrides,
  };
}

function makeTab(taskId = 't-1', title = '#447 Thread parity upgrade') {
  return {
    key: `thread:${taskId}`,
    kind: 'thread' as const,
    id: taskId,
    title,
    pinned: true,
    lastActiveAt: 1700000000000,
    payload: { taskId },
  };
}

describe('threadSessionUtils (envelope stripping & optimistic reconciliation)', () => {
  it('strips system envelopes while preserving user text, quotes, and attachment paths', () => {
    const raw = [
      '[from pm.py cmd #env_abc123]',
      '<system-reminder>internal context</system-reminder>',
      '<!-- msg_id:m_99 -->',
      '<hc from="t1k6">',
      '> [↩ Worker · 10:01](quote:t%3A0)',
      '> First line',
      '',
      'Please update this section',
      '',
      '/tmp/screenshot.png',
      '</hc>',
    ].join('\n');

    const cleaned = stripThreadSessionEnvelope(raw);
    expect(cleaned).not.toContain('pm.py');
    expect(cleaned).not.toContain('system-reminder');
    expect(cleaned).not.toContain('msg_id:m_99');
    expect(cleaned).not.toContain('<hc');
    expect(cleaned).toContain('> [↩ Worker · 10:01](quote:t%3A0)');
    expect(cleaned).toContain('Please update this section');
    expect(cleaned).toContain('/tmp/screenshot.png');

    expect(
      stripThreadSessionEnvelope(
        '#env_01a255fb9596_5fcdf347\n保留 [普通方括号][from pm.py supervisor #env_01a255fdb2ef_b85bcce9] The previous turn was interrupted.',
      ),
    ).toBe('保留 [普通方括号]');
    expect(
      stripThreadSessionEnvelope(
        '#env_01a256009cb1_fc677be5\n第一句#env_01a25600f4a5_d9f3c022\n第二句',
      ),
    ).toBe('第一句\n第二句');
    // Leading worker protocol prefixes (escalate/reattach/approval/start/deliver) only strip the prefix and preserve body text.
    expect(
      stripThreadSessionEnvelope(
        '[from pm.py escalate #env_01a255fdb2ef_b85bcce9] Continue on fallback model',
      ),
    ).toBe('Continue on fallback model');
    expect(
      stripThreadSessionEnvelope(
        '[from pm.py reattach #env_01a255fdb2ef_b85bcce9] Resume unfinished task',
      ),
    ).toBe('Resume unfinished task');
    expect(
      stripThreadSessionEnvelope(
        '[from pm.py approval #env_01a255fdb2ef_b85bcce9] Approved command',
      ),
    ).toBe('Approved command');
    expect(
      stripThreadSessionEnvelope(
        '[from pm.py start #env_01a255fdb2ef_b85bcce9] Initial instructions',
      ),
    ).toBe('Initial instructions');
  });

  it('reconciles optimistic messages without duplicates and preserves identical second sends', () => {
    const baseItems = [
      { type: 'user', at: '2026-11-30 03:40:00', text: '继续' },
      { type: 'text', at: '2026-11-30 03:41:00', text: '好的，已完成第一步。' },
    ];

    const priorCount = countMatchingUserTurns(baseItems, '继续', { lang: 'zh' });
    expect(priorCount).toBe(1);

    const pendingSecond: ThreadPendingMessage = {
      id: 'p-2',
      clientMsgId: 'c-2',
      rawText: '继续',
      wireText: '继续',
      files: [],
      attachmentsUploaded: true,
      status: 'sending',
      sentAt: Date.now(),
      priorSameTextCount: priorCount,
    };

    // Before transcript reflects the second "继续", optimistic bubble stays visible
    const beforePoll = reconcileThreadSessionTurns(baseItems, [pendingSecond], { lang: 'zh' });
    expect(beforePoll.remainingPending).toHaveLength(1);
    expect(beforePoll.turns.filter((tr) => tr.role === 'user')).toHaveLength(2);

    // Once transcript appends the second "继续" (even wrapped in system envelope), optimistic reconciles cleanly
    const afterItems = [
      ...baseItems,
      { type: 'user', at: '2026-11-30 03:42:00', text: '[from pm.py send #env_2]\n继续' },
    ];
    const afterPoll = reconcileThreadSessionTurns(afterItems, [pendingSecond], { lang: 'zh' });
    expect(afterPoll.remainingPending).toHaveLength(0);
    const userTurns = afterPoll.turns.filter((tr) => tr.role === 'user');
    expect(userTurns).toHaveLength(2);
    expect(userTurns[1].text).toBe('继续');
    expect(userTurns[1].text).not.toContain('from pm.py');
  });

  it('retains failed optimistic messages until explicitly retried or dismissed, but auto-clears if transcript proves delivery', () => {
    const sentAt = Date.parse('2026-11-30T08:05:00.000Z');
    const failedPending: ThreadPendingMessage = {
      id: 'p-fail',
      clientMsgId: 'c-fail',
      rawText: 'Hello worker',
      wireText: 'Hello worker',
      files: [],
      attachmentsUploaded: true,
      status: 'failed',
      error: 'network error',
      sentAt,
      priorSameTextCount: 0,
      baselineMaxOffset: 100,
      baselineMaxUserAtMs: sentAt - 60_000,
    };

    // Truly unsent: empty or unrelated transcript keeps failed bubble even past idle timeout
    const res = reconcileThreadSessionTurns([], [failedPending], {
      lang: 'en',
      nowMs: sentAt + THREAD_PENDING_RECONCILE_IDLE_TIMEOUT_MS + 10_000,
    });
    expect(res.remainingPending).toHaveLength(1);
    expect(res.turns).toHaveLength(1);
    expect(res.turns[0].role === 'user' && res.turns[0].pending?.status).toBe('failed');

    // Network response dropped after worker actually received the prompt -> transcript echo clears failed bubble
    const delivered = reconcileThreadSessionTurns(
      [
        { type: 'user', offset: 240, at_ms: sentAt + 1_200, text: 'Hello worker' },
        { type: 'text', offset: 360, at_ms: sentAt + 2_500, text: 'Got it, working on it.' },
      ],
      [failedPending],
      { lang: 'en', nowMs: sentAt + 3_000 },
    );
    expect(delivered.remainingPending).toHaveLength(0);
    expect(delivered.turns.filter((tr) => tr.role === 'user')).toHaveLength(1);
    expect(delivered.turns.some((tr) => tr.role === 'user' && tr.pending?.status === 'failed')).toBe(false);
  });

  it('reconciles identical text cleanly even when older duplicate slides out of the 80-item tail window', () => {
    const t0 = Date.parse('2026-11-30T08:00:00.000Z');
    const tSend = t0 + 120_000;
    const tArrived = tSend + 800;

    // Initial tail contains an old "继续" at offset 100
    const initialTail = [
      { type: 'user', offset: 100, at_ms: t0, text: '继续' },
      { type: 'text', offset: 200, at_ms: t0 + 2000, text: '旧回复' },
    ];

    const cursor = captureSessionCursor(initialTail, '继续', { lang: 'zh' });
    expect(cursor.priorSameTextCount).toBe(1);
    expect(cursor.baselineMaxOffset).toBe(200);

    const pending: ThreadPendingMessage = {
      id: 'p-slide',
      clientMsgId: 'c-slide',
      rawText: '继续',
      wireText: '继续',
      files: [],
      attachmentsUploaded: true,
      status: 'sent',
      sentAt: tSend,
      priorSameTextCount: cursor.priorSameTextCount,
      baselineMaxOffset: cursor.baselineMaxOffset,
      baselineMaxUserAtMs: cursor.baselineMaxUserAtMs,
    };

    // Before new message lands, old "继续" must NOT prematurely reconcile pending
    const before = reconcileThreadSessionTurns(initialTail, [pending], {
      lang: 'zh',
      nowMs: tSend + 500,
    });
    expect(before.remainingPending).toHaveLength(1);
    expect(before.turns.filter((tr) => tr.role === 'user')).toHaveLength(2);

    // Tail slides forward: old "继续" (offset 100) drops out; new "继续" enters (offset 900).
    // Notice total count of "继续" in tail is STILL 1 (<= priorSameTextCount)!
    const slidTailWithOffset = [
      { type: 'text', offset: 800, at_ms: tSend - 5000, text: '中间工作输出' },
      { type: 'user', offset: 900, at_ms: tArrived, text: '继续' },
    ];
    const afterOffset = reconcileThreadSessionTurns(slidTailWithOffset, [pending], {
      lang: 'zh',
      nowMs: tArrived + 500,
    });
    expect(afterOffset.remainingPending).toHaveLength(0);
    expect(afterOffset.turns.filter((tr) => tr.role === 'user')).toHaveLength(1);

    // Same sliding-window scenario WITHOUT byte offsets (timestamp-only transcript)
    const pendingNoOffset: ThreadPendingMessage = {
      ...pending,
      baselineMaxOffset: null,
    };
    const slidTailTimestampOnly = [
      { type: 'text', at_ms: tSend - 5000, text: '中间工作输出' },
      { type: 'user', at_ms: tArrived, text: '继续' },
    ];
    const afterTs = reconcileThreadSessionTurns(slidTailTimestampOnly, [pendingNoOffset], {
      lang: 'zh',
      nowMs: tArrived + 500,
    });
    expect(afterTs.remainingPending).toHaveLength(0);
    expect(afterTs.turns.filter((tr) => tr.role === 'user')).toHaveLength(1);

    // Timeout fallback prevents infinite polling / stuck bubbles if transcript never echoes user turn
    expect(hasActivePendingForPolling([pending], tSend + 5000, false)).toBe(true);
    expect(
      hasActivePendingForPolling([pending], tSend + THREAD_PENDING_RECONCILE_IDLE_TIMEOUT_MS + 1, false),
    ).toBe(false);
    const timedOut = reconcileThreadSessionTurns(
      [{ type: 'text', offset: 200, at_ms: t0 + 2000, text: '旧回复' }],
      [pending],
      { lang: 'zh', nowMs: tSend + THREAD_PENDING_RECONCILE_IDLE_TIMEOUT_MS + 1, isWorkerWorking: false },
    );
    expect(timedOut.remainingPending).toHaveLength(0);
  });

  it('merges earlier history and sliding tail without dropping history or duplicating boundary items', () => {
    const earlier = [
      { type: 'user', offset: 10, text: '最早的问题' },
      { type: 'text', offset: 20, text: '最早的回答' },
      { type: 'text', offset: 30, text: '边界条目旧版' },
    ];
    const newerTail = [
      { type: 'text', offset: 30, text: '边界条目更新版' },
      { type: 'text', offset: 40, text: '最新回复' },
    ];
    const merged = mergeEarlierAndTailSessionItems(earlier, newerTail) as Array<{
      offset: number;
      text: string;
    }>;
    expect(merged.map((m) => m.offset)).toEqual([10, 20, 30, 40]);
    expect(merged[2].text).toBe('边界条目更新版');
  });
});

describe('ThreadDetailTab full conversation parity', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    try {
      localStorage?.clear?.();
    } catch {
      /* ignore */
    }
    clearDraft(draftKey('thread', 'pm-orbit/t-1'));
    clearDraft(draftKey('thread', 'pm-orbit/t-2'));
    clearDraft(draftKey('thread', 'dev/pm-orbit/dev/t-1'));
    clearQuoteReplies(draftKey('thread', 'pm-orbit/t-1'));
    clearQuoteReplies(draftKey('thread', 'pm-orbit/t-2'));
    clearQuoteReplies(draftKey('thread', 'dev/pm-orbit/dev/t-1'));
    clearRepoFilesCache();
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    vi.restoreAllMocks();
    try {
      localStorage?.clear?.();
    } catch {
      /* ignore */
    }
    clearDraft(draftKey('thread', 'pm-orbit/t-1'));
    clearDraft(draftKey('thread', 'pm-orbit/t-2'));
    clearDraft(draftKey('thread', 'dev/pm-orbit/dev/t-1'));
    clearQuoteReplies(draftKey('thread', 'pm-orbit/t-1'));
    clearQuoteReplies(draftKey('thread', 'pm-orbit/t-2'));
    clearQuoteReplies(draftKey('thread', 'dev/pm-orbit/dev/t-1'));
    clearRepoFilesCache();
  });

  function mockBaseState(opts: {
    pm?: PmRecord;
    tasks?: TaskRecord[];
    terminals?: HcTerminal[];
    lang?: 'zh' | 'en';
  } = {}) {
    const pm = opts.pm ?? makePm();
    const tasks = opts.tasks ?? [makeTask()];
    const terminals = opts.terminals ?? [makeWorkerTerminal()];
    const payload: PmStatePayload = {
      home: '/tmp/dudu-test',
      lang: opts.lang ?? 'zh',
      pms: [pm],
      tasks,
      events: [],
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(payload);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals, machines: [] });
  }

  it('removes the >_ Terminal button from ThreadDetailTab header while keeping Changes', async () => {
    mockBaseState({ lang: 'zh' });
    const openTermSpy = vi.spyOn(tauriBridge, 'openExternalTerminal').mockResolvedValue();
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'session') {
        return {
          items: [
            { type: 'text', at: '2026-11-30 03:50:00', text: '准备就绪。' },
          ],
          from: 0,
          earlier: false,
        };
      }
      return { files: [] };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab()} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const buttons = Array.from(container.querySelectorAll('button'));
    const terminalBtn = buttons.find((b) =>
      /终端|Terminal/.test(b.textContent || '') || /open.*terminal|终端/i.test(b.title || ''),
    );
    expect(terminalBtn).toBeUndefined();
    // Redundant top-right Changes button removed; canonical subtab Changes remains
    expect(container.querySelector('[data-testid="thread-changes-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="thread-subtab-changes"]')).toBeTruthy();
    expect(openTermSpy).not.toHaveBeenCalled();
  });

  it('keeps selections, paragraph remarks and both composer stacks in their originating pane', async () => {
    mockBaseState({ lang: 'en' });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      const at = '2026-11-30 03:50:00';
      if (sub === 'events') {
        return { events: [{ type: 'pm', at, seq: 1, text: 'Project excerpt.\n\nProject paragraph.' }] };
      }
      if (sub === 'session') {
        return { items: [{ type: 'text', at, text: 'Thread excerpt.\n\nThread paragraph.' }] };
      }
      return { files: [] };
    });

    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ProjectConversationView rightSlot={<ThreadDetailTab tab={makeTab()} />} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const thread = container.querySelector<HTMLElement>('[data-testid="thread-detail-tab"]')!;
    const project = thread.previousElementSibling!;
    for (const stream of container.querySelectorAll('[data-message-stream]')) {
      vi.spyOn(stream, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 600));
    }
    const toolbar = '[data-testid="floating-quote-btn"]';
    const popover = '[data-testid="inline-remark-popover"]';
    const chip = '[data-testid="composer-quote-chip"]';
    const paragraphs = (pane: Element) => pane.querySelectorAll('[data-para-anchor] p');
    const selection = window.getSelection()!;
    function select(from: Node, to: Node = from) {
      selection.setBaseAndExtent(from, 0, to, to.textContent!.length);
      Object.assign(selection.getRangeAt(0), { getBoundingClientRect: () => new DOMRect(80, 100, 90, 20) });
    }
    async function refreshSelection() {
      await act(async () => {
        document.dispatchEvent(new Event('selectionchange'));
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
    }

    const projectText = paragraphs(project)[0].firstChild!;
    const threadText = paragraphs(thread)[0].firstChild!;
    select(threadText, projectText);
    await refreshSelection();
    expect(container.querySelector(toolbar)).toBeNull();

    select(projectText);
    await refreshSelection();
    expect(thread.querySelector(toolbar)).toBeNull();
    const staleButton = project.querySelector<HTMLButtonElement>(toolbar)!;
    select(threadText);
    await act(async () => staleButton.click());
    expect(container.querySelector(popover)).toBeNull();
    expect(selection.toString()).toBe(threadText.textContent);

    for (const [pane, other] of [[project, thread], [thread, project]]) {
      const otherChips = Array.from(other.querySelectorAll(chip), (el) => el.textContent);
      for (const [index, paragraph] of Array.from(paragraphs(pane)).entries()) {
        const expectedText = paragraph.textContent!;
        let button: HTMLButtonElement;
        if (index === 0) {
          select(paragraph.firstChild!);
          await refreshSelection();
          expect(other.querySelector(toolbar)).toBeNull();
          button = pane.querySelector<HTMLButtonElement>(toolbar)!;
        } else {
          button = paragraph.parentElement!.querySelector('button')!;
        }
        await act(async () => button.click());
        const card = pane.querySelector<HTMLElement>(popover)!;
        expect(card.textContent).toContain(expectedText);
        expect(other.querySelector(popover)).toBeNull();
        const input = card.querySelector('textarea')!;
        expect(document.activeElement).toBe(input);
        await act(async () => {
          setNativeTextareaValue(input, 'Comment on ' + expectedText);
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        });
        const chips = pane.querySelectorAll(chip);
        expect(chips).toHaveLength(index + 1);
        expect(chips[index].textContent).toContain(expectedText);
        expect(chips[index].textContent).toContain('With reply');
        expect(Array.from(other.querySelectorAll(chip), (el) => el.textContent)).toEqual(otherChips);
      }
      expect(pane.querySelectorAll(chip)).toHaveLength(2);
    }
  });

  it('supports Claude 3-step quote flow (message quote + selection quote -> chip stack -> merged send & paired bubble)', async () => {
    mockBaseState({ lang: 'zh' });
    const sessionItems: unknown[] = [
      {
        type: 'text',
        at: '2026-11-30 03:50:00',
        text: '第一段：需要统一采用共享 Composer 组件。\n\n第二段：移除线程详情顶栏终端按钮。',
      },
    ];
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'session') {
        return { items: sessionItems, from: 0, earlier: false };
      }
      return { files: [] };
    });
    const hcSendSpy = vi.spyOn(tauriBridge, 'hcSend').mockResolvedValue({
      code: 0,
      stdout: '',
      stderr: '',
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab()} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // 1. Click whole-message Quote button on assistant turn
    const quoteMsgBtn = container.querySelector('[data-testid^="thread-quote-msg-"]') as HTMLButtonElement;
    expect(quoteMsgBtn).toBeTruthy();
    await act(async () => {
      quoteMsgBtn.click();
    });

    const popover1 = container.querySelector('[data-testid="inline-remark-popover"]') as HTMLElement;
    expect(popover1).toBeTruthy();
    const remarkInput1 = popover1.querySelector('[data-testid="inline-remark-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeTextareaValue(remarkInput1, '第一条批注');
    });

    // IME Enter inside inline remark popover must NOT queue prematurely
    await act(async () => {
      remarkInput1.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }),
      );
    });
    expect(container.querySelector('[data-testid="inline-remark-popover"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="composer-quotes-tray"]')).toBeNull();

    // Real Enter queues into PendingQuoteChipStack with "已备注"
    await act(async () => {
      remarkInput1.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(container.querySelector('[data-testid="inline-remark-popover"]')).toBeNull();
    const tray1 = container.querySelector('[data-testid="composer-quotes-tray"]') as HTMLElement;
    expect(tray1).toBeTruthy();
    expect(tray1.textContent).toContain('已备注');

    // 2. Trigger FloatingQuoteToolbar via native text selection on the assistant text
    const msgHost = container.querySelector('[data-event-key="t:0"]') as HTMLElement;
    expect(msgHost).toBeTruthy();
    const walker = document.createTreeWalker(msgHost, NodeFilter.SHOW_TEXT);
    let targetTextNode: Text | null = null;
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      if (node.textContent?.includes('移除线程详情顶栏终端按钮')) {
        targetTextNode = node;
        break;
      }
    }
    expect(targetTextNode).toBeTruthy();

    const fakeRange = {
      getBoundingClientRect: () => ({
        top: 120,
        bottom: 140,
        left: 100,
        right: 260,
        width: 160,
        height: 20,
      }),
    };
    const scrollEl = container.querySelector('[data-testid="thread-session-scroll"]') as HTMLElement;
    vi.spyOn(scrollEl, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 600,
      left: 0,
      right: 500,
      width: 500,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: targetTextNode,
      focusNode: targetTextNode,
      toString: () => '移除线程详情顶栏终端按钮',
      getRangeAt: () => fakeRange,
      removeAllRanges: vi.fn(),
    } as unknown as Selection);

    await act(async () => {
      document.dispatchEvent(new Event('mouseup'));
      await new Promise((r) => setTimeout(r, 25));
    });

    const floatBtn = container.querySelector('[data-testid="floating-quote-btn"]') as HTMLButtonElement;
    expect(floatBtn).toBeTruthy();
    await act(async () => {
      floatBtn.click();
    });

    const popover2 = container.querySelector('[data-testid="inline-remark-popover"]') as HTMLElement;
    expect(popover2).toBeTruthy();
    const remarkInput2 = popover2.querySelector('[data-testid="inline-remark-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeTextareaValue(remarkInput2, '第二条划词批注');
      remarkInput2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    // Stack now holds 2 chips
    const chips = container.querySelectorAll('[data-testid="composer-quote-chip"]');
    expect(chips.length).toBe(2);

    // 3. Add overall message and send -> merges both annotated quotes + overall text
    const input = container.querySelector('[data-testid="thread-composer-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeTextareaValue(input, '请按以上两条一起改');
    });
    const sendBtn = container.querySelector('[data-testid="thread-composer-send-btn"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });
    await flushMicrotasks();

    expect(hcSendSpy).toHaveBeenCalledTimes(1);
    const [addr, wire] = hcSendSpy.mock.calls[0];
    expect(addr).toBe('w1');
    expect(wire).toContain('第一条批注');
    expect(wire).toContain('第二条划词批注');
    expect(wire).toContain('请按以上两条一起改');

    // Optimistic bubble renders paired annotated quote segments & clears pending stack
    expect(container.querySelector('[data-testid="composer-quotes-tray"]')).toBeNull();
    const annotatedSegments = container.querySelectorAll('[data-testid="thread-annotated-quote-segment"]');
    expect(annotatedSegments.length).toBe(2);
  });

  it('shows optimistic bubble on send, reconciles without duplicate on transcript poll, and supports retry on failure', async () => {
    mockBaseState({ lang: 'zh' });
    let transcriptItems: unknown[] = [
      { type: 'text', at: '2026-11-30 03:50:00', text: '旧回复' },
    ];
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'session') {
        return { items: transcriptItems, from: 0, earlier: false };
      }
      return { files: [] };
    });

    let attempt = 0;
    const hcSendSpy = vi.spyOn(tauriBridge, 'hcSend').mockImplementation(async (_addr, text) => {
      attempt += 1;
      if (attempt === 1) {
        return { code: 1, stdout: '', stderr: 'temporary transport error' };
      }
      // On retry, simulate transcript persisting with system envelope
      transcriptItems = [
        ...transcriptItems,
        { type: 'user', at: '2026-11-30 03:51:00', text: `[from pm.py send #env_77]\n${text}` },
      ];
      return { code: 0, stdout: '', stderr: '' };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab()} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const input = container.querySelector('[data-testid="thread-composer-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeTextareaValue(input, '请补一下单测');
    });
    const sendBtn = container.querySelector('[data-testid="thread-composer-send-btn"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });
    await flushMicrotasks();

    // First send failed -> optimistic bubble stays in stream with error & Retry button
    expect(hcSendSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('temporary transport error');
    const retryBtn = container.querySelector('[data-testid^="thread-retry-send-"]') as HTMLButtonElement;
    expect(retryBtn).toBeTruthy();

    // Retry succeeds -> transcript returns wrapped message -> reconciles to 1 clean user turn with no envelope
    await act(async () => {
      retryBtn.click();
    });
    await flushMicrotasks(10);

    expect(hcSendSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid^="thread-pending-bubble-"]')).toBeNull();
    const userTurns = container.querySelectorAll('[data-testid^="thread-user-turn-"]');
    expect(userTurns.length).toBe(1);
    expect(userTurns[0].textContent).toContain('请补一下单测');
    expect(userTurns[0].textContent).not.toContain('from pm.py');
  });

  it('validates 25 MiB attachment limit, uploads remote attachments via hcPut, and supports @ file & # thread autocomplete', async () => {
    const remotePm = makePm({
      name: 'dev/pm-orbit',
      sourceName: 'pm-orbit',
      machine: 'dev',
      slug: 'orbit',
    });
    const task1 = makeTask({
      id: 'dev/t-1',
      sourceId: 't-1',
      pm: 'dev/pm-orbit',
      machine: 'dev',
      terminal: 'w1',
    });
    const task2 = makeTask({
      id: 'dev/t-2',
      sourceId: 't-2',
      number: 448,
      pm: 'dev/pm-orbit',
      machine: 'dev',
      title: 'Other peer thread',
    });
    const remoteTerm = makeWorkerTerminal({
      address: 'dev/w1',
      labels: { task: 't-1' },
    });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      dev: {
        home: '/home/dev/.dudu',
        lang: 'zh',
        pms: [{ ...remotePm, name: 'pm-orbit', machine: undefined }],
        tasks: [
          { ...task1, id: 't-1', pm: 'pm-orbit', machine: undefined },
          { ...task2, id: 't-2', pm: 'pm-orbit', machine: undefined },
        ],
        events: [],
      },
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [remoteTerm],
      machines: [
        { name: 'dev', target: 'dev', id: 'dev', host: 'dev', version: '0.4.0', state: 'connected' },
      ],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'session') return { items: [], from: 0, earlier: false };
      if (sub === 'files') return { files: ['src/App.tsx', 'orbit-ui/Button.tsx'] };
      return { files: [] };
    });

    // Pick two files: one oversized (> 25 MiB) and one valid
    vi.spyOn(tauriBridge, 'pickFiles').mockResolvedValue(['/tmp/huge.bin', '/tmp/spec.png']);
    vi.spyOn(tauriBridge, 'stageAttachment').mockImplementation(async (p) => {
      if (p.includes('huge.bin')) {
        return { path: p, name: 'huge.bin', bytes: MAX_ATTACHMENT_UPLOAD_BYTES + 1024, isImage: false };
      }
      return { path: p, name: 'spec.png', bytes: 2048, isImage: true };
    });
    const hcPutSpy = vi.spyOn(tauriBridge, 'hcPut').mockResolvedValue({
      path: '/home/dev/.cache/herdr/uploads/spec.png',
    });
    const hcSendSpy = vi.spyOn(tauriBridge, 'hcSend').mockResolvedValue({
      code: 0,
      stdout: '',
      stderr: '',
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab('dev/t-1', '#447 Thread parity upgrade')} />
        </AppProvider>,
      );
    });
    await flushMicrotasks(8);

    // Click attach -> oversized file rejected with 25 MiB error, valid file staged
    const attachBtn = container.querySelector('[data-testid="thread-composer-attach-btn"]') as HTMLButtonElement;
    expect(attachBtn).toBeTruthy();
    await act(async () => {
      attachBtn.click();
    });
    await flushMicrotasks();

    const errBanner = container.querySelector('[data-testid="thread-composer-stage-error"]') as HTMLElement;
    expect(errBanner).toBeTruthy();
    expect(errBanner.textContent).toContain('25 MiB');
    const strip = container.querySelector('[data-testid="thread-composer-attachments-strip"]') as HTMLElement;
    expect(strip).toBeTruthy();
    expect(strip.textContent).toContain('spec.png');
    expect(strip.textContent).not.toContain('huge.bin');

    // Type `@` -> fetches project folder files & renders mention popup
    const input = container.querySelector('[data-testid="thread-composer-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeTextareaValue(input, '@App');
      input.setSelectionRange(4, 4);
      input.dispatchEvent(new Event('select', { bubbles: true }));
    });
    await flushMicrotasks(6);

    const mentionPopup = container.querySelector('[data-testid="thread-mention-popup"]') as HTMLElement;
    expect(mentionPopup).toBeTruthy();
    expect(mentionPopup.textContent).toContain('App.tsx');

    // Type `#` -> lists peer thread #448 and excludes current thread #447
    await act(async () => {
      setNativeTextareaValue(input, '#');
      input.setSelectionRange(1, 1);
      input.dispatchEvent(new Event('select', { bubbles: true }));
    });
    await flushMicrotasks();
    const threadPopup = container.querySelector('[data-testid="thread-mention-popup"]') as HTMLElement;
    expect(threadPopup.textContent).toContain('Other peer thread');
    expect(threadPopup.textContent).not.toContain('Thread parity upgrade');

    // Send with attachment -> invokes remote hcPut first, then hcSend with remote path
    await act(async () => {
      setNativeTextareaValue(input, '看下这个截图');
    });
    const sendBtn = container.querySelector('[data-testid="thread-composer-send-btn"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });
    await flushMicrotasks(6);

    expect(hcPutSpy).toHaveBeenCalledWith('dev/w1', '/tmp/spec.png');
    expect(hcSendSpy).toHaveBeenCalledTimes(1);
    expect(hcSendSpy.mock.calls[0][1]).toContain('/home/dev/.cache/herdr/uploads/spec.png');
  });

  it('persists drafts & pending quote stack per threadId, guards Chinese IME, and interrupts working threads', async () => {
    const workingTerm = makeWorkerTerminal({
      status: { state: 'working', app: 'agy', msg: '正在修改代码…' },
    });
    mockBaseState({ lang: 'zh', terminals: [workingTerm] });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ items: [], from: 0, earlier: false });
    const hcSendSpy = vi.spyOn(tauriBridge, 'hcSend').mockResolvedValue({
      code: 0,
      stdout: '',
      stderr: '',
    });
    const interruptSpy = vi.spyOn(tauriBridge, 'hcInterrupt').mockResolvedValue({
      code: 0,
      stdout: '',
      stderr: '',
    });

    const dKey = draftKey('thread', 'pm-orbit/t-1');
    saveDraft(dKey, {
      text: '上次没发完的线程草稿',
      quotes: [
        {
          id: 't:0#full',
          sourceEventKey: 't:0',
          author: 'Worker',
          preview: '引用片段',
          fullText: '引用片段',
          scope: 'message',
          scopeLabel: '整条',
        },
      ],
      attachments: [],
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab('t-1')} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Hydrates per-thread saved draft and quote chip stack
    const input = container.querySelector('[data-testid="thread-composer-input"]') as HTMLTextAreaElement;
    expect(input.value).toBe('上次没发完的线程草稿');
    expect(container.querySelector('[data-testid="composer-quotes-tray"]')).toBeTruthy();

    // Working breathing footer & Interrupt button are visible
    expect(container.querySelector('[data-testid="thread-working-footer"]')).toBeTruthy();
    const interruptBtn = container.querySelector('[data-testid="thread-interrupt-btn"]') as HTMLButtonElement;
    expect(interruptBtn).toBeTruthy();
    await act(async () => {
      interruptBtn.click();
    });
    await flushMicrotasks();
    expect(interruptSpy).toHaveBeenCalledWith('w1');

    // Chinese IME composition guard blocks Enter send
    await act(async () => {
      input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(hcSendSpy).not.toHaveBeenCalled();

    // KeyCode 229 IME event also blocks Enter send
    await act(async () => {
      input.dispatchEvent(new Event('compositionend', { bubbles: true }));
      const imeEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
      Object.defineProperty(imeEv, 'keyCode', { value: 229 });
      input.dispatchEvent(imeEv);
    });
    expect(hcSendSpy).not.toHaveBeenCalled();

    // Shift+Enter does NOT send
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }),
      );
    });
    expect(hcSendSpy).not.toHaveBeenCalled();

    // Regular Enter sends and clears persisted draft + quote replies
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushMicrotasks();
    expect(hcSendSpy).toHaveBeenCalledTimes(1);
    expect(readDrafts()[dKey]).toBeUndefined();
    expect(readQuoteReplies(dKey)).toEqual({});
    clearDraft(dKey);
    clearQuoteReplies(dKey);
  });

  it('renders blocked QuestionCard, smart scroll jump button, and isolates races when switching threads', async () => {
    const blockedTask = makeTask({
      id: 't-1',
      sourceId: 't-1',
      status: 'blocked',
      title: '选择存储方案',
      options: ['使用 SQLite (Recommended)', '使用 JSON 文件'],
      option_notes: ['事务可靠', '简单轻量'],
      recommended: true,
      log: [{ at: '2026-11-30 03:50:00', by: 'worker', text: 'status=blocked; 请确认采用哪种方案？' }],
    });
    const peerTask = makeTask({
      id: 't-2',
      sourceId: 't-2',
      number: 448,
      title: 'Second thread',
      status: 'in_progress',
      pane: 'hc:w2',
      terminal: 'w2',
    });

    mockBaseState({
      lang: 'zh',
      tasks: [blockedTask, peerTask],
      terminals: [
        makeWorkerTerminal({ address: 'w1', labels: { task: 't-1' } }),
        makeWorkerTerminal({ address: 'w2', labels: { task: 't-2' } }),
      ],
    });

    let resolveThread1Session!: (val: unknown) => void;
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args) => {
      if (sub === 'session' && args?.[0] === 't-1') {
        return new Promise((resolve) => {
          resolveThread1Session = resolve;
        });
      }
      if (sub === 'session' && args?.[0] === 't-2') {
        return {
          items: [{ type: 'text', at: '2026-11-30 03:52:00', text: 'Thread 2 fresh transcript' }],
          from: 0,
          earlier: false,
        };
      }
      return { files: [] };
    });
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ ok: true }),
      stderr: '',
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    // Mount Thread 1 (blocked, session response still pending)
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab('t-1', '#447 选择存储方案')} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Shared QuestionCard is rendered for blocked thread & clicking option A calls `pm project send --question`
    const optA = container.querySelector('[data-testid="question-opt-A"]') as HTMLButtonElement;
    expect(optA).toBeTruthy();
    await act(async () => {
      optA.click();
    });
    await flushMicrotasks();
    expect(pmExecSpy).toHaveBeenCalledWith(
      expect.arrayContaining(['project', 'send', 'orbit', '--question']),
      null,
      '/tmp/orbit',
    );

    // Switch to Thread 2 BEFORE Thread 1's session promise resolves
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab('t-2', '#448 Second thread')} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('Thread 2 fresh transcript');

    // Now resolve stale Thread 1 session response -> MUST be discarded (no cross-thread bleed!)
    await act(async () => {
      resolveThread1Session({
        items: [{ type: 'text', at: '2026-11-30 03:50:00', text: 'STALE_THREAD_1_LEAK' }],
        from: 0,
        earlier: false,
      });
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('Thread 2 fresh transcript');
    expect(container.textContent).not.toContain('STALE_THREAD_1_LEAK');

    // Smart scroll: scrolling far up displays "回到底部" floating button
    const scroller = container.querySelector('[data-testid="thread-session-scroll"]') as HTMLElement;
    Object.defineProperty(scroller, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    scroller.scrollTop = 800;
    await act(async () => { scroller.dispatchEvent(new Event('scroll')); });
    scroller.scrollTop = 100; // distFromBottom = 700 > 180
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
    });

    const jumpBtn = container.querySelector('[data-testid="thread-jump-to-bottom-btn"]') as HTMLButtonElement;
    expect(jumpBtn).toBeTruthy();
    expect(jumpBtn.textContent).toContain('回到底部');
  });

  it('supports tool call folding/expansion, copy action, rich Markdown doc links, and drag-drop 25 MiB validation', async () => {
    mockBaseState({ lang: 'zh' });
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextSpy },
      configurable: true,
    });

    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'session') {
        return {
          items: [
            {
              type: 'tool',
              id: 'call-1',
              name: 'Read',
              input: 'src/App.tsx',
              output: 'export function App() {}',
            },
            {
              type: 'tool',
              id: 'call-2',
              name: 'Bash',
              input: 'npm test',
              output: 'all passed',
            },
            {
              type: 'text',
              at: '2026-11-30 03:55:00',
              text: '请查看 [src/App.tsx:12](file:src/App.tsx) 的实现。\n\n```ts\nconst x = 1;\n```',
            },
          ],
          from: 0,
          earlier: false,
        };
      }
      return { files: [] };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab()} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Tool call group starts collapsed and expands on click
    const toolGroup = container.querySelector('[data-testid^="thread-tool-group-"]') as HTMLElement;
    expect(toolGroup).toBeTruthy();
    expect(toolGroup.textContent).not.toContain('export function App()');
    const toggleBtn = toolGroup.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      toggleBtn.click();
    });
    expect(toolGroup.textContent).toContain('Read');
    expect(toolGroup.textContent).toContain('Bash');
    // Unified ToolCallsCard lazily reveals per-call input/output details on click
    const detailButtons = Array.from(
      toolGroup.querySelectorAll<HTMLButtonElement>('[data-testid*="-item-expand-"]'),
    );
    expect(detailButtons.length).toBe(2);
    await act(async () => {
      detailButtons.forEach((b) => b.click());
    });
    expect(toolGroup.textContent).toContain('export function App()');
    expect(toolGroup.textContent).toContain('all passed');

    // Assistant message Copy button copies raw markdown
    const copyBtn = container.querySelector('[data-testid^="thread-copy-msg-"]') as HTMLButtonElement;
    expect(copyBtn).toBeTruthy();
    await act(async () => {
      copyBtn.click();
    });
    expect(writeTextSpy).toHaveBeenCalledWith(expect.stringContaining('src/App.tsx:12'));

    // Rich Markdown renders clickable file link (`<a>`) for `file:src/App.tsx`
    const fileLink = Array.from(container.querySelectorAll('a, button')).find((el) =>
      (el.textContent || '').includes('src/App.tsx:12'),
    ) as HTMLElement | undefined;
    expect(fileLink).toBeTruthy();

    // Code block renders one-click copy button
    const codeCopyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      /copy|复制/i.test(b.getAttribute('aria-label') || b.title || b.textContent || '') &&
      b.closest('pre, [class*="code"]') !== null,
    );
    expect(codeCopyBtn).toBeTruthy();

    // Dropping an oversized browser File (> 25 MiB) triggers 25 MiB error banner
    const composerBox = container.querySelector('[data-testid="thread-composer-input"]')?.closest('div')?.parentElement as HTMLElement;
    expect(composerBox).toBeTruthy();
    const bigFile = new File(['x'], 'huge-dump.tar', { type: 'application/octet-stream' });
    Object.defineProperty(bigFile, 'size', { value: MAX_ATTACHMENT_UPLOAD_BYTES + 4096 });
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: {
        files: [bigFile],
        getData: () => '',
      },
    });
    await act(async () => {
      composerBox.dispatchEvent(dropEvent);
    });
    await flushMicrotasks();

    const stageErr = container.querySelector('[data-testid="thread-composer-stage-error"]') as HTMLElement;
    expect(stageErr).toBeTruthy();
    expect(stageErr.textContent).toContain('huge-dump.tar');
    expect(stageErr.textContent).toContain('25 MiB');
  });

  it('preserves user-loaded earlier history across live 3s working polls', async () => {
    vi.useFakeTimers();
    try {
      const workingTerm = makeWorkerTerminal({
        status: { state: 'working', app: 'agy', msg: '执行中…' },
      });
      mockBaseState({ lang: 'zh', terminals: [workingTerm] });

      let livePollPhase = false;
      let livePollCount = 0;
      vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args) => {
        if (sub === 'session') {
          if (args?.includes('--before')) {
            return {
              items: [
                { type: 'text', offset: 100, at: '2026-11-30 03:30:00', text: 'EARLIER_HISTORY_TURN' },
              ],
              from: 0,
              earlier: false,
            };
          }
          if (!livePollPhase) {
            return {
              items: [
                { type: 'text', offset: 200, at: '2026-11-30 03:40:00', text: 'TAIL_TURN_1' },
                { type: 'text', offset: 300, at: '2026-11-30 03:41:00', text: 'TAIL_TURN_2' },
              ],
              from: 200,
              earlier: true,
            };
          }
          livePollCount += 1;
          // Subsequent 3s poll returns sliding tail (offset 200 slid off, offset 400 arrived)
          return {
            items: [
              { type: 'text', offset: 300, at: '2026-11-30 03:41:00', text: 'TAIL_TURN_2' },
              { type: 'text', offset: 400, at: '2026-11-30 03:42:00', text: 'NEW_LIVE_TURN_3' },
            ],
            from: 300,
            earlier: true,
          };
        }
        return { files: [] };
      });

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(
          <AppProvider>
            <ThreadDetailTab tab={makeTab()} />
          </AppProvider>,
        );
      });
      await flushMicrotasks();

      expect(container.textContent).toContain('TAIL_TURN_1');
      const loadEarlierBtn = container.querySelector('[data-testid="thread-load-earlier-btn"]') as HTMLButtonElement;
      expect(loadEarlierBtn).toBeTruthy();

      await act(async () => {
        loadEarlierBtn.click();
      });
      await flushMicrotasks();
      expect(container.textContent).toContain('EARLIER_HISTORY_TURN');

      // Switch server tail to slid window and advance 3s so live working poll fires
      livePollPhase = true;
      await act(async () => {
        vi.advanceTimersByTime(3100);
      });
      await flushMicrotasks();

      // Earlier history AND boundary item AND new live turn are all preserved!
      expect(livePollCount).toBeGreaterThanOrEqual(1);
      expect(container.textContent).toContain('EARLIER_HISTORY_TURN');
      expect(container.textContent).toContain('TAIL_TURN_1');
      expect(container.textContent).toContain('TAIL_TURN_2');
      expect(container.textContent).toContain('NEW_LIVE_TURN_3');
    } finally {
      vi.useRealTimers();
    }
  });

  it('defers 25 MiB validation on large browser images until after uploadBrowserFile compression', async () => {
    mockBaseState({ lang: 'zh' });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ items: [], from: 0, earlier: false });

    // Simulate client-side compression reducing a 30 MiB PNG down to 1.2 MiB
    const uploadSpy = vi.spyOn(tauriBridge, 'uploadBrowserFile').mockResolvedValue({
      path: '/tmp/compressed-photo.jpg',
      name: 'compressed-photo.jpg',
      bytes: 1_200_000,
      isImage: true,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab()} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const composerBox = container.querySelector('[data-testid="thread-composer-input"]')?.closest('div')?.parentElement as HTMLElement;
    const bigPhoto = new File(['img'], 'raw-photo.png', { type: 'image/png' });
    Object.defineProperty(bigPhoto, 'size', { value: MAX_ATTACHMENT_UPLOAD_BYTES + 5 * 1024 * 1024 });

    const dropEvent = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: {
        files: [bigPhoto],
        getData: () => '',
      },
    });
    await act(async () => {
      composerBox.dispatchEvent(dropEvent);
    });
    await flushMicrotasks();

    // Large browser image was NOT rejected upfront; compressed output (<25 MiB) attached cleanly!
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="thread-composer-stage-error"]')).toBeNull();
    const strip = container.querySelector('[data-testid="thread-composer-attachments-strip"]') as HTMLElement;
    expect(strip).toBeTruthy();
    expect(strip.textContent).toContain('compressed-photo.jpg');

    // If compressed output STILL exceeds 25 MiB, reject cleanly with 25 MiB error
    uploadSpy.mockResolvedValueOnce({
      path: '/tmp/still-huge.png',
      name: 'still-huge.png',
      bytes: MAX_ATTACHMENT_UPLOAD_BYTES + 1024,
      isImage: true,
    });
    const dropEvent2 = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dropEvent2, 'dataTransfer', {
      value: {
        files: [bigPhoto],
        getData: () => '',
      },
    });
    await act(async () => {
      composerBox.dispatchEvent(dropEvent2);
    });
    await flushMicrotasks();

    const errAfter = container.querySelector('[data-testid="thread-composer-stage-error"]') as HTMLElement;
    expect(errAfter).toBeTruthy();
    expect(errAfter.textContent).toContain('25 MiB');
  });

  it('switches desktop ThreadDetailTab between Worker, Helper (hcRead), and ended Helper fallback without querying main taskId', async () => {
    const taskWithHelper = makeTask({
      id: 'task-1',
      sourceId: 'task-1',
      pm: 'pm-orbit',
      pane: 'hc:w1',
      worker: { kind: 'agy', model: 'default' },
      helpers: [
        {
          name: 'helper-a',
          terminal: 't4',
          status: 'running',
          kind: 'agy',
          prompt: 'Check deployment state',
          result: 'Deployment verified on host-a',
        },
      ],
    });
    const pm = makePm();
    const statePayload: PmStatePayload = {
      pms: [pm],
      tasks: [taskWithHelper],
      events: [],
      home: '/tmp/dudu',
      lang: 'en',
    };
    const terms: HcTerminal[] = [
      makeWorkerTerminal({ address: 'w1', labels: { task: 'task-1' } }),
      {
        address: 't4',
        name: 'helper-a',
        labels: { helper: 'helper-a', 'helper.of': 'task-1' },
        argv: ['agy'],
        cwd: '/tmp/orbit',
        state: 'live',
        status: { state: 'blocked', app: 'agy' },
        created_ms: 1700000001000,
      },
    ];

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(statePayload);
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: terms, machines: [] });
    const querySpy = vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'session') {
        throw new Error(`no session found for task ${args[0]}`);
      }
      return { files: [] };
    });
    const hcReadSpy = vi.spyOn(tauriBridge, 'hcRead').mockImplementation(async (addr) => ({
      text: addr === 't4' ? 'Helper prompt: needs confirmation' : 'Worker live startup screen',
      complete: true,
      how: 'screen',
      why: null,
    }));

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab('task-1', '#447 Task 1')} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // 1. Live Agy worker with `no session found` automatically falls back to live hcRead('w1')
    expect(hcReadSpy).toHaveBeenCalledWith('w1', 120);
    expect(container.querySelector('[data-testid="desktop-thread-session-source"]')?.textContent).toContain(
      'Live terminal output',
    );
    expect(container.textContent).toContain('Worker live startup screen');
    expect(container.querySelector('[data-testid="thread-session-error"]')).toBeNull();

    // 2. Desktop agent switcher renders Worker + Helper capsule
    const agentBar = container.querySelector('[data-testid="desktop-thread-agents"]') as HTMLElement;
    expect(agentBar).toBeTruthy();
    const agentButtons = Array.from(agentBar.querySelectorAll('button'));
    expect(agentButtons).toHaveLength(2);

    const sessionCallsBeforeHelper = querySpy.mock.calls.filter(([sub]) => sub === 'session').length;
    await act(async () => {
      agentButtons[1].click();
    });
    await flushMicrotasks();

    // 3. Clicking Helper reads via hcRead('t4', 120) and NEVER calls pmProjectQuery('session', ['task-1', ...])
    expect(hcReadSpy).toHaveBeenCalledWith('t4', 120);
    const sessionCallsAfterHelper = querySpy.mock.calls.filter(([sub]) => sub === 'session').length;
    expect(sessionCallsAfterHelper).toBe(sessionCallsBeforeHelper);
    expect(container.textContent).toContain('Helper prompt: needs confirmation');
    expect(container.querySelector('[data-testid="desktop-thread-session-source"]')?.textContent).toContain(
      'Terminal output',
    );
  });

  it('preserves selected Helper across active->ended transition, handles remote hosts, and covers Agy/Codex/Claude session errors', async () => {
    const baseTask = makeTask({
      id: 'host-a/task-1',
      sourceId: 'task-1',
      machine: 'host-a',
      pane: 'hc:t1',
      worker: { kind: 'agy', model: 'default' },
      helpers: [
        {
          name: 'helper-a',
          terminal: 't4',
          status: 'running',
          kind: 'agy',
          prompt: 'Inspect build log',
          result: 'Build log checked on host-a',
        },
      ],
    });
    const liveHelperTerm: HcTerminal = {
      address: 'host-a/t4',
      name: 'helper-a',
      labels: { helper: 'helper-a', 'helper.of': 'task-1' },
      argv: ['agy'],
      cwd: '/tmp/project-a',
      state: 'live',
      status: { state: 'blocked', app: 'agy' },
      created_ms: 1700000001000,
    };

    // 1. Active remote helper resolves qualified address `host-a/t4` and empty sessionTaskId
    const activeSel = resolveThreadAgentSelection({
      task: baseTask,
      sourceTaskId: 'task-1',
      workerTerm: null,
      terminals: [liveHelperTerm],
      lang: 'en',
      machine: 'host-a',
      selectedAgentKey: 'helper:host-a/task-1:host-a/t4',
    });
    expect(activeSel.mode).toBe('helper');
    expect(activeSel.sessionTaskId).toBe('');
    expect(activeSel.terminalAddress).toBe('host-a/t4');
    expect(activeSel.isLive).toBe(true);

    // 2. When helper times out / transitions to ended (key changes to helper:...:helper-a#0 and address clears),
    //    selection stays locked on helper instead of snapping back to Worker!
    const timedOutTask = {
      ...baseTask,
      helpers: [{ ...baseTask.helpers![0], status: 'timeout' }],
    };
    const endedSel = resolveThreadAgentSelection({
      task: timedOutTask,
      sourceTaskId: 'task-1',
      workerTerm: null,
      terminals: [],
      lang: 'en',
      machine: 'host-a',
      selectedAgentKey: activeSel.selectedAgent!.key,
      selectedAgentMemory: {
        key: activeSel.selectedAgent!.key,
        role: 'helper',
        name: activeSel.selectedAgent!.name,
        displayName: activeSel.selectedAgent!.displayName,
        roleLabel: activeSel.selectedAgent!.roleLabel,
        address: activeSel.terminalAddress,
        targetId: activeSel.selectedAgent!.targetId,
      },
    });
    expect(endedSel.mode).toBe('helper');
    expect(endedSel.sessionTaskId).toBe('');
    expect(endedSel.terminalAddress).toBe('host-a/t4');
    expect(endedSel.helperRecord?.result).toBe('Build log checked on host-a');

    // 3. When hcRead fails on ended helper, loadThreadAgentSession falls back to helper ledger summary
    const bridge = {
      pmProjectQuery: vi.fn(),
      hcRead: vi.fn().mockRejectedValue(new Error('terminal gone')),
    };
    const endedLoaded = await loadThreadAgentSession(bridge, endedSel, { machine: 'host-a' });
    expect(bridge.pmProjectQuery).not.toHaveBeenCalled();
    expect(endedLoaded.source).toBe('helper-record');
    expect(endedLoaded.items).toEqual(buildHelperFallbackItems(endedSel.helperRecord));

    // 4. Transcript-missing errors for Agy / Codex / Claude (including command strings with flags/paths) are recognized, while daemon timeouts are NOT
    expect(isSessionTranscriptMissingError(new Error('no session found for task task-1'))).toBe(true);
    expect(isSessionTranscriptMissingError(new Error('no unambiguous agy session found for task task-1'))).toBe(true);
    expect(isSessionTranscriptMissingError(new Error('no unambiguous codex session found for task task-1'))).toBe(true);
    expect(isSessionTranscriptMissingError(new Error('transcript not found for task task-1 (session s1)'))).toBe(true);
    expect(isSessionTranscriptMissingError(new Error("session kind 'agy' is not supported"))).toBe(true);
    expect(
      isSessionTranscriptMissingError(
        new Error("session kind 'agy --flag --model synthetic-a' is not supported"),
      ),
    ).toBe(true);
    expect(
      isSessionTranscriptMissingError(
        new Error("session kind '/usr/local/bin/claude --flag' is not supported"),
      ),
    ).toBe(true);
    expect(
      isSessionTranscriptMissingError(
        new Error('session kind "codex --flag --model synthetic-c" is not supported'),
      ),
    ).toBe(true);
    expect(isSessionTranscriptMissingError(new Error('daemon timeout: session stream unavailable'))).toBe(false);

    // 5. Worker with parameterized kind error falls back to live terminal hcRead when live, and still surfaces error when offline
    const workerSel = resolveThreadAgentSelection({
      task: baseTask,
      sourceTaskId: 'task-1',
      workerTerm: {
        address: 'host-a/t1',
        state: 'live',
        cwd: '/srv/orbit',
        argv: ['agy'],
        labels: { task: 'task-1' },
        status: { state: 'working', app: 'agy' },
        created_ms: 1000,
      },
      terminals: [],
      lang: 'en',
      machine: 'host-a',
      selectedAgentKey: '',
    });
    const flaggedKindBridge = {
      pmProjectQuery: vi.fn(async () => {
        throw new Error("session kind 'agy --flag --model synthetic-a' is not supported");
      }),
      hcRead: vi.fn(async () => ({
        text: 'Live terminal stream while worker kind includes flags',
        how: 'screen',
        complete: true,
        why: null,
      })),
    };
    const flaggedLiveFallback = await loadThreadAgentSession(flaggedKindBridge, workerSel, {
      machine: 'host-a',
    });
    expect(flaggedLiveFallback.source).toBe('terminal-fallback');
    expect(flaggedKindBridge.hcRead).toHaveBeenCalledWith('host-a/t1', 120);

    await expect(
      loadThreadAgentSession(
        flaggedKindBridge,
        { ...workerSel, terminalAddress: '', isLive: false },
        { machine: 'host-a' },
      ),
    ).rejects.toThrow("session kind 'agy --flag --model synthetic-a' is not supported");
  });

  it('renders hcRead live fallback and helper terminal output in plain monospace <pre> without Markdown parsing, while keeping structured transcripts on Markdown', async () => {
    expect(isTerminalSessionSource('terminal-fallback')).toBe(true);
    expect(isTerminalSessionSource('terminal')).toBe(true);
    expect(isTerminalSessionSource('transcript')).toBe(false);
    expect(isTerminalSessionSource('helper-record')).toBe(false);

    const rawTerminalOutput = [
      '● Read(~/.herdr/worktrees/project-a/feat-demo/server/internal/acp/protocol.go)',
      '● Read(~/.herdr/worktrees/project-a/feat-demo/server/internal/acp/conn.go)',
      '● Check foo_bar_baz and *star_marker* and # raw_heading',
    ].join('\n');
    const helperTerminalOutput = [
      '● Read(~/.herdr/worktrees/project-a/helper/check.ts)',
      '● Read(~/.herdr/worktrees/project-a/helper/run.ts) foo_bar',
    ].join('\n');

    const taskLiveFallback = makeTask({
      id: 'task-hcread-pre',
      sourceId: 'task-hcread-pre',
      pm: 'pm-orbit',
      pane: 'hc:w9',
      worker: { kind: 'agy', model: 'default' },
      helpers: [
        {
          name: 'helper-pre',
          terminal: 't9',
          status: 'running',
          kind: 'agy',
          prompt: 'Inspect files',
        },
      ],
    });
    const taskTranscript = makeTask({
      id: 'task-transcript-md',
      sourceId: 'task-transcript-md',
      pm: 'pm-orbit',
      pane: 'hc:w10',
      worker: { kind: 'claude', model: 'sonnet' },
    });
    const pm = makePm();
    const statePayload: PmStatePayload = {
      pms: [pm],
      tasks: [taskLiveFallback, taskTranscript],
      events: [],
      home: '/tmp/dudu',
      lang: 'en',
    };
    const terms: HcTerminal[] = [
      makeWorkerTerminal({ address: 'w9', labels: { task: 'task-hcread-pre' } }),
      {
        address: 't9',
        name: 'helper-pre',
        labels: { helper: 'helper-pre', 'helper.of': 'task-hcread-pre' },
        argv: ['agy'],
        cwd: '/tmp/orbit',
        state: 'live',
        status: { state: 'working', app: 'agy' },
        created_ms: 1700000001000,
      },
    ];

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(statePayload);
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: terms, machines: [] });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'session' && args[0] === 'task-hcread-pre') {
        throw new Error('no session found for task task-hcread-pre');
      }
      if (sub === 'session' && args[0] === 'task-transcript-md') {
        return {
          items: [
            { type: 'text', text: 'Structured ~~strikethrough~~ and _italic_ and **bold**', at: '2026-04-17T08:00:00Z' },
          ],
          from: 0,
          earlier: false,
        };
      }
      return { files: [] };
    });
    vi.spyOn(tauriBridge, 'hcRead').mockImplementation(async (addr) => ({
      text: addr === 't9' ? helperTerminalOutput : rawTerminalOutput,
      complete: true,
      how: 'screen',
      why: null,
    }));

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab('task-hcread-pre', '#675 Fallback Pre')} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // 1. Live hcRead fallback renders in plain <pre> with zero <del>/<em>/<strong>/<h1> tags
    const stream = container.querySelector('[data-testid="thread-session-scroll"]') as HTMLElement;
    const pre = stream.querySelector('[data-testid="desktop-thread-terminal-pre"]') as HTMLElement;
    expect(pre).toBeTruthy();
    expect(pre.tagName).toBe('PRE');
    expect(pre.style.whiteSpace).toBe('pre-wrap');
    expect(pre.style.overflowWrap).toBe('anywhere');
    expect(pre.textContent).toBe(rawTerminalOutput);
    expect(stream.querySelectorAll('del')).toHaveLength(0);
    expect(stream.querySelectorAll('em')).toHaveLength(0);
    expect(stream.querySelectorAll('strong')).toHaveLength(0);
    expect(stream.querySelectorAll('h1')).toHaveLength(0);

    // 2. Switching to Helper hcRead also renders in plain <pre> with zero <del>/<em> tags
    const agentButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-testid="desktop-thread-agents"] button'),
    );
    expect(agentButtons).toHaveLength(2);
    await act(async () => {
      agentButtons[1].click();
    });
    await flushMicrotasks();

    const helperPre = stream.querySelector('[data-testid="desktop-thread-terminal-pre"]') as HTMLElement;
    expect(helperPre).toBeTruthy();
    expect(helperPre.tagName).toBe('PRE');
    expect(helperPre.textContent).toBe(helperTerminalOutput);
    expect(stream.querySelectorAll('del')).toHaveLength(0);
    expect(stream.querySelectorAll('em')).toHaveLength(0);

    // 3. Real structured transcript still renders via Markdown
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab('task-transcript-md', '#676 Transcript MD')} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const mdStream = container.querySelector('[data-testid="thread-session-scroll"]') as HTMLElement;
    expect(mdStream.querySelector('[data-testid="desktop-thread-terminal-pre"]')).toBeNull();
    expect(mdStream.querySelector('del')?.textContent).toBe('strikethrough');
    expect(mdStream.querySelector('em')?.textContent).toBe('italic');
    expect(mdStream.querySelector('strong')?.textContent).toBe('bold');
  });

  it('skips session query and shows friendly not-dispatched empty state for proposed tasks (including PM-parked & rolled-back) while preserving real errors on dispatched tasks', async () => {
    // 1. Unit checks: proposed without pane OR parked on PM's own pane -> supportsThreadConversation=false & skipSessionQuery=true
    const proposedNoPane: TaskRecord = {
      id: 'prop-183',
      sourceId: 'prop-183',
      number: 183,
      pm: 'pm-orbit',
      title: 'Planned dashboard task',
      status: 'proposed',
      pane: '',
      updated: '2026-12-07 08:50:00',
    };
    const proposedOnPmPane: TaskRecord = {
      ...proposedNoPane,
      id: 'prop-184',
      sourceId: 'prop-184',
      number: 184,
      pane: 'hc:pm-1',
    };
    const pmTerm: HcTerminal = {
      address: 'pm-1',
      name: 'pm-orbit',
      labels: { pm: 'orbit' },
      argv: ['claude'],
      cwd: '/tmp/orbit',
      state: 'live',
      status: { state: 'idle', app: 'claude' },
      created_ms: 1700000000000,
    };

    expect(supportsThreadConversation(proposedNoPane, null, { pmPane: 'hc:pm-1', terminals: [pmTerm] })).toBe(false);
    expect(supportsThreadConversation(proposedOnPmPane, null, { pmPane: 'hc:pm-1', terminals: [pmTerm] })).toBe(false);

    const noPaneSel = resolveThreadAgentSelection({
      task: proposedNoPane,
      sourceTaskId: 'prop-183',
      workerTerm: null,
      terminals: [pmTerm],
      pmPane: 'hc:pm-1',
      lang: 'zh',
      selectedAgentKey: '',
    });
    expect(noPaneSel.isProposedWithoutPane).toBe(true);
    expect(noPaneSel.skipSessionQuery).toBe(true);

    const pmParkedSel = resolveThreadAgentSelection({
      task: proposedOnPmPane,
      sourceTaskId: 'prop-184',
      workerTerm: null,
      terminals: [pmTerm],
      pmPane: 'hc:pm-1',
      lang: 'zh',
      selectedAgentKey: '',
    });
    expect(pmParkedSel.isProposedWithoutPane).toBe(true);
    expect(pmParkedSel.skipSessionQuery).toBe(true);

    const noopBridge = {
      pmProjectQuery: vi.fn(async () => {
        throw new Error('should not be called');
      }),
      hcRead: vi.fn(),
    };
    const skippedRes = await loadThreadAgentSession(noopBridge, pmParkedSel);
    expect(noopBridge.pmProjectQuery).not.toHaveBeenCalled();
    expect(skippedRes.items).toEqual([]);
    expect(skippedRes.emptyReason).toBe('not-dispatched');

    // 2. Unit check: previously dispatched task rolled back to `proposed` without pane queries session,
    //    converts `no unambiguous <kind> session found` / `no session found` into friendly empty state,
    //    preserves real transcript when present, and still surfaces genuine transport/daemon errors.
    const rolledBackProposed: TaskRecord = {
      ...proposedNoPane,
      id: 'prop-rollback',
      sourceId: 'prop-rollback',
      number: 185,
      engine: { kind: 'agy', model: 'default' },
    };
    const rollbackSel = resolveThreadAgentSelection({
      task: rolledBackProposed,
      sourceTaskId: 'prop-rollback',
      workerTerm: null,
      terminals: [pmTerm],
      pmPane: 'hc:pm-1',
      lang: 'zh',
      selectedAgentKey: '',
    });
    expect(rollbackSel.isProposedWithoutPane).toBe(true);
    expect(rollbackSel.skipSessionQuery).toBe(false);

    const missingBridge = {
      pmProjectQuery: vi.fn(async () => {
        throw new Error('no unambiguous agy session found for task prop-rollback');
      }),
      hcRead: vi.fn(),
    };
    const rollbackEmpty = await loadThreadAgentSession(missingBridge, rollbackSel);
    expect(missingBridge.pmProjectQuery).toHaveBeenCalledTimes(1);
    expect(rollbackEmpty.items).toEqual([]);
    expect(rollbackEmpty.emptyReason).toBe('not-dispatched');

    const daemonErrBridge = {
      pmProjectQuery: vi.fn(async () => {
        throw new Error('daemon timeout: session stream unavailable');
      }),
      hcRead: vi.fn(),
    };
    await expect(loadThreadAgentSession(daemonErrBridge, rollbackSel)).rejects.toThrow(
      'daemon timeout: session stream unavailable',
    );

    // 3. Desktop ThreadDetailTab UI:
    //    - PM-parked proposed task (#184) defaults to Log, and clicking Conversation shows friendly empty state
    //      without calling pmProjectQuery('session', ...) or rendering error/retry card.
    //    - Rolled-back proposed task (#185) handles `no unambiguous agy session found` smoothly as empty state.
    //    - Dispatched task (#186, status='review', no live terminal) STILL renders error card + Retry button.
    const dispatchedFailedTask = makeTask({
      id: 'task-real-err',
      sourceId: 'task-real-err',
      number: 186,
      pm: 'pm-orbit',
      title: 'Dispatched task with missing transcript',
      status: 'review',
      pane: '',
      worker: { kind: 'agy', model: 'default' },
    });

    const statePayload: PmStatePayload = {
      home: '/tmp/dudu-test',
      pms: [makePm({ pane: 'hc:pm-1' })],
      tasks: [proposedOnPmPane, rolledBackProposed, dispatchedFailedTask],
      events: [],
      lang: 'zh',
    };

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(statePayload);
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [pmTerm], machines: [] });
    const querySpy = vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'session') {
        throw new Error(`no unambiguous agy session found for task ${args[0]}`);
      }
      if (sub === 'log') {
        return { entries: [], earlier: 0 };
      }
      return { files: [] };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    // 3a. Open PM-parked proposed task #184 -> defaults to Log, then click Conversation tab
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab('prop-184', '#184 Planned dashboard task')} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const logTab = container.querySelector('[data-testid="thread-subtab-log"]') as HTMLButtonElement;
    const convTab = container.querySelector('[data-testid="thread-subtab-session"]') as HTMLButtonElement;
    expect(logTab.getAttribute('aria-selected')).toBe('true');
    expect(convTab.getAttribute('aria-selected')).toBe('false');

    await act(async () => {
      convTab.click();
    });
    await flushMicrotasks();

    expect(
      querySpy.mock.calls.filter(([sub, args]) => sub === 'session' && args?.[0] === 'prop-184'),
    ).toHaveLength(0);
    expect(container.querySelector('[data-testid="thread-session-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="thread-session-retry"]')).toBeNull();
    const emptyEl = container.querySelector('[data-testid="thread-session-proposed-empty"]') as HTMLElement;
    expect(emptyEl).toBeTruthy();
    expect(emptyEl.textContent).toBe(proposedSessionEmptyText('zh'));
    expect(container.textContent).not.toContain('会话转写读取失败');

    // 3b. Open rolled-back proposed task #185 with explicit subView='session' -> friendly empty, no error card
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab
            tab={{
              ...makeTab('prop-rollback', '#185 Rolled back proposed'),
              payload: { taskId: 'prop-rollback', subView: 'session' },
            }}
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    expect(
      querySpy.mock.calls.filter(([sub, args]) => sub === 'session' && args?.[0] === 'prop-rollback'),
    ).toHaveLength(1);
    expect(container.querySelector('[data-testid="thread-session-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="thread-session-proposed-empty"]')?.textContent).toBe(
      proposedSessionEmptyText('zh'),
    );

    // 3c. Open real dispatched task #186 -> real error card + Retry button MUST still appear
    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab('task-real-err', '#186 Dispatched task')} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const errCard = container.querySelector('[data-testid="thread-session-error"]') as HTMLElement;
    expect(errCard).toBeTruthy();
    expect(errCard.textContent).toContain('会话转写读取失败');
    expect(errCard.textContent).toContain('no unambiguous agy session found for task task-real-err');
    expect(container.querySelector('[data-testid="thread-session-retry"]')).toBeTruthy();
  });

  it('hydrates blocked QuestionCard options, notes, and recommendation from project events when pm state omits task.options', async () => {
    const blockedTaskWithoutStateOptions = makeTask({
      id: 't-894',
      sourceId: 't-894',
      number: 894,
      status: 'blocked',
      title: '确认构建仓库与范围',
      latest: 'status=blocked; 规格文档与当前构建基线存在冲突。请确认本轮的仓库与范围：',
      // Intentionally omit `options`, `option_notes`, `recommended` to match `pm state --json`
      options: undefined,
      option_notes: undefined,
      recommended: undefined,
      log: [],
    });

    mockBaseState({
      lang: 'zh',
      tasks: [blockedTaskWithoutStateOptions],
      terminals: [makeWorkerTerminal({ address: 'w894', labels: { task: 't-894' } })],
    });

    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args) => {
      if (sub === 'events' && args?.[0] === 'orbit') {
        return {
          events: [
            {
              type: 'thread',
              at: '2026-12-12 23:00:44',
              task: 't-894',
              status: 'blocked',
              by: 'hc:w894',
              text: 'status=blocked; Worker reported conflict without options.',
            },
            {
              type: 'thread',
              at: '2026-12-12 23:01:00',
              task: 't-894',
              status: 'blocked',
              by: 'hc:p1',
              text: 'status=blocked; 规格文档与当前构建基线存在冲突。请确认本轮的仓库与范围：',
              options: [
                '方案一：切回隔离仓库仅做本机桌面端',
                '方案二：保留当前分支仅做本机桌面端',
                '方案三：保留当前分支含跨机与移动端',
              ],
              option_notes: ['严格隔离隐私边界', '可直接验证当前桌面包', '覆盖最全但改动面最大'],
              recommended: true,
            },
          ],
          from: 0,
          offset: 1200,
          earlier: false,
        };
      }
      if (sub === 'session') {
        return { items: [], from: 0, earlier: false };
      }
      return { files: [] };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab('t-894', '#894 确认构建仓库与范围')} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const optA = container.querySelector('[data-testid="question-opt-A"]') as HTMLButtonElement;
    const optB = container.querySelector('[data-testid="question-opt-B"]') as HTMLButtonElement;
    const optC = container.querySelector('[data-testid="question-opt-C"]') as HTMLButtonElement;
    expect(optA).toBeTruthy();
    expect(optB).toBeTruthy();
    expect(optC).toBeTruthy();
    expect(optA.textContent).toContain('方案一：切回隔离仓库仅做本机桌面端');
    expect(optA.textContent).toContain('严格隔离隐私边界');
    expect(optA.textContent).toContain('推荐');
    expect(optC.textContent).toContain('覆盖最全但改动面最大');
    expect(container.querySelector('[data-testid="question-context"]')?.textContent).toContain('规格文档与当前构建基线存在冲突');
    expect(container.querySelector('[data-testid="question-prompt"]')?.textContent).toContain('请确认本轮的仓库与范围：');
  });
});
