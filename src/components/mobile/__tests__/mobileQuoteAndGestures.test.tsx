import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type {
  LedgerEvent,
  PmRecord,
  PmStatePayload,
  TaskRecord,
} from '../../../bridge/types';
import { clearDraft, draftKey } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import {
  clearMobileProjectEventsCache,
  clearMobileWorkbenchCache,
  type ExtendedMobileBridge,
  hasScrollableHorizontalAncestor,
  isSelectableProseTarget,
  LONG_PRESS_DELAY_MS,
  MobileShell,
  resetMobileHostAdapterStore,
  resolveSelectionMessageHolder,
  resolveSheetRelease,
  rubberBand,
  SELECTION_COLLAPSE_GRACE_MS,
  SELECTION_UPDATE_THROTTLE_MS,
  shouldCommitEdgePop,
  VelocityTracker,
} from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const STABLE_EMPTY_REMOTE: Record<string, PmStatePayload> = {};

function createTouchEvent(
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  points: Array<{ clientX: number; clientY: number; identifier?: number }>,
  timeStamp?: number,
): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  const touchList = points.map((p, idx) => ({
    identifier: p.identifier ?? idx,
    clientX: p.clientX,
    clientY: p.clientY,
    pageX: p.clientX,
    pageY: p.clientY,
    screenX: p.clientX,
    screenY: p.clientY,
  }));
  const activeTouches = type === 'touchend' || type === 'touchcancel' ? [] : touchList;
  Object.defineProperty(ev, 'touches', { value: activeTouches, configurable: true });
  Object.defineProperty(ev, 'targetTouches', { value: activeTouches, configurable: true });
  Object.defineProperty(ev, 'changedTouches', { value: touchList, configurable: true });
  if (timeStamp !== undefined) {
    Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  }
  return ev;
}

function setNativeTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function createMockPm(): PmRecord {
  return {
    name: 'pm-project-a',
    slug: 'project-a',
    project: 'project-a',
    repo: '/work/project-a',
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
      id: 'ios-gestures',
      number: 42,
      pm: 'pm-project-a',
      title: 'iOS gestures and quote loop',
      status: 'in_progress',
      branch: 'dev/ios-gestures',
      base: 'main',
      latest: 'status=in_progress; Implementing edge-swipe back',
      log: [
        {
          at: '2026-11-28 09:10:00',
          by: 'worker-1',
          text: 'status=in_progress; Added GPU transforms',
        },
      ],
    },
  ];
}

function createMockEvents(): LedgerEvent[] {
  return [
    {
      at: '2026-11-28 09:00:00',
      seq: 1,
      type: 'user',
      text: 'Please review the mobile gesture plan.',
      msg_id: 'u-msg-1',
    },
    {
      at: '2026-11-28 09:01:00',
      seq: 2,
      type: 'pm',
      by: 'hc:t4',
      text: [
        'First paragraph summarizes interactive edge-swipe back.',
        '',
        'Second paragraph explains right-swipe quick quote and long-press actions.',
        '',
        '```ts',
        'const veryLongCodeLineForHorizontalScrollTesting = true;',
        '```',
      ].join('\n'),
    },
  ];
}

const SAMPLE_DIFF = [
  'diff --git a/src/gestures.ts b/src/gestures.ts',
  '--- a/src/gestures.ts',
  '+++ b/src/gestures.ts',
  '@@ -1,3 +1,4 @@',
  ' export const EDGE_PX = 28;',
  '+export const SWIPE_PX = 44;',
].join('\n');

