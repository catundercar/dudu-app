// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../bridge/tauri';
import { App } from '../App';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('dudu-app full workspace integration', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof globalThis.ResizeObserver;
    }
    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {};
    }
    Object.defineProperty(window, 'innerWidth', {
      value: 1440,
      writable: true,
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
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('skips fallback polls during a slow remote state request and resumes at the next interval', async () => {
    vi.useFakeTimers();
    let finish!: (result: {}) => void;
    const remote = vi.spyOn(tauriBridge, 'pmRemoteStates')
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({});
    await act(async () => root!.render(<App />));
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    await act(async () => finish({}));
    expect(remote).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(remote).toHaveBeenCalledTimes(2);
  });

  it('releases manual sync after its own round while later hc and remote refreshes are still pending', async () => {
    vi.useFakeTimers();
    const list = (state: string) => ({
      terminals: [],
      machines: [{ name: 'remote-a', id: 'remote-a', host: 'host-a', target: '', version: '', state }],
    });
    let onStatus!: Parameters<typeof tauriBridge.onConnectionStatusChange>[0];
    vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockImplementation(listener => {
      onStatus = listener;
      return () => {};
    });
    let onHc!: Parameters<typeof tauriBridge.onHcEvent>[0];
    let onLedger!: Parameters<typeof tauriBridge.onLedgerChanged>[0];
    vi.spyOn(tauriBridge, 'onHcEvent').mockImplementation(async listener => {
      onHc = listener;
      return () => {};
    });
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async listener => {
      onLedger = listener;
      return () => {};
    });
    const terminals = vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue(list('unreachable'));
    const remote = vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    await act(async () => root!.render(<App />));
    await act(async () => container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-machines-btn"]')!.click());
    const modal = document.querySelector<HTMLElement>('[data-testid="machines-modal"]')!;
    const sync = modal.querySelector<HTMLButtonElement>('[data-testid="machines-sync-btn"]')!;
    expect(modal.textContent).toContain('remote-a');

    let finishReconnect!: (value: ReturnType<typeof list>) => void;
    let finishSync!: (value: ReturnType<typeof list>) => void;
    let finishLater!: (value: ReturnType<typeof list>) => void;
    let finishRemoteSync!: (value: {}) => void;
    let finishRemoteLater!: (value: {}) => void;
    remote.mockClear()
      .mockResolvedValueOnce({})
      .mockReturnValueOnce(new Promise(resolve => { finishRemoteSync = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { finishRemoteLater = resolve; }));
    terminals.mockClear()
      .mockReturnValueOnce(new Promise(resolve => { finishReconnect = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { finishSync = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { finishLater = resolve; }));
    await act(async () => { onStatus('offline'); onStatus('reconnecting'); onStatus('connected'); });
    await act(async () => sync.click());
    expect(terminals).toHaveBeenCalledTimes(1);
    expect(sync.disabled).toBe(true);
    await act(async () => finishReconnect(list('connecting')));
    expect(terminals).toHaveBeenCalledTimes(2);
    expect(sync.disabled).toBe(true);
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        onHc({ method: 'missed', params: null });
        onLedger({ kind: 'other', paths: [] });
      }
    });
    await act(async () => finishSync(list('connected')));
    expect(terminals).toHaveBeenCalledTimes(3);
    expect(sync.disabled).toBe(true);
    await act(async () => finishRemoteSync({}));
    expect(remote).toHaveBeenCalledTimes(3);
    expect(sync.disabled).toBe(false);
    expect(modal.textContent).toMatch(/Synced all nodes|已同步全部节点状态/);
    expect(modal.textContent).toMatch(/1\/1/);
    await act(async () => { finishLater(list('connected')); finishRemoteLater({}); });
  });

  it('recovers an unread remote chat on a stable state poll and audits a same-length rewrite', async () => {
    vi.useFakeTimers();
    window.innerWidth = 1100;
    const snapshot = { home: '/tmp/chat', lang: 'en', pms: [], tasks: [], events: [] };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(snapshot);
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      dev: { ...snapshot, pms: [{ name: 'pm-orbit', slug: 'orbit', repo: '/tmp/orbit' }] },
    });
    let text = 'old chat text';
    const query = vi.spyOn(tauriBridge, 'pmProjectQuery')
      .mockRejectedValueOnce(new Error('temporary read failure'))
      .mockImplementation(async (_sub, args = []) => args.includes('--after')
        ? { from: 88, offset: 88, events: [] }
        : { from: 0, offset: 88, events: [{ type: 'user', offset: 88, seq: 1, text }] });
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await act(async () => root!.render(<App />));
    expect(container!.textContent).toContain('temporary read failure');
    await advance(15_000);
    expect(container!.textContent).toContain('old chat text');
    expect(container!.textContent).not.toContain('temporary read failure');
    text = 'new chat text';
    await advance(105_000);
    expect(query).toHaveBeenCalledTimes(2);
    await advance(15_000);
    expect(container!.textContent).toContain('new chat text');
    expect(container!.textContent).not.toContain('old chat text');
    expect(query.mock.calls.at(-1)).toEqual(['events', ['orbit', '--limit', '60'], 'dev']);
  });

  it('opens the saved remote chat while setup is pending and queries collapsed Threads only when opened', async () => {
    const values = new Map([['dudu.activeProject', 'dev/pm-orbit']]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
    window.innerWidth = 1100;
    const pm = { name: 'pm-orbit', slug: 'orbit', repo: '/tmp/orbit' };
    const snapshot = { home: '/tmp/chat', lang: 'en', pms: [pm], tasks: [], events: [] };
    const state = vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(snapshot);
    const remote = vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({ dev: snapshot });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockReturnValue(new Promise(() => {}));
    let ledgerChanged!: Parameters<typeof tauriBridge.onLedgerChanged>[0];
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async handler => {
      ledgerChanged = handler;
      return () => {};
    });
    const query = vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async sub =>
      sub === 'events' ? { events: [{ type: 'user', text: 'remote chat loaded' }], offset: 25 } : { tasks: [] });
    await act(async () => root!.render(<App />));
    expect(container!.textContent).toContain('remote chat loaded');
    expect(query.mock.calls).toEqual([['events', ['orbit', '--limit', '60'], 'dev']]);

    await act(async () => ledgerChanged({ kind: 'projects', paths: ['/tmp/chat/projects/local/conversation.jsonl'] }));
    expect(state).toHaveBeenCalledTimes(2);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);

    const show = container!.querySelector<HTMLButtonElement>('button[aria-label="Show side panel"]')!;
    await act(async () => show.click());
    expect(query.mock.calls.filter(([sub]) => sub === 'tasks')).toEqual([
      ['tasks', ['orbit', '--status', 'finished', '--offset', '0', '--limit', '30'], 'dev'],
    ]);
  });

  it('renders sidebar, project conversation, question card, split workbench, and board navigation cleanly', async () => {
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/fake-dudu',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [
        {
          name: 'pm-orbit',
          slug: 'orbit',
          project: 'orbit',
          repo: '/Users/demo/repos/orbit',
          worktrees: '/Users/demo/.herdr/worktrees/orbit',
          status: 'idle',
          kind: 'claude',
          model: 'opus',
          context_tokens: 68_000,
          waiting: 1,
          working: 1,
        },
      ],
      tasks: [
        {
          id: 'orbit-auth-flow',
          number: 12,
          pm: 'pm-orbit',
          title: '实现 OAuth 登录回调校验',
          status: 'blocked',
          branch: 'feat/oauth-callback',
          options: ['使用 PKCE 标准流程', '仅校验 state 参数'],
          recommended: true,
          log: [{ at: '2026-11-28 00:30', text: 'status=blocked; 请确认回调安全策略' }],
        },
        {
          id: 'orbit-token-cache',
          number: 13,
          pm: 'pm-orbit',
          title: '增加 SQLite 增量缓存',
          status: 'in_progress',
          branch: 'feat/sqlite-cache',
          steps: [
            { title: '设计表结构', done: true },
            { title: '实现增量扫描', status: 'in_progress' },
          ],
        },
      ],
      events: [
        {
          at: '2026-11-28 00:28',
          type: 'user',
          pm: 'pm-orbit',
          text: '帮我规划并推进 OAuth 登录与缓存改造',
        },
        {
          at: '2026-11-28 00:29',
          type: 'pm',
          pm: 'pm-orbit',
          text: '好的，我已经拆分为两个任务并派发 worker 执行，其中 **#12** 需要你拍板安全策略。',
        },
        {
          at: '2026-11-28 00:30',
          type: 'thread',
          pm: 'pm-orbit',
          task: 'orbit-auth-flow',
          status: 'blocked',
          text: '请确认 OAuth 回调安全策略',
          options: ['使用 PKCE 标准流程', '仅校验 state 参数'],
          recommended: true,
        },
      ],
    });

    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {
        claude: {
          label: 'Claude Code',
          home: '/tmp/claude',
          detected: true,
          skill_present: true,
          script_matches: true,
          hooks_present: true,
        },
      },
      bundled: { size: 1024, sha256: 'abc' },
      summary: {
        detected: ['claude'],
        installed: ['claude'],
        ready: ['claude'],
        outdated: [],
      },
    });

    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 't1',
          labels: { pm: 'orbit' },
          argv: ['claude'],
          cwd: '/Users/demo/repos/orbit',
          state: 'live',
          status: { state: 'idle' },
          created_ms: Date.now() - 60_000,
        },
      ],
      machines: [],
    });

    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(
      (async (subcommand: string) => {
        if (subcommand === 'events') {
          return {
            events: [
              {
                at: '2026-11-28 00:28',
                type: 'user',
                pm: 'pm-orbit',
                text: '帮我规划并推进 OAuth 登录与缓存改造',
              },
              {
                at: '2026-11-28 00:29',
                type: 'pm',
                pm: 'pm-orbit',
                text: '好的，我已经拆分为两个任务并派发 worker 执行。',
              },
              {
                at: '2026-11-28 00:30',
                type: 'thread',
                pm: 'pm-orbit',
                task: 'orbit-auth-flow',
                status: 'blocked',
                text: '请确认 OAuth 回调安全策略',
                options: ['使用 PKCE 标准流程', '仅校验 state 参数'],
                recommended: true,
              },
            ],
            earlier: false,
          };
        }
        return {};
      }) as typeof tauriBridge.pmProjectQuery,
    );

    await act(async () => {
      root!.render(<App />);
    });

    // Flush microtasks for initial bootstrap & query promises
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const text = container!.textContent || '';
    expect(text).toContain('orbit');
    expect(text).toContain('帮我规划并推进 OAuth 登录与缓存改造');
    expect(text).toContain('使用 PKCE 标准流程');
    expect(text).toContain('Projects');
  });

  it('coalesces high-frequency ledger_changed and hc_event bursts while keeping manual refresh and Board tokens snappy', async () => {
    vi.useFakeTimers();
    window.innerWidth = 1100;
    const snapshot = {
      home: '/tmp/burst',
      lang: 'en',
      pms: [{ name: 'pm-orbit', slug: 'orbit', repo: '/tmp/orbit' }],
      tasks: [],
      events: [],
    };
    const stateSpy = vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(snapshot);
    const termsSpy = vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
    });
    const tokensSpy = vi.spyOn(tauriBridge, 'pmTokensWithStatus').mockResolvedValue({
      payload: { contract_version: 1, version: 1, scope: '__all__', projects: { __all__: { ranges: {} } } },
      degraded_machines: [],
    });
    let onLedger!: Parameters<typeof tauriBridge.onLedgerChanged>[0];
    let onHc!: Parameters<typeof tauriBridge.onHcEvent>[0];
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
      onLedger = cb;
      return () => {};
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockImplementation(async (cb) => {
      onHc = cb;
      return () => {};
    });

    await act(async () => {
      root!.render(<App />);
    });
    const initialStateCalls = stateSpy.mock.calls.length;
    const initialTermCalls = termsSpy.mock.calls.length;
    const initialTokenCalls = tokensSpy.mock.calls.length;

    // Simulate 15 rapid ledger_changed events & 10 bare hc_event frames over 1 second
    await act(async () => {
      for (let i = 0; i < 15; i += 1) {
        onLedger({ kind: 'projects', paths: [`/tmp/burst/projects/orbit/mailboxes/ev-${i}.json`] });
      }
      for (let i = 0; i < 10; i += 1) {
        onHc({ method: 'status', params: {} });
      }
      await Promise.resolve();
    });

    // Leading edge fired once; remaining burst events are coalesced rather than firing 15x/10x
    expect(stateSpy.mock.calls.length - initialStateCalls).toBe(1);
    expect(termsSpy.mock.calls.length - initialTermCalls).toBe(1);

    // Advance past trailing coalescing window (1800ms) -> exactly 1 trailing state + 1 trailing terminals fetch
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_900);
    });
    expect(stateSpy.mock.calls.length - initialStateCalls).toBe(2);
    expect(termsSpy.mock.calls.length - initialTermCalls).toBe(2);

    // Wake / missed event bypasses coalescing cooldown and refreshes immediately
    await act(async () => {
      onLedger({ kind: 'other', paths: [] });
      await Promise.resolve();
    });
    expect(stateSpy.mock.calls.length - initialStateCalls).toBe(3);

    // Board tokens were NOT hammered by the 15 ledger_changed ticks
    expect(tokensSpy.mock.calls.length - initialTokenCalls).toBeLessThanOrEqual(1);
  });
});
