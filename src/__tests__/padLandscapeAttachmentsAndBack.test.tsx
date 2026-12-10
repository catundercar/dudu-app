// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_ATTACHMENT_UPLOAD_BYTES } from '../bridge/remote';
import tauriBridge from '../bridge/tauri';
import type { PmRecord, PmStatePayload, QuickSessionRecord, TaskRecord } from '../bridge/types';
import { App } from '../App';
import {
  IOS_KEYBOARD_SETTLE_DELAY_MS,
  resolveWorkspaceBackAction,
  type WorkspaceBackSnapshot,
} from '../components/mobile';
import { LibraryIndexView } from '../components/split/LibraryIndexView';
import { ThreadDetailTab } from '../components/split/ThreadDetailTab';
import { AppProvider } from '../state/AppContext';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface WindowWithAndroidBack extends Window {
  __DUDU_HANDLE_BACK__?: () => boolean;
}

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

function createMockVisualViewport(initialHeight: number, initialWidth: number) {
  const listeners = new Map<string, Set<EventListener>>();
  const vv = {
    height: initialHeight,
    width: initialWidth,
    offsetTop: 0,
    pageTop: 0,
    addEventListener(type: string, fn: EventListener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    emit(type: string) {
      for (const fn of listeners.get(type) ?? []) {
        fn(new Event(type));
      }
    },
  };
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: vv,
  });
  return vv;
}

