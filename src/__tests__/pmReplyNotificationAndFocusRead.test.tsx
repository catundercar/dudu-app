// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProvider, useApp } from '../state/AppContext';
import tauriBridge from '../bridge/tauri';
import { setActiveHostId } from '../bridge/remote';
import { PM_UNREAD_STORAGE_KEY } from '../domain/pmUnread';
import type { LedgerEvent, PmStatePayload } from '../bridge/types';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => undefined),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15';

// Fixed, increasing timestamps: ordering never depends on the wall clock.
const T1 = '2026-12-01T08:00:00Z';
const T2 = '2026-12-01T08:05:00Z';
const T3 = '2026-12-01T08:10:00Z';

function reply(pm: string, seq: number, at: string, text: string): LedgerEvent {
  return { type: 'pm', pm, seq, at, text } as LedgerEvent;
}

function pmRecord(name: string, slug: string, terminal: string) {
  return {
    name,
    slug,
    project: slug,
    sourceName: name,
    repo: `/tmp/${slug}`,
    folders: [{ path: `/tmp/${slug}`, alias: slug }],
    terminal,
    agent: 'claude',
    model: 'claude-sonnet-4',
    status: 'idle',
  };
}

function localState(events: LedgerEvent[]): PmStatePayload {
  return {
    home: '/tmp/.dudu',
    lang: 'zh',
    pms: [pmRecord('pm-alpha', 'alpha', 't1'), pmRecord('pm-beta', 'beta', 't2')],
    tasks: [],
    quick_sessions: [],
    events,
    counts: { projects: 2, active: 2, waiting: 0, running: 0, review: 0, blocked: 0 },
  } as PmStatePayload;
}

function remoteState(events: LedgerEvent[]): PmStatePayload {
  return {
    home: '/remote/.dudu',
    lang: 'zh',
    pms: [pmRecord('pm-gamma', 'gamma', 'rt1')],
    tasks: [],
    quick_sessions: [],
    events,
    counts: { projects: 1, active: 1, waiting: 0, running: 0, review: 0, blocked: 0 },
  } as PmStatePayload;
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

interface Fixture {
  local: PmStatePayload;
  remote: Record<string, PmStatePayload>;
}

function installBridge(fx: Fixture) {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
    platform: 'macos',
    homeDir: '/tmp',
    ledgerHome: '/tmp/.dudu',
    hcAvailable: true,
    hcPath: '/usr/local/bin/hc',
    hcVersion: '0.1.0',
    pythonPath: '/usr/bin/python3',
    pmlibAvailable: true,
    pmlibVersion: '0.1.0',
    gitAvailable: true,
  });
  vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => fx.local);
  vi.spyOn(tauriBridge, 'pmRemoteStates').mockImplementation(async () => fx.remote);
  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
    terminals: [],
    machines: [
      {
        name: 'mac-studio',
        state: 'connected',
        host: 'mac-studio',
        target: 'mac-studio',
        id: 'm-1',
        version: '0.4.0',
      },
    ],
    hidden_finished: 0,
  });
  vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
    agents: {},
    bundled: null,
    summary: { detected: [], installed: [], ready: [], outdated: [] },
  });
  vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
    events: [],
    docs: [],
    memories: [],
  });
  vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
  vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
  vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
  vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();
  return vi.spyOn(tauriBridge, 'sendNotification').mockResolvedValue();
}

