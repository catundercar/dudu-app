// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addOrUpdateRemoteHost,
  getLastGatewaySeq,
  remoteOnWorkbenchEvent,
  resetRemoteBridgeForTests,
  setActiveHostId,
} from '../../../bridge/remote';
import tauriBridge from '../../../bridge/tauri';
import type { WorkbenchEventPayload } from '../../../bridge/types';
import { AppProvider, useApp } from '../../../state/AppContext';
import { Sidebar } from '../../sidebar';
import { SplitWorkbench, WorkbenchToast } from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function WorkbenchTestHarness() {
  const { activePm, sidePanel, dispatchSidePanel, workbenchBadgesByProject } = useApp();
  return (
    <div
      data-testid="workbench-harness"
      data-active-project={activePm?.name ?? ''}
      data-panel-open={sidePanel.panelOpen ? 'true' : 'false'}
      data-active-tab={sidePanel.activeTabKey ?? ''}
      data-bg-badge-b={String(workbenchBadgesByProject['pm-project-b'] ?? 0)}
    >
      <button
        type="button"
        data-testid="collapse-panel-btn"
        onClick={() => dispatchSidePanel((prev) => ({ ...prev, panelOpen: false }))}
      >
        Collapse
      </button>
      <Sidebar />
      <SplitWorkbench viewWidth={1280} />
      <WorkbenchToast />
    </div>
  );
}

function setupMultiProjectMockBridge(opts: {
  pendingEvents?: WorkbenchEventPayload[];
} = {}) {
  let workbenchHandler: ((payload: WorkbenchEventPayload) => void) | null = null;
  const callOrder: string[] = [];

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
      {
        name: 'pm-project-b',
        project: 'project-b',
        slug: 'project-b',
        repo: '/workspace/project-b',
        status: 'idle',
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
  vi.spyOn(tauriBridge, 'onWorkbenchEvent').mockImplementation(async (handler) => {
    callOrder.push('onWorkbenchEvent');
    workbenchHandler = handler;
    return () => {
      workbenchHandler = null;
    };
  });
  vi.spyOn(tauriBridge, 'takePendingWorkbenchEvents').mockImplementation(async () => {
    callOrder.push('takePendingWorkbenchEvents');
    return opts.pendingEvents ?? [];
  });

  return {
    emit(ev: WorkbenchEventPayload) {
      if (!workbenchHandler) throw new Error('workbench listener not attached');
      workbenchHandler(ev);
    },
    callOrder,
  };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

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
    key(idx: number) {
      return [...map.keys()][idx] ?? null;
    },
    removeItem(k: string) {
      map.delete(k);
    },
    setItem(k: string, v: string) {
      map.set(k, String(v));
    },
  };
}

