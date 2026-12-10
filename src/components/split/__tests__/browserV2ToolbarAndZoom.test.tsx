// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { PmRecord, WorkbenchFramePayload } from '../../../bridge/types';
import {
  BROWSER_ZOOM_STORAGE_KEY,
  type SideTab,
  readBrowserZoomForUrl,
} from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import { resetOverlayRegistryForTests } from '../../ui/OverlayRegistry';
import { BrowserTabView } from '../BrowserTabView';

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
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  });
}

function makePm(): PmRecord {
  return {
    name: 'pm-dudu',
    slug: 'dudu',
    project: 'dudu',
    display_name: 'dudu',
    repo: '/workspace/dudu',
    status: 'idle',
  };
}

function stubBridge(nativeSupported: boolean) {
  const pm = makePm();
  vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(nativeSupported);
  vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
  vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
  vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockReturnValue(() => {});
  vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
  vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
  vi.spyOn(tauriBridge, 'onWorkbenchEvent').mockResolvedValue(() => {});
  vi.spyOn(tauriBridge, 'takePendingWorkbenchEvents').mockResolvedValue([]);
  vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
  vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
    agents: {},
    bundled: null,
    summary: { detected: [], installed: [], ready: [], outdated: [] },
  });
  vi.spyOn(tauriBridge, 'pmTokens').mockResolvedValue({
    ok: true,
    scope: '__all__',
    projects: {},
  });
  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
    terminals: [],
    machines: [],
  });
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
    home: '/Users/user/.dudu',
    lang: 'zh',
    pms: [pm],
    tasks: [],
    events: [],
  });
  vi.spyOn(tauriBridge, 'workbenchNativeCapabilities').mockResolvedValue({
    supported: nativeSupported,
    platform: nativeSupported ? 'macos' : 'web',
    engine: nativeSupported ? 'wkwebview' : 'none',
    isolatedWorld: nativeSupported,
  });
  const syncSpy = vi.spyOn(tauriBridge, 'workbenchNativeSync').mockResolvedValue({
    sessionId: 'wb_v2',
    url: 'http://localhost:5173/settings/workbench',
    lease: { holder: 'none', updatedAtMs: 1 },
  });
  const hideSpy = vi.spyOn(tauriBridge, 'workbenchNativeHide').mockResolvedValue();
  const zoomSpy = vi.spyOn(tauriBridge, 'workbenchNativeSetZoom').mockImplementation(
    async (_sid, z) => z,
  );
  const reloadSpy = vi.spyOn(tauriBridge, 'workbenchNativeReload').mockResolvedValue();
  const clearCacheSpy = vi.spyOn(tauriBridge, 'workbenchNativeClearCache').mockResolvedValue();
  const consoleSpy = vi.spyOn(tauriBridge, 'workbenchNativeConsole').mockResolvedValue([
    { seq: 1, level: 'warn', text: 'Hydration mismatch in sidebar', ts: 1000 },
  ]);
  const previewSpy = vi
    .spyOn(tauriBridge, 'workbenchNativeCapturePreview')
    .mockResolvedValue('data:image/png;base64,iVBORw0KGgo=');
  const captureFrameSpy = vi.spyOn(tauriBridge, 'workbenchCaptureFrame');

  return {
    syncSpy,
    hideSpy,
    zoomSpy,
    reloadSpy,
    clearCacheSpy,
    consoleSpy,
    previewSpy,
    captureFrameSpy,
  };
}