describe('PM reply desktop notification and focus-aware auto read', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const origUa = navigator.userAgent;
  let ctx: ReturnType<typeof useApp> | null = null;

  function Harness() {
    ctx = useApp();
    return null;
  }

  async function mount() {
    await act(async () => {
      root!.render(React.createElement(AppProvider, null, React.createElement(Harness)));
    });
    await flushMicrotasks();
  }

  async function refresh() {
    await act(async () => {
      await ctx?.refreshAll();
      await ctx?.refreshRemote();
    });
    await flushMicrotasks();
  }

  function setUa(ua: string) {
    Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    setUa(DESKTOP_UA);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    ctx = null;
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
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    setActiveHostId('local');
    setUa(origUa);
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('notifies once for a new local or remote PM reply while unfocused, never for history', async () => {
    localStorage.clear();
    const fx: Fixture = {
      local: localState([reply('pm-beta', 1, T1, 'old reply')]),
      remote: { 'mac-studio': remoteState([reply('pm-gamma', 1, T1, 'old remote reply')]) },
    };
    const notify = installBridge(fx);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);

    await mount();
    expect(ctx?.activePm?.name).toBe('pm-alpha');
    // Historical replies present at launch must not fire.
    expect(notify).not.toHaveBeenCalled();

    fx.local = localState([
      reply('pm-beta', 1, T1, 'old reply'),
      reply('pm-beta', 2, T2, 'beta finished the build'),
    ]);
    await refresh();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('beta · PM', 'beta finished the build', {
      project: 'pm-beta',
    });

    // Same reply observed again: deduplicated.
    await refresh();
    expect(notify).toHaveBeenCalledTimes(1);

    fx.remote = {
      'mac-studio': remoteState([
        reply('pm-gamma', 1, T1, 'old remote reply'),
        reply('pm-gamma', 2, T3, 'remote task is ready'),
      ]),
    };
    await refresh();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith('gamma · PM', 'remote task is ready', {
      project: 'mac-studio/pm-gamma',
    });
  });

  it('does not notify while the window has focus', async () => {
    localStorage.clear();
    const fx: Fixture = { local: localState([]), remote: {} };
    const notify = installBridge(fx);
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);

    await mount();
    fx.local = localState([reply('pm-beta', 1, T2, 'seen in app')]);
    await refresh();
    expect(notify).not.toHaveBeenCalled();
    expect(ctx?.unreadPmProjects['pm-beta']).toBe(true);
  });

  it('does not notify on cold start for replies that arrived while the app was closed', async () => {
    localStorage.clear();
    // A read cursor from an earlier session, older than the replies now in the ledger.
    localStorage.setItem(
      PM_UNREAD_STORAGE_KEY,
      JSON.stringify({ 'local::pm-beta': { eventSeq: 1, eventAtMs: Date.parse(T1), updatedAt: 1 } }),
    );
    const fx: Fixture = {
      local: localState([
        reply('pm-beta', 1, T1, 'read earlier'),
        reply('pm-beta', 2, T2, 'arrived while closed'),
      ]),
      remote: {},
    };
    const notify = installBridge(fx);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);

    await mount();
    await refresh();
    expect(notify).not.toHaveBeenCalled();
    // The unread dot still shows it.
    expect(ctx?.unreadPmProjects['pm-beta']).toBe(true);
  });

  it('keeps a reply unread while the desktop window is visible but unfocused, and clears it on refocus', async () => {
    localStorage.clear();
    const fx: Fixture = { local: localState([]), remote: {} };
    installBridge(fx);
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    expect(document.visibilityState).not.toBe('hidden');

    await mount();
    expect(ctx?.activePm?.name).toBe('pm-alpha');
    expect(ctx?.activePage).toBe('project');

    fx.local = localState([reply('pm-alpha', 1, T2, 'reply on the open project')]);
    await refresh();
    // Covered by another app: the reply must stay unread.
    expect(ctx?.unreadPmProjects['pm-alpha']).toBe(true);

    hasFocus.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flushMicrotasks();
    expect(ctx?.unreadPmProjects['pm-alpha']).toBeUndefined();
    const stored = JSON.parse(localStorage.getItem(PM_UNREAD_STORAGE_KEY) ?? '{}');
    expect(stored['local::pm-alpha']?.eventSeq).toBe(1);
  });

  it('keeps visibility-based auto read on mobile', async () => {
    localStorage.clear();
    setUa(IPHONE_UA);
    const fx: Fixture = { local: localState([]), remote: {} };
    installBridge(fx);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);

    await mount();
    const openKey = ctx?.activePm?.name;
    expect(openKey).toBeTruthy();
    expect(ctx?.activePage).toBe('project');

    fx.local = localState([reply(openKey!, 1, T2, 'mobile reply')]);
    await refresh();
    expect(ctx?.unreadPmProjects[openKey!]).toBeUndefined();
  });
});
