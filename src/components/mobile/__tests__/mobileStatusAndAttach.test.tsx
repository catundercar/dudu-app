// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type {
  HcTerminal,
  LedgerChangedEvent,
  PmRecord,
  PmStatePayload,
  QuickSessionRecord,
  RemoteConnectionStatus,
} from '../../../bridge/types';
import { allPmRows, pmLiveStatus, terminalFor } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import {
  clearMobileProjectEventsCache,
  clearMobileWorkbenchCache,
  type ExtendedMobileBridge,
  getMobileProjectDotState,
  getMobileProjectDotStyle,
  IOS_KEYBOARD_SETTLE_DELAY_MS,
  MobileConversationView,
  MobileHomeView,
  MobileNewProjectSheet,
  MobileQuickConversationView,
  MobileQuickListView,
  MobileShell,
  readMobileKeyboardMetrics,
  resetMobileHostAdapterStore,
} from '../index';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createMockVisualViewport(initialHeight = window.innerHeight) {
  const listeners = new Map<string, Set<() => void>>();
  const vv = {
    height: initialHeight,
    offsetTop: 0,
    addEventListener: (ev: string, fn: () => void) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(fn);
    },
    removeEventListener: (ev: string, fn: () => void) => {
      listeners.get(ev)?.delete(fn);
    },
    emit(ev: string) {
      for (const fn of listeners.get(ev) ?? []) fn();
    },
  };
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: vv,
  });
  return vv;
}

