import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, PmRecord, WorkbenchPtyConnection } from '../../../bridge/types';
import { createSidePanelState, makeSidePanelStorageKey, saveSidePanelTabs } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import {
  applyStickyCtrlKey,
  isLegacyGatewayTerminalError,
  MobileConversationView,
  mobileHostAdapter,
} from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface MockVisualViewport {
  height: number;
  offsetTop: number;
  pageTop: number;
  emit: (eventName: 'resize' | 'scroll') => void;
  addEventListener: (eventName: string, fn: () => void) => void;
  removeEventListener: (eventName: string, fn: () => void) => void;
}

function installMockViewport(initialHeight: number): MockVisualViewport {
  const listeners = new Map<string, Set<() => void>>();
  const vv: MockVisualViewport = {
    height: initialHeight,
    offsetTop: 0,
    pageTop: 0,
    emit(eventName) {
      for (const fn of listeners.get(eventName) ?? []) fn();
    },
    addEventListener(eventName, fn) {
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName)!.add(fn);
    },
    removeEventListener(eventName, fn) {
      listeners.get(eventName)?.delete(fn);
    },
  };
  vi.stubGlobal('innerHeight', initialHeight);
  vi.stubGlobal('scrollY', 0);
  vi.stubGlobal('visualViewport', vv);
  vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(initialHeight);
  return vv;
}

interface MockPtyHandle extends WorkbenchPtyConnection {
  written: string[];
  resizes: Array<{ cols: number; rows: number }>;
  emitData: (text: string) => void;
  emitExit: (code?: number | null) => void;
  emitError: (msg: string) => void;
}

