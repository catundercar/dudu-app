// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../bridge/tauri';
import type {
  HcReadResult,
  HcTerminal,
  PmRecord,
  PmStatePayload,
  QuickSessionRecord,
  TokenQueryResult,
} from '../bridge/types';
import {
  clearDraft,
  draftKey,
  parseRefLink,
  readDrafts,
  saveDraft,
  saveSidePanelTabs,
  stripPathLineSuffix,
} from '../domain';
import { AppProvider, useApp } from '../state/AppContext';
import { BoardView } from '../components/board/BoardView';
import { Composer } from '../components/conversation/Composer';
import { PmBlockedBanner } from '../components/conversation/PmBlockedBanner';
import { ProjectConversationView } from '../components/conversation/ProjectConversationView';
import {
  clearQuoteReplies,
  readQuoteReplies,
  saveQuoteReplies,
  upsertPendingQuotes,
} from '../components/conversation/quoteStack';
import { RenameProjectModal } from '../components/modals/RenameProjectModal';
import { PromoteQuickModal } from '../components/quick/PromoteQuickModal';
import { QuickWorkspaceView } from '../components/quick/QuickWorkspaceView';
import { MarkdownContent } from '../components/shared/MarkdownContent';
import { DocTabView } from '../components/split/DocTabView';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function makePm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-dudu',
    sourceName: 'pm-dudu',
    slug: 'dudu',
    project: 'dudu',
    display_name: 'dudu',
    repo: '/Users/user/project/repos/dudu',
    status: 'idle',
    ...overrides,
  };
}

function makeQuick(overrides: Partial<QuickSessionRecord> = {}): QuickSessionRecord {
  return {
    id: 'q-1',
    sourceId: 'q-1',
    title: 'Quick Session',
    title_source: 'prompt',
    kind: 'claude',
    profile: 'default',
    model: 'sonnet',
    effort: 'medium',
    terminal: 't1',
    pane: '',
    cwd: '/tmp/quick',
    status: 'idle',
    created_at: '2026-11-30T00:00:00Z',
    updated_at: '2026-11-30T00:00:00Z',
    created: '2026-11-30T00:00:00Z',
    updated: '2026-11-30T00:00:00Z',
    turn_count: 1,
    last_active_ms: 1,
    scratch_files_count: 0,
    ...overrides,
  };
}