describe('Workbench Layer 1 events (D4 foreground/background & WS routing)', () => {
  let container!: HTMLDivElement;
  let root!: ReturnType<typeof createRoot>;
  let memStorage: Storage;

  beforeEach(() => {
    memStorage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', {
      value: memStorage,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, 'localStorage', {
      value: memStorage,
      writable: true,
      configurable: true,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1280 });
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root.unmount();
      });
    }
    if (container) {
      container.remove();
    }
    memStorage.clear();
    vi.restoreAllMocks();
    resetRemoteBridgeForTests();
  });

  it('auto-expands right workbench for foreground project and handles navigate/reload/close on mounted BrowserTabView', async () => {
    const bridge = setupMultiProjectMockBridge();

    await act(async () => {
      root.render(
        <AppProvider>
          <WorkbenchTestHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const harness = container.querySelector('[data-testid="workbench-harness"]') as HTMLElement;
    expect(harness.dataset.activeProject).toBe('pm-project-a');

    // Start with the right panel collapsed to prove open auto-expands it.
    const collapseBtn = container.querySelector('[data-testid="collapse-panel-btn"]') as HTMLButtonElement;
    await act(async () => {
      collapseBtn.click();
    });
    expect(harness.dataset.panelOpen).toBe('false');

    // 1. Agent opens localhost:5173 on foreground project-a
    await act(async () => {
      bridge.emit({
        wpp: 1,
        event: 'intent',
        eventId: 'wbe-1',
        op: 'open',
        sessionId: 'wb_fg01',
        tabId: 'wb_fg01',
        projectSlug: 'project-a',
        url: 'http://localhost:5173/',
        title: 'Dev Preview',
        focus: false,
        epoch: 1,
        reloadNonce: 0,
      });
    });

    expect(harness.dataset.activeProject).toBe('pm-project-a');
    expect(harness.dataset.panelOpen).toBe('true');
    expect(harness.dataset.activeTab).toBe('browser:wb_fg01');
    expect(container.querySelector('[data-testid="workbench-bg-toast"]')).toBeNull();

    const iframe = container.querySelector('[data-testid="browser-preview-iframe"]') as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute('src')).toBe('http://localhost:5173/');

    // 2. Agent navigates the same mounted BrowserTabView to /dashboard
    await act(async () => {
      bridge.emit({
        wpp: 1,
        event: 'intent',
        eventId: 'wbe-2',
        op: 'navigate',
        sessionId: 'wb_fg01',
        tabId: 'wb_fg01',
        projectSlug: 'project-a',
        url: 'http://localhost:5173/dashboard',
        epoch: 2,
        reloadNonce: 0,
      });
    });

    const navIframe = container.querySelector('[data-testid="browser-preview-iframe"]') as HTMLIFrameElement;
    expect(navIframe.getAttribute('src')).toBe('http://localhost:5173/dashboard');
    const urlInput = container.querySelector('[data-testid="browser-url-input"]') as HTMLInputElement;
    expect(urlInput.value).toBe('http://localhost:5173/dashboard');

    // 3. Agent reloads the tab -> reloadNonce advances
    await act(async () => {
      bridge.emit({
        wpp: 1,
        event: 'intent',
        eventId: 'wbe-3',
        op: 'reload',
        sessionId: 'wb_fg01',
        tabId: 'wb_fg01',
        projectSlug: 'project-a',
        url: 'http://localhost:5173/dashboard',
        hard: true,
        epoch: 3,
        reloadNonce: 1,
      });
    });

    const tabView = container.querySelector('[data-testid="browser-tab-view"]') as HTMLElement;
    expect(tabView.dataset.reloadNonce).toBe('1');

    // 4. Agent closes the tab -> browser tab is removed
    await act(async () => {
      bridge.emit({
        wpp: 1,
        event: 'intent',
        eventId: 'wbe-4',
        op: 'close',
        sessionId: 'wb_fg01',
        tabId: 'wb_fg01',
        projectSlug: 'project-a',
      });
    });

    expect(container.querySelector('[data-testid="browser-tab-view"]')).toBeNull();
  });

  it('does not steal focus for background project, shows badge + light toast, and opens tab on toast click', async () => {
    const bridge = setupMultiProjectMockBridge();

    await act(async () => {
      root.render(
        <AppProvider>
          <WorkbenchTestHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const harness = container.querySelector('[data-testid="workbench-harness"]') as HTMLElement;
    expect(harness.dataset.activeProject).toBe('pm-project-a');

    // Collapse foreground project-a's panel so we prove background event doesn't disturb it.
    const collapseBtn = container.querySelector('[data-testid="collapse-panel-btn"]') as HTMLButtonElement;
    await act(async () => {
      collapseBtn.click();
    });
    expect(harness.dataset.panelOpen).toBe('false');

    // Background project-b receives open without focus
    await act(async () => {
      bridge.emit({
        wpp: 1,
        event: 'intent',
        eventId: 'wbe-bg-1',
        op: 'open',
        sessionId: 'wb_bg01',
        tabId: 'wb_bg01',
        projectSlug: 'project-b',
        url: 'http://localhost:4173/report',
        title: 'Project B Preview',
        focus: false,
        epoch: 1,
        reloadNonce: 0,
      });
    });

    // Focus MUST remain on project-a and its panel MUST stay closed!
    expect(harness.dataset.activeProject).toBe('pm-project-a');
    expect(harness.dataset.panelOpen).toBe('false');
    expect(harness.dataset.bgBadgeB).toBe('1');

    // Sidebar badge and light toast are shown
    const badge = container.querySelector(
      '[data-testid="sidebar-pm-workbench-badge-pm-project-b"]',
    ) as HTMLElement;
    expect(badge).not.toBeNull();
    expect(badge.textContent).toBe('+1');

    const toast = container.querySelector('[data-testid="workbench-bg-toast"]') as HTMLElement;
    expect(toast).not.toBeNull();
    expect(toast.textContent).toContain('Project B Preview');

    // Clicking "View" on the toast switches to project-b, clears badge/toast, and shows the tab
    const viewBtn = container.querySelector('[data-testid="workbench-bg-toast-view"]') as HTMLButtonElement;
    await act(async () => {
      viewBtn.click();
    });

    expect(harness.dataset.activeProject).toBe('pm-project-b');
    expect(harness.dataset.panelOpen).toBe('true');
    expect(harness.dataset.activeTab).toBe('browser:wb_bg01');
    expect(harness.dataset.bgBadgeB).toBe('0');
    expect(container.querySelector('[data-testid="workbench-bg-toast"]')).toBeNull();
    const iframe = container.querySelector('[data-testid="browser-preview-iframe"]') as HTMLIFrameElement;
    expect(iframe.getAttribute('src')).toBe('http://localhost:4173/report');
  });

  it('switches focus when background event explicitly sets focus=true', async () => {
    const bridge = setupMultiProjectMockBridge();

    await act(async () => {
      root.render(
        <AppProvider>
          <WorkbenchTestHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const harness = container.querySelector('[data-testid="workbench-harness"]') as HTMLElement;
    expect(harness.dataset.activeProject).toBe('pm-project-a');

    await act(async () => {
      bridge.emit({
        wpp: 1,
        event: 'intent',
        eventId: 'wbe-focus-1',
        op: 'open',
        sessionId: 'wb_bg_focus',
        tabId: 'wb_bg_focus',
        projectSlug: 'project-b',
        url: 'http://127.0.0.1:8080/',
        focus: true,
        epoch: 1,
        reloadNonce: 0,
      });
    });

    expect(harness.dataset.activeProject).toBe('pm-project-b');
    expect(harness.dataset.panelOpen).toBe('true');
    expect(harness.dataset.activeTab).toBe('browser:wb_bg_focus');
    expect(container.querySelector('[data-testid="workbench-bg-toast"]')).toBeNull();
  });

  it('subscribes to workbench://event before draining pending cold-launch events and deduplicates eventId', async () => {
    const pendingEvent: WorkbenchEventPayload = {
      wpp: 1,
      event: 'intent',
      eventId: 'wbe-cold-1',
      op: 'open',
      sessionId: 'wb_cold',
      tabId: 'wb_cold',
      projectSlug: 'project-a',
      url: 'http://localhost:5173/cold',
      epoch: 1,
      reloadNonce: 0,
    };
    const bridge = setupMultiProjectMockBridge({ pendingEvents: [pendingEvent] });

    await act(async () => {
      root.render(
        <AppProvider>
          <WorkbenchTestHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    expect(bridge.callOrder).toEqual(['onWorkbenchEvent', 'takePendingWorkbenchEvents']);
    const harness = container.querySelector('[data-testid="workbench-harness"]') as HTMLElement;
    expect(harness.dataset.panelOpen).toBe('true');
    expect(harness.dataset.activeTab).toBe('browser:wb_cold');

    // Duplicate delivery of the same eventId must be ignored without incrementing background badges.
    await act(async () => {
      bridge.emit({
        ...pendingEvent,
        projectSlug: 'project-b',
      });
    });
    expect(harness.dataset.bgBadgeB).toBe('0');
  });

  it('renders project local HTML via dudu-wb previewUrl and never puts file:// into iframe src', async () => {
    const bridge = setupMultiProjectMockBridge();

    await act(async () => {
      root.render(
        <AppProvider>
          <WorkbenchTestHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // 1. Local file with validated previewUrl -> iframe uses dudu-wb://localhost/session/...
    await act(async () => {
      bridge.emit({
        wpp: 1,
        event: 'intent',
        instanceId: 'wbi_local_1',
        eventId: 'wbe-1',
        op: 'open',
        sessionId: 'wb_loc01',
        tabId: 'wb_loc01',
        projectSlug: 'project-a',
        url: 'file:///workspace/project-a/report.html',
        localPath: '/workspace/project-a/report.html',
        previewUrl: 'dudu-wb://localhost/session/wb_loc01/report.html',
        title: 'Report',
        epoch: 1,
        reloadNonce: 0,
      });
    });

    const iframe = container.querySelector(
      '[data-testid="browser-preview-iframe"]',
    ) as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute('src')).toBe('dudu-wb://localhost/session/wb_loc01/report.html');
    expect(iframe.getAttribute('src')?.startsWith('file://')).toBe(false);

    // 2. Raw file:// without previewUrl -> blocked, NEVER rendered into <iframe src="file://...">
    await act(async () => {
      bridge.emit({
        wpp: 1,
        event: 'intent',
        instanceId: 'wbi_local_1',
        eventId: 'wbe-2',
        op: 'open',
        sessionId: 'wb_rawfile',
        tabId: 'wb_rawfile',
        projectSlug: 'project-a',
        url: 'file:///etc/passwd',
        previewUrl: null,
        epoch: 1,
        reloadNonce: 0,
      });
    });

    expect(container.querySelector('[data-testid="browser-preview-iframe"]')).toBeNull();
    expect(container.querySelector('[data-testid="browser-unsafe-url-state"]')).not.toBeNull();
  });

  it('uses composite hostId + instanceId + eventId deduplication so host restarts and multi-host switches never swallow wbe-1', async () => {
    let activeHostId = 'local';
    let hostChangeCb: ((hostId: string, epoch: number) => void) | null = null;
    let connStatusCb: ((status: string) => void) | null = null;
    vi.spyOn(tauriBridge, 'getActiveHostId').mockImplementation(() => activeHostId);
    vi.spyOn(tauriBridge, 'onActiveHostChange').mockImplementation((cb) => {
      hostChangeCb = cb;
      return () => {
        hostChangeCb = null;
      };
    });
    vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockImplementation((cb) => {
      connStatusCb = cb as (status: string) => void;
      return () => {
        connStatusCb = null;
      };
    });

    const bridge = setupMultiProjectMockBridge();

    await act(async () => {
      root.render(
        <AppProvider>
          <WorkbenchTestHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // 1. Instance 1 emits wbe-1 -> opens /v1
    await act(async () => {
      bridge.emit({
        wpp: 1,
        event: 'intent',
        instanceId: 'wbi_run1',
        eventId: 'wbe-1',
        op: 'open',
        sessionId: 'wb_s1',
        tabId: 'wb_s1',
        projectSlug: 'project-a',
        url: 'http://localhost:5173/v1',
        epoch: 1,
        reloadNonce: 0,
      });
    });
    expect(
      (container.querySelector('[data-testid="browser-preview-iframe"]') as HTMLIFrameElement)
        .getAttribute('src'),
    ).toBe('http://localhost:5173/v1');

    // 2. Host restarts: NEW instanceId wbi_run2, SAME eventId wbe-1 -> MUST NOT be swallowed!
    await act(async () => {
      bridge.emit({
        wpp: 1,
        event: 'intent',
        instanceId: 'wbi_run2',
        eventId: 'wbe-1',
        op: 'open',
        sessionId: 'wb_s2',
        tabId: 'wb_s2',
        projectSlug: 'project-a',
        url: 'http://localhost:5173/v2',
        epoch: 1,
        reloadNonce: 0,
      });
    });
    expect(
      (container.querySelector('[data-testid="browser-preview-iframe"]') as HTMLIFrameElement)
        .getAttribute('src'),
    ).toBe('http://localhost:5173/v2');

    // 3. Switch to remote host-b: SAME instanceId + SAME eventId wbe-1 on a different hostId -> MUST NOT be swallowed!
    activeHostId = 'host-b';
    await act(async () => {
      hostChangeCb?.('host-b', 2);
      connStatusCb?.('connected');
    });
    await flushMicrotasks();

    await act(async () => {
      bridge.emit({
        wpp: 1,
        event: 'intent',
        instanceId: 'wbi_run2',
        eventId: 'wbe-1',
        op: 'open',
        sessionId: 'wb_s3',
        tabId: 'wb_s3',
        projectSlug: 'project-a',
        url: 'http://localhost:5173/host-b',
        epoch: 1,
        reloadNonce: 0,
      });
    });
    expect(
      (container.querySelector('[data-testid="browser-preview-iframe"]') as HTMLIFrameElement)
        .getAttribute('src'),
    ).toBe('http://localhost:5173/host-b');

    // 4. Exact duplicate (same hostId + same instanceId + same eventId) IS deduplicated.
    await act(async () => {
      bridge.emit({
        wpp: 1,
        event: 'intent',
        instanceId: 'wbi_run2',
        eventId: 'wbe-1',
        op: 'open',
        sessionId: 'wb_dup',
        tabId: 'wb_dup',
        projectSlug: 'project-b',
        url: 'http://localhost:5173/dup',
        epoch: 1,
        reloadNonce: 0,
      });
    });
    const harness = container.querySelector('[data-testid="workbench-harness"]') as HTMLElement;
    expect(harness.dataset.bgBadgeB).toBe('0');
  });

  it('routes remote WebSocket workbench_event frames to subscribers and updates seq cursor', async () => {
    const sockets: Array<{
      url: string;
      readyState: number;
      onopen: ((ev: Event) => void) | null;
      onmessage: ((ev: MessageEvent) => void) | null;
      onclose: ((ev: CloseEvent) => void) | null;
      onerror: ((ev: Event) => void) | null;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    }> = [];

    class FakeWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      url: string;
      readyState = 1;
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
    }

    const origWs = globalThis.WebSocket;
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      FakeWebSocket as unknown as typeof WebSocket;

    try {
      const hostId = 'host-a';
      addOrUpdateRemoteHost({
        id: hostId,
        name: 'Host A',
        baseUrl: 'http://127.0.0.1:7341',
        token: 'tok-test-wb',
        pairedAt: '2026-12-06T00:00:00Z',
      });
      setActiveHostId(hostId);

      const received: WorkbenchEventPayload[] = [];
      const unsub = await remoteOnWorkbenchEvent((payload) => {
        received.push(payload);
      });

      expect(sockets.length).toBe(1);
      const ws = sockets[0];
      ws.onopen?.(new Event('open'));
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'ready',
            seq: 10,
            hostName: 'Host A',
            missed: false,
          }),
        }),
      );
      ws.onmessage?.(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'workbench_event',
            seq: 11,
            payload: {
              wpp: 1,
              event: 'intent',
              eventId: 'wbe-ws-1',
              op: 'open',
              sessionId: 'wb_ws01',
              projectSlug: 'project-a',
              url: 'http://localhost:5173',
            },
          }),
        }),
      );

      expect(received).toHaveLength(1);
      expect(received[0].op).toBe('open');
      expect(received[0].sessionId).toBe('wb_ws01');
      expect(getLastGatewaySeq(hostId)).toBe(11);

      unsub();
    } finally {
      (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = origWs;
    }
  });
});
