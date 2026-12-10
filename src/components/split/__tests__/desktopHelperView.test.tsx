// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type {
  HcTerminal,
  HelperEntry,
  HelperSessionQuery,
  HelperSessionResponse,
  PmRecord,
  PmStatePayload,
  TaskRecord,
} from '../../../bridge/types';
import { AppProvider, useApp } from '../../../state/AppContext';
import { ProjectHeader } from '../../conversation/ProjectHeader';
import { Sidebar } from '../../sidebar/Sidebar';
import { clearDesktopHelperOutputCache } from '../HelperDetailTab';
import { SplitWorkbench } from '../SplitWorkbench';
import {
  buildHelperSessionQuery,
  formatHelperStateLabel,
  helperOutputExcerpt,
  isAgentHelperItem,
  isAgentHelperKind,
  isShellHelperKind,
  loadHelperDetailOutput,
  normalizeHelperKind,
  qualifyHelperTerminalAddress,
  sanitizeHelperTerminalText,
  stripRemoteOwnerPrefix,
} from '../helperOutput';
import { loadThreadAgentSession, resolveThreadAgentSelection } from '../threadSessionUtils';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function formatLocalTimestamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function makeTerm(
  address: string,
  state: 'working' | 'blocked' | 'idle' | 'done',
  labels: Record<string, string>,
  app = 'claude',
): HcTerminal {
  return {
    address,
    state: 'live',
    argv: [app],
    cwd: '/tmp/project-alpha',
    created_ms: Date.now() - 120_000,
    labels,
    status: { state, app },
  };
}

function makePm(helpers: HelperEntry[] = []): PmRecord {
  return {
    name: 'pm-alpha',
    slug: 'alpha',
    project: 'alpha',
    display_name: 'Project Alpha',
    repo: '/tmp/project-alpha',
    pane: 'hc:t1',
    status: 'idle',
    kind: 'claude',
    model: 'sonnet',
    helpers,
  };
}

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'alpha-42',
    number: 42,
    pm: 'pm-alpha',
    title: 'Verify build pipeline',
    status: 'in_progress',
    pane: 'hc:t2',
    branch: 'feat/verify-build',
    worker: { kind: 'claude', model: 'sonnet', effort: 'medium' },
    updated: formatLocalTimestamp(Date.now() - 60_000),
    ...overrides,
  };
}

function DesktopHelperHarness({
  includeHeader = true,
  includeSidebar = false,
}: {
  includeHeader?: boolean;
  includeSidebar?: boolean;
}) {
  const { activePm, mergedState, terminals } = useApp();
  const projectTasks = mergedState.tasks.filter((tk) => tk.pm === activePm?.name);
  const pmTerm = terminals.find((tm) => tm.address === 't1');
  return (
    <div style={{ display: 'flex', width: 1280, height: 800 }}>
      {includeSidebar && <Sidebar />}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        {includeHeader && activePm && (
          <ProjectHeader
            pm={activePm}
            pmTerm={pmTerm}
            liveStatus="idle"
            isTurnWorking={false}
            bellBadgeCount={0}
            onBellClick={() => undefined}
            projectSlug="alpha"
            projectTasks={projectTasks}
          />
        )}
        <SplitWorkbench viewWidth={1200} />
      </div>
    </div>
  );
}

