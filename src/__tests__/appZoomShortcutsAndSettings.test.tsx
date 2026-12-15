// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../bridge/tauri';
import { GatewaySettingsModal } from '../components/modals/GatewaySettingsModal';
import { APP_ZOOM_STORAGE_KEY } from '../domain';
import { AppProvider, useApp } from '../state/AppContext';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function flushMicrotasks(): Promise<void> {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function ZoomHarness({ openSettings = false }: { openSettings?: boolean }) {
  const { appZoom, appZoomSupported, lang, setLang } = useApp();
  return (
    <div>
      <span data-testid="zoom-readout">{Math.round(appZoom * 100)}%</span>
      <span data-testid="zoom-supported">{String(appZoomSupported)}</span>
      <button type="button" data-testid="switch-en" onClick={() => setLang('en')}>
        EN
      </button>
      <button type="button" data-testid="switch-zh" onClick={() => setLang('zh')}>
        ZH
      </button>
      <span data-testid="lang-readout">{lang}</span>
      <textarea data-testid="composer-input" />
      <div className="xterm" data-testid="terminal-box">
        <textarea className="xterm-helper-textarea" data-testid="xterm-input" />
      </div>
      <GatewaySettingsModal open={openSettings} onClose={() => {}} initialTab="preferences" />
    </div>
  );
}

describe('Desktop app zoom shortcuts, startup restore, menu actions, and settings UI', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const origPlatformDescriptor = Object.getOwnPropertyDescriptor(window.navigator, 'platform');
  const origUserAgentDescriptor = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');

  function mockNavigator(platform: string, userAgent: string) {
    Object.defineProperty(window.navigator, 'platform', {
      value: platform,
      configurable: true,
    });
    Object.defineProperty(window.navigator, 'userAgent', {
      value: userAgent,
      configurable: true,
    });
  }

  function mockStandardBridge() {
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/Users/user',
      ledgerHome: '/Users/user/.dudu',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.4.0',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '0.9.9',
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      quick_sessions: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
      hidden_finished: 0,
    });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      bundled: null,
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'gatewayStatus').mockResolvedValue({
      running: false,
      enabled: false,
      bindHost: '127.0.0.1',
      port: 7341,
      listenUrls: [],
      publicOrigin: null,
      hostName: 'Test-Host',
      interfaces: [],
      activePairCode: null,
      devices: [],
      pushConfig: {
        enabled: false,
        quietWhenFocusedSecs: 30,
        notifyBlocked: true,
        notifyPmDialog: true,
        notifyPmReply: false,
        channel: 'bark',
        barkUrl: null,
        ntfyUrl: 'https://ntfy.sh',
        ntfyTopic: null,
        webhookUrl: null,
      },
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayOpenSettings').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onWorkbenchEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();
  }

  beforeEach(() => {
    localStorage.clear();
    mockNavigator('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
    mockStandardBridge();
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    vi.restoreAllMocks();
    if (origPlatformDescriptor) {
      Object.defineProperty(window.navigator, 'platform', origPlatformDescriptor);
    }
    if (origUserAgentDescriptor) {
      Object.defineProperty(window.navigator, 'userAgent', origUserAgentDescriptor);
    }
  });

  it('restores persisted zoom on desktop launch and applies Cmd+=/+/-/0 shortcuts + macOS View menu events', async () => {
    localStorage.setItem(APP_ZOOM_STORAGE_KEY, '1.2');
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
    const setZoomSpy = vi.spyOn(tauriBridge, 'appSetZoom').mockImplementation(async (z) => z);

    let menuActionHandler: ((action: 'in' | 'out' | 'reset') => void) | null = null;
    vi.spyOn(tauriBridge, 'onAppZoomAction').mockImplementation(async (cb) => {
      menuActionHandler = cb;
      return () => {
        menuActionHandler = null;
      };
    });

    await act(async () => {
      root = createRoot(container!);
      root.render(
        <AppProvider>
          <ZoomHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Persisted 120% zoom restored automatically on launch
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('120%');
    expect(setZoomSpy).toHaveBeenCalledWith(1.2);

    // Cmd+= zooms in to 130%
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: '=', code: 'Equal', metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('130%');
    expect(localStorage.getItem(APP_ZOOM_STORAGE_KEY)).toBe('1.3');
    expect(setZoomSpy).toHaveBeenLastCalledWith(1.3);

    // Cmd+Shift+= (Cmd++) zooms in to 140%
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: '+',
          code: 'Equal',
          metaKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('140%');

    // Cmd+NumpadSubtract zooms out to 130%
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: '-',
          code: 'NumpadSubtract',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('130%');

    // Ctrl+- on macOS must NOT affect app zoom (reserved for terminal undo)
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: '-',
          code: 'Minus',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('130%');

    // Plain '=' in composer textarea must NOT trigger zoom
    const composer = container!.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
    await act(async () => {
      composer.dispatchEvent(
        new KeyboardEvent('keydown', { key: '=', code: 'Equal', bubbles: true, cancelable: true }),
      );
    });
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('130%');

    // Already-prevented keydown (e.g. BrowserTabView or ImageLightboxModal capture handler) must NOT zoom app
    const preventedEv = new KeyboardEvent('keydown', {
      key: '=',
      code: 'Equal',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    preventedEv.preventDefault();
    await act(async () => {
      window.dispatchEvent(preventedEv);
    });
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('130%');

    // Cmd+0 resets to 100% and clears default storage entry
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: '0',
          code: 'Digit0',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('100%');
    expect(localStorage.getItem(APP_ZOOM_STORAGE_KEY)).toBeNull();
    expect(setZoomSpy).toHaveBeenLastCalledWith(1.0);

    // macOS View menu event drives zoom cleanly
    await act(async () => {
      menuActionHandler?.('in');
    });
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('110%');
    await act(async () => {
      menuActionHandler?.('reset');
    });
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('100%');
  });

  it('uses Ctrl on Windows/Linux and avoids hijacking Ctrl+- inside xterm terminals', async () => {
    mockNavigator('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
    const setZoomSpy = vi.spyOn(tauriBridge, 'appSetZoom').mockImplementation(async (z) => z);
    vi.spyOn(tauriBridge, 'onAppZoomAction').mockResolvedValue(() => {});

    await act(async () => {
      root = createRoot(container!);
      root.render(
        <AppProvider>
          <ZoomHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Ctrl+= zooms in to 110%
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: '=', code: 'Equal', ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('110%');
    expect(setZoomSpy).toHaveBeenLastCalledWith(1.1);

    // Ctrl+- inside xterm terminal must NOT zoom out the app on Windows/Linux
    const xtermInput = container!.querySelector('[data-testid="xterm-input"]') as HTMLTextAreaElement;
    await act(async () => {
      xtermInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: '-', code: 'Minus', ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('110%');

    // Ctrl+0 outside terminal resets to 100%
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('100%');
  });

  it('renders bilingual zoom controls in Settings Preferences and updates native zoom', async () => {
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
    const setZoomSpy = vi.spyOn(tauriBridge, 'appSetZoom').mockImplementation(async (z) => z);
    vi.spyOn(tauriBridge, 'onAppZoomAction').mockResolvedValue(() => {});

    await act(async () => {
      root = createRoot(container!);
      root.render(
        <AppProvider>
          <ZoomHarness openSettings />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const zoomRow = container!.querySelector('[data-testid="settings-app-zoom-row"]') as HTMLElement;
    expect(zoomRow).toBeTruthy();
    expect(zoomRow.textContent).toContain('界面缩放');
    expect(container!.querySelector('[data-testid="settings-zoom-value"]')?.textContent).toBe('100%');

    const zoomInBtn = container!.querySelector('[data-testid="settings-zoom-in"]') as HTMLButtonElement;
    const zoomOutBtn = container!.querySelector('[data-testid="settings-zoom-out"]') as HTMLButtonElement;
    const resetBtn = container!.querySelector('[data-testid="settings-zoom-reset"]') as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(true);

    await act(async () => {
      zoomInBtn.click();
    });
    expect(container!.querySelector('[data-testid="settings-zoom-value"]')?.textContent).toBe('110%');
    expect(resetBtn.disabled).toBe(false);
    expect(setZoomSpy).toHaveBeenLastCalledWith(1.1);

    // Switch to English and verify bilingual labels
    const enBtn = container!.querySelector('[data-testid="switch-en"]') as HTMLButtonElement;
    await act(async () => {
      enBtn.click();
    });
    expect(zoomRow.textContent).toContain('Interface Zoom');
    expect(resetBtn.textContent).toBe('Reset');

    // Step down then reset
    await act(async () => {
      zoomOutBtn.click();
      zoomOutBtn.click();
    });
    expect(container!.querySelector('[data-testid="settings-zoom-value"]')?.textContent).toBe('90%');

    await act(async () => {
      resetBtn.click();
    });
    expect(container!.querySelector('[data-testid="settings-zoom-value"]')?.textContent).toBe('100%');
    expect(resetBtn.disabled).toBe(true);
  });

  it('degrades safely in standalone browser and on mobile without hijacking shortcuts or invoking native zoom', async () => {
    // 1. Standalone desktop browser (not Tauri)
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
    const setZoomSpy = vi.spyOn(tauriBridge, 'appSetZoom').mockImplementation(async (z) => z);
    vi.spyOn(tauriBridge, 'onAppZoomAction').mockResolvedValue(() => {});

    await act(async () => {
      root = createRoot(container!);
      root.render(
        <AppProvider>
          <ZoomHarness openSettings />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    expect(container!.querySelector('[data-testid="zoom-supported"]')?.textContent).toBe('false');
    expect(setZoomSpy).not.toHaveBeenCalled();
    expect(container!.querySelector('[data-testid="settings-zoom-in"]')).toBeNull();
    expect(container!.querySelector('[data-testid="settings-app-zoom-row"]')?.textContent).toContain(
      '原生整体缩放仅在 dudu 桌面应用内可用',
    );

    // Browser shortcut must NOT be preventDefault()'d so native browser zoom keeps working
    const browserEv = new KeyboardEvent('keydown', {
      key: '=',
      code: 'Equal',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      window.dispatchEvent(browserEv);
    });
    expect(browserEv.defaultPrevented).toBe(false);

    // 2. Mobile platform: desktop zoom section is omitted completely
    await act(async () => {
      root?.unmount();
    });
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(true);

    await act(async () => {
      root = createRoot(container!);
      root.render(
        <AppProvider>
          <ZoomHarness openSettings />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    expect(container!.querySelector('[data-testid="zoom-supported"]')?.textContent).toBe('false');
    expect(container!.querySelector('[data-testid="settings-app-zoom-row"]')).toBeNull();
    expect(container!.querySelector('[data-testid="settings-app-zoom-shortcuts"]')).toBeNull();
    expect(setZoomSpy).not.toHaveBeenCalled();
  });

  it('logs a warning and rolls back appZoom state without persisting when native appSetZoom rejects', async () => {
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'onAppZoomAction').mockResolvedValue(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    let failNext = false;
    const setZoomSpy = vi.spyOn(tauriBridge, 'appSetZoom').mockImplementation(async (z) => {
      if (failNext) {
        throw new Error('native set_zoom rejected');
      }
      return z;
    });

    await act(async () => {
      root = createRoot(container!);
      root.render(
        <AppProvider>
          <ZoomHarness openSettings />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // First zoom in (100% -> 110%) succeeds and persists
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: '=', code: 'Equal', metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    await flushMicrotasks();
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('110%');
    expect(container!.querySelector('[data-testid="settings-zoom-value"]')?.textContent).toBe('110%');
    expect(localStorage.getItem(APP_ZOOM_STORAGE_KEY)).toBe('1.1');

    // Second zoom in (110% -> 120%) fails in native backend: must warn, roll back UI to 110%, and keep storage at 1.1
    failNext = true;
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: '=', code: 'Equal', metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    await flushMicrotasks();

    expect(setZoomSpy).toHaveBeenLastCalledWith(1.2);
    expect(warnSpy).toHaveBeenCalled();
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('110%');
    expect(container!.querySelector('[data-testid="settings-zoom-value"]')?.textContent).toBe('110%');
    expect(localStorage.getItem(APP_ZOOM_STORAGE_KEY)).toBe('1.1');
  });

  it('rolls back UI zoom to 100% if startup restore fails in native webview', async () => {
    localStorage.setItem(APP_ZOOM_STORAGE_KEY, '1.3');
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'onAppZoomAction').mockResolvedValue(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(tauriBridge, 'appSetZoom').mockRejectedValue(new Error('startup zoom failed'));

    await act(async () => {
      root = createRoot(container!);
      root.render(
        <AppProvider>
          <ZoomHarness openSettings />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    expect(warnSpy).toHaveBeenCalled();
    expect(container!.querySelector('[data-testid="zoom-readout"]')?.textContent).toBe('100%');
    expect(container!.querySelector('[data-testid="settings-zoom-value"]')?.textContent).toBe('100%');
    // Stored preference is preserved rather than clobbered on transient startup failure
    expect(localStorage.getItem(APP_ZOOM_STORAGE_KEY)).toBe('1.3');
  });
});
