// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type {
  HcMachine,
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
  MobileShell,
  resetMobileHostAdapterStore,
} from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function setNativeInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function dispatchTouch(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  x: number,
  y: number,
): void {
  const touch = { clientX: x, clientY: y, identifier: 1, target };
  const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & {
    touches: unknown[];
    changedTouches: unknown[];
  };
  ev.touches = type === 'touchend' || type === 'touchcancel' ? [] : [touch];
  ev.changedTouches = [touch];
  target.dispatchEvent(ev);
}

function createLocalState(): PmStatePayload {
  const pms: PmRecord[] = [
    {
      name: 'pm-alpha',
      slug: 'alpha',
      project: 'alpha',
      repo: '/workspace/services/alpha-api',
      folders: [
        { path: '/workspace/services/alpha-api', alias: 'alpha-api', git: true, default_branch: 'main', exists: true },
        { path: '/workspace/packages/shared-kit', alias: 'shared-kit', git: true, default_branch: 'main', exists: true },
      ],
      pane: 'hc:t1',
      terminal: 't1',
      status: 'idle',
      kind: 'claude',
      model: 'claude-opus-4-6',
    },
  ];

  const tasks: TaskRecord[] = [
    {
      id: 'alpha-auth',
      number: 42,
      pm: 'pm-alpha',
      title: 'Rotate Ed25519 signing keys',
      status: 'in_progress',
      branch: 'feat/ed25519-rotate',
      base: 'main',
      latest: 'status=in_progress; Implementing key verifier',
    },
  ];

  return {
    home: '/tmp/dudu-search-test',
    lang: 'zh',
    pms,
    tasks,
    events: [],
  };
}

function createRemoteStates(): Record<string, PmStatePayload> {
  return {
    'remote-a': {
      home: '/srv/dudu-remote',
      lang: 'zh',
      pms: [
        {
          name: 'pm-beta',
          slug: 'beta',
          project: 'beta',
          repo: '/srv/repos/beta-web',
          pane: 'hc:t2',
          terminal: 't2',
          status: 'working',
          kind: 'codex',
          model: 'gpt-5.4',
        },
      ],
      tasks: [
        {
          id: 'beta-search',
          number: 77,
          pm: 'pm-beta',
          title: 'Mobile inbox global search',
          status: 'review',
          branch: 'feat/mobile-search',
          base: 'main',
          latest: 'status=review; Ready for verification',
        },
      ],
      events: [],
    },
  };
}

function createSampleMachines(): HcMachine[] {
  return [
    {
      name: 'remote-a',
      target: 'ssh:remote-a',
      id: 'm-remote-a',
      host: '10.20.30.88',
      version: '1.0.0',
      state: 'connected',
    },
  ];
}

function createSampleTerminals(): HcTerminal[] {
  return [
    {
      address: 't1',
      state: 'live',
      labels: {},
      argv: ['claude'],
      cwd: '/workspace/services/alpha-api',
      created_ms: 1700000000000,
      status: { state: 'idle', kind: 'claude' },
    },
    {
      address: 'remote-a/t2',
      state: 'live',
      labels: {},
      argv: ['codex'],
      cwd: '/srv/repos/beta-web',
      created_ms: 1700000000000,
      status: { state: 'working', kind: 'codex' },
    },
  ];
}

async function flush(ms = 30): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

