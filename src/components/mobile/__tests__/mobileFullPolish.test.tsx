import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type {
  HcTerminal,
  LedgerEvent,
  PmRecord,
  PmStatePayload,
  TaskRecord,
} from '../../../bridge/types';
import { clearDraft } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import {
  clearMobileProjectEventsCache,
  clearMobileWorkbenchCache,
  type ExtendedMobileBridge,
  MobileShell,
  resetMobileHostAdapterStore,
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

const LONG_THREAD_TITLE =
  'iOS 端完善引用功能与原生手势体系（边缘右滑返回、Sheet 跟手拖拽、右滑/长按引用）';

function createMockPm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-dudu',
    slug: 'dudu',
    project: 'dudu',
    repo: '/Users/user/repos/dudu',
    pane: 'hc:t4',
    terminal: 't4',
    status: 'idle',
    kind: 'claude',
    model: 'claude-opus-4-6',
    context_tokens: 48_000,
    compact_tokens: 200_000,
    waiting: 0,
    ...overrides,
  };
}

function createMockTaskWithSteps(step1Done = false): TaskRecord {
  return {
    id: 'ios-quote-and-gestures',
    number: 407,
    pm: 'pm-dudu',
    title: LONG_THREAD_TITLE,
    status: step1Done ? 'review' : 'in_progress',
    branch: 'dev/ios-quote-and-gestures',
    base: 'main',
    terminal: 't1t5',
    pane: 'hc:t1t5',
    plan: step1Done
      ? '[x] 完善 iOS 引用闭环与原生手势体系并补单测; [>] 独立代码审查; [ ] 合入 dudu-app main'
      : '[>] 完善 iOS 引用闭环与原生手势体系并补单测; [ ] 独立代码审查; [ ] 合入 dudu-app main',
    subplan: step1Done
      ? '[x] 新建 mobileGestures.ts 手势内核; [x] 完善 iOS 引用闭环（右滑引用/长按菜单/选区引用）'
      : '[x] 新建 mobileGestures.ts 手势内核; [>] 完善 iOS 引用闭环（右滑引用/长按菜单/选区引用）; [ ] 补齐左缘右滑返回',
    latest: 'status=in_progress; Implementing gesture polish',
    log: [
      {
        at: '2026-11-28 12:30:00',
        by: 'hc:t1t5',
        text: 'status=in_progress; Implementing gesture polish',
      },
    ],
  };
}

function createMockEvents(): LedgerEvent[] {
  return [
    {
      at: '2026-11-28 12:00:00',
      seq: 1,
      type: 'user',
      text: '对 dudu-app iOS 端做全链路细致走查与丝滑度打磨',
      msg_id: 'u-polish-1',
    },
    {
      at: '2026-11-28 12:01:00',
      seq: 2,
      type: 'pm',
      by: 'hc:t4',
      text: '已收到，正在系统核查步骤动效、长标题截断、斜滑冲突与线程对话刷新。',
    },
  ];
}

function createWorkerTerminal(): HcTerminal {
  return {
    address: 't1t5',
    title: 'worker-t1t5',
    labels: { task: 'ios-quote-and-gestures' },
    argv: ['agy'],
    cwd: '/Users/user/repos/dudu-app',
    state: 'live',
    status: { state: 'working', text: 'working' },
    created_ms: 1_700_000_000_000,
    agent: 'agy',
  } as unknown as HcTerminal;
}

