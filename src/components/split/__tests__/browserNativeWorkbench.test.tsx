// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { WorkbenchEventPayload } from '../../../bridge/types';
import { AppProvider, useApp } from '../../../state/AppContext';
import { ModalShell } from '../../ui/ModalShell';
import { resetOverlayRegistryForTests } from '../../ui/OverlayRegistry';
import { SplitWorkbench } from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    key(i: number) {
      return [...map.keys()][i] ?? null;
    },
    removeItem(k: string) {
      map.delete(k);
    },
    setItem(k: string, v: string) {
      map.set(k, String(v));
    },
  };
}

function NativeWorkbenchHarness() {
  const { sidePanel, dispatchSidePanel } = useApp();
  const [modalOpen, setModalOpen] = useState(false);

  return (
    <div data-testid="native-harness" data-panel-open={sidePanel.panelOpen ? 'true' : 'false'}>
      <button
        type="button"
        data-testid="toggle-modal-btn"
        onClick={() => setModalOpen((v) => !v)}
      >
        Toggle Modal
      </button>
      <button
        type="button"
        data-testid="open-manual-browser-btn"
        onClick={() =>
          dispatchSidePanel((prev) => ({
            ...prev,
            panelOpen: true,
            showingIndex: false,
            activeTabKey: 'browser:manual-1',
            tabs: [
              ...prev.tabs,
              {
                id: 'browser:manual-1',
                key: 'browser:manual-1',
                kind: 'browser',
                title: 'Manual',
                pinned: false,
                lastActiveAt: Date.now(),
                payload: {
                  url: 'http://localhost:5173/manual',
                  history: ['http://localhost:5173/manual'],
                  historyIdx: 0,
                },
              },
            ],
            paneLayout: {
              type: 'leaf',
              id: 'pane-1',
              tabKeys: [...prev.tabs.map((t) => t.key), 'browser:manual-1'],
              activeTabKey: 'browser:manual-1',
            },
            focusedPaneId: 'pane-1',
          }))
        }
      >
        Open Manual Browser
      </button>
      <button
        type="button"
        data-testid="collapse-workbench-btn"
        onClick={() => dispatchSidePanel((prev) => ({ ...prev, panelOpen: false }))}
      >
        Collapse
      </button>
      <SplitWorkbench viewWidth={1280} />
      <ModalShell open={modalOpen} onClose={() => setModalOpen(false)} title="Settings">
        <div>Modal Body</div>
      </ModalShell>
    </div>
  );
}

