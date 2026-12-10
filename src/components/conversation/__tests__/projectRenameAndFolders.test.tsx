// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { PmRecord, PmStatePayload, TaskRecord } from '../../../bridge/types';
import {
  activeThreadsInFolder,
  headerFoldersView,
  isUnsupportedPmCommand,
  projectFolders,
  projectFoldersAddArgv,
  projectFoldersRemoveArgv,
  projectFoldersRenameAliasArgv,
  projectRenameArgv,
  validateProjectRename,
} from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import { RenameProjectModal } from '../../modals';
import { Sidebar } from '../../sidebar';
import { clearRepoFilesCache, ProjectConversationView } from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function flushMicrotasks(): Promise<void> {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setNativeInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function makeLocalPm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-dudu',
    slug: 'dudu',
    project: 'dudu',
    display_name: 'dudu',
    repo: '/Users/user/project/repos/dudu',
    folders: [
      {
        path: '/Users/user/project/repos/dudu',
        alias: 'dudu',
        git: true,
        default_branch: 'main',
        exists: true,
      },
    ],
    status: 'idle',
    kind: 'claude',
    model: 'opus',
    ...overrides,
  };
}

function makeRemotePm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-dudu',
    slug: 'dudu',
    project: 'dudu',
    display_name: 'dudu',
    repo: '/home/user/project/repos/dudu',
    folders: [
      {
        path: '/home/user/project/repos/dudu',
        alias: 'dudu',
        git: true,
        default_branch: 'main',
        exists: true,
      },
    ],
    status: 'idle',
    kind: 'claude',
    model: 'opus',
    ...overrides,
  };
}

