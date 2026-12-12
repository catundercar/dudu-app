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

async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function createSampleState(): PmStatePayload {
  const pm: PmRecord = {
    name: 'pm-dudu',
    slug: 'dudu',
    project: 'dudu',
    repo: '/Users/user/project/repos/dudu',
    pane: 'hc:t2tr',
    terminal: 't2tr',
    status: 'working',
    kind: 'claude',
    model: 'claude-opus-4-6',
    context_tokens: 42_000,
    compact_tokens: 200_000,
    waiting: 0,
  };
  const task: TaskRecord = {
    id: 'ipad-adaptive',
    number: 785,
    pm: 'pm-dudu',
    title: 'iPad landscape adaptive workspace',
    status: 'in_progress',
    branch: 'feat/ipad-landscape-adaptive',
    base: 'main',
  };
  const quick: QuickSessionRecord = {
    id: 'q-ipad-1',
    sourceId: 'q-ipad-1',
    title: 'Quick Scratch Review',
    title_source: 'user',
    profile: 'default',
    kind: 'claude',
    model: 'claude-sonnet-4-6',
    effort: '',
    terminal: 't9',
    pane: 'hc:t9',
    machine: '',
    cwd: '/tmp/quick/q-ipad-1',
    turn_count: 1,
    scratch_files_count: 1,
    last_active_ms: Date.now(),
    status: 'idle',
    created_at: '2026-12-07T09:00:00Z',
    updated_at: '2026-12-07T09:05:00Z',
  };
  return {
    home: '/Users/user/.dudu',
    lang: 'zh',
    pms: [pm],
    tasks: [task],
    quick_sessions: [quick],
    events: [
      {
        at: '2026-12-07 10:58:21',
        type: 'user',
        text: 'pad 端横屏模式优化下，将侧边功能加进来',
      },
      {
        at: '2026-12-07 10:58:45',
        type: 'pm',
        by: 'hc:t2tr',
        text: '已接入自适应分栏布局与右侧工作台。',
      },
    ],
  };
}

