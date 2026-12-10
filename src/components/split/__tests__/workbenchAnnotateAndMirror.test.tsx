// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { PmRecord, WorkbenchFramePayload, WorkbenchMirrorSession } from '../../../bridge/types';
import type { SideTab } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import { MobileWorkbenchSheet, clearMobileWorkbenchCache } from '../../mobile/MobileWorkbenchSheet';
import { BrowserTabView } from '../BrowserTabView';
import { WorkbenchMirrorView } from '../WorkbenchMirrorView';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const COMPOSITED_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAQAAADZc7J/AAAADklEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function flushMicrotasks(rounds = 6): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  });
}

function makePointerEvent(
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  opts: { clientX: number; clientY: number; button?: number },
): Event {
  const Ctor = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
  return new Ctor(type, {
    clientX: opts.clientX,
    clientY: opts.clientY,
    button: opts.button ?? 0,
    bubbles: true,
  });
}

function stubCanvasCompositing(): void {
  const ctx = {
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    fillText: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    lineCap: 'round',
    lineJoin: 'round',
    lineWidth: 2,
    fillStyle: '',
    strokeStyle: '',
    font: '',
    textAlign: 'center',
    textBaseline: 'middle',
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    ctx as unknown as CanvasRenderingContext2D,
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(COMPOSITED_PNG);
  class MockImage {
    naturalWidth = 1000;
    naturalHeight = 600;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_val: string) {
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal('Image', MockImage);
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

function makeFrame(overrides: Partial<WorkbenchFramePayload> = {}): WorkbenchFramePayload {
  return {
    sessionId: 'wb_desk1',
    projectSlug: 'dudu',
    url: 'http://localhost:5173/preview',
    title: 'Preview App',
    epoch: 2,
    width: 1000,
    height: 600,
    viewportWidth: 1000,
    viewportHeight: 600,
    capturedAtMs: 1796119000000,
    masked: true,
    stale: false,
    mimeType: 'image/png',
    imageDataUrl:
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    elements: [
      { ref: '@e2', role: 'button', name: 'Deploy', x: 100, y: 100, w: 200, h: 80 },
    ],
    ...overrides,
  };
}

function stubCommonBridge(pm: PmRecord): void {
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
}

describe('P0-d Desktop Annotation Mode & D2 Web/iOS Read-Only Mirror', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    if (typeof window.localStorage?.clear === 'function') {
      window.localStorage.clear();
    }
    clearMobileWorkbenchCache();
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('Desktop Annotate mode captures masked frame, hides native WKWebView, draws rect/pin, supports undo/clear/exit, and sends to PM', async () => {
    stubCanvasCompositing();
    const pm = makePm();
    stubCommonBridge(pm);
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'workbenchNativeCapabilities').mockResolvedValue({
      supported: true,
      platform: 'macos',
      engine: 'wkwebview',
      isolatedWorld: true,
    });
    const syncSpy = vi.spyOn(tauriBridge, 'workbenchNativeSync').mockResolvedValue({
      sessionId: 'wb_desk1',
      url: 'http://localhost:5173/preview',
      lease: { holder: 'none', updatedAtMs: 1 },
    });
    const hideSpy = vi.spyOn(tauriBridge, 'workbenchNativeHide').mockResolvedValue();
    const captureSpy = vi
      .spyOn(tauriBridge, 'workbenchCaptureFrame')
      .mockResolvedValue(makeFrame());
    const saveImgSpy = vi
      .spyOn(tauriBridge, 'workbenchSaveAnnotationImage')
      .mockResolvedValue({
        path: '/Users/user/.dudu/projects/dudu/attachments/wb-annotate-wb_desk1-1.png',
        name: 'wb-annotate-wb_desk1-1.png',
        bytes: 420,
        isImage: true,
      });
    const pmExecSpy = vi
      .spyOn(tauriBridge, 'pmExec')
      .mockResolvedValue({ code: 0, stdout: 'sent', stderr: '' });

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1000,
      bottom: 600,
      width: 1000,
      height: 600,
      toJSON: () => ({}),
    });

    const tab: SideTab = {
      id: 'browser:wb_desk1',
      key: 'browser:wb_desk1',
      kind: 'browser',
      title: 'Preview App',
      pinned: false,
      lastActiveAt: 1,
      payload: {
        url: 'http://localhost:5173/preview',
        sessionId: 'wb_desk1',
      },
    };

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <BrowserTabView tab={tab} panelVisible />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    expect(syncSpy).toHaveBeenCalled();

    // Click toolbar "Annotate" button -> captures masked frame & hides native WKWebView
    const annotateBtn = container.querySelector<HTMLButtonElement>('[data-testid="browser-annotate-btn"]');
    expect(annotateBtn).toBeTruthy();
    await act(async () => {
      annotateBtn!.click();
    });
    await flushMicrotasks();

    expect(captureSpy).toHaveBeenCalledWith('wb_desk1', {
      refresh: true,
      includeSnapshot: true,
    });
    expect(hideSpy).toHaveBeenCalledWith('wb_desk1', expect.any(Number));
    expect(container.querySelector('[data-testid="workbench-annotator"]')).toBeTruthy();

    // No stacked secondary toolbar or heavy bottom tray in desktop v2 select-element mode
    expect(container.querySelector('[data-testid="annotate-toolbar"]')).toBeNull();

    // Drag a selection rectangle covering @e2 (x: 100..300, y: 100..180)
    const stage = container.querySelector<HTMLDivElement>('[data-testid="annotate-canvas-stage"]')!;
    await act(async () => {
      stage.dispatchEvent(makePointerEvent('pointerdown', { clientX: 110, clientY: 105 }));
      stage.dispatchEvent(makePointerEvent('pointermove', { clientX: 290, clientY: 175 }));
      stage.dispatchEvent(makePointerEvent('pointerup', { clientX: 290, clientY: 175 }));
    });
    expect(container.querySelector('[data-testid="annotate-element-highlight"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="annotate-inline-card"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="annotate-selected-selector"]')?.textContent).toContain('@e2');

    // Type comment in the in-place floating card
    const commentInput = container.querySelector<HTMLTextAreaElement>('[data-testid="annotate-comment-input-1"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(commentInput, '这里按钮圆角太小');
      commentInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Send to PM persists composited PNG & calls pmExec project send with structured ref & comment
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="annotate-send-btn"]')!.click();
    });
    await flushMicrotasks();

    expect(saveImgSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        pngBase64: COMPOSITED_PNG,
      }),
    );
    expect(pmExecSpy).toHaveBeenCalledTimes(1);
    const sendArgs = pmExecSpy.mock.calls[0][0];
    expect(sendArgs[0]).toBe('project');
    expect(sendArgs[1]).toBe('send');
    expect(sendArgs[2]).toBe('dudu');
    const textArg = sendArgs.find((a: string) => a.startsWith('--text='))!;
    expect(textArg).toContain('[ref=@e2] button "Deploy"');
    expect(textArg).toContain('这里按钮圆角太小');
    expect(textArg).toContain('wb-annotate-wb_desk1-1.png');
    expect(container.querySelector('[data-testid="annotate-success-banner"]')).toBeTruthy();

    // Exit restores native WKWebView
    const syncCallsBeforeExit = syncSpy.mock.calls.length;
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="annotate-exit-btn"]')!.click();
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="workbench-annotator"]')).toBeNull();
    expect(syncSpy.mock.calls.length).toBeGreaterThan(syncCallsBeforeExit);
  });

  it('re-binds ResizeObserver after exiting annotation mode so panel width resize 730 -> 460 syncs to native WKWebView', async () => {
    const pm = makePm();
    stubCommonBridge(pm);
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'workbenchNativeCapabilities').mockResolvedValue({
      supported: true,
      platform: 'macos',
      engine: 'wkwebview',
      isolatedWorld: true,
    });
    const syncSpy = vi.spyOn(tauriBridge, 'workbenchNativeSync').mockResolvedValue({
      sessionId: 'wb_resize1',
      url: 'http://localhost:5173/preview',
      lease: { holder: 'none', updatedAtMs: 1 },
    });
    vi.spyOn(tauriBridge, 'workbenchNativeHide').mockResolvedValue();
    vi.spyOn(tauriBridge, 'workbenchCaptureFrame').mockResolvedValue(
      makeFrame({ sessionId: 'wb_resize1' }),
    );

    // Track live ResizeObserver registrations & make requestAnimationFrame immediate
    const activeObservers = new Map<Element, ResizeObserverCallback>();
    class MockResizeObserver {
      private cb: ResizeObserverCallback;
      private targets = new Set<Element>();
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(el: Element) {
        this.targets.add(el);
        activeObservers.set(el, this.cb);
      }
      unobserve(el: Element) {
        this.targets.delete(el);
        activeObservers.delete(el);
      }
      disconnect() {
        for (const t of this.targets) activeObservers.delete(t);
        this.targets.clear();
      }
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    let currentWidth = 730;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({
      x: 100,
      y: 48,
      left: 100,
      top: 48,
      right: 100 + currentWidth,
      bottom: 648,
      width: currentWidth,
      height: 600,
      toJSON: () => ({}),
    }));

    const tab: SideTab = {
      id: 'browser:wb_resize1',
      key: 'browser:wb_resize1',
      kind: 'browser',
      title: 'Preview App',
      pinned: false,
      lastActiveAt: 1,
      payload: {
        url: 'http://localhost:5173/preview',
        sessionId: 'wb_resize1',
      },
    };

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <BrowserTabView tab={tab} panelVisible />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    expect(syncSpy.mock.calls.at(-1)?.[0].bounds.width).toBe(730);

    // Enter annotation mode (unmounts browser-native-viewport)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="browser-annotate-btn"]')!.click();
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="browser-native-viewport"]')).toBeNull();

    // Exit annotation mode via single-icon toggle (remounts a brand new browser-native-viewport element)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="browser-annotate-btn"]')!.click();
    });
    await flushMicrotasks();

    const remountedViewport = container.querySelector<HTMLDivElement>(
      '[data-testid="browser-native-viewport"]',
    )!;
    expect(remountedViewport).toBeTruthy();
    const observerCb = activeObservers.get(remountedViewport);
    expect(observerCb).toBeDefined();

    // Resize split panel from 730px -> 460px and fire the ResizeObserver on the remounted node
    currentWidth = 460;
    await act(async () => {
      observerCb!([], {} as ResizeObserver);
    });
    await flushMicrotasks();

    expect(syncSpy.mock.calls.at(-1)?.[0].bounds.width).toBe(460);
  });

  it('D2 Web/Remote Mirror renders read-only desktop frame, manual refresh, desktop takeover hint, and on-frame annotation', async () => {
    stubCanvasCompositing();
    const pm = makePm();
    stubCommonBridge(pm);
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);

    const sessions: WorkbenchMirrorSession[] = [
      {
        sessionId: 'wb_remote1',
        projectSlug: 'dudu',
        url: 'http://localhost:5173/preview',
        title: 'Preview App',
        epoch: 4,
        owner: 'human',
        lease: { holder: 'none', updatedAtMs: 1 },
        updatedAtMs: 1796119000000,
        hasLiveView: true,
        hasCachedFrame: true,
        lastCapturedAtMs: 1796119000000,
      },
    ];
    const listSpy = vi.spyOn(tauriBridge, 'workbenchListSessions').mockResolvedValue(sessions);
    const captureSpy = vi
      .spyOn(tauriBridge, 'workbenchCaptureFrame')
      .mockResolvedValue(makeFrame({ sessionId: 'wb_remote1', stale: false }));
    const saveImgSpy = vi
      .spyOn(tauriBridge, 'workbenchSaveAnnotationImage')
      .mockResolvedValue({
        path: '/Users/user/.dudu/projects/dudu/attachments/wb-annotate-wb_remote1-1.png',
        name: 'wb-annotate-wb_remote1-1.png',
        bytes: 300,
        isImage: true,
      });
    const pmExecSpy = vi
      .spyOn(tauriBridge, 'pmExec')
      .mockResolvedValue({ code: 0, stdout: 'sent', stderr: '' });

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1000,
      bottom: 600,
      width: 1000,
      height: 600,
      toJSON: () => ({}),
    });

    const tab: SideTab = {
      id: 'browser:mirror',
      key: 'browser:mirror',
      kind: 'browser',
      title: 'Browser',
      pinned: false,
      lastActiveAt: 1,
      payload: { url: 'http://localhost:5173/preview' },
    };

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <BrowserTabView tab={tab} panelVisible />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="browser-tab-view"]')?.getAttribute('data-render-mode')).toBe('mirror');
    expect(listSpy).toHaveBeenCalled();
    expect(captureSpy).toHaveBeenCalledWith('wb_remote1', { refresh: true, includeSnapshot: true });
    expect(container.querySelector('[data-testid="mirror-frame-img"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mirror-captured-time"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mirror-desktop-takeover-hint"]')?.textContent).toContain('桌面端');

    // Manual refresh triggers a new frame capture
    const callsBeforeRefresh = captureSpy.mock.calls.length;
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mirror-refresh-btn"]')!.click();
    });
    await flushMicrotasks();
    expect(captureSpy.mock.calls.length).toBe(callsBeforeRefresh + 1);

    // Enter on-frame annotation from Mirror, drop a pin, and send to PM
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mirror-annotate-btn"]')!.click();
    });
    expect(
      container.querySelector('[data-testid="workbench-annotator"]')?.getAttribute('data-annotate-source'),
    ).toBe('mirror');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="annotate-tool-pin"]')!.click();
    });
    const stage = container.querySelector<HTMLDivElement>('[data-testid="annotate-canvas-stage"]')!;
    await act(async () => {
      stage.dispatchEvent(makePointerEvent('pointerdown', { clientX: 200, clientY: 140 }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="annotate-send-btn"]')!.click();
    });
    await flushMicrotasks();

    expect(saveImgSpy).toHaveBeenCalledTimes(1);
    expect(pmExecSpy).toHaveBeenCalledTimes(1);
    const textArg = pmExecSpy.mock.calls[0][0].find((a: string) => a.startsWith('--text='))!;
    expect(textArg).toContain('移动端/Web 只读镜像');
  });

  it('D2 Mirror enforces strict project isolation and discards late frames when switching sessions B -> C', async () => {
    const pm = makePm();

    // Part A: Cross-project isolation — project-a has 0 sessions, MUST NOT fall back to querying null/all
    const listSpy = vi.spyOn(tauriBridge, 'workbenchListSessions').mockResolvedValue([]);
    const captureSpy = vi.spyOn(tauriBridge, 'workbenchCaptureFrame');

    root = createRoot(container);
    await act(async () => {
      root!.render(<WorkbenchMirrorView pm={pm} projectSlug="project-a" lang="zh" />);
    });
    await flushMicrotasks();

    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith('project-a');
    expect(listSpy).not.toHaveBeenCalledWith(null);
    expect(captureSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mirror-empty-state"]')?.textContent).toContain(
      '当前项目暂无可围观',
    );

    // Part B: Session switching B -> C race guard — late frame B MUST NOT overwrite frame C
    await act(async () => {
      root!.unmount();
    });
    vi.restoreAllMocks();

    const sessA: WorkbenchMirrorSession = {
      sessionId: 'wb_A',
      projectSlug: 'dudu',
      url: 'http://localhost:5173/a',
      title: 'Page A',
      epoch: 1,
      owner: 'human',
      lease: { holder: 'none', updatedAtMs: 1 },
      updatedAtMs: 300,
      hasLiveView: true,
      hasCachedFrame: true,
    };
    const sessB: WorkbenchMirrorSession = {
      ...sessA,
      sessionId: 'wb_B',
      url: 'http://localhost:5173/b',
      title: 'Page B',
      updatedAtMs: 200,
    };
    const sessC: WorkbenchMirrorSession = {
      ...sessA,
      sessionId: 'wb_C',
      url: 'http://localhost:5173/c',
      title: 'Page C',
      updatedAtMs: 100,
    };

    vi.spyOn(tauriBridge, 'workbenchListSessions').mockResolvedValue([sessA, sessB, sessC]);

    let resolveB!: (f: WorkbenchFramePayload) => void;
    const deferredB = new Promise<WorkbenchFramePayload>((resolve) => {
      resolveB = resolve;
    });

    vi.spyOn(tauriBridge, 'workbenchCaptureFrame').mockImplementation(async (sid) => {
      if (sid === 'wb_A') {
        return makeFrame({ sessionId: 'wb_A', title: 'Page A', url: 'http://localhost:5173/a' });
      }
      if (sid === 'wb_B') {
        return await deferredB;
      }
      return makeFrame({
        sessionId: 'wb_C',
        title: 'Page C',
        url: 'http://localhost:5173/c',
        imageDataUrl: COMPOSITED_PNG,
      });
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(<WorkbenchMirrorView pm={pm} projectSlug="dudu" lang="zh" />);
    });
    await flushMicrotasks();

    const select = container.querySelector<HTMLSelectElement>('[data-testid="mirror-session-select"]')!;
    expect(select).toBeTruthy();

    // Switch to B (in flight, unresolved) then immediately switch to C (resolves immediately)
    await act(async () => {
      select.value = 'wb_B';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      select.value = 'wb_C';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushMicrotasks();

    const imgAfterC = container.querySelector<HTMLImageElement>('[data-testid="mirror-frame-img"]')!;
    expect(imgAfterC.alt).toBe('Page C');
    expect(imgAfterC.src).toBe(COMPOSITED_PNG);

    // Now resolve the stale B request late -> MUST be discarded!
    await act(async () => {
      resolveB(
        makeFrame({
          sessionId: 'wb_B',
          title: 'Stale Page B',
          url: 'http://localhost:5173/b',
        }),
      );
    });
    await flushMicrotasks();

    const imgAfterLateB = container.querySelector<HTMLImageElement>('[data-testid="mirror-frame-img"]')!;
    expect(imgAfterLateB.alt).toBe('Page C');
    expect(imgAfterLateB.src).toBe(COMPOSITED_PNG);
  });

  it('D2 Mirror clears old frame A immediately when switching to B and forbids annotating A if B capture fails', async () => {
    const pm = makePm();
    const sessA: WorkbenchMirrorSession = {
      sessionId: 'wb_A',
      projectSlug: 'dudu',
      url: 'http://localhost:5173/a',
      title: 'Page A',
      epoch: 1,
      owner: 'human',
      lease: { holder: 'none', updatedAtMs: 1 },
      updatedAtMs: 300,
      hasLiveView: true,
      hasCachedFrame: true,
    };
    const sessB: WorkbenchMirrorSession = {
      ...sessA,
      sessionId: 'wb_B',
      url: 'http://localhost:5173/b',
      title: 'Page B',
      updatedAtMs: 200,
    };

    vi.spyOn(tauriBridge, 'workbenchListSessions').mockResolvedValue([sessA, sessB]);
    vi.spyOn(tauriBridge, 'workbenchCaptureFrame').mockImplementation(async (sid) => {
      if (sid === 'wb_A') {
        return makeFrame({ sessionId: 'wb_A', title: 'Page A', url: 'http://localhost:5173/a' });
      }
      throw new Error('desktop native webview for session wb_B is not mounted');
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(<WorkbenchMirrorView pm={pm} projectSlug="dudu" lang="zh" />);
    });
    await flushMicrotasks();

    // Initially displays Page A and Annotate button is enabled
    expect(container.querySelector<HTMLImageElement>('[data-testid="mirror-frame-img"]')?.alt).toBe('Page A');
    expect(container.querySelector<HTMLButtonElement>('[data-testid="mirror-annotate-btn"]')?.disabled).toBe(false);

    // Switch to B whose capture fails -> Page A image MUST be cleared and Annotate MUST be disabled
    const select = container.querySelector<HTMLSelectElement>('[data-testid="mirror-session-select"]')!;
    await act(async () => {
      select.value = 'wb_B';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="mirror-frame-img"]')).toBeNull();
    expect(container.querySelector('[data-testid="mirror-empty-state"]')?.textContent).toContain('wb_B');
    const annotateBtn = container.querySelector<HTMLButtonElement>('[data-testid="mirror-annotate-btn"]')!;
    expect(annotateBtn.disabled).toBe(true);
    await act(async () => {
      annotateBtn.click();
    });
    expect(container.querySelector('[data-testid="workbench-annotator"]')).toBeNull();
  });

  it('D2 iOS MobileWorkbenchSheet opens Desktop Mirror drill-down cleanly while keeping existing tabs intact', async () => {
    const pm = makePm();
    stubCommonBridge(pm);
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ files: [] });
    vi.spyOn(tauriBridge, 'workbenchListSessions').mockResolvedValue([
      {
        sessionId: 'wb_ios1',
        projectSlug: 'dudu',
        url: 'http://localhost:5173/mobile-check',
        title: 'Mobile Check',
        epoch: 1,
        owner: 'agent',
        lease: { holder: 'none', updatedAtMs: 1 },
        updatedAtMs: 1796119000000,
        hasLiveView: true,
        hasCachedFrame: true,
        lastCapturedAtMs: 1796119000000,
      },
    ]);
    vi.spyOn(tauriBridge, 'workbenchCaptureFrame').mockResolvedValue(
      makeFrame({ sessionId: 'wb_ios1' }),
    );

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <MobileWorkbenchSheet open onClose={() => {}} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Existing segmented tabs remain completely intact
    expect(container.querySelector('[data-testid="workbench-tab-threads"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="workbench-tab-library"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="workbench-tab-memory"]')).toBeTruthy();

    // Clicking Mirror button drills cleanly into Desktop Mirror view
    const mirrorBtn = container.querySelector<HTMLButtonElement>('[data-testid="workbench-mirror-btn"]')!;
    expect(mirrorBtn).toBeTruthy();
    await act(async () => {
      mirrorBtn.click();
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="workbench-drill-title"]')?.textContent).toBe('桌面镜像');
    expect(container.querySelector('[data-testid="workbench-mirror-view"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mirror-frame-img"]')).toBeTruthy();
  });
});
