// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { AppProvider, useApp } from '../state/AppContext';
import tauriBridge from '../bridge/tauri';
import { addOrUpdateRemoteHost, setActiveHostId } from '../bridge/remote';
import type { PmStatePayload, TrayNavigateEvent } from '../bridge/types';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => undefined),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const REPO_ROOT = path.resolve(__dirname, '..', '..');

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeState(tasks: PmStatePayload['tasks'] = []): PmStatePayload {
  return {
    home: '/tmp/.dudu',
    lang: 'zh',
    server_now_ms: Date.now(),
    pms: [
      {
        name: 'pm-alpha',
        slug: 'alpha',
        project: 'alpha',
        sourceName: 'pm-alpha',
        repo: '/tmp/alpha',
        folders: [{ path: '/tmp/alpha', alias: 'alpha' }],
        terminal: 't1',
        agent: 'claude',
        model: 'claude-sonnet-4',
        status: 'idle',
      },
      {
        name: 'pm-beta',
        slug: 'beta',
        project: 'beta',
        sourceName: 'pm-beta',
        repo: '/tmp/beta',
        folders: [{ path: '/tmp/beta', alias: 'beta' }],
        terminal: 't2',
        agent: 'claude',
        model: 'claude-sonnet-4',
        status: 'idle',
      },
    ],
    tasks,
    quick_sessions: [],
    events: [],
    counts: { projects: 2, active: 2, waiting: tasks.length, running: 0, review: 0, blocked: tasks.length },
  };
}