describe('iOS Full Polish Audit — Steps Motion, Long Title, Diagonal Swipe Cancel, Session Refresh & UX', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  const extBridge = tauriBridge as unknown as Record<string, unknown>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    try {
      localStorage?.clear?.();
    } catch {
      /* ignore */
    }
    resetMobileHostAdapterStore();
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();
    clearDraft('pm:pm-dudu');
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
  });

  async function setupApp(opts: {
    pms?: PmRecord[];
    remoteStates?: Record<string, PmStatePayload>;
    tasks?: TaskRecord[];
    terminals?: HcTerminal[];
    sessionHandler?: () => Promise<unknown>;
  } = {}) {
    const pms = opts.pms ?? [createMockPm()];
    let currentTasks = opts.tasks ?? [createMockTaskWithSteps(false)];
    const terminals = opts.terminals ?? [createWorkerTerminal()];
    const events = createMockEvents();

    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'mac-1', name: 'Mac Studio', url: 'https://mac.ts.net:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'mac-1');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

    if (opts.remoteStates) {
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(opts.remoteStates);
    }

    const pmStateSpy = vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => ({
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms,
      tasks: currentTasks,
      events,
    }));
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals, machines: [] });

    const sessionCalls = { count: 0 };
    const querySpy = vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') {
        return { events, from: 0, offset: 256, earlier: false };
      }
      if (sub === 'log') {
        return {
          entries: [{ n: 1, at: '2026-11-28 12:30:00', by: 'hc:t1t5', text: 'Working on polish' }],
          earlier: 0,
          total: 1,
        };
      }
      if (sub === 'session') {
        sessionCalls.count += 1;
        if (opts.sessionHandler) return opts.sessionHandler();
        return {
          items: [
            { type: 'user', at: '2026-11-28 12:28:00', text: 'Run full iOS polish audit' },
            {
              type: 'text',
              at: '2026-11-28 12:29:00',
              text: 'Auditing iOS gestures, steps, and safe areas.',
            },
          ],
        };
      }
      return { tasks: [], files: [], total: 0, more: false };
    });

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

    return {
      pmStateSpy,
      querySpy,
      sessionCalls,
      setTasks: (next: TaskRecord[]) => {
        currentTasks = next;
      },
    };
  }

  async function enterConversationAndOpenThread() {
    const projCard = container.querySelector(
      '[data-testid="mobile-project-card-pm-dudu"]',
    ) as HTMLButtonElement;
    expect(projCard).toBeTruthy();
    await act(async () => {
      projCard.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const wbBtn = container.querySelector('[data-testid="mobile-workbench-btn"]') as HTMLButtonElement;
    expect(wbBtn).toBeTruthy();
    await act(async () => {
      wbBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const threadRow = container.querySelector(
      '[data-testid="sheet-thread-row-ios-quote-and-gestures"]',
    ) as HTMLButtonElement;
    expect(threadRow).toBeTruthy();
    await act(async () => {
      threadRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('renders strict single-line navbar truncation, full unwrapped body title, concise worker placeholder, and animated steps with smooth substeps toggle & completion micro-pop', async () => {
    vi.useFakeTimers();
    const { setTasks } = await setupApp();
    await enterConversationAndOpenThread();

    // 1. Navbar top bar has fixed single-line height, overflow hidden, bottom border, and strict ellipsis clamping
    const topBar = container.querySelector('[data-testid="workbench-top-bar"]') as HTMLElement;
    const drillTitle = container.querySelector('[data-testid="workbench-drill-title"]') as HTMLElement;
    expect(topBar).toBeTruthy();
    expect(topBar.style.height).toBe('48px');
    expect(topBar.style.overflow).toBe('hidden');
    expect(topBar.style.borderBottom).toContain('var(--m-line)');

    expect(drillTitle).toBeTruthy();
    expect(drillTitle.textContent).toBe(LONG_THREAD_TITLE);
    expect(drillTitle.style.display).toBe('block');
    expect(drillTitle.style.whiteSpace).toBe('nowrap');
    expect(drillTitle.style.overflow).toBe('hidden');
    expect(drillTitle.style.textOverflow).toBe('ellipsis');

    // 2. Body header displays full unwrapped title with inline #407 (no flex hanging indent)
    const fullTitle = container.querySelector('[data-testid="mobile-thread-full-title"]') as HTMLElement;
    expect(fullTitle).toBeTruthy();
    expect(fullTitle.tagName).toBe('H2');
    expect(fullTitle.textContent).toContain('#407');
    expect(fullTitle.textContent).toContain(LONG_THREAD_TITLE);

    // 3. Direct worker composer placeholder stays concise instead of wrapping a 50-char title
    const workerInput = container.querySelector('[data-testid="mobile-worker-input"]') as HTMLTextAreaElement;
    expect(workerInput).toBeTruthy();
    expect(workerInput.placeholder).toContain('t1t5');
    expect(workerInput.placeholder).not.toContain('边缘右滑返回');

    // 4. Doing main step renders orbital arc SVG + breathing core, and doing substep renders breathing glyph
    const doingMainStep = container.querySelector('[data-testid="mobile-step-doing-0"]') as HTMLElement;
    expect(doingMainStep).toBeTruthy();
    expect(doingMainStep.querySelector('.m-step-doing-arc')).toBeTruthy();
    expect(doingMainStep.querySelector('.m-step-doing-core')).toBeTruthy();

    const doingSubstep = container.querySelector('[data-testid="mobile-substep-doing-0-1"]') as HTMLElement;
    expect(doingSubstep).toBeTruthy();
    expect(doingSubstep.className).toContain('m-substep-doing-glyph');

    // 5. Substeps list smoothly collapses and re-expands when toggling the parent step
    const toggleBtn = container.querySelector('[data-testid="mobile-step-toggle-0"]') as HTMLButtonElement;
    const substepsList = container.querySelector('[data-testid="mobile-substeps-list-0"]') as HTMLElement;
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(substepsList.dataset.open).toBe('true');
    expect(substepsList.className).toContain('m-substeps-collapse');

    await act(async () => {
      toggleBtn.click();
    });
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(substepsList.dataset.open).toBe('false');

    await act(async () => {
      toggleBtn.click();
    });
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(substepsList.dataset.open).toBe('true');

    // 6. Verify already-done substep 0-0 starts with justCompleted='false',
    //    and when ledger state polls & updates step 0 from doing -> done, step 0 plays the single-shot micro-pop!
    const doneSub0 = container.querySelector('[data-testid="mobile-substep-done-0-0"]') as HTMLElement;
    expect(doneSub0).toBeTruthy();
    expect(doneSub0.dataset.justCompleted).toBe('false');

    setTasks([createMockTaskWithSteps(true)]);
    // Advance AppProvider's 10s localState polling interval so liveInspectedTask transitions step 0 doing -> done
    await act(async () => {
      vi.advanceTimersByTime(10_500);
      await Promise.resolve();
      await Promise.resolve();
    });
    const newlyDoneStep0 = container.querySelector('[data-testid="mobile-step-done-0"]') as HTMLElement;
    expect(newlyDoneStep0).toBeTruthy();
    expect(newlyDoneStep0.dataset.justCompleted).toBe('true');
    expect(newlyDoneStep0.className).toContain('m-step-done-pop');
  });

  it('preserves a horizontal quote across one pixel of drift and cancels after a vertical scroll', async () => {
    await setupApp();

    const projCard = container.querySelector(
      '[data-testid="mobile-project-card-pm-dudu"]',
    ) as HTMLButtonElement;
    await act(async () => {
      projCard.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const scroller = container.querySelector('[data-testid="mobile-conversation-scroll"]') as HTMLElement;
    const swipeRow = container.querySelector('[data-testid^="mobile-pm-reply-swipe-"]') as HTMLElement;
    expect(scroller).toBeTruthy();
    expect(swipeRow).toBeTruthy();
    const content = swipeRow.querySelector('.m-swipe-msg-content') as HTMLElement;
    const indicator = swipeRow.querySelector('.m-swipe-msg-indicator') as HTMLElement;
    const paragraphEl = swipeRow.querySelector('p') as HTMLElement;

    // 1. Enter swiping phase past arming threshold (dx = 56 >= 44)
    await act(async () => {
      paragraphEl.dispatchEvent(createTouchEvent('touchstart', [{ clientX: 80, clientY: 220 }], 100));
      paragraphEl.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 136, clientY: 226 }], 140));
    });
    expect(swipeRow.dataset.swipingQuote).toBe('true');
    expect(indicator.dataset.armed).toBe('true');
    expect(content.style.transform).toContain('translate3d(');

    scroller.scrollTop += 1;
    await act(async () => { scroller.dispatchEvent(new Event('scroll')); });
    expect(swipeRow.dataset.swipingQuote).toBe('true');
    scroller.scrollTop += 24;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(swipeRow.dataset.swipingQuote).toBeUndefined();
    expect(indicator.dataset.armed).toBe('false');
    expect(content.style.transform).toBe('translate3d(0, 0, 0)');

    // 3. Continuing the same finger drag + releasing must NOT re-enter swiping or push a quote!
    await act(async () => {
      paragraphEl.dispatchEvent(createTouchEvent('touchmove', [{ clientX: 170, clientY: 250 }], 180));
      paragraphEl.dispatchEvent(createTouchEvent('touchend', [{ clientX: 170, clientY: 250 }], 210));
    });
    expect(swipeRow.dataset.swipingQuote).toBeUndefined();
    expect(container.querySelector('[data-testid="mobile-quote-tray"]')).toBeNull();
  });

  it('shows thread Conversation tab error with retry instead of swallowing errors, and auto-refreshes live thread session on interval', async () => {
    vi.useFakeTimers();

    let attempt = 0;
    const { sessionCalls } = await setupApp({
      sessionHandler: async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error('daemon timeout: session stream unavailable');
        }
        if (attempt === 2) {
          return {
            items: [
              { type: 'user', at: '2026-11-28 12:28:00', text: 'Initial worker prompt' },
              { type: 'text', at: '2026-11-28 12:29:00', text: 'First assistant update' },
            ],
          };
        }
        if (attempt === 3) {
          return {
            items: [
              { type: 'user', at: '2026-11-28 12:28:00', text: 'Initial worker prompt' },
              { type: 'text', at: '2026-11-28 12:29:00', text: 'First assistant update' },
              {
                type: 'text',
                at: '2026-11-28 12:30:00',
                text: 'Second streamed assistant update',
              },
            ],
          };
        }
        throw new Error('transient refresh glitch');
      },
    });

    await enterConversationAndOpenThread();

    // 1. Initial failure displays clear error card + Retry button instead of fake "暂无会话转写记录"
    const errBox = container.querySelector('[data-testid="mobile-thread-session-error"]') as HTMLElement;
    expect(errBox).toBeTruthy();
    expect(errBox.textContent).toContain('daemon timeout: session stream unavailable');
    expect(container.textContent).not.toContain('暂无会话转写记录');

    // 2. Clicking Retry loads the worker transcript cleanly
    const retryBtn = container.querySelector(
      '[data-testid="mobile-thread-session-retry"]',
    ) as HTMLButtonElement;
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="mobile-thread-session-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="mobile-thread-detail"]')?.textContent).toContain(
      'First assistant update',
    );

    // 3. Live thread auto-refresh interval pulls newly streamed turns without clearing existing content
    const callsBeforePoll = sessionCalls.count;
    await act(async () => {
      vi.advanceTimersByTime(4100);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sessionCalls.count).toBeGreaterThan(callsBeforePoll);
    expect(container.querySelector('[data-testid="mobile-thread-detail"]')?.textContent).toContain(
      'Second streamed assistant update',
    );

    // 4. Subsequent transient poll error shows inline retry banner WITHOUT wiping loaded turns
    await act(async () => {
      vi.advanceTimersByTime(4100);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="mobile-thread-session-error"]')?.textContent).toContain(
      'transient refresh glitch',
    );
    expect(container.querySelector('[data-testid="mobile-thread-detail"]')?.textContent).toContain(
      'Second streamed assistant update',
    );
  });

  it('applies tactile press classes on Inbox rows/pills/remote badge, lifts Quick-Dispatch above soft keyboard, and uses 16px search inputs in Workbench Sheet', async () => {
    const vvListeners = new Map<string, Set<() => void>>();
    const mockVv = {
      height: 844,
      offsetTop: 0,
      addEventListener: (ev: string, fn: () => void) => {
        if (!vvListeners.has(ev)) vvListeners.set(ev, new Set());
        vvListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        vvListeners.get(ev)?.delete(fn);
      },
    };
    const origInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
    Object.defineProperty(window, 'visualViewport', { value: mockVv, configurable: true });

    try {
      await setupApp({
        pms: [],
        tasks: [],
        remoteStates: {
          'mbp-pro-max': {
            home: '/Users/user/.dudu',
            lang: 'zh',
            pms: [
              createMockPm({
                name: 'pm-dudu',
                slug: 'dudu',
                project: 'dudu',
              }),
            ],
            tasks: [createMockTaskWithSteps(false)],
            events: createMockEvents(),
          },
        },
      });

      // Inbox filter pill, project row, and remote machine badge polish
      const filterAll = container.querySelector('[data-testid="inbox-filter-all"]') as HTMLElement;
      expect(filterAll.className).toContain('m-press-pill');

      const projCard = container.querySelector(
        '[data-testid="mobile-project-card-mbp-pro-max/pm-dudu"]',
      ) as HTMLElement;
      expect(projCard.className).toContain('m-press-row');

      const machineBadge = container.querySelector(
        '[data-testid="mobile-machine-badge-mbp-pro-max/pm-dudu"]',
      ) as HTMLElement;
      expect(machineBadge).toBeTruthy();
      expect(machineBadge.style.textOverflow).toBe('ellipsis');
      expect(machineBadge.style.whiteSpace).toBe('nowrap');

      // Open Inbox Quick-Dispatch sheet and simulate soft keyboard rising 320px
      const quickPill = container.querySelector(
        '[data-testid="inbox-quick-composer-pill"]',
      ) as HTMLButtonElement;
      expect(quickPill.className).toContain('m-press-cta');
      await act(async () => {
        quickPill.click();
      });
      const quickSheet = container.querySelector(
        '[data-testid="inbox-quick-dispatch-sheet"]',
      ) as HTMLElement;
      expect(quickSheet).toBeTruthy();

      await act(async () => {
        mockVv.height = 524; // 320px keyboard
        for (const fn of vvListeners.get('resize') ?? []) fn();
      });
      const quickSurface = quickSheet.querySelector('.m-sheet--entering') as HTMLElement;
      expect(quickSheet.style.top).toBe('0px');
      expect(quickSheet.style.bottom).toBe('320px');
      expect(quickSurface.style.margin).toBe('0px 10px 10px');

      // Dismiss quick sheet, enter conversation, open workbench sheet, check 16px search input (no iOS auto-zoom)
      await act(async () => {
        (quickSheet.querySelector('.m-scrim--entering') as HTMLElement).click();
      });
      await act(async () => {
        projCard.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      const wbBtn = container.querySelector('[data-testid="mobile-workbench-btn"]') as HTMLButtonElement;
      await act(async () => {
        wbBtn.click();
        await Promise.resolve();
      });
      const searchInput = container.querySelector(
        '[data-testid="workbench-layer-index"] input[type="text"]',
      ) as HTMLInputElement;
      expect(searchInput).toBeTruthy();
      expect(searchInput.style.fontSize).toBe('16px');
    } finally {
      Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true });
    }
  });

  it('does not run 4s session polling on closed (done/merged) threads without live terminals, and skips overlapping polls while in-flight', async () => {
    vi.useFakeTimers();

    // Case 1: Closed (`merged`) task with no live terminal -> initial load runs once, 4s polling stays off!
    const closedTask: TaskRecord = {
      ...createMockTaskWithSteps(true),
      id: 'closed-merged-task',
      status: 'merged',
      terminal: undefined,
      pane: undefined,
      session: 'sess-closed-1',
    };
    const closedSetup = await setupApp({
      tasks: [closedTask],
      terminals: [],
    });

    const projCard = container.querySelector(
      '[data-testid="mobile-project-card-pm-dudu"]',
    ) as HTMLButtonElement;
    await act(async () => {
      projCard.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const wbBtn = container.querySelector('[data-testid="mobile-workbench-btn"]') as HTMLButtonElement;
    await act(async () => {
      wbBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const finishedToggle = container.querySelector(
      '[data-testid="mobile-threads-finished-toggle"]',
    ) as HTMLButtonElement;
    expect(finishedToggle).toBeTruthy();
    await act(async () => {
      finishedToggle.click();
      await Promise.resolve();
    });
    const closedRow = container.querySelector(
      '[data-testid="sheet-thread-row-closed-merged-task"]',
    ) as HTMLButtonElement;
    expect(closedRow).toBeTruthy();
    await act(async () => {
      closedRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const initialClosedCalls = closedSetup.sessionCalls.count;
    expect(initialClosedCalls).toBeGreaterThanOrEqual(1);

    await act(async () => {
      vi.advanceTimersByTime(12_500);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(closedSetup.sessionCalls.count).toBe(initialClosedCalls);

    // Unmount before Case 2
    await act(async () => {
      root?.unmount();
      root = null;
    });
    clearMobileWorkbenchCache();

    // Case 2: Live thread with slow in-flight session request skips overlapping 4s poll ticks until it settles
    let resolveSlowPoll: ((val: unknown) => void) | null = null;
    let callIdx = 0;
    const liveSetup = await setupApp({
      sessionHandler: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            items: [{ type: 'text', at: '2026-11-28 12:29:00', text: 'Initial live turn' }],
          };
        }
        if (callIdx === 2) {
          return new Promise((resolve) => {
            resolveSlowPoll = resolve;
          });
        }
        return {
          items: [
            { type: 'text', at: '2026-11-28 12:29:00', text: 'Initial live turn' },
            { type: 'text', at: '2026-11-28 12:30:00', text: 'After inflight settled' },
          ],
        };
      },
    });

    await enterConversationAndOpenThread();
    expect(liveSetup.sessionCalls.count).toBe(1);

    // 1st poll tick at 4s starts slow request #2 (now in-flight)
    await act(async () => {
      vi.advanceTimersByTime(4100);
      await Promise.resolve();
    });
    expect(liveSetup.sessionCalls.count).toBe(2);
    expect(resolveSlowPoll).toBeTruthy();

    // While request #2 is still pending, advancing 8s (two more 4s ticks) must NOT overlap!
    await act(async () => {
      vi.advanceTimersByTime(8200);
      await Promise.resolve();
    });
    expect(liveSetup.sessionCalls.count).toBe(2);

    // Resolve slow request #2 -> next 4s tick resumes cleanly!
    await act(async () => {
      resolveSlowPoll?.({
        items: [{ type: 'text', at: '2026-11-28 12:29:30', text: 'Slow poll resolved' }],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(4100);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(liveSetup.sessionCalls.count).toBe(3);
    expect(container.querySelector('[data-testid="mobile-thread-detail"]')?.textContent).toContain(
      'After inflight settled',
    );
  });
});