describe('Project rename & Workspace folders domain helpers', () => {
  it('normalizes 0, 1, N folders and falls back to legacy pm.repo only when folders is empty', () => {
    expect(projectFolders({ name: 'pm-empty', repo: '', folders: [] })).toEqual([]);
    expect(
      projectFolders({ name: 'pm-legacy', repo: '/Users/user/project/repos/dudu', folders: [] }),
    ).toEqual([
      {
        path: '/Users/user/project/repos/dudu',
        alias: 'dudu',
        git: true,
        default_branch: '',
        exists: true,
      },
    ]);

    const multi = projectFolders({
      name: 'pm-multi',
      repo: '/a/dudu',
      folders: [
        { path: '/a/dudu', alias: 'dudu', git: true, default_branch: 'main' },
        { path: '/a/pmlib', alias: 'pmlib', git: false },
      ],
    });
    expect(multi).toHaveLength(2);
    expect(multi[1]).toMatchObject({ alias: 'pmlib', git: false, exists: true });

    expect(
      headerFoldersView({ name: 'pm-empty', repo: '', folders: [] }, { lang: 'en' }),
    ).toMatchObject({ count: 0, mode: 'empty', primaryLabel: '0 folders' });
    expect(
      headerFoldersView({ name: 'pm-empty', repo: '', folders: [] }, { lang: 'zh' }),
    ).toMatchObject({ count: 0, mode: 'empty', primaryLabel: '0 个目录' });
    expect(
      headerFoldersView(makeLocalPm(), { homeDir: '/Users/user', lang: 'en' }),
    ).toMatchObject({ count: 1, mode: 'single', primaryLabel: '~/project/repos/dudu' });
    expect(
      headerFoldersView(
        {
          name: 'pm-multi',
          repo: '/Users/user/project/repos/dudu',
          folders: [
            { path: '/Users/user/project/repos/dudu', alias: 'dudu', git: true },
            { path: '/Users/user/project/repos/pmlib', alias: 'pmlib', git: true },
            { path: '/Users/user/project/repos/docs', alias: 'docs', git: false },
          ],
        },
        { homeDir: '/Users/user', lang: 'en' },
      ),
    ).toMatchObject({
      count: 3,
      mode: 'multi',
      primaryLabel: '~/project/repos/dudu',
      extraCount: 2,
    });
  });

  it('validates project rename rules and builds exact pm.py CLI argvs', () => {
    const localA = makeLocalPm();
    const localB = makeLocalPm({ name: 'pm-beta', slug: 'beta', display_name: 'Beta' });
    const remoteBeta = makeLocalPm({
      name: 'dev/pm-beta',
      sourceName: 'pm-beta',
      machine: 'dev',
      slug: 'beta',
      display_name: 'Beta',
    });

    expect(validateProjectRename('   ', localA, [localA, localB], 'en')).toMatchObject({
      ok: false,
      error: 'Project name cannot be empty.',
    });
    expect(validateProjectRename('line\nbreak', localA, [localA], 'zh').ok).toBe(false);
    expect(validateProjectRename('x'.repeat(81), localA, [localA], 'en').ok).toBe(false);
    expect(validateProjectRename('Beta', localA, [localA, localB], 'en')).toMatchObject({
      ok: false,
      error: 'A project named "Beta" already exists.',
    });
    // Same display name on another machine is allowed
    expect(validateProjectRename('Beta', localA, [localA, remoteBeta], 'en')).toMatchObject({
      ok: true,
      unchanged: false,
      name: 'Beta',
    });
    expect(validateProjectRename('dudu', localA, [localA], 'en')).toMatchObject({
      ok: true,
      unchanged: true,
    });

    expect(projectRenameArgv('dudu', '  Dudu Studio  ')).toEqual([
      'project',
      'rename',
      'dudu',
      'Dudu Studio',
    ]);
    expect(projectFoldersAddArgv('dudu', '/tmp/a', { alias: 'core' })).toEqual([
      'project',
      'folders',
      'add',
      'dudu',
      '/tmp/a',
      '--alias',
      'core',
    ]);
    expect(projectFoldersRemoveArgv('dudu', 'core', { force: true })).toEqual([
      'project',
      'folders',
      'remove',
      'dudu',
      'core',
      '--force',
    ]);
    expect(projectFoldersRenameAliasArgv('dudu', 'core', 'sdk')).toEqual([
      'project',
      'folders',
      'rename-alias',
      'dudu',
      'core',
      'sdk',
    ]);
    expect(
      isUnsupportedPmCommand({
        code: 2,
        stdout: '',
        stderr: "pm.py project: error: argument project_cmd: invalid choice: 'folders'",
      }),
    ).toBe(true);
  });

  it('detects active threads belonging to a folder by alias or repo path', () => {
    const tasks: TaskRecord[] = [
      {
        id: 't1',
        pm: 'pm-dudu',
        title: 'Active task',
        status: 'in_progress',
        folder_alias: 'pmlib',
      },
      {
        id: 't2',
        pm: 'pm-dudu',
        title: 'Done task',
        status: 'done',
        folder_alias: 'pmlib',
      },
    ];
    expect(activeThreadsInFolder(tasks, { alias: 'pmlib', path: '/a/pmlib' })).toHaveLength(1);
    expect(activeThreadsInFolder(tasks, { alias: 'dudu', path: '/a/dudu' })).toHaveLength(0);
  });
});