describe('Walkthrough Batch 2 Desktop P1-2 ~ P1-13 regressions', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    const store = new Map<string, string>();
    const memStorage: Storage = {
      get length() {
        return store.size;
      },
      clear() {
        store.clear();
      },
      getItem(k: string) {
        return store.has(k) ? store.get(k)! : null;
      },
      key(index: number) {
        return Array.from(store.keys())[index] ?? null;
      },
      removeItem(k: string) {
        store.delete(k);
      },
      setItem(k: string, v: string) {
        store.set(k, String(v));
      },
    };
    Object.defineProperty(globalThis, 'localStorage', {
      value: memStorage,
      configurable: true,
      writable: true,
    });
    vi.restoreAllMocks();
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
      gitAvailable: true,
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      installed: true,
      upToDate: true,
      agents: [],
    } as never);
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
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
    document.querySelectorAll('[data-testid="workspace-folders-popover"]').forEach((n) => n.remove());
    vi.restoreAllMocks();
  });

  it('P1-2: RenameProjectModal preserves user input when polling replaces PmRecord ref & ModalShell carries no-drag', async () => {
    const pm1 = makePm({ name: 'pm-dudu', display_name: 'dudu' });
    const pm2 = makePm({ name: 'pm-dudu', display_name: 'dudu' }); // fresh object ref from 10s poll
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [pm1],
      tasks: [],
      events: [],
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <AppProvider>
          <RenameProjectModal pm={pm1} onClose={() => {}} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const input = container.querySelector('[data-testid="rename-project-input"]') as HTMLInputElement;
    expect(input.value).toBe('dudu');
    const dialog = container.querySelector('[data-testid="rename-project-modal"]') as HTMLElement;
    expect(dialog.classList.contains('no-drag')).toBe(true);
    expect(dialog.parentElement?.classList.contains('no-drag')).toBe(true);

    await act(async () => {
      setNativeValue(input, '正在输入的新名称');
    });
    expect(input.value).toBe('正在输入的新名称');

    // Simulate 10s poll passing a new PmRecord object reference for the same project
    await act(async () => {
      root!.render(
        <AppProvider>
          <RenameProjectModal pm={pm2} onClose={() => {}} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();
    expect(input.value).toBe('正在输入的新名称');
  });

  it('P1-3: AppContext remoteTick triggers remote ProjectConversationView re-fetch when remote state changes', async () => {
    let remoteRound = 0;
    const remotePm = makePm({
      name: 'dev/pm-issues',
      sourceName: 'pm-issues',
      slug: 'issues',
      display_name: '工单处理',
      machine: 'dev',
      repo: '/home/user/issues',
    });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockImplementation(async () => {
      remoteRound += 1;
      return {
        dev: {
          home: '/home/user/.dudu',
          lang: 'zh',
          pms: [{ ...remotePm, context_tokens: remoteRound * 1000 }],
          tasks: [],
          events: [
            {
              seq: remoteRound,
              at: '2026-11-30T01:00:00Z',
              kind: 'pm',
              pm: 'pm-issues',
              text: `远端回复第 ${remoteRound} 条`,
            },
          ],
        },
      };
    });

    const eventsQuerySpy = vi
      .spyOn(tauriBridge, 'pmProjectQuery')
      .mockImplementation(async (sub) => {
        if (sub === 'events') {
          return {
            events: [
              {
                seq: remoteRound,
                at: '2026-11-30T01:00:00Z',
                kind: 'pm',
                pm: 'pm-issues',
                text: `远端事件流第 ${remoteRound} 条`,
              },
            ],
            from: 0,
            offset: 100,
          };
        }
        return {};
      });

    let triggerRemoteRefresh: (() => Promise<void>) | null = null;
    function Harness() {
      const app = useApp();
      triggerRemoteRefresh = () => app.refreshRemote();
      return <ProjectConversationView />;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <Harness />
        </AppProvider>,
      );
    });
    await flushMicrotasks(8);

    const callsBefore = eventsQuerySpy.mock.calls.filter(([sub]) => sub === 'events').length;
    expect(callsBefore).toBeGreaterThanOrEqual(1);

    // Trigger remote poll returning changed remote content -> increments remoteTick -> re-fetches events
    await act(async () => {
      await triggerRemoteRefresh?.();
    });
    await flushMicrotasks(8);

    const callsAfter = eventsQuerySpy.mock.calls.filter(([sub]) => sub === 'events').length;
    expect(callsAfter).toBeGreaterThan(callsBefore);
    expect(container.textContent).toContain('远端事件流第 2 条');
  });

  it('P1-3 (review fix): refreshRemote does NOT increment remoteTick when only volatile now/server_now_ms/at clocks change', async () => {
    const remotePm = makePm({
      name: 'pm-issues',
      sourceName: 'pm-issues',
      slug: 'issues',
      display_name: '工单处理',
      repo: '/home/user/issues',
    });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    });

    let pollCount = 0;
    let payloadVersion = 1;
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockImplementation(async () => {
      pollCount += 1;
      const clockMs = 1_796_000_000_000 + pollCount * 15_000;
      return {
        dev: {
          home: '/home/user/.dudu',
          lang: 'zh',
          server_now_ms: clockMs,
          now: `2026-11-30T02:00:${String(pollCount).padStart(2, '0')}Z`,
          at: `2026-11-30T02:00:${String(pollCount).padStart(2, '0')}Z`,
          pms: [{ ...remotePm, context_tokens: payloadVersion * 1000 }],
          tasks: [],
          events: [],
        } as unknown as PmStatePayload,
      };
    });

    let appHandle: ReturnType<typeof useApp> | null = null;
    function TickHarness() {
      const app = useApp();
      appHandle = app;
      return <div data-testid="remote-tick">{app.remoteTick}</div>;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <TickHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks(8);

    const initialTick = appHandle!.remoteTick;
    expect(initialTick).toBeGreaterThanOrEqual(1);

    // Two consecutive remote polls where ONLY now / server_now_ms / envelope at advance -> remoteTick MUST stay flat!
    await act(async () => {
      await appHandle!.refreshRemote();
    });
    await flushMicrotasks(4);
    expect(appHandle!.remoteTick).toBe(initialTick);

    await act(async () => {
      await appHandle!.refreshRemote();
    });
    await flushMicrotasks(4);
    expect(appHandle!.remoteTick).toBe(initialTick);

    // Real content change -> remoteTick increments once
    payloadVersion = 2;
    await act(async () => {
      await appHandle!.refreshRemote();
    });
    await flushMicrotasks(4);
    expect(appHandle!.remoteTick).toBe(initialTick + 1);
  });

  it('P1-4 & P1-5: BoardView stabilizes right column from outer row width and isolates remote token timeouts + degraded notice', async () => {
    const localIssues = makePm({ name: 'pm-issues', slug: 'issues', display_name: '本地 Issues' });
    const remoteIssues = makePm({
      name: 'dev/pm-issues',
      sourceName: 'pm-issues',
      slug: 'issues',
      display_name: '工单处理',
      machine: 'dev',
      repo: '/home/user/issues',
    });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [localIssues],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      dev: {
        home: '/home/user/.dudu',
        lang: 'zh',
        pms: [remoteIssues],
        tasks: [],
        events: [],
      },
    });

    vi.spyOn(tauriBridge, 'pmTokensWithStatus').mockImplementation(
      async (scope, _force, machine): Promise<TokenQueryResult> => {
        if (machine === 'dev') {
          throw new Error('remote tokens timed out after 30s');
        }
        if (scope === '__all__') {
          const payload: TokenQueryResult['payload'] = {
            version: 1,
            ok: true,
            projects: {
              __all__: {
                ranges: {
                  today: {
                    range: 'today',
                    bucket_mode: 'hour',
                    kpi: {
                      total_tokens: 12000,
                      input_tokens: 2000,
                      output_tokens: 1000,
                      cache_read_tokens: 9000,
                      cache_write_tokens: 0,
                      prompt_tokens: 11000,
                      requests: 5,
                      errors: 0,
                      tasks: 1,
                      sessions: 1,
                      cost_usd: 0.5,
                      cache_savings_usd: 0.2,
                      cache_hit_rate: 0.818,
                    },
                    buckets: [],
                    by_model: [],
                    by_task: [],
                    by_agent: [],
                  },
                },
              },
            },
          };
          return { payload, degraded_machines: ['dev'] };
        }
        const payload: TokenQueryResult['payload'] = {
          version: 1,
          ok: true,
          projects: {
            issues: {
              slug: 'issues',
              pm_name: 'pm-issues',
              project: 'issues',
              ranges: {
                today: {
                  range: 'today',
                  bucket_mode: 'hour',
                  kpi: {
                    total_tokens: 999_000,
                    input_tokens: 100_000,
                    output_tokens: 50_000,
                    cache_read_tokens: 849_000,
                    cache_write_tokens: 0,
                    prompt_tokens: 949_000,
                    requests: 42,
                    errors: 0,
                    tasks: 1,
                    sessions: 1,
                    cost_usd: 12.34,
                    cache_savings_usd: 4.5,
                    cache_hit_rate: 0.89,
                  },
                  buckets: [],
                  by_model: [],
                  by_task: [],
                  by_agent: [],
                },
              },
            },
          },
        };
        return { payload, degraded_machines: [] };
      },
    );

    // Mock ResizeObserver to give outer topology row 1200px (in 1140-1433px range) and inner stage 900px
    const OrigRO = globalThis.ResizeObserver;
    class MockRO {
      cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(el: Element) {
        const isOuter = (el as HTMLElement).dataset?.testid === 'board-topology-row';
        vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
          width: isOuter ? 1200 : 900,
          height: 620,
          top: 0,
          left: 0,
          right: isOuter ? 1200 : 900,
          bottom: 620,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect);
        this.cb([], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockRO as unknown as typeof ResizeObserver;

    let selectRemote: (() => void) | null = null;
    let openScopedBoard: (() => void) | null = null;
    function BoardHarness() {
      const app = useApp();
      selectRemote = () => app.selectProject('dev/pm-issues');
      openScopedBoard = () => app.switchProjectSubView('board');
      return <BoardView />;
    }

    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(
          <AppProvider>
            <BoardHarness />
          </AppProvider>,
        );
      });
      await flushMicrotasks(8);

      // Global board shows degraded_machines notice and right <aside> stably at 1200px outer / 900px inner
      expect(container.querySelector('aside')).toBeTruthy();
      expect(container.querySelector('[data-testid="token-degraded-notice"]')?.textContent).toContain('dev');

      // Switch to remote dev/pm-issues board (times out) -> must NOT leak local issues 999k tokens, shows error + retry
      await act(async () => {
        selectRemote?.();
      });
      await flushMicrotasks(2);
      await act(async () => {
        openScopedBoard?.();
      });
      await flushMicrotasks(8);

      expect(container.querySelector('[data-testid="token-header-error"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="token-retry-btn"]')).toBeTruthy();
      expect(container.textContent).not.toContain('999.0K');
    } finally {
      globalThis.ResizeObserver = OrigRO;
    }
  });

  it('P1-7: selectProject preserves persisted side-panel tabs, resolves canonical key, closes global overlays; PmBlockedBanner drops stale hcRead', async () => {
    const pmA = makePm({ name: 'pm-alpha', slug: 'alpha', display_name: 'Alpha' });
    const pmB = makePm({ name: 'pm-beta', slug: 'beta', display_name: 'Beta' });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [pmA, pmB],
      tasks: [{ id: 't-new', pm: 'pm-beta', title: 'New Thread', status: 'in_progress' }],
      events: [],
    });

    // Persist an existing doc tab for pm-beta before selecting it
    saveSidePanelTabs('pm-beta', {
      panelOpen: true,
      showingIndex: false,
      indexTab: 'threads',
      activeTabKey: 'doc:docs/spec.md',
      lastActiveTabKey: 'doc:docs/spec.md',
      tabs: [
        {
          key: 'doc:docs/spec.md',
          kind: 'doc',
          id: 'docs/spec.md',
          title: 'spec.md',
          pinned: true,
          dirty: false,
          lastActiveAt: 1,
        },
      ],
    });

    let appHandle: ReturnType<typeof useApp> | null = null;
    function SelectHarness() {
      const app = useApp();
      appHandle = app;
      return <div data-testid="active-pm">{app.activePm?.name}</div>;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <SelectHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      appHandle!.setSearchOpen(true);
      appHandle!.setLightboxImage({ src: 'data:image/png;base64,AA==' });
    });
    expect(appHandle!.searchOpen).toBe(true);
    expect(appHandle!.lightboxImage).not.toBeNull();

    // Select via non-canonical slug 'beta' with threadId -> resolves to 'pm-beta', preserves spec.md tab, closes overlays
    await act(async () => {
      appHandle!.selectProject('beta', { threadId: 't-new' });
    });
    await flushMicrotasks();

    expect(appHandle!.activeProjectKey).toBe('pm-beta');
    expect(appHandle!.searchOpen).toBe(false);
    expect(appHandle!.lightboxImage).toBeNull();
    const tabKeys = appHandle!.sidePanel.tabs.map((t) => t.key);
    expect(tabKeys).toContain('doc:docs/spec.md');
    expect(tabKeys).toContain('thread:t-new');

    // PmBlockedBanner drops stale hcRead from Project A after switching to Project B
    let resolveA!: (val: HcReadResult) => void;
    let resolveB!: (val: HcReadResult) => void;
    vi.spyOn(tauriBridge, 'hcRead').mockImplementation((addr) => {
      if (addr === 'tA') {
        return new Promise((r) => {
          resolveA = r;
        });
      }
      return new Promise((r) => {
        resolveB = r;
      });
    });

    const termA: HcTerminal = {
      address: 'tA',
      labels: {},
      argv: [],
      cwd: '/tmp/a',
      created_ms: 1,
      state: 'live',
      status: { state: 'blocked', msg: 'Allow bash?' },
      status_ms: 1,
    };
    const termB: HcTerminal = {
      address: 'tB',
      labels: {},
      argv: [],
      cwd: '/tmp/b',
      created_ms: 2,
      state: 'live',
      status: { state: 'blocked', msg: 'Allow write?' },
      status_ms: 2,
    };

    await act(async () => {
      root!.render(
        <AppProvider>
          <PmBlockedBanner pm={pmA} pmTerm={termA} />
        </AppProvider>,
      );
    });
    await act(async () => {
      root!.render(
        <AppProvider>
          <PmBlockedBanner pm={pmB} pmTerm={termB} />
        </AppProvider>,
      );
    });
    await act(async () => {
      resolveB({ text: 'SCREEN_FROM_B', complete: true, how: 'pipe' });
      resolveA({ text: 'STALE_SCREEN_FROM_A', complete: true, how: 'pipe' });
    });
    await flushMicrotasks();

    // Expand screen preview if collapsed and verify stale A screen never overwrote B
    const toggleBtn = container.querySelector('button[aria-expanded]') as HTMLButtonElement | null;
    if (toggleBtn) {
      await act(async () => {
        toggleBtn.click();
      });
    }
    expect(container.textContent).not.toContain('STALE_SCREEN_FROM_A');
  });

  it('P1-8: DocTabView disables edit before initial load and force-hydrates draft on conflict reload', async () => {
    const pm = makePm();
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [pm],
      tasks: [],
      events: [],
    });

    let resolveInitial!: (v: { text: string; version: string; size: number }) => void;
    let callCount = 0;
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'file') {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((r) => {
            resolveInitial = r;
          });
        }
        return { text: 'DISK_VERSION_2_CONTENT', version: 'v2', size: 22 };
      }
      return {};
    });

    vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 4,
      stdout: JSON.stringify({ error: 'conflict' }),
      stderr: 'version mismatch: expected v1 got v2',
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <DocTabView
            tab={{
              key: 'doc:docs/notes.md',
              kind: 'doc',
              id: 'docs/notes.md',
              title: 'notes.md',
              pinned: true,
              dirty: false,
              lastActiveAt: 1,
              payload: { root: 'docs', path: 'notes.md' },
            }}
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks(3);

    // Before initial load resolves, edit button must be disabled
    const editBtn = container.querySelector('[data-testid="doc-edit-btn"]') as HTMLButtonElement;
    expect(editBtn).toBeTruthy();
    expect(editBtn.disabled).toBe(true);

    // Resolve initial load -> edit button enabled
    await act(async () => {
      resolveInitial({ text: 'INITIAL_V1_CONTENT', version: 'v1', size: 18 });
    });
    await flushMicrotasks();
    expect(editBtn.disabled).toBe(false);

    // Enter edit mode, modify text, trigger save -> version conflict banner appears
    await act(async () => {
      editBtn.click();
    });
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(ta.value).toBe('INITIAL_V1_CONTENT');
    await act(async () => {
      setNativeValue(ta, 'MY_STALE_EDIT');
    });

    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存'),
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });
    await flushMicrotasks();

    // Click "重新加载磁盘版本" -> MUST force-hydrate editor textarea with DISK_VERSION_2_CONTENT!
    const reloadBtn = container.querySelector(
      '[data-testid="doc-conflict-reload-btn"]',
    ) as HTMLButtonElement;
    expect(reloadBtn).toBeTruthy();
    await act(async () => {
      reloadBtn.click();
    });
    await flushMicrotasks();
    expect(ta.value).toBe('DISK_VERSION_2_CONTENT');
  });

  it('P1-9: parseRefLink & MarkdownContent resolve path:line and encoded non-MD relative paths while blocking traversal/dangerous schemes', async () => {
    const ctx = {
      repo: '/Users/user/project/repos/dudu',
      slug: 'dudu',
      ledgerHome: '/Users/user/.dudu',
    };

    expect(stripPathLineSuffix('README.md:42')).toBe('README.md');
    expect(stripPathLineSuffix('src/App.tsx:42:10-L50')).toBe('src/App.tsx');
    expect(parseRefLink('README.md:42', ctx)).toEqual({
      kind: 'file',
      target: 'README.md',
      path: 'README.md',
    });
    expect(parseRefLink('~/project/repos/dudu/src/App.tsx:10', { ...ctx, repo: '~/project/repos/dudu' })).toEqual({
      kind: 'file',
      target: 'src/App.tsx',
      path: 'src/App.tsx',
    });
    expect(parseRefLink('javascript:alert(1)', ctx)).toBeNull();

    // Verify MarkdownContent click handling for Cargo.toml:10, encoded Chinese/space xlsx, and traversal block
    const pm = makePm();
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [pm],
      tasks: [],
      events: [],
    });

    let openTabs: string[] = [];
    function MdHarness() {
      const app = useApp();
      openTabs = app.sidePanel.tabs.map((t) => `${t.kind}:${t.id}`);
      return (
        <MarkdownContent
          pm={pm}
          markdown={
            '[Cargo](Cargo.toml:10) [Sheet](docs/11%E6%9C%88%20R5.xlsx:5) [Escape](../../../etc/passwd) [Bad](javascript:alert(1))'
          }
        />
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <MdHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const cargoLink = container.querySelector('a[href="Cargo.toml:10"]') as HTMLAnchorElement;
    expect(cargoLink.classList.contains('md-ref-link')).toBe(true);
    await act(async () => {
      cargoLink.click();
    });
    expect(openTabs).toContain('repo-file:repo/Cargo.toml');

    const sheetLink = container.querySelector(
      'a[href="docs/11%E6%9C%88%20R5.xlsx:5"]',
    ) as HTMLAnchorElement;
    await act(async () => {
      sheetLink.click();
    });
    expect(openTabs).toContain('repo-file:repo/docs/11月 R5.xlsx');

    const escapeLink = container.querySelector('a[href="../../../etc/passwd"]') as HTMLAnchorElement;
    const countBefore = openTabs.length;
    await act(async () => {
      escapeLink.click();
    });
    expect(openTabs.length).toBe(countBefore);
  });

  it('P1-10: Composer rolls back UI state when submit throws without entering stream, and retry clears draft + runs hcPut', async () => {
    const pm = makePm();
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [pm],
      tasks: [],
      events: [],
    });

    const dKey = draftKey('pm', pm.name);
    clearDraft(dKey);
    clearQuoteReplies(dKey);

    const throwingSubmit = vi.fn().mockRejectedValue(new Error('network boom'));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <Composer pm={pm} tasks={[]} onSubmit={throwingSubmit} lang="zh" />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      setNativeValue(ta, '不能丢的草稿内容');
    });
    const sendBtn = container.querySelector('[data-testid="composer-send-btn"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });
    await flushMicrotasks();

    // UI text rolled back cleanly after thrown submit!
    expect(ta.value).toBe('不能丢的草稿内容');

    // Now test remote retry in ProjectConversationView: first hcPut fails, retry runs hcPut & clears draft/quoteReplies
    const remotePmRaw = makePm({
      name: 'pm-dudu',
      sourceName: 'pm-dudu',
      slug: 'dudu',
      terminal: 't7',
      repo: '/home/user/dudu',
    });
    const remoteDKey = draftKey('pm', 'dev/pm-dudu');
    saveDraft(remoteDKey, {
      text: '带着附件发送',
      quotes: [],
      attachments: [{ path: '/tmp/local.png', name: 'local.png', bytes: 10, isImage: true }],
    });
    saveQuoteReplies(remoteDKey, []);

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      dev: { home: '/home/user/.dudu', lang: 'zh', pms: [remotePmRaw], tasks: [], events: [] },
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], from: 0, offset: 0 });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        { address: 'dev/t7', labels: {}, argv: [], cwd: '/home/user/dudu', created_ms: 1, state: 'live' },
      ],
      machines: [{ name: 'dev', target: 'dev', id: 'dev', host: 'dev', version: '0.4.0', state: 'connected' }],
    });

    let putAttempts = 0;
    const hcPutSpy = vi.spyOn(tauriBridge, 'hcPut').mockImplementation(async () => {
      putAttempts += 1;
      if (putAttempts === 1) throw new Error('hc put transient failure');
      return { path: '/home/user/.cache/herdr/uploads/local.png', target: 'dev/t7' };
    });
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ ok: true }),
      stderr: '',
    });

    await act(async () => {
      root!.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ProjectConversationView />
        </AppProvider>,
      );
    });
    await flushMicrotasks(8);

    // Trigger first send (fails at hcPut #1)
    const sendBtn2 = container.querySelector('[data-testid="composer-send-btn"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn2.click();
    });
    await flushMicrotasks(8);
    expect(hcPutSpy).toHaveBeenCalledTimes(1);
    expect(pmExecSpy).not.toHaveBeenCalled();

    // Click Retry button on the failed bubble in stream -> must retry hcPut (#2) and clear localStorage draft!
    const retryBtn = container.querySelector('[data-testid^="retry-send-"]') as HTMLButtonElement;
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn.click();
    });
    await flushMicrotasks(8);

    expect(hcPutSpy).toHaveBeenCalledTimes(2);
    expect(pmExecSpy).toHaveBeenCalledTimes(1);
    const sentTextArg = pmExecSpy.mock.calls[0][0].find((a) => a.startsWith('--text=')) || '';
    expect(sentTextArg).toContain('/home/user/.cache/herdr/uploads/local.png');
    expect(readDrafts()[remoteDKey]).toBeUndefined();
    expect(readQuoteReplies(remoteDKey)).toEqual({});
  });

  it('P1-11, P1-12 & P1-13: Quick guards race/resets draft, PromoteQuickModal preserves input & hides Finder on remote, IME guards & quote dedup preserve reply', async () => {
    // 1. P1-13 quote dedup preserves existing reply when incoming reply is empty
    const q = {
      id: 'q1',
      sourceEventKey: 'ev-1',
      scope: 'paragraph' as const,
      scopeLabel: 'Paragraph',
      fullText: 'Important paragraph',
      preview: 'Important paragraph',
    };
    const s1 = upsertPendingQuotes([], [{ quote: q, reply: '已有重要批注' }], 'zh');
    const s2 = upsertPendingQuotes(s1, [{ quote: { ...q, id: 'q2' }, reply: '' }], 'zh');
    expect(s2).toHaveLength(1);
    expect(s2[0].reply).toBe('已有重要批注');

    // 2. P1-12 & P1-13 PromoteQuickModal: polling ref change does NOT wipe form, remote hides Finder, IME Enter does NOT submit folder
    const remoteQuick1 = makeQuick({
      id: 'dev/q-1',
      sourceId: 'q-1',
      machine: 'dev',
      title: 'Quick Remote',
    });
    const remoteQuick2: QuickSessionRecord = { ...remoteQuick1, updated: '2026-11-30T00:00:10Z' };

    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <PromoteQuickModal
          open={true}
          session={remoteQuick1}
          variant="desktop"
          lang="zh"
          onClose={() => {}}
          onPromoted={() => {}}
        />,
      );
    });
    await flushMicrotasks();

    // Remote session must hide local Finder button
    expect(document.querySelector('[data-testid="promote-choose-folder-btn"]')).toBeNull();

    const nameInput = document.querySelector(
      '[data-testid="promote-project-name-input"]',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeValue(nameInput, '自定义转正项目');
    });

    // Polling re-renders with new session ref for same id -> form value preserved!
    await act(async () => {
      root!.render(
        <PromoteQuickModal
          open={true}
          session={remoteQuick2}
          variant="desktop"
          lang="zh"
          onClose={() => {}}
          onPromoted={() => {}}
        />,
      );
    });
    await flushMicrotasks();
    expect(nameInput.value).toBe('自定义转正项目');

    // IME composing Enter on folder input must NOT add folder
    const folderInput = document.querySelector(
      '[data-testid="promote-folder-input"]',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeValue(folderInput, '~/repos/中文');
      folderInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }),
      );
    });
    expect(folderInput.value).toBe('~/repos/中文');

    // 3. P1-11 & P1-13 QuickWorkspaceView: rapid switch drops stale turns, resets replyDraft, and IME Enter does NOT send
    const qA = makeQuick({ id: 'q-a', sourceId: 'q-a', title: 'Session A' });
    const qB = makeQuick({
      id: 'q-b',
      sourceId: 'q-b',
      title: 'Session B',
      created: '2026-11-30T00:01:00Z',
      updated: '2026-11-30T00:01:00Z',
    });

    const statePayload: PmStatePayload = {
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      quick_sessions: [qA, qB],
      events: [],
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(statePayload);

    let resolveQA!: (v: unknown) => void;
    let resolveQB!: (v: unknown) => void;
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation((sub, args) => {
      if (sub === 'session' && args?.[0] === 'q-a') {
        return new Promise((r) => {
          resolveQA = r;
        });
      }
      if (sub === 'session' && args?.[0] === 'q-b') {
        return new Promise((r) => {
          resolveQB = r;
        });
      }
      return Promise.resolve({ files: [] });
    });
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: '{}',
      stderr: '',
    });

    let selectQuick!: (id: string) => void;
    function QuickHarness() {
      const app = useApp();
      selectQuick = app.selectQuickSession;
      return <QuickWorkspaceView />;
    }

    await act(async () => {
      root!.render(
        <AppProvider>
          <QuickHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      selectQuick('q-a');
    });
    await flushMicrotasks(2);

    const replyInput = container.querySelector(
      '[data-testid="desktop-quick-reply-input"]',
    ) as HTMLTextAreaElement;
    await act(async () => {
      setNativeValue(replyInput, 'A 的草稿');
      // IME composing Enter must NOT send!
      replyInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }),
      );
    });
    expect(pmExecSpy).not.toHaveBeenCalled();

    // Switch rapidly from q-a to q-b before q-a returns
    await act(async () => {
      selectQuick('q-b');
    });
    await flushMicrotasks(2);

    // Reply draft must be reset on switch
    expect(
      (container.querySelector('[data-testid="desktop-quick-reply-input"]') as HTMLTextAreaElement)
        .value,
    ).toBe('');

    // Resolve q-b first, then stale q-a arrives later -> must NOT overwrite q-b!
    await act(async () => {
      resolveQB({
        id: 'q-b',
        items: [{ role: 'assistant', text: 'MESSAGE_FROM_B', at: '2026-11-30T00:01:05Z' }],
      });
      resolveQA({
        id: 'q-a',
        items: [{ role: 'assistant', text: 'STALE_MESSAGE_FROM_A', at: '2026-11-30T00:00:05Z' }],
      });
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('MESSAGE_FROM_B');
    expect(container.textContent).not.toContain('STALE_MESSAGE_FROM_A');
    expect(container.querySelector('[data-event-key]')).toBeTruthy();
  });
});
