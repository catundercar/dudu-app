import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { PmRecord, QuickSessionRecord } from '../../../bridge/types';
import { AppProvider } from '../../../state/AppContext';
import {
  MobileConversationView,
  MobileQuickConversationView,
  MobileShell,
  mobileHostAdapter,
  readMobileKeyboardMetrics,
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

describe('iOS WKWebView keyboard double-offset & message action row regressions', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  const project: PmRecord = {
    name: 'pm-project-a',
    slug: 'project-a',
    display_name: 'project-a',
    repo: '/work/project-a',
    terminal: 't1',
    pane: 'hc:t1',
    status: 'idle',
  };

  const quickSession: QuickSessionRecord = {
    id: 'q-a',
    sourceId: 'q-a',
    title: 'Quick A',
    title_source: 'user',
    status: 'idle',
    profile: 'standard',
    kind: 'agy',
    model: 'model-a',
    effort: 'medium',
    machine: '',
    terminal: 't2',
    pane: 'hc:t2',
    cwd: '/work/quick/q-a',
    turn_count: 1,
    scratch_files_count: 0,
    created_at: '2026-12-03 04:40:00',
    updated_at: '2026-12-03 04:45:00',
    last_active_ms: 1700000000000,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/work/.dudu',
      lang: 'en',
      pms: [project],
      tasks: [],
      quick_sessions: [quickSession],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      events: [
        { seq: 1, type: 'user', pm: 'pm-project-a', text: 'Check keyboard', at: '2026-12-03 04:50:00' },
        { seq: 2, type: 'pm', pm: 'pm-project-a', text: 'Verified reply body.', at: '2026-12-03 04:51:00' },
      ],
      from: 0,
      offset: 0,
      earlier: false,
    });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      kind: 'agy',
      items: [],
      scratch_files_count: 0,
    });
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(mobileHostAdapter, 'listRemoteHosts').mockResolvedValue([
      { id: 'host-a', name: 'host-a', url: 'https://host-a.example', online: true },
    ]);
    vi.spyOn(mobileHostAdapter, 'getActiveHostId').mockResolvedValue('host-a');
    vi.spyOn(mobileHostAdapter, 'getConnectionStatus').mockResolvedValue('connected');
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('computes exact visible-viewport complement across real iOS WKWebView pan, IME height switch, and dismiss', () => {
    const vv = installMockViewport(956);

    // 1. Real iOS WKWebView full pan (Chinese keyboard + candidate bar = 346px):
    // WebKit reports scrollY === offsetTop === pageTop === 346 while clientHeight stays 956 and innerHeight/vv.height = 610.
    vi.stubGlobal('innerHeight', 610);
    vi.stubGlobal('scrollY', 346);
    vv.height = 610;
    vv.offsetTop = 346;
    vv.pageTop = 346;
    expect(readMobileKeyboardMetrics(956)).toEqual({
      isOpen: true,
      keyboardHeight: 346,
      fixedBottomInset: 346,
      viewportTop: 346,
      bottomOffset: 0,
    });

    // 2. IME switch to English keyboard (291px) where WebKit keeps partial pan = 291px
    vi.stubGlobal('innerHeight', 665);
    vi.stubGlobal('scrollY', 291);
    vv.height = 665;
    vv.offsetTop = 291;
    vv.pageTop = 291;
    expect(readMobileKeyboardMetrics(956)).toEqual({
      isOpen: true,
      keyboardHeight: 291,
      fixedBottomInset: 291,
      viewportTop: 291,
      bottomOffset: 0,
    });

    // 3. Candidate bar pops up (+55px -> vv.height = 610) before WebKit pans past 291px:
    // bottomOffset absorbs the exact 55px difference so composer stays flush above the candidate bar.
    vv.height = 610;
    expect(readMobileKeyboardMetrics(956)).toEqual({
      isOpen: true,
      keyboardHeight: 346,
      fixedBottomInset: 346,
      viewportTop: 291,
      bottomOffset: 55,
    });

    // 4. Keyboard dismissed
    vi.stubGlobal('innerHeight', 956);
    vi.stubGlobal('scrollY', 0);
    vv.height = 956;
    vv.offsetTop = 0;
    vv.pageTop = 0;
    expect(readMobileKeyboardMetrics(956)).toEqual({
      isOpen: false,
      keyboardHeight: 0,
      fixedBottomInset: 0,
      viewportTop: 0,
      bottomOffset: 0,
    });
  });

  it('prevents double-offset in MobileConversationView and resets stale window.scrollY on keyboard dismissal', async () => {
    const vv = installMockViewport(956);
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileConversationView onBackToProjects={() => {}} />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const convView = container.querySelector('[data-testid="mobile-conversation-view"]') as HTMLDivElement;
    const composer = container.querySelector('[data-testid="mobile-composer"]') as HTMLDivElement;
    const scrollEl = container.querySelector('[data-testid="mobile-conversation-scroll"]') as HTMLDivElement;
    Object.defineProperties(scrollEl, {
      clientHeight: { configurable: true, value: 450 },
      scrollHeight: { configurable: true, value: 1400 },
    });

    // Real iOS WKWebView full pan with Chinese keyboard + candidate bar
    await act(async () => {
      vi.stubGlobal('innerHeight', 610);
      vi.stubGlobal('scrollY', 346);
      vv.height = 610;
      vv.offsetTop = 346;
      vv.pageTop = 346;
      vv.emit('resize');
      vv.emit('scroll');
    });

    // Conversation view spans exact visible viewport [346, 956]; composer applies zero extra marginBottom
    expect(convView.style.marginTop).toBe('346px');
    expect(convView.style.marginBottom).toBe('0px');
    expect(composer.style.marginBottom).toBe('0px');
    expect(composer.style.padding).toBe('6px 14px 8px');
    expect(scrollEl.scrollTop).toBe(1400);

    // Dismiss keyboard while WKWebView briefly leaves stale scrollY > 0
    await act(async () => {
      vi.stubGlobal('innerHeight', 956);
      vv.height = 956;
      vv.offsetTop = 0;
      vv.pageTop = 0;
      vv.emit('resize');
    });

    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
    expect(convView.style.marginTop).toBe('0px');
    expect(convView.style.marginBottom).toBe('0px');
    expect(composer.style.padding).toContain('env(safe-area-inset-bottom)');
  });

  it('anchors MobileQuickConversationView and MobileHomeView quick-dispatch sheet without double-offset when WKWebView pans', async () => {
    const vv = installMockViewport(956);

    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileQuickConversationView
            quickId="q-a"
            initialSession={quickSession}
            onBack={() => {}}
            onPromoted={() => {}}
            onDeleted={() => {}}
          />
        </AppProvider>,
      );
    });

    await act(async () => {
      vi.stubGlobal('innerHeight', 610);
      vi.stubGlobal('scrollY', 346);
      vv.height = 610;
      vv.offsetTop = 346;
      vv.pageTop = 346;
      vv.emit('resize');
      vv.emit('scroll');
    });

    const quickView = container.querySelector('[data-testid="mobile-quick-conversation-view"]') as HTMLDivElement;
    const quickComposer = container.querySelector('[data-testid="quick-conv-composer"]') as HTMLDivElement;
    expect(quickView.style.marginTop).toBe('346px');
    expect(quickView.style.marginBottom).toBe('0px');
    expect(quickComposer.style.marginBottom).toBe('8px');

    // Quick-dispatch overlay in MobileHomeView also anchors to [viewportTop, bottomOffset]
    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const pill = container.querySelector('[data-testid="inbox-quick-composer-pill"]') as HTMLButtonElement;
    await act(async () => {
      pill.click();
    });

    const sheet = container.querySelector('[data-testid="inbox-quick-dispatch-sheet"]') as HTMLDivElement;
    expect(sheet.style.top).toBe('346px');
    expect(sheet.style.bottom).toBe('0px');
  });

  it('renders PM reply Copy and Quote buttons with compact prose-aligned action row classes instead of oversized 44x44 inline boxes', async () => {
    installMockViewport(844);

    await act(async () => {
      root?.render(
        <AppProvider>
          <MobileConversationView onBackToProjects={() => {}} />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const actionsRow = container.querySelector('[data-testid^="mobile-pm-actions-"]') as HTMLDivElement;
    const copyBtn = container.querySelector('[data-testid^="mobile-pm-copy-"]') as HTMLButtonElement;
    const quoteBtn = container.querySelector('[data-testid^="mobile-pm-quote-"]') as HTMLButtonElement;

    expect(actionsRow).toBeTruthy();
    expect(actionsRow.className).toContain('m-msg-action-row');
    expect(copyBtn.className).toContain('m-msg-action-btn');
    expect(quoteBtn.className).toContain('m-msg-action-btn');
    expect(copyBtn.style.width).toBe('');
    expect(copyBtn.style.height).toBe('');
    expect(quoteBtn.style.width).toBe('');
    expect(quoteBtn.style.height).toBe('');
  });
});
