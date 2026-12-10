// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addOrUpdateRemoteHost,
  resetRemoteBridgeForTests,
  setActiveHostId,
} from '../../../bridge/remote';
import tauriBridge from '../../../bridge/tauri';
import type { PmStatePayload } from '../../../bridge/types';
import { AppProvider } from '../../../state/AppContext';
import {
  clearMobileProjectEventsCache,
  clearMobileWorkbenchCache,
  MobileShell,
  resetMobileHostAdapterStore,
} from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function setNativeInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('iOS Mobile New Project flow', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    resetMobileHostAdapterStore();
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();
    vi.restoreAllMocks();

    vi.spyOn(tauriBridge, 'listRemoteHosts').mockReturnValue([
      {
        id: 'host-1',
        name: 'Mac Studio',
        baseUrl: 'http://127.0.0.1:7341',
        token: 'tok-1',
        pairedAt: '2026-11-29T00:00:00Z',
      },
    ]);
    vi.spyOn(tauriBridge, 'getActiveHostId').mockReturnValue('host-1');
    vi.spyOn(tauriBridge, 'getActiveRemoteHost').mockReturnValue({
      id: 'host-1',
      name: 'Mac Studio',
      baseUrl: 'http://127.0.0.1:7341',
      token: 'tok-1',
      pairedAt: '2026-11-29T00:00:00Z',
    });
    vi.spyOn(tauriBridge, 'getConnectionStatus').mockReturnValue('connected');
    vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockReturnValue(() => {});
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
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
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [] });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [
        {
          name: 'dev',
          target: 'ssh:dev',
          id: 'm-dev',
          host: 'dev.local',
          version: '0.1.0',
          state: 'connected',
        },
        {
          name: 'mbp',
          target: 'ssh:mbp',
          id: 'm-mbp',
          host: 'mbp.local',
          version: '0.1.0',
          state: 'unreachable',
          why: 'offline',
        },
      ],
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    resetRemoteBridgeForTests();
    vi.unstubAllGlobals();
  });

  async function flush() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('opens sheet from empty-state CTA, validates name, creates 0-folder agy project via pmExec, refreshes and navigates to conversation', async () => {
    let createdOnHost = false;
    const pmStateSpy = vi.spyOn(tauriBridge, 'pmState').mockImplementation(async (): Promise<PmStatePayload> => ({
      home: '/Users/user/.dudu',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: createdOnHost
        ? [
            {
              name: 'pm-sprint-plan',
              slug: 'sprint-plan',
              project: 'sprint-plan',
              display_name: 'Sprint Plan',
              repo: '',
              kind: 'agy',
              model: 'gemini-4-neon-high',
              status: 'working',
            },
          ]
        : [],
      tasks: [],
      quick_sessions: [],
      events: [],
    }));
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});

    const pickFolderSpy = vi.spyOn(tauriBridge, 'pickFolder');
    const attachSpaceSpy = vi.spyOn(tauriBridge, 'hcAttachRemoteSpace').mockResolvedValue({
      ok: true,
      spaceId: 'sp1234567890abcdef1234567890abcdef',
      qualifiedSpaceId: 'dev/sp1234567890abcdef1234567890abcdef',
      tabId: 'tb1234567890abcdef1234567890abcdef',
      terminal: 'dev/t4k2',
      spaceRenamed: true,
      tabRenamed: true,
      setSpaceOk: true,
    });

    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async () => {
      createdOnHost = true;
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          slug: 'sprint-plan',
          name: 'pm-sprint-plan',
          display_name: 'Sprint Plan',
          terminal: 't9a1',
          cwd: '/Users/user/.dudu/projects/sprint-plan',
          folders: [],
        }),
        stderr: '',
      };
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    // Both top-bar '+' button and empty-state CTA are rendered on 0-project host
    expect(container.querySelector('[data-testid="mobile-new-project-btn"]')).not.toBeNull();
    const emptyCta = container.querySelector(
      '[data-testid="mobile-empty-new-project-btn"]',
    ) as HTMLButtonElement;
    expect(emptyCta).not.toBeNull();

    // Open sheet from empty-state CTA
    await act(async () => {
      emptyCta.click();
    });
    await flush();

    const shell = container.querySelector('[data-testid="mobile-shell"]') as HTMLElement;
    expect(shell.dataset.hasSheet).toBe('true');
    expect(container.querySelector('[data-testid="mobile-new-project-sheet"]')).not.toBeNull();

    // Submit is disabled while name is empty (0 folders)
    const submitBtn = container.querySelector(
      '[data-testid="mobile-new-project-submit"]',
    ) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Offline machine 'mbp' is disabled, connected machine 'dev' is enabled
    const mbpBtn = container.querySelector(
      '[data-testid="mobile-new-project-machine-mbp"]',
    ) as HTMLButtonElement;
    const devBtn = container.querySelector(
      '[data-testid="mobile-new-project-machine-dev"]',
    ) as HTMLButtonElement;
    expect(mbpBtn.disabled).toBe(true);
    expect(devBtn.disabled).toBe(false);

    // Fill project name (0 folders) and select agy coordinator
    const nameInput = container.querySelector(
      '[data-testid="mobile-new-project-name"]',
    ) as HTMLInputElement;
    const agyRadio = container.querySelector(
      '[data-testid="mobile-new-project-kind-agy"]',
    ) as HTMLButtonElement;

    await act(async () => {
      setNativeInputValue(nameInput, 'Sprint Plan');
      agyRadio.click();
    });
    await flush();

    expect(submitBtn.disabled).toBe(false);

    // Submit 0-folder project creation
    await act(async () => {
      submitBtn.click();
    });
    await flush();

    expect(pickFolderSpy).not.toHaveBeenCalled();
    // Gateway host creates its 1:1 Space directly in `pm start` (no --no-app-space, no Stage 2 remote attach)
    expect(attachSpaceSpy).not.toHaveBeenCalled();
    expect(pmExecSpy).toHaveBeenCalledWith(
      ['start', '--name', 'Sprint Plan', '--kind', 'agy', '--json'],
      null,
      null,
    );
    expect(pmStateSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    // Sheet closes and navigates directly to the new project's conversation view
    expect(container.querySelector('[data-testid="mobile-new-project-sheet"]')).toBeNull();
    expect(shell.dataset.screen).toBe('conversation');
  });

  it('opens sheet from top-bar +, validates duplicate name on host, creates multi-folder project on remote machine dev with custom model', async () => {
    let createdOnDev = false;
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [
        {
          name: 'pm-dudu',
          slug: 'dudu',
          project: 'dudu',
          display_name: 'dudu',
          repo: '/Users/user/project/repos/dudu',
          kind: 'agy',
          model: 'gemini-4-neon-high',
          status: 'idle',
        },
      ],
      tasks: [],
      quick_sessions: [],
      events: [],
    });

    const remoteStatesSpy = vi.spyOn(tauriBridge, 'pmRemoteStates').mockImplementation(async () => ({
      dev: {
        home: '/home/user/.dudu',
        lang: 'zh',
        pms: createdOnDev
          ? [
              {
                name: 'pm-dudu-stack',
                slug: 'dudu-stack',
                project: 'dudu-stack',
                display_name: 'Dudu Stack',
                repo: '/home/user/project/repos/dudu',
                kind: 'codex',
                model: 'gpt-5',
                status: 'working',
              },
            ]
          : [],
        tasks: [],
        quick_sessions: [],
        events: [],
      },
    }));

    const attachSpaceSpy = vi.spyOn(tauriBridge, 'hcAttachRemoteSpace').mockResolvedValue({
      ok: true,
      spaceId: 'sp1234567890abcdef1234567890abcdef',
      qualifiedSpaceId: 'dev/sp1234567890abcdef1234567890abcdef',
      tabId: 'tb1234567890abcdef1234567890abcdef',
      terminal: 'dev/t4k2',
      spaceRenamed: true,
      tabRenamed: true,
      setSpaceOk: true,
    });

    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async () => {
      createdOnDev = true;
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          slug: 'dudu-stack',
          name: 'pm-dudu-stack',
          display_name: 'Dudu Stack',
          terminal: 't4k2',
          folders: [
            { path: '/home/user/project/repos/dudu', alias: 'dudu' },
            { path: '/home/user/project/repos/pmlib', alias: 'pmlib' },
          ],
        }),
        stderr: '',
      };
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    // Open via top-bar '+' button
    const topPlusBtn = container.querySelector(
      '[data-testid="mobile-new-project-btn"]',
    ) as HTMLButtonElement;
    expect(topPlusBtn).not.toBeNull();
    await act(async () => {
      topPlusBtn.click();
    });
    await flush();

    // Duplicate name check on Mac Studio (host)
    const nameInput = container.querySelector(
      '[data-testid="mobile-new-project-name"]',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(nameInput, 'dudu');
    });
    await flush();
    expect(container.querySelector('[data-testid="mobile-new-project-name-error"]')).not.toBeNull();

    // Switch target machine to 'dev' — duplicate error clears because 'dev' has no 'dudu' project
    const devBtn = container.querySelector(
      '[data-testid="mobile-new-project-machine-dev"]',
    ) as HTMLButtonElement;
    await act(async () => {
      devBtn.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="mobile-new-project-name-error"]')).toBeNull();

    // Add 2 workspace folders via path input + Add button
    const folderInput = container.querySelector(
      '[data-testid="mobile-new-project-folder-input"]',
    ) as HTMLInputElement;
    const addFolderBtn = container.querySelector(
      '[data-testid="mobile-new-project-add-folder-btn"]',
    ) as HTMLButtonElement;

    await act(async () => {
      setNativeInputValue(folderInput, '~/project/repos/dudu');
    });
    await act(async () => {
      addFolderBtn.click();
    });
    await act(async () => {
      setNativeInputValue(folderInput, '~/project/repos/pmlib');
    });
    await act(async () => {
      addFolderBtn.click();
    });
    await flush();

    expect(container.querySelector('[data-testid="mobile-new-project-folder-row-0"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mobile-new-project-folder-row-1"]')).not.toBeNull();

    // Update display name, choose Codex + gpt-5
    const codexRadio = container.querySelector(
      '[data-testid="mobile-new-project-kind-codex"]',
    ) as HTMLButtonElement;
    await act(async () => {
      setNativeInputValue(nameInput, 'Dudu Stack');
      codexRadio.click();
    });
    await flush();

    const gpt5Chip = container.querySelector(
      '[data-testid="mobile-new-project-model-chip-gpt-5"]',
    ) as HTMLButtonElement;
    await act(async () => {
      gpt5Chip.click();
    });
    await flush();

    const submitBtn = container.querySelector(
      '[data-testid="mobile-new-project-submit"]',
    ) as HTMLButtonElement;
    await act(async () => {
      submitBtn.click();
    });
    await flush();

    expect(pmExecSpy).toHaveBeenCalledWith(
      [
        'start',
        '--folder',
        '~/project/repos/dudu',
        '--folder',
        '~/project/repos/pmlib',
        '--name',
        'Dudu Stack',
        '--kind',
        'codex',
        '--model',
        'gpt-5',
        '--no-app-space',
        '--json',
      ],
      'dev',
      null,
    );
    // Stage 2: remote machine creation must attach its 1:1 Herdr Space on the host + set-space on remote
    expect(attachSpaceSpy).toHaveBeenCalledWith({
      machine: 'dev',
      terminal: 't4k2',
      displayName: 'Dudu Stack',
      slug: 'dudu-stack',
    });
    expect(remoteStatesSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    const shell = container.querySelector('[data-testid="mobile-shell"]') as HTMLElement;
    expect(shell.dataset.screen).toBe('conversation');
  });

  it('executes /api/v1/pm/exec directly over Gateway HTTP transport and surfaces server errors without losing form state', async () => {
    // Configure a real active remote host in remote.ts so tauriBridge.pmExec routes through remotePmExec -> fetch
    addOrUpdateRemoteHost({
      id: 'host-1',
      name: 'Mac Studio',
      baseUrl: 'http://127.0.0.1:7341',
      token: 'tok-1',
      pairedAt: '2026-11-29T00:00:00Z',
    });
    setActiveHostId('host-1');

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      quick_sessions: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});

    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/v1/pm/exec')) {
        return new Response(
          JSON.stringify({
            code: 1,
            stdout: '',
            stderr: '~/project/missing 不是有效目录',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    const topPlusBtn = container.querySelector(
      '[data-testid="mobile-new-project-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      topPlusBtn.click();
    });
    await flush();

    const nameInput = container.querySelector(
      '[data-testid="mobile-new-project-name"]',
    ) as HTMLInputElement;
    const folderInput = container.querySelector(
      '[data-testid="mobile-new-project-folder-input"]',
    ) as HTMLInputElement;
    const submitBtn = container.querySelector(
      '[data-testid="mobile-new-project-submit"]',
    ) as HTMLButtonElement;

    await act(async () => {
      setNativeInputValue(nameInput, 'Missing Folder Proj');
      setNativeInputValue(folderInput, '~/project/missing');
    });
    await flush();

    await act(async () => {
      submitBtn.click();
    });
    await flush();

    // Verify real Gateway HTTP endpoint was hit with /api/v1/pm/exec
    const execCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/api/v1/pm/exec'),
    );
    expect(execCall).toBeDefined();
    const reqInit = execCall?.[1] as RequestInit;
    expect(reqInit.method).toBe('POST');
    expect(JSON.parse(String(reqInit.body))).toEqual({
      args: [
        'start',
        '--folder',
        '~/project/missing',
        '--name',
        'Missing Folder Proj',
        '--kind',
        'claude',
        '--json',
      ],
      machine: null,
      cwd: null,
    });

    // Error alert appears, sheet stays open, form inputs are preserved
    const errEl = container.querySelector('[data-testid="mobile-new-project-error"]');
    expect(errEl?.textContent).toContain('不是有效目录');
    expect(nameInput.value).toBe('Missing Folder Proj');
    expect(folderInput.value).toBe('~/project/missing');
  });

  it('executes both /api/v1/pm/exec (--no-app-space) and /api/v1/hc/attach-space over real Gateway HTTP for remote machine creation', async () => {
    addOrUpdateRemoteHost({
      id: 'host-1',
      name: 'Mac Studio',
      baseUrl: 'http://127.0.0.1:7341',
      token: 'tok-1',
      pairedAt: '2026-11-29T00:00:00Z',
    });
    setActiveHostId('host-1');

    let remoteCreated = false;
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      quick_sessions: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockImplementation(async () => ({
      dev: {
        home: '/home/user/.dudu',
        lang: 'zh',
        pms: remoteCreated
          ? [
              {
                name: 'pm-remote-agy',
                slug: 'remote-agy',
                project: 'remote-agy',
                display_name: 'Remote Agy',
                repo: '',
                kind: 'agy',
                status: 'working',
              },
            ]
          : [],
        tasks: [],
        quick_sessions: [],
        events: [],
      },
    }));

    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/v1/pm/exec')) {
        remoteCreated = true;
        return new Response(
          JSON.stringify({
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              slug: 'remote-agy',
              name: 'pm-remote-agy',
              display_name: 'Remote Agy',
              terminal: 't7z9',
              folders: [],
            }),
            stderr: '',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/hc/attach-space')) {
        return new Response(
          JSON.stringify({
            ok: true,
            spaceId: 'spabcdef0123456789abcdef0123456789',
            qualifiedSpaceId: 'dev/spabcdef0123456789abcdef0123456789',
            tabId: 'tbabcdef0123456789abcdef0123456789',
            terminal: 'dev/t7z9',
            spaceRenamed: true,
            tabRenamed: true,
            setSpaceOk: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileShell />
        </AppProvider>,
      );
    });
    await flush();

    const topPlusBtn = container.querySelector(
      '[data-testid="mobile-new-project-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      topPlusBtn.click();
    });
    await flush();

    const devBtn = container.querySelector(
      '[data-testid="mobile-new-project-machine-dev"]',
    ) as HTMLButtonElement;
    const nameInput = container.querySelector(
      '[data-testid="mobile-new-project-name"]',
    ) as HTMLInputElement;
    const agyRadio = container.querySelector(
      '[data-testid="mobile-new-project-kind-agy"]',
    ) as HTMLButtonElement;
    const submitBtn = container.querySelector(
      '[data-testid="mobile-new-project-submit"]',
    ) as HTMLButtonElement;

    await act(async () => {
      devBtn.click();
      setNativeInputValue(nameInput, 'Remote Agy');
      agyRadio.click();
    });
    await flush();

    await act(async () => {
      submitBtn.click();
    });
    await flush();

    const execCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/api/v1/pm/exec'),
    );
    const attachCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/api/v1/hc/attach-space'),
    );
    expect(execCall).toBeDefined();
    expect(attachCall).toBeDefined();

    expect(JSON.parse(String((execCall?.[1] as RequestInit).body))).toEqual({
      args: ['start', '--name', 'Remote Agy', '--kind', 'agy', '--no-app-space', '--json'],
      machine: 'dev',
      cwd: null,
    });
    expect(JSON.parse(String((attachCall?.[1] as RequestInit).body))).toEqual({
      machine: 'dev',
      terminal: 't7z9',
      displayName: 'Remote Agy',
      slug: 'remote-agy',
      reuseSpaceId: null,
    });

    const shell = container.querySelector('[data-testid="mobile-shell"]') as HTMLElement;
    expect(shell.dataset.screen).toBe('conversation');
  });
});
