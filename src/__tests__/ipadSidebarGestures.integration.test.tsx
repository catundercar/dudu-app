// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../bridge/tauri';
import type { PmRecord, PmStatePayload, QuickSessionRecord, TaskRecord } from '../bridge/types';
import { App } from '../App';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', {
    value: width,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(window, 'innerHeight', {
    value: height,
    writable: true,
    configurable: true,
  });
}

function setUserAgent(ua: string, maxTouchPoints = 5): void {
  Object.defineProperty(navigator, 'userAgent', {
    value: ua,
    configurable: true,
  });
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value: maxTouchPoints,
    configurable: true,
  });
}

function makeTouchEvent(
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  coords: Array<{ clientX: number; clientY: number; identifier?: number }>,
  timeStamp: number,
): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  const touchList = coords.map((c, idx) => ({
    identifier: c.identifier ?? idx + 1,
    clientX: c.clientX,
    clientY: c.clientY,
    pageX: c.clientX,
    pageY: c.clientY,
    screenX: c.clientX,
    screenY: c.clientY,
  }));
  const touches = type === 'touchend' || type === 'touchcancel' ? [] : touchList;
  Object.defineProperty(ev, 'touches', { value: touches, configurable: true });
  Object.defineProperty(ev, 'changedTouches', { value: touchList, configurable: true });
  Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  return ev;
}

function dispatchSwipe(
  target: Element,
  points: Array<{ x: number; y: number; t: number }>,
  opts: { cancel?: boolean } = {},
): void {
  const [first, ...rest] = points;
  target.dispatchEvent(
    makeTouchEvent('touchstart', [{ clientX: first.x, clientY: first.y, identifier: 1 }], first.t),
  );
  for (const pt of rest) {
    target.dispatchEvent(
      makeTouchEvent('touchmove', [{ clientX: pt.x, clientY: pt.y, identifier: 1 }], pt.t),
    );
  }
  const last = points[points.length - 1];
  target.dispatchEvent(
    makeTouchEvent(
      opts.cancel ? 'touchcancel' : 'touchend',
      [{ clientX: last.x, clientY: last.y, identifier: 1 }],
      last.t + 8,
    ),
  );
}

async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function waitMs(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, ms));
  });
}

function createSampleState(): PmStatePayload {
  const pm: PmRecord = {
    name: 'pm-demo',
    slug: 'demo',
    project: 'demo',
    repo: '/workspace/demo-repo',
    pane: 'hc:demo1',
    terminal: 'demo1',
    status: 'working',
    kind: 'claude',
    model: 'claude-sonnet-4-6',
    context_tokens: 30_000,
    compact_tokens: 200_000,
    waiting: 0,
  };
  const task: TaskRecord = {
    id: 'ipad-gestures',
    number: 101,
    pm: 'pm-demo',
    title: 'iPad interactive sidebar gestures',
    status: 'in_progress',
    branch: 'feat/ipad-sidebar-gestures',
    base: 'main',
  };
  const quick: QuickSessionRecord = {
    id: 'q-demo-1',
    sourceId: 'q-demo-1',
    title: 'Quick Gesture Check',
    title_source: 'user',
    profile: 'default',
    kind: 'claude',
    model: 'claude-sonnet-4-6',
    effort: '',
    terminal: 'q1',
    pane: 'hc:q1',
    machine: '',
    cwd: '/tmp/quick/q-demo-1',
    turn_count: 1,
    scratch_files_count: 1,
    last_active_ms: Date.now(),
    status: 'idle',
    created_at: '2026-12-07T09:00:00Z',
    updated_at: '2026-12-07T09:05:00Z',
  };
  return {
    home: '/home/demo/.dudu',
    lang: 'zh',
    pms: [pm],
    tasks: [task],
    quick_sessions: [quick],
    events: [
      {
        at: '2026-12-07 10:00:00',
        type: 'user',
        text: '测试 iPad 侧栏手势',
      },
      {
        at: '2026-12-07 10:00:10',
        type: 'pm',
        by: 'hc:demo1',
        text: '已接入 1:1 跟手滑动。',
      },
    ],
  };
}

