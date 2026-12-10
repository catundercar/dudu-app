import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, LedgerEvent, PmRecord, PmStatePayload, TaskRecord } from '../../../bridge/types';
import { clearDraft, type QuoteItem } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import {
  buildMultiQuoteOutgoingMessage,
  clearLocalImageCache,
  clearQuoteReplies,
  clearRepoFilesCache,
  computeDesktopPopoverPosition,
  hydratePendingQuotes,
  INLINE_REMARK_SCROLL_CLOSE_PX,
  inlineRemarkAnchorKey,
  isImeComposingKeyEvent,
  parseAnnotatedQuoteMessage,
  ProjectConversationView,
  removePendingQuote,
  resolveInlineRemarkKeyAction,
  saveQuoteReplies,
  shouldCloseInlineRemarkOnScroll,
  updatePendingQuoteReply,
  upsertPendingQuotes,
} from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const STABLE_EMPTY_REMOTE: Record<string, PmStatePayload> = {};

function setNativeTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function createMockPm(): PmRecord {
  return {
    name: 'pm-orbit',
    slug: 'orbit',
    project: 'orbit',
    repo: '/Users/user/repos/orbit',
    pane: 'hc:t4',
    terminal: 't4',
    status: 'idle',
    kind: 'claude',
    model: 'claude-opus-4-6',
    context_tokens: 48_000,
    compact_tokens: 200_000,
    waiting: 0,
  };
}

function createMockTasks(): TaskRecord[] {
  return [
    {
      id: 'ui-polish',
      number: 15,
      pm: 'pm-orbit',
      title: 'Conversation stream polish',
      status: 'in_progress',
      latest: 'status=in_progress; Implementing Claude multi-quote remark stack',
    },
  ];
}

function createMockEvents(): LedgerEvent[] {
  return [
    {
      at: '2026-11-28 09:00:00',
      seq: 1,
      type: 'user',
      text: 'Can we review the two paragraphs below?',
      msg_id: 'u-init-1',
    },
    {
      at: '2026-11-28 09:01:00',
      seq: 2,
      type: 'pm',
      by: 'hc:t4',
      text: [
        'First paragraph outlines the architecture for floating inline quote remarks.',
        '',
        'Second paragraph describes IME-safe keyboard shortcuts and bottom composer chip stack.',
      ].join('\n'),
    },
  ];
}

