// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, PmRecord, PmStatePayload } from '../../../bridge/types';
import { AppProvider } from '../../../state/AppContext';
import { RenameProjectModal } from '../../modals';
import { ProjectHeader, resolveHeaderStatus } from '../ProjectHeader';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function makePm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-alpha',
    project: 'alpha',
    slug: 'alpha',
    display_name: 'alpha',
    repo: '/tmp/workspace/alpha',
    folders: [
      {
        path: '/tmp/workspace/alpha',
        alias: 'alpha',
        git: true,
        default_branch: 'main',
        exists: true,
      },
    ],
    status: 'idle',
    terminal: 't1',
    pane: 'hc:t1',
    context_tokens: 42_000,
    compact_tokens: 200_000,
    ...overrides,
  };
}

function makeTerm(overrides: Partial<HcTerminal> = {}): HcTerminal {
  return {
    address: 't1',
    state: 'live',
    cwd: '/tmp/workspace/alpha',
    argv: ['claude'],
    created_ms: Date.now() - 60_000,
    labels: { pm: 'alpha' },
    status: { state: 'idle', app: 'claude' },
    ...overrides,
  };
}

describe('ProjectHeader Plan A simplified density', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const storage = new Map<string, string>();

  beforeEach(() => {
    storage.clear();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, String(v));
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/tmp/workspace',
      ledgerHome: '/tmp/workspace/.pm',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.4.0',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '0.9.9',
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'folders') {
        return { folders: [] };
      }
      return { events: [], from: 0, offset: 0 };
    });
    vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({ code: 0, stdout: '{}', stderr: '' });
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    document.querySelectorAll('[data-testid="workspace-folders-popover"]').forEach((n) => n.remove());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderHeader(opts: {
    pm?: PmRecord;
    pmTerm?: HcTerminal;
    liveStatus?: 'idle' | 'working' | 'blocked' | 'done' | 'offline' | 'unknown';
    isTurnWorking?: boolean;
    bellBadgeCount?: number;
    pmStatusReady?: boolean;
    lang?: 'zh' | 'en';
    terminals?: HcTerminal[];
  } = {}) {
    const pm = opts.pm ?? makePm();
    const pmTerm = opts.pmTerm ?? makeTerm();
    const lang = opts.lang ?? 'zh';
    const state: PmStatePayload = {
      home: '/tmp/workspace/.pm',
      lang,
      pms: [pm],
      tasks: [],
      events: [],
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(state);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: opts.terminals ?? [pmTerm],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'folders') {
        return { project: pm.slug || 'alpha', folders: pm.folders ?? [] };
      }
      return { events: [], from: 0, offset: 0 };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ProjectHeader
            pm={pm}
            pmTerm={pmTerm}
            liveStatus={opts.liveStatus ?? 'idle'}
            isTurnWorking={opts.isTurnWorking ?? false}
            bellBadgeCount={opts.bellBadgeCount ?? 0}
            onBellClick={() => undefined}
            projectSlug={pm.slug || 'alpha'}
            pmStatusReady={opts.pmStatusReady ?? true}
          />
          <RenameProjectModal />
        </AppProvider>,
      );
    });
    await flushMicrotasks();
    return container;
  }

  it('resolves semantic header status tones and quiet idle hints accurately', () => {
    expect(
      resolveHeaderStatus({
        effectiveStatus: 'idle',
        recoveryState: null,
        pmStatusReady: true,
        lang: 'zh',
      }),
    ).toEqual({ tone: 'idle', statusLabel: '空闲', hintLabel: null });

    expect(
      resolveHeaderStatus({
        effectiveStatus: 'working',
        recoveryState: null,
        pmStatusReady: true,
        lang: 'zh',
      }),
    ).toEqual({ tone: 'working', statusLabel: '工作中', hintLabel: '工作中' });

    expect(
      resolveHeaderStatus({
        effectiveStatus: 'blocked',
        recoveryState: 'blocked',
        pmStatusReady: true,
        lang: 'zh',
      }),
    ).toEqual({ tone: 'attention', statusLabel: '待拍板', hintLabel: '待拍板' });

    expect(
      resolveHeaderStatus({
        effectiveStatus: 'unknown',
        recoveryState: 'starting',
        pmStatusReady: true,
        lang: 'zh',
      }),
    ).toEqual({ tone: 'attention', statusLabel: '恢复中', hintLabel: '恢复中' });

    expect(
      resolveHeaderStatus({
        effectiveStatus: 'offline',
        recoveryState: 'offline',
        pmStatusReady: true,
        lang: 'en',
      }),
    ).toEqual({ tone: 'attention', statusLabel: 'Offline', hintLabel: 'Offline' });

    // Before hydration finishes, offline stays quiet without false alarm
    expect(
      resolveHeaderStatus({
        effectiveStatus: 'offline',
        recoveryState: null,
        pmStatusReady: false,
        lang: 'zh',
      }),
    ).toEqual({ tone: 'idle', statusLabel: '空闲', hintLabel: null });
  });

  it('renders quiet idle header without permanent pencil icon, idle text dropdown, or single-folder button', async () => {
    const host = await renderHeader({ liveStatus: 'idle', bellBadgeCount: 0 });
    const header = host.querySelector('[data-testid="project-skyline-header"]')!;

    // Title trigger includes semantic idle dot + project title; no idle text hint in bar
    const trigger = header.querySelector('[data-testid="pm-meta-trigger"]') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    expect(header.querySelector('[data-testid="project-title-text"]')?.textContent).toBe('alpha');
    expect(header.querySelector('[data-testid="project-status-dot"]')?.getAttribute('data-status-tone')).toBe('idle');
    expect(header.querySelector('[data-testid="project-status-hint"]')).toBeNull();
    expect(header.textContent).not.toContain('空闲');

    // No permanent rename pencil icon
    expect(header.querySelector('[data-testid="project-rename-btn"]')).toBeNull();

    // Single folder is omitted from header bar (no duplicate main folder name)
    expect(header.querySelector('[data-testid="project-folders-trigger"]')).toBeNull();

    // Right side hides 0-count helpers and 0-count bell badge
    expect(header.querySelector('[data-testid="header-helpers-btn"]')).toBeNull();
    expect(header.querySelector('[data-testid="bell-badge"]')).toBeNull();
  });

  it('shows green working dot + subtle hint when working, and amber dot + hint when blocked/recovering/offline', async () => {
    const workingHost = await renderHeader({ liveStatus: 'working', isTurnWorking: true });
    expect(
      workingHost.querySelector('[data-testid="project-status-dot"]')?.getAttribute('data-status-tone'),
    ).toBe('working');
    expect(workingHost.querySelector('[data-testid="project-status-hint"]')?.textContent).toBe('工作中');

    act(() => root!.unmount());
    root = null;
    container?.remove();

    const blockedHost = await renderHeader({ liveStatus: 'blocked' });
    expect(
      blockedHost.querySelector('[data-testid="project-status-dot"]')?.getAttribute('data-status-tone'),
    ).toBe('attention');
    expect(blockedHost.querySelector('[data-testid="project-status-hint"]')?.textContent).toBe('待拍板');

    act(() => root!.unmount());
    root = null;
    container?.remove();

    const recoveringPm = makePm({ status: 'starting', turn: { phase: 'starting' } });
    const recoveringTerm = makeTerm({ status: undefined });
    const recoveringHost = await renderHeader({
      pm: recoveringPm,
      pmTerm: recoveringTerm,
      liveStatus: 'unknown',
    });
    expect(
      recoveringHost.querySelector('[data-testid="project-status-dot"]')?.getAttribute('data-status-tone'),
    ).toBe('attention');
    expect(recoveringHost.querySelector('[data-testid="project-status-hint"]')?.textContent).toBe('恢复中');
  });

  it('opens unified project menu with PM controls, rename entry, and folders overview; supports double-click rename', async () => {
    const pm = makePm({
      status: 'offline',
      folders: [],
      repo: '/tmp/workspace/alpha',
    });
    const offlineTerm = makeTerm({ state: 'finished' });
    const host = await renderHeader({
      pm,
      pmTerm: offlineTerm,
      liveStatus: 'offline',
    });

    // Clicking unified trigger opens menu with PM status, Start/Rotate controls, Rename, Folders, and Advisor
    const trigger = host.querySelector('[data-testid="pm-meta-trigger"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    const menu = host.querySelector('[data-testid="pm-meta-popover"]') as HTMLElement;
    expect(menu).toBeTruthy();
    expect(menu.querySelector('[data-testid="project-menu-rename-btn"]')).toBeTruthy();
    expect(menu.querySelector('[data-testid="project-menu-folders-btn"]')).toBeTruthy();
    expect(menu.querySelector('[data-testid="pm-start-btn"]')).toBeTruthy();
    expect(menu.querySelector('[data-testid="pm-rotate-btn"]')).toBeTruthy();
    expect(menu.querySelector('[data-testid="desktop-advisor-config"]')).toBeTruthy();

    // Clicking folders entry inside menu closes project menu and opens WorkspaceFoldersPopover
    await act(async () => {
      (menu.querySelector('[data-testid="project-menu-folders-btn"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(host.querySelector('[data-testid="pm-meta-popover"]')).toBeNull();
    expect(document.querySelector('[data-testid="workspace-folders-popover"]')).toBeTruthy();

    // Double-clicking project title closes popovers and triggers RenameProjectModal
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[data-testid="rename-project-modal"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="pm-meta-popover"]')).toBeNull();
  });

  it('shows compact folder count `📁 N` only when >= 2 folders exist and omits duplicate primary folder name', async () => {
    const multiPm = makePm({
      folders: [
        { path: '/tmp/workspace/alpha', alias: 'alpha', git: true, default_branch: 'main', exists: true },
        { path: '/tmp/workspace/core', alias: 'core', git: true, default_branch: 'main', exists: true },
        { path: '/tmp/workspace/docs', alias: 'docs', git: false, default_branch: '', exists: true },
      ],
    });
    const host = await renderHeader({ pm: multiPm });

    const foldersBtn = host.querySelector('[data-testid="project-folders-trigger"]') as HTMLButtonElement;
    expect(foldersBtn).toBeTruthy();
    expect(foldersBtn.textContent?.trim()).toBe('3');
    expect(foldersBtn.textContent).not.toContain('alpha');
    expect(host.querySelector('[data-testid="project-folders-extra-badge"]')).toBeNull();

    await act(async () => {
      foldersBtn.click();
    });
    await flushMicrotasks();
    const popover = document.querySelector('[data-testid="workspace-folders-popover"]');
    expect(popover).toBeTruthy();
    expect(popover?.textContent).toContain('core');
    expect(popover?.textContent).toContain('docs');
  });

  it('shows right-side helper pill only when helper count > 0 and preserves search, bell, board, and workbench toggle', async () => {
    const pmWithHelper = makePm({
      helpers: [
        {
          name: 'scan-logs',
          terminal: 't9',
          pane: 'hc:t9',
          status: 'running',
          live_state: 'working',
          kind: 'claude',
          model: 'sonnet',
          started: new Date().toISOString(),
        },
      ],
    });
    const helperTerm = makeTerm({
      address: 't9',
      labels: { helper: 'scan-logs', 'helper.of': 'pm-alpha' },
      status: { state: 'working', app: 'claude' },
    });

    const host = await renderHeader({
      pm: pmWithHelper,
      terminals: [makeTerm(), helperTerm],
      bellBadgeCount: 3,
    });

    const helpersBtn = host.querySelector('[data-testid="header-helpers-btn"]');
    expect(helpersBtn).toBeTruthy();
    expect(helpersBtn?.textContent).toContain('1');
    expect(host.querySelector('[data-testid="bell-badge"]')?.textContent).toBe('3');
    expect(host.querySelector('[data-testid="header-board-btn"]')).toBeTruthy();
  });
});
