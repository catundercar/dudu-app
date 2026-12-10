// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../../App';
import {
  defaultDeviceName,
  isAndroidPlatform,
  isIosOrMobilePlatform,
  remoteAppBootstrap,
  resetRemoteBridgeForTests,
} from '../../../bridge/remote';
import tauriBridge from '../../../bridge/tauri';
import type { PmRecord, PmStatePayload } from '../../../bridge/types';
import { AppProvider } from '../../../state/AppContext';
import {
  applyAndroidInsetsToRoot,
  clearMobileProjectEventsCache,
  clearMobileWorkbenchCache,
  mobileHostAdapter,
  MobileShell,
  resetMobileHostAdapterStore,
  resolveMobileBackAction,
  syncInitialAndroidInsets,
  type DuduAndroidBridgeInterface,
} from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface AndroidTestWindow {
  __DUDU_ANDROID__?: unknown;
  __DUDU_PLATFORM__?: unknown;
  __DUDU_LOCAL_IPV4S__?: unknown;
  __DUDU_HANDLE_BACK__?: () => boolean;
  DuduAndroid?: DuduAndroidBridgeInterface;
}

function createSamplePm(): PmRecord {
  return {
    name: 'pm-dudu',
    slug: 'dudu',
    project: 'dudu',
    repo: '/Users/user/project/repos/dudu',
    pane: 'hc:t1',
    terminal: 't1',
    status: 'idle',
    kind: 'claude',
    model: 'claude-opus-4-6',
    context_tokens: 42_000,
    compact_tokens: 200_000,
    waiting: 0,
  };
}

