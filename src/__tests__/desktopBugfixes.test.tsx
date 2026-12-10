// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../bridge/tauri';
import type { TokenAnalyticsPayload } from '../bridge/types';
import { BoardView } from '../components/board';
import { ProjectConversationView } from '../components/conversation';
import { Sidebar } from '../components/sidebar';
import { SplitWorkbench } from '../components/split';
import { DocTabView, resolveDocTabImageDiskPath } from '../components/split/DocTabView';
import {
  extractAutoOpenDocRefs,
  isSensitiveRepoFallbackPath,
  parseRefLink,
  resolveRepoDiskPath,
  selectTokenScope,
  validRelParts,
} from '../domain';
import { AppProvider, useApp } from '../state/AppContext';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Desktop 4-bug regressions (Tokens, Repo Docs, Sidebar Footer, Project Switch Race)', () => {
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    try {
      if (typeof localStorage !== 'undefined' && typeof localStorage.clear === 'function') {
        localStorage.clear();
      }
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
          id: 'm-1',
          version: '0.4.0',
        },
        {
          name: 'dev',
          state: 'connected',
          host: 'dev',
          target: 'dev',
          id: 'm-2',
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
    vi.restoreAllMocks();
    if (container) {
      container.remove();
      container = null;
    }
  });

  // =========================================================================
  // Bug 1: Remote Token Analytics
  // =========================================================================
  it('Bug 1: BoardView forwards remote machine + slug to pmTokens and displays real remote Token Analytics', async () => {
    const REMOTE_DUDU_TOKENS: TokenAnalyticsPayload = {
      version: 1,
      scan_ms: 31,
      scope: 'dudu',
      projects: {
        __all__: {
          ranges: {
            today: {
              range: 'today',
              bucket_mode: 'hour',
              kpi: {
                total_tokens: 2_450_000,
                input_tokens: 350_000,
                output_tokens: 100_000,
                cache_read_tokens: 1_900_000,
                cache_write_tokens: 100_000,
                prompt_tokens: 2_350_000,
                requests: 42,
                errors: 0,
                tasks: 3,
                sessions: 4,
                cost_usd: 3.45,
                cache_savings_usd: 4.12,
                cache_hit_rate: 0.8085,
              },
              buckets: [
                {
                  key: '2026-11-30T12',
                  label: '12:00',
                  total_tokens: 2_450_000,
                  cost_usd: 3.45,
                  requests: 42,
                  by_agent_tokens: { claude: 2_450_000 },
                  by_agent_cost: { claude: 3.45 },
                  by_agent_requests: { claude: 42 },
                },
              ],
              by_model: [],
              by_task: [
                {
                  id: '100.64.20.83/t-451',
                  pm: '100.64.20.83/pm-dudu',
                  number: 451,
                  title: 'Fix 4 desktop bugs',
                  total_tokens: 1_800_000,
                  cost_usd: 2.5,
                  requests: 30,
                  share: 0.73,
                },
              ],
              by_agent: [],
            },
          },
        },
        '100.64.20.83/dudu': {
          slug: 'dudu',
          pm_name: '100.64.20.83/pm-dudu',
          project: 'dudu',
          ranges: {
            today: {
              range: 'today',
              bucket_mode: 'hour',
              kpi: {
                total_tokens: 2_450_000,
                input_tokens: 350_000,
                output_tokens: 100_000,
                cache_read_tokens: 1_900_000,
                cache_write_tokens: 100_000,
                prompt_tokens: 2_350_000,
                requests: 42,
                errors: 0,
                tasks: 3,
                sessions: 4,
                cost_usd: 3.45,
                cache_savings_usd: 4.12,
                cache_hit_rate: 0.8085,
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

    // Verify domain scope selection prefers exact remote machine match and avoids local slug collision
    const multiMachinePayload: TokenAnalyticsPayload = {
      version: 1,
      scan_ms: 20,
      projects: {
        dudu: {
          slug: 'dudu',
          pm_name: 'pm-dudu',
          project: 'dudu',
          ranges: {
            today: {
              range: 'today',
              bucket_mode: 'hour',
              kpi: {
                total_tokens: 100,
                input_tokens: 80,
                output_tokens: 20,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                prompt_tokens: 80,
                requests: 1,
                errors: 0,
                tasks: 0,
                sessions: 1,
                cost_usd: 0.01,
                cache_savings_usd: 0,
                cache_hit_rate: 0,
              },
              buckets: [],
              by_model: [],
              by_task: [],
              by_agent: [],
            },
          },
        },
        '100.64.20.83/dudu': REMOTE_DUDU_TOKENS.projects!['100.64.20.83/dudu'],
      },
    };
    const pickedRemote = selectTokenScope(multiMachinePayload, '100.64.20.83/pm-dudu', [
      {
        name: '100.64.20.83/pm-dudu',
        sourceName: 'pm-dudu',
        machine: '100.64.20.83',
        slug: 'dudu',
        project: 'dudu',
        repo: '/Users/user/project/repos/dudu',
      },
    ]);
    expect(pickedRemote?.key).toBe('100.64.20.83/dudu');
    expect(pickedRemote?.ranges?.today?.kpi.total_tokens).toBe(2_450_000);

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'en',
      pms: [],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      '100.64.20.83': {
        home: '/Users/user/.dudu',
        lang: 'en',
        pms: [
          {
            name: 'pm-dudu',
            slug: 'dudu',
            project: 'dudu',
            repo: '/Users/user/project/repos/dudu',
            status: 'done',
          },
        ],
        tasks: [],
        events: [],
      },
    });
    const pmTokensSpy = vi
      .spyOn(tauriBridge, 'pmTokensWithStatus')
      .mockResolvedValue({ payload: REMOTE_DUDU_TOKENS, degraded_machines: [] });

    function Harness() {
      const { activePm, activePage, switchProjectSubView } = useApp();
      return (
        <div>
          <button
            type="button"
            data-testid="open-remote-board"
            onClick={() => switchProjectSubView('board')}
          >
            Open Board ({activePm?.name ?? 'none'})
          </button>
          {activePage === 'board' ? <BoardView /> : null}
        </div>
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <Harness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const openBtn = container.querySelector('[data-testid="open-remote-board"]') as HTMLButtonElement;
    expect(openBtn.textContent).toContain('100.64.20.83/pm-dudu');

    await act(async () => {
      openBtn.click();
    });
    await flushMicrotasks();

    expect(pmTokensSpy).toHaveBeenCalledWith('dudu', false, '100.64.20.83');

    const pulseBtn = container.querySelector('[data-testid="board-token-pulse-btn"]');
    expect(pulseBtn?.textContent).toContain('$3.45');
    expect(pulseBtn?.textContent).toContain('1.2M eff');
    expect(pulseBtn?.textContent).toContain('81% cache');
    expect(pulseBtn?.getAttribute('title')).toContain('Raw 2.5M');

    // Scoped Board header uses compact back button so `dudu Board` title is not crowded out
    const backBtn = container.querySelector('[data-testid="board-back-btn"]') as HTMLButtonElement | null;
    const scopedTitle = container.querySelector('[data-testid="board-scoped-title"]') as HTMLElement | null;
    expect(backBtn?.textContent).toBe('Back');
    expect(backBtn?.getAttribute('title')).toBe('Back to Conversation');
    expect(backBtn?.style.whiteSpace).toBe('nowrap');
    expect(scopedTitle?.textContent?.trim()).toBe('dudu Board');

    await act(async () => {
      root.unmount();
    });
  });

  // =========================================================================
  // Supplementary Board Layout: Global Board Token Shelf auto-collapses Recent Activity
  // =========================================================================
  it('Board layout: expanding Token Analytics on Global Board auto-collapses bottom Recent Activity to preserve topology graph height', async () => {
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'en',
      pms: [
        {
          name: 'pm-dudu',
          slug: 'dudu',
          project: 'dudu',
          repo: '/Users/user/project/repos/dudu',
          status: 'working',
        },
        {
          name: 'pm-orbit',
          slug: 'orbit',
          project: 'orbit',
          repo: '/Users/user/project/repos/orbit',
          status: 'done',
        },
      ],
      tasks: [],
      events: [
        {
          type: 'pm',
          pm: 'pm-dudu',
          at: '2026-11-30 12:48:00',
          text: 'Global board recent event',
        },
      ],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'pmTokensWithStatus').mockResolvedValue({
      payload: { version: 1, scan_ms: 10, projects: { __all__: { ranges: {} } } },
      degraded_machines: [],
    });

    function GlobalBoardHarness() {
      const { activePage, toggleGlobalBoard } = useApp();
      return (
        <div>
          <button type="button" data-testid="open-global-board" onClick={() => toggleGlobalBoard()}>
            Global Board
          </button>
          {activePage === 'board' ? <BoardView /> : null}
        </div>
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <GlobalBoardHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      (container!.querySelector('[data-testid="open-global-board"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    // Initially Token Analytics is collapsed -> Recent activity list is visible
    expect(container.querySelector('[data-testid="board-recent-activity-list"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="board-token-shelf-body"]')).toBeNull();

    // Expanding Token Analytics auto-collapses bottom Recent Activity so topology graph keeps height
    await act(async () => {
      (container!.querySelector('[data-testid="board-token-pulse-btn"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="board-token-shelf-body"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="board-recent-activity-list"]')).toBeNull();
    const topoRow = container.querySelector('[data-testid="board-topology-row"]') as HTMLElement | null;
    expect(topoRow).toBeTruthy();
    expect(container.querySelector('[data-testid="board-pm-node-pm-dudu"]')).toBeTruthy();
    expect(container.querySelectorAll('path.wire-path').length).toBeGreaterThan(0);

    // User can still manually re-expand Recent Activity if desired
    await act(async () => {
      (container!.querySelector('[data-testid="board-recent-activity-toggle"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="board-recent-activity-list"]')).toBeTruthy();

    await act(async () => {
      root.unmount();
    });
  });

  // =========================================================================
  // Bug 2: Repo / Workspace Document Links (`file://`, `~/`, multi-folder, legacy `repo_docs`)
  // =========================================================================
  it('Bug 2: clicking file:// repo docs link opens with --root repo (never repo_docs) and supports fallback reading', async () => {
    // 1. Domain `parseRefLink` coverage: file://, tilde ~/, multi-folder, remote ledgerHome, legacy repo_docs
    const singleCtx = {
      repo: '/Users/user/project/repos/dudu',
      slug: 'dudu',
      conversation: '/Users/user/.dudu/projects/dudu/conversation.jsonl',
    };
    expect(
      parseRefLink(
        'file:///Users/user/project/repos/dudu/docs/design/shared-domain-and-ui-system.md',
        singleCtx,
      ),
    ).toEqual({
      kind: 'file',
      target: 'docs/design/shared-domain-and-ui-system.md',
      path: 'docs/design/shared-domain-and-ui-system.md',
    });

    expect(
      parseRefLink('~/project/issues/上证/1128负载高/问题报告.md', {
        repo: '/home/user/project/issues',
        slug: 'project-alpha',
        conversation: '/home/user/.dudu/projects/project-alpha/conversation.jsonl',
      }),
    ).toEqual({
      kind: 'file',
      target: '上证/1128负载高/问题报告.md',
      path: '上证/1128负载高/问题报告.md',
    });

    const multiCtx = {
      repo: '/work/dudu',
      slug: 'dudu',
      folders: [
        { path: '/work/dudu', alias: 'dudu', git: true },
        { path: '/work/pmlib', alias: 'pmlib', git: true },
      ],
      conversation: '/home/alice/.dudu/projects/dudu/conversation.jsonl',
    };
    expect(parseRefLink('file:///work/pmlib/docs/design/spec.md#L10-L20', multiCtx)).toEqual({
      kind: 'file',
      target: 'pmlib/docs/design/spec.md',
      path: 'pmlib/docs/design/spec.md',
    });
    expect(resolveRepoDiskPath('pmlib/docs/design/spec.md', multiCtx)).toBe(
      '/work/pmlib/docs/design/spec.md',
    );
    expect(
      parseRefLink('file:///home/alice/.dudu/projects/dudu/docs/plan.md', multiCtx),
    ).toEqual({
      kind: 'library',
      target: 'docs/plan.md',
      root: 'docs',
      path: 'plan.md',
    });
    expect(parseRefLink('library:repo_docs/docs/design/spec.md', singleCtx)).toEqual({
      kind: 'file',
      target: 'docs/design/spec.md',
      path: 'docs/design/spec.md',
    });

    // Auto-open doc refs for repo docs must use `repo`, not `repo_docs`
    const autoRefs = extractAutoOpenDocRefs(
      'See [Spec](file:///Users/user/project/repos/dudu/docs/design/shared-domain-and-ui-system.md)',
      singleCtx,
    );
    expect(autoRefs).toHaveLength(1);
    expect(autoRefs[0].root).toBe('repo');
    expect(autoRefs[0].key).toBe('repo/docs/design/shared-domain-and-ui-system.md');

    // Sensitive secret/key/dot-config files must be blocked from disk fallback, while evidence/ & briefs/ stay allowed
    expect(isSensitiveRepoFallbackPath('.git/config')).toBe(true);
    expect(isSensitiveRepoFallbackPath('.env')).toBe(true);
    expect(isSensitiveRepoFallbackPath('.env.local')).toBe(true);
    expect(isSensitiveRepoFallbackPath('deploy/.env.production')).toBe(true);
    expect(isSensitiveRepoFallbackPath('certs/server.pem')).toBe(true);
    expect(isSensitiveRepoFallbackPath('keys/private.key')).toBe(true);
    expect(isSensitiveRepoFallbackPath('ssh/id_rsa')).toBe(true);
    expect(isSensitiveRepoFallbackPath('ssh/id_rsa.pub')).toBe(true);
    expect(isSensitiveRepoFallbackPath('ssh/id_ed25519')).toBe(true);
    expect(isSensitiveRepoFallbackPath('.ssh/config')).toBe(true);
    expect(isSensitiveRepoFallbackPath('evidence/topic/README.md')).toBe(false);
    expect(isSensitiveRepoFallbackPath('briefs/ignored.md')).toBe(false);
    expect(isSensitiveRepoFallbackPath('docs/design/shared-domain-and-ui-system.md')).toBe(false);

    // 2. End-to-end click from ProjectConversationView -> SplitWorkbench -> DocTabView
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'en',
      pms: [],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      '100.64.20.83': {
        home: '/Users/user/.dudu',
        lang: 'en',
        pms: [
          {
            name: 'pm-dudu',
            slug: 'dudu',
            project: 'dudu',
            repo: '/Users/user/project/repos/dudu',
            conversation: '/Users/user/.dudu/projects/dudu/conversation.jsonl',
            status: 'done',
          },
        ],
        tasks: [],
        events: [],
      },
    });

    const queryCalls: Array<{ sub: string; args: string[]; machine: string | null | undefined }> = [];
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(
      async (sub: string, args: string[] = [], machine?: string | null) => {
        queryCalls.push({ sub, args, machine });
        if (sub === 'events') {
          return {
            events: [
              {
                seq: 1,
                type: 'pm',
                at: '2026-11-30 12:44:00',
                text: 'Please review [shared-domain-and-ui-system.md](file:///Users/user/project/repos/dudu/docs/design/shared-domain-and-ui-system.md), [brief.md](file:///Users/user/project/repos/dudu/briefs/ignored.md), and [.env.local](file:///Users/user/project/repos/dudu/.env.local).',
              },
            ],
            from: 0,
            earlier: false,
          };
        }
        if (sub === 'file') {
          const rootIdx = args.indexOf('--root');
          const rootVal = rootIdx >= 0 ? args[rootIdx + 1] : '';
          const pathVal = args[args.length - 1];
          if (rootVal === 'repo' && pathVal === 'docs/design/shared-domain-and-ui-system.md') {
            return {
              root: 'repo',
              path: pathVal,
              text: '# Shared Domain and UI System\n\nVerified repo doc content.',
              size: 58,
            };
          }
          throw new Error(`no such document: ${rootVal}/${pathVal}`);
        }
        return { files: [] };
      },
    );

    const readBase64Spy = vi
      .spyOn(tauriBridge, 'readLocalFileBase64')
      .mockImplementation(async (path: string) => {
        if (path === '/Users/user/project/repos/dudu/briefs/ignored.md') {
          return {
            mime: 'text/markdown',
            dataBase64: Buffer.from('# Fallback Brief\n\nLoaded via repo disk fallback.', 'utf8').toString('base64'),
            bytes: 46,
          };
        }
        throw new Error(`file not found: ${path}`);
      });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <ProjectConversationView
            rightSlot={(w) => <SplitWorkbench viewWidth={w} />}
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Click the repo docs link
    const anchors = Array.from(container.querySelectorAll('a'));
    const designLink = anchors.find((a) =>
      a.textContent?.includes('shared-domain-and-ui-system.md'),
    );
    expect(designLink).toBeTruthy();

    await act(async () => {
      designLink!.click();
    });
    await flushMicrotasks();

    const fileCall = queryCalls.find(
      (c) => c.sub === 'file' && c.args.includes('docs/design/shared-domain-and-ui-system.md'),
    );
    expect(fileCall).toEqual({
      sub: 'file',
      args: ['--root', 'repo', '--', 'dudu', 'docs/design/shared-domain-and-ui-system.md'],
      machine: '100.64.20.83',
    });
    expect(container.textContent).toContain('Shared Domain and UI System');
    expect(container.textContent).not.toContain('no such document: repo_docs/');

    // Click a gitignored repo file that `project file --root repo` rejects -> fallback reads via `readLocalFileBase64`
    const briefLink = Array.from(container.querySelectorAll('a')).find((a) =>
      a.textContent?.includes('brief.md'),
    );
    expect(briefLink).toBeTruthy();
    await act(async () => {
      briefLink!.click();
    });
    await flushMicrotasks();

    expect(readBase64Spy).toHaveBeenCalledWith(
      '/Users/user/project/repos/dudu/briefs/ignored.md',
      '100.64.20.83',
      1_000_000,
    );
    expect(container.textContent).toContain('Loaded via repo disk fallback.');

    // Click a sensitive `.env.local` link -> `project file` rejects and disk fallback MUST NOT read it!
    readBase64Spy.mockClear();
    const envLink = Array.from(container.querySelectorAll('a')).find((a) =>
      a.textContent?.includes('.env.local'),
    );
    expect(envLink).toBeTruthy();
    await act(async () => {
      envLink!.click();
    });
    await flushMicrotasks();

    expect(readBase64Spy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('no such document: repo/.env.local');

    await act(async () => {
      root.unmount();
    });
  });

  // =========================================================================
  // Bug 3: Sidebar Footer Chinese Language Pill Never Wraps / Squeezes
  // =========================================================================
  it('Bug 3: Sidebar footer enforces white-space: nowrap and flex-shrink: 0 on Chinese language toggle and pills', async () => {
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'en',
      pms: [],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <Sidebar />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const footer = container.querySelector('[data-testid="sidebar-footer"]') as HTMLElement | null;
    const langGroup = container.querySelector('[data-testid="sidebar-lang-toggle"]') as HTMLElement | null;
    const zhBtn = container.querySelector('[data-testid="sidebar-lang-zh"]') as HTMLButtonElement | null;
    const enBtn = container.querySelector('[data-testid="sidebar-lang-en"]') as HTMLButtonElement | null;

    expect(footer).toBeTruthy();
    expect(footer!.style.flexWrap).toBe('nowrap');
    expect(langGroup).toBeTruthy();
    expect(langGroup!.style.flexShrink).toBe('0');
    expect(langGroup!.style.whiteSpace).toBe('nowrap');
    expect(zhBtn).toBeTruthy();
    expect(zhBtn!.textContent).toBe('中文');
    expect(zhBtn!.style.whiteSpace).toBe('nowrap');
    expect(zhBtn!.style.flexShrink).toBe('0');
    expect(enBtn).toBeTruthy();
    expect(enBtn!.textContent).toBe('EN');
    expect(enBtn!.style.whiteSpace).toBe('nowrap');
    expect(enBtn!.style.flexShrink).toBe('0');

    // Injected sidebar stylesheet must also enforce nowrap + flex-shrink: 0 on .dudu-footer-pill
    const styleEl = document.getElementById('dudu-sidebar-styles');
    expect(styleEl?.textContent).toContain('.dudu-footer-pill');
    expect(styleEl?.textContent).toContain('white-space: nowrap;');
    expect(styleEl?.textContent).toContain('flex-shrink: 0;');

    // Toggle to zh and confirm pills remain nowrap
    await act(async () => {
      zhBtn!.click();
    });
    await flushMicrotasks();
    expect(footer!.textContent).toContain('中文');
    expect(footer!.textContent).toContain('手机');
    expect(footer!.textContent).toContain('就绪');

    await act(async () => {
      root.unmount();
    });
  });

  // =========================================================================
  // Bug 4: Project Switch Async Race Isolation
  // =========================================================================
  it('Bug 4: slow events response from previous project never overwrites newly selected project conversation', async () => {
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      dev: {
        home: '/home/user/.dudu',
        lang: 'zh',
        pms: [
          {
            name: 'pm-project-alpha',
            slug: 'project-alpha',
            project: '工单处理',
            display_name: '工单处理',
            repo: '/home/user/project/issues',
            status: 'done',
          },
        ],
        tasks: [],
        events: [
          {
            type: 'pm',
            pm: 'pm-project-alpha',
            at: '2026-11-29 10:42:00',
            text: '在，工单处理的 PM 在线。',
          },
        ],
      },
      '100.64.20.83': {
        home: '/Users/user/.dudu',
        lang: 'zh',
        pms: [
          {
            name: 'pm-dudu',
            slug: 'dudu',
            project: 'dudu',
            display_name: 'dudu',
            repo: '/Users/user/project/repos/dudu',
            status: 'done',
          },
        ],
        tasks: [],
        events: [
          {
            type: 'pm',
            pm: 'pm-dudu',
            at: '2026-11-29 12:48:00',
            text: 'dudu 项目的最新对话正文。',
          },
        ],
      },
    });

    const slowAlphaReq = createDeferred<{
      events: Array<Record<string, unknown>>;
      from: number;
      earlier: boolean;
    }>();
    const fastDuduReq = createDeferred<{
      events: Array<Record<string, unknown>>;
      from: number;
      earlier: boolean;
    }>();

    let alphaCalls = 0;
    let duduCalls = 0;
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(
      async (sub: string, args: string[] = [], machine?: string | null) => {
        if (sub === 'events') {
          if (args[0] === 'project-alpha' && machine === 'dev') {
            alphaCalls += 1;
            return slowAlphaReq.promise;
          }
          if (args[0] === 'dudu' && machine === '100.64.20.83') {
            duduCalls += 1;
            return fastDuduReq.promise;
          }
        }
        return { files: [] };
      },
    );

    function SwitcherHarness() {
      const { activePm, selectProject } = useApp();
      return (
        <div>
          <div data-testid="active-pm-key">{activePm?.name ?? ''}</div>
          <button
            type="button"
            data-testid="switch-to-project-alpha"
            onClick={() => selectProject('dev/pm-project-alpha')}
          >
            工单处理
          </button>
          <button
            type="button"
            data-testid="switch-to-dudu"
            onClick={() => selectProject('100.64.20.83/pm-dudu')}
          >
            dudu
          </button>
          <ProjectConversationView />
        </div>
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <SwitcherHarness />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Ensure we start on `dev/pm-project-alpha` with its slow request in-flight
    expect(container.querySelector('[data-testid="active-pm-key"]')?.textContent).toBe(
      'dev/pm-project-alpha',
    );
    expect(alphaCalls).toBeGreaterThanOrEqual(1);

    // Switch immediately to `100.64.20.83/pm-dudu` while `project-alpha` request is still pending!
    const toDuduBtn = container.querySelector('[data-testid="switch-to-dudu"]') as HTMLButtonElement;
    await act(async () => {
      toDuduBtn.click();
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="active-pm-key"]')?.textContent).toBe(
      '100.64.20.83/pm-dudu',
    );
    expect(duduCalls).toBeGreaterThanOrEqual(1);

    // Fast `dudu` request resolves first
    await act(async () => {
      fastDuduReq.resolve({
        events: [
          {
            seq: 770,
            type: 'pm',
            at: '2026-11-29 12:48:00',
            text: 'dudu 专属消息：4 项 Bug 正在排查。',
          },
        ],
        from: 0,
        earlier: false,
      });
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('dudu 专属消息：4 项 Bug 正在排查。');
    expect(container.textContent).not.toContain('工单处理的 PM 在线');

    // Now the OLD, SLOW `project-alpha` request finally resolves late!
    await act(async () => {
      slowAlphaReq.resolve({
        events: [
          {
            seq: 12,
            type: 'pm',
            at: '2026-11-29 10:42:00',
            text: '在，工单处理的 PM 在线。',
          },
          {
            seq: 13,
            type: 'user',
            at: '2026-11-29 10:43:00',
            text: '状态不太对，@2 alert-hub 告警规则同步',
          },
        ],
        from: 0,
        earlier: false,
      });
    });
    await flushMicrotasks();

    // Must STILL show ONLY `dudu` messages — NEVER overwritten by stale `project-alpha` response!
    expect(container.querySelector('[data-testid="active-pm-key"]')?.textContent).toBe(
      '100.64.20.83/pm-dudu',
    );
    expect(container.textContent).toContain('dudu 专属消息：4 项 Bug 正在排查。');
    expect(container.textContent).not.toContain('工单处理的 PM 在线');
    expect(container.textContent).not.toContain('alert-hub');

    await act(async () => {
      root.unmount();
    });
  });

  // =========================================================================
  // P0-2: DocTabView image path fallback & traversal hardening
  // =========================================================================
  it('P0-2: DocTabView rejects empty repo fallback, repo traversal, and docs traversal without calling readLocalFileBase64', async () => {
    // Pure helper unit assertions
    expect(validRelParts('shots/ok.png')).toEqual(['shots', 'ok.png']);
    expect(validRelParts('../outside.png')).toBeNull();
    expect(validRelParts('a/../outside.png')).toBeNull();
    expect(validRelParts('/etc/passwd')).toBeNull();
    expect(validRelParts('.git/icon.png')).toBeNull();

    // Sensitive path alignment: allow .env.example/.env.sample, block .git-credentials/.envrc
    expect(isSensitiveRepoFallbackPath('.env.example')).toBe(false);
    expect(isSensitiveRepoFallbackPath('.env.sample')).toBe(false);
    expect(isSensitiveRepoFallbackPath('.git-credentials')).toBe(true);
    expect(isSensitiveRepoFallbackPath('.envrc')).toBe(true);

    // `repo` with unlinked folders (`activePmRepo === ''` & `folders: []`) MUST NOT fall back to `/tmp/a.png`
    expect(
      resolveDocTabImageDiskPath({
        effectiveRoot: 'repo',
        docPath: 'tmp/a.png',
        slug: 'demo',
        ledgerHome: '/Users/user/.dudu',
        activePmRepo: '',
        repoCtx: { repo: '', folders: [], slug: 'demo' },
      }),
    ).toBeNull();

    // `repo` with `..` traversal MUST return null
    expect(
      resolveDocTabImageDiskPath({
        effectiveRoot: 'repo',
        docPath: '../../../outside.png',
        slug: 'demo',
        ledgerHome: '/Users/user/.dudu',
        activePmRepo: '/Users/user/project/repos/demo',
        repoCtx: {
          repo: '/Users/user/project/repos/demo',
          folders: [{ path: '/Users/user/project/repos/demo', alias: 'demo' }],
          slug: 'demo',
        },
      }),
    ).toBeNull();

    // `docs` with `..` traversal MUST return null
    expect(
      resolveDocTabImageDiskPath({
        effectiveRoot: 'docs',
        docPath: '../../outside.png',
        slug: 'demo',
        ledgerHome: '/Users/user/.dudu',
        activePmRepo: '/Users/user/project/repos/demo',
        repoCtx: { repo: '/Users/user/project/repos/demo', slug: 'demo' },
      }),
    ).toBeNull();

    // Valid `docs` image resolves under `<ledgerHome>/projects/<slug>/docs/`
    expect(
      resolveDocTabImageDiskPath({
        effectiveRoot: 'docs',
        docPath: 'shots/demo.png',
        slug: 'demo',
        ledgerHome: '/Users/user/.dudu',
        activePmRepo: '',
        repoCtx: { repo: '', folders: [], slug: 'demo' },
      }),
    ).toBe('/Users/user/.dudu/projects/demo/docs/shots/demo.png');

    // End-to-end rendered DocTabView checks
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'en',
      pms: [
        {
          name: 'pm-demo',
          slug: 'demo',
          project: 'demo',
          repo: '',
          folders: [],
          status: 'idle',
        },
      ],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    const readImgSpy = vi.spyOn(tauriBridge, 'readLocalFileBase64').mockResolvedValue({
      mime: 'image/png',
      dataBase64: 'iVBORw0KGgo=',
      bytes: 8,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // 1) Repo image when project has 0 linked folders -> error, NO call to `readLocalFileBase64('/tmp/a.png')`
    await act(async () => {
      root.render(
        <AppProvider>
          <DocTabView
            key="case-1"
            tab={{
              key: 'repo/tmp/a.png',
              id: 'repo/tmp/a.png',
              kind: 'repo-file',
              title: 'a.png',
              pinned: false,
              lastActiveAt: 0,
              payload: { root: 'repo', path: 'tmp/a.png' },
            }}
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks();
    expect(readImgSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Could not resolve a safe image path');

    // 2) Docs image with `..` traversal -> error, NO call to `readLocalFileBase64`
    await act(async () => {
      root.render(
        <AppProvider>
          <DocTabView
            key="case-2"
            tab={{
              key: 'docs/../../outside.png',
              id: 'docs/../../outside.png',
              kind: 'doc',
              title: 'outside.png',
              pinned: false,
              lastActiveAt: 0,
              payload: { root: 'docs', path: '../../outside.png' },
            }}
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks();
    expect(readImgSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Could not resolve a safe image path');

    // 3) Valid docs image -> calls `readLocalFileBase64` with exact whitelisted docs path
    await act(async () => {
      root.render(
        <AppProvider>
          <DocTabView
            key="case-3"
            tab={{
              key: 'docs/shots/ok.png',
              id: 'docs/shots/ok.png',
              kind: 'doc',
              title: 'ok.png',
              pinned: false,
              lastActiveAt: 0,
              payload: { root: 'docs', path: 'shots/ok.png' },
            }}
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks();
    expect(readImgSpy).toHaveBeenCalledWith(
      '/Users/user/.dudu/projects/demo/docs/shots/ok.png',
      '',
    );

    await act(async () => {
      root.unmount();
    });
  });
});
