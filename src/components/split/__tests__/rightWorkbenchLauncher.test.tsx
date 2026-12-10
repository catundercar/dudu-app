// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import {
  filterLiveProjectSessions,
  formatWorkbenchShortcut,
  matchWorkbenchShortcut,
  readShowLibraryMemoryTabs,
  saveShowLibraryMemoryTabs,
  SHOW_LIBRARY_MEMORY_TABS_KEY,
} from '../../../domain';
import { AppProvider, useApp } from '../../../state/AppContext';
import { GatewaySettingsModal } from '../../modals';
import {
  formatShellCdCommand,
  joinRootPath,
  normalizeBrowserUrl,
  relativeToRoots,
  SplitWorkbench,
} from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function SettingsHarness() {
  const { gatewaySettingsOpen, setGatewaySettingsOpen, settingsInitialTab } = useApp();
  return (
    <GatewaySettingsModal
      open={gatewaySettingsOpen}
      onClose={() => setGatewaySettingsOpen(false)}
      initialTab={settingsInitialTab}
    />
  );
}

function setupMockBridge(opts: { machine?: string; repo?: string; withTerminal?: boolean } = {}) {
  const machine = opts.machine ?? '';
  const repo = opts.repo ?? '/workspace/project-a';
  const pmName = machine ? `${machine}/pm-project-a` : 'pm-project-a';

  let pmStateCalls = 0;
  vi.spyOn(tauriBridge, 'pmState').mockImplementation(() => {
    pmStateCalls += 1;
    const payload = {
      home: '/workspace/.dudu',
      lang: 'en' as const,
      pms: machine
        ? []
        : [
            {
              name: pmName,
              project: 'project-a',
              slug: 'project-a',
              repo,
              folders: [{ path: repo, alias: 'repo-a', git: true, exists: true }],
              status: 'working',
            },
          ],
      tasks: machine
        ? []
        : [
            {
              id: 't-1',
              number: 1,
              pm: pmName,
              title: 'Sample thread task',
              status: 'in_progress',
              updated: '2026-12-01 10:00:00',
            },
          ],
      quick_sessions: [
        {
          id: 'q-1',
          sourceId: 'q-1',
          title: 'Quick API check',
          title_source: 'user',
          status: 'idle',
          profile: 'auto',
          kind: 'claude',
          model: 'sonnet',
          effort: 'medium',
          terminal: 't9',
          pane: 'hc:t9',
          cwd: '/workspace/.dudu/quick/q-1/work',
          turn_count: 1,
          scratch_files_count: 0,
          created_at: '2026-12-01T10:00:00Z',
          updated_at: '2026-12-01T10:01:00Z',
          last_active_ms: 1796119260000,
        },
        {
          id: 'q-2',
          sourceId: 'q-2',
          title: 'Second side topic',
          title_source: 'user',
          status: 'idle',
          profile: 'auto',
          kind: 'claude',
          model: 'sonnet',
          effort: 'medium',
          terminal: 't10',
          pane: 'hc:t10',
          cwd: '/workspace/.dudu/quick/q-2/work',
          turn_count: 1,
          scratch_files_count: 0,
          created_at: '2026-12-01T10:02:00Z',
          updated_at: '2026-12-01T10:03:00Z',
          last_active_ms: 1796119320000,
        },
      ],
      events: [],
    };
    if (pmStateCalls === 1) return Promise.resolve(payload);
    return new Promise((resolve) => setTimeout(() => resolve(payload), 10_000));
  });

  vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(
    machine
      ? {
          [machine]: {
            home: '/home/user/.dudu',
            lang: 'en',
            pms: [
              {
                name: 'pm-project-a',
                project: 'project-a',
                slug: 'project-a',
                repo,
                folders: [{ path: repo, alias: 'repo-a', git: true, exists: true }],
                status: 'working',
              },
            ],
            tasks: [],
            quick_sessions: [],
            events: [],
          },
        }
      : {},
  );

  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
    terminals: opts.withTerminal
      ? [
          {
            address: machine ? `${machine}/t42` : 't42',
            name: 'dev-shell',
            labels: { pm: 'project-a' },
            argv: ['zsh'],
            cwd: repo,
            state: 'live',
            created_ms: 1796119000000,
          },
        ]
      : [],
    machines: machine
      ? [
          {
            name: machine,
            target: `user@${machine}`,
            id: 'm1',
            host: machine,
            version: '0.1.0',
            state: 'connected',
          },
        ]
      : [],
  });

  vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
    agents: {},
    summary: { detected: [], installed: [], ready: [], outdated: [] },
  });

  vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({});

  let shellSeq = 0;
  const spawnSpy = vi.spyOn(tauriBridge, 'hcSpawnWorkbenchShell').mockImplementation(async (input) => {
    shellSeq += 1;
    const prefix = input?.machine ? `${input.machine}/` : '';
    return {
      address: `${prefix}sh-${shellSeq}`,
      name: `shell-${shellSeq}`,
      labels: {
        dudu_workbench_shell: '1',
        ...(input?.project ? { dudu_project: input.project } : {}),
      },
      argv: ['zsh'],
      cwd: input?.cwd || repo,
      state: 'live',
      created_ms: 1796119500000 + shellSeq,
    };
  });
  const closeSpy = vi
    .spyOn(tauriBridge, 'hcCloseWorkbenchShell')
    .mockResolvedValue({ code: 0, stdout: '', stderr: '' });

  const ptyConnections: Array<{
    terminal: string;
    machine: string | null;
    project: string | null;
    cols: number;
    rows: number;
    write: ReturnType<typeof vi.fn>;
    resize: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    emitData: (text: string) => void;
    emitExit: (code: number | null) => void;
    emitError: (msg: string) => void;
  }> = [];

  const openPtySpy = vi.spyOn(tauriBridge, 'openWorkbenchPty').mockImplementation(async (openOpts) => {
    const encoder = new TextEncoder();
    const write = vi.fn();
    const resize = vi.fn();
    const close = vi.fn();
    const record = {
      terminal: openOpts.terminal,
      machine: openOpts.machine ?? null,
      project: openOpts.project ?? null,
      cols: openOpts.cols,
      rows: openOpts.rows,
      write,
      resize,
      close,
      emitData: (text: string) => openOpts.onData(encoder.encode(text)),
      emitExit: (code: number | null) => openOpts.onExit?.(code),
      emitError: (msg: string) => openOpts.onError?.(msg),
    };
    ptyConnections.push(record);
    openOpts.onData(encoder.encode('$ ls\r\nREADME.md  src/\r\n$ '));
    return { write, resize, close };
  });

  return { spawnSpy, closeSpy, openPtySpy, ptyConnections };
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    key(i: number) {
      return [...map.keys()][i] ?? null;
    },
    removeItem(k: string) {
      map.delete(k);
    },
    setItem(k: string, v: string) {
      map.set(k, String(v));
    },
  };
}

