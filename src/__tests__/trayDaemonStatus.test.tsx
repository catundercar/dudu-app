// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { AppProvider, useApp } from '../state/AppContext';
import tauriBridge from '../bridge/tauri';
import { setActiveHostId } from '../bridge/remote';
import type { PmStatePayload } from '../bridge/types';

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

function emptyState(): PmStatePayload {
  return {
    home: '/tmp/.dudu',
    lang: 'zh',
    server_now_ms: Date.now(),
    pms: [],
    tasks: [],
    quick_sessions: [],
    events: [],
    counts: { projects: 0, active: 0, waiting: 0, running: 0, review: 0, blocked: 0 },
  };
}

describe('macOS menu bar daemon status & tray open-settings wiring', () => {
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

  it('keeps tray daemon status strictly desktop-scoped with macOS template icon and required menu actions', () => {
    const trayRs = fs.readFileSync(path.join(REPO_ROOT, 'src-tauri', 'src', 'tray.rs'), 'utf8');
    const trayProd = trayRs.split('#[cfg(test)]')[0] ?? trayRs;
    expect(trayProd).toContain('icon_as_template(true)');
    expect(trayProd).toContain('● Daemon 运行中');
    expect(trayProd).toContain('○ Daemon 未运行');
    expect(trayProd).toContain('独立守护进程');
    expect(trayProd).toContain('内置网关');
    expect(trayProd).toContain('打开 dudu 窗口');
    expect(trayProd).toContain('远程网关与手机连接…');
    expect(trayProd).toContain('复制网关地址');
    expect(trayProd).toContain('刷新状态');
    expect(trayProd).toContain('退出 dudu');
    expect(trayProd).toContain('tray://open-gateway-settings');
    expect(trayProd).not.toContain('osascript');

    const libRs = fs.readFileSync(path.join(REPO_ROOT, 'src-tauri', 'src', 'lib.rs'), 'utf8');
    expect(libRs).toContain('tray::spawn_daemon_status_poller');
    expect(libRs).toContain('tray::take_pending_tray_open_settings');
    const mobileEntry = libRs.split('#[cfg_attr(mobile, tauri::mobile_entry_point)]')[1] ?? '';
    expect(mobileEntry).not.toContain('tray::');
  });

  it('skips tray open-settings IPC and listener on iOS/mobile platforms', async () => {
    const invokeMock = vi.mocked(invoke);
    const listenMock = vi.mocked(listen);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
      configurable: true,
    });

    const unlisten = await tauriBridge.onTrayOpenSettings(() => {});
    unlisten();
    expect(await tauriBridge.takePendingTrayOpenSettings()).toBeNull();
    expect(listenMock).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('opens GatewaySettingsModal on pairing tab from cold-launch pending queue and live tray event', async () => {
    const invokeMock = vi.mocked(invoke);
    const listenMock = vi.mocked(listen);
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    const listeners = new Map<string, (ev: { payload: unknown }) => void>();
    listenMock.mockImplementation(async (eventName, cb) => {
      listeners.set(eventName, cb as (ev: { payload: unknown }) => void);
      return () => {
        listeners.delete(eventName);
      };
    });

    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'take_pending_tray_open_settings') {
        return { tab: 'pairing' };
      }
      if (cmd === 'take_pending_tray_navigate') {
        return null;
      }
      if (cmd === 'take_pending_workbench_events') {
        return [];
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
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(emptyState());
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });

    let latestOpen = false;
    let latestTab: 'pairing' | 'push' | 'preferences' = 'preferences';
    let closeModal: (() => void) | null = null;

    function Probe() {
      const { gatewaySettingsOpen, settingsInitialTab, setGatewaySettingsOpen } = useApp();
      latestOpen = gatewaySettingsOpen;
      latestTab = settingsInitialTab;
      closeModal = () => setGatewaySettingsOpen(false);
      return null;
    }

    await act(async () => {
      root!.render(
        <AppProvider>
          <Probe />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Cold-launch pending request opens GatewaySettingsModal on 'pairing'
    expect(latestOpen).toBe(true);
    expect(latestTab).toBe('pairing');

    // Close modal, then trigger live tray://open-gateway-settings event
    await act(async () => {
      closeModal?.();
    });
    expect(latestOpen).toBe(false);

    const openSettingsCb = listeners.get('tray://open-gateway-settings');
    expect(openSettingsCb).toBeDefined();
    await act(async () => {
      openSettingsCb?.({ payload: { tab: 'pairing' } });
    });

    expect(latestOpen).toBe(true);
    expect(latestTab).toBe('pairing');
  });
});