describe('Desktop Project Rename & Workspace Folders UI', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    clearRepoFilesCache();
    try {
      localStorage.clear();
    } catch {
      /* ignore */
    }
    Object.defineProperty(window, 'innerWidth', {
      value: 1440,
      writable: true,
      configurable: true,
    });
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/Users/user',
      ledgerHome: '/Users/user/.dudu',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.4.0',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '0.9.9',
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [
        {
          name: '100.64.20.83',
          state: 'connected',
          host: '100.64.20.83',
          target: '100.64.20.83',
          id: 'm-remote',
          version: '0.4.0',
        },
      ],
      hidden_finished: 0,
    });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      bundled: null,
      summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'gatewayStatus').mockResolvedValue({
      running: false,
      enabled: false,
      bindHost: '127.0.0.1',
      port: 7341,
      listenUrls: [],
      publicOrigin: null,
      hostName: 'MBP',
      interfaces: [],
      activePairCode: null,
      devices: [],
      pushConfig: {
        enabled: false,
        quietWhenFocusedSecs: 30,
        notifyBlocked: true,
        notifyPmDialog: true,
        notifyPmReply: false,
        channel: 'bark',
        barkUrl: null,
        ntfyUrl: 'https://ntfy.sh',
        ntfyTopic: null,
        webhookUrl: null,
      },
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    vi.restoreAllMocks();
    if (container) {
      container.remove();
      container = null;
    }
  });

  it('renames a local project from the header and updates both top header and sidebar', async () => {
    let currentDisplayName = 'dudu';
    vi.spyOn(tauriBridge, 'pmState').mockImplementation(
      async (): Promise<PmStatePayload> => ({
        home: '/Users/user/.dudu',
        lang: 'en',
        pms: [makeLocalPm({ display_name: currentDisplayName })],
        tasks: [],
        events: [],
      }),
    );
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], from: 0, offset: 0 });

    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async (args) => {
      if (args[0] === 'project' && args[1] === 'rename') {
        currentDisplayName = args[3];
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, slug: 'dudu', display_name: currentDisplayName }),
          stderr: '',
        };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container!);
      root.render(
        <AppProvider>
          <div style={{ display: 'flex' }}>
            <Sidebar />
            <ProjectConversationView />
          </div>
          <RenameProjectModal />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const titleText = container.querySelector('[data-testid="project-title-text"]');
    expect(titleText?.textContent).toBe('dudu');
    expect(container.querySelector('[data-testid="project-rename-btn"]')).toBeNull();

    // Open rename modal from unified project menu
    const metaTrigger = container.querySelector('[data-testid="pm-meta-trigger"]') as HTMLButtonElement;
    await act(async () => {
      metaTrigger.click();
    });
    const menuRenameBtn = container.querySelector(
      '[data-testid="project-menu-rename-btn"]',
    ) as HTMLButtonElement;
    expect(menuRenameBtn).toBeTruthy();
    await act(async () => {
      menuRenameBtn.click();
    });
    const input = container.querySelector('[data-testid="rename-project-input"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    expect(input.value).toBe('dudu');

    // Enter new display name and submit
    await act(async () => {
      setNativeInputValue(input, 'Dudu Desktop');
    });
    const submitBtn = container.querySelector(
      '[data-testid="rename-project-submit"]',
    ) as HTMLButtonElement;
    await act(async () => {
      submitBtn.click();
    });
    await flushMicrotasks();

    expect(pmExecSpy).toHaveBeenCalledWith(['project', 'rename', 'dudu', 'Dudu Desktop'], null);
    expect(
      container.querySelector('[data-testid="project-title-text"]')?.textContent,
    ).toBe('Dudu Desktop');
    expect(container.querySelector('[data-testid="rename-project-modal"]')).toBeNull();
    // Sidebar synced as well
    expect(container.querySelector('.dudu-sidebar')?.textContent).toContain('Dudu Desktop');
  });

  it('renames a remote project via remote machine bridge and surfaces errors on failure', async () => {
    let remoteDisplayName = 'dudu';
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    });
    const remoteStatesSpy = vi.spyOn(tauriBridge, 'pmRemoteStates').mockImplementation(async () => ({
      '100.64.20.83': {
        home: '/home/user/.dudu',
        lang: 'zh',
        pms: [makeRemotePm({ display_name: remoteDisplayName })],
        tasks: [],
        events: [],
      },
    }));
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], from: 0, offset: 0 });

    let failFirst = true;
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async (args, machine) => {
      if (args[0] === 'project' && args[1] === 'rename') {
        if (failFirst) {
          failFirst = false;
          return { code: 1, stdout: '', stderr: '已存在名为「冲突名」的项目' };
        }
        remoteDisplayName = args[3];
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, slug: 'dudu', display_name: remoteDisplayName }),
          stderr: '',
        };
      }
      void machine;
      return { code: 0, stdout: '{}', stderr: '' };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container!);
      root.render(
        <AppProvider>
          <div style={{ display: 'flex' }}>
            <Sidebar />
            <ProjectConversationView />
          </div>
          <RenameProjectModal />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Open rename modal from Sidebar hover button for remote project
    const sidebarRenameBtn = container.querySelector(
      '[data-testid="sidebar-rename-btn-100.64.20.83/pm-dudu"]',
    ) as HTMLButtonElement;
    expect(sidebarRenameBtn).toBeTruthy();

    await act(async () => {
      sidebarRenameBtn.click();
    });

    const input = container.querySelector('[data-testid="rename-project-input"]') as HTMLInputElement;
    expect(input).toBeTruthy();

    // First submit fails -> shows server error in modal
    await act(async () => {
      setNativeInputValue(input, '冲突名');
    });
    await act(async () => {
      (container!.querySelector('[data-testid="rename-project-submit"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="rename-project-error"]')?.textContent).toContain(
      '已存在名为「冲突名」的项目',
    );
    expect(pmExecSpy).toHaveBeenCalledWith(
      ['project', 'rename', 'dudu', '冲突名'],
      '100.64.20.83',
    );

    // Second submit succeeds -> refreshes remote state and updates header + sidebar
    await act(async () => {
      setNativeInputValue(input, '远端主项目');
    });
    await act(async () => {
      (container!.querySelector('[data-testid="rename-project-submit"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    expect(pmExecSpy).toHaveBeenCalledWith(
      ['project', 'rename', 'dudu', '远端主项目'],
      '100.64.20.83',
    );
    expect(remoteStatesSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(
      container.querySelector('[data-testid="project-title-text"]')?.textContent,
    ).toBe('远端主项目');
    expect(container.querySelector('.dudu-sidebar')?.textContent).toContain('远端主项目');
  });

  it('opens Workspace folders popover, copies path, adds/renames/removes folders down to 0, and refreshes @ files', async () => {
    let foldersState = [
      {
        path: '/Users/user/project/repos/dudu',
        alias: 'dudu',
        git: true,
        default_branch: 'main',
        exists: true,
      },
    ];
    const activeTasks: TaskRecord[] = [
      {
        id: 'task-active-pmlib',
        pm: 'pm-dudu',
        title: 'Work in pmlib',
        status: 'in_progress',
        folder_alias: 'core',
      },
    ];

    vi.spyOn(tauriBridge, 'pmState').mockImplementation(
      async (): Promise<PmStatePayload> => ({
        home: '/Users/user/.dudu',
        lang: 'en',
        pms: [
          makeLocalPm({
            repo: foldersState[0]?.path || '',
            folders: foldersState,
          }),
        ],
        tasks: activeTasks,
        events: [],
      }),
    );
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});

    const pmProjectQuerySpy = vi
      .spyOn(tauriBridge, 'pmProjectQuery')
      .mockImplementation(async (sub) => {
        if (sub === 'events') return { events: [], from: 0, offset: 0 };
        if (sub === 'folders') return { project: 'dudu', folders: foldersState };
        if (sub === 'files') {
          if (foldersState.length === 2) {
            return { project: 'dudu', files: ['dudu/README.md', 'pmlib/src/lib.py'] };
          }
          if (foldersState.length === 1) {
            return { project: 'dudu', files: ['README.md'] };
          }
          return { project: 'dudu', files: [] };
        }
        return { files: [] };
      });

    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    vi.spyOn(tauriBridge, 'pickFolder').mockResolvedValue('/Users/user/project/repos/pmlib');

    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async (args) => {
      if (args[0] === 'project' && args[1] === 'folders') {
        const op = args[2];
        if (op === 'add') {
          const pathArg = args[4];
          if (pathArg === '/invalid/dir') {
            return { code: 1, stdout: '', stderr: '/invalid/dir is not a directory' };
          }
          const aliasIdx = args.indexOf('--alias');
          const alias = aliasIdx >= 0 ? args[aliasIdx + 1] : pathArg.split('/').pop() || 'folder';
          foldersState = [
            ...foldersState,
            { path: pathArg, alias, git: true, default_branch: 'main', exists: true },
          ];
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, project: 'dudu', folders: foldersState }),
            stderr: '',
          };
        }
        if (op === 'rename-alias') {
          const target = args[4];
          const nextAlias = args[5];
          foldersState = foldersState.map((f) =>
            f.alias === target ? { ...f, alias: nextAlias } : f,
          );
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, project: 'dudu', folders: foldersState }),
            stderr: '',
          };
        }
        if (op === 'remove') {
          const target = args[4];
          foldersState = foldersState.filter((f) => f.alias !== target && f.path !== target);
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, project: 'dudu', folders: foldersState }),
            stderr: '',
          };
        }
      }
      return { code: 0, stdout: '{}', stderr: '' };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container!);
      root.render(
        <AppProvider>
          <ProjectConversationView />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // 1. Single folder does not occupy a separate header button; managed via unified project menu
    expect(container.querySelector('[data-testid="project-folders-trigger"]')).toBeNull();

    // Open unified project menu -> verify folder overview -> open workspace folders popover
    await act(async () => {
      (container!.querySelector('[data-testid="pm-meta-trigger"]') as HTMLButtonElement).click();
    });
    const menuFoldersBtn = container.querySelector(
      '[data-testid="project-menu-folders-btn"]',
    ) as HTMLButtonElement;
    expect(menuFoldersBtn).toBeTruthy();
    expect(menuFoldersBtn.textContent).toContain('~/project/repos/dudu');
    await act(async () => {
      menuFoldersBtn.click();
    });
    await flushMicrotasks();

    const popover = document.querySelector('[data-testid="workspace-folders-popover"]') as HTMLElement;
    expect(popover).toBeTruthy();
    expect(popover.parentElement).toBe(document.body);
    expect(container.querySelector('header')?.contains(popover)).toBe(false);
    expect(popover?.textContent).toContain('Workspace folders (1)');
    expect(document.querySelector('[data-testid="folder-badge-dudu"]')?.textContent).toBe(
      'git · main',
    );

    // 2. Copy path
    await act(async () => {
      (document.querySelector('[data-testid="folder-copy-dudu"]') as HTMLButtonElement).click();
    });
    expect(writeTextMock).toHaveBeenCalledWith('/Users/user/project/repos/dudu');

    // 3. Add folder via native picker -> updates header capsule with `+1` badge
    await act(async () => {
      (
        document.querySelector('[data-testid="folder-choose-local-btn"]') as HTMLButtonElement
      ).click();
    });
    await flushMicrotasks();

    expect(pmExecSpy).toHaveBeenCalledWith(
      ['project', 'folders', 'add', 'dudu', '/Users/user/project/repos/pmlib'],
      null,
    );
    expect(container.querySelector('[data-testid="project-folders-count"]')?.textContent).toBe('2');
    expect(container.querySelector('[data-testid="project-folders-trigger"]')?.textContent).toBe('2');
    expect(popover?.textContent).toContain('Workspace folders (2)');

    // 4. Typing `@` in composer loads multi-folder files from updated folders
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    await act(async () => {
      setNativeInputValue(textarea, '@pmlib');
      textarea.setSelectionRange(6, 6);
      textarea.dispatchEvent(new Event('select', { bubbles: true }));
    });
    await flushMicrotasks();
    expect(
      pmProjectQuerySpy.mock.calls.some(
        ([sub, args]) => sub === 'files' && Array.isArray(args) && args[0] === 'dudu',
      ),
    ).toBe(true);
    expect(container.textContent).toContain('lib.py');
    expect(container.textContent).toContain('pmlib/src');

    // 5. Manual add invalid path -> shows error banner
    await act(async () => {
      (
        document.querySelector('[data-testid="folder-manual-toggle-btn"]') as HTMLButtonElement
      ).click();
    });
    const pathInput = document.querySelector(
      '[data-testid="folder-add-path-input"]',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(pathInput, '/invalid/dir');
    });
    await act(async () => {
      (
        document.querySelector('[data-testid="folder-add-submit-btn"]') as HTMLButtonElement
      ).click();
    });
    await flushMicrotasks();
    expect(document.querySelector('[data-testid="folders-error"]')?.textContent).toContain(
      '/invalid/dir is not a directory',
    );

    // 6. Rename alias `pmlib` -> `core`
    await act(async () => {
      (document.querySelector('[data-testid="folder-alias-pmlib"]') as HTMLButtonElement).click();
    });
    const aliasInput = document.querySelector(
      '[data-testid="folder-alias-input"]',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(aliasInput, 'core');
    });
    await act(async () => {
      (document.querySelector('[data-testid="folder-alias-save"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(pmExecSpy).toHaveBeenCalledWith(
      ['project', 'folders', 'rename-alias', 'dudu', 'pmlib', 'core'],
      null,
    );

    // 7. Remove `core` (has active thread -> shows confirm bar -> confirm calls `--force`)
    await act(async () => {
      (document.querySelector('[data-testid="folder-remove-core"]') as HTMLButtonElement).click();
    });
    expect(document.querySelector('[data-testid="folder-remove-confirm-bar"]')).toBeTruthy();
    await act(async () => {
      (
        document.querySelector('[data-testid="folder-remove-confirm"]') as HTMLButtonElement
      ).click();
    });
    await flushMicrotasks();
    expect(pmExecSpy).toHaveBeenCalledWith(
      ['project', 'folders', 'remove', 'dudu', 'core', '--force'],
      null,
    );

    // 8. Remove last remaining folder `dudu` -> transitions to 0 folders empty state!
    await act(async () => {
      (document.querySelector('[data-testid="folder-remove-dudu"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    expect(pmExecSpy).toHaveBeenCalledWith(['project', 'folders', 'remove', 'dudu', 'dudu'], null);
    expect(document.querySelector('[data-testid="folders-empty-state"]')?.textContent).toContain(
      'No folders linked yet',
    );
    expect(container.querySelector('[data-testid="project-folders-trigger"]')).toBeNull();
  });

  it('adds a remote workspace folder with optional alias on a remote machine', async () => {
    let remoteFolders = [
      {
        path: '/home/user/project/repos/dudu',
        alias: 'dudu',
        git: true,
        default_branch: 'main',
        exists: true,
      },
    ];

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'en',
      pms: [],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockImplementation(async () => ({
      '100.64.20.83': {
        home: '/home/user/.dudu',
        lang: 'en',
        pms: [
          makeRemotePm({
            repo: remoteFolders[0]?.path || '',
            folders: remoteFolders,
          }),
        ],
        tasks: [],
        events: [],
      },
    }));
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'events') return { events: [], from: 0, offset: 0 };
      if (sub === 'folders') return { project: 'dudu', folders: remoteFolders };
      return { files: [] };
    });

    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async (args) => {
      if (args[0] === 'project' && args[1] === 'folders' && args[2] === 'add') {
        remoteFolders = [
          ...remoteFolders,
          { path: args[4], alias: args[6] || 'extra', git: false, default_branch: '', exists: true },
        ];
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, project: 'dudu', folders: remoteFolders }),
          stderr: '',
        };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container!);
      root.render(
        <AppProvider>
          <ProjectConversationView />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="project-folders-trigger"]')).toBeNull();
    await act(async () => {
      (
        container!.querySelector('[data-testid="pm-meta-trigger"]') as HTMLButtonElement
      ).click();
    });
    await act(async () => {
      (
        container!.querySelector('[data-testid="project-menu-folders-btn"]') as HTMLButtonElement
      ).click();
    });
    await flushMicrotasks();

    await act(async () => {
      (
        document.querySelector(
          '[data-testid="folder-add-remote-toggle-btn"]',
        ) as HTMLButtonElement
      ).click();
    });

    const pathInput = document.querySelector(
      '[data-testid="folder-add-path-input"]',
    ) as HTMLInputElement;
    const aliasInput = document.querySelector(
      '[data-testid="folder-add-alias-input"]',
    ) as HTMLInputElement;

    await act(async () => {
      setNativeInputValue(pathInput, '~/project/repos/extra');
      setNativeInputValue(aliasInput, 'extra');
    });
    await act(async () => {
      (
        document.querySelector('[data-testid="folder-add-submit-btn"]') as HTMLButtonElement
      ).click();
    });
    await flushMicrotasks();

    expect(pmExecSpy).toHaveBeenCalledWith(
      ['project', 'folders', 'add', 'dudu', '~/project/repos/extra', '--alias', 'extra'],
      '100.64.20.83',
    );
    expect(document.querySelector('[data-testid="folder-row-extra"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="folder-badge-extra"]')?.textContent).toBe(
      'folder',
    );
    expect(container.querySelector('[data-testid="project-folders-count"]')?.textContent).toBe('2');
  });

  it('turns a server-side pm.py --force refusal (zh) into the confirm bar, then retries with --force', async () => {
    let foldersState = [
      { path: '/Users/user/project/repos/dudu', alias: 'dudu', git: true, default_branch: 'main', exists: true },
      { path: '/Users/user/project/repos/pmlib', alias: 'pmlib', git: true, default_branch: 'main', exists: true },
    ];
    // No task the UI can see is active in `pmlib`: only pm.py knows (e.g. another machine's ledger view lags).
    vi.spyOn(tauriBridge, 'pmState').mockImplementation(
      async (): Promise<PmStatePayload> => ({
        home: '/Users/user/.dudu',
        lang: 'zh',
        pms: [makeLocalPm({ repo: foldersState[0]?.path || '', folders: foldersState })],
        tasks: [],
        events: [],
      }),
    );
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'folders') return { project: 'dudu', folders: foldersState };
      if (sub === 'events') return { events: [], from: 0, offset: 0 };
      return { files: [] };
    });
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async (args) => {
      if (args[1] === 'folders' && args[2] === 'remove') {
        if (!args.includes('--force')) {
          // Exact shape of pmlib ManagerSessions.remove_folder Refused (zh) via sys.exit(msg): one stderr line, exit 1.
          return {
            code: 1,
            stdout: '',
            stderr: '「pmlib」下仍有 2 个进行中线程（t1, t2），加 --force 可强制解除关联\n',
          };
        }
        const removed = foldersState.find((f) => f.alias === args[4]);
        foldersState = foldersState.filter((f) => f.alias !== args[4]);
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, project: 'dudu', removed, folders: foldersState }),
          stderr: '',
        };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container!);
      root.render(
        <AppProvider>
          <ProjectConversationView />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      (container!.querySelector('[data-testid="project-folders-trigger"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    await act(async () => {
      (document.querySelector('[data-testid="folder-remove-pmlib"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    expect(pmExecSpy).toHaveBeenCalledWith(['project', 'folders', 'remove', 'dudu', 'pmlib'], null);
    const bar = document.querySelector('[data-testid="folder-remove-confirm-bar"]');
    expect(bar).toBeTruthy();
    expect(bar?.textContent).toContain('2');
    expect(document.querySelector('[data-testid="folders-error"]')).toBeNull();
    expect(document.querySelector('[data-testid="folder-row-pmlib"]')).toBeTruthy();

    await act(async () => {
      (document.querySelector('[data-testid="folder-remove-confirm"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    expect(pmExecSpy).toHaveBeenLastCalledWith(
      ['project', 'folders', 'remove', 'dudu', 'pmlib', '--force'],
      null,
    );
    expect(document.querySelector('[data-testid="folder-row-pmlib"]')).toBeNull();
    expect(document.querySelector('[data-testid="folder-remove-confirm-bar"]')).toBeNull();
  });
});