function createMockPtyHandle(): MockPtyHandle {
  const written: string[] = [];
  const resizes: Array<{ cols: number; rows: number }> = [];
  let onDataCb: ((bytes: Uint8Array) => void) | null = null;
  let onExitCb: ((code?: number | null) => void) | null = null;
  let onErrorCb: ((msg: string) => void) | null = null;

  const handle: MockPtyHandle = {
    written,
    resizes,
    write: vi.fn((data: string | Uint8Array) => {
      if (typeof data === 'string') {
        written.push(data);
      } else {
        written.push(new TextDecoder('utf-8').decode(data));
      }
    }),
    resize: vi.fn((cols: number, rows: number) => {
      resizes.push({ cols, rows });
    }),
    close: vi.fn(),
    emitData(text: string) {
      onDataCb?.(new TextEncoder().encode(text));
    },
    emitExit(code = 0) {
      onExitCb?.(code);
    },
    emitError(msg: string) {
      onErrorCb?.(msg);
    },
  };

  Object.defineProperty(handle, '_bindCallbacks', {
    value: (opts: {
      onData: (bytes: Uint8Array) => void;
      onExit?: (code?: number | null) => void;
      onError?: (msg: string) => void;
    }) => {
      onDataCb = opts.onData;
      onExitCb = opts.onExit ?? null;
      onErrorCb = opts.onError ?? null;
    },
  });

  return handle;
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('iOS Mobile Native Terminal (xterm.js + PTY WebSocket + keyboard & isolation)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let ptyHandles: MockPtyHandle[];
  let spawnCounter: number;

  const project: PmRecord = {
    name: 'pm-project-a',
    slug: 'project-a',
    display_name: 'project-a',
    repo: '/workspace/project-a',
    terminal: 't-pm',
    pane: 'hc:t-pm',
    status: 'idle',
  };

  const pmTerminal: HcTerminal = {
    address: 't-pm',
    name: 'pm-project-a',
    labels: {},
    argv: ['claude'],
    cwd: '/workspace/project-a',
    state: 'live',
    created_ms: 1796119000000,
  };

  const workerTerminal: HcTerminal = {
    address: 't-worker',
    name: 'worker-1',
    labels: {},
    argv: ['codex'],
    cwd: '/workspace/project-a',
    state: 'live',
    created_ms: 1796119100000,
  };

  function setupMocks(opts?: { hostId?: string }) {
    const activeHost = opts?.hostId ?? 'host-a';
    ptyHandles = [];
    spawnCounter = 0;

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/workspace/.dudu',
      lang: 'en',
      pms: [project],
      tasks: [],
      quick_sessions: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [pmTerminal, workerTerminal],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: [
        { seq: 1, type: 'user', pm: 'pm-project-a', text: 'Open terminal', at: '2026-12-03 04:50:00' },
        { seq: 2, type: 'pm', pm: 'pm-project-a', text: 'Ready.', at: '2026-12-03 04:51:00' },
      ],
      from: 0,
      offset: 0,
      earlier: false,
    });
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'getActiveHostId').mockReturnValue(activeHost);
    vi.spyOn(mobileHostAdapter, 'listRemoteHosts').mockResolvedValue([
      { id: activeHost, name: activeHost, url: `https://${activeHost}.example`, online: true },
    ]);
    vi.spyOn(mobileHostAdapter, 'getActiveHostId').mockResolvedValue(activeHost);
    vi.spyOn(mobileHostAdapter, 'getConnectionStatus').mockResolvedValue('connected');

    const spawnSpy = vi.spyOn(tauriBridge, 'hcSpawnWorkbenchShell').mockImplementation(async () => {
      spawnCounter += 1;
      const addr = `sh-${spawnCounter}`;
      return {
        address: addr,
        name: `shell-${spawnCounter}`,
        labels: { dudu_workbench_shell: '1', dudu_project: 'project-a' },
        argv: ['zsh'],
        cwd: '/workspace/project-a',
        state: 'live',
        created_ms: 1796119500000 + spawnCounter * 1000,
      };
    });

    const verifySpy = vi
      .spyOn(tauriBridge, 'hcVerifyWorkbenchShell')
      .mockImplementation(async (address: string) => ({
        address,
        name: `verified-${address}`,
        labels: { dudu_workbench_shell: '1', dudu_project: 'project-a' },
        argv: ['zsh'],
        cwd: '/workspace/project-a',
        state: 'live',
        created_ms: 1796119500000,
      }));

    const closeSpy = vi.spyOn(tauriBridge, 'hcCloseWorkbenchShell').mockResolvedValue({
      code: 0,
      stdout: '',
      stderr: '',
    });

    const openPtySpy = vi.spyOn(tauriBridge, 'openWorkbenchPty').mockImplementation(async (options) => {
      const handle = createMockPtyHandle();
      (
        handle as unknown as {
          _bindCallbacks: (o: typeof options) => void;
        }
      )._bindCallbacks(options);
      ptyHandles.push(handle);
      return handle;
    });

    return { spawnSpy, verifySpy, closeSpy, openPtySpy };
  }

  let memStore: Map<string, string>;

  beforeEach(() => {
    memStore = new Map<string, string>();
    const storageMock: Storage = {
      get length() {
        return memStore.size;
      },
      clear() {
        memStore.clear();
      },
      getItem(k: string) {
        return memStore.has(k) ? memStore.get(k)! : null;
      },
      key(index: number) {
        return Array.from(memStore.keys())[index] ?? null;
      },
      removeItem(k: string) {
        memStore.delete(k);
      },
      setItem(k: string, v: string) {
        memStore.set(k, String(v));
      },
    };
    vi.stubGlobal('localStorage', storageMock);
    Object.defineProperty(window, 'localStorage', {
      value: storageMock,
      configurable: true,
      writable: true,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container?.remove();
    memStore?.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('maps sticky Ctrl keys and classifies legacy gateway terminal errors accurately', () => {
    expect(applyStickyCtrlKey('c')).toBe('\x03');
    expect(applyStickyCtrlKey('C')).toBe('\x03');
    expect(applyStickyCtrlKey('d')).toBe('\x04');
    expect(applyStickyCtrlKey('r')).toBe('\x12');
    expect(applyStickyCtrlKey('l')).toBe('\x0c');
    expect(applyStickyCtrlKey('ab')).toBeNull();
    expect(applyStickyCtrlKey('1')).toBeNull();

    expect(isLegacyGatewayTerminalError('HTTP 404: api route not found')).toBe(true);
    expect(isLegacyGatewayTerminalError('WebSocket closed before ready')).toBe(true);
    expect(isLegacyGatewayTerminalError('permission denied')).toBe(false);
  });

  it('opens mobile Terminal from both the top header button and MobileWorkbenchSheet, adapts to iOS visualViewport keyboard without double-offset, and sends accessory keys without stealing focus', async () => {
    const vv = installMockViewport(844);
    const { spawnSpy, openPtySpy } = setupMocks();
    const backHandlers: Array<(() => boolean) | null> = [];

    await act(async () => {
      root!.render(
        <AppProvider>
          <MobileConversationView
            onBackToProjects={() => {}}
            onRegisterBackHandler={(fn) => backHandlers.push(fn)}
          />
        </AppProvider>,
      );
      await flushMicrotasks();
    });

    // 1. Open from MobileWorkbenchSheet's Terminal segment
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-workbench-btn"]')!.click();
      await flushMicrotasks();
    });
    const workbenchTerminalTab = container.querySelector<HTMLButtonElement>(
      '[data-testid="workbench-tab-terminal"]',
    );
    expect(workbenchTerminalTab).toBeTruthy();

    await act(async () => {
      workbenchTerminalTab!.click();
      await flushMicrotasks(6);
    });

    const termView = container.querySelector<HTMLDivElement>('[data-testid="mobile-terminal-view"]');
    expect(termView).toBeTruthy();
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy).toHaveBeenCalledWith({
      cwd: '/workspace/project-a',
      machine: null,
      project: 'project-a',
    });
    expect(openPtySpy).toHaveBeenCalledTimes(1);
    expect(openPtySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        terminal: 'sh-1',
        project: 'project-a',
      }),
    );
    expect(container.querySelector('[data-testid="mobile-terminal-active-address"]')?.textContent).toBe(
      'sh-1',
    );
    // Updating `sidePanel` with `terminal:terminal` must NEVER reopen MobileWorkbenchSheet as a doc
    expect(container.querySelector('[data-testid="workbench-sheet"]')).toBeNull();

    // 2. Simulate real iOS WKWebView soft keyboard open (312px keyboard with 312px pan -> viewportTop=312, bottomOffset=0, zero double-offset)
    await act(async () => {
      vi.stubGlobal('innerHeight', 532);
      vi.stubGlobal('scrollY', 312);
      vv.height = 532;
      vv.offsetTop = 312;
      vv.pageTop = 312;
      vv.emit('resize');
      await flushMicrotasks();
    });
    expect(termView!.getAttribute('data-keyboard-open')).toBe('true');
    expect(termView!.style.top).toBe('312px');
    expect(termView!.style.bottom).toBe('0px');

    // 3. Test accessory key bar sequences & preventDefault on pointerDown so keyboard stays up
    const escBtn = container.querySelector<HTMLButtonElement>('[data-testid="mobile-term-key-esc"]')!;
    const pointerDownEvt = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    escBtn.dispatchEvent(pointerDownEvt);
    expect(pointerDownEvt.defaultPrevented).toBe(true);

    await act(async () => {
      escBtn.click();
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-term-key-tab"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-term-key-ctrl-c"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-term-key-ctrl-d"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-term-key-ctrl-l"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-term-key-up"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-term-key-down"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-term-key-left"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-term-key-right"]')!.click();
    });
    expect(ptyHandles[0].written).toEqual([
      '\x1b',
      '\t',
      '\x03',
      '\x04',
      '\x0c',
      '\x1b[A',
      '\x1b[B',
      '\x1b[D',
      '\x1b[C',
    ]);

    // Sticky Ctrl toggle state
    const ctrlBtn = container.querySelector<HTMLButtonElement>('[data-testid="mobile-term-key-ctrl"]')!;
    expect(ctrlBtn.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      ctrlBtn.click();
    });
    expect(ctrlBtn.getAttribute('aria-pressed')).toBe('true');

    // 4. System back handler closes MobileTerminalView first without killing the shell
    const latestBack = backHandlers[backHandlers.length - 1];
    expect(latestBack).toBeTruthy();
    await act(async () => {
      expect(latestBack!()).toBe(true);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="mobile-terminal-view"]')).toBeNull();
    expect(ptyHandles[0].close).toHaveBeenCalledTimes(1);

    // 5. Reopen via top-bar terminal button -> reconnects to existing sh-1 without spawning a duplicate
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-terminal-btn"]')!.click();
      await flushMicrotasks(6);
    });
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(openPtySpy).toHaveBeenCalledTimes(2);
    expect(openPtySpy).toHaveBeenLastCalledWith(expect.objectContaining({ terminal: 'sh-1' }));
  });

  it('supports multiple independent shells, preserves pill with retry on close failure, and strictly blocks PM/worker or cross-gateway terminal attachment', async () => {
    installMockViewport(844);
    const { spawnSpy, verifySpy, closeSpy, openPtySpy } = setupMocks({ hostId: 'host-a' });

    await act(async () => {
      root!.render(
        <AppProvider>
          <MobileConversationView onBackToProjects={() => {}} />
        </AppProvider>,
      );
      await flushMicrotasks();
    });

    // Open mobile terminal -> spawns sh-1
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-terminal-btn"]')!.click();
      await flushMicrotasks(6);
    });
    expect(container.querySelector('[data-testid="mobile-terminal-shell-pill-sh-1"]')).toBeTruthy();

    // Create Shell 2 -> spawns sh-2 and switches active PTY to sh-2
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-terminal-new-shell-btn"]')!.click();
      await flushMicrotasks(6);
    });
    expect(spawnSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="mobile-terminal-shell-pill-sh-2"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mobile-terminal-active-address"]')?.textContent).toBe(
      'sh-2',
    );

    // Simulate close failure on sh-2 -> pill MUST stay intact and show retry button
    closeSpy.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'hc close failed' });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-terminal-close-pill-sh-2"]')!.click();
      await flushMicrotasks(4);
    });
    expect(container.querySelector('[data-testid="mobile-terminal-shell-pill-sh-2"]')).toBeTruthy();
    const retryCloseBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-terminal-retry-close-btn"]',
    );
    expect(retryCloseBtn).toBeTruthy();

    // Retry close succeeds -> sh-2 removed (and project ownership passed!) and sh-1 becomes active
    closeSpy.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
    await act(async () => {
      retryCloseBtn!.click();
      await flushMicrotasks(6);
    });
    expect(closeSpy).toHaveBeenCalledWith('sh-2', null, 'project-a');
    expect(container.querySelector('[data-testid="mobile-terminal-shell-pill-sh-2"]')).toBeNull();
    expect(container.querySelector('[data-testid="mobile-terminal-active-address"]')?.textContent).toBe(
      'sh-1',
    );

    // Restart sh-1 -> MUST also pass `'project-a'` to hcCloseWorkbenchShell
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-terminal-restart-btn"]')!.click();
      await flushMicrotasks(6);
    });
    expect(closeSpy).toHaveBeenCalledWith('sh-1', null, 'project-a');
    expect(container.querySelector('[data-testid="mobile-terminal-active-address"]')?.textContent).toBe(
      'sh-3',
    );

    // Now test strict PM/worker & cross-gateway isolation:
    // Seed persisted shell under host-a (must NOT bleed into host-b) AND a forged PM terminal `t-pm` under host-b.
    await act(async () => root!.unmount());
    root = createRoot(container);
    memStore.clear();
    saveSidePanelTabs(
      makeSidePanelStorageKey('host-a', 'pm-project-a'),
      createSidePanelState({
        activeTabKey: 'terminal:terminal',
        tabs: [
          {
            key: 'terminal:terminal',
            kind: 'terminal',
            id: 'terminal',
            title: 'Terminal',
            pinned: true,
            lastActiveAt: Date.now(),
            payload: {
              activeShellAddress: 'sh-host-a',
              shells: [
                {
                  address: 'sh-host-a',
                  label: 'Shell 1',
                  cwd: '/workspace/project-a',
                  machine: '',
                  hostId: 'host-a',
                  project: 'project-a',
                },
              ],
            },
          },
        ],
      }),
    );
    saveSidePanelTabs(
      makeSidePanelStorageKey('host-b', 'pm-project-a'),
      createSidePanelState({
        activeTabKey: 'terminal:terminal',
        tabs: [
          {
            key: 'terminal:terminal',
            kind: 'terminal',
            id: 'terminal',
            title: 'Terminal',
            pinned: true,
            lastActiveAt: Date.now(),
            payload: {
              activeShellAddress: 't-pm',
              shells: [
                {
                  address: 't-pm',
                  label: 'Shell 1',
                  cwd: '/workspace/project-a',
                  machine: '',
                  hostId: 'host-b',
                  project: 'project-a',
                },
              ],
            },
          },
        ],
      }),
    );

    vi.restoreAllMocks();
    installMockViewport(844);
    const mocksB = setupMocks({ hostId: 'host-b' });
    // Backend returns PM terminal WITHOUT `dudu_workbench_shell=1`
    mocksB.verifySpy.mockResolvedValueOnce(pmTerminal);

    await act(async () => {
      root!.render(
        <AppProvider>
          <MobileConversationView onBackToProjects={() => {}} />
        </AppProvider>,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-terminal-btn"]')!.click();
      await flushMicrotasks(6);
    });

    // Security check MUST block attaching to `t-pm`, and host-a's `sh-host-a` must NEVER appear
    expect(mocksB.verifySpy).toHaveBeenCalledWith('t-pm', 'project-a', null);
    expect(mocksB.openPtySpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mobile-terminal-shell-pill-sh-host-a"]')).toBeNull();
    expect(container.querySelector('[data-testid="mobile-terminal-error-banner"]')).toBeTruthy();
    expect(verifySpy).toBeDefined();
    expect(openPtySpy).toBeDefined();
  });

  it('shows clear legacy gateway upgrade notice with Copy cd fallback when gateway lacks PTY endpoints', async () => {
    installMockViewport(844);
    const { spawnSpy } = setupMocks({ hostId: 'host-legacy' });
    spawnSpy.mockRejectedValueOnce(new Error('HTTP 404: api route not found'));

    await act(async () => {
      root!.render(
        <AppProvider>
          <MobileConversationView onBackToProjects={() => {}} />
        </AppProvider>,
      );
      await flushMicrotasks();
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-terminal-btn"]')!.click();
      await flushMicrotasks(6);
    });

    const notice = container.querySelector('[data-testid="mobile-terminal-legacy-notice"]');
    expect(notice).toBeTruthy();
    expect(notice!.textContent).toContain('/api/v1/workbench/shell/ws');
    expect(container.querySelector('[data-testid="mobile-terminal-retry-spawn-btn"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mobile-terminal-copy-cd-btn"]')).toBeTruthy();
  });
});