describe('BrowserTabView v2 (38px topbar, independent zoom, shortcuts, viewport, zero footer)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let memStorage: Storage;
  let origRect: typeof Element.prototype.getBoundingClientRect;

  beforeEach(() => {
    resetOverlayRegistryForTests();
    memStorage = createMemoryStorage();
    Object.defineProperty(window, 'localStorage', {
      value: memStorage,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'localStorage', {
      value: memStorage,
      writable: true,
      configurable: true,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    origRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      const tid = this.getAttribute?.('data-testid');
      if (tid === 'browser-viewport-host' || tid === 'browser-native-viewport') {
        return {
          x: 680,
          y: 86,
          left: 680,
          top: 86,
          right: 1200,
          bottom: 786,
          width: 520,
          height: 700,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origRect.call(this);
    };
  });

  afterEach(async () => {
    Element.prototype.getBoundingClientRect = origRect;
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    memStorage.clear();
    resetOverlayRegistryForTests();
    vi.restoreAllMocks();
  });

  function makeTab(url = 'http://localhost:5173/settings/workbench', sessionId = 'wb_v2'): SideTab {
    return {
      id: `browser:${sessionId}`,
      key: `browser:${sessionId}`,
      kind: 'browser',
      title: 'Settings',
      pinned: false,
      lastActiveAt: 1,
      payload: { url, sessionId },
    };
  }

  it('renders 38px single-row topbar with two-tone URL, zero footer, and zoom/viewport popover', async () => {
    const mocks = stubBridge(true);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <BrowserTabView tab={makeTab()} panelVisible />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Zero persistent footer / telemetry bar
    expect(container.querySelector('[data-testid="browser-embed-fallback-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="browser-agent-drive-bar"]')).toBeNull();

    // Two-tone URL display strips http:// and splits host + path cleanly
    expect(container.querySelector('[data-testid="browser-url-host"]')?.textContent).toBe(
      'localhost:5173',
    );
    expect(container.querySelector('[data-testid="browser-url-path"]')?.textContent).toBe(
      '/settings/workbench',
    );

    // Embedded zoom trigger opens lightweight popover with stepper, Fit, 100%, and viewport switcher
    const zoomTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="browser-zoom-trigger"]',
    )!;
    expect(zoomTrigger.textContent).toBe('100%');

    await act(async () => {
      zoomTrigger.click();
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="browser-zoom-popover"]')).toBeTruthy();
    // Keeps cached preview underlay without flashing black while popover hides WKWebView
    expect(mocks.previewSpy).toHaveBeenCalledWith('wb_v2');
    expect(container.querySelector('[data-testid="browser-native-frozen-preview"]')).toBeTruthy();

    // Step down twice: 100% -> 90% -> 85%
    const zoomOutBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="browser-zoom-out-btn"]',
    )!;
    await act(async () => {
      zoomOutBtn.click();
    });
    await act(async () => {
      zoomOutBtn.click();
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="browser-zoom-value"]')?.textContent).toBe('85%');
    expect(mocks.zoomSpy).toHaveBeenCalledWith('wb_v2', 0.85);
    expect(readBrowserZoomForUrl('http://localhost:5173/settings/workbench', memStorage).zoom).toBe(
      0.85,
    );

    // Switch viewport to 390px centered frame
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="browser-viewport-390"]')!.click();
    });
    await flushMicrotasks();
    const viewEl = container.querySelector<HTMLElement>('[data-testid="browser-tab-view"]')!;
    expect(viewEl.dataset.viewportPreset).toBe('390');
    const nativeViewport = container.querySelector<HTMLElement>(
      '[data-testid="browser-native-viewport"]',
    )!;
    expect(nativeViewport.style.width).toBe('390px');

    // Switch viewport to 1280px desktop preview (auto-fits inside 520px container -> 41%)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="browser-viewport-1280"]')!.click();
    });
    await flushMicrotasks();
    expect(viewEl.dataset.viewportPreset).toBe('1280');
    expect(Number(viewEl.dataset.zoom)).toBeCloseTo(0.41, 2);

    // Reset back to auto + 100%
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="browser-viewport-auto"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="browser-zoom-reset-btn"]')!.click();
    });
    await flushMicrotasks();
    expect(viewEl.dataset.viewportPreset).toBe('auto');
    expect(viewEl.dataset.zoom).toBe('1');
  });

  it('intercepts panel-focused ⌘-/⌘+/⌘0 and isolated-world shortcut events without hijacking external inputs', async () => {
    const mocks = stubBridge(true);
    root = createRoot(container);

    const externalInput = document.createElement('input');
    externalInput.setAttribute('data-testid', 'external-chat-input');
    document.body.appendChild(externalInput);

    try {
      await act(async () => {
        root!.render(
          <AppProvider>
            <BrowserTabView tab={makeTab()} panelVisible />
          </AppProvider>,
        );
      });
      await flushMicrotasks();

      const viewEl = container.querySelector<HTMLElement>('[data-testid="browser-tab-view"]')!;

      // 1. Focus outside browser panel -> ⌘- MUST NOT zoom the browser panel
      externalInput.focus();
      const externalEv = new KeyboardEvent('keydown', {
        key: '-',
        code: 'Minus',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        externalInput.dispatchEvent(externalEv);
      });
      expect(viewEl.dataset.zoom).toBe('1');
      expect(externalEv.defaultPrevented).toBe(false);

      // 2. Focus inside browser panel -> ⌘- zooms ONLY this panel and prevents default (never zooms host window!)
      viewEl.focus();
      const panelZoomOut = new KeyboardEvent('keydown', {
        key: '-',
        code: 'Minus',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        viewEl.dispatchEvent(panelZoomOut);
      });
      await flushMicrotasks();
      expect(panelZoomOut.defaultPrevented).toBe(true);
      expect(viewEl.dataset.zoom).toBe('0.9');
      expect(mocks.zoomSpy).toHaveBeenCalledWith('wb_v2', 0.9);

      // 3. Relayed isolated-world shortcut from native child WKWebView (`zoom_in` / `zoom_reset`)
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('dudu:workbench-shortcut', {
            detail: { sessionId: 'wb_v2', action: 'zoom_in' },
          }),
        );
      });
      await flushMicrotasks();
      expect(viewEl.dataset.zoom).toBe('1');

      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('dudu:workbench-shortcut', {
            detail: { sessionId: 'wb_v2', action: 'zoom_out' },
          }),
        );
      });
      await flushMicrotasks();
      expect(viewEl.dataset.zoom).toBe('0.9');

      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('dudu:workbench-shortcut', {
            detail: { sessionId: 'wb_v2', action: 'zoom_reset' },
          }),
        );
      });
      await flushMicrotasks();
      expect(viewEl.dataset.zoom).toBe('1');
    } finally {
      externalInput.remove();
    }
  });

  it('supports CSS transform zoom & viewport switching in iframe mode and restores persisted origin zoom', async () => {
    stubBridge(false);
    memStorage.setItem(
      BROWSER_ZOOM_STORAGE_KEY,
      JSON.stringify({
        'http://localhost:5173': {
          mode: 'manual',
          zoom: 0.75,
          viewport: 'auto',
          updatedAt: Date.now(),
        },
      }),
    );

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <BrowserTabView tab={makeTab()} panelVisible />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const viewEl = container.querySelector<HTMLElement>('[data-testid="browser-tab-view"]')!;
    expect(viewEl.dataset.renderMode).toBe('iframe');
    expect(viewEl.dataset.zoom).toBe('0.75');

    const iframe = container.querySelector<HTMLIFrameElement>(
      '[data-testid="browser-preview-iframe"]',
    )!;
    expect(iframe.style.transform).toBe('scale(0.75)');
    expect(iframe.style.width).toBe('133.3333%');

    // Open overflow menu and verify Hard Reload / Console / Clear Cache items exist
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="browser-more-btn"]')!.click();
    });
    expect(container.querySelector('[data-testid="browser-more-menu"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="browser-more-copy-url"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="browser-more-hard-reload"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="browser-more-console"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="browser-more-clear-cache"]')).toBeTruthy();
  });

  it('wires ⋯ overflow menu actions (hard reload, console drawer, clear cache) on native WKWebView', async () => {
    const mocks = stubBridge(true);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <BrowserTabView tab={makeTab()} panelVisible />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="browser-more-btn"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="browser-more-hard-reload"]')!.click();
    });
    expect(mocks.reloadSpy).toHaveBeenCalledWith('wb_v2', true);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="browser-more-btn"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="browser-more-console"]')!.click();
    });
    await flushMicrotasks();
    expect(mocks.consoleSpy).toHaveBeenCalledWith('wb_v2', 120);
    expect(container.querySelector('[data-testid="browser-console-drawer"]')?.textContent).toContain(
      'Hydration mismatch in sidebar',
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="browser-console-close-btn"]')!.click();
    });
    expect(container.querySelector('[data-testid="browser-console-drawer"]')).toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="browser-more-btn"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="browser-more-clear-cache"]')!.click();
    });
    expect(mocks.clearCacheSpy).toHaveBeenCalledWith('wb_v2');
  });

  it('aligns clicked element highlight accurately in Select Element mode at non-100% zoom and sends on Enter', async () => {
    const mocks = stubBridge(true);
    // Zoomed 75% frame: CSS viewport is 800x600 while stage box is 600x450
    const zoomedFrame: WorkbenchFramePayload = {
      sessionId: 'wb_v2',
      projectSlug: 'dudu',
      url: 'http://localhost:5173/settings/workbench',
      title: 'Settings',
      epoch: 3,
      width: 1200,
      height: 900,
      viewportWidth: 800,
      viewportHeight: 600,
      capturedAtMs: 1796119000000,
      masked: true,
      stale: false,
      mimeType: 'image/png',
      imageDataUrl:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      elements: [
        { ref: '@e9', role: 'button', name: '保存更改', x: 640, y: 480, w: 80, h: 30 },
      ],
    };
    mocks.captureFrameSpy.mockResolvedValue(zoomedFrame);

    Element.prototype.getBoundingClientRect = function () {
      const tid = this.getAttribute?.('data-testid');
      if (tid === 'annotate-canvas-stage') {
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          right: 600,
          bottom: 450,
          width: 600,
          height: 450,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        x: 680,
        y: 86,
        left: 680,
        top: 86,
        right: 1200,
        bottom: 786,
        width: 520,
        height: 700,
        toJSON: () => ({}),
      } as DOMRect;
    };

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <BrowserTabView tab={makeTab()} panelVisible />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="browser-annotate-btn"]')!.click();
    });
    await flushMicrotasks();

    const stage = container.querySelector<HTMLDivElement>('[data-testid="annotate-canvas-stage"]')!;
    // Click inside @e9: CSS (680, 495) / (800, 600) = (0.85, 0.825) -> stage px (510, 371.25)
    const Ctor = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
    await act(async () => {
      stage.dispatchEvent(new Ctor('pointerdown', { clientX: 510, clientY: 371, button: 0, bubbles: true }));
      stage.dispatchEvent(new Ctor('pointerup', { clientX: 510, clientY: 371, button: 0, bubbles: true }));
    });

    const highlight = container.querySelector<HTMLElement>('[data-testid="annotate-element-highlight"]')!;
    expect(highlight).toBeTruthy();
    expect(parseFloat(highlight.style.left)).toBeCloseTo(80, 2);
    expect(parseFloat(highlight.style.top)).toBeCloseTo(80, 2);
    expect(parseFloat(highlight.style.width)).toBeCloseTo(10, 2);
    expect(parseFloat(highlight.style.height)).toBeCloseTo(5, 2);
    expect(container.querySelector('[data-testid="annotate-selected-selector"]')?.textContent).toContain('@e9');

    // Escape exits Select Element mode cleanly
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="workbench-annotator"]')).toBeNull();
  });

  it('switches cleanly between local and remote mirror mode without unmounting or triggering React Hooks mismatch', async () => {
    stubBridge(false);
    let remoteActive = false;
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockImplementation(() => remoteActive);
    vi.spyOn(tauriBridge, 'workbenchListSessions').mockResolvedValue([]);

    const tab = makeTab('http://localhost:5173/settings/workbench', 'wb_flip');
    root = createRoot(container);

    // 1. Initial render in local iframe mode (isMirrorMode = false)
    await act(async () => {
      root!.render(
        <AppProvider>
          <BrowserTabView tab={tab} panelVisible />
        </AppProvider>,
      );
    });
    await flushMicrotasks();
    expect(
      container.querySelector('[data-testid="browser-tab-view"]')?.getAttribute('data-render-mode'),
    ).toBe('iframe');

    // 2. Flip to remote host (isMirrorMode = true) on the SAME mounted BrowserTabView instance
    remoteActive = true;
    await act(async () => {
      root!.render(
        <AppProvider>
          <BrowserTabView tab={{ ...tab, title: 'Settings (Remote)' }} panelVisible />
        </AppProvider>,
      );
    });
    await flushMicrotasks();
    expect(
      container.querySelector('[data-testid="browser-tab-view"]')?.getAttribute('data-render-mode'),
    ).toBe('mirror');

    // 3. Flip back to local host (isMirrorMode = false) without unmounting
    remoteActive = false;
    await act(async () => {
      root!.render(
        <AppProvider>
          <BrowserTabView tab={{ ...tab, title: 'Settings (Local)' }} panelVisible />
        </AppProvider>,
      );
    });
    await flushMicrotasks();
    expect(
      container.querySelector('[data-testid="browser-tab-view"]')?.getAttribute('data-render-mode'),
    ).toBe('iframe');
  });
});