describe('Android Platform Detection, Insets Bridge & Back Navigation', () => {
  const originalUserAgent = navigator.userAgent;
  const originalHref = window.location.href;
  const originalUaDataDesc = Object.getOwnPropertyDescriptor(navigator, 'userAgentData');

  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  const clearAndroidGlobals = () => {
    const win = window as unknown as AndroidTestWindow;
    delete win.__DUDU_ANDROID__;
    delete win.__DUDU_PLATFORM__;
    delete win.__DUDU_LOCAL_IPV4S__;
    delete win.__DUDU_HANDLE_BACK__;
    delete win.DuduAndroid;
    document.documentElement.style.removeProperty('--android-safe-top');
    document.documentElement.style.removeProperty('--android-safe-bottom');
    document.documentElement.style.removeProperty('--android-safe-left');
    document.documentElement.style.removeProperty('--android-safe-right');
    document.documentElement.style.removeProperty('--android-ime-height');
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    resetRemoteBridgeForTests();
    resetMobileHostAdapterStore();
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();
    clearAndroidGlobals();
    window.history.replaceState({}, '', '/');
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15',
      configurable: true,
    });
    Object.defineProperty(navigator, 'maxTouchPoints', {
      value: 0,
      configurable: true,
    });
    Object.defineProperty(navigator, 'userAgentData', {
      value: undefined,
      configurable: true,
    });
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
    clearAndroidGlobals();
    resetRemoteBridgeForTests();
    resetMobileHostAdapterStore();
    window.history.replaceState({}, '', originalHref);
    Object.defineProperty(navigator, 'userAgent', {
      value: originalUserAgent,
      configurable: true,
    });
    if (originalUaDataDesc) {
      Object.defineProperty(navigator, 'userAgentData', originalUaDataDesc);
    } else {
      Object.defineProperty(navigator, 'userAgentData', {
        value: undefined,
        configurable: true,
      });
    }
  });

  it('detects Android WebView UA, native bridge flags, and userAgentData, and routes App to MobileShell', async () => {
    // Baseline desktop macOS
    expect(isAndroidPlatform()).toBe(false);
    expect(isIosOrMobilePlatform()).toBe(false);
    expect(defaultDeviceName()).toBe('dudu Desktop');

    // 1. Standard Android WebView UA
    Object.defineProperty(navigator, 'userAgent', {
      value:
        'Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP3A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36',
      configurable: true,
    });
    expect(isAndroidPlatform()).toBe(true);
    expect(isIosOrMobilePlatform()).toBe(true);
    expect(defaultDeviceName()).toBe('Android');
    expect((await remoteAppBootstrap()).platform).toBe('android');

    // Explicit ?mobile=0 still allows desktop override for debugging
    window.history.replaceState({}, '', '/?mobile=0');
    expect(isIosOrMobilePlatform()).toBe(false);
    window.history.replaceState({}, '', '/');

    // 2. Desktop-class UA (e.g., Android tablet or custom ROM) with native MainActivity bridge
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      configurable: true,
    });
    expect(isAndroidPlatform()).toBe(false);
    expect(isIosOrMobilePlatform()).toBe(false);

    (window as unknown as AndroidTestWindow).DuduAndroid = {
      getLocalIpv4sJson: () => JSON.stringify(['192.0.2.118', '100.88.4.12']),
      getInsetsJson: () => JSON.stringify({ top: 34, bottom: 24, left: 0, right: 0, ime: 0, imeVisible: false }),
    };
    expect(isAndroidPlatform()).toBe(true);
    expect(isIosOrMobilePlatform()).toBe(true);
    expect(defaultDeviceName()).toBe('Android');
    expect(mobileHostAdapter.getDetectedLocalIps()).toEqual(['192.0.2.118', '100.88.4.12']);

    // 3. userAgentData platform detection
    delete (window as unknown as AndroidTestWindow).DuduAndroid;
    Object.defineProperty(navigator, 'userAgentData', {
      value: { platform: 'Android', mobile: true },
      configurable: true,
    });
    expect(isAndroidPlatform()).toBe(true);
    expect(isIosOrMobilePlatform()).toBe(true);

    // 4. App mounts MobileShell (not desktop WorkspaceShell) on Android
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(React.createElement(App));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="mobile-shell"]')).toBeTruthy();
  });

  it('syncs Android edge-to-edge safe-area insets and zeroes bottom inset when soft keyboard is visible', () => {
    const win = window as unknown as AndroidTestWindow;
    win.DuduAndroid = {
      getInsetsJson: () =>
        JSON.stringify({ top: 36, bottom: 28, left: 0, right: 0, ime: 0, imeVisible: false }),
    };

    syncInitialAndroidInsets();
    expect(document.documentElement.style.getPropertyValue('--android-safe-top')).toBe('36px');
    expect(document.documentElement.style.getPropertyValue('--android-safe-bottom')).toBe('28px');
    expect(document.documentElement.style.getPropertyValue('--android-ime-height')).toBe('0px');

    // Soft keyboard opens -> bottom inset collapses to 0px while ime height updates
    applyAndroidInsetsToRoot({ top: 36, bottom: 28, left: 0, right: 0, ime: 312, imeVisible: true });
    expect(document.documentElement.style.getPropertyValue('--android-safe-bottom')).toBe('0px');
    expect(document.documentElement.style.getPropertyValue('--android-ime-height')).toBe('312px');
  });

  it('resolves Android back actions in strict LIFO priority: Lightbox > Sheets > Child Overlay > Screen Pop > Exit', () => {
    const base = {
      hasLightbox: false,
      newProjectOpen: false,
      tokensSheetOpen: false,
      infoSheetOpen: false,
      hasChildOverlay: false,
      screen: 'conversation' as const,
      hostsCount: 1,
      quickReturnScreen: 'home' as const,
    };

    expect(
      resolveMobileBackAction({
        ...base,
        hasLightbox: true,
        newProjectOpen: true,
        tokensSheetOpen: true,
        infoSheetOpen: true,
        hasChildOverlay: true,
      }),
    ).toEqual({ kind: 'close-lightbox' });

    expect(
      resolveMobileBackAction({
        ...base,
        newProjectOpen: true,
        tokensSheetOpen: true,
      }),
    ).toEqual({ kind: 'close-new-project' });

    expect(
      resolveMobileBackAction({
        ...base,
        tokensSheetOpen: true,
        infoSheetOpen: true,
      }),
    ).toEqual({ kind: 'close-tokens-sheet' });

    expect(
      resolveMobileBackAction({
        ...base,
        infoSheetOpen: true,
        hasChildOverlay: true,
      }),
    ).toEqual({ kind: 'close-info-sheet' });

    expect(resolveMobileBackAction({ ...base, hasChildOverlay: true })).toEqual({
      kind: 'close-child-overlay',
    });

    expect(resolveMobileBackAction(base)).toEqual({ kind: 'navigate', target: 'home' });
    expect(
      resolveMobileBackAction({ ...base, screen: 'quick-conversation', quickReturnScreen: 'quick-list' }),
    ).toEqual({ kind: 'navigate', target: 'quick-list' });
    expect(resolveMobileBackAction({ ...base, screen: 'quick-list' })).toEqual({
      kind: 'navigate',
      target: 'home',
    });
    expect(resolveMobileBackAction({ ...base, screen: 'pair', hostsCount: 1 })).toEqual({
      kind: 'navigate',
      target: 'home',
    });
    expect(resolveMobileBackAction({ ...base, screen: 'pair', hostsCount: 0 })).toEqual({
      kind: 'exit-app',
    });
    expect(resolveMobileBackAction({ ...base, screen: 'home', hostsCount: 1 })).toEqual({
      kind: 'exit-app',
    });
  });

  it('intercepts Android Back in MobileShell to close sheets before popping conversation to home, and yields false only on home', async () => {
    const win = window as unknown as AndroidTestWindow;
    const setThemeMode = vi.fn();
    win.__DUDU_ANDROID__ = true;
    win.DuduAndroid = {
      getInsetsJson: () => JSON.stringify({ top: 32, bottom: 20, left: 0, right: 0, ime: 0, imeVisible: false }),
      setThemeMode,
    };

    const samplePm = createSamplePm();
    const statePayload: PmStatePayload = {
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [samplePm],
      tasks: [],
      events: [],
    };

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(statePayload);
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'pmTokens').mockResolvedValue({
      ok: true,
      scope: '__all__',
      scan_ms: 0,
      projects: {},
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: [],
      from: 0,
      earlier: false,
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 't1',
          state: 'live',
          status: { state: 'idle' },
          labels: { pm: 'dudu' },
          argv: ['claude'],
          cwd: '/Users/user/project/repos/dudu',
          created_ms: 1700000000000,
        },
      ],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
    vi.spyOn(mobileHostAdapter, 'listRemoteHosts').mockResolvedValue([
      {
        id: 'host-lan',
        name: 'Mac Studio',
        url: 'http://100.64.1.10:7341',
        deviceName: 'Android',
      },
    ]);
    vi.spyOn(mobileHostAdapter, 'getActiveHostId').mockResolvedValue('host-lan');
    vi.spyOn(mobileHostAdapter, 'getConnectionStatus').mockResolvedValue('connected');
    vi.spyOn(mobileHostAdapter, 'onConnectionStatusChange').mockReturnValue(() => {});

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        React.createElement(AppProvider, null, React.createElement(MobileShell)),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const shell = container.querySelector('[data-testid="mobile-shell"]') as HTMLDivElement;
    expect(shell).toBeTruthy();
    expect(shell.dataset.screen).toBe('home');
    expect(typeof win.__DUDU_HANDLE_BACK__).toBe('function');
    expect(setThemeMode).toHaveBeenCalled();

    // On Home with no sheets open -> Android back returns false (allow moveTaskToBack)
    let consumed = true;
    await act(async () => {
      consumed = Boolean(win.__DUDU_HANDLE_BACK__?.());
    });
    expect(consumed).toBe(false);

    // Navigate to conversation screen via project card click
    const projectBtn = container.querySelector(
      '[data-testid="mobile-project-card-pm-dudu"]',
    ) as HTMLElement | null;
    expect(projectBtn).toBeTruthy();
    await act(async () => {
      projectBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(shell.dataset.screen).toBe('conversation');

    // Verify Android file input uses accept="*/*" so code/markdown files aren't greyed out by MimeTypeMap
    const fileInput = container.querySelector(
      '[data-testid="mobile-file-input"]',
    ) as HTMLInputElement | null;
    expect(fileInput?.accept).toBe('*/*');

    // Open Project Info Sheet via header project pill button
    const infoBtn = container.querySelector(
      '[data-testid="mobile-conv-project-pill"]',
    ) as HTMLElement | null;
    expect(infoBtn).toBeTruthy();
    await act(async () => {
      infoBtn?.click();
      await Promise.resolve();
    });
    expect(shell.dataset.hasSheet).toBe('true');

    // 1st Back press closes the Project Info Sheet without leaving conversation
    await act(async () => {
      consumed = Boolean(win.__DUDU_HANDLE_BACK__?.());
    });
    expect(consumed).toBe(true);
    expect(shell.dataset.hasSheet).toBe('false');
    expect(shell.dataset.screen).toBe('conversation');

    // Open Workbench Sheet via threads pill button
    const threadsBtn = container.querySelector(
      '[data-testid="mobile-workbench-btn"]',
    ) as HTMLElement | null;
    expect(threadsBtn).toBeTruthy();
    await act(async () => {
      threadsBtn?.click();
      await Promise.resolve();
    });
    expect(shell.dataset.hasSheet).toBe('true');

    // Back press closes Workbench Sheet first (child back handler)
    await act(async () => {
      consumed = Boolean(win.__DUDU_HANDLE_BACK__?.());
    });
    expect(consumed).toBe(true);
    expect(shell.dataset.hasSheet).toBe('false');
    expect(shell.dataset.screen).toBe('conversation');

    // Next Back press pops Conversation -> Home
    await act(async () => {
      consumed = Boolean(win.__DUDU_HANDLE_BACK__?.());
    });
    expect(consumed).toBe(true);
    expect(shell.dataset.screen).toBe('home');

    // Final Back press on Home yields false (exit / move to background)
    await act(async () => {
      consumed = Boolean(win.__DUDU_HANDLE_BACK__?.());
    });
    expect(consumed).toBe(false);
  });
});