describe('Desktop Mac app Helper view', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  let storageMap: Map<string, string>;

  beforeEach(() => {
    clearDesktopHelperOutputCache();
    storageMap = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      get length() {
        return storageMap.size;
      },
      clear: () => storageMap.clear(),
      getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
      setItem: (k: string, v: string) => {
        storageMap.set(k, String(v));
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
      key: (i: number) => [...storageMap.keys()][i] ?? null,
    });
    Object.defineProperty(window, 'innerWidth', {
      value: 1440,
      writable: true,
      configurable: true,
    });
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = vi.fn();
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    clearDesktopHelperOutputCache();
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setupBridgeMocks(opts: {
    state: PmStatePayload;
    terminals: HcTerminal[];
    pmHelperSessionImpl?: (query: HelperSessionQuery) => Promise<HelperSessionResponse>;
    hcReadImpl?: (addr: string, lines?: number) => Promise<{ text: string; how: string; complete: boolean; why?: string | null }>;
    hcSendImpl?: (addr: string, text: string) => Promise<{ code: number; stdout: string; stderr: string }>;
    readLocalFileBase64Impl?: (
      filePath: string,
      machine?: string | null,
      maxBytes?: number,
    ) => Promise<{ dataBase64: string; mime: string; bytes: number; path: string }>;
  }) {
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/tmp/home',
      ledgerHome: '/tmp/home/.dudu',
      pmlibAvailable: true,
      pythonPath: '/usr/bin/python3',
      gitAvailable: true,
      hcAvailable: true,
      lang: 'zh',
    } as never);
    vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => opts.state);
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: [],
      all_installed: true,
    } as never);
    vi.spyOn(tauriBridge, 'hcTerminals').mockImplementation(async () => ({
      terminals: opts.terminals,
      machines: [],
      hidden_finished: 0,
    }));
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => undefined);
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => undefined);
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => undefined);
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({
      tasks: [],
      total: 0,
      more: false,
    } as never);
    const pmHelperSessionSpy = vi
      .spyOn(tauriBridge, 'pmHelperSession')
      .mockImplementation(
        opts.pmHelperSessionImpl ??
          (async () => ({
            found: false,
            reason: 'no_transcript',
            items: [],
            from: 0,
            earlier: false,
          })),
      );
    const hcReadSpy = vi
      .spyOn(tauriBridge, 'hcRead')
      .mockImplementation(
        opts.hcReadImpl ??
          (async () => ({ text: 'live helper output', how: 'screen', complete: true, why: null })),
      );
    const hcSendSpy = vi
      .spyOn(tauriBridge, 'hcSend')
      .mockImplementation(
        opts.hcSendImpl ?? (async () => ({ code: 0, stdout: 'sent', stderr: '' })),
      );
    const readFileSpy = vi
      .spyOn(tauriBridge, 'readLocalFileBase64')
      .mockImplementation(
        opts.readLocalFileBase64Impl ??
          (async (p) => ({
            dataBase64: Buffer.from('# Helper Conclusion\n\nAll checks passed.', 'utf8').toString('base64'),
            mime: 'text/markdown',
            bytes: 39,
            path: p,
          })),
      );
    return { pmHelperSessionSpy, hcReadSpy, hcSendSpy, readFileSpy };
  }

  async function mountHarness(props?: { includeHeader?: boolean; includeSidebar?: boolean }) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <DesktopHelperHarness {...props} />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('keeps HelperDetailTab and ThreadsIndexView free of AI-slop borderLeft accent bars', () => {
    const splitDir = path.resolve(__dirname, '..');
    for (const file of ['HelperDetailTab.tsx', 'ThreadsIndexView.tsx']) {
      const src = fs.readFileSync(path.join(splitDir, file), 'utf8');
      expect(src, `${file} must not use borderLeft / border-left`).not.toMatch(
        /\bborderLeft\b|\bborder-left\b/,
      );
    }
  });

  it('hides both header helper pill and ThreadsIndexView helpers section when project has no helpers', async () => {
    setupBridgeMocks({
      state: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [makePm([])],
        tasks: [makeTask()],
        events: [],
      },
      terminals: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t2', 'working', { task: 'alpha-42' }),
      ],
    });

    await mountHarness({ includeHeader: true });

    expect(container!.querySelector('[data-testid="header-helpers-btn"]')).toBeNull();
    expect(container!.querySelector('[data-testid="desktop-helpers-section"]')).toBeNull();
  });

  it('renders project helpers in ThreadsIndexView, opens read-only HelperDetailTab for live output, reads result file for ended helpers, and jumps to parent thread', async () => {
    const now = Date.now();
    const standaloneHelper: HelperEntry = {
      name: 'probe-logs',
      terminal: 't41',
      pane: 'hc:t41',
      status: 'running',
      live_state: 'working',
      kind: 'claude',
      model: 'sonnet',
      prompt: 'Inspect build log failures on alpha',
      started: formatLocalTimestamp(now - 90_000),
    };
    const taskHelper: HelperEntry = {
      name: 'triage-build',
      terminal: 't42',
      pane: 'hc:t42',
      status: 'running',
      live_state: 'blocked',
      kind: 'agy',
      model: 'neon',
      for_task: 'alpha-42',
      prompt: 'Check flaky unit test in alpha-42',
      started: formatLocalTimestamp(now - 60_000),
    };
    const endedHelper: HelperEntry = {
      name: 'check-lint',
      terminal: 't43',
      pane: 'hc:t43',
      status: 'done',
      kind: 'codex',
      model: 'gpt-5',
      result: '/tmp/home/.dudu/projects/alpha/helpers/pm-alpha/check-lint.md',
      summary: 'Zero lint violations found',
      prompt: 'Run static style checks',
      started: formatLocalTimestamp(now - 300_000),
      ended: formatLocalTimestamp(now - 180_000),
    };

    const { hcReadSpy, hcSendSpy, readFileSpy } = setupBridgeMocks({
      state: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [makePm([standaloneHelper, taskHelper, endedHelper])],
        tasks: [makeTask()],
        events: [],
      },
      terminals: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t2', 'working', { task: 'alpha-42' }),
        makeTerm('t41', 'working', { helper: 'probe-logs', 'helper.of': 'pm-alpha' }, 'claude'),
        makeTerm('t42', 'blocked', { helper: 'triage-build', 'helper.task': 'alpha-42' }, 'agy'),
      ],
      hcReadImpl: async (addr) => {
        if (addr === 't41') {
          return {
            text: '● Read(/tmp/project-alpha/src/app.ts) foo_bar ~tilde~',
            how: 'screen',
            complete: true,
            why: null,
          };
        }
        if (addr === 't42') {
          return {
            text: 'Waiting for confirmation to re-run suite',
            how: 'screen',
            complete: true,
            why: null,
          };
        }
        throw new Error('terminal exited');
      },
    });

    await mountHarness({ includeHeader: true });

    // 1. Header helper pill reflects blocked priority and active count = 2
    const headerPill = container!.querySelector<HTMLButtonElement>('[data-testid="header-helpers-btn"]');
    expect(headerPill).toBeTruthy();
    expect(headerPill!.dataset.status).toBe('blocked');
    expect(headerPill!.dataset.activeCount).toBe('2');
    expect(headerPill!.textContent).toContain('2 助手');

    // 2. ThreadsIndexView shows Helpers section with all 3 helpers (blocked sorted first)
    const section = container!.querySelector<HTMLElement>('[data-testid="desktop-helpers-section"]');
    expect(section).toBeTruthy();
    const rows = Array.from(section!.querySelectorAll<HTMLElement>('[data-testid^="desktop-helper-row-"]'));
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('triage-build');
    expect(rows[0].textContent).toContain('#42');
    expect(rows[1].textContent).toContain('probe-logs');
    expect(rows[1].textContent).toContain('hc:t41');
    expect(rows[2].textContent).toContain('check-lint');
    expect(rows[2].textContent).toContain('Zero lint violations found');

    // 3. Click live standalone helper -> opens HelperDetailTab & renders plain monospace <pre>
    await act(async () => {
      rows[1].click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(hcReadSpy).toHaveBeenCalledWith('t41', 120);
    const detail = container!.querySelector('[data-testid="desktop-helper-detail"]');
    expect(detail).toBeTruthy();
    expect(detail!.querySelector('[data-testid="desktop-helper-title"]')?.textContent).toBe('probe-logs');
    const pre = detail!.querySelector<HTMLElement>('[data-testid="desktop-helper-terminal-pre"]');
    expect(pre).toBeTruthy();
    expect(pre!.tagName).toBe('PRE');
    expect(pre!.textContent).toContain('foo_bar ~tilde~');
    expect(pre!.querySelector('del, em')).toBeNull();

    // 4. HelperDetailTab is strictly read-only: no composer textarea / send / interrupt controls
    expect(detail!.querySelector('textarea')).toBeNull();
    expect(detail!.querySelector('[data-testid="helper-composer-send-btn"]')).toBeNull();
    expect(hcSendSpy).not.toHaveBeenCalled();

    // 5. Return to index via Threads tab, open ended helper -> reads result file via readLocalFileBase64
    const threadsTab = container!.querySelector<HTMLButtonElement>('[role="tab"]');
    await act(async () => {
      threadsTab!.click();
    });
    const endedRow = container!.querySelector<HTMLElement>(
      '[data-testid^="desktop-helper-row-helper:pm:check-lint"]',
    );
    expect(endedRow).toBeTruthy();
    await act(async () => {
      endedRow!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readFileSpy).toHaveBeenCalledWith(
      '/tmp/home/.dudu/projects/alpha/helpers/pm-alpha/check-lint.md',
      undefined,
      expect.any(Number),
    );
    expect(container!.querySelector('[data-testid="desktop-helper-summary-body"]')?.textContent).toContain(
      'All checks passed.',
    );
    expect(container!.querySelector('[data-testid="desktop-helper-readonly-footer"]')).toBeTruthy();

    // 6. Return to index, open task-attached helper -> parent thread button jumps to ThreadDetailTab
    await act(async () => {
      threadsTab!.click();
    });
    const taskHelperRow = container!.querySelector<HTMLElement>(
      '[data-testid="desktop-helper-row-helper:alpha-42:t42"]',
    );
    await act(async () => {
      taskHelperRow!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    const openThreadBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="desktop-helper-open-thread-btn"]',
    );
    expect(openThreadBtn).toBeTruthy();
    expect(openThreadBtn!.textContent).toContain('#42');
    await act(async () => {
      openThreadBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container!.querySelector('[data-testid="desktop-helper-detail"]')).toBeNull();
  });

  it('opens HelperDetailTab directly when ProjectHeader helper pill is clicked with 1 active helper', async () => {
    const now = Date.now();
    const soleHelper: HelperEntry = {
      name: 'solo-probe',
      terminal: 't51',
      pane: 'hc:t51',
      status: 'running',
      live_state: 'working',
      kind: 'claude',
      model: 'sonnet',
      started: formatLocalTimestamp(now - 30_000),
    };

    setupBridgeMocks({
      state: {
        home: '/tmp/home/.dudu',
        lang: 'en',
        pms: [makePm([soleHelper])],
        tasks: [],
        events: [],
      },
      terminals: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t51', 'working', { helper: 'solo-probe', 'helper.of': 'pm-alpha' }, 'claude'),
      ],
      hcReadImpl: async () => ({
        text: 'Solo helper live screen',
        how: 'screen',
        complete: true,
        why: null,
      }),
    });

    await mountHarness({ includeHeader: true });

    const pill = container!.querySelector<HTMLButtonElement>('[data-testid="header-helpers-btn"]');
    expect(pill).toBeTruthy();
    expect(pill!.textContent).toContain('1 Helper');

    await act(async () => {
      pill!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container!.querySelector('[data-testid="desktop-helper-detail"]')).toBeTruthy();
    expect(container!.querySelector('[data-testid="desktop-helper-terminal-pre"]')?.textContent).toContain(
      'Solo helper live screen',
    );
  });

  it('opens standalone live helper in HelperDetailTab when clicked from Sidebar Agents list', async () => {
    const now = Date.now();
    localStorage.setItem('dudu.sidebar.agentsOpen', 'true');
    const standaloneHelper: HelperEntry = {
      name: 'sidebar-probe',
      terminal: 't61',
      pane: 'hc:t61',
      status: 'running',
      live_state: 'working',
      kind: 'claude',
      model: 'sonnet',
      started: formatLocalTimestamp(now - 45_000),
    };

    setupBridgeMocks({
      state: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [makePm([standaloneHelper])],
        tasks: [],
        events: [],
      },
      terminals: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t61', 'working', { helper: 'sidebar-probe', 'helper.of': 'pm-alpha' }, 'claude'),
      ],
      hcReadImpl: async () => ({
        text: 'Opened from sidebar agent row',
        how: 'screen',
        complete: true,
        why: null,
      }),
    });

    await mountHarness({ includeHeader: false, includeSidebar: true });

    const agentRows = Array.from(container!.querySelectorAll<HTMLElement>('.dudu-agent-row'));
    const helperAgentRow = agentRows.find((el) => el.textContent?.includes('sidebar-probe'));
    expect(helperAgentRow).toBeTruthy();

    await act(async () => {
      helperAgentRow!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container!.querySelector('[data-testid="desktop-helper-detail"]')).toBeTruthy();
    expect(container!.querySelector('[data-testid="desktop-helper-terminal-pre"]')?.textContent).toContain(
      'Opened from sidebar agent row',
    );
  });

  it('keeps HelperDetailTab locked across active->ended transition and falls back to conclusion summary', async () => {
    const now = Date.now();
    let helperRunning = true;
    const stateRef: { current: PmStatePayload } = {
      current: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [
          makePm([
            {
              name: 'transition-probe',
              terminal: 't71',
              pane: 'hc:t71',
              status: 'running',
              live_state: 'working',
              kind: 'claude',
              model: 'sonnet',
              summary: 'Completed diagnosis after exit',
              started: formatLocalTimestamp(now - 60_000),
            },
          ]),
        ],
        tasks: [],
        events: [],
      },
    };
    const termsRef: { current: HcTerminal[] } = {
      current: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t71', 'working', { helper: 'transition-probe', 'helper.of': 'pm-alpha' }, 'claude'),
      ],
    };

    let triggerLedgerChanged: ((ev: { kind: string; paths: string[] }) => void) | null = null;
    let triggerHcEvent: ((ev: { params?: { terminals?: HcTerminal[] } }) => void) | null = null;
    setupBridgeMocks({
      state: stateRef.current,
      terminals: termsRef.current,
      hcReadImpl: async () => {
        if (helperRunning) {
          return { text: 'Live screen before timeout', how: 'screen', complete: true, why: null };
        }
        throw new Error('terminal gone');
      },
    });
    vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => stateRef.current);
    vi.spyOn(tauriBridge, 'hcTerminals').mockImplementation(async () => ({
      terminals: termsRef.current,
      machines: [],
      hidden_finished: 0,
    }));
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
      triggerLedgerChanged = cb as (ev: { kind: string; paths: string[] }) => void;
      return () => undefined;
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockImplementation(async (cb) => {
      triggerHcEvent = cb as (ev: { params?: { terminals?: HcTerminal[] } }) => void;
      return () => undefined;
    });

    await mountHarness({ includeHeader: true });

    const pill = container!.querySelector<HTMLButtonElement>('[data-testid="header-helpers-btn"]');
    await act(async () => {
      pill!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container!.querySelector('[data-testid="desktop-helper-terminal-pre"]')?.textContent).toContain(
      'Live screen before timeout',
    );

    // Helper finishes & terminal exits
    helperRunning = false;
    stateRef.current = {
      ...stateRef.current,
      pms: [
        makePm([
          {
            name: 'transition-probe',
            terminal: 't71',
            pane: 'hc:t71',
            status: 'timeout',
            kind: 'claude',
            model: 'sonnet',
            summary: 'Completed diagnosis after exit',
            started: formatLocalTimestamp(now - 60_000),
            ended: formatLocalTimestamp(now - 5_000),
          },
        ]),
      ],
    };
    termsRef.current = [makeTerm('t1', 'idle', { pm: 'alpha' })];

    await act(async () => {
      triggerHcEvent?.({ params: { terminals: termsRef.current } });
      triggerLedgerChanged?.({ kind: 'other', paths: [] });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container!.querySelector('[data-testid="desktop-helper-detail"]')).toBeTruthy();
    expect(container!.querySelector('[data-testid="desktop-helper-title"]')?.textContent).toBe(
      'transition-probe',
    );
    expect(container!.querySelector('[data-testid="desktop-helper-summary-body"]')?.textContent).toContain(
      'Completed diagnosis after exit',
    );
    expect(container!.querySelector('[data-testid="desktop-helper-readonly-footer"]')).toBeTruthy();
  });

  it('refuses to read stale pane when project A helper disappears or its pane is reused by project B worker', async () => {
    const now = Date.now();
    const stateRef: { current: PmStatePayload } = {
      current: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [
          makePm([
            {
              name: 'probe-alpha',
              terminal: 't41',
              pane: 'hc:t41',
              status: 'running',
              live_state: 'working',
              kind: 'claude',
              model: 'sonnet',
              started: formatLocalTimestamp(now - 60_000),
            },
          ]),
          {
            name: 'pm-beta',
            slug: 'beta',
            project: 'beta',
            display_name: 'Project Beta',
            repo: '/tmp/project-beta',
            pane: 'hc:t90',
            status: 'idle',
            kind: 'claude',
            model: 'sonnet',
            helpers: [],
          },
        ],
        tasks: [],
        events: [],
      },
    };
    const termsRef: { current: HcTerminal[] } = {
      current: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t90', 'idle', { pm: 'beta' }),
        makeTerm('t41', 'working', { helper: 'probe-alpha', 'helper.of': 'pm-alpha' }, 'claude'),
      ],
    };

    let triggerLedgerChanged: ((ev: { kind: string; paths: string[] }) => void) | null = null;
    let triggerHcEvent: ((ev: { params?: { terminals?: HcTerminal[] } }) => void) | null = null;
    let reusedByBeta = false;
    const { hcReadSpy } = setupBridgeMocks({
      state: stateRef.current,
      terminals: termsRef.current,
      hcReadImpl: async (addr) => {
        if (addr === 't41' && reusedByBeta) {
          return { text: 'SECRET PROJECT BETA WORKER OUTPUT', how: 'screen', complete: true, why: null };
        }
        return { text: 'Project Alpha helper screen', how: 'screen', complete: true, why: null };
      },
    });
    vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => stateRef.current);
    vi.spyOn(tauriBridge, 'hcTerminals').mockImplementation(async () => ({
      terminals: termsRef.current,
      machines: [],
      hidden_finished: 0,
    }));
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
      triggerLedgerChanged = cb as (ev: { kind: string; paths: string[] }) => void;
      return () => undefined;
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockImplementation(async (cb) => {
      triggerHcEvent = cb as (ev: { params?: { terminals?: HcTerminal[] } }) => void;
      return () => undefined;
    });

    await mountHarness({ includeHeader: true });

    const pill = container!.querySelector<HTMLButtonElement>('[data-testid="header-helpers-btn"]');
    await act(async () => {
      pill!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container!.querySelector('[data-testid="desktop-helper-terminal-pre"]')?.textContent).toContain(
      'Project Alpha helper screen',
    );
    const readsBeforeReuse = hcReadSpy.mock.calls.length;

    // 1. Pane t41 is reused by Project Beta's worker while Alpha still has the old helper record
    reusedByBeta = true;
    termsRef.current = [
      makeTerm('t1', 'idle', { pm: 'alpha' }),
      makeTerm('t90', 'idle', { pm: 'beta' }),
      makeTerm('t41', 'working', { task: 'beta-9' }, 'codex'),
    ];
    await act(async () => {
      triggerHcEvent?.({ params: { terminals: termsRef.current } });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(hcReadSpy.mock.calls.length).toBe(readsBeforeReuse);
    expect(container!.textContent).not.toContain('SECRET PROJECT BETA WORKER OUTPUT');
    expect(container!.querySelector('[data-testid="desktop-helper-readonly-footer"]')).toBeTruthy();

    // 2. Project Alpha helper record disappears completely; manual refresh still must NOT call hcRead('t41')
    stateRef.current = {
      ...stateRef.current,
      pms: [makePm([]), stateRef.current.pms[1]],
    };
    await act(async () => {
      triggerLedgerChanged?.({ kind: 'other', paths: [] });
      await Promise.resolve();
      await Promise.resolve();
    });
    const refreshBtn = container!.querySelector<HTMLButtonElement>('[data-testid="desktop-helper-refresh-btn"]');
    await act(async () => {
      refreshBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(hcReadSpy.mock.calls.length).toBe(readsBeforeReuse);
    expect(container!.textContent).not.toContain('SECRET PROJECT BETA WORKER OUTPUT');
    expect(container!.querySelector('textarea')).toBeNull();
  });

  it('uses single-flight sequential polling so slow hcRead (>3s) settles and renders instead of stalling forever', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    let callCount = 0;
    const { hcReadSpy } = setupBridgeMocks({
      state: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [
          makePm([
            {
              name: 'slow-probe',
              terminal: 't81',
              pane: 'hc:t81',
              status: 'running',
              live_state: 'working',
              kind: 'claude',
              model: 'sonnet',
              started: formatLocalTimestamp(now - 30_000),
            },
          ]),
        ],
        tasks: [],
        events: [],
      },
      terminals: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t81', 'working', { helper: 'slow-probe', 'helper.of': 'pm-alpha' }, 'claude'),
      ],
      hcReadImpl: async () => {
        const n = ++callCount;
        return new Promise((resolve) => {
          window.setTimeout(() => {
            resolve({
              text: `Slow helper screen round #${n}`,
              how: 'screen',
              complete: true,
              why: null,
            });
          }, 3750);
        });
      },
    });

    await mountHarness({ includeHeader: true });

    const pill = container!.querySelector<HTMLButtonElement>('[data-testid="header-helpers-btn"]');
    await act(async () => {
      pill!.click();
    });

    // Call #1 started; still loading at t=3000ms and NO overlapping second hcRead was fired
    expect(hcReadSpy).toHaveBeenCalledTimes(1);
    expect(container!.querySelector('[data-testid="desktop-helper-loading"]')).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(3000);
      await Promise.resolve();
    });
    expect(hcReadSpy).toHaveBeenCalledTimes(1);

    // At t=3750ms, call #1 resolves and renders output (not dropped / not stuck in loading)
    await act(async () => {
      vi.advanceTimersByTime(800);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container!.querySelector('[data-testid="desktop-helper-loading"]')).toBeNull();
    expect(container!.querySelector('[data-testid="desktop-helper-terminal-pre"]')?.textContent).toContain(
      'Slow helper screen round #1',
    );
    expect(hcReadSpy).toHaveBeenCalledTimes(1);

    // 3000ms AFTER call #1 settled, sequential poll #2 fires
    await act(async () => {
      vi.advanceTimersByTime(3000);
      await Promise.resolve();
    });
    expect(hcReadSpy).toHaveBeenCalledTimes(2);
  });

  it('passes agentKey when clicking project A task helper from project B Sidebar Agents list', async () => {
    const now = Date.now();
    localStorage.setItem('dudu.sidebar.agentsOpen', 'true');
    localStorage.setItem('dudu.activeProject', 'pm-beta');

    const alphaTask = makeTask({
      id: 'alpha-42',
      number: 42,
      pm: 'pm-alpha',
      title: 'Verify build pipeline',
      pane: 'hc:t2',
    });
    const alphaPm = makePm([
      {
        name: 'triage-alpha',
        terminal: 't42',
        pane: 'hc:t42',
        status: 'running',
        live_state: 'blocked',
        kind: 'agy',
        model: 'neon',
        for_task: 'alpha-42',
        started: formatLocalTimestamp(now - 30_000),
      },
    ]);
    const betaPm: PmRecord = {
      name: 'pm-beta',
      slug: 'beta',
      project: 'beta',
      display_name: 'Project Beta',
      repo: '/tmp/project-beta',
      pane: 'hc:t90',
      status: 'idle',
      kind: 'claude',
      model: 'sonnet',
      helpers: [],
    };

    const { hcReadSpy } = setupBridgeMocks({
      state: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [alphaPm, betaPm],
        tasks: [alphaTask],
        events: [],
      },
      terminals: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t90', 'idle', { pm: 'beta' }),
        makeTerm('t2', 'working', { task: 'alpha-42' }, 'claude'),
        makeTerm('t42', 'blocked', { helper: 'triage-alpha', 'helper.task': 'alpha-42' }, 'agy'),
      ],
      hcReadImpl: async (addr) => ({
        text: addr === 't42' ? 'Alpha task helper screen via cross-project click' : 'Worker screen',
        how: 'screen',
        complete: true,
        why: null,
      }),
    });

    await mountHarness({ includeHeader: false, includeSidebar: true });

    const agentRows = Array.from(container!.querySelectorAll<HTMLElement>('.dudu-agent-row'));
    const taskHelperRow = agentRows.find((el) => el.textContent?.includes('triage-alpha'));
    expect(taskHelperRow).toBeTruthy();

    await act(async () => {
      taskHelperRow!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(hcReadSpy).toHaveBeenCalledWith('t42', 120);
    expect(container!.textContent).toContain('Alpha task helper screen via cross-project click');
  });

  it('scrolls desktop-helpers-section into view on initial ThreadsIndexView mount when triggered from ProjectHeader while on a detail tab', async () => {
    const now = Date.now();
    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;

    setupBridgeMocks({
      state: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [
          makePm([
            {
              name: 'probe-one',
              terminal: 't41',
              pane: 'hc:t41',
              status: 'running',
              live_state: 'working',
              kind: 'claude',
              model: 'sonnet',
              started: formatLocalTimestamp(now - 60_000),
            },
            {
              name: 'probe-two',
              terminal: 't42',
              pane: 'hc:t42',
              status: 'running',
              live_state: 'working',
              kind: 'claude',
              model: 'sonnet',
              started: formatLocalTimestamp(now - 45_000),
            },
          ]),
        ],
        tasks: [makeTask()],
        events: [],
      },
      terminals: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t2', 'working', { task: 'alpha-42' }),
        makeTerm('t41', 'working', { helper: 'probe-one', 'helper.of': 'pm-alpha' }),
        makeTerm('t42', 'working', { helper: 'probe-two', 'helper.of': 'pm-alpha' }),
      ],
    });

    await mountHarness({ includeHeader: true });

    // Open a helper detail tab so ThreadsIndexView unmounts
    const firstRow = container!.querySelector<HTMLElement>('[data-testid^="desktop-helper-row-"]');
    await act(async () => {
      firstRow!.click();
    });
    expect(container!.querySelector('[data-testid="desktop-helpers-section"]')).toBeNull();
    scrollSpy.mockClear();

    // Click ProjectHeader helpers pill (2 active helpers -> mounts ThreadsIndexView fresh & scrolls to Helpers)
    const headerPill = container!.querySelector<HTMLButtonElement>('[data-testid="header-helpers-btn"]');
    await act(async () => {
      headerPill!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const helpersSection = container!.querySelector('[data-testid="desktop-helpers-section"]');
    expect(helpersSection).toBeTruthy();
    expect(scrollSpy).toHaveBeenCalled();
    expect(scrollSpy.mock.instances).toContain(helpersSection);
  });

  it('does not hijack HelperDetailTab when another helper in the same project reuses the same pane t41', async () => {
    const now = Date.now();
    const stateRef: { current: PmStatePayload } = {
      current: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [
          makePm([
            {
              name: 'first',
              terminal: 't41',
              pane: 'hc:t41',
              status: 'running',
              live_state: 'working',
              kind: 'claude',
              model: 'sonnet',
              summary: 'First helper summary',
              started: formatLocalTimestamp(now - 120_000),
            },
          ]),
        ],
        tasks: [],
        events: [],
      },
    };
    const termsRef: { current: HcTerminal[] } = {
      current: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t41', 'working', { helper: 'first', 'helper.of': 'pm-alpha' }, 'claude'),
      ],
    };

    let triggerLedgerChanged: ((ev: { kind: string; paths: string[] }) => void) | null = null;
    let triggerHcEvent: ((ev: { params?: { terminals?: HcTerminal[] } }) => void) | null = null;
    let phase: 'first' | 'second' = 'first';
    const { hcReadSpy } = setupBridgeMocks({
      state: stateRef.current,
      terminals: termsRef.current,
      hcReadImpl: async () => ({
        text: phase === 'first' ? 'First helper live screen' : 'SECOND HELPER OUTPUT',
        how: 'screen',
        complete: true,
        why: null,
      }),
    });
    vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => stateRef.current);
    vi.spyOn(tauriBridge, 'hcTerminals').mockImplementation(async () => ({
      terminals: termsRef.current,
      machines: [],
      hidden_finished: 0,
    }));
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
      triggerLedgerChanged = cb as (ev: { kind: string; paths: string[] }) => void;
      return () => undefined;
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockImplementation(async (cb) => {
      triggerHcEvent = cb as (ev: { params?: { terminals?: HcTerminal[] } }) => void;
      return () => undefined;
    });

    await mountHarness({ includeHeader: true });

    const pill = container!.querySelector<HTMLButtonElement>('[data-testid="header-helpers-btn"]');
    await act(async () => {
      pill!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container!.querySelector('[data-testid="desktop-helper-title"]')?.textContent).toBe('first');
    const readsBeforeSecond = hcReadSpy.mock.calls.length;

    // Another helper `second` in the SAME project reuses pane `t41` while `first` ended
    phase = 'second';
    stateRef.current = {
      ...stateRef.current,
      pms: [
        makePm([
          {
            name: 'first',
            terminal: 't41',
            pane: 'hc:t41',
            status: 'done',
            kind: 'claude',
            model: 'sonnet',
            summary: 'First helper summary',
            started: formatLocalTimestamp(now - 120_000),
            ended: formatLocalTimestamp(now - 30_000),
          },
          {
            name: 'second',
            terminal: 't41',
            pane: 'hc:t41',
            status: 'running',
            live_state: 'working',
            kind: 'claude',
            model: 'sonnet',
            started: formatLocalTimestamp(now - 10_000),
          },
        ]),
      ],
    };
    termsRef.current = [
      makeTerm('t1', 'idle', { pm: 'alpha' }),
      makeTerm('t41', 'working', { helper: 'second', 'helper.of': 'pm-alpha' }, 'claude'),
    ];
    await act(async () => {
      triggerHcEvent?.({ params: { terminals: termsRef.current } });
      triggerLedgerChanged?.({ kind: 'other', paths: [] });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container!.querySelector('[data-testid="desktop-helper-title"]')?.textContent).toBe('first');
    expect(hcReadSpy.mock.calls.length).toBe(readsBeforeSecond);
    expect(container!.textContent).not.toContain('SECOND HELPER OUTPUT');
    expect(container!.querySelector('[data-testid="desktop-helper-summary-body"]')?.textContent).toContain(
      'First helper summary',
    );
  });

  it('skips hcRead and falls back to summary when ledger marks helper running but terminal is absent from live terminals', async () => {
    const now = Date.now();
    const { hcReadSpy } = setupBridgeMocks({
      state: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [
          makePm([
            {
              name: 'ghost-probe',
              terminal: 't41',
              pane: 'hc:t41',
              status: 'running',
              live_state: 'working',
              kind: 'claude',
              model: 'sonnet',
              summary: 'Ledger fallback summary when live term missing',
              started: formatLocalTimestamp(now - 60_000),
            },
          ]),
        ],
        tasks: [],
        events: [],
      },
      // Note: t41 is NOT in live terminals list
      terminals: [makeTerm('t1', 'idle', { pm: 'alpha' })],
    });

    await mountHarness({ includeHeader: true });

    const pill = container!.querySelector<HTMLButtonElement>('[data-testid="header-helpers-btn"]');
    await act(async () => {
      pill!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(hcReadSpy).not.toHaveBeenCalled();
    expect(container!.querySelector('[data-testid="desktop-helper-summary-body"]')?.textContent).toContain(
      'Ledger fallback summary when live term missing',
    );
    expect(container!.querySelector('[data-testid="desktop-helper-readonly-footer"]')).toBeTruthy();
  });

  it('matches remote helper terminal by full machine-qualified address even when local task t41 precedes peer/t41', async () => {
    const now = Date.now();
    localStorage.setItem('dudu.activeProject', 'peer/pm-remote');
    const remotePm: PmRecord = {
      name: 'pm-remote',
      slug: 'remote',
      project: 'remote',
      display_name: 'Remote Project',
      repo: '/tmp/remote-proj',
      pane: 'hc:t10',
      status: 'idle',
      kind: 'claude',
      model: 'sonnet',
      helpers: [
        {
          name: 'remote-probe',
          terminal: 't41',
          pane: 'hc:t41',
          status: 'running',
          live_state: 'working',
          kind: 'claude',
          model: 'sonnet',
          started: formatLocalTimestamp(now - 40_000),
        },
      ],
    };

    const { hcReadSpy } = setupBridgeMocks({
      state: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [makePm([])],
        tasks: [makeTask({ id: 'local-task', pane: 'hc:t41' })],
        events: [],
      },
      // Local task terminal `t41` deliberately appears BEFORE remote helper `peer/t41`
      terminals: [
        makeTerm('t41', 'working', { task: 'local-task' }, 'claude'),
        makeTerm('t1', 'idle', { pm: 'alpha' }, 'claude'),
        makeTerm('peer/t10', 'idle', { pm: 'remote' }, 'claude'),
        makeTerm('peer/t41', 'working', { helper: 'remote-probe', 'helper.of': 'pm-remote' }, 'claude'),
      ],
      hcReadImpl: async (addr) => ({
        text: addr === 'peer/t41' ? 'Remote peer helper live screen' : 'Wrong local screen',
        how: 'screen',
        complete: true,
        why: null,
      }),
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      peer: {
        home: '/tmp/peer/.dudu',
        lang: 'zh',
        pms: [remotePm],
        tasks: [],
        events: [],
      },
    });

    await mountHarness({ includeHeader: true });

    const pill = container!.querySelector<HTMLButtonElement>('[data-testid="header-helpers-btn"]');
    expect(pill).toBeTruthy();
    await act(async () => {
      pill!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(hcReadSpy).toHaveBeenCalledWith('peer/t41', 120);
    expect(container!.querySelector('[data-testid="desktop-helper-terminal-pre"]')?.textContent).toContain(
      'Remote peer helper live screen',
    );
    expect(container!.querySelector('[data-testid="desktop-helper-readonly-footer"]')).toBeNull();
  });

  it('does not let a late-settling hcRead from old pane t41 clear the new poll timer after helper moves to t42', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const started = formatLocalTimestamp(now - 30_000);
    const stateRef: { current: PmStatePayload } = {
      current: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [
          makePm([
            {
              name: 'movable-probe',
              terminal: 't41',
              pane: 'hc:t41',
              status: 'running',
              live_state: 'working',
              kind: 'claude',
              model: 'sonnet',
              started,
            },
          ]),
        ],
        tasks: [],
        events: [],
      },
    };
    const termsRef: { current: HcTerminal[] } = {
      current: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t41', 'working', { helper: 'movable-probe', 'helper.of': 'pm-alpha' }, 'claude'),
      ],
    };

    let triggerLedgerChanged: ((ev: { kind: string; paths: string[] }) => void) | null = null;
    let triggerHcEvent: ((ev: { params?: { terminals?: HcTerminal[] } }) => void) | null = null;
    let resolveOldT41: ((v: { text: string; how: string; complete: boolean; why: null }) => void) | null =
      null;
    let t42Calls = 0;

    setupBridgeMocks({
      state: stateRef.current,
      terminals: termsRef.current,
      hcReadImpl: async (addr) => {
        if (addr === 't41') {
          return new Promise((resolve) => {
            resolveOldT41 = resolve;
          });
        }
        const n = ++t42Calls;
        return { text: `Pane t42 output #${n}`, how: 'screen', complete: true, why: null };
      },
    });
    vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => stateRef.current);
    vi.spyOn(tauriBridge, 'hcTerminals').mockImplementation(async () => ({
      terminals: termsRef.current,
      machines: [],
      hidden_finished: 0,
    }));
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
      triggerLedgerChanged = cb as (ev: { kind: string; paths: string[] }) => void;
      return () => undefined;
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockImplementation(async (cb) => {
      triggerHcEvent = cb as (ev: { params?: { terminals?: HcTerminal[] } }) => void;
      return () => undefined;
    });

    await mountHarness({ includeHeader: true });

    const pill = container!.querySelector<HTMLButtonElement>('[data-testid="header-helpers-btn"]');
    await act(async () => {
      pill!.click();
    });
    expect(resolveOldT41).toBeTruthy();

    // Same helper moves from t41 to t42 while t41 read is still in-flight
    stateRef.current = {
      ...stateRef.current,
      pms: [
        makePm([
          {
            name: 'movable-probe',
            terminal: 't42',
            pane: 'hc:t42',
            status: 'running',
            live_state: 'working',
            kind: 'claude',
            model: 'sonnet',
            started,
          },
        ]),
      ],
    };
    termsRef.current = [
      makeTerm('t1', 'idle', { pm: 'alpha' }),
      makeTerm('t42', 'working', { helper: 'movable-probe', 'helper.of': 'pm-alpha' }, 'claude'),
    ];
    await act(async () => {
      triggerHcEvent?.({ params: { terminals: termsRef.current } });
      triggerLedgerChanged?.({ kind: 'other', paths: [] });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(t42Calls).toBe(1);
    expect(container!.querySelector('[data-testid="desktop-helper-terminal-pre"]')?.textContent).toContain(
      'Pane t42 output #1',
    );

    // Late t41 response resolves AFTER t42 already scheduled its 3s poll timer
    await act(async () => {
      resolveOldT41?.({ text: 'Stale t41 output', how: 'screen', complete: true, why: null });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Advance 3s: t42's poll timer must still fire (was NOT cleared by late t41 settle)
    await act(async () => {
      vi.advanceTimersByTime(3000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(t42Calls).toBe(2);
    expect(container!.querySelector('[data-testid="desktop-helper-terminal-pre"]')?.textContent).toContain(
      'Pane t42 output #2',
    );
  });

  it('clears active search filter in ThreadsIndexView before scrolling to Helpers when triggered from ProjectHeader', async () => {
    const now = Date.now();
    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;

    setupBridgeMocks({
      state: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [
          makePm([
            {
              name: 'probe-one',
              terminal: 't41',
              pane: 'hc:t41',
              status: 'running',
              live_state: 'working',
              kind: 'claude',
              model: 'sonnet',
              started: formatLocalTimestamp(now - 60_000),
            },
            {
              name: 'probe-two',
              terminal: 't42',
              pane: 'hc:t42',
              status: 'running',
              live_state: 'working',
              kind: 'claude',
              model: 'sonnet',
              started: formatLocalTimestamp(now - 45_000),
            },
          ]),
        ],
        tasks: [makeTask()],
        events: [],
      },
      terminals: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t2', 'working', { task: 'alpha-42' }),
        makeTerm('t41', 'working', { helper: 'probe-one', 'helper.of': 'pm-alpha' }),
        makeTerm('t42', 'working', { helper: 'probe-two', 'helper.of': 'pm-alpha' }),
      ],
    });

    await mountHarness({ includeHeader: true });

    // Type a search query that filters out ALL helpers
    const searchInput = container!.querySelector<HTMLInputElement>('input[type="text"]');
    expect(searchInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(searchInput, 'nomatch-zzz-999');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container!.querySelector('[data-testid="desktop-helpers-section"]')).toBeNull();
    scrollSpy.mockClear();

    // Click ProjectHeader helpers pill -> clears search filter, reveals Helpers section, and scrolls to it
    const headerPill = container!.querySelector<HTMLButtonElement>('[data-testid="header-helpers-btn"]');
    await act(async () => {
      headerPill!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(searchInput!.value).toBe('');
    const helpersSection = container!.querySelector('[data-testid="desktop-helpers-section"]');
    expect(helpersSection).toBeTruthy();
    expect(scrollSpy.mock.instances).toContain(helpersSection);
  });

  it('loadHelperDetailOutput handles remote addresses, file fallback, inline summary fallback, and formatHelperStateLabel', async () => {
    expect(qualifyHelperTerminalAddress('remote-a', 'hc:t7')).toBe('remote-a/t7');
    expect(qualifyHelperTerminalAddress('remote-a', 'remote-a/t7')).toBe('remote-a/t7');

    const baseItem = {
      key: 'helper:pm:t7',
      name: 'remote-probe',
      displayName: 'remote-probe',
      roleLabel: 'Helper',
      actionLabel: '',
      status: 'ended' as const,
      active: false,
      terminalAddress: 'remote-a/t7',
      shortAddress: 'hc:t7',
      taskId: '',
      taskTitle: '',
      taskNumTag: '',
      threadAgentKey: '',
      kind: 'claude',
      modelBadge: 'sonnet',
      started: '',
      ended: '',
      sortMs: 0,
      record: {
        name: 'remote-probe',
        terminal: 't7',
        status: 'timeout',
        result: '/tmp/project-alpha/helpers/pm-alpha/remote-probe.md',
        summary: 'Fallback summary line',
        prompt: 'Check remote node health',
      },
    };

    expect(formatHelperStateLabel(baseItem, 'zh')).toBe('已超时');
    expect(formatHelperStateLabel(baseItem, 'en')).toBe('Timed out');
    expect(helperOutputExcerpt(baseItem)).toBe('Fallback summary line');

    // When hcRead fails and file read fails, gracefully falls back to summary
    const fallbackRes = await loadHelperDetailOutput({
      item: baseItem,
      terminalAddress: 'remote-a/t7',
      machine: 'remote-a',
      hcRead: async () => {
        throw new Error('offline');
      },
      readLocalFileBase64: async () => {
        throw new Error('enoent');
      },
    });
    expect(fallbackRes.error).toBe('');
    expect(fallbackRes.data).toEqual({
      text: 'Fallback summary line',
      source: 'helper-record',
      prompt: 'Check remote node health',
    });
  });

  it('renders structured conversation stream with collapsible tool cards, markdown, copy, load-earlier, and conclusion report for Agent helpers', async () => {
    const now = Date.now();
    const agyHelper: HelperEntry = {
      name: 'collect-sample',
      terminal: 't42',
      pane: 'hc:t42',
      owner: 'pm-alpha',
      project: 'alpha',
      cwd: '/tmp/project-alpha',
      status: 'running',
      live_state: 'working',
      kind: 'agy',
      model: 'gemini-4-neon-medium',
      result: '/tmp/home/.dudu/projects/alpha/helpers/pm/collect-sample.md',
      prompt: 'Collect sample output',
      started: formatLocalTimestamp(now - 90_000),
    };

    const { pmHelperSessionSpy, hcReadSpy } = setupBridgeMocks({
      state: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [makePm([agyHelper])],
        tasks: [makeTask()],
        events: [],
      },
      terminals: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t42', 'working', { helper: 'collect-sample', 'helper.of': 'pm-alpha' }, 'agy'),
      ],
      pmHelperSessionImpl: async (query) => {
        if (query.before === 512) {
          return {
            found: true,
            kind: 'agy',
            id: 'conv-sample',
            items: [
              {
                type: 'user',
                offset: 64,
                at: '2026-12-06T09:46:28Z',
                text: '[Execution Helper collect-sample for pm-alpha]\n\nTask:\nEarlier prompt turn',
              },
            ],
            from: 0,
            earlier: false,
          };
        }
        return {
          found: true,
          kind: 'agy',
          id: 'conv-sample',
          items: [
            {
              type: 'user',
              offset: 512,
              at: '2026-12-06T09:47:00Z',
              text: 'Inspect **sample** output',
            },
            {
              type: 'tool',
              offset: 640,
              at: '2026-12-06T09:47:02Z',
              id: 'call-1',
              name: 'run_command',
              input: 'python3 sample.py collect',
              output: 'Collected 12 traces cleanly',
            },
            {
              type: 'text',
              offset: 780,
              at: '2026-12-06T09:47:10Z',
              text: '已定位根因：**示例字段不兼容**，详见 `sample.py`。',
            },
          ],
          from: 512,
          earlier: true,
        };
      },
      hcReadImpl: async () => ({
        text: 'Antigravity CLI ASCII LOGO SHOULD NOT APPEAR',
        how: 'screen',
        complete: true,
        why: null,
      }),
    });

    await mountHarness({ includeHeader: true });

    const headerPill = container!.querySelector<HTMLButtonElement>('[data-testid="header-helpers-btn"]');
    await act(async () => {
      headerPill!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(pmHelperSessionSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'collect-sample',
        owner: 'pm-alpha',
        kind: 'agy',
        cwd: '/tmp/project-alpha',
      }),
    );
    // Structured transcript succeeded -> raw PTY hcRead is never invoked
    expect(hcReadSpy).not.toHaveBeenCalled();

    const stream = container!.querySelector('[data-testid="desktop-helper-conversation-stream"]');
    expect(stream).toBeTruthy();
    expect(container!.querySelector('[data-testid="desktop-helper-terminal-pre"]')).toBeNull();
    expect(stream!.textContent).not.toContain('Antigravity CLI ASCII LOGO');
    expect(stream!.textContent).toContain('已定位根因');
    expect(stream!.querySelector('strong')?.textContent).toContain('sample');
    expect(stream!.querySelector('code')?.textContent).toBe('sample.py');

    // Tool call group is collapsed by default and expands on click
    const toolToggle = container!.querySelector<HTMLButtonElement>('[data-testid^="helper-tool-toggle-"]');
    expect(toolToggle).toBeTruthy();
    expect(stream!.textContent).not.toContain('Collected 12 traces cleanly');
    await act(async () => {
      toolToggle!.click();
    });
    expect(stream!.textContent).toContain('run_command');
    expect(stream!.textContent).toContain('python3 sample.py collect');
    const detailBtn = stream!.querySelector<HTMLButtonElement>('[data-testid*="-item-expand-0"]');
    expect(detailBtn).toBeTruthy();
    await act(async () => {
      detailBtn!.click();
    });
    expect(stream!.textContent).toContain('Collected 12 traces cleanly');

    // Copy buttons exist for user, assistant, and conclusion report card
    expect(container!.querySelector('[data-testid^="helper-copy-msg-"]')).toBeTruthy();
    expect(container!.querySelector('[data-testid="helper-copy-conclusion-btn"]')).toBeTruthy();
    expect(container!.querySelector('[data-testid="desktop-helper-summary-body"]')?.textContent).toContain(
      'All checks passed.',
    );

    // Live working breathing footer is visible while active & working
    expect(container!.querySelector('[data-testid="helper-working-footer"]')).toBeTruthy();

    // Load earlier turns prepends earlier history cleanly
    const loadEarlierBtn = container!.querySelector<HTMLButtonElement>('[data-testid="helper-load-earlier-btn"]');
    expect(loadEarlierBtn).toBeTruthy();
    await act(async () => {
      loadEarlierBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pmHelperSessionSpy).toHaveBeenCalledWith(expect.objectContaining({ before: 512 }));
    expect(stream!.textContent).toContain('Earlier prompt turn');
  });

  it('falls back cleanly to sanitized terminal output for shell helpers and enforces non-clipping top bar styles', async () => {
    const now = Date.now();
    const shellHelper: HelperEntry = {
      name: 'very-long-shell-helper-name-that-must-truncate-without-clipping-refresh',
      terminal: 't91',
      pane: 'hc:t91',
      status: 'running',
      live_state: 'working',
      kind: 'shell',
      prompt: 'Run shell script',
      started: formatLocalTimestamp(now - 30_000),
    };

    const { pmHelperSessionSpy, hcReadSpy } = setupBridgeMocks({
      state: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [makePm([shellHelper])],
        tasks: [makeTask()],
        events: [],
      },
      terminals: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t91', 'working', { helper: shellHelper.name, 'helper.of': 'pm-alpha' }, 'zsh'),
      ],
      hcReadImpl: async () => ({
        text: `\x1b[32mStarting job\x1b[0m\n${'_'.repeat(96)}\nDone line 1`,
        how: 'screen',
        complete: true,
        why: null,
      }),
    });

    await mountHarness({ includeHeader: true });

    const headerPill = container!.querySelector<HTMLButtonElement>('[data-testid="header-helpers-btn"]');
    await act(async () => {
      headerPill!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Shell kind skips pmHelperSession and uses sanitized hcRead terminal output
    expect(pmHelperSessionSpy).not.toHaveBeenCalled();
    expect(hcReadSpy).toHaveBeenCalledWith('t91', 120);

    const pre = container!.querySelector<HTMLElement>('[data-testid="desktop-helper-terminal-pre"]');
    expect(pre).toBeTruthy();
    expect(pre!.textContent).toContain('Starting job');
    expect(pre!.textContent).not.toContain('\x1b[');
    expect(pre!.textContent).not.toContain('_'.repeat(40));
    expect(pre!.textContent).toContain('_'.repeat(28));

    // Top bar layout invariants preventing Refresh button clipping on narrow panes
    const rootEl = container!.querySelector<HTMLElement>('[data-testid="desktop-helper-detail"]');
    const headerRow = container!.querySelector<HTMLElement>('[data-testid="desktop-helper-header-row"]');
    const titleEl = container!.querySelector<HTMLElement>('[data-testid="desktop-helper-title"]');
    const refreshBtn = container!.querySelector<HTMLElement>('[data-testid="desktop-helper-refresh-btn"]');
    expect(rootEl!.style.minWidth).toMatch(/^0(?:px)?$/);
    expect(rootEl!.style.width).toBe('100%');
    expect(headerRow!.style.minWidth).toMatch(/^0(?:px)?$/);
    expect(headerRow!.style.width).toBe('100%');
    expect(titleEl!.style.minWidth).toMatch(/^0(?:px)?$/);
    expect(titleEl!.style.overflow).toBe('hidden');
    expect(titleEl!.style.textOverflow).toBe('ellipsis');
    expect(titleEl!.style.whiteSpace).toBe('nowrap');
    expect(refreshBtn!.style.flexShrink).toBe('0');
    expect(refreshBtn!.style.whiteSpace).toBe('nowrap');
  });

  it('sanitizes terminal text, classifies agent vs shell helpers, and loads helper transcripts inside ThreadDetailTab', async () => {
    expect(sanitizeHelperTerminalText(`\x1b[1;34mHello\x1b[0m\n${'─'.repeat(80)}\nfoo_bar ~tilde~`)).toBe(
      `Hello\n${'─'.repeat(28)}\nfoo_bar ~tilde~`,
    );

    const shellItem = {
      key: 'helper:pm:t1',
      name: 'sh-job',
      displayName: 'sh-job',
      roleLabel: 'Helper',
      actionLabel: '',
      status: 'working' as const,
      active: true,
      terminalAddress: 't1',
      shortAddress: 'hc:t1',
      taskId: '',
      taskTitle: '',
      taskNumTag: '',
      threadAgentKey: '',
      kind: 'bash',
      modelBadge: '',
      started: '',
      ended: '',
      sortMs: 0,
      record: { name: 'sh-job', terminal: 't1', status: 'running', kind: 'bash' },
    };
    expect(isAgentHelperItem(shellItem)).toBe(false);
    expect(buildHelperSessionQuery({ item: shellItem })).toBeNull();

    // ThreadDetailTab's loadThreadAgentSession also uses pmHelperSession for task-attached agent helpers
    const task = {
      ...makeTask(),
      helpers: [
        {
          name: 'triage-build',
          terminal: 't42',
          status: 'running',
          kind: 'claude',
          owner: 'alpha-42',
          cwd: '/tmp/project-alpha',
        },
      ],
    };
    const sel = resolveThreadAgentSelection({
      task,
      sourceTaskId: 'alpha-42',
      terminals: [
        makeTerm('t42', 'working', { helper: 'triage-build', 'helper.task': 'alpha-42' }, 'claude'),
      ],
      lang: 'zh',
      selectedAgentKey: 'helper:alpha-42:t42',
    });
    expect(sel.mode).toBe('helper');
    const hcReadMock = vi.fn();
    const loaded = await loadThreadAgentSession(
      {
        pmProjectQuery: vi.fn(),
        hcRead: hcReadMock,
        pmHelperSession: async () => ({
          found: true,
          kind: 'claude',
          id: 'sess-helper-42',
          items: [
            { type: 'user', text: 'Triage alpha-42' },
            { type: 'text', text: 'Found flaky timer.' },
          ],
          from: 0,
          earlier: false,
        }),
      },
      sel,
      { projectSlug: 'alpha', repo: '/tmp/project-alpha' },
    );
    expect(loaded.source).toBe('transcript');
    expect(loaded.items).toHaveLength(2);
    expect(hcReadMock).not.toHaveBeenCalled();
  });

  it('does not render an uncreated result file path as a Conclusion Report card and renders all questions in multi-question cards', async () => {
    const now = Date.now();
    const resultPath = '/tmp/home/.dudu/projects/alpha/helpers/pm/pending-report.md';
    const liveHelper: HelperEntry = {
      name: 'multi-q-helper',
      terminal: 't61',
      pane: 'hc:t61',
      owner: 'pm-alpha',
      project: 'alpha',
      cwd: '/tmp/project-alpha',
      status: 'running',
      live_state: 'working',
      kind: 'claude',
      model: 'sonnet',
      result: resultPath,
      summary: '',
      prompt: 'Clarify deployment choices',
      started: formatLocalTimestamp(now - 20_000),
    };

    setupBridgeMocks({
      state: {
        home: '/tmp/home/.dudu',
        lang: 'zh',
        pms: [makePm([liveHelper])],
        tasks: [makeTask()],
        events: [],
      },
      terminals: [
        makeTerm('t1', 'idle', { pm: 'alpha' }),
        makeTerm('t61', 'working', { helper: 'multi-q-helper', 'helper.of': 'pm-alpha' }, 'claude'),
      ],
      pmHelperSessionImpl: async () => ({
        found: true,
        kind: 'claude',
        id: 'sess-multi-q',
        items: [
          {
            type: 'user',
            offset: 10,
            text: '[Helper multi-q-helper for pm-alpha]\n\nTask:\nClarify deployment choices',
          },
          {
            type: 'tool',
            offset: 120,
            id: 'ask-1',
            name: 'AskUserQuestion',
            questions: [
              {
                header: 'Target environment',
                question: 'Which environment should we verify first?',
                multiSelect: false,
                options: [
                  { label: 'Staging', description: 'Run against staging cluster' },
                  { label: 'Canary', description: 'Run against canary slice' },
                ],
              },
              {
                header: 'Checks to include',
                question: 'Which suites should be included?',
                multiSelect: true,
                options: [
                  { label: 'Smoke', description: 'Fast health checks' },
                  { label: 'Regression', description: 'Full API matrix' },
                ],
              },
            ],
            output: 'Selected: Staging + Smoke',
          },
        ],
        from: 0,
        earlier: false,
      }),
      // Result file has NOT been created on disk yet
      readLocalFileBase64Impl: async () => {
        throw new Error('ENOENT: no such file');
      },
    });

    await mountHarness({ includeHeader: true });

    const headerPill = container!.querySelector<HTMLButtonElement>('[data-testid="header-helpers-btn"]');
    await act(async () => {
      headerPill!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const stream = container!.querySelector('[data-testid="desktop-helper-conversation-stream"]');
    expect(stream).toBeTruthy();

    // 1) Uncreated result file path MUST NOT render a fake Conclusion Report card
    expect(container!.querySelector('[data-testid="desktop-helper-summary-body"]')).toBeNull();
    expect(container!.textContent).not.toContain(resultPath);

    // 2) Multi-question card renders ALL questions, options, multi-select badge, and output
    const qItems = container!.querySelectorAll('[data-testid^="helper-question-item-"]');
    expect(qItems).toHaveLength(2);
    expect(qItems[0].textContent).toContain('1/2');
    expect(qItems[0].textContent).toContain('Target environment');
    expect(qItems[0].textContent).toContain('Which environment should we verify first?');
    expect(qItems[0].textContent).toContain('Staging');
    expect(qItems[0].textContent).toContain('Canary');
    expect(qItems[1].textContent).toContain('2/2');
    expect(qItems[1].textContent).toContain('Checks to include');
    expect(qItems[1].textContent).toContain('多选');
    expect(qItems[1].textContent).toContain('Which suites should be included?');
    expect(qItems[1].textContent).toContain('Smoke');
    expect(qItems[1].textContent).toContain('Regression');
    expect(container!.querySelector('[data-testid^="helper-question-output-"]')?.textContent).toContain(
      'Selected: Staging + Smoke',
    );

    // 3) Unit check: loadHelperDetailOutput never surfaces uncreated result file path as text
    const uncreatedRes = await loadHelperDetailOutput({
      item: {
        key: 'helper:pm:t61',
        name: 'multi-q-helper',
        displayName: 'multi-q-helper',
        roleLabel: 'Helper',
        actionLabel: '',
        status: 'ended',
        active: false,
        terminalAddress: '',
        shortAddress: '',
        taskId: '',
        taskTitle: '',
        taskNumTag: '',
        threadAgentKey: '',
        kind: 'claude',
        modelBadge: 'sonnet',
        started: '',
        ended: '',
        sortMs: 0,
        record: { ...liveHelper, status: 'done', summary: '' },
      },
      terminalAddress: '',
      hcRead: async () => ({ text: '', how: 'screen', complete: true, why: null }),
      readLocalFileBase64: async () => {
        throw new Error('ENOENT');
      },
    });
    expect(uncreatedRes.error).toBe('');
    expect(uncreatedRes.data?.text).toBe('');
    expect(uncreatedRes.data?.conclusionText).toBeUndefined();
  });

  it('strips remote machine prefix from owner/taskId for hc-label-only remote helpers so transcript lookup matches source task id', async () => {
    expect(stripRemoteOwnerPrefix('peer/sample-42', 'peer')).toBe('sample-42');
    expect(stripRemoteOwnerPrefix('peer/pm-sample', 'peer')).toBe('pm-sample');
    expect(stripRemoteOwnerPrefix('sample-42', 'peer')).toBe('sample-42');

    const remoteLabelOnlyItem = {
      key: 'helper:peer/sample-42:peer/t88',
      name: 'remote-triage',
      displayName: 'remote-triage',
      roleLabel: 'Helper',
      actionLabel: '',
      status: 'working' as const,
      active: true,
      terminalAddress: 'peer/t88',
      shortAddress: 'hc:t88',
      taskId: 'peer/sample-42',
      taskTitle: 'Remote task',
      taskNumTag: '#42',
      threadAgentKey: 'helper:peer/sample-42:peer/t88',
      kind: 'claude',
      modelBadge: 'sonnet',
      started: '',
      ended: '',
      sortMs: 0,
      record: null,
    };

    const query = buildHelperSessionQuery({
      item: remoteLabelOnlyItem,
      projectSlug: 'peer/sample',
      repo: '/srv/sample',
      machine: 'peer',
    });
    expect(query).toMatchObject({
      name: 'remote-triage',
      owner: 'sample-42',
      project: 'sample',
      kind: 'claude',
      machine: 'peer',
    });

    const pmHelperSessionMock = vi.fn(async (q: HelperSessionQuery): Promise<HelperSessionResponse> => {
      if (q.owner === 'sample-42' && q.machine === 'peer') {
        return {
          found: true,
          kind: 'claude',
          id: 'sess-remote-42',
          items: [
            { type: 'user', text: '[Helper remote-triage for sample-42]\n\nTask:\nInspect remote' },
            { type: 'text', text: 'Remote transcript matched cleanly.' },
          ],
          from: 0,
          earlier: false,
        };
      }
      return { found: false, reason: 'no_transcript', items: [], from: 0, earlier: false };
    });

    const loaded = await loadHelperDetailOutput({
      item: remoteLabelOnlyItem,
      terminalAddress: 'peer/t88',
      machine: 'peer',
      projectSlug: 'peer/sample',
      repo: '/srv/sample',
      pmHelperSession: pmHelperSessionMock,
      hcRead: vi.fn(),
    });
    expect(loaded.error).toBe('');
    expect(loaded.data?.source).toBe('transcript');
    expect(loaded.data?.items).toHaveLength(2);
    expect(pmHelperSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'sample-42', project: 'sample', machine: 'peer' }),
    );

    // Also verify ThreadDetailTab's loadThreadAgentSession strips remote host prefix when helperRecord is absent
    const remoteTask: TaskRecord = {
      ...makeTask(),
      id: 'peer/sample-42',
      sourceId: 'sample-42',
      machine: 'peer',
      helpers: [],
    };
    const sel = resolveThreadAgentSelection({
      task: remoteTask,
      sourceTaskId: 'sample-42',
      terminals: [
        makeTerm('peer/t88', 'working', { helper: 'remote-triage', 'helper.task': 'sample-42' }, 'claude'),
      ],
      lang: 'zh',
      machine: 'peer',
      selectedAgentKey: 'helper:peer/sample-42:peer/t88',
    });
    expect(sel.mode).toBe('helper');
    const threadLoaded = await loadThreadAgentSession(
      {
        pmProjectQuery: vi.fn(),
        hcRead: vi.fn(),
        pmHelperSession: pmHelperSessionMock,
      },
      sel,
      { machine: 'peer', projectSlug: 'peer/sample', repo: '/srv/sample' },
    );
    expect(threadLoaded.source).toBe('transcript');
    expect(threadLoaded.items).toHaveLength(2);
  });

  it('normalizes helper kinds containing command flags or executable paths and fails closed on unknown/shell commands', async () => {
    expect(normalizeHelperKind('agy --flag --model synthetic-a')).toBe('agy');
    expect(normalizeHelperKind('/usr/local/bin/agy --flag')).toBe('agy');
    expect(normalizeHelperKind("'/opt/My Tools/antigravity' --flag")).toBe('agy');
    expect(normalizeHelperKind('claude --flag --model synthetic-b')).toBe('claude');
    expect(normalizeHelperKind('"/opt/bin/claude-code" --flag')).toBe('claude');
    expect(normalizeHelperKind('C:\\Tools\\codex.exe --flag')).toBe('codex');
    expect(normalizeHelperKind('/usr/bin/openai-codex --flag')).toBe('codex');
    expect(normalizeHelperKind('/usr/local/bin/pi --flag')).toBe('pi');

    expect(isAgentHelperKind('agy --flag --model synthetic-a')).toBe(true);
    expect(isAgentHelperKind('/usr/local/bin/claude --flag')).toBe(true);
    expect(isAgentHelperKind('C:\\Tools\\codex.cmd --flag')).toBe(true);

    // Fail-closed: unknown CLI and shell wrappers carrying agent flags must NOT be treated as agent kinds
    expect(normalizeHelperKind('unknown-cli --model agy')).toBe('unknown-cli');
    expect(normalizeHelperKind('/usr/local/bin/')).toBe('/usr/local/bin/');
    expect(isAgentHelperKind('unknown-cli --model agy')).toBe(false);
    expect(isAgentHelperKind('agy-custom --flag')).toBe(false);
    expect(isAgentHelperKind('--model agy')).toBe(false);
    expect(isShellHelperKind('/bin/zsh -i')).toBe(true);
    expect(isShellHelperKind("/usr/bin/bash -lc 'agy --flag'")).toBe(true);
    expect(isAgentHelperKind("/usr/bin/bash -lc 'agy --flag'")).toBe(false);

    const flaggedHelperItem = {
      key: 'helper:pm:flagged-1',
      name: 'flagged-probe',
      displayName: 'flagged-probe',
      roleLabel: 'Helper',
      actionLabel: 'Checking',
      status: 'working' as const,
      active: true,
      terminalAddress: 't91',
      shortAddress: 't91',
      taskId: '',
      taskTitle: '',
      taskNumTag: '',
      threadAgentKey: '',
      kind: '/usr/local/bin/agy --flag --model synthetic-a',
      modelBadge: 'Agy',
      started: '2026-12-07 02:00:00',
      ended: '',
      sortMs: Date.now(),
      record: {
        name: 'flagged-probe',
        terminal: 't91',
        status: 'running',
        owner: 'pm-alpha',
        project: 'alpha',
        kind: 'agy --flag --model synthetic-a',
        session: {
          kind: '"/opt/bin/agy" --flag',
          id: 'conv-flagged-1',
        },
      },
    };
    expect(isAgentHelperItem(flaggedHelperItem)).toBe(true);
    const query = buildHelperSessionQuery({
      item: flaggedHelperItem,
      projectSlug: 'alpha',
      repo: '/tmp/alpha',
    });
    expect(query?.kind).toBe('agy');
    expect(query?.session?.kind).toBe('agy');

    const shellWrappedItem = {
      ...flaggedHelperItem,
      key: 'helper:pm:shell-wrap',
      kind: "/usr/bin/bash -lc 'agy --flag'",
      record: {
        name: 'shell-wrap',
        terminal: 't92',
        status: 'running',
        owner: 'pm-alpha',
        project: 'alpha',
        kind: "/usr/bin/bash -lc 'agy --flag'",
      },
    };
    expect(isAgentHelperItem(shellWrappedItem)).toBe(false);
    expect(buildHelperSessionQuery({ item: shellWrappedItem, projectSlug: 'alpha' })).toBeNull();
  });
});