describe('macOS native notification migration & click navigation', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const origUa = navigator.userAgent;

  beforeEach(() => {
    vi.clearAllMocks();
    if (typeof localStorage !== 'undefined' && typeof localStorage.clear === 'function') {
      localStorage.clear();
    }
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15',
      configurable: true,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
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
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    setActiveHostId('local');
    Object.defineProperty(navigator, 'userAgent', {
      value: origUa,
      configurable: true,
    });
    vi.restoreAllMocks();
  });

  it('eliminates osascript / AppleScript display notification from Rust notification modules and uses UNUserNotificationCenter', () => {
    const trayRs = fs.readFileSync(path.join(REPO_ROOT, 'src-tauri', 'src', 'tray.rs'), 'utf8');
    const trayProd = trayRs.split('#[cfg(test)]')[0] ?? trayRs;
    expect(trayProd).not.toContain('osascript');
    expect(trayProd).not.toContain('display notification');
    expect(trayProd).toContain('crate::macos_notify::send_notification');

    const macNotifyRs = fs.readFileSync(
      path.join(REPO_ROOT, 'src-tauri', 'src', 'macos_notify.rs'),
      'utf8',
    );
    const macNotifyProd = macNotifyRs.split('#[cfg(test)]')[0] ?? macNotifyRs;
    expect(macNotifyProd).not.toContain('Command::new("osascript")');
    expect(macNotifyProd).not.toContain('display notification');
    expect(macNotifyProd).toContain('UNUserNotificationCenter');
    expect(macNotifyProd).toContain('UNUserNotificationCenterDelegate');
    expect(macNotifyProd).toContain('has_valid_app_bundle');
    expect(macNotifyProd).toContain('record_pending_navigate_if_unready');
    expect(macNotifyProd).toContain('tray://navigate');

    const libRs = fs.readFileSync(path.join(REPO_ROOT, 'src-tauri', 'src', 'lib.rs'), 'utf8');
    expect(libRs).toContain('mod macos_notify;');
    expect(libRs).toContain('NotificationManager::install');
    expect(libRs).toContain('tray::take_pending_tray_navigate');

    const cargoToml = fs.readFileSync(path.join(REPO_ROOT, 'src-tauri', 'Cargo.toml'), 'utf8');
    const macosSectionIdx = cargoToml.indexOf('[target.\'cfg(target_os = "macos")\'.dependencies]');
    const winSectionIdx = cargoToml.indexOf('[target.\'cfg(target_os = "windows")\'.dependencies]');
    const unCrateIdx = cargoToml.indexOf('objc2-user-notifications');
    expect(macosSectionIdx).toBeGreaterThan(-1);
    expect(unCrateIdx).toBeGreaterThan(macosSectionIdx);
    if (winSectionIdx > macosSectionIdx) {
      expect(unCrateIdx).toBeLessThan(winSectionIdx);
    }

    const tauriConf = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'),
    );
    expect(tauriConf.identifier).toBe('dev.dudu.app');
    const minMacVersion = String(tauriConf.bundle?.macOS?.minimumSystemVersion ?? '');
    const majorVersion = Number(minMacVersion.split('.')[0]);
    expect(majorVersion).toBeGreaterThanOrEqual(11);
  });

  it('consumes cold-launch pending notification navigation after attaching tray://navigate listener, even before pmState/pmRemoteStates finish loading', async () => {
    const invokeMock = vi.mocked(invoke);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    const callOrder: string[] = [];
    let resolveLocalState!: (payload: PmStatePayload) => void;
    let resolveRemoteStates!: (payload: Record<string, PmStatePayload>) => void;
    let latestActiveProject: string | null = null;
    let latestThreadKey: string | null = null;

    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'take_pending_tray_navigate') {
        callOrder.push('take_pending_tray_navigate');
        return {
          project: 'mac-studio/pm-gamma',
          machine: null,
          threadId: 'mac-studio/task-gamma-7',
        } satisfies TrayNavigateEvent;
      }
      return undefined;
    });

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
    vi.spyOn(tauriBridge, 'pmState').mockImplementation(
      () =>
        new Promise<PmStatePayload>((resolve) => {
          resolveLocalState = resolve;
        }),
    );
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockImplementation(
      () =>
        new Promise<Record<string, PmStatePayload>>((resolve) => {
          resolveRemoteStates = resolve;
        }),
    );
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
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockImplementation(async () => {
      callOrder.push('onTrayNavigate');
      return () => {};
    });
    vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();

    function Harness() {
      const ctx = useApp();
      latestActiveProject = ctx.activePm?.name ?? null;
      latestThreadKey = ctx.sidePanel.activeTabKey;
      return React.createElement('div', { 'data-testid': 'cold-launch-harness' }, latestActiveProject ?? '');
    }

    await act(async () => {
      root!.render(React.createElement(AppProvider, null, React.createElement(Harness)));
    });
    await flushMicrotasks();

    // Must subscribe to live tray://navigate BEFORE draining pending cold-launch target.
    expect(callOrder).toEqual(['onTrayNavigate', 'take_pending_tray_navigate']);

    // Local state finishes first while remote is still loading -> must NOT fall back to pm-alpha.
    await act(async () => {
      resolveLocalState(makeState([]));
    });
    await flushMicrotasks();
    expect(latestActiveProject).toBeNull();

    // Remote state finishes -> lands directly on the cold-launch notification project + thread.
    await act(async () => {
      resolveRemoteStates({
        'mac-studio': {
          home: '/remote/.dudu',
          lang: 'zh',
          pms: [
            {
              name: 'pm-gamma',
              slug: 'gamma',
              project: 'gamma',
              sourceName: 'pm-gamma',
              repo: '/remote/gamma',
              folders: [{ path: '/remote/gamma', alias: 'gamma' }],
              terminal: 'rt1',
              agent: 'claude',
              model: 'claude-sonnet-4',
              status: 'idle',
            },
          ],
          tasks: [
            {
              id: 'task-gamma-7',
              title: '远程构建等待确认',
              pm: 'pm-gamma',
              status: 'blocked',
              answered: false,
            } as PmStatePayload['tasks'][number],
          ],
          quick_sessions: [],
          events: [],
          counts: { projects: 1, active: 1, waiting: 1, running: 0, review: 0, blocked: 1 },
        },
      });
    });
    await flushMicrotasks();

    expect(latestActiveProject).toBe('mac-studio/pm-gamma');
    expect(latestThreadKey).toBe('thread:mac-studio/task-gamma-7');
  });

  it('skips take_pending_tray_navigate IPC on mobile/iOS and remote mode while invoking on local desktop', async () => {
    const invokeMock = vi.mocked(invoke);
    invokeMock.mockResolvedValue(null);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    // iOS / mobile skips desktop-only pending navigation IPC
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
      configurable: true,
    });
    expect(await tauriBridge.takePendingTrayNavigate()).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();

    // Desktop remote mode skips desktop-only pending navigation IPC
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15',
      configurable: true,
    });
    addOrUpdateRemoteHost({
      id: 'remote-mac',
      name: 'Mac Studio',
      baseUrl: 'http://100.64.0.10:7341',
      token: 'tok-1',
      pairedAt: '2026-11-30T00:00:00Z',
    });
    setActiveHostId('remote-mac');
    expect(await tauriBridge.takePendingTrayNavigate()).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();

    // Desktop local mode invokes take_pending_tray_navigate
    setActiveHostId('local');
    await tauriBridge.takePendingTrayNavigate();
    expect(invokeMock).toHaveBeenCalledWith('take_pending_tray_navigate');
  });

  it('forwards notification payload via send_notification IPC and jumps to project + thread on tray://navigate click event', async () => {
    const invokeMock = vi.mocked(invoke);
    invokeMock.mockResolvedValue(undefined);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    let currentState = makeState([]);
    let currentRemoteTasks: PmStatePayload['tasks'] = [];
    let trayNavHandler: ((payload: TrayNavigateEvent) => void) | null = null;
    let triggerRefreshAll: (() => Promise<void>) | null = null;
    let triggerRefreshRemote: (() => Promise<void>) | null = null;
    let latestActiveProject: string | null = null;
    let latestThreadKey: string | null = null;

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
    vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => currentState);
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockImplementation(async () => ({
      'mac-studio': {
        home: '/remote/.dudu',
        lang: 'zh',
        pms: [
          {
            name: 'pm-gamma',
            slug: 'gamma',
            project: 'gamma',
            sourceName: 'pm-gamma',
            repo: '/remote/gamma',
            folders: [{ path: '/remote/gamma', alias: 'gamma' }],
            terminal: 'rt1',
            agent: 'claude',
            model: 'claude-sonnet-4',
            status: 'idle',
          },
        ],
        tasks: currentRemoteTasks,
        quick_sessions: [],
        events: [],
        counts: {
          projects: 1,
          active: 1,
          waiting: currentRemoteTasks.length,
          running: 0,
          review: 0,
          blocked: currentRemoteTasks.length,
        },
      },
    }));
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
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockImplementation(async (handler) => {
      trayNavHandler = handler;
      return () => {
        trayNavHandler = null;
      };
    });
    vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();
    const sendNotificationSpy = vi.spyOn(tauriBridge, 'sendNotification');
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(false);

    function Harness() {
      const ctx = useApp();
      triggerRefreshAll = ctx.refreshAll;
      triggerRefreshRemote = ctx.refreshRemote;
      latestActiveProject = ctx.activePm?.name ?? null;
      latestThreadKey = ctx.sidePanel.activeTabKey;
      return React.createElement('div', { 'data-testid': 'harness' }, latestActiveProject ?? '');
    }

    await act(async () => {
      root!.render(
        React.createElement(AppProvider, null, React.createElement(Harness)),
      );
    });
    await flushMicrotasks();

    // Baseline established: initial render should not fire notifications.
    expect(sendNotificationSpy).not.toHaveBeenCalled();
    expect(latestActiveProject).toBe('pm-alpha');

    // A new blocked task arrives in pm-beta while the app is unfocused.
    currentState = makeState([
      {
        id: 'task-beta-99',
        title: '请确认 macOS 原生通知方案',
        pm: 'pm-beta',
        status: 'blocked',
        answered: false,
      } as PmStatePayload['tasks'][number],
    ]);

    await act(async () => {
      await triggerRefreshAll?.();
    });
    await flushMicrotasks();

    expect(sendNotificationSpy).toHaveBeenCalledWith(
      'beta · 等你确认',
      '请确认 macOS 原生通知方案',
      { project: 'pm-beta', threadId: 'task-beta-99' },
    );
    expect(invokeMock).toHaveBeenCalledWith('send_notification', {
      title: 'beta · 等你确认',
      body: '请确认 macOS 原生通知方案',
      project: 'pm-beta',
      threadId: 'task-beta-99',
    });

    // Simulate macOS UNUserNotificationCenterDelegate emitting tray://navigate on click.
    expect(trayNavHandler).not.toBeNull();
    await act(async () => {
      trayNavHandler?.({
        project: 'pm-beta',
        machine: null,
        threadId: 'task-beta-99',
      });
    });
    await flushMicrotasks();

    expect(latestActiveProject).toBe('pm-beta');
    expect(latestThreadKey).toBe('thread:task-beta-99');

    // A new remote blocked task arrives while unfocused -> fires notification and navigates on click.
    currentRemoteTasks = [
      {
        id: 'task-gamma-7',
        title: '远程构建等待确认',
        pm: 'pm-gamma',
        status: 'blocked',
        answered: false,
      } as PmStatePayload['tasks'][number],
    ];
    await act(async () => {
      await triggerRefreshRemote?.();
    });
    await flushMicrotasks();

    expect(invokeMock).toHaveBeenCalledWith('send_notification', {
      title: 'gamma · 等你确认',
      body: '远程构建等待确认',
      project: 'mac-studio/pm-gamma',
      threadId: 'mac-studio/task-gamma-7',
    });

    await act(async () => {
      trayNavHandler?.({
        project: 'mac-studio/pm-gamma',
        machine: null,
        threadId: 'mac-studio/task-gamma-7',
      });
    });
    await flushMicrotasks();

    expect(latestActiveProject).toBe('mac-studio/pm-gamma');
    expect(latestThreadKey).toBe('thread:mac-studio/task-gamma-7');

    // When app is focused, a newly blocked task must not fire a desktop notification.
    sendNotificationSpy.mockClear();
    hasFocusSpy.mockReturnValue(true);
    currentState = makeState([
      {
        id: 'task-beta-99',
        title: '请确认 macOS 原生通知方案',
        pm: 'pm-beta',
        status: 'blocked',
        answered: false,
      } as PmStatePayload['tasks'][number],
      {
        id: 'task-alpha-100',
        title: '聚焦态不弹通知',
        pm: 'pm-alpha',
        status: 'blocked',
        answered: false,
      } as PmStatePayload['tasks'][number],
    ]);

    await act(async () => {
      await triggerRefreshAll?.();
    });
    await flushMicrotasks();

    expect(sendNotificationSpy).not.toHaveBeenCalled();
  });
});