describe('Mobile Search (Home Global Search & PM Conversation History Search)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  const extBridge = tauriBridge as unknown as Record<string, unknown>;
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    try {
      if (typeof localStorage !== 'undefined' && typeof localStorage?.clear === 'function') {
        localStorage.clear();
      }
    } catch {
      /* ignore Node localStorage stub */
    }
    resetMobileHostAdapterStore();
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();
    clearDraft('pm:pm-alpha');
    clearDraft('pm:remote-a/pm-beta');
    vi.restoreAllMocks();
    HTMLElement.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });

    delete extBridge.listRemoteHosts;
    delete extBridge.getActiveHostId;
    delete extBridge.setActiveHostId;
    delete extBridge.getConnectionStatus;
    delete extBridge.onConnectionStatusChange;
    delete extBridge.pmTokens;

    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(createRemoteStates());
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: createSampleTerminals(),
      machines: createSampleMachines(),
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(createLocalState());
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  });

  function installPairedHosts(
    hosts = [
      { id: 'host-a', name: 'host-a', url: 'https://host-a.example.test', pairedAt: 1 },
      { id: 'host-b', name: 'host-b', url: 'https://host-b.example.test', pairedAt: 2 },
    ],
  ) {
    let activeId = hosts[0].id;
    extBridge.listRemoteHosts = vi.fn(async () => hosts);
    extBridge.getActiveHostId = vi.fn(async () => activeId);
    extBridge.setActiveHostId = vi.fn(async (id: string) => {
      activeId = id;
    });
    extBridge.getConnectionStatus = vi.fn(async () => 'connected');
    extBridge.onConnectionStatusChange = vi.fn(() => () => {});
    extBridge.pmTokens = vi.fn(async () => ({ version: 1, projects: {} }));
    return {
      getActiveId: () => activeId,
    };
  }

  async function mountMobileShell() {
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush(60);
  }

  it('searches projects by name/folder/host on Home, jumps straight to PM conversation, and clears search state', async () => {
    installPairedHosts();
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: [
        { at: '2026-12-05 09:00:00', type: 'user', text: 'hello alpha', seq: 1 },
        { at: '2026-12-05 09:01:00', type: 'pm', text: 'ready on alpha', seq: 2 },
      ],
      from: 0,
      offset: 100,
      earlier: false,
    });

    await mountMobileShell();

    const searchInput = container.querySelector<HTMLInputElement>('[data-testid="mobile-home-search-input"]');
    expect(searchInput).not.toBeNull();
    // Strictly 16px to prevent iOS WKWebView auto-zoom
    expect(searchInput?.style.fontSize).toBe('16px');

    // Search by workspace folder path
    await act(async () => {
      searchInput!.focus();
      setNativeInputValue(searchInput!, 'shared-kit');
    });
    expect(container.querySelector('[data-testid="mobile-home-search-projects"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mobile-home-search-project-pm-alpha"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mobile-home-search-project-remote-a/pm-beta"]')).toBeNull();

    // Search by remote host IP/name
    await act(async () => {
      setNativeInputValue(searchInput!, '10.20.30.88');
    });
    const betaRow = container.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-home-search-project-remote-a/pm-beta"]',
    );
    expect(betaRow).not.toBeNull();

    // Tap project -> lands on PM conversation
    await act(async () => {
      betaRow!.click();
    });
    await flush(50);

    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mobile-conv-project-pill"]')?.textContent).toContain('beta');

    // Return to Home -> zero residual search state
    const backBtn = container.querySelector<HTMLButtonElement>('[data-testid="mobile-back-btn"]');
    await act(async () => {
      backBtn!.click();
    });
    await flush(30);

    const homeInputAfter = container.querySelector<HTMLInputElement>('[data-testid="mobile-home-search-input"]');
    expect(homeInputAfter?.value).toBe('');
    expect(container.querySelector('[data-testid="mobile-home-search-results"]')).toBeNull();
  });

  it('searches cross-project threads by #number, title, and branch on Home and opens the target thread detail', async () => {
    installPairedHosts();
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') {
        return { events: [], from: 0, offset: 0, earlier: false };
      }
      if (sub === 'tasks') {
        return { tasks: [] };
      }
      return { files: [] };
    });

    await mountMobileShell();

    const searchInput = container.querySelector<HTMLInputElement>('[data-testid="mobile-home-search-input"]')!;

    // Search by #number across projects
    await act(async () => {
      searchInput.focus();
      setNativeInputValue(searchInput, '#77');
    });
    expect(container.querySelector('[data-testid="mobile-home-search-threads"]')).not.toBeNull();
    const threadHit77 = container.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-home-search-thread-remote-a/beta-search"]',
    );
    expect(threadHit77).not.toBeNull();
    expect(threadHit77?.textContent).toContain('#77');
    expect(threadHit77?.textContent).toContain('beta');

    // Search by branch name
    await act(async () => {
      setNativeInputValue(searchInput, 'ed25519-rotate');
    });
    const threadHit42 = container.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-home-search-thread-alpha-auth"]',
    );
    expect(threadHit42).not.toBeNull();
    expect(threadHit42?.textContent).toContain('#42');

    // Click thread -> switches to pm-alpha and opens workbench sheet directly on alpha-auth thread detail
    await act(async () => {
      threadHit42!.click();
    });
    await flush(80);

    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mobile-conv-project-pill"]')?.textContent).toContain('alpha');
    expect(container.querySelector('[data-testid="mobile-workbench-sheet"]')).not.toBeNull();
    expect(container.textContent).toContain('Rotate Ed25519 signing keys');
  });

  it('prioritizes dismissing Home search on back gesture (Android back & iOS left-edge swipe) with zero residue', async () => {
    installPairedHosts();
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], from: 0, offset: 0, earlier: false });

    await mountMobileShell();

    const homeView = container.querySelector<HTMLElement>('[data-testid="mobile-home-view"]')!;
    const searchInput = container.querySelector<HTMLInputElement>('[data-testid="mobile-home-search-input"]')!;

    // 1. Android system back closes Home search first
    await act(async () => {
      searchInput.focus();
      setNativeInputValue(searchInput, 'alpha');
    });
    expect(homeView.dataset.homeSearchActive).toBe('true');
    expect(container.querySelector('[data-testid="mobile-home-search-results"]')).not.toBeNull();

    const handleBack = (window as unknown as { __DUDU_HANDLE_BACK__?: () => boolean }).__DUDU_HANDLE_BACK__;
    expect(typeof handleBack).toBe('function');
    let handled = false;
    await act(async () => {
      handled = Boolean(handleBack?.());
    });
    expect(handled).toBe(true);
    expect(homeView.dataset.homeSearchActive).toBe('false');
    expect(searchInput.value).toBe('');
    expect(container.querySelector('[data-testid="mobile-home-search-results"]')).toBeNull();

    // 2. iOS left-edge swipe right dismisses Home search cleanly
    await act(async () => {
      searchInput.focus();
      setNativeInputValue(searchInput, 'beta');
    });
    expect(homeView.dataset.homeSearchActive).toBe('true');

    await act(async () => {
      dispatchTouch(homeView, 'touchstart', 10, 260);
      dispatchTouch(homeView, 'touchmove', 170, 265);
      dispatchTouch(homeView, 'touchend', 170, 265);
    });
    expect(homeView.dataset.homeSearchActive).toBe('false');
    expect(searchInput.value).toBe('');
  });

  it('searches loaded + earlier (--before) conversation history with debounce, cancellation, hit stepping, auto-unfold, highlighting, and back-gesture dismissal', async () => {
    installPairedHosts();

    const longFoldableReply = [
      'First summary line about release notes.',
      ...Array.from({ length: 18 }, (_, i) => `Detail line ${i + 1} covering architecture notes.`),
      'Critical nebula token checkpoint verified in folded reply.',
    ].join('\n');

    const recentEvents: LedgerEvent[] = [
      { at: '2026-12-05 09:05:00', type: 'user', text: 'Please check the folded report.', seq: 10 },
      { at: '2026-12-05 09:06:00', type: 'pm', by: 'hc:t1', text: longFoldableReply, seq: 11 },
      { at: '2026-12-05 09:08:00', type: 'user', text: 'Latest nebula deployment confirmed.', seq: 12 },
      { at: '2026-12-05 09:09:00', type: 'pm', by: 'hc:t1', text: 'All green on latest build.', seq: 13 },
    ];

    const earlierEvents: LedgerEvent[] = [
      { at: '2026-12-05 08:10:00', type: 'user', text: 'Kick off nebula migration plan.', seq: 1 },
      { at: '2026-12-05 08:12:00', type: 'pm', by: 'hc:t1', text: 'Initial draft saved.', seq: 2 },
    ];

    let beforeCallCount = 0;
    const querySpy = vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'events') {
        if (args.includes('--before')) {
          beforeCallCount += 1;
          return {
            events: earlierEvents,
            from: 0,
            offset: 500,
            earlier: false,
          };
        }
        return {
          events: recentEvents,
          from: 500,
          offset: 1200,
          earlier: true,
        };
      }
      return { files: [] };
    });

    await mountMobileShell();

    // Open alpha project
    const alphaCard = container.querySelector<HTMLElement>('[data-testid="mobile-project-card-pm-alpha"]')!;
    await act(async () => {
      alphaCard.click();
    });
    await flush(60);

    // Open inline conversation search via restrained header search button
    const convSearchBtn = container.querySelector<HTMLButtonElement>('[data-testid="mobile-conv-search-btn"]')!;
    expect(convSearchBtn).not.toBeNull();
    await act(async () => {
      convSearchBtn.click();
    });
    await flush(30);

    const convInput = container.querySelector<HTMLInputElement>('[data-testid="mobile-conv-search-input"]')!;
    expect(convInput).not.toBeNull();
    expect(convInput.style.fontSize).toBe('16px');

    // Type rapidly: first query should be debounced away without triggering --before
    await act(async () => {
      setNativeInputValue(convInput, 'neb');
    });
    await flush(60);
    expect(beforeCallCount).toBe(0);

    await act(async () => {
      setNativeInputValue(convInput, 'nebula');
    });
    // Wait for debounce (180ms) + async --before earlier page fetch
    await flush(280);

    expect(beforeCallCount).toBe(1);
    expect(querySpy).toHaveBeenCalledWith('events', ['alpha', '--before', '500', '--limit', '200'], null);

    // 3 matches total: seq 1 (earlier user), seq 11 (folded PM reply), seq 12 (recent user)
    const countEl = container.querySelector('[data-testid="mobile-conv-search-count"]')!;
    expect(countEl.textContent).toBe('3/3');

    // Highlighted <mark> elements appear in conversation body
    const activeMarks = container.querySelectorAll('mark[data-search-mark="active"]');
    expect(activeMarks.length).toBeGreaterThan(0);

    // Step to previous hit (3/3 -> 2/3, which is the folded PM reply -> must auto-unfold and highlight!)
    const prevBtn = container.querySelector<HTMLButtonElement>('[data-testid="mobile-conv-search-prev"]')!;
    const nextBtn = container.querySelector<HTMLButtonElement>('[data-testid="mobile-conv-search-next"]')!;
    await act(async () => {
      prevBtn.click();
    });
    await flush(40);
    expect(countEl.textContent).toBe('2/3');
    expect(container.textContent).toContain('Critical nebula token checkpoint verified');

    // Step to previous hit again (2/3 -> 1/3, earlier history message)
    await act(async () => {
      prevBtn.click();
    });
    await flush(40);
    expect(countEl.textContent).toBe('1/3');
    expect(container.textContent).toContain('Kick off nebula migration plan.');

    // Step forward (1/3 -> 2/3)
    await act(async () => {
      nextBtn.click();
    });
    await flush(40);
    expect(countEl.textContent).toBe('2/3');

    // Back gesture closes conversation search FIRST without popping back to Home
    const handleBack = (window as unknown as { __DUDU_HANDLE_BACK__?: () => boolean }).__DUDU_HANDLE_BACK__;
    await act(async () => {
      expect(handleBack?.()).toBe(true);
    });
    await flush(30);
    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mobile-conv-search-bar"]')).toBeNull();
    expect(container.querySelectorAll('mark[data-search-mark]').length).toBe(0);

    // Re-open search and verify iOS left-edge swipe dismisses search first without popping screen
    await act(async () => {
      convSearchBtn.click();
    });
    await flush(20);
    const convView = container.querySelector<HTMLElement>('[data-testid="mobile-conversation-view"]')!;
    expect(convView.dataset.convSearchOpen).toBe('true');

    await act(async () => {
      dispatchTouch(convView, 'touchstart', 10, 300);
      dispatchTouch(convView, 'touchmove', 175, 304);
      dispatchTouch(convView, 'touchend', 175, 304);
    });
    await flush(30);
    expect(container.querySelector('[data-testid="mobile-conversation-view"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mobile-conv-search-bar"]')).toBeNull();

    // Subsequent back now navigates to Home
    await act(async () => {
      expect(handleBack?.()).toBe(true);
    });
    await flush(30);
    expect(container.querySelector('[data-testid="mobile-home-view"]')).not.toBeNull();
  });

  it('cancels stale earlier-history pagination when closing search mid-flight and resets search on project/host switch', async () => {
    installPairedHosts();

    let resolveFirstBefore: ((val: unknown) => void) | null = null;
    let beforeCalls = 0;

    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation((sub, args = []) => {
      if (sub === 'events') {
        if (args.includes('--before')) {
          beforeCalls += 1;
          if (beforeCalls === 1) {
            return new Promise((resolve) => {
              resolveFirstBefore = resolve;
            });
          }
          return Promise.resolve({ events: [], from: 0, offset: 0, earlier: false });
        }
        return Promise.resolve({
          events: [{ at: '2026-12-05 09:00:00', type: 'pm', text: 'Recent status line', seq: 20 }],
          from: 1000,
          offset: 2000,
          earlier: true,
        });
      }
      return Promise.resolve({ files: [] });
    });

    await mountMobileShell();

    // Open alpha and start searching
    await act(async () => {
      container.querySelector<HTMLElement>('[data-testid="mobile-project-card-pm-alpha"]')!.click();
    });
    await flush(60);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-conv-search-btn"]')!.click();
    });
    await flush(20);

    const convInput = container.querySelector<HTMLInputElement>('[data-testid="mobile-conv-search-input"]')!;
    await act(async () => {
      setNativeInputValue(convInput, 'older-term');
    });
    await flush(240);
    expect(beforeCalls).toBe(1);
    expect(resolveFirstBefore).not.toBeNull();

    // Close search BEFORE first --before page finishes -> loop must NOT issue a 2nd --before page!
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-conv-search-close"]')!.click();
    });
    await act(async () => {
      resolveFirstBefore?.({
        events: [{ at: '2026-12-05 08:00:00', type: 'pm', text: 'Page 1 older-term', seq: 5 }],
        from: 500,
        offset: 1000,
        earlier: true,
      });
    });
    await flush(80);
    expect(beforeCalls).toBe(1);
    expect(container.querySelector('[data-testid="mobile-conv-search-bar"]')).toBeNull();

    // Re-open search, then switch project via deep link -> search state must clear cleanly
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-conv-search-btn"]')!.click();
    });
    await flush(20);
    expect(container.querySelector('[data-testid="mobile-conv-search-bar"]')).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('dudu:deep-link', {
          detail: 'dudu://open?project=beta&machine=remote-a',
        }),
      );
    });
    await flush(60);
    expect(container.querySelector('[data-testid="mobile-conv-project-pill"]')?.textContent).toContain('beta');
    expect(container.querySelector('[data-testid="mobile-conv-search-bar"]')).toBeNull();

    // Return to Home, type in Home search, switch host -> Home search must clear cleanly
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-back-btn"]')!.click();
    });
    await flush(40);

    const homeInput = container.querySelector<HTMLInputElement>('[data-testid="mobile-home-search-input"]')!;
    await act(async () => {
      homeInput.focus();
      setNativeInputValue(homeInput, 'alpha');
    });
    expect(container.querySelector('[data-testid="mobile-home-search-results"]')).not.toBeNull();

    // Open host switcher and switch to host-b -> Home search must clear cleanly
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="active-host-pill"]')!.click();
    });
    await flush(40);
    const hostBBtn = container.querySelector<HTMLButtonElement>('[data-testid="select-host-host-b"]');
    expect(hostBBtn).not.toBeNull();
    await act(async () => {
      hostBBtn!.click();
    });
    await flush(80);
    const resetInput = container.querySelector<HTMLInputElement>('[data-testid="mobile-home-search-input"]');
    expect(resetInput).not.toBeNull();
    expect(resetInput?.value).toBe('');
    expect(container.querySelector('[data-testid="mobile-home-search-results"]')).toBeNull();
  });

  it('does not snap conversation stream back to bottom on keyboard resize while viewing a search hit', async () => {
    installPairedHosts();
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: [
        { at: '2026-12-05 08:00:00', type: 'user', text: 'Earlier target keyword alpha-hit', seq: 1 },
        { at: '2026-12-05 09:00:00', type: 'pm', by: 'hc:t1', text: 'Latest message at bottom', seq: 2 },
      ],
      from: 0,
      offset: 200,
      earlier: false,
    });

    const vvListeners = new Map<string, Set<EventListener>>();
    const mockVv = {
      height: 844,
      offsetTop: 0,
      pageTop: 0,
      addEventListener: (ev: string, fn: EventListener) => {
        if (!vvListeners.has(ev)) vvListeners.set(ev, new Set());
        vvListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: EventListener) => {
        vvListeners.get(ev)?.delete(fn);
      },
    };
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: mockVv });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });

    await mountMobileShell();

    await act(async () => {
      container.querySelector<HTMLElement>('[data-testid="mobile-project-card-pm-alpha"]')!.click();
    });
    await flush(60);

    const scroller = container.querySelector<HTMLDivElement>('[data-testid="mobile-conversation-scroll"]')!;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2400 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-conv-search-btn"]')!.click();
    });
    await flush(20);

    const convInput = container.querySelector<HTMLInputElement>('[data-testid="mobile-conv-search-input"]')!;
    await act(async () => {
      setNativeInputValue(convInput, 'alpha-hit');
    });
    await flush(240);

    // Simulate user scrolled to the earlier search hit at scrollTop=180
    scroller.scrollTop = 180;

    // Simulate iOS soft keyboard opening (visualViewport shrinks by 320px)
    await act(async () => {
      mockVv.height = 524;
      for (const fn of vvListeners.get('resize') ?? []) {
        fn(new Event('resize'));
      }
    });
    await flush(40);

    // Must NOT snap back to bottom (2400) while search hit is active
    expect(scroller.scrollTop).toBe(180);

    Object.defineProperty(window, 'visualViewport', { configurable: true, value: undefined });
  });

  it('groups back button and project pill left-aligned with ellipsis truncation without squeezing right actions', async () => {
    installPairedHosts();
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: [
        { at: '2026-12-05 09:00:00', type: 'pm', by: 'hc:t1', text: 'Ready', seq: 1 },
      ],
      from: 0,
      offset: 80,
      earlier: false,
    });

    await mountMobileShell();
    await act(async () => {
      container.querySelector<HTMLElement>('[data-testid="mobile-project-card-pm-alpha"]')!.click();
    });
    await flush(60);

    const header = container.querySelector<HTMLElement>('[data-testid="mobile-conversation-header"]')!;
    const leading = container.querySelector<HTMLElement>('[data-testid="mobile-conv-header-leading"]')!;
    const actions = container.querySelector<HTMLElement>('[data-testid="mobile-conv-header-actions"]')!;
    const backBtn = container.querySelector<HTMLButtonElement>('[data-testid="mobile-back-btn"]')!;
    const projectPill = container.querySelector<HTMLButtonElement>('[data-testid="mobile-conv-project-pill"]')!;
    const projectTitle = container.querySelector<HTMLElement>('[data-testid="mobile-conv-project-title"]')!;

    expect(header.children).toHaveLength(2);
    expect(header.children[0]).toBe(leading);
    expect(header.children[1]).toBe(actions);
    expect(leading.contains(backBtn)).toBe(true);
    expect(leading.contains(projectPill)).toBe(true);
    expect(leading.style.gap).toBe('8px');
    expect(leading.style.minWidth).toMatch(/^0(px)?$/);
    expect(projectPill.style.minWidth).toMatch(/^0(px)?$/);
    expect(projectPill.style.maxWidth).toBe('100%');
    expect(projectPill.style.overflow).toBe('hidden');
    expect(projectTitle.style.textOverflow).toBe('ellipsis');
    expect(projectTitle.style.whiteSpace).toBe('nowrap');
    expect(actions.style.gap).toBe('6px');
    expect(actions.style.flexShrink).toBe('0');
    expect(actions.querySelector('[data-testid="mobile-conv-search-btn"]')).not.toBeNull();
    expect(actions.querySelector('[data-testid="mobile-terminal-btn"]')).not.toBeNull();
    expect(actions.querySelector('[data-testid="mobile-tokens-btn"]')).not.toBeNull();
  });
});