describe('iOS Mobile Quote Loop & Native Gesture System', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  const extBridge = tauriBridge as unknown as Record<string, unknown>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    vi.stubGlobal('localStorage', window.sessionStorage);
    localStorage.clear();
    resetMobileHostAdapterStore();
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();
    clearDraft(draftKey('pm', createMockPm().name, 'host-a'));
    window.history.replaceState({}, '', '/');
    vi.restoreAllMocks();

    delete extBridge.pairWithGateway;
    delete extBridge.listRemoteHosts;
    delete extBridge.getActiveHostId;
    delete extBridge.setActiveHostId;
    delete extBridge.removeRemoteHost;
    delete extBridge.uploadBrowserFile;
    delete extBridge.getConnectionStatus;
    delete extBridge.onConnectionStatusChange;
    delete extBridge.parseDuduDeepLink;

    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(STABLE_EMPTY_REMOTE);
  });

  afterEach(() => {
    vi.useRealTimers();
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    vi.unstubAllGlobals();
  });

  async function mountPairedConversation(events: LedgerEvent[] = createMockEvents()) {
    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'host-a', name: 'host-a', url: 'https://host-a.example', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(() => 'host-a');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/ledger',
      lang: 'zh',
      pms: [createMockPm()],
      tasks: createMockTasks(),
      events,
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'events') {
        return { events, from: 0, offset: 512, earlier: false };
      }
      if (sub === 'log') {
        return {
          entries: [{ n: 1, at: '2026-11-28 09:10:00', by: 'worker-1', text: 'Added GPU transforms' }],
          earlier: 0,
          total: 1,
        };
      }
      if (sub === 'session') {
        return { items: [] };
      }
      if (sub === 'change') {
        if (args.includes('--format')) throw new Error('unsupported_diff_format');
        if (args.includes('--file')) return SAMPLE_DIFF;
        return {
          state: 'ok',
          branch: 'dev/ios-gestures',
          base: 'main',
          insertions: 1,
          deletions: 0,
          uncommitted: 0,
          commits: [],
          files: [{ path: 'src/gestures.ts', status: 'M', insertions: 1, deletions: 0 }],
        };
      }
      return { tasks: [], files: [], total: 0, more: false };
    });

    const pmExecSpy = vi
      .spyOn(tauriBridge, 'pmExec')
      .mockResolvedValue({ code: 0, stdout: '{"ok":true,"status":"accepted"}', stderr: '' });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Navigate into conversation via project card click
    const projCard = container.querySelector(
      '[data-testid="mobile-project-card-pm-project-a"]',
    ) as HTMLButtonElement;
    expect(projCard).toBeTruthy();
    await act(async () => {
      projCard.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).toBeTruthy();
    return { pmExecSpy };
  }

  it('verifies gesture physics helpers (rubberBand, VelocityTracker, edge-pop, sheet release, horizontal scroll guard)', () => {
    // rubberBand tracks 1:1 up to linearKnee and dampens below maxVisual
    expect(rubberBand(0, 60, 28)).toBe(0);
    expect(rubberBand(20, 60, 28)).toBe(20);
    expect(rubberBand(28, 60, 28)).toBe(28);
    expect(rubberBand(44, 60, 28)).toBeGreaterThan(28);
    expect(rubberBand(44, 60, 28)).toBeLessThan(60);
    expect(rubberBand(500, 60, 28)).toBeLessThanOrEqual(60);

    // VelocityTracker calculates accurate px/ms
    const vt = new VelocityTracker(100);
    vt.reset(10, 20, 1000);
    vt.add(70, 50, 1060);
    const vel = vt.velocity();
    expect(vel.vx).toBeCloseTo(1.0, 2);
    expect(vel.vy).toBeCloseTo(0.5, 2);

    // Edge-pop commit thresholds: distance >= 36% OR fast flick >= 0.45 px/ms with dx >= 28
    expect(shouldCommitEdgePop(150, 390, 0.1)).toBe(true);
    expect(shouldCommitEdgePop(36, 390, 0.65)).toBe(true);
    expect(shouldCommitEdgePop(60, 390, 0.15)).toBe(false);
    expect(shouldCommitEdgePop(15, 390, 1.2)).toBe(false);

    // Sheet release decisions for multi-detent & single-detent
    expect(
      resolveSheetRelease({ dy: -50, vy: -0.2, sheetHeight: 450, detent: 'half', multiDetent: true }),
    ).toBe('full');
    expect(
      resolveSheetRelease({ dy: 90, vy: 0.2, sheetHeight: 700, detent: 'full', multiDetent: true }),
    ).toBe('half');
    expect(
      resolveSheetRelease({ dy: 260, vy: 0.2, sheetHeight: 700, detent: 'full', multiDetent: true }),
    ).toBe('dismiss');
    expect(
      resolveSheetRelease({ dy: 40, vy: 0.85, sheetHeight: 700, detent: 'full', multiDetent: true }),
    ).toBe('dismiss');
    expect(
      resolveSheetRelease({ dy: 120, vy: 0.2, sheetHeight: 460, detent: 'half', multiDetent: true }),
    ).toBe('dismiss');
    expect(
      resolveSheetRelease({ dy: 30, vy: 0.1, sheetHeight: 460, detent: 'half', multiDetent: true }),
    ).toBe('snap');

    // Horizontal scroll ancestor guard
    const outer = document.createElement('div');
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    pre.appendChild(code);
    outer.appendChild(pre);
    Object.defineProperty(pre, 'scrollWidth', { value: 600, configurable: true });
    Object.defineProperty(pre, 'clientWidth', { value: 300, configurable: true });
    Object.defineProperty(pre, 'scrollLeft', { value: 0, writable: true, configurable: true });

    // Message swipe ALWAYS protects <pre>, while edge-back only blocks when scrollLeft > 1
    expect(hasScrollableHorizontalAncestor(code, outer, 'message-swipe')).toBe(true);
    expect(hasScrollableHorizontalAncestor(code, outer, 'edge-back')).toBe(false);
    pre.scrollLeft = 40;
    expect(hasScrollableHorizontalAncestor(code, outer, 'edge-back')).toBe(true);
  });

  it('supports right-swipe quick quote, protects code blocks & left edge, cancels quote cleanly, and sends canonical quote format', async () => {
    vi.useFakeTimers();
    const vibrateSpy = vi.fn(() => true);
    Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrateSpy });

    const { pmExecSpy } = await mountPairedConversation();

    const swipeRow = container.querySelector('[data-testid^="mobile-pm-reply-swipe-"]') as HTMLElement;
    expect(swipeRow).toBeTruthy();
    const indicator = swipeRow.querySelector('.m-swipe-msg-indicator') as HTMLElement;
    const content = swipeRow.querySelector('.m-swipe-msg-content') as HTMLElement;
    const paragraphEl = swipeRow.querySelector('p') as HTMLElement;
    const preCodeEl = swipeRow.querySelector('pre code') as HTMLElement;
    expect(paragraphEl).toBeTruthy();
    expect(preCodeEl).toBeTruthy();

    // 1. Swiping inside a `<pre>` code block must NEVER trigger swipe-to-quote
    await act(async () => {
      preCodeEl.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 80, clientY: 200 }], 100));
      preCodeEl.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 160, clientY: 202 }], 140));
      preCodeEl.dispatchEvent(createTouchEvent('touchend', [{ clientX: 160, clientY: 202 }], 160));
    });
    expect(container.querySelector('[data-testid="mobile-quote-tray"]')).toBeNull();

    // Cross the quote threshold from the edge without the velocity or distance to navigate back.
    await act(async () => {
      paragraphEl.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 12, clientY: 200 }], 180));
      paragraphEl.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 34, clientY: 201 }], 235));
      paragraphEl.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 57, clientY: 202 }], 293));
      paragraphEl.dispatchEvent(createTouchEvent('touchend', [{ clientX: 57, clientY: 202 }], 295));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mobile-quote-tray"]')).toBeNull();

    // 3. Right-swipe on message body (x = 90 -> 152, dx = 62 >= 44) follows finger, arms indicator + vibrates, and adds quote!
    await act(async () => {
      paragraphEl.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 90, clientY: 200 }], 300));
      paragraphEl.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 152, clientY: 203 }], 350));
    });
    expect(content.style.transform).toContain('translate3d(');
    expect(indicator.dataset.armed).toBe('true');
    expect(vibrateSpy).toHaveBeenCalledWith(10);

    await act(async () => {
      paragraphEl.dispatchEvent(createTouchEvent('touchend', [{ clientX: 152, clientY: 203 }], 380));
    });

    // Right-swipe opens the Claude-style floating inline remark popover
    const popover = container.querySelector('[data-testid="inline-remark-popover"]') as HTMLElement;
    expect(popover).toBeTruthy();
    expect(popover.textContent).toContain('First paragraph summarizes interactive edge-swipe back');

    // Confirming with empty remark queues quote into the bottom composer tray WITHOUT sending or showing "已备注"
    const confirmBtn = popover.querySelector('[data-testid="inline-remark-confirm"]') as HTMLButtonElement;
    expect(confirmBtn).toBeTruthy();
    await act(async () => {
      confirmBtn.click();
    });
    expect(pmExecSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="inline-remark-popover"]')).toBeNull();

    const tray = container.querySelector('[data-testid="mobile-quote-tray"]') as HTMLElement;
    expect(tray).toBeTruthy();
    expect(tray.textContent).toContain('First paragraph summarizes interactive edge-swipe back');
    expect(tray.querySelector('[data-testid="quote-chip-with-reply"]')).toBeNull();

    // Removing via `×` clears the quote tray
    const removeBtn = tray.querySelector('[data-testid="mobile-quote-remove-btn"]') as HTMLButtonElement;
    const removeMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    await act(async () => {
      removeBtn.dispatchEvent(removeMouseDown);
      removeBtn.click();
    });
    expect(removeMouseDown.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-testid="mobile-quote-tray"]')).toBeNull();

    // Put an overall note in bottom composer, swipe to quote paragraph 1 with remark ->
    // queues into "已备注" chip stack (does NOT send directly!), then edit in place and send ONCE!
    const bottomTextarea = container.querySelector('[data-testid="mobile-composer-textarea"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeTextareaValue(bottomTextarea, 'Overall mobile follow-up note');
    });

    await act(async () => {
      paragraphEl.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 90, clientY: 200 }], 400));
      paragraphEl.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 160, clientY: 201 }], 440));
      paragraphEl.dispatchEvent(createTouchEvent('touchend', [{ clientX: 160, clientY: 201 }], 460));
    });
    const remarkPopover = container.querySelector('[data-testid="inline-remark-popover"]') as HTMLElement;
    expect(remarkPopover).toBeTruthy();

    const remarkInput = remarkPopover.querySelector('[data-testid="inline-remark-input"]') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(remarkInput);
    await act(async () => {
      setNativeTextareaValue(remarkInput, 'Looks solid, let us ship it.');
    });

    const remarkConfirmBtn = remarkPopover.querySelector('[data-testid="inline-remark-confirm"]') as HTMLButtonElement;
    await act(async () => {
      remarkConfirmBtn.click();
    });

    // Confirming queues into bottom chip stack with "已备注" badge and preserves bottom draft — ZERO direct send!
    expect(pmExecSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="inline-remark-popover"]')).toBeNull();
    expect(bottomTextarea.value).toBe('Overall mobile follow-up note');

    const stackedChip = container.querySelector('[data-testid="mobile-quote-preview-item"]') as HTMLElement;
    expect(stackedChip).toBeTruthy();
    expect(stackedChip.dataset.hasReply).toBe('true');
    expect(stackedChip.querySelector('[data-testid="quote-chip-with-reply"]')?.textContent).toBe('已备注');

    // Tap the chip to edit its remark in place, then save
    const editTrigger = stackedChip.querySelector('[data-testid="quote-chip-edit-trigger"]') as HTMLButtonElement;
    await act(async () => {
      editTrigger.click();
    });
    const editInput = stackedChip.querySelector('[data-testid="quote-chip-edit-input"]') as HTMLTextAreaElement;
    expect(editInput.value).toBe('Looks solid, let us ship it.');
    await act(async () => {
      setNativeTextareaValue(editInput, 'Looks solid, ship after polish.');
    });
    const editSaveBtn = stackedChip.querySelector('[data-testid="quote-chip-edit-save"]') as HTMLButtonElement;
    await act(async () => {
      editSaveBtn.click();
    });
    expect(stackedChip.querySelector('[data-testid="quote-chip-inline-editor"]')).toBeNull();

    // Send ONCE from bottom mobile composer -> assembles annotated quote + overall note!
    const sendBtn = container.querySelector('[data-testid="mobile-send-btn"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
      await Promise.resolve();
    });

    expect(pmExecSpy).toHaveBeenCalledTimes(1);
    const sentArgs = pmExecSpy.mock.calls[0][0];
    const textArg = sentArgs.find((a) => a.startsWith('--text=')) || '';
    expect(textArg).toMatch(/> \[↩ PM[^\]]*\]\(quote:/);
    expect(textArg).toContain('Looks solid, ship after polish.');
    expect(textArg).toContain('Overall mobile follow-up note');

    // Optimistic sent user bubble renders paired annotated quote card (`mobile-bubble-quote-card`)
    const bubbleQuoteCard = container.querySelector('[data-testid="mobile-bubble-quote-card"]');
    expect(bubbleQuoteCard).toBeTruthy();
    expect(bubbleQuoteCard?.textContent).toContain('First paragraph summarizes interactive edge-swipe back');
    expect(container.querySelector('[data-testid="mobile-annotated-quote-segment"]')).toBeTruthy();
  });

  it('keeps prose long-press 100% native iOS selection, cancels non-prose long-press on selection, supports whisper PM actions, and stabilizes docked selection bar updates', async () => {
    vi.useFakeTimers();
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextSpy },
    });

    await mountPairedConversation();

    const swipeRow = container.querySelector('[data-testid^="mobile-pm-reply-swipe-"]') as HTMLElement;
    const replyHolder = swipeRow.querySelector('[data-testid^="mobile-pm-reply-"]') as HTMLElement;
    const paragraphs = Array.from(swipeRow.querySelectorAll('p')) as HTMLElement[];
    expect(paragraphs.length).toBeGreaterThanOrEqual(2);
    const secondPara = paragraphs[1];

    // 1. Stationary long-press on selectable prose (`<p>`) NEVER hijacks iOS native word selection with custom menu!
    await act(async () => {
      secondPara.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 120, clientY: 220 }], 100));
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 100);
    });
    expect(container.querySelector('[data-testid="mobile-message-menu"]')).toBeNull();
    await act(async () => {
      secondPara.dispatchEvent(createTouchEvent('touchend', [{ clientX: 120, clientY: 220 }], 700));
    });

    // 2. Non-prose chrome long-press cancels immediately if a text selection becomes active before timer fires
    let mockSelected = '';
    const textNode = secondPara.firstChild!;
    const removeAllRangesSpy = vi.fn(() => {
      mockSelected = '';
    });
    vi.spyOn(window, 'getSelection').mockImplementation(
      () =>
        ({
          isCollapsed: mockSelected.length === 0,
          anchorNode: mockSelected ? textNode : null,
          focusNode: mockSelected ? textNode : null,
          anchorOffset: 0,
          focusOffset: mockSelected.length,
          toString: () => mockSelected,
          removeAllRanges: removeAllRangesSpy,
        }) as unknown as Selection,
    );

    await act(async () => {
      replyHolder.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 120, clientY: 220 }], 800));
      vi.advanceTimersByTime(Math.floor(LONG_PRESS_DELAY_MS / 2));
      mockSelected = 'right-swipe quick quote';
      document.dispatchEvent(new Event('selectionchange'));
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 50);
    });
    expect(container.querySelector('[data-testid="mobile-message-menu"]')).toBeNull();
    expect(container.querySelector('[data-testid="mobile-quote-bar"]')).toBeTruthy();

    // Clear selection, open menu via non-prose chrome long-press, then verify producing selection immediately closes the open menu!
    await act(async () => {
      mockSelected = '';
      document.dispatchEvent(new Event('selectionchange'));
      replyHolder.dispatchEvent(createTouchEvent('touchend', [{ clientX: 120, clientY: 220 }], 1500));
    });
    expect(container.querySelector('[data-testid="mobile-quote-bar"]')).toBeNull();

    await act(async () => {
      replyHolder.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 120, clientY: 220 }], 1600));
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 20);
    });
    expect(container.querySelector('[data-testid="mobile-message-menu"]')).toBeTruthy();

    await act(async () => {
      mockSelected = 'interactive edge-swipe';
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(container.querySelector('[data-testid="mobile-message-menu"]')).toBeNull();
    expect(container.querySelector('[data-testid="mobile-quote-bar"]')).toBeTruthy();

    // 3. Real-time handle-drag updates refresh preview smoothly without unmounting/flickering across transient collapse
    const selBarBefore = container.querySelector('[data-testid="mobile-quote-bar"]') as HTMLElement;
    expect(selBarBefore.querySelector('[data-testid="mobile-quote-bar-preview"]')?.textContent).toContain(
      'interactive edge-swipe',
    );
    expect(selBarBefore.textContent).toContain('引用所选');

    await act(async () => {
      // Simulate finger touching screen to drag blue selection handle
      secondPara.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 140, clientY: 220 }], 2200));
      // Transient 1-frame empty collapse during handle crossover must NOT hide bar immediately
      mockSelected = '';
      document.dispatchEvent(new Event('selectionchange'));
      vi.advanceTimersByTime(Math.floor(SELECTION_COLLAPSE_GRACE_MS / 2));
    });
    expect(container.querySelector('[data-testid="mobile-quote-bar"]')).toBe(selBarBefore);

    await act(async () => {
      // Handle expands selection to a longer snippet
      mockSelected = 'explains right-swipe quick quote and long-press actions';
      document.dispatchEvent(new Event('selectionchange'));
      vi.advanceTimersByTime(SELECTION_UPDATE_THROTTLE_MS + 10);
      secondPara.dispatchEvent(createTouchEvent('touchend', [{ clientX: 220, clientY: 220 }], 2400));
    });
    expect(container.querySelector('[data-testid="mobile-quote-bar"]')).toBe(selBarBefore);
    expect(selBarBefore.querySelector('[data-testid="mobile-quote-bar-preview"]')?.textContent).toContain(
      'explains right-swipe quick quote and long-press actions',
    );

    // 4. Collapsing selection with no finger down immediately clears docked selection bar
    await act(async () => {
      mockSelected = '';
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(container.querySelector('[data-testid="mobile-quote-bar"]')).toBeNull();

    // 5. Whisper-quiet PM action icons (`Copy` + `Quote`) work cleanly without touching prose long-press
    const pmCopyBtn = swipeRow.querySelector('[data-testid^="mobile-pm-copy-"]') as HTMLButtonElement;
    const pmQuoteBtn = swipeRow.querySelector('[data-testid^="mobile-pm-quote-"]') as HTMLButtonElement;
    expect(pmCopyBtn).toBeTruthy();
    expect(pmQuoteBtn).toBeTruthy();
    expect(pmCopyBtn.nextElementSibling).toBe(pmQuoteBtn);
    expect(pmCopyBtn.closest('.m-no-select')).toBeTruthy();

    await act(async () => {
      pmCopyBtn.click();
      await Promise.resolve();
    });
    expect(writeTextSpy).toHaveBeenCalledWith(
      expect.stringContaining('Second paragraph explains right-swipe quick quote'),
    );
    expect(pmCopyBtn.getAttribute('aria-label')).toMatch(/Copied|已复制/);

    // Fallback when WKWebView blocks navigator.clipboard.writeText
    await act(async () => {
      vi.advanceTimersByTime(1300);
    });
    const originalExecCommand = document.execCommand;
    const execCommandSpy = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommandSpy,
    });
    try {
      writeTextSpy.mockRejectedValueOnce(new Error('WKWebView clipboard denied'));
      await act(async () => {
        pmCopyBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(execCommandSpy).toHaveBeenCalledWith('copy');
      expect(pmCopyBtn.getAttribute('aria-label')).toMatch(/Copied|已复制/);
    } finally {
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: originalExecCommand,
      });
    }

    await act(async () => {
      pmQuoteBtn.click();
    });
    const quickPopover = container.querySelector('[data-testid="inline-remark-popover"]') as HTMLElement;
    expect(quickPopover).toBeTruthy();
    await act(async () => {
      (quickPopover.querySelector('[data-testid="inline-remark-confirm"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="mobile-quote-tray"]')).toBeTruthy();
  });

  it('preserves cached selection when iOS collapses window.getSelection() on tap, blocks swipe/edge-back during selection handle drags, and handles WebKit offset-0 quirks', async () => {
    await mountPairedConversation();

    const scrollArea = container.querySelector('[data-testid="mobile-conversation-scroll"]') as HTMLElement;
    const router = container.querySelector('[data-testid="mobile-screen-router"]') as HTMLElement;
    vi.spyOn(router, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 390,
      height: 844,
      right: 390,
      bottom: 844,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const swipeRow = container.querySelector('[data-testid^="mobile-pm-reply-swipe-"]') as HTMLElement;
    const content = swipeRow.querySelector('.m-swipe-msg-content') as HTMLElement;
    const secondPara = swipeRow.querySelectorAll('p')[1] as HTMLElement;
    const preCodeEl = swipeRow.querySelector('pre code') as HTMLElement;
    const copyCodeBtn = swipeRow.querySelector('.no-drag button') as HTMLButtonElement | null;

    // Pure helper checks: prose vs UI chrome & WebKit focusOffset=0 next-block quirk
    expect(isSelectableProseTarget(secondPara)).toBe(true);
    expect(isSelectableProseTarget(preCodeEl)).toBe(true);
    if (copyCodeBtn) {
      expect(isSelectableProseTarget(copyCodeBtn)).toBe(false);
    }

    const userHolder = container.querySelector('[data-testid^="mobile-user-bubble-"] [data-event-key]') as HTMLElement;
    const pmHolder = swipeRow.querySelector('[data-event-key]') as HTMLElement;
    expect(
      resolveSelectionMessageHolder(
        {
          anchorNode: secondPara.firstChild,
          focusNode: userHolder,
          anchorOffset: 2,
          focusOffset: 0,
        } as unknown as Selection,
        scrollArea,
      ),
    ).toBe(pmHolder);
    expect(
      resolveSelectionMessageHolder(
        {
          anchorNode: secondPara.firstChild,
          focusNode: userHolder,
          anchorOffset: 2,
          focusOffset: 5,
        } as unknown as Selection,
        scrollArea,
      ),
    ).toBeNull();

    // Activate text selection in PM reply
    let liveText = 'long-press actions';
    const removeAllRangesSpy = vi.fn(() => {
      liveText = '';
    });
    vi.spyOn(window, 'getSelection').mockImplementation(
      () =>
        ({
          isCollapsed: liveText.length === 0,
          anchorNode: liveText ? secondPara.firstChild : null,
          focusNode: liveText ? secondPara.firstChild : null,
          anchorOffset: 0,
          focusOffset: liveText.length,
          toString: () => liveText,
          removeAllRanges: removeAllRangesSpy,
        }) as unknown as Selection,
    );

    await act(async () => {
      document.dispatchEvent(new Event('selectionchange'));
    });

    expect(scrollArea.dataset.textSelectionActive).toBe('true');
    const quoteBar = container.querySelector('[data-testid="mobile-quote-bar"]') as HTMLElement;
    expect(quoteBar).toBeTruthy();

    // 1. Dragging selection handles rightward MUST NOT trigger message swipe-to-quote OR left-edge swipe back!
    await act(async () => {
      secondPara.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 90, clientY: 220 }], 100));
      secondPara.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 185, clientY: 222 }], 160));
      secondPara.dispatchEvent(createTouchEvent('touchend', [{ clientX: 185, clientY: 222 }], 190));
    });
    expect(swipeRow.dataset.swipingQuote).toBeUndefined();
    expect(content.style.transform).toBe('');
    expect(container.querySelector('[data-testid="inline-remark-popover"]')).toBeNull();

    await act(async () => {
      scrollArea.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 12, clientY: 220 }], 220));
      scrollArea.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 220, clientY: 224 }], 290));
      scrollArea.dispatchEvent(createTouchEvent('touchend', [{ clientX: 220, clientY: 224 }], 310));
    });
    expect(router.dataset.edgeSwipePhase).toBe('idle');
    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).toBeTruthy();

    // 2. Simulate real iOS WKWebView tap: touchstart on Quote button -> iOS IMMEDIATELY collapses selection
    //    and fires selectionchange BEFORE click fires! Cached selection must still hit 100% and enter Claude With reply flow!
    const confirmBtn = quoteBar.querySelector('[data-testid="mobile-quote-bar-confirm"]') as HTMLButtonElement;
    const pointerDownEv = new Event('pointerdown', { bubbles: true, cancelable: true });
    const mouseDownEv = new MouseEvent('mousedown', { bubbles: true, cancelable: true });

    await act(async () => {
      confirmBtn.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 260, clientY: 740 }], 400));
      confirmBtn.dispatchEvent(pointerDownEv);
      confirmBtn.dispatchEvent(mouseDownEv);
      // iOS clears selection prematurely before click!
      liveText = '';
      document.dispatchEvent(new Event('selectionchange'));
    });

    expect(pointerDownEv.defaultPrevented).toBe(true);
    expect(mouseDownEv.defaultPrevented).toBe(true);
    // Bar stayed mounted despite premature iOS selection collapse!
    expect(container.querySelector('[data-testid="mobile-quote-bar-confirm"]')).toBe(confirmBtn);

    await act(async () => {
      confirmBtn.click();
    });

    // Opens Claude inline remark popover with the cached selected text & clears native selection
    expect(removeAllRangesSpy).toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mobile-quote-bar"]')).toBeNull();
    const popover = container.querySelector('[data-testid="inline-remark-popover"]') as HTMLElement;
    expect(popover).toBeTruthy();
    expect(popover.textContent).toContain('long-press actions');

    // Type remark and confirm -> lands cleanly in bottom `With reply` (`已备注`) chip stack!
    const remarkInput = popover.querySelector('[data-testid="inline-remark-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeTextareaValue(remarkInput, '保留原生选词体验');
    });
    await act(async () => {
      (popover.querySelector('[data-testid="inline-remark-confirm"]') as HTMLButtonElement).click();
    });
    const tray = container.querySelector('[data-testid="mobile-quote-tray"]') as HTMLElement;
    expect(tray).toBeTruthy();
    expect(tray.textContent).toContain('long-press actions');
    expect(tray.querySelector('[data-testid="quote-chip-with-reply"]')?.textContent).toBe('已备注');
  });

  it('consumeSelection prioritizes the newest live/cached selection over throttled preview state right after dragging handles', async () => {
    vi.useFakeTimers();
    await mountPairedConversation();

    const swipeRow = container.querySelector('[data-testid^="mobile-pm-reply-swipe-"]') as HTMLElement;
    const secondPara = swipeRow.querySelectorAll('p')[1] as HTMLElement;

    let liveText = 'right-swipe';
    const removeAllRangesSpy = vi.fn(() => {
      liveText = '';
    });
    vi.spyOn(window, 'getSelection').mockImplementation(
      () =>
        ({
          isCollapsed: liveText.length === 0,
          anchorNode: liveText ? secondPara.firstChild : null,
          focusNode: liveText ? secondPara.firstChild : null,
          anchorOffset: 0,
          focusOffset: liveText.length,
          toString: () => liveText,
          removeAllRanges: removeAllRangesSpy,
        }) as unknown as Selection,
    );

    // 1. First selection appears immediately (leading edge)
    await act(async () => {
      document.dispatchEvent(new Event('selectionchange'));
    });
    const previewEl = container.querySelector('[data-testid="mobile-quote-bar-preview"]') as HTMLElement;
    expect(previewEl.textContent).toContain('right-swipe');

    // 2. Within the throttle window (< SELECTION_UPDATE_THROTTLE_MS), handle expands selection to a longer phrase
    await act(async () => {
      vi.advanceTimersByTime(Math.floor(SELECTION_UPDATE_THROTTLE_MS / 2));
      liveText = 'right-swipe quick quote and long-press actions';
      document.dispatchEvent(new Event('selectionchange'));
    });
    // UI state is still throttled to the older snippet
    expect(previewEl.textContent).not.toContain('long-press actions');

    // 3. User immediately taps Quote (and iOS clears window.getSelection() on touchstart before click fires!)
    const confirmBtn = container.querySelector('[data-testid="mobile-quote-bar-confirm"]') as HTMLButtonElement;
    await act(async () => {
      confirmBtn.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 260, clientY: 740 }], 500));
      liveText = '';
      document.dispatchEvent(new Event('selectionchange'));
      confirmBtn.click();
    });

    // Popover MUST receive the newest dragged text, NOT the stale throttled preview!
    const popover = container.querySelector('[data-testid="inline-remark-popover"]') as HTMLElement;
    expect(popover).toBeTruthy();
    expect(popover.textContent).toContain('right-swipe quick quote and long-press actions');
  });

  it('performs interactive left-edge swipe back from Conversation to Home (cancel rebound & commit pop) without stealing scrolled code blocks', async () => {
    vi.useFakeTimers();
    await mountPairedConversation();

    const router = container.querySelector('[data-testid="mobile-screen-router"]') as HTMLElement;
    expect(router).toBeTruthy();
    vi.spyOn(router, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 390,
      height: 844,
      right: 390,
      bottom: 844,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // 1. Touch inside a horizontally scrolled `<pre>` (scrollLeft > 0) near left edge must NOT start edge-swipe back
    const pre = container.querySelector('pre') as HTMLElement;
    Object.defineProperty(pre, 'scrollWidth', { value: 640, configurable: true });
    Object.defineProperty(pre, 'clientWidth', { value: 320, configurable: true });
    Object.defineProperty(pre, 'scrollLeft', { value: 48, writable: true, configurable: true });

    await act(async () => {
      pre.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 12, clientY: 260 }], 100));
      pre.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 180, clientY: 262 }], 160));
      pre.dispatchEvent(createTouchEvent('touchend', [{ clientX: 180, clientY: 262 }], 180));
    });
    expect(router.dataset.edgeSwipePhase).toBe('idle');
    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).toBeTruthy();

    // 2. Short slow edge drag (< 36% width) previews Home underlay with parallax, then springs back on release
    const scrollArea = container.querySelector('[data-testid="mobile-conversation-scroll"]') as HTMLElement;
    await act(async () => {
      scrollArea.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 200));
      scrollArea.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 70, clientY: 204 }], 400));
    });

    expect(router.dataset.edgeSwipePhase).toBe('dragging');
    const underlay = container.querySelector('[data-testid="mobile-edge-underlay-home"]') as HTMLElement;
    const topLayer = container.querySelector('[data-testid="mobile-top-screen-layer"]') as HTMLElement;
    expect(underlay).toBeTruthy();
    expect(topLayer.style.transform).toContain('translate3d(60');
    expect(underlay.style.transform).toContain('translate3d(-');

    await act(async () => {
      scrollArea.dispatchEvent(createTouchEvent('touchend', [{ clientX: 70, clientY: 204 }], 550));
    });
    expect(router.dataset.edgeSwipePhase).toBe('cancelling');
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(router.dataset.edgeSwipePhase).toBe('idle');
    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).toBeTruthy();

    // 3. Edge drag past threshold (dx = 190 > 36% of 390) smoothly completes and lands on Home!
    await act(async () => {
      scrollArea.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 12, clientY: 200 }], 700));
      scrollArea.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 202, clientY: 204 }], 820));
      scrollArea.dispatchEvent(createTouchEvent('touchend', [{ clientX: 202, clientY: 204 }], 850));
    });
    expect(router.dataset.edgeSwipePhase).toBe('completing');

    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(container.querySelector('[data-testid="mobile-home-view"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).toBeNull();
  });

  it('supports interactive left-edge swipe back across Workbench Sheet 3-level stack (Diff -> Thread -> Index) and follow-finger sheet pull-to-dismiss', async () => {
    vi.useFakeTimers();
    await mountPairedConversation();

    // Open Workbench Sheet
    const wbBtn = container.querySelector('[data-testid="mobile-workbench-btn"]') as HTMLButtonElement;
    await act(async () => {
      wbBtn.click();
      await Promise.resolve();
      vi.advanceTimersByTime(300);
    });

    const surface = container.querySelector('[data-testid="workbench-sheet-surface"]') as HTMLElement;
    const backdrop = container.querySelector('[data-testid="workbench-backdrop"]') as HTMLElement;
    const viewport = container.querySelector('[data-testid="workbench-nav-viewport"]') as HTMLElement;
    expect(surface).toBeTruthy();
    expect(surface.dataset.detent).toBe('half');

    vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 300,
      width: 390,
      height: 480,
      right: 390,
      bottom: 780,
      x: 0,
      y: 300,
      toJSON: () => ({}),
    });
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 360,
      width: 390,
      height: 420,
      right: 390,
      bottom: 780,
      x: 0,
      y: 360,
      toJSON: () => ({}),
    });

    // 1. Pull up on drag handle expands half -> full detent
    const dragHandle = container.querySelector('[data-testid="workbench-drag-handle"]') as HTMLElement;
    await act(async () => {
      dragHandle.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 180, clientY: 320 }], 100));
      dragHandle.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 180, clientY: 308 }], 120));
      dragHandle.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 180, clientY: 240 }], 160));
      dragHandle.dispatchEvent(createTouchEvent('touchend', [{ clientX: 180, clientY: 240 }], 180));
    });
    expect(surface.dataset.detent).toBe('full');

    // 2. Push Thread Detail -> Push Diff
    const threadRow = container.querySelector('[data-testid="sheet-thread-row-ios-gestures"]') as HTMLButtonElement;
    await act(async () => {
      threadRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const diffBtn = container.querySelector('[data-testid="mobile-open-diff-btn"]') as HTMLButtonElement;
    await act(async () => {
      diffBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="workbench-layer-diff"]')).toBeTruthy();

    // 3. Interactive left-edge swipe back on Diff (Level 2) -> strips push-in animation class immediately and tracks finger cleanly
    const diffLayer = container.querySelector('[data-testid="workbench-layer-diff"]') as HTMLElement;
    const detailLayer = container.querySelector('[data-testid="workbench-layer-detail"]') as HTMLElement;
    expect(diffLayer.className).toContain('m-nav-layer--push-in');
    await act(async () => {
      diffLayer.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 14, clientY: 450 }], 300));
      diffLayer.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 190, clientY: 454 }], 380));
    });
    expect(viewport.dataset.edgePopping).toBe('true');
    expect(viewport.dataset.drillMotion).toBe('none');
    expect(diffLayer.className).not.toContain('m-nav-layer--push-in');
    expect(diffLayer.className).not.toContain('m-nav-layer--pop-out');
    expect(diffLayer.className).not.toContain('m-nav-layer--animated');
    expect(diffLayer.style.transform).toContain('translate3d(');
    expect(detailLayer.style.transform).toContain('translate3d(-');

    await act(async () => {
      diffLayer.dispatchEvent(createTouchEvent('touchend', [{ clientX: 190, clientY: 454 }], 410));
      vi.advanceTimersByTime(250);
    });
    expect(container.querySelector('[data-testid="workbench-layer-diff"]')).toBeNull();
    expect(container.querySelector('[data-testid="mobile-thread-detail"]')).toBeTruthy();

    // 4. Interactive left-edge swipe back on Thread Detail (Level 1) -> pops smoothly to Index (Level 0)
    const activeDetail = container.querySelector('[data-testid="workbench-layer-detail"]') as HTMLElement;
    await act(async () => {
      activeDetail.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 450 }], 500));
      activeDetail.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 210, clientY: 452 }], 570));
    });
    expect(activeDetail.className).not.toContain('m-nav-layer--push-in');
    expect(activeDetail.className).not.toContain('m-nav-layer--pop-out');
    expect(activeDetail.style.transform).toContain('translate3d(');
    await act(async () => {
      activeDetail.dispatchEvent(createTouchEvent('touchend', [{ clientX: 210, clientY: 452 }], 600));
      vi.advanceTimersByTime(250);
    });
    expect(container.querySelector('[data-testid="workbench-layer-detail"]')).toBeNull();
    expect(
      (container.querySelector('[data-testid="workbench-layer-index"]') as HTMLElement).dataset.layerState,
    ).toBe('active');

    // 5. Scrollable body pull-down when scrollTop > 0 must NOT hijack scrolling
    const indexLayer = container.querySelector('[data-testid="workbench-layer-index"]') as HTMLElement;
    const listScroller = indexLayer.querySelector('.scrollbar-hidden') as HTMLElement;
    expect(listScroller).toBeTruthy();
    listScroller.scrollTop = 120;

    await act(async () => {
      listScroller.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 180, clientY: 420 }], 700));
      for (const [y, time] of [[432, 720], [620, 780]]) {
        const move = createTouchEvent('touchmove', [{ clientX: 180, clientY: y }], time);
        listScroller.dispatchEvent(move);
        expect(move.defaultPrevented).toBe(false);
        expect(surface.dataset.sheetDragging).toBeUndefined();
      }
      listScroller.dispatchEvent(createTouchEvent('touchend', [{ clientX: 180, clientY: 620 }], 800));
    });
    expect(surface.isConnected).toBe(true);
    expect(surface.dataset.detent).toBe('full');
    expect(surface.closest('[data-sheet-state]')?.getAttribute('data-sheet-state')).not.toBe('closing');

    // Pulling the handle moves the sheet and dismisses it on release.
    await act(async () => {
      dragHandle.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 180, clientY: 420 }], 900));
      dragHandle.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 180, clientY: 432 }], 920));
      dragHandle.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 180, clientY: 650 }], 990));
    });
    expect(surface.dataset.sheetDragging).toBe('true');
    expect(surface.style.transform).toContain('translate3d(0,');
    expect(Number(backdrop.style.opacity)).toBeLessThan(0.8);

    await act(async () => {
      dragHandle.dispatchEvent(createTouchEvent('touchend', [{ clientX: 180, clientY: 650 }], 1010));
      await Promise.resolve();
    });
    const closingRoot = container.querySelector('[data-testid="mobile-workbench-sheet"]') as HTMLElement;
    expect(closingRoot.dataset.sheetState).toBe('closing');
    expect(surface.style.getPropertyValue('--m-sheet-exit-from')).toBe('218px');

    await act(async () => {
      vi.advanceTimersByTime(280);
    });
    expect(container.querySelector('[data-testid="mobile-workbench-sheet"]')).toBeNull();
  });

  it('supports right-swipe quick quote on user bubbles and respects prefers-reduced-motion on edge-swipe pop', async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      await mountPairedConversation();

      // 1. Right-swipe on user bubble quotes the user's own message
      const userSwipeRow = container.querySelector('[data-testid^="mobile-user-bubble-"]') as HTMLElement;
      expect(userSwipeRow).toBeTruthy();
      const userTextEl = userSwipeRow.querySelector('p') as HTMLElement;
      expect(userTextEl).toBeTruthy();

      await act(async () => {
        userTextEl.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 100, clientY: 120 }], 100));
        userTextEl.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 164, clientY: 122 }], 150));
        userTextEl.dispatchEvent(createTouchEvent('touchend', [{ clientX: 164, clientY: 122 }], 180));
      });

      const userPopover = container.querySelector('[data-testid="inline-remark-popover"]') as HTMLElement;
      expect(userPopover).toBeTruthy();
      expect(userPopover.textContent).toContain('Please review the mobile gesture plan.');

      // Close popover via backdrop so edge-swipe back is re-enabled without losing reading context
      const backdrop = container.querySelector('[data-testid="inline-remark-backdrop"]') as HTMLElement;
      await act(async () => {
        backdrop.click();
      });
      expect(container.querySelector('[data-testid="inline-remark-popover"]')).toBeNull();

      // 2. Under prefers-reduced-motion, committed edge-swipe back transitions immediately without waiting for timer
      const router = container.querySelector('[data-testid="mobile-screen-router"]') as HTMLElement;
      vi.spyOn(router, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        top: 0,
        width: 390,
        height: 844,
        right: 390,
        bottom: 844,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      const scrollArea = container.querySelector('[data-testid="mobile-conversation-scroll"]') as HTMLElement;
      await act(async () => {
        scrollArea.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 10, clientY: 200 }], 300));
        scrollArea.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 210, clientY: 204 }], 380));
        scrollArea.dispatchEvent(createTouchEvent('touchend', [{ clientX: 210, clientY: 204 }], 400));
      });

      expect(container.querySelector('[data-testid="mobile-home-view"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="mobile-conversation-view"]')).toBeNull();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('clears m-nav-layer--push-in after push animation ends (via animationend & fallback timeout) and delegates message touchmove passively on the scroll container', async () => {
    vi.useFakeTimers();

    const recordedTouchMoves: Array<{
      el: HTMLElement;
      options: AddEventListenerOptions | boolean | undefined;
    }> = [];
    const origAddEventListener = HTMLElement.prototype.addEventListener;
    const addSpy = vi.spyOn(HTMLElement.prototype, 'addEventListener').mockImplementation(function (
      this: HTMLElement,
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) {
      if (type === 'touchmove') {
        recordedTouchMoves.push({ el: this, options });
      }
      return origAddEventListener.call(this, type, listener, options);
    });

    try {
      await mountPairedConversation();

      // 1. Verify ZERO `.m-swipe-msg-row` elements attach per-message touchmove listeners,
      // and the single delegated scroll container touchmove listener is `{ passive: true }`!
      const scrollEl = container.querySelector('[data-testid="mobile-conversation-scroll"]') as HTMLElement;
      expect(scrollEl).toBeTruthy();

      const perMsgTouchMoves = recordedTouchMoves.filter((entry) =>
        entry.el.classList.contains('m-swipe-msg-row'),
      );
      expect(perMsgTouchMoves.length).toBe(0);

      const scrollTouchMoves = recordedTouchMoves.filter((entry) => entry.el === scrollEl);
      expect(scrollTouchMoves.length).toBe(1);
      expect(scrollTouchMoves[0].options).toEqual(expect.objectContaining({ passive: true }));

      // 2. Open Workbench Sheet -> push Thread Detail -> verify m-nav-layer--push-in clears automatically after fallback timeout
      const wbBtn = container.querySelector('[data-testid="mobile-workbench-btn"]') as HTMLButtonElement;
      await act(async () => {
        wbBtn.click();
        await Promise.resolve();
        vi.advanceTimersByTime(300);
      });

      const threadRow = container.querySelector('[data-testid="sheet-thread-row-ios-gestures"]') as HTMLButtonElement;
      await act(async () => {
        threadRow.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const viewport = container.querySelector('[data-testid="workbench-nav-viewport"]') as HTMLElement;
      const detailLayer = container.querySelector('[data-testid="workbench-layer-detail"]') as HTMLElement;
      expect(viewport.dataset.drillMotion).toBe('push');
      expect(detailLayer.className).toContain('m-nav-layer--push-in');

      // Fallback timeout clears drillMotion & m-nav-layer--push-in after 290ms
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(viewport.dataset.drillMotion).toBe('none');
      expect(detailLayer.className).not.toContain('m-nav-layer--push-in');

      // 3. Push Diff -> dispatching animationend('m-nav-push-in') clears m-nav-layer--push-in immediately
      const diffBtn = container.querySelector('[data-testid="mobile-open-diff-btn"]') as HTMLButtonElement;
      await act(async () => {
        diffBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const diffLayer = container.querySelector('[data-testid="workbench-layer-diff"]') as HTMLElement;
      expect(diffLayer.className).toContain('m-nav-layer--push-in');

      const animEndEv = new Event('animationend', { bubbles: true });
      Object.defineProperty(animEndEv, 'animationName', { value: 'm-nav-push-in' });
      await act(async () => {
        diffLayer.dispatchEvent(animEndEv);
      });
      expect(viewport.dataset.drillMotion).toBe('none');
      expect(diffLayer.className).not.toContain('m-nav-layer--push-in');
    } finally {
      addSpy.mockRestore();
    }
  });

  it('opens iOS floating inline remark popover from text selection, adapts to soft keyboard, guards IME, and preserves scroll on Esc/close', async () => {
    const viewportDescriptor = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const heightDescriptor = Object.getOwnPropertyDescriptor(window, 'innerHeight')!;
    const vvListeners = new Map<string, Set<EventListener>>();
    const mockVV = {
      height: 844,
      offsetTop: 0,
      pageTop: 0,
      addEventListener: (type: string, cb: EventListener) => {
        if (!vvListeners.has(type)) vvListeners.set(type, new Set());
        vvListeners.get(type)!.add(cb);
      },
      removeEventListener: (type: string, cb: EventListener) => {
        vvListeners.get(type)?.delete(cb);
      },
    };
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: mockVV });

    try {
      const { pmExecSpy } = await mountPairedConversation();
      const scrollArea = container.querySelector('[data-testid="mobile-conversation-scroll"]') as HTMLElement;
      Object.defineProperties(scrollArea, {
        clientHeight: { value: 600 },
        scrollHeight: { value: 1200 },
      });
      await act(async () => {
        scrollArea.scrollTop = 180;
        scrollArea.dispatchEvent(new Event('scroll'));
      });

      const swipeRow = container.querySelector('[data-testid^="mobile-pm-reply-swipe-"]') as HTMLElement;
      const secondPara = swipeRow.querySelectorAll('p')[1] as HTMLElement;
      const textNode = secondPara.firstChild!;

      let selCollapsed = false;
      vi.spyOn(window, 'getSelection').mockImplementation(
        () =>
          ({
            isCollapsed: selCollapsed,
            anchorNode: selCollapsed ? null : textNode,
            focusNode: selCollapsed ? null : textNode,
            toString: () => (selCollapsed ? '' : 'right-swipe quick quote'),
            removeAllRanges: () => {
              selCollapsed = true;
            },
          }) as unknown as Selection,
      );

      await act(async () => {
        document.dispatchEvent(new Event('selectionchange'));
      });

      const confirmSelBtn = container.querySelector('[data-testid="mobile-quote-bar-confirm"]') as HTMLButtonElement;
      expect(confirmSelBtn).toBeTruthy();

      await act(async () => {
        confirmSelBtn.click();
      });

      // Selection bar closes and floating inline remark popover opens
      expect(container.querySelector('[data-testid="mobile-quote-bar"]')).toBeNull();
      const overlay = container.querySelector('[data-testid="inline-remark-overlay"]') as HTMLElement;
      const popover = container.querySelector('[data-testid="inline-remark-popover"]') as HTMLElement;
      expect(overlay).toBeTruthy();
      expect(popover).toBeTruthy();
      expect(popover.dataset.variant).toBe('mobile');
      expect(popover.textContent).toContain('right-swipe quick quote');

      const remarkInput = popover.querySelector('[data-testid="inline-remark-input"]') as HTMLTextAreaElement;
      expect(document.activeElement).toBe(remarkInput);

      // Simulate iOS soft keyboard appearing (height shrinks by 310px, unpanned)
      await act(async () => {
        mockVV.height = 534;
        vvListeners.get('resize')?.forEach((fn) => fn(new Event('resize')));
        await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
      });
      expect(overlay.dataset.keyboardOffset).toBe('310');
      expect(overlay.style.top).toBe('0px');
      expect(overlay.style.bottom).toBe('310px');
      expect(overlay.style.paddingBottom).toBe('12px');

      // The page and visual viewport pan together (`scrollY === offsetTop === pageTop === 120`) while `innerHeight` shrinks.
      vi.stubGlobal('scrollY', 120);
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 724 });
      mockVV.pageTop = mockVV.offsetTop = 120;
      await act(async () => { window.dispatchEvent(new Event('scroll')); });
      expect(overlay.dataset.keyboardOffset).toBe('190');
      expect(overlay.style.top).toBe('120px');
      expect(overlay.style.bottom).toBe('190px');
      expect(overlay.style.paddingBottom).toBe('12px');
      Object.defineProperty(remarkInput, 'scrollHeight', { configurable: true, value: 86 });
      await act(async () => setNativeTextareaValue(remarkInput, 'first\nsecond\nthird'));
      expect(remarkInput.style.height).toBe('86px');
      expect(overlay.style.bottom).toBe('190px');

      // IME composing Cmd+Enter must NOT queue or submit
      await act(async () => {
        setNativeTextareaValue(remarkInput, '中文备注');
        remarkInput.dispatchEvent(new Event('compositionstart', { bubbles: true }));
        remarkInput.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }),
        );
      });
      expect(pmExecSpy).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="mobile-quote-tray"]')).toBeNull();

      // After compositionend, Cmd+Enter queues into bottom "已备注" chip stack WITHOUT sending and preserves reading scrollTop!
      await act(async () => {
        remarkInput.dispatchEvent(new Event('compositionend', { bubbles: true }));
        remarkInput.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }),
        );
      });
      expect(pmExecSpy).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="inline-remark-popover"]')).toBeNull();
      expect(scrollArea.scrollTop).toBe(180);
      const selTray = container.querySelector('[data-testid="mobile-quote-tray"]') as HTMLElement;
      expect(selTray).toBeTruthy();
      expect(selTray.textContent).toContain('right-swipe quick quote');
      expect(selTray.querySelector('[data-testid="quote-chip-with-reply"]')?.textContent).toBe('已备注');
      const convView = container.querySelector<HTMLElement>('[data-testid="mobile-conversation-view"]')!;
      const composer = container.querySelector<HTMLElement>('[data-testid="mobile-composer"]')!;
      const input = composer.querySelector('textarea')!;
      await act(async () => {
        input.focus();
        Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 118 });
        setNativeTextareaValue(input, 'first\nsecond\nthird');
      });
      expect(input.style.height).toBe('118px');
      expect(convView.style.marginTop).toBe('120px');
      expect(convView.style.marginBottom).toBe('190px');
      expect(composer.style.marginBottom).toBe('0px');
      await act(async () => selTray.querySelector<HTMLButtonElement>('[data-testid="mobile-quote-remove-btn"]')!.click());
      expect(container.querySelector('[data-testid="mobile-quote-tray"]')).toBeNull();
      expect(convView.style.marginTop).toBe('120px');
      expect(convView.style.marginBottom).toBe('190px');
      expect(composer.style.marginBottom).toBe('0px');
    } finally {
      vi.unstubAllGlobals();
      Object.defineProperty(window, 'innerHeight', heightDescriptor);
      if (viewportDescriptor) Object.defineProperty(window, 'visualViewport', viewportDescriptor);
      else Reflect.deleteProperty(window, 'visualViewport');
    }
  });
});
