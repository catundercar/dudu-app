// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../bridge/tauri';
import type { PmRecord, PmStatePayload, QuickSessionRecord, TaskRecord } from '../bridge/types';
import { App } from '../App';
import { SIDEBAR_CSS, SIDEBAR_STYLE_ID } from '../components/sidebar/Sidebar';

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

function dispatchSingleTap(
  target: HTMLElement,
  opts: { x?: number; y?: number; jitterDx?: number; jitterDy?: number; t?: number } = {},
): void {
  const x = opts.x ?? 110;
  const y = opts.y ?? 200;
  const dx = opts.jitterDx ?? 0;
  const dy = opts.jitterDy ?? 0;
  const t0 = opts.t ?? 1000;
  target.dispatchEvent(
    makeTouchEvent('touchstart', [{ clientX: x, clientY: y, identifier: 1 }], t0),
  );
  if (dx !== 0 || dy !== 0) {
    target.dispatchEvent(
      makeTouchEvent('touchmove', [{ clientX: x + dx, clientY: y + dy, identifier: 1 }], t0 + 12),
    );
  }
  target.dispatchEvent(
    makeTouchEvent('touchend', [{ clientX: x + dx, clientY: y + dy, identifier: 1 }], t0 + 28),
  );
  target.click();
}

function dispatchSwipe(
  target: Element,
  points: Array<{ x: number; y: number; t: number }>,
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
    makeTouchEvent('touchend', [{ clientX: last.x, clientY: last.y, identifier: 1 }], last.t + 8),
  );
}

/**
 * Extracts every selector containing `:hover` outside `@media (hover: hover) and (pointer: fine)`
 * (or `@media (hover: hover)`). Used to guard against iOS/iPadOS WebKit double-tap hover traps.
 */
function findUnguardedHoverSelectors(cssText: string): string[] {
  const cleaned = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const violations: string[] = [];
  const mediaStack: boolean[] = [];
  let token = '';

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === '{') {
      const header = token.trim();
      token = '';
      if (header.startsWith('@media')) {
        const isFineHover =
          /\(\s*hover\s*:\s*hover\s*\)/.test(header) &&
          /\(\s*pointer\s*:\s*fine\s*\)/.test(header);
        const isHoverOnly = /\(\s*hover\s*:\s*hover\s*\)/.test(header);
        mediaStack.push(isFineHover || isHoverOnly);
      } else {
        const insideHoverGuard = mediaStack.some(Boolean);
        if (header.includes(':hover') && !insideHoverGuard) {
          violations.push(header);
        }
        mediaStack.push(false);
      }
    } else if (ch === '}') {
      token = '';
      mediaStack.pop();
    } else if (ch === ';') {
      token = '';
    } else {
      token += ch;
    }
  }
  return violations;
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

function createTwoProjectState(): PmStatePayload {
  const pmAlpha: PmRecord = {
    name: 'pm-alpha',
    slug: 'alpha',
    project: 'alpha',
    repo: '/workspace/alpha',
    pane: 'hc:a1',
    terminal: 'a1',
    status: 'working',
    kind: 'claude',
    model: 'claude-sonnet-4-6',
    context_tokens: 20_000,
    compact_tokens: 200_000,
    waiting: 0,
  };
  const pmBeta: PmRecord = {
    name: 'pm-beta',
    slug: 'beta',
    project: 'beta',
    repo: '/workspace/beta',
    pane: 'hc:b1',
    terminal: 'b1',
    status: 'idle',
    kind: 'claude',
    model: 'claude-sonnet-4-6',
    context_tokens: 12_000,
    compact_tokens: 200_000,
    waiting: 0,
  };
  const task: TaskRecord = {
    id: 'task-alpha-1',
    number: 1,
    pm: 'pm-alpha',
    title: 'Sample active task',
    status: 'in_progress',
    branch: 'feat/sample',
    base: 'main',
  };
  const quick: QuickSessionRecord = {
    id: 'q-sample-1',
    sourceId: 'q-sample-1',
    title: 'Quick Scratch Session',
    title_source: 'user',
    profile: 'default',
    kind: 'claude',
    model: 'claude-sonnet-4-6',
    effort: '',
    terminal: 'q1',
    pane: 'hc:q1',
    machine: '',
    cwd: '/tmp/quick/q-sample-1',
    turn_count: 1,
    scratch_files_count: 0,
    last_active_ms: Date.now(),
    status: 'idle',
    created_at: '2026-12-09T08:00:00Z',
    updated_at: '2026-12-09T08:05:00Z',
  };
  return {
    home: '/workspace/.dudu',
    lang: 'zh',
    pms: [pmAlpha, pmBeta],
    tasks: [task],
    quick_sessions: [quick],
    events: [
      { at: '2026-12-09 09:00:00', type: 'user', text: 'hello alpha' },
      { at: '2026-12-09 09:00:05', type: 'pm', by: 'hc:a1', text: 'ready on alpha' },
    ],
  };
}