function setupMockBridge(nativeSupported: boolean) {
  let workbenchHandler: ((payload: WorkbenchEventPayload) => void) | null = null;

  vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
  vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
  vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
  vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
    platform: 'macos',
    ledgerHome: '/workspace/.dudu',
    hcAvailable: true,
    pmlibAvailable: true,
    pythonPath: '/usr/bin/python3',
    gitAvailable: true,
  } as never);
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
    home: '/workspace/.dudu',
    lang: 'zh',
    pms: [
      {
        name: 'pm-project-a',
        project: 'project-a',
        slug: 'project-a',
        repo: '/workspace/project-a',
        status: 'working',
      },
    ],
    tasks: [],
    quick_sessions: [],
    events: [],
  } as never);
  vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({} as never);
  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
    terminals: [],
    machines: [],
    hidden_finished: 0,
  } as never);
  vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
    agents: {},
    bundled: null,
    summary: { detected: [], installed: [], ready: [], outdated: [] },
  });
  vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue(undefined);
  vi.spyOn(tauriBridge, 'sendNotification').mockResolvedValue(undefined);
  vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
  vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
  vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
  vi.spyOn(tauriBridge, 'takePendingTrayNavigate').mockResolvedValue(null);
  vi.spyOn(tauriBridge, 'takePendingWorkbenchEvents').mockResolvedValue([]);
  vi.spyOn(tauriBridge, 'onWorkbenchEvent').mockImplementation(async (handler) => {
    workbenchHandler = handler;
    return () => {
      workbenchHandler = null;
    };
  });

  const capsSpy = vi.spyOn(tauriBridge, 'workbenchNativeCapabilities').mockResolvedValue({
    supported: nativeSupported,
    platform: nativeSupported ? 'macos' : 'web',
    engine: nativeSupported ? 'wkwebview' : 'none',
    isolatedWorld: nativeSupported,
  });
  const syncSpy = vi.spyOn(tauriBridge, 'workbenchNativeSync').mockImplementation(async (args) => ({
    sessionId: args.sessionId || 'wb_assigned',
    url: args.url,
    previewUrl: args.previewUrl ?? null,
    lease: { holder: 'none', updatedAtMs: Date.now() },
  }));
  const hideSpy = vi.spyOn(tauriBridge, 'workbenchNativeHide').mockResolvedValue(undefined);
  const hideAllSpy = vi.spyOn(tauriBridge, 'workbenchNativeHideAll').mockResolvedValue(undefined);
  const closeSpy = vi.spyOn(tauriBridge, 'workbenchNativeClose').mockResolvedValue(undefined);
  const previewSpy = vi
    .spyOn(tauriBridge, 'workbenchNativeCapturePreview')
    .mockResolvedValue('data:image/png;base64,iVBORw0KGgo=');
  const takeoverSpy = vi.spyOn(tauriBridge, 'workbenchLeaseTakeover').mockResolvedValue({
    holder: 'human',
    updatedAtMs: Date.now(),
  });
  const releaseSpy = vi.spyOn(tauriBridge, 'workbenchLeaseRelease').mockResolvedValue({
    holder: 'none',
    updatedAtMs: Date.now(),
  });

  return {
    emit(ev: WorkbenchEventPayload) {
      if (!workbenchHandler) throw new Error('workbench listener not ready');
      workbenchHandler(ev);
    },
    capsSpy,
    syncSpy,
    hideSpy,
    hideAllSpy,
    closeSpy,
    previewSpy,
    takeoverSpy,
    releaseSpy,
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('Desktop Native Child WKWebView anchoring, airspace & lease UI', () => {
  let container!: HTMLDivElement;
  let root!: ReturnType<typeof createRoot>;
  let origGetBoundingClientRect: typeof Element.prototype.getBoundingClientRect;
  let memStorage!: Storage;

  beforeEach(() => {
    resetOverlayRegistryForTests();
    memStorage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: memStorage,
    });
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      writable: true,
      value: memStorage,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1280 });
    origGetBoundingClientRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      if (this.getAttribute && this.getAttribute('data-testid') === 'browser-native-viewport') {
        return {
          x: 680,
          y: 84,
          left: 680,
          top: 84,
          right: 1260,
          bottom: 820,
          width: 580,
          height: 736,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetBoundingClientRect.call(this);
    };
  });

  afterEach(() => {
    Element.prototype.getBoundingClientRect = origGetBoundingClientRect;
    if (root) {
      act(() => {
        root.unmount();
      });
    }
    container.remove();
    memStorage.clear();
    resetOverlayRegistryForTests();
    vi.restoreAllMocks();
  });

  it('anchors native child WKWebView to viewport bounds, hides on ModalShell overlay & collapse, and wires lease bar', async () => {
    const mocks = setupMockBridge(true);

    await act(async () => {
      root.render(
        <AppProvider>
          <NativeWorkbenchHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      mocks.emit({
        wpp: 1,
        event: 'intent',
        eventId: 'wbe-nat-1',
        op: 'open',
        sessionId: 'wb_nat01',
        tabId: 'wb_nat01',
        projectSlug: 'project-a',
        url: 'http://localhost:5173/',
        title: 'App',
        epoch: 1,
        reloadNonce: 0,
      });
    });
    await flushMicrotasks();

    // Renders native viewport placeholder, NOT iframe
    expect(container.querySelector('[data-testid="browser-preview-iframe"]')).toBeNull();
    const nativeViewport = container.querySelector(
      '[data-testid="browser-native-viewport"]',
    ) as HTMLElement;
    expect(nativeViewport).not.toBeNull();
    expect(nativeViewport.dataset.nativeHidden).toBe('false');
    expect(mocks.syncSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'wb_nat01',
        url: 'http://localhost:5173/',
        visible: true,
        bounds: { x: 680, y: 84, width: 580, height: 736 },
      }),
    );

    // 1. Opening a ModalShell MUST immediately hide the native WKWebView (never obscure modals!)
    const toggleModalBtn = container.querySelector(
      '[data-testid="toggle-modal-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      toggleModalBtn.click();
    });
    await flushMicrotasks();
    expect(nativeViewport.dataset.nativeHidden).toBe('true');
    expect(mocks.hideSpy).toHaveBeenCalledWith('wb_nat01', expect.any(Number));

    // Closing ModalShell restores native view visibility
    mocks.syncSpy.mockClear();
    await act(async () => {
      toggleModalBtn.click();
    });
    await flushMicrotasks();
    expect(nativeViewport.dataset.nativeHidden).toBe('false');
    expect(mocks.syncSpy).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'wb_nat01', visible: true }),
    );

    // 2. Lease events show AgentDriveBar with Take Over / Resume Agent buttons
    await act(async () => {
      mocks.emit({
        wpp: 1,
        event: 'lease',
        eventId: 'wbe-lease-1',
        op: 'click',
        sessionId: 'wb_nat01',
        holder: 'agent',
        caption: 'click @e3',
        tsMs: Date.now(),
      });
    });
    const driveBar = container.querySelector('[data-testid="browser-agent-drive-bar"]') as HTMLElement;
    expect(driveBar).not.toBeNull();
    expect(driveBar.dataset.leaseHolder).toBe('agent');
    expect(driveBar.textContent).toContain('click @e3');

    const takeoverBtn = container.querySelector(
      '[data-testid="browser-lease-takeover-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      takeoverBtn.click();
    });
    expect(mocks.takeoverSpy).toHaveBeenCalledWith('wb_nat01');

    await act(async () => {
      mocks.emit({
        wpp: 1,
        event: 'lease',
        eventId: 'wbe-lease-2',
        op: 'lease',
        sessionId: 'wb_nat01',
        holder: 'human',
        tsMs: Date.now(),
      });
    });
    const releaseBtn = container.querySelector(
      '[data-testid="browser-lease-release-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      releaseBtn.click();
    });
    expect(mocks.releaseSpy).toHaveBeenCalledWith('wb_nat01');

    // 3. Collapsing workbench calls workbenchNativeHideAll
    mocks.hideAllSpy.mockClear();
    const collapseBtn = container.querySelector(
      '[data-testid="collapse-workbench-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      collapseBtn.click();
    });
    await flushMicrotasks();
    expect(mocks.hideAllSpy).toHaveBeenCalled();
  });

  it('gracefully falls back to iframe when native capabilities are unsupported (Web / iOS / remote)', async () => {
    const mocks = setupMockBridge(false);

    await act(async () => {
      root.render(
        <AppProvider>
          <NativeWorkbenchHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      mocks.emit({
        wpp: 1,
        event: 'intent',
        eventId: 'wbe-fb-1',
        op: 'open',
        sessionId: 'wb_fb01',
        tabId: 'wb_fb01',
        projectSlug: 'project-a',
        url: 'http://localhost:5173/fallback',
        epoch: 1,
        reloadNonce: 0,
      });
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="browser-native-viewport"]')).toBeNull();
    const iframe = container.querySelector(
      '[data-testid="browser-preview-iframe"]',
    ) as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute('src')).toBe('http://localhost:5173/fallback');
    expect(mocks.syncSpy).not.toHaveBeenCalled();
  });

  it('hides immediately on modal open without waiting for screenshot and guards rapid toggle with monotonic syncSeq', async () => {
    const mocks = setupMockBridge(true);

    // Simulate a hung/slow screenshot capture — hide MUST NOT wait for it!
    mocks.previewSpy.mockImplementation(() => new Promise<string | null>(() => {}));

    // Stateful host simulator mirroring Rust NativeWebviewHost's monotonic `last_sync_seq` guard:
    // deliberately delay the hide RPC so it resolves AFTER the subsequent restore sync RPC!
    let hostLastSeq = 0;
    let hostVisible = false;
    const pendingHides: Array<() => void> = [];

    mocks.syncSpy.mockImplementation(async (args) => {
      const seq = args.syncSeq ?? 0;
      if (seq === 0 || seq >= hostLastSeq) {
        hostLastSeq = Math.max(hostLastSeq, seq);
        hostVisible = args.visible;
      }
      return {
        sessionId: args.sessionId || 'wb_race',
        url: args.url,
        previewUrl: args.previewUrl ?? null,
        lease: { holder: 'none', updatedAtMs: Date.now() },
      };
    });

    mocks.hideSpy.mockImplementation(async (_sid, syncSeq) => {
      const seq = syncSeq ?? 0;
      await new Promise<void>((resolve) => {
        pendingHides.push(() => {
          if (seq === 0 || seq >= hostLastSeq) {
            hostLastSeq = Math.max(hostLastSeq, seq);
            hostVisible = false;
          }
          resolve();
        });
      });
    });

    await act(async () => {
      root.render(
        <AppProvider>
          <NativeWorkbenchHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      mocks.emit({
        wpp: 1,
        event: 'intent',
        eventId: 'wbe-race-1',
        op: 'open',
        sessionId: 'wb_race01',
        tabId: 'wb_race01',
        projectSlug: 'project-a',
        url: 'http://localhost:5173/race',
        epoch: 1,
        reloadNonce: 0,
      });
    });
    await flushMicrotasks();
    expect(hostVisible).toBe(true);

    const toggleModalBtn = container.querySelector(
      '[data-testid="toggle-modal-btn"]',
    ) as HTMLButtonElement;

    // 1. Open modal -> workbenchNativeHide MUST be invoked IMMEDIATELY without calling/waiting capturePreview
    mocks.hideSpy.mockClear();
    mocks.previewSpy.mockClear();
    await act(async () => {
      toggleModalBtn.click();
    });
    expect(mocks.hideSpy).toHaveBeenCalledTimes(1);
    const hideSeq = mocks.hideSpy.mock.calls[0][1] as number;
    expect(typeof hideSeq).toBe('number');
    expect(hideSeq).toBeGreaterThan(0);
    expect(mocks.previewSpy).not.toHaveBeenCalled();

    // 2. Rapidly close modal BEFORE the delayed hide RPC completes -> sync(visible=true) gets strictly higher syncSeq!
    mocks.syncSpy.mockClear();
    await act(async () => {
      toggleModalBtn.click();
    });
    await flushMicrotasks();
    expect(mocks.syncSpy).toHaveBeenCalledTimes(1);
    const restoreSeq = mocks.syncSpy.mock.calls[0][0].syncSeq as number;
    expect(restoreSeq).toBeGreaterThan(hideSeq);
    expect(hostVisible).toBe(true);

    // 3. Now flush the late, stale hide RPC (hideSeq < restoreSeq) -> MUST be discarded so view stays visible!
    await act(async () => {
      for (const fn of pendingHides.splice(0)) fn();
      await Promise.resolve();
    });
    expect(hostVisible).toBe(true);
  });

  it('hides immediately via hideAll when modal opens before manual tab receives sessionId, and hides newly created view when late creation ack arrives', async () => {
    const mocks = setupMockBridge(true);

    let resolveCreateSync:
      | ((res: {
          sessionId: string;
          url: string;
          previewUrl: string | null;
          lease: { holder: 'none'; updatedAtMs: number };
        }) => void)
      | null = null;

    mocks.syncSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreateSync = resolve;
        }),
    );

    await act(async () => {
      root.render(
        <AppProvider>
          <NativeWorkbenchHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // 1. User manually opens a Browser tab (NO sessionId yet!) -> triggers in-flight workbenchNativeSync({ sessionId: null })
    mocks.syncSpy.mockClear();
    const openManualBtn = container.querySelector(
      '[data-testid="open-manual-browser-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      openManualBtn.click();
    });
    await flushMicrotasks();

    expect(mocks.syncSpy).toHaveBeenCalledTimes(1);
    const createCallArgs = mocks.syncSpy.mock.calls[0][0];
    expect(createCallArgs.sessionId).toBeNull();
    expect(createCallArgs.visible).toBe(true);
    const createSeq = createCallArgs.syncSeq as number;
    expect(createSeq).toBeGreaterThan(0);
    expect(resolveCreateSync).not.toBeNull();

    // 2. Modal opens BEFORE workbenchNativeSync resolves (still NO sessionId!) -> MUST immediately call workbenchNativeHideAll(seq > createSeq)!
    mocks.hideAllSpy.mockClear();
    mocks.hideSpy.mockClear();
    const toggleModalBtn = container.querySelector(
      '[data-testid="toggle-modal-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      toggleModalBtn.click();
    });
    await flushMicrotasks();

    expect(mocks.hideAllSpy).toHaveBeenCalledTimes(1);
    const hideAllSeq = mocks.hideAllSpy.mock.calls[0][0] as number;
    expect(hideAllSeq).toBeGreaterThan(createSeq);

    // 3. Late creation ack now resolves with `wb_manual_late` while modal is STILL open ->
    //    MUST immediately call workbenchNativeHide('wb_manual_late', hideSeq > hideAllSeq) so it NEVER covers the modal!
    await act(async () => {
      resolveCreateSync!({
        sessionId: 'wb_manual_late',
        url: 'http://localhost:5173/manual',
        previewUrl: null,
        lease: { holder: 'none', updatedAtMs: Date.now() },
      });
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(mocks.hideSpy).toHaveBeenCalledWith('wb_manual_late', expect.any(Number));
    const lateHideSeq = mocks.hideSpy.mock.calls[0][1] as number;
    expect(lateHideSeq).toBeGreaterThan(hideAllSeq);

    // 4. Closing modal restores the newly assigned `wb_manual_late` cleanly
    mocks.syncSpy.mockClear();
    await act(async () => {
      toggleModalBtn.click();
    });
    await flushMicrotasks();

    expect(mocks.syncSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'wb_manual_late',
        visible: true,
      }),
    );
  });
});
