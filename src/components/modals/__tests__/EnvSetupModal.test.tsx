// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import { AppProvider, useApp } from '../../../state/AppContext';
import { EnvSetupModal, pickHostLang } from '../EnvSetupModal';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function OpenTrigger() {
  const { setEnvSetupModalOpen, bootstrap } = useApp();
  return (
    <div>
      <span data-testid="boot-platform">{bootstrap?.platform || ''}</span>
      <button
        type="button"
        data-testid="open-env-modal-btn"
        onClick={() => setEnvSetupModalOpen(true)}
      >
        open
      </button>
    </div>
  );
}

describe('EnvSetupModal', () => {
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (container) {
      container.remove();
      container = null;
    }
  });

  it('displays Windows Remote Host card, missing Git install button, and bundled Python badge', async () => {
    let calls = 0;
    const baseState = {
      home: 'C:\\Users\\demo\\.dudu',
      lang: 'en' as const,
      pms: [],
      tasks: [],
      events: [],
    };
    vi.spyOn(tauriBridge, 'pmState').mockImplementation(() => {
      calls += 1;
      if (calls <= 2) return Promise.resolve(baseState);
      return new Promise((resolve) => setTimeout(() => resolve(baseState), 10_000));
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'windows',
      homeDir: 'C:\\Users\\demo',
      ledgerHome: 'C:\\Users\\demo\\.dudu',
      hcAvailable: false,
      hcPath: null,
      hcVersion: null,
      pythonPath: 'C:\\Program Files\\dudu\\resources\\python\\python.exe',
      pmlibAvailable: true,
      pmlibVersion: '0.1.0',
      gitAvailable: false,
      gitPath: null,
      gitVersion: null,
      bundledPython: true,
      bundledPmlib: true,
      bundledHc: false,
    });
    const installSpy = vi.spyOn(tauriBridge, 'installDependency').mockResolvedValue({
      ok: true,
      component: 'git',
      message: 'MinGit installed',
      needsRestartOrRecheck: false,
      bootstrap: null,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <OpenTrigger />
          <EnvSetupModal />
        </AppProvider>,
      );
    });

    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-testid="open-env-modal-btn"]')?.click();
    });

    expect(container.querySelector('[data-testid="env-setup-modal"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="env-remote-banner"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="env-row-python"]')?.textContent).toContain('Bundled');
    expect(container.querySelector('[data-testid="env-row-git"]')?.textContent).toContain('Missing');

    const gitInstallBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="env-install-git-btn"]',
    );
    expect(gitInstallBtn).toBeTruthy();
    await act(async () => {
      gitInstallBtn?.click();
    });
    expect(installSpy).toHaveBeenCalledWith('git');

    act(() => root.unmount());
  });
  it('offers to update an incompatible hc and shows the host notice in the UI language', async () => {
    const baseState = { home: '/Users/demo/.dudu', lang: 'en' as const, pms: [], tasks: [], events: [] };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(baseState);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/Users/demo',
      ledgerHome: '/Users/demo/.dudu',
      hcAvailable: true,
      hcPath: '/Users/demo/.local/bin/hc',
      hcVersion: '0.0.9',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '0.1.0',
      gitAvailable: true,
      gitPath: '/usr/bin/git',
      gitVersion: '2.44.0',
      hcIncompatible: true,
      hcNotice: 'hc 太旧 / hc 0.0.9 speaks an older protocol',
    });
    const installSpy = vi.spyOn(tauriBridge, 'installDependency').mockResolvedValue({
      ok: true,
      component: 'hc',
      message: '已更新 / Updated',
      needsRestartOrRecheck: false,
      bootstrap: null,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <AppProvider>
          <OpenTrigger />
          <EnvSetupModal />
        </AppProvider>,
      );
    });
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-testid="open-env-modal-btn"]')?.click();
    });

    const row = container.querySelector('[data-testid="env-row-hc"]') ?? container;
    expect(row.textContent).toContain('Update needed');
    expect(container.querySelector('[data-testid="env-hc-notice"]')?.textContent).toBe(
      'hc 0.0.9 speaks an older protocol',
    );
    const btn = container.querySelector<HTMLButtonElement>('[data-testid="env-install-hc-btn"]');
    expect(btn?.textContent).toContain('Update');
    await act(async () => {
      btn?.click();
    });
    expect(installSpy).toHaveBeenCalledWith('hc');
    act(() => root.unmount());
  });

  it('picks the half of a bilingual host message', () => {
    expect(pickHostLang('中文 / English', true)).toBe('中文');
    expect(pickHostLang('中文 / English', false)).toBe('English');
    expect(pickHostLang('plain', false)).toBe('plain');
  });
});