describe('iPad landscape adaptive shell integration', () => {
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
        id: 'host-mac-studio',
        name: 'Mac Studio',
        baseUrl: 'http://192.168.1.10:7341',
        token: 'tok-test',
        pairedAt: '2026-12-07T08:00:00Z',
        lastConnectedAt: '2026-12-07T10:50:00Z',
      },
    ]);
    vi.spyOn(tauriBridge, 'getActiveHostId').mockReturnValue('host-mac-studio');
    vi.spyOn(tauriBridge, 'getConnectionStatus').mockReturnValue('connected');
    vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockReturnValue(() => {});
    vi.spyOn(tauriBridge, 'onActiveHostChange').mockReturnValue(() => {});
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      ledgerHome: '/Users/user/.dudu',
      homeDir: '/Users/user',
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
      if (action === 'turns') {
        return {
          session: sampleState.quick_sessions![0],
          turns: [],
        } as never;
      }
      if (action === 'files') {
        return {
          cwd: '/tmp/quick/q-ipad-1',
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
    setUserAgent(origUa, origTouchPoints);
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: undefined,
    });
    vi.unstubAllGlobals();
  });

  it('keeps iPhone portrait (393x852) and iPad mini portrait (744x1133) in MobileShell with zero regression', async () => {
    setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(393, 852);

    await act(async () => {
      root!.render(<App />);
    });
    await flush();

    expect(container!.querySelector('[data-testid="mobile-shell"]')).not.toBeNull();
    expect(container!.querySelector('[data-testid="workspace-shell"]')).toBeNull();

    setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 5);
    setViewport(744, 1133);
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
    await flush();

    expect(container!.querySelector('[data-testid="mobile-shell"]')).not.toBeNull();
    expect(container!.querySelector('[data-testid="workspace-shell"]')).toBeNull();
  });

  it('renders iPad mini landscape (1133x744) with compact sidebar, auto-collapses on right workbench open, and keeps left/right side columns mutually exclusive', async () => {
    setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 5);
    setViewport(1133, 744);

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    const shell = container!.querySelector<HTMLElement>('[data-testid="workspace-shell"]');
    expect(shell).not.toBeNull();
    expect(shell!.dataset.layoutMode).toBe('tablet-compact');
    expect(shell!.dataset.touchAdaptive).toBe('true');

    // Compact left sidebar (236px) open by default; right workbench closed by default
    const inlineSidebar = container!.querySelector<HTMLElement>('[data-testid="sidebar-inline-aside"]');
    expect(inlineSidebar).not.toBeNull();
    expect(inlineSidebar!.dataset.sidebarCollapsed).toBe('false');
    expect(inlineSidebar!.dataset.sidebarWidth).toBe('236');

    // Open right workbench via header toggle -> left sidebar auto-collapses to 0px
    const wbToggle = container!.querySelector<HTMLButtonElement>(
      '[data-testid="project-workbench-toggle-btn"]',
    );
    expect(wbToggle).not.toBeNull();
    await act(async () => {
      wbToggle!.click();
    });
    await flush();

    expect(inlineSidebar!.dataset.sidebarCollapsed).toBe('true');
    expect(inlineSidebar!.dataset.sidebarWidth).toBe('0');
    const splitAside = container!.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]');
    expect(splitAside?.dataset.panelOpen).toBe('true');

    // Tap left expand button while right workbench is open -> left and right are mutually
    // exclusive in tablet-compact: the right workbench closes and the inline sidebar returns.
    // No slide-over drawer + scrim is stacked over the still-open workbench.
    const expandLeftBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="project-expand-sidebar-btn"]',
    );
    expect(expandLeftBtn).not.toBeNull();
    await act(async () => {
      expandLeftBtn!.click();
    });
    await flush();

    const drawer = container!.querySelector<HTMLElement>('[data-testid="adaptive-sidebar-drawer"]');
    expect(drawer?.dataset.open).toBe('false');
    expect(splitAside?.dataset.panelOpen).toBe('false');
    expect(inlineSidebar!.dataset.sidebarCollapsed).toBe('false');
    expect(inlineSidebar!.dataset.sidebarWidth).toBe('236');

    // Reopening the right workbench collapses the left again (symmetric exclusion)
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="project-workbench-toggle-btn"]')!
        .click();
    });
    await flush();
    expect(
      container!.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]')?.dataset.panelOpen,
    ).toBe('true');
    expect(inlineSidebar!.dataset.sidebarCollapsed).toBe('true');
    expect(drawer?.dataset.open).toBe('false');
  });

  it('supports 3-pane coexistence and touch pointer drag resizing on iPad Pro landscape (1366x1024)', async () => {
    setUserAgent('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(1366, 1024);

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    const shell = container!.querySelector<HTMLElement>('[data-testid="workspace-shell"]');
    expect(shell?.dataset.layoutMode).toBe('tablet-wide');

    // Both left sidebar (248px) and right workbench are open simultaneously
    const inlineSidebar = container!.querySelector<HTMLElement>('[data-testid="sidebar-inline-aside"]');
    const splitAside = container!.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]');
    expect(inlineSidebar?.dataset.sidebarCollapsed).toBe('false');
    expect(inlineSidebar?.dataset.sidebarWidth).toBe('248');
    expect(splitAside?.dataset.panelOpen).toBe('true');

    // Touch drag resize on left sidebar grip
    const leftGrip = container!.querySelector<HTMLElement>('[data-testid="sidebar-resize-grip"]');
    expect(leftGrip).not.toBeNull();
    await act(async () => {
      leftGrip!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, clientX: 248, button: 0 }),
      );
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 290 }));
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 290 }));
    });
    await flush();
    expect(inlineSidebar?.dataset.sidebarWidth).toBe('290');
  });

  it('preserves active project across portrait/landscape rotation and stays in tablet workspace when iOS soft keyboard opens', async () => {
    const vvListeners = new Map<string, Set<EventListener>>();
    const mockVv = {
      height: 744,
      width: 1133,
      offsetTop: 0,
      pageTop: 0,
      addEventListener: (type: string, fn: EventListener) => {
        if (!vvListeners.has(type)) vvListeners.set(type, new Set());
        vvListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        vvListeners.get(type)?.delete(fn);
      },
    };
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: mockVv,
    });

    setUserAgent('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(1133, 744);

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    const shell = container!.querySelector<HTMLElement>('[data-testid="workspace-shell"]');
    expect(shell?.dataset.layoutMode).toBe('tablet-compact');
    expect(shell?.dataset.keyboardOpen).toBe('false');

    // Simulate iOS soft keyboard opening in landscape (visualViewport height shrinks 744 -> 394)
    mockVv.height = 394;
    await act(async () => {
      for (const fn of vvListeners.get('resize') ?? []) fn(new Event('resize'));
    });
    await flush();

    // Must remain in WorkspaceShell (no bounce to MobileShell!) and reflect keyboard open state
    const shellAfterKb = container!.querySelector<HTMLElement>('[data-testid="workspace-shell"]');
    expect(shellAfterKb).not.toBeNull();
    expect(shellAfterKb!.dataset.layoutMode).toBe('tablet-compact');
    expect(shellAfterKb!.dataset.keyboardOpen).toBe('true');
    expect(shellAfterKb!.style.bottom).toBe('350px');

    // Dismiss keyboard, then rotate landscape -> portrait -> landscape
    mockVv.height = 744;
    await act(async () => {
      for (const fn of vvListeners.get('resize') ?? []) fn(new Event('resize'));
    });
    setViewport(744, 1133);
    mockVv.width = 744;
    mockVv.height = 1133;
    await act(async () => {
      window.dispatchEvent(new Event('orientationchange'));
      window.dispatchEvent(new Event('resize'));
    });
    await flush(4);
    expect(container!.querySelector('[data-testid="mobile-shell"]')).not.toBeNull();

    // Rotate back to landscape 1133x744 -> returns to WorkspaceShell with project intact
    setViewport(1133, 744);
    mockVv.width = 1133;
    mockVv.height = 744;
    await act(async () => {
      window.dispatchEvent(new Event('orientationchange'));
      window.dispatchEvent(new Event('resize'));
    });
    await flush(4);
    const restoredShell = container!.querySelector<HTMLElement>('[data-testid="workspace-shell"]');
    expect(restoredShell?.dataset.layoutMode).toBe('tablet-compact');
    expect(container!.textContent).toContain('dudu');
  });

  it('auto-collapses left sidebar when QuickSideWorkbench opens on iPad mini landscape (1133x744)', async () => {
    setUserAgent('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(1133, 744);

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    // Navigate to the Quick workspace from the sidebar (auto-selects first live quick session)
    const quickTrigger = container!.querySelector<HTMLElement>(
      '[data-testid="sidebar-quick-agents-row"]',
    );
    expect(quickTrigger).not.toBeNull();
    await act(async () => {
      quickTrigger!.click();
    });
    await flush(6);

    const inlineSidebar = container!.querySelector<HTMLElement>('[data-testid="sidebar-inline-aside"]');
    expect(inlineSidebar?.dataset.sidebarCollapsed).toBe('false');

    // Open unified SplitWorkbench Files pane -> inline sidebar must auto-collapse to 0px
    const filesBtn = container!.querySelector<HTMLButtonElement>('[data-testid="desktop-quick-files-toggle"]');
    expect(filesBtn).not.toBeNull();
    await act(async () => {
      filesBtn!.click();
    });
    await flush(4);

    const splitAside = container!.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]');
    expect(splitAside).not.toBeNull();
    expect(splitAside?.dataset.panelOpen).toBe('true');
    expect(inlineSidebar?.dataset.sidebarCollapsed).toBe('true');
    expect(inlineSidebar?.dataset.sidebarWidth).toBe('0');

    // P0-11: Switching to Quick Overview (activeQuickId === null) unlocks & restores left sidebar
    const newTabBtn = container!.querySelector<HTMLButtonElement>('[data-testid="desktop-quick-new-tab-btn"]');
    expect(newTabBtn).not.toBeNull();
    await act(async () => {
      newTabBtn!.click();
    });
    await flush(4);
    expect(inlineSidebar?.dataset.sidebarCollapsed).toBe('false');
    expect(inlineSidebar?.dataset.sidebarWidth).toBe('236');

    // Switch back to the Quick session -> workbench re-opens and collapses sidebar; clicking toggle closes & restores sidebar
    const firstQuickTab = container!.querySelector<HTMLElement>('[data-testid^="desktop-quick-tab-"]');
    expect(firstQuickTab).not.toBeNull();
    await act(async () => {
      firstQuickTab!.click();
    });
    await flush(4);
    expect(inlineSidebar?.dataset.sidebarCollapsed).toBe('true');

    const filesBtn2 = container!.querySelector<HTMLButtonElement>('[data-testid="desktop-quick-files-toggle"]');
    await act(async () => {
      filesBtn2!.click();
    });
    await flush(4);
    expect(
      container!.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]')?.dataset.panelOpen,
    ).toBe('false');
    expect(inlineSidebar?.dataset.sidebarCollapsed).toBe('false');
    expect(inlineSidebar?.dataset.sidebarWidth).toBe('236');
  });
});