describe('iPadOS WKWebView sidebar single-tap regression suite', () => {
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

    const sampleState = createTwoProjectState();
    vi.spyOn(tauriBridge, 'listRemoteHosts').mockReturnValue([
      {
        id: 'host-sample',
        name: 'Sample Host',
        baseUrl: 'http://127.0.0.1:7341',
        token: 'tok-sample',
        pairedAt: '2026-12-09T08:00:00Z',
        lastConnectedAt: '2026-12-09T09:00:00Z',
      },
    ]);
    vi.spyOn(tauriBridge, 'getActiveHostId').mockReturnValue('host-sample');
    vi.spyOn(tauriBridge, 'getConnectionStatus').mockReturnValue('connected');
    vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockReturnValue(() => {});
    vi.spyOn(tauriBridge, 'onActiveHostChange').mockReturnValue(() => {});
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      ledgerHome: '/workspace/.dudu',
      homeDir: '/workspace',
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
        return { cwd: '/tmp/quick/q-sample-1', files: [] } as never;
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

  it('guards every :hover rule in Sidebar CSS and theme.css under fine-pointer media queries and eliminates touch :focus-within display toggles', () => {
    expect(findUnguardedHoverSelectors(SIDEBAR_CSS)).toEqual([]);
    expect(SIDEBAR_CSS).toContain('@media (hover: hover) and (pointer: fine)');
    // :focus-within must not toggle hover action / archived restore display on touch taps
    expect(SIDEBAR_CSS).not.toContain('.dudu-pm-row:focus-within');
    expect(SIDEBAR_CSS).not.toContain('.dudu-archived-row:focus-within');
    // Touch-adaptive rules keep unselected hover-only actions hidden, expose actions on selected row,
    // and keep archived restore directly tappable without :hover
    expect(SIDEBAR_CSS).toContain('.dudu-touch-adaptive .dudu-pm-row .dudu-pm-hover-action');
    expect(SIDEBAR_CSS).toContain(
      '.dudu-touch-adaptive .dudu-pm-row[data-selected="true"] .dudu-pm-hover-action',
    );
    expect(SIDEBAR_CSS).toContain('.dudu-touch-adaptive .dudu-archived-row .dudu-restore-btn');

    const themeCss = fs.readFileSync(
      path.resolve(__dirname, '../styles/theme.css'),
      'utf8',
    );
    expect(findUnguardedHoverSelectors(themeCss)).toEqual([]);

    const boardCss = fs.readFileSync(
      path.resolve(__dirname, '../components/board/BoardView.module.css'),
      'utf8',
    );
    const boardUnguarded = findUnguardedHoverSelectors(boardCss);
    expect(boardUnguarded.filter((sel) => sel.includes('flowPmArchiveBtn'))).toEqual([]);
  });

  it('switches projects, Quick workspace, and New Project on the FIRST tap in iPad landscape inline sidebar (including micro-jitter taps)', async () => {
    setUserAgent('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(1133, 744);

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    const styleEl = document.getElementById(SIDEBAR_STYLE_ID);
    expect(styleEl).not.toBeNull();
    expect(findUnguardedHoverSelectors(styleEl!.textContent || '')).toEqual([]);

    const shell = container!.querySelector<HTMLElement>('[data-testid="workspace-shell"]')!;
    const inlineSidebar = container!.querySelector<HTMLElement>('[data-testid="sidebar-inline-aside"]')!;
    const alphaRow = inlineSidebar.querySelector<HTMLElement>('[data-testid="sidebar-pm-row-pm-alpha"]')!;
    const betaRow = inlineSidebar.querySelector<HTMLElement>('[data-testid="sidebar-pm-row-pm-beta"]')!;
    expect(alphaRow.dataset.selected).toBe('true');
    expect(betaRow.dataset.selected).toBe('false');

    // Single tap with 4px finger jitter on pm-beta switches immediately on Tap 1
    await act(async () => {
      dispatchSingleTap(betaRow, { x: 110, y: 210, jitterDx: -4, jitterDy: 2 });
    });
    await flush(4);

    expect(betaRow.dataset.selected).toBe('true');
    expect(alphaRow.dataset.selected).toBe('false');
    expect(shell.dataset.sidebarGestureActive).toBeUndefined();

    // Single tap on Quick Agents row switches to Quick workspace on Tap 1
    const quickRow = inlineSidebar.querySelector<HTMLElement>('[data-testid="sidebar-quick-agents-row"]')!;
    await act(async () => {
      dispatchSingleTap(quickRow, { x: 96, y: 120 });
    });
    await flush(4);
    expect(quickRow.dataset.selected).toBe('true');

    // Single tap back to pm-alpha switches back on Tap 1
    await act(async () => {
      dispatchSingleTap(alphaRow, { x: 100, y: 180 });
    });
    await flush(4);
    expect(alphaRow.dataset.selected).toBe('true');
    expect(quickRow.dataset.selected).toBe('false');

    // Single tap on + New Project button opens modal on Tap 1
    const newProjectBtn = inlineSidebar.querySelector<HTMLButtonElement>(
      'button[aria-label="新建项目"], button[aria-label="New project"]',
    )!;
    expect(newProjectBtn).not.toBeNull();
    await act(async () => {
      dispatchSingleTap(newProjectBtn, { x: 210, y: 72 });
    });
    await flush(4);
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('switches projects and opens New Project / Quick on the FIRST tap inside the slide-over left drawer and dismisses the drawer cleanly', async () => {
    setUserAgent('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(1133, 744);

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    // Open right workbench to enter auto-collapsed compact mode
    const wbToggle = container!.querySelector<HTMLButtonElement>(
      '[data-testid="project-workbench-toggle-btn"]',
    )!;
    await act(async () => {
      wbToggle.click();
    });
    await flush(4);

    // Open slide-over drawer
    const expandBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="project-expand-sidebar-btn"]',
    )!;
    await act(async () => {
      expandBtn.click();
    });
    await flush(4);

    const drawer = container!.querySelector<HTMLElement>('[data-testid="adaptive-sidebar-drawer"]')!;
    const drawerAside = container!.querySelector<HTMLElement>('[data-testid="sidebar-drawer-aside"]')!;
    expect(drawer.dataset.open).toBe('true');

    // First tap on pm-beta inside drawer switches project AND closes drawer
    const drawerBetaRow = drawerAside.querySelector<HTMLElement>('[data-testid="sidebar-pm-row-pm-beta"]')!;
    await act(async () => {
      dispatchSingleTap(drawerBetaRow, { x: 120, y: 220 });
    });
    await flush(4);

    expect(drawer.dataset.open).toBe('false');
    const inlineBetaRow = container!.querySelector<HTMLElement>(
      '[data-testid="sidebar-inline-aside"] [data-testid="sidebar-pm-row-pm-beta"]',
    )!;
    expect(inlineBetaRow.dataset.selected).toBe('true');

    // Switching to pm-beta (whose workbench is closed) auto-restores inline sidebar.
    // Open pm-beta's right workbench to re-enter compact drawer mode, then tap Quick and + New Project inside drawer.
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="project-workbench-toggle-btn"]')!.click();
    });
    await flush(4);
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="project-expand-sidebar-btn"]')!.click();
    });
    await flush(4);
    expect(drawer.dataset.open).toBe('true');

    const drawerNewBtn = drawerAside.querySelector<HTMLButtonElement>(
      'button[aria-label="新建项目"], button[aria-label="New project"]',
    )!;
    await act(async () => {
      dispatchSingleTap(drawerNewBtn, { x: 215, y: 74 });
    });
    await flush(4);
    expect(drawer.dataset.open).toBe('false');
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

    // Close modal, re-open drawer, and single-tap Quick Agents row -> switches to Quick AND dismisses drawer
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush(4);
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="project-expand-sidebar-btn"]')!.click();
    });
    await flush(4);
    expect(drawer.dataset.open).toBe('true');

    const drawerQuickRow = drawerAside.querySelector<HTMLElement>(
      '[data-testid="sidebar-quick-agents-row"]',
    )!;
    await act(async () => {
      dispatchSingleTap(drawerQuickRow, { x: 110, y: 120 });
    });
    await flush(4);
    expect(drawer.dataset.open).toBe('false');
    expect(
      container!.querySelector<HTMLElement>(
        '[data-testid="sidebar-inline-aside"] [data-testid="sidebar-quick-agents-row"]',
      )!.dataset.selected,
    ).toBe('true');
  });

  it('delivers the first tap on a project row even while a left-inline-open or left-drawer-open swipe settle animation is still in flight', async () => {
    setUserAgent('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(1133, 744);

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    const shell = container!.querySelector<HTMLElement>('[data-testid="workspace-shell"]')!;
    const inlineSidebar = container!.querySelector<HTMLElement>('[data-testid="sidebar-inline-aside"]')!;
    const drawerLayer = container!.querySelector<HTMLElement>('[data-testid="adaptive-sidebar-drawer"]')!;
    const drawerAside = container!.querySelector<HTMLElement>('[data-testid="sidebar-drawer-aside"]')!;

    // 1. Collapse inline sidebar via flick left
    await act(async () => {
      dispatchSwipe(inlineSidebar, [
        { x: 180, y: 260, t: 1000 },
        { x: 140, y: 261, t: 1030 },
        { x: 95, y: 262, t: 1065 },
      ]);
    });
    await waitMs(320);
    await flush(4);
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('true');

    // 2. Swipe right from left edge to pull open inline sidebar (`left-inline-open`),
    //    then IMMEDIATELY tap pm-beta inside drawerAside BEFORE the ~200ms settle finishes.
    await act(async () => {
      dispatchSwipe(shell, [
        { x: 16, y: 300, t: 2000 },
        { x: 80, y: 301, t: 2040 },
        { x: 150, y: 302, t: 2080 },
      ]);
    });
    await waitMs(40);

    const drawerBeta = drawerAside.querySelector<HTMLElement>('[data-testid="sidebar-pm-row-pm-beta"]')!;
    await act(async () => {
      drawerBeta.dispatchEvent(
        makeTouchEvent('touchstart', [{ clientX: 110, clientY: 220, identifier: 2 }], 2140),
      );
    });
    // Drawer must NOT be torn down off-screen on touchstart while tap is still active
    expect(drawerLayer.style.pointerEvents).toBe('auto');

    await act(async () => {
      drawerBeta.dispatchEvent(
        makeTouchEvent('touchend', [{ clientX: 110, clientY: 220, identifier: 2 }], 2165),
      );
      drawerBeta.click();
    });
    await waitMs(40);
    await flush(4);

    // Project switched on first tap AND inline sidebar settled cleanly open
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('false');
    expect(
      inlineSidebar.querySelector<HTMLElement>('[data-testid="sidebar-pm-row-pm-beta"]')!.dataset
        .selected,
    ).toBe('true');

    // 3. Open right workbench so left-edge swipe triggers `left-drawer-open`, then tap pm-alpha mid-settle
    const wbToggle = container!.querySelector<HTMLButtonElement>(
      '[data-testid="project-workbench-toggle-btn"]',
    )!;
    await act(async () => {
      wbToggle.click();
    });
    await flush(4);
    expect(inlineSidebar.dataset.sidebarCollapsed).toBe('true');

    await act(async () => {
      dispatchSwipe(shell, [
        { x: 16, y: 300, t: 3000 },
        { x: 85, y: 301, t: 3040 },
        { x: 155, y: 302, t: 3080 },
      ]);
    });
    await waitMs(40);

    const drawerAlpha = drawerAside.querySelector<HTMLElement>('[data-testid="sidebar-pm-row-pm-alpha"]')!;
    await act(async () => {
      dispatchSingleTap(drawerAlpha, { x: 110, y: 190, t: 3140 });
    });
    await waitMs(260);
    await flush(4);

    // Project switched to pm-alpha on first tap AND drawer stayed dismissed (never re-opened by stale settle)
    expect(drawerLayer.dataset.open).toBe('false');
    expect(
      inlineSidebar.querySelector<HTMLElement>('[data-testid="sidebar-pm-row-pm-alpha"]')!.dataset
        .selected,
    ).toBe('true');
  });

  it('switches projects on the FIRST tap in iPad portrait MobileShell (744x1133)', async () => {
    setUserAgent('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(744, 1133);

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    expect(container!.querySelector('[data-testid="mobile-shell"]')).not.toBeNull();
    const betaCard = container!.querySelector<HTMLElement>(
      '[data-testid="mobile-project-card-pm-beta"]',
    )!;
    expect(betaCard).not.toBeNull();

    await act(async () => {
      dispatchSingleTap(betaCard, { x: 160, y: 320 });
    });
    await flush(6);

    expect(container!.querySelector('[data-testid="mobile-conversation-view"]')).not.toBeNull();
  });

  it('keeps rename and archive actions visible on the selected project row in touch-adaptive mode while keeping unselected rows hidden and single-tap switchable', async () => {
    setUserAgent('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(1133, 744);

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    const inlineSidebar = container!.querySelector<HTMLElement>('[data-testid="sidebar-inline-aside"]')!;
    const alphaRow = inlineSidebar.querySelector<HTMLElement>('[data-testid="sidebar-pm-row-pm-alpha"]')!;
    const betaRow = inlineSidebar.querySelector<HTMLElement>('[data-testid="sidebar-pm-row-pm-beta"]')!;

    const alphaRename = alphaRow.querySelector<HTMLButtonElement>('[data-testid="sidebar-rename-btn-pm-alpha"]')!;
    const alphaArchive = alphaRow.querySelector<HTMLButtonElement>(
      'button[aria-label="归档项目"], button[aria-label="Archive project"]',
    )!;
    const betaRename = betaRow.querySelector<HTMLButtonElement>('[data-testid="sidebar-rename-btn-pm-beta"]')!;
    const betaArchive = betaRow.querySelector<HTMLButtonElement>(
      'button[aria-label="归档项目"], button[aria-label="Archive project"]',
    )!;

    // Selected row (pm-alpha) permanently exposes rename & archive on touch; unselected row (pm-beta) keeps them hidden
    expect(alphaRow.dataset.selected).toBe('true');
    expect(betaRow.dataset.selected).toBe('false');
    expect(window.getComputedStyle(alphaRename).display).toBe('inline-flex');
    expect(window.getComputedStyle(alphaArchive).display).toBe('inline-flex');
    expect(window.getComputedStyle(betaRename).display).toBe('none');
    expect(window.getComputedStyle(betaArchive).display).toBe('none');

    // Tapping rename on selected row opens rename modal on Tap 1
    await act(async () => {
      dispatchSingleTap(alphaRename, { x: 185, y: 180 });
    });
    await flush(4);
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush(4);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    // Tapping archive on selected row opens archive modal on Tap 1
    await act(async () => {
      dispatchSingleTap(alphaArchive, { x: 210, y: 180 });
    });
    await flush(4);
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush(4);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    // Single-tapping unselected pm-beta switches immediately on Tap 1 and moves visible actions to pm-beta
    await act(async () => {
      dispatchSingleTap(betaRow, { x: 110, y: 215 });
    });
    await flush(4);

    expect(betaRow.dataset.selected).toBe('true');
    expect(alphaRow.dataset.selected).toBe('false');
    expect(window.getComputedStyle(betaRename).display).toBe('inline-flex');
    expect(window.getComputedStyle(betaArchive).display).toBe('inline-flex');
    expect(window.getComputedStyle(alphaRename).display).toBe('none');
    expect(window.getComputedStyle(alphaArchive).display).toBe('none');
  });
});