describe('iOS project status dot semantics & attachment popover anchoring regressions', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let origBridgeProps: Partial<Record<keyof ExtendedMobileBridge, unknown>> = {};

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    resetMobileHostAdapterStore();
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();

    const ext = tauriBridge as unknown as ExtendedMobileBridge;
    origBridgeProps = {
      listRemoteHosts: ext.listRemoteHosts,
      getActiveHostId: ext.getActiveHostId,
      setActiveHostId: ext.setActiveHostId,
      removeRemoteHost: ext.removeRemoteHost,
      getConnectionStatus: ext.getConnectionStatus,
      onConnectionStatusChange: ext.onConnectionStatusChange,
      uploadBrowserFile: ext.uploadBrowserFile,
    };

    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: undefined,
    });
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    const ext = tauriBridge as unknown as ExtendedMobileBridge;
    for (const [k, v] of Object.entries(origBridgeProps)) {
      if (v === undefined) {
        delete (ext as Record<string, unknown>)[k];
      } else {
        (ext as Record<string, unknown>)[k] = v;
      }
    }
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: undefined,
    });
    delete (window as unknown as { webkit?: unknown }).webkit;
    document.documentElement.style.backgroundColor = '';
    if (document.body) {
      document.body.style.backgroundColor = '';
    }
    resetMobileHostAdapterStore();
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();
  });

  it('maps every project live status cleanly (done/working=solid green, idle=green ring, blocked=amber, warn=red, offline=dashed grey)', () => {
    const baseRow = {
      key: 'pm-dudu',
      name: 'pm-dudu',
      label: 'dudu',
      project: 'dudu',
      repo: '/Users/user/project/repos/dudu',
      machine: '',
      terminal: null,
      exact: true,
      status: 'done' as const,
      waiting: 0,
      working: 0,
      review: 0,
      archived: null,
      contextTokens: 50_000,
      compactTokens: 200_000,
      contextLevel: 'normal' as const,
      lastEventAtMs: 0,
      pm: null,
    };

    // IMG_6542 root cause: live PM that just finished replying (`status: 'done'`) MUST be green, NEVER grey!
    expect(getMobileProjectDotState(baseRow)).toBe('done');
    expect(getMobileProjectDotStyle(baseRow)).toMatchObject({
      backgroundColor: 'var(--m-dot-work)',
    });

    // Online + idle PM renders hollow green ring (clearly online, visually calmer than working/done)
    const idleRow = { ...baseRow, status: 'idle' as const };
    expect(getMobileProjectDotState(idleRow)).toBe('idle');
    expect(getMobileProjectDotStyle(idleRow)).toMatchObject({
      backgroundColor: 'transparent',
      border: '1.5px solid var(--m-dot-work)',
    });

    // Active review/working worker threads do NOT promote an idle or unknown PM dot (aligns with desktop Sidebar)
    const reviewRow = { ...idleRow, review: 1, working: 1 };
    expect(getMobileProjectDotState(reviewRow)).toBe('idle');
    expect(getMobileProjectDotStyle(reviewRow)).toMatchObject({
      backgroundColor: 'transparent',
      border: '1.5px solid var(--m-dot-work)',
    });

    // Working PM has pulsing halo distinct from static done dot
    const workingRow = { ...baseRow, status: 'working' as const };
    expect(getMobileProjectDotState(workingRow)).toBe('working');
    expect(getMobileProjectDotStyle(workingRow)).toMatchObject({
      backgroundColor: 'var(--m-dot-work)',
      boxShadow: '0 0 0 3px var(--status-working-bg)',
    });
    expect(getMobileProjectDotStyle(baseRow).boxShadow).toBeUndefined();

    // Blocked / waiting takes top priority over working and over-context
    const blockedRow = { ...baseRow, status: 'working' as const, contextLevel: 'over' as const, waiting: 1 };
    expect(getMobileProjectDotState(blockedRow)).toBe('blocked');
    expect(getMobileProjectDotStyle(blockedRow)).toMatchObject({
      backgroundColor: 'var(--m-dot-wait)',
    });

    // Context over compaction threshold shows warn red
    const overRow = { ...idleRow, contextLevel: 'over' as const };
    expect(getMobileProjectDotState(overRow)).toBe('warn');
    expect(getMobileProjectDotStyle(overRow)).toMatchObject({
      backgroundColor: 'var(--m-dot-warn)',
    });

    // Offline renders dashed grey ring
    const offlineRow = { ...baseRow, status: 'offline' as const };
    expect(getMobileProjectDotState(offlineRow)).toBe('offline');
    expect(getMobileProjectDotStyle(offlineRow)).toMatchObject({
      backgroundColor: 'transparent',
      border: '1.5px dashed var(--m-ink-3)',
    });

    // Unknown renders solid grey ring
    const unknownRow = { ...baseRow, status: 'unknown' as const };
    expect(getMobileProjectDotState(unknownRow)).toBe('unknown');
    expect(getMobileProjectDotStyle(unknownRow)).toMatchObject({
      backgroundColor: 'transparent',
      border: '1.5px solid var(--m-ink-3)',
    });

    // statusOverride allows MobileConversationView to reflect fresher liveTurnMeta immediately
    expect(getMobileProjectDotState(idleRow, { statusOverride: 'working' })).toBe('working');
    expect(getMobileProjectDotState(null, { statusOverride: 'done' })).toBe('done');
  });

  it('matches pm.pane even when pm.terminal is empty string and resolves unknown terminal status from turn/ledger', () => {
    const terms: HcTerminal[] = [
      {
        address: 't1k6',
        state: 'live',
        cwd: '/Users/user/project/repos/dudu',
        argv: ['claude'],
        created_ms: 1000,
        labels: {},
        status: null,
      },
    ];

    const pmWithEmptyTerminal: PmRecord = {
      name: 'pm-dudu',
      slug: 'dudu',
      project: 'dudu',
      repo: '/Users/user/project/repos/dudu',
      terminal: '',
      pane: 'hc:t1k6',
      status: 'done',
      turn: { phase: 'idle', health: 'ok' },
    };

    expect(terminalFor(pmWithEmptyTerminal, terms)?.address).toBe('t1k6');
    expect(pmLiveStatus(pmWithEmptyTerminal, terms)).toBe('done');

    const pmWorkingViaTurn: PmRecord = {
      ...pmWithEmptyTerminal,
      status: 'idle',
      turn: { phase: 'working', health: 'ok' },
    };
    expect(pmLiveStatus(pmWorkingViaTurn, terms)).toBe('working');

    const rows = allPmRows(
      {
        home: '/tmp/dudu',
        lang: 'zh',
        pms: [pmWithEmptyTerminal],
        tasks: [
          {
            id: 'dudu-rev-1',
            pm: 'pm-dudu',
            title: 'Review PR',
            status: 'review',
          },
        ],
        events: [],
      },
      terms,
    );
    expect(rows[0]?.status).toBe('done');
    expect(rows[0]?.review).toBe(1);
  });

  it('keeps MobileHomeView & MobileConversationView dots synced on IMG_6542 done/idle/working transitions and refreshes remote states on wake/reconnect', async () => {
    let hcEventCb: ((payload: { method: string; params?: Record<string, unknown> | null }) => void) | null = null;
    let ledgerCb: ((ev: LedgerChangedEvent) => void) | null = null;
    let connCb: ((status: RemoteConnectionStatus) => void) | null = null;

    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'mac-gw', name: 'Studio', url: 'http://100.64.20.83:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'mac-gw');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

    vi.spyOn(tauriBridge, 'onHcEvent').mockImplementation(async (cb) => {
      hcEventCb = cb as typeof hcEventCb;
      return () => {
        hcEventCb = null;
      };
    });
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
      ledgerCb = cb;
      return () => {
        ledgerCb = null;
      };
    });
    vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockImplementation((cb) => {
      connCb = cb;
      return () => {
        connCb = null;
      };
    });

    const statePayload: PmStatePayload = {
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [
        {
          name: 'pm-dudu',
          slug: 'dudu',
          project: 'dudu',
          repo: '/Users/user/project/repos/dudu',
          pane: 'hc:t1k6',
          terminal: '',
          status: 'done',
          counts: { working: 0, waiting: 0, review: 0, proposed: 2, merged_today: 19 },
        },
      ],
      tasks: [
        { id: 'p-1', number: 441, pm: 'pm-dudu', title: 'Proposed 1', status: 'proposed' },
        { id: 'p-2', number: 442, pm: 'pm-dudu', title: 'Proposed 2', status: 'proposed' },
      ],
      events: [],
    };

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(statePayload);
    const remoteStatesSpy = vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 't1k6',
          state: 'live',
          cwd: '/Users/user/project/repos/dudu',
          argv: ['claude'],
          created_ms: Date.now() - 60_000,
          labels: {},
          status: { state: 'done', app: 'claude' },
        },
      ],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: [],
      from: 0,
      offset: 0,
      earlier: false,
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Home list dot for `pm-dudu` (`status: 'done'`) is solid green, NOT grey!
    const homeDot = container.querySelector(
      '[data-testid="mobile-project-dot-pm-dudu"]',
    ) as HTMLElement;
    expect(homeDot).toBeTruthy();
    expect(homeDot.dataset.status).toBe('done');
    expect(homeDot.style.backgroundColor).toBe('var(--m-dot-work)');

    // Open dudu conversation -> top pill dot matches solid green `done`
    const duduRow = container.querySelector(
      '[data-testid="mobile-project-card-pm-dudu"]',
    ) as HTMLButtonElement;
    await act(async () => {
      duduRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const headerDot = container.querySelector(
      '[data-testid="mobile-conv-project-dot"]',
    ) as HTMLElement;
    expect(headerDot).toBeTruthy();
    expect(headerDot.dataset.status).toBe('done');
    expect(headerDot.style.backgroundColor).toBe('var(--m-dot-work)');

    // Raw hc snapshot with string status ("idle") & missing labels normalizes cleanly -> hollow green ring
    await act(async () => {
      hcEventCb?.({
        method: 'snapshot',
        params: {
          terminals: [
            {
              address: 't1k6',
              state: 'live',
              status: 'idle',
              labels: null,
            },
          ],
        },
      });
      await Promise.resolve();
    });
    expect(headerDot.dataset.status).toBe('idle');
    expect(headerDot.style.backgroundColor).toBe('transparent');
    expect(headerDot.style.border).toContain('var(--m-dot-work)');

    // Reconnect & foreground wake both refresh remote machine states immediately
    const remoteCallsBefore = remoteStatesSpy.mock.calls.length;
    await act(async () => {
      connCb?.('connected');
      await Promise.resolve();
    });
    expect(remoteStatesSpy.mock.calls.length).toBeGreaterThan(remoteCallsBefore);

    const remoteCallsBeforeWake = remoteStatesSpy.mock.calls.length;
    await act(async () => {
      ledgerCb?.({ kind: 'other', paths: [] });
      await Promise.resolve();
    });
    expect(remoteStatesSpy.mock.calls.length).toBeGreaterThan(remoteCallsBeforeWake);
  });

  it('overlays <input type="file"> inside MobileComposer + button and blurs keyboard before opening picker when keyboard is open (IMG_6543)', async () => {
    vi.useFakeTimers();
    const vv = createMockVisualViewport(window.innerHeight);

    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'mac-1', name: 'Studio', url: 'http://100.64.20.83:7341', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'mac-1');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [
        {
          name: 'pm-dudu',
          slug: 'dudu',
          project: 'dudu',
          repo: '/Users/user/project/repos/dudu',
          pane: 'hc:t1k6',
          status: 'done',
        },
      ],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: [],
      from: 0,
      offset: 0,
      earlier: false,
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const duduRow = container.querySelector(
      '[data-testid="mobile-project-card-pm-dudu"]',
    ) as HTMLButtonElement;
    await act(async () => {
      duduRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const attachLabel = container.querySelector(
      '[data-testid="mobile-attach-btn"]',
    ) as HTMLLabelElement;
    const fileInput = container.querySelector(
      '[data-testid="mobile-file-input"]',
    ) as HTMLInputElement;
    const textarea = container.querySelector(
      '[data-testid="mobile-composer-textarea"]',
    ) as HTMLTextAreaElement;

    // 1. <input type="file"> is geometrically anchored directly inside the `+` button
    expect(attachLabel.tagName).toBe('LABEL');
    expect(attachLabel.contains(fileInput)).toBe(true);
    expect(attachLabel.style.position).toBe('relative');
    expect(fileInput.style.display).not.toBe('none');
    expect(fileInput.style.position).toBe('absolute');
    expect(fileInput.style.width).toBe('100%');
    expect(fileInput.style.height).toBe('100%');
    expect(fileInput.style.opacity).toBe('0');

    // 2. Simulate iOS soft keyboard open + textarea focused
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
      vv.height = window.innerHeight - 320;
      vv.emit('resize');
    });
    expect(document.activeElement).toBe(textarea);

    const fileClickSpy = vi.fn();
    fileInput.addEventListener('click', fileClickSpy);

    // 3. Tapping `+` while keyboard is open must NOT open picker at mid-screen coordinates immediately;
    //    it blurs the textarea to dismiss the keyboard first, then triggers file input after settle delay.
    await act(async () => {
      attachLabel.click();
    });
    expect(document.activeElement).not.toBe(textarea);
    expect(fileClickSpy).toHaveBeenCalledTimes(0);

    // Simulate keyboard finishing dismissal before timer fires
    await act(async () => {
      vv.height = window.innerHeight;
      vv.emit('resize');
      vi.advanceTimersByTime(IOS_KEYBOARD_SETTLE_DELAY_MS);
    });
    expect(fileClickSpy).toHaveBeenCalledTimes(1);
  });

  it('anchors <input type="file"> inside + buttons across MobileQuickConversationView, MobileQuickListView, and MobileHomeView quick-dispatch', async () => {
    vi.useFakeTimers();
    const vv = createMockVisualViewport(window.innerHeight);

    const quickSession: QuickSessionRecord = {
      id: 'q-attach-1',
      sourceId: 'q-attach-1',
      title: 'Quick Attach Test',
      title_source: 'prompt',
      status: 'idle',
      profile: 'neon-medium',
      kind: 'agy',
      model: 'gemini',
      effort: 'medium',
      machine: '',
      terminal: 't9',
      pane: 'hc:t9',
      cwd: '/tmp/quick/q-attach-1/work',
      turn_count: 1,
      scratch_files_count: 0,
      created_at: '2026-11-29 22:00:00',
      updated_at: '2026-11-29 22:00:00',
      last_active_ms: Date.now(),
    };

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      quick_sessions: [quickSession],
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      kind: 'agy',
      items: [],
      scratch_files_count: 0,
    });

    // 1. MobileQuickConversationView: overlaid input + keyboard blur-then-defer
    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileQuickConversationView
            quickId="q-attach-1"
            initialSession={quickSession}
            onBack={() => {}}
            onPromoted={() => {}}
            onDeleted={() => {}}
          />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const quickConvAttach = container.querySelector(
      '[data-testid="quick-conv-attach-btn"]',
    ) as HTMLLabelElement;
    const quickConvInput = container.querySelector(
      '[data-testid="quick-conv-file-input"]',
    ) as HTMLInputElement;
    const quickConvTextarea = container.querySelector(
      '[data-testid="quick-conv-input"]',
    ) as HTMLTextAreaElement;

    expect(quickConvAttach.tagName).toBe('LABEL');
    expect(quickConvAttach.contains(quickConvInput)).toBe(true);
    expect(quickConvInput.style.position).toBe('absolute');
    expect(quickConvInput.style.display).not.toBe('none');

    await act(async () => {
      quickConvTextarea.focus();
      vv.height = window.innerHeight - 300;
      vv.emit('resize');
    });

    const quickClickSpy = vi.fn();
    quickConvInput.addEventListener('click', quickClickSpy);
    await act(async () => {
      quickConvAttach.click();
    });
    expect(document.activeElement).not.toBe(quickConvTextarea);
    expect(quickClickSpy).toHaveBeenCalledTimes(0);

    await act(async () => {
      vv.height = window.innerHeight;
      vv.emit('resize');
      vi.advanceTimersByTime(IOS_KEYBOARD_SETTLE_DELAY_MS);
    });
    expect(quickClickSpy).toHaveBeenCalledTimes(1);

    // 2. MobileQuickListView: overlaid input inside `+`
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileQuickListView
            activeHost={{ id: 'mac-1', name: 'Studio', url: 'http://127.0.0.1:7341', online: true }}
            onBack={() => {}}
            onSelectQuick={() => {}}
          />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    const quickListAttach = container.querySelector(
      '[data-testid="quick-list-attach-btn"]',
    ) as HTMLLabelElement;
    const quickListInput = container.querySelector(
      '[data-testid="quick-list-file-input"]',
    ) as HTMLInputElement;
    expect(quickListAttach.tagName).toBe('LABEL');
    expect(quickListAttach.contains(quickListInput)).toBe(true);
    expect(quickListInput.style.position).toBe('absolute');
    expect(quickListInput.style.display).not.toBe('none');

    // 3. MobileHomeView Quick-Dispatch sheet: overlaid input inside `+`
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileHomeView
            hosts={[{ id: 'mac-1', name: 'Studio', url: 'http://127.0.0.1:7341', online: true }]}
            activeHost={{ id: 'mac-1', name: 'Studio', url: 'http://127.0.0.1:7341', online: true }}
            connectionStatus="connected"
            onOpenHostSwitcher={() => {}}
            onSelectProject={() => {}}
            onJumpToTriageQuestion={() => {}}
          />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    const quickPill = container.querySelector(
      '[data-testid="inbox-quick-composer-pill"]',
    ) as HTMLButtonElement;
    await act(async () => {
      quickPill.click();
    });
    const dispatchAttach = container.querySelector(
      '[data-testid="quick-dispatch-attach-btn"]',
    ) as HTMLLabelElement;
    const dispatchInput = container.querySelector(
      '[data-testid="quick-dispatch-file-input"]',
    ) as HTMLInputElement;
    expect(dispatchAttach.tagName).toBe('LABEL');
    expect(dispatchAttach.contains(dispatchInput)).toBe(true);
    expect(dispatchInput.style.position).toBe('absolute');
    expect(dispatchInput.style.display).not.toBe('none');
  });

  it('shrinks composer & sheet bottom safe-area gap to 8px when iOS WKWebView scrolls visualViewport.offsetTop > 0 and syncs native theme chrome', async () => {
    const vv = createMockVisualViewport(window.innerHeight);
    const postNativeUi = vi.fn();
    (
      window as unknown as {
        webkit?: { messageHandlers?: { duduNativeUi?: { postMessage: (msg: unknown) => void } } };
      }
    ).webkit = {
      messageHandlers: {
        duduNativeUi: { postMessage: postNativeUi },
      },
    };

    // 1. Unit check: readMobileKeyboardMetrics handles both scrolled (offsetTop > 0) and unscrolled viewports
    expect(readMobileKeyboardMetrics()).toEqual({
      isOpen: false,
      keyboardHeight: 0,
      bottomOffset: 0,
      fixedBottomInset: 0,
      viewportTop: 0,
    });

    vv.height = window.innerHeight - 360;
    vv.offsetTop = 360; // Real iOS WKWebView auto-scrolled viewport upward by full keyboard height
    expect(readMobileKeyboardMetrics()).toEqual({
      isOpen: true,
      keyboardHeight: 360,
      bottomOffset: 0,
      fixedBottomInset: 360,
      viewportTop: 360,
    });

    vv.offsetTop = 0; // Unscrolled viewport
    expect(readMobileKeyboardMetrics()).toEqual({
      isOpen: true,
      keyboardHeight: 360,
      bottomOffset: 360,
      fixedBottomInset: 360,
      viewportTop: 0,
    });

    vv.height = window.innerHeight;
    vv.offsetTop = 0;

    // 2. MobileShell + MobileComposer: collapses safe-area padding to 8px even when vv.offsetTop > 0
    const project: PmRecord = {
      name: 'pm-project-a',
      label: 'project-a',
      repo: '/work/project-a',
      pane: 'hc:t1',
      status: 'done',
      counts: { working: 0, review: 0, waiting: 0, queued: 0, done: 2 },
    };
    const statePayload: PmStatePayload = {
      home: '/ledger',
      lang: 'zh',
      pms: [project],
      tasks: [],
      quick_sessions: [],
      events: [],
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(statePayload);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 't1',
          state: 'live',
          status: { state: 'done' },
          labels: {},
          argv: [],
          cwd: '/work/project-a',
          created_ms: Date.now() - 10_000,
        },
      ],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      pm: 'pm-project-a',
      items: [],
      total: 0,
      has_more: false,
    });
    vi.spyOn(tauriBridge, 'pmTokens').mockResolvedValue({ projects: {} });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});

    const ext = tauriBridge as unknown as ExtendedMobileBridge;
    ext.listRemoteHosts = vi
      .fn()
      .mockResolvedValue([{ id: 'host-a', name: 'host-a', url: 'https://host-a.example', online: true }]);
    ext.getActiveHostId = vi.fn().mockResolvedValue('host-a');
    ext.getConnectionStatus = vi.fn().mockReturnValue('connected');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // MobileShell synced native theme to iOS WKWebView messageHandler
    expect(postNativeUi).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'setTheme',
        dark: expect.any(Boolean),
      }),
    );

    const rowBtn = container.querySelector(
      '[data-testid="mobile-project-card-pm-project-a"]',
    ) as HTMLButtonElement;
    await act(async () => {
      rowBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const convViewEl = container.querySelector('[data-testid="mobile-conversation-view"]') as HTMLDivElement;
    const composerEl = container.querySelector('[data-testid="mobile-composer"]') as HTMLDivElement;
    expect(composerEl.getAttribute('data-keyboard-open')).toBe('false');
    expect(composerEl.style.padding).toContain('env(safe-area-inset-bottom)');

    // Simulate real iOS WKWebView keyboard open with a fully panned visual viewport
    await act(async () => {
      vv.height = window.innerHeight - 360;
      vv.offsetTop = 360;
      vv.emit('resize');
      vv.emit('scroll');
    });
    expect(composerEl.getAttribute('data-keyboard-open')).toBe('true');
    expect(composerEl.style.padding).toBe('6px 14px 8px');
    expect(composerEl.style.marginBottom).toBe('0px');
    expect(convViewEl.style.marginTop).toBe('360px');
    expect(convViewEl.style.marginBottom).toBe('0px');

    // Keyboard closes -> restores safe-area-inset-bottom and clears viewport margins
    await act(async () => {
      vv.height = window.innerHeight;
      vv.offsetTop = 0;
      vv.emit('resize');
    });
    expect(composerEl.getAttribute('data-keyboard-open')).toBe('false');
    expect(composerEl.style.padding).toContain('env(safe-area-inset-bottom)');
    expect(convViewEl.style.marginTop).toBe('0px');
    expect(convViewEl.style.marginBottom).toBe('0px');

    // 3. MobileQuickConversationView & MobileNewProjectSheet collapse bottom gap to 8px when scrolled keyboard opens
    const quickSession: QuickSessionRecord = {
      id: 'q-kb-1',
      title: 'Quick KB',
      title_source: 'user',
      status: 'idle',
      profile: 'neon-medium',
      kind: 'agy',
      model: 'gemini',
      effort: 'medium',
      machine: '',
      terminal: 't9',
      pane: 'hc:t9',
      cwd: '/tmp/quick/q-kb-1/work',
      turn_count: 1,
      scratch_files_count: 0,
      created_at: '2026-11-29 22:00:00',
      updated_at: '2026-11-29 22:00:00',
      last_active_ms: Date.now(),
    };
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      kind: 'agy',
      items: [],
      scratch_files_count: 0,
    });

    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileQuickConversationView
            quickId="q-kb-1"
            initialSession={quickSession}
            onBack={() => {}}
            onPromoted={() => {}}
            onDeleted={() => {}}
          />
        </AppProvider>,
      );
    });
    const quickComposer = container.querySelector('[data-testid="quick-conv-composer"]') as HTMLDivElement;
    expect(quickComposer.style.marginBottom).toContain('env(safe-area-inset-bottom)');

    await act(async () => {
      vv.height = window.innerHeight - 360;
      vv.offsetTop = 360;
      vv.emit('resize');
    });
    expect(quickComposer.getAttribute('data-keyboard-open')).toBe('true');
    expect(quickComposer.style.marginBottom).toBe('8px');
    expect(quickComposer.parentElement?.style.marginTop).toBe('360px');

    // MobileNewProjectSheet sticky CTA footer collapses bottom padding to 8px too
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileNewProjectSheet
            open
            activeHost={{ id: 'host-a', name: 'host-a', url: 'https://host-a.example', online: true }}
            connectionStatus="connected"
            onClose={() => {}}
            onCreated={() => {}}
          />
        </AppProvider>,
      );
    });
    const newProjFooter = container.querySelector(
      '[data-testid="mobile-new-project-footer"]',
    ) as HTMLDivElement;
    expect(newProjFooter.getAttribute('data-keyboard-open')).toBe('true');
    expect(newProjFooter.style.padding).toBe('10px 18px 8px');
    const overlay = container.querySelector<HTMLElement>('[data-testid="mobile-new-project-sheet"]')!;
    expect(overlay.style.top).toBe('360px');
    expect(overlay.style.bottom).toBe('0px');

    await act(async () => {
      vv.height = window.innerHeight;
      vv.offsetTop = 0;
      vv.emit('resize');
    });
    expect(newProjFooter.getAttribute('data-keyboard-open')).toBe('false');
    expect(newProjFooter.style.padding).toContain('env(safe-area-inset-bottom)');
  });

  it('P0-1: MobileConversationView transitions from pm === null to valid pm without throwing React Error #310', async () => {
    let resolveState!: (payload: PmStatePayload) => void;
    const deferredState = new Promise<PmStatePayload>((resolve) => {
      resolveState = resolve;
    });

    vi.spyOn(tauriBridge, 'pmState').mockReturnValue(deferredState);
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: [],
      from: 0,
      earlier: false,
    });
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});

    let caughtError: Error | null = null;
    class TestErrorBoundary extends React.Component<
      { children: React.ReactNode },
      { hasError: boolean }
    > {
      constructor(props: { children: React.ReactNode }) {
        super(props);
        this.state = { hasError: false };
      }
      static getDerivedStateFromError() {
        return { hasError: true };
      }
      componentDidCatch(error: Error) {
        caughtError = error;
      }
      render() {
        if (this.state.hasError) return <div data-testid="error-boundary-hit">crashed</div>;
        return this.props.children;
      }
    }

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <TestErrorBoundary>
          <AppProvider>
            <MobileConversationView onBackToProjects={() => {}} />
          </AppProvider>
        </TestErrorBoundary>,
      );
    });

    // Initial render before state arrives: activePm is null -> fallback branch renders cleanly
    expect(caughtError).toBeNull();
    expect(container.querySelector('[data-testid="error-boundary-hit"]')).toBeNull();
    expect(container.querySelector('[data-testid="conversation-loading"]')).toBeTruthy();

    // Now state resolves with a valid PM -> transitions pm === null to valid pm on the same mounted instance
    const validPm: PmRecord = {
      name: 'pm-alpha',
      slug: 'alpha',
      display_name: 'Alpha Studio',
      repo: '/Users/test/repos/alpha',
      folders: [{ path: '/Users/test/repos/alpha', alias: 'alpha' }],
      terminal: 't1',
      status: 'idle',
    };

    await act(async () => {
      resolveState({
        home: '/Users/test/.dudu',
        lang: 'en',
        pms: [validPm],
        tasks: [],
        events: [],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(caughtError).toBeNull();
    expect(container.querySelector('[data-testid="error-boundary-hit"]')).toBeNull();
    expect(container.textContent).toContain('Alpha Studio');
  });

  it('iOS focus/keyboard regression: focusing MobileComposer textarea with visualViewport resize, selectionchange, and negative rubber-band offsetTop never throws or pushes content off-screen', async () => {
    const vv = createMockVisualViewport(window.innerHeight);

    const project: PmRecord = {
      name: 'pm-project-a',
      slug: 'project-a',
      display_name: 'project-a',
      repo: '/work/project-a',
      pane: 'hc:t1',
      status: 'done',
      counts: { working: 0, review: 0, waiting: 0, queued: 0, done: 1 },
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/ledger',
      lang: 'zh',
      pms: [project],
      tasks: [],
      quick_sessions: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: [
        {
          seq: 1,
          type: 'user',
          pm: 'pm-project-a',
          text: '检查 iOS 输入框聚焦白屏',
          at: '2026-11-30 18:45:00',
        },
        {
          seq: 2,
          type: 'pm',
          pm: 'pm-project-a',
          text: '已收到，正在排查。',
          at: '2026-11-30 18:45:05',
        },
      ],
      from: 0,
      earlier: false,
    });
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});

    let caughtError: Error | null = null;
    class FocusErrorBoundary extends React.Component<
      { children: React.ReactNode },
      { hasError: boolean }
    > {
      constructor(props: { children: React.ReactNode }) {
        super(props);
        this.state = { hasError: false };
      }
      static getDerivedStateFromError() {
        return { hasError: true };
      }
      componentDidCatch(error: Error) {
        caughtError = error;
      }
      render() {
        if (this.state.hasError) return <div data-testid="focus-error-boundary">crashed</div>;
        return this.props.children;
      }
    }

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <FocusErrorBoundary>
          <AppProvider>
            <MobileConversationView onBackToProjects={() => {}} />
          </AppProvider>
        </FocusErrorBoundary>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const textarea = container.querySelector(
      '[data-testid="mobile-composer-textarea"]',
    ) as HTMLTextAreaElement;
    const composer = container.querySelector('[data-testid="mobile-composer"]') as HTMLDivElement;
    expect(textarea).toBeTruthy();
    expect(composer).toBeTruthy();

    // 1. Focus textarea + selectionchange + keyboard opens (unscrolled)
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      textarea.dispatchEvent(new Event('select', { bubbles: true }));
      document.dispatchEvent(new Event('selectionchange'));
      vv.height = window.innerHeight - 336;
      vv.offsetTop = 0;
      vv.emit('resize');
    });

    const convView = container.querySelector('[data-testid="mobile-conversation-view"]') as HTMLDivElement;
    expect(caughtError).toBeNull();
    expect(container.querySelector('[data-testid="focus-error-boundary"]')).toBeNull();
    expect(composer.getAttribute('data-keyboard-open')).toBe('true');
    expect(composer.style.marginBottom).toBe('0px');
    expect(convView.style.marginTop).toBe('0px');
    expect(convView.style.marginBottom).toBe('336px');
    expect(container.querySelector('[data-testid="mobile-conversation-header"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mobile-conversation-scroll"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mobile-trigger-at"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mobile-trigger-hash"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="mobile-trigger-slash"]')).toBeTruthy();

    // 2. Negative rubber-band overscroll (`vv.offsetTop < 0`) must NOT inflate bottomOffset beyond keyboard inset
    await act(async () => {
      vv.offsetTop = -48;
      vv.emit('scroll');
    });
    expect(readMobileKeyboardMetrics()).toEqual({
      isOpen: true,
      keyboardHeight: 336,
      bottomOffset: 336,
      fixedBottomInset: 336,
      viewportTop: 0,
    });
    expect(convView.style.marginTop).toBe('0px');
    expect(convView.style.marginBottom).toBe('336px');
    expect(composer.style.marginBottom).toBe('0px');

    // 3. Full WKWebView pan (`offsetTop = 336`) shifts conversation top to `336px` and bottom to `0px` (zero double-offset).
    await act(async () => {
      vv.offsetTop = 336;
      vv.emit('scroll');
    });
    expect(convView.style.marginTop).toBe('336px');
    expect(convView.style.marginBottom).toBe('0px');
    expect(composer.style.marginBottom).toBe('0px');

    // 4. Blur + keyboard closes cleanly
    await act(async () => {
      textarea.blur();
      textarea.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      vv.height = window.innerHeight;
      vv.offsetTop = 0;
      vv.emit('resize');
    });
    expect(caughtError).toBeNull();
    expect(composer.getAttribute('data-keyboard-open')).toBe('false');
    expect(composer.style.marginBottom).toBe('0px');
    expect(convView.style.marginTop).toBe('0px');
    expect(convView.style.marginBottom).toBe('0px');
  });

  it('iOS native main.mm guards against painting UIKit keyboard overlay windows opaque and avoids unsafe WKContentView isa-swizzling', () => {
    const mainMmPath = path.resolve(
      process.cwd(),
      'src-tauri/gen/apple/Sources/dudu-app/main.mm',
    );
    const source = fs.readFileSync(mainMmPath, 'utf8');

    // Must filter out UIKit system overlay windows (UITextEffectsWindow / UIRemoteKeyboardWindow)
    expect(source).toContain('duduIsAppContentWindow');
    expect(source).toContain('UIWindowLevelNormal');
    expect(source).toContain('UITextEffects');
    expect(source).toContain('UIRemoteKeyboard');
    expect(source).toContain('UIInputWindow');

    // Must NOT blindly iterate scene windows to paint them or hook UIKeyboardWillShowNotification
    expect(source).not.toContain('UIKeyboardWillShowNotification');
    expect(source).not.toContain('object_setClass');
    expect(source).not.toContain('objc_allocateClassPair');
    expect(source).not.toContain('reloadInputViews');
    expect(source).toContain('class_replaceMethod');
    expect(source).toContain('dismissKeyboard');
    expect(source).toContain('endEditing:YES');
  });

  it('commits & suppresses Chinese IME focus-bounce on + attach tap without losing uncommitted pinyin (IMG_6612)', async () => {
    vi.useFakeTimers();
    const vv = createMockVisualViewport(window.innerHeight);
    const postNativeUi = vi.fn();
    (
      window as unknown as {
        webkit?: { messageHandlers?: { duduNativeUi?: { postMessage: (msg: unknown) => void } } };
      }
    ).webkit = {
      messageHandlers: {
        duduNativeUi: { postMessage: postNativeUi },
      },
    };
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

    const mockBridge = tauriBridge as unknown as ExtendedMobileBridge;
    mockBridge.listRemoteHosts = vi.fn(async () => [
      { id: 'host-a', name: 'host-a', url: 'https://host-a.example', online: true },
    ]);
    mockBridge.getActiveHostId = vi.fn(async () => 'host-a');
    mockBridge.getConnectionStatus = vi.fn(async () => 'connected');

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/workspace/.dudu',
      lang: 'zh',
      pms: [
        {
          name: 'pm-project-a',
          slug: 'project-a',
          project: 'project-a',
          repo: '/workspace/repos/project-a',
          pane: 'hc:t1a1',
          status: 'done',
        },
      ],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: [],
      from: 0,
      offset: 0,
      earlier: false,
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const projectRow = container.querySelector(
      '[data-testid="mobile-project-card-pm-project-a"]',
    ) as HTMLButtonElement;
    await act(async () => {
      projectRow.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const attachLabel = container.querySelector(
      '[data-testid="mobile-attach-btn"]',
    ) as HTMLLabelElement;
    const fileInput = container.querySelector(
      '[data-testid="mobile-file-input"]',
    ) as HTMLInputElement;
    const textarea = container.querySelector(
      '[data-testid="mobile-composer-textarea"]',
    ) as HTMLTextAreaElement;

    // 1. Focus textarea, open soft keyboard, and start Chinese IME composition with uncommitted pinyin
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
      vv.height = window.innerHeight - 346;
      vv.offsetTop = 346;
      vv.emit('resize');
      textarea.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(textarea, 'wo');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe('wo');

    const fileClickSpy = vi.fn();
    fileInput.addEventListener('click', fileClickSpy);
    postNativeUi.mockClear();

    // 2. Tap '+' during uncommitted Chinese IME composition:
    //    must defer file picker, blur textarea, and notify native iOS `[webView endEditing:YES]`
    await act(async () => {
      attachLabel.click();
    });
    expect(fileClickSpy).toHaveBeenCalledTimes(0);
    expect(document.activeElement).not.toBe(textarea);
    expect(postNativeUi).toHaveBeenCalledWith({ action: 'dismissKeyboard' });

    // 3. Simulate WebKit's async IME commit round-trip bouncing focus back to `<textarea>`
    //    during the settle window: guard must immediately re-blur while keeping `"wo"` intact!
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      textarea.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    expect(document.activeElement).not.toBe(textarea);
    expect(textarea.value).toBe('wo');

    // 4. Keyboard settles to full height (with a simulated residual scrollY) and single timer fires
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 12 });
    await act(async () => {
      vv.height = window.innerHeight;
      vv.offsetTop = 0;
      vv.emit('resize');
      vi.advanceTimersByTime(IOS_KEYBOARD_SETTLE_DELAY_MS);
    });
    expect(fileClickSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
    expect(textarea.value).toBe('wo');

    // 5. After picker opens, focus-bounce guard is cleaned up so user can refocus & keep typing
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(document.activeElement).toBe(textarea);

    // 6. Floating/hardware keyboard IME composition (visualViewport NOT shrunk) still defers cleanly
    fileClickSpy.mockClear();
    postNativeUi.mockClear();
    await act(async () => {
      textarea.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      attachLabel.click();
    });
    expect(fileClickSpy).toHaveBeenCalledTimes(0);
    expect(document.activeElement).not.toBe(textarea);
    expect(postNativeUi).toHaveBeenCalledWith({ action: 'dismissKeyboard' });

    await act(async () => {
      textarea.dispatchEvent(new Event('compositionend', { bubbles: true }));
      vi.advanceTimersByTime(IOS_KEYBOARD_SETTLE_DELAY_MS);
    });
    expect(fileClickSpy).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe('wo');
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 });
  });
});