describe('Right Workbench Launcher & Default-Hidden Library/Memory', () => {
  let container: HTMLDivElement | null = null;
  let memStorage: Storage;

  beforeEach(() => {
    vi.useFakeTimers();
    memStorage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', {
      value: memStorage,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, 'localStorage', {
      value: memStorage,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, 'innerWidth', {
      value: 1440,
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    memStorage.clear();
    if (container) {
      container.remove();
      container = null;
    }
  });

  it('hides Library and Memory tabs by default and toggles them live via Preferences with localStorage persistence', async () => {
    expect(readShowLibraryMemoryTabs()).toBe(false);
    setupMockBridge();

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <SplitWorkbench viewWidth={1280} />
          <SettingsHarness />
        </AppProvider>,
      );
    });

    const header = container.querySelector('[data-testid="split-skyline-header"]')!;
    expect(header.textContent).toContain('Threads');
    expect(header.textContent).not.toContain('Library');
    expect(header.textContent).not.toContain('Memory');

    // Open `+` launcher -> shows 4 primary tools (NO Changes) + secondary Library/Memory + settings button
    const plusBtn = container.querySelector<HTMLButtonElement>('[data-testid="split-new-tab-btn"]')!;
    await act(async () => {
      plusBtn.click();
    });

    const launcher = container.querySelector('[data-testid="workbench-launcher-view"]')!;
    expect(launcher).toBeTruthy();
    expect(launcher.querySelector('[data-testid="launcher-item-files"]')).toBeTruthy();
    expect(launcher.querySelector('[data-testid="launcher-item-browser"]')).toBeTruthy();
    expect(launcher.querySelector('[data-testid="launcher-item-side-chat"]')).toBeTruthy();
    expect(launcher.querySelector('[data-testid="launcher-item-terminal"]')).toBeTruthy();
    expect(launcher.textContent).not.toContain('Changes');
    expect(launcher.querySelector('[data-testid="launcher-secondary-library"]')).toBeTruthy();
    expect(launcher.querySelector('[data-testid="launcher-secondary-memory"]')).toBeTruthy();

    // Jump to Preferences settings from launcher footer and toggle Library/Memory ON
    const prefsJump = container.querySelector<HTMLButtonElement>(
      '[data-testid="launcher-open-preferences-btn"]',
    )!;
    await act(async () => {
      prefsJump.click();
    });

    expect(container.querySelector('[data-testid="settings-preferences-panel"]')).toBeTruthy();
    const toggleBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pref-show-library-memory-toggle"] button',
    )!;
    expect(toggleBtn.getAttribute('aria-checked')).toBe('false');

    await act(async () => {
      toggleBtn.click();
    });

    expect(localStorage.getItem(SHOW_LIBRARY_MEMORY_TABS_KEY)).toBe('true');
    expect(readShowLibraryMemoryTabs()).toBe(true);
    expect(header.textContent).toContain('Library');
    expect(header.textContent).toContain('Memory');
    // Secondary launcher section disappears once pinned in header
    expect(container.querySelector('[data-testid="launcher-secondary-section"]')).toBeNull();

    // Toggle back OFF -> immediately hides Library/Memory again
    await act(async () => {
      toggleBtn.click();
    });
    expect(localStorage.getItem(SHOW_LIBRARY_MEMORY_TABS_KEY)).toBe('false');
    expect(header.textContent).not.toContain('Library');
    expect(header.textContent).not.toContain('Memory');

    saveShowLibraryMemoryTabs(false);
    await act(async () => root.unmount());
  });

  it('browses local and remote project files, filters by filename, previews markdown/code, and guards binary/large files', async () => {
    setupMockBridge({ machine: 'remote-a', repo: '/workspace/project-a' });

    const listSpy = vi.spyOn(tauriBridge, 'listDirEntries').mockImplementation(async (dirPath) => {
      if (dirPath === '/workspace/project-a') {
        return {
          current: '/workspace/project-a',
          truncated: false,
          entries: [
            { name: 'src', path: '/workspace/project-a/src', isDir: true, size: 0, isSymlink: false },
            { name: 'README.md', path: '/workspace/project-a/README.md', isDir: false, size: 42, isSymlink: false },
            { name: 'archive.zip', path: '/workspace/project-a/archive.zip', isDir: false, size: 4096, isSymlink: false },
            { name: 'huge.log', path: '/workspace/project-a/huge.log', isDir: false, size: 900 * 1024, isSymlink: false },
          ],
        };
      }
      if (dirPath === '/workspace/project-a/src/lib') {
        return {
          current: dirPath,
          truncated: false,
          entries: [
            { name: 'nested.ts', path: dirPath + '/nested.ts', isDir: false, size: 12, isSymlink: false },
          ],
        };
      }
      return {
        current: '/workspace/project-a/src',
        truncated: false,
        entries: [
          { name: 'lib', path: '/workspace/project-a/src/lib', isDir: true, size: 0, isSymlink: false },
          { name: 'main.ts', path: '/workspace/project-a/src/main.ts', isDir: false, size: 32, isSymlink: false },
        ],
      };
    });

    let resolveIndex!: (paths: string[]) => void;
    const index = new Promise<string[]>((resolve) => { resolveIndex = resolve; });
    const repoFilesSpy = vi.spyOn(tauriBridge, 'repoFiles').mockReturnValue(index);

    const readSpy = vi.spyOn(tauriBridge, 'readLocalFileBase64').mockImplementation(async (path) => {
      if (path.endsWith('README.md')) {
        return {
          mime: 'text/markdown',
          dataBase64: Buffer.from('# Project A\n\nRemote readme preview.').toString('base64'),
          bytes: 36,
        };
      }
      if (path.endsWith('main.ts')) {
        return {
          mime: 'text/plain',
          dataBase64: Buffer.from('export const ready = true;\n').toString('base64'),
          bytes: 27,
        };
      }
      return {
        mime: 'text/plain',
        dataBase64: Buffer.from('loaded-large-content').toString('base64'),
        bytes: 20,
      };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <SplitWorkbench viewWidth={1280} />
        </AppProvider>,
      );
    });

    // Open launcher -> click Files
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="split-new-tab-btn"]')!.click();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="launcher-item-files"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Remote machine parameter forwarded to listDirEntries
    expect(listSpy).toHaveBeenCalledWith('/workspace/project-a', 'remote-a');
    expect(container.querySelector('[data-testid="files-tree-row-README.md"]')).toBeTruthy();

    // Expand directory -> fetches subdirectory on remote-a and previews code file
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="files-tree-row-src"]')!.click();
      await Promise.resolve();
    });
    expect(listSpy).toHaveBeenCalledWith('/workspace/project-a/src', 'remote-a');

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="files-tree-row-main.ts"]')!.click();
      await Promise.resolve();
    });
    expect(readSpy).toHaveBeenCalledWith('/workspace/project-a/src/main.ts', 'remote-a', 512 * 1024);
    expect(container.querySelector('[data-testid="files-code-preview"]')?.textContent).toContain(
      'export const ready = true;',
    );

    // Markdown file renders Markdown preview
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="files-tree-row-README.md"]')!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="files-markdown-preview"]')?.textContent).toContain(
      'Remote readme preview.',
    );

    // Binary file blocked from text decoding
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="files-tree-row-archive.zip"]')!.click();
    });
    expect(container.querySelector('[data-testid="files-binary-notice"]')).toBeTruthy();

    // Large file guarded with manual override
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="files-tree-row-huge.log"]')!.click();
    });
    expect(container.querySelector('[data-testid="files-large-notice"]')).toBeTruthy();
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="files-load-anyway-btn"]')!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="files-code-preview"]')?.textContent).toContain(
      'loaded-large-content',
    );

    // Only the asynchronous index knows files below directories we have never opened.
    const searchInput = container.querySelector<HTMLInputElement>('[data-testid="files-search-input"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(searchInput, 'nested');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });
    expect(repoFilesSpy).toHaveBeenCalledWith('/workspace/project-a', 'remote-a', 5000);
    await act(async () => {
      resolveIndex(['README.md', 'src/main.ts', 'src/lib/nested.ts']);
    });
    const nestedResult = container.querySelector('[data-testid="files-search-row-nested.ts"]');
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="files-tab-view"] button[aria-label="Refresh"]')!.click();
    });
    const afterRefresh = container.querySelector('[data-testid="files-search-row-nested.ts"]');
    await act(async () => root.unmount());
    expect(nestedResult).toBeTruthy();
    expect(afterRefresh).toBeTruthy();
  });

  it('supports Browser history/fallback, Side chat QuickSession messaging, Terminal on-demand interaction, and focus-safe shortcuts', async () => {
    expect(normalizeBrowserUrl('localhost:5173')).toBe('http://localhost:5173');
    expect(normalizeBrowserUrl('example.com/docs')).toBe('https://example.com/docs');
    expect(formatWorkbenchShortcut('files', true)).toBe('⇧ ⌘ F');
    expect(formatWorkbenchShortcut('terminal', false)).toBe('Ctrl+J');

    // Pure shortcut matching + editable element guard
    const inputEl = document.createElement('input');
    expect(
      matchWorkbenchShortcut({
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        key: 'F',
        code: 'KeyF',
        target: document.body,
      }),
    ).toBe('files');
    expect(
      matchWorkbenchShortcut({
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        key: 'F',
        code: 'KeyF',
        target: inputEl,
      }),
    ).toBeNull();

    const { spawnSpy, openPtySpy, ptyConnections } = setupMockBridge({ withTerminal: true });

    const openSysSpy = vi.spyOn(tauriBridge, 'openInSystem').mockResolvedValue();
    const quickQuerySpy = vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      quick_id: 'q-1',
      items: [
        { role: 'user', text: 'Check endpoint status' },
        { type: 'text', text: 'All health checks are green.' },
      ],
    });
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ id: 'q-2' }),
      stderr: '',
    });
    const extTermSpy = vi.spyOn(tauriBridge, 'openExternalTerminal').mockResolvedValue();
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <AppProvider>
            <SplitWorkbench viewWidth={1280} />
          </AppProvider>,
        );
      });

      // Trigger Browser via Shift+Cmd+B
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'B', code: 'KeyB', metaKey: true, shiftKey: true, bubbles: true }),
        );
      });
      expect(container.querySelector('[data-testid="browser-tab-view"]')).toBeTruthy();

      // Navigate via preset + second URL -> test Back/Forward + persistent X-Frame fallback + external open
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="browser-preset-localhost:5173"]')!.click();
      });
      let iframe = container.querySelector<HTMLIFrameElement>('[data-testid="browser-preview-iframe"]')!;
      expect(iframe.src).toContain('http://localhost:5173');

      // Even after iframe fires `load` (which X-Frame-Options: DENY still fires), persistent fallback banner remains visible
      await act(async () => {
        iframe.dispatchEvent(new Event('load'));
      });
      // Cursor/Codex v2 topbar removes all persistent footer banners (100% canvas below 38px bar)
      expect(container.querySelector('[data-testid="browser-embed-fallback-banner"]')).toBeNull();

      const urlInput = container.querySelector<HTMLInputElement>('[data-testid="browser-url-input"]')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(urlInput, 'example.com');
        urlInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      // While focused in urlInput, Cmd+J MUST NOT hijack and open Terminal!
      await act(async () => {
        urlInput.focus();
        urlInput.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', metaKey: true, bubbles: true }),
        );
      });
      expect(container.querySelector('[data-testid="terminal-tab-view"]')).toBeNull();
      expect(container.querySelector('[data-testid="browser-tab-view"]')).toBeTruthy();

      await act(async () => {
        urlInput.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      iframe = container.querySelector<HTMLIFrameElement>('[data-testid="browser-preview-iframe"]')!;
      expect(iframe.src).toContain('https://example.com');

      // Back returns to localhost:5173
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="browser-back-btn"]')!.click();
      });
      iframe = container.querySelector<HTMLIFrameElement>('[data-testid="browser-preview-iframe"]')!;
      expect(iframe.src).toContain('http://localhost:5173');

      // External open from fallback banner works
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="browser-open-external-btn"]')!.click();
      });
      expect(openSysSpy).toHaveBeenCalledWith('http://localhost:5173');

      // Trigger Side chat via Cmd+; (blur input first)
      urlInput.blur();
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: ';', code: 'Semicolon', metaKey: true, bubbles: true }),
        );
      });
      expect(container.querySelector('[data-testid="side-chat-tab-view"]')).toBeTruthy();

      // Select existing QuickSession -> loads turns
      const sessionSelect = container.querySelector<HTMLSelectElement>(
        '[data-testid="side-chat-session-select"]',
      )!;
      await act(async () => {
        sessionSelect.value = 'q-1';
        sessionSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(quickQuerySpy).toHaveBeenCalledWith('session', ['q-1', '--limit', '80'], null);
      expect(container.textContent).toContain('All health checks are green.');

      // Send reply to Side chat (QuickSession)
      const chatInput = container.querySelector<HTMLTextAreaElement>('[data-testid="side-chat-input"]')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        setter.call(chatInput, 'Follow up on latency');
        chatInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="side-chat-send-btn"]')!.click();
        await Promise.resolve();
      });
      expect(pmExecSpy).toHaveBeenCalledWith(
        expect.arrayContaining(['quick', 'send', 'q-1']),
        null,
      );

      // Trigger Terminal manually via Ctrl+J (Windows/Linux compatible) -> spawns NEW independent shell & opens native PTY stream (never attaches to PM terminal t42!)
      chatInput.blur();
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', ctrlKey: true, bubbles: true }),
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="terminal-tab-view"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="terminal-xterm-container"]')).toBeTruthy();
      // Fake bottom command box and polling toggles are completely gone in native PTY mode
      expect(container.querySelector('[data-testid="terminal-cmd-input"]')).toBeNull();
      expect(container.querySelector('[data-testid="terminal-live-toggle"]')).toBeNull();
      expect(spawnSpy).toHaveBeenCalledWith({
        cwd: '/workspace/project-a',
        machine: null,
        project: 'project-a',
      });
      expect(openPtySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          terminal: 'sh-1',
          machine: null,
          project: 'project-a',
        }),
      );
      expect(openPtySpy).not.toHaveBeenCalledWith(expect.objectContaining({ terminal: 't42' }));
      expect(ptyConnections.length).toBe(1);

      // Clear toolbar button writes Ctrl+L (\x0c) directly to the live PTY stream
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="terminal-clear-btn"]')!.click();
        await Promise.resolve();
      });
      expect(ptyConnections[0].write).toHaveBeenCalledWith('\x0c');

      // Pressing Escape inside the native PTY viewport (e.g. vim/htop) MUST NOT close or exit Terminal tab!
      const ptyEl = container.querySelector<HTMLElement>('[data-testid="terminal-xterm-container"]')!;
      await act(async () => {
        ptyEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('[data-testid="terminal-tab-view"]')).toBeTruthy();

      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="terminal-open-external-btn"]')!.click();
      });
      expect(extTermSpy).toHaveBeenCalledWith({
        terminal: 'sh-1',
        cwd: '/workspace/project-a',
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('spawns a dedicated independent shell isolated from PM/worker terminals, keeps it alive across tab switches, supports restart/multi-shell, and reaps cleanly on tab close', async () => {
    const { spawnSpy, closeSpy, openPtySpy, ptyConnections } = setupMockBridge();
    // Populate live PM & worker terminals for BOTH same project and another project
    vi.mocked(tauriBridge.hcTerminals).mockResolvedValue({
      terminals: [
        {
          address: 't42',
          state: 'live',
          cwd: '/workspace/project-a',
          labels: { pm: 'project-a' },
          argv: ['claude'],
          created_ms: 1,
        },
        {
          address: 't43',
          state: 'live',
          cwd: '/workspace/project-a',
          labels: { task: 't-1' },
          argv: ['codex'],
          created_ms: 2,
        },
        {
          address: 't77',
          state: 'live',
          cwd: '/workspace/project-b',
          labels: { pm: 'project-b' },
          argv: ['zsh'],
          created_ms: 3,
        },
      ],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'listDirEntries').mockResolvedValue({
      current: '/workspace/project-a',
      truncated: false,
      entries: [],
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <AppProvider>
            <SplitWorkbench viewWidth={1280} />
          </AppProvider>,
        ),
      );
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.querySelector('[data-testid="terminal-tab-view"]')).toBeTruthy();
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      expect(openPtySpy).toHaveBeenCalledWith(expect.objectContaining({ terminal: 'sh-1' }));
      // MUST NEVER touch PM or worker conversation terminals
      for (const forbidden of ['t42', 't43', 't77']) {
        expect(openPtySpy).not.toHaveBeenCalledWith(expect.objectContaining({ terminal: forbidden }));
        expect(closeSpy).not.toHaveBeenCalledWith(forbidden, expect.anything());
      }

      // Switch away to Files (Ctrl+Shift+F) -> detaches PTY viewer ONLY, does NOT close/kill underlying hc shell
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true, bubbles: true }),
        );
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="files-tab-view"]')).toBeTruthy();
      expect(ptyConnections[0].close).toHaveBeenCalledTimes(1);
      expect(closeSpy).not.toHaveBeenCalled();

      // Return to Terminal (Ctrl+J) -> re-attaches PTY to existing `sh-1` without spawning a duplicate
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="terminal-tab-view"]')).toBeTruthy();
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      expect(openPtySpy).toHaveBeenCalledTimes(2);
      expect(container.querySelector('[data-testid="terminal-active-address"]')?.textContent).toBe('sh-1');

      // Click `+` to open a 2nd independent shell (`sh-2`), then Restart `sh-2` -> closes `sh-2` and creates `sh-3`
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="terminal-new-shell-btn"]')!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(spawnSpy).toHaveBeenCalledTimes(2);
      expect(container.querySelector('[data-testid="terminal-active-address"]')?.textContent).toBe('sh-2');

      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="terminal-restart-btn"]')!.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(closeSpy).toHaveBeenCalledWith('sh-2', null, 'project-a');
      expect(spawnSpy).toHaveBeenCalledTimes(3);
      expect(container.querySelector('[data-testid="terminal-active-address"]')?.textContent).toBe('sh-3');

      // Close the Terminal tab via the tab bar `×` button -> cleanly reaps remaining shells (`sh-1` and `sh-3`)
      const header = container.querySelector('[data-testid="split-skyline-header"]')!;
      const termTab = Array.from(header.querySelectorAll('[role="tab"]')).find((el) =>
        el.textContent?.includes('Terminal'),
      )!;
      const closeTabBtn = termTab.querySelector<HTMLButtonElement>('button')!;
      await act(async () => {
        closeTabBtn.click();
        await Promise.resolve();
      });

      expect(closeSpy).toHaveBeenCalledWith('sh-1', null, 'project-a');
      expect(closeSpy).toHaveBeenCalledWith('sh-3', null, 'project-a');

      // Dedicated workbench shells are also excluded from ad-hoc live project sessions
      const adhocSessions = filterLiveProjectSessions(
        { name: 'pm-project-a', slug: 'project-a', repo: '/workspace/project-a' },
        [
          {
            address: 'sh-1',
            state: 'live',
            cwd: '/workspace/project-a',
            labels: { dudu_workbench_shell: '1', dudu_project: 'project-a' },
            argv: ['zsh'],
            foreground: {
              pid: 1001,
              name: 'claude',
              argv: ['claude'],
              cwd: '/workspace/project-a',
            },
            created_ms: 10,
          },
        ],
        [],
      );
      expect(adhocSessions).toEqual([]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('does not attach a saved shell address on another gateway with the same project name', async () => {
    const { spawnSpy, openPtySpy } = setupMockBridge();
    const pmState = await tauriBridge.pmState();
    vi.mocked(tauriBridge.pmState).mockResolvedValue(pmState);
    const host = vi.spyOn(tauriBridge, 'getActiveHostId').mockReturnValue('host-a');
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const view = (id: string) => <AppProvider key={id}><SplitWorkbench viewWidth={1280} /></AppProvider>;
    const openTerminal = () => act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    try {
      await act(async () => root.render(view('host-a')));
      await openTerminal();
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      expect(openPtySpy).toHaveBeenCalledWith(expect.objectContaining({ terminal: 'sh-1' }));
      await act(async () => root.render(null));
      openPtySpy.mockClear();
      host.mockReturnValue('host-b');
      await act(async () => root.render(view('host-b')));
      await openTerminal();
      expect(container.querySelector('[data-testid="terminal-tab-view"]')).toBeTruthy();
      expect(openPtySpy).not.toHaveBeenCalledWith(expect.objectContaining({ terminal: 'sh-1' }));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('keeps the shell accessible when closing its process fails', async () => {
    const { closeSpy } = setupMockBridge();
    closeSpy.mockResolvedValue({ code: 1, stdout: '', stderr: 'close failed' });
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<AppProvider><SplitWorkbench viewWidth={1280} /></AppProvider>));
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="terminal-close-pill-sh-1"]')!.click();
        await Promise.resolve();
      });
      expect(closeSpy).toHaveBeenCalledWith('sh-1', null, 'project-a');
      expect(container.querySelector('[data-testid="terminal-shell-pill-sh-1"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="terminal-error-banner"]')?.textContent).toContain('close failed');

      // Retry close button succeeds and removes the shell cleanly
      closeSpy.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
      const retryCloseBtn = container.querySelector<HTMLButtonElement>('[data-testid="terminal-retry-close-btn"]')!;
      expect(retryCloseBtn).toBeTruthy();
      await act(async () => {
        retryCloseBtn.click();
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="terminal-shell-pill-sh-1"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('closes the saved shell when a restored Terminal tab is dismissed immediately after reload', async () => {
    const { closeSpy } = setupMockBridge();
    const pmState = await tauriBridge.pmState();
    vi.mocked(tauriBridge.pmState).mockResolvedValue(pmState);
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const view = <AppProvider><SplitWorkbench viewWidth={1280} /></AppProvider>;
    try {
      await act(async () => root.render(view));
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => root.render(null));
      await act(async () => root.render(view));
      expect(container.querySelector('[data-testid="terminal-active-address"]')?.textContent).toBe('sh-1');
      const header = container.querySelector('[data-testid="split-skyline-header"]')!;
      const tab = Array.from(header.querySelectorAll('[role="tab"]')).find(el => el.textContent?.includes('Terminal'))!;
      await act(async () => tab.querySelector<HTMLButtonElement>('button')!.click());
      expect(closeSpy).toHaveBeenCalledWith('sh-1', null, 'project-a');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('switches cleanly between independent PTY shells and shows ended banner when a PTY exits', async () => {
    const { openPtySpy, ptyConnections } = setupMockBridge();
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<AppProvider><SplitWorkbench viewWidth={1280} /></AppProvider>));
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="terminal-active-address"]')?.textContent).toBe('sh-1');
      expect(openPtySpy).toHaveBeenCalledWith(expect.objectContaining({ terminal: 'sh-1' }));

      // Open Shell 2 -> detaches Shell 1 PTY viewer and opens fresh PTY viewer for Shell 2
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="terminal-new-shell-btn"]')!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(ptyConnections[0].close).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-testid="terminal-active-address"]')?.textContent).toBe('sh-2');
      expect(openPtySpy).toHaveBeenCalledWith(expect.objectContaining({ terminal: 'sh-2' }));

      // Simulate Shell 2 exiting (e.g. user ran `exit` / Ctrl+D) -> shows inline ended banner with Restart
      await act(async () => {
        ptyConnections[1].emitExit(0);
      });
      expect(container.querySelector('[data-testid="terminal-ended-banner"]')).toBeTruthy();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('spawns independent shell on remote machine and shows clear degraded fallback with retry when spawn fails', async () => {
    const { spawnSpy, openPtySpy } = setupMockBridge({ machine: 'remote-a', repo: '/workspace/project-a' });
    spawnSpy
      .mockRejectedValueOnce(new Error('hc daemon unavailable on remote-a'))
      .mockResolvedValueOnce({
        address: 'remote-a/sh-9',
        name: 'shell-9',
        labels: { dudu_workbench_shell: '1', dudu_project: 'project-a' },
        argv: ['bash'],
        cwd: '/workspace/project-a',
        state: 'live',
        created_ms: 1796119600000,
      });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <AppProvider>
            <SplitWorkbench viewWidth={1280} />
          </AppProvider>,
        ),
      );
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.querySelector('[data-testid="terminal-spawn-error"]')?.textContent).toContain(
        'hc daemon unavailable on remote-a',
      );
      expect(container.querySelector('[data-testid="terminal-copy-cd-btn"]')).toBeTruthy();

      // Click Retry -> spawns remote shell on remote-a and opens PTY on remote-a/sh-9
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="terminal-retry-spawn-btn"]')!.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(spawnSpy).toHaveBeenLastCalledWith({
        cwd: '/workspace/project-a',
        machine: 'remote-a',
        project: 'project-a',
      });
      expect(openPtySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          terminal: 'remote-a/sh-9',
          machine: 'remote-a',
          project: 'project-a',
        }),
      );
      expect(container.querySelector('[data-testid="terminal-active-address"]')?.textContent).toBe(
        'remote-a/sh-9',
      );
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('opens local Files tree, switches across multiple tool tabs, opens hidden Library/Memory from launcher, and closes tabs cleanly', async () => {
    setupMockBridge({ repo: '/workspace/local-repo' });
    const listSpy = vi.spyOn(tauriBridge, 'listDirEntries').mockResolvedValue({
      current: '/workspace/local-repo',
      truncated: false,
      entries: [
        { name: 'index.ts', path: '/workspace/local-repo/index.ts', isDir: false, size: 18, isSymlink: false },
      ],
    });
    vi.spyOn(tauriBridge, 'readLocalFileBase64').mockResolvedValue({
      mime: 'text/plain',
      dataBase64: Buffer.from('export const ok=1;').toString('base64'),
      bytes: 18,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <SplitWorkbench viewWidth={1280} />
        </AppProvider>,
      );
    });

    // Open Files via Cmd+Shift+F on local project
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', metaKey: true, shiftKey: true, bubbles: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listSpy).toHaveBeenCalledWith('/workspace/local-repo', null);
    expect(container.querySelector('[data-testid="files-tree-row-index.ts"]')).toBeTruthy();

    // Open `+` launcher and click secondary Library -> opens Library as closable tab
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="split-new-tab-btn"]')!.click();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="launcher-secondary-library"]')!.click();
      await Promise.resolve();
    });
    const header = container.querySelector('[data-testid="split-skyline-header"]')!;
    expect(header.textContent).toContain('Files');
    expect(header.textContent).toContain('Library');

    // Close the Library tab -> switches back to Files tab seamlessly
    const tabDivs = Array.from(header.querySelectorAll('[role="tab"]'));
    const libTab = tabDivs.find((el) => el.textContent?.includes('Library'))!;
    const closeBtn = libTab.querySelector<HTMLButtonElement>('button')!;
    await act(async () => {
      closeBtn.click();
    });
    expect(container.querySelector('[data-testid="files-tab-view"]')).toBeTruthy();

    await act(async () => root.unmount());
  });

  it('preserves Terminal input on non-zero hc exit, handles Files path/truncation/legacy fallback, preserves Browser history across tab switches, and isolates Side chat drafts per session', async () => {
    // 1. Path normalization helpers (Windows backslash + ~/ expanded paths never double-prefix)
    expect(joinRootPath('C:\\workspace\\project-a', 'src/index.ts')).toBe('C:\\workspace\\project-a\\src\\index.ts');
    expect(joinRootPath('~/workspace/project-a', '/home/user/workspace/project-a/README.md')).toBe(
      '/home/user/workspace/project-a/README.md',
    );
    expect(
      relativeToRoots(
        ['/home/user/workspace/project-a', '~/workspace/project-a'],
        '/home/user/workspace/project-a/src/app.ts',
      ),
    ).toBe('src/app.ts');
    expect(
      relativeToRoots(['C:\\workspace\\project-a'], 'C:\\workspace\\project-a\\src\\app.ts'),
    ).toBe('src/app.ts');
    expect(normalizeBrowserUrl('javascript:alert(1)')).toBe('');

    const { ptyConnections } = setupMockBridge({ withTerminal: true });
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({ quick_id: 'q-1', items: [] });

    // Simulate truncated listing first, then legacy 404 fallback on refresh
    let listCalls = 0;
    vi.spyOn(tauriBridge, 'listDirEntries').mockImplementation(async (p) => {
      listCalls += 1;
      if (listCalls === 1) {
        return {
          current: p,
          truncated: true,
          entries: [{ name: 'a.ts', path: `${p}/a.ts`, isDir: false, size: 10, isSymlink: false }],
        };
      }
      throw new Error('404 API route not found');
    });
    vi.spyOn(tauriBridge, 'repoFiles').mockResolvedValue(['fallback.ts']);

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <AppProvider>
            <SplitWorkbench viewWidth={1280} />
          </AppProvider>,
        );
      });

      // Terminal PTY stream error displays inline banner cleanly
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        ptyConnections[0].emitError('pty stream disconnected');
      });
      expect(container.querySelector('[data-testid="terminal-error-banner"]')?.textContent).toContain(
        'pty stream disconnected',
      );

      // Browser history survives switching to Files and returning to Browser
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true, bubbles: true }));
      });
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="browser-preset-localhost:5173"]')!.click();
      });
      await act(async () => {
        const urlIn = container!.querySelector<HTMLInputElement>('[data-testid="browser-url-input"]')!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(urlIn, 'example.com');
        urlIn.dispatchEvent(new Event('input', { bubbles: true }));
        urlIn.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      // Switch to Files (triggers truncation notice, then legacy 404 fallback on refresh)
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true, bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="files-truncated-notice"]')).toBeTruthy();

      // Switch back to Browser -> Back button is still enabled and navigates to localhost:5173!
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true, bubbles: true }));
      });
      const backBtn = container.querySelector<HTMLButtonElement>('[data-testid="browser-back-btn"]')!;
      expect(backBtn.disabled).toBe(false);
      await act(async () => {
        backBtn.click();
      });
      expect(
        container.querySelector<HTMLIFrameElement>('[data-testid="browser-preview-iframe"]')?.src,
      ).toContain('http://localhost:5173');

      // Side chat draft survives right-tab switch AND isolates across sessions (q-1 vs q-2)
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: ';', code: 'Semicolon', ctrlKey: true, bubbles: true }));
      });
      const sel = container.querySelector<HTMLSelectElement>('[data-testid="side-chat-session-select"]')!;
      await act(async () => {
        sel.value = 'q-1';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        await Promise.resolve();
      });
      let scInput = container.querySelector<HTMLTextAreaElement>('[data-testid="side-chat-input"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(scInput, 'draft for q-1');
        scInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      // Switch right tab away to Files and back to Side chat -> draft for q-1 preserved!
      scInput.blur();
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true, bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      // Second Files mount hits legacy 404 fallback cleanly
      expect(container.querySelector('[data-testid="files-legacy-gateway-notice"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="files-fallback-row-fallback.ts"]')).toBeTruthy();

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: ';', code: 'Semicolon', ctrlKey: true, bubbles: true }));
      });
      scInput = container.querySelector<HTMLTextAreaElement>('[data-testid="side-chat-input"]')!;
      expect(scInput.value).toBe('draft for q-1');

      // Switch inside Side chat to q-2 -> draft is empty (isolated from q-1!)
      const sel2 = container.querySelector<HTMLSelectElement>('[data-testid="side-chat-session-select"]')!;
      await act(async () => {
        sel2.value = 'q-2';
        sel2.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(container.querySelector<HTMLTextAreaElement>('[data-testid="side-chat-input"]')!.value).toBe('');

      // Switch back to q-1 -> draft for q-1 is still there!
      await act(async () => {
        sel2.value = 'q-1';
        sel2.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(container.querySelector<HTMLTextAreaElement>('[data-testid="side-chat-input"]')!.value).toBe(
        'draft for q-1',
      );
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('safely formats POSIX cd commands for ~/ and $VAR paths and blocks unverified/cross-project shells', async () => {
    // POSIX-safe cd formatting: preserves ~ expansion while single-quoting literal $VAR and quotes
    expect(formatShellCdCommand('~')).toBe('cd ~');
    expect(formatShellCdCommand('~/project-a')).toBe("cd ~/'project-a'");
    expect(formatShellCdCommand('~/work/$MY_VAR/repo')).toBe("cd ~/'work/$MY_VAR/repo'");
    expect(formatShellCdCommand("/workspace/$HOME/it's here")).toBe("cd '/workspace/$HOME/it'\\''s here'");

    // Verify backend/frontend ownership check refuses reading a terminal belonging to a PM or another project
    const { spawnSpy } = setupMockBridge({ machine: 'remote-a', repo: '~/work/$TEAM/project-a' });
    spawnSpy.mockRejectedValueOnce(new Error('remote daemon offline'));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <AppProvider>
            <SplitWorkbench viewWidth={1280} />
          </AppProvider>,
        ),
      );
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="terminal-copy-cd-btn"]')!.click();
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledWith("cd ~/'work/$TEAM/project-a'");
    } finally {
      await act(async () => root.unmount());
    }

    // Also verify a restored shell that fails hcVerifyWorkbenchShell (e.g. recycled into a PM terminal) NEVER opens a PTY!
    memStorage.clear();
    const { openPtySpy: openPtySpy2 } = setupMockBridge();
    const pmState = await tauriBridge.pmState();
    vi.mocked(tauriBridge.pmState).mockResolvedValue(pmState);
    const verifySpy = vi.spyOn(tauriBridge, 'hcVerifyWorkbenchShell').mockResolvedValue({
      address: 'sh-1',
      labels: { pm: 'project-a' },
      argv: ['claude'],
      cwd: '/workspace/project-a',
      state: 'live',
      created_ms: 1,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root2 = createRoot(container);
    try {
      // Seed a persisted shell in localStorage under local host key `pm-project-a`
      localStorage.setItem(
        'dudu.sideTabs',
        JSON.stringify({
          v: 1,
          projects: {
            'pm-project-a': {
              indexTab: 'threads',
              showingIndex: false,
              activeTabKey: 'terminal:terminal',
              updatedAt: Date.now(),
              tabs: [
                {
                  key: 'terminal:terminal',
                  kind: 'terminal',
                  id: 'terminal',
                  title: 'Terminal',
                  pinned: true,
                  lastActiveAt: Date.now(),
                  payload: {
                    shells: [
                      {
                        address: 'sh-1',
                        label: 'Shell 1',
                        cwd: '/workspace/project-a',
                        machine: '',
                        hostId: 'local',
                        project: 'project-a',
                      },
                    ],
                    activeShellAddress: 'sh-1',
                  },
                },
              ],
            },
          },
        }),
      );

      await act(async () =>
        root2.render(
          <AppProvider>
            <SplitWorkbench viewWidth={1280} />
          </AppProvider>,
        ),
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(verifySpy).toHaveBeenCalledWith('sh-1', 'project-a', null);
      expect(openPtySpy2).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="terminal-error-banner"]')).toBeTruthy();
    } finally {
      await act(async () => root2.unmount());
    }
  });

  it('passes project ownership on close/restart and restores Terminal tab with retry when closing whole tab fails', async () => {
    const { closeSpy } = setupMockBridge({ repo: '/workspace/project-a' });
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () =>
        root.render(
          <AppProvider>
            <SplitWorkbench viewWidth={1280} />
          </AppProvider>,
        ),
      );

      // Open Terminal tab via Ctrl+J -> spawns sh-1
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="terminal-active-address"]')?.textContent).toBe('sh-1');

      // 1. Restart shell -> MUST pass project `'project-a'` to hcCloseWorkbenchShell
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="terminal-restart-btn"]')!.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(closeSpy).toHaveBeenCalledWith('sh-1', null, 'project-a');
      expect(container.querySelector('[data-testid="terminal-active-address"]')?.textContent).toBe('sh-2');

      // 2. Close the entire Terminal tab while backend close returns non-zero ->
      // MUST pass `'project-a'`, MUST restore Terminal tab with error banner & retry button (no orphan drop!)
      closeSpy.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'hc kill failed on sh-2' });
      const header = container.querySelector('[data-testid="split-skyline-header"]')!;
      const tabDivs = Array.from(header.querySelectorAll('[role="tab"]'));
      const termTabEl = tabDivs.find((el) => el.textContent?.includes('Terminal'))!;
      const termTabCloseBtn = termTabEl.querySelector<HTMLButtonElement>('button')!;
      await act(async () => {
        termTabCloseBtn.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(closeSpy).toHaveBeenLastCalledWith('sh-2', null, 'project-a');
      expect(container.querySelector('[data-testid="terminal-shell-pill-sh-2"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="terminal-error-banner"]')?.textContent).toContain(
        'hc kill failed on sh-2',
      );
      const retryBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-retry-close-btn"]',
      );
      expect(retryBtn).toBeTruthy();

      // 3. Click Retry after backend recovers -> passes `'project-a'` and removes sh-2 cleanly
      closeSpy.mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' });
      await act(async () => {
        retryBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(closeSpy).toHaveBeenLastCalledWith('sh-2', null, 'project-a');
      expect(container.querySelector('[data-testid="terminal-shell-pill-sh-2"]')).toBeNull();
      expect(container.querySelector('[data-testid="terminal-error-banner"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