describe('iPad interactive 1:1 sidebar & workbench gestures integration', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const origUa = navigator.userAgent;
  const origTouchPoints = navigator.maxTouchPoints;

  beforeEach(() => {
    vi.restoreAllMocks();
    const memStore = new Map<string, string>();
    const storageStub: Storage = {
      get length() {
        return memStore.size;
      },
      clear() {
        memStore.clear();
      },
      getItem(k: string) {
        return memStore.has(k) ? memStore.get(k)! : null;
      },
      key(idx: number) {
        return [...memStore.keys()][idx] ?? null;
      },
      removeItem(k: string) {
        memStore.delete(k);
      },
      setItem(k: string, v: string) {
        memStore.set(k, String(v));
      },
    };
    vi.stubGlobal('localStorage', storageStub);
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: storageStub,
    });
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof globalThis.ResizeObserver;
    }
    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {};
    }

    const sampleState = createSampleState();
    vi.spyOn(tauriBridge, 'listRemoteHosts').mockReturnValue([
      {
        id: 'host-demo',
        name: 'Demo Host',
        baseUrl: 'http://127.0.0.1:7341',
        token: 'tok-demo',
        pairedAt: '2026-12-07T08:00:00Z',
        lastConnectedAt: '2026-12-07T10:00:00Z',
      },
    ]);
    vi.spyOn(tauriBridge, 'getActiveHostId').mockReturnValue('host-demo');
    vi.spyOn(tauriBridge, 'getConnectionStatus').mockReturnValue('connected');
    vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockReturnValue(() => {});
    vi.spyOn(tauriBridge, 'onActiveHostChange').mockReturnValue(() => {});
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      ledgerHome: '/home/demo/.dudu',
      homeDir: '/home/demo',
      pmlibAvailable: true,
      hcAvailable: true,
      gitAvailable: true,
      pythonPath: '/usr/bin/python3',
    } as never);
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(sampleState);
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      installed: true,
      agents: [],
    } as never);
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onWorkbenchEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (action) => {
      if (action === 'events-window' || action === 'events') {
        return {
          events: sampleState.events,
          has_more: false,
          total: sampleState.events.length,
        } as never;
      }
      if (action === 'library' || action === 'memory') {
        return { files: [] } as never;
      }
      return {} as never;
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async (action) => {
      if (action === 'session' || action === 'turns') {
        return {
          session: sampleState.quick_sessions![0],
          turns: [],
        } as never;
      }
      if (action === 'files') {
        return {
          cwd: '/tmp/quick/q-demo-1',
          files: [{ name: 'notes.md', path: 'notes.md', size: 128, mtime: Date.now() }],
        } as never;
      }
      return {} as never;
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    if (container && container.parentNode) {
      container.parentNode.removeChild(container);
      container = null;
    }
    document.body.style.userSelect = '';
    setUserAgent(origUa, origTouchPoints);
    vi.unstubAllGlobals();
  });

  async function mountIpadMiniLandscape() {
    setUserAgent('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(1133, 744);
    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);
    const shell = container!.querySelector<HTMLElement>('[data-testid="workspace-shell"]')!;
    expect(shell).not.toBeNull();
    expect(shell.dataset.layoutMode).toBe('tablet-compact');
    return shell;
  }

  it('tracks left inline sidebar 1:1 on GPU without width reflow, rebounds below 38%, and commits on flick or >38%', async () => {
    const shell = await mountIpadMiniLandscape();
    const inlineSidebar = container!.querySelector<HTMLElement>('[data-testid="sidebar-inline-aside"]')!;
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('false');
    expect(inlineSidebar.dataset.sidebarWidth).toBe('236');

    // 1. Slow drag < 38% (travel ~50px / 236px = 21%) -> tracks translate3d & locks selection, then rebounds
    await act(async () => {
      inlineSidebar.dispatchEvent(
        makeTouchEvent('touchstart', [{ clientX: 180, clientY: 260, identifier: 1 }], 1000),
      );
      inlineSidebar.dispatchEvent(
        makeTouchEvent('touchmove', [{ clientX: 120, clientY: 262, identifier: 1 }], 1250),
      );
    });
    await waitMs(32);

    expect(shell.dataset.sidebarGestureActive).toBe('left-inline-close');
    expect(document.body.style.userSelect).toBe('none');
    expect(inlineSidebar.style.transform).toContain('translate3d(');
    // Width must NEVER change during drag (zero layout reflow)
    expect(inlineSidebar.dataset.sidebarWidth).toBe('236');

    await act(async () => {
      inlineSidebar.dispatchEvent(
        makeTouchEvent('touchend', [{ clientX: 120, clientY: 262, identifier: 1 }], 1300),
      );
    });
    await waitMs(320);

    // Rebounded cleanly without collapsing and restored selection & inline styles
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('false');
    expect(shell.dataset.sidebarGestureActive).toBeUndefined();
    expect(document.body.style.userSelect).toBe('');
    expect(inlineSidebar.style.transform).toBe('');

    // 2. Brisk flick left (~24% distance = 56px, v > 0.35 px/ms) -> decisively collapses inline sidebar
    await act(async () => {
      dispatchSwipe(inlineSidebar, [
        { x: 180, y: 260, t: 2000 },
        { x: 150, y: 261, t: 2035 },
        { x: 115, y: 262, t: 2075 },
      ]);
    });
    await waitMs(320);
    await flush();

    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('true');
    expect(inlineSidebar.dataset.sidebarWidth).toBe('0');
    expect(inlineSidebar.style.transform).toBe('');

    // 3. Left-edge swipe right when collapsed -> pulls open GPU drawer 1:1 and commits inline restore
    await act(async () => {
      dispatchSwipe(shell, [
        { x: 16, y: 300, t: 3000 },
        { x: 70, y: 302, t: 3050 },
        { x: 140, y: 303, t: 3110 },
      ]);
    });
    await waitMs(320);
    await flush();

    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('false');
    expect(inlineSidebar.dataset.sidebarWidth).toBe('236');
  });

  it('never hijacks vertical scrolling when |dx| <= |dy| * 1.4', async () => {
    const shell = await mountIpadMiniLandscape();
    const inlineSidebar = container!.querySelector<HTMLElement>('[data-testid="sidebar-inline-aside"]')!;

    await act(async () => {
      inlineSidebar.dispatchEvent(
        makeTouchEvent('touchstart', [{ clientX: 180, clientY: 200, identifier: 1 }], 1000),
      );
      inlineSidebar.dispatchEvent(
        makeTouchEvent('touchmove', [{ clientX: 168, clientY: 230, identifier: 1 }], 1030),
      );
      inlineSidebar.dispatchEvent(
        makeTouchEvent('touchmove', [{ clientX: 60, clientY: 260, identifier: 1 }], 1080),
      );
    });

    // Once locked vertical on the first move, subsequent horizontal drift must stay ignored
    expect(shell.dataset.sidebarGestureActive).toBeUndefined();
    expect(inlineSidebar.style.transform).toBe('');

    await act(async () => {
      inlineSidebar.dispatchEvent(
        makeTouchEvent('touchend', [{ clientX: 60, clientY: 260, identifier: 1 }], 1100),
      );
    });
    await waitMs(50);
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('false');
  });

  it('orchestrates right-edge pull-in, iPad mini mutual-exclusion collapse, slide-over left drawer swipe, and right swipe close', async () => {
    const shell = await mountIpadMiniLandscape();
    const inlineSidebar = container!.querySelector<HTMLElement>('[data-testid="sidebar-inline-aside"]')!;
    const splitAside = container!.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]')!;
    const drawer = container!.querySelector<HTMLElement>('[data-testid="adaptive-sidebar-drawer"]')!;
    const drawerScrim = container!.querySelector<HTMLElement>('[data-testid="adaptive-sidebar-drawer-scrim"]')!;
    const rightRevealPanel = container!.querySelector<HTMLElement>(
      '[data-testid="adaptive-right-workbench-reveal-panel"]',
    )!;
    const rightRevealScrim = container!.querySelector<HTMLElement>(
      '[data-testid="adaptive-right-workbench-reveal-scrim"]',
    )!;

    expect(splitAside.dataset.panelOpen).toBe('false');
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('false');

    // 1. Pull in right workbench from right edge (x = 1120 -> 920)
    await act(async () => {
      shell.dispatchEvent(
        makeTouchEvent('touchstart', [{ clientX: 1120, clientY: 320, identifier: 1 }], 1000),
      );
      shell.dispatchEvent(
        makeTouchEvent('touchmove', [{ clientX: 980, clientY: 322, identifier: 1 }], 1060),
      );
    });
    await waitMs(32);

    // Mid-drag: GPU reveal panel & scrim active, left sidebar shows GPU parallax hint
    expect(shell.dataset.sidebarGestureActive).toBe('right-open');
    expect(rightRevealPanel.style.transform).toContain('translate3d(');
    expect(Number(rightRevealScrim.style.opacity)).toBeGreaterThan(0);
    expect(inlineSidebar.style.transform).toContain('translate3d(');

    await act(async () => {
      shell.dispatchEvent(
        makeTouchEvent('touchend', [{ clientX: 980, clientY: 322, identifier: 1 }], 1080),
      );
    });
    await waitMs(320);
    await flush();

    // Committed: right workbench is open AND left sidebar auto-collapsed cleanly
    expect(splitAside.dataset.panelOpen).toBe('true');
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('true');
    expect(inlineSidebar.dataset.sidebarWidth).toBe('0');

    // 2. Left-edge pull-in while right workbench is open -> mutually exclusive in tablet-compact:
    // the inline sidebar returns and the right workbench closes (no stacked drawer + scrim).
    await act(async () => {
      dispatchSwipe(shell, [
        { x: 18, y: 320, t: 2000 },
        { x: 90, y: 321, t: 2050 },
        { x: 150, y: 322, t: 2100 },
      ]);
    });
    await waitMs(320);
    await flush();

    expect(drawer.dataset.open).toBe('false');
    expect(splitAside.dataset.panelOpen).toBe('false');
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('false');
    expect(inlineSidebar.dataset.sidebarWidth).toBe('236');
    // Gesture proxy surfaces fully released (no inline override left to block taps)
    expect(drawer.style.pointerEvents).toBe('');
    expect(drawerScrim.style.opacity).toBe('');

    // 3. Pull the right workbench back in -> left collapses again
    await act(async () => {
      dispatchSwipe(shell, [
        { x: 1120, y: 320, t: 3000 },
        { x: 1040, y: 321, t: 3040 },
        { x: 900, y: 322, t: 3080 },
      ]);
    });
    await waitMs(320);
    await flush();

    expect(splitAside.dataset.panelOpen).toBe('true');
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('true');

    // 4. Swipe right inside open SplitWorkbench -> closes workbench & restores auto-collapsed left sidebar
    await act(async () => {
      dispatchSwipe(splitAside, [
        { x: 820, y: 300, t: 4000 },
        { x: 920, y: 302, t: 4050 },
        { x: 1020, y: 303, t: 4100 },
      ]);
    });
    await waitMs(320);
    await flush();

    expect(splitAside.dataset.panelOpen).toBe('false');
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('false');
    expect(inlineSidebar.dataset.sidebarWidth).toBe('236');
  });

  it('never leaves a stuck overlay after rebound, touchcancel, lost touchend, or backgrounding mid-gesture', async () => {
    const shell = await mountIpadMiniLandscape();
    const inlineSidebar = container!.querySelector<HTMLElement>('[data-testid="sidebar-inline-aside"]')!;
    const splitAside = container!.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]')!;
    const drawer = container!.querySelector<HTMLElement>('[data-testid="adaptive-sidebar-drawer"]')!;
    const drawerScrim = container!.querySelector<HTMLElement>('[data-testid="adaptive-sidebar-drawer-scrim"]')!;
    const drawerPanel = container!.querySelector<HTMLElement>('[data-testid="adaptive-sidebar-drawer-panel"]')!;
    const revealLayer = container!.querySelector<HTMLElement>('[data-testid="adaptive-right-workbench-reveal"]')!;
    const revealScrim = container!.querySelector<HTMLElement>(
      '[data-testid="adaptive-right-workbench-reveal-scrim"]',
    )!;
    const revealPanel = container!.querySelector<HTMLElement>(
      '[data-testid="adaptive-right-workbench-reveal-panel"]',
    )!;
    const drawerPanelWidth = drawerPanel.style.width;
    const revealPanelWidth = revealPanel.style.width;
    expect(drawerPanelWidth).toBe('244px');

    const expectOverlaysAtRest = () => {
      // Resting visuals come from CSS keyed on data-open; nothing inline may override them.
      expect(drawer.dataset.open).toBe('false');
      expect(drawer.style.pointerEvents).toBe('');
      expect(drawer.dataset.gestureDragging).toBeUndefined();
      expect(drawerScrim.style.opacity).toBe('');
      expect(drawerPanel.style.transform).toBe('');
      expect(drawerPanel.style.width).toBe(drawerPanelWidth);
      expect(revealLayer.dataset.open).toBe('false');
      expect(revealLayer.style.pointerEvents).toBe('');
      expect(revealScrim.style.opacity).toBe('');
      expect(revealPanel.style.transform).toBe('');
      expect(revealPanel.style.width).toBe(revealPanelWidth);
      expect(shell.dataset.sidebarGestureActive).toBeUndefined();
      expect(document.body.style.userSelect).toBe('');
    };

    // Collapse the inline sidebar first so the left edge becomes a pull-in zone
    await act(async () => {
      dispatchSwipe(inlineSidebar, [
        { x: 180, y: 260, t: 1000 },
        { x: 150, y: 261, t: 1035 },
        { x: 115, y: 262, t: 1075 },
      ]);
    });
    await waitMs(320);
    await flush();
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('true');

    // 1. Short, slow left-edge pull that rebounds (not committed)
    await act(async () => {
      dispatchSwipe(shell, [
        { x: 16, y: 300, t: 2000 },
        { x: 40, y: 301, t: 2300 },
        { x: 50, y: 302, t: 2600 },
      ]);
    });
    await waitMs(320);
    await flush();
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('true');
    expectOverlaysAtRest();

    // 2. Left-edge pull cancelled halfway by the system (touchcancel)
    await act(async () => {
      dispatchSwipe(
        shell,
        [
          { x: 16, y: 300, t: 3000 },
          { x: 90, y: 301, t: 3050 },
          { x: 140, y: 302, t: 3100 },
        ],
        { cancel: true },
      );
    });
    await waitMs(320);
    await flush();
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('true');
    expectOverlaysAtRest();

    // 3. Right-edge pull that never receives touchend (lost to a system edge gesture),
    //    followed by a fresh touch -> the stale drag is rolled back first
    await act(async () => {
      shell.dispatchEvent(
        makeTouchEvent('touchstart', [{ clientX: 1120, clientY: 320, identifier: 1 }], 4000),
      );
      shell.dispatchEvent(
        makeTouchEvent('touchmove', [{ clientX: 1060, clientY: 321, identifier: 1 }], 4040),
      );
    });
    await waitMs(32);
    expect(shell.dataset.sidebarGestureActive).toBe('right-open');
    expect(revealLayer.style.pointerEvents).toBe('auto');
    await act(async () => {
      shell.dispatchEvent(
        makeTouchEvent('touchstart', [{ clientX: 600, clientY: 400, identifier: 2 }], 5000),
      );
      shell.dispatchEvent(
        makeTouchEvent('touchend', [{ clientX: 600, clientY: 400, identifier: 2 }], 5010),
      );
    });
    await waitMs(320);
    await flush();
    expect(splitAside.dataset.panelOpen).toBe('false');
    expectOverlaysAtRest();

    // 4. App goes to background mid-drag (no touchend/touchcancel ever delivered)
    await act(async () => {
      shell.dispatchEvent(
        makeTouchEvent('touchstart', [{ clientX: 16, clientY: 300, identifier: 3 }], 6000),
      );
      shell.dispatchEvent(
        makeTouchEvent('touchmove', [{ clientX: 120, clientY: 301, identifier: 3 }], 6050),
      );
    });
    await waitMs(32);
    expect(shell.dataset.sidebarGestureActive).toBe('left-inline-open');
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
    });
    await waitMs(320);
    await flush();
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('true');
    expectOverlaysAtRest();

    // 5. Touch target removed from the DOM mid-drag: touchend only reaches the detached node
    const doomed = document.createElement('div');
    inlineSidebar.parentElement!.appendChild(doomed);
    Object.defineProperty(doomed, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }),
    });
    await act(async () => {
      doomed.dispatchEvent(
        makeTouchEvent('touchstart', [{ clientX: 16, clientY: 300, identifier: 4 }], 7000),
      );
      doomed.dispatchEvent(
        makeTouchEvent('touchmove', [{ clientX: 120, clientY: 301, identifier: 4 }], 7050),
      );
    });
    await waitMs(32);
    expect(shell.dataset.sidebarGestureActive).toBe('left-inline-open');
    doomed.remove();
    await act(async () => {
      doomed.dispatchEvent(
        makeTouchEvent('touchcancel', [{ clientX: 120, clientY: 301, identifier: 4 }], 7100),
      );
    });
    await waitMs(320);
    await flush();
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('true');
    expectOverlaysAtRest();

    // Still fully interactive afterwards: a real pull-in commits
    await act(async () => {
      dispatchSwipe(shell, [
        { x: 16, y: 300, t: 8000 },
        { x: 70, y: 302, t: 8050 },
        { x: 140, y: 303, t: 8110 },
      ]);
    });
    await waitMs(320);
    await flush();
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('false');
    expectOverlaysAtRest();
  });

  it('never stacks the left drawer and an empty right reveal proxy over the open workbench (IMG_0017)', async () => {
    const shell = await mountIpadMiniLandscape();
    const q = (id: string) => container!.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
    const inlineSidebar = q('sidebar-inline-aside');
    const splitAside = q('split-workbench-aside');
    const drawer = q('adaptive-sidebar-drawer');
    const drawerScrim = q('adaptive-sidebar-drawer-scrim');
    const drawerPanel = q('adaptive-sidebar-drawer-panel');
    const revealLayer = q('adaptive-right-workbench-reveal');
    const revealScrim = q('adaptive-right-workbench-reveal-scrim');
    const revealPanel = q('adaptive-right-workbench-reveal-panel');
    const drawerPanelWidth = drawerPanel.style.width;
    expect(revealPanel.style.width).toMatch(/^\d+px$/);

    // Neither proxy may stay on screen: resting visuals are CSS-only (data-open='false' hides
    // both), and the React-owned width must survive (a cleared width shrink-wrapped the proxy
    // to its title — the ~22% "black" header-only panel in the screenshot).
    const expectNoProxyOnScreen = () => {
      expect(drawer.dataset.open).toBe('false');
      expect(drawer.style.pointerEvents).toBe('');
      expect(drawerScrim.style.opacity).toBe('');
      expect(drawerPanel.style.transform).toBe('');
      expect(drawerPanel.style.width).toBe(drawerPanelWidth);
      expect(revealLayer.dataset.open).toBe('false');
      expect(revealLayer.style.pointerEvents).toBe('');
      expect(revealScrim.style.opacity).toBe('');
      expect(revealPanel.style.transform).toBe('');
      expect(revealPanel.style.width).toMatch(/^\d+px$/);
      expect(shell.dataset.sidebarGestureActive).toBeUndefined();
    };

    // 1. Right-edge swipe opens the workbench (the sequence that left the reveal proxy stuck).
    await act(async () => {
      dispatchSwipe(shell, [
        { x: 1120, y: 320, t: 1000 },
        { x: 1040, y: 321, t: 1040 },
        { x: 900, y: 322, t: 1080 },
      ]);
    });
    await waitMs(320);
    await flush();
    expect(splitAside.dataset.panelOpen).toBe('true');
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('true');
    expectNoProxyOnScreen();

    // 2. Left-edge swipe: side columns are exclusive, never a dimmed drawer over the workbench.
    await act(async () => {
      dispatchSwipe(shell, [
        { x: 16, y: 320, t: 2000 },
        { x: 90, y: 321, t: 2050 },
        { x: 150, y: 322, t: 2100 },
      ]);
    });
    await waitMs(320);
    await flush();
    expect(splitAside.dataset.panelOpen).toBe('false');
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('false');
    expectNoProxyOnScreen();
  });

  it('ignores a right-edge touch that starts before the committed swipe has re-rendered', async () => {
    const shell = await mountIpadMiniLandscape();
    const q = (id: string) => container!.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
    const splitAside = q('split-workbench-aside');
    const revealLayer = q('adaptive-right-workbench-reveal');
    const revealPanel = q('adaptive-right-workbench-reveal-panel');

    // First right-edge swipe commits; its settle animation is still running (no wait).
    await act(async () => {
      dispatchSwipe(shell, [
        { x: 1120, y: 320, t: 1000 },
        { x: 1040, y: 321, t: 1040 },
        { x: 880, y: 322, t: 1080 },
      ]);
      // A quick second right-edge swipe in the same task: its touchstart flushes the pending
      // commit (workbench opens) but the gesture snapshot still says "closed". It must not
      // drag the reveal proxy in over the workbench that is opening.
      shell.dispatchEvent(
        makeTouchEvent('touchstart', [{ clientX: 1120, clientY: 330, identifier: 2 }], 1100),
      );
      shell.dispatchEvent(
        makeTouchEvent('touchmove', [{ clientX: 1000, clientY: 331, identifier: 2 }], 1130),
      );
    });
    await waitMs(32);
    expect(shell.dataset.sidebarGestureActive).toBeUndefined();
    expect(revealLayer.dataset.open).toBe('false');
    expect(revealPanel.style.transform).toBe('');

    await act(async () => {
      shell.dispatchEvent(
        makeTouchEvent('touchend', [{ clientX: 1000, clientY: 331, identifier: 2 }], 1150),
      );
    });
    await waitMs(320);
    await flush();
    expect(splitAside.dataset.panelOpen).toBe('true');
    expect(revealLayer.dataset.open).toBe('false');
    expect(revealPanel.style.transform).toBe('');

    // Once React has re-rendered, gestures work again: swipe right inside the workbench closes it.
    await act(async () => {
      dispatchSwipe(splitAside, [
        { x: 820, y: 300, t: 3000 },
        { x: 920, y: 302, t: 3050 },
        { x: 1020, y: 303, t: 3100 },
      ]);
    });
    await waitMs(320);
    await flush();
    expect(splitAside.dataset.panelOpen).toBe('false');
  });

  it('snaps gesture proxy panels to rest without a CSS transition on commit (no flash over the real column)', async () => {
    const shell = await mountIpadMiniLandscape();
    const inlineSidebar = container!.querySelector<HTMLElement>('[data-testid="sidebar-inline-aside"]')!;
    const drawerPanel = container!.querySelector<HTMLElement>('[data-testid="adaptive-sidebar-drawer-panel"]')!;
    const revealPanel = container!.querySelector<HTMLElement>(
      '[data-testid="adaptive-right-workbench-reveal-panel"]',
    )!;

    // Records every inline style state the element goes through.
    const recordStyleStates = (el: HTMLElement) => {
      const states: string[] = [];
      const mo = new MutationObserver((records) => {
        for (const r of records) states.push(r.oldValue ?? '');
      });
      mo.observe(el, { attributes: true, attributeFilter: ['style'], attributeOldValue: true });
      return () => {
        mo.takeRecords().forEach((r) => states.push(r.oldValue ?? ''));
        mo.disconnect();
        states.push(el.getAttribute('style') ?? '');
        return states;
      };
    };
    // The first state where the gesture transform is gone must have transitions disabled.
    const expectSnappedWithoutTransition = (states: string[]) => {
      const dragIdx = states.findIndex((st) => st.includes('translate3d('));
      expect(dragIdx).toBeGreaterThanOrEqual(0);
      const restIdx = states.findIndex((st, i) => i > dragIdx && !st.includes('transform'));
      expect(restIdx).toBeGreaterThan(dragIdx);
      expect(states[restIdx]).toContain('transition: none');
      expect(states[states.length - 1]).not.toContain('transform');
      expect(states[states.length - 1]).not.toContain('transition');
    };

    // Right-edge pull-in commit -> reveal proxy must not slide out over the real workbench
    let stop = recordStyleStates(revealPanel);
    await act(async () => {
      dispatchSwipe(shell, [
        { x: 1120, y: 320, t: 1000 },
        { x: 1040, y: 321, t: 1040 },
        { x: 900, y: 322, t: 1080 },
      ]);
    });
    await waitMs(320);
    await flush();
    expect(
      container!.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]')!.dataset.panelOpen,
    ).toBe('true');
    expectSnappedWithoutTransition(stop());

    // Left-edge pull-in commit -> drawer proxy must not slide out over the restored inline sidebar
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('true');
    stop = recordStyleStates(drawerPanel);
    await act(async () => {
      dispatchSwipe(shell, [
        { x: 16, y: 300, t: 2000 },
        { x: 70, y: 302, t: 2050 },
        { x: 140, y: 303, t: 2110 },
      ]);
    });
    await waitMs(320);
    await flush();
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('false');
    expectSnappedWithoutTransition(stop());
  });

  it('keeps resting drawer visuals in CSS keyed on data-open (not React inline styles)', async () => {
    await mountIpadMiniLandscape();
    const drawer = container!.querySelector<HTMLElement>('[data-testid="adaptive-sidebar-drawer"]')!;
    const drawerScrim = container!.querySelector<HTMLElement>('[data-testid="adaptive-sidebar-drawer-scrim"]')!;
    const drawerPanel = container!.querySelector<HTMLElement>('[data-testid="adaptive-sidebar-drawer-panel"]')!;
    expect(drawer.style.pointerEvents).toBe('');
    expect(drawerScrim.style.opacity).toBe('');
    expect(drawerPanel.style.transform).toBe('');

    const fs = await import('node:fs');
    const path = await import('node:path');
    const css = fs.readFileSync(path.resolve(__dirname, '../styles/theme.css'), 'utf8');
    expect(css).toContain(".dudu-adaptive-drawer-layer[data-open='false'] {\n  pointer-events: none;");
    expect(css).toContain(".dudu-adaptive-drawer-layer[data-open='false'] > .dudu-adaptive-drawer-scrim {\n  opacity: 0;");
    expect(css).toContain(
      ".dudu-adaptive-drawer-layer[data-open='false'] > .dudu-adaptive-drawer-panel {\n  transform: translate3d(-104%, 0, 0);",
    );
    expect(css).toContain(
      '.dudu-adaptive-drawer-layer > .dudu-adaptive-right-reveal-panel {\n  transform: translate3d(104%, 0, 0);',
    );
  });

  it('yields to horizontally scrollable <pre> inside right workbench when scroll room remains', async () => {
    await mountIpadMiniLandscape();
    const wbToggle = container!.querySelector<HTMLButtonElement>(
      '[data-testid="project-workbench-toggle-btn"]',
    )!;
    await act(async () => {
      wbToggle.click();
    });
    await flush();

    const splitAside = container!.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]')!;
    expect(splitAside.dataset.panelOpen).toBe('true');

    // Inject a horizontally scrollable code block inside the workbench
    const pre = document.createElement('pre');
    pre.style.overflowX = 'auto';
    Object.defineProperty(pre, 'scrollWidth', { value: 900, configurable: true });
    Object.defineProperty(pre, 'clientWidth', { value: 340, configurable: true });
    Object.defineProperty(pre, 'scrollLeft', { value: 120, writable: true, configurable: true });
    const code = document.createElement('code');
    pre.appendChild(code);
    splitAside.appendChild(pre);

    // Swiping right while scrollLeft = 120 (> 1) must yield to internal horizontal scroll
    await act(async () => {
      dispatchSwipe(code, [
        { x: 820, y: 300, t: 1000 },
        { x: 920, y: 301, t: 1050 },
        { x: 1020, y: 302, t: 1100 },
      ]);
    });
    await waitMs(300);
    await flush();
    expect(splitAside.dataset.panelOpen).toBe('true');

    // Once scrolled back to scrollLeft = 0, swiping right closes the workbench cleanly
    pre.scrollLeft = 0;
    await act(async () => {
      dispatchSwipe(code, [
        { x: 820, y: 300, t: 2000 },
        { x: 920, y: 301, t: 2050 },
        { x: 1020, y: 302, t: 2100 },
      ]);
    });
    await waitMs(320);
    await flush();
    expect(splitAside.dataset.panelOpen).toBe('false');
  });

  it('supports right-edge swipe open and swipe-right close on QuickSideWorkbench with iPad mini mutual exclusion', async () => {
    const shell = await mountIpadMiniLandscape();
    const quickTrigger = container!.querySelector<HTMLElement>(
      '[data-testid="sidebar-quick-agents-row"]',
    )!;
    await act(async () => {
      quickTrigger.click();
    });
    await flush(6);

    const inlineSidebar = container!.querySelector<HTMLElement>('[data-testid="sidebar-inline-aside"]')!;
    const splitBefore = container!.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]');
    expect(splitBefore?.dataset.panelOpen).toBe('false');
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('false');

    // Swipe left from right edge -> opens unified SplitWorkbench & auto-collapses left sidebar
    await act(async () => {
      dispatchSwipe(shell, [
        { x: 1118, y: 320, t: 1000 },
        { x: 1010, y: 321, t: 1050 },
        { x: 910, y: 322, t: 1100 },
      ]);
    });
    await waitMs(320);
    await flush(4);

    const quickPanel = container!.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]');
    expect(quickPanel).not.toBeNull();
    expect(quickPanel?.dataset.panelOpen).toBe('true');
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('true');

    // Swipe right inside unified SplitWorkbench -> closes it & restores left sidebar
    await act(async () => {
      dispatchSwipe(quickPanel!, [
        { x: 820, y: 320, t: 2000 },
        { x: 940, y: 321, t: 2050 },
        { x: 1040, y: 322, t: 2100 },
      ]);
    });
    await waitMs(320);
    await flush(4);

    expect(
      container!.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]')?.dataset.panelOpen,
    ).toBe('false');
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('false');
  });

  it('renders 28px invisible touch hit zones with 1px hairlines, pointer capture, and rAF coalescing on iPad Pro landscape', async () => {
    setUserAgent('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(1366, 1024);

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    const leftGrip = container!.querySelector<HTMLElement>('[data-testid="sidebar-resize-grip"]')!;
    const leftHairline = container!.querySelector<HTMLElement>('[data-testid="sidebar-resize-hairline"]')!;
    const rightGrip = container!.querySelector<HTMLElement>('[data-testid="split-workbench-resize-grip"]')!;
    const rightHairline = container!.querySelector<HTMLElement>(
      '[data-testid="split-workbench-resize-hairline"]',
    )!;

    expect(leftGrip.style.width).toBe('28px');
    expect(leftGrip.style.touchAction).toBe('none');
    expect(leftHairline.style.width).toBe('1px');

    expect(rightGrip.style.width).toBe('28px');
    expect(rightGrip.style.touchAction).toBe('none');
    expect(rightHairline.style.width).toBe('1px');

    // Verify pointer capture & rAF frame coalescing during drag
    const setCap = vi.fn();
    const releaseCap = vi.fn();
    leftGrip.setPointerCapture = setCap;
    leftGrip.releasePointerCapture = releaseCap;
    leftGrip.hasPointerCapture = () => true;

    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    const inlineSidebar = container!.querySelector<HTMLElement>('[data-testid="sidebar-inline-aside"]')!;
    expect(inlineSidebar.dataset.sidebarWidth).toBe('248');

    const downEv = new MouseEvent('pointerdown', { bubbles: true, clientX: 248, button: 0 });
    Object.defineProperty(downEv, 'pointerId', { value: 7 });
    const move1 = new MouseEvent('pointermove', { bubbles: true, clientX: 265 });
    Object.defineProperty(move1, 'pointerId', { value: 7 });
    const move2 = new MouseEvent('pointermove', { bubbles: true, clientX: 288 });
    Object.defineProperty(move2, 'pointerId', { value: 7 });
    const move3 = new MouseEvent('pointermove', { bubbles: true, clientX: 304 });
    Object.defineProperty(move3, 'pointerId', { value: 7 });
    const upEv = new MouseEvent('pointerup', { bubbles: true, clientX: 304 });
    Object.defineProperty(upEv, 'pointerId', { value: 7 });

    await act(async () => {
      leftGrip.dispatchEvent(downEv);
      window.dispatchEvent(move1);
      window.dispatchEvent(move2);
      window.dispatchEvent(move3);
    });

    // 3 rapid pointermoves coalesced into a single queued rAF frame
    expect(setCap).toHaveBeenCalledWith(7);
    expect(rafQueue).toHaveLength(1);

    await act(async () => {
      window.dispatchEvent(upEv);
    });
    await flush();

    // Flushed final drag width cleanly on pointerup and released capture
    expect(releaseCap).toHaveBeenCalledWith(7);
    expect(inlineSidebar.dataset.sidebarWidth).toBe('304');
  });

  it('keeps Desktop shell untouched (no iPad gesture overlays, standard desktop grip widths)', async () => {
    setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 0);
    setViewport(1440, 900);

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    const shell = container!.querySelector<HTMLElement>('[data-testid="workspace-shell"]')!;
    expect(shell.dataset.layoutMode).toBe('desktop');
    expect(container!.querySelector('[data-testid="adaptive-sidebar-drawer"]')).toBeNull();
    expect(container!.querySelector('[data-testid="adaptive-right-workbench-reveal"]')).toBeNull();

    const leftGrip = container!.querySelector<HTMLElement>('[data-testid="sidebar-resize-grip"]')!;
    const rightGrip = container!.querySelector<HTMLElement>('[data-testid="split-workbench-resize-grip"]')!;
    expect(leftGrip.style.width).toBe('7px');
    expect(rightGrip.style.width).toBe('10px');
  });

  it('exposes Cost & Token Usage entry on iPad landscape, opens centered wide modal with top-right refresh/close, and closes on Escape', async () => {
    vi.spyOn(tauriBridge, 'pmTokens').mockResolvedValue({
      generated_at: Date.now() / 1000,
      projects: {
        __all__: {
          ranges: {
            today: {
              summary: {
                total_tokens: 1_200_000,
                weighted_tokens: 320_000,
                input_tokens: 100_000,
                output_tokens: 40_000,
                cache_read_tokens: 1_000_000,
                cache_write_tokens: 60_000,
                prompt_tokens: 1_160_000,
                requests: 42,
                errors: 0,
                tasks: 3,
                sessions: 5,
                cost_usd: 12.5,
                estimated_cost_usd: 12.5,
                cache_hit_rate: 0.91,
                pm_tokens: 80_000,
                pm_weighted_tokens: 20_000,
                pm_cost_usd: 0.8,
                pm_estimated_cost_usd: 0.8,
                pm_requests: 6,
                pm_sessions: 1,
              },
              buckets: [],
              by_model: [],
              by_task: [],
            },
          },
        },
      },
    } as never);

    await mountIpadMiniLandscape();

    const trigger = container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-token-usage-btn"]');
    expect(trigger).not.toBeNull();
    expect(trigger!.textContent).toContain('费用与 Token 用量');

    await act(async () => {
      trigger!.click();
    });
    await flush(6);

    const sheet = container!.querySelector<HTMLElement>('[data-testid="mobile-tokens-sheet"]');
    expect(sheet).not.toBeNull();
    expect(sheet!.dataset.presentation).toBe('modal');
    expect(sheet!.getAttribute('role')).toBe('dialog');
    expect(sheet!.getAttribute('aria-modal')).toBe('true');

    const surface = container!.querySelector<HTMLElement>('[data-testid="tokens-sheet-surface"]')!;
    expect(surface.style.maxWidth).toBe('740px');
    expect(container!.querySelector('[data-testid="tokens-sheet-refresh"]')).not.toBeNull();
    expect(container!.querySelector('[data-testid="tokens-sheet-close"]')).not.toBeNull();
    expect(surface.textContent).toContain('费用与 Token 用量');

    // Escape closes the modal cleanly
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect(container!.querySelector('[data-testid="mobile-tokens-sheet"]')).toBeNull();
  });
});