describe('Claude-Style 3-Step Multi-Quote Remark Stack', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    try {
      localStorage?.clear?.();
    } catch {
      /* ignore */
    }
    clearDraft('pm:pm-orbit');
    clearQuoteReplies('pm:pm-orbit');
    clearLocalImageCache();
    clearRepoFilesCache();
    vi.restoreAllMocks();
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(STABLE_EMPTY_REMOTE);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
  });

  it('verifies pure inline remark & multi-quote stack helpers (key actions, positioning, queue ops, wire serialization & parsing)', () => {
    const q1: QuoteItem = {
      id: 'pm-2#p0',
      sourceEventKey: 'pm-2',
      author: 'PM',
      time: '09:01',
      preview: 'First paragraph excerpt',
      fullText: 'First paragraph excerpt',
      scope: 'selection',
      scopeLabel: '片段',
      range: { start: 0, end: 23, paragraph: 0 },
    };
    const q2: QuoteItem = {
      id: 'pm-2#p1',
      sourceEventKey: 'pm-2',
      author: 'PM',
      time: '09:01',
      preview: 'Second paragraph excerpt',
      fullText: 'Second paragraph excerpt',
      scope: 'paragraph',
      scopeLabel: '第 2 段',
      range: { paragraph: 1 },
    };

    expect(inlineRemarkAnchorKey(q2)).toBe('pm-2#p1');
    expect(
      inlineRemarkAnchorKey({
        ...q1,
        id: 'pm-2#full',
        scope: 'message',
        scopeLabel: '整条',
        range: undefined,
      }),
    ).toBe('pm-2');

    // IME composing guard
    expect(isImeComposingKeyEvent({ isComposing: true, key: 'Enter' }, false)).toBe(true);
    expect(isImeComposingKeyEvent({ keyCode: 229, key: 'Enter' }, false)).toBe(true);
    expect(isImeComposingKeyEvent({ key: 'Process' }, false)).toBe(true);
    expect(isImeComposingKeyEvent({ key: 'Enter' }, true)).toBe(true);
    expect(isImeComposingKeyEvent({ key: 'Enter' }, false)).toBe(false);

    // Desktop key actions: Enter ALWAYS queues (with or without reply), Shift+Enter newline, Esc closes, IME ignored
    expect(
      resolveInlineRemarkKeyAction(
        { key: 'Enter' },
        { variant: 'desktop', enabled: true, composing: false },
      ),
    ).toBe('queue');
    expect(
      resolveInlineRemarkKeyAction(
        { key: 'Enter', shiftKey: true },
        { variant: 'desktop', enabled: true, composing: false },
      ),
    ).toBe('newline');
    expect(
      resolveInlineRemarkKeyAction(
        { key: 'Enter' },
        { variant: 'desktop', enabled: true, composing: true },
      ),
    ).toBe('ignore');
    expect(
      resolveInlineRemarkKeyAction(
        { key: 'Escape' },
        { variant: 'desktop', enabled: true, composing: false },
      ),
    ).toBe('close');

    // Mobile key actions: plain Enter inserts newline, Cmd/Ctrl+Enter queues
    expect(
      resolveInlineRemarkKeyAction(
        { key: 'Enter' },
        { variant: 'mobile', enabled: true, composing: false },
      ),
    ).toBe('newline');
    expect(
      resolveInlineRemarkKeyAction(
        { key: 'Enter', metaKey: true },
        { variant: 'mobile', enabled: true, composing: false },
      ),
    ).toBe('queue');

    // Scroll close threshold
    const s1 = shouldCloseInlineRemarkOnScroll(0, 40);
    expect(s1).toEqual({ accum: 40, close: false });
    const s2 = shouldCloseInlineRemarkOnScroll(s1.accum, INLINE_REMARK_SCROLL_CLOSE_PX);
    expect(s2.close).toBe(true);

    // Desktop positioning: selection aligns start, margin button aligns end, flips below near top
    const selAbove = computeDesktopPopoverPosition(
      { top: 420, bottom: 444, left: 260, right: 480, width: 220, height: 24, align: 'start' },
      { width: 1200, height: 800 },
    );
    expect(selAbove.placement).toBe('above');
    expect(selAbove.left).toBe(252);
    expect(selAbove.top).toBeLessThan(420);

    const below = computeDesktopPopoverPosition(
      { top: 40, bottom: 64, left: 60, right: 82, width: 22, height: 24 },
      { width: 1200, height: 800 },
    );
    expect(below.placement).toBe('below');
    expect(below.left).toBe(12);
    expect(below.top).toBeGreaterThanOrEqual(64);

    // Queue operations: upsert dedupes & updates reply, edit updates, remove deletes, persistence round-trips
    let stack = upsertPendingQuotes([], [{ quote: q1, reply: 'First note' }]);
    stack = upsertPendingQuotes(stack, [{ quote: q2, reply: '' }]);
    expect(stack).toHaveLength(2);
    expect(stack[0].reply).toBe('First note');
    expect(stack[1].reply).toBe('');

    stack = upsertPendingQuotes(stack, [{ quote: q1, reply: 'Updated first note' }]);
    expect(stack).toHaveLength(2);
    expect(stack[0].reply).toBe('Updated first note');

    stack = updatePendingQuoteReply(stack, q2.id, 'Added note on second');
    expect(stack[1].reply).toBe('Added note on second');

    saveQuoteReplies('pm:pm-orbit', stack);
    const hydrated = hydratePendingQuotes([q1, q2], 'pm:pm-orbit');
    expect(hydrated.map((e) => e.reply)).toEqual(['Updated first note', 'Added note on second']);

    // Multi-quote serialization & parsing round-trip (with overall prose)
    const wire = buildMultiQuoteOutgoingMessage(
      'Overall wrap-up comment',
      stack,
      ['/tmp/spec.png'],
      { lang: 'zh' },
    );
    expect(wire).toContain('> [↩ PM · 09:01 · excerpt](quote:pm-2');
    expect(wire).toContain('Updated first note');
    expect(wire).toContain('Added note on second');
    expect(wire).toContain('---\n\nOverall wrap-up comment');
    expect(wire.endsWith('/tmp/spec.png')).toBe(true);

    const parsed = parseAnnotatedQuoteMessage(wire);
    expect(parsed.isAnnotated).toBe(true);
    expect(parsed.segments).toHaveLength(2);
    expect(parsed.segments[0].quote.fullText).toBe('First paragraph excerpt');
    expect(parsed.segments[0].reply).toBe('Updated first note');
    expect(parsed.segments[1].quote.fullText).toBe('Second paragraph excerpt');
    expect(parsed.segments[1].reply).toBe('Added note on second');
    expect(parsed.overallText).toBe('Overall wrap-up comment');

    // Single annotated quote without overall prose stays canonical (not split by divider)
    const singleWire = buildMultiQuoteOutgoingMessage('', [{ quote: q1, reply: 'Only reply' }]);
    expect(singleWire).not.toContain('---');
    expect(singleWire).toContain('Only reply');
    expect(parseAnnotatedQuoteMessage(singleWire)).toMatchObject({
      isAnnotated: true, overallText: '', segments: [{ reply: 'Only reply' }],
    });

    // Removing single entry works cleanly
    const afterRemove = removePendingQuote(stack, q1.id);
    expect(afterRemove).toHaveLength(1);
    expect(afterRemove[0].quote.id).toBe(q2.id);
  });

  async function mountDesktopConversation() {
    const mockState: PmStatePayload = {
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [createMockPm()],
      tasks: createMockTasks(),
      events: createMockEvents(),
    };
    const mockTerminals: HcTerminal[] = [
      {
        address: 't4',
        cwd: '/Users/user/repos/orbit',
        state: 'live',
        created_ms: Date.now() - 60_000,
        labels: { pm: 'orbit' },
        argv: ['claude'],
        status: { state: 'idle', app: 'claude' },
      },
    ];

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(mockState);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: mockTerminals,
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') {
        return {
          events: createMockEvents(),
          from: 0,
          offset: 2,
          earlier: false,
        };
      }
      return { files: [] };
    });
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: '{}',
      stderr: '',
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <ProjectConversationView />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    return { pmExecSpy };
  }

  it('keeps the paragraph quote button inside the hover target and clickable across the gutter', async () => {
    await mountDesktopConversation();
    const block = container.querySelector<HTMLElement>('[data-para-anchor]')!;
    const paragraph = block.querySelector('p')!;
    const button = block.querySelector('button')!;
    expect(getComputedStyle(block).position).toBe('relative');
    expect(getComputedStyle(button).position).toBe('absolute');
    expect(parseFloat(getComputedStyle(button).right)).toBeGreaterThanOrEqual(0);
    expect(getComputedStyle(button).pointerEvents).toBe('none');

    // The reserved space belongs to the block. Follow text -> padding -> button.
    for (const [from, to] of [[document.body, paragraph], [paragraph, block], [block, button]]) {
      await act(async () => {
        from.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: to }));
        to.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: from }));
      });
      expect(getComputedStyle(button).pointerEvents).toBe('auto');
    }
    await act(async () => button.click());
    expect(container.querySelector('[data-testid="inline-remark-popover"]')?.textContent)
      .toContain(paragraph.textContent);
  });

  it('executes full desktop 3-step Claude flow: Quote -> floating remark Enter queues into With reply chip stack (no direct send) -> in-place edit -> multi-quote unified send', async () => {
    const { pmExecSpy } = await mountDesktopConversation();

    const bottomInput = container.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
    expect(bottomInput).toBeTruthy();

    // 1. Click paragraph 1 quote button -> opens lightweight floating remark popover
    const paraBtn0 = container.querySelector('[data-testid="para-quote-btn-0"]') as HTMLButtonElement;
    expect(paraBtn0).toBeTruthy();
    await act(async () => {
      paraBtn0.click();
    });

    const popover1 = container.querySelector('[data-testid="inline-remark-popover"]') as HTMLElement;
    expect(popover1).toBeTruthy();
    expect(popover1.dataset.variant).toBe('desktop');
    expect(popover1.textContent).toContain('First paragraph outlines the architecture');

    const remarkInput1 = popover1.querySelector('[data-testid="inline-remark-input"]') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(remarkInput1);

    // Type remark and verify IME composing Enter does NOT queue or send
    await act(async () => {
      setNativeTextareaValue(remarkInput1, '第一处需要拆成两个模块');
      remarkInput1.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      remarkInput1.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(pmExecSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="inline-remark-popover"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="composer-quotes-tray"]')).toBeNull();

    // End composition -> plain Enter queues into bottom "With reply" stack WITHOUT sending to PM!
    await act(async () => {
      remarkInput1.dispatchEvent(new Event('compositionend', { bubbles: true }));
      remarkInput1.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });

    expect(pmExecSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="inline-remark-popover"]')).toBeNull();
    expect(document.activeElement).toBe(bottomInput);

    const tray1 = container.querySelector('[data-testid="composer-quotes-tray"]') as HTMLElement;
    expect(tray1).toBeTruthy();
    let chips = Array.from(tray1.querySelectorAll('[data-testid="composer-quote-chip"]')) as HTMLElement[];
    expect(chips).toHaveLength(1);
    expect(chips[0].dataset.hasReply).toBe('true');
    expect(chips[0].textContent).toContain('First paragraph outlines the architecture');
    expect(chips[0].querySelector('[data-testid="quote-chip-with-reply"]')?.textContent).toBe('已备注');

    // 2. Annotate paragraph 2 WITHOUT typing a remark -> Enter queues chip #2 without "已备注" badge
    const paraBtn1 = container.querySelector('[data-testid="para-quote-btn-1"]') as HTMLButtonElement;
    await act(async () => {
      paraBtn1.click();
    });
    const popover2 = container.querySelector('[data-testid="inline-remark-popover"]') as HTMLElement;
    const remarkInput2 = popover2.querySelector('[data-testid="inline-remark-input"]') as HTMLTextAreaElement;
    await act(async () => {
      remarkInput2.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(pmExecSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="inline-remark-popover"]')).toBeNull();

    chips = Array.from(container.querySelectorAll('[data-testid="composer-quote-chip"]')) as HTMLElement[];
    expect(chips).toHaveLength(2);
    expect(chips[1].dataset.hasReply).toBe('false');
    expect(chips[1].querySelector('[data-testid="quote-chip-with-reply"]')).toBeNull();

    // 3. Click chip #2 to edit its reply in place -> add a remark and press Enter -> badge appears!
    const editTrigger2 = chips[1].querySelector('[data-testid="quote-chip-edit-trigger"]') as HTMLButtonElement;
    await act(async () => {
      editTrigger2.click();
    });
    const inlineEditInput = chips[1].querySelector('[data-testid="quote-chip-edit-input"]') as HTMLTextAreaElement;
    expect(inlineEditInput).toBeTruthy();
    await act(async () => {
      setNativeTextareaValue(inlineEditInput, '第二处保留 IME 防护');
      inlineEditInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(chips[1].querySelector('[data-testid="quote-chip-inline-editor"]')).toBeNull();
    expect(chips[1].dataset.hasReply).toBe('true');
    expect(chips[1].querySelector('[data-testid="quote-chip-with-reply"]')?.textContent).toBe('已备注');

    // 4. Click chip #1, edit text, then press Escape -> reverts cleanly to original remark
    const editTrigger1 = chips[0].querySelector('[data-testid="quote-chip-edit-trigger"]') as HTMLButtonElement;
    await act(async () => {
      editTrigger1.click();
    });
    const editInput1 = chips[0].querySelector('[data-testid="quote-chip-edit-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeTextareaValue(editInput1, '误改内容');
      editInput1.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(chips[0].querySelector('[data-testid="quote-chip-inline-editor"]')).toBeNull();

    // 5. Add whole-message quote as 3rd chip, then remove it with `×` -> leaves first 2 chips intact
    const wholeQuoteBtn = container.querySelector('[data-testid^="quote-message-btn-"]') as HTMLButtonElement;
    await act(async () => {
      wholeQuoteBtn.click();
    });
    const confirmBtn3 = container.querySelector('[data-testid="inline-remark-confirm"]') as HTMLButtonElement;
    await act(async () => {
      confirmBtn3.click();
    });
    chips = Array.from(container.querySelectorAll('[data-testid="composer-quote-chip"]')) as HTMLElement[];
    expect(chips).toHaveLength(3);

    const removeBtn3 = chips[2].querySelector('[data-testid="quote-chip-remove-btn"]') as HTMLButtonElement;
    await act(async () => {
      removeBtn3.click();
    });
    chips = Array.from(container.querySelectorAll('[data-testid="composer-quote-chip"]')) as HTMLElement[];
    expect(chips).toHaveLength(2);

    // 6. Send ONCE from bottom composer with bottom input left EMPTY -> sends both annotated quotes together!
    const sendBtn = container.querySelector('[data-testid="composer-send-btn"]') as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
    await act(async () => {
      sendBtn.click();
      await Promise.resolve();
    });

    expect(pmExecSpy).toHaveBeenCalledTimes(1);
    const sentArgs = pmExecSpy.mock.calls[0][0];
    const textArg = sentArgs.find((a) => a.startsWith('--text=')) || '';
    expect(textArg).toContain('First paragraph outlines the architecture');
    expect(textArg).toContain('第一处需要拆成两个模块');
    expect(textArg).not.toContain('误改内容');
    expect(textArg).toContain('Second paragraph describes IME-safe keyboard shortcuts');
    expect(textArg).toContain('第二处保留 IME 防护');
    expect(container.querySelector('[data-testid="composer-quotes-tray"]')).toBeNull();

    // Sent optimistic bubble renders paired quote+reply segments cleanly
    const segments = container.querySelectorAll('[data-testid="desktop-annotated-quote-segment"]');
    expect(segments.length).toBe(2);

    // 7. Verify Esc closes floating popover without adding to stack
    await act(async () => {
      wholeQuoteBtn.click();
    });
    expect(container.querySelector('[data-testid="inline-remark-popover"]')).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="inline-remark-popover"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-quotes-tray"]')).toBeNull();
  });

  it('triggers Step 1 FloatingQuoteToolbar on desktop text selection -> Step 2 popover -> Step 3 English "With reply" chip stack', async () => {
    const mockState: PmStatePayload = {
      home: '/tmp/dudu-test',
      lang: 'en',
      pms: [createMockPm()],
      tasks: createMockTasks(),
      events: createMockEvents(),
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(mockState);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') {
        return { events: createMockEvents(), from: 0, offset: 2, earlier: false };
      }
      return { files: [] };
    });
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: '{}',
      stderr: '',
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <ProjectConversationView />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const msgEl = container.querySelector('[data-event-key][data-quote-author="PM"]') as HTMLElement;
    expect(msgEl).toBeTruthy();
    const paraEl = msgEl.querySelector('p') as HTMLElement;
    const textNode = paraEl.firstChild!;

    // Provide non-zero bounding rects for scroll container and selection range
    const scrollViewport = msgEl.closest('div[style*="overflow-y"]') as HTMLElement | null;
    if (scrollViewport) {
      vi.spyOn(scrollViewport, 'getBoundingClientRect').mockReturnValue({
        top: 0,
        bottom: 800,
        left: 0,
        right: 1000,
        width: 1000,
        height: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
    }

    let collapsed = false;
    vi.spyOn(window, 'getSelection').mockImplementation(
      () =>
        ({
          isCollapsed: collapsed,
          rangeCount: collapsed ? 0 : 1,
          anchorNode: collapsed ? null : textNode,
          focusNode: collapsed ? null : textNode,
          toString: () => (collapsed ? '' : 'architecture for floating inline quote'),
          getRangeAt: () => ({
            getBoundingClientRect: () => ({
              top: 240,
              bottom: 262,
              left: 180,
              right: 420,
              width: 240,
              height: 22,
              x: 180,
              y: 240,
              toJSON: () => ({}),
            }),
          }),
          removeAllRanges: () => {
            collapsed = true;
          },
        }) as unknown as Selection,
    );

    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    try {
      await act(async () => {
        document.dispatchEvent(new Event('selectionchange'));
      });
    } finally {
      rafSpy.mockRestore();
    }

    const floatBtn = container.querySelector('[data-testid="floating-quote-btn"]') as HTMLButtonElement;
    expect(floatBtn).toBeTruthy();
    expect(floatBtn.textContent).toContain('Quote');

    await act(async () => {
      floatBtn.click();
    });

    // Step 2 popover opens and Step 1 toolbar hides
    expect(container.querySelector('[data-testid="floating-quote-btn"]')).toBeNull();
    const popover = container.querySelector('[data-testid="inline-remark-popover"]') as HTMLElement;
    expect(popover).toBeTruthy();
    expect(popover.textContent).toContain('architecture for floating inline quote');

    const remarkInput = popover.querySelector('[data-testid="inline-remark-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeTextareaValue(remarkInput, 'Keep this decoupled from domain');
      remarkInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });

    // Queued into Step 3 chip stack with English "With reply" badge — no direct send!
    expect(pmExecSpy).not.toHaveBeenCalled();
    const chip = container.querySelector('[data-testid="composer-quote-chip"]') as HTMLElement;
    expect(chip).toBeTruthy();
    expect(chip.textContent).toContain('architecture for floating inline quote');
    expect(chip.querySelector('[data-testid="quote-chip-with-reply"]')?.textContent).toBe('With reply');
  });
});