async function flush(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeSampleState(): PmStatePayload {
  const pm: PmRecord = {
    name: 'pm-demo',
    slug: 'demo',
    project: 'demo',
    repo: '/workspace/demo-repo',
    pane: 'hc:t10',
    terminal: 't10',
    status: 'idle',
    kind: 'claude',
    model: 'claude-sonnet-4-6',
    waiting: 0,
  };
  const task: TaskRecord = {
    id: 'task-101',
    number: 101,
    pm: 'pm-demo',
    title: 'Sample thread task',
    status: 'in_progress',
    branch: 'feat/sample-task',
    base: 'main',
    terminal: 'w1',
    pane: 'hc:w1',
  };
  const quick: QuickSessionRecord = {
    id: 'q-demo-1',
    sourceId: 'q-demo-1',
    title: 'Quick Scratchpad',
    title_source: 'user',
    profile: 'default',
    kind: 'claude',
    model: 'claude-sonnet-4-6',
    effort: '',
    terminal: 't11',
    pane: 'hc:t11',
    machine: '',
    cwd: '/tmp/quick/q-demo-1',
    turn_count: 1,
    scratch_files_count: 0,
    last_active_ms: Date.now(),
    status: 'idle',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:05:00Z',
  };
  return {
    home: '/tmp/demo-ledger',
    lang: 'zh',
    pms: [pm],
    tasks: [task],
    quick_sessions: [quick],
    events: [
      { at: '2026-01-01 10:00:00', type: 'user', text: 'hello' },
      { at: '2026-01-01 10:00:10', type: 'pm', by: 'hc:t10', text: 'ready' },
    ],
  };
}

describe('Pad landscape attachments, LibraryIndexView upload, and WorkspaceShell Android back', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const origUa = navigator.userAgent;
  const origTouchPoints = navigator.maxTouchPoints;

  beforeEach(() => {
    vi.restoreAllMocks();
    delete (window as WindowWithAndroidBack).__DUDU_HANDLE_BACK__;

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

    const sampleState = makeSampleState();
    vi.spyOn(tauriBridge, 'listRemoteHosts').mockReturnValue([
      {
        id: 'host-demo',
        name: 'Demo Host',
        baseUrl: 'http://127.0.0.1:7341',
        token: 'tok-demo',
        pairedAt: '2026-01-01T00:00:00Z',
        lastConnectedAt: '2026-01-01T00:05:00Z',
      },
    ]);
    vi.spyOn(tauriBridge, 'getActiveHostId').mockReturnValue('host-demo');
    vi.spyOn(tauriBridge, 'getConnectionStatus').mockReturnValue('connected');
    vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockReturnValue(() => {});
    vi.spyOn(tauriBridge, 'onActiveHostChange').mockReturnValue(() => {});
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'ios',
      ledgerHome: '/tmp/demo-ledger',
      homeDir: '/tmp',
      pmlibAvailable: true,
      hcAvailable: true,
      gitAvailable: true,
      pythonPath: '/usr/bin/python3',
    } as never);
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(sampleState);
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 't10',
          name: 'pm-demo',
          labels: {},
          argv: ['claude'],
          cwd: '/workspace/demo-repo',
          state: 'live',
          created_ms: 1,
        },
        {
          address: 'w1',
          name: 'worker-w1',
          labels: { task: 'task-101' },
          argv: ['claude'],
          cwd: '/workspace/demo-repo',
          state: 'live',
          created_ms: 2,
        },
      ],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      installed: true,
      agents: [],
    } as never);
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onWorkbenchEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'readLocalFileBase64').mockResolvedValue({
      mime: 'image/png',
      dataBase64: '',
      bytes: 0,
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (action) => {
      if (action === 'events-window' || action === 'events') {
        return {
          events: sampleState.events,
          has_more: false,
          total: sampleState.events.length,
        } as never;
      }
      if (action === 'session') {
        return { items: [], from: 0, earlier: false } as never;
      }
      if (action === 'library' || action === 'memory' || action === 'files') {
        return { files: [] } as never;
      }
      return {} as never;
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async (action) => {
      if (action === 'turns') {
        return { session: sampleState.quick_sessions![0], turns: [] } as never;
      }
      if (action === 'files') {
        return { cwd: '/tmp/quick/q-demo-1', files: [] } as never;
      }
      return {} as never;
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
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
    delete (window as WindowWithAndroidBack).__DUDU_HANDLE_BACK__;
    vi.unstubAllGlobals();
  });

  it('uses WKWebView-safe MobileAttachButton in main conversation Composer on iPad landscape without calling pickFiles', async () => {
    vi.useFakeTimers();
    setUserAgent('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(1133, 744);
    const vv = createMockVisualViewport(744, 1133);

    const pickFilesSpy = vi.spyOn(tauriBridge, 'pickFiles').mockResolvedValue([]);
    const uploadSpy = vi.spyOn(tauriBridge, 'uploadBrowserFile').mockResolvedValue({
      path: '/tmp/demo-ledger/tmp/attachments/diagram.png',
      name: 'diagram.png',
      bytes: 1024,
      isImage: true,
    });

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    const shell = container!.querySelector<HTMLElement>('[data-testid="workspace-shell"]');
    expect(shell).not.toBeNull();
    expect(shell!.dataset.touchAdaptive).toBe('true');

    const attachLabel = container!.querySelector<HTMLElement>('[data-testid="composer-attach-btn"]');
    const fileInput = container!.querySelector<HTMLInputElement>('[data-testid="composer-file-input"]');
    const textarea = container!.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]');

    expect(attachLabel).not.toBeNull();
    expect(fileInput).not.toBeNull();
    expect(textarea).not.toBeNull();

    // Must be WKWebView-safe overlaid <label><input type="file"></label>, never display:none
    expect(attachLabel!.tagName).toBe('LABEL');
    expect(attachLabel!.contains(fileInput!)).toBe(true);
    expect(attachLabel!.style.position).toBe('relative');
    expect(fileInput!.style.display).not.toBe('none');
    expect(fileInput!.style.position).toBe('absolute');
    expect(fileInput!.style.width).toBe('100%');
    expect(fileInput!.style.height).toBe('100%');
    expect(fileInput!.style.opacity).toBe('0');

    // Simulate soft keyboard open -> tapping attach blurs textarea first and defers click by settle delay
    await act(async () => {
      textarea!.focus();
      vv.height = 394;
      vv.emit('resize');
    });
    expect(document.activeElement).toBe(textarea);

    const inputClickSpy = vi.fn();
    fileInput!.addEventListener('click', inputClickSpy);

    await act(async () => {
      attachLabel!.click();
    });
    expect(document.activeElement).not.toBe(textarea);
    expect(inputClickSpy).toHaveBeenCalledTimes(0);
    expect(pickFilesSpy).not.toHaveBeenCalled();

    await act(async () => {
      vv.height = 744;
      vv.emit('resize');
      vi.advanceTimersByTime(IOS_KEYBOARD_SETTLE_DELAY_MS);
    });
    expect(inputClickSpy).toHaveBeenCalledTimes(1);

    // Selecting a browser file stages it via uploadBrowserFile and renders staged attachment chip
    const file = new File(['png-data'], 'diagram.png', { type: 'image/png' });
    Object.defineProperty(fileInput!, 'files', { value: [file], configurable: true });
    await act(async () => {
      fileInput!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush(6);

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0]?.[0]).toBe(file);
    expect(uploadSpy.mock.calls[0]?.[1]).toMatchObject({ projectSlug: 'demo' });
    expect(pickFilesSpy).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('diagram.png');
  });

  it('uses WKWebView-safe MobileAttachButton in ThreadDetailTab Composer on iPad landscape without calling pickFiles', async () => {
    setUserAgent('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(1133, 744);

    const pickFilesSpy = vi.spyOn(tauriBridge, 'pickFiles').mockResolvedValue([]);
    const uploadSpy = vi.spyOn(tauriBridge, 'uploadBrowserFile').mockResolvedValue({
      path: '/tmp/demo-ledger/tmp/attachments/thread-log.txt',
      name: 'thread-log.txt',
      bytes: 512,
      isImage: false,
    });

    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab
            tab={{
              key: 'thread:task-101',
              kind: 'thread',
              id: 'task-101',
              title: '#101 Sample thread task',
              pinned: false,
              lastActiveAt: Date.now(),
            }}
          />
        </AppProvider>,
      );
    });
    await flush(8);

    const attachLabel = container!.querySelector<HTMLElement>(
      '[data-testid="thread-composer-attach-btn"]',
    );
    const fileInput = container!.querySelector<HTMLInputElement>(
      '[data-testid="thread-composer-file-input"]',
    );
    expect(attachLabel).not.toBeNull();
    expect(fileInput).not.toBeNull();
    expect(attachLabel!.tagName).toBe('LABEL');
    expect(attachLabel!.contains(fileInput!)).toBe(true);
    expect(fileInput!.style.display).not.toBe('none');

    const file = new File(['trace'], 'thread-log.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput!, 'files', { value: [file], configurable: true });
    await act(async () => {
      fileInput!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush(6);

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0]?.[0]).toBe(file);
    expect(pickFilesSpy).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('thread-log.txt');
  });

  it('uses WKWebView-safe MobileAttachButton in QuickWorkspaceView new-session composer on iPad landscape', async () => {
    setUserAgent('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(1133, 744);

    const pickFilesSpy = vi.spyOn(tauriBridge, 'pickFiles').mockResolvedValue([]);
    const uploadSpy = vi.spyOn(tauriBridge, 'uploadBrowserFile').mockResolvedValue({
      path: '/tmp/demo-ledger/tmp/attachments/quick-spec.txt',
      name: 'quick-spec.txt',
      bytes: 128,
      isImage: false,
    });

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    // Open Quick workspace and switch to Quick Overview (new-session composer)
    const quickRow = container!.querySelector<HTMLElement>('[data-testid="sidebar-quick-agents-row"]');
    expect(quickRow).not.toBeNull();
    await act(async () => {
      quickRow!.click();
    });
    await flush(6);

    const newQuickBtn = container!.querySelector<HTMLButtonElement>('[data-testid="desktop-quick-new-tab-btn"]');
    if (newQuickBtn) {
      await act(async () => {
        newQuickBtn.click();
      });
      await flush(4);
    }

    const newAttachLabel = container!.querySelector<HTMLElement>('[data-testid="desktop-quick-new-attach-btn"]');
    const newFileInput = container!.querySelector<HTMLInputElement>('[data-testid="desktop-quick-new-file-input"]');
    expect(newAttachLabel).not.toBeNull();
    expect(newFileInput).not.toBeNull();
    expect(newAttachLabel!.tagName).toBe('LABEL');
    expect(newAttachLabel!.contains(newFileInput!)).toBe(true);
    expect(newFileInput!.style.display).not.toBe('none');

    const file = new File(['hello'], 'quick-spec.txt', { type: 'text/plain' });
    Object.defineProperty(newFileInput!, 'files', { value: [file], configurable: true });
    await act(async () => {
      newFileInput!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush(6);

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(pickFilesSpy).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('quick-spec.txt');
  });

  it('uploads LibraryIndexView documents via MobileAttachButton + uploadBrowserFile + pmExec on mobile/remote, and keeps native pickFiles on desktop local', async () => {
    // Part 1: Mobile / iPad landscape
    setUserAgent('Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15', 5);
    setViewport(1133, 744);

    const pickFilesSpy = vi.spyOn(tauriBridge, 'pickFiles').mockResolvedValue([]);
    const uploadSpy = vi.spyOn(tauriBridge, 'uploadBrowserFile').mockResolvedValue({
      path: '/tmp/demo-ledger/tmp/uploads/design.md',
      name: 'design.md',
      bytes: 256,
      isImage: false,
    });
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: '{"ok":true}',
      stderr: '',
    });

    await act(async () => {
      root!.render(
        <AppProvider>
          <LibraryIndexView />
        </AppProvider>,
      );
    });
    await flush(6);

    const uploadLabel = container!.querySelector<HTMLElement>('[data-testid="library-upload-btn"]');
    const uploadInput = container!.querySelector<HTMLInputElement>('[data-testid="library-upload-file-input"]');
    expect(uploadLabel).not.toBeNull();
    expect(uploadInput).not.toBeNull();
    expect(uploadLabel!.tagName).toBe('LABEL');
    expect(uploadLabel!.contains(uploadInput!)).toBe(true);
    expect(uploadInput!.style.display).not.toBe('none');

    const docFile = new File(['# Design'], 'design.md', { type: 'text/markdown' });
    const hugeFile = new File(['x'], 'too-big.bin', { type: 'application/octet-stream' });
    Object.defineProperty(hugeFile, 'size', { value: MAX_ATTACHMENT_UPLOAD_BYTES + 1 });
    Object.defineProperty(uploadInput!, 'files', { value: [hugeFile, docFile], configurable: true });
    await act(async () => {
      uploadInput!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush(6);

    expect(pickFilesSpy).not.toHaveBeenCalled();
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0]?.[0]).toBe(docFile);
    expect(uploadSpy.mock.calls[0]?.[1]).toEqual({ projectSlug: 'demo', machine: null });
    expect(pmExecSpy).toHaveBeenCalledWith(
      ['project', 'add', '--', 'demo', '/tmp/demo-ledger/tmp/uploads/design.md'],
      '',
      '/workspace/demo-repo',
    );
    expect(container!.textContent).toContain('too-big.bin');

    // Part 2: Desktop local mode preserves native pickFiles behavior
    await act(async () => {
      root!.unmount();
    });
    setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', 0);
    setViewport(1440, 900);
    vi.spyOn(tauriBridge, 'getActiveHostId').mockReturnValue('local');
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
    pickFilesSpy.mockClear().mockResolvedValue(['/workspace/demo-repo/README.md']);
    pmExecSpy.mockClear();

    root = createRoot(container!);
    await act(async () => {
      root!.render(
        <AppProvider>
          <LibraryIndexView />
        </AppProvider>,
      );
    });
    await flush(6);

    const desktopBtn = container!.querySelector<HTMLButtonElement>('[data-testid="library-upload-btn"]');
    expect(desktopBtn).not.toBeNull();
    expect(desktopBtn!.tagName).toBe('BUTTON');
    expect(container!.querySelector('[data-testid="library-upload-file-input"]')).toBeNull();

    await act(async () => {
      desktopBtn!.click();
    });
    await flush(6);

    expect(pickFilesSpy).toHaveBeenCalledWith({ multiple: true });
    expect(pmExecSpy).toHaveBeenCalledWith(
      ['project', 'add', '--', 'demo', '/workspace/demo-repo/README.md'],
      '',
      '/workspace/demo-repo',
    );
  });

  it('resolves WorkspaceShell Android back priorities in strict top-to-bottom order', () => {
    const base: WorkspaceBackSnapshot = {
      hasLightbox: false,
      tokenUsageOpen: false,
      gatewaySettingsOpen: false,
      machinesModalOpen: false,
      envSetupModalOpen: false,
      hasArchiveTarget: false,
      hasRenameTarget: false,
      newProjectOpen: false,
      searchOpen: false,
      sidebarDrawerOpen: false,
      rightWorkbenchOpen: false,
      canOpenRightWorkbench: true,
      activePage: 'project',
      hasActiveQuick: false,
      hasBoardScopePm: false,
      hasActivePm: true,
    };

    expect(resolveWorkspaceBackAction({ ...base, hasLightbox: true, tokenUsageOpen: true })).toEqual({
      kind: 'close-lightbox',
    });
    expect(resolveWorkspaceBackAction({ ...base, tokenUsageOpen: true, gatewaySettingsOpen: true })).toEqual({
      kind: 'close-tokens-sheet',
    });
    expect(resolveWorkspaceBackAction({ ...base, gatewaySettingsOpen: true, sidebarDrawerOpen: true })).toEqual({
      kind: 'close-gateway-settings',
    });
    expect(resolveWorkspaceBackAction({ ...base, machinesModalOpen: true })).toEqual({
      kind: 'close-machines-modal',
    });
    expect(resolveWorkspaceBackAction({ ...base, envSetupModalOpen: true })).toEqual({
      kind: 'close-env-setup-modal',
    });
    expect(resolveWorkspaceBackAction({ ...base, hasArchiveTarget: true })).toEqual({
      kind: 'close-archive-project',
    });
    expect(resolveWorkspaceBackAction({ ...base, hasRenameTarget: true })).toEqual({
      kind: 'close-rename-project',
    });
    expect(resolveWorkspaceBackAction({ ...base, newProjectOpen: true })).toEqual({
      kind: 'close-new-project',
    });
    expect(resolveWorkspaceBackAction({ ...base, searchOpen: true })).toEqual({
      kind: 'close-search',
    });
    expect(resolveWorkspaceBackAction({ ...base, sidebarDrawerOpen: true, rightWorkbenchOpen: true })).toEqual({
      kind: 'close-sidebar-drawer',
    });
    expect(resolveWorkspaceBackAction({ ...base, rightWorkbenchOpen: true })).toEqual({
      kind: 'close-right-workbench',
    });
    expect(
      resolveWorkspaceBackAction({ ...base, activePage: 'quick', hasActiveQuick: true }),
    ).toEqual({ kind: 'quick-overview' });
    expect(
      resolveWorkspaceBackAction({ ...base, activePage: 'quick', hasActiveQuick: false }),
    ).toEqual({ kind: 'back-to-project' });
    expect(
      resolveWorkspaceBackAction({ ...base, activePage: 'board', hasBoardScopePm: true }),
    ).toEqual({ kind: 'back-to-project-conversation' });
    expect(
      resolveWorkspaceBackAction({ ...base, activePage: 'board', hasBoardScopePm: false }),
    ).toEqual({ kind: 'close-global-board' });
    expect(resolveWorkspaceBackAction(base)).toEqual({ kind: 'exit-app' });
  });

  it('registers __DUDU_HANDLE_BACK__ on Android tablet landscape WorkspaceShell and unwinds drawer, workbench, and quick routes safely', async () => {
    setUserAgent(
      'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      5,
    );
    setViewport(1200, 800);

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    const shell = container!.querySelector<HTMLElement>('[data-testid="workspace-shell"]');
    expect(shell).not.toBeNull();
    expect(shell!.dataset.layoutMode).toBe('tablet-compact');
    expect(shell!.dataset.touchAdaptive).toBe('true');

    const win = window as WindowWithAndroidBack;
    expect(typeof win.__DUDU_HANDLE_BACK__).toBe('function');

    // Open right workbench -> then open slide-over sidebar drawer
    const wbToggle = container!.querySelector<HTMLButtonElement>(
      '[data-testid="project-workbench-toggle-btn"]',
    );
    expect(wbToggle).not.toBeNull();
    await act(async () => {
      wbToggle!.click();
    });
    await flush(4);

    const expandLeftBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="project-expand-sidebar-btn"]',
    );
    expect(expandLeftBtn).not.toBeNull();
    await act(async () => {
      expandLeftBtn!.click();
    });
    await flush(4);

    const drawer = container!.querySelector<HTMLElement>('[data-testid="adaptive-sidebar-drawer"]');
    const splitAside = container!.querySelector<HTMLElement>('[data-testid="split-workbench-aside"]');
    expect(drawer?.dataset.open).toBe('true');
    expect(splitAside?.dataset.panelOpen).toBe('true');

    // Back #1: closes slide-over drawer first, keeps right workbench open
    let consumed = false;
    await act(async () => {
      consumed = Boolean(win.__DUDU_HANDLE_BACK__?.());
    });
    await flush(4);
    expect(consumed).toBe(true);
    expect(drawer?.dataset.open).toBe('false');
    expect(splitAside?.dataset.panelOpen).toBe('true');

    // Back #2: closes right workbench
    await act(async () => {
      consumed = Boolean(win.__DUDU_HANDLE_BACK__?.());
    });
    await flush(4);
    expect(consumed).toBe(true);
    expect(splitAside?.dataset.panelOpen).toBe('false');

    // Navigate to Quick session -> Back #3 pops to Quick Overview -> Back #4 returns to project -> Back #5 yields false
    const quickRow = container!.querySelector<HTMLElement>('[data-testid="sidebar-quick-agents-row"]');
    expect(quickRow).not.toBeNull();
    await act(async () => {
      quickRow!.click();
    });
    await flush(6);
    expect(container!.querySelector('[data-testid="desktop-quick-reply-composer"]')).not.toBeNull();

    await act(async () => {
      consumed = Boolean(win.__DUDU_HANDLE_BACK__?.());
    });
    await flush(4);
    expect(consumed).toBe(true);
    expect(container!.querySelector('[data-testid="desktop-quick-new-attach-btn"]')).not.toBeNull();

    await act(async () => {
      consumed = Boolean(win.__DUDU_HANDLE_BACK__?.());
    });
    await flush(4);
    expect(consumed).toBe(true);
    expect(container!.querySelector('[data-testid="composer-attach-btn"]')).not.toBeNull();

    // At root project view with no overlays -> yields false (Android exits/backgrounds app)
    await act(async () => {
      consumed = Boolean(win.__DUDU_HANDLE_BACK__?.());
    });
    expect(consumed).toBe(false);

    // Unmount cleans up __DUDU_HANDLE_BACK__
    await act(async () => {
      root!.unmount();
    });
    root = null;
    expect(win.__DUDU_HANDLE_BACK__).toBeUndefined();
  });

  it('does not register __DUDU_HANDLE_BACK__ on non-touch desktop WorkspaceShell', async () => {
    setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', 0);
    setViewport(1440, 900);
    vi.spyOn(tauriBridge, 'getActiveHostId').mockReturnValue('local');
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);

    await act(async () => {
      root!.render(<App />);
    });
    await flush(6);

    const shell = container!.querySelector<HTMLElement>('[data-testid="workspace-shell"]');
    expect(shell?.dataset.touchAdaptive).toBe('false');
    expect((window as WindowWithAndroidBack).__DUDU_HANDLE_BACK__).toBeUndefined();
  });
});
